import { expect, it } from "vitest";
import { taskStates, taskHint, taskNames } from "@/lib/console/task-labels";
it("shows distinct queue, execution and manual review states", () => {
  expect([taskStates.PENDING, taskStates.RUNNING, taskStates.MANUAL_REVIEW]).toEqual(["排队中", "执行中", "待人工处理"]);
  expect(taskNames.SYNC_FAMILY_GROUP).toContain("同步");
  expect(taskHint("INVITE_SENT")).toContain("接受邀请");
  expect(taskHint("MANUAL_REVIEW", "RESTRICTED_AGE")).toContain("年龄限制");
});
