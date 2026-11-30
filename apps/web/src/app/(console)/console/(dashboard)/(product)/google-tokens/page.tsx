"use client";

import { useCallback, useEffect, useState } from "react";
import { ClipboardIcon, DownloadIcon, EyeIcon, EyeOffIcon, KeyRoundIcon, RefreshCwIcon } from "lucide-react";
import { toast } from "sonner";
import type { GoogleTokenProfile, GoogleTokenResult } from "@gfa/shared";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { apiRequest, getErrorMessage } from "@/lib/console/client-api";

type Profile = { profile: GoogleTokenProfile; label: string; available: boolean; readyForExchange?: boolean; error?: string; scope?: string };
type Task = {
  taskId: string; status: string; email: string; profileId?: string; error?: string;
  result?: GoogleTokenResult;
  logs: { level: string; message: string; createdAt: string }[];
};
const TASK_KEY = "console.google-token.task";
const ACTIVE = new Set(["PENDING", "RUNNING", "FAILED_RETRYABLE"]);
const STATUS: Record<string, string> = {
  PENDING: "等待浏览器", RUNNING: "登录授权中", SUCCESS: "已获取 token",
  FAILED_RETRYABLE: "等待重试", FAILED_FINAL: "获取失败", MANUAL_REVIEW: "需要人工处理", CANCELLED: "已取消",
};

export default function GoogleTokensPage() {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [configError, setConfigError] = useState("");
  const [oauthProfile, setOauthProfile] = useState<GoogleTokenProfile>("chrome-dice");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [recoveryEmail, setRecoveryEmail] = useState("");
  const [totpSecret, setTotpSecret] = useState("");
  const [profileId, setProfileId] = useState("");
  const [taskId, setTaskId] = useState("");
  const [task, setTask] = useState<Task | null>(null);
  const [starting, setStarting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [pollError, setPollError] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const active = starting || Boolean(taskId && (!task || ACTIVE.has(task.status)));
  const selectedProfile = profiles.find((profile) => profile.profile === oauthProfile);
  const diagnostic = oauthProfile === "chrome-dice" && selectedProfile?.readyForExchange === false;

  useEffect(() => {
    let disposed = false;
    apiRequest<{ profiles: Profile[] }>("google-tokens/config")
      .then((data) => {
        if (disposed) return;
        setProfiles(data.profiles);
        setOauthProfile((current) => data.profiles.some((profile) => profile.profile === current) ? current : data.profiles.find((profile) => profile.available)?.profile || current);
      })
      .catch((error) => { if (!disposed) setConfigError(getErrorMessage(error)); });
    // Only the opaque task id is retained; passwords and tokens stay out of browser storage.
    try { setTaskId(sessionStorage.getItem(TASK_KEY) || ""); } catch { /* Storage may be disabled. */ }
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    if (!taskId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const data = await apiRequest<Task>(`google-tokens/${encodeURIComponent(taskId)}`);
        if (disposed) return;
        setTask(data);
        setPollError("");
        if (ACTIVE.has(data.status)) timer = setTimeout(poll, 2500);
      } catch (error) {
        if (disposed) return;
        setPollError(getErrorMessage(error));
        timer = setTimeout(poll, 8000);
      }
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [taskId]);

  useEffect(() => {
    if (!task?.result) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [task?.result]);

  function rememberTask(id: string) {
    try { if (id) sessionStorage.setItem(TASK_KEY, id); else sessionStorage.removeItem(TASK_KEY); } catch { /* Optional resume. */ }
  }

  async function start(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active || !selectedProfile?.available) return;
    setStarting(true);
    try {
      const data = await apiRequest<{ taskId: string; reused: boolean }>("google-tokens/start", {
        method: "POST", body: { email: email.trim(), password, recoveryEmail: recoveryEmail.trim() || undefined, totpSecret: totpSecret.trim() || undefined, profileId: profileId.trim() || undefined, oauthProfile },
      });
      if (!data.taskId) throw new Error("启动接口未返回 taskId");
      setTask(null);
      setRevealed(false);
      setPollError("");
      setTaskId(data.taskId);
      rememberTask(data.taskId);
      setPassword("");
      setTotpSecret("");
      toast.success(data.reused ? "已接续当前任务" : "取令牌任务已提交");
    } catch (error) { toast.error(getErrorMessage(error)); }
    finally { setStarting(false); }
  }

  async function refresh() {
    if (!taskId || refreshing) return;
    setRefreshing(true);
    try {
      const data = await apiRequest<Task>(`google-tokens/${encodeURIComponent(taskId)}/refresh`, { method: "POST" });
      setTask(data);
      toast.success("Access token 已刷新");
    } catch (error) { toast.error(getErrorMessage(error)); }
    finally { setRefreshing(false); }
  }

  const copy = useCallback(async (value: string) => {
    try { await navigator.clipboard.writeText(value); toast.success("Token 已复制"); }
    catch { toast.error("复制失败，请显示 token 后手动复制"); }
  }, []);

  async function exportRt() {
    if (!taskId || exporting) return;
    setExporting(true);
    try {
      const rows = await apiRequest<{ email: string; refresh_token: string; aux_email: string }[]>("google-tokens/export", { method: "POST", body: { taskIds: [taskId] } });
      const url = URL.createObjectURL(new Blob([JSON.stringify(rows, null, 2)], { type: "application/json" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "google-refresh-tokens.json";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success("RT JSON 已导出");
    } catch (error) { toast.error(getErrorMessage(error)); }
    finally { setExporting(false); }
  }

  const result = task?.result;
  const seconds = result ? Math.max(0, Math.floor((result.expires_at - now) / 1000)) : 0;

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Google RT 获取</h1>
        <p className="max-w-prose text-sm text-muted-foreground">验证浏览器登录、获取标准 refresh token，并导出账号 JSON。</p>
      </header>

      <Alert>
        <KeyRoundIcon />
        <AlertTitle>先验证单账号 RT</AlertTitle>
        <AlertDescription>Chrome 模式核对账号并验证 RT 能否续取 AT。能否用于你的上号工具，需要在目标工具实测；其他 OAuth 配置的 RT 不会混入账号导出。</AlertDescription>
      </Alert>
      {configError && <Alert variant="destructive"><AlertTitle>无法读取授权配置</AlertTitle><AlertDescription>{configError}</AlertDescription></Alert>}

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <form onSubmit={start}>
          <Card>
            <CardHeader><CardTitle>发起 Google 授权</CardTitle><CardDescription>Worker 需要连接可用的 AdsPower。遇到验证码时，可在对应浏览器窗口继续处理。</CardDescription></CardHeader>
            <CardContent>
              <FieldGroup>
                <Field>
                  <FieldLabel id="oauth-profile-label">授权配置</FieldLabel>
                  {profiles.length ? <ToggleGroup className="flex-wrap" aria-labelledby="oauth-profile-label" variant="outline" value={[oauthProfile]} disabled={active} onValueChange={(values) => { if (values[0]) setOauthProfile(values[0] as GoogleTokenProfile); }}>
                    {profiles.map((profile) => <ToggleGroupItem key={profile.profile} value={profile.profile} disabled={!profile.available}>{profile.label}</ToggleGroupItem>)}
                  </ToggleGroup> : <Skeleton className="h-9 w-56" />}
                  <FieldDescription>{selectedProfile?.scope || "读取授权配置中…"}</FieldDescription>
                  {oauthProfile === "chrome-dice" && <FieldDescription>{diagnostic ? "当前仅检测浏览器支持情况。尚未配置浏览器客户端，不会获取或导出 RT。" : "获取并续取标准 RT；若浏览器不支持或凭证绑定设备，任务会说明原因。"}</FieldDescription>}
                  {selectedProfile?.error && <FieldDescription>{selectedProfile.error}</FieldDescription>}
                  {profiles.find((profile) => profile.profile === "custom" && !profile.available)?.error && <FieldDescription>自定义配置尚不可用，可按部署文档设置 GOOGLE_TOKEN_CLIENT_ID。</FieldDescription>}
                </Field>
                <Field>
                  <FieldLabel htmlFor="google-email">Google 邮箱</FieldLabel>
                  <Input id="google-email" type="email" required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} disabled={active} autoComplete="off" placeholder="you@gmail.com" />
                </Field>
                <Field>
                  <FieldLabel htmlFor="google-password">Google 密码</FieldLabel>
                  <Input id="google-password" type="password" maxLength={1024} value={password} onChange={(event) => setPassword(event.target.value)} disabled={active} autoComplete="off" placeholder="已登录该账号的浏览器可留空" />
                  <FieldDescription>提交后清空密码与 TOTP 输入框。</FieldDescription>
                </Field>
                <details>
                  <summary className="cursor-pointer text-sm font-medium">验证信息与浏览器（可选）</summary>
                  <FieldGroup className="mt-4">
                    <Field><FieldLabel htmlFor="google-recovery">恢复邮箱</FieldLabel><Input id="google-recovery" type="email" value={recoveryEmail} onChange={(event) => setRecoveryEmail(event.target.value)} disabled={active} autoComplete="off" /></Field>
                    <Field><FieldLabel htmlFor="google-totp">TOTP 密钥</FieldLabel><Input id="google-totp" type="password" maxLength={256} value={totpSecret} onChange={(event) => setTotpSecret(event.target.value)} disabled={active} autoComplete="off" /><FieldDescription>填写验证器密钥，而非当前的六位验证码。</FieldDescription></Field>
                    <Field><FieldLabel htmlFor="google-profile">AdsPower Profile ID</FieldLabel><Input id="google-profile" maxLength={100} value={profileId} onChange={(event) => setProfileId(event.target.value)} disabled={active} placeholder="留空时从浏览器池分配" /></Field>
                  </FieldGroup>
                </details>
              </FieldGroup>
            </CardContent>
            <CardFooter><Button type="submit" disabled={active || !email.trim() || !selectedProfile?.available}>{active ? <Spinner data-icon="inline-start" /> : <KeyRoundIcon data-icon="inline-start" />}{active ? "任务处理中" : diagnostic ? "检测浏览器 RT 支持" : oauthProfile === "chrome-dice" ? "登录并获取 RT" : "登录并获取 token"}</Button></CardFooter>
          </Card>
        </form>

        <section className="flex min-w-0 flex-col gap-4" aria-label="取令牌任务">
          <Card>
            <CardHeader><CardTitle>任务与结果</CardTitle><CardDescription>{task ? task.email : "提交账号后，在这里查看登录进度和授权结果。"}</CardDescription></CardHeader>
            <CardContent className="flex min-w-0 flex-col gap-4">
              {!taskId && <p className="text-sm text-muted-foreground">等待发起授权。账号已有登录态时，可指定对应的 AdsPower 浏览器。</p>}
              {taskId && <div className="flex flex-wrap items-center gap-2" role="status"><Badge variant={task?.status === "FAILED_FINAL" ? "destructive" : "secondary"}>{task ? STATUS[task.status] || task.status : "读取任务中"}</Badge>{active && <Spinner />}<span className="break-all font-mono text-xs text-muted-foreground">{taskId}</span></div>}
              {task?.profileId && <p className="text-sm">浏览器：<span className="font-mono">{task.profileId}</span></p>}
              {active && <p className="text-sm text-muted-foreground">请保持 AdsPower 可用；若 Google 提示验证，请在浏览器窗口完成，任务会在等待期内继续。</p>}
              {pollError && <Alert variant="destructive"><AlertTitle>进度读取失败，将自动重试</AlertTitle><AlertDescription>{pollError}</AlertDescription></Alert>}
              {task?.error && <Alert variant="destructive"><AlertTitle>{task.status === "MANUAL_REVIEW" ? "请处理浏览器中的验证" : "任务未完成"}</AlertTitle><AlertDescription>{task.error}{task.status === "MANUAL_REVIEW" && " 完成处理并关闭该浏览器后，重新发起取令牌。"}</AlertDescription></Alert>}
              {result && <>
                <Separator />
                {result.profile === "chrome-dice" && <>
                  <p className="text-sm">RT 续取：{result.refresh_verified_at ? "已核验" : "待核验"} · 上号兼容性：待目标工具验证</p>
                  <Button type="button" variant="outline" disabled={exporting || refreshing || !result.refresh_token || !result.refresh_verified_at} onClick={() => void exportRt()}>{exporting ? <Spinner data-icon="inline-start" /> : <DownloadIcon data-icon="inline-start" />}导出 RT JSON</Button>
                </>}
                <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-sm font-medium">{seconds > 0 ? `剩余 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : "Access token 已过期"}</p><Button type="button" size="sm" variant="outline" disabled={refreshing || !result.refresh_token} onClick={() => void refresh()}>{refreshing ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}刷新 token</Button></div>
                <p className="text-sm text-muted-foreground">到期时间：{new Date(result.expires_at).toLocaleString()} · 邮箱已核验</p>
                <Button type="button" size="sm" variant="ghost" onClick={() => setRevealed((value) => !value)}>{revealed ? <EyeOffIcon data-icon="inline-start" /> : <EyeIcon data-icon="inline-start" />}{revealed ? "隐藏 token" : "显示 token"}</Button>
                <FieldGroup>
                  {(["access_token", "refresh_token"] as const).map((key) => <Field key={key}>
                    <FieldLabel htmlFor={key}>{key === "access_token" ? "Access token" : "Refresh token"}</FieldLabel>
                    <Input id={key} type={revealed ? "text" : "password"} readOnly value={result[key]} autoComplete="off" />
                    <Button type="button" variant="outline" size="sm" disabled={!result[key] || (key === "access_token" && seconds === 0)} onClick={() => void copy(result[key])}><ClipboardIcon data-icon="inline-start" />复制 {key === "access_token" ? "access token" : "refresh token"}</Button>
                  </Field>)}
                </FieldGroup>
                {!result.refresh_token && <p className="text-sm text-muted-foreground">Google 未返回 refresh token，当前 access token 到期后需要重新授权。</p>}
                <details><summary className="cursor-pointer text-sm">查看授权范围</summary><p className="mt-2 break-all font-mono text-xs">{result.scope}</p></details>
              </>}
              {taskId && (!active || pollError) && <Button type="button" variant="ghost" size="sm" onClick={() => { setTaskId(""); setTask(null); setPollError(""); setRevealed(false); rememberTask(""); }}>清除当前结果</Button>}
            </CardContent>
          </Card>
          {task && task.logs.length > 0 && <details className="min-w-0 rounded-lg border p-4"><summary className="cursor-pointer text-sm font-medium">任务日志（最近 {task.logs.length} 条）</summary><ol className="mt-3 flex max-h-80 flex-col gap-2 overflow-auto text-xs">{task.logs.map((log, index) => <li key={`${log.createdAt}-${index}`} className="break-words font-mono"><span className="text-muted-foreground">{new Date(log.createdAt).toLocaleTimeString()} {log.level}</span> {log.message}</li>)}</ol></details>}
        </section>
      </div>
    </div>
  );
}
