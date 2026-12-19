import { beforeEach, expect, it, vi } from "vitest";
import {
  getGlobalProxyUrl,
  proxyRequiredFetch,
} from "../../../leasing/lease-core/egress";
import { checkViaLanguageServer } from "../family-ls";
vi.mock("../family-ls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../family-ls")>()),
  checkViaLanguageServer: vi.fn(),
}));
import { probeHealth } from "../child-health";
import { AgentAccountService } from "../agent-account.service";

vi.mock("../../../leasing/lease-core/egress", () => ({
  getGlobalProxyUrl: vi.fn(),
  proxyRequiredFetch: vi.fn(),
}));
const fetchViaProxy = vi.mocked(proxyRequiredFetch);
const email = "test@example.com";
const probe = () => probeHealth("mock", email);
const reply = (body: object, status = 200) =>
  fetchViaProxy.mockResolvedValueOnce(Response.json(body, { status }));
function eligible() {
  reply({ access_token: "mock", expires_in: 3600 });
  reply({ email, verified_email: true });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getGlobalProxyUrl).mockReturnValue("socks5h://example.invalid");
});
it("refuses direct access", async () => {
  vi.mocked(getGlobalProxyUrl).mockReturnValue(undefined);
  expect((await probe()).stopBatch).toBe(true);
  expect(fetchViaProxy).not.toHaveBeenCalled();
});
it("does not test the wrong identity", async () => {
  reply({ access_token: "mock", expires_in: 3600 });
  reply({ email: "other@example.com" });
  expect((await probe()).health.google).toBe("MISMATCH");
  expect(fetchViaProxy).toHaveBeenCalledTimes(2);
});
it.each(["OK", "VERIFY", "RESTRICTED", "DISABLED", "QUOTA", "ERROR", "PROXY"] as const)(
  "handles LS %s without HTTP generation",
  async (status) => {
    eligible();
    if (status === "OK") reply({ paidTier: { id: "g1-ultra-tier" } });
    vi.mocked(checkViaLanguageServer).mockResolvedValue(status);
    const result = await probe();
    expect(result.health.antigravity).toBe(
      ["PROXY", "QUOTA"].includes(status) ? "ERROR" : status,
    );
    expect(result.health.blocked).toBe(status === "DISABLED");
    expect(result.health.paidTier).toBe(
      status === "OK" ? "g1-ultra-tier" : undefined,
    );
    expect(checkViaLanguageServer).toHaveBeenCalledWith(
      "socks5h://example.invalid",
      "mock",
      expect.any(Number),
      "gemini-3-flash",
      expect.anything(),
    );
    expect(fetchViaProxy).toHaveBeenCalledTimes(status === "OK" ? 3 : 2);
    expect(
      fetchViaProxy.mock.calls.every(
        ([p, url]) =>
          p === "socks5h://example.invalid" && !url.includes("generateContent"),
      ),
    ).toBe(true);
  },
);
it("records currentTier when paidTier is absent and keeps OK when loadCodeAssist fails", async () => {
  eligible();
  reply({ currentTier: { id: "free-tier" } });
  vi.mocked(checkViaLanguageServer).mockResolvedValueOnce("OK");
  const free = await probe();
  expect(free.health.antigravity).toBe("OK");
  expect(free.health.currentTier).toBe("free-tier");
  expect(free.health.paidTier).toBeUndefined();

  eligible();
  fetchViaProxy.mockRejectedValueOnce(new Error("timeout"));
  fetchViaProxy.mockRejectedValueOnce(new Error("timeout"));
  vi.mocked(checkViaLanguageServer).mockResolvedValueOnce("OK");
  const fallback = await probe();
  expect(fallback.status).toBe("VERIFIED");
  expect(fallback.health.antigravity).toBe("OK");
  expect(fallback.health.paidTier).toBeUndefined();
  expect(fallback.health.currentTier).toBeUndefined();
});
it("preserves paid and current tiers separately", async () => {
  eligible();
  reply({ paidTier: { id: "g1-ultra-tier" }, currentTier: { id: "free-tier" } });
  vi.mocked(checkViaLanguageServer).mockResolvedValueOnce("OK");
  expect((await probe()).health).toMatchObject({
    paidTier: "g1-ultra-tier", currentTier: "free-tier",
  });
});
it("stops on unavailable helper without a direct fallback", async () => {
  eligible();
  vi.mocked(checkViaLanguageServer).mockRejectedValue(new Error("offline"));
  expect((await probe()).stopBatch).toBe(true);
  expect(fetchViaProxy).toHaveBeenCalledTimes(2);
});
it("retains a known suspension on ambiguous 403 and coalesces duplicate concurrent checks", async () => {
  const updateMany = vi.fn();
  const service = new AgentAccountService(
    {
      agentAccount: {
        findUnique: async () => ({
          loginEmail: email,
          refreshToken: "mock",
          health: {
            google: "OK",
            antigravity: "DISABLED",
            blocked: true,
            checkedAt: "2026-12-17",
          },
        }),
        updateMany,
      },
      account: { findFirst: async () => null },
    } as any,
    {} as any,
  );
  vi.spyOn(service as any, "readVerificationStore").mockReturnValue({});
  vi.mocked(checkViaLanguageServer).mockClear();
  eligible();
  vi.mocked(checkViaLanguageServer).mockResolvedValue("ERROR");
  const [first, second] = await Promise.all([
    service.checkVerificationStatus("one"),
    service.checkVerificationStatus("one"),
  ]);
  expect(first?.retained).toBe(true);
  expect(second?.retained).toBe(true);
  expect(checkViaLanguageServer).toHaveBeenCalledTimes(1);
  expect(updateMany).not.toHaveBeenCalled();
});

it("uses one family proxy for OAuth, identity and Language Server", async () => {
  const proxy = "http://family.invalid:7085";
  vi.stubEnv("GFA_PROXY_URL", proxy);
  try {
    eligible();
    reply({ paidTier: { id: "g1-ultra-tier" } });
    vi.mocked(checkViaLanguageServer).mockResolvedValueOnce("OK");
    expect((await probe()).health.antigravity).toBe("OK");
    expect(fetchViaProxy.mock.calls.map(call => call[0])).toEqual([proxy, proxy, proxy]);
    expect(vi.mocked(checkViaLanguageServer).mock.calls[0][0]).toBe(proxy);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("pins a sticky {session} per account email across OAuth, identity and Language Server", async () => {
  vi.stubEnv("GFA_PROXY_URL", "socks5h://u-sid-{session}-t-120:p@sg.example.invalid:443");
  try {
    eligible();
    reply({ paidTier: { id: "g1-ultra-tier" } });
    vi.mocked(checkViaLanguageServer).mockResolvedValueOnce("OK");
    expect((await probe()).health.antigravity).toBe("OK");
    const used = [
      ...fetchViaProxy.mock.calls.map(call => call[0]),
      vi.mocked(checkViaLanguageServer).mock.calls[0][0],
    ];
    expect(used).toHaveLength(4);
    expect(used[0]).not.toContain("{session}");
    expect(new Set(used).size).toBe(1);
  } finally {
    vi.unstubAllEnvs();
  }
});
