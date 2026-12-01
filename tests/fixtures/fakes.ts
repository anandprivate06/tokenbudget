/**
 * Fake SDK clients shaped like the real `openai`, `@anthropic-ai/sdk` and `@google/genai`
 * clients. They use private fields so tests prove the wrappers keep `this` intact.
 * Responses are recorded fixtures of the providers' documented response shapes.
 */
import { EventEmitter } from "node:events";

export type Params = Record<string, unknown>;

async function* iterate<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

/** Mimics the SDKs' Stream class: async iterable plus extra methods. */
export class FakeStream<T> implements AsyncIterable<T> {
  readonly controller = { abort: () => {} };
  #items: T[];
  constructor(items: T[]) {
    this.#items = items;
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return iterate(this.#items);
  }
  itemCount(): number {
    return this.#items.length;
  }
}

// ------------------------------------------------------------------ OpenAI

export function openaiChatResponse(
  model: string,
  usage = { prompt: 1200, cached: 200, completion: 300 },
) {
  return {
    id: "chatcmpl-123",
    object: "chat.completion",
    created: 1764547200,
    model: `${model}-2026-01-01`,
    choices: [
      { index: 0, message: { role: "assistant", content: "Hello!" }, finish_reason: "stop" },
    ],
    usage: {
      prompt_tokens: usage.prompt,
      completion_tokens: usage.completion,
      total_tokens: usage.prompt + usage.completion,
      prompt_tokens_details: { cached_tokens: usage.cached, audio_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
    },
  };
}

export function openaiChatChunks(model: string, withUsage: boolean) {
  const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1764547200, model };
  const chunks: unknown[] = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
    { ...base, choices: [{ index: 0, delta: { content: "Hello" } }] },
    { ...base, choices: [{ index: 0, delta: { content: " there, friend" } }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  if (withUsage) {
    chunks.push({
      ...base,
      choices: [],
      usage: {
        prompt_tokens: 50,
        completion_tokens: 10,
        total_tokens: 60,
        prompt_tokens_details: { cached_tokens: 0 },
      },
    });
  }
  return chunks;
}

export const openaiResponsesResponse = {
  id: "resp_1",
  object: "response",
  model: "fake-gpt",
  output_text: "Hi",
  usage: {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 400 },
    output_tokens: 500,
    output_tokens_details: { reasoning_tokens: 300 },
    total_tokens: 1500,
  },
};

export const openaiResponsesEvents = [
  { type: "response.created", response: { id: "resp_1", usage: null } },
  { type: "response.output_text.delta", delta: "Hi" },
  { type: "response.output_text.delta", delta: " there" },
  { type: "response.completed", response: { id: "resp_1", usage: openaiResponsesResponse.usage } },
];

class FakeChatCompletions {
  #client: FakeOpenAI;
  constructor(client: FakeOpenAI) {
    this.#client = client;
  }
  async create(params: Params, _options?: unknown): Promise<unknown> {
    return this.#client.handle("chat", params);
  }
}

class FakeResponses {
  #client: FakeOpenAI;
  constructor(client: FakeOpenAI) {
    this.#client = client;
  }
  async create(params: Params): Promise<unknown> {
    return this.#client.handle("responses", params);
  }
}

export class FakeOpenAI {
  readonly calls: { endpoint: string; params: Params }[] = [];
  readonly chat: { completions: FakeChatCompletions };
  readonly responses: FakeResponses;
  readonly baseURL = "https://api.example.test/v1";
  #apiKey = "sk-test-not-a-real-key";
  failNext = false;

  constructor() {
    this.chat = { completions: new FakeChatCompletions(this) };
    this.responses = new FakeResponses(this);
  }

  hasKey(): boolean {
    return this.#apiKey.length > 0;
  }

  handle(endpoint: string, params: Params): unknown {
    this.calls.push({ endpoint, params });
    if (this.failNext) {
      this.failNext = false;
      throw new Error("500 upstream error");
    }
    const model = String(params.model);
    if (endpoint === "chat") {
      if (params.stream) {
        const so = params.stream_options as { include_usage?: boolean } | undefined;
        return new FakeStream(openaiChatChunks(model, so?.include_usage === true));
      }
      return openaiChatResponse(model);
    }
    if (params.stream) return new FakeStream(openaiResponsesEvents);
    return { ...openaiResponsesResponse, model };
  }
}

// ------------------------------------------------------------------ Anthropic

export function anthropicMessage(model: string, usage: Record<string, unknown>) {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: "Hi!" }],
    stop_reason: "end_turn",
    usage,
  };
}

export const anthropicUsageFixture = {
  input_tokens: 2000,
  output_tokens: 400,
  cache_read_input_tokens: 10000,
  cache_creation_input_tokens: 3000,
  cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 1000 },
  service_tier: "standard",
};

export const anthropicStreamEvents = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "fake-claude",
      content: [],
      usage: {
        input_tokens: 100,
        output_tokens: 1,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 0,
      },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " world" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } },
  { type: "message_stop" },
];

/** Mimics MessageStream: an event emitter with `finalMessage()`. */
export class FakeMessageStream extends EventEmitter {
  #message: unknown;
  constructor(message: unknown) {
    super();
    this.#message = message;
  }
  /** Simulates the stream finishing. */
  finish(): void {
    this.emit("finalMessage", this.#message);
    this.emit("end");
  }
  fail(): void {
    this.emit("error", new Error("connection reset"));
  }
  async finalMessage(): Promise<unknown> {
    return this.#message;
  }
}

class FakeMessages {
  #client: FakeAnthropic;
  constructor(client: FakeAnthropic) {
    this.#client = client;
  }
  async create(params: Params): Promise<unknown> {
    this.#client.calls.push(params);
    if (params.stream) return new FakeStream(anthropicStreamEvents);
    return anthropicMessage(String(params.model), anthropicUsageFixture);
  }
  stream(params: Params): FakeMessageStream {
    this.#client.calls.push(params);
    const s = new FakeMessageStream(
      anthropicMessage(String(params.model), { input_tokens: 300, output_tokens: 30 }),
    );
    this.#client.lastStream = s;
    return s;
  }
  async countTokens(_params: Params): Promise<{ input_tokens: number }> {
    return { input_tokens: 42 };
  }
}

export class FakeAnthropic {
  readonly calls: Params[] = [];
  readonly messages: FakeMessages;
  readonly beta: { messages: FakeMessages };
  lastStream: FakeMessageStream | undefined;
  constructor() {
    this.messages = new FakeMessages(this);
    this.beta = { messages: new FakeMessages(this) };
  }
}

// ------------------------------------------------------------------ Gemini

export const geminiUsageFixture = {
  promptTokenCount: 1500,
  cachedContentTokenCount: 500,
  candidatesTokenCount: 200,
  thoughtsTokenCount: 100,
  totalTokenCount: 1800,
};

export function geminiResponse(usage: Record<string, unknown> = geminiUsageFixture) {
  return {
    candidates: [{ content: { role: "model", parts: [{ text: "Hi" }] }, finishReason: "STOP" }],
    usageMetadata: usage,
    modelVersion: "fake-gemini",
  };
}

export const geminiStreamChunks = [
  {
    candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }],
    usageMetadata: { promptTokenCount: 80, totalTokenCount: 80 },
  },
  {
    candidates: [{ content: { role: "model", parts: [{ text: "lo" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 12, totalTokenCount: 92 },
  },
];

class FakeModels {
  #client: FakeGemini;
  constructor(client: FakeGemini) {
    this.#client = client;
  }
  async generateContent(params: Params): Promise<unknown> {
    this.#client.calls.push(params);
    return geminiResponse();
  }
  async generateContentStream(params: Params): Promise<AsyncGenerator<unknown>> {
    this.#client.calls.push(params);
    return iterate(geminiStreamChunks);
  }
}

export class FakeGemini {
  readonly calls: Params[] = [];
  readonly models: FakeModels;
  constructor() {
    this.models = new FakeModels(this);
  }
}
