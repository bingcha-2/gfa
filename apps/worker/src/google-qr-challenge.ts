/**
 * Google QR-code verification challenge helpers.
 *
 * Google's identity-verification pages (e.g. `/v3/signin/challenge/ipe/verify`)
 * often hide the QR-code sign-in option behind a "Try another way" link and a
 * verification-method picker. These helpers automate that navigation and decode
 * the QR code so callers can submit the `qr_rt` unlock flow.
 */

import type { Page } from "playwright";

export interface QrChallengeLogger {
  log: (...args: any[]) => unknown;
}

export interface QrChallengeAttempt {
  /** Decoded QR payload, or null when no QR code could be reached/decoded. */
  qrUrl: string | null;
  /** True if a "Try another way" control was clicked. */
  clickedTryAnotherWay: boolean;
  /** True if a QR-code verification option was clicked. */
  clickedQrOption: boolean;
}

const TRY_ANOTHER_WAY_SELECTOR = [
  'button:has-text("Try another way")',
  'a:has-text("Try another way")',
  '[role="button"]:has-text("Try another way")',
  '[role="link"]:has-text("Try another way")',
  'span:has-text("Try another way")',
  'button:has-text("More ways to verify")',
  'button:has-text("Use another way")',
  'a:has-text("Use another way")',
  'button:has-text("尝试其他方式")',
  'button:has-text("尝试另一种方式")',
  'button:has-text("试试其他方式")',
  'button:has-text("其他验证方式")',
  'a:has-text("尝试其他方式")',
  '[role="button"]:has-text("尝试其他方式")',
  '[role="link"]:has-text("尝试其他方式")',
  'span:has-text("尝试其他方式")',
  'button:has-text("嘗試其他方式")',
  'a:has-text("嘗試其他方式")',
  'button:has-text("试试其它方式")',
  'button:has-text("別の方法を試す")',
  'button:has-text("他の方法を試す")',
  'a:has-text("別の方法を試す")',
  'button:has-text("다른 방법 시도")',
  'button:has-text("다른 방법 사용")',
  'button:has-text("Thử cách khác")',
].join(", ");

const QR_OPTION_SELECTOR = [
  'li:has-text("Use your phone to sign in")',
  'div[role="link"]:has-text("Use your phone to sign in")',
  'button:has-text("Use your phone to sign in")',
  'li:has-text("Scan a QR code")',
  'div[role="link"]:has-text("Scan a QR code")',
  'button:has-text("Scan a QR code")',
  'li:has-text("QR code")',
  'div[role="link"]:has-text("QR code")',
  'button:has-text("QR code")',
  'li:has-text("使用手机登录")',
  'div[role="link"]:has-text("使用手机登录")',
  'button:has-text("使用手机登录")',
  'li:has-text("扫描二维码")',
  'div[role="link"]:has-text("扫描二维码")',
  'li:has-text("使用手機登入")',
  'div[role="link"]:has-text("使用手機登入")',
  'li:has-text("掃描 QR 碼")',
  'div[role="link"]:has-text("掃描 QR 碼")',
  'li:has-text("掃描QR碼")',
  'li:has-text("スマートフォンでログイン")',
  'li:has-text("QR コード")',
  'div[role="link"]:has-text("QR コード")',
  'li:has-text("휴대전화로 로그인")',
  'li:has-text("QR 코드")',
  'li:has-text("Dùng điện thoại để đăng nhập")',
  'li:has-text("Quét mã QR")',
].join(", ");

/**
 * True when the URL is a Google sign-in challenge page that may offer a
 * "Try another way" / QR-code path (e.g. /challenge/ipe/verify, /challenge/dp,
 * /challenge/sk, /challenge/ipp, /challenge/iap). Excludes selection / TOTP /
 * password / CAPTCHA pages which have their own handlers.
 */
export function isQrSwitchCandidateUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.hostname !== "accounts.google.com") return false;
    if (!url.pathname.includes("/challenge/")) return false;
    if (/\/(selection|totp|pwd|recaptcha|coaptcha)(\/|$)/.test(url.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

function safeUrl(page: Page): string {
  try {
    return page.url().split("?")[0];
  } catch {
    return "(unknown url)";
  }
}

function summarizeTexts(texts: unknown, limit = 12): string {
  if (!Array.isArray(texts)) return "";
  return texts
    .map((t) => String(t ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, limit)
    .join(" | ");
}

/**
 * Decode a Google verification QR code from the current Playwright page using
 * Chromium's native `BarcodeDetector` API (checks visible `img`/`canvas` elements
 * first, then falls back to decoding a full-page PNG screenshot).
 */
export async function extractGoogleQrUrlFromPage(page: Page): Promise<string | null> {
  try {
    const direct = await page.evaluate(async () => {
      const Detector = (globalThis as any).BarcodeDetector;
      if (typeof Detector !== "function") return null;
      let detector: any;
      try {
        detector = new Detector({ formats: ["qr_code"] });
      } catch {
        return null;
      }
      const candidates = Array.from(document.querySelectorAll("img, canvas")) as Array<HTMLImageElement | HTMLCanvasElement>;
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.width < 60 || rect.height < 60) continue;
        try {
          const hits = await detector.detect(el);
          for (const hit of hits || []) {
            const val = String(hit?.rawValue || "").trim();
            if (val) return val;
          }
        } catch {
          // Cross-origin or unloaded element — handled by screenshot fallback below
        }
      }
      return null;
    });
    if (direct) return direct;

    // Fallback: screenshot the visible viewport and decode via BarcodeDetector + createImageBitmap
    const png = await page.screenshot({ type: "png" }).catch(() => null);
    if (!png) return null;
    const b64 = png.toString("base64");
    const fromShot = await page.evaluate(async (base64: string) => {
      const Detector = (globalThis as any).BarcodeDetector;
      if (typeof Detector !== "function") return null;
      try {
        const res = await fetch(`data:image/png;base64,${base64}`);
        const blob = await res.blob();
        const bitmap = await createImageBitmap(blob);
        try {
          const detector = new Detector({ formats: ["qr_code"] });
          const hits = await detector.detect(bitmap);
          for (const hit of hits || []) {
            const val = String(hit?.rawValue || "").trim();
            if (val) return val;
          }
        } finally {
          bitmap.close();
        }
      } catch {
        return null;
      }
      return null;
    }, b64);
    return fromShot || null;
  } catch {
    return null;
  }
}

async function clickFirstVisible(page: Page, selector: string, waitMs: number): Promise<boolean> {
  try {
    const locator = page.locator(selector).first();
    const visible = await locator
      .waitFor({ state: "visible", timeout: waitMs })
      .then(() => true)
      .catch(() => false);
    if (!visible) return false;
    const clicked = await locator.click({ timeout: 3000 }).then(() => true).catch(() => false);
    if (clicked) return true;
    return await locator
      .evaluate((el: any) => {
        const target = (el.closest?.('button, a, [role="button"], [role="link"], li') as HTMLElement | null) ?? el;
        target?.click?.();
        return true;
      })
      .then(() => true)
      .catch(() => false);
  } catch {
    return false;
  }
}

/**
 * From a Google verification challenge page (e.g. `/challenge/ipe/verify`),
 * click "Try another way" and pick the QR-code sign-in option, then decode the
 * QR code. Returns the decoded QR URL when found.
 *
 * Safe to call on any page: when the QR is already visible it is decoded
 * immediately; when a QR option exists on a selection page it is clicked
 * directly (works even without a "Try another way" button).
 */
export async function trySwitchToQrChallenge(
  page: Page,
  logger: QrChallengeLogger,
  opts: { pollAttempts?: number; pollIntervalMs?: number; manualWaitForQrMs?: number } = {}
): Promise<QrChallengeAttempt> {
  const pollAttempts = opts.pollAttempts ?? 8;
  const pollIntervalMs = opts.pollIntervalMs ?? 1500;
  const result: QrChallengeAttempt = {
    qrUrl: null,
    clickedTryAnotherWay: false,
    clickedQrOption: false,
  };

  try {
    // 0) Some verification pages render the QR code directly without a selection step.
    const immediate = await extractGoogleQrUrlFromPage(page);
    if (immediate) {
      await logger.log("INFO", "[qr-challenge] QR code already visible on current page");
      result.qrUrl = immediate;
      return result;
    }

    // 1) Open the "Try another way" list when present.
    const clickedTryAnotherWay = await clickFirstVisible(page, TRY_ANOTHER_WAY_SELECTOR, 2500);
    result.clickedTryAnotherWay = clickedTryAnotherWay;
    if (clickedTryAnotherWay) {
      await logger.log("INFO", "[qr-challenge] Clicked \"Try another way\" to open verification methods");
      await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(1000).catch(() => {});
    } else {
      const btnTexts = await page.locator("button, a").allInnerTexts().catch(() => []);
      await logger.log(
        "INFO",
        `[qr-challenge] No "Try another way" button on ${safeUrl(page)}; buttons=[${summarizeTexts(btnTexts)}]`
      );
    }

    // 2) Pick the QR-code sign-in option (works on selection page or expanded list).
    const clickedQrOption = await clickFirstVisible(page, QR_OPTION_SELECTOR, clickedTryAnotherWay ? 4000 : 2000);
    result.clickedQrOption = clickedQrOption;
    if (clickedQrOption) {
      await logger.log("INFO", "[qr-challenge] Clicked QR-code sign-in option");
      await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(1000).catch(() => {});
    } else if (clickedTryAnotherWay) {
      const optionTexts = await page
        .locator('[data-challengetype], li[role="link"], div[role="link"], button')
        .allInnerTexts()
        .catch(() => []);
      await logger.log(
        "INFO",
        `[qr-challenge] No QR option after "Try another way" on ${safeUrl(page)}; options=[${summarizeTexts(optionTexts)}]`
      );
    }

    // 3) Poll until the QR code renders and decodes.
    for (let attempt = 0; attempt < pollAttempts; attempt++) {
      const qr = await extractGoogleQrUrlFromPage(page);
      if (qr) {
        await logger.log("INFO", "[qr-challenge] ✅ Decoded Google verification QR code");
        result.qrUrl = qr;
        return result;
      }
      await page.waitForTimeout(pollIntervalMs).catch(() => {});
    }

    await logger.log(
      "WARN",
      `[qr-challenge] QR code not detected on ${safeUrl(page)} after ${pollAttempts} attempts`
    );
  } catch (err) {
    await logger.log(
      "WARN",
      `[qr-challenge] Failed to switch to QR challenge: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return result;
}
