import { afterEach, expect, test } from "vitest";
import { createEngine, defineSchema, defineShard, defineTable, makeIdMicros, mutationGeneric, queryGeneric, v,
  type Engine, type GenericId, type MutationCtx } from "../src/index.ts";
import { groupToken } from "../src/groups.ts";
import { queryRootStorage, rootRangeEngine, rootTokenIndex } from "../src/range-storage.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const shards = { org: defineShard({ key: v.string() }) };
const notes = defineTable({ org: v.string(), n: v.number() }).shard("org", "org").index("by_token", ["n"]);
const schema = defineSchema({ shards, tables: { notes } });
const shard = "org:a";
const now = () => 1_800_000_000_000;
const close: (() => void)[] = [];
afterEach(() => { for (const f of close.splice(0)) f(); });
function fixture() {
  const driver = createNodeSqliteDriver();
  close.push(driver.close);
  const options = { driver, schema, now };
  const open = () => rootRangeEngine(options, shard, "open");
  const create = () => rootRangeEngine(options, shard, "create");
  const rows = () => driver.exec(`SELECT _id, _token FROM notes INDEXED BY "${rootTokenIndex("notes")}" ORDER BY _id`).rows;
  return { options, driver, open, create, rows };
}
const tx = (e: Engine, run: (db: MutationCtx["db"]) => unknown) =>
  e.runMutation(mutationGeneric({ handler: ctx => run(ctx.db) as never }), {}).value;
const all = (e: Engine) => e.runQuery(queryGeneric({ handler: ctx => ctx.db.query("notes").collect() }), {}).value;

test("an initial query keeps the single-owner marker distinct from a full-width interval", () => {
  const { options, create } = fixture();
  const id = tx(create(), db => db.insert("notes", { org: "a", n: 7 })) as GenericId<"notes">;
  const interval = { shard, lo: 0, hi: 65536 };
  const functions = { read: queryGeneric({ handler: ctx => ctx.db.get(id)?.n }) };
  const query = (hi: number, plan?: "single-v1") =>
    queryRootStorage({ ...options, functions }, { ...interval, hi }, now(), "read", {}, null, plan);
  expect(query(65536, "single-v1")).toBe(7);
  expect(() => query(65535, "single-v1")).toThrow("cover all tokens");
  expect(() => query(65536)).toThrow("Range storage does not match");
  const fixed = fixture();
  rootRangeEngine(fixed.options, shard, "create", { lo: 0, hi: 65536, draws: 1 });
  expect(() => queryRootStorage({ ...fixed.options, functions }, interval, now(), "read", {}, null, "single-v1"))
    .toThrow("Range storage does not match");
});

test("root tokens survive same-time inserts, patch, replace and reopen without leaking into documents", () => {
  const { open, create, rows } = fixture();
  const e = create();
  const ids = [0.25, 0.75].map(x => makeIdMicros(schema.manifest.tables.notes!.idPrefix, now() * 1000, () => x) as GenericId<"notes">);
  for (const id of [...ids].reverse()) tx(e, db => db.insert("notes", { org: "a", n: 1 }, { id }));
  const expected = ids.map(_id => ({ _id, _token: groupToken(_id) }));
  expect(rows()).toEqual(expected);
  expect(() => tx(e, db => db.insert("notes", { org: "b", n: 2 }))).toThrow(/org:b/);
  expect(() => tx(e, db => db.insert("notes", { org: "a", n: 2 }, { id: ids[0]! }))).toThrow();
  const again = open();
  tx(again, db => db.patch(ids[0]!, { n: 3 }));
  tx(again, db => db.replace(ids[1]!, { org: "a", n: 4 }));
  expect(rows()).toEqual(expected);
  expect(all(again)).toEqual(ids.map((_id, i) => ({ _id, _creationTime: now(), org: "a", n: 3 + i })));
  tx(again, db => db.delete(ids[1]!));
  expect(rows()).toEqual(expected.slice(0, 1));
  const generated = tx(again, db => db.insert("notes", { org: "a", n: 5 })) as string;
  expect(rows()).toContainEqual({ _id: generated, _token: groupToken(generated) });
});

test("a cut during initialization or after a write rolls back both the rows and the index", () => {
  const { driver, create, open, rows } = fixture();
  expect(() => open()).toThrow(/does not match/);
  expect(() => driver.transaction(() => { create(); throw new Error("cut"); })).toThrow("cut");
  expect(driver.exec("SELECT name FROM sqlite_master").rows).toEqual([]);
  const e = create();
  expect(() => tx(e, db => { db.insert("notes", { org: "a", n: 1 }); throw new Error("abort"); })).toThrow("abort");
  expect(rows()).toEqual([]);
  expect(all(open())).toEqual([]);
});

test("ordinary and root databases cannot open as each other or change identity on restart", () => {
  const { options, create, open, rows, driver } = fixture();
  const e = create();
  tx(e, db => db.insert("notes", { org: "a", n: 1 }));
  const before = rows();
  expect(() => create()).toThrow(/fresh/);
  expect(() => createEngine(options).migrate()).toThrow(/newer/);
  expect(() => rootRangeEngine(options, "org:b", "open")).toThrow(/does not match/);
  const changed = defineSchema({ shards, tables: { notes, extra: defineTable({ org: v.string() }).shard("org", "org") } });
  expect(() => rootRangeEngine({ ...options, schema: changed }, shard, "open")).toThrow(/does not match/);
  expect(() => e.importer.begin({ tables: ["notes"] })).toThrow(/cannot import/);
  expect(() => e.upgrade.queue()).toThrow(/cannot upgrade/);
  expect(rows()).toEqual(before);
  driver.exec(`DROP INDEX "${rootTokenIndex("notes")}"`);
  expect(open).toThrow(/incompatible/);
  for (const tableStorage of ["classic", "compact"] as const) {
    const f = fixture();
    const regular = createEngine({ ...f.options, tableStorage });
    regular.migrate();
    expect(f.create).toThrow(/fresh/);
    expect(f.open).toThrow(/does not match/);
    expect(all(regular)).toEqual([]);
  }
});

test("even closing an import without beginning one cannot create a receipt", () => {
  const { create, driver } = fixture();
  const e = create();
  expect(() => e.importer.close({ plan: "p", number: 1 })).toThrow(/cannot import/);
  expect(driver.exec("SELECT name FROM sqlite_master WHERE name = '_import_loads'").rows).toEqual([]);
});

test("an intact token index cannot hide a missing application column on reopen", () => {
  const { create, driver, open } = fixture();
  create();
  driver.exec("ALTER TABLE notes DROP COLUMN n");
  expect(open).toThrow(/incompatible/);
});

test("a child requires the locator store on reopen", () => {
  const { options, driver } = fixture();
  const child = defineTable({ org: v.string(), note: v.id("notes") }).shard("org", "org").within("notes", "note");
  const nested = defineSchema({ shards, tables: { notes, child } });
  const config = { ...options, schema: nested };
  const id = tx(rootRangeEngine(config, shard, "create"), db => {
    const note = db.insert("notes", { org: "a", n: 1 });
    const child = db.insert("child", { org: "a", note });
    expect(driver.exec("SELECT _token FROM child").rows).toEqual([{ _token: groupToken(note) }]);
    return child;
  });
  expect(id).toBeTruthy();
  driver.exec("DROP TABLE _ember_range_forwards");
  expect(() => rootRangeEngine(config, shard, "open")).toThrow(/incompatible/);
});
