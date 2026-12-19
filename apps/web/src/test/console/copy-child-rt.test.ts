import { afterEach, expect, it, vi } from "vitest";
import { apiRequest } from "@/lib/console/client-api";
import { canCopyChildRt, copyChildRt } from "@/lib/console/copy-child-rt";

vi.mock("@/lib/console/client-api", () => ({ apiRequest: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

it("uses child-management permissions", () => {
  expect(canCopyChildRt({role: "OPERATIONS", permissions: ["groups"]})).toBe(false);
  expect(canCopyChildRt({role: "OPERATIONS", permissions: ["agent_service"]})).toBe(true);
  expect(canCopyChildRt({role: "SUPPORT", permissions: ["agent_service"]})).toBe(false);
  expect(canCopyChildRt({role: "SUPER_ADMIN", permissions: []})).toBe(true);
});

it("copies the same three JSON fields for a matching child", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", {clipboard: {writeText}});
  vi.mocked(apiRequest).mockResolvedValue({email: "child@example.org", motherEmail: "owner@example.org", refreshToken: "fixture"});
  await copyChildRt("sample", "Child@example.org");
  expect(apiRequest).toHaveBeenCalledWith("agent-accounts/sample/token");
  expect(writeText).toHaveBeenCalledWith(JSON.stringify({email:"child@example.org", mother_email:"owner@example.org", refresh_token:"fixture"}));
});

it("does not overwrite the clipboard on mismatch or missing authorization", async () => {
  const writeText = vi.fn();
  vi.stubGlobal("navigator", {clipboard: {writeText}});
  vi.mocked(apiRequest).mockResolvedValueOnce({email:"other@example.org", refreshToken:"fixture"})
    .mockResolvedValueOnce({email:"child@example.org", refreshToken:""});
  await expect(copyChildRt("sample", "child@example.org")).rejects.toThrow("刷新名单");
  await expect(copyChildRt("sample", "child@example.org")).rejects.toThrow("还没有保存");
  expect(writeText).not.toHaveBeenCalled();
});
