"use client";

import { accountHref, familyLink, MotherBadges, taskHref } from "@/components/console/google-family/family-linkage";
import type { MotherInfo, TaskRef } from "@/lib/console/types";
import { taskStates } from "@/lib/console/task-labels";
import { TierBadge } from "./tier-badge";
import { copyChildRt } from "@/lib/console/copy-child-rt";

import { CopyLabel } from "@/components/console/google-family/copy-label";

import { useConsole } from "@/components/console/shell/console-provider";
import { QuickImport } from "../quick-import";
import { useEffect, useState } from "react";
import { Copy, Download, KeyRound, RefreshCw, ShieldAlert, Trash2, UserPlus, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { apiRequest, getErrorMessage } from "@/lib/console/client-api";

type Member = { createdAt?: string; joinedAt?: string | null; email: string; status: string; familyGroup: {
  id: string; groupName: string; lastSyncedAt: string | null; availableSlots?: number; account: MotherInfo;
} };
type VerificationStatus = "VERIFIED" | "NEEDS_VERIFICATION" | "UNLOCKING" | "CHECK_FAILED";
type Child = {
  archivedAt?: string | null;
  autoCheckAt?: string | null;
  autoCheckNote?: string | null;
  lastTaskId?: string | null;
  lastTask?: TaskRef | null;
  joinState?: string | null;
  oauthState?: string | null;
  oauthError?: string | null;
  hasPassword?: boolean;
  id: string;
  loginEmail: string;
  hasToken: boolean;
  banned: boolean;
  isMother: boolean;
  memberships: Member[];
  health?: { google:string; antigravity:string; checkedAt:string; reason?:string; blocked:boolean; paidTier?:string; currentTier?: string | null };
  verificationStatus?: VerificationStatus | null;
  verificationCheckedAt?: string | null;
  verificationReason?: string | null;
  smsUnlockUsed?: boolean;
};
const healthLabels:Record<string,string> = {
  OK:"正常", DISABLED:"已停用", REAUTH:"需重新授权", MISMATCH:"邮箱不匹配",
  ERROR:"检测异常", VERIFY:"需二验", RESTRICTED:"受限", UNKNOWN:"待确认",
};
function healthy(r:Child){
  return !r.banned && r.hasToken && r.health?.google==="OK" && r.health.antigravity==="OK";
}
function HealthBadge({name,code}:{name:string;code:string}){
  const color=code==="OK"?"bg-emerald-500/10 text-emerald-700 dark:text-emerald-400":
    code==="DISABLED"||code==="MISMATCH"?"bg-destructive/10 text-destructive":"bg-amber-500/10 text-amber-800 dark:text-amber-300";
  return <span className={"rounded-full px-2 py-0.5 font-medium "+color}>{name} {healthLabels[code]??"未确认"}</span>;
}

type SavedSmsUnlockCode = {
  code: string;
  masked: string;
  isMetered: boolean;
  valid: boolean | null;
  canSubmit: boolean | null;
  status?: string;
};
type SmsUnlockCodeStatus = {
  serviceEnabled: boolean;
  hasConfiguredCodes: boolean;
  configuredCount: number;
  availableCount: number;
  availableCodes: string[];
  hasMeteredCode: boolean;
  savedCodes?: SavedSmsUnlockCode[];
  envCount?: number;
  envAvailableCount?: number;
  updatedAt?: string | null;
  checkedAt: string;
  error?: string;
};
type Target = { groupId: string; accountEmail: string; groupName: string; availableSlots: number; subscriptionPlan?: string | null };
type Action = "二验码管理" | "账号操作" | "授权子号 RT" | "导入子号" | "加入家庭组" | "退出家庭组" | "接受邀请" | "批量二验";

const signInSteps: Record<string, string> = {
  email: "请在 AdsPower 确认 Google 邮箱并点击下一步。",
  password: "已进入密码页。请在 AdsPower 的 Google 页面输入密码并点击下一步。",
  verification: "请在 Google 页面完成身份验证。",
  consent: "请核对 Google 请求的权限，决定是否同意。",
  waiting: "请在 AdsPower 临时窗口完成 Google 登录和授权。",
};

export function Children({ advanced }: { advanced: () => void }) {
  const { refreshStats } = useConsole();
  const [rows, setRows] = useState<Child[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState("joined");
  const [scope, setScope] = useState("all");
  const [search, setSearch] = useState("");
  const [panel, setPanel] = useState<Action | null>(null);
  const [child, setChild] = useState<Child>();
  const [targets, setTargets] = useState<Target[]>([]);
  const [batchGroupId,setBatchGroupId]=useState("");
  const [preview,setPreview]=useState<{title:string;lines:string[];path:string;body:object}>();
  const [value, setValue] = useState("");
  const [smsUnlockCode, setSmsUnlockCode] = useState("");
  const [adsPath, setAdsPath] = useState("");
  const [remaining, setRemaining] = useState<number>();
  const [stage, setStage] = useState("waiting");
  const [saving, setSaving] = useState(false);
  const [session, setSession] = useState<{authUrl: string; loginId: string}>();
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [childAction,setChildAction]=useState("");
  async function childBatch(action:string){
    const chosen=targetsInView.filter(c=>selectedIds.includes(c.id));
    if(!chosen.length)return;
    setBusy(true);
    try {
      const leave=action==="leave";
      const path=leave?"tasks/batch":"agent-accounts/batch-family";
      const body=leave?{action,emails:chosen.map(c=>c.loginEmail),groupIds:[...new Set(chosen.flatMap(c=>c.memberships.filter(m=>m.status==="ACTIVE").map(m=>m.familyGroup.id)))]}:
        {action,ids:chosen.map(c=>c.id),groupId:batchGroupId};
      if(leave&&!body.groupIds?.length){toast.info("没有已加入家庭组的子号");return}
      const plan=await apiRequest<{revision:string;targets?:{email:string;mother:string}[];children?:(Child&{mother:string;oldMother?:string})[];mother?:string}>(path,{method:"POST",body});
      const lines=plan.targets?.map(t=>t.email+" · "+t.mother)??plan.children?.map(c=>c.loginEmail+"　"+(c.oldMother?c.oldMother+" → ":"→ ")+c.mother)??[];
      if(!lines.length){toast.info("没有符合条件的子号");return}
      setPreview({title:leave?"退出家庭组":action==="migrate"?"迁移子号":"加入家庭组",lines,path,body:{...body,revision:plan.revision}});
    }catch(e){toast.error(getErrorMessage(e))}finally{setBusy(false)}
  }
  async function submitPreview(){
    if(!preview||busy)return;
    setBusy(true);
    try{
      const r=await apiRequest<{total:number;failed:number|string[]}>(preview.path,{method:"POST",body:preview.body});
      setPreview(undefined);setBatchGroupId("");
      const missed=Array.isArray(r.failed)?r.failed.length:r.failed;
      if(missed)toast.error(`${missed} 项未能提交 ${Array.isArray(r.failed)?r.failed.join("、"):""}`);
      else toast.success(`已提交 ${r.total} 项，请在任务中心查看`);
      setSelectedIds([]);setChildAction("");await load();
    }catch(e){toast.error(getErrorMessage(e))}finally{setBusy(false)}
  }
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [codeStatus, setCodeStatus] = useState<SmsUnlockCodeStatus | null>(null);
  const [checkingCodes, setCheckingCodes] = useState(false);
  const [savingCodes, setSavingCodes] = useState(false);
  const [newCodesText, setNewCodesText] = useState("");
  const [batchCodesText, setBatchCodesText] = useState("");

  async function loadCodeStatus() {
    setCheckingCodes(true);
    try {
      setCodeStatus(await apiRequest<SmsUnlockCodeStatus>("agent-accounts/sms-unlock-status"));
    } catch {
      setCodeStatus(null);
      toast.error("无法读取二验码状态，请稍后刷新");
    } finally {
      setCheckingCodes(false);
    }
  }

  async function handleAddSavedCodes() {
    if (!newCodesText.trim() || savingCodes) return;
    setSavingCodes(true);
    try {
      const res = await apiRequest<SmsUnlockCodeStatus & { addedCount: number }>("agent-accounts/sms-unlock-codes", {
        method: "POST",
        body: { codes: newCodesText },
      });
      setCodeStatus(res);
      setNewCodesText("");
      toast.success(res.addedCount > 0 ? `已保存 ${res.addedCount} 个新激活码` : "这些激活码已在码库中");
    } catch (e) {
      toast.error(getErrorMessage(e));
    } finally {
      setSavingCodes(false);
    }
  }

  async function handleDeleteSavedCodes(body: { code?: string; codes?: string[]; clearAll?: boolean }, successMsg: string) {
    if (savingCodes) return;
    setSavingCodes(true);
    try {
      const res = await apiRequest<SmsUnlockCodeStatus & { removedCount: number }>("agent-accounts/sms-unlock-codes", {
        method: "DELETE",
        body,
      });
      setCodeStatus(res);
      toast.success(successMsg);
    } catch (e) {
      toast.error(getErrorMessage(e));
    } finally {
      setSavingCodes(false);
    }
  }

  async function load(initialQuery?: string) {
    setLoading(true);
    try {
      const loaded = await apiRequest<Child[]>("agent-accounts/memberships?includeArchived=true");
      setRows(loaded);
      if (initialQuery) {
        const q = initialQuery.trim().toLowerCase();
        const matchesRow = (r: Child) =>
          [r.loginEmail, ...r.memberships.map((m) => m.familyGroup.account.loginEmail)].some((em) =>
            em.toLowerCase().includes(q),
          );
        const hasActiveMatch = loaded.some((r) => !r.archivedAt && matchesRow(r));
        const hasArchivedMatch = loaded.some((r) => Boolean(r.archivedAt) && matchesRow(r));
        if (!hasActiveMatch && hasArchivedMatch) {
          setView("archive");
        }
      }
      setFailed(false);
    } catch (e) { setFailed(true); toast.error(getErrorMessage(e)); }
    finally { setLoading(false); }
  }
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const query = params.get("q") || params.get("mother");
    if (query) {
      setView("all");
      setSearch(query);
    }
    void load(query || undefined);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const pending = rows.some(
      row => (row.autoCheckAt && row.hasToken) || row.autoCheckNote === "检测中" || row.joinState || row.oauthState === "授权中" || row.verificationStatus === "UNLOCKING"
    );
    async function refresh() {
      if (document.hidden) return;
      try {
        const next = await apiRequest<Child[]>("agent-accounts/memberships?includeArchived=true");
        if (cancelled) return;
        setRows(next);
        const stillPending = next.some(
          row => (row.autoCheckAt && row.hasToken) || row.autoCheckNote === "检测中" || row.joinState || row.oauthState === "授权中" || row.verificationStatus === "UNLOCKING"
        );
        if (pending && !stillPending) {
          void refreshStats();
          void loadCodeStatus();
        }
      } catch { /* keep the last roster until the next refresh */ }
    }
    const timer = window.setInterval(refresh, pending ? 4000 : 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [rows, refreshStats]);

  async function open(action: Action, row?: Child) {
    setSession(undefined);
    setSmsUnlockCode("");
    setChild(row);
    setValue("");
    setPanel(action);
    if (action === "加入家庭组") {
      setTargets([]);
      setBusy(true);
      try { setTargets(await apiRequest<Target[]>("agent-accounts/mother-options")); }
      catch (e) { toast.error(getErrorMessage(e)); setPanel(null); }
      finally { setBusy(false); }
    }
  }
  useEffect(() => {
    if (!adsPath || session) return;
    let stopped = false;
    let timer: number;
    async function check() {
      try {
        const result = await apiRequest<{status: string; error?: string; stage?: string; remainingSeconds?: number}>(adsPath);
        if (stopped) return;
        setRemaining(result.remainingSeconds);
        setStage(result.stage || "waiting");
        setSaving(result.status === "saving");
        if (result.status === "saved") {
          setAdsPath("");
          setPanel(null);
          toast.success("邮箱已核对，子号 RT 已保存");
          void load();
          return;
        }
        if (result.status === "failed") {
          setAdsPath("");
          toast.error(result.error || "授权未完成");
          return;
        }
      } catch (error) {
        if (stopped) return;
        if (!(error instanceof TypeError)) {
          setAdsPath("");
          setSaving(false);
          toast.error(getErrorMessage(error));
          return;
        }
      }
      timer = window.setTimeout(check, 1800);
    }
    void check();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [adsPath, session]);

  async function exportTokensJson() {
    if (exporting || !exportIds.length) return;
    setExporting(true);
    try {
      const items = await apiRequest<Array<{ email: string; mother_email: string | null; refresh_token: string }>>("agent-accounts/export-tokens", {
        method: "POST", body: { ids: exportIds },
      });
      if (!items.length) {
        toast.info("所选子号没有可导出的 RT");
        return;
      }
      const text = JSON.stringify(items, null, 2) + "\n";
      const blob = new Blob([text], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
      a.href = url;
      a.download = `gfa-rt-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      const copied = await navigator.clipboard?.writeText(text).then(() => true, () => false);
      toast.success(`已导出所选子号中的 ${items.length} 个 RT${copied ? "，已复制" : "，未复制到剪贴板"}`);
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setExporting(false);
    }
  }

  async function copyToken(row: Child) {
    setRowBusyId(row.id);
    try {
      await copyChildRt(row.id, row.loginEmail);
      toast.success(`已复制 ${row.loginEmail} 的 RT JSON`);
    } catch (error) { toast.error(getErrorMessage(error)); }
    finally { setRowBusyId(null); }
  }

  async function uploadToRosetta(row: Child) {
    setRowBusyId(row.id);
    try {
      const result = await apiRequest<{
        added?: unknown[];
        updated?: unknown[];
        errors?: Array<{ error: string }>;
      }>("agent-accounts/upload-rosetta", {
        method: "POST",
        body: { ids: [row.id] },
      });
      if (result.errors?.length) {
        toast.error(result.errors[0].error || "上号 Rosetta 失败");
      } else {
        const verb = result.updated?.length ? "已更新" : "已上号";
        toast.success(`${row.loginEmail} ${verb}到 Rosetta 账号池`);
      }
    } catch (error) { toast.error(getErrorMessage(error)); }
    finally { setRowBusyId(null); }
  }

  async function authorizeWithWorker() {
    if (!child || busy || adsPath) return;
    setBusy(true);
    try {
      const code = smsUnlockCode.trim();
      await apiRequest<{ taskId: string }>(`agent-accounts/${child.id}/oauth`, {
        method: "POST",
        body: code ? { smsUnlockCode: code } : {},
      });
      toast.success("自动授权任务已提交，Worker 将自动登录并获取 RT");
      setPanel(null);
      setSmsUnlockCode("");
      await load();
    } catch (error) { toast.error(getErrorMessage(error)); }
    finally { setBusy(false); }
  }

  async function authorizeInAdsPower() {
    if (!child || busy || adsPath) return;
    setBusy(true);
    setSaving(false);
    setStage("waiting");
    setRemaining(undefined);
    try {
      const path = `agent-accounts/${child.id}/consent/adspower`;
      const { loginId } = await apiRequest<{loginId: string}>(path, { method: "POST" });
      setAdsPath(path + "/" + loginId);
    } catch (error) { toast.error(getErrorMessage(error)); }
    finally { setBusy(false); }
  }

  async function closePanel() {
    if (busy || saving) return;
    if (adsPath) {
      setBusy(true);
      try {
        const result = await apiRequest<{status: string}>(adsPath, { method: "DELETE" });
        if (result.status === "saving" || result.status === "saved") return;
        setAdsPath("");
      } catch (error) { toast.error(getErrorMessage(error)); return; }
      finally { setBusy(false); }
    }
    setPanel(null);
    setValue("");
    setSession(undefined);
  }

  async function authorize() {
    if (!child || busy) return;
    setBusy(true);
    try {
      const data = await apiRequest<{authUrl: string; loginId: string}>(`agent-accounts/${child.id}/consent`, { method: "POST" });
      setSession(data);
      window.open(data.authUrl, "_blank", "noopener,noreferrer");
    } catch (e) { toast.error(getErrorMessage(e)); }
    finally { setBusy(false); }
  }
  const match = child?.memberships[0];
  async function submit() {
    setBusy(true);
    try {
      if (panel === "授权子号 RT" && session && child) {
        try {
          await apiRequest(`agent-accounts/${child.id}/consent/finish`, {
            method: "POST", body: { loginId: session.loginId, callback: value.trim() },
          });
          toast.success("子号 RT 已保存");
        } finally { setSession(undefined); setValue(""); }
      } else if (panel === "导入子号") {
        const result = await apiRequest<{created:number; skipped:number; errors:string[];createdEmails?:string[]}>("agent-accounts/import", {
          method: "POST", body: { lines: value.split(/\r?\n/) },
        });
        toast.info(`已导入 ${result.created} 个，跳过 ${result.skipped} 个`);
        if (result.created) { setView("all"); setScope("all"); setSearch(""); setSelectedIds([]); }
        if (result.errors.length) { toast.error(result.errors[0]); await load(); return; }
      } else if (child) {
        if (panel === "退出家庭组" && match) {
          await apiRequest(`family-groups/${match.familyGroup.id}/remove-member`, {method:"POST",body:{memberEmail:match.email}});
        } else if (panel === "加入家庭组" && value) {
          await apiRequest(`agent-accounts/${child.id}/join`, {method:"POST",body:{groupId:value}});
        } else if (panel === "接受邀请" && match) {
          await apiRequest(`agent-accounts/${child.id}/accept-invite`, {method:"POST"});
        } else return;
        toast.success(panel === "退出家庭组" ? "退出任务已提交" : "进组任务已提交，接受邀请后将自动同步母号和子号。");
      }
      setPanel(null);
      setValue("");
      await load();
    } catch (e) { toast.error(getErrorMessage(e)); }
    finally { setBusy(false); }
  }
  function toggleSelect(id: string) {
    setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  }

  async function submitBatchSmsUnlock() {
    const targetIds = batchTargetRows.map(row => row.id);
    if (!targetIds.length) {
      toast.error("请选择已标记需二验的子号");
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest<{
        submitted: number;
        skipped: number;
        skippedAccounts?: Array<{ email: string; reason: string }>;
      }>("agent-accounts/batch-sms-unlock", {
        method: "POST",
        body: {
          ids: targetIds,
          ...(batchCodesText.trim() ? { smsUnlockCodes: batchCodesText.trim() } : {}),
        },
      });
      toast.success(
        `已提交 ${res.submitted} 个子号过二验${res.skipped ? `，跳过 ${res.skipped} 个` : ""}`
      );
      if (res.skippedAccounts?.length) {
        toast.info(res.skippedAccounts.map(s => `${s.email}: ${s.reason}`).join("；"));
      }
      setPanel(null);
      setBatchCodesText("");
      setSelectedIds([]);
      await Promise.all([load(), loadCodeStatus()]);
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const joined = (r: Child) => r.memberships.some(m => m.status === "ACTIVE");
  const invited = (r: Child) => !joined(r) && r.memberships.some(m => m.status === "PENDING");
  const activeRows = rows.filter(r => !r.archivedAt);
  const views = [
    { id: "joined", label: "已入组", items: activeRows.filter(joined) },
    { id: "invited", label: "待接受邀请", items: activeRows.filter(invited) },
    { id: "outside", label: "未匹配家庭组", items: activeRows.filter(r => !r.memberships.length) },
    { id: "all", label: "全部子号", items: activeRows },
    { id: "archive", label: "已归档", items: rows.filter(r => r.archivedAt) },
  ];
  function changeView(id: string) {
    setView(id);
    setScope("all");
    setSelectedIds([]);
    setChildAction("");
  }
  const inView = views.find(v => v.id === view)!.items;
  const needsVerification = (r: Child) => !r.banned && !r.archivedAt &&
    r.verificationStatus !== "UNLOCKING" && r.verificationReason !== "RESTRICTED_AGE" &&
    (r.health?.antigravity === "VERIFY" || (!r.health && r.verificationStatus === "NEEDS_VERIFICATION"));
  const untested = (r: Child) => !r.banned && !needsVerification(r) &&
    (!r.health || (r.health.google === "OK" && r.health.antigravity === "UNKNOWN"));
  const abnormal = (row:Child) => !untested(row) && !healthy(row);
  const filtered = inView.filter(row => {
    if (scope === "healthy" && !healthy(row)) return false;
    if (scope === "issues" && !abnormal(row)) return false;
    if (scope === "unchecked" && !untested(row)) return false;
    if (scope === "disabled" && row.health?.google!=="DISABLED" && row.health?.antigravity!=="DISABLED") return false;
    if (scope === "verify" && !needsVerification(row)) return false;
    if (scope === "token" && (row.hasToken || row.banned)) return false;
    if (scope === "failed" && row.verificationStatus !== "CHECK_FAILED" && row.verificationReason !== "RESTRICTED_AGE") return false;
    return [row.loginEmail, ...row.memberships.map(m => m.familyGroup.account.loginEmail)]
      .some(email => email.toLowerCase().includes(search.trim().toLowerCase()));
  });
  const [progress, setProgress] = useState("");
  function canCheck(row: Child) {
    return row.hasToken && !row.archivedAt && !row.banned && !row.isMother && row.verificationStatus !== "UNLOCKING";
  }
  const checkTargets = filtered.filter(row => selectedIds.includes(row.id) && canCheck(row));
  async function checkHealth(list: Child[]) {
    if (progress || !list.length) return;
    const emails = list.map(row => row.loginEmail).join("\n");
    if (!window.confirm(`确认通过代理检测以下 ${list.length} 个子号？\n每个账号向 Language Server 提交一条测试消息，可能消耗额度并触发账号风控。\n\n${emails}`)) return;
    if (panel === "账号操作") setPanel(null);
    let passed = 0;
    let completed = 0;
    const issues: string[] = [];
    try {
      for (const row of list) {
        setProgress(`检测中 ${completed + 1}/${list.length}`);
        const result = await apiRequest<{status:string;reason?:string;retained:boolean;stopBatch?:boolean}>("agent-accounts/check-verification", {
          method: "POST", body: { id: row.id, confirmGeneration: true },
        });
        completed++;
        if (result.status === "VERIFIED") passed++;
        else issues.push(row.loginEmail + " " + (result.reason || "未确认") + (result.retained ? "（未覆盖原记录）" : ""));
        if (result.stopBatch) break;
      }
      const summary = `正常 ${passed}，异常或未确认 ${issues.length}，未检测 ${list.length - completed}`;
      if (issues.length) toast.warning(summary, {description: issues.slice(0,3).join(" · ")});
      else toast.success(summary);
    } catch (e) {
      toast.error(`检测已中止，已完成 ${completed}/${list.length}。 ${getErrorMessage(e)}`);
    } finally {
      setProgress("");
      await load();
    }
  }
  const targetsInView = selectedIds.length ? filtered.filter(r => selectedIds.includes(r.id)) : filtered;
  const exportIds = filtered.filter(r => selectedIds.includes(r.id) && r.hasToken && !r.banned).map(r => r.id);
  const batchTargetRows = targetsInView.filter(needsVerification);
  const add = <Button onClick={() => open("导入子号")}><UserPlus />导入子号</Button>;
  return <section className="account-pool flex min-w-0 flex-1 flex-col gap-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold">子号管理</h1>
        <p className="mt-1 text-sm text-muted-foreground">新导入子号授权后、确认入组后自动通过代理实测。每次会向 Language Server 提交测试消息，可能消耗额度并触发账号风控。</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={() => { void loadCodeStatus(); void open("二验码管理"); }}>
          <KeyRound />二验码管理{codeStatus?.availableCount ? ` (${codeStatus.availableCount})` : ""}
        </Button>
        <Button variant="ghost" onClick={advanced}>高级工具</Button>
        <Button variant="outline" aria-label="刷新名单" onClick={() => void load()} disabled={loading}><RefreshCw /></Button>
        {!!rows.length && add}
      </div>
    </div>
    <Sheet open={!!preview} onOpenChange={open=>{if(!open&&!busy)setPreview(undefined)}}><SheetContent className="overflow-auto">
    <SheetHeader><SheetTitle>{preview?.title} · {preview?.lines.length} 个子号</SheetTitle><SheetDescription>请核对每个子号的家庭组。已提交给 Google 的变更无法自动撤回。</SheetDescription></SheetHeader>
    <ol className="divide-y px-5">{preview?.lines.map(line=><li className="break-all text-sm py-3" key={line}>{line}</li>)}</ol>
    <div className="flex gap-2 p-5"><Button disabled={busy} onClick={()=>void submitPreview()}>确认提交</Button><Button variant="outline" disabled={busy} onClick={()=>setPreview(undefined)}>返回修改</Button></div></SheetContent></Sheet>
    {loading ? <p>正在读取名单…</p> : failed ? <Button variant="outline" onClick={() => void load()}>重新加载名单</Button> :
      !rows.length ? <div className="flex flex-1 flex-col items-center justify-center gap-4 pb-[12vh]">
        <span className="rounded-2xl bg-accent p-5 text-accent-foreground"><Users className="size-9" /></span>
        <h2 className="text-xl font-semibold">添加第一个子号</h2>
        <p className="mb-2 text-sm text-muted-foreground">导入后可选择母号发送邀请，或查看已有家庭组。</p>{add}
      </div> : <div className="overflow-hidden rounded-xl border bg-background">
        <nav aria-label="家庭组归属" className="flex gap-5 overflow-x-auto border-b px-4">
          {views.map(v => <button key={v.id} type="button" aria-pressed={view === v.id}
            onClick={() => changeView(v.id)}
            className={"flex shrink-0 items-center gap-2 border-b-2 py-3 text-sm font-medium " +
              (view === v.id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
            {v.label}<span className="rounded-md bg-muted px-1.5 text-xs tabular-nums">{v.items.length}</span>
          </button>)}
        </nav>
        <div className="flex flex-wrap items-center gap-3 p-4">
          {view !== "archive" && <div className="flex flex-wrap items-center gap-1" role="group" aria-label="检测状态">
            {[
              { id: "all", label: "全部状态", count: inView.length },
              { id: "healthy", label: "上次正常", count: inView.filter(healthy).length },
              { id: "verify", label: "需二验", count: inView.filter(needsVerification).length },
              { id: "unchecked", label: "待确认", count: inView.filter(untested).length },
            ].map(item => <Button key={item.id} size="sm" variant={scope === item.id ? "secondary" : "ghost"}
              aria-pressed={scope === item.id} onClick={() => { setSelectedIds([]); setScope(item.id); }}>
              {item.label} <span className="tabular-nums text-muted-foreground">{item.count}</span>
            </Button>)}
            <select aria-label="更多状态" className="h-8 rounded-md border bg-background px-2 text-sm"
              value={["issues","disabled","token","failed"].includes(scope) ? scope : ""}
              onChange={e => { setSelectedIds([]); setScope(e.target.value || "all"); }}>
              <option value="">更多状态</option>
              <option value="issues">异常子号（{inView.filter(abnormal).length}）</option>
              <option value="disabled">服务已停用</option>
              <option value="token">待授权</option>
              <option value="failed">检测异常</option>
            </select>
          </div>}
          <Input className="w-full sm:ml-auto sm:w-60" placeholder="搜索子号或母号邮箱" value={search} onChange={e => { setSelectedIds([]); setSearch(e.target.value); }} />
        </div>
        {view !== "archive" && <div className="flex flex-wrap items-center gap-2 border-t bg-muted/30 px-4 py-2">
          <Button size="sm" variant="ghost" disabled={!filtered.some(r => !r.banned)} onClick={() => setSelectedIds(selectedIds.length ? [] : filtered.filter(r => !r.banned).map(r => r.id))}>
            {selectedIds.length ? `取消选择（${selectedIds.length}）` : "全选当前列表"}
          </Button>
          {!!selectedIds.length&&<>
            <Button size="sm" variant="outline" disabled={busy} onClick={()=>void childBatch("leave")}>批量退出</Button>
            <select aria-label="批量进组操作" className="h-8 rounded-md border bg-background px-2 text-sm" value={childAction} onChange={async e=>{
              setChildAction(e.target.value);setBatchGroupId("");setTargets([]);
              try{setTargets(await apiRequest<Target[]>("agent-accounts/mother-options"))}catch(err){toast.error(getErrorMessage(err))}
            }}><option value="">加入或迁移…</option><option value="join">批量加入</option><option value="migrate">批量迁移</option></select>
            {childAction&&<div className="flex w-full flex-wrap gap-3 items-center">
              <fieldset className="max-h-48 overflow-auto w-full border-y py-2"><legend className="px-1 text-sm">选择一个或多个目标母号，按空位自动分配</legend>
              {targets.map(t=><label key={t.groupId} className="flex gap-2 py-1.5 items-center text-sm"><input type="checkbox" checked={batchGroupId.split(",").includes(t.groupId)} onChange={e=>setBatchGroupId([...batchGroupId.split(",").filter(g=>g&&g!==t.groupId),...(e.target.checked?[t.groupId]:[])].join(","))}/><span className="break-all">{t.accountEmail}</span><span className="ml-auto shrink-0 text-muted-foreground">{t.availableSlots} 个空位</span></label>)}
              {!targets.length&&<p className="text-sm">没有可用的目标组</p>}</fieldset>
              <Button size="sm" disabled={!batchGroupId||busy} onClick={()=>void childBatch(childAction)}>预览分配名单</Button></div>}
          </>}
          <Button size="sm" variant="outline" disabled={!!progress || !checkTargets.length} onClick={() => void checkHealth(checkTargets)}>
            <RefreshCw />{progress || `检测所选（${checkTargets.length}）`}
          </Button>
          <Button size="sm" variant="outline" disabled={exporting || !exportIds.length} onClick={() => void exportTokensJson()}>
            <Download className="size-4" />{exporting ? "导出中…" : `导出所选 RT（${exportIds.length}）`}
          </Button>
          {selectedIds.length > exportIds.length && <span className="text-xs text-muted-foreground">
            已排除 {selectedIds.length - exportIds.length} 个无 RT、停用或不在当前列表的子号
          </span>}
          <Button size="sm" variant="outline" disabled={!batchTargetRows.length} onClick={() => { void loadCodeStatus(); void open("批量二验"); }}>
            <ShieldAlert />处理需二验账号（{batchTargetRows.length}）
          </Button>
        </div>}
        <div className="hidden border-t px-4 py-2 text-xs text-muted-foreground md:grid md:grid-cols-[1.75rem_1fr_1fr_14rem]"><span /><span>子号与授权</span><span>所属母号与家庭组</span><span className="text-right">操作</span></div>
        {filtered.map(row => {
          const m = row.memberships.find(item => item.status === "ACTIVE") ?? row.memberships[0];
          const conflict = row.memberships.length > 1;
          const blocked = row.isMother || row.banned || conflict || (row.health?.blocked && m?.status!=="ACTIVE");
          const action = !m ? "加入家庭组" : m.status === "ACTIVE" ? "退出家庭组" : "接受邀请";
          const checked = selectedIds.includes(row.id);
          const taskId = row.lastTaskId || row.lastTask?.id;
          const progressUrl = taskId ? taskHref(taskId) : "/console/tasks?q=" + encodeURIComponent(row.loginEmail);
          return <div key={row.id} className="grid items-center gap-3 border-t p-4 text-sm md:grid-cols-[1rem_minmax(0,1fr)_minmax(0,1fr)_14rem]">
            <input
              type="checkbox"
              className="size-4 cursor-pointer accent-primary"
              aria-label={`选择 ${row.loginEmail}`}
              disabled={row.banned || !!row.archivedAt}
              checked={checked}
              onChange={() => toggleSelect(row.id)}
            />
            <div className="min-w-0"><div className="break-all font-medium">{row.loginEmail}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">
                  {row.hasToken ? "已关联 RT" : "无 RT"}
                  {row.oauthState ? ` · ${row.oauthState}` : ""}
                </span>
                {row.banned && <span className="text-destructive">已手动停用</span>}
                {row.health ? <>
                  <HealthBadge name="Google" code={row.health.google}/>
                  <HealthBadge name="Antigravity" code={row.health.antigravity}/>
                  <TierBadge health={row.health} member={conflict ? undefined : m} />
                </> : <span className="text-muted-foreground">待确认 · 未检测</span>}
                {row.verificationStatus==="UNLOCKING" && <span>二验中…</span>}
              </div>
              {(row.autoCheckAt || row.autoCheckNote) && <p className="mt-1 text-xs text-amber-700">
                {row.autoCheckAt ? (row.hasToken ? "等待自动实测" : "等待 RT 授权后自动实测") : row.autoCheckNote}
              </p>}
              {row.health && <p className="mt-1 text-xs text-muted-foreground">上次检测 {new Date(row.health.checkedAt).toLocaleString("zh-CN")}</p>}
              {row.health?.reason && row.health.reason!=="VALIDATION_REQUIRED" && <p className="mt-0.5 break-all text-xs text-muted-foreground">
                {row.health.reason==="RESTRICTED_AGE"?"年龄限制，请人工核对":row.health.reason}</p>}
              {row.oauthError && row.oauthState !== "授权中" && (
                <p className="mt-0.5 break-all text-xs text-destructive" title={row.oauthError}>
                  {row.oauthError.slice(0, 80)}
                </p>
              )}
            </div>
            <div className="min-w-0 space-y-2">
              {conflict && <p className="text-xs text-amber-700">多条记录，需核对</p>}
              {!m && <p>{row.joinState ? "等待母号确认" : "未匹配到家庭组"}</p>}
              {row.memberships.map(({familyGroup: group, status}, index) => (
                <div key={group.id || index} className="space-y-1.5">
                  <CopyLabel label="母号邮箱" value={group.account.loginEmail} />
                  <MotherBadges account={group.account} slots={group.availableSlots} />
                  <p className="text-xs text-muted-foreground">{status === "ACTIVE" ? "已加入" : "待接受"} · <CopyLabel label="家庭组名称" value={group.groupName} /> · {group.lastSyncedAt ? new Date(group.lastSyncedAt).toLocaleString() : "尚未同步"}</p>
                  <div className="flex gap-3">
                    <button className={familyLink} onClick={() => { changeView("all"); setSearch(group.account.loginEmail); }}>同组子号</button>
                    <a className={familyLink} href={accountHref(group.account.loginEmail)}>查看母号</a>
                  </div>
                </div>
              ))}
              {(row.joinState || row.oauthState || taskId) && <a className={familyLink} href={progressUrl}>
                {[row.joinState || row.oauthState || (row.lastTask && taskStates[row.lastTask.status]), "查看任务进度"].filter(Boolean).join(" · ")}
              </a>}
            </div>
            <div className="flex flex-wrap items-center gap-2 md:justify-end">
              {row.archivedAt ? <span className="text-muted-foreground">已归档 · {new Date(row.archivedAt).toLocaleDateString("zh-CN")}</span> : <>
              {row.hasToken ? <Button variant="ghost" onClick={() => open("账号操作", row)}>更多操作</Button> :
                !row.banned && <Button variant="ghost" disabled={row.oauthState === "授权中"} onClick={() => open("授权子号 RT", row)}>{row.oauthState === "授权中" ? "授权中…" : "授权 RT"}</Button>}
            {row.joinState ? null : blocked ? <span>{row.isMother ? "已登记为母号" : row.banned ? "已停用" : "需人工核对"}</span> :
              <Button variant="outline" onClick={() => open(action, row)}>{action}</Button>}</>}
            </div>
          </div>;
        })}
        {view !== "archive" && search.trim() && rows.some(r => r.archivedAt && r.loginEmail.toLowerCase() === search.trim().toLowerCase()) &&
          <button className="w-full border-t p-4 text-sm underline" onClick={() => {changeView("archive");setSearch(search);}}>此子号已归档，查看归档记录</button>}
        {!filtered.length && <p className="p-6 text-center text-sm text-muted-foreground">没有符合条件的子号。<button className="underline" onClick={()=>{changeView("all")}}>查看全部子号</button></p>}
      </div>}
    <Sheet open={!!panel} onOpenChange={next => { if (!next) void closePanel(); }}>
      <SheetContent className="account-pool overflow-y-auto">
        <SheetHeader><SheetTitle>{panel}</SheetTitle><SheetDescription>
          {panel === "导入子号"
            ? "导入后请授权 RT，授权完成即自动实测。"
            : panel === "二验码管理" ? "直接维护服务端二验激活码，保存后批量二验与 Worker 自动二验均立即可用。"
            : panel === "批量二验"
              ? `将向外部二验服务提交以下 ${batchTargetRows.length} 个账号的邮箱、密码和已保存的登录验证器密钥。请核对名单后再提交。`
              : child?.loginEmail}
        </SheetDescription></SheetHeader>
        <div className="space-y-4 px-4 pb-4 text-sm">
          {panel === "账号操作" && child ? <div className="grid gap-3">
            {canCheck(child) && <Button variant="outline" disabled={!!progress} onClick={() => void checkHealth([child])}>检测 Google 和 Antigravity</Button>}
            <Button variant="outline" disabled={!!rowBusyId} onClick={() => void copyToken(child)}>复制 RT JSON</Button>
            <Button variant="outline" disabled={!!rowBusyId} onClick={() => void uploadToRosetta(child)}>上号 Rosetta</Button>
            {!child.banned && <>
              <Button variant="outline" disabled={child.oauthState === "授权中"} onClick={() => open("授权子号 RT", child)}>重新授权 RT</Button>
            </>}
          </div> : panel === "二验码管理" ? <div className="space-y-4">
            <div className="rounded-lg border p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">当前可用状态</span>
                <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={checkingCodes || savingCodes} onClick={() => void loadCodeStatus()}>
                  <RefreshCw className={`h-3 w-3 ${checkingCodes ? "animate-spin" : ""}`} />刷新检测
                </Button>
              </div>
              <p className="text-muted-foreground">
                {checkingCodes ? "正在通过代理校验激活码…" : !codeStatus
                  ? "点击刷新检测查看可用数量"
                  : codeStatus.error
                    ? `校验失败：${codeStatus.error}`
                    : codeStatus.availableCount > 0
                      ? `共可用 ${codeStatus.availableCount} / ${codeStatus.configuredCount} 个${codeStatus.hasMeteredCode ? "（含计次码）" : ""}`
                      : codeStatus.configuredCount > 0
                        ? `已配置 ${codeStatus.configuredCount} 个，但当前均已用完或无效`
                        : "尚未配置二验激活码，请在下方添加"}
              </p>
              {Boolean(codeStatus?.envCount) && (
                <p className="text-muted-foreground">
                  环境变量默认码：{codeStatus?.envCount} 个（可用 {codeStatus?.envAvailableCount ?? 0} 个）
                </p>
              )}
            </div>

            <div className="space-y-2">
              <label className="font-medium text-xs" htmlFor="manage-sms-codes">批量添加激活码（每行一个，或逗号/空格分隔）</label>
              <Textarea
                id="manage-sms-codes"
                className="min-h-24 font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
                placeholder={"GUNLOCKSMS-XXXXXXXXXXXXXXXX\nGUNLOCKBILL-XXXXXXXXXXXXXXXX"}
                value={newCodesText}
                onChange={e => setNewCodesText(e.target.value)}
                disabled={savingCodes}
              />
              <Button className="w-full" disabled={savingCodes || !newCodesText.trim()} onClick={() => void handleAddSavedCodes()}>
                {savingCodes ? "正在保存并校验…" : "保存激活码"}
              </Button>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-xs">已保存激活码（{codeStatus?.savedCodes?.length ?? 0} 个）</span>
                <div className="flex items-center gap-1.5">
                  {Boolean(codeStatus?.savedCodes?.some(c => c.canSubmit === false)) && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 px-2 text-xs"
                      disabled={savingCodes}
                      onClick={() => {
                        const invalid = (codeStatus?.savedCodes ?? []).filter(c => c.canSubmit === false).map(c => c.code);
                        if (invalid.length) void handleDeleteSavedCodes({ codes: invalid }, `已清理 ${invalid.length} 个失效激活码`);
                      }}
                    >
                      清理失效码
                    </Button>
                  )}
                  {Boolean(codeStatus?.savedCodes?.length) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs text-destructive"
                      disabled={savingCodes}
                      onClick={() => {
                        if (window.confirm("确认清空所有在页面保存的二验激活码？")) {
                          void handleDeleteSavedCodes({ clearAll: true }, "已清空保存的激活码");
                        }
                      }}
                    >
                      清空
                    </Button>
                  )}
                </div>
              </div>
              {codeStatus?.savedCodes?.length ? (
                <ul className="max-h-64 divide-y overflow-y-auto rounded-lg border text-xs">
                  {codeStatus.savedCodes.map((item) => (
                    <li key={item.code} className="flex items-center gap-2 px-2.5 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono">{item.masked}</div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span>{item.isMetered ? "计次码" : "单次码"}</span>
                          <span>·</span>
                          <span className={item.canSubmit === true ? "text-emerald-600 dark:text-emerald-400" : item.canSubmit === false ? "text-destructive" : ""}>
                            {item.canSubmit === true ? "可用" : item.canSubmit === false ? "已用完/无效" : "未校验"}
                          </span>
                        </div>
                      </div>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7 shrink-0"
                        title="复制激活码"
                        onClick={async () => {
                          try { await navigator.clipboard.writeText(item.code); toast.success("已复制激活码"); }
                          catch { toast.error("复制失败"); }
                        }}
                      >
                        <Copy className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7 shrink-0 text-destructive"
                        title="删除激活码"
                        disabled={savingCodes}
                        onClick={() => void handleDeleteSavedCodes({ code: item.code }, "已删除激活码")}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">
                  暂无在页面保存的激活码
                </p>
              )}
            </div>
          </div> : panel === "批量二验" ? <div className="space-y-4">
            <div className="rounded-lg border p-3 text-xs">
              <div className="font-medium">默认二验码状态</div>
              <p className="mt-1 text-muted-foreground">
                {checkingCodes ? "正在检查…" : !codeStatus || codeStatus.error
                  ? "无法确认可用数量，请刷新重试"
                  : codeStatus.availableCount > 0
                    ? `可用 ${codeStatus.availableCount} 个（${codeStatus.availableCodes.join("、")}）${codeStatus.hasMeteredCode ? "，含计次码" : ""}`
                    : codeStatus.hasConfiguredCodes
                      ? `已配置 ${codeStatus.configuredCount} 个但当前均不可用，请在下方粘贴新的激活码`
                      : "未配置默认激活码，请在下方粘贴激活码"}
              </p>
            </div>
            <Button size="sm" variant="outline" disabled={checkingCodes} onClick={() => void loadCodeStatus()}>刷新默认码状态</Button>
            {panel === "批量二验" && <div className="space-y-1.5">
              <div className="font-medium">待二验子号（{batchTargetRows.length} 个）</div>
              {batchTargetRows.length ? (
                <ul className="max-h-40 space-y-1 overflow-y-auto rounded-lg border p-2.5 text-xs">
                  {batchTargetRows.map(r => (
                    <li key={r.id} className="flex items-center justify-between gap-2">
                      <span className="break-all">{r.loginEmail}</span>
                      <span className="shrink-0 text-muted-foreground">
                        {r.verificationStatus === "NEEDS_VERIFICATION" ? "需二验" : r.verificationStatus === "VERIFIED" ? "未要求二验" : "未检测"}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">
                  当前没有选中子号，也没有标记为「需二验」的子号。
                </p>
              )}
            </div>}
            <div className="space-y-1.5">
              <label className="font-medium" htmlFor="batch-sms-codes">临时二验激活码（可选，每行一个或逗号分隔）</label>
              <Textarea
                id="batch-sms-codes"
                className="min-h-24 font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
                placeholder={"GUNLOCKSMS-XXXXXXXXXXXXXXXX\nGUNLOCKBILL-XXXXXXXXXXXXXXXX"}
                value={batchCodesText}
                onChange={e => setBatchCodesText(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">仅保留在当前页面，批量提交成功或离开页面后清空。临时码和默认码合并使用，优先消耗单次码。</p>
            </div>
            <Button
              className="w-full"
              disabled={busy || batchTargetRows.length === 0}
              onClick={() => void submitBatchSmsUnlock()}
            >
              {busy ? "正在提交…" : `开始批量二验（${batchTargetRows.length} 个）`}
            </Button>
          </div> : panel === "授权子号 RT" ? <>
            <p>请在 Google 核对上方邮箱和 Antigravity 请求的个人资料、邮箱及 Google Cloud 权限。确认后，GFA 将在本机保存刷新令牌（RT）并替换原 RT。</p>
            {adsPath && !session ? <>
              <p role="status">{saving ? "正在核对邮箱并保存 RT…" : (signInSteps[stage] || signInSteps.waiting)}</p>
              <p className="text-muted-foreground">确认后自动保存，无需复制地址。{!saving && remaining !== undefined && `剩余 ${Math.floor(remaining / 60)} 分 ${remaining % 60} 秒。`}</p>
              <Button variant="outline" disabled={busy || saving} onClick={closePanel}>取消授权并关闭临时环境</Button>
            </> : !session ? <div className="space-y-3">
              {child?.hasPassword !== false && (
                <div className="space-y-2">
                  <Input
                    autoComplete="off"
                    spellCheck={false}
                    aria-label="二验激活码"
                    placeholder="二验激活码（可选，如 GUNLOCKSMS-... / GUNLOCKBILL-...，留空用默认配置）"
                    value={smsUnlockCode}
                    onChange={e => setSmsUnlockCode(e.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">自动授权遇到验证时可能消耗默认码，并将邮箱、密码和验证器密钥发给外部二验服务。</p>
                  <Button className="w-full" disabled={busy} onClick={authorizeWithWorker}>
                    {busy ? "正在提交…" : "自动授权 RT（Worker）"}
                  </Button>
                </div>
              )}
              <details className="border-t pt-3">
                <summary className="cursor-pointer text-xs text-muted-foreground">手动兜底（无密码或遇到图形验证码时使用）</summary>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button variant="outline" disabled={busy} onClick={authorizeInAdsPower}>{busy ? "正在启动…" : "在 AdsPower 中授权"}</Button>
                  <Button variant="outline" disabled={busy} onClick={authorize}>手动授权</Button>
                </div>
              </details>
            </div> : <>
              <a className="block underline" href={session.authUrl} target="_blank" rel="noopener noreferrer">重新打开 Google 授权页</a>
              <p>授权后，复制浏览器地址栏中以 http://localhost:1456/auth/callback 开头的完整地址。即使页面无法打开也可以复制。仅粘贴在此处。</p>
              <Input type="password" autoComplete="off" aria-label="本机回调地址" placeholder="粘贴完整回调地址" value={value} onChange={e => setValue(e.target.value)} />
              <Button disabled={busy || !value.trim()} onClick={submit}>核对邮箱并保存 RT</Button>
            </>}
          </> : panel === "导入子号" ? <>
            <QuickImport role="子号" done={() => { setPanel(null); void load(); }} />
            <details className="border-t pt-4">
              <summary className="cursor-pointer font-medium">批量导入</summary>
              <p className="my-3 text-muted-foreground">格式同上，每行一个账号。</p>
              <Textarea aria-label="子号列表" className="min-h-52" autoComplete="off" spellCheck={false} value={value} onChange={e => setValue(e.target.value)} />
              <Button className="mt-3" disabled={busy || !value.trim()} onClick={submit}>批量导入子号</Button>
            </details>
          </> :
            panel === "退出家庭组" ? <p>由母号 {match?.familyGroup.account.loginEmail} 移除此子号。退出后会失去该家庭组的共享权益。</p> :
            <>
              {panel === "加入家庭组" ? targets.length ? targets.map(t => <label key={t.groupId} className="flex cursor-pointer items-center gap-3 rounded-lg border p-3 has-checked:border-primary">
                <input type="radio" name="target" checked={value === t.groupId} onChange={() => setValue(t.groupId)} />
                <span className="break-all">
                  {t.accountEmail}<br/>
                  {t.groupName}{t.subscriptionPlan ? ` · ${t.subscriptionPlan}` : ""} · 剩余 {t.availableSlots} 个空位
                </span>
              </label>) : <p>{busy ? "正在加载…" : "暂无可用家庭组，请先对齐母号状态。"}</p> : <p>当前待接受的邀请来自 {match?.familyGroup.account.loginEmail}</p>}
              <p className="text-muted-foreground">子号会自动接受邀请。如果子号管理着空家庭组，原组可能自动解散。请确认没有其他邀请。</p>
            </>}
          {panel !== "导入子号" && panel !== "授权子号 RT" && panel !== "批量二验" && <Button disabled={busy || (panel === "加入家庭组" && !value.trim())} onClick={submit}>确认{panel}</Button>}
        </div>
      </SheetContent>
    </Sheet>
  </section>;
}
