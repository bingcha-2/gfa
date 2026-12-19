import type { Page } from "playwright";

export function manualWindowEnabled() {
  return process.env.GFA_MANUAL_WINDOW === "1" && process.env.ADSPOWER_HEADLESS !== "1";
}

export function defaultManualWaitMs() {
  if (!manualWindowEnabled()) return 0;
  const minutes = Number(process.env.GFA_MANUAL_WAIT_MINUTES || 5);
  return (Number.isFinite(minutes) && minutes > 0 ? Math.min(10, minutes) : 5) * 60_000;
}

// Only change the window containing this task's tab. Other AdsPower profiles
// may belong to the user or concurrently running jobs.
export async function setTaskWindow(page: Page, state: "normal" | "minimized") {
  if (!manualWindowEnabled() || (typeof page.isClosed === "function" && page.isClosed())) return false;
  try {
    const session = await page.context().newCDPSession(page);
    try {
      const { windowId, bounds } = await session.send("Browser.getWindowForTarget");
      if (bounds.windowState !== state) {
        if (state === "minimized" && ["fullscreen", "maximized"].includes(bounds.windowState ?? "")) {
          await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
        }
        await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: state } });
      }
      if (state === "normal") await page.bringToFront();
      return true;
    } finally {
      await session.detach().catch(() => {});
    }
  } catch {
    // A window manager may block focus changes. Leave the task visible for manual selection.
    return false;
  }
}
