/**
 * Automatic Google 2nd-verification (phone/QR SMS) unlock client.
 *
 * Integrates with dispatch.aimgen.tech/sms-unlock (`auto_sms` mode):
 *   1. POST /api/sms-unlock/validate — pick an available CDK (single-use GUNLOCKSMS-* or metered GUNLOCKBILL-*)
 *   2. POST /api/sms-unlock/submit   — submit `email----password----totp`
 *   3. GET  /api/sms-unlock/status   — poll until `succeeded` or `failed`
 *
 * Note: Never used for CAPTCHA / reCAPTCHA challenges — only for Google phone/SMS/QR
 * verification challenges (`PHONE_CHALLENGE` or phone/QR `VERIFICATION_REQUIRED`).
 */

import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import type { gmailLogin, LoginCredentials } from "./gmail-login";
import type { TaskLogger } from "./task-logger";
import { proxyAwareFetch } from "./egress";
import { extractGoogleQrUrlFromPage, trySwitchToQrChallenge } from "./google-qr-challenge";

type LoginFailure = Exclude<Awaited<ReturnType<typeof gmailLogin>>, { success: true }>;

const DEFAULT_BASE_URL = "https://dispatch.aimgen.tech";
const POLL_INTERVAL_MS = 4_000;
const DEFAULT_POLL_TIMEOUT_MS = 210_000;
const REQUEST_TIMEOUT_MS = 20_000;

export interface SmsUnlockResult {
  timedOut?: boolean;
  attempted: boolean;
  resolved: boolean;
  inputType?: "qr_rt" | "credentials";
  jobToken?: string;
  usedCode?: string;
  error?: string;
}

export interface SmsUnlockOptions {
  baseUrl?: string;
  codes?: string[];
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  /** Optional active Playwright page (already on QR challenge or logged in for validationUrl). */
  page?: Page;
  /** Account Refresh Token (1//...). Enables preferred passwordless `qr_rt` mode when QR is available. */
  refreshToken?: string | null;
  /** Google VALIDATION_REQUIRED URL to open in `page` to reach the QR verification page. */
  validationUrl?: string | null;
  /** Pre-decoded QR URL (primarily for callers/tests that already decoded the QR). */
  qrUrl?: string | null;
  /** Optional re-authentication handler if navigating to `validationUrl` triggers password/TOTP reauth. */
  reauth?: () => Promise<boolean>;
}

function resolveSmsUnlockCodesStorePath(): string | null {
  if (process.env.SMS_UNLOCK_CODES_FILE?.trim()) {
    return process.env.SMS_UNLOCK_CODES_FILE.trim();
  }
  const dbUrl = process.env.DATABASE_URL?.trim() || "";
  if (dbUrl.startsWith("file:")) {
    const dbPath = dbUrl.slice("file:".length);
    if (dbPath && path.isAbsolute(dbPath)) {
      return path.join(path.dirname(dbPath), "sms-unlock-codes.json");
    }
  }
  if (process.env.ROSETTA_DATA_DIR?.trim()) {
    return path.join(path.dirname(process.env.ROSETTA_DATA_DIR.trim()), "sms-unlock-codes.json");
  }
  return null;
}

function readPersistedSmsUnlockCodes(): string[] {
  const file = resolveSmsUnlockCodesStorePath();
  if (!file) return [];
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { codes?: unknown };
    if (Array.isArray(parsed?.codes)) {
      return parsed.codes.map((c) => String(c || "").trim()).filter(Boolean);
    }
  } catch { /* ignore corrupted file */ }
  return [];
}

/**
 * Parse configured SMS unlock CDKs from saved store (`/data/sms-unlock-codes.json`)
 * and env (`SMS_UNLOCK_CODES`). When `raw` is explicitly passed, only parses `raw`.
 */
export function getConfiguredSmsUnlockCodes(raw?: string): string[] {
  const parts: string[] = [];
  if (raw !== undefined) {
    parts.push(...raw.split(/[\s,;]+/));
  } else {
    parts.push(...readPersistedSmsUnlockCodes());
    if (process.env.SMS_UNLOCK_CODES) {
      parts.push(...process.env.SMS_UNLOCK_CODES.split(/[\s,;]+/));
    }
  }
  const seen = new Set<string>();
  const codes: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      codes.push(trimmed);
    }
  }
  return codes;
}

export function hasSmsUnlockCodes(raw?: string): boolean {
  return getConfiguredSmsUnlockCodes(raw).length > 0;
}

/**
 * Decide whether a failed `gmailLogin` result is eligible for SMS/QR unlock.
 * Explicitly excludes CAPTCHA, ACCOUNT_LOCKED, TRANSIENT, and bad-credential errors.
 */
export function isSmsUnlockEligible(
  result: LoginFailure
): boolean {
  if (result.reason === "PHONE_CHALLENGE") return true;
  if (result.reason !== "VERIFICATION_REQUIRED") return false;
  const detail = result.detail.toLowerCase();
  if (
    detail.includes("loginpassword is not configured") ||
    detail.includes("totp secret is invalid") ||
    detail.includes("totp密钥错误") ||
    detail.includes("wrong password") ||
    detail.includes("captcha") ||
    detail.includes("recaptcha")
  ) {
    return false;
  }
  return (
    detail.includes("phone") ||
    detail.includes("sms") ||
    detail.includes("qr") ||
    detail.includes("uplevelingstep") ||
    detail.includes("challenge/iap") ||
    detail.includes("challenge/ipp") ||
    detail.includes("challenge/selection") ||
    detail.includes("verification") ||
    detail.includes("verify")
  );
}

function formatAccountLine(credentials: LoginCredentials): string {
  const email = credentials.loginEmail.trim();
  const password = (credentials.loginPassword ?? "").trim();
  const totp = credentials.totpSecret?.trim();
  return totp ? `${email}----${password}----${totp}` : `${email}----${password}`;
}

function maskCode(code: string): string {
  if (code.length <= 12) return code;
  return `${code.slice(0, 10)}…${code.slice(-4)}`;
}

export { extractGoogleQrUrlFromPage } from "./google-qr-challenge";

async function resolveQrUrlForUnlock(
  page: Page,
  logger: Pick<TaskLogger, "log">,
  options: Pick<SmsUnlockOptions, "validationUrl" | "reauth">
): Promise<string | null> {
  try {
    if (options.validationUrl?.trim()) {
      await logger.log("INFO", "[sms-unlock] Navigating to validationUrl to capture QR code for qr_rt mode");
      await page.goto(options.validationUrl.trim(), { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      await page.waitForTimeout(2000).catch(() => {});
      if (options.reauth && page.url().startsWith("https://accounts.google.com/v3/signin")) {
        await options.reauth().catch(() => false);
        await page.waitForTimeout(2000).catch(() => {});
      }
    }

    // On verification pages (e.g. /challenge/ipe/verify) automatically click
    // "Try another way" and choose the QR-code sign-in option.
    const qrAttempt = await trySwitchToQrChallenge(page, logger);
    if (qrAttempt.qrUrl) return qrAttempt.qrUrl;

    // Poll briefly for QR code to render (Google sometimes loads QR asynchronously)
    for (let attempt = 0; attempt < 5; attempt++) {
      const qr = await extractGoogleQrUrlFromPage(page);
      if (qr) return qr;
      if (attempt === 1) {
        // Click a "Continue" / "Verify" / "Next" button if Google shows an interstitial before the QR code
        const btn = page
          .locator('button:visible, a[role="button"]:visible')
          .filter({ hasText: /^(continue|verify|next|继续|验证|下一步|繼續|驗證)$/i })
          .first();
        if (await btn.isVisible().catch(() => false)) {
          await btn.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(2000).catch(() => {});
          if (options.reauth && page.url().startsWith("https://accounts.google.com/v3/signin")) {
            await options.reauth().catch(() => false);
          }
        }
      }
      await page.waitForTimeout(1500).catch(() => {});
    }
  } catch {
    return null;
  }
  return null;
}

function buildSubmitPayload(
  selectedCode: string,
  credentials: LoginCredentials,
  qrRt?: { qrUrl: string; refreshToken: string }
): { inputType: "qr_rt" | "credentials"; body: Record<string, unknown> } {
  if (qrRt) {
    const isMetered = selectedCode.toUpperCase().startsWith("GUNLOCKBILL-");
    return {
      inputType: "qr_rt",
      body: {
        ...(isMetered ? { code: selectedCode } : { codes: [selectedCode] }),
        inputType: "qr_rt",
        qrItems: [{ qrUrl: qrRt.qrUrl, refreshToken: qrRt.refreshToken }],
      },
    };
  }
  return {
    inputType: "credentials",
    body: {
      code: selectedCode,
      accountLine: formatAccountLine(credentials),
    },
  };
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await proxyAwareFetch(undefined, url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!res.ok) {
    throw new Error(data.error || data.message || `HTTP ${res.status}`);
  }
  return data;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await proxyAwareFetch(undefined, url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!res.ok) {
    throw new Error(data.error || data.message || `HTTP ${res.status}`);
  }
  return data;
}

interface ValidateItem {
  code?: string;
  valid?: boolean;
  mode?: string;
  status?: string;
  canSubmit?: boolean;
}

interface ValidateResponse {
  ok?: boolean;
  serviceEnabled?: boolean;
  code?: string;
  mode?: string;
  canSubmit?: boolean;
  pollTimeoutSec?: number;
  items?: ValidateItem[];
  availableCodes?: string[];
  error?: string;
}

interface SmsUnlockJob {
  jobToken?: string;
  status?: string;
  stage?: string;
  phase?: string;
  message?: string;
  error?: string;
  failureCode?: string;
  failReason?: string;
  detail?: string;
}

interface SubmitResponse {
  ok?: boolean;
  job?: SmsUnlockJob;
  jobs?: SmsUnlockJob[];
  error?: string;
}

interface StatusResponse {
  ok?: boolean;
  job?: SmsUnlockJob;
  jobs?: SmsUnlockJob[];
  error?: string;
}

function isMeteredCode(code: string): boolean {
  return code.toUpperCase().startsWith("GUNLOCKBILL-");
}

function isRetryableCodeSubmitError(message: string): boolean {
  return /已有进行中的任务|兑换码.*(?:进行中|占用|已使用|已用完|已消耗|不可用|失效|无效)|激活码.*(?:进行中|占用|已使用|已用完|已消耗|不可用|失效|无效)|already\s+(?:in\s+use|used|running|redeemed)|code.*(?:in\s+use|in\s+progress|busy|used|exhausted|unavailable|invalid)/i.test(
    message
  );
}

// Process-local reservation set for single-use activation codes so concurrent
// worker tasks do not pick and submit the same code at the same time.
const activeSingleUseCodes = new Set<string>();

function claimCodeLocally(code: string): boolean {
  if (isMeteredCode(code)) return true;
  if (activeSingleUseCodes.has(code)) return false;
  activeSingleUseCodes.add(code);
  return true;
}

function releaseCodeLocally(code: string | null): void {
  if (code && !isMeteredCode(code)) {
    activeSingleUseCodes.delete(code);
  }
}

async function claimNextAvailableCode(
  codes: string[],
  excludedCodes: Set<string>,
  baseUrl: string,
  logger: Pick<TaskLogger, "log">
): Promise<{
  code: string | null;
  serverPollTimeoutMs: number;
  maintenance?: boolean;
  error?: string;
}> {
  let serverPollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS;
  const candidatePool = codes.filter(
    (c) => !excludedCodes.has(c) && (isMeteredCode(c) || !activeSingleUseCodes.has(c))
  );
  if (candidatePool.length === 0) {
    return { code: null, serverPollTimeoutMs };
  }

  try {
    for (let i = 0; i < candidatePool.length; i += 10) {
      const batch = candidatePool.slice(i, i + 10);
      const validatePayload = batch.length === 1 ? { code: batch[0] } : { codes: batch };
      const validated = await postJson<ValidateResponse>(
        `${baseUrl}/api/sms-unlock/validate`,
        validatePayload
      );

      if (validated.serviceEnabled === false) {
        await logger.log("WARN", "[sms-unlock] Service is currently disabled/maintenance");
        return { code: null, serverPollTimeoutMs, maintenance: true, error: "SMS unlock service is in maintenance" };
      }

      if (typeof validated.pollTimeoutSec === "number" && validated.pollTimeoutSec > 0) {
        serverPollTimeoutMs = Math.max(validated.pollTimeoutSec * 1000 + 30_000, DEFAULT_POLL_TIMEOUT_MS);
      }

      const items = Array.isArray(validated.items) ? validated.items : [];
      const usableCodes: string[] = [];
      for (const item of items) {
        if (item.valid && item.canSubmit && item.mode === "auto_sms" && item.code) {
          usableCodes.push(item.code);
        }
      }
      if (usableCodes.length === 0 && validated.canSubmit && validated.mode === "auto_sms" && validated.code) {
        usableCodes.push(validated.code);
      }

      // Synchronously claim the first usable code not already reserved by another concurrent task.
      for (const code of usableCodes) {
        if (excludedCodes.has(code)) continue;
        if (claimCodeLocally(code)) {
          return { code, serverPollTimeoutMs };
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await logger.log("WARN", `[sms-unlock] Code validation failed: ${msg}`);
    return { code: null, serverPollTimeoutMs, error: `Validation failed: ${msg}` };
  }

  return { code: null, serverPollTimeoutMs };
}

/**
 * Call dispatch.aimgen.tech/sms-unlock (`auto_sms` mode) to resolve Google phone/QR
 * verification for an account, then wait for completion.
 */
export async function unlockWithSmsService(
  credentials: LoginCredentials,
  logger: Pick<TaskLogger, "log">,
  options: SmsUnlockOptions = {}
): Promise<SmsUnlockResult> {
  const codes = options.codes ?? getConfiguredSmsUnlockCodes();
  if (codes.length === 0) {
    return { attempted: false, resolved: false, error: "SMS_UNLOCK_CODES not configured" };
  }
  const refreshToken = options.refreshToken?.trim() || "";
  const canUseCredentials = Boolean(credentials.loginEmail?.trim() && credentials.loginPassword?.trim());
  const canTryQrRt = Boolean(refreshToken && (options.qrUrl?.trim() || options.page));
  if (!canUseCredentials && !canTryQrRt) {
    return { attempted: false, resolved: false, error: "Missing email/password and QR+RT for SMS unlock" };
  }

  const baseUrl = (options.baseUrl ?? process.env.SMS_UNLOCK_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;

  // 1. Validate configured codes in batches of 10 (dispatch API limit) and reserve a submittable auto_sms code locally.
  const excludedCodes = new Set<string>();
  const initialClaim = await claimNextAvailableCode(codes, excludedCodes, baseUrl, logger);
  if (initialClaim.error) {
    return { attempted: false, resolved: false, error: initialClaim.error };
  }

  let selectedCode = initialClaim.code;
  let serverPollTimeoutMs = initialClaim.serverPollTimeoutMs;

  if (!selectedCode) {
    await logger.log("WARN", "[sms-unlock] No available auto_sms activation code left");
    return { attempted: false, resolved: false, error: "No available auto_sms activation code" };
  }

  try {
    // 2. Prefer passwordless `qr_rt` mode when RT + valid Google/SMS QR payload are available; fall back to `credentials`.
    const isTrustedQrPayload = (raw: string): boolean =>
      /^(?:https:\/\/(?:accounts|myaccount)\.google\.com\/|sms:|smsto:)/i.test(raw.trim());

    let qrRt: { qrUrl: string; refreshToken: string } | undefined;
    if (refreshToken) {
      let decodedQr = options.qrUrl?.trim() || null;
      if (!decodedQr && options.page) {
        decodedQr = await resolveQrUrlForUnlock(options.page, logger, {
          validationUrl: options.validationUrl,
          reauth: options.reauth,
        });
      }
      if (decodedQr && isTrustedQrPayload(decodedQr)) {
        qrRt = { qrUrl: decodedQr, refreshToken };
        await logger.log("INFO", `[sms-unlock] Decoded Google QR code for ${credentials.loginEmail}; using qr_rt mode (passwordless)`);
      } else if (decodedQr) {
        await logger.log("WARN", `[sms-unlock] Ignoring unexpected QR payload for ${credentials.loginEmail}; falling back to credentials mode`);
      } else if (options.page) {
        await logger.log("INFO", `[sms-unlock] No QR code detected on page for ${credentials.loginEmail}; falling back to credentials mode`);
      }
    }

    if (!qrRt && !canUseCredentials) {
      await logger.log("WARN", `[sms-unlock] Could not decode QR code and no password configured for ${credentials.loginEmail}`);
      return { attempted: false, resolved: false, error: "QR code not found and missing credentials fallback" };
    }

    // 3. Submit unlock job; on code conflict/exhaustion, switch to the next available code and retry.
    let jobToken: string | undefined;
    let inputType: "qr_rt" | "credentials" = qrRt ? "qr_rt" : "credentials";

    while (selectedCode) {
      const built = buildSubmitPayload(selectedCode, credentials, qrRt);
      inputType = built.inputType;
      await logger.log(
        "INFO",
        `[sms-unlock] Submitting ${credentials.loginEmail} (${inputType}) with code ${maskCode(selectedCode)}`
      );

      try {
        const submitted = await postJson<SubmitResponse>(`${baseUrl}/api/sms-unlock/submit`, built.body);
        const job = submitted.job ?? submitted.jobs?.[0];
        jobToken = job?.jobToken;
        if (!jobToken) {
          throw new Error(submitted.error || "Missing jobToken in submit response");
        }
        if (job?.status === "succeeded") {
          await logger.log("INFO", `[sms-unlock] Immediate success for ${credentials.loginEmail}`);
          return { attempted: true, resolved: true, inputType, jobToken, usedCode: selectedCode };
        }
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await logger.log("WARN", `[sms-unlock] Submit failed: ${msg}`);

        if (!isRetryableCodeSubmitError(msg)) {
          return { attempted: true, resolved: false, inputType, usedCode: selectedCode, error: `Submit failed: ${msg}` };
        }

        const failedCode = selectedCode;
        excludedCodes.add(failedCode);
        releaseCodeLocally(failedCode);
        selectedCode = null;

        const nextClaim = await claimNextAvailableCode(codes, excludedCodes, baseUrl, logger);
        if (nextClaim.serverPollTimeoutMs > serverPollTimeoutMs) {
          serverPollTimeoutMs = nextClaim.serverPollTimeoutMs;
        }
        if (nextClaim.error || !nextClaim.code) {
          return {
            attempted: true,
            resolved: false,
            inputType,
            usedCode: failedCode,
            error: nextClaim.error || `Submit failed: ${msg}`,
          };
        }

        selectedCode = nextClaim.code;
        await logger.log(
          "INFO",
          `[sms-unlock] Code ${maskCode(failedCode)} conflicted/unavailable; retrying with ${maskCode(selectedCode)}`
        );
      }
    }

    if (!jobToken || !selectedCode) {
      return { attempted: true, resolved: false, inputType, error: "Submit failed: no available code" };
    }

    // 4. Poll job status until terminal
    const pollTimeoutMs = options.pollTimeoutMs ?? serverPollTimeoutMs;
    const deadline = Date.now() + pollTimeoutMs;
    let lastStatus = "";

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      try {
        const statusRes = await getJson<StatusResponse>(
          `${baseUrl}/api/sms-unlock/status?token=${encodeURIComponent(jobToken)}`
        );
        const job = statusRes.job ?? statusRes.jobs?.[0];
        if (!job) continue;

        const label = [job.status, job.stage || job.phase].filter(Boolean).join("/");
        if (label && label !== lastStatus) {
          lastStatus = label;
          await logger.log("INFO", `[sms-unlock] Status: ${label}${job.message ? ` — ${job.message}` : ""}`);
        }

        if (job.status === "succeeded") {
          await logger.log("INFO", `[sms-unlock] ✅ Verification unlocked for ${credentials.loginEmail}`);
          return { attempted: true, resolved: true, inputType, jobToken, usedCode: selectedCode };
        }

        if (job.status === "failed") {
          const reason =
            job.error || job.failureCode || job.failReason || job.detail || job.message || "sms-unlock job failed";
          await logger.log("WARN", `[sms-unlock] ❌ Unlock failed for ${credentials.loginEmail}: ${reason}`);
          return { attempted: true, resolved: false, inputType, jobToken, usedCode: selectedCode, error: reason };
        }
      } catch {
        await logger.log(
          "DEBUG",
          "[sms-unlock] Poll error (retrying)"
        );
      }
    }

    await logger.log("WARN", "[sms-unlock] 本机等待超时，外部验证结果未知，请勿重复提交");
    return {
      attempted: true,
      resolved: false,
      inputType,
      jobToken,
      usedCode: selectedCode,
      timedOut: true,
      error: "SMS unlock timed out",
    };
  } finally {
    releaseCodeLocally(selectedCode);
  }
}
