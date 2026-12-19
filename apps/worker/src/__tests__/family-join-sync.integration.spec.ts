import { beforeEach, afterAll, expect, it, vi } from "vitest";
import { cleanDb, createTestAccount, createTestFamilyGroup, createTestTask, disconnectDb, getPrisma } from "./helpers";
import { alignChildAccounts, checkJoinRoster, scheduleJoinSync } from "../family-join-sync";
import { TaskLogger } from "../task-logger";
import { dedupeAndUpdateGroupCounts } from "../processors/sync.processor";

const db = getPrisma();
beforeEach(cleanDb);
afterAll(disconnectDb);

async function fixture() {
  const owner = await createTestAccount();
  const group = await createTestFamilyGroup(owner.id);
  const join = await createTestTask("ACCEPT_INVITE", { familyGroupId: group.id, accountId: owner.id, status: "SUCCESS" });
  await db.task.update({ where: {id:join.id}, data: {source:"console-family"} });
  const child = await db.agentAccount.create({data:{loginEmail:"Child@example.com", loginPassword:"fake",lastTaskId:join.id}});
  return {owner, group, join, child, logger:new TaskLogger(db,join.id,"test")};
}

it("schedules a separate read-only job, then aligns both sides exactly once", async () => {
  const { owner, group, child, join, logger } = await fixture();
  const queue = {add: vi.fn()};
  await scheduleJoinSync(db, queue as any, logger);
  await scheduleJoinSync(db, queue as any, logger);
  const taskId = "join-sync-" + join.id;
  expect(await db.task.count({where:{type:"SYNC_FAMILY_GROUP"}})).toBe(1);
  expect(queue.add).toHaveBeenCalledWith("SYNC_FAMILY_GROUP", {
    taskId, readOnly:true, accountId:owner.id, familyGroupId:group.id,
  }, expect.objectContaining({jobId:taskId}));
  const roster = [{email:"child@example.com",displayName:"Child",googleMemberId:"123",role:"member",isPending:false}];
  for (let i=0;i<2;i++) {
    await dedupeAndUpdateGroupCounts(db,group.id,roster,4,logger);
    await checkJoinRoster(db,taskId,await alignChildAccounts(db,group.id));
  }
  expect(await db.familyGroup.findUnique({where:{id:group.id}})).toMatchObject({memberCount:1,availableSlots:4});
  expect(await db.agentAccount.findUnique({where:{id:child.id}})).toMatchObject({
    status:"IN_GROUP",familyGroupId:group.id,motherGroupId:group.id,motherAccountId:owner.id,
  });
});

it("keeps an accepted invitation separate from an unavailable sync queue", async () => {
  const { logger, join } = await fixture();
  await scheduleJoinSync(db,{add:vi.fn().mockRejectedValue(new Error("offline"))} as any, logger);
  expect((await db.task.findUniqueOrThrow({where:{id:join.id}})).status).toBe("SUCCESS");
  expect((await db.task.findUniqueOrThrow({where:{id:"join-sync-"+join.id}})).lastErrorCode).toBe("SYNC_QUEUE_FAILED");
});

it("waits for active membership and refuses ambiguous matches", async () => {
  const { group, child, join } = await fixture();
  const m = await db.familyMember.create({data:{familyGroupId:group.id,email:child.loginEmail,role:"member",status:"PENDING"}});
  await expect(checkJoinRoster(db,"join-sync-"+join.id,await alignChildAccounts(db,group.id))).rejects.toThrow("JOIN_NOT_VISIBLE");
  const other = await createTestAccount({loginEmail:"other@example.com", adspowerProfileId:"other"});
  const second = await createTestFamilyGroup(other.id);
  await db.familyMember.update({where:{id:m.id},data:{status:"ACTIVE"}});
  await db.familyMember.create({data:{familyGroupId:second.id,email:child.loginEmail.toLowerCase(),role:"member"}});
  expect(await alignChildAccounts(db,group.id)).toEqual([]);
  expect((await db.agentAccount.findUniqueOrThrow({where:{id:child.id}})).status).toBe("REGISTERED");
});

it("preserves uploaded status when refreshing membership links", async () => {
  const { group, child } = await fixture();
  await db.agentAccount.update({where:{id:child.id},data:{status:"UPLOADED"}});
  await db.familyMember.create({data:{familyGroupId:group.id,email:child.loginEmail,role:"member"}});
  await alignChildAccounts(db,group.id);
  expect(await db.agentAccount.findUnique({where:{id:child.id}})).toMatchObject({status:"UPLOADED",familyGroupId:group.id});
});

it.each([["IN_GROUP",null,"REGISTERED"],["IN_GROUP","fixture","PHONE_VERIFIED"],["UPLOADED",null,"UPLOADED"]] as const)("clears confirmed removed links without losing token or pool state %s / %s",async(status,refreshToken,expected)=>{
 const {group,child,owner}=await fixture();
 await db.agentAccount.update({where:{id:child.id},data:{status,refreshToken,familyGroupId:group.id,motherGroupId:group.id,motherAccountId:owner.id}});
 await db.familyMember.create({data:{familyGroupId:group.id,email:child.loginEmail.toLowerCase(),role:"member",status:"REMOVED"}});
 await alignChildAccounts(db,group.id);
 await alignChildAccounts(db,group.id);
 expect(await db.agentAccount.findUniqueOrThrow({where:{id:child.id}})).toMatchObject({status:expected,refreshToken,familyGroupId:null,motherGroupId:null,motherAccountId:null});
});
it("does not detach an unresolved identity",async()=>{
 const {group,child,owner}=await fixture();
 await db.agentAccount.update({where:{id:child.id},data:{status:"IN_GROUP",familyGroupId:group.id,motherGroupId:group.id,motherAccountId:owner.id}});
 await db.familyMember.createMany({data:[{familyGroupId:group.id,email:child.loginEmail,role:"member",status:"REMOVED"},{familyGroupId:group.id,email:"pending-456@gaia.unknown",role:"member",status:"ACTIVE"}]});
 await alignChildAccounts(db,group.id);
 expect((await db.agentAccount.findUniqueOrThrow({where:{id:child.id}})).motherGroupId).toBe(group.id);
});
