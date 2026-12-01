import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { type CliIO, runCli } from "../src/cli-main.js";
import {
  buildReport,
  type CostRecord,
  FileStore,
  formatReport,
  sanitizeForTerminal,
} from "../src/index.js";
import { FakeAnthropic, FakeOpenAI } from "./fixtures/fakes.js";
import { makeGuard } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "llm-cost-guard-report-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function populate(path: string) {
  const { guard, clock } = makeGuard({ store: new FileStore(path) });
  const openai = guard.wrapOpenAI(new FakeOpenAI());
  const anthropic = guard.wrapAnthropic(new FakeAnthropic());
  await guard.run({ userId: "alice", feature: "chat" }, async () => {
    await openai.chat.completions.create({ model: "fake-gpt", messages: [] });
    await openai.chat.completions.create({ model: "fake-gpt", messages: [] });
  });
  clock.set("2026-12-02T09:00:00.000Z");
  await guard.run({ userId: "bob", feature: "summarize" }, () =>
    anthropic.messages.create({ model: "fake-claude", max_tokens: 10, messages: [] }),
  );
  await openai.chat.completions.create({ model: "unpriced", messages: [] });
  return guard;
}

describe("report()", () => {
  it("summarizes by user, feature, model and provider", async () => {
    const guard = await populate(join(dir, "a.json"));
    const r = await guard.report();
    expect(r.calls).toBe(4);
    expect(r.currency).toBe("USD");
    expect(r.total).toBeCloseTo(0.0017 * 2 + 0.0285, 12);
    expect(r.unpricedCalls).toBe(1);
    expect(r.byUser.map((x) => x.key)).toEqual(["bob", "alice", "(none)"]);
    expect(r.byFeature[0]).toMatchObject({ key: "summarize", calls: 1 });
    expect(r.byModel.find((x) => x.key === "fake-gpt")).toMatchObject({
      calls: 2,
      inputTokens: 2000,
      outputTokens: 600,
    });
    expect(r.byProvider.map((x) => x.key).sort()).toEqual(["anthropic", "openai"]);
    expect(r.from).toBe("2026-12-01T10:00:00.000Z");
    expect(r.to).toBe("2026-12-02T09:00:00.000Z");
  });

  it("filters by time", async () => {
    const guard = await populate(join(dir, "b.json"));
    const r = await guard.report({ since: new Date("2026-12-02T00:00:00Z") });
    expect(r.calls).toBe(2);
  });

  it("flags mixed currencies and handles empty input", () => {
    const base = {
      provider: "x",
      model: "m",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      priced: true,
      estimated: false,
      stream: false,
      timestamp: "2026-12-01T00:00:00Z",
    };
    const mixed = buildReport([
      { ...base, cost: 1, currency: "USD" },
      { ...base, cost: 1, currency: "EUR" },
    ] as CostRecord[]);
    expect(mixed.currency).toBe("mixed");
    expect(formatReport(mixed)).toContain("several currencies");
    const empty = buildReport([]);
    expect(empty).toMatchObject({ total: 0, calls: 0, currency: "USD" });
    expect(formatReport(empty)).toContain("(no records)");
  });
});

function io(files: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const cli: CliIO = {
    readFile: async (p) => {
      const f = files[p];
      if (f === undefined) throw new Error(`ENOENT: no such file ${p}`);
      return f;
    },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
  };
  return { cli, out: () => out.join(""), err: () => err.join("") };
}

describe("CLI", () => {
  it("prints tables and JSON", async () => {
    const path = join(dir, "cli.json");
    await populate(path);
    const { readFileSync } = await import("node:fs");
    const content = readFileSync(path, "utf8");

    const t = io({ "s.json": content });
    expect(await runCli(["report", "s.json"], t.cli)).toBe(0);
    expect(t.out()).toContain("Total: 0.031900 USD over 4 call(s)");
    expect(t.out()).toMatch(/By user\n.*\nbob\s+0\.028500\s+1/);
    expect(t.out()).toContain("Unpriced calls (cost counted as 0): 1");

    const j = io({ "s.json": content });
    expect(await runCli(["report", "s.json", "--json", "--since", "2026-12-02"], j.cli)).toBe(0);
    expect(JSON.parse(j.out())).toMatchObject({ calls: 2 });

    const top = io({ "s.json": content });
    await runCli(["report", "s.json", "--top", "1"], top.cli);
    expect(top.out()).toContain("... 2 more");
  });

  it("reports usage errors", async () => {
    const cases: [string[], RegExp][] = [
      [[], /Missing command/],
      [["stats", "x"], /Unknown command/],
      [["report"], /Missing <store.json>/],
      [["report", "x", "--since", "yesterday"], /ISO date/],
      [["report", "x", "--top", "0"], /positive integer/],
      [["report", "x", "--bogus"], /Unknown option/],
      [["report", "missing.json"], /cannot read missing.json/],
    ];
    for (const [argv, msg] of cases) {
      const t = io({});
      expect(await runCli(argv, t.cli)).toBe(1);
      expect(t.err()).toMatch(msg);
    }
    const notStore = io({ "x.json": "{}" });
    expect(await runCli(["report", "x.json"], notStore.cli)).toBe(1);
    expect(notStore.err()).toContain("not an llm-cost-guard file store");
  });

  it("prints help and version", async () => {
    const h = io({});
    expect(await runCli(["--help"], h.cli)).toBe(0);
    expect(h.out()).toContain("Usage: llm-cost-guard report");
    const v = io({});
    expect(await runCli(["--version"], v.cli, "9.9.9")).toBe(0);
    expect(v.out()).toBe("9.9.9\n");
  });
});

const built = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

describe.skipIf(!existsSync(built))("built CLI binary", () => {
  it("runs against a real file", async () => {
    const path = join(dir, "bin.json");
    await populate(path);
    const out = execFileSync(process.execPath, [built, "report", path, "--json"]).toString();
    expect(JSON.parse(out).calls).toBe(4);
    expect(spawnSync(process.execPath, [built, "nope"]).status).toBe(1);
  });
});

describe("terminal safety", () => {
  const hostile = {
    timestamp: "2026-12-01T00:00:00Z",
    provider: "openai\u009b31m",
    model: "m\u007f",
    userId: "evil\u001b[2J\u001b]0;pwned\u0007",
    feature: "rtl\u202egnp.exe",
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.5,
    currency: "USD",
    priced: true,
    estimated: false,
    stream: false,
  } as CostRecord;

  it("escapes control, C1 and bidi characters in table output", () => {
    const text = formatReport(buildReport([hostile]));
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting their absence
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
    expect(text).toContain("evil\\x1b[2J\\x1b]0;pwned\\x07");
    expect(text).toContain("rtl\\u202egnp.exe");
    expect(text).toContain("openai\\x9b31m");
    expect(text).toContain("m\\x7f");
  });

  it("escapes them in CLI --json output while keeping valid JSON", async () => {
    const content = JSON.stringify({ version: 1, counters: {}, records: [hostile] });
    const t = io({ "s.json": content });
    expect(await runCli(["report", "s.json", "--json"], t.cli)).toBe(0);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting their absence
    expect(t.out()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
    const parsed = JSON.parse(t.out()) as {
      byUser: { key: string }[];
      byFeature: { key: string }[];
    };
    expect(parsed.byUser[0]?.key).toBe(hostile.userId); // data is preserved
    expect(parsed.byFeature[0]?.key).toBe(hostile.feature);
  });

  it("sanitizeForTerminal leaves normal text alone", () => {
    expect(sanitizeForTerminal("user_42 ñ 名前")).toBe("user_42 ñ 名前");
  });
});
