# Good first issues

Each item is small, self-contained and testable offline. Comment on the matching GitHub issue (or
open one with this text) before starting.

## 1. Mistral adapter

**Context:** Mistral's JS SDK returns OpenAI-like `usage` (`prompt_tokens`, `completion_tokens`).
**Do:** Add `src/providers/mistral.ts` with an `Endpoint` for `chat.complete` and `wrapMistral`
in `src/guard.ts`. Add a fake client to `tests/fixtures/fakes.ts`.
**Done when:** non-stream cost and a `block` budget are tested. No prices added unless sourced.

## 2. `guard.wrapOpenAI` for `chat.completions.parse`

**Context:** The OpenAI SDK's structured-output helper `parse()` is not wrapped.
**Do:** Add an endpoint with path `chat.completions.parse` reusing `openaiChat` logic.
**Done when:** a fake `parse` method is tracked in `tests/providers.test.ts`.

## 3. Rolling windows

**Context:** Windows are UTC calendar buckets. Some teams want "last 24 hours".
**Do:** Design note first (issue comment): how to store per-minute buckets and sum them in
`MemoryStore`/`RedisStore`. Then implement `window: "rolling-24h"` behind the same interface.
**Done when:** tests cover the boundary and reservations still work.

## 4. Per-budget currency check

**Context:** Budgets assume the guard currency.
**Do:** Validate at construction that bundled/override prices used by `downgrades` targets share
the guard currency, and throw a clear `PricingError` early.
**Done when:** a test configures an EUR price as a downgrade target and gets the error at startup.

## 5. CLI `--csv`

**Context:** Finance teams want spreadsheets.
**Do:** Add `--csv <group>` (`user|feature|model|provider`) to `src/cli-main.ts`. Escape cells and
neutralize spreadsheet formulas (cells starting with `=`, `+`, `-`, `@`).
**Done when:** CLI tests cover escaping and formula neutralization.

## 6. `status()` in the CLI

**Context:** The file store also holds window counters.
**Do:** Add `llm-cost-guard counters <file.json>` printing current, unexpired counters (sanitized
with `sanitizeForTerminal`).
**Done when:** tested with an expired and a live counter.

## 7. Batch tier multiplier

**Context:** Batch APIs are typically discounted per provider.
**Do:** Add an optional `batch_multiplier` to `ModelPrice` and a `batch?: boolean` flag on
`TrackRequest`, applied in `costFromUsage`.
**Done when:** unit tests in `tests/pricing.test.ts` cover it; pricing docs updated.

## 8. Postgres store example

**Context:** Many apps already run Postgres.
**Do:** Add `examples/postgres-store.ts` implementing `CostStore` with an atomic
`UPDATE ... SET value = value + $1 RETURNING value` (upsert). Documentation only; no new
dependency.
**Done when:** README links it and the SQL is reviewed.

## 9. Gemini `chats` helper

**Context:** `ai.chats.create(...).sendMessage()` is not wrapped.
**Do:** Investigate whether it routes through `models.generateContent` internally in
`@google/genai`; if not, add an adapter.
**Done when:** findings are written in the issue and, if needed, an adapter with tests is added.

## 10. Hook for exact input token counts

**Context:** Pre-call input estimates use about 4 characters per token.
**Do:** Add an option `countInputTokens?: (provider, params) => Promise<number | undefined>` used by
`plan()` when provided (so users can call the provider's token-count endpoint).
**Done when:** a test proves the counted value is used for the estimate.

## 11. `onCost` sampling for high-volume apps

**Context:** Some apps only want 1% of records stored.
**Do:** Add `recordSampleRate` (0..1) that skips `addRecord` for unsampled calls but always
updates counters.
**Done when:** tests show counters stay exact while records are sampled.

## 12. Pricing freshness warning

**Context:** Bundled prices age.
**Do:** Add `guard.pricingAge(model)` returning days since `as_of`, and mention in the README how
to alert when it exceeds a threshold.
**Done when:** unit test with a fixed clock.
