import { familySessionJournal, familySlotPrefix } from "@gfa/shared";
import type { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { execution } from "./lease";

export type Profile = { profile_id: string; name: string };
export type Session = {
  name: string;
  slot: string;
  owner: string;
  id?: string;
  taskId?: string;
  created: number;
  manual: boolean;
};
const journal = familySessionJournal;
const lockKey = (slot: string) => familySlotPrefix + slot;
export class ProfileCapacityError extends Error {
  constructor() {
    super("AdsPower 临时环境名额已满，等待其他任务释放");
  }
}

// Write the unique name before calling AdsPower. Even if the worker dies between
// create and the response, the next worker can identify that exact session.
export class ProfileJournal {
  constructor(
    private redis: Redis,
    private templates: string[] = [],
  ) {}
  async begin(slot: string, owner: string) {
    if (!owner || (await this.redis.get(lockKey(slot))) !== owner)
      throw Error("浏览器窗口租约已失效");
    const session: Session = {
      slot,
      owner,
      name: "GFA-session-" + randomUUID(),
      created: Date.now(),
      taskId: execution.getStore()?.id,
      manual: false,
    };
    await this.save(session);
    return session;
  }
  async save(s: Session) {
    await this.redis.hset(journal, s.name, JSON.stringify(s));
  }
  async forget(s: Session) {
    await this.redis.hdel(journal, s.name);
  }
  async sweep(
    list: () => Promise<Profile[]>,
    remove: (id: string, s: Session) => Promise<void>,
  ) {
    const token = randomUUID(),
      guard = journal + ":sweep";
    if (!(await this.redis.set(guard, token, "PX", 180000, "NX"))) return;
    try {
      const errors: unknown[] = [];
      const rows = await this.redis.hgetall(journal);
      let profiles: Profile[] | undefined;
      for (const [name, raw] of Object.entries(rows)) {
        if (!/^GFA-session-[a-f0-9-]{36}$/.test(name)) continue;
        let s: Session;
        try {
          s = JSON.parse(raw) as Session;
        } catch (error) {
          errors.push(error);
          continue;
        }
        if (!s) continue;
        if (
          s.name !== name ||
          !s.owner ||
          !s.slot ||
          !(Date.now() - s.created > 90000)
        )
          continue;
        if ((await this.redis.get(lockKey(s.slot))) === s.owner) continue;
        profiles ??= await list();
        const matches = profiles.filter((p) => p.name === name);
        if (
          (await this.redis.hget(journal, name)) !== raw ||
          (await this.redis.get(guard)) !== token
        )
          continue;
        if (!matches.length) {
          if (
            Date.now() - s.created > 3600000 &&
            !profiles.some((p) => p.profile_id === s.id)
          )
            await this.forget(s);
          continue;
        }
        const id = matches[0].profile_id;
        if (
          matches.length !== 1 ||
          !id ||
          (s.id && s.id !== id) ||
          id === s.slot ||
          this.templates.includes(id)
        )
          continue;
        // Both worker and manual temporary profiles hold lockKey(s.slot) === s.owner while alive;
        // once that lease is released or expired (e.g. after server restart), recover orphaned profiles.
        if ((await this.redis.get(lockKey(s.slot))) === s.owner) continue;
        try {
          await remove(id, s);
          await this.forget(s);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "部分临时环境未回收");
    } finally {
      await this.redis.eval(
        "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0",
        1,
        guard,
        token,
      );
    }
  }
}
