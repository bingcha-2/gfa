import { beforeEach, afterAll, it, expect, vi } from "vitest";
import {
  cleanDb,
  createTestAccount,
  createTestFamilyGroup,
  disconnectDb,
  getPrisma,
} from "./helpers";
import { processMemberFlow } from "../processors/agent-pool.processor";
import { acceptVerified } from "../family-invitation";
import { removeMemberOnPage } from "../processors/remove.processor";
import { executeInviteOnPage } from "../processors/invite.processor";
import { postTaskSync } from "../post-task-sync";
import { dedupeAndUpdateGroupCounts } from "../processors/sync.processor";
import { TaskLogger } from "../task-logger";

vi.mock("../browser-context", () => ({
  WorkerBrowser: class {
    async connect() {
      return { goto: vi.fn() };
    }
    async disconnect() {}
  },
}));
vi.mock("../gmail-login", () => ({
  gmailLogin: async () => ({ success: true }),
}));
vi.mock("../empty-family", () => ({ sameAccount: vi.fn(), dissolveEmptyFamily: vi.fn() }));
vi.mock("../family-invitation", () => ({ acceptVerified: vi.fn(), verifyFamilyInvitation: vi.fn() }));
vi.mock("../processors/remove.processor", () => ({
  removeMemberOnPage: vi.fn(),
}));
vi.mock("../processors/invite.processor", () => ({
  executeInviteOnPage: vi.fn(),
}));
vi.mock("../post-task-sync", () => ({ postTaskSync: vi.fn() }));

const db = getPrisma();
beforeEach(async () => {
  vi.clearAllMocks();
  await cleanDb();
});
afterAll(disconnectDb);
it.each(["managed", "external", "unconfirmed"])(
  "console replacement %s",
  async (mode) => {
    const owner = await createTestAccount({ loginPassword: "fixture" });
    const group = await createTestFamilyGroup(owner.id);
    const old = "old@example.com",
      email = "new@example.com";
    const member = await db.familyMember.create({
      data: {
        familyGroupId: group.id,
        email: old,
        status: "ACTIVE",
        role: "member",
      },
    });
    await db.agentAccount.create({
      data: {
        loginEmail: old,
        loginPassword: "test",
        motherGroupId: group.id,
        status: "IN_GROUP",
      },
    });
    const child =
      mode === "external"
        ? null
        : await db.agentAccount.create({
            data: { loginEmail: email, loginPassword: "test" },
          });
    const task = await db.task.create({
      data: {
        type: "REPLACE_MEMBER",
        source: child ? "console-family" : "manual",
        stage: "check",
        accountId: owner.id,
        familyGroupId: group.id,
        seatEmail: email,
        replacesEmail: old,
        status: "RUNNING",
        startedAt: new Date(),
        payload: JSON.stringify({
          targetMemberEmail: old,
          newUserEmail: email,
          memberId: member.id,
          originalMemberStatus: "ACTIVE",
          childAccountId: child?.id,
          motherEmail: owner.loginEmail,
          action: "admin-replace",
        }),
      },
    });
    let state = "old";
    vi.mocked(removeMemberOnPage).mockImplementation(async () => {
      state = "empty";
      return "REMOVED";
    });
    vi.mocked(executeInviteOnPage).mockImplementation(async () => {
      state = "pending";
    });
    vi.mocked(acceptVerified).mockImplementation(async () => {
      if (mode === "managed") state = "active";
      return true;
    });
    vi.mocked(postTaskSync).mockImplementation(async () => {
      const members =
        state === "empty"
          ? []
          : [
              {
                email: state === "old" ? old : email,
                role: "member",
                displayName: "test",
                googleMemberId: state,
                isPending: state === "pending",
              },
            ];
      await dedupeAndUpdateGroupCounts(
        db,
        group.id,
        members,
        5 - members.length,
        new TaskLogger(db, task.id, "qa"),
      );
      return true;
    });
    const noop = async () => {};
    const pool = {
      acquireAndOpen: async () => ({ profileId: "mock" }),
      startHeartbeat: () => () => {},
      closeOwned: noop,
      release: noop,
      releaseAccount: noop,
    };
    await processMemberFlow({ data: { taskId: task.id } } as any, {
      prisma: db,
      pool: pool as any,
      workerId: "qa",
      adspower: {} as any,
    });
    const result = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(result.status, result.lastErrorMessage ?? "").toBe(
      mode === "managed"
        ? "SUCCESS"
        : child
          ? "MANUAL_REVIEW"
          : "REPLACED_AND_INVITE_SENT",
    );
    expect(acceptVerified).toHaveBeenCalledTimes(child ? 1 : 0);
    expect(removeMemberOnPage).toHaveBeenCalledOnce();
    expect(
      await db.agentAccount.findUniqueOrThrow({ where: { loginEmail: old } }),
    ).toMatchObject({ banned: false, motherGroupId: null });
    if (child)
      expect(
        await db.agentAccount.findUniqueOrThrow({ where: { id: child.id } }),
      ).toMatchObject(
        mode === "managed"
          ? { motherGroupId: group.id, status: "IN_GROUP", uploadedAt: null }
          : { motherGroupId: null },
      );
  },
);
