import { type Mother, type MotherProfiles, MotherProfileError } from "./mother-profiles";
import { manualWindowEnabled } from "./manual-window";
import { getCurrentProxySession } from "./egress";
import { familyDesktop, familyBrowserProxy, familyProxySessionForAccount, familySlots } from "@gfa/shared";
import {ProfileCapacityError, type ProfileJournal, type Session, type Profile} from "./profile-journal";
/**
 * AdsPower Local API client
 *
 * Wraps the HTTP endpoints exposed by the AdsPower desktop application
 * for browser profile management (start / stop / status check).
 */

import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { promisify } from "node:util";

export interface AdsPowerConfig {
  baseUrl: string;
  /** API key for AdsPower security verification */
  apiKey?: string;
  autoLaunchMac?: boolean;
  /** Launch AdsPower browsers in headless mode (no foreground window). */
  headless?: boolean;
  /** Each logical slot creates an isolated temporary profile. */
  temporaryProfiles?: boolean;
  journal?:ProfileJournal;
  mothers?: MotherProfiles;
  profileLimit?:number;
  /** Max retries for transient failures (profile still launching) */
  maxRetries: number;
  /** Delay between retries in ms */
  retryDelayMs: number;
}

export interface OpenProfileResult {
  retained?: boolean;
  /** Chromium CDP websocket debug URL */
  debugUrl: string;
  /** WebDriver endpoint (unused, kept for completeness) */
  webdriver: string;
}

const DEFAULT_CONFIG: AdsPowerConfig = {
  baseUrl: "http://localhost:50325",
  maxRetries: 3,
  retryDelayMs: 3000,
};

export class AdsPowerClient {
  private config: AdsPowerConfig;
  private readonly temporary = new Map<string, string>();
  private readonly retained = new Map<string, string>();
  private readonly heldForReview = new Set<string>();

  private readonly sessions=new Map<string,Session>();
  private inventory?:{limit:number;total:number;checkedAt:number};
  private blockedUntil=0;
  async holdForReview(slot:string){
    if(!this.temporary.has(slot))return;
    this.heldForReview.add(slot);
    const s=this.sessions.get(slot);
    if(s){s.manual=true;await this.config.journal?.save(s);}
  }
  async listProfiles(){
    const profiles:Profile[]=[];
    for(let page=1;page<=100;page++){
      const r=await this.profileApi<{list:Profile[]}>("list",{page,limit:100});
      if(!Array.isArray(r.list)||r.list.some(x=>profiles.some(p=>x.profile_id===p.profile_id)))throw Error("AdsPower 环境列表不完整");
      profiles.push(...r.list);
      if(r.list.length<100)return profiles;
    }
    throw Error("AdsPower 环境数量超出分页限制");
  }
  async refreshCapacity(){
    if(!this.config.temporaryProfiles||!this.config.profileLimit)return;
    const profiles=await this.listProfiles();
    this.inventory={total:profiles.length,limit:this.config.profileLimit,checkedAt:Date.now()};
  }
  capacity(){
    if(!this.inventory)return;
    const {total,limit,checkedAt}=this.inventory;
    return {total,limit,checkedAt,available:Date.now()<this.blockedUntil?0:Math.max(0,limit-total),running:this.temporary.size+this.retained.size-this.heldForReview.size};
  }
  async recoverSessions(){
    if(!this.config.temporaryProfiles)return;
    await this.config.journal?.sweep(()=>this.listProfiles(),async(id,s)=>{
      if(this.heldForReview.has(s.slot)&&this.temporary.get(s.slot)===id)throw Error("人工窗口保留中");
      if((await this.checkActualProfile(id,true)).active)await this.stopActualProfile(id);
      if((await this.checkActualProfile(id,true)).active)throw Error("残留窗口仍在运行，稍后重试");
      await this.profileApi("delete",{profile_id:[id]});
      if(this.temporary.get(s.slot)===id){this.temporary.delete(s.slot);this.sessions.delete(s.slot);}
      console.log("[adspower] 已回收中断任务的临时环境",id);
    });
    if (this.config.mothers) {
      const reserve = familySlots(process.env).length;
      const maxInventory = this.config.profileLimit ? this.config.profileLimit - reserve : Infinity;
      await this.config.mothers.sweep(
        () => this.listProfiles(),
        (id) => this.evictIdleRetainedProfile(id),
        maxInventory,
      );
    }
  }

  private async evictIdleRetainedProfile(profileId: string): Promise<boolean> {
    if ([...this.retained.values()].includes(profileId)) return false;
    if ([...this.temporary.values()].includes(profileId)) return false;
    const status = await this.checkActualProfile(profileId, true).catch(() => ({ active: true }));
    if (status.active) return false;
    await this.profileApi("delete", { profile_id: [profileId] });
    if (this.inventory) this.inventory.total = Math.max(0, this.inventory.total - 1);
    console.log("[adspower] 已热替换/回收空闲母号环境", profileId);
    return true;
  }
  async finishReview(slot: string) {
    if (this.heldForReview.delete(slot)) await this.closeProfile(slot);
  }
  /** Serial mutex: only one openProfile call at a time to avoid AdsPower rate-limit */
  private _openMutex: Promise<void> = Promise.resolve();

  constructor(config?: Partial<AdsPowerConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    console.log(`[adspower] init: baseUrl=${this.config.baseUrl}, apiKey=${this.config.apiKey ? "SET" : "NOT SET"}`);
  }

  /** Build URL with query params, auto-appending api_key if configured */
  private buildUrl(path: string, params: Record<string, string> = {}): string {
    const url = new URL(path, this.config.baseUrl);
    // AdsPower authenticates via api_key query parameter
    if (this.config.apiKey) {
      url.searchParams.set("api_key", this.config.apiKey);
    }
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
    return url.toString();
  }

  /** Fetch with auth (both header and query param for compat) */
  private fetchWithAuth(url: string, init?: RequestInit): Promise<Response> {
    const headers: Record<string, string> = {};
    if (this.config.apiKey) {
      headers["Authorization"] = `Bearer ${this.config.apiKey}`;
    }
    return fetch(url, { signal:AbortSignal.timeout(30000), ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) } });
  }

  /**
   * Callback type for the force-close safety guard.
   * Returns true if the caller is allowed to force-close the active profile,
   * false if another task still holds the lock (force-close would be destructive).
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  static readonly CanForceCloseGuard: unique symbol = Symbol();

  /**
   * Start a browser profile.
   * Returns the CDP debug URL for Playwright connection.
   *
   * If the profile is already open (e.g. stale from a previous crash),
   * it is force-closed first so AdsPower will accept a fresh open request.
   *
   * @param canForceClose Optional guard: when the profile is already active,
   *   this callback is invoked to decide whether it is safe to force-close.
   *   If the guard returns false, openProfile throws instead of killing
   *   another task's browser.
   */
  async openProfile(
    profileId: string,
    canForceClose?: (profileId: string) => Promise<boolean>,
    owner?: string,
    mother?: Mother,
    proxySession?: string
  ): Promise<OpenProfileResult> {
    // Serialize all openProfile calls to prevent AdsPower "Too many request per second" errors
    const result = new Promise<OpenProfileResult>((resolve, reject) => {
      this._openMutex = this._openMutex.then(async () => {
        try {
          const r = this.config.temporaryProfiles
            ? await this.openManaged(profileId, owner, mother, proxySession)
            : await this._openProfileImpl(profileId, canForceClose);
          resolve(r);
        } catch (e) {
          reject(e);
        }
        // Small gap between sequential opens to stay under AdsPower rate limit
        await sleep(800);
      });
    });
    return result;
  }

  private async profileApi<T>(action: "list" | "create" | "delete" | "update", body: object, retries = 2): Promise<T> {
    const response = await this.fetchWithAuth(this.buildUrl(`/api/v2/browser-profile/${action}`), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
    });
    const result = await response.json() as { code: number; data: T;msg?:string };
    // Only retry explicit rate-limit rejections, never an ambiguous creation timeout.
    if (retries > 0 && result.code !== 0 && /too many request|frequency|rate limit/i.test(result.msg ?? "")) {
      await sleep(1200);
      return this.profileApi<T>(action, body, retries - 1);
    }
    if(action==="create"&&result.code!==0&&/exceeds the limit|profile limit|环境上限|超出.*限制|数量.*上限/i.test(result.msg??"")){
       this.blockedUntil=Date.now()+5000;
       throw new ProfileCapacityError();
    }
    if (!response.ok || result.code !== 0) throw new Error(`AdsPower profile ${action} failed (${result.code})`);
    return result.data;
  }

  private async openManaged(slot: string, owner?: string, mother?: Mother, proxySession?: string): Promise<OpenProfileResult> {
    await this.ensureDesktopReady();
    if (this.temporary.has(slot) || this.retained.has(slot)) throw new Error("Temporary profile is still in use");
    const effectiveSession = proxySession
      ?? (mother?.email ? familyProxySessionForAccount(mother.email) : getCurrentProxySession());
    const userProxyConfig = familyBrowserProxy(process.env, effectiveSession);
    if (!userProxyConfig) throw new Error("Temporary AdsPower sessions require GFA_PROXY_URL");
    if (mother && this.config.mothers) {
      const reserve = familySlots(process.env).length;
      const physicalLimit = this.config.profileLimit || Infinity;
      const maxInventory = this.config.profileLimit ? this.config.profileLimit - reserve : Infinity;
      const binding = await this.config.mothers.resolve(mother, slot, owner ?? "",
        () => this.listProfiles(), async name => {
          const result = await this.profileApi<{profile_id: string}>("create", {
            name, group_id: "0", fingerprint_config: familyDesktop(), user_proxy_config: userProxyConfig,
          });
          if (this.inventory) this.inventory.total++;
          return result.profile_id;
        }, maxInventory, (evictId) => this.evictIdleRetainedProfile(evictId), physicalLimit);
      if (binding) {
        const {id, reused} = binding;
        if ([...this.retained.values()].includes(id) || (await this.checkActualProfile(id,true)).active)
          throw new MotherProfileError("母号专属环境正在使用，请先关闭已有窗口");
        if (reused) await this.profileApi("update", {profile_id:id, user_proxy_config:userProxyConfig});
        const opened = await this._openProfileImpl(id, async () => false);
        this.retained.set(slot, id);
        return {...opened, retained:true};
      }
    }
    if(this.config.profileLimit){
      if(!this.inventory||Date.now()-this.inventory.checkedAt>5000)await this.refreshCapacity();
      if(this.capacity()?.available===0)throw new ProfileCapacityError();
    }
    const session=await this.config.journal?.begin(slot,owner??"");
    const { profile_id: id } = await this.profileApi<{ profile_id: string }>("create", {
      name: session?.name??"GFA-session-" + crypto.randomUUID(), group_id: "0",
      fingerprint_config: familyDesktop(),
      user_proxy_config: userProxyConfig,
    });
    if (!id || id === slot || [...this.temporary.values()].includes(id)) throw new Error("Invalid temporary profile ID");
    this.temporary.set(slot, id);
    if(this.inventory)this.inventory.total++;
    try {
      if(session){session.id=id;this.sessions.set(slot,session);await this.config.journal?.save(session);}
      return await this._openProfileImpl(id, async () => false);
    } catch (error) {
      await this.closeProfile(slot).catch(() => {});
      throw error;
    }
  }

  private async disposeTemporary(slot: string): Promise<void> {
    const id = this.temporary.get(slot);
    if (!id) return;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.profileApi("delete", { profile_id: [id] });
        this.temporary.delete(slot);
        if(this.inventory)this.inventory.total=Math.max(0,this.inventory.total-1);
        const session=this.sessions.get(slot);
        this.sessions.delete(slot);
        if(session)await this.config.journal?.forget(session).catch(()=>{});
        return;
      } catch {
        if (attempt < 3) await sleep(1500);
      }
    }
    console.error(`[adspower] Temporary profile ${id} could not be deleted; slot blocked`);
    throw new Error("Temporary profile cleanup failed");
  }

  private async ensureDesktopReady(): Promise<void> {
    if (!this.config.autoLaunchMac || process.platform !== "darwin") return;
    const url = new URL("/status", this.config.baseUrl);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return;
    const reachable = async () => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: "error" });
        await response.body?.cancel();
        return true;
      } catch {
        return false;
      }
    };
    if (await reachable()) return;
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    await promisify(execFile)("/usr/bin/open", ["-g", "-j", "-a", "AdsPower Global"], { env, timeout: 10000 });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      await sleep(1000);
      if (await reachable()) return;
    }
    throw new Error("AdsPower Local API did not start within 60 seconds");
  }

  /**
   * Internal implementation of openProfile (not rate-limited).
   */
  private async _openProfileImpl(
    profileId: string,
    canForceClose?: (profileId: string) => Promise<boolean>
  ): Promise<OpenProfileResult> {
    await this.ensureDesktopReady();
    // Guard: close stale profile before attempting to open
    const { active } = await this.checkActualProfile(profileId);
    if (active) {
      // Safety guard: check if another task still holds the lock
      if (canForceClose && !(await canForceClose(profileId))) {
        throw new Error(
          `[adspower] Profile ${profileId} is active and protected by another task's lock. ` +
          `Cannot force-close — will try a different profile.`
        );
      }
      console.warn(
        `[adspower] Profile ${profileId} is already active — force-closing before reopen`
      );
      await this.stopActualProfile(profileId);
      await sleep(1500); // brief pause so AdsPower releases the process
    }

    const startParams: Record<string, string> = { user_id: profileId };
    if (this.config.headless) {
      startParams.headless = "1";
    } else if (manualWindowEnabled()) {
      startParams.launch_args = JSON.stringify(["--start-minimized"]);
    }
    if (this.config.headless || manualWindowEnabled()) {
      startParams.ip_tab = "0";
      startParams.open_tabs = "1";
    }
    const url = this.buildUrl("/api/v1/browser/start", startParams);

    for (let attempt = 1; attempt <= this.config.maxRetries; attempt++) {
      let json: {
        code: number;
        msg: string;
        data?: { ws?: { puppeteer?: string }; webdriver?: string };
      };

      try {
        const res = await this.fetchWithAuth(url);
        json = (await res.json()) as typeof json;
      } catch (networkErr) {
        const errMsg =
          networkErr instanceof Error ? networkErr.message : String(networkErr);
        if (attempt < this.config.maxRetries) {
          console.warn(
            `[adspower] openProfile attempt ${attempt} network error: ${errMsg}, retrying in ${this.config.retryDelayMs}ms`
          );
          await sleep(this.config.retryDelayMs);
          continue;
        }
        throw new Error(
          `[adspower] Failed to reach AdsPower API after ${this.config.maxRetries} attempts: ${errMsg}`
        );
      }

      if (json.code === 0 && json.data?.ws?.puppeteer) {
        return {
          debugUrl: await this.rewriteDebugUrl(json.data.ws.puppeteer),
          webdriver: json.data.webdriver ?? "",
        };
      }

      // Profile might still be launching — retry
      if (attempt < this.config.maxRetries) {
        // Auto force-close if AdsPower says profile is in use
        if (json.msg && (json.msg.includes("is being used") || json.msg.includes("not allowed to open"))) {
          if (canForceClose && !await canForceClose(profileId)) throw new MotherProfileError("浏览器窗口已被占用");
          console.warn(
            `[adspower] openProfile attempt ${attempt}: profile in use — force-closing before retry`
          );
          await this.stopActualProfile(profileId);
          await sleep(2000);
        } else {
          console.warn(
            `[adspower] openProfile attempt ${attempt} failed: ${json.msg}, retrying in ${this.config.retryDelayMs}ms`
          );
          await sleep(this.config.retryDelayMs);
        }
        continue;
      }

      throw new Error(
        `[adspower] Failed to open profile ${profileId} after ${this.config.maxRetries} attempts: ${json.msg}`
      );
    }

    // Should never reach here
    throw new Error("[adspower] Unexpected control flow");
  }

  /**
   * Stop a running browser profile.
   */
  async closeProfile(profileId: string): Promise<void> {
    if (!this.config.temporaryProfiles) return this.stopActualProfile(profileId);
    if (this.heldForReview.has(profileId)) return;
    const retainedId = this.retained.get(profileId);
    if (retainedId) {
      try {
        await this.stopActualProfile(retainedId);
        if ((await this.checkActualProfile(retainedId,true)).active) throw new MotherProfileError("母号窗口未关闭");
      } finally {
        this.retained.delete(profileId);
      }
      return;
    }
    const id = this.temporary.get(profileId);
    if (!id) return;
    await this.stopActualProfile(id);
    if(this.config.journal && (await this.checkActualProfile(id,true)).active)throw Error("临时环境仍处于活动状态，交给巡检重试");
    await this.disposeTemporary(profileId);
  }

  private async stopActualProfile(profileId: string): Promise<void> {
    const url = this.buildUrl("/api/v1/browser/stop", { user_id: profileId });

    try {
      const res = await this.fetchWithAuth(url);
      const json = (await res.json()) as { code: number; msg: string };

      if (json.code !== 0) {
        console.warn(
          `[adspower] closeProfile warning: ${json.msg} (code=${json.code})`
        );
      }
    } catch (err) {
      // Non-fatal: profile might have already closed or AdsPower is down
      console.warn(
        `[adspower] closeProfile network error:`,
        err instanceof Error ? err.message : err
      );
    }

    // Cooldown sleep to ensure the OS/AdsPower completely releases the browser port and socket
    await sleep(1500);
  }

  /**
   * Check if a profile's browser is currently active.
   */
  async checkProfile(
    profileId: string
  ): Promise<{ active: boolean; debugUrl?: string }> {
    const id = this.config.temporaryProfiles ? this.retained.get(profileId) ?? this.temporary.get(profileId) : profileId;
    return id ? this.checkActualProfile(id, this.heldForReview.has(profileId)) : { active: false };
  }

  private async checkActualProfile(profileId: string, strict = false): Promise<{ active: boolean; debugUrl?: string }> {
    const url = this.buildUrl("/api/v1/browser/active", { user_id: profileId });

    try {
      const res = await this.fetchWithAuth(url);
      const json = (await res.json()) as {
        code: number;
        msg: string;
        data?: { status: string; ws?: { puppeteer?: string } };
      };

      if (json.code !== 0) {
        if (strict) throw new Error("Unable to check manual session");
        return { active: false };
      }

      const status = json.data?.status?.toLowerCase();
      if (strict && status !== "active" && status !== "inactive") throw Error("无法确认 AdsPower 窗口状态");
      const active = status === "active";
      return {
        active,
        debugUrl: active && json.data?.ws?.puppeteer ? await this.rewriteDebugUrl(json.data.ws.puppeteer) : undefined,
      };
    } catch (error) {
      if (strict) throw error;
      // Network error — treat as inactive
      return { active: false };
    }
  }

  /**
   * When AdsPower runs on the host and the worker runs inside Docker
   * (baseUrl = http://host.docker.internal:50325), AdsPower still returns
   * ws://127.0.0.1:<port>/... for CDP. Rewrite loopback to the resolved IPv4
   * of baseUrl's host so Chromium's CDP Host-header check (IP or localhost only)
   * accepts the WebSocket connection.
   */
  private async rewriteDebugUrl(debugUrl: string): Promise<string> {
    try {
      const apiHost = new URL(this.config.baseUrl).hostname;
      if (["127.0.0.1", "localhost", "::1"].includes(apiHost)) return debugUrl;
      const ws = new URL(debugUrl);
      if (["127.0.0.1", "localhost", "::1"].includes(ws.hostname)) {
        const resolved = await lookup(apiHost, { family: 4 }).catch(() => null);
        ws.hostname = resolved?.address || apiHost;
        return ws.toString();
      }
      return debugUrl;
    } catch {
      return debugUrl;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
