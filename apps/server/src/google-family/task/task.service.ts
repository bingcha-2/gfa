import { familyProxyUrl } from "@gfa/shared";
import { reconcile, compound, managedAutomation, buildManagedAutomationJob, jobBody } from "./runtime";
import { Prisma } from "@prisma/client";
import { proxyAwareFetch, getGlobalProxyUrl } from "../../leasing/lease-core/egress";
import { createHash } from "node:crypto";
import { rosterSummary } from "../family-group/roster";
import { childHealth } from "../automation/child-health";
import { removalKey, safeTaskText } from "@gfa/shared";
import { Injectable, NotFoundException, BadRequestException } from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { Queue } from "bullmq";

import { PrismaService } from "../../shared/prisma/prisma.service";
import { QUEUE_NAMES, TASK_TYPES, JOB_DEFAULTS } from "@gfa/shared";

@Injectable()
export class TaskService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(QUEUE_NAMES.invite) private readonly inviteQueue: Queue,
    @InjectQueue(QUEUE_NAMES.remove) private readonly removeQueue: Queue,
    @InjectQueue(QUEUE_NAMES.replace) private readonly replaceQueue: Queue,
    @InjectQueue(QUEUE_NAMES.sync) private readonly syncQueue: Queue,
    @InjectQueue(QUEUE_NAMES.health) private readonly healthQueue: Queue,
    @InjectQueue(QUEUE_NAMES.automation) private readonly automationQueue?: Queue,
  ) {}

  private getQueue(taskType: string): Queue | null {
    switch (taskType) {
      case TASK_TYPES.inviteMember:
        return this.inviteQueue;
      case TASK_TYPES.removeMember:
        return this.removeQueue;
      case TASK_TYPES.replaceMember:
        return this.replaceQueue;
      case TASK_TYPES.syncFamilyGroup:
        return this.syncQueue;
      case TASK_TYPES.healthCheckAccount:
        return this.healthQueue;
      default:
        return null;
    }
  }

  private timers: NodeJS.Timeout[] = [];
  onModuleInit() {
    if (process.env.NODE_ENV === "test") return;
    const periodic = (name: string, seconds: number, fn: () => Promise<unknown>) => {
      const tick = async () => {
        try {
          const r = await this.syncQueue.client;
          if (await r.set("gfa:period:" + name, "1", "EX", seconds - 1, "NX")) await fn();
        } catch {
          console.warn("Family maintenance unavailable", name);
        }
      };
      void tick();
      this.timers.push(setInterval(tick, seconds * 1000).unref());
    };
    periodic("repair", 60, () =>
      reconcile(this.prisma, (t) =>
        compound(t) || managedAutomation(t) ? (this.automationQueue ?? null) : this.getQueue(t.type),
      ),
    );
    if (familyProxyUrl(process.env) ?? getGlobalProxyUrl()) periodic("proxy", 120, () => this.proxyCheck());
  }
  onModuleDestroy() {
    for (const timer of this.timers) clearInterval(timer);
  }
  async runtime() {
    const running = await this.prisma.task.findMany({
      where: { status: "RUNNING" },
      select: { id: true, type: true, stage: true, startedAt: true, workerId: true },
      orderBy: { startedAt: "asc" },
      take: 50,
    });
    const queues = [
      this.inviteQueue,
      this.removeQueue,
      this.syncQueue,
      this.replaceQueue,
      this.healthQueue,
      this.automationQueue,
    ].filter(Boolean) as Queue[];
    const base = {
      running,
      database: true,
      workers: [] as any[],
      proxy: null as any,
      probes: [] as {ok:boolean;ms:number;checkedAt:string}[],
      paused: false,
      waiting: 0,
      delayed: 0,
      active: 0,
    };
    try {
      const r = await this.syncQueue.client;
      let cursor = "0";
      const keys = new Set<string>();
      do {
        const [next, page] = await r.scan(cursor, "MATCH", "gfa:worker:live:*", "COUNT", 100);
        cursor = next;
        page.forEach((k) => keys.add(k));
      } while (cursor !== "0");
      const values = keys.size ? await r.mget(...keys) : [];
      base.workers = values.filter(Boolean).map((v) => JSON.parse(v!));
      base.proxy = JSON.parse((await r.get("gfa:proxy:state")) || "null");
      base.probes=(await r.lrange("gfa:proxy:probes",0,11)).map(v=>JSON.parse(v));
      base.paused = !!(await r.exists("gfa:proxy:hold"));
      const counts = await Promise.all(
        queues.map((q) => q.getJobCounts("waiting", "active", "delayed", "prioritized")),
      );
      for (const c of counts) {
        base.waiting += c.waiting + c.prioritized;
        base.active += c.active;
        base.delayed += c.delayed;
      }
      return { ...base, redis: true };
    } catch {
      return { ...base, redis: false };
    }
  }
  async proxyCheck() {
    const raw = familyProxyUrl(process.env) ?? getGlobalProxyUrl();
    const since = new Date(Date.now() - 86400000);
    const failures = await this.prisma.taskLog.findMany({
      where: { createdAt: { gte: since }, message: { contains: "ERR_SOCKS" } },
      distinct: ["taskId"],
      select: { taskId: true },
    });
    if (!raw) return { address: "按浏览器模板配置", failures: failures.length, ok: null };
    const address = new URL(raw).host;
    const start = Date.now();
    let ok = false;
    try {
      const response = await proxyAwareFetch(raw, "https://myaccount.google.com/family/details?hl=en", {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(12000),
      });
      ok = response.status >= 200 && response.status < 400;
      await response.body?.cancel();
    } catch {
      /* Do not propagate upstream URLs or credentials. */
    }
    const redis = await this.syncQueue.client;
    const last = JSON.parse((await redis.get("gfa:proxy:state")) || "{}");
    const streak = ok ? 0 : (last.streak ?? 0) + 1;
    const checkedAt = new Date().toISOString();
    const state = {
      address,
      ok,
      ms: Date.now() - start,
      failures: failures.length,
      streak,
      checkedAt,
      lastFailedAt: ok ? last.lastFailedAt : checkedAt,
    };
    await redis.multi().set("gfa:proxy:state", JSON.stringify(state), "EX", 86400).lpush("gfa:proxy:probes",JSON.stringify({ok,ms:state.ms,checkedAt})).ltrim("gfa:proxy:probes",0,11).expire("gfa:proxy:probes",86400).exec();
    if (ok) await redis.del("gfa:proxy:hold");
    else if (streak >= 2) await redis.set("gfa:proxy:hold", "1", "EX", 300);
    return state;
  }

  async plan(action: string, groupIds: string[], revision?: string, emails?: string[]) {
    const titles: Record<string, string> = {
      sync: "批量同步家庭组（自动建组并开启 Google One 家庭共享）",
      leave: "批量退出家庭组",
      revoke: "批量撤销邀请",
    };
    const groups = await this.prisma.familyGroup.findMany({
      where: { id: { in: groupIds }, account: { archivedAt: null } },
      orderBy: { id: "asc" },
      include: {
        account: { select: { loginEmail: true, status: true, subscriptionPlan: true, syncError: true } },
        members: { where: { status: action === "revoke" ? "PENDING" : "ACTIVE" }, orderBy: { id: "asc" } },
      },
    });
    const managed = new Set(
      (
        await this.prisma.agentAccount.findMany({
          where: { status: { not: "REMOVED" } },
          select: { loginEmail: true },
        })
      ).map((c) => c.loginEmail.toLowerCase()),
    );
    const selected = emails && new Set(emails.map((e) => e.toLowerCase()));
    const busy =
      action === "sync"
        ? new Set(
            (
              await this.prisma.task.findMany({
                where: { operationKey: { in: groupIds.map((id) => "sync-" + id) } },
                select: { familyGroupId: true },
              })
            ).map((t) => t.familyGroupId),
          )
        : new Set<string>();
    const targets = groups.flatMap((g) => {
      const base = {
        groupId: g.id,
        accountId: g.accountId,
        mother: g.account.loginEmail,
        plan: g.account.subscriptionPlan,
      };
      if (action === "sync") return busy.has(g.id) ? [] : [{ ...base, email: "", memberId: "", version: "" }];
      if (rosterSummary(g).rosterState === "unknown") return [];
      return g.members
        .filter(
          (m) =>
            (!selected || selected.has(m.email.toLowerCase())) &&
            m.email.toLowerCase() !== base.mother.toLowerCase() &&
            !/manager|owner|管理员|管理員/i.test(m.role) &&
            !m.email.endsWith("@gaia.unknown") &&
            managed.has(m.email.toLowerCase()),
        )
        .map((m) => ({ ...base, email: m.email, memberId: m.id, version: m.updatedAt.toISOString() }));
    });
    const digest = createHash("sha256")
      .update(JSON.stringify([action, targets]))
      .digest("hex");
    const preview = {
      title: titles[action],
      targets,
      revision: digest,
      skipped: new Set(groupIds).size - new Set(targets.map((t) => t.groupId)).size,
    };
    if (revision === undefined) return preview;
    if (!targets.length || digest !== revision)
      throw new BadRequestException("名单已变化或没有可操作的目标，请重新预览");
    const sync = action === "sync";
    const batch = await this.prisma.operationBatch
      .create({
        data: {
          title: preview.title,
          tasks: {
            create: targets.map((t) => ({
              source: "family-batch",
              type: sync ? ("SYNC_FAMILY_GROUP" as const) : ("REMOVE_MEMBER" as const),
              operationKey: sync ? "sync-" + t.groupId : removalKey(t.groupId, t.email),
              accountId: t.accountId,
              familyGroupId: t.groupId,
              payload: JSON.stringify({
                accountId: t.accountId,
                familyGroupId: t.groupId,
                ...(sync
                  ? { readOnly: false }
                  : {
                      memberEmail: t.email,
                      memberId: t.memberId,
                      originalMemberStatus: action === "leave" ? "ACTIVE" : "PENDING",
                    }),
              }),
            })),
          },
        },
        include: { tasks: true },
      })
      .catch((err) => {
        if (err.code === "P2002") throw new BadRequestException("目标已有任务在处理，请到任务中心查看");
        throw err;
      });
    const queue = sync ? this.syncQueue : this.removeQueue;
    let waiting = 0;
    for (const task of batch.tasks) {
      try {
        await queue.add(
          sync ? "sync-family-group" : "remove-member",
          { ...JSON.parse(task.payload), taskId: task.id },
          { ...JOB_DEFAULTS, jobId: task.id },
        );
      } catch {
        waiting++;
        await this.prisma.task.updateMany({
          where: { id: task.id, status: "PENDING" },
          data: { lastErrorCode: "WAITING_DELIVERY" },
        });
      }
    }
    return { batchId: batch.id, total: batch.tasks.length, failed: 0, waiting };
  }

  async controlBatch(id: string, action: string, taskIds?: string[]) {
    const batch = await this.prisma.operationBatch.findUnique({ where: { id }, include: { tasks: true } });
    if (!batch) throw new NotFoundException("批次不存在");
    if (action === "pause" || action === "resume") {
      await this.prisma.operationBatch.update({ where: { id }, data: { paused: action === "pause" } });
      return { changed: 1, failed: 0 };
    }
    if(action==="cancel"){
      const scope={batchId:id,...(taskIds?{id:{in:taskIds}}:{})};
      const [queued,running]=await this.prisma.$transaction([
        this.prisma.task.updateMany({where:{...scope,status:{in:["PENDING","FAILED_RETRYABLE"]}},data:{status:"CANCELLED",operationKey:null,retryAt:null,finishedAt:new Date()}}),
        this.prisma.task.updateMany({where:{...scope,status:"RUNNING",cancelRequested:false},data:{cancelRequested:true}})
      ]);
      return {changed:queued.count+running.count,failed:0};
    }
    if(action!=="retry" && action!=="continue") throw new BadRequestException("未知批次操作");
    const targets = batch.tasks
      .filter((t) => !taskIds || taskIds.includes(t.id))
      .filter((t) =>
        action === "continue"
          ? !!t.stage && t.status === "MANUAL_REVIEW" && !t.cancelRequested
          : !t.retryAt &&
            ["FAILED_FINAL", "FAILED_RETRYABLE"].includes(t.status) &&
            !t.stage &&
            !t.lastErrorCode?.includes("UNCONFIRMED") &&
            Boolean(this.getQueue(t.type) || (managedAutomation(t) && this.automationQueue)),
      );
    let changed = 0;
    for (const t of targets) {
      try {
        await this.retry(t.id);
        changed++;
      } catch {
        /* State may have advanced since the snapshot. Report unchanged items. */
      }
    }
    return { changed, failed: targets.length - changed };
  }

  async findAll(params?: {
    grouped?: boolean;
    status?: string;
    type?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }) {
    const where: Record<string, unknown> = {
      // Exclude scheduler and expire-scan tasks from regular task list
      source: { notIn: ["scheduler", "expire-scan"] },
    };

    if (params?.status && !params.grouped) where.status = params.status;
    if (params?.type) where.type = params.type;

    // Server-side fuzzy search across key fields
    if (params?.search?.trim()) {
      const q = params.search.trim();
      where.OR = [
        { id: { contains: q } },
        { batchId: { contains: q } },
        { seatEmail: { contains: q, mode: "insensitive" } },
        { replacesEmail: { contains: q, mode: "insensitive" } },
        { batch: { title: { contains: q } } },
        { payload: { contains: q, mode: "insensitive" } },
        { lastErrorCode: { contains: q } },
        { lastErrorMessage: { contains: q } },
        { order: { orderNo: { contains: q } } },
        { order: { userEmail: { contains: q } } },
        { account: { name: { contains: q, mode: "insensitive" } } },
        { account: { loginEmail: { contains: q, mode: "insensitive" } } },
        { familyGroup: { groupName: { contains: q, mode: "insensitive" } } },
      ];
    }

    const page = Math.max(params?.page || 1, 1);
    const pageSize = Math.min(Math.max(params?.pageSize || 50, 1), 200);

    let counts: Record<string, number> = { all: 0, active: 0, review: 0, done: 0, cancelled: 0 };
    let groupedTotal = 0;
    if (params?.grouped) {
      const q = params.search?.trim() || "";
      const category = params.status || "";
      const types = params.type || "";
      const [result] = await this.prisma.$queryRaw<
        Array<{ counts: Record<string, number>; keys: string[] }>
      >(Prisma.sql`
      WITH matches AS (
        SELECT DISTINCT coalesce(t."batchId",t.id) AS k FROM "Task" t
        LEFT JOIN "OperationBatch" b ON b.id=t."batchId"
        LEFT JOIN "Account" a ON a.id=t."accountId"
        LEFT JOIN "Order" o ON o.id=t."orderId"
        LEFT JOIN "FamilyGroup" g ON g.id=t."familyGroupId"
        WHERE t.source NOT IN ('scheduler','expire-scan') AND (${types}='' OR t.type::text=${types})
        AND (${q}='' OR strpos(lower(concat_ws(' ',t.id,t."batchId",t."seatEmail",t."replacesEmail",b.title,t."lastErrorCode",t."lastErrorMessage",
          o."orderNo",o."userEmail",a.name,a."loginEmail",g."groupName",t.payload)),lower(${q}))>0)
      ), operations AS (
        SELECT k,max(t."createdAt") AS last,CASE
        WHEN bool_or(t.status IN ('FAILED_RETRYABLE','FAILED_FINAL','MANUAL_REVIEW') AND t."retryAt" IS NULL) THEN 'review'
        WHEN bool_or(t.status IN ('PENDING','RUNNING') OR t."retryAt" IS NOT NULL OR
          (t.type='ACCEPT_INVITE' AND t.source='console-family' AND t.status='INVITE_SENT')) THEN 'active'
        WHEN bool_and(t.status='CANCELLED') THEN 'cancelled' ELSE 'done' END AS state
        FROM "Task" t JOIN matches ON k=coalesce(t."batchId",t.id)
        WHERE t.source NOT IN ('scheduler','expire-scan') GROUP BY k
      ) SELECT json_build_object('all',count(*),'active',count(*) FILTER(WHERE state='active'),
        'review',count(*) FILTER(WHERE state='review'),'done',count(*) FILTER(WHERE state='done'),
        'cancelled',count(*) FILTER(WHERE state='cancelled')) AS counts,
        ARRAY(SELECT k FROM operations WHERE ${category}='' OR state=${category} ORDER BY last DESC,k DESC
          LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}) AS keys FROM operations`);
      counts = result.counts;
      groupedTotal = counts[category || "all"] ?? 0;
      delete where.type;
      where.OR = [{ id: { in: result.keys } }, { batchId: { in: result.keys } }];
    }
    const [items, total] = await Promise.all([
      this.prisma.task.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: params?.grouped ? 0 : (page - 1) * pageSize,
        take: params?.grouped ? undefined : pageSize,
        select: {
          id: true,
          type: true,
          status: true,
          stage: true,
          workerId: true,
          seatEmail: true,
          replacesEmail: true,
          priority: true,
          source: true,
          attempt: true,
          retryAt: true,
          cancelRequested: true,
          batchId: true,
          batch: { select: { title: true, paused: true } },
          retryCount: true,
          maxRetryCount: true,
          payload: true,
          lastErrorCode: true,
          lastErrorMessage: true,
          startedAt: true,
          finishedAt: true,
          createdAt: true,
          updatedAt: true,
          order: { select: { id: true, orderNo: true, userEmail: true } },
          familyGroup: { select: { id: true, groupName: true, availableSlots: true, memberCount: true } },
          account: {
            select: {
              id: true,
              name: true,
              loginEmail: true,
              subscriptionPlan: true,
              subscriptionStatus: true,
              health: true,
            },
          },
          logs: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { level: true, message: true, createdAt: true },
          },
        },
      }),
      params?.grouped ? groupedTotal : this.prisma.task.count({ where }),
    ]);

    return {
      items: items.map((t) => {
        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(t.payload);
        } catch {}
        const keys = [
          "action",
          "parentTaskId",
          "accountRole",
          "childEmail",
          "childAccountId",
          "motherEmail",
          "inviteEmails",
          "pairChildIds",
          "captureMotherRt",
          "disableSmsUnlock",
          "skipRtCapture",
          "readOnly",
          "targetMemberEmail",
          "newUserEmail",
          "userEmail",
          "email",
          "loginEmail",
          "memberEmail",
          "originalMemberStatus",
          "oldEmail",
          "newEmail",
          "oldMotherEmail",
          "newMotherEmail",
          "oldGroupId",
          "newGroupId",
        ];
        const latestLogRow = t.logs?.[0];
        const { logs: _logs, account, ...rest } = t;
        return {
          ...rest,
          account: account
            ? {
                ...account,
                health: childHealth(account.health) ?? null,
              }
            : null,
          latestLog: latestLogRow
            ? {
                level: latestLogRow.level,
                message: safeTaskText(latestLogRow.message),
                createdAt: latestLogRow.createdAt,
              }
            : null,
          lastErrorMessage: safeTaskText(t.lastErrorMessage ?? ""),
          payload: JSON.stringify(Object.fromEntries(keys.filter((k) => payload?.[k] !== undefined).map((k) => [k, payload?.[k]]))),
        };
      }),
      total,
      counts,
    };
  }

  async findOne(id: string) {
    const task = await this.prisma.task.findUnique({
      where: { id },
      include: {
        order: true,
        familyGroup: {
          include: {
            members: {
              where: { status: { in: ["ACTIVE", "PENDING"] } },
              orderBy: { createdAt: "asc" },
            },
          },
        },
        account: {
          select: {
            id: true,
            name: true,
            loginEmail: true,
            status: true,
            archivedAt: true,
            archiveReason: true,
            subscriptionPlan: true,
            subscriptionStatus: true,
            subscriptionExpiresAt: true,
            totpSecret: true,
            refreshToken: true,
            health: true,
          },
        },
        executions: { orderBy: { attempt: "desc" }, include: { steps: { orderBy: { id: "asc" } } } },
        logs: { orderBy: { createdAt: "desc" }, take: 300 },
      },
    });

    if (!task) throw new NotFoundException("Task not found");

    let parsedPayload: Record<string, any> = {};
    try {
      parsedPayload = JSON.parse(task.payload || "{}") || {};
    } catch {
      parsedPayload = {};
    }

    // Extract candidate child emails referenced by this task
    const isMotherScopedTask =
      parsedPayload.accountRole === "mother" || task.source === "console-account";
    const motherLoginLower = (
      task.account?.loginEmail ||
      (typeof parsedPayload.motherEmail === "string" ? parsedPayload.motherEmail : "") ||
      (typeof parsedPayload.newMotherEmail === "string" ? parsedPayload.newMotherEmail : "") ||
      (isMotherScopedTask && typeof parsedPayload.email === "string" ? parsedPayload.email : "")
    )
      .trim()
      .toLowerCase();

    const rawChildCandidates: string[] = [
      task.seatEmail,
      task.replacesEmail,
      parsedPayload.childEmail,
      parsedPayload.memberEmail,
      parsedPayload.targetMemberEmail,
      parsedPayload.newUserEmail,
      parsedPayload.userEmail,
      parsedPayload.newEmail,
      parsedPayload.oldEmail,
      ...(Array.isArray(parsedPayload.inviteEmails) ? parsedPayload.inviteEmails : []),
      parsedPayload.email,
    ]
      .filter((x): x is string => typeof x === "string" && x.includes("@"))
      .map((x) => x.trim().toLowerCase())
      .filter((x) => x && x !== motherLoginLower);
    const uniqueChildEmails = [...new Set(rawChildCandidates)];

    // Fetch child snapshots (gracefully skip in minimal unit-test mocks without agentAccount/familyMember)
    const childRows =
      uniqueChildEmails.length && typeof this.prisma.agentAccount?.findMany === "function"
        ? await this.prisma.agentAccount.findMany({
            where: {
              OR: uniqueChildEmails.map((e) => ({ loginEmail: { equals: e, mode: "insensitive" } })),
            },
            select: {
              id: true,
              loginEmail: true,
              status: true,
              pool: true,
              banned: true,
              archivedAt: true,
              archiveReason: true,
              refreshToken: true,
              loginPassword: true,
              health: true,
              autoCheckAt: true,
              autoCheckNote: true,
              lastTaskId: true,
            },
          })
        : [];

    const childMemberships =
      uniqueChildEmails.length && typeof this.prisma.familyMember?.findMany === "function"
        ? await this.prisma.familyMember.findMany({
            where: {
              status: { in: ["ACTIVE", "PENDING"] },
              OR: uniqueChildEmails.map((e) => ({ email: { equals: e, mode: "insensitive" } })),
            },
            select: {
              email: true,
              status: true,
              joinedAt: true,
              familyGroupId: true,
              familyGroup: {
                select: {
                  id: true,
                  groupName: true,
                  accountId: true,
                  account: {
                    select: {
                      id: true,
                      name: true,
                      loginEmail: true,
                      status: true,
                      archivedAt: true,
                      archiveReason: true,
                      subscriptionPlan: true,
                      subscriptionStatus: true,
                      subscriptionExpiresAt: true,
                      totpSecret: true,
                      refreshToken: true,
                      health: true,
                    },
                  },
                },
              },
            },
          })
        : [];

    // Resolve mother snapshot even for child-only tasks (e.g. OAuth / accept-invite without task.account)
    let resolvedMother = task.account;
    let resolvedGroup = task.familyGroup;
    if (!resolvedMother && childMemberships[0]?.familyGroup?.account) {
      resolvedMother = childMemberships[0].familyGroup.account;
      if (!resolvedGroup && typeof this.prisma.familyGroup?.findUnique === "function") {
        resolvedGroup = await this.prisma.familyGroup.findUnique({
          where: { id: childMemberships[0].familyGroupId },
          include: {
            members: {
              where: { status: { in: ["ACTIVE", "PENDING"] } },
              orderBy: { createdAt: "asc" },
            },
          },
        });
      }
    }

    const motherSnapshot = resolvedMother
      ? {
          id: resolvedMother.id,
          name: resolvedMother.name,
          loginEmail: resolvedMother.loginEmail,
          status: resolvedMother.status,
          archived: Boolean(resolvedMother.archivedAt),
          archiveReason: resolvedMother.archiveReason ?? null,
          subscriptionPlan: resolvedMother.subscriptionPlan,
          subscriptionStatus: resolvedMother.subscriptionStatus,
          subscriptionExpiresAt: resolvedMother.subscriptionExpiresAt,
          hasTotpSecret: Boolean(resolvedMother.totpSecret),
          hasToken: Boolean(resolvedMother.refreshToken?.trim()),
          health: childHealth(resolvedMother.health) ?? null,
          group: resolvedGroup
            ? {
                id: resolvedGroup.id,
                groupName: resolvedGroup.groupName,
                status: resolvedGroup.status,
                memberCount: resolvedGroup.memberCount,
                availableSlots: resolvedGroup.availableSlots,
                pendingInviteCount: resolvedGroup.pendingInviteCount,
                lastSyncedAt: resolvedGroup.lastSyncedAt,
                members: resolvedGroup.members
                  .filter(
                    (m) =>
                      m.email.trim().toLowerCase() !== resolvedMother!.loginEmail.trim().toLowerCase() &&
                      !/manager|owner|管理员|管理員/i.test(m.role),
                  )
                  .map((m) => ({
                    id: m.id,
                    email: m.email,
                    status: m.status,
                    joinedAt: m.joinedAt ?? m.createdAt,
                  })),
              }
            : null,
        }
      : null;

    const childSnapshots = uniqueChildEmails.map((emailLower) => {
      const row = childRows.find((c) => c.loginEmail.trim().toLowerCase() === emailLower);
      const mem =
        childMemberships.find((m) => m.email.trim().toLowerCase() === emailLower && m.status === "ACTIVE") ??
        childMemberships.find((m) => m.email.trim().toLowerCase() === emailLower);
      return {
        id: row?.id ?? null,
        loginEmail: row?.loginEmail ?? emailLower,
        inPool: Boolean(row),
        status: row?.status ?? null,
        banned: Boolean(row?.banned),
        archived: Boolean(row?.archivedAt),
        archiveReason: row?.archiveReason ?? null,
        hasToken: Boolean(row?.refreshToken?.trim()),
        hasPassword: Boolean(row?.loginPassword?.trim()),
        health: childHealth(row?.health) ?? null,
        autoCheckAt: row?.autoCheckAt ?? null,
        autoCheckNote: row?.autoCheckNote ?? null,
        membershipStatus: mem?.status ?? null,
        motherEmail: mem?.familyGroup?.account?.loginEmail ?? resolvedMother?.loginEmail ?? null,
        groupId: mem?.familyGroupId ?? resolvedGroup?.id ?? null,
      };
    });

    // Discover linked Mother <-> Child pipeline tasks (same batch OR same group/child within +/- 2 hours)
    const baseTime = task.createdAt instanceof Date ? task.createdAt.getTime() : Date.now();
    const windowStart = new Date(baseTime - 2 * 3600_000);
    const windowEnd = new Date(baseTime + 2 * 3600_000);
    const relatedOr: Prisma.TaskWhereInput[] = [{ id: task.id }];
    if (task.batchId) relatedOr.push({ batchId: task.batchId });
    if (typeof parsedPayload.parentTaskId === "string" && parsedPayload.parentTaskId.trim()) {
      relatedOr.push({ id: parsedPayload.parentTaskId.trim() });
    }
    relatedOr.push({ payload: { contains: `"parentTaskId":"${task.id}"` } });
    if (resolvedGroup?.id) {
      relatedOr.push({
        familyGroupId: resolvedGroup.id,
        createdAt: { gte: windowStart, lte: windowEnd },
      });
    }
    for (const ce of uniqueChildEmails.slice(0, 3)) {
      relatedOr.push({
        createdAt: { gte: windowStart, lte: windowEnd },
        OR: [
          { seatEmail: { equals: ce, mode: "insensitive" } },
          { payload: { contains: ce, mode: "insensitive" } },
        ],
      });
    }
    const linkedTasksRaw =
      relatedOr.length && typeof this.prisma.task?.findMany === "function"
        ? await this.prisma.task.findMany({
          where: {
            source: { notIn: ["scheduler", "expire-scan"] },
            OR: relatedOr,
          },
          orderBy: { createdAt: "asc" },
          take: 12,
          select: {
            id: true,
            type: true,
            status: true,
            stage: true,
            seatEmail: true,
            createdAt: true,
            startedAt: true,
            finishedAt: true,
            lastErrorCode: true,
            account: { select: { loginEmail: true } },
          },
        })
      : [];

    const parseSafeExtra = (raw: string | null) => {
      if (!raw) return null;
      try {
        const obj = JSON.parse(safeTaskText(raw));
        if (!obj || typeof obj !== "object") return null;
        const allowed = ["profileId", "familyGroupId", "retained", "gaiaId", "stage", "attempt"];
        const picked = Object.fromEntries(
          allowed.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]),
        );
        return Object.keys(picked).length ? picked : null;
      } catch {
        return null;
      }
    };

    const { account: _rawAcc, ...safeTaskRest } = task;
    return {
      ...safeTaskRest,
      account: resolvedMother
        ? { id: resolvedMother.id, name: resolvedMother.name, loginEmail: resolvedMother.loginEmail }
        : null,
      motherSnapshot,
      childSnapshots,
      linkedTasks: linkedTasksRaw,
      logs: (task.logs ?? []).map((l) => ({
        id: l.id,
        level: l.level,
        createdAt: l.createdAt,
        message: safeTaskText(l.message),
        extra: parseSafeExtra(l.extra),
      })),
      lastErrorMessage: safeTaskText(task.lastErrorMessage ?? ""),
    };
  }

  async retry(id: string) {
    const task = await this.findOne(id);

    if (
      task.status !== "FAILED_RETRYABLE" &&
      task.status !== "FAILED_FINAL" &&
      task.status !== "MANUAL_REVIEW"
    ) {
      throw new BadRequestException(`Cannot retry task in status: ${task.status}`);
    }

    const isManagedAuto = managedAutomation(task as any);
    const queue =
      compound(task) || isManagedAuto ? this.automationQueue : this.getQueue(task.type);
    if (!queue) throw new BadRequestException("该任务请从原操作页面重新发起");

    if(!task.stage && task.lastErrorCode?.includes("UNCONFIRMED"))throw new BadRequestException("远端操作尚未核实，请先同步名单");
    if (task.retryAt || task.cancelRequested)
      throw new BadRequestException("系统正在重试或取消，请勿重复操作");
    if (task.status === "MANUAL_REVIEW" && !task.stage) throw new BadRequestException("请先人工核实");
    const live = await queue.getJobs(["active", "delayed", "waiting", "prioritized"]);
    if (live.some((j) => j?.data?.taskId === id)) throw new BadRequestException("已有执行中的任务");
    const email = task.type === "REMOVE_MEMBER" ? JSON.parse(task.payload).memberEmail : null;
    if (task.type === "REMOVE_MEMBER" && (!task.familyGroupId || !email))
      throw new BadRequestException("缺少原始成员，无法重试");
    const managedJob = isManagedAuto ? await buildManagedAutomationJob(this.prisma, task as any) : null;
    if (isManagedAuto && !managedJob) {
      throw new BadRequestException("目标账号已归档、停用或缺少登录凭据，无法重试");
    }
    // Claim the failed revision before enqueueing.
    const updated = await this.prisma.task.update({
      where: { id, status: task.status, updatedAt: task.updatedAt },
      data: {
        status: "PENDING",
        finishedAt: null,
        startedAt: null,
        retryAt: null,
        operationKey:
          task.source==="transfer" ? removalKey(JSON.parse(task.payload).oldGroupId,JSON.parse(task.payload).childEmail) : task.type === "REPLACE_MEMBER" && task.stage && task.familyGroupId
            ? removalKey(task.familyGroupId, JSON.parse(task.payload).targetMemberEmail)
            : compound(task)
              ? "child-" + (JSON.parse(task.payload).childAccountId ?? JSON.parse(task.payload).newAccountId)
              : managedJob?.lockKey
                ? managedJob.lockKey
                : email && task.familyGroupId
                  ? removalKey(task.familyGroupId, email)
                  : task.type === "SYNC_FAMILY_GROUP" && task.source !== "after-family-join"
                    ? "sync-" + (task.familyGroupId || task.accountId)
                    : null,
        retryCount: { increment: 1 },
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });

    // Re-enqueue the BullMQ job so the worker picks it up
    {
      try {
        if (managedJob) {
          await queue.add(managedJob.jobName, managedJob.data, {
            ...JOB_DEFAULTS,
            jobId: `retry-${task.id}-${updated.updatedAt.getTime()}`,
          });
        } else {
          const payload = jobBody(task as any);
          await queue.add(task.type, payload, {
            ...JOB_DEFAULTS,
            jobId: `retry-${task.id}-${updated.updatedAt.getTime()}`,
            ...(task.stage ? { attempts: 1 } : {}),
          });
        }
      } catch (err) {
        await this.prisma.task.updateMany({
          where: { id, status: "PENDING", updatedAt: updated.updatedAt },
          data: {
            status: "FAILED_FINAL",
            operationKey: null,
            lastErrorCode: "QUEUE_FAILED",
            finishedAt: new Date(),
          },
        });
        throw err;
      }
    }

    return updated;
  }

  async manualComplete(id: string, resultMessage?: string) {
    const task = await this.findOne(id);

    if (task.status !== "MANUAL_REVIEW" && task.status !== "FAILED_FINAL") {
      throw new BadRequestException(`Cannot manual-complete task in status: ${task.status}`);
    }

    if (task.stage) throw new BadRequestException("请通过核实并继续来确认家庭关系");
    const finishedAt = new Date();

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.task.update({
        where: { id,updatedAt:task.updatedAt,status:task.status },
        data: {
          status: "SUCCESS",
          operationKey: null,
          retryAt: null,
          lastErrorCode: null,
          lastErrorMessage: null,
          finishedAt,
        },
      });

      // Update order status if linked
      if (task.orderId) {
        await tx.order.update({
          where: { id: task.orderId },
          data: {
            status: "COMPLETED",
            resultMessage: resultMessage ?? "Manually completed",
          },
        });
      }

      if (task.order?.redeemCodeId) {
        await tx.redeemCode.updateMany({
          where: {
            id: task.order.redeemCodeId,
            status: { not: "USED" },
          },
          data: {
            status: "USED",
            usedAt: finishedAt,
          },
        });
      }

      return updated;
    });
  }

  async manualFail(id: string, reason?: string) {
    const task = await this.findOne(id);

    if (task.status !== "MANUAL_REVIEW") {
      throw new BadRequestException(`Cannot manual-fail task in status: ${task.status}`);
    }

    const updated = await this.prisma.task.update({
      where: { id,updatedAt:task.updatedAt,status:task.status },
      data: {
        status: "FAILED_FINAL",operationKey:null,retryAt:null,
        lastErrorMessage: reason ?? "Manually marked as failed",
        finishedAt: new Date(),
      },
    });

    if (task.orderId) {
      await this.prisma.order.update({
        where: { id: task.orderId },
        data: {
          status: "FAILED",
          resultMessage: reason ?? "Manually marked as failed",
        },
      });
    }

    return updated;
  }

  /**
   * Cancel a task that is stuck retrying or waiting.
   * Marks DB status as CANCELLED and attempts to remove pending BullMQ jobs.
   */
  async cancel(id: string, reason?: string) {
    const task = await this.findOne(id);

    // Allow cancelling tasks that are still active (not yet succeeded or already cancelled)
    const cancellableStatuses = ["PENDING", "RUNNING", "FAILED_RETRYABLE", "FAILED_FINAL", "MANUAL_REVIEW"];
    if (!cancellableStatuses.includes(task.status)) {
      throw new BadRequestException(`Cannot cancel task in status: ${task.status}`);
    }

    if (
      task.status === "RUNNING" &&
      [
        "REMOVE_MEMBER",
        "REPLACE_MEMBER",
        "INVITE_MEMBER",
        "SYNC_FAMILY_GROUP",
        "AGENT_MIGRATE",
        "AGENT_REPLACE",
        "ACCEPT_INVITE",
        "OAUTH_AUTHORIZE",
      ].includes(task.type)
    ) {
      return this.prisma.task.update({ where: { id, status: "RUNNING" }, data: { cancelRequested: true } });
    }
    if (task.status === "RUNNING") throw new BadRequestException("该操作已开始，请等待结果");
    const updated = await this.prisma.task.update({
      where: { id, status: task.status },
      data: {
        status: "CANCELLED",
        operationKey: null,
        retryAt: null,
        lastErrorCode: "CANCELLED",
        lastErrorMessage: reason ?? "Cancelled by operator",
        finishedAt: new Date(),
      },
    });

    // Mark linked order as FAILED so it doesn't remain stuck
    if (task.orderId) {
      await this.prisma.order.update({
        where: { id: task.orderId },
        data: {
          status: "FAILED",
          resultMessage: reason ?? "Task cancelled by operator",
        },
      });
    }

    // Best-effort: remove any pending/delayed BullMQ jobs for this task
    const queue = compound(task) || managedAutomation(task as any) ? this.automationQueue : this.getQueue(task.type);
    if (queue) {
      try {
        // Check waiting and delayed jobs for any that reference this taskId
        const [waiting, delayed] = await Promise.all([
          queue.getJobs(["waiting", "wait"]),
          queue.getJobs(["delayed"]),
        ]);
        const allJobs = [...waiting, ...delayed].filter(Boolean);
        for (const job of allJobs) {
          if (job.data?.taskId === id) {
            await job.remove().catch(() => {});
          }
        }
      } catch {
        // Non-fatal: if BullMQ cleanup fails, DB status is already CANCELLED
      }
    }

    return updated;
  }
}
