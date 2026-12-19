import { randomUUID } from "node:crypto";
import { ServiceUnavailableException } from "@nestjs/common";
import { familySessionJournal, familySlotPrefix, familySlots } from "@gfa/shared";
import Redis from "ioredis";

// Consent expires in five minutes. Allow two more minutes for opening and closing.
export async function reserveConsentSlot(redis = new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
  maxRetriesPerRequest: 1, connectTimeout: 3000, lazyConnect: true,
})) {
  const owner = "consent:" + randomUUID();
  const name = "GFA-session-" + randomUUID();
  let key = "";
  let finished = false;
  async function release(deleted: boolean) {
    if (finished) return;
    finished = true;
    try {
      if (deleted) await redis.hdel(familySessionJournal, name);
      if (key) await redis.eval(
        "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0",
        1, key, owner,
      );
    } catch { /* The TTL and Worker recovery journal handle interrupted cleanup. */ }
    finally { redis.disconnect(); }
  }
  try {
    for (const slot of familySlots(process.env)) {
      const candidate = familySlotPrefix + slot;
      if (!await redis.set(candidate, owner, "PX", 420000, "NX")) continue;
      key = candidate;
      const session = { slot, owner, name, created: Date.now(), manual: false };
      const save = (id?: string) => redis.hset(familySessionJournal, name, JSON.stringify({ ...session, id }));
      await save();
      return { name, save, release };
    }
    throw new ServiceUnavailableException("浏览器窗口已满，请等待其他任务结束");
  } catch (error) {
    await release(false);
    throw error;
  }
}
