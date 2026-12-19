import { expect, it, vi, afterEach } from "vitest";
import { AdsPowerClient } from "../adspower-client";
import { MotherProfiles } from "../mother-profiles";
import { loginMother } from "../mother-login";
import { gmailLogin } from "../gmail-login";
vi.mock("../gmail-login", () => ({ gmailLogin: vi.fn() }));

const mother = {id:"mother-1", email:"first@example.org"};
function store(){
  const data = new Map<string,string>();
  const redis = {
    get: vi.fn(async (k:string)=>data.get(k)),
    set: vi.fn(async (k:string,v:string)=>{ data.set(k,v); return "OK"; }),
    mget: vi.fn(async ()=>["owner","owner"]),
  };
  const group = {status:"ACTIVE",lastSyncedAt:new Date(),
    account:{loginEmail:mother.email,status:"HEALTHY",subscriptionStatus:"ACTIVE",subscriptionExpiresAt:null,syncError:null},
    members:[{email:"member@example.org",role:"member",status:"ACTIVE"}]};
  const db = {familyGroup:{findMany:vi.fn(async()=>[group])}};
  const service = () => new MotherProfiles(redis as any,db as any);
  return {service,group,redis};
}
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.unstubAllEnvs();vi.clearAllMocks()});

it("reopens one dedicated profile across workers and slots, never deletes it",async()=>{
  vi.useFakeTimers();
  vi.stubEnv("GFA_PROXY_URL","socks5://proxy.invalid:1080");
  const {service}=store();
  const profiles:any[]=[];
  const actions:string[]=[];
  vi.stubGlobal("fetch",async(raw:string,init:RequestInit)=>{
    const url=new URL(raw);
    const op=url.pathname.split("/").pop()!;
    const body=JSON.parse(String(init.body||"{}"));
    actions.push(op);
    if(op==="list")return Response.json({code:0,data:{list:profiles}});
    if(op==="create"){
      profiles.push({name:body.name,profile_id:"dedicated"});
      return Response.json({code:0,data:{profile_id:"dedicated"}});
    }
    if(op==="start")return Response.json({code:0,data:{ws:{puppeteer:"ws://test"}}});
    return Response.json({code:0,data:{status:"Inactive"}});
  });
  for(const slot of ["slot-1","slot-3"]) {
    const client=new AdsPowerClient({temporaryProfiles:true,mothers:service(),maxRetries:1});
    const opened=client.openProfile(slot,undefined,"owner",mother);
    await vi.runAllTimersAsync();
    expect((await opened).retained).toBe(true);
    const closed=client.closeProfile(slot);
    await vi.runAllTimersAsync();
    await closed;
  }
  expect(profiles).toHaveLength(1);
  expect(profiles[0].name).toMatch(/^GFA-mother-first@example\.org-[a-f0-9]{12}$/);
  expect(actions.filter(x=>x==="stop")).toHaveLength(2);
  expect(actions).not.toContain("delete");
  expect(actions).toContain("update");
});
it("keeps the temporary reserve and ignores inactive or mismatching accounts",async()=>{
  const {service,group}=store();
  const create=vi.fn(async()=>"new");
  const resolve=()=>service().resolve(mother,"slot","owner",async()=>[],create,1);
  expect(await service().resolve(mother,"slot","owner",async()=>[],create,0)).toBeUndefined();
  group.account.subscriptionStatus="EXPIRED";
  expect(await resolve()).toBeUndefined();
  group.account.subscriptionStatus="ACTIVE";
  group.account.loginEmail="someone@example.org";
  expect(await resolve()).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
});
it("does not reuse a renamed profile or a lost lock",async()=>{
  const {service,redis}=store();
  const resolve=(name?:string)=>service().resolve(mother,"slot","owner",async()=>name?[{name,profile_id:"bound"}]:[],async()=>"bound",2);
  await resolve();
  await expect(resolve("external")).rejects.toThrow("不一致");
  redis.mget.mockResolvedValueOnce(["owner","other"]);
  await expect(resolve()).rejects.toThrow("租约");
});
it("requires the exact signed-in account before reusing a session",async()=>{
  const page={goto:vi.fn(),url:()=> "https://myaccount.google.com/",locator:()=>({getAttribute:async()=>"(first@example.org)"})};
  const logger={log:vi.fn(),checkCancelled:vi.fn()};
  const login=(loginEmail:string)=>loginMother(page as any,{loginEmail,loginPassword:null},logger as any);
  expect((await login(mother.email)).success).toBe(true);
  await expect(login("second@example.org")).rejects.toThrow("身份不符");
  expect(gmailLogin).not.toHaveBeenCalled();
});

it("uses a protected page for signed-out profiles and verifies the account after login", async () => {
  let url = "about:blank";
  const page = {
    goto: vi.fn(async (target: string) => {
      url = target.includes("/family/details") ? "https://accounts.google.com/signin" : "https://www.google.com/";
    }),
    url: () => url,
    locator: () => ({getAttribute: async () => "(first@example.org)"}),
  };
  vi.mocked(gmailLogin).mockImplementationOnce(async () => {
    url = "https://myaccount.google.com/";
    return {success:true};
  });
  const result = await loginMother(page as any, {loginEmail:mother.email,loginPassword:null},
    {log:vi.fn(),checkCancelled:vi.fn()} as any);
  expect(result.success).toBe(true);
  expect(gmailLogin).toHaveBeenCalledTimes(1);
});

it("retains up to 6 hot mothers and LRU-evicts paired/disqualified mothers before empty Ultra mothers", async () => {
  const kv = new Map<string, string>();
  const hash = new Map<string, string>();
  const redis = {
    get: vi.fn(async (k: string) => (k.startsWith("gfa:account-lock:") ? null : kv.get(k))),
    set: vi.fn(async (k: string, v: string) => {
      kv.set(k, v);
      return "OK";
    }),
    del: vi.fn(async (k: string) => {
      kv.delete(k);
      return 1;
    }),
    mget: vi.fn(async () => ["owner", "owner"]),
    hset: vi.fn(async (_h: string, f: string, v: string) => {
      hash.set(f, v);
      return 1;
    }),
    hdel: vi.fn(async (_h: string, f: string) => {
      hash.delete(f);
      return 1;
    }),
    hgetall: vi.fn(async () => Object.fromEntries(hash.entries())),
  };

  // Create 6 existing hot mothers: m1..m3 are already paired (1 active child), m4..m6 are empty Ultra waiting for child
  const accounts = Array.from({ length: 7 }, (_, idx) => {
    const n = idx + 1;
    const email = `m${n}@example.org`;
    const paired = n <= 3;
    return {
      id: `id-${n}`,
      loginEmail: email,
      status: "HEALTHY",
      syncError: null,
      subscriptionStatus: "ACTIVE",
      subscriptionExpiresAt: null,
      archivedAt: null,
      health: { google: "OK", antigravity: "OK", paidTier: "g1-ultra-tier" },
      familyGroups: [
        {
          status: "ACTIVE",
          lastSyncedAt: new Date(),
          members: paired ? [{ email: `child${n}@example.org`, role: "member", status: "ACTIVE" }] : [],
        },
      ],
    };
  });

  const db = {
    familyGroup: {
      findMany: vi.fn(async ({ where }: any) => {
        const acc = accounts.find((a) => a.id === where.accountId)!;
        return acc.familyGroups.map((fg) => ({ ...fg, account: acc }));
      }),
    },
    account: {
      findMany: vi.fn(async () => accounts),
    },
  };

  const mp = new MotherProfiles(redis as any, db as any);
  const adsProfiles: Array<{ profile_id: string; name: string }> = [];
  let seq = 0;
  const create = vi.fn(async (name: string) => {
    const id = `pid-${++seq}`;
    adsProfiles.push({ profile_id: id, name });
    return id;
  });
  const evict = vi.fn(async (pid: string) => {
    const idx = adsProfiles.findIndex((p) => p.profile_id === pid);
    if (idx === -1) return false;
    adsProfiles.splice(idx, 1);
    return true;
  });

  // Populate 6 hot mothers with staggered timestamps (m4..m6 older than m2..m3, m1 oldest paired)
  for (let i = 0; i < 6; i++) {
    const a = accounts[i];
    const res = await mp.resolve({ id: a.id, email: a.loginEmail }, "slot-1", "owner", async () => [...adsProfiles], create, 7, evict);
    expect(res?.reused).toBe(false);
    // Tweak lastUsedAt so empty m4 is OLDER than paired m1, verifying paired tier (2) still evicts before empty tier (1)!
    const meta = JSON.parse(hash.get(`pid-${i + 1}`)!);
    meta.lastUsedAt = a.id === "id-4" ? 100 : a.id === "id-1" ? 500 : 1000 + i;
    hash.set(`pid-${i + 1}`, JSON.stringify(meta));
  }
  expect(adsProfiles).toHaveLength(6);
  expect(evict).not.toHaveBeenCalled();

  // Resolving 7th mother even while 3 temporary GFA-session-* profiles are active (maxInventory=7, physicalLimit=12)
  // must evict ONLY 1 mother (oldest PAIRED pid-1 / m1), NOT over-evict 3 mothers and NOT evict empty m4!
  adsProfiles.push(
    { profile_id: "sess-1", name: "GFA-session-1" },
    { profile_id: "sess-2", name: "GFA-session-2" },
    { profile_id: "sess-3", name: "GFA-session-3" },
  );
  const m7 = accounts[6];
  const r7 = await mp.resolve({ id: m7.id, email: m7.loginEmail }, "slot-1", "owner", async () => [...adsProfiles], create, 7, evict, 12);
  expect(r7?.id).toBe("pid-7");
  expect(evict).toHaveBeenCalledTimes(1);
  expect(evict).toHaveBeenCalledWith("pid-1");
  expect(adsProfiles.filter((p) => p.name.startsWith("GFA-mother-"))).toHaveLength(6);
  expect(adsProfiles.some((p) => p.profile_id === "pid-4")).toBe(true);
});
