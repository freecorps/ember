// A projection's named target without a runtime (docs/design/projections.md §2.1, #249 slice B4): the feed of the buckets and the table
// of `global:main`, by hand and in random histories of the real SQL. The exhaustive model of what they decide is
// packages/runtime/test/projection-model/hop.ts.
import { describe, expect, it } from "vitest";
import {
  carryProjectionTargets,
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
    this.rows = new ProjectionBucket(this.driver, this.registry, undefined, () => `f${this.w.nonces++}`);
  }
  ready(build = 1): void {
    this.registry.ready(ID, build, this.registry.announce(ID, build, "").inc, "");
  }
  tx = <T>(fn: () => T): T => this.driver.transaction(fn);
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
const MAIN_TABLES = ["projection:summary", "_ember_proj_targets", "_ember_proj_lanes"];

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
  constructor(code = P) {
    this.code = code;
    this.buckets = Array.from({ length: N }, () => new Bucket(this));
    this.boot();
  }
  /** `global:main` starts with this code. */
  boot(code = this.code): void {
    this.code = code;
    const list = code.manifest.to ? [code] : [];
    this.engine = createEngine({ schema: withProjectionTables(base, list), functions: functions(() => list), driver: this.driver, now: () => this.now, shardName: () => "global:main" });
    this.engine.migrate();
    this.target = new ProjectionTarget(this.driver, list, { n: N, incarnation: "inc" });
    this.driver.transaction(() => this.target.open(this.epoch));
  }
  of = (shard: string) => this.buckets[partitionOf(shard, N)]!;
  names = (b: number, n: number, from = 0): string[] => Array.from({ length: 10 * n + 20 }, (_, i) => `org:${String(i + from).padStart(6, "0")}`).filter((s) => partitionOf(s, N) === b).slice(0, n);
  /** A shard's call, sent again as `held` says. */
  say(shard: string, says: { n: number } | "none" | "failing", o: { version?: number; to?: boolean } = {}): void {
    const s = this.known.get(shard) ?? { nonce: `n${this.nonces++}`, held: null, v: 0 };
    this.known.set(shard, s);
    s.v++;
    for (let i = 0; i < 4; i++) {
      const body = typeof says === "object" ? { says: "value" as const, value: says, order: { n: gidxKeyOf([says.n]) } } : { says };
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
  /** What an operator's `forget` does: the bucket first, then the question about that shard. */
  forget(shard: string): void {
    const b = partitionOf(shard, N);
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
    return this.buckets.flatMap((b) => b.driver.exec("SELECT p.shard, p.value FROM _ember_proj p JOIN _ember_gidx_indexes i ON i.ix = p.ix WHERE i.index_id = ? AND p.build >= i.ready AND p.gone IS NULL AND p.failing < 2 AND p.version = ?", ID, this.code.manifest.version).rows.map((r) => `${String(r.shard)}=${(JSON.parse(r.value as string) as { n: number }).n}`)).sort();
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
    for (const [o, e] of bad) expect(() => define(o), JSON.stringify(o)).toThrow(e);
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

  it("a row that the table cannot take is left out and named, and the others come", () => {
    const w = new World();
    const [a, b] = w.names(0, 2) as [string, string];
    w.say(a, { n: 1 });
    w.say(b, { n: 2 });
    w.all();
    w.say(a, { n: "text" } as unknown as { n: number });
    w.say(b, { n: 3 });
    const r = w.apply(0, w.answer(0));
    expect(r).toMatchObject({ stale: false, invalid: [a] });
    expect(w.table()).toEqual([`${b}=3`]);
    expect(w.lanes()[0]!.rows).toBe(1);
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
    expect(w.target.status()).toEqual([{ proj: ID, rows: 3, maxRows: 3, short: true, waiting: 0 }]);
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
    expect(w.target.status()[0]).toMatchObject({ short: false });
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
    const tell = () => w.buckets[0]!.tx(() => feed.notice(w.now));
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
    expect(w.answer(0).answer).toMatchObject({ rows: [{ shard: a, value: { n: 2 } }] });
    w.pull(0);
    expect(feed.nextAt()).toBeNull();
    expect(w.table()).toEqual(w.truth());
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
    w.buckets[0]!.tx(() => w.buckets[0]!.rows.feed.drop(ID));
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
        w.say(s, rnd() < 0.2 ? "none" : rnd() < 0.15 ? "failing" : { n: Math.floor(rnd() * 4) });
      },
      () => {
        const b = Math.floor(rnd() * N);
        const x = w.answer(b);
        // Lost, or `global:main` stopped before it applied it.
        if (rnd() < 0.7) w.apply(b, x);
      },
      () => w.pull(Math.floor(rnd() * N)),
      () => {
        const b = Math.floor(rnd() * N);
        w.buckets[b]!.tx(() => w.buckets[b]!.rows.feed.notice(w.now));
      },
      () => {
        if (rnd() < 0.5) return;
        const s = pick(shards);
        w.forget(s);
        erased.add(s);
        forgets[partitionOf(s, N)]!++;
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
    w.close();
  }
  it("200 of them", () => {
    for (let seed = 1; seed <= 200; seed++) run(seed);
  }, 60_000);
});
