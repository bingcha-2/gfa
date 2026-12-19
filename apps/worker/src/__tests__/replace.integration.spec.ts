/**
 * Integration tests for the replace processor.
 *
 * Verifies the full replace flow: remove old member + invite new member.
 * Uses mocked browser/AdsPower with real SQLite DB.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cleanDb,
  createTestAccount,
  createTestFamilyGroup,
  createTestOrder,
  createTestTask,
  createMockJob,
  disconnectDb,
  getPrisma,
} from "./helpers";
import { MockAdsPowerClient } from "./mock-adspower";
import { MockWorkerBrowser } from "./mock-browser";
import { MockBrowserPool } from "./mock-browser-pool";

// Mock the browser-context module
const proof = vi.hoisted(()=>({visible:false}));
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
      first: () => mkLoc(),
      last: () => mkLoc(),
      nth: () => mkLoc(),
      waitFor: async () => {},
      isVisible: async () => true,
      click: async () => {},
      fill: async () => {},
      press: async () => {},
      textContent: async () => "",
      innerText: async () => "",
      locator: () => mkLoc(),
    });
    return {
      goto: async () => {},
      waitForLoadState: async () => {},
      waitForURL: async () => {},
      waitForTimeout: async () => {},
      url: () => "https://myaccount.google.com/family/details",
      locator: () => mkLoc(),
      evaluate: async (fn?: unknown) => {
        const source = String(fn ?? "");
        if (source.includes("document.body?.innerText ??")) {
          return "Your family invitation was sent successfully. ".repeat(4);
        }
        if (source.includes("lowerTarget")) return proof.visible?"789":null;
        if (proof.visible && source.includes("cardDescendants")) return [{href:"/family/member/i/789",displayName:"New",leafTexts:["New"]}];
        if (proof.visible && source.includes("leafEls")) return ["new-buyer@example.com"];
        if (source.includes("data-member-role")) return "member";
        if (source.includes("cancelKw")) return true;
        if (source.includes("memberCount")) return 0;
        return [];
      },
      screenshot: async () => Buffer.from(""),
    };
  }
  return { WorkerBrowser: InlineMockWorkerBrowser };
});

import { processReplace } from "../processors/replace.processor";

describe("Replace Processor Integration", () => {
  const db = getPrisma();
  const mockAdspower = new MockAdsPowerClient();
  const mockPool = new MockBrowserPool();
  const workerId = "test-worker-2";

  beforeAll(async () => {
    await cleanDb();
  });

  beforeEach(async () => {
    await cleanDb();
    mockAdspower.reset();
    mockPool.reset();
  });

  afterEach(async () => {
    await cleanDb();
  });

  afterAll(async () => {
    await disconnectDb();
  });

  it.each([true,false])("reports a replacement only with roster proof (%s)", async (visible) => {
    proof.visible=visible;
    const account = await createTestAccount({
      adspowerProfileId: "profile-replace-001",
      loginPassword: "test-password-123",
    });
    const group = await createTestFamilyGroup(account.id, {
      availableSlots: 0,
    });

    // Create a pre-existing member to be removed
    await db.familyMember.create({
      data: {
        familyGroupId: group.id,
        email: "old-member@gmail.com",
        displayName: "Old Member",
        role: "member",
        status: "ACTIVE",
      },
    });

    const order = await createTestOrder({
      userEmail: "new-buyer@example.com",
      familyGroupId: group.id,
      status: "TASK_QUEUED",
    });
    const task = await createTestTask("REPLACE_MEMBER", {
      orderId: order.id,
      familyGroupId: group.id,
      accountId: account.id,
      payload: JSON.stringify({
        orderId: order.id,
        familyGroupId: group.id,
        accountId: account.id,
        targetMemberEmail: "old-member@gmail.com",
        newUserEmail: "new-buyer@example.com",
      }),
    });

    const job = createMockJob(
      {
        orderId: order.id,
        familyGroupId: group.id,
        accountId: account.id,
        targetMemberEmail: "old-member@gmail.com",
        newUserEmail: "new-buyer@example.com",
      },
      { id: task.id }
    );

    const deps = {
      prisma: db,
      adspower: mockAdspower as any,
      pool: mockPool as any,
      workerId,
    };

    await processReplace(job, deps);

    // Assert: Task status
    const updatedTask = await db.task.findUnique({ where: { id: task.id } });
    expect(updatedTask!.status).toBe(visible?"REPLACED_AND_INVITE_SENT":"MANUAL_REVIEW");
    expect(updatedTask!.workerId).toBe(workerId);

    // Assert: Order status
    const updatedOrder = await db.order.findUnique({ where: { id: order.id } });
    expect(updatedOrder!.status).toBe(visible?"INVITE_SENT":"TASK_QUEUED");

    // Assert: Old member marked as REMOVED in DB
    const members = await db.familyMember.findMany({
      where: { familyGroupId: group.id, email: "old-member@gmail.com" },
    });
    expect(members.length).toBe(1);
    expect(members[0].status).toBe("REMOVED");
    expect(members[0].removedAt).not.toBeNull();

    // Browser acquisition is encapsulated by BrowserPool.acquireAndOpen.
    expect(mockPool.acquireCalls).toContain(mockPool.profileId);
    expect(mockPool.releaseCalls).toContain(mockPool.profileId);
  });

  it("should set Task to FAILED_FINAL when Account is not found", async () => {
    const task = await createTestTask("REPLACE_MEMBER", {});

    const job = createMockJob(
      {
        orderId: undefined,
        familyGroupId: "fake-group",
        accountId: "nonexistent-replace-account",
        targetMemberEmail: "old@example.com",
        newUserEmail: "new@example.com",
      },
      { id: task.id }
    );

    const deps = {
      prisma: db,
      adspower: mockAdspower as any,
      pool: mockPool as any,
      workerId,
    };

    await processReplace(job, deps);

    const updatedTask = await db.task.findUnique({ where: { id: task.id } });
    expect(updatedTask!.status).toBe("FAILED_FINAL");
    expect(updatedTask!.lastErrorCode).toBe("ACCOUNT_NOT_FOUND");
  });

  it("should throw when pool is exhausted", async () => {
    const account = await createTestAccount({
      adspowerProfileId: "profile-replace-pool-test",
    });
    const task = await createTestTask("REPLACE_MEMBER", {
      accountId: account.id,
    });

    // Simulate pool exhaustion
    mockPool.exhausted = true;

    const job = createMockJob(
      {
        orderId: undefined,
        familyGroupId: "fake-group",
        accountId: account.id,
        targetMemberEmail: "old@example.com",
        newUserEmail: "new@example.com",
      },
      { id: task.id }
    );

    const deps = {
      prisma: db,
      adspower: mockAdspower as any,
      pool: mockPool as any,
      workerId,
    };

    await expect(processReplace(job, deps)).rejects.toThrow("No free profile available");

    const updatedTask = await db.task.findUnique({ where: { id: task.id } });
    expect(updatedTask!.status).toBe("FAILED_RETRYABLE");
    expect(updatedTask!.lastErrorCode).toBe("PROFILE_ACQUIRE_FAILED");
  });
});
