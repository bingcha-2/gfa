import { createHash, randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { PrismaClient } from "@prisma/client";
import { currentFamilyUse, familySlotPrefix, rosterFields, rosterSummary } from "@gfa/shared";
import type { Profile } from "./profile-journal";

export type Mother = { id: string; email: string };
type Binding = {
  name: string;
  id?: string;
  motherId?: string;
  email?: string;
  lastUsedAt?: number;
};
export class MotherProfileError extends Error {}

const DEFAULT_HOT_MOTHER_LIMIT = 6;
const MOTHER_META_HASH = "gfa:mother:profile:meta:v1";

type GroupCandidate = {
  status: string;
  lastSyncedAt: Date | null;
  account: {
    loginEmail: string;
    status: string;
    syncError: string | null;
    subscriptionStatus: string | null;
    subscriptionExpiresAt: Date | null;
    archivedAt?: Date | null;
    health?: unknown;
  };
  members: Array<{ role: string; email: string; status: string }>;
};

function hotMotherLimit(): number {
  const raw = Number.parseInt(process.env.GFA_HOT_MOTHER_LIMIT || "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HOT_MOTHER_LIMIT;
}

function isGroupEligibleForHotCache(group: GroupCandidate, email: string, now: number): boolean {
  if (group.account.loginEmail.trim().toLowerCase() !== email.trim().toLowerCase()) {
    return false;
  }
  if (group.account.archivedAt) return false;
  if (group.status === "DISABLED" || group.account.status !== "HEALTHY") return false;
  const subStatus = group.account.subscriptionStatus;
  if (subStatus === "EXPIRED" || subStatus === "SUSPENDED") return false;
  const expiry = group.account.subscriptionExpiresAt?.getTime() ?? 0;
  if (expiry > 0 && expiry <= now) return false;
  const h = group.account.health as { antigravity?: string; paidTier?: string } | null | undefined;
  if (h?.antigravity === "DISABLED") return false;
  const roster = rosterSummary(group);
  // Disqualify idle Free mothers with 0 active/pending children so they don't hog hot slots.
  if (h?.paidTier === "free-tier" && roster.childCount === 0 && roster.pendingChildCount === 0) {
    return false;
  }
  const err = group.account.syncError;
  if (err && !["INVITE_COOLDOWN", "SUBSCRIPTION_EXPIRED", "SUBSCRIPTION_SUSPENDED"].includes(err)) {
    return false;
  }
  return true;
}

/**
 * Legacy helper kept for backward compatibility; also returns true for newly imported
 * healthy mothers so their first sync session can immediately establish a hot profile.
 */
export async function isFrequent(db: PrismaClient, mother: Mother) {
  const now = Date.now();
  const groups = (await db.familyGroup.findMany({
    where: { accountId: mother.id },
    select: {
      ...rosterFields,
      account: {
        select: {
          ...rosterFields.account.select,
          subscriptionStatus: true,
          subscriptionExpiresAt: true,
          archivedAt: true,
          health: true,
        },
      },
    },
  })) as unknown as GroupCandidate[];
  return groups.some((g) => isGroupEligibleForHotCache(g, mother.email, now));
}

function parseEmailFromProfileName(name: string): string | null {
  const m = name.match(/^GFA-mother-(.+)-[a-f0-9]{12}$/);
  return m ? m[1].toLowerCase() : null;
}

function bindingKey(mother: Mother): string {
  const digest = createHash("sha256")
    .update(mother.id + "\0" + mother.email.trim().toLowerCase())
    .digest("hex");
  return "gfa:mother:profile:v1:" + digest;
}

/**
 * Eviction priority (higher tier = evict FIRST):
 * Tier 3: Disqualified (archived, disabled, AG disabled, expired/suspended, or free-tier with 0 children)
 * Tier 2: Already paired & stable (>=1 ACTIVE child, 0 PENDING invites — least likely to need web UI soon)
 * Tier 1: Warm / likely to operate next (0 ACTIVE children waiting for pairing, or has PENDING invite)
 * Within same tier: oldest lastUsedAt evicted first (LRU).
 */
function computeEvictionPriority(groups: GroupCandidate[], email: string, now: number): number {
  if (!groups.length) return 3;
  const eligible = groups.filter((g) => isGroupEligibleForHotCache(g, email, now));
  if (!eligible.length) return 3;
  let hasActiveChild = false;
  let hasPendingInvite = false;
  for (const g of eligible) {
    const r = rosterSummary(g);
    if (r.childCount > 0) hasActiveChild = true;
    if (r.pendingChildCount > 0) hasPendingInvite = true;
  }
  if (hasPendingInvite || !hasActiveChild) return 1;
  return 2;
}

// The browser keeps its own site data. Only the display name, AdsPower ID, and LRU timestamp
// are stored in Redis. Never attach to an existing profile by email or slot.
export class MotherProfiles {
  constructor(private redis: Redis, private db: PrismaClient) {}

  private async saveMeta(profileId: string, meta: { key: string; motherId: string; email: string; lastUsedAt: number }) {
    if (typeof (this.redis as any).hset === "function") {
      await this.redis.hset(MOTHER_META_HASH, profileId, JSON.stringify(meta)).catch(() => {});
    }
  }

  private async deleteMeta(profileId: string, key?: string) {
    if (key && typeof (this.redis as any).del === "function") {
      await this.redis.del(key).catch(() => {});
    }
    if (typeof (this.redis as any).hdel === "function") {
      await this.redis.hdel(MOTHER_META_HASH, profileId).catch(() => {});
    }
  }

  private async loadMetaMap(): Promise<Map<string, { key?: string; motherId?: string; email?: string; lastUsedAt?: number }>> {
    const out = new Map<string, { key?: string; motherId?: string; email?: string; lastUsedAt?: number }>();
    if (typeof (this.redis as any).hgetall !== "function") return out;
    try {
      const raw = await this.redis.hgetall(MOTHER_META_HASH);
      for (const [pid, val] of Object.entries(raw || {})) {
        try {
          out.set(pid, JSON.parse(val));
        } catch {
          /* ignore malformed entry */
        }
      }
    } catch {
      /* optional in unit mocks */
    }
    return out;
  }

  private async rankEvictionCandidates(motherProfiles: Profile[]) {
    const now = Date.now();
    const metaMap = await this.loadMetaMap();
    const emails = new Set<string>();
    const ids = new Set<string>();
    for (const p of motherProfiles) {
      const meta = metaMap.get(p.profile_id);
      if (meta?.motherId) ids.add(meta.motherId);
      const em = meta?.email ?? parseEmailFromProfileName(p.name);
      if (em) emails.add(em.toLowerCase());
    }

    let accounts: Array<{
      id: string;
      loginEmail: string;
      status: string;
      syncError: string | null;
      subscriptionStatus: string | null;
      subscriptionExpiresAt: Date | null;
      archivedAt: Date | null;
      health: unknown;
      familyGroups: Array<{
        status: string;
        lastSyncedAt: Date | null;
        members: Array<{ role: string; email: string; status: string }>;
      }>;
    }> = [];
    if ((ids.size || emails.size) && typeof (this.db as any).account?.findMany === "function") {
      accounts = await this.db.account.findMany({
        where: {
          OR: [
            ...(ids.size ? [{ id: { in: [...ids] } }] : []),
            ...(emails.size ? [...emails].map((e) => ({ loginEmail: { equals: e, mode: "insensitive" as const } })) : []),
          ],
        },
        select: {
          id: true,
          loginEmail: true,
          status: true,
          syncError: true,
          subscriptionStatus: true,
          subscriptionExpiresAt: true,
          archivedAt: true,
          health: true,
          familyGroups: {
            select: {
              status: true,
              lastSyncedAt: true,
              members: {
                where: { status: { in: ["ACTIVE", "PENDING"] } },
                select: { role: true, email: true, status: true },
              },
            },
          },
        },
      });
    }

    const byId = new Map(accounts.map((a) => [a.id, a]));
    const byEmail = new Map(accounts.map((a) => [a.loginEmail.toLowerCase(), a]));

    const ranked: Array<{
      profileId: string;
      name: string;
      motherId?: string;
      email?: string;
      key?: string;
      tier: number;
      lastUsedAt: number;
    }> = [];

    for (const p of motherProfiles) {
      const meta = metaMap.get(p.profile_id);
      const parsedEmail = parseEmailFromProfileName(p.name);
      const acc =
        (meta?.motherId ? byId.get(meta.motherId) : undefined) ??
        (meta?.email ? byEmail.get(meta.email.toLowerCase()) : undefined) ??
        (parsedEmail ? byEmail.get(parsedEmail) : undefined);

      const motherId = acc?.id ?? meta?.motherId;
      const email = (acc?.loginEmail ?? meta?.email ?? parsedEmail ?? "").toLowerCase() || undefined;
      if (typeof (this.redis as any).get === "function") {
        if (motherId && (await this.redis.get("gfa:account-lock:" + motherId))) continue;
        if (email && (await this.redis.get("gfa:account-lock:email:" + email))) continue;
      }

      const groups: GroupCandidate[] = acc
        ? acc.familyGroups.map((fg) => ({
            status: fg.status,
            lastSyncedAt: fg.lastSyncedAt,
            account: acc,
            members: fg.members,
          }))
        : [];
      const tier = acc ? computeEvictionPriority(groups, acc.loginEmail, now) : 3;
      const key = meta?.key ?? (acc ? bindingKey({ id: acc.id, email: acc.loginEmail }) : undefined);
      ranked.push({
        profileId: p.profile_id,
        name: p.name,
        motherId,
        email,
        key,
        tier,
        lastUsedAt: meta?.lastUsedAt ?? 0,
      });
    }

    ranked.sort((a, b) => {
      if (b.tier !== a.tier) return b.tier - a.tier; // higher tier evicted first
      return a.lastUsedAt - b.lastUsedAt; // older lastUsedAt evicted first (LRU)
    });
    return ranked;
  }

  private async evictCandidate(
    candidate: { profileId: string; motherId?: string; email?: string; key?: string },
    evict: (profileId: string) => Promise<boolean>,
  ): Promise<boolean> {
    const lockKeys: string[] = [];
    if (candidate.motherId) lockKeys.push("gfa:account-lock:" + candidate.motherId);
    if (candidate.email) lockKeys.push("gfa:account-lock:email:" + candidate.email.toLowerCase());
    const evictOwner = "evict:" + randomUUID();
    const held: string[] = [];
    const releaseHeld = async () => {
      for (const lk of held) {
        if (typeof (this.redis as any).eval === "function") {
          await (this.redis as any)
            .eval(
              "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0",
              1,
              lk,
              evictOwner,
            )
            .catch(() => {});
        } else if (typeof (this.redis as any).del === "function") {
          const cur = await this.redis.get(lk).catch(() => null);
          if (cur === evictOwner) await this.redis.del(lk).catch(() => {});
        }
      }
    };
    try {
      if (lockKeys.length && typeof (this.redis as any).set === "function") {
        for (const lk of lockKeys) {
          if (typeof (this.redis as any).get === "function" && (await this.redis.get(lk))) {
            return false;
          }
          const ok = await (this.redis as any).set(lk, evictOwner, "PX", 20_000, "NX");
          if (!ok) return false;
          held.push(lk);
        }
      }
      const removed = await evict(candidate.profileId).catch(() => false);
      if (removed) {
        await this.deleteMeta(candidate.profileId, candidate.key);
      }
      return removed;
    } finally {
      await releaseHeld();
    }
  }

  /**
   * Periodic background sweep: deletes disqualified (archived/banned/free-empty)
   * GFA-mother-* profiles immediately, and trims idle excess beyond the 6-slot cap.
   */
  async sweep(
    list: () => Promise<Profile[]>,
    evict: (profileId: string) => Promise<boolean>,
    maxInventory: number,
  ) {
    const profiles = await list();
    const motherProfiles = profiles.filter((p) => p.name.startsWith("GFA-mother-"));
    if (!motherProfiles.length) return;
    const nonGfaCount = profiles.filter(
      (p) => !p.name.startsWith("GFA-mother-") && !p.name.startsWith("GFA-session-"),
    ).length;
    const effectiveCap = Math.min(hotMotherLimit(), Math.max(0, maxInventory - nonGfaCount));
    const ranked = await this.rankEvictionCandidates(motherProfiles);
    let currentCount = motherProfiles.length;
    for (const candidate of ranked) {
      const mustRemove = candidate.tier >= 3 || currentCount > effectiveCap;
      if (!mustRemove) break;
      const removed = await this.evictCandidate(candidate, evict);
      if (removed) {
        currentCount--;
      }
    }
  }

  async resolve(
    mother: Mother,
    slot: string,
    owner: string,
    list: () => Promise<Profile[]>,
    create: (name: string) => Promise<string>,
    maxInventory: number,
    evict?: (profileId: string) => Promise<boolean>,
    physicalLimit?: number,
  ) {
    if (!(await isFrequent(this.db, mother))) return;
    const key = bindingKey(mother);
    const check = async () => {
      const locks = await this.redis.mget(familySlotPrefix + slot, "gfa:account-lock:" + mother.id);
      if (!owner || locks.some((value) => value !== owner)) throw new MotherProfileError("母号窗口租约已失效");
    };
    await check();
    const prior = await this.redis.get(key);
    const prefix = "GFA-mother-" + mother.email.trim().toLowerCase().slice(0, 64) + "-";
    const binding: Binding = prior ? JSON.parse(prior) : { name: prefix + randomUUID().slice(-12) };
    const named =
      typeof binding.name === "string" &&
      binding.name.startsWith(prefix) &&
      /^[a-f0-9]{12}$/.test(binding.name.slice(prefix.length));
    if (!named && !/^GFA-mother-[a-f0-9-]{36}$/.test(binding.name)) throw new MotherProfileError("母号环境绑定无效");
    const profiles = await list();
    const matches = profiles.filter((row) => row.name === binding.name);
    if (
      matches.length > 1 ||
      (binding.id && profiles.some((row) => (row.profile_id === binding.id) !== (row.name === binding.name)))
    ) {
      throw new MotherProfileError("AdsPower 母号环境名称或 ID 不一致，请核实");
    }
    await check();
    let id = matches[0]?.profile_id;
    const reused = !!id;
    if (!id) {
      // Stale binding pointed to an evicted/deleted profile; regenerate fresh binding if needed
      if (prior && binding.id) {
        binding.id = undefined;
      }
      const nonSessionProfiles = profiles.filter((p) => !p.name.startsWith("GFA-session-"));
      const motherProfiles = profiles.filter((p) => p.name.startsWith("GFA-mother-"));
      const nonGfaCount = nonSessionProfiles.length - motherProfiles.length;
      const effectiveCap = Math.min(hotMotherLimit(), Math.max(0, maxInventory - nonGfaCount));
      if (effectiveCap <= 0) return;

      const physicalCap = physicalLimit ?? Infinity;
      let currentMotherCount = motherProfiles.length;
      let nonSessionCount = nonSessionProfiles.length;
      let totalProfilesCount = profiles.length;
      if (
        currentMotherCount >= effectiveCap ||
        nonSessionCount >= maxInventory ||
        totalProfilesCount >= physicalCap
      ) {
        if (!evict) return;
        const ranked = await this.rankEvictionCandidates(motherProfiles);
        for (const candidate of ranked) {
          if (
            currentMotherCount < effectiveCap &&
            nonSessionCount < maxInventory &&
            totalProfilesCount < physicalCap
          ) {
            break;
          }
          const ok = await this.evictCandidate(candidate, evict);
          if (ok) {
            currentMotherCount--;
            nonSessionCount--;
            totalProfilesCount--;
          }
        }
        if (
          currentMotherCount >= effectiveCap ||
          nonSessionCount >= maxInventory ||
          totalProfilesCount >= physicalCap
        ) {
          return;
        }
      }

      await check();
      // Reserve the name before creation so a lost response can be reconciled.
      if (!prior && !(await this.redis.set(key, JSON.stringify(binding), "NX"))) {
        throw new MotherProfileError("母号环境正在创建");
      }
      id = await create(binding.name);
      if (!id || profiles.some((row) => row.profile_id === id)) throw new MotherProfileError("母号环境创建结果无效");
    }
    await check();
    const now = Date.now();
    await this.redis.set(
      key,
      JSON.stringify({
        name: binding.name,
        id,
        motherId: mother.id,
        email: mother.email.trim().toLowerCase(),
        lastUsedAt: now,
      }),
    );
    await this.saveMeta(id, {
      key,
      motherId: mother.id,
      email: mother.email.trim().toLowerCase(),
      lastUsedAt: now,
    });
    return { id, reused };
  }
}
