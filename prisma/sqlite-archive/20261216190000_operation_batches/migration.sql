-- CreateTable
CREATE TABLE "OperationBatch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paused" BOOLEAN NOT NULL DEFAULT false
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Task" (
    "batchId" TEXT,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "retryAt" DATETIME,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "operationKey" TEXT,
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "orderId" TEXT,
    "familyGroupId" TEXT,
    "accountId" TEXT,
    "workerId" TEXT,
    "transferBatchId" TEXT,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "priority" INTEGER NOT NULL DEFAULT 0,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "maxRetryCount" INTEGER NOT NULL DEFAULT 3,
    "payload" TEXT NOT NULL DEFAULT '{}',
    "lastErrorCode" TEXT,
    "lastErrorMessage" TEXT,
    "beforeScreenshotPath" TEXT,
    "afterScreenshotPath" TEXT,
    "errorScreenshotPath" TEXT,
    "startedAt" DATETIME,
    "finishedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Task_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "OperationBatch" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_familyGroupId_fkey" FOREIGN KEY ("familyGroupId") REFERENCES "FamilyGroup" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_transferBatchId_fkey" FOREIGN KEY ("transferBatchId") REFERENCES "TransferBatch" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Task" ("accountId", "afterScreenshotPath", "beforeScreenshotPath", "createdAt", "errorScreenshotPath", "familyGroupId", "finishedAt", "id", "lastErrorCode", "lastErrorMessage", "maxRetryCount", "orderId", "payload", "priority", "retryCount", "source", "startedAt", "status", "transferBatchId", "type", "updatedAt", "workerId") SELECT "accountId", "afterScreenshotPath", "beforeScreenshotPath", "createdAt", "errorScreenshotPath", "familyGroupId", "finishedAt", "id", "lastErrorCode", "lastErrorMessage", "maxRetryCount", "orderId", "payload", "priority", "retryCount", "source", "startedAt", "status", "transferBatchId", "type", "updatedAt", "workerId" FROM "Task";
DROP TABLE "Task";
ALTER TABLE "new_Task" RENAME TO "Task";
CREATE UNIQUE INDEX "Task_operationKey_key" ON "Task"("operationKey");
CREATE INDEX "Task_batchId_idx" ON "Task"("batchId");
CREATE INDEX "Task_status_idx" ON "Task"("status");
CREATE INDEX "Task_status_finishedAt_idx" ON "Task"("status", "finishedAt");
CREATE INDEX "Task_createdAt_idx" ON "Task"("createdAt");
CREATE INDEX "Task_accountId_status_idx" ON "Task"("accountId", "status");
CREATE INDEX "Task_source_status_idx" ON "Task"("source", "status");
CREATE INDEX "Task_familyGroupId_idx" ON "Task"("familyGroupId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

