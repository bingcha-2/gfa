import { expect, it, vi } from "vitest";
import { BadRequestException } from "@nestjs/common";
import { AgentAccountController } from "./agent-account.controller";
import { childHealth, healthIssue } from "./child-health";

it("requires confirmation and one explicit id for manual checks", () => {
  const checkVerificationStatus = vi.fn();
  const controller = new AgentAccountController({checkVerificationStatus} as never, {} as never, {} as never, {} as never);
  expect(() => controller.checkVerification({id:"",confirmGeneration:true})).toThrow(BadRequestException);
  expect(() => controller.checkVerification({id:"child",confirmGeneration:false})).toThrow(BadRequestException);
  expect(checkVerificationStatus).not.toHaveBeenCalled();
  controller.checkVerification({id:"child",confirmGeneration:true});
  expect(checkVerificationStatus).toHaveBeenCalledWith("child");
});
it("keeps prior suspensions visible without treating catalog results as confirmed", () => {
  const saved = {google:"OK", antigravity:"DISABLED", checkedAt:"2026-12-17", blocked:true};
  expect(healthIssue(childHealth(saved),false)).toBe("Antigravity 已停用");
  expect(childHealth({...saved,antigravity:"OK",blocked:false})?.antigravity).toBe("UNKNOWN");
});
