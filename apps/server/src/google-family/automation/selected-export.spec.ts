import { expect, it, vi } from "vitest";
import { AgentAccountService } from "./agent-account.service";

it("rejects missing or malformed selections before querying any credentials", async () => {
  const findMany = vi.fn();
  const service = new AgentAccountService({agentAccount: {findMany}} as never, {} as never);
  for (const ids of [undefined, null, [], "all", [" "], ["a", 2]]) {
    await expect(service.exportRefreshTokens(ids)).rejects.toThrow("请先勾选");
  }
  expect(findMany).not.toHaveBeenCalled();
});

it("limits the query to selected enabled rows and keeps the JSON shape", async () => {
  const findMany = vi.fn().mockResolvedValue([
    {loginEmail: "a@example.com", refreshToken: "test-only"},
    {loginEmail: "b@example.com", refreshToken: " "},
  ]);
  const prisma = {agentAccount: {findMany}, familyMember: {findMany: async () => []}};
  const service = new AgentAccountService(prisma as never, {} as never);
  expect(await service.exportRefreshTokens(["a", "a", "b"])).toEqual([
    {email: "a@example.com", mother_email: null, refresh_token: "test-only"},
  ]);
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: {archivedAt: null, id: {in: ["a", "b"]}, banned: false, refreshToken: {not: null}},
  }));
});
