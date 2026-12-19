import { describe, expect, it, vi } from "vitest";
import {
  isQrSwitchCandidateUrl,
  trySwitchToQrChallenge,
} from "../google-qr-challenge";

function buildClickLocator(click = vi.fn().mockResolvedValue(undefined)) {
  const loc: any = {
    first: () => loc,
    waitFor: vi.fn().mockResolvedValue(undefined),
    click,
    evaluate: vi.fn().mockResolvedValue(undefined),
    isVisible: vi.fn().mockResolvedValue(true),
    allInnerTexts: vi.fn().mockResolvedValue([]),
  };
  return loc;
}

function buildMissingLocator() {
  const loc: any = {
    first: () => loc,
    waitFor: vi.fn().mockRejectedValue(new Error("not visible")),
    click: vi.fn().mockRejectedValue(new Error("not visible")),
    evaluate: vi.fn().mockRejectedValue(new Error("not visible")),
    isVisible: vi.fn().mockResolvedValue(false),
    allInnerTexts: vi.fn().mockResolvedValue([]),
  };
  return loc;
}

function buildPage(opts: {
  url: string;
  visibleFragments?: string[];
  evaluateResults?: unknown[];
  clickSpy?: any;
}) {
  const visible = opts.visibleFragments ?? [];
  const results = [...(opts.evaluateResults ?? [])];
  const locators = new Map<string, any>();
  const page: any = {
    url: vi.fn(() => opts.url),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    waitForURL: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn(async () => (results.length ? results.shift() : "")),
    screenshot: vi.fn().mockResolvedValue(Buffer.from("")),
    locator: vi.fn((selector: string) => {
      const matched = visible.some((frag) => selector.includes(frag));
      if (!matched) return buildMissingLocator();
      if (!locators.has(selector)) locators.set(selector, buildClickLocator(opts.clickSpy));
      return locators.get(selector);
    }),
  };
  return page;
}

describe("isQrSwitchCandidateUrl", () => {
  it("matches Google verification challenge pages like /challenge/ipe/verify", () => {
    expect(isQrSwitchCandidateUrl("https://accounts.google.com/v3/signin/challenge/ipe/verify?foo=1")).toBe(true);
    expect(isQrSwitchCandidateUrl("https://accounts.google.com/v3/signin/challenge/dp")).toBe(true);
    expect(isQrSwitchCandidateUrl("https://accounts.google.com/v3/signin/challenge/sk")).toBe(true);
  });

  it("excludes selection, totp, password, captcha and other hosts", () => {
    expect(isQrSwitchCandidateUrl("https://accounts.google.com/v3/signin/challenge/selection")).toBe(false);
    expect(isQrSwitchCandidateUrl("https://accounts.google.com/v3/signin/challenge/totp")).toBe(false);
    expect(isQrSwitchCandidateUrl("https://accounts.google.com/v3/signin/challenge/pwd")).toBe(false);
    expect(isQrSwitchCandidateUrl("https://accounts.google.com/v3/signin/challenge/recaptcha")).toBe(false);
    expect(isQrSwitchCandidateUrl("https://myaccount.google.com/challenge/ipe/verify")).toBe(false);
  });
});

describe("trySwitchToQrChallenge", () => {
  it("clicks 'Try another way' → QR option and decodes the QR code", async () => {
    const clickSpy = vi.fn().mockResolvedValue(undefined);
    const page = buildPage({
      url: "https://accounts.google.com/v3/signin/challenge/ipe/verify",
      visibleFragments: ["Try another way", "Use your phone to sign in"],
      evaluateResults: ["", "", "https://accounts.google.com/qr/payload-1"],
      clickSpy,
    });
    const logger = { log: vi.fn(async () => {}) };

    const attempt = await trySwitchToQrChallenge(page, logger, { pollAttempts: 3, pollIntervalMs: 1 });

    expect(attempt).toEqual({
      qrUrl: "https://accounts.google.com/qr/payload-1",
      clickedTryAnotherWay: true,
      clickedQrOption: true,
    });
    expect(clickSpy).toHaveBeenCalledTimes(2);
  });

  it("returns an already-visible QR code without clicking anything", async () => {
    const clickSpy = vi.fn().mockResolvedValue(undefined);
    const page = buildPage({
      url: "https://accounts.google.com/v3/signin/challenge/ipe/verify",
      visibleFragments: ["Try another way"],
      evaluateResults: ["https://accounts.google.com/qr/payload-2"],
      clickSpy,
    });
    const logger = { log: vi.fn(async () => {}) };

    const attempt = await trySwitchToQrChallenge(page, logger, { pollAttempts: 1, pollIntervalMs: 1 });

    expect(attempt.qrUrl).toBe("https://accounts.google.com/qr/payload-2");
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it("returns null quietly when no 'Try another way' or QR option exists", async () => {
    const page = buildPage({
      url: "https://accounts.google.com/v3/signin/challenge/ipe/verify",
      visibleFragments: [],
      evaluateResults: [],
    });
    const logger = { log: vi.fn(async () => {}) };

    const attempt = await trySwitchToQrChallenge(page, logger, { pollAttempts: 2, pollIntervalMs: 1 });

    expect(attempt).toEqual({
      qrUrl: null,
      clickedTryAnotherWay: false,
      clickedQrOption: false,
    });
  });
});
