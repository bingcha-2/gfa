import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn());
const refreshStats = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({usePathname: () => "/console/groups", useSearchParams: () => new URLSearchParams()}));
vi.mock("@/components/console/shell/console-provider", () => ({ useConsole: () => ({ user: {role:"ADMIN"}, refreshStats, setRosterEmptyCount: refreshStats }) }));
vi.mock("@/lib/console/client-api", () => ({apiRequest: api, getErrorMessage: () => "error"}));
import GroupsPage from "@/app/(console)/console/(dashboard)/(family)/groups/page";
afterEach(cleanup);
const groups = ["occupied","empty","unknown"].map((state, index) => ({
  id: state, groupName: "Group " + index, rosterState: state, childCount: index === 0 ? 1 : 0, pendingChildCount: index === 1 ? 1 : 0,
  childEmails: index === 0 ? ["kid@example.com"] : [], status: "MANUAL_ONLY", availableSlots: 4,
  lastSyncedAt: index === 2 ? null : "2026-01-01T00:00:00Z",
  account: {
    subscriptionPlan:"Google AI Ultra 30 TB", id:state, loginEmail: state+"@example.com", status:"HEALTHY",
    hasToken: index < 2,
    health: index < 2 ? { google: "OK", antigravity: "OK", checkedAt: "2026-01-01T00:00:00Z", blocked: false } : null,
  },
}));
api.mockImplementation(async (resource: string) => resource === "family-groups" ? groups : resource === "accounts" ? groups.map(g=>g.account) : {members:[],invites:[]});
it("shows AG-usable mothers by default and filters by child or mother email", async () => {
  render(<GroupsPage />);
  await screen.findByText("2 个 AG 可用母号");
  expect(screen.queryByText("unknown@example.com")).toBeNull();
  expect(screen.getAllByRole("button", {name:/展开家庭组/})[0]).toHaveAccessibleName("展开家庭组 Group 1");
  expect(screen.getByText("1 个邀请待接受")).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:/待处理 1/}));
  expect(screen.getByText("unknown@example.com")).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:/全部 3/}));
  fireEvent.change(screen.getByRole("searchbox"), {target:{value:"kid@"}});
  expect(screen.getByText("occupied@example.com")).toBeVisible();
  expect(screen.queryByText("empty@example.com")).toBeNull();
});
it("opens a specific group's actions and mother editor", async () => {
  render(<GroupsPage />);
  fireEvent.click(await screen.findByRole("button",{name:"展开家庭组 Group 1"}));
  expect(await screen.findByText("邀请子号")).toBeVisible();
  fireEvent.click(screen.getByText("编辑母号"));
  expect(await screen.findByRole("dialog")).toHaveTextContent("empty@example.com");
});

it("excludes AG-disabled mothers from default AG-usable tab even if subscribed", async () => {
  const disabledUltra = {
    ...groups[1], id: "disabled",
    account: { ...groups[1].account, loginEmail: "disabled@example.com", health: { google: "OK", antigravity: "DISABLED", checkedAt: "2026-01-01T00:00:00Z", blocked: true } },
  };
  api.mockImplementationOnce(async () => []).mockImplementationOnce(async () => [...groups, disabledUltra]);
  render(<GroupsPage />);
  await screen.findByText("occupied@example.com");
  expect(screen.queryByText("disabled@example.com")).toBeNull();
  expect(screen.getByRole("button",{name:"AG 可用 2 组"})).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"有订阅 4 组"}));
  expect(screen.getByText("disabled@example.com")).toBeVisible();
});

it("includes AG-verify mothers in the default AG-usable tab and excludes them from pending when synced", async () => {
  const verifyUltra = {
    ...groups[1], id: "verify", groupName: "Group Verify",
    account: { ...groups[1].account, id: "verify", loginEmail: "verify@example.com", health: { google: "OK", antigravity: "VERIFY", checkedAt: "2026-01-01T00:00:00Z", blocked: false, reason: "VALIDATION_REQUIRED" } },
  };
  api.mockImplementationOnce(async () => []).mockImplementationOnce(async () => [...groups, verifyUltra]);
  render(<GroupsPage />);
  await screen.findByText("verify@example.com");
  expect(screen.getByText("AG 需二验")).toBeVisible();
  expect(screen.getByRole("button", {name: "AG 可用 3 组"})).toBeVisible();
  expect(screen.getByRole("button", {name: "待处理 1 组"})).toBeVisible();
});

it("displays probed paidTier badge and warns when subscribed mother dropped to free-tier", async () => {
  const probedGroups = [
    {
      ...groups[0], id: "probed-ultra",
      account: { ...groups[0].account, loginEmail: "ultra@example.com", health: { google: "OK", antigravity: "OK", checkedAt: "2026-12-18T08:00:00Z", blocked: false, paidTier: "g1-ultra-tier", currentTier: "free-tier" } },
    },
    {
      ...groups[1], id: "probed-free",
      account: { ...groups[1].account, loginEmail: "dropped@example.com", health: { google: "OK", antigravity: "OK", checkedAt: "2026-12-18T08:00:00Z", blocked: false, paidTier: "free-tier", currentTier: "free-tier" } },
    },
  ];
  api.mockImplementationOnce(async () => []).mockImplementationOnce(async () => probedGroups);
  render(<GroupsPage />);
  await screen.findByText("ultra@example.com");
  expect(screen.getByText("实测 Ultra")).toBeVisible();
  expect(screen.getByText("实测 Free · 订阅已掉")).toBeVisible();
});
it("requires an available managed child before submitting a replacement", async () => {
  const child = {id:"available", loginEmail:"available@example.com", memberships:[], banned:false, isMother:false};
  api.mockImplementation(async (resource:string) => {
    if (resource === "family-groups") return groups;
    if (resource === "accounts") return groups.map(g=>g.account);
    if (resource === "agent-accounts/memberships") return [
      child, {...child, banned:true, loginEmail:"disabled@example.com"}, {...child, isMother:true, loginEmail:"owner@example.com"},
      {...child, joinState:"进组中", loginEmail:"joining@example.com"}, {...child, memberships:[{}], loginEmail:"pending@example.com"},
    ];
    return {members:[{id:"kid",role:"member",email:"kid@example.com",status:"ACTIVE"}]};
  });
  render(<GroupsPage />);
  fireEvent.click(await screen.findByRole("button",{name:"展开家庭组 Group 0"}));
  fireEvent.click(await screen.findByText("更换子号"));
  const radio = await screen.findByRole("radio",{name:"available@example.com"});
  expect(screen.getAllByRole("radio")).toHaveLength(1);
  const confirm = screen.getByText("确认更换子号");
  expect(confirm).toBeDisabled();
  fireEvent.click(radio);
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
  expect(api).toHaveBeenCalledWith("family-groups/occupied/replace-member", {
    method:"POST",body:{targetMemberEmail:"kid@example.com",newUserEmail:"available@example.com",childId:"available"},
  });
});

it("isolates archived mothers into the archived tab and excludes them from active counts", async () => {
  const archivedMother = {
    ...groups[1], id: "archived-mother", groupName: "Group Archived",
    account: {
      ...groups[1].account, id: "archived-mother", loginEmail: "archived@example.com",
      archivedAt: "2026-12-17T10:25:00Z",
      health: { google: "OK", antigravity: "DISABLED", checkedAt: "2026-12-17T00:00:00Z", blocked: true },
    },
  };
  api.mockImplementationOnce(async () => []).mockImplementationOnce(async () => [...groups, archivedMother]);
  render(<GroupsPage />);
  await screen.findByText("occupied@example.com");
  expect(screen.queryByText("archived@example.com")).toBeNull();
  expect(screen.getByRole("button", { name: "全部 3 组" })).toBeVisible();
  expect(screen.getByRole("button", { name: "已归档 1 组" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "全部 3 组" }));
  expect(screen.queryByText("archived@example.com")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "已归档 1 组" }));
  expect(screen.getByText("archived@example.com")).toBeVisible();
});
