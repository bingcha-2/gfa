import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { Roles } from "../../shared/auth/roles.decorator";
import { FamilyOpsService } from "./family-ops.service";

@Controller("console/family-ops")
export class FamilyOpsController {
  constructor(private readonly familyOps: FamilyOpsService) {}

  @Post("pair")
  @Roles("ADMIN", "OPERATIONS")
  pair(
    @Body()
    body: {
      motherLine?: string;
      motherEmail?: string;
      childLines: string[];
      dryRun?: boolean;
      overwriteExisting?: boolean;
      unarchiveExisting?: boolean;
      disableSmsUnlock?: boolean;
      captureMotherRt?: boolean;
    },
  ) {
    return this.familyOps.pairMotherAndChildren(body);
  }

  @Post("evict-free")
  @Roles("ADMIN", "OPERATIONS")
  evictFree(
    @Body()
    body?: {
      motherEmails?: string[];
      groupIds?: string[];
      dryRun?: boolean;
      forcePaidEvict?: boolean;
    },
  ) {
    return this.familyOps.evictFreeMothers(body);
  }

  @Post("evict-unmanaged")
  @Roles("ADMIN", "OPERATIONS")
  evictUnmanaged(
    @Body()
    body?: {
      groupIds?: string[];
      dryRun?: boolean;
    },
  ) {
    return this.familyOps.evictUnmanagedMembers(body);
  }

  @Get("export/:kind")
  @Roles("ADMIN", "OPERATIONS")
  exportData(
    @Param("kind") kind: "child-rt" | "mothers" | "archived",
    @Query("scope") scope?: "in_group" | "ultra_ready" | "all_unarchived",
    @Query("format") format?: "rt_only" | "with_meta",
  ) {
    return this.familyOps.buildExport(kind, { scope, format });
  }

  @Post("manual-window/open")
  @Roles("ADMIN", "OPERATIONS")
  openManualWindow(@Body() body: { email: string; url?: string }) {
    return this.familyOps.openManualWindow(body);
  }

  @Get("manual-window/status")
  @Roles("ADMIN", "OPERATIONS")
  manualWindowStatus(@Query("email") email?: string) {
    return this.familyOps.getManualWindowStatus(email);
  }

  @Post("manual-window/totp")
  @Roles("ADMIN", "OPERATIONS")
  manualWindowTotp(@Body() body: { email: string; newTotpSecret?: string }) {
    return this.familyOps.getOrUpdateManualTotp(body);
  }

  @Post("manual-window/oauth")
  @Roles("ADMIN", "OPERATIONS")
  manualWindowOAuth(@Body() body: { email: string; waitMs?: number }) {
    return this.familyOps.triggerManualWindowOAuth(body);
  }

  @Post("manual-window/finish")
  @Roles("ADMIN", "OPERATIONS")
  finishManualWindow(@Body() body: { email: string; triggerSync?: boolean }) {
    return this.familyOps.finishManualWindow(body);
  }
}
