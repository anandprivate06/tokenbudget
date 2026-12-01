# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

### Added

- `CostGuard` with wrappers for the OpenAI (`chat.completions.create`, `responses.create`),
  Anthropic (`messages.create`, `beta.messages.create`, `messages.stream`) and Google Gemini
  (`models.generateContent`, `models.generateContentStream`) JS SDK clients, using structural
  typing (SDKs are optional peer dependencies). Usage is read from responses and from streams.
- Pricing tables as data in `pricing/*.json` (per 1M tokens, with `currency`, `source`, `as_of`),
  long-context tiers, cache read/write prices, `setPricing()` and per-guard overrides.
- Budgets per user, per feature or global, over request/hour/day/month windows, with `warn`,
  `block` (`BudgetExceededError` before the call) and `downgrade` actions.
- Atomic reservations: the pre-call estimate is reserved in each budget window and settled to
  the actual cost after the call (released on failure), so concurrent calls cannot all pass.
- Fail-closed handling of unpriced models while enforcing budgets (`unpricedModel` option).
- Stores: `MemoryStore`, `FileStore` (JSON, atomic writes), `RedisStore` (injected ioredis or
  node-redis client).
- Hooks: `onCost`, `onBudgetWarning`, `onBlocked`, `onDowngrade`, `onUnpricedModel`, `onError`.
- `report()` and `status()`; `llm-cost-guard report <file.json>` CLI with terminal-safe output.
