import { memberDetailAddress, pendingManager } from "./family-page-data";
import type { Page } from "playwright";
import { FamilyReview, sameAccount } from "./empty-family";

const query =
  'from:google.com {subject:"family group" subject:"family invitation" subject:"family on Google" subject:家庭群组 subject:家庭群組 subject:家庭组}';
const invitation =
  /invited|invitation|invite you|join .{0,60}family|邀请|邀請/i;
const empty =
  /no messages matched|no results found|没有符合|未找到.*邮件|找不到符合|沒有符合/i;
const trusted = new Set([
  "families.google.com",
  "myaccount.google.com",
  "families.google",
]);

export function inviteLink(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !trusted.has(url.hostname)
    )
      return null;
    if (
      !/^\/(?:family\/|families\/)?(?:join|accept|invitation|invite|joinfamily|joinfamilygroup)(?:\/|$)/i.test(
        url.pathname,
      )
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

// Searching only does not open messages or follow links. The read-only check uses this path.
export async function searchFamilyMail(page: Page, email: string, expectedMother?: string) {
  const mother = expectedMother?.trim().toLowerCase();
  const fullQuery = mother ? `${query} "${mother}"` : query;
  await page.goto(
    "https://mail.google.com/mail/u/0/#search/" + encodeURIComponent(fullQuery),
    { waitUntil: "domcontentloaded", timeout: 30000 },
  );
  const rows = page.locator(
    'tr.zA:visible, [role="main"] [role="row"]:visible',
  );
  const noMail = page.getByText(empty).first();
  await rows
    .first()
    .or(noMail)
    .first()
    .waitFor({ state: "visible", timeout: 20000 })
    .catch(() => {
      throw new FamilyReview("Gmail 搜索未完成或页面无法识别");
    });
  const url = new URL(page.url());
  if (
    url.origin !== "https://mail.google.com" ||
    !url.hash.startsWith("#search/")
  ) {
    throw new FamilyReview("Gmail 未进入预期搜索页面");
  }
  await sameAccount(page, email);
  const matching = rows.filter({ hasText: invitation }).filter({
    has: page.locator('[email$="@google.com" i]'),
  });
  return matching;
}

export async function readFamilyInvitation(
  page: Page,
  email: string,
  expectedMother?: string,
): Promise<string | null> {
  const rows = await searchFamilyMail(page, email, expectedMother);
  const count = await rows.count();
  if (!count) return null;
  if (count !== 1 && !expectedMother?.trim())
    throw new FamilyReview("找到多封家庭邀请，请人工确认目标家庭组");
  await rows.first().click();
  const message = page
    .locator("div.adn:visible")
    .filter({ has: page.locator('span.gD[email$="@google.com" i]') });
  await message.first().waitFor({ state: "visible", timeout: 10000 });
  await sameAccount(page, email);
  // Use the latest visible message in the thread in case multiple invites were grouped together.
  const latest = message.last();
  const linkInfos = await latest.locator(".a3s a[href]").evaluateAll((links) =>
    links.map((link) => ({
      href: link.getAttribute("href") || "",
      text: (link.textContent || "").replace(/\s+/g, " ").trim(),
    })),
  );
  const hrefs = linkInfos.map((l) => l.href);
  let valid = [
    ...new Set(hrefs.map(inviteLink).filter((url): url is string => !!url)),
  ];
  if (valid.length === 0) {
    // Google's invitation emails wrap the primary CTA button in notifications.googleapis.com/email/redirect.
    // verifyFamilyInvitation will still verify the final landing URL is on a trusted Google Family host.
    const ctaPattern =
      /accept|join|get started|view invitation|接受|加入|查看邀请|查看邀請|开始|開始/i;
    const redirectCandidates = linkInfos
      .filter((l) => {
        try {
          const u = new URL(l.href);
          return (
            u.protocol === "https:" &&
            u.hostname === "notifications.googleapis.com" &&
            u.pathname === "/email/redirect" &&
            ctaPattern.test(l.text)
          );
        } catch {
          return false;
        }
      })
      .map((l) => l.href);
    valid = [...new Set(redirectCandidates)];
  }
  if (valid.length !== 1) {
    const hosts = [
      ...new Set(
        hrefs
          .map((h) => {
            try {
              return new URL(h).hostname + new URL(h).pathname.slice(0, 32);
            } catch {
              return "";
            }
          })
          .filter(Boolean),
      ),
    ].slice(0, 6);
    throw new FamilyReview(
      `邮件中未找到唯一可信的 Google 家庭邀请链接 (valid=${valid.length}, total=${hrefs.length}, sample=${hosts.join(", ")})`,
    );
  }
  return valid[0];
}

// An old email by itself is not evidence that Google still accepts the invitation.
export async function verifyFamilyInvitation(page: Page, email: string, expectedMother?: string) {
  const preview = await page.context().newPage();
  try {
    const href = await readFamilyInvitation(preview, email, expectedMother);
    if (!href) throw new FamilyReview("未找到新的家庭邀请，已保留原家庭组");
    await preview.goto(href, { waitUntil: "load", timeout: 20000 });
    const url = new URL(preview.url());
    const action = preview.getByRole("button", {
      name: /^(join family(?: group)?|accept invitation|加入家庭群组|接受邀请|加入家庭群組|接受邀請)$/i,
    });
    if (
      url.protocol !== "https:" ||
      !trusted.has(url.hostname) ||
      !(await action.isVisible()) ||
      !(await action.isEnabled())
    )
      throw new FamilyReview("无法确认邀请仍有效，已保留原家庭组");
    await sameAccount(preview, email);
  } finally {
    await preview.close();
  }
}

const managerLabel = /family manager|家庭群组管理员|家庭群組管理員/i;
const emails = (s: string) => [
  ...new Set(s.toLowerCase().match(/[\w.+-]+@[\w.-]+/g) ?? []),
];
function trustedPage(page: Page) {
  const url = new URL(page.url());
  if (url.protocol !== "https:" || url.port || !trusted.has(url.hostname))
    throw new FamilyReview("家庭页面来源无法确认");
}

type AcceptLogFn = (level: "INFO" | "WARN", message: string) => Promise<void> | void;

function safePageUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw.slice(0, 120);
  }
}

const JOIN_REJECTION_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /12\s*months?|once every 12|switch family groups? once|12\s*[个個]?月|一年[内內]只能/i,
    reason: "Google 限制：12 个月内只能更换一次家庭组",
  },
  {
    pattern: /same country|different country|not in the same country|不同[国國]家|同一[国國]家|所在[国國]家|地[区區]不同/i,
    reason: "Google 限制：子号与母号所在国家/地区不一致",
  },
  {
    pattern: /invitation.{0,40}(?:expired|no longer valid|invalid|cancell?ed)|[邀邀][请請].{0,20}(?:已[过過]期|失效|[无無]效|已取消)/i,
    reason: "家庭组邀请已过期或失效",
  },
  {
    pattern: /family group is full|maximum number of|家庭(?:群)?[组組]已[满滿]/i,
    reason: "目标家庭组人数已满",
  },
];

const GENERIC_JOIN_REJECTION =
  /can(?:not|'t|’t) join (?:this )?family|unable to join (?:this )?family|[无無]法加入(?:此)?家庭/i;

async function readPostJoinContext(page: Page) {
  const url = safePageUrl(page.url());
  const selectors = [
    '[role="alert"]:visible, [role="alertdialog"]:visible, [role="dialog"]:visible',
    'main:visible, [role="main"]:visible',
    "body",
  ];
  let snippet = "";
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    if (!(await loc.count().catch(() => 0))) continue;
    const text = await loc.innerText({ timeout: 1500 }).catch(() => "");
    const normalized = text.replace(/\s+/g, " ").trim();
    if (normalized) {
      snippet = normalized.slice(0, 300);
      break;
    }
  }
  return { url, snippet };
}

function classifyJoinRejection(snippet: string): string | null {
  if (!snippet) return null;
  for (const { pattern, reason } of JOIN_REJECTION_PATTERNS) {
    if (pattern.test(snippet)) return reason;
  }
  if (GENERIC_JOIN_REJECTION.test(snippet)) {
    return `Google 拒绝加入家庭组：${snippet.slice(0, 160)}`;
  }
  return null;
}

export async function acceptVerified(
  page: Page,
  child: string,
  expected: string,
  check: () => Promise<void>,
  signal?: AbortSignal,
  log?: AcceptLogFn,
) {
  const mother = expected.trim().toLowerCase();
  if (!mother || mother === child.trim().toLowerCase())
    throw new FamilyReview("目标管理员身份无效");
  async function inspect(afterClick = false) {
    signal?.throwIfAborted();
    await page.goto("https://myaccount.google.com/family/details?hl=en", {
      waitUntil: "load",
    });
    trustedPage(page);
    await sameAccount(page, child);
    const cards = page.locator('a[href*="family/member/"]:visible');
    if (!(await cards.count())) return false;
    const members=await cards.evaluateAll(links=>links.map(a=>{
      const container=a.closest("li,[data-member],.member-card")??a.parentElement;
      const card=container && container.querySelectorAll('a[href*="family/member/"]').length===1 && !container.matches("body,main,[role=main]") ? container : a;
      const walker=document.createTreeWalker(card,NodeFilter.SHOW_TEXT);
      const parts:string[]=[];
      while(walker.nextNode()){
        const node=walker.currentNode;
        if(node.parentElement?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))parts.push(node.textContent??"");
      }
      return {text:parts.join(" "),href:a.getAttribute("href")||""};
    }));
    const managers=members.filter(m=>managerLabel.test(m.text));
    if(afterClick&&!managers.length)return false;
    if(managers.length!==1)throw new FamilyReview("已有家庭组，管理员身份不明确");
    let ids=emails(managers[0].text);
    if(!ids.length){
      const url=new URL(managers[0].href,"https://myaccount.google.com/");
      if (
        url.origin !== "https://myaccount.google.com" ||
        !url.pathname.startsWith("/family/member/")
      )
        throw new FamilyReview("管理员链接无效");
      await page.goto(url.href, { waitUntil: "load" });
      trustedPage(page);
      await sameAccount(page, child);
      const main = page.locator('main:visible,[role="main"]:visible');
      if ((await main.count()) === 1) ids = emails(await main.innerText());
      const address = await memberDetailAddress(page);
      if (address && !ids.includes(address)) ids.push(address);
    }
    if (afterClick && !ids.length) return false;
    if (ids.length !== 1 || ids[0] !== mother)
      throw new FamilyReview("已有家庭组，无法匹配目标管理员，已保留原组");
    return true;
  }
  if (await inspect()) return true;
  const view = page
    .getByText(/^(view invitation|查看邀请|查看邀請)$/i)
    .filter({ visible: true });
  const n = await view.count();
  if (n > 1) throw new FamilyReview("有多个邀请，请核实");
  if (n === 1) {
    await view.click();
    await page.waitForURL("https://myaccount.google.com/family/pendinginvitations**", {timeout:1200}).catch(()=>{});
    if (new URL(page.url()).pathname === "/family/pendinginvitations") {
      trustedPage(page);
      await page.reload({waitUntil:"load"});
    }
  }
  else {
    if (
      !/create (?:a |your )?family|创建家庭群组|建立家庭群組/i.test(
        await page.locator("body").innerText(),
      )
    )
      throw new FamilyReview("无法确认子号当前家庭状态");
    const href = await readFamilyInvitation(page, child);
    if (!href) throw new FamilyReview("未找到家庭邀请");
    await page.goto(href, { waitUntil: "load" });
  }
  const join = page.getByRole("button", {
    name: /^(join family(?: group)?|accept invitation|加入家庭群组|接受邀请|加入家庭群組|接受邀請)$/i,
  });
  const link = page.getByRole("link", {name:/^join$/i});
  await join.or(link).first().waitFor({ timeout: 10000 });
  trustedPage(page);
  await sameAccount(page, child);
  if (await link.count()) {
    if (await link.count() !== 1 || await join.count() || await pendingManager(page) !== mother)
      throw new FamilyReview("无法确认邀请来自目标母号");
    const url = new URL(await link.getAttribute("href") || "",page.url());
    if (url.origin !== "https://families.google.com" || !/^\/join\/promo(?:\/|$)/.test(url.pathname) || url.username || url.password)
      throw new FamilyReview("无法确认加入链接");
    await page.goto(url.href,{waitUntil:"load",timeout:30000});
    trustedPage(page);
    await sameAccount(page, child);
  }
  await join.first().waitFor({ timeout: 10000 });
  const main = page.locator('main:visible,[role="main"]:visible');
  const text = (await main.count()) === 1 ? await main.innerText() : "";
  const senders = emails(text).filter((e) => e !== child.toLowerCase());
  if (
    (await join.count()) !== 1 ||
    senders.length !== 1 ||
    senders[0] !== mother ||
    !/invited you|invited to join|invitation from|family manager|邀请你|邀請你|邀请您|邀請您|管理员|管理員/i.test(
      text,
    )
  )
    throw new FamilyReview("无法确认邀请来自目标母号");
  await check();
  signal?.throwIfAborted();
  const emit = async (level: "INFO" | "WARN", message: string) => {
    try {
      await log?.(level, message);
    } catch {}
  };
  await join.click();
  await emit("INFO", `[accept-invite] Clicked Join for ${child} -> ${mother}`);
  let joinHidden = true;
  await join.waitFor({ state: "hidden", timeout: 8000 }).catch(() => {
    joinHidden = false;
  });
  const postClick = await readPostJoinContext(page);
  const rejection = classifyJoinRejection(postClick.snippet);
  if (rejection) {
    await emit(
      "WARN",
      `[accept-invite] Join rejected (url=${postClick.url}, joinHidden=${joinHidden}): ${postClick.snippet}`,
    );
    throw new FamilyReview(rejection);
  }
  try {
    const confirmed = await inspect(true);
    if (confirmed) {
      await emit("INFO", `[accept-invite] Confirmed membership in ${mother}`);
      return true;
    }
    const postInspect = await readPostJoinContext(page);
    await emit(
      "WARN",
      `[accept-invite] Membership not confirmed after Join (postClickUrl=${postClick.url}, joinHidden=${joinHidden}, postClickText=${postClick.snippet || "(empty)"}, inspectUrl=${postInspect.url})`,
    );
    return false;
  } catch (err) {
    if (err instanceof FamilyReview || signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    await emit(
      "WARN",
      `[accept-invite] Post-join verification failed (${msg}; postClickUrl=${postClick.url}, joinHidden=${joinHidden}, postClickText=${postClick.snippet || "(empty)"})`,
    );
    return false;
  }
}
