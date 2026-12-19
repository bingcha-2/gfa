import { expect, it, vi } from "vitest";
import { handleLoginResult, type HandleLoginResultContext } from "../handle-login-result";

it.each([
  [true, "VERIFICATION_STATUS_UNKNOWN"],
  [false, "ACCOUNT_RISKY"],
] as const)("reports timeout=%s without clearing the Google challenge", async (verificationTimedOut, code) => {
  const logger = { log: vi.fn(), updateStatus: vi.fn() };
  const prisma = { account: { update: vi.fn() }, familyGroup: { updateMany: vi.fn() } };
  const ctx = {
    verificationTimedOut, accountId: "test", logger, prisma,
    pool: { recordLoginFailure: vi.fn() },
  } as unknown as HandleLoginResultContext;
  await expect(handleLoginResult({
    success: false, reason: "PHONE_CHALLENGE", detail: "phone",
  }, ctx)).rejects.toThrow("MANUAL_REVIEW");
  expect(logger.updateStatus).toHaveBeenCalledWith("MANUAL_REVIEW", {
    code, message: verificationTimedOut ? expect.stringContaining("结果未知") : expect.stringContaining("登录失败"),
  });
  expect(prisma.familyGroup.updateMany).toHaveBeenCalledWith({
    where: { accountId: "test" }, data: { status: "MANUAL_ONLY" },
  });
});
