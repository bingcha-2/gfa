import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import { JOB_DEFAULTS, TASK_TYPES } from "@gfa/shared";
import type { TaskLogger } from "./task-logger";

// Only detach the original group after positive local evidence of removal.
// A child already assigned elsewhere, or an unresolved roster, must be left alone.
export async function detachRemovedChildren(tx: import("@prisma/client").Prisma.TransactionClient,groupId:string) {
 return tx.$executeRaw`
 UPDATE "AgentAccount" c SET
   "motherGroupId"=NULL, "motherAccountId"=NULL, "familyGroupId"=NULL,
   status=CASE WHEN c.status='IN_GROUP' THEN
     (CASE WHEN NULLIF(c."refreshToken",'') IS NULL THEN 'REGISTERED' ELSE 'PHONE_VERIFIED' END)::"AgentAccountStatus"
     ELSE c.status END, "updatedAt"=CURRENT_TIMESTAMP
 FROM "FamilyGroup" g
 WHERE g.id=${groupId}
   AND coalesce(c."motherGroupId",c."familyGroupId")=g.id
   AND (c."familyGroupId" IS NULL OR c."familyGroupId"=g.id)
   AND (c."motherAccountId" IS NULL OR c."motherAccountId"=g."accountId")
   AND EXISTS(SELECT 1 FROM "FamilyMember" m WHERE m."familyGroupId"=g.id AND lower(m.email)=lower(c."loginEmail") AND m.status='REMOVED')
   AND NOT EXISTS(SELECT 1 FROM "FamilyMember" m WHERE lower(m.email)=lower(c."loginEmail") AND m.status='ACTIVE')
   AND NOT EXISTS(SELECT 1 FROM "FamilyMember" m WHERE m."familyGroupId"=g.id AND m.email LIKE '%@gaia.unknown' AND m.status<>'REMOVED')`;
}

// Only bind a child when the manager's roster confirms a unique active membership.
// A child-side success page by itself does not identify the manager.
export async function alignChildAccounts(db: PrismaClient, groupId: string) {
  return db.$transaction(async tx => {
    const group = await tx.familyGroup.findUniqueOrThrow({
      where: { id: groupId }, select: { accountId: true, account: { select: { loginEmail: true } } },
    });
    await detachRemovedChildren(tx,groupId);
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT c.id FROM "AgentAccount" c JOIN "FamilyMember" m ON lower(m.email) = lower(c."loginEmail")
      WHERE m."familyGroupId" = ${groupId} AND m.status = 'ACTIVE'
        AND lower(c."loginEmail") <> lower(${group.account.loginEmail})
        AND NOT EXISTS (SELECT 1 FROM "FamilyMember" other WHERE other.status = 'ACTIVE'
          AND lower(other.email) = lower(c."loginEmail") AND other."familyGroupId" <> ${groupId})`;
    const ids = rows.map(row => row.id);
    if (ids.length) {
      await tx.agentAccount.updateMany({
        where: { id: { in: ids } },
        data: { familyGroupId: groupId, motherGroupId: groupId, motherAccountId: group.accountId },
      });
      await tx.agentAccount.updateMany({
        where: { id: { in: ids }, status: { in: ["REGISTERED", "PHONE_VERIFIED"] } },
        data: { status: "IN_GROUP" },
      });
    }
    return ids;
  });
}

export async function checkJoinRoster(db: PrismaClient, taskId: string, confirmedIds: string[]) {
  if (!taskId.startsWith("join-sync-")) return;
  const child = await db.agentAccount.findFirst({
    where: { lastTaskId: taskId.slice("join-sync-".length) }, select: { id: true },
  });
  if (!child || !confirmedIds.includes(child.id)) {
    throw new Error("JOIN_NOT_VISIBLE: 母号名单尚未确认该子号，稍后只重试同步");
  }
  await db.task.updateMany({where:{id:taskId.slice("join-sync-".length),status:"INVITE_SENT"},
    data:{status:"SUCCESS",finishedAt:new Date(),operationKey:null}});
}

// A refresh is a separate, retryable read. Never retry an invitation just because this read failed.
export async function scheduleJoinSync(db: PrismaClient, queue: Queue | undefined, logger: TaskLogger) {
  const joinId = logger.getTaskId();
  const taskId = "join-sync-" + joinId;
  try {
    const join = await db.task.findUniqueOrThrow({
      where: { id: joinId }, select: { familyGroupId: true, accountId: true, source: true,batchId:true },
    });
    if (!join.familyGroupId || !join.accountId || join.source !== "console-family") return;
    const payload = { taskId, familyGroupId: join.familyGroupId, accountId: join.accountId, readOnly: true };
    const sync = await db.task.upsert({
      where: { id: taskId }, update: {},
      create: {
        id: taskId, batchId:join.batchId,type: "SYNC_FAMILY_GROUP", source: "after-family-join",
        accountId: join.accountId, familyGroupId: join.familyGroupId, payload: JSON.stringify(payload),
      },
    });
    if (sync.status !== "PENDING") return;
    if (!queue) throw new Error("Missing family sync queue");
    await queue.add(TASK_TYPES.syncFamilyGroup, payload, {
      ...JOB_DEFAULTS, jobId: taskId, delay: 5000, backoff: { type: "exponential", delay: 65000 },
    });
    await logger.log("INFO", "已接受邀请，正在自动同步母号名单和子号状态");
  } catch {
    await db.task.updateMany({
      where: { id: taskId, status: "PENDING" },
      data: { status: "FAILED_RETRYABLE", lastErrorCode: "SYNC_QUEUE_FAILED", lastErrorMessage: "同步未入队，请对齐母号状态" },
    }).catch(() => {});
    await logger.log("WARN", "已接受邀请，自动同步未入队，请对齐母号状态");
  }
}
