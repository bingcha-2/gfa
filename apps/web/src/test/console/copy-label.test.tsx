import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { CopyLabel } from "@/components/console/google-family/copy-label";

vi.mock("sonner", () => ({ toast: {success: vi.fn(), error: vi.fn()} }));
afterEach(() => vi.unstubAllGlobals());

it("copies only the chosen field without expanding the family", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", {clipboard: {writeText}});
  const expand = vi.fn();
  render(<div><button onClick={expand}>展开</button>
    <CopyLabel label="母号邮箱" value="demo@example.org" />
    <CopyLabel label="家庭组名称" value="演示组" />
  </div>);
  fireEvent.click(screen.getByText("demo@example.org"));
  fireEvent.click(screen.getByRole("button", { name: "复制家庭组名称 演示组" }));
  expect(writeText.mock.calls).toEqual([["demo@example.org"], ["演示组"]]);
  expect(expand).not.toHaveBeenCalled();
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("家庭组名称已复制"));
});

it("reports denied clipboard access", async () => {
  vi.stubGlobal("navigator", {clipboard: {writeText: vi.fn().mockRejectedValue(new Error())}});
  render(<CopyLabel label="成员邮箱" value="member@example.org" />);
  fireEvent.click(screen.getByText("member@example.org"));
  await waitFor(() => expect(toast.error).toHaveBeenCalled());
});
