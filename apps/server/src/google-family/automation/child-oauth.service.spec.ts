import { afterEach, expect, it, vi } from "vitest";
import { ChildOAuthService } from "./child-oauth.service";

vi.mock("../../leasing/lease-core/egress", () => ({
  proxyAwareFetch: (_proxy: unknown, url: string, init: RequestInit) => fetch(url, init),
}));

vi.mock("../../leasing/rosetta/google-api", () => ({
  resolveOAuthCredentials: () => ({ clientId: "test", clientSecret: "test" }),
}));

afterEach(() => vi.unstubAllGlobals());

async function setup(email = "child@example.com") {
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const findUnique = vi.fn().mockResolvedValue({ loginEmail: "Child@example.com", banned: false });
  const service = new ChildOAuthService({ agentAccount: { findUnique, updateMany } } as any);
  const { loginId, authUrl } = await service.start("admin", "child");
  const params = new URL(authUrl).searchParams;
  const callback = params.get("redirect_uri") + "?code=test&state=" + params.get("state");
  const id_token = "h." + Buffer.from(JSON.stringify({email})).toString("base64url") + ".s";
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id_token, refresh_token: "dummy" })));
  return { service, loginId, callback, updateMany };
}

it("binds consent to the operator, child and callback state", async () => {
  const { service, loginId, callback, updateMany } = await setup();
  await expect(service.finish("other", "child", loginId, callback)).rejects.toThrow();
  await expect(service.finish("admin", "other", loginId, callback)).rejects.toThrow();
  await expect(service.finish("admin", "child", loginId, callback + "bad")).rejects.toThrow();
  await expect(service.finish("admin", "child", loginId, "test")).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  expect(updateMany).not.toHaveBeenCalled();
});

it("rejects an unrelated Google account", async () => {
  const { service, loginId, callback, updateMany } = await setup("other@example.com");
  await expect(service.finish("admin", "child", loginId, callback)).rejects.toThrow("邮箱");
  expect(updateMany).not.toHaveBeenCalled();
});

it("saves once without returning the refresh token", async () => {
  const { service, loginId, callback, updateMany } = await setup();
  expect(await service.finish("admin", "child", loginId, callback)).toEqual({ saved: true });
  await expect(service.finish("admin", "child", loginId, callback)).rejects.toThrow();
  expect(updateMany).toHaveBeenCalledTimes(1);
  expect(updateMany.mock.calls[0][0]).toMatchObject({ where: {id: "child"}, data: {refreshToken: "dummy"} });
});
