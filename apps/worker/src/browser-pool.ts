import { MotherProfileError } from "./mother-profiles";
import { familySlots, familySlotPrefix } from "@gfa/shared";
import { consumeRotateOnAcquire, setCurrentProxySession } from "./egress";
import { resolveWorkerAccountProxySession } from "./proxy-session";
import {ProfileCapacityError} from "./profile-journal";
/**
 * BrowserPool — distributed Redis-backed pool of AdsPower browser profiles.
 *
 * Each task acquires a free profile from the pool, uses it, then releases it.
 * Temporary browsers use logical slots. Only legacy fixed mode uses profile IDs.
 *
 * Lock key: gfa:pool:profile:{id}  → value: workerId:attemptId, TTL: LOCK_TTL_MS
 *
 * If all profiles are busy, acquire() polls until one becomes free or times out.
 */

import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import type { AdsPowerClient } from "./adspower-client";

const POOL_KEY_PREFIX = familySlotPrefix;
const ACCOUNT_LOCK_PREFIX = "gfa:account-lock:";
const LOCK_TTL_MS = Number(process.env.BROWSER_LOCK_TTL_MS ?? 5 * 60 * 1000);
const POLL_INTERVAL_MS = 3_000;
const HEARTBEAT_INTERVAL_MS = 60_000; // extend lock every 60s
const MAX_HEARTBEAT_MS = Number(process.env.BROWSER_LOCK_MAX_HEARTBEAT_MS ?? 15 * 60 * 1000);


export class BrowserPool {
  private readonly attemptId = randomUUID();

  private owner(workerId: string): string {
    return `${workerId}:${this.attemptId}`;
  }

  private profileIds: string[];
  private redis: Redis;

  constructor(redis: Redis) {
    const envIds = process.env.ADSPOWER_POOL_IDS ?? "";
    this.profileIds = process.env.ADSPOWER_TEMPORARY_PROFILES === "1" ? familySlots(process.env) : envIds
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (this.profileIds.length === 0) {
      throw new Error(
        "[BrowserPool] ADSPOWER_POOL_IDS is not configured. " +
          "Set it to a comma-separated list of AdsPower profile IDs."
      );
    }

    this.redis = redis;
  }

  /** Number of profiles in the pool */
  get poolSize(): number {
    return this.profileIds.length;
  }

  /**
   * Acquire a free profile from the pool.
   * Blocks (polls) until a profile is available or timeoutMs is reached.
   * @throws Error if no profile becomes available within timeoutMs
   */
  async acquire(workerId: string, timeoutMs = 180_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      for (const profileId of this.profileIds) {
        const key = `${POOL_KEY_PREFIX}${profileId}`;
        // SET NX PX: only set if key doesn't exist
        const result = await this.redis.set(key, this.owner(workerId), "PX", LOCK_TTL_MS, "NX");

        if (result === "OK") {
          console.log(
            `[BrowserPool] Profile ${profileId} acquired by worker ${workerId}`
          );
          return profileId;
        }
      }

      // All profiles busy — log who holds each lock for diagnosis
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      // Diagnostic: show which worker holds each profile and remaining TTL
      const lockInfo: string[] = [];
      for (const pid of this.profileIds) {
        const holder = await this.redis.get(`${POOL_KEY_PREFIX}${pid}`);
        const ttl = await this.redis.pttl(`${POOL_KEY_PREFIX}${pid}`);
        if (holder) {
          lockInfo.push(`${pid}→${holder}(${Math.round(ttl / 1000)}s)`);
        } else {
          lockInfo.push(`${pid}→FREE`);
        }
      }

      await sleep(Math.min(POLL_INTERVAL_MS, remaining));
      console.log(
        `[BrowserPool] All profiles busy, worker ${workerId} waiting... ` +
        `(${Math.round(remaining / 1000)}s left) locks: [${lockInfo.join(", ")}]`
      );
    }

    throw new Error(
      `[BrowserPool] No free profile available after ${timeoutMs}ms ` +
        `(pool size: ${this.profileIds.length}). ` +
        `Check the configured browser concurrency and available capacity.`
    );
  }

  /**
   * Check which accountId last logged into a given profile.
   * Returns the accountId if found, or null if no record exists.
   * Used to decide whether existing browser session can be reused.
   */
  async getLastAccount(profileId: string): Promise<string | null> {
    return this.redis.get(`${POOL_KEY_PREFIX}${profileId}:lastAccount`);
  }

  /**
   * Record which accountId just logged into a given profile.
   * TTL = 24 hours (must outlive the profile lock so the next job can detect reuse).
   */
  async setLastAccount(profileId: string, accountId: string): Promise<void> {
    const LAST_ACCOUNT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
    await this.redis.set(
      `${POOL_KEY_PREFIX}${profileId}:lastAccount`,
      accountId,
      "PX",
      LAST_ACCOUNT_TTL_MS
    );
  }

  /**
   * Record a login failure for an account. After this, subsequent jobs for
   * the same account will be rejected for the specified cooldown duration
   * (default: 10 minutes) to avoid repeated browser opens that escalate
   * Google risk detection.
   */
  async recordLoginFailure(accountId: string, cooldownMs = 2 * 60 * 1000): Promise<void> {
    await this.redis.set(
      `gfa:login-cooldown:${accountId}`,
      Date.now().toString(),
      "PX",
      cooldownMs
    );
  }

  /**
   * Check if an account is in login-failure cooldown.
   * Returns remaining seconds if cooling down, or 0 if safe to proceed.
   */
  async isLoginCoolingDown(accountId: string): Promise<number> {
    const ttl = await this.redis.pttl(`gfa:login-cooldown:${accountId}`);
    return ttl > 0 ? Math.ceil(ttl / 1000) : 0;
  }

  /**
   * Acquire a free profile from the pool, skipping any profile in the excluded set.
   * Used for retry loops where certain profiles are known to be broken.
   */
  async acquireExcluding(workerId: string, excluded: Set<string>, timeoutMs = 180_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      for (const profileId of this.profileIds) {
        if (excluded.has(profileId)) continue; // skip known-bad profiles
        const key = `${POOL_KEY_PREFIX}${profileId}`;
        const result = await this.redis.set(key, this.owner(workerId), "PX", LOCK_TTL_MS, "NX");

        if (result === "OK") {
          console.log(
            `[BrowserPool] Profile ${profileId} acquired by worker ${workerId} (excluding: ${[...excluded].join(", ") || "none"})`
          );
          return profileId;
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      await sleep(Math.min(POLL_INTERVAL_MS, remaining));
    }

    throw new Error(
      `[BrowserPool] No free profile available (excluding: ${[...excluded].join(", ")}) after ${timeoutMs}ms`
    );
  }

  /**
   * Acquire a free profile AND an account-level mutex for the given accountId.
   *
   * This is the primary entry point for all processors that operate on a
   * specific Google account. It ensures:
   *   1. Only one task can use a given accountId at any time (account lock)
   *   2. Profile affinity — prefers the profile that last logged into this
   *      account, reducing unnecessary re-login and Google risk signals
   *   3. If no profile is free, the account lock is released so other
   *      accounts can still proceed (no deadlock)
   *
   * @returns { profileId } — the assigned profile ID.
   */
  async acquireForAccount(
    workerId: string,
    accountId: string,
    timeoutMs = 180_000,
    excludedProfiles?: Set<string>
  ): Promise<{ profileId: string }> {
    const deadline = Date.now() + timeoutMs;
    const accountKey = `${ACCOUNT_LOCK_PREFIX}${accountId}`;

    while (Date.now() < deadline) {
      // Step 1: Acquire account-level lock
      const accountLock = await this.redis.set(
        accountKey, this.owner(workerId), "PX", LOCK_TTL_MS, "NX"
      );

      if (accountLock !== "OK") {
        // Account is in use by another task — wait and retry
        const holder = await this.redis.get(accountKey);
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        console.log(
          `[BrowserPool] Account ${accountId} locked by ${holder ?? "unknown"}, ` +
          `worker ${workerId} waiting... (${Math.round(remaining / 1000)}s left)`
        );
        await sleep(Math.min(POLL_INTERVAL_MS, remaining));
        continue;
      }

      // Step 2: Account locked — now find a profile.
      // Priority: profile with lastAccount === accountId (reduces profile switching)
      let profileId: string | null = null;

      // 2a: Try affinity profile first
      for (const pid of this.profileIds) {
        if (excludedProfiles?.has(pid)) continue;
        const lastAcc = await this.redis.get(`${POOL_KEY_PREFIX}${pid}:lastAccount`);
        if (lastAcc === accountId) {
          const result = await this.redis.set(
            `${POOL_KEY_PREFIX}${pid}`, this.owner(workerId), "PX", LOCK_TTL_MS, "NX"
          );
          if (result === "OK") {
            profileId = pid;
            break;
          }
          // Affinity profile is busy — fall through to any free profile
        }
      }

      // 2b: No affinity match — try any free profile
      if (!profileId) {
        for (const pid of this.profileIds) {
          if (excludedProfiles?.has(pid)) continue;
          const result = await this.redis.set(
            `${POOL_KEY_PREFIX}${pid}`, this.owner(workerId), "PX", LOCK_TTL_MS, "NX"
          );
          if (result === "OK") {
            profileId = pid;
            break;
          }
        }
      }

      // 2c: No free profile — release account lock and wait
      if (!profileId) {
        await this.releaseAccount(accountId, workerId);
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;

        // Diagnostic: show lock status
        const lockInfo: string[] = [];
        for (const pid of this.profileIds) {
          const holder = await this.redis.get(`${POOL_KEY_PREFIX}${pid}`);
          const ttl = await this.redis.pttl(`${POOL_KEY_PREFIX}${pid}`);
          lockInfo.push(holder
            ? `${pid}→${holder}(${Math.round(ttl / 1000)}s)`
            : `${pid}→FREE`
          );
        }
        console.log(
          `[BrowserPool] Account ${accountId} locked OK but no free profile, released account lock. ` +
          `Worker ${workerId} waiting... (${Math.round(remaining / 1000)}s left) ` +
          `locks: [${lockInfo.join(", ")}]`
        );
        await sleep(Math.min(POLL_INTERVAL_MS, remaining));
        continue;
      }

      // Success: both account lock and profile lock acquired
      console.log(
        `[BrowserPool] Profile ${profileId} acquired for account ${accountId} ` +
        `by worker ${workerId}`
      );
      return { profileId };
    }

    throw new Error(
      `[BrowserPool] No profile+account available for account ${accountId} ` +
      `after ${timeoutMs}ms (pool size: ${this.profileIds.length}). ` +
      `Check the configured browser concurrency and available capacity.`
    );
  }

  /**
   * Acquire a profile for the given account AND open it via AdsPower.
   * If openProfile fails, the bad profile is released and another profile
   * is tried — prevents a single broken profile from blocking all tasks.
   *
   * Callers get back the same shape as acquireForAccount plus the debugUrl.
   * Release both locks before retrying with a different profile.
   */
  async acquireAndOpen(
    workerId: string,
    accountId: string,
    adspower: AdsPowerClient,
    opts?: { maxProfileRetries?: number; timeoutMs?: number; motherEmail?: string; proxyEmail?: string }
  ): Promise<{ profileId: string; debugUrl: string; retained?: boolean }> {
    const maxRetries = opts?.maxProfileRetries ?? this.profileIds.length;
    const timeoutMs = opts?.timeoutMs ?? 180_000;
    const failedProfiles = new Set<string>();
    const canForceClose = this.createForceCloseGuard(workerId);

    const deadline=Date.now()+timeoutMs;
    for (let attempt=0;attempt<maxRetries;attempt++){
      const { profileId } = await this.acquireForAccount(workerId, accountId, Math.max(0,deadline-Date.now()), failedProfiles);

      try {
        const mother = opts?.motherEmail ? {id: accountId, email: opts.motherEmail} : undefined;
        const sessionEmail = opts?.proxyEmail ?? opts?.motherEmail;
        const rotate = consumeRotateOnAcquire();
        const proxySession = await resolveWorkerAccountProxySession(this.redis, sessionEmail, { rotate });
        if (proxySession || sessionEmail) setCurrentProxySession(proxySession, sessionEmail);
        const { debugUrl, retained } = await adspower.openProfile(profileId, canForceClose, this.owner(workerId), mother, proxySession);
        return { profileId, debugUrl, retained };
      } catch (err) {
        if (err instanceof MotherProfileError) {
          await this.release(profileId, workerId);
          await this.releaseAccount(accountId, workerId);
          throw err;
        }
        if(err instanceof ProfileCapacityError){
          await this.release(profileId,workerId);
          await this.releaseAccount(accountId,workerId);
          if(Date.now()+POLL_INTERVAL_MS>=deadline)throw err;
          failedProfiles.clear();
          attempt--;
          await sleep(POLL_INTERVAL_MS);
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[BrowserPool] openProfile(${profileId}) failed: ${msg}. ` +
          `Releasing and trying another profile (attempt ${attempt + 1}/${maxRetries}).`
        );
        failedProfiles.add(profileId);
        // Release the broken profile lock so it doesn't block the pool
        // openProfile cleans up its own partial open. A busy slot belongs to someone else.
        await this.release(profileId, workerId).catch(() => {});
        await this.releaseAccount(accountId, workerId).catch(() => {});
      }
    }

    throw new Error(
      `[BrowserPool] All ${failedProfiles.size} tried profiles failed to open for account ${accountId}. ` +
      `Failed profiles: [${[...failedProfiles].join(", ")}]`
    );
  }

  /**
   * Acquire a specific AdsPower profile for account maintenance and open it.
   * This keeps the normal account/profile mutexes, but skips pool selection.
   */
  async acquireSpecificAndOpen(
    workerId: string,
    accountId: string,
    profileId: string,
    adspower: AdsPowerClient,
    timeoutMs = 180_000,
    proxyEmail?: string
  ): Promise<{ profileId: string; debugUrl: string; retained?: boolean }> {
    const deadline = Date.now() + timeoutMs;
    const accountKey = `${ACCOUNT_LOCK_PREFIX}${accountId}`;
    if (process.env.ADSPOWER_TEMPORARY_PROFILES === "1") {
      return this.acquireAndOpen(workerId, accountId, adspower, { timeoutMs, proxyEmail });
    }
    const profileKey = `${POOL_KEY_PREFIX}${profileId}`;

    while (Date.now() < deadline) {
      const accountLock = await this.redis.set(accountKey, this.owner(workerId), "PX", LOCK_TTL_MS, "NX");
      if (accountLock !== "OK") {
        await sleep(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
        continue;
      }

      const profileLock = await this.redis.set(profileKey, this.owner(workerId), "PX", LOCK_TTL_MS, "NX");
      if (profileLock !== "OK") {
        await this.releaseAccount(accountId, workerId).catch(() => {});
        await sleep(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
        continue;
      }

      try {
        const rotate = consumeRotateOnAcquire();
        const proxySession = await resolveWorkerAccountProxySession(this.redis, proxyEmail, { rotate });
        if (proxySession || proxyEmail) setCurrentProxySession(proxySession, proxyEmail);
        const { debugUrl } = await adspower.openProfile(profileId, async (candidateId) => {
          const holder = await this.redis.get(`${POOL_KEY_PREFIX}${candidateId}`);
          return !holder || holder === this.owner(workerId);
        }, this.owner(workerId), undefined, proxySession);
        console.log(
          `[BrowserPool] Specific profile ${profileId} acquired for account ${accountId} by worker ${workerId}`
        );
        return { profileId, debugUrl };
      } catch (err) {
        await this.release(profileId, workerId).catch(() => {});
        await this.releaseAccount(accountId, workerId).catch(() => {});
        if(err instanceof ProfileCapacityError && Date.now()+POLL_INTERVAL_MS<deadline){await sleep(POLL_INTERVAL_MS);continue;}
        throw err;
      }
    }

    throw new Error(
      `[BrowserPool] Specific profile ${profileId} unavailable for account ${accountId} after ${timeoutMs}ms.`
    );
  }

  /**
   * Release the account-level lock.
   * Must be called in the processor's finally block alongside release(profileId).
   */
  async releaseAccount(accountId: string, workerId: string): Promise<void> {
    const key = `${ACCOUNT_LOCK_PREFIX}${accountId}`;
    const luaScript = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end
    `;
    const released = await this.redis.eval(luaScript, 1, key, this.owner(workerId));
    if (released === 1) {
      console.log(`[BrowserPool] Account lock ${accountId} released by worker ${workerId}`);
    }
  }

  // Fence the close as well as the release. Never close a reassigned profile.
  async closeOwned(profileId:string,workerId:string,api:AdsPowerClient){
    const renewed=await this.redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) else return 0 end",1,POOL_KEY_PREFIX+profileId,this.owner(workerId),LOCK_TTL_MS);
    if(renewed)await api.closeProfile(profileId);
  }

  async release(profileId: string, workerId: string): Promise<void> {
    const key = `${POOL_KEY_PREFIX}${profileId}`;

    // Only delete if we own the lock (Lua script for atomicity)
    const luaScript = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end
    `;

    const released = await this.redis.eval(luaScript, 1, key, this.owner(workerId));

    if (released === 1) {
      console.log(
        `[BrowserPool] Profile ${profileId} released by worker ${workerId}`
      );
    } else {
      // Lock expired or stolen — non-fatal, just log
      console.warn(
        `[BrowserPool] Profile ${profileId} release by worker ${workerId} was a no-op ` +
          `(lock may have expired or been taken by another worker)`
      );
    }
  }

  /**
   * Record a task failure for an account (cumulative counter).
   * Used to track repeated failures across all task types.
   * After N failures (e.g. 3), the caller should mark the account as RISKY.
   *
   * Counter is permanent — must be manually cleared after human intervention
   * via clearAccountTaskFailures().
   *
   * @returns the new cumulative failure count
   */
  async recordAccountTaskFailure(accountId: string): Promise<number> {
    const key = `gfa:account-failures:${accountId}`;
    const count = await this.redis.incr(key);
    return count;
  }

  /**
   * Get the current cumulative task failure count for an account.
   */
  async getAccountTaskFailureCount(accountId: string): Promise<number> {
    const val = await this.redis.get(`gfa:account-failures:${accountId}`);
    return val ? parseInt(val, 10) : 0;
  }

  /**
   * Clear the task failure counter for an account (after human intervention).
   */
  async clearAccountTaskFailures(accountId: string): Promise<void> {
    await this.redis.del(`gfa:account-failures:${accountId}`);
  }

  /**
   * Clear the login cooldown for an account completely.
   */
  async clearLoginCooldown(accountId: string): Promise<void> {
    await this.redis.del(`gfa:login-cooldown:${accountId}`);
  }

  /**
   * Record an invite cooldown for an account.
   * Called when Google rejects an invite due to rate limiting
   * ("Your invitation wasn't sent" / card count unchanged after send).
   * Default TTL: 24 hours.
   */
  async recordInviteCooldown(accountId: string, cooldownMs = 24 * 60 * 60 * 1000): Promise<void> {
    await this.redis.set(
      `gfa:invite-cooldown:${accountId}`,
      Date.now().toString(),
      "PX",
      cooldownMs
    );
  }

  /**
   * Check if an account is in invite cooldown (Google rate limit).
   * Returns remaining seconds if cooling down, or 0 if safe to invite.
   */
  async isInviteCoolingDown(accountId: string): Promise<number> {
    const ttl = await this.redis.pttl(`gfa:invite-cooldown:${accountId}`);
    return ttl > 0 ? Math.ceil(ttl / 1000) : 0;
  }

  /**
   * Clear the invite cooldown for an account completely.
   */
  async clearInviteCooldown(accountId: string): Promise<void> {
    await this.redis.del(`gfa:invite-cooldown:${accountId}`);
  }

  /**
   * Start a heartbeat that periodically extends the Redis lock TTL for both
   * the profile and account locks.  Prevents lock expiration while a task is
   * still actively using the browser.
   *
   * Automatically stops after MAX_HEARTBEAT_MS (hard ceiling) to prevent
   * hung tasks from holding a profile forever.
   *
   * @returns A stop function — call it in the processor's `finally` block.
   */
  startHeartbeat(
    profileId: string,
    accountId: string,
    workerId: string
  ): () => void {
    const startTime = Date.now();
    const luaExtend = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        redis.call("pexpire", KEYS[1], ARGV[2])
        return 1
      else
        return 0
      end
    `;

    const interval = setInterval(async () => {
      // Hard ceiling: auto-stop after MAX_HEARTBEAT_MS
      if (Date.now() - startTime > MAX_HEARTBEAT_MS) {
        clearInterval(interval);
        console.warn(
          `[BrowserPool] Heartbeat for profile ${profileId} exceeded max lifetime ` +
          `(${MAX_HEARTBEAT_MS / 1000}s) — stopping. Lock will expire naturally.`
        );
        return;
      }

      try {
        await this.redis.eval(
          luaExtend, 1,
          `${POOL_KEY_PREFIX}${profileId}`, this.owner(workerId), String(LOCK_TTL_MS)
        );
        await this.redis.eval(
          luaExtend, 1,
          `${ACCOUNT_LOCK_PREFIX}${accountId}`, this.owner(workerId), String(LOCK_TTL_MS)
        );
      } catch (err) {
        // Non-fatal: if Redis is temporarily unreachable the lock may expire,
        // but the next heartbeat tick will re-extend if Redis recovers.
        console.warn(
          `[BrowserPool] Heartbeat failed for profile ${profileId}:`,
          err instanceof Error ? err.message : err
        );
      }
    }, HEARTBEAT_INTERVAL_MS);

    return () => clearInterval(interval);
  }

  /**
   * Create a guard function that checks whether it is safe to force-close
   * an active AdsPower profile.  Passed to `AdsPowerClient.openProfile()`
   * so it won't kill a browser that another task is still using.
   *
   * Force-close is allowed when:
   *   - No Redis lock exists for the profile (stale / abandoned browser)
   *   - The lock is held by the same attempt (our own leftover)
   *
   * Force-close is BLOCKED when:
   *   - The lock is held by a different attempt
   */
  createForceCloseGuard(
    workerId: string
  ): (profileId: string) => Promise<boolean> {
    return async (profileId: string) => {
      const key = `${POOL_KEY_PREFIX}${profileId}`;
      const holder = await this.redis.get(key);
      // Allow force-close if:
      // - No lock exists (truly stale/abandoned browser)
      // - The lock is held by the same attempt (our own current task/worker)
      return !holder || holder === this.owner(workerId);
    };
  }

  /**
   * Check how many profiles are currently free.
   * Useful for health checks / status endpoints.
   */
  async slots(){
    return Promise.all(this.profileIds.map(async(id,i)=>({slot:i+1,ttl:await this.redis.pttl(POOL_KEY_PREFIX+id)})));
  }
  async freeCount(): Promise<number> {
    let free = 0;
    for (const profileId of this.profileIds) {
      const key = `${POOL_KEY_PREFIX}${profileId}`;
      const val = await this.redis.get(key);
      if (!val) free++;
    }
    return free;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
