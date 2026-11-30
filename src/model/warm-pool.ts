/**
 * Bounded LRU + idle-TTL pool for keeping recently visited tabs warm in memory.
 *
 * Key properties:
 * - Dual budget: caps both tab count (`maxTabs`) and total pane count (`maxPanes`)
 *   so multi-pane split tabs cannot balloon xterm memory usage.
 * - Active protection: the currently active tab is never evicted, even if its
 *   own pane count exceeds `maxPanes`.
 * - Idle TTL: inactive tabs untouched for >= `idleMs` are evicted automatically.
 * - Stable order: touching an already-warm tab updates recency in place without
 *   changing Map insertion order, avoiding DOM reparenting on tab switches.
 */
export interface WarmPoolOptions {
  maxTabs?: number;
  maxPanes?: number;
  idleMs?: number;
}

interface EntryMeta {
  seq: number;
  touchedAt: number;
}

export class WarmTabPool {
  readonly maxTabs: number;
  readonly maxPanes: number;
  readonly idleMs: number;
  private entries = new Map<string, EntryMeta>();
  private seq = 0;

  constructor(options: WarmPoolOptions = {}) {
    this.maxTabs = Math.max(1, options.maxTabs ?? 8);
    this.maxPanes = Math.max(1, options.maxPanes ?? 12);
    this.idleMs = Math.max(1000, options.idleMs ?? 5 * 60 * 1000);
  }

  get size() {
    return this.entries.size;
  }

  clear() {
    this.entries.clear();
  }

  /**
   * Synchronize the pool with live tabs and their pane counts.
   * Returns kept tab keys in stable DOM insertion order.
   */
  sync(
    livePaneCounts: ReadonlyMap<string, number>,
    activeKey: string | null,
    now = Date.now(),
  ): string[] {
    if (activeKey && livePaneCounts.has(activeKey)) {
      const existing = this.entries.get(activeKey);
      if (existing) {
        existing.seq = ++this.seq;
        existing.touchedAt = now;
      } else {
        this.entries.set(activeKey, { seq: ++this.seq, touchedAt: now });
      }
    }

    // Prune deleted tabs and expired idle tabs.
    for (const [key, meta] of this.entries) {
      if (!livePaneCounts.has(key) || (key !== activeKey && now - meta.touchedAt >= this.idleMs)) {
        this.entries.delete(key);
      }
    }

    let totalPanes = 0;
    for (const key of this.entries.keys()) {
      totalPanes += Math.max(1, livePaneCounts.get(key) ?? 1);
    }

    // Evict least-recently-used inactive tabs until within both tab and pane budgets.
    while (
      this.entries.size > this.maxTabs ||
      (totalPanes > this.maxPanes && this.entries.size > 1)
    ) {
      let oldestKey: string | undefined;
      let oldestSeq = Infinity;
      for (const [key, meta] of this.entries) {
        if (key !== activeKey && meta.seq < oldestSeq) {
          oldestSeq = meta.seq;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
      totalPanes -= Math.max(1, livePaneCounts.get(oldestKey) ?? 1);
    }

    return [...this.entries.keys()];
  }

  /**
   * Milliseconds until the next inactive entry expires, or null if no inactive
   * entries are currently retained.
   */
  nextExpiryMs(activeKey: string | null, now = Date.now()): number | null {
    let soonest = Infinity;
    for (const [key, meta] of this.entries) {
      if (key === activeKey) continue;
      const remaining = meta.touchedAt + this.idleMs - now;
      if (remaining < soonest) soonest = remaining;
    }
    return soonest === Infinity ? null : Math.max(0, soonest);
  }
}
