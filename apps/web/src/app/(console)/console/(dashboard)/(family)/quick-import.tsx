"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { apiRequest, getErrorMessage } from "@/lib/console/client-api";

export function QuickImport({ role, done }: { role: "母号" | "子号"; done: () => void }) {
  const [line, setLine] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fields = line.trim().split("----");
  const [email, password, secret = ""] = fields;
  const loginEmail = email.trim();
  const totpSecret = secret.replace(/\s/g, "").toUpperCase();
  const valid = !/[\r\n]/.test(line.trim()) && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(loginEmail) &&
    password?.trim() && (fields.length === 2 || (fields.length === 3 && /^[A-Z2-7]{16,}={0,6}$/.test(totpSecret)));

  async function save() {
    if (busy || !valid) return;
    setBusy(true);
    try {
      if (role === "母号") {
        await apiRequest("accounts", { method: "POST", body: {
          name: loginEmail.split("@")[0], loginEmail, loginPassword: password, totpSecret: totpSecret || undefined,
        } });
      } else {
        const result = await apiRequest<{ created: number; skipped: number }>("agent-accounts/import", {
          method: "POST", body: { lines: [[loginEmail, password, totpSecret].filter(Boolean).join("----")] },
        });
        if (!result.created) {
          setError(result.skipped ? "子号已存在，未覆盖原记录。" : "导入失败，请检查账号格式。");
          return;
        }
      }
      toast.success(role === "母号" ? "母号已导入，已提交建组和共享检查" : "子号已导入，授权 RT 后会自动实测");
      setLine("");
      done();
    } catch (e) { setError(getErrorMessage(e)); }
    finally { setBusy(false); }
  }

  return <div className="grid gap-3">
    {role === "母号" && <p className="text-sm text-muted-foreground">导入后将自动创建缺少的家庭组，并开启 Google One 家庭共享。</p>}
    <Label htmlFor="quick-account">粘贴一行账号</Label>
    <Input id="quick-account" autoFocus type="password" autoComplete="new-password" spellCheck={false}
      placeholder="邮箱----密码----2FA密钥" disabled={busy} value={line}
      onChange={e => { setLine(e.target.value); setError(""); }}
      onPaste={e => {
        const raw = e.clipboardData.getData("text").trim();
        if (/[\r\n]/.test(raw)) {
          e.preventDefault(); setLine(""); setError("一次只能导入一行，多行请使用批量导入。");
        }
      }}
      onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void save(); } }} />
    <p className="break-all text-sm text-muted-foreground" aria-live="polite">
      {valid ? loginEmail + (totpSecret ? " · 已识别 2FA" : " · 未提供 2FA") :
        line ? "请核对邮箱、四个短横线分隔符和 2FA 密钥格式。" : "邮箱----密码----2FA密钥，最后一段可省略。"}
    </p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <Button type="button" disabled={!valid || busy} onClick={save}>{busy ? "正在导入…" : "一键导入" + role}</Button>
  </div>;
}
