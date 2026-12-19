import { expect, it, vi } from "vitest";
import { dispatcher } from "../dispatch";
import { DelayedError } from "bullmq";
import { safeTaskText } from "@gfa/shared";

function fixture(status="PENDING",paused=false) {
  const task = {findUnique:vi.fn(async()=>({status,batch:{paused},attempt:0})),updateMany:vi.fn(async()=>({count:1}))};
  const job = {data:{taskId:"t",accountId:"a"},opts:{attempts:3,backoff:{type:"exponential",delay:30000}},
    attemptsMade:0,attemptsStarted:1,moveToDelayed:vi.fn()} as any;
  return {job,task,dispatch:dispatcher({task} as any,2,"w")};
}
it("does not start cancelled jobs or spend retries on a pause",async()=>{
  const run=vi.fn();
  const a=fixture("CANCELLED");
  await a.dispatch(a.job,run);
  const b=fixture("PENDING",true);
  await expect(b.dispatch(b.job,run)).rejects.toBeInstanceOf(DelayedError);
  expect(run).not.toHaveBeenCalled();
  expect(b.task.updateMany).not.toHaveBeenCalled();
});
it("isolates the same account across queues",async()=>{
  const {job,dispatch}=fixture();
  let release!:()=>void;
  const blocked=new Promise<void>(r=>release=r);
  const first=dispatch(job,()=>blocked);
  await expect(dispatch(job,async()=>{})).rejects.toBeInstanceOf(DelayedError);
  release();
  await first;
});
it("records retry time and clears the operation key after exhaustion",async()=>{
  const {job,task,dispatch}=fixture();
  const fail=async()=>{throw Error("transient")};
  await expect(dispatch(job,fail)).rejects.toThrow();
  expect(task.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({data:expect.objectContaining({status:"FAILED_RETRYABLE",retryAt:expect.any(Date)})}));
  job.attemptsMade=2;
  await expect(dispatch(job,fail)).rejects.toThrow();
  expect(task.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({data:expect.objectContaining({status:"FAILED_FINAL",operationKey:null,retryAt:null})}));
});
it("does not replay a stalled write",async()=>{
  const {job,task,dispatch}=fixture("RUNNING");
  job.attemptsStarted=2;
  const run=vi.fn();
  await dispatch(job,run);
  expect(run).not.toHaveBeenCalled();
  expect(task.updateMany).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({status:"MANUAL_REVIEW"})}));
});
it("redacts credentials and challenge parameters",()=>{
  expect(safeTaskText("https://test:private@host/path?key=private TOTP: private")).not.toContain("private");
});
it("defers a sibling already claimed by a shared browser and never replays an abandoned write",async()=>{
  const {job,task,dispatch}=fixture("RUNNING");
  const record={status:"RUNNING",workerId:"batch:w",attempt:1,batch:{paused:false},startedAt:new Date()};
  task.findUnique.mockResolvedValue(record);
  const run=vi.fn();
  await expect(dispatch(job,run)).rejects.toBeInstanceOf(DelayedError);
  expect(task.updateMany).not.toHaveBeenCalled();
  record.startedAt=new Date(0);
  await dispatch(job,run);
  expect(run).not.toHaveBeenCalled();
  expect(task.updateMany).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({status:"MANUAL_REVIEW"})}));
});
it("never treats repeated queue delays as loss of an active lease",async()=>{
 const {job,task,dispatch}=fixture("RUNNING");
 task.findUnique.mockResolvedValue({...await task.findUnique(),leaseUntil:new Date(Date.now()+30000)} as any);
 job.attemptsStarted=20;
 await expect(dispatch(job,vi.fn())).rejects.toBeInstanceOf(DelayedError);
 expect(task.updateMany).not.toHaveBeenCalled();
});
it("delays work without claiming it when AdsPower has no capacity",async()=>{
 const {task,job}=fixture();
 const run=vi.fn();
 await expect(dispatcher({task} as any,()=>0,"w")(job,run)).rejects.toBeInstanceOf(DelayedError);
 expect(task.updateMany).not.toHaveBeenCalled();
 expect(run).not.toHaveBeenCalled();
});
