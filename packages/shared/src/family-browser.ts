// Shared by interactive consent and queued jobs. IDs are Redis resources only.
export const familySessionJournal = "gfa:ads:sessions:v1";
export const familySlotPrefix = "gfa:pool:profile:";
export function familySlots(env: Record<string, string | undefined>) {
  const size = Number(env.GFA_BROWSER_CONCURRENCY || 5);
  if (!Number.isSafeInteger(size) || size < 1 || size > 100) {
    throw Error("GFA_BROWSER_CONCURRENCY must be an integer from 1 to 100");
  }
  return Array.from({length: size}, (_, i) => "slot-" + (i + 1));
}

export function familyDesktop() {
  return { random_ua: { ua_browser: ["chrome"], ua_system_version: ["Mac OS X"] } };
}
