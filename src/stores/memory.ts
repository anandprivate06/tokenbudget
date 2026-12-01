import type { CostRecord, CostStore, RecordFilter } from "../types.js";

export interface MemoryStoreOptions {
  /** Keep at most this many records (oldest dropped first). Default 10,000. */
  maxRecords?: number;
  /** Clock, for tests. */
  now?: () => number;
}

interface Counter {
  value: number;
  expiresAt: number;
}

export function filterRecords(records: CostRecord[], filter: RecordFilter = {}): CostRecord[] {
  const since = filter.since?.getTime();
  const until = filter.until?.getTime();
  if (since === undefined && until === undefined) return [...records];
  return records.filter((r) => {
    const t = Date.parse(r.timestamp);
    return (since === undefined || t >= since) && (until === undefined || t < until);
  });
}

/** In-process store. Default for `CostGuard`. State is lost when the process exits. */
export class MemoryStore implements CostStore {
  protected counters = new Map<string, Counter>();
  protected records: CostRecord[] = [];
  protected readonly maxRecords: number;
  protected readonly now: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    this.maxRecords = options.maxRecords ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  async increment(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const now = this.now();
    const c = this.counters.get(key);
    const base = c && c.expiresAt > now ? c.value : 0;
    const value = base + amount;
    this.counters.set(key, { value, expiresAt: now + ttlSeconds * 1000 });
    if (this.counters.size > 10_000) this.prune(now);
    return value;
  }

  async get(key: string): Promise<number> {
    const c = this.counters.get(key);
    return c && c.expiresAt > this.now() ? c.value : 0;
  }

  async addRecord(record: CostRecord): Promise<void> {
    this.records.push(record);
    if (this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }
  }

  async listRecords(filter?: RecordFilter): Promise<CostRecord[]> {
    return filterRecords(this.records, filter);
  }

  protected prune(now = this.now()): void {
    for (const [k, c] of this.counters) if (c.expiresAt <= now) this.counters.delete(k);
  }
}
