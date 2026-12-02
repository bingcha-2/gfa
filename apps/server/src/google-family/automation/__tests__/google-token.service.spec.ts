import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_TOKEN_SOURCE, openGoogleToken, sealGoogleToken, type GoogleTokenResult } from "@gfa/shared";
import { GoogleTokenService } from "../google-token.service";
import { GoogleTokenController } from "../google-token.controller";
import { AutomationService } from "../automation.service";
import { ROLES_KEY } from "../../../shared/auth/roles.decorator";
import { PERMISSIONS_KEY } from "../../../shared/auth/permissions.decorator";

let prisma: any;
let queue: any;
let service: GoogleTokenService;
const secret = "test-secret-".repeat(4);
const result: GoogleTokenResult = { access_token: "access", refresh_token: "refresh", email: "owner@gmail.com", token_type: "Bearer", expires_in: 3600, obtained_at: 1000, expires_at: 3601000, profile: "custom", client_id: "custom-client", scope: "openid email profile" };
const dto = { email: "Owner@gmail.com", password: "password-secret", totpSecret: "totp-secret", oauthProfile: "custom" as const };

beforeEach(() => {
  vi.stubEnv("JWT_SECRET", secret);
  vi.stubEnv("GOOGLE_TOKEN_CLIENT_ID", "custom-client");
  vi.stubEnv("GOOGLE_TOKEN_CLIENT_SECRET", "oauth-secret");
  vi.stubEnv("GOOGLE_TOKEN_REDIRECT_URI", "http://127.0.0.1:19876/oauth-callback");
  vi.stubEnv("GOOGLE_TOKEN_SCOPES", "");
  vi.stubEnv("GOOGLE_CHROME_CLIENT_ID", "");
  vi.stubEnv("GOOGLE_CHROME_CLIENT_SECRET", "");
  prisma = { task: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue({ id: "task-1" }), update: vi.fn().mockResolvedValue({}), findUnique: vi.fn() } };
  queue = { add: vi.fn().mockResolvedValue({}) };
  service = new GoogleTokenService(prisma, queue);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("Google token console", () => {
  it("offers diagnostic mode until browser client credentials are configured", async () => {
    expect(service.config().profiles.find((p) => p.profile === "chrome-dice")).toMatchObject({ available: true, readyForExchange: false });
    await service.start({ ...dto, oauthProfile: "chrome-dice" });
    expect(queue.add.mock.calls[0][1].googleTokenOAuth).toMatchObject({ profile: "chrome-dice", clientId: "", redirectUri: "" });
    vi.stubEnv("GOOGLE_CHROME_CLIENT_ID", "12345.apps.googleusercontent.com");
    expect(service.config().profiles.find((p) => p.profile === "chrome-dice")?.available).toBe(false);
    vi.stubEnv("GOOGLE_CHROME_CLIENT_SECRET", "browser-secret");
    expect(service.config().profiles.find((p) => p.profile === "chrome-dice")).toMatchObject({ readyForExchange: true });
    expect(JSON.stringify(service.config())).not.toContain("browser-secret");
  });
  it("exports the requested JSON schema only for verified browser RTs", async () => {
    const verified: GoogleTokenResult = { ...result, profile: "chrome-dice", account_id: "12345", refresh_token: "1//real-rt", refresh_verified_at: Date.now(), aux_email: "recovery@example.com", login_status: "not_tested" };
    prisma.task.findUnique.mockResolvedValue({ source: GOOGLE_TOKEN_SOURCE, status: "SUCCESS", payload: JSON.stringify({ tokenCiphertext: await sealGoogleToken(verified, secret, "task-1") }), logs: [] });
    expect(await service.export(["task-1"])).toEqual([{ email: result.email, refresh_token: "1//real-rt", aux_email: "recovery@example.com" }]);
    for (const unverified of [result, { ...verified, refresh_verified_at: undefined }]) {
      prisma.task.findUnique.mockResolvedValue({ source: GOOGLE_TOKEN_SOURCE, status: "SUCCESS", payload: JSON.stringify({ tokenCiphertext: await sealGoogleToken(unverified, secret, "task-1") }), logs: [] });
      await expect(service.export(["task-1"])).rejects.toThrow("续取核验");
    }
  });
  it("exports the literal null string for absent auxiliary email and rejects duplicate accounts", async () => {
    const verified: GoogleTokenResult = { ...result, profile: "chrome-dice", account_id: "12345", refresh_verified_at: Date.now() };
    prisma.task.findUnique.mockImplementation(async ({ where }: any) => ({ source: GOOGLE_TOKEN_SOURCE, status: "SUCCESS", payload: JSON.stringify({ tokenCiphertext: await sealGoogleToken(verified, secret, where.id) }), logs: [] }));
    expect(await service.export(["task-1"])).toEqual([{ email: result.email, refresh_token: result.refresh_token, aux_email: "null" }]);
    await expect(service.export(["task-1", "task-2"])).rejects.toThrow("同一邮箱");
  });
  it("requires an operator role and permission and never publishes the client secret", () => {
    expect(Reflect.getMetadata(ROLES_KEY, GoogleTokenController)).toEqual(["ADMIN", "OPERATIONS"]);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, GoogleTokenController)).toEqual(["agent_service"]);
    expect(JSON.stringify(service.config())).not.toContain("oauth-secret");
    vi.stubEnv("GOOGLE_TOKEN_CLIENT_ID", "");
    expect(service.config().profiles[1].available).toBe(false);
  });
  it("queues private credentials with cleanup and stores only safe metadata", async () => {
    expect(await service.start(dto)).toMatchObject({ taskId: "task-1", email: "owner@gmail.com" });
    const stored = prisma.task.create.mock.calls[0][0].data;
    expect(stored.source).toBe(GOOGLE_TOKEN_SOURCE);
    expect(stored.payload).not.toMatch(/password-secret|totp-secret|oauth-secret/);
    const [, job, options] = queue.add.mock.calls[0];
    expect(job.credentials.password).toBe("password-secret");
    expect(job.googleTokenOAuth.clientId).toBe("custom-client");
    expect(options).toMatchObject({ attempts: 1, removeOnComplete: true, removeOnFail: true });
  });
  it.each(["https://evil.example/callback", "http://127.0.0.1/callback?x=1", "http://user@localhost/callback"])("rejects unsupported callback: %s", async (redirect) => {
    vi.stubEnv("GOOGLE_TOKEN_REDIRECT_URI", redirect);
    await expect(service.start(dto)).rejects.toThrow("loopback");
    expect(queue.add).not.toHaveBeenCalled();
  });
  it("reuses an active task after a pool profile has been allocated and rejects changed settings", async () => {
    const meta = { email: "owner@gmail.com", clientId: "custom-client", scope: "openid email profile", redirectUri: "http://127.0.0.1:19876/oauth-callback", profileId: "allocated" };
    prisma.task.findMany.mockResolvedValue([{ id: "existing", status: "RUNNING", payload: JSON.stringify(meta) }]);
    expect(await service.start(dto)).toMatchObject({ taskId: "existing", reused: true });
    expect(queue.add).not.toHaveBeenCalled();
    await expect(service.start({ ...dto, profileId: "different" })).rejects.toThrow("已有其他配置");
  });
  it("makes queue failure terminal instead of leaving a forever-pending task", async () => {
    queue.add.mockRejectedValue(new Error("redis down"));
    await expect(service.start(dto)).rejects.toThrow("入队失败");
    expect(prisma.task.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED_FINAL" }) }));
  });
  it("returns plaintext only through the private status endpoint", async () => {
    const task = { id: "task-1", source: GOOGLE_TOKEN_SOURCE, status: "SUCCESS", payload: JSON.stringify({ email: result.email, tokenCiphertext: await sealGoogleToken(result, secret, "task-1") }), logs: [] };
    prisma.task.findUnique.mockResolvedValue(task);
    expect((await service.status("task-1")).result).toEqual(result);
    await expect(new AutomationService(prisma, queue).getTaskStatus("task-1")).rejects.toThrow("Task not found");
    prisma.task.findUnique.mockResolvedValue({ ...task, source: "manual" });
    await expect(service.status("task-1")).rejects.toThrow("不存在");
  });
  it("refreshes and retains the refresh token without persisting plaintext", async () => {
    let payload = JSON.stringify({ email: result.email, tokenCiphertext: await sealGoogleToken(result, secret, "task-1") });
    prisma.task.findUnique.mockImplementation(async () => ({ id: "task-1", source: GOOGLE_TOKEN_SOURCE, status: "SUCCESS", payload, logs: [] }));
    prisma.task.update.mockImplementation(async ({ data }: any) => { payload = data.payload; });
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "new-access", expires_in: 3600 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ email: result.email, email_verified: true })));
    vi.stubGlobal("fetch", fetcher);
    const refreshed: any = await service.refresh("task-1");
    expect(refreshed.result).toMatchObject({ access_token: "new-access", refresh_token: "refresh" });
    expect(payload).not.toContain("new-access");
    expect((await openGoogleToken(JSON.parse(payload).tokenCiphertext, secret, "task-1")).access_token).toBe("new-access");
  });
  it("keeps the previous encrypted token when a refresh fails", async () => {
    prisma.task.findUnique.mockResolvedValue({ source: GOOGLE_TOKEN_SOURCE, status: "SUCCESS", payload: JSON.stringify({ tokenCiphertext: await sealGoogleToken(result, secret, "task-1") }), logs: [] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })));
    await expect(service.refresh("task-1")).rejects.toThrow("invalid_grant");
    expect(prisma.task.update).not.toHaveBeenCalled();
  });
});
