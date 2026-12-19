export type SessionUser = {
  id: string;
  email: string;
  displayName: string;
  role: string;
  permissions?: string[] | null;
  createdAt?: string;
};

export type AuthSession = {
  accessToken: string;
  user: SessionUser;
};

export type TaskRef = {
  id: string;
  type: string;
  status: string;
  stage?: string | null;
  seatEmail?: string | null;
  account?: { loginEmail: string } | null;
  createdAt: string;
};

export type BoundChild = {
  memberId: string;
  groupId: string;
  childId: string | null;
  email: string;
  memberStatus: string;
  joinedAt?: string | null;
  hasToken: boolean;
  banned: boolean;
  archived: boolean;
  health?: AccountSummary["health"];
};

export type AccountSummary = {
  recentActiveTasks?: TaskRef[];
  familySummary?: {
    groupId: string | null;
    groupName: string | null;
    availableSlots: number;
    pendingInviteCount: number;
    lastSyncedAt: string | null;
    children: BoundChild[];
  };
  id: string;
  name: string;
  loginEmail: string;
  archivedAt?: string | null;
  adspowerProfileId: string;
  status: string;
  syncError?: string | null;
  riskScore: number;
  dailyOperationCount: number;
  dailyOperationLimit: number;
  hasTotpSecret: boolean;
  hasToken?: boolean;
  health?: {
    google: string;
    antigravity: string;
    checkedAt: string;
    reason?: string;
    blocked: boolean;
    paidTier?: string;
    currentTier?: string | null;
  } | null;
  loginPassword?: string | null;
  totpSecret?: string | null;
  notes?: string | null;
  lastLoginAt?: string | null;
  lastHealthCheckAt?: string | null;
  subscriptionExpiresAt?: string | null;
  subscriptionStatus?: string | null;
  subscriptionPlan?: string | null;
  createdAt: string;
  updatedAt: string;
  _count?: {
    familyGroups: number;
    tasks: number;
  };
};

export type FamilyGroupSummary = {
  frequentMother?: boolean;
  rosterState?: "unknown" | "occupied" | "empty";
  childCount?: number;
  childIssues?: {email:string;issue:string}[];
  pendingChildCount?: number;
  unmanagedChildCount?: number;
  childEmails?: string[];
  id: string;
  groupName: string;
  maxMembers: number;
  memberCount: number;
  availableSlots: number;
  pendingInviteCount: number;
  pendingMemberCount?: number;
  pendingOver3DaysCount?: number;
  status: string;
  syncStatus?: string | null;
  autoAssignEnabled?: boolean;
  riskScore: number;
  createdAt: string;
  lastSyncedAt?: string | null;
  account?: {
    id: string;
    name: string;
    loginEmail: string;
    archivedAt?: string | null;
    status?: string;
    syncError?: string | null;
    notes?: string | null;
    subscriptionExpiresAt?: string | null;
    subscriptionStatus?: string | null;
    subscriptionStatusUpdatedAt?: string | null;
    subscriptionPlan?: string | null;
    createdAt?: string;
    hasToken?: boolean;
    health?: {
      google: string;
      antigravity: string;
      checkedAt: string;
      reason?: string;
      blocked: boolean;
      paidTier?: string;
      currentTier?: string | null;
    } | null;
  };
  _count?: {
    members: number;
    invites: number;
  };
};

export type OrderSummary = {
  id: string;
  orderNo: string;
  orderType?: "JOIN" | "SWAP" | "SUBSCRIPTION";
  userEmail: string;
  status: string;
  resultMessage?: string | null;
  createdAt: string;
  updatedAt: string;
  familyGroup?: {
    id: string;
    groupName: string;
  } | null;
  redeemCode?: {
    id: string;
    code: string;
  } | null;
  _count?: {
    tasks: number;
  };
  swapRecords?: Array<{
    id: string;
    oldEmail: string;
    newEmail: string;
    status: string;
    taskId: string | null;
    createdAt: string;
  }>;
};

export type MotherInfo = Pick<AccountSummary, "id" | "loginEmail" | "health" | "subscriptionPlan" | "subscriptionStatus" | "subscriptionExpiresAt" | "archivedAt">;

export type TaskLog = {
  id?: string | number;
  level: string;
  createdAt: string;
  message: string;
  extra?: { profileId?: string; retained?: boolean; stage?: string; attempt?: number } | null;
};

export type TaskExecution = {
  attempt: number;
  workerId?: string | null;
  status: string;
  startedAt: string;
  finishedAt?: string | null;
  steps: { id: number; stage: string; startedAt: string; finishedAt: string | null }[];
};

export type TaskSummary = {
  workerId?: string | null;
  seatEmail?: string | null;
  replacesEmail?: string | null;
  latestLog?: TaskLog | null;
  logs?: TaskLog[];
  executions?: TaskExecution[];
  linkedTasks?: TaskRef[];
  motherSnapshot?: MotherInfo & {
    archived: boolean;
    group?: {
      id: string;
      groupName: string;
      availableSlots: number;
      pendingInviteCount: number;
      members: { id: string; email: string; status: string }[];
    } | null;
  } | null;
  childSnapshots?: {
    id: string | null;
    loginEmail: string;
    hasToken: boolean;
    archived: boolean;
    banned: boolean;
    health: AccountSummary["health"];
    autoCheckNote?: string | null;
    autoCheckAt?: string | null;
    membershipStatus?: string | null;
    motherEmail?: string | null;
  }[];
  source?: string;
  stage?:string|null;
  batchId?:string|null;
  batch?:{title:string;paused:boolean}|null;
  retryAt?:string|null;
  attempt?:number;
  cancelRequested?:boolean;
  id: string;
  type: string;
  status: string;
  retryCount: number;
  maxRetryCount: number;
  payload?: string | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  createdAt: string;
  updatedAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  order?: {
    id: string;
    orderNo: string;
    userEmail: string;
  } | null;
  familyGroup?: {
    id: string;
    groupName: string;
  } | null;
  account?: {
    loginEmail?:string;
    id: string;
    name: string;
  } | null;
};

export type RedeemCodeSummary = {
  id: string;
  code: string;
  product: string;
  codeType: "JOIN_GROUP" | "ACCOUNT_SWAP" | "SUBSCRIPTION";
  status: string;
  redeemedBy?: string | null;
  usedAt?: string | null;
  expiresAt?: string | null;
  validDays?: number | null;
  swapLimit?: number;
  swapWindowHours?: number;
  createdAt: string;
  order?: {
    id: string;
    orderNo: string;
    userEmail: string;
    status: string;
  } | null;
};

export type PublicOrder = {
  orderNo: string;
  userEmail: string;
  status: string;
  resultMessage?: string | null;
  createdAt: string;
  updatedAt: string;
};

// ── 用户管理（客户业务）域类型 ────────────────────────────────────
// 后端 console/plans 返回原始 Plan 行：productEntitlements / bucketLimits /
// levels 均为 JSON 字符串（bucketLimits、levels 可空）。
export type ConsolePlan = {
  id: string;
  name: string;
  description: string | null;
  priceCents: number;
  durationDays: number;
  productEntitlements: string;
  bucketLimits: string | null;
  levels: string | null;
  weight: number;
  deviceLimit: number;
  weeklyTokenLimit: number | null;
  windowMs: number;
  active: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

// 客户列表行（含聚合）
export type ConsoleCustomerListItem = {
  id: string;
  email: string;
  status: string;
  emailVerified: boolean;
  displayName: string | null;
  referralCode: string;
  creditCents: number;
  createdAt: string;
  invitedById: string | null;
  orderCount: number;
  activeSubscriptions: number;
  totalPaidCents: number;
  deviceCount: number;
};
export type ConsoleCustomerList = {
  customers: ConsoleCustomerListItem[];
  total: number;
  page: number;
  pageSize: number;
};

export type ConsoleSubscriptionLite = {
  id: string;
  status: string;
  startsAt: string;
  expiresAt: string | null;
  productEntitlements: string;
  weight: number;
  deviceLimit: number;
  createdAt: string;
  config: string | null;
  bindings: string | null;
  levels: string | null;
};
export type ConsoleOrderLite = {
  id: string;
  subscriptionId: string | null;
  outTradeNo: string;
  amountCents: number;
  creditAppliedCents: number;
  payChannel: string;
  status: string;
  selection: string | null;
  paidAt: string | null;
  createdAt: string;
};
export type ConsoleDeviceLite = {
  id: string;
  deviceId: string;
  name: string | null;
  platform: string | null;
  status: string;
  lastSeenAt: string | null;
  lastIp: string | null;
  createdAt: string;
};
export type ConsoleCustomerDetail = {
  id: string;
  email: string;
  status: string;
  emailVerified: boolean;
  displayName: string | null;
  referralCode: string;
  referralLink: string;
  creditCents: number;
  invitedById: string | null;
  createdAt: string;
  updatedAt: string;
  subscriptions: ConsoleSubscriptionLite[];
  planOrders: ConsoleOrderLite[];
  devices: ConsoleDeviceLite[];
};

// 客户订单（含套餐名 + 客户邮箱）
export type ConsolePlanOrder = {
  id: string;
  customerId: string;
  subscriptionId: string | null;
  amountCents: number;
  creditAppliedCents: number;
  payChannel: string;
  outTradeNo: string;
  status: string;
  selection: string | null;
  catalogVersion: number | null;
  expiresAt: string;
  paidAt: string | null;
  createdAt: string;
  customer: { email: string } | null;
};
export type ConsolePlanOrderList = {
  orders: ConsolePlanOrder[];
  total: number;
  page: number;
  pageSize: number;
};

// 订阅（含套餐名 + 客户邮箱）
export type ConsoleSubscription = {
  id: string;
  customerId: string;
  planId: string | null;
  status: string;
  startsAt: string;
  expiresAt: string | null;
  productEntitlements: string;
  weight: number;
  deviceLimit: number;
  createdAt: string;
  /** 线路:绑定模式(绑定到具体上游号)或号池模式(卖用量,不占座位)。后端 rowToConfig 推断。 */
  line?: "bind" | "pool";
  /** Number of purchased carpool shares applied to every selected product. */
  shareSeats?: number;
  /** Product-scoped total API-equivalent USD caps. */
  usdQuotaByProduct?: Record<string, { fiveHour: number; weekly: number }>;
  /** Live enforcement windows. Amounts are visible only in the admin console. */
  usdQuotaUsageByProduct?: Record<string, {
    fiveHour: { used: number; limit: number; resetAt: string } | null;
    weekly: { used: number; limit: number; resetAt: string } | null;
  }>;
  config: string | null;
  bindings: string | null;
  levels: string | null;
  /** 绑定号详情(product → 账号),后端按 accountId 解析回填,供详情面板内联展示邮箱。 */
  boundAccounts?: Record<string, { id: number; email: string | null }>;
  plan: { name: string } | null;
  customer: { email: string } | null;
};
export type ConsoleSubscriptionList = {
  subscriptions: ConsoleSubscription[];
  total: number;
  page: number;
  pageSize: number;
};

// 工单
export type ConsoleTicketListItem = {
  id: string;
  subject: string;
  status: string;
  closedBy?: "CUSTOMER" | "ADMIN" | null;
  urgent: boolean;
  urgentAt: string | null;
  createdAt: string;
  updatedAt: string;
  customer: { email: string } | null;
  _count: { messages: number };
};
export type ConsoleTicketList = {
  tickets: ConsoleTicketListItem[];
  total: number;
  page: number;
  pageSize: number;
};
export type ConsoleTicketMessage = {
  id: string;
  authorType: string;
  body: string;
  createdAt: string;
};
export type ConsoleTicketDetail = {
  id: string;
  customerId: string;
  subject: string;
  status: string;
  closedBy?: "CUSTOMER" | "ADMIN" | null;
  urgent: boolean;
  urgentAt: string | null;
  createdAt: string;
  updatedAt: string;
  customer: { email: string } | null;
  messages: ConsoleTicketMessage[];
};

// 返佣记录
export type ConsoleReferralReward = {
  id: string;
  status: string;
  amountCents: number;
  createdAt: string;
  referrerId: string;
  referrerEmail: string | null;
  inviteeId: string;
  inviteeEmail: string | null;
  planOrderId: string;
  outTradeNo: string | null;
};
export type ConsoleReferralRewardList = {
  rewards: ConsoleReferralReward[];
  total: number;
  page: number;
  pageSize: number;
};

// 计费看板
export type BillingStats = {
  todayNewCustomers: number;
  activeSubscriptions: number;
  todayPaidCents: number;
  todayPaidCount: number;
  refundRate30d: number;
  planDistribution: { planId: string; planName: string; count: number }[];
};

// ── Bulk operation result types (family-groups bulk endpoints) ──

export type CrossInviteResult = {
  allocated: { groupId: string; accountId: string; queued: string[] }[];
  unplaceable: string[];
  alreadyActive: string[];
  reason?: string;
};

export type CrossRemoveResult = {
  queued: string[];
  notFound: string[];
  alreadyRemoved: string[];
  failed: string[];
};

export type BulkGroupInviteResult = {
  queued: string[];
  rejected: string[];
  reason?: string;
};

export type BulkGroupRemoveResult = {
  queued: string[];
  notFound: string[];
  alreadyRemoved: string[];
  failed: string[];
};

export type TransferBatchResult = {
  batchId: string;
  phase: string;
  totalMembers: number;
  memberEmails: string[];
  removeTaskIds: string[];
};

export type TransferStatusResult = {
  id: string;
  phase: string;
  sourceGroupId: string;
  targetGroupId: string;
  sourceGroupName: string;
  targetGroupName: string;
  totalMembers: number;
  removes: { success: number; failed: number; pending: number };
  invites: { sent: number; failed: number; pending: number };
  memberDetails: { email: string; removeStatus: string; inviteStatus?: string }[];
  errorDetail: { email: string; error: string }[];
  createdAt: string;
  updatedAt: string;
};

export type MigrateResult = {
  removedFromGroupId: string;
  removedFromGroupName: string;
  inviteResult: {
    targetGroupId: string;
    targetGroupName: string;
    taskId: string;
  } | null;
  error?: string;
};
