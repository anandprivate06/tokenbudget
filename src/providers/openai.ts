import type { Usage } from "../types.js";
import { type Endpoint, isRecord, num, type StreamCollector, textOf } from "./shared.js";

/** Structural type: any object shaped like the `openai` SDK client. */
export interface OpenAILike {
  chat: { completions: { create: (...args: never[]) => unknown } };
}

function chatUsage(u: unknown): Usage | undefined {
  if (!isRecord(u)) return undefined;
  const cached = isRecord(u.prompt_tokens_details) ? num(u.prompt_tokens_details.cached_tokens) : 0;
  return {
    inputTokens: Math.max(0, num(u.prompt_tokens) - cached),
    outputTokens: num(u.completion_tokens),
    cacheReadTokens: cached,
  };
}

function responsesUsage(u: unknown): Usage | undefined {
  if (!isRecord(u)) return undefined;
  const cached = isRecord(u.input_tokens_details) ? num(u.input_tokens_details.cached_tokens) : 0;
  return {
    inputTokens: Math.max(0, num(u.input_tokens) - cached),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: cached,
  };
}

const common = {
  provider: "openai" as const,
  kind: "promise" as const,
  getModel: (p: Record<string, unknown>) => (typeof p.model === "string" ? p.model : undefined),
  withModel: (p: Record<string, unknown>, model: string) => ({ ...p, model }),
  isStream: (p: Record<string, unknown>) => p.stream === true,
};

export const openaiChat: Endpoint = {
  ...common,
  path: "chat.completions.create",
  maxOutputTokens(p) {
    const max = p.max_completion_tokens ?? p.max_tokens;
    if (typeof max !== "number") return undefined;
    const n = typeof p.n === "number" && p.n > 1 ? p.n : 1;
    return max * n;
  },
  inputText: (p) => textOf(p, ["messages"]),
  prepare(p, { injectStreamUsage }) {
    if (p.stream !== true || !injectStreamUsage) return p;
    const so = isRecord(p.stream_options) ? p.stream_options : {};
    if (so.include_usage !== undefined) return p;
    return { ...p, stream_options: { ...so, include_usage: true } };
  },
  usage: (res) => (isRecord(res) ? chatUsage(res.usage) : undefined),
  collector(): StreamCollector {
    let usage: Usage | undefined;
    let text = "";
    return {
      onChunk(c) {
        if (!isRecord(c)) return;
        if (c.usage) usage = chatUsage(c.usage) ?? usage;
        if (Array.isArray(c.choices)) {
          for (const ch of c.choices) {
            if (isRecord(ch) && isRecord(ch.delta) && typeof ch.delta.content === "string")
              text += ch.delta.content;
          }
        }
      },
      usage: () => usage,
      text: () => text,
    };
  },
};

export const openaiResponses: Endpoint = {
  ...common,
  path: "responses.create",
  maxOutputTokens: (p) =>
    typeof p.max_output_tokens === "number" ? p.max_output_tokens : undefined,
  inputText: (p) => textOf(p, ["input", "instructions"]),
  usage: (res) => (isRecord(res) ? responsesUsage(res.usage) : undefined),
  collector(): StreamCollector {
    let usage: Usage | undefined;
    let text = "";
    return {
      onChunk(e) {
        if (!isRecord(e)) return;
        if (e.type === "response.output_text.delta" && typeof e.delta === "string") text += e.delta;
        if (isRecord(e.response) && e.response.usage)
          usage = responsesUsage(e.response.usage) ?? usage;
      },
      usage: () => usage,
      text: () => text,
    };
  },
};

export const OPENAI_ENDPOINTS: Endpoint[] = [openaiChat, openaiResponses];
