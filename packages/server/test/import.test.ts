// Import with foreign ids (PLAN §22 L4): Convex id decoding, tables pinned to classic storage, raw batched upserts
// with exact `_creationTime`, mixed Ember/foreign ids, derived state rebuilt by `finish()`, files with their original
// storage ids, the verify hash and local execution.

import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  checkImportDoc,
  classicTables,
  convexTableNumber,
  createEngine,
  DocSetHash,
  defineSchema,
  defineTable,
  FileStore,
  isConvexId,
  localSchema,
  makeConvexId,
  mutationGeneric,
  queryGeneric,
  runLocalQuery,
  seededRandom,
  settlesAt,
  v,
  type CollectFile,
  type Doc,
  type ImportFileRow,
  type LocalReader,
} from "../src/index.ts";

const schema = defineSchema({
  shards: {},
  tables: {
    orgs: defineTable({ name: v.string() }),
    tasks: defineTable({ orgId: v.id("orgs"), title: v.string(), points: v.number(), done: v.boolean(), big: v.optional(v.int64()), raw: v.optional(v.bytes()), file: v.optional(v.file()) })
      .index("by_org", ["orgId"])
      .searchIndex("search_title", { searchField: "title" })
      .aggregate("per_org", { by: ["orgId"], count: true, sum: ["points"] }),
  },
});

const ORGS = 10001;
const TASKS = 10002;
const STORAGE = 28;
const rnd = seededRandom(7);
const orgId = () => makeConvexId(ORGS, rnd);
const taskId = () => makeConvexId(TASKS, rnd);
const fileId = () => makeConvexId(STORAGE, rnd);
const foreignIds = { convex: { [ORGS]: "orgs", [TASKS]: "tasks" } };

const getQ = queryGeneric({ args: { id: v.id("tasks") }, handler: (ctx: any, { id }: any) => ctx.db.get(id) }) as any;
const listQ = queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("tasks").collect() }) as any;
const byOrgQ = queryGeneric({ args: { org: v.id("orgs") }, handler: (ctx: any, { org }: any) => ctx.db.query("tasks").withIndex("by_org", (q: any) => q.eq("orgId", org)).collect() }) as any;
const aggQ = queryGeneric({ args: { org: v.id("orgs") }, handler: (ctx: any, { org }: any) => ctx.db.aggregate("tasks", "per_org").get([org]) }) as any;
const searchQ = queryGeneric({ args: { q: v.string() }, handler: (ctx: any, { q }: any) => ctx.db.query("tasks").withSearchIndex("search_title", (s: any) => s.search("title", q)).collect() }) as any;
const metaQ = queryGeneric({ args: { id: v.string() }, handler: (ctx: any, { id }: any) => ctx.storage.getMetadata(id) }) as any;
const addTask = mutationGeneric({ args: { orgId: v.id("orgs"), title: v.string() }, handler: (ctx: any, a: any) => ctx.db.insert("tasks", { ...a, points: 1, done: false }) }) as any;
const patchTask = mutationGeneric({ args: { id: v.id("tasks"), title: v.string() }, handler: (ctx: any, { id, title }: any) => ctx.db.patch(id, { title }) }) as any;

function setup(driver = createNodeSqliteDriver()) {
  const engine = createEngine({ schema, driver, storage: { shard: () => "org:acme" } });
  engine.migrate();
  return { driver, engine, sql: (s: string, ...p: any[]) => driver.exec(s, ...p).rows };
}

describe("Convex ids", () => {
  test("the id from Convex's public file-metadata docs decodes (a 1-byte varint, 19 bytes)", () => {
    expect(convexTableNumber("3k7ty84apk2zy00ay4st1n5p9kh7tf8")).toBe(28);
  });

  test("our encoder round-trips every varint length (31–37 characters)", () => {
    for (const [n, len] of [[1, 31], [127, 31], [128, 32], [10001, 32], [16383, 32], [16384, 34], [2 ** 21 - 1, 34], [2 ** 21, 36], [2 ** 28, 37], [2 ** 32 - 1, 37]] as const) {
      const id = makeConvexId(n, rnd);
      expect(id).toHaveLength(len);
      expect(id).toMatch(/^[0-9a-hjkmnp-tv-z]+$/);
      expect(convexTableNumber(id)).toBe(n);
    }
  });

  test("structure is checked: alphabet, length, padding bits, minimal varint; Ember ids are not foreign", () => {
    const id = makeConvexId(10001, rnd);
    expect(isConvexId(id)).toBe(true);
    expect(isConvexId(id.toUpperCase())).toBe(false);
    expect(isConvexId(id.slice(0, -1))).toBe(false);
    expect(isConvexId(`${id}0`)).toBe(false);
    expect(isConvexId(id.slice(0, 5) + "i" + id.slice(6))).toBe(false);
    // A 31-character id (19 bytes) ends with 3 padding bits: they must be zero.
    const A = "0123456789abcdefghjkmnpqrstvwxyz";
    const short = makeConvexId(1, rnd);
    expect(isConvexId(short.slice(0, 30) + A[A.indexOf(short[30]!) | 1])).toBe(false);
    // Two-byte varint.
    expect(convexTableNumber(makeConvexId(128, rnd))).toBe(128);
    expect(isConvexId("tasks_01J9Z3ABCDEFGHJKMNPQRSTVWX")).toBe(false);
    expect(isConvexId(42)).toBe(false);
  });
});

describe("engine import", () => {
  test("begin makes the tables ones for imported documents, once; foreign ids of another table are refused", () => {
    const { engine, driver, sql } = setup();
    const inFine = /CHECK \("_rowid" = "_creationTime" \* 4096\)/;
    expect(sql(`SELECT sql FROM sqlite_master WHERE name = 'tasks'`)[0]!.sql).not.toMatch(inFine);
    expect(engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] }).converted).toEqual(["orgs", "tasks"]);
    expect(sql(`SELECT sql FROM sqlite_master WHERE name = 'tasks'`)[0]!.sql).toMatch(inFine);
    expect([...classicTables(driver)]).toEqual([]);
    // A new engine on the same database (a reboot) keeps them so.
    const again = createEngine({ schema, driver });
    const report = again.migrate();
    expect(report.compacted ?? []).toEqual([]);
    expect(sql(`SELECT sql FROM sqlite_master WHERE name = 'tasks'`)[0]!.sql).toMatch(inFine);
    expect(again.storageBehind()).toBe(false);
    expect(engine.importer.begin({ foreignIds, tables: ["tasks"] }).converted).toEqual([]);
    expect(() => engine.importer.begin({ foreignIds: { convex: { [ORGS]: "tasks" } }, tables: [] })).toThrow(/table number 10001 is orgs/);
  });

  test("the documents that a table has stay readable", () => {
    const { engine } = setup();
    const org = engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("orgs", { name: "native" }) }) as any).value as string;
    const t = engine.runMutation(addTask, { orgId: org, title: "native task" }).value as string;
    engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    expect(engine.runQuery(getQ, { id: t }).value).toMatchObject({ _id: t, title: "native task" });
    expect(engine.runQuery(searchQ, { q: "native" }).value).toHaveLength(1);
    expect(engine.runQuery(aggQ, { org }).value).toMatchObject({ count: 1, sum: { points: 1 } });
  });

  test("documents keep their ids and exact _creationTime; Ember ids and foreign ids live in one table", () => {
    const { engine } = setup();
    engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    const o1 = orgId();
    expect(engine.importer.documents("orgs", [{ _id: o1, _creationTime: 1700000000000.123, name: "Acme" }])).toEqual({ written: 1, invalid: [] });
    // Sub-ms floats as Convex stores them, out of order, two with the same ms.
    const cts = [1700697415295.742, 1700000000001.5, 1700697415295.7417, 0.25, 2 ** 41 - 60_000.25, 1700000000001.0002];
    const docs = cts.map((ct, i) => ({ _id: taskId(), _creationTime: ct, orgId: o1, title: `t${i}`, points: i + 0.1, done: i % 2 === 0, big: BigInt(2) ** 60n + BigInt(i), raw: Uint8Array.of(i, 255) }));
    expect(engine.importer.documents("tasks", docs).written).toBe(docs.length);
    const listed = engine.runQuery(listQ).value as Doc[];
    // by_creation_time: Convex's order, (_creationTime, _id).
    const want = [...docs].sort((a, b) => a._creationTime - b._creationTime || (a._id < b._id ? -1 : 1));
    expect(listed.map((d) => d._id)).toEqual(want.map((d) => d._id));
    for (const d of docs) expect(engine.runQuery(getQ, { id: d._id }).value).toEqual(d);
    expect(listed.map((d) => d._creationTime)).toEqual(want.map((d) => d._creationTime));
    // tableOfId, v.id() args and indexes with foreign references.
    expect(engine.tableOfId(o1)).toBe("orgs");
    expect(engine.tableOfId(docs[0]!._id)).toBe("tasks");
    expect(engine.tableOfId(makeConvexId(55555, rnd))).toBeUndefined();
    expect(() => engine.runQuery(getQ, { id: o1 })).toThrow(/Expected Id<"tasks">/);
    expect(engine.runQuery(byOrgQ, { org: o1 }).value).toHaveLength(docs.length);
    // New documents get Ember ids, next to the imported ones; writes reference foreign ids.
    const mine = engine.runMutation(addTask, { orgId: o1, title: "new one" }).value as string;
    expect(mine).toMatch(/^tasks_/);
    engine.runMutation(patchTask, { id: docs[2]!._id, title: "patched" });
    expect(engine.runQuery(getQ, { id: docs[2]!._id }).value).toMatchObject({ title: "patched", _creationTime: cts[2] });
    const all = engine.runQuery(listQ).value as Doc[];
    expect(all.map((d) => d._id)).toContain(mine);
    expect(all).toHaveLength(docs.length + 1);
    // Re-import overwrites (idempotent upsert).
    expect(engine.importer.documents("tasks", [docs[2]!]).written).toBe(1);
    expect(engine.runQuery(getQ, { id: docs[2]!._id }).value).toMatchObject({ title: "t2" });
  });

  test("invalid documents are reported (strict: nothing is written)", () => {
    const { engine } = setup();
    engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    const o1 = orgId();
    const good = { _id: taskId(), _creationTime: 1, orgId: o1, title: "ok", points: 1, done: true };
    const bad = [
      { _id: taskId(), _creationTime: 2, orgId: o1, title: 5, points: 1, done: true },
      { _id: orgId(), _creationTime: 3, orgId: o1, title: "wrong table", points: 1, done: true },
      { _id: makeConvexId(4242, rnd), _creationTime: 3, orgId: o1, title: "unknown table number", points: 1, done: true },
      { _id: taskId(), orgId: o1, title: "no ct", points: 1, done: true },
      { _id: taskId(), _creationTime: 4, orgId: taskId(), title: "ref to the wrong table", points: 1, done: true },
      { _id: taskId(), _creationTime: 5, _internal: 1, orgId: o1, title: "system field", points: 1, done: true },
    ];
    expect(() => engine.importer.documents("tasks", [good, ...bad], { strict: true })).toThrow(/6 invalid/);
    expect(engine.runQuery(listQ).value).toEqual([]);
    const r = engine.importer.documents("tasks", [good, ...bad]);
    expect(r.written).toBe(1);
    expect(r.invalid.map((x) => x.index)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.invalid[0]!.message).toMatch(/title/);
    expect(r.invalid[1]!.message).toMatch(/id of orgs/);
    expect(r.invalid[2]!.message).toMatch(/table-number map/);
    expect(() => engine.importer.documents("orgs", [{ _id: orgId(), _creationTime: 1, name: "x" }])).not.toThrow();
    const fresh = setup();
    expect(() => fresh.engine.importer.documents("tasks", [good])).toThrow(/import begin/);
    // Deletes too: a table still in compact storage has no `_id` column (not a raw SQLite error).
    expect(() => fresh.engine.importer.delete("tasks", [good._id])).toThrow(expect.objectContaining({ code: "ImportNotBegun" }));
    // The check the shard runs is the one `ember import` runs before uploading (dry run, verify).
    const tableOfId = (id: string): string | undefined => (isConvexId(id) ? (foreignIds.convex as Record<string, string>)[String(convexTableNumber(id))] : undefined);
    const shape = schema.manifest.tables.tasks!;
    expect(typeof checkImportDoc("tasks", shape, good, { tableOfId, documentSize: 1 << 20 })).toBe("object");
    expect(bad.map((d) => checkImportDoc("tasks", shape, d, { tableOfId, documentSize: 1 << 20 }))).toEqual(r.invalid.map((x) => x.message));
    expect(checkImportDoc("tasks", shape, good, { tableOfId, documentSize: 10 })).toMatch(/limit 10/);
  });

  test("finish re-stages aggregates (backfill refills them); search follows the writes; deletes", () => {
    const { engine } = setup();
    engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    const o1 = orgId();
    const docs = Array.from({ length: 1200 }, (_, i) => ({ _id: taskId(), _creationTime: 1000 + i, orgId: o1, title: i === 7 ? "needle here" : `task ${i}`, points: 2, done: false }));
    for (let i = 0; i < docs.length; i += 500) engine.importer.documents("tasks", docs.slice(i, i + 500));
    expect(engine.runQuery(searchQ, { q: "needle" }).value).toHaveLength(1);
    const fin = engine.importer.finish();
    expect(fin.staged).toEqual([{ table: "tasks", index: "per_org" }]);
    expect(() => engine.runQuery(aggQ, { org: o1 })).toThrow(/still backfilling/);
    let p;
    do p = engine.backfillStep(500);
    while (!p.done);
    expect(engine.runQuery(aggQ, { org: o1 }).value).toMatchObject({ count: 1200, sum: { points: 2400 } });
    expect(engine.importer.delete("tasks", [docs[7]!._id, docs[8]!._id, "nope"])).toEqual({ deleted: 2 });
    expect(engine.runQuery(searchQ, { q: "needle" }).value).toHaveLength(0);
    engine.importer.finish();
    do p = engine.backfillStep(500);
    while (!p.done);
    expect(engine.runQuery(aggQ, { org: o1 }).value).toMatchObject({ count: 1198 });
    // A second finish with nothing written stages nothing.
    expect(engine.importer.finish()).toEqual({ staged: [], refcounts: null });
  });

  test("files keep their original storage id; refcounts are recounted; unreferenced imports are not collected", () => {
    const { engine, sql } = setup();
    engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    const [f1, f2] = [fileId(), fileId()];
    const sha = (c: string) => c.repeat(64);
    expect(engine.importer.files([
      { id: f1, sha256: sha("a"), size: 10, contentType: "image/png", createdAt: 1700697415295.742 },
      { id: f2, sha256: sha("b"), size: 20, contentType: null, createdAt: 1 },
    ])).toEqual({ written: 2 });
    const o1 = orgId();
    engine.importer.documents("tasks", [
      { _id: taskId(), _creationTime: 1, orgId: o1, title: "a", points: 1, done: false, file: f1 },
      { _id: taskId(), _creationTime: 2, orgId: o1, title: "b", points: 1, done: false, file: f1 },
    ]);
    expect(engine.importer.finish().refcounts).toBe(1);
    expect(sql(`SELECT id, refcount, zero_since, key, state FROM _files ORDER BY refcount DESC`)).toEqual([
      { id: f1, refcount: 2, zero_since: null, key: `f/${Buffer.from("org:acme").toString("base64url")}/${sha("a")}`, state: "ready" },
      { id: f2, refcount: 0, zero_since: null, key: `f/${Buffer.from("org:acme").toString("base64url")}/${sha("b")}`, state: "ready" },
    ]);
    expect(engine.runQuery(metaQ, { id: f1 }).value).toMatchObject({ storageId: f1, sha256: sha("a"), size: 10, contentType: "image/png" });
  });

  test("a file that waits for the collector and is imported again stays, also before `finish`", () => {
    const { driver, engine, sql } = setup();
    const store = new FileStore((q, ...p) => driver.exec(q, ...p).rows, { shard: () => "org:acme" });
    const [f, o1] = [fileId(), orgId()];
    const file = { id: f, sha256: "a".repeat(64), size: 10, contentType: "image/png", createdAt: 1 };
    const doc = { _id: taskId(), _creationTime: 1, orgId: o1, title: "a", points: 1, done: false, file: f };
    const imported = () => {
      engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
      engine.importer.files([file]);
      engine.importer.documents("tasks", [doc]);
    };
    imported();
    engine.importer.finish();
    // Its document went a day ago: the next turn of the collector would take it.
    engine.importer.delete("tasks", [doc._id]);
    engine.importer.finish();
    const day = 24 * 3_600_000 + 1;
    expect(store.nextGcAt()).toBeLessThanOrEqual(Date.now() + day);
    // The export is imported again, and that turn comes before `finish`.
    imported();
    // (What is left to wait for is the end of the import: test/import-window.test.ts.)
    expect([store.nextGcAt(), store.gcBegin(Date.now() + day)]).toEqual([settlesAt(store.openImport()!), []]);
    expect(engine.importer.finish().refcounts).toBe(1);
    expect(sql("SELECT id, state, refcount, zero_since FROM _files")).toEqual([{ id: f, state: "ready", refcount: 1, zero_since: null }]);
  });

  test("a file stored with `collect` is so after an export and an import; no import makes a file of the app one", () => {
    const from = setup();
    const storeOf = (d: typeof from.driver) => FileStore.ofDriver(d, { shard: () => "org:acme", unreferenced: "keep", fileIds: "shared" });
    FileStore.ensureTable(from.driver);
    const store = storeOf(from.driver);
    const add = (c: string, collect?: CollectFile) => store.register({ sha256: c.repeat(64), size: 1, contentType: null, etag: null, ...(collect ? { collect } : {}) }, Date.now()).id;
    const [mine, unused, held, abandoned] = [add("a"), add("b", "unused"), add("c", "unused"), add("d", "abandoned")];
    const docs = [{ _id: taskId(), _creationTime: 1, orgId: orgId(), title: "a", points: 1, done: false, file: held }];
    const exported = from.engine.importer.page("_storage", 0, 100).docs as unknown as ImportFileRow[];
    expect(exported.map((f) => [f.id, f.collect])).toEqual([[mine, undefined], [unused, "unused"], [held, "unused"], [abandoned, undefined]]);

    const load = (to: typeof from, docs: object[], files = exported) => {
      to.engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
      to.engine.importer.files(files);
      to.engine.importer.documents("tasks", docs);
      to.engine.importer.finish();
    };
    const to = setup();
    load(to, docs);
    const day = Date.now() + 26 * 3_600_000;
    const there = storeOf(to.driver);
    // The one that nothing named waits again for its day; the documents of the import hold the other.
    expect(there.nextGcAt()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(there.gcBegin(day).map((x) => x.id)).toEqual([unused]);
    there.gcFinish([unused]);
    to.engine.importer.delete("tasks", [docs[0]!._id]);
    to.engine.importer.finish();
    expect(there.gcBegin(day).map((x) => x.id)).toEqual([held]);

    // Since the export the app has stored the same bytes itself: the file is the app's, and the older export does not change that.
    const back = add("b");
    expect(back).toBe(unused);
    // (And a document of the import, which comes without its file, ends an "abandoned", as any write of one.)
    load(from, [...docs, { ...docs[0], _id: taskId(), file: abandoned }], exported.filter((f) => f.id !== abandoned));
    expect(store.gcBegin(day)).toEqual([]);
    expect(from.sql(`SELECT id FROM _files_collect`)).toEqual([{ id: held }]);
    from.engine.importer.delete("tasks", from.sql(`SELECT _id FROM tasks`).map((d) => String(d._id)));
    from.engine.importer.finish();
    expect(store.gcBegin(day).map((x) => x.id)).toEqual([held]);
  });

  test("recount at scale: thousands of files in one chunk, each refcount from its own documents", () => {
    const { engine, sql, driver } = setup();
    engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    const files = Array.from({ length: 3000 }, (_, i) => ({ id: fileId(), sha256: (i % 16).toString(16).repeat(64), size: i, contentType: null, createdAt: 1 }));
    engine.importer.files(files);
    const o1 = orgId();
    // File i is referenced by (i % 3) documents.
    const docs = files.flatMap((f, i) => Array.from({ length: i % 3 }, (_, k) => ({ _id: taskId(), _creationTime: i * 3 + k, orgId: o1, title: "t", points: 1, done: false, file: f.id })));
    for (let i = 0; i < docs.length; i += 500) engine.importer.documents("tasks", docs.slice(i, i + 500));
    const statements: Array<{ s: string; p: unknown[] }> = [];
    const exec = driver.exec.bind(driver);
    driver.exec = ((s: string, ...p: any[]) => (statements.push({ s, p }), exec(s, ...p))) as typeof driver.exec;
    expect(engine.importer.finish().refcounts).toBe(2000);
    driver.exec = exec;
    const recount = statements.filter(({ s }) => s.startsWith(`INSERT INTO "_ember_recount"`));
    expect(recount.length).toBeGreaterThan(0);
    // What `json_each(?)` walks: one JSON array of `[id, n]` pairs per chunk, every counted file exactly once.
    const pairs = recount.flatMap(({ p }) => {
      expect(p).toHaveLength(1);
      const chunk = JSON.parse(p[0] as string) as unknown;
      expect(Array.isArray(chunk)).toBe(true);
      return chunk as unknown[];
    });
    expect(pairs.every((x) => Array.isArray(x) && x.length === 2 && typeof x[0] === "string" && typeof x[1] === "number")).toBe(true);
    expect(new Set(pairs.map((x) => (x as [string, number])[0])).size).toBe(2000);
    const got = new Map(sql(`SELECT id, refcount, zero_since FROM _files`).map((r: any) => [r.id, r]));
    files.forEach((f, i) => expect(got.get(f.id)).toEqual({ id: f.id, refcount: i % 3, zero_since: null }));
  });

  test("a document that is imported without its file keeps it from the collector, or is refused when that holds it already", () => {
    const { driver, engine, sql } = setup();
    const store = new FileStore((q, ...p) => driver.exec(q, ...p).rows, { shard: () => "org:acme" });
    const [f, other, o1] = [fileId(), fileId(), orgId()];
    const files = [f, other].map((id, i) => ({ id, sha256: String(i).repeat(64), size: 10, contentType: null, createdAt: 1 }));
    const naming = (file: string) => ({ _id: taskId(), _creationTime: 1, orgId: o1, title: "a", points: 1, done: false, file });
    const [doc, second] = [naming(f), naming(other)];
    const begin = () => engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    const waiting = () => {
      begin();
      engine.importer.delete("tasks", [doc._id, second._id]);
      engine.importer.finish();
    };
    begin();
    engine.importer.files(files);
    engine.importer.documents("tasks", [doc, second]);
    engine.importer.finish();
    waiting();
    const day = 24 * 3_600_000 + 1;
    // Only the one that is named: the collector's turn comes before `finish`, and takes the other, which the app deleted.
    begin();
    store.delete(other, Date.now());
    expect(engine.importer.documents("tasks", [doc]).written).toBe(1);
    const held = store.gcBegin(Date.now() + day);
    expect(held.map((x) => x.id)).toEqual([other]);
    // Now it holds the other one: nothing of the batch is written, whatever else is in it.
    const both = [{ ...doc, title: "b" }, second];
    expect(() => engine.importer.documents("tasks", both)).toThrow(expect.objectContaining({ code: "StorageError", message: expect.stringContaining(other) }));
    expect(sql("SELECT title FROM tasks")).toEqual([{ title: "a" }]);
    store.gcFinish([other]);
    // Repeated with the file, as the message says.
    engine.importer.files([files[1]!]);
    engine.importer.documents("tasks", both);
    expect(engine.importer.finish().refcounts).toBe(2);
    const row = (id: string) => ({ id, state: "ready", refcount: 1, zero_since: null });
    expect(sql("SELECT id, state, refcount, zero_since FROM _files ORDER BY id")).toEqual([f, other].sort().map(row));
    // One that the app deleted (due at once) is kept, too, once a document names it; a document with no file, or with one that has no row, is written as before.
    waiting();
    store.delete(f, Date.now());
    engine.importer.documents("tasks", [doc, { ...second, file: fileId() }, { ...second, _id: taskId(), file: undefined }]);
    expect(store.gcBegin(Date.now()).map((x) => x.id)).toEqual([]);
  });

  test("a file imported with other content while the collector deletes its old object stays when that turn ends", () => {
    const { driver, engine, sql } = setup();
    const store = new FileStore((q, ...p) => driver.exec(q, ...p).rows, { shard: () => "org:acme" });
    const [f, gone] = [fileId(), fileId()];
    const file = (id: string, c: string) => ({ id, sha256: c.repeat(64), size: 10, contentType: null, createdAt: 1 });
    const begin = () => engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    begin();
    engine.importer.files([file(f, "a"), file(gone, "b")]);
    engine.importer.finish();
    for (const id of [f, gone]) store.delete(id, Date.now());
    // The turn has marked both, and waits for the bucket.
    const held = store.gcBegin(Date.now());
    expect(held.map((x) => [x.id, x.deleteObject]).sort()).toEqual([[f, true], [gone, true]].sort());
    begin();
    // (The same content would be under the key that is being deleted.)
    expect(() => engine.importer.files([file(f, "a")])).toThrow(expect.objectContaining({ code: "StorageError" }));
    engine.importer.files([file(f, "c")]);
    engine.importer.documents("tasks", [{ _id: taskId(), _creationTime: 1, orgId: orgId(), title: "a", points: 1, done: false, file: f }]);
    store.gcFinish(held.map((x) => x.id));
    const finished = engine.importer.finish();
    expect([finished.refcounts, finished.missingFiles]).toEqual([1, undefined]);
    expect(sql("SELECT id, sha256, state, refcount, zero_since FROM _files")).toEqual([{ id: f, sha256: "c".repeat(64), state: "ready", refcount: 1, zero_since: null }]);
  });

  test("`finish` says which files the documents name and the shard does not have", () => {
    const { engine, driver } = setup();
    const store = new FileStore((q, ...p) => driver.exec(q, ...p).rows, { shard: () => "org:acme" });
    const o1 = orgId();
    const files = Array.from({ length: 8 }, fileId).sort();
    const doc = (file?: string) => ({ _id: taskId(), _creationTime: 1, orgId: o1, title: "a", points: 1, done: false, file });
    const row = (id: string, i: number) => ({ id, sha256: String(i).repeat(64), size: 10, contentType: null, createdAt: 1 });
    engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    // Two documents that name one file count it once.
    const docs = [...files, files[0]].map(doc);
    engine.importer.documents("tasks", docs);
    engine.importer.files([row(files[1]!, 1)]);
    expect(engine.importer.finish()).toMatchObject({ refcounts: 8, missingFiles: { count: 7, ids: [files[0], ...files.slice(2, 6)] } });
    engine.importer.files(files.map(row));
    expect(engine.importer.finish()).not.toHaveProperty("missingFiles");
    // A document with F, and again with G before `finish`: F stays, with no reference and no wait for the collector (contracts.md).
    const [f, g] = files as [string, string];
    engine.importer.delete("tasks", docs.map((d) => d._id));
    engine.importer.finish();
    const last = doc(f);
    engine.importer.documents("tasks", [last]);
    engine.importer.documents("tasks", [{ ...last, file: g }]);
    engine.importer.finish();
    expect(driver.exec("SELECT id, refcount, zero_since FROM _files WHERE id IN (?, ?) ORDER BY id", f, g).rows).toEqual([{ id: f, refcount: 0, zero_since: null }, { id: g, refcount: 1, zero_since: null }]);
    expect(store.gcBegin(Date.now() + 1e10).map((x) => x.id).sort()).toEqual(files.slice(2));
  });

  test("the verify hash is order-independent and matches one computed from the source documents", () => {
    const { engine } = setup();
    engine.importer.begin({ foreignIds, tables: ["orgs", "tasks"] });
    const o1 = orgId();
    const docs = Array.from({ length: 30 }, (_, i) => ({ _id: taskId(), _creationTime: 1e12 + i / 3, orgId: o1, title: `t${i}`, points: i, done: i > 3, ...(i % 3 ? { big: BigInt(i) } : {}) }));
    engine.importer.documents("tasks", [...docs].reverse());
    const local = new DocSetHash();
    for (const d of docs) local.add(d);
    const remote = new DocSetHash();
    let after = 0;
    for (;;) {
      const page = engine.importer.hash("tasks", after, 7);
      remote.merge(page);
      if (page.next === null) break;
      after = page.next;
    }
    expect({ count: remote.count, sum: remote.sum }).toEqual({ count: 30, sum: local.sum });
    const other = new DocSetHash();
    for (const d of docs) other.add({ ...d, title: d.title === "t3" ? "T3" : d.title });
    expect(other.sum).not.toBe(local.sum);
  });
});

describe("import changes (onChanges, #371)", () => {
  test("one change per document a batch changed, as stored, inside its transaction; unchanged ones are left out", () => {
    const { engine, sql } = setup();
    engine.importer.begin({ foreignIds, tables: ["orgs"] });
    const [a, b] = [orgId(), orgId()];
    const seen: Array<Array<{ id: string; before: Doc | null; after: Doc | null }>> = [];
    const onChanges = (c: Array<{ table: string; id: string; before: Doc | null; after: Doc | null }>) => {
      for (const x of c) expect(x.table).toBe("orgs");
      seen.push(c.map(({ id, before, after }) => ({ id, before, after })));
    };
    // `b` twice in one batch: its last state, once.
    expect(engine.importer.documents("orgs", [{ _id: a, _creationTime: 1.5, name: "A" }, { _id: b, _creationTime: 2, name: "B0" }, { _id: b, _creationTime: 2, name: "B" }], { onChanges }).written).toBe(3);
    expect(seen).toEqual([[{ id: a, before: null, after: { _id: a, _creationTime: 1.5, name: "A" } }, { id: b, before: null, after: { _id: b, _creationTime: 2, name: "B" } }]]);
    // Written again: `a` unchanged (left out), `b` changed.
    seen.length = 0;
    engine.importer.documents("orgs", [{ _id: a, _creationTime: 1.5, name: "A" }, { _id: b, _creationTime: 2, name: "B2" }], { onChanges });
    expect(seen).toEqual([[{ id: b, before: { _id: b, _creationTime: 2, name: "B" }, after: { _id: b, _creationTime: 2, name: "B2" } }]]);
    seen.length = 0;
    engine.importer.documents("orgs", [{ _id: a, _creationTime: 1.5, name: "A" }], { onChanges });
    expect(seen).toEqual([]);
    // Deletes: the documents that were there, with their last state; an unknown id is not a change.
    expect(engine.importer.delete("orgs", [a, orgId()], { onChanges }).deleted).toBe(1);
    expect(seen).toEqual([[{ id: a, before: { _id: a, _creationTime: 1.5, name: "A" }, after: null }]]);
    // A throw rolls the whole batch back: nothing written, nothing deleted.
    const refuse = () => {
      throw new Error("refused");
    };
    expect(() => engine.importer.documents("orgs", [{ _id: orgId(), _creationTime: 3, name: "C" }], { onChanges: refuse })).toThrow("refused");
    expect(() => engine.importer.delete("orgs", [b], { onChanges: refuse })).toThrow("refused");
    expect(sql(`SELECT "_id", "name" FROM "orgs" ORDER BY "_id"`)).toEqual([{ _id: b, name: "B2" }]);
    expect(sql(`SELECT "value" FROM "_ember_meta" WHERE key = 'import_touched'`)).toEqual([{ value: JSON.stringify(["*", "orgs"]) }]);
  });
});

describe("local execution", () => {
  const ls = localSchema(schema.manifest);
  const t1 = taskId();
  const o1 = orgId();
  const doc = { _id: t1, _creationTime: 5, orgId: o1, title: "x", points: 1, done: false } as Doc;
  const reader: LocalReader = { scan: () => [], get: (table, id) => (table === "tasks" && id === t1 ? doc : null) };

  test("foreign ids resolve through the map, or through the replica without it", () => {
    expect(runLocalQuery(getQ, { id: t1 }, { schema: ls, reader, foreignIds }).value).toEqual(doc);
    expect(runLocalQuery(getQ, { id: t1 }, { schema: ls, reader }).value).toEqual(doc);
    // With the map, an id of another table is refused (like the server); without it, the replica decides.
    expect(() => runLocalQuery(getQ, { id: o1 }, { schema: ls, reader, foreignIds })).toThrow(/Expected Id<"tasks">/);
    const missing = runLocalQuery(getQ, { id: taskId() }, { schema: ls, reader });
    expect(missing.value).toBeNull();
    // Unknown foreign ids are watched in every table.
    expect(new Set(missing.readSet.map((r) => r.table))).toEqual(new Set(["orgs", "tasks"]));
  });
});

describe("import into a sparse index", () => {
  const sparseSchema = defineSchema({
    shards: {},
    tables: { items: defineTable({ a: v.string(), k: v.optional(v.string()) }).index("by_k", ["k"], { sparse: true }) },
  });
  const ITEMS = 10003;
  const byK = queryGeneric({ args: { k: v.string() }, handler: (ctx: any, { k }: any) => ctx.db.query("items").withIndex("by_k", (q: any) => q.eq("k", k)).collect() }) as any;
  const keyed = queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("items").withIndex("by_k", (q: any) => q.gt("k", null)).collect() }) as any;

  test("a document without a declared field gets a NULL key (the tiebreakers are always there); with it, an entry", () => {
    const driver = createNodeSqliteDriver();
    const engine = createEngine({ schema: sparseSchema, driver, storage: { shard: () => "org:acme" } });
    engine.migrate();
    engine.importer.begin({ foreignIds: { convex: { [ITEMS]: "items" } }, tables: ["items"] });
    const id = () => makeConvexId(ITEMS, rnd);
    const docs = [
      { _id: id(), _creationTime: 1700000000000, a: "with", k: "x" },
      { _id: id(), _creationTime: 1700000000001, a: "without" },
    ];
    expect(engine.importer.documents("items", docs).written).toBe(2);
    engine.importer.finish();
    const keys = driver.exec(`SELECT "a", "_t_by_k" IS NULL AS absent FROM "items" ORDER BY "_creationTime"`).rows;
    expect(keys).toEqual([{ a: "with", absent: 0 }, { a: "without", absent: 1 }]);
    expect((engine.runQuery(byK, { k: "x" }).value as Doc[]).map((d) => d.a)).toEqual(["with"]);
    expect((engine.runQuery(keyed).value as Doc[]).map((d) => d.a)).toEqual(["with"]);
  });
});

describe("import while a search index is being built", () => {
  const notes = () => defineTable({ body: v.string() });
  const before = defineSchema({ tables: { notes: notes() } });
  const after = defineSchema({ tables: { notes: notes().searchIndex("find", { searchField: "body" }).index("by_body", ["body"]).aggregate("per_body", { by: ["body"], count: true }) } });
  const world = () => {
    const driver = createNodeSqliteDriver();
    let clock = 1_700_000_000_000;
    const open = (s: typeof before | typeof after) => {
      const engine = createEngine({ schema: s as typeof after, driver, now: () => ++clock });
      engine.migrate();
      return engine;
    };
    type Engine = ReturnType<typeof open>;
    const tx = <T>(e: Engine, h: (db: any) => T) => e.runMutation(mutationGeneric({ handler: (ctx: any) => h(ctx.db) } as any) as any).value as T;
    const query = (e: Engine, h: (db: any) => unknown) => e.runQuery(queryGeneric({ handler: (ctx: any) => h(ctx.db) } as any) as any).value;
    const find = (e: Engine, term: string) => (query(e, (db) => db.query("notes").withSearchIndex("find", (q: any) => q.search("body", term)).collect()) as Doc[]).map((d) => d.body).sort();
    const drain = (e: Engine) => {
      while (!e.backfillStep(1).done);
    };
    // Throws when the index has not exactly the terms of the documents.
    const sound = () => driver.exec(`INSERT INTO "notes__find" ("notes__find", rank) VALUES ('integrity-check', 1)`);
    const first = open(before);
    const ids = tx(first, (db) => ["apple one", "apple two", "apple three", "apple four"].map((body) => db.insert("notes", { body }))) as string[];
    return { open, tx, query, find, drain, sound, first, ids };
  };

  test("an import that begins before the backfill's end: the index is whole at once, and no row is in it twice", () => {
    const { open, tx, query, find, drain, sound, ids } = world();
    const engine = open(after);
    engine.backfillStep(1);
    engine.importer.begin({ tables: ["notes"] });
    // The search index was filled again whole; the others go on with their backfill.
    expect(["find", "by_body", "per_body"].map((name) => engine.indexReady("notes", name))).toEqual([true, false, false]);
    expect(find(engine, "apple")).toEqual(["apple four", "apple one", "apple three", "apple two"]);
    tx(engine, (db) => db.patch(ids[3], { body: "pear" }));
    drain(engine);
    engine.importer.documents("notes", [{ _id: ids[0], _creationTime: 1_700_000_000_000, body: "plum" }]);
    engine.importer.finish();
    drain(engine);
    tx(engine, (db) => db.patch(ids[2], { body: "fig" }));
    expect(["apple", "pear", "plum", "fig"].map((term) => find(engine, term))).toEqual([["apple two"], ["pear"], ["plum"], ["fig"]]);
    sound();
    expect((query(engine, (db) => db.query("notes").withIndex("by_body").collect()) as Doc[]).map((d) => d.body)).toEqual(["apple two", "fig", "pear", "plum"]);
    expect(query(engine, (db) => ["fig", "apple one"].map((b) => db.aggregate("notes", "per_body").get([b]).count))).toEqual([1, 0]);
  });

  test("a deploy that adds the index while an import is open", () => {
    const { open, tx, find, drain, sound, first, ids } = world();
    first.importer.begin({ tables: ["notes"] });
    first.importer.documents("notes", [{ _id: ids[0], _creationTime: 1_700_000_000_000, body: "plum" }]);
    const engine = open(after);
    engine.backfillStep(1);
    // A row on each side of the backfill, and a second `begin`, as a CLI that starts over calls it.
    engine.importer.begin({ tables: ["notes"] });
    expect(engine.indexReady("notes", "find")).toBe(false);
    engine.importer.documents("notes", [{ _id: ids[0], _creationTime: 1_700_000_000_000, body: "quince" }, { _id: ids[3], _creationTime: 1_700_000_000_003, body: "pear" }]);
    engine.importer.finish();
    drain(engine);
    tx(engine, (db) => db.patch(ids[2], { body: "fig" }));
    expect(["apple", "plum", "quince", "pear", "fig"].map((term) => find(engine, term))).toEqual([["apple two"], [], ["quince"], ["pear"], ["fig"]]);
    sound();
  });
});
