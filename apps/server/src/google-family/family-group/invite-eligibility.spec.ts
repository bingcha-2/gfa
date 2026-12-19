import { expect, it } from "vitest";
import { automaticFamilyWhere, manualFamilyWhere, invitationBlock } from "./invite-eligibility";

it.each([null, "SUBSCRIPTION_SUSPENDED", "SUBSCRIPTION_EXPIRED"])("allows family invitations regardless of %s", syncError => {
  const account = { status: "HEALTHY", syncError };
  expect(invitationBlock("ACTIVE", account)).toBeNull();
  expect(invitationBlock("MANUAL_ONLY", account)).toBeNull();
  expect(invitationBlock("DISABLED", account)).toBeTruthy();
});
it.each(["INVITE_COOLDOWN", "PASSWORD_ERROR", "CAPTCHA_REQUIRED"])("blocks %s", syncError => {
  expect(invitationBlock("ACTIVE", { status: "HEALTHY", syncError })).toBeTruthy();
});
it("rejects unhealthy and archived accounts and excludes manual and full groups from automatic placement", () => {
  expect(invitationBlock("ACTIVE", {status: "RISKY", syncError: null})).toBeTruthy();
  expect(invitationBlock("ACTIVE", {status: "HEALTHY", syncError: null, archivedAt: new Date()})).toBe("母号已归档");
  expect(automaticFamilyWhere).toMatchObject({status: "ACTIVE", availableSlots: {gt: 0}, account: {archivedAt: null, status: "HEALTHY"}});
  expect(automaticFamilyWhere.account).not.toHaveProperty("subscriptionStatus");
});
it("allows manual-only groups only when choosing a target", () => {
  expect(manualFamilyWhere.status.in).toContain("MANUAL_ONLY");
  expect(manualFamilyWhere.status.in).not.toContain("DISABLED");
  expect(automaticFamilyWhere.status).toBe("ACTIVE");
});
