-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('SUPER_ADMIN', 'ADMIN', 'OPERATIONS', 'SUPPORT');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('HEALTHY', 'LOGIN_REQUIRED', 'VERIFICATION_REQUIRED', 'RISKY', 'DISABLED');

-- CreateEnum
CREATE TYPE "GroupStatus" AS ENUM ('ACTIVE', 'MANUAL_ONLY', 'DISABLED');

-- CreateEnum
CREATE TYPE "MemberStatus" AS ENUM ('ACTIVE', 'REMOVED', 'PENDING');

-- CreateEnum
CREATE TYPE "InviteStatus" AS ENUM ('SENT', 'ACCEPTED', 'EXPIRED', 'FAILED');

-- CreateEnum
CREATE TYPE "RedeemCodeStatus" AS ENUM ('UNUSED', 'RESERVED', 'USED', 'DISABLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "RedeemCodeType" AS ENUM ('JOIN_GROUP', 'ACCOUNT_SWAP', 'SUBSCRIPTION');

-- CreateEnum
CREATE TYPE "OrderType" AS ENUM ('JOIN', 'SWAP', 'SUBSCRIPTION');

-- CreateEnum
CREATE TYPE "SwapRecordStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('CREATED', 'CODE_VERIFIED', 'GROUP_ASSIGNED', 'TASK_QUEUED', 'TASK_RUNNING', 'INVITE_SENT', 'WAIT_USER_ACCEPT', 'MANUAL_REVIEW', 'FAILED', 'COMPLETED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "TaskStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCESS', 'INVITE_SENT', 'REPLACED_AND_INVITE_SENT', 'FAILED_RETRYABLE', 'FAILED_FINAL', 'MANUAL_REVIEW', 'CANCELLED');

-- CreateEnum
CREATE TYPE "TaskType" AS ENUM ('AGENT_REPLACE', 'AGENT_MIGRATE', 'INVITE_MEMBER', 'REMOVE_MEMBER', 'REPLACE_MEMBER', 'SYNC_FAMILY_GROUP', 'HEALTH_CHECK_ACCOUNT', 'OAUTH_AUTHORIZE', 'ACCEPT_INVITE', 'TEST_LOGIN', 'PHONE_VERIFY');

-- CreateEnum
CREATE TYPE "TransferPhase" AS ENUM ('REMOVING', 'INVITING', 'COMPLETED', 'PARTIALLY_FAILED', 'FAILED');

-- CreateEnum
CREATE TYPE "AgentAccountStatus" AS ENUM ('REGISTERED', 'PHONE_VERIFIED', 'IN_GROUP', 'UPLOADED', 'REMOVED');

-- CreateEnum
CREATE TYPE "CustomerStatus" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "CustomerEmailTokenPurpose" AS ENUM ('VERIFY_EMAIL', 'RESET_PASSWORD');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PlanOrderStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'REFUNDED', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PayChannel" AS ENUM ('ALIPAY', 'WXPAY', 'GRANT', 'ACTIVATION_CODE', 'CREDIT');

-- CreateEnum
CREATE TYPE "DeviceStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('SYSTEM', 'BILLING', 'TICKET', 'REFERRAL', 'MIGRATION');

-- CreateEnum
CREATE TYPE "TicketStatus" AS ENUM ('OPEN', 'ANSWERED', 'CLOSED');

-- CreateEnum
CREATE TYPE "ReferralRewardStatus" AS ENUM ('PENDING', 'GRANTED', 'REVOKED');

-- CreateEnum
CREATE TYPE "ActivationCodeStatus" AS ENUM ('UNUSED', 'ACTIVATED', 'DISABLED');

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "role" "UserRole" NOT NULL,
    "permissions" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Account" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "loginEmail" TEXT NOT NULL,
    "loginPassword" TEXT,
    "totpSecret" TEXT,
    "recoveryEmail" TEXT,
    "appPassword" TEXT,
    "adspowerProfileId" TEXT NOT NULL,
    "status" "AccountStatus" NOT NULL DEFAULT 'HEALTHY',
    "syncError" TEXT,
    "riskScore" INTEGER NOT NULL DEFAULT 0,
    "dailyOperationCount" INTEGER NOT NULL DEFAULT 0,
    "dailyOperationLimit" INTEGER NOT NULL DEFAULT 20,
    "lastOperationDate" TEXT,
    "notes" TEXT,
    "lastLoginAt" TIMESTAMP(3),
    "lastHealthCheckAt" TIMESTAMP(3),
    "subscriptionExpiresAt" TIMESTAMP(3),
    "subscriptionStatus" TEXT,
    "subscriptionStatusUpdatedAt" TIMESTAMP(3),
    "subscriptionPlan" TEXT,
    "lastAutoMaintenanceAt" TIMESTAMP(3),
    "refreshToken" TEXT,
    "tokenObtainedAt" TIMESTAMP(3),
    "tokenStatus" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FamilyGroup" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "groupName" TEXT NOT NULL,
    "maxMembers" INTEGER NOT NULL DEFAULT 6,
    "memberCount" INTEGER NOT NULL DEFAULT 0,
    "availableSlots" INTEGER NOT NULL DEFAULT 0,
    "pendingInviteCount" INTEGER NOT NULL DEFAULT 0,
    "yearlyChangeCount" INTEGER NOT NULL DEFAULT 0,
    "yearlyChangeLimit" INTEGER NOT NULL DEFAULT 6,
    "status" "GroupStatus" NOT NULL DEFAULT 'ACTIVE',
    "riskScore" INTEGER NOT NULL DEFAULT 0,
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FamilyGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FamilyMember" (
    "id" TEXT NOT NULL,
    "familyGroupId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "displayName" TEXT,
    "role" TEXT NOT NULL,
    "status" "MemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "googleMemberId" TEXT,
    "canAutoRemove" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3),
    "joinedAt" TIMESTAMP(3),
    "removedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FamilyMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FamilyInvite" (
    "id" TEXT NOT NULL,
    "familyGroupId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "status" "InviteStatus" NOT NULL DEFAULT 'SENT',
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FamilyInvite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RedeemCode" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "product" TEXT NOT NULL DEFAULT 'GOOGLE_ONE',
    "codeType" "RedeemCodeType" NOT NULL DEFAULT 'JOIN_GROUP',
    "usesAllowed" INTEGER NOT NULL DEFAULT 1,
    "status" "RedeemCodeStatus" NOT NULL DEFAULT 'UNUSED',
    "expiresAt" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "validDays" INTEGER,
    "swapLimit" INTEGER NOT NULL DEFAULT 0,
    "swapWindowHours" INTEGER NOT NULL DEFAULT 5,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RedeemCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" TEXT NOT NULL,
    "orderNo" TEXT NOT NULL,
    "orderType" "OrderType" NOT NULL DEFAULT 'JOIN',
    "redeemCodeId" TEXT,
    "userEmail" TEXT NOT NULL,
    "familyGroupId" TEXT,
    "status" "OrderStatus" NOT NULL DEFAULT 'CREATED',
    "resultMessage" TEXT,
    "assignedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "expiredAt" TIMESTAMP(3),
    "swapCount" INTEGER NOT NULL DEFAULT 0,
    "lastSwapAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OperationBatch" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paused" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "OperationBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Task" (
    "batchId" TEXT,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "retryAt" TIMESTAMP(3),
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "operationKey" TEXT,
    "id" TEXT NOT NULL,
    "type" "TaskType" NOT NULL,
    "orderId" TEXT,
    "familyGroupId" TEXT,
    "accountId" TEXT,
    "workerId" TEXT,
    "transferBatchId" TEXT,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "status" "TaskStatus" NOT NULL DEFAULT 'PENDING',
    "priority" INTEGER NOT NULL DEFAULT 0,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "maxRetryCount" INTEGER NOT NULL DEFAULT 3,
    "payload" TEXT NOT NULL DEFAULT '{}',
    "lastErrorCode" TEXT,
    "lastErrorMessage" TEXT,
    "beforeScreenshotPath" TEXT,
    "afterScreenshotPath" TEXT,
    "errorScreenshotPath" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Task_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TaskLog" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "extra" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "operatorId" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "detail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TransferBatch" (
    "id" TEXT NOT NULL,
    "sourceGroupId" TEXT NOT NULL,
    "targetGroupId" TEXT NOT NULL,
    "phase" "TransferPhase" NOT NULL DEFAULT 'REMOVING',
    "memberEmails" TEXT NOT NULL,
    "totalMembers" INTEGER NOT NULL,
    "removedCount" INTEGER NOT NULL DEFAULT 0,
    "removeFailedCount" INTEGER NOT NULL DEFAULT 0,
    "invitedCount" INTEGER NOT NULL DEFAULT 0,
    "inviteFailedCount" INTEGER NOT NULL DEFAULT 0,
    "errorDetail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TransferBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SwapRecord" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "oldEmail" TEXT NOT NULL,
    "newEmail" TEXT NOT NULL,
    "taskId" TEXT,
    "status" "SwapRecordStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SwapRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SystemSchedulerConfig" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "maxAccountsPerRun" INTEGER NOT NULL DEFAULT 10,
    "accountCooldownMinutes" INTEGER NOT NULL DEFAULT 60,
    "runWindowStart" TEXT NOT NULL DEFAULT '22:00',
    "runWindowEnd" TEXT NOT NULL DEFAULT '08:00',
    "staleSyncThresholdMinutes" INTEGER NOT NULL DEFAULT 1440,
    "syncEnabled" BOOLEAN NOT NULL DEFAULT true,
    "removeExpiredMembersEnabled" BOOLEAN NOT NULL DEFAULT true,
    "cancelTimedOutInvitesEnabled" BOOLEAN NOT NULL DEFAULT true,
    "deduplicateMembersEnabled" BOOLEAN NOT NULL DEFAULT true,
    "inviteTimeoutDays" INTEGER NOT NULL DEFAULT 3,
    "lastRunAt" TIMESTAMP(3),
    "lastRunStatus" TEXT,
    "lastRunSummary" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SystemSchedulerConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhonePool" (
    "id" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "countryCode" TEXT NOT NULL DEFAULT '+1',
    "smsUrl" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'available',
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" TIMESTAMP(3),
    "lastCode" TEXT,
    "disabledReason" TEXT,
    "source" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PhonePool_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentAccount" (
    "id" TEXT NOT NULL,
    "loginEmail" TEXT NOT NULL,
    "loginPassword" TEXT NOT NULL,
    "totpSecret" TEXT,
    "recoveryEmail" TEXT,
    "status" "AgentAccountStatus" NOT NULL DEFAULT 'REGISTERED',
    "refreshToken" TEXT,
    "tokenObtainedAt" TIMESTAMP(3),
    "familyGroupId" TEXT,
    "uploadedAt" TIMESTAMP(3),
    "removedAt" TIMESTAMP(3),
    "lastTaskId" TEXT,
    "notes" TEXT,
    "pool" TEXT NOT NULL DEFAULT 'pending',
    "banned" BOOLEAN NOT NULL DEFAULT false,
    "uploadedToPool" TIMESTAMP(3),
    "motherAccountId" TEXT,
    "motherGroupId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FaqItem" (
    "id" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "published" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FaqItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SiteSetting" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SiteSetting_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "CardUsageHourly" (
    "id" TEXT NOT NULL,
    "hourStart" TIMESTAMP(3) NOT NULL,
    "accessKeyId" TEXT NOT NULL,
    "accountEmail" TEXT NOT NULL DEFAULT '',
    "customerId" TEXT NOT NULL DEFAULT '',
    "modelKey" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "failedRequests" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cachedInputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheCreationTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWrite5mTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWrite1hTokens" INTEGER NOT NULL DEFAULT 0,
    "apiValueUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "apiPricedRequests" INTEGER NOT NULL DEFAULT 0,
    "rawTotalTokens" INTEGER NOT NULL DEFAULT 0,
    "totalTokens" INTEGER NOT NULL DEFAULT 0,
    "reverseProxyHits" INTEGER NOT NULL DEFAULT 0,
    "priorityTokens" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CardUsageHourly_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccountQuotaSnapshot" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "accountId" INTEGER NOT NULL,
    "email" TEXT,
    "modelKey" TEXT NOT NULL,
    "hourlyPercent" DOUBLE PRECISION,
    "weeklyPercent" DOUBLE PRECISION,
    "hourlyResetAt" TIMESTAMP(3),
    "weeklyResetAt" TIMESTAMP(3),
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccountQuotaSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FairShareWindow" (
    "provider" TEXT NOT NULL,
    "accountId" INTEGER NOT NULL,
    "bucket" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "windowStart" BIGINT NOT NULL,
    "weightedUsed" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "attributedShare" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "lockedDenominator" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "lastFraction" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "isParticipant" BOOLEAN NOT NULL DEFAULT false,
    "share" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isExclusive" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FairShareWindow_pkey" PRIMARY KEY ("provider","accountId","bucket","cardId")
);

-- CreateTable
CREATE TABLE "FairShareWindowHead" (
    "provider" TEXT NOT NULL,
    "accountId" INTEGER NOT NULL,
    "bucket" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "stateJson" TEXT NOT NULL,
    "revision" BIGINT NOT NULL,
    "algorithm" TEXT NOT NULL DEFAULT 'window-cu-v1',
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FairShareWindowHead_pkey" PRIMARY KEY ("provider","accountId","bucket","scope")
);

-- CreateTable
CREATE TABLE "QuotaReportReceipt" (
    "pricingVersion" TEXT NOT NULL DEFAULT 'legacy',
    "apiValueUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "provider" TEXT NOT NULL,
    "reportId" TEXT NOT NULL,
    "accountId" INTEGER NOT NULL,
    "bucket" TEXT NOT NULL,
    "revision" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "QuotaReportReceipt_pkey" PRIMARY KEY ("provider","reportId")
);

-- CreateTable
CREATE TABLE "AccountBanEvent" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "provider" TEXT NOT NULL,
    "accountId" INTEGER NOT NULL,
    "accountEmail" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL DEFAULT '',
    "upstreamStatus" INTEGER NOT NULL DEFAULT 0,
    "upstreamBody" TEXT NOT NULL DEFAULT '',
    "modelKey" TEXT NOT NULL DEFAULT '',
    "deathStrikes" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AccountBanEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BanEventRequest" (
    "id" TEXT NOT NULL,
    "banEventId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "accessKeyId" TEXT NOT NULL DEFAULT '',
    "customerId" TEXT NOT NULL DEFAULT '',
    "modelKey" TEXT NOT NULL DEFAULT '',
    "status" INTEGER NOT NULL DEFAULT 0,
    "totalTokens" INTEGER NOT NULL DEFAULT 0,
    "reverseProxy" BOOLEAN NOT NULL DEFAULT false,
    "surface" TEXT NOT NULL DEFAULT '',
    "sourceIp" TEXT NOT NULL DEFAULT '',
    "exitIp" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "BanEventRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RequestLog" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "provider" TEXT NOT NULL,
    "accountId" INTEGER NOT NULL DEFAULT 0,
    "accountEmail" TEXT NOT NULL DEFAULT '',
    "accessKeyId" TEXT NOT NULL DEFAULT '',
    "customerId" TEXT NOT NULL DEFAULT '',
    "deviceId" TEXT NOT NULL DEFAULT '',
    "userId" TEXT NOT NULL DEFAULT '',
    "sessionId" TEXT NOT NULL DEFAULT '',
    "modelKey" TEXT NOT NULL DEFAULT '',
    "status" INTEGER NOT NULL DEFAULT 0,
    "totalTokens" INTEGER NOT NULL DEFAULT 0,
    "reverseProxy" BOOLEAN NOT NULL DEFAULT false,
    "surface" TEXT NOT NULL DEFAULT '',
    "sourceIp" TEXT NOT NULL DEFAULT '',
    "exitIp" TEXT NOT NULL DEFAULT '',
    "headers" TEXT NOT NULL DEFAULT '',
    "reportId" TEXT NOT NULL DEFAULT '',
    "traceId" TEXT NOT NULL DEFAULT '',
    "leaseId" TEXT NOT NULL DEFAULT '',
    "quotaSubjectId" TEXT NOT NULL DEFAULT '',
    "requestStartedAt" BIGINT NOT NULL DEFAULT 0,
    "upstreamCompletedAt" BIGINT NOT NULL DEFAULT 0,
    "snapshotObservedAt" BIGINT NOT NULL DEFAULT 0,
    "reason" TEXT NOT NULL DEFAULT '',
    "primaryReason" TEXT NOT NULL DEFAULT '',
    "weeklyReason" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "RequestLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Customer" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "status" "CustomerStatus" NOT NULL DEFAULT 'ACTIVE',
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "displayName" TEXT,
    "tokenVersion" INTEGER NOT NULL DEFAULT 0,
    "referralCode" TEXT NOT NULL,
    "invitedById" TEXT,
    "creditCents" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Customer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerEmailToken" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "purpose" "CustomerEmailTokenPurpose" NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerEmailToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Subscription" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'ACTIVE',
    "startsAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "activatedFromOrderId" TEXT,
    "activatedFromActivationCodeId" TEXT,
    "migratedFromKey" TEXT,
    "config" TEXT,
    "catalogVersion" INTEGER,
    "productEntitlements" TEXT NOT NULL,
    "bucketLimits" TEXT,
    "bindings" TEXT,
    "levels" TEXT,
    "weight" INTEGER NOT NULL DEFAULT 1,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "deviceLimit" INTEGER NOT NULL DEFAULT 1,
    "weeklyTokenLimit" INTEGER,
    "windowMs" INTEGER NOT NULL DEFAULT 18000000,
    "backingKeyValue" TEXT NOT NULL,
    "windowState" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CodexOverflowRoute" (
    "subscriptionId" TEXT NOT NULL,
    "homeAccountId" INTEGER NOT NULL,
    "servingAccountId" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "reservedUsd" DOUBLE PRECISION NOT NULL,
    "sourceResetAt" TIMESTAMP(3),
    "servingResetAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CodexOverflowRoute_pkey" PRIMARY KEY ("subscriptionId")
);

-- CreateTable
CREATE TABLE "PlanCatalog" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "config" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlanCatalog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlanOrder" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "subscriptionId" TEXT,
    "amountCents" INTEGER NOT NULL,
    "payChannel" "PayChannel" NOT NULL,
    "outTradeNo" TEXT NOT NULL,
    "epayTradeNo" TEXT,
    "status" "PlanOrderStatus" NOT NULL DEFAULT 'PENDING',
    "notifyRaw" TEXT,
    "paidAt" TIMESTAMP(3),
    "referrerId" TEXT,
    "creditAppliedCents" INTEGER NOT NULL DEFAULT 0,
    "catalogVersion" INTEGER,
    "selection" TEXT,
    "config" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlanOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ActivationCode" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "selection" TEXT NOT NULL,
    "status" "ActivationCodeStatus" NOT NULL DEFAULT 'UNUSED',
    "activatedAt" TIMESTAMP(3),
    "activatedByCustomerId" TEXT,
    "subscriptionId" TEXT,
    "name" TEXT,
    "batchId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ActivationCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Device" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "name" TEXT,
    "platform" TEXT,
    "status" "DeviceStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastSeenAt" TIMESTAMP(3),
    "lastIp" TEXT,
    "sessionJti" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Device_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "type" "NotificationType" NOT NULL DEFAULT 'SYSTEM',
    "title" TEXT NOT NULL,
    "body" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Ticket" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "status" "TicketStatus" NOT NULL DEFAULT 'OPEN',
    "closedBy" TEXT,
    "urgent" BOOLEAN NOT NULL DEFAULT false,
    "urgentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Ticket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TicketMessage" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "authorType" TEXT NOT NULL,
    "authorId" TEXT,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TicketMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportConversation" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "ticketId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupportConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportMessage" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "name" TEXT,
    "toolCalls" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeEntry" (
    "id" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "category" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "mergeTargetId" TEXT,
    "sourceTicketId" TEXT,
    "usageCount" INTEGER NOT NULL DEFAULT 0,
    "createdBy" TEXT NOT NULL DEFAULT 'AI',
    "embedding" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralReward" (
    "id" TEXT NOT NULL,
    "referrerId" TEXT NOT NULL,
    "inviteeId" TEXT NOT NULL,
    "planOrderId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "status" "ReferralRewardStatus" NOT NULL DEFAULT 'GRANTED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralReward_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GatewayMotherAccount" (
    "id" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "upstreamId" TEXT,
    "requestId" TEXT NOT NULL,
    "keyCipher" TEXT,
    "opKeyCipher" TEXT,
    "keyHint" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "lastError" TEXT,
    "usageJson" TEXT,
    "usageSyncedAt" TIMESTAMP(3),
    "lastSyncAt" TIMESTAMP(3),
    "baseUrl" TEXT NOT NULL DEFAULT 'https://pool1.tk4me.com',
    "totalShares" INTEGER NOT NULL DEFAULT 6,
    "modelsJson" TEXT,
    "modelsSyncedAt" TIMESTAMP(3),
    "upstreamResetAt5h" BIGINT,
    "upstreamResetAt7d" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GatewayMotherAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GatewayUser" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "motherAccountId" TEXT NOT NULL,
    "shares" INTEGER NOT NULL DEFAULT 1,
    "keyHash" TEXT NOT NULL,
    "keyCipher" TEXT NOT NULL,
    "keyHint" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "usedUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "periodStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "quotaResetAt" TIMESTAMP(3),
    "totalUsedUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "totalRequests" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GatewayUser_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GatewayUsage" (
    "subscriptionId" TEXT,
    "occurredAt" TIMESTAMP(3),
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "gatewayUserId" TEXT NOT NULL,
    "motherAccountId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWrite5m" INTEGER NOT NULL DEFAULT 0,
    "cacheWrite1h" INTEGER NOT NULL DEFAULT 0,
    "pricingVersion" TEXT NOT NULL DEFAULT 'legacy',
    "pricingMode" TEXT NOT NULL DEFAULT 'standard',
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "status" INTEGER NOT NULL DEFAULT 200,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GatewayUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Account_loginEmail_key" ON "Account"("loginEmail");

-- CreateIndex
CREATE UNIQUE INDEX "Account_adspowerProfileId_key" ON "Account"("adspowerProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "FamilyMember_familyGroupId_email_key" ON "FamilyMember"("familyGroupId", "email");

-- CreateIndex
CREATE INDEX "FamilyInvite_familyGroupId_email_idx" ON "FamilyInvite"("familyGroupId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "RedeemCode_code_key" ON "RedeemCode"("code");

-- CreateIndex
CREATE INDEX "RedeemCode_status_idx" ON "RedeemCode"("status");

-- CreateIndex
CREATE INDEX "RedeemCode_codeType_idx" ON "RedeemCode"("codeType");

-- CreateIndex
CREATE UNIQUE INDEX "Order_orderNo_key" ON "Order"("orderNo");

-- CreateIndex
CREATE UNIQUE INDEX "Order_redeemCodeId_key" ON "Order"("redeemCodeId");

-- CreateIndex
CREATE INDEX "Order_userEmail_idx" ON "Order"("userEmail");

-- CreateIndex
CREATE INDEX "Order_status_idx" ON "Order"("status");

-- CreateIndex
CREATE INDEX "Order_createdAt_idx" ON "Order"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Task_operationKey_key" ON "Task"("operationKey");

-- CreateIndex
CREATE INDEX "Task_batchId_idx" ON "Task"("batchId");

-- CreateIndex
CREATE INDEX "Task_status_idx" ON "Task"("status");

-- CreateIndex
CREATE INDEX "Task_status_finishedAt_idx" ON "Task"("status", "finishedAt");

-- CreateIndex
CREATE INDEX "Task_createdAt_idx" ON "Task"("createdAt");

-- CreateIndex
CREATE INDEX "Task_accountId_status_idx" ON "Task"("accountId", "status");

-- CreateIndex
CREATE INDEX "Task_source_status_idx" ON "Task"("source", "status");

-- CreateIndex
CREATE INDEX "Task_familyGroupId_idx" ON "Task"("familyGroupId");

-- CreateIndex
CREATE INDEX "TaskLog_taskId_createdAt_idx" ON "TaskLog"("taskId", "createdAt");

-- CreateIndex
CREATE INDEX "SwapRecord_orderId_idx" ON "SwapRecord"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "PhonePool_phoneNumber_key" ON "PhonePool"("phoneNumber");

-- CreateIndex
CREATE INDEX "PhonePool_status_idx" ON "PhonePool"("status");

-- CreateIndex
CREATE UNIQUE INDEX "AgentAccount_loginEmail_key" ON "AgentAccount"("loginEmail");

-- CreateIndex
CREATE INDEX "AgentAccount_status_idx" ON "AgentAccount"("status");

-- CreateIndex
CREATE INDEX "AgentAccount_loginEmail_idx" ON "AgentAccount"("loginEmail");

-- CreateIndex
CREATE INDEX "AgentAccount_pool_idx" ON "AgentAccount"("pool");

-- CreateIndex
CREATE INDEX "AgentAccount_pool_banned_idx" ON "AgentAccount"("pool", "banned");

-- CreateIndex
CREATE INDEX "FaqItem_published_sortOrder_idx" ON "FaqItem"("published", "sortOrder");

-- CreateIndex
CREATE INDEX "CardUsageHourly_hourStart_idx" ON "CardUsageHourly"("hourStart");

-- CreateIndex
CREATE INDEX "CardUsageHourly_accessKeyId_hourStart_idx" ON "CardUsageHourly"("accessKeyId", "hourStart");

-- CreateIndex
CREATE INDEX "CardUsageHourly_customerId_hourStart_idx" ON "CardUsageHourly"("customerId", "hourStart");

-- CreateIndex
CREATE INDEX "CardUsageHourly_accountEmail_hourStart_idx" ON "CardUsageHourly"("accountEmail", "hourStart");

-- CreateIndex
CREATE UNIQUE INDEX "CardUsageHourly_hourStart_accessKeyId_accountEmail_customer_key" ON "CardUsageHourly"("hourStart", "accessKeyId", "accountEmail", "customerId", "modelKey", "bucket");

-- CreateIndex
CREATE INDEX "AccountQuotaSnapshot_provider_accountId_timestamp_idx" ON "AccountQuotaSnapshot"("provider", "accountId", "timestamp");

-- CreateIndex
CREATE INDEX "AccountQuotaSnapshot_timestamp_idx" ON "AccountQuotaSnapshot"("timestamp");

-- CreateIndex
CREATE INDEX "FairShareWindow_provider_accountId_bucket_idx" ON "FairShareWindow"("provider", "accountId", "bucket");

-- CreateIndex
CREATE INDEX "FairShareWindowHead_provider_accountId_bucket_idx" ON "FairShareWindowHead"("provider", "accountId", "bucket");

-- CreateIndex
CREATE INDEX "QuotaReportReceipt_createdAt_idx" ON "QuotaReportReceipt"("createdAt");

-- CreateIndex
CREATE INDEX "QuotaReportReceipt_provider_createdAt_idx" ON "QuotaReportReceipt"("provider", "createdAt");

-- CreateIndex
CREATE INDEX "AccountBanEvent_provider_createdAt_idx" ON "AccountBanEvent"("provider", "createdAt");

-- CreateIndex
CREATE INDEX "AccountBanEvent_accountEmail_idx" ON "AccountBanEvent"("accountEmail");

-- CreateIndex
CREATE INDEX "BanEventRequest_banEventId_idx" ON "BanEventRequest"("banEventId");

-- CreateIndex
CREATE INDEX "RequestLog_at_idx" ON "RequestLog"("at");

-- CreateIndex
CREATE INDEX "RequestLog_accountEmail_at_idx" ON "RequestLog"("accountEmail", "at");

-- CreateIndex
CREATE INDEX "RequestLog_accessKeyId_at_idx" ON "RequestLog"("accessKeyId", "at");

-- CreateIndex
CREATE INDEX "RequestLog_provider_at_idx" ON "RequestLog"("provider", "at");

-- CreateIndex
CREATE INDEX "RequestLog_reportId_idx" ON "RequestLog"("reportId");

-- CreateIndex
CREATE INDEX "RequestLog_traceId_idx" ON "RequestLog"("traceId");

-- CreateIndex
CREATE INDEX "RequestLog_leaseId_idx" ON "RequestLog"("leaseId");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_email_key" ON "Customer"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_referralCode_key" ON "Customer"("referralCode");

-- CreateIndex
CREATE INDEX "Customer_invitedById_idx" ON "Customer"("invitedById");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerEmailToken_tokenHash_key" ON "CustomerEmailToken"("tokenHash");

-- CreateIndex
CREATE INDEX "CustomerEmailToken_customerId_idx" ON "CustomerEmailToken"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_backingKeyValue_key" ON "Subscription"("backingKeyValue");

-- CreateIndex
CREATE INDEX "Subscription_customerId_idx" ON "Subscription"("customerId");

-- CreateIndex
CREATE INDEX "Subscription_activatedFromOrderId_idx" ON "Subscription"("activatedFromOrderId");

-- CreateIndex
CREATE INDEX "Subscription_createdAt_idx" ON "Subscription"("createdAt");

-- CreateIndex
CREATE INDEX "Subscription_status_createdAt_idx" ON "Subscription"("status", "createdAt");

-- CreateIndex
CREATE INDEX "CodexOverflowRoute_servingAccountId_status_expiresAt_idx" ON "CodexOverflowRoute"("servingAccountId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "CodexOverflowRoute_homeAccountId_status_expiresAt_idx" ON "CodexOverflowRoute"("homeAccountId", "status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "PlanCatalog_version_key" ON "PlanCatalog"("version");

-- CreateIndex
CREATE INDEX "PlanCatalog_status_idx" ON "PlanCatalog"("status");

-- CreateIndex
CREATE UNIQUE INDEX "PlanOrder_outTradeNo_key" ON "PlanOrder"("outTradeNo");

-- CreateIndex
CREATE INDEX "PlanOrder_customerId_idx" ON "PlanOrder"("customerId");

-- CreateIndex
CREATE INDEX "PlanOrder_status_idx" ON "PlanOrder"("status");

-- CreateIndex
CREATE UNIQUE INDEX "ActivationCode_code_key" ON "ActivationCode"("code");

-- CreateIndex
CREATE INDEX "ActivationCode_status_idx" ON "ActivationCode"("status");

-- CreateIndex
CREATE INDEX "ActivationCode_batchId_idx" ON "ActivationCode"("batchId");

-- CreateIndex
CREATE INDEX "ActivationCode_activatedByCustomerId_idx" ON "ActivationCode"("activatedByCustomerId");

-- CreateIndex
CREATE INDEX "Device_customerId_idx" ON "Device"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "Device_customerId_deviceId_key" ON "Device"("customerId", "deviceId");

-- CreateIndex
CREATE INDEX "Notification_customerId_createdAt_idx" ON "Notification"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX "Ticket_customerId_idx" ON "Ticket"("customerId");

-- CreateIndex
CREATE INDEX "TicketMessage_ticketId_idx" ON "TicketMessage"("ticketId");

-- CreateIndex
CREATE INDEX "SupportConversation_customerId_updatedAt_idx" ON "SupportConversation"("customerId", "updatedAt");

-- CreateIndex
CREATE INDEX "SupportMessage_conversationId_createdAt_idx" ON "SupportMessage"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "KnowledgeEntry_status_idx" ON "KnowledgeEntry"("status");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralReward_planOrderId_key" ON "ReferralReward"("planOrderId");

-- CreateIndex
CREATE INDEX "ReferralReward_referrerId_idx" ON "ReferralReward"("referrerId");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayMotherAccount_accountName_key" ON "GatewayMotherAccount"("accountName");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayMotherAccount_requestId_key" ON "GatewayMotherAccount"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayUser_customerId_key" ON "GatewayUser"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayUser_keyHash_key" ON "GatewayUser"("keyHash");

-- CreateIndex
CREATE INDEX "GatewayUser_motherAccountId_idx" ON "GatewayUser"("motherAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayUsage_requestId_key" ON "GatewayUsage"("requestId");

-- CreateIndex
CREATE INDEX "GatewayUsage_gatewayUserId_createdAt_idx" ON "GatewayUsage"("gatewayUserId", "createdAt");

-- CreateIndex
CREATE INDEX "GatewayUsage_gatewayUserId_subscriptionId_occurredAt_idx" ON "GatewayUsage"("gatewayUserId", "subscriptionId", "occurredAt");

-- CreateIndex
CREATE INDEX "GatewayUsage_motherAccountId_createdAt_idx" ON "GatewayUsage"("motherAccountId", "createdAt");

-- AddForeignKey
ALTER TABLE "FamilyGroup" ADD CONSTRAINT "FamilyGroup_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FamilyMember" ADD CONSTRAINT "FamilyMember_familyGroupId_fkey" FOREIGN KEY ("familyGroupId") REFERENCES "FamilyGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FamilyInvite" ADD CONSTRAINT "FamilyInvite_familyGroupId_fkey" FOREIGN KEY ("familyGroupId") REFERENCES "FamilyGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_redeemCodeId_fkey" FOREIGN KEY ("redeemCodeId") REFERENCES "RedeemCode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_familyGroupId_fkey" FOREIGN KEY ("familyGroupId") REFERENCES "FamilyGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "OperationBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_familyGroupId_fkey" FOREIGN KEY ("familyGroupId") REFERENCES "FamilyGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_transferBatchId_fkey" FOREIGN KEY ("transferBatchId") REFERENCES "TransferBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskLog" ADD CONSTRAINT "TaskLog_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TransferBatch" ADD CONSTRAINT "TransferBatch_sourceGroupId_fkey" FOREIGN KEY ("sourceGroupId") REFERENCES "FamilyGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TransferBatch" ADD CONSTRAINT "TransferBatch_targetGroupId_fkey" FOREIGN KEY ("targetGroupId") REFERENCES "FamilyGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SwapRecord" ADD CONSTRAINT "SwapRecord_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BanEventRequest" ADD CONSTRAINT "BanEventRequest_banEventId_fkey" FOREIGN KEY ("banEventId") REFERENCES "AccountBanEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerEmailToken" ADD CONSTRAINT "CustomerEmailToken_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanOrder" ADD CONSTRAINT "PlanOrder_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Device" ADD CONSTRAINT "Device_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TicketMessage" ADD CONSTRAINT "TicketMessage_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportConversation" ADD CONSTRAINT "SupportConversation_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportMessage" ADD CONSTRAINT "SupportMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "SupportConversation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GatewayUser" ADD CONSTRAINT "GatewayUser_motherAccountId_fkey" FOREIGN KEY ("motherAccountId") REFERENCES "GatewayMotherAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GatewayUsage" ADD CONSTRAINT "GatewayUsage_gatewayUserId_fkey" FOREIGN KEY ("gatewayUserId") REFERENCES "GatewayUser"("id") ON DELETE CASCADE ON UPDATE CASCADE;

