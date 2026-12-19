import type { Prisma } from "@prisma/client";
export async function activateMember(
  tx: Prisma.TransactionClient,
  familyGroupId: string,
  email: string,
) {
  if (
    await tx.familyMember.count({
      where: { email, status: "ACTIVE", familyGroupId: { not: familyGroupId } },
    })
  )
    throw Error("子号仍在其他家庭组");
  const changed = await tx.familyMember.updateMany({
    where: { familyGroupId, email, status: "PENDING" },
    data: { status: "ACTIVE", joinedAt: new Date(), removedAt: null },
  });
  if (changed.count) {
    const counts = await tx.familyGroup.updateMany({
      where: { id: familyGroupId, pendingInviteCount: { gt: 0 } },
      data: {
        pendingInviteCount: { decrement: 1 },
        memberCount: { increment: 1 },
      },
    });
    if (!counts.count) throw Error("待接受邀请计数不一致，请同步名单");
  } else if (
    !(await tx.familyMember.count({
      where: { familyGroupId, email, status: "ACTIVE" },
    }))
  )
    throw Error("未找到对应家庭成员");
  await tx.familyInvite.updateMany({
    where: { familyGroupId, email, status: "SENT" },
    data: { status: "ACCEPTED" },
  });
  await tx.order.updateMany({
    where: {
      familyGroupId,
      userEmail: email,
      orderType: "JOIN",
      status: { in: ["INVITE_SENT", "WAIT_USER_ACCEPT"] },
    },
    data: { status: "COMPLETED" },
  });
}
