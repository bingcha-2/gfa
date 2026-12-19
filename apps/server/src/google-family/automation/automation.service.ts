import { familyProxyUrl } from "@gfa/shared";
/**
 * AutomationService — creates Task records and enqueues BullMQ jobs
 * for browser automation (OAuth, accept-invite).
 *
 * Credentials are passed from the client (local SQLite) in each request.
 * The server does NOT store account credentials — they live only in the
 * BullMQ job payload for the duration of the task.
 */

import {
  Injectable,
  NotFoundException,
  BadRequestException
} from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { Queue } from "bullmq";
import { PrismaService } from "../../shared/prisma/prisma.service";
import { proxyAwareFetch } from "../../leasing/lease-core/egress";
import {
  QUEUE_NAMES,
  TASK_TYPES,
  JOB_DEFAULTS,
  type AutomationPayload,
  type PhoneInfo
} from "@gfa/shared";

/** OAuth constants — moved from gfa-client Rust code */
const OAUTH_CLIENT_ID =
  "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const OAUTH_CLIENT_SECRET = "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";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";

interface AccountCredentials {
  email: string;
  password: string;
  recoveryEmail?: string;
  totpSecret?: string;
}

interface AutomationOptions {
  batchId?:string;
  accountId?: string;
  motherEmail?: string;
  accountRole?: "mother" | "child";
  familyTarget?: { accountId: string; familyGroupId: string; childId: string };
  profileId?: string;
  keepBrowserOpenOnChallenge?: boolean;
  source?: string;
  disableSmsUnlock?: boolean;
  skipRtCapture?: boolean;
}

type RepairPhoneInput = Omit<PhoneInfo, "countryCode"> & {
  countryCode?: string;
};

interface RepairAutomationRequest extends AutomationOptions {
  accountId?: string;
  email?: string;
  phones?: RepairPhoneInput[];
}

@Injectable()
export class AutomationService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(QUEUE_NAMES.automation)
    private readonly automationQueue: Queue
  ) {}

  /**
   * Start a single automation task.
   * Credentials come from the client — not looked up from DB.
   * Creates a Task record, enqueues BullMQ job, returns taskId for polling.
   */
  async startAutomation(
    action: "oauth" | "accept-invite" | "phone-verify" | "family-join",
    credentials: AccountCredentials,
    phones?: PhoneInfo[],
    childCredentials?: AccountCredentials,
    options?: AutomationOptions
  ) {
    // Map action to TaskType enum
    const typeMap: Record<string, string> = {
      oauth: TASK_TYPES.oauthAuthorize,
      "accept-invite": TASK_TYPES.acceptInvite,
      "phone-verify": TASK_TYPES.phoneVerify,
      "family-join": TASK_TYPES.acceptInvite
    };

    const taskType = typeMap[action] as any;

    // ── Dedup: reject if an active task already exists for this email + action ──
    // Task.payload stores JSON like { action, email }, so we query by type + status
    // and then filter by email in the payload to avoid duplicate browser sessions.
    const activeTasks = await this.prisma.task.findMany({
      where: {
        type: taskType,
        status: { in: ["PENDING", "RUNNING"] }
      },
      orderBy: { createdAt: "desc" },
      take: 20 // limit scan scope
    });

    const existing = activeTasks.find((t) => {
      try {
        const p = JSON.parse(t.payload);
        if (options?.familyTarget && t.familyGroupId !== options.familyTarget.familyGroupId) return false;
        return p.email === credentials.email && (!childCredentials?.email || p.childEmail === childCredentials.email);
      } catch {
        return false;
      }
    });

    if (existing) {
      if (options?.disableSmsUnlock === true) {
        let ep: Record<string, any> = {};
        try {
          ep = JSON.parse(existing.payload || "{}") || {};
        } catch {
          ep = {};
        }
        if (ep.disableSmsUnlock !== true) {
          const merged = await this.prisma.task.updateMany({
            where: { id: existing.id, status: "PENDING" },
            data: { payload: JSON.stringify({ ...ep, disableSmsUnlock: true }) },
          });
          if (!merged.count) {
            throw new BadRequestException("该账号已有未禁用二验码的任务正在执行，为保护二验码余量已拒绝合并");
          }
          const waitingJob = await this.automationQueue.getJob(`automation-${existing.id}`).catch(() => null);
          if (waitingJob) {
            await waitingJob.updateData({ ...waitingJob.data, disableSmsUnlock: true }).catch(() => {});
          }
        }
      }
      // Return the existing task — client can continue polling it
      return {
        taskId: existing.id,
        action,
        email: credentials.email,
        status: existing.status
      };
    }

    const payload: AutomationPayload = {
      action,
      credentials: {
        email: credentials.email,
        password: credentials.password,
        recoveryEmail: credentials.recoveryEmail,
        totpSecret: credentials.totpSecret
      },
      childCredentials: childCredentials ? {
        email: childCredentials.email,
        password: childCredentials.password,
        recoveryEmail: childCredentials.recoveryEmail,
        totpSecret: childCredentials.totpSecret
      } : undefined,
      phones: phones?.length ? phones : undefined,
      profileId: options?.profileId?.trim() || undefined,
      keepBrowserOpenOnChallenge: Boolean(options?.keepBrowserOpenOnChallenge),
      source: options?.source?.trim() || undefined,
      ...(options?.disableSmsUnlock ? { disableSmsUnlock: true } : {}),
      ...(options?.skipRtCapture ? { skipRtCapture: true } : {}),
    };

    // Create Task record (no accountId — credentials are in payload)
    const task = await this.prisma.task.create({
      data: {
        type: taskType,
        seatEmail:options?.familyTarget?childCredentials?.email:null,stage:options?.familyTarget?"check":null,
        batchId:options?.batchId, operationKey:options?.familyTarget?"child-"+options.familyTarget.childId:null,
        status: "PENDING",
        source: payload.source || "manual",
        accountId: options?.familyTarget?.accountId ?? options?.accountId,
        familyGroupId: options?.familyTarget?.familyGroupId,
        // Store action + email (NOT password) for display purposes
        payload: JSON.stringify({
          action,
          email: credentials.email,
          ...(options?.motherEmail ? { motherEmail: options.motherEmail } : {}),
          ...(options?.accountRole ? { accountRole: options.accountRole } : {}),
          childEmail: childCredentials?.email, childAccountId:options?.familyTarget?.childId,
          profileId: payload.profileId,
          source: payload.source,
          ...(options?.disableSmsUnlock ? { disableSmsUnlock: true } : {}),
          ...(options?.skipRtCapture ? { skipRtCapture: true } : {}),
        })
      }
    });

    if (options?.familyTarget) {
      await this.prisma.agentAccount.update({
        where: { id: options.familyTarget.childId }, data: { lastTaskId: task.id },
      });
    }
    const jobOptions = options?.source === "rosetta-account-repair" || options?.source === "rosetta-account-auto-import"
      ? { ...JOB_DEFAULTS, attempts: 1 }
      : JOB_DEFAULTS;

    // Enqueue BullMQ job with full credentials
    await this.automationQueue.add(
      action,
      options?.familyTarget ? ({action,taskId:task.id,accountId:task.accountId} as unknown as AutomationPayload) : { ...payload, taskId: task.id },
      {
        ...jobOptions, ...(options?.familyTarget?{attempts:1}:{}),
        jobId: `automation-${task.id}`
      }
    ).catch(async error => {
      if(options?.familyTarget)return; // durable task is picked up by queue reconciliation
      throw error;
    });

    return {
      taskId: task.id,
      action,
      email: credentials.email,
      profileId: payload.profileId,
      status: "PENDING"
    };
  }

  /**
   * Batch OAuth — creates tasks for multiple accounts.
   */
  async batchOAuth(accounts: AccountCredentials[]) {
    const results: Array<{
      email: string;
      taskId?: string;
      error?: string;
    }> = [];

    for (const cred of accounts) {
      try {
        const result = await this.startAutomation("oauth", cred);
        results.push({ email: cred.email, taskId: result.taskId });
      } catch (e) {
        results.push({
          email: cred.email,
          error: e instanceof Error ? e.message : String(e)
        });
      }
    }

    return {
      total: accounts.length,
      queued: results.filter((r) => r.taskId).length,
      failed: results.filter((r) => r.error).length,
      results
    };
  }

  /**
   * Get automation task status — used by client polling.
   * Includes task logs for progress display.
   */
  async getTaskStatus(taskId: string) {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      include: {
        logs: { orderBy: { createdAt: "asc" }, take: 200 }
      }
    });
    if (!task) throw new NotFoundException("Task not found");
    if (task.source === "console-google-token") throw new NotFoundException("Task not found");

    // Parse result from payload if task reached a terminal state
    let result: Record<string, unknown> | undefined;
    if ((task.status === "SUCCESS" || task.status === "FAILED_FINAL" || task.status === "MANUAL_REVIEW") && task.payload) {
      try {
        const parsed = JSON.parse(task.payload);
        result = parsed.result;
        // Also include phoneVerifyResult (from accept-invite with phone verification sub-step)
        if (parsed.phoneVerifyResult) {
          result = { ...result, phoneVerifyResult: parsed.phoneVerifyResult };
        }
        // Include OAuth token data ONLY for direct client-supplied credential tasks,
        // never for stored-credential console/account tasks on this public polling endpoint.
        if (parsed.token && !["console-family", "agent-account", "rosetta-account-repair"].includes(task.source || "")) {
          result = { ...result, ...parsed.token };
        } else if (result && ["console-family", "agent-account", "rosetta-account-repair"].includes(task.source || "")) {
          const { refresh_token: _rt, access_token: _at, ...safeResult } = result as Record<string, unknown>;
          result = { ...safeResult, hasToken: Boolean(_rt) };
        }
      } catch {
        // ignore parse errors
      }
    }

    return {
      taskId: task.id,
      type: task.type,
      status: task.status,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      lastErrorCode: task.lastErrorCode,
      lastErrorMessage: task.lastErrorMessage,
      result,
      logs: task.logs.map((l: { level: string; message: string; createdAt: Date }) => ({
        level: l.level,
        message: l.message,
        createdAt: l.createdAt
      }))
    };
  }

  /**
   * Exchange OAuth authorization code for tokens.
   * Called by the worker after completing OAuth automation.
   */
  async exchangeOAuthCode(
    code: string,
    redirectUri: string
  ): Promise<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
  }> {
    const params = new URLSearchParams({
      client_id: OAUTH_CLIENT_ID,
      client_secret: OAUTH_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
      grant_type: "authorization_code"
    });

    const response = await proxyAwareFetch(familyProxyUrl(process.env), OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });

    if (!response.ok) {
      const text = await response.text();
      throw new BadRequestException(`Token exchange failed: ${text}`);
    }

    const data = await response.json();
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token ?? "",
      expires_in: data.expires_in ?? 3600
    };
  }

  /**
   * Start an automation task from the web console.
   * Uses credentials stored in the Account DB record.
   */
  async consoleStart(
    accountId: string,
    action: "oauth" | "accept-invite" | "phone-verify",
    opts?: { disableSmsUnlock?: boolean },
  ) {
    const account = await this.prisma.account.findUnique({
      where: { id: accountId },
      select: {
        id: true,
        loginEmail: true,
        loginPassword: true,
        totpSecret: true,
        recoveryEmail: true,
        status: true,
      },
    });

    if (!account) throw new NotFoundException("Account not found");
    if (!account.loginPassword) {
      throw new BadRequestException(`Account ${account.loginEmail} has no password configured`);
    }

    let phoneInfos: PhoneInfo[] = [];
    if (action !== "oauth") {
      // Get available phones from PhonePool for phone-verify or accept-invite
      const phones = await this.prisma.phonePool.findMany({
        where: { status: "available" },
        orderBy: { usedCount: "asc" },
        take: 5,
        select: { phoneNumber: true, countryCode: true, smsUrl: true },
      });

      phoneInfos = phones.map((p) => ({
        phoneNumber: p.phoneNumber,
        countryCode: p.countryCode,
        smsUrl: p.smsUrl,
      }));
    }

    return this.startAutomation(
      action,
      {
        email: account.loginEmail,
        password: account.loginPassword,
        recoveryEmail: account.recoveryEmail ?? undefined,
        totpSecret: account.totpSecret ?? undefined,
      },
      phoneInfos.length > 0 ? phoneInfos : undefined,
      undefined,
      {
        ...opts,
        accountId: account.id,
        motherEmail: account.loginEmail,
        accountRole: "mother",
        source: "console-account",
      },
    );
  }

  // ── Phone pool helpers (for console) ──

  async repairFromStoredCredentials(options: RepairAutomationRequest) {
    const accountId = String(options.accountId || "").trim();
    const email = String(options.email || "").trim().toLowerCase();
    let repairPhones = Array.isArray(options.phones)
      ? options.phones
          .map((phone) => ({
            phoneNumber: String(phone.phoneNumber || "").trim(),
            countryCode: String(phone.countryCode || "+1").trim() || "+1",
            smsUrl: String(phone.smsUrl || "").trim(),
          }))
          .filter((phone) => phone.phoneNumber && phone.smsUrl)
      : undefined;
    if (!repairPhones?.length) {
      const phones = await this.prisma.phonePool.findMany({
        where: { status: "available" },
        orderBy: { usedCount: "asc" },
        take: 5,
        select: { phoneNumber: true, countryCode: true, smsUrl: true },
      });
      repairPhones = phones.map((phone) => ({
        phoneNumber: phone.phoneNumber,
        countryCode: phone.countryCode || "+1",
        smsUrl: phone.smsUrl,
      }));
    }
    if (!accountId && !email) {
      throw new BadRequestException("accountId or email is required");
    }

    let account = accountId ? await this.prisma.account.findUnique({
      where: { id: accountId },
      select: {
        loginEmail: true,
        loginPassword: true,
        totpSecret: true,
        recoveryEmail: true,
      },
    }) : null;

    if (!account && email) {
      account = await this.prisma.account.findUnique({
        where: { loginEmail: email },
        select: {
          loginEmail: true,
          loginPassword: true,
          totpSecret: true,
          recoveryEmail: true,
        },
      });
    }

    if (account) {
      if (!account.loginPassword) {
        return {
          ...(await this.startAutomation("oauth", {
            email: account.loginEmail,
            password: "",
          }, repairPhones, undefined, {
            profileId: options.profileId,
            keepBrowserOpenOnChallenge: options.keepBrowserOpenOnChallenge ?? true,
            source: options.source || "rosetta-account-repair",
          })),
          credentialSource: "manual",
          manualPasswordRequired: true,
        };
      }
      return {
        ...(await this.startAutomation("oauth", {
          email: account.loginEmail,
          password: account.loginPassword,
          recoveryEmail: account.recoveryEmail ?? undefined,
          totpSecret: account.totpSecret ?? undefined,
        }, repairPhones, undefined, {
          profileId: options.profileId,
          keepBrowserOpenOnChallenge: options.keepBrowserOpenOnChallenge ?? true,
          source: options.source || "rosetta-account-repair",
        })),
        credentialSource: "account",
      };
    }

    if (!email) {
      throw new NotFoundException("Account credentials not found");
    }

    const agentAccount = await this.prisma.agentAccount.findUnique({
      where: { loginEmail: email },
      select: {
        loginEmail: true,
        loginPassword: true,
        totpSecret: true,
        recoveryEmail: true,
      },
    });

    if (!agentAccount) {
      return {
        ...(await this.startAutomation("oauth", {
          email,
          password: "",
        }, repairPhones, undefined, {
          profileId: options.profileId,
          keepBrowserOpenOnChallenge: options.keepBrowserOpenOnChallenge ?? true,
          source: options.source || "rosetta-account-repair",
        })),
        credentialSource: "manual",
        manualPasswordRequired: true,
      };
    }

    return {
      ...(await this.startAutomation("oauth", {
        email: agentAccount.loginEmail,
        password: agentAccount.loginPassword,
        recoveryEmail: agentAccount.recoveryEmail ?? undefined,
        totpSecret: agentAccount.totpSecret ?? undefined,
      }, repairPhones, undefined, {
        profileId: options.profileId,
        keepBrowserOpenOnChallenge: options.keepBrowserOpenOnChallenge ?? true,
        source: options.source || "rosetta-account-repair",
      })),
      credentialSource: "agentAccount",
    };
  }

  async listPhonePool() {
    return this.prisma.phonePool.findMany({ orderBy: { createdAt: "desc" } });
  }

  async importPhones(lines: string[], source?: string) {
    const phones = lines
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((line) => {
        const parts = line.split("|").map((p) => p.trim());
        if (parts.length === 2) {
          return { phoneNumber: parts[0], smsUrl: parts[1], countryCode: "+1" };
        } else if (parts.length >= 3) {
          return { countryCode: parts[0], phoneNumber: parts[1], smsUrl: parts[2] };
        }
        return null;
      })
      .filter(Boolean) as Array<{ phoneNumber: string; smsUrl: string; countryCode: string }>;

    const results: Array<{ phoneNumber: string; action: string }> = [];
    for (const p of phones) {
      const existing = await this.prisma.phonePool.findUnique({
        where: { phoneNumber: p.phoneNumber },
      });
      if (existing) {
        await this.prisma.phonePool.update({
          where: { phoneNumber: p.phoneNumber },
          data: { smsUrl: p.smsUrl },
        });
        results.push({ phoneNumber: p.phoneNumber, action: "updated" });
      } else {
        await this.prisma.phonePool.create({
          data: {
            phoneNumber: p.phoneNumber,
            countryCode: p.countryCode,
            smsUrl: p.smsUrl,
            status: "available",
            source: source ?? "console",
          },
        });
        results.push({ phoneNumber: p.phoneNumber, action: "created" });
      }
    }
    return { total: phones.length, results };
  }

  async togglePhone(id: string) {
    const phone = await this.prisma.phonePool.findUnique({ where: { id } });
    if (!phone) throw new NotFoundException("Phone not found");
    // Do not allow toggling a "used" phone back to available
    if (phone.status === "used") {
      throw new BadRequestException("已使用的手机号不能重新启用");
    }
    const newStatus = phone.status === "available" ? "disabled" : "available";
    return this.prisma.phonePool.update({
      where: { id },
      data: {
        status: newStatus,
        disabledReason: newStatus === "disabled" ? "manually_disabled" : null,
      },
    });
  }

  async deletePhoneFromPool(id: string) {
    return this.prisma.phonePool.delete({ where: { id } });
  }

  // ── Daily records (console "每日记录" tab) ──

  /**
   * Returns invite tasks originated from the agent-service panel
   * (source = "agent-service"), cross-referenced with FamilyMember
   * for current membership status. Only tracks child accounts
   * added through the 代理服务 module.
   */
  async getDailyRecords(days: number = 7) {
    const since = new Date();
    since.setDate(since.getDate() - days);
    since.setHours(0, 0, 0, 0);

    // Query tasks tagged with source "agent-service"
    const tasks = await this.prisma.task.findMany({
      where: {
        source: "agent-service",
        type: "INVITE_MEMBER",
        createdAt: { gte: since },
      },
      include: {
        familyGroup: {
          select: {
            id: true,
            groupName: true,
            account: {
              select: {
                id: true,
                loginEmail: true,
                name: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Extract emails from task payloads
    const emailFamilyKeys: Array<{ email: string; familyGroupId: string | null }> = [];
    for (const t of tasks) {
      try {
        const p = JSON.parse(t.payload);
        if (p.userEmail) {
          emailFamilyKeys.push({ email: p.userEmail, familyGroupId: t.familyGroupId });
        }
      } catch { /* skip malformed */ }
    }

    // Cross-reference with FamilyMember for current status
    const uniqueEmails = [...new Set(emailFamilyKeys.map((k) => k.email))];
    const members = uniqueEmails.length > 0
      ? await this.prisma.familyMember.findMany({
          where: { email: { in: uniqueEmails }, status: { not: "REMOVED" } },
          select: { email: true, status: true, joinedAt: true, familyGroupId: true },
        })
      : [];

    const memberMap = new Map<string, { status: string; joinedAt: Date | null }>();
    for (const m of members) {
      memberMap.set(`${m.email}:${m.familyGroupId}`, { status: m.status, joinedAt: m.joinedAt });
    }

    return tasks.map((task) => {
      let email = "";
      try {
        email = JSON.parse(task.payload).userEmail ?? "";
      } catch { /* skip */ }

      const member = memberMap.get(`${email}:${task.familyGroupId}`);

      return {
        id: task.id,
        email,
        taskStatus: task.status,
        memberStatus: member?.status ?? null,
        joinedAt: member?.joinedAt?.toISOString() ?? null,
        createdAt: task.createdAt,
        familyGroupId: task.familyGroupId,
        familyGroup: task.familyGroup,
      };
    });
  }

  // ── Account Token Management (母号 Refresh Token 提取) ──

  /**
   * List parent accounts with credentials and token status.
   * Supports pagination (page/pageSize) and sorting by createdAt desc.
   */
  async listAccountTokens(page: number = 1, pageSize: number = 20) {
    const where = { loginPassword: { not: null } };
    const [items, total] = await Promise.all([
      this.prisma.account.findMany({
        where,
        select: {
          id: true,
          name: true,
          loginEmail: true,
          status: true,
          refreshToken: true,
          tokenObtainedAt: true,
          tokenStatus: true,
          subscriptionPlan: true,
          subscriptionStatus: true,
          subscriptionExpiresAt: true,
        },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.account.count({ where }),
    ]);

    // Compute summary counts from full set (lightweight count queries)
    const [unusedCount, usedCount, noTokenCount] = await Promise.all([
      this.prisma.account.count({ where: { ...where, refreshToken: { not: null }, tokenStatus: "unused" } }),
      this.prisma.account.count({ where: { ...where, refreshToken: { not: null }, tokenStatus: "used" } }),
      this.prisma.account.count({ where: { ...where, refreshToken: null } }),
    ]);

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      summary: { unused: unusedCount, used: usedCount, noToken: noTokenCount },
    };
  }

  /**
   * Trigger phone verification for a parent account.
   * Reuses the existing consoleStart flow.
   */
  async triggerAccountPhoneVerify(accountId: string) {
    return this.consoleStart(accountId, "phone-verify");
  }

  /**
   * Batch trigger phone verification for multiple parent accounts.
   */
  async batchTriggerAccountPhoneVerify(accountIds: string[]) {
    const results: Array<{ accountId: string; email: string; taskId?: string; error?: string }> = [];

    for (const accountId of accountIds) {
      try {
        const result = await this.consoleStart(accountId, "phone-verify");
        results.push({ accountId, email: result.email, taskId: result.taskId });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        results.push({ accountId, email: "", error: msg });
      }
    }

    return {
      total: accountIds.length,
      queued: results.filter((r) => r.taskId).length,
      failed: results.filter((r) => r.error).length,
      results,
    };
  }

  /**
   * Extract refresh_token from a completed task and save it to the Account.
   */
  async extractAccountToken(taskId: string) {
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
    });

    if (!task) throw new NotFoundException("Task not found");
    if (task.status !== "SUCCESS") {
      throw new BadRequestException(`Task is ${task.status}, not SUCCESS`);
    }

    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(task.payload || "{}");
    } catch {
      throw new BadRequestException("Cannot parse task payload");
    }

    // Token can be in different locations depending on task type
    const refreshToken =
      parsed.token?.refresh_token ||
      parsed.result?.refresh_token ||
      "";

    if (!refreshToken) {
      throw new BadRequestException("No refresh_token found in task result");
    }

    const email = parsed.email;
    if (!email) {
      throw new BadRequestException("No email found in task payload");
    }

    // Find the parent account by email
    const account = await this.prisma.account.findFirst({
      where: { loginEmail: email },
    });

    if (!account) {
      throw new NotFoundException(`Account not found for email: ${email}`);
    }

    await this.prisma.account.update({
      where: { id: account.id },
      data: {
        refreshToken,
        tokenObtainedAt: new Date(),
        tokenStatus: "unused",
      },
    });

    return {
      accountId: account.id,
      email: account.loginEmail,
      tokenPrefix: refreshToken.substring(0, 20) + "...",
      tokenStatus: "unused",
    };
  }

  /**
   * Mark an account's token status as used/unused.
   */
  async updateAccountTokenStatus(accountId: string, status: "used" | "unused") {
    const account = await this.prisma.account.findUnique({
      where: { id: accountId },
      select: { id: true, refreshToken: true },
    });

    if (!account) throw new NotFoundException("Account not found");
    if (!account.refreshToken) {
      throw new BadRequestException("Account has no refresh token");
    }

    await this.prisma.account.update({
      where: { id: accountId },
      data: { tokenStatus: status },
    });

    return { accountId, tokenStatus: status };
  }

  /**
   * Delete an account's refresh token.
   */
  async deleteAccountToken(accountId: string) {
    const account = await this.prisma.account.findUnique({
      where: { id: accountId },
      select: { id: true, loginEmail: true, refreshToken: true },
    });

    if (!account) throw new NotFoundException("Account not found");

    await this.prisma.account.update({
      where: { id: accountId },
      data: { refreshToken: null, tokenObtainedAt: null, tokenStatus: null },
    });

    return { accountId, email: account.loginEmail, deleted: true };
  }
}
