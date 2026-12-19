import { UnrecoverableError } from "bullmq";
import { defaultManualWaitMs, manualWindowEnabled, setTaskWindow } from "./manual-window";
/**
 * Gmail login automation module.
 *
 * Handles the full Google account login flow on accounts.google.com,
 * including 6 types of occasional verification challenges:
 *
 *  1. Normal email + password flow
 *  2. TOTP 2FA (Google Authenticator)
 *  3. Age/birthday verification → auto-fill adult birthdate (1990-01-01)
 *  4. Terms of service / privacy confirmation → auto-accept
 *  5. Phone/SMS verification code → fall back to MANUAL_REVIEW
 *  6. Challenge selection page → auto-select TOTP if available
 *
 * Returns { success: true } on successful login, or
 * { success: false, reason, detail } when manual intervention is required.
 */

import type { Page } from "playwright";
import { generateTOTP, totpSecondsRemaining, markTotpUsed } from "./totp";
import type { TaskLogger } from "./task-logger";
import { captureStepScreenshot } from "./screenshot-capture";
import { isQrSwitchCandidateUrl, trySwitchToQrChallenge } from "./google-qr-challenge";

const GOOGLE_LOGIN_URL = "https://accounts.google.com?hl=en";
const SUCCESS_DOMAIN = "myaccount.google.com";
const LOGIN_TIMEOUT_MS = 60_000;
const MANUAL_CHALLENGE_POLL_MS = 3_000;

/**
 * Event-driven page state detector.
 * Uses Promise.race to detect whichever next state appears first,
 * eliminating fixed waitForTimeout delays.
 *
 * Returns immediately when ANY of these signals is detected:
 *  - URL changed (left current page)
 *  - Password input appeared
 *  - TOTP input appeared
 *  - Success domain reached
 *  - Error popup appeared
 *  - Timeout (fallback, default 6s)
 */
async function waitForNextState(page: Page, timeoutMs = 6000): Promise<void> {
  const currentUrl = page.url();
  const signals: Promise<string>[] = [
    // --- URL-based signals ---
    page.waitForURL((url) => url.toString() !== currentUrl, { timeout: timeoutMs })
      .then(() => "url-changed").catch(() => ""),

    // --- DOM-based signals (same-page popups/overlays) ---
    // Password input appeared
    page.locator('input[type="password"]:not([aria-hidden="true"]):not([name="hiddenPassword"])').first()
      .waitFor({ state: "visible", timeout: timeoutMs })
      .then(() => "password-visible").catch(() => ""),
    // TOTP input appeared
    page.locator('input[type="tel"], input[name="totpPin"], input[id="totpPin"], input[autocomplete="one-time-code"]').first()
      .waitFor({ state: "visible", timeout: timeoutMs })
      .then(() => "totp-visible").catch(() => ""),
    // Error popup (Restart button)
    page.locator('button:has-text("Restart"), button:has-text("重试"), button:has-text("重新开始"), button:has-text("重新啟動")')
      .first().waitFor({ state: "visible", timeout: timeoutMs })
      .then(() => "error-popup").catch(() => ""),
    // CAPTCHA iframe appeared
    page.locator('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], #captcha, .g-recaptcha')
      .first().waitFor({ state: "visible", timeout: timeoutMs })
      .then(() => "captcha").catch(() => ""),
    // Phone/SMS challenge input appeared
    page.locator('input[autocomplete="tel"], input[name="phoneNumberId"], div[data-challengetype="12"], div[data-challengetype="9"]')
      .first().waitFor({ state: "visible", timeout: timeoutMs })
      .then(() => "phone-challenge").catch(() => ""),
    // ToS/privacy agree button appeared
    page.locator('button:has-text("I agree"), button:has-text("同意"), button:has-text("Accept"), button:has-text("接受")')
      .first().waitFor({ state: "visible", timeout: timeoutMs })
      .then(() => "tos-prompt").catch(() => ""),
    // Age/birthday input appeared
    page.locator('select[id*="month" i], select[name*="month" i], input[id*="year" i]')
      .first().waitFor({ state: "visible", timeout: timeoutMs })
      .then(() => "age-verify").catch(() => ""),
    // Challenge selection page appeared
    page.locator('[data-challengetype], li[role="link"]')
      .first().waitFor({ state: "visible", timeout: timeoutMs })
      .then(() => "challenge-selection").catch(() => ""),

    // --- Hard fallback ---
    page.waitForTimeout(timeoutMs).then(() => "timeout"),
  ];
  await Promise.race(signals);
  // Brief settle time for DOM to stabilize
  await page.waitForTimeout(200);
}

/**
 * Detect if Google's login page is in a loading/transitioning state.
 * During transitions, the page may show a progress indicator, disable inputs,
 * or hide the email field. Re-clicking Next during this state can disrupt navigation.
 */
async function detectPageLoading(page: Page): Promise<boolean> {
  try {
    // Check for Google's material progress bar / spinner
    const progressVisible = await page.locator(
      '[role="progressbar"], .progress-bar, .eLNT1d, .sZwd7c, .OZJlec'
    ).first().isVisible().catch(() => false);
    if (progressVisible) return true;

    // Check if the identifier Next button is disabled (Google disables it during processing)
    const nextBtnDisabled = await page.locator('#identifierNext').evaluate(
      (el) => el.getAttribute('disabled') !== null || el.classList.contains('is-disabled')
    ).catch(() => false);
    if (nextBtnDisabled) return true;

    // Check if email input is no longer interactive (removed or hidden = page transitioning)
    const emailInput = page.locator('input[type="email"], input[id="identifierId"]');
    const emailCount = await emailInput.count();
    if (emailCount === 0) return true;

    const emailVisible = await emailInput.first().isVisible().catch(() => false);
    if (!emailVisible) return true;

    return false;
  } catch {
    return false;
  }
}

export type GmailLoginResult =
  | { success: true }
  | { success: false; reason: "VERIFICATION_REQUIRED" | "UNKNOWN" | "TRANSIENT" | "PHONE_CHALLENGE" | "ACCOUNT_LOCKED" | "CAPTCHA"; detail: string };

export interface LoginCredentials {
  loginEmail: string;
  loginPassword: string | null;
  totpSecret?: string | null;
  recoveryEmail?: string | null;
}

export interface GmailLoginOptions {
  manualChallengeWaitMs?: number;
  skipPhoneChallengeManualWait?: boolean;
  skipCaptchaManualWait?: boolean;
}

const INLINE_CAPTCHA_TEXT_RE =
  /enter the characters you see|type the text you hear or see|输入您在上方看到的字符|輸入您在上方看到的字元|输入您听到或看到的文字|輸入您聽到或看到的文字|请输入图片中的字符|請輸入圖片中的字元/i;

/**
 * Detect visible input errors on Google's email/identifier page.
 */
async function checkIdentifierError(page: Page, logger: TaskLogger): Promise<GmailLoginResult | null> {
  const errorSelectors = [
    'div[jsname="B376fe"]',
    'div[jsname="B34EJ"]',
    'div.OyEIQ',
    '#error',
    '[aria-live="assertive"]'
  ];
  for (const selector of errorSelectors) {
    const errorEl = page.locator(selector);
    if ((await errorEl.count()) > 0) {
      const firstEl = errorEl.first();
      const isVisible = typeof firstEl.isVisible === "function" ? await firstEl.isVisible().catch(() => false) : false;
      if (isVisible) {
        const errorText = (typeof firstEl.innerText === "function" ? await firstEl.innerText().catch(() => "") : "") ||
                          (typeof firstEl.textContent === "function" ? await firstEl.textContent().catch(() => "") : "");
        if (errorText && errorText.trim().length > 0) {
          const cleanText = errorText.trim().replace(/\n/g, " ");
          await logger.log("WARN", `[gmail-login] Identifier page error detected: "${cleanText}"`);
          if (INLINE_CAPTCHA_TEXT_RE.test(cleanText)) {
            return {
              success: false,
              reason: "CAPTCHA",
              detail: `Inline CAPTCHA on identifier page: ${cleanText}`,
            };
          }
          const isLocked = cleanText.includes("disabled") || cleanText.includes("停用") || cleanText.includes("暂停") || cleanText.includes("suspended");
          return {
            success: false,
            reason: isLocked ? "ACCOUNT_LOCKED" : "VERIFICATION_REQUIRED",
            detail: `Identifier step error: ${cleanText}`
          };
        }
      }
    }
  }
  return null;
}

/**
 * Detect visible input errors on Google's password page.
 */
const EMPTY_PASSWORD_ERR_RE = /^(?:enter a password|输入密码|請輸入密碼|请输入您的密码|请输入密码)/i;

function isEmptyPasswordError(result: GmailLoginResult | null): boolean {
  if (!result || result.success) return false;
  return EMPTY_PASSWORD_ERR_RE.test(result.detail.replace(/^Password step error:\s*/i, ""));
}

async function fillPasswordField(
  pwdInput: import("playwright").Locator,
  loginPassword: string,
): Promise<void> {
  const field = pwdInput.first();
  await field.click({ timeout: 5000 }).catch(() => {});
  await field.fill(loginPassword);
  const current = await field.inputValue().catch(() => loginPassword);
  if (current !== loginPassword) {
    await new Promise((r) => setTimeout(r, 300));
    await field.click({ timeout: 5000 }).catch(() => {});
    await field.fill(loginPassword);
  }
}

async function checkPasswordError(page: Page, logger: TaskLogger): Promise<GmailLoginResult | null> {
  const errorSelectors = [
    'div[jsname="B376fe"]',
    'div[jsname="B34EJ"]',
    'div.OyEIQ',
    '#error',
    '[aria-live="assertive"]'
  ];
  for (const selector of errorSelectors) {
    const errorEl = page.locator(selector);
    if ((await errorEl.count()) > 0) {
      const firstEl = errorEl.first();
      const isVisible = typeof firstEl.isVisible === "function" ? await firstEl.isVisible().catch(() => false) : false;
      if (isVisible) {
        const errorText = (typeof firstEl.innerText === "function" ? await firstEl.innerText().catch(() => "") : "") ||
                          (typeof firstEl.textContent === "function" ? await firstEl.textContent().catch(() => "") : "");
        if (errorText && errorText.trim().length > 0) {
          const cleanText = errorText.trim().replace(/\n/g, " ");
          await logger.log("WARN", `[gmail-login] Password page error detected: "${cleanText}"`);
          const isLocked = cleanText.includes("disabled") || cleanText.includes("停用") || cleanText.includes("暂停") || cleanText.includes("suspended");
          const isWrongPassword = cleanText.includes("Wrong password") || cleanText.includes("密码错误") || cleanText.includes("密碼錯誤") || cleanText.includes("Wrong") || cleanText.includes("错误") || cleanText.includes("錯誤");
          return {
            success: false,
            reason: isLocked ? "ACCOUNT_LOCKED" : "VERIFICATION_REQUIRED",
            detail: isWrongPassword ? `Wrong password: ${cleanText}` : `Password step error: ${cleanText}`
          };
        }
      }
    }
  }
  return null;
}

export async function gmailLogin(
  page: Page,
  credentials: LoginCredentials,
  logger: TaskLogger,
  options: GmailLoginOptions = {}
): Promise<GmailLoginResult> {
  const { loginEmail, loginPassword, totpSecret } = credentials;
  const manualChallengeWaitMs = Math.max(0, Number(options.manualChallengeWaitMs ?? defaultManualWaitMs()));
  const phoneChallengeWaitMs = options.skipPhoneChallengeManualWait ? 0 : manualChallengeWaitMs;

  await logger.log("INFO", `[gmail-login] Starting login for ${loginEmail}`);
  await captureStepScreenshot(page, logger, "gmail-login-start", "beforeScreenshotPath");

  try {
    // Step 1: Navigate to Google login
    await page.goto(GOOGLE_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: LOGIN_TIMEOUT_MS });

    // Cached profiles can be redirected straight to an authenticated Google
    // surface. Do not probe/login against a page that is already signed in;
    // those generic locators can match unrelated inputs and create false
    // password/challenge failures in both production and browser fixtures.
    const landedUrl = page.url();
    if (landedUrl.includes(SUCCESS_DOMAIN) || landedUrl.includes("mail.google.com")) {
      await logger.log("INFO", "[gmail-login] Already authenticated — login successful");
      return { success: true };
    }

    // Step 2: Fill email — wait for input to appear (event-driven, no fixed delay)
    const emailInput = page.locator(
      'input[type="email"], input[id="identifierId"]'
    );
    try {
      await emailInput.first().waitFor({ state: "visible", timeout: 5000 });
    } catch {
      // No email input — already logged in?
      if (page.url().includes(SUCCESS_DOMAIN)) {
        await logger.log("INFO", "[gmail-login] Already on myaccount — login successful");
        return { success: true };
      } else {
        return { success: false, reason: "UNKNOWN", detail: "Cannot find email input field" };
      }
    }

    await emailInput.first().fill(loginEmail);
    await clickNext(page, logger, 0, "identifier");
    // Event-driven: wait for page to leave /identifier OR password/challenge to appear
    await waitForNextState(page, 5000);

    // Run the error check probe immediately
    let prePasswordCaptchaDetected = await isCaptchaPage(page, page.url()).catch(() => false);
    const initialErr = await checkIdentifierError(page, logger);
    if (initialErr) {
      if (!initialErr.success && initialErr.reason === "CAPTCHA") {
        prePasswordCaptchaDetected = true;
      } else {
        return initialErr;
      }
    }

    // Verify the page actually advanced past the email step.
    // If still on identifier page, retry with escalating click methods.
    for (let nextRetry = 0; nextRetry < 2 && !prePasswordCaptchaDetected; nextRetry++) {
      if (!page.url().includes("/identifier")) break;

      // Before re-clicking, detect if the page is already transitioning.
      // Google shows a progress indicator or hides the email input during transition.
      // Re-clicking during a transition can disrupt the ongoing navigation.
      const isPageTransitioning = await detectPageLoading(page);

      if (isPageTransitioning) {
        await logger.log("INFO", `[gmail-login] Page is transitioning — waiting for navigation to complete...`);
        await page.waitForURL((url) => !url.toString().includes("/identifier"), { timeout: 5000 }).catch(() => {});
        await page.waitForLoadState("domcontentloaded", { timeout: 2000 }).catch(() => {});
        if (!page.url().includes("/identifier")) break;
        if (await isCaptchaPage(page, page.url()).catch(() => false)) {
          prePasswordCaptchaDetected = true;
          break;
        }
        // If still on identifier after patient wait, check for error again
        const loopErr = await checkIdentifierError(page, logger);
        if (loopErr) {
          if (!loopErr.success && loopErr.reason === "CAPTCHA") {
            prePasswordCaptchaDetected = true;
            break;
          }
          return loopErr;
        }
      }

      if (await isCaptchaPage(page, page.url()).catch(() => false)) {
        prePasswordCaptchaDetected = true;
        break;
      }

      await logger.log("WARN", `[gmail-login] Still on identifier page after Next click — retry ${nextRetry + 1}`);
      const retryEmailInput = page.locator('input[type="email"], input[id="identifierId"]');
      if ((await retryEmailInput.count()) > 0) {
        await retryEmailInput.first().fill(loginEmail);
      }
      // Escalate: retry 0 = Enter, retry 1 = JS click, retry 2 = button click (nextRetry max is 2)
      await clickNext(page, logger, nextRetry + 1, "identifier");
      await page.waitForURL((url) => !url.toString().includes("/identifier"), { timeout: 3000 }).catch(() => { });
      await page.waitForLoadState("domcontentloaded", { timeout: 2000 }).catch(() => { });

      // Check for error after retry click
      const postClickErr = await checkIdentifierError(page, logger);
      if (postClickErr) {
        if (!postClickErr.success && postClickErr.reason === "CAPTCHA") {
          prePasswordCaptchaDetected = true;
          break;
        }
        return postClickErr;
      }
    }

    // Handle "Something went wrong" error popup (up to 2 rounds).
    for (let dismissRound = 0; dismissRound < 2 && !prePasswordCaptchaDetected; dismissRound++) {
      const dismissed = await dismissErrorPopup(page, logger);
      if (!dismissed) break;

      await logger.log("INFO", `[gmail-login] Re-filling email after Restart (round ${dismissRound + 1})`);
      const emailRetry = page.locator('input[type="email"], input[id="identifierId"]');
      if ((await emailRetry.count()) > 0) {
        await emailRetry.first().fill(loginEmail);
        await clickNext(page, logger, 0, "identifier");
        await waitForNextState(page, 5000);
      }
    }

    // Step 3: Fill password — explicitly exclude aria-hidden backup fields.
    // Google has a hidden `name="hiddenPassword"` input that must never be targeted.
    // Use waitFor instead of count() to handle Angular's lazy rendering of the password step.
    const passwordInput = page.locator(
      'input[type="password"]:not([aria-hidden="true"]):not([name="hiddenPassword"])'
    );
    let passwordReadyAfterManualChallenge = false;
    try {
      if (prePasswordCaptchaDetected) {
        throw new Error("Pre-password CAPTCHA detected");
      }
      await passwordInput.first().waitFor({ state: "visible", timeout: 15_000 });
    } catch {
      // Password field never appeared — check if page redirected to a known challenge
      const url = page.url();

      // CAPTCHA triggered before password step
      if (await isCaptchaPage(page, url)) {
        const detail = `CAPTCHA challenge before password step at ${url}`;
        await logger.log("WARN", `[gmail-login] Pre-password CAPTCHA: ${detail}`);
        if (options.skipCaptchaManualWait) {
          await logger.log("WARN", `[gmail-login] skipCaptchaManualWait is true — exiting immediately`);
          return { success: false, reason: "CAPTCHA", detail };
        }
        const resolved = await waitForManualChallengeResolution(page, logger, "CAPTCHA", url, manualChallengeWaitMs);
        if (!resolved) {
          return { success: false, reason: "CAPTCHA", detail };
        }
        if (page.url().includes(SUCCESS_DOMAIN) || page.url().includes("mail.google.com")) {
          return { success: true };
        }
        let afterManualUrl = page.url();

        // After CAPTCHA, Google may show challenge/selection page instead of password.
        // Auto-select TOTP if available, then wait for the password field.
        if (afterManualUrl.includes("challenge/selection")) {
          await logger.log("INFO", "[gmail-login] Challenge selection page after CAPTCHA — attempting to select TOTP");
          const selectionHandled = await handleChallengeSelection(page, credentials, logger);
          if (selectionHandled) {
            await page.waitForURL(
              (url) => !url.toString().includes("challenge/selection"),
              { timeout: 10000 }
            ).catch(() => {});
            await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
            afterManualUrl = page.url();
            await logger.log("INFO", `[gmail-login] After challenge selection, now at: ${afterManualUrl.substring(0, 120)}`);
          }
          // If selection failed or TOTP not available, fall through to check for password/other states
        }

        // Check if we landed on TOTP page after selection — let the Round loop handle it
        if (afterManualUrl.includes("challenge/totp")) {
          await logger.log("INFO", "[gmail-login] TOTP challenge page reached after CAPTCHA — skipping to Round loop");
          passwordReadyAfterManualChallenge = true; // Skip password wait, go to Round loop
        }

        if (!passwordReadyAfterManualChallenge) {
          await passwordInput.first().waitFor({ state: "visible", timeout: 30_000 }).catch(() => {});
          const passwordVisible = (await passwordInput.count()) > 0 && await passwordInput.first().isVisible().catch(() => false);
          if (passwordVisible) {
            await logger.log("INFO", "[gmail-login] Password field appeared after manual CAPTCHA; continuing without re-navigation");
            passwordReadyAfterManualChallenge = true;
          } else if (afterManualUrl.includes("/challenge/pwd")) {
            const detail = `Password page reached after manual CAPTCHA but password input is not visible yet. URL: ${afterManualUrl}`;
            await logger.log("WARN", `[gmail-login] ${detail}`);
            if (!loginPassword) {
              return { success: false, reason: "VERIFICATION_REQUIRED", detail };
            }
            return { success: false, reason: "TRANSIENT", detail };
          }
        }
      }

      // Account locked/disabled before password step
      if (await isAccountLockedPage(page, url)) {
        const detail = `Account locked/disabled before password step at ${url}`;
        await logger.log("WARN", `[gmail-login] Pre-password account lock: ${detail}`);
        return { success: false, reason: "ACCOUNT_LOCKED", detail };
      }

      // Phone challenge before password step
      if (await isPhoneChallengePage(page)) {
        const detail = `Phone challenge before password step at ${url}`;
        await logger.log("WARN", `[gmail-login] Pre-password phone challenge: ${detail}`);
        const resolved = await waitForManualChallengeResolution(page, logger, "PHONE_CHALLENGE", url, phoneChallengeWaitMs);
        if (!resolved) {
          return { success: false, reason: "PHONE_CHALLENGE", detail };
        }
        if (page.url().includes(SUCCESS_DOMAIN) || page.url().includes("mail.google.com")) {
          return { success: true };
        }
        await passwordInput.first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
        passwordReadyAfterManualChallenge = await passwordInput.first().isVisible().catch(() => false);
      }

      if (!loginPassword) {
        await logger.log("WARN", "[gmail-login] Password was not configured; keeping browser open for manual continuation from current Google page.");
        await captureStepScreenshot(page, logger, "gmail-login-manual-email-page", "afterScreenshotPath");
        return {
          success: false,
          reason: "VERIFICATION_REQUIRED",
          detail: `Email page ready for manual continuation. URL: ${url}`,
        };
      }

      if (!passwordReadyAfterManualChallenge) {
        // ── Recovery: re-navigate to login page and retry email entry once ──
        // Google occasionally shows a transient error page after email submission.
        // A fresh navigation typically resolves it.
        await logger.log("WARN", `[gmail-login] Password field not visible at ${url} — attempting fresh login navigation`);
        try {
          await page.goto(GOOGLE_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: LOGIN_TIMEOUT_MS });
          const retryEmailInput = page.locator('input[type="email"], input[id="identifierId"]');
          await retryEmailInput.first().waitFor({ state: "visible", timeout: 5000 });
          await retryEmailInput.first().fill(loginEmail);
          await clickNext(page, logger, 0, "identifier");
          await waitForNextState(page, 6000);
  
          // Wait for password field after fresh navigation
          await passwordInput.first().waitFor({ state: "visible", timeout: 15_000 });
          await logger.log("INFO", "[gmail-login] Password field appeared after fresh re-navigation — continuing");
          // Fall through to password fill below (line after the outer catch block)
        } catch {
          // Fresh navigation also failed — give up with TRANSIENT
          const retryUrl = page.url();
          const allPwd = await page.evaluate(() =>
            Array.from(document.querySelectorAll('input[type="password"]')).map(e => ({
              name: e.getAttribute('name'), ariaHidden: e.getAttribute('aria-hidden'), visible: (e as HTMLElement).offsetParent !== null
            }))
          );
          return { success: false, reason: "TRANSIENT" as const, detail: `Password input never became visible after retry. URL: ${retryUrl} | pwd fields: ${JSON.stringify(allPwd)}` };
        }
      }
    }

    if (!loginPassword) {
      await logger.log("WARN", "[gmail-login] Password field is ready; waiting for manual password input.");
      await captureStepScreenshot(page, logger, "gmail-login-manual-password", "afterScreenshotPath");
      return {
        success: false,
        reason: "VERIFICATION_REQUIRED",
        detail: "Password page ready for manual input",
      };
    }

    const passwordOrigin = new URL(page.url()).origin;
    if (passwordOrigin === "https://myaccount.google.com" || passwordOrigin === "https://mail.google.com") {
      return { success: true };
    }
    if (passwordOrigin !== "https://accounts.google.com") {
      return { success: false, reason: "VERIFICATION_REQUIRED", detail: "登录页面已离开 Google，请人工核实" };
    }
    await fillPasswordField(passwordInput, loginPassword);
    await clickNext(page, logger, 0, "password");
    // After password submit: wait for URL to change (to TOTP, success, or challenge).
    // Do NOT use waitForNextState — password input is still visible and would trigger immediately.
    const pwdUrl = page.url();
    await page.waitForURL((url) => url.toString() !== pwdUrl, { timeout: 15_000 }).catch(() => {});
    await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});

    // Check if password submission resulted in an input error (e.g. wrong password).
    // If Google says "Enter a password", the input was cleared during transition — let the Round loop re-fill once.
    const postSubmitPwdErr = await checkPasswordError(page, logger);
    if (postSubmitPwdErr && !isEmptyPasswordError(postSubmitPwdErr)) {
      return postSubmitPwdErr;
    }

    // Step 4: Handle post-login challenges (up to 8 rounds)
    let totpSubmitted = false;
    let triedAnotherWay = false;
    let triedQrChallenge = false;
    let emptyPwdRetries = 0;
    for (let round = 0; round < 8; round++) {
      await logger.log("INFO", `[gmail-login] Round ${round + 1}, URL: ${page.url()}`);
      await captureStepScreenshot(page, logger, `gmail-login-round-${round + 1}`);

      // Dismiss any error popup before checking success/challenges.
      // Must re-read URL after dismiss, as Restart may navigate the page.
      await dismissErrorPopup(page, logger);
      const roundUrl = page.url();

      // Success: landed on myaccount.google.com
      if (roundUrl.includes(SUCCESS_DOMAIN) || roundUrl.includes("mail.google.com")) {
        await captureStepScreenshot(page, logger, "gmail-login-success", "afterScreenshotPath");
        await logger.log("INFO", "[gmail-login] Login successful");
        return { success: true };
      }

      // Browser-level navigation error (e.g. proxy disconnected, AdsPower crash)
      // This is unrecoverable in the current session — mark TRANSIENT for BullMQ retry.
      if (roundUrl.startsWith("chrome-error://") || roundUrl.startsWith("about:neterror")) {
        const detail = `Browser navigation error during login: ${roundUrl}`;
        await logger.log("WARN", `[gmail-login] ${detail}`);
        return { success: false, reason: "TRANSIENT", detail };
      }

      // --- Challenge detection ---

      // Password page still showing (e.g. Google needed extra time to process)
      // Re-click Next to submit and avoid wasting a round
      if (roundUrl.includes("/challenge/pwd")) {
        const pwdErr = await checkPasswordError(page, logger);
        const isEmptyPwdErr = isEmptyPasswordError(pwdErr);
        if (pwdErr && (!isEmptyPwdErr || emptyPwdRetries >= 2)) return pwdErr;
        if (isEmptyPwdErr) emptyPwdRetries++;

        const pwdInput = page.locator(
          'input[type="password"]:not([aria-hidden="true"]):not([name="hiddenPassword"])'
        );
        if ((await pwdInput.count()) > 0 && await pwdInput.first().isVisible()) {
          await logger.log("WARN", "[gmail-login] Still on password page — re-submitting");
          await new Promise((r) => setTimeout(r, 400));
          await fillPasswordField(pwdInput, loginPassword);
          await clickNext(page, logger, round, "password");
          await page.waitForURL((url) => url.toString() !== roundUrl, { timeout: 10_000 }).catch(() => {});
          await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
          const afterRetryErr = await checkPasswordError(page, logger);
          if (afterRetryErr && (!isEmptyPasswordError(afterRetryErr) || emptyPwdRetries >= 2)) return afterRetryErr;
        } else {
          await logger.log("WARN", "[gmail-login] On pwd URL but no visible input — waiting");
          await page.waitForURL((url) => url.toString() !== roundUrl, { timeout: 8000 }).catch(() => {});
        }
        continue;
      }

      // ── URL-based intercepts (MUST come before TOTP detection) ──────────
      // These pages may contain input[type="tel"] for phone number entry,
      // which would falsely match the TOTP input selector below.

      // Passkey enrollment / other speedbump interstitials.
      // Google prompts users to set up passkeys after login — skip it.
      if (roundUrl.includes("/speedbump/")) {
        await handleSpeedbump(page, logger);
        continue;
      }

      // GDS setup pages (gds.google.com): recovery options, welcome, home address.
      // Google shows these on first login or periodically to prompt security settings.
      // CRITICAL: this MUST be checked before TOTP detection because the recovery
      // options page has input[type="tel"] for phone number, which would be
      // falsely matched as a TOTP input — causing infinite retry loops.
      if (roundUrl.includes("gds.google.com")) {
        await handleRecoveryOptions(page, logger);
        continue;
      }

      // ── DOM-based challenge detection ───────────────────────────────────

      if (roundUrl.includes("/challenge/iap")) {
        const detail = `Interactive account protection / phone verification required at ${roundUrl}`;
        await logger.log("WARN", `[gmail-login] IAP challenge treated as phone challenge: ${detail}`);
        const resolved = await waitForManualChallengeResolution(page, logger, "PHONE_CHALLENGE", roundUrl, phoneChallengeWaitMs);
        if (resolved) {
          continue;
        }
        return { success: false, reason: "PHONE_CHALLENGE", detail };
      }

      if (roundUrl.includes("/challenge/bc")) {
        const detail = `Backup Code verification required at ${roundUrl}`;
        await logger.log("WARN", `[gmail-login] Backup Code challenge detected: ${detail}`);
        const waitMs = options.skipPhoneChallengeManualWait ? 0 : manualChallengeWaitMs;
        const resolved = await waitForManualChallengeResolution(page, logger, "VERIFICATION_REQUIRED", roundUrl, waitMs);
        if (resolved) {
          continue;
        }
        return { success: false, reason: "VERIFICATION_REQUIRED", detail };
      }

      // Recovery email challenge detection
      const recoveryEmailInput = page.locator(
        'input[name="knowledgePrereqValue"], input[id="knowledgePrereqValue"]'
      );
      if (await recoveryEmailInput.count() > 0 && await recoveryEmailInput.first().isVisible()) {
        await logger.log("INFO", "[gmail-login] Recovery email challenge detected");
        if (!credentials.recoveryEmail) {
          return {
            success: false,
            reason: "VERIFICATION_REQUIRED",
            detail: "Recovery email verification required but recoveryEmail is not configured",
          };
        }
        await recoveryEmailInput.first().fill(credentials.recoveryEmail);
        await clickNext(page, logger);
        await waitForNextState(page, 5000);
        continue;
      }

      // TOTP 2FA — only check when still on accounts.google.com
      const totpSelector = roundUrl.includes("/challenge/totp")
        ? 'input[type="tel"], input[name="totpPin"], input[id="totpPin"], input[autocomplete="one-time-code"]'
        : 'input[name="totpPin"], input[id="totpPin"]';
      const totpInput = page.locator(totpSelector);
      if ((await totpInput.count()) > 0) {
        // If TOTP was already submitted in a previous round, the code was rejected.
        // Wait for the next 30s TOTP window to get a fresh code.
        if (totpSubmitted) {
          if (await isPhoneChallengePage(page)) {
            const detail = `Phone verification required after TOTP: ${page.url()}`;
            await logger.log("INFO", `[gmail-login] TOTP already accepted; phone challenge is active: ${page.url()}`);
            if (await waitForManualChallengeResolution(page, logger, "PHONE_CHALLENGE", page.url(), phoneChallengeWaitMs)) {
              continue;
            }
            return { success: false, reason: "PHONE_CHALLENGE", detail };
          }

          // TOTP was rejected — retry with a fresh code from the next window.
          // handleTotp(forceNewCode=true) will wait internally for the next 30s boundary.
          await logger.log("WARN", "[gmail-login] TOTP rejected — retrying with fresh code");

          // Page may have changed during previous wait. Re-check TOTP input.
          const freshTotpInput = page.locator(totpSelector);
          if ((await freshTotpInput.count()) === 0) {
            await logger.log("WARN", "[gmail-login] TOTP input disappeared — re-detecting page state");
            continue;
          }
        }

        // Re-locate input fresh (never use stale locator references)
        const freshInput = page.locator(totpSelector);
        const result = await handleTotp(page, freshInput.first(), totpSecret, logger, loginEmail, totpSubmitted);
        if (!result.success) {
          if (
            result.reason === "TRANSIENT" &&
            String(result.detail || "").includes("TOTP input disappeared") &&
            await isPhoneChallengePage(page)
          ) {
            const detail = `Phone verification required after TOTP: ${page.url()}`;
            await logger.log("INFO", `[gmail-login] TOTP input disappeared because phone challenge loaded: ${page.url()}`);
            const resolved = await waitForManualChallengeResolution(page, logger, "PHONE_CHALLENGE", page.url(), phoneChallengeWaitMs);
            if (resolved) {
              continue;
            }
            return { success: false, reason: "PHONE_CHALLENGE", detail };
          }
          return result;
        }
        totpSubmitted = true;
        // After TOTP submit: wait specifically for URL to change (success or next challenge).
        // Do NOT use waitForNextState here — the TOTP input is still visible and would
        // trigger an immediate false return.
        const totpUrl = page.url();
        await page.waitForURL((url) => url.toString() !== totpUrl, { timeout: 8000 }).catch(() => {});
        // If URL didn't change, the TOTP may still be processing. Wait a bit more
        // before the next round to avoid false phone-challenge detection from
        // residual DOM elements on the transitioning page.
        if (page.url() === totpUrl) {
          await logger.log("INFO", "[gmail-login] TOTP page URL unchanged after submit — waiting for navigation");
          await page.waitForURL((url) => url.toString() !== totpUrl, { timeout: 8000 }).catch(() => {});
        }
        const totpError = await detectTotpWrongCode(page);
        if (totpError) {
          const detail = `TOTP secret appears invalid: ${totpError}`;
          await logger.log("ERROR", `[gmail-login] ${detail}`);
          return { success: false, reason: "VERIFICATION_REQUIRED", detail };
        }
        const postTotpState = await waitForPostTotpState(page, logger, totpUrl, 12_000);
        if (postTotpState === "phone") {
          const detail = `Phone verification required after TOTP: ${page.url()}`;
          await logger.log("INFO", `[gmail-login] TOTP accepted; phone challenge detected: ${page.url()}`);
          if (await waitForManualChallengeResolution(page, logger, "PHONE_CHALLENGE", page.url(), phoneChallengeWaitMs)) {
            continue;
          }
          return { success: false, reason: "PHONE_CHALLENGE", detail };
        }
        if (postTotpState === "success") {
          await captureStepScreenshot(page, logger, "gmail-login-success", "afterScreenshotPath");
          await logger.log("INFO", "[gmail-login] Login successful after TOTP");
          return { success: true };
        }
        await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
        continue;
      }

      // Age / birthday verification
      const birthdayInput = page.locator(
        'input[id*="day" i], input[name*="day" i], input[id*="year" i], input[name*="year" i]'
      );
      const monthSelect = page.locator(
        'select[id*="month" i], select[name*="month" i]'
      );
      if ((await birthdayInput.count()) > 0 || (await monthSelect.count()) > 0) {
        await handleAgVerification(page, logger);
        await waitForNextState(page, 5000);
        continue;
      }

      // Terms of service / privacy confirmation
      const agreeButton = page.locator(
        'button:has-text("I agree"), button:has-text("同意"), button:has-text("接受"), ' +
        'button:has-text("Accept"), button:has-text("Confirm"), button:has-text("確認")'
      );
      if ((await agreeButton.count()) > 0) {
        await agreeButton.first().click();
        await logger.log("INFO", "[gmail-login] Accepted ToS/privacy prompt");
        await waitForNextState(page, 5000);
        continue;
      }

      // Account locked / disabled by Google
      if (await isAccountLockedPage(page, roundUrl)) {
        const detail = `Account locked/disabled by Google at ${roundUrl}`;
        await logger.log("WARN", `[gmail-login] Account locked: ${detail}`);
        return { success: false, reason: "ACCOUNT_LOCKED", detail };
      }

      // CAPTCHA / reCAPTCHA challenge
      if (await isCaptchaPage(page, roundUrl)) {
        const detail = `CAPTCHA challenge required at ${roundUrl}`;
        await captureStepScreenshot(page, logger, "gmail-login-captcha", "errorScreenshotPath");
        await logger.log("WARN", `[gmail-login] CAPTCHA detected: ${detail}`);
        if (options.skipCaptchaManualWait) {
          await logger.log("WARN", `[gmail-login] skipCaptchaManualWait is true — exiting immediately`);
          return { success: false, reason: "CAPTCHA", detail };
        }
        const resolved = await waitForManualChallengeResolution(page, logger, "CAPTCHA", roundUrl, manualChallengeWaitMs);
        if (resolved) {
          continue;
        }
        return { success: false, reason: "CAPTCHA", detail };
      }

      // Challenge selection page — Google asks user to pick a verification method.
      // MUST be checked BEFORE phone challenge, because the selection page contains
      // data-challengetype="12" elements that falsely trigger phone detection.
      if (roundUrl.includes("challenge/selection")) {
        await logger.log("INFO", `[gmail-login] ✅ MATCHED challenge/selection URL. totpSecret=${totpSecret ? 'YES(' + totpSecret.substring(0,4) + '...)' : 'NO'}`);

        const pageActualContent = await waitForChallengeSelectionState(page, logger);

        if (!pageActualContent.hasChallenge && (pageActualContent.hasVisibleEmailInput || pageActualContent.hasVisiblePwdInput || pageActualContent.bodySnippet.includes('Welcome'))) {
          await logger.log("WARN", `[gmail-login] URL says challenge/selection but page is actually login/welcome page (visibleEmail=${pageActualContent.hasVisibleEmailInput}, visiblePassword=${pageActualContent.hasVisiblePwdInput}). Skipping selection logic.`);
          // If password input is visible, try to fill it
          if (pageActualContent.hasVisiblePwdInput && loginPassword) {
            const pwdInput = page.locator('input[type="password"]:not([aria-hidden="true"]):not([name="hiddenPassword"])');
            const pwdVisible = (await pwdInput.count()) > 0 && await pwdInput.first().isVisible().catch(() => false);
            if (pwdVisible) {
              await logger.log("INFO", "[gmail-login] Found password input on stale selection URL — filling password");
              await pwdInput.first().fill(loginPassword);
              await clickNext(page, logger, 0, "password");
              await waitForNextState(page, 5000);
            }
          }
          // Skip to next round
          await page.waitForTimeout(800);
          continue;
        }

        const handled = await handleChallengeSelection(page, credentials, logger);
        await logger.log("INFO", `[gmail-login] handleChallengeSelection returned: ${handled}`);
        if (!handled) {
          const detail = `Challenge selection page with no automated option at ${roundUrl}`;
          await logger.log("WARN", `[gmail-login] Cannot auto-select challenge: ${detail}`);
          const waitMs = options.skipPhoneChallengeManualWait ? 0 : manualChallengeWaitMs;
          const resolved = await waitForManualChallengeResolution(page, logger, "VERIFICATION_REQUIRED", roundUrl, waitMs);
          if (resolved) {
            continue;
          }
          return { success: false, reason: "VERIFICATION_REQUIRED", detail };
        }
        // Wait for URL to actually leave /challenge/selection before proceeding.
        await logger.log("INFO", `[gmail-login] Waiting for URL to leave /challenge/selection...`);
        await page.waitForURL(
          (url) => !url.toString().includes("challenge/selection"),
          { timeout: 8000 }
        ).catch(() => {});
        const afterSelUrl = page.url();
        await logger.log("INFO", `[gmail-login] After selection wait, URL: ${afterSelUrl.substring(0, 120)}`);
        await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
        continue;
      } else {
        await logger.log("DEBUG", `[gmail-login] Round ${round + 1} URL does NOT contain 'challenge/selection'. URL=${roundUrl.substring(0, 120)}`);
      }

      // Identity verification pages (e.g. /challenge/ipe/verify) — automatically
      // click "Try another way" → QR-code sign-in option and return so the caller
      // can submit the `qr_rt` unlock with the QR now displayed on screen.
      if (!triedQrChallenge && roundUrl.includes("challenge/ipe")) {
        triedQrChallenge = true;
        await logger.log("INFO", `[gmail-login] Verification challenge page detected (${roundUrl.split("?")[0]}); trying QR-code sign-in path`);
        const qrAttempt = await trySwitchToQrChallenge(page, logger);
        if (qrAttempt.qrUrl) {
          await captureStepScreenshot(page, logger, "gmail-login-qr-challenge", "afterScreenshotPath").catch(() => {});
          await logger.log("INFO", "[gmail-login] ✅ QR verification page reached — returning VERIFICATION_REQUIRED for qr_rt unlock");
          return {
            success: false,
            reason: "VERIFICATION_REQUIRED",
            detail: `Google QR verification required at ${page.url()}`,
          };
        }
        if (qrAttempt.clickedTryAnotherWay || qrAttempt.clickedQrOption || page.url().includes("challenge/selection")) {
          await logger.log("INFO", `[gmail-login] QR switch navigated to ${page.url().substring(0, 120)}; continuing rounds`);
          await page.waitForTimeout(500);
          continue;
        }
        await logger.log("WARN", `[gmail-login] Could not reach QR verification option from ${roundUrl.split("?")[0]}; falling through`);
      }

      // Before treating device prompt / security key / SMS as an unrecoverable phone challenge,
      // try clicking "Try another way" once when we have TOTP or recovery email configured.
      if (
        !triedAnotherWay &&
        (totpSecret || credentials.recoveryEmail) &&
        (roundUrl.includes("challenge/dp") || roundUrl.includes("challenge/sk") || roundUrl.includes("challenge/ipp"))
      ) {
        const tryAnotherWayBtn = page.locator(
          'button:has-text("Try another way"), button:has-text("尝试其他方式"), button:has-text("嘗試其他方式"), ' +
          'button:has-text("More ways to verify"), a:has-text("Try another way"), [role="button"]:has-text("Try another way"), ' +
          'button:has-text("Use another"), span:has-text("Try another way")'
        ).first();
        const foundTryAnother = await tryAnotherWayBtn.waitFor({ state: "visible", timeout: 3000 }).then(() => true).catch(() => false);
        if (foundTryAnother) {
          triedAnotherWay = true;
          await logger.log("INFO", `[gmail-login] On ${roundUrl.split("?")[0]} — clicking "Try another way" to switch to TOTP`);
          await tryAnotherWayBtn.click().catch(() => {});
          await page.waitForURL((url) => url.toString() !== roundUrl, { timeout: 8000 }).catch(() => {});
          await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
          continue;
        } else {
          const btnTexts = await page.locator("button, a").allInnerTexts().catch(() => []);
          const sample = btnTexts.map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 12).join(" | ");
          await logger.log("INFO", `[gmail-login] No "Try another way" found on ${roundUrl.split("?")[0]}; buttons=[${sample}]`);
        }
      }

      // Phone / SMS / push notification challenge (unhandled)
      // IMPORTANT: Skip this check when URL is still on /challenge/totp — after TOTP
      // submission the page may briefly show residual data-challengetype elements
      // from the challenge selection UI, causing false positive phone detection.
      if (!roundUrl.includes("/challenge/totp")) {
        const phoneChallenge = page.locator(
          'div[data-challengetype="12"], div[data-challengetype="9"], ' +
          'input[autocomplete="tel"], input[name="phoneNumberId"], ' +
          '[aria-label*="phone" i], [aria-label*="电话" i], [aria-label*="手機" i]'
        );
        if ((await phoneChallenge.count()) > 0 || await isPhoneChallengePage(page)) {
          const detail = `Phone/SMS verification required at ${roundUrl}`;
          await logger.log("WARN", `[gmail-login] Unhandled phone challenge: ${detail}`);
          const resolved = await waitForManualChallengeResolution(page, logger, "PHONE_CHALLENGE", roundUrl, phoneChallengeWaitMs);
          if (resolved) {
            continue;
          }
          return { success: false, reason: "PHONE_CHALLENGE", detail };
        }
      }

      // Unknown state — brief wait before next round
      await page.waitForTimeout(800);
    }

    // Exhausted rounds without success
    const finalUrl = page.url();
    if (finalUrl.includes(SUCCESS_DOMAIN)) {
      await logger.log("INFO", "[gmail-login] Login successful (after all rounds)");
      return { success: true };
    }

    // Still stuck on a verification challenge page (e.g. /challenge/ipe/verify)
    if (isQrSwitchCandidateUrl(finalUrl)) {
      const detail = `Google verification challenge not completed. Final URL: ${finalUrl}`;
      await logger.log("WARN", `[gmail-login] ${detail}`);
      return { success: false, reason: "VERIFICATION_REQUIRED", detail };
    }

    // If still on TOTP challenge page → TOTP secret is wrong (not a generic unknown)
    if (finalUrl.includes("challenge/totp")) {
      const detail = `TOTP密钥错误：连续多次验证码均被Google拒绝，请检查该账号的TOTP密钥是否正确`;
      await logger.log("ERROR", `[gmail-login] ${detail}`);
      return { success: false, reason: "VERIFICATION_REQUIRED", detail };
    }

    return {
      success: false,
      reason: "UNKNOWN",
      detail: `Login did not complete after challenge handling. Final URL: ${finalUrl}`,
    };
  } catch (err) {
    if (err instanceof UnrecoverableError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    await captureStepScreenshot(page, logger, "gmail-login-exception", "errorScreenshotPath");
    await logger.log("ERROR", `[gmail-login] Error during login: ${detail}`);

    // Network errors are transient — BullMQ should retry, never MANUAL_REVIEW
    const NETWORK_ERROR_PATTERNS = [
      "ERR_CONNECTION_RESET",
      "ERR_CONNECTION_REFUSED",
      "ERR_CONNECTION_CLOSED",
      "ERR_TIMED_OUT",
      "ERR_NAME_NOT_RESOLVED",
      "ERR_INTERNET_DISCONNECTED",
      "ERR_NETWORK_CHANGED",
      "ERR_PROXY_CONNECTION_FAILED",
      "ERR_SOCKS_CONNECTION_FAILED",
      "ERR_EMPTY_RESPONSE",
      "ERR_SSL",
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "Target closed",
      "Browser closed",
      "Session closed",
      "browser has been closed",
      "Execution context was destroyed",
    ];
    const isNetworkError = NETWORK_ERROR_PATTERNS.some((p) => detail.includes(p));
    if (isNetworkError) {
      return { success: false, reason: "TRANSIENT" as const, detail };
    }

    return { success: false, reason: "UNKNOWN", detail };
  }
}

type ChallengeSelectionState = {
  hasChallenge: boolean;
  bodySnippet: string;
  hasVisibleEmailInput: boolean;
  hasVisiblePwdInput: boolean;
  challengeCount: number;
  visibleChallengeCount: number;
  emailInputCount: number;
  pwdInputCount: number;
};

async function readChallengeSelectionState(page: Page): Promise<ChallengeSelectionState> {
  const raw = await page.evaluate(() => {
    const isVisible = (el: Element): boolean => {
      const element = el as HTMLElement;
      const style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        return false;
      }
      const rect = element.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0 || element.getClientRects().length > 0;
    };

    const challengeEls = Array.from(document.querySelectorAll('[data-challengetype]'));
    const emailInputs = Array.from(document.querySelectorAll('input[type="email"], input#identifierId'));
    const pwdInputs = Array.from(document.querySelectorAll('input[type="password"]:not([aria-hidden="true"]):not([name="hiddenPassword"])'));
    const visibleChallengeCount = challengeEls.filter(isVisible).length;
    const visibleEmailInputCount = emailInputs.filter(isVisible).length;
    const visiblePwdInputCount = pwdInputs.filter(isVisible).length;

    return {
      hasChallenge: visibleChallengeCount > 0,
      bodySnippet: document.body?.innerText?.slice(0, 200) || "",
      hasVisibleEmailInput: visibleEmailInputCount > 0,
      hasVisiblePwdInput: visiblePwdInputCount > 0,
      challengeCount: challengeEls.length,
      visibleChallengeCount,
      emailInputCount: emailInputs.length,
      pwdInputCount: pwdInputs.length,
    };
  }).catch(() => null);

  const state = typeof raw === "object" && raw ? raw as Partial<ChallengeSelectionState> : {};
  return {
    hasChallenge: Boolean(state.hasChallenge),
    bodySnippet: String(state.bodySnippet || ""),
    hasVisibleEmailInput: Boolean(state.hasVisibleEmailInput),
    hasVisiblePwdInput: Boolean(state.hasVisiblePwdInput),
    challengeCount: Number(state.challengeCount || 0),
    visibleChallengeCount: Number(state.visibleChallengeCount || 0),
    emailInputCount: Number(state.emailInputCount || 0),
    pwdInputCount: Number(state.pwdInputCount || 0),
  };
}

async function waitForChallengeSelectionState(page: Page, logger: TaskLogger): Promise<ChallengeSelectionState> {
  let state = await readChallengeSelectionState(page);

  if (!state.hasChallenge) {
    await page.locator(
      '[data-challengetype], li[role="link"], div[role="link"], button[data-challengetype]'
    ).first().waitFor({ state: "visible", timeout: 2000 }).catch(() => {});
    state = await readChallengeSelectionState(page);
  }

  await logger.log(
    "DEBUG",
    `[gmail-login] challenge/selection state: challenge=${state.hasChallenge} visibleChallenge=${state.visibleChallengeCount}/${state.challengeCount}, visibleEmail=${state.hasVisibleEmailInput} (${state.emailInputCount}), visiblePassword=${state.hasVisiblePwdInput} (${state.pwdInputCount}), body="${state.bodySnippet.replace(/\s+/g, " ").slice(0, 120)}"`
  );

  return state;
}

/**
 * Click the "Next" button with step-aware selectors.
 * @param step  "identifier" → only #identifierNext; "password" → only #passwordNext;
 *              omitted → generic selector for TOTP/other steps.
 */
async function clickNext(
  page: Page,
  logger: TaskLogger,
  retryRound = 0,
  step?: "identifier" | "password"
): Promise<void> {
  let selector: string;
  if (step === "identifier") {
    // Only match the email-step Next button — never the password-step one
    selector = '#identifierNext';
  } else if (step === "password") {
    // Only match the password-step Next button — never the email-step one
    selector = '#passwordNext';
  } else {
    // Generic: TOTP verify, age confirm, etc. — no #identifierNext/#passwordNext
    selector =
      'button:has-text("Next"), button:has-text("下一步"), ' +
      'button:has-text("繼續"), button:has-text("继续")';
  }

  const nextButton = page.locator(selector);
  if ((await nextButton.count()) > 0) {
    // Find the first VISIBLE button to avoid clicking hidden step buttons
    let btn = nextButton.first();
    for (let i = 0; i < await nextButton.count(); i++) {
      const nthBtn = nextButton.nth(i);
      const isVisible = typeof nthBtn.isVisible === "function" ? await nthBtn.isVisible().catch(() => false) : true;
      if (isVisible) {
        btn = nthBtn;
        break;
      }
    }

    if (retryRound >= 2) {
      // Escalation: use JavaScript click to bypass any overlay
      try {
        await btn.evaluate((el: HTMLElement) => el.click());
        await logger.log("INFO", "[gmail-login] Used JS click for Next button");
      } catch {
        // Element may have been removed — fall back to Enter key
        await page.keyboard.press("Enter");
      }
    } else {
      try {
        await btn.click({ timeout: 3000 });
      } catch {
        // Playwright click failed (intercepted/timeout) — try JS click, then Enter
        try {
          await btn.evaluate((el: HTMLElement) => el.click());
          await logger.log("WARN", "[gmail-login] Playwright click failed, used JS click fallback");
        } catch {
          await page.keyboard.press("Enter");
          await logger.log("WARN", "[gmail-login] Both click methods failed, used Enter key");
        }
      }
    }
  } else {
    await page.keyboard.press("Enter");
  }
}

/**
 * Detect and dismiss Google's "Something went wrong / Restart" error popup.
 * Returns true if the popup was found and Restart was clicked (caller should retry the step).
 */
async function dismissErrorPopup(page: Page, logger: TaskLogger): Promise<boolean> {
  const restartBtn = page.locator(
    'button:has-text("Restart"), button:has-text("重新開始"), button:has-text("重新启动"), ' +
    'button:has-text("重试"), button:has-text("重試")'
  );
  if ((await restartBtn.count()) === 0) return false;

  await logger.log("WARN", "[gmail-login] 'Something went wrong' popup detected — clicking Restart");
  await restartBtn.first().click();
  await page.waitForTimeout(1500);
  await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => { });
  return true;
}

/** Handle TOTP 2FA challenge */
async function handleTotp(
  page: Page,
  input: import("playwright").Locator,
  totpSecret: string | null | undefined,
  logger: TaskLogger,
  loginEmail?: string,
  forceNewCode = false
): Promise<GmailLoginResult> {
  await logger.log("INFO", "[gmail-login] TOTP 2FA challenge detected");

  if (!totpSecret) {
    return {
      success: false,
      reason: "VERIFICATION_REQUIRED",
      detail: "TOTP 2FA required but Account.totpSecret is not configured",
    };
  }

  // Wait for a fresh TOTP code:
  //  - forceNewCode=true (retry): always wait for next 30s window
  //  - forceNewCode=false (first): only wait if about to expire (<5s)
  const remaining = totpSecondsRemaining();
  if (forceNewCode || remaining < 8) {
    const waitSecs = remaining + 1;
    await logger.log("INFO", `[gmail-login] Waiting ${waitSecs}s for fresh TOTP`);
    await page.waitForTimeout(waitSecs * 1000);
  }

  let code: string;
  try {
    code = generateTOTP(totpSecret, loginEmail);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    await logger.log("ERROR", `[gmail-login] TOTP generation failed: ${detail}`);
    return {
      success: false,
      reason: "VERIFICATION_REQUIRED",
      detail: `TOTP secret is invalid — ${detail}`,
    };
  }

  await logger.log("INFO", `[gmail-login] Generated TOTP: ${code.slice(0, 2)}****`);

  // After the wait, the page may have changed (Google timeout/redirect).
  // Re-check if the input is still available before filling.
  try {
    await input.waitFor({ state: "visible", timeout: 3000 });
  } catch {
    await logger.log("WARN", "[gmail-login] TOTP input gone after wait — page state changed");
    return { success: false, reason: "TRANSIENT" as const, detail: "TOTP input disappeared during code wait" };
  }

  await input.fill(code);

  // Submit via Enter key — more reliable than clicking the Verify button,
  // because Google's kPY6ve overlay div intercepts pointer events during processing.
  await page.keyboard.press("Enter");

  await logger.log("INFO", "[gmail-login] TOTP submitted");
  markTotpUsed();
  return { success: true }; // Provisional — outer loop will verify URL
}

/** Handle age / birthday verification — fill 1990-01-01 */
async function detectTotpWrongCode(page: Page): Promise<string | null> {
  const text = await page.locator("body").innerText({ timeout: 2000 }).catch(() => "");
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return null;

  const lower = normalized.toLowerCase();
  const isWrongCode =
    lower.includes("wrong code") ||
    lower.includes("invalid code") ||
    lower.includes("incorrect code") ||
    (lower.includes("try again") && lower.includes("code"));

  return isWrongCode ? normalized.slice(0, 200) : null;
}

async function handleAgVerification(page: Page, logger: TaskLogger): Promise<void> {
  await logger.log("INFO", "[gmail-login] Age/birthday verification detected, filling 1990-01-01");

  // Month (select element)
  const monthSelect = page.locator('select[id*="month" i], select[name*="month" i]');
  if ((await monthSelect.count()) > 0) {
    await monthSelect.first().selectOption({ value: "1" }); // January
  }

  // Day (input)
  const dayInput = page.locator('input[id*="day" i], input[name*="day" i]');
  if ((await dayInput.count()) > 0) {
    await dayInput.first().fill("1");
  }

  // Year (input)
  const yearInput = page.locator('input[id*="year" i], input[name*="year" i]');
  if ((await yearInput.count()) > 0) {
    await yearInput.first().fill("1990");
  }

  // Confirm
  const nextBtn = page.locator(
    'button:has-text("Next"), button:has-text("下一步"), ' +
    'button:has-text("Confirm"), button:has-text("確認"), button:has-text("确认")'
  );
  if ((await nextBtn.count()) > 0) {
    await nextBtn.first().click();
  } else {
    await page.keyboard.press("Enter");
  }

  await logger.log("INFO", "[gmail-login] Birthday submitted");
}

/** Safe breakout navigation to myaccount to handle redirects/interruptions robustly */
async function safeGotoMyAccount(page: Page, logger: TaskLogger): Promise<void> {
  try {
    await page.goto("https://myaccount.google.com/?hl=en", {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
  } catch (err: any) {
    const msg = err?.message || String(err);
    const finalUrl = page.url();
    const isInterrupted = msg.toLowerCase().includes("interrupted") || msg.toLowerCase().includes("abort");
    const isOnMyAccount = finalUrl.includes("myaccount.google.com") || finalUrl.includes("google.com");
    if (isInterrupted || isOnMyAccount) {
      await logger.log("INFO", `[gmail-login] safeGotoMyAccount: Navigation redirected/interrupted/aborted, but successfully landed on Google/myaccount: ${finalUrl}`);
    } else {
      await logger.log("WARN", `[gmail-login] safeGotoMyAccount: Navigation error: ${msg}`);
      throw err;
    }
  }
}


/**
 * Handle Google's account recovery / device security pages.
 * Covers both gds.google.com/web/recoveryoptions and gds.google.com/web/landing.
 * Attempts to dismiss by clicking skip/confirm/done variants.
 * Returns true if successfully dismissed, false if no actionable button found.
 */
async function handleRecoveryOptions(page: Page, logger: TaskLogger): Promise<boolean> {
  await logger.log("INFO", "[gmail-login] Account recovery/GDS page detected — trying to skip");

  // GDS pages are SPAs — wait for content to render
  await page.waitForTimeout(1500);
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => { });

  // Broad set of buttons that can dismiss GDS / recovery pages.
  // GDS is a multi-card flow: recoveryoptions → welcome → homeaddress.
  // Try up to 3 rounds to click through all cards.
  for (let cardRound = 0; cardRound < 3; cardRound++) {
    // Check if we already left GDS
    const currentUrl = page.url();
    if (!currentUrl.includes("gds.google.com")) {
      await logger.log("INFO", `[gmail-login] Left GDS flow after ${cardRound} card(s)`);
      return true;
    }

    const dismissBtn = page.locator([
      // Cancel variants (recoveryoptions page)
      'button:has-text("Cancel")',
      'a:has-text("Cancel")',
      'button:has-text("取消")',
      // Skip / Not now variants
      'button:has-text("Skip")',
      'button:has-text("Not now")',
      'button:has-text("No thanks")',
      'button:has-text("以后再说")',
      'button:has-text("以後再說")',
      'button:has-text("稍後")',
      'button:has-text("稍后")',
      'button:has-text("不用了")',
      'a:has-text("Skip")',
      'a:has-text("Not now")',
      'a:has-text("No thanks")',
      'a:has-text("不用了")',
      // GDS landing page — confirm / done variants
      'button:has-text("Yes, it was me")',
      'button:has-text("Yes")',
      'button:has-text("Done")',
      'button:has-text("Continue")',
      'button:has-text("Confirm")',
      'button:has-text("完成")',
      'button:has-text("继续")',
      'button:has-text("繼續")',
      'button:has-text("確認")',
      'button:has-text("确认")',
      'button:has-text("是的")',
      'button:has-text("是，是我本人")',
      'a:has-text("Done")',
      'a:has-text("Continue")',
      'a:has-text("完成")',
      'a:has-text("继续")',
      // Material design raised buttons (GDS uses these)
      'div[role="button"]:has-text("Yes")',
      'div[role="button"]:has-text("Done")',
      'div[role="button"]:has-text("Continue")',
      'div[role="button"]:has-text("Skip")',
      'div[role="button"]:has-text("No thanks")',
      'div[role="button"]:has-text("Cancel")',
    ].join(", "));

    const btnCount = await dismissBtn.count();
    if (btnCount > 0) {
      // Iterate all matched buttons to find the first VISIBLE one.
      // GDS cards keep hidden buttons from previous/next card states in the DOM,
      // so .first() often picks an invisible button (e.g. hidden Cancel from card 1
      // while the current card only shows Skip).
      let clicked = false;
      for (let bi = 0; bi < btnCount; bi++) {
        const btn = dismissBtn.nth(bi);
        const isVisible = await btn.isVisible().catch(() => false);
        if (!isVisible) continue;
        const btnText = await btn.textContent().catch(() => "?");
        try {
          await btn.click({ timeout: 3000 });
          await logger.log("INFO", `[gmail-login] Clicked "${btnText?.trim()}" on GDS card ${cardRound + 1}`);
          clicked = true;
          break;
        } catch {
          // This visible button failed to click — try next one
          continue;
        }
      }
      if (clicked) {
        await page.waitForTimeout(1500);
        await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => { });
        continue;
      }
      // All buttons exist but none clickable — break to fallback
      await logger.log("WARN", `[gmail-login] ${btnCount} dismiss buttons found but none clickable on GDS card ${cardRound + 1} — breaking to fallback`);
      break;
    }

    // No dismiss button found on this card (e.g. homeaddress has only ← and Save)
    await logger.log("WARN", `[gmail-login] No dismiss button on GDS card ${cardRound + 1} — breaking to fallback`);
    break;
  }

  // Fallback: if still on gds.google.com, navigate directly to myaccount.
  // This reliably exits any GDS setup flow while preserving the login session.
  const afterUrl = page.url();
  if (afterUrl.includes("gds.google.com")) {
    await logger.log("INFO", "[gmail-login] GDS flow still active — navigating directly to myaccount");
    await safeGotoMyAccount(page, logger);
    await page.waitForTimeout(1000);
  }

  return true;
}

/**
 * Handle Google's speedbump / interstitial pages (e.g. passkey enrollment).
 * These are non-blocking promotional pages shown after successful authentication.
 * Tries skip/dismiss buttons first, then falls back to direct myaccount navigation.
 */
async function handleSpeedbump(page: Page, logger: TaskLogger): Promise<void> {
  await logger.log("INFO", `[gmail-login] Speedbump/interstitial detected — attempting to skip`);

  await page.waitForTimeout(1000);
  await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => { });

  // Try all known dismiss buttons for speedbump pages
  const dismissBtn = page.locator([
    // English variants
    'button:has-text("Not now")',
    'button:has-text("Skip")',
    'button:has-text("Maybe later")',
    'button:has-text("No thanks")',
    'button:has-text("Cancel")',
    'a:has-text("Not now")',
    'a:has-text("Skip")',
    'a:has-text("Maybe later")',
    'a:has-text("No thanks")',
    // Chinese variants
    'button:has-text("以后再说")',
    'button:has-text("以後再說")',
    'button:has-text("稍后")',
    'button:has-text("稍後")',
    'button:has-text("不用了")',
    'button:has-text("跳过")',
    'button:has-text("跳過")',
    'button:has-text("取消")',
    'a:has-text("以后再说")',
    'a:has-text("以後再說")',
    'a:has-text("不用了")',
    'a:has-text("跳过")',
    'a:has-text("跳過")',
    // Material design role="button" variants
    'div[role="button"]:has-text("Not now")',
    'div[role="button"]:has-text("Skip")',
    'div[role="button"]:has-text("Maybe later")',
    'div[role="button"]:has-text("No thanks")',
  ].join(", "));

  if ((await dismissBtn.count()) > 0) {
    const btnText = await dismissBtn.first().textContent().catch(() => "?");

    // Google's speedbump pages often render the dismiss button outside the
    // viewport, causing Playwright's actionability checks to fail with
    // "element is outside of the viewport".  Use scrollIntoView + JS click
    // to bypass this reliably.
    try {
      await dismissBtn.first().evaluate((el: HTMLElement) => {
        el.scrollIntoView({ block: "center", inline: "center" });
      });
      await page.waitForTimeout(500);
      // Try Playwright click first (with short timeout), fall back to JS click
      try {
        await dismissBtn.first().click({ timeout: 3000 });
      } catch {
        await dismissBtn.first().evaluate((el: HTMLElement) => el.click());
        await logger.log("INFO", "[gmail-login] Used JS click fallback for speedbump dismiss");
      }
    } catch {
      // scrollIntoView or JS click failed — fall back to direct navigation
      await logger.log("WARN", "[gmail-login] Could not click speedbump dismiss button — navigating to myaccount");
      await safeGotoMyAccount(page, logger);
      await page.waitForTimeout(1000);
      return;
    }

    await logger.log("INFO", `[gmail-login] Clicked "${btnText?.trim()}" to dismiss speedbump`);
    await page.waitForTimeout(1500);
    await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => { });
    return;
  }

  // No dismiss button found — navigate directly to myaccount to break out
  await logger.log("WARN", "[gmail-login] No dismiss button found on speedbump — navigating to myaccount");
  await safeGotoMyAccount(page, logger);
  await page.waitForTimeout(1000);
}

/**
 * Handle Google's challenge/selection page (verification method picker).
 *
 * When Google requires additional verification, it sometimes presents a page
 * listing available methods (TOTP, SMS, phone prompt, security key, etc.).
 * This function scans the list and clicks the TOTP / Google Authenticator
 * option so the outer loop can handle the TOTP input on the next round.
 *
 * Returns true if a suitable option was clicked, false if no automatable
 * method was found (caller should return VERIFICATION_REQUIRED).
 */
async function handleChallengeSelection(
  page: Page,
  credentials: LoginCredentials,
  logger: TaskLogger
): Promise<boolean> {
  const { totpSecret, recoveryEmail } = credentials;
  await logger.log("INFO", `[gmail-login] handleChallengeSelection called. totpSecret=${totpSecret ? 'YES(len=' + totpSecret.length + ')' : 'NO/EMPTY'}, recoveryEmail=${recoveryEmail ? 'YES' : 'NO'}, URL=${page.url().substring(0, 100)}`);

  // Wait for the page to fully render
  await page.waitForTimeout(2000);
  await page.waitForLoadState("domcontentloaded").catch(() => { });

  // Dump all page text and data-challengetype elements for debugging
  const pageDebugInfo = await page.evaluate(() => {
    const challengeEls = document.querySelectorAll('[data-challengetype]');
    const challengeItems = Array.from(challengeEls).map(el => ({
      tag: el.tagName,
      type: el.getAttribute('data-challengetype'),
      index: el.getAttribute('data-challengeindex'),
      text: (el as HTMLElement).innerText?.trim().slice(0, 100),
      classes: el.className?.slice(0, 60),
    }));
    const allLinks = document.querySelectorAll('li, div[role="link"], a[role="link"], button');
    const linkItems = Array.from(allLinks).slice(0, 15).map(el => ({
      tag: el.tagName,
      role: el.getAttribute('role'),
      text: (el as HTMLElement).innerText?.trim().slice(0, 100),
    }));
    const bodyText = document.body?.innerText?.slice(0, 500) || '';
    return { challengeItems, linkItems, bodyText };
  });
  await logger.log("INFO", `[gmail-login] Page debug - challengeElements: ${JSON.stringify(pageDebugInfo.challengeItems)}`);
  await logger.log("INFO", `[gmail-login] Page debug - links/buttons: ${JSON.stringify(pageDebugInfo.linkItems)}`);
  await logger.log("DEBUG", `[gmail-login] Page debug - bodyText: ${pageDebugInfo.bodyText.substring(0, 300)}`);

  // Known challenge types:
  //   6  = TOTP (Google Authenticator)
  //   12 = Phone prompt (push notification)
  //   9  = SMS verification
  //   13 = Phone call
  //   8  = Backup codes

  // Priority 1: TOTP (challengetype=6) — fully automatable if totpSecret is set
  if (totpSecret) {
    const totpOption = page.locator(
      'div[data-challengetype="6"], ' +
      'li[data-challengetype="6"], ' +
      'button[data-challengetype="6"], ' +
      '[data-challengeindex][data-challengetype="6"], ' +
      '[data-challengetype="6"]'
    );
    const totpCount = await totpOption.count();
    await logger.log("INFO", `[gmail-login] TOTP data-challengetype=6 elements found: ${totpCount}`);
    if (totpCount > 0) {
      const option = totpOption.first();
      try {
        await option.click({ timeout: 3000 });
        await logger.log("INFO", "[gmail-login] ✅ Clicked TOTP option via data-challengetype=6");
      } catch (clickErr: any) {
        await logger.log("WARN", `[gmail-login] Click failed (${clickErr.message}), trying JS click`);
        await option.evaluate((el: HTMLElement) => {
          const target =
            el.closest('[role="link"], [role="button"], li, button, a, div[data-challengetype]') as HTMLElement | null;
          (target ?? el).click();
        });
        await logger.log("INFO", "[gmail-login] ✅ JS-clicked TOTP option");
      }
      return true;
    }

    // Fallback: look for text-based TOTP option
    await logger.log("INFO", "[gmail-login] No data-challengetype=6, trying text-based TOTP selectors...");
    const totpTextOption = page.locator([
      // EN
      'li:has-text("Google Authenticator")',
      'li:has-text("Authenticator")',
      'li:has-text("verification code")',
      // 简中
      'li:has-text("身份验证器")',
      'li:has-text("验证器")',
      'li:has-text("验证码")',
      // 繁中
      'li:has-text("驗證器")',
      'li:has-text("驗證碼")',
      // 日本語
      'li:has-text("認証システム")',
      'li:has-text("確認コード")',
      // 한국어
      'li:has-text("Google OTP")',
      'li:has-text("인증 앱")',
      'li:has-text("인증기")',
      'li:has-text("인증 코드")',
      // Tiếng Việt
      'li:has-text("Trình xác thực")',
      'li:has-text("Mã xác minh")',
      // div[role="link"] variants (same keywords)
      'div[role="link"]:has-text("Google Authenticator")',
      'div[role="link"]:has-text("Authenticator")',
      'div[role="link"]:has-text("身份验证器")',
      'div[role="link"]:has-text("驗證器")',
      'div[role="link"]:has-text("認証システム")',
      'div[role="link"]:has-text("Google OTP")',
      'div[role="link"]:has-text("Trình xác thực")',
      // <a> variants
      'a:has-text("Google Authenticator")',
      'a:has-text("Authenticator")',
      'a:has-text("認証システム")',
      'a:has-text("Google OTP")',
      // Plain div variants (Google sometimes renders options as plain divs with jscontroller)
      'div[jscontroller]:has-text("Google Authenticator")',
      'div[jscontroller]:has-text("Authenticator")',
      'div[jscontroller]:has-text("身份验证器")',
      'div[jscontroller]:has-text("验证器")',
      'div[jscontroller]:has-text("驗證器")',
      'div[jscontroller]:has-text("認証システム")',
      'div[jscontroller]:has-text("Google OTP")',
      'div[jscontroller]:has-text("인증 앱")',
      'div[jscontroller]:has-text("Trình xác thực")',
    ].join(", "));
    const textCount = await totpTextOption.count();
    await logger.log("INFO", `[gmail-login] Text-based TOTP option count: ${textCount}`);
    if (textCount > 0) {
      const firstText = await totpTextOption.first().innerText().catch(() => '(unknown)');
      await logger.log("INFO", `[gmail-login] Clicking text-based TOTP option: "${firstText.trim().substring(0, 80)}"`);
      await totpTextOption.first().click();
      await logger.log("INFO", "[gmail-login] ✅ Selected TOTP option via text match");
      return true;
    }
    await logger.log("WARN", "[gmail-login] totpSecret is set but NO matching TOTP elements found on page");
  } else {
    await logger.log("WARN", "[gmail-login] totpSecret is null/empty — cannot auto-select TOTP");
  }

  // Priority 2: Recovery Email (if recoveryEmail is set)
  if (recoveryEmail) {
    const recoveryOption = page.locator([
      'li:has-text("Confirm your recovery email")',
      'li:has-text("辅助邮箱")',
      'li:has-text("備用電子郵件")',
      'div[role="link"]:has-text("Confirm your recovery email")',
      'div[role="link"]:has-text("辅助邮箱")',
      'div[role="link"]:has-text("備用電子郵件")',
      'a:has-text("Confirm your recovery email")',
      'a:has-text("辅助邮箱")',
    ].join(", "));
    const recoveryCount = await recoveryOption.count();
    if (recoveryCount > 0) {
      await recoveryOption.first().click();
      await logger.log("INFO", "[gmail-login] ✅ Selected Recovery Email option from challenge selection");
      return true;
    }
  }

  // No automatable option found — log available options for debugging
  const allOptions = await page.evaluate(() => {
    const items = document.querySelectorAll(
      '[data-challengetype], li[role="link"], div[role="link"]'
    );
    return Array.from(items).map((el) => ({
      type: el.getAttribute("data-challengetype"),
      text: (el as HTMLElement).innerText?.trim().slice(0, 80),
    }));
  });
  await logger.log(
    "WARN",
    `[gmail-login] No automatable challenge option found. Available: ${JSON.stringify(allOptions)}`
  );

  return false;
}

export async function waitForManualChallengeResolution(
  page: Page,
  logger: TaskLogger,
  kind: "CAPTCHA" | "PHONE_CHALLENGE" | "VERIFICATION_REQUIRED",
  initialUrl: string,
  waitMs: number
): Promise<boolean> {
  if (waitMs <= 0) {
    return false;
  }
  const interactive = manualWindowEnabled();
  const deadline = Date.now() + waitMs;
  await logger.checkCancelled();
  try {
    const shown = interactive && await setTaskWindow(page, "normal");
    const hint = shown ? "请在弹出的 AdsPower 窗口完成验证" : "请手动切换到对应的 AdsPower 窗口完成验证";
    const prompt = kind === "PHONE_CHALLENGE" ? "正在等你按 Google 提示用手机验证" : "等待人工验证";
    await logger.log("WARN", `[gmail-login] ${kind} ${prompt}，${hint}，最长 ${Math.ceil(waitMs / 60000)} 分钟`);
    while (!page.isClosed() && Date.now() < deadline) {
      await page.waitForTimeout(Math.min(MANUAL_CHALLENGE_POLL_MS, deadline - Date.now())).catch(() => {});
      await logger.checkCancelled();
      if (page.isClosed() || Date.now() >= deadline) break;
      await page.waitForLoadState("domcontentloaded", { timeout: 1000 }).catch(() => {});
      const current = page.url();
      const url = new URL(current);
      if (url.protocol !== "https:") continue;
      if (url.hostname === SUCCESS_DOMAIN || url.hostname === "mail.google.com") {
        await logger.log("INFO", "[gmail-login] 人工验证后已登录，继续原任务");
        return true;
      }
      if (url.hostname !== "accounts.google.com") continue;
      if (await isCaptchaPage(page, current).catch(() => true)) continue;
      if (await isPhoneChallengePage(page).catch(() => true)) continue;
      if (url.pathname.includes("/challenge/selection")) continue;
      const passwordReady = await page.locator('input[type="password"]').first().isVisible().catch(() => false);
      if (!passwordReady && (url.pathname === new URL(initialUrl).pathname ||
          !/\/challenge\/(pwd|totp)(?:\/|$)/.test(url.pathname))) continue;
      await logger.log("INFO", "[gmail-login] 已离开人工验证页，继续原登录流程");
      return true;
    }
    await logger.log("WARN", page.isClosed() ? "验证窗口已关闭" : "等待人工验证超时");
    return false;
  } finally {
    if (interactive) await setTaskWindow(page, "minimized");
  }
}

async function waitForPostTotpState(
  page: Page,
  logger: TaskLogger,
  initialUrl: string,
  timeoutMs: number
): Promise<"phone" | "success" | "changed" | "same"> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (page.isClosed()) return "changed";
    await page.waitForTimeout(1000);
    await page.waitForLoadState("domcontentloaded", { timeout: 1000 }).catch(() => {});

    const currentUrl = page.url();
    if (currentUrl.includes(SUCCESS_DOMAIN) || currentUrl.includes("mail.google.com")) {
      return "success";
    }
    if (await isPhoneChallengePage(page).catch(() => false)) {
      return "phone";
    }
    if (currentUrl !== initialUrl && !currentUrl.includes("/challenge/totp")) {
      await logger.log("INFO", `[gmail-login] Post-TOTP page changed: ${currentUrl}`);
      return "changed";
    }
  }
  return page.url() === initialUrl ? "same" : "changed";
}

/** Detect phone/push/SMS challenge pages heuristically */
async function isPhoneChallengePage(page: Page): Promise<boolean> {
  const url = page.url();
  // URL-based: these paths are unambiguously phone/push challenges
  if (url.includes("challenge/dp") || url.includes("challenge/ipp") || url.includes("challenge/sk") || url.includes("challenge/iap")) {
    return true;
  }
  // DOM-specific selectors: phone number input or challengetype 9/12 on current page
  // (data-challengetype 9=SMS, 12=phone prompt — do NOT use text heuristics like
  // "verification code" or "验证码" because those also appear on TOTP input pages,
  // causing false positives when the page is mid-transition from selection→TOTP)
  const hasPhoneInput = await page
    .locator(
      'input[autocomplete="tel"], input[name="phoneNumberId"], ' +
      'div[data-challengetype="12"], div[data-challengetype="9"]'
    )
    .count();
  if (hasPhoneInput > 0) return true;

  // Only use text heuristics that are specific to phone/push flows and
  // would NOT appear on a TOTP code-entry page
  const bodyText = await page.evaluate(() => document.body?.innerText ?? "");
  const lowerText = bodyText.toLowerCase();
  return (
    lowerText.includes("get a verification code") ||
    lowerText.includes("google will send a verification code") ||
    lowerText.includes("verify it’s you") ||
    lowerText.includes("verify it's you") ||
    lowerText.includes("there is something unusual about your activity") ||
    lowerText.includes("google prompt") ||
    lowerText.includes("check your phone") ||
    lowerText.includes("查看您的手机") ||
    lowerText.includes("查看您的手機") ||
    lowerText.includes("open the google app") ||
    lowerText.includes("google sent a notification") ||
    lowerText.includes("tap yes on the prompt") ||
    lowerText.includes("打开 google 应用") ||
    lowerText.includes("打开 google app") ||
    lowerText.includes("在您的手机或平板电脑上打开 google") ||
    lowerText.includes("在您的手機或平板電腦上打開 google") ||
    lowerText.includes("点击“是”") ||
    lowerText.includes("点击 \"是\"") ||
    lowerText.includes("點擊“是”")
  );
}

/** Detect account locked/disabled pages */
async function isAccountLockedPage(page: Page, url: string): Promise<boolean> {
  if (
    url.includes("deniedsignin") ||
    url.includes("AccountDisabled") ||
    url.includes("/disabled") ||     // path segment, not substring
    url.includes("disabled?") ||     // disabled as final path with query
    url.includes("account/suspended")
  ) {
    return true;
  }
  const bodyText = await page.evaluate(() => document.body?.innerText ?? "");
  return (
    bodyText.includes("account has been disabled") ||
    bodyText.includes("account is disabled") ||
    bodyText.includes("此帐号已被停用") ||
    bodyText.includes("此帳戶已被停用") ||
    bodyText.includes("帐号已被暂停") ||
    bodyText.includes("帳號已被暫停") ||
    bodyText.includes("Your account has been suspended")
  );
}

/** Detect CAPTCHA / reCAPTCHA / inline image CAPTCHA challenge pages */
async function isCaptchaPage(page: Page, url: string): Promise<boolean> {
  if (url.includes("challenge/recaptcha") || url.includes("challenge/coaptcha")) {
    return true;
  }
  // Check for reCAPTCHA iframe
  const hasRecaptcha = await page
    .locator('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], #captcha, .g-recaptcha')
    .count();
  if (hasRecaptcha > 0) return true;
  // Check for Google's inline image CAPTCHA on identifier/challenge pages
  const inlineCaptcha = page.locator('img#captchaimg, input[name="ca"], input#ca');
  if ((await inlineCaptcha.count()) > 0 && await inlineCaptcha.first().isVisible().catch(() => false)) {
    return true;
  }
  const bodyText = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
  return INLINE_CAPTCHA_TEXT_RE.test(bodyText);
}
