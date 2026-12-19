import { inviteLink, readFamilyInvitation, verifyFamilyInvitation } from "../family-invitation";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { dissolveEmptyFamily, FamilyReview } from "../empty-family";

const email = "child@example.test";
const identity = `<a href="https://accounts.google.com/SignOutOptions" aria-label="Google Account: Child (${email})">Account</a>`;
const owner = '<a href="family/member/g/123">Child Family manager</a>';
const invite = '<a href="family/invitemembers">Send invitations (5 remaining)</a>';
const member = '<a href="family/member/g/456">Other member</a>';
const pending = '<a href="family/member/i/789">Invitation expires tomorrow</a>';
const empty = owner + invite;
const outside = '<a href="family/create">Create a family group</a>';
const detail = `<p>${email}</p><p>Family manager</p>
<button onclick="document.querySelector('dialog').showModal()">Delete family group</button>
<dialog>Delete family group?<button onclick="location.href='/family/deleted'">Delete</button></dialog>`;

let browser: Browser, context: BrowserContext, page: Page;
let roster: (read: number) => string;
let profile: string;
let submitted: number;
let reads: number;

beforeAll(async () => {
  browser = await chromium.launch({ channel: process.env.GFA_TEST_BROWSER_CHANNEL });
});
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  context = await browser.newContext({ serviceWorkers: "block" });
  submitted = reads = 0;
  profile = detail;
  roster = () => submitted ? outside : empty;
  // Intercept every request, including the independent roster checks.
  await context.route("**/*", async route => {
    const path = new URL(route.request().url()).pathname;
    let body: string;
    if (path === "/family/details") body = roster(++reads);
    else if (path === "/family/member/g/123") body = profile;
    else if (path === "/family/deleted") { submitted++; body = "Deleted"; }
    else return route.abort();
    await route.fulfill({ contentType: "text/html", body: identity + body });
  });
  page = await context.newPage();
  vi.spyOn(page, "waitForTimeout").mockResolvedValue(undefined);
});
afterEach(async () => { await context.close(); });
const run = () => dissolveEmptyFamily(page, email, async () => false, async () => {});

it("only confirms once and checks the resulting membership", async () => {
  expect(await run()).toBe(true);
  expect(submitted).toBe(1);
  expect(reads).toBe(4);
});

it.each([
  ["member", empty + member],
  ["pending invitation", empty + pending],
  ["missing capacity", owner + '<a href="family/invitemembers">Invite</a>'],
  ["reserved slot", empty.replace("5", "4")],
  ["unknown role", empty.replace("manager", "member")],
  ["unknown member link", empty.replace("/g/", "/unknown/")],
  ["full managed group", owner + member],
])("does not delete with %s", async (_, html) => {
  roster = () => html;
  await expect(run()).rejects.toBeInstanceOf(FamilyReview);
  expect(submitted).toBe(0);
});

it("preserves ordinary member and ungrouped flows", async () => {
  roster = () => owner + member + "<button>Leave family group</button>";
  expect(await run()).toBe(false);
  roster = () => outside;
  expect(await run()).toBe(false);
  expect(submitted).toBe(0);
});
it("blocks a different signed-in account", async () => {
  await expect(dissolveEmptyFamily(page, "other@example.test", async () => false, async () => {}))
    .rejects.toBeInstanceOf(FamilyReview);
  expect(submitted).toBe(0);
});
it("blocks another manager's profile", async () => {
  profile = detail.replace(email, "other@example.test");
  await expect(run()).rejects.toBeInstanceOf(FamilyReview);
  expect(submitted).toBe(0);
});
it("stops when a member arrives before confirmation", async () => {
  roster = n => n >= 3 ? empty + member : empty;
  await expect(run()).rejects.toBeInstanceOf(FamilyReview);
  expect(submitted).toBe(0);
});
it("does not retry when deletion could not be verified", async () => {
  roster = () => empty;
  await expect(run()).rejects.toBeInstanceOf(FamilyReview);
  expect(submitted).toBe(1);
});

it("never confirms a generic or unrelated dialog", async () => {
  profile = detail.replace("Delete family group?", "Delete payment method?");
  await expect(run()).rejects.toBeInstanceOf(FamilyReview);
  expect(submitted).toBe(0);
});
it("does not click after cancellation", async () => {
  const abort = new AbortController();
  abort.abort();
  await expect(dissolveEmptyFamily(page, email, async () => false, async () => {}, abort.signal))
    .rejects.toBeInstanceOf(FamilyReview);
  expect(submitted).toBe(0);
  expect(await page.getByRole("dialog").count()).toBe(0);
});

it("preserves the original group without a verified invitation", async () => {
  await expect(dissolveEmptyFamily(page, email, async () => false, async () => {
    throw new FamilyReview("No invitation");
  })).rejects.toBeInstanceOf(FamilyReview);
  expect(submitted).toBe(0);
  expect(reads).toBe(1);
});


const href = "https://families.google.com/join/fixture";
const mailRow = '<tr class="zA"><td><span email="families-noreply@google.com">Google</span>Family group invitation</td></tr>';
async function mailbox(rows: string, link = href, account = identity) {
  await context.route("https://mail.google.com/**", route => route.fulfill({
    contentType: "text/html",
    body: account + '<main role="main"><table>' + rows + '</table></main>' +
      '<div class="adn" hidden><span class="gD" email="families-noreply@google.com">Google</span>' +
      `<div class="a3s"><a href="${link}">Join</a></div></div>` +
      '<script>document.querySelector("table").onclick=()=>document.querySelector(".adn").hidden=false</script>',
  }));
}
it("checks a Gmail invitation without accepting it", async () => {
  await mailbox(mailRow);
  await context.route(href, route => route.fulfill({ contentType: "text/html",
    body: identity + '<button onclick="location.href=\'/family/deleted\'">Join family group</button>' }));
  await verifyFamilyInvitation(page, email);
  expect(submitted).toBe(0);
});
it("refuses mismatched Gmail accounts", async () => {
  await mailbox(mailRow, href, identity.replace(email, "other@example.test"));
  await expect(readFamilyInvitation(page, email)).rejects.toBeInstanceOf(FamilyReview);
});
it("stops on multiple invitations", async () => {
  await mailbox(mailRow + mailRow);
  await expect(readFamilyInvitation(page, email)).rejects.toBeInstanceOf(FamilyReview);
});
it("ignores unrelated family messages", async () => {
  await mailbox(mailRow.replace("invitation", "newsletter"));
  expect(await readFamilyInvitation(page, email)).toBeNull();
});
it("does not visit lookalike domains or group deletion links", async () => {
  expect(inviteLink("https://families.google.com.example.test/join/x")).toBeNull();
  expect(inviteLink("https://myaccount.google.com/family/delete")).toBeNull();
  await mailbox(mailRow, "https://example.test/accept");
  await expect(readFamilyInvitation(page, email)).rejects.toBeInstanceOf(FamilyReview);
});

import {acceptVerified} from "../family-invitation";
const managerCard=(address:string)=>'<a href="/family/member/g/123">Family manager '+address+'</a>';
it("uses exact manager evidence without leaving an existing family",async()=>{
 roster=()=>managerCard("mother@example.test");
 const check=vi.fn();
 expect(await acceptVerified(page,email,"mother@example.test",check)).toBe(true);
 await expect(acceptVerified(page,email,"other@example.test",check)).rejects.toThrow("保留原组");
 expect(check).not.toHaveBeenCalled();
 expect(submitted).toBe(0);
});
it("rejects mismatched and ambiguous invitation identities before clicking",async()=>{
 for(const sender of ["wrong@example.test","mother@example.test wrong@example.test"]){
   roster=()=>'<main><button>View invitation</button> '+sender+' invited you <button>Join family</button></main>';
   const check=vi.fn();
   await expect(acceptVerified(page,email,"mother@example.test",check)).rejects.toThrow("目标母号");
   expect(check).not.toHaveBeenCalled();
 }
});
it("checks child membership after a verified invitation",async()=>{
 roster=n=>n===1?'<main><button>View invitation</button> mother@example.test invited you <button onclick="this.remove()">Join family</button></main>':managerCard("mother@example.test");
 const check=vi.fn();
 expect(await acceptVerified(page,email,"mother@example.test",check)).toBe(true);
 expect(check).toHaveBeenCalledOnce();
 expect(reads).toBe(2);
});

import {scanPageForMemberGaiaId} from "../invite-proof";
it("never guesses an invitation by substring, display name or the first unknown id",async()=>{
 const db={familyMember:{count:vi.fn().mockResolvedValue(0)}} as any;
 roster=()=>'<li>otherchild@example.test<a href="/family/member/i/99">Other</a></li><li><a href="/family/member/i/1">Child</a></li>';
 await page.goto("https://myaccount.google.com/family/details");
 expect(await scanPageForMemberGaiaId(page,email,db,"g")).toBeUndefined();
 roster=()=>'<li>child@example.test<a href="/family/member/i/31">Member</a></li>';
 await page.reload();
 expect(await scanPageForMemberGaiaId(page,email,db,"g")).toBe("31");
});
it("reads manager labels next to a detail link",async()=>{
 roster=()=>'<li>Family manager mother@example.test<a href="/family/member/g/123">Details</a></li>';
 expect(await acceptVerified(page,email,"mother@example.test",vi.fn())).toBe(true);
});

import { memberDetailAddress, pendingManager } from "../family-page-data";
const embedded=(data:unknown)=>`<script>AF_initDataCallback({key: 'ds:0', hash: '1', data:${JSON.stringify(data)}, sideChannel: {}});</script>`;
it("resolves a hidden invitation address only for the exact invite ID and matching recipient",async()=>{
  const row=[["Child",null,null,null,null,email],3,1,null,null,null,null,"",null,["-123",null,email]];
  const data=[[null,[[["Manager","456",null,null,null,"owner@example.test"],1],row]]];
  await page.route("**/family/member/i/*",r=>r.fulfill({contentType:"text/html",body:embedded(data)}));
  await page.goto("https://myaccount.google.com/family/member/i/-123");
  expect(await memberDetailAddress(page)).toBe(email);
  await page.goto("https://myaccount.google.com/family/member/i/-12");
  expect(await memberDetailAddress(page)).toBeUndefined();
  row[9]=["-123",null,"other@example.test"];
  await page.goto("https://myaccount.google.com/family/member/i/-123");
  expect(await memberDetailAddress(page)).toBeUndefined();
});
it("matches only a single pending manager in the invitation document",async()=>{
  const rows=[["0001","456",["Manager",null,null,"owner@example.test"]]];
  await page.route("**/family/pendinginvitations",r=>r.fulfill({contentType:"text/html",body:embedded([null,rows.map(r=>[r,2,0])])}));
  await page.goto("https://myaccount.google.com/family/pendinginvitations");
  expect(await pendingManager(page)).toBe("owner@example.test");
  rows.push(rows[0]);
  await page.reload();
  expect(await pendingManager(page)).toBeUndefined();
});

it.each(["owner@example.test","wrong@example.test"])("checks the manager again on the final Join page (%s)",async sender=>{
  const ownerEmail="owner@example.test";
  roster=n=>n===1?'<main><a href="/family/pendinginvitations">View invitation</a></main>':managerCard(ownerEmail);
  const data=[null,[[["0001","456",["Manager",null,null,ownerEmail]],2,0]]];
  await page.route("**/family/pendinginvitations",r=>r.fulfill({contentType:"text/html",body:identity+
    embedded(data)+'<main>Family manager <a href="https://families.google.com/join/promo">Join</a></main>'}));
  await page.route("https://families.google.com/join/promo",r=>r.fulfill({contentType:"text/html",body:identity+
    `<main>You’re invited to join a Family Group. ${email} (${sender}) <button onclick="this.remove()">Join Family Group</button></main>`}));
  const check=vi.fn();
  const accepted=acceptVerified(page,email,ownerEmail,check);
  if(sender===ownerEmail) {
    expect(await accepted).toBe(true);
    expect(check).toHaveBeenCalledOnce();
  } else {
    await expect(accepted).rejects.toThrow("目标母号");
    expect(check).not.toHaveBeenCalled();
  }
});

it.each([
  ["You can only switch family groups once in a 12-month period.", "12 个月内只能更换一次家庭组"],
  ["Can't join family group. You must be in the same country as your family manager.", "国家/地区不一致"],
])("captures and logs Google join rejection text after clicking Join (%s)", async (errorText, expectedMsg) => {
  roster = () =>
    `<main><button>View invitation</button> mother@example.test invited you <button data-err="${errorText.replace(/"/g, "&quot;")}" onclick="const m=this.dataset.err;this.remove();const d=document.createElement('div');d.setAttribute('role','alert');d.textContent=m;document.body.appendChild(d)">Join family</button></main>`;
  const logs: Array<[string, string]> = [];
  await expect(
    acceptVerified(page, email, "mother@example.test", vi.fn(), undefined, (level, msg) => {
      logs.push([level, msg]);
    }),
  ).rejects.toThrow(expectedMsg);
  expect(logs.some(([level, msg]) => level === "WARN" && msg.includes(errorText))).toBe(true);
});

it("logs post-click page context when Join does not confirm membership", async () => {
  roster = (n) =>
    n === 1
      ? '<main><button>View invitation</button> mother@example.test invited you <button onclick="this.remove();document.querySelector(\'main\').textContent=\'Something went wrong while processing your request\'">Join family</button></main>'
      : outside;
  const logs: Array<[string, string]> = [];
  expect(
    await acceptVerified(page, email, "mother@example.test", vi.fn(), undefined, (level, msg) => {
      logs.push([level, msg]);
    }),
  ).toBe(false);
  expect(
    logs.some(
      ([level, msg]) =>
        level === "WARN" &&
        msg.includes("Something went wrong while processing your request") &&
        msg.includes("Membership not confirmed after Join"),
    ),
  ).toBe(true);
});
