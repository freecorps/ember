/**
 * The prune's worst-case time against §3.3's 100 ms budget (docs/design/auth-refresh.md §3.3, b3-4; #330), in workerd
 * on a real Auth DO: the cap filled with random keys (256 folded pages, 2²⁰ spill keys), then per sample one prune call
 * (a page read a minute after the last: 16 folded pages and their 65,536 spill rows, one `seq` range, the page read
 * included) and the filter rebuild that follows (the OR of ≤ 256 pages' indexes, one HMAC). Each time is the call's
 * round trip less one `SELECT 1` round trip just before it. `refresh-spill.test.ts` asserts the work each call does
 * (statements, rows, HMACs); the time lives here, out of CI, where a loaded runner cannot fail it.
 *
 * Run alone under the heavy lock (not part of `bun run check`): `bun run bench:refresh-prune` in packages/auth;
 * `PRUNE_BENCH_RUNS` fresh objects (default 3), SAMPLES calls each. It prints each run's samples and median, then the
 * median and range of the runs' medians, and fails when a median of medians is over the budget.
 */
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { FOLDED_TABLE, PAGE_SIZE, PRUNE_FOLDED_PER_CALL, SPILL_TABLE } from "../src/refresh/feed.ts";
import { FILTER_BYTES } from "../src/refresh/spill.ts";
import { count, filter, fresh, pages, pruneWorstCase, sql } from "../test/spill-helpers.ts";
import { feedDefaults, feedSwitch } from "../test/worker.ts";

/** §3.3: each of the two, per call. Never raised to make a run pass. */
const BUDGET_MS = 100;
const SAMPLES = 5;
const RUNS = Number(env.PRUNE_BENCH_RUNS ?? 3);
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error(`PRUNE_BENCH_RUNS must be a positive integer, got ${JSON.stringify(env.PRUNE_BENCH_RUNS)}`);

const med = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const timed = async (fn: () => Promise<unknown>) => {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
};
const ms = (x: number) => x.toFixed(1);

afterEach(() => Object.assign(feedSwitch, feedDefaults));

it(`the prune's worst case and the filter rebuild, ${RUNS} runs × ${SAMPLES} samples, against ${BUDGET_MS} ms`, async () => {
  const runs: { prune: number[]; rebuild: number[] }[] = [];
  for (let r = 0; r < RUNS; r++) {
    const stub = fresh();
    await pruneWorstCase(stub);
    const prune: number[] = [];
    const rebuild: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const [folded, rows] = [await count(stub, FOLDED_TABLE), await count(stub, SPILL_TABLE)];
      feedSwitch.offset += 61_000;
      let base = await timed(() => sql(stub, "SELECT 1"));
      prune.push(Math.max(0, (await timed(() => pages(stub, 0))) - base));
      // The call measured is the worst case: exactly 16 folded pages and their rows left.
      expect(await count(stub, FOLDED_TABLE)).toBe(folded - PRUNE_FOLDED_PER_CALL);
      expect(rows - (await count(stub, SPILL_TABLE))).toBe(PRUNE_FOLDED_PER_CALL * PAGE_SIZE);
      base = await timed(() => sql(stub, "SELECT 1"));
      let f: Awaited<ReturnType<typeof filter>> = null;
      rebuild.push(Math.max(0, (await timed(async () => (f = await filter(stub, 0)))) - base));
      expect(atob(f!.bits.replaceAll("-", "+").replaceAll("_", "/")).length).toBe(FILTER_BYTES);
    }
    runs.push({ prune, rebuild });
    Object.assign(feedSwitch, feedDefaults);
  }
  const lines = ["| run | prune call (ms) | median | filter rebuild (ms) | median |", "|---|---|---|---|---|"];
  runs.forEach((x, i) => lines.push(`| ${i + 1} | ${x.prune.map(ms).join(", ")} | ${ms(med(x.prune))} | ${x.rebuild.map(ms).join(", ")} | ${ms(med(x.rebuild))} |`));
  const summary = (k: "prune" | "rebuild") => {
    const m = runs.map((x) => med(x[k]));
    return { median: med(m), min: Math.min(...m), max: Math.max(...m) };
  };
  const p = summary("prune");
  const b = summary("rebuild");
  lines.push("", `prune call: median of run medians ${ms(p.median)} ms (range ${ms(p.min)}–${ms(p.max)}); filter rebuild: ${ms(b.median)} ms (range ${ms(b.min)}–${ms(b.max)}); budget ${BUDGET_MS} ms each`);
  console.log(lines.join("\n"));
  expect(p.median).toBeLessThanOrEqual(BUDGET_MS);
  expect(b.median).toBeLessThanOrEqual(BUDGET_MS);
});
