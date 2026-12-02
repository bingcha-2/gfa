import type { CDPSession, Page } from "playwright";
import { requestChromeDiceToken, type GoogleTokenOAuthConfig, type GoogleTokenResult } from "@gfa/shared";

type Header = { name: string; value: string };
type PausedResponse = {
  requestId: string; frameId: string; request: { url: string; headers: Record<string, string> };
  responseStatusCode?: number; responseStatusText?: string; responseHeaders?: Header[];
};
export type DiceAccount = { email: string; id: string; code: string; mtls: boolean };
const DICE_RESPONSE = "x-chrome-id-consistency-response";
const DICE_REQUEST = "x-chrome-id-consistency-request";

function fields(text: string, separator: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const part of text.split(separator)) {
    const at = part.indexOf("=");
    if (at < 1) continue;
    const key = part.slice(0, at).trim();
    if (pairs.has(key)) throw new Error("DICE 响应字段重复");
    let value: string;
    try { value = decodeURIComponent(part.slice(at + 1).trim()).replace(/^"(.*)"$/, "$1"); }
    catch { throw new Error("DICE_FIELD_ENCODING：浏览器授权响应的编码无效"); }
    pairs.set(key, value);
  }
  return pairs;
}

/** Both Chromium's legacy comma-separated and grouped semicolon formats. */
export function parseDiceSignin(value: string): DiceAccount | null {
  if (!value || value.length > 32_768) return null;
  const grouped = value.includes(";");
  if (grouped && value.split(",").length !== 1) throw new Error("DICE_MULTI_ACCOUNT：验证版仅处理单账号登录响应");
  const data = fields(value, grouped ? ";" : ",");
  if (data.get("action") !== "SIGNIN") return null;
  const email = (data.get("email") || "").trim().toLowerCase();
  const id = data.get("id") || "";
  const code = data.get("authorization_code") || "";
  if (data.has("no_authorization_code") || !code) return null;
  if (!/^\d{1,40}$/.test(id) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || /[\s\r\n]/.test(code)) {
    throw new Error("DICE 登录响应格式无效");
  }
  const mtls = data.get("mtls_token_binding")?.toLowerCase();
  return { email, id, code, mtls: mtls !== undefined && !["false", "0", ""].includes(mtls) };
}

/** Intercept before login so Chrome cannot redeem the one-use code before this task. */
export async function startChromeDiceCapture(page: Page, config: GoogleTokenOAuthConfig, expectedEmail: string) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  const abort = new AbortController();
  let mainFrame: string;
  try { mainFrame = (await cdp.send("Page.getFrameTree")).frameTree.frame.id; }
  catch { await cdp.detach().catch(() => {}); throw new Error("DICE_CDP_UNSUPPORTED：无法读取浏览器主页面"); }
  let disposed = false;
  let busy = false;
  let token: GoogleTokenResult | undefined;
  let problem = "DICE_NOT_OBSERVED：网页登录完成，但未取得 Chrome 浏览器授权码；当前 AdsPower 内核可能不支持该流程，不能据此生成 RT";
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
  const pending = new Set<Promise<void>>();
  const fetcher: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.any([abort.signal, ...(init?.signal ? [init.signal] : [])]) });

  async function handle(event: PausedResponse) {
    let consumed = false;
    try {
      const url = new URL(event.request.url);
      if (disposed || busy || token || event.frameId !== mainFrame || url.origin !== "https://accounts.google.com" || !event.responseStatusCode || event.responseStatusCode >= 400) return;
      const headers = event.responseHeaders || [];
      const replies = headers.filter((item) => item.name.toLowerCase() === DICE_RESPONSE);
      if (replies.length !== 1) return;
      const account = parseDiceSignin(replies[0].value);
      if (!account) { problem = "DICE_NO_CODE：浏览器登录响应未签发授权码，请通过浏览器账号登录重新授权"; return; }
      if (account.email !== expectedEmail.trim().toLowerCase()) {
        problem = "DICE_ACCOUNT_MISMATCH：浏览器登录账号与输入邮箱不一致"; return;
      }
      const request = Object.entries(event.request.headers).find(([key]) => key.toLowerCase() === DICE_REQUEST)?.[1] || "";
      const observedClient = fields(request, ",").get("client_id");
      if (!observedClient) { problem = "DICE_CLIENT_NOT_OBSERVED：未能核对浏览器实际使用的 OAuth 客户端，未交换授权码"; return; }
      if (!config.clientId || !config.clientSecret) {
        const safeClient = /^[a-zA-Z0-9.-]{1,200}$/.test(observedClient) ? observedClient : "（格式无效）";
        problem = `DICE_CONFIG_REQUIRED：检测到浏览器登录授权，请配置匹配的 GOOGLE_CHROME_CLIENT_ID 和 GOOGLE_CHROME_CLIENT_SECRET 后重试。浏览器客户端：${safeClient}`;
        return;
      }
      if (observedClient !== config.clientId) { problem = "DICE_CLIENT_MISMATCH：配置的客户端与浏览器实际使用的客户端不同，未交换授权码"; return; }
      if (account.mtls) { problem = "RT_BOUND_TO_KEY：该浏览器流程要求 mTLS，验证版不导出此类凭证"; return; }
      busy = true;
      consumed = true;
      try {
        token = await requestChromeDiceToken(config, { code: account.code, accountId: account.id }, account.email, fetcher);
      } catch (error) {
        problem = error instanceof Error ? error.message : "Chrome RT 交换失败";
      } finally {
        busy = false;
        resolveReady();
      }
    } catch (error) {
      problem = error instanceof Error ? error.message : "DICE 响应处理失败";
    } finally {
      if (!disposed) {
        try {
          if (consumed) {
            // This task owns the exchange. Preserve cookies/body but withhold the
            // possibly redeemed code from Chrome's competing native exchanger.
            await cdp.send("Fetch.continueResponse", {
              requestId: event.requestId, responseCode: event.responseStatusCode!,
              responsePhrase: event.responseStatusText || "",
              responseHeaders: (event.responseHeaders || []).filter((header) => header.name.toLowerCase() !== DICE_RESPONSE),
            });
          } else {
            await cdp.send("Fetch.continueRequest", { requestId: event.requestId });
          }
        } catch {
          problem = "DICE_RESPONSE_RESUME_FAILED：无法继续浏览器登录响应，请重新发起验证";
          token = undefined;
          resolveReady();
        }
      }
    }
  }
  const listener = (event: PausedResponse) => {
    const work = handle(event).finally(() => pending.delete(work));
    pending.add(work);
  };
  cdp.on("Fetch.requestPaused", listener);
  try {
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "https://accounts.google.com/*", requestStage: "Response" }] });
  } catch {
    cdp.off("Fetch.requestPaused", listener);
    await cdp.detach().catch(() => {});
    throw new Error("DICE_CDP_UNSUPPORTED：当前浏览器不支持 RT 验证所需的响应拦截能力");
  }
  return {
    async finish(waitMs = config.clientId ? 60_000 : 1_000): Promise<GoogleTokenResult> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!token) await Promise.race([ready, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
        if (!token) throw new Error(problem);
        await Promise.all([...pending]);
        if (!token) throw new Error(problem);
        return token;
      } finally { clearTimeout(timer); }
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      abort.abort();
      resolveReady();
      cdp.off("Fetch.requestPaused", listener);
      await cdp.send("Fetch.disable").catch(() => {});
      await Promise.allSettled([...pending]);
      await cdp.detach().catch(() => {});
    },
  };
}
