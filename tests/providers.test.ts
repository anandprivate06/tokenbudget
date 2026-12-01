import { describe, expect, it, vi } from "vitest";
import type { CostRecord } from "../src/index.js";
import { FakeAnthropic, FakeGemini, FakeOpenAI, type FakeStream } from "./fixtures/fakes.js";
import { makeGuard, recordAt, userMessage } from "./helpers.js";

async function drain(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const c of stream) out.push(c);
  return out;
}

describe("OpenAI wrapper", () => {
  it("records cost for chat completions including cached tokens", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapOpenAI(new FakeOpenAI(), { userId: "u1", feature: "chat" });
    const res = (await client.chat.completions.create({
      model: "fake-gpt",
      messages: userMessage(),
    })) as {
      choices: unknown[];
    };
    expect(res.choices).toHaveLength(1);
    const rec = recordAt(onCost, 0);
    // (1000 uncached * 1 + 200 cached * 0.5 + 300 out * 2) / 1M
    expect(rec.cost).toBeCloseTo(0.0017, 12);
    expect(rec).toMatchObject({
      provider: "openai",
      model: "fake-gpt",
      userId: "u1",
      feature: "chat",
      inputTokens: 1000,
      cacheReadTokens: 200,
      outputTokens: 300,
      priced: true,
      estimated: false,
      stream: false,
    });
  });

  it("keeps private fields, other methods and properties working", async () => {
    const { guard } = makeGuard();
    const raw = new FakeOpenAI();
    const client = guard.wrapOpenAI(raw);
    expect(client.hasKey()).toBe(true);
    expect(client.baseURL).toBe(raw.baseURL);
    await client.chat.completions.create({ model: "fake-gpt", messages: [] });
    expect(raw.calls).toHaveLength(1);
    // Same wrapped method object on repeated access.
    expect(client.chat.completions.create).toBe(client.chat.completions.create);
  });

  it("injects include_usage into chat streams and reads final usage", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const raw = new FakeOpenAI();
    const client = guard.wrapOpenAI(raw);
    const stream = (await client.chat.completions.create({
      model: "fake-gpt",
      messages: userMessage(),
      stream: true,
      stream_options: { include_obfuscation: false },
    })) as FakeStream<unknown>;
    expect(raw.calls[0]?.params.stream_options).toEqual({
      include_obfuscation: false,
      include_usage: true,
    });
    expect(stream.itemCount()).toBe(5); // other methods still work through the proxy
    expect(onCost).not.toHaveBeenCalled();
    const chunks = await drain(stream);
    expect(chunks).toHaveLength(5);
    const rec = recordAt(onCost, 0);
    expect(rec.cost).toBeCloseTo((50 * 1 + 10 * 2) / 1e6, 12);
    expect(rec.stream).toBe(true);
    expect(rec.estimated).toBe(false);
  });

  it("respects an explicit include_usage: false and estimates instead", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    const stream = (await client.chat.completions.create({
      model: "fake-gpt",
      messages: userMessage("a".repeat(40)),
      stream: true,
      stream_options: { include_usage: false },
    })) as AsyncIterable<unknown>;
    await drain(stream);
    const rec = recordAt(onCost, 0);
    expect(rec.estimated).toBe(true);
    expect(rec.inputTokens).toBe(10);
    expect(rec.outputTokens).toBe(Math.ceil("Hello there, friend".length / 4));
  });

  it("can disable stream usage injection", async () => {
    const { guard } = makeGuard({ injectStreamUsage: false });
    const raw = new FakeOpenAI();
    await guard
      .wrapOpenAI(raw)
      .chat.completions.create({ model: "fake-gpt", messages: [], stream: true });
    expect(raw.calls[0]?.params.stream_options).toBeUndefined();
  });

  it("records an estimate when a stream is abandoned early", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    const stream = (await client.chat.completions.create({
      model: "fake-gpt",
      messages: userMessage(),
      stream: true,
    })) as AsyncIterable<unknown>;
    for await (const _ of stream) break;
    expect(onCost).toHaveBeenCalledTimes(1);
    expect(recordAt(onCost, 0).estimated).toBe(true);
  });

  it("supports the Responses API (non-stream and stream)", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    await client.responses.create({ model: "fake-gpt", input: "hello" });
    // (600 * 1 + 400 * 0.5 + 500 * 2) / 1M
    expect(recordAt(onCost, 0).cost).toBeCloseTo(0.0018, 12);
    const s = (await client.responses.create({
      model: "fake-gpt",
      input: "hi",
      stream: true,
    })) as AsyncIterable<unknown>;
    await drain(s);
    expect(recordAt(onCost, 1).cost).toBeCloseTo(0.0018, 12);
    expect(recordAt(onCost, 1).stream).toBe(true);
  });

  it("does not record failed calls", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const raw = new FakeOpenAI();
    raw.failNext = true;
    await expect(
      guard.wrapOpenAI(raw).chat.completions.create({ model: "fake-gpt", messages: [] }),
    ).rejects.toThrow("500");
    expect(onCost).not.toHaveBeenCalled();
  });

  it("passes non-object params straight through", async () => {
    const { guard } = makeGuard();
    const raw = new FakeOpenAI();
    const client = guard.wrapOpenAI(raw);
    await expect(
      (client.chat.completions.create as unknown as (p: unknown) => Promise<unknown>)(undefined),
    ).rejects.toThrow();
  });

  it("reports unpriced models with cost 0", async () => {
    const onCost = vi.fn();
    const onUnpricedModel = vi.fn();
    const { guard } = makeGuard({ onCost, onUnpricedModel });
    await guard
      .wrapOpenAI(new FakeOpenAI())
      .chat.completions.create({ model: "mystery-model", messages: [] });
    expect(onUnpricedModel).toHaveBeenCalledWith({ provider: "openai", model: "mystery-model" });
    expect(onCost.mock.calls[0]?.[0]).toMatchObject({ cost: 0, priced: false });
  });
});

describe("Anthropic wrapper", () => {
  it("prices input, output, cache reads and 5m/1h cache writes", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapAnthropic(new FakeAnthropic());
    await client.messages.create({
      model: "fake-claude",
      max_tokens: 1024,
      messages: userMessage(),
    });
    const rec = recordAt(onCost, 0);
    // 2000*3 + 10000*0.3 + 2000*3.75 + 1000*6 + 400*15 = 6000+3000+7500+6000+6000
    expect(rec.cost).toBeCloseTo(28500 / 1e6, 12);
    expect(rec.cacheWriteTokens).toBe(3000);
    expect(rec.cacheReadTokens).toBe(10000);
  });

  it("falls back to cache_creation_input_tokens without the breakdown", async () => {
    const { anthropicUsage } = await import("../src/index.js");
    expect(
      anthropicUsage({ input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 7 }),
    ).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 7,
    });
  });

  it("merges usage from message_start and message_delta in streams", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapAnthropic(new FakeAnthropic());
    const s = (await client.messages.create({
      model: "fake-claude",
      max_tokens: 100,
      messages: userMessage(),
      stream: true,
    })) as AsyncIterable<unknown>;
    await drain(s);
    const rec = recordAt(onCost, 0);
    expect(rec).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 50,
      estimated: false,
    });
    expect(rec.cost).toBeCloseTo((100 * 3 + 50 * 0.3 + 20 * 15) / 1e6, 12);
  });

  it("records messages.stream() from the finalMessage event", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const raw = new FakeAnthropic();
    const client = guard.wrapAnthropic(raw);
    const s = client.messages.stream({
      model: "fake-claude",
      max_tokens: 100,
      messages: userMessage(),
    });
    expect(s).toBe(raw.lastStream); // the original MessageStream is returned
    raw.lastStream?.finish();
    await vi.waitFor(() => expect(onCost).toHaveBeenCalledTimes(1));
    expect(recordAt(onCost, 0).cost).toBeCloseTo((300 * 3 + 30 * 15) / 1e6, 12);
  });

  it("records an estimate when messages.stream() errors", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const raw = new FakeAnthropic();
    guard
      .wrapAnthropic(raw)
      .messages.stream({ model: "fake-claude", max_tokens: 100, messages: userMessage() });
    raw.lastStream?.on("error", () => {}); // the app's own handler
    raw.lastStream?.fail();
    raw.lastStream?.finish(); // later events are ignored
    await vi.waitFor(() => expect(onCost).toHaveBeenCalledTimes(1));
    expect(recordAt(onCost, 0).estimated).toBe(true);
  });

  it("wraps beta.messages.create and leaves other methods alone", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapAnthropic(new FakeAnthropic());
    await client.beta.messages.create({ model: "fake-claude", max_tokens: 10, messages: [] });
    expect(onCost).toHaveBeenCalledTimes(1);
    expect(await client.messages.countTokens({})).toEqual({ input_tokens: 42 });
  });
});

describe("Gemini wrapper", () => {
  it("records generateContent (cached and thinking tokens)", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapGemini(new FakeGemini());
    await client.models.generateContent({
      model: "fake-gemini",
      contents: "Explain caching",
      config: { maxOutputTokens: 256, systemInstruction: "be brief" },
    });
    const rec = recordAt(onCost, 0);
    // (1000 * 0.5 + 500 * 0.05 + 300 * 3) / 1M
    expect(rec.cost).toBeCloseTo(1425 / 1e6, 12);
    expect(rec).toMatchObject({
      inputTokens: 1000,
      cacheReadTokens: 500,
      outputTokens: 300,
      provider: "google",
    });
  });

  it("records generateContentStream from the last usageMetadata", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapGemini(new FakeGemini());
    const s = (await client.models.generateContentStream({
      model: "models/fake-gemini",
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    })) as AsyncIterable<unknown>;
    const chunks = await drain(s);
    expect(chunks).toHaveLength(2);
    const rec = recordAt(onCost, 0);
    expect(rec.cost).toBeCloseTo((80 * 0.5 + 12 * 3) / 1e6, 12);
    expect(rec.stream).toBe(true);
  });
});

describe("context", () => {
  it("guard.run attaches context across awaits and nests", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapOpenAI(new FakeOpenAI(), {
      feature: "default-feature",
      tags: { env: "test" },
    });
    await guard.run({ userId: "alice", tags: { tenant: "t1" } }, async () => {
      await new Promise((r) => setTimeout(r, 1));
      await guard.run({ feature: "summarize" }, () =>
        client.chat.completions.create({ model: "fake-gpt", messages: [] }),
      );
    });
    expect(onCost.mock.calls[0]?.[0]).toMatchObject({
      userId: "alice",
      feature: "summarize",
      tags: { env: "test", tenant: "t1" },
    });
  });

  it("concurrent runs do not leak context", async () => {
    const onCost = vi.fn();
    const { guard } = makeGuard({ onCost });
    const client = guard.wrapOpenAI(new FakeOpenAI());
    await Promise.all(
      ["a", "b", "c"].map((u) =>
        guard.run({ userId: u }, async () => {
          await new Promise((r) => setTimeout(r, Math.random() * 5));
          return client.chat.completions.create({ model: "fake-gpt", messages: [] });
        }),
      ),
    );
    const users = onCost.mock.calls.map((c) => (c[0] as CostRecord).userId).sort();
    expect(users).toEqual(["a", "b", "c"]);
  });
});
