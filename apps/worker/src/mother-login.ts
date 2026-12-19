import type { Page } from "playwright";
import { UnrecoverableError } from "bullmq";
import { sameAccount } from "./empty-family";
import { gmailLogin, type LoginCredentials, type GmailLoginResult } from "./gmail-login";
import type { TaskLogger } from "./task-logger";

export async function loginMother(page: Page, credentials: LoginCredentials, logger: TaskLogger): Promise<GmailLoginResult> {
  await logger.checkCancelled();
  await page.goto("https://myaccount.google.com/family/details?hl=en", { waitUntil: "domcontentloaded", timeout: 30000 });
  const cached = new URL(page.url()).origin === "https://myaccount.google.com";
  if (!cached) {
    if (new URL(page.url()).origin !== "https://accounts.google.com")
      throw new UnrecoverableError("母号专属环境跳转异常，请核实登录状态");
    await logger.log("INFO", "专属环境需要登录，完成后保留登录状态");
    const result = await gmailLogin(page, credentials, logger);
    if (!result.success) return result;
    if (new URL(page.url()).origin !== "https://myaccount.google.com") {
      await page.goto("https://myaccount.google.com/family/details?hl=en", { waitUntil: "domcontentloaded", timeout: 30000 });
    }
  }
  await logger.checkCancelled();
  try {
    if (new URL(page.url()).origin !== "https://myaccount.google.com") throw Error();
    await sameAccount(page, credentials.loginEmail);
  } catch {
    throw new UnrecoverableError("母号专属环境登录身份不符或无法确认，已停止操作");
  }
  await logger.log("INFO", cached ? "已核对母号身份，复用专属环境登录状态" : "已核对母号身份，专属环境登录成功");
  return { success: true };
}
