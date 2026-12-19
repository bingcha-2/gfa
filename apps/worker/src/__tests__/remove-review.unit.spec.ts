import { afterEach, expect, it, vi } from "vitest";
import { WorkerBrowser } from "../browser-context";
import { processRemove } from "../processors/remove.processor";
import { postTaskSync } from "../post-task-sync";

vi.mock("../totp", () => ({ generateTOTP: () => "000000", currentTotpWindow: () => 2, lastUsedTotpWindow: () => 1, totpSecondsRemaining: () => 20, markTotpUsed: vi.fn() }));
vi.mock("../gmail-login", () => ({ gmailLogin: async () => ({ success: true }) }));
vi.mock("../empty-family", () => ({ sameAccount: async () => {} }));
vi.mock("../family-page-data", () => ({ memberDetailAddress: async () => null }));
vi.mock("../post-task-sync", () => ({ postTaskSync: vi.fn(async () => true) }));
vi.mock("../check-transfer-progress", () => ({ checkTransferBatchProgress: async () => {} }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const rejected = "https://accounts.google.com/v3/signin/rejected?continue=private";
const list = "https://myaccount.google.com/family/details";

function fixture(destination = list) {
  const email = "member@example.test";
  let url = list;
  let cancelled = false;
  const click = vi.fn(async () => { url = destination; });
  const confirm = vi.fn(async () => {});
  const press = vi.fn(async () => {});
  const page = {
    waitForURL: vi.fn(async () => {}),
    url: () => url,
    goto: vi.fn(async (target: string) => { url = target; }),
    waitForLoadState: vi.fn(async () => {}),
    waitForTimeout: vi.fn(async () => {}),
    evaluate: vi.fn().mockResolvedValueOnce([email]).mockResolvedValue(false),
    locator: (selector: string) => ({
      count: async () => selector.includes("Delete Family Group") ? 0 : 1,
      innerText: async () => email,
      locator: () => ({ count: async () => 0 }),
      first: () => ({ press, fill: async () => {}, isVisible: async () => true, waitFor: async () => {}, click }),
      last: () => ({ click: confirm }),
    }),
  };
  vi.spyOn(WorkerBrowser.prototype, "connect").mockResolvedValue(page as any);
  vi.spyOn(WorkerBrowser.prototype, "disconnect").mockResolvedValue();
  const updateMany = vi.fn(async (_args: { data: Record<string, unknown> }) => ({ count: 1 }));
  const prisma = {
    account: { findUnique: async () => ({ id: "a", loginEmail: "owner@example.test", loginPassword: "test", totpSecret: "ABCDEFGHIJKLMNOP" }) },
    familyMember: {
      findFirst: async () => ({ status: "ACTIVE", googleMemberId: "123" }),
      findMany: async () => [],
      findUnique: async () => ({ status: "REMOVED" }),
    },
    agentAccount: { updateMany: vi.fn() },
    taskLog: { create: vi.fn() },
    task: {
      updateMany,
      findUniqueOrThrow: async () => ({ status: "RUNNING" }),
      findUnique: async () => ({ status: "RUNNING", cancelRequested: cancelled }),
    },
  };
  const pool = {
    isLoginCoolingDown: async () => 0,
    acquireAndOpen: async () => ({ profileId: "p" }),
    startHeartbeat: () => () => {},
    setLastAccount: async () => {},
    closeOwned: vi.fn(async () => {}),
    release: async () => {},
    releaseAccount: async () => {},
  };
  const job = { data: { taskId: "t", familyGroupId: "g", memberEmail: email, accountId: "a" }, attemptsMade: 0 };
  const run = () => processRemove(job as any, { pool, prisma, workerId: "worker" } as any);
  const writes = () => updateMany.mock.calls.map(([args]) => args.data);
  return { run, page, press, click, confirm, writes, pool, prisma, cancel: () => { cancelled = true; } };
}

it.each(["immediate", "delayed"])("stops on an %s rejection without retrying or changing membership", async mode => {
  const f = fixture(rejected);
  if (mode === "delayed") {
    f.click.mockImplementationOnce(async () => {
      await f.page.goto("https://myaccount.google.com/family/member/g/123");
      f.page.waitForTimeout.mockImplementationOnce(() => f.page.goto(rejected));
    });
  }
  await f.run();
  expect(f.writes().map(w => w.status)).toEqual(["RUNNING", "MANUAL_REVIEW"]);
  expect(f.writes().at(-1)).toMatchObject({ lastErrorCode: "REMOVE_AUTH_REJECTED", retryAt: null, operationKey: null });
  expect(f.click).toHaveBeenCalledOnce();
  expect(postTaskSync).not.toHaveBeenCalled();
  expect(f.prisma.agentAccount.updateMany).not.toHaveBeenCalled();
  expect(JSON.stringify(f.prisma.taskLog.create.mock.calls)).not.toContain("private");
  expect(f.pool.closeOwned).toHaveBeenCalledOnce();
});

it("does not replay an ambiguous click", async () => {
  const f = fixture();
  f.click.mockRejectedValueOnce(Error("timeout"));
  await f.run();
  expect(f.writes().at(-1)).toMatchObject({ status: "MANUAL_REVIEW", lastErrorCode: "REMOVE_UNCONFIRMED" });
});

it("does not retry when the roster still shows the member", async () => {
  const f = fixture();
  f.page.evaluate.mockResolvedValue(true);
  await f.run();
  expect(f.writes().at(-1)).toMatchObject({ status: "MANUAL_REVIEW", lastErrorCode: "REMOVE_UNCONFIRMED" });
});

it("honors cancellation during confirmation", async () => {
  const f = fixture();
  f.click.mockImplementationOnce(async () => f.cancel());
  await expect(f.run()).rejects.toThrow("任务已取消");
  expect(f.writes().at(-1)).toMatchObject({ status: "CANCELLED", retryAt: null });
});

it("still retries a transient failure before any click", async () => {
  const f = fixture();
  f.page.goto.mockRejectedValueOnce(Error("timeout"));
  await expect(f.run()).rejects.toThrow("timeout");
  expect(f.click).not.toHaveBeenCalled();
  expect(f.writes().at(-1)?.status).toBe("FAILED_RETRYABLE");
});

it("keeps success when the roster confirms removal", async () => {
  const f = fixture();
  await f.run();
  expect(postTaskSync).toHaveBeenCalledOnce();
  expect(f.writes().at(-1)?.status).toBe("SUCCESS");
});

it("does not click the confirmation again after a timeout", async () => {
  const f = fixture("https://myaccount.google.com/family/remove/g/123");
  f.confirm.mockRejectedValueOnce(Error("timeout"));
  await f.run();
  expect(f.confirm).toHaveBeenCalledOnce();
  expect(f.writes().at(-1)).toMatchObject({ status: "MANUAL_REVIEW", lastErrorCode: "REMOVE_UNCONFIRMED" });
});

it("waits through slow redirects and confirms only the verified member", async () => {
  const f = fixture("https://myaccount.google.com/family/member/g/123");
  let ticks = 0;
  f.page.waitForTimeout.mockImplementation(async () => {
    ticks++;
    if (ticks === 13) await f.page.goto("https://accounts.google.com/signin/challenge/pwd");
    if (ticks === 35) await f.page.goto("https://accounts.google.com/signin/challenge/totp");
    if (ticks === 56) await f.page.goto("https://myaccount.google.com/family/remove/g/123");
  });
  f.confirm.mockImplementationOnce(() => f.page.goto(list));
  await f.run();
  expect(f.click).toHaveBeenCalledOnce();
  expect(f.press).toHaveBeenCalledTimes(2);
  expect(f.confirm).toHaveBeenCalledOnce();
  expect(f.writes().at(-1)?.status).toBe("SUCCESS");
});

it("stops if the final page refers to another member", async () => {
  const f = fixture("https://myaccount.google.com/family/remove/g/456");
  await f.run();
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.writes().at(-1)?.status).toBe("MANUAL_REVIEW");
});

it("does not resubmit a stalled verification or infer success from a challenge page", async () => {
  const f = fixture("https://accounts.google.com/signin/challenge/totp?continue=private");
  await f.run();
  expect(f.press).toHaveBeenCalledOnce();
  expect(f.confirm).not.toHaveBeenCalled();
  expect(postTaskSync).not.toHaveBeenCalled();
  expect(f.writes().at(-1)).toMatchObject({ status: "MANUAL_REVIEW", lastErrorCode: "REMOVE_UNCONFIRMED" });
  expect(JSON.stringify(f.prisma.taskLog.create.mock.calls)).not.toContain("private");
});
