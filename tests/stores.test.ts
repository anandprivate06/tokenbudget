import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BudgetExceededError,
  type CostRecord,
  type CostStore,
  FileStore,
  MemoryStore,
  RedisStore,
  readFileStore,
} from "../src/index.js";
import { FakeOpenAI } from "./fixtures/fakes.js";
import { makeGuard } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "llm-cost-guard-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function record(i: number, extra: Partial<CostRecord> = {}): CostRecord {
  return {
    timestamp: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
    provider: "openai",
    model: "m",
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.001,
    currency: "USD",
    priced: true,
    estimated: false,
    stream: false,
    ...extra,
  };
}

/** In-memory fake of the subset of Redis commands used, in ioredis (lowercase) style. */
class FakeIORedis {
  kv = new Map<string, string>();
  lists = new Map<string, string[]>();
  ttl = new Map<string, number>();
  async incrbyfloat(key: string, n: number) {
    const v = Number(this.kv.get(key) ?? 0) + n;
    this.kv.set(key, String(v));
    return String(v);
  }
  async get(key: string) {
    return this.kv.get(key) ?? null;
  }
  async expire(key: string, s: number) {
    this.ttl.set(key, s);
    return 1;
  }
  async rpush(key: string, v: string) {
    const l = this.lists.get(key) ?? [];
    l.push(v);
    this.lists.set(key, l);
    return l.length;
  }
  async ltrim(key: string, start: number, stop: number) {
    const l = this.lists.get(key) ?? [];
    const norm = (i: number) => (i < 0 ? l.length + i : i);
    this.lists.set(key, l.slice(Math.max(0, norm(start)), norm(stop) + 1));
    return "OK";
  }
  async lrange(key: string, start: number, stop: number) {
    const l = this.lists.get(key) ?? [];
    return l.slice(start, stop === -1 ? undefined : stop + 1);
  }
}

/** node-redis v4 style (camelCase) wrapper over the same fake. */
function nodeRedisStyle(r: FakeIORedis) {
  return {
    incrByFloat: (k: string, n: number) => r.incrbyfloat(k, n),
    get: (k: string) => r.get(k),
    expire: (k: string, s: number) => r.expire(k, s),
    rPush: (k: string, v: string) => r.rpush(k, v),
    lTrim: (k: string, a: number, b: number) => r.ltrim(k, a, b),
    lRange: (k: string, a: number, b: number) => r.lrange(k, a, b),
  };
}

function contract(name: string, make: (now: () => number) => CostStore) {
  describe(`${name} (store contract)`, () => {
    it("increments and reads counters", async () => {
      const s = make(Date.now);
      expect(await s.get("k")).toBe(0);
      expect(await s.increment("k", 0.5, 60)).toBeCloseTo(0.5);
      expect(await s.increment("k", 0.25, 60)).toBeCloseTo(0.75);
      expect(await s.get("k")).toBeCloseTo(0.75);
    });

    it("stores, caps and filters records", async () => {
      const s = make(Date.now);
      for (let i = 0; i < 5; i++) await s.addRecord(record(i));
      const all = await s.listRecords();
      expect(all.length).toBeGreaterThanOrEqual(3);
      const since = await s.listRecords({ since: new Date(Date.UTC(2026, 11, 1, 0, 3)) });
      expect(since.map((r) => r.timestamp.slice(14, 16))).toEqual(["03", "04"]);
      const until = await s.listRecords({ until: new Date(Date.UTC(2026, 11, 1, 0, 4)) });
      expect(until.every((r) => r.timestamp < "2026-12-01T00:04")).toBe(true);
    });
  });
}

contract("MemoryStore", (now) => new MemoryStore({ now, maxRecords: 3 }));
contract(
  "FileStore",
  (now) => new FileStore(join(dir, `c-${Math.random()}.json`), { now, maxRecords: 3 }),
);
contract(
  "RedisStore (ioredis style)",
  () => new RedisStore({ client: new FakeIORedis(), maxRecords: 3 }),
);
contract(
  "RedisStore (node-redis style)",
  () => new RedisStore({ client: nodeRedisStyle(new FakeIORedis()), maxRecords: 3 }),
);

describe("MemoryStore", () => {
  it("expires counters after their TTL", async () => {
    let t = 0;
    const s = new MemoryStore({ now: () => t });
    await s.increment("k", 1, 10);
    t = 9_999;
    expect(await s.get("k")).toBe(1);
    t = 10_000;
    expect(await s.get("k")).toBe(0);
    expect(await s.increment("k", 2, 10)).toBe(2);
  });

  it("keeps only the newest records", async () => {
    const s = new MemoryStore({ maxRecords: 2 });
    for (let i = 0; i < 4; i++) await s.addRecord(record(i));
    expect((await s.listRecords()).map((r) => r.timestamp.slice(14, 16))).toEqual(["02", "03"]);
  });
});

describe("FileStore", () => {
  it("persists across instances and is readable by readFileStore", async () => {
    const path = join(dir, "nested", "store.json");
    const a = new FileStore(path);
    await a.increment("budget:x", 0.25, 3600);
    await a.addRecord(record(1, { userId: "u1" }));
    const b = new FileStore(path);
    expect(await b.get("budget:x")).toBeCloseTo(0.25);
    expect((await b.listRecords())[0]?.userId).toBe("u1");
    const data = readFileStore(path);
    expect(data.version).toBe(1);
    expect(data.records).toHaveLength(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("drops expired counters when saving", async () => {
    let t = 0;
    const path = join(dir, "expiry.json");
    const s = new FileStore(path, { now: () => t });
    await s.increment("old", 1, 1);
    t = 5_000;
    await s.increment("new", 1, 10);
    expect(Object.keys(readFileStore(path).counters)).toEqual(["new"]);
  });

  it("returns an empty store for a missing file and rejects foreign files", () => {
    expect(readFileStore(join(dir, "missing.json")).records).toEqual([]);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ hello: 1 }));
    expect(() => readFileStore(bad)).toThrow(/not an llm-cost-guard file store/);
  });

  it("enforces budgets across guard restarts", async () => {
    const path = join(dir, "budget.json");
    const budgets = [
      { scope: "global" as const, window: "day" as const, limit: 0.002, action: "block" as const },
    ];
    const first = makeGuard({ store: new FileStore(path), budgets });
    await first.guard
      .wrapOpenAI(new FakeOpenAI())
      .chat.completions.create({ model: "fake-gpt", messages: [], max_tokens: 100 });
    const second = makeGuard({ store: new FileStore(path), budgets });
    await expect(
      second.guard
        .wrapOpenAI(new FakeOpenAI())
        .chat.completions.create({ model: "fake-gpt", messages: [], max_tokens: 200 }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(JSON.parse(readFileSync(path, "utf8")).records).toHaveLength(1);
  });
});

describe("RedisStore", () => {
  it("prefixes keys, sets TTLs and caps the record list", async () => {
    const r = new FakeIORedis();
    const s = new RedisStore({ client: r, prefix: "app:", maxRecords: 2 });
    await s.increment("budget:a", 1, 7200);
    expect(r.kv.get("app:budget:a")).toBe("1");
    expect(r.ttl.get("app:budget:a")).toBe(7200);
    for (let i = 0; i < 3; i++) await s.addRecord(record(i));
    expect(r.lists.get("app:records")).toHaveLength(2);
  });

  it("skips corrupt records and can disable record storage", async () => {
    const r = new FakeIORedis();
    r.lists.set("llm-cost-guard:records", ["{oops", JSON.stringify(record(1))]);
    expect(await new RedisStore({ client: r }).listRecords()).toHaveLength(1);
    const none = new RedisStore({ client: r, maxRecords: 0 });
    await none.addRecord(record(2));
    expect(r.lists.get("llm-cost-guard:records")).toHaveLength(2);
  });

  it("fails fast on clients missing required commands", () => {
    expect(
      () => new RedisStore({ client: { get: async () => null, expire: async () => 1 } }),
    ).toThrow(/incrbyfloat/);
  });
});
