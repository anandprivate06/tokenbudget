import type { Usage } from "../types.js";
import { type Endpoint, isRecord, num, type StreamCollector, textOf } from "./shared.js";

/** Structural type: any object shaped like the `@google/genai` `GoogleGenAI` client. */
export interface GeminiLike {
  models: { generateContent: (...args: never[]) => unknown };
}

/** Normalizes Gemini `usageMetadata` (promptTokenCount includes cached tokens). */
export function geminiUsage(u: unknown): Usage | undefined {
  if (!isRecord(u)) return undefined;
  const cached = num(u.cachedContentTokenCount);
  return {
    inputTokens: Math.max(0, num(u.promptTokenCount) - cached) + num(u.toolUsePromptTokenCount),
    outputTokens: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount),
    cacheReadTokens: cached,
  };
}

function config(p: Record<string, unknown>): Record<string, unknown> {
  return isRecord(p.config) ? p.config : {};
}

const base = {
  provider: "google" as const,
  kind: "promise" as const,
  getModel: (p: Record<string, unknown>) => (typeof p.model === "string" ? p.model : undefined),
  withModel: (p: Record<string, unknown>, model: string) => ({ ...p, model }),
  maxOutputTokens(p: Record<string, unknown>) {
    const c = config(p);
    if (typeof c.maxOutputTokens !== "number") return undefined;
    const n = typeof c.candidateCount === "number" && c.candidateCount > 1 ? c.candidateCount : 1;
    return c.maxOutputTokens * n;
  },
  inputText(p: Record<string, unknown>) {
    const c = config(p);
    return textOf({ contents: p.contents, system: c.systemInstruction, tools: c.tools }, [
      "contents",
      "system",
    ]);
  },
  usage: (res: unknown) => (isRecord(res) ? geminiUsage(res.usageMetadata) : undefined),
  collector(): StreamCollector {
    let usage: Usage | undefined;
    let text = "";
    return {
      onChunk(c) {
        if (!isRecord(c)) return;
        if (c.usageMetadata) usage = geminiUsage(c.usageMetadata) ?? usage;
        const cand = Array.isArray(c.candidates) ? c.candidates[0] : undefined;
        if (isRecord(cand) && isRecord(cand.content) && Array.isArray(cand.content.parts)) {
          for (const part of cand.content.parts)
            if (isRecord(part) && typeof part.text === "string") text += part.text;
        }
      },
      usage: () => usage,
      text: () => text,
    };
  },
};

export const geminiGenerate: Endpoint = {
  ...base,
  path: "models.generateContent",
  isStream: () => false,
};
export const geminiGenerateStream: Endpoint = {
  ...base,
  path: "models.generateContentStream",
  isStream: () => true,
};

export const GOOGLE_ENDPOINTS: Endpoint[] = [geminiGenerate, geminiGenerateStream];
