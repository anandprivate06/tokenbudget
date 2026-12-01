# Pricing data

Per-model prices in **currency units per 1,000,000 tokens**, one file per provider. Every file has
a `source` URL and an `as_of` date. These tables are a convenience snapshot, not an authority:

> **Prices change. Verify against the source before relying on these numbers**, and override them
> with `setPricing()` or `guard.setPricing()` for your negotiated rates, regions or batch tiers.

Only a few models per provider are included, copied from the official pricing pages on the
`as_of` date. Models that are missing are reported as unpriced (`priced: false`, cost 0) until
you add them.

## Format

```json
{
  "currency": "USD",
  "source": "https://example.com/pricing",
  "as_of": "2026-12-01",
  "models": {
    "model-id": {
      "input": 1.0,
      "output": 5.0,
      "cache_read": 0.1,
      "cache_write": 1.25,
      "cache_write_1h": 2.0,
      "long_context": { "above_input_tokens": 200000, "input": 2.0, "output": 7.5 }
    }
  }
}
```

- `input` / `output` (required): price per 1M uncached input and output tokens.
- `cache_read`: price per 1M cached input tokens read. Defaults to `input` if absent.
- `cache_write`: price per 1M tokens written to a prompt cache (Anthropic 5-minute cache).
  Defaults to `input`.
- `cache_write_1h`: Anthropic 1-hour cache writes. Defaults to `cache_write`.
- `long_context`: alternate prices used when the request's total prompt tokens (uncached +
  cache reads + cache writes) exceed `above_input_tokens`. Missing fields inherit the base price.

To contribute an update, change the numbers **and** the `as_of` date, and link the source in your
pull request.
