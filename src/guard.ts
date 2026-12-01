import { AsyncLocalStorage } from "node:async_hooks";
import { BudgetExceededError, PricingError } from "./errors.js";
import {
  type CostBreakdown,
  costFromUsage,
  estimateTokens,
  globalPricing,
  type ModelPrice,
  PricingRegistry,
  type ResolvedPrice,
} from "./pricing.js";
import { ANTHROPIC_ENDPOINTS, type AnthropicLike } from "./providers/anthropic.js";
import { type GeminiLike, GOOGLE_ENDPOINTS } from "./providers/google.js";
import { OPENAI_ENDPOINTS, type OpenAILike } from "./providers/openai.js";
import { type Endpoint, isRecord, observeStream, replaceMethods } from "./providers/shared.js";
import { buildReport, type CostReport } from "./report.js";
import { MemoryStore } from "./stores/memory.js";
import type {
  Budget,
  BudgetWindow,
  CallContext,
  CostRecord,
  CostStore,
  Provider,
  RecordFilter,
  Usage,
} from "./types.js";

/** A budget with defaults filled in. */
export type ResolvedBudget = Budget & { id: string; warnAt: number };

export interface BudgetWarningEvent {
  budget: ResolvedBudget;
  /** `pre`: a `warn` budget would be exceeded by this call. `post`: spend crossed `warnAt` or the limit. */
  phase: "pre" | "post";
  /** Spend in the window (after the call for `post`, before it for `pre`). */
  spent: number;
  limit: number;
  /** `spent / limit` (`post`) or `(spent + estimate) / limit` (`pre`). */
  fraction: number;
  exceeded: boolean;
  estimatedCost?: number;
  model: string;
  context: CallContext;
  currency: string;
}

export interface BlockedEvent {
  error: BudgetExceededError;
  context: CallContext;
}

export interface DowngradeEvent {
  from: string;
  to: string;
  budget: ResolvedBudget;
  context: CallContext;
}

export interface UnpricedModelEvent {
  provider: Provider;
  model: string;
}

export interface CostGuardOptions {
  /** Budgets to enforce. Default: none (costs are tracked only). */
  budgets?: Budget[];
  /** Where spend counters and records live. Default: a new `MemoryStore`. */
  store?: CostStore;
  /** Currency of budgets; prices in another currency are rejected. Default `USD`. */
  currency?: string;
  /** Price overrides for this guard (per 1M tokens), on top of `setPricing()` and bundled prices. */
  pricing?: Record<string, ModelPrice>;
  /** Cheaper model to use for each model when a `downgrade` budget triggers, e.g. `{ "gpt-6.1-sol": "gpt-6-luna" }`. */
  downgrades?: Record<string, string>;
  /** Output tokens assumed for the pre-call estimate when a request sets no max tokens. Default 1024. */
  defaultMaxOutputTokens?: number;
  /** Ask OpenAI chat streams for usage (`stream_options.include_usage`). Default `true`. */
  injectStreamUsage?: boolean;
  /** Clock, for tests. */
  now?: () => Date;
  onCost?: (record: CostRecord) => void | Promise<void>;
  onBudgetWarning?: (event: BudgetWarningEvent) => void | Promise<void>;
  onBlocked?: (event: BlockedEvent) => void | Promise<void>;
  onDowngrade?: (event: DowngradeEvent) => void | Promise<void>;
  onUnpricedModel?: (event: UnpricedModelEvent) => void | Promise<void>;
  /**
   * Errors from hooks, and from recording costs after a successful call. Without this handler,
   * hook errors are ignored and recording errors are thrown to the caller.
   */
  onError?: (error: unknown) => void;
}

export interface CheckRequest {
  model: string;
  provider?: Provider;
  /** Known input token count. If omitted, it is estimated from `inputText`. */
  inputTokens?: number;
  inputText?: string;
  maxOutputTokens?: number;
  context?: CallContext;
}

export interface CheckResult {
  /** Model to use (differs from the requested one after a downgrade). */
  model: string;
  estimatedCost: number;
  downgradedFrom?: string;
}

export interface TrackRequest {
  provider: Provider;
  model: string;
  usage: Usage;
  context?: CallContext;
  requestedModel?: string;
  estimated?: boolean;
  stream?: boolean;
}

export interface BudgetStatus {
  budget: ResolvedBudget;
  spent: number;
  limit: number;
  remaining: number;
}

const WINDOW_TTL: Record<Exclude<BudgetWindow, "request">, number> = {
  hour: 2 * 3600,
  day: 2 * 86400,
  month: 32 * 86400,
};

function bucket(window: Exclude<BudgetWindow, "request">, now: Date): string {
  const iso = now.toISOString();
  return window === "hour"
    ? iso.slice(0, 13)
    : window === "day"
      ? iso.slice(0, 10)
      : iso.slice(0, 7);
}

function resolveBudgets(budgets: Budget[]): ResolvedBudget[] {
  const ids = new Set<string>();
  return budgets.map((b) => {
    if (!["global", "user", "feature"].includes(b.scope))
      throw new TypeError(`Invalid budget scope: ${b.scope}`);
    if (!["request", "hour", "day", "month"].includes(b.window)) {
      throw new TypeError(`Invalid budget window: ${b.window}`);
    }
    if (!["warn", "block", "downgrade"].includes(b.action))
      throw new TypeError(`Invalid budget action: ${b.action}`);
    if (typeof b.limit !== "number" || !Number.isFinite(b.limit) || b.limit < 0) {
      throw new TypeError("Budget limit must be a non-negative number");
    }
    const warnAt = b.warnAt ?? 0.8;
    if (!(warnAt > 0 && warnAt <= 1)) throw new TypeError("Budget warnAt must be in (0, 1]");
    const id = b.id ?? `${b.scope}:${b.scope === "global" ? "*" : (b.match ?? "*")}:${b.window}`;
    if (ids.has(id)) throw new TypeError(`Duplicate budget id "${id}"; set a unique \`id\``);
    ids.add(id);
    return { ...b, id, warnAt };
  });
}

/**
 * Tracks the cost of LLM calls and enforces budgets.
 *
 * ```ts
 * const guard = new CostGuard({ budgets: [{ scope: "user", window: "day", limit: 0.5, action: "block" }] });
 * const openai = guard.wrapOpenAI(new OpenAI());
 * await guard.run({ userId: "u1", feature: "chat" }, () => openai.chat.completions.create({ ... }));
 * ```
 */
export class CostGuard {
  readonly store: CostStore;
  readonly currency: string;
  readonly pricing: PricingRegistry;
  private readonly budgets: ResolvedBudget[];
  private readonly downgrades: Record<string, string>;
  private readonly als = new AsyncLocalStorage<CallContext>();
  private readonly opts: CostGuardOptions;

  constructor(options: CostGuardOptions = {}) {
    this.opts = options;
    this.store = options.store ?? new MemoryStore();
    this.currency = options.currency ?? "USD";
    this.pricing = new PricingRegistry(globalPricing);
    if (options.pricing) this.pricing.set(options.pricing, { currency: this.currency });
    this.budgets = resolveBudgets(options.budgets ?? []);
    this.downgrades = { ...(options.downgrades ?? {}) };
  }

  /** Adds or replaces prices for this guard only (per 1M tokens, in the guard's currency by default). */
  setPricing(
    models: Record<string, ModelPrice>,
    meta: { currency?: string; source?: string; as_of?: string } = {},
  ): void {
    this.pricing.set(models, { currency: this.currency, ...meta });
  }

  /** The configured budgets, with ids and defaults filled in. */
  getBudgets(): readonly ResolvedBudget[] {
    return this.budgets;
  }

  /** Runs `fn` with `context` attached to every guarded call made inside it (async-safe). */
  run<T>(context: CallContext, fn: () => T): T {
    const parent = this.als.getStore();
    return this.als.run(mergeContext(parent, context), fn);
  }

  /** The context active in the current async scope, merged over `defaults`. */
  currentContext(defaults?: CallContext): CallContext {
    return mergeContext(defaults, this.als.getStore());
  }

  // ---------------------------------------------------------------- wrappers

  /** Wraps an `openai` client: `chat.completions.create` and `responses.create`. */
  wrapOpenAI<T extends OpenAILike>(client: T, context?: CallContext): T {
    return this.wrap(client, OPENAI_ENDPOINTS, context);
  }

  /** Wraps an `@anthropic-ai/sdk` client: `messages.create`, `beta.messages.create`, `messages.stream`. */
  wrapAnthropic<T extends AnthropicLike>(client: T, context?: CallContext): T {
    return this.wrap(client, ANTHROPIC_ENDPOINTS, context);
  }

  /** Wraps an `@google/genai` client: `models.generateContent` and `models.generateContentStream`. */
  wrapGemini<T extends GeminiLike>(client: T, context?: CallContext): T {
    return this.wrap(client, GOOGLE_ENDPOINTS, context);
  }

  /** Wraps any client with custom endpoint adapters (advanced; see `src/providers/shared.ts`). */
  wrap<T extends object>(client: T, endpoints: Endpoint[], context?: CallContext): T {
    const replacements: Record<
      string,
      (orig: (...a: unknown[]) => unknown, self: object) => unknown
    > = {};
    for (const ep of endpoints) {
      replacements[ep.path] = (orig, self) =>
        ep.kind === "sync-stream"
          ? this.syncStreamMethod(ep, orig, self, context)
          : this.promiseMethod(ep, orig, self, context);
    }
    return replaceMethods(client, replacements);
  }

  private promiseMethod(
    ep: Endpoint,
    orig: (...a: unknown[]) => unknown,
    self: object,
    defaults?: CallContext,
  ) {
    return async (params: unknown, ...rest: unknown[]): Promise<unknown> => {
      if (!isRecord(params)) return orig.call(self, params, ...rest);
      const context = this.currentContext(defaults);
      const requested = ep.getModel(params) ?? "unknown";
      const plan = await this.plan({
        provider: ep.provider,
        model: requested,
        inputText: ep.inputText(params),
        maxOutputTokens: ep.maxOutputTokens(params) ?? this.defaultMaxOutputTokens,
        context,
      });
      let p = plan.model !== requested ? ep.withModel(params, plan.model) : params;
      if (ep.prepare)
        p = ep.prepare(p, { injectStreamUsage: this.opts.injectStreamUsage !== false });
      const stream = ep.isStream(p);
      const res = await orig.call(self, p, ...rest);
      const meta = {
        provider: ep.provider,
        model: plan.model,
        context,
        stream,
        ...(plan.downgradedFrom ? { requestedModel: plan.downgradedFrom } : {}),
      };
      if (stream && isRecord(res)) {
        const col = ep.collector();
        return observeStream(
          res,
          (c) => col.onChunk(c),
          async () => {
            const usage = col.usage();
            await this.safeTrack({
              ...meta,
              usage: usage ?? {
                inputTokens: estimateTokens(ep.inputText(p)),
                outputTokens: estimateTokens(col.text()),
              },
              estimated: !usage,
            });
          },
        );
      }
      const usage = ep.usage(res);
      await this.safeTrack({
        ...meta,
        usage: usage ?? { inputTokens: estimateTokens(ep.inputText(p)), outputTokens: 0 },
        estimated: !usage,
      });
      return res;
    };
  }

  /**
   * Methods that return a stream synchronously (Anthropic `messages.stream`) cannot be checked
   * before the call; their cost is still recorded. Call `guard.check()` first to enforce budgets.
   */
  private syncStreamMethod(
    ep: Endpoint,
    orig: (...a: unknown[]) => unknown,
    self: object,
    defaults?: CallContext,
  ) {
    return (params: unknown, ...rest: unknown[]): unknown => {
      const res = orig.call(self, params, ...rest);
      if (!isRecord(params) || !isRecord(res)) return res;
      const context = this.currentContext(defaults);
      const model = ep.getModel(params) ?? "unknown";
      let done = false;
      const finish = (usage: Usage | undefined, text = "") => {
        if (done) return Promise.resolve();
        done = true;
        return this.safeTrack({
          provider: ep.provider,
          model,
          context,
          stream: true,
          usage: usage ?? {
            inputTokens: estimateTokens(ep.inputText(params)),
            outputTokens: estimateTokens(text),
          },
          estimated: !usage,
        });
      };
      const on = res.on;
      if (typeof on === "function") {
        const background = (p: Promise<void>) =>
          p.catch((err: unknown) => {
            if (this.opts.onError) this.opts.onError(err);
            else
              process.emitWarning(`llm-cost-guard: failed to record stream cost: ${String(err)}`);
          });
        on.call(res, "finalMessage", (msg: unknown) => void background(finish(ep.usage(msg))));
        on.call(res, "error", () => void background(finish(undefined)));
        on.call(res, "abort", () => void background(finish(undefined)));
        return res;
      }
      const col = ep.collector();
      return observeStream(
        res,
        (c) => col.onChunk(c),
        () => finish(col.usage(), col.text()),
      );
    };
  }

  private get defaultMaxOutputTokens(): number {
    return this.opts.defaultMaxOutputTokens ?? 1024;
  }

  // ---------------------------------------------------------------- budgets

  private priceFor(model: string): ResolvedPrice | undefined {
    const price = this.pricing.get(model);
    if (price && price.currency !== this.currency) {
      throw new PricingError(
        `Price for "${model}" is in ${price.currency} but the guard uses ${this.currency}`,
      );
    }
    return price;
  }

  /** Estimated cost of a request before it is sent (input estimate + max output tokens). */
  estimate(model: string, inputTokens: number, maxOutputTokens: number): CostBreakdown {
    return costFromUsage(
      this.priceFor(model),
      { inputTokens, outputTokens: maxOutputTokens },
      this.currency,
    );
  }

  private applies(b: ResolvedBudget, ctx: CallContext): string | undefined {
    if (b.scope === "global") return "*";
    const subject = b.scope === "user" ? ctx.userId : ctx.feature;
    if (subject === undefined) return undefined;
    if (b.match !== undefined && b.match !== subject) return undefined;
    return subject;
  }

  private counterKey(
    b: ResolvedBudget,
    subject: string,
    now: Date,
  ): { key: string; ttl: number } | undefined {
    if (b.window === "request") return undefined;
    return {
      key: `budget:${encodeURIComponent(b.id)}:${encodeURIComponent(subject)}:${bucket(b.window, now)}`,
      ttl: WINDOW_TTL[b.window],
    };
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /**
   * Checks budgets for a request you are about to send, applying `downgrade` and `warn` budgets.
   * @throws {BudgetExceededError} when a `block` budget (or a `downgrade` budget with no cheaper
   * model left) would be exceeded.
   */
  check(req: CheckRequest): Promise<CheckResult> {
    return this.plan({
      provider: req.provider ?? "unknown",
      model: req.model,
      ...(req.inputTokens !== undefined ? { inputTokens: req.inputTokens } : {}),
      inputText: req.inputText ?? "",
      maxOutputTokens: req.maxOutputTokens ?? this.defaultMaxOutputTokens,
      context: this.currentContext(req.context),
    });
  }

  private async plan(req: {
    provider: Provider;
    model: string;
    inputTokens?: number;
    inputText: string;
    maxOutputTokens: number;
    context: CallContext;
  }): Promise<CheckResult> {
    const ctx = req.context;
    const inputTokens = req.inputTokens ?? estimateTokens(req.inputText);
    const now = this.now();
    const applicable: { b: ResolvedBudget; subject: string; spent: number }[] = [];
    for (const b of this.budgets) {
      const subject = this.applies(b, ctx);
      if (subject === undefined) continue;
      const k = this.counterKey(b, subject, now);
      applicable.push({ b, subject, spent: k ? await this.store.get(k.key) : 0 });
    }

    let model = req.model;
    const tried = new Set([model]);
    for (;;) {
      const est = this.estimate(model, inputTokens, req.maxOutputTokens).cost;
      const over = applicable.filter((a) => a.spent + est > a.b.limit);
      if (over.length === 0) return this.planResult(model, est, req.model);

      // 1. Try a cheaper model.
      let switched = false;
      for (const a of over) {
        if (a.b.action !== "downgrade") continue;
        const target = a.b.downgradeTo ?? this.downgrades[model];
        if (target && !tried.has(target)) {
          this.emit(this.opts.onDowngrade, { from: model, to: target, budget: a.b, context: ctx });
          tried.add(target);
          model = target;
          switched = true;
          break;
        }
      }
      if (switched) continue;

      // 2. Block.
      const blocking = over.find((a) => a.b.action === "block" || a.b.action === "downgrade");
      if (blocking) {
        const error = new BudgetExceededError({
          budgetId: blocking.b.id,
          scope: blocking.b.scope,
          window: blocking.b.window,
          limit: blocking.b.limit,
          spent: blocking.spent,
          estimatedCost: est,
          currency: this.currency,
          model,
          ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}),
          ...(ctx.feature !== undefined ? { feature: ctx.feature } : {}),
        });
        this.emit(this.opts.onBlocked, { error, context: ctx });
        throw error;
      }

      // 3. Only warnings left.
      for (const a of over) {
        this.emit(this.opts.onBudgetWarning, {
          budget: a.b,
          phase: "pre",
          spent: a.spent,
          limit: a.b.limit,
          fraction: a.b.limit > 0 ? (a.spent + est) / a.b.limit : Number.POSITIVE_INFINITY,
          exceeded: true,
          estimatedCost: est,
          model,
          context: ctx,
          currency: this.currency,
        });
      }
      return this.planResult(model, est, req.model);
    }
  }

  private planResult(model: string, estimatedCost: number, requested: string): CheckResult {
    return model === requested
      ? { model, estimatedCost }
      : { model, estimatedCost, downgradedFrom: requested };
  }

  /** Current spend and remaining allowance for every budget that applies to `context`. */
  async status(context?: CallContext): Promise<BudgetStatus[]> {
    const ctx = this.currentContext(context);
    const now = this.now();
    const out: BudgetStatus[] = [];
    for (const b of this.budgets) {
      const subject = this.applies(b, ctx);
      if (subject === undefined) continue;
      const k = this.counterKey(b, subject, now);
      const spent = k ? await this.store.get(k.key) : 0;
      out.push({ budget: b, spent, limit: b.limit, remaining: Math.max(0, b.limit - spent) });
    }
    return out;
  }

  // ---------------------------------------------------------------- recording

  /** Computes the cost of `usage` for `model` without recording anything. */
  cost(model: string, usage: Usage): CostBreakdown {
    return costFromUsage(this.priceFor(model), usage, this.currency);
  }

  /**
   * Records a finished call: stores a `CostRecord`, updates budget counters, fires `onCost` and
   * post-call `onBudgetWarning`. Wrappers call this for you; use it directly for other providers.
   */
  async track(req: TrackRequest): Promise<CostRecord> {
    const ctx = this.currentContext(req.context);
    const price = this.priceFor(req.model);
    if (!price) this.emit(this.opts.onUnpricedModel, { provider: req.provider, model: req.model });
    const { cost, priced } = costFromUsage(price, req.usage, this.currency);
    const now = this.now();
    const record: CostRecord = {
      timestamp: now.toISOString(),
      provider: req.provider,
      model: req.model,
      ...(req.requestedModel !== undefined && req.requestedModel !== req.model
        ? { requestedModel: req.requestedModel }
        : {}),
      ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}),
      ...(ctx.feature !== undefined ? { feature: ctx.feature } : {}),
      ...(ctx.tags !== undefined ? { tags: ctx.tags } : {}),
      inputTokens: req.usage.inputTokens,
      outputTokens: req.usage.outputTokens,
      cacheReadTokens: req.usage.cacheReadTokens ?? 0,
      cacheWriteTokens: (req.usage.cacheWriteTokens ?? 0) + (req.usage.cacheWrite1hTokens ?? 0),
      cost,
      currency: this.currency,
      priced,
      estimated: req.estimated ?? false,
      stream: req.stream ?? false,
    };
    await this.store.addRecord(record);

    for (const b of this.budgets) {
      const subject = this.applies(b, ctx);
      if (subject === undefined) continue;
      const k = this.counterKey(b, subject, now);
      let total: number;
      let prev: number;
      if (k) {
        if (cost === 0) continue;
        total = await this.store.increment(k.key, cost, k.ttl);
        prev = total - cost;
      } else {
        total = cost; // request window
        prev = 0;
      }
      const threshold = b.warnAt * b.limit;
      const crossedWarn = prev < threshold && total >= threshold && b.warnAt < 1;
      const crossedLimit = prev <= b.limit && total > b.limit;
      if (crossedWarn || crossedLimit) {
        this.emit(this.opts.onBudgetWarning, {
          budget: b,
          phase: "post",
          spent: total,
          limit: b.limit,
          fraction: b.limit > 0 ? total / b.limit : Number.POSITIVE_INFINITY,
          exceeded: total > b.limit,
          model: req.model,
          context: ctx,
          currency: this.currency,
        });
      }
    }
    this.emit(this.opts.onCost, record);
    return record;
  }

  private async safeTrack(req: TrackRequest): Promise<void> {
    try {
      await this.track(req);
    } catch (err) {
      if (this.opts.onError) this.opts.onError(err);
      else throw err;
    }
  }

  private emit<E>(hook: ((e: E) => void | Promise<void>) | undefined, event: E): void {
    if (!hook) return;
    try {
      const r = hook(event);
      if (r && typeof (r as Promise<void>).catch === "function") {
        (r as Promise<void>).catch((err: unknown) => this.opts.onError?.(err));
      }
    } catch (err) {
      this.opts.onError?.(err);
    }
  }

  // ---------------------------------------------------------------- reporting

  /** Summary of recorded costs by user, feature, model and provider. */
  async report(filter?: RecordFilter): Promise<CostReport> {
    return buildReport(await this.store.listRecords(filter), this.currency);
  }
}

function mergeContext(a?: CallContext, b?: CallContext): CallContext {
  if (!a) return b ? { ...b } : {};
  if (!b) return { ...a };
  const tags = a.tags || b.tags ? { ...a.tags, ...b.tags } : undefined;
  return { ...a, ...b, ...(tags ? { tags } : {}) };
}

/** Shorthand for `new CostGuard(options)`. */
export function createCostGuard(options?: CostGuardOptions): CostGuard {
  return new CostGuard(options);
}
