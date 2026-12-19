import { familyProxyUrl } from "@gfa/shared";
import { checkViaLanguageServer } from "./family-ls";
import {
  resolveServerAccountProxySession,
  rotateServerAccountProxySession,
} from "./family-proxy-session";
import {
  getGlobalProxyUrl,
  proxyRequiredFetch,
} from "../../leasing/lease-core/egress";

type Google = "OK" | "DISABLED" | "REAUTH" | "MISMATCH" | "ERROR";
type Service =
  | "OK"
  | "DISABLED"
  | "VERIFY"
  | "RESTRICTED"
  | "ERROR"
  | "UNKNOWN";
export type Health = {
  google: Google;
  antigravity: Service;
  checkedAt: string;
  reason?: string;
  blocked: boolean;
  probe?: "generateContent" | "languageServer";
  model?: string;
  paidTier?: string;
  // Older records folded currentTier into paidTier. Null means checked but absent.
  currentTier?: string | null;
};
type Probe = {
  stopBatch?: boolean;
  status: "VERIFIED" | "NEEDS_VERIFICATION" | "CHECK_FAILED";
  reason?: string;
  projectId?: string;
  health: Health;
};

export function childHealth(value: unknown): Health | undefined {
  if (!value || typeof value !== "object") return;
  const h = value as Health;
  if (h.google && h.antigravity && h.checkedAt) {
    if (
      h.antigravity === "OK" &&
      h.probe !== "generateContent" &&
      h.probe !== "languageServer"
    )
      return {
        ...h,
        antigravity: "UNKNOWN",
        reason: "之前仅检查了模型列表，未确认服务权限",
      };
    return h;
  }
}
export function healthIssue(h: Health | undefined, banned: boolean) {
  if (banned) return "已手动停用";
  if (!h) return "未检测";
  if (h.google === "DISABLED") return "Google 已停用";
  if (h.antigravity === "DISABLED") return "Antigravity 已停用";
  if (h.google === "MISMATCH") return "Google 账号不匹配";
  if (h.google === "REAUTH") return "Google 需重新授权";
  if (h.google !== "OK") return "Google 检测异常";
  if (h.antigravity === "UNKNOWN") return "Antigravity 待确认";
  if (h.antigravity === "VERIFY") return "Antigravity 需二验";
  if (h.antigravity === "RESTRICTED") return "Antigravity 受限";
  if (h.antigravity !== "OK") return "Antigravity 检测异常";
  return "";
}

function googleFailure(data: any) {
  const message = String(data?.error_description ?? data?.error?.message ?? "");
  const reasons = [
    data?.error?.status,
    data?.error?.reason,
    ...(Array.isArray(data?.error?.details)
      ? data.error.details.map((v: any) => v?.reason)
      : []),
  ];
  if (
    reasons.includes("ACCOUNT_DISABLED") ||
    /(?:google |user )?account (?:has been |is |was )(?:disabled|suspended)\b/i.test(
      message,
    )
  )
    return "DISABLED";
  if (data?.error === "invalid_grant") return "REAUTH";
  return "ERROR";
}

export async function probeHealth(body: string, email: string): Promise<Probe> {
  const proxySession = await resolveServerAccountProxySession(email);
  const proxy = familyProxyUrl(process.env, proxySession) ?? getGlobalProxyUrl();
  const deadline = AbortSignal.timeout(50000);
  let model: "gemini-3-flash" | undefined;
  const result = (
    google: Google,
    antigravity: Service,
    reason?: string,
    projectId?: string,
    tiers?: Pick<Health, "paidTier" | "currentTier">,
  ): Probe => ({
    status:
      antigravity === "OK"
        ? "VERIFIED"
        : antigravity === "VERIFY"
          ? "NEEDS_VERIFICATION"
          : "CHECK_FAILED",
    reason,
    projectId,
    health: {
      google,
      antigravity,
      reason,
      checkedAt: new Date().toISOString(),
      ...(model ? { model, probe: "languageServer" as const } : {}),
      ...tiers,
      blocked:
        google === "DISABLED" ||
        google === "MISMATCH" ||
        antigravity === "DISABLED",
    },
  });
  if (!proxy)
    return {
      ...result("ERROR", "UNKNOWN", "未配置检测代理，已停止"),
      stopBatch: true,
    };
  const request = async (url: string, init: RequestInit) => {
    const response = await proxyRequiredFetch(proxy, url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([deadline, AbortSignal.timeout(15000)]),
    });
    const data = await response.json().catch(() => null);
    return { ok: response.ok, data, http: response.status };
  };
  let google: Google = "ERROR";
  try {
    const token = await request("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!token.ok || !token.data?.access_token) {
      const state = googleFailure(token.data);
      return result(
        state === "DISABLED" || state === "REAUTH" ? state : "ERROR",
        "UNKNOWN",
        state === "REAUTH"
          ? "授权失效，请重新授权"
          : state === "DISABLED"
            ? "Google 明确返回账号停用"
            : "Google 授权检测失败 HTTP " + token.http,
      );
    }
    const Authorization = "Bearer " + token.data.access_token;
    const user = await request(
      "https://www.googleapis.com/oauth2/v2/userinfo",
      { headers: { Authorization } },
    );
    if (!user.ok || !user.data?.email || user.data.verified_email === false) {
      return result(
        googleFailure(user.data) === "DISABLED"
          ? "DISABLED"
          : user.http === 401
            ? "REAUTH"
            : "ERROR",
        "UNKNOWN",
        "无法核实 Google 身份 HTTP " + user.http,
      );
    }
    if (user.data.email.trim().toLowerCase() !== email.trim().toLowerCase())
      return result("MISMATCH", "UNKNOWN", "令牌所属邮箱与子号不一致");
    google = "OK";
    const expires =
      Math.floor(Date.now() / 1000) + Number(token.data.expires_in);
    if (!Number.isSafeInteger(expires))
      return result("OK", "ERROR", "无法确认授权有效期");
    model = "gemini-3-flash";
    try {
      const status = await checkViaLanguageServer(
        proxy,
        token.data.access_token,
        expires,
        model,
        deadline,
      );
      switch (status) {
        case "OK": {
          const os =
            process.platform === "win32"
              ? "windows"
              : process.platform === "darwin"
                ? "darwin"
                : "linux";
          const arch = process.arch === "arm64" ? "arm64" : "amd64";
          const userAgent = `antigravity/1.99.0 ${os}/${arch}`;
          let tiers: Pick<Health, "paidTier" | "currentTier"> | undefined;
          for (const host of [
            "daily-cloudcode-pa.googleapis.com",
            "cloudcode-pa.googleapis.com",
          ]) {
            try {
              const tierRes = await request(
                `https://${host}/v1internal:loadCodeAssist`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization,
                    "User-Agent": userAgent,
                  },
                  body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
                },
              );
              if (tierRes.ok && tierRes.data) {
                const paidTier = String(tierRes.data?.paidTier?.id ?? "").trim();
                const currentTier = String(tierRes.data?.currentTier?.id ?? "").trim();
                if (paidTier || currentTier) {
                  tiers = { ...(paidTier ? { paidTier } : {}), currentTier: currentTier || null };
                  break;
                }
              }
            } catch {
              // Best-effort paidTier probe; never fail an OK health check.
            }
          }
          return result("OK", "OK", undefined, undefined, tiers);
        }
        case "DISABLED":
          return result("OK", "DISABLED", "Antigravity 已停用 · TOS_VIOLATION");
        case "RESTRICTED":
          return result("OK", "RESTRICTED", "RESTRICTED_AGE");
        case "VERIFY":
          return result("OK", "VERIFY", "VALIDATION_REQUIRED");
        case "QUOTA":
          return result("OK", "ERROR", "额度不足或请求受限");
        case "PROXY":
          void rotateServerAccountProxySession(email);
          return {
            ...result("OK", "ERROR", "Language Server 代理连接失败"),
            stopBatch: true,
          };
        default:
          return result("OK", "ERROR", "Language Server 未确认服务状态");
      }
    } catch {
      return {
        ...result("OK", "ERROR", "Language Server 不可用或超时，已停止检测"),
        stopBatch: true,
      };
    }
  } catch {
    void rotateServerAccountProxySession(email);
    return {
      ...result(
        google,
        google === "OK" ? "ERROR" : "UNKNOWN",
        "代理连接或上游请求失败，已停止",
      ),
      stopBatch: true,
    };
  }
}
