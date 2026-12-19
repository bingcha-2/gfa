import type { Page } from "playwright";

// Only parse JSON from the current Google Family document. Never execute page scripts.
export async function familyData(page: Page) {
  const url = new URL(page.url());
  if (url.origin !== "https://myaccount.google.com" || !url.pathname.startsWith("/family/")) return [];
  return page.evaluate(() => {
    const results: unknown[] = [];
    for (const script of Array.from(document.scripts)) {
      const match = script.textContent?.trim().match(/^AF_initDataCallback\(\{key:\s*['"]ds:\d+['"],[^]*?\bdata:\s*(\[[^]*\])\s*,\s*sideChannel:/);
      if (!match) continue;
      try { results.push(JSON.parse(match[1])); } catch { /* Unsupported payload. */ }
    }
    return results;
  });
}

const address = (s: unknown) => typeof s === "string" && /^[\w.+-]+@[\w.-]+\.[a-z]+$/i.test(s) ? s.toLowerCase() : undefined;

export async function memberDetailAddress(page: Page) {
  const path = new URL(page.url()).pathname.match(/^\/family\/member\/([ig])\/(-?\d+)\/?$/);
  if (!path) return;
  const matches: string[] = [];
  for (const data of await familyData(page)) {
    const rows = Array.isArray(data) && data[0]?.[1];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const pending = path[1] === "i";
      const id = pending ? row?.[9]?.[0] : row?.[0]?.[1];
      if (id !== path[2]) continue;
      const email = address(row?.[0]?.[5]);
      if (!email || (pending && address(row?.[9]?.[2]) !== email)) return;
      matches.push(email);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export async function pendingManager(page: Page) {
  if (new URL(page.url()).pathname !== "/family/pendinginvitations") return;
  const managers: string[] = [];
  for (const data of await familyData(page)) {
    const rows = Array.isArray(data) && data[1];
    if (!Array.isArray(rows)) continue;
    if (rows.length !== 1) return;
    const email = address(rows[0]?.[0]?.[2]?.[3]);
    if (!email || !/^\d+$/.test(rows[0]?.[0]?.[1])) return;
    managers.push(email);
  }
  return managers.length === 1 ? managers[0] : undefined;
}
