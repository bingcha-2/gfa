import { familyProxyUrl } from "@gfa/shared";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { GoogleOAuthService } from "../../leasing/rosetta/google-oauth.service";
import { PrismaService } from "../../shared/prisma/prisma.service";
import {
  resolveServerAccountProxySession,
  rotateServerAccountProxySession,
} from "./family-proxy-session";

@Injectable()
export class ChildOAuthService {
  private readonly sessions = new Map<string, {
    id: string; loginEmail: string; loginId: string; redirectUri: string; state: string; expiresAt: number; oauth: GoogleOAuthService;
  }>();

  constructor(private readonly prisma: PrismaService) {}

  async start(operator: string, id: string) {
    const account = await this.prisma.agentAccount.findUnique({
      where: { id, archivedAt: null }, select: { loginEmail: true, banned: true },
    });
    if (!account || account.banned) throw new NotFoundException("子号不存在或已停用");
    const { loginEmail } = account;
    const proxySession = await resolveServerAccountProxySession(loginEmail, { probe: true });
    const oauth = new GoogleOAuthService(undefined, async ({ email, refreshToken }) => {
      if (email.trim().toLowerCase() !== loginEmail.trim().toLowerCase()) {
        return { ok: false, error: "邮箱不匹配" };
      }
      const saved = await this.prisma.agentAccount.updateMany({
        where: { id, loginEmail, banned: false, archivedAt: null },
        data: { refreshToken, tokenObtainedAt: new Date() },
      });
      return { ok: saved.count === 1, isUpdate: true };
    }, familyProxyUrl(process.env, proxySession));
    const session = await oauth.startGoogleOAuthLogin();
    const url = new URL(session.authUrl);
    url.searchParams.set("login_hint", loginEmail);
    const state = url.searchParams.get("state");
    if (!state) throw new BadRequestException("无法创建授权会话");
    for (const [key, entry] of this.sessions) if (entry.expiresAt <= Date.now()) this.sessions.delete(key);
    this.sessions.set(operator, {
      oauth, id, loginEmail, state, loginId: session.loginId, redirectUri: session.redirectUri, expiresAt: session.expiresAt,
    });
    return { authUrl: url.href, loginId: session.loginId, proxySession };
  }

  cancel(operator: string, loginId: string) {
    const entry = this.sessions.get(operator);
    if (entry && entry.loginId === loginId) {
      this.sessions.delete(operator);
      entry.oauth.cancelGoogleOAuthLogin(loginId);
      void rotateServerAccountProxySession(entry.loginEmail);
    }
  }

  async finish(operator: string, id: string, loginId: string, callback: string) {
    const entry = this.sessions.get(operator);
    if (!entry || entry.loginId !== loginId || entry.id !== id || entry.expiresAt <= Date.now())
      throw new BadRequestException("授权会话已失效，请重新授权");
    let url: URL;
    try { url = new URL(callback); }
    catch { throw new BadRequestException("请粘贴完整的本机回调地址"); }
    if (url.origin + url.pathname !== entry.redirectUri || url.searchParams.get("state") !== entry.state ||
        !url.searchParams.get("code") || url.username || url.password)
      throw new BadRequestException("回调地址与本次授权不匹配");
    this.sessions.delete(operator);
    const result = await entry.oauth.submitGoogleOAuthCallback(loginId, url.href);
    if (!result.ok) {
      void rotateServerAccountProxySession(entry.loginEmail);
      throw new BadRequestException(result.error === "邮箱不匹配"
        ? "授权邮箱与子号不一致，未保存 RT" : "未获得有效授权，请重新发起 Google 授权");
    }
    return { saved: true };
  }
}
