import { JOB_DEFAULTS } from "@gfa/shared";
import type { Task, PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
export const compound = (t: Pick<Task, "stage" | "type">) =>
  !!t.stage && ["AGENT_MIGRATE", "AGENT_REPLACE", "ACCEPT_INVITE"].includes(t.type);

export function managedAutomation(
  t: Pick<Task, "stage" | "type" | "source" | "accountId" | "payload">,
): boolean {
  if (compound(t)) return false;
  if (!["ACCEPT_INVITE", "OAUTH_AUTHORIZE"].includes(t.type)) return false;
  try {
    const p = JSON.parse(t.payload || "{}");
    if (p && typeof p === "object") {
      if (typeof p.childAccountId === "string" && p.childAccountId.trim()) return true;
      if (p.accountRole === "mother" && t.accountId) return true;
    }
  } catch {
    /* fall through to source check */
  }
  return ["console-family", "agent-account", "console-account"].includes(t.source ?? "");
}

export async function buildManagedAutomationJob(
  db: PrismaClient,
  t: Pick<Task, "id" | "type" | "source" | "accountId" | "familyGroupId" | "seatEmail" | "payload">,
): Promise<{ jobName: string; data: Record<string, unknown>; lockKey: string | null } | null> {
  let p: Record<string, any> = {};
  try {
    p = JSON.parse(t.payload || "{}") || {};
  } catch {
    return null;
  }
  const isMotherRole =
    p.accountRole === "mother" || (t.type === "OAUTH_AUTHORIZE" && t.source === "console-account" && Boolean(t.accountId));
  if (isMotherRole) {
    if (!t.accountId || typeof (db as any).account?.findUnique !== "function") return null;
    const mother = await db.account.findUnique({ where: { id: t.accountId } });
    if (!mother || !mother.loginPassword?.trim() || mother.archivedAt) return null;
    return {
      jobName: "oauth",
      lockKey: null,
      data: {
        taskId: t.id,
        action: "oauth",
        credentials: {
          email: mother.loginEmail,
          password: mother.loginPassword,
          totpSecret: mother.totpSecret ?? undefined,
          recoveryEmail: mother.recoveryEmail ?? undefined,
        },
        ...(p.disableSmsUnlock === true ? { disableSmsUnlock: true } : {}),
        source: t.source ?? "console-account",
      },
    };
  }

  if (typeof (db as any).agentAccount?.findFirst !== "function") return null;
  const candidateEmail = String(p.email || p.childEmail || p.memberEmail || t.seatEmail || "").trim();
  const child =
    typeof p.childAccountId === "string" && p.childAccountId.trim() && typeof db.agentAccount.findUnique === "function"
      ? await db.agentAccount.findUnique({ where: { id: p.childAccountId.trim() } })
      : candidateEmail
        ? await db.agentAccount.findFirst({
            where: { loginEmail: { equals: candidateEmail, mode: "insensitive" } },
          })
        : null;
  if (!child || !child.loginPassword?.trim() || child.archivedAt || child.banned) return null;

  const jobName = t.type === "OAUTH_AUTHORIZE" ? "oauth" : "accept-invite";
  return {
    jobName,
    lockKey: null,
    data: {
      taskId: t.id,
      action: jobName,
      credentials: {
        email: child.loginEmail,
        password: child.loginPassword,
        totpSecret: child.totpSecret ?? undefined,
        recoveryEmail: child.recoveryEmail ?? undefined,
      },
      ...(jobName === "accept-invite" && t.familyGroupId && t.accountId
        ? {
            familyTarget: {
              accountId: t.accountId,
              familyGroupId: t.familyGroupId,
              childId: child.id,
            },
          }
        : {}),
      ...(p.disableSmsUnlock === true ? { disableSmsUnlock: true } : {}),
      ...(p.skipRtCapture === true ? { skipRtCapture: true } : {}),
      source: t.source ?? undefined,
    },
  };
}

export function jobBody(t: Task) {
  const p = JSON.parse(t.payload);
  const base = { taskId: t.id, accountId: t.accountId, familyGroupId: t.familyGroupId };
  if (compound(t))
    return {
      ...base,
      action:
        t.type === "AGENT_MIGRATE"
          ? "agent-migrate"
          : t.type === "AGENT_REPLACE"
            ? "agent-replace"
            : "family-join",
    };
  return { ...p, ...base, orderId: t.orderId, ...(t.type === "SYNC_FAMILY_GROUP" ? { readOnly: p.readOnly !== false } : {}) };
}
export async function reconcile(db: PrismaClient, getQueue: (t: Task) => Queue | null) {
  const tasks = await db.task.findMany({
    where: {
      OR: [
        { status: "PENDING" },
        { status: "RUNNING" },
        { status: "FAILED_RETRYABLE", retryAt: { not: null, lte: new Date() } },
      ],
      updatedAt: { lt: new Date(Date.now() - 90_000) },
      NOT: {source:{in:["scheduler","expire-scan"]},type:{not:"SYNC_FAMILY_GROUP"}},
      type: {
        in: [
          "SYNC_FAMILY_GROUP",
          "REMOVE_MEMBER",
          "INVITE_MEMBER",
          "REPLACE_MEMBER",
          "AGENT_MIGRATE",
          "AGENT_REPLACE",
          "ACCEPT_INVITE",
          "OAUTH_AUTHORIZE",
        ],
      },
    },
    orderBy: { updatedAt: "asc" },
  });
  const grouped = new Map<Queue, Task[]>();
  for (const t of tasks) {
    if ((t.type === "ACCEPT_INVITE" || t.type === "OAUTH_AUTHORIZE") && !compound(t) && !managedAutomation(t)) continue;
    const q = getQueue(t);
    if (!q) continue;
    if (!grouped.has(q)) grouped.set(q, []);
    grouped.get(q)!.push(t);
  }
  let repaired = 0,
    review = 0;
  for (const [q, rows] of grouped) {
    const jobs = await q.getJobs(["waiting", "prioritized", "active", "delayed", "paused"]);
    const live = new Set(jobs.map((j) => j?.data?.taskId));
    for (const t of rows) {
      if (live.has(t.id)) continue;
      const where = { id: t.id, status: t.status, updatedAt: t.updatedAt };
      if (t.status === "RUNNING" && (t.leaseUntil ? t.leaseUntil.getTime()>Date.now() : t.startedAt && Date.now() - t.startedAt.getTime() < 15 * 60000)) continue;
      if (t.cancelRequested) {
        await db.task.updateMany({
          where,
          data: { status: "CANCELLED", operationKey: null, finishedAt: new Date(), retryAt: null },
        });
        continue;
      }
      const sync = t.type === "SYNC_FAMILY_GROUP";
      const isManagedAuto = managedAutomation(t);
      let p;
      try { p=JSON.parse(t.payload); if(!p||typeof p!=="object")throw Error(); }
      catch {review+=(await db.task.updateMany({where,data:{status:"MANUAL_REVIEW",finishedAt:new Date(),retryAt:null,lastErrorCode:"BAD_PAYLOAD",lastErrorMessage:"任务参数损坏，请核对后重新发起"}})).count;continue;}
      const known =
        compound(t) ||
        isManagedAuto ||
        (t.type === "REPLACE_MEMBER" && t.stage && p.memberId) ||
        sync ||
        (t.type === "REMOVE_MEMBER" && p.memberEmail && p.memberId) ||
        (t.type === "INVITE_MEMBER" && t.seatEmail && p.userEmail);
      if (!known || ((!sync || p.readOnly === false) && t.status !== "PENDING")) {
        review += (
          await db.task.updateMany({
            where,
            data: {
              status: "MANUAL_REVIEW",
              lastErrorCode: "QUEUE_UNCONFIRMED",
              lastErrorMessage: "队列记录缺失，请核实远端执行结果",
              finishedAt: new Date(),
              retryAt: null,
            },
          })
        ).count;
        continue;
      }
      let managedJob: Awaited<ReturnType<typeof buildManagedAutomationJob>> = null;
      if (isManagedAuto) {
        managedJob = await buildManagedAutomationJob(db, t);
        if (!managedJob) {
          await db.task.updateMany({
            where,
            data: {
              status: "FAILED_FINAL",
              operationKey: null,
              retryAt: null,
              finishedAt: new Date(),
              lastErrorCode: "ACCOUNT_UNAVAILABLE",
              lastErrorMessage: "目标账号已归档、停用或缺少登录凭据，已释放待投递任务",
            },
          });
          continue;
        }
      }
      const claim = await db.task.updateMany({
        where,
        data: { status: "PENDING", retryAt: null, updatedAt: new Date(), lastErrorCode: "REDELIVERY" },
      });
      if (!claim.count) continue;
      if (managedJob) {
        await q.add(managedJob.jobName, managedJob.data, {
          ...JOB_DEFAULTS,
          jobId: "recover-" + t.id + "-" + t.updatedAt.getTime(),
        });
      } else {
        await q.add(t.type, jobBody(t), {
          ...JOB_DEFAULTS,
          attempts: t.stage ? 1 : JOB_DEFAULTS.attempts,
          jobId: "recover-" + t.id + "-" + t.updatedAt.getTime(),
        });
      }
      repaired++;
    }
  }
  return { repaired, review };
}
