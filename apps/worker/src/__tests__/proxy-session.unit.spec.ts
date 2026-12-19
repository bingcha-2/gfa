import { afterEach, expect, it, vi } from "vitest";
import {
  resolveWorkerAccountProxySession,
  rotateWorkerAccountProxySession,
} from "../proxy-session";

function fakeRedis() {
  const map = new Map<string, string>();
  return {
    map,
    get: vi.fn(async (k: string) => map.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      map.set(k, v);
      return "OK";
    }),
    del: vi.fn(async (k: string) => (map.delete(k) ? 1 : 0)),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("reuses a healthy Redis sticky session for the same account", async () => {
  vi.stubEnv("GFA_PROXY_URL", "socks5h://u-sid-{session}-t-120:p@sg.example.invalid:443");
  const redis = fakeRedis();
  const probeFn = vi.fn(async () => ({ ok: true, ms: 120 }));

  const s1 = await resolveWorkerAccountProxySession(redis as any, "Child@Example.com", {
    probe: true,
    probeFn,
  });
  const s2 = await resolveWorkerAccountProxySession(redis as any, "child@example.com", {
    probe: true,
    probeFn,
  });

  expect(s1).toMatch(/^[a-f0-9]{12}$/);
  expect(s2).toBe(s1);
  expect(probeFn).toHaveBeenCalledTimes(2);
  expect(redis.map.get("gfa:proxy:session:child@example.com")).toBe(s1);
});

it("rotates away from a slow/broken IP during preflight probe", async () => {
  vi.stubEnv("GFA_PROXY_URL", "socks5h://u-sid-{session}-t-120:p@sg.example.invalid:443");
  const redis = fakeRedis();
  redis.map.set("gfa:proxy:session:child@example.com", "badsid000001");

  const seenUrls: string[] = [];
  const probeFn = vi.fn(async (url: string) => {
    seenUrls.push(url);
    if (seenUrls.length === 1) return { ok: false, ms: 5000, reason: "TimeoutError" };
    return { ok: true, ms: 240 };
  });

  const chosen = await resolveWorkerAccountProxySession(redis as any, "child@example.com", {
    probe: true,
    probeFn,
  });

  expect(probeFn).toHaveBeenCalledTimes(2);
  expect(seenUrls[0]).toContain("sid-badsid000001");
  expect(chosen).not.toBe("badsid000001");
  expect(redis.map.get("gfa:proxy:session:child@example.com")).toBe(chosen);
});

it("deletes sticky session on rotation so the next run gets a fresh IP", async () => {
  vi.stubEnv("GFA_PROXY_URL", "socks5h://u-sid-{session}-t-120:p@sg.example.invalid:443");
  const redis = fakeRedis();
  redis.map.set("gfa:proxy:session:mother@example.com", "oldsid123456");

  await rotateWorkerAccountProxySession(redis as any, "Mother@Example.com");
  expect(redis.map.has("gfa:proxy:session:mother@example.com")).toBe(false);
});
