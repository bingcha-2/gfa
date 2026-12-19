import { expect, it, vi } from "vitest";
import { isSubscriptionSyncTime, SchedulerService } from "./scheduler.service";

const config = {
  id: "healthy-ultra", syncEnabled: true, staleSyncThresholdMinutes: 180,
  accountCooldownMinutes: 180, maxAccountsPerRun: 1, runWindowStart: "00:00", runWindowEnd: "00:00",
};
const owner = {
  id: "owner", status: "HEALTHY", syncError: null, subscriptionPlan: "Google AI Ultra 30 TB",
  subscriptionStatus: "ACTIVE", subscriptionExpiresAt: null,
  familyGroups: [{id: "group", status: "MANUAL_ONLY", lastSyncedAt: new Date(Date.now()-180*60000)}],
};
function setup() {
  const account = { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() };
  const service = new SchedulerService({ account } as never, {} as never, {} as never);
  Object.assign(service, {redis: {pttl: vi.fn().mockResolvedValue(-2)}});
  return {account, service};
}
it("includes all current paid plans even if the prior slot finished late", async () => {
  const {service, account} = setup();
  expect(service["isInRunWindow"]("00:00", "00:00")).toBe(true);
  account.findMany.mockResolvedValue([
    owner, {...owner, status: "RISKY"}, {...owner, id:"pro", subscriptionPlan: "Pro"}, {...owner, subscriptionPlan:"免费版 15 GB"}, {...owner, subscriptionStatus:"UNKNOWN"},
    {...owner, subscriptionStatus: "SUSPENDED"}, {...owner, syncError:"PHONE_CHALLENGE"},
    {...owner, subscriptionExpiresAt: new Date(0)}, {...owner, id:"recent", familyGroups:[{lastSyncedAt:new Date(Date.now()-179*60000)}]},
  ]);
  expect(await service["selectCandidates"](config)).toEqual(["owner","pro","recent"]);
});
it("rechecks status and schedules read-only sync without removals", async () => {
  const {service, account} = setup();
  const enqueue = vi.fn().mockResolvedValue("SUCCESS");
  Object.assign(service, {createAndWaitForTask: enqueue});
  account.findUnique.mockResolvedValueOnce({...owner, status:"RISKY"}).mockResolvedValueOnce(owner);
  expect((await service["processAccount"]("owner", config)).syncTasks).toBe(0);
  expect((await service["processAccount"]("owner", config)).syncTasks).toBe(1);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0][3]).toMatchObject({ readOnly:true, familyGroupId:"group" });
  expect(account.update).toHaveBeenCalledTimes(1);
});

it("runs at five Beijing slots including 21:00 and never overnight", () => {
  const slots = [];
  for (let minute=0;minute<1440;minute++) {
    const now = new Date(Date.UTC(2026,11,16,-8,minute));
    if(isSubscriptionSyncTime(now)) slots.push(minute);
  }
  expect(slots).toEqual([540,720,900,1080,1260]);
});
