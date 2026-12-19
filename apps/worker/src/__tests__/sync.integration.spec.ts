/**
 * Integration tests for the sync processor.
 *
 * Verifies syncing family members from page to DB.
 * Uses mocked browser/AdsPower with isolated PostgreSQL DB.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cleanDb,
  createTestAccount,
  createTestFamilyGroup,
  createTestTask,
  createMockJob,
  disconnectDb,
  getPrisma,
} from "./helpers";
import { MockAdsPowerClient } from "./mock-adspower";
import { MockWorkerBrowser, createMockPage } from "./mock-browser";
import { MockBrowserPool } from "./mock-browser-pool";

const setup = vi.hoisted(() => ({
  existing: true,
  create: vi.fn(),
  share: vi.fn(),
}));
vi.mock("../ensure-family-group", async importOriginal => ({
  ...await importOriginal<typeof import("../ensure-family-group")>(),
  createGoogleFamily: setup.create,
}));
vi.mock("../ensure-google-one-sharing", () => ({ ensureGoogleOneSharing: setup.share }));

// Mock the browser-context module
vi.mock("../browser-context", () => {
  class InlineMockWorkerBrowser {
    async connect() { return createFakePage(); }
    getPage() { return createFakePage(); }
    async takeScreenshot() { return "/tmp/fake-screenshot.png"; }
    async navigateTo() {}
    async safeGoto() {}
    async disconnect() {}
  }
  function createFakePage(): any {
    const mkLoc = (): any => ({
      count: async () => 1,
      getAttribute: async () => "Google (owner@example.com)",
      first: () => mkLoc(),
      last: () => mkLoc(),
      nth: () => mkLoc(),
      waitFor: async () => {},
      click: async () => {},
      fill: async () => {},
      press: async () => {},
      textContent: async () => "",
      locator: () => mkLoc(),
    });
    return {
      goto: async () => {},
      waitForLoadState: async () => {},
      waitForURL: async () => {},
      waitForTimeout: async () => {},
      url: () => "https://myaccount.google.com/family/details",
      locator: (sel: string) => !setup.existing && (sel === 'a[href*="invitemembers"], a[href*="family/member/"]')
        ? { count: async () => 0 } : mkLoc(),
      evaluate: async () => [],
      screenshot: async () => Buffer.from(""),
    };
  }
  return { WorkerBrowser: InlineMockWorkerBrowser };
});

vi.mock("../scrape-subscription", () => ({
  scrapeSubscriptionInfo: vi.fn(async () => ({
    expiresAt: null,
    status: "SUSPENDED" as const,
  })),
}));

import { processSync } from "../processors/sync.processor";

describe("Sync Processor Integration", () => {
  const db = getPrisma();
  const mockAdspower = new MockAdsPowerClient();
  const mockPool = new MockBrowserPool();
  const workerId = "test-worker-3";

  beforeAll(async () => {
    await cleanDb();
  });

  beforeEach(async () => {
    await cleanDb();
    mockAdspower.reset();
    mockPool.reset();
    setup.existing = true;
    setup.create.mockReset();
    setup.share.mockReset().mockResolvedValue({alreadyEnabled:true});
  });

  afterEach(async () => {
    await cleanDb();
  });

  afterAll(async () => {
    await disconnectDb();
  });

  it.each([
    { existing: false, readOnly: false, verified: true },
    { existing: true, readOnly: false, verified: true },
    { existing: true, readOnly: false, verified: false },
    { existing: false, readOnly: true, verified: true },
  ])("sync setup %o", async ({ existing, readOnly, verified }) => {
    setup.existing = existing;
    setup.share.mockResolvedValue({ alreadyEnabled: verified, activated: false });
    const account = await createTestAccount({loginEmail:"owner@example.com"});
    const group = await createTestFamilyGroup(account.id, {availableSlots:0});
    const data = { accountId: account.id, familyGroupId: group.id, readOnly };
    const task = await createTestTask("SYNC_FAMILY_GROUP", {accountId: account.id, familyGroupId:group.id});
    await processSync(createMockJob(data, {id:task.id}), {
      prisma: db, adspower: mockAdspower as any, pool: mockPool as any, workerId,
    });
    expect(setup.create).toHaveBeenCalledTimes(!existing && !readOnly ? 1 : 0);
    expect(setup.share).toHaveBeenCalledTimes(readOnly ? 0 : 1);
    const result = await db.task.findUniqueOrThrow({where:{id:task.id}});
    expect(result.status).toBe(verified ? "SUCCESS" : "FAILED_FINAL");
    if (!verified) expect(result.lastErrorCode).toBe("FAMILY_SHARING_UNVERIFIED");
    const saved = await db.familyGroup.findUniqueOrThrow({where:{id:group.id}});
    expect(saved.availableSlots).toBe(!existing && readOnly ? 0 : 5);
  });

  it("reports a confirmed free plan separately from roster or toggle failures", async () => {
    const { scrapeSubscriptionInfo } = await import("../scrape-subscription");
    vi.mocked(scrapeSubscriptionInfo).mockResolvedValueOnce({
      status: "SUSPENDED", planName: "免费版 15 GB", expiresAt: null,
    });
    const account = await createTestAccount({ loginEmail: "owner@example.com" });
    const group = await createTestFamilyGroup(account.id, { availableSlots: 0 });
    const data = { accountId: account.id, familyGroupId: group.id, readOnly: false };
    const task = await createTestTask("SYNC_FAMILY_GROUP", { accountId: account.id, familyGroupId: group.id });
    await processSync(createMockJob(data, { id: task.id }), {
      prisma: db, adspower: mockAdspower as any, pool: mockPool as any, workerId,
    });
    expect(setup.share).not.toHaveBeenCalled();
    expect(await db.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      status: "FAILED_FINAL", lastErrorCode: "FAMILY_SHARING_UNAVAILABLE",
    });
    expect((await db.familyGroup.findUniqueOrThrow({ where: { id: group.id } })).availableSlots).toBe(5);
  });

  it("discovers an existing group during read-only alignment without a local group id", async () => {
    const account = await createTestAccount({ loginEmail: "owner@example.com" });
    const task = await createTestTask("SYNC_FAMILY_GROUP", { accountId: account.id });
    const job = createMockJob({ accountId: account.id, familyGroupId: "", readOnly: true }, { id: task.id });
    await processSync(job, { prisma: db, adspower: mockAdspower as any, pool: mockPool as any, workerId });
    const updated = await db.task.findUniqueOrThrow({ where: { id: task.id }, include: { familyGroup: true } });
    expect(updated.status).toBe("SUCCESS");
    expect(updated.familyGroup?.accountId).toBe(account.id);
    expect(updated.familyGroup?.availableSlots).toBe(5);
    expect(updated.familyGroup?.status).toBe("MANUAL_ONLY");
  });

  it("should update Task to SUCCESS and update FamilyGroup counts", async () => {
    const account = await createTestAccount({
      adspowerProfileId: "profile-sync-001",loginEmail:"owner@example.com",
    });
    await db.account.update({
      where: { id: account.id },
      data: {
        subscriptionExpiresAt: new Date("2027-01-01T00:00:00.000Z"),
        subscriptionStatus: "ACTIVE",
      },
    });
    const group = await createTestFamilyGroup(account.id, {
      availableSlots: 5,
    });
    const task = await createTestTask("SYNC_FAMILY_GROUP", {
      familyGroupId: group.id,
      accountId: account.id,
    });

    const job = createMockJob(
      {
        familyGroupId: group.id,
        accountId: account.id,
      },
      { id: task.id }
    );

    const deps = {
      prisma: db,
      adspower: mockAdspower as any,
      pool: mockPool as any,
      workerId,
    };

    await processSync(job, deps);

    // Assert: Task status
    const updatedTask = await db.task.findUnique({ where: { id: task.id } });
    expect(updatedTask!.status).toBe("SUCCESS");
    expect(updatedTask!.workerId).toBe(workerId);

    // Assert: FamilyGroup updated (mock page returns empty array → 0 members)
    const updatedGroup = await db.familyGroup.findUnique({
      where: { id: group.id },
    });
    expect(updatedGroup!.status).toBe("ACTIVE");
    expect(updatedGroup!.memberCount).toBe(0);
    // Google Family has five non-manager seats; the manager is the sixth member.
    expect(updatedGroup!.availableSlots).toBe(5);
    expect(updatedGroup!.lastSyncedAt).not.toBeNull();

    const updatedAccount = await db.account.findUnique({
      where: { id: account.id },
      select: {
        subscriptionExpiresAt: true,
        subscriptionStatus: true,
      },
    });
    expect(updatedAccount!.subscriptionStatus).toBe("SUSPENDED");
    expect(updatedAccount!.subscriptionExpiresAt?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("reports incomplete subscription data separately, retaining the original dispatch time",async()=>{
    const account=await createTestAccount({loginEmail:"owner@example.com"});
    const group=await createTestFamilyGroup(account.id);
    const t=await createTestTask("SYNC_FAMILY_GROUP",{accountId:account.id,familyGroupId:group.id});
    const startedAt=new Date(Date.now()-45678);
    await db.task.update({where:{id:t.id},data:{startedAt}});
    const {scrapeSubscriptionInfo}=await import("../scrape-subscription");
    vi.mocked(scrapeSubscriptionInfo).mockResolvedValueOnce(null);
    await processSync(createMockJob({accountId:account.id,familyGroupId:group.id},{id:t.id}),{prisma:db,adspower:mockAdspower as any,pool:mockPool as any,workerId});
    expect(await db.task.findUniqueOrThrow({where:{id:t.id}})).toMatchObject({startedAt,status:"FAILED_FINAL",lastErrorCode:"SUBSCRIPTION_INCOMPLETE"});
    expect((await db.familyGroup.findUniqueOrThrow({where:{id:group.id}})).lastSyncedAt).not.toBeNull();
  });

  it("should set Task to FAILED_FINAL when Account is not found", async () => {
    const task = await createTestTask("SYNC_FAMILY_GROUP", {});

    const job = createMockJob(
      {
        familyGroupId: "fake-group",
        accountId: "nonexistent-sync-account",
      },
      { id: task.id }
    );

    const deps = {
      prisma: db,
      adspower: mockAdspower as any,
      pool: mockPool as any,
      workerId,
    };

    await processSync(job, deps);

    const updatedTask = await db.task.findUnique({ where: { id: task.id } });
    expect(updatedTask!.status).toBe("FAILED_FINAL");
    expect(updatedTask!.lastErrorCode).toBe("ACCOUNT_NOT_FOUND");
  });

  it("should throw when pool is exhausted", async () => {
    const account = await createTestAccount({
      adspowerProfileId: "profile-sync-pool-test",
    });
    const task = await createTestTask("SYNC_FAMILY_GROUP", {
      accountId: account.id,
    });

    mockPool.exhausted = true;

    const job = createMockJob(
      {
        familyGroupId: "",
        accountId: account.id,
      },
      { id: task.id }
    );

    const deps = {
      prisma: db,
      adspower: mockAdspower as any,
      pool: mockPool as any,
      workerId,
    };

    await expect(processSync(job, deps)).rejects.toThrow("No free profile available");
  });
});
