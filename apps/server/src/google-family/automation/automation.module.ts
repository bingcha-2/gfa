import { AdsPowerConsentService } from "./adspower-consent.service";
import { ChildOAuthService } from "./child-oauth.service";
import { Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";
import { QUEUE_NAMES } from "@gfa/shared";
import { AutomationController } from "./automation.controller";
import { AutomationService } from "./automation.service";
import { AgentAccountController } from "./agent-account.controller";
import { AgentAccountService } from "./agent-account.service";
import { FamilyOpsController } from "./family-ops.controller";
import { FamilyOpsService } from "./family-ops.service";

@Module({
  imports: [
    BullModule.registerQueue(
      { name: QUEUE_NAMES.automation },
      { name: QUEUE_NAMES.sync },
      { name: QUEUE_NAMES.remove },
    ),
  ],
  controllers: [AutomationController, AgentAccountController, FamilyOpsController],
  providers: [AutomationService, AgentAccountService, ChildOAuthService, AdsPowerConsentService, FamilyOpsService],
  exports: [AutomationService, AgentAccountService, FamilyOpsService],
})
export class AutomationModule {}
