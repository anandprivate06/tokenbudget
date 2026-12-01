import { CostGuard, type CostGuardOptions, type CostRecord, MemoryStore } from "../src/index.js";

/** Simple prices (per 1M tokens) so expected costs are easy to compute by hand. */
export const TEST_PRICES = {
  "fake-gpt": { input: 1, output: 2, cache_read: 0.5 },
  "fake-gpt-mini": { input: 0.1, output: 0.2 },
  "fake-gpt-nano": { input: 0.01, output: 0.02 },
  "fake-claude": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75, cache_write_1h: 6 },
  "fake-gemini": { input: 0.5, output: 3, cache_read: 0.05 },
};

/** A controllable clock. */
export function clock(start = "2026-12-01T10:00:00.000Z") {
  let t = new Date(start).getTime();
  return {
    now: () => new Date(t),
    set: (iso: string) => {
      t = new Date(iso).getTime();
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

export function makeGuard(options: CostGuardOptions = {}) {
  const c = clock();
  const store = options.store ?? new MemoryStore({ now: () => c.now().getTime() });
  const guard = new CostGuard({ pricing: TEST_PRICES, now: c.now, store, ...options });
  return { guard, clock: c, store };
}

export const userMessage = (content = "hi") => [{ role: "user", content }];

/** The CostRecord passed to the n-th `onCost` call of a vi.fn() mock. */
export function recordAt(mock: { mock: { calls: unknown[][] } }, n: number): CostRecord {
  const call = mock.mock.calls[n];
  if (!call) throw new Error(`onCost was not called ${n + 1} time(s)`);
  return call[0] as CostRecord;
}
