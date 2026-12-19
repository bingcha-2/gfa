import type { FamilyGroupSummary } from "./types";

type Subscription = { subscriptionStatus?: string | null; subscriptionPlan?: string | null; subscriptionExpiresAt?: string | null };

export function planLabel(account?: Subscription) {
  const plan = account?.subscriptionPlan?.trim();
  switch (account?.subscriptionStatus) {
    case "ACTIVE": return plan || "订阅有效";
    case "EXPIRED": return plan ? `${plan} · 已过期` : "已过期";
    case "SUSPENDED": return plan === "免费版 15 GB" ? plan : plan ? `${plan} · 已暂停` : "未确认付费订阅";
    default: return plan || "待确认";
  }
}

export function planDate(account?: Subscription) {
  if (!account?.subscriptionExpiresAt || !["ACTIVE", "EXPIRED"].includes(account.subscriptionStatus ?? "")) return "";
  return new Date(account.subscriptionExpiresAt).toLocaleDateString("zh-CN");
}

export function groupLabel(group: FamilyGroupSummary) {
  if (group.status === "DISABLED") return "已禁用";
  if (group.account?.syncError === "INVITE_COOLDOWN") return "邀请冷却中";
  if (group.account?.status !== "HEALTHY") return "检查母号";
  const error = group.account.syncError;
  if (error && !["SUBSCRIPTION_SUSPENDED", "SUBSCRIPTION_EXPIRED"].includes(error)) return "同步异常";
  if (group.availableSlots <= 0) return "已满";
  return "可邀请";
}

export function matchesSubscription(account: Subscription | undefined, filter: string) {
  const status = account?.subscriptionStatus ?? "UNKNOWN";
  const plan = account?.subscriptionPlan ?? "";
  switch (filter) {
    case "ALL": return true;
    case "ULTRA": return (status === "ACTIVE" || status === "UNKNOWN") && /\bultra\b/i.test(plan);
    case "PRO": return (status === "ACTIVE" || status === "UNKNOWN") && /\bpro\b/i.test(plan);
    case "FREE": return plan === "免费版 15 GB";
    default: return filter === status;
  }
}
