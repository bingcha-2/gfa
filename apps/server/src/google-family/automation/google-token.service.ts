import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { InjectQueue } from "@nestjs/bullmq";
import { Queue } from "bullmq";
import {
  GOOGLE_TOKEN_SOURCE, GOOGLE_CHROME_LOGIN_SCOPE, QUEUE_NAMES, TASK_TYPES, openGoogleToken, sealGoogleToken, requestGoogleToken, requestChromeDiceToken,
  type AutomationPayload, type GoogleTokenOAuthConfig, type GoogleTokenProfile,
} from "@gfa/shared";
import { PrismaService } from "../../shared/prisma/prisma.service";
import { resolveOAuthCredentials } from "../../leasing/rosetta/google-api";
import type { StartGoogleTokenDto } from "./google-token.controller";

@Injectable()
export class GoogleTokenService {
  private readonly refreshing = new Map<string, Promise<unknown>>();

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(QUEUE_NAMES.automation) private readonly queue: Queue<AutomationPayload>,
  ) {}

  private secret() {
    const secret = process.env.JWT_SECRET || "";
    if (secret.length < 32) throw new ServiceUnavailableException("Google 取令牌需要至少 32 字符的 JWT_SECRET，API 与 Worker 必须保持一致");
    return secret;
  }

  private oauth(profile: GoogleTokenProfile): GoogleTokenOAuthConfig {
    if (profile === "chrome-dice") {
      const clientId = process.env.GOOGLE_CHROME_CLIENT_ID?.trim() || "";
      const clientSecret = process.env.GOOGLE_CHROME_CLIENT_SECRET?.trim() || undefined;
      if (Boolean(clientId) !== Boolean(clientSecret)) throw new BadRequestException("Chrome RT 客户端 ID 与密钥必须同时配置；两项都留空时只诊断浏览器支持情况");
      if (clientId && !/^[a-zA-Z0-9.-]{1,200}\.apps\.googleusercontent\.com$/.test(clientId)) throw new BadRequestException("GOOGLE_CHROME_CLIENT_ID 格式无效");
      return { profile, clientId, clientSecret, redirectUri: "", scope: GOOGLE_CHROME_LOGIN_SCOPE };
    }
    if (profile === "antigravity") {
      return { profile, ...resolveOAuthCredentials(), redirectUri: "http://127.0.0.1:19876/oauth-callback", scope: "openid email profile https://www.googleapis.com/auth/cloud-platform" };
    }
    const clientId = process.env.GOOGLE_TOKEN_CLIENT_ID?.trim();
    if (!clientId) throw new BadRequestException("尚未配置自定义 Google OAuth 客户端，请设置 GOOGLE_TOKEN_CLIENT_ID");
    const redirectUri = process.env.GOOGLE_TOKEN_REDIRECT_URI?.trim() || "http://127.0.0.1:19876/oauth-callback";
    let redirect: URL;
    try { redirect = new URL(redirectUri); } catch { throw new BadRequestException("GOOGLE_TOKEN_REDIRECT_URI 不是有效 URL"); }
    if (redirect.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(redirect.hostname) || redirect.username || redirect.password || redirect.search || redirect.hash) {
      throw new BadRequestException("Google OAuth 回调必须是无查询参数的本机 HTTP loopback 地址");
    }
    return {
      profile, clientId, clientSecret: process.env.GOOGLE_TOKEN_CLIENT_SECRET?.trim() || undefined, redirectUri,
      scope: [...new Set(["openid", "email", "profile", ...(process.env.GOOGLE_TOKEN_SCOPES || "").split(/\s+/).filter(Boolean)])].join(" "),
    };
  }

  config() {
    const labels = { antigravity: "Antigravity", custom: "自定义 Google OAuth", "chrome-dice": "Chrome RT 验证" };
    return { profiles: (["antigravity", "custom", "chrome-dice"] as const).map((profile) => {
      try {
        const { clientSecret: _secret, ...config } = this.oauth(profile);
        return { ...config, available: true, readyForExchange: profile !== "chrome-dice" || Boolean(config.clientId), label: labels[profile] };
      } catch (error) {
        return { profile, available: false, label: labels[profile], error: error instanceof Error ? error.message : "配置无效" };
      }
    }) };
  }

  async start(dto: StartGoogleTokenDto) {
    this.secret();
    const oauth = this.oauth(dto.oauthProfile);
    const email = dto.email.trim().toLowerCase();
    const active = await this.prisma.task.findMany({
      where: { source: GOOGLE_TOKEN_SOURCE, status: { in: ["PENDING", "RUNNING"] } },
      orderBy: { createdAt: "desc" }, take: 100,
    });
    for (const task of active) {
      const meta = JSON.parse(task.payload);
      if (meta.email === email) {
        if (meta.clientId !== oauth.clientId || meta.scope !== oauth.scope || meta.redirectUri !== oauth.redirectUri || (meta.requestedProfileId || "") !== (dto.profileId?.trim() || "")) {
          throw new BadRequestException("该邮箱已有其他配置的取令牌任务，请等待当前任务结束");
        }
        return { taskId: task.id, status: task.status, email, reused: true };
      }
    }
    const metadata = { action: "oauth", email, requestedProfileId: dto.profileId?.trim() || undefined, profileId: dto.profileId?.trim() || undefined, oauthProfile: oauth.profile, clientId: oauth.clientId, scope: oauth.scope, redirectUri: oauth.redirectUri };
    const task = await this.prisma.task.create({ data: {
      type: TASK_TYPES.oauthAuthorize, source: GOOGLE_TOKEN_SOURCE, status: "PENDING", payload: JSON.stringify(metadata),
    } });
    try {
      await this.queue.add("oauth", {
        taskId: task.id, action: "oauth", source: GOOGLE_TOKEN_SOURCE,
        credentials: { email, password: dto.password, recoveryEmail: dto.recoveryEmail, totpSecret: dto.totpSecret },
        profileId: metadata.profileId, keepBrowserOpenOnChallenge: true, googleTokenOAuth: oauth,
      }, { jobId: `automation-${task.id}`, attempts: 1, removeOnComplete: true, removeOnFail: true });
    } catch {
      await this.prisma.task.update({ where: { id: task.id }, data: { status: "FAILED_FINAL", finishedAt: new Date(), lastErrorCode: "QUEUE_UNAVAILABLE", lastErrorMessage: "任务入队失败，请检查 Redis 和 Worker" } });
      throw new ServiceUnavailableException("任务入队失败，请检查 Redis 和 Worker");
    }
    return { taskId: task.id, status: "PENDING", email, reused: false };
  }

  private async task(taskId: string) {
    const task = await this.prisma.task.findUnique({ where: { id: taskId }, include: { logs: { orderBy: { createdAt: "desc" }, take: 100 } } });
    if (!task || task.source !== GOOGLE_TOKEN_SOURCE) throw new NotFoundException("取令牌任务不存在");
    return task;
  }

  async status(taskId: string) {
    const task = await this.task(taskId);
    const meta = JSON.parse(task.payload);
    let result;
    if (task.status === "SUCCESS" && meta.tokenCiphertext) {
      try { result = await openGoogleToken(meta.tokenCiphertext, this.secret(), taskId); }
      catch { throw new ServiceUnavailableException("取令牌结果无法解密，请核对 API 与 Worker 的 JWT_SECRET 或重新授权"); }
    }
    return {
      taskId, status: task.status, email: meta.email, oauthProfile: meta.oauthProfile, profileId: meta.profileId,
      createdAt: task.createdAt, error: task.lastErrorMessage || "", result,
      logs: [...task.logs].reverse().map(({ level, message, createdAt }) => ({ level, message, createdAt })),
    };
  }

  async export(taskIds: string[]) {
    // All-or-nothing: do not mix generic OAuth RTs into the browser-login export.
    const rows = await Promise.all(taskIds.map(async (id) => {
      const task = await this.status(id);
      const result = task.result;
      if (task.status !== "SUCCESS" || result?.profile !== "chrome-dice" || !result.refresh_token || !result.refresh_verified_at || !result.account_id) {
        throw new BadRequestException("只能导出成功获取并通过续取核验的 Chrome RT 任务");
      }
      return { email: result.email, refresh_token: result.refresh_token, aux_email: result.aux_email || "null" };
    }));
    if (new Set(rows.map((row) => row.email)).size !== rows.length) throw new BadRequestException("导出列表中同一邮箱只能选择一个任务");
    return rows;
  }

  refresh(taskId: string): Promise<unknown> {
    const running = this.refreshing.get(taskId);
    if (running) return running;
    const promise = this.refreshOnce(taskId).finally(() => this.refreshing.delete(taskId));
    this.refreshing.set(taskId, promise);
    return promise;
  }

  private async refreshOnce(taskId: string) {
    const task = await this.task(taskId);
    const meta = JSON.parse(task.payload);
    if (task.status !== "SUCCESS" || !meta.tokenCiphertext) throw new BadRequestException("任务尚未成功获取 token");
    const secret = this.secret();
    const previous = await openGoogleToken(meta.tokenCiphertext, secret, taskId);
    if (!previous.refresh_token) throw new BadRequestException("Google 未返回 refresh token，请重新授权");
    const config = this.oauth(previous.profile);
    if (config.clientId !== previous.client_id) throw new BadRequestException("OAuth 客户端已更换，请重新授权");
    let result;
    try {
      result = previous.profile === "chrome-dice"
        ? await requestChromeDiceToken(config, { refreshToken: previous.refresh_token, accountId: previous.account_id || "" }, previous.email)
        : await requestGoogleToken({ ...config, scope: previous.scope }, { refreshToken: previous.refresh_token }, previous.email);
      if (previous.aux_email) result.aux_email = previous.aux_email;
    }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : "刷新失败，请重新授权"); }
    await this.prisma.task.update({ where: { id: taskId }, data: {
      payload: JSON.stringify({ ...meta, tokenCiphertext: await sealGoogleToken(result, secret, taskId) }),
    } });
    return this.status(taskId);
  }
}
