type Member = { role: string; email: string; status: string };
type Group = {
  status: string;
  lastSyncedAt: Date | null;
  account: { loginEmail: string; status: string; syncError: string | null };
  members: Member[];
};

export const rosterFields = {
  status: true, lastSyncedAt: true,
  account: { select: { loginEmail: true, status: true, syncError: true } },
  members: {
    where: { status: { in: ["ACTIVE", "PENDING"] as ("ACTIVE" | "PENDING")[] } },
    select: { role: true, email: true, status: true },
  },
} as const;

export function rosterSummary(group: Group) {
  const owner = group.account.loginEmail.trim().toLowerCase();
  const active = new Set<string>();
  const pending = new Set<string>();
  for (const member of group.members) {
    const email = member.email.trim().toLowerCase();
    if (!email || email === owner || /owner|manager|管理员|管理員/i.test(member.role)) continue;
    if (member.status === "ACTIVE") active.add(email);
    if (member.status === "PENDING") pending.add(email);
  }
  for (const email of active) pending.delete(email);
  const error = group.account.syncError;
  const uncertain = !group.lastSyncedAt || group.status === "DISABLED" || group.account.status !== "HEALTHY" ||
    (error && !["INVITE_COOLDOWN", "SUBSCRIPTION_EXPIRED", "SUBSCRIPTION_SUSPENDED"].includes(error));
  return {
    rosterState: uncertain ? "unknown" : active.size ? "occupied" : "empty",
    childCount: active.size,
    pendingChildCount: pending.size,
    childEmails: [...active, ...pending],
  };
}

// Derived on read from the current roster. Do not use task counts or change
// health, subscription eligibility, manual-only rules or automation priority.
export function currentFamilyUse(group: Group & {
  account: { subscriptionStatus: string | null; subscriptionExpiresAt: Date | null };
}, now: number) {
  const roster = rosterSummary(group);
  const expiry = group.account.subscriptionExpiresAt?.getTime() ?? 0;
  const eligible = roster.rosterState !== "unknown" && group.account.subscriptionStatus === "ACTIVE" &&
    !group.account.syncError && (expiry === 0 || expiry > now);
  const tier = !eligible ? 0 : roster.childCount > 0 ? 2 : roster.pendingChildCount > 0 ? 1 : 0;
  return { roster, tier, expiry, frequent: tier > 0 };
}
