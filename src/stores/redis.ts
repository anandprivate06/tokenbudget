import type { CostRecord, CostStore, RecordFilter } from "../types.js";
import { filterRecords } from "./memory.js";

/**
 * The Redis commands this store needs. Matches ioredis (`incrbyfloat`, `rpush`, ...) and
 * node-redis v4+ (`incrByFloat`, `rPush`, ...); either naming style works.
 */
export interface RedisLike {
  incrbyfloat?(key: string, increment: number): Promise<string | number>;
  incrByFloat?(key: string, increment: number): Promise<string | number>;
  get(key: string): Promise<string | null>;
  expire(key: string, seconds: number): Promise<unknown>;
  rpush?(key: string, value: string): Promise<unknown>;
  rPush?(key: string, value: string): Promise<unknown>;
  ltrim?(key: string, start: number, stop: number): Promise<unknown>;
  lTrim?(key: string, start: number, stop: number): Promise<unknown>;
  lrange?(key: string, start: number, stop: number): Promise<string[]>;
  lRange?(key: string, start: number, stop: number): Promise<string[]>;
}

export interface RedisStoreOptions {
  /** A connected client (ioredis or node-redis). This package does not import any Redis library. */
  client: RedisLike;
  /** Key prefix. Default `llm-cost-guard:`. */
  prefix?: string;
  /** Keep at most this many records in the records list. Default 10,000. Set 0 to not store records. */
  maxRecords?: number;
}

type Fn = (...args: never[]) => Promise<unknown>;

function method<T extends Fn>(client: RedisLike, lower: string, camel: string): T {
  const c = client as unknown as Record<string, unknown>;
  const fn = (c[lower] ?? c[camel]) as T | undefined;
  if (typeof fn !== "function") throw new TypeError(`Redis client has no ${lower}/${camel} method`);
  return fn.bind(client) as T;
}

/**
 * Redis-backed store for multi-process deployments. Counters use INCRBYFLOAT (atomic), records
 * are kept in a capped list. Records are JSON; they contain user/feature ids you pass in.
 */
export class RedisStore implements CostStore {
  private readonly prefix: string;
  private readonly maxRecords: number;
  private readonly incr: (key: string, n: number) => Promise<string | number>;
  private readonly push: (key: string, v: string) => Promise<unknown>;
  private readonly trim: (key: string, a: number, b: number) => Promise<unknown>;
  private readonly range: (key: string, a: number, b: number) => Promise<string[]>;

  constructor(private readonly options: RedisStoreOptions) {
    this.prefix = options.prefix ?? "llm-cost-guard:";
    this.maxRecords = options.maxRecords ?? 10_000;
    const c = options.client;
    this.incr = method(c, "incrbyfloat", "incrByFloat");
    this.push = method(c, "rpush", "rPush");
    this.trim = method(c, "ltrim", "lTrim");
    this.range = method(c, "lrange", "lRange");
  }

  private get recordsKey(): string {
    return `${this.prefix}records`;
  }

  async increment(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const k = this.prefix + key;
    const value = Number(await this.incr(k, amount));
    await this.options.client.expire(k, Math.ceil(ttlSeconds));
    return value;
  }

  async get(key: string): Promise<number> {
    const v = await this.options.client.get(this.prefix + key);
    return v === null ? 0 : Number(v);
  }

  async addRecord(record: CostRecord): Promise<void> {
    if (this.maxRecords <= 0) return;
    await this.push(this.recordsKey, JSON.stringify(record));
    await this.trim(this.recordsKey, -this.maxRecords, -1);
  }

  async listRecords(filter?: RecordFilter): Promise<CostRecord[]> {
    const raw = await this.range(this.recordsKey, 0, -1);
    const records: CostRecord[] = [];
    for (const r of raw) {
      try {
        records.push(JSON.parse(r) as CostRecord);
      } catch {
        // skip corrupt entries
      }
    }
    return filterRecords(records, filter);
  }
}
