/**
 * Shared concurrency-limited & per-key deduplicated execution queue for Google/Antigravity
 * health probes (`probeHealth`).
 *
 * Eliminates HTTP 400 "正在检测其他请求，请稍后再试" errors when background auto-checks
 * and manual batch audits run at the same time:
 * - Same key (`mother:<id>` or `child:<id>`) shares the in-flight Promise (no duplicate probe).
 * - Different accounts run up to `maxConcurrent` in parallel (each over its own sticky proxy IP),
 *   and additional requests wait cleanly in FIFO order.
 */
export class ProbeExecutionQueue {
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(private readonly maxConcurrent = 3) {}

  get busyCount(): number {
    return this.activeCount;
  }

  hasInflight(key?: string): boolean {
    if (key) return this.inflight.has(key);
    return this.activeCount > 0;
  }

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }

    const promise = (async () => {
      if (this.activeCount >= this.maxConcurrent) {
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
      this.activeCount++;
      try {
        return await task();
      } finally {
        this.activeCount--;
        this.inflight.delete(key);
        const next = this.waiters.shift();
        if (next) next();
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }
}

export const familyProbeQueue = new ProbeExecutionQueue(3);
