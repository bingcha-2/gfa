/** Shared contract for the console's standalone Google OAuth workflow. */
export const GOOGLE_TOKEN_SOURCE = "console-google-token";

export type GoogleTokenProfile = "antigravity" | "custom" | "chrome-dice";
export const GOOGLE_CHROME_LOGIN_SCOPE = "https://www.google.com/accounts/OAuthLogin";

export type GoogleTokenOAuthConfig = {
  profile: GoogleTokenProfile;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scope: string;
};

export type GoogleTokenResult = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  obtained_at: number;
  expires_at: number;
  email: string;
  client_id: string;
  scope: string;
  profile: GoogleTokenProfile;
  /** Google subject verified against the account in the DICE login response. */
  account_id?: string;
  refresh_verified_at?: number;
  login_status?: "not_tested";
  aux_email?: string;
};

function base64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}

export function googleOAuthRandom(): string {
  return base64(crypto.getRandomValues(new Uint8Array(32)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function googleOAuthChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64(new Uint8Array(digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function encryptionKey(secret: string) {
  if (secret.length < 32) throw new Error("Google token 加密需要至少 32 字符的 JWT_SECRET，API 与 Worker 必须保持一致");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`gfa-google-token-v1:${secret}`));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Bind ciphertext to its task; ordinary task APIs can never return plaintext tokens. */
export async function sealGoogleToken(result: GoogleTokenResult, secret: string, taskId: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(taskId) },
    await encryptionKey(secret), new TextEncoder().encode(JSON.stringify(result)),
  );
  return `v1.${base64(iv)}.${base64(new Uint8Array(ciphertext))}`;
}

export async function openGoogleToken(value: string, secret: string, taskId: string): Promise<GoogleTokenResult> {
  const [version, iv, payload, extra] = value.split(".");
  if (version !== "v1" || !iv || !payload || extra) throw new Error("Google token 密文格式错误");
  const bytes = (raw: string) => Uint8Array.from(atob(raw), (char) => char.charCodeAt(0));
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes(iv), additionalData: new TextEncoder().encode(taskId) },
    await encryptionKey(secret), bytes(payload),
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as GoogleTokenResult;
}

async function googleJson(url: string, init: RequestInit, fetcher: typeof fetch): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(url, { ...init, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new Error("Google 网络请求失败或超时，请检查网络后重试");
  }
  const payload: unknown = await response.json().catch(() => ({}));
  const data = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  if (!response.ok) {
    const code = typeof data.error === "string" && /^[a-z_]{1,80}$/.test(data.error) ? ` (${data.error})` : "";
    throw new Error(`Google 请求失败：HTTP ${response.status}${code}`);
  }
  return data;
}

/** Exchange or refresh, then verify the actual Google account instead of trusting a login hint. */
export async function requestGoogleToken(
  config: GoogleTokenOAuthConfig,
  grant: { code: string; codeVerifier: string } | { refreshToken: string },
  expectedEmail: string,
  fetcher: typeof fetch = fetch,
): Promise<GoogleTokenResult> {
  if (config.profile === "chrome-dice") throw new Error("Chrome RT 必须通过浏览器登录验证流程获取");
  const body = new URLSearchParams({ client_id: config.clientId });
  if (config.clientSecret) body.set("client_secret", config.clientSecret);
  if ("code" in grant) {
    body.set("grant_type", "authorization_code");
    body.set("code", grant.code);
    body.set("code_verifier", grant.codeVerifier);
    body.set("redirect_uri", config.redirectUri);
  } else {
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", grant.refreshToken);
  }
  const obtainedAt = Date.now();
  const data = await googleJson("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
  }, fetcher);
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  const expiresIn = Number(data.expires_in);
  if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0 || !Number.isFinite(obtainedAt + expiresIn * 1000)) throw new Error("Google 返回的 token 或有效期无效");
  if (data.token_type && String(data.token_type).toLowerCase() !== "bearer") throw new Error("Google 返回了不支持的 token 类型");
  const identity = await googleJson("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` },
  }, fetcher);
  const email = String(identity.email || "").trim().toLowerCase();
  if (identity.email_verified !== true || email !== expectedEmail.trim().toLowerCase()) {
    throw new Error("授权邮箱与输入邮箱不一致或尚未验证，请在浏览器中切换到指定账号后重新授权");
  }
  return {
    access_token: accessToken,
    refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : "refreshToken" in grant ? grant.refreshToken : "",
    token_type: "Bearer", expires_in: expiresIn, obtained_at: obtainedAt,
    expires_at: obtainedAt + expiresIn * 1000, email,
    client_id: config.clientId, scope: typeof data.scope === "string" ? data.scope : config.scope,
    profile: config.profile,
  };
}

/** DICE account details must come from the HTTPS Google login response, never a user-entered code. */
export async function requestChromeDiceToken(
  config: GoogleTokenOAuthConfig,
  grant: { code: string; accountId: string } | { refreshToken: string; accountId: string },
  expectedEmail: string,
  fetcher: typeof fetch = fetch,
): Promise<GoogleTokenResult> {
  if (config.profile !== "chrome-dice" || !config.clientId || !config.clientSecret || !/^\d{1,40}$/.test(grant.accountId)) {
    throw new Error("Chrome RT 客户端配置或账号标识无效");
  }
  const body = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret });
  if ("code" in grant) {
    body.set("grant_type", "authorization_code");
    body.set("code", grant.code);
    body.set("scope", GOOGLE_CHROME_LOGIN_SCOPE);
  } else {
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", grant.refreshToken);
  }
  const obtainedAt = Date.now();
  const data = await googleJson("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
  }, fetcher);
  if (data.refresh_token_type && data.refresh_token_type !== "unbound") {
    throw new Error("RT_BOUND_TO_KEY：Google 返回了带使用约束的 RT，当前版本不导出此类凭证");
  }
  const at = typeof data.access_token === "string" ? data.access_token : "";
  const rt = typeof data.refresh_token === "string" ? data.refresh_token : "refreshToken" in grant ? grant.refreshToken : "";
  const expires = Number(data.expires_in);
  if (!at || !rt || /\s/.test(rt) || /^(aas_et\/|ya29\.)/.test(rt) || !Number.isFinite(expires) || expires <= 0 || !Number.isFinite(obtainedAt + expires * 1000) || String(data.token_type).toLowerCase() !== "bearer") {
    throw new Error("Google 未返回有效的标准 RT、AT 或有效期");
  }
  // OAuthLogin need not grant the email scope. Verify the subject and client at Google;
  // the expected email was matched to that subject in the trusted login response.
  const info = await googleJson(`https://www.googleapis.com/oauth2/v2/tokeninfo?${new URLSearchParams({ access_token: at })}`, {
    method: "POST",
  }, fetcher);
  const clients = [info.issued_to, info.audience].filter((value) => typeof value === "string" && value);
  const scope = typeof info.scope === "string" ? info.scope : "";
  const infoExpires = Number(info.expires_in);
  if (info.user_id !== grant.accountId || !clients.length || clients.some((client) => client !== config.clientId) || !scope.split(/\s+/).includes(GOOGLE_CHROME_LOGIN_SCOPE) || !Number.isFinite(infoExpires) || infoExpires <= 0) {
    throw new Error("Google RT 账号、客户端、权限或有效期核验失败");
  }
  const email = expectedEmail.trim().toLowerCase();
  if (info.email !== undefined && (typeof info.email !== "string" || info.email.toLowerCase() !== email || info.verified_email !== true)) {
    throw new Error("Google RT 邮箱核验失败");
  }
  const expiresIn = Math.min(expires, infoExpires);
  return {
    access_token: at, refresh_token: rt, token_type: "Bearer", expires_in: expiresIn,
    obtained_at: obtainedAt, expires_at: obtainedAt + expiresIn * 1000,
    email, client_id: config.clientId, scope, profile: "chrome-dice", account_id: grant.accountId,
    login_status: "not_tested", ...("refreshToken" in grant ? { refresh_verified_at: Date.now() } : {}),
  };
}
