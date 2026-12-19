"use client";
import { useEffect, useState, useMemo } from "react";
import { apiRequest } from "@/lib/console/client-api";
import { taskNames } from "@/lib/console/task-labels";
import { Activity, ChevronDown, Check, AlertCircle, Copy, ArrowDownUp } from "lucide-react";
import { chronological, cleanMessage, parseTaskLog, stages, taskProgress } from "@/lib/console/task-progress";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import type { TaskSummary, TaskLog } from "@/lib/console/types";

type Runtime = {
  redis: boolean;
  database: boolean;
  probes?: { ok: boolean; ms: number; checkedAt: string }[];
  workers: {
    inventory?: { total: number; limit: number; available: number; checkedAt: number };
    slots?: { slot: number; ttl: number }[];
    workerId: string;
    free: number;
    poolSize: number;
    capacity: number;
  }[];
  proxy?: {
    address: string;
    ms: number;
    ok: boolean;
    checkedAt: string;
    lastFailedAt?: string;
    failures: number;
    streak: number;
  };
  paused: boolean;
  waiting: number;
  active: number;
  delayed: number;
  running: { id: string; type: string; stage?: string; startedAt: string; workerId: string }[];
};
export const clock = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour12: false });

const stepStates: Record<string, string> = {
  done: "已完成",
  active: "进行中",
  queued: "排队中",
  waiting: "待执行",
  error: "需处理",
  stopped: "已停止",
};

export function Milestones({ task }: { task: TaskSummary }) {
  const steps = useMemo(() => taskProgress(task), [task]);
  return (
    <section>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">执行阶段</h3>
        <span className="text-xs text-muted-foreground">
          已完成 {steps.filter((s) => s.state === "done").length} / {steps.length}
        </span>
      </div>
      <ol className="mt-3 space-y-1">
        {steps.map(({ id, state, label, at }, i) => {
          const active = state === "active";
          const error = state === "error";
          return (
            <li
              key={id}
              aria-current={active ? "step" : undefined}
              className={
                "flex items-center gap-3 rounded-lg px-2.5 py-2 " +
                (active
                  ? "bg-blue-500/10 text-blue-700 dark:text-blue-300"
                  : error
                    ? "bg-destructive/5 text-destructive"
                    : state === "waiting"
                      ? "text-muted-foreground"
                      : "")
              }
            >
              <span
                className={
                  "grid size-5 shrink-0 place-items-center rounded-full text-xs " +
                  (state === "done" ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted")
                }
              >
                {state === "done" ? (
                  <Check className="size-3.5" />
                ) : error ? (
                  <AlertCircle className="size-4" />
                ) : active ? (
                  <span className="size-2.5 rounded-full bg-blue-600 motion-safe:animate-pulse" />
                ) : (
                  i + 1
                )}
              </span>
              <span className="font-medium">{label}</span>
              <time className="ml-auto text-xs tabular-nums text-muted-foreground">{at && clock(at)}</time>
              <span className="shrink-0 text-xs">
                {error && task.status.startsWith("FAILED") ? "失败" : stepStates[state]}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function logLine(log: TaskLog) {
  return [
    log.createdAt,
    log.level,
    log.extra?.profileId && "环境 " + log.extra.profileId,
    cleanMessage(log.message),
  ]
    .filter(Boolean)
    .join(" ");
}
const levelColor = (level: string) =>
  level === "ERROR"
    ? "text-destructive bg-destructive/10"
    : level === "WARN"
      ? "text-amber-800 bg-amber-500/10 dark:text-amber-300"
      : level === "INFO"
        ? "text-blue-700 bg-blue-500/10 dark:text-blue-300"
        : "bg-muted text-muted-foreground";

export function LiveLogs({ task }: { task: TaskSummary }) {
  const [full, setFull] = useState(false);
  const [search, setSearch] = useState("");
  const [level, setLevel] = useState("");
  const [newest, setNewest] = useState(true);
  const logs = useMemo(() => chronological(task.logs), [task.logs]);
  const milestones = useMemo(
    () => logs.map((log) => ({ ...log, ...parseTaskLog(log) })).filter((l) => l.key),
    [logs],
  );
  const visible = useMemo(() => {
    const matches = logs.filter(
      (l) => (!level || l.level === level) && logLine(l).toLowerCase().includes(search.trim().toLowerCase()),
    );
    return newest ? matches.reverse() : matches;
  }, [logs, level, search, newest]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(visible.map(logLine).join("\n"));
      toast.success("已复制 " + visible.length + " 条日志");
    } catch {
      toast.error("复制失败，请检查剪贴板权限");
    }
  }
  return (
    <section className="border-t pt-4">
      <div className="flex gap-5 border-b">
        {["关键节点", "完整实时日志 (" + logs.length + ")"].map((label, i) => (
          <button
            key={i}
            onClick={() => setFull(i === 1)}
            aria-pressed={full === (i === 1)}
            className={
              "border-b-2 pb-2 font-medium " +
              (full === (i === 1) ? "border-foreground" : "border-transparent text-muted-foreground")
            }
          >
            {label}
          </button>
        ))}
      </div>
      {logs.length >= 300 && (
        <p className="mt-2 text-xs text-muted-foreground">接口仅返回最近 300 条日志。</p>
      )}
      {full ? (
        <div className="space-y-3 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="搜索日志"
              type="search"
              placeholder="搜索日志或环境 ID"
              className="h-8 min-w-36 flex-1"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              className="h-8 rounded-md border bg-background px-2 text-xs"
              aria-label="日志级别"
              value={level}
              onChange={(e) => setLevel(e.target.value)}
            >
              <option value="">全部级别</option>
              {["INFO", "WARN", "ERROR", "DEBUG"].map((l) => (
                <option key={l}>{l}</option>
              ))}
            </select>
            <Button size="sm" variant="outline" onClick={() => setNewest(!newest)}>
              <ArrowDownUp />
              {newest ? "最新在前" : "最早在前"}
            </Button>
            <Button size="sm" disabled={!visible.length} variant="outline" onClick={copy}>
              <Copy />
              复制日志 ({visible.length})
            </Button>
          </div>
          <ol className="divide-y rounded-lg border bg-muted/20 px-3 text-xs">
            {visible.map((l, i) => (
              <li key={l.id ?? i} className="py-2.5">
                <div className="mb-1 flex flex-wrap items-center gap-2 font-mono">
                  <time className="text-muted-foreground" title={l.createdAt}>
                    {clock(l.createdAt)}
                  </time>
                  <span className={"rounded px-1.5 py-0.5 " + levelColor(l.level)}>{l.level}</span>
                  {l.extra?.profileId && (
                    <span className="break-all rounded border px-1">环境 {l.extra.profileId}</span>
                  )}
                  {l.extra?.retained && <span>复用热母号环境</span>}
                </div>
                <p className="whitespace-pre-wrap break-all font-mono leading-5">
                  {cleanMessage(l.message) || "（空消息）"}
                </p>
              </li>
            ))}
            {!visible.length && (
              <li className="py-4 text-center text-muted-foreground">
                {logs.length ? "没有匹配的日志" : "暂无执行日志"}
              </li>
            )}
          </ol>
        </div>
      ) : (
        <ol className="mt-3 border-l pl-4 text-xs">
          {milestones.map((l, i) => (
            <li key={l.id ?? i} className="relative flex items-baseline gap-3 py-2">
              <span
                className={
                  "absolute -left-[1.27rem] top-3 size-1.5 rounded-full " +
                  (l.level === "ERROR"
                    ? "bg-destructive"
                    : l.level === "WARN"
                      ? "bg-amber-500"
                      : "bg-teal-600")
                }
              />
              <time className="tabular-nums text-muted-foreground">{clock(l.createdAt)}</time>
              <span className="break-all">{l.label}</span>
              <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
                +
                {(
                  Math.max(
                    0,
                    Date.parse(l.createdAt) - Date.parse(milestones[i - 1]?.createdAt ?? task.createdAt),
                  ) / 1000
                ).toFixed(1)}
                s
              </span>
            </li>
          ))}
          {!milestones.length && (
            <li className="py-2 text-muted-foreground">
              {logs.length ? "暂无可识别的关键节点，请查看完整实时日志。" : "等待执行日志…"}
            </li>
          )}
        </ol>
      )}
    </section>
  );
}
const time = (s?: string) => (s ? new Date(s).toLocaleString("zh-CN", { hour12: false }) : "暂无记录");
export function RuntimePanel({ onFocus }: { onFocus: (id: string) => void }) {
  const [data, set] = useState<Runtime>();
  const [open, toggle] = useState(false);
  const [error, fail] = useState(false);
  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      if (document.hidden) return;
      try {
        const r = await apiRequest<Runtime>("tasks/runtime");
        if (!stopped) {
          set(r);
          fail(false);
        }
      } catch {
        if (!stopped) fail(true);
      }
    };
    void poll();
    const timer = setInterval(poll, open ? 8000 : 30000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [open]);
  const warning = error
    ? "状态读取失败"
    : data && !data.redis
      ? "Redis 无响应"
      : data && !data.workers.length
        ? "Worker 离线"
        : data?.paused
          ? "代理异常，暂停派发"
          : data?.proxy && !data.proxy.ok
            ? "代理检测失败"
            : "";
  const p = data?.proxy;
  return (
    <div className="border-y text-sm">
      <button
        className="w-full flex items-center gap-3 py-3 text-left flex-wrap"
        onClick={() => toggle(!open)}
        aria-expanded={open}
      >
        <Activity className="size-4" />
        <span className="font-medium">运行状态</span>
        <span className={warning ? "text-amber-800 dark:text-amber-300" : "text-muted-foreground"}>
          {warning || (!data ? "正在读取…" : data.workers.length + " 个 Worker 在线")}
        </span>
        {data && (
          <span className="hidden sm:inline text-muted-foreground">
            执行中 {data.active}　排队 {data.waiting}　延迟 {data.delayed}
          </span>
        )}
        <ChevronDown className={"ml-auto size-4 " + (open ? "rotate-180" : "")} />
      </button>
      {open && data && (
        <div className="border-t py-4 space-y-4">
          <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["数据库与队列", "PostgreSQL 已连接 · Redis " + (data.redis ? "已连接" : "离线")],
              ["队列任务", data.active + " 执行中 · " + data.waiting + " 排队 · " + data.delayed + " 延迟"],
              [
                "浏览器占用",
                data.workers.length
                  ? data.workers
                      .map((w) => "可用窗口 " + w.free + " / " + w.poolSize + "　并发上限 " + w.capacity)
                      .join(" · ")
                  : "无在线 Worker",
              ],
              [
                "代理连接",
                p
                  ? p.address + " · " + (p.ok ? p.ms + " ms" : "连续失败 " + p.streak + " 次")
                  : "未配置全局代理或等待检测",
              ],
            ].map(([k, v]) => (
              <div key={k}>
                <dt className="mb-1 text-xs text-muted-foreground">{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          {data.workers.map(
            (w) =>
              w.inventory && (
                <p key={w.workerId} className="text-xs text-muted-foreground">
                  AdsPower 环境已用 {w.inventory.total} / {w.inventory.limit} · 可新建 {w.inventory.available}{" "}
                  个 · {time(new Date(w.inventory.checkedAt).toISOString())} 检测
                </p>
              ),
          )}
          {!!data.workers[0]?.slots?.length && (
            <div className="flex flex-wrap gap-3 text-xs">
              {data.workers[0].slots.map((s) => (
                <span key={s.slot}>
                  窗口 {s.slot} ·{" "}
                  {s.ttl === -2
                    ? "未锁定"
                    : s.ttl === -1
                      ? "锁无到期时间"
                      : "占用，锁剩余 " + Math.ceil(s.ttl / 1000) + " 秒"}
                </span>
              ))}
            </div>
          )}
          {!!data.probes?.length && (
            <details className="text-xs">
              <summary className="cursor-pointer">最近 {data.probes.length} 次代理检测</summary>
              <ol className="mt-2 grid gap-2 sm:grid-cols-3">
                {data.probes.map((v) => (
                  <li key={v.checkedAt} className={v.ok ? "" : "text-destructive"}>
                    {time(v.checkedAt)}　{v.ok ? "正常" : "失败"} · {v.ms} ms
                  </li>
                ))}
              </ol>
            </details>
          )}
          {p && (
            <p className="text-xs text-muted-foreground">
              最近检测 {time(p.checkedAt)}　上次异常 {time(p.lastFailedAt)}　近 24 小时 {p.failures}{" "}
              个任务出现 SOCKS 错误
            </p>
          )}
          {data.paused && <p>新任务将在代理检测恢复后继续。已运行的操作不会被中断。</p>}
          {data.running.map((t) => (
            <div className="flex flex-wrap gap-3 border-t pt-2 text-xs" key={t.id}>
              <button className="hover:underline" onClick={() => onFocus(t.id)}>
                {taskNames[t.type] || t.type} {stages[t.stage || ""]} →
              </button>
              <span className="break-all">{t.workerId}</span>
              <span className="ml-auto">
                {Math.max(0, Math.floor((Date.now() - Date.parse(t.startedAt)) / 1000))} 秒
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
