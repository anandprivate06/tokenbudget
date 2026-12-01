import { afterEach, describe, expect, it } from "vitest";
import {
  bundledPricing,
  CostGuard,
  costFromUsage,
  estimateTokens,
  globalPricing,
  loadPricingFile,
  PricingError,
  PricingRegistry,
  setPricing,
  validatePricingTable,
} from "../src/index.js";

afterEach(() => globalPricing.clear());

describe("bundled pricing data", () => {
  const files = ["openai", "anthropic", "google"];

  it.each(files)("%s.json is valid and sourced", (name) => {
    const table = loadPricingFile(new URL(`../pricing/${name}.json`, import.meta.url));
    const raw = table as unknown as Record<string, unknown>;
    expect(table.currency).toBe("USD");
    expect(String(raw.source)).toMatch(/^https:\/\//);
    expect(String(raw.as_of)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(String(raw.note)).toMatch(/verify/i);
    expect(Object.keys(table.models).length).toBeGreaterThan(0);
  });

  it("loads every bundled model with its source and date", () => {
    const all = bundledPricing();
    expect(all.size).toBeGreaterThan(5);
    for (const p of all.values()) {
      expect(p.source).toBeTruthy();
      expect(p.as_of).toBeTruthy();
    }
  });
});

describe("PricingRegistry lookup", () => {
  const reg = new PricingRegistry();
  reg.set({
    "m-base": { input: 1, output: 1 },
    "m-base-mini": { input: 0.1, output: 0.1 },
  });

  it("matches exact ids and strips the Gemini models/ prefix", () => {
    expect(reg.get("m-base")?.input).toBe(1);
    expect(reg.get("models/m-base")?.input).toBe(1);
  });

  it("matches dated snapshots of a priced model", () => {
    expect(reg.get("m-base-2026-01-01")?.model).toBe("m-base");
    expect(reg.get("m-base-mini-20260101")?.model).toBe("m-base-mini");
    expect(reg.get("m-base-002")?.model).toBe("m-base");
  });

  it("does not price a different variant by prefix", () => {
    expect(reg.get("m-base-large")).toBeUndefined();
    expect(reg.get("unknown")).toBeUndefined();
  });

  it("guard overrides beat global overrides, which beat bundled prices", () => {
    const anyBundled = [...bundledPricing().keys()][0] as string;
    setPricing({ [anyBundled]: { input: 111, output: 111 } }, { source: "contract" });
    const g = new CostGuard();
    expect(g.pricing.get(anyBundled)?.input).toBe(111);
    expect(g.pricing.get(anyBundled)?.source).toBe("contract");
    g.setPricing({ [anyBundled]: { input: 222, output: 222 } });
    expect(g.pricing.get(anyBundled)?.input).toBe(222);
    expect(new CostGuard().pricing.get(anyBundled)?.input).toBe(111);
  });
});

describe("costFromUsage", () => {
  const price = {
    model: "m",
    currency: "USD",
    input: 2,
    output: 10,
    cache_read: 0.2,
    cache_write: 2.5,
    cache_write_1h: 4,
    long_context: { above_input_tokens: 1000, input: 4, output: 20 },
  };

  it("prices every token class", () => {
    const r = costFromUsage(
      price,
      {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 200,
        cacheWriteTokens: 300,
        cacheWrite1hTokens: 100,
      },
      "USD",
    );
    // 100*2 + 200*0.2 + 300*2.5 + 100*4 + 50*10 = 200 + 40 + 750 + 400 + 500
    expect(r.cost).toBeCloseTo(1890 / 1e6, 12);
    expect(r.priced).toBe(true);
  });

  it("switches to long-context prices above the threshold (counting cached tokens)", () => {
    const r = costFromUsage(
      price,
      { inputTokens: 600, outputTokens: 10, cacheReadTokens: 500 },
      "USD",
    );
    // long tier: input 4, output 20, cache_read inherits 0.2
    expect(r.cost).toBeCloseTo((600 * 4 + 500 * 0.2 + 10 * 20) / 1e6, 12);
  });

  it("defaults cache prices to the input price", () => {
    const r = costFromUsage(
      { model: "m", currency: "USD", input: 1, output: 1 },
      {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 1e6,
        cacheWriteTokens: 1e6,
        cacheWrite1hTokens: 1e6,
      },
      "USD",
    );
    expect(r.cost).toBeCloseTo(3, 9);
  });

  it("returns priced=false and 0 for unknown models", () => {
    expect(costFromUsage(undefined, { inputTokens: 5, outputTokens: 5 }, "USD")).toEqual({
      cost: 0,
      currency: "USD",
      priced: false,
    });
  });
});

describe("validation", () => {
  it.each([
    [{ currency: "usd", models: {} }, /currency/],
    [{ currency: "USD" }, /models/],
    [{ currency: "USD", models: { m: { input: -1, output: 1 } } }, /input/],
    [{ currency: "USD", models: { m: { input: 1 } } }, /output/],
    [{ currency: "USD", models: { m: { input: 1, output: 1, cache_read: "x" } } }, /cache_read/],
    [
      { currency: "USD", models: { m: { input: 1, output: 1, long_context: { input: 2 } } } },
      /above_input_tokens/,
    ],
  ])("rejects %j", (table, msg) => {
    expect(() => validatePricingTable(table)).toThrow(PricingError);
    expect(() => validatePricingTable(table)).toThrow(msg);
  });

  it("rejects prices in another currency than the guard's", () => {
    const g = new CostGuard({ currency: "USD" });
    g.setPricing({ eur: { input: 1, output: 1 } }, { currency: "EUR" });
    expect(() => g.cost("eur", { inputTokens: 1, outputTokens: 1 })).toThrow(/EUR/);
  });
});

describe("estimateTokens", () => {
  it("is roughly 4 characters per token for Latin text", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("a".repeat(400))).toBe(100);
  });

  it("counts CJK characters as one token each", () => {
    expect(estimateTokens("你好世界")).toBe(4);
  });
});
