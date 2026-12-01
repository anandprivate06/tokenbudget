# llm-cost-guard

**Drop-in budget and cost control for OpenAI, Anthropic and Google Gemini API calls in Node.js.**

Wrap your existing SDK client, attribute calls to a user and a feature, and get per-call cost
records, per-user / per-feature / global budgets that warn, block or downgrade to a cheaper model,
and a cost report.

> Package name: `@anandprivate06/llm-cost-guard` (the unscoped name `llm-cost-guard` is already
> taken on npm). Availability of the scoped name is **[to verify before publishing]**. The CLI
> command is `llm-cost-guard`.

## Why

LLM spend is easy to lose track of: one heavy user, a retry loop, or a feature that quietly
switched to a larger model can multiply a bill. Provider dashboards show totals after the fact;
they do not know your users or features, and they cannot stop a call before it is sent.

`llm-cost-guard` runs in your process, around the SDK calls you already make:

- **Track**: every call becomes a `CostRecord` (tokens, cache tokens, cost, user, feature, model).
- **Budget**: limits per user, per feature or globally, per request / hour / day / month.
- **Act**: `warn` (hook), `block` (typed `BudgetExceededError` *before* the request is sent), or
  `downgrade` (switch to a cheaper model you configured).
- **Report**: totals by user, feature, model and provider, in code or from the CLI.

No SDK is required at runtime (wrappers use structural typing), no runtime dependencies, no
telemetry, no network calls of its own.

## Install

```sh
npm install @anandprivate06/llm-cost-guard
```

Requires Node.js 20 or later. ESM only. Works with the official `openai`, `@anthropic-ai/sdk`
and `@google/genai` clients (optional peer dependencies; install the ones you use).

## 60-second quickstart

```ts
import OpenAI from "openai";
import { BudgetExceededError, CostGuard, FileStore } from "@anandprivate06/llm-cost-guard";

const guard = new CostGuard({
  store: new FileStore("./llm-costs.json"), // default is in-memory
  budgets: [
    { scope: "user", window: "day", limit: 0.5, action: "block" },          // $0.50 per user per day
    { scope: "feature", match: "summarize", window: "hour", limit: 2, action: "downgrade" },
    { scope: "global", window: "month", limit: 500, action: "warn", warnAt: 0.8 },
  ],
  downgrades: { "gpt-6.1-sol": "gpt-6-luna" },
  onBudgetWarning: (e) => console.warn(`budget ${e.budget.id} at ${(e.fraction * 100).toFixed(0)}%`),
});

const openai = guard.wrapOpenAI(new OpenAI()); // same API, same types

try {
  const completion = await guard.run({ userId: "user_123", feature: "summarize" }, () =>
    openai.chat.completions.create({
      model: "gpt-6.1-sol",
      max_completion_tokens: 500, // used for the pre-call estimate
      messages: [{ role: "user", content: "Summarize this ticket..." }],
    }),
  );
  console.log(completion.choices[0].message.content);
} catch (err) {
  if (err instanceof BudgetExceededError) {
    console.log(`Blocked: ${err.budgetId}, spent ${err.spent} of ${err.limit} ${err.currency}`);
  } else throw err;
}

console.log(await guard.report()); // totals by user / feature / model / provider
```

```sh
npx llm-cost-guard report ./llm-costs.json --since 2026-12-01
```

## How it works

1. **Before the call**, the guard estimates the cost: input tokens are estimated from the prompt
   text (about 4 characters per token; see Limitations) and output tokens are taken from
   `max_tokens` / `max_completion_tokens` / `max_output_tokens` / `maxOutputTokens` (or
   `defaultMaxOutputTokens`, 1024, if the request sets none). The estimate is **reserved**
   atomically in every windowed budget that applies (an `INCRBYFLOAT`-style increment), and if
   the new total exceeds a limit the budget's action runs and the reservation is rolled back.
   Because concurrent calls see each other's reservations, parallel requests cannot all pass
   against the same remaining allowance.
2. **After the call**, it reads the real token usage from the response (or the stream's final
   usage), computes the cost from the pricing table, stores a record, replaces the reservation
   with the actual cost in each budget's window counter (a failed call releases it), and fires `onCost` and, when a threshold is crossed, `onBudgetWarning`.

### Budgets

```ts
interface Budget {
  id?: string;                         // default `${scope}:${match ?? "*"}:${window}`
  scope: "global" | "user" | "feature";
  match?: string;                      // only this user id / feature; omit = each one separately
  window: "request" | "hour" | "day" | "month"; // UTC calendar windows
  limit: number;                       // in the pricing currency (USD by default)
  action: "warn" | "block" | "downgrade";
  downgradeTo?: string;                // otherwise the guard's `downgrades` map is used
  warnAt?: number;                     // fraction of limit for a post-call warning, default 0.8
}
```

- `block`: throws `BudgetExceededError` (with `budgetId`, `scope`, `window`, `limit`, `spent`,
  `estimatedCost`, `model`, `userId`, `feature`, `code: "BUDGET_EXCEEDED"`) and fires `onBlocked`.
  The request is never sent.
- `downgrade`: replaces the request's model with `downgradeTo` or `downgrades[model]` and checks
  again (chains like A → B → C work; cycles are detected). If no cheaper model is left, the call is
  blocked. The record keeps `requestedModel`.
- `warn`: fires `onBudgetWarning` with `phase: "pre"` and lets the call through.
- `user` / `feature` budgets apply only when the call has a `userId` / `feature`.
- **Unpriced models fail closed**: while a `block` or `downgrade` budget applies, a model with no
  price is downgraded to a priced model if one is configured, and otherwise blocked
  (`BudgetExceededError` with `reason: "unpriced_model"`). Set `unpricedModel: "allow"` to send
  such calls with an estimated cost of 0 instead. With only `warn` budgets, they are allowed.

### Attributing calls

```ts
// Per scope (AsyncLocalStorage, safe across awaits and concurrent requests):
await guard.run({ userId, feature: "chat", tags: { tenant: "acme" } }, () => handler());

// Or per wrapped client (cheap; wrap per request if you like):
const client = guard.wrapAnthropic(anthropic, { userId, feature: "chat" });
```

`guard.run` values override the wrapper's defaults; nested `run` calls merge.

## Supported SDK methods

| Provider | Wrapper | Methods | Streaming usage |
| --- | --- | --- | --- |
| OpenAI (`openai`) | `wrapOpenAI` | `chat.completions.create`, `responses.create` | Chat: final chunk with `stream_options.include_usage` (injected automatically, see below). Responses: `response.completed` event. |
| Anthropic (`@anthropic-ai/sdk`) | `wrapAnthropic` | `messages.create`, `beta.messages.create`, `messages.stream` | `message_start` + `message_delta` events; `finalMessage` for `messages.stream()` |
| Google (`@google/genai`) | `wrapGemini` | `models.generateContent`, `models.generateContentStream` | last chunk's `usageMetadata` |

Token accounting: OpenAI cached prompt tokens are priced as `cache_read`; Anthropic
`cache_read_input_tokens` and 5-minute / 1-hour cache writes are priced separately; Gemini
`cachedContentTokenCount` is priced as `cache_read` and thinking tokens as output.

Other providers: reserve with `check()` before the call and settle with `track()` after it (or
`release()` if you do not make the call), or write an `Endpoint` adapter and use
`guard.wrap(client, [endpoint])`:

```ts
const { model, reservation } = await guard.check({ model: "my-model", inputTokens: 1200, maxOutputTokens: 500 });
try {
  const res = await callMyProvider(model);
  await guard.track({ provider: "my-provider", model, usage: res.usage, reservation });
} catch (err) {
  await guard.release(reservation);
  throw err;
}
```

## Pricing

Prices live in [`pricing/*.json`](pricing/) as data (per 1M tokens, with `currency`, `source` and
`as_of`). A few current models per provider are included, copied from the providers' official
pricing pages on the `as_of` date.

> **Prices change. Verify them against the `source` URL before relying on them**, and override
> them for your negotiated rates, batch tiers, regions or models that are not listed.

```ts
import { setPricing } from "@anandprivate06/llm-cost-guard";

// Process-wide override or addition (per 1M tokens):
setPricing({ "my-fine-tune": { input: 3, output: 12 } }, { source: "contract 2026-11", as_of: "2026-11-15" });

// Per guard:
guard.setPricing({ "gpt-6-luna": { input: 0.1, output: 0.5, cache_read: 0.01 } });

// Or in the constructor: new CostGuard({ pricing: { ... } })
```

Lookup order: guard overrides → `setPricing` → bundled tables. Dated snapshots
(`model-2026-01-01`, `model-20260101`, `model-002`) fall back to their base model's price. Models
without a price are recorded with `priced: false` and cost 0, and fire `onUnpricedModel`.
`long_context` entries handle prompt-length price tiers. See [pricing/README.md](pricing/README.md).

## Storage

| Store | Use for | Notes |
| --- | --- | --- |
| `MemoryStore` (default) | tests, single short-lived processes | lost on exit |
| `FileStore(path)` | scripts, CLIs, a single server process | JSON file, atomic writes, mode 0600; not for multiple processes |
| `RedisStore({ client })` | several processes / servers | you pass a connected `ioredis` or `node-redis` client; counters use `INCRBYFLOAT` |

```ts
import Redis from "ioredis";
const guard = new CostGuard({ store: new RedisStore({ client: new Redis(process.env.REDIS_URL) }) });
```

Custom stores implement four async methods: `increment(key, amount, ttlSeconds)`, `get(key)`,
`addRecord(record)` and `listRecords({ since, until })`.

## Events

| Option | When |
| --- | --- |
| `onCost(record)` | after every recorded call |
| `onBudgetWarning(event)` | `phase: "pre"`: a `warn` budget would be exceeded; `phase: "post"`: spend crossed `warnAt` or the limit |
| `onBlocked({ error, context })` | right before `BudgetExceededError` is thrown |
| `onDowngrade({ from, to, budget, context })` | when a model is swapped |
| `onUnpricedModel({ provider, model })` | a call used a model with no price |
| `onError(error)` | a hook threw, or recording failed after a successful call |

Hooks may be async; their errors never break your call. Without `onError`, a failure to *record*
a successful call (for example, Redis down) is thrown to the caller so that it is not silently lost.

## Reports and CLI

```ts
const r = await guard.report({ since: new Date("2026-12-01") });
// { currency, total, calls, unpricedCalls, estimatedCalls, downgradedCalls, from, to,
//   byUser, byFeature, byModel, byProvider }  (rows sorted by cost)
const status = await guard.status({ userId: "user_123" }); // spent / remaining per budget
```

```sh
llm-cost-guard report <store.json> [--since <iso>] [--until <iso>] [--top <n>] [--json]
```

## API summary

- `new CostGuard(options)` / `createCostGuard(options)`
- `guard.wrapOpenAI(client, ctx?)`, `guard.wrapAnthropic(client, ctx?)`, `guard.wrapGemini(client, ctx?)`, `guard.wrap(client, endpoints, ctx?)`
- `guard.run(ctx, fn)`, `guard.check(req)`, `guard.track(req)`, `guard.release(reservation)`, `guard.cost(model, usage)`, `guard.estimate(model, inputTokens, maxOutputTokens)`
- `guard.report(filter?)`, `guard.status(ctx?)`, `guard.setPricing(models, meta?)`, `guard.getBudgets()`
- `setPricing`, `loadPricingFile`, `validatePricingTable`, `costFromUsage`, `estimateTokens`, `bundledPricing`
- `MemoryStore`, `FileStore`, `readFileStore`, `RedisStore`
- `buildReport`, `formatReport`, `sanitizeForTerminal`, `terminalSafeJson`
- Errors: `BudgetExceededError`, `PricingError`

## Data handling and security

- No telemetry and no network calls of its own. API keys stay in your SDK client; the guard never
  reads them.
- Records contain token counts, model names, cost, and the `userId` / `feature` / `tags` you pass.
  They do **not** contain prompts or completions. Avoid putting personal data in ids or tags, or
  use pseudonymous ids.
- `FileStore` writes with file mode `0600`. Protect the Redis instance you use.
- The report table and the CLI escape control characters, C1 codes and bidi overrides in ids
  read from records, so a malicious user id cannot inject terminal escape sequences.

## Limitations

- **Pre-call estimates are approximate.** Input tokens are estimated from text length, images and
  files are not counted, and output is assumed to be the max-tokens setting. Blocking is therefore
  conservative for output and approximate for input. For exact input counts, call your provider's
  token-counting endpoint and pass `inputTokens` to `guard.check()`.
- Reservations hold the *estimate*. A call whose actual cost is higher than its estimate (for
  example, input underestimated by the text heuristic) can still push a window past its limit;
  later calls are then blocked. A `check()` reservation that is never tracked or released stays
  counted until its window ends.
- Anthropic `messages.stream()` returns synchronously, so it cannot be blocked before the call; its
  cost is still recorded. Use `messages.create({ stream: true })` or `guard.check()` first.
- Wrapped methods return plain promises: SDK helpers on the returned promise such as
  `.withResponse()` / `.asResponse()` are not available on wrapped calls.
- With injected `include_usage`, OpenAI chat streams end with a chunk whose `choices` is empty.
  Make sure your loop handles that, or set `injectStreamUsage: false` (usage is then estimated).
- Usage is recorded when a stream is iterated to the end (or abandoned, as an estimate). Streams
  consumed through `tee()` / `toReadableStream()` are not tracked.
- Failed calls are not recorded, even if the provider billed part of them.
- Only flat per-token prices: batch discounts, regional uplifts, server-tool fees (web search),
  cache storage and per-image prices are not modelled. Add a margin to your limits.
- Budgets use a single currency; prices in another currency are rejected.
- `FileStore` is single-process. Windows are UTC calendar windows, not rolling windows.

## Roadmap

- Exact input-token counting hooks (provider token-count endpoints).
- More providers (Mistral, Bedrock, Vertex, OpenAI-compatible servers) and the Vercel AI SDK.
- Rolling windows and per-tenant budget overrides.
- Batch-tier and data-residency multipliers in pricing data.
- Prometheus / OpenTelemetry exporters.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/good-first-issues.md](docs/good-first-issues.md).
Pricing updates are welcome: change the numbers **and** `as_of`, and link the source.

## License

[Apache-2.0](LICENSE) © 2026 Anand Mishra
