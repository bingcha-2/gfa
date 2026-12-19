import { loginMother } from "../mother-login";
import { memberDetailAddress } from "../family-page-data";
import { leaseWhere } from "../lease";

/**
 * Sync family group processor.
 *
 * Reads the current member list from Google Family page and writes
 * the data back to FamilyMember / FamilyGroup tables.
 */

import { Job, Queue, UnrecoverableError } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { JOB_DEFAULTS, type SyncFamilyGroupPayload } from "@gfa/shared";


import { AdsPowerClient } from "../adspower-client";
import { BrowserPool } from "../browser-pool";
import { WorkerBrowser } from "../browser-context";
import { TaskLogger } from "../task-logger";
import { gmailLogin } from "../gmail-login";
import { handleLoginResult } from "../handle-login-result";
import {
  hasSmsUnlockCodes,
  isSmsUnlockEligible,
  unlockWithSmsService,
} from "../sms-unlock";
import { alignChildAccounts, checkJoinRoster, detachRemovedChildren } from "../family-join-sync";
import { sameAccount } from "../empty-family";
import { ensureGoogleOneSharing } from "../ensure-google-one-sharing";
import { createGoogleFamily, findOrCreateDbRecord } from "../ensure-family-group";
import { scrapeSubscriptionInfo } from "../scrape-subscription";
import { executeInviteOnPage } from "./invite.processor";
import { postTaskSync } from "../post-task-sync";
import { captureInlineOAuthToken } from "./automation.processor";

const GOOGLE_FAMILY_URL = "https://myaccount.google.com/family/details?hl=en";

export interface SyncProcessorDeps {
  prisma: PrismaClient;
  adspower: AdsPowerClient;
  pool: BrowserPool;
  workerId: string;
  removeQueue?: Queue;
  automationQueue?: Queue;
}

export interface ScrapedMember {
  email: string;
  displayName: string;
  role: string;
  googleMemberId: string; // GAIA ID from href="/family/member/g/{id}"
  isPending: boolean;     // true = invite sent but not yet accepted
}

export async function processSync(
  job: Job<SyncFamilyGroupPayload>,
  deps: SyncProcessorDeps
): Promise<void> {
  const { prisma, adspower, pool, workerId } = deps;
  const { familyGroupId, accountId } = job.data;
  const taskId = job.data.taskId ?? job.id ?? job.name;
  if (!taskId) {
    console.error(`[worker:${workerId}] sync job has no id or name, skipping`);
    return;
  }

  const logger = new TaskLogger(prisma, taskId, workerId);
  const browser = new WorkerBrowser();

  const account = await prisma.account.findUnique({
    where: { id: accountId },
  });
  if (!account) {
    await logger.updateStatus("FAILED_FINAL", {
      code: "ACCOUNT_NOT_FOUND",
      message: `账号 ${accountId} 不存在`,
    });
    return;
  }

  let profileId: string | null = null;
  let stopHeartbeat: (() => void) | null = null;

  try {
    // Cooldown guard: skip immediately if this account recently failed login
    if(familyGroupId && !await prisma.familyGroup.count({where:{id:familyGroupId,accountId}}))throw new UnrecoverableError("家庭组与母号不匹配");
    if (!job.data.ignoreCooldown) {
      const cooldownSecs = await pool.isLoginCoolingDown(accountId);
      if (cooldownSecs > 0) {
        await logger.log("WARN", `[sync] 主号登录冷却中（剩余 ${cooldownSecs} 秒），跳过本次同步`);
        throw new Error(`LOGIN_COOLDOWN: ${cooldownSecs}s remaining`);
      }
    }

    // Acquire profile + open AdsPower browser (retries other profiles on failure)
    await logger.log("INFO","正在等待浏览器窗口");
    const acquired = await pool.acquireAndOpen(workerId, accountId, adspower, {motherEmail: account.loginEmail});
    profileId = acquired.profileId;
    stopHeartbeat = pool.startHeartbeat(profileId, accountId, workerId);
    await logger.checkCancelled();
    await logger.log("INFO", "已取得浏览器窗口", {
      profileId,
      retained: Boolean(acquired.retained),
    });

    const page = await browser.connect(acquired.debugUrl, acquired.retained);

    const persistedTask = await prisma.task
      .findUnique({ where: { id: taskId }, select: { batchId: true, payload: true } })
      .catch(() => null);
    let persistedSyncPayload: Record<string, any> = {};
    if (persistedTask?.payload) {
      try {
        persistedSyncPayload = JSON.parse(persistedTask.payload) || {};
      } catch {
        persistedSyncPayload = {};
      }
    }
    const effectiveDisableSmsUnlock =
      job.data.disableSmsUnlock === true || persistedSyncPayload.disableSmsUnlock === true;

    let verificationTimedOut = false;
    const canAutoSmsUnlock =
      !effectiveDisableSmsUnlock &&
      !acquired.retained &&
      hasSmsUnlockCodes() &&
      Boolean(account.loginPassword);
    // Gmail auto-login (CAPTCHA still waits for manual resolution; phone challenge skips manual wait when SMS unlock codes are configured)
    let loginResult = acquired.retained
      ? await loginMother(page, account, logger)
      : await gmailLogin(page, account, logger, canAutoSmsUnlock ? { skipPhoneChallengeManualWait: true } : {});
    if (
      !loginResult.success &&
      canAutoSmsUnlock &&
      isSmsUnlockEligible(loginResult)
    ) {
      await logger.log(
        "INFO",
        `[sync] 母号登录触发 ${loginResult.reason}，尝试自动调用短信/二维码解锁服务`,
      );
      const unlockResult = await unlockWithSmsService(account, logger, {
        page,
        refreshToken: account.refreshToken,
      });
      verificationTimedOut = unlockResult.timedOut === true;
      if (unlockResult.resolved) {
        await logger.log(
          "INFO",
          `[sync] 短信解锁成功，重新尝试登录母号 ${account.loginEmail}`,
        );
        loginResult = await gmailLogin(page, account, logger, { skipPhoneChallengeManualWait: true });
      }
    }
    if (!loginResult.success) {
      await handleLoginResult(loginResult, { job, pool, prisma, logger, accountId, verificationTimedOut });
    }
    // Record which account is now logged into this profile
    await pool.setLastAccount(profileId!, accountId);

    await logger.checkCancelled();

    await browser.safeGoto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const adminEmail = account.loginEmail.trim().toLowerCase();
    let hasGroup = true;
    // Only an explicit manual/import request can change Google settings.
    const setup = job.data.readOnly === false;
    if (setup && account.status === "DISABLED") throw new Error("母号已禁用，无法设置家庭共享");
    {
      await sameAccount(page, adminEmail);
      await page.locator('a[href*="invitemembers"], a[href*="family/member/"], a[href*="family/create"]')
        .first().waitFor({ state: "visible", timeout: 10000 });
      hasGroup = await page.locator('a[href*="invitemembers"], a[href*="family/member/"]').count() > 0;
      if (hasGroup && !await page.locator('a[href*="invitemembers"]').count() &&
          !await page.getByText(/^(delete family group|delete your family group|删除家庭群组|刪除家庭群組)$/i).count()) {
        throw new Error("无法确认当前账号是家庭管理员，请人工核对");
      }
      if (!hasGroup) {
        if (!await page.locator('a[href*="family/create"]').count()) throw new Error("无法确认家庭组状态");
        await logger.checkCancelled();
        if (setup) {
          await createGoogleFamily(page, logger);
          await sameAccount(page, adminEmail);
          hasGroup = true;
        }
      }
      if (!hasGroup) {
        await prisma.$transaction(async tx=>{
          const groups=await tx.familyGroup.findMany({where:{accountId},select:{id:true}});
          await tx.familyMember.updateMany({
            where: { familyGroup: { accountId }, status: { in: ["ACTIVE", "PENDING"] } },
            data: { status: "REMOVED", removedAt: new Date() },
          });
          await tx.familyGroup.updateMany({ where: { accountId }, data: {
            memberCount: 0, pendingInviteCount: 0, availableSlots: 0, lastSyncedAt: new Date(),
          } });
          for(const g of groups)await detachRemovedChildren(tx,g.id);
        });
        await logger.log("INFO", "Google 账号尚未创建家庭组，已停止分配空位");
        await checkJoinRoster(prisma, taskId, []);
      }
    }
    let effectiveGroupId = familyGroupId;
    if (hasGroup) {
      const { members, availableSlots } = await scrapeMembersFromPage(page, adminEmail);
      await logger.checkCancelled();
      const target = familyGroupId || (await findOrCreateDbRecord(prisma, account, logger, 0)).familyGroupId;
      effectiveGroupId = target;
      if (!familyGroupId) await prisma.task.update({ where: { id: taskId,status:"RUNNING",...leaseWhere(taskId) }, data: { familyGroupId: target } });
      const counts = await dedupeAndUpdateGroupCounts(prisma, target, members, availableSlots, logger);
      const children = await alignChildAccounts(prisma, target);
      await checkJoinRoster(prisma, taskId, children);
      await logger.log("INFO", `已按母号名单对齐 ${children.length} 个子号`);
      await logger.log("INFO", `Sync complete: ${counts.memberCount} members, ${counts.availableSlots} slots available`);

    }

    // A successful login does not cancel an invitation cooldown or a manual group setting.
    const cooling = (await pool.isInviteCoolingDown(accountId)) > 0;
    await prisma.account.update({
      where: { id: accountId },
      data: { status: account.status === "DISABLED" ? "DISABLED" : "HEALTHY", syncError: cooling ? "INVITE_COOLDOWN" : null },
    });
    // Clear any accumulated failures or cooldowns
    await pool.clearAccountTaskFailures(accountId);
    await pool.clearLoginCooldown(accountId);

    let subscriptionVerified=false;
    let freePlan = false;
    await logger.checkCancelled();
    try {
      const subInfo = await scrapeSubscriptionInfo(page, (msg) => logger.log("INFO", msg));
      if (!subInfo) {
        await logger.log("WARN", "未识别到 Google One 订阅信息（保留待确认状态）");
      } else if (subInfo.status === null && subInfo.planName) {
        await prisma.account.update({ where: { id: accountId }, data: { subscriptionPlan: subInfo.planName } });
        await logger.log("INFO", `识别到套餐 ${subInfo.planName}，未读取到日期，保留原账单状态`);
      } else if (subInfo?.status) {
        // Only update subscriptionStatusUpdatedAt when the status actually changes
        const currentAccount = await prisma.account.findUnique({
          where: { id: accountId },
          select: { subscriptionStatus: true, subscriptionExpiresAt: true },
        });
        const isSuspended = subInfo.status === "SUSPENDED";

        // When SUSPENDED and scrape returns no expiresAt, preserve the DB's existing
        // subscriptionExpiresAt instead of overwriting with null. If the preserved
        // date has already passed, re-classify as EXPIRED (not SUSPENDED).
        let finalExpiresAt = subInfo.expiresAt;
        let finalStatus = subInfo.status;
        if (isSuspended && subInfo.planName !== "免费版 15 GB" && !subInfo.expiresAt && currentAccount?.subscriptionExpiresAt) {
          finalExpiresAt = currentAccount.subscriptionExpiresAt;
          if (currentAccount.subscriptionExpiresAt <= new Date()) {
            finalStatus = "EXPIRED";
            await logger.log("INFO",
              `Subscription SUSPENDED but previous expiresAt (${currentAccount.subscriptionExpiresAt.toISOString()}) has passed — marking as EXPIRED`);
          }
        }

        const statusChanged = currentAccount?.subscriptionStatus !== finalStatus;
        await prisma.account.update({
          where: { id: accountId },
          data: {
            subscriptionExpiresAt: finalExpiresAt,
            subscriptionStatus: finalStatus,
            subscriptionPlan: subInfo.planName,
            ...(statusChanged ? { subscriptionStatusUpdatedAt: new Date() } : {}),
          },
        });

        freePlan = isSuspended && subInfo.planName === "免费版 15 GB";
        subscriptionVerified=true;
        await logger.log("INFO", `Subscription refreshed: ${finalStatus}${statusChanged ? " (status changed)" : ""}, plan: ${subInfo.planName ?? "unknown"}, expires: ${finalExpiresAt?.toISOString() ?? "unknown"}`);
      }
    } catch {
      await logger.log("WARN", "Subscription refresh failed; family settings unchanged").catch(() => {});
    }
    if (setup) {
      await logger.checkCancelled();
      if (freePlan) {
        await logger.updateStatus("FAILED_FINAL", {
          code: "FAMILY_SHARING_UNAVAILABLE",
          message: "家庭组名单已同步，母号为免费版 15 GB，无法开启 Google One 订阅共享",
        });
        return;
      }
      const sharing = await ensureGoogleOneSharing(page, logger, adminEmail);
      if (!sharing.alreadyEnabled && !sharing.activated) {
        await logger.updateStatus("FAILED_FINAL", {
          code: "FAMILY_SHARING_UNVERIFIED",
          message: "家庭组名单已同步，未能确认 Google One 家庭共享已开启，请检查订阅及共享设置后重新同步",
        });
        return;
      }
    }
    if (!subscriptionVerified) {
      await logger.updateStatus("FAILED_FINAL",{code:"SUBSCRIPTION_INCOMPLETE",message:"家庭组名单已同步，订阅信息未能完整核实，请重试同步"});
      return;
    }

    // ── Same-window batch child invitations (when mother + children paired together) ──
    const inviteEmails = [
      ...new Set(
        (job.data.inviteEmails ?? [])
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e && e !== adminEmail),
      ),
    ];
    let inviteRosterVerified = true;
    if (inviteEmails.length > 0 && effectiveGroupId && hasGroup) {
      await logger.checkCancelled();
      const [existingMembers, freshGroup] = await Promise.all([
        prisma.familyMember.findMany({
          where: {
            familyGroupId: effectiveGroupId,
            status: { in: ["ACTIVE", "PENDING"] },
          },
          select: { email: true, status: true },
        }),
        prisma.familyGroup.findUnique({
          where: { id: effectiveGroupId },
          select: { availableSlots: true },
        }),
      ]);
      const memberStatusByEmail = new Map(
        existingMembers.map((m) => [m.email.trim().toLowerCase(), m.status]),
      );
      const pendingNewInvites: string[] = [];
      for (const childEmail of inviteEmails) {
        const curStatus = memberStatusByEmail.get(childEmail);
        if (curStatus) {
          await logger.log(
            "INFO",
            `[sync+pair] 子号 ${childEmail} 已在母号名单中 (${curStatus})，跳过重复发邀`,
          );
        } else {
          pendingNewInvites.push(childEmail);
        }
      }
      if (pendingNewInvites.length > 0) {
        const slots = freshGroup?.availableSlots ?? 0;
        if (pendingNewInvites.length > slots) {
          await logger.updateStatus("MANUAL_REVIEW", {
            code: "GROUP_FULL",
            message: `母号当前剩余空位 (${slots}) 不足，需发送 ${pendingNewInvites.length} 个新邀请，请核对名单`,
          });
          return;
        }
        await browser.safeGoto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await sameAccount(page, adminEmail);
        for (const childEmail of pendingNewInvites) {
          await logger.checkCancelled();
          await logger.log("INFO", `[sync+pair] 同窗直接向子号 ${childEmail} 发送家庭组邀请`);
          await executeInviteOnPage(page, childEmail, logger, prisma, effectiveGroupId);
        }
        inviteRosterVerified = await postTaskSync(page, prisma, effectiveGroupId, adminEmail, logger);
        if (!inviteRosterVerified) {
          await logger.updateStatus("MANUAL_REVIEW", {
            code: "INVITE_ROSTER_UNVERIFIED",
            message: "邀请已提交，但未能完整核实母号家庭组最新名单，请核实名单后再继续子号接邀",
          });
          return;
        }
      }
    }

    // ── Same-window Mother Antigravity OAuth RT capture (skip if valid RT already exists) ──
    const shouldCaptureMotherRt =
      Boolean(account.loginPassword) &&
      (job.data.captureMotherRt === true || (setup && job.data.captureMotherRt !== false));
    if (shouldCaptureMotherRt) {
      const freshMother = await prisma.account.findUnique({
        where: { id: accountId },
        select: { refreshToken: true, health: true },
      });
      const motherNeedsRt =
        !freshMother?.refreshToken ||
        (freshMother.health as { google?: string } | null)?.google === "REAUTH";
      if (motherNeedsRt) {
        await captureInlineOAuthToken(
          page,
          {
            loginEmail: account.loginEmail,
            loginPassword: account.loginPassword!,
            totpSecret: account.totpSecret ?? undefined,
          },
          logger,
          prisma,
          {
            role: "mother",
            targetId: accountId,
            disableSmsUnlock: effectiveDisableSmsUnlock,
            taskId,
          },
        );
      } else {
        await logger.log("INFO", `[sync] 母号已有有效 RT，跳过重复 OAuth (${account.loginEmail})`);
      }
    }

    // ── Dispatch follow-up child accept-invite + inline RT jobs once invites are verified ──
    if (inviteRosterVerified && job.data.pairChildIds?.length && deps.automationQueue && effectiveGroupId) {
      for (const childId of job.data.pairChildIds) {
        const child = await prisma.agentAccount.findUnique({ where: { id: childId } });
        if (!child || !child.loginPassword || child.archivedAt || child.banned) continue;
        const childEmailLower = child.loginEmail.trim().toLowerCase();
        const memRow = await prisma.familyMember.findFirst({
          where: {
            familyGroupId: effectiveGroupId,
            email: { equals: childEmailLower, mode: "insensitive" },
            status: { in: ["PENDING", "ACTIVE"] },
          },
          select: { status: true },
        });
        if (!memRow) {
          await logger.log("WARN", `[sync+pair] 名单中未找到子号 ${child.loginEmail} 的 PENDING/ACTIVE 记录，跳过派发接邀`);
          continue;
        }
        if (memRow.status === "ACTIVE") {
          await prisma.agentAccount.update({
            where: { id: child.id },
            data: {
              familyGroupId: effectiveGroupId,
              motherGroupId: effectiveGroupId,
              motherAccountId: accountId,
              autoCheckAt: new Date(),
              autoCheckGroup: effectiveGroupId,
              ...(child.status === "REGISTERED" || child.status === "PHONE_VERIFIED" ? { status: "IN_GROUP" } : {}),
            },
          });
          await logger.log("INFO", `[sync+pair] 子号 ${child.loginEmail} 已在组内 ACTIVE，直接对齐归属`);
          continue;
        }

        // Idempotent check: skip if an active ACCEPT_INVITE task already exists for this child & group
        const existingActive = await prisma.task.findFirst({
          where: {
            type: "ACCEPT_INVITE",
            familyGroupId: effectiveGroupId,
            seatEmail: { equals: child.loginEmail, mode: "insensitive" },
            status: { in: ["PENDING", "RUNNING"] },
          },
          select: { id: true },
        });
        if (existingActive) {
          await logger.log("INFO", `[sync+pair] 子号 ${child.loginEmail} 已有进行中的接邀任务 (${existingActive.id})，不重复创建`);
          continue;
        }

        const childTask = await prisma.task.create({
          data: {
            type: "ACCEPT_INVITE",
            source: "console-family",
            ...(persistedTask?.batchId ? { batchId: persistedTask.batchId } : {}),
            accountId,
            familyGroupId: effectiveGroupId,
            seatEmail: child.loginEmail,
            status: "PENDING",
            payload: JSON.stringify({
              action: "accept-invite",
              parentTaskId: taskId,
              email: child.loginEmail,
              motherEmail: account.loginEmail,
              familyGroupId: effectiveGroupId,
              childAccountId: child.id,
              ...(effectiveDisableSmsUnlock ? { disableSmsUnlock: true } : {}),
            }),
          },
        });
        await prisma.agentAccount.update({
          where: { id: child.id },
          data: { lastTaskId: childTask.id },
        });
        let delivered = true;
        await deps.automationQueue
          .add(
            "accept-invite",
            {
              taskId: childTask.id,
              action: "accept-invite",
              credentials: {
                email: child.loginEmail,
                password: child.loginPassword,
                totpSecret: child.totpSecret ?? undefined,
                recoveryEmail: child.recoveryEmail ?? undefined,
              },
              familyTarget: {
                accountId,
                familyGroupId: effectiveGroupId,
                childId: child.id,
              },
              disableSmsUnlock: effectiveDisableSmsUnlock,
              source: "console-family",
            },
            { ...JOB_DEFAULTS, jobId: "automation-" + childTask.id },
          )
          .catch(async () => {
            delivered = false;
            await prisma.task.updateMany({
              where: { id: childTask.id, status: "PENDING" },
              data: { lastErrorCode: "WAITING_DELIVERY" },
            });
          });
        if (delivered) {
          await logger.log("INFO", `[sync+pair] 已派发子号 ${child.loginEmail} 单窗接邀+取RT任务 (${childTask.id})`);
        } else {
          await logger.log(
            "WARN",
            `[sync+pair] 子号 ${child.loginEmail} 接邀任务 (${childTask.id}) 队列暂缓，将由后台对账自动补投递`,
          );
        }
      }
    }

    await logger.updateStatus("SUCCESS");
  } catch (error) {
    // Don't overwrite MANUAL_REVIEW status if login challenge was detected
    if (error instanceof UnrecoverableError) throw error;

    const errMsg = error instanceof Error ? error.message : String(error);

    await logger.updateStatus("FAILED_RETRYABLE", {
      code: errMsg.startsWith("JOIN_NOT_VISIBLE") ? "JOIN_NOT_VISIBLE" :
        errMsg.startsWith("LOGIN_COOLDOWN") ? "LOGIN_COOLDOWN" : profileId ? "SYNC_ERROR" : "PROFILE_ACQUIRE_FAILED",
      message: errMsg,
    });

    throw error;
  } finally {
    stopHeartbeat?.();
    await browser.disconnect().catch(() => {});
    if (profileId) {
      await pool.closeOwned(profileId,workerId,adspower).catch(() => {});
      await pool.release(profileId, workerId).catch(() => {});
    }
    await pool.releaseAccount(accountId, workerId).catch(() => {});
  }
}

/**
 * Scrape family member info from the Google Family page.
 * Visits each member's detail page to read the real email address,
 * since emails are not always shown on the list page.
 *
 * Returns { members, availableSlots }.
 */
export async function scrapeMembersFromPage(
  page: import("playwright").Page,
  adminEmail: string = ""
): Promise<{ members: ScrapedMember[]; availableSlots: number }> {
  const _t0 = Date.now();
  const _ts = () => `[${new Date().toISOString().slice(11, 23)}][+${Date.now() - _t0}ms]`;
  console.log(`${_ts()} [scrape] start: waitForLoadState(domcontentloaded)`);
  await page.waitForLoadState("domcontentloaded", { timeout: 60000 });
  console.log(`${_ts()} [scrape] domcontentloaded done`);

  // Parse available slots from invite button text
  console.log(`${_ts()} [scrape] extracting invite link text`);
  const inviteLocator = page.locator('a[href*="invitemembers"]').first();
  const inviteLinkText = (await inviteLocator.count()) > 0
    ? await inviteLocator.textContent({ timeout: 3000 }).catch(() => "")
    : "";
  const slotMatch = inviteLinkText?.match(/(\d+)/);
  console.log(`${_ts()} [scrape] invite link text done: "${inviteLinkText?.slice(0, 40)}"`);

  // KEY INSIGHT: a[href*="family/member/"] IS the "Family member details" link.
  // The member's display name lives in SIBLING elements inside the parent card container,
  // NOT inside the <a> element itself.
  console.log(`${_ts()} [scrape] starting page.evaluate for card extraction`);
  const cardDebug = await page.evaluate(() => {
    const links = document.querySelectorAll('a[href*="family/member/"]');
    return Array.from(links).map((link) => {
      const href = link.getAttribute("href") ?? "";

      // Walk up to find the card container (li, or a div that wraps both name + link)
      const card = link.closest("li, [data-member], .member-card") ?? link.parentElement;

      // Collect leaf-node texts from the CARD, excluding any text from inside the <a>
      const cardDescendants = card ? Array.from(card.querySelectorAll("*")) : [];
      const leafTexts = cardDescendants
        .filter((c) => c.children.length === 0 && !link.contains(c))
        .map((c) => c.textContent?.trim() ?? "")
        .filter((t) => t.length > 0)
        .slice(0, 10);

      // Best name: not an email, not purely numeric, not too short (avatar letter)
      const nameEl = cardDescendants.find((child) => {
        if (link.contains(child)) return false; // skip anything inside the <a>
        if (child.children.length > 0) return false; // leaf nodes only
        const text = child.textContent?.trim() ?? "";
        return (
          text.length > 1 && // exclude single avatar letters
          text.length < 80 &&
          !text.includes("@") &&
          !text.toLowerCase().includes("family member") &&
          !/^\d+$/.test(text) // exclude pure numbers
        );
      });

      const displayName = nameEl?.textContent?.trim() ?? "";
      return { href, displayName, leafTexts };
    });
  });

  console.log(`${_ts()} [scrape] page.evaluate done, card raw count: ${cardDebug.length}`);

  // Filter out Family Manager cards — detect by card text on list page
  const managerKw = ["family manager", "家庭群组管理员", "家庭群組管理員", "管理者"];
  const cardData = cardDebug.filter((c) => {
    const joined = c.leafTexts.join(" ").toLowerCase();
    return !managerKw.some((kw) => joined.includes(kw));
  }).map(({ href, displayName }) => ({ href, displayName }));

  const seenGaiaIds = new Set<string>();
  const uniqueCards: Array<{ href: string; displayName: string; gaiaId: string }> = [];
  for (const card of cardData) {
    if (!card.href) continue;

    // Extract gaiaId from href:
    //   /g/<id> = Google account (manager or accepted member)
    //   /member/i/<id> or /member/<id> = pending invite
    const gaiaId =
      card.href.match(/\/g\/([\d]+)/)?.[1] ??
      card.href.match(/\/member\/i\/([-\d]+)/)?.[1] ??
      card.href.match(/\/member\/([-\d]+)/)?.[1] ??
      card.href;
    if (!seenGaiaIds.has(gaiaId)) {
      seenGaiaIds.add(gaiaId);
      uniqueCards.push({ ...card, gaiaId });
    }
  }

  console.log(`${_ts()} [scrape] unique cards after dedup: ${uniqueCards.length}, starting detail page visits`);
  const members: ScrapedMember[] = [];
  const baseUrl = "https://myaccount.google.com/";

  for (const card of uniqueCards) {
    const url=new URL(card.href,baseUrl);
    if(url.origin!=="https://myaccount.google.com"||!url.pathname.startsWith("/family/member/"))throw Error("家庭成员详情地址无效");
    let detailUrl=url.href;
      
    // Force English UI to reliably match "Cancel invitation" / "Revoke" button texts
    if (detailUrl.includes("?")) {
      detailUrl += "&hl=en";
    } else {
      detailUrl += "?hl=en";
    }

    try {
      console.log(`${_ts()} [scrape] visiting detail page ${uniqueCards.indexOf(card)+1}/${uniqueCards.length}: ${card.gaiaId}`);
      await page.goto(detailUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForTimeout(200);

      // Read emails from leaf-node elements only to avoid concatenated parent text
      const rawEmails: string[] = await page.evaluate(() => {
        const leafEls = Array.from(document.querySelectorAll("*"))
          .filter((el) => el.children.length === 0); // leaf nodes only
        const texts = leafEls
          .map((el) => el.textContent?.trim() ?? "")
          .filter((t) => t.includes("@") && t.includes("."));
        // Strict ASCII-only email regex to reject concatenated name+email+role strings
        return texts.filter((t) => /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/.test(t));
      });

      // If the ONLY email on the page is the admin's AND this is a /g/ card (Google account page),
      // this is the manager's own card → skip entirely.
      // For /member/i/ cards (pending invites) showing admin email, keep as gaiaOnly.
      const detailEmail = await memberDetailAddress(page);
      if (detailEmail) rawEmails.push(detailEmail);
      const nonAdminEmails = rawEmails.filter((e) => e.toLowerCase() !== adminEmail);
      const isGoogleAccountCard = /\/g\/\d+/.test(card.href);
      if (rawEmails.length > 0 && nonAdminEmails.length === 0 && isGoogleAccountCard) {
        // Manager detail page — only admin email found on /g/ card, skip entirely
        continue;
      }

      if(new Set(nonAdminEmails.map(e=>e.toLowerCase())).size>1) throw Error("成员详情中出现多个邮箱");
      const email = nonAdminEmails[0]?.trim().toLowerCase() ?? "";

      // Role
      const role = await page.evaluate(() =>
        document.querySelector(".ImPZoc, [data-member-role]")?.textContent?.trim() ?? "member"
      );

      // Detect pending invite: Google shows cancel/revoke button instead of remove button.
      // Check all button texts on the page for cancel-invite indicators.
      const isPending = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll("button, a"))
          .map((el) => el.textContent?.trim() ?? "");
        const cancelKw = ["取消邀請", "取消邀请", "撤銷", "撤销", "Cancel invitation", "Revoke"];
        return btns.some((t) => cancelKw.some((kw) => t.includes(kw)));
      });

      if (email || card.gaiaId) {
        members.push({
          email,
          displayName: card.displayName,
          role,
          googleMemberId: card.gaiaId,
          isPending:isPending || card.href.includes("/member/i/"),
        });
      }
    } catch {
      throw Error("未能读取完整成员详情，保留上次名单");
    }

    // Navigate back to family list
    await page.goto("https://myaccount.google.com/family/details?hl=en", {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    }).catch(() => {});
    await page.waitForTimeout(200);
  }

  // members array already excludes the Family Manager, so capacity is 5 (not 6)
  if(!members.length && slotMatch && Number(slotMatch[1])<5)throw Error("Google 空位和空名单不一致，保留上次名单");
  const finalSlots = slotMatch ? parseInt(slotMatch[1], 10) : Math.max(0, 5 - members.length);
  return { members, availableSlots: finalSlots };
}

/**
 * Reconcile scraped members with the database.
 *
 * Two categories of scraped members:
 *   A) emailMembers   — have email (pending invites, or detail page showed email)
 *   B) gaiaOnlyMembers — no email but have GAIA ID (accepted invite, Google hides email)
 *
 * Strategy:
 *   1. Upsert email members normally.
 *   2. For REMOVED marking: skip if gaiaOnly members exist (they may correspond to DB records).
 *   3. For gaiaOnly members: only use an exact previously recorded ID.
 */
export async function reconcileMembers(
  prisma: import("@prisma/client").Prisma.TransactionClient,
  familyGroupId: string,
  scrapedMembers: ScrapedMember[],
  logger: TaskLogger,
): Promise<void> {
  const emailMembers = scrapedMembers.filter((m) => !!m.email);
  const gaiaOnlyMembers = scrapedMembers.filter((m) => !m.email && !!m.googleMemberId);

  if (emailMembers.length === 0 && gaiaOnlyMembers.length === 0) {
    // Zero members scraped — mark all existing ACTIVE/PENDING members as REMOVED
    // so DB stays consistent with the actual Google family group state.
    const staleMembers = await prisma.familyMember.findMany({
      where: { familyGroupId, status: { in: ["ACTIVE", "PENDING"] } },
      select: { id: true, email: true },
    });
    if (staleMembers.length > 0) {
      await prisma.familyMember.updateMany({
        where: { familyGroupId, status: { in: ["ACTIVE", "PENDING"] } },
        data: { status: "REMOVED", removedAt: new Date() },
      });
      const emails = staleMembers.map((m) => m.email).join(", ");
      await logger.log("INFO",
        `Marked ${staleMembers.length} member(s) as REMOVED (0 members on page): ${emails}`);
    } else {
      await logger.log("INFO", "No members scraped and no active members in DB — nothing to reconcile");
    }
    return;
  }

  const existing = await prisma.familyMember.findMany({ where: { familyGroupId } });
  const scrapedEmails = new Set(emailMembers.map((m) => m.email));

  // Track which DB member IDs were claimed by gaiaOnly linking (Step 2)
  const claimedIds = new Set<string>();

  // --- Step 1: Upsert email members ---
  for (const scraped of emailMembers) {
    const newStatus = scraped.isPending ? "PENDING" : "ACTIVE";

    // Check previous record BEFORE upsert to detect PENDING → ACTIVE transitions
    // and to preserve joinedAt (should only be set once on first join)
    const previousRecord = await prisma.familyMember.findUnique({
      where: { familyGroupId_email: { familyGroupId, email: scraped.email } },
      select: { status: true, joinedAt: true },
    });

    await prisma.familyMember.upsert({
      where: { familyGroupId_email: { familyGroupId, email: scraped.email } },
      update: {
        displayName: scraped.displayName || undefined,
        role: scraped.role,
        status: newStatus,
        removedAt: null,
        // Fix #2: Only overwrite googleMemberId if scraped value is valid.
        // Prevents a failed scrape from clearing a previously correct GAIA ID.
        ...(scraped.googleMemberId ? { googleMemberId: scraped.googleMemberId } : {}),
        // Only set joinedAt on first activation — never overwrite an existing value
        ...(newStatus === "ACTIVE" && !previousRecord?.joinedAt ? { joinedAt: new Date() } : {}),
      },
      create: {
        familyGroupId,
        email: scraped.email,
        displayName: scraped.displayName || undefined,
        role: scraped.role,
        status: newStatus,
        googleMemberId: scraped.googleMemberId || undefined,
        joinedAt: newStatus === "ACTIVE" ? new Date() : undefined,
      },
    });
    await logger.log("INFO",
      `Upserted member: ${scraped.email} status=${newStatus} (gaia=${scraped.googleMemberId || "unknown"})`);

    // Sync Order status: when member transitions to ACTIVE (accepted invite),
    // update the corresponding Order from INVITE_SENT → COMPLETED.
    // Uses case-insensitive email match to handle legacy mixed-case records.
    if (newStatus === "ACTIVE" && (!previousRecord || previousRecord.status !== "ACTIVE")) {
      const updatedOrders = await prisma.order.updateMany({
        where: {
          familyGroupId,
          userEmail: {equals:scraped.email,mode:"insensitive"},
          status: { in: ["INVITE_SENT", "WAIT_USER_ACCEPT", "TASK_QUEUED"] },
        },
        data: {
          status: "COMPLETED",
          resultMessage: "Member accepted invite (detected by sync)",
        },
      });
      if (updatedOrders.count > 0) {
        await logger.log("INFO", `Order status synced to COMPLETED for ${scraped.email} (${updatedOrders.count} order(s))`);
      }
    }

    // Cleanup: if this member has a gaiaId, delete any OTHER records in the same group
    // with the same gaiaId but a DIFFERENT email (fixes previously scraped corrupted emails
    // like "송지연user@gmail.com구성원" that were stored due to textContent concatenation)
    if (scraped.googleMemberId) {
      const dupes = await prisma.familyMember.findMany({
        where: {
          familyGroupId,
          googleMemberId: scraped.googleMemberId,
          email: { not: scraped.email },
        },
        select: { id: true, email: true },
      });
      for (const dupe of dupes) {
        if(!dupe.email.endsWith("@gaia.unknown"))throw Error("成员标识与邮箱冲突，请核实名单");
        await prisma.familyMember.delete({ where: { id: dupe.id } });
        await logger.log("INFO", `Deleted duplicate member record: ${dupe.email} (same gaiaId=${scraped.googleMemberId})`);
      }
    }
  }

  // --- Step 2: Link gaiaOnly members to existing DB records ---
  // These are members whose email Google hides (e.g. accepted invite shows display name only).
  // Also match REMOVED records — they may have been re-invited.

  for (const scrape of gaiaOnlyMembers) {
    const newStatus = scrape.isPending ? "PENDING" : "ACTIVE";
    await logger.log("INFO", `Linking gaiaOnly member: gaia=${scrape.googleMemberId}, name="${scrape.displayName}", pending=${scrape.isPending}`);

    // Tier 1: Already linked by gaiaId in a previous sync
    const byGaia = await prisma.familyMember.findFirst({
      where: { familyGroupId, googleMemberId: scrape.googleMemberId },
    });
    if (byGaia) {
      await prisma.familyMember.update({
        where: { id: byGaia.id },
        data: {
          status: newStatus,
          displayName: scrape.displayName || byGaia.displayName || undefined,
        },
      });
      claimedIds.add(byGaia.id);
      await logger.log("INFO", `T1 linked: gaia=${scrape.googleMemberId} → ${byGaia.email} (status=${newStatus})`);
      continue;
    }

    // Never infer an email from display names or an unmatched invitation.
    const placeholder = `pending-${scrape.googleMemberId}@gaia.unknown`;
    await prisma.familyMember.upsert({
      where: { familyGroupId_email: { familyGroupId, email: placeholder } },
      update: {
        displayName: scrape.displayName || undefined,
        googleMemberId: scrape.googleMemberId,
        status: newStatus,
      },
      create: {
        familyGroupId,
        email: placeholder,
        displayName: scrape.displayName || undefined,
        googleMemberId: scrape.googleMemberId,
        role: scrape.role ?? "member",
        status: newStatus,
        joinedAt: new Date(),
      },
    });
    await logger.log("WARN",
      `T4 created placeholder for gaia=${scrape.googleMemberId} ("${scrape.displayName}") — ` +
      `real email unknown.`
    );
  }

  // --- Step 3: Mark stale members as REMOVED ---
  // After gaiaOnly linking is complete, check which DB members are NOT represented
  // on the scraped page. A member is stale if:
  //   (a) its email is NOT in scrapedEmails (not an email-visible member)
  //   (b) it was NOT claimed by gaiaOnly linking (not a gaia-linked member)
  //   (c) its gaiaId is NOT in the scraped gaiaOnly set (not already matched by gaia)
  //   (d) its status is ACTIVE or PENDING (not already REMOVED)
  const scrapedGaiaIds = new Set(scrapedMembers.filter((m) => m.googleMemberId).map((m) => m.googleMemberId));

  for (const member of existing) {
    if (member.status === "REMOVED" || (gaiaOnlyMembers.length && !member.googleMemberId)) continue;
    if (scrapedEmails.has(member.email)) continue;
    if (claimedIds.has(member.id)) continue;
    if (member.googleMemberId && scrapedGaiaIds.has(member.googleMemberId)) continue;

    await prisma.familyMember.update({
      where: { id: member.id },
      data: { status: "REMOVED", removedAt: new Date() },
    });
    await logger.log("INFO", `Marked ${member.email} as REMOVED (not on page, not linked by gaia)`);
  }
}

const NON_ADMIN_CAPACITY = 5;

/**
 * Shared helper: deduplicate scraped members, reconcile with DB,
 * compute slot counts, and update the FamilyGroup record.
 *
 * Used by: processSync, postTaskSync, and remove.processor inline sync.
 * Centralised here so slot-calculation logic stays in one place.
 */
export async function dedupeAndUpdateGroupCounts(
  prisma: PrismaClient,
  familyGroupId: string,
  members: ScrapedMember[],       // raw scraped (may contain duplicates)
  pageSlots: number,              // availableSlots from scrapeMembersFromPage
  logger: TaskLogger,
  opts?: { skipReconcile?: boolean }
): Promise<{ memberCount: number; availableSlots: number }> {
  return prisma.$transaction(async tx=>{
  await tx.$queryRaw`SELECT id FROM "FamilyGroup" WHERE id=${familyGroupId} FOR UPDATE`;
  // --- Deduplicate by email ---
  const seenEmails = new Set<string>();
  const dedupedMembers = members.filter((m) => {
    const key = m.email?.toLowerCase();
    if (!key) return true; // gaiaOnly members always kept
    if (seenEmails.has(key)) return false;
    seenEmails.add(key);
    return true;
  });

  if (dedupedMembers.length < members.length) {
    await logger.log("WARN",
      `Deduped ${members.length - dedupedMembers.length} duplicate email(s) (${members.length} → ${dedupedMembers.length})`);
  }

  // --- Reconcile with DB ---
  if (!opts?.skipReconcile) {
    await reconcileMembers(tx, familyGroupId, dedupedMembers, logger);
  }

  if (!opts?.skipReconcile) await detachRemovedChildren(tx,familyGroupId);
  // --- Compute slot counts ---
  // Use RAW (non-deduped) count for slots because Google counts duplicate
  // invitations as separate occupied slots.
  const rawNonAdmin = members.filter(
    (m) => !m.role.toLowerCase().includes("manager")
  );
  const dedupedNonAdmin = dedupedMembers.filter(
    (m) => !m.role.toLowerCase().includes("manager")
  );
  const activeNonAdmin = dedupedNonAdmin.filter((m) => !m.isPending);
  const pendingNonAdmin = dedupedNonAdmin.filter((m) => m.isPending);
  const computedSlots = Math.max(0, NON_ADMIN_CAPACITY - rawNonAdmin.length);

  // Diagnostic: log divergence between Google invite link and computed value.
  // We trust computedSlots (derived from actual member count) because
  // Google's invite link text can be stale/cached. Over-invite risk is
  // safely caught at execution time by invite processor's FAMILY_FULL detection.
  if (pageSlots !== computedSlots) {
    await logger.log("WARN",
      `Slot divergence: page says ${pageSlots}, computed=${computedSlots} (using computed)`);
  }

  // --- Update DB ---
  const saved=await tx.familyGroup.update({
    where: { id: familyGroupId },
    data: {
      memberCount: activeNonAdmin.length,
      availableSlots: computedSlots,
      pendingInviteCount: pendingNonAdmin.length,
      lastSyncedAt: new Date(),
    },
  });

  await logger.log("INFO",
    `Group counts updated: ${activeNonAdmin.length} active members, ${pendingNonAdmin.length} pending invites, ${computedSlots} slots available`);

  return {memberCount:saved.memberCount,availableSlots:saved.availableSlots};
  },{timeout:20000});
}

/**
 * Recalculate memberCount and availableSlots from actual FamilyMember records in DB.
 *
 * More reliable than page card counting (countMemberCardsOnPage) which can miscount
 * the family manager card and inflate memberCount by 1, causing phantom "no slots"
 * when slots actually exist.
 *
 * Used by: invite.processor, remove.processor post-operation recount.
 * Full sync (dedupeAndUpdateGroupCounts) still uses scraped data as authoritative source.
 */
export async function recalcGroupCountsFromDB(
  prisma: import("@prisma/client").Prisma.TransactionClient,
  familyGroupId: string,
  logger?: TaskLogger
): Promise<{ memberCount: number; availableSlots: number }> {
  // Look up admin email to exclude from count (safety: admin normally not in FamilyMember table,
  // but scheduler applies the same guard so we stay consistent)
  const group = await prisma.familyGroup.findUnique({
    where: { id: familyGroupId },
    select: { account: { select: { loginEmail: true } } },
  });
  const adminEmail = (group?.account?.loginEmail ?? "").trim().toLowerCase();

  const [activeMembers, pendingMembers] = await Promise.all([
    prisma.familyMember.count({
      where: {
        familyGroupId,
        status: "ACTIVE",
        ...(adminEmail ? { email: { not: adminEmail } } : {}),
      },
    }),
    prisma.familyMember.count({
      where: {
        familyGroupId,
        status: "PENDING",
        ...(adminEmail ? { email: { not: adminEmail } } : {}),
      },
    }),
  ]);

  const computedSlots = Math.max(0, NON_ADMIN_CAPACITY - (activeMembers + pendingMembers));

  await prisma.familyGroup.update({
    where: { id: familyGroupId },
    data: {
      memberCount: activeMembers,
      pendingInviteCount: pendingMembers,
      availableSlots: computedSlots,
      lastSyncedAt: new Date(),
    },
  });

  if (logger) {
    await logger.log("INFO",
      `Group counts recalculated from DB: ${activeMembers} active, ${pendingMembers} pending, ${computedSlots} slots available`);
  }

  return { memberCount: activeMembers, availableSlots: computedSlots };
}
