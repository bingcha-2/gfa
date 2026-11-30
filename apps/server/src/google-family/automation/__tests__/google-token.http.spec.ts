import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Module, ValidationPipe } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { PassportModule, PassportStrategy } from "@nestjs/passport";
import { ExtractJwt, Strategy } from "passport-jwt";
import { ExportGoogleTokenDto, GoogleTokenController, StartGoogleTokenDto } from "../google-token.controller";
import { GoogleTokenService } from "../google-token.service";
import { JwtAuthGuard } from "../../../shared/auth/jwt-auth.guard";
import { RolesGuard } from "../../../shared/auth/roles.guard";

const secret = "http-test-key-".repeat(4);
const tokens = { config: vi.fn(() => ({ profiles: [] })), start: vi.fn(() => ({ taskId: "synthetic-task", status: "PENDING" })), status: vi.fn(), refresh: vi.fn(), export: vi.fn(() => []) };
class TestJwtStrategy extends PassportStrategy(Strategy) {
  constructor() { super({ jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(), secretOrKey: secret }); }
  validate(payload: unknown) { return payload; }
}
// Vitest/esbuild omits TypeScript's design metadata; production tsc emits it.
Reflect.defineMetadata("design:paramtypes", [GoogleTokenService], GoogleTokenController);
Reflect.defineMetadata("design:paramtypes", [StartGoogleTokenDto], GoogleTokenController.prototype, "start");
Reflect.defineMetadata("design:paramtypes", [ExportGoogleTokenDto], GoogleTokenController.prototype, "export");
@Module({
  imports: [PassportModule], controllers: [GoogleTokenController], providers: [
    TestJwtStrategy, { provide: GoogleTokenService, useValue: tokens },
    { provide: APP_GUARD, useClass: JwtAuthGuard }, { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
class TestModule {}

let app: Awaited<ReturnType<typeof NestFactory.create>>;
let base: string;
const jwt = new JwtService({ secret });
function auth(role: string, permissions?: string[]) { return { authorization: `Bearer ${jwt.sign({ sub: "test-operator", role, permissions })}` }; }
beforeAll(async () => {
  app = await NestFactory.create(TestModule, { logger: false });
  app.setGlobalPrefix("api");
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, "127.0.0.1");
  base = `${await app.getUrl()}/api/console/google-tokens`;
});
afterAll(async () => { await app?.close(); });

describe("Google token HTTP access contract", () => {
  it("rejects anonymous requests for every token route", async () => {
    for (const [path, method] of [["config", "GET"], ["start", "POST"], ["export", "POST"], ["synthetic-task", "GET"], ["synthetic-task/refresh", "POST"]]) {
      expect((await fetch(`${base}/${path}`, { method })).status).toBe(401);
    }
  });
  it("enforces operator role AND agent_service permission", async () => {
    expect((await fetch(`${base}/config`, { headers: auth("SUPPORT", ["agent_service"]) })).status).toBe(403);
    expect((await fetch(`${base}/config`, { headers: auth("OPERATIONS", ["orders"]) })).status).toBe(403);
    for (const role of ["ADMIN", "OPERATIONS", "SUPER_ADMIN"]) {
      const response = await fetch(`${base}/config`, { headers: auth(role, ["agent_service"]) });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });
  it("validates start inputs and strips attempts to inject OAuth clients or secrets", async () => {
    const headers = { ...auth("ADMIN", ["agent_service"]), "content-type": "application/json" };
    const bad = await fetch(`${base}/start`, { method: "POST", headers, body: JSON.stringify({ email: "bad-email", password: "x", oauthProfile: "unknown" }) });
    expect(bad.status).toBe(400);
    const response = await fetch(`${base}/start`, { method: "POST", headers, body: JSON.stringify({ email: "owner@gmail.com", password: "", oauthProfile: "custom", googleTokenOAuth: { clientId: "injected" }, clientSecret: "injected" }) });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(tokens.start).toHaveBeenLastCalledWith(expect.objectContaining({ email: "owner@gmail.com", password: "", oauthProfile: "custom" }));
    expect(tokens.start.mock.calls.at(-1)?.[0]).not.toHaveProperty("googleTokenOAuth");
    expect(tokens.start.mock.calls.at(-1)?.[0]).not.toHaveProperty("clientSecret");
  });
  it("validates export bounds, permissions and no-store response", async () => {
    const headers = { ...auth("ADMIN", ["agent_service"]), "content-type": "application/json" };
    for (const body of [{ taskIds: [] }, { taskIds: ["a", "a"] }, { taskIds: [1] }, { taskIds: Array.from({ length: 101 }, (_, i) => String(i)) }]) {
      expect((await fetch(`${base}/export`, { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(400);
    }
    expect((await fetch(`${base}/export`, { method: "POST", headers: { ...headers, ...auth("SUPPORT", ["agent_service"]) }, body: JSON.stringify({ taskIds: ["task"] }) })).status).toBe(403);
    const response = await fetch(`${base}/export`, { method: "POST", headers, body: JSON.stringify({ taskIds: ["task"] }) });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(tokens.export).toHaveBeenCalledWith(["task"]);
  });
});
