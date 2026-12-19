import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Request
} from "@nestjs/common";

import { Roles } from "../../shared/auth/roles.decorator";
import { AuditLogService } from "../../shared/audit-log/audit-log.service";
import { AutomationService } from "../automation/automation.service";
import { AccountService } from "./account.service";
import { CreateAccountDto, UpdateAccountDto, BulkImportDto } from "./dto/account.dto";

@Controller("console/accounts")
export class AccountController {
  constructor(
    private readonly accountService: AccountService,
    private readonly automationService: AutomationService,
    private readonly auditLog: AuditLogService
  ) {}

  @Get()
  @Roles("ADMIN", "OPERATIONS")
  findAll(
    @Query("status") status?: string,
    @Query("includeArchived") includeArchived?: string,
  ) {
    return this.accountService.findAll(status, includeArchived === "true");
  }

  @Post("archive-ag-disabled")
  @Roles("ADMIN")
  async archiveAgDisabled(@Request() req: any) {
    const result = await this.accountService.archiveAgDisabled();
    await this.auditLog.log({
      operatorId: req.user.id,
      action: "ARCHIVE_AG_DISABLED_ACCOUNTS",
      targetType: "Account",
      targetId: "bulk",
      detail: result,
    });
    return result;
  }

  @Post("archive")
  @Roles("ADMIN", "OPERATIONS")
  async archiveAccounts(
    @Body()
    body: {
      emails?: string[];
      ids?: string[];
      match?: "ag-disabled" | "google-disabled" | "verify-stuck" | "password-invalid";
      reason?: string;
      note?: string;
      dryRun?: boolean;
    },
    @Request() req: any,
  ) {
    const result = await this.accountService.archiveAccounts(body ?? {});
    if (!body?.dryRun && result.count > 0) {
      await this.auditLog.log({
        operatorId: req.user.id,
        action: "ARCHIVE_ACCOUNTS",
        targetType: "Account",
        targetId: "bulk",
        detail: { count: result.count },
      });
    }
    return result;
  }

  @Post("unarchive")
  @Roles("ADMIN", "OPERATIONS")
  async unarchiveAccounts(
    @Body() body: { emails?: string[]; ids?: string[]; dryRun?: boolean },
    @Request() req: any,
  ) {
    const result = await this.accountService.unarchiveAccounts(body ?? {});
    if (!body?.dryRun && result.count > 0) {
      await this.auditLog.log({
        operatorId: req.user.id,
        action: "UNARCHIVE_ACCOUNTS",
        targetType: "Account",
        targetId: "bulk",
        detail: { count: result.count },
      });
    }
    return result;
  }

  @Post("batch-check-health")
  @Roles("ADMIN", "OPERATIONS")
  async batchCheckHealth(
    @Body() body: { emails?: string[]; ids?: string[]; confirmGeneration?: boolean },
    @Request() req: any,
  ) {
    if (body?.confirmGeneration !== true) {
      throw new BadRequestException("请确认执行母号批量 Google 与 Antigravity 生成检测");
    }
    const result = await this.accountService.batchCheckHealth(body);
    await this.auditLog.log({
      operatorId: req.user.id,
      action: "BATCH_CHECK_ACCOUNT_HEALTH",
      targetType: "Account",
      targetId: "bulk",
      detail: { total: result.total },
    });
    return result;
  }

  @Get(":id")
  @Roles("ADMIN", "OPERATIONS")
  findOne(@Param("id") id: string) {
    return this.accountService.findOne(id);
  }

  @Post()
  @Roles("ADMIN")
  async create(@Body() dto: CreateAccountDto, @Request() req: any) {
    const account = await this.accountService.create(dto);

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "CREATE_ACCOUNT",
      targetType: "Account",
      targetId: account.id,
      detail: { name: dto.name, loginEmail: dto.loginEmail }
    });

    return account;
  }

  @Post("bulk-import")
  @Roles("ADMIN")
  async bulkImport(@Body() dto: BulkImportDto, @Request() req: any) {
    const result = await this.accountService.bulkImport(dto);

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "BULK_IMPORT_ACCOUNTS",
      targetType: "Account",
      targetId: "bulk",
      detail: {
        total: result.total,
        created: result.created,
        skipped: result.skipped,
        errorCount: result.errorCount
      }
    });

    return result;
  }

  @Patch(":id")
  @Roles("ADMIN")
  async update(
    @Param("id") id: string,
    @Body() dto: UpdateAccountDto,
    @Request() req: any
  ) {
    const account = await this.accountService.update(id, dto);

    // Strip sensitive fields from audit log — only record which fields changed
    const { loginPassword, totpSecret, ...safeFields } = dto;
    const detail: Record<string, unknown> = { ...safeFields };
    if (loginPassword !== undefined) detail.loginPasswordChanged = true;
    if (totpSecret !== undefined) detail.totpSecretChanged = true;

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "UPDATE_ACCOUNT",
      targetType: "Account",
      targetId: id,
      detail
    });

    return account;
  }

  @Post(":id/confirm-login")
  @Roles("ADMIN")
  async confirmLogin(@Param("id") id: string, @Request() req: any) {
    const result = await this.accountService.confirmLogin(id);

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "CONFIRM_LOGIN",
      targetType: "Account",
      targetId: id,
      detail: { previousStatus: result.previousStatus, tasksRequeued: result.tasksRequeued }
    });

    return result;
  }

  @Post(":id/sync")
  @Roles("ADMIN")
  async syncAccountGroups(
    @Param("id") id: string,
    @Body() body?: { disableSmsUnlock?: boolean; captureMotherRt?: boolean },
    @Request() req?: any,
  ) {
    const result = await this.accountService.syncAccountGroups(id, body);

    if (req?.user?.id) {
      await this.auditLog.log({
        operatorId: req.user.id,
        action: "SYNC_ACCOUNT_GROUPS",
        targetType: "Account",
        targetId: id,
        detail: { groupsSynced: result.groupsSynced },
      });
    }

    return result;
  }

  @Post(":id/oauth")
  @Roles("ADMIN", "OPERATIONS")
  async startOAuth(
    @Param("id") id: string,
    @Body() body?: { disableSmsUnlock?: boolean },
    @Request() req?: any,
  ) {
    const result = await this.automationService.consoleStart(id, "oauth", {
      disableSmsUnlock: body?.disableSmsUnlock,
    });

    if (req?.user?.id) {
      await this.auditLog.log({
        operatorId: req.user.id,
        action: "OAUTH_ACCOUNT",
        targetType: "Account",
        targetId: id,
        detail: { taskId: result.taskId, email: result.email },
      });
    }

    return result;
  }

  @Post(":id/check-health")
  @Roles("ADMIN", "OPERATIONS")
  async checkHealth(
    @Param("id") id: string,
    @Body() body: { confirmGeneration?: boolean },
    @Request() req: any
  ) {
    if (body?.confirmGeneration !== true) {
      throw new BadRequestException("请确认执行母号 Google 与 Antigravity 生成检测");
    }
    const result = await this.accountService.checkHealth(id);

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "CHECK_ACCOUNT_HEALTH",
      targetType: "Account",
      targetId: id,
      detail: {
        status: result.status,
        google: result.health.google,
        antigravity: result.health.antigravity,
        retained: result.retained,
      }
    });

    return result;
  }

  @Delete(":id")
  @Roles("ADMIN")
  async remove(@Param("id") id: string, @Request() req: any) {
    const result = await this.accountService.delete(id);

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "DELETE_ACCOUNT",
      targetType: "Account",
      targetId: id,
      detail: { loginEmail: result.loginEmail }
    });

    return result;
  }
}
