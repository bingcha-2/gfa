import { expect, it, vi } from "vitest";
import { AccountService } from "./account.service";
import { jobBody } from "../task/runtime";

it.each(["single", "bulk", "skip", "duplicate"])("mother setup on %s import", async mode => {
  const loginEmail = "owner@example.com";
  const create = vi.fn(async () => ({id:"a"}));
  const db = {
    account: {
      create,
      findMany: async () => mode === "duplicate" ? [{loginEmail}] : [],
      findUnique: async () => ({familyGroups:[{id:"g"}]}),
    },
    task: {upsert: vi.fn(async ({ create }) => ({...create,id:"t",status:"PENDING"}))},
  };
  const queue = {add:vi.fn(async () => {})};
  const service = new AccountService(db as any, queue as any);
  if (mode === "single") await service.create({name:"owner",loginEmail,loginPassword:"sample-only"});
  else await service.bulkImport({lines:[loginEmail+"----sample-only"],setupFamily:mode==="skip"?false:undefined});
  expect(create).toHaveBeenCalledTimes(mode === "duplicate" ? 0 : 1);
  if (mode === "skip" || mode === "duplicate") {
    expect(queue.add).not.toHaveBeenCalled();
    expect(db.task.upsert).not.toHaveBeenCalled();
    return;
  }
  expect(queue.add).toHaveBeenCalledTimes(1);
  const task = await db.task.upsert.mock.results[0].value;
  expect(jobBody(task)).toMatchObject({taskId:"t",accountId:"a",familyGroupId:"g",readOnly:false});
  expect(jobBody({...task,payload:"{}"})).toMatchObject({readOnly:true});
});
