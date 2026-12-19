const SESSION_PLACEHOLDER = /\{session\}|%7Bsession%7D/gi;
const VALID_SESSION = /^[A-Za-z0-9_-]{1,64}$/;
export const FAMILY_PROXY_SESSION_TTL_SECONDS = 5400;

export function hasFamilyProxySessionTemplate(env: Record<string, string | undefined>): boolean {
  const raw = env.GFA_PROXY_URL?.trim();
  if (!raw) return false;
  const matched = SESSION_PLACEHOLDER.test(raw);
  SESSION_PLACEHOLDER.lastIndex = 0;
  return matched;
}

export function familyProxySessionRedisKey(email: string): string {
  return "gfa:proxy:session:" + email.trim().toLowerCase();
}

export function newFamilyProxySession(): string {
  const bytes = new Uint8Array(6);
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto;
  if (cryptoObj?.getRandomValues) {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hash32(input: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function familyProxySessionForAccount(email?: string | null): string {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return newFamilyProxySession();
  const payload = "gfa-proxy-v1:" + normalized;
  const hi = hash32(payload, 0x811c9dc5).toString(16).padStart(8, "0");
  const lo = hash32(payload, 0x9e3779b9).toString(16).padStart(8, "0");
  return (hi + lo).slice(0, 12);
}

// Opt in per GFA installation. Never use the general server default to overwrite AdsPower.
export function familyProxyUrl(
  env: Record<string, string | undefined>,
  session?: string,
): string | undefined {
  const raw = env.GFA_PROXY_URL?.trim();
  if (!raw) return undefined;
  let resolved = raw;
  if (SESSION_PLACEHOLDER.test(raw)) {
    SESSION_PLACEHOLDER.lastIndex = 0;
    const id = session ?? newFamilyProxySession();
    if (!VALID_SESSION.test(id)) {
      throw new Error("Invalid GFA_PROXY_URL session.");
    }
    resolved = raw.replace(SESSION_PLACEHOLDER, id);
  }
  SESSION_PLACEHOLDER.lastIndex = 0;
  try {
    const url = new URL(resolved);
    if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) ||
        !url.hostname || url.port === "0" || !["", "/"].includes(url.pathname) || url.search || url.hash) {
      throw new Error();
    }
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return resolved;
  } catch {
    throw new Error("Invalid GFA_PROXY_URL. Expected an HTTP(S) or SOCKS5 proxy.");
  }
}

export function familyBrowserProxy(
  env: Record<string, string | undefined>,
  session?: string,
) {
  const raw = familyProxyUrl(env, session);
  if (!raw) return undefined;
  const url = new URL(raw);
  const type = url.protocol.startsWith("socks") ? "socks5" : url.protocol.slice(0, -1);
  return {
    proxy_soft: "other", proxy_type: type, proxy_host: url.hostname,
    proxy_port: url.port || (type === "socks5" ? "1080" : type === "https" ? "443" : "80"),
    proxy_user: decodeURIComponent(url.username), proxy_password: decodeURIComponent(url.password),
  };
}
