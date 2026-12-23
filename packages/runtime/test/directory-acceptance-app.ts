// Shared by directory-acceptance-boots.test.ts (criterion 1) and directory-acceptance.test.ts (criteria 2 to 4): #218's
// acceptance criteria on a NEW environment in the `buckets` layout (#218 slice 8, docs/design/catalog.md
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
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, expect } from "vitest";
import { defineSchema, defineShard, defineTable, mutation, query, v, type E2eeEnvelope, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { SHARDS_TABLE_DDL, setMetricsSink } from "../src/metrics.ts";
import { singletonCallsBetween, singletonTotals } from "../src/singletons.ts";
import { appWithoutScreens } from "./components-app.ts";
import { config } from "./worker.ts";

export const N = 32;
export const INC = "iaccept";
const SECRET = `buckets:${N}:${INC}:born`;
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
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
export const write = (shard: string) => (shard.startsWith("team:") ? call("mutation", { fn: "acc:seal", args: { team: shard.slice(5) }, shard }) : call("mutation", { fn: "acc:note", args: { body: "x" }, shard }));
export const boot = (shard: string) => call("query", { fn: "acc:count", args: {}, shard });

export const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
export const root = () => byName("_dir:root");
export const bucket = (b: number) => byName(`_dir:${b}`);
export type Inner = { getMeta(k: string): string | null; maintenance(): Promise<void> };
/** The bucket awake and its boot's re-assertion (if this call booted it) awaited: a known state before a window. */
export const awake = (b: number) => runInDurableObject(bucket(b), (i: Shard) => i.reasserting);
export const meta = (name: string, ...ks: string[]) => runInDurableObject(byName(name), (i: Shard) => Object.fromEntries(ks.map((k) => [k, (i as unknown as Inner).getMeta(k)])));

/** `fn` over `items`, `IN_FLIGHT` at a time. */
export async function pool<T>(items: readonly T[], fn: (x: T) => Promise<unknown>): Promise<void> {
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
export const reasserts: string[] = [];
type Point = { blobs?: (string | null)[]; doubles?: number[] };
const sink = {
  writeDataPoint: (p?: Point) => {
    if (p?.blobs?.[4] !== "directory") return;
    const fn = String(p.blobs[3]).slice("_dir.".length);
    (fn === "alarm" ? dirAlarms : dirCalls).push(`${p.blobs[7]} ${fn}`);
    if (fn === "reassert") reasserts.push(`${p.blobs[7]} ${p.doubles?.[12]}${p.blobs[5] === "ok" ? "" : ` ${p.blobs[6]}`}`);
  },
};
export const tally = (xs: readonly string[]) => Object.fromEntries([...new Set(xs)].sort().map((x) => [x, xs.filter((y) => y === x).length]));
export const byRpc = (xs: readonly string[]) => tally(xs.map((x) => (x.startsWith("_dir:root ") ? x : `bucket ${x.split(" ")[1]}`)));

/** The bucket boots seen (`dirTest.bucketBoots`, filled under the test flag): `_dir:<b> held|empty`. */
export const boots = (): string[] => dirTest.bucketBoots!;

type Window = { global: number; system: number; auth: number; root: number; singletonCalls: string[]; dir: string[]; boots: string[]; reasserts: string[] };
/** The singleton RPCs, the directory RPCs, the bucket boots and the re-assertions `fn` made (`settle` its work). */
export async function measure(fn: () => Promise<void>): Promise<Window> {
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
export async function settle(): Promise<void> {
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
export function apart(m: Window): { root: number; singletonCalls: string[]; dir: string[]; wakes: number } {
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
export function countsSince(t0: ReturnType<typeof singletonTotals>): { global: number; system: number; auth: number; root: number } {
  const t1 = singletonTotals();
  const d = (k: "global" | "system" | "auth" | "root") => (t1.counts[k] ?? 0) - (t0.counts[k] ?? 0);
  return { global: d("global"), system: d("system"), auth: d("auth"), root: d("root") };
}

/**
 * Evicts `stub`, or leaves it evicted: one that already idled out is not running (workerd refuses to evict it), the
 * same end state. Every eviction in this file goes through here (shards too: CI on #392's 4c87ca59 met a shard of the
 * second boot round idled out under load); any other error is thrown.
 */
export async function evicted(stub: DurableObjectStub<Shard>): Promise<void> {
  try {
    await evictDurableObject(stub);
  } catch (e) {
    if (!/not currently running/.test((e as Error).message)) throw e;
  }
}

export const db = () => env.EMBER_REGISTRY;
async function countD1Writes(): Promise<void> {
  await db().prepare(SHARDS_TABLE_DDL).run();
  await db().prepare("CREATE TABLE IF NOT EXISTS shard_buckets (project TEXT NOT NULL, env TEXT NOT NULL, incarnation TEXT NOT NULL, bucket INTEGER NOT NULL, stats TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project, env, incarnation, bucket))").run();
  await db().prepare("CREATE TABLE IF NOT EXISTS t_writes (tbl TEXT NOT NULL, name TEXT NOT NULL)").run();
  for (const [t, col] of [["shards", "shard"], ["shard_buckets", "bucket"]] as const) {
    for (const op of ["INSERT", "UPDATE"]) await db().prepare(`CREATE TRIGGER IF NOT EXISTS t_${t}_${op.toLowerCase()} AFTER ${op} ON ${t} BEGIN INSERT INTO t_writes (tbl, name) VALUES ('${t}', NEW.${col}); END`).run();
  }
}
export const d1Writes = async () => (await db().prepare("SELECT tbl, name FROM t_writes").all<{ tbl: string; name: string }>()).results;
export const resetD1Writes = () => db().prepare("DELETE FROM t_writes").run();

/** The driven time (`dirTest.now`). */
export const time = { now: Date.now() + 10 * 365 * DAY };
/** The first `n` shards: `org:` and `team:` in turn. */
export const shardNames = (n: number): string[] => Array.from({ length: n }, (_, i) => (i % 2 ? `team:t${i}` : `org:o${i}`));

/** A new environment for the file that calls it, and its counters. */
export function newEnvironment(): void {
  beforeAll(async () => {
    setEmberConfig(accConfig);
    dirTest.now = () => time.now;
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
}

declare module "vitest" {
  interface TaskMeta {
    measured?: string[];
  }
}
/** A measurement for the record (PR body, catalog.md "Slice 8 as built"): in the JSON reporter's `meta`. */
export function measured(task: { meta: { measured?: string[] } }, line: string): void {
  (task.meta.measured ??= []).push(line);
}
