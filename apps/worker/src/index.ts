import { MotherProfiles } from "./mother-profiles";
/**
 * Worker entry point.
 *
 * Initializes infrastructure (Prisma, Redis, AdsPower client, BrowserPool)
 * and registers BullMQ workers for each task queue.
 */

import { config } from "dotenv";
import * as path from "path";

// Load .env from repo root (pnpm --filter runs from apps/worker/)
config({ path: path.resolve(__dirname, "../../../.env") });

import { Job, Queue, Worker } from "bullmq";
import Redis from "ioredis";
import { PrismaClient } from "@prisma/client";

import {
  InviteMemberPayload,
  RemoveMemberPayload,
  ReplaceMemberPayload,
  SyncFamilyGroupPayload,
  HealthCheckAccountPayload,
  AutomationPayload,
  Change2FAPayload,
  QUEUE_NAMES, safeTaskText,
} from "@gfa/shared";

import {ProfileJournal} from "./profile-journal";
import { AdsPowerClient } from "./adspower-client";
import { dispatcher } from "./dispatch";
import { BrowserPool } from "./browser-pool";
import { processInvite } from "./processors/invite.processor";
import { processRemove } from "./processors/remove.processor";
import { processReplace } from "./processors/replace.processor";
import { processSync } from "./processors/sync.processor";
import { processHealth } from "./processors/health.processor";
import { processAutomation } from "./processors/automation.processor";
import { processMemberFlow, processRosettaFamilyJoin } from "./processors/agent-pool.processor";
import { processChange2FA } from "./processors/change-2fa.processor";
import { processBulk2FA } from "./processors/bulk-2fa.processor";

// ---- Configuration ----

const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
// Use stable WORKER_NAME — NOT process.pid, which changes on every hot-reload.
// If pid-based lock was acquired, release would fail after reload (different pid = different token).
const hostname = (() => { try { return require("os").hostname(); } catch { return "worker"; } })();
const workerId = process.env.WORKER_NAME ?? `gfa-worker-${hostname}`;
const adspowerHost =
  process.env.ADSPOWER_HOST ?? "http://localhost:50325";
const adspowerApiKey = process.env.ADSPOWER_API_KEY || "";

// ---- Infrastructure ----

const redis = new Redis(redisUrl);
const prisma = new PrismaClient();
const adspower = new AdsPowerClient({
  baseUrl: adspowerHost,
  journal:new ProfileJournal(redis),
  mothers: new MotherProfiles(redis, prisma),
  profileLimit:parsePositiveIntEnv("ADSPOWER_PROFILE_LIMIT",0),
  temporaryProfiles: process.env.ADSPOWER_TEMPORARY_PROFILES === "1",
  headless: process.env.ADSPOWER_HEADLESS === "1",
  autoLaunchMac: process.env.ADSPOWER_AUTO_LAUNCH === "1",
  apiKey: adspowerApiKey || undefined,
});
const poolSize = new BrowserPool(redis).poolSize;

// BullMQ needs explicit connection options (not the ioredis instance).
// Parse the URL to extract host/port/password/db for BullMQ's own connections.
function parseRedisUrl(url: string) {
  const parsed = new URL(url);
  return {
    host: parsed.hostname || "localhost",
    port: parseInt(parsed.port, 10) || 6379,
    password: parsed.password || undefined,
    db: parsed.pathname ? parseInt(parsed.pathname.slice(1), 10) || 0 : 0,
  };
}

const connection = parseRedisUrl(redisUrl);

// Create a Queue instance for invite — needed by transfer batch callback
// to enqueue Phase 2 invite tasks from within the remove processor.
const inviteQueueRef = new Queue(QUEUE_NAMES.invite, { connection });
const removeQueueRef = new Queue(QUEUE_NAMES.remove, { connection });
const syncQueueRef = new Queue(QUEUE_NAMES.sync, { connection });
const automationQueueRef = new Queue(QUEUE_NAMES.automation, { connection });
// Each execution (including a retry of the same job) needs a fresh lock owner.
function attemptDeps() {
  return {
    prisma, adspower, workerId, pool: new BrowserPool(redis),
    inviteQueue: inviteQueueRef, removeQueue: removeQueueRef, syncQueue: syncQueueRef,
    automationQueue: automationQueueRef,
  };
}

// ---- Workers ----

// Concurrency = pool size: each job needs an AdsPower profile, so there's no
// point dispatching more concurrent jobs than available profiles — extras would
// just spin in acquireForAccount() waiting for a free profile.
function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const WORKER_CONCURRENCY = Math.min(
  poolSize,
  parsePositiveIntEnv("WORKER_CONCURRENCY", poolSize)
);
const AUTOMATION_CONCURRENCY = Math.min(
  WORKER_CONCURRENCY,
  parsePositiveIntEnv("AUTOMATION_CONCURRENCY", Math.min(3, WORKER_CONCURRENCY))
);
console.log(
  `[${workerId}] Pool size: ${poolSize}, worker concurrency: ${WORKER_CONCURRENCY}, ` +
    `automation concurrency: ${AUTOMATION_CONCURRENCY}`
);

let starting=true,refreshing=false;
function capacity(){
 const inventory=adspower.capacity();
 return starting?0:inventory?Math.min(WORKER_CONCURRENCY,inventory.available+inventory.running):WORKER_CONCURRENCY;
}
const dispatch = dispatcher(prisma, capacity, workerId, async () => !!await redis.exists("gfa:proxy:hold"), 60000, redis);
const reportPool=new BrowserPool(redis);
async function report(){
 const inventory=adspower.capacity();
 const slots=await reportPool.slots();
 const free=Math.min(slots.filter(s=>s.ttl===-2).length,inventory?.available??poolSize);
 await redis.set("gfa:worker:live:"+workerId,JSON.stringify({workerId,capacity:capacity(),poolSize,free,slots,inventory,at:new Date()}),"EX",45);
}
async function maintain(){
  if(refreshing)return;
  refreshing=true;
  try{
    await adspower.recoverSessions().catch(()=>console.warn("临时环境回收未完成，下轮重试"));
    await adspower.refreshCapacity().catch(()=>console.warn("无法读取 AdsPower 名额，创建前重新检查"));
  }finally{starting=false;refreshing=false;}
  await report();
}
void maintain().catch(()=>{});
const sweepTimer=setInterval(()=>void maintain().catch(()=>{}),60000);
const reportTimer=setInterval(()=>void report().catch(()=>{}),15000);
sweepTimer.unref();reportTimer.unref();

const inviteWorker = new Worker<InviteMemberPayload>(
  QUEUE_NAMES.invite,
  (job) => dispatch(job, () => processInvite(job, attemptDeps())),
  {
    connection,
    concurrency: WORKER_CONCURRENCY,
    lockDuration: 600_000, // 10 min — heartbeat extends Redis locks up to 5 min, BullMQ lock must outlast
    stalledInterval: 120_000, // check every 2 min
  }
);

const removeWorker = new Worker<RemoveMemberPayload & { taskId: string }>(
  QUEUE_NAMES.remove,
  (job) => dispatch(job, () => processRemove(job, attemptDeps())),
  {
    connection,
    concurrency: WORKER_CONCURRENCY,
    lockDuration: 600_000,
    stalledInterval: 120_000,
  }
);

const replaceWorker = new Worker<ReplaceMemberPayload>(
  QUEUE_NAMES.replace,
  (job) => dispatch(job, () => (job.data as any).action==="admin-replace"?processMemberFlow(job,attemptDeps()):processReplace(job, attemptDeps())),
  {
    connection,
    concurrency: WORKER_CONCURRENCY,
    lockDuration: 600_000,
    stalledInterval: 120_000,
  }
);

const syncWorker = new Worker<SyncFamilyGroupPayload>(
  QUEUE_NAMES.sync,
  (job) => dispatch(job, () => processSync(job, attemptDeps())),
  {
    connection,
    concurrency: WORKER_CONCURRENCY,
    lockDuration: 600_000,
    stalledInterval: 120_000,
  }
);

const healthWorker = new Worker<HealthCheckAccountPayload>(
  QUEUE_NAMES.health,
  (job) => dispatch(job, () => processHealth(job, attemptDeps())),
  {
    connection,
    concurrency: WORKER_CONCURRENCY,
    lockDuration: 600_000,
    stalledInterval: 120_000,
  }
);

const automationWorker = new Worker<AutomationPayload>(
  QUEUE_NAMES.automation,
  (job) => dispatch(job, async () => {
    // Route agent-pool compound tasks to their dedicated processors
    const action = (job.data as any)?.action;
    if(action==="agent-replace"||action==="agent-migrate"||(action==="family-join" && !(job.data as any).credentials))return processMemberFlow(job,attemptDeps());
    if (action === "family-join") return processRosettaFamilyJoin(job as any, attemptDeps());
    return processAutomation(job, attemptDeps());
  }),
  {
    connection,
    concurrency: AUTOMATION_CONCURRENCY,
    lockDuration: 600_000, // 10 min — compound tasks with multiple logins need extra time
    stalledInterval: 120_000,
  }
);

const change2faWorker = new Worker<Change2FAPayload>(
  QUEUE_NAMES.change2fa,
  (job) => dispatch(job, () => processChange2FA(job, attemptDeps())),
  {
    connection,
    concurrency: WORKER_CONCURRENCY,
    lockDuration: 600_000,
    stalledInterval: 120_000,
  }
);

const bulk2faWorker = new Worker<{ jobId: string }>(
  QUEUE_NAMES.bulk2fa,
  (job) => dispatch(job, () => processBulk2FA(job, attemptDeps())),
  {
    connection,
    concurrency: 2,
    lockDuration: 1800_000,
    stalledInterval: 120_000,
  }
);

const workers = [
  inviteWorker,
  removeWorker,
  replaceWorker,
  syncWorker,
  healthWorker,
  automationWorker,
  change2faWorker,
  bulk2faWorker
];

// BullMQ recovers expired leases. Never relabel pending jobs or jobs owned by peers.
recoverStuckTransferBatches().catch(err => console.error("Transfer recovery failed",err));

/**
 * After worker restart, transfer batches may be stuck (all tasks terminal but
 * phase still REMOVING/INVITING) because the crash prevented the callback.
 * Find such batches and run the progress check once to advance them.
 */
async function recoverStuckTransferBatches(): Promise<void> {
  const { checkTransferBatchProgress } = await import("./check-transfer-progress");

  const stuckBatches = await prisma.transferBatch.findMany({
    where: { phase: { in: ["REMOVING", "INVITING"] },tasks:{none:{type:"AGENT_MIGRATE"}} },
    include: {
      tasks: { select: { id: true, status: true }, take: 1 },
    },
  });

  for (const batch of stuckBatches) {
    if (batch.tasks.length === 0) continue;
    // Use any task from the batch to trigger the progress check
    try {
      await checkTransferBatchProgress(prisma, batch.tasks[0].id, inviteQueueRef);
      console.log(`[${workerId}] Recovered stuck transfer batch ${batch.id}`);
    } catch (err) {
      console.warn(`[${workerId}] Failed to recover transfer batch ${batch.id}:`, err);
    }
  }
}

// ---- Event Logging ----

for (const worker of workers) {
  worker.on("completed", (job: Job) => {
    console.log(`[${workerId}] ✓ ${worker.name} completed job=${job.id}`);
  });

  worker.on("failed", (job: Job | undefined, error: Error) => {
    // pool.release() is guaranteed by the finally block in each processor;
    // no secondary cleanup needed here.
    console.error(
      `[${workerId}] ✗ ${worker.name} failed job=${job?.id}`,
      safeTaskText(error.message)
    );
  });

  // A stall notification may arrive after another attempt has already started.
  worker.on("stalled", (jobId: string) => {
    console.warn(`[${workerId}] stalled job=${jobId} on ${worker.name}, awaiting BullMQ recovery`);
  });

  worker.on("error", (error: Error) => {
    console.error(`[${workerId}] Worker error on ${worker.name}:`, error);
  });
}

console.log(`[${workerId}] online — consuming ${workers.length} queues`);
console.log(
  `[${workerId}] queues: ${Object.values(QUEUE_NAMES).join(", ")}`
);

// ---- Graceful Shutdown ----

let stopping=false;
const shutdown = async (signal: string) => {
  if(stopping)return;stopping=true;clearInterval(sweepTimer);clearInterval(reportTimer);
  console.log(`[${workerId}] Received ${signal}, shutting down...`);

  await Promise.allSettled(workers.map((w) => w.close()));
  await redis.del("gfa:worker:live:"+workerId).catch(()=>{});
  await prisma.$disconnect();
  redis.disconnect();

  console.log(`[${workerId}] Shutdown complete`);
  process.exit(0);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
