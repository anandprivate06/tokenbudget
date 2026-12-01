import { buildReport, formatReport, terminalSafeJson } from "./report.js";
import type { FileStoreData } from "./stores/file.js";
import { filterRecords } from "./stores/memory.js";

export interface CliIO {
  readFile: (path: string) => Promise<string>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export const HELP = `Usage: llm-cost-guard report <store.json> [options]

Summarizes costs recorded by FileStore, by user, feature, model and provider.

Options:
  --since <date>   Only records at or after this ISO date/time (e.g. 2026-12-01)
  --until <date>   Only records before this ISO date/time
  --top <n>        Rows per table (default 20)
  --json           Print the report as JSON
  -h, --help       Show this help
  -v, --version    Show the version
`;

function parseDate(flag: string, v: string): Date {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`${flag} must be an ISO date, got "${v}"`);
  return d;
}

/** Runs the CLI and returns the exit code. */
export async function runCli(argv: string[], io: CliIO, version = "0.0.0"): Promise<number> {
  let file: string | undefined;
  let since: Date | undefined;
  let until: Date | undefined;
  let top = 20;
  let json = false;
  let command: string | undefined;
  try {
    for (let k = 0; k < argv.length; k++) {
      const a = argv[k] as string;
      const next = () => {
        const v = argv[++k];
        if (v === undefined) throw new Error(`Missing value for ${a}`);
        return v;
      };
      if (a === "-h" || a === "--help") {
        io.stdout(HELP);
        return 0;
      }
      if (a === "-v" || a === "--version") {
        io.stdout(`${version}\n`);
        return 0;
      }
      if (a === "--since") since = parseDate(a, next());
      else if (a === "--until") until = parseDate(a, next());
      else if (a === "--top") {
        top = Number(next());
        if (!Number.isInteger(top) || top < 1) throw new Error("--top must be a positive integer");
      } else if (a === "--json") json = true;
      else if (a.startsWith("-")) throw new Error(`Unknown option ${a}`);
      else if (command === undefined) command = a;
      else if (file === undefined) file = a;
      else throw new Error(`Unexpected argument ${a}`);
    }
    if (command !== "report")
      throw new Error(command ? `Unknown command "${command}"` : "Missing command");
    if (!file) throw new Error("Missing <store.json>");
  } catch (err) {
    io.stderr(`llm-cost-guard: ${(err as Error).message}\n\n${HELP}`);
    return 1;
  }

  let data: FileStoreData;
  try {
    data = JSON.parse(await io.readFile(file)) as FileStoreData;
    if (data?.version !== 1 || !Array.isArray(data.records))
      throw new Error("not an llm-cost-guard file store");
  } catch (err) {
    io.stderr(`llm-cost-guard: cannot read ${file}: ${(err as Error).message}\n`);
    return 1;
  }
  const records = filterRecords(data.records, {
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
  });
  const report = buildReport(records);
  io.stdout(json ? `${terminalSafeJson(report)}\n` : formatReport(report, top));
  return 0;
}
