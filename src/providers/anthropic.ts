import type { Usage } from "../types.js";
import { type Endpoint, isRecord, num, type StreamCollector, textOf } from "./shared.js";

/** Structural type: any object shaped like the `@anthropic-ai/sdk` client. */
export interface AnthropicLike {
  messages: { create: (...args: never[]) => unknown };
}

function hasNumber(o: Record<string, unknown>, k: string): boolean {
  return typeof o[k] === "number";
}

/** Normalizes Anthropic usage (input_tokens excludes cache reads/writes). */
export function anthropicUsage(u: unknown): Usage | undefined {
  if (!isRecord(u)) return undefined;
  const usage: Usage = {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
  };
  const cc = u.cache_creation;
  if (
    isRecord(cc) &&
    (hasNumber(cc, "ephemeral_5m_input_tokens") || hasNumber(cc, "ephemeral_1h_input_tokens"))
  ) {
    usage.cacheWriteTokens = num(cc.ephemeral_5m_input_tokens);
    usage.cacheWrite1hTokens = num(cc.ephemeral_1h_input_tokens);
  } else {
    usage.cacheWriteTokens = num(u.cache_creation_input_tokens);
  }
  return usage;
}

function collector(): StreamCollector {
  // message_start carries input/cache usage; message_delta carries cumulative output (and,
  // in newer API versions, may repeat input fields). Later non-null fields win.
  let raw: Record<string, unknown> | undefined;
  let text = "";
  const merge = (u: unknown) => {
    if (!isRecord(u)) return;
    raw ??= {};
    for (const [k, v] of Object.entries(u)) if (v !== null && v !== undefined) raw[k] = v;
  };
  return {
    onChunk(e) {
      if (!isRecord(e)) return;
      if (e.type === "message_start" && isRecord(e.message)) merge(e.message.usage);
      else if (e.type === "message_delta") merge(e.usage);
      else if (
        e.type === "content_block_delta" &&
        isRecord(e.delta) &&
        typeof e.delta.text === "string"
      ) {
        text += e.delta.text;
      }
    },
    usage: () => (raw ? anthropicUsage(raw) : undefined),
    text: () => text,
  };
}

const base = {
  provider: "anthropic" as const,
  getModel: (p: Record<string, unknown>) => (typeof p.model === "string" ? p.model : undefined),
  withModel: (p: Record<string, unknown>, model: string) => ({ ...p, model }),
  maxOutputTokens: (p: Record<string, unknown>) =>
    typeof p.max_tokens === "number" ? p.max_tokens : undefined,
  inputText: (p: Record<string, unknown>) => textOf(p, ["system", "messages"]),
  usage: (res: unknown) => (isRecord(res) ? anthropicUsage(res.usage) : undefined),
  collector,
};

export const anthropicMessages: Endpoint = {
  ...base,
  kind: "promise",
  path: "messages.create",
  isStream: (p) => p.stream === true,
};

export const anthropicBetaMessages: Endpoint = {
  ...anthropicMessages,
  path: "beta.messages.create",
};

/** `client.messages.stream()` returns a MessageStream synchronously; usage comes from `finalMessage`. */
export const anthropicMessagesStream: Endpoint = {
  ...base,
  kind: "sync-stream",
  path: "messages.stream",
  isStream: () => true,
};

export const ANTHROPIC_ENDPOINTS: Endpoint[] = [
  anthropicMessages,
  anthropicBetaMessages,
  anthropicMessagesStream,
];
