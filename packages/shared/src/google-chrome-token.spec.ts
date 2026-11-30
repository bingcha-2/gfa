import { describe, expect, it, vi } from "vitest";
import { GOOGLE_CHROME_LOGIN_SCOPE, requestChromeDiceToken, type GoogleTokenOAuthConfig } from "./google-token-flow";

const config: GoogleTokenOAuthConfig = { profile: "chrome-dice", clientId: "client", clientSecret: "secret", redirectUri: "", scope: GOOGLE_CHROME_LOGIN_SCOPE };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const pair = { access_token: "at-private", refresh_token: "1//rt-private", expires_in: 3600, token_type: "Bearer" };
const info = { user_id: "12345", issued_to: "client", audience: "client", scope: config.scope, expires_in: 3590 };

describe("Chrome RT grant verification", () => {
  it("accepts a subject verified by Google without requiring an ungranted email scope", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply(pair)).mockResolvedValueOnce(reply(info));
    const token = await requestChromeDiceToken(config, { code: "one-use-code", accountId: "12345" }, "Owner@gmail.com", fetcher);
    expect(token).toMatchObject({ email: "owner@gmail.com", refresh_token: pair.refresh_token, account_id: "12345", profile: "chrome-dice", login_status: "not_tested" });
    expect(token.refresh_verified_at).toBeUndefined();
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(init.redirect).toBe("error");
    expect(init.body.get("code")).toBe("one-use-code");
    expect(init.body.has("redirect_uri")).toBe(false);
  });
  it("retains the RT on refresh and records successful renewal separately from login compatibility", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ ...pair, refresh_token: undefined })).mockResolvedValueOnce(reply(info));
    const token = await requestChromeDiceToken(config, { refreshToken: pair.refresh_token, accountId: "12345" }, "owner@gmail.com", fetcher);
    expect(token.refresh_token).toBe(pair.refresh_token);
    expect(token.refresh_verified_at).toBeGreaterThan(0);
    expect(token.login_status).toBe("not_tested");
  });
  it.each([
    { user_id: "999" }, { audience: "another-client" }, { issued_to: "another-client" },
    { issued_to: undefined, audience: undefined }, { scope: "openid email" }, { expires_in: 0 },
    { email: "another@gmail.com", verified_email: true }, { email: "owner@gmail.com", verified_email: false },
  ])("rejects wrong account/client/scope/email or expiry: %j", async (change) => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply(pair)).mockResolvedValueOnce(reply({ ...info, ...change }));
    await expect(requestChromeDiceToken(config, { code: "code", accountId: "12345" }, "owner@gmail.com", fetcher)).rejects.toThrow("核验失败");
  });
  it.each([
    { refresh_token_type: "bound_to_key" }, { refresh_token: "aas_et/private" }, { refresh_token: "" }, { token_type: "unknown" },
  ])("rejects unusable credentials before identity inspection: %j", async (change) => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ ...pair, ...change }));
    await expect(requestChromeDiceToken(config, { code: "code", accountId: "12345" }, "owner@gmail.com", fetcher)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it("does not expose Google error descriptions containing secrets", async () => {
    const fetcher = vi.fn().mockResolvedValue(reply({ error: "invalid_grant", error_description: "rt-private" }, 400));
    const error = await requestChromeDiceToken(config, { code: "code", accountId: "12345" }, "owner@gmail.com", fetcher).catch((err: Error) => err);
    expect(String(error)).toContain("invalid_grant");
    expect(String(error)).not.toContain("rt-private");
  });
});
