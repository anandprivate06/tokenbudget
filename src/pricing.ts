import { readFileSync } from "node:fs";
import { PricingError } from "./errors.js";
import type { Usage } from "./types.js";

/** Prices per 1,000,000 tokens. */
export interface TokenPrices {
  input: number;
  output: number;
  /** Cached input reads. Defaults to `input`. */
  cache_read?: number;
  /** Prompt-cache writes (Anthropic 5-minute cache). Defaults to `input`. */
  cache_write?: number;
  /** Anthropic 1-hour cache writes. Defaults to `cache_write`. */
  cache_write_1h?: number;
}

export interface ModelPrice extends TokenPrices {
  /** Alternate prices when total prompt tokens exceed `above_input_tokens`. */
  long_context?: Partial<TokenPrices> & { above_input_tokens: number };
}

export interface PricingTable {
  currency: string;
  source?: string;
  as_of?: string;
  note?: string;
  models: Record<string, ModelPrice>;
}

export interface ResolvedPrice extends ModelPrice {
  model: string;
  currency: string;
  source?: string;
  as_of?: string;
}

export interface CostBreakdown {
  cost: number;
  currency: string;
  priced: boolean;
}

const BUNDLED_FILES = ["openai.json", "anthropic.json", "google.json"] as const;

function checkPrice(model: string, p: unknown): ModelPrice {
  const fail = (msg: string): never => {
    throw new PricingError(`Invalid price for "${model}": ${msg}`);
  };
  if (typeof p !== "object" || p === null) fail("expected an object");
  const o = p as Record<string, unknown>;
  const num = (k: string, required: boolean, src = o) => {
    const v = src[k];
    if (v === undefined && !required) return;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0)
      fail(`${k} must be a non-negative number`);
  };
  num("input", true);
  num("output", true);
  for (const k of ["cache_read", "cache_write", "cache_write_1h"]) num(k, false);
  if (o.long_context !== undefined) {
    if (typeof o.long_context !== "object" || o.long_context === null)
      fail("long_context must be an object");
    const lc = o.long_context as Record<string, unknown>;
    num("above_input_tokens", true, lc);
    for (const k of ["input", "output", "cache_read", "cache_write", "cache_write_1h"])
      num(k, false, lc);
  }
  return o as unknown as ModelPrice;
}

/** Validates a pricing table (e.g. parsed from one of the `pricing/*.json` files). */
export function validatePricingTable(table: unknown): PricingTable {
  if (typeof table !== "object" || table === null)
    throw new PricingError("Pricing table must be an object");
  const t = table as Record<string, unknown>;
  if (typeof t.currency !== "string" || !/^[A-Z]{3}$/.test(t.currency)) {
    throw new PricingError("Pricing table needs a 3-letter ISO `currency`, e.g. USD");
  }
  if (typeof t.models !== "object" || t.models === null)
    throw new PricingError("Pricing table needs `models`");
  for (const [model, price] of Object.entries(t.models)) checkPrice(model, price);
  return t as unknown as PricingTable;
}

/** Reads and validates a pricing JSON file. */
export function loadPricingFile(path: string | URL): PricingTable {
  return validatePricingTable(JSON.parse(readFileSync(path, "utf8")));
}

let bundled: Map<string, ResolvedPrice> | undefined;

/** Prices shipped in this package's `pricing/` folder (loaded lazily, once). */
export function bundledPricing(): ReadonlyMap<string, ResolvedPrice> {
  if (!bundled) {
    bundled = new Map();
    for (const file of BUNDLED_FILES) {
      const table = loadPricingFile(new URL(`../pricing/${file}`, import.meta.url));
      addTable(bundled, table);
    }
  }
  return bundled;
}

function addTable(map: Map<string, ResolvedPrice>, table: PricingTable): void {
  for (const [model, price] of Object.entries(table.models)) {
    map.set(model, {
      ...price,
      model,
      currency: table.currency,
      ...(table.source ? { source: table.source } : {}),
      ...(table.as_of ? { as_of: table.as_of } : {}),
    });
  }
}

/** Dated snapshot suffixes that may be priced like their base model: -2024-07-18, -20250514, -002. */
const SNAPSHOT_SUFFIX = /^-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{3})$/;

/** Resolves model ids against a set of priced models. */
export function lookupPrice(
  model: string,
  ...maps: ReadonlyMap<string, ResolvedPrice>[]
): ResolvedPrice | undefined {
  const id = model.startsWith("models/") ? model.slice("models/".length) : model;
  for (const m of maps) {
    const exact = m.get(id);
    if (exact) return exact;
  }
  // Dated snapshot of a priced model, e.g. gpt-4o-mini-2024-07-18 -> gpt-4o-mini.
  for (const m of maps) {
    let best: ResolvedPrice | undefined;
    for (const [key, price] of m) {
      if (id.startsWith(key) && SNAPSHOT_SUFFIX.test(id.slice(key.length))) {
        if (!best || key.length > best.model.length) best = price;
      }
    }
    if (best) return best;
  }
  return undefined;
}

/** A set of price overrides. Later `set` calls win over earlier ones. */
export class PricingRegistry {
  private readonly overrides = new Map<string, ResolvedPrice>();

  constructor(private readonly parent?: PricingRegistry) {}

  /**
   * Adds or replaces model prices (per 1M tokens).
   * @example registry.set({ "my-model": { input: 1, output: 2 } }, { currency: "USD", source: "contract" })
   */
  set(
    models: Record<string, ModelPrice>,
    meta: { currency?: string; source?: string; as_of?: string } = {},
  ): void {
    const table = validatePricingTable({ currency: meta.currency ?? "USD", models });
    addTable(this.overrides, { ...table, ...meta, currency: table.currency });
  }

  /** Adds every model of a pricing table. */
  load(table: PricingTable): void {
    const t = validatePricingTable(table);
    addTable(this.overrides, t);
  }

  delete(model: string): void {
    this.overrides.delete(model);
  }

  clear(): void {
    this.overrides.clear();
  }

  /** Resolves a model: own overrides, then the parent's, then bundled prices. */
  get(model: string): ResolvedPrice | undefined {
    return lookupPrice(model, ...this.chain(), bundledPricing());
  }

  private chain(): Map<string, ResolvedPrice>[] {
    const maps: Map<string, ResolvedPrice>[] = [this.overrides];
    let p = this.parent;
    while (p) {
      maps.push(p.overrides);
      p = p.parent;
    }
    return maps;
  }
}

/** Process-wide overrides, consulted by every guard after its own overrides. */
export const globalPricing = new PricingRegistry();

/**
 * Adds or replaces model prices for every guard in the process.
 * Prices are per 1,000,000 tokens in `meta.currency` (default USD).
 */
export function setPricing(
  models: Record<string, ModelPrice>,
  meta: { currency?: string; source?: string; as_of?: string } = {},
): void {
  globalPricing.set(models, meta);
}

/** Picks base or long-context prices for a request with `promptTokens` total input tokens. */
function tierFor(price: ModelPrice, promptTokens: number): TokenPrices {
  const lc = price.long_context;
  if (lc && promptTokens > lc.above_input_tokens) {
    const { above_input_tokens: _ignored, ...rest } = lc;
    return { ...price, ...rest };
  }
  return price;
}

/** Cost of a request from its normalized usage. */
export function costFromUsage(
  price: ResolvedPrice | undefined,
  usage: Usage,
  currency: string,
): CostBreakdown {
  if (!price) return { cost: 0, currency, priced: false };
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const cacheWrite1h = usage.cacheWrite1hTokens ?? 0;
  const t = tierFor(price, usage.inputTokens + cacheRead + cacheWrite + cacheWrite1h);
  const cw = t.cache_write ?? t.input;
  const cost =
    (usage.inputTokens * t.input +
      cacheRead * (t.cache_read ?? t.input) +
      cacheWrite * cw +
      cacheWrite1h * (t.cache_write_1h ?? cw) +
      usage.outputTokens * t.output) /
    1_000_000;
  return { cost, currency: price.currency, priced: true };
}

/**
 * Rough token estimate for text: about 4 characters per token for English, with CJK and other
 * non-Latin characters counted as one token each. Used only for pre-call budget checks.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let wide = 0;
  for (const ch of text) if ((ch.codePointAt(0) as number) > 0x2e7f) wide++;
  const narrow = text.length - wide;
  return Math.ceil(narrow / 4) + wide;
}
