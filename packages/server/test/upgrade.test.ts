// The upgrade of a table that exists to key format 4 (src/upgrade.ts, docs/design/key-format-4.md §6): what may go wrong on the way. That a
// table reads the same before, during and after one is in the random walks of `key-format-4.test.ts`.
import { describe, expect, test } from "vitest";
import { rebuildDerived } from "../src/rebuild.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type CreateEngineOptions, type SqlDriver } from "../src/index.ts";

type Row = Record<string, any>;
type Driver = ReturnType<typeof createNodeSqliteDriver>;

const org = defineShard({ key: v.string() });
const notes = (more: Row = {}) => defineTable({ org: v.string(), s: v.string(), n: v.optional(v.number()), ...more });
const indexed = (t: any) => t.index("by_org", ["org"]).index("by_org_s", ["org", "s"]).index("by_s", ["s"]).index("by_n", ["n"], { sparse: true }).searchIndex("search", { searchField: "s" }).aggregate("per_s", { by: ["s"] });
const sharded = (more?: Row) => indexed(notes(more).shard("org", "org"));

let clock = 0;
function open(d: SqlDriver, t: any, o: Partial<CreateEngineOptions> & { shard?: string; tables?: Row; valid?: boolean } = {}) {
  const { shard = "org:a", tables = {}, valid = true, ...more } = o;
  const engine = createEngine({ schema: defineSchema({ shards: { org }, tables: { t, ...tables }, schemaValidation: valid }), driver: d, shardName: () => shard, now: () => 1_700_000_000_000 + clock++, ...more });
  engine.migrate();
  while (!engine.backfillStep(100).done);
  const tx = (fn: (db: any) => unknown) => engine.runMutation(mutationGeneric({ handler: (ctx) => fn(ctx.db) }) as any).value as any;
  const read = (fn: (db: any) => unknown) => engine.runQuery(queryGeneric({ handler: (ctx) => fn(ctx.db) }) as any).value as any;
  /** Steps until one did `until`, or there is none left. */
  const upgrade = (until?: string, limit = 2) => {
    for (let k = 0; k < 10_000; k++) {
      const p = engine.upgrade.step({ limit });
      if (p.done || (until && p.phase === until)) return p;
    }
    throw new Error("the upgrade does not end");
  };
  /** Everything the table says, in every way that it is asked. */
  const all = (): Row => ({
    rows: read((db) => db.query("t").collect()),
    ...Object.fromEntries(engine.manifest.tables.t!.indexes.filter((i) => i.kind === "db").map((i) => [i.name, read((db) => db.query("t").withIndex(i.name).collect()).map((x: Row) => x._id)])),
    byId: read((db) => db.query("t").collect().map((x: Row) => db.get(x._id)?.s)),
    search: read((db) => db.query("t").withSearchIndex("search", (q: any) => q.search("s", "word")).collect()).map((x: Row) => x._id).sort(),
    words: read((db) => db.aggregate("t", "per_s").get(["word 1"]))?.count ?? 0,
  });
  return { engine, tx, read, upgrade, all };
}
const fill = (e: ReturnType<typeof open>, n = 9) => e.tx((db) => Array.from({ length: n }, (_, i) => db.insert("t", { org: "a", s: `word ${i % 3}`, ...(i % 2 ? { n: i } : {}) })));
const columns = (d: Driver) => (d.exec(`SELECT name FROM pragma_table_xinfo('t') WHERE name GLOB '_[a-z]*_*'`).rows as Array<{ name: string }>).map((x) => x.name);
const leftovers = (d: Driver) => d.exec(`SELECT name FROM sqlite_master WHERE name GLOB '_ember_up_*' OR name GLOB '_ember_old_*' OR tbl_name GLOB '_ember_old_*'`).rows;
const SHORT = ["_s_by_org_s", "_t_by_s", "_t_by_n", "_own_org"];

describe("an upgrade", () => {
  test("of a table converted from classic storage, with old ids, a search index and an aggregate", () => {
    const d = createNodeSqliteDriver();
    fill(open(d, sharded(), { tableStorage: "classic" }));
    const e = open(d, sharded());
    fill(e, 3);
    const before = e.all();
    expect(columns(d)).toContain("_k_by_creation_time");
    expect(e.engine.upgrade.plan()).toMatchObject([{ table: "t", format: 2, state: "ready", rows: 12, writes: 12 * 4 }]);
    expect(e.engine.upgrade.queue().map((x) => x.table)).toEqual(["t"]);
    e.upgrade("verify");
    // Of documents on both sides of what is copied, which the search index and the aggregate see once.
    e.tx((db) => { db.patch(before.rows[0]._id, { s: "word 1", n: 5 }); db.delete(before.rows[11]._id); db.insert("t", { org: "a", s: "word 1" }); });
    const meanwhile = e.all();
    e.upgrade();
    expect(e.all()).toEqual(meanwhile);
    expect([columns(d).filter((x) => x !== "_legacy"), leftovers(d)]).toEqual([SHORT, []]);
    e.tx((db) => { db.patch(meanwhile.rows[1]._id, { s: "other" }); db.insert("t", { org: "a", s: "word 9" }); });
    const after = e.all();
    expect([after.search.length, after.byId.at(-1), after.byId[1]]).toEqual([meanwhile.search.length, "word 9", "other"]);
    // Another start of the object, and a deploy, find a table of the new format as a new one is.
    expect(open(d, sharded()).all()).toEqual(after);
    const next = createEngine({ schema: defineSchema({ shards: { org }, tables: { t: sharded().index("by_n_s", ["n", "s"]) } }), driver: d, shardName: () => "org:a" });
    expect(next.migrate().steps.map((x) => [x.op, (x as Row).index])).toEqual([["createIndex", "by_n_s"]]);
    expect(open(d, sharded().index("by_n_s", ["n", "s"])).all()).toMatchObject(after);
  });

  test("again, where the first one kept the shard key, takes the names of the first", () => {
    const d = createNodeSqliteDriver();
    // As a table of before #214 may have it: a row of another shard.
    open(d, indexed(notes()), { compactFormat: 3 }).tx((db) => [["a", "word 1"], ["b", "word 2"], ["a", "word 0"]].forEach(([o, s]) => db.insert("t", { org: o, s })));
    const now = open(d, sharded());
    const before = now.all();
    const [plan] = now.engine.upgrade.plan();
    expect(plan!.note).toContain(`1 row(s) hold another value than this shard's key (${before.rows[1]._id})`);
    now.engine.upgrade.queue();
    now.upgrade();
    expect([now.all(), columns(d), leftovers(d)]).toEqual([before, ["_t_by_org", "_t_by_org_s", "_t_by_s", "_t_by_n"], []]);
    // It says so, and has nothing to do until the row is gone.
    expect(now.engine.upgrade.plan()).toMatchObject([{ state: "current", note: plan!.note }]);
    now.tx((db) => db.delete(before.rows[1]._id));
    now.engine.upgrade.queue();
    now.upgrade();
    expect([columns(d), d.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 't' ORDER BY name").rows.map((x) => x.name)]).toEqual([SHORT, ["t__by_n", "t__by_org_s", "t__by_s"]]);
    expect(now.all().by_org_s).toEqual([before.rows[2]._id, before.rows[0]._id]);
  });

  test("a deploy in the middle starts it again, with the new schema; one that takes the table away ends it", () => {
    for (const phase of ["copy", "verify", "clean"]) {
      const d = createNodeSqliteDriver();
      const e = open(d, sharded(), { compactFormat: 3 });
      fill(e);
      open(d, sharded()).engine.upgrade.queue();
      open(d, sharded()).upgrade(phase);
      const more = sharded({ m: v.optional(v.string()) }).index("by_n_s", ["n", "s"]);
      const next = open(d, more);
      next.tx((db) => db.insert("t", { org: "a", s: "word 1", m: "x" }));
      const before = next.all();
      next.upgrade();
      expect([next.all(), columns(d).toSorted(), leftovers(d), next.engine.upgrade.plan()[0]!.state], phase).toEqual([before, [...SHORT, "_t_by_n_s"].toSorted(), [], "current"]);
    }
    const d = createNodeSqliteDriver();
    fill(open(d, sharded(), { compactFormat: 3 }));
    const e = open(d, sharded());
    e.engine.upgrade.queue();
    e.upgrade("verify");
    const gone = createEngine({ schema: defineSchema({ shards: { org }, tables: { other: defineTable({}) } }), driver: d, shardName: () => "org:a" });
    gone.migrate();
    while (!gone.upgrade.step().done);
    expect([leftovers(d), gone.upgrade.states()]).toEqual([[], []]);
    expect(open(d, sharded()).all().rows).toHaveLength(9);
  });

  test("a deploy in the middle that drops an index of the table, whose column the upgrade reads", () => {
    for (const phase of ["copy", "verify", "clean"]) {
      const d = createNodeSqliteDriver();
      fill(open(d, sharded(), { compactFormat: 3 }));
      const e = open(d, sharded());
      e.engine.upgrade.queue();
      e.upgrade(phase);
      const less = notes().shard("org", "org").index("by_org_s", ["org", "s"]).searchIndex("search", { searchField: "s" }).aggregate("per_s", { by: ["s"] });
      const next = open(d, less);
      next.tx((db) => db.insert("t", { org: "a", s: "word 1" }));
      const before = next.all();
      next.upgrade();
      expect([next.all(), columns(d), leftovers(d), next.engine.upgrade.states()], phase).toEqual([before, ["_s_by_org_s", "_own_org"], [], []]);
    }
  });

  test("it waits for an index that is being filled, whose keys are not all there", () => {
    const d = createNodeSqliteDriver();
    fill(open(d, sharded(), { compactFormat: 3 }));
    const engine = createEngine({ schema: defineSchema({ shards: { org }, tables: { t: sharded().index("by_n_s", ["n", "s"]) } }), driver: d, shardName: () => "org:a" });
    expect(engine.migrate().staged).toHaveLength(1);
    engine.upgrade.queue();
    expect([engine.upgrade.step(), leftovers(d)]).toEqual([{ done: false, processed: 0, phase: "queued", table: "t" }, []]);
    while (!engine.backfillStep(2).done);
    const e = open(d, sharded().index("by_n_s", ["n", "s"]));
    const before = e.all();
    e.upgrade();
    expect([e.all(), leftovers(d), e.engine.upgrade.plan()[0]!.format]).toEqual([before, [], 4]);
  });

  test("a turn that does not know the shard's name starts it again, and does not make it fail", () => {
    const d = createNodeSqliteDriver();
    fill(open(d, sharded(), { compactFormat: 3 }));
    const e = open(d, sharded());
    e.engine.upgrade.queue();
    e.upgrade("copy");
    open(d, sharded(), { shard: null as never }).engine.upgrade.step();
    e.upgrade();
    expect([columns(d), leftovers(d), e.engine.upgrade.plan()[0]!.state]).toEqual([SHORT, [], "current"]);
  });

  test("its first step refuses older runtimes, and one step copies no more than some 2 MB of documents", () => {
    const d = createNodeSqliteDriver();
    const old = open(d, sharded(), { compactFormat: 3 });
    for (let i = 0; i < 10; i++) old.tx((db) => db.insert("t", { org: "a", s: "x".repeat(500_000) }));
    const marker = () => d.exec(`SELECT "value" FROM "_ember_meta" WHERE "key" = 'storage'`).rows[0]!.value;
    const e = open(d, sharded());
    e.engine.upgrade.queue();
    expect(marker()).toBe("3");
    e.engine.upgrade.step();
    expect(marker()).toBe("4");
    // (The search index and the aggregate do not count: they are not copied.)
    expect(e.engine.upgrade.step()).toMatchObject({ phase: "copy", processed: 4 });
  });

  test("one that is to start again does not, once it is stopped", () => {
    const d = createNodeSqliteDriver();
    fill(open(d, sharded(), { compactFormat: 3 }));
    open(d, sharded()).engine.upgrade.queue();
    open(d, sharded()).upgrade("copy");
    // (A deploy that changes the table: what was copied is deleted first.)
    const e = open(d, sharded().index("by_n_s", ["n", "s"]));
    expect(e.engine.upgrade.states()).toMatchObject([{ phase: "clean", again: true }]);
    expect(e.engine.upgrade.stop()).toEqual(["t"]);
    e.upgrade();
    expect([e.engine.upgrade.plan()[0]!.format, leftovers(d), e.engine.upgrade.states()]).toEqual([3, [], []]);
  });

  test("it waits while another table is to leave classic storage, which its marker would end", () => {
    const formats = (upgrades: boolean) => {
      const d = createNodeSqliteDriver();
      const other = defineTable({ x: v.string() });
      fill(open(d, sharded(), { compactFormat: 2 }));
      open(d, sharded(), { tables: { other }, tableStorage: "classic" }).tx((db) => ["b", "a"].forEach((x) => db.insert("other", { x })));
      d.exec(`UPDATE "_ember_meta" SET "value" = '1' WHERE "key" = 'storage'`);
      const engine = createEngine({ schema: defineSchema({ shards: { org }, tables: { t: sharded(), other: other.index("by_x", ["x"]) } }), driver: d, shardName: () => "org:a" });
      expect(engine.migrate().staged).toHaveLength(1);
      if (upgrades) {
        engine.upgrade.queue(["t"]);
        expect([engine.upgrade.step(), leftovers(d)]).toEqual([{ done: false, processed: 0, phase: "queued", table: "t" }, []]);
      }
      while (!engine.backfillStep(1).done);
      while (!engine.upgrade.step().done);
      return engine.upgrade.plan().map((x) => [x.table, x.format]);
    };
    expect([formats(false), formats(true)]).toEqual([[["t", 2], ["other", 2]], [["t", 4], ["other", 2]]]);
  });

  test("a plan of some tables looks at those alone, and refuses a name that is none", () => {
    const d = createNodeSqliteDriver();
    const e = open(d, sharded(), { compactFormat: 3, tables: { other: defineTable({ x: v.string() }).index("by_x", ["x"]) } });
    expect(e.engine.upgrade.plan(["other"]).map((x) => x.table)).toEqual(["other"]);
    expect(() => e.engine.upgrade.plan(["othre"])).toThrow('The shard has no table "othre"');
  });

  test("stopped before the switch, it leaves the table as it was", () => {
    const d = createNodeSqliteDriver();
    const e = open(d, sharded(), { compactFormat: 3 });
    fill(e);
    const objects = () => d.exec("SELECT name, sql FROM sqlite_master WHERE tbl_name = 't' ORDER BY name").rows;
    const [was, before] = [objects(), e.all()];
    const now = open(d, sharded());
    now.engine.upgrade.queue();
    now.upgrade("verify");
    expect(now.engine.upgrade.stop(["t"])).toEqual(["t"]);
    expect([now.all(), objects()]).toEqual([before, was]);
    now.upgrade();
    expect([leftovers(d), now.engine.upgrade.plan()[0]!.state]).toEqual([[], "ready"]);
  });

  test("an import makes the table one for its documents, and ends it", () => {
    for (const phase of ["copy", "verify", "clean"]) {
      const d = createNodeSqliteDriver();
      fill(open(d, sharded(), { compactFormat: 3 }));
      const e = open(d, sharded());
      e.engine.upgrade.queue();
      e.upgrade(phase);
      e.engine.importer.begin({ tables: ["t"] });
      const now = open(d, sharded());
      const before = now.all();
      expect(before.rows).toHaveLength(9);
      now.upgrade();
      expect([now.all(), leftovers(d), now.engine.upgrade.plan()[0]!.state], phase).toEqual([before, [], "current"]);
    }
  });

  test("a key put back in a table of many rows that no longer has `.shard()`", () => {
    const d = createNodeSqliteDriver();
    const both = (t: any) => t.index("by_org", ["org"]).index("by_org_s", ["org", "s"]);
    const insert = (e: ReturnType<typeof open>, o: string) => e.tx((db) => db.insert("t", { org: o, s: "z" }));
    insert(open(d, both(notes().shard("org", "org"))), "a");
    d.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000) INSERT INTO t (_rowid, _id, _creationTime, org, s, _s_by_org_s) SELECT i, 'x' || i, i / 1000.0, 'a', '', x'0700' FROM n`);
    const e = open(d, both(notes()));
    expect(() => insert(e, "b")).toThrow(/whose index keys leave it out/);
    e.engine.upgrade.queue();
    e.upgrade(undefined, 20_000);
    insert(e, "b");
    const by = (o: string) => e.read((db) => db.query("t").withIndex("by_org_s", (q: any) => q.eq("org", o).eq("s", "z")).collect()).length;
    expect([columns(d), by("a"), by("b"), leftovers(d)]).toEqual([["_t_by_org", "_t_by_org_s"], 1, 1, []]);
  }, 60_000);
});

describe("what an upgrade does not do", () => {
  const started = (phase = "verify") => {
    const d = createNodeSqliteDriver();
    fill(open(d, sharded(), { compactFormat: 3 }));
    const e = open(d, sharded());
    fill(e, 1);
    e.engine.upgrade.queue();
    e.upgrade(phase);
    return { d, e, before: e.all() };
  };

  test.each([
    ["a copy that is not the table", `UPDATE _ember_up_t SET s = 'q' WHERE _rowid = (SELECT max(_rowid) FROM t)`, "the copy has another row for"],
    ["a copy with a key of its own", `UPDATE _ember_up_t SET _t_by_s = x'07' WHERE _rowid = (SELECT max(_rowid) FROM t)`, "the copy has another row for"],
    ["a copy with a row more", `INSERT INTO _ember_up_t (_rowid, _id, _creationTime) SELECT max(_rowid) - 1, 'x', 0 FROM t`, "the copy has"],
    // (No id has a small letter there.)
    ["a key that does not end in the time and id of its row", `UPDATE t SET _k_by_s = CAST(substr(_k_by_s, 1, length(_k_by_s) - 2) || x'6100' AS BLOB) WHERE _rowid = (SELECT max(_rowid) FROM t)`, "in by_s does not end in its creation time and id"],
    ["rows that are not in the order of creation", `UPDATE t SET _creationTime = 1 WHERE _rowid = (SELECT max(_rowid) FROM t)`, "is not in the order of creation"],
  ])("it refuses %s, and leaves the table", (_, sql, note) => {
    const { d, e } = started();
    d.exec(sql);
    const was = d.exec("SELECT * FROM t").rows;
    e.upgrade();
    const [plan] = e.engine.upgrade.plan();
    expect([plan!.state, plan!.note, d.exec("SELECT * FROM t").rows, leftovers(d), plan!.format]).toEqual(["failed", expect.stringContaining(note), was, [], 3]);
    // Asked for again, it tries again.
    e.engine.upgrade.queue();
    expect(e.engine.upgrade.states()).toMatchObject([{ phase: "clean", note: null }]);
    e.engine.upgrade.step();
    expect(e.engine.upgrade.states()).toMatchObject([{ phase: "queued", note: null }]);
  });

  test("a step that throws ends the upgrade of its table and no other, and what it left goes when it is asked for again or stopped", () => {
    for (const again of [true, false]) {
      const { d, e } = started();
      const before = e.all();
      e.engine.upgrade.fail("the disk said no");
      expect([e.engine.upgrade.states(), e.engine.upgrade.step().done]).toEqual([[expect.objectContaining({ phase: "failed", note: "the disk said no" })], true]);
      // Nothing of it holds the table back: no trigger writes to the copy.
      expect(d.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%_ember_up%'").rows).toEqual([]);
      if (again) e.engine.upgrade.queue();
      else expect(e.engine.upgrade.stop()).toEqual(["t"]);
      e.upgrade();
      expect([e.engine.upgrade.plan()[0]!.format, e.engine.upgrade.states(), leftovers(d), e.all()]).toEqual([again ? 4 : 3, [], [], before]);
    }
  });

  test("a shard that is nearly full while it is copied keeps its table as it is", () => {
    const { d, e } = started("copy");
    e.engine.upgrade.step({ room: () => 49_000_000 });
    e.upgrade();
    expect([e.engine.upgrade.plan()[0], leftovers(d)]).toEqual([expect.objectContaining({ state: "failed", format: 3, note: expect.stringContaining("the shard grew") }), []]);
  });

  test("it does not begin without room, for a copy in classic storage, or where the app asks for an older format", () => {
    const d = createNodeSqliteDriver();
    fill(open(d, sharded(), { compactFormat: 3 }));
    const old = open(d, sharded(), { compactFormat: 3 });
    expect(() => old.engine.upgrade.queue()).toThrow(/compactFormat/);
    const e = open(d, sharded());
    expect(() => e.engine.upgrade.queue(["x"])).toThrow(/no table "x"/);
    e.engine.upgrade.queue();
    e.engine.upgrade.step({ room: () => 100 });
    expect([e.engine.upgrade.plan()[0]!.note, leftovers(d)]).toEqual([expect.stringMatching(/^the copy needs about 0\.\d MB and the shard has 0\.0 MB left/), []]);
    const c = open(createNodeSqliteDriver(), notes().replicated(), { tableStorage: "classic" });
    expect([c.engine.upgrade.queue(), c.engine.upgrade.plan()]).toEqual([[], [expect.objectContaining({ state: "skipped", format: "classic" })]]);
  });

  test("a number of the shard key's text, written while the table is copied, keeps the key in", () => {
    const d = createNodeSqliteDriver();
    const five = (o?: Partial<CreateEngineOptions>) => open(d, sharded(), { ...o, shard: "org:5", valid: false });
    five({ compactFormat: 3 }).tx((db) => ["x", "y"].forEach((s) => db.insert("t", { org: "5", s })));
    const e = five();
    e.engine.upgrade.queue();
    e.upgrade("copy");
    e.tx((db) => db.insert("t", { org: 5, s: "z" }));
    e.upgrade();
    expect([columns(d), e.read((db) => db.query("t").withIndex("by_org_s", (q: any) => q.eq("org", "5")).collect()).length, leftovers(d)]).toEqual([["_t_by_org", "_t_by_org_s", "_t_by_s", "_t_by_n"], 2, []]);
  });
});

describe("a turn of an upgrade that is saved halfway (#493)", () => {
  /** `d` whose writes stop after `at` of them, and are kept. */
  const cutting = (d: Driver, at: number) => {
    const state = { writes: 0, cut: false };
    const driver = { ...d, exec: (q: string, ...p: any[]) => { if (state.cut || (!/^\s*(SELECT|PRAGMA|WITH)/i.test(q) && state.writes++ >= at)) { state.cut = true; throw new Error("cut"); } return d.exec(q, ...p); }, transaction: (f: () => unknown) => f() } as unknown as SqlDriver;
    return { driver, state };
  };

  test("at each write of each step, the table has all its rows, and the upgrade ends", () => {
    let cuts = 0;
    for (let step = 0, more = true; more; step++) {
      for (let at = 0; ; at++) {
        const d = createNodeSqliteDriver();
        fill(open(d, sharded(), { compactFormat: 3 }), 5);
        const e = open(d, sharded());
        const before = e.all();
        e.engine.upgrade.queue();
        for (let k = 0; k < step; k++) more = !e.engine.upgrade.step({ limit: 3 }).done;
        if (!more) break;
        const { driver, state } = cutting(d, at);
        const half = createEngine({ schema: defineSchema({ shards: { org }, tables: { t: sharded() } }), driver, shardName: () => "org:a" });
        try { half.upgrade.step({ limit: 3 }); } catch (x) { if (!state.cut) throw x; }
        if (!state.cut) break;
        cuts++;
        d.transaction(() => rebuildDerived(d, (half as any).kinds, { shard: "org:a" }));
        const next = open(d, sharded());
        expect(next.all(), `step ${step}, cut ${at}`).toEqual(before);
        next.upgrade();
        expect([next.all(), leftovers(d), next.engine.upgrade.plan()[0]!.state], `step ${step}, cut ${at}`).toEqual([before, [], "current"]);
        expect(columns(d)).toEqual(SHORT);
      }
    }
    expect(cuts).toBeGreaterThan(30);
  });
});
