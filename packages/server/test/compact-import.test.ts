// Imported documents in compact storage (docs/design/compact-import.md, #216): tables whose `_rowid` counts 1/4096 ms. The random walks against
// classic storage are in key-format-4.test.ts, what a cut transaction leaves in rebuild.test.ts, and the upgrade's own rules in upgrade.test.ts.
import { describe, expect, test } from "vitest";
import {
  classicTables, createEngine, DocSetHash, defineSchema, defineShard, defineTable, makeConvexId, makeIdMicros, mutationGeneric, queryGeneric, seededRandom, v,
  type CreateEngineOptions, type Doc, type Engine,
} from "../src/index.ts";
import { FINE, IMPORT_TIME_END, readStorage, rowidOf, rowidOfId, slotOf, timeOf } from "../src/storage.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

type Row = Record<string, any>;
const NOW = 1_790_000_000_000;
const STEP = 1 / FINE;
const T0 = 1_700_000_000_000;
const [MIN, DAY] = [60_000, 86_400_000];
const foreignIds = { convex: { 1: "notes", 2: "other" } };
const rnd = seededRandom(216);
const cid = (n = 1) => makeConvexId(n, rnd);

const notes = () => defineTable({ s: v.string(), n: v.number() }).index("by_s", ["s"]);
const plain = () => defineSchema({ tables: { notes: notes(), other: defineTable({ n: v.number() }) } });
const rich = () => defineSchema({ tables: { notes: notes().searchIndex("search", { searchField: "s" }).aggregate("per_s", { by: ["s"], count: true, max: ["_creationTime"] } as any), other: defineTable({ n: v.number() }) } });

const functions = {
  f: {
    insert: mutationGeneric({ args: { t: v.string(), doc: v.any(), id: v.optional(v.string()) }, handler: (ctx: any, a: any) => ctx.db.insert(a.t, a.doc, ...(a.id ? [{ id: a.id }] : [])) }),
    many: mutationGeneric({ args: { n: v.number() }, handler: (ctx: any, a: any) => Array.from({ length: a.n }, (_, i) => ctx.db.insert("notes", { s: "new", n: i })) }),
    patch: mutationGeneric({ args: { id: v.string(), doc: v.any() }, handler: (ctx: any, a: any) => ctx.db.patch(a.id, a.doc) }),
    remove: mutationGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => ctx.db.delete(a.id) }),
    get: queryGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => ctx.db.get(a.id) }),
    all: queryGeneric({ args: { t: v.string() }, handler: (ctx: any, a: any) => ctx.db.query(a.t).collect() }),
    byS: queryGeneric({ args: { s: v.string() }, handler: (ctx: any, a: any) => ctx.db.query("notes").withIndex("by_s", (q: any) => q.eq("s", a.s)).collect() }),
    search: queryGeneric({ args: { q: v.string() }, handler: (ctx: any, a: any) => ctx.db.query("notes").withSearchIndex("search", (q: any) => q.search("s", a.q)).collect() }),
    total: queryGeneric({ args: { s: v.string() }, handler: (ctx: any, a: any) => ctx.db.aggregate("notes", "per_s").get([a.s]) }),
  },
};

type D = ReturnType<typeof createNodeSqliteDriver>;
function open(driver: D = createNodeSqliteDriver(), schema: any = plain(), o: Partial<CreateEngineOptions> = {}) {
  const clock = { now: NOW };
  const engine = createEngine({ schema, functions: functions as any, driver, now: () => clock.now, random: seededRandom(5), storage: { shard: () => "org:a" }, ...o });
  engine.migrate();
  const sql = (s: string, ...p: any[]) => driver.exec(s, ...p).rows as Row[];
  return {
    engine, driver, clock, sql,
    run: (f: string, args: Row) => engine.runMutation(`f:${f}`, args).value as any,
    ask: (f: string, args: Row) => engine.runQuery(`f:${f}`, args).value as any,
    begin: (tables = ["notes"]) => engine.importer.begin({ foreignIds, tables }),
    put: (docs: Row[], t = "notes") => expect(engine.importer.documents(t, docs)).toEqual({ written: docs.length, invalid: [] }),
    storage: (t = "notes") => readStorage((s, ...p) => sql(s, ...p) as any, t),
    marker: () => sql(`SELECT value FROM _ember_meta WHERE key = 'storage'`)[0]?.value,
    moved: () => new Map(sql(`SELECT name FROM sqlite_master WHERE name = '_import_moved'`).length ? sql(`SELECT id, time FROM _import_moved`).map((r) => [r.id, r.time]) : []),
    fill: () => {
      while (!engine.backfillStep(100).done);
    },
  };
}
type S = ReturnType<typeof open>;
const doc = (ct: number, x: Partial<Row> = {}): Row => ({ _id: cid(), _creationTime: ct, s: "a", n: 1, ...x });
const sorted = (docs: Row[]) => [...docs].sort((a, b) => a._creationTime - b._creationTime || (a._id < b._id ? -1 : 1));
/** What `ember import verify` compares. */
const hashOf = (e: Engine, t = "notes", limit = 7) => {
  const h = new DocSetHash();
  for (let after: number | null = 0, k = 0; after !== null; k++) {
    expect(k).toBeLessThan(10_000);
    const p = e.importer.hash(t, after, limit);
    h.merge(p);
    after = p.next;
  }
  return [h.count, h.sum];
};
const hashed = (docs: Row[]) => {
  const h = new DocSetHash();
  for (const d of docs) h.add(d);
  return [h.count, h.sum];
};
/** Classic storage, as an import from before #216 left it. */
const older = (driver: D, schema: any, docs: Row[]) => {
  const s = open(driver, schema, { compactFormat: 3 });
  s.begin();
  if (docs.length) s.put(docs);
  s.engine.importer.finish();
  s.fill();
  expect([...classicTables(driver)]).toEqual(["notes"]);
  return s;
};

describe("the unit", () => {
  test("a time, its `_rowid` and an id with its µs go into each other exactly", () => {
    const [us, fine] = [{}, { perMs: FINE } as const];
    for (let i = 0; i < 20_000; i++) {
      const at = Math.floor(rnd() * (IMPORT_TIME_END - 2 ** 40) * FINE) + 2 ** 52;
      expect(rowidOf(fine, timeOf(fine, at))).toBe(at);
      const micros = Math.floor((2 ** 40 + rnd() * (IMPORT_TIME_END - 2 ** 40)) * 1000);
      const id = makeIdMicros("notes", micros, rnd);
      expect(rowidOfId(us, id)).toBe(micros);
      // The document's time is that of the µs, as in a table that counts them.
      expect(timeOf(fine, rowidOfId(fine, id)!)).toBe(micros / 1000);
      // Whoever looks by time, as a client does, sees the same slot.
      const [a, z] = slotOf(fine, micros);
      const inside = (r: number) => timeOf(fine, r) >= (micros - 0.5) / 1000 && timeOf(fine, r) < (micros + 0.5) / 1000;
      expect([a - 1, a, z, z + 1].map(inside)).toEqual([false, true, true, false]);
    }
    expect(rowidOfId(fine, cid())).toBeUndefined();
  });
});

describe("begin", () => {
  test("an empty table and one with documents: the unit, the marker, and the same documents and answers", () => {
    const s = open(undefined, rich());
    const ids = [s.run("many", { n: 5 }), s.run("many", { n: 5 })].flat();
    const before = [s.ask("all", { t: "notes" }), s.ask("byS", { s: "new" }), s.ask("search", { q: "new" }), s.ask("total", { s: "new" })];
    expect(s.begin(["notes", "other"])).toEqual({ converted: ["notes", "other"] });
    expect([s.storage(), s.storage("other")]).toEqual([1, 2].map(() => ({ compact: true, legacy: true, v3: true, v4: true, perMs: FINE })));
    expect([s.marker(), [...classicTables(s.driver)]]).toEqual(["4", []]);
    expect([s.ask("all", { t: "notes" }), s.ask("byS", { s: "new" }), s.ask("search", { q: "new" }), s.ask("total", { s: "new" })]).toEqual(before);
    for (const id of ids) expect(s.ask("get", { id })._id).toBe(id);
    // Ids of compact storage say where their row is in this unit too: none of them is in the index of ids.
    expect(s.sql("SELECT count(*) AS n FROM notes WHERE _legacy IS NOT NULL")).toEqual([{ n: 0 }]);
    expect(s.begin(["notes", "other"])).toEqual({ converted: [] });
    // After a restart it is so still.
    const again = open(s.driver, rich());
    expect([again.storage().perMs, again.ask("all", { t: "notes" }), again.engine.storageBehind()]).toEqual([FINE, before[0], false]);
  });

  test("the marker of format 4 is written for a table without an index of the app, which an older runtime would misread", () => {
    const s = open(undefined, plain(), { compactFormat: 3 });
    expect(s.marker()).toBe("3");
    const now = open(s.driver);
    now.begin(["other"]);
    expect([now.marker(), now.storage("other").perMs]).toEqual(["4", FINE]);
  });

  test("a table that an older import left classic: ties move in Convex's order, are remembered, and `verify` finds each document as it came", () => {
    const T = 1_700_000_000_000;
    const docs = sorted([doc(T), doc(T), doc(T), doc(T + STEP), doc(T + 9), doc(T + 9 + 1e-4), doc(0), doc(0), doc(0.1 + 0.2), doc(2 ** 41 - 2 * MIN)]);
    const driver = createNodeSqliteDriver();
    const was = older(driver, rich(), docs);
    // (One that the app wrote there: its id says another µs than its time.)
    const mine = was.run("insert", { t: "notes", doc: { s: "mine", n: 2 } });
    const s = open(driver, rich());
    expect(s.storage().compact).toBe(false);
    expect(s.begin()).toEqual({ converted: ["notes"], staged: true });
    s.fill();
    const got = s.ask("all", { t: "notes" }) as Doc[];
    expect(got.filter((d) => d._id !== mine).map((d) => d._id)).toEqual(docs.map((d) => d._id));
    const at = new Map(got.map((d) => [d._id, d._creationTime]));
    expect(docs.map((d) => at.get(d._id)).slice(0, 7)).toEqual([0, STEP, Math.round(0.3 * FINE) / FINE, T, T + STEP, T + 2 * STEP, T + 3 * STEP]);
    expect([...s.moved().keys()].sort()).toEqual(docs.filter((d) => at.get(d._id) !== d._creationTime).map((d) => d._id).sort());
    expect(s.ask("get", { id: mine })).toMatchObject({ s: "mine" });
    expect(hashOf(s.engine)).toEqual(hashed([...docs, s.ask("get", { id: mine })]));
    expect(s.ask("search", { q: "mine" })).toHaveLength(1);
    // An aggregate of the times counts them where they are now.
    expect(s.ask("total", { s: "a" })).toMatchObject({ count: docs.length, max: { _creationTime: 2 ** 41 - 2 * MIN } });
  });

  test("stays classic: a replicated table, a document dated after 2039, an app that asks for format 3, columns that are not the schema's", () => {
    const rep = open(undefined, defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { notes: notes().replicated(), other: defineTable({ n: v.number() }) } }), { shardName: () => "global:main" });
    rep.begin();
    expect([rep.storage().compact, [...classicTables(rep.driver)]]).toEqual([false, ["notes"]]);
    rep.put([doc(5), doc(5)]);
    expect(rep.ask("all", { t: "notes" }).map((d: Doc) => d._creationTime)).toEqual([5, 5]);

    const far = open();
    far.clock.now = 2 ** 41 + 5;
    far.run("many", { n: 2 });
    far.begin();
    expect([far.storage().compact, far.ask("all", { t: "notes" }).length]).toEqual([false, 2]);

    const three = open(undefined, plain(), { compactFormat: 3 });
    three.begin();
    expect([three.storage().compact, three.marker()]).toEqual([false, "3"]);

    const odd = open();
    odd.run("many", { n: 2 });
    odd.sql("ALTER TABLE notes ADD COLUMN strange TEXT");
    odd.begin();
    expect(odd.storage().compact).toBe(false);
  });

  test("an aggregate that is being filled starts again, with and without a batch after it", () => {
    for (const batch of [false, true]) {
      const driver = createNodeSqliteDriver();
      const s = open(driver);
      s.run("many", { n: 40 });
      const later = defineSchema({ tables: { notes: notes().aggregate("per_s", { by: ["s"], count: true }), other: defineTable({ n: v.number() }) } });
      const t = open(driver, later);
      t.engine.backfillStep(15);
      expect(t.begin()).toEqual({ converted: ["notes"], staged: true });
      if (batch) t.put([doc(5, { s: "new" }), doc(NOW + 5, { s: "new" })]);
      if (batch) t.engine.importer.finish();
      t.run("many", { n: 1 });
      t.fill();
      expect(t.ask("total", { s: "new" })).toMatchObject({ count: batch ? 43 : 41 });
    }
  });

  test("the keys keep the shard key while the index that would tell of a row with another one is still to be filled", () => {
    const o = { shardName: () => "org:a" };
    const [shards, base] = [{ org: defineShard({ key: v.string() }) }, () => defineTable({ s: v.string(), n: v.number() })];
    const s = open(undefined, defineSchema({ shards, tables: { notes: base(), other: defineTable({ n: v.number() }) } }), o);
    for (const x of ["a", "b", "a"]) s.run("insert", { t: "notes", doc: { s: x, n: 1 } });
    const sharded = defineSchema({ shards, tables: { notes: (base() as any).shard("org", "s").index("by_s", ["s", "n"]), other: defineTable({ n: v.number() }) } });
    const t = open(s.driver, sharded, o);
    expect(t.sql(`SELECT name FROM _ember_indexes`)).toEqual([{ name: "by_s" }]);
    t.begin();
    t.fill();
    expect([t.storage().own, t.storage().perMs, t.ask("byS", { s: "a" }).length, t.ask("byS", { s: "b" }).length]).toEqual([undefined, FINE, 2, 1]);
  });

  test("a transaction of the caller that is rolled back takes the unit out of memory too: what is written after it is found", () => {
    const org = defineShard({ key: v.string() });
    for (const schema of [plain(), defineSchema({ shards: { org }, tables: { notes: notes().shard("org", "s"), other: defineTable({ n: v.number() }) } })]) {
      const s = open(undefined, schema, { shardName: () => "org:a" });
      const [first] = [s.run("insert", { t: "notes", doc: { s: "a", n: 1 } })];
      const was = s.storage();
      expect(() => s.driver.transaction(() => {
        expect(s.begin().converted).toEqual(["notes"]);
        throw new Error("a later write of the turn");
      })).toThrow("a later write");
      expect(s.storage()).toEqual(was);
      const second = s.run("insert", { t: "notes", doc: { s: "a", n: 2 } });
      const read = (e: S) => [first, second].map((id) => e.ask("get", { id })?.n).concat(e.ask("byS", { s: "a" }).map((d: Row) => d.n));
      expect(read(s)).toEqual([1, 2, 1, 2]);
      expect(read(open(s.driver, schema, { shardName: () => "org:a" }))).toEqual([1, 2, 1, 2]);
      // And the next one does it.
      expect(s.begin().converted).toEqual(["notes"]);
      s.put([doc(5, { n: 0 })]);
      expect(read(s)).toEqual([1, 2, 0, 1, 2]);
    }
  });

  // (The real limit, which node:sqlite does not have: packages/runtime/test/import.test.ts.)
  test("a table with no column left for the mark of an old id: its keys stay whole, or the import is refused", () => {
    const org = defineShard({ key: v.string() });
    const o = { shardName: () => "org:a" };
    /** The first index is of the shard key alone, or not. */
    const make = (fields: number, own: boolean, alone = false) => {
      let t: any = defineTable({ s: v.string(), ...Object.fromEntries(Array.from({ length: fields - 1 }, (_, i) => [`f${i}`, v.optional(v.number())])) });
      if (own) t = t.shard("org", "s");
      for (let i = 0; i < 32; i++) t = t.index(i ? `by_${i}` : "by_s", i || !alone ? ["s", `f${i}`] : ["s"]);
      return defineSchema({ shards: { org }, tables: { notes: t, other: defineTable({ n: v.number() }) } });
    };
    const columns = (s: S) => s.sql("SELECT count(*) AS n FROM pragma_table_xinfo('notes')")[0]!.n;
    const read = (s: S) => [s.storage().perMs, s.storage().own, columns(s), s.ask("byS", { s: "a" }).length];
    const s = open(undefined, make(63, true), o);
    expect(columns(s)).toBe(100);
    expect(s.begin().converted).toEqual(["notes"]);
    s.put([doc(T0, { n: undefined }), doc(T0, { n: undefined })]);
    expect(read(s)).toEqual([FINE, undefined, 100, 2]);
    // One that is classic already.
    const old = open(older(createNodeSqliteDriver(), make(63, true), [doc(5, { n: undefined })]).driver, make(63, true), o);
    old.engine.upgrade.queue();
    old.engine.upgrade.step();
    expect(read(old)).toEqual([FINE, undefined, 100, 1]);
    for (const schema of [make(64, false), make(64, true, true)]) {
      const full = open(undefined, schema, o);
      full.run("insert", { t: "notes", doc: { s: "a" } });
      const before = read(full);
      expect([before[2], before[3]]).toEqual([100, 1]);
      expect(() => full.begin(["other", "notes"])).toThrow(/notes cannot take imported documents: it has no column left/);
      expect([read(full), full.storage("other").perMs, full.sql(`SELECT 1 FROM _ember_meta WHERE key = 'classic_tables'`)]).toEqual([before, undefined, []]);
    }
  });
});

describe("a batch", () => {
  const T = 1_700_000_000_000;
  /** Mutations of several sizes, some of which start at the time of another. */
  const source = (n: number, seed: number): Row[] => {
    const r = seededRandom(seed);
    const docs: Row[] = [];
    let at = T;
    while (docs.length < n) {
      at = r() < 0.3 ? at : at + 1 + r() * 5;
      const start = Math.ceil(at * FINE) / FINE;
      const size = r() < 0.5 ? 1 : 1 + Math.floor(r() * 12);
      for (let i = 0; i < size; i++) docs.push({ _id: makeConvexId(1, r), _creationTime: start + i * STEP, s: `s${docs.length % 5}`, n: r() });
    }
    return docs.slice(0, n);
  };
  const rowsOf = (s: S) => s.sql("SELECT _rowid, _id, _creationTime, s, n, _legacy FROM notes ORDER BY _rowid");

  test("sorted by time, the order is Convex's; what moved is remembered; sent again, cut, or in other batches, the rows are the same", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const docs = sorted(source(300, seed));
      const r = seededRandom(seed * 7);
      const load = (cut: boolean) => {
        let s = open();
        s.begin();
        const [size, again] = cut ? [1 + Math.floor(r() * 60), 0.4] : [50, 0];
        for (let i = 0; i < docs.length; i += size) {
          const batch = docs.slice(i, i + size);
          if (r() < again) {
            // Stopped at some statement: nothing of it stays, and the next try is by another isolate, or by the same.
            const exec = s.driver.exec;
            let left = Math.floor(r() * 25);
            s.driver.exec = ((q: string, ...p: any[]) => {
              if (/^\s*(INSERT|DELETE|UPDATE)/i.test(q) && left-- <= 0) throw new Error("cut");
              return exec.call(s.driver, q, ...p);
            }) as typeof exec;
            try {
              s.engine.importer.documents("notes", batch);
            } catch (e) {
              expect(String(e)).toMatch(/cut/);
            }
            s.driver.exec = exec;
            if (r() < 0.5) s = open(s.driver);
          }
          s.put(batch);
          if (r() < again) s.put(docs.slice(Math.max(0, i - 30), i + size));
        }
        return s;
      };
      const [one, two] = [load(false), load(true)];
      expect(rowsOf(two), `seed ${seed}`).toEqual(rowsOf(one));
      expect([...two.moved()].sort()).toEqual([...one.moved()].sort());
      const got = one.ask("all", { t: "notes" }) as Doc[];
      expect(got.map((d) => d._id)).toEqual(docs.map((d) => d._id));
      expect(one.moved().size).toBeGreaterThan(0);
      for (const [i, d] of got.entries()) expect([d._creationTime !== docs[i]!._creationTime, d._creationTime - docs[i]!._creationTime < 0.05]).toEqual([one.moved().has(d._id), true]);
      expect(hashOf(one.engine)).toEqual(hashed(docs));
      expect(one.engine.importer.finish().moved).toBe(one.moved().size);
    }
  });

  test("in the order of the ids, no document is lost and none is twice", () => {
    for (let seed = 1; seed <= 6; seed++) {
      const docs = source(300, seed).sort((a, b) => (a._id < b._id ? -1 : 1));
      const s = open();
      s.begin();
      for (let i = 0; i < docs.length; i += 40) s.put(docs.slice(i, i + 40));
      expect(hashOf(s.engine)).toEqual(hashed(docs));
      for (const d of docs) expect(s.ask("get", { id: d._id })).toMatchObject({ s: d.s, n: d.n });
      // One batch is sorted by the shard.
      const t = open();
      t.begin();
      t.put(docs);
      expect(t.ask("all", { t: "notes" }).map((d: Doc) => d._id)).toEqual(sorted(docs).map((d) => d._id));
    }
  });

  test("a document that comes again: the same time keeps the row, another one moves it, and a delete forgets it", () => {
    const s = open();
    s.begin();
    const [a, b, c] = sorted([doc(T), doc(T), doc(T)]) as [Row, Row, Row];
    s.put([a, b, c]);
    expect([...s.moved().keys()].sort()).toEqual([b._id, c._id].sort());
    s.put([{ ...c, n: 5 }]);
    expect(s.ask("get", { id: c._id })).toEqual({ ...c, n: 5, _creationTime: T + 2 * STEP });
    // Its stored time is no time that it came with.
    s.put([{ ...c, _creationTime: T + 9 }]);
    expect([s.ask("get", { id: c._id })._creationTime, s.moved().has(c._id), s.sql("SELECT count(*) AS n FROM notes")]).toEqual([T + 9, false, [{ n: 3 }]]);
    s.put([{ ...c, _creationTime: T }]);
    expect([s.ask("get", { id: c._id })._creationTime, s.moved().get(c._id)]).toEqual([T + 2 * STEP, T]);
    expect(s.engine.importer.delete("notes", [c._id, b._id, "nope"])).toEqual({ deleted: 2 });
    expect(s.moved().size).toBe(0);
    // The app deletes one, whose entry stays: it comes again, to its own place.
    s.put([b]);
    s.run("remove", { id: a._id });
    s.run("remove", { id: b._id });
    expect(s.moved().size).toBe(1);
    s.put([b]);
    expect([s.ask("get", { id: b._id })._creationTime, s.moved().size, hashOf(s.engine)]).toEqual([T, 0, hashed([b])]);
    // Two of one id in one batch: the last one counts.
    expect(s.engine.importer.documents("notes", [{ ...a, n: 1 }, { ...a, n: 2 }]).written).toBe(2);
    expect(s.ask("get", { id: a._id }).n).toBe(2);
  });

  test("changes are told as before and after", () => {
    const s = open();
    s.begin();
    const d = doc(T);
    const told: any[] = [];
    const put = (x: Row) => s.engine.importer.documents("notes", [x], { onChanges: (c) => void told.push(...c) });
    put(d), put(d), put({ ...d, _creationTime: T + 1 });
    s.engine.importer.delete("notes", [d._id], { onChanges: (c) => void told.push(...c) });
    const later = { ...d, _creationTime: T + 1 };
    expect(told.map((c) => [c.before, c.after])).toEqual([[null, d], [d, later], [later, null]]);
  });

  test("what a batch, a delta and a delete read does not grow with the table, nor with how many documents have one time", () => {
    const cost = (n: number, one: boolean) => {
      const s = open();
      s.begin();
      const docs = sorted(Array.from({ length: n + 100 }, (_, i) => doc(one ? T : T + i)));
      for (let i = 0; i < n; i += 500) s.put(docs.slice(i, Math.min(n, i + 500)));
      let read = 0;
      const exec = s.driver.exec;
      s.driver.exec = ((q: string, ...p: any[]) => {
        const r = exec.call(s.driver, q, ...p);
        if (/FROM "notes"/.test(q)) {
          const plan = (exec.call(s.driver, `EXPLAIN QUERY PLAN ${q}`, ...p).rows as Row[]).map((x) => x.detail).join("; ");
          expect(plan).not.toMatch(/SCAN notes/);
          read += r.rows.length;
        }
        return r;
      }) as typeof exec;
      s.put(docs.slice(n));
      s.put(docs.slice(n));
      s.engine.importer.delete("notes", docs.slice(n).map((d) => d._id));
      return read;
    };
    for (const one of [false, true]) expect(cost(4000, one)).toBeLessThanOrEqual(cost(1000, one) + 20);
  });

  test("dates that cannot be a place are refused, with the document", () => {
    const s = open();
    s.begin();
    const r = s.engine.importer.documents("notes", [doc(-1), doc(IMPORT_TIME_END), doc(IMPORT_TIME_END - STEP), doc(NaN), doc(-0)]);
    expect([r.written, r.invalid.map((x) => x.index)]).toEqual([2, [0, 1, 3]]);
    expect(r.invalid[1]!.message).toMatch(/after 2039-09-06/);
  });

  test("the document of time 0 is on the first page of an export and of a hash, whatever the size of the page", () => {
    const s = open();
    s.begin();
    const docs = [doc(0), doc(STEP), doc(1), doc(T)];
    s.put(docs);
    for (const limit of [1, 2, 3, 100]) {
      expect(hashOf(s.engine, "notes", limit)).toEqual(hashed(docs));
      const got: unknown[] = [];
      for (let after: number | null = 0; after !== null; ) {
        const p = s.engine.importer.page("notes", after, limit);
        got.push(...p.docs);
        after = p.next;
      }
      expect(got).toEqual(docs);
    }
  });
});

describe("the app after an import", () => {
  const T = 1_700_000_000_000;

  test("ids of both kinds: get, patch, delete, an id of the caller's, and new documents behind the imported ones", () => {
    const s = open();
    s.begin();
    const [a, b] = [doc(T), doc(T + STEP)];
    s.put([a, b]);
    const mine = s.run("insert", { t: "notes", doc: { s: "mine", n: 1 } });
    expect(s.ask("get", { id: mine })._creationTime).toBe(NOW);
    s.run("patch", { id: a._id, doc: { s: "x" } });
    s.run("patch", { id: mine, doc: { s: "x" } });
    expect(s.ask("byS", { s: "x" }).map((d: Doc) => d._id)).toEqual([a._id, mine]);
    expect(s.ask("byS", { s: "a" }).map((d: Doc) => d._id)).toEqual([b._id]);
    s.run("remove", { id: a._id });
    s.run("remove", { id: mine });
    expect(s.ask("all", { t: "notes" }).map((d: Doc) => d._id)).toEqual([b._id]);
    const given = makeIdMicros("notes", NOW * 1000 - 77, rnd);
    expect(s.run("insert", { t: "notes", doc: { s: "g", n: 1 }, id: given })).toBe(given);
    expect(s.ask("get", { id: given })).toEqual({ _id: given, _creationTime: (NOW * 1000 - 77) / 1000, s: "g", n: 1 });
    expect(() => s.run("insert", { t: "notes", doc: { s: "g", n: 1 }, id: given })).toThrow(/already exists/);
  });

  test("an id of the caller's is refused where any document is within half a µs of it, as a client expects, and only there", () => {
    const s = open();
    s.begin();
    const micros = NOW * 1000 - 500;
    const at = rowidOf({ perMs: FINE }, micros / 1000);
    for (const [k, free] of [[-3, true], [-2, false], [-1, false], [0, false], [1, false], [2, false], [3, true]] as const) {
      const near = doc(timeOf({ perMs: FINE }, at + k));
      s.put([near]);
      const inSlot = near._creationTime >= (micros - 0.5) / 1000 && near._creationTime < (micros + 0.5) / 1000;
      const id = makeIdMicros("notes", micros, rnd);
      const insert = () => s.run("insert", { t: "notes", doc: { s: "g", n: 1 }, id });
      if (free || !inSlot) {
        expect(insert()).toBe(id);
        s.run("remove", { id });
      } else expect(insert).toThrow(/holds the µs/);
      expect(!inSlot || !free).toBe(true);
      s.engine.importer.delete("notes", [near._id]);
    }
  });

  test("a document from the future: the clock of the shard goes on, in its table and in others, also after a restart, and past it when its time comes", () => {
    const future = [NOW + 5 * DAY, NOW + 5 * DAY + 0.001, NOW + 5 * DAY + 0.0015];
    const s = open();
    s.begin(["notes", "other"]);
    s.put(future.map((ct) => doc(ct)));
    const timeOfNew = (x: S, t: string) => x.ask("get", { id: x.run("insert", { t, doc: t === "notes" ? { s: "n", n: 1 } : { n: 1 } }) })._creationTime as number;
    expect([timeOfNew(s, "notes"), timeOfNew(s, "other"), timeOfNew(s, "notes")]).toEqual([NOW, NOW + 0.001, NOW + 0.002]);
    const again = open(s.driver);
    again.clock.now = NOW + 1000;
    expect([timeOfNew(again, "notes"), timeOfNew(again, "other")]).toEqual([NOW + 1000, NOW + 1000.001]);
    // Its time comes, with the place known from before, and by a new isolate.
    for (const x of [again, open(s.driver)]) {
      x.clock.now = NOW + 5 * DAY;
      const times = [1, 2, 3].map(() => timeOfNew(x, "notes"));
      expect(times).toEqual([...times].sort((p, q) => p - q));
      expect(Math.min(...times)).toBeGreaterThan(future[2]!);
      expect(Math.max(...times)).toBeLessThan(NOW + 5 * DAY + 0.02);
    }
    const all = s.ask("all", { t: "notes" }) as Doc[];
    expect([all.length, new Set(all.map((d) => d._creationTime)).size]).toEqual([12, 12]);
  });

  test("new documents find their way through imported ones that are as close as they can be", () => {
    const s = open();
    s.begin();
    const [start, n] = [rowidOf({ perMs: FINE }, NOW + 70_000), 3000];
    s.put(Array.from({ length: n }, (_, i) => doc(timeOf({ perMs: FINE }, start + i))));
    expect(s.run("many", { n: 3 })).toHaveLength(3);
    s.clock.now = NOW + 70_000;
    let statements = 0;
    const exec = s.driver.exec;
    s.driver.exec = ((q: string, ...p: any[]) => (statements++, exec.call(s.driver, q, ...p))) as typeof exec;
    const [id] = s.run("many", { n: 1 });
    expect(statements).toBeLessThan(60);
    expect(s.ask("get", { id })._creationTime).toBeGreaterThan(timeOf({ perMs: FINE }, start + n - 1));
    // Also when the clock went back, and the shard goes on from its last document.
    const last = rowidOf({ perMs: FINE }, s.ask("get", { id })._creationTime);
    s.put(Array.from({ length: n }, (_, i) => doc(timeOf({ perMs: FINE }, last + 1 + i))));
    s.clock.now = NOW - 60_000;
    statements = 0;
    expect(s.ask("get", { id: s.run("many", { n: 1 })[0] })._creationTime).toBeGreaterThan(timeOf({ perMs: FINE }, last + n));
    expect(statements).toBeLessThan(60);
  });

  test("a batch between two mutations of one isolate: the next document does not take a place that the import took", () => {
    const s = open();
    s.begin();
    s.run("many", { n: 1 });
    s.put(Array.from({ length: 40 }, (_, i) => doc(NOW + 0.001 + i * STEP)));
    const ids = s.run("many", { n: 5 });
    expect(new Set(ids.map((id: string) => s.ask("get", { id })._creationTime)).size).toBe(5);
    expect(s.sql("SELECT count(*) AS n FROM notes")).toEqual([{ n: 46 }]);
  });
});

describe("deploys and the upgrade", () => {
  const T = 1_700_000_000_000;

  test("a field that changes its type between `begin` and the first batch: the table is made again, for imported documents still", () => {
    for (const compactFormat of [undefined, 3] as const) {
      const s = open();
      s.begin();
      const next = defineSchema({ tables: { notes: defineTable({ s: v.string(), n: v.string() }).index("by_s", ["s"]), other: defineTable({ n: v.number() }) } });
      const t = open(s.driver, next, compactFormat ? { compactFormat } : {});
      expect(t.storage()).toMatchObject({ perMs: FINE, legacy: true, v4: true });
      const d = doc(T, { n: "text" });
      t.put([d, { ...d, _id: cid(), _creationTime: T + 1 }]);
      expect(t.ask("get", { id: d._id })).toEqual(d);
      // An index that a deploy adds to it.
      const more = open(s.driver, defineSchema({ tables: { notes: defineTable({ s: v.string(), n: v.string() }).index("by_s", ["s"]).index("by_n", ["n"]), other: defineTable({ n: v.number() }) } }), compactFormat ? { compactFormat } : {});
      more.fill();
      expect([more.storage().v4, more.ask("all", { t: "notes" }).length]).toEqual([true, 2]);
    }
  });

  test("`.shard()` that comes later: the upgrade takes the key out, in the same unit", () => {
    const org = defineShard({ key: v.string() });
    const make = (own: boolean) => defineSchema({ shards: { org }, tables: { notes: (own ? defineTable({ s: v.string(), n: v.number() }).shard("org", "s") : defineTable({ s: v.string(), n: v.number() })).index("by_s", ["s", "n"]), other: defineTable({ n: v.number() }) } as any });
    const o = { shardName: () => "org:a" };
    const s = open(undefined, make(false), o);
    s.begin();
    const docs = Array.from({ length: 30 }, (_, i) => doc(T + (i >> 1), { n: i }));
    s.put(docs);
    const t = open(s.driver, make(true), o);
    const before = [t.ask("all", { t: "notes" }), t.ask("byS", { s: "a" }), hashOf(t.engine)];
    expect(t.engine.upgrade.queue()).toMatchObject([{ table: "notes", state: "ready", format: 4 }]);
    while (!t.engine.upgrade.step({ limit: 7 }).done);
    expect(t.storage()).toMatchObject({ perMs: FINE, own: { field: "s" }, alt: true });
    expect([t.ask("all", { t: "notes" }), t.ask("byS", { s: "a" }), hashOf(t.engine)]).toEqual(before);
    t.put([doc(T, { n: 99 })]);
    expect(t.ask("byS", { s: "a" })).toHaveLength(31);
  });

  test("a small classic table: planned, upgraded in one step, unpinned, and an import that was under way goes on", () => {
    const driver = createNodeSqliteDriver();
    const docs = sorted(Array.from({ length: 60 }, (_, i) => doc(T + (i >> 2))));
    older(driver, rich(), docs.slice(0, 40));
    const s = open(driver, rich());
    const [plan] = s.engine.upgrade.plan(["notes"]);
    expect(plan).toMatchObject({ table: "notes", format: "classic", state: "ready", rows: 40, writes: 40 * 3 });
    expect(plan!.after!).toBeLessThan(plan!.bytes!);
    s.engine.upgrade.queue();
    expect(s.engine.upgrade.step()).toMatchObject({ table: "notes", switched: true, staged: true });
    s.fill();
    expect([s.engine.upgrade.states(), s.engine.upgrade.plan(["notes"])[0]!.state, [...classicTables(driver)], s.storage().perMs]).toEqual([[], "current", [], FINE]);
    // (No `begin` again: a CLI that goes on from its state file does not know.)
    s.put(docs.slice(30));
    expect([hashOf(s.engine), s.ask("all", { t: "notes" }).map((d: Doc) => d._id)]).toEqual([hashed(docs), docs.map((d) => d._id)]);
    s.engine.importer.finish();
    s.fill();
    expect(s.ask("total", { s: "a" })).toMatchObject({ count: 60 });
  });

  test("a classic table that cannot be one is said to stay", () => {
    const driver = createNodeSqliteDriver();
    const was = older(driver, plain(), [doc(5)]);
    was.sql("UPDATE notes SET _creationTime = ?", 2 ** 42);
    const s = open(driver);
    s.engine.upgrade.queue();
    s.engine.upgrade.step();
    expect(s.engine.upgrade.plan(["notes"])).toMatchObject([{ state: "failed", note: expect.stringMatching(/after 2039/) }]);
    expect(s.ask("all", { t: "notes" })).toHaveLength(1);
  });

  test("the step that leaves an index to fill says so at once, in the same object: nothing reads it half full", () => {
    const driver = createNodeSqliteDriver();
    older(driver, rich(), [doc(T), doc(T), doc(T + 5)]);
    const s = open(driver, rich());
    s.engine.upgrade.queue();
    expect(s.engine.upgrade.step()).toMatchObject({ switched: true, staged: true, moved: true });
    expect(() => s.ask("total", { s: "a" })).toThrow(/still|being|ready/i);
    s.fill();
    expect(s.ask("total", { s: "a" })).toMatchObject({ count: 3 });
  });

  test("the step says when documents have another time now, and only then", () => {
    for (const [docs, moved] of [[[doc(T), doc(T + 1)], undefined], [[doc(T), doc(T)], true]] as const) {
      const driver = createNodeSqliteDriver();
      older(driver, plain(), docs as unknown as Row[]);
      const s = open(driver);
      s.engine.upgrade.queue();
      expect(s.engine.upgrade.step().moved).toBe(moved);
    }
  });
});

describe("documents that moved, and are gone", () => {
  test("`finish` counts the ones that are there, and a new document with the id of one is hashed at its own time", () => {
    const s = open();
    s.begin();
    const ids = Array.from({ length: 3 }, () => makeIdMicros("notes", NOW * 1000 + 5, rnd));
    const docs = [doc(T0), doc(T0), doc(T0), ...ids.map((_id) => doc(T0 + 3, { _id }))];
    s.put(docs);
    expect(hashOf(s.engine)).toEqual(hashed(docs));
    const count = () => (s.engine.importer.finish() as Row).moved;
    const all = s.moved().size;
    expect(all).toBeGreaterThanOrEqual(4);
    s.put([]);
    const [gone] = [...s.moved().keys()].filter((id) => ids.includes(id));
    s.run("remove", { id: gone });
    s.run("insert", { t: "notes", doc: { s: "a", n: 7 }, id: gone });
    const left = [...docs.filter((d) => d._id !== gone), s.ask("get", { id: gone! })];
    expect(hashOf(s.engine)).toEqual(hashed(left));
    s.put([doc(T0 + 50)]);
    expect([count(), s.moved().has(gone!)]).toEqual([all - 1, false]);
  });

  test("`finish` looks at every table with such documents, not only at the one that this import wrote to", () => {
    const s = open();
    s.begin(["notes", "other"]);
    const docs = [doc(T0), doc(T0), doc(T0)];
    s.put(docs);
    const other = () => s.put([{ _id: cid(2), _creationTime: T0, n: 1 }], "other");
    other();
    expect((s.engine.importer.finish() as Row).moved).toBe(2);
    s.run("remove", { id: [...s.moved().keys()][0] });
    other();
    expect([(s.engine.importer.finish() as Row).moved, s.sql("SELECT tbl FROM _import_moved ORDER BY tbl")]).toEqual([2, [{ tbl: "notes" }, { tbl: "other" }]]);
    // A table that the schema has no more is not looked at.
    const less = open(s.driver, defineSchema({ tables: { other: defineTable({ n: v.number() }) } }));
    less.engine.importer.begin({ tables: ["other"] });
    less.put([{ _id: cid(2), _creationTime: T0, n: 1 }], "other");
    expect((less.engine.importer.finish() as Row).moved).toBe(2);
  });

  test("nor those of a table that a deploy made anew in classic storage", () => {
    const s = open();
    s.begin();
    const docs = [doc(T0), doc(T0), doc(T0)];
    s.put(docs);
    for (const d of docs) s.run("remove", { id: d._id });
    expect(s.moved().size).toBe(2);
    const next = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { notes: defineTable({ s: v.string(), n: v.string() }).index("by_s", ["s"]).replicated(), other: defineTable({ n: v.number() }) } });
    const t = open(s.driver, next, { shardName: () => "global:main" });
    t.begin();
    expect(t.storage()).toMatchObject({ compact: false, legacy: false });
    t.put([doc(T0, { n: "x" })]);
    expect([(t.engine.importer.finish() as Row).moved, t.moved().size]).toEqual([undefined, 0]);
  });

  test("a table that goes back to classic storage keeps the times that its documents came with, and a delta counts them", () => {
    const org = { shardName: () => "global:main" };
    const make = (replicated: boolean) => defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { notes: replicated ? notes().replicated() : notes(), other: defineTable({ n: v.number() }) } });
    const s = open(undefined, make(false), org);
    s.begin();
    const docs = Array.from({ length: 5 }, () => doc(T0));
    s.put(docs);
    const t = open(s.driver, make(true), org);
    expect([hashOf(t.engine), t.moved().size]).toEqual([hashed(docs), 4]);
    t.begin();
    expect([t.storage().compact, hashOf(t.engine)]).toEqual([false, hashed(docs)]);
    const more = doc(T0 + 9);
    t.put([more]);
    expect([(t.engine.importer.finish() as Row).moved, hashOf(t.engine)]).toEqual([4, hashed([...docs, more])]);
    // One that the app deletes there is not counted, nor one that comes again: it is at its time now.
    const [gone, again] = [...t.moved().keys()];
    t.run("remove", { id: gone });
    t.put([docs.find((d) => d._id === again)!]);
    expect([(t.engine.importer.finish() as Row).moved, hashOf(t.engine)]).toEqual([2, hashed([...docs.filter((d) => d._id !== gone), more])]);
    // And back: those that move again have the time of the first.
    const back = open(s.driver, make(false), org);
    expect(back.begin().converted).toEqual(["notes"]);
    expect([back.storage().perMs, hashOf(back.engine)]).toEqual([FINE, hashed([...docs.filter((d) => d._id !== gone), more])]);
  });

  test("one whose new place is by chance that of its own id", () => {
    const s = open();
    s.begin();
    // Four before it, and the fifth step of 1/4096 ms has the time of the µs after T0.
    const _id = makeIdMicros("notes", T0 * 1000 + 1, rnd);
    const place = rowidOfId({ perMs: FINE }, _id)! - rowidOf({ perMs: FINE }, T0);
    const docs = Array.from({ length: place }, () => doc(T0));
    s.put(docs);
    s.put([doc(T0, { _id })]);
    expect(s.sql("SELECT _legacy AS x FROM notes WHERE _id = ?", _id)).toEqual([{ x: null }]);
    expect([hashOf(s.engine), (s.engine.importer.finish() as Row).moved]).toEqual([hashed([...docs, doc(T0, { _id })]), place]);
    // Sent again it stays where it is, and is remembered still.
    const stored = () => [s.sql("SELECT _rowid, _id FROM notes ORDER BY _rowid"), s.sql("SELECT * FROM _import_moved ORDER BY at")];
    const before = stored();
    s.put([doc(T0, { _id })]);
    expect([stored(), (s.engine.importer.finish() as Row).moved]).toEqual([before, place]);
  });

  test("random imports, writes and deploys to and from classic storage: `verify` and the count are always those of the documents as they came", () => {
    const org = { shardName: () => "global:main" };
    const make = (replicated: boolean) => defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { notes: replicated ? notes().replicated() : notes(), other: defineTable({ n: v.number() }) } });
    let [classic, fine, counted] = [0, 0, 0];
    for (let walk = 0; walk < 60; walk++) {
      const r = seededRandom(9000 + walk);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
      const driver = createNodeSqliteDriver();
      let replicated = false;
      let s = open(driver, make(replicated), org);
      s.begin();
      const came = new Map<string, Row>();
      const gone: string[] = [];
      const id = () => (r() < 0.4 ? makeIdMicros("notes", T0 * 1000 + Math.floor(r() * 4), r) : makeConvexId(1, r));
      for (let k = 0; k < 40; k++) {
        const x = r();
        if (x < 0.5) {
          const docs = Array.from({ length: 1 + Math.floor(r() * 6) }, () => doc(T0 + Math.floor(r() * 3) * STEP, { _id: came.size && r() < 0.3 ? pick([...came.keys()]) : gone.length && r() < 0.2 ? pick(gone) : id(), n: k }));
          s.put(docs);
          for (const d of docs) came.set(d._id, d);
        } else if (x < 0.65 && came.size) {
          const one = pick([...came.keys()]);
          if (r() < 0.5) s.run("remove", { id: one });
          else s.engine.importer.delete("notes", [one]);
          came.delete(one);
          gone.push(one);
        } else if (x < 0.75) {
          // One that the app writes under the id of a document that it deleted.
          const at = NOW * 1000 + Math.floor(r() * 1000);
          const mine = makeIdMicros("notes", at, r);
          s.put([doc(T0, { _id: mine })]);
          s.run("remove", { id: mine });
          s.run("insert", { t: "notes", doc: { s: "a", n: 1 }, id: mine });
          came.set(mine, s.ask("get", { id: mine }));
        } else if (x < 0.9) {
          if (r() < 0.5) replicated = !replicated;
          s = open(driver, make(replicated), org);
          s.begin();
          s.fill();
          if (s.storage().compact) fine++;
          else classic++;
        } else {
          // (Only an import that wrote something counts.)
          const last = doc(T0 + k);
          s.put([last]);
          came.set(last._id, last);
          const stored = s.ask("all", { t: "notes" }) as Row[];
          const moved = stored.filter((d) => d._creationTime !== came.get(d._id)!._creationTime).length;
          expect((s.engine.importer.finish() as Row).moved ?? 0).toBe(moved);
          expect(s.moved().size).toBe(moved);
          if (moved) counted++;
          s.fill();
        }
        expect([walk, k, ...hashOf(s.engine)]).toEqual([walk, k, ...hashed([...came.values()])]);
      }
    }
    expect(Math.min(classic, fine, counted)).toBeGreaterThan(50);
  });
});
