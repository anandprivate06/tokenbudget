import type { BudgetScope, BudgetWindow } from "./types.js";

export interface BudgetExceededDetails {
  budgetId: string;
  scope: BudgetScope;
  window: BudgetWindow;
  limit: number;
  /** Spend already recorded in the current window. */
  spent: number;
  /** Pre-call cost estimate for the blocked request. */
  estimatedCost: number;
  currency: string;
  model: string;
  userId?: string;
  feature?: string;
}

/** Thrown before a request is sent when a `block` (or exhausted `downgrade`) budget would be exceeded. */
export class BudgetExceededError extends Error implements BudgetExceededDetails {
  override readonly name = "BudgetExceededError";
  readonly code = "BUDGET_EXCEEDED";
  readonly budgetId: string;
  readonly scope: BudgetScope;
  readonly window: BudgetWindow;
  readonly limit: number;
  readonly spent: number;
  readonly estimatedCost: number;
  readonly currency: string;
  readonly model: string;
  readonly userId?: string;
  readonly feature?: string;

  constructor(d: BudgetExceededDetails) {
    const who =
      d.scope === "user"
        ? ` for user ${d.userId}`
        : d.scope === "feature"
          ? ` for feature ${d.feature}`
          : "";
    super(
      `Budget "${d.budgetId}"${who} would be exceeded: spent ${d.spent.toFixed(6)} + estimated ${d.estimatedCost.toFixed(6)} > limit ${d.limit} ${d.currency} (${d.window})`,
    );
    this.budgetId = d.budgetId;
    this.scope = d.scope;
    this.window = d.window;
    this.limit = d.limit;
    this.spent = d.spent;
    this.estimatedCost = d.estimatedCost;
    this.currency = d.currency;
    this.model = d.model;
    if (d.userId !== undefined) this.userId = d.userId;
    if (d.feature !== undefined) this.feature = d.feature;
  }
}

/** Invalid pricing data or configuration. */
export class PricingError extends Error {
  override readonly name = "PricingError";
}
