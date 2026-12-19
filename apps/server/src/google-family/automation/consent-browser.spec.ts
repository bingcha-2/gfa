import { afterEach, expect, it, vi } from "vitest";
import { googleSignInStage, openConsentBrowser } from "./consent-browser";

const release = vi.hoisted(() => vi.fn());
vi.mock("./consent-slot", () => ({
  reserveConsentSlot: async () => ({name:"GFA-session-test",save:vi.fn(),release}),
}));

it.each([
  ["https://accounts.google.com/v3/signin/identifier", "email"],
  ["https://accounts.google.com/v3/signin/challenge/pwd?state=hidden", "password"],
  ["https://accounts.google.com/signin/challenge/totp", "verification"],
  ["https://accounts.google.com/signin/oauth/consent", "consent"],
  ["https://accounts.google.com.example.test/challenge/pwd", "waiting"],
  ["http://localhost:1456/auth/callback?code=hidden", "waiting"],
])("reports only a stage for %s", (url, expected) => {
  expect(googleSignInStage(url)).toBe(expected);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([true, false])("limits status and cleanup to this temporary environment (open=%s)", async ok => {
  vi.stubEnv("ADSPOWER_HOST", "http://127.0.0.1:50325");
  vi.stubEnv("ADSPOWER_API_KEY", "test");
  vi.stubEnv("ADSPOWER_POOL_IDS", "");
  vi.stubEnv("GFA_PROXY_URL", "http://localhost:9000");
  vi.stubEnv("LOCAL", "0");
  vi.stubEnv("GLOBAL_PROXY_URL", "socks5://global.invalid:1080");
  const closed: string[] = [];
  const deleted: string[][] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const path = new URL(input).pathname;
    const body = JSON.parse(String(init.body ?? "{}"));
    if (path === "/json/new") return Response.json({ id: "new" }, { status: ok ? 200 : 500 });
    if (path === "/json/list") return Response.json([
      { id: "other", url: "https://accounts.google.com/signin/oauth/consent" },
      { id: "new", url: "https://accounts.google.com/signin/challenge/pwd" },
    ]);
    if (path.endsWith("/list")) throw Error("unexpected template lookup");
    if (path.endsWith("/create")) {
      expect(body.user_proxy_config).toMatchObject({proxy_host:"localhost",proxy_port:"9000"});
      expect(body.fingerprint_config.random_ua.ua_system_version).toEqual(["Mac OS X"]);
    }
    if (path.endsWith("/create")) return Response.json({ code: 0, data: {profile_id: "temporary"} });
    if (path.endsWith("/start")) return Response.json({ code: 0, data: {debug_port: "9345"} });
    if (path.endsWith("/stop")) closed.push(body.profile_id);
    if (path.endsWith("/delete")) deleted.push(body.profile_id);
    return Response.json({ code: 0 });
  });
  const opening = openConsentBrowser("https://accounts.google.com/");
  if (ok) {
    const browser = await opening;
    expect(await browser.stage()).toBe("password");
    await browser.cleanup();
  } else {
    await expect(opening).rejects.toThrow();
  }
  expect(release).toHaveBeenCalledWith(true);
  expect(closed).toEqual(["temporary"]);
  expect(deleted).toEqual([["temporary"]]);
});

it("connects to AdsPower host CDP endpoint instead of container 127.0.0.1 when ADSPOWER_HOST is host.docker.internal", async () => {
  vi.stubEnv("ADSPOWER_HOST", "http://host.docker.internal:50325");
  vi.stubEnv("ADSPOWER_API_KEY", "test");
  vi.stubEnv("GFA_PROXY_URL", "http://localhost:9000");
  vi.stubEnv("LOCAL", "0");
  const cdpHosts: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const u = new URL(input);
    if (u.pathname === "/json/new") {
      cdpHosts.push(u.hostname);
      return Response.json({ id: "tab-1" });
    }
    if (u.pathname === "/json/list") {
      cdpHosts.push(u.hostname);
      return Response.json([{ id: "tab-1", url: "https://accounts.google.com/signin/oauth/consent" }]);
    }
    if (u.pathname.endsWith("/create")) return Response.json({ code: 0, data: { profile_id: "docker-tmp" } });
    if (u.pathname.endsWith("/start")) return Response.json({ code: 0, data: { debug_port: "9345" } });
    return Response.json({ code: 0 });
  });
  const browser = await openConsentBrowser("https://accounts.google.com/");
  expect(await browser.stage()).toBe("consent");
  await browser.cleanup();
  expect(cdpHosts).toHaveLength(2);
  expect(cdpHosts.every((h) => h !== "127.0.0.1")).toBe(true);
});

it("applies the explicit sticky proxySession to {session} templates", async () => {
  vi.stubEnv("ADSPOWER_HOST", "http://127.0.0.1:50325");
  vi.stubEnv("ADSPOWER_API_KEY", "test");
  vi.stubEnv("GFA_PROXY_URL", "socks5h://u-sid-{session}-t-120:pw@sg.example.invalid:443");
  vi.stubEnv("LOCAL", "0");
  let proxyConfig: any;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const u = new URL(input);
    if (u.pathname.endsWith("/create")) {
      proxyConfig = JSON.parse(String(init?.body ?? "{}")).user_proxy_config;
      return Response.json({ code: 0, data: { profile_id: "sticky-tmp" } });
    }
    if (u.pathname.endsWith("/start")) return Response.json({ code: 0, data: { debug_port: "9345" } });
    if (u.pathname === "/json/new") return Response.json({ id: "tab-1" });
    return Response.json({ code: 0 });
  });
  const browser = await openConsentBrowser("https://accounts.google.com/", "sticky123456");
  await browser.cleanup();
  expect(proxyConfig).toEqual({
    proxy_soft: "other",
    proxy_type: "socks5",
    proxy_host: "sg.example.invalid",
    proxy_port: "443",
    proxy_user: "u-sid-sticky123456-t-120",
    proxy_password: "pw",
  });
});
