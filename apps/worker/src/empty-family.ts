import type { Page } from "playwright";

const origin = "https://myaccount.google.com";
const details = origin + "/family/details?hl=en";
const members = 'a[href*="family/member/"]';
const invites = 'a[href*="family/invitemembers"]';
const manager = /family manager|家庭群组管理员|家庭群組管理員/i;
const deleteGroup = /^(?:delete family group|delete your family group|删除家庭群组|刪除家庭群組)$/i;
const noGroup = /create (?:a |your )?family(?: group)?|view invitation|创建家庭群组|建立家庭群組|查看邀请|查看邀請/i;

export class FamilyReview extends Error {
  readonly code = "MANAGED_FAMILY_REVIEW";
}

function requireProof(value: unknown, reason: string): asserts value {
  if (!value) throw new FamilyReview(reason);
}

export async function sameAccount(page: Page, email: string) {
  const account = page.locator('a[href*="accounts.google.com/SignOutOptions"][aria-label]');
  const label = await account.getAttribute("aria-label", { timeout: 3000 });
  const addresses = label?.toLowerCase().match(/[\w.+-]+@[\w.-]+/g);
  requireProof(addresses?.length === 1 && addresses[0] === email.trim().toLowerCase(),
    "无法确认当前 Google 账号与目标子号一致");
}

async function inspect(page: Page, email: string) {
  await page.goto(details, { waitUntil: "load", timeout: 20000 });
  const url = new URL(page.url());
  if (url.origin === origin) await sameAccount(page, email);
  if (url.origin === origin && url.pathname === "/family/create") return null;
  requireProof(url.origin === origin && /^\/family(?:\/details)?\/?$/.test(url.pathname),
    "家庭组页面跳转异常，请人工确认");
  await page.locator(members + ", " + invites + ', a[href*="family/create"]')
    .or(page.getByText(noGroup)).first().waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  const cards = page.locator(members);
  const invite = page.locator(invites);
  const count = await cards.count();
  if (count > 1 && await page.getByRole("button", {
    name: /^(?:leave family group|退出家庭群组|退出家庭群組)$/i,
  }).isVisible()) return null;
  if (!await invite.count()) {
    if (!count && (await page.locator('a[href*="family/create"]').count() ||
      noGroup.test(await page.locator("body").innerText()))) return null;
    // A full group may have no invite link. Never infer that it is empty.
    if (count > 1) {
      const own = cards.filter({ hasText: manager });
      if (await own.count() === 1) {
        const href = await own.getAttribute("href");
        const target = new URL(href || "", origin);
        requireProof(target.origin === origin && /^\/family\/member\/g\/\d+$/.test(target.pathname),
          "无法确认管理员详情地址");
        await page.goto(target.href, { waitUntil: "load", timeout: 15000 });
        requireProof(!await page.getByRole("button", { name: deleteGroup }).count() &&
          !await page.getByText(email, { exact: true }).count(), "管理员所在家庭组非空，请人工处理");
        return null;
      }
    }
    throw new FamilyReview("无法确认家庭组成员或剩余名额");
  }
  requireProof(count === 1 && await invite.count() === 1 && await invite.isVisible(),
    "家庭组存在其他成员、待接受邀请或列表不完整");
  const slots = (await invite.innerText()).match(/\d+/g);
  requireProof(slots?.length === 1 && slots[0] === "5", "未确认全部 5 个家庭名额空闲");
  const card = cards.first();
  const link = new URL(await card.getAttribute("href") || "", origin);
  requireProof(await card.isVisible() && manager.test(await card.innerText()) &&
    link.origin === origin && /^\/family\/member\/g\/\d+$/.test(link.pathname),
    "未确认唯一成员为家庭管理员");
  return link.pathname;
}

// Re-read the live roster in a separate tab before each destructive click.
async function recheck(page: Page, email: string, path: string) {
  const check = await page.context().newPage();
  try {
    requireProof(await inspect(check, email) === path, "家庭组或管理员已变化");
  } finally {
    await check.close();
  }
}

export async function dissolveEmptyFamily(
  page: Page, email: string, reauth: () => Promise<boolean>, verifyInvitation: () => Promise<void>, signal?: AbortSignal,
): Promise<boolean> {
  try {
    const path = await inspect(page, email);
    if (!path) return false;
    await verifyInvitation();
    await page.goto(origin + path + "?hl=en", { waitUntil: "load", timeout: 15000 });
    await sameAccount(page, email);
    const button = page.getByRole("button", { name: deleteGroup }).or(page.getByRole("link", { name: deleteGroup })).first();
    await button.waitFor({ state: "visible", timeout: 6000 }).catch(() => {});
    const emailCount = await page.getByText(email, { exact: true }).count();
    const bodyText = await page.locator("body").innerText();
    const hasManager = manager.test(bodyText);
    const btnVisible = await button.isVisible();
    requireProof(emailCount >= 1 && hasManager && btnVisible,
      `管理员详情与子号不符或缺少删除家庭组按钮 (emailCount=${emailCount}, hasManager=${hasManager}, btnVisible=${btnVisible})`);
    await recheck(page, email, path);
    requireProof(new URL(page.url()).origin === origin && new URL(page.url()).pathname === path,
      "管理员页面已变化");
    await sameAccount(page, email);
    signal?.throwIfAborted();
    await button.click({ timeout: 3000 });

    let pageDeleteClicked = false;
    let dialogDeleteClicked = false;
    let lastStepUrl = page.url();
    let lastButtons: string[] = [];
    for (let step = 0; step < 18; step++) {
      await page.waitForTimeout(1000);
      const url = new URL(page.url());
      lastStepUrl = url.href;
      if (url.origin === "https://accounts.google.com") {
        await recheck(page, email, path);
        signal?.throwIfAborted();
        requireProof(await reauth(), `解散家庭组需要人工验证 (${url.pathname})`);
        // Google often redirects to challenge/pwd after clicking Delete on /family/delete,
        // then returns to /family/delete?rapt=... where Delete must be clicked again.
        pageDeleteClicked = false;
        dialogDeleteClicked = false;
        continue;
      }
      requireProof(url.origin === origin, `解散家庭组时出现未知跳转 (${url.origin}${url.pathname})`);
      if (url.pathname !== path && !/\/family\/delete/i.test(url.pathname) && /^\/family(?:\/details|\/create)?\/?$/.test(url.pathname)) {
        break;
      }
      const dialog = page.locator('dialog[open]:visible, [role="dialog"]:visible, [role="alertdialog"]:visible').filter({ hasText: /delete (?:your )?family group|删除家庭群组|刪除家庭群組/i }).last();
      const hasDialog = await dialog.isVisible().catch(() => false);
      const onDeletePage = /\/family\/delete/i.test(url.pathname);
      if ((url.pathname === path || onDeletePage) && hasDialog && !dialogDeleteClicked) {
        const confirm = dialog.getByRole("button", {
          name: /^(?:delete(?: (?:your )?family(?: group)?)?|yes,?\s*delete|删除(?:家庭群组)?|刪除(?:家庭群組)?|确认删除|確認刪除)$/i,
        }).last();
        if (!await confirm.isVisible().catch(() => false)) {
          lastButtons = await dialog.getByRole("button").allInnerTexts().catch(() => []);
          continue;
        }
        await recheck(page, email, path);
        signal?.throwIfAborted();
        await confirm.click({ timeout: 3000 });
        dialogDeleteClicked = true;
        continue;
      }
      if (onDeletePage && !pageDeleteClicked && !hasDialog) {
        // Check any confirmation checkboxes on /family/delete before clicking Delete
        const checkboxes = page.locator('input[type="checkbox"]:visible, [role="checkbox"]:visible');
        const cbCount = await checkboxes.count();
        for (let i = 0; i < cbCount; i++) {
          const cb = checkboxes.nth(i);
          const checked = await cb.isChecked().catch(async () => (await cb.getAttribute("aria-checked")) === "true");
          if (!checked) await cb.click({ timeout: 2000 }).catch(() => {});
        }
        const confirm = page.getByRole("button", {
          name: /^(?:delete(?: (?:your )?family(?: group)?)?|yes,?\s*delete|删除(?:家庭群组)?|刪除(?:家庭群組)?|确认删除|確認刪除)$/i,
        }).last();
        if (!await confirm.isVisible().catch(() => false)) {
          lastButtons = await page.getByRole("button").allInnerTexts().catch(() => []);
          continue;
        }
        await recheck(page, email, path);
        requireProof(page.url() === url.href, "确认页面已变化");
        signal?.throwIfAborted();
        await confirm.click({ timeout: 3000 });
        pageDeleteClicked = true;
        continue;
      }
      lastButtons = await page.getByRole("button").allInnerTexts().catch(() => []);
    }

    const deletePageSample = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 350);
    await page.goto(details, { waitUntil: "load", timeout: 20000 });
    await sameAccount(page, email);
    const after = new URL(page.url());
    const remainingCount = await page.locator(members + ", " + invites).count();
    requireProof(after.origin === origin && /^\/family(?:\/details|\/create)?\/?$/.test(after.pathname) &&
      !remainingCount &&
      (after.pathname === "/family/create" || await page.locator('a[href*="family/create"]').isVisible() ||
       noGroup.test(await page.locator("body").innerText())),
      `未能验证家庭组已解散 (pageDel=${pageDeleteClicked}, dlgDel=${dialogDeleteClicked}, lastUrl=${lastStepUrl.split("?")[0]}, sample="${deletePageSample}")`);
    return true;
  } catch (error) {
    if (error instanceof FamilyReview) throw error;
    throw new FamilyReview("家庭组检查或解散未完成，请核实 Google 页面后再继续");
  }
}
