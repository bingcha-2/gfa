import { loginMother } from "../mother-login";
import { memberDetailAddress } from "../family-page-data";
import {randomUUID} from "node:crypto";
/**
 * Remove member processor.
 *
 * Flow:
 * 1. Acquire profile lock
 * 2. Start AdsPower browser profile
 * 3. Connect via CDP
 * 4. Navigate to Google One Family management page
 * 5. Remove the target member (with password + TOTP if needed)
 * 6. Take screenshots, update statuses
 * 7. Release lock, close profile
 *
 * Reuses removeMemberOnPage logic from replace.processor.
 */

import { Job, UnrecoverableError } from "bullmq";
import { PrismaClient } from "@prisma/client";
import type { RemoveMemberPayload } from "@gfa/shared";

import { AdsPowerClient } from "../adspower-client";
import { BrowserPool } from "../browser-pool";
import { WorkerBrowser } from "../browser-context";
import { TaskLogger } from "../task-logger";
import { gmailLogin } from "../gmail-login";
import { handleLoginResult } from "../handle-login-result";
import { generateTOTP, totpSecondsRemaining, currentTotpWindow, lastUsedTotpWindow, markTotpUsed } from "../totp";
import { checkTransferBatchProgress } from "../check-transfer-progress";
import { Queue } from "bullmq";
import { postTaskSync } from "../post-task-sync";
import { sameAccount } from "../empty-family";

const GOOGLE_FAMILY_URL = "https://myaccount.google.com/family/details?hl=en";

type RemovalCredentials = {
  password?: string;
  totpSecret?: string;
  googleMemberId?: string;
  displayName?: string;
};

class RemovalReview extends Error {
  constructor(readonly code: "REMOVE_AUTH_REJECTED" | "REMOVE_UNCONFIRMED", message: string) {
    super(message);
  }
}

function checkRemovalPage(url: string) {
  const { origin, pathname } = new URL(url);
  if (origin === "https://accounts.google.com" && /^\/(?:v\d+\/)?signin\/rejected\/?$/.test(pathname)) {
    throw new RemovalReview("REMOVE_AUTH_REJECTED", "Google 拒绝了移除操作的重新认证，已停止重试，请手动核对家庭组名单");
  }
}

export interface RemoveProcessorDeps {
  prisma: PrismaClient;
  adspower: AdsPowerClient;
  pool: BrowserPool;
  workerId: string;
  inviteQueue: Queue;
}

export async function processRemove(
  job: Job<RemoveMemberPayload & { taskId: string }>,
  deps: RemoveProcessorDeps
): Promise<void> {
  const { prisma, adspower, pool, workerId } = deps;
  const { familyGroupId, memberEmail } = job.data;
  const taskId = job.data.taskId ?? job.id ?? job.name;
  if (!taskId) {
    console.error(`[worker:${workerId}] remove job has no id, skipping`);
    return;
  }

  const logger = new TaskLogger(prisma, taskId, workerId);
  const browser = new WorkerBrowser();

  const account = await prisma.account.findUnique({ where: { id: job.data.accountId } });
  if (!account) {
    await logger.updateStatus("FAILED_FINAL", { code: "ACCOUNT_NOT_FOUND", message: `账号不存在` });
    return;
  }

  let profileId: string | null = null;
  let stopHeartbeat: (() => void) | null = null;
  const lockedAccountId = account.id;

  try {
    // Look up member DB record before acquiring browser resource
    const memberRecord = await prisma.familyMember.findFirst({
      where: { familyGroupId, email: memberEmail },
      select: { id:true, googleMemberId: true, displayName: true, status: true },
    });
    if (memberRecord?.status === "REMOVED" || !memberRecord ||
        ((job.data as any).memberId && (job.data as any).memberId!==memberRecord.id) ||
        ((job.data as any).originalMemberStatus && memberRecord.status !== (job.data as any).originalMemberStatus)) {
      await logger.updateStatus("MANUAL_REVIEW", {code:"ROSTER_CHANGED",message:"本地成员关系已变化，请同步核对"});
      return;
    }

    // Cooldown guard: skip immediately if this account recently failed login
    if (!job.data.ignoreCooldown) {
      const cooldownSecs = await pool.isLoginCoolingDown(account.id);
      if (cooldownSecs > 0) {
        await logger.log("WARN", `[remove] 主号登录冷却中（剩余 ${cooldownSecs} 秒），跳过本次执行`);
        await logger.updateStatus("FAILED_RETRYABLE", { code: "LOGIN_COOLDOWN", message: `主号登录冷却中，剩余 ${cooldownSecs} 秒` });
        throw new Error(`LOGIN_COOLDOWN: ${cooldownSecs}s remaining`);
      }
    }

    // Acquire profile + open AdsPower browser (retries other profiles on failure)
    const acquired = await pool.acquireAndOpen(workerId, account.id, adspower, {motherEmail: account.loginEmail});
    profileId = acquired.profileId;
    stopHeartbeat = pool.startHeartbeat(profileId, account.id, workerId);
    await logger.log("INFO", `Removing member ${memberEmail}`, {
      profileId,
      retained: Boolean(acquired.retained),
      familyGroupId,
      gaiaId: memberRecord?.googleMemberId ?? "unknown",
    });
    await logger.updateStatus("RUNNING");

    const page = await browser.connect(acquired.debugUrl, acquired.retained);

    const loginResult = await (acquired.retained ? loginMother : gmailLogin)(page, account, logger);
    if (!loginResult.success) {
      await handleLoginResult(loginResult, { job, pool, prisma, logger, accountId: account.id });
    }
    // Record which account is now logged into this profile
    await pool.setLastAccount(profileId!, account.id);


    // Reuse this authenticated session only for pending members in the same
    // explicit batch. Each retains a separate task and a BullMQ fallback job.
    const current = await prisma.task.findUniqueOrThrow({where:{id:taskId}, select:{status:true,batchId:true}});
    if (!["RUNNING","PENDING","FAILED_RETRYABLE"].includes(current.status)) return;
    const removeAndSync = async (memberEmail:string, memberRecord:{googleMemberId:string|null;displayName:string|null}, logger:TaskLogger, expected?:string) => {
      await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60000 });

      checkRemovalPage(page.url());
      // Query other members' GAIA IDs for cross-validation safety check
      const otherMembers = await prisma.familyMember.findMany({
        where: {
          familyGroupId,
          email: { not: memberEmail },
          googleMemberId: { not: null },
          status: { not: "REMOVED" },
        },
        select: { googleMemberId: true },
      });
      const otherGaiaIds = new Set(otherMembers.map((m) => m.googleMemberId!).filter(Boolean));
      await logger.log("INFO", `Cross-validation set: ${otherGaiaIds.size} other member GAIA IDs loaded`);

      await sameAccount(page, account.loginEmail);
      await logger.checkCancelled();
      // Execute remove on page using gaiaId (S0) when available, falling back to S1/S2/S3
      const removeResult = await removeMemberOnPage(page, memberEmail, logger, {
        password: account.loginPassword ?? undefined,
        totpSecret: account.totpSecret ?? undefined,
        googleMemberId: memberRecord?.googleMemberId ?? undefined,
        displayName: memberRecord?.displayName ?? undefined,
      }, otherGaiaIds, expected);

      // Idempotent success: member was already removed (e.g. previous attempt succeeded
      // but was reported as failed due to confirm button timeout)
      if (removeResult === "ALREADY_REMOVED") {
        await logger.log("INFO", `Member ${memberEmail} already removed from Google page (idempotent success)`);
        // Still run post-sync to reconcile DB state
      }

      // ── Post-removal sync ──
      // Reuse the shared postTaskSync which handles: dedup, reconcile, slot
      // calculation — all in one consistent path.
      const syncOk = await postTaskSync(page, prisma, familyGroupId, account.loginEmail ?? "", logger);

      const verified = syncOk && await prisma.familyMember.findUnique({
        where: {familyGroupId_email:{familyGroupId,email:memberEmail}}, select:{status:true},
      });
      if (!verified || verified.status !== "REMOVED") {
        throw new RemovalReview("REMOVE_UNCONFIRMED", "未能确认成员已离组，请同步名单后核对");
      }
      await prisma.agentAccount.updateMany({
        where:{loginEmail:memberEmail, familyGroupId},
        data:{familyGroupId:null, motherGroupId:null, motherAccountId:null},
      });
      await logger.updateStatus("SUCCESS");
      await logger.log("INFO", `Member ${memberEmail} removed successfully`);

      return true;
    };
    // Handle the current task and any siblings sharing this session identically.
    const removeOne = async (...args: Parameters<typeof removeAndSync>) => {
      const [, , taskLogger] = args;
      try {
        return await removeAndSync(...args);
      } catch (error) {
        if (error instanceof UnrecoverableError) throw error;
        await taskLogger.checkCancelled();
        if (!(error instanceof RemovalReview)) throw error;
        await taskLogger.updateStatus("MANUAL_REVIEW", { code: error.code, message: error.message });
        await taskLogger.log("WARN", error.message);
        return false;
      }
    };
    if (!await removeOne(memberEmail,memberRecord,logger,(job.data as any).originalMemberStatus)) return;
    if(current.batchId){
      const pending=await prisma.task.findMany({where:{batchId:current.batchId,accountId:account.id,familyGroupId,
        type:"REMOVE_MEMBER",status:"PENDING",attempt:0},orderBy:{createdAt:"asc"},take:5});
      for (const next of pending) {
        const siblingLease=randomUUID(); const claim=await prisma.task.updateMany({where:{id:next.id,status:"PENDING",attempt:0,cancelRequested:false,batch:{paused:false}},
          data:{leaseId:siblingLease,leaseUntil:new Date(Date.now()+900000),workerId:"batch:"+workerId,status:"RUNNING",startedAt:new Date(),attempt:1}});
        if(!claim.count)continue;
        const childLogger=new TaskLogger(prisma,next.id,workerId,siblingLease);
        try {
          const target=JSON.parse(next.payload);
          const record=await prisma.familyMember.findUnique({where:{familyGroupId_email:{familyGroupId,email:target.memberEmail}}});
          if(!record || record.id!==target.memberId || record.status!==target.originalMemberStatus){
            await childLogger.updateStatus("MANUAL_REVIEW",{code:"ROSTER_CHANGED",message:"名单已变化"});
            continue;
          }
          await childLogger.log("INFO","沿用同一母号的登录会话");
          if(!await removeOne(record.email,record,childLogger,target.originalMemberStatus)) break;
        } catch(error) {
          // Never repeat an uncertain remote click automatically.
          await prisma.task.updateMany({where:{id:next.id,status:"RUNNING",leaseId:siblingLease,leaseUntil:{gt:new Date()}},data:{status:"MANUAL_REVIEW",
            operationKey:null,finishedAt:new Date(),lastErrorCode:"REMOVE_UNCONFIRMED",lastErrorMessage:"请先同步名单核实结果"}});
          break;
        }
      }
    }

    // Transfer batch callback: check if all remove tasks are done
    await checkTransferBatchProgress(prisma, taskId, deps.inviteQueue).catch((err) =>
      logger.log("WARN", `Transfer progress check failed: ${err instanceof Error ? err.message : String(err)}`)
    );

    // Fix #3: Sync Order status so frontend shows consistent data.
    // ONLY mark order EXPIRED when removal is due to membership expiry
    // (triggered by expire-scan cron). Swap-related removals and manual
    // operations should NOT change the order status.
    const removalReason = (job.data as any).reason || "";
    const isExpiryRemoval = removalReason === "EXPIRED" || removalReason === "MEMBER_EXPIRED" || removalReason === "SCHEDULER_EXPIRED";
    if (isExpiryRemoval) {
      try {
        const relatedOrder = await prisma.order.findFirst({
          where: {
            userEmail: memberEmail,
            familyGroupId,
            status: { notIn: ["FAILED", "CREATED", "EXPIRED"] },
          },
          select: { id: true, orderType: true },
        });
        if (relatedOrder) {
          await prisma.order.update({
            where: { id: relatedOrder.id },
            data: { status: "EXPIRED", resultMessage: `Member ${memberEmail} removed from family group (expired)` },
          });
          await logger.log("INFO", `Updated Order ${relatedOrder.id} status to EXPIRED (reason=${removalReason})`);
        }
      } catch (orderErr) {
        // Non-fatal: member removal itself succeeded
        await logger.log("WARN", `Failed to sync Order status after removal: ${orderErr instanceof Error ? orderErr.message : String(orderErr)}`);
      }
    } else {
      await logger.log("INFO", `Skipped order status sync (removal reason=${removalReason || "manual"}, not expiry)`);
    }
  } catch (error) {
    // Don't overwrite MANUAL_REVIEW status and don't rollback member status
    if (error instanceof UnrecoverableError) throw error;

    const errMsg = error instanceof Error ? error.message : String(error);

    await logger.updateStatus("FAILED_RETRYABLE", {
      code: profileId ? "REMOVE_ERROR" : "PROFILE_ACQUIRE_FAILED",
      message: errMsg,
    });

    await logger.log("ERROR", `移除失败（将重试）: ${errMsg}`);

    // Transfer batch callback on terminal failure:
    // Mark task FAILED_FINAL first so the callback sees a terminal status
    // and can correctly advance the batch phase.
    // Only applies to transfer tasks (has transferBatchId) to avoid changing
    // behavior of normal remove tasks.
    if (job.attemptsMade >= (job.opts?.attempts ?? 3) - 1) {
      const transferTask = await prisma.task.findUnique({
        where: { id: taskId },
        select: { transferBatchId: true },
      }).catch(() => null);

      if (transferTask?.transferBatchId) {
        await prisma.task.update({
          where: { id: taskId },
          data: { status: "FAILED_FINAL", operationKey:null },
        }).catch(() => {});
        await checkTransferBatchProgress(prisma, taskId, deps.inviteQueue).catch(() => {});
      }
    }

    throw error;
  } finally {
    stopHeartbeat?.();
    await browser.disconnect().catch(() => {});
    if (profileId) {
      await pool.closeOwned(profileId,workerId,adspower).catch(() => {});
      await pool.release(profileId, workerId).catch(() => {});
    }
    await pool.releaseAccount(lockedAccountId, workerId).catch(() => {});
  }
}

/**
 * Remove a family member on the Google Family page.
 *
 * Strategy (tried in order):
 *   S0: Direct GAIA URL navigation (uses googleMemberId from DB)
 *   S1: Find email text directly on list page (pending invites)
 *   S2: Find member by displayName (accepted members show display name)
 *   S3: Iterate all member hrefs from DOM and check detail page body
 *
 * Handles password re-authentication and TOTP 2FA if triggered by Google.
 */
export async function removeMemberOnPage(
  page: import("playwright").Page,
  email: string,
  logger: TaskLogger,
  credentials?: RemovalCredentials,
  otherMemberGaiaIds?: Set<string>,
  expected?: string
): Promise<"REMOVED" | "ALREADY_REMOVED"> {
  await page.waitForLoadState("domcontentloaded", { timeout: 60000 });

  const googleMemberId = credentials?.googleMemberId;
  const displayName = credentials?.displayName;

  if (googleMemberId) {
    // S0: Direct GAIA navigation
    // Google uses /g/<id> for accepted members and /i/<id> for pending invites.
    // We cannot determine path from ID sign alone (pending IDs can be positive or negative).
    // Try /g/ first (most common), then /i/ if no action button found.
    const pathsToTry = ["g", "i"] as const;
    let hasAction = 0;

    for (const pathSegment of pathsToTry) {
      const directUrl = `https://myaccount.google.com/family/member/${pathSegment}/${googleMemberId}?hl=en`;
      await logger.log("INFO", `S0: Trying /${pathSegment}/${googleMemberId}`);
      await page.goto(directUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForLoadState("domcontentloaded", { timeout: 60000 });

      checkRemovalPage(page.url());
      hasAction = await page.locator(
        'button:has-text("移除"), button:has-text("取消邀請"), button:has-text("取消"), button:has-text("Cancel"), button:has-text("Remove"), ' +
        'button:has-text("구성원 삭제"), button:has-text("초대 취소"), ' +
        'button:has-text("メンバーを削除"), button:has-text("削除"), ' +
        'button:has-text("Xóa thành viên"), button:has-text("Xóa")'
      ).count();

      if (hasAction > 0) {
        await logger.log("INFO", `S0: Found action button on /${pathSegment}/ path`);
        break;
      }
      await logger.log("INFO", `S0: No action button on /${pathSegment}/ path, trying next`);
    }

    if (hasAction > 0) {
      // Identity verification using leaf-node extraction (body.textContent contains ALL members' emails)
      const leafEmails = await page.evaluate(() => {
        const leafEls = Array.from(document.querySelectorAll("*"))
          .filter((el) => el.children.length === 0);
        return leafEls
          .map((el) => el.textContent?.trim() ?? "")
          .filter((t) => /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/.test(t));
      });
      await logger.log("INFO", `S0: Leaf emails on detail page: [${leafEmails.join(", ")}]`);
      const emailMatch = leafEmails.some((e) => e.toLowerCase() === email.toLowerCase()) ||
        await memberDetailAddress(page) === email.toLowerCase();

      if (emailMatch) {
        await logger.log("INFO", `S0 verified: leaf email matches ${email}`);
      } else {
        await logger.log("WARN",
          `S0 identity mismatch: gaiaId=${googleMemberId} page does not contain email="${email}" or displayName="${displayName ?? 'N/A'}". Falling back.`
        );
        // Clear SPA state: navigate to blank page first to prevent stale DOM content
        await page.goto("about:blank", { waitUntil: "domcontentloaded" }).catch(() => {});
        await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
        const found = await fallbackFindMember(page, email, displayName, logger, googleMemberId, otherMemberGaiaIds);
        if (!found) return "ALREADY_REMOVED";
      }
    } else {
      await logger.log("WARN", `S0: No action button found, falling back to list page matching`);
      // Clear SPA state before fallback
      await page.goto("about:blank", { waitUntil: "domcontentloaded" }).catch(() => {});
      await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
      const found = await fallbackFindMember(page, email, displayName, logger, googleMemberId, otherMemberGaiaIds);
      if (!found) return "ALREADY_REMOVED";
    }
  } else {
    await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    const found = await fallbackFindMember(page, email, displayName, logger, undefined, otherMemberGaiaIds);
    if (!found) return "ALREADY_REMOVED";
  }

  await logger.log("INFO", `On detail page for member ${email}`);

  // Safety net: detect if we accidentally landed on the family manager's page.
  // The manager page shows "Delete Family Group" instead of "Remove member".
  // This means the stored googleMemberId is WRONG — it belongs to the manager, not the target member.
  const deleteGroupBtn = page.locator(
    'button:has-text("Delete Family Group"), button:has-text("删除家庭群组"), button:has-text("刪除家庭群組"), ' +
    'button:has-text("가족 그룹 삭제"), button:has-text("ファミリーグループを削除"), button:has-text("Xóa nhóm gia đình")'
  );
  if ((await deleteGroupBtn.count()) > 0) {
    await logger.log("WARN",
      `Landed on manager page (Delete Family Group detected). ` +
      `Member ${email} has a WRONG googleMemberId=${googleMemberId ?? "?"} that points to the manager account. ` +
      `Clearing bad GAIA ID and retrying with list-page matching only.`
    );
    // Go back to list page and retry WITHOUT the bad GAIA ID
    await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    // Pass undefined for googleMemberId so S3-fast won't re-match the bad ID
    const found = await fallbackFindMember(page, email, displayName, logger, undefined, otherMemberGaiaIds);
    if (!found) {
      await logger.log("WARN", `Member ${email} not found after clearing bad GAIA ID — may be already removed`);
      return "ALREADY_REMOVED";
    }
    await logger.log("INFO", `After manager-page fallback, now on: ${page.url()}`);
  }

  checkRemovalPage(page.url());

  // Wait for Angular to render the action button (lazy-loaded)
  const actionButton = page.locator([
    'button:has-text("移除")',
    'button:has-text("取消邀請")',
    'button:has-text("取消邀请")',
    'button:has-text("撤銷")',
    'button:has-text("撤销")',
    'button:has-text("Remove member")',
    'button:has-text("Cancel invitation")',
    'button:has-text("Revoke")',
    'button:has-text("Remove")',
    // Korean
    'button:has-text("구성원 삭제")',
    'button:has-text("초대 취소")',
    'button:has-text("취소")',
    // Japanese
    'button:has-text("メンバーを削除")',
    'button:has-text("削除")',
    'button:has-text("招待をキャンセル")',
    'button:has-text("キャンセル")',
    // Vietnamese
    'button:has-text("Xóa thành viên")',
    'button:has-text("Xóa")',
    'button:has-text("Hủy lời mời")',
    'button:has-text("Thu hồi")',
  ].join(", "));

  try {
    await actionButton.first().waitFor({ state: "visible", timeout: 15_000 });
  } catch {
    // Try S0 fallback if direct nav failed to show button, or continue to throw
    if (googleMemberId) {
      await logger.log("WARN", `S0 page has no action button, falling back to list-page matching`);
      await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
      await fallbackFindMember(page, email, displayName, logger, googleMemberId, otherMemberGaiaIds);
      // Re-wait after fallback
      try { await actionButton.first().waitFor({ state: "visible", timeout: 10_000 }); } catch { /* fall through */ }
    }
  }

  if ((await actionButton.count()) === 0) {
    const allButtons = await page.evaluate(() =>
      Array.from(document.querySelectorAll("button")).map((b) => ({
        text: b.textContent?.trim(),
        visible: b.offsetParent !== null,
      }))
    );
    await logger.log("WARN", `No action button found. Buttons: ${JSON.stringify(allButtons)}`);
    throw new Error(`Cannot find remove/cancel button for member ${email}`);
  }

  // Each lookup strategy only locates a candidate. Require fresh, unambiguous
  // evidence on the actual action page, even for a previously stored GAIA id.
  const detail=new URL(page.url());
  const visible=page.locator('main:visible,[role="main"]:visible');
  const ids=await visible.count()===1 ? new Set((await visible.innerText()).toLowerCase().match(/[\w.+-]+@[\w.-]+/g)??[]) : new Set<string>();
  const structured = await memberDetailAddress(page);
  if (structured) ids.add(structured);
  if(detail.origin!=="https://myaccount.google.com" || !detail.pathname.includes("/family/member/") ||
    ids.size!==1 || !ids.has(email.trim().toLowerCase()) || await actionButton.count()!==1){
    throw new UnrecoverableError("无法在成员详情页唯一确认目标邮箱和操作，已停止移除");
  }
  if (expected) {
    const label = (await actionButton.first().innerText()).trim();
    const cancel = /cancel|revoke|取消|撤销|撤銷|취소|キャンセル|Hủy|Thu hồi/i.test(label);
    const remove = /remove|移除|删除|刪除|삭제|削除|Xóa/i.test(label);
    if (expected==="PENDING" ? !cancel : !remove || cancel) {
      throw new UnrecoverableError("Google 页面操作与预览不一致，已停止移除");
    }
  }
  await logger.checkCancelled();
  // Once the click starts, a timeout cannot prove that Google did nothing.
  try {
    await actionButton.first().click();
    checkRemovalPage(page.url());
    return await confirmRemoval(page, email, logger, detail.pathname, credentials);
  } catch (error) {
    if (error instanceof UnrecoverableError || error instanceof RemovalReview) throw error;
    checkRemovalPage(page.url());
    throw new RemovalReview("REMOVE_UNCONFIRMED", "移除操作已发起，结果未确认，请先同步家庭组名单");
  }
}

async function confirmRemoval(
  page: import("playwright").Page,
  email: string,
  logger: TaskLogger,
  memberPath: string,
  credentials?: RemovalCredentials,
): Promise<"REMOVED"> {
  await logger.log("INFO", `Clicked remove/cancel for ${email}`);

  await page.waitForTimeout(3000);
  await page.waitForLoadState("domcontentloaded", { timeout: 60000 });

  // ── Unified confirmation + re-auth loop ──
  // Google's removal flow can vary:
  //   Flow A: Click Remove → confirmation dialog (with "Remove" button) → re-auth → done
  //   Flow B: Click Remove → re-auth → back to member page → click remove again → confirm → done
  //   Flow C: Click Remove (pending invite) → done immediately
  // This loop handles all flows by checking the page state at each step.

  const CONFIRM_SELECTORS = [
    'button:has-text("Remove")', 'button:has-text("移除")',
    'button:has-text("Remove member")',
    'button:has-text("Cancel invitation")', 'button:has-text("取消邀請")', 'button:has-text("取消邀请")',
    'button:has-text("Revoke")', 'button:has-text("撤銷")', 'button:has-text("撤销")',
    'button:has-text("是")', 'button:has-text("Yes")',
    'button:has-text("確認")', 'button:has-text("确认")', 'button:has-text("Confirm")',
    'a:has-text("Remove")', 'a:has-text("移除")',
    'a:has-text("是")', 'a:has-text("Yes")',
    'a:has-text("確認")', 'a:has-text("Confirm")',
    'div[role="button"]:has-text("Remove")', 'div[role="button"]:has-text("移除")',
    // Korean
    'button:has-text("구성원 삭제")', 'button:has-text("삭제")',
    'button:has-text("초대 취소")',
    'button:has-text("예")', 'button:has-text("확인")',
    'a:has-text("삭제")', 'a:has-text("예")', 'a:has-text("확인")',
    // Japanese
    'button:has-text("削除")', 'button:has-text("メンバーを削除")',
    'button:has-text("招待をキャンセル")',
    'button:has-text("はい")', 'button:has-text("確認")',
    'a:has-text("削除")', 'a:has-text("はい")',
    // Vietnamese
    'button:has-text("Xóa")', 'button:has-text("Xóa thành viên")',
    'button:has-text("Hủy lời mời")',
    'button:has-text("Có")', 'button:has-text("Xác nhận")',
    'a:has-text("Xóa")', 'a:has-text("Có")', 'a:has-text("Xác nhận")',
  ].join(", ");

  // Slow redirects must not consume the confirmation budget or replay submissions.
  const deadline = Date.now() + 180_000;
  const path = () => new URL(page.url()).pathname;
  const waitForTransition = async (from: string, seconds: number) => {
    for (let i = 0; i < seconds && Date.now() < deadline; i++) {
      await logger.checkCancelled();
      checkRemovalPage(page.url());
      if (path() !== from) return true;
      await page.waitForTimeout(1000);
    }
    return path() !== from;
  };
  let passwordSent = false;
  let totpSent = false;
  let memberConfirmed = false;
  let returnedFromAuth = false;
  for (let step = 0; Date.now() < deadline && step < 60; step++) {
    await logger.checkCancelled();
    const stepUrl = new URL(page.url()).origin + path();
    checkRemovalPage(stepUrl);
    await logger.log("DEBUG", `[remove] Step ${step + 1}, URL: ${stepUrl}`);

    // ── Check if we've navigated away → removal complete ──
    if (
      stepUrl.includes("family/details") ||
      stepUrl.includes("families.google.com/families")
    ) {
      await logger.log("INFO", `[remove] Reached family list page — removal likely complete`);
      break;
    }

    // ── Handle re-auth: accounts.google.com ──
    const isReAuth =
      stepUrl.includes("accounts.google.com") ||
      stepUrl.includes("challenge/pwd") ||
      stepUrl.includes("challenge/totp") ||
      stepUrl.includes("challenge/az") ||
      stepUrl.includes("challenge/sk") ||
      stepUrl.includes("challenge/selection") ||
      stepUrl.includes("signin/challenge");

    if (isReAuth) {
      returnedFromAuth = true;
      await logger.log("INFO", `[remove] Re-auth at step ${step + 1}: ${stepUrl}`);

      // Challenge selection → pick TOTP (check FIRST, before any input detection)
      if (stepUrl.includes("challenge/selection") && credentials?.totpSecret) {
        const totpOption = page.locator(
          'div[data-challengetype="6"], li[data-challengetype="6"], button[data-challengetype="6"]'
        );
        if ((await totpOption.count()) > 0) {
          await totpOption.first().click();
          await logger.log("INFO", "[remove] Selected TOTP from challenge selection");
          await page.waitForTimeout(3000);
          continue;
        }
      }

      // TOTP challenge (check by URL before password)
      if (stepUrl.includes("challenge/totp") || stepUrl.includes("challenge/az")) {
        if (!credentials?.totpSecret) {
          throw new Error(`Google requires TOTP to remove member ${email}, but no totpSecret configured`);
        }

        const challenge = new URL(stepUrl).pathname;
        if (totpSent) throw new RemovalReview("REMOVE_UNCONFIRMED", "Google 再次要求动态验证，请人工核对");
        let totpInput = page.locator(
          'input[type="tel"], input[name="totpPin"], input[id="totpPin"], input[autocomplete="one-time-code"]'
        );
        try {
          await totpInput.first().waitFor({ state: "visible", timeout: 10_000 });
        } catch {
          // Try clicking Authenticator option first
          const authOption = page.locator(
            'div:has-text("Google Authenticator"), div:has-text("驗證器"), div:has-text("验证器"), div:has-text("Authenticator")'
          );
          if ((await authOption.count()) > 0) {
            await authOption.first().click();
            await page.waitForTimeout(3000);
          }
          totpInput = page.locator(
            'input[type="tel"], input[name="totpPin"], input[id="totpPin"], input[autocomplete="one-time-code"]'
          );
        }
        if (path() !== challenge) continue;
        if (currentTotpWindow() <= lastUsedTotpWindow() || totpSecondsRemaining() < 8) {
          if (await waitForTransition(challenge, totpSecondsRemaining() + 1)) continue;
        }
        await logger.checkCancelled();
        if (path() !== challenge) continue;
        if (!await totpInput.first().isVisible()) {
          throw new RemovalReview("REMOVE_UNCONFIRMED", "动态验证输入框不可用，请核对验证页面");
        }
        await totpInput.first().fill(generateTOTP(credentials.totpSecret));
        await totpInput.first().press("Enter");
        markTotpUsed();
        totpSent = true;
        await logger.log("INFO", "[remove] TOTP submitted, waiting for redirect");
        if (!await waitForTransition(challenge, 55)) {
          throw new RemovalReview("REMOVE_UNCONFIRMED", "动态验证后未跳转，已停止重复提交，请核对验证页面");
        }
        continue;
      }

      // Password page — detect by URL (challenge/pwd) OR by presence of password input
      // IMPORTANT: Check password BEFORE email/identifier, because password pages also
      // have a pre-filled email field at the top that would falsely match identifier check.
      const pwdInput = page.locator('input[type="password"]');
      const hasPwdInput = (await pwdInput.count()) > 0;
      if (stepUrl.includes("challenge/pwd") || hasPwdInput) {
        if (!credentials?.password) {
          throw new Error(`Google requires password to remove member ${email}, but no password configured`);
        }
        if (hasPwdInput) {
          try {
            await pwdInput.first().waitFor({ state: "visible", timeout: 10_000 });
          } catch {
            await logger.log("WARN", "[remove] Password field not visible, trying anyway");
          }
          const visiblePwd = page.locator('input[type="password"]:visible');
          if ((await visiblePwd.count()) > 0) {
            if (passwordSent) throw new RemovalReview("REMOVE_UNCONFIRMED", "Google 再次要求密码，请人工核对");
            passwordSent = true;
            await visiblePwd.first().fill(credentials.password);
            await visiblePwd.first().press("Enter");
            await logger.log("INFO", "[remove] Password submitted for re-auth");
            if (!await waitForTransition(new URL(stepUrl).pathname, 45)) {
              throw new RemovalReview("REMOVE_UNCONFIRMED", "密码提交后未跳转，请核对验证页面");
            }
          } else {
            await logger.log("WARN", "[remove] Password input exists but not visible after wait");
          }
        } else {
          // URL says challenge/pwd but no password input yet — wait for render
          await logger.log("INFO", "[remove] On challenge/pwd but no input yet, waiting...");
          await page.waitForTimeout(3000);
        }
        continue;
      }

      // Identifier/email page — LAST resort (only when no password/TOTP input present)
      const identifierInput = page.locator('input[type="email"]');
      if ((await identifierInput.count()) > 0) {
        await identifierInput.first().press("Enter");
        await logger.log("INFO", "[remove] Pressed Enter on identifier page");
        await page.waitForTimeout(3000);
        await page.waitForLoadState("domcontentloaded", { timeout: 30000 });
        continue;
      }

      // Challenge selection page — pick Google Authenticator (TOTP) or Password
      if (stepUrl.includes("challenge/selection")) {
        const totpOption = page.locator(
          'div[data-challengetype="6"], li:has-text("Google Authenticator"), div[role="link"]:has-text("Authenticator"), li:has-text("身份验证器")'
        ).first();
        const pwdOption = page.locator(
          'div[data-challengetype="1"], li:has-text("Enter your password"), div[role="link"]:has-text("Enter your password")'
        ).first();
        if (credentials?.totpSecret && await totpOption.waitFor({ state: "visible", timeout: 3000 }).then(() => true).catch(() => false)) {
          await logger.log("INFO", "[remove] Re-auth challenge/selection — selecting TOTP (Authenticator)");
          await totpOption.click().catch(() => {});
          await page.waitForURL((url) => !url.toString().includes("challenge/selection"), { timeout: 8000 }).catch(() => {});
          await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
          continue;
        }
        if (credentials?.password && await pwdOption.waitFor({ state: "visible", timeout: 2000 }).then(() => true).catch(() => false)) {
          await logger.log("INFO", "[remove] Re-auth challenge/selection — selecting Password");
          await pwdOption.click().catch(() => {});
          await page.waitForURL((url) => !url.toString().includes("challenge/selection"), { timeout: 8000 }).catch(() => {});
          await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
          continue;
        }
      }

      // Device prompt / security key / SMS during re-auth — click "Try another way" to switch to TOTP/password
      if (
        (credentials?.totpSecret || credentials?.password) &&
        (stepUrl.includes("challenge/dp") || stepUrl.includes("challenge/sk") || stepUrl.includes("challenge/ipp"))
      ) {
        const tryAnotherWayBtn = page.locator(
          'button:has-text("Try another way"), button:has-text("尝试其他方式"), button:has-text("嘗試其他方式"), ' +
          'button:has-text("More ways to verify"), a:has-text("Try another way"), [role="button"]:has-text("Try another way"), ' +
          'span:has-text("Try another way")'
        ).first();
        if (await tryAnotherWayBtn.waitFor({ state: "visible", timeout: 3000 }).then(() => true).catch(() => false)) {
          await logger.log("INFO", `[remove] Re-auth on ${stepUrl.split("?")[0]} — clicking "Try another way"`);
          await tryAnotherWayBtn.click().catch(() => {});
          await page.waitForURL((url) => url.toString() !== stepUrl, { timeout: 8000 }).catch(() => {});
          await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
          continue;
        }
      }

      // Unrecognized auth page
      await logger.log("WARN", `[remove] Unrecognized auth page, waiting... URL: ${stepUrl}`);
      await page.waitForTimeout(3000);
      continue;
    }

    // ── Handle /family/remove/ confirmation page ──
    if (stepUrl.includes("family/remove/")) {
      const removeFinalBtn = page.locator(
        'button:has-text("Remove"), button:has-text("移除"), button:has-text("Confirm"), button:has-text("確認"), ' +
        'button:has-text("삭제"), button:has-text("확인"), ' +
        'button:has-text("削除"), ' +
        'button:has-text("Xóa"), button:has-text("Xác nhận")'
      );
      if ((await removeFinalBtn.count()) > 0) {
        if (stepUrl !== "https://myaccount.google.com" + memberPath.replace("/family/member/", "/family/remove/") ||
            await removeFinalBtn.count() !== 1) {
          throw new RemovalReview("REMOVE_UNCONFIRMED", "无法唯一确认移除页面和目标成员");
        }
        await logger.checkCancelled();
        await removeFinalBtn.last().click({ timeout: 15_000 });
        checkRemovalPage(page.url());
        await logger.log("INFO", `[remove] Clicked confirm on /family/remove/ page`);

        // Wait for either:
        //   (a) Page navigates away from /family/remove/ (normal success), OR
        //   (b) Confirm button becomes disabled/hidden (Google processed it server-side)
        // Use 30s timeout to handle slow networks.
        const navigationDone = page.waitForURL(
          url => !url.toString().includes('/family/remove/'),
          { timeout: 30_000 }
        ).then(() => "navigated" as const);

        const buttonDisabled = (async (): Promise<"disabled"> => {
          // Poll button state every 1s for up to 30s
          for (let i = 0; i < 30; i++) {
            await page.waitForTimeout(1000);
            const count = await removeFinalBtn.count().catch(() => 0);
            if (count === 0) return "disabled"; // button removed from DOM
            const disabled = await removeFinalBtn.last().isDisabled().catch(() => true);
            if (disabled) return "disabled";
          }
          throw new Error("timeout");
        })();

        try {
          await Promise.race([navigationDone, buttonDisabled]);
          break; // Verify the roster before reporting success.
        } catch {
          checkRemovalPage(page.url());
          throw new RemovalReview("REMOVE_UNCONFIRMED", "等待移除确认超时，请先同步家庭组名单");
        }
      }
    }

    // ── Handle confirmation dialog on member detail page ──
    if (stepUrl.includes("family/member/")) {
      if (stepUrl !== "https://myaccount.google.com" + memberPath) {
        throw new RemovalReview("REMOVE_UNCONFIRMED", "成员详情页已变化，请核对目标");
      }
      // The original action remains visible while Google redirects. Only click
      // a dialog, or the action once if re-auth returned to the same member.
      const confirmBtn = returnedFromAuth ? page.locator(CONFIRM_SELECTORS)
        : page.locator('[role="dialog"]:visible, dialog:visible').locator(CONFIRM_SELECTORS);
      const btnCount = await confirmBtn.count();
      if (btnCount > 0 && !memberConfirmed) {
        memberConfirmed = true;
        // Use last() to prefer dialog's confirm button over the original action button behind it.
        // Use short timeout + catch: clicking may trigger navigation to /family/remove/ which
        // can redirect to TOTP/password re-auth. If that happens, click() will throw because
        // the button element gets detached during navigation. That's fine — the main loop's
        // next iteration will detect the TOTP/password page and handle it.
        await logger.checkCancelled();
        try {
          await confirmBtn.last().click({ timeout: 10_000 });
        } catch (clickErr) {
          // Check if page already navigated (TOTP redirect, /family/remove/, etc.)
          const postClickUrl = page.url();
          checkRemovalPage(postClickUrl);
          if (path() !== memberPath) {
            await logger.log("INFO",
              `[remove] Confirm click threw (likely navigation/redirect), page moved to: ${path()}. Will handle in next loop.`
            );
          } else {
            throw clickErr;
          }
        }
        checkRemovalPage(page.url());
        await logger.log("INFO", `[remove] Clicked confirm/remove at step ${step + 1} (${btnCount} matching buttons)`);
        await page.waitForTimeout(3000);
        await page.waitForLoadState("domcontentloaded", { timeout: 60000 }).catch(() => {});
        continue;
      }
    }


    // Nothing matched — wait and try again
    await logger.log("DEBUG", `[remove] No action matched at step ${step + 1}, waiting...`);
    await page.waitForTimeout(2000);
  }

  checkRemovalPage(page.url());
  // Final wait for any pending navigation
  await page.waitForTimeout(2000);
  await page.waitForLoadState("domcontentloaded", { timeout: 60000 }).catch(() => {});

  await logger.checkCancelled();
  checkRemovalPage(page.url());
  // ── Post-removal verification ──
  // Navigate back to family list and confirm the member is gone.
  await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(1000);
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});

  checkRemovalPage(page.url());
  // Check by email in leaf-node text
  const emailStillPresent = await page.evaluate((targetEmail: string) => {
    const leafEls = Array.from(document.querySelectorAll("*"))
      .filter((el) => el.children.length === 0);
    return leafEls.some((el) => {
      const text = (el.textContent?.trim() ?? "").toLowerCase();
      return text === targetEmail.toLowerCase();
    });
  }, email);

  // Check by GAIA ID in member links
  let gaiaStillPresent = false;
  if (credentials?.googleMemberId) {
    gaiaStillPresent = await page.evaluate((gaiaId: string) => {
      const links = document.querySelectorAll('a[href*="family/member/"]');
      return Array.from(links).some((link) => {
        const href = link.getAttribute("href") ?? "";
        return href.includes(`/g/${gaiaId}`) || href.includes(`/i/${gaiaId}`);
      });
    }, credentials.googleMemberId);
  }

  if (emailStillPresent || gaiaStillPresent) {
    await logger.log("ERROR",
      `Removal verification FAILED: ${email} still on family page ` +
      `(email=${emailStillPresent}, gaia=${gaiaStillPresent})`
    );
    throw new RemovalReview("REMOVE_UNCONFIRMED", "移除后名单仍显示该成员，已停止重试，请手动核对");
  }

  await logger.log("INFO", `Removal verified: ${email} no longer on family page ✓`);
  return "REMOVED";
}

/**
 * Fallback member finder when GAIA ID is not available.
 * Tries S1 (email text) → S2 (displayName) → S3 (iterate all member hrefs).
 */
export async function fallbackFindMember(
  page: import("playwright").Page,
  email: string,
  displayName: string | undefined,
  logger: TaskLogger,
  knownGaiaId?: string,
  otherMemberGaiaIds?: Set<string>
): Promise<boolean> {
  await page.waitForLoadState("domcontentloaded", { timeout: 60000 });

  // S1: email visible directly on list page (pending invites)
  const emailLocator = page.locator(`text="${email}"`);
  if ((await emailLocator.count()) > 0) {
    await logger.log("INFO", `S1: Found email text on list page, clicking`);
    await emailLocator.first().click();
    await page.waitForLoadState("domcontentloaded", { timeout: 60000 });
    return true;
  }

  // S2: displayName match (accepted members show display name)
  if (displayName) {
    await logger.log("INFO", `S2: Trying displayName "${displayName}"`);
    const nameLocator = page.locator(`text="${displayName}"`);
    if ((await nameLocator.count()) > 0) {
      await logger.log("INFO", `S2: Found by displayName, clicking`);
      await nameLocator.first().click();
      await page.waitForLoadState("domcontentloaded", { timeout: 60000 });

      // Fix #4: Verify identity on detail page — displayName collision is possible.
      // Use leaf-node extraction: body.textContent contains ALL members' emails (always matches).
      const s2LeafEmails = await page.evaluate(() => {
        const leafEls = Array.from(document.querySelectorAll("*"))
          .filter((el) => el.children.length === 0);
        return leafEls
          .map((el) => el.textContent?.trim() ?? "")
          .filter((t) => /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/.test(t));
      });
      await logger.log("INFO", `S2: Leaf emails on detail page: [${s2LeafEmails.join(", ")}]`);
      if (s2LeafEmails.some((e) => e.toLowerCase() === email.toLowerCase())) {
        await logger.log("INFO", `S2 verified: leaf email matches target ${email}`);
        return true;
      }
      // Mismatch: displayName was ambiguous, fall through to S3
      await logger.log("WARN", `S2: displayName matched on list but detail page does not contain "${email}" — falling to S3`);
      await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    }
    await logger.log("WARN", `S2: displayName "${displayName}" not found`);
  }

  // S3: iterate all member hrefs
  await logger.log("INFO", `S3: Iterating all member links to find "${email}"`);
  const memberHrefs: string[] = await page.evaluate(() => {
    const links = document.querySelectorAll('a[href*="family/member/"]');
    return Array.from(links).map((a) => (a as HTMLAnchorElement).href).filter(Boolean);
  });
  await logger.log("INFO", `S3: Found ${memberHrefs.length} member links`);

  for (let i = 0; i < memberHrefs.length; i++) {
    try {
      await page.goto(memberHrefs[i], { waitUntil: "domcontentloaded", timeout: 60000 });
      // Wait for Google Angular content to render
      await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(1500);

      // Verify URL actually navigated to a member detail page
      const currentUrl = page.url();
      if (!currentUrl.includes("family/member/")) {
        await logger.log("WARN", `S3: Card #${i} navigation landed on unexpected URL: ${currentUrl}, skipping`);
        continue;
      }

      // Definitive manager detection: "Delete Family Group" button only appears on the manager's own page.
      // Always skip regardless of whether the email appears in body text.
      const deleteGroupBtn = await page.locator(
        'button:has-text("Delete Family Group"), button:has-text("删除家庭群组"), button:has-text("刪除家庭群組"), ' +
        'button:has-text("가족 그룹 삭제"), button:has-text("ファミリーグループを削除"), button:has-text("Xóa nhóm gia đình")'
      ).count();
      if (deleteGroupBtn > 0) {
        await logger.log("DEBUG", `S3: Card #${i} is manager page (Delete Family Group button), skipping`);
        continue;
      }

      const s3LeafEmails = await page.evaluate(() => {
        const leafEls = Array.from(document.querySelectorAll("*"))
          .filter((el) => el.children.length === 0);
        return leafEls
          .map((el) => el.textContent?.trim() ?? "")
          .filter((t) => /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/.test(t));
      });
      let matched = s3LeafEmails.some((e) => e.toLowerCase() === email.toLowerCase());

      if (!matched) {
        const payloadGaia = await page.evaluate((targetEmail) => {
          const rawHtml = document.documentElement.innerHTML;
          const emailRegex = /"([^"]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})"/g;
          let m;
          while ((m = emailRegex.exec(rawHtml)) !== null) {
            if (m[1].toLowerCase() === targetEmail.toLowerCase()) {
              const chunk = rawHtml.substring(Math.max(0, m.index - 1000), m.index);
              const gaiaMatch = Array.from(chunk.matchAll(/"(-?\d{15,25})"/g));
              if (gaiaMatch.length > 0) return gaiaMatch[gaiaMatch.length - 1][1];
            }
          }
          return null;
        }, email);

        const currentGaia = page.url().match(/\/g\/(\d+)/)?.[1] ?? page.url().match(/\/i\/([-\d]+)/)?.[1] ?? page.url().match(/\/member\/([-\d]+)/)?.[1];
        if (payloadGaia && currentGaia && payloadGaia === currentGaia) {
          matched = true;
        }
      }

      // Diagnostic log: always record what emails were found on this detail page
      await logger.log("DEBUG",
        `S3: Card #${i} (href=${memberHrefs[i]}), target=${email}, matched=${matched}. Leaf emails: [${s3LeafEmails.join(", ")}]`
      );

      if (matched) {
        // Cross-validate: make sure this card does NOT belong to another known member
        const cardGaiaId = page.url().match(/\/g\/(\d+)/)?.[1] ?? page.url().match(/\/member\/(\d+)/)?.[1];
        if (cardGaiaId && otherMemberGaiaIds?.has(cardGaiaId)) {
          await logger.log("WARN",
            `S3: SAFETY BLOCK — Card #${i} GAIA ${cardGaiaId} belongs to ANOTHER known member. Skipping.`
          );
          continue;
        }
        await logger.log("INFO", `S3: Matched on detail page for card #${i}`);
        return true;
      }
    } catch (err) {
      await logger.log("WARN", `S3: Card #${i} error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await page.goto(GOOGLE_FAMILY_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
  await logger.log("WARN",
    `Member "${email}" not found on family page after checking ${memberHrefs.length} cards via S1/S2/S3 — may already be removed`
  );
  return false;
}
