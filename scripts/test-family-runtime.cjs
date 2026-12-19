// Run only through scripts/test-family-postgres.sh against disposable services.
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const path = require("node:path");
const app = createRequire(path.resolve("apps/server/package.json"));
const { Queue, Worker } = app("bullmq");
const { TaskService } = app("./dist/google-family/task/task.service");
const { reconcile } = app("./dist/google-family/task/runtime");
const { PrismaClient } = require("@prisma/client");
const { dispatcher } = require("../apps/worker/src/dispatch.ts");
const { BrowserPool } = require("../apps/worker/src/browser-pool.ts");
const { AgentAccountService } = app("./dist/google-family/automation/agent-account.service");
const db = new PrismaClient();
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.pathname, "/gfa_test");
assert(process.env.GFA_TEST_REDIS_PORT);
const connection = { host: "127.0.0.1", port: Number(process.env.GFA_TEST_REDIS_PORT) };
const q = new Queue("isolated-family-" + Date.now(), { connection });
const service = new TaskService(db, q, q, q, q, q, q);
const workers = [];
const timeAgo = new Date(Date.now() - 3600000);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function run() {
  const redis = await q.client;
  const {ProfileJournal}=require("../apps/worker/src/profile-journal.ts");
  const journal=new ProfileJournal(redis,["fixed"]);
  const sessions=[];
  for(const slot of ["active","blocked","orphan","review","renamed","pending","template"]){
    await redis.set("gfa:pool:profile:"+slot,"owner");
    const session=await journal.begin(slot,"owner");
    session.created-=600000;
    session.manual=slot==="review";
    if(slot!=="pending")session.id=slot==="template"?"fixed":slot+"-id";
    await journal.save(session);
    sessions.push(session);
    if(slot!=="active")await redis.del("gfa:pool:profile:"+slot);
  }
  const profiles=sessions.map(s=>({profile_id:s.id??"pending-id",name:s.slot==="renamed"?"user-owned":s.name}));
  const recovered=[];
  const recoverOld=()=>new ProfileJournal(redis,["fixed"]).sweep(async()=>profiles,async id=>recovered.push(id));
  await assert.rejects(journal.sweep(async()=>profiles,async id=>{
    if(id==="blocked-id")throw Error("temporary stop failure");
    recovered.push(id);
  }),AggregateError);
  assert.deepEqual(recovered.sort(),["orphan-id","pending-id"]);
  await Promise.all([recoverOld(),recoverOld()]);
  await recoverOld();
  assert.deepEqual(recovered.sort(),["blocked-id","orphan-id","pending-id"]);
  await redis.del("gfa:pool:profile:active","gfa:ads:sessions:v1");
  console.log("Restart recovery protected active, manual, renamed and template profiles.");
  const key = "qa-" + Date.now();
  const account = await db.account.create({
    data: { name: key, adspowerProfileId: key, loginEmail: key + "@example.org", loginPassword: "fixture" },
  });
  const makeGroup = (groupName) =>
    db.familyGroup.create({ data: { accountId: account.id, groupName, availableSlots: 2, maxMembers: 5 } });
  const g = await makeGroup("qa");
  const payload = { familyGroupId: g.id, accountId: account.id };
  const seed = {
    ...payload,
    type: "SYNC_FAMILY_GROUP",
    updatedAt: timeAgo,
    payload: JSON.stringify({ ...payload, readOnly: true }),
  };
  const read = await db.task.create({ data: seed });
  const write = await db.task.create({
    data: { ...seed, type: "REMOVE_MEMBER", status: "RUNNING", startedAt: timeAgo },
  });
  await Promise.all([reconcile(db, () => q), reconcile(db, () => q)]);
  assert.equal((await q.getJobs(["waiting"])).filter((j) => j.data.taskId === read.id).length, 1);
  assert.equal((await db.task.findUniqueOrThrow({ where: { id: write.id } })).status, "MANUAL_REVIEW");
  console.log("Missing job recovered once. Lost write blocked.");
  const runCount = new Map();
  const execute = async (j) => {
    const id = j.data.taskId;
    runCount.set(id, (runCount.get(id) || 0) + 1);
    await wait(90);
    await db.task.update({ where: { id }, data: { status: "SUCCESS" } });
  };
  const duplicate = await db.task.create({ data: { ...seed, updatedAt: new Date() } });
  for (let n = 0; n < 2; n++)
    await q.add("dup", { taskId: duplicate.id, accountId: account.id }, { jobId: "copy-" + n });
  for (let n = 0; n < 2; n++) {
    const dispatch = dispatcher(db, 2, "worker-" + n);
    workers.push(new Worker(q.name, (j) => dispatch(j, () => execute(j)), { connection, concurrency: 2, stalledInterval: 500 }));
  }
  for (let n = 0; n < 80; n++) {
    if ((await q.getCompletedCount()) >= 3) break;
    await wait(100);
  }
  assert.equal(runCount.get(read.id), 1);
  assert.equal(runCount.get(duplicate.id), 1);
  await Promise.all(workers.splice(0).map((w) => w.close()));
  // Kill just this disposable test worker after the database claim and before acknowledgement.
  const interrupted = await db.task.create({ data: { ...payload, type: "REMOVE_MEMBER" } });
  await q.add("interrupt", { taskId: interrupted.id, accountId: account.id }, { attempts: 2 });
  const { spawn } = require("node:child_process");
  const childWorker = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      `
    const {Worker}=require("bullmq");
    const {PrismaClient}=require("@prisma/client");
    const {dispatcher}=require("../worker/src/dispatch.ts");
    const dispatch=dispatcher(new PrismaClient(),1,"interrupted",undefined,900);
    new Worker(process.env.TEST_QUEUE,j=>dispatch(j,async()=>process.exit(42)),{connection:{host:"127.0.0.1",port:Number(process.env.GFA_TEST_REDIS_PORT)},lockDuration:750,stalledInterval:500});
  `,
    ],
    {
      cwd: path.resolve("apps/server"),
      env: { ...process.env, TEST_QUEUE: q.name },
      timeout: 10000,
      stdio: "inherit",
    },
  );
  assert.equal(await new Promise((resolve) => childWorker.once("exit", resolve)), 42);
  const recover = dispatcher(db, 1, "replacement");
  workers.push(
    new Worker(q.name, (j) => recover(j, () => execute(j)), {
      connection,
      lockDuration: 750,
      stalledInterval: 500,
    }),
  );
  for (let n = 0; n < 70; n++) {
    if ((await db.task.findUniqueOrThrow({ where: { id: interrupted.id } })).status === "MANUAL_REVIEW")
      break;
    await wait(100);
  }
  assert.equal((await db.task.findUniqueOrThrow({ where: { id: interrupted.id } })).status, "MANUAL_REVIEW");
  assert(!runCount.has(interrupted.id));
  await Promise.all(workers.splice(0).map((w) => w.close()));
  console.log("Crashed worker recovered without replaying the write.");
  process.env.ADSPOWER_POOL_IDS = key;
  const a = new BrowserPool(redis),
    b = new BrowserPool(redis);
  const id = await a.acquire("a", 300);
  await redis.del("gfa:pool:profile:" + id);
  await b.acquire("b", 300);
  let closes = 0;
  const api = {
    closeProfile: async () => {
      closes++;
    },
  };
  await a.closeOwned(id, "a", api);
  await a.release(id, "a");
  assert.equal(closes, 0);
  assert.equal(await b.freeCount(), 0);
  await b.closeOwned(id, "b", api);
  await b.release(id, "b");
  assert.equal(closes, 1);
  console.log("Two workers claimed duplicate deliveries once. Expired owner fenced.");
  const attempts = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) =>
      db.task.create({ data: { ...payload, type: "AGENT_MIGRATE", seatEmail: key + i + "@example.org" } }),
    ),
  );
  const ok = attempts.filter((a) => a.status === "fulfilled").map((a) => a.value);
  assert.equal(ok.length, 2);
  await db.familyGroup.update({ where: { id: g.id }, data: { availableSlots: 5, lastSyncedAt: new Date() } });
  assert.equal((await db.familyGroup.findUniqueOrThrow({ where: { id: g.id } })).availableSlots, 3);
  await db.task.updateMany({ where: { id: { in: ok.map((t) => t.id) } }, data: { status: "CANCELLED" } });
  assert.equal((await db.familyGroup.findUniqueOrThrow({ where: { id: g.id } })).availableSlots, 5);
  const {FamilyGroupService}=app("./dist/google-family/family-group/family-group.service");
  const family=new FamilyGroupService(db,q,q,q,q,q);
  const source=await makeGroup("source");
  const email=key+"-move@example.org";
  await db.familyMember.create({data:{familyGroupId:source.id,email,role:"member",status:"ACTIVE"}});
  const request={sourceGroupId:source.id,targetGroupId:g.id,memberEmails:[email]};
  await db.familyGroup.update({where:{id:g.id},data:{availableSlots:0}});
  await assert.rejects(family.createTransfer(request));
  assert.equal(await db.transferBatch.count({where:{sourceGroupId:source.id}}),0);
  await db.familyGroup.update({where:{id:g.id},data:{availableSlots:5}});
  const transfer=await family.createTransfer(request);
  const moveId=transfer.removeTaskIds[0];
  await service.controlBatch(transfer.batchId,"pause");
  await service.controlBatch(transfer.batchId,"resume");
  const {execution}=require("../apps/worker/src/lease.ts");
  const {TaskLogger}=require("../apps/worker/src/task-logger.ts");
  const log=new TaskLogger(db,moveId,"test");
  await db.task.update({where:{id:moveId},data:{status:"RUNNING",attempt:1,leaseId:"winner",leaseUntil:new Date(Date.now()+30000)}});
  await assert.rejects(execution.run({id:moveId,leaseId:"loser"},()=>log.updateStatus("SUCCESS")));
  await db.task.update({where:{id:moveId},data:{stage:"invite"}});
  await execution.run({id:moveId,leaseId:"winner"},()=>log.updateStatus("INVITE_SENT"));
  const details=await service.findOne(moveId);
  assert.equal(details.leaseId,null);
  assert.deepEqual(details.executions[0].steps.map(s=>s.stage),["check","invite"]);
  assert(details.executions[0].steps.every(s=>s.finishedAt));
  assert.equal((await family.getTransferStatus(transfer.batchId)).phase,"COMPLETED");
  await db.familyGroup.update({where:{id:source.id},data:{memberCount:1,availableSlots:0,maxMembers:1}});
  const exchange=await db.task.create({data:{type:"REPLACE_MEMBER",familyGroupId:source.id,seatEmail:"new-"+email,replacesEmail:email}});
  await assert.rejects(db.task.create({data:{type:"AGENT_REPLACE",familyGroupId:source.id,seatEmail:"second-"+email,replacesEmail:email}}));
  await db.familyMember.updateMany({where:{familyGroupId:source.id},data:{status:"REMOVED"}});
  await db.familyGroup.update({where:{id:source.id},data:{availableSlots:1,memberCount:0}});
  assert.equal((await db.familyGroup.findUniqueOrThrow({where:{id:source.id}})).availableSlots,0);
  await service.cancel(exchange.id);
  assert.equal((await db.familyGroup.findUniqueOrThrow({where:{id:source.id}})).availableSlots,1);
  console.log("Transfer rollback, step history, lease fencing and exchange reservation verified.");
  const child = await db.agentAccount.create({
    data: { loginEmail: key + "-child@example.org", loginPassword: "fixture" },
  });
  const agents = Object.assign(Object.create(AgentAccountService.prototype), {
    prisma: db,
    automationQueue: q,
    readVerificationStore: () => ({}),
  });
  const plan = await agents.childBatch([child.id], g.id, false);
  const result = await agents.childBatch([child.id], g.id, false, plan.revision);
  const t = await db.task.findFirstOrThrow({ where: { batchId: result.batchId } });
  const job = await q.getJob("automation-" + t.id);
  assert(job && !JSON.stringify(job.data).includes("fixture"));
  await job.remove();
  await db.task.update({
    where: { id: t.id },
    data: { status: "MANUAL_REVIEW", stage: "accept", lastErrorCode: "STEP_UNCONFIRMED" },
  });
  assert.equal((await service.controlBatch(result.batchId,"continue",[t.id])).changed,1);
  const listing = await service.findAll({ grouped: true, search: child.loginEmail.toUpperCase() });
  assert.equal(listing.total, 1);
  assert.equal(listing.items[0].stage, "accept");
  assert.equal(listing.counts.active, 1);
  assert.equal((await service.controlBatch(result.batchId,"cancel")).changed,1);
  assert.equal((await service.findAll({ grouped: true, search: result.batchId })).counts.cancelled, 1);
  console.log("Concurrent admission, refresh, resume, search and cancellation verified.");
  const mixed = await makeGroup("mixed");
  await db.familyGroup.update({where:{id:mixed.id},data:{lastSyncedAt:new Date(),availableSlots:5}});
  const outside = key+"-external@example.org";
  const invitation = await family.bulkInvite(mixed.id,[child.loginEmail.toUpperCase(),outside],14);
  assert.deepEqual(invitation.autoJoin,[child.loginEmail]);
  const join = await db.task.findFirstOrThrow({where:{familyGroupId:mixed.id,type:"ACCEPT_INVITE"}});
  assert.equal(JSON.parse(join.payload).childAccountId,child.id);
  assert.equal((await q.getJob("automation-"+join.id)).data.action,"family-join");
  assert.equal(await db.task.count({where:{familyGroupId:mixed.id,type:"INVITE_MEMBER",seatEmail:outside}}),1);
  const prior = key+"-old@example.org";
  await db.familyMember.create({data:{familyGroupId:mixed.id,email:prior,role:"member",status:"ACTIVE"}});
  await assert.rejects(family.replaceMember(mixed.id,prior,child.loginEmail,child.id));
  await service.cancel(join.id);
  await assert.rejects(family.replaceMember(mixed.id,prior,child.loginEmail,"changed-id"));
  const swapped = await family.replaceMember(mixed.id,prior,child.loginEmail,child.id);
  const swap = await db.task.findUniqueOrThrow({where:{id:swapped.taskId}});
  assert.equal(swap.source,"console-family");
  assert.equal(JSON.parse(swap.payload).childAccountId,child.id);
  assert.equal((await q.getJob(swap.id)).data.action,"admin-replace");
  assert.equal((await db.agentAccount.findUniqueOrThrow({where:{id:child.id}})).lastTaskId,swap.id);
  console.log("Mixed invitations and managed replacement routing verified.");
  const unhealthy = await db.agentAccount.create({data:{loginEmail:prior,loginPassword:"fixture",
    health:{google:"OK",antigravity:"DISABLED",checkedAt:new Date().toISOString(),blocked:true}}});
  const affected=(await family.findAll()).filter(x=>x.childIssues.some(i=>i.email===prior));
  assert.deepEqual(affected.map(x=>x.id),[mixed.id]);
  assert.equal(affected[0].childIssues[0].issue,"Antigravity 已停用");
  const refreshed=await db.agentAccount.update({where:{id:unhealthy.id},data:{refreshToken:"new-fixture"}});
  assert.equal(refreshed.health,null);
  console.log("Active group health badge and token replacement verified.");
  process.env.GFA_PROXY_URL = "socks5://127.0.0.1:1";
  await service.proxyCheck();
  await service.proxyCheck();
  assert.equal((await service.runtime()).paused, true);
  await redis.del("gfa:proxy:hold");
  console.log("Two failed proxy checks stopped dispatch.");
}
run()
  .catch((e) => {
    console.error(
      e.message.slice(-450),
      e.stack
        ?.split("\n")
        .filter((s) => s.includes("test-family-runtime"))
        .join(" "),
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.all(workers.map((w) => w.close()));
    await q.close();
    await db.$disconnect();
  });
