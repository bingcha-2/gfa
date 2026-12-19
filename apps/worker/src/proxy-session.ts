import {
  FAMILY_PROXY_SESSION_TTL_SECONDS,
  familyProxySessionForAccount,
  familyProxySessionRedisKey,
  familyProxyUrl,
  hasFamilyProxySessionTemplate,
  newFamilyProxySession,
} from "@gfa/shared";
import type Redis from "ioredis";
import { proxyAwareFetch } from "./egress";

const PROBE_URL = "https://accounts.google.com/generate_204";
const PROBE_TIMEOUT_MS = 5000;
const MAX_PROBE_ATTEMPTS = 3;

export type ProxyProbeFn = (proxyUrl: string) => Promise<{ ok: boolean; ms: number; reason?: string }>;

async function defaultProxyProbe(proxyUrl: string): Promise<{ ok: boolean; ms: number; reason?: string }> {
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

export async function resolveWorkerAccountProxySession(
  redis: Pick<Redis, "get" | "set" | "del"> | undefined,
  email?: string | null,
  opts?: {
    rotate?: boolean;
    probe?: boolean;
    probeFn?: ProxyProbeFn;
  },
): Promise<string | undefined> {
  if (!hasFamilyProxySessionTemplate(process.env)) return undefined;

  const normalized = String(email || "").trim().toLowerCase();
  const key = normalized ? familyProxySessionRedisKey(normalized) : undefined;
  const shouldProbe =
    opts?.probe ??
    (process.env.GFA_PROXY_PREFLIGHT !== "0" && !process.env.VITEST);
  const probeFn = opts?.probeFn ?? defaultProxyProbe;

  let existing: string | null = null;
  if (redis && key) {
    try {
      if (opts?.rotate) {
        await redis.del(key);
      } else {
        existing = await redis.get(key);
      }
    } catch (err) {
      console.warn(
        `[proxy-session] Redis read failed for ${normalized || "anon"}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (!shouldProbe) {
    const sid = existing || newFamilyProxySession();
    if (redis && key) {
      await redis.set(key, sid, "EX", FAMILY_PROXY_SESSION_TTL_SECONDS).catch(() => {});
    }
    return sid;
  }

  let lastSid = existing || newFamilyProxySession();
  for (let attempt = 1; attempt <= MAX_PROBE_ATTEMPTS; attempt++) {
    const candidate = attempt === 1 && existing ? existing : newFamilyProxySession();
    lastSid = candidate;
    const proxyUrl = familyProxyUrl(process.env, candidate);
    if (!proxyUrl) return undefined;
    const probe = await probeFn(proxyUrl);
    if (probe.ok) {
      if (redis && key) {
        await redis.set(key, candidate, "EX", FAMILY_PROXY_SESSION_TTL_SECONDS).catch(() => {});
      }
      console.log(
        `[proxy-session] ${normalized || "anon"} pinned sid=${candidate} (${probe.ms}ms, attempt=${attempt})`,
      );
      return candidate;
    }
    console.warn(
      `[proxy-session] ${normalized || "anon"} sid=${candidate} probe failed (${probe.reason || "error"}, ${probe.ms}ms, attempt=${attempt}/${MAX_PROBE_ATTEMPTS}) — rotating`,
    );
  }

  if (redis && key) {
    await redis.del(key).catch(() => {});
  }
  return lastSid || familyProxySessionForAccount(email);
}

export async function rotateWorkerAccountProxySession(
  redis: Pick<Redis, "del"> | undefined,
  email?: string | null,
): Promise<void> {
  if (!redis || !email || !hasFamilyProxySessionTemplate(process.env)) return;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return;
  try {
    await redis.del(familyProxySessionRedisKey(normalized));
    console.log(`[proxy-session] Rotated sticky session for ${normalized}`);
  } catch (err) {
    console.warn(
      `[proxy-session] Failed to rotate session for ${normalized}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}
