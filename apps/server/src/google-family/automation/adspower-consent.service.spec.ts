import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdsPowerConsentService } from "./adspower-consent.service";
import { openConsentBrowser } from "./consent-browser";

vi.mock("./consent-browser", () => ({ openConsentBrowser: vi.fn() }));
const redirect = "http://localhost:1456/auth/callback";
const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?" +
  new URLSearchParams({ redirect_uri: redirect, state: "valid" });
const cleanup = vi.fn(async () => {});
const consent = {
  start: vi.fn(async () => ({ authUrl, loginId: "session" })),
  finish: vi.fn(async () => ({ saved: true })),
  cancel: vi.fn(),
};
let service: AdsPowerConsentService;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(openConsentBrowser).mockResolvedValue({ cleanup, stage: async () => "password" as const });
  service = new AdsPowerConsentService(consent as any);
});
afterEach(() => service.onModuleDestroy());

const request = (params: string) => fetch(redirect + "?" + params, { headers: { connection: "close" } });
const status = () => service.status("admin", "child", "session");

it("rejects unrelated sessions and accepts a matching loopback callback exactly once", async () => {
  expect(await service.start("admin", "child")).toEqual({ loginId: "session" });
  expect(openConsentBrowser).toHaveBeenCalledWith(authUrl);
  expect(() => service.status("other", "child", "session")).toThrow();
  await expect(service.start("admin", "child")).rejects.toThrow();
  expect((await request("state=wrong&code=test")).status).toBe(400);
  expect((await request("state=valid&code=test&code=second")).status).toBe(400);
  expect(consent.finish).not.toHaveBeenCalled();
  expect((await request("state=valid&code=test")).ok).toBe(true);
  expect(status().status).toBe("saved");
  expect(consent.finish).toHaveBeenCalledTimes(1);
  expect(cleanup).toHaveBeenCalledTimes(1);
});

it("cleans up on denial without attempting to save", async () => {
  await service.start("admin", "child");
  await request("state=valid&error=access_denied");
  expect(status().status).toBe("failed");
  expect(consent.finish).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
});

it("allows cancellation only by the session owner", async () => {
  await service.start("admin", "child");
  expect(() => service.status("admin", "other", "session", true)).toThrow();
  expect(status().status).toBe("pending");
  expect(await service.progress("admin", "child", "session")).toMatchObject({ status: "pending", stage: "password", remainingSeconds: expect.any(Number) });
  service.status("admin", "child", "session", true);
  expect(cleanup).toHaveBeenCalledOnce();
});

it("releases the listener on startup failure", async () => {
  vi.mocked(openConsentBrowser).mockRejectedValueOnce(new Error("unavailable"));
  await expect(service.start("admin", "child")).rejects.toThrow();
  await service.start("admin", "child");
  expect(status().status).toBe("pending");
});

it("forwards the child's sticky proxy session to AdsPower consent browser", async () => {
  consent.start.mockResolvedValueOnce({ authUrl, loginId: "session", proxySession: "abc123def456" } as any);
  await service.start("admin", "child");
  expect(openConsentBrowser).toHaveBeenCalledWith(authUrl, "abc123def456");
});

it("times out an abandoned session and cleans up", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await service.start("admin", "child");
    await vi.advanceTimersByTimeAsync(300001);
    expect(status().status).toBe("failed");
    expect(cleanup).toHaveBeenCalledOnce();
    expect(consent.finish).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
