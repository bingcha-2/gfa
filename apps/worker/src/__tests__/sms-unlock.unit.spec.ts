import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getConfiguredSmsUnlockCodes,
  isSmsUnlockEligible,
  unlockWithSmsService,
} from "../sms-unlock";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sms-unlock", () => {
  it("parses comma/whitespace-separated codes and deduplicates", () => {
    expect(getConfiguredSmsUnlockCodes(" CODE-1, CODE-2\nCODE-1 ; CODE-3 ")).toEqual([
      "CODE-1",
      "CODE-2",
      "CODE-3",
    ]);
  });

  it("only treats phone/QR verification challenges as eligible, never CAPTCHA or bad credentials", () => {
    expect(isSmsUnlockEligible({ success: false, reason: "PHONE_CHALLENGE", detail: "phone" })).toBe(true);
    expect(
      isSmsUnlockEligible({
        success: false,
        reason: "VERIFICATION_REQUIRED",
        detail: "Reached uplevelingstep verification",
      })
    ).toBe(true);
    expect(isSmsUnlockEligible({ success: false, reason: "CAPTCHA", detail: "recaptcha" })).toBe(false);
    expect(isSmsUnlockEligible({ success: false, reason: "ACCOUNT_LOCKED", detail: "disabled" })).toBe(false);
    expect(
      isSmsUnlockEligible({
        success: false,
        reason: "VERIFICATION_REQUIRED",
        detail: "TOTP secret is invalid",
      })
    ).toBe(false);
  });

  it("validates code, submits credentials, and polls until succeeded", async () => {
    const calls: Array<{ url: string; method: string; body?: any }> = [];
    let pollCount = 0;

    vi.stubGlobal("fetch", async (rawUrl: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: rawUrl, method, body });

      if (rawUrl.endsWith("/api/sms-unlock/validate")) {
        return Response.json({
          ok: true,
          serviceEnabled: true,
          items: [
            { code: "USED-1", valid: true, canSubmit: false, mode: "auto_sms", status: "used" },
            { code: "OK-2", valid: true, canSubmit: true, mode: "auto_sms", status: "available" },
          ],
        });
      }
      if (rawUrl.endsWith("/api/sms-unlock/submit")) {
        return Response.json({
          ok: true,
          job: { jobToken: "tok-123", status: "queued" },
        });
      }
      if (rawUrl.includes("/api/sms-unlock/status?token=tok-123")) {
        pollCount += 1;
        return Response.json({
          ok: true,
          job: {
            jobToken: "tok-123",
            status: pollCount >= 2 ? "succeeded" : "running",
            stage: pollCount >= 2 ? "done" : "sms_sent",
          },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const logger = { log: vi.fn(async () => {}) };
    const result = await unlockWithSmsService(
      { loginEmail: "child@gmail.com", loginPassword: "pw", totpSecret: "TOTP123" },
      logger,
      { baseUrl: "https://dispatch.example", codes: ["USED-1", "OK-2"], pollIntervalMs: 1, pollTimeoutMs: 5000 }
    );

    expect(result).toEqual({
      attempted: true,
      resolved: true,
      inputType: "credentials",
      jobToken: "tok-123",
      usedCode: "OK-2",
    });
    expect(calls[1]).toEqual({
      url: "https://dispatch.example/api/sms-unlock/submit",
      method: "POST",
      body: { code: "OK-2", accountLine: "child@gmail.com----pw----TOTP123" },
    });
  });

  it("returns attempted=false when no available code exists", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        ok: true,
        serviceEnabled: true,
        items: [{ code: "USED-1", valid: true, canSubmit: false, mode: "auto_sms", status: "used" }],
      })
    );
    const logger = { log: vi.fn(async () => {}) };
    const result = await unlockWithSmsService(
      { loginEmail: "child@gmail.com", loginPassword: "pw" },
      logger,
      { baseUrl: "https://dispatch.example", codes: ["USED-1"], pollIntervalMs: 1 }
    );
    expect(result.attempted).toBe(false);
    expect(result.resolved).toBe(false);
  });
});

it("distinguishes a local timeout and keeps the order token out of logs", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ canSubmit: true, mode: "auto_sms", code: "test" }))
    .mockResolvedValueOnce(Response.json({ job: { jobToken: "private-token", status: "running" } }));
  vi.stubGlobal("fetch", fetch);
  const logger = { log: vi.fn(async () => {}) };
  const result = await unlockWithSmsService(
    { loginEmail: "test@example.invalid", loginPassword: "test" },
    logger, { baseUrl: "https://example.invalid", codes: ["test"], pollTimeoutMs: 0 }
  );
  expect(result).toMatchObject({ timedOut: true, resolved: false });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(logger.log.mock.calls)).not.toContain("private-token");
});

it("prefers qr_rt mode (passwordless) when QR URL and RT are available", async () => {
  const bodies: any[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith("/api/sms-unlock/validate")) {
      return Response.json({ canSubmit: true, mode: "auto_sms", code: "GUNLOCKSMS-TESTCODE" });
    }
    if (rawUrl.endsWith("/api/sms-unlock/submit")) {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, job: { jobToken: "qr-tok-1", status: "succeeded" } });
    }
    return new Response("not found", { status: 404 });
  });
  const logger = { log: vi.fn(async () => {}) };
  const result = await unlockWithSmsService(
    { loginEmail: "child@gmail.com", loginPassword: "pw" },
    logger,
    {
      baseUrl: "https://dispatch.example",
      codes: ["GUNLOCKSMS-TESTCODE"],
      qrUrl: "https://accounts.google.com/qr/test",
      refreshToken: "1//test-rt",
      pollIntervalMs: 1,
    }
  );
  expect(result).toMatchObject({ attempted: true, resolved: true, inputType: "qr_rt", usedCode: "GUNLOCKSMS-TESTCODE" });
  expect(bodies[0]).toEqual({
    codes: ["GUNLOCKSMS-TESTCODE"],
    inputType: "qr_rt",
    qrItems: [{ qrUrl: "https://accounts.google.com/qr/test", refreshToken: "1//test-rt" }],
  });
  expect(JSON.stringify(logger.log.mock.calls)).not.toContain("1//test-rt");
});

it("uses `code` (not `codes`) for metered GUNLOCKBILL-* in qr_rt mode", async () => {
  const bodies: any[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith("/api/sms-unlock/validate")) {
      return Response.json({ canSubmit: true, mode: "auto_sms", code: "GUNLOCKBILL-METERED" });
    }
    if (rawUrl.endsWith("/api/sms-unlock/submit")) {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, job: { jobToken: "qr-tok-2", status: "succeeded" } });
    }
    return new Response("not found", { status: 404 });
  });
  const logger = { log: vi.fn(async () => {}) };
  const result = await unlockWithSmsService(
    { loginEmail: "child@gmail.com", loginPassword: "" },
    logger,
    {
      baseUrl: "https://dispatch.example",
      codes: ["GUNLOCKBILL-METERED"],
      qrUrl: "SMSTO:12345:code",
      refreshToken: "1//test-rt-2",
      pollIntervalMs: 1,
    }
  );
  expect(result).toMatchObject({ attempted: true, resolved: true, inputType: "qr_rt" });
  expect(bodies[0]).toEqual({
    code: "GUNLOCKBILL-METERED",
    inputType: "qr_rt",
    qrItems: [{ qrUrl: "SMSTO:12345:code", refreshToken: "1//test-rt-2" }],
  });
});

it("auto-clicks try-another-way + QR option from an /challenge/ipe/verify page and submits qr_rt", async () => {
  const bodies: any[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith("/api/sms-unlock/validate")) {
      return Response.json({ canSubmit: true, mode: "auto_sms", code: "GUNLOCKSMS-QRPAGE" });
    }
    if (rawUrl.endsWith("/api/sms-unlock/submit")) {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, job: { jobToken: "qr-tok-3", status: "succeeded" } });
    }
    return new Response("not found", { status: 404 });
  });

  const clicks: string[] = [];
  const evalQueue = ["", "", "https://accounts.google.com/qr/from-ipe"];
  const page: any = {
    url: vi.fn(() => "https://accounts.google.com/v3/signin/challenge/ipe/verify?x=1"),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn(async () => (evalQueue.length ? evalQueue.shift() : "")),
    screenshot: vi.fn().mockResolvedValue(Buffer.from("")),
    locator: vi.fn((selector: string) => {
      const matched = selector.includes("Try another way") || selector.includes("Use your phone to sign in");
      const loc: any = matched
        ? {
            first: () => loc,
            waitFor: vi.fn().mockResolvedValue(undefined),
            click: vi.fn(async () => { clicks.push(selector.includes("Try another way") ? "another" : "qr"); }),
            evaluate: vi.fn().mockResolvedValue(undefined),
            allInnerTexts: vi.fn().mockResolvedValue([]),
          }
        : {
            first: () => loc,
            waitFor: vi.fn().mockRejectedValue(new Error("not visible")),
            click: vi.fn().mockRejectedValue(new Error("not visible")),
            evaluate: vi.fn().mockRejectedValue(new Error("not visible")),
            allInnerTexts: vi.fn().mockResolvedValue([]),
          };
      return loc;
    }),
  };

  const logger = { log: vi.fn(async () => {}) };
  const result = await unlockWithSmsService(
    { loginEmail: "child@gmail.com", loginPassword: "pw" },
    logger,
    {
      baseUrl: "https://dispatch.example",
      codes: ["GUNLOCKSMS-QRPAGE"],
      page,
      refreshToken: "1//rt-ipe",
      pollIntervalMs: 1,
    }
  );

  expect(result).toMatchObject({ attempted: true, resolved: true, inputType: "qr_rt" });
  expect(clicks).toEqual(["another", "qr"]);
  expect(bodies[0]).toEqual({
    codes: ["GUNLOCKSMS-QRPAGE"],
    inputType: "qr_rt",
    qrItems: [{ qrUrl: "https://accounts.google.com/qr/from-ipe", refreshToken: "1//rt-ipe" }],
  });
});

it("reserves distinct single-use codes locally across concurrent unlock calls and releases after completion", async () => {
  const submittedCodes: string[] = [];
  let releaseValidate!: () => void;
  const bothValidated = new Promise<void>((resolve) => {
    let count = 0;
    releaseValidate = () => {
      count += 1;
      if (count >= 2) resolve();
    };
  });

  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const rawUrl = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (rawUrl.endsWith("/api/sms-unlock/validate")) {
      releaseValidate();
      await bothValidated;
      return Response.json({
        ok: true,
        serviceEnabled: true,
        items: (body.codes as string[]).map((code) => ({
          code,
          valid: true,
          canSubmit: true,
          mode: "auto_sms",
          status: "available",
        })),
      });
    }
    if (rawUrl.endsWith("/api/sms-unlock/submit")) {
      const code = body.codes?.[0] ?? body.code;
      submittedCodes.push(code);
      return Response.json({ ok: true, job: { jobToken: `tok-${code}`, status: "succeeded" } });
    }
    return new Response("not found", { status: 404 });
  });

  const logger = { log: vi.fn(async () => {}) };
  const [r1, r2] = await Promise.all([
    unlockWithSmsService(
      { loginEmail: "a@gmail.com", loginPassword: "pw" },
      logger,
      { baseUrl: "https://dispatch.example", codes: ["GUNLOCKSMS-ONE", "GUNLOCKSMS-TWO"], pollIntervalMs: 1 }
    ),
    unlockWithSmsService(
      { loginEmail: "b@gmail.com", loginPassword: "pw" },
      logger,
      { baseUrl: "https://dispatch.example", codes: ["GUNLOCKSMS-ONE", "GUNLOCKSMS-TWO"], pollIntervalMs: 1 }
    ),
  ]);

  expect(r1.resolved).toBe(true);
  expect(r2.resolved).toBe(true);
  expect(new Set(submittedCodes)).toEqual(new Set(["GUNLOCKSMS-ONE", "GUNLOCKSMS-TWO"]));
});

it("automatically switches to the next available code when submit fails due to code conflict", async () => {
  const submittedCodes: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const rawUrl = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (rawUrl.endsWith("/api/sms-unlock/validate")) {
      const list: string[] = body.codes ?? [body.code];
      return Response.json({
        ok: true,
        serviceEnabled: true,
        items: list.map((code) => ({
          code,
          valid: true,
          canSubmit: true,
          mode: "auto_sms",
          status: "available",
        })),
      });
    }
    if (rawUrl.endsWith("/api/sms-unlock/submit")) {
      const code = body.codes?.[0] ?? body.code;
      submittedCodes.push(code);
      if (code === "GUNLOCKSMS-BUSY") {
        return Response.json(
          { ok: false, error: "该兑换码已有进行中的任务，请直接查看进度。" },
          { status: 409 }
        );
      }
      return Response.json({ ok: true, job: { jobToken: "tok-fallback", status: "succeeded" } });
    }
    return new Response("not found", { status: 404 });
  });

  const logger = { log: vi.fn(async () => {}) };
  const result = await unlockWithSmsService(
    { loginEmail: "child@gmail.com", loginPassword: "pw" },
    logger,
    {
      baseUrl: "https://dispatch.example",
      codes: ["GUNLOCKSMS-BUSY", "GUNLOCKSMS-NEXT"],
      qrUrl: "https://accounts.google.com/qr/retry",
      refreshToken: "1//rt-retry",
      pollIntervalMs: 1,
    }
  );

  expect(submittedCodes).toEqual(["GUNLOCKSMS-BUSY", "GUNLOCKSMS-NEXT"]);
  expect(result).toMatchObject({
    attempted: true,
    resolved: true,
    inputType: "qr_rt",
    jobToken: "tok-fallback",
    usedCode: "GUNLOCKSMS-NEXT",
  });
});
