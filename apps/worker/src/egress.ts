import { AsyncLocalStorage } from "node:async_hooks";
import { familyProxyUrl } from "@gfa/shared";
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";
import { socksDispatcher } from "fetch-socks";

const MAX_CACHED_DISPATCHERS = 64;
const dispatcherCache = new Map<string, Dispatcher>();

export interface ProxySessionContext {
  session?: string;
  email?: string;
  rotateOnAcquire?: boolean;
}

const proxySessionStorage = new AsyncLocalStorage<ProxySessionContext>();

export function runWithProxySession<T>(
  sessionOrContext: string | ProxySessionContext | undefined,
  fn: () => T,
): T {
  const ctx: ProxySessionContext =
    typeof sessionOrContext === "string"
      ? { session: sessionOrContext }
      : { ...(sessionOrContext ?? {}) };
  return proxySessionStorage.run(ctx, fn);
}

export function getProxySessionContext(): ProxySessionContext | undefined {
  return proxySessionStorage.getStore();
}

export function getCurrentProxySession(): string | undefined {
  return proxySessionStorage.getStore()?.session;
}

export function setCurrentProxySession(session: string | undefined, email?: string): void {
  const store = proxySessionStorage.getStore();
  if (!store) return;
  store.session = session;
  if (email) store.email = email;
}

export function consumeRotateOnAcquire(): boolean {
  const store = proxySessionStorage.getStore();
  if (!store?.rotateOnAcquire) return false;
  store.rotateOnAcquire = false;
  return true;
}

export function getGlobalProxyUrl(session?: string): string | undefined {
  const raw = String(process.env.GLOBAL_PROXY_URL || "").trim();
  const effectiveSession = session ?? getCurrentProxySession();
  return familyProxyUrl(process.env, effectiveSession) ?? (raw || undefined);
}

function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host === "host.docker.internal" ||
      host === "server" ||
      host === "redis"
    );
  } catch {
    return false;
  }
}

export function proxyDispatcherFor(rawProxyUrl: string | undefined | null): Dispatcher | undefined {
  const proxyUrl = String(rawProxyUrl || "").trim();
  if (!proxyUrl) return undefined;

  const cached = dispatcherCache.get(proxyUrl);
  if (cached) {
    dispatcherCache.delete(proxyUrl);
    dispatcherCache.set(proxyUrl, cached);
    return cached;
  }

  let parsed: URL;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    throw new Error("invalid proxyUrl");
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();

  let dispatcher: Dispatcher;
  if (scheme === "http" || scheme === "https") {
    dispatcher = new ProxyAgent({ uri: proxyUrl });
  } else if (
    scheme === "socks" ||
    scheme === "socks5" ||
    scheme === "socks5h" ||
    scheme === "socks4" ||
    scheme === "socks4a"
  ) {
    const type: 4 | 5 = scheme.startsWith("socks4") ? 4 : 5;
    dispatcher = socksDispatcher({
      type,
      host: parsed.hostname,
      port: Number(parsed.port) || 1080,
      ...(parsed.username ? { userId: decodeURIComponent(parsed.username) } : {}),
      ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    });
  } else {
    throw new Error(`unsupported proxy scheme "${scheme}" in proxyUrl`);
  }

  dispatcherCache.set(proxyUrl, dispatcher);
  while (dispatcherCache.size > MAX_CACHED_DISPATCHERS) {
    const oldestKey = dispatcherCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = dispatcherCache.get(oldestKey);
    dispatcherCache.delete(oldestKey);
    void (oldest as { close?: () => Promise<void> } | undefined)?.close?.().catch?.(() => {});
  }
  return dispatcher;
}

export async function proxyAwareFetch(
  proxyUrl: string | undefined | null,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const effectiveProxy = String(proxyUrl || "").trim() || (isLocalUrl(url) ? undefined : getGlobalProxyUrl());
  const dispatcher = proxyDispatcherFor(effectiveProxy);
  const withDispatcher: RequestInit & { dispatcher?: unknown } = { ...init };
  if (dispatcher) withDispatcher.dispatcher = dispatcher;
  const fetchImpl = (dispatcher ? undiciFetch : fetch) as typeof fetch;
  return fetchImpl(url, withDispatcher);
}
