// `rebuildDerived` and `recountFiles` (src/rebuild.ts, docs/design/partial-writes.md §5, #493): what an operator accepts
// after a transaction was saved halfway. Every kind of migration is stopped at every one of its writes, keeping the writes
// before it, as a kill by the memory limit does. Rebuilt and migrated again, the database must be the one the migration
// would have left had it finished: the same objects, documents, index answers and file counts. Also when the deploy was
// rolled back in between, and when the migration that repairs is itself stopped at any of its writes and accepted. The
// same sweep over a real shard: packages/runtime/test/accept-sweep.ts.
import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { FileStore } from "../src/files.ts";
import { forgetReplicas, readReplicaStatus, replicaApplyFunction, withReplicas, type ReplicaTableSpec } from "../src/replica.ts";
import { rebuildDerived } from "../src/rebuild.ts";
import { markerOfSql } from "../src/storage.ts";
import { docKey } from "../src/ddl.ts";
import { fieldOf } from "../src/layout.ts";
import { compareBytes } from "@freecorps/ember-values";
import { createEngine, defineSchema, defineShard, defineTable, makeConvexId, mutationGeneric, queryGeneric, seededRandom, v, type CreateEngineOptions, type Doc, type SqlDriver } from "../src/index.ts";

type Driver = ReturnType<typeof createNodeSqliteDriver>;
type Engine = ReturnType<typeof createEngine>;
const M = (h: (ctx: any) => unknown) => mutationGeneric({ handler: h as never }) as any;
const Q = (h: (ctx: any) => unknown) => queryGeneric({ handler: h as never }) as any;
const write = (e: Engine, h: (ctx: any) => unknown): any => e.runMutation(M(h), {}).value;
const read = (e: Engine, h: (ctx: any) => unknown): any => e.runQuery(Q(h), {}).value;

class Cut extends Error {}
const isWrite = (sql: string) => !/^\s*(?:SELECT|PRAGMA)/i.test(sql);

/** `fn` with the first `at` writes of `d`, and then nothing: no transaction is rolled back. Whether it was cut. */
function cutAt(d: Driver, at: number, fn: (driver: SqlDriver) => void): boolean {
  let writes = 0;
  let cut = false;
  const driver: SqlDriver = {
    ...(d.truncatesTextAtNul !== undefined ? { truncatesTextAtNul: d.truncatesTextAtNul } : {}),
    exec: (sql, ...p) => {
      if (cut) throw new Cut();
      if (isWrite(sql) && writes++ >= at) {
        cut = true;
        throw new Cut();
      }
      return d.exec(sql, ...p);
    },
    // Statements that a rollback would undo stay, so a transaction that only throws is not one of these scenarios.
    transaction: (f) => f(),
  };
  try {
    fn(driver);
  } catch (e) {
    if (!cut) throw e;
  }
  return cut;
}

const SHARD = "org:acme";
const file = (n: number) => `_storage_01J00000000000000000000F${String(n).padStart(2, "0")}`;
const addFiles = (d: Driver, n: number) => {
  for (let i = 0; i < n; i++) d.exec(`INSERT INTO "_files" ("id", "refcount", "state", "key", "token", "created_at", "updated_at") VALUES (?, 0, 'ready', ?, 't', 0, 0)`, file(i), `f/${i}`);
};
const refcounts = (d: Driver) => Object.fromEntries(d.exec(`SELECT "id", "refcount" AS n FROM "_files"`).rows.map((r) => [r.id, Number(r.n)]));

/** A table's columns in no order (one added again comes last), and the compact formats alike: what is left of a new shard's first migration is not empty, so the rest is made in format 2. */
const table = (sql: string): string => {
  const [head, cols] = [sql.slice(0, sql.indexOf("(") + 1), sql.slice(sql.indexOf("(") + 1, sql.lastIndexOf(")")).split(", ")];
  return /"_id" TEXT NOT NULL UNIQUE/.test(sql) ? sql : head + cols.filter((c) => c !== `"_k_by_creation_time" BLOB`).sort().join(", ");
};
/** Everything a later statement finds: the objects of the app's tables, and what the planner keeps about them. */
const objects = (d: Driver, schema: { manifest: { tables: object } }) => ({
  objects: d
    .exec(`SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '\\_ember%' ESCAPE '\\' ORDER BY name`)
    // A table the schema no longer has keeps its rows; its indexes are made again when it comes back.
    .rows.filter((r) => /^_/.test(String(r.name)) || Object.hasOwn(schema.manifest.tables, String(r.name).split("__")[0]!))
    .map((r) => [String(r.name), String(r.sql).replaceAll('"_t_', '"_k_')] as const)
    .map(([name, sql]) => `${name}: ${/^CREATE TABLE/.test(sql) ? table(sql) : sql}`),
  meta: d.exec(`SELECT key, value FROM _ember_meta WHERE key IN ('version', 'manifest', 'storage', 'classic_tables') ORDER BY key`).rows,
  staged: d.exec(`SELECT * FROM _ember_indexes`).rows,
});

const doc = { title: v.string(), n: v.number(), file: v.optional(v.file()), more: v.optional(v.object({ files: v.array(v.file()), name: v.string() })) };
const docs = () => defineTable(doc).index("by_n", ["n"]).searchIndex("search", { searchField: "title" }).aggregate("per_n", { by: ["n"], sum: ["n"] });
const base = defineSchema({ tables: { docs: docs(), other: defineTable({ at: v.number(), gone: v.optional(v.string()) }) } });
const next = defineSchema({
  tables: {
    docs: defineTable({ ...doc, extra: v.optional(v.string()) }).index("by_n", ["n"]).index("by_title", ["title"]).searchIndex("search", { searchField: "title", filterFields: ["n"] }).aggregate("per_n", { by: ["n"], max: ["n"] }),
    other: defineTable({ at: v.number() }).index("by_at", ["at"]),
    added: defineTable({ a: v.string() }).index("by_a", ["a"]),
  },
});
/** Indexes that keep their name and get other fields, with and without gaps (`sparse`). */
const keyed = (n: ["n"] | ["title", "n"], file: ["file"] | ["file", "n"]) => defineSchema({ tables: { docs: defineTable(doc).index("by_n", n as ["n"]).index("by_file", file as ["file"], { sparse: true }), other: defineTable({ at: v.number() }) } });
const BUILT = { indexBuildBudget: { rows: 10_000, bytes: 10_000_000 } };
/** A sparse index that loses a field gets documents that it had not. */
const gaps = (by: ["n"] | ["n", "title"], file: ["file"] | ["file", "more.name"]) => defineSchema({ tables: { docs: defineTable(doc).index("by_n", by as ["n"]).index("by_file", file as ["file"], { sparse: true }), other: defineTable({ at: v.number() }) } });
const keyed1 = keyed(["n"], ["file"]);
const keyed2 = keyed(["title", "n"], ["file", "n"]);
/** Fields no document has, with every use a field can have, and then without them. */
const unused = defineSchema({
  tables: {
    docs: defineTable({ ...doc, tag: v.optional(v.string()), score: v.optional(v.number()), photo: v.optional(v.file()) }).index("by_n", ["n"]).index("by_tag", ["tag"]).index("by_score", ["score"], { sparse: true }).searchIndex("tags", { searchField: "tag", filterFields: ["score"] }).aggregate("per_tag", { by: ["tag"], sum: ["score"] }),
    other: defineTable({ at: v.number() }),
  },
});
const used = defineSchema({ tables: { docs: defineTable(doc).index("by_n", ["n"]), other: defineTable({ at: v.number() }) } });
/** A table whose index keys leave out the key of its shard, `SHARD`'s, and without `.shard()` one whose keys have it. */
const placed = (sharded: boolean, by: ["org"] | ["org", "s"] | ["org", "n"], more = false) => {
  const t = defineTable({ org: v.string(), s: v.string(), n: v.number() });
  const u = (sharded ? t.shard("org", "org") : t).index("by_org_x", by as ["org", "s"]).index("by_s", ["s"]);
  return defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { docs: defineTable(doc), other: defineTable({ at: v.number() }), mine: more ? u.index("by_n", ["org", "n"]) : u.index("by_org", ["org"]) } });
};
const fillPlaced = (e: Engine, d: Driver) => {
  fill(e, d);
  write(e, (ctx) => ["y", "x", "z"].forEach((s, n) => ctx.db.insert("mine", { org: "acme", s, n })));
};
const typed = (at: any) => defineSchema({ tables: { docs: docs(), other: defineTable({ at }).index("by_at", ["at"]) } });
const without = defineSchema({ tables: { other: defineTable({ at: v.number(), gone: v.optional(v.string()), f: v.optional(v.file()) }) } });

const COPIED: ReplicaTableSpec = { name: "auth:member", source: "auth", idType: "string", fields: [{ name: "role", type: "string", optional: false }] };
const copies = (specs: ReplicaTableSpec, v2 = false) =>
  withReplicas(defineSchema({ tables: { other: defineTable({ at: v.number() }), rates: v2 ? defineTable({ base: v.string(), rate: v.string() }).replicated() : defineTable({ base: v.string(), rate: v.number() }).replicated() } }), [specs]);

interface Scenario {
  from: any;
  to: any;
  start?: Partial<CreateEngineOptions>;
  end?: Partial<CreateEngineOptions>;
  /** Rows and files before the migration (default: `fill`). */
  fill?: (e: Engine, d: Driver) => void;
  /** What is stopped (default: the migration). */
  run?: (e: Engine) => void;
  /** It moves documents of one time, and a rollback does not move them back. */
  moves?: true;
  /** Cut points at which a table is gone: refused, though it was empty. */
  refused?: number;
}
const N = 6;
const fill = (e: Engine, d: Driver, name = "a name") => {
  addFiles(d, 4);
  write(e, (ctx) => {
    for (let i = 0; i < N; i++) ctx.db.insert("docs", { title: `text ${i}`, n: i % 3, ...(i % 2 ? { file: file(0) } : {}), ...(i === 4 ? { more: { files: [file(1), file(1), file(2)], name } } : {}) });
    ctx.db.insert("other", { at: 1 });
  });
};
const fillCopies = (e: Engine, _d?: Driver, role: unknown = "owner", rate: unknown = 1) => {
  const apply = replicaApplyFunction(() => e.manifest) as never;
  e.runMutation(apply, { source: "auth", snapshot: { id: "s", first: true, rows: [{ table: "auth:member", id: "m1", doc: { role } }], end: { cut: 5 } } } as never);
  e.runMutation(apply, { source: "global:main", snapshot: { id: "s", first: true, rows: [{ table: "rates", id: "rates_01J00000000000000000000000", doc: { _creationTime: 1, base: "EUR", rate } }], end: { cut: 5 } } } as never);
};
/** Convex's ids, three of them at one time, in a table that an older import left in classic storage. */
const fillTied = (e: Engine, d: Driver) => {
  fill(e, d);
  e.importer.begin({ tables: ["docs"], foreignIds: { convex: { 1: "docs" } } });
  e.importer.documents("docs", [5, 7, 7, 7, 7 + 1 / 4096].map((_creationTime, i) => ({ _id: makeConvexId(1, seededRandom(i + 1)), _creationTime, title: `text ${i}`, n: i % 3 })));
  while (!e.backfillStep(100).done);
  e.importer.finish();
  while (!e.backfillStep(100).done);
};
const scenarios: Record<string, Scenario> = {
  "indexes, a column and a table added, a field removed, a search index and an aggregate changed": { from: base, to: next },
  "indexes that keep their name and get other fields": { from: keyed1, to: keyed2 },
  "the same, and the migration fills them itself": { from: keyed1, to: keyed2, end: BUILT },
  "indexes that lose a field, which the migration fills itself": { from: gaps(["n", "title"], ["file", "more.name"]), to: gaps(["n"], ["file"]), end: BUILT },
  "everything at once, and the migration fills the indexes itself": { from: base, to: next, end: BUILT },
  "fields that no document has are removed, with their indexes and a file": { from: unused, to: used },
  "an empty table's field gets another type, and the table is made again": { from: typed(v.number()), to: typed(v.string()), fill: (e) => void write(e, (ctx) => ctx.db.insert("docs", { title: "text", n: 1 })), refused: 1 },
  "the first migration of a new shard": { from: null, to: base, fill: () => undefined },
  "classic storage to compact": { from: base, to: base, start: { tableStorage: "classic" } },
  "classic storage to compact, with a new schema": { from: base, to: next, start: { tableStorage: "classic" } },
  "the first format 4 table of a format 2 shard": { from: base, to: next, start: { compactFormat: 2 } },
  "a table leaves the schema and its data stays": { from: base, to: without },
  "the tables that copy other shards' rows are rebuilt": { from: copies(COPIED), to: copies({ ...COPIED, fields: [{ name: "role", type: "number", optional: false }] }, true), fill: fillCopies },
  "an import takes a table back to classic storage": { from: base, to: base, start: { compactFormat: 3 }, end: { compactFormat: 3 }, run: (e) => void e.importer.begin({ tables: ["docs"], foreignIds: { convex: { 1: "docs" } } }) },
  "index keys that left the shard key out have it again": { from: placed(true, ["org", "s"]), to: placed(false, ["org", "s"]), fill: fillPlaced },
  "indexes of a table that leaves the shard key out": { from: placed(true, ["org", "s"]), to: placed(true, ["org", "n"], true), fill: fillPlaced },
  "an index on nothing but the shard key that is left out gets another field": { from: placed(true, ["org"]), to: placed(true, ["org", "n"]), fill: fillPlaced },
  "an import takes a table that leaves the shard key out back to classic storage": { from: placed(true, ["org", "s"]), to: placed(true, ["org", "s"]), end: { compactFormat: 3 }, fill: fillPlaced, run: (e) => void e.importer.begin({ tables: ["mine"] }) },
  "an import makes a table one for its documents": { from: base, to: base, run: (e) => void e.importer.begin({ tables: ["docs"], foreignIds: { convex: { 1: "docs" } } }) },
  "an import makes a format 2 table one for its documents": { from: base, to: base, start: { compactFormat: 2 }, run: (e) => void e.importer.begin({ tables: ["docs"] }) },
  "an import makes a classic table, with documents of one time, one for its documents": { from: base, to: base, start: { compactFormat: 3 }, fill: fillTied, moves: true, run: (e) => void e.importer.begin({ tables: ["docs"] }) },
  "an import makes a table that leaves the shard key out one for its documents": {
    from: placed(true, ["org", "s"]),
    to: placed(true, ["org", "s"]),
    fill: fillPlaced,
    // (With an index still to fill nobody can say that each row holds the shard's key: then the new table keeps it.)
    run: (e) => {
      while (!e.backfillStep(100).done);
      e.importer.begin({ tables: ["mine"] });
    },
  },
  "an import takes a format 2 table back to classic storage": { from: base, to: base, start: { compactFormat: 2 }, end: { compactFormat: 2 }, run: (e) => void e.importer.begin({ tables: ["docs"] }) },
};

/** What the documents say, asked in every way the engine has. */
function answers(e: Engine, d: Driver): unknown {
  for (let i = 0; i < 100 && !e.backfillStep(100).done; i++);
  const out: Record<string, unknown> = { files: refcounts(d) };
  for (const [table, t] of Object.entries(e.manifest.tables)) {
    const all = read(e, (ctx) => ctx.db.query(table).collect()) as Array<Record<string, unknown>>;
    out[table] = all;
    const sorted = (xs: Array<Record<string, unknown>>) => xs.map((x) => x._id as string).sort();
    for (const x of all) expect(read(e, (ctx) => ctx.db.get(x._id)), `${table} by id`).toEqual(x);
    for (const i of t.indexes) {
      if (i.kind !== "db") continue;
      const has = i.sparse ? all.filter((x) => i.fields.every((f) => fieldOf(x, f) !== undefined)) : all;
      // In the order of their keys, too: an index filled for other fields has every document.
      const inOrder = has.map((x) => [docKey(x as Doc, [...i.fields, "_creationTime", "_id"]), x._id] as const).sort((a, b) => compareBytes(a[0], b[0])).map(([, id]) => id);
      expect((read(e, (ctx) => ctx.db.query(table).withIndex(i.name).collect()) as typeof all).map((x) => x._id), `${table}.${i.name}`).toEqual(inOrder);
    }
    if (t.indexes.some((i) => i.name === "search")) expect(sorted(read(e, (ctx) => ctx.db.query(table).withSearchIndex("search", (q: any) => q.search("title", "text")).collect())), "search").toEqual(sorted(all));
    if (t.indexes.some((i) => i.name === "per_n")) for (const n of [0, 1, 2]) expect(read(e, (ctx) => ctx.db.aggregate(table, "per_n").get([n]))?.count ?? 0, "aggregate").toBe(all.filter((x) => x.n === n).length);
  }
  return out;
}

/** The references each document makes, counted by hand. */
const wantFiles = (d: Driver, table = "docs"): Record<string, number> => {
  const out: Record<string, number> = Object.fromEntries(Object.keys(refcounts(d)).map((id) => [id, 0]));
  for (const r of d.exec(`SELECT "file", "_json" FROM "${table}"`).rows) {
    const more = (JSON.parse(String(r._json)) as { more?: { files: string[] } }).more;
    for (const f of [...(r.file === null ? [] : [String(r.file)]), ...(more?.files ?? [])]) out[f] = (out[f] ?? 0) + 1;
  }
  return out;
};

const reopen = (bytes: Uint8Array): Driver => {
  const d = createNodeSqliteDriver();
  d.db.deserialize(bytes);
  return d;
};
/** Everything a statement can find: two files with the same rows and objects are one state. */
const content = (d: Driver): string => {
  const master = d.exec(`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name`).rows;
  const rows = master.filter((r) => r.type === "table" && !/VIRTUAL/.test(String(r.sql))).map((r) => d.exec(`SELECT * FROM "${String(r.name)}"`).rows);
  return JSON.stringify([master, rows], (_k, x: unknown) => (x instanceof Uint8Array ? Buffer.from(x).toString("hex") : x));
};

describe("a migration saved halfway, accepted", () => {
  for (const [name, s] of Object.entries(scenarios)) {
    const copied = s.fill === fillCopies;
    let clock = 0;
    const opts = { storage: { shard: () => SHARD }, now: () => (clock += 7) };
    const before = (): Uint8Array => {
      const d = createNodeSqliteDriver();
      if (s.from) {
        clock = 1_700_000_000_000;
        const e = createEngine({ schema: s.from, driver: d, random: () => 0.5, ...opts, ...s.start });
        e.migrate();
        for (let i = 0; i < 10 && !e.backfillStep(100).done; i++);
        (s.fill ?? fill)(e, d);
      }
      return d.db.serialize();
    };
    /** The two versions a deploy goes between, and what each does to a shard when it starts. */
    const versions = {
      next: { schema: s.to, start: s.end, run: s.run },
      previous: { schema: s.from, start: s.start, run: undefined },
    };
    type Which = keyof typeof versions;
    const engine = (driver: SqlDriver, which: Which) => createEngine({ schema: versions[which].schema, driver, ...opts, ...versions[which].start });
    const turn = (which: Which) => (driver: SqlDriver) => {
      const e = engine(driver, which);
      e.migrate();
      versions[which].run?.(e);
      return e;
    };
    /** Accepted: false when it is refused, which only a table that is gone is a reason for. */
    const accepted = (d: Driver, at: string): boolean => {
      try {
        d.transaction(() => {
          rebuildDerived(d, s.to.indexKinds, { shard: SHARD });
          forgetReplicas(d);
        });
      } catch (e) {
        expect(String(e), at).toMatch(/which is gone\. The table may have been empty/);
        return false;
      }
      if (copied) for (const source of ["auth", "global:main"]) expect(readReplicaStatus((q, ...p) => d.exec(q, ...p).rows, source).state, at).toBe("pending");
      return true;
    };
    const start = before();
    const want = Object.fromEntries(
      (["next", "previous"] as const).flatMap((which) => {
        if (!versions[which].schema) return [];
        const d = reopen(start);
        turn(which)(d);
        return [[which, { answers: answers(engine(d, which), d), objects: objects(d, versions[which].schema) }]];
      }),
    ) as Record<Which, { answers: unknown; objects: ReturnType<typeof objects> }>;
    /** An accepted shard on `which` works with everything it had. */
    const works = (d: Driver, which: Which, at: string) => {
      // What was stopped runs again, as it would on the live shard (an import begun is begun again).
      const e = turn(which)(d);
      const got = answers(e, d) as Record<string, unknown>;
      if (copied) {
        // Rebuilt or not, a copy only has to be there: its source fills it again.
        fillCopies(e, d, ...(which === "next" ? ([2, "1"] as const) : []));
        expect(read(e, (ctx) => ctx.db.query("rates").collect()), at).toHaveLength(1);
        expect(d.exec(`SELECT 1 FROM "auth:member"`).rows, at).toHaveLength(1);
      } else {
        const times = (x: unknown) => (s.moves && which === "previous" ? JSON.parse(JSON.stringify(x, (k, y: unknown) => (k === "_creationTime" ? Math.round(y as number) : y))) : x);
        expect(times(got), at).toEqual(times(want[which].answers));
      }
      // A storage conversion is not taken back by a rollback, and may be what the cut left whole.
      // (A new shard has the format that its tables were made in, an older one if the cut left something: below, its marker is that of its tables.)
      const alike = (o: ReturnType<typeof objects>) => (s.from ? o : { ...o, meta: o.meta.filter((r) => r.key !== "storage") });
      if (which === "next") expect(alike(objects(d, s.to)), at).toEqual(alike(want.next.objects));
      else expect(objects(d, s.from).staged, at).toEqual([]);
      const tables = versions[which].schema.manifest.tables;
      // An older runtime must refuse a shard with a table of a format that it does not know.
      const needs = d.exec("SELECT name, sql FROM sqlite_master WHERE type = 'table'").rows.filter((r) => Object.hasOwn(tables, String(r.name))).map((r) => Number(markerOfSql(String(r.sql)) ?? 0));
      expect(Number(d.exec("SELECT value FROM _ember_meta WHERE key = 'storage'").rows[0]?.value ?? 0), at).toBeGreaterThanOrEqual(Math.max(...needs));
      if (d.exec("SELECT 1 AS x FROM sqlite_master WHERE name = 'docs'").rows.length) {
        if (s.from && !copied) expect(got.files, at).toEqual(wantFiles(d));
        const id = write(e, (ctx) => ctx.db.insert(Object.hasOwn(tables, "docs") ? "docs" : "other", Object.hasOwn(tables, "docs") ? { title: "text new", n: 1 } : { at: 9 }));
        expect(read(e, (ctx) => ctx.db.get(id)), at).toMatchObject({ _id: id });
      }
    };
    const both: Which[] = s.from ? ["next", "previous"] : ["next"];

    test(name, () => {
      let cuts = 0;
      let refused = 0;
      /** Accepted states already looked at: two cuts often leave the same file. One that a second cut left still has to be cut again when a first cut leaves it. */
      const seen = new Set<string>();
      const begun = new Set<string>();
      for (let k = 0; ; k++) {
        const d = reopen(start);
        if (!cutAt(d, k, turn("next"))) break;
        cuts++;
        const at = `stopped at write ${k}`;
        if (!accepted(d, at)) {
          refused++;
          continue;
        }
        const bytes = d.db.serialize();
        const state = content(d);
        if (begun.has(state)) continue;
        begun.add(state);
        if (!seen.has(state)) for (const which of both) works(reopen(bytes), which, `${at}, then the ${which} version`);
        seen.add(state);
        // The migration that repairs, on either version, is stopped too.
        for (const second of both) {
          for (let k2 = 0; ; k2++) {
            const d2 = reopen(bytes);
            if (!cutAt(d2, k2, turn(second))) break;
            const at2 = `${at}, then the ${second} version at write ${k2}`;
            if (!accepted(d2, at2)) {
              expect(s.refused, at2).toBeGreaterThan(0);
              continue;
            }
            const state2 = content(d2);
            if (seen.has(state2)) continue;
            seen.add(state2);
            const bytes2 = d2.db.serialize();
            for (const which of both) works(reopen(bytes2), which, `${at2}, then the ${which} version`);
          }
        }
      }
      if (process.env.SWEEP_STATS) console.log(name, { cuts, refused, states: seen.size });
      expect(cuts).toBeGreaterThan(5);
      expect(refused).toBe(s.refused ?? 0);
    }, 240_000);
  }
});

describe("what an acceptance refuses", () => {
  test("a table of the shard's own that is gone, with nothing that has its rows", () => {
    const d = createNodeSqliteDriver();
    const e = createEngine({ schema: base, driver: d });
    e.migrate();
    fill(e, d);
    d.exec(`DROP TABLE "docs"`);
    expect(() => rebuildDerived(d, base.indexKinds, { shard: SHARD })).toThrow(/replacing "docs", which is gone\. The table may have been empty/);
  });

  test("more rows to count than one transaction can take, before anything is written", () => {
    const d = createNodeSqliteDriver();
    const e = createEngine({ schema: base, driver: d });
    e.migrate();
    fill(e, d);
    const before = objects(d, base);
    // 6 documents and 4 files.
    expect(() => rebuildDerived(d, base.indexKinds, { shard: SHARD, maxRows: 9 })).toThrow(/more than 9 documents and files[^]*Nothing was changed/);
    expect(objects(d, base)).toEqual(before);
    expect(rebuildDerived(d, base.indexKinds, { shard: SHARD, maxRows: 10 }).refcounts).toBe(3);
  });
});

describe("an index that a migration made again and never filled", () => {
  const emptied = (index: string, schema: CreateEngineOptions["schema"] = keyed2, table = "docs", tableStorage: "classic" | "compact" = "compact") => {
    const d = createNodeSqliteDriver();
    const e = createEngine({ schema, driver: d, tableStorage });
    e.migrate();
    fill(e, d);
    d.exec(`UPDATE "${table}" SET "${index === "by_creation_time" ? "_k_" : "_t_"}${index}" = NULL`);
    return { d, e };
  };
  const found = (e: ReturnType<typeof createEngine>, index: string) => (read(e, (ctx) => ctx.db.query("docs").withIndex(index).collect()) as unknown[]).length;

  test("is staged by the acceptance itself; one that is full is not, and a sparse one always is", () => {
    const { d, e } = emptied("by_n");
    expect(found(e, "by_n")).toBe(0);
    expect(rebuildDerived(d, keyed2.indexKinds, { shard: SHARD }).staged).toEqual([{ table: "docs", index: "by_n", kind: "db" }, { table: "docs", index: "by_file", kind: "db" }]);
    // The object starts again.
    const after = createEngine({ schema: keyed2, driver: d });
    expect(() => found(after, "by_n")).toThrow(/by_n/);
    while (!after.backfillStep(2).done);
    expect([found(after, "by_n"), found(after, "by_file")]).toEqual([6, 3]);
    // Also when no document is outside it: nothing but a scan of the table would tell.
    d.exec(`DELETE FROM "docs" WHERE "_t_by_file" IS NULL`);
    expect(rebuildDerived(d, keyed2.indexKinds, { shard: SHARD }).staged).toEqual([{ table: "docs", index: "by_file", kind: "db" }]);
  });

  test("one document without its key is enough, and is looked for in the index, not in the documents", () => {
    const { d, e } = emptied("by_n");
    d.exec(`UPDATE "docs" SET "_t_by_n" = x'01' WHERE "_rowid" != (SELECT max("_rowid") FROM "docs")`);
    expect(rebuildDerived(d, keyed2.indexKinds, { shard: SHARD }).staged.map((s) => s.index)).toContain("by_n");
    expect(d.exec(`EXPLAIN QUERY PLAN SELECT 1 AS x FROM "docs" WHERE "_t_by_n" IS NULL LIMIT 1`).rows[0]!.detail).toMatch(/^SEARCH docs USING COVERING INDEX docs__by_n/);
    while (!e.backfillStep(100).done);
    expect(found(e, "by_n")).toBe(6);
  });

  test("the creation order of a classic table that is out of the schema is filled when a deploy brings the table back", () => {
    const { d } = emptied("by_creation_time", base, "docs", "classic");
    const run = (schema: typeof base) => {
      const e = createEngine({ schema, driver: d, tableStorage: "classic" });
      e.migrate();
      while (!e.backfillStep(100).done);
      return e;
    };
    run(without as never);
    rebuildDerived(d, without.indexKinds, { shard: SHARD });
    run(without as never);
    expect(read(run(base), (ctx) => ctx.db.query("docs").collect())).toHaveLength(6);
  });

  for (const [name, start, run] of [
    ["classic storage to compact", "classic", undefined],
    ["an import takes a table back to classic storage", "compact", (e: Engine) => ((e as any).compactFormat = 3, scenarios["an import takes a table back to classic storage"]!.run!(e))],
  ] as const) {
    test(`the creation order still being filled when a deploy takes the table away is made again when it comes back: ${name}`, () => {
      let interrupted = 0;
      for (let k = 0; ; k++) {
        const d = createNodeSqliteDriver();
        const before = createEngine({ schema: base, driver: d, tableStorage: start });
        before.migrate();
        fill(before, d);
        const cut = cutAt(d, k, (driver) => {
          const e = createEngine({ schema: base, driver });
          e.migrate();
          run?.(e);
        });
        // The last one is not cut: a shard that never was stages no such thing.
        if (cut) rebuildDerived(d, base.indexKinds, { shard: SHARD });
        const deploy = (schema: typeof base) => {
          const e = createEngine({ schema, driver: d });
          e.migrate();
          return e;
        };
        deploy(base);
        const staged = d.exec(`SELECT 1 FROM "_ember_indexes" WHERE "tbl" = 'docs' AND "name" = 'by_creation_time'`).rows.length;
        if (!cut) expect(staged).toBe(0);
        interrupted += staged;
        const gone = deploy(without as never);
        while (!gone.backfillStep(2).done);
        const back = deploy(base);
        while (!back.backfillStep(2).done);
        expect(read(back, (ctx) => ctx.db.query("docs").collect()), `stopped at write ${k}`).toHaveLength(N);
        if (!cut) break;
      }
      expect(interrupted).toBeGreaterThan(0);
    });
  }

  test("a migration that nothing stopped never fills the creation order, so no table pays for it when it leaves the schema", () => {
    for (const [name, s] of Object.entries(scenarios)) {
      const d = createNodeSqliteDriver();
      const names: unknown[] = [];
      let filled = false;
      for (const [schema, opts, run] of [[s.from, s.start], [s.to, s.end, s.run], [without, s.end], [s.to, s.end]] as Array<[any, any, Scenario["run"]?]>) {
        if (!schema) continue;
        const e = createEngine({ schema, driver: d, storage: { shard: () => SHARD }, ...opts });
        e.migrate();
        run?.(e);
        names.push(...d.exec(`SELECT "name" FROM "_ember_indexes"`).rows.map((r) => r.name));
        while (!e.backfillStep(100).done);
        if (!filled) (s.fill ?? fill)(e, d);
        filled = true;
      }
      expect(names, name).not.toContain("by_creation_time");
    }
  });
});

describe("the file recount", () => {
  const setup = (name?: string) => {
    const d = createNodeSqliteDriver();
    const e = createEngine({ schema: base, driver: d, storage: { shard: () => SHARD } });
    e.migrate();
    fill(e, d, name);
    return d;
  };
  const DAY = 24 * 3_600_000;

  for (const how of ["accepted", "imported"] as const) {
    test(`${how}: a file named only by a table the schema no longer has keeps its count, and its object`, () => {
      const d = setup(file(3));
      const want = refcounts(d);
      expect(want).toEqual(wantFiles(d));
      const e = createEngine({ schema: without, driver: d, storage: { shard: () => SHARD } });
      e.migrate();
      if (how === "accepted") {
        rebuildDerived(d, without.indexKinds, { shard: SHARD });
        e.migrate();
      } else {
        e.importer.begin({ tables: ["other"] });
        const [row] = e.importer.page("other", 0, 10).docs as Array<Record<string, unknown>>;
        e.importer.documents("other", [{ ...row, at: 2 }]);
        expect(e.importer.finish().refcounts).toBe(4);
      }
      // file(3) is only a name in `more.name`: a string equal to a file's id, in a table whose schema is gone, counts.
      expect(refcounts(d)).toEqual({ ...want, [file(3)]: 1 });
      const store = new FileStore((q, ...p) => d.exec(q, ...p).rows, { shard: () => SHARD });
      expect(store.gcBegin(Date.now() + 2 * DAY)).toEqual([]);
      // The table comes back: its documents name files that are there.
      createEngine({ schema: base, driver: d, storage: { shard: () => SHARD } }).migrate();
      expect(refcounts(d)[file(0)]).toBe(3);
    });
  }

  // A table out of the schema has no types to read it by: its files are found in its columns, in either storage.
  const shapes: Record<string, [shape: any, value: unknown]> = {
    "v.file()": [v.file(), file(1)],
    optional: [v.optional(v.file()), file(1)],
    "a file or null": [v.union(v.file(), v.null()), file(1)],
    "a file or a string": [v.union(v.file(), v.string()), file(1)],
    "a file or a number": [v.union(v.file(), v.number()), file(1)],
    "a file or an object, the file": [v.union(v.file(), v.object({ a: v.file() })), file(1)],
    "a file or an object, the object": [v.union(v.file(), v.object({ a: v.file() })), { a: file(1) }],
    array: [v.array(v.file()), [file(1), file(1)]],
    record: [v.record(v.file()), { k: file(1) }],
    "deep, beside text that JSON escapes": [v.object({ a: v.array(v.object({ f: v.optional(v.file()), t: v.string() })) }), { a: [{ t: "" }, { f: file(1), t: 'é"\\\u0000' }] }],
  };
  for (const classic of [false, true]) {
    for (const [name, [shape, value]] of Object.entries(shapes)) {
      test(`a ${classic ? "classic" : "compact"} table out of the schema, its file in: ${name}`, () => {
        const d = createNodeSqliteDriver();
        const other = defineTable({ f: v.optional(v.file()) });
        const open = (tables: any) => {
          const e = createEngine({ schema: defineSchema({ tables }), driver: d, storage: { shard: () => SHARD }, ...(classic ? { compactFormat: 3 } : {}) });
          e.migrate();
          return e;
        };
        const first = open({ docs: defineTable({ x: shape }), other });
        addFiles(d, 2);
        write(first, (ctx) => ctx.db.insert("docs", { x: value }));
        write(first, (ctx) => ctx.db.insert("other", {}));
        // An import turns the tables it is told about classic, in an app that asks for format 3.
        if (classic) first.importer.begin({ tables: ["docs"] });
        const sql = String(d.exec(`SELECT sql FROM sqlite_master WHERE name = 'docs'`).rows[0]!.sql);
        expect(/"_id" TEXT NOT NULL UNIQUE/.test(sql)).toBe(classic);
        const want = refcounts(d);
        expect(want[file(1)]).toBeGreaterThan(0);
        const e = open({ other });
        e.importer.begin({ tables: ["other"] });
        e.importer.documents("other", e.importer.page("other", 0, 10).docs as never);
        expect(e.importer.finish().refcounts).toBe(1);
        expect(refcounts(d)).toEqual(want);
      });
    }
  }

  test("counts too low, too high and right come out right, and a file that lost its last reference starts its grace period", () => {
    const d = setup();
    const want = refcounts(d);
    d.exec(`UPDATE "_files" SET "refcount" = 0, "zero_since" = 5 WHERE "id" = ?`, file(0));
    d.exec(`UPDATE "_files" SET "refcount" = 9 WHERE "id" IN (?, ?)`, file(1), file(3));
    const t = Date.now();
    rebuildDerived(d, base.indexKinds, { shard: SHARD });
    expect(refcounts(d)).toEqual(want);
    const zero = Object.fromEntries(d.exec(`SELECT "id", "zero_since" AS z FROM "_files"`).rows.map((r) => [r.id, r.z]));
    expect([zero[file(0)], zero[file(1)], zero[file(2)]]).toEqual([null, null, null]);
    expect(Number(zero[file(3)])).toBeGreaterThanOrEqual(t);
    expect(d.exec(`SELECT 1 FROM sqlite_master WHERE name LIKE '%recount%'`).rows).toEqual([]);
  });

  test("reads the file fields alone, a bounded page at a time", () => {
    const d = createNodeSqliteDriver();
    const schema = defineSchema({ tables: { docs: defineTable({ body: v.string(), file: v.file(), more: v.optional(v.object({ f: v.file(), text: v.string() })) }) } });
    const e = createEngine({ schema, driver: d, storage: { shard: () => SHARD } });
    e.migrate();
    addFiles(d, 2);
    const big = "x".repeat(400_000);
    for (let i = 0; i < 40; i++) write(e, (ctx) => ctx.db.insert("docs", { body: big, file: file(0), ...(i % 2 ? { more: { f: file(1), text: big } } : {}) }));
    let most = 0;
    let bodies = 0;
    const counting: SqlDriver = {
      ...(d.truncatesTextAtNul !== undefined ? { truncatesTextAtNul: d.truncatesTextAtNul } : {}),
      transaction: (f) => d.transaction(f),
      exec: (sql, ...p) => {
        const r = d.exec(sql, ...p);
        most = Math.max(most, r.rows.reduce((n, x) => n + Object.values(x).reduce<number>((m, y) => m + (typeof y === "string" ? y.length : 0), 0), 0));
        bodies += r.rows.filter((x) => "body" in x).length;
        return r;
      },
    };
    expect(rebuildDerived(counting, schema.indexKinds, { shard: SHARD }).refcounts).toBe(2);
    expect(refcounts(d)).toEqual({ [file(0)]: 40, [file(1)]: 20 });
    expect(bodies).toBe(0);
    // 8 MB of `more` in all.
    expect(most).toBeLessThan(4_500_000);
    expect(most).toBeGreaterThan(400_000);
  });
});
