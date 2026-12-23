// Union document tables (#245, docs/design/union-tables.md): `defineTable(v.union(v.object(A), v.object(B)))`. The
// manifest (merged document + variants), writes checked against the union on every path (engine, local optimistic
// mutations, import), indexes on shared fields and sparse ones on a variant's fields, and the migration planner.

import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  checkImportDoc,
  compileSchema,
  createEngine,
  defineSchema,
  defineShard,
  defineTable,
  documentsIn,
  localSchema,
  mergeVariants,
  mutationGeneric,
  overlayReader,
  preflightMigration,
  prepareLocalDatabase,
  runLocalMutation,
  sqlLocalReader,
  sqlReplicaWriter,
  v,
  type Doc,
  type EmberError,
  type SchemaDefinition,
} from "../src/index.ts";
import { fresh } from "./fixtures.ts";

const click = v.object({ kind: v.literal("click"), page: v.string(), x: v.number(), y: v.number() });
const view = v.object({ kind: v.literal("view"), page: v.string(), durationMs: v.number(), referrer: v.optional(v.string()) });
const scroll = v.object({ kind: v.literal("scroll"), page: v.string(), depth: v.number() });

const events = (...variants: Parameters<typeof v.union>) =>
  defineTable(v.union(...variants))
    // A shared field: every variant declares `page`.
    .index("by_page", ["page"])
    // A field of one variant only: sparse (documents of the other variants are not in it).
    .index("by_x", ["x"], { sparse: true });

const schema2 = defineSchema({ tables: { events: events(click, view) } });
const schema3 = defineSchema({ tables: { events: events(click, view, scroll) } });

const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return `${(e as EmberError).code}: ${(e as Error).message}`;
  }
  return "ok";
};

describe("union table: schema and manifest", () => {
  test("the merged document (shared fields required, the others optional, literals merged) and the variants", () => {
    const t = schema2.manifest.tables.events!;
    expect(t.variants).toEqual([click.shape, view.shape]);
    expect(t.document).toEqual({
      kind: "object",
      fields: {
        kind: { shape: { kind: "union", members: [{ kind: "literal", value: "click" }, { kind: "literal", value: "view" }] }, optional: false },
        page: { shape: { kind: "string" }, optional: false },
        x: { shape: { kind: "number" }, optional: true },
        y: { shape: { kind: "number" }, optional: true },
        durationMs: { shape: { kind: "number" }, optional: true },
        referrer: { shape: { kind: "string" }, optional: true },
      },
    });
    // Columns come from the merged document, as for any table: a column per scalar field.
    const ddl = compileSchema(schema2.manifest, schema2.indexKinds).join("\n");
    expect(ddl).toMatch(/CREATE TABLE "events" \([^)]*"kind" TEXT, "page" TEXT, "x" REAL, "y" REAL, "durationMs" REAL, "referrer" TEXT/);
    expect(ddl).toContain(`CREATE INDEX "events__by_x" ON "events" ("_k_by_x") WHERE "_k_by_x" IS NOT NULL`);
  });

  test("an object table's manifest is unchanged (no variants key, same hash as before)", () => {
    const a = defineSchema({ tables: { t: defineTable({ a: v.string() }) } });
    const b = defineSchema({ tables: { t: defineTable(v.object({ a: v.string() })) } });
    expect(a.manifest.tables.t).not.toHaveProperty("variants");
    expect(b.manifest.hash).toBe(a.manifest.hash);
    // A one-member union is a union table all the same (its writes are its variant's).
    expect(defineSchema({ tables: { t: defineTable(v.union(v.object({ a: v.string() }))) } }).manifest.tables.t!.variants).toHaveLength(1);
  });

  test("nested unions are flattened; refinements merge to their storage shape", () => {
    const s = defineSchema({ tables: { t: defineTable(v.union(click, v.union(view, scroll))) } });
    expect(s.manifest.tables.t!.variants).toHaveLength(3);
    const merged = mergeVariants("t", [v.object({ e: v.string().email() }).shape, v.object({ e: v.string() }).shape] as any);
    expect(merged.fields.e).toEqual({ shape: { kind: "string" }, optional: false });
  });

  test("refused: a file where another variant has text, a non-object member, an optional union, .e2ee()", () => {
    expect(() => defineSchema({ tables: { t: defineTable(v.union(v.object({ a: v.string() }), v.object({ a: v.file() }))) } })).toThrow(
      /Table t: a is a v\.file\(\) in variant 1 and text in variant 0/,
    );
    expect(() => defineTable(v.union(v.object({ a: v.string() }), v.string()) as any)).toThrow(/members must be v.object\(\) \(got string\)/);
    expect(() => defineTable(v.optional(v.union(click, view)) as any)).toThrow(/a union table is required/);
    expect(() => defineTable(v.string() as any)).toThrow(/union of v.object\(\)/);
    expect(() => defineSchema({ tables: { t: defineTable(v.union(click, view)).e2ee({ fields: ["page"] } as any) } })).toThrow(/\.e2ee\(\) is not supported on a union table/);
    // A shard field must be required in every variant (it is then required in the merged document).
    const org = { org: defineShard({ key: v.string() }) };
    expect(() => defineSchema({ shards: org, tables: { t: defineTable(v.union(v.object({ org: v.string(), a: v.number() }), v.object({ b: v.number() }))).shard("org", "org" as never) } })).toThrow(/shard field org must be required/);
    expect(() => defineSchema({ shards: org, tables: { t: defineTable(v.union(v.object({ org: v.string(), a: v.number() }), v.object({ org: v.string() }))).shard("org", "org") } })).not.toThrow();
    // Any field of any variant is indexable, sparse or not (a full index holds the other variants under an absent key).
    expect(() => defineSchema({ tables: { t: defineTable(v.union(click, view)).index("by_kind_page", ["kind", "page", "_creationTime"]).index("by_y", ["y"]) } })).not.toThrow();
  });
});

describe("union table: writes", () => {
  test("both variants insert; a mixed document is refused, by insert, patch and replace", () => {
    const e = fresh({ schema: schema2 });
    const c = e.insert("events", { kind: "click", page: "/", x: 1, y: 2 });
    const w = e.insert("events", { kind: "view", page: "/a", durationMs: 30 });
    expect(e.run((db) => db.get(c as any)).value).toMatchObject({ kind: "click", page: "/", x: 1, y: 2 });
    expect(e.run((db) => db.get(w as any)).value).toMatchObject({ kind: "view", page: "/a", durationMs: 30 });
    // Every field of the merged document, but no variant: a click with a view's field and without its own.
    expect(code(() => e.insert("events", { kind: "click", page: "/", durationMs: 3 }))).toMatch(/^ValidationError: Document for events is invalid/);
    expect(code(() => e.insert("events", { kind: "view", page: "/", durationMs: 3, x: 1 }))).toMatch(/^ValidationError/);
    expect(code(() => e.insert("events", { kind: "scroll", page: "/", depth: 1 }))).toMatch(/^ValidationError/);
    // A patch that would turn a click into a click/view mix; a replace into a valid other variant is fine.
    expect(code(() => e.patch(c, { durationMs: 1 }))).toMatch(/^ValidationError/);
    expect(code(() => e.patch(c, { kind: "view" }))).toMatch(/^ValidationError/);
    expect(code(() => e.tx((db) => db.replace(c as any, { kind: "view", page: "/", durationMs: 2 } as any)))).toBe("ok");
    expect(code(() => e.patch(w, { referrer: "r" }))).toBe("ok");
    expect(e.sql(`SELECT count(*) AS n FROM events`)[0]!.n).toBe(2);
  });

  test("a client's optimistic mutation (runLocalMutation) and an import are checked against the variants too", () => {
    const ls = localSchema(schema2.manifest);
    const local = createNodeSqliteDriver();
    prepareLocalDatabase(local, ls);
    const reader = overlayReader(sqlLocalReader(local, ls), ls);
    const run = (doc: Record<string, unknown>) =>
      code(() => runLocalMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("events", doc) }) as any, {}, { schema: ls, reader }));
    expect(run({ kind: "click", page: "/", x: 1, y: 1 })).toBe("ok");
    expect(run({ kind: "click", page: "/", durationMs: 1 })).toMatch(/^ValidationError/);

    const t = schema2.manifest.tables.events!;
    const o = { tableOfId: () => "events", documentSize: 1 << 20 };
    const id = "evt_01J00000000000000000000000";
    expect(typeof checkImportDoc("events", t, { _id: id, _creationTime: 1, kind: "view", page: "/", durationMs: 1 }, o)).toBe("object");
    expect(checkImportDoc("events", t, { _id: id, _creationTime: 1, kind: "view", page: "/", x: 1 }, o)).toMatch(/./);
  });
});

describe("union table: indexes and reads", () => {
  test("an index on a shared field holds every variant; a sparse index on a variant's field holds that variant only", () => {
    const e = fresh({ schema: schema2 });
    e.insert("events", { kind: "click", page: "/b", x: 5, y: 0 });
    e.insert("events", { kind: "view", page: "/a", durationMs: 1 });
    e.insert("events", { kind: "click", page: "/a", x: 2, y: 0 });
    const byPage = e.run((db) => db.query("events").withIndex("by_page", (q: any) => q.eq("page", "/a")).collect()).value as Doc[];
    expect(byPage.map((d) => d.kind).sort()).toEqual(["click", "view"]);
    const byX = e.run((db) => db.query("events").withIndex("by_x").collect()).value as Doc[];
    expect(byX.map((d) => d.x)).toEqual([2, 5]);
    expect(e.sql(`SELECT count(*) AS n FROM events WHERE "_k_by_x" IS NULL`)[0]!.n).toBe(1);
    // A full index on a variant's field holds every document, the other variants first (an absent key), as in Convex.
    const full = fresh({ schema: defineSchema({ tables: { events: defineTable(v.union(click, view)).index("by_y", ["y"]) } }) });
    full.insert("events", { kind: "click", page: "/", x: 0, y: 3 });
    full.insert("events", { kind: "view", page: "/", durationMs: 1 });
    expect((full.run((db) => db.query("events").withIndex("by_y").collect()).value as Doc[]).map((d) => d.kind)).toEqual(["view", "click"]);
    // Narrowing on the discriminator, as with any field.
    const views = e.run((db) => db.query("events").filter((q: any) => q.eq(q.field("kind"), "view")).collect()).value as Doc[];
    expect(views).toHaveLength(1);
  });

  test("a client replica stores and reads the documents of every variant (the merged layout)", () => {
    const e = fresh({ schema: schema2 });
    e.insert("events", { kind: "click", page: "/", x: 1, y: 2 });
    e.insert("events", { kind: "view", page: "/", durationMs: 9, referrer: "r" });
    const all = e.run((db) => db.query("events").collect()).value as Doc[];
    const ls = localSchema(schema2.manifest);
    const local = createNodeSqliteDriver();
    prepareLocalDatabase(local, ls);
    const w = sqlReplicaWriter(local, ls);
    for (const d of all) w.upsert("events", d);
    const reader = sqlLocalReader(local, ls);
    expect(all.map((d) => reader.get("events", d._id))).toEqual(all);
    // What an offline store replicates from a result: stored documents only. A computed object carrying a document's
    // `_id` and `_creationTime` but mixing two variants is not one, even though every field is the merged document's.
    const mixed = { ...all[0]!, durationMs: 1 };
    expect(documentsIn(schema2.manifest, [all[1], mixed]).map((x) => x.doc)).toEqual([all[1]]);
  });
});

describe("union table: migrations", () => {
  function shard() {
    const driver = createNodeSqliteDriver();
    const open = (schema: SchemaDefinition<any, any>) => createEngine({ schema, driver });
    const insert = (schema: SchemaDefinition<any, any>, doc: Record<string, unknown>) => open(schema).runMutation(mutationGeneric((ctx) => ctx.db.insert("events", doc as any)) as any).value as string;
    return { driver, open, insert };
  }
  const migrate = (s: ReturnType<typeof shard>, schema: SchemaDefinition<any, any>) => code(() => s.open(schema).migrate());

  test("adding a variant: applied with data (a widening), its documents then insert", () => {
    const s = shard();
    expect(migrate(s, schema2)).toBe("ok");
    s.insert(schema2, { kind: "click", page: "/", x: 1, y: 1 });
    s.insert(schema2, { kind: "view", page: "/", durationMs: 1 });
    const plan = s.open(schema3).planMigration();
    expect(plan.steps.filter((x) => x.op === "refuse")).toEqual([]);
    expect(plan.steps).toContainEqual(expect.objectContaining({ op: "addColumn", table: "events", field: "depth" }));
    expect(migrate(s, schema3)).toBe("ok");
    expect(code(() => s.insert(schema3, { kind: "scroll", page: "/", depth: 3 }))).toBe("ok");
  });

  test("removing a variant: refused with the count of its documents, applied once none is left", () => {
    const s = shard();
    expect(migrate(s, schema3)).toBe("ok");
    s.insert(schema3, { kind: "click", page: "/", x: 1, y: 1 });
    const a = s.insert(schema3, { kind: "scroll", page: "/", depth: 1 });
    s.insert(schema3, { kind: "scroll", page: "/", depth: 2 });
    expect(migrate(s, schema2)).toMatch(/^MigrationRefused: .*the table's variants change but 2 document\(s\) match none of the new ones/s);
    // Nothing applied: the scroll variant still writes.
    expect(code(() => s.insert(schema3, { kind: "scroll", page: "/", depth: 9 }))).toBe("ok");
    s.open(schema3).runMutation(mutationGeneric((ctx) => {
      for (const d of ctx.db.query("events").collect() as any[]) if (d.kind === "scroll") ctx.db.delete(d._id);
    }) as any);
    void a;
    expect(migrate(s, schema2)).toBe("ok");
  });

  test("narrowing a variant (a field made required in it) is checked against the documents of that variant", () => {
    const s = shard();
    const loose = defineSchema({ tables: { events: events(click, view) } });
    const strict = defineSchema({ tables: { events: events(click, view.extend({ referrer: v.string() })) } });
    expect(migrate(s, loose)).toBe("ok");
    s.insert(loose, { kind: "view", page: "/", durationMs: 1, referrer: "r" });
    expect(migrate(s, strict)).toBe("ok");
    const s2 = shard();
    expect(migrate(s2, loose)).toBe("ok");
    s2.insert(loose, { kind: "view", page: "/", durationMs: 1 });
    expect(migrate(s2, strict)).toMatch(/1 document\(s\) match none of the new ones/);
  });

  test("an object table becoming a union: applied when its documents all match a variant", () => {
    const s = shard();
    const before = defineSchema({ tables: { events: defineTable({ kind: v.literal("click"), page: v.string(), x: v.number(), y: v.number() }).index("by_page", ["page"]) } });
    expect(migrate(s, before)).toBe("ok");
    s.insert(before, { kind: "click", page: "/", x: 1, y: 1 });
    expect(migrate(s, schema2)).toBe("ok");
    expect(code(() => s.insert(schema2, { kind: "view", page: "/", durationMs: 1 }))).toBe("ok");
  });
});

describe("union table: what the planner checks in place, and what it does not", () => {
  // Every type change of a union table's field other than a widening or a narrowing is planned as on an object table:
  // refused while the table has data (the row check validates shapes, it is not a type migration).
  const users = defineTable({ name: v.string() });
  const posts = defineTable({ title: v.string() });
  const schemaWith = (union: boolean, ref: Parameters<typeof v.object>[0][string]) =>
    defineSchema({
      tables: {
        users,
        posts,
        events: union
          ? defineTable(v.union(v.object({ kind: v.literal("a"), ref }), v.object({ kind: v.literal("b") })))
          : defineTable({ kind: v.literal("a"), ref }),
      },
    });
  function run(union: boolean, from: Parameters<typeof v.object>[0][string], to: Parameters<typeof v.object>[0][string], ref: (ids: { user: string; post: string }) => unknown) {
    const driver = createNodeSqliteDriver();
    const before = schemaWith(union, from);
    const engine = createEngine({ schema: before, driver });
    engine.migrate();
    const user = engine.runMutation(mutationGeneric((ctx) => ctx.db.insert("users", { name: "u" })) as any).value as string;
    const post = engine.runMutation(mutationGeneric((ctx) => ctx.db.insert("posts", { title: "p" })) as any).value as string;
    engine.runMutation(mutationGeneric((ctx) => ctx.db.insert("events", { kind: "a", ref: ref({ user, post }) } as any)) as any);
    return code(() => createEngine({ schema: schemaWith(union, to), driver }).migrate());
  }
  const cases: Array<[string, Parameters<typeof v.object>[0][string], Parameters<typeof v.object>[0][string], (ids: { user: string; post: string }) => unknown]> = [
    ["a string becoming an id", v.string(), v.id("users"), () => "hello"],
    ["an id of another table", v.id("users"), v.id("posts"), ({ user }) => user],
    ["a string becoming a file", v.string(), v.file(), () => "hello"],
    ["an id inside a _json field", v.optional(v.array(v.id("users"))), v.optional(v.array(v.id("posts"))), ({ user }) => [user]],
  ];
  for (const [name, from, to, ref] of cases) {
    test(`${name}: refused as on an object table`, () => {
      const object = run(false, from, to, ref);
      expect(object).toMatch(/^MigrationRefused: .*field ref changes type; the table has data, so this needs an explicit data migration/s);
      // The union table gives the same refusal (and, its write shape narrowing too, the count of documents outside it).
      const union = run(true, from, to, ref);
      expect(union.startsWith(object)).toBe(true);
      expect(union.slice(object.length)).toMatch(/^(\n {2}events: the table's variants change but 1 document\(s\) match none of the new ones .*)?$/);
    });
  }

  test("a union of ids narrowed: refused on an object table, by the documents on a union table", () => {
    const [from, to] = [v.union(v.id("users"), v.id("posts")), v.id("users")];
    expect(run(false, from, to, ({ user }) => user)).toMatch(/field ref changes type; the table has data/);
    // A removed variant narrows its fields the same way: the row check decides, ids resolved to their table.
    expect(run(true, from, to, ({ user }) => user)).toBe("ok");
    expect(run(true, from, to, ({ post }) => post)).toMatch(/^MigrationRefused: .*1 document\(s\) match none of the new ones/s);
  });

  test("a variant added without a nullable field the others require: refused with the variant hint, applied once it declares it", () => {
    const deletedAt = v.nullable(v.number());
    const a = v.object({ kind: v.literal("a"), deletedAt });
    const c = v.object({ kind: v.literal("c"), deletedAt });
    const before = defineSchema({ tables: { events: defineTable(v.union(a, c)) } });
    const without = defineSchema({ tables: { events: defineTable(v.union(a, c, v.object({ kind: v.literal("b") }))) } });
    const declared = defineSchema({ tables: { events: defineTable(v.union(a, c, v.object({ kind: v.literal("b"), deletedAt }))) } });
    // No data: the table is rebuilt (nothing to move).
    const empty = createNodeSqliteDriver();
    createEngine({ schema: before, driver: empty }).migrate();
    expect(code(() => createEngine({ schema: without, driver: empty }).migrate())).toBe("ok");

    const driver = createNodeSqliteDriver();
    const engine = createEngine({ schema: before, driver });
    engine.migrate();
    engine.runMutation(mutationGeneric((ctx) => ctx.db.insert("events", { kind: "a", deletedAt: null } as any)) as any);
    const refused = createEngine({ schema: without, driver }).planMigration().steps.filter((x) => x.op === "refuse");
    expect(refused).toEqual([
      {
        op: "refuse",
        table: "events",
        field: "deletedAt",
        reason:
          "field deletedAt moves from a column to JSON; a union table stores each field one way for all its variants, and the table has data (a storage move is refused while it has any document): declare deletedAt with the same validator in the new variant (in every variant): a nullable field that one variant lacks or declares optional merges as optional and nullable, which only _json stores",
      },
    ]);
    expect(code(() => createEngine({ schema: declared, driver }).migrate())).toBe("ok");

    // The other way: the last variant without it removed, so the merged field would become a column.
    const d2 = createNodeSqliteDriver();
    createEngine({ schema: without, driver: d2 }).migrate();
    createEngine({ schema: without, driver: d2 }).runMutation(mutationGeneric((ctx) => ctx.db.insert("events", { kind: "a", deletedAt: 1 } as any)) as any);
    expect(code(() => createEngine({ schema: before, driver: d2 }).migrate())).toMatch(/field deletedAt moves from JSON to a column; .*keep deletedAt optional in one of the variants/);
  });

  test("the row check is bounded at 100,000 documents: checked up to it, refused past it in preflight and at boot", () => {
    const driver = createNodeSqliteDriver();
    const engine = createEngine({ schema: schema3, driver });
    engine.migrate();
    // In transactions of 5,000 (an engine transaction writes at most 8,192 rows).
    for (let n = 0; n < 100_000; n += 5_000) {
      engine.runMutation(mutationGeneric((ctx) => {
        for (let i = n; i < n + 5_000; i++) ctx.db.insert("events", { kind: "click", page: "/", x: i, y: 0 });
      }) as any);
    }
    // Removing the scroll variant narrows the write shape: checked (every document is a click).
    const preflight = () => preflightMigration(driver, schema2.manifest, schema2.indexKinds, {});
    expect(preflight().status).toBe("ok");
    expect(createEngine({ schema: schema2, driver }).planMigration().ok).toBe(true);

    engine.runMutation(mutationGeneric((ctx) => ctx.db.insert("events", { kind: "click", page: "/", x: -1, y: 0 })) as any);
    const over = /the table's variants change but it has more than 100000 documents, too many to check while deploying .*keep the old variant, or move the documents to a new table/;
    const r = preflight();
    expect(r.status).toBe("refused");
    if (r.status === "unchecked") throw new Error("unreachable");
    expect(r.steps).toContainEqual(expect.objectContaining({ op: "refuse", table: "events", reason: expect.stringMatching(over) }));
    // Boot: the same plan, refused before reading a document.
    expect(code(() => createEngine({ schema: schema2, driver }).migrate())).toMatch(over);
    // Adding a variant (a widening) needs no row check: applied at any size.
    expect(code(() => createEngine({ schema: schema3, driver }).migrate())).toBe("ok");
  }, 60_000);
});
