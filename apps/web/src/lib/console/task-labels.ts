export const taskNames: Record<string, string> = {
  AGENT_MIGRATE: "迁移子号",
  AGENT_REPLACE: "替换子号",
  INVITE_MEMBER: "邀请成员",
  REMOVE_MEMBER: "移除成员",
  REPLACE_MEMBER: "更换子号",
  SYNC_FAMILY_GROUP: "同步母号与家庭组",
  HEALTH_CHECK_ACCOUNT: "检查母号健康状态",
  OAUTH_AUTHORIZE: "获取账号授权",
  ACCEPT_INVITE: "接受家庭组邀请",
  TEST_LOGIN: "测试登录",
  PHONE_VERIFY: "验证手机号",
};

export const taskStates: Record<string, string> = {
  PENDING: "排队中",
  RUNNING: "执行中",
  SUCCESS: "已完成",
  INVITE_SENT: "邀请已发送",
  REPLACED_AND_INVITE_SENT: "已移除原子号并发出邀请",
  FAILED_RETRYABLE: "失败可重试",
  FAILED_FINAL: "已失败",
  MANUAL_REVIEW: "待人工处理",
  CANCELLED: "已终止",
};

const errors: Record<string, string> = {
  LOGIN_COOLDOWN: "登录冷却中，请稍后再试",
  ACCOUNT_NOT_FOUND: "找不到账号，请核对账号记录",
  LOGIN_REQUIRED: "需要重新登录",
  VERIFICATION_REQUIRED: "请在浏览器中完成身份验证",
  RESTRICTED_AGE: "年龄限制，请人工核对",
  CAPTCHA_REQUIRED: "需要完成人机验证",
  CAPTCHA: "需要完成人机验证",
  PASSWORD_ERROR: "请检查登录密码",
  INVITE_COOLDOWN: "邀请冷却中，请稍后再试",
  VALIDATION_REQUIRED: "需要二次验证",
};

export function taskHint(status: string, code?: string | null) {
  switch (status) {
    case "PENDING":
      return "等待执行";
    case "RUNNING":
      return "正在处理，请勿重复提交";
    case "SUCCESS":
      return "处理完成";
    case "INVITE_SENT":
    case "REPLACED_AND_INVITE_SENT":
      return "等待对方接受邀请";
    case "CANCELLED":
      return "任务已终止";
    case "MANUAL_REVIEW":
      return errors[code ?? ""] ?? "请核对实际结果，再标记完成或失败";
    default:
      return errors[code ?? ""] ?? "请查看详情，核对原因后再操作";
  }
}

export function taskExplanation(status: string, code?: string | null, message?: string | null) {
  if(code==="STEP_UNCONFIRMED")return message&&/^[一-鿿]/.test(message)?message:"操作中断，请核对名单，再从当前步骤继续";
  if(code==="STALLED"||code==="QUEUE_UNCONFIRMED")return "执行中断，远端结果未知，请先核对名单";
  if(code==="REDELIVERY"||code==="WAITING_DELIVERY")return "等待队列恢复，系统将自动重新派发";
  if (code === "AGENT_MIGRATE_ERROR") return "迁移中断，请核对原组和目标组，再决定如何补入";
  if (code === "INVITE_UNCONFIRMED") return "邀请尚未核实，请先查看母号名单";
  if (code === "SUPERSEDED") return "后续操作已成功，这条记录已归档";
  if (code === "ALREADY_REMOVED") return "成员此前已退出";
  if (code === "QUEUE_FAILED") return "未能加入队列，可重新提交";
  if (code === "REMOVE_UNCONFIRMED" || code === "REPLACE_UNCONFIRMED" || code === "ROSTER_CHANGED")
    return "成员关系待核实，请先同步家庭组";
  if (code === "JOIN_NOT_VISIBLE") return "母号名单还没有这个子号，请重新同步";
  if (code === "MANAGED_FAMILY_REVIEW") return "需要核对当前账号的家庭关系";
  if (code === "ACCOUNT_RISKY") return "账号状态异常，请先检查登录";
  if (code === "ACCOUNT_VERIFICATION_REQUIRED") return "需要在浏览器中验证身份";
  if (message?.includes("ERR_SOCKS")) return "代理连接失败，请检查网络";
  if (code === "PROFILE_ACQUIRE_FAILED" || message?.includes("browser has been closed"))
    return "浏览器未能启动或已关闭";
  if (status === "FAILED_FINAL" || status === "FAILED_RETRYABLE")
    return errors[code ?? ""] ?? "操作未完成，打开详情查看原因";
  return taskHint(status, code);
}
