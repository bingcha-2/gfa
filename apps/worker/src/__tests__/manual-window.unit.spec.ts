import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultManualWaitMs, setTaskWindow } from "../manual-window";
import { waitForManualChallengeResolution } from "../gmail-login";

const captcha = "https://accounts.google.com/challenge/recaptcha";
function fixture() {
  const states: string[] = [];
  const cdp = {
    send: vi.fn(async (action, args) => {
      if (action === "Browser.getWindowForTarget") return {windowId:42, bounds:{windowState:states.at(-1) || "minimized"}};
      expect(args.windowId).toBe(42);
      states.push(args.bounds.windowState);
    }),
    detach: vi.fn(async () => {}),
  };
  const page = {
    isClosed: vi.fn(() => false), url: vi.fn(() => captcha),
    context: () => ({newCDPSession: async () => cdp}),
    bringToFront: vi.fn(async () => {}),
    waitForTimeout: vi.fn(async (ms: number) => vi.advanceTimersByTime(ms)),
    waitForLoadState: vi.fn(async () => {}),
  };
  const logger = {log: vi.fn(), checkCancelled: vi.fn()};
  const run = () => waitForManualChallengeResolution(page as any, logger as any, "CAPTCHA", captcha, 12000);
  return {states, page, logger, run, cdp};
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("GFA_MANUAL_WINDOW","1");
  vi.stubEnv("ADSPOWER_HEADLESS","0");
  vi.stubEnv("GFA_MANUAL_WAIT_MINUTES","5");
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

it("foregrounds only the task window until Google login is confirmed", async () => {
  const {states,page,run,cdp} = fixture();
  page.url.mockReturnValueOnce(captcha).mockReturnValueOnce("https://other.invalid/?next=myaccount.google.com").mockReturnValue("https://myaccount.google.com/");
  expect(await run()).toBe(true);
  expect(page.waitForTimeout).toHaveBeenCalledTimes(3);
  expect(page.bringToFront).toHaveBeenCalledOnce();
  expect(states).toEqual(["normal","minimized"]);
  expect(cdp.detach).toHaveBeenCalledTimes(2);
});
it("never assumes success on timeout", async () => {
  const {states,run}=fixture();
  expect(await run()).toBe(false);
  expect(states).toEqual(["normal","minimized"]);
});
it("releases focus on cancellation", async () => {
  const {logger,states,run}=fixture();
  logger.checkCancelled.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error("cancelled"));
  await expect(run()).rejects.toThrow("cancelled");
  expect(states).toEqual(["normal","minimized"]);
});
it("respects headless mode", async () => {
  const {page}=fixture();
  expect(defaultManualWaitMs()).toBe(300000);
  vi.stubEnv("ADSPOWER_HEADLESS","1");
  expect(defaultManualWaitMs()).toBe(0);
  expect(await setTaskWindow(page as any,"normal")).toBe(false);
  expect(page.bringToFront).not.toHaveBeenCalled();
});

it("hands the same window back for a second, manual phone check", async () => {
  const {page, logger, states} = fixture();
  page.url.mockReturnValue("https://myaccount.google.com/");
  for (const kind of ["CAPTCHA","PHONE_CHALLENGE"] as const) {
    expect(await waitForManualChallengeResolution(page as any, logger as any, kind, captcha, 12000)).toBe(true);
  }
  expect(logger.log).toHaveBeenCalledWith("WARN", expect.stringContaining("正在等你按 Google 提示用手机验证"));
  expect(states).toEqual(["normal","minimized","normal","minimized"]);
  expect(page.bringToFront).toHaveBeenCalledTimes(2);
});
