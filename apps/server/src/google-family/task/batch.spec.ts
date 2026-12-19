import { expect, it, vi } from "vitest";
import { TaskService } from "./task.service";

function fixture(){
  const group={id:"g",accountId:"m",account:{loginEmail:"m@test.com",status:"HEALTHY",syncError:null},status:"ACTIVE",lastSyncedAt:new Date(),
    members:["m","a","b","outside","manager"].map(id=>({id,email:id+"@test.com",role:id==="manager"?"manager":"member",status:"ACTIVE",updatedAt:new Date()}))};
  const create=vi.fn(async({data}:any)=>({id:"batch",tasks:data.tasks.create.map((t:any,i:number)=>({...t,id:String(i)}))}));
  const db={familyGroup:{findMany:vi.fn(async()=>[group])},agentAccount:{findMany:vi.fn(async()=>group.members.filter(m=>m.id!=="outside").map(m=>({loginEmail:m.email})))},operationBatch:{create}};
  const q={add:vi.fn()} as any;
  return {service:new TaskService(db as any,q,q,q,q,q),group,create,q};
}
it("previews only managed children and rejects a stale plan",async()=>{
  const {service,group,create}=fixture();
  const plan=await service.plan("leave",["g"]);
  if(!("targets" in plan)) throw Error();
  expect(plan.targets.map(t=>t.email)).toEqual(["a@test.com","b@test.com"]);
  group.members.splice(1,1);
  await expect(service.plan("leave",["g"],plan.revision)).rejects.toThrow("名单");
  expect(create).not.toHaveBeenCalled();
});
it("limits the batch to selected child emails and preserves actual status",async()=>{
  const {service,q}=fixture();
  const plan=await service.plan("leave",["g"],undefined,["a@test.com"]);
  if(!("targets" in plan))throw Error();
  await service.plan("leave",["g"],plan.revision,["a@test.com"]);
  expect(q.add).toHaveBeenCalledTimes(1);
  expect(q.add.mock.calls[0][1]).toMatchObject({memberEmail:"a@test.com",memberId:"a",originalMemberStatus:"ACTIVE"});
});
