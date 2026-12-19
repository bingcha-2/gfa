"use client";

import { canCopyChildRt, copyChildRt } from "@/lib/console/copy-child-rt";

import { CopyLabel } from "@/components/console/google-family/copy-label";

import { taskNames, taskStates } from "@/lib/console/task-labels";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";

import { matchesSubscription, planLabel, planDate, groupLabel } from "@/lib/console/family-status";

import { useState, useEffect, useCallback, useRef } from "react";
import { useConsole } from "@/components/console/shell/console-provider";
import { apiRequest, getErrorMessage } from "@/lib/console/client-api";
import type { AccountSummary, FamilyGroupSummary } from "@/lib/console/types";
import { MotherAccounts, type MotherAction } from "../accounts/mother-accounts";
import { RefreshCw, Plus, ChevronDown, ChevronRight, Loader2, Users, Search, AlertTriangle } from "lucide-react";
import { toast } from "sonner";

import { Checkbox } from "@/components/ui/checkbox";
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
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription,
} from "@/components/ui/sheet";

type ReplacementChild = {
  health?: {blocked:boolean};
  id: string; loginEmail: string; banned: boolean; isMother: boolean;
  memberships: unknown[]; joinState?: string | null;
};
type LatestTask = { type: string; status: string; createdAt: string };
type MemberInfo = { id: string; email: string; displayName?: string | null; role: string; status: string; isInGroup?: boolean; isManagedChild?: boolean; managedChildId?: string | null; joinedAt?: string | null; expiresAt?: string | null; googleMemberId?: string | null; latestTask?: LatestTask | null };
type GroupDetail = { members?: MemberInfo[]; invites?: { id: string; email: string; status: string; createdAt: string }[] };
type DuplicateMember = { email: string; count: number; groups: { groupId: string; groupName: string; memberStatus: string; joinedAt: string | null }[] };



function fmtDate(d?: string | null) { return d ? new Date(d).toLocaleDateString("zh-CN") : "—"; }
function fmtRelative(d?: string | null) {
  if (!d) return "";
  const diff = Math.floor((Date.now() - new Date(d).getTime()) / 86400000);
  if (diff <= 0) return "今天";
  if (diff === 1) return "1天前";
  return `${diff}天前`;
}
function parseEmails(text: string) { return text.split("\n").map((l) => l.trim()).filter(Boolean); }

const rowClass = "grid grid-cols-[minmax(0,1fr)_6.5rem_1rem] items-center gap-2 px-3 sm:grid-cols-[minmax(0,1.65fr)_minmax(8rem,1fr)_9rem_1rem] sm:gap-4 sm:px-5";

function loginLabel(g: FamilyGroupSummary) {
  if (g.status === "DISABLED") return "组已禁用";
  const syncErrorLabels: Record<string, string> = {
    PHONE_CHALLENGE: "触发手机验证",
    PASSWORD_ERROR: "密码错误或登录异常",
    ACCOUNT_LOCKED: "账号已锁定/封禁",
    INVITE_COOLDOWN: "邀请冷却中",
  };
  if (g.account?.syncError && syncErrorLabels[g.account.syncError]) {
    return syncErrorLabels[g.account.syncError];
  }
  if (g.account?.status === "HEALTHY") {
    if (g.lastSyncedAt && g.rosterState === "unknown") return "同步异常";
    return g.lastSyncedAt ? "登录正常" : "尚未同步";
  }
  const labels: Record<string, string> = { LOGIN_REQUIRED: "需登录", VERIFICATION_REQUIRED: "需验证", RISKY: "登录有风险", DISABLED: "已禁用", MANUAL_ONLY: "仅手动" };
  return labels[g.account?.status ?? ""] ?? "待检查";
}

function syncTime(value?: string | null) {
  if (!value) return "未同步";
  const date = new Date(value);
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return date.toDateString() === new Date().toDateString() ? time : date.toLocaleDateString("zh-CN") + " " + time;
}

const GROUP_PAGE_SIZE = 20;
const DEFAULT_PLAN = "ALL";

function isMotherAgOk(g: FamilyGroupSummary) {
  const h = g.account?.health;
  return h?.google === "OK" && (h.antigravity === "OK" || h.antigravity === "VERIFY");
}

function isMotherSubscribed(g: FamilyGroupSummary) {
  const status = (g.account?.subscriptionStatus ?? "").toUpperCase();
  if (status === "ACTIVE") return true;
  if (status === "EXPIRED" || status === "SUSPENDED") return false;
  return Boolean(g.account?.subscriptionPlan && /(ultra|pro)/i.test(g.account.subscriptionPlan));
}

function isMotherPending(g: FamilyGroupSummary) {
  const h = g.account?.health;
  if (!g.lastSyncedAt || g.rosterState === "unknown") return true;
  if (!h) return true;
  return h.antigravity === "UNKNOWN" || h.antigravity === "ERROR";
}

function motherAgBadge(account?: FamilyGroupSummary["account"]) {
  if (!account) return null;
  const h = account.health;
  if (h?.google === "OK" && h.antigravity === "OK") {
    return { text: "AG 可用", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300", title: h.reason };
  }
  if (h) {
    const label =
      h.google === "DISABLED" ? "Google 已停用" :
      h.antigravity === "DISABLED" ? "AG 已停用" :
      h.antigravity === "VERIFY" ? "AG 需二验" :
      h.antigravity === "RESTRICTED" ? "AG 受限" :
      h.antigravity === "UNKNOWN" ? "AG 待确认" : "AG 异常";
    return {
      text: label,
      cls: h.blocked ? "bg-destructive/15 text-destructive" : "bg-amber-500/15 text-amber-800 dark:text-amber-300",
      title: h.reason,
    };
  }
  if (account.hasToken) {
    return { text: "已有 RT · 待测 AG", cls: "bg-muted text-foreground", title: "已有 Refresh Token，可检测 Antigravity" };
  }
  return { text: "未授权 AG", cls: "bg-muted/60 text-muted-foreground", title: "尚未获取 Antigravity OAuth RT" };
}

function motherTierBadge(account?: FamilyGroupSummary["account"]) {
  const h = account?.health;
  const paid = h?.paidTier?.trim();
  if (!paid) return null;
  const raw = paid.toLowerCase();
  const title = [
    `paidTier=${paid}`,
    h?.checkedAt && `检测 ${new Date(h.checkedAt).toLocaleString("zh-CN")}`,
  ].filter(Boolean).join(" · ");
  if (raw.includes("ultra")) {
    return { text: "实测 Ultra", cls: "bg-violet-500/15 text-violet-700 dark:text-violet-300", title };
  }
  if (raw.includes("pro") || raw.includes("premium")) {
    return { text: "实测 Pro", cls: "bg-sky-500/15 text-sky-700 dark:text-sky-300", title };
  }
  if (raw.includes("free")) {
    const stalePaid = Boolean(account?.subscriptionPlan && /(ultra|pro)/i.test(account.subscriptionPlan));
    return stalePaid
      ? { text: "实测 Free · 订阅已掉", cls: "bg-destructive/15 text-destructive", title }
      : { text: "实测 Free", cls: "bg-muted text-muted-foreground", title };
  }
  return { text: `实测 ${paid}`, cls: "bg-muted text-muted-foreground", title };
}

export default function GroupsPage() {
  const accountId = useSearchParams().get("accountId");
  const pathname = usePathname();
  const { user, refreshStats, setRosterEmptyCount } = useConsole();
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [groups, setGroups] = useState<FamilyGroupSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [copyingId, setCopyingId] = useState<string | null>(null);
  const canCopyRt = canCopyChildRt(user);

  async function copyMemberRt(member: MemberInfo) {
    if (!canCopyRt || copyingId || !member.isManagedChild || !member.managedChildId) return;
    setCopyingId(member.managedChildId);
    try {
      await copyChildRt(member.managedChildId, member.email);
      toast.success(`已复制 ${member.email} 的 RT JSON`);
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setCopyingId(null);
    }
  }

  const canManage = user.role === "SUPER_ADMIN" || user.role === "ADMIN";

  // Inventory state
  const [searchTerm, setSearchTerm] = useState("");
  const [filterStatus, setFilterStatus] = useState("ALL");
  const [filterSubStatus, setFilterSubStatus] = useState<string>(DEFAULT_PLAN);
  const [currentGroupPage, setCurrentGroupPage] = useState(1);
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(new Set());

  // Expanded group detail
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);
  const activeGroup = useRef<string | null>(null);
  activeGroup.current = expandedGroupId;
  const [groupDetail, setGroupDetail] = useState<GroupDetail | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);

  // Sync & mother AG check state
  const [syncingGroupId, setSyncingGroupId] = useState<string | null>(null);
  const [oauthAccountId, setOauthAccountId] = useState<string | null>(null);
  const [checkingAccountId, setCheckingAccountId] = useState<string | null>(null);

  async function handleMotherOAuth(accId: string, email: string) {
    setOauthAccountId(accId);
    try {
      const res = await apiRequest<{ taskId?: string }>(`accounts/${accId}/oauth`, { method: "POST" });
      toast.success(res.taskId ? `已提交 ${email} 获取 RT（任务 ${res.taskId.slice(0, 8)}），完成后自动检测 AG` : `已提交 ${email} 获取 RT`);
      void loadData();
    } catch (err) { toast.error(getErrorMessage(err)); }
    finally { setOauthAccountId(null); }
  }

  async function handleMotherCheckAg(accId: string, email: string) {
    setCheckingAccountId(accId);
    try {
      const res = await apiRequest<{ health: { google: string; antigravity: string; reason?: string } }>(
        `accounts/${accId}/check-health`,
        { method: "POST", body: { confirmGeneration: true } },
      );
      toast.success(`${email} 检测完成：Google ${res.health.google} · AG ${res.health.antigravity}${res.health.reason ? `（${res.health.reason}）` : ""}`);
      await loadData();
    } catch (err) { toast.error(getErrorMessage(err)); }
    finally { setCheckingAccountId(null); }
  }

  // Member actions
  const [revoking, setRevoking] = useState(false);
  const [removeDialogOpen, setRemoveDialogOpen] = useState(false);
  const [removeGroupId, setRemoveGroupId] = useState("");
  const [removeEmail, setRemoveEmail] = useState("");
  const [replaceDialogOpen, setReplaceDialogOpen] = useState(false);
  const [replaceGroupId, setReplaceGroupId] = useState("");
  const [replaceTargetEmail, setReplaceTargetEmail] = useState("");
  const [replacementId, setReplacementId] = useState("");
  const [childQuery, setChildQuery] = useState("");
  const [children, setChildren] = useState<ReplacementChild[]>([]);
  const [childState, setChildState] = useState<"loading" | "ready" | "failed">("loading");
  const [replacing, setReplacing] = useState(false);
  const [reloadChildren, setReloadChildren] = useState(0);
  const choices = children.filter(child => child.loginEmail.toLowerCase().includes(childQuery.trim().toLowerCase()));
  const replacement = choices.find(child => child.id === replacementId);

  useEffect(() => {
    if (!replaceDialogOpen) return;
    let disposed = false;
    setChildState("loading");
    setChildren([]);
    apiRequest<ReplacementChild[]>("agent-accounts/memberships").then(rows => {
      if (disposed) return;
      setChildren(rows.filter(row => !row.banned && !row.health?.blocked && !row.isMother && !row.joinState &&
        !row.memberships.length && row.loginEmail.toLowerCase() !== replaceTargetEmail.toLowerCase()));
      setChildState("ready");
    }).catch(() => { if (!disposed) setChildState("failed"); });
    return () => { disposed = true; };
  }, [replaceDialogOpen, replaceTargetEmail, reloadChildren]);

  // Edit member expiry
  const [editExpiryOpen, setEditExpiryOpen] = useState(false);
  const [editExpiryGroupId, setEditExpiryGroupId] = useState("");
  const [editExpiryMemberId, setEditExpiryMemberId] = useState("");
  const [editExpiryEmail, setEditExpiryEmail] = useState("");
  const [editExpiryValue, setEditExpiryValue] = useState("");

  // Duplicate members
  const [duplicateDialogOpen, setDuplicateDialogOpen] = useState(false);
  const [duplicateMembers, setDuplicateMembers] = useState<DuplicateMember[]>([]);
  const [duplicateLoading, setDuplicateLoading] = useState(false);

  // Create form
  const [createForm, setCreateForm] = useState({ accountId: "", groupName: "", maxMembers: "5" });

  // Batch operations
  const [batchMode, setBatchMode] = useState<"cross-remove" | "group-invite" | "group-remove">("group-invite");
  const [batchText, setBatchText] = useState("");
  const [batchGroupId, setBatchGroupId] = useState("");
  const [batchValidDays, setBatchValidDays] = useState(30);
  const [batchLoading, setBatchLoading] = useState(false);
  const [batchResult, setBatchResult] = useState<any>(null);

  const [view, setView] = useState<"ag_ok" | "subscribed" | "pending" | "all" | "archived">("ag_ok");
  const [panel, setPanel] = useState<"tools" | "create" | "batch" | null>(null);
  const [motherAction, setMotherAction] = useState<MotherAction>();
  type Plan={title:string;revision:string;skipped:number;targets:{email:string;mother:string;plan:string}[];action:string;groupIds:string[]};
  const [plan,setPlan]=useState<Plan|null>(null);
  async function planBatch(action:string,preview?:Plan){
    const groupIds=preview?.groupIds??selected.map(g=>g.id);
    setBatchLoading(true);
    try{
      const body={groupIds,action,revision:preview?.revision};
      if(!preview){
        const r=await apiRequest<Plan>("tasks/batch",{method:"POST",body});
        setPlan({...r,groupIds,action});
      }else{
        const r=await apiRequest<{total:number;failed:number;waiting:number}>("tasks/batch",{method:"POST",body});
        setPlan(null);setSelecting(false);setSelectedGroupIds(new Set());
        toast.success(`已提交 ${r.total} 项${r.waiting?"，其中 "+r.waiting+" 项等待队列恢复":""}，请在任务中心查看`);
      }
    }catch(err){toast.error(getErrorMessage(err));setPlan(null)}finally{setBatchLoading(false)}
  }
  const [selecting, setSelecting] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [filters, setFilters] = useState(false);
  const rosterRequest = useRef(0);
  const detailRequest = useRef(0);
  const canAccounts = canManage || !user.permissions?.length || user.permissions.includes("accounts");

  const loadData = useCallback(async () => {
    const request = ++rosterRequest.current;
    setRefreshing(true);
    try {
      const [acc, grp] = await Promise.all([
        canAccounts ? apiRequest<AccountSummary[]>("accounts", { search: { includeArchived: "true" } }) : Promise.resolve([]),
        apiRequest<FamilyGroupSummary[]>("family-groups", { search: { accountId: accountId || undefined, includeArchived: "true" } }),
      ]);
      if (request !== rosterRequest.current) return;
      setAccounts(acc);
      setGroups(grp);
      setFailed(false);
      setCreateForm(f => ({ ...f, accountId: accountId || f.accountId || acc[0]?.id || "" }));
      void refreshStats();
    } catch (err) {
      if (request === rosterRequest.current) { setFailed(true); toast.error(getErrorMessage(err)); }
    } finally {
      if (request === rosterRequest.current) { setLoading(false); setRefreshing(false); }
    }
  }, [accountId, canAccounts, refreshStats]);

  useEffect(() => {
    setExpandedGroupId(null);
    setCurrentGroupPage(1);
    setSelectedGroupIds(new Set());
    void loadData();
    return () => { rosterRequest.current++; };
  }, [loadData]);

  const refreshGroupDetail = useCallback(async (id: string) => {
    if (activeGroup.current !== id) return;
    const request = ++detailRequest.current;
    setIsLoadingDetail(true);
    try {
      const detail = await apiRequest<GroupDetail>(`family-groups/${id}`);
      if (request === detailRequest.current) setGroupDetail(detail);
    } catch (err) {
      if (request === detailRequest.current) { setGroupDetail(null); toast.error(getErrorMessage(err)); }
    } finally {
      if (request === detailRequest.current) setIsLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    setGroupDetail(null);
    if (expandedGroupId) void refreshGroupDetail(expandedGroupId);
    return () => { detailRequest.current++; };
  }, [expandedGroupId, refreshGroupDetail]);

  useEffect(() => {
    let stopped = false;
    async function poll() {
      if (document.hidden || loading || refreshing) return;
      const request = rosterRequest.current;
      try {
        const next = await apiRequest<FamilyGroupSummary[]>("family-groups", { search: { accountId: accountId || undefined, includeArchived: "true" } });
        if (stopped || request !== rosterRequest.current || JSON.stringify(next) === JSON.stringify(groups)) return;
        setGroups(next);
        if (expandedGroupId) void refreshGroupDetail(expandedGroupId);
        void refreshStats();
      } catch { /* Keep the last successful snapshot. */ }
    }
    const timer = window.setInterval(poll, 10000);
    document.addEventListener("visibilitychange", poll);
    return () => { stopped = true; clearInterval(timer); document.removeEventListener("visibilitychange", poll); };
  }, [accountId, groups, expandedGroupId, loading, refreshing, refreshGroupDetail, refreshStats]);

  const q = searchTerm.trim().toLowerCase();
  const planGroups = groups.filter(g => matchesSubscription(g.account, filterSubStatus));
  const base = planGroups.filter(g => {
    const matches = !q || [g.groupName, g.account?.loginEmail, g.account?.name, ...(g.childEmails ?? [])].some(s => s?.toLowerCase().includes(q));
    const status = filterStatus === "ALL" || filterStatus === g.account?.status ||
      (filterStatus === "CHILD_ISSUE" && !!g.childIssues?.length) ||
      (filterStatus === "UNMANAGED" && !!g.unmanagedChildCount) ||
      (filterStatus === "STALE" && !!g.lastSyncedAt && Date.parse(g.lastSyncedAt)<Date.now()-86400000) ||
      (filterStatus === "LOST" && !!g.childCount && (g.account?.subscriptionPlan==="免费版 15 GB" || ["EXPIRED","SUSPENDED"].includes(g.account?.subscriptionStatus||""))) ||
      (filterStatus === "PENDING" && !!g.pendingChildCount) ||
      (filterStatus === "LATE" && !!g.pendingOver3DaysCount) ||
      (filterStatus === "UNSYNCED" && !g.lastSyncedAt) ||
      (filterStatus === "SYNCED" && !!g.lastSyncedAt) ||
      (filterStatus === "DISABLED" && g.status === "DISABLED");
    return matches && status;
  });
  const activeBase = base.filter(g => !g.account?.archivedAt);
  const archivedBase = base.filter(g => Boolean(g.account?.archivedAt));
  const tabs = [
    ["ag_ok", "AG 可用"],
    ["subscribed", "有订阅"],
    ["pending", "待处理"],
    ["all", "全部"],
    ["archived", "已归档"],
  ] as const;
  const counts = { ag_ok: 0, subscribed: 0, pending: 0, all: 0, archived: archivedBase.length };
  for (const g of activeBase) {
    counts.all++;
    if (isMotherAgOk(g)) counts.ag_ok++;
    if (isMotherSubscribed(g)) counts.subscribed++;
    if (isMotherPending(g)) counts.pending++;
  }
  useEffect(() => {
    if (loading || failed || accountId) return;
    setRosterEmptyCount(counts.ag_ok);
    return () => setRosterEmptyCount(undefined);
  }, [counts.ag_ok, setRosterEmptyCount, loading, failed, accountId]);
  const order = {empty: 0, occupied: 1, unknown: 2};
  const filtered = (view === "archived" ? archivedBase : activeBase).filter(g => {
    if (view === "ag_ok") return isMotherAgOk(g);
    if (view === "subscribed") return isMotherSubscribed(g);
    if (view === "pending") return isMotherPending(g);
    return true;
  }).sort((a, b) => {
    if (view === "pending") {
      const aTime = Date.parse(a.account?.createdAt || a.createdAt || "") || 0;
      const bTime = Date.parse(b.account?.createdAt || b.createdAt || "") || 0;
      return bTime - aTime;
    }
    return Number(isMotherAgOk(b)) - Number(isMotherAgOk(a)) ||
      Number(isMotherSubscribed(b)) - Number(isMotherSubscribed(a)) ||
      order[a.rosterState ?? "unknown"] - order[b.rosterState ?? "unknown"] ||
      (a.pendingChildCount ?? 0) - (b.pendingChildCount ?? 0);
  });
  const totalGroupPages = Math.max(1, Math.ceil(filtered.length / GROUP_PAGE_SIZE));
  const page = Math.min(currentGroupPage, totalGroupPages);
  const paginated = filtered.slice((page - 1) * GROUP_PAGE_SIZE, page * GROUP_PAGE_SIZE);
  const selected = filtered.filter(g => !g.account?.archivedAt && selectedGroupIds.has(g.id));
  const ungrouped = accounts.filter(a => !a.archivedAt && a._count?.familyGroups === 0 && matchesSubscription(a, filterSubStatus));
  function resetList() { setCurrentGroupPage(1); setSelectedGroupIds(new Set()); setExpandedGroupId(null); }
  function openBatch(id = "") {
    setBatchMode("group-invite"); setBatchGroupId(id); setBatchText(""); setBatchResult(null); setPanel("batch");
  }
  async function copySelected(full: boolean) {
    try {
      await navigator.clipboard.writeText(selected.map(g => full
        ? [g.account?.loginEmail, planLabel(g.account), planDate(g.account), g.groupName, g.childCount, g.pendingChildCount].join("\t")
        : g.account?.loginEmail).join("\n"));
      toast.success(`已复制 ${selected.length} 组`);
    } catch { toast.error("无法写入剪贴板"); }
  }

  async function handleSync(groupId: string) {
    if (!window.confirm("同步会自动创建缺少的家庭组，并开启 Google One 家庭共享。继续吗？")) return;
    setSyncingGroupId(groupId);
    try {
      await apiRequest<{ queued: boolean; taskId: string }>(`family-groups/${groupId}/sync`, { method: "POST" });
      toast.success("已提交同步，请在任务页查看进度");
      await loadData();
      if (expandedGroupId === groupId) await refreshGroupDetail(groupId);
    } catch (err) { toast.error(getErrorMessage(err)); }
    finally { setSyncingGroupId(null); }
  }

  async function handleRemoveMember() {
    try {
      await apiRequest(`family-groups/${removeGroupId}/remove-member`, { method: "POST", body: { memberEmail: removeEmail } });
      toast.success(`已提交${revoking ? "撤销邀请" : "移除成员"}任务 · ${removeEmail}`);
      setRemoveDialogOpen(false);
      if (expandedGroupId === removeGroupId) await refreshGroupDetail(removeGroupId);
    } catch (err) { toast.error(getErrorMessage(err)); }
  }

  async function handleReplaceMember() {
    if (!replacement || replacing || childState !== "ready") return;
    setReplacing(true);
    try {
      await apiRequest(`family-groups/${replaceGroupId}/replace-member`, { method: "POST", body: { targetMemberEmail: replaceTargetEmail, newUserEmail: replacement.loginEmail, childId: replacement.id } });
      toast.success("已提交更换任务，子号会自动接受邀请，母号将核实入组结果");
      setReplaceDialogOpen(false);
      if (expandedGroupId === replaceGroupId) await refreshGroupDetail(replaceGroupId);
    } catch (err) {
      toast.error(getErrorMessage(err));
      setReplacementId("");
      setReloadChildren(value => value + 1);
    } finally { setReplacing(false); }
  }

  async function handleEditExpiry() {
    try {
      await apiRequest(`family-groups/${editExpiryGroupId}/members/${editExpiryMemberId}/dates`, {
        method: "PATCH", body: { expiresAt: editExpiryValue || null },
      });
      toast.success(`已更新 ${editExpiryEmail} 到期时间`);
      setEditExpiryOpen(false);
      if (expandedGroupId === editExpiryGroupId) await refreshGroupDetail(editExpiryGroupId);
    } catch (err) { toast.error(getErrorMessage(err)); }
  }

  async function handleLoadDuplicates() {
    setDuplicateLoading(true);
    try {
      const data = await apiRequest<DuplicateMember[]>("family-groups/duplicate-members");
      setDuplicateMembers(data);
      setDuplicateDialogOpen(true);
    } catch (err) { toast.error(getErrorMessage(err)); }
    finally { setDuplicateLoading(false); }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    try {
      await apiRequest("family-groups", { method: "POST", body: { accountId: createForm.accountId, groupName: createForm.groupName, maxMembers: Number(createForm.maxMembers) } });
      toast.success("家庭组创建成功"); setPanel(null);
      setCreateForm((f) => ({ ...f, groupName: "", maxMembers: "5" }));
      await loadData(); await refreshStats();
    } catch (err) { toast.error(getErrorMessage(err)); }
  }

  async function runBatch() {
    setBatchLoading(true); setBatchResult(null);
    const emails = parseEmails(batchText);
    if (!emails.length) { toast.error("请输入邮箱"); setBatchLoading(false); return; }
    try {
      let result: any;
      switch (batchMode) {
        case "cross-remove": result = await apiRequest("family-groups/cross-remove", { method: "POST", body: { memberEmails: emails } }); break;
        case "group-invite":
          if (!batchGroupId) { toast.error("请选择家庭组"); setBatchLoading(false); return; }
          result = await apiRequest(`family-groups/${batchGroupId}/bulk-invite`, { method: "POST", body: { emails, validDays: batchValidDays } }); break;
        case "group-remove":
          if (!batchGroupId) { toast.error("请选择家庭组"); setBatchLoading(false); return; }
          result = await apiRequest(`family-groups/${batchGroupId}/bulk-remove`, { method: "POST", body: { memberEmails: emails } }); break;
      }
      setBatchResult(result);
      toast.success("操作已执行"); await loadData();
    } catch (err) { toast.error(getErrorMessage(err)); }
    finally { setBatchLoading(false); }
  }

  if (loading) return <div className="space-y-4">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-20 w-full" />)}</div>;

  return (
    <section className="account-pool min-w-0 flex-1 space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">母号与家庭组</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" aria-label="刷新名单" disabled={refreshing} onClick={() => { void loadData(); if (expandedGroupId) void refreshGroupDetail(expandedGroupId); }}><RefreshCw className={refreshing ? "animate-spin" : ""} /></Button>
          <Button variant="outline" size="sm" onClick={()=>setSelecting(!selecting)}>批量操作</Button>
          <Button variant="outline" size="sm" onClick={() => setPanel("tools")}>更多操作<ChevronDown /></Button>
          {canManage && <Button size="sm" onClick={() => setMotherAction("create")}><Plus />添加母号</Button>}
        </div>
      </header>
      {accountId && <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="break-all">当前母号 · {accounts.find(a => a.id === accountId)?.loginEmail || groups[0]?.account?.loginEmail || "未找到"}</span>
        <Link className="underline underline-offset-4" href={pathname}>查看所有组</Link>
      </div>}
      {failed && <div role="alert" className="text-sm text-destructive">名单更新失败，请刷新重试。</div>}
      <nav aria-label="按子号情况筛选" className="flex gap-4 overflow-x-auto border-b sm:gap-7">
        {tabs.map(([key, label]) => <button type="button" key={key} aria-label={`${label} ${counts[key]} 组`} aria-pressed={view === key}
          onClick={() => { setView(key); resetList(); }}
          className="flex shrink-0 items-center gap-2 border-b-2 border-transparent pb-3 text-sm text-muted-foreground transition-colors hover:text-foreground aria-pressed:border-foreground aria-pressed:font-semibold aria-pressed:text-foreground">
          {label}<span className="text-xs tabular-nums">{counts[key]}</span>
        </button>)}
      </nav>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">{failed && !groups.length ? "无法读取家庭组" : !base.length ? (groups.length ? "没有匹配的家庭组" : "暂无家庭组") :
          view === "ag_ok" ? `${counts.ag_ok} 个 AG 可用母号` :
          view === "subscribed" ? `${counts.subscribed} 个有效订阅母号` :
          view === "pending" ? `${counts.pending} 个待处理母号（未同步、未检测 AG 或风控）` :
          view === "archived" ? `${counts.archived} 个已归档母号` :
          `共 ${counts.all} 个母号`}</h2>
        <div className="flex min-w-0 flex-1 items-center justify-end gap-2 max-sm:basis-full">
          <div className="relative min-w-0 flex-1 sm:max-w-72">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input type="search" aria-label="搜索母号、子号或组名" placeholder="搜索母号、子号或组名" value={searchTerm}
              onChange={e => { setSearchTerm(e.target.value); resetList(); }} className="pl-9" />
          </div>
        <select className="h-9 rounded-md border bg-background px-3" aria-label="订阅" value={filterSubStatus} onChange={e => { setFilterSubStatus(e.target.value); resetList(); }}>
          {Object.entries({ALL:"全部订阅", ULTRA:"Ultra", PRO:"Pro", ACTIVE:"有效", FREE:"免费版", EXPIRED:"过期", SUSPENDED:"暂停", UNKNOWN:"待确认"}).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
        </select>
          <Button size="sm" variant="outline" aria-expanded={filters} onClick={() => setFilters(!filters)}>筛选{filterStatus !== "ALL" ? " · 已选" : ""}</Button>
        </div>
      </div>
      {filters && <div className="flex flex-wrap items-center gap-2 text-sm">
        <select className="h-9 rounded-md border bg-background px-3" aria-label="账号和邀请状态" value={filterStatus} onChange={e => { setFilterStatus(e.target.value); resetList(); }}>
          {Object.entries({ALL:"全部状态", CHILD_ISSUE:"子号异常或待核实", LOST:"免费或失效且有子号",UNMANAGED:"含非池成员",STALE:"超 24 小时未同步",PENDING:"有待接受邀请", LATE:"待接受超过 3 天", SYNCED:"已同步", UNSYNCED:"未同步", LOGIN_REQUIRED:"需登录", VERIFICATION_REQUIRED:"需验证", RISKY:"有风险", DISABLED:"已禁用"}).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <Button size="sm" variant="ghost" onClick={() => { setFilterStatus("ALL"); setFilterSubStatus(DEFAULT_PLAN); resetList(); }}>重置筛选</Button>
      </div>}
      {selecting && view !== "archived" && <div className="flex flex-wrap items-center gap-2 text-sm">
        <Button variant="outline" size="sm" onClick={() => setSelectedGroupIds(new Set(paginated.map(g => g.id)))}>选择本页</Button>
        <Button variant="outline" size="sm" onClick={() => setSelectedGroupIds(new Set(filtered.map(g => g.id)))}>选择全部结果</Button>
        {canManage&&[["sync","同步家庭组"],["leave","退出已加入子号"],["revoke","撤销待接受邀请"]].map(([key,title])=><Button key={key} size="sm" variant="outline" disabled={batchLoading||!selected.length} onClick={()=>void planBatch(key)}>{title}</Button>)}
        <Button size="sm" disabled={!selected.length} onClick={() => void copySelected(false)}>复制邮箱（{selected.length}）</Button>
        <Button size="sm" variant="outline" disabled={!selected.length} onClick={() => void copySelected(true)}>复制详情</Button>
        <Button variant="ghost" size="sm" onClick={() => { setSelecting(false); setSelectedGroupIds(new Set()); }}>退出多选</Button>
      </div>}
      <div className="overflow-hidden rounded-xl border bg-background">
        <div className={rowClass + " border-b bg-muted/30 py-2.5 text-xs text-muted-foreground"}>
          <span>母号</span><span>子号情况</span><span className="hidden sm:block">最近同步</span><span />
        </div>
        {paginated.map(g => {
          const state = g.rosterState ?? "unknown";
          const email = g.account?.loginEmail || g.groupName;
          const account = accounts.find(a => a.id === g.account?.id);
          const open = expandedGroupId === g.id;
          const memberRows = groupDetail?.members?.filter(m => !/owner|manager|管理员|管理員/i.test(m.role) && m.email.toLowerCase() !== email.toLowerCase() && m.status !== "REMOVED") ?? [];
          const pending = groupDetail?.invites?.filter(i => i.status === "SENT" && !memberRows.some(m => m.email.toLowerCase() === i.email.toLowerCase())) ?? [];
          return <div key={g.id} className="border-b last:border-b-0">
            <div className="flex items-center hover:bg-muted/30">
              {selecting && <Checkbox className="ml-3" aria-label={`选择 ${email}`} disabled={Boolean(g.account?.archivedAt)} checked={selectedGroupIds.has(g.id)} onCheckedChange={checked => {
                const next = new Set(selectedGroupIds); if (checked) next.add(g.id); else next.delete(g.id); setSelectedGroupIds(next);
              }} />}
              <div className={rowClass + " relative w-full min-w-0 flex-1 py-4 text-left text-sm"}>
                <button type="button" className="absolute inset-0 cursor-pointer focus-visible:outline-offset-[-3px]"
                  aria-label={`${open ? "收起" : "展开"}家庭组 ${g.groupName}`} aria-expanded={open}
                  onClick={() => setExpandedGroupId(open ? null : g.id)} />
                <span className="flex min-w-0 items-center gap-3">
                  <span aria-hidden="true" className="hidden size-9 shrink-0 place-items-center rounded-lg bg-muted text-xs font-semibold uppercase sm:grid">{email.slice(0,2)}</span>
                  <span className="min-w-0">
                    <span className="block break-all font-medium"><CopyLabel label={g.account?.loginEmail ? "母号邮箱" : "家庭组名称"} value={email} /></span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      {g.frequentMother && <span className="rounded bg-muted px-1.5 py-0.5 text-foreground" title="订阅有效且有已加入成员或待接受邀请，按当前名单自动判定">常用</span>}
                      {(() => {
                        const ag = motherAgBadge(g.account);
                        const tier = motherTierBadge(g.account);
                        return <>
                          {ag && <span className={`rounded px-1.5 py-0.5 font-medium ${ag.cls}`} title={ag.title}>{ag.text}</span>}
                          {tier && <span className={`rounded px-1.5 py-0.5 font-medium ${tier.cls}`} title={tier.title}>{tier.text}</span>}
                        </>;
                      })()}
                      <span>{planLabel(g.account)} · {loginLabel(g)}</span>
                    </span>
                  </span>
                </span>
                <span>
                  <span className="flex items-center gap-2 font-medium"><span className={"size-2 shrink-0 rounded-full " + (state === "unknown" ? "bg-amber-500" : state === "empty" ? "border border-muted-foreground" : "bg-emerald-600 dark:bg-emerald-400")} />
                    {state === "unknown" ? "待确认" : state === "empty" ? "无子号" : `${g.childCount} 个子号`}</span>
                  {!!g.childIssues?.length && <span className="mt-1 block pl-4 text-xs font-medium text-amber-800 dark:text-amber-300" title={g.childIssues.map(i=>i.email+" · "+i.issue).join("\n")}>
                    {g.childIssues.length===1 ? "子号 · "+g.childIssues[0].issue : [...new Set(g.childIssues.map(i=>i.issue))].join(" · ")}
                  </span>}
                  {!!g.pendingChildCount && <span className="mt-0.5 block pl-4 text-xs text-muted-foreground">{g.pendingChildCount} 个邀请待接受</span>}
                  {!!g.unmanagedChildCount && <span className="mt-0.5 block pl-4 text-xs text-amber-600 dark:text-amber-400">含 {g.unmanagedChildCount} 个非子号池成员</span>}
                </span>
                <span className="hidden text-xs tabular-nums text-muted-foreground sm:block">{syncTime(g.lastSyncedAt)}</span>
                <ChevronRight className={"pointer-events-none size-4 text-muted-foreground transition-transform motion-reduce:transition-none " + (open ? "rotate-90" : "")} />
              </div>
            </div>
            {open && <div className="space-y-3 border-t bg-muted/20 p-4 text-sm sm:pl-16">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 break-all">
                  <p className="font-medium"><CopyLabel label="家庭组名称" value={g.groupName} /></p>
                  <p className="text-xs text-muted-foreground">最近同步 {syncTime(g.lastSyncedAt)}{planDate(g.account) && ` · 订阅到期 ${planDate(g.account)}`}</p>
                  {g.account?.notes && <p className="mt-1 text-xs text-muted-foreground">{g.account.notes}</p>}
                </div>
                <div className="flex flex-wrap gap-2">
                  {canManage && account && <Button size="sm" variant="ghost" onClick={() => setMotherAction(account)}>编辑母号</Button>}
                  {canManage && g.account?.id && (
                    <Button size="sm" variant="outline" disabled={oauthAccountId === g.account.id} onClick={() => void handleMotherOAuth(g.account!.id, email)}>
                      {oauthAccountId === g.account.id ? "授权中…" : g.account.hasToken ? "重获 RT" : "获取 RT"}
                    </Button>
                  )}
                  {canManage && g.account?.id && g.account.hasToken && (
                    <Button size="sm" variant="outline" disabled={checkingAccountId === g.account.id} onClick={() => void handleMotherCheckAg(g.account!.id, email)}>
                      {checkingAccountId === g.account.id ? "检测中…" : "检测 AG"}
                    </Button>
                  )}
                  <Button size="sm" variant="outline" disabled={!!syncingGroupId} onClick={() => void handleSync(g.id)}>{syncingGroupId === g.id ? "提交中…" : "检查并同步"}</Button>
                  {state !== "unknown" && groupLabel(g) === "可邀请" && <Button size="sm" onClick={() => openBatch(g.id)}>邀请子号</Button>}
                </div>
              </div>
              {state === "unknown" && <p className="text-amber-800 dark:text-amber-300">当前情况待确认。以下仅显示已保存的记录，请检查母号并同步。</p>}
              {isLoadingDetail ? <Skeleton className="h-12" /> : !groupDetail ?
                <Button variant="outline" size="sm" onClick={() => void refreshGroupDetail(g.id)}>重新加载成员</Button> :
                <div className="divide-y">
                  {!memberRows.length && !pending.length && <p className="py-2 text-muted-foreground">{state === "unknown" ? "暂无已保存的成员记录" : "只有母号，暂无子号或待接受邀请"}</p>}
                  {memberRows.map(m => <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                    <div className="min-w-0">
                      <p className="break-all">
                        <CopyLabel label="成员邮箱" value={m.email} /> {m.displayName}
                        <span className="ml-2 text-xs text-muted-foreground">{m.status === "ACTIVE" ? "已加入" : "待接受"}</span>
                        {g.childIssues?.filter(i=>i.email===m.email.toLowerCase()).map(i=><Badge key={i.email} className="ml-2" variant="destructive">{i.issue}</Badge>)}
                        {m.isManagedChild === true && (
                          <Badge variant="secondary" className="ml-2 px-1.5 py-0 text-[11px] font-normal">子号池</Badge>
                        )}
                        {m.isManagedChild === false && (
                          <Badge variant="outline" className="ml-2 border-amber-500/60 px-1.5 py-0 text-[11px] font-normal text-amber-700 dark:text-amber-300">非子号池成员</Badge>
                        )}
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">{m.joinedAt && `加入 ${fmtDate(m.joinedAt)} · `}<span className={m.expiresAt && Date.parse(m.expiresAt) < Date.now() ? "text-destructive" : ""}>{m.expiresAt ? `到期 ${fmtDate(m.expiresAt)}` : "未设到期日"}</span>
                        {m.latestTask && ` · ${taskNames[m.latestTask.type] ?? "其他任务"} · ${taskStates[m.latestTask.status] ?? "待核对"} · ${fmtRelative(m.latestTask.createdAt)}`}</p>
                    </div>
                    <div className="flex flex-wrap items-center">
                      {canCopyRt && m.isManagedChild && m.managedChildId && (
                        <Button variant="outline" size="sm" disabled={!!copyingId}
                          aria-label={`复制 ${m.email} 的 RT JSON`} onClick={() => void copyMemberRt(m)}>
                          {copyingId === m.managedChildId ? "复制中…" : "复制 RT JSON"}
                        </Button>
                      )}
                      {canManage && <>
                      <Button variant="ghost" size="sm" onClick={() => {setEditExpiryGroupId(g.id); setEditExpiryMemberId(m.id); setEditExpiryEmail(m.email); setEditExpiryValue(m.expiresAt?.slice(0,10) ?? ""); setEditExpiryOpen(true);}}>改到期日</Button>
                      {m.status === "ACTIVE" && <Button variant="ghost" size="sm" onClick={() => {setReplaceGroupId(g.id); setReplaceTargetEmail(m.email); setChildState("loading"); setReplacementId(""); setChildQuery(""); setReplaceDialogOpen(true);}}>更换子号</Button>}
                      <Button variant="ghost" size="sm" className="text-destructive" onClick={() => {setRevoking(m.status === "PENDING"); setRemoveGroupId(g.id); setRemoveEmail(m.email); setRemoveDialogOpen(true);}}>{m.status === "PENDING" ? "撤销邀请" : "移除"}</Button>
                    </>}
                    </div>
                  </div>)}
                  {pending.map(i => <p key={i.id} className="break-all py-2"><CopyLabel label="受邀邮箱" value={i.email} /> · 邀请已发送</p>)}
                </div>}
            </div>}
          </div>;
        })}
        {!paginated.length && <div className="p-10 text-center text-sm text-muted-foreground">
          {failed ? "暂时无法获取名单" : !groups.length ? "还没有家庭组" : view === "ag_ok" ? "当前没有 AG 可用的母号，可切换到「待处理」或「全部」查看" : "没有符合条件的家庭组"}
          <Button size="sm" variant="link" onClick={() => {setSearchTerm("");setFilterStatus("ALL");setFilterSubStatus(DEFAULT_PLAN);setView("ag_ok");resetList();void loadData();}}>重置并刷新</Button>
        </div>}
      </div>
      {totalGroupPages > 1 && <div className="flex items-center justify-end gap-3 text-sm">
        <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setCurrentGroupPage(page-1)}>上一页</Button>
        {page} / {totalGroupPages}
        <Button size="sm" variant="outline" disabled={page === totalGroupPages} onClick={() => setCurrentGroupPage(page+1)}>下一页</Button>
      </div>}
      <p className="text-xs leading-5 text-muted-foreground">只计算已加入的子号，不含母号和待接受邀请。未同步或登录异常的组单列为待确认。</p>
      {canAccounts && !accountId && ungrouped.length > 0 && <p className="text-sm">另有 {ungrouped.length} 个母号尚未关联家庭组。<Link className="underline" href={pathname.replace(/groups$/, "accounts")}>查看母号资料</Link></p>}
      {motherAction && <MotherAccounts action={motherAction} onClose={() => {setMotherAction(undefined); void loadData();}} />}
      <Dialog open={!!plan} onOpenChange={v=>{if(!v&&!batchLoading)setPlan(null)}}>
        <DialogContent><DialogHeader><DialogTitle>{plan?.title}</DialogTitle>
          <DialogDescription>已选 {plan?.groupIds.length} 个组，匹配 {plan?.targets.length} 项，跳过 {plan?.skipped} 个组。{plan?.action==="sync"?"只更新本地记录。":"仅处理名单可确认的子号池账号，跳过未识别成员。提交后无法自动撤回。"}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[50vh] divide-y overflow-auto text-sm">{plan?.targets.map(t=><div key={t.mother+t.email} className="break-all py-2"><strong>{t.email||t.mother}</strong><p className="text-muted-foreground">{t.email&&t.mother+" · "}{t.plan}</p></div>)}</div>
        <DialogFooter><Button variant="outline" disabled={batchLoading} onClick={()=>setPlan(null)}>返回</Button><Button disabled={!plan?.targets.length||batchLoading} onClick={()=>plan&&void planBatch(plan.action,plan)}>确认执行 {plan?.targets.length} 项</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      <Sheet open={!!panel} onOpenChange={open => {if (!open && !batchLoading) setPanel(null);}}>
        <SheetContent className="account-pool overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>{panel === "tools" ? "更多操作" : panel === "create" ? "新增家庭组" : "邀请与批量操作"}</SheetTitle>
            <SheetDescription>{panel === "batch" ? "邀请前请核对母号和子号邮箱。" : "维护母号资料与家庭成员。"}</SheetDescription>
          </SheetHeader>
          {panel === "tools" && <div className="grid gap-2 px-4">
            {canManage && <Button variant="outline" onClick={() => {setPanel(null);setMotherAction("bulk");}}>批量导入母号</Button>}
            {canManage && <Button variant="outline" onClick={() => setPanel("create")}>新增家庭组</Button>}
            <Button variant="outline" onClick={() => openBatch()}>邀请与批量移除</Button>
            <Button variant="outline" onClick={() => {setPanel(null); setSelecting(true);}}>多选复制</Button>
            <Button variant="outline" disabled={duplicateLoading} onClick={() => {setPanel(null); void handleLoadDuplicates();}}>查找重复成员</Button>
            {canAccounts && <Link className="py-2 text-center text-sm underline underline-offset-4" href={pathname.replace(/groups$/, "accounts")}>全部母号资料与调度设置</Link>}
          </div>}

          {panel === "batch" && <div className="space-y-4 px-4 pb-6">
              <div className="flex flex-wrap items-center gap-2">
                <Select value={batchMode} onValueChange={(v) => { setBatchMode(v as any); setBatchResult(null); setBatchText(""); }} items={[
                  { label: "跨组移除", value: "cross-remove" },
                  { label: "指定组邀请", value: "group-invite" },
                  { label: "指定组移除", value: "group-remove" },
                ]}>
                  <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="cross-remove">跨组移除</SelectItem>
                      <SelectItem value="group-invite">指定组邀请</SelectItem>
                      <SelectItem value="group-remove">指定组移除</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
                {(batchMode === "group-invite") && (
                  <div className="flex items-center gap-1.5">
                    <Label className="text-sm whitespace-nowrap">有效天数</Label>
                    <Input type="number" min={1} value={batchValidDays} onChange={(e) => setBatchValidDays(parseInt(e.target.value) || 30)} className="w-20" />
                  </div>
                )}
                {(batchMode === "group-invite" || batchMode === "group-remove") && (
                  <Select value={batchGroupId} onValueChange={setBatchGroupId} items={planGroups.map((g) => ({ label: `${g.groupName} (${g.account?.loginEmail})`, value: g.id }))}>
                    <SelectTrigger className="w-full min-w-0"><SelectValue placeholder="选择家庭组" /></SelectTrigger>
                    <SelectContent><SelectGroup>{planGroups.map((g) => <SelectItem key={g.id} value={g.id}>{g.groupName} ({g.account?.loginEmail})</SelectItem>)}</SelectGroup></SelectContent>
                  </Select>
                )}
              </div>
              {batchMode === "group-invite" && <p className="text-sm text-muted-foreground">子号池内的账号会自动接受邀请，母号确认入组后完成。外部邮箱仅发送邀请，由收件人接受。</p>}
              <Textarea rows={6} placeholder="每行一个邮箱" value={batchText} onChange={(e) => setBatchText(e.target.value)} className="font-mono text-sm" />
              <Button onClick={() => void runBatch()} disabled={batchLoading || !batchText.trim()}>
                {batchLoading ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Users className="h-4 w-4 mr-2" />}
                {batchMode === "group-invite" ? "发送邀请" : "提交移除"}（{parseEmails(batchText).length} 个邮箱）
              </Button>
              {batchResult && (
                <div className="rounded-lg border p-4 space-y-2 text-sm">
                  {batchResult.queued && <div className="text-emerald-500">已入队：{batchResult.queued.length} 个</div>}
                  {batchResult.autoJoin?.length > 0 && <div>自动进组：{batchResult.autoJoin.join("、")}</div>}
                  {batchResult.notFound?.length > 0 && <div className="text-amber-500">未找到：{batchResult.notFound.join(", ")}</div>}
                  {batchResult.alreadyActive?.length > 0 && <div className="text-muted-foreground">ℹ️ 已在组内：{batchResult.alreadyActive.join(", ")}</div>}
                  {batchResult.alreadyRemoved?.length > 0 && <div className="text-muted-foreground">ℹ️ 已移除：{batchResult.alreadyRemoved.join(", ")}</div>}
                  {batchResult.unplaceable?.length > 0 && <div className="text-destructive">❌ 无法分配：{batchResult.unplaceable.join(", ")}</div>}
                  {batchResult.rejected?.length > 0 && <div className="text-destructive">❌ 被拒绝：{batchResult.rejected.join(", ")}</div>}
                  {batchResult.failed?.length > 0 && <div className="text-destructive">❌ 失败：{batchResult.failed.join(", ")}</div>}
                  {batchResult.reason && <div className="text-destructive">原因：{batchResult.reason}</div>}
                  {batchResult.allocated?.length > 0 && (
                    <div className="space-y-1">
                      {batchResult.allocated.map((a: any, i: number) => (
                        <div key={i} className="text-xs text-muted-foreground">组 {a.groupId.slice(0, 8)}: {a.queued.join(", ")}</div>
                      ))}
                    </div>
                  )}
                </div>
              )}

          </div>}
          {canManage && panel === "create" && <div className="px-4 pb-6">
                <form className="space-y-4" onSubmit={handleCreate}>
                  <div className="grid grid-cols-3 gap-4">
                    <div>
                      <Label>所属母号</Label>
                      <Select value={createForm.accountId} onValueChange={(v) => setCreateForm((f) => ({ ...f, accountId: v }))} items={accounts.map((a) => ({ label: `${a.name} (${a.loginEmail})`, value: a.id }))}>
                        <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectGroup>{accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.name} ({a.loginEmail})</SelectItem>)}</SelectGroup></SelectContent>
                      </Select>
                    </div>
                    <div><Label>组名称</Label><Input required value={createForm.groupName} onChange={(e) => setCreateForm((f) => ({ ...f, groupName: e.target.value }))} className="mt-1" /></div>
                    <div><Label>最大成员数</Label><Input type="number" min={1} max={6} value={createForm.maxMembers} onChange={(e) => setCreateForm((f) => ({ ...f, maxMembers: e.target.value }))} className="mt-1" /></div>
                  </div>
                  <Button type="submit"><Plus className="h-4 w-4 mr-2" />创建家庭组</Button>
                </form>

          </div>}
        </SheetContent>
      </Sheet>
      {/* ── Remove member dialog ── */}
      <Dialog open={removeDialogOpen} onOpenChange={setRemoveDialogOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>{revoking ? "撤销邀请" : "移除成员"}</DialogTitle><DialogDescription>{revoking ? "撤销发给以下账号的邀请" : "从家庭组中移除"} {removeEmail}</DialogDescription></DialogHeader>
          <DialogFooter><Button variant="outline" onClick={() => setRemoveDialogOpen(false)}>取消</Button><Button variant="destructive" onClick={() => void handleRemoveMember()}>{revoking ? "确认撤销" : "确认移除"}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Replace member dialog ── */}
      <Dialog open={replaceDialogOpen} onOpenChange={open => { if (!replacing) setReplaceDialogOpen(open); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>更换子号</DialogTitle>
            <DialogDescription className="break-all">将从当前家庭组移除 {replaceTargetEmail}，再邀请所选子号。新子号会自动接受邀请，母号确认入组后才算完成。如果中途失败，原子号不会自动恢复。</DialogDescription>
          </DialogHeader>
          <div className="min-w-0 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="replacement-search">从子号管理选择</Label>
              {childState === "ready" && <span className="text-xs text-muted-foreground">{choices.length} 个可选</span>}
            </div>
            <Input id="replacement-search" type="search" placeholder="搜索子号邮箱（可选）" value={childQuery}
              disabled={replacing || childState !== "ready"} onChange={e => {setChildQuery(e.target.value); setReplacementId("");}} />
            {childState === "loading" ? <Skeleton className="h-24" /> : childState === "failed" ?
              <Button variant="outline" onClick={() => setReloadChildren(n => n + 1)}>加载失败，重新读取子号</Button> :
              !choices.length ? <div className="py-4 text-center text-sm text-muted-foreground">
                {children.length ? "没有匹配的子号" : <>暂无可选子号。<Link className="underline" href={pathname.replace(/groups$/, "agent-service")}>前往子号管理</Link></>}
              </div> : <div role="radiogroup" aria-label="可选子号" className="max-h-60 divide-y overflow-y-auto rounded-lg border">
                {choices.map(child => <label key={child.id} className="flex cursor-pointer items-center gap-3 p-3 text-sm hover:bg-muted/50 has-checked:bg-accent">
                  <input type="radio" name="replacement" className="size-4 shrink-0 accent-primary" disabled={replacing}
                    checked={replacementId === child.id} onChange={() => setReplacementId(child.id)} />
                  <span className="break-all">{child.loginEmail}</span>
                </label>)}
              </div>}
            <p className="text-xs text-muted-foreground">仅列出未停用、未入组、没有待接受邀请或进组任务的子号。</p>
            {replacement && <p className="break-all text-sm font-medium">将邀请 {replacement.loginEmail}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={replacing} onClick={() => setReplaceDialogOpen(false)}>取消</Button>
            <Button onClick={() => void handleReplaceMember()} disabled={!replacement || replacing || childState !== "ready"}>{replacing ? "提交中…" : "确认更换子号"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Edit expiry dialog ── */}
      <Dialog open={editExpiryOpen} onOpenChange={setEditExpiryOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>编辑到期时间</DialogTitle><DialogDescription>{editExpiryEmail}</DialogDescription></DialogHeader>
          <div className="py-4">
            <Label>到期日期</Label>
            <Input type="date" value={editExpiryValue} onChange={(e) => setEditExpiryValue(e.target.value)} className="mt-2" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditExpiryOpen(false)}>取消</Button>
            <Button variant="outline" onClick={() => { setEditExpiryValue(""); }}>清除到期</Button>
            <Button onClick={() => void handleEditExpiry()}>保存</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Duplicate members dialog ── */}
      <Dialog open={duplicateDialogOpen} onOpenChange={setDuplicateDialogOpen}>
        <DialogContent className="sm:max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><AlertTriangle className="h-5 w-5 text-orange-500" />重复成员检测</DialogTitle>
            <DialogDescription>以下成员出现在多个未停用的家庭组中</DialogDescription>
          </DialogHeader>
          {duplicateMembers.length === 0 ? (
            <p className="text-center text-muted-foreground py-8">没有发现重复成员 ✅</p>
          ) : (
            <div className="space-y-4 py-4">
              {duplicateMembers.map((dup) => (
                <div key={dup.email} className="rounded-lg border p-3">
                  <div className="flex items-center justify-between mb-2">
                    <div className="font-medium text-sm">{dup.email}</div>
                    <Badge variant="destructive" className="text-xs">出现 {dup.count} 次</Badge>
                  </div>
                  <div className="space-y-1">
                    {dup.groups.map((g) => (
                      <div key={g.groupId} className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span className="font-medium">{g.groupName}</span>
                        <Badge variant="outline" className="text-xs">{g.memberStatus === "ACTIVE" ? "已加入" : "待接受"}</Badge>
                        {g.joinedAt && <span>{fmtDate(g.joinedAt)}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>

    </section>
  );
}
