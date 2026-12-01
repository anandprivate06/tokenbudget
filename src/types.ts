export type Provider = "openai" | "anthropic" | "google" | (string & {});

/** Token usage normalized across providers. All counts are disjoint. */
export interface Usage {
  /** Uncached input tokens (excludes cache reads and cache writes). */
  inputTokens: number;
  /** Output tokens, including reasoning/thinking tokens. */
  outputTokens: number;
  /** Input tokens served from a prompt cache. */
  cacheReadTokens?: number;
  /** Input tokens written to a prompt cache (Anthropic 5-minute cache, or unspecified). */
  cacheWriteTokens?: number;
  /** Input tokens written to Anthropic's 1-hour cache. */
  cacheWrite1hTokens?: number;
}

/** Who/what a call is attributed to. */
export interface CallContext {
  userId?: string;
  feature?: string;
  /** Free-form tags copied onto the cost record. Do not put secrets or personal data here. */
  tags?: Record<string, string>;
}

export interface CostRecord {
  /** ISO-8601 timestamp of when the call finished. */
  timestamp: string;
  provider: Provider;
  /** Model the request was sent with (after any downgrade). */
  model: string;
  /** Model the caller asked for, when it was downgraded. */
  requestedModel?: string;
  userId?: string;
  feature?: string;
  tags?: Record<string, string>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  currency: string;
  /** `false` when no price was configured for the model (cost is then 0). */
  priced: boolean;
  /** `true` when usage was estimated (e.g. a stream was abandoned before usage arrived). */
  estimated: boolean;
  stream: boolean;
}

export type BudgetScope = "global" | "user" | "feature";
export type BudgetWindow = "request" | "hour" | "day" | "month";
export type BudgetAction = "warn" | "block" | "downgrade";

export interface Budget {
  /** Stable identifier, used in storage keys and events. Defaults to `${scope}:${match ?? "*"}:${window}`. */
  id?: string;
  /** `global`: all calls. `user` / `feature`: per `CallContext.userId` / `feature`. */
  scope: BudgetScope;
  /**
   * Only apply to this user id / feature name. Omit to give every user (or feature) its own
   * separate allowance of `limit`. Ignored for `global`.
   */
  match?: string;
  /** `request`: a cap per call. `hour` / `day` / `month`: UTC calendar windows. */
  window: BudgetWindow;
  /** Limit in the pricing currency (e.g. USD). */
  limit: number;
  /**
   * `warn`: emit `onBudgetWarning` and continue. `block`: throw `BudgetExceededError` before the
   * call. `downgrade`: switch to a cheaper model (see `downgradeTo` / `downgrades`); if none is
   * left, the call is blocked.
   */
  action: BudgetAction;
  /** Model to switch to for `downgrade`. Defaults to the guard's `downgrades` map. */
  downgradeTo?: string;
  /** Fraction of `limit` at which `onBudgetWarning` fires after a call. Default 0.8. Set 1 to disable. */
  warnAt?: number;
}

/** Storage for spend counters and cost records. Implementations must be safe for concurrent use. */
export interface CostStore {
  /** Adds `amount` to counter `key` and resolves to the new total. `ttlSeconds` is an expiry hint. */
  increment(key: string, amount: number, ttlSeconds: number): Promise<number>;
  /** Current value of counter `key` (0 if missing or expired). */
  get(key: string): Promise<number>;
  addRecord(record: CostRecord): Promise<void>;
  listRecords(filter?: RecordFilter): Promise<CostRecord[]>;
}

export interface RecordFilter {
  since?: Date;
  until?: Date;
}
