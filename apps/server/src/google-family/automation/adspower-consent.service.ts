import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { createServer, type Server } from "node:http";
import { ChildOAuthService } from "./child-oauth.service";
import { openConsentBrowser } from "./consent-browser";

type Session = {
  operator: string;
  id: string;
  loginId: string;
  status: "pending" | "saving" | "saved" | "failed";
  error?: string;
  server: Server;
  browser?: Awaited<ReturnType<typeof openConsentBrowser>>;
  timer?: NodeJS.Timeout;
  expiresAt?: number;
};

@Injectable()
export class AdsPowerConsentService {
  private current?: Session;
  constructor(private readonly consent: ChildOAuthService) {}

  async start(operator: string, id: string) {
    if (this.current && ["pending", "saving"].includes(this.current.status)) {
      throw new ConflictException("本机已有授权进行中，请先完成或取消");
    }
    // A single local callback port serves one interactive authorization at a time.
    const server = createServer();
    const s: Session = { operator, id, loginId: "", server, status: "pending" };
    this.current = s;
    try {
      const { authUrl, loginId, proxySession } = await this.consent.start(operator, id);
      s.loginId = loginId;
      s.expiresAt = Date.now() + 300000;
      s.timer = setTimeout(() => {
        if (s.status === "pending") this.end(s, "授权已超时，请重试");
      }, 300000);
      s.timer.unref();
      const params = new URL(authUrl).searchParams;
      const redirect = new URL(params.get("redirect_uri")!);
      const state = params.get("state");
      if (redirect.origin !== "http://localhost:1456" || redirect.pathname !== "/auth/callback" || !state)
        throw new ServiceUnavailableException("请检查 Google OAuth 客户端配置并重启后端");
      server.on("request", (request, response) => {
        response.setHeader("Content-Type", "text/plain; charset=utf-8");
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("Referrer-Policy", "no-referrer");
        let url: URL;
        try { url = new URL(request.url || "/", redirect.origin); }
        catch { response.writeHead(400).end(); return; }
        if (request.method !== "GET" || request.headers.host !== redirect.host ||
            url.origin !== redirect.origin || url.pathname !== redirect.pathname ||
            url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state ||
            s.status !== "pending" || this.current !== s) {
          response.writeHead(400).end("授权请求无效或已过期");
          return;
        }
        if (url.searchParams.has("error")) {
          response.end("已取消授权，可以返回 GFA。");
          this.end(s, "Google 授权已取消");
          return;
        }
        if (url.searchParams.getAll("code").length !== 1 || !url.searchParams.get("code")) {
          response.writeHead(400).end("缺少有效授权码");
          return;
        }
        s.status = "saving";
        response.end("已收到授权，请返回 GFA 查看邮箱核对结果。");
        void this.consent.finish(operator, id, loginId, url.href).then(
          () => this.end(s),
          error => this.end(s, error instanceof BadRequestException ? error.message : "保存授权失败"),
        );
      });
      const listenHost = (() => {
        try {
          return new URL(process.env.ADSPOWER_HOST || "http://127.0.0.1:50325").hostname === "host.docker.internal"
            ? "0.0.0.0"
            : "127.0.0.1";
        } catch {
          return "127.0.0.1";
        }
      })();
      await new Promise<void>((resolve, reject) => {
        server.once("error", () => reject(new ServiceUnavailableException("本机授权回调端口被占用，请稍后重试")));
        server.listen(Number(redirect.port), listenHost, resolve);
      });
      const browser = proxySession
        ? await openConsentBrowser(authUrl, proxySession)
        : await openConsentBrowser(authUrl);
      if (server.listening) s.browser = browser;
      else void browser.cleanup();
      return { loginId };
    } catch (error) {
      this.end(s, "启动失败");
      console.warn("[adspower-consent] start failed:", error instanceof Error ? error.message : String(error));
      if (error instanceof ServiceUnavailableException || error instanceof NotFoundException) throw error;
      throw new ServiceUnavailableException("无法打开临时环境，请检查本机 AdsPower 和家庭组代理");
    }
  }

  async progress(operator: string, id: string, loginId: string) {
    const result = this.status(operator, id, loginId);
    if (result.status !== "pending") return result;
    const session = this.current!;
    const stage = await session.browser?.stage();
    const remainingSeconds = Math.max(0, Math.ceil(((session.expiresAt ?? 0) - Date.now()) / 1000));
    return { ...this.status(operator, id, loginId), stage, remainingSeconds };
  }

  status(operator: string, id: string, loginId: string, cancel = false) {
    const s = this.current;
    if (!s || s.operator !== operator || s.id !== id || s.loginId !== loginId || !loginId)
      throw new NotFoundException("授权会话不存在或已过期");
    if (cancel && s.status === "pending") this.end(s, "已取消授权");
    return { status: s.status, error: s.error };
  }

  private end(s: Session, error?: string) {
    if (s.status === "saved" || s.status === "failed") return;
    clearTimeout(s.timer);
    s.status = error ? "failed" : "saved";
    s.error = error;
    if (s.server.listening) s.server.close();
    this.consent.cancel(s.operator, s.loginId);
    void s.browser?.cleanup();
    s.browser = undefined;
  }

  onModuleDestroy() {
    if (this.current) this.end(this.current, "服务已停止");
  }
}
