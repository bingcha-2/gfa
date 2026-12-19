import {
  FAMILY_PROXY_SESSION_TTL_SECONDS,
  familyProxySessionForAccount,
  familyProxySessionRedisKey,
  familyProxyUrl,
  hasFamilyProxySessionTemplate,
  newFamilyProxySession,
} from "@gfa/shared";
import Redis from "ioredis";
import { proxyAwareFetch } from "../../leasing/lease-core/egress";

const PROBE_URL = "https://accounts.google.com/generate_204";
const PROBE_TIMEOUT_MS = 5000;
const MAX_PROBE_ATTEMPTS = 3;

export interface ProxySessionRedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export type ServerProxyProbeFn = (
  proxyUrl: string,
) => Promise<{ ok: boolean; ms: number; reason?: string }>;

let sharedRedis: Redis | undefined;

function getSharedRedis(): Redis | undefined {
  if (process.env.VITEST || process.env.NODE_ENV === "test") return undefined;
  if (!sharedRedis) {
    sharedRedis = new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      enableOfflineQueue: false,
      lazyConnect: true,
    });
    sharedRedis.on("error", () => {});
  }
  return sharedRedis;
}

async function defaultProxyProbe(
  proxyUrl: string,
): Promise<{ ok: boolean; ms: number; reason?: string }> {
  const started = Date.now();
  try {
    const res = await proxyAwareFetch(proxyUrl, PROBE_URL, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const ok = res.status === 204 || (res.status >= 200 && res.status < 400);
    await res.body?.cancel().catch(() => {});
    return {
      ok,
      ms: Date.now() - started,
      reason: ok ? undefined : `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      ms: Date.now() - started,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function resolveServerAccountProxySession(
  email?: string | null,
  opts?: {
    rotate?: boolean;
    probe?: boolean;
    redis?: ProxySessionRedisLike;
    probeFn?: ServerProxyProbeFn;
  },
): Promise<string | undefined> {
  if (!hasFamilyProxySessionTemplate(process.env)) return undefined;

  const normalized = String(email || "").trim().toLowerCase();
  const key = normalized ? familyProxySessionRedisKey(normalized) : undefined;
  const redis = opts?.redis ?? getSharedRedis();

  if (!redis) {
    return normalized ? familyProxySessionForAccount(normalized) : newFamilyProxySession();
  }

  let existing: string | null = null;
  if (key) {
    try {
      if (opts?.rotate) {
        await redis.del(key);
      } else {
        existing = await redis.get(key);
      }
    } catch {
      /* Fallback gracefully when Redis is temporarily unavailable. */
    }
  }

  const shouldProbe = opts?.probe ?? false;
  if (!shouldProbe) {
    const sid = existing || newFamilyProxySession();
    if (key) {
      await redis.set(key, sid, "EX", FAMILY_PROXY_SESSION_TTL_SECONDS).catch(() => {});
    }
    return sid;
  }

  const probeFn = opts?.probeFn ?? defaultProxyProbe;
  let lastSid = existing || newFamilyProxySession();
  for (let attempt = 1; attempt <= MAX_PROBE_ATTEMPTS; attempt++) {
    const candidate = attempt === 1 && existing ? existing : newFamilyProxySession();
    lastSid = candidate;
    const proxyUrl = familyProxyUrl(process.env, candidate);
    if (!proxyUrl) return undefined;
    const probe = await probeFn(proxyUrl);
    if (probe.ok) {
      if (key) {
        await redis.set(key, candidate, "EX", FAMILY_PROXY_SESSION_TTL_SECONDS).catch(() => {});
      }
      return candidate;
    }
  }

  if (key) {
    await redis.del(key).catch(() => {});
  }
  return lastSid;
}

export async function rotateServerAccountProxySession(
  email?: string | null,
  redis?: ProxySessionRedisLike,
): Promise<void> {
  if (!email || !hasFamilyProxySessionTemplate(process.env)) return;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return;
  const client = redis ?? getSharedRedis();
  if (!client) return;
  await client.del(familyProxySessionRedisKey(normalized)).catch(() => {});
}
