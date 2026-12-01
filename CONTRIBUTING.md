# Contributing to llm-cost-guard

Thanks for helping! Useful contributions include bug reports with a provider `usage` object,
pricing updates with a source link, new provider adapters, and stores.

## Development setup

Requires Node.js 20 or later.

```sh
npm ci            # install exact dependencies from the lockfile
npm run lint      # biome (format + lint)
npm run typecheck # tsc --noEmit, strict
npm test          # vitest; offline, uses fake SDK clients, no API keys
npm run build     # compile to dist/
```

`npm run lint:fix` applies formatting and safe fixes. If `npm install` crashes while resolving
peer dependencies, the repository's `.npmrc` sets `legacy-peer-deps=true` as a workaround.

## Project layout

| Path | What lives there |
| --- | --- |
| `src/guard.ts` | `CostGuard`: wrapping, budget planning and reservations, recording, hooks |
| `src/providers/*.ts` | One `Endpoint` adapter per SDK method (usage parsing, params, streams) |
| `src/pricing.ts` | Pricing registry, validation, cost formula, token estimate |
| `src/stores/*.ts` | Memory, file and Redis stores |
| `src/report.ts`, `src/cli-main.ts` | Reports and the CLI |
| `pricing/*.json` | Bundled price data (see `pricing/README.md`) |
| `tests/fixtures/fakes.ts` | Fake SDK clients and recorded response shapes |
| `examples/` | Usage examples (need the real SDKs; not type-checked in CI) |

## Updating prices

1. Edit the model in `pricing/<provider>.json` using the provider's official pricing page.
2. Update `as_of` for the file and keep `source` pointing to the official page.
3. In the pull request, link the page and quote the relevant rows. Never add prices you cannot
   source.

## Adding a provider or SDK method

Write an `Endpoint` (see `src/providers/shared.ts`) that reads the model, max output tokens, prompt
text and usage, add a fake client and fixtures to `tests/fixtures/fakes.ts`, and test
non-streaming, streaming and budget behaviour.

## Guidelines

- No runtime dependencies without discussion; SDKs stay optional peer dependencies.
- Tests must run offline. Never commit API keys.
- Budget enforcement must stay atomic: use `store.increment` and its returned value, not
  read-then-write.
- Use [Conventional Commits](https://www.conventionalcommits.org/) and update `CHANGELOG.md`.

By contributing you agree that your contributions are licensed under Apache-2.0 and that you
follow the [Code of Conduct](CODE_OF_CONDUCT.md).
