import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import TasksPage from "@/app/(console)/console/(dashboard)/(family)/tasks/page";
import { TaskFlow, TaskTopology } from "@/app/(console)/console/(dashboard)/(family)/tasks/topology";
import { LiveLogs } from "@/app/(console)/console/(dashboard)/(family)/tasks/runtime";
import { Children } from "@/app/(console)/console/(dashboard)/(family)/agent-service/children";
import { MotherAccounts } from "@/app/(console)/console/(dashboard)/(family)/accounts/mother-accounts";
import { parseTaskLog, taskProgress } from "@/lib/console/task-progress";
import type { TaskLog, TaskSummary } from "@/lib/console/types";

const api = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ usePathname: () => "/console/accounts" }));
vi.mock("@/components/console/shell/console-provider", () => ({
  useConsole: () => ({ user: { role: "ADMIN" } }),
}));
vi.mock("@/lib/console/client-api", () => ({ apiRequest: api, getErrorMessage: () => "error" }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  api.mockReset();
  window.history.replaceState(null, "", "/");
});

const createdAt = "2026-12-18T10:00:00.000Z";
const next = "2026-12-18T10:00:03.200Z";
const mother = "mother+one@example.org";
const kid = "kid@example.org";
const health = {
  google: "OK",
  antigravity: "OK",
  paidTier: "g1-ultra-tier",
  blocked: false,
  checkedAt: createdAt,
};
const account = { id: "mother", name: "Example", loginEmail: mother, health };
const task: TaskSummary = {
  id: "sync",
  type: "SYNC_FAMILY_GROUP",
  status: "RUNNING",
  createdAt,
  retryCount: 0,
  maxRetryCount: 3,
  account,
  payload: JSON.stringify({ inviteEmails: [kid] }),
  motherSnapshot: {
    ...account,
    archived: false,
    group: {
      id: "g",
      groupName: "G",
      availableSlots: 4,
      pendingInviteCount: 1,
      members: [{ id: "m", email: kid, status: "PENDING" }],
    },
  },
  childSnapshots: [
    {
      id: "child",
      loginEmail: kid,
      health,
      hasToken: true,
      archived: false,
      banned: false,
      membershipStatus: "PENDING",
      autoCheckNote: "等待复检",
    },
  ],
  linkedTasks: [
    { id: "sync", type: "SYNC_FAMILY_GROUP", status: "RUNNING", createdAt },
    { id: "accept", type: "ACCEPT_INVITE", status: "PENDING", createdAt, seatEmail: kid },
  ],
};
function log(message: string, at = createdAt, level = "INFO"): TaskLog {
  return { message, createdAt: at, level };
}

it.each([
  ["正在等待浏览器窗口", "等待 AdsPower"],
  ["Acquired profile abc", "已取得"],
  ["Reusing GFA-mother-1", "复用热母号"],
  ["[gmail-login] Filling email", "填写登录邮箱"],
  ["Entering password", "填写登录密码"],
  ["Waiting 3s for fresh TOTP", "时间窗口"],
  ["TOTP submitted", "提交 2FA"],
  ["[ensure-family-group] Checking family group status", "检查 Google"],
  ["No family group found — starting creation wizard", "创建 Google"],
  ["Enabling family sharing toggle...", "开启 Google One"],
  ["Subscription refreshed: ACTIVE", "到期时间"],
  ["Dissolving child's empty family group", "解散"],
  ["[sync+pair] 同窗直接向子号 kid 发送家庭组邀请", "发送家庭组邀请"],
  ["[accept-invite] Clicked Join", "接受家庭邀请"],
  ["Confirmed membership in family", "已确认子号入组"],
  ["[inline-oauth] 在当前已登录窗口内顺手获取 RT", "OAuth"],
  ["[inline-oauth] qr_rt 二验解锁", "二次验证"],
  ["[post-task-sync] Complete", "名单已同步"],
  ["[sync+pair] 已派发子号 kid 单窗接邀+取RT任务", "已派发子号接邀任务"],
  ["Language Server probe", "粘性代理"],
  ["custom step tokenized", "custom step tokenized"],
])("translates %s", (message, expected) => expect(parseTaskLog(log(message)).label).toContain(expected));

it("infers one live step per workflow, and respects the latest attempt, saved phases and failures", () => {
  for (const type of [
    "AGENT_MIGRATE",
    "AGENT_REPLACE",
    "SYNC_FAMILY_GROUP",
    "ACCEPT_INVITE",
    "INVITE_MEMBER",
    "OAUTH_AUTHORIZE",
    "REMOVE_MEMBER",
    "REPLACE_MEMBER",
  ]) {
    const steps = taskProgress({ ...task, type });
    expect(steps.length).toBeGreaterThanOrEqual(4);
    expect(steps.length).toBeLessThanOrEqual(6);
    expect(steps.filter((s) => s.state === "active")).toHaveLength(1);
  }
  const run = { attempt: 2, startedAt: next, status: "RUNNING", steps: [] };
  const steps = taskProgress({
    ...task,
    executions: [run],
    logs: [log("TOTP submitted", next), log("Invite sent")],
  });
  expect(steps[0]).toMatchObject({ state: "done", at: next });
  expect(steps[1]).toMatchObject({ state: "active", id: "login" });
  const failed = taskProgress({
    ...task,
    type: "AGENT_MIGRATE",
    status: "MANUAL_REVIEW",
    stage: "invite",
    executions: [{ ...run, steps: [{ id: 1, stage: "remove", startedAt: createdAt, finishedAt: next }] }],
  });
  expect(failed[1]).toMatchObject({ state: "done", at: next });
  expect(failed[2]).toMatchObject({ state: "error", id: "invite" });
  expect(taskProgress({ ...task, status: "SUCCESS" }).every((s) => s.state === "done")).toBe(true);
});

it("shows all invitees and routes both ways, including switching a linked task", () => {
  const onFocus = vi.fn();
  const { unmount } = render(
    <TaskFlow task={{ ...task, payload: JSON.stringify({ inviteEmails: [kid, "second@test.com"] }) }} />,
  );
  expect(screen.getByText(mother)).toBeVisible();
  expect(screen.getAllByText("子号")).toHaveLength(2);
  unmount();
  render(<TaskTopology task={task} onFocus={onFocus} windowButton={() => null} />);
  expect(screen.getByText("定位母号")).toHaveAttribute(
    "href",
    "/console/accounts?q=mother%2Bone%40example.org",
  );
  expect(screen.getByText("定位子号")).toHaveAttribute("href", "/console/agent-service?q=kid%40example.org");
  expect(screen.getByText("管理家庭组")).toHaveAttribute("href", "/console/groups?accountId=mother");
  for (const text of [
    "实测 Ultra",
    "已用 1 / 5 成员位 · 剩余 4 空位",
    "待接受 PENDING",
    "已有 RT",
    "等待复检",
  ])
    expect(screen.getByText(text)).toBeVisible();
  fireEvent.click(screen.getByText("接受家庭组邀请"));
  expect(onFocus).toHaveBeenCalledWith("accept");
});

it("keeps unknown and debug logs, filters and copies only sanitized visible messages", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const logs = [
    log("Login successful at https://myaccount.google.com/family/details?hl=en", next),
    { ...log("Unknown checkpoint code=REMOVE_ERROR password=test-secret", next, "DEBUG"), extra: { profileId: "ad-7" } },
    log("Acquired profile"),
  ];
  render(<LiveLogs task={{ ...task, logs }} />);
  expect(screen.getByText("+3.2s")).toBeVisible();
  fireEvent.click(screen.getByText("完整实时日志 (3)"));
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(screen.getByText(/https:\/\/myaccount\.google\.com\/family\/details\?hl=en/)).toBeVisible();
  fireEvent.click(screen.getByText("最新在前"));
  expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Acquired");
  fireEvent.change(screen.getByLabelText("日志级别"), { target: { value: "DEBUG" } });
  fireEvent.change(screen.getByLabelText("搜索日志"), { target: { value: "ad-7" } });
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText(/Unknown checkpoint/)).toHaveTextContent("code=REMOVE_ERROR");
  expect(screen.getByText(/Unknown checkpoint/)).not.toHaveTextContent("test-secret");
  fireEvent.click(screen.getByText(/复制日志/));
  expect(writeText.mock.calls[0][0]).toContain("Unknown checkpoint code=REMOVE_ERROR");
  expect(writeText.mock.calls[0][0]).not.toMatch(/test-secret|Login successful/);
});

it("loads off-page focus directly, polls every 2.5s and stops polling the previous task", async () => {
  vi.useFakeTimers();
  window.history.replaceState(null, "", "/console/tasks?focus=sync&q=kid");
  api.mockImplementation(async (path: string) => {
    if (path === "tasks/runtime") return { workers: [], running: [], redis: true };
    if (path.startsWith("tasks?")) return { items: [], counts: {}, total: 0 };
    if (path === "tasks/sync")
      return {
        ...task,
        startedAt: createdAt,
        logs: [{ ...log("TOTP submitted"), extra: { profileId: "p1", retained: true } }],
      };
    if (path === "tasks/accept")
      return { ...task, id: "accept", status: "SUCCESS", type: "ACCEPT_INVITE", linkedTasks: [] };
    throw Error(path);
  });
  await act(async () => {
    render(<TasksPage />);
  });
  expect(screen.getByLabelText("搜索任务")).toHaveValue("kid");
  expect(screen.getByText("复用热母号环境")).toBeVisible();
  const requests = () => api.mock.calls.filter(([url]) => url === "tasks/sync").length;
  expect(requests()).toBe(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2500);
  });
  expect(requests()).toBe(2);
  await act(async () => {
    fireEvent.click(within(screen.getByRole("dialog")).getByText("接受家庭组邀请"));
  });
  expect(api).toHaveBeenCalledWith("tasks/accept");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(requests()).toBe(2);
});

it("deep links to a pending child and filters siblings without fetching anything else", async () => {
  window.history.replaceState(null, "", "/console/agent-service?q=kid%40example.org");
  api.mockResolvedValue(
    [kid, "sibling@example.org"].map((loginEmail) => ({
      id: loginEmail,
      loginEmail,
      memberships: [
        { status: "PENDING", familyGroup: { id: "g", groupName: "Group", availableSlots: 3, account } },
      ],
      lastTaskId: "accept",
      joinState: "进组中",
    })),
  );
  render(<Children advanced={() => {}} />);
  expect(await screen.findByText(kid)).toBeVisible();
  expect(screen.getByText("查看母号")).toHaveAttribute(
    "href",
    "/console/accounts?q=mother%2Bone%40example.org",
  );
  expect(screen.getByText(/查看任务进度/)).toHaveAttribute("href", "/console/tasks?focus=accept");
  fireEvent.click(screen.getByText("同组子号"));
  expect(screen.getByText("sibling@example.org")).toBeVisible();
  expect(api).toHaveBeenCalledTimes(1);
});

it("shows archived mothers on direct search and links live tasks from the family column", async () => {
  window.history.replaceState(null, "", "/console/accounts?q=mother%2Bone%40example.org");
  api.mockImplementation(async (path: string) =>
    path === "accounts"
      ? [
          {
            ...account,
            archivedAt: createdAt,
            status: "DISABLED",
            recentActiveTasks: [task],
            familySummary: {
              groupId: "g",
              availableSlots: 4,
              children: [{ memberId: "m", email: kid, hasToken: true, health, memberStatus: "ACTIVE" }],
            },
          },
        ]
      : {},
  );
  render(<MotherAccounts />);
  expect(await screen.findByText(mother)).toBeVisible();
  expect(screen.getByText(/执行中 · 同步母号/)).toHaveAttribute("href", "/console/tasks?focus=sync");
  fireEvent.click(screen.getByText(kid));
  expect(await screen.findByRole("dialog")).toHaveTextContent("已入组 ACTIVE");
  expect(screen.queryByText("移除子号")).toBeNull();
});

it("offers only available standbys and keeps conflicts and eviction scoped to the selected mother", async () => {
  window.history.replaceState(null, "", "/console/accounts?q=mother%2Bone%40example.org");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  api.mockImplementation(async (path: string) => {
    if (path === "accounts")
      return [
        {
          ...account,
          status: "HEALTHY",
          health: { ...health, paidTier: "free-tier" },
          familySummary: {
            groupId: "group",
            availableSlots: 4,
            children: [{ groupId: "group", memberId: "m", email: kid, health, memberStatus: "ACTIVE" }],
          },
        },
      ];
    if (path === "agent-accounts/memberships")
      return ["standby", "joined", "blocked"].map((id) => ({
        loginEmail: id + "@example.org",
        hasPassword: true,
        memberships: id === "joined" ? [{}] : [],
        banned: id === "blocked",
      }));
    if (path === "family-ops/pair") return { childConflicts: [{}] };
    return {};
  });
  render(<MotherAccounts />);
  fireEvent.click(await screen.findByText("母子联动 / 拉子号"));
  const standby = await screen.findByRole("option", { name: "standby@example.org" });
  expect(standby).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: "joined@example.org" })).toBeNull();
  expect(screen.queryByRole("option", { name: "blocked@example.org" })).toBeNull();
  fireEvent.change(screen.getByLabelText("选择备用子号"), { target: { value: "standby@example.org" } });
  fireEvent.click(screen.getByText("单窗拉子号入此母号"));
  expect(await screen.findByRole("alert")).toHaveTextContent("账号已存在");
  expect(api).toHaveBeenCalledWith("family-ops/pair", {
    method: "POST",
    body: { motherEmail: mother, childLines: ["standby@example.org"] },
  });
  const evict = screen.getByText("清退子号（保留母号不归档）");
  fireEvent.click(evict);
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(kid));
  expect(api.mock.calls.some(([url]) => url === "family-ops/evict-free")).toBe(false);
  confirm.mockReturnValue(true);
  await act(async () => {
    fireEvent.click(evict);
  });
  expect(api).toHaveBeenCalledWith("family-ops/evict-free", {
    method: "POST",
    body: { motherEmails: [mother] },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("移除子号"));
  });
  expect(api).toHaveBeenCalledWith("family-groups/group/remove-member", {
    method: "POST",
    body: { memberEmail: kid },
  });
});

it("opens and releases the child window for manual review of a child task", async () => {
  window.history.replaceState(null, "", "/console/tasks?focus=accept");
  api.mockImplementation(async (path: string) => {
    if (path === "tasks/runtime") return { workers: [], running: [], redis: true };
    if (path.startsWith("tasks?")) return { items: [], counts: {}, total: 0 };
    if (path === "tasks/accept")
      return { ...task, id: "accept", type: "ACCEPT_INVITE", status: "MANUAL_REVIEW", linkedTasks: [] };
    return {};
  });
  render(<TasksPage />);
  fireEvent.click(await screen.findByText("打开常驻人工窗口"));
  const finish = await screen.findAllByText("关闭窗口并释放");
  expect(api).toHaveBeenCalledWith("family-ops/manual-window/open", { method: "POST", body: { email: kid } });
  await act(async () => {
    fireEvent.click(finish[0]);
  });
  expect(api).toHaveBeenCalledWith("family-ops/manual-window/finish", {
    method: "POST",
    body: { email: kid },
  });
});
