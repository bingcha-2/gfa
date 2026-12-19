import "reflect-metadata";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

it.each([false, true])("leasing schedule registration enabled=%s", async enabled => {
  vi.stubEnv("LEASING_BACKGROUND_JOBS", String(enabled));
  const { LeasingCron, LeasingInterval } = await import("./leasing-background");
  class Jobs {
    @LeasingCron("* * * * *") hourly() {}
    @LeasingInterval(60000) refresh() {}
  }
  for (const fn of [Jobs.prototype.hourly, Jobs.prototype.refresh])
    expect(Reflect.hasMetadata("SCHEDULER_TYPE", fn)).toBe(enabled);
});

it("keeps cached reads and skips bootstrap and polling requests when stopped", async () => {
  vi.stubEnv("LEASING_BACKGROUND_JOBS", "false");
  const { GatewayPoolService } = await import("../leasing/gateway-pool/gateway-pool.service");
  const { PricingService, refreshModelPricing } = await import("./pricing/pricing.module");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected HTTP"));
  const row = {enabled:true, keyCipher:"unused", modelsJson:'["cached"]'};
  const db = {
    gatewayMotherAccount:{findMany:vi.fn().mockResolvedValue([]),findUnique:vi.fn().mockResolvedValue(row)},
    siteSetting:{findUnique:vi.fn().mockResolvedValue(null)},
  };
  const pool = new GatewayPoolService(db as any);
  pool.onApplicationBootstrap();
  expect(db.gatewayMotherAccount.findMany).not.toHaveBeenCalled();
  expect(await pool.quotaSnapshot("id")).toBe(row);
  expect(await pool.refreshModels("id")).toEqual(["cached"]);
  await new PricingService(db as any).onModuleInit();
  await refreshModelPricing();
  expect(fetch).not.toHaveBeenCalled();
});
