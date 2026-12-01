import type { CostRecord } from "./types.js";

export interface ReportRow {
  key: string;
  cost: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface CostReport {
  /** Currency of the totals, or `mixed` if records use several currencies (totals are then not meaningful). */
  currency: string;
  total: number;
  calls: number;
  /** Calls whose model had no configured price (counted with cost 0). */
  unpricedCalls: number;
  /** Calls whose usage was estimated rather than reported by the provider. */
  estimatedCalls: number;
  /** Calls that were sent with a cheaper model by a `downgrade` budget. */
  downgradedCalls: number;
  from?: string;
  to?: string;
  byUser: ReportRow[];
  byFeature: ReportRow[];
  byModel: ReportRow[];
  byProvider: ReportRow[];
}

export const NONE = "(none)";

function group(records: CostRecord[], keyOf: (r: CostRecord) => string): ReportRow[] {
  const rows = new Map<string, ReportRow>();
  for (const r of records) {
    const key = keyOf(r);
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        cost: 0,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      rows.set(key, row);
    }
    row.cost += r.cost;
    row.calls++;
    row.inputTokens += r.inputTokens;
    row.outputTokens += r.outputTokens;
    row.cacheReadTokens += r.cacheReadTokens;
    row.cacheWriteTokens += r.cacheWriteTokens;
  }
  return [...rows.values()].sort(
    (a, b) => b.cost - a.cost || b.calls - a.calls || a.key.localeCompare(b.key),
  );
}

/** Summarizes cost records by user, feature, model and provider. Pure function. */
export function buildReport(records: CostRecord[], defaultCurrency = "USD"): CostReport {
  const currencies = new Set(records.map((r) => r.currency));
  const timestamps = records.map((r) => r.timestamp).sort();
  const report: CostReport = {
    currency: currencies.size > 1 ? "mixed" : ([...currencies][0] ?? defaultCurrency),
    total: records.reduce((s, r) => s + r.cost, 0),
    calls: records.length,
    unpricedCalls: records.filter((r) => !r.priced).length,
    estimatedCalls: records.filter((r) => r.estimated).length,
    downgradedCalls: records.filter((r) => r.requestedModel !== undefined).length,
    byUser: group(records, (r) => r.userId ?? NONE),
    byFeature: group(records, (r) => r.feature ?? NONE),
    byModel: group(records, (r) => r.model),
    byProvider: group(records, (r) => r.provider),
  };
  const from = timestamps[0];
  const to = timestamps[timestamps.length - 1];
  if (from) report.from = from;
  if (to) report.to = to;
  return report;
}

// C0 controls, DEL, C1 controls (incl. the 0x9b CSI introducer) and Unicode bidi overrides.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Makes untrusted text (user ids, feature names, model ids from a store file) safe to print to a
 * terminal: control and bidi-override characters become visible `\xNN` / `\uNNNN` escapes, so
 * they cannot inject ANSI escape sequences or reorder the output.
 */
export function sanitizeForTerminal(text: string): string {
  return text.replace(UNSAFE_CHARS, (c) => {
    const code = c.charCodeAt(0);
    return code <= 0xff
      ? `\\x${code.toString(16).padStart(2, "0")}`
      : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

// JSON.stringify already escapes C0 controls; it leaves DEL, C1 and bidi characters raw.
const UNSAFE_IN_JSON = /[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** JSON.stringify that also escapes DEL, C1 and bidi characters (which JSON allows raw). */
export function terminalSafeJson(value: unknown, indent = 2): string {
  return JSON.stringify(value, null, indent).replace(
    UNSAFE_IN_JSON,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function money(n: number): string {
  return n.toFixed(6);
}

function table(title: string, rows: ReportRow[], top: number): string {
  const shown = rows.slice(0, top);
  const header = ["", "cost", "calls", "input tok", "output tok", "cache read", "cache write"];
  const body = shown.map((r) => [
    sanitizeForTerminal(r.key),
    money(r.cost),
    String(r.calls),
    String(r.inputTokens),
    String(r.outputTokens),
    String(r.cacheReadTokens),
    String(r.cacheWriteTokens),
  ]);
  const all = [header, ...body];
  const widths = header.map((_, i) => Math.max(...all.map((row) => (row[i] as string).length)));
  const fmt = (row: string[]) =>
    row
      .map((cell, i) =>
        i === 0 ? cell.padEnd(widths[i] as number) : cell.padStart(widths[i] as number),
      )
      .join("  ");
  const lines = [`${title}`, fmt(header), ...body.map(fmt)];
  if (rows.length > top) lines.push(`... ${rows.length - top} more`);
  return lines.join("\n");
}

/** Renders a report as plain-text tables. */
export function formatReport(report: CostReport, top = 20): string {
  const lines = [
    `Total: ${money(report.total)} ${sanitizeForTerminal(report.currency)} over ${report.calls} call(s)`,
    report.from
      ? `Period: ${sanitizeForTerminal(report.from)} .. ${sanitizeForTerminal(report.to ?? "")}`
      : "Period: (no records)",
  ];
  if (report.unpricedCalls)
    lines.push(`Unpriced calls (cost counted as 0): ${report.unpricedCalls}`);
  if (report.estimatedCalls) lines.push(`Calls with estimated usage: ${report.estimatedCalls}`);
  if (report.downgradedCalls) lines.push(`Downgraded calls: ${report.downgradedCalls}`);
  if (report.currency === "mixed")
    lines.push("Warning: records use several currencies; totals mix them.");
  lines.push(
    "",
    table("By user", report.byUser, top),
    "",
    table("By feature", report.byFeature, top),
    "",
    table("By model", report.byModel, top),
    "",
    table("By provider", report.byProvider, top),
  );
  return `${lines.join("\n")}\n`;
}
