import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CostRecord, CostStore, RecordFilter } from "../types.js";
import { filterRecords } from "./memory.js";

export interface FileStoreOptions {
  /** Keep at most this many records (oldest dropped first). Default 10,000. */
  maxRecords?: number;
  /** Clock, for tests. */
  now?: () => number;
}

/** On-disk format of the file store (read by the `llm-cost-guard report` CLI). */
export interface FileStoreData {
  version: 1;
  counters: Record<string, { value: number; expiresAt: number }>;
  records: CostRecord[];
}

/** Reads a file-store JSON file. Returns an empty store if the file does not exist. */
export function readFileStore(path: string): FileStoreData {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return { version: 1, counters: {}, records: [] };
    throw err;
  }
  const data = JSON.parse(raw) as Partial<FileStoreData>;
  if (data.version !== 1 || typeof data.counters !== "object" || !Array.isArray(data.records)) {
    throw new Error(`${path} is not an llm-cost-guard file store (version 1)`);
  }
  return data as FileStoreData;
}

/**
 * JSON-file store for a single process (scripts, CLIs, small servers).
 * State is kept in memory and written through atomically (temp file + rename) after every change.
 * Not safe for several processes writing the same file: use Redis for that.
 */
export class FileStore implements CostStore {
  private data: FileStoreData | undefined;
  private readonly maxRecords: number;
  private readonly now: () => number;

  constructor(
    readonly path: string,
    options: FileStoreOptions = {},
  ) {
    this.maxRecords = options.maxRecords ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  private load(): FileStoreData {
    this.data ??= readFileStore(this.path);
    return this.data;
  }

  private save(): void {
    const data = this.load();
    const now = this.now();
    for (const [k, c] of Object.entries(data.counters))
      if (c.expiresAt <= now) delete data.counters[k];
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  // Methods are synchronous inside, so concurrent calls in one process cannot interleave.
  async increment(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const data = this.load();
    const now = this.now();
    const c = data.counters[key];
    const value = (c && c.expiresAt > now ? c.value : 0) + amount;
    data.counters[key] = { value, expiresAt: now + ttlSeconds * 1000 };
    this.save();
    return value;
  }

  async get(key: string): Promise<number> {
    const c = this.load().counters[key];
    return c && c.expiresAt > this.now() ? c.value : 0;
  }

  async addRecord(record: CostRecord): Promise<void> {
    const data = this.load();
    data.records.push(record);
    if (data.records.length > this.maxRecords)
      data.records.splice(0, data.records.length - this.maxRecords);
    this.save();
  }

  async listRecords(filter?: RecordFilter): Promise<CostRecord[]> {
    return filterRecords(this.load().records, filter);
  }
}
