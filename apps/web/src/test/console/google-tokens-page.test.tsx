import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ request: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/console/client-api", () => ({ apiRequest: mocks.request, getErrorMessage: (error: Error) => error.message }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));
import GoogleTokensPage from "@/app/(console)/console/(dashboard)/(product)/google-tokens/page";

const token = { access_token: "access-secret", refresh_token: "refresh-secret", email: "owner@gmail.com", expires_at: Date.now() + 3600000, scope: "openid email" };
const config = { profiles: [{ profile: "antigravity", label: "Antigravity", available: true, scope: "openid email profile" }, { profile: "custom", label: "自定义 Google OAuth", available: false }] };
beforeEach(() => { sessionStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("Google token operator workflow", () => {
  it("defaults to Chrome diagnostic mode and does not offer export for an unsupported browser", async () => {
    mocks.request.mockImplementation(async (path: string) => path.endsWith("config") ? { profiles: [{ profile: "chrome-dice", label: "Chrome RT 验证", available: true, readyForExchange: false }] } : { taskId: "manual", status: "MANUAL_REVIEW", email: token.email, error: "DICE_NOT_OBSERVED", logs: [] });
    sessionStorage.setItem("console.google-token.task", "manual");
    render(<GoogleTokensPage />);
    expect(await screen.findByText(/尚未配置浏览器客户端/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "检测浏览器 RT 支持" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导出 RT JSON" })).not.toBeInTheDocument();
  });
  it("exports through the protected endpoint and shows renewal and login as separate states", async () => {
    sessionStorage.setItem("console.google-token.task", "verified");
    const rows = [{ email: token.email, refresh_token: "1//private-rt", aux_email: "null" }];
    mocks.request.mockImplementation(async (path: string) => path.endsWith("config") ? config : path.endsWith("export") ? rows : { taskId: "verified", status: "SUCCESS", email: token.email, result: { ...token, profile: "chrome-dice", refresh_verified_at: Date.now() }, logs: [] });
    const create = vi.fn().mockReturnValue("blob:test");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: create });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<GoogleTokensPage />);
    expect(await screen.findByText(/RT 续取：已核验/)).toHaveTextContent("上号兼容性：待目标工具验证");
    fireEvent.click(screen.getByRole("button", { name: "导出 RT JSON" }));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("google-tokens/export", { method: "POST", body: { taskIds: ["verified"] } }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(create).toHaveBeenCalledOnce();
    expect(JSON.stringify(sessionStorage)).not.toContain("private-rt");
    click.mockRestore();
  });
  it("starts, shows the result masked and clears sensitive form fields", async () => {
    mocks.request.mockImplementation(async (path: string) => {
      if (path.endsWith("config")) return config;
      if (path.endsWith("start")) return { taskId: "task-1" };
      return { taskId: "task-1", status: "SUCCESS", email: token.email, result: token, logs: [] };
    });
    render(<GoogleTokensPage />);
    fireEvent.change(screen.getByLabelText("Google 邮箱"), { target: { value: token.email } });
    fireEvent.change(screen.getByLabelText("Google 密码"), { target: { value: "password-secret" } });
    fireEvent.change(screen.getByLabelText("TOTP 密钥"), { target: { value: "totp-secret" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "登录并获取 token" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "登录并获取 token" }));
    expect(await screen.findByText("已获取 token")).toBeInTheDocument();
    expect(screen.getByLabelText("Access token")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Google 密码")).toHaveValue("");
    expect(screen.getByLabelText("TOTP 密钥")).toHaveValue("");
    expect(JSON.stringify(sessionStorage)).not.toMatch(/password-secret|totp-secret|access-secret|refresh-secret/);
    fireEvent.click(screen.getByRole("button", { name: "显示 token" }));
    expect(screen.getByLabelText("Access token")).toHaveAttribute("type", "text");
  });
  it("restores a task after reload, refreshes its token and leaves existing results after a failed refresh", async () => {
    sessionStorage.setItem("console.google-token.task", "restored");
    mocks.request.mockImplementation(async (path: string) => {
      if (path.endsWith("config")) return config;
      if (path.endsWith("refresh")) throw new Error("invalid_grant，请重新授权");
      return { taskId: "restored", status: "SUCCESS", email: token.email, result: token, logs: [] };
    });
    render(<GoogleTokensPage />);
    expect(await screen.findByText("已获取 token")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "刷新 token" }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith("invalid_grant，请重新授权"));
    expect(screen.getByLabelText("Access token")).toHaveValue("access-secret");
  });
  it("shows manual review and lets the operator clear a stale task reference", async () => {
    sessionStorage.setItem("console.google-token.task", "manual");
    mocks.request.mockImplementation(async (path: string) => path.endsWith("config") ? config : { taskId: "manual", status: "MANUAL_REVIEW", email: token.email, profileId: "browser-1", error: "需要验证", logs: [] });
    render(<GoogleTokensPage />);
    expect(await screen.findByText("需要人工处理")).toBeInTheDocument();
    expect(screen.getByText(/重新发起取令牌/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除当前结果" }));
    await act(async () => {});
    expect(sessionStorage.getItem("console.google-token.task")).toBeNull();
    expect(screen.queryByText("browser-1")).not.toBeInTheDocument();
  });
});
