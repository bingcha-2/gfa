"use client";

import { useEffect, useState } from "react";
import { ArrowUpRight, Plus, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { apiRequest, getErrorMessage } from "@/lib/console/client-api";
import { taskNames, taskStates } from "@/lib/console/task-labels";
import type { AccountSummary, BoundChild } from "@/lib/console/types";
import { CopyLabel } from "./copy-label";
import { ChildBadges, MotherBadges, SeatBar, childHref, familyLink, taskHref } from "./family-linkage";

type Standby = {
  loginEmail: string;
  memberships: unknown[];
  isMother: boolean;
  banned: boolean;
  hasPassword: boolean;
  archivedAt?: string | null;
  joinState?: string | null;
  oauthState?: string | null;
  health?: AccountSummary["health"];
};
function dot(c: BoundChild) {
  if (c.memberStatus === "PENDING") return "bg-amber-500";
  if (
    c.archived ||
    c.banned ||
    c.health?.blocked ||
    c.health?.google === "DISABLED" ||
    c.health?.google === "REAUTH" ||
    c.health?.antigravity === "DISABLED"
  ) {
    return "bg-destructive";
  }
  if (!c.health) return "bg-muted-foreground";
  if (c.health.antigravity === "VERIFY" || c.health.paidTier === "free-tier") return "bg-amber-500";
  return c.health.google === "OK" && c.health.antigravity === "OK" ? "bg-emerald-500" : "bg-amber-500";
}

export function MotherFamilyCell({
  account,
  open,
  canOperate,
}: {
  account: AccountSummary;
  open: (childId?: string) => void;
  canOperate: boolean;
}) {
  const family = account.familySummary;
  return (
    <div className="grid w-60 gap-2 whitespace-normal">
      {family?.groupId ? (
        <SeatBar compact available={family.availableSlots} pending={family.pendingInviteCount} />
      ) : (
        <span className="text-xs text-muted-foreground">尚未关联家庭组</span>
      )}
      {!!family?.children.length && (
        <div className="flex flex-wrap gap-1">
          {family.children.map((c) => (
            <button
              type="button"
              key={c.memberId}
              onClick={() => open(c.memberId)}
              title={
                c.email +
                " · " +
                c.memberStatus +
                " · " +
                (c.health?.antigravity ?? "未检测") +
                " · " +
                (c.health?.paidTier ?? "套餐待确认")
              }
              className="flex max-w-full items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-xs hover:bg-accent hover:underline"
            >
              <span className={"size-1.5 shrink-0 rounded-full " + dot(c)} />
              <span className="truncate">{c.email}</span>
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        <button type="button" className={familyLink} onClick={() => open()}>
          <Users className="size-3.5" />
          {canOperate && !account.archivedAt ? "母子联动 / 拉子号" : "母子联动"}
        </button>
        <a className={familyLink} href={"/console/groups?accountId=" + encodeURIComponent(account.id)}>
          管理家庭组
        </a>
      </div>
      {account.recentActiveTasks?.map((task) => (
        <a
          key={task.id}
          href={taskHref(task.id)}
          className={
            "flex w-fit items-center gap-1.5 rounded-md px-2 py-1 text-xs hover:underline " +
            (task.status === "MANUAL_REVIEW"
              ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
              : "bg-blue-500/10 text-blue-700 dark:text-blue-300")
          }
        >
          <span className="size-1.5 shrink-0 rounded-full bg-current motion-safe:animate-pulse" />
          {taskStates[task.status]} · {taskNames[task.type] || task.type}
          <ArrowUpRight className="size-3" />
        </a>
      ))}
    </div>
  );
}

export function MotherChildDrawer({
  account,
  selected,
  canOperate,
  close,
}: {
  account: AccountSummary;
  selected?: string;
  canOperate: boolean;
  close: () => void;
}) {
  const family = account.familySummary;
  const children = family?.children ?? [];
  const [options, setOptions] = useState<Standby[]>();
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const writable = canOperate && !account.archivedAt;
  const slots = family?.groupId ? family.availableSlots : 5;
  const lines = input
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const email = account.loginEmail;
  useEffect(() => {
    if (!writable || !slots) return;
    let stopped = false;
    apiRequest<Standby[]>("agent-accounts/memberships")
      .then((rows) => {
        if (!stopped)
          setOptions(
            rows.filter(
              (r) =>
                !r.memberships.length &&
                !r.archivedAt &&
                !r.isMother &&
                !r.banned &&
                r.hasPassword &&
                !r.health?.blocked &&
                !r.joinState &&
                r.oauthState !== "授权中",
            ),
          );
      })
      .catch(() => {
        if (!stopped) {
          setOptions([]);
          setError("备用子号加载失败，仍可粘贴子号。");
        }
      });
    return () => {
      stopped = true;
    };
  }, [writable, slots]);

  async function submit(path: string, body: object) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await apiRequest<{
        taskId?: string;
        taskIds?: string[];
        childConflicts?: unknown[];
        motherConflict?: unknown;
        skippedCount?: number;
      }>(path, { method: "POST", body });
      const id = result.taskId || result.taskIds?.[0];
      if (result.childConflicts?.length || result.motherConflict)
        setError("账号已存在或已归档。请核对账号，沿用已有凭据时仅填写邮箱。");
      else if (!id) setError("未生成任务，请刷新并核对订阅及成员状态。");
      else {
        setInput("");
        if (result.skippedCount) toast.warning("有 " + result.skippedCount + " 项未入队，请核对名单");
        window.location.assign(taskHref(id));
        return;
      }
    } catch (err) {
      setError(getErrorMessage(err));
    }
    setBusy(false);
  }
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <SheetContent className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <SheetHeader className="border-b px-5 pr-12">
          <SheetTitle>母子联动</SheetTitle>
          <SheetDescription className="break-all">
            {email} · {family?.groupName || "尚未关联家庭组"}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-5 pb-6">
          <MotherBadges account={account} />
          {family?.groupId && <SeatBar available={slots} pending={family.pendingInviteCount} />}
          <section>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">关联子号 · {children.length}</h3>
              <a href={"/console/agent-service?mother=" + encodeURIComponent(email)} className={familyLink}>
                查看同组子号 <ArrowUpRight className="size-3.5" />
              </a>
            </div>
            {!children.length && <p className="mt-2 text-xs text-muted-foreground">当前名单没有子号。</p>}
            {children
              .slice()
              .sort((a, b) => Number(b.memberId === selected) - Number(a.memberId === selected))
              .map((c) => (
                <article
                  key={c.memberId}
                  className={
                    "mt-2 space-y-2 rounded-lg border p-3 " +
                    (c.memberId === selected ? "border-teal-600 bg-teal-500/5" : "")
                  }
                >
                  <CopyLabel label="子号邮箱" value={c.email} />
                  <ChildBadges child={c} status={c.memberStatus} />
                  <div className="flex items-center justify-between">
                    <a className={familyLink} href={childHref(c.email)}>
                      定位子号 <ArrowUpRight className="size-3.5" />
                    </a>
                    {writable && (
                      <Button
                        disabled={busy}
                        variant="destructive"
                        size="xs"
                        onClick={() => {
                          if (
                            window.confirm(
                              "确认从 " +
                                email +
                                " 的家庭组移除 " +
                                c.email +
                                " 或撤销其邀请？此操作无法撤回。",
                            )
                          )
                            void submit("family-groups/" + encodeURIComponent(c.groupId) + "/remove-member", {
                              memberEmail: c.email,
                            });
                        }}
                      >
                        {c.memberStatus === "PENDING" ? "撤销邀请" : "移除子号"}
                      </Button>
                    )}
                  </div>
                </article>
              ))}
          </section>
          {writable &&
            children.length > 0 &&
            (account.health?.paidTier === "free-tier" ||
              account.subscriptionStatus === "EXPIRED" ||
              account.subscriptionStatus === "SUSPENDED" ||
              (account.subscriptionExpiresAt && Date.parse(account.subscriptionExpiresAt) <= Date.now()) ||
              /^(free|免费)|15\s*gb/i.test((account.subscriptionPlan || "").trim())) && (
            <Button
              disabled={busy}
              variant="destructive"
              onClick={() => {
                if (
                  window.confirm(
                    "确认清退 " +
                      email +
                      " 旗下所有家庭组的成员和待接受邀请？母号将保留。\n" +
                      children.map((c) => c.email).join("\n"),
                  )
                )
                  void submit("family-ops/evict-free", { motherEmails: [email] });
              }}
            >
              清退子号（保留母号不归档）
            </Button>
          )}
          {writable &&
            (slots > 0 ? (
              <section className="space-y-3 border-t pt-4">
                <h3 className="font-semibold">邀请新子号</h3>
                <select
                  className="h-9 w-full rounded-lg border bg-background px-2"
                  disabled={!options?.length || busy}
                  aria-label="选择备用子号"
                  value=""
                  onChange={(e) => {
                    const next = e.target.value;
                    if (next && !lines.includes(next)) setInput([...lines, next].join("\n"));
                  }}
                >
                  <option value="">
                    {!options
                      ? "正在读取备用子号…"
                      : options.length
                        ? "选择未入组的备用子号"
                        : "暂无可用备用子号"}
                  </option>
                  {options?.map((o) => (
                    <option key={o.loginEmail} value={o.loginEmail}>
                      {o.loginEmail}
                    </option>
                  ))}
                </select>
                <Textarea
                  aria-label="子号凭据或邮箱"
                  autoComplete="off"
                  spellCheck={false}
                  value={input}
                  disabled={busy}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder="每行一个已有邮箱或新子号凭据（邮箱----密码----辅助邮箱----2FA 密钥）"
                />
                <p className="text-xs text-muted-foreground">
                  将以此母号发送邀请，子号随后接邀并核对授权。不会覆盖已有凭据。
                </p>
                {lines.length > slots && (
                  <p className="text-xs text-destructive">仅剩 {slots} 个空位，请减少子号数量。</p>
                )}
                <Button
                  disabled={busy || !lines.length || lines.length > slots}
                  onClick={() => void submit("family-ops/pair", { motherEmail: email, childLines: lines })}
                >
                  <Plus />
                  单窗拉子号入此母号
                </Button>
              </section>
            ) : (
              <p className="text-muted-foreground">当前没有可分配空位。</p>
            ))}
          {error && (
            <p role="alert" className="break-all text-destructive">
              {error}
            </p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
