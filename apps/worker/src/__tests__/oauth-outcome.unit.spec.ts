import { expect, it } from "vitest";
import { oauthOutcome } from "../oauth-outcome";

it("requires review even after an external service reported success", () => {
  const result = oauthOutcome({ needsVerification: true });
  expect(result.review?.code).toBe("VERIFICATION_REQUIRED");
  expect(result.accountStatus("REGISTERED")).toBe("REGISTERED");
  expect(result.accountStatus("PHONE_VERIFIED")).toBe("REGISTERED");
  for (const state of ["IN_GROUP", "UPLOADED", "REMOVED"] as const)
    expect(result.accountStatus(state)).toBe(state);
});

it("preserves age review priority", () => {
  const result = oauthOutcome({ needsVerification: true, hasRestrictedAge: true });
  expect(result.review?.code).toBe("RESTRICTED_AGE");
  expect(result.accountStatus("REGISTERED")).toBe("REGISTERED");
});

it("allows promotion after a clear probe", () => {
  const result = oauthOutcome({ needsVerification: false });
  expect(result.review).toBeUndefined();
  expect(result.accountStatus("REGISTERED")).toBe("PHONE_VERIFIED");
});
