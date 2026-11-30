import { afterEach, describe, expect, it, vi } from "vitest";
import {
  googleOAuthChallenge, googleOAuthRandom, openGoogleToken, requestGoogleToken, sealGoogleToken,
  type GoogleTokenOAuthConfig, type GoogleTokenResult,
} from "./google-token-flow";

const config: GoogleTokenOAuthConfig = { profile: "custom", clientId: "client", clientSecret: "secret", redirectUri: "http://127.0.0.1:19876/oauth-callback", scope: "openid email profile" };
const result: GoogleTokenResult = { access_token: "access-secret", refresh_token: "refresh-secret", expires_in: 3600, obtained_at: 1000, expires_at: 3601000, email: "owner@gmail.com", client_id: "client", profile: "custom", scope: config.scope, token_type: "Bearer" };
const secret = "s".repeat(40);
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
afterEach(() => vi.unstubAllGlobals());

describe("Google token cryptography", () => {
  it("implements the RFC7636 S256 vector and cryptographically random URL-safe state", async () => {
    expect(await googleOAuthChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    expect(googleOAuthRandom()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(googleOAuthRandom()).not.toBe(googleOAuthRandom());
  });
  it("encrypts tokens with fresh IVs and rejects task swaps, key changes and tampering", async () => {
    const sealed = await sealGoogleToken(result, secret, "task-a");
    expect(sealed).not.toContain("access-secret");
    expect(await openGoogleToken(sealed, secret, "task-a")).toEqual(result);
    expect(await sealGoogleToken(result, secret, "task-a")).not.toBe(sealed);
    await expect(openGoogleToken(sealed, secret, "task-b")).rejects.toThrow();
    await expect(openGoogleToken(sealed, "z".repeat(40), "task-a")).rejects.toThrow();
    const parts = sealed.split(".");
    parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
    await expect(openGoogleToken(parts.join("."), secret, "task-a")).rejects.toThrow();
    await expect(sealGoogleToken(result, "weak", "task-a")).rejects.toThrow("JWT_SECRET");
  });
});

describe("Google token exchanges", () => {
  it("sends PKCE and validates identity against Google's userinfo endpoint", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ access_token: "access", refresh_token: "refresh", expires_in: 3600, scope: "openid email profile" }))
      .mockResolvedValueOnce(response({ email: "Owner@gmail.com", email_verified: true }));
    const before = Date.now();
    const token = await requestGoogleToken(config, { code: "one-time-code", codeVerifier: "verifier" }, "owner@gmail.com", fetcher);
    expect(token).toMatchObject({ access_token: "access", refresh_token: "refresh", email: "owner@gmail.com", client_id: "client" });
    expect(token.expires_at).toBe(token.obtained_at + 3600000);
    expect(token.obtained_at).toBeGreaterThanOrEqual(before);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(init.body)).toMatchObject({ client_id: "client", client_secret: "secret", code_verifier: "verifier", redirect_uri: config.redirectUri, grant_type: "authorization_code" });
    expect(fetcher.mock.calls[1]).toEqual(["https://openidconnect.googleapis.com/v1/userinfo", expect.objectContaining({ headers: { authorization: "Bearer access" } })]);
  });
  it("retains the refresh token when Google omits it on refresh", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ access_token: "new-access", expires_in: 1800 }))
      .mockResolvedValueOnce(response({ email: "owner@gmail.com", email_verified: true }));
    const token = await requestGoogleToken(config, { refreshToken: "old-refresh" }, "owner@gmail.com", fetcher);
    expect(token.refresh_token).toBe("old-refresh");
    expect(fetcher.mock.calls[0][1].body.get("grant_type")).toBe("refresh_token");
  });
  it.each([{ email: "other@gmail.com", email_verified: true }, { email: "owner@gmail.com", email_verified: false }])("rejects mismatched or unverified identity: %j", async (identity) => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ access_token: "secret", expires_in: 3600 })).mockResolvedValueOnce(response(identity));
    await expect(requestGoogleToken(config, { code: "code", codeVerifier: "verifier" }, "owner@gmail.com", fetcher)).rejects.toThrow("授权邮箱");
  });
  it("accepts a valid access token without a refresh token, and rejects invalid expiry", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ access_token: "access", expires_in: 3600 }))
      .mockResolvedValueOnce(response({ email: "owner@gmail.com", email_verified: true }));
    expect((await requestGoogleToken(config, { code: "code", codeVerifier: "v" }, "owner@gmail.com", fetcher)).refresh_token).toBe("");
    await expect(requestGoogleToken(config, { code: "code", codeVerifier: "v" }, "owner@gmail.com", vi.fn().mockResolvedValue(response({ access_token: "access", expires_in: -1 })))).rejects.toThrow("有效期");
  });
  it("reports OAuth errors without echoing upstream secrets", async () => {
    const fetcher = vi.fn().mockResolvedValue(response({ error: "invalid_grant", error_description: "refresh-secret access-secret" }, 400));
    await expect(requestGoogleToken(config, { refreshToken: "refresh-secret" }, "owner@gmail.com", fetcher)).rejects.toThrow("HTTP 400 (invalid_grant)");
    await expect(requestGoogleToken(config, { refreshToken: "refresh-secret" }, "owner@gmail.com", vi.fn().mockRejectedValue(new Error("secret")))).rejects.toThrow("网络请求失败");
  });
});
