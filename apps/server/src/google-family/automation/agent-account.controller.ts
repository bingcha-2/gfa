import { AdsPowerConsentService } from "./adspower-consent.service";
import { ChildOAuthService } from "./child-oauth.service";
/**
 * AgentAccountController — REST API for child/proxy account lifecycle management.
 */

import {
  Body,
  BadRequestException,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Request,
} from "@nestjs/common";
import { Roles } from "../../shared/auth/roles.decorator";
import { AutomationService } from "./automation.service";
import { AgentAccountService } from "./agent-account.service";

import { IsArray, ArrayMaxSize, ArrayMinSize, IsIn, IsOptional, IsString } from "class-validator";
class ChildBatchDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @IsString({each:true}) ids!:string[];
  @IsString() groupId!:string;
  @IsIn(["join","migrate"]) action!:string;
  @IsOptional() @IsString() revision?:string;
}

@Controller("console/agent-accounts")
export class AgentAccountController {
  constructor(private readonly agentAccountService: AgentAccountService,
    private readonly automation: AutomationService,
    private readonly childOAuth: ChildOAuthService,
    private readonly adsConsent: AdsPowerConsentService) {}

  @Post(":id/consent/adspower")
  @Roles("ADMIN", "OPERATIONS")
  openConsent(@Param("id") id: string, @Request() req: { user: { id: string } }) {
    return this.adsConsent.start(req.user.id, id);
  }

  @Get(":id/consent/adspower/:loginId")
  @Roles("ADMIN", "OPERATIONS")
  consentStatus(@Param("id") id: string, @Param("loginId") loginId: string, @Request() req: { user: { id: string } }) {
    return this.adsConsent.progress(req.user.id, id, loginId);
  }

  @Delete(":id/consent/adspower/:loginId")
  @Roles("ADMIN", "OPERATIONS")
  cancelConsent(@Param("id") id: string, @Param("loginId") loginId: string, @Request() req: { user: { id: string } }) {
    return this.adsConsent.status(req.user.id, id, loginId, true);
  }

  @Post(":id/consent")
  @Roles("ADMIN", "OPERATIONS")
  startConsent(@Param("id") id: string, @Request() req: { user: { id: string } }) {
    return this.childOAuth.start(req.user.id, id);
  }

  @Post(":id/consent/finish")
  @Roles("ADMIN", "OPERATIONS")
  finishConsent(@Param("id") id: string, @Request() req: { user: { id: string } },
    @Body() body: { loginId: string; callback: string }) {
    return this.childOAuth.finish(req.user.id, id, body.loginId, body.callback);
  }

  @Get("memberships")
  @Roles("ADMIN", "OPERATIONS")
  memberships(@Query("includeArchived") includeArchived?: string) {
    return this.agentAccountService.memberships(includeArchived === "true");
  }

  @Get("export-tokens")
  @Roles("ADMIN", "OPERATIONS")
  exportTokensGet(@Query("scope") scope?: "in_group" | "all_unarchived") {
    return this.agentAccountService.exportScopedRefreshTokens(scope ?? "in_group");
  }

  @Post("export-tokens")
  @Roles("ADMIN", "OPERATIONS")
  exportTokens(@Body("ids") ids: unknown) {
    return this.agentAccountService.exportRefreshTokens(ids);
  }

  @Post("batch-check-verification")
  @Roles("ADMIN", "OPERATIONS")
  batchCheckVerification(
    @Body() body: { emails?: string[]; ids?: string[]; onlyInGroup?: boolean; confirmGeneration?: boolean },
  ) {
    if (body?.confirmGeneration !== true) {
      throw new BadRequestException("请确认执行子号批量 Google 与 Antigravity 生成检测");
    }
    return this.agentAccountService.batchCheckVerification(body);
  }

  @Post("archive")
  @Roles("ADMIN", "OPERATIONS")
  archiveChildren(
    @Body()
    body: {
      emails?: string[];
      ids?: string[];
      match?: "ag-disabled" | "google-disabled" | "phone-after-totp" | "password-invalid" | "verify-stuck" | "reauth-failed";
      reason?: string;
      note?: string;
      dryRun?: boolean;
    },
  ) {
    return this.agentAccountService.archiveChildren(body ?? {});
  }

  @Post("unarchive")
  @Roles("ADMIN", "OPERATIONS")
  unarchiveChildren(@Body() body: { emails?: string[]; ids?: string[]; dryRun?: boolean }) {
    return this.agentAccountService.unarchiveChildren(body ?? {});
  }

  @Get("sms-unlock-status")
  @Roles("ADMIN", "OPERATIONS")
  smsUnlockStatus() {
    return this.agentAccountService.getSmsUnlockCodeStatus();
  }

  @Post("sms-unlock-codes")
  @Roles("ADMIN", "OPERATIONS")
  addSmsUnlockCodes(@Body() body: { codes: string[] | string }) {
    return this.agentAccountService.addSmsUnlockCodes(body?.codes ?? []);
  }

  @Delete("sms-unlock-codes")
  @Roles("ADMIN", "OPERATIONS")
  deleteSmsUnlockCodes(@Body() body?: { code?: string; codes?: string[]; clearAll?: boolean }) {
    return this.agentAccountService.deleteSmsUnlockCodes(body ?? {});
  }

  @Post("check-verification")
  @Roles("ADMIN", "OPERATIONS")
  checkVerification(@Body() body: { id: string; confirmGeneration: boolean }) {
    if (body?.confirmGeneration !== true || typeof body.id !== "string" || !body.id.trim())
      throw new BadRequestException("请指定子号并确认生成检测");
    return this.agentAccountService.checkVerificationStatus(body.id.trim());
  }

  @Post("batch-sms-unlock")
  @Roles("ADMIN", "OPERATIONS")
  batchSmsUnlock(
    @Body() body: { ids: string[]; smsUnlockCodes?: string[] | string },
  ) {
    if (!body?.ids || body.ids.length === 0) {
      throw new Error("ids array is required");
    }
    return this.agentAccountService.batchSmsUnlock(body.ids, body.smsUnlockCodes);
  }

  @Get(":id/token")
  @Roles("ADMIN", "OPERATIONS")
  getToken(@Param("id") id: string) {
    return this.agentAccountService.getRefreshToken(id);
  }

  @Post("batch-family")
  @Roles("ADMIN","OPERATIONS")
  async batchFamily(@Body() dto:ChildBatchDto) {
    const move=dto.action==="migrate";
    return this.agentAccountService.childBatch(dto.ids,dto.groupId,move,dto.revision);
  }

  @Post(":id/join")
  @Roles("ADMIN", "OPERATIONS")
  async join(
    @Param("id") id: string,
    @Body() body: { groupId: string; disableSmsUnlock?: boolean; skipRtCapture?: boolean },
  ) {
    const { mother, child, familyTarget } = await this.agentAccountService.resolveJoin(id, body?.groupId);
    return this.automation.startAutomation("family-join", mother, undefined, child, {
      source: "console-family",
      familyTarget,
      disableSmsUnlock: body?.disableSmsUnlock,
      skipRtCapture: body?.skipRtCapture,
    });
  }

  /** List agent accounts with pagination, optionally filtered by status, pool, banned. */
  @Get()
  findAll(
    @Query("status") status?: string,
    @Query("pool") pool?: string,
    @Query("banned") banned?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.agentAccountService.findAll({
      status,
      pool,
      banned,
      page: page ? parseInt(page, 10) : undefined,
      pageSize: pageSize ? parseInt(pageSize, 10) : undefined,
    });
  }

  /** Get aggregated status counts including pool stats. */
  @Get("stats")
  getStats() {
    return this.agentAccountService.getStats();
  }

  /** Get available mother accounts for "进组" selection. */
  @Get("mother-options")
  getMotherOptions() {
    return this.agentAccountService.getMotherOptions();
  }

  /** Bulk import agent account credentials. */
  @Post("import")
  @Roles("ADMIN", "OPERATIONS")
  bulkImport(
    @Body() body: { lines: string[]; overwriteExisting?: boolean; unarchiveExisting?: boolean },
  ) {
    if (!body.lines || body.lines.length === 0) {
      throw new Error("lines array is required");
    }
    return this.agentAccountService.bulkImport(body.lines, {
      overwriteExisting: body.overwriteExisting,
      unarchiveExisting: body.unarchiveExisting,
    });
  }

  /** Batch move from pending to no_ban or ban_risk pool. */
  @Post("batch-upload")
  batchUpload(@Body() body: { ids: string[]; targetPool: "no_ban" | "ban_risk" }) {
    if (!body.ids || body.ids.length === 0) {
      throw new Error("ids array is required");
    }
    return this.agentAccountService.batchMoveToPool(body.ids, body.targetPool);
  }

  /** Update agent account info. */
  @Patch(":id")
  update(
    @Param("id") id: string,
    @Body()
    body: {
      loginPassword?: string;
      totpSecret?: string;
      recoveryEmail?: string;
      notes?: string;
    },
  ) {
    return this.agentAccountService.update(id, body);
  }

  /** Delete agent account. */
  @Delete(":id")
  delete(@Param("id") id: string) {
    return this.agentAccountService.delete(id);
  }

  /** Trigger phone-verify for a single agent account. */
  @Post(":id/phone-verify")
  triggerPhoneVerify(@Param("id") id: string) {
    return this.agentAccountService.triggerPhoneVerify(id);
  }

  /** Trigger OAuth for a single agent account. */
  @Post(":id/oauth")
  @Roles("ADMIN", "OPERATIONS")
  triggerOAuth(
    @Param("id") id: string,
    @Body() body?: { smsUnlockCode?: string; disableSmsUnlock?: boolean },
  ) {
    return this.agentAccountService.triggerOAuth(id, body?.smsUnlockCode, {
      disableSmsUnlock: body?.disableSmsUnlock,
    });
  }

  /** Trigger accept-invite for a single agent account. */
  @Post(":id/accept-invite")
  @Roles("ADMIN", "OPERATIONS")
  triggerAcceptInvite(
    @Param("id") id: string,
    @Body() body?: { disableSmsUnlock?: boolean; skipRtCapture?: boolean },
  ) {
    return this.agentAccountService.triggerAcceptInvite(id, {
      disableSmsUnlock: body?.disableSmsUnlock,
      skipRtCapture: body?.skipRtCapture,
    });
  }

  /** Batch action for multiple agent accounts. */
  @Post("batch-action")
  batchAction(
    @Body() body: { ids: string[]; action: "phone-verify" | "oauth" | "accept-invite" },
  ) {
    if (!body.ids || body.ids.length === 0) {
      throw new Error("ids array is required");
    }
    return this.agentAccountService.batchAction(body.ids, body.action);
  }

  /** Extract refresh_token from the last completed task and save to AgentAccount. */
  @Post(":id/extract-token")
  extractToken(@Param("id") id: string) {
    return this.agentAccountService.extractTokenFromTask(id);
  }

  /** Toggle banned status for an uploaded account. */
  @Post(":id/toggle-banned")
  toggleBanned(@Param("id") id: string) {
    return this.agentAccountService.toggleBanned(id);
  }

  /** Replace: swap uploaded child with a new pending child. */
  @Post(":id/replace")
  @Roles("ADMIN", "OPERATIONS")
  replaceInPool(
    @Param("id") id: string,
    @Body() body: { newAccountId: string; disableSmsUnlock?: boolean; skipRtCapture?: boolean },
  ) {
    return this.agentAccountService.replaceInPool(id, body.newAccountId, {
      disableSmsUnlock: body.disableSmsUnlock,
      skipRtCapture: body.skipRtCapture,
    });
  }

  /** Migrate: move uploaded child to a different mother account. */
  @Post(":id/migrate")
  @Roles("ADMIN", "OPERATIONS")
  migrateToMother(
    @Param("id") id: string,
    @Body() body: { newGroupId: string; disableSmsUnlock?: boolean; skipRtCapture?: boolean },
  ) {
    return this.agentAccountService.migrateToMother(id, body.newGroupId, undefined, {
      disableSmsUnlock: body.disableSmsUnlock,
      skipRtCapture: body.skipRtCapture,
    });
  }

  /** Upload accounts directly to Rosetta account pool (accounts.json). */
  @Post("upload-rosetta")
  uploadToRosetta(@Body() body: { ids: string[] }) {
    if (!body.ids || body.ids.length === 0) {
      throw new Error("ids array is required");
    }
    return this.agentAccountService.uploadToRosetta(body.ids);
  }
}
