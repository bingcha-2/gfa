"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { QuickImport } from "../quick-import";
import { AccountArt } from "./account-art";
import { matchesSubscription, planLabel, planDate } from "@/lib/console/family-status";

import { useState, useEffect, useCallback } from "react";
import { useConsole } from "@/components/console/shell/console-provider";
import { apiRequest, getErrorMessage } from "@/lib/console/client-api";
import { formatDateTime } from "@/lib/format";
import { MotherChildDrawer, MotherFamilyCell } from "@/components/console/google-family/mother-child-drawer";
import { canCreateAccount, canReplaceMember } from "@/lib/console/permissions";
import type { AccountSummary } from "@/lib/console/types";
import { toast } from "sonner";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription,
} from "@/components/ui/sheet";
import {
  Pagination, PaginationContent, PaginationItem, PaginationLink,
  PaginationNext, PaginationPrevious, PaginationEllipsis,
} from "@/components/ui/pagination";
import {
  RefreshCw, Plus, Upload, Pencil, Trash2, Loader2, Search,
  ShieldCheck, RotateCcw, KeyRound, Activity,
} from "lucide-react";

const PAGE_SIZE = 20;

function statusBadgeVariant(s: string): "default" | "secondary" | "destructive" | "outline" {
  if (s === "HEALTHY") return "default";
  if (s === "LOGIN_REQUIRED" || s === "VERIFICATION_REQUIRED" || s === "MANUAL_REVIEW" || s === "RISKY") return "outline";
  if (s === "DISABLED" || s === "MANUAL_ONLY") return "destructive";
  return "secondary";
}

export type MotherAction = "create" | "bulk" | AccountSummary;

export function MotherAccounts({ action, onClose }: { action?: MotherAction; onClose?: () => void }) {
  const pathname = usePathname();
  const { user, refreshStats } = useConsole();
  const [schedule, setSchedule] = useState<{syncTimes?: string[]; id: string; enabled: boolean; syncEnabled: boolean; runWindowStart: string; runWindowEnd: string; staleSyncThresholdMinutes: number}>();
  useEffect(() => {
    if (!action && ["SUPER_ADMIN", "ADMIN", "OPERATIONS"].includes(user.role)) {
      apiRequest<NonNullable<typeof schedule>>("scheduler/config").then(setSchedule).catch(() => toast.error("未能读取自动同步设置"));
    }
  }, [user.role, action]);
  const canManage = canCreateAccount(user.role);
  const canOperate = canReplaceMember(user.role);
  const [linkage, setLinkage] = useState<{id:string; selected?:string}>();
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const [panel, setPanel] = useState<"create" | "bulk" | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  function resetFilters() {
    setSearchTerm("");
    setFilterStatus("USABLE");
    setFilterSub("ALL");
    setCurrentPage(1);
  }

  // Filters
  const [searchTerm, setSearchTerm] = useState("");
  const [filterStatus, setFilterStatus] = useState("USABLE");
  const [filterSub, setFilterSub] = useState("ALL");
  const [currentPage, setCurrentPage] = useState(1);

  const linked = accounts.find(a => a.id === linkage?.id);
  useEffect(() => {
    if (action) return;
    const q = new URLSearchParams(window.location.search).get("q");
    if (q !== null) {
      setSearchTerm(q);
      setFilterStatus("ALL");
    }
  }, [action]);

  // Edit sheet
  const [editAccount, setEditAccount] = useState<AccountSummary | null>(null);
  const [editForm, setEditForm] = useState({
    name: "", adspowerProfileId: "", loginPassword: "", totpSecret: "", notes: "",
    subscriptionExpiresAt: "", subscriptionPlan: "",
  });
  const [isEditSubmitting, setIsEditSubmitting] = useState(false);

  // Create form
  const [createForm, setCreateForm] = useState({
    name: "", loginEmail: "", adspowerProfileId: "", loginPassword: "", totpSecret: "", notes: "",
  });
  const [isCreateSubmitting, setIsCreateSubmitting] = useState(false);

  // Bulk import
  const [syncNew,setSyncNew]=useState(true);
  const [bulkText, setBulkText] = useState("");
  const [bulkExpiry, setBulkExpiry] = useState(() => {
    const d = new Date(); d.setMonth(d.getMonth() + 1); return d.toISOString().split("T")[0];
  });
  const [isBulkSubmitting, setIsBulkSubmitting] = useState(false);
  const [bulkResult, setBulkResult] = useState<any>(null);

  const loadAccounts = useCallback(async () => {
    setIsLoading(true);
    try {
      const data = await apiRequest<AccountSummary[]>("accounts", { search: { includeArchived: "true" } });
      setAccounts(data);
      setLoadFailed(false);
    } catch (err) { setLoadFailed(true); toast.error(getErrorMessage(err)); }
    finally { setIsLoading(false); }
  }, []);

  useEffect(() => {
    if (!action) void loadAccounts();
    else if (typeof action === "string") setPanel(action);
    else startEdit(action);
  }, [loadAccounts, action]);

  useEffect(() => {
    if (action || isLoading || (!linked && !accounts.some(a => a.recentActiveTasks?.some(t => t.status !== "MANUAL_REVIEW")))) return;
    const timer = setInterval(() => { if (!document.hidden) void loadAccounts(); }, 10000);
    return () => clearInterval(timer);
  }, [action, accounts, linked, isLoading, loadAccounts]);

  // Filtered + paginated
  const activeAccounts = accounts.filter((a) => !a.archivedAt);
  const archivedAccountsCount = accounts.length - activeAccounts.length;
  const filtered = accounts.filter((a) => {
    const q = searchTerm.toLowerCase();
    const matchSearch = !q || a.name.toLowerCase().includes(q) || a.loginEmail.toLowerCase().includes(q) || (a.adspowerProfileId ?? "").toLowerCase().includes(q);
    if (filterStatus === "ARCHIVED") {
      return matchSearch && Boolean(a.archivedAt) && matchesSubscription(a, filterSub);
    }
    if (a.archivedAt && !(filterStatus === "ALL" && q.trim())) return false;
    let matchStatus = filterStatus === "ALL" || a.status === filterStatus;
    if (filterStatus === "USABLE") {
      matchStatus =
        a.status !== "DISABLED" &&
        a.health?.google === "OK" &&
        (a.health?.antigravity === "OK" || a.health?.antigravity === "VERIFY");
    }
    if (filterStatus === "PASSWORD_ERROR") matchStatus = (a as any).syncError === "PASSWORD_ERROR" || a.status === "MANUAL_ONLY";
    if (filterStatus === "CAPTCHA") matchStatus = (a as any).syncError === "CAPTCHA_REQUIRED" || a.status === "VERIFICATION_REQUIRED";
    const matchSub = matchesSubscription(a, filterSub);
    return matchSearch && matchStatus && matchSub;
  });
  const totalPages = Math.ceil(filtered.length / PAGE_SIZE);
  const page = Math.min(currentPage, totalPages || 1);
  const paginated = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const hasFilters = !!searchTerm || filterStatus !== "USABLE" || filterSub !== "ALL";
  const actions = canManage && (
    <div className="flex flex-wrap items-center justify-center gap-2.5">
      <Button size="lg" onClick={() => setPanel("create")}><Plus />新增母号</Button>
      <Button size="lg" variant="outline" onClick={() => { setBulkResult(null); setPanel("bulk"); }}><Upload />批量导入</Button>
    </div>
  );

  function startEdit(account: AccountSummary) {
    setEditAccount(account);
    let expiresDate = "";
    if (account.subscriptionExpiresAt) {
      try { expiresDate = new Date(account.subscriptionExpiresAt).toISOString().split("T")[0]; } catch {}
    }
    setEditForm({
      name: account.name, adspowerProfileId: account.adspowerProfileId,
      loginPassword: account.loginPassword ?? "", totpSecret: account.totpSecret ?? "",
      notes: (account as any).notes ?? "",
      subscriptionExpiresAt: expiresDate, subscriptionPlan: (account as any).subscriptionPlan ?? "",
    });
  }

  async function handleEditSave() {
    if (!editAccount) return;
    setIsEditSubmitting(true);
    try {
      await apiRequest(`accounts/${editAccount.id}`, {
        method: "PATCH", body: {
          name: editForm.name, adspowerProfileId: editForm.adspowerProfileId,
          loginPassword: editForm.loginPassword || undefined, totpSecret: editForm.totpSecret || undefined,
          notes: editForm.notes || undefined, subscriptionExpiresAt: editForm.subscriptionExpiresAt || "",
          subscriptionPlan: editForm.subscriptionPlan || "",
        },
      });
      toast.success("母号已更新"); setEditAccount(null); onClose?.(); if (!action) await loadAccounts();
    } catch (err) { toast.error(getErrorMessage(err)); }
    finally { setIsEditSubmitting(false); }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setIsCreateSubmitting(true);
    try {
      await apiRequest("accounts", { method: "POST", body: createForm });
      toast.success("母号创建成功");
      setPanel(null); onClose?.(); resetFilters();
      setCreateForm({ name: "", loginEmail: "", adspowerProfileId: "", loginPassword: "", totpSecret: "", notes: "" });
      await loadAccounts(); await refreshStats();
    } catch (err) { toast.error(getErrorMessage(err)); }
    finally { setIsCreateSubmitting(false); }
  }

  async function handleBulkImport() {
    setIsBulkSubmitting(true); setBulkResult(null);
    try {
      const lines = bulkText.split("\n").map((l) => l.trim()).filter(Boolean);
      const result = await apiRequest<any>("accounts/bulk-import", {
        method: "POST", body: { lines, setupFamily: syncNew, subscriptionExpiresAt: bulkExpiry || undefined },
      });
      setBulkResult(result);
      if (result.created > 0) { toast.success(`成功导入 ${result.created} 个母号`); setBulkText(""); resetFilters(); await loadAccounts(); await refreshStats(); }
    } catch (err) { toast.error(getErrorMessage(err)); }
    finally { setIsBulkSubmitting(false); }
  }

  async function handleDelete(id: string) {
    try {
      await apiRequest(`accounts/${id}`, { method: "DELETE" });
      toast.success("母号已删除"); await loadAccounts(); await refreshStats();
    } catch (err) { toast.error(getErrorMessage(err)); }
  }

  async function handleConfirmLogin(id: string) {
    try {
      await apiRequest(`accounts/${id}/confirm-login`, { method: "POST" });
      toast.success("已确认登录"); await loadAccounts();
    } catch (err) { toast.error(getErrorMessage(err)); }
  }

  async function handleSync(id: string) {
    try {
      await apiRequest(`accounts/${id}/sync`, { method: "POST" });
      toast.success("已提交检查，请在任务页查看进度"); await loadAccounts();
    } catch (err) { toast.error(getErrorMessage(err)); }
  }

  const [checkingId, setCheckingId] = useState<string | null>(null);

  async function handleOAuth(id: string) {
    try {
      const res = await apiRequest<{ taskId?: string }>(`accounts/${id}/oauth`, { method: "POST" });
      toast.success(res.taskId ? `已提交母号 OAuth 授权（任务 ${res.taskId.slice(0, 8)}）` : "已提交母号 OAuth 授权");
      await loadAccounts();
    } catch (err) { toast.error(getErrorMessage(err)); }
  }

  async function handleCheckHealth(id: string) {
    setCheckingId(id);
    try {
      const res = await apiRequest<{ health: { google: string; antigravity: string; reason?: string } }>(
        `accounts/${id}/check-health`,
        { method: "POST", body: { confirmGeneration: true } },
      );
      toast.success(`检测完成：Google ${res.health.google} · Antigravity ${res.health.antigravity}${res.health.reason ? `（${res.health.reason}）` : ""}`);
      await loadAccounts();
    } catch (err) { toast.error(getErrorMessage(err)); }
    finally { setCheckingId(null); }
  }

  function renderPagination() {
    if (totalPages <= 1) return null;
    const pages: (number | "e")[] = [];
    for (let i = 1; i <= totalPages; i++) {
      if (i === 1 || i === totalPages || (i >= page - 2 && i <= page + 2)) pages.push(i);
      else if (pages[pages.length - 1] !== "e") pages.push("e");
    }
    return (
      <Pagination className="mt-4">
        <PaginationContent>
          <PaginationItem><PaginationPrevious onClick={() => setCurrentPage(Math.max(1, page - 1))} className={page <= 1 ? "pointer-events-none opacity-50" : "cursor-pointer"} /></PaginationItem>
          {pages.map((p, idx) => p === "e" ? <PaginationItem key={`e-${idx}`}><PaginationEllipsis /></PaginationItem> : (
            <PaginationItem key={p}><PaginationLink isActive={p === currentPage} onClick={() => setCurrentPage(p)} className="cursor-pointer">{p}</PaginationLink></PaginationItem>
          ))}
          <PaginationItem><PaginationNext onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))} className={page >= totalPages ? "pointer-events-none opacity-50" : "cursor-pointer"} /></PaginationItem>
        </PaginationContent>
      </Pagination>
    );
  }

  return (
    <>
      {!action && <section className="account-pool flex min-w-0 flex-1 flex-col">
        {isLoading && !accounts.length ? (
          <div className="flex flex-col gap-3" aria-label="正在加载母号">{Array.from({length: 4}, (_, i) => <Skeleton key={i} className="h-14" />)}</div>
        ) : !accounts.length ? (
          <div className="flex flex-1 flex-col items-center justify-center px-3 pt-10 pb-[12vh] text-center">
            <AccountArt />
            <h1 className="mt-4 text-2xl font-semibold tracking-tight">
              {loadFailed ? "母号池加载失败" : canManage ? "添加第一个母号" : "暂无母号"}
            </h1>
            <p className="mt-2 mb-6 max-w-md text-sm leading-6 text-muted-foreground">
              {loadFailed ? "暂时无法读取账号，请重试。" : canManage ? "母号用于管理 Google 家庭组，每个母号最多可邀请 5 个子号。" : "管理员添加母号后，你可以在这里查看账号状态。"}
            </p>
            {loadFailed ? <Button onClick={loadAccounts}><RefreshCw />重新加载</Button> : actions}
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight">母号管理</h1>
                <p className="mt-1 text-sm text-muted-foreground">共 {activeAccounts.length} 个母号 · {activeAccounts.filter(a => a.status === "HEALTHY").length} 个状态正常{archivedAccountsCount > 0 ? ` · ${archivedAccountsCount} 个已归档` : ""}</p>
                {schedule && <p className="mt-1 text-sm text-muted-foreground">
                  {schedule.enabled && schedule.syncEnabled
                    ? schedule.syncTimes
                      ? `有效订阅母号自动同步已开启 · 北京时间 ${schedule.syncTimes.join("、")}`
                      : `母号自动同步已开启 · ${schedule.runWindowStart === schedule.runWindowEnd ? "全天" : "北京时间 " + schedule.runWindowStart + "–" + schedule.runWindowEnd} · 每 ${schedule.staleSyncThresholdMinutes} 分钟`
                    : "自动同步已关闭，可按账号检查登录、订阅和家庭成员"}
                  <Link className="ml-2 underline underline-offset-4" href={pathname.replace(/accounts$/, "scheduler")}>调度设置</Link>
                </p>}
              </div>
              {actions}
            </div>
            <div className="overflow-hidden rounded-xl border bg-background">
              <div className="flex flex-wrap items-center gap-2 border-b p-3">
                <div className="relative min-w-0 basis-full sm:max-w-sm sm:flex-1">
                  <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
                  <Input aria-label="搜索母号" placeholder="搜索名称、邮箱或环境 ID" value={searchTerm} onChange={(e) => { setSearchTerm(e.target.value); setCurrentPage(1); }} className="pl-8" />
                </div>
            <Select value={filterStatus} onValueChange={(v) => { setFilterStatus(v); setCurrentPage(1); }} items={[
              { label: "AG 可用", value: "USABLE" },
              { label: "全部状态", value: "ALL" },
              { label: "正常", value: "HEALTHY" },
              { label: "有风险", value: "RISKY" },
              { label: "需登录", value: "LOGIN_REQUIRED" },
              { label: "需验证", value: "VERIFICATION_REQUIRED" },
              { label: "仅手动", value: "MANUAL_ONLY" },
              { label: "禁用", value: "DISABLED" },
              { label: "密码错误", value: "PASSWORD_ERROR" },
              { label: "人机验证", value: "CAPTCHA" },
              { label: "已归档", value: "ARCHIVED" },
            ]}>
              <SelectTrigger className="w-28"><SelectValue placeholder="状态" /></SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="USABLE">AG 可用</SelectItem>
                  <SelectItem value="ALL">全部状态</SelectItem>
                  <SelectItem value="HEALTHY">正常</SelectItem>
                  <SelectItem value="RISKY">有风险</SelectItem>
                  <SelectItem value="LOGIN_REQUIRED">需登录</SelectItem>
                  <SelectItem value="VERIFICATION_REQUIRED">需验证</SelectItem>
                  <SelectItem value="MANUAL_ONLY">仅手动</SelectItem>
                  <SelectItem value="DISABLED">禁用</SelectItem>
                  <SelectItem value="PASSWORD_ERROR">密码错误</SelectItem>
                  <SelectItem value="CAPTCHA">人机验证</SelectItem>
                  <SelectItem value="ARCHIVED">已归档</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
            <Select value={filterSub} onValueChange={(v) => { setFilterSub(v); setCurrentPage(1); }} items={[
              { label: "全部订阅", value: "ALL" },
              { label: "Ultra", value: "ULTRA" },
              { label: "Pro", value: "PRO" },
              { label: "免费版", value: "FREE" },
              { label: "活跃", value: "ACTIVE" },
              { label: "无有效订阅", value: "SUSPENDED" },
              { label: "过期", value: "EXPIRED" },
              { label: "待确认", value: "UNKNOWN" },
            ]}>
              <SelectTrigger className="w-28"><SelectValue placeholder="订阅" /></SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="ALL">全部订阅</SelectItem>
                  <SelectItem value="ULTRA">Ultra</SelectItem>
                  <SelectItem value="PRO">Pro</SelectItem>
                  <SelectItem value="FREE">免费版</SelectItem>
                  <SelectItem value="ACTIVE">正常</SelectItem>
                  <SelectItem value="RISKY">有风险</SelectItem>
                  <SelectItem value="SUSPENDED">无有效订阅</SelectItem>
                  <SelectItem value="EXPIRED">过期</SelectItem>
                  <SelectItem value="UNKNOWN">待确认</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
                <Button aria-label="刷新母号" title="刷新母号" variant="outline" size="icon" onClick={loadAccounts} disabled={isLoading}>
                  <RefreshCw className={isLoading ? "animate-spin" : ""} />
                </Button>
                {hasFilters && <Button variant="ghost" size="sm" onClick={resetFilters}>清除筛选</Button>}
              </div>
              {!paginated.length ? (
                <div className="flex flex-col items-center gap-3 py-16 text-muted-foreground">
                  <Search className="size-6" />没有匹配的母号
                  <Button variant="outline" onClick={resetFilters}>查看全部母号</Button>
                </div>
              ) : (
                    <Table>
                      <TableHeader className="bg-muted/50">
                        <TableRow>
                          <TableHead className="pl-5">母号</TableHead>
                          <TableHead className="w-28">状态</TableHead>
                          <TableHead>家庭组</TableHead>
                          <TableHead>订阅信息</TableHead>
                          {canManage && <TableHead className="text-right">操作</TableHead>}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {paginated.map((a) => (
                          <TableRow key={a.id}>
                            <TableCell className="py-4 pl-5">
                              <div className="flex items-center gap-3">
                                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-accent font-semibold text-accent-foreground">{(a.name || a.loginEmail).slice(0,1).toUpperCase()}</span>
                                <div>
                                  <div className="font-medium">{a.name}</div>
                                  <div className="text-xs text-muted-foreground">{a.loginEmail}</div>
                                  {a.notes && <div className="max-w-56 truncate text-xs text-muted-foreground" title={a.notes}>{a.notes}</div>}
                                </div>
                              </div>
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-col gap-1">
                                {a.archivedAt && <Badge variant="secondary">已归档</Badge>}
                                <Badge variant={statusBadgeVariant(a.status)} className="text-xs w-fit">{({ HEALTHY: "正常", RISKY: "有风险", LOGIN_REQUIRED: "需登录", VERIFICATION_REQUIRED: "需验证", MANUAL_ONLY: "仅手动", DISABLED: "已禁用" } as Record<string, string>)[a.status] ?? "待核对"}</Badge>
                                <Badge variant={a.hasTotpSecret ? "default" : "outline"} className="text-xs w-fit">{a.hasTotpSecret ? "已配置 2FA" : "未配置 2FA"}</Badge>
                                {a.hasToken && (
                                  <Badge
                                    variant={a.health?.antigravity === "OK" ? "default" : a.health?.blocked ? "destructive" : "secondary"}
                                    className="text-xs w-fit"
                                    title={a.health?.reason || undefined}
                                  >
                                    {a.health ? `AG: ${a.health.antigravity}` : "已有 RT"}
                                  </Badge>
                                )}
                              </div>
                            </TableCell>
                            <TableCell>
                              <MotherFamilyCell account={a} canOperate={canOperate} open={selected => setLinkage({id:a.id,selected})} />
                              <div className="text-xs text-muted-foreground">
                                登录 {formatDateTime(a.lastLoginAt)}
                              </div>
                            </TableCell>
                            <TableCell>
                              <div className="font-medium">{planLabel(a)}</div>
                              {planDate(a) && <div className="text-xs text-muted-foreground">到期 {planDate(a)}</div>}
                            </TableCell>
                            {canManage && (
                              <TableCell className="text-right">
                                <div className="flex items-center justify-end gap-1 flex-wrap">
                                  <Button variant="ghost" size="sm" aria-label="编辑母号" title="编辑母号" onClick={() => startEdit(a)}><Pencil className="h-3.5 w-3.5" /></Button>
                                  <AlertDialog>
                                    <AlertDialogTrigger render={<Button aria-label="删除母号" title="删除母号" variant="ghost" size="sm" className="text-destructive" />}><Trash2 className="h-3.5 w-3.5" /></AlertDialogTrigger>
                                    <AlertDialogContent>
                                      <AlertDialogHeader><AlertDialogTitle>确认删除？</AlertDialogTitle><AlertDialogDescription>删除母号 {a.name}({a.loginEmail})？不可恢复。</AlertDialogDescription></AlertDialogHeader>
                                      <AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => void handleDelete(a.id)}>确认</AlertDialogAction></AlertDialogFooter>
                                    </AlertDialogContent>
                                  </AlertDialog>
                                  <AlertDialog>
                                    <AlertDialogTrigger render={<Button aria-label="检查并同步" title="检查并同步" variant="ghost" size="sm" className="text-teal-700 dark:text-teal-300" />}><RotateCcw className="h-3.5 w-3.5" />检查并同步</AlertDialogTrigger>
                                    <AlertDialogContent>
                                      <AlertDialogHeader><AlertDialogTitle>检查并同步？</AlertDialogTitle><AlertDialogDescription>检查 {a.loginEmail} 的登录和订阅，缺少家庭组时自动创建，开启 Google One 家庭共享并同步名单。保留已有成员。</AlertDialogDescription></AlertDialogHeader>
                                      <AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => void handleSync(a.id)}>确认同步</AlertDialogAction></AlertDialogFooter>
                                    </AlertDialogContent>
                                  </AlertDialog>
                                  <AlertDialog>
                                    <AlertDialogTrigger render={<Button aria-label="获取 RT" title="获取 Antigravity OAuth RT" variant="ghost" size="sm" />}><KeyRound className="h-3.5 w-3.5" />{a.hasToken ? "重获 RT" : "获取 RT"}</AlertDialogTrigger>
                                    <AlertDialogContent>
                                      <AlertDialogHeader><AlertDialogTitle>获取母号 Antigravity RT？</AlertDialogTitle><AlertDialogDescription>为 {a.loginEmail} 启动 OAuth 授权以保存 Refresh Token，完成后即可执行 Antigravity 健康实测。</AlertDialogDescription></AlertDialogHeader>
                                      <AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => void handleOAuth(a.id)}>确认授权</AlertDialogAction></AlertDialogFooter>
                                    </AlertDialogContent>
                                  </AlertDialog>
                                  {a.hasToken && (
                                    <AlertDialog>
                                      <AlertDialogTrigger render={<Button aria-label="检测 Antigravity" title="实测母号 Google 与 Antigravity" variant="ghost" size="sm" disabled={checkingId === a.id} />}>{checkingId === a.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Activity className="h-3.5 w-3.5" />}检测 AG</AlertDialogTrigger>
                                      <AlertDialogContent>
                                        <AlertDialogHeader><AlertDialogTitle>检测母号 Antigravity？</AlertDialogTitle><AlertDialogDescription>通过代理向独立 Language Server 提交一条测试消息，核实 {a.loginEmail} 的 Google 和 Antigravity 服务状态。</AlertDialogDescription></AlertDialogHeader>
                                        <AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => void handleCheckHealth(a.id)}>确认检测</AlertDialogAction></AlertDialogFooter>
                                      </AlertDialogContent>
                                    </AlertDialog>
                                  )}
                                  {(a.status === "MANUAL_REVIEW" || a.status === "VERIFICATION_REQUIRED" || a.status === "LOGIN_REQUIRED") && (
                                    <AlertDialog>
                                      <AlertDialogTrigger render={<Button aria-label="确认已登录" title="确认已登录" variant="ghost" size="sm" className="text-amber-500" />}><ShieldCheck className="h-3.5 w-3.5" /></AlertDialogTrigger>
                                      <AlertDialogContent>
                                        <AlertDialogHeader><AlertDialogTitle>确认已登录？</AlertDialogTitle><AlertDialogDescription>确认已在 AdsPower 中手动登录该账号。</AlertDialogDescription></AlertDialogHeader>
                                        <AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onClick={() => void handleConfirmLogin(a.id)}>确认</AlertDialogAction></AlertDialogFooter>
                                      </AlertDialogContent>
                                    </AlertDialog>
                                  )}
                                </div>
                              </TableCell>
                            )}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
              )}
            </div>
            {renderPagination()}
          </div>
        )}
      </section>}
      {linked && <MotherChildDrawer key={linked.id} account={linked} selected={linkage?.selected}
        canOperate={canOperate} close={() => setLinkage(undefined)} />}
      {canManage && <Sheet open={panel !== null} onOpenChange={open => { if (!open) { setPanel(null); onClose?.(); } }}>
        <SheetContent className="account-pool overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
          <SheetHeader className="border-b p-6">
            <SheetTitle>{panel === "bulk" ? "批量导入母号" : "新增母号"}</SheetTitle>
            <SheetDescription>{panel === "bulk" ? "每行填写一个账号，辅助邮箱和 2FA 密钥可选。" : "粘贴账号后自动使用邮箱前缀作为名称，浏览器环境自动分配。"}</SheetDescription>
          </SheetHeader>
          {panel === "create" && (
            <div className="grid gap-5 px-6 pb-6">
              <QuickImport role="母号" done={() => { setPanel(null); onClose?.(); resetFilters(); void loadAccounts(); void refreshStats(); }} />
              <details className="border-t pt-4">
                <summary className="cursor-pointer text-sm font-medium">手动填写或添加备注</summary>
                <form className="mt-5 flex flex-col gap-5" onSubmit={handleCreate}>
                  <div className="grid gap-4">
                    <div><Label>母号名称</Label><Input required value={createForm.name} onChange={(e) => setCreateForm((f) => ({ ...f, name: e.target.value }))} className="mt-1" /></div>
                    <div><Label>登录邮箱</Label><Input type="email" required value={createForm.loginEmail} onChange={(e) => setCreateForm((f) => ({ ...f, loginEmail: e.target.value.trim() }))} className="mt-1" /></div>
                    <div><Label>AdsPower 环境 ID（选填）</Label><Input placeholder="留空自动分配" value={createForm.adspowerProfileId} onChange={(e) => setCreateForm((f) => ({ ...f, adspowerProfileId: e.target.value.trim() }))} className="mt-1" /></div>
                    <div><Label>登录密码</Label><Input type="password" required value={createForm.loginPassword} onChange={(e) => setCreateForm((f) => ({ ...f, loginPassword: e.target.value }))} className="mt-1" /></div>
                    <div><Label>2FA 密钥（选填）</Label><Input type="password" placeholder="Base32 格式" value={createForm.totpSecret} onChange={(e) => setCreateForm((f) => ({ ...f, totpSecret: e.target.value.replace(/\s/g, "").toUpperCase() }))} className="mt-1" /></div>
                  </div>
                  <div><Label>备注</Label><Textarea value={createForm.notes} onChange={(e) => setCreateForm((f) => ({ ...f, notes: e.target.value }))} className="mt-1" /></div>
                  <Button type="submit" disabled={isCreateSubmitting}>{isCreateSubmitting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Plus className="h-4 w-4 mr-2" />}新增母号</Button>
                </form>
              </details>
            </div>
          )}
          {panel === "bulk" && (
              <div className="flex flex-col gap-5 px-6 pb-6">
                <div><Label>预设到期时间</Label><Input type="date" value={bulkExpiry} onChange={(e) => setBulkExpiry(e.target.value)} className="mt-1 w-48" /></div>
                <div><Label>账号数据</Label><Textarea rows={8} placeholder={"邮箱----密码----辅助邮箱----2FA密钥\n邮箱——密码——2FA密钥"} value={bulkText} onChange={(e) => setBulkText(e.target.value)} className="mt-2 min-h-48 font-mono text-sm" /></div>
                <label className="flex items-center gap-2"><input type="checkbox" checked={syncNew} onChange={e=>setSyncNew(e.target.checked)}/>导入后自动建组、开启 Google One 家庭共享并同步成员</label>
                <Button onClick={() => void handleBulkImport()} disabled={isBulkSubmitting || !bulkText.trim()}>
                  {isBulkSubmitting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Upload className="h-4 w-4 mr-2" />}
                  导入 ({bulkText.split("\n").filter((l) => l.trim()).length} 行)
                </Button>
                {bulkResult && (
                  <div className="rounded-lg border p-4 space-y-2 text-sm">
                    <div className="flex gap-4 flex-wrap">
                      <span>总计: <strong>{bulkResult.total}</strong></span>
                      <span className="text-emerald-500">成功: <strong>{bulkResult.created}</strong></span>
                      <span className="text-amber-500">跳过: <strong>{bulkResult.skipped}</strong></span>
                      <span className="text-destructive">错误: <strong>{bulkResult.errorCount}</strong></span>
                    </div>
                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="rounded-md bg-emerald-500/10 p-3">
                        <div className="mb-2 font-medium text-emerald-600">已成功进入号池</div>
                        <div className="max-h-40 space-y-1 overflow-y-auto text-xs text-muted-foreground">
                          {bulkResult.createdEmails?.length
                            ? bulkResult.createdEmails.map((email: string) => <div key={email} className="truncate">{email}</div>)
                            : <div>暂无</div>}
                        </div>
                      </div>
                      <div className="rounded-md bg-destructive/10 p-3">
                        <div className="mb-2 font-medium text-destructive">未成功进入号池</div>
                        <div className="max-h-40 space-y-1 overflow-y-auto text-xs text-muted-foreground">
                          {bulkResult.skippedEmails?.map((email: string) => (
                            <div key={`skipped-${email}`} className="truncate">{email} · 已存在/已跳过</div>
                          ))}
                          {bulkResult.errors?.map((error: string, index: number) => (
                            <div key={`error-${index}`} className="text-destructive">{error}</div>
                          ))}
                          {!bulkResult.skippedEmails?.length && !bulkResult.errors?.length && <div>暂无</div>}
                        </div>
                      </div>
                    </div>
                    {bulkResult.errors?.length > 0 && (
                      <div className="bg-destructive/10 rounded p-3 max-h-40 overflow-y-auto">
                        {bulkResult.errors.map((e: string, i: number) => <div key={i} className="text-destructive text-xs">{e}</div>)}
                      </div>
                    )}
                  </div>
                )}
              </div>
          )}
        </SheetContent>
      </Sheet>}

      {/* Edit Sheet */}
      <Sheet open={!!editAccount} onOpenChange={(open) => { if (!open) { setEditAccount(null); onClose?.(); } }}>
        <SheetContent className="sm:max-w-lg overflow-y-auto">
          {editAccount && (
            <>
              <SheetHeader>
                <SheetTitle>编辑母号</SheetTitle>
                <SheetDescription>{editAccount.loginEmail}</SheetDescription>
              </SheetHeader>
              <div className="space-y-4 px-5 pb-6">
                <div className="grid grid-cols-2 gap-3">
                  <div><Label>名称</Label><Input required value={editForm.name} onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))} className="mt-1" /></div>
                  <div><Label>AdsPower Profile ID</Label><Input required value={editForm.adspowerProfileId} onChange={(e) => setEditForm((f) => ({ ...f, adspowerProfileId: e.target.value }))} className="mt-1" /></div>
                  <div><Label>登录密码</Label><Input type="password" autoComplete="new-password" placeholder="留空不更新" value={editForm.loginPassword} onChange={(e) => setEditForm((f) => ({ ...f, loginPassword: e.target.value }))} className="mt-1" /></div>
                  <div><Label>TOTP 密钥</Label><Input type="password" autoComplete="new-password" placeholder="留空不更新" value={editForm.totpSecret} onChange={(e) => setEditForm((f) => ({ ...f, totpSecret: e.target.value.replace(/\s/g, "").toUpperCase() }))} className="mt-1" /></div>
                  <div><Label>订阅到期</Label><Input type="date" value={editForm.subscriptionExpiresAt} onChange={(e) => setEditForm((f) => ({ ...f, subscriptionExpiresAt: e.target.value }))} className="mt-1" /></div>
                  <div><Label>订阅计划</Label><Input placeholder="如 AI Ultra 30TB" value={editForm.subscriptionPlan} onChange={(e) => setEditForm((f) => ({ ...f, subscriptionPlan: e.target.value }))} className="mt-1" /></div>
                </div>
                <div><Label>备注</Label><Textarea rows={3} value={editForm.notes} onChange={(e) => setEditForm((f) => ({ ...f, notes: e.target.value }))} className="mt-1" /></div>
                <div className="flex gap-2">
                  <Button variant="outline" onClick={() => {setEditAccount(null); onClose?.();}}>取消</Button>
                  <Button onClick={() => void handleEditSave()} disabled={isEditSubmitting}>
                    {isEditSubmitting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}保存
                  </Button>
                </div>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
