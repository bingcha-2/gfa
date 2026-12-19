import { expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { scrapeSubscriptionInfo } from "../scrape-subscription";

function pageWith(...texts: string[]) {
  let reads = 0;
  return {
    goto: vi.fn(),
    waitForTimeout: vi.fn(),
    evaluate: vi.fn(async () => texts[Math.min(reads++, texts.length - 1)]),
  } as unknown as Page;
}

it("waits past navigation labels for the real Ultra subscription", async () => {
  const page = pageWith("Wallet & subscriptions", "Google One\nGoogle AI Ultra (30 TB)\nRenews on Apr 28, 2099");
  expect(await scrapeSubscriptionInfo(page)).toMatchObject({ status: "ACTIVE", planName: "Google AI Ultra (30 TB)" });
  expect(page.evaluate).toHaveBeenCalledTimes(2);
});

it("recognizes the current free plan without mistaking an upgrade offer for a subscription", async () => {
  const page = pageWith("Google One", "Your current plan\n15 GB\nGoogle AI Ultra (30 TB)");
  expect(await scrapeSubscriptionInfo(page)).toMatchObject({ planName: "免费版 15 GB" });
});

it("leaves the subscription unchanged when neither page has a usable result", async () => {
  expect(await scrapeSubscriptionInfo(pageWith("Google One", "Loading"))).toBeNull();
});

it("keeps the standalone Ultra badge without storage, renewal or a billing verdict", async () => {
  const page = pageWith("Google AI Ultra plan\nGoogle AI Ultra plan\nWallet & subscriptions\nPersonal info\nDec 12, 2026");
  expect(await scrapeSubscriptionInfo(page)).toEqual({ planName: "Google AI Ultra", expiresAt: null, status: null });
});

it("retains a named current plan on Google One without a renewal date", async () => {
  expect(await scrapeSubscriptionInfo(pageWith("Google One", "Your current plan\nGoogle AI Ultra")))
    .toEqual({ planName: "Google AI Ultra", expiresAt: null, status: null });
});

it("ignores an upgrade offer in the wallet", async () => {
  expect(await scrapeSubscriptionInfo(pageWith("Upgrade to Google AI Ultra plan", "Loading"))).toBeNull();
});
