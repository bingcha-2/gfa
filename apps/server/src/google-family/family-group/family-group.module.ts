import { Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";

import { QUEUE_NAMES } from "@gfa/shared";
import { FamilyGroupController } from "./family-group.controller";
import { FamilyGroupService } from "./family-group.service";

@Module({
  imports: [
    BullModule.registerQueue({ name: QUEUE_NAMES.sync }),
    BullModule.registerQueue({ name: QUEUE_NAMES.remove }),
    BullModule.registerQueue({ name: QUEUE_NAMES.invite }),
    BullModule.registerQueue({ name: QUEUE_NAMES.automation }),
    BullModule.registerQueue({ name: QUEUE_NAMES.replace })
  ],
  controllers: [FamilyGroupController],
  providers: [FamilyGroupService],
  exports: [FamilyGroupService]
})
export class FamilyGroupModule {}
