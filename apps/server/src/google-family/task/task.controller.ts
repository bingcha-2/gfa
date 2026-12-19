import { Body, Controller, Get, Param, Post, Query, Request } from "@nestjs/common";
import { IsArray, ArrayMinSize, ArrayMaxSize, IsIn, IsOptional, IsString } from "class-validator";

import { Roles } from "../../shared/auth/roles.decorator";
import { AuditLogService } from "../../shared/audit-log/audit-log.service";
import { TaskService } from "./task.service";

class BatchPlanDto {
  @IsIn(["sync", "leave", "revoke"]) action!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsString({ each: true }) groupIds!: string[];
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsString({ each: true }) emails?: string[];
  @IsOptional() @IsString() revision?: string;
}
class BatchControlDto {
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(2500) @IsString({ each: true }) taskIds?: string[];
  @IsIn(["pause", "resume", "cancel", "retry","continue"]) action!: string;
}

class ManualCompleteDto {
  @IsOptional()
  @IsString()
  resultMessage?: string;
}

class ManualFailDto {
  @IsOptional()
  @IsString()
  reason?: string;
}

@Controller("console/tasks")
export class TaskController {
  constructor(
    private readonly taskService: TaskService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Get("runtime")
  runtime() {
    return this.taskService.runtime();
  }

  @Post("proxy-check")
  @Roles("ADMIN", "OPERATIONS")
  proxyCheck() {
    return this.taskService.proxyCheck();
  }

  @Post("batch")
  @Roles("ADMIN", "OPERATIONS")
  async batch(@Body() dto: BatchPlanDto, @Request() req: any) {
    const result = await this.taskService.plan(dto.action, dto.groupIds, dto.revision, dto.emails);
    if ("batchId" in result)
      await this.auditLog.log({
        operatorId: req.user.id,
        action: "FAMILY_BATCH_" + dto.action,
        targetType: "OperationBatch",
        targetId: result.batchId,
      });
    return result;
  }

  @Post("batch/:id")
  @Roles("ADMIN", "OPERATIONS")
  async control(@Param("id") id: string, @Body() dto: BatchControlDto, @Request() req: any) {
    const result = await this.taskService.controlBatch(id, dto.action, dto.taskIds);
    await this.auditLog.log({
      operatorId: req.user.id,
      action: "BATCH_" + dto.action,
      targetType: "OperationBatch",
      targetId: id,
    });
    return result;
  }

  @Get()
  findAll(
    @Query("grouped") grouped?: string,
    @Query("status") status?: string,
    @Query("type") type?: string,
    @Query("search") search?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    return this.taskService.findAll({
      status,
      grouped: grouped === "1",
      type,
      search,
      page: page ? parseInt(page, 10) : undefined,
      pageSize: pageSize ? parseInt(pageSize, 10) : undefined,
    });
  }

  @Get(":id")
  async findOne(@Param("id") id: string) {
    const task = await this.taskService.findOne(id);
    const { payload, leaseId, ...rest } = task;
    let safe = {};
    try {
      safe = JSON.parse(payload || "{}", (key, v) =>
        /credential|token|password|secret|totp/i.test(key) ? undefined : v,
      );
    } catch {
      /* legacy task */
    }
    return { ...rest, payload: JSON.stringify(safe) };
  }

  @Post(":id/retry")
  @Roles("ADMIN", "OPERATIONS")
  async retry(@Param("id") id: string, @Request() req: any) {
    const task = await this.taskService.retry(id);

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "RETRY_TASK",
      targetType: "Task",
      targetId: id,
    });

    return { id: task.id, status: task.status };
  }

  @Post(":id/manual-complete")
  @Roles("ADMIN", "OPERATIONS", "SUPPORT")
  async manualComplete(@Param("id") id: string, @Body() dto: ManualCompleteDto, @Request() req: any) {
    const task = await this.taskService.manualComplete(id, dto.resultMessage);

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "MANUAL_COMPLETE_TASK",
      targetType: "Task",
      targetId: id,
      detail: { resultMessage: dto.resultMessage },
    });

    return { id: task.id, status: task.status };
  }

  @Post(":id/manual-fail")
  @Roles("ADMIN", "OPERATIONS", "SUPPORT")
  async manualFail(@Param("id") id: string, @Body() dto: ManualFailDto, @Request() req: any) {
    const task = await this.taskService.manualFail(id, dto.reason);

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "MANUAL_FAIL_TASK",
      targetType: "Task",
      targetId: id,
      detail: { reason: dto.reason },
    });

    return { id: task.id, status: task.status };
  }

  @Post(":id/cancel")
  @Roles("ADMIN", "OPERATIONS")
  async cancel(@Param("id") id: string, @Body() dto: ManualFailDto, @Request() req: any) {
    const task = await this.taskService.cancel(id, dto.reason);

    await this.auditLog.log({
      operatorId: req.user.id,
      action: "CANCEL_TASK",
      targetType: "Task",
      targetId: id,
      detail: { reason: dto.reason },
    });

    return { id: task.id, status: task.status };
  }
}
