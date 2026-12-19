"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useConsole } from "@/components/console/shell/console-provider";
import { apiRequest, getErrorMessage } from "@/lib/console/client-api";
import {
  canCancelTask,
  canManualCompleteTask,
  canManualFailTask,
  canRetryTask,
} from "@/lib/console/permissions";
import type { TaskSummary } from "@/lib/console/types";
import { toast } from "sonner";

import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { taskNames, taskStates, taskExplanation } from "@/lib/console/task-labels";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
  PaginationEllipsis,
} from "@/components/ui/pagination";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Input as InputField } from "@/components/ui/input";
import { RefreshCw, ChevronRight, Search } from "lucide-react";

import { RuntimePanel, Milestones, LiveLogs, clock } from "./runtime";
import { TaskFlow, TaskTopology, useManualWindows } from "./topology";
import { cleanMessage, parseTaskLog, stages, taskParties } from "@/lib/console/task-progress";
const PAGE_SIZE = 20;

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

type ActioningState = { taskId: string; action: string } | null;

function live(t: TaskSummary) {
  return t.status === "RUNNING" || t.status === "PENDING";
}

function elapsed(t: TaskSummary, now: number) {
  const start = Date.parse((t.status === "RUNNING" && t.startedAt) || t.createdAt);
  const end = live(t) ? now : Date.parse(t.finishedAt || t.updatedAt || "");
  if (!Number.isFinite(end - start)) return null;
  const seconds = Math.max(0, end - start) / 1000;
  return (
    <span className="inline-flex rounded-md bg-muted px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
      {live(t)
        ? (t.status === "RUNNING" ? "运行中 " : "已排队 ") + Math.floor(seconds) + "s"
        : "总耗时 " + seconds.toFixed(1) + "s"}
    </span>
  );
}

function latestStep(t: TaskSummary) {
  const log = t.logs?.[0] ?? t.latestLog;
  if (t.status === "RUNNING" && log && /^Status → RUNNING/.test(log.message))
    return stages[t.stage || ""] || "Worker 已领取任务";
  if (t.status === "PENDING" && (!log || (t.attempt && !t.startedAt))) return "等待 Worker 领取任务";
  const logCutoff = (t.attempt ?? 1) > 1 ? t.startedAt : t.createdAt;
  if (log && (!logCutoff || Date.parse(log.createdAt) >= Date.parse(logCutoff)))
    return parseTaskLog(log).label;
  return stages[t.stage || ""] || "";
}

function useTaskDetail(id: string, actioning: ActioningState) {
  const [task, setTask] = useState<TaskSummary>();
  const [error, setError] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!id) {
      setTask(undefined);
      setError(false);
      return;
    }
    if (actioning) return;
    let stopped = false;
    let hadResponse = false;
    setError(false);
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let again = true;
      try {
        const result = await apiRequest<TaskSummary>("tasks/" + encodeURIComponent(id));
        if (stopped) return;
        hadResponse = true;
        setTask(result);
        setError(false);
        const pendingChildProbe =
          result.status === "SUCCESS" &&
          (!result.finishedAt || Date.now() - Date.parse(result.finishedAt) < 120_000) &&
          Boolean(
            result.childSnapshots?.some(
              (c) => c.hasToken && (Boolean(c.autoCheckAt) || c.autoCheckNote === "检测中"),
            ),
          );
        again =
          live(result) ||
          pendingChildProbe ||
          (result.status === "INVITE_SENT" && taskParties(result).joining) ||
          !!result.retryAt ||
          !!result.linkedTasks?.some((t) => ["RUNNING", "PENDING"].includes(t.status));
      } catch {
        again = hadResponse;
        if (!stopped) setError(true);
      }
      if (!stopped && again) timer = setTimeout(poll, 2500);
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [id, actioning, revision]);
  return { task: task?.id === id ? task : undefined, error, reload: () => refresh((v) => v + 1) };
}

export default function TasksPage() {
  const { user } = useConsole();
  const role = user.role;
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [status, setStatus] = useState("");
  const [kind, setKind] = useState("");
  const [query, setQuery] = useState<string>();
  const latest = useRef(0);
  const [filter, setFilter] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [actioning, setActioning] = useState<ActioningState>(null);

  // Prompt dialogs
  const [promptOpen, setPromptOpen] = useState(false);
  const [promptAction, setPromptAction] = useState<{
    taskId: string;
    type: "complete" | "fail" | "cancel";
  } | null>(null);
  const [promptValue, setPromptValue] = useState("");

  const loadData = useCallback(
    async (quiet = false) => {
      const request = ++latest.current;
      if (!quiet) setIsLoading(true);
      try {
        const params = new URLSearchParams();
        params.set("grouped", "1");
        params.set("page", String(currentPage));
        params.set("pageSize", String(PAGE_SIZE));
        if (status) params.set("status", status);
        if (kind) params.set("type", kind);
        if (query) params.set("search", query);
        const res = await apiRequest<{ items: TaskSummary[]; total: number; counts: Record<string, number> }>(
          `tasks?${params}`,
        );
        if (request !== latest.current) return;
        setCounts(res.counts);
        setFailed(false);
        setTime(Date.now());
        setTasks(res.items);
        setTotalItems(res.total);
      } catch (err) {
        if (request === latest.current) setFailed(true);
        if (!quiet && request === latest.current) toast.error(getErrorMessage(err));
      } finally {
        if (request === latest.current) setIsLoading(false);
      }
    },
    [currentPage, status, kind, query],
  );

  useEffect(() => {
    if (query !== undefined) void loadData();
  }, [loadData, query]);

  const totalPages = Math.ceil(totalItems / PAGE_SIZE);

  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(filter.trim());
      setCurrentPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [filter]);

  useEffect(() => {
    const timer = setInterval(
      () => {
        if (!document.hidden && !isLoading && !actioning) void loadData(true);
      },
      tasks.some((t) => t.retryAt || ["PENDING", "RUNNING"].includes(t.status)) ? 4000 : 20000,
    );
    return () => clearInterval(timer);
  }, [tasks, loadData, isLoading, actioning]);

  async function handleRetry(taskId: string) {
    setActioning({ taskId, action: "retry" });
    try {
      await apiRequest(`tasks/${taskId}/retry`, { method: "POST" });
      toast.success("已重新入队");
      await loadData();
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setActioning(null);
    }
  }

  async function handlePromptSubmit() {
    if (!promptAction) return;
    const { taskId, type } = promptAction;
    setActioning({ taskId, action: type });
    try {
      if (type === "complete") {
        await apiRequest(`tasks/${taskId}/manual-complete`, {
          method: "POST",
          body: { resultMessage: promptValue },
        });
        toast.success("任务已标记为完成");
      } else if (type === "fail") {
        await apiRequest(`tasks/${taskId}/manual-fail`, { method: "POST", body: { reason: promptValue } });
        toast.success("任务已标记为失败");
      } else if (type === "cancel") {
        await apiRequest(`tasks/${taskId}/cancel`, { method: "POST", body: { reason: promptValue } });
        toast.success("已提交终止请求");
      }
      await loadData();
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setActioning(null);
      setPromptOpen(false);
      setPromptAction(null);
      setPromptValue("");
    }
  }

  function openPrompt(taskId: string, type: "complete" | "fail" | "cancel") {
    const defaults = { complete: "手动完成", fail: "手动标记失败", cancel: "操作员终止" };
    setPromptAction({ taskId, type });
    setPromptValue(defaults[type]);
    setPromptOpen(true);
  }

  function renderPagination() {
    if (totalPages <= 1) return null;
    const pages: (number | "ellipsis")[] = [];
    for (let i = 1; i <= totalPages; i++) {
      if (i === 1 || i === totalPages || (i >= currentPage - 2 && i <= currentPage + 2)) pages.push(i);
      else if (pages[pages.length - 1] !== "ellipsis") pages.push("ellipsis");
    }
    return (
      <Pagination className="mt-4">
        <PaginationContent>
          <PaginationItem>
            <PaginationPrevious
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              className={currentPage <= 1 ? "pointer-events-none opacity-50" : "cursor-pointer"}
            />
          </PaginationItem>
          {pages.map((p, idx) =>
            p === "ellipsis" ? (
              <PaginationItem key={`e-${idx}`}>
                <PaginationEllipsis />
              </PaginationItem>
            ) : (
              <PaginationItem key={p}>
                <PaginationLink
                  isActive={p === currentPage}
                  onClick={() => setCurrentPage(p)}
                  className="cursor-pointer"
                >
                  {p}
                </PaginationLink>
              </PaginationItem>
            ),
          )}
          <PaginationItem>
            <PaginationNext
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              className={currentPage >= totalPages ? "pointer-events-none opacity-50" : "cursor-pointer"}
            />
          </PaginationItem>
        </PaginationContent>
      </Pagination>
    );
  }

  const [focusId, setFocusId] = useState("");
  const [openBatch, setOpenBatch] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [time, setTime] = useState(() => Date.now());
  const [failed, setFailed] = useState(false);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const { task: focus, error: detailError, reload } = useTaskDetail(focusId, actioning);
  const windowButton = useManualWindows(canRetryTask(role, "FAILED_FINAL"));
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const q = params.get("q") || "";
    setQuery(q.trim());
    setFilter(q);
    setFocusId(params.get("focus") || "");
  }, []);
  function showTask(id: string) {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("focus", id);
    else url.searchParams.delete("focus");
    if (filter.trim()) url.searchParams.set("q", filter.trim());
    else url.searchParams.delete("q");
    window.history.replaceState(window.history.state, "", url);
    setFocusId(id);
    setTime(Date.now());
  }
  const groups = new Map<string, TaskSummary[]>();
  for (const task of tasks) {
    const key = task.batchId || task.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(task);
  }
  const ticking = tasks.some((t) => t.retryAt || live(t)) || !!(focus && (live(focus) || focus.retryAt));
  useEffect(() => {
    if (!ticking) return;
    setTime(Date.now());
    const id = setInterval(() => setTime(Date.now()), 1000);
    return () => clearInterval(id);
  }, [ticking]);
  function describe(t: TaskSummary) {
    const m = taskParties(t);
    const mother = m.mother || t.account?.name || t.familyGroup?.groupName;
    const subject = m.children.join("、") || mother || "未关联账号";
    const name = m.name;
    const waiting = !!t.retryAt;
    const active =
      ["PENDING", "RUNNING"].includes(t.status) || waiting || (m.joining && t.status === "INVITE_SENT");
    const review = !waiting && (t.status.startsWith("FAILED") || t.status === "MANUAL_REVIEW");
    const partial = t.lastErrorCode === "SUBSCRIPTION_INCOMPLETE";
    const detail = partial
      ? "名单已同步，订阅信息待核实"
      : t.stage && review && !t.lastErrorMessage
        ? "请核对名单，确认后从当前步骤继续"
        : taskExplanation(t.status, t.lastErrorCode, cleanMessage(t.lastErrorMessage || ""));
    const sec = Math.max(0, Math.ceil((Date.parse(t.retryAt || "") - time) / 1000));
    const label = partial
      ? "部分完成"
      : m.joining && t.status === "INVITE_SENT"
        ? "等待母号核实"
        : t.cancelRequested && active
          ? "正在取消"
          : waiting
            ? sec
              ? `${sec} 秒后重试`
              : "等待重试"
            : t.batch?.paused && t.status === "PENDING"
              ? "已暂停"
              : taskStates[t.status] || "待核实";
    const color = active
      ? "text-blue-700 dark:text-blue-300"
      : review
        ? "text-amber-800 dark:text-amber-300"
        : t.status === "CANCELLED"
          ? "text-muted-foreground"
          : "text-emerald-700 dark:text-emerald-400";
    return {
      name,
      subject,
      mother,
      detail,
      label,
      active,
      review,
      note: latestStep(t) || detail,
      color,
    };
  }
  async function control(id: string, action: string, taskIds?: string[]) {
    if (
      (action === "cancel" || action === "retry" || action === "continue") &&
      !window.confirm(
        action === "continue"
          ? "已核实所选 " + taskIds?.length + " 项的家庭归属和邀请状态？继续后可能执行移除或邀请。"
          : action === "cancel"
            ? "取消该批次剩余操作？已提交给 Google 的操作无法撤回。"
            : taskIds
              ? "只重试所选原因下的 " + taskIds.length + " 项失败任务？"
              : "只重试该批次中已失败的任务？",
      )
    )
      return;
    setBatchBusy(true);
    try {
      const r = await apiRequest<{ changed: number; failed: number }>(`tasks/batch/${id}`, {
        method: "POST",
        body: { action, taskIds },
      });
      if (r.failed) toast.error(`${r.failed} 项未更改，请刷新查看`);
      else toast.success("批次已更新");
      await loadData(true);
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setBatchBusy(false);
    }
  }
  function retryable(t: TaskSummary) {
    const isManagedAuto =
      ["ACCEPT_INVITE", "OAUTH_AUTHORIZE"].includes(t.type) &&
      ["console-family", "agent-account", "console-account"].includes(t.source ?? "");
    return (
      !t.stage &&
      !t.retryAt &&
      !t.lastErrorCode?.includes("UNCONFIRMED") &&
      ["FAILED_RETRYABLE", "FAILED_FINAL"].includes(t.status) &&
      (isManagedAuto ||
        [
          "REMOVE_MEMBER",
          "REPLACE_MEMBER",
          "SYNC_FAMILY_GROUP",
          "HEALTH_CHECK_ACCOUNT",
          "INVITE_MEMBER",
        ].includes(t.type))
    );
  }
  function download(items: TaskSummary[]) {
    const rows = items.map((t) => {
      const d = describe(t);
      return {
        操作: d.name,
        对象: d.subject,
        母号: d.mother,
        状态: d.label,
        说明: d.detail,
        时间: t.createdAt,
        任务号: t.id,
      };
    });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(rows, null, 2)], { type: "application/json" }));
    link.download = "家庭组任务-" + items[0].batchId + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  function row(t: TaskSummary) {
    const d = describe(t);
    return (
      <button
        type="button"
        key={t.id}
        className="grid w-full min-w-0 grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 px-4 py-3.5 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_8rem_7.5rem_1rem]"
        onClick={() => showTask(t.id)}
      >
        <span className="min-w-0">
          <span className="block font-medium">{d.name}</span>
          <TaskFlow task={t} />
        </span>
        <span className="min-w-0 space-y-1 text-xs max-md:order-3 max-md:col-span-2">
          <span className="line-clamp-2 break-all leading-5" title={d.note}>
            {d.note}
          </span>
          {d.review && d.note !== d.detail && <span className={"line-clamp-2 " + d.color}>{d.detail}</span>}
          {t.latestLog && (
            <span className="block tabular-nums text-muted-foreground">
              {clock(t.latestLog.createdAt)} 更新
            </span>
          )}
        </span>
        <span className="grid justify-items-start gap-1.5">
          <span className={"flex items-center gap-2 text-xs font-medium " + d.color}>
            <span
              className={
                "size-1.5 shrink-0 rounded-full bg-current " + (live(t) ? "motion-safe:animate-pulse" : "")
              }
            />
            {d.label}
          </span>
          {elapsed(t, time)}
          {(t.attempt ?? 0) > 1 && (
            <span className="text-xs text-muted-foreground">第 {t.attempt} 次尝试</span>
          )}
        </span>
        <span className="text-xs tabular-nums text-muted-foreground max-md:hidden">
          {fmtTime(t.createdAt)}
        </span>
        <ChevronRight className="size-4 text-muted-foreground max-md:hidden" />
      </button>
    );
  }

  return (
    <>
      <section className="mx-auto w-full min-w-0 max-w-[1320px] space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">任务中心</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {failed
                ? "未能更新任务，以下保留上次结果"
                : isLoading
                  ? "正在读取任务…"
                  : counts.review
                    ? `有 ${counts.review} 项需要处理，打开详情查看原因`
                    : counts.active
                      ? `${counts.active} 项正在处理，进度自动更新`
                      : "暂无需要处理的任务"}
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={() => void loadData()} disabled={isLoading}>
            <RefreshCw className={isLoading ? "animate-spin" : ""} />
            刷新
          </Button>
        </header>
        <RuntimePanel onFocus={showTask} />
        <nav
          className="flex justify-between gap-2 overflow-x-auto sm:justify-start sm:gap-5 border-b"
          aria-label="任务状态"
        >
          {[
            ["", "全部"],
            ["active", "进行中"],
            ["review", "需处理"],
            ["done", "已完成"],
            ["cancelled", "已终止"],
          ].map(([value, title]) => (
            <button
              key={value}
              aria-pressed={status === value}
              onClick={() => {
                setStatus(value);
                setCurrentPage(1);
              }}
              className={
                "flex shrink-0 items-center gap-1 border-b-2 pb-3 text-xs sm:gap-2 sm:text-sm font-medium " +
                (status === value
                  ? "border-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground")
              }
            >
              {title}
              <span className="text-xs tabular-nums">{counts[value || "all"] ?? "…"}</span>
            </button>
          ))}
        </nav>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1 sm:max-w-sm">
            <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input
              className="pl-9"
              aria-label="搜索任务"
              type="search"
              placeholder="搜索邮箱、家庭组、订单或任务号"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <select
            aria-label="操作类型"
            className="h-9 rounded-md border bg-background px-3 text-sm"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
              setCurrentPage(1);
            }}
          >
            <option value="">全部操作</option>
            {Object.entries(taskNames).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <span className="ml-auto text-xs text-muted-foreground">共 {totalItems} 项 · 批次合并显示</span>
        </div>
        <div className="overflow-hidden rounded-xl border bg-background">
          <div className="hidden items-center gap-4 border-b bg-muted/40 px-4 py-2.5 text-xs font-medium text-muted-foreground md:grid md:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_8rem_7.5rem_1rem]">
            <span>操作与母子号</span>
            <span>最近执行步骤</span>
            <span>状态与耗时</span>
            <span>提交时间</span>
          </div>
          {isLoading && !tasks.length ? (
            <div className="space-y-3 p-4">
              {[1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-12" />
              ))}
            </div>
          ) : !tasks.length ? (
            <div className="grid justify-items-center gap-3 py-16 text-sm text-muted-foreground">
              {failed ? "任务加载失败" : "没有符合条件的任务"}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setFilter("");
                  setKind("");
                  setStatus("");
                  setCurrentPage(1);
                  if (failed) void loadData();
                }}
              >
                {failed ? "重新加载" : "查看全部"}
              </Button>
            </div>
          ) : (
            <div className="divide-y">
              {Array.from(groups, ([id, items]) => {
                const first = items[0];
                if (!first.batch) return row(first);
                const active = items.filter((t) => describe(t).active).length;
                const review = items.filter((t) => describe(t).review).length;
                const cancelled = items.filter((t) => t.status === "CANCELLED").length;
                const done = items.length - active - review - cancelled;
                return (
                  <div key={id}>
                    <button
                      className="flex w-full flex-wrap items-center gap-3 px-4 py-4 text-left text-sm hover:bg-muted/50"
                      aria-expanded={openBatch === id}
                      onClick={() => setOpenBatch(openBatch === id ? "" : id)}
                    >
                      <ChevronRight className={"size-4 " + (openBatch === id ? "rotate-90" : "")} />
                      <span className="font-semibold">
                        {first.batch.title} · {items.length} 项
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {done} 成功{review > 0 && ` · ${review} 需处理`}
                        {cancelled > 0 && ` · ${cancelled} 已终止`}
                        {active > 0 && (first.batch.paused ? " · 已暂停" : ` · ${active} 进行中`)}
                      </span>
                      <progress
                        className="ml-auto h-1.5 w-28 accent-emerald-600"
                        aria-label="成功完成"
                        value={done}
                        max={items.length}
                      />
                      <span className="text-xs text-muted-foreground">{fmtTime(first.createdAt)}</span>
                    </button>
                    {openBatch === id && (
                      <div className="divide-y border-t bg-muted/20">
                        <div className="flex flex-wrap gap-2 p-3">
                          <Button size="sm" variant="outline" onClick={() => download(items)}>
                            导出结果
                          </Button>
                          {canRetryTask(role, "FAILED_FINAL") && (
                            <>
                              {!!active && (
                                <>
                                  <Button
                                    disabled={batchBusy}
                                    size="sm"
                                    variant="outline"
                                    onClick={() => void control(id, first.batch?.paused ? "resume" : "pause")}
                                  >
                                    {first.batch.paused ? "继续执行" : "暂停后续任务"}
                                  </Button>
                                  <Button
                                    disabled={batchBusy}
                                    size="sm"
                                    variant="outline"
                                    onClick={() => void control(id, "cancel")}
                                  >
                                    取消剩余任务
                                  </Button>
                                </>
                              )}
                              {items.some((t) => t.stage && t.status === "MANUAL_REVIEW") && (
                                <Button
                                  disabled={batchBusy}
                                  size="sm"
                                  variant="outline"
                                  onClick={() =>
                                    void control(
                                      id,
                                      "continue",
                                      items
                                        .filter((t) => t.stage && t.status === "MANUAL_REVIEW")
                                        .map((t) => t.id),
                                    )
                                  }
                                >
                                  已核实，继续待确认项
                                </Button>
                              )}
                              {items.some(retryable) && (
                                <Button
                                  disabled={batchBusy}
                                  size="sm"
                                  onClick={() => void control(id, "retry")}
                                >
                                  仅重试失败项
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                        {review > 0 && (
                          <div className="px-4 pb-3 text-sm">
                            {Array.from(
                              new Set(items.filter((t) => describe(t).review).map((t) => describe(t).detail)),
                            ).map((reason) => (
                              <div className="flex flex-wrap items-center gap-2 py-1" key={reason}>
                                <span className="text-amber-800 dark:text-amber-300">
                                  {
                                    items.filter((t) => describe(t).review && describe(t).detail === reason)
                                      .length
                                  }{" "}
                                  项 · {reason}
                                </span>
                                {canRetryTask(role, "FAILED_FINAL") &&
                                  items.some((t) => retryable(t) && describe(t).detail === reason) && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={batchBusy}
                                      onClick={() =>
                                        void control(
                                          id,
                                          "retry",
                                          items
                                            .filter((t) => retryable(t) && describe(t).detail === reason)
                                            .map((t) => t.id),
                                        )
                                      }
                                    >
                                      重试此类
                                    </Button>
                                  )}
                              </div>
                            ))}
                          </div>
                        )}
                        {[...items]
                          .sort((a, b) => Number(describe(b).review) - Number(describe(a).review))
                          .map(row)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {renderPagination()}
      </section>
      <Sheet
        open={!!focusId}
        onOpenChange={(open) => {
          if (!open) showTask("");
        }}
      >
        <SheetContent
          key={focusId}
          className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-2xl"
        >
          <SheetHeader className="border-b px-5 pr-12">
            <SheetTitle className="flex items-center gap-2">
              {focus ? describe(focus).name : "任务详情"}
              <Button variant="ghost" size="icon-xs" aria-label="刷新详情" onClick={reload}>
                <RefreshCw />
              </Button>
            </SheetTitle>
            <SheetDescription className="select-all break-all text-xs">任务号 {focusId}</SheetDescription>
          </SheetHeader>
          {detailError && (
            <div role="alert" className="flex items-center justify-between gap-2 bg-amber-500/10 p-4">
              {focus ? "详情更新失败，保留上次结果" : "任务详情读取失败，请核对任务号"}
              <Button size="sm" onClick={reload}>
                重新加载
              </Button>
            </div>
          )}
          {!focus && !detailError && <Skeleton className="m-5 h-36" />}
          {focus &&
            (() => {
              const d = describe(focus);
              const s = focus.status;
              const history = focus.executions ?? [];
              const firstStart = history.at(-1)?.startedAt ?? focus.startedAt;
              const duration = (a?: string | null, b?: string | null) =>
                a && b ? (Math.max(0, Date.parse(b) - Date.parse(a)) / 1000).toFixed(1) + " 秒" : null;
              const isRetryAttempt = (history[0]?.attempt ?? focus.attempt ?? 1) > 1;
              const since = isRetryAttempt
                ? (history[0]?.startedAt || focus.startedAt || focus.createdAt)
                : focus.createdAt;
              const logs = (focus.logs ?? []).filter((l) => Date.parse(l.createdAt) >= Date.parse(since));
              const profile = logs.find((l) => l.extra?.profileId)?.extra;
              const browserStart = logs
                .slice()
                .reverse()
                .find((l) => /已取得浏览器窗口|acquired profile/i.test(l.message))?.createdAt;
              const parties = taskParties(focus);
              const childLogin =
                focus.stage === "accept" ||
                (!focus.stage && ["ACCEPT_INVITE", "OAUTH_AUTHORIZE", "PHONE_VERIFY"].includes(focus.type));
              const target =
                focus.stage === "remove" && parties.oldMother
                  ? parties.oldMother
                  : childLogin
                    ? parties.children.at(-1) || parties.mother
                    : parties.mother || parties.children[0];
              return (
                <div className="min-w-0 space-y-6 px-5 py-5 text-sm">
                  <section className="space-y-3 rounded-xl bg-muted/40 p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={
                          "inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-xs font-semibold " +
                          d.color
                        }
                      >
                        <span
                          className={
                            "size-1.5 rounded-full bg-current " +
                            (live(focus) ? "motion-safe:animate-pulse" : "")
                          }
                        />
                        {d.label}
                      </span>
                      {elapsed(focus, time)}
                      {(focus.attempt ?? 0) > 1 && <span className="text-xs">第 {focus.attempt} 次尝试</span>}
                      {live(focus) && (
                        <span className="ml-auto text-xs text-muted-foreground">每 2.5 秒更新</span>
                      )}
                    </div>
                    <p className="break-all text-base font-semibold leading-6">{d.note}</p>
                    {d.note !== d.detail && (
                      <p className={d.review ? d.color : "text-muted-foreground"}>{d.detail}</p>
                    )}
                    {(focus.lastErrorMessage || focus.lastErrorCode) && (
                      <p className="break-all text-xs text-destructive">
                        {focus.lastErrorCode} {cleanMessage(focus.lastErrorMessage || "")}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-x-4 gap-y-1 break-all text-xs text-muted-foreground">
                      <span>
                        Worker{" "}
                        {focus.workerId || history[0]?.workerId || (s === "PENDING" ? "未分配" : "未记录")}
                      </span>
                      {profile && <span>AdsPower {profile.profileId}</span>}
                      {logs.some(
                        (l) =>
                          l.extra?.retained &&
                          (!l.extra.profileId || l.extra.profileId === profile?.profileId),
                      ) && <span>复用热母号环境</span>}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 empty:hidden">
                      {(s === "MANUAL_REVIEW" || s.startsWith("FAILED")) &&
                        windowButton(target, "打开常驻人工窗口")}
                      {d.review && focus.stage && canRetryTask(role, "FAILED_FINAL") && (
                        <Button
                          disabled={!!actioning}
                          onClick={() => {
                            if (
                              window.confirm(
                                "已核对家庭组名单？继续时会重新确认当前步骤，可能执行尚未完成的退组或进组操作。",
                              )
                            )
                              void handleRetry(focus.id);
                          }}
                        >
                          核实并继续
                        </Button>
                      )}
                      {d.review && retryable(focus) && s !== "MANUAL_REVIEW" && canRetryTask(role, s) && (
                        <Button disabled={!!actioning} onClick={() => void handleRetry(focus.id)}>
                          重新执行
                        </Button>
                      )}
                      {canCancelTask(role, s) &&
                        !focus.cancelRequested &&
                        (s !== "RUNNING" ||
                          [
                            "REMOVE_MEMBER",
                            "INVITE_MEMBER",
                            "REPLACE_MEMBER",
                            "SYNC_FAMILY_GROUP",
                            "AGENT_MIGRATE",
                            "AGENT_REPLACE",
                            "ACCEPT_INVITE",
                          ].includes(focus.type)) && (
                          <Button
                            disabled={!!actioning}
                            variant="outline"
                            onClick={() => openPrompt(focus.id, "cancel")}
                          >
                            终止任务
                          </Button>
                        )}
                      {!focus.stage && canManualCompleteTask(role, s) && (
                        <Button disabled={!!actioning} onClick={() => openPrompt(focus.id, "complete")}>
                          已核实完成
                        </Button>
                      )}
                      {canManualFailTask(role, s) && s === "MANUAL_REVIEW" && (
                        <Button
                          disabled={!!actioning}
                          variant="outline"
                          onClick={() => openPrompt(focus.id, "fail")}
                        >
                          确认失败
                        </Button>
                      )}
                    </div>
                  </section>
                  <TaskTopology task={focus} windowButton={windowButton} onFocus={showTask} />
                  <Milestones task={focus} />
                  <LiveLogs task={focus} />
                  <details className="border-t pt-4">
                    <summary className="cursor-pointer font-medium">执行记录与耗时</summary>
                    <dl className="mt-3 grid grid-cols-[6rem_1fr] gap-y-2 break-all text-xs">
                      {Object.entries({
                        家庭组: focus.familyGroup?.groupName,
                        订单: focus.order?.orderNo,
                        提交时间: fmtTime(focus.createdAt),
                        开始时间: firstStart && fmtTime(firstStart),
                        首次排队: duration(focus.createdAt, firstStart),
                        本次等窗口: duration(since, browserStart),
                        本次操作: duration(browserStart, focus.finishedAt),
                        总耗时: duration(focus.createdAt, focus.finishedAt),
                        结束时间: focus.finishedAt && fmtTime(focus.finishedAt),
                      }).map(
                        ([k, v]) =>
                          v && (
                            <div className="contents" key={k}>
                              <dt className="text-muted-foreground">{k}</dt>
                              <dd>{v}</dd>
                            </div>
                          ),
                      )}
                    </dl>
                    {history.map((h) => (
                      <div key={h.attempt} className="mt-3 space-y-1 border-t pt-3 text-xs">
                        <p>
                          第 {h.attempt} 次尝试 ·{" "}
                          {taskStates[h.status] || (h.status === "INTERRUPTED" ? "执行中断" : h.status)}
                        </p>
                        <p className="break-all text-muted-foreground">
                          {fmtTime(h.startedAt)} · {h.workerId}
                        </p>
                        {h.steps.map((step) => (
                          <div key={step.id} className="flex justify-between gap-2">
                            <span>{stages[step.stage] || taskNames[step.stage] || step.stage}</span>
                            <span>
                              {duration(step.startedAt, step.finishedAt) ||
                                (h.status === "RUNNING" ? "执行中" : "未完成")}
                            </span>
                          </div>
                        ))}
                      </div>
                    ))}
                  </details>
                </div>
              );
            })()}
        </SheetContent>
      </Sheet>
      {/* Prompt dialog for manual actions */}
      <Dialog open={promptOpen} onOpenChange={setPromptOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {promptAction?.type === "complete"
                ? "手动完成"
                : promptAction?.type === "fail"
                  ? "手动失败"
                  : "终止任务"}
            </DialogTitle>
            <DialogDescription>
              {promptAction?.type === "complete"
                ? "填写完成说明"
                : promptAction?.type === "fail"
                  ? "填写失败原因"
                  : "提交给 Google 的操作无法撤回，执行中的任务会在下一处检查时停止。"}
            </DialogDescription>
          </DialogHeader>
          <div className="py-4">
            <Label>说明</Label>
            <InputField
              value={promptValue}
              onChange={(e) => setPromptValue(e.target.value)}
              className="mt-2"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPromptOpen(false)}>
              取消
            </Button>
            <Button disabled={!!actioning} onClick={() => void handlePromptSubmit()}>
              确认
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
