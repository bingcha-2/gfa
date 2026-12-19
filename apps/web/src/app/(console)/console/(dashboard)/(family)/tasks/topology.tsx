"use client";

import { useEffect, useState } from "react";
import { ArrowRight, ArrowUpRight, Monitor } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { CopyLabel } from "@/components/console/google-family/copy-label";
import {
  accountHref,
  childHref,
  familyLink,
  MotherBadges,
  ChildBadges,
  SeatBar,
} from "@/components/console/google-family/family-linkage";
import { apiRequest, getErrorMessage } from "@/lib/console/client-api";
import { taskNames, taskStates } from "@/lib/console/task-labels";
import { cleanMessage, taskParties } from "@/lib/console/task-progress";
import type { TaskSummary } from "@/lib/console/types";

const motherBadge =
  "inline-flex w-fit shrink-0 rounded bg-indigo-500/10 px-1.5 py-0.5 text-xs font-medium text-indigo-700 dark:text-indigo-300";
const childBadge =
  "inline-flex w-fit shrink-0 rounded bg-teal-500/10 px-1.5 py-0.5 text-xs font-medium text-teal-800 dark:text-teal-300";

export function TaskFlow({ task }: { task: TaskSummary }) {
  const { mother, oldMother, children } = taskParties(task);
  if (!mother && !children.length)
    return (
      <span className="text-muted-foreground">
        {task.account?.name || task.familyGroup?.groupName || task.order?.orderNo || "未关联账号"}
      </span>
    );
  return (
    <span className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
      {oldMother && oldMother !== mother && (
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
          <span className={motherBadge}>原母号</span>
          <span className="truncate">{oldMother}</span>
          <ArrowRight className="size-3" />
        </span>
      )}
      {mother && (
        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
          <span className={motherBadge}>母号</span>
          <span className="truncate" title={mother}>
            {mother}
          </span>
        </span>
      )}
      {mother && children.length > 0 && <ArrowRight className="size-3.5 text-muted-foreground" />}
      {children.map((email) => (
        <span key={email} className="inline-flex min-w-0 max-w-full items-center gap-1.5">
          <span className={childBadge}>子号</span>
          <span className="truncate" title={email}>
            {email}
          </span>
        </span>
      ))}
    </span>
  );
}

export function useManualWindows(allowed: boolean) {
  const [busy, setBusy] = useState("");
  const [opened, setOpened] = useState<string[]>([]);
  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    void apiRequest<{ windows?: Array<{ active?: boolean; email?: string }> }>("family-ops/manual-window/status")
      .then((res) => {
        if (cancelled || !Array.isArray(res?.windows)) return;
        setOpened(
          res.windows
            .filter((w) => w?.active && typeof w.email === "string")
            .map((w) => w.email!.toLowerCase()),
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [allowed]);
  async function toggle(email: string, finish: boolean) {
    if (busy || !allowed) return;
    const norm = email.toLowerCase();
    setBusy(email);
    try {
      await apiRequest("family-ops/manual-window/" + (finish ? "finish" : "open"), {
        method: "POST",
        body: { email },
      });
      setOpened((prev) => (finish ? prev.filter((e) => e !== norm) : prev.includes(norm) ? prev : [...prev, norm]));
      toast.success(finish ? "已关闭窗口并释放账号锁" : "已打开常驻窗口，处理完毕后请关闭并释放账号锁");
    } catch (err) {
      toast.error(cleanMessage(getErrorMessage(err)));
    } finally {
      setBusy("");
    }
  }
  return (email: string | undefined, label: string) => {
    if (!allowed || !email) return null;
    const finish = opened.includes(email.toLowerCase());
    return (
      <Button
        size="xs"
        title={email}
        variant="outline"
        disabled={!!busy}
        onClick={() => void toggle(email, finish)}
      >
        <Monitor />
        {busy === email ? "处理中…" : finish ? "关闭窗口并释放" : label}
      </Button>
    );
  };
}

export function TaskTopology({
  task,
  onFocus,
  windowButton,
}: {
  task: TaskSummary;
  onFocus: (id: string) => void;
  windowButton: ReturnType<typeof useManualWindows>;
}) {
  const mother = task.motherSnapshot;
  const group = mother?.group;
  const parties = taskParties(task);
  const children = task.childSnapshots ?? [];
  const linked = task.linkedTasks ?? [];
  const both = !!parties.mother && !!parties.children.length;
  if (!parties.mother && !parties.children.length && linked.length < 2) return null;
  return (
    <section className="space-y-3">
      <h3 className="font-semibold">母子联动</h3>
      <div
        className={
          "grid items-start gap-2 " + (both ? "sm:grid-cols-[minmax(0,1fr)_1rem_minmax(0,1fr)]" : "")
        }
      >
        {parties.mother && (
          <div className="min-w-0 space-y-3 rounded-xl border p-3">
            <span className={motherBadge}>母号</span>
            <div>
              <CopyLabel label="母号邮箱" value={parties.mother} />
            </div>
            {parties.oldMother && parties.oldMother !== parties.mother && (
              <a className={familyLink + " break-all"} href={accountHref(parties.oldMother)}>
                原母号 {parties.oldMother}
              </a>
            )}
            {mother && <MotherBadges account={mother} />}
            {mother?.archived && <span className="text-xs text-muted-foreground">已归档</span>}
            {group && (
              <>
                <SeatBar available={group.availableSlots} pending={group.pendingInviteCount} />
                <ul className="space-y-1 text-xs">
                  {group.members.map((m) => (
                    <li key={m.id} className="flex items-baseline gap-2">
                      <span
                        className={
                          m.status === "ACTIVE"
                            ? "text-emerald-700 dark:text-emerald-300"
                            : "text-amber-700 dark:text-amber-300"
                        }
                      >
                        {m.status === "ACTIVE" ? "在组" : "待接"}
                      </span>
                      <a className="min-w-0 flex-1 break-all hover:underline" href={childHref(m.email)}>
                        {m.email}
                      </a>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className="flex flex-wrap items-center gap-2.5">
              <a className={familyLink} href={accountHref(parties.mother)}>
                定位母号
                <ArrowUpRight className="size-3" />
              </a>
              {mother && (
                <a className={familyLink} href={"/console/groups?accountId=" + encodeURIComponent(mother.id)}>
                  管理家庭组
                </a>
              )}
              {windowButton(parties.mother, "打开母号常驻窗")}
            </div>
          </div>
        )}
        {both && <ArrowRight className="size-4 place-self-center text-muted-foreground max-sm:rotate-90" />}
        {!!parties.children.length && (
          <div className="grid min-w-0 gap-2">
            {parties.children.map((email) => {
              const child = children.find((c) => c.loginEmail.toLowerCase() === email);
              return (
                <div className="min-w-0 space-y-3 rounded-xl border p-3" key={email}>
                  <span className={childBadge}>子号</span>
                  <div>
                    <CopyLabel label="子号邮箱" value={child?.loginEmail || email} />
                  </div>
                  {child && <ChildBadges child={child} status={child.membershipStatus} />}
                  {child?.motherEmail && child.motherEmail !== parties.mother && (
                    <a className={familyLink + " break-all"} href={accountHref(child.motherEmail)}>
                      当前母号 {child.motherEmail}
                    </a>
                  )}
                  {child?.autoCheckNote && (
                    <p className="break-all text-xs text-muted-foreground">
                      {cleanMessage(child.autoCheckNote)}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2.5">
                    <a className={familyLink} href={childHref(email)}>
                      定位子号
                      <ArrowUpRight className="size-3" />
                    </a>
                    {child?.id && windowButton(email, "打开子号常驻窗")}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {linked.length > 1 && (
        <>
          <h4 className="pt-1 text-xs font-medium text-muted-foreground">关联任务链 · {linked.length} 项</h4>
          <ol className="grid gap-1.5">
            {linked.map((t, i) => (
              <li key={t.id}>
                <button
                  aria-current={t.id === task.id ? "step" : undefined}
                  onClick={() => onFocus(t.id)}
                  className="flex w-full items-center gap-3 rounded-md border px-3 py-2 text-left text-xs hover:bg-muted aria-[current=step]:border-teal-600 aria-[current=step]:bg-teal-500/5"
                >
                  <span className="tabular-nums text-muted-foreground">{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{taskNames[t.type] || t.type}</span>
                    <span className="block truncate text-muted-foreground">
                      {t.seatEmail || t.account?.loginEmail || t.id}
                    </span>
                  </span>
                  <span
                    className={
                      t.status.startsWith("FAILED")
                        ? "text-destructive"
                        : t.status === "RUNNING"
                          ? "text-blue-600"
                          : ""
                    }
                  >
                    {taskStates[t.status] || t.status}
                  </span>
                  <ArrowRight className="size-3.5" />
                </button>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
