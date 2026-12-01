import type { Provider, Usage } from "../types.js";

/** Accumulates what a stream reveals about usage and generated text. */
export interface StreamCollector {
  onChunk(chunk: unknown): void;
  /** Usage reported by the provider, if it arrived. */
  usage(): Usage | undefined;
  /** Text generated so far (for estimating abandoned streams). */
  text(): string;
}

/** How to read and modify one SDK method's requests and responses. */
export interface Endpoint {
  provider: Provider;
  /** Dotted path of the method on the client, e.g. `chat.completions.create`. */
  path: string;
  /**
   * `promise`: method returns a promise of a response or (if `isStream`) of a stream.
   * `sync-stream`: method synchronously returns a stream helper (Anthropic `messages.stream`).
   */
  kind: "promise" | "sync-stream";
  getModel(params: Record<string, unknown>): string | undefined;
  withModel(params: Record<string, unknown>, model: string): Record<string, unknown>;
  maxOutputTokens(params: Record<string, unknown>): number | undefined;
  /** All prompt text, for estimating input tokens. */
  inputText(params: Record<string, unknown>): string;
  isStream(params: Record<string, unknown>): boolean;
  /** Adjusts params before sending (e.g. ask for usage in streams). */
  prepare?(
    params: Record<string, unknown>,
    options: { injectStreamUsage: boolean },
  ): Record<string, unknown>;
  usage(response: unknown): Usage | undefined;
  collector(): StreamCollector;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

// Binary payloads, identifiers and enum-like fields that do not reach the model as prompt text.
const SKIP_KEYS = new Set([
  "data",
  "image_url",
  "inlineData",
  "fileData",
  "id",
  "type",
  "role",
  "mimeType",
]);

/** Collects every string under the given keys (recursively), for token estimates. */
export function collectStrings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 20) return out;
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectStrings(v, out, depth + 1);
  } else if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      // Skip binary payloads and identifiers that do not reach the model as text.
      if (SKIP_KEYS.has(k)) continue;
      collectStrings(v, out, depth + 1);
    }
  }
  return out;
}

export function textOf(params: Record<string, unknown>, keys: string[]): string {
  const parts: string[] = [];
  for (const k of keys) if (params[k] !== undefined) collectStrings(params[k], parts);
  // Tool definitions also count as input.
  if (params.tools !== undefined) parts.push(JSON.stringify(params.tools));
  return parts.join("\n");
}

/**
 * Wraps an async-iterable stream so `onChunk` sees every item and `onDone` runs exactly once when
 * iteration finishes, fails or is abandoned. All other properties pass through to the original.
 */
export function observeStream<S extends object>(
  stream: S,
  onChunk: (chunk: unknown) => void,
  onDone: (completed: boolean) => Promise<void>,
): S {
  if (typeof (stream as Partial<AsyncIterable<unknown>>)[Symbol.asyncIterator] !== "function")
    return stream;
  let finished = false;
  const finish = async (completed: boolean) => {
    if (finished) return;
    finished = true;
    await onDone(completed);
  };
  return new Proxy(stream, {
    get(target, prop) {
      if (prop === Symbol.asyncIterator) {
        return () => {
          const it = (target as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          const wrapped: AsyncIterableIterator<unknown> = {
            async next() {
              let r: IteratorResult<unknown>;
              try {
                r = await it.next();
              } catch (err) {
                await finish(false);
                throw err;
              }
              if (r.done) await finish(true);
              else onChunk(r.value);
              return r;
            },
            async return(value?: unknown) {
              await finish(false);
              return it.return ? it.return(value) : { done: true, value };
            },
            async throw(err?: unknown) {
              await finish(false);
              if (it.throw) return it.throw(err);
              throw err;
            },
            [Symbol.asyncIterator]() {
              return wrapped;
            },
          };
          return wrapped;
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * Returns a proxy of `client` where the methods at the given dotted paths are replaced.
 * Everything else (other methods, properties) passes through untouched.
 */
export function replaceMethods<T extends object>(
  client: T,
  replacements: Record<
    string,
    (original: (...args: unknown[]) => unknown, self: object) => unknown
  >,
): T {
  const build = (target: object, prefix: string): object => {
    const cache = new Map<PropertyKey, unknown>();
    return new Proxy(target, {
      get(t, prop) {
        if (typeof prop !== "string") return Reflect.get(t, prop, t);
        const path = prefix ? `${prefix}.${prop}` : prop;
        const value = Reflect.get(t, prop, t);
        const replace = replacements[path];
        if (replace && typeof value === "function") {
          if (!cache.has(prop))
            cache.set(prop, replace(value as (...args: unknown[]) => unknown, t));
          return cache.get(prop);
        }
        const nested = Object.keys(replacements).some((p) => p.startsWith(`${path}.`));
        if (nested && isRecord(value)) {
          if (!cache.has(prop)) cache.set(prop, build(value, path));
          return cache.get(prop);
        }
        return typeof value === "function" ? value.bind(t) : value;
      },
    });
  };
  return build(client, "") as T;
}
