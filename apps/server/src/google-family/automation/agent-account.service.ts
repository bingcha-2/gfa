import { familyProxyUrl, parseCredentialLines } from "@gfa/shared";
import { Prisma } from "@prisma/client";
import { resolveServerAccountProxySession } from "./family-proxy-session";
import { familyProbeQueue } from "./probe-queue";
import { Interval } from "@nestjs/schedule";
import { ANTIGRAVITY_OAUTH_CLIENT_ID, ANTIGRAVITY_OAUTH_CLIENT_SECRET } from "../../leasing/rosetta/google-api";
import {childHealth, probeHealth} from "./child-health";
import {allocateSeats} from "./allocate-seats";
import { createHash } from "node:crypto";
import { manualFamilyWhere } from "../family-group/invite-eligibility";
/**
 * AgentAccountService — manages child/proxy account lifecycle.
 *
 * States: REGISTERED → PHONE_VERIFIED → IN_GROUP → UPLOADED → REMOVED
 *
 * Credentials are stored in the AgentAccount table (separate from Account/母号).
 * Token capture happens automatically when phone-verify/OAuth tasks complete.
 */

import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { Queue } from "bullmq";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { isLocalUrl, proxyAwareFetch } from "../../leasing/lease-core/egress";
import { PrismaService } from "../../shared/prisma/prisma.service";
import {
  QUEUE_NAMES,
  TASK_TYPES,
  JOB_DEFAULTS,
  type AutomationPayload,
  type PhoneInfo,
} from "@gfa/shared";

interface ImportLine {
  loginEmail: string;
  loginPassword: string;
  totpSecret?: string;
  recoveryEmail?: string;
}

@Injectable()
export class AgentAccountService {
  private readonly logger = new Logger(AgentAccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(QUEUE_NAMES.automation)
    private readonly automationQueue: Queue,
  ) {}

  /**
   * Ensure an AgentAccount row exists for the given login email, creating it
   * (status REGISTERED) if absent and back-filling missing credentials if present.
   * Returns the row id — needed so the OAuth worker can persist the captured
   * refresh token (handleOAuth looks the account up by loginEmail) and so the
   * caller can later push it into the Rosetta pool via uploadToRosetta().
   */
  async ensureAgentAccount(cred: {
    loginEmail: string;
    loginPassword: string;
    totpSecret?: string;
    recoveryEmail?: string;
  }): Promise<string> {
    const loginEmail = cred.loginEmail.trim();
    const existing = await this.prisma.agentAccount.findFirst({
      where: { loginEmail },
      select: { id: true, loginPassword: true, totpSecret: true, recoveryEmail: true },
    });

    if (existing) {
      // Back-fill any credentials that were missing before.
      const patch: Record<string, string> = {};
      if (!existing.loginPassword && cred.loginPassword) patch.loginPassword = cred.loginPassword;
      if (!existing.totpSecret && cred.totpSecret) patch.totpSecret = cred.totpSecret;
      if (!existing.recoveryEmail && cred.recoveryEmail) patch.recoveryEmail = cred.recoveryEmail;
      if (Object.keys(patch).length > 0) {
        await this.prisma.agentAccount.update({ where: { id: existing.id }, data: patch });
      }
      return existing.id;
    }

    const created = await this.prisma.agentAccount.create({
      data: {
        loginEmail,
        loginPassword: cred.loginPassword,
        autoCheckAt: new Date(),
        totpSecret: cred.totpSecret,
        recoveryEmail: cred.recoveryEmail,
        status: "REGISTERED",
      },
      select: { id: true },
    });
    return created.id;
  }

  async getStoredCredentialsByEmail(email: string): Promise<{
    loginEmail: string;
    loginPassword: string;
    totpSecret?: string;
    recoveryEmail?: string;
  } | null> {
    const loginEmail = email.trim();
    if (!loginEmail) return null;
    const account = await this.prisma.agentAccount.findUnique({
      where: { loginEmail },
      select: {
        loginEmail: true,
        loginPassword: true,
        totpSecret: true,
        recoveryEmail: true,
      },
    });
    if (!account?.loginPassword) return null;
    return {
      loginEmail: account.loginEmail,
      loginPassword: account.loginPassword,
      totpSecret: account.totpSecret ?? undefined,
      recoveryEmail: account.recoveryEmail ?? undefined,
    };
  }

  // ── List / Stats ──

  async findAll(filters?: {
    status?: string;
    pool?: string;
    banned?: string;
    page?: number;
    pageSize?: number;
  }) {
    const where: any = { archivedAt: null };
    if (filters?.status && filters.status !== 'all') where.status = filters.status;
    if (filters?.pool) where.pool = filters.pool;
    if (filters?.banned === 'true') where.banned = true;
    if (filters?.banned === 'false') where.banned = false;

    const page = Math.max(1, filters?.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, filters?.pageSize ?? 20));
    const skip = (page - 1) * pageSize;

    const [items, total] = await Promise.all([
      this.prisma.agentAccount.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: pageSize,
      }),
      this.prisma.agentAccount.count({ where }),
    ]);

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  async getStats() {
    const [total, registered, phoneVerified, inGroup, uploaded, removed,
           pending, noBan, noBanActive, noBanBanned, banRisk, banRiskActive, banRiskBanned] =
      await Promise.all([
        this.prisma.agentAccount.count({ where: { archivedAt: null } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, status: "REGISTERED" } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, status: "PHONE_VERIFIED" } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, status: "IN_GROUP" } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, status: "UPLOADED" } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, status: "REMOVED" } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, pool: "pending" } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, pool: "no_ban" } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, pool: "no_ban", banned: false } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, pool: "no_ban", banned: true } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, pool: "ban_risk" } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, pool: "ban_risk", banned: false } }),
        this.prisma.agentAccount.count({ where: { archivedAt: null, pool: "ban_risk", banned: true } }),
      ]);
    return {
      total, registered, phoneVerified, inGroup, uploaded, removed,
      pools: {
        pending,
        noBan, noBanActive, noBanBanned,
        banRisk, banRiskActive, banRiskBanned,
      },
    };
  }

  // ── Import ──

  /**
   * Bulk import child account credentials.
   * Supports universal delimiter auto-detection (----, ---, ——, |, Tab, :)
   * plus inline 1//... refreshToken capture and non-destructive existing email reporting.
   */
  async bulkImport(
    rawLines: string[],
    opts?: { overwriteExisting?: boolean; unarchiveExisting?: boolean },
  ) {
    const parseRes = parseCredentialLines(rawLines);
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
      pool: string;
      banned: boolean;
      hasToken: boolean;
      motherEmail: string | null;
      health: ReturnType<typeof childHealth> | null;
    }> = [];

    const parsed = parseRes.parsed;
    const candidateEmails = [...new Set(parsed.map((p) => p.loginEmail.toLowerCase()))];
    const [existingRows, motherMap] = await Promise.all([
      candidateEmails.length
        ? this.prisma.agentAccount.findMany({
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
              pool: true,
              banned: true,
              refreshToken: true,
              health: true,
            },
          })
        : Promise.resolve([]),
      candidateEmails.length ? this.resolveMotherEmailsByChild() : Promise.resolve(new Map<string, string>()),
    ]);
    const existingMap = new Map(existingRows.map((a) => [a.loginEmail.toLowerCase(), a]));

    for (const item of parsed) {
      const existing = existingMap.get(item.loginEmail.toLowerCase());
      if (existing) {
        if (opts?.overwriteExisting !== true) {
          skipped.push(existing.loginEmail);
          existingDetails.push({
            email: existing.loginEmail,
            archived: Boolean(existing.archivedAt),
            archivedAt: existing.archivedAt,
            archiveReason: existing.archiveReason,
            archiveNote: existing.archiveNote,
            status: existing.status,
            pool: existing.pool,
            banned: existing.banned,
            hasToken: Boolean(existing.refreshToken?.trim()),
            motherEmail: motherMap.get(existing.loginEmail.toLowerCase()) ?? null,
            health: childHealth(existing.health) ?? null,
          });
          continue;
        }

        await this.prisma.agentAccount.update({
          where: { id: existing.id },
          data: {
            loginPassword: item.loginPassword,
            ...(item.totpSecret !== undefined ? { totpSecret: item.totpSecret } : {}),
            ...(item.recoveryEmail !== undefined ? { recoveryEmail: item.recoveryEmail } : {}),
            ...(item.notes !== undefined ? { notes: item.notes } : {}),
            ...(item.refreshToken
              ? {
                  refreshToken: item.refreshToken,
                  tokenObtainedAt: new Date(),
                  health: Prisma.DbNull,
                  autoCheckAt: new Date(),
                  ...(existing.status === "REGISTERED" ? { status: "PHONE_VERIFIED" } : {}),
                }
              : {}),
            ...(opts?.unarchiveExisting === true
              ? { archivedAt: null, archiveReason: null, archiveNote: null }
              : {}),
          },
        });
        updated.push(existing.loginEmail);
        continue;
      }

      try {
        const createdRow = await this.prisma.agentAccount.create({
          data: {
            loginEmail: item.loginEmail,
            autoCheckAt: new Date(),
            loginPassword: item.loginPassword,
            totpSecret: item.totpSecret,
            recoveryEmail: item.recoveryEmail,
            notes: item.notes,
            ...(item.refreshToken
              ? {
                  refreshToken: item.refreshToken,
                  tokenObtainedAt: new Date(),
                  status: "PHONE_VERIFIED",
                }
              : { status: "REGISTERED" }),
          },
          select: { id: true },
        });
        created.push(item.loginEmail);
        existingMap.set(item.loginEmail.toLowerCase(), {
          id: createdRow.id,
          loginEmail: item.loginEmail,
          archivedAt: null,
          archiveReason: null,
          archiveNote: null,
          status: item.refreshToken ? "PHONE_VERIFIED" : "REGISTERED",
          pool: "pending",
          banned: false,
          refreshToken: item.refreshToken ?? null,
          health: null,
        });
      } catch (err: any) {
        if (err?.code === "P2002") {
          skipped.push(item.loginEmail);
        } else {
          errors.push(`${item.loginEmail}: ${err instanceof Error ? err.message : String(err)}`);
        }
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

  // ── CRUD ──

  async update(id: string, data: { loginPassword?: string; totpSecret?: string; recoveryEmail?: string; notes?: string }) {
    const account = await this.prisma.agentAccount.findUnique({ where: { id } });
    if (!account) throw new NotFoundException("AgentAccount not found");

    return this.prisma.agentAccount.update({
      where: { id },
      data: {
        ...(data.loginPassword !== undefined && { loginPassword: data.loginPassword }),
        ...(data.totpSecret !== undefined && { totpSecret: data.totpSecret }),
        ...(data.recoveryEmail !== undefined && { recoveryEmail: data.recoveryEmail }),
        ...(data.notes !== undefined && { notes: data.notes }),
      },
    });
  }

  async delete(id: string) {
    const account = await this.prisma.agentAccount.findUnique({ where: { id } });
    if (!account) throw new NotFoundException("AgentAccount not found");
    await this.prisma.agentAccount.delete({ where: { id } });
    return { deleted: true, loginEmail: account.loginEmail };
  }

  // ── Actions ──

  /**
   * Trigger phone-verify for an agent account.
   * Creates PHONE_VERIFY task via BullMQ → Worker → OAuth + phone verify.
   */
  async triggerPhoneVerify(id: string) {
    const account = await this.prisma.agentAccount.findUnique({ where: { id } });
    if (!account || account.archivedAt) throw new NotFoundException("子号不存在或已归档");

    // Get available phones
    const phones = await this.prisma.phonePool.findMany({
      where: { status: "available" },
      orderBy: { usedCount: "asc" },
      take: 5,
      select: { phoneNumber: true, countryCode: true, smsUrl: true },
    });

    const payload: AutomationPayload = {
      action: "phone-verify",
      credentials: {
        email: account.loginEmail,
        password: account.loginPassword,
        totpSecret: account.totpSecret ?? undefined,
      },
      phones: phones.length > 0 ? phones : undefined,
    };

    const task = await this.prisma.task.create({
      data: {
        type: TASK_TYPES.phoneVerify as any,
        status: "PENDING",
        source: "agent-account",
        payload: JSON.stringify({ action: "phone-verify", email: account.loginEmail }),
      },
    });

    await this.automationQueue.add("phone-verify", { ...payload, taskId: task.id }, {
      ...JOB_DEFAULTS,
      jobId: `automation-${task.id}`,
    });

    await this.prisma.agentAccount.update({
      where: { id },
      data: { lastTaskId: task.id },
    });

    return { taskId: task.id, email: account.loginEmail, status: "PENDING" };
  }

  /**
   * Trigger OAuth for an agent account (to get refresh_token without phone verify).
   */
  async triggerOAuth(id: string, smsUnlockCode?: string, opts?: { disableSmsUnlock?: boolean }) {
    const account = await this.prisma.agentAccount.findUnique({ where: { id } });
    if (!account) throw new NotFoundException("AgentAccount not found");
    if (account.archivedAt || account.banned) throw new BadRequestException("该子号已停用");
    if (!account.loginPassword?.trim()) {
      throw new BadRequestException("该子号缺少登录密码，请使用 AdsPower 或手动授权");
    }
    if (account.lastTaskId) {
      const active = await this.prisma.task.findUnique({
        where: { id: account.lastTaskId },
        select: { type: true, status: true },
      });
      if (
        active &&
        active.type === TASK_TYPES.oauthAuthorize &&
        (active.status === "PENDING" || active.status === "RUNNING")
      ) {
        throw new BadRequestException("该子号已有自动授权任务正在执行中");
      }
    }

    const trimmedCode = smsUnlockCode?.trim();
    const payload: AutomationPayload = {
      action: "oauth",
      credentials: {
        email: account.loginEmail,
        password: account.loginPassword,
        totpSecret: account.totpSecret ?? undefined,
      },
      ...(trimmedCode ? { smsUnlockCode: trimmedCode } : {}),
      ...(opts?.disableSmsUnlock ? { disableSmsUnlock: true } : {}),
    };

    const task = await this.prisma.task.create({
      data: {
        type: TASK_TYPES.oauthAuthorize as any,
        status: "PENDING",
        source: "agent-account",
        payload: JSON.stringify({
          action: "oauth",
          email: account.loginEmail,
          childAccountId: account.id,
          accountRole: "child",
          ...(opts?.disableSmsUnlock === true ? { disableSmsUnlock: true } : {}),
        }),
      },
    });

    await this.prisma.agentAccount.update({
      where: { id },
      data: { lastTaskId: task.id },
    });

    await this.automationQueue.add("oauth", { ...payload, taskId: task.id }, {
      ...JOB_DEFAULTS,
      jobId: `automation-${task.id}`,
    }).catch(async (error) => {
      await this.prisma.task.updateMany({
        where: { id: task.id, status: "PENDING" },
        data: { status: "FAILED_FINAL", lastErrorCode: "OAUTH_QUEUE_FAILED", finishedAt: new Date() },
      });
      throw error;
    });

    return { taskId: task.id, email: account.loginEmail, status: "PENDING" };
  }

  /**
   * Trigger accept-invite for an agent account.
   */
  async triggerAcceptInvite(id: string, opts?: { disableSmsUnlock?: boolean; skipRtCapture?: boolean }) {
    const account = await this.prisma.agentAccount.findUnique({ where: { id } });
    if (!account) throw new NotFoundException("AgentAccount not found");

    const child = (await this.memberships()).find(row => row.id === id);
    if (child?.joinState) throw new BadRequestException("已有进组任务，请先确认同步结果");
    if (!child || child.isMother || child.banned || child?.health?.blocked || (child?.memberships.length ?? 0) > 1)
      throw new BadRequestException("账号身份或所属家庭组需要人工核对");
    const member = child?.memberships[0];
    if (member?.status === "ACTIVE") throw new BadRequestException("该子号已加入家庭组");
    const target = member?.familyGroup;

    const payload: AutomationPayload = {
      action: "accept-invite",
      credentials: {
        email: account.loginEmail,
        password: account.loginPassword,
        totpSecret: account.totpSecret ?? undefined,
      },
      ...(opts?.disableSmsUnlock ? { disableSmsUnlock: true } : {}),
      ...(opts?.skipRtCapture ? { skipRtCapture: true } : {}),
    };

    const task = await this.prisma.task.create({
      data: {
        type: TASK_TYPES.acceptInvite as any,
        status: "PENDING",
        source: target ? "console-family" : "agent-account",
        familyGroupId: target?.id,
        accountId: target?.accountId,
        payload: JSON.stringify({
          action: "accept-invite",
          email: account.loginEmail,
          memberEmail: account.loginEmail,
          childAccountId: account.id,
          accountRole: "child",
          ...(target?.id ? { familyGroupId: target.id } : {}),
          ...(target?.account?.loginEmail ? { motherEmail: target.account.loginEmail } : {}),
          ...(opts?.disableSmsUnlock === true ? { disableSmsUnlock: true } : {}),
          ...(opts?.skipRtCapture === true ? { skipRtCapture: true } : {}),
        }),
      },
    });

    await this.prisma.agentAccount.update({
      where: { id },
      data: { lastTaskId: task.id },
    });
    await this.automationQueue.add("accept-invite", { ...payload, taskId: task.id }, {
      ...JOB_DEFAULTS,
      jobId: `automation-${task.id}`,
    }).catch(async error => {
      await this.prisma.task.updateMany({
        where: { id: task.id, status: "PENDING" },
        data: { status: "FAILED_FINAL", lastErrorCode: "JOIN_QUEUE_FAILED", finishedAt: new Date() },
      });
      throw error;
    });

    return { taskId: task.id, email: account.loginEmail, status: "PENDING" };
  }

  /**
   * Batch action: trigger a specific action for multiple accounts.
   */
  async batchAction(ids: string[], action: "phone-verify" | "oauth" | "accept-invite") {
    const results: Array<{ id: string; email: string; taskId?: string; error?: string }> = [];
    for (const id of ids) {
      try {
        let result;
        switch (action) {
          case "phone-verify":
            result = await this.triggerPhoneVerify(id);
            break;
          case "oauth":
            result = await this.triggerOAuth(id);
            break;
          case "accept-invite":
            result = await this.triggerAcceptInvite(id);
            break;
        }
        results.push({ id, email: result.email, taskId: result.taskId });
      } catch (err) {
        results.push({ id, email: "", error: err instanceof Error ? err.message : String(err) });
      }
    }
    return {
      total: ids.length,
      queued: results.filter((r) => r.taskId).length,
      failed: results.filter((r) => r.error).length,
      results,
    };
  }

  // ── Status update hooks (called by worker/controller) ──

  /**
   * Called after OAuth/phone-verify task succeeds.
   * Auto-captures refresh_token and updates status.
   */
  async onTokenObtained(email: string, refreshToken: string) {
    const account = await this.prisma.agentAccount.findUnique({
      where: { loginEmail: email },
    });
    if (!account) return; // Not an agent account — ignore

    // Only advance status if currently REGISTERED
    const newStatus = account.status === "REGISTERED" ? "PHONE_VERIFIED" : account.status;

    await this.prisma.agentAccount.update({
      where: { loginEmail: email },
      data: {
        refreshToken,
        tokenObtainedAt: new Date(),
        status: newStatus as any,
      },
    });

    this.logger.log(`Token captured for agent account ${email}, status → ${newStatus}`);
  }

  /**
   * Called after accept-invite task succeeds.
   */
  async onJoinedGroup(email: string, familyGroupId?: string) {
    const account = await this.prisma.agentAccount.findUnique({
      where: { loginEmail: email },
    });
    if (!account) return;

    await this.prisma.agentAccount.update({
      where: { loginEmail: email },
      data: {
        status: "IN_GROUP",
        familyGroupId: familyGroupId ?? account.familyGroupId,
      },
    });

    this.logger.log(`Agent account ${email} joined group, status → IN_GROUP`);
  }

  /**
   * Called after CLIProxy upload succeeds.
   */
  async onUploaded(email: string) {
    const account = await this.prisma.agentAccount.findUnique({
      where: { loginEmail: email },
    });
    if (!account) return;

    await this.prisma.agentAccount.update({
      where: { loginEmail: email },
      data: {
        status: "UPLOADED",
        uploadedAt: new Date(),
      },
    });
  }

  /**
   * Called after CLIProxy delete.
   */
  async onRemoved(email: string) {
    const account = await this.prisma.agentAccount.findUnique({
      where: { loginEmail: email },
    });
    if (!account) return;

    await this.prisma.agentAccount.update({
      where: { loginEmail: email },
      data: {
        status: "REMOVED",
        removedAt: new Date(),
      },
    });
  }

  // ── Token extraction from completed tasks ──

  /**
   * Retroactively extract refresh_token from a completed phone-verify/OAuth task.
   * Used when the auto-capture didn't fire (e.g. older tasks before the fix).
   */
  async extractTokenFromTask(agentAccountId: string) {
    const account = await this.prisma.agentAccount.findUnique({ where: { id: agentAccountId } });
    if (!account) throw new NotFoundException("AgentAccount not found");

    // Find the most recent SUCCESS task for this email
    const recentTasks = await this.prisma.task.findMany({
      where: {
        status: "SUCCESS",
        type: { in: ["PHONE_VERIFY", "OAUTH_AUTHORIZE"] },
        payload: { contains: account.loginEmail },
      },
      orderBy: { updatedAt: "desc" },
      take: 5,
      select: { id: true, payload: true, type: true, updatedAt: true },
    });

    if (recentTasks.length === 0) {
      throw new BadRequestException(
        `没有找到 ${account.loginEmail} 的成功验证任务。请先运行手机验证或OAuth。`
      );
    }

    // Try to extract refresh_token from each task's payload
    for (const task of recentTasks) {
      try {
        const payload = JSON.parse(task.payload ?? "{}");
        const refreshToken = payload?.token?.refresh_token
          ?? payload?.result?.refresh_token;

        if (refreshToken && typeof refreshToken === "string") {
          // Older tasks could report SUCCESS despite a pending verification.
          const newStatus = account.status === "REGISTERED" && !payload.validationRequired && !payload.restrictedAge
            ? "PHONE_VERIFIED" : account.status;
          await this.prisma.agentAccount.update({
            where: { id: agentAccountId },
            data: {
              refreshToken,
              tokenObtainedAt: new Date(),
              status: newStatus as any,
              lastTaskId: task.id,
            },
          });

          this.logger.log(
            `Token extracted from task ${task.id} for ${account.loginEmail}, status → ${newStatus}`
          );

          return {
            success: true,
            email: account.loginEmail,
            status: newStatus,
            taskId: task.id,
            message: `已从任务 ${task.id.slice(-6)} 提取Token并保存`,
          };
        }
      } catch {
        continue;
      }
    }

    throw new BadRequestException(
      `找到 ${recentTasks.length} 个成功任务，但均未包含有效的 refresh_token。请重新运行手机验证。`
    );
  }

  // ── Private helpers ──

  private extractTotp(raw: string): string {
    const trimmed = raw.trim();
    const urlMatch = trimmed.match(/2fa\.live\/tok\/([a-z0-9]+)/i);
    if (urlMatch) return urlMatch[1].toUpperCase();
    return trimmed.replace(/[\s\-=]/g, "").toUpperCase();
  }

  // ── Pool management ──

  /**
   * Batch move accounts from pending pool to no_ban or ban_risk pool.
   * Prerequisite: accounts must have refreshToken + familyGroupId.
   * Returns the tokens for the user to copy.
   */
  async batchMoveToPool(ids: string[], targetPool: "no_ban" | "ban_risk") {
    if (!ids.length) throw new BadRequestException("ids is required");
    if (targetPool !== "no_ban" && targetPool !== "ban_risk")
      throw new BadRequestException("targetPool must be no_ban or ban_risk");

    const accounts = await this.prisma.agentAccount.findMany({
      where: { archivedAt: null, id: { in: ids }, pool: "pending" },
    });

    const moved: Array<{ id: string; email: string; token: string }> = [];
    const errors: Array<{ id: string; email: string; error: string }> = [];

    for (const acc of accounts) {
      if (!acc.refreshToken) {
        errors.push({ id: acc.id, email: acc.loginEmail, error: "没有Token" });
        continue;
      }
      if (!acc.familyGroupId) {
        errors.push({ id: acc.id, email: acc.loginEmail, error: "未进组" });
        continue;
      }

      // Find the mother account for this family group
      const group = await this.prisma.familyGroup.findUnique({
        where: { id: acc.familyGroupId },
        select: { id: true, accountId: true },
      });

      await this.prisma.agentAccount.update({
        where: { id: acc.id },
        data: {
          pool: targetPool,
          banned: false,
          uploadedToPool: new Date(),
          motherAccountId: group?.accountId ?? null,
          motherGroupId: group?.id ?? null,
          status: "UPLOADED",
          uploadedAt: new Date(),
        },
      });
      moved.push({ id: acc.id, email: acc.loginEmail, token: acc.refreshToken });
    }

    // Check if some IDs were not found in pending pool
    const foundIds = new Set(accounts.map(a => a.id));
    for (const id of ids) {
      if (!foundIds.has(id)) {
        errors.push({ id, email: "", error: "未找到或不在未上号池" });
      }
    }

    return {
      total: ids.length,
      moved: moved.length,
      failed: errors.length,
      tokenText: moved.map(m => m.token).join("\n"),
      moved_accounts: moved,
      errors,
    };
  }

  /**
   * Toggle banned status for an account in no_ban or ban_risk pool.
   */
  async toggleBanned(id: string) {
    const account = await this.prisma.agentAccount.findUnique({ where: { id } });
    if (!account) throw new NotFoundException("AgentAccount not found");
    if (account.pool === "pending") throw new BadRequestException("未上号子号不能标记封号状态");

    const newBanned = !account.banned;
    await this.prisma.agentAccount.update({
      where: { id },
      data: { banned: newBanned },
    });
    return { id, email: account.loginEmail, banned: newBanned };
  }

  /**
   * Get mother account options for the "进组" selection dialog.
   * Returns each mother account with:
   *   - Pool child count (AgentAccounts linked to this mother)
   *   - Family group member count
   *   - Available slots
   *   - Subscription expiry
   */
  async memberships(includeArchived = false) {
    const [children, members, authorized, mothers] = await this.prisma.$transaction([
      this.prisma.agentAccount.findMany({
        where: includeArchived ? {} : { archivedAt: null },
        select: { archivedAt: true, archiveReason: true, archiveNote: true, id: true, loginEmail: true, loginPassword: true, banned: true, health:true, autoCheckAt:true, autoCheckNote:true, lastTaskId: true }, orderBy: { createdAt: "desc" },
      }),
      this.prisma.familyMember.findMany({
        where: { status: { in: ["ACTIVE", "PENDING"] } },
        select: { email: true, status: true, createdAt: true, joinedAt: true, familyGroup: { select: {
          id: true, accountId: true, groupName: true, availableSlots: true, memberCount: true, lastSyncedAt: true,
          account: { select: { id: true, loginEmail: true, subscriptionPlan: true, subscriptionStatus: true, subscriptionExpiresAt: true, archivedAt: true, health: true } },
        } } },
      }),
      this.prisma.agentAccount.findMany({ where: { refreshToken: { not: null }, NOT: { refreshToken: "" } }, select: { id: true } }),
      this.prisma.account.findMany({ select: { loginEmail: true } }),
    ]);
    const tokens = new Set(authorized.map(row => row.id));
    const key = (email: string) => email.trim().toLowerCase();
    const owners = new Set(mothers.map(row => key(row.loginEmail)));
    const index = new Map<string, typeof members>();
    for (const row of members) {
      const email = key(row.email);
      const matches = index.get(email) ?? [];
      matches.push(row);
      index.set(email, matches);
    }
    const taskIds = children.flatMap(c => c.lastTaskId ? [c.lastTaskId, "join-sync-" + c.lastTaskId] : []);
    const tasks = await this.prisma.task.findMany({
      where: {
        id: { in: taskIds },
        source: { in: ["console-family", "after-family-join", "agent-account"] },
      },
      select: {
        id: true,
        type: true,
        source: true,
        status: true,
        lastErrorMessage: true,
        finishedAt: true,
        createdAt: true,
        familyGroup: { select: { lastSyncedAt: true } },
      },
    });
    const taskById = new Map(tasks.map(task => [task.id, task]));
    const verificationStore = this.readVerificationStore();
    return children.map(({lastTaskId, loginPassword, ...child}) => {
      const memberships = index.get(key(child.loginEmail)) ?? [];
      const lastTask = lastTaskId ? taskById.get(lastTaskId) : undefined;
      const join = lastTask && lastTask.source !== "agent-account" ? lastTask : undefined;
      let joinState: string | null = null;
      if (join && !memberships.some(m => m.status === "ACTIVE")) {
        const sync = taskById.get("join-sync-" + lastTaskId);
        if (join.status === "PENDING" || join.status === "RUNNING") joinState = "进组中";
        else if (join.status === "INVITE_SENT") joinState = sync && ["FAILED_FINAL","MANUAL_REVIEW","CANCELLED"].includes(sync.status) ? "已接受，待核对母号" : "已接受，正在同步母号";
        else if (join.status === "SUCCESS") {
          const lastRead = join.familyGroup?.lastSyncedAt;
          const syncing = sync?.status === "PENDING" || sync?.status === "RUNNING";
          const needsRead = !lastRead || lastRead < (sync?.finishedAt ?? join.finishedAt ?? join.createdAt);
          if (syncing || needsRead) {
            const failed = sync ? !syncing && sync.status !== "SUCCESS" : Date.now() - join.createdAt.getTime() > 600000;
            joinState = failed ? "已接受，待核对母号" : "已接受，正在同步母号";
          }
        }
      }
      let oauthState: string | null = null;
      let oauthError: string | null = null;
      if (lastTask && lastTask.type === TASK_TYPES.oauthAuthorize) {
        if (lastTask.status === "PENDING" || lastTask.status === "RUNNING") {
          oauthState = "授权中";
        } else if (lastTask.status === "MANUAL_REVIEW") {
          oauthState = "需人工核对";
          oauthError = lastTask.lastErrorMessage ?? null;
        } else if (lastTask.status === "FAILED_FINAL" || lastTask.status === "FAILED_RETRYABLE") {
          oauthState = "授权失败";
          oauthError = lastTask.lastErrorMessage ?? null;
        }
      }
      const ver = verificationStore[child.id];
      const staleUnlock =
        ver?.status === "UNLOCKING" &&
        Date.now() - new Date(ver.checkedAt).getTime() > 10 * 60_000;
      const normalizedMemberships = memberships.map((m) => ({
        ...m,
        familyGroup: {
          ...m.familyGroup,
          account: {
            ...m.familyGroup.account,
            health: childHealth((m.familyGroup.account as any).health) ?? null,
          },
        },
      }));
      return {
        ...child,
        health: childHealth(child.health),
        autoCheckNote: this.checking.has(child.id) ? "检测中" : child.autoCheckNote,
        hasPassword: Boolean(loginPassword?.trim()),
        joinState,
        oauthState,
        oauthError,
        lastTaskId: lastTaskId ?? null,
        lastTask: lastTask
          ? {
              id: lastTask.id,
              type: lastTask.type,
              status: lastTask.status,
              createdAt: lastTask.createdAt,
              finishedAt: lastTask.finishedAt,
              lastErrorMessage: lastTask.lastErrorMessage,
            }
          : null,
        hasToken: tokens.has(child.id),
        isMother: owners.has(key(child.loginEmail)),
        memberships: normalizedMemberships,
        verificationStatus: staleUnlock ? "CHECK_FAILED" : (ver?.status ?? null),
        verificationCheckedAt: ver?.checkedAt ?? null,
        verificationReason: staleUnlock ? "二验状态超时，请重新检查" : (ver?.reason ?? null),
        smsUnlockUsed: ver?.smsUnlockUsed ?? false,
      };
    });
  }

  // ── 2nd Verification (VALIDATION_REQUIRED) Check & Batch SMS Unlock ──

  private getVerificationStorePath(): string {
    const baseDir = path.dirname(this.getRosettaDataDir());
    return path.join(baseDir, "child-verification-status.json");
  }

  private readVerificationStore(): Record<string, {
    status: "VERIFIED" | "NEEDS_VERIFICATION" | "UNLOCKING" | "CHECK_FAILED";
    checkedAt: string;
    reason?: string;
    smsUnlockUsed?: boolean;
    smsUnlockJobToken?: string;
    projectId?: string;
  }> {
    const file = this.getVerificationStorePath();
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch { /* ignore corrupted cache */ }
    return {};
  }

  private writeVerificationRecord(
    accountId: string,
    record: {
      status: "VERIFIED" | "NEEDS_VERIFICATION" | "UNLOCKING" | "CHECK_FAILED";
      checkedAt: string;
      reason?: string;
      smsUnlockUsed?: boolean;
      smsUnlockJobToken?: string;
      projectId?: string;
    },
  ) {
    const file = this.getVerificationStorePath();
    const store = this.readVerificationStore();
    store[accountId] = record;
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(store, null, 2), "utf8");
  }

  private parseSmsUnlockCodes(raw?: string | string[]): string[] {
    const parts = Array.isArray(raw)
      ? raw.flatMap((item) => String(item || "").split(/[\s,;]+/))
      : String(raw || "").split(/[\s,;]+/);
    const seen = new Set<string>();
    const codes: string[] = [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        codes.push(trimmed);
      }
    }
    return codes;
  }

  private maskSmsUnlockCode(code: string): string {
    if (code.length <= 14) return "••••";
    return `${code.slice(0, 10)}…${code.slice(-4)}`;
  }

  private getSmsUnlockBaseUrl(): string {
    return (process.env.SMS_UNLOCK_BASE_URL || "https://dispatch.aimgen.tech").replace(/\/+$/, "");
  }

  private getSmsUnlockCodesStorePath(): string {
    const baseDir = path.dirname(this.getRosettaDataDir());
    return path.join(baseDir, "sms-unlock-codes.json");
  }

  private readSavedSmsUnlockCodes(): { codes: string[]; updatedAt: string | null } {
    const file = this.getSmsUnlockCodesStorePath();
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { codes?: unknown; updatedAt?: unknown };
        const codes = Array.isArray(parsed?.codes)
          ? this.parseSmsUnlockCodes(parsed.codes.map((c) => String(c || "")))
          : [];
        const updatedAt = typeof parsed?.updatedAt === "string" ? parsed.updatedAt : null;
        return { codes, updatedAt };
      }
    } catch { /* ignore corrupted store */ }
    return { codes: [], updatedAt: null };
  }

  private writeSavedSmsUnlockCodes(codes: string[]): { codes: string[]; updatedAt: string } {
    const deduped = this.parseSmsUnlockCodes(codes);
    const updatedAt = new Date().toISOString();
    const file = this.getSmsUnlockCodesStorePath();
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ codes: deduped, updatedAt }, null, 2), "utf8");
    return { codes: deduped, updatedAt };
  }

  private async validateSmsUnlockCodes(codes: string[]): Promise<{
    serviceEnabled: boolean;
    usableItems: Array<{ code: string; isMetered: boolean }>;
    itemByCode: Map<string, { valid: boolean; canSubmit: boolean; mode?: string; status?: string }>;
    pollTimeoutSec?: number;
    error?: string;
  }> {
    const itemByCode = new Map<string, { valid: boolean; canSubmit: boolean; mode?: string; status?: string }>();
    const uniqueCodes = this.parseSmsUnlockCodes(codes);
    if (uniqueCodes.length === 0) {
      return { serviceEnabled: true, usableItems: [], itemByCode };
    }
    const baseUrl = this.getSmsUnlockBaseUrl();
    const usableItems: Array<{ code: string; isMetered: boolean }> = [];
    const seenUsable = new Set<string>();
    let pollTimeoutSec: number | undefined;
    const BATCH_SIZE = 10;

    try {
      for (let i = 0; i < uniqueCodes.length; i += BATCH_SIZE) {
        const batch = uniqueCodes.slice(i, i + BATCH_SIZE);
        const res = await proxyAwareFetch(
          isLocalUrl(baseUrl) ? undefined : familyProxyUrl(process.env),
          `${baseUrl}/api/sms-unlock/validate`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(batch.length === 1 ? { code: batch[0] } : { codes: batch }),
            signal: AbortSignal.timeout(15_000),
          },
        );
        const data = (await res.json().catch(() => ({}))) as {
          serviceEnabled?: boolean;
          code?: string;
          valid?: boolean;
          mode?: string;
          status?: string;
          canSubmit?: boolean;
          pollTimeoutSec?: number;
          items?: Array<{ code?: string; valid?: boolean; mode?: string; status?: string; canSubmit?: boolean }>;
          error?: string;
        };
        if (!res.ok) {
          return { serviceEnabled: false, usableItems: [], itemByCode, error: data.error || `HTTP ${res.status}` };
        }
        if (data.serviceEnabled === false) {
          return { serviceEnabled: false, usableItems: [], itemByCode, error: "二验服务当前维护中" };
        }
        if (typeof data.pollTimeoutSec === "number" && data.pollTimeoutSec > 0) {
          pollTimeoutSec = pollTimeoutSec ? Math.max(pollTimeoutSec, data.pollTimeoutSec) : data.pollTimeoutSec;
        }
        const items = Array.isArray(data.items) ? data.items : [];
        let batchMatched = false;
        for (const item of items) {
          if (item.code) {
            batchMatched = true;
            const canSubmit = Boolean(item.valid && item.canSubmit && item.mode === "auto_sms");
            itemByCode.set(item.code, {
              valid: Boolean(item.valid),
              canSubmit,
              mode: item.mode,
              status: item.status,
            });
            if (canSubmit && !seenUsable.has(item.code)) {
              seenUsable.add(item.code);
              usableItems.push({
                code: item.code,
                isMetered: item.code.toUpperCase().startsWith("GUNLOCKBILL-"),
              });
            }
          }
        }
        if (!batchMatched && data.code) {
          const canSubmit = Boolean(data.canSubmit && data.mode === "auto_sms");
          itemByCode.set(data.code, {
            valid: data.valid !== false && canSubmit,
            canSubmit,
            mode: data.mode,
            status: data.status,
          });
          if (canSubmit && !seenUsable.has(data.code)) {
            seenUsable.add(data.code);
            usableItems.push({
              code: data.code,
              isMetered: data.code.toUpperCase().startsWith("GUNLOCKBILL-"),
            });
          }
        }
      }
      return {
        serviceEnabled: true,
        usableItems,
        itemByCode,
        pollTimeoutSec,
      };
    } catch (err) {
      return {
        serviceEnabled: false,
        usableItems: [],
        itemByCode,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getSmsUnlockCodeStatus() {
    const saved = this.readSavedSmsUnlockCodes();
    const envCodes = this.parseSmsUnlockCodes(process.env.SMS_UNLOCK_CODES);
    const configured = this.parseSmsUnlockCodes([...saved.codes, ...envCodes]);
    const checkedAt = new Date().toISOString();
    if (configured.length === 0) {
      return {
        serviceEnabled: true,
        hasConfiguredCodes: false,
        configuredCount: 0,
        availableCount: 0,
        availableCodes: [] as string[],
        hasMeteredCode: false,
        savedCodes: [] as Array<{
          code: string;
          masked: string;
          isMetered: boolean;
          valid: boolean | null;
          canSubmit: boolean | null;
          status?: string;
        }>,
        envCount: 0,
        envAvailableCount: 0,
        updatedAt: saved.updatedAt,
        checkedAt,
      };
    }
    const validation = await this.validateSmsUnlockCodes(configured);
    const hasValidationError = Boolean(validation.error);
    const savedCodes = saved.codes.map((code) => {
      const info = validation.itemByCode.get(code);
      return {
        code,
        masked: this.maskSmsUnlockCode(code),
        isMetered: code.toUpperCase().startsWith("GUNLOCKBILL-"),
        valid: hasValidationError ? null : Boolean(info?.valid),
        canSubmit: hasValidationError ? null : Boolean(info?.canSubmit),
        status: info?.status,
      };
    });
    const envAvailableCount = envCodes.filter((c) => validation.itemByCode.get(c)?.canSubmit).length;
    return {
      serviceEnabled: validation.serviceEnabled,
      hasConfiguredCodes: true,
      configuredCount: configured.length,
      availableCount: validation.usableItems.length,
      availableCodes: validation.usableItems.map((i) => this.maskSmsUnlockCode(i.code)),
      hasMeteredCode: validation.usableItems.some((i) => i.isMetered),
      savedCodes,
      envCount: envCodes.length,
      envAvailableCount,
      updatedAt: saved.updatedAt,
      checkedAt,
      ...(validation.error ? { error: validation.error } : {}),
    };
  }

  async addSmsUnlockCodes(rawCodes: string[] | string) {
    const incoming = this.parseSmsUnlockCodes(rawCodes);
    if (incoming.length === 0) {
      throw new BadRequestException("请输入至少一个有效的二验激活码");
    }
    const existing = this.readSavedSmsUnlockCodes().codes;
    const merged = this.parseSmsUnlockCodes([...existing, ...incoming]);
    const addedCount = merged.length - existing.length;
    this.writeSavedSmsUnlockCodes(merged);
    const status = await this.getSmsUnlockCodeStatus();
    return { addedCount, ...status };
  }

  async deleteSmsUnlockCodes(options: { code?: string; codes?: string[]; clearAll?: boolean }) {
    const existing = this.readSavedSmsUnlockCodes().codes;
    let next: string[];
    if (options.clearAll) {
      next = [];
    } else {
      const toRemove = new Set(
        this.parseSmsUnlockCodes([
          ...(options.code ? [options.code] : []),
          ...(options.codes ?? []),
        ]),
      );
      if (toRemove.size === 0) {
        throw new BadRequestException("请指定要删除的激活码");
      }
      next = existing.filter((c) => !toRemove.has(c));
    }
    const removedCount = existing.length - next.length;
    this.writeSavedSmsUnlockCodes(next);
    const status = await this.getSmsUnlockCodeStatus();
    return { removedCount, ...status };
  }

  private readonly checking = new Set<string>();
  private readonly delayedTierRechecked = new Map<string, number>();

  private autoBusy = false;
  private autoResumeAt = 0;

  // Only consume explicit import/join events. Never scan the existing pool for stale results.
  @Interval(5000)
  async processAutoCheck() {
    if (process.env.FAMILY_AUTO_CHECKS !== "true" || this.autoBusy ||
        familyProbeQueue.busyCount >= 2 || Date.now() < this.autoResumeAt) return;
    this.autoBusy = true;
    try {
      const pending = await this.prisma.agentAccount.findMany({
        where: { archivedAt: null, autoCheckAt: { lte: new Date() }, banned: false, refreshToken: { not: null },
          NOT: { refreshToken: "" } },
        select: { id: true, autoCheckAt: true },
        orderBy: { autoCheckAt: "asc" },
      });
      if (!pending.length || familyProbeQueue.busyCount >= 2) return;
      const records = this.readVerificationStore();
      const next = pending.find(({id}) => {
        if (this.checking.has(id)) return false;
        const v = records[id];
        return v?.status !== "UNLOCKING" || Date.now() - Date.parse(v.checkedAt) >= 600000;
      });
      if (!next?.autoCheckAt) return;
      const result = await this.checkVerificationStatus(next.id, next.autoCheckAt);
      if (result?.stopBatch) this.autoResumeAt = Date.now() + 120000;
    } catch {
      this.logger.warn("子号自动检测未完成，请核对子号状态");
    } finally {
      this.autoBusy = false;
    }
  }

  async checkVerificationStatus(id: string, dueAt?: Date) {
    return familyProbeQueue.run("child:" + id, async () => {
      this.checking.add(id);
      try {
        const acc = await this.prisma.agentAccount.findUnique({
          where: { id },
          select: { archivedAt: true, loginEmail: true, refreshToken: true, banned: true, health: true, updatedAt: true, autoCheckAt: true, autoCheckGroup: true },
        });
        if (!acc?.refreshToken?.trim() || acc.archivedAt || acc.banned)
          throw new BadRequestException("子号未授权或已手动停用");
        if (dueAt && await this.prisma.account.findFirst({
          where: { loginEmail: { equals: acc.loginEmail, mode: "insensitive" } }, select: { id: true },
        })) {
          await this.prisma.agentAccount.updateMany({
            where: { id, autoCheckAt: dueAt }, data: { autoCheckAt: null, autoCheckNote: "母号已跳过" },
          });
          return;
        }
        const previous = this.readVerificationStore()[id];
        if (previous?.status === "UNLOCKING" && Date.now() - Date.parse(previous.checkedAt) < 600000)
          throw new BadRequestException("该子号正在二验");
        if (dueAt && acc.autoCheckAt?.getTime() !== dueAt.getTime()) return;
        if (acc.autoCheckAt) {
          const joined = !acc.autoCheckGroup || await this.prisma.familyMember.count({
            where: { familyGroupId: acc.autoCheckGroup, status: "ACTIVE",
              email: { equals: acc.loginEmail, mode: "insensitive" } },
          });
          // Consume before dispatch. When membership is still PENDING (!joined), clear autoCheckGroup too
          // so the PostgreSQL roster trigger will re-arm autoCheckAt once status transitions PENDING -> ACTIVE.
          const claim = await this.prisma.agentAccount.updateMany({
            where: { id, updatedAt: acc.updatedAt, autoCheckAt: acc.autoCheckAt, banned: false },
            data: {
              autoCheckAt: null,
              ...(joined ? {} : { autoCheckGroup: null }),
              updatedAt: acc.updatedAt,
              autoCheckNote: joined ? "检测中断时请手动重试" : null,
            },
          });
          if (!claim.count) throw new BadRequestException("检测状态已变化");
          if (dueAt && !joined) return;
        }
        const probe = await probeHealth(new URLSearchParams({
          client_id: ANTIGRAVITY_OAUTH_CLIENT_ID,
          client_secret: ANTIGRAVITY_OAUTH_CLIENT_SECRET,
          grant_type: "refresh_token",
          refresh_token: acc.refreshToken.trim(),
        }).toString(), acc.loginEmail);
        const prior = childHealth(acc.health);
        if (probe.stopBatch || (prior?.blocked && !probe.health.blocked && probe.status !== "VERIFIED")) {
          if (acc.autoCheckAt) await this.prisma.agentAccount.updateMany({
            where: { id, autoCheckAt: null, updatedAt: acc.updatedAt },
            data: { autoCheckNote: probe.reason || "本次未确认，保留原检测记录" },
          });
          return { ...probe, retained: true };
        }

        // One-shot 30s delayed recheck if newly joined into a real Ultra group and Google One propagation still transiently reports free-tier.
        let delayedRecheckAt: Date | null = null;
        if (probe.health.google === "OK" && probe.health.antigravity === "OK" && probe.health.paidTier === "free-tier") {
          const activeMem = await this.prisma.familyMember.findFirst({
            where: {
              status: "ACTIVE",
              email: { equals: acc.loginEmail, mode: "insensitive" },
              familyGroup: { account: { archivedAt: null } },
            },
            select: {
              familyGroupId: true,
              familyGroup: { select: { account: { select: { subscriptionPlan: true, subscriptionStatus: true, health: true } } } },
            },
          });
          const motherAcc = activeMem?.familyGroup?.account;
          const motherPaidTier = childHealth(motherAcc?.health)?.paidTier;
          const motherIsUltra =
            motherAcc?.subscriptionStatus === "ACTIVE" &&
            (Boolean(motherPaidTier && /ultra/i.test(motherPaidTier)) ||
              (!motherPaidTier && Boolean(motherAcc?.subscriptionPlan && /ultra/i.test(motherAcc.subscriptionPlan))));
          if (activeMem && motherIsUltra) {
            const key = `${id}:${activeMem.familyGroupId}`;
            const lastRecheck = this.delayedTierRechecked.get(key) ?? 0;
            if (Date.now() - lastRecheck > 10 * 60_000) {
              this.delayedTierRechecked.set(key, Date.now());
              delayedRecheckAt = new Date(Date.now() + 30_000);
            }
          }
        }

        const updated = await this.prisma.agentAccount.updateMany({
          where: { id, autoCheckAt: null, banned: false, loginEmail: acc.loginEmail, refreshToken: acc.refreshToken },
          data: {
            health: probe.health,
            autoCheckAt: delayedRecheckAt,
            autoCheckNote: delayedRecheckAt ? "刚入 Ultra 组暂显 free-tier，30 秒后自动复检" : null,
          },
        });
        if (!updated.count) throw new BadRequestException("账号已更新，检测结果未保存");
        const current = this.readVerificationStore()[id];
        if (current?.status !== "UNLOCKING" || current.checkedAt === previous?.checkedAt)
          this.writeVerificationRecord(id, {
            status: probe.status, reason: probe.reason, projectId: probe.projectId,
            checkedAt: probe.health.checkedAt, smsUnlockUsed: current?.smsUnlockUsed,
          });
        return { ...probe, retained: false, delayedRecheckScheduled: Boolean(delayedRecheckAt) };
      } finally {
        this.checking.delete(id);
      }
    });
  }

  async batchCheckVerification(opts?: { emails?: string[]; ids?: string[]; onlyInGroup?: boolean }) {
    const emailSet = new Set((opts?.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
    const idSet = new Set((opts?.ids ?? []).map((x) => x.trim()).filter(Boolean));
    const [candidates, activeMembers] = await Promise.all([
      this.prisma.agentAccount.findMany({
        where: {
          archivedAt: null,
          banned: false,
          refreshToken: { not: null },
          NOT: { refreshToken: "" },
        },
        select: { id: true, loginEmail: true, refreshToken: true },
        orderBy: { createdAt: "desc" },
      }),
      opts?.onlyInGroup
        ? this.prisma.familyMember.findMany({
            where: { status: "ACTIVE", familyGroup: { account: { archivedAt: null } } },
            select: { email: true },
          })
        : Promise.resolve([]),
    ]);
    const inGroupEmails = new Set(activeMembers.map((m) => m.email.trim().toLowerCase()));
    const targets = candidates.filter((c) => {
      if (!c.refreshToken?.trim()) return false;
      if (opts?.onlyInGroup && !inGroupEmails.has(c.loginEmail.toLowerCase())) return false;
      if (!emailSet.size && !idSet.size) return true;
      return idSet.has(c.id) || emailSet.has(c.loginEmail.toLowerCase());
    });

    const results: Array<{
      id: string;
      email: string;
      ok: boolean;
      status?: string;
      google?: string;
      antigravity?: string;
      paidTier?: string;
      reason?: string;
      error?: string;
    }> = [];
    await Promise.all(
      targets.map(async (t) => {
        try {
          const r = await this.checkVerificationStatus(t.id);
          results.push({
            id: t.id,
            email: t.loginEmail,
            ok: Boolean(r && r.health.google === "OK" && r.health.antigravity === "OK"),
            status: r?.status,
            google: r?.health.google,
            antigravity: r?.health.antigravity,
            paidTier: r?.health.paidTier,
            reason: r?.health.reason,
          });
        } catch (err) {
          results.push({
            id: t.id,
            email: t.loginEmail,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
    return { total: targets.length, results };
  }

  async archiveChildren(opts: {
    emails?: string[];
    ids?: string[];
    match?: "ag-disabled" | "google-disabled" | "phone-after-totp" | "password-invalid" | "verify-stuck" | "reauth-failed";
    reason?: string;
    note?: string;
    dryRun?: boolean;
  }) {
    const emailSet = new Set((opts.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
    const idSet = new Set((opts.ids ?? []).map((x) => x.trim()).filter(Boolean));
    const [candidates, activeMembers] = await Promise.all([
      this.prisma.agentAccount.findMany({
        where: { archivedAt: null },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.familyMember.findMany({
        where: { status: { in: ["ACTIVE", "PENDING"] }, familyGroup: { account: { archivedAt: null } } },
        select: {
          id: true,
          email: true,
          status: true,
          familyGroupId: true,
          familyGroup: { select: { accountId: true, account: { select: { loginEmail: true } } } },
        },
      }),
    ]);
    const taskIds = candidates.map((c) => c.lastTaskId).filter((x): x is string => Boolean(x));
    const tasks = taskIds.length
      ? await this.prisma.task.findMany({
          where: { id: { in: taskIds } },
          select: { id: true, type: true, status: true, lastErrorCode: true, lastErrorMessage: true },
        })
      : [];
    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    const memberByChild = new Map<string, Array<{ memberId: string; status: string; groupId: string; motherEmail: string }>>();
    for (const m of activeMembers) {
      const k = m.email.trim().toLowerCase();
      const arr = memberByChild.get(k) ?? [];
      arr.push({
        memberId: m.id,
        status: m.status,
        groupId: m.familyGroupId,
        motherEmail: m.familyGroup?.account?.loginEmail ?? "",
      });
      memberByChild.set(k, arr);
    }

    const matched: Array<{
      id: string;
      email: string;
      reason: string;
      note: string;
      activeMemberships: Array<{ memberId: string; status: string; groupId: string; motherEmail: string }>;
    }> = [];

    for (const c of candidates) {
      const h = childHealth(c.health);
      const t = c.lastTaskId ? taskMap.get(c.lastTaskId) : undefined;
      const lastErr = `${t?.lastErrorCode ?? ""} ${t?.lastErrorMessage ?? ""}`;
      let hit = false;
      let inferredReason = opts.reason?.trim() || "MANUAL";
      let inferredNote = opts.note?.trim() || "";

      const isPhoneChallengeAfterTotp = /phone verification|PHONE_CHALLENGE|手机.*验证|短信验证/i.test(lastErr);
      const isAgyVerifyStuck = h?.antigravity === "VERIFY" || /VALIDATION_REQUIRED|RESTRICTED_AGE/i.test(lastErr);
      const isAuthTaskFailure =
        t &&
        ["OAUTH_AUTHORIZE", "ACCEPT_INVITE", "SYNC_FAMILY_GROUP"].includes(t.type) &&
        ["FAILED_FINAL", "MANUAL_REVIEW"].includes(t.status);

      if (emailSet.has(c.loginEmail.toLowerCase()) || idSet.has(c.id)) {
        hit = true;
        if (!opts.reason) {
          if (h?.antigravity === "DISABLED" || c.banned) inferredReason = "AG_DISABLED";
          else if (h?.google === "DISABLED") inferredReason = "GOOGLE_DISABLED";
          else if (/password.*changed|wrong password|密码/i.test(lastErr)) inferredReason = "PASSWORD_INVALID";
          else if (isPhoneChallengeAfterTotp) inferredReason = "PHONE_AFTER_TOTP";
          else if (isAgyVerifyStuck) inferredReason = "VERIFY_REQUIRED";
          else if (h?.google === "REAUTH") inferredReason = "REAUTH_FAILED";
        }
      } else if (opts.match === "ag-disabled" && (h?.antigravity === "DISABLED" || c.banned)) {
        hit = true;
        inferredReason = "AG_DISABLED";
      } else if (opts.match === "google-disabled" && h?.google === "DISABLED") {
        hit = true;
        inferredReason = "GOOGLE_DISABLED";
      } else if (opts.match === "password-invalid" && /password.*changed|wrong password|密码/i.test(lastErr)) {
        hit = true;
        inferredReason = "PASSWORD_INVALID";
      } else if (opts.match === "phone-after-totp" && isPhoneChallengeAfterTotp) {
        hit = true;
        inferredReason = "PHONE_AFTER_TOTP";
      } else if (opts.match === "verify-stuck" && isAgyVerifyStuck) {
        hit = true;
        inferredReason = "VERIFY_REQUIRED";
      } else if (opts.match === "reauth-failed" && h?.google === "REAUTH" && isAuthTaskFailure) {
        hit = true;
        inferredReason = "REAUTH_FAILED";
      }

      if (!hit) continue;
      if (!inferredNote) {
        inferredNote = h?.reason || t?.lastErrorMessage?.slice(0, 160) || "";
      }
      matched.push({
        id: c.id,
        email: c.loginEmail,
        reason: inferredReason,
        note: inferredNote,
        activeMemberships: memberByChild.get(c.loginEmail.toLowerCase()) ?? [],
      });
    }

    if (opts.dryRun === true) {
      return { dryRun: true, count: matched.length, targets: matched };
    }

    const now = new Date();
    for (const m of matched) {
      await this.prisma.agentAccount.update({
        where: { id: m.id },
        data: {
          archivedAt: now,
          archiveReason: m.reason,
          archiveNote: m.note || null,
        },
      });
    }
    return { dryRun: false, count: matched.length, archived: matched };
  }

  async unarchiveChildren(opts: { emails?: string[]; ids?: string[]; dryRun?: boolean }) {
    const emailSet = new Set((opts.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
    const idSet = new Set((opts.ids ?? []).map((x) => x.trim()).filter(Boolean));
    const rows = await this.prisma.agentAccount.findMany({
      where: { archivedAt: { not: null } },
      select: { id: true, loginEmail: true, archiveReason: true, archivedAt: true },
    });
    const matched = rows.filter((r) => idSet.has(r.id) || emailSet.has(r.loginEmail.toLowerCase()));
    if (opts.dryRun === true) {
      return { dryRun: true, count: matched.length, targets: matched };
    }
    if (matched.length) {
      await this.prisma.agentAccount.updateMany({
        where: { id: { in: matched.map((m) => m.id) } },
        data: { archivedAt: null, archiveReason: null, archiveNote: null },
      });
    }
    return { dryRun: false, count: matched.length, unarchived: matched.map((m) => m.loginEmail) };
  }

  async batchSmsUnlock(ids: string[], rawCodes?: string[] | string) {
    const accounts = await this.prisma.agentAccount.findMany({
      where: { archivedAt: null, id: { in: ids }, banned: false },
      select: {
        id: true,
        loginEmail: true,
        loginPassword: true,
        totpSecret: true,
        refreshToken: true,
      },
    });
    if (accounts.length === 0) {
      throw new BadRequestException("未找到可二验的子号");
    }

    const inputCodes = this.parseSmsUnlockCodes(rawCodes);
    const savedCodes = this.readSavedSmsUnlockCodes().codes;
    const envCodes = this.parseSmsUnlockCodes(process.env.SMS_UNLOCK_CODES);
    const allCodes = this.parseSmsUnlockCodes([...inputCodes, ...savedCodes, ...envCodes]);
    if (allCodes.length === 0) {
      throw new BadRequestException("未配置二验激活码，请先在「二验码管理」中添加激活码");
    }

    const validation = await this.validateSmsUnlockCodes(allCodes);
    if (!validation.serviceEnabled) {
      throw new BadRequestException(validation.error || "二验服务当前不可用");
    }
    if (validation.usableItems.length === 0) {
      throw new BadRequestException("没有可用的二验激活码（已用完或无效），请输入新的激活码");
    }

    const metered = validation.usableItems.find((i) => i.isMetered);
    const singleUseQueue = validation.usableItems.filter((i) => !i.isMetered).map((i) => i.code);
    const pollTimeoutMs = Math.max((validation.pollTimeoutSec ?? 180) * 1000 + 120_000, 300_000);

    const submitted: Array<{ id: string; email: string; code: string }> = [];
    const skipped: Array<{ id: string; email: string; reason: string }> = [];

    for (const acc of accounts) {
      if (!acc.loginPassword?.trim()) {
        skipped.push({ id: acc.id, email: acc.loginEmail, reason: "缺少登录密码" });
        continue;
      }
      const code = singleUseQueue.shift() ?? metered?.code;
      if (!code) {
        skipped.push({ id: acc.id, email: acc.loginEmail, reason: "可用激活码数量不足" });
        continue;
      }

      this.writeVerificationRecord(acc.id, {
        status: "UNLOCKING",
        checkedAt: new Date().toISOString(),
        reason: `正在过二验 (${this.maskSmsUnlockCode(code)})`,
      });

      submitted.push({ id: acc.id, email: acc.loginEmail, code: this.maskSmsUnlockCode(code) });

      void this.runSmsUnlockForAccount(acc, code, pollTimeoutMs).catch((err) => {
        this.logger.warn(`[batchSmsUnlock] ${acc.loginEmail} unexpected error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }

    return {
      submitted: submitted.length,
      skipped: skipped.length,
      availableCodeCount: validation.usableItems.length,
      submittedAccounts: submitted,
      skippedAccounts: skipped,
    };
  }

  private async runSmsUnlockForAccount(
    acc: {
      id: string;
      loginEmail: string;
      loginPassword: string;
      totpSecret: string | null;
      refreshToken: string | null;
    },
    code: string,
    pollTimeoutMs: number,
  ) {
    const baseUrl = this.getSmsUnlockBaseUrl();
    const accountLine = acc.totpSecret?.trim()
      ? `${acc.loginEmail.trim()}----${acc.loginPassword.trim()}----${acc.totpSecret.trim()}`
      : `${acc.loginEmail.trim()}----${acc.loginPassword.trim()}`;

    const smsProxyUrl = isLocalUrl(baseUrl)
      ? undefined
      : familyProxyUrl(process.env, await resolveServerAccountProxySession(acc.loginEmail));
    let jobToken = "";
    try {
      const submitRes = await proxyAwareFetch(smsProxyUrl, `${baseUrl}/api/sms-unlock/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, accountLine }),
        signal: AbortSignal.timeout(20_000),
      });
      const data = (await submitRes.json().catch(() => ({}))) as {
        job?: { jobToken?: string; status?: string };
        jobs?: Array<{ jobToken?: string; status?: string }>;
        error?: string;
      };
      if (!submitRes.ok) {
        throw new Error(data.error || `HTTP ${submitRes.status}`);
      }
      const job = data.job ?? data.jobs?.[0];
      jobToken = job?.jobToken || "";
      if (!jobToken) {
        throw new Error(data.error || "Missing jobToken");
      }
      this.logger.log(`[batchSmsUnlock] Submitted ${acc.loginEmail} jobToken=${jobToken}`);
    } catch (err) {
      const reason = `提交二验失败: ${err instanceof Error ? err.message : String(err)}`;
      this.writeVerificationRecord(acc.id, {
        status: "NEEDS_VERIFICATION",
        checkedAt: new Date().toISOString(),
        reason,
      });
      return;
    }

    const deadline = Date.now() + pollTimeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 4_000));
      try {
        const res = await proxyAwareFetch(smsProxyUrl, `${baseUrl}/api/sms-unlock/status?token=${encodeURIComponent(jobToken)}`, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) continue;
        const data = (await res.json().catch(() => ({}))) as {
          job?: { status?: string; error?: string; failReason?: string; detail?: string; message?: string };
          jobs?: Array<{ status?: string; error?: string; failReason?: string; detail?: string; message?: string }>;
        };
        const job = data.job ?? data.jobs?.[0];
        if (!job) continue;

        if (job.status === "succeeded") {
          this.logger.log(`[batchSmsUnlock] ✅ ${acc.loginEmail} unlocked (job=${jobToken})`);
          this.writeVerificationRecord(acc.id, {
            status: "CHECK_FAILED",
            reason: "二验流程已完成，请手动检测子号确认结果",
            checkedAt: new Date().toISOString(),
            smsUnlockUsed: true,
            smsUnlockJobToken: jobToken,
          });
          return;
        }

        if (job.status === "failed") {
          const reason = job.error || job.failReason || job.detail || job.message || "二验失败";
          this.logger.warn(`[batchSmsUnlock] ❌ ${acc.loginEmail} failed: ${reason}`);
          this.writeVerificationRecord(acc.id, {
            status: "NEEDS_VERIFICATION",
            checkedAt: new Date().toISOString(),
            reason,
            smsUnlockJobToken: jobToken,
          });
          return;
        }
      } catch { /* retry poll */ }
    }

    this.writeVerificationRecord(acc.id, {
      status: "CHECK_FAILED",
      checkedAt: new Date().toISOString(),
      reason: "二验轮询超时，请点击「检查是否需要二验」确认最终结果",
      smsUnlockJobToken: jobToken,
    });
  }

  private async resolveMotherEmailsByChild(): Promise<Map<string, string>> {
    const memberships = await this.prisma.familyMember.findMany({
      where: { status: { in: ["ACTIVE", "PENDING"] } },
      select: {
        email: true,
        status: true,
        familyGroup: { select: { account: { select: { loginEmail: true } } } },
      },
      orderBy: { updatedAt: "desc" },
    });
    const map = new Map<string, string>();
    // Prefer ACTIVE memberships first
    for (const m of memberships) {
      if (m.status !== "ACTIVE") continue;
      const key = m.email.trim().toLowerCase();
      const mother = m.familyGroup?.account?.loginEmail?.trim();
      if (key && mother && !map.has(key)) map.set(key, mother);
    }
    for (const m of memberships) {
      const key = m.email.trim().toLowerCase();
      const mother = m.familyGroup?.account?.loginEmail?.trim();
      if (key && mother && !map.has(key)) map.set(key, mother);
    }
    return map;
  }

  async getRefreshToken(id: string) {
    const account = await this.prisma.agentAccount.findUnique({
      where: { id, archivedAt: null },
      select: { loginEmail: true, refreshToken: true },
    });
    if (!account) throw new NotFoundException("子号不存在");
    if (!account.refreshToken?.trim()) {
      throw new BadRequestException("该子号还没有保存 RT");
    }
    const motherMap = await this.resolveMotherEmailsByChild();
    const motherEmail = motherMap.get(account.loginEmail.trim().toLowerCase()) ?? null;
    return {
      email: account.loginEmail,
      motherEmail,
      refreshToken: account.refreshToken.trim(),
    };
  }

  async exportRefreshTokens(ids: unknown) {
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !id.trim())) {
      throw new BadRequestException("请先勾选要导出的子号");
    }
    const selected = [...new Set<string>(ids)];
    const [accounts, motherMap] = await Promise.all([
      this.prisma.agentAccount.findMany({
        where: { archivedAt: null, id: { in: selected }, banned: false, refreshToken: { not: null } },
        select: { loginEmail: true, refreshToken: true },
        orderBy: { createdAt: "desc" },
      }),
      this.resolveMotherEmailsByChild(),
    ]);
    return accounts
      .filter((a) => Boolean(a.refreshToken?.trim()))
      .map((a) => ({
        email: a.loginEmail,
        mother_email: motherMap.get(a.loginEmail.trim().toLowerCase()) ?? null,
        refresh_token: a.refreshToken!.trim(),
      }));
  }

  async exportScopedRefreshTokens(scope: "in_group" | "all_unarchived" = "in_group") {
    const [accounts, activeMembers] = await Promise.all([
      this.prisma.agentAccount.findMany({
        where: { archivedAt: null, banned: false, refreshToken: { not: null } },
        select: { loginEmail: true, refreshToken: true, health: true },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.familyMember.findMany({
        where: { status: "ACTIVE", familyGroup: { account: { archivedAt: null } } },
        select: {
          email: true,
          familyGroup: { select: { account: { select: { loginEmail: true } } } },
        },
        orderBy: { updatedAt: "desc" },
      }),
    ]);
    const activeMotherByChild = new Map<string, string>();
    for (const m of activeMembers) {
      const k = m.email.trim().toLowerCase();
      const mother = m.familyGroup?.account?.loginEmail?.trim();
      if (k && mother && !activeMotherByChild.has(k)) {
        activeMotherByChild.set(k, mother);
      }
    }
    return accounts
      .filter((a) => {
        if (!a.refreshToken?.trim()) return false;
        const h = childHealth(a.health);
        if (h?.blocked) return false;
        if (scope === "in_group") {
          return activeMotherByChild.has(a.loginEmail.trim().toLowerCase());
        }
        return true;
      })
      .map((a) => ({
        email: a.loginEmail,
        mother_email: activeMotherByChild.get(a.loginEmail.trim().toLowerCase()) ?? null,
        level: childHealth(a.health)?.paidTier ?? null,
        agStatus: childHealth(a.health)?.antigravity ?? null,
        refresh_token: a.refreshToken!.trim(),
      }));
  }

  async childBatch(ids:string[],groupId:string,move:boolean,revision?:string){
    const chosen=groupId.split(",").filter(Boolean);
    if(!chosen.length||ids.length!==new Set(ids).size)throw new BadRequestException("请选择目标组并移除重复子号");
    const options=(await this.getMotherOptions()).filter(g=>chosen.includes(g.groupId)).sort((a,b)=>chosen.indexOf(a.groupId)-chosen.indexOf(b.groupId));
    const roster=await this.memberships();
    const rows=await this.prisma.agentAccount.findMany({where:{id:{in:ids}},orderBy:{id:"asc"},select:{id:true,loginEmail:true,motherGroupId:true,pool:true}});
    if(rows.length!==ids.length)throw new BadRequestException("子号名单已变化");
    const children=rows.map(c=>{
      const row=roster.find(x=>x.id===c.id);
      const from=row?.memberships[0]?.familyGroup;
      if(!row||row.banned||row.health?.blocked||row.isMother||row.joinState||!row.hasPassword||
        (move?(row.memberships.length!==1||row.memberships[0].status!=="ACTIVE"||!from||c.motherGroupId!==from.id):row.memberships.length>0))
        throw new BadRequestException(c.loginEmail+" 身份、原组或登录状态不符合要求，请先核对");
      return {...c,oldMother:from?.account.loginEmail};
    });
    const assignments=allocateSeats(children,options);
    const preview={children:assignments,mother:options.filter(o=>assignments.some(a=>a.groupId===o.groupId)).map(o=>o.accountEmail).join("、"),move};
    const digest=createHash("sha256").update(JSON.stringify(preview)).digest("hex");
    if(revision===undefined)return {...preview,revision:digest};
    if(revision!==digest)throw new BadRequestException("名单或分配结果已变化，请重新预览");
    const batch=await this.prisma.$transaction(async tx=>{
      // Lock targets in deterministic order. If any reservation fails no child leaves.
      for(const id of [...new Set(assignments.map(a=>a.groupId))].sort()){
        await tx.$queryRaw`SELECT id FROM "FamilyGroup" WHERE id=${id} FOR UPDATE`;
        const group=await tx.familyGroup.findFirst({where:{...manualFamilyWhere,id},include:{account:true}});
        const list=assignments.filter(a=>a.groupId===id);
        if(!group?.account.loginPassword||group.availableSlots<list.length||group.account.loginEmail!==list[0].mother)
          throw new BadRequestException("目标组可用空位或登录状态已变化");
      }
      const batch=await tx.operationBatch.create({data:{title:move?"批量迁移子号":"批量加入家庭组"}});
      const jobs=[];
      for(const a of assignments){
        const action=move?"agent-migrate":"family-join";
        const task=await tx.task.create({data:{
          batchId:batch.id,stage:"check",seatEmail:a.loginEmail,type:move?"AGENT_MIGRATE":"ACCEPT_INVITE",source:"console-family",
          familyGroupId:a.groupId,accountId:a.accountId,operationKey:"child-"+a.id,
          payload:JSON.stringify({action,email:a.mother,childEmail:a.loginEmail,childAccountId:a.id,
            oldGroupId:a.motherGroupId,oldMotherEmail:a.oldMother,newMotherEmail:a.mother,newGroupId:a.groupId})}});
        await tx.agentAccount.update({where:{id:a.id,loginEmail:a.loginEmail,banned:false,motherGroupId:a.motherGroupId},data:{lastTaskId:task.id}});
        jobs.push({action,taskId:task.id,accountId:a.accountId});
      }
      return {id:batch.id,jobs};
    },{timeout:30000}).catch(e=>{if(e.code==="P2002"||e.code==="P2025")throw new BadRequestException("子号已有任务或归属变化，请重新预览");throw e;});
    let waiting=0;
    for(const job of batch.jobs)await this.automationQueue.add(job.action,job,{...JOB_DEFAULTS,jobId:"automation-"+job.taskId,attempts:1}).catch(()=>waiting++);
    return {batchId:batch.id,total:children.length,failed:[],waiting};
  }

  async resolveJoin(id: string, groupId: string) {
    if (typeof groupId !== "string" || !groupId.trim()) throw new BadRequestException("请选择家庭组");
    const row = (await this.memberships()).find(child => child.id === id);
    if (!row || row.banned || row.health?.blocked || row.isMother) throw new BadRequestException("请检查子号状态或母号身份");
    if (row.joinState) throw new BadRequestException("已有进组任务，请先确认同步结果");
    if (row.memberships.length) throw new BadRequestException("子号已有成员或邀请记录，请先对齐状态");
    const group = await this.prisma.familyGroup.findFirst({
      where: { ...manualFamilyWhere, id: groupId }, include: { account: true },
    });
    const agent = await this.prisma.agentAccount.findUnique({ where: { id } });
    if (!group?.account.loginPassword || !agent?.loginPassword || agent.loginEmail !== row.loginEmail)
      throw new BadRequestException("家庭组没有可用空位或账号缺少登录信息");
    return {
      familyTarget: { accountId: group.accountId, familyGroupId: group.id, childId: id },
      mother: { email: group.account.loginEmail, password: group.account.loginPassword, totpSecret: group.account.totpSecret ?? undefined },
      child: { email: agent.loginEmail, password: agent.loginPassword, totpSecret: agent.totpSecret ?? undefined, recoveryEmail: agent.recoveryEmail ?? undefined },
    };
  }

  async getMotherOptions() {
    // Only offer groups that can accept another child.
    const groups = await this.prisma.familyGroup.findMany({
      where: manualFamilyWhere,
      include: {
        account: {
          select: {
            id: true,
            name: true,
            loginEmail: true,
            status: true,
            subscriptionExpiresAt: true,
            subscriptionStatus: true,
            subscriptionPlan: true,
            health: true,
          },
        },
        members: {
          where: { status: { in: ["ACTIVE", "PENDING"] } },
          select: { email: true, role: true, status: true },
        },
      },
      orderBy: { availableSlots: "desc" },
    });

    // Count agent accounts per mother group
    const agentCounts = await this.prisma.agentAccount.groupBy({
      by: ["motherGroupId"],
      where: { motherGroupId: { not: null } },
      _count: true,
    });
    const agentCountMap = new Map(agentCounts.map(c => [c.motherGroupId!, c._count]));

    // Also count by familyGroupId for pending accounts that have joined but not yet uploaded
    const pendingCounts = await this.prisma.agentAccount.groupBy({
      by: ["familyGroupId"],
      where: { pool: "pending", familyGroupId: { not: null } },
      _count: true,
    });
    const pendingCountMap = new Map(pendingCounts.map(c => [c.familyGroupId!, c._count]));

    const ultraRank = (acc: { subscriptionPlan?: string | null; health?: unknown }) => {
      const h = childHealth(acc.health);
      if (h?.blocked) return -1;
      if (h?.paidTier) {
        if (/ultra/i.test(h.paidTier)) return 2;
        if (h.paidTier === "free-tier") return 0;
      }
      return acc.subscriptionPlan && /ultra/i.test(acc.subscriptionPlan) ? 1 : 0;
    };
    const childCount = (g: (typeof groups)[number]) => {
      const ownerLower = g.account.loginEmail.toLowerCase();
      return g.members.filter(
        (m) => m.email.toLowerCase() !== ownerLower && !/manager|owner|管理员|管理員/i.test(m.role),
      ).length;
    };

    groups.sort((a, b) => {
      const ultraDiff = ultraRank(b.account) - ultraRank(a.account);
      if (ultraDiff !== 0) return ultraDiff;
      const childDiff = childCount(a) - childCount(b); // Empty (0 children) groups first!
      if (childDiff !== 0) return childDiff;
      return b.availableSlots - a.availableSlots;
    });

    return groups.map(g => {
      const h = childHealth(g.account.health);
      return {
        groupId: g.id,
        groupName: g.groupName,
        accountId: g.account.id,
        accountName: g.account.name,
        accountEmail: g.account.loginEmail,
        accountStatus: g.account.status,
        subscriptionExpiresAt: g.account.subscriptionExpiresAt,
        subscriptionStatus: g.account.subscriptionStatus,
        subscriptionPlan: g.account.subscriptionPlan,
        paidTier: h?.paidTier ?? null,
        agStatus: h?.antigravity ?? null,
        activeChildCount: childCount(g),
        occupiedCount: childCount(g),
        memberCount: g.memberCount,
        availableSlots: g.availableSlots,
        poolChildCount: agentCountMap.get(g.id) ?? 0,       // 已上号号池中关联到此母号的子号数
        pendingChildCount: pendingCountMap.get(g.id) ?? 0,  // 未上号中已进此组的子号数
      };
    });
  }

  /**
   * Replace: swap an uploaded child account with a new one from pending pool.
   * Serial flow: remove old → invite new → new accept-invite
   * Creates a compound task that chains the operations.
   */
  async replaceInPool(
    oldId: string,
    newId: string,
    opts?: { disableSmsUnlock?: boolean; skipRtCapture?: boolean },
  ) {
    const oldAcc = await this.prisma.agentAccount.findUnique({ where: { id: oldId } });
    if (!oldAcc) throw new NotFoundException("旧子号不存在");
    if (oldAcc.pool === "pending") throw new BadRequestException("旧子号不在已上号池");
    if (!oldAcc.motherGroupId) throw new BadRequestException("旧子号没有关联家庭组");

    const newAcc = await this.prisma.agentAccount.findUnique({ where: { id: newId } });
    if (!newAcc) throw new NotFoundException("新子号不存在");
    if (newAcc.archivedAt || newAcc.banned || childHealth(newAcc.health)?.blocked) throw new BadRequestException("新子号已停用或身份异常");
    if (newAcc.pool !== "pending") throw new BadRequestException("新子号不在未上号池");

    // Get mother account info
    const group = await this.prisma.familyGroup.findUnique({
      where: { id: oldAcc.motherGroupId },
      include: { account: true },
    });
    if (!group) throw new BadRequestException("关联的家庭组不存在");

    // Create a compound task
    const task = await this.prisma.task.create({
      data: {
        type:"AGENT_REPLACE",stage:"check",seatEmail:newAcc.loginEmail,replacesEmail:oldAcc.loginEmail, familyGroupId:group.id,accountId:group.accountId,operationKey:"child-"+newId,
        status: "PENDING",
        source: "agent-account",
        payload: JSON.stringify({
          action: "agent-replace",
          oldEmail: oldAcc.loginEmail,
          newEmail: newAcc.loginEmail,
          oldAccountId: oldId,
          newAccountId: newId,
          groupId: group.id,
          motherAccountId: group.accountId,
          motherEmail: group.account.loginEmail,
          targetPool: oldAcc.pool,
          ...(opts?.disableSmsUnlock === true ? { disableSmsUnlock: true } : {}),
          ...(opts?.skipRtCapture === true ? { skipRtCapture: true } : {}),
        }),
      },
    });

    // Queue as automation job
    await this.automationQueue.add("agent-replace",{taskId:task.id,action:"agent-replace",accountId:task.accountId},
      {...JOB_DEFAULTS,jobId:"automation-"+task.id,attempts:1}).catch(()=>undefined);

    return {
      taskId: task.id,
      oldEmail: oldAcc.loginEmail,
      newEmail: newAcc.loginEmail,
      status: "PENDING",
    };
  }

  /**
   * Migrate: move a child account from its current mother to a new one.
   * Serial flow: remove from old group → invite by new mother → accept-invite
   */
  async migrateToMother(
    childId: string,
    newGroupId: string,
    batchId?: string,
    opts?: { disableSmsUnlock?: boolean; skipRtCapture?: boolean },
  ) {
    const child = await this.prisma.agentAccount.findUnique({ where: { id: childId } });
    if (!child) throw new NotFoundException("子号不存在");
    if (child.archivedAt || child.banned || childHealth(child.health)?.blocked) throw new BadRequestException("子号已停用或身份异常");
    if (child.pool === "pending") throw new BadRequestException("未上号子号不能迁移");
    if (!child.motherGroupId) throw new BadRequestException("子号没有关联家庭组");
    if (child.motherGroupId === newGroupId) throw new BadRequestException("目标母号与当前相同");

    // Old mother info
    const oldGroup = await this.prisma.familyGroup.findUnique({
      where: { id: child.motherGroupId },
      include: { account: true },
    });
    if (!oldGroup) throw new BadRequestException("当前关联的家庭组不存在");

    // New mother info
    const newGroup = await this.prisma.familyGroup.findUnique({
      where: { id: newGroupId },
      include: { account: true },
    });
    if (!newGroup || !await this.prisma.familyGroup.findFirst({where:{...manualFamilyWhere,id:newGroupId}}))
      throw new BadRequestException("目标家庭组不可用或已满");
    if (!await this.prisma.familyMember.findFirst({where:{familyGroupId:oldGroup.id,email:child.loginEmail,status:"ACTIVE"}}))
      throw new BadRequestException("原组成员身份未确认，请先同步");

    // Create compound task
    const task = await this.prisma.task.create({
      data: {
        type:"AGENT_MIGRATE",seatEmail:child.loginEmail,stage:"check",batchId,familyGroupId:newGroup.id,accountId:newGroup.accountId,operationKey:"child-"+childId,
        status: "PENDING",
        source: "agent-account",
        payload: JSON.stringify({
          action: "agent-migrate",
          childEmail: child.loginEmail,
          childAccountId: childId,
          oldGroupId: oldGroup.id,
          oldMotherEmail: oldGroup.account.loginEmail,
          newGroupId: newGroup.id,
          newMotherEmail: newGroup.account.loginEmail,
          ...(opts?.disableSmsUnlock === true ? { disableSmsUnlock: true } : {}),
          ...(opts?.skipRtCapture === true ? { skipRtCapture: true } : {}),
        }),
      },
    });

    await this.automationQueue.add("agent-migrate",{taskId:task.id,action:"agent-migrate",accountId:task.accountId},
      {...JOB_DEFAULTS,jobId:"automation-"+task.id,attempts:1}).catch(()=>undefined);

    return {
      taskId: task.id,
      childEmail: child.loginEmail,
      oldMotherEmail: oldGroup.account.loginEmail,
      newMotherEmail: newGroup.account.loginEmail,
      status: "PENDING",
    };
  }

  // ── Upload to Rosetta account pool ──

  private getRosettaDataDir(): string {
    if (process.env.ROSETTA_DATA_DIR) return process.env.ROSETTA_DATA_DIR;
    const base =
      process.platform === "win32"
        ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
        : process.platform === "darwin"
          ? path.join(os.homedir(), "Library", "Application Support")
          : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    return path.join(base, "Antigravity", "rosetta");
  }

  /**
   * Upload agent accounts directly to Rosetta account pool (accounts.json).
   * This writes the email + refreshToken into accounts.json and triggers
   * the local token-proxy to reload.
   */
  async uploadToRosetta(ids: string[]) {
    if (!ids.length) throw new BadRequestException("ids is required");

    const accounts = await this.prisma.agentAccount.findMany({
      where: { id: { in: ids } },
    });

    const dataDir = this.getRosettaDataDir();
    const accountsPath = path.join(dataDir, "accounts.json");

    // Read existing Rosetta accounts
    let rosettaData: { accounts: Array<Record<string, unknown>> } = { accounts: [] };
    if (fs.existsSync(accountsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(accountsPath, "utf8"));
        rosettaData = { accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [] };
      } catch {
        this.logger.warn("Failed to parse accounts.json, starting fresh");
      }
    } else {
      // Ensure directory exists
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    }

    const added: Array<{ id: string; email: string }> = [];
    const updated: Array<{ id: string; email: string }> = [];
    const errors: Array<{ id: string; email: string; error: string }> = [];

    for (const acc of accounts) {
      if (!acc.refreshToken) {
        errors.push({ id: acc.id, email: acc.loginEmail, error: "没有 Token" });
        continue;
      }

      // Discover projectId via Google API
      let projectId = "";
      try {
        const proxySession = await resolveServerAccountProxySession(acc.loginEmail);
        projectId = await this.discoverProjectId(
          acc.refreshToken,
          undefined,
          undefined,
          familyProxyUrl(process.env, proxySession),
        );
        if (projectId) {
          this.logger.log(`[uploadToRosetta] ${acc.loginEmail} projectId=${projectId}`);
        } else {
          this.logger.warn(`[uploadToRosetta] ${acc.loginEmail} 未拿到 projectId`);
        }
      } catch (err: any) {
        this.logger.warn(`[uploadToRosetta] ${acc.loginEmail} projectId discovery failed: ${err.message}`);
      }

      const emailLower = acc.loginEmail.toLowerCase();
      const existing = rosettaData.accounts.find(
        (a: any) => String(a.email || "").toLowerCase() === emailLower,
      );

      if (existing) {
        // Update existing account's token
        (existing as any).refreshToken = acc.refreshToken;
        (existing as any).enabled = true;
        if (projectId) (existing as any).projectId = projectId;
        updated.push({ id: acc.id, email: acc.loginEmail });
      } else {
        // Add new account
        const maxId = rosettaData.accounts.reduce(
          (m, a: any) => Math.max(m, Number(a.id) || 0), 0,
        );
        rosettaData.accounts.push({
          id: maxId + 1,
          email: acc.loginEmail,
          refreshToken: acc.refreshToken,
          enabled: true,
          alias: "",
          ...(projectId ? { projectId } : {}),
        });
        added.push({ id: acc.id, email: acc.loginEmail });
      }
    }

    // Write back
    fs.writeFileSync(accountsPath, JSON.stringify(rosettaData, null, 2), "utf8");

    // Notify running proxy to reload accounts
    try {
      const proxyPort = this.getProxyPort();
      await fetch(`http://127.0.0.1:${proxyPort}/reload-accounts`, {
        method: "POST",
        signal: AbortSignal.timeout(5000),
      });
      this.logger.log(`Rosetta proxy reload triggered (port ${proxyPort})`);
    } catch {
      this.logger.warn("Rosetta proxy reload failed (proxy may not be running)");
    }

    // Check for IDs not found in DB
    const foundIds = new Set(accounts.map((a) => a.id));
    for (const id of ids) {
      if (!foundIds.has(id)) {
        errors.push({ id, email: "", error: "未找到该子号" });
      }
    }

    this.logger.log(
      `uploadToRosetta: added=${added.length}, updated=${updated.length}, errors=${errors.length}`,
    );

    return {
      total: ids.length,
      added: added.length,
      updated: updated.length,
      failed: errors.length,
      addedAccounts: added,
      updatedAccounts: updated,
      errors,
    };
  }

  private getProxyPort(): number {
    try {
      const dataDir = this.getRosettaDataDir();
      const configPath = path.join(dataDir, "proxy.config.json");
      if (fs.existsSync(configPath)) {
        const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (cfg.proxyPort) return Number(cfg.proxyPort);
      }
    } catch { /* ignore */ }
    return 60671;
  }

  /**
   * Exchange refreshToken for access_token, then call Google's loadCodeAssist
   * API to discover the cloudaicompanionProject (projectId).
   */
  private async discoverProjectId(
    refreshToken: string,
    clientId = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
    clientSecret = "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",
    proxyUrl = familyProxyUrl(process.env),
  ): Promise<string> {

    // 1. Exchange refreshToken for access_token (through the account's exit proxy
    // when set — carries the account token, must not leak the datacenter IP).
    const tokenResp = await proxyAwareFetch(proxyUrl, "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
      signal: AbortSignal.timeout(15000),
    });
    const tokenData = await tokenResp.json() as Record<string, unknown>;
    const accessToken = String(tokenData.access_token || "");
    if (!accessToken) {
      throw new Error(String(tokenData.error_description || tokenData.error || "No access_token"));
    }

    // 2. Call loadCodeAssist to discover projectId
    const METADATA = {
      ideName: "antigravity",
      ideType: "ANTIGRAVITY",
      ideVersion: "1.21.6",
      pluginVersion: "1.21.6",
      platform: "WINDOWS_AMD64",
      updateChannel: "stable",
      pluginType: "GEMINI",
    };
    const hosts = [
      "daily-cloudcode-pa.sandbox.googleapis.com",
      "daily-cloudcode-pa.googleapis.com",
      "cloudcode-pa.googleapis.com",
    ];
    for (const host of hosts) {
      try {
        const r = await proxyAwareFetch(proxyUrl, `https://${host}/v1internal:loadCodeAssist`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ metadata: METADATA }),
          signal: AbortSignal.timeout(10000),
        });
        if (r.ok) {
          const d = await r.json() as Record<string, unknown>;
          const p = d.cloudaicompanionProject as any;
          if (typeof p === "string" && p) return p;
          if (p?.id) return String(p.id);

          // No project yet — try onboardUser to provision
          const allowedTiers = (d.allowedTiers as any[]) ?? [];
          const currentTier = d.currentTier as any;
          const tierId =
            allowedTiers.find((t: any) => t.isDefault)?.id ||
            allowedTiers.find((t: any) => t.id)?.id ||
            (d.paidTier as any)?.id || currentTier?.id;

          if (tierId) {
            try {
              let onboardResult = await proxyAwareFetch(proxyUrl, `https://${host}/v1internal:onboardUser`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${accessToken}`,
                },
                body: JSON.stringify({ tierId, metadata: METADATA }),
                signal: AbortSignal.timeout(15000),
              }).then(res => res.json() as Promise<Record<string, any>>);

              // Poll until done
              let polls = 0;
              while (!onboardResult?.done && polls < 10) {
                const opName = String(onboardResult?.name || "").trim();
                if (!opName) break;
                await new Promise(resolve => setTimeout(resolve, 500));
                onboardResult = await proxyAwareFetch(proxyUrl, `https://${host}/v1internal/${opName}`, {
                  headers: { Authorization: `Bearer ${accessToken}` },
                  signal: AbortSignal.timeout(10000),
                }).then(res => res.json() as Promise<Record<string, any>>);
                polls++;
              }

              const onboardProject = onboardResult?.response?.cloudaicompanionProject;
              if (typeof onboardProject === "string" && onboardProject) return onboardProject;
              if (onboardProject?.id) return String(onboardProject.id);
            } catch { /* try next host */ }
          }
        }
      } catch { /* try next host */ }
    }
    return "";
  }
}
