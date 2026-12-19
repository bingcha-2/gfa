"use client";

import type { AccountSummary, MotherInfo } from "@/lib/console/types";
import { planLabel } from "@/lib/console/family-status";

export const familyLink =
  "inline-flex items-center gap-1 text-xs font-medium text-teal-700 underline-offset-4 hover:underline dark:text-teal-300";
export const accountHref = (email: string) => "/console/accounts?q=" + encodeURIComponent(email);
export const childHref = (email: string) => "/console/agent-service?q=" + encodeURIComponent(email);
export const taskHref = (id: string) => "/console/tasks?focus=" + encodeURIComponent(id);

function tag(status?: string) {
  const tone =
    status === "OK"
      ? "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"
      : status === "VERIFY" || status === "PENDING"
        ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
        : status && status !== "UNKNOWN"
          ? "bg-destructive/10 text-destructive"
          : "bg-muted text-muted-foreground";
  return "rounded-md px-1.5 py-0.5 text-xs font-medium " + tone;
}

export function MotherBadges({ account, slots }: { account: MotherInfo; slots?: number }) {
  const tier = account.health?.paidTier;
  const free = tier === "free-tier";
  const ag = account.health?.antigravity;
  return (
    <div className="flex flex-wrap items-center gap-1 text-xs">
      <span title={planLabel(account)} className={tag(free ? "free" : tier ? "OK" : undefined)}>
        {free
          ? "实测 Free · 订阅已掉"
          : tier?.includes("ultra")
            ? "实测 Ultra"
            : tier
              ? "实测 " + tier
              : planLabel(account)}
      </span>
      <span className={tag(ag)}>AG: {ag || "未检测"}</span>
      {account.archivedAt && <span className={tag()}>已归档</span>}
      {slots != null && <span className="text-muted-foreground">剩余 {slots} 空位</span>}
    </div>
  );
}

export function ChildBadges({
  child,
  status,
}: {
  child: { health?: AccountSummary["health"]; hasToken: boolean; archived?: boolean; banned?: boolean };
  status?: string | null;
}) {
  const h = child.health;
  return (
    <div className="flex flex-wrap gap-1">
      <span className={tag(status === "ACTIVE" ? "OK" : status || undefined)}>
        {status === "ACTIVE" ? "已入组 ACTIVE" : status === "PENDING" ? "待接受 PENDING" : "未入组"}
      </span>
      <span className={tag()}>{child.hasToken ? "已有 RT" : "无 RT"}</span>
      <span className={tag(h?.google)}>Google {h?.google || "未检测"}</span>
      <span className={tag(h?.antigravity)}>Antigravity {h?.antigravity || "未检测"}</span>
      <span className={tag()}>{h?.paidTier || "套餐未检测"}</span>
      {child.archived && <span className={tag()}>已归档</span>}
      {child.banned && <span className={tag("DISABLED")}>已停用</span>}
    </div>
  );
}

export function SeatBar({
  available,
  pending = 0,
  compact = false,
}: {
  available: number;
  pending?: number;
  compact?: boolean;
}) {
  const free = Math.min(5, Math.max(0, available));
  const used = 5 - free;
  return (
    <div className="space-y-1.5 text-xs tabular-nums text-muted-foreground">
      <div className="flex gap-1" aria-hidden="true">
        {Array.from({ length: 5 }, (_, i) => (
          <span
            key={i}
            className={
              "h-1.5 flex-1 rounded-sm " +
              (i >= used
                ? "bg-muted-foreground/15"
                : i >= used - pending
                  ? "bg-amber-500"
                  : "bg-teal-600 dark:bg-teal-400")
            }
          />
        ))}
      </div>
      <p>
        {compact ? used + " / 5 已占" : "已用 " + used + " / 5 成员位"} · 剩余 {free} 空位
      </p>
    </div>
  );
}
