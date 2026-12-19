import type { Page } from "playwright";
import type { PrismaClient } from "@prisma/client";
import { leaseWhere } from "./lease";
import { recalcGroupCountsFromDB } from "./processors/sync.processor";
export async function scanPageForMemberGaiaId(
  page: Page,
  email: string,
  db: PrismaClient,
  familyGroupId: string,
) {
  const id = await page.evaluate((lowerTarget: string) => {
    const matches = new Set<string>();
    for (const a of Array.from(
      document.querySelectorAll<HTMLAnchorElement>('a[href*="family/member/"]'),
    )) {
      if (!a.getClientRects().length) continue;
      const wrap=a.closest("li,[data-member],.member-card")??a.parentElement;
      const card=wrap instanceof HTMLElement && !wrap.matches("body,main,[role=main]") && wrap.querySelectorAll('a[href*="family/member/"]').length===1?wrap:a;
      const walker=document.createTreeWalker(card,NodeFilter.SHOW_TEXT);
      const parts:string[]=[];
      while(walker.nextNode()){
        const node=walker.currentNode;
        if(node.parentElement?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))parts.push(node.textContent??"");
      }
      const text=parts.join(" ").toLowerCase();
      const addresses = new Set(text.match(/[\w.+-]+@[\w.-]+/g));
      if (
        addresses.size !== 1 ||
        !addresses.has(lowerTarget) ||
        /family manager|家庭群组管理员|家庭群組管理員/.test(text)
      )
        continue;
      if (card.querySelectorAll('a[href*="family/member/"]').length > 1)
        continue;
      const url = new URL(a.href);
      const match = url.pathname.match(
        /\/family\/member\/(?:[gi]\/)?(-?\d+)\/?$/,
      );
      if (match && url.origin === "https://myaccount.google.com")
        matches.add(match[1]);
    }
    return matches.size === 1 ? [...matches][0] : null;
  }, email.toLowerCase());
  if (!id || !/^-?\d+$/.test(id)) return;
  if (
    await db.familyMember.count({
      where: {
        familyGroupId,
        googleMemberId: id,
        email: { not: email },
        status: { not: "REMOVED" },
      },
    })
  )
    return;
  return id;
}

export async function recordInvitation(
  db: PrismaClient,
  taskId: string,
  familyGroupId: string,
  email: string,
  googleMemberId: string,
  expiresAt: Date,
  orderId?: string | null,
  token?: string,
) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "FamilyGroup" WHERE id=${familyGroupId} FOR UPDATE`;
    if(await tx.familyMember.count({where:{familyGroupId,email,status:"ACTIVE"}}))throw Error("成员已加入，不能写回待接受状态");
    const update = {
      status: "PENDING" as const,
      googleMemberId,
      expiresAt,
      removedAt: null,
    };
    await tx.familyMember.upsert({
      where: { familyGroupId_email: { familyGroupId, email } },
      update,
      create: {
        ...update,
        familyGroupId,
        email,
        role: "member",
        displayName: email.split("@")[0],
      },
    });
    if (
      !(await tx.familyInvite.count({
        where: { familyGroupId, email, status: "SENT" },
      }))
    )
      await tx.familyInvite.create({
        data: { familyGroupId, email, status: "SENT" },
      });
    await recalcGroupCountsFromDB(tx, familyGroupId);
    if (orderId) {
      const order = await tx.order.update({
        where: { id: orderId, familyGroupId, userEmail: email },
        data: { status: "INVITE_SENT", resultMessage: "已确认邀请 " + email },
      });
      if (order.redeemCodeId)
        await tx.redeemCode.updateMany({
          where: { id: order.redeemCodeId, status: { not: "USED" } },
          data: { status: "USED", usedAt: new Date() },
        });
    }
    await tx.task.update({
      where: { id: taskId, status: "RUNNING", ...leaseWhere(taskId, token) },
      data: {
        status: "INVITE_SENT",
        finishedAt: new Date(),
        operationKey: null,
        retryAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });
  });
}
