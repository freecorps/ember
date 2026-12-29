// A projection's named target without a runtime (docs/design/projections.md §2.1, #249 slice B4): the feed of the buckets and the table
// of `global:main`, by hand and in random histories of the real SQL. The exhaustive model of what they decide is
// packages/runtime/test/projection-model/hop.ts.
import { toJSONValue, type GenericValidator } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import {
  carryProjectionTargets,
  checkProjections,
  createEngine,
  defineProjection,
  defineSchema,
  defineTable,
  forgetProjectionTargets,
  GIDX_BUCKET_DDL,
  GidxBucket,
  gidxKeyOf,
  HOP_NOTICE_MAX_MS,
  HOP_NOTICE_MS,
  HOP_REFILL_MS,
  HOP_ROUND_MS,
  makeConvexId,
  makeIdMicros,
  mutationGeneric,
  partitionOf,
  PROJECTION_BUCKET_DDL,
  PROJECTION_GONE_MS,
  projectionApplyFunction,
  ProjectionBucket,
  ProjectionTarget,
  projectionTableManifest,
  queryGeneric,
  resolveTriggers,
  v,
  withProjectionTables,
  type Engine,
  type ProjectionApplied,
  type ProjectionCall,
  type ProjectionDefinition,
  type SqlDriver,
} from "../src/index.ts";
import type { Limits } from "../src/limits.ts";
import { HOP_FEED_MAX, HOP_PAGE } from "../src/projection-hop.ts";
import { createNodeSqliteDriver, type NodeSqliteDriver } from "../src/testing.ts";

const N = 2;
const base = defineSchema({ tables: { orders: defineTable({ amount: v.number() }) } });
type Options = Parameters<typeof defineProjection>[1];
const define = (o: Record<string, unknown> = {}, name = "summary") =>
  defineProjection(name, { from: ["orders"], shard: "org", version: 1, value: v.object({ n: v.number() }), orderBy: ["n"], map: () => ({ n: 0 }), to: "global:main", maxRows: 1_000, ...o } as unknown as Options) as unknown as ProjectionDefinition;
const P = define();
const ID = P.manifest.id;

type Rows = { withIndex(i: string, f?: (q: { gte(f: string, x: unknown): unknown }) => unknown): { order(d: string): { collect(): Array<Record<string, unknown>> } } };
type Db = { query(t: string): Rows; insert(t: string, d: unknown): string; replicaStatus(t: string): unknown };
const functions = (projections: () => readonly ProjectionDefinition[]) => ({
  t: {
    top: queryGeneric({ args: { by: v.string() }, handler: (ctx, { by }) => (ctx.db as unknown as Db).query("projection:summary").withIndex(by).order("desc").collect().map((r) => `${String(r.shard)}=${String(r.n)}`) }),
    rows: queryGeneric({ args: {}, handler: (ctx) => (ctx.db as unknown as Db).query("projection:summary").withIndex("by_shard").order("asc").collect() }),
    status: queryGeneric({ args: {}, handler: (ctx) => (ctx.db as unknown as Db).replicaStatus("projection:summary") }),
    write: mutationGeneric({ args: {}, handler: (ctx) => (ctx.db as unknown as Db).insert("projection:summary", { shard: "org:x", n: 1 }) }),
  },
  _ember: { projectionApply: projectionApplyFunction(projections) },
});

/** An index bucket, and the shards that send to it. */
class Bucket {
  driver!: NodeSqliteDriver;
  registry!: GidxBucket;
  rows!: ProjectionBucket;
  /** The object's alarm: `owed` brings it to the feed's next time, and never puts it off. Simpler than the runtime's `arm`, which sets the time that it is given, also a later one. */
  alarm: number | null = null;
  constructor(readonly w: World) {
    this.wipe();
    this.ready();
  }
  wipe(): void {
    this.driver?.close();
    this.driver = createNodeSqliteDriver();
    for (const s of [...GIDX_BUCKET_DDL, ...PROJECTION_BUCKET_DDL]) this.driver.exec(s);
    this.open();
  }
  open(): void {
    this.registry = new GidxBucket(this.driver, () => `i${this.w.nonces++}`, undefined, () => this.w.now);
    this.rows = new ProjectionBucket(this.driver, this.registry, () => (this.alarm = Math.min(this.alarm ?? Infinity, this.rows.feed.nextAt() ?? Infinity)), () => `f${this.w.nonces++}`);
    // The version before this one writes the same rows, and knows no feed.
    if (this.earlier) Object.assign(this.rows, { feed: { follow() {}, owe() {}, nextAt: () => null } });
  }
  /** Runs the version before this one, or this one again. */
  earlier = false;
  run(version: "earlier" | "this"): void {
    this.earlier = version === "earlier";
    this.open();
  }
  ready(build = 1): void {
    this.registry.ready(ID, build, this.registry.announce(ID, build, "").inc, "");
  }
  tx = <T>(fn: () => T): T => this.driver.transaction(fn);
  /** The alarm fires, at its time: the projections of the notice that goes out. */
  fires(): string[] {
    this.w.now = this.alarm!;
    this.alarm = null;
    return this.tx(() => this.rows.feed.notice(this.w.now)).map((x) => x.proj);
  }
  news = () => this.driver.exec("SELECT shard FROM _ember_proj_news ORDER BY shard").rows.map((r) => r.shard);
  feed = () => this.driver.exec("SELECT * FROM _ember_proj_feed").rows[0];
}

const copy = (from: SqlDriver, tables: string[]) => tables.map((t) => ({ t, rows: from.exec(`SELECT * FROM "${t}"`).rows }));
function put(to: SqlDriver, saved: ReturnType<typeof copy>): void {
  for (const { t, rows } of saved) {
    to.exec(`DELETE FROM "${t}"`);
    for (const r of rows) to.exec(`INSERT INTO "${t}" (${Object.keys(r).map((c) => `"${c}"`).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...(Object.values(r) as never[]));
  }
}
const BUCKET_TABLES = ["_ember_gidx_indexes", "_ember_proj", "_ember_proj_ord", "_ember_proj_feed", "_ember_proj_news"];
const MAIN_TABLES = ["projection:summary", "_ember_proj_targets", "_ember_proj_lanes", "_ember_proj_invalid"];

class World {
  now = 1_000_000;
  nonces = 0;
  build = 1;
  epoch = "e0";
  code: ProjectionDefinition;
  readonly buckets: Bucket[];
  readonly driver = createNodeSqliteDriver();
  engine!: Engine;
  target!: ProjectionTarget;
  /** What the shards know: each one's stretch, version, and what the bucket holds of it. */
  readonly known = new Map<string, { nonce: string; held: string | null; v: number }>();
  questions = 0;
  constructor(code = P, public n = N) {
    this.code = code;
    this.buckets = Array.from({ length: n }, () => new Bucket(this));
    this.boot();
  }
  /** `global:main` starts with this code. */
  boot(code = this.code, limits: Partial<Limits> = {}): void {
    this.code = code;
    const list = code.manifest.to ? [code] : [];
    this.engine = createEngine({ schema: withProjectionTables(base, list), functions: functions(() => list), driver: this.driver, now: () => this.now, shardName: () => "global:main", limits });
    this.engine.migrate();
    this.target = new ProjectionTarget(this.driver, list, { n: this.n, incarnation: "inc" });
    this.driver.transaction(() => this.target.open(this.epoch));
  }
  of = (shard: string) => this.buckets[partitionOf(shard, this.n)]!;
  names = (b: number, n: number, from = 0): string[] => Array.from({ length: 10 * n + 20 }, (_, i) => `org:${String(i + from).padStart(6, "0")}`).filter((s) => partitionOf(s, this.n) === b).slice(0, n);
  /** A shard's call, sent again as `held` says. */
  say(shard: string, says: Record<string, unknown> | "none" | "failing", o: { version?: number; to?: boolean } = {}): void {
    const s = this.known.get(shard) ?? { nonce: `n${this.nonces++}`, held: null, v: 0 };
    this.known.set(shard, s);
    s.v++;
    for (let i = 0; i < 4; i++) {
      const body = typeof says === "object" ? { says: "value" as const, value: toJSONValue(says), order: { n: gidxKeyOf([says.n]) } } : { says };
      const call = { proj: ID, build: this.build, version: o.version ?? this.code.manifest.version, nonce: s.nonce, was: s.held, v: s.v, ...((o.to ?? true) ? { to: true as const } : {}), ...body, shard } as ProjectionCall & { shard: string };
      const { rows, tx } = this.of(shard);
      const r = tx(() => rows.receive(call, this.now));
      if (r.ok) return void (s.held = says === "none" ? null : s.nonce);
      if (r.why === "old") throw new Error("old");
      s.nonce = `n${this.nonces++}`;
      s.held = r.why === "held" ? r.nonce : s.held;
    }
    throw new Error(`${shard} is never taken`);
  }
  answer(b: number, ask = this.target.ask(ID, b)) {
    this.questions++;
    const { rows, tx } = this.buckets[b]!;
    return { ask, answer: tx(() => rows.hop({ proj: ID, version: this.code.manifest.version, ask }, this.now)) };
  }
  apply(b: number, x: ReturnType<World["answer"]>, aside = false, epoch = this.epoch): ProjectionApplied {
    return this.engine.runMutation("_ember:projectionApply", { proj: ID, b, epoch, ...x, aside }).value as ProjectionApplied;
  }
  /** Asks bucket `b` until there is nothing more. */
  pull(b: number): number {
    const first = this.questions;
    for (let i = 0; i < 500; i++) {
      const r = this.apply(b, this.answer(b));
      if (r.stale) throw new Error("stale");
      if (!r.again) return this.questions - first;
    }
    throw new Error("never ends");
  }
  all = () => this.buckets.forEach((_, b) => this.pull(b));
  /**
   * `global:main` starts, by the deploy `by`, and asks what it asks by itself. Those buckets, in order. `how` a bucket answers: "never" before
   * the shard stops, or with an error.
   */
  start(by = "v1", how: (b: number) => "well" | "never" | "error" = () => "well"): number[] {
    this.boot();
    const [{ lanes, check }] = this.target.unfinished(this.now, by) as [ReturnType<ProjectionTarget["unfinished"]>[number]];
    for (const b of lanes) {
      if (how(b) === "well") this.pull(b);
      if (how(b) === "error") this.target.failed(ID, b, "the network");
    }
    if (check && !check.lanes.some((b) => how(b) === "never")) this.target.checked(ID, this.now, by, check);
    return lanes;
  }
  late(...a: Parameters<World["start"]>): number[] {
    this.now += HOP_ROUND_MS + 1;
    return this.start(...a);
  }
  /** What an operator's `forget` does: the bucket first, then the question about that shard. */
  forget(shard: string): void {
    const b = partitionOf(shard, this.n);
    this.buckets[b]!.tx(() => this.buckets[b]!.rows.forget(shard, this.now));
    for (let i = 0; i < 3; i++) {
      const x = this.answer(b, this.target.ask(ID, b, shard));
      const r = this.apply(b, x, true);
      if (r.stale) throw new Error("stale");
      if (!("over" in x.answer)) return;
    }
    throw new Error("never told");
  }
  top = (by = "by_shard") => this.engine.runQuery("t:top", { by }).value as string[];
  table = () => this.driver.exec('SELECT shard, n FROM "projection:summary" ORDER BY shard').rows.map((r) => `${String(r.shard)}=${Number(r.n)}`);
  /** What the buckets give a reader of this version. */
  truth(): string[] {
    return this.buckets.flatMap((b) => b.driver.exec("SELECT p.shard, p.value FROM _ember_proj p JOIN _ember_gidx_indexes i ON i.ix = p.ix WHERE i.index_id = ? AND p.build >= i.ready AND p.gone IS NULL AND p.failing < 2 AND p.version = ?", ID, this.code.manifest.version).rows.map((r) => [r.shard, (JSON.parse(r.value as string) as { n: unknown }).n]).filter(([, n]) => typeof n === "number").map((r) => r.join("="))).sort();
  }
  lanes = () => this.driver.exec("SELECT b, step, rows, short FROM _ember_proj_lanes ORDER BY b").rows.map((r) => ({ b: Number(r.b), step: r.step, rows: Number(r.rows), short: Number(r.short) }));
  restore(saved: ReturnType<typeof copy>): void {
    this.driver.transaction(() => {
      put(this.driver, saved);
      this.epoch = `e${++this.nonces}`;
      forgetProjectionTargets(this.driver);
      // In the restore's own transaction: a query can run before the next start.
      expect(this.table()).toEqual([]);
    });
    this.boot();
  }
  close(): void {
    this.driver.close();
    for (const b of this.buckets) b.driver.close();
  }
}

describe("the definition of a named target", () => {
  it("needs its limit, and fields that a table can have", () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ maxRows: undefined }, /to needs maxRows/],
      [{ to: undefined }, /maxRows is for a projection with to/],
      [{ to: "org:a" }, /the only target there is/],
      [{ maxRows: 10_001 }, /from 1 to 10000/],
      [{ maxRows: 0 }, /from 1 to 10000/],
      [{ value: v.object({ n: v.number(), shard: v.string() }) }, /field "shard"/],
      [{ value: v.object({ n: v.number(), _x: v.string() }) }, /field "_x"/],
      [{ value: v.object({ id: v.string() }), orderBy: ["id"] }, /index by_id/],
    ];
    // Names that SQLite takes for one, and a file, which belongs to the shard that keeps it.
    for (const f of [{ Shard: v.string() }, { N: v.string() }]) bad.push([{ value: v.object({ n: v.number(), ...f }) }, /field "Shard"|differ only in case/]);
    bad.push([{ value: v.object({ Creation_Time: v.number() }), orderBy: ["Creation_Time"] }, /index by_Creation_Time/]);
    for (const f of [v.file(), v.optional(v.array(v.object({ x: v.nullable(v.file()) })))]) bad.push([{ value: v.object({ n: v.number(), logo: f }) }, /v\.file\(\) in "logo"/]);
    for (const [o, e] of bad) expect(() => define(o), JSON.stringify(o)).toThrow(e);
    expect(define({ to: undefined, maxRows: undefined, value: v.object({ n: v.number(), logo: v.file() }) }).manifest.to).toBeUndefined();
    const app = base.manifest;
    expect(() => checkProjections([define(), define({}, "Summary")], app)).toThrow(/summary and Summary both have a table/);
    expect(checkProjections([define(), define({ to: undefined, maxRows: undefined }, "Summary")], app)).toHaveLength(2);
    expect(() => define({}, "a__b")).toThrow(/__/);
  });

  it("is no part of what a build stands for: no higher version, and no new rows", () => {
    expect(define({ to: undefined, maxRows: undefined }).manifest.digest).toBe(P.manifest.digest);
    expect(define({ maxRows: 5 }).manifest.digest).toBe(P.manifest.digest);
    expect(projectionTableManifest(define({ maxRows: 5 }))).toEqual(projectionTableManifest(P));
  });

  it("its table is in the manifest, and not in what app code walks", () => {
    const s = withProjectionTables(base, [P]);
    expect(s.manifest.tables["projection:summary"]).toMatchObject({ replica: { source: "projection" }, projection: { id: ID, version: 1 }, indexes: [{ name: "by_shard" }, { name: "by_n" }] });
    // A tenant's rows are erased by a walk of `schema.tables`: the ones here belong to their own shards.
    expect(Object.keys(s.tables)).toEqual(["orders"]);
    expect(withProjectionTables(base, [define({ to: undefined, maxRows: undefined })])).toBe(base);
    expect(() => resolveTriggers(s.manifest, { "projection:summary": [() => {}] })).toThrow(/no triggers/);
  });
});

describe("the table", () => {
  it("gets each shard's row, its changes and its end, and can be read in order", () => {
    const w = new World();
    const [[a, b], [c]] = [w.names(0, 2), w.names(1, 1)] as [[string, string], [string]];
    w.say(a, { n: 1 });
    w.say(b, { n: 3 });
    w.say(c, { n: 2 });
    w.all();
    expect(w.top("by_n")).toEqual([`${b}=3`, `${c}=2`, `${a}=1`]);
    w.say(a, { n: 9 });
    w.say(b, "none");
    w.say(c, "failing");
    w.all();
    expect(w.top("by_n")).toEqual([`${a}=9`, `${c}=2`]);
    expect(w.table()).toEqual(w.truth());
    w.close();
  });

  it("is read-only, says nothing of how complete it is, and is there in no other shard", () => {
    const w = new World();
    expect(() => w.engine.runMutation("t:write", {})).toThrow(expect.objectContaining({ code: "ReadOnlyTable" }));
    expect(() => w.engine.runQuery("t:status", {})).toThrow(/ctx\.directory\.projection/);
    const driver = createNodeSqliteDriver();
    const org = createEngine({ schema: withProjectionTables(base, [P]), functions: functions(() => [P]), driver, shardName: () => "org:a" });
    org.migrate();
    for (const f of ["top", "status"]) expect(() => org.runQuery(`t:${f}`, f === "top" ? { by: "by_shard" } : {}), f).toThrow(expect.objectContaining({ code: "WrongShard" }));
    driver.close();
    w.close();
  });

  it("many rows come a page at a time, each applied alone; nothing new is one question and no write", () => {
    const w = new World();
    const names = w.names(0, 2 * HOP_PAGE + 5);
    names.forEach((s, i) => w.say(s, { n: i }));
    // The new token, three pages, the feed's first page (it kept what came before the token's end) and its end.
    w.pull(0);
    expect(w.table()).toEqual(w.truth());
    expect(w.lanes()[0]).toEqual({ b: 0, step: "follow", rows: names.length, short: 0 });
    const before = [copy(w.driver, MAIN_TABLES), copy(w.buckets[0]!.driver, BUCKET_TABLES)];
    expect(w.pull(0)).toBe(1);
    expect([copy(w.driver, MAIN_TABLES), copy(w.buckets[0]!.driver, BUCKET_TABLES)]).toEqual(before);
    w.close();
  });

  it("a row that did not change is no change for a query that watches", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.say(a, { n: 1 });
    w.all();
    w.buckets[0]!.tx(() => w.buckets[0]!.driver.exec("DELETE FROM _ember_proj_feed"));
    let changes = 0;
    for (let again = true; again; ) {
      const x = w.answer(0);
      const r = w.engine.runMutation("_ember:projectionApply", { proj: ID, b: 0, epoch: w.epoch, ...x, aside: false });
      changes += r.changes.length;
      again = (r.value as { again: boolean }).again;
    }
    expect(changes).toBe(0);
    expect(w.table()).toEqual([`${a}=1`]);
    w.close();
  });
});

describe("which version a row is of", () => {
  const V2 = define({ version: 2 });
  it("a start with another version, higher or lower, empties the table before anything reads it", () => {
    const w = new World();
    const [a, b] = w.names(0, 2) as [string, string];
    w.say(a, { n: 1 });
    w.all();
    w.boot(V2);
    expect(w.table()).toEqual([]);
    w.say(b, { n: 2 }, { version: 2 });
    w.all();
    // `a` still has its row of version 1 in the bucket.
    expect(w.table()).toEqual([`${b}=2`]);
    w.boot(P);
    expect(w.table()).toEqual([]);
    w.all();
    expect(w.table()).toEqual([`${a}=1`]);
    w.close();
  });

  it("an answer that was asked for by another version, or before a restore, is applied by nobody", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.say(a, { n: 1 });
    w.apply(0, w.answer(0));
    const saved = copy(w.driver, MAIN_TABLES);
    const [epoch, late] = [w.epoch, w.answer(0)];
    w.boot(V2);
    expect(w.apply(0, late)).toEqual({ stale: true });
    w.boot(P);
    w.restore(saved);
    expect(w.apply(0, late, false, epoch)).toEqual({ stale: true });
    expect(w.apply(0, late)).toEqual({ stale: true });
    expect(w.table()).toEqual([]);
    // A question without a token looks like the next one of its kind.
    const first = w.answer(1);
    expect(first.ask.token).toBeNull();
    expect(w.apply(1, first, false, "another")).toEqual({ stale: true });
    expect(w.apply(1, first)).toMatchObject({ stale: false });
    w.close();
  });

  it("a code without the target drops the table, and a table that nobody knows is emptied", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.say(a, { n: 1 });
    w.all();
    w.boot(define({ to: undefined, maxRows: undefined }));
    expect(w.driver.exec("SELECT name FROM sqlite_master WHERE name GLOB 'projection:*'").rows).toEqual([]);
    expect(w.driver.exec("SELECT 1 FROM _ember_proj_lanes").rows).toEqual([]);
    w.boot(P);
    w.all();
    expect(w.table()).toEqual([`${a}=1`]);
    // An earlier runtime does not know the table: it keeps it, out of its schema.
    createEngine({ schema: base, functions: {}, driver: w.driver }).migrate();
    w.driver.exec("CREATE TABLE \"projection:summary\" (shard TEXT, n REAL)");
    w.driver.exec("INSERT INTO \"projection:summary\" VALUES ('org:old', 5)");
    w.boot(P);
    expect(w.table()).toEqual([]);
    w.close();
  });

  it("a table that a migration made anew is filled again, though its tokens are there", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.say(a, { n: 1 });
    w.all();
    w.driver.exec('DROP TABLE "projection:summary"');
    w.driver.exec("DELETE FROM _ember_meta WHERE key = 'version'");
    w.boot();
    w.all();
    expect(w.table()).toEqual([`${a}=1`]);
    w.close();
  });

  it("a table that was gone while it was empty has no token of before: what changed meanwhile comes", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.say(a, "none");
    w.all();
    expect(w.table()).toEqual([]);
    // Nothing opens the targets without one: the migration alone has to forget them.
    createEngine({ schema: base, functions: {}, driver: w.driver, shardName: () => "global:main" }).migrate();
    w.say(a, { n: 1 }, { to: false });
    const { driver, rows, tx } = w.buckets[0]!;
    w.now += HOP_NOTICE_MS;
    tx(() => rows.feed.notice(w.now).forEach((x) => rows.feed.drop(x)));
    expect(driver.exec("SELECT 1 FROM _ember_proj_feed").rows).toEqual([]);
    w.boot();
    expect(w.target.unfinished(w.now, "v1")[0]!.lanes).toEqual([0, 1]);
    w.all();
    expect(w.table()).toEqual([`${a}=1`]);
    w.close();
  });
});

describe("one tenant's value", () => {
  const kinds: Record<string, [GenericValidator, unknown[]]> = {
    int64: [v.int64(), [0n, -(2n ** 63n)]],
    bytes: [v.bytes(), [new Uint8Array([0, 255])]],
    number: [v.number(), [0 * -1, Infinity, -Infinity, NaN]],
    string: [v.string(), ["", "$n", "é\u0000\ud83d\ude00", "x".repeat(1_500)]],
    nullable: [v.nullable(v.int64()), [null, 5n]],
    object: [v.object({ x: v.array(v.int64()) }), [{ x: [1n] }]],
    record: [v.record(v.bytes()), [{ a: new Uint8Array([1]) }]],
    id: [v.id("orders"), [makeIdMicros("orders", 1_000_000, () => 0), makeConvexId(7, () => 0)]],
  };
  it.each(Object.entries(kinds))("of the kind %s gets to the table as it was", (_kind, [x, values]) => {
    const w = new World(define({ value: v.object({ n: v.number(), x }) }));
    const names = w.names(0, values.length);
    values.forEach((x, i) => w.say(names[i]!, { n: i, x }));
    w.all();
    const read = () => w.engine.runQuery("t:rows", {}).value as Array<{ shard: string; x: unknown }>;
    expect(read().map((r) => [r.shard, r.x])).toEqual(values.map((x, i) => [names[i], x]));
    expect(w.target.status()[0]).toMatchObject({ rows: values.length, complete: true });
    w.close();
  });

  it("that the table cannot take is left out and named, also in the status, and holds back no other; its next one ends that", () => {
    const w = new World();
    const [a, b, c] = w.names(0, 3) as [string, string, string];
    w.say(a, { n: 1 });
    w.say(b, { n: 2 });
    w.all();
    w.say(a, { n: "text" });
    w.say(b, { n: 3 });
    w.say(c, { n: null });
    expect(w.apply(0, w.answer(0))).toMatchObject({ stale: false, invalid: [a, c] });
    w.all();
    expect(w.table()).toEqual([`${b}=3`]);
    expect(w.lanes()[0]!.rows).toBe(1);
    expect(w.target.status()[0]).toMatchObject({ rows: 1, short: false, invalid: { n: 2, shards: [a, c] }, complete: false });
    w.say(a, { n: 4 });
    // The name goes with the tenant.
    w.forget(c);
    w.all();
    expect(w.table()).toEqual([`${a}=4`, `${b}=3`]);
    expect(w.target.status()[0]).toMatchObject({ invalid: { n: 0, shards: [] }, complete: true });
    w.say(a, { n: "text" });
    w.all();
    w.restore(copy(w.driver, MAIN_TABLES));
    expect(w.driver.exec("SELECT * FROM _ember_proj_invalid").rows).toEqual([]);
    w.close();
  });

  it("a limit of the transaction is no row's fault: nothing of the page is applied, and the lane is failing with the limit's name", () => {
    const w = new World();
    w.names(0, 60).forEach((s, n) => w.say(s, { n }));
    // Takes some of the page's rows, not all.
    w.boot(w.code, { bytesWritten: 600 });
    expect(() => w.pull(0)).toThrowError(expect.objectContaining({ code: "TooManyBytesWritten" }));
    expect(w.table()).toEqual([]);
    expect(w.target.status()[0]).toMatchObject({ rows: 0, invalid: { n: 0, shards: [] }, complete: false });
    // The app raises it, as the docs say.
    w.boot();
    w.all();
    expect(w.table()).toHaveLength(60);
    expect(w.target.status()[0]).toMatchObject({ rows: 60, complete: true });
    w.close();
  });

  it("that the table cannot take has none of its room", () => {
    const w = new World(define({ maxRows: 1 }));
    const [a, b] = w.names(0, 2) as [string, string];
    w.say(a, { n: "text" });
    w.say(b, { n: 1 });
    w.all();
    expect(w.table()).toEqual([`${b}=1`]);
    expect(w.target.status()[0]).toMatchObject({ short: false, invalid: { n: 1 } });
    w.close();
  });
});

describe("a tenant that was erased", () => {
  it("is in no table once `forget` was told, whatever is on its way or restored", () => {
    const w = new World();
    const [a, b] = w.names(0, 2) as [string, string];
    w.say(a, { n: 1 });
    w.say(b, { n: 2 });
    w.all();
    const saved = copy(w.driver, MAIN_TABLES);
    w.forget(a);
    expect(w.table()).toEqual([`${b}=2`]);
    w.restore(saved);
    expect(w.table()).toEqual([]);
    w.all();
    expect(w.table()).toEqual([`${b}=2`]);
    // And the bucket keeps its name nowhere but in the mark that goes by itself.
    expect(w.buckets[0]!.news()).toEqual([]);
    expect(w.buckets[0]!.feed()!.outs).toBe("[]");
    w.close();
  });

  it("goes too when nobody lived to ask about it: the bucket owes the news", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.say(a, { n: 1 });
    w.all();
    const { rows, tx } = w.buckets[0]!;
    tx(() => rows.forget(a, w.now));
    expect(rows.feed.nextAt()).toBe(w.now + HOP_NOTICE_MS);
    w.pull(0);
    expect(w.table()).toEqual([]);
    w.close();
  });

  it("also in a bucket that lost its data and does not know that it is followed", () => {
    const w = new World();
    const [a, b] = w.names(0, 2) as [string, string];
    w.say(a, { n: 1 });
    w.say(b, { n: 2 });
    w.all();
    w.buckets[0]!.wipe();
    w.forget(a);
    expect(w.table()).toEqual([`${b}=2`]);
    // What the bucket does not have is not in the table either, once it was compared.
    w.pull(0);
    expect(w.table()).toEqual([]);
    w.close();
  });

  it("a shard that is no longer found by a build goes with its row", () => {
    const w = new World();
    const [a, b] = w.names(0, 2) as [string, string];
    w.say(a, { n: 1 });
    w.say(b, { n: 2 });
    w.all();
    const { registry, rows, tx } = w.buckets[0]!;
    const { inc } = registry.announce(ID, 2, "");
    w.build = 2;
    w.say(b, { n: 2 });
    registry.ready(ID, 2, inc, "");
    tx(() => rows.work(10, w.now));
    w.pull(0);
    expect(w.table()).toEqual([`${b}=2`]);
    w.close();
  });
});

describe("the limit", () => {
  it("is of the whole table, holds back no other row, and lets go of nobody; what was left out comes when there is room", () => {
    const w = new World(define({ maxRows: 3 }));
    const [zero, one] = [w.names(0, 3), w.names(1, 3)] as [string[], string[]];
    for (const s of [...zero.slice(0, 2), one[0]!]) w.say(s, { n: 1 });
    w.all();
    w.say(zero[0]!, { n: 7 });
    w.say(zero[2]!, { n: 7 });
    w.say(one[1]!, { n: 7 });
    const r = w.apply(0, w.answer(0));
    expect(r).toMatchObject({ refused: { n: 1, shards: [zero[2]] } });
    w.all();
    expect(w.table()).toEqual([`${zero[0]}=7`, `${zero[1]}=1`, `${one[0]}=1`].sort());
    expect(w.target.status()).toEqual([{ proj: ID, rows: 3, maxRows: 3, short: true, waiting: 0, invalid: { n: 0, shards: [] }, failing: [], complete: false }]);
    expect(w.target.refillAt()).toBeNull();
    w.say(zero[1]!, "none");
    w.all();
    expect(w.target.refillAt()).toBe(0);
    expect(w.driver.transaction(() => w.target.refill(w.now))).toEqual([{ proj: ID, b: 0 }, { proj: ID, b: 1 }]);
    w.all();
    expect(w.table()).toHaveLength(3);
    // One of the two that were left out has the room now, and the other one waits: at most once a minute.
    expect(w.target.status()[0]).toMatchObject({ rows: 3, short: true });
    w.say(zero[0]!, "none");
    w.pull(0);
    expect(w.target.refillAt()).toBe(w.now + HOP_REFILL_MS);
    expect(w.driver.transaction(() => w.target.refill(w.now + 1))).toEqual([]);
    w.now += HOP_REFILL_MS;
    w.driver.transaction(() => w.target.refill(w.now));
    w.all();
    expect(w.table()).toEqual(w.truth());
    expect(w.target.status()[0]).toMatchObject({ short: false, complete: true });
    w.close();
  });

  it("what waits for room is read by its own time only at the end of the bucket: a lane on its way there goes on by itself", () => {
    const w = new World(define({ maxRows: 1 }));
    const [a, b] = w.names(0, 2) as [string, string];
    w.say(a, { n: 1 });
    w.say(b, { n: 1 });
    w.all();
    w.say(a, "none");
    w.pull(0);
    expect(w.target.refillAt()).toBe(0);
    // The bucket is compared again: `refill` has no lane to move, so the alarm must not come for it either.
    w.driver.exec("UPDATE _ember_proj_lanes SET step = 'fill' WHERE b = 0");
    expect(w.target.refillAt()).toBeNull();
    expect(w.driver.transaction(() => w.target.refill(w.now))).toEqual([]);
    w.close();
  });

  it("a lower one deletes nothing", () => {
    const w = new World();
    for (const s of w.names(0, 3)) w.say(s, { n: 1 });
    w.all();
    w.boot(define({ maxRows: 1 }));
    w.say(w.names(0, 1)[0]!, { n: 2 });
    w.all();
    expect(w.table()).toEqual(w.truth());
    w.close();
  });
});

describe("the notice", () => {
  it("is owed on disk from the change to the receipt, and comes more slowly while nobody asks", () => {
    const w = new World();
    const [a, b] = w.names(0, 2) as [string, string];
    const { feed } = w.buckets[0]!.rows;
    const tell = () => w.buckets[0]!.tx(() => feed.notice(w.now)).map((x) => x.proj);
    w.say(a, { n: 1 });
    expect(feed.nextAt()).toBe(w.now + HOP_NOTICE_MS);
    w.say(b, { n: 1 });
    expect(tell()).toEqual([]);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      w.now = feed.nextAt()!;
      expect(tell()).toEqual([ID]);
      waits.push(feed.nextAt()! - w.now);
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60].map((s) => s * 1_000));
    expect(Math.max(...waits)).toBe(HOP_NOTICE_MAX_MS);
    w.pull(0);
    expect(feed.nextAt()).toBeNull();
    // An answer that was not applied: the question before it comes again, and gets the same rows.
    w.say(a, { n: 2 });
    w.answer(0);
    expect(feed.nextAt()).toBe(w.now + HOP_NOTICE_MS);
    expect(w.answer(0).answer).toMatchObject({ rows: [{ shard: a, value: '{"n":2}' }] });
    w.pull(0);
    expect(feed.nextAt()).toBeNull();
    expect(w.table()).toEqual(w.truth());
    w.close();
  });

  it("comes more slowly too while `global:main` asks and cannot use the answers; the status says so until it can", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.all();
    const { feed } = w.buckets[0]!.rows;
    w.say(a, { n: 1 });
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      w.now = feed.nextAt()!;
      w.buckets[0]!.tx(() => feed.notice(w.now));
      // It gets the row, and does not apply it: its next question is the same one.
      expect(w.answer(0).answer).toMatchObject({ rows: [{ shard: a }] });
      w.driver.transaction(() => w.target.failed(ID, 0, "no"));
      waits.push(feed.nextAt()! - w.now);
    }
    // The first question is the receipt of what came before it.
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60].map((s) => s * 1_000));
    expect(w.target.status()[0]).toMatchObject({ failing: [{ b: 0, error: "no" }], complete: false });
    w.pull(0);
    expect(feed.nextAt()).toBeNull();
    expect(w.target.status()[0]).toMatchObject({ rows: 1, failing: [], complete: true });
    w.close();
  });

  it("has its alarm once `global:main` asked with a token that the bucket does not know, and then died: a row that comes later goes out with it", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.say(a, { n: 1 });
    w.pull(0);
    const bucket = w.buckets[0]!;
    bucket.wipe();
    bucket.ready();
    bucket.alarm = null;
    expect(w.answer(0).answer).toMatchObject({ over: true });
    expect(bucket.alarm).toBe(w.now + HOP_NOTICE_MS);
    // The time of the notice stands already, so the row sets none.
    w.say(a, { n: 2 });
    expect(bucket.fires()).toEqual([ID]);
    w.close();
  });

  it("comes a second after an answer again, however many were lost before it: the alarm is brought back to it", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.pull(0);
    const bucket = w.buckets[0]!;
    w.say(a, { n: 1 });
    for (let i = 0; i < 8; i++) expect(bucket.fires()).toEqual([ID]);
    expect(bucket.alarm).toBe(w.now + HOP_NOTICE_MAX_MS);
    // `global:main` asks at last, gets the row, and dies before it has applied it.
    expect(w.answer(0).answer).toMatchObject({ rows: [{ shard: a }] });
    expect(bucket.alarm).toBe(w.now + HOP_NOTICE_MS);
    expect(bucket.fires()).toEqual([ID]);
    w.close();
  });

  it("that nobody follows ends the feed, unless somebody asked since it went out", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.say(a, { n: 1 });
    w.pull(0);
    const { rows, tx, feed, news } = w.buckets[0]!;
    const notice = () => tx(() => ((w.now = rows.feed.nextAt()!), rows.feed.notice(w.now)));
    const late = (given: ReturnType<typeof notice>) => tx(() => given.forEach((x) => rows.feed.drop(x)));
    // The one before had no table. The next one starts, and reads the bucket by itself, before that answer is here.
    for (const asks of [() => w.pull(0), () => w.answer(0), () => w.answer(0, { token: null, follow: true })]) {
      w.say(a, { n: w.now });
      const given = notice();
      asks();
      late(given);
      expect(feed()).toBeDefined();
      w.pull(0);
      w.say(a, { n: w.now + 1 });
      expect(news()).toEqual([a]);
      w.pull(0);
      expect(w.table()).toEqual(w.truth());
    }
    // A question that is a receipt and has nothing to say.
    w.say(a, { n: -1 });
    w.apply(0, w.answer(0));
    const given = notice();
    expect(w.answer(0).answer).toMatchObject({ rows: [], gone: [] });
    late(given);
    expect(feed()).toBeDefined();
    w.say(a, { n: -2 });
    late(notice());
    expect([feed(), news()]).toEqual([undefined, []]);
    w.close();
  });

  it("a repeat, a failure that keeps the row, and a projection without a target owe nothing", () => {
    const w = new World();
    const [a, c] = w.names(0, 2) as [string, string];
    w.say(a, { n: 1 });
    w.pull(0);
    for (const says of [{ n: 1 }, "failing"] as const) w.say(a, says);
    expect(w.buckets[0]!.rows.feed.nextAt()).toBeNull();
    // The value that comes after the failure is the one that a reader saw all along.
    w.say(a, { n: 1 });
    expect(w.buckets[0]!.news()).toEqual([]);
    w.buckets[0]!.driver.exec("DELETE FROM _ember_proj_feed");
    w.say(c, { n: 1 }, { to: false });
    expect(w.buckets[0]!.feed()).toBeUndefined();
    w.close();
  });

  it("a feed that nobody came for starts over once it is too long", () => {
    const w = new World();
    const [a] = w.names(0, 1) as [string];
    w.say(a, { n: 1 });
    w.pull(0);
    const { driver, rows, tx, feed } = w.buckets[0]!;
    w.say(a, { n: 2 });
    driver.exec("INSERT INTO _ember_proj_news (proj, shard) WITH RECURSIVE x(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM x WHERE i <= ?) SELECT ?, 'org:x' || i FROM x", HOP_FEED_MAX, ID);
    const { token } = feed()!;
    tx(() => rows.feed.notice(w.now + HOP_NOTICE_MS));
    expect(feed()!.token).not.toBe(token);
    expect(w.buckets[0]!.news()).toEqual([]);
    w.pull(0);
    expect(w.table()).toEqual([`${a}=2`]);
    w.close();
  });
});

describe("a bucket that runs the version before the feed for a while", () => {
  it("leaves what it does in the feed: a value, a failure, a shard that is empty or erased, and a sweep", () => {
    const w = new World();
    const names = w.names(0, 7) as [string, string, string, string, string, string, string];
    const [a, b, c, d, e, f, g] = names;
    for (const s of names.slice(0, 6)) w.say(s, { n: 1 });
    w.all();
    const bucket = w.buckets[0]!;
    bucket.run("earlier");
    // A repeat, and a failure that keeps the value: no news from it either.
    w.say(b, { n: 1 });
    w.say(b, "failing");
    expect(bucket.news()).toEqual([]);
    w.say(a, { n: 2 });
    w.say(c, "none");
    bucket.tx(() => bucket.rows.forget(d, w.now));
    w.say(g, { n: 1 });
    expect(bucket.news()).toEqual([a, c, d, g].sort());
    const { inc } = bucket.registry.announce(ID, 2, "");
    w.build = 2;
    for (const s of [a, b, e, g]) w.say(s, { n: 3 });
    bucket.registry.ready(ID, 2, inc, "");
    // `f` was not found by the build.
    bucket.tx(() => bucket.rows.work(10, w.now));
    expect(bucket.news()).toEqual([...names].sort());
    bucket.run("this");
    // Nobody gave the entries a time. They are due.
    expect(bucket.rows.feed.nextAt()).toBe(0);
    expect(bucket.tx(() => bucket.rows.feed.notice(w.now))).toMatchObject([{ proj: ID, tries: 1 }]);
    w.pull(0);
    expect(w.table()).toEqual([a, b, e, g].sort().map((s) => `${s}=3`));
    expect(w.table()).toEqual(w.truth());
    expect(bucket.rows.feed.nextAt()).toBeNull();
    expect(f).toBeDefined();
    w.close();
  });

  it("a projection that it removes, or whose build it takes back, starts over", () => {
    const w = new World();
    const [a, b] = w.names(0, 2) as [string, string];
    w.say(a, { n: 1 });
    w.say(b, { n: 1 });
    w.all();
    const bucket = w.buckets[0]!;
    const token = () => bucket.feed()!.token;
    const back = () => {
      bucket.run("this");
      expect(bucket.rows.feed.nextAt()).toBe(0);
      w.pull(0);
      expect(w.table()).toEqual(w.truth());
    };
    // A finished build that did not find `b`, which the table lets go of; then the build is taken back, and `b` counts again.
    bucket.registry.ready(ID, 2, bucket.registry.announce(ID, 2, "").inc, "");
    w.build = 2;
    w.say(a, { n: 2 });
    w.apply(0, w.answer(0, w.target.ask(ID, 0, b)), true);
    w.pull(0);
    expect(w.table()).toEqual([`${a}=2`]);
    bucket.run("earlier");
    const before = token();
    bucket.registry.withdraw(ID, 2);
    expect(token()).not.toBe(before);
    back();
    expect(w.table()).toEqual([`${a}=2`, `${b}=1`]);
    bucket.run("earlier");
    bucket.registry.remove(ID, 2);
    bucket.tx(() => bucket.rows.work(10, w.now));
    back();
    expect(w.table()).toEqual([]);
    w.close();
  });
});

it("an import's step keeps the table and its tokens; a restore keeps neither", () => {
  const w = new World();
  const [a] = w.names(0, 1) as [string];
  w.say(a, { n: 1 });
  w.all();
  carryProjectionTargets(w.driver, w.epoch, "e-import");
  w.epoch = "e-import";
  w.boot();
  expect(w.table()).toEqual([`${a}=1`]);
  expect(w.lanes().map((l) => l.step)).toEqual(["follow", "follow"]);
  w.restore(copy(w.driver, MAIN_TABLES));
  expect(w.table()).toEqual([]);
  expect(w.lanes()).toEqual([]);
  w.close();
});

describe("what a start asks without a notice (#711)", () => {
  const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => i + from);
  const row = (w: World) => w.driver.exec("SELECT round_at, turn, full_by FROM _ember_proj_targets").rows[0];
  /** A table that has read its buckets to the end. */
  const ready = (n: number) => {
    const w = new World(P, n);
    w.start();
    return w;
  };

  for (const n of [1, 2, 3, 8, 64]) {
    it(`${n} buckets: all at first and after a deploy, none within 5 minutes, then ${Math.min(n, 2)}, in turn`, () => {
      const w = new World(P, n);
      expect(w.start()).toEqual(range(n));
      const kept = row(w);
      expect(w.start()).toEqual([]);
      w.now += HOP_ROUND_MS;
      expect(w.start()).toEqual([]);
      expect(row(w)).toEqual(kept);
      const asked: number[] = [];
      for (let i = 0; i < Math.ceil(n / 2); i++) {
        const now = w.late();
        expect(now).toHaveLength(Math.min(n, 2));
        asked.push(...now);
      }
      // Every bucket, after half as many starts.
      expect([...new Set(asked)].sort((a, b) => a - b)).toEqual(range(n));
      expect(w.start("v2")).toEqual([]);
      expect(w.late("v2")).toEqual(expect.arrayContaining(range(n)));
      expect(w.late("v2")).toHaveLength(Math.min(n, 2));
      w.close();
    });
  }

  it("a bucket that lost its data is found when its turn comes, at the latest after half as many starts as there are buckets", () => {
    for (const b of [0, 3, 7]) {
      const w = ready(8);
      const [a] = w.names(b, 1) as [string];
      w.say(a, { n: 1 });
      w.pull(b);
      w.buckets[b]!.wipe();
      let starts = 0;
      while (w.table().length) starts++, w.late();
      expect(starts).toBe(Math.floor(b / 2) + 1);
      w.close();
    }
  });

  it("or at the first late start after a deploy, whosever turn it is", () => {
    const w = ready(8);
    const [a] = w.names(7, 1) as [string];
    w.say(a, { n: 1 });
    w.pull(7);
    w.buckets[7]!.wipe();
    w.late("v2");
    expect(w.table()).toEqual([]);
    w.close();
  });

  it("the turn goes on over a check that was cut short: the same buckets again, not the first ones", () => {
    const w = ready(8);
    expect([w.late(), w.late()]).toEqual([[0, 1], [2, 3]]);
    const before = row(w);
    expect(w.late("v1", (b) => (b === 5 ? "never" : "well"))).toEqual([4, 5]);
    expect(row(w)).toEqual(before);
    // It is still due, however soon the next start is.
    expect([w.start(), w.late()]).toEqual([[4, 5], [6, 7]]);
    w.close();
  });

  it("a check of all buckets that was cut short is made by the next start, and only that counts as one", () => {
    const w = ready(8);
    w.late();
    expect(w.late("v2", (b) => (b === 6 ? "never" : "well"))).toHaveLength(8);
    expect(row(w)).toMatchObject({ full_by: "v1", turn: 2 });
    expect(w.start("v2")).toHaveLength(8);
    expect(row(w)).toMatchObject({ full_by: "v2", turn: 2 });
    expect(w.late("v2")).toEqual([2, 3]);
    w.close();
  });

  it("another number of buckets, or a new history: all are asked for everything, and then the turn goes on where it was", () => {
    const w = ready(8);
    for (let i = 0; i < 3; i++) w.late();
    expect(row(w)).toMatchObject({ turn: 6 });
    for (const [n, turn, next] of [[16, 6, [6, 7]], [5, 3, [3, 4]]] as const) {
      w.n = n;
      w.buckets.push(...Array.from({ length: Math.max(0, n - w.buckets.length) }, () => new Bucket(w)));
      expect(w.start("v1", () => "never")).toHaveLength(n);
      expect(w.start()).toHaveLength(n);
      expect(row(w)).toMatchObject({ turn });
      expect(w.late()).toEqual(next);
    }
    w.epoch = "e-next";
    expect(w.start()).toHaveLength(5);
    expect(w.late()).toEqual([0, 1]);
    w.close();
  });

  it("a bucket that cannot be reached holds back no turn: every start asks it, until it answers", () => {
    const w = ready(8);
    const down = (b: number) => (b === 1 ? "error" : "well") as "error" | "well";
    expect([w.late("v1", down), w.late("v1", down)]).toEqual([[0, 1], [2, 3, 1]]);
    // Also one that is not late, and a check of all.
    expect(w.start("v1", down)).toEqual([1]);
    expect(w.target.status()[0]).toMatchObject({ failing: [{ b: 1, error: "the network" }], complete: false });
    expect(w.late("v2", down)).toHaveLength(8);
    expect(row(w)).toMatchObject({ full_by: "v2" });
    expect([w.start("v2"), w.start("v2"), w.late("v2")]).toEqual([[1], [], [4, 5]]);
    w.close();
  });

  it("the check's own buckets come before those that failed, and of its own those that failed last", () => {
    const w = ready(16);
    const down = (b: number) => (b % 2 ? "error" : "well") as "error" | "well";
    expect(w.late("v2", down)).toEqual(range(16));
    expect(w.late("v2", down)).toEqual([0, 1, 3, 5, 7, 9, 11, 13, 15]);
    // All of them again: the healthy ones first.
    expect(w.late("v3", down)).toEqual([2, 4, 6, 8, 10, 12, 14, 0, 3, 5, 7, 9, 11, 13, 15, 1]);
    w.close();
  });

  for (const gone of [["_ember_proj_lanes"], ["_ember_proj_invalid"], ["_ember_proj_targets"], ["_ember_proj_lanes", "_ember_proj_invalid"]])
    it(`without ${gone.join(" and ")}, a start makes them all again and reads every bucket anew`, () => {
      const w = ready(4);
      const [a] = w.names(2, 1) as [string];
      w.say(a, { n: 1 });
      w.pull(2);
      for (const t of gone) w.driver.exec(`DROP TABLE ${t}`);
      expect(w.start()).toEqual(range(4));
      expect(w.table()).toEqual([`${a}=1`]);
      expect(w.target.status()[0]).toMatchObject({ rows: 1, complete: true });
      w.close();
    });

  it("a table from before has the new columns at its next start, which asks all; the version before can go on with it", () => {
    const w = ready(4);
    const [a] = w.names(2, 1) as [string];
    w.say(a, { n: 1 });
    w.pull(2);
    w.driver.exec("CREATE TABLE old AS SELECT proj, layout, epoch, round_at, refill_at FROM _ember_proj_targets");
    w.driver.exec("DROP TABLE _ember_proj_targets");
    w.driver.exec("CREATE TABLE _ember_proj_targets (proj TEXT PRIMARY KEY, layout TEXT NOT NULL, epoch TEXT NOT NULL, round_at REAL NOT NULL, refill_at REAL NOT NULL) WITHOUT ROWID");
    w.driver.exec("INSERT INTO _ember_proj_targets SELECT * FROM old");
    expect(w.start()).toEqual([]);
    expect(w.table()).toEqual([`${a}=1`]);
    expect(row(w)).toMatchObject({ turn: 0, full_by: null });
    expect(w.late()).toHaveLength(4);
    // What that version writes, after a rollback.
    w.driver.exec("DELETE FROM _ember_proj_targets");
    w.driver.exec("INSERT INTO _ember_proj_targets (proj, layout, epoch, round_at, refill_at) VALUES (?, ?, ?, 0, 0)", ID, JSON.stringify([4, "inc"]), w.epoch);
    expect(w.start()).toHaveLength(4);
    w.close();
  });
});

describe("random histories", () => {
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** Changes, lost answers, restores, wipes, erasures, other versions: never a row of another version or of one that was erased, and it all ends well. */
  function run(seed: number): void {
    const rnd = random(seed);
    const pick = <T>(l: readonly T[]): T => l[Math.floor(rnd() * l.length)]!;
    const codes = [define({ maxRows: 3 }), define({ version: 2, maxRows: 3 }), define({ maxRows: 50 })];
    const w = new World(codes[0]);
    const shards = [...w.names(0, 4), ...w.names(1, 3)];
    const erased = new Set<string>();
    let main = copy(w.driver, MAIN_TABLES);
    const saved = w.buckets.map((b) => ({ forgets: 0, rows: copy(b.driver, BUCKET_TABLES) }));
    const forgets = w.buckets.map(() => 0);
    const steps: Array<() => void> = [
      () => {
        const s = pick(shards);
        erased.delete(s);
        // "x" is what the table cannot take.
        w.say(s, rnd() < 0.2 ? "none" : rnd() < 0.15 ? "failing" : { n: rnd() < 0.15 ? "x" : Math.floor(rnd() * 4) });
      },
      () => {
        const b = Math.floor(rnd() * N);
        if (w.buckets[b]!.earlier) return;
        const x = w.answer(b);
        // Lost, or `global:main` stopped before it applied it.
        if (rnd() < 0.7) w.apply(b, x);
      },
      () => {
        const b = Math.floor(rnd() * N);
        if (!w.buckets[b]!.earlier) w.pull(b);
      },
      () => {
        const { earlier, rows, tx } = pick(w.buckets);
        if (earlier) return;
        // Its answer is "not followed", and comes at once or after somebody asked.
        const given = tx(() => rows.feed.notice(w.now));
        if (rnd() < 0.8) return;
        const b = w.buckets.findIndex((x) => x.rows === rows);
        const asked = given.length > 0 && rnd() < 0.5;
        if (asked) w.answer(b);
        tx(() => given.forEach((x) => rows.feed.drop(x)));
        if (asked) expect(w.buckets[b]!.feed()).toBeDefined();
        // Who says so has no table.
        else if (given.length) w.driver.exec("DELETE FROM _ember_meta WHERE key = 'version'"), w.boot(define({ to: undefined, maxRows: undefined })), w.boot(pick(codes));
      },
      () => {
        const b = pick(w.buckets);
        b.run(b.earlier ? "this" : "earlier");
      },
      () => {
        if (rnd() < 0.5) return;
        const s = pick(shards);
        forgets[partitionOf(s, N)]!++;
        const { earlier, rows, tx } = w.of(s);
        // `global:main` cannot ask it, so nobody says that the tenant is gone from the table.
        if (earlier) return void tx(() => rows.forget(s, w.now));
        w.forget(s);
        erased.add(s);
      },
      () => void (w.now += Math.floor(rnd() * 90_000)),
      () => void w.driver.transaction(() => w.target.refill(w.now)),
      () => w.boot(rnd() < 0.6 ? w.code : pick(codes)),
      () => void (main = copy(w.driver, MAIN_TABLES)),
      () => {
        if (rnd() < 0.5) w.restore(main);
      },
      () => {
        const b = Math.floor(rnd() * N);
        saved[b] = { forgets: forgets[b]!, rows: copy(w.buckets[b]!.driver, BUCKET_TABLES) };
      },
      () => {
        const b = Math.floor(rnd() * N);
        // One that is set back to before a `forget` has the shard itself (§2 says what an operator does then).
        if (rnd() < 0.5 || saved[b]!.forgets !== forgets[b]) return;
        put(w.buckets[b]!.driver, saved[b]!.rows);
        w.buckets[b]!.open();
      },
      () => {
        if (rnd() < 0.7) return;
        const b = pick(w.buckets);
        b.wipe();
        b.ready();
      },
    ];
    const check = (when: string) => {
      const table = w.table();
      for (const s of erased) expect(table.some((r) => r.startsWith(`${s}=`)), `${when}: ${s} was erased`).toBe(false);
      expect(w.driver.exec("SELECT COALESCE(SUM(rows), 0) AS n FROM _ember_proj_lanes").rows[0]!.n, when).toBe(table.length);
      if (w.code.manifest.maxRows === 3) expect(table.length, when).toBeLessThanOrEqual(Math.max(3, last));
      last = table.length;
    };
    let last = 0;
    for (let i = 0; i < 60; i++) {
      steps[Math.min(steps.length - 1, Math.floor(rnd() * 1.3 * steps.length) % steps.length)]!();
      check(`seed ${seed}, step ${i}`);
    }
    // At rest.
    w.buckets.forEach((b) => b.run("this"));
    w.boot(codes[2]);
    for (let i = 0; i < 3; i++) {
      w.all();
      w.now += HOP_REFILL_MS + PROJECTION_GONE_MS;
      w.driver.transaction(() => w.target.refill(w.now));
    }
    w.all();
    check(`seed ${seed}, at rest`);
    expect(w.table(), `seed ${seed}`).toEqual(w.truth());
    for (const b of w.buckets) expect(b.rows.feed.nextAt(), `seed ${seed}`).toBeNull();
    const [status] = w.target.status();
    expect(status, `seed ${seed}`).toMatchObject({ short: false, waiting: 0, failing: [], complete: status!.invalid.n === 0 });
    w.close();
  }
  it("200 of them", () => {
    for (let seed = 1; seed <= 200; seed++) run(seed);
  }, 60_000);
});
