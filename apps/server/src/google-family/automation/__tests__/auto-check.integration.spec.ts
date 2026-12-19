import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { it, expect, vi } from "vitest";
import { AgentAccountService } from "../agent-account.service";
import { probeHealth } from "../child-health";

vi.mock("../child-health", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../child-health")>()),
  probeHealth: vi.fn(),
}));

// Run only against a disposable, migrated PostgreSQL database.
it.skipIf(
  !process.env.DATABASE_URL?.includes("/gfa_test") ||
    !process.env.GFA_AUTO_TEST,
)(
  "waits for RT, coalesces activation and worker binding, never replays an attempt",
  async () => {
    const db = new PrismaClient();
    const email = randomUUID() + "@example.com";
    const service = new AgentAccountService(db as any, {} as any);
    vi.stubEnv("FAMILY_AUTO_CHECKS", "true");
    vi.spyOn(service as any, "readVerificationStore").mockReturnValue({});
    vi.spyOn(service as any, "writeVerificationRecord").mockImplementation(
      () => {},
    );
    const probe = vi.mocked(probeHealth);
    probe.mockResolvedValue({
      status: "VERIFIED",
      health: {
        google: "OK",
        antigravity: "OK",
        probe: "languageServer",
        checkedAt: new Date().toISOString(),
        blocked: false,
      },
    });
    const owner = await db.account.create({
      data: {
        name: "test",
        loginEmail: "owner-" + email,
        adspowerProfileId: randomUUID(),
      },
    });
    const group = await db.familyGroup.create({
      data: { groupName: "test", accountId: owner.id },
    });
    const where = { loginEmail: email };
    const tick = () => service.processAutoCheck();
    try {
      expect((await service.bulkImport([email + "----test"])).created).toBe(1);
      await tick();
      expect(probe).not.toHaveBeenCalled();
      await db.agentAccount.update({ where, data: { refreshToken: "mock" } });
      await Promise.all([tick(), tick()]);
      expect(probe).toHaveBeenCalledTimes(1);
      expect((await service.bulkImport([email + "----test"])).skipped).toBe(1);
      const member = await db.familyMember.create({
        data: {
          email,
          role: "member",
          status: "PENDING",
          familyGroupId: group.id,
        },
      });
      await tick();
      expect(probe).toHaveBeenCalledTimes(1);
      const setStatus = (status: "ACTIVE" | "REMOVED" | "PENDING") =>
        db.familyMember.update({ where: { id: member.id }, data: { status } });
      await setStatus("ACTIVE");
      const active = await db.agentAccount.findUniqueOrThrow({ where });
      expect(active.autoCheckGroup).toBe(group.id);
      expect(active.autoCheckAt).toBeTruthy();
      await db.agentAccount.update({
        where,
        data: { autoCheckAt: new Date(0) },
      });
      await tick();
      await db.agentAccount.update({
        where,
        data: { familyGroupId: group.id },
      });
      await setStatus("ACTIVE");
      await tick();
      expect(
        (await db.agentAccount.findUniqueOrThrow({ where })).autoCheckAt,
      ).toBeNull();
      expect(probe).toHaveBeenCalledTimes(2);
      await setStatus("REMOVED");
      await setStatus("PENDING");
      await setStatus("ACTIVE");
      expect(
        (await db.agentAccount.findUniqueOrThrow({ where })).autoCheckAt,
      ).toBeTruthy();
      await db.agentAccount.update({
        where,
        data: { autoCheckAt: new Date(0) },
      });
      probe.mockResolvedValueOnce({
        status: "CHECK_FAILED",
        stopBatch: true,
        reason: "proxy offline",
        health: {
          checkedAt: new Date().toISOString(),
          blocked: false,
          google: "ERROR",
          antigravity: "UNKNOWN",
        },
      });
      await tick();
      const result = await db.agentAccount.findUniqueOrThrow({ where });
      expect(result.autoCheckAt).toBeNull();
      expect(result.autoCheckNote).toBe("proxy offline");
      expect(result.health).toMatchObject({ antigravity: "OK" });
      expect(probe).toHaveBeenCalledTimes(3);
      // The managed replacement path may see an ACTIVE roster entry first,
      // without a local pending invitation. Only the new binding queues it.
      await setStatus("REMOVED");
      await db.agentAccount.update({ where, data: { familyGroupId: null } });
      await setStatus("ACTIVE");
      expect(
        (await db.agentAccount.findUniqueOrThrow({ where })).autoCheckAt,
      ).toBeNull();
      await db.agentAccount.update({
        where,
        data: { familyGroupId: group.id },
      });
      expect(
        (await db.agentAccount.findUniqueOrThrow({ where })).autoCheckAt,
      ).toBeTruthy();
      await setStatus("REMOVED");
      expect(
        (await db.agentAccount.findUniqueOrThrow({ where })).autoCheckAt,
      ).toBeNull();
      // If import and join both precede authorization there is one pending check.
      await db.agentAccount.update({
        where,
        data: { refreshToken: null, autoCheckAt: new Date() },
      });
      await setStatus("PENDING");
      await setStatus("ACTIVE");
      await db.agentAccount.update({
        where,
        data: { refreshToken: "new", autoCheckAt: new Date(0) },
      });
      const restarted = new AgentAccountService(db as any, {} as any);
      vi.spyOn(restarted as any, "readVerificationStore").mockReturnValue({});
      vi.spyOn(restarted as any, "writeVerificationRecord").mockImplementation(
        () => {},
      );
      await restarted.processAutoCheck();
      await restarted.processAutoCheck();
      expect(probe).toHaveBeenCalledTimes(4);
      // Reauthorization in the same group invalidates health and schedules one probe.
      await restarted.onTokenObtained(email, "rotated");
      const rotated = await db.agentAccount.findUniqueOrThrow({ where });
      expect(rotated.health).toBeNull();
      expect(rotated.autoCheckGroup).toBe(group.id);
      expect(rotated.autoCheckAt).toBeTruthy();
      await restarted.processAutoCheck();
      expect(probe).toHaveBeenCalledTimes(5);
      expect((await db.agentAccount.findUniqueOrThrow({ where })).health)
        .toMatchObject({ antigravity: "OK" });
      await restarted.onTokenObtained(email, "rotated");
      await restarted.processAutoCheck();
      expect(probe).toHaveBeenCalledTimes(5);
      await db.agentAccount.update({ where, data: { refreshToken: null } });
      await db.agentAccount.update({ where, data: { banned: true, refreshToken: "disabled" } });
      expect((await db.agentAccount.findUniqueOrThrow({ where })).autoCheckAt).toBeNull();
    } finally {
      await db.agentAccount.deleteMany({ where });
      await db.account.delete({ where: { id: owner.id } });
      await db.$disconnect();
      vi.unstubAllEnvs();
    }
  },
);
