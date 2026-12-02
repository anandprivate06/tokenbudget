# Security policy

## Supported versions

Only the latest released minor version receives security fixes while the project is below 1.0.

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub's private vulnerability reporting
("Report a vulnerability" on the repository's Security tab). If that is unavailable, contact the
maintainer at hello@vexlari.tech.

Include a minimal reproduction, the version, and the impact. You can expect an acknowledgement
within 7 days. Please allow a fix to ship before disclosure.

## What we treat as security issues

- Ways to bypass a `block` or `downgrade` budget (for example through concurrency, unpriced
  models or crafted parameters).
- Leaking API keys, prompts or completions into records, logs or errors. The library never reads
  API keys and does not store prompts or completions.
- Terminal or log injection through ids printed by the report or CLI.
- The CLI reading or writing files other than the one named on the command line.

## Data handling

- No telemetry, no network calls of its own.
- Records contain token counts, model, cost and the `userId` / `feature` / `tags` you supply.
  Prefer pseudonymous ids; do not put secrets or personal data in tags.
- `FileStore` files are created with mode `0600`. Secure your Redis deployment (auth, TLS, network
  access) when using `RedisStore`.
- Budgets are a cost-control tool, not a billing system: estimates and published prices can be
  wrong. Keep provider-side spend limits enabled as a backstop.
