import { taskNames, taskStates } from "./task-labels";
import type { TaskLog, TaskSummary } from "./types";

export const stages: Record<string, string> = {
  check: "检查账号和空位",
  remove: "退出原家庭组",
  invite: "发送邀请",
  accept: "子号接受邀请",
  verify: "确认家庭组归属",
  commit: "保存成员关系",
  done: "已完成",
};

export function taskParties(t: TaskSummary) {
  let p: Record<string, unknown> = {};
  try {
    p = JSON.parse(t.payload || "{}") ?? {};
  } catch {
    /* Historical tasks may lack a JSON payload. */
  }
  const email = (v: unknown): v is string => typeof v === "string" && /^[^\s@|]+@[^\s@|]+$/.test(v);
  const isMotherScoped = p.accountRole === "mother" || t.source === "console-account";
  const mother = [
    t.motherSnapshot?.loginEmail,
    t.account?.loginEmail,
    p.motherEmail,
    p.newMotherEmail,
    isMotherScoped ? p.email : undefined,
  ].find(email);
  const oldMother = email(p.oldMotherEmail) ? p.oldMotherEmail : undefined;
  const invites = Array.isArray(p.inviteEmails) ? p.inviteEmails.filter(email) : [];
  const children = [
    ...new Set(
      [
        t.replacesEmail,
        p.targetMemberEmail,
        p.oldEmail,
        t.seatEmail,
        p.childEmail,
        p.memberEmail,
        p.newUserEmail,
        p.newEmail,
        p.userEmail,
        ...invites,
        p.email,
        p.loginEmail,
        t.order?.userEmail,
        ...(t.childSnapshots ?? []).map((c) => c.loginEmail),
      ]
        .filter(email)
        .map((v) => v.toLowerCase())
        .filter((v) => v !== mother?.toLowerCase()),
    ),
  ];
  const joining = p.action === "family-join";
  const revoke = t.type === "REMOVE_MEMBER" && p.originalMemberStatus === "PENDING";
  return {
    mother,
    oldMother,
    children,
    joining,
    revoke,
    invites,
    readOnly: p.readOnly === true,
    name: joining ? "加入家庭组" : revoke ? "撤销邀请" : taskNames[t.type] || t.type,
  };
}

// Preserve full diagnostic URLs, error codes, and tokens; strip only raw password/cookie fields if ever present.
export function cleanMessage(value: string) {
  return value
    .replace(
      /((?:password|loginPassword|cookie|密码)["']?\s*[:=：]\s*["']?)[^\s"',;}]*/gi,
      "$1[已隐藏]",
    )
    .trim();
}

const phrases: [RegExp, string, string][] = [
  [
    /正在等待浏览器窗口|wait.*(?:adspower|profile|browser)|acquiring.*profile/i,
    "profile",
    "等待 AdsPower 浏览器窗口",
  ],
  [/GFA-mother-|复用专属环境|沿用同一母号|reus.*(?:hot|mother).*profile/i, "profile", "复用热母号环境"],
  [/已取得浏览器窗口|acquired.*(?:profile|browser)|profile acquired/i, "profile", "已取得 AdsPower 窗口"],
  [/ERR_SOCKS/i, "profile", "代理连接失败"],
  [/target page.*closed/i, "profile", "浏览器窗口已关闭"],
  [/dissolve-reauth/i, "accept", "解散子号空家庭组，正在重新验证身份"],
  [/qr_rt|QR verification page reached|扫码二验/i, "challenge", "处理 qr_rt 二次验证"],
  [/waiting.*(?:TOTP|fresh code)|TOTP.*(?:window|倒计时)|等待.*动态码/i, "login", "等待新的 TOTP 时间窗口"],
  [/TOTP submitted|submit.*TOTP|提交.*动态码/i, "login", "提交 2FA 动态码"],
  [/TOTP 2FA challenge|Generated TOTP/i, "login", "生成 2FA 动态码"],
  [/login success|专属环境登录成功/i, "login", "Google 登录成功"],
  [/starting login|logging in as|专属环境需要登录/i, "login", "登录 Google 账号"],
  [/(?:fill|enter|input).*email|输入邮箱/i, "login", "填写登录邮箱"],
  [/(?:fill|enter|input).*password|password submitted|输入密码/i, "login", "填写登录密码"],
  [/已派发子号|dispatch.*(?:accept|child)|queued.*accept.invite/i, "dispatch", "已派发子号接邀任务"],
  [/已接受邀请，正在自动同步/i, "roster", "已接邀，正在同步母号名单"],
  [/post-task-sync.*complete/i, "roster", "操作后名单已同步"],
  [/post-task.*(?:sync|scraped)|重新读取.*名单/i, "roster", "重新核对家庭组名单"],
  [/sync complete|已按母号名单对齐/i, "group", "家庭组名单已同步"],
  [
    /解散.*空|(?:dissolv|delet).*empty.*(?:group|family)|empty.family.*(?:delet|dissolv)/i,
    "accept",
    "解散子号的空家庭组",
  ],
  [/checking family group|检查家庭组/i, "group", "检查 Google 家庭组"],
  [/family group already exists/i, "group", "已确认家庭组存在"],
  [/family group created|wizard complete/i, "group", "家庭组已创建"],
  [
    /creation wizard|wizard step|creat(?:ing|e) (?:a )?(?:google )?family group/i,
    "group",
    "创建 Google 家庭组",
  ],
  [/checking google one family sharing/i, "sharing", "检查 Google One 家庭共享"],
  [/toggle is already on|family sharing successfully activated/i, "sharing", "Google One 家庭共享已开启"],
  [/enabling .*sharing|开启.*家庭共享/i, "sharing", "开启 Google One 家庭共享"],
  [/subscription refreshed/i, "subscription", "已核对订阅与到期时间"],
  [/scrap.*subscription|subscription.*expir|读取.*订阅/i, "subscription", "读取订阅套餐和到期时间"],
  [/invite sent, logging in child/i, "accept", "邀请已发送，切换子号接邀"],
  [/confirmed membership|membership verified|已确认入组/i, "verify", "已确认子号入组"],
  [
    /clicked join|accepting.*invit|(?:invite|invitation) accepted|正在接受邀请/i,
    "accept",
    "子号接受家庭邀请",
  ],
  [/verif.*(?:invitation|invite|membership)|核实邀请/i, "verify", "核对邀请与成员状态"],
  [/invite (?:completed successfully|result: success|sent)|invitation sent/i, "invite", "已确认邀请发出"],
  [
    /starting invite|clicked (?:send )?invite|sending.*invit|发送.*邀请|will invite/i,
    "invite",
    "发送家庭组邀请",
  ],
  [/removing member|clicked remove/i, "remove", "核对并移除成员"],
  [/removal verified|removed successfully/i, "remove", "已确认成员移除"],
  [/RT 已同窗保存/i, "oauth", "已保存 RT，已安排 AG 与套餐检测"],
  [/已有有效 RT/i, "oauth", "已有有效 RT，跳过重复授权"],
  [/inline.oauth|同窗.*RT|当前.*窗口.*RT|same.window.*oauth/i, "oauth", "在当前窗口完成 OAuth 并获取 RT"],
  [/oauth completed/i, "oauth", "OAuth 授权完成"],
  [/starting.*oauth|consent loop/i, "oauth", "请求 Google OAuth 授权"],
  [
    /sticky[- ]?proxy|粘性代理|language[- ]?server|(?:AGY|Antigravity).*probe|probing cloudcode/i,
    "probe",
    "通过粘性代理检测 Antigravity 服务和套餐",
  ],
];

export function parseTaskLog(log: TaskLog) {
  const message = cleanMessage(log.message);
  const status = message.match(/^Status → ([A-Z_]+)/)?.[1];
  const stageName = message.match(/^family-step (\w+)/)?.[1];
  const stage = log.extra?.stage || stageName;
  const problem =
    log.level === "ERROR" ||
    /failed|failure|not confirmed|rejected|未能|失败|异常|跳过派发|未找到|不重复|暂不/i.test(message);
  const match = phrases.find(([pattern]) => pattern.test(message));
  const label = (status && taskStates[status]) || (stageName && stages[stageName]) || match?.[2];
  return {
    phase: stage || match?.[1],
    label: (!problem && label) || message || "（空消息）",
    key: !!label || problem || ["ERROR", "WARN"].includes(log.level),
  };
}

export function chronological(logs: TaskLog[] = []) {
  // API returns newest first. Preserve insertion order for equal timestamps.
  return logs
    .slice()
    .reverse()
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

type Step = [string, string];
function workflow(t: TaskSummary): Step[] {
  const { invites, revoke, readOnly, joining } = taskParties(t);
  const start: Step[] = [
    ["profile", "获取浏览器窗口"],
    ["login", "登录并验证身份"],
  ];
  if (
    t.type === "AGENT_MIGRATE" ||
    t.type === "AGENT_REPLACE" ||
    (t.stage && ["REPLACE_MEMBER", "ACCEPT_INVITE"].includes(t.type)) ||
    joining
  ) {
    const inviteOnly =
      t.source === "transfer" || (t.type === "REPLACE_MEMBER" && t.source !== "console-family");
    return [
      "check",
      ...(t.type === "ACCEPT_INVITE" ? [] : ["remove"]),
      "invite",
      ...(inviteOnly ? [] : ["accept", "verify"]),
      "commit",
    ].map((s) => [s, stages[s]]);
  }
  switch (t.type) {
    case "SYNC_FAMILY_GROUP":
      if (invites.length)
        return [
          ...start,
          ["group", "检查家庭组与成员"],
          ["subscription", "核实订阅与共享"],
          ["invite", "邀请子号并核对名单"],
          ["dispatch", "处理授权与接邀派发"],
        ];
      return [
        ...start,
        ["group", "检查家庭组并同步名单"],
        ["subscription", "核对订阅与到期时间"],
        readOnly ? ["commit", "保存同步结果"] : ["sharing", "核对家庭共享与授权"],
      ];
    case "ACCEPT_INVITE":
      return [
        ...start,
        ["accept", "检查原组并接受邀请"],
        ["verify", "确认入组"],
        ["oauth", "核对授权与同步结果"],
      ];
    case "OAUTH_AUTHORIZE":
      return [
        ...start,
        ["oauth", "请求授权并提取 RT"],
        ["probe", "核验账号权限"],
        ["commit", "保存授权结果"],
      ];
    case "INVITE_MEMBER":
      return [...start, ["invite", "发送家庭邀请"], ["verify", "核实邀请结果"], ["roster", "同步成员名单"]];
    case "REMOVE_MEMBER":
      return [...start, ["remove", revoke ? "撤销待接受邀请" : "移除指定成员"], ["roster", "核对最新名单"]];
    case "REPLACE_MEMBER":
      return [...start, ["remove", "移除原成员"], ["invite", "邀请新成员"], ["roster", "核对最新名单"]];
    default:
      return [...start, ["probe", taskNames[t.type] || t.type], ["commit", "记录执行结果"]];
  }
}

export function taskProgress(t: TaskSummary) {
  const steps = workflow(t);
  const run = t.executions?.[0];
  const end = new Map<number, string>();
  const start = new Map<number, string>();
  const index = (phase?: string | null) => steps.findIndex(([key]) => key === phase);
  const compound = index("check") === 0;
  const pair = index("dispatch") >= 0;
  const alias: Record<string, string> = {
    challenge: index("oauth") >= 0 ? "oauth" : "login",
    sharing: "subscription",
    roster: pair ? "invite" : "oauth",
    oauth: pair ? "dispatch" : compound ? "accept" : "sharing",
    probe: pair ? "dispatch" : "oauth",
    profile: "check",
    login: "check",
    verify: "roster",
    group: "accept",
  };
  let current = 0;
  function observe(phase: string | undefined, at: string, finished?: string | null) {
    if (!phase) return;
    const i = index(phase) >= 0 ? index(phase) : index(alias[phase]);
    if (i < 0) return;
    if (!start.has(i)) start.set(i, at);
    if (finished) end.set(i, finished);
    current = Math.max(current, i);
  }
  const isRetryAttempt = (run?.attempt ?? t.attempt ?? 1) > 1;
  const logCutoff = isRetryAttempt ? (run?.startedAt || t.startedAt) : t.createdAt;
  const phaseStart = run?.startedAt || t.startedAt;
  if (phaseStart) start.set(0, phaseStart);
  for (const log of chronological(t.logs ?? (t.latestLog ? [t.latestLog] : []))) {
    if (logCutoff && Date.parse(log.createdAt) < Date.parse(logCutoff)) continue;
    const parsed = parseTaskLog(log);
    const stage = parsed.phase;
    if (stage === "challenge" && current <= index("login")) observe("login", log.createdAt);
    else observe(stage, log.createdAt);
    if (/已取得浏览器窗口|acquired profile|profile acquired/i.test(log.message))
      end.set(index("profile"), log.createdAt);
    if (/login successful|专属环境登录成功/i.test(log.message)) end.set(index("login"), log.createdAt);
    if (/sync complete/i.test(log.message)) end.set(index("group"), log.createdAt);
  }
  for (const step of run?.steps ?? []) observe(step.stage, step.startedAt, step.finishedAt);
  const awaitingRoster = t.status === "INVITE_SENT" && taskParties(t).joining;
  const complete =
    ["SUCCESS", "REPLACED_AND_INVITE_SENT", "INVITE_SENT"].includes(t.status) && !awaitingRoster;
  const interrupted =
    t.status.startsWith("FAILED") || t.status === "MANUAL_REVIEW" || t.status === "CANCELLED";
  if (index(t.stage) >= 0) current = index(t.stage);
  else if (t.status === "PENDING") current = 0;
  else if (!interrupted && end.has(current)) current = Math.min(current + 1, steps.length - 1);
  if (awaitingRoster) current = index("verify");
  if (complete || (t.stage === "done" && !interrupted)) current = steps.length;
  return steps.map(([id, label], i) => {
    const state =
      i < current
        ? "done"
        : i > current
          ? "waiting"
          : t.status === "CANCELLED"
            ? "stopped"
            : interrupted
              ? "error"
              : t.status === "PENDING"
                ? "queued"
                : "active";
    const at =
      state === "done"
        ? (end.get(i) ?? start.get(i + 1) ?? (i === steps.length - 1 ? t.finishedAt : null))
        : i === current
          ? interrupted
            ? (t.finishedAt ?? start.get(i))
            : start.get(i)
          : null;
    return { id, label, state, at };
  });
}
