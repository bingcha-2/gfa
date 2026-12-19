import { expect, it } from "vitest";
import { rosterSummary } from "./roster";

const group = {
  status: "MANUAL_ONLY", lastSyncedAt: new Date(),
  account: { loginEmail: "owner@example.com", status: "HEALTHY", syncError: null },
  members: [
    { role: "member", email: "OWNER@example.com", status: "ACTIVE" },
    { role: "OWNER", email: "manager@example.com", status: "ACTIVE" },
    { role: "member", email: "removed@example.com", status: "REMOVED" },
    { role: "member", email: "invite@example.com", status: "PENDING" },
  ],
};
it("does not count the mother, removed members or pending invitations as joined children", () => {
  expect(rosterSummary(group)).toEqual({ rosterState: "empty", childCount: 0, pendingChildCount: 1, childEmails: ["invite@example.com"] });
});
it("counts joined children once, even with an older pending record", () => {
  const joined = { role: "member", email: "INVITE@example.com", status: "ACTIVE" };
  expect(rosterSummary({...group, members: [...group.members, joined, joined]})).toMatchObject({ rosterState: "occupied", childCount: 1, pendingChildCount: 0 });
});
it("keeps unsynced and risky groups out of the empty group count", () => {
  expect(rosterSummary({...group, lastSyncedAt: null}).rosterState).toBe("unknown");
  expect(rosterSummary({...group, account: {...group.account, status: "RISKY"}}).rosterState).toBe("unknown");
});
