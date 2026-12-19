import { expect, it, vi } from "vitest";
import { TaskService } from "./task.service";

it("does not reset an unsupported task to pending", async () => {
  const task = { findUnique: vi.fn().mockResolvedValue({ type: "OAUTH_AUTHORIZE", status: "FAILED_FINAL" }), update: vi.fn() };
  const service = new TaskService({ task } as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  await expect(service.retry("example")).rejects.toThrow("原操作页面");
  expect(task.update).not.toHaveBeenCalled();
});
