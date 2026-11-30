import { chromium } from "playwright";
import { expect, it, vi } from "vitest";
import { GOOGLE_CHROME_LOGIN_SCOPE, type GoogleTokenOAuthConfig } from "@gfa/shared";
import { startChromeDiceCapture } from "../google-chrome-dice";

/** Opt-in protocol test: local browser, entirely synthetic Google traffic, no account. */
it.skipIf(process.env.GFA_CHROME_PROTOCOL_TEST !== "1")("captures DICE through real CDP and preserves the resumed response", async () => {
  const browser = await chromium.launch({ channel: process.env.GFA_CHROME_TEST_CHANNEL || "chrome", headless: true });
  try {
    const context = await browser.newContext();
    const config: GoogleTokenOAuthConfig = { profile: "chrome-dice", clientId: "test.apps.googleusercontent.com", clientSecret: "synthetic-client-secret", redirectUri: "", scope: GOOGLE_CHROME_LOGIN_SCOPE };
    await context.setExtraHTTPHeaders({ "X-Chrome-ID-Consistency-Request": `version=1,client_id=${config.clientId}` });
    await context.route("**/*", (route) => route.fulfill({ status: 200, contentType: "text/html",
      headers: { "X-Chrome-ID-Consistency-Response": "action=SIGNIN,id=12345,email=owner@gmail.com,authorization_code=synthetic-code", "Set-Cookie": "protocol_test=preserved; Secure; SameSite=Lax" },
      body: "<!doctype html><title>Local protocol fixture</title><p>Local fixture</p>",
    }));
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === "https://oauth2.googleapis.com/token") return new Response(JSON.stringify({ access_token: "synthetic-at", refresh_token: "1//synthetic-rt", token_type: "Bearer", expires_in: 3600 }));
      if (String(url).startsWith("https://www.googleapis.com/oauth2/v2/tokeninfo?")) return new Response(JSON.stringify({ user_id: "12345", issued_to: config.clientId, scope: config.scope, expires_in: 3599 }));
      throw new Error("Unexpected network request");
    });
    vi.stubGlobal("fetch", fetcher);
    const page = await context.newPage();
    const capture = await startChromeDiceCapture(page, config, "owner@gmail.com");
    try {
      const response = await page.goto("https://accounts.google.com/gfa-local-protocol-fixture", { timeout: 15_000 });
      expect(await capture.finish(2000)).toMatchObject({ refresh_token: "1//synthetic-rt", account_id: "12345" });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(await page.title()).toBe("Local protocol fixture");
      expect(await response!.headerValue("x-chrome-id-consistency-response")).toBeNull();
      expect(await context.cookies()).toEqual(expect.arrayContaining([expect.objectContaining({ name: "protocol_test", value: "preserved" })]));
    } finally { await capture.dispose(); }
  } finally {
    vi.unstubAllGlobals();
    await browser.close();
  }
}, 30_000);
