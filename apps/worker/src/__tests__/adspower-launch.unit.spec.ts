import { afterEach, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { AdsPowerClient } from "../adspower-client";
import { getGlobalProxyUrl, runWithProxySession } from "../egress";

vi.mock("node:child_process", () => ({
  execFile: vi.fn((_file, _args, _options, cb) => cb(null, "")),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("starts the Mac app when the local API is offline and waits before opening", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.useFakeTimers();
  const fetchMock = vi.fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(null))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { status: "Inactive" } }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { ws: { puppeteer: "ws://test" } } }));
  vi.stubGlobal("fetch", fetchMock);
  const result = new AdsPowerClient({ autoLaunchMac: true }).openProfile("test");
  await vi.advanceTimersByTimeAsync(1200);
  expect(execFile).toHaveBeenCalledOnce();
  expect((await result).debugUrl).toBe("ws://test");
});

it.each([true, false])("deletes only the newly allocated profile (start succeeds: %s)", async success => {
  vi.useFakeTimers();
  vi.stubEnv("GLOBAL_PROXY_URL", "socks5://global.invalid:1080");
  vi.stubEnv("GFA_PROXY_URL", "http://localhost:8080");
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    const body = JSON.parse(String(init.body || "{}"));
    const action = url.pathname.split("/").pop();
    requests.push(action + ":" + (url.searchParams.get("user_id") || body.profile_id || ""));
    if (action === "list") throw Error("Unexpected template lookup");
    if (action === "create") expect(body.fingerprint_config.random_ua.ua_system_version).toEqual(["Mac OS X"]);
    if (action === "create") expect(body.user_proxy_config).toMatchObject({proxy_host:"localhost", proxy_port:"8080"});
    if (action === "create") return Response.json({ code: 0, data: { profile_id: "temporary" } });
    if (action === "start" && success) return Response.json({ code: 0, data: { ws: { puppeteer: "ws://test" } } });
    return Response.json({ code: 0, data: { status: "Inactive" } });
  });
  const client = new AdsPowerClient({ temporaryProfiles: true, maxRetries: 1 });
  const started = client.openProfile("template").then(() => true, () => false);
  await vi.runAllTimersAsync();
  expect(await started).toBe(success);
  if (success) {
    client.holdForReview("template");
    await client.closeProfile("template");
    expect(requests).not.toContain("stop:temporary");
    const cleanup = client.finishReview("template");
    await vi.runAllTimersAsync();
    await cleanup;
  }
  await client.closeProfile("template");
  expect(requests).toEqual(["create:", "active:temporary", "start:temporary",
    "stop:temporary", "delete:temporary"]);
});
it("does not create a temporary profile when the account quota is exhausted",async()=>{
 vi.useFakeTimers();
 const mock=vi.fn(async()=>Response.json({code:0,data:{list:[{profile_id:"fixed"}]}}));
 vi.stubGlobal("fetch",mock);
 const client=new AdsPowerClient({temporaryProfiles:true,profileLimit:1});
 await client.refreshCapacity();
 expect(client.capacity()).toMatchObject({total:1,available:0});
 expect(mock).toHaveBeenCalledOnce();
});

it("waits before reading AdsPower profiles again after a rate limit", async () => {
  vi.useFakeTimers();
  const mock = vi.fn()
    .mockResolvedValueOnce(Response.json({code:-1, msg:"Too many request per second, please check"}))
    .mockResolvedValueOnce(Response.json({code:0, data:{list:[]}}));
  vi.stubGlobal("fetch", mock);
  const profiles = new AdsPowerClient().listProfiles();
  await vi.advanceTimersByTimeAsync(1000);
  expect(mock).toHaveBeenCalledOnce();
  await vi.runAllTimersAsync();
  expect(await profiles).toEqual([]);
  expect(mock).toHaveBeenCalledTimes(2);
});

it("uses the family proxy only on temporary profiles without editing templates", async () => {
  vi.useFakeTimers();
  vi.stubEnv("GFA_PROXY_URL", "http://proxy.invalid:7085");
  const actions: string[] = [];
  let config;
  vi.stubGlobal("fetch", async (raw: string, init: RequestInit) => {
    const action = new URL(raw).pathname.split("/").pop()!;
    actions.push(action);
    if (action === "create") {
      config = JSON.parse(String(init.body)).user_proxy_config;
      return Response.json({ code: 0, data: { profile_id: "temporary" } });
    }
    if (action === "start") return Response.json({ code: 0, data: { ws: { puppeteer: "ws://test" } } });
    return Response.json({ code: 0, data: { status: "Inactive" } });
  });
  const client = new AdsPowerClient({temporaryProfiles:true,maxRetries:1});
  const opened = client.openProfile("template");
  await vi.runAllTimersAsync();
  await opened;
  const closed = client.closeProfile("template");
  await vi.runAllTimersAsync();
  await closed;
  expect(config).toMatchObject({proxy_type:"http",proxy_host:"proxy.invalid",proxy_port:"7085"});
  expect(actions).toEqual(["create","active","start","stop","delete"]);
});

it("shares one sticky {session} across AdsPower profile and worker egress calls", async () => {
  vi.useFakeTimers();
  vi.stubEnv("GFA_PROXY_URL", "socks5h://acct-region-US-sid-{session}-t-120:pw@sg.example.invalid:443");
  let config: any;
  vi.stubGlobal("fetch", async (raw: string, init: RequestInit) => {
    const action = new URL(raw).pathname.split("/").pop()!;
    if (action === "create") {
      config = JSON.parse(String(init.body)).user_proxy_config;
      return Response.json({ code: 0, data: { profile_id: "temporary" } });
    }
    if (action === "start") return Response.json({ code: 0, data: { ws: { puppeteer: "ws://test" } } });
    return Response.json({ code: 0, data: { status: "Inactive" } });
  });
  const client = new AdsPowerClient({ temporaryProfiles: true, maxRetries: 1 });
  let egressUrl: string | undefined;
  const flow = runWithProxySession("stickyabcdef", async () => {
    egressUrl = getGlobalProxyUrl();
    await client.openProfile("template");
    await client.closeProfile("template");
  });
  await vi.runAllTimersAsync();
  await flow;
  expect(config).toEqual({
    proxy_soft: "other",
    proxy_type: "socks5",
    proxy_host: "sg.example.invalid",
    proxy_port: "443",
    proxy_user: "acct-region-US-sid-stickyabcdef-t-120",
    proxy_password: "pw",
  });
  expect(egressUrl).toBe("socks5h://acct-region-US-sid-stickyabcdef-t-120:pw@sg.example.invalid:443");
});
