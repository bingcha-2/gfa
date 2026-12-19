import { expect, it, vi, afterEach } from "vitest";
import { reserveConsentSlot } from "./consent-slot";
afterEach(() => {vi.unstubAllEnvs()});
it("shares Worker locks and journal and releases only its own window", async () => {
  vi.stubEnv("GFA_BROWSER_CONCURRENCY","2");
  const redis = {set:vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("OK"), hset:vi.fn(), hdel:vi.fn(), eval:vi.fn(),disconnect:vi.fn()};
  const lease = await reserveConsentSlot(redis as any);
  await lease.save("temp-id");
  const entry = JSON.parse(redis.hset.mock.calls[1][2]);
  expect(entry).toMatchObject({slot:"slot-2",id:"temp-id",manual:false,name:lease.name});
  expect(redis.set.mock.calls[1][0]).toBe("gfa:pool:profile:slot-2");
  await lease.release(true);
  expect(redis.eval.mock.calls[0].slice(2)).toEqual(["gfa:pool:profile:slot-2",entry.owner]);
  expect(redis.hdel).toHaveBeenCalledOnce();
});
it("refuses to open when all slots are taken", async () => {
  const redis = {set:vi.fn().mockResolvedValue(null), disconnect:vi.fn()};
  await expect(reserveConsentSlot(redis as any)).rejects.toThrow("窗口已满");
  expect(redis.disconnect).toHaveBeenCalledOnce();
});
