export const QUEUE_NAMES = {
  invite: "family-invite-queue",
  remove: "family-remove-queue",
  replace: "family-replace-queue",
  sync: "family-sync-queue",
  health: "account-health-queue",
  retry: "manual-retry-queue",
  automation: "automation-queue",
  change2fa: "change-2fa-queue",
  bulk2fa: "bulk-2fa-queue"
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export const TASK_TYPES = {
  inviteMember: "INVITE_MEMBER",
  removeMember: "REMOVE_MEMBER",
  replaceMember: "REPLACE_MEMBER",
  syncFamilyGroup: "SYNC_FAMILY_GROUP",
  healthCheckAccount: "HEALTH_CHECK_ACCOUNT",
  oauthAuthorize: "OAUTH_AUTHORIZE",
  acceptInvite: "ACCEPT_INVITE",
  phoneVerify: "PHONE_VERIFY",
  change2fa: "CHANGE_2FA",
  bulk2fa: "BULK_2FA"
} as const;

export type TaskType = (typeof TASK_TYPES)[keyof typeof TASK_TYPES];

export type InviteMemberPayload = {
  taskId?: string;
  orderId?: string;
  familyGroupId: string;
  accountId: string;
  userEmail: string;
  /** ISO date string for member-level expiry. Worker sets FamilyMember.expiresAt from this. */
  memberExpiresAt?: string;
  ignoreCooldown?: boolean;
};

export type ReplaceMemberPayload = {
  taskId?: string;
  orderId?: string;
  familyGroupId: string;
  accountId: string;
  targetMemberEmail: string;
  newUserEmail: string;
  /** Audit trail: 'ADMIN_REPLACE' | 'SWAP_REQUEST' */
  reason?: string;
  /** ISO date string inherited from old member's expiresAt */
  inheritedExpiresAt?: string;
  ignoreCooldown?: boolean;
};

export type RemoveMemberPayload = {
  taskId?: string;
  familyGroupId: string;
  accountId: string;
  memberEmail: string;
  /** Optional batch of member emails to remove in a single browser session on the same group */
  memberEmails?: string[];
  ignoreCooldown?: boolean;
};

export type SyncFamilyGroupPayload = {
  readOnly?: boolean;
  taskId?: string;
  familyGroupId: string;
  accountId: string;
  ignoreCooldown?: boolean;
  /** Capture Mother Antigravity OAuth RT in the same browser window if missing */
  captureMotherRt?: boolean;
  /** Send invitation(s) to child email(s) in the same browser window right after group setup */
  inviteEmails?: string[];
  /** Child AgentAccount IDs corresponding to inviteEmails for automatic follow-up accept+RT */
  pairChildIds?: string[];
  /** Physical block on consuming SMS unlock codes (for testing / dry probing) */
  disableSmsUnlock?: boolean;
};

export type HealthCheckAccountPayload = {
  taskId?: string;
  accountId: string;
  ignoreCooldown?: boolean;
};

export type Change2FAPayload = {
  taskId?: string;
  accountId: string;
  ignoreCooldown?: boolean;
};

export type Bulk2FAPayload = {
  jobId: string;
};

export type PhoneInfo = {
  phoneNumber: string;
  countryCode: string;
  smsUrl: string;
};

export type AutomationPayload = {
  taskId?: string;
  action: "oauth" | "accept-invite" | "phone-verify" | "family-join";
  /** Account credentials — passed from client, not stored server-side */
  credentials: {
    email: string;
    password: string;
    recoveryEmail?: string;
    totpSecret?: string;
  };
  childCredentials?: {
    email: string;
    password: string;
    recoveryEmail?: string;
    totpSecret?: string;
  };
  /** OAuth-specific: redirect URI for code exchange */
  redirectUri?: string;
  /** OAuth-specific: state parameter */
  oauthState?: string;
  /** Phone numbers for verification (accept-invite & phone-verify only) */
  phones?: PhoneInfo[];
  /** Optional AdsPower profile override for one-off maintenance tasks. */
  profileId?: string;
  /** Leave the AdsPower browser open when Google requires manual verification. */
  keepBrowserOpenOnChallenge?: boolean;
  /** Optional caller label for task diagnostics. */
  source?: string;
  /** Optional dispatch.aimgen.tech/sms-unlock CDK(s) for automatic 2nd-verification unlock. */
  smsUnlockCode?: string;
  /** Physical block on consuming SMS unlock codes (for testing / dry probing). */
  disableSmsUnlock?: boolean;
  /** Skip inline OAuth RT capture during accept-invite / family-join when explicitly requested. */
  skipRtCapture?: boolean;
  /** Target family metadata for direct active membership confirmation without extra mother sync. */
  familyTarget?: {
    accountId: string;
    familyGroupId: string;
    childId: string;
  };
  /** Internal console-only token extraction. Never accepted from public DTOs. */
  googleTokenOAuth?: import("./google-token-flow").GoogleTokenOAuthConfig;
};

export * from "./google-token-flow";

// Redis key prefixes used by worker infrastructure
export const REDIS_KEYS = {
  profileLock: "gfa:lock:profile:",
  workerHeartbeat: "gfa:heartbeat:",
  browserPool: "gfa:pool:profile:",
  schedulerLock: "gfa:scheduler:running",
} as const;


// Task status values matching Prisma TaskStatus enum
export type TaskStatusValue =
  | "PENDING"
  | "RUNNING"
  | "SUCCESS"
  | "INVITE_SENT"
  | "REPLACED_AND_INVITE_SENT"
  | "FAILED_RETRYABLE"
  | "FAILED_FINAL"
  | "MANUAL_REVIEW"
  | "CANCELLED";

/**
 * Default BullMQ job options for all task queues.
 * Spread into every queue.add() call so TRANSIENT failures auto-retry.
 *
 * - attempts: 3 total tries (1 initial + 2 retries)
 * - backoff: exponential, 30s → 60s → 120s
 */
export const JOB_DEFAULTS = {
  attempts: 3,
  backoff: { type: "exponential" as const, delay: 30_000 },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 500 },
} as const;

export {
  PRICING,
  QUOTA_WEIGHTS,
  CLAUDE_TIER_PRICING,
  CLAUDE_TIER_WEIGHTS,
  type Family,
  type FamilyPrice,
  type ClaudeTier,
  type QuotaWeight,
} from "./pricing";

export {
  calculateQuotaCu,
  resolveQuotaRate,
  type ModelQuotaRate,
  type QuotaProvider,
  type QuotaRateQuality,
  type QuotaUsage,
  type ResolvedQuotaRate,
} from "./quota-rates";

export {
  calculateApiValue, requireApiValue, hasApiPrice, installApiPriceSnapshots, getApiPriceSnapshots, apiPriceRegistryAt,
  type ApiPriceRegistry, type ApiPriceModel, type TokenPrice, type ApiPricingProvider,
  type ApiContextTier,
  type ApiPricingMode,
  type ApiValuationQuality,
  type ApiValueUsage,
} from "./api-pricing";

export {
  API_USD_DEFAULT_LEVELS,
  API_USD_QUOTA_PER_SEAT_DEFAULTS,
  cheapestApiUsdLevel,
  type ApiUsdQuotaDefault,
} from "./subscription-usd-quota";

export { modelsDevRegistry } from "./models-dev-pricing";

// Raw statements here are static SQL with unquoted ? bind markers, never user input.
export function bindSql(sql: string): string {
  let n = 0;
  return sql.replace(/\?/g, () => "$" + ++n);
}

export function safeTaskText(message: string) {
  return message.replace(/(https?:\/\/)[^\s/@]+@/gi, "$1")
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1")
    .replace(/((?:password|totp|refresh_token|access_token|authorization)\s*[:=]\s*)(?:Bearer\s+)?[^\s,]+/gi, "$1[hidden]");
}

export function removalKey(groupId: string, email: string) {
  return JSON.stringify(["remove", groupId, email.trim().toLowerCase()]);
}
export {
  familyProxyUrl,
  familyBrowserProxy,
  newFamilyProxySession,
  familyProxySessionForAccount,
  hasFamilyProxySessionTemplate,
  familyProxySessionRedisKey,
  FAMILY_PROXY_SESSION_TTL_SECONDS,
} from "./family-proxy";
export * from "./family-browser";
export { rosterFields, rosterSummary, currentFamilyUse } from "./family-roster";
export {
  parseCredentialLines,
  extractTotpSecret,
  isRefreshTokenField,
  isEmailField,
  type ParsedCredentialLine,
  type ParseCredentialLinesResult,
} from "./credential-parser";
