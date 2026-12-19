import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Children } from "@/app/(console)/console/(dashboard)/(family)/agent-service/children";

vi.mock("@/components/console/shell/console-provider", () => ({ useConsole: () => ({}) }));
vi.mock("@/lib/console/client-api", () => ({
  apiRequest: async (path: string) => {
    if (path !== "agent-accounts/memberships?includeArchived=true") throw Error(path);
    return ["ok", "verify", "unknown", "untested", "pending", "outside", "archive"].map(id => ({
      id, loginEmail: id + "@example.com", hasToken: true, banned: false,
      archivedAt: id === "archive" ? "2026-12-17" : null,
      health: id === "untested" ? null : { google: "OK", antigravity: id.toUpperCase(), checkedAt: "2026-12-17" },
      memberships: id === "outside" ? [] : [{
        status: id === "pending" ? "PENDING" : "ACTIVE",
        familyGroup: { groupName: "family", account: { loginEmail: "mother@example.com" } },
      }],
    }));
  },
  getErrorMessage: () => "error",
}));
afterEach(cleanup);

it("starts with all joined children and keeps verification and pending checks in that group", async () => {
  render(<Children advanced={() => {}} />);
  await screen.findByText("ok@example.com");
  for (const id of ["verify", "unknown", "untested"]) expect(screen.getByText(id + "@example.com")).toBeVisible();
  for (const id of ["pending", "outside", "archive"]) expect(screen.queryByText(id + "@example.com")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: /^需二验/}));
  expect(screen.getByText("verify@example.com")).toBeVisible();
  expect(screen.queryByText("ok@example.com")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: /^待确认/}));
  expect(screen.getByText("untested@example.com")).toBeVisible();
  expect(screen.getByText("unknown@example.com")).toBeVisible();
  expect(screen.queryByText("verify@example.com")).toBeNull();
});

it("clears selections across views and isolates archived children from bulk actions", async () => {
  render(<Children advanced={() => {}} />);
  fireEvent.click(await screen.findByRole("checkbox", {name: "选择 ok@example.com"}));
  fireEvent.click(screen.getByRole("button", {name: /^全部子号/}));
  expect(screen.getByText("pending@example.com")).toBeVisible();
  expect(screen.getByText("outside@example.com")).toBeVisible();
  expect(screen.queryByText("archive@example.com")).toBeNull();
  expect(screen.getByRole("checkbox", {name: "选择 ok@example.com"})).not.toBeChecked();
  fireEvent.click(screen.getByRole("button", {name: /^已归档/}));
  expect(screen.getByText("archive@example.com")).toBeVisible();
  expect(screen.getByRole("checkbox", {name: "选择 archive@example.com"})).toBeDisabled();
  expect(screen.queryByText("批量退出")).toBeNull();
  expect(screen.queryByText("更多操作")).toBeNull();
});
