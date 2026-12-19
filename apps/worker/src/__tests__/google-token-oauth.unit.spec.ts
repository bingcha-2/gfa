import { afterEach, describe, expect, it, vi } from "vitest";
import { doOAuthForToken } from "../processors/automation.processor";
import type { GoogleTokenOAuthConfig } from "@gfa/shared";

const config: GoogleTokenOAuthConfig = { profile: "custom", clientId: "client", redirectUri: "http://127.0.0.1:4567/custom-callback", scope: "openid email profile" };
const creds = { loginEmail: "owner@gmail.com", loginPassword: "password" };
const logger = { log: vi.fn().mockResolvedValue(undefined) } as any;

function callbackPage(options: { state?: string; failure?: boolean; oauthError?: boolean } = {}) {
  let handler: any;
  let matcher: any;
  let authUrl: URL;
  const page: any = {
    route: vi.fn(async (pattern, callback) => { matcher = pattern; handler = callback; }),
    unroute: vi.fn().mockResolvedValue(undefined),
    goto: vi.fn(async (url) => {
      authUrl = new URL(url);
      if (options.failure) throw new Error("navigation failed");
      const callback = new URL(config.redirectUri);
      callback.searchParams.set("state", options.state || authUrl.searchParams.get("state")!);
      callback.searchParams.set(options.oauthError ? "error" : "code", options.oauthError ? "access_denied" : "auth-code");
      await handler({ request: () => ({ url: () => callback.href }), fulfill: vi.fn() });
    }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
  };
  return { page, matcher: () => matcher, authUrl: () => authUrl };
}

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("standalone browser OAuth callback", () => {
  it("uses random state, PKCE and the configured callback; exchanges only for the verified email", async () => {
    const { page, matcher, authUrl } = callbackPage();
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_in: 3600 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ email: creds.loginEmail, email_verified: true })));
    vi.stubGlobal("fetch", fetcher);
    const result = await doOAuthForToken(page, creds, logger, config);
    expect(result).toMatchObject({ access_token: "access", email: creds.loginEmail, client_id: "client", profile: "custom" });
    expect(authUrl().searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl().searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(authUrl().searchParams.get("state")).toMatch(/^[\w-]{43}$/);
    expect(authUrl().searchParams.get("login_hint")).toBe(creds.loginEmail);
    expect(matcher()(new URL(config.redirectUri))).toBe(true);
    expect(matcher()(new URL("http://127.0.0.1:4567/other-callback"))).toBe(false);
    expect(matcher()(new URL("http://evil.example/custom-callback"))).toBe(false);
    expect(fetcher.mock.calls[0][1].body.get("code_verifier")).toMatch(/^[\w-]{43}$/);
    expect(page.unroute).toHaveBeenCalledOnce();
  });
  it("refuses a mismatched state without calling the token endpoint", async () => {
    const { page } = callbackPage({ state: "wrong-state" });
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(doOAuthForToken(page, creds, logger, config)).rejects.toThrow("state 不匹配");
    expect(fetcher).not.toHaveBeenCalled();
    expect(page.unroute).toHaveBeenCalledOnce();
  });
  it("reports rejected consent and always removes its callback route", async () => {
    const { page } = callbackPage({ oauthError: true });
    await expect(doOAuthForToken(page, creds, logger, config)).rejects.toThrow("已取消或被拒绝");
    expect(page.unroute).toHaveBeenCalledOnce();
    const failed = callbackPage({ failure: true });
    await expect(doOAuthForToken(failed.page, creds, logger, config)).rejects.toThrow("navigation failed");
    expect(failed.page.unroute).toHaveBeenCalledOnce();
  });
});
