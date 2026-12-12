// #218's acceptance criteria 1 to 4 on a NEW environment in the `buckets` layout (#218 slice 8, docs/design/catalog.md
// §12's table), in workerd, under the `catalog` project (its flag holds only the test knobs since 6b′, 6b-12). The
// layout comes as a new environment's first upload carries it: `EMBER_DIR_LAYOUT = buckets:32:<inc>:born`
// (`dirTest.layout`, the pool sharing one env). Nothing adopts a record by hand: the root decides `new` from `born` and
// the registry (bound, empty: AA4) at its first deciding call and adopts the secret's record (K6). Time is driven
// (`dirTest.now`, a clock years ahead so no alarm fires by itself; the hourly steps call the alarms). Counted:
// - singleton RPCs (#221): `singletonTotals` (global:main, System, Auth, the directory root) and the call list;
// - directory RPCs: one metrics point per directory RPC (`_dir.<rpc>` on `_dir:<b>` / `_dir:root`, 7a1-1), through
//   the metrics sink, so a bucket call (not a singleton, so not in the totals) is counted where it is served;
// - D1 writes: triggers on the registry's `shards` and `shard_buckets` (every row written, whoever writes it).
// Criterion 1 boots 10,000 shards in 20 batches of 500 on one isolate (each batch evicted once committed), the counters
// summed over the batches (the brief's split; the count is not lowered).
// A bucket that boots holding pairs re-asserts them to the root once (`root.dirOccupy`, catalog §4.5 V1), in
// `waitUntil`: a wake. Every later window starts from a known state (D-87): the buckets it meets awake and their boot's
// re-assertion awaited (`awake`), so a wake lands in a window only where the test makes one (`evictDurableObject`).
// Without that, a wake's re-assertion can finish after its window and land in the next (what criterion 2's window once
// saw: `_dir:root dirOccupy` from criterion 3's woken bucket, with no singleton call counted in its own window).
import { createExecutionContext, env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL, defineSchema, defineShard, defineTable, mutation, query, v, type E2eeEnvelope, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { SHARDS_TABLE_DDL, setMetricsSink } from "../src/metrics.ts";
import { singletonCallsBetween, singletonTotals } from "../src/singletons.ts";
import { appWithoutScreens } from "./components-app.ts";
import { config } from "./worker.ts";

const N = 32;
const INC = "iaccept";
const SECRET = `buckets:${N}:${INC}:born`;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const SHARDS = 10_000;
const BATCH = 500;
const IN_FLIGHT = 50;

// ------------------------------------------------------------------------------------------------- the app

const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
const schema = defineSchema({
  shards: Object.fromEntries(["org", "team", "hca", "hcb", "hcc", "hcd"].map((k) => [k, defineShard({ key: v.string() })])),
  tables: {
    notes: defineTable({ body: v.string() }),
    // An `.e2ee()` table (fake envelopes: the server checks structure only).
    secrets: defineTable({ team: v.string(), body: v.string() }).index("by_team", ["team"]).e2ee({ mode: "optional", scope: { kind: "team", field: "team" }, fields: ["body"] }),
  },
});
const sealed = (team: string): E2eeEnvelope => ({ __e2ee: 1, alg: "aes-256-gcm", scope: `team:${team}`, epoch: 0, wk: new Uint8Array(80).fill(7), wkm: "scope-aes-gcm", iv: new Uint8Array(12).fill(1), ct: Uint8Array.from({ length: 64 }, (_, i) => i), kc: new Uint8Array(32).fill(3) });
type Db = { insert(table: string, doc: Record<string, unknown>): unknown; query(table: string): { collect(): unknown[] } };
const accConfig: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema,
  functions: {
    acc: {
      note: mutation({ args: { body: v.string() }, handler: (ctx: MutationCtx, a: { body: string }) => (ctx.db as unknown as Db).insert("notes", a) }),
      seal: mutation({ args: { team: v.string() }, handler: (ctx: MutationCtx, a: { team: string }) => (ctx.db as unknown as Db).insert("secrets", { team: a.team, _e2ee: sealed(a.team) }) }),
      count: query({ handler: (ctx: QueryCtx) => (ctx.db as unknown as Db).query("notes").collect().length + (ctx.db as unknown as Db).query("secrets").collect().length }),
    },
  },
};
const worker = createEmberWorker(accConfig); // every shard constructed from here on runs this config

async function call(path: "query" | "mutation", body: unknown): Promise<void> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`http://ember/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env as never, ctx);
  await waitOnExecutionContext(ctx);
  const out = (await res.json()) as { ok: boolean };
  if (!out.ok) throw new Error(`${path} ${JSON.stringify(body)}: ${JSON.stringify(out)}`);
}
/** The shard's first (or a later) commit: `org:` shards write a clear row, `team:` shards an `.e2ee()` one. */
const write = (shard: string) => (shard.startsWith("team:") ? call("mutation", { fn: "acc:seal", args: { team: shard.slice(5) }, shard }) : call("mutation", { fn: "acc:note", args: { body: "x" }, shard }));
const boot = (shard: string) => call("query", { fn: "acc:count", args: {}, shard });

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const root = () => byName("_dir:root");
const bucket = (b: number) => byName(`_dir:${b}`);
type Inner = { getMeta(k: string): string | null; maintenance(): Promise<void> };
/** The bucket awake and its boot's re-assertion (if this call booted it) awaited: a known state before a window. */
const awake = (b: number) => runInDurableObject(bucket(b), (i: Shard) => i.reasserting);
const meta = (name: string, ...ks: string[]) => runInDurableObject(byName(name), (i: Shard) => Object.fromEntries(ks.map((k) => [k, (i as unknown as Inner).getMeta(k)])));

/** `fn` over `items`, `IN_FLIGHT` at a time. */
async function pool<T>(items: readonly T[], fn: (x: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += IN_FLIGHT) await Promise.all(items.slice(i, i + IN_FLIGHT).map(fn));
}

// --------------------------------------------------------------------------------------------- the counters

/**
 * Directory RPCs as served: `<role> <rpc>` (`_dir:7 dirRegister`, `_dir:root dirOccupy`), from the metrics points. A
 * role's own alarm (`_dir.alarm`) is not an RPC: counted apart.
 */
const dirCalls: string[] = [];
const dirAlarms: string[] = [];
/**
 * The `_dir.reassert` points (a wake's re-assertion, D-87): `<bucket> <root RPCs in its own scope (double13)>`, then
 * the error code when the point is an error (a refused or failed re-assertion).
 */
const reasserts: string[] = [];
type Point = { blobs?: (string | null)[]; doubles?: number[] };
const sink = {
  writeDataPoint: (p?: Point) => {
    if (p?.blobs?.[4] !== "directory") return;
    const fn = String(p.blobs[3]).slice("_dir.".length);
    (fn === "alarm" ? dirAlarms : dirCalls).push(`${p.blobs[7]} ${fn}`);
    if (fn === "reassert") reasserts.push(`${p.blobs[7]} ${p.doubles?.[12]}${p.blobs[5] === "ok" ? "" : ` ${p.blobs[6]}`}`);
  },
};
const tally = (xs: readonly string[]) => Object.fromEntries([...new Set(xs)].sort().map((x) => [x, xs.filter((y) => y === x).length]));
const byRpc = (xs: readonly string[]) => tally(xs.map((x) => (x.startsWith("_dir:root ") ? x : `bucket ${x.split(" ")[1]}`)));

/** The bucket boots seen (`dirTest.bucketBoots`, filled under the test flag): `_dir:<b> held|empty`. */
const boots = (): string[] => dirTest.bucketBoots!;

type Window = { global: number; system: number; auth: number; root: number; singletonCalls: string[]; dir: string[]; boots: string[]; reasserts: string[] };
/** The singleton RPCs, the directory RPCs, the bucket boots and the re-assertions `fn` made (`settle` its work). */
async function measure(fn: () => Promise<void>): Promise<Window> {
  const before = singletonTotals();
  dirCalls.length = 0;
  reasserts.length = 0;
  boots().length = 0;
  await fn();
  const after = singletonTotals();
  const d = (k: "global" | "system" | "auth" | "root") => (after.counts[k] ?? 0) - (before.counts[k] ?? 0);
  return { global: d("global"), system: d("system"), auth: d("auth"), root: d("root"), singletonCalls: singletonCallsBetween(before, after), dir: [...dirCalls], boots: [...boots()], reasserts: [...reasserts] };
}

/**
 * Inside a window, after its calls: every bucket a call reached in it, or that booted in it, has its boot's
 * re-assertion awaited, so none of the window's background work ends after it closes. Only those: any other bucket
 * started no work in it. Awaiting one boots it again if it idled out since: that boot is recorded like any other, and
 * its re-assertion counted with the window's (`apart`; what CI on 732d151 met was a settle after the window, waking
 * 32 idle buckets no call had reached).
 */
async function settle(): Promise<void> {
  const touched = [...dirCalls.filter((x) => !x.startsWith("_dir:root ")), ...boots()].map((x) => Number(x.slice("_dir:".length, x.indexOf(" "))));
  for (const b of [...new Set(touched)].sort((x, y) => x - y)) await awake(b);
}

/**
 * A window's bucket wakes (D-87, allowlisted as `bucketWake`), set apart. A bucket that idled out boots again on its
 * next call (the host's eviction timing, never the window's work) and, holding pairs, re-asserts them: one accepted
 * `_dir.reassert` point with one root RPC, its own `root.dirOccupy`. Each point is tied to a boot the hook saw: per
 * bucket, exactly as many points as boots that held a pair (a boot holding none re-asserts nothing), so a re-assertion
 * with no boot of its own (one per call, say) fails here. Returns the window's calls and root RPCs without the wakes'.
 */
function apart(m: Window): { root: number; singletonCalls: string[]; dir: string[]; wakes: number } {
  expect(m.reasserts.filter((x) => !/^_dir:\d+ 1$/.test(x))).toEqual([]);
  const perBucket = (xs: readonly string[]) => tally(xs.map((x) => x.slice(0, x.indexOf(" "))));
  expect(perBucket(m.reasserts)).toEqual(perBucket(m.boots.filter((x) => x.endsWith(" held"))));
  const wakes = m.reasserts.length;
  const without = (xs: readonly string[], x: string): string[] => {
    const out = [...xs];
    for (let i = 0; i < wakes; i++) out.splice(out.indexOf(x), 1);
    return out;
  };
  expect(m.singletonCalls.filter((x) => x === "root.dirOccupy").length).toBeGreaterThanOrEqual(wakes);
  expect(m.dir.filter((x) => x === "_dir:root dirOccupy").length).toBeGreaterThanOrEqual(wakes);
  return { root: m.root - wakes, singletonCalls: without(m.singletonCalls, "root.dirOccupy"), dir: without(m.dir.filter((x) => !x.endsWith(" reassert")), "_dir:root dirOccupy"), wakes };
}

/** The singleton counts since `t0` (every window between has settled its own work: `settle`). */
function countsSince(t0: ReturnType<typeof singletonTotals>): { global: number; system: number; auth: number; root: number } {
  const t1 = singletonTotals();
  const d = (k: "global" | "system" | "auth" | "root") => (t1.counts[k] ?? 0) - (t0.counts[k] ?? 0);
  return { global: d("global"), system: d("system"), auth: d("auth"), root: d("root") };
}

/**
 * Evicts `stub`, or leaves it evicted: one that already idled out is not running (workerd refuses to evict it), the
 * same end state. Every eviction in this file goes through here (shards too: CI on #392's 4c87ca59 met a shard of the
 * second boot round idled out under load); any other error is thrown.
 */
async function evicted(stub: DurableObjectStub<Shard>): Promise<void> {
  try {
    await evictDurableObject(stub);
  } catch (e) {
    if (!/not currently running/.test((e as Error).message)) throw e;
  }
}

const db = () => env.EMBER_REGISTRY;
async function countD1Writes(): Promise<void> {
  await db().prepare(SHARDS_TABLE_DDL).run();
  await db().prepare("CREATE TABLE IF NOT EXISTS shard_buckets (project TEXT NOT NULL, env TEXT NOT NULL, incarnation TEXT NOT NULL, bucket INTEGER NOT NULL, stats TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project, env, incarnation, bucket))").run();
  await db().prepare("CREATE TABLE IF NOT EXISTS t_writes (tbl TEXT NOT NULL, name TEXT NOT NULL)").run();
  for (const [t, col] of [["shards", "shard"], ["shard_buckets", "bucket"]] as const) {
    for (const op of ["INSERT", "UPDATE"]) await db().prepare(`CREATE TRIGGER IF NOT EXISTS t_${t}_${op.toLowerCase()} AFTER ${op} ON ${t} BEGIN INSERT INTO t_writes (tbl, name) VALUES ('${t}', NEW.${col}); END`).run();
  }
}
const d1Writes = async () => (await db().prepare("SELECT tbl, name FROM t_writes").all<{ tbl: string; name: string }>()).results;
const resetD1Writes = () => db().prepare("DELETE FROM t_writes").run();

let clock = Date.now() + 10 * 365 * DAY;
const names = Array.from({ length: SHARDS }, (_, i) => (i % 2 ? `team:t${i}` : `org:o${i}`));

beforeAll(async () => {
  setEmberConfig(accConfig);
  dirTest.now = () => clock;
  dirTest.random = () => 0;
  dirTest.bucketBoots = [];
  dirTest.layout = SECRET;
  setMetricsSink(sink);
  await countD1Writes();
});
afterAll(() => {
  setMetricsSink(null);
  setEmberConfig(config);
  for (const k of ["now", "random", "layout", "gen", "bucketBoots"] as const) delete dirTest[k];
});

// ------------------------------------------------------------------------------------------------ criterion 1

declare module "vitest" {
  interface TaskMeta {
    measured?: string[];
  }
}
/** A measurement for the record (PR body, catalog.md "Slice 8 as built"): in the JSON reporter's `meta`. */
function measured(task: { meta: { measured?: string[] } }, line: string): void {
  (task.meta.measured ??= []).push(line);
}

/** Filled by criterion 1, read by the size argument (PR body, docs/PERFORMANCE.md). */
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

// ------------------------------------------------------------------------------------------------ criterion 3

describe("criterion 3: the first .e2ee() mutation of a new shard costs 1 bucket RPC", () => {
  it("kind already occupied: one dirRegister at its own bucket, no singleton RPC; the same for a non-.e2ee() shard (F1)", async () => {
    for (const shard of ["team:new-e2ee", "org:new-clear"]) {
      // Its bucket's wake, should it idle out before the call, set apart (`apart`, D-88): not the mutation's cost.
      const m = apart(
        await measure(async () => {
          await write(shard);
          await settle();
        }),
      );
      expect({ shard, singleton: m.singletonCalls, root: m.root, dir: m.dir }).toEqual({ shard, singleton: [], root: 0, dir: [`_dir:${bucketOf(shard, N)} dirRegister`] });
      expect((await meta(shard, "dir_registered")).dir_registered).not.toBeNull();
    }
  });
});

// ------------------------------------------------------------------------------------------------ criterion 2

describe("criterion 2: a registered shard booted daily for 30 simulated days makes 0 directory RPCs; exactly 1 after a bump", () => {
  it("30 daily boots (evicted, a request, its alarm): nothing; a bump of its bucket's generation: exactly one dirRegister, at dir_rereg_at; 30 more days: nothing", async () => {
    const shard = names[0]!;
    const b = bucketOf(shard, N);
    const day = async () => {
      clock += DAY;
      await evicted(byName(shard));
      await boot(shard);
      await runDurableObjectAlarm(byName(shard));
    };
    // Each window settles what it touched, and its bucket's wake, should it idle out before a call, is set apart
    // (`apart`, D-88): a boot's re-assertion, not the shard's.
    const thirty = apart(
      await measure(async () => {
        for (let d = 0; d < 30; d++) await day();
        await settle();
      }),
    );
    expect({ singleton: thirty.singletonCalls, root: thirty.root, dir: thirty.dir }).toEqual({ singleton: [], root: 0, dir: [] });
    // The bump (§4.3): `EMBER_DIR_GEN` raises its bucket's generation, W = 1 h. Its next boot picks dir_rereg_at.
    dirTest.gen = JSON.stringify({ b: { [b]: [1, 3600] } });
    const bumped = await measure(async () => {
      await day();
      const at = Number((await meta(shard, "dir_rereg_at")).dir_rereg_at);
      expect(at).toBeGreaterThanOrEqual(clock);
      expect(at).toBeLessThan(clock + HOUR);
      // A short life: evicted before it, then only its alarm runs at the persisted time.
      await evicted(byName(shard));
      clock = at;
      await runDurableObjectAlarm(byName(shard));
      for (let d = 0; d < 30; d++) await day();
      await settle();
    });
    const bumpedApart = apart(bumped);
    expect({ singleton: bumpedApart.singletonCalls, root: bumpedApart.root, dir: bumpedApart.dir }).toEqual({ singleton: [], root: 0, dir: [`_dir:${b} dirRegister`] });
    expect(await meta(shard, "dir_gen", "dir_rereg_at")).toEqual({ dir_gen: "1", dir_rereg_at: null });
  });
});

// --------------------------------------------------------------------------------------- a wake's re-assertion

describe("a bucket's wake (D-87): exactly one re-assertion per boot holding pairs, none without a boot", () => {
  it("4 buckets holding pairs evicted then woken: 4 boots, 4 root.dirOccupy, one per bucket, each in its own `_dir.reassert` point; the same 4 again: one per boot, none otherwise", async () => {
    const bs = [0, 9, 17, 31];
    const woken = await measure(async () => {
      for (const b of bs) await evicted(bucket(b)); // one that idled out already is left evicted
      for (const b of bs) await awake(b);
    });
    expect({ singleton: woken.singletonCalls, root: woken.root, global: woken.global, dir: byRpc(woken.dir), boots: [...woken.boots].sort(), reasserts: [...woken.reasserts].sort() }).toEqual({
      singleton: bs.map(() => "root.dirOccupy"),
      root: bs.length,
      global: 0,
      dir: { "_dir:root dirOccupy": bs.length, "bucket reassert": bs.length },
      boots: bs.map((b) => `_dir:${b} held`).sort(),
      reasserts: bs.map((b) => `_dir:${b} 1`).sort(),
    });
    // Asked again: a bucket still running makes nothing; one that idled out since boots, and that boot re-asserts once
    // (`apart` ties each point to a boot, D-88). Nothing else either way.
    const again = apart(
      await measure(async () => {
        for (const b of bs) await awake(b);
      }),
    );
    expect({ singleton: again.singletonCalls, root: again.root, dir: again.dir }).toEqual({ singleton: [], root: 0, dir: [] });
  });
});

// ------------------------------------------------------------------------------------------------ criterion 4
// Counted: every INSERT and UPDATE on the registry's `shards` and `shard_buckets` (the per-shard and aggregate rows the
// criterion is about). Not counted: the root's one `environments.root_do_id` write (once per root identity, not per
// hour) and DELETEs (the runtime issues none on these tables); the bound holds with them (review A on #390, N2).

describe("criterion 4: D1 writes per hour ≤ N + kinds, independent of the shard count", () => {
  /** One hour: every shard writes and ticks, the clock moves 1 h, the touched buckets' and the root's alarms run. */
  async function hour(shards: readonly string[]): Promise<{ perShard: number; aggregates: number; sentinels: number }> {
    await resetD1Writes();
    await pool(shards, write);
    await pool(shards, (s) => runInDurableObject(byName(s), (i: Shard) => (i as unknown as Inner).maintenance()));
    clock += HOUR;
    for (const b of new Set(shards.map((s) => bucketOf(s, N)))) await runDurableObjectAlarm(bucket(b));
    await runDurableObjectAlarm(root());
    const w = await d1Writes();
    const shardsRows = w.filter((x) => x.tbl === "shards");
    return { perShard: shardsRows.filter((x) => !x.name.includes(" ")).length, sentinels: shardsRows.filter((x) => x.name.includes(" ")).length, aggregates: w.filter((x) => x.tbl === "shard_buckets").length };
  }

  it("at 100 and at 2,000 active shards (two new kinds each): 0 per-shard rows, ≤ 1 aggregate per bucket, ≤ 1 sentinel per kind, every hour", { timeout: 600_000 }, async ({ task }) => {
    // Settle what criterion 1 left dirty (its aggregates), so each hour below counts only its own writes.
    clock += HOUR;
    for (let b = 0; b < N; b++) await runDurableObjectAlarm(bucket(b));
    const out: Record<number, Array<{ perShard: number; aggregates: number; sentinels: number }>> = {};
    for (const [count, kinds] of [[100, ["hca", "hcb"]], [2_000, ["hcc", "hcd"]]] as const) {
      const shards = Array.from({ length: count }, (_, i) => `${kinds[i % 2]}:s${i}`);
      out[count] = [await hour(shards), await hour(shards)];
      const touched = new Set(shards.map((s) => bucketOf(s, N))).size;
      // The mechanism ran: the first hour wrote each touched bucket's aggregate.
      expect(out[count]![0]!.aggregates).toBe(touched);
      for (const h of out[count]!) {
        expect(h.perShard).toBe(0);
        expect(h.aggregates).toBeLessThanOrEqual(N);
        expect(h.aggregates + h.sentinels).toBeLessThanOrEqual(N + kinds.length);
      }
      expect(out[count]!.reduce((a, h) => a + h.sentinels, 0)).toBeLessThanOrEqual(kinds.length);
    }
    measured(task, `criterion 4: D1 writes per hour ${JSON.stringify(out)}`);
  });
});

// --------------------------------------------------------------------------------------- the 100M argument's sizes

describe("sizes (the 100M argument, D-87): a bucket's bytes per shard past page rounding; the registry's independent of the shard count", () => {
  it("one bucket loaded to 20,000 then 50,000 reported rows: the marginal databaseSize per row; its registry aggregate row before and after", { timeout: 600_000 }, async ({ task }) => {
    const b = 3;
    // 26-character keys (a ULID's length, §2's estimate), in bucket b only.
    const names: string[] = [];
    for (let i = 0; names.length < 50_000; i++) {
      const s = `org:01J${i.toString(32).toUpperCase().padStart(23, "0")}`;
      if (bucketOf(s, N) === b) names.push(s);
    }
    const statsLen = async () => (await db().prepare("SELECT length(stats) AS n FROM shard_buckets WHERE bucket = ?").bind(b).first<{ n: number }>())?.n ?? null;
    const flush = async () => {
      clock += HOUR;
      await runDurableObjectAlarm(bucket(b));
    };
    await flush();
    const before = { stats: await statsLen(), rows: await runInDurableObject(bucket(b), (_i: Shard, st) => Number(st.storage.sql.exec("SELECT count(*) AS n FROM _ember_dir_shards").one().n)) };
    /** Imports `rows`, then gives every row a registration's first report (schema, size, last write, report pair). */
    const load = async (rows: readonly string[]) => {
      for (let i = 0; i < rows.length; i += 2_000) {
        const batch = rows.slice(i, i + 2_000).map((shard) => ({ shard, registeredAt: clock }));
        expect(await bucket(b).dirImport({ p: DIR_PROTOCOL, n: N, incarnation: INC, b, rows: batch })).toMatchObject({ ok: true });
      }
      return runInDurableObject(bucket(b), (_i: Shard, st) => {
        const schema = st.storage.sql.exec("SELECT id FROM _ember_dir_schemas LIMIT 1").toArray()[0]?.id ?? 1;
        st.storage.sql.exec("UPDATE _ember_dir_shards SET schema_id = ?, db_size = 1048576 + abs(random() % 1000000000), last_write = ? - abs(random() % 86400000), reported_at = ?, report_epoch = 1, report_seq = 1 WHERE db_size IS NULL", schema, clock, clock);
        return { rows: Number(st.storage.sql.exec("SELECT count(*) AS n FROM _ember_dir_shards").one().n), bytes: st.storage.sql.databaseSize };
      });
    };
    const at20 = await load(names.slice(0, 20_000));
    const at50 = await load(names.slice(20_000));
    expect(at50.rows - at20.rows).toBe(30_000);
    const perRow = (at50.bytes - at20.bytes) / (at50.rows - at20.rows);
    await flush();
    const after = await statsLen();
    const rootBytes = await runInDurableObject(root(), (_i: Shard, st) => st.storage.sql.databaseSize);
    const registryRows = (await db().prepare("SELECT count(*) AS n FROM shards WHERE instr(shard, ' ') = 0").first<{ n: number }>())?.n;
    // A row with its size index costs on the order of §2's ≈ 145 B (bounded loosely: the number is what is recorded).
    expect(perRow).toBeGreaterThan(40);
    expect(perRow).toBeLessThan(400);
    // The registry: still no per-shard row; the bucket's one aggregate row grew by the digits of its counters only.
    expect(registryRows).toBe(0);
    expect(after! - before.stats!).toBeLessThanOrEqual(8);
    measured(
      task,
      `sizes: bucket ${b} at ${at20.rows} rows ${at20.bytes} B, at ${at50.rows} rows ${at50.bytes} B: ${perRow.toFixed(1)} B per row past page rounding; ` +
        `root ${rootBytes} B; registry: shard_buckets.stats ${before.stats} B at ${before.rows} rows, ${after} B at ${at50.rows} rows; per-shard D1 rows ${registryRows}`,
    );
  });
});
