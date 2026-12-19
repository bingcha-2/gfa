import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { Prisma } from "@prisma/client";
import { Queue } from "bullmq";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import Redis from "ioredis";

import {
  extractTotpSecret,
  familyBrowserProxy,
  familyDesktop,
  familyProxyUrl,
  familySessionJournal,
  familySlotPrefix,
  familySlots,
  JOB_DEFAULTS,
  parseCredentialLines,
  QUEUE_NAMES,
  removalKey,
  TASK_TYPES,
} from "@gfa/shared";
import { ANTIGRAVITY_OAUTH_CLIENT_ID, ANTIGRAVITY_OAUTH_CLIENT_SECRET } from "../../leasing/rosetta/google-api";
import { GoogleOAuthService } from "../../leasing/rosetta/google-oauth.service";
import { PrismaService } from "../../shared/prisma/prisma.service";
import { AgentAccountService } from "./agent-account.service";
import { childHealth, probeHealth } from "./child-health";
import { resolveServerAccountProxySession } from "./family-proxy-session";
import { familyProbeQueue } from "./probe-queue";

const MOTHER_META_HASH = "gfa:mother:profile:meta:v1";
const ACCOUNT_LOCK_PREFIX = "gfa:account-lock:";
const LUA_RENEW_IF_OWNER =
  "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) end return 0";
const LUA_RELEASE_IF_OWNER =
  "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0";

function formatBeijingTime(d: Date | null | undefined): string | null {
  if (!d) return null;
  const shifted = new Date(d.getTime() + 8 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
}

function generateRfc6238Totp(rawSecret: string): { code: string; secondsRemaining: number } {
  const clean = (extractTotpSecret(rawSecret) || rawSecret).replace(/[^A-Z2-7]/gi, "").toUpperCase();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (!bytes.length) throw new BadRequestException("无效的 2FA TOTP 密钥");
  const epochSec = Math.floor(Date.now() / 1000);
  const counter = Math.floor(epochSec / 30);
  const secondsRemaining = 30 - (epochSec % 30);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(counterBuf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  const code = String(binary % 1_000_000).padStart(6, "0");
  return { code, secondsRemaining };
}

function motherBindingKey(motherId: string, email: string): string {
  const digest = createHash("sha256")
    .update(motherId + "\0" + email.trim().toLowerCase())
    .digest("hex");
  return "gfa:mother:profile:v1:" + digest;
}

const ARCHIVE_REASON_LABELS: Record<string, string> = {
  AG_DISABLED: "Antigravity 已停用/封禁",
  GOOGLE_DISABLED: "Google 账号停用/风控封号",
  PHONE_AFTER_TOTP: "2FA 后强制要求手机短信验证",
  VERIFY_REQUIRED: "触发二验 (VALIDATION_REQUIRED)",
  PASSWORD_INVALID: "密码错误或已被修改",
  REAUTH_FAILED: "RT 失效且重授权失败",
  SUBSCRIPTION_EXPIRED: "历史归档：订阅到期或掉 Free",
  MANUAL: "人工归档 / 其他",
};

interface ManualWindowSession {
  sessionId: string;
  role: "mother" | "child";
  accountId: string;
  email: string;
  profileId: string;
  profileName: string;
  reusedHotProfile: boolean;
  lockKeys: string[];
  slotKey?: string;
  journalName?: string;
  owner: string;
  debugOrigin: string;
  openedAt: number;
  heartbeatTimer: NodeJS.Timeout;
  oauthTimer?: NodeJS.Timeout;
  oauthState?: "idle" | "pending" | "saving" | "saved" | "failed";
  oauthError?: string;
  oauthServer?: Server;
}

@Injectable()
export class FamilyOpsService implements OnModuleDestroy {
  private readonly logger = new Logger(FamilyOpsService.name);
  private readonly manualWindows = new Map<string, ManualWindowSession>(); // key: lowercase email
  private oauthOwnerEmail: string | null = null;
  private redisClient?: Redis;

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentAccountService: AgentAccountService,
    @InjectQueue(QUEUE_NAMES.sync) private readonly syncQueue: Queue,
    @InjectQueue(QUEUE_NAMES.remove) private readonly removeQueue: Queue,
  ) {}

  private getRedis(): Redis {
    if (!this.redisClient) {
      this.redisClient = new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
        maxRetriesPerRequest: 2,
        connectTimeout: 4000,
      });
    }
    return this.redisClient;
  }

  onModuleDestroy() {
    for (const session of this.manualWindows.values()) {
      clearInterval(session.heartbeatTimer);
      if (session.oauthTimer) clearTimeout(session.oauthTimer);
      if (session.oauthServer?.listening) session.oauthServer.close();
    }
    this.manualWindows.clear();
    this.redisClient?.disconnect();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 1. Combined Mother + Child(ren) Single-Window Pair Flow (2 logins total!)
  // ──────────────────────────────────────────────────────────────────────────

  async pairMotherAndChildren(body: {
    motherLine?: string;
    motherEmail?: string;
    childLines: string[];
    dryRun?: boolean;
    overwriteExisting?: boolean;
    unarchiveExisting?: boolean;
    disableSmsUnlock?: boolean;
    captureMotherRt?: boolean;
  }) {
    const rawMother = (body.motherLine || body.motherEmail || "").trim();
    if (!rawMother) {
      throw new BadRequestException("请提供母号凭据行或已有母号邮箱");
    }
    const rawChildren = (body.childLines ?? []).map((l) => l.trim()).filter(Boolean);
    if (!rawChildren.length) {
      throw new BadRequestException("请至少提供一个子号凭据行或已有子号邮箱");
    }

    // Determine whether mother input is a pure email reference or a credential line
    const motherIsPureEmail =
      /^[^\s@|:]+@[^\s@|:]+\.[^\s@|:]+$/.test(rawMother) &&
      !rawMother.includes("---") &&
      !rawMother.includes("——");
    const parsedMotherRes = motherIsPureEmail ? null : parseCredentialLines([rawMother]);
    if (parsedMotherRes && parsedMotherRes.errors.length > 0) {
      throw new BadRequestException(`母号格式解析失败: ${parsedMotherRes.errors.join("; ")}`);
    }
    const parsedMother = parsedMotherRes?.parsed[0];
    const targetMotherEmail = (motherIsPureEmail ? rawMother : parsedMother!.loginEmail).trim();

    // Parse children (each entry can be either a pure email in DB or a credential line)
    const seenChildEmails = new Set<string>();
    const motherEmailLower = targetMotherEmail.toLowerCase();
    const childSpecs: Array<
      | { kind: "email_only"; email: string }
      | { kind: "cred"; parsed: ReturnType<typeof parseCredentialLines>["parsed"][number] }
    > = [];
    for (let i = 0; i < rawChildren.length; i++) {
      const line = rawChildren[i];
      const pureEmail =
        /^[^\s@|:]+@[^\s@|:]+\.[^\s@|:]+$/.test(line) &&
        !line.includes("---") &&
        !line.includes("——");
      if (pureEmail) {
        const lower = line.toLowerCase();
        if (lower === motherEmailLower) {
          throw new BadRequestException(`子号第 ${i + 1} 行邮箱不能与母号邮箱相同 (${line})`);
        }
        if (seenChildEmails.has(lower)) {
          throw new BadRequestException(`子号列表中包含重复邮箱: ${line}`);
        }
        seenChildEmails.add(lower);
        childSpecs.push({ kind: "email_only", email: line });
      } else {
        const res = parseCredentialLines([line]);
        if (res.errors.length || !res.parsed.length) {
          throw new BadRequestException(`子号第 ${i + 1} 行格式解析失败: ${res.errors.join("; ")}`);
        }
        const lower = res.parsed[0].loginEmail.toLowerCase();
        if (lower === motherEmailLower) {
          throw new BadRequestException(`子号第 ${i + 1} 行邮箱不能与母号邮箱相同 (${res.parsed[0].loginEmail})`);
        }
        if (seenChildEmails.has(lower)) {
          throw new BadRequestException(`子号列表中包含重复邮箱: ${res.parsed[0].loginEmail}`);
        }
        seenChildEmails.add(lower);
        childSpecs.push({ kind: "cred", parsed: res.parsed[0] });
      }
    }

    const existingMother = await this.prisma.account.findFirst({
      where: { loginEmail: { equals: targetMotherEmail, mode: "insensitive" } },
      include: { familyGroups: true },
    });

    if (motherIsPureEmail && !existingMother) {
      throw new NotFoundException(`库中未找到母号 ${targetMotherEmail}，请直接提供完整母号凭据行`);
    }

    // Check conflicts without silently overwriting or unarchiving!
    const overwriteExisting = body.overwriteExisting === true;
    const unarchiveExisting = body.unarchiveExisting === true;
    const dryRun = body.dryRun === true;
    const disableSmsUnlock = body.disableSmsUnlock === true;

    let motherConflict: Record<string, unknown> | null = null;
    if (existingMother) {
      if (!motherIsPureEmail && !overwriteExisting) {
        motherConflict = {
          email: existingMother.loginEmail,
          archived: Boolean(existingMother.archivedAt),
          archivedAt: existingMother.archivedAt,
          archiveReason: existingMother.archiveReason,
          archiveNote: existingMother.archiveNote,
          status: existingMother.status,
          subscriptionPlan: existingMother.subscriptionPlan,
          subscriptionStatus: existingMother.subscriptionStatus,
          hasToken: Boolean(existingMother.refreshToken?.trim()),
          health: childHealth(existingMother.health) ?? null,
        };
      } else if (existingMother.archivedAt && !unarchiveExisting) {
        motherConflict = {
          email: existingMother.loginEmail,
          archived: true,
          archivedAt: existingMother.archivedAt,
          archiveReason: existingMother.archiveReason,
          archiveNote: existingMother.archiveNote,
          status: existingMother.status,
          hasToken: Boolean(existingMother.refreshToken?.trim()),
          health: childHealth(existingMother.health) ?? null,
        };
      }
    }

    const childEmails = childSpecs.map((s) => (s.kind === "email_only" ? s.email : s.parsed.loginEmail));
    const existingChildren = await this.prisma.agentAccount.findMany({
      where: {
        OR: childEmails.map((e) => ({ loginEmail: { equals: e, mode: "insensitive" } })),
      },
    });
    const existingChildMap = new Map(existingChildren.map((c) => [c.loginEmail.toLowerCase(), c]));

    const childConflicts: Array<Record<string, unknown>> = [];
    for (const spec of childSpecs) {
      const email = spec.kind === "email_only" ? spec.email : spec.parsed.loginEmail;
      const found = existingChildMap.get(email.toLowerCase());
      if (spec.kind === "email_only" && !found) {
        throw new NotFoundException(`库中未找到子号 ${email}，请提供完整子号凭据行`);
      }
      if (found) {
        if (spec.kind === "cred" && !overwriteExisting) {
          childConflicts.push({
            email: found.loginEmail,
            archived: Boolean(found.archivedAt),
            archivedAt: found.archivedAt,
            archiveReason: found.archiveReason,
            archiveNote: found.archiveNote,
            status: found.status,
            pool: found.pool,
            banned: found.banned,
            hasToken: Boolean(found.refreshToken?.trim()),
            health: childHealth(found.health) ?? null,
          });
        } else if (found.archivedAt && !unarchiveExisting) {
          childConflicts.push({
            email: found.loginEmail,
            archived: true,
            archivedAt: found.archivedAt,
            archiveReason: found.archiveReason,
            archiveNote: found.archiveNote,
            status: found.status,
            hasToken: Boolean(found.refreshToken?.trim()),
            health: childHealth(found.health) ?? null,
          });
        }
      }
    }

    if (motherConflict || childConflicts.length > 0) {
      return {
        queued: false,
        conflict: true,
        message: "检测到已存在或已归档的账号，默认未覆盖、未取消归档。请确认后使用 --overwrite / --unarchive",
        motherConflict,
        childConflicts,
      };
    }

    if (dryRun) {
      return {
        queued: false,
        dryRun: true,
        conflict: false,
        motherEmail: targetMotherEmail,
        motherExists: Boolean(existingMother),
        motherHasRt: Boolean(parsedMother?.refreshToken || existingMother?.refreshToken?.trim()),
        children: childSpecs.map((s) => {
          const email = s.kind === "email_only" ? s.email : s.parsed.loginEmail;
          const ex = existingChildMap.get(email.toLowerCase());
          return {
            email,
            exists: Boolean(ex),
            hasRt: Boolean((s.kind === "cred" && s.parsed.refreshToken) || ex?.refreshToken?.trim()),
          };
        }),
      };
    }

    // Fail fast before mutating DB if existing mother already has an active sync/pair task or lacks synced seats
    if (existingMother) {
      const existingGroup = existingMother.familyGroups[0];
      if (existingGroup?.lastSyncedAt) {
        const alreadyInGroup =
          typeof this.prisma.familyMember?.count === "function"
            ? await this.prisma.familyMember.count({
                where: {
                  familyGroupId: existingGroup.id,
                  status: { in: ["ACTIVE", "PENDING"] },
                  OR: childEmails.map((e) => ({ email: { equals: e, mode: "insensitive" } })),
                },
              })
            : 0;
        const neededSlots = Math.max(0, childSpecs.length - alreadyInGroup);
        if (neededSlots > (existingGroup.availableSlots ?? 0)) {
          throw new BadRequestException(
            `母号 ${existingMother.loginEmail} 当前剩余空位 (${existingGroup.availableSlots ?? 0}) 不足，无法新增配对 ${neededSlots} 个子号`,
          );
        }
      }
      if (typeof this.prisma.task?.findFirst === "function") {
        const activeSync = await this.prisma.task.findFirst({
          where: {
            OR: [
              ...(existingGroup?.id ? [{ operationKey: "sync-" + existingGroup.id }] : []),
              {
                accountId: existingMother.id,
                type: "SYNC_FAMILY_GROUP",
                status: { in: ["PENDING", "RUNNING"] },
              },
            ],
          },
          select: { id: true },
        });
        if (activeSync) {
          throw new ConflictException(
            `母号 ${existingMother.loginEmail} 当前已有同步或配对任务正在执行 (${activeSync.id})，请稍候或在任务中心查看`,
          );
        }
      }
    }

    // Pre-probe Mother RT over sticky proxy BEFORE committing any DB mutations (0 browser opens!)
    const candidateMotherRt =
      parsedMother?.refreshToken?.trim() || existingMother?.refreshToken?.trim() || null;
    let motherPreProbe: Record<string, unknown> | null = null;
    let preProbedHealth: unknown = null;
    if (candidateMotherRt) {
      const rtDigest = createHash("sha256").update(candidateMotherRt).digest("hex").slice(0, 12);
      try {
        const probe = await familyProbeQueue.run(`mother:${existingMother?.id ?? motherEmailLower}:${rtDigest}`, () =>
          probeHealth(
            new URLSearchParams({
              client_id: ANTIGRAVITY_OAUTH_CLIENT_ID,
              client_secret: ANTIGRAVITY_OAUTH_CLIENT_SECRET,
              grant_type: "refresh_token",
              refresh_token: candidateMotherRt,
            }).toString(),
            targetMotherEmail,
          ),
        );
        if (!probe.stopBatch) {
          preProbedHealth = probe.health;
        }
        motherPreProbe = {
          google: probe.health.google,
          antigravity: probe.health.antigravity,
          paidTier: probe.health.paidTier,
          reason: probe.health.reason,
        };
      } catch (err) {
        this.logger.warn(
          `[pair] Mother pre-probe failed for ${targetMotherEmail}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const runTx = <T>(fn: (tx: PrismaService) => Promise<T>): Promise<T> =>
      typeof this.prisma.$transaction === "function"
        ? (this.prisma.$transaction as unknown as <R>(cb: (tx: PrismaService) => Promise<R>) => Promise<R>)(fn)
        : fn(this.prisma);

    const committed = await runTx(async (tx) => {
      let motherId: string;
      let familyGroupId: string;
      let motherRt: string | null = null;
      let motherHealthRaw: unknown = preProbedHealth;

      if (!existingMother && parsedMother) {
        const createdMother = await tx.account.create({
          data: {
            name: parsedMother.loginEmail.split("@")[0],
            loginEmail: parsedMother.loginEmail,
            loginPassword: parsedMother.loginPassword,
            totpSecret: parsedMother.totpSecret,
            recoveryEmail: parsedMother.recoveryEmail,
            notes: parsedMother.notes,
            adspowerProfileId: `pending-${randomUUID()}`,
            ...(parsedMother.refreshToken
              ? {
                  refreshToken: parsedMother.refreshToken,
                  tokenObtainedAt: new Date(),
                  tokenStatus: "unused",
                  ...(preProbedHealth ? { health: preProbedHealth as any, lastHealthCheckAt: new Date() } : {}),
                }
              : {}),
            familyGroups: {
              create: {
                groupName: parsedMother.loginEmail.split("@")[0],
                status: "MANUAL_ONLY",
                maxMembers: 5,
                memberCount: 0,
                availableSlots: 0,
              },
            },
          },
          include: { familyGroups: true },
        });
        motherId = createdMother.id;
        familyGroupId = createdMother.familyGroups[0]?.id ?? "";
        motherRt = createdMother.refreshToken;
      } else {
        const target = existingMother!;
        if (parsedMother && overwriteExisting) {
          const upd = await tx.account.update({
            where: { id: target.id },
            data: {
              loginPassword: parsedMother.loginPassword,
              ...(parsedMother.totpSecret !== undefined ? { totpSecret: parsedMother.totpSecret } : {}),
              ...(parsedMother.recoveryEmail !== undefined ? { recoveryEmail: parsedMother.recoveryEmail } : {}),
              ...(parsedMother.notes !== undefined ? { notes: parsedMother.notes } : {}),
              ...(parsedMother.refreshToken
                ? {
                    refreshToken: parsedMother.refreshToken,
                    tokenObtainedAt: new Date(),
                    health: preProbedHealth ? (preProbedHealth as any) : Prisma.DbNull,
                    ...(preProbedHealth ? { lastHealthCheckAt: new Date() } : {}),
                  }
                : preProbedHealth
                  ? { health: preProbedHealth as any, lastHealthCheckAt: new Date() }
                  : {}),
              ...(unarchiveExisting ? { archivedAt: null, archiveReason: null, archiveNote: null } : {}),
            },
          });
          motherRt = upd.refreshToken;
          motherHealthRaw = preProbedHealth ?? upd.health;
        } else if (target.archivedAt && unarchiveExisting) {
          const upd = await tx.account.update({
            where: { id: target.id },
            data: {
              archivedAt: null,
              archiveReason: null,
              archiveNote: null,
              ...(preProbedHealth ? { health: preProbedHealth as any, lastHealthCheckAt: new Date() } : {}),
            },
          });
          motherRt = upd.refreshToken;
          motherHealthRaw = preProbedHealth ?? upd.health;
        } else {
          if (preProbedHealth && typeof tx.account?.updateMany === "function") {
            await tx.account.updateMany({
              where: { id: target.id, refreshToken: target.refreshToken },
              data: { health: preProbedHealth as any, lastHealthCheckAt: new Date() },
            });
          }
          motherRt = target.refreshToken;
          motherHealthRaw = preProbedHealth ?? target.health;
        }
        motherId = target.id;
        if (target.familyGroups.length > 0) {
          familyGroupId = target.familyGroups[0].id;
        } else {
          const createdGroup = await tx.familyGroup.create({
            data: {
              accountId: target.id,
              groupName: target.loginEmail.split("@")[0],
              status: "MANUAL_ONLY",
              maxMembers: 5,
              memberCount: 0,
              availableSlots: 0,
            },
          });
          familyGroupId = createdGroup.id;
        }
      }

      const targetChildren: Array<{ id: string; loginEmail: string; hasRt: boolean }> = [];
      for (const spec of childSpecs) {
        if (spec.kind === "email_only") {
          const found = existingChildMap.get(spec.email.toLowerCase())!;
          if (found.archivedAt && unarchiveExisting) {
            await tx.agentAccount.update({
              where: { id: found.id },
              data: { archivedAt: null, archiveReason: null, archiveNote: null },
            });
          }
          targetChildren.push({ id: found.id, loginEmail: found.loginEmail, hasRt: Boolean(found.refreshToken?.trim()) });
        } else {
          const item = spec.parsed;
          const found = existingChildMap.get(item.loginEmail.toLowerCase());
          if (found) {
            const upd = await tx.agentAccount.update({
              where: { id: found.id },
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
                      ...(found.status === "REGISTERED" ? { status: "PHONE_VERIFIED" } : {}),
                    }
                  : {}),
                ...(unarchiveExisting ? { archivedAt: null, archiveReason: null, archiveNote: null } : {}),
              },
            });
            targetChildren.push({ id: upd.id, loginEmail: upd.loginEmail, hasRt: Boolean(upd.refreshToken?.trim()) });
          } else {
            const created = await tx.agentAccount.create({
              data: {
                loginEmail: item.loginEmail,
                loginPassword: item.loginPassword,
                totpSecret: item.totpSecret,
                recoveryEmail: item.recoveryEmail,
                notes: item.notes,
                autoCheckAt: new Date(),
                ...(item.refreshToken
                  ? {
                      refreshToken: item.refreshToken,
                      tokenObtainedAt: new Date(),
                      status: "PHONE_VERIFIED",
                    }
                  : { status: "REGISTERED" }),
              },
            });
            targetChildren.push({ id: created.id, loginEmail: created.loginEmail, hasRt: Boolean(created.refreshToken?.trim()) });
          }
        }
      }

      const parsedHealth = childHealth(motherHealthRaw);
      const shouldCaptureMotherRt =
        body.captureMotherRt ?? (!motherRt?.trim() || parsedHealth?.google === "REAUTH");

      const syncPayload = {
        familyGroupId,
        accountId: motherId,
        readOnly: false,
        ignoreCooldown: true,
        captureMotherRt: shouldCaptureMotherRt,
        inviteEmails: targetChildren.map((c) => c.loginEmail),
        pairChildIds: targetChildren.map((c) => c.id),
        ...(disableSmsUnlock ? { disableSmsUnlock: true } : {}),
      };

      const operationKey = "sync-" + (familyGroupId || motherId);
      const task = await tx.task.create({
        data: {
          operationKey,
          type: "SYNC_FAMILY_GROUP",
          source: "console-family",
          familyGroupId: familyGroupId || null,
          accountId: motherId,
          payload: JSON.stringify(syncPayload),
        },
      });

      return {
        task,
        motherId,
        familyGroupId,
        shouldCaptureMotherRt,
        targetChildren,
        syncPayload,
      };
    }).catch((err: any) => {
      if (err?.code === "P2002") {
        throw new ConflictException("该母号当前已有同步或配对任务正在执行，请稍候或在任务中心查看");
      }
      throw err;
    });

    await this.syncQueue
      .add(
        TASK_TYPES.syncFamilyGroup,
        { ...committed.syncPayload, taskId: committed.task.id },
        { ...JOB_DEFAULTS, jobId: committed.task.id },
      )
      .catch(async () => {
        if (typeof this.prisma.task?.updateMany === "function") {
          await this.prisma.task.updateMany({
            where: { id: committed.task.id, status: "PENDING" },
            data: { lastErrorCode: "WAITING_DELIVERY" },
          });
        }
      });

    return {
      queued: true,
      conflict: false,
      taskId: committed.task.id,
      motherId: committed.motherId,
      motherEmail: targetMotherEmail,
      familyGroupId: committed.familyGroupId,
      captureMotherRt: committed.shouldCaptureMotherRt,
      motherPreProbe,
      children: committed.targetChildren,
      message:
        "已合并入队：母号单窗口完成「建组+开共享+发子号邀请" +
        (committed.shouldCaptureMotherRt ? "+同窗抓母号RT" : "") +
        "」，随后自动派发子号单窗口「接邀请+同窗抓子号RT+自动验Ultra」",
    };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 2. Evict Children from Free-Tier / Expired Mothers (KEEP Mother Unarchived!)
  //    & Evict Unmanaged External Members
  // ──────────────────────────────────────────────────────────────────────────

  async evictFreeMothers(opts?: {
    motherEmails?: string[];
    groupIds?: string[];
    dryRun?: boolean;
    forcePaidEvict?: boolean;
  }) {
    const emailFilter = new Set((opts?.motherEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
    const groupFilter = new Set((opts?.groupIds ?? []).map((g) => g.trim()).filter(Boolean));
    if (opts?.forcePaidEvict === true && emailFilter.size === 0 && groupFilter.size === 0) {
      throw new BadRequestException("强制清退付费母号组员 (forcePaidEvict) 必须显式指定母号邮箱或家庭组 ID");
    }

    const groups = await this.prisma.familyGroup.findMany({
      where: { account: { archivedAt: null } },
      include: {
        account: {
          select: {
            id: true,
            loginEmail: true,
            subscriptionPlan: true,
            subscriptionStatus: true,
            subscriptionExpiresAt: true,
            health: true,
          },
        },
        members: {
          where: { status: { in: ["ACTIVE", "PENDING"] } },
          select: { id: true, email: true, role: true, status: true },
        },
      },
    });

    const targets: Array<{
      groupId: string;
      accountId: string;
      motherEmail: string;
      dropReason: string;
      membersToEvict: Array<{ id: string; email: string; status: string }>;
    }> = [];

    for (const g of groups) {
      if (groupFilter.size && !groupFilter.has(g.id)) continue;
      if (emailFilter.size && !emailFilter.has(g.account.loginEmail.toLowerCase())) continue;

      const h = childHealth(g.account.health);
      const isFreeOrExpired =
        h?.paidTier === "free-tier" ||
        g.account.subscriptionStatus === "EXPIRED" ||
        g.account.subscriptionStatus === "SUSPENDED" ||
        Boolean(g.account.subscriptionExpiresAt && g.account.subscriptionExpiresAt.getTime() <= Date.now()) ||
        Boolean(g.account.subscriptionPlan && /^(free|免费)|15\s*gb/i.test(g.account.subscriptionPlan.trim()));

      if (!isFreeOrExpired && opts?.forcePaidEvict !== true) continue;

      const ownerLower = g.account.loginEmail.toLowerCase();
      const nonOwners = g.members.filter(
        (m) => m.email.toLowerCase() !== ownerLower && !/manager|owner|管理员|管理員/i.test(m.role),
      );
      if (!nonOwners.length) continue;

      const dropReason =
        h?.paidTier === "free-tier"
          ? "AGY paidTier 已掉为 free-tier"
          : g.account.subscriptionStatus === "EXPIRED" || g.account.subscriptionStatus === "SUSPENDED"
            ? `Google One 订阅状态 ${g.account.subscriptionStatus}`
            : !isFreeOrExpired
              ? "强制清退指定家庭组组员"
              : `套餐已掉为免费版 (${g.account.subscriptionPlan ?? "Free"})`;

      targets.push({
        groupId: g.id,
        accountId: g.account.id,
        motherEmail: g.account.loginEmail,
        dropReason,
        membersToEvict: nonOwners.map((m) => ({ id: m.id, email: m.email, status: m.status })),
      });
    }

    if (opts?.dryRun === true) {
      return {
        dryRun: true,
        motherArchived: false,
        groupCount: targets.length,
        memberCount: targets.reduce((acc, t) => acc + t.membersToEvict.length, 0),
        targets,
      };
    }

    if (!targets.length) {
      return { dryRun: false, motherArchived: false, batchId: null, queuedCount: 0, skippedCount: 0, targets: [] };
    }

    const batch = await this.prisma.operationBatch.create({
      data: { title: "掉Free母号清退子号（保留母号不归档）" },
    });
    let queuedCount = 0;
    let skippedCount = 0;
    const taskIds: string[] = [];

    for (const t of targets) {
      for (const m of t.membersToEvict) {
        const normEmail = m.email.trim().toLowerCase();
        const opKey = removalKey(t.groupId, normEmail);
        const existingTask = await this.prisma.task.findUnique({ where: { operationKey: opKey } });
        if (existingTask) {
          skippedCount++;
          continue;
        }
        const task = await this.prisma.task.create({
          data: {
            type: "REMOVE_MEMBER",
            operationKey: opKey,
            batchId: batch.id,
            familyGroupId: t.groupId,
            accountId: t.accountId,
            payload: JSON.stringify({
              familyGroupId: t.groupId,
              accountId: t.accountId,
              memberEmail: normEmail,
              memberId: m.id,
              originalMemberStatus: m.status,
            }),
          },
        });
        await this.removeQueue
          .add(
            "remove-member",
            {
              taskId: task.id,
              familyGroupId: t.groupId,
              accountId: t.accountId,
              memberEmail: normEmail,
              memberId: m.id,
              originalMemberStatus: m.status,
              ignoreCooldown: true,
            },
            { ...JOB_DEFAULTS, jobId: task.id },
          )
          .catch(async () => {
            await this.prisma.task.updateMany({
              where: { id: task.id, status: "PENDING" },
              data: { lastErrorCode: "WAITING_DELIVERY" },
            });
          });
        taskIds.push(task.id);
        queuedCount++;
      }
    }

    return {
      dryRun: false,
      motherArchived: false,
      batchId: batch.id,
      queuedCount,
      skippedCount,
      taskIds,
      targets,
    };
  }

  async evictUnmanagedMembers(opts?: { groupIds?: string[]; dryRun?: boolean }) {
    const groupFilter = new Set((opts?.groupIds ?? []).map((g) => g.trim()).filter(Boolean));
    const [groups, allChildren, allMothers] = await Promise.all([
      this.prisma.familyGroup.findMany({
        where: { account: { archivedAt: null } },
        include: {
          account: { select: { id: true, loginEmail: true } },
          members: {
            where: { status: { in: ["ACTIVE", "PENDING"] } },
            select: { id: true, email: true, role: true, status: true },
          },
        },
      }),
      this.prisma.agentAccount.findMany({
        where: { archivedAt: null },
        select: { loginEmail: true },
      }),
      this.prisma.account.findMany({
        select: { loginEmail: true },
      }),
    ]);

    const managedEmails = new Set([
      ...allChildren.map((c) => c.loginEmail.trim().toLowerCase()),
      ...allMothers.map((m) => m.loginEmail.trim().toLowerCase()),
    ]);

    const unmanaged: Array<{
      groupId: string;
      accountId: string;
      motherEmail: string;
      memberId: string;
      memberEmail: string;
      status: string;
    }> = [];

    for (const g of groups) {
      if (groupFilter.size && !groupFilter.has(g.id)) continue;
      const ownerLower = g.account.loginEmail.toLowerCase();
      for (const m of g.members) {
        const lower = m.email.trim().toLowerCase();
        if (lower === ownerLower || /manager|owner|管理员|管理員/i.test(m.role)) continue;
        if (!managedEmails.has(lower)) {
          unmanaged.push({
            groupId: g.id,
            accountId: g.account.id,
            motherEmail: g.account.loginEmail,
            memberId: m.id,
            memberEmail: m.email,
            status: m.status,
          });
        }
      }
    }

    if (opts?.dryRun === true) {
      return { dryRun: true, count: unmanaged.length, targets: unmanaged };
    }
    if (!unmanaged.length) {
      return { dryRun: false, batchId: null, queuedCount: 0, taskIds: [], targets: [] };
    }

    const batch = await this.prisma.operationBatch.create({
      data: { title: "清退非在库外部组员" },
    });
    let queuedCount = 0;
    const taskIds: string[] = [];
    for (const u of unmanaged) {
      const normEmail = u.memberEmail.trim().toLowerCase();
      const opKey = removalKey(u.groupId, normEmail);
      if (await this.prisma.task.findUnique({ where: { operationKey: opKey } })) continue;
      const task = await this.prisma.task.create({
        data: {
          type: "REMOVE_MEMBER",
          operationKey: opKey,
          batchId: batch.id,
          familyGroupId: u.groupId,
          accountId: u.accountId,
          payload: JSON.stringify({
            familyGroupId: u.groupId,
            accountId: u.accountId,
            memberEmail: normEmail,
            memberId: u.memberId,
            originalMemberStatus: u.status,
          }),
        },
      });
      await this.removeQueue
        .add(
          "remove-member",
          {
            taskId: task.id,
            familyGroupId: u.groupId,
            accountId: u.accountId,
            memberEmail: normEmail,
            memberId: u.memberId,
            originalMemberStatus: u.status,
            ignoreCooldown: true,
          },
          { ...JOB_DEFAULTS, jobId: task.id },
        )
        .catch(() => undefined);
      taskIds.push(task.id);
      queuedCount++;
    }
    return { dryRun: false, batchId: batch.id, queuedCount, taskIds, targets: unmanaged };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 3. Three Clean Export Payloads (for ~/Downloads/ Chinese-named files)
  // ──────────────────────────────────────────────────────────────────────────

  async buildExport(
    kind: "child-rt" | "mothers" | "archived",
    query?: {
      scope?: "in_group" | "ultra_ready" | "all_unarchived";
      format?: "rt_only" | "with_meta";
    },
  ) {
    if (kind === "child-rt") {
      const scope = query?.scope ?? "in_group";
      const format = query?.format ?? "rt_only";
      const [children, activeMembers] = await Promise.all([
        this.prisma.agentAccount.findMany({
          where: { archivedAt: null },
          orderBy: { createdAt: "desc" },
        }),
        this.prisma.familyMember.findMany({
          where: { status: "ACTIVE", familyGroup: { account: { archivedAt: null } } },
          include: {
            familyGroup: {
              select: {
                account: {
                  select: { loginEmail: true, subscriptionPlan: true, subscriptionStatus: true, health: true },
                },
              },
            },
          },
          orderBy: { updatedAt: "desc" },
        }),
      ]);

      const activeByChild = new Map<
        string,
        { motherEmail: string; motherPlan: string | null; motherPaidTier: string | null }
      >();
      for (const m of activeMembers) {
        const k = m.email.trim().toLowerCase();
        const acc = m.familyGroup?.account;
        if (k && acc?.loginEmail && !activeByChild.has(k)) {
          activeByChild.set(k, {
            motherEmail: acc.loginEmail,
            motherPlan: acc.subscriptionPlan ?? null,
            motherPaidTier: childHealth(acc.health)?.paidTier ?? null,
          });
        }
      }

      let excludedNoRtCount = 0;
      let excludedUngroupedCount = 0;
      let excludedBlockedCount = 0;
      let excludedNonUltraCount = 0;

      const matched: Array<{
        email: string;
        mother_email: string | null;
        level: string | null;
        agStatus: string | null;
        refresh_token: string;
      }> = [];

      for (const c of children) {
        const h = childHealth(c.health);
        if (c.banned || h?.blocked) {
          excludedBlockedCount++;
          continue;
        }
        if (!c.refreshToken?.trim()) {
          excludedNoRtCount++;
          continue;
        }
        const activeInfo = activeByChild.get(c.loginEmail.trim().toLowerCase());
        if (scope !== "all_unarchived" && !activeInfo) {
          excludedUngroupedCount++;
          continue;
        }
        const effectiveTier = h?.paidTier ?? activeInfo?.motherPaidTier ?? activeInfo?.motherPlan ?? null;
        if (scope === "ultra_ready") {
          const isUltraOk =
            h?.google === "OK" &&
            h?.antigravity === "OK" &&
            Boolean(effectiveTier && /ultra/i.test(effectiveTier));
          if (!isUltraOk) {
            excludedNonUltraCount++;
            continue;
          }
        }
        matched.push({
          email: c.loginEmail,
          mother_email: activeInfo?.motherEmail ?? null,
          level: h?.paidTier ?? activeInfo?.motherPlan ?? null,
          agStatus: h?.antigravity ?? null,
          refresh_token: c.refreshToken.trim(),
        });
      }

      const items =
        format === "with_meta"
          ? matched
          : matched.map((m) => ({ refresh_token: m.refresh_token }));

      return {
        kind: "child-rt",
        scope,
        format,
        meta: {
          exportedCount: items.length,
          totalUnarchivedChildren: children.length,
          excludedUngroupedCount,
          excludedNoRtCount,
          excludedBlockedCount,
          excludedNonUltraCount,
        },
        items,
      };
    }

    if (kind === "mothers") {
      const [mothers, children] = await Promise.all([
        this.prisma.account.findMany({
          where: { archivedAt: null },
          include: {
            familyGroups: {
              include: {
                members: {
                  where: { status: { in: ["ACTIVE", "PENDING"] } },
                  orderBy: { createdAt: "asc" },
                },
              },
            },
          },
        }),
        this.prisma.agentAccount.findMany({
          select: { loginEmail: true, refreshToken: true, health: true, archivedAt: true, banned: true },
        }),
      ]);

      const childByEmail = new Map(children.map((c) => [c.loginEmail.trim().toLowerCase(), c]));

      mothers.sort((a, b) => {
        const aTier = childHealth(a.health)?.paidTier ?? a.subscriptionPlan ?? "";
        const bTier = childHealth(b.health)?.paidTier ?? b.subscriptionPlan ?? "";
        const uDiff = Number(/ultra/i.test(bTier)) - Number(/ultra/i.test(aTier));
        if (uDiff !== 0) return uDiff;
        return (b.subscriptionExpiresAt?.getTime() ?? 0) - (a.subscriptionExpiresAt?.getTime() ?? 0);
      });

      const items = mothers.map((m) => {
        const mh = childHealth(m.health);
        const ownerLower = m.loginEmail.trim().toLowerCase();
        const activeChildren: Array<Record<string, unknown>> = [];
        const pendingInvites: string[] = [];
        let availableSlots = 0;

        for (const g of m.familyGroups) {
          availableSlots += g.availableSlots;
          for (const mem of g.members) {
            if (mem.email.trim().toLowerCase() === ownerLower || /manager|owner|管理员|管理員/i.test(mem.role)) {
              continue;
            }
            if (mem.status === "PENDING") {
              pendingInvites.push(mem.email);
              continue;
            }
            const cRow = childByEmail.get(mem.email.trim().toLowerCase());
            const ch = childHealth(cRow?.health);
            const childEligibleForRt =
              cRow && !cRow.archivedAt && !cRow.banned && !ch?.blocked;
            activeChildren.push({
              email: mem.email,
              level: ch?.paidTier ?? null,
              agStatus: ch?.antigravity ?? null,
              joinedAt: formatBeijingTime(mem.joinedAt ?? mem.createdAt),
              refresh_token: childEligibleForRt ? (cRow?.refreshToken?.trim() ?? null) : null,
            });
          }
        }

        // Estimate subscription start time (~30 days before expiry when active, or status update time)
        const inferredSubscribedAt = m.subscriptionExpiresAt
          ? new Date(m.subscriptionExpiresAt.getTime() - 30 * 24 * 3600_000)
          : m.subscriptionStatusUpdatedAt ?? null;

        const levelParts = [mh?.paidTier, m.subscriptionPlan].filter(Boolean);
        return {
          email: m.loginEmail,
          level: levelParts.length ? levelParts.join(" / ") : "未知",
          subscriptionStatus: m.subscriptionStatus ?? "UNKNOWN",
          agStatus: mh?.antigravity ?? "UNKNOWN",
          subscribedAt: formatBeijingTime(inferredSubscribedAt),
          expiresAt: formatBeijingTime(m.subscriptionExpiresAt),
          availableSlots,
          refresh_token: m.refreshToken?.trim() ?? null,
          children: activeChildren,
          ...(pendingInvites.length ? { pendingInvites } : {}),
        };
      });

      return {
        kind: "mothers",
        meta: {
          unarchivedMotherCount: items.length,
          pairedChildCount: items.reduce((s, x) => s + x.children.length, 0),
        },
        items,
      };
    }

    if (kind === "archived") {
      const [archivedMothers, archivedChildren] = await Promise.all([
        this.prisma.account.findMany({
          where: { archivedAt: { not: null } },
          orderBy: { archivedAt: "desc" },
          include: {
            tasks: {
              orderBy: { createdAt: "desc" },
              take: 2,
              select: { type: true, status: true, lastErrorCode: true, lastErrorMessage: true },
            },
          },
        }),
        this.prisma.agentAccount.findMany({
          where: { archivedAt: { not: null } },
          orderBy: { archivedAt: "desc" },
        }),
      ]);

      const childTaskIds = archivedChildren.map((c) => c.lastTaskId).filter((x): x is string => Boolean(x));
      const childTasks = childTaskIds.length
        ? await this.prisma.task.findMany({
            where: { id: { in: childTaskIds } },
            select: { id: true, type: true, status: true, lastErrorCode: true, lastErrorMessage: true },
          })
        : [];
      const childTaskMap = new Map(childTasks.map((t) => [t.id, t]));

      const inferMotherReason = (m: (typeof archivedMothers)[number]): { code: string; label: string; detail: string } => {
        const h = childHealth(m.health);
        const lastTask = m.tasks[0];
        const errText = `${m.syncError ?? ""} ${lastTask?.lastErrorCode ?? ""} ${lastTask?.lastErrorMessage ?? ""}`;
        let code = m.archiveReason || "";
        if (!code) {
          if (h?.antigravity === "DISABLED") code = "AG_DISABLED";
          else if (h?.google === "DISABLED" || m.status === "DISABLED") code = "GOOGLE_DISABLED";
          else if (/password|密码/i.test(errText)) code = "PASSWORD_INVALID";
          else if (/phone|PHONE_CHALLENGE|短信/i.test(errText)) code = "PHONE_AFTER_TOTP";
          else if (h?.antigravity === "VERIFY" || /VALIDATION_REQUIRED/i.test(errText)) code = "VERIFY_REQUIRED";
          else if (
            h?.paidTier === "free-tier" ||
            m.subscriptionStatus === "EXPIRED" ||
            m.subscriptionStatus === "SUSPENDED" ||
            (m.subscriptionPlan && !/ultra/i.test(m.subscriptionPlan))
          ) {
            code = "SUBSCRIPTION_EXPIRED";
          } else {
            code = "MANUAL";
          }
        }
        const label = ARCHIVE_REASON_LABELS[code] || code;
        const detail =
          m.archiveNote ||
          h?.reason ||
          lastTask?.lastErrorMessage?.slice(0, 120) ||
          (m.subscriptionPlan ? `套餐: ${m.subscriptionPlan} (${m.subscriptionStatus ?? "-"})` : "");
        return { code, label, detail };
      };

      const inferChildReason = (c: (typeof archivedChildren)[number]): { code: string; label: string; detail: string } => {
        const h = childHealth(c.health);
        const lastTask = c.lastTaskId ? childTaskMap.get(c.lastTaskId) : undefined;
        const errText = `${lastTask?.lastErrorCode ?? ""} ${lastTask?.lastErrorMessage ?? ""}`;
        let code = c.archiveReason || "";
        if (!code) {
          if (h?.antigravity === "DISABLED" || c.banned) code = "AG_DISABLED";
          else if (h?.google === "DISABLED") code = "GOOGLE_DISABLED";
          else if (/password|密码/i.test(errText)) code = "PASSWORD_INVALID";
          else if (/phone|PHONE_CHALLENGE|短信/i.test(errText)) code = "PHONE_AFTER_TOTP";
          else if (h?.antigravity === "VERIFY" || /VALIDATION_REQUIRED/i.test(errText)) code = "VERIFY_REQUIRED";
          else if (h?.google === "REAUTH") code = "REAUTH_FAILED";
          else code = "MANUAL";
        }
        const label = ARCHIVE_REASON_LABELS[code] || code;
        const detail = c.archiveNote || h?.reason || lastTask?.lastErrorMessage?.slice(0, 120) || "";
        return { code, label, detail };
      };

      const motherByReason: Record<string, number> = {};
      const childByReason: Record<string, number> = {};

      const motherRows = archivedMothers.map((m) => {
        const r = inferMotherReason(m);
        motherByReason[r.label] = (motherByReason[r.label] ?? 0) + 1;
        return {
          email: m.loginEmail,
          archivedAt: formatBeijingTime(m.archivedAt),
          reasonCode: r.code,
          reason: r.label,
          detail: r.detail,
        };
      });

      const childRows = archivedChildren.map((c) => {
        const r = inferChildReason(c);
        childByReason[r.label] = (childByReason[r.label] ?? 0) + 1;
        return {
          email: c.loginEmail,
          archivedAt: formatBeijingTime(c.archivedAt),
          reasonCode: r.code,
          reason: r.label,
          detail: r.detail,
        };
      });

      const summaryLine = `总计：已归档母号 ${motherRows.length} 个，已归档子号 ${childRows.length} 个（合计 ${motherRows.length + childRows.length} 个）`;
      const lines: string[] = [
        summaryLine,
        `导出时间：${formatBeijingTime(new Date())} (北京时间)`,
        "",
        `=== 一、已归档母号原因统计（共 ${motherRows.length} 个）===`,
        ...Object.entries(motherByReason).map(([k, v]) => `- ${k}：${v} 个`),
        "",
        `=== 二、已归档子号原因统计（共 ${childRows.length} 个）===`,
        ...Object.entries(childByReason).map(([k, v]) => `- ${k}：${v} 个`),
        "",
        `=== 三、已归档母号明细（共 ${motherRows.length} 个）===`,
        ...motherRows.map(
          (r, i) => `${i + 1}. ${r.email} | ${r.archivedAt ?? "-"} | ${r.reason}${r.detail ? ` | ${r.detail}` : ""}`,
        ),
        "",
        `=== 四、已归档子号明细（共 ${childRows.length} 个）===`,
        ...childRows.map(
          (r, i) => `${i + 1}. ${r.email} | ${r.archivedAt ?? "-"} | ${r.reason}${r.detail ? ` | ${r.detail}` : ""}`,
        ),
        "",
      ];

      return {
        kind: "archived",
        summaryLine,
        motherCount: motherRows.length,
        childCount: childRows.length,
        motherByReason,
        childByReason,
        mothers: motherRows,
        children: childRows,
        textReport: lines.join("\n"),
      };
    }

    throw new BadRequestException(`不支持的导出类型: ${String(kind)}`);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 4. Persistent Manual AdsPower Browser Window (No 5-Min Auto-Close!)
  // ──────────────────────────────────────────────────────────────────────────

  private getAdsPowerEndpoint(): { host: URL; key: string } {
    const host = new URL(process.env.ADSPOWER_HOST || "http://127.0.0.1:50325");
    const key = process.env.ADSPOWER_API_KEY || "";
    if (!key || !["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(host.hostname)) {
      throw new ServiceUnavailableException("请配置本机 AdsPower 地址和 ADSPOWER_API_KEY");
    }
    return { host, key };
  }

  private async adsApi<T>(action: string, body: object, retry = true): Promise<T> {
    const { host, key } = this.getAdsPowerEndpoint();
    if (process.platform === "darwin" && process.env.LOCAL === "1") {
      try {
        const probe = await fetch(new URL("/status", host), { signal: AbortSignal.timeout(1500) });
        await probe.body?.cancel();
      } catch {
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        await promisify(execFile)("/usr/bin/open", ["-a", "AdsPower Global"], { env, timeout: 10000 }).catch(() => {});
        for (let i = 0; i < 20; i++) {
          await delay(1000);
          try {
            const r = await fetch(new URL("/status", host), { signal: AbortSignal.timeout(1500) });
            await r.body?.cancel();
            break;
          } catch { /* wait */ }
        }
      }
    }

    const response = await fetch(new URL("/api/v2/browser-profile/" + action, host), {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    });
    const result = (await response.json()) as { code: number; data: T; msg?: string };
    if (retry && /too many|frequency|rate limit/i.test(result.msg || "")) {
      await delay(1300);
      return this.adsApi<T>(action, body, false);
    }
    if (!response.ok || result.code !== 0) {
      throw new ServiceUnavailableException(`AdsPower ${action} 失败: ${result.msg || response.status}`);
    }
    return result.data;
  }

  private async listAdsProfiles(): Promise<Array<{ profile_id: string; name: string }>> {
    const out: Array<{ profile_id: string; name: string }> = [];
    for (let page = 1; page <= 20; page++) {
      const r = await this.adsApi<{ list: Array<{ profile_id: string; name: string }> }>("list", { page, limit: 100 });
      out.push(...(r.list || []));
      if (!r.list || r.list.length < 100) break;
    }
    return out;
  }

  private async resolveAccountTarget(rawEmail: string): Promise<{
    role: "mother" | "child";
    id: string;
    email: string;
    totpSecret: string | null;
    archived: boolean;
  }> {
    const email = rawEmail.trim();
    if (!email) throw new BadRequestException("请提供账号邮箱");
    const mother = await this.prisma.account.findFirst({
      where: { loginEmail: { equals: email, mode: "insensitive" } },
      select: { id: true, loginEmail: true, totpSecret: true, archivedAt: true },
    });
    if (mother) {
      return {
        role: "mother",
        id: mother.id,
        email: mother.loginEmail,
        totpSecret: mother.totpSecret,
        archived: Boolean(mother.archivedAt),
      };
    }
    const child = await this.prisma.agentAccount.findFirst({
      where: { loginEmail: { equals: email, mode: "insensitive" } },
      select: { id: true, loginEmail: true, totpSecret: true, archivedAt: true },
    });
    if (child) {
      return {
        role: "child",
        id: child.id,
        email: child.loginEmail,
        totpSecret: child.totpSecret,
        archived: Boolean(child.archivedAt),
      };
    }
    throw new NotFoundException(`库中未找到母号或子号: ${email}`);
  }

  async openManualWindow(body: { email: string; url?: string }) {
    const target = await this.resolveAccountTarget(body.email);
    const key = target.email.toLowerCase();
    const existing = this.manualWindows.get(key);
    if (existing) {
      return this.getManualWindowStatus(target.email);
    }

    const redis = this.getRedis();
    const sessionId = randomUUID();
    const owner = "manual:" + sessionId;
    const candidateLockKeys = [
      ACCOUNT_LOCK_PREFIX + target.id,
      ACCOUNT_LOCK_PREFIX + "email:" + key,
      ...(target.role === "child" ? [ACCOUNT_LOCK_PREFIX + "child:" + target.id] : []),
    ];
    const acquiredLocks: string[] = [];
    for (const lk of candidateLockKeys) {
      const ok = await redis.set(lk, owner, "PX", 300_000, "NX");
      if (!ok) {
        const currentHolder = await redis.get(lk);
        for (const held of acquiredLocks) {
          await redis.eval(LUA_RELEASE_IF_OWNER, 1, held, owner).catch(() => {});
        }
        throw new ConflictException(`该账号当前正被后台任务或其他窗口占用 (${currentHolder ?? "busy"})，请稍后再试`);
      }
      acquiredLocks.push(lk);
    }

    let slotKey: string | undefined;
    let journalName: string | undefined;
    let profileId = "";
    let profileName = "";
    let reusedHotProfile = false;

    try {
      const proxySession = await resolveServerAccountProxySession(target.email);
      const userProxyConfig = familyBrowserProxy(process.env, proxySession);
      if (!userProxyConfig) {
        throw new ServiceUnavailableException("未配置家庭组代理 GFA_PROXY_URL");
      }

      const profiles = await this.listAdsProfiles();
      if (target.role === "mother") {
        const bKey = motherBindingKey(target.id, target.email);
        const priorRaw = await redis.get(bKey);
        const lowerEmail = target.email.toLowerCase();
        const prefix = "GFA-mother-" + lowerEmail.slice(0, 64) + "-";
        const prior = priorRaw ? (JSON.parse(priorRaw) as { name?: string; id?: string }) : null;
        let matched: { profile_id: string; name: string } | undefined;
        if (prior?.name) {
          const byName = profiles.filter((p) => p.name === prior.name);
          if (byName.length === 1 && (!prior.id || byName[0].profile_id === prior.id)) {
            matched = byName[0];
          }
        } else if (lowerEmail.length <= 64) {
          const byExactEmail = profiles.filter(
            (p) => p.name.startsWith(prefix) && /^[a-f0-9]{12}$/.test(p.name.slice(prefix.length)),
          );
          if (byExactEmail.length === 1) matched = byExactEmail[0];
        }
        if (matched) {
          // Confirm profile is not actively running under another browser owner; treat query failure as unavailable!
          const activeStatus = await this.adsApi<{ status?: string }>("active", { profile_id: matched.profile_id });
          if (!/inactive/i.test(activeStatus?.status || "")) {
            throw new ConflictException("该母号浏览器环境当前处于打开或未知状态，请先关闭或等待任务结束");
          }
          profileId = matched.profile_id;
          profileName = matched.name;
          reusedHotProfile = true;
          const now = Date.now();
          await this.adsApi("update", { profile_id: profileId, user_proxy_config: userProxyConfig });
          await redis.set(
            bKey,
            JSON.stringify({
              name: profileName,
              id: profileId,
              motherId: target.id,
              email: lowerEmail,
              lastUsedAt: now,
            }),
          );
          await redis.hset(
            MOTHER_META_HASH,
            profileId,
            JSON.stringify({
              profileId,
              name: profileName,
              motherId: target.id,
              email: lowerEmail,
              key: bKey,
              lastUsedAt: now,
            }),
          );
        }
      }

      if (!profileId) {
        const profileLimit = Number.parseInt(process.env.ADSPOWER_PROFILE_LIMIT || "12", 10) || 12;
        if (profiles.length >= profileLimit) {
          throw new ServiceUnavailableException(
            `AdsPower 环境总数已达上限 (${profiles.length}/${profileLimit})，请先释放空闲环境后再开新窗口`,
          );
        }
        // Reserve a slot or use the 12th manual spare slot
        for (const slot of [...familySlots(process.env), "slot-manual"]) {
          const candidate = familySlotPrefix + slot;
          if (await redis.set(candidate, owner, "PX", 300_000, "NX")) {
            slotKey = candidate;
            journalName = "GFA-session-" + randomUUID();
            await redis.hset(
              familySessionJournal,
              journalName,
              JSON.stringify({
                slot,
                owner,
                name: journalName,
                created: Date.now(),
                manual: true,
              }),
            );
            break;
          }
        }
        if (!slotKey || !journalName) {
          throw new ServiceUnavailableException("本机浏览器并发窗口已满，请先关闭其他窗口");
        }
        profileName = journalName;
        const created = await this.adsApi<{ profile_id: string }>("create", {
          name: profileName,
          group_id: "0",
          fingerprint_config: familyDesktop(),
          user_proxy_config: userProxyConfig,
        });
        profileId = created.profile_id;
        await redis.hset(
          familySessionJournal,
          journalName,
          JSON.stringify({
            slot: slotKey.slice(familySlotPrefix.length),
            owner,
            name: journalName,
            id: profileId,
            created: Date.now(),
            manual: true,
          }),
        );
      }

      const started = await this.adsApi<{ debug_port?: string; ws?: { puppeteer?: string } }>("start", {
        profile_id: profileId,
        ip_tab: "0",
        last_opened_tabs: "0",
      });
      const port = Number(started.debug_port || new URL(started.ws?.puppeteer || "").port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new ServiceUnavailableException("AdsPower 返回了无效的调试端口");
      }
      const { host } = this.getAdsPowerEndpoint();
      let debugHost = "127.0.0.1";
      if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host.hostname)) {
        const resolved = await lookup(host.hostname, { family: 4 }).catch(() => null);
        debugHost = resolved?.address || host.hostname;
      }
      const debugOrigin = `http://${debugHost}:${port}`;
      const targetUrl = body.url?.trim() || "https://myaccount.google.com/family/details?hl=en";
      await fetch(`${debugOrigin}/json/new?${encodeURIComponent(targetUrl)}`, {
        method: "PUT",
        signal: AbortSignal.timeout(10000),
      }).catch(() => {});

      const heartbeatTimer = setInterval(() => {
        void (async () => {
          const current = this.manualWindows.get(key);
          if (!current || current.sessionId !== sessionId) {
            clearInterval(heartbeatTimer);
            return;
          }
          // Check if operator manually closed the AdsPower browser window directly
          if (Date.now() - current.openedAt > 30_000) {
            const st = await this.adsApi<{ status?: string }>("active", { profile_id: current.profileId }).catch(
              () => null,
            );
            if (st && /^inactive$/i.test((st.status || "").trim())) {
              await this.finishManualWindow({ email: current.email }).catch(() => {});
              return;
            }
          }
          for (const lk of acquiredLocks) {
            const renewed = await redis.eval(LUA_RENEW_IF_OWNER, 1, lk, owner, "300000").catch(() => 1);
            if (Number(renewed) === 0) {
              // Lost ownership (e.g. Redis flush) — stop renewing without touching another owner's resources
              clearInterval(heartbeatTimer);
              if (current.oauthTimer) clearTimeout(current.oauthTimer);
              if (current.oauthServer?.listening) current.oauthServer.close();
              if (this.oauthOwnerEmail === key) this.oauthOwnerEmail = null;
              this.manualWindows.delete(key);
              return;
            }
          }
          if (slotKey) {
            await redis.eval(LUA_RENEW_IF_OWNER, 1, slotKey, owner, "300000").catch(() => {});
          }
        })();
      }, 60_000);
      heartbeatTimer.unref();

      const session: ManualWindowSession = {
        sessionId,
        role: target.role,
        accountId: target.id,
        email: target.email,
        profileId,
        profileName,
        reusedHotProfile,
        lockKeys: acquiredLocks,
        slotKey,
        journalName,
        owner,
        debugOrigin,
        openedAt: Date.now(),
        heartbeatTimer,
        oauthState: "idle",
      };
      this.manualWindows.set(key, session);

      return {
        opened: true,
        role: target.role,
        email: target.email,
        profileId,
        profileName,
        reusedHotProfile,
        hasTotp: Boolean(target.totpSecret?.trim()),
        targetUrl,
        note: "常驻前台窗口已打开（无自动关闭倒计时，处理完毕后请执行 --finish 释放锁）",
      };
    } catch (err) {
      let deletedTemp = false;
      if (profileId && !reusedHotProfile) {
        await this.adsApi("stop", { profile_id: profileId }).catch(() => {});
        deletedTemp = await this.adsApi("delete", { profile_id: [profileId] })
          .then(() => true)
          .catch(() => false);
      } else if (!profileId) {
        deletedTemp = true;
      }
      if (journalName && deletedTemp) {
        await redis.hdel(familySessionJournal, journalName).catch(() => {});
      }
      if (slotKey) {
        await redis.eval(LUA_RELEASE_IF_OWNER, 1, slotKey, owner).catch(() => {});
      }
      for (const lk of acquiredLocks) {
        await redis.eval(LUA_RELEASE_IF_OWNER, 1, lk, owner).catch(() => {});
      }
      throw err;
    }
  }

  async getManualWindowStatus(rawEmail?: string) {
    if (!rawEmail?.trim()) {
      const list = [];
      for (const s of this.manualWindows.values()) {
        list.push(await this.inspectManualSession(s));
      }
      return { count: list.length, windows: list };
    }
    const key = rawEmail.trim().toLowerCase();
    const session = this.manualWindows.get(key);
    if (!session) {
      return { active: false, email: rawEmail.trim() };
    }
    return this.inspectManualSession(session);
  }

  private async inspectManualSession(session: ManualWindowSession) {
    let tabs: Array<{ id: string; title?: string; url?: string; type?: string }> = [];
    let browserAlive = false;
    try {
      const res = await fetch(`${session.debugOrigin}/json/list`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        const raw = (await res.json()) as Array<{ id: string; title?: string; url?: string; type?: string }>;
        tabs = raw.filter((t) => !t.type || t.type === "page").map((t) => ({
          id: t.id,
          title: t.title,
          url: t.url,
        }));
        browserAlive = true;
      }
    } catch {
      browserAlive = false;
    }
    return {
      active: true,
      browserAlive,
      role: session.role,
      email: session.email,
      profileId: session.profileId,
      profileName: session.profileName,
      reusedHotProfile: session.reusedHotProfile,
      openedMinutes: Math.round((Date.now() - session.openedAt) / 6000) / 10,
      oauthState: session.oauthState ?? "idle",
      oauthError: session.oauthError ?? null,
      tabs,
    };
  }

  async getOrUpdateManualTotp(body: { email: string; newTotpSecret?: string }) {
    const target = await this.resolveAccountTarget(body.email);
    let secret = target.totpSecret?.trim() || "";
    let savedNewSecret = false;

    if (body.newTotpSecret?.trim()) {
      const extracted = extractTotpSecret(body.newTotpSecret);
      if (!extracted || !/^[A-Z2-7]{16,128}$/.test(extracted)) {
        throw new BadRequestException("提供的 2FA 密钥格式无效（需为至少 16 位合法 Base32 字符 A-Z / 2-7）");
      }
      if (target.role === "mother") {
        await this.prisma.account.update({
          where: { id: target.id },
          data: { totpSecret: extracted },
        });
      } else {
        await this.prisma.agentAccount.update({
          where: { id: target.id },
          data: { totpSecret: extracted },
        });
      }
      secret = extracted;
      savedNewSecret = true;
    }

    if (!secret) {
      throw new BadRequestException(`${target.email} 当前未保存 2FA TOTP 密钥，可通过 --new-totp 绑定`);
    }

    const { code, secondsRemaining } = generateRfc6238Totp(secret);
    return {
      role: target.role,
      email: target.email,
      code,
      secondsRemaining,
      savedNewSecret,
    };
  }

  async triggerManualWindowOAuth(body: { email: string; waitMs?: number }) {
    const key = body.email.trim().toLowerCase();
    const session = this.manualWindows.get(key);
    if (!session) {
      throw new BadRequestException(`未找到 ${body.email} 的常驻人工窗口，请先执行 --open`);
    }
    if (this.oauthOwnerEmail && this.oauthOwnerEmail !== key) {
      throw new ConflictException(`本机 OAuth 回调端口 1456 正被 ${this.oauthOwnerEmail} 使用，请稍后`);
    }
    if (session.oauthServer?.listening) {
      session.oauthServer.close();
      session.oauthServer = undefined;
    }

    const proxySession = await resolveServerAccountProxySession(session.email, { probe: true });
    const oauth = new GoogleOAuthService(
      undefined,
      async ({ email, refreshToken }) => {
        if (email.trim().toLowerCase() !== session.email.trim().toLowerCase()) {
          return { ok: false, error: `授权邮箱 (${email}) 与当前账号 (${session.email}) 不一致` };
        }
        if (session.role === "mother") {
          await this.prisma.account.update({
            where: { id: session.accountId },
            data: { refreshToken, tokenObtainedAt: new Date(), health: Prisma.DbNull },
          });
        } else {
          await this.prisma.agentAccount.update({
            where: { id: session.accountId },
            data: { refreshToken, tokenObtainedAt: new Date(), health: Prisma.DbNull, autoCheckAt: new Date() },
          });
        }
        return { ok: true, isUpdate: true };
      },
      familyProxyUrl(process.env, proxySession),
    );

    const started = await oauth.startGoogleOAuthLogin();
    const authUrlObj = new URL(started.authUrl);
    authUrlObj.searchParams.set("login_hint", session.email);
    const redirect = new URL(authUrlObj.searchParams.get("redirect_uri")!);
    const state = authUrlObj.searchParams.get("state")!;

    let resolveDone!: (res: { saved: boolean; error?: string }) => void;
    const donePromise = new Promise<{ saved: boolean; error?: string }>((res) => {
      resolveDone = res;
    });

    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      let url: URL;
      try {
        url = new URL(req.url || "/", redirect.origin);
      } catch {
        res.writeHead(400).end("无效回调");
        return;
      }
      if (url.pathname !== redirect.pathname || url.searchParams.get("state") !== state) {
        res.writeHead(400).end("state 不匹配");
        return;
      }
      if (url.searchParams.has("error")) {
        session.oauthState = "failed";
        session.oauthError = "Google 授权已取消";
        res.end("已取消授权，可关闭此标签页。");
        server.close();
        this.oauthOwnerEmail = null;
        resolveDone({ saved: false, error: session.oauthError });
        return;
      }
      session.oauthState = "saving";
      res.end("授权成功！RT 正在保存并自动检测 AGY 状态，可关闭此标签页。");
      void oauth
        .submitGoogleOAuthCallback(started.loginId, url.href)
        .then((r) => {
          if (!r.ok) {
            session.oauthState = "failed";
            session.oauthError = r.error || "保存 RT 失败";
            resolveDone({ saved: false, error: session.oauthError });
            return;
          }
          session.oauthState = "saved";
          session.oauthError = undefined;
          // Auto trigger AGY + paidTier verification
          if (session.role === "child") {
            void this.agentAccountService.checkVerificationStatus(session.accountId).catch(() => {});
          }
          resolveDone({ saved: true });
        })
        .catch((err) => {
          session.oauthState = "failed";
          session.oauthError = err instanceof Error ? err.message : String(err);
          resolveDone({ saved: false, error: session.oauthError });
        })
        .finally(() => {
          if (server.listening) server.close();
          if (this.oauthOwnerEmail === key) this.oauthOwnerEmail = null;
        });
    });

    const listenHost =
      new URL(process.env.ADSPOWER_HOST || "http://127.0.0.1:50325").hostname === "host.docker.internal"
        ? "0.0.0.0"
        : "127.0.0.1";
    await new Promise<void>((resolve, reject) => {
      server.once("error", () => reject(new ServiceUnavailableException("本机 OAuth 回调端口 1456 被占用")));
      server.listen(Number(redirect.port), listenHost, resolve);
    });

    session.oauthServer = server;
    session.oauthState = "pending";
    session.oauthError = undefined;
    this.oauthOwnerEmail = key;
    if (session.oauthTimer) clearTimeout(session.oauthTimer);
    session.oauthTimer = setTimeout(() => {
      if (session.oauthState === "pending") {
        session.oauthState = "failed";
        session.oauthError = "OAuth 回调等待已超 5 分钟，已释放 1456 端口（常驻窗口仍保持打开）";
        if (server.listening) server.close();
        if (this.oauthOwnerEmail === key) this.oauthOwnerEmail = null;
      }
    }, 300_000);
    session.oauthTimer.unref();

    let tabRes: Response;
    try {
      tabRes = await fetch(`${session.debugOrigin}/json/new?${encodeURIComponent(authUrlObj.href)}`, {
        method: "PUT",
        signal: AbortSignal.timeout(10000),
      });
    } catch (err) {
      clearTimeout(session.oauthTimer);
      if (server.listening) server.close();
      this.oauthOwnerEmail = null;
      session.oauthState = "failed";
      throw new ServiceUnavailableException(
        `无法连接当前常驻窗口打开 OAuth 标签页: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!tabRes.ok) {
      clearTimeout(session.oauthTimer);
      server.close();
      this.oauthOwnerEmail = null;
      session.oauthState = "failed";
      throw new ServiceUnavailableException("无法在当前常驻窗口打开 OAuth 标签页，请确认窗口未手动关闭");
    }

    const waitMs = Math.min(Math.max(body.waitMs ?? 0, 0), 120_000);
    if (waitMs > 0) {
      const outcome = await Promise.race([
        donePromise,
        delay(waitMs).then(() => ({ saved: false, timeout: true as const })),
      ]);
      if ("timeout" in outcome) {
        return {
          status: session.oauthState,
          email: session.email,
          message: "OAuth 标签页已在常驻窗口打开，请在窗口内点击允许授权（后台回调仍在监听）",
        };
      }
      return {
        status: session.oauthState,
        saved: outcome.saved,
        error: outcome.error,
        email: session.email,
      };
    }

    return {
      status: "pending",
      email: session.email,
      message: "已在同一常驻窗口内新建 OAuth 授权标签页（免重登），点击允许后自动保存 RT 并触发 AGY 检测",
    };
  }

  async finishManualWindow(body: { email: string; triggerSync?: boolean }) {
    const key = body.email.trim().toLowerCase();
    const session = this.manualWindows.get(key);
    if (!session) {
      throw new NotFoundException(`未找到 ${body.email} 的常驻人工窗口`);
    }

    clearInterval(session.heartbeatTimer);
    if (session.oauthTimer) clearTimeout(session.oauthTimer);
    if (session.oauthServer?.listening) session.oauthServer.close();
    if (this.oauthOwnerEmail === key) this.oauthOwnerEmail = null;

    const redis = this.getRedis();
    const stillOwnsLock = (await redis.get(session.lockKeys[0])) === session.owner;
    let deletedTemp = false;
    try {
      if (stillOwnsLock) {
        await this.adsApi("stop", { profile_id: session.profileId }).catch(() => {});
        if (!session.reusedHotProfile) {
          for (let i = 0; i < 3; i++) {
            try {
              await this.adsApi("delete", { profile_id: [session.profileId] });
              deletedTemp = true;
              break;
            } catch {
              await delay(800);
            }
          }
        }
      }
    } finally {
      this.manualWindows.delete(key);
      if (session.journalName) {
        if (deletedTemp) {
          await redis.hdel(familySessionJournal, session.journalName).catch(() => {});
        } else if (!session.reusedHotProfile && session.slotKey) {
          // Hand over any stubborn temporary profile to ProfileJournal.recover once slotKey is released
          await redis
            .hset(
              familySessionJournal,
              session.journalName,
              JSON.stringify({
                slot: session.slotKey.slice(familySlotPrefix.length),
                owner: session.owner,
                name: session.journalName,
                id: session.profileId,
                created: session.openedAt,
                manual: false,
              }),
            )
            .catch(() => {});
        }
      }
      if (session.slotKey) {
        await redis.eval(LUA_RELEASE_IF_OWNER, 1, session.slotKey, session.owner).catch(() => {});
      }
      for (const lk of session.lockKeys) {
        await redis.eval(LUA_RELEASE_IF_OWNER, 1, lk, session.owner).catch(() => {});
      }
    }

    let syncTaskIds: string[] = [];
    if (body.triggerSync === true && session.role === "mother") {
      const mother = await this.prisma.account.findUnique({
        where: { id: session.accountId },
        include: { familyGroups: true },
      });
      if (mother && !mother.archivedAt) {
        await this.prisma.account.update({
          where: { id: mother.id },
          data: { status: "HEALTHY", lastHealthCheckAt: new Date() },
        });
        for (const g of mother.familyGroups.length ? mother.familyGroups : [{ id: "" }]) {
          const opKey = "sync-" + (g.id || mother.id);
          const payload = {
            familyGroupId: g.id,
            accountId: mother.id,
            readOnly: false,
            captureMotherRt: !mother.refreshToken?.trim(),
          };
          const task = await this.prisma.task.upsert({
            where: { operationKey: opKey },
            update: {},
            create: {
              operationKey: opKey,
              type: "SYNC_FAMILY_GROUP",
              familyGroupId: g.id || null,
              accountId: mother.id,
              payload: JSON.stringify(payload),
            },
          });
          if (task.status === "PENDING") {
            await this.syncQueue
              .add(TASK_TYPES.syncFamilyGroup, { ...payload, taskId: task.id }, { ...JOB_DEFAULTS, jobId: task.id })
              .catch(() => undefined);
          }
          syncTaskIds.push(task.id);
        }
      }
    }

    return {
      finished: true,
      role: session.role,
      email: session.email,
      retainedHotMotherProfile: session.reusedHotProfile,
      syncTaskIds,
    };
  }
}
