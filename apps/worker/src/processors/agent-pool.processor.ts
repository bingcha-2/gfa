import { loginMother } from "../mother-login";
import { safeTaskText } from "@gfa/shared";
import { runWithProxySession } from "../egress";
/**
 * Agent Pool Processor — handles agent-replace and agent-migrate compound tasks.
 *
 * agent-replace flow:
 *   1. Login as mother → remove old child from family group
 *   2. Mother invites new child
 *   3. Login as new child → accept invite
 *   4. DB: old child → banned, new child → uploaded to same pool
 *
 * agent-migrate flow:
 *   1. Login as old mother → remove child from family group
 *   2. Login as new mother → invite child
 *   3. Login as child → accept invite
 *   4. DB: update child's motherAccountId/motherGroupId
 */

import { Job } from "bullmq";
import { scheduleJoinSync } from "../family-join-sync";
import { PrismaClient } from "@prisma/client";
import { runFamilyFlow } from "../family-flow";
import { removeMemberOnPage } from "./remove.processor";

import { AdsPowerClient } from "../adspower-client";
import { BrowserPool } from "../browser-pool";
import { WorkerBrowser } from "../browser-context";
import { TaskLogger } from "../task-logger";
import { gmailLogin, type LoginCredentials } from "../gmail-login";
import {
  hasSmsUnlockCodes,
  isSmsUnlockEligible,
  unlockWithSmsService,
} from "../sms-unlock";
import { postTaskSync } from "../post-task-sync";
import { dissolveEmptyFamily, FamilyReview, sameAccount } from "../empty-family";
import { acceptVerified, verifyFamilyInvitation } from "../family-invitation";
import { handleReAuthLoop } from "../handle-reauth";
import { activateMember } from "../activate-member";
import { leaseWhere } from "../lease";
import { executeInviteOnPage } from "./invite.processor";
import { captureInlineOAuthToken } from "./automation.processor";

const GOOGLE_FAMILY_URL = "https://myaccount.google.com/family/details?hl=en";

export interface AgentPoolProcessorDeps {
  syncQueue?: import("bullmq").Queue;
  prisma: PrismaClient;
  adspower: AdsPowerClient;
  pool: BrowserPool;
  workerId: string;
}

// ============================================================
// Shared helpers
// ============================================================

/**
 * Login to a Google account, navigate to family page, and return the page.
 * Handles full profile lifecycle (acquire, connect, login).
 */
async function loginAndGetPage(
  credentials: { email: string; password: string; totpSecret?: string },
  deps: AgentPoolProcessorDeps,
  logger: TaskLogger,
  label: string,
  opts?: { disableSmsUnlock?: boolean },
): Promise<{
  page: import("playwright").Page;
  browser: WorkerBrowser;
  profileId: string;
  stopHeartbeat: () => void;
}> {
  return runWithProxySession({ email: credentials.email }, async () => {
  const { adspower, pool, workerId } = deps;
  const browser = new WorkerBrowser();

  const owner = await deps.prisma.account.findFirst({
    where: { loginEmail: credentials.email.toLowerCase() },
    select: { id: true },
  });
  const accountLockKey =
    owner?.id ?? `email:${credentials.email.toLowerCase()}`;
  const acquired = await pool.acquireAndOpen(
    workerId,
    accountLockKey,
    adspower,
    owner && label === "family-join-mother"
      ? { motherEmail: credentials.email, proxyEmail: credentials.email }
      : { proxyEmail: credentials.email },
  );
  const stopHeartbeat = pool.startHeartbeat(
    acquired.profileId,
    accountLockKey,
    workerId,
  );

  try {
    await logger.log(
      "INFO",
      `[${label}] Acquired profile ${acquired.profileId} for ${credentials.email}`,
      { profileId: acquired.profileId, retained: Boolean(acquired.retained) },
    );
    const page = await browser.connect(acquired.debugUrl, acquired.retained);

    const loginCreds: LoginCredentials = {
      loginEmail: credentials.email,
      loginPassword: credentials.password,
      totpSecret: credentials.totpSecret,
    };

    await logger.log(
      "INFO",
      `[${label}] Logging in as ${credentials.email}...`,
    );
    const canAutoSmsUnlock =
      !opts?.disableSmsUnlock &&
      !acquired.retained &&
      hasSmsUnlockCodes() &&
      Boolean(loginCreds.loginPassword);
    let loginResult = acquired.retained
      ? await loginMother(page, loginCreds, logger)
      : await gmailLogin(page, loginCreds, logger, canAutoSmsUnlock ? { skipPhoneChallengeManualWait: true } : {});
    if (
      !loginResult.success &&
      canAutoSmsUnlock &&
      isSmsUnlockEligible(loginResult)
    ) {
      await logger.log(
        "INFO",
        `[${label}] Login hit ${loginResult.reason}; attempting automatic SMS/QR unlock`,
      );
      const unlockResult = await unlockWithSmsService(loginCreds, logger, { page });
      if (unlockResult.resolved) {
        await logger.log(
          "INFO",
          `[${label}] Retrying login for ${credentials.email} after SMS unlock`,
        );
        loginResult = await gmailLogin(page, loginCreds, logger, { skipPhoneChallengeManualWait: true });
      }
    }
    if (!loginResult.success) {
      throw new Error(
        `[${label}] Login failed for ${credentials.email}: ${loginResult.reason} — ${loginResult.detail}`,
      );
    }
    await logger.log(
      "INFO",
      `[${label}] Login successful for ${credentials.email}`,
    );

    return { page, browser, profileId: acquired.profileId, stopHeartbeat };
  } catch (err) {
    await releaseSession(
      deps,
      browser,
      acquired.profileId,
      stopHeartbeat,
      credentials.email,
    );
    throw err;
  }
  });
}

type RosettaFamilyJoinPayload = {
  taskId?: string;
  action: "family-join";
  disableSmsUnlock?: boolean;
  skipRtCapture?: boolean;
  familyTarget?: {
    accountId: string;
    familyGroupId: string;
    childId: string;
  };
  credentials: {
    email: string;
    password: string;
    recoveryEmail?: string;
    totpSecret?: string;
  };
  childCredentials?: {
    email: string;
    password: string;
    recoveryEmail?: string;
    totpSecret?: string;
  };
};

export async function processRosettaFamilyJoin(
  job: Job<RosettaFamilyJoinPayload>,
  deps: AgentPoolProcessorDeps,
): Promise<void> {
  const { prisma, workerId } = deps;
  const taskId = job.data.taskId ?? job.id ?? job.name;
  if (!taskId) return;

  const logger = new TaskLogger(prisma, taskId, workerId);
  const existing = await prisma.task.findUnique({
    where: { id: taskId },
    select: { status: true, payload: true },
  });
  if (existing?.status === "SUCCESS") {
    await scheduleJoinSync(prisma, deps.syncQueue, logger);
    return;
  }
  if (
    !existing ||
    ["CANCELLED", "MANUAL_REVIEW", "FAILED_FINAL"].includes(existing.status)
  )
    return;
  let persistedJoinPayload: Record<string, any> = {};
  if (existing.payload) {
    try {
      persistedJoinPayload = JSON.parse(existing.payload) || {};
    } catch {
      persistedJoinPayload = {};
    }
  }
  const effectiveDisableSmsUnlock =
    job.data.disableSmsUnlock === true || persistedJoinPayload.disableSmsUnlock === true;
  const effectiveSkipRtCapture =
    job.data.skipRtCapture === true || persistedJoinPayload.skipRtCapture === true;
  const motherCredentials = job.data.credentials;
  const childCredentials = job.data.childCredentials;

  if (!motherCredentials?.email || !motherCredentials.password) {
    await logger.updateStatus("FAILED_FINAL", {
      code: "MISSING_MOTHER_CREDENTIALS",
      message: "Mother account credentials are required for family join",
    });
    return;
  }
  if (!childCredentials?.email || !childCredentials.password) {
    await logger.updateStatus("FAILED_FINAL", {
      code: "MISSING_CHILD_CREDENTIALS",
      message: "Child account credentials are required for family join",
    });
    return;
  }

  let motherSession: Awaited<ReturnType<typeof loginAndGetPage>> | null = null;
  let childSession: Awaited<ReturnType<typeof loginAndGetPage>> | null = null;

  try {
    await logger.updateStatus("RUNNING");
    await logger.log(
      "INFO",
      `[family-join] Mother ${motherCredentials.email} will invite ${childCredentials.email}`,
    );

    motherSession = await loginAndGetPage(
      motherCredentials,
      deps,
      logger,
      "family-join-mother",
      { disableSmsUnlock: effectiveDisableSmsUnlock },
    );
    await logger.checkCancelled();
    await sameAccount(motherSession.page, motherCredentials.email);
    const resolvedTargetGroupId =
      job.data.familyTarget?.familyGroupId ??
      (
        await prisma.familyGroup.findFirst({
          where: {
            account: { loginEmail: { equals: motherCredentials.email, mode: "insensitive" } },
          },
          select: { id: true },
        })
      )?.id;
    await executeInviteOnPage(
      motherSession.page,
      childCredentials.email,
      logger,
      prisma,
      resolvedTargetGroupId,
    );
    if (resolvedTargetGroupId) {
      await postTaskSync(
        motherSession.page,
        prisma,
        resolvedTargetGroupId,
        motherCredentials.email,
        logger,
      ).catch(() => {});
    }
    await releaseSession(
      deps,
      motherSession.browser,
      motherSession.profileId,
      motherSession.stopHeartbeat,
      motherCredentials.email,
    );
    motherSession = null;

    await logger.log(
      "INFO",
      `[family-join] Invite sent, logging in child ${childCredentials.email} to accept`,
    );
    childSession = await loginAndGetPage(
      childCredentials,
      deps,
      logger,
      "family-join-child",
      { disableSmsUnlock: effectiveDisableSmsUnlock },
    );
    await dissolveEmptyFamily(
      childSession.page,
      childCredentials.email,
      async () => {
        await handleReAuthLoop(
          childSession!.page,
          {
            loginEmail: childCredentials.email,
            password: childCredentials.password,
            totpSecret: childCredentials.totpSecret,
          },
          logger,
          { logPrefix: "[dissolve-reauth]" },
        );
        return new URL(childSession!.page.url()).origin !== "https://accounts.google.com";
      },
      () => verifyFamilyInvitation(childSession!.page, childCredentials.email, motherCredentials.email),
    );
    const accepted = await acceptVerified(
      childSession.page,
      childCredentials.email,
      motherCredentials.email,
      () => logger.checkCancelled(),
      undefined,
      (level, msg) => logger.log(level, msg),
    );
    if (!accepted)
      throw new FamilyReview("邀请结果尚未核实，请核对目标母号名单");

    // ── Direct ACTIVE confirmation + Same-Window OAuth RT capture (eliminates 2nd child login & 2nd mother sync open!) ──
    const childEmailLower = childCredentials.email.trim().toLowerCase();
    const childRecord = await prisma.agentAccount.findFirst({
      where: { loginEmail: { equals: childEmailLower, mode: "insensitive" } },
      select: { id: true, refreshToken: true, health: true, status: true },
    });
    if (resolvedTargetGroupId) {
      const targetGroup = await prisma.familyGroup.findUnique({
        where: { id: resolvedTargetGroupId },
        select: { id: true, accountId: true, availableSlots: true },
      });
      if (targetGroup) {
        await prisma.$transaction(async (tx) => {
          const existingMember = await tx.familyMember.findUnique({
            where: { familyGroupId_email: { familyGroupId: targetGroup.id, email: childEmailLower } },
          });
          if (existingMember?.status === "PENDING") {
            await activateMember(tx, targetGroup.id, childEmailLower);
          } else if (!existingMember || existingMember.status === "REMOVED") {
            await tx.familyMember.upsert({
              where: { familyGroupId_email: { familyGroupId: targetGroup.id, email: childEmailLower } },
              create: {
                familyGroupId: targetGroup.id,
                email: childEmailLower,
                role: "member",
                status: "ACTIVE",
                joinedAt: new Date(),
              },
              update: { status: "ACTIVE", joinedAt: new Date(), removedAt: null },
            });
            await tx.familyGroup.update({
              where: { id: targetGroup.id },
              data: {
                memberCount: { increment: 1 },
                availableSlots: Math.max(0, targetGroup.availableSlots - 1),
              },
            });
          }
          if (childRecord) {
            await tx.agentAccount.update({
              where: { id: childRecord.id },
              data: {
                familyGroupId: targetGroup.id,
                motherGroupId: targetGroup.id,
                motherAccountId: targetGroup.accountId,
                lastTaskId: taskId,
                autoCheckAt: new Date(),
                autoCheckGroup: targetGroup.id,
                ...(childRecord.status === "REGISTERED" || childRecord.status === "PHONE_VERIFIED"
                  ? { status: "IN_GROUP" }
                  : {}),
              },
            });
          }
        });
      }
    }

    const childNeedsRt =
      !effectiveSkipRtCapture &&
      (!childRecord?.refreshToken || (childRecord.health as { google?: string } | null)?.google === "REAUTH");
    if (childNeedsRt) {
      await captureInlineOAuthToken(
        childSession.page,
        {
          loginEmail: childCredentials.email,
          loginPassword: childCredentials.password,
          totpSecret: childCredentials.totpSecret,
        },
        logger,
        prisma,
        {
          role: "child",
          targetId: childRecord?.id,
          disableSmsUnlock: effectiveDisableSmsUnlock,
          targetGroupId: resolvedTargetGroupId,
          taskId,
        },
      );
    } else if (childRecord?.refreshToken) {
      await logger.log("INFO", `[family-join] 子号已有有效 RT，跳过重复 OAuth，直接排入 Ultra 权益核验 (${childCredentials.email})`);
    }

    await prisma.task.update({
      where: { id: taskId, status: "RUNNING", ...leaseWhere(taskId) },
      data: {
        payload: JSON.stringify({
          action: "family-join",
          email: motherCredentials.email,
          childEmail: childCredentials.email,
          result: {
            accepted: true,
            motherEmail: motherCredentials.email,
            childEmail: childCredentials.email,
          },
        }),
      },
    });
    await logger.updateStatus("SUCCESS");
    await logger.log(
      "INFO",
      `[family-join] ${childCredentials.email} joined ${motherCredentials.email}'s family`,
    );
  } catch (error) {
    if (error instanceof FamilyReview) {
      await logger.updateStatus("MANUAL_REVIEW", {
        code: error.code,
        message: error.message,
      });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    await logger.updateStatus("FAILED_RETRYABLE", {
      code: "FAMILY_JOIN_FAILED",
      message,
    });
    throw error;
  } finally {
    if (motherSession) {
      await releaseSession(
        deps,
        motherSession.browser,
        motherSession.profileId,
        motherSession.stopHeartbeat,
        motherCredentials.email,
      );
    }
    if (childSession) {
      await releaseSession(
        deps,
        childSession.browser,
        childSession.profileId,
        childSession.stopHeartbeat,
        childCredentials.email,
      );
    }
  }
}

/**
 * Release a browser session (profile + heartbeat + disconnect).
 */
async function releaseSession(
  deps: AgentPoolProcessorDeps,
  browser: WorkerBrowser,
  profileId: string,
  stopHeartbeat: (() => void) | null,
  accountEmail: string,
) {
  const { adspower, pool, workerId } = deps;
  stopHeartbeat?.();
  await browser.disconnect().catch(() => {});
  await pool.closeOwned(profileId, workerId, adspower).catch(() => {});
  await pool.release(profileId, workerId).catch(() => {});
  const owner = await deps.prisma.account.findFirst({
    where: { loginEmail: accountEmail.toLowerCase() },
    select: { id: true },
  });
  await pool
    .releaseAccount(
      owner?.id ?? `email:${accountEmail.toLowerCase()}`,
      workerId,
    )
    .catch(() => {});
}

// Only durable console tasks use this path. Job payloads contain identifiers only.
export async function processMemberFlow(
  job: Job,
  deps: AgentPoolProcessorDeps,
) {
  const { prisma, workerId } = deps;
  const task = await prisma.task.findUniqueOrThrow({
    where: { id: job.data.taskId },
  });
  const logger = new TaskLogger(prisma, task.id, workerId);
  let session: Awaited<ReturnType<typeof loginAndGetPage>> | undefined;
  let current = "";
  async function close() {
    if (!session) return;
    const s = session;
    session = undefined;
    await releaseSession(
      deps,
      s.browser,
      s.profileId,
      s.stopHeartbeat,
      current,
    );
  }
  type Login = {
    loginEmail: string;
    loginPassword: string | null;
    totpSecret: string | null;
  };
  let disableSmsUnlockFlag = false;
  async function pageFor(a: Login) {
    if (current !== a.loginEmail) await close();
    if (!a.loginPassword) throw Error("缺少登录信息");
    current = a.loginEmail;
    if (!session)
      session = await loginAndGetPage(
        {
          email: current,
          password: a.loginPassword,
          totpSecret: a.totpSecret ?? undefined,
        },
        deps,
        logger,
        "family",
        { disableSmsUnlock: disableSmsUnlockFlag },
      );
    return session.page;
  }
  try {
    const p = JSON.parse(task.payload);
    disableSmsUnlockFlag = Boolean(p.disableSmsUnlock || job.data?.disableSmsUnlock);
    const move = task.type === "AGENT_MIGRATE",
      admin =
        task.type === "REPLACE_MEMBER" ||
        (move && task.source === "transfer" && p.inviteOnly === true),
      replace = !move && (task.type === "AGENT_REPLACE" || admin);
    const target = await prisma.familyGroup.findUniqueOrThrow({
      where: { id: task.familyGroupId! },
      include: { account: true },
    });
    const origin = move
      ? await prisma.familyGroup.findUniqueOrThrow({
          where: { id: p.oldGroupId },
          include: { account: true },
        })
      : target;
    const external = {
      id: "",
      loginPassword: null,
      totpSecret: null,
      banned: false,
      motherGroupId: null,
      pool: "",
      status: "REGISTERED",
    };
    // A console replacement uses the original member ID for removal, but a
    // pool child for acceptance. Do not apply the agent rotation ban/upload policy.
    const managedReplacement = task.type === "REPLACE_MEMBER" && task.source === "console-family";
    const inviteOnly = admin && !managedReplacement;
    if (managedReplacement && (!p.childAccountId || p.motherEmail !== target.account.loginEmail))
      throw Error("更换任务缺少可核实的母号或子号");
    const child = inviteOnly
      ? { ...external, loginEmail: p.newUserEmail }
      : await prisma.agentAccount.findUniqueOrThrow({
          where: { id: replace && !admin ? p.newAccountId : p.childAccountId },
        });
    const old = admin
      ? { ...external, loginEmail: p.targetMemberEmail }
      : replace
        ? await prisma.agentAccount.findUniqueOrThrow({
            where: { id: p.oldAccountId },
          })
        : child;
    if (
      (!inviteOnly && !child.loginPassword) ||
      ("health" in child && (child.health as {blocked?:boolean}|null)?.blocked) ||
      (managedReplacement && child.loginEmail.toLowerCase() !== p.newUserEmail) ||
      child.banned ||
      !target.account.loginPassword ||
      target.status === "DISABLED" ||
      target.account.status !== "HEALTHY" ||
      target.accountId !== task.accountId ||
      (!admin && child.loginEmail !== (replace ? p.newEmail : p.childEmail)) ||
      (!admin && replace && old.loginEmail !== p.oldEmail) ||
      child.loginEmail === target.account.loginEmail ||
      (replace &&
        (old.loginEmail === child.loginEmail ||
          (!admin && old.motherGroupId && old.motherGroupId !== origin.id))) ||
      origin.account.loginEmail === old.loginEmail ||
      (move &&
        (origin.account.loginEmail !== p.oldMotherEmail ||
          target.account.loginEmail !== p.newMotherEmail ||
          origin.id === target.id)) ||
      (!admin &&
        target.account.loginEmail !==
          (move ? p.newMotherEmail : replace ? p.motherEmail : p.email)) ||
      (child.motherGroupId &&
        ![target.id, origin.id].includes(child.motherGroupId))
    )
      throw Error("母号、子号或家庭组状态已变化");
    if (
      task.seatEmail?.toLowerCase() !== child.loginEmail.toLowerCase() ||
      (replace && task.replacesEmail !== old.loginEmail)
    )
      throw Error("目标组尚未预留空位");
    await runFamilyFlow({
      stage: task.stage,
      move,
      replace,
      inviteOnly,
      pendingSource: admin && p.originalMemberStatus === "PENDING",
      async save(stage) {
        await logger.checkCancelled();
        const data: any = { stage };
        if (stage === "invite" && replace) data.seatEmail = child.loginEmail;
        if (
          !(await prisma.$transaction(async (tx) => {
            const ok = await tx.task.updateMany({
              where: {
                id: task.id,
                status: "RUNNING",
                attempt: task.attempt,
                ...leaseWhere(task.id),
                cancelRequested: false,
              },
              data,
            });
            if (ok.count && move && stage === "invite")
              await tx.agentAccount.updateMany({
                where: { id: child.id, motherGroupId: origin.id },
                data: {
                  motherGroupId: null,
                  motherAccountId: null,
                  familyGroupId: null,
                },
              });
            return ok.count;
          }))
        )
          throw Error("任务已停止");
        await logger.log("INFO", "family-step " + stage);
      },
      async roster(source) {
        await logger.checkCancelled();
        const group = source ? origin : target;
        const email = (source ? old.loginEmail : child.loginEmail).toLowerCase();
        const page = await pageFor(group.account);
        await page.goto(GOOGLE_FAMILY_URL, {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
        await sameAccount(page, group.account.loginEmail);
        if (
          !(await postTaskSync(
            page,
            prisma,
            group.id,
            group.account.loginEmail,
            logger,
          ))
        )
          throw Error("无法核实母号名单");
        const row = await prisma.familyMember.findUnique({
          where: { familyGroupId_email: { familyGroupId: group.id, email } },
        });
        if (row && /manager|owner|管理员|管理員/i.test(row.role))
          throw Error("不能变更管理员");

        if (
          !source &&
          !row &&
          (await prisma.familyMember.count({
            where: {
              familyGroupId: group.id,
              status: { not: "REMOVED" },
              email: { endsWith: "@gaia.unknown" },
            },
          }))
        )
          throw Error("名单中存在身份未知的成员，暂停邀请");
        if (!source && (!row || row.status === "REMOVED")) {
          const g = await prisma.familyGroup.findUniqueOrThrow({
            where: { id: group.id },
          });
          if (g.memberCount + g.pendingInviteCount >= Math.min(5, g.maxMembers))
            throw Error("目标组已满");
        }
        return !source && row?.status === "REMOVED"
          ? "ABSENT"
          : (row?.status ?? "ABSENT");
      },
      async remove() {
        const members = await prisma.familyMember.findMany({
          where: { familyGroupId: origin.id, status: { not: "REMOVED" } },
        });
        const m = members.find((m) => m.email === old.loginEmail);
        if (
          !m ||
          (admin
            ? m.id !== p.memberId || m.status !== p.originalMemberStatus
            : m.status !== "ACTIVE")
        )
          throw Error("原成员身份不符");
        if (
          replace &&
          (members.some(
            (x) =>
              x.email.toLowerCase() === child.loginEmail.toLowerCase() || x.email.endsWith("@gaia.unknown"),
          ) ||
            (await prisma.familyMember.count({
              where: {
                email: {equals:child.loginEmail,mode:"insensitive"},
                status: { in: ["ACTIVE", "PENDING"] },
              },
            })))
        )
          throw Error("替换成员已在家庭组内或存在未知成员，保留原成员");
        if (managedReplacement) {
          const candidate = await prisma.agentAccount.findFirst({
            where: { id:child.id, loginEmail:child.loginEmail, banned:false,
              motherGroupId:null, motherAccountId:null, familyGroupId:null, loginPassword:{not:""} },
            select:{id:true,health:true},
          });
          if (!candidate || (candidate.health as {blocked?:boolean}|null)?.blocked || await prisma.account.count({
            where:{loginEmail:{equals:child.loginEmail,mode:"insensitive"}},
          })) throw Error("新子号已不可用，保留原成员");
        }
        const page = await pageFor(origin.account);
        await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded" });
        await sameAccount(page, origin.account.loginEmail);
        await logger.checkCancelled();
        await removeMemberOnPage(
          page,
          m.email,
          logger,
          {
            password: origin.account.loginPassword ?? undefined,
            totpSecret: origin.account.totpSecret ?? undefined,
            googleMemberId: m.googleMemberId ?? undefined,
            displayName: m.displayName ?? undefined,
          },
          new Set(
            members
              .filter((x) => x.id !== m.id && x.googleMemberId)
              .map((x) => x.googleMemberId!),
          ),
          m.status,
        );
      },
      async invite() {
        const page = await pageFor(target.account);
        await logger.checkCancelled();
        await executeInviteOnPage(
          page,
          child.loginEmail,
          logger,
          prisma,
          target.id,
        );
      },
      async accept() {
        const page = await pageFor(child);
        await logger.checkCancelled();
        await dissolveEmptyFamily(
          page,
          child.loginEmail,
          async () => {
            await handleReAuthLoop(
              page,
              {
                loginEmail: child.loginEmail,
                password: child.loginPassword,
                totpSecret: child.totpSecret,
              },
              logger,
              { logPrefix: "[dissolve-reauth]" },
            );
            return new URL(page.url()).origin !== "https://accounts.google.com";
          },
          () => verifyFamilyInvitation(page, child.loginEmail, target.account.loginEmail),
        );
        await logger.checkCancelled();
        const confirmed = await acceptVerified(
          page,
          child.loginEmail,
          target.account.loginEmail,
          () => logger.checkCancelled(),
          undefined,
          (level, msg) => logger.log(level, msg),
        );
        // Promote confirmed PENDING->ACTIVE BEFORE inline RT/autoCheckAt update so PostgreSQL triggers
        // and processAutoCheck always observe the active membership atomically.
        let directlyActivated = false;
        if (confirmed && task.type !== "REPLACE_MEMBER") {
          const emailLower = child.loginEmail.toLowerCase();
          const pendingCount = await prisma.familyMember.count({
            where: { familyGroupId: target.id, email: emailLower, status: { in: ["PENDING", "ACTIVE"] } },
          });
          if (pendingCount === 1) {
            await prisma.$transaction(async (tx) => {
              await activateMember(tx, target.id, emailLower);
            });
            directlyActivated = true;
          }
        }
        if (!inviteOnly && child.id && child.loginPassword) {
          const freshChild = await prisma.agentAccount.findUnique({
            where: { id: child.id },
            select: { refreshToken: true, health: true },
          });
          const needsRt =
            !p.skipRtCapture &&
            (!freshChild?.refreshToken || (freshChild.health as { google?: string } | null)?.google === "REAUTH");
          if (needsRt) {
            await captureInlineOAuthToken(
              page,
              {
                loginEmail: child.loginEmail,
                loginPassword: child.loginPassword,
                totpSecret: child.totpSecret ?? undefined,
              },
              logger,
              prisma,
              {
                role: "child",
                targetId: child.id,
                disableSmsUnlock: Boolean(p.disableSmsUnlock),
                targetGroupId: target.id,
                taskId: task.id,
              },
            );
          } else if (freshChild?.refreshToken && directlyActivated) {
            await prisma.agentAccount.update({
              where: { id: child.id },
              data: { autoCheckAt: new Date(), autoCheckGroup: target.id },
            });
          }
        }
        return directlyActivated;
      },
      async commit() {
        await prisma.$transaction(async (tx) => {
          if (inviteOnly) {
            await tx.agentAccount.updateMany({
              where: { loginEmail: old.loginEmail, motherGroupId: origin.id },
              data: {
                motherGroupId: null,
                motherAccountId: null,
                familyGroupId: null,
              },
            });
            if (task.orderId)
              await tx.order.update({
                where: {
                  id: task.orderId,
                  familyGroupId: target.id,
                  userEmail: old.loginEmail,
                },
                data: { userEmail: child.loginEmail, status: "INVITE_SENT" },
              });
            await tx.task.update({
              where: {
                id: task.id,
                status: "RUNNING",
                attempt: task.attempt,
                ...leaseWhere(task.id),
              },
              data: {
                stage: "done",
                status: move ? "INVITE_SENT" : "REPLACED_AND_INVITE_SENT",
                operationKey: null,
                finishedAt: new Date(),
              },
            });
            return;
          }
          const email = child.loginEmail.toLowerCase();
          // Do not promote a pending invitation if a concurrent sync changed the roster.
          const active = await tx.$queryRaw<Array<{id:string}>>`
            SELECT id FROM "FamilyMember" WHERE "familyGroupId"=${target.id}
              AND email=${email} AND status='ACTIVE' FOR UPDATE`;
          if (active.length !== 1) throw Error("母号名单已变化，请重新核实入组结果");
          await activateMember(tx, target.id, email);
          if (p.memberExpiresAt && task.type === "ACCEPT_INVITE") {
            await tx.familyMember.update({
              where: {familyGroupId_email: {familyGroupId:target.id,email}},
              data: {expiresAt:new Date(p.memberExpiresAt)},
            });
          }
          if (replace && !admin)
            await tx.agentAccount.update({
              where: {
                id: old.id,
                loginEmail: old.loginEmail,
                OR: [{ motherGroupId: origin.id }, { motherGroupId: null }],
              },
              data: {
                banned: true,
                motherGroupId: null,
                familyGroupId: null,
                motherAccountId: null,
              },
            });
          await tx.agentAccount.update({
            where: {
              id: child.id,
              loginEmail: child.loginEmail,
              banned: false,
              OR: [
                { motherGroupId: null },
                { motherGroupId: { in: [origin.id, target.id] } },
              ],
            },
            data: {
              motherAccountId: target.accountId,
              motherGroupId: target.id,
              familyGroupId: target.id,
              lastTaskId: task.id,
              ...(replace && !admin
                ? {
                    pool: p.targetPool ?? old.pool,
                    uploadedToPool: new Date(),
                    uploadedAt: new Date(),
                    status: "UPLOADED" as const,
                  }
                : child.status === "REGISTERED" ||
                    child.status === "PHONE_VERIFIED"
                  ? { status: "IN_GROUP" as const }
                  : {}),
            },
          });
          await tx.task.update({
            where: {
              id: task.id,
              status: "RUNNING",
              attempt: task.attempt,
              ...leaseWhere(task.id),
            },
            data: {
              stage: "done",
              status: "SUCCESS",
              operationKey: null,
              finishedAt: new Date(),
              lastErrorCode: null,
              lastErrorMessage: null,
            },
          });
        });
      },
    });
  } catch (e) {
    await prisma.task.updateMany({
      where: {
        id: task.id,
        status: "RUNNING",
        attempt: task.attempt,
        ...leaseWhere(task.id),
        cancelRequested: true,
      },
      data: { status: "CANCELLED", operationKey: null, finishedAt: new Date() },
    });
    await prisma.task.updateMany({
      where: {
        id: task.id,
        status: "RUNNING",
        attempt: task.attempt,
        ...leaseWhere(task.id),
      },
      data: {
        status: "MANUAL_REVIEW",
        finishedAt: new Date(),
        lastErrorCode: "STEP_UNCONFIRMED",
        lastErrorMessage: safeTaskText(
          e instanceof Error ? e.message : String(e),
        ),
      },
    });
  } finally {
    await close();
  }
}
