// #218's acceptance criterion 1 (docs/design/catalog.md §12's table), in a file of its own: it is most of the suite's time, and
// CI packs files into rows. The environment, the counters and the rules of a window: directory-acceptance-app.ts.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { bucketOf } from "@freecorps/ember-server";
import type { Shard } from "../src/index.ts";
import { singletonTotals } from "../src/singletons.ts";
import { apart, boot, bucket, byName, byRpc, countsSince, d1Writes, evicted, measure, measured, meta, N, newEnvironment, pool, root, settle, shardNames, tally, write } from "./directory-acceptance-app.ts";

const SHARDS = 10_000;
const BATCH = 500;
const names = shardNames(SHARDS);
newEnvironment();

// ------------------------------------------------------------------------------------------------ criterion 1

/** For the size argument (docs/PERFORMANCE.md). */
const sizes = { bucketBytes: [] as number[], rows: [] as number[] };

describe("criterion 1: booting 10,000 shards makes 0 RPCs to global:main and spreads them across every bucket", () => {
  it("10,000 first commits (half .e2ee()): global 0; root = one dirOccupy per occupied (kind, bucket); one dirRegister each, no separate report; a second boot round makes none", { timeout: 600_000 }, async ({ task }) => {
    const totals = { global: 0, system: 0, auth: 0, root: 0, singletonCalls: [] as string[], dir: [] as string[], wakes: 0, boots: [] as string[] };
    // One window around the whole loop too (counts only: the call ring would overflow), so a singleton call made in
    // background work that ends between two batch windows (during an eviction pass) is counted (review A on #390,
    // A-m1). Each batch window settles its own buckets before it closes (`settle`): no gap is left for its work.
    const whole0 = singletonTotals();
    for (let i = 0; i < SHARDS; i += BATCH) {
      const batch = names.slice(i, i + BATCH);
      const m = await measure(async () => {
        await pool(batch, write);
        await settle();
      });
      // The wakes set apart, each tied to a boot (`apart`): none is assumed, since whether a bucket idles out between
      // two of its calls is the host's eviction timing (D-88).
      const a = apart(m);
      for (const k of ["global", "system", "auth"] as const) totals[k] += m[k];
      totals.root += a.root;
      totals.singletonCalls.push(...a.singletonCalls);
      totals.dir.push(...a.dir);
      totals.wakes += a.wakes;
      totals.boots.push(...m.boots);
      await pool(batch, (s) => evicted(byName(s)));
    }
    const whole = countsSince(whole0);
    measured(task, `criterion 1: ${totals.wakes} bucket wakes (re-assertions, D-87) during the run, ${totals.boots.length} bucket boots`);
    // Every bucket's first boot holds no pair (it re-asserts nothing), once each; every later boot is a wake.
    expect(tally(totals.boots.filter((x) => x.endsWith(" empty")))).toEqual(tally(Array.from({ length: N }, (_, b) => `_dir:${b} empty`)));
    expect(totals.boots.length).toBe(N + totals.wakes);
    // 0 RPCs to global:main, from shards, buckets and the root, the root's own first boot included (decided `new`
    // from `born` and the registry, never by asking global:main): summed over the batch windows, and in the one window.
    expect({ global: totals.global, system: totals.system, auth: totals.auth }).toEqual({ global: 0, system: 0, auth: 0 });
    expect(whole).toEqual({ global: 0, system: 0, auth: 0, root: 2 * N + totals.wakes });
    // The root: only first contacts once the wakes are set apart. Every dirOccupy is a (namespace, group, bucket)'s
    // first contact, one each, and the root's occupancy rows are exactly those. 2 kinds × 32 buckets.
    const occupied = new Set(names.map((s) => `${s.split(":")[0]}/${bucketOf(s, N)}`));
    expect(occupied.size).toBe(2 * N);
    expect(totals.singletonCalls).toEqual(Array.from({ length: occupied.size }, () => "root.dirOccupy"));
    expect(totals.root).toBe(occupied.size);
    expect(await runInDurableObject(root(), (_i: Shard, s) => Number(s.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_dir_occupancy").one().n))).toBe(occupied.size);
    // Directory RPCs as served: 10,000 registrations (each carries its first report), the root's 64 first contacts.
    expect(byRpc(totals.dir)).toEqual({ "_dir:root dirOccupy": occupied.size, "bucket dirRegister": SHARDS });
    // The spread: each bucket served the registrations of exactly the names that hash to it, and holds them.
    const want = new Array<number>(N).fill(0);
    for (const s of names) want[bucketOf(s, N)]!++;
    const served = new Array<number>(N).fill(0);
    for (const x of totals.dir.filter((y) => y.endsWith(" dirRegister"))) served[Number(x.slice("_dir:".length, x.indexOf(" ")))]!++;
    expect(served).toEqual(want);
    for (let b = 0; b < N; b++) {
      const [rows, bytes] = await runInDurableObject(bucket(b), (_i: Shard, s) => [Number(s.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_dir_shards").one().n), s.storage.sql.databaseSize]);
      sizes.rows.push(rows);
      sizes.bucketBytes.push(bytes);
    }
    expect(sizes.rows).toEqual(want);
    // Every bucket within the exact Binomial(10⁴, 1/32) quantiles at 2.5·10⁻¹⁰ per side (§12: 210..426).
    expect(Math.min(...want)).toBeGreaterThanOrEqual(210);
    expect(Math.max(...want)).toBeLessThanOrEqual(426);
    const rootBytes = await runInDurableObject(root(), (_i: Shard, s) => s.storage.sql.databaseSize);
    const total = sizes.bucketBytes.reduce((x, y) => x + y, 0);
    // The marginal bytes per shard: the least-squares slope of a bucket's size over its rows (4 KiB page rounding is noise).
    const mx = SHARDS / N;
    const my = total / N;
    const slope = sizes.rows.reduce((acc, x, i) => acc + (x - mx) * (sizes.bucketBytes[i]! - my), 0) / sizes.rows.reduce((acc, x) => acc + (x - mx) ** 2, 0);
    measured(task, `sizes: ${SHARDS} shards in ${N} buckets: ${total} bytes (${(total / SHARDS).toFixed(1)} B per shard with each bucket's fixed tables; marginal ${slope.toFixed(1)} B per shard); root ${rootBytes} bytes`);
    measured(task, `criterion 1: per-bucket registrations ${JSON.stringify(want)} (min ${Math.min(...want)}, max ${Math.max(...want)}); bucket bytes ${JSON.stringify(sizes.bucketBytes)}`);
    // The root decided `new` (born, no registry row: AA4): no loss, nothing lost, the secret's record adopted open.
    expect(await meta("_dir:root", "boot_check", "restores_lost")).toEqual({ boot_check: "done", restores_lost: null });
    // No per-shard registry row (7a′2): the registry holds at most one sentinel per kind (the root's, K12).
    const d1 = await d1Writes();
    expect(d1.filter((w) => w.tbl === "shards" && !w.name.includes(" "))).toEqual([]);
    expect(d1.filter((w) => w.tbl === "shards").length).toBeLessThanOrEqual(2);

    // A second boot round: every shard evicted above boots again (a read), and makes no directory RPC of any kind.
    const again = { global: 0, root: 0, calls: [] as string[], dir: [] as string[], boots: [] as string[] };
    const again0 = singletonTotals();
    for (let i = 0; i < SHARDS; i += BATCH) {
      const batch = names.slice(i, i + BATCH);
      const m = await measure(() => pool(batch, boot));
      again.global += m.global;
      again.root += m.root;
      again.calls.push(...m.singletonCalls);
      again.dir.push(...m.dir);
      again.boots.push(...m.boots);
      await pool(batch, (s) => evicted(byName(s)));
    }
    expect(again).toEqual({ global: 0, root: 0, calls: [], dir: [], boots: [] });
    // No bucket served a call or booted in the second round (`dir: []`, `boots: []` above), so none had work to settle: the
    // round's one window counts nothing either. Their idle eviction during that round (what CI on 732d151 met under
    // load) is made explicit, so the count never depends on whether it happened.
    await pool(Array.from({ length: N }, (_, b) => b), (b) => evicted(bucket(b)));
    expect(countsSince(again0)).toEqual({ global: 0, system: 0, auth: 0, root: 0 });
  });
});
