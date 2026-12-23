// Fields with several types in a union table (#245, docs/design/union-tables.md "Fields with several types"): the
// merged field is the union of the variants' types, writes stay checked per variant, and what cannot keep its
// guarantees (a shard key, a `v.file()` where another variant has text) is refused by name. The planner never lets a
// change of types read stored bytes as something else.

import { describe, expect, test } from "vitest";
import type { GenericValidator } from "@freecorps/ember-values";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, defineSchema, defineShard, defineTable, FileStore, mergeVariants, mutationGeneric, v, type Doc, type EmberError, type GenericTables, type SchemaDefinition } from "../src/index.ts";
import { fileRefsMayDiffer, textReadAsFile } from "../src/files.ts";
import { prepareLocalDatabase } from "../src/local.ts";
import { addFile, fresh, schema } from "./fixtures.ts";

type Fields = Record<string, GenericValidator>;
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return `${(e as EmberError).code}: ${(e as Error).message}`;
  }
  return "ok";
};
const users = defineTable({ name: v.string() });
const teams = defineTable({ name: v.string() });
/** `t` is a union of one variant per entry, told apart by `kind` ("v0", "v1", ...). */
const tagged = (...variants: Fields[]) => v.union(...(variants.map((f, i) => v.object({ kind: v.literal(`v${i}`), ...f })) as unknown as [GenericValidator, ...GenericValidator[]]));
const schemaOf = (...variants: Fields[]): SchemaDefinition<any, any> => defineSchema({ tables: { users, teams, t: defineTable(tagged(...variants) as any) } });
const merged = (...variants: Fields[]) => mergeVariants("t", variants.map((f) => v.object(f).shape) as any).fields;

const FILE = "_storage_01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("fields with several types: the merged field", () => {
  test("the distinct types, unions flattened, in order of first appearance; optional as before", () => {
    const f = merged({ x: v.string(), n: v.nullable(v.number()) }, { x: v.union(v.number(), v.string()), n: v.int64() }, { x: v.string().max(3) });
    expect(f.x).toEqual({ shape: { kind: "union", members: [{ kind: "string" }, { kind: "number" }] }, optional: false });
    expect(f.n).toEqual({ shape: { kind: "union", members: [{ kind: "number" }, { kind: "null" }, { kind: "int64" }] }, optional: true });
    // A literal beside its own type stays a member: nothing is widened away.
    expect(merged({ x: v.literal("a") }, { x: v.string() }, { x: v.literal("b") }).x!.shape).toEqual({
      kind: "union",
      members: [{ kind: "literal", value: "a" }, { kind: "string" }, { kind: "literal", value: "b" }],
    });
  });

  test("schemas accepted before keep their manifest and hash byte for byte: no deployed app migrates on upgrade", () => {
    // Recorded on main before this change (3c10ae9f): fixtures.ts's schema, files in every place, and a union table
    // with each way fields merged then (same type, same storage, literal sets).
    const files = defineSchema({
      tables: {
        posts: defineTable({
          title: v.string(),
          cover: v.optional(v.file()),
          gallery: v.optional(v.array(v.file())),
          meta: v.optional(v.object({ avatar: v.union(v.file(), v.null()), link: v.union(v.file(), v.string()) })),
        }),
      },
    });
    const click = v.object({ kind: v.literal("click"), page: v.string(), at: v.nullable(v.number()), tag: v.union(v.literal("a"), v.literal("b")) });
    const view = v.object({ kind: v.literal("view"), page: v.string().max(9), ref: v.optional(v.id("users")), tag: v.literal("c") });
    const union = defineSchema({ tables: { users, events: defineTable(v.union(click, view)).index("by_page", ["page"]) } });
    expect([schema, files, union].map((s) => s.manifest.hash)).toEqual([
      "f6fbf29c2cc082d270b3b4f90ed461d0864603d95b26cc5b81349cb82586bdbe",
      "00269a9a041b39b870ac78a538152178515d6de316e3b64e65fb6da1262e1949",
      "4295c532e6deec87746d21570f43487321dbea676c18c9ec2dec1c109a15ad73",
    ]);
  });

  test(".shard() on a field with several types is refused by name, also when the shard key is that union", () => {
    const shards = { org: defineShard({ key: v.union(v.string(), v.id("users")) }) };
    const table = (a: GenericValidator, b: GenericValidator) => defineSchema({ shards, tables: { users, t: defineTable(v.union(v.object({ org: a, a: v.number() }), v.object({ org: b, b: v.number() })) as any).shard("org", "org" as never) } } as any);
    expect(() => table(v.string(), v.id("users"))).toThrow("Table t: shard field org has one type in variant 0 and another in variant 1 (a shard key has one type: give it the same validator in every variant)");
    expect(() => table(v.union(v.string(), v.id("users")), v.union(v.string(), v.id("users")))).not.toThrow();
    // Literal sets merged into the key before, and still do.
    const lits = { org: defineShard({ key: v.union(v.literal("a"), v.literal("b")) }) };
    expect(() => defineSchema({ shards: lits, tables: { t: defineTable(v.union(v.object({ org: v.literal("a") }), v.object({ org: v.literal("b") }))).shard("org", "org") } })).not.toThrow();
  });

  test("index kinds that need one type refuse the field by name", () => {
    const table = () => defineTable(v.union(v.object({ x: v.string() }), v.object({ x: v.number() })));
    expect(() => defineSchema({ tables: { t: table().searchIndex("s", { searchField: "x" }) } })).toThrow(/\bx\b/);
    expect(() => defineSchema({ tables: { t: table().index("by_x", ["x"]) } })).not.toThrow();
  });
});

describe("fields with several types: writes, reads and indexes", () => {
  test("each variant takes its own type only; values read back as written, int64 and bytes included", () => {
    const e = fresh({ schema: schemaOf({ x: v.string() }, { x: v.number() }, { x: v.int64() }, { x: v.bytes() }, { x: v.object({ a: v.number() }) }) });
    const values: unknown[] = ["7", 7, 7n, Uint8Array.of(7), { a: 7 }];
    values.forEach((x, i) =>
      values.forEach((_, k) => {
        expect(code(() => e.insert("t", { kind: `v${k}`, x })), `${i} in v${k}`).toMatch(i === k ? /^ok$/ : /^ValidationError/);
      }),
    );
    expect((e.run((db) => db.query("t").collect()).value as Doc[]).map((d) => d.x)).toEqual(values);
    // A patch is checked against the whole document's variant too.
    const id = (e.run((db) => db.query("t").first()).value as Doc)._id;
    expect(code(() => e.patch(id, { x: 7 }))).toMatch(/^ValidationError/);
    expect(code(() => e.patch(id, { kind: "v1", x: 7 }))).toBe("ok");
  });

  test("ids of different tables: each variant checks its own table", () => {
    const e = fresh({ schema: schemaOf({ owner: v.id("users") }, { owner: v.id("teams") }) });
    const user = e.insert("users", { name: "u" });
    const team = e.insert("teams", { name: "t" });
    expect(code(() => e.insert("t", { kind: "v0", owner: user }))).toBe("ok");
    expect(code(() => e.insert("t", { kind: "v1", owner: team }))).toBe("ok");
    expect(code(() => e.insert("t", { kind: "v0", owner: team }))).toMatch(/^ValidationError/);
    expect(code(() => e.insert("t", { kind: "v1", owner: user }))).toMatch(/^ValidationError/);
    expect(e.sql(`SELECT typeof("owner") AS x FROM t`).map((r) => r.x)).toEqual(["text", "text"]);
  });

  test("an index tells the types apart: a point lookup finds its own type, a scan follows Convex's order", () => {
    const base = tagged({ x: v.string() }, { x: v.number() }, { x: v.int64() }, {});
    const e = fresh({ schema: defineSchema({ tables: { t: defineTable(base as any).index("by_x", ["x"] as any) } }) });
    e.insert("t", { kind: "v0", x: "7" });
    e.insert("t", { kind: "v1", x: 7 });
    e.insert("t", { kind: "v2", x: 7n });
    e.insert("t", { kind: "v3" });
    const at = (x: unknown) => (e.run((db) => db.query("t").withIndex("by_x", (q: any) => q.eq("x", x)).collect()).value as Doc[]).map((d) => d.kind);
    expect([at("7"), at(7), at(7n), at(undefined)]).toEqual([["v0"], ["v1"], ["v2"], ["v3"]]);
    expect((e.run((db) => db.query("t").withIndex("by_x").collect()).value as Doc[]).map((d) => d.kind)).toEqual(["v3", "v2", "v1", "v0"]);
  });
});

describe("fields with several types: v.file()", () => {
  const cases: Array<[string, GenericValidator, GenericValidator, string | null]> = [
    ["a string", v.file(), v.string(), "x"],
    ["an id", v.file(), v.id("users"), "x"],
    ["any", v.file(), v.any(), "x"],
    ["a literal shaped like a storage id", v.file(), v.literal(FILE), "x"],
    ["a string in an array", v.array(v.file()), v.array(v.string()), "x[]"],
    ["a string in an object", v.object({ a: v.object({ src: v.file() }) }), v.object({ a: v.object({ src: v.string() }) }), "x.a.src"],
    ["a record over an object's key", v.record(v.file()), v.object({ src: v.string() }), "x.src"],
    ["two records", v.record(v.file()), v.record(v.string()), "x.*"],
    ["another literal", v.file(), v.literal("none"), null],
    ["a number", v.file(), v.number(), null],
    ["null", v.file(), v.null(), null],
    ["text at another key", v.object({ src: v.file() }), v.object({ url: v.string() }), null],
    ["text at another depth", v.array(v.file()), v.string(), null],
    ["text the variant counts itself", v.union(v.file(), v.string()), v.file(), null],
    ["any the variant counts itself", v.union(v.file(), v.any()), v.file(), null],
    ["any that holds one deeper", v.object({ src: v.file() }), v.union(v.file(), v.any()), "x"],
  ];
  for (const [name, file, other, path] of cases) {
    test(`beside ${name}: ${path === null ? "allowed" : `refused at ${path}`}`, () => {
      for (const swap of [false, true]) {
        const got = code(() => schemaOf({ x: swap ? other : file }, { x: swap ? file : other }));
        if (path === null) expect(got).toBe("ok");
        else expect(got).toContain(`Table t: ${path} is a v.file() in variant ${swap ? 1 : 0} and text in variant ${swap ? 0 : 1}.`);
      }
    });
  }

  test("a third variant with the first one's type is not in conflict with it", () => {
    // In conflict with itself, were it compared: its `any` may hold text where its object has a file.
    const loose = v.union(v.file(), v.any(), v.object({ src: v.file() }));
    expect(code(() => schemaOf({ x: v.array(v.file()) }, { x: v.number() }, { x: v.array(v.file()) }))).toBe("ok");
    expect(textReadAsFile(loose.shape, loose.shape)).toBe("");
    expect(code(() => schemaOf({ x: loose }, { x: loose }))).toBe("ok");
  });

  test("references are counted for the variant that has them, through insert, patch and delete", () => {
    const driver = createNodeSqliteDriver();
    const e = createEngine({ schema: schemaOf({ x: v.file() }, { x: v.number() }, { x: v.object({ src: v.file() }) }), driver, storage: { shard: () => "org:a", signer: null } });
    e.migrate();
    const store = FileStore.ofDriver(driver, { shard: () => "org:a" });
    const file = addFile(driver);
    const run = <T>(f: (db: any) => T): T => e.runMutation(mutationGeneric((ctx) => f(ctx.db) as any) as any).value as T;
    const refs = () => store.get(file)!.refcount;
    const a = run((db) => db.insert("t", { kind: "v0", x: file }));
    const b = run((db) => db.insert("t", { kind: "v2", x: { src: file } }));
    run((db) => db.insert("t", { kind: "v1", x: 1 }));
    expect(refs()).toBe(2);
    run((db) => db.replace(a, { kind: "v1", x: 2 }));
    expect(refs()).toBe(1);
    run((db) => db.delete(b));
    expect(refs()).toBe(0);
    expect(code(() => run((db) => db.insert("t", { kind: "v0", x: "_storage_01ARZ3NDEKTSV4RRFFQ69G5FAZ" })))).toMatch(/^FileNotFound/);
  });
});

describe("fields with several types: the migration planner", () => {
  function shard(schema: SchemaDefinition<any, any>) {
    const driver = createNodeSqliteDriver();
    const open = (s: SchemaDefinition<any, any>) => createEngine({ schema: s, driver, storage: { shard: () => "org:a", signer: null } });
    open(schema).migrate();
    let now = schema;
    const run = <T>(f: (db: any) => T): T => open(now).runMutation(mutationGeneric((ctx) => f(ctx.db) as any) as any).value as T;
    return {
      driver,
      run,
      insert: (table: string, d: Record<string, unknown>) => run((db) => db.insert(table, d)) as string,
      all: () => run((db) => db.query("t").collect().map(({ _id, _creationTime, ...d }: any) => d)) as unknown[],
      migrate: (s: SchemaDefinition<any, any>) => {
        const r = code(() => open(s).migrate());
        if (r === "ok") now = s;
        return r;
      },
    };
  }

  test("a variant with another type in the same storage: applied with data, the old values read as before", () => {
    const s = shard(schemaOf({ owner: v.id("users"), any: v.optional(v.array(v.string())) }));
    const user = s.insert("users", { name: "u" });
    const team = s.insert("teams", { name: "t" });
    const doc = { kind: "v0", owner: user, any: ["7"] };
    s.insert("t", doc);
    const wider = schemaOf({ owner: v.id("users"), any: v.optional(v.array(v.string())) }, { owner: v.id("teams"), any: v.int64() });
    expect(s.migrate(wider)).toBe("ok");
    s.insert("t", { kind: "v1", owner: team, any: 7n });
    expect(s.all()).toEqual([doc, { kind: "v1", owner: team, any: 7n }]);
    // Removed again: refused while a document of it is stored, then applied (the field narrows in place).
    const narrow = schemaOf({ owner: v.id("users"), any: v.optional(v.array(v.string())) });
    expect(s.migrate(narrow)).toMatch(/^MigrationRefused: .*1 document\(s\) match none of the new ones/s);
    s.run((db) => db.query("t").collect().filter((d: any) => d.kind === "v1").forEach((d: any) => db.delete(d._id)));
    expect(s.migrate(narrow)).toBe("ok");
    expect(s.all()).toEqual([doc]);
  });

  test("a variant that moves the field's storage: refused with the count and the way around, both ways", () => {
    const one = schemaOf({ x: v.optional(v.string()) });
    const two = schemaOf({ x: v.optional(v.string()) }, { x: v.number() });
    const s = shard(one);
    s.insert("t", { kind: "v0", x: "7" });
    s.insert("t", { kind: "v0", x: "8" });
    s.insert("t", { kind: "v0" });
    expect(s.migrate(two)).toMatch(
      /field x gains a type and moves from a text column to JSON; 2 document\(s\) hold it and the table has data \(a storage move is refused while it has any document\): give the field another name in the variant that brings the new type/,
    );
    expect(s.all()).toHaveLength(3);
    // The way around.
    expect(s.migrate(schemaOf({ x: v.optional(v.string()) }, { y: v.number() }))).toBe("ok");

    const back = shard(two);
    back.insert("t", { kind: "v0", x: "7" });
    expect(back.migrate(one)).toMatch(/field x loses a type and moves from JSON to a text column; 1 document\(s\) hold it .*keep the other type in one of the remaining variants/);
    expect(back.migrate(schemaOf({ x: v.optional(v.union(v.string(), v.number())) }))).toBe("ok");
    // Without data there is nothing to move.
    expect(shard(one).migrate(two)).toBe("ok");
    expect(shard(two).migrate(one)).toBe("ok");
  });

  test("a type swapped for another is still a type change, never a row check", () => {
    const s = shard(schemaOf({ x: v.id("users") }, { x: v.id("teams") }));
    s.insert("t", { kind: "v0", x: s.insert("users", { name: "u" }) });
    // One variant's ids swapped for text while the other keeps its own: the merged type neither widens nor narrows.
    expect(s.migrate(schemaOf({ x: v.id("users") }, { x: v.string() }))).toMatch(/field x changes type; the table has data/);
    const t = shard(schemaOf({ x: v.string() }));
    t.insert("t", { kind: "v0", x: "hello" });
    expect(t.migrate(schemaOf({ x: v.id("users") }))).toMatch(/field x changes type; the table has data/);
  });

  // Object tables had this hole: the widening was a noop, and the text then released a reference it had never added.
  for (const union of [false, true]) {
    const of = (x: GenericValidator) => {
      const fields = { x, cover: v.optional(v.file()) };
      return union ? schemaOf(fields) : defineSchema({ tables: { users, teams, t: defineTable({ kind: v.literal("v0"), ...fields } as any) } });
    };
    const where = union ? "union" : "object";

    test(`text that would read as a file reference: refused with a count, the file keeps its references (${where} table)`, () => {
      const both = of(v.union(v.string(), v.file()));
      const s = shard(of(v.string()));
      const file = addFile(s.driver);
      const refs = () => FileStore.ofDriver(s.driver, { shard: () => "org:a" }).get(file)!.refcount;
      s.insert("t", { kind: "v0", x: "hello", cover: file });
      const text = s.insert("t", { kind: "v0", x: file });
      expect(refs()).toBe(1);
      const refused = s.migrate(both);
      s.run((db) => db.delete(text));
      // Accepted, the widening made this delete release the other document's reference: its file was then collected.
      expect(refs()).toBe(1);
      expect(refused).toMatch(/^MigrationRefused: .*1 document\(s\) hold text in x that is a v\.file\(\) reference with one of the two types and not with the other/s);
      expect(refused).not.toContain(file);
      // No such text left: applied, and the new references count.
      expect(s.migrate(both)).toBe("ok");
      s.insert("t", { kind: "v0", x: file });
      expect(refs()).toBe(2);
    });

    test(`references that would stop being counted: refused with a count (${where} table)`, () => {
      const s = shard(of(v.array(v.file())));
      const file = addFile(s.driver);
      s.insert("t", { kind: "v0", x: [] });
      const id = s.insert("t", { kind: "v0", x: [file] });
      // Accepted, the reference would never be released: the file would stay forever.
      expect(s.migrate(of(v.any()))).toMatch(/1 document\(s\) hold text in x that is a v\.file\(\) reference/);
      s.run((db) => db.delete(id));
      expect(FileStore.ofDriver(s.driver, { shard: () => "org:a" }).get(file)!.refcount).toBe(0);
      expect(s.migrate(of(v.any()))).toBe("ok");
    });
  }

  // No new file position, but a member that counts two of them at once: `collectFiles` takes the most any member counts.
  test("a member that counts more references of the same value: refused with a count", () => {
    const [a, b, c] = ([["file", "string"], ["string", "file"], ["file", "file"]] as const).map(([p, q], i) => v.object({ k: v.literal("abc"[i]!), p: v[p](), q: v[q]() }));
    const of = (...m: GenericValidator[]) => defineSchema({ tables: { users, teams, t: defineTable({ x: v.union(...(m as [GenericValidator])) } as any) } });
    const s = shard(of(a!, b!));
    const file = addFile(s.driver);
    const refs = () => FileStore.ofDriver(s.driver, { shard: () => "org:a" }).get(file)!.refcount;
    const twice = s.insert("t", { x: { k: "a", p: file, q: file } });
    s.insert("t", { x: { k: "a", p: file, q: "text" } });
    expect(refs()).toBe(2);
    const refused = s.migrate(of(a!, b!, c!));
    s.run((db) => db.delete(twice));
    // Accepted, the delete released both of the first document's positions: the second one's file was then collected.
    expect(refs()).toBe(1);
    expect(refused).toMatch(/^MigrationRefused: .*1 document\(s\) hold text in x that is a v\.file\(\) reference/s);
    expect(s.migrate(of(a!, b!, c!))).toBe("ok");
  });

  const pair = (p: GenericValidator, q: GenericValidator) => v.object({ p, q });
  const reads: Array<[string, GenericValidator, GenericValidator, boolean]> = [
    ["a file field beside the one there is", v.object({ f: v.file() }), v.object({ f: v.file(), thumb: v.optional(v.file()) }), false],
    ["a field that is no file", v.array(v.object({ f: v.file() })), v.array(v.object({ f: v.file(), name: v.optional(v.string()) })), false],
    ["null beside a file", v.file(), v.nullable(v.file()), false],
    ["a member with its own file position", v.object({ f: v.file() }), v.union(v.object({ f: v.file() }), v.object({ g: v.file() })), false],
    ["a member that repeats a position", v.union(pair(v.file(), v.string()), pair(v.string(), v.file())), v.union(pair(v.string(), v.file()), pair(v.file(), v.string()), v.object({ p: v.file() })), false],
    ["a record over the object's file", v.object({ f: v.file() }), v.union(v.object({ f: v.file() }), v.record(v.file())), true],
    ["text that becomes a file or text", v.string(), v.union(v.string(), v.file()), true],
    ["a number that becomes a file or a number", v.number(), v.union(v.number(), v.file()), false],
    ["a union that becomes a plain file", v.nullable(v.file()), v.file(), true],
    ["a file under any", v.array(v.file()), v.any(), true],
    ["any beside a file", v.any(), v.union(v.file(), v.any()), true],
  ];
  for (const [name, from, to, differ] of reads) test(`the documents are compared only when they may differ: ${name}: ${differ}`, () => expect(fileRefsMayDiffer(from.shape, to.shape)).toBe(differ));

  test("a table removed with its data kept, then added back with a type that reads more references: refused", () => {
    const of = (x?: GenericValidator) => defineSchema({ tables: (x ? { users, teams, t: defineTable({ x, cover: v.optional(v.file()) }) } : { users, teams }) as GenericTables });
    const s = shard(of(v.string()));
    const file = addFile(s.driver);
    s.insert("t", { x: "hello", cover: file });
    s.insert("t", { x: file });
    const kept = () => Object.keys(JSON.parse(String(s.driver.exec(`SELECT value FROM "_ember_meta" WHERE key = 'dropped_tables'`).rows[0]?.value ?? "null")) ?? {});
    expect(kept()).toEqual([]);
    expect(s.migrate(of())).toBe("ok");
    expect(kept()).toEqual(["t"]);
    // Still known after a deploy that does not bring it back.
    expect(s.migrate(defineSchema({ tables: { users } }))).toBe("ok");
    expect(kept()).toEqual(["t", "teams"]);
    expect(s.migrate(of(v.union(v.string(), v.file())))).toMatch(/1 document\(s\) hold text in x that is a v\.file\(\) reference/);
    expect(s.migrate(of(v.string()))).toBe("ok");
    expect(kept()).toEqual([]);
    expect(FileStore.ofDriver(s.driver, { shard: () => "org:a" }).get(file)!.refcount).toBe(1);
  });

  test("a local replica counts no references: it is not emptied for what a change does to them", () => {
    const of = (x: GenericValidator) => defineSchema({ tables: { users, teams, t: defineTable({ x } as any) } });
    const s = shard(of(v.string()));
    s.insert("t", { x: FILE });
    const next = of(v.union(v.string(), v.file()));
    expect(createEngine({ schema: next, driver: s.driver }).planMigration().ok).toBe(false);
    expect(prepareLocalDatabase(s.driver, next)).toEqual({ reset: false });
    expect(s.driver.exec(`SELECT "x" FROM "t"`).rows).toEqual([{ x: FILE }]);
  });

  test("past the columns' cap a field is in JSON whatever its type: it changes in place, both ways", () => {
    const many = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`c${i}`, v.string()]));
    const values = Object.fromEntries(Object.keys(many).map((k) => [k, "a"]));
    const [one, two] = [schemaOf({ ...many, x: v.optional(v.string()) }), schemaOf({ ...many, x: v.optional(v.string()) }, { ...many, x: v.number() })];
    const s = shard(one);
    s.insert("t", { kind: "v0", ...values, x: "7" });
    expect(s.migrate(two)).toBe("ok");
    s.insert("t", { kind: "v1", ...values, x: 7 });
    expect(s.all().map((d: any) => d.x)).toEqual(["7", 7]);
    expect(s.migrate(one)).toMatch(/1 document\(s\) match none of the new ones/);
    s.run((db) => db.query("t").collect().filter((d: any) => d.kind === "v1").forEach((d: any) => db.delete(d._id)));
    expect(s.migrate(one)).toBe("ok");
    expect(s.all().map((d: any) => d.x)).toEqual(["7"]);
  });

  test("v.file() removed from a union: a type change on an object table, checked by the documents on a union table", () => {
    const [both, text] = [v.union(v.string(), v.file()), v.string()];
    const object = (x: GenericValidator) => defineSchema({ tables: { users, teams, t: defineTable({ kind: v.literal("v0"), x } as any) } });
    const o = shard(object(both));
    o.insert("t", { kind: "v0", x: "hello" });
    expect(o.migrate(object(text))).toMatch(/field x changes type; the table has data/);
    const u = shard(schemaOf({ x: both }));
    u.insert("t", { kind: "v0", x: "hello" });
    expect(u.migrate(schemaOf({ x: text }))).toBe("ok");
    const held = shard(schemaOf({ x: both }));
    held.insert("t", { kind: "v0", x: addFile(held.driver) });
    expect(held.migrate(schemaOf({ x: text }))).toMatch(/1 document\(s\) hold text in x that is a v\.file\(\) reference/);
  });

  test("a .replicated() table: the copy is emptied for a resync, the source's own rows are refused", () => {
    const of = (...variants: Fields[]) => defineSchema({ tables: { users, teams, t: (defineTable(tagged(...variants) as any) as any).replicated() } });
    const plan = (shardName: string, next: SchemaDefinition<any, any>, x = "7") => {
      const driver = createNodeSqliteDriver();
      const at = (s: SchemaDefinition<any, any>) => createEngine({ schema: s, driver, shardName: () => shardName });
      const old = at(of({ x: v.string() }));
      old.migrate();
      // A copy's rows come from the source: written here as the applier writes them, below the engine's checks.
      if (shardName === "global:main") old.runMutation(mutationGeneric((ctx) => ctx.db.insert("t", { kind: "v0", x } as any)) as any);
      else driver.exec(`INSERT INTO "t" ("_id", "_creationTime", "kind", "x") VALUES ('t_01J00000000000000000000000', 1, 'v0', ?)`, x);
      return at(next).planMigration().steps.filter((x) => x.op === "rebuildTable" || x.op === "refuse");
    };
    const moved = of({ x: v.string() }, { x: v.number() });
    expect(plan("org:a", moved)).toEqual([expect.objectContaining({ op: "rebuildTable", table: "t", reason: "field x gains a type and moves from a text column to JSON" })]);
    expect(plan("global:main", moved)).toEqual([expect.objectContaining({ op: "refuse", table: "t", field: "x" })]);
    // Text that would read as a file reference: the same split.
    const files = of({ x: v.union(v.string(), v.file()) });
    for (const at of ["org:a", "global:main"]) expect(plan(at, files)).toEqual([]);
    expect(plan("org:a", files, FILE)).toEqual([expect.objectContaining({ op: "rebuildTable", table: "t", reason: expect.stringContaining("the file references of x may read differently") })]);
    expect(plan("global:main", files, FILE)).toEqual([expect.objectContaining({ op: "refuse", table: "t", field: "x" })]);
  });

  test("the file reference check is bounded: past 100,000 documents it refuses without reading them", () => {
    const table = (x: GenericValidator) => defineSchema({ tables: { users, teams, t: defineTable({ x } as any) } });
    const s = shard(table(v.string()));
    for (let n = 0; n < 100_000; n += 5_000) s.run((db) => { for (let i = 0; i < 5_000; i++) db.insert("t", { x: "a" }); });
    expect(createEngine({ schema: table(v.union(v.string(), v.file())), driver: s.driver }).planMigration().steps.filter((x) => x.op === "refuse")).toEqual([]);
    s.insert("t", { x: "a" });
    expect(s.migrate(table(v.union(v.string(), v.file())))).toMatch(/the file references of x may read differently with the new type and the table has more than 100000 documents, too many to check/);
  });
});
