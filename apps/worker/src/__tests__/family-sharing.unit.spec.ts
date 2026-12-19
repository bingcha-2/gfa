import { expect, it, vi } from "vitest";
import { ensureGoogleOneSharing } from "../ensure-google-one-sharing";

it.each([
  { initial: true, saved: true, clicks: 0 },
  { initial: false, saved: true, clicks: 1 },
  { initial: false, saved: false, clicks: 1 },
])("checks persisted sharing %o", async ({ initial, saved, clicks }) => {
  let checked = initial;
  const click = vi.fn(() => { checked = true; });
  const toggle = {
    first: () => toggle, waitFor: async () => {}, count: async () => 1,
    getAttribute: async () => String(checked),
    evaluate: async (fn: Function) => fn({getAttribute: () => String(checked), click}),
    isVisible: async () => false,
  };
  const page = {
    goto: vi.fn(), url: () => "https://one.google.com/u/0/settings",
    waitForTimeout: vi.fn(), waitForLoadState: async () => {},
    locator: (selector: string) => selector.includes("SignOutOptions")
      ? { getAttribute: async () => "Google (owner@example.com)" } : toggle,
    reload: vi.fn(async () => { checked = saved; }),
  };
  const result = await ensureGoogleOneSharing(page as any, {log:vi.fn()} as any, "owner@example.com");
  expect(click).toHaveBeenCalledTimes(clicks);
  expect(page.reload).toHaveBeenCalledTimes(clicks);
  expect(result.alreadyEnabled || result.activated).toBe(saved);
});
