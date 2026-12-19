import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { TierBadge } from "./tier-badge";

const checkedAt = "2026-12-18T07:22:50Z";
const later = "2026-12-18T07:29:50Z";
const free = { checkedAt, paidTier: "free-tier" };

it.each([
  [free, "Free"],
  [{ checkedAt, paidTier: "g1-ultra-tier" }, "Ultra"],
  [{ checkedAt, paidTier: "g1-pro-tier" }, "Pro"],
  [{ checkedAt }, ""],
] as const)("labels the paidTier directly %#", (health, label) => {
  expect(render(<TierBadge health={health} />).container.textContent).toBe(label);
});

it("does not present an earlier result as a test of the new membership", () => {
  const { container, rerender } = render(
    <TierBadge health={free} member={{ status: "PENDING", createdAt: later }} />
  );
  expect(container.textContent).toBe("邀请后未检测套餐");
  rerender(<TierBadge health={free} member={{ status: "ACTIVE", joinedAt: later }} />);
  expect(container.textContent).toBe("入组后未检测套餐");
});
