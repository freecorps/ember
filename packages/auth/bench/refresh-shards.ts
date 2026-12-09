/**
 * #217 c4b's isolate memory and Worker refresh cost (docs/design/auth-sharding.md §7.2, D-47): one isolate's refresh
 * paths (one per shard with the compact index, as `shardedRefresh` builds them, or (b)'s single path at N = 1) over fake Auth shards whose windows are all full (shard 0:
 * 16 pages; shard k > 0: P = min(16, 256 / N) pages; each with its spill filter of 2¹⁹·P bits), every path having
 * read its whole window (a refresh from below the floor). Per N: the pages held, the bytes of their rows and filters,
 * the V8 heap the paths retain (after a full GC: the heap with them less the heap once they are dropped), and the time of
 * one Worker `/token` whose grant is at the window's bottom (the most pages checked), as the median of ROUNDS rounds.
 *
 * Run (not part of `bun run check`): `bun run bench:refresh-shards` in packages/auth (plain Node, V8, the engine
 * workerd runs). It prints a Markdown table and fails if a refresh was not served in the Worker.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { it } from "vitest";
import { feedPagesOf, filterBytesOf } from "../src/refresh/feed.ts";
import { randomBucketOf, taggedRandom } from "../src/routing.ts";
import { PAGE_SIZE } from "../src/refresh/wire.ts";
import { RefreshPath } from "../src/refresh/worker-path.ts";
import { FakeAuth, pathOptions, T0, tokenRequest, type Clock } from "../test/node/refresh-fake-do.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const ROUNDS = 5;
const REQUESTS = Number(process.env.REFRESH_BENCH_N ?? 2_000);

const heap = () => {
  for (let i = 0; i < 4; i++) gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
};

/** `n` fake shards with full windows; a builder of one isolate's paths over them, and a request per shard. */
async function shards(n: number) {
  const clock: Clock = { t: T0 };
  const fakes: FakeAuth[] = [];
  for (let k = 0; k < n; k++) {
    const f = await new FakeAuth(clock).init();
    const pages = feedPagesOf(n, k);
    while (f.head < (pages + 1) * PAGE_SIZE - 1) f.write(`s:${f.head % 4093}`);
    f.floor = PAGE_SIZE;
    f.spill = { from: 0, keys: ["s:0"] };
    f.filterBytes = filterBytesOf(pages);
    fakes.push(f);
  }
  const tokens = fakes.map((_, k) => (n === 1 ? "legacy-token-0123456789abcdefghijkl" : taggedRandom(randomBucketOf(k, n))));
  // A grant at the bottom of the exact window (the floor): every page of the window is checked, and no filter read.
  const grants = await Promise.all(fakes.map((f, k) => f.grant(tokens[k]!, { seq: PAGE_SIZE, sid: "live", sub: "live" })));
  // Below the floor (the warm-up): the whole window and the spill filter are read.
  const deep = await Promise.all(fakes.map((f, k) => f.grant(tokens[k]!, { seq: 100, sid: "live", sub: "live" })));
  const request = (k: number, warm = false) => tokenRequest({ token: tokens[k]!, grant: (warm ? deep : grants)[k]! });
  const isolate = () => {
    // The warm-up's cold reads wait until they settle (`waits`), never racing the machine's load; the timed rounds
    // fetch nothing, so no wait is ever taken there.
    const { stub: _s, ...o } = pathOptions(fakes[0]!, clock, { cache: () => null, waits: { tierMs: 2 ** 31 - 1, coldMs: 2 ** 31 - 1 } });
    if (n === 1) {
      const p = new RefreshPath({ ...o, stub: () => fakes[0]! });
      return { send: (k: number, warm = false) => p.send(request(k, warm), {}, undefined, undefined), paths: () => [p], refreshes: () => p.stats.refreshes };
    }
    // The paths `shardedRefresh` builds (one per shard, compact), made here so that dropping them frees them: the
    // module keeps the shared ones for the isolate's life.
    const ps = fakes.map((f, k) => new RefreshPath({ ...o, instance: `BENCH/auth${k ? `:${k}` : ""}`, compact: true, stub: () => f }));
    return {
      send: (k: number, warm = false) => ps[k]!.send(request(k, warm), {}, undefined, undefined),
      paths: () => ps,
      refreshes: () => ps.reduce((t, p) => t + p.stats.refreshes, 0),
    };
  };
  return { fakes, isolate };
}

async function measure(n: number) {
  const w = await shards(n);
  let iso: ReturnType<typeof w.isolate> | null = w.isolate();
  for (let k = 0; k < n; k++) await (await iso.send(k, true)).arrayBuffer();
  if (iso.refreshes() !== n) throw new Error(`N = ${n}: ${iso.refreshes()} of ${n} warm-up refreshes served`);
  let paths: RefreshPath[] | null = iso.paths();
  const pages = paths.reduce((t, p) => t + p.pages.size, 0);
  const rows = paths.reduce((t, p) => t + [...p.pages.values()].reduce((u, c) => u + c.rows.byteLength, 0), 0);
  const filters = paths.reduce((t, p) => t + (p.filter?.bits.byteLength ?? 0), 0);
  // The refresh of a grant at the window's bottom, on shard 0 (16 pages) and on the last shard (P pages).
  const time = async (k: number) => {
    const rounds: number[] = [];
    for (let r = 0; r < ROUNDS; r++) {
      const served = iso!.refreshes();
      const t0 = performance.now();
      for (let i = 0; i < REQUESTS; i++) await (await iso!.send(k)).arrayBuffer();
      rounds.push(((performance.now() - t0) * 1000) / REQUESTS);
      if (iso!.refreshes() !== served + REQUESTS) throw new Error(`N = ${n}, shard ${k}: a refresh was not served in the Worker`);
    }
    rounds.sort((a, b) => a - b);
    return { median: rounds[Math.floor(ROUNDS / 2)]!, min: rounds[0]!, max: rounds[ROUNDS - 1]! };
  };
  const t0 = await time(0);
  const tk = await time(n - 1);
  // What the paths retain: the heap with them, less the heap once they are dropped (the fakes, and what they memoize
  // while serving, stay in both).
  const withPaths = heap();
  iso = null;
  paths = null;
  const retained = withPaths - heap();
  void w.fakes;
  return { n, p: feedPagesOf(n, n - 1), pages, rows, filters, retained, t0, tk };
}

it("isolate memory and Worker refresh at N = 1 … 64 with every window full (c4b)", { timeout: 900_000 }, async () => {
  const mb = (b: number) => (b / 1e6).toFixed(1);
  const us = (t: { median: number; min: number; max: number }) => `${t.median.toFixed(1)} µs (${t.min.toFixed(1)}–${t.max.toFixed(1)})`;
  const rows = ["| N | P (k > 0) | Pages held | Rows + filters | V8 heap retained | `/token`, shard 0 | `/token`, shard N − 1 |", "|---|---|---|---|---|---|---|"];
  for (const n of [1, 4, 16, 32, 64]) {
    const m = await measure(n);
    rows.push(`| ${n} | ${n === 1 ? "—" : m.p} | ${m.pages} | ${(m.rows + m.filters).toLocaleString("en-US")} B (${mb(m.rows + m.filters)} MB) | ${mb(m.retained)} MB | ${us(m.t0)} | ${n === 1 ? "—" : us(m.tk)} |`);
  }
  process.stdout.write(`\nNode ${process.version}; grants at the window's bottom; median (range) of ${ROUNDS} rounds of ${REQUESTS} refreshes; heap after a full GC.\n\n${rows.join("\n")}\n`);
});
