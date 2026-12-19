import { randomUUID } from "node:crypto";
import { execution, leaseWhere } from "./lease";
import { DelayedError, Job, UnrecoverableError } from "bullmq";
import type Redis from "ioredis";
import type { PrismaClient } from "@prisma/client";
import { safeTaskText } from "@gfa/shared";
import { type ProxySessionContext, runWithProxySession } from "./egress";
import { rotateWorkerAccountProxySession } from "./proxy-session";

// One admission limit across all queues in this process. Redis still owns the
// cross-process account/profile mutexes. Delay excess jobs without spending a retry.
export function dispatcher(
  db: PrismaClient,
  capacity: number | (()=>number),
  workerId: string,
  held?: () => Promise<boolean>,
  ttl = 60000,
  redis?: Pick<Redis, "del">,
) {
  let active = 0;
  const accounts = new Set<string>();
  return async function dispatch(job: Job, run: () => Promise<unknown>) {
    const account = (job.data.accountId ||
      job.data.credentials?.email ||
      job.data.childEmail) as string | undefined;
    const id = job.data.taskId as string | undefined;
    const task = id
      ? await db.task.findUnique({
          where: { id },
          select: {
            status: true,type:true,
            cancelRequested: true,
            batch: { select: { paused: true } },
            attempt: true,
            workerId: true,
            startedAt: true,
            leaseId: true,
            leaseUntil: true,
          },
        })
      : null;
    if (
      id &&
      (!task ||
        !["PENDING", "RUNNING", "FAILED_RETRYABLE"].includes(task.status))
    )
      return;
    const expiry =
      task?.leaseUntil?.getTime() ??
      (task?.workerId?.startsWith("batch:") && task.startedAt
        ? task.startedAt.getTime() + 900000
        : 0);
    if (task?.status === "RUNNING" && expiry > Date.now()) {
      await job.moveToDelayed(
        Date.now() + Math.min(5000, expiry - Date.now() + 200),
        job.token,
      );
      throw new DelayedError();
    }
    if (task?.status === "RUNNING" && task.type!=="SYNC_FAMILY_GROUP") {
      await db.task.updateMany({
        where: {
          id,
          status: "RUNNING",
          attempt: task.attempt,
          leaseId: task.leaseId,
          leaseUntil: task.leaseUntil,
        },
        data: {
          status: "MANUAL_REVIEW",
          operationKey: null,
          retryAt: null,
          lastErrorCode: "STALLED",
          lastErrorMessage: "上次执行意外中断，请核对 Google 状态",
          finishedAt: new Date(),
        },
      });
      return;
    }
    if (task?.cancelRequested) {
      await db.task.updateMany({
        where: { id,status:task.status,attempt:task.attempt,cancelRequested: true },
        data: {
          status: "CANCELLED",
          operationKey: null,
          retryAt: null,
          finishedAt: new Date(),
        },
      });
      return;
    }

    if (
      held &&
      (job.data.accountId || job.data.familyGroupId) &&
      (await held())
    ) {
      await job.moveToDelayed(Date.now() + 30000, job.token);
      throw new DelayedError();
    }
    if (
      task?.batch?.paused ||
      active >= (typeof capacity==="function"?capacity():capacity) ||
      (account && accounts.has(account))
    ) {
      await job.moveToDelayed(
        Date.now() + (task?.batch?.paused ? 5000 : 1800),
        job.token,
      );
      throw new DelayedError();
    }
    if (account) accounts.add(account);
    active++;
    const leaseId = randomUUID();
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      if (id && task) {
        const claim = await db.task.updateMany({
          where: {
            id,
            attempt: task.attempt,
            status: task.status,
            leaseUntil: task.leaseUntil,
            cancelRequested: false,
            OR: [{ batchId: null }, { batch: { paused: false } }],
          },
          data: {
            status: "RUNNING",
            attempt: { increment: 1 },
            leaseId,
            leaseUntil: new Date(Date.now() + ttl),
            workerId,
            startedAt: new Date(),
            finishedAt: null,
            retryAt: null,
            maxRetryCount: Math.max(0, (job.opts.attempts ?? 1) - 1),
            retryCount: job.attemptsMade,
          },
        });
        if (!claim.count) {
          await job.moveToDelayed(Date.now() + 2500, job.token);
          throw new DelayedError();
        }
        heartbeat = setInterval(() => {
          void db.task
            .updateMany({
              where: { id, status: "RUNNING", ...leaseWhere(id, leaseId) },
              data: { leaseUntil: new Date(Date.now() + ttl) },
            })
            .catch(() => {});
        }, ttl / 4);
        heartbeat.unref();
      }
      const proxyEmail = (job.data.credentials?.email || job.data.childEmail) as string | undefined;
      const proxyCtx: ProxySessionContext = {
        email: proxyEmail,
        rotateOnAcquire: job.attemptsMade > 0,
      };
      const runWithSession = () => runWithProxySession(proxyCtx, run);
      let result: unknown;
      try {
        result = await (id ? execution.run({ id, leaseId }, runWithSession) : runWithSession());
      } catch (err) {
        if (!(err instanceof DelayedError)) {
          await rotateWorkerAccountProxySession(redis, proxyCtx.email);
        }
        throw err;
      }
      if (id) {
        await db.task.updateMany({
          where: {
            id,
            status: "RUNNING",
            ...leaseWhere(id, leaseId),
            cancelRequested: true,
          },
          data: {
            status: "CANCELLED",
            operationKey: null,
            retryAt: null,
            finishedAt: new Date(),
          },
        });
        const finalTask = await db.task.findUnique({
          where: { id },
          select: { status: true },
        }).catch(() => null);
        if (finalTask && finalTask.status !== "SUCCESS") {
          await rotateWorkerAccountProxySession(redis, proxyCtx.email);
        }
      }
      return result;
    } catch (err) {
      if (id && !(err instanceof DelayedError)) {
        const retry =
          !(err instanceof UnrecoverableError) &&
          job.attemptsMade + 1 < (job.opts.attempts ?? 1);
        const policy = job.opts.backoff;
        const delay =
          typeof policy === "number"
            ? policy
            : (policy?.delay ?? 0) *
              (policy?.type === "exponential" ? 2 ** job.attemptsMade : 1);
        await db.task.updateMany({
          where: {
            id,
            OR: [
              { status: "RUNNING", ...leaseWhere(id, leaseId) },
              { status: "FAILED_RETRYABLE", workerId },
            ],
            attempt: (task?.attempt ?? 0) + 1,
          },
          data: retry
            ? {
                status: "FAILED_RETRYABLE",
                retryAt: new Date(Date.now() + delay),
                finishedAt: null,
              }
            : {
                status: "FAILED_FINAL",
                operationKey: null,
                retryAt: null,
                finishedAt: new Date(),
                lastErrorMessage: safeTaskText(String(err)),
              },
        });
      }
      throw err;
    } finally {
      clearInterval(heartbeat);
      active--;
      if (account) accounts.delete(account);
    }
  };
}
