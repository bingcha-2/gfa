import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { InjectQueue } from "@nestjs/bullmq";
import { Queue } from "bullmq";

import { PrismaService } from "../../shared/prisma/prisma.service";
import { ANTIGRAVITY_OAUTH_CLIENT_ID, ANTIGRAVITY_OAUTH_CLIENT_SECRET } from "../../leasing/rosetta/google-api";
import { childHealth, probeHealth } from "../automation/child-health";
import { familyProbeQueue } from "../automation/probe-queue";
import { CreateAccountDto, UpdateAccountDto, BulkImportDto } from "./dto/account.dto";
import { QUEUE_NAMES, TASK_TYPES, JOB_DEFAULTS, parseCredentialLines } from "@gfa/shared";

function addConvenience<T extends Record<string, unknown>>(account: T): T & { hasTotpSecret: boolean; hasToken: boolean } {
  return {
    ...account,
    hasTotpSecret: !!(account as any).totpSecret,
    hasToken: !!(account as any).refreshToken,
    health: childHealth((account as any).health) ?? null,
  } as any;
}

function initialFamily(loginEmail: string) {
  return { create: {
    groupName: loginEmail.split("@")[0], status: "MANUAL_ONLY" as const,
    maxMembers: 5, memberCount: 0, availableSlots: 0,
  } };
}

@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);
  private readonly checking = new Set<string>();
  private readonly autoCheckBackoff = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(QUEUE_NAMES.sync) private readonly syncQueue: Queue
  ) {}

  /**
   * Auto-probe Google & Antigravity health for any mother account that has
   * obtained an OAuth RT but has no saved health result yet.
   */
  @Interval(15_000)
  async autoCheckMotherHealth() {
    if (process.env.FAMILY_AUTO_CHECKS !== "true" || familyProbeQueue.busyCount >= 2) return;
    const now = Date.now();
    const candidates = await this.prisma.account.findMany({
      where: {
        archivedAt: null,
        refreshToken: { not: null },
        health: { equals: Prisma.DbNull },
        status: { not: "DISABLED" },
      },
      orderBy: { tokenObtainedAt: "desc" },
      take: 5,
      select: { id: true, loginEmail: true },
    });
    const next = candidates.find((c) => (this.autoCheckBackoff.get(c.id) ?? 0) <= now);
    if (!next) return;
    try {
      const res = await this.checkHealth(next.id);
      if (res.retained) {
        this.autoCheckBackoff.set(next.id, now + 10 * 60_000);
      } else {
        this.autoCheckBackoff.delete(next.id);
      }
      this.logger.log(
        `[mother-auto-check] ${next.loginEmail}: google=${res.health.google} antigravity=${res.health.antigravity}${res.retained ? " (retained)" : ""}`,
      );
    } catch (err) {
      this.autoCheckBackoff.set(next.id, now + 10 * 60_000);
      this.logger.warn(
        `[mother-auto-check] ${next.loginEmail} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private validateLoginPassword(loginPassword: string | undefined, action: "create" | "update") {
    if (loginPassword === undefined) {
      if (action === "create") {
        throw new BadRequestException("loginPassword is required for automated account operations");
      }
      return;
    }

    if (!loginPassword.trim()) {
      throw new BadRequestException("loginPassword cannot be empty");
    }
  }

  async findAll(status?: string, includeArchived = false) {
    const where: Record<string, any> = {
      ...(includeArchived ? {} : { archivedAt: null }),
      ...(status ? { status: status as any } : {}),
    };

    const [accounts, allChildren] = await Promise.all([
      this.prisma.account.findMany({
        where,
        include: {
          _count: { select: { familyGroups: true, tasks: true } },
          familyGroups: {
            orderBy: { createdAt: "asc" },
            select: {
              id: true,
              groupName: true,
              status: true,
              memberCount: true,
              availableSlots: true,
              pendingInviteCount: true,
              lastSyncedAt: true,
              members: {
                where: { status: { in: ["ACTIVE", "PENDING"] } },
                orderBy: { createdAt: "asc" },
                select: { id: true, email: true, role: true, status: true, joinedAt: true, createdAt: true },
              },
            },
          },
          tasks: {
            where: { status: { in: ["PENDING", "RUNNING", "MANUAL_REVIEW"] } },
            orderBy: { createdAt: "desc" },
            take: 3,
            select: { id: true, type: true, status: true, stage: true, createdAt: true, lastErrorCode: true },
          },
        },
      }),
      this.prisma.agentAccount.findMany({
        select: {
          id: true,
          loginEmail: true,
          refreshToken: true,
          banned: true,
          archivedAt: true,
          health: true,
        },
      }),
    ]);

    const childMap = new Map(allChildren.map((c) => [c.loginEmail.trim().toLowerCase(), c]));

    // Sort: active subscription first (by expiry desc), suspended last (by suspension time desc)
    const SUB_STATUS_ORDER: Record<string, number> = { ACTIVE: 0, EXPIRED: 1, SUSPENDED: 2 };
    accounts.sort((a, b) => {
      const aOrder = SUB_STATUS_ORDER[a.subscriptionStatus ?? "ACTIVE"] ?? 0;
      const bOrder = SUB_STATUS_ORDER[b.subscriptionStatus ?? "ACTIVE"] ?? 0;
      if (aOrder !== bOrder) return aOrder - bOrder;

      if (a.subscriptionStatus === "SUSPENDED") {
        // Among suspended: more recently suspended first
        const aTime = a.subscriptionStatusUpdatedAt?.getTime() ?? 0;
        const bTime = b.subscriptionStatusUpdatedAt?.getTime() ?? 0;
        return bTime - aTime;
      }

      // Among active / others: longer subscription (later expiry) first
      const aExp = a.subscriptionExpiresAt?.getTime() ?? 0;
      const bExp = b.subscriptionExpiresAt?.getTime() ?? 0;
      return bExp - aExp;
    });

    return accounts.map((acc) => {
      const { familyGroups, tasks, ...rest } = acc;
      const primaryGroup = familyGroups[0] ?? null;
      const ownerLower = acc.loginEmail.trim().toLowerCase();
      const children = (familyGroups ?? []).flatMap((g) =>
        g.members
          .filter((m) => m.email.trim().toLowerCase() !== ownerLower && !/manager|owner|管理员|管理員/i.test(m.role))
          .map((m) => {
            const c = childMap.get(m.email.trim().toLowerCase());
            return {
              memberId: m.id,
              groupId: g.id,
              childId: c?.id ?? null,
              email: m.email,
              memberStatus: m.status,
              joinedAt: m.joinedAt ?? m.createdAt,
              hasToken: Boolean(c?.refreshToken?.trim()),
              banned: Boolean(c?.banned),
              archived: Boolean(c?.archivedAt),
              health: childHealth(c?.health) ?? null,
            };
          }),
      );
      return {
        ...addConvenience(rest),
        familySummary: {
          groupId: primaryGroup?.id ?? null,
          groupName: primaryGroup?.groupName ?? null,
          groupStatus: primaryGroup?.status ?? null,
          memberCount: primaryGroup?.memberCount ?? 0,
          availableSlots: primaryGroup?.availableSlots ?? 0,
          pendingInviteCount: primaryGroup?.pendingInviteCount ?? 0,
          lastSyncedAt: primaryGroup?.lastSyncedAt ?? null,
          children,
        },
        recentActiveTasks: tasks ?? [],
      };
    });
  }

  async findOne(id: string) {
    const account = await this.prisma.account.findUnique({
      where: { id },
      include: {
        familyGroups: {
          select: {
            id: true,
            groupName: true,
            memberCount: true,
            availableSlots: true,
            status: true,
            riskScore: true
          }
        },
        _count: { select: { tasks: true } }
      }
    });

    if (!account) throw new NotFoundException("Account not found");

    return addConvenience(account);
  }

  /** Return account WITH credentials — only for admin edit forms */
  async findOneWithCredentials(id: string) {
    const account = await this.prisma.account.findUnique({
      where: { id },
      select: {
        loginPassword: true,
        totpSecret: true,
      },
    });

    if (!account) throw new NotFoundException("Account not found");

    return account;
  }

  async create(dto: CreateAccountDto) {
    this.validateLoginPassword(dto.loginPassword, "create");

    const account = await this.prisma.account.create({
      data: {
        name: dto.name,
        loginEmail: dto.loginEmail,
        // Browser pool architecture: adspowerProfileId is no longer bound to a specific account.
        // Use a unique placeholder; the pool selects a free profile dynamically at task time.
        adspowerProfileId: dto.adspowerProfileId || `pending-${randomUUID()}`,
        loginPassword: dto.loginPassword,
        totpSecret: dto.totpSecret,
        notes: dto.notes,
        familyGroups: initialFamily(dto.loginEmail),
      }
    });

    await this.syncAccountGroups(account.id);
    return addConvenience(account);
  }


  async update(id: string, dto: UpdateAccountDto) {
    await this.findOne(id);
    this.validateLoginPassword(dto.loginPassword, "update");

    const account = await this.prisma.account.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.adspowerProfileId !== undefined && {
          adspowerProfileId: dto.adspowerProfileId
        }),
        ...(dto.status !== undefined && { status: dto.status as any }),
        ...(dto.loginPassword !== undefined && { loginPassword: dto.loginPassword }),
        ...(dto.totpSecret !== undefined && { totpSecret: dto.totpSecret }),
        ...(dto.notes !== undefined && { notes: dto.notes }),
        ...(dto.subscriptionExpiresAt !== undefined && {
          subscriptionExpiresAt: dto.subscriptionExpiresAt
            ? new Date(dto.subscriptionExpiresAt)
            : null
        }),
        ...(dto.subscriptionPlan !== undefined && {
          subscriptionPlan: dto.subscriptionPlan || null
        })
      }
    });

    return addConvenience(account);
  }

  async delete(id: string) {
    const account = await this.prisma.account.findUnique({
      where: { id },
      select: { id: true, loginEmail: true }
    });

    if (!account) throw new NotFoundException("Account not found");

    // Cascade deletes FamilyGroups + FamilyMembers; Tasks get accountId=null
    await this.prisma.account.delete({ where: { id } });

    return { deleted: true, loginEmail: account.loginEmail };
  }

  /**
   * Extract TOTP secret from a value that might be a raw key or a 2fa.live URL.
   * - https://2fa.live/tok/fg5nxcsrruy4pser6gidnmuhlqkw2uga → fg5nxcsrruy4pser6gidnmuhlqkw2uga
   * - "2syt gltv 4kxh l37f" → "2SYTGLTV4KXHL37F" (strip spaces, uppercase)
   * - raw key → strip spaces, uppercase
   */
  private extractTotp(raw: string): string {
    const trimmed = raw.trim();
    // Handle 2fa.live URL format
    const urlMatch = trimmed.match(/2fa\.live\/tok\/([a-z0-9\s%\-_=]+)/i);
    if (urlMatch) return urlMatch[1].replace(/[\s%\-_=]/g, "").toUpperCase();
    // Strip spaces, hyphens, and padding chars; uppercase for raw TOTP secrets
    return trimmed.replace(/[\s\-=]/g, "").toUpperCase();
  }

  /**
   * Classify a field as recovery email or TOTP secret based on content heuristics.
   */
  private classifyField(value: string): "email" | "totp" {
    const trimmed = value.trim();
    if (trimmed.includes("@")) return "email";
    return "totp";
  }

  /**
   * Bulk import accounts from multi-line text.
   *
   * Supported formats (auto-detected per line):
   *   ---- separator (fields 3+4 auto-detected by content):
   *     email----password----recoveryEmail----totpSecret
   *     email----password----totpSecret----recoveryEmail
   *     email----password----recoveryEmail----https://2fa.live/tok/XXXXX
   *     email----password----recoveryEmail  (no TOTP)
   *   —— separator:
   *     email——password——totpSecret
   *
   * Generates placeholder adspowerProfileId for each account.
   */
  async bulkImport(dto: BulkImportDto) {
    const parseRes = parseCredentialLines(dto.lines);
    const created: string[] = [];
    const updated: string[] = [];
    const skipped: string[] = [];
    const errors: string[] = [...parseRes.errors];
    const existingDetails: Array<{
      email: string;
      archived: boolean;
      archivedAt: Date | null;
      archiveReason: string | null;
      archiveNote: string | null;
      status: string;
      subscriptionPlan: string | null;
      subscriptionStatus: string | null;
      hasToken: boolean;
      health: ReturnType<typeof childHealth> | null;
    }> = [];

    const parsed = parseRes.parsed;
    const candidateEmails = [...new Set(parsed.map((p) => p.loginEmail.toLowerCase()))];
    const existingAccounts = candidateEmails.length
      ? await this.prisma.account.findMany({
          where: {
            OR: candidateEmails.map((e) => ({
              loginEmail: { equals: e, mode: "insensitive" },
            })),
          },
          select: {
            id: true,
            loginEmail: true,
            archivedAt: true,
            archiveReason: true,
            archiveNote: true,
            status: true,
            subscriptionPlan: true,
            subscriptionStatus: true,
            refreshToken: true,
            health: true,
          },
        })
      : [];
    const existingMap = new Map(existingAccounts.map((a) => [a.loginEmail.toLowerCase(), a]));

    for (const item of parsed) {
      const { lineIndex, loginEmail, loginPassword, totpSecret, recoveryEmail, refreshToken, notes } = item;
      const existing = existingMap.get(loginEmail.toLowerCase());

      if (existing) {
        if (dto.overwriteExisting !== true) {
          skipped.push(existing.loginEmail);
          existingDetails.push({
            email: existing.loginEmail,
            archived: Boolean(existing.archivedAt),
            archivedAt: existing.archivedAt,
            archiveReason: existing.archiveReason,
            archiveNote: existing.archiveNote,
            status: existing.status,
            subscriptionPlan: existing.subscriptionPlan,
            subscriptionStatus: existing.subscriptionStatus,
            hasToken: Boolean(existing.refreshToken?.trim()),
            health: childHealth(existing.health) ?? null,
          });
          continue;
        }

        const updatedAcc = await this.prisma.account.update({
          where: { id: existing.id },
          data: {
            loginPassword,
            ...(totpSecret !== undefined ? { totpSecret } : {}),
            ...(recoveryEmail !== undefined ? { recoveryEmail } : {}),
            ...(notes !== undefined ? { notes } : {}),
            ...(refreshToken
              ? {
                  refreshToken,
                  tokenObtainedAt: new Date(),
                  health: Prisma.DbNull,
                }
              : {}),
            ...(dto.unarchiveExisting === true
              ? { archivedAt: null, archiveReason: null, archiveNote: null }
              : {}),
          },
          select: { id: true, archivedAt: true, refreshToken: true },
        });
        updated.push(existing.loginEmail);
        if (!updatedAcc.archivedAt && updatedAcc.refreshToken) {
          void this.checkHealth(updatedAcc.id).catch(() => {});
        }
        if (!updatedAcc.archivedAt && dto.setupFamily !== false) {
          await this.syncAccountGroups(updatedAcc.id, { disableSmsUnlock: dto.disableSmsUnlock }).catch(() => {
            errors.push(`第 ${lineIndex + 1} 行 (${existing.loginEmail}): 凭据已更新但同步入队失败`);
          });
        }
        continue;
      }

      try {
        const placeholderProfileId = `pending-${randomUUID()}`;
        let newAccount: { id: string };
        try {
          newAccount = await this.prisma.account.create({
            data: {
              name: loginEmail.split("@")[0],
              loginEmail,
              loginPassword,
              totpSecret,
              recoveryEmail,
              ...(refreshToken
                ? {
                    refreshToken,
                    tokenObtainedAt: new Date(),
                    tokenStatus: "unused",
                  }
                : {}),
              adspowerProfileId: placeholderProfileId,
              familyGroups: initialFamily(loginEmail),
              notes,
              subscriptionExpiresAt: dto.subscriptionExpiresAt ? new Date(dto.subscriptionExpiresAt) : undefined,
            },
            select: { id: true },
          });
        } catch (createErr: any) {
          if (createErr?.code === "P2002") {
            skipped.push(loginEmail);
            continue;
          }
          throw createErr;
        }

        created.push(loginEmail);
        existingMap.set(loginEmail.toLowerCase(), {
          id: newAccount.id,
          loginEmail,
          archivedAt: null,
          archiveReason: null,
          archiveNote: null,
          status: "HEALTHY",
          subscriptionPlan: null,
          subscriptionStatus: null,
          refreshToken: refreshToken ?? null,
          health: null,
        });

        if (refreshToken) {
          void this.checkHealth(newAccount.id).catch(() => {});
        }

        if (dto.setupFamily !== false) {
          try {
            await this.syncAccountGroups(newAccount.id, { disableSmsUnlock: dto.disableSmsUnlock });
          } catch {
            errors.push(`Line ${lineIndex + 1}: account created but family setup could not be queued`);
          }
        }
      } catch (err) {
        let msg: string;
        if (err instanceof Error && "code" in err) {
          msg = `database error (code: ${(err as any).code})`;
        } else {
          msg = err instanceof Error ? err.message : String(err);
        }
        errors.push(`Line ${lineIndex + 1}: ${msg}`);
      }
    }

    return {
      total: parseRes.rawCount,
      created: created.length,
      updated: updated.length,
      skipped: skipped.length,
      errorCount: errors.length,
      createdEmails: created,
      updatedEmails: updated,
      skippedEmails: skipped,
      existingDetails,
      errors,
    };
  }

  /**
   * Operator confirms manual login has been completed for MANUAL_REVIEW account.
   * Resets account status to HEALTHY and re-queues stuck MANUAL_REVIEW tasks to PENDING
   * so BullMQ will pick them up again on next poll.
   */
  async confirmLogin(id: string): Promise<{ previousStatus: string; tasksRequeued: number }> {
    const account = await this.prisma.account.findUnique({ where: { id } });
    if (!account) throw new NotFoundException("Account not found");
    if (account.archivedAt) throw new BadRequestException("母号已归档");

    const previousStatus = account.status;

    // 1. Reset account to HEALTHY
    await this.prisma.account.update({
      where: { id },
      data: { status: "HEALTHY", lastHealthCheckAt: new Date() }
    });

    // 2. Reset any stuck tasks for this account back to PENDING
    // Includes: MANUAL_REVIEW (login challenge), RUNNING (worker crash), FAILED_RETRYABLE (transient error)
    const { count } = await this.prisma.task.updateMany({
      where: {
        accountId: id,
        status: { in: ["MANUAL_REVIEW", "RUNNING", "FAILED_RETRYABLE"] }
      },
      data: {
        status: "PENDING",
        lastErrorCode: null,
        lastErrorMessage: null
      }
    });

    return { previousStatus, tasksRequeued: count };
  }

  /**
   * Triggers a sync task for all family groups under this account.
   * Explicit sync also initializes Google family sharing for legacy accounts.
   */
  async syncAccountGroups(
    id: string,
    opts?: { disableSmsUnlock?: boolean; captureMotherRt?: boolean },
  ): Promise<{ groupsSynced: number; taskIds: string[] }> {
    const account = await this.prisma.account.findUnique({
      where: { id },
      include: { familyGroups: true },
    });

    if (!account) throw new NotFoundException("Account not found");
    if (account.archivedAt) throw new BadRequestException("母号已归档");

    // Discover an existing Google group before creating any local inventory.
    let groupsSynced = 0;
    const taskIds: string[] = [];
    for (const group of account.familyGroups.length ? account.familyGroups : [{ id: "" }]) {
      const operationKey = "sync-" + (group.id || id);
      const payload = {
        familyGroupId: group.id,
        accountId: id,
        readOnly: false,
        ignoreCooldown: true,
        captureMotherRt: opts?.captureMotherRt ?? true,
        ...(opts?.disableSmsUnlock ? { disableSmsUnlock: true } : {}),
      };
      const task = await this.prisma.task.upsert({
        where: { operationKey },
        update: {},
        create: {
          operationKey,
          type: "SYNC_FAMILY_GROUP",
          familyGroupId: group.id || null,
          accountId: id,
          payload: JSON.stringify(payload),
        },
      });
      if (opts?.disableSmsUnlock === true) {
        let existingPayload: Record<string, any> = {};
        try {
          existingPayload = JSON.parse(task.payload || "{}") || {};
        } catch {
          existingPayload = {};
        }
        if (existingPayload.disableSmsUnlock !== true) {
          const mergedPayload = { ...existingPayload, disableSmsUnlock: true };
          const merged = await this.prisma.task.updateMany({
            where: { id: task.id, status: "PENDING" },
            data: { payload: JSON.stringify(mergedPayload) },
          });
          if (!merged.count) {
            throw new BadRequestException("该母号已有允许二验码的同步任务正在运行，为保护二验码余量已拒绝合并");
          }
          const waitingJob = await this.syncQueue.getJob(task.id).catch(() => null);
          if (waitingJob) {
            await waitingJob.updateData({ ...waitingJob.data, disableSmsUnlock: true }).catch(() => {});
          }
        }
      }
      if (task.status === "PENDING") {
        await this.syncQueue
          .add(TASK_TYPES.syncFamilyGroup, { ...payload, taskId: task.id }, { ...JOB_DEFAULTS, jobId: task.id })
          .catch(() => undefined);
      }
      taskIds.push(task.id);
      groupsSynced++;
    }
    return { groupsSynced, taskIds };
  }

  /**
   * Probes Google & Antigravity health for a mother account using its saved OAuth RT.
   * Uses familyProbeQueue (up to 3 concurrent probes, per-account deduplicated) instead of failing with 400.
   */
  async checkHealth(id: string) {
    return familyProbeQueue.run("mother:" + id, async () => {
      const acc = await this.prisma.account.findUnique({
        where: { id },
        select: { id: true, loginEmail: true, refreshToken: true, health: true, archivedAt: true },
      });
      if (!acc) throw new NotFoundException("Account not found");
      if (acc.archivedAt) throw new BadRequestException("母号已归档");
      if (!acc.refreshToken?.trim()) {
        throw new BadRequestException("母号尚未获取 Antigravity OAuth RT，请先授权获取 RT");
      }

      const probe = await probeHealth(
        new URLSearchParams({
          client_id: ANTIGRAVITY_OAUTH_CLIENT_ID,
          client_secret: ANTIGRAVITY_OAUTH_CLIENT_SECRET,
          grant_type: "refresh_token",
          refresh_token: acc.refreshToken.trim(),
        }).toString(),
        acc.loginEmail,
      );

      const prior = childHealth(acc.health);
      if (probe.stopBatch || (prior?.blocked && !probe.health.blocked && probe.status !== "VERIFIED")) {
        return { ...probe, retained: true };
      }

      const updated = await this.prisma.account.updateMany({
        where: { id: acc.id, loginEmail: acc.loginEmail, refreshToken: acc.refreshToken },
        data: { health: probe.health as any, lastHealthCheckAt: new Date() },
      });
      if (!updated.count) {
        throw new BadRequestException("母号凭据已更新，检测结果未保存");
      }
      return { ...probe, retained: false };
    });
  }

  async batchCheckHealth(opts?: { emails?: string[]; ids?: string[] }) {
    const emailSet = new Set((opts?.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
    const idSet = new Set((opts?.ids ?? []).map((x) => x.trim()).filter(Boolean));
    const all = await this.prisma.account.findMany({
      where: {
        archivedAt: null,
        refreshToken: { not: null },
      },
      select: { id: true, loginEmail: true, refreshToken: true },
      orderBy: { createdAt: "desc" },
    });
    const targets = all.filter((a) => {
      if (!a.refreshToken?.trim()) return false;
      if (!emailSet.size && !idSet.size) return true;
      return idSet.has(a.id) || emailSet.has(a.loginEmail.toLowerCase());
    });
    const results: Array<{
      id: string;
      email: string;
      ok: boolean;
      google?: string;
      antigravity?: string;
      paidTier?: string;
      reason?: string;
      error?: string;
    }> = [];
    await Promise.all(
      targets.map(async (t) => {
        try {
          const r = await this.checkHealth(t.id);
          results.push({
            id: t.id,
            email: t.loginEmail,
            ok: r.health.google === "OK" && r.health.antigravity === "OK",
            google: r.health.google,
            antigravity: r.health.antigravity,
            paidTier: r.health.paidTier,
            reason: r.health.reason,
          });
        } catch (e) {
          results.push({
            id: t.id,
            email: t.loginEmail,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }),
    );
    return { total: targets.length, results };
  }

  async archiveAccounts(opts: {
    emails?: string[];
    ids?: string[];
    match?: "ag-disabled" | "google-disabled" | "verify-stuck" | "password-invalid";
    reason?: string;
    note?: string;
    dryRun?: boolean;
  }) {
    const emailSet = new Set((opts.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
    const idSet = new Set((opts.ids ?? []).map((x) => x.trim()).filter(Boolean));
    const candidates = await this.prisma.account.findMany({
      where: { archivedAt: null },
      include: {
        tasks: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { lastErrorCode: true, lastErrorMessage: true, status: true },
        },
        familyGroups: {
          select: {
            id: true,
            members: {
              where: { status: { in: ["ACTIVE", "PENDING"] } },
              select: { email: true, role: true, status: true },
            },
          },
        },
      },
    });

    const matched: Array<{ id: string; email: string; reason: string; note: string; activeChildren: string[] }> = [];
    for (const acc of candidates) {
      const h = childHealth(acc.health);
      const lastErr = `${acc.tasks[0]?.lastErrorCode ?? ""} ${acc.tasks[0]?.lastErrorMessage ?? ""}`;
      let hit = false;
      let inferredReason = opts.reason?.trim() || "MANUAL";
      let inferredNote = opts.note?.trim() || "";

      if (emailSet.has(acc.loginEmail.toLowerCase()) || idSet.has(acc.id)) {
        hit = true;
        if (!opts.reason) {
          if (h?.antigravity === "DISABLED") inferredReason = "AG_DISABLED";
          else if (h?.google === "DISABLED" || acc.status === "DISABLED") inferredReason = "GOOGLE_DISABLED";
          else if (/password.*changed|wrong password|密码/i.test(lastErr)) inferredReason = "PASSWORD_INVALID";
          else if (/phone verification|PHONE_CHALLENGE|VALIDATION_REQUIRED/i.test(lastErr) || h?.antigravity === "VERIFY")
            inferredReason = "PHONE_AFTER_TOTP";
        }
      } else if (opts.match === "ag-disabled" && h?.antigravity === "DISABLED") {
        hit = true;
        inferredReason = "AG_DISABLED";
      } else if (opts.match === "google-disabled" && (h?.google === "DISABLED" || acc.status === "DISABLED")) {
        hit = true;
        inferredReason = "GOOGLE_DISABLED";
      } else if (opts.match === "password-invalid" && /password.*changed|wrong password|密码/i.test(lastErr)) {
        hit = true;
        inferredReason = "PASSWORD_INVALID";
      } else if (
        opts.match === "verify-stuck" &&
        (h?.antigravity === "VERIFY" || /phone verification|PHONE_CHALLENGE|VALIDATION_REQUIRED/i.test(lastErr))
      ) {
        hit = true;
        inferredReason = "VERIFY_REQUIRED";
      }

      if (!hit) continue;
      if (!inferredNote) {
        inferredNote = h?.reason || acc.tasks[0]?.lastErrorMessage?.slice(0, 160) || "";
      }
      const ownerLower = acc.loginEmail.toLowerCase();
      const activeChildren = acc.familyGroups.flatMap((g) =>
        g.members
          .filter((m) => m.email.toLowerCase() !== ownerLower && !/manager|owner|管理员|管理員/i.test(m.role))
          .map((m) => m.email),
      );
      matched.push({
        id: acc.id,
        email: acc.loginEmail,
        reason: inferredReason,
        note: inferredNote,
        activeChildren,
      });
    }

    if (opts.dryRun === true) {
      return { dryRun: true, count: matched.length, targets: matched };
    }

    const now = new Date();
    for (const m of matched) {
      await this.prisma.$transaction([
        this.prisma.account.update({
          where: { id: m.id },
          data: {
            archivedAt: now,
            archiveReason: m.reason,
            archiveNote: m.note || null,
          },
        }),
        this.prisma.familyGroup.updateMany({
          where: { accountId: m.id, status: "ACTIVE" },
          data: { status: "MANUAL_ONLY" },
        }),
      ]);
    }
    return { dryRun: false, count: matched.length, archived: matched };
  }

  async unarchiveAccounts(opts: { emails?: string[]; ids?: string[]; dryRun?: boolean }) {
    const emailSet = new Set((opts.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
    const idSet = new Set((opts.ids ?? []).map((x) => x.trim()).filter(Boolean));
    const rows = await this.prisma.account.findMany({
      where: { archivedAt: { not: null } },
      select: { id: true, loginEmail: true, archiveReason: true, archivedAt: true },
    });
    const matched = rows.filter((r) => idSet.has(r.id) || emailSet.has(r.loginEmail.toLowerCase()));
    if (opts.dryRun === true) {
      return { dryRun: true, count: matched.length, targets: matched };
    }
    if (matched.length) {
      const ids = matched.map((m) => m.id);
      await this.prisma.$transaction([
        this.prisma.account.updateMany({
          where: { id: { in: ids } },
          data: { archivedAt: null, archiveReason: null, archiveNote: null },
        }),
        this.prisma.familyGroup.updateMany({
          where: { accountId: { in: ids }, status: "MANUAL_ONLY", lastSyncedAt: { not: null } },
          data: { status: "ACTIVE" },
        }),
      ]);
    }
    return { dryRun: false, count: matched.length, unarchived: matched.map((m) => m.loginEmail) };
  }

  async archiveAgDisabled() {
    const now = new Date();
    const [mothers, children] = await Promise.all([
      this.prisma.account.findMany({
        where: { archivedAt: null },
        select: { id: true, loginEmail: true, health: true },
      }),
      this.prisma.agentAccount.findMany({
        where: { archivedAt: null },
        select: { id: true, loginEmail: true, health: true },
      }),
    ]);

    const disabledMothers = mothers.filter((m) => childHealth(m.health)?.antigravity === "DISABLED");
    const disabledChildren = children.filter((c) => childHealth(c.health)?.antigravity === "DISABLED");

    if (disabledMothers.length) {
      const motherIds = disabledMothers.map((m) => m.id);
      await this.prisma.$transaction([
        this.prisma.account.updateMany({
          where: { id: { in: motherIds }, archivedAt: null },
          data: { archivedAt: now, archiveReason: "AG_DISABLED", archiveNote: "Antigravity 已停用" },
        }),
        this.prisma.familyGroup.updateMany({
          where: { accountId: { in: motherIds }, status: "ACTIVE" },
          data: { status: "MANUAL_ONLY" },
        }),
      ]);
    }

    if (disabledChildren.length) {
      await this.prisma.agentAccount.updateMany({
        where: { id: { in: disabledChildren.map((c) => c.id) }, archivedAt: null },
        data: { archivedAt: now, archiveReason: "AG_DISABLED", archiveNote: "Antigravity 已停用" },
      });
    }

    return {
      archivedMothers: disabledMothers.map((m) => m.loginEmail),
      archivedChildren: disabledChildren.map((c) => c.loginEmail),
    };
  }
}

