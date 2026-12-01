import { describe, expect, it, vi } from "vitest";
import {
  BudgetExceededError,
  type BudgetWarningEvent,
  type CostStore,
  MemoryStore,
} from "../src/index.js";
import { FakeAnthropic, FakeOpenAI } from "./fixtures/fakes.js";
import { makeGuard, recordAt, userMessage } from "./helpers.js";

// Each fake-gpt chat call costs 0.0017. With "hi" (1 token) and max_tokens 100,
// the pre-call estimate is (1 * 1 + 100 * 2) / 1M = 0.000201.
const call = (client: FakeOpenAI, extra: Record<string, unknown> = {}) =>
  client.chat.completions.create({
    model: "fake-gpt",
    messages: userMessage(),
    max_tokens: 100,
    ...extra,
  });

describe("block", () => {
  it("blocks a user over a daily budget before the call, per user", async () => {
    const onBlocked = vi.fn();
    const { guard } = makeGuard({
      budgets: [{ scope: "user", window: "day", limit: 0.003, action: "block" }],
      onBlocked,
    });
    const raw = new FakeOpenAI();
    const alice = guard.wrapOpenAI(raw, { userId: "alice" });
    await call(alice as FakeOpenAI);
    await call(alice as FakeOpenAI);
    const err = await call(alice as FakeOpenAI).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetExceededError);
    expect(err).toMatchObject({
      code: "BUDGET_EXCEEDED",
      budgetId: "user:*:day",
      scope: "user",
      window: "day",
      limit: 0.003,
      userId: "alice",
      model: "fake-gpt",
      currency: "USD",
    });
    expect((err as BudgetExceededError).spent).toBeCloseTo(0.0034, 12);
    expect((err as BudgetExceededError).estimatedCost).toBeCloseTo(0.000201, 12);
    expect(raw.calls).toHaveLength(2); // the third request was never sent
    expect(onBlocked).toHaveBeenCalledTimes(1);

    // Bob has his own allowance.
    await call(guard.wrapOpenAI(raw, { userId: "bob" }) as FakeOpenAI);
    expect(raw.calls).toHaveLength(3);
  });

  it("resets on the next UTC window", async () => {
    const { guard, clock } = makeGuard({
      budgets: [{ scope: "global", window: "hour", limit: 0.0015, action: "block" }],
    });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    await call(client);
    await expect(call(client)).rejects.toBeInstanceOf(BudgetExceededError);
    clock.set("2026-12-01T10:59:59.000Z");
    await expect(call(client)).rejects.toBeInstanceOf(BudgetExceededError);
    clock.set("2026-12-01T11:00:00.000Z");
    await expect(call(client)).resolves.toBeDefined();
  });

  it("uses month windows", async () => {
    const { guard, clock } = makeGuard({
      budgets: [{ scope: "global", window: "month", limit: 0.0015, action: "block" }],
    });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    await call(client);
    clock.set("2026-12-31T23:59:00.000Z");
    await expect(call(client)).rejects.toBeInstanceOf(BudgetExceededError);
    clock.set("2027-01-01T00:00:00.000Z");
    await expect(call(client)).resolves.toBeDefined();
  });

  it("blocks a single request whose estimate exceeds a per-request cap", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "request", limit: 0.0001, action: "block" }],
    });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    await expect(call(client)).rejects.toThrow(/would be exceeded/);
    await expect(call(client, { max_tokens: 10 })).resolves.toBeDefined();
  });

  it("uses defaultMaxOutputTokens when the request sets none", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "request", limit: 0.002, action: "block" }],
    });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    // 1024 default output tokens * 2 / 1M = 0.002048 > 0.002
    await expect(
      client.chat.completions.create({ model: "fake-gpt", messages: userMessage() }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    const lenient = makeGuard({
      budgets: [{ scope: "global", window: "request", limit: 0.002, action: "block" }],
      defaultMaxOutputTokens: 500,
    });
    await expect(
      lenient.guard
        .wrapOpenAI(new FakeOpenAI())
        .chat.completions.create({ model: "fake-gpt", messages: [] }),
    ).resolves.toBeDefined();
  });

  it("applies match to one feature only", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "feature", match: "image-gen", window: "day", limit: 0, action: "block" }],
    });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    await guard.run({ feature: "chat" }, () => call(client));
    await expect(guard.run({ feature: "image-gen" }, () => call(client))).rejects.toMatchObject({
      budgetId: "feature:image-gen:day",
      feature: "image-gen",
    });
  });

  it("skips user budgets when no userId is known", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "user", window: "day", limit: 0, action: "block" }],
    });
    await expect(call(guard.wrapOpenAI(new FakeOpenAI()))).resolves.toBeDefined();
  });

  it("with unpricedModel: allow, unpriced models pass until spend is over the limit", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "day", limit: 0.001, action: "block" }],
      unpricedModel: "allow",
    });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    await call(client, { model: "mystery" }); // unpriced: estimate 0, cost 0
    await call(client); // 0.0017 recorded
    await expect(call(client, { model: "mystery" })).rejects.toBeInstanceOf(BudgetExceededError);
  });

  it("works with Anthropic max_tokens", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "request", limit: 0.01, action: "block" }],
    });
    const client = guard.wrapAnthropic(new FakeAnthropic());
    // 1000 * 15 / 1M = 0.015 > 0.01
    await expect(
      client.messages.create({ model: "fake-claude", max_tokens: 1000, messages: userMessage() }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
  });
});

describe("downgrade", () => {
  it("switches to the configured cheaper model, then blocks when none is left", async () => {
    const onDowngrade = vi.fn();
    const onCost = vi.fn();
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "day", limit: 0.0018, action: "downgrade" }],
      downgrades: { "fake-gpt": "fake-gpt-mini" },
      onDowngrade,
      onCost,
    });
    const raw = new FakeOpenAI();
    const client = guard.wrapOpenAI(raw);
    await call(client); // 0.0017 spent
    await call(client); // 0.0017 + 0.000201 > 0.0018 -> downgraded
    expect(raw.calls[1]?.params.model).toBe("fake-gpt-mini");
    expect(onDowngrade).toHaveBeenCalledWith(
      expect.objectContaining({ from: "fake-gpt", to: "fake-gpt-mini" }),
    );
    const rec = recordAt(onCost, 1);
    expect(rec).toMatchObject({ model: "fake-gpt-mini", requestedModel: "fake-gpt" });
    // mini: (1000 * 0.1 + 200 * 0.1 + 300 * 0.2) / 1M = 0.00018 -> total 0.00188
    await expect(call(client)).rejects.toBeInstanceOf(BudgetExceededError);
    const report = await guard.report();
    expect(report.downgradedCalls).toBe(1);
  });

  it("follows a chain of downgrades", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "request", limit: 0.00001, action: "downgrade" }],
      downgrades: { "fake-gpt": "fake-gpt-mini", "fake-gpt-mini": "fake-gpt-nano" },
    });
    const raw = new FakeOpenAI();
    // gpt: 0.000201, mini: 0.0000201, nano: 0.00000201 <= 0.00001
    await call(guard.wrapOpenAI(raw));
    expect(raw.calls[0]?.params.model).toBe("fake-gpt-nano");
  });

  it("uses a budget's downgradeTo", async () => {
    const { guard } = makeGuard({
      budgets: [
        {
          scope: "global",
          window: "request",
          limit: 0.0001,
          action: "downgrade",
          downgradeTo: "fake-gpt-mini",
        },
      ],
    });
    const raw = new FakeOpenAI();
    await call(guard.wrapOpenAI(raw));
    expect(raw.calls[0]?.params.model).toBe("fake-gpt-mini");
  });

  it("does not loop on cyclic downgrade maps", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "request", limit: 0, action: "downgrade" }],
      downgrades: { "fake-gpt": "fake-gpt-mini", "fake-gpt-mini": "fake-gpt" },
    });
    await expect(call(guard.wrapOpenAI(new FakeOpenAI()))).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
  });

  it("check() exposes the decision for manual calls", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "request", limit: 0.0001, action: "downgrade" }],
      downgrades: { "fake-gpt": "fake-gpt-mini" },
    });
    const r = await guard.check({ model: "fake-gpt", inputTokens: 10, maxOutputTokens: 100 });
    expect(r.model).toBe("fake-gpt-mini");
    expect(r.downgradedFrom).toBe("fake-gpt");
    expect(r.estimatedCost).toBeCloseTo((10 * 0.1 + 100 * 0.2) / 1e6, 12);
  });
});

describe("warn", () => {
  it("warns before a call that would exceed, and after crossing warnAt / the limit", async () => {
    const events: BudgetWarningEvent[] = [];
    const { guard } = makeGuard({
      budgets: [
        { id: "daily", scope: "global", window: "day", limit: 0.001, action: "warn", warnAt: 0.5 },
      ],
      onBudgetWarning: (e) => {
        events.push(e);
      },
    });
    const raw = new FakeOpenAI();
    const client = guard.wrapOpenAI(raw);
    await call(client);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ phase: "post", exceeded: true, limit: 0.001 });
    expect(events[0]?.spent).toBeCloseTo(0.0017, 12);
    await call(client);
    expect(raw.calls).toHaveLength(2); // warn never blocks
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ phase: "pre", exceeded: true });
    expect(events[1]?.estimatedCost).toBeCloseTo(0.000201, 12);
  });

  it("fires warnAt once when crossing the threshold", async () => {
    const events: BudgetWarningEvent[] = [];
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "day", limit: 0.01, action: "block", warnAt: 0.3 }],
      onBudgetWarning: (e) => {
        events.push(e);
      },
    });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    await call(client); // 0.0017 (17%)
    expect(events).toHaveLength(0);
    await call(client); // 0.0034 (34%)
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ phase: "post", exceeded: false });
    expect(events[0]?.fraction).toBeCloseTo(0.34, 9);
    await call(client); // 0.0051
    expect(events).toHaveLength(1);
  });

  it("reports when a request-window cap is exceeded by actual usage", async () => {
    const onBudgetWarning = vi.fn();
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "request", limit: 0.0001, action: "block" }],
      onBudgetWarning,
    });
    await call(guard.wrapOpenAI(new FakeOpenAI()), { max_tokens: 10 }); // estimate ok, actual 0.0017
    expect(onBudgetWarning).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "post", exceeded: true }),
    );
  });
});

describe("status and validation", () => {
  it("reports spend and remaining allowance", async () => {
    const { guard } = makeGuard({
      budgets: [
        { scope: "user", window: "day", limit: 0.01, action: "block" },
        { scope: "global", window: "month", limit: 1, action: "warn" },
      ],
    });
    await call(guard.wrapOpenAI(new FakeOpenAI(), { userId: "u" }));
    const s = await guard.status({ userId: "u" });
    expect(s.map((x) => x.budget.id)).toEqual(["user:*:day", "global:*:month"]);
    expect(s[0]?.spent).toBeCloseTo(0.0017, 12);
    expect(s[0]?.remaining).toBeCloseTo(0.0083, 12);
    expect((await guard.status()).map((x) => x.budget.id)).toEqual(["global:*:month"]);
  });

  it.each([
    [{ scope: "team", window: "day", limit: 1, action: "block" }, /scope/],
    [{ scope: "global", window: "week", limit: 1, action: "block" }, /window/],
    [{ scope: "global", window: "day", limit: 1, action: "stop" }, /action/],
    [{ scope: "global", window: "day", limit: -1, action: "block" }, /limit/],
    [{ scope: "global", window: "day", limit: 1, action: "block", warnAt: 2 }, /warnAt/],
  ])("rejects invalid budget %j", (budget, msg) => {
    expect(() => makeGuard({ budgets: [budget as never] })).toThrow(msg);
  });

  it("rejects duplicate budget ids", () => {
    expect(() =>
      makeGuard({
        budgets: [
          { scope: "global", window: "day", limit: 1, action: "block" },
          { scope: "global", window: "day", limit: 2, action: "warn" },
        ],
      }),
    ).toThrow(/Duplicate/);
  });
});

describe("hooks and errors", () => {
  it("routes hook errors to onError without breaking the call", async () => {
    const onError = vi.fn();
    const { guard } = makeGuard({
      onCost: () => {
        throw new Error("hook boom");
      },
      onError,
    });
    await expect(call(guard.wrapOpenAI(new FakeOpenAI()))).resolves.toBeDefined();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "hook boom" }));
  });

  it("catches async hook rejections", async () => {
    const onError = vi.fn();
    const { guard } = makeGuard({
      onCost: async () => Promise.reject(new Error("async boom")),
      onError,
    });
    await call(guard.wrapOpenAI(new FakeOpenAI()));
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
  });

  it("throws store failures after the call unless onError is set", async () => {
    const failing = {
      increment: async () => 0,
      get: async () => 0,
      addRecord: async () => {
        throw new Error("disk full");
      },
      listRecords: async () => [],
    };
    const strict = makeGuard({ store: failing });
    await expect(call(strict.guard.wrapOpenAI(new FakeOpenAI()))).rejects.toThrow("disk full");
    const onError = vi.fn();
    const lenient = makeGuard({ store: failing, onError });
    await expect(call(lenient.guard.wrapOpenAI(new FakeOpenAI()))).resolves.toBeDefined();
    expect(onError).toHaveBeenCalled();
  });

  it("track() records calls to providers without a wrapper", async () => {
    const { guard } = makeGuard();
    guard.setPricing({ "other-llm": { input: 10, output: 10 } });
    const rec = await guard.track({
      provider: "mistral",
      model: "other-llm",
      usage: { inputTokens: 100, outputTokens: 100 },
      context: { userId: "z" },
    });
    expect(rec.cost).toBeCloseTo(0.002, 12);
    expect((await guard.report()).byProvider[0]).toMatchObject({ key: "mistral", calls: 1 });
  });
});

describe("unpriced models (fail closed)", () => {
  it("blocks an unpriced model by default while a block budget applies", async () => {
    const onBlocked = vi.fn();
    const { guard } = makeGuard({
      budgets: [{ scope: "user", window: "day", limit: 100, action: "block" }],
      onBlocked,
    });
    const raw = new FakeOpenAI();
    const client = guard.wrapOpenAI(raw, { userId: "u" });
    const err = await call(client, { model: "mystery" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetExceededError);
    expect(err).toMatchObject({
      reason: "unpriced_model",
      model: "mystery",
      budgetId: "user:*:day",
    });
    expect((err as Error).message).toMatch(/No price is configured/);
    expect(raw.calls).toHaveLength(0);
    expect(onBlocked).toHaveBeenCalledTimes(1);
  });

  it("downgrades an unpriced model to a priced one when a downgrade budget applies", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "day", limit: 100, action: "downgrade" }],
      downgrades: { mystery: "fake-gpt-mini" },
    });
    const raw = new FakeOpenAI();
    await call(guard.wrapOpenAI(raw), { model: "mystery" });
    expect(raw.calls[0]?.params.model).toBe("fake-gpt-mini");
  });

  it("allows unpriced models when no enforcing budget applies", async () => {
    const warnOnly = makeGuard({
      budgets: [{ scope: "global", window: "day", limit: 1, action: "warn" }],
    });
    await expect(
      call(warnOnly.guard.wrapOpenAI(new FakeOpenAI()), { model: "mystery" }),
    ).resolves.toBeDefined();
    const otherUser = makeGuard({
      budgets: [{ scope: "user", match: "vip", window: "day", limit: 1, action: "block" }],
    });
    await expect(
      call(otherUser.guard.wrapOpenAI(new FakeOpenAI(), { userId: "someone" }), {
        model: "mystery",
      }),
    ).resolves.toBeDefined();
  });
});

describe("reservations (concurrency)", () => {
  // With max_tokens 1000 the estimate (1 + 2000 output * 2) / 1M = 0.002001 is above the actual
  // cost of 0.0017, so reservations keep the window strictly within the limit.
  it("parallel calls under one budget never exceed the limit", async () => {
    const limit = 0.01;
    const inner = new MemoryStore();
    // A store with random latency, so checks of parallel calls interleave.
    const jitter = () => new Promise((r) => setTimeout(r, Math.random() * 3));
    const store: CostStore = {
      increment: async (k, a, t) => {
        await jitter();
        return inner.increment(k, a, t);
      },
      get: async (k) => {
        await jitter();
        return inner.get(k);
      },
      addRecord: (r) => inner.addRecord(r),
      listRecords: (f) => inner.listRecords(f),
    };
    const { guard } = makeGuard({
      store,
      budgets: [{ id: "g", scope: "global", window: "day", limit, action: "block" }],
    });
    const raw = new FakeOpenAI();
    const client = guard.wrapOpenAI(raw);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => call(client, { max_tokens: 1000 })),
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const blocked = results.filter(
      (r) => r.status === "rejected" && r.reason instanceof BudgetExceededError,
    ).length;
    expect(ok + blocked).toBe(20);
    expect(ok).toBe(4); // floor(0.01 / 0.002001)
    expect(raw.calls).toHaveLength(ok);
    const [status] = await guard.status();
    expect(status?.spent).toBeCloseTo(ok * 0.0017, 9);
    expect(status?.spent).toBeLessThanOrEqual(limit);
    expect((await guard.report()).total).toBeLessThanOrEqual(limit);
  });

  it("releases the reservation when the provider call fails", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "day", limit: 1, action: "block" }],
    });
    const raw = new FakeOpenAI();
    raw.failNext = true;
    await expect(call(guard.wrapOpenAI(raw))).rejects.toThrow("500");
    const [status] = await guard.status();
    expect(status?.spent).toBeCloseTo(0, 12);
  });

  it("rolls back reservations of a blocked call", async () => {
    const { guard } = makeGuard({
      budgets: [
        { id: "wide", scope: "global", window: "day", limit: 1, action: "warn" },
        { id: "tight", scope: "global", window: "request", limit: 0.0001, action: "block" },
      ],
    });
    await expect(call(guard.wrapOpenAI(new FakeOpenAI()))).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
    const s = await guard.status();
    expect(s.find((x) => x.budget.id === "wide")?.spent).toBeCloseTo(0, 12);
  });

  it("check() reserves, track() settles to the actual cost, release() returns it", async () => {
    const { guard } = makeGuard({
      budgets: [{ scope: "global", window: "day", limit: 1, action: "block" }],
    });
    const spent = async () => (await guard.status())[0]?.spent ?? Number.NaN;
    const a = await guard.check({ model: "fake-gpt", inputTokens: 1000, maxOutputTokens: 1000 });
    expect(await spent()).toBeCloseTo(0.003, 12); // 1000 * 1 + 1000 * 2
    await guard.track({
      provider: "openai",
      model: "fake-gpt",
      usage: { inputTokens: 1000, outputTokens: 10 },
      reservation: a.reservation,
    });
    expect(await spent()).toBeCloseTo(0.00102, 12);
    await expect(
      guard.track({
        provider: "openai",
        model: "fake-gpt",
        usage: { inputTokens: 1, outputTokens: 1 },
        reservation: a.reservation,
      }),
    ).rejects.toThrow(/already settled/);

    const b = await guard.check({ model: "fake-gpt", inputTokens: 1000, maxOutputTokens: 1000 });
    await guard.release(b.reservation);
    await guard.release(b.reservation); // idempotent
    expect(await spent()).toBeCloseTo(0.00102, 12);
    expect(b.reservation.isSettled).toBe(true);
  });
});
