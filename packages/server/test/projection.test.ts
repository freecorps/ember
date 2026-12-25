// Projections without a runtime (docs/design/projections.md, #249): the definition's checks, `map` in the engine, and the two sides
// over SQL, by hand and in random histories of the real code. The exhaustive model of what they decide is
// packages/runtime/test/projection-model.
import { describe, expect, it, vi } from "vitest";
import {
  checkProjections,
  createEngine,
  defineProjection,
  defineSchema,
  defineShard,
  defineTable,
  GIDX_BUCKET_DDL,
  GidxBucket,
  gidxKeyOf,
  moduleEnv,
  mutationGeneric,
  PROJECTION_BUCKET_DDL,
  PROJECTION_GONE_MS,
  ProjectionBucket,
  ProjectionSource,
  v,
  type ProjectionCall,
  type ProjectionDefinition,
  type ProjectionListed,
  type ProjectionReply,
  makeConvexId,
} from "../src/index.ts";
import { createNodeSqliteDriver, type NodeSqliteDriver } from "../src/testing.ts";

type Db = {
  insert(t: string, d: unknown): string;
  patch(id: string, f: unknown): void;
  delete(id: string): void;
  get(id: string): { amount: number } | null;
  query(t: string): { collect(): Array<{ _id: string; amount: number }>; first(): { plan: string } | null };
  aggregate(t: string, n: string): { get(group: unknown[]): { sum: { amount: number } } | null };
  sql(s: TemplateStringsArray): unknown[];
};
const schema = defineSchema({
  tables: {
    orders: defineTable({ amount: v.number() }).aggregate("total", { by: [], sum: ["amount"] }),
    accounts: defineTable({ plan: v.string() }),
    notes: defineTable({ body: v.string() }),
    settings: defineTable({ n: v.number() }).replicated(),
  },
});
const functions = {
  t: {
    put: mutationGeneric({ args: { table: v.string(), doc: v.any() }, handler: (ctx, a) => (ctx.db as unknown as Db).insert(a.table, a.doc) }),
    patch: mutationGeneric({ args: { id: v.string(), f: v.any() }, handler: (ctx, a) => void (ctx.db as unknown as Db).patch(a.id, a.f) }),
    del: mutationGeneric({ args: { id: v.string() }, handler: (ctx, a) => void (ctx.db as unknown as Db).delete(a.id) }),
  },
};
const VALUE = v.object({ n: v.number(), plan: v.nullable(v.string()) });
const map = (ctx: { db: unknown }) => {
  const db = ctx.db as Db;
  return { n: db.query("orders").collect().reduce((n, o) => n + o.amount, 0), plan: db.query("accounts").first()?.plan ?? null };
};
const options = { from: ["orders", "accounts"], shard: "org", version: 1, debounceMs: 1_000, value: VALUE, orderBy: ["n", "plan"] as const, map };
type Options = Parameters<typeof defineProjection>[1];
const define = (o: Record<string, unknown> = {}, name = "summary") => defineProjection(name, { ...options, ...o } as unknown as Options) as unknown as ProjectionDefinition;

describe("the definition", () => {
  it("its manifest, and what a deploy sees changing", () => {
    const { manifest } = define();
    expect(manifest).toMatchObject({ name: "summary", version: 1, shard: "org", from: ["orders", "accounts"], debounceMs: 1_000, orderBy: ["n", "plan"], id: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(define({ debounceMs: undefined }).manifest.debounceMs).toBe(5_000);
    const same = [{ version: 2 }, { debounceMs: 9_000 }, { from: ["accounts", "orders"] }, { orderBy: ["plan", "n"] }, { map: () => null }, { value: v.object({ plan: v.nullable(v.string()), n: v.number() }) }];
    for (const o of same) expect(define(o).manifest.digest, JSON.stringify(o)).toBe(manifest.digest);
    const other = [{ from: ["orders"] }, { shard: "team" }, { orderBy: ["n"] }, { value: v.object({ n: v.number(), plan: v.string() }) }];
    for (const o of other) expect(define(o).manifest.digest, JSON.stringify(o)).not.toBe(manifest.digest);
    expect(define({}, "other").manifest.id).not.toBe(manifest.id);
  });

  it("refuses what it cannot keep", () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ from: [] }, /from:/],
      [{ from: ["orders", "orders"] }, /from:/],
      [{ from: "orders" }, /from:/],
      [{ shard: "org:1" }, /shard:/],
      [{ version: 0 }, /version:/],
      [{ version: 1.5 }, /version:/],
      [{ debounceMs: 999 }, /debounceMs:/],
      [{ debounceMs: Number.NaN }, /debounceMs:/],
      [{ debounceMs: 3_600_001 }, /debounceMs:/],
      [{ map: undefined }, /map:/],
      [{ value: v.number() }, /value:/],
      [{ value: undefined }, /value:/],
      [{ orderBy: ["nope"] }, /no field "nope"/],
      [{ orderBy: ["toString"] }, /no field "toString"/],
      [{ orderBy: ["n"], value: v.object({ n: v.optional(v.number()) }) }, /n is optional/],
      [{ orderBy: ["n"], value: v.object({ n: v.array(v.number()) }) }, /n has to be a string/],
      [{ orderBy: ["n"], value: v.object({ n: v.union(v.number(), v.any()) }) }, /n has to be a string/],
      [{ value: v.object({ n: v.number().default(0) }), orderBy: [] }, /value: \.default\(\) is for function arguments/],
      [{ to: "global:main" }, /to needs maxRows/],
      [{ maxRows: 10 }, /maxRows is for a projection with to/],
      [{ window: 1 }, /unknown option "window"/],
    ];
    for (const [o, why] of bad) expect(() => define(o), JSON.stringify(o)).toThrow(why);
    for (const name of ["", "1a", "a-b", "a".repeat(65)]) expect(() => define({}, name), name).toThrow(/a name is/);
  });

  it("against the schema and the other projections", () => {
    const check = (...p: unknown[]) => checkProjections(p as ProjectionDefinition[], schema.manifest);
    expect(check(define(), define({}, "other"))).toHaveLength(2);
    expect(() => check(define(), define())).toThrow(/Two projections are named summary/);
    expect(() => check(define({ from: ["orders", "gone"] }))).toThrow(/no table gone/);
    expect(() => check(define({ from: ["toString"] }))).toThrow(/no table toString/);
    expect(() => check(define({ from: ["settings"] }))).toThrow(/settings is \.replicated\(\)/);
    // The kinds of shard that the schema names, when it names any: a wrong one would have no rows, and nobody would say so.
    const placed = defineSchema({
      tables: { orders: defineTable({ org: v.string() }).shard("org", "org"), accounts: defineTable({ plan: v.string() }), mine: defineTable({ user: v.string() }).shard("user", "user") },
      shards: { org: defineShard({ key: v.string() }), user: defineShard({ key: v.string() }) },
    }).manifest;
    expect(checkProjections([define(), define({ from: ["accounts"], shard: "global" }, "other")], placed)).toHaveLength(2);
    expect(() => checkProjections([define({ shard: "orgs" })], placed)).toThrow(/no shards of the kind orgs \(it has org, user\)/);
    expect(() => checkProjections([define({ from: ["orders", "mine"] })], placed)).toThrow(/mine is in the shards of user, not in those of org/);
    expect(() => check({ name: "summary" })).toThrow(/what defineProjection/);
    expect(() => check(...Array.from({ length: 33 }, (_, i) => define({}, `p${i}`)))).toThrow(/at most 32/);
  });
});

describe("`map` in the engine", () => {
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema, functions, driver });
  engine.migrate();
  const id = engine.runMutation("t:put", { table: "orders", doc: { amount: 5 } }).value as string;
  const note = engine.runMutation("t:put", { table: "notes", doc: { body: "x" } }).value as string;
  const run = (o: Record<string, unknown>) => engine.runProjection(define({ orderBy: [], ...o }));
  const n = (of: (db: Db) => number, o: Record<string, unknown> = {}) => run({ value: v.object({ n: v.number() }), map: (ctx: { db: Db }) => ({ n: of(ctx.db) }), ...o });

  it("gives the value as JSON and the keys of its order", () => {
    expect(engine.runProjection(define())).toEqual({ value: { n: 5, plan: null }, order: { n: gidxKeyOf([5]), plan: gidxKeyOf([null]) } });
  });
  it("may read an id of a table number that the shard does not know (#803): nothing, whatever `.replicated()` tables there are, and give it back", () => {
    const foreign = makeConvexId(10_001);
    expect(n((db) => (db.get(foreign) === null && (db as unknown as { normalizeId(t: string, id: string): unknown }).normalizeId("accounts", foreign) === foreign ? 1 : 0)).value).toEqual({ n: 1 });
    expect(run({ value: v.object({ id: v.id("accounts") }), map: () => ({ id: foreign }) }).value).toEqual({ id: foreign });
  });
  it("reads the tables of `from` by every way there is, and no other", () => {
    expect(n((db) => db.aggregate("orders", "total").get([])!.sum.amount).value).toEqual({ n: 5 });
    expect(n((db) => db.get(id)!.amount).value).toEqual({ n: 5 });
    expect(n((db) => db.sql`SELECT * FROM orders`.length).value).toEqual({ n: 1 });
    const reads: ((db: Db) => unknown)[] = [(db) => db.query("notes").collect(), (db) => db.get(note), (db) => db.sql`SELECT * FROM notes`, (db) => db.query("notes")];
    for (const read of reads) expect(() => n((db) => (read(db), 1))).toThrow(/map read notes, which from does not name/);
    expect(() => n((db) => db.aggregate("orders", "total").get([])!.sum.amount, { from: ["accounts"] })).toThrow(/map read orders__total/);
  });
  it("reads no env, a public var neither: a change of it would not make the row due", () => {
    const env = moduleEnv({ publicEnv: ["PATH"] });
    expect(() => n(() => (env.PATH, 1))).toThrow(/projection summary read env PATH: map may read none/);
    expect(n(() => Object.keys(env).length + ("PATH" in env ? 1 : 0)).value).toEqual({ n: 0 });
  });
  it("writes nothing, waits for nothing, and gives what it declared", () => {
    expect(() => n((db) => (db.insert("orders", { amount: 1 }), 1))).toThrow(/not a function/);
    expect(() => run({ map: async () => ({ n: 1, plan: null }) })).toThrow(/synchronous/);
    expect(() => run({ map: () => ({ n: "1", plan: null }) })).toThrow(/another value than declared: .*n/);
    expect(() => run({ map: () => ({ n: 1, plan: "é".repeat(1_024) }) })).toThrow(/bytes as JSON \(limit 2048\)/);
    let kept: Db | undefined;
    n((db) => ((kept = db), 1));
    expect(() => kept!.query("orders").collect()).toThrow();
  });
});

// ------------------------------------------------------------------------------------------------ the two sides

const V1 = define();
const V2 = define({ version: 2, map: (ctx: { db: unknown }) => ({ ...map(ctx), n: map(ctx).n + 1_000 }) });
const ID = V1.manifest.id;
type Snapshot = { version: number; tables: Array<{ name: string; sql: string; rows: Array<Record<string, never>> }> };

class World {
  now = 1_000_000;
  nonces = 0;
  build = 1;
  code: ProjectionDefinition | null = V1;
  driver!: NodeSqliteDriver;
  registry!: GidxBucket;
  bucket!: ProjectionBucket;
  readonly shards: Shard[];
  constructor(shards = 1) {
    this.wipe();
    const { inc } = this.registry.announce(ID, 1, "");
    this.registry.ready(ID, 1, inc, "");
    this.shards = Array.from({ length: shards }, (_, i) => new Shard(`org:${i}`, this));
  }
  wipe(): void {
    this.driver?.close();
    this.driver = createNodeSqliteDriver();
    for (const s of [...GIDX_BUCKET_DDL, ...PROJECTION_BUCKET_DDL]) this.driver.exec(s);
    this.registry = new GidxBucket(this.driver, () => `i${this.nonces++}`, undefined, () => this.now);
    this.bucket = new ProjectionBucket(this.driver, this.registry, undefined, () => `f${this.nonces++}`);
  }
  close(): void {
    for (const x of [this, ...this.shards]) x.driver.close();
  }
  receive(shard: Shard, call: ProjectionCall): ProjectionReply {
    return this.driver.transaction(() => this.bucket.receive({ ...call, shard: shard.name }, this.now));
  }
  asked = () => ({ proj: ID, build: this.build, version: this.code!.manifest.version });
  get(shards = this.shards.map((s) => s.name)) {
    return this.bucket.get({ ...this.asked(), shards }, this.now);
  }
  /** The tenant is deleted: what the app calls after its rows went. */
  forget(shard: string): void {
    this.driver.transaction(() => this.bucket.forget(shard, this.now));
  }
  /** Shards with something in clear here. */
  clear(): unknown[] {
    return this.driver.exec("SELECT shard FROM _ember_proj WHERE value <> 'null' UNION SELECT shard FROM _ember_proj_ord ORDER BY shard").rows.map((r) => r.shard);
  }
  /** Every page of a list, `limit` rows each. */
  list(order: string | null, desc = false, limit = 2): { rows: ProjectionListed[]; complete: boolean; failing: number } {
    const rows: ProjectionListed[] = [];
    for (;;) {
      const last = rows.at(-1);
      const page = this.bucket.list({ ...this.asked(), order, desc, limit, after: last ? { key: last.key, shard: last.shard } : null }, this.now);
      rows.push(...page.rows);
      if (!page.more) return { rows, complete: page.complete, failing: page.failing };
    }
  }
  /** Every shard with something due sends it, until there is nothing. */
  drain(): ProjectionCall[] {
    const calls: ProjectionCall[] = [];
    for (const s of this.shards)
      for (let turn = 0; ; turn++) {
        if (turn > 50) throw new Error(`${s.name} never ends: ${JSON.stringify(s.source.lag(ID))}`);
        const at = s.source.nextAt();
        // One whose `map` fails is tried for ever.
        if (at === null || (s.broken && !s.empty && s.source.lag(ID).failing)) break;
        this.now = Math.max(this.now, at);
        calls.push(...s.send(s.run()));
      }
    return calls;
  }
  /** A deploy: announced, then in every shard of `on`. */
  deploy(code = this.code, on = this.shards): string {
    this.build++;
    const { inc } = this.registry.announce(ID, this.build, "");
    this.code = code;
    for (const s of on) s.boot();
    return inc;
  }
  /** The walk of the build, to its end. False: another build is needed. */
  walk(inc: string): boolean {
    this.drain();
    for (const s of this.shards) if (s.source.builds().get(ID)! < this.build) throw new Error(`${s.name} is not done`);
    return this.registry.ready(ID, this.build, inc, "");
  }
  sweep(): void {
    for (let turn = 0; ; turn++) {
      const at = this.bucket.nextAt(this.now);
      if (at === null) return;
      if (turn > 100) throw new Error("the sweep never ends");
      this.now = Math.max(this.now, at);
      this.driver.transaction(() => this.bucket.work(2, this.now));
    }
  }
}

class Shard {
  readonly driver = createNodeSqliteDriver();
  private readonly engine = createEngine({ schema, functions, driver: this.driver });
  source!: ProjectionSource;
  version = 0;
  epoch = "e0";
  private epochs = 0;
  runs = 0;
  /** `map` throws, with this. */
  broken: string | null = null;
  constructor(
    readonly name: string,
    readonly world: World,
  ) {
    this.engine.migrate();
    this.boot();
  }
  /** What it runs is the world's version of now. */
  boot(): void {
    const { world } = this;
    const { build, code } = world;
    this.code = code;
    this.source = new ProjectionSource(this.driver, {
      projections: code ? [code.manifest] : [],
      buildOf: () => build,
      backoffMs: (n) => 1_000 * 2 ** n,
      empty: (t) => !this.driver.exec(`SELECT 1 AS x FROM "${t}" LIMIT 1`).rows.length,
      nonce: () => `n${world.nonces++}`,
    });
    this.driver.transaction(() => this.source.open(this.epoch, world.now));
  }
  code: ProjectionDefinition | null = null;
  commit(fn: "put" | "patch" | "del", args: unknown): string {
    return this.driver.transaction(() => {
      const r = this.engine.runMutation(`t:${fn}`, args);
      if (r.changes.length) {
        this.version++;
        this.source.touched(new Set(r.changes.map((c) => c.table)), this.world.now);
      }
      return r.value as string;
    });
  }
  put = (amount: number) => this.commit("put", { table: "orders", doc: { amount } });
  /** The mark's window is over: `map` runs, and its call begins. Null: nothing is due. */
  run(): ProjectionCall | null {
    const due = this.driver.transaction(() => this.source.begin(this.world.now));
    if (!due) return null;
    return this.driver.transaction(() =>
      this.source.call(due.id, this.version, this.world.now, () => {
        this.runs++;
        if (this.broken) throw new Error(this.broken);
        return this.engine.runProjection(this.code!);
      }),
    );
  }
  /** The call to send next, at once. */
  answer(call: ProjectionCall, r: ProjectionReply): ProjectionCall | null {
    return this.driver.transaction(() => this.source.answer(call, r, this.world.now));
  }
  fail(call: ProjectionCall, error = "no answer"): void {
    this.driver.transaction(() => this.source.failed(call, error, this.world.now));
  }
  /** `call`, and those that its answers ask for. */
  send(call: ProjectionCall | null): ProjectionCall[] {
    const sent: ProjectionCall[] = [];
    for (; call; call = this.answer(call, this.world.receive(this, call))) sent.push(call);
    return sent;
  }
  /** Every row of the tenant. */
  clear(): void {
    for (const t of ["orders", "accounts"]) for (const { _id: id } of this.driver.exec(`SELECT _id FROM ${t}`).rows) this.commit("del", { id });
  }
  get empty(): boolean {
    return !this.driver.exec("SELECT 1 AS x FROM orders UNION ALL SELECT 1 FROM accounts").rows.length;
  }
  truth = () => this.engine.runProjection(this.code!).value;
  snapshot(): Snapshot {
    const tables = this.driver.exec("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND (name IN ('orders', 'accounts', 'orders__total') OR name = '_ember_proj_state')").rows;
    return { version: this.version, tables: tables.map((t) => ({ name: t.name as string, sql: t.sql as string, rows: this.driver.exec(`SELECT * FROM "${t.name as string}"`).rows as Array<Record<string, never>> })) };
  }
  /** `noticed`: false for writes that were lost while nobody knew. */
  restore(s: Snapshot, noticed = true): void {
    this.driver.transaction(() => {
      this.driver.exec("DROP TABLE IF EXISTS _ember_proj_state");
      for (const t of s.tables) {
        if (t.name === "_ember_proj_state") this.driver.exec(t.sql);
        else this.driver.exec(`DELETE FROM "${t.name}"`);
        for (const r of t.rows) this.driver.exec(`INSERT INTO "${t.name}" (${Object.keys(r).map((c) => `"${c}"`).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...Object.values(r));
      }
      this.version = s.version;
      if (!noticed) return this.source.forgetRuns();
      this.epoch = `e${++this.epochs}`;
      this.source.broken(this.epoch, this.world.now);
    });
    this.boot();
  }
}

const value = (n: number, plan: string | null = null) => ({ n, plan });

describe("the source shard", () => {
  it("a burst of writes is one mark, one run and one call; a commit in the window writes nothing more", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    s.put(1);
    // The bucket's first answer to a shard only says what the next call has to name.
    expect(w.drain().map((c) => c.was)).toEqual([null, w.registry.index(ID)!.inc]);
    expect(s.source.nextAt()).toBeNull();
    s.put(1);
    const at = s.source.nextAt()!;
    expect(at).toBe(w.now + 1_000);
    const writes = () => Number(s.driver.exec("SELECT total_changes() AS n").rows[0]!.n);
    const sql = vi.spyOn(s.driver, "exec");
    for (let i = 0; i < 1_000; i++) {
      w.now += 0.5;
      expect(s.source.touched(new Set(["orders"]), w.now)).toBe(false);
    }
    // They read nothing either.
    expect(sql).not.toHaveBeenCalled();
    sql.mockRestore();
    const before = writes();
    s.source.touched(new Set(["notes"]), w.now);
    expect([s.source.nextAt(), writes() - before]).toEqual([at, 0]);
    expect(w.drain()).toHaveLength(1);
    expect([s.runs, s.source.nextAt(), w.get()]).toEqual([2, null, { rows: [{ shard: "org:0", value: value(2), at: w.now }], complete: true, failing: 0 }]);
    w.close();
  });

  it("a commit between `map` and the answer opens the next window", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    s.put(1);
    w.drain();
    s.put(1);
    w.now += 1_000;
    const call = s.run()!;
    expect([s.source.nextAt(), s.run()]).toEqual([null, null]); // one call at a time
    s.put(1);
    s.answer(call, w.receive(s, call));
    expect(s.source.nextAt()).toBe(w.now + 1_000);
    w.drain();
    expect(w.get().rows[0]!.value).toEqual(value(3));
    w.close();
  });

  it("a failure is kept with its error and tried again later; the row stays; a late answer changes nothing", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    s.put(1);
    w.drain();
    s.put(2);
    w.now += 1_000;
    const lost = s.run()!;
    s.fail(lost, `no answer ${"x".repeat(600)}`);
    expect(s.source.lag(ID)).toEqual({ due: w.now + 2_000, attempts: 1, error: expect.stringMatching(/^no answer x{490}$/), failing: false });
    expect(w.get()).toMatchObject({ rows: [{ value: value(1) }], complete: true });
    expect(s.answer(lost, { ok: true })).toBeNull();
    expect(s.source.lag(ID).attempts).toBe(1);
    // It did arrive.
    expect(w.receive(s, lost)).toEqual({ ok: true });
    w.now += 2_000;
    const again = s.run()!;
    expect(again).toMatchObject({ nonce: lost.nonce, v: lost.v });
    s.answer(again, w.receive(s, again));
    expect(s.source.lag(ID)).toEqual({ due: null, attempts: 0, error: null, failing: false });
    w.close();
  });

  it("a mark that a boot finds overdue counts as a failure before `map` runs, once per boot", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    const begin = () => s.driver.transaction(() => s.source.begin(w.now));
    s.put(1);
    w.now += 1_500; // no later than an alarm may be
    s.boot();
    expect(begin()).toMatchObject({ sync: false });
    for (let n = 1; n <= 3; n++) {
      // `map` ends the isolate each time.
      s.boot();
      w.now = Math.max(w.now + 1_000, s.source.nextAt()!);
      expect(begin()).toMatchObject({ sync: true, name: "summary" });
      expect(s.source.lag(ID)).toMatchObject({ attempts: n, due: w.now + 1_000 * 2 ** n });
    }
    // The bucket has no row of it, so it is told before `map` runs again: that may be the last thing this isolate does.
    s.boot();
    w.now = s.source.nextAt()! + 2_000;
    s.broken = "thrown";
    const told = s.run()!;
    expect([told.says, s.runs]).toEqual(["failing", 0]);
    s.send(told);
    expect([w.get(), s.source.lag(ID)]).toMatchObject([{ rows: [], complete: false, failing: 1 }, { attempts: 4, failing: true }]);
    // The next one lives, and throws: it is not counted twice.
    s.boot();
    w.now = s.source.nextAt()! + 2_000;
    expect([s.run(), s.runs, s.source.lag(ID)]).toMatchObject([null, 1, { attempts: 5, error: "thrown" }]);
    w.now = s.source.nextAt()!;
    expect(begin()).toMatchObject({ sync: false });
    w.close();
  });

  it("sends nothing before the buckets were told of it, or when its tables never had a row", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    w.build = 0;
    s.boot();
    s.put(1);
    expect(s.source.nextAt()).toBeNull();
    w.build = 1;
    s.boot();
    expect(s.source.builds().get(ID)).toBe(0);
    expect(w.drain()).toHaveLength(2);
    expect(s.source.builds().get(ID)).toBe(1);
    const idle = new Shard("org:idle", w);
    expect([idle.source.nextAt(), idle.source.builds().get(ID)]).toEqual([null, 1]);
    w.close();
  });

  it("a version without the projection marks nothing, and the next one with it sends the row again, of the same build too", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    s.put(1);
    w.drain();
    w.code = null;
    s.boot();
    s.put(2);
    expect([s.source.nextAt(), s.source.lag(ID).due]).toEqual([null, null]);
    w.code = V1;
    s.boot();
    w.drain();
    expect(w.get().rows[0]!.value).toEqual(value(3));
    w.close();
  });

  it("a migration that rewrites a table, and an import's step", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    s.put(1);
    w.drain();
    expect(s.source.rewritten(new Set(["notes"]), w.now)).toBe(false);
    // The same version is another value now.
    s.driver.exec("UPDATE orders SET amount = 7");
    expect(s.source.rewritten(new Set(["orders"]), w.now)).toBe(true);
    w.drain();
    expect(w.get().rows[0]!.value).toEqual(value(7));
    // A shard without rows has nothing to send, but one that got them this way has, also when the bucket has none of it.
    const fresh = new Shard("org:fresh", w);
    expect(fresh.source.rewritten(null, w.now)).toBe(false);
    for (const r of s.driver.exec("SELECT * FROM orders").rows) fresh.driver.exec(`INSERT INTO orders (${Object.keys(r).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...Object.values(r));
    expect(fresh.source.rewritten(null, w.now)).toBe(true);
    fresh.send(fresh.run());
    expect(w.get(["org:fresh"]).rows).toMatchObject([{ value: value(7) }]);
    s.source.carry(s.epoch, "e-import");
    s.epoch = "e-import";
    s.boot();
    expect(s.source.nextAt()).toBeNull();
    s.epoch = "e-other";
    s.boot();
    expect(s.source.nextAt()).toBe(w.now);
    w.close();
  });

  it("a removed projection's `old` waits, and the shard says so", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    s.put(1);
    w.now += 1_000;
    expect(w.registry.remove(ID, 1)).toBe(true);
    const call = s.run()!;
    s.answer(call, w.receive(s, call));
    expect(s.source.lag(ID)).toMatchObject({ attempts: 1, error: expect.stringMatching(/removed/) });
    w.close();
  });
});

describe("the source shard, when it goes wrong", () => {
  /** One shard whose row is there, and what it holds. */
  const settled = (): [World, Shard] => {
    const w = new World();
    const s = w.shards[0]!;
    s.put(1);
    w.drain();
    return [w, s];
  };
  const rowOf = (w: World) => w.get().rows[0]?.value;

  it("a table that is rewritten while a call is on its way: the answer to that call is of the value before", () => {
    const [w, s] = settled();
    s.put(1);
    w.now += 1_000;
    const call = s.run()!;
    s.driver.exec("UPDATE orders SET amount = 7");
    expect(s.source.rewritten(new Set(["orders"]), w.now)).toBe(true);
    expect(s.answer(call, w.receive(s, call))).toBeNull();
    expect(s.source.nextAt()).toBe(w.now);
    w.drain();
    expect(rowOf(w)).toEqual(value(14));
    w.close();
  });

  it("an answer counts for the call that it answers, and for no later one", () => {
    const [w, s] = settled();
    s.put(1);
    w.now += 1_000;
    const first = s.run()!;
    s.fail(first);
    s.put(5);
    w.now += 2_000;
    const second = s.run()!;
    expect(s.answer(first, { ok: true })).toBeNull();
    expect(s.source.lag(ID).due).not.toBeNull();
    s.fail(first);
    expect(s.source.lag(ID).attempts).toBe(1);
    s.send(second);
    expect([s.source.nextAt(), rowOf(w)]).toEqual([null, value(7)]);
    w.close();
  });

  it("a restore to before the shard had the projection: the row of what was goes", () => {
    const w = new World();
    w.code = null;
    const s = new Shard("org:0", w);
    w.shards[0] = s;
    const before = s.snapshot();
    w.code = V1;
    s.boot();
    s.put(1);
    w.drain();
    s.restore(before);
    expect(s.source.nextAt()).toBe(w.now);
    w.drain();
    expect(w.get()).toEqual({ rows: [], complete: true, failing: 0 });
    w.close();
  });

  it("another `version` under the same build sends the row again too, and no answer is complete meanwhile", () => {
    const [w, s] = settled();
    w.code = V2;
    s.boot();
    expect([w.get().complete, s.source.builds().get(ID)]).toEqual([false, 0]);
    w.drain();
    expect(w.get()).toMatchObject({ rows: [{ value: value(1_001) }], complete: true });
    w.close();
  });

  it("writes that were lost, and nobody noticed: the shard is not done until its row is of its own history again", () => {
    const [w, s] = settled();
    const before = s.snapshot();
    s.put(1);
    w.drain();
    s.restore(before, false);
    s.put(5);
    w.now += 1_000;
    const call = s.run()!;
    const reply = w.receive(s, call);
    expect(reply).toEqual({ ok: false, why: "behind" });
    expect(s.answer(call, reply)).toBeNull();
    expect(s.source.builds().get(ID)).toBe(0);
    w.drain();
    expect([rowOf(w), s.source.builds().get(ID)]).toEqual([value(6), 1]);
    w.close();
  });

  it("`held` twice in a row waits like a failure", () => {
    const [w, s] = settled();
    s.put(1);
    w.now += 1_000;
    const again = s.answer(s.run()!, { ok: false, why: "held", nonce: "x" })!;
    expect(again.was).toBe("x");
    expect(s.answer(again, { ok: false, why: "held", nonce: "y" })).toBeNull();
    expect(s.source.lag(ID)).toMatchObject({ attempts: 1, due: w.now + 2_000, error: expect.stringMatching(/another row at each call/) });
    w.drain();
    expect(rowOf(w)).toEqual(value(2));
    w.close();
  });

  it("a commit during each `held` call does not make it run without a pause", () => {
    const [w, s] = settled();
    s.put(1);
    const from = w.now;
    for (let i = 0; i < 20; i++) {
      w.now = Math.max(w.now, s.source.nextAt()!);
      for (let call = s.run(); call; call = s.answer(call, { ok: false, why: "held", nonce: `x${i}` })) s.put(1);
    }
    expect(s.source.lag(ID)).toMatchObject({ attempts: 10, error: expect.stringMatching(/another row at each call/) });
    expect(w.now - from).toBeGreaterThan(60_000);
    w.drain();
    expect([rowOf(w), s.source.lag(ID).attempts]).toEqual([s.truth(), 0]);
    w.close();
  });

  it("a value that was `held` goes out again only if nothing changed since: else `map` runs again", () => {
    const [w, s] = settled();
    s.put(1);
    w.now += 1_000;
    const call = s.run()!;
    // The tenant is deleted while the call is on its way.
    s.clear();
    w.forget("org:0");
    expect(s.answer(call, w.receive(s, call))).toBeNull();
    expect(s.source.nextAt()).toBeLessThanOrEqual(w.now);
    expect(w.drain().map((c) => c.says)).toEqual(["none"]);
    expect([w.clear(), w.get().complete]).toEqual([[], true]);
    w.close();
  });

  it("a mark that a clock ahead of time left does not wait for days; the state is there before the first commit", () => {
    const [w, s] = settled();
    const now = w.now;
    w.now += 86_400_000;
    s.put(1);
    w.now = now;
    s.boot();
    expect(s.source.nextAt()).toBe(now + 60_000);
    const early = new ProjectionSource(createNodeSqliteDriver(), { projections: [V1.manifest], buildOf: () => 1, backoffMs: () => 0, empty: () => true });
    expect(() => early.touched(new Set(["orders"]), 0)).toThrow(/before open/);
    expect([early.rewritten(null, 0), early.nextAt(), early.lag(ID).due]).toEqual([false, null, null]);
    w.close();
  });

  it("a commit that rolls back leaves no mark, and the next one makes it", () => {
    const [w, s] = settled();
    expect(() =>
      s.driver.transaction(() => {
        expect(s.source.touched(new Set(["orders"]), w.now)).toBe(true);
        throw new Error("rolled back");
      }),
    ).toThrow("rolled back");
    s.source.rolledBack();
    expect(s.source.nextAt()).toBeNull();
    s.put(1);
    expect(s.source.nextAt()).toBe(w.now + 1_000);
    w.close();
  });
});

describe("a tenant that is deleted has no row (P10)", () => {
  const two = () => {
    const w = new World(2);
    w.shards.forEach((s, i) => s.put(i + 1));
    w.drain();
    return [w, w.shards[0]!] as const;
  };
  const only = (w: World) => {
    expect(w.clear()).toEqual(["org:1"]);
    for (const got of [w.get(), w.list("n"), w.list(null)]) expect(got).toMatchObject({ rows: [{ shard: "org:1" }], complete: true, failing: 0 });
  };

  it("a shard whose tables became empty says so, with or without a `forget`, and says it once", () => {
    const [w, s] = two();
    s.clear();
    expect(w.drain()).toMatchObject([{ says: "none" }]);
    only(w);
    // Nothing is left to send, for a later build either.
    expect(s.source.builds().get(ID)).toBe(1);
    expect(w.walk(w.deploy())).toBe(true);
    only(w);
    w.sweep();
    expect(w.driver.exec("SELECT shard FROM _ember_proj").rows).toEqual([{ shard: "org:1" }]);
    // It has rows again.
    s.put(3);
    w.drain();
    expect(w.get()).toMatchObject({ rows: [{ value: value(3) }, {}], complete: true });
    w.close();
  });

  it("`forget` inside the window of the deletions, and the call after it", () => {
    const [w, s] = two();
    s.clear();
    w.forget("org:0");
    only(w);
    expect(w.drain().map((c) => c.says)).toEqual(["none", "none"]);
    only(w);
    expect(w.walk(w.deploy(V2))).toBe(true);
    only(w);
    w.close();
  });

  it("`forget` once the shard is quiet, then a build, then a restart", () => {
    const [w, s] = two();
    s.clear();
    w.drain();
    w.forget("org:0");
    expect(w.walk(w.deploy())).toBe(true);
    s.boot();
    w.drain();
    only(w);
    w.sweep();
    only(w);
    w.close();
  });

  it("`forget` takes every projection that the bucket knows, whatever the caller's version has", () => {
    const [w, s] = two();
    const other = define({}, "other").manifest.id;
    w.registry.announce(other, 1, "");
    // Not a projection: an index has a secret.
    w.registry.announce("00000000000000ff", 1, "a-secret");
    s.put(1);
    w.now += 1_000;
    const call = s.run()!;
    w.forget("org:0");
    expect(w.driver.exec("SELECT COUNT(*) AS n FROM _ember_proj WHERE shard = 'org:0' AND gone IS NOT NULL").rows[0]!.n).toBe(2);
    expect(w.receive(s, { ...call, proj: other, was: null })).toMatchObject({ ok: false, why: "held", nonce: expect.stringMatching(/^-/) });
    w.close();
  });

  it("a late call of an emptied shard, before its mark goes and after a `forget`", () => {
    const [w, s] = two();
    s.put(1);
    w.now += 1_000;
    const late = s.run()!;
    s.fail(late);
    s.clear();
    w.drain();
    expect(w.receive(s, late)).toEqual({ ok: false, why: "behind" });
    w.forget("org:0");
    expect(w.receive(s, { ...late, v: late.v + 100 })).toMatchObject({ ok: false, why: "held" });
    only(w);
    w.close();
  });
});

describe("a tenant whose `map` fails is not left out in silence (P11)", () => {
  const SECRET = "the plan of Ada";
  const turn = (w: World, s: Shard) => {
    w.now = Math.max(w.now, s.source.nextAt()!);
    return s.send(s.run());
  };

  it("one that never had a row: told at the first failure, `complete: false` until it has one", () => {
    const w = new World(2);
    const [a, b] = w.shards as [Shard, Shard];
    b.put(2);
    w.drain();
    a.put(1);
    a.broken = SECRET;
    const sent = turn(w, a);
    expect(sent.map((c) => c.says)).toEqual(["failing", "failing"]);
    // Its error can hold data: it stays in the shard.
    expect(JSON.stringify(sent)).not.toContain(SECRET);
    expect(a.source.lag(ID)).toMatchObject({ attempts: 1, error: SECRET, failing: true });
    for (const got of [w.get(), w.list("n"), w.list(null)]) expect(got).toMatchObject({ rows: [{ shard: "org:1" }], complete: false, failing: 1 });
    expect(w.get(["org:1"])).toMatchObject({ complete: true, failing: 0 });
    expect(w.bucket.standing(ID, 1, 10)).toEqual({ without: ["org:0"], failing: [] });
    // Told once: later failures call nobody.
    expect([turn(w, a), turn(w, a)]).toEqual([[], []]);
    a.broken = null;
    w.drain();
    for (const got of [w.get(), w.list("n")]) expect(got).toMatchObject({ rows: [{ value: value(1) }, {}], complete: true, failing: 0 });
    expect(w.bucket.standing(ID, 1, 10)).toEqual({ without: [], failing: [] });
    w.close();
  });

  it("one that has a row keeps it, and is counted once the tries are slow", () => {
    const w = new World(2);
    const [a, b] = w.shards as [Shard, Shard];
    for (const s of [a, b]) s.put(1);
    w.drain();
    a.put(1);
    a.broken = SECRET;
    for (let n = 1; n < 7; n++) expect(turn(w, a), `${n}`).toEqual([]);
    expect(w.get().failing).toBe(0);
    expect(turn(w, a).map((c) => c.says)).toEqual(["failing"]);
    for (const got of [w.get(), w.list("n")]) expect(got).toMatchObject({ rows: [{ value: value(1) }, {}], complete: true, failing: 1 });
    expect(w.bucket.standing(ID, 1, 10)).toEqual({ without: [], failing: ["org:0"] });
    // A good value whose answer was lost clears it in the bucket: the next failure is told again.
    a.broken = null;
    w.now = a.source.nextAt()!;
    const call = a.run()!;
    expect(w.receive(a, call)).toEqual({ ok: true });
    a.fail(call);
    expect(w.get()).toMatchObject({ rows: [{ value: value(2) }, {}], failing: 0 });
    a.broken = SECRET;
    expect([...turn(w, a), ...turn(w, a)]).toMatchObject([{ says: "failing" }, { says: "failing" }]);
    expect(w.get()).toMatchObject({ rows: [{ value: value(2) }, {}], complete: true, failing: 1 });
    // Its tables are emptied: `map` is not asked.
    a.clear();
    w.drain();
    expect(w.get()).toMatchObject({ rows: [{ shard: "org:1" }], complete: true, failing: 0 });
    w.close();
  });

  it("under another `version` it does not keep the build from its end, and its row is missing", () => {
    const w = new World(2);
    for (const s of w.shards) s.put(1);
    w.drain();
    w.shards[0]!.broken = SECRET;
    expect(w.walk(w.deploy(V2))).toBe(true);
    for (const got of [w.get(), w.list("n")]) expect(got).toMatchObject({ rows: [{ shard: "org:1", value: value(1_001) }], complete: false, failing: 1 });
    // The operator is told of the row that no reader gets, by the version asked for.
    expect(w.bucket.standing(ID, 2, 10)).toEqual({ without: ["org:0"], failing: [] });
    expect(w.bucket.standing(ID, 1, 10)).toEqual({ without: ["org:1"], failing: ["org:0"] });
    // The build after it, too; and it has the value of a `version` that it kept.
    expect(w.walk(w.deploy(V1))).toBe(true);
    expect(w.get()).toMatchObject({ rows: [{ value: value(1) }, { value: value(1) }], complete: true, failing: 1 });
    w.close();
  });

  it("one without a row is named, however many shards fail and keep theirs", () => {
    const w = new World(9);
    for (const s of w.shards.slice(0, 8)) s.put(1);
    w.drain();
    for (const s of w.shards) s.broken = SECRET, s.put(1);
    for (const s of w.shards) for (let n = 0; n < 8; n++) turn(w, s);
    expect(w.list("n")).toMatchObject({ complete: false, failing: 9 });
    const { without, failing } = w.bucket.standing(ID, 1, 6);
    expect([without, failing.length]).toEqual([["org:8"], 6]);
    expect(w.walk(w.deploy(V2))).toBe(true);
    expect(w.bucket.standing(ID, 2, 6)).toMatchObject({ without: { length: 6 }, failing: [] });
    expect(w.bucket.standing(ID, 2, 20).without).toHaveLength(9);
    w.close();
  });

  it("one that keeps its row is named among many that keep one of another `version`", () => {
    const w = new World(8);
    for (const s of w.shards) s.put(1);
    w.drain();
    for (const s of w.shards.slice(0, 7)) s.broken = SECRET;
    expect(w.walk(w.deploy(V2))).toBe(true);
    const last = w.shards[7]!;
    last.broken = SECRET;
    last.put(1);
    for (let n = 0; n < 8; n++) turn(w, last);
    expect(w.bucket.standing(ID, 2, 6)).toMatchObject({ without: { length: 6 }, failing: ["org:7"] });
    w.close();
  });

  it("one that the bucket was told to forget says it again", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    s.put(1);
    s.broken = SECRET;
    turn(w, s);
    w.forget("org:0");
    expect(w.get().complete).toBe(true);
    while (s.source.lag(ID).attempts < 7) turn(w, s);
    expect(w.get()).toMatchObject({ rows: [], complete: false, failing: 1 });
    const writes = () => Number(w.driver.exec("SELECT total_changes() AS n").rows[0]!.n);
    const before = writes();
    expect(turn(w, s)).toMatchObject([{ says: "failing" }]);
    expect(writes()).toBe(before);
    // After a commit it is of a higher version, and the bucket keeps that: a value from before the commit, still on its way, is refused.
    w.now = s.source.nextAt()!;
    const call = s.run()!;
    s.fail(call);
    s.put(1);
    const [told] = turn(w, s);
    expect(told).toMatchObject({ says: "failing", v: call.v + 1 });
    expect(writes()).toBeGreaterThan(before);
    expect(w.receive(s, { ...call, says: "value", value: value(1), order: {} })).toMatchObject({ ok: false, why: "behind" });
    expect(w.get()).toMatchObject({ rows: [], complete: false, failing: 1 });
    w.close();
  });

  it("a value that comes late: of this version, it is the row; of an earlier one, it is not taken", () => {
    const w = new World();
    const [s] = w.shards as [Shard];
    s.put(1);
    w.now += 1_000;
    const first = s.run()!;
    const late = s.answer(first, w.receive(s, first))!;
    s.fail(late);
    s.broken = SECRET;
    turn(w, s);
    expect(w.get()).toMatchObject({ rows: [], complete: false, failing: 1 });
    expect(w.receive(s, late)).toEqual({ ok: true });
    expect(w.get()).toMatchObject({ rows: [{ value: value(1) }], complete: true, failing: 0 });
    // It still fails, and says so again.
    s.put(1);
    while (s.source.lag(ID).attempts < 7) turn(w, s);
    expect(w.receive(s, late)).toEqual({ ok: false, why: "behind" });
    expect(w.get()).toMatchObject({ rows: [{ value: value(1) }], complete: true, failing: 1 });
    w.close();
  });
});

describe("the bucket", () => {
  /** A world whose shards have these values. */
  const filled = (...rows: [n: number, plan: string | null][]) => {
    const w = new World(rows.length);
    rows.forEach(([n, plan], i) => {
      w.shards[i]!.put(n);
      if (plan !== null) w.shards[i]!.commit("put", { table: "accounts", doc: { plan } });
    });
    w.drain();
    return w;
  };
  const names = (r: { rows: ProjectionListed[] }) => r.rows.map((x) => Number(x.shard.slice(4)));

  it("lists by each field, both ways, over pages, equal keys by the shard's name", () => {
    const w = filled([5, "b"], [-3, null], [5, "a"], [1e9, "b"], [0.5, "é"]);
    expect([names(w.list("n")), names(w.list("n", true))]).toEqual([[1, 4, 0, 2, 3], [3, 2, 0, 4, 1]]);
    expect([names(w.list("plan")), names(w.list("plan", true))]).toEqual([[1, 2, 0, 3, 4], [4, 3, 0, 2, 1]]);
    expect([names(w.list(null)), names(w.list(null, true))]).toEqual([[0, 1, 2, 3, 4], [4, 3, 2, 1, 0]]);
    expect(w.list("n").complete).toBe(true);
    // A field that is not one of its order: nothing, and no error here (the caller checks the name).
    expect(w.list("other").rows).toEqual([]);
    w.close();
  });

  it("writes a row for each ordered field that changed, and none for a repeat", () => {
    const w = filled([5, "b"]);
    const [s] = w.shards as [Shard];
    const changes = () => Number(w.driver.exec("SELECT total_changes() AS n").rows[0]!.n);
    const send = () => {
      w.now += 1_000;
      const call = s.run()!;
      const before = changes();
      s.answer(call, w.receive(s, call));
      return [changes() - before, call] as const;
    };
    s.put(1);
    const [both, call] = send();
    expect(both).toBe(3); // the row, and the old and the new place of `n`
    const before = changes();
    expect(w.receive(s, call)).toEqual({ ok: true });
    expect(changes()).toBe(before);
    s.commit("put", { table: "accounts", doc: { plan: "z" } }); // not the first: the same value
    expect(send()[0]).toBe(1);
    expect(w.driver.exec("SELECT COUNT(*) AS n FROM _ember_proj_ord").rows[0]!.n).toBe(2);
    w.close();
  });

  it("another `version`: a list and a `get` are complete only without rows of it", () => {
    const w = filled([1, null], [2, null]);
    const [a, b] = w.shards as [Shard, Shard];
    const inc = w.deploy(V2, [a]);
    w.drain();
    expect(w.get()).toMatchObject({ rows: [{ value: value(1_001) }], complete: false });
    b.boot();
    w.drain();
    expect(w.registry.ready(ID, 2, inc, "")).toBe(true);
    expect([w.get().complete, w.list("n").complete, names(w.list("n"))]).toEqual([true, true, [0, 1]]);
    // Put back in one shard: neither version has them all.
    [w.build, w.code] = [1, V1];
    a.boot();
    w.drain();
    expect([w.get(), w.get(["org:0"]).complete]).toMatchObject([{ rows: [{ shard: "org:0", value: value(1) }], complete: false }, true]);
    w.close();
  });

  it("`forget` deletes the row at once and lets no late call bring it back; a shard that goes on is heard again", () => {
    const w = filled([1, "a"], [2, "b"]);
    const [a] = w.shards as [Shard];
    a.put(1);
    w.now += 1_000;
    const late = a.run()!;
    const never = new Shard("org:never", w);
    never.put(9);
    w.now += 1_000;
    const first = never.run()!;
    w.driver.transaction(() => w.bucket.forget("org:0", w.now));
    w.driver.transaction(() => w.bucket.forget("org:never", w.now));
    expect(w.clear()).toEqual(["org:1"]);
    expect(w.get()).toMatchObject({ rows: [{ shard: "org:1" }], complete: true });
    for (const [s, call] of [[a, late], [never, first]] as const) expect(w.receive(s, call)).toMatchObject({ ok: false, why: "held" });
    expect(w.clear()).toEqual(["org:1"]);
    // The marks go after longer than a call can be on its way, and not before.
    expect(w.bucket.nextAt(w.now)).toBe(w.now + PROJECTION_GONE_MS);
    // This one was not deleted after all: it goes on where the mark says.
    expect(a.send(late)).toHaveLength(2);
    expect(w.get()).toMatchObject({ rows: [{ shard: "org:0", value: value(2, "a") }, { shard: "org:1" }], complete: true });
    w.sweep();
    expect(w.driver.exec("SELECT COUNT(*) AS n FROM _ember_proj WHERE gone IS NOT NULL").rows[0]!.n).toBe(0);
    expect(w.get().rows).toHaveLength(2);
    w.close();
  });

  it("a bucket that lost its data after a `forget`, and the mark with it, takes no call from before: not even a shard's first", () => {
    const w = new World();
    const shard = new Shard("org:never", w);
    shard.put(9);
    w.now += 1_000;
    const first = shard.run()!;
    const second = shard.answer(first, w.receive(shard, first))!;
    w.driver.transaction(() => w.bucket.forget("org:never", w.now));
    w.wipe();
    for (const call of [first, second]) expect(w.receive(shard, call)).toMatchObject({ ok: false, why: "held" });
    expect(w.driver.exec("SELECT COUNT(*) AS n FROM _ember_proj").rows[0]!.n).toBe(0);
    w.close();
  });

  it("sweeps the rows of a removed projection, and those of shards that a build did not find", () => {
    const w = filled([1, "a"], [2, "b"], [3, "c"]);
    const count = () => ["_ember_proj", "_ember_proj_ord"].map((t) => Number(w.driver.exec(`SELECT COUNT(*) AS n FROM ${t}`).rows[0]!.n));
    // The tenant of the first one is gone, with its shard.
    w.shards.shift()!.driver.close();
    expect(w.walk(w.deploy())).toBe(true);
    expect(w.list("n")).toMatchObject({ rows: [{ shard: "org:1" }, { shard: "org:2" }], complete: true });
    // Its row is still there, and nobody gets it.
    expect(count()).toEqual([3, 6]);
    expect(w.get(["org:0"])).toEqual({ rows: [], complete: true, failing: 0 });
    w.sweep();
    expect(count()).toEqual([2, 4]);
    // Its number is of no other projection, also once the registry's row is gone.
    expect(w.registry.remove(ID, w.build)).toBe(true);
    expect(w.get()).toEqual({ rows: [], complete: false, failing: 0 });
    while (w.registry.drop(10));
    w.sweep();
    expect([count(), w.bucket.nextAt(w.now)]).toEqual([[0, 0], null]);
    w.close();
  });

  it("knows nothing: not complete; and a refused delivery holds `complete` back", () => {
    const w = filled([1, null]);
    w.registry.refused(ID, w.now + 500, 100);
    expect(w.get()).toMatchObject({ rows: [{}], complete: false });
    w.now += 700;
    expect(w.get().complete).toBe(true);
    w.wipe();
    expect([w.get(), w.list(null)]).toEqual([{ rows: [], complete: false, failing: 0 }, { rows: [], complete: false, failing: 0 }]);
    w.close();
  });
});

/** Mulberry32. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe("random histories", () => {
  /** Loss, copies, restarts, restores, wipes, deploys and rollbacks: a complete answer has every row, of now or with a mark, and it all ends well. */
  function run(seed: number): void {
    const rnd = random(seed);
    const pick = <T>(l: readonly T[]): T => l[Math.floor(rnd() * l.length)]!;
    const w = new World(3);
    const late: [Shard, ProjectionCall][] = [];
    const saved = new Map<Shard, Snapshot>(w.shards.map((s) => [s, s.snapshot()]));
    const forgotten = new Set<Shard>();
    let walk: string | null = null;
    let repair = false;
    const served = [{ build: 1, code: V1 }];
    const deploy = (code: ProjectionDefinition) => {
      // A number of its own, also after a rollback.
      w.build = Math.max(...served.map((x) => x.build));
      walk = w.deploy(code, w.shards.filter(() => rnd() < 0.5));
      served.push({ build: w.build, code });
      repair = false;
    };
    const steps: (() => void)[] = [
      () => void pick(w.shards).put(Math.floor(rnd() * 5)),
      () => void pick(w.shards).commit("put", { table: "accounts", doc: { plan: pick(["a", "b"]) } }),
      () => {
        const s = pick(w.shards);
        const o = s.driver.exec("SELECT _id FROM orders").rows;
        const id = o.length && pick(o)._id;
        if (id) rnd() < 0.3 ? s.commit("patch", { id, f: { amount: 9 } }) : s.commit("del", { id });
      },
      () => void (w.now += Math.floor(rnd() * 3_000)),
      () => pick(w.shards).boot(),
      () => {
        const s = pick(w.shards);
        s.broken = s.broken || rnd() < 0.6 ? null : "no";
      },
      () => {
        if (rnd() < 0.7) return;
        const s = pick(w.shards);
        s.clear();
        // From then on that it fails is said again at the slow pace only.
        if (rnd() < 0.5) w.forget(s.name), forgotten.add(s);
      },
      () => void saved.set(pick(w.shards), pick(w.shards).snapshot()),
      () => {
        if (rnd() < 0.3) w.driver.transaction(() => w.bucket.work(2, w.now));
        const l = late.length && rnd() < 0.5 ? late.splice(Math.floor(rnd() * late.length), 1)[0]! : null;
        if (l) w.receive(...l);
      },
    ];
    const send = () => {
      const s = pick(w.shards);
      for (let call = s.run(); call; ) {
        if (rnd() < 0.2) late.push([s, call]);
        if (rnd() < 0.2) s.put(1);
        const lost = rnd();
        const reply = lost < 0.15 ? null : w.receive(s, call);
        if (lost < 0.3) s.fail(call);
        else if (lost < 0.35) s.boot();
        call = lost < 0.35 ? null : s.answer(call, reply!);
      }
    };
    const check = (step: string) => {
      for (const x of served) {
        const asked = { proj: ID, build: x.build, version: x.code.manifest.version };
        const names = w.shards.map((s) => s.name);
        const got = w.bucket.get({ ...asked, shards: names }, w.now);
        const list = w.bucket.list({ ...asked, order: "n", desc: false, after: null, limit: 100 }, w.now);
        expect(list.complete, step).toBe(got.complete);
        expect(list.failing, step).toBe(got.failing);
        expect(list.rows.map((r) => r.shard).sort(), step).toEqual(got.rows.map((r) => r.shard));
        if (!got.complete) continue;
        for (const s of w.shards) {
          const row = got.rows.find((r) => r.shard === s.name);
          const { due, failing } = s.source.lag(ID);
          if (failing && !row && !s.empty && !forgotten.has(s)) throw new Error(`${step}: complete, and ${s.name}, which said that it fails, has no row`);
          if (due !== null) continue;
          const now = s.truth();
          if (s.empty ? row : JSON.stringify(row?.value) !== JSON.stringify(now)) throw new Error(`${step}: complete, and ${s.name} has ${JSON.stringify(row?.value)}, not ${JSON.stringify(now)}, with nothing to send`);
        }
      }
    };
    for (let i = 0; i < 80; i++) {
      const at = `seed ${seed}, step ${i}`;
      const x = rnd();
      if (x < 0.03) {
        const s = pick(w.shards);
        // Of this shard: another's bookmark would be another tenant's rows.
        s.restore(saved.get(s)!.version <= s.version ? saved.get(s)! : s.snapshot());
      } else if (x < 0.04) {
        w.wipe();
        [repair, walk] = [true, null];
      } else if (x < 0.07 || (repair && x < 0.15)) deploy(pick([V1, V2]));
      else if (x < 0.09) {
        // Put back what was there: known to the buckets unless they lost their data.
        const to = pick(served);
        [w.build, w.code, walk] = [to.build, to.code, null];
        pick(w.shards).boot();
      } else if (x < 0.5) send();
      else pick(steps)();
      if (walk !== null && w.shards.every((s) => s.source.builds().get(ID)! >= w.build)) {
        repair ||= !w.registry.ready(ID, w.build, walk, "");
        walk = null;
      }
      check(at);
    }
    for (const l of late) w.receive(...l);
    deploy(pick([V1, V2]));
    for (const s of w.shards) s.boot();
    // Also with those whose `map` fails.
    expect(w.walk(walk!), `seed ${seed}`).toBe(true);
    const lacks = w.shards.filter((s) => s.broken && !s.empty);
    expect(w.get(), `seed ${seed}`).toMatchObject({ failing: lacks.length, complete: lacks.every((s) => w.get().rows.some((r) => r.shard === s.name)) });
    for (const s of w.shards) s.broken = null;
    w.drain();
    w.sweep();
    check(`seed ${seed}, at the end`);
    const { rows, complete } = w.get();
    expect(complete, `seed ${seed}`).toBe(true);
    expect(rows.map((r) => r.shard), `seed ${seed}`).toEqual(w.shards.filter((s) => !s.empty).map((s) => s.name));
    for (const r of rows) expect(r.value, `seed ${seed}`).toEqual(w.shards.find((s) => s.name === r.shard)!.truth());
    for (const s of w.shards) expect([s.source.nextAt(), s.source.lag(ID).attempts], `seed ${seed}`).toEqual([null, 0]);
    expect(w.driver.exec("SELECT COUNT(*) AS n FROM _ember_proj_ord").rows[0]!.n, `seed ${seed}`).toBe(2 * rows.length);
    w.close();
  }
  for (let part = 0; part < 4; part++) it(`50 seeds, ${part + 1} of 4`, () => void Array.from({ length: 50 }, (_, i) => run(part * 50 + i)), 60_000);
});
