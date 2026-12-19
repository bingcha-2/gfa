import { expect, it } from "vitest";
import { currentFamilyUse } from "./roster";
const now = Date.UTC(2026, 11, 17);
const member = { role:"member", email:"child@example.org", status:"ACTIVE" };
const group = {
  status:"ACTIVE", lastSyncedAt:new Date(now),
  account:{loginEmail:"owner@example.org",status:"HEALTHY",syncError:null,
    subscriptionStatus:"ACTIVE",subscriptionExpiresAt:new Date(now+100000)},
  members:[member],
};
it("prioritizes active members over pending invitations, excluding the owner", () => {
  expect(currentFamilyUse(group,now).tier).toBe(2);
  expect(currentFamilyUse({...group,members:[{...member,status:"PENDING"}]},now).tier).toBe(1);
  expect(currentFamilyUse({...group,members:[{...member,email:group.account.loginEmail}]},now).frequent).toBe(false);
});
it("drops the tag when current eligibility changes without any task history", () => {
  expect(currentFamilyUse(group,now+100001).frequent).toBe(false);
  expect(currentFamilyUse({...group,lastSyncedAt:null},now).frequent).toBe(false);
  expect(currentFamilyUse({...group,account:{...group.account,status:"RISKY"}},now).frequent).toBe(false);
  expect(currentFamilyUse({...group,account:{...group.account,subscriptionStatus:"SUSPENDED"}},now).frequent).toBe(false);
});
