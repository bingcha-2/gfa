import { afterEach, describe, expect, it, vi } from "vitest";

const proxyAwareFetch = vi.hoisted(() => vi.fn());
vi.mock("../../../leasing/lease-core/egress", () => ({
  isLocalUrl: () => false,
  proxyAwareFetch,
}));

import { AgentAccountService } from "../agent-account.service";

afterEach(() => {
  proxyAwareFetch.mockReset();
  vi.restoreAllMocks();
});

describe("AgentAccountService.validateSmsUnlockCodes", () => {
  it("validates more than 10 codes in batches of 10 including a trailing single-code batch", async () => {
    const payloads: any[] = [];
    proxyAwareFetch.mockImplementation(async (_proxy: unknown, _url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      payloads.push(body);
      if (body.code) {
        return Response.json({
          ok: true,
          serviceEnabled: true,
          code: body.code,
          valid: true,
          canSubmit: true,
          mode: "auto_sms",
          status: "available",
          pollTimeoutSec: 210,
        });
      }
      return Response.json({
        ok: true,
        serviceEnabled: true,
        pollTimeoutSec: 180,
        items: (body.codes as string[]).map((code, idx) => ({
          code,
          valid: true,
          canSubmit: idx % 2 === 0,
          mode: "auto_sms",
          status: idx % 2 === 0 ? "available" : "used",
        })),
      });
    });

    const svc = new AgentAccountService({} as never, {} as never) as any;
    const codes = Array.from({ length: 11 }, (_, i) => `GUNLOCKSMS-CODE-${String(i + 1).padStart(2, "0")}`);
    const result = await svc.validateSmsUnlockCodes(codes);

    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toEqual({ codes: codes.slice(0, 10) });
    expect(payloads[1]).toEqual({ code: codes[10] });
    expect(result.serviceEnabled).toBe(true);
    expect(result.pollTimeoutSec).toBe(210);
    expect(result.itemByCode.size).toBe(11);
    expect(result.itemByCode.get(codes[10])).toMatchObject({ valid: true, canSubmit: true, status: "available" });
    expect(result.usableItems.map((x: any) => x.code)).toEqual([
      codes[0],
      codes[2],
      codes[4],
      codes[6],
      codes[8],
      codes[10],
    ]);
  });
});
