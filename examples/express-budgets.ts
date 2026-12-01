/**
 * Example: per-user daily budgets in an Express-style handler.
 *
 *   npm install openai @anandprivate06/llm-cost-guard
 *   OPENAI_API_KEY=... npx tsx examples/express-budgets.ts
 *
 * Not type-checked in CI because it needs the `openai` SDK installed.
 */

import { BudgetExceededError, CostGuard, FileStore } from "@anandprivate06/llm-cost-guard";
import OpenAI from "openai";

const guard = new CostGuard({
  store: new FileStore("./llm-costs.json"),
  budgets: [
    { scope: "user", window: "day", limit: 0.25, action: "block" },
    { scope: "feature", match: "summarize", window: "hour", limit: 1, action: "downgrade" },
    { scope: "global", window: "month", limit: 100, action: "warn", warnAt: 0.8 },
  ],
  downgrades: { "gpt-6.1-sol": "gpt-6-luna" },
  onBudgetWarning: (e) =>
    console.warn(
      `[budget] ${e.budget.id} ${e.phase} ${(e.fraction * 100).toFixed(0)}% of ${e.limit} ${e.currency}`,
    ),
  onDowngrade: (e) => console.info(`[budget] ${e.from} -> ${e.to} (${e.budget.id})`),
});

// Reads OPENAI_API_KEY from the environment.
const openai = guard.wrapOpenAI(new OpenAI());

/** Call this from your route handler with the authenticated user's id. */
export async function summarize(
  userId: string,
  text: string,
): Promise<{ status: number; body: unknown }> {
  try {
    const completion = await guard.run({ userId, feature: "summarize" }, () =>
      openai.chat.completions.create({
        model: "gpt-6.1-sol",
        max_completion_tokens: 300,
        messages: [
          { role: "system", content: "Summarize in three bullet points." },
          { role: "user", content: text },
        ],
      }),
    );
    return { status: 200, body: { summary: completion.choices[0]?.message.content } };
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      return { status: 429, body: { error: "daily AI budget reached", budget: err.budgetId } };
    }
    throw err;
  }
}

const result = await summarize(
  "demo-user",
  "LLM costs grow with tokens. Budgets keep them predictable.",
);
console.log(result);
console.log(await guard.report());
