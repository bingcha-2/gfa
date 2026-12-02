import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_CHROME_LOGIN_SCOPE, type GoogleTokenOAuthConfig } from "@gfa/shared";
import { parseDiceSignin, startChromeDiceCapture } from "../google-chrome-dice";

const config: GoogleTokenOAuthConfig = { profile: "chrome-dice", clientId: "browser.apps.googleusercontent.com", clientSecret: "client-secret", redirectUri: "", scope: GOOGLE_CHROME_LOGIN_SCOPE };
const email = "owner@gmail.com";
const header = `action=SIGNIN,id=12345,email="${email}",authorization_code=private-code`;
function harness() {
  const cdp = Object.assign(new EventEmitter(), {
    send: vi.fn(async (method: string) => method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main" } } } : {}),
    detach: vi.fn().mockResolvedValue(undefined),
  });
  const page = { context: () => ({ newCDPSession: async () => cdp }) } as any;
  const event = (overrides: Record<string, unknown> = {}) => ({
    requestId: "request-1", frameId: "main", responseStatusCode: 200, responseStatusText: "OK",
    request: { url: "https://accounts.google.com/signin", headers: { "X-Chrome-ID-Consistency-Request": `version=1,client_id=${config.clientId}` } },
    responseHeaders: [{ name: "X-Chrome-ID-Consistency-Response", value: header }, { name: "Set-Cookie", value: "session=preserve" }],
    ...overrides,
  });
  return { cdp, page, event };
}
function fakeGoogle() {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "at-secret", refresh_token: "1//rt-secret", token_type: "Bearer", expires_in: 3600 })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ user_id: "12345", issued_to: config.clientId, audience: config.clientId, scope: config.scope, expires_in: 3599 })));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
afterEach(() => vi.unstubAllGlobals());

describe("Chromium DICE response parsing", () => {
  it("recognises legacy and grouped signin without treating other events as authorisation", () => {
    expect(parseDiceSignin(header)).toEqual({ email, id: "12345", code: "private-code", mtls: false });
    expect(parseDiceSignin(header.replaceAll(",", ";"))).toMatchObject({ email, code: "private-code" });
    expect(parseDiceSignin("action=ENABLE_SYNC,id=12345")).toBeNull();
    expect(parseDiceSignin(`action=SIGNIN,id=12345,email=${email},no_authorization_code=true`)).toBeNull();
  });
  it("refuses ambiguous duplicate fields and multi-account responses", () => {
    expect(() => parseDiceSignin(`${header},email=other@gmail.com`)).toThrow("重复");
    expect(() => parseDiceSignin(`${header.replaceAll(",", ";")},id=678;email=other@gmail.com`)).toThrow("单账号");
  });
  it("decodes Google header fields before matching identity and redeeming a code", () => {
    expect(parseDiceSignin("action=SIGNIN,id=%31%32%33,email=%22owner%2Btest%40gmail.com%22,authorization_code=4%2Fcode%2Bvalue%3D")).toEqual({ email: "owner+test@gmail.com", id: "123", code: "4/code+value=", mtls: false });
    expect(() => parseDiceSignin(header + "%invalid")).toThrow("DICE_FIELD_ENCODING");
  });
  it.each(["TRUE", "TrUe", "1", "unknown"])("fails closed on mTLS marker %s", (value) => {
    expect(parseDiceSignin(header + `,mtls_token_binding=${value}`)?.mtls).toBe(true);
  });
});

describe("DICE interception lifecycle", () => {
  it("exchanges a matching Google code before resuming, preserving cookies without a duplicate native exchange", async () => {
    const { cdp, page, event } = harness();
    const fetcher = fakeGoogle();
    const capture = await startChromeDiceCapture(page, config, email);
    cdp.emit("Fetch.requestPaused", event());
    expect(await capture.finish()).toMatchObject({ refresh_token: "1//rt-secret", account_id: "12345", login_status: "not_tested" });
    const body = fetcher.mock.calls[0][1].body as URLSearchParams;
    expect(body.get("code")).toBe("private-code");
    expect(body.has("redirect_uri")).toBe(false);
    expect(cdp.send).toHaveBeenCalledWith("Fetch.continueResponse", expect.objectContaining({ responseHeaders: [{ name: "Set-Cookie", value: "session=preserve" }] }));
    await capture.dispose();
    await capture.dispose();
    expect(cdp.detach).toHaveBeenCalledOnce();
    expect(cdp.listenerCount("Fetch.requestPaused")).toBe(0);
  });
  it.each([
    { name: "different origin", change: { request: { url: "https://accounts.google.com.evil.test/signin", headers: {} } } },
    { name: "iframe", change: { frameId: "child" } },
    { name: "unmatched email", change: { responseHeaders: [{ name: "X-Chrome-ID-Consistency-Response", value: header.replace(email, "other@gmail.com") }] } },
    { name: "unmatched client", change: { request: { url: "https://accounts.google.com/signin", headers: { "X-Chrome-ID-Consistency-Request": "client_id=other-client" } } } },
    { name: "mTLS", change: { responseHeaders: [{ name: "X-Chrome-ID-Consistency-Response", value: header + ",mtls_token_binding=true" }] } },
  ])("does not exchange credentials for $name", async ({ change }) => {
    const { cdp, page, event } = harness();
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const capture = await startChromeDiceCapture(page, config, email);
    cdp.emit("Fetch.requestPaused", event(change));
    await expect(capture.finish(1)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    expect(cdp.send).toHaveBeenCalledWith("Fetch.continueRequest", { requestId: "request-1" });
    await capture.dispose();
  });
  it("diagnoses missing client credentials without consuming the browser's code", async () => {
    const { cdp, page, event } = harness();
    const capture = await startChromeDiceCapture(page, { ...config, clientId: "", clientSecret: undefined }, email);
    cdp.emit("Fetch.requestPaused", event());
    await expect(capture.finish(1)).rejects.toThrow("DICE_CONFIG_REQUIRED");
    expect(cdp.send).toHaveBeenCalledWith("Fetch.continueRequest", { requestId: "request-1" });
    await capture.dispose();
  });
  it("refuses a result if the paused browser response could not resume", async () => {
    const { cdp, page, event } = harness();
    fakeGoogle();
    cdp.send.mockImplementation(async (method: string) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Fetch.continueResponse") throw new Error("protocol failure");
      return {};
    });
    const capture = await startChromeDiceCapture(page, config, email);
    cdp.emit("Fetch.requestPaused", event());
    await expect(capture.finish()).rejects.toThrow("DICE_RESPONSE_RESUME_FAILED");
    await capture.dispose();
  });
  it("detaches if response interception is unavailable", async () => {
    const { cdp, page } = harness();
    cdp.send.mockImplementation(async (method: string) => {
      if (method === "Fetch.enable") throw new Error("unsupported");
      return { frameTree: { frame: { id: "main" } } };
    });
    await expect(startChromeDiceCapture(page, config, email)).rejects.toThrow("DICE_CDP_UNSUPPORTED");
    expect(cdp.detach).toHaveBeenCalledOnce();
    expect(cdp.listenerCount("Fetch.requestPaused")).toBe(0);
  });
});
