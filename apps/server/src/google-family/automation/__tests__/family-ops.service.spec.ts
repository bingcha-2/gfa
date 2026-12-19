import { describe, expect, it, vi } from "vitest";
import { AgentAccountService } from "../agent-account.service";
import { FamilyOpsService } from "../family-ops.service";
import { ProbeExecutionQueue } from "../probe-queue";

describe("ProbeExecutionQueue", () => {
  it("caps concurrency at maxConcurrent and deduplicates identical keys", async () => {
    const q = new ProbeExecutionQueue(2);
    let active = 0;
    let maxObserved = 0;
    const runs: string[] = [];

    const mkTask = (label: string, ms: number) => async () => {
      runs.push(label);
      active++;
      maxObserved = Math.max(maxObserved, active);
      await new Promise((r) => setTimeout(r, ms));
      active--;
      return label;
    };

    const results = await Promise.all([
      q.run("child:1", mkTask("1a", 25)),
      q.run("child:1", mkTask("1b", 25)), // deduplicated!
      q.run("child:2", mkTask("2", 25)),
      q.run("child:3", mkTask("3", 25)),
      q.run("mother:4", mkTask("4", 25)),
    ]);

    expect(maxObserved).toBeLessThanOrEqual(2);
    expect(runs).toEqual(["1a", "2", "3", "4"]);
    expect(results).toEqual(["1a", "1a", "2", "3", "4"]);
  });
});

describe("AgentAccountService.bulkImport v2", () => {
  it("captures inline 1// refreshToken and reports existing/archived conflicts without overwriting by default", async () => {
    const create = vi.fn(async () => ({ id: "new-1" }));
    const update = vi.fn();
    const prisma = {
      agentAccount: {
        findMany: vi.fn(async () => [
          {
            id: "arch-1",
            loginEmail: "archived@example.com",
            archivedAt: new Date("2026-12-18T00:00:00Z"),
            archiveReason: "AG_DISABLED",
            archiveNote: "Antigravity 已停用",
            status: "IN_GROUP",
            pool: "pending",
            banned: false,
            refreshToken: "1//oldtoken12345678901234567890",
            health: { google: "OK", antigravity: "DISABLED", blocked: true, checkedAt: "2026-12-18" },
          },
        ]),
        create,
        update,
      },
      familyMember: {
        findMany: vi.fn(async () => []),
      },
    };
    const service = new AgentAccountService(prisma as any, {} as any);

    const res = await service.bulkImport([
      "archived@example.com----newpwd----JBSWY3DPEHPK3PXP",
      "fresh@example.com|pw123|rec@example.com|https://2fa.live/tok/JBSWY3DPEHPK3PXP|1//0gABCDEF12345678901234567890_rt|US",
    ]);

    expect(res.created).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.updated).toBe(0);
    expect(update).not.toHaveBeenCalled();
    expect(res.existingDetails).toHaveLength(1);
    expect(res.existingDetails[0]).toMatchObject({
      email: "archived@example.com",
      archived: true,
      archiveReason: "AG_DISABLED",
      hasToken: true,
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          loginEmail: "fresh@example.com",
          loginPassword: "pw123",
          totpSecret: "JBSWY3DPEHPK3PXP",
          recoveryEmail: "rec@example.com",
          refreshToken: "1//0gABCDEF12345678901234567890_rt",
          status: "PHONE_VERIFIED",
        }),
      }),
    );
  });
});

describe("FamilyOpsService", () => {
  it("pairMotherAndChildren stops on existing conflict by default and enqueues 1 combined sync task for new pair", async () => {
    const syncAdd = vi.fn(async () => {});
    const taskCreate = vi.fn(async ({ data }) => ({ id: "task-pair-1", ...data }));
    let motherExists = true;
    const prisma = {
      account: {
        findFirst: vi.fn(async () =>
          motherExists
            ? {
                id: "m-1",
                loginEmail: "mom@example.com",
                archivedAt: new Date("2026-12-17T00:00:00Z"),
                archiveReason: "SUBSCRIPTION_EXPIRED",
                archiveNote: null,
                status: "HEALTHY",
                subscriptionPlan: "Free",
                subscriptionStatus: "EXPIRED",
                refreshToken: null,
                health: null,
                familyGroups: [{ id: "g-1" }],
              }
            : null,
        ),
        create: vi.fn(async () => ({
          id: "m-new",
          loginEmail: "mom@example.com",
          refreshToken: null,
          familyGroups: [{ id: "g-new" }],
        })),
      },
      agentAccount: {
        findMany: vi.fn(async () => []),
        create: vi.fn(async ({ data }) => ({ id: "c-new", ...data })),
      },
      task: { create: taskCreate },
    };

    const ops = new FamilyOpsService(prisma as any, {} as any, { add: syncAdd } as any, {} as any);

    // 1) Existing archived mother without overwriteExisting -> conflict reported, nothing overwritten or queued
    const conflictRes = await ops.pairMotherAndChildren({
      motherLine: "mom@example.com----pass123",
      childLines: ["kid@example.com----kidpass----JBSWY3DPEHPK3PXP"],
    });
    expect(conflictRes.conflict).toBe(true);
    expect(conflictRes.queued).toBe(false);
    expect(conflictRes.motherConflict).toMatchObject({
      email: "mom@example.com",
      archived: true,
      archiveReason: "SUBSCRIPTION_EXPIRED",
    });
    expect(syncAdd).not.toHaveBeenCalled();

    // 2) Brand-new mother + child -> 1 SYNC_FAMILY_GROUP task with inviteEmails + pairChildIds + captureMotherRt
    motherExists = false;
    const queuedRes = await ops.pairMotherAndChildren({
      motherLine: "mom@example.com----pass123",
      childLines: ["kid@example.com----kidpass----JBSWY3DPEHPK3PXP"],
      disableSmsUnlock: true,
    });
    expect(queuedRes.conflict).toBe(false);
    expect(queuedRes.queued).toBe(true);
    expect(syncAdd).toHaveBeenCalledTimes(1);
    expect(syncAdd.mock.calls[0][1]).toMatchObject({
      taskId: "task-pair-1",
      accountId: "m-new",
      familyGroupId: "g-new",
      readOnly: false,
      captureMotherRt: true,
      inviteEmails: ["kid@example.com"],
      pairChildIds: ["c-new"],
      disableSmsUnlock: true,
    });
  });

  it("evictFreeMothers queues REMOVE_MEMBER batch for free-tier mother without archiving mother", async () => {
    const removeAdd = vi.fn(async () => {});
    const accountUpdate = vi.fn();
    const prisma = {
      familyGroup: {
        findMany: vi.fn(async () => [
          {
            id: "g-free",
            account: {
              id: "m-free",
              loginEmail: "freemom@example.com",
              subscriptionPlan: "Google AI Ultra",
              subscriptionStatus: "ACTIVE",
              subscriptionExpiresAt: new Date(Date.now() + 86400_000),
              health: {
                google: "OK",
                antigravity: "OK",
                paidTier: "free-tier",
                blocked: false,
                checkedAt: "2026-12-18",
              },
            },
            members: [
              { id: "mem-owner", email: "freemom@example.com", role: "Family manager", status: "ACTIVE" },
              { id: "mem-c1", email: "c1@example.com", role: "Member", status: "ACTIVE" },
              { id: "mem-c2", email: "c2@example.com", role: "Member", status: "PENDING" },
            ],
          },
        ]),
      },
      account: { update: accountUpdate },
      operationBatch: { create: vi.fn(async () => ({ id: "batch-evict-1" })) },
      task: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async ({ data }) => ({ id: "rm-" + data.operationKey, ...data })),
      },
    };
    const ops = new FamilyOpsService(prisma as any, {} as any, {} as any, { add: removeAdd } as any);

    const res = await ops.evictFreeMothers();
    expect(res.motherArchived).toBe(false);
    expect(res.batchId).toBe("batch-evict-1");
    expect(res.queuedCount).toBe(2);
    expect(accountUpdate).not.toHaveBeenCalled();
    expect(removeAdd).toHaveBeenCalledTimes(2);

    // Rejects unscoped forcePaidEvict without explicit motherEmails or groupIds
    await expect(ops.evictFreeMothers({ forcePaidEvict: true })).rejects.toThrow("必须显式指定");
  });

  it("buildExport defaults child-rt to in_group and produces archived Chinese summary line", async () => {
    const prisma = {
      agentAccount: {
        findMany: vi.fn(async ({ where }: any) => {
          if (where?.archivedAt?.not === null) {
            return [
              {
                id: "ac-1",
                loginEmail: "deadchild@example.com",
                archivedAt: new Date("2026-12-18T02:00:00Z"),
                archiveReason: "AG_DISABLED",
                archiveNote: "403 disabled",
                banned: true,
                lastTaskId: null,
                health: null,
              },
            ];
          }
          return [
            {
              id: "c-in",
              loginEmail: "ingroup@example.com",
              banned: false,
              refreshToken: "1//rt_in_group",
              health: { google: "OK", antigravity: "OK", paidTier: "g1-ultra-tier", blocked: false, checkedAt: "2026-12-18" },
            },
            {
              id: "c-out",
              loginEmail: "standby@example.com",
              banned: false,
              refreshToken: "1//rt_standby_not_in_group",
              health: { google: "OK", antigravity: "OK", paidTier: "free-tier", blocked: false, checkedAt: "2026-12-18" },
            },
          ];
        }),
      },
      familyMember: {
        findMany: vi.fn(async () => [
          {
            email: "ingroup@example.com",
            status: "ACTIVE",
            familyGroup: {
              account: {
                loginEmail: "ultramom@example.com",
                subscriptionPlan: "Google AI Ultra",
                subscriptionStatus: "ACTIVE",
                health: null,
              },
            },
          },
        ]),
      },
      account: {
        findMany: vi.fn(async () => [
          {
            id: "am-1",
            loginEmail: "oldmom@example.com",
            archivedAt: new Date("2026-12-17T01:00:00Z"),
            archiveReason: null,
            archiveNote: null,
            status: "HEALTHY",
            syncError: null,
            subscriptionStatus: "EXPIRED",
            subscriptionPlan: "Free",
            health: null,
            tasks: [],
          },
        ]),
      },
      task: { findMany: vi.fn(async () => []) },
    };

    const ops = new FamilyOpsService(prisma as any, {} as any, {} as any, {} as any);

    // Default child-rt export -> ONLY in_group child!
    const rtExport = await ops.buildExport("child-rt");
    expect(rtExport).toMatchObject({
      kind: "child-rt",
      scope: "in_group",
      meta: { exportedCount: 1, excludedUngroupedCount: 1 },
      items: [{ refresh_token: "1//rt_in_group" }],
    });

    // Archived summary export -> first line total counts + categorized reasons
    const archExport = (await ops.buildExport("archived")) as any;
    expect(archExport.summaryLine).toBe("总计：已归档母号 1 个，已归档子号 1 个（合计 2 个）");
    expect(archExport.textReport.split("\n")[0]).toBe("总计：已归档母号 1 个，已归档子号 1 个（合计 2 个）");
  });
});
