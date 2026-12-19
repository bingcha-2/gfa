import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("playwright", () => ({ chromium: { connectOverCDP: mocks.connect } }));
import { WorkerBrowser } from "../browser-context";

let context: any;
let page: any;
let extra: any;
let remote: any;
beforeEach(() => {
  page = { goto: vi.fn().mockResolvedValue(undefined), evaluate: vi.fn().mockResolvedValue(undefined) };
  extra = { close: vi.fn().mockResolvedValue(undefined) };
  context = { pages: () => [page, extra], clearCookies: vi.fn().mockResolvedValue(undefined) };
  remote = { contexts: () => [context], close: vi.fn().mockResolvedValue(undefined) };
  mocks.connect.mockResolvedValue(remote);
});

describe("AdsPower session and manual challenge preservation", () => {
  it("preserves the selected profile's signed-in state when explicitly requested", async () => {
    const browser = new WorkerBrowser();
    expect(await browser.connect("ws://test", { preserveSession: true })).toBe(page);
    expect(context.clearCookies).not.toHaveBeenCalled();
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
  });
  it("retains clean-slate behavior for existing processors", async () => {
    await new WorkerBrowser().connect("ws://test");
    expect(context.clearCookies).toHaveBeenCalledOnce();
    expect(page.evaluate).toHaveBeenCalledOnce();
  });
  it("disconnects without blanking or closing manual-verification pages", async () => {
    const browser = new WorkerBrowser();
    await browser.connect("ws://test", { preserveSession: true });
    await browser.disconnect({ preservePages: true });
    expect(page.goto).not.toHaveBeenCalled();
    expect(extra.close).not.toHaveBeenCalled();
    expect(remote.close).toHaveBeenCalledOnce();
  });
  it("retains tab cleanup by default", async () => {
    const browser = new WorkerBrowser();
    await browser.connect("ws://test", { preserveSession: true });
    await browser.disconnect();
    expect(page.goto).toHaveBeenCalledWith("about:blank", expect.any(Object));
    expect(extra.close).toHaveBeenCalledOnce();
  });
});
