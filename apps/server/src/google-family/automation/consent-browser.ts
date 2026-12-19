import { familyDesktop, familyBrowserProxy } from "@gfa/shared";
import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { promisify } from "node:util";
import { reserveConsentSlot } from "./consent-slot";
import { setTimeout as delay } from "node:timers/promises";
import { ServiceUnavailableException } from "@nestjs/common";

export function googleSignInStage(raw: string) {
  try {
    const url = new URL(raw);
    if (url.origin !== "https://accounts.google.com") return "waiting";
    const path = url.pathname.toLowerCase().split("/");
    if (path.includes("pwd")) return "password";
    if (path.includes("challenge")) return "verification";
    if (path.includes("identifier") || path.includes("accountchooser")) return "email";
    if (path.includes("consent") || path.includes("approval")) return "consent";
  } catch { /* Tab is still opening. */ }
  return "waiting";
}

export async function openConsentBrowser(authUrl: string, proxySession?: string) {
  const host = new URL(process.env.ADSPOWER_HOST || "http://127.0.0.1:50325");
  const key = process.env.ADSPOWER_API_KEY;
  const userProxyConfig = familyBrowserProxy(process.env, proxySession);
  if (!key || !userProxyConfig || !["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(host.hostname)) {
    throw new ServiceUnavailableException("请配置本机 AdsPower 地址、API Key 和 GFA_PROXY_URL");
  }
  if (process.platform === "darwin" && process.env.LOCAL === "1") {
    const ready = async () => {
      try {
        const response = await fetch(new URL("/status", host), { signal: AbortSignal.timeout(1500) });
        await response.body?.cancel();
        return true;
      } catch { return false; }
    };
    if (!await ready()) {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      await promisify(execFile)("/usr/bin/open", ["-a", "AdsPower Global"], { env, timeout: 10000 });
      for (let i = 0; i < 30 && !await ready(); i++) await delay(1000);
    }
  }
  async function api<T>(action: string, body: object, retry = true): Promise<T> {
    const response = await fetch(new URL("/api/v2/browser-profile/" + action, host), {
      method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000), redirect: "error",
    });
    const result = await response.json() as { code: number; data: T; msg?: string };
    if (retry && /too many|frequency|rate limit/i.test(result.msg || "")) {
      await delay(1200);
      return api<T>(action, body, false);
    }
    if (!response.ok || result.code !== 0) throw new Error("AdsPower " + action + " failed");
    return result.data;
  }
  const lease = await reserveConsentSlot();
  let profile_id: string | undefined;
  let cleaning: Promise<void> | undefined;
  async function dispose() {
    let deleted = false;
    try {
      if (!profile_id) return;
      await api("stop", { profile_id }).catch(() => {});
      for (let i = 0; i < 3; i++) {
        try {
          await api("delete", { profile_id: [profile_id] });
          deleted = true;
          return;
        } catch { await delay(1000); }
      }
      console.warn("[consent] 临时环境待后台回收");
    } finally {
      await lease.release(deleted);
    }
  }
  const cleanup = () => cleaning ??= dispose();
  try {
    const created = await api<{ profile_id: string }>("create", {
      name: lease.name, group_id: "0", fingerprint_config: familyDesktop(),
      user_proxy_config: userProxyConfig,
    });
    if (!created.profile_id) throw new Error("Invalid temporary profile");
    profile_id = created.profile_id;
    await lease.save(profile_id);
    const started = await api<{debug_port?: string; ws?: { puppeteer?: string }}>(
      "start", { profile_id, ip_tab: "0", last_opened_tabs: "0" });
    const port = Number(started.debug_port || new URL(started.ws?.puppeteer || "").port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
        new URL(authUrl).origin !== "https://accounts.google.com") throw new Error("Invalid browser endpoint");
    // Inside Docker (ADSPOWER_HOST=http://host.docker.internal:50325), Chrome runs on the host.
    // Resolve host.docker.internal to IPv4 so Chromium's CDP Host-header check (IP or localhost only) accepts it.
    let debugHost = "127.0.0.1";
    if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host.hostname)) {
      const resolved = await lookup(host.hostname, { family: 4 }).catch(() => null);
      debugHost = resolved?.address || host.hostname;
    }
    const debugOrigin = `http://${debugHost}:${port}`;
    // Open a new tab only. Google delivers the response directly to the loopback listener.
    const tab = await fetch(debugOrigin + "/json/new?" + encodeURIComponent(authUrl), {
      method: "PUT", signal: AbortSignal.timeout(10000), redirect: "error",
    });
    if (!tab.ok) throw new Error("Could not open Google sign-in");
    const { id } = await tab.json() as { id: string };
    const stage = async () => {
      try {
        const response = await fetch(debugOrigin + "/json/list", {
          redirect: "error", signal: AbortSignal.timeout(1000),
        });
        const tabs = await response.json() as Array<{id: string; url: string}>;
        return googleSignInStage(tabs.find(t => t.id === id)?.url || "");
      } catch { return "waiting" as const; }
    };
    return { cleanup, stage };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
