/**
 * Unit tests for BrowserPool.
 *
 * Uses a mocked Redis instance (vi.fn) — no real Redis connection needed.
 * Tests acquire(), release(), freeCount(), and constructor error handling.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserPool } from "../browser-pool";

// ----- Mock Redis factory -----
function buildMockRedis(overrides: {
  set?: ReturnType<typeof vi.fn>;
  eval?: ReturnType<typeof vi.fn>;
  get?: ReturnType<typeof vi.fn>;
} = {}) {
  return {
    set: overrides.set ?? vi.fn().mockResolvedValue("OK"),
    eval: overrides.eval ?? vi.fn().mockResolvedValue(1),
    get: overrides.get ?? vi.fn().mockResolvedValue(null),
  } as any;
}

// Helper: construct pool with explicit ADSPOWER_POOL_IDS (avoids env pollution)
function buildPool(profileIds: string[], redis: any): BrowserPool {
  const oldEnv = process.env.ADSPOWER_POOL_IDS;
  process.env.ADSPOWER_POOL_IDS = profileIds.join(",");
  const pool = new BrowserPool(redis);
  process.env.ADSPOWER_POOL_IDS = oldEnv ?? "";
  return pool;
}

describe("BrowserPool.constructor", () => {
  it("throws when ADSPOWER_POOL_IDS is not set", () => {
    const old = process.env.ADSPOWER_POOL_IDS;
    process.env.ADSPOWER_POOL_IDS = "";
    expect(() => new BrowserPool({} as any)).toThrow(
      "ADSPOWER_POOL_IDS is not configured"
    );
    process.env.ADSPOWER_POOL_IDS = old ?? "";
  });

  it("initializes correctly with valid profile IDs", () => {
    const redis = buildMockRedis();
    const pool = buildPool(["p1", "p2"], redis);
    expect(pool.poolSize).toBe(2);
  });
});

describe("BrowserPool.acquire", () => {
  const WORKER_ID = "unit-worker-1";

  it("returns first profile immediately when it is free", async () => {
    const redisMock = buildMockRedis({
      set: vi.fn().mockResolvedValue("OK"),
    });
    const pool = buildPool(["profile-a"], redisMock);

    const profileId = await pool.acquire(WORKER_ID);

    expect(profileId).toBe("profile-a");
    // SET NX was called with correct key and workerId
    expect(redisMock.set).toHaveBeenCalledWith(
      "gfa:pool:profile:profile-a",
      expect.stringMatching(/^unit-worker-1:/),
      "PX",
      expect.any(Number),
      "NX"
    );
  });

  it("skips busy first profile and acquires second free profile", async () => {
    const redisMock = buildMockRedis({
      set: vi
        .fn()
        .mockResolvedValueOnce(null)  // profile-a is busy
        .mockResolvedValueOnce("OK"), // profile-b is free
    });
    const pool = buildPool(["profile-a", "profile-b"], redisMock);

    const profileId = await pool.acquire(WORKER_ID, 5_000);

    expect(profileId).toBe("profile-b");
    expect(redisMock.set).toHaveBeenCalledTimes(2);
  });

  it("throws immediately when all profiles are busy and timeout is 0", async () => {
    const redisMock = buildMockRedis({
      set: vi.fn().mockResolvedValue(null), // always busy
    });
    const pool = buildPool(["profile-x"], redisMock);

    await expect(pool.acquire(WORKER_ID, 0)).rejects.toThrow(
      "No free profile available"
    );
  });

  it("includes pool size in the timeout error message", async () => {
    const redisMock = buildMockRedis({
      set: vi.fn().mockResolvedValue(null),
    });
    const pool = buildPool(["p1", "p2"], redisMock);

    await expect(pool.acquire(WORKER_ID, 0)).rejects.toThrow("pool size: 2");
  });
});

describe("BrowserPool.release", () => {
  const WORKER_ID = "unit-worker-2";

  it("calls eval with Lua script, correct key and workerId", async () => {
    const redisMock = buildMockRedis({
      eval: vi.fn().mockResolvedValue(1),
    });
    const pool = buildPool(["profile-z"], redisMock);

    await pool.release("profile-z", WORKER_ID);

    expect(redisMock.eval).toHaveBeenCalledOnce();
    const [script, numKeys, key, worker] = redisMock.eval.mock.calls[0];
    expect(typeof script).toBe("string");
    expect(numKeys).toBe(1);
    expect(key).toBe("gfa:pool:profile:profile-z");
    expect(worker).toMatch(/^unit-worker-2:/);
  });

  it("does not throw when Lua returns 0 (lock already expired)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const redisMock = buildMockRedis({
      eval: vi.fn().mockResolvedValue(0),
    });
    const pool = buildPool(["profile-z"], redisMock);

    await expect(pool.release("profile-z", WORKER_ID)).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("no-op")
    );
    warnSpy.mockRestore();
  });
});

describe("BrowserPool.freeCount", () => {
  it("returns total pool size when all profiles are free (redis.get returns null)", async () => {
    const redisMock = buildMockRedis({
      get: vi.fn().mockResolvedValue(null),
    });
    const pool = buildPool(["p1", "p2", "p3"], redisMock);

    const count = await pool.freeCount();
    expect(count).toBe(3);
  });

  it("returns correct count when some profiles are occupied", async () => {
    const redisMock = buildMockRedis({
      get: vi
        .fn()
        .mockResolvedValueOnce("some-worker") // p1 is busy
        .mockResolvedValueOnce(null)           // p2 is free
        .mockResolvedValueOnce("other-worker") // p3 is busy
        ,
    });
    const pool = buildPool(["p1", "p2", "p3"], redisMock);

    const count = await pool.freeCount();
    expect(count).toBe(1);
  });

  it("returns 0 when all profiles are occupied", async () => {
    const redisMock = buildMockRedis({
      get: vi.fn().mockResolvedValue("occupied-worker"),
    });
    const pool = buildPool(["p1", "p2"], redisMock);

    const count = await pool.freeCount();
    expect(count).toBe(0);
  });
});

describe("BrowserPool attempt isolation", () => {
  it("cannot release, extend or force-close a retry's locks on the same worker", async () => {
    vi.useFakeTimers();
    const redis = buildMockRedis();
    const first = buildPool(["p"], redis);
    const retry = buildPool(["p"], redis);
    const worker = "worker-1";
    await first.acquireForAccount(worker, "a");
    const oldOwner = redis.set.mock.calls[0][1];
    const stop = first.startHeartbeat("p", "a", worker);
    try {
      // Simulate expiration followed by a retry that acquired both keys.
      await retry.acquireForAccount(worker, "a");
      const newOwner = redis.set.mock.calls[2][1];
      expect(newOwner).not.toBe(oldOwner);
      expect(redis.set.mock.calls.map((call: string[]) => call[1]))
        .toEqual([oldOwner, oldOwner, newOwner, newOwner]);
      redis.get.mockResolvedValue(newOwner);
      expect(await first.createForceCloseGuard(worker)("p")).toBe(false);
      expect(await retry.createForceCloseGuard(worker)("p")).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      await first.release("p", worker);
      await first.releaseAccount("a", worker);
      expect(redis.eval.mock.calls.map((call: string[]) => call.slice(2, 4))).toEqual([
        ["gfa:pool:profile:p", oldOwner], ["gfa:account-lock:a", oldOwner],
        ["gfa:pool:profile:p", oldOwner], ["gfa:account-lock:a", oldOwner],
      ]);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("does not close an occupied temporary browser after an open failure", async () => {
    const redis = buildMockRedis();
    const pool = buildPool(["p"], redis);
    const client = {
      openProfile: vi.fn().mockRejectedValue(new Error("Temporary profile is still in use")),
      closeProfile: vi.fn().mockResolvedValue(undefined),
    };
    await expect(pool.acquireAndOpen("worker", "a", client as any)).rejects.toThrow("failed to open");
    expect(client.closeProfile).not.toHaveBeenCalled();
    expect(redis.eval).toHaveBeenCalledTimes(2);
  });
});
  it("stale owner never closes a reassigned browser",async()=>{
    const pool=buildPool(["a"],buildMockRedis({eval:vi.fn().mockResolvedValue(0)}));
    const api={closeProfile:vi.fn()};
    await pool.closeOwned("a","old",api as any);
    expect(api.closeProfile).not.toHaveBeenCalled();
  });

it("uses logical slots even with no templates and fences stale profile requests", async () => {
  vi.stubEnv("ADSPOWER_TEMPORARY_PROFILES", "1");
  vi.stubEnv("ADSPOWER_POOL_IDS", "");
  vi.stubEnv("GFA_BROWSER_CONCURRENCY", "2");
  try {
    const redis = buildMockRedis();
    const pool = new BrowserPool(redis);
    expect(pool.poolSize).toBe(2);
    const openProfile = vi.fn().mockResolvedValue({debugUrl:"test"});
    const result = await pool.acquireSpecificAndOpen("worker","account","old-template",{openProfile} as any);
    expect(result.profileId).toBe("slot-1");
    expect(openProfile.mock.calls[0][0]).toBe("slot-1");
    expect(redis.set.mock.calls[1][0]).toBe("gfa:pool:profile:slot-1");
  } finally {vi.unstubAllEnvs();}
});
