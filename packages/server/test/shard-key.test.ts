// A row of a `.shard()` table is only ever in the shard its key names (#214, docs/design/shard-key.md): every write that the
// engine and the import offer, and what becomes of rows that were misplaced before the rule.
import { describe, expect, test } from "vitest";
import { createEngine, defineSchema, defineShard, defineTable, makeId, mutationGeneric, seededRandom, v, type SchemaDefinition } from "../src/index.ts";
import { misplaced } from "../src/shard-key.ts";
import { fresh } from "./fixtures.ts";

const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    notes: defineTable({ org: v.string(), text: v.string(), n: v.number() }).shard("org", "org").index("by_org", ["org"]),
    free: defineTable({ org: v.string() }),
  },
});
const at = (shard: string | null, s: SchemaDefinition<any, any> = schema) => fresh({ schema: s, shardName: () => shard });
const note = (org: string) => ({ org, text: "t", n: 1 });
/** The error of `f`: its code, and where the row belongs. */
const refusal = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return [(e as { code?: string }).code, (e as { data?: { expected?: string } }).data?.expected];
  }
  return "written";
};

describe("a new row", () => {
  test("goes in the shard of its key, and in no other", () => {
    const org = at("org:a");
    expect(refusal(() => org.insert("notes", note("a")))).toBe("written");
    expect(refusal(() => org.insert("notes", note("b")))).toEqual(["WrongShard", "org:b"]);
    expect(refusal(() => org.insert("notes", note("")))).toEqual(["WrongShard", "org:"]);
    // Another kind, though its key is the same.
    for (const shard of ["global:main", "user:a", "orgs:a", "org"]) expect(refusal(() => at(shard).insert("notes", note("a"))), shard).toEqual(["WrongShard", "org:a"]);
  });

  test("a table without .shard() goes anywhere, and an engine that knows no shard refuses nothing", () => {
    expect(refusal(() => at("org:a").insert("free", { org: "b" }))).toBe("written");
    expect(refusal(() => at("global:main").insert("free", { org: "b" }))).toBe("written");
    expect(refusal(() => at(null).insert("notes", note("b")))).toBe("written");
  });

  test("the message says what to do", () => {
    expect(() => at("org:a").insert("notes", note("b"))).toThrow('notes.org is "b", which belongs in org:b, not in org:a');
    expect(() => at("global:main").insert("notes", note("b"))).toThrow(/declare `shard` on the function that writes it, or take \.shard\(\) off the table/);
  });

  test("a refusal that the handler catches leaves no row, also with an id of the caller's", () => {
    const t = at("org:a");
    const r = t.tx((db) => {
      for (const options of [undefined, { id: makeId("notes", 1_700_000_000_000, () => 0) }]) {
        try {
          db.insert("notes", note("b") as never, options as never);
        } catch {}
      }
      return db.query("notes").collect().length;
    });
    expect(r.value).toBe(0);
    expect(r.changes).toEqual([]);
  });

  test("keys of every type are compared as a function's shard argument is", () => {
    for (const [key, good, bad] of [
      [v.string(), ["a:b", "org:a:b"], "a"],
      [v.number(), [5, "org:5"], 5.5],
      [v.int64(), [9007199254740993n, "org:9007199254740993"], 9007199254740992n],
      [v.boolean(), [true, "org:true"], false],
      [v.union(v.literal("x"), v.literal("y")), ["x", "org:x"], "y"],
    ] as const) {
      const s = defineSchema({ shards: { org: defineShard({ key }) }, tables: { t: defineTable({ k: key }).shard("org", "k") } });
      expect(refusal(() => at(good[1], s).insert("t", { k: good[0] })), good[1]).toBe("written");
      expect(refusal(() => at(good[1], s).insert("t", { k: bad })), good[1]).toEqual(["WrongShard", `org:${bad}`]);
    }
  });
});

describe("a row that is there", () => {
  test("no patch and no replace moves it out", () => {
    const t = at("org:a");
    const id = t.insert("notes", note("a"));
    expect(refusal(() => t.patch(id, { org: "b" }))).toEqual(["WrongShard", "org:b"]);
    expect(refusal(() => t.tx((db) => db.replace(id as never, note("b") as never)))).toEqual(["WrongShard", "org:b"]);
    expect(refusal(() => t.patch(id, { org: "a", n: 2 }))).toBe("written");
    expect(refusal(() => t.tx((db) => db.replace(id as never, { ...note("a"), n: 3 } as never)))).toBe("written");
    expect(t.run((db) => db.get(id as never)).value).toMatchObject({ org: "a", n: 3 });
  });

  test("one from before the rule can be read, changed, repaired and deleted, and not misplaced again", () => {
    const old = at(null);
    const ids = ["b", "b", "b", "b"].map((org) => old.insert("notes", note(org)));
    const engine = createEngine({ schema, driver: old.driver, now: () => 1_700_000_100_000, shardName: () => "org:a" });
    engine.migrate();
    const tx = (fn: (db: any) => unknown) => engine.runMutation(mutationGeneric({ handler: (ctx: any) => fn(ctx.db) }) as never, {}).value;
    expect(refusal(() => tx((db) => db.patch(ids[0], { n: 2 })))).toBe("written");
    expect(refusal(() => tx((db) => db.increment(ids[0], "n", 1)))).toBe("written");
    expect(refusal(() => tx((db) => db.replace(ids[1], { ...note("b"), n: 4 })))).toBe("written");
    expect(refusal(() => tx((db) => db.patch(ids[2], { org: "c" })))).toEqual(["WrongShard", "org:c"]);
    expect(refusal(() => tx((db) => db.patch(ids[2], { org: "a" })))).toBe("written");
    expect(refusal(() => tx((db) => db.patch(ids[2], { org: "b" })))).toEqual(["WrongShard", "org:b"]);
    expect(refusal(() => tx((db) => db.delete(ids[3])))).toBe("written");
    expect(tx((db) => db.query("notes").collect().map((d: any) => [d.org, d.n]))).toEqual([["b", 3], ["b", 4], ["a", 1]]);
  });
});

test("taking .shard() off is the way out for a table that is written elsewhere: no row and no index changes, where the keys have the shard's", () => {
  const t = fresh({ schema, shardName: () => "org:a", compactFormat: 3 });
  t.insert("notes", note("a"));
  const stored = () => t.sql(`SELECT * FROM "notes"`).concat(t.sql(`SELECT name, sql, rootpage FROM sqlite_master WHERE tbl_name = 'notes' ORDER BY name`));
  const before = stored();
  const without = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { notes: defineTable({ org: v.string(), text: v.string(), n: v.number() }).index("by_org", ["org"]), free: defineTable({ org: v.string() }) } });
  const engine = createEngine({ schema: without, driver: t.driver, now: () => 1_700_000_100_000, shardName: () => "org:a" });
  expect(engine.migrate()).toMatchObject({ staged: [] });
  expect(stored()).toEqual(before);
  expect(refusal(() => engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("notes", note("b")) }) as never, {}))).toBe("written");
});

describe("the import", () => {
  const random = seededRandom(1);
  const doc = (org: string) => ({ _id: makeId("notes", 1_700_000_000_000, random), _creationTime: 1_700_000_000_000, ...note(org) });

  test("reports a misplaced document and writes the others; a strict one writes none", () => {
    const { engine, sql } = at("org:a");
    engine.importer.begin({ tables: ["notes"] });
    const docs = [doc("a"), doc("b"), doc("a")];
    expect(() => engine.importer.documents("notes", docs, { strict: true })).toThrow(/1 invalid document\(s\) for notes: notes\.org is "b"/);
    expect(sql(`SELECT count(*) AS n FROM "notes"`)[0]!.n).toBe(0);
    expect(engine.importer.documents("notes", docs)).toEqual({ written: 2, invalid: [{ index: 1, id: docs[1]!._id, message: expect.stringContaining("belongs in org:b, not in org:a") }] });
    expect(sql(`SELECT DISTINCT "org" FROM "notes"`)).toEqual([{ org: "a" }]);
  });
});

test("a row without a key is in no shard, not in the one named \"undefined\"", () => {
  const t = { shard: { name: "org", field: "org" } };
  for (const org of [undefined, null, {}, ["a"], new Uint8Array(1)]) {
    for (const shard of [`org:${String(org)}`, "org:a"]) expect(misplaced("t", t, { org }, shard)?.message, shard).toMatch(/^t\.org holds no shard key/);
    // A stored one can still be changed and repaired.
    expect(misplaced("t", t, { org }, "org:a", { org })).toBeUndefined();
    expect(misplaced("t", t, { org: "a" }, "org:a", { org })).toBeUndefined();
  }
});

test("an .e2ee() table: the key is in clear, and checked", () => {
  const s = defineSchema({
    shards: { org: defineShard({ key: v.string() }) },
    tables: { secrets: defineTable({ org: v.string(), body: v.string() }).e2ee({ mode: "optional", scope: "org", fields: ["body"] }).shard("org", "org") },
  });
  const t = at("org:a", s);
  expect(refusal(() => t.insert("secrets", { org: "a", body: "x" }))).toBe("written");
  expect(refusal(() => t.insert("secrets", { org: "b", body: "x" }))).toEqual(["WrongShard", "org:b"]);
});

test("a shard field on a nested path", () => {
  const t = { shard: { name: "org", field: "in.org" } };
  expect(misplaced("t", t, { in: { org: "a" } }, "org:a")).toBeUndefined();
  expect(misplaced("t", t, { in: { org: "b" } }, "org:a")?.data).toEqual({ table: "t", field: "in.org", expected: "org:b", shard: "org:a" });
  // A stored one keeps its value.
  expect(misplaced("t", t, { in: { org: "b" } }, "org:a", { in: { org: "b" } })).toBeUndefined();
  expect(misplaced("t", t, { in: { org: "c" } }, "org:a", { in: { org: "b" } })?.data.expected).toBe("org:c");
});
