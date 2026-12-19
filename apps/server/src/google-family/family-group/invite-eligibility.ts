import type { Prisma } from "@prisma/client";

// Older workers stored billing observations in syncError. They do not block family sharing.
const billingOnly = ["SUBSCRIPTION_SUSPENDED", "SUBSCRIPTION_EXPIRED"];

export const automaticFamilyWhere = {
  status: "ACTIVE",
  availableSlots: { gt: 0 },
  account: {
    archivedAt: null,
    status: "HEALTHY",
    OR: [{ syncError: null }, { syncError: { in: billingOnly } }],
  },
} satisfies Prisma.FamilyGroupWhereInput;

// A user-selected target can also be a manual-only group.
export const manualFamilyWhere = {
  ...automaticFamilyWhere,
  status: { in: ["ACTIVE", "MANUAL_ONLY"] },
} satisfies Prisma.FamilyGroupWhereInput;

export function invitationBlock(groupStatus: string, account: {status: string; syncError: string | null; archivedAt?: Date | null}) {
  if (account.archivedAt) return "母号已归档";
  if (groupStatus !== "ACTIVE" && groupStatus !== "MANUAL_ONLY") return "家庭组已停用";
  if (account.status !== "HEALTHY") return "请先检查母号登录状态";
  if (account.syncError === "INVITE_COOLDOWN") return "母号邀请冷却中";
  if (account.syncError && !billingOnly.includes(account.syncError)) return "母号同步异常，请先同步";
  return null;
}
