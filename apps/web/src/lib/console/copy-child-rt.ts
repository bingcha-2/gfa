import { apiRequest } from "./client-api";
import type { SessionUser } from "./types";

export function canCopyChildRt(user: Pick<SessionUser, "role" | "permissions">) {
  return user.role === "SUPER_ADMIN" ||
    (["ADMIN", "OPERATIONS"].includes(user.role) &&
      (!user.permissions?.length || user.permissions.includes("agent_service")));
}

export async function copyChildRt(id: string, email: string) {
  const data = await apiRequest<{ email: string; motherEmail: string | null; refreshToken: string }>(
    `agent-accounts/${encodeURIComponent(id)}/token`
  );
  if (data.email?.trim().toLowerCase() !== email.trim().toLowerCase()) {
    throw new Error("子号信息已变化，请刷新名单后重试");
  }
  if (!data.refreshToken?.trim()) throw new Error("该子号还没有保存 RT");
  const text = JSON.stringify({
    email: data.email,
    mother_email: data.motherEmail ?? null,
    refresh_token: data.refreshToken,
  });
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    throw new Error("复制失败，请检查浏览器剪贴板权限");
  }
}
