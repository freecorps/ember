// The databases of new shards (src/template.ts): a copy is what a migration makes, and a test that is over is collected.
import { DatabaseSync } from "node:sqlite";
import v8 from "node:v8";
import vm from "node:vm";
import {
  anyApi,
  composeApp,
  createEngine,
  defineApp,
  defineComponent,
  defineProjection,
  defineSchema,
  defineShard,
  defineTable,
  type FunctionReference,
  manifestHash,
  mutationGeneric as mutation,
  queryGeneric as query,
  type ReplicaTableSpec,
  type SchemaDefinition,
  schemaInService,
  v,
} from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "../src/convex-test.ts";
import { emberTest } from "../src/index.ts";
import { type HeldRunner, SHARD } from "../src/held-run.ts";
import { fromTemplate, keepTemplate, TEMPLATE_BYTES, templateKey, templateStats, weightOf } from "../src/template.ts";

const shards = { org: defineShard({ key: v.string() }), user: defineShard({ key: v.string() }) };
const plain = defineSchema({
  shards,
  tables: { notes: defineTable({ text: v.string(), at: v.optional(v.number()) }).index("by_at", ["at"]) },
});
const placed = defineSchema({ shards, tables: { placed: defineTable({ org: v.string(), at: v.number() }).shard("org", "org").index("by_org", ["org"]).index("by_org_at", ["org", "at"]), other: defineTable({ x: v.number() }) } });
/** Every kind of table and index that a shard has. */
const rich = defineSchema({
  shards,
  privateSql: { tables: ["ledger"], ddl: ["create table if not exists ledger (k text primary key, n integer)", "create index if not exists ledger_n on ledger (n)"] },
  tables: {
    notes: defineTable({ text: v.string(), at: v.optional(v.number()), tag: v.optional(v.string()), done: v.boolean() })
      .index("by_at", ["at"])
      .index("by_tag_at", ["tag", "at"])
      .searchIndex("search_text", { searchField: "text", filterFields: ["tag"] })
      .aggregate("byTag", { by: ["tag"], sum: ["at"] }),
    shapes: defineTable(v.union(v.object({ kind: v.literal("circle"), r: v.number() }), v.object({ kind: v.literal("box"), w: v.number() }))).index("by_kind", ["kind"]),
    vectors: defineTable({ embedding: v.array(v.float64()) }).vectorIndex("by_embedding", { vectorField: "embedding", dimensions: 32 }),
    plans: defineTable({ name: v.string() }).index("by_name", ["name"]).replicated(),
  },
});
const child = defineComponent({
  name: "log",
  schema: defineSchema({ tables: { lines: defineTable({ text: v.string() }).index("by_text", ["text"]).searchIndex("search_text", { searchField: "text" }) } }),
  functions: { lib: { add: mutation({ args: { text: v.string() }, handler: (ctx, { text }) => ctx.db.insert("lines", { text }) }) } },
});
const replicas: ReplicaTableSpec[] = [
  { name: "auth:user", source: "auth", shardKind: "org", idType: "string", fields: [{ name: "name", type: "string", optional: false }, { name: "email", type: "string", optional: true }], indexes: [{ name: "by_email", fields: ["email"] }] },
];
const totals = defineProjection("totals", { from: ["notes"], shard: "org", version: 1, to: "global:main", maxRows: 100, orderBy: ["n"], value: v.object({ n: v.number() }), map: () => ({ n: 1 }) } as never);
const inService = (schema: SchemaDefinition, o: { components?: boolean; replicas?: boolean; projections?: boolean }) =>
  schemaInService(composeApp({ schema, ...(o.components ? { app: defineApp().use(child).use(child, { name: "second" }) } : {}) }).schema, {
    replicas: o.replicas ? replicas : undefined,
    projections: o.projections ? [totals] : undefined,
  }) as SchemaDefinition;

/** Every row of every table (those of the search indexes and SQLite's own too), and every object with the page it is on. */
const all = (db: DatabaseSync) => {
  const objects = db.prepare("SELECT type, name, tbl_name, rootpage, sql FROM sqlite_schema ORDER BY rowid").all() as Array<{ type: string; name: string }>;
  const rows = Object.fromEntries(objects.filter((o) => o.type === "table").map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  const pragmas = ["page_size", "page_count", "user_version", "application_id", "schema_version", "encoding", "auto_vacuum", "journal_mode", "foreign_keys"].map((p) => db.prepare(`PRAGMA ${p}`).get());
  return { objects, rows, pragmas };
};
let made = 0;
/** A shard of its own clock and random numbers, migrated as `emberTest` does it. */
const open = (schema: SchemaDefinition, shard: string, key?: string) => {
  const driver = createNodeSqliteDriver();
  const n = ++made;
  const engine = createEngine({ schema, driver, functions: {}, now: () => 1_700_000_000_000 + n * 86_400_000, random: () => (n % 97) / 97, shardName: () => shard });
  const copied = key !== undefined && fromTemplate(driver.db, key);
  const report = engine.migrate();
  return { driver, engine, copied, report };
};
const shardOf = (t: unknown, shard: string) => (t as HeldRunner)[SHARD](shard).driver as ReturnType<typeof createNodeSqliteDriver>;

const api = anyApi as never as {
  notes: {
    add: FunctionReference<"mutation", "public", { text: string }, null>;
    list: FunctionReference<"query", "public", Record<string, never>, string[]>;
    later: FunctionReference<"mutation", "public", { ms: number; text: string }, string>;
  };
};
const seen: string[] = [];
const notes = {
  add: mutation({ args: { text: v.string() }, handler: (ctx, { text }) => (seen.push(text), ctx.db.insert("notes", { text })) }),
  list: query({ handler: (ctx) => ctx.db.query("notes").collect().map((n) => n.text) }),
  later: mutation({ args: { ms: v.number(), text: v.string() }, handler: (ctx, { ms, text }) => ctx.scheduler.runAfter(ms, api.notes.add, { text }) }),
};

describe("a copy is what the migration makes", () => {
  const schemas = {
    plain,
    "tables of a kind of shard": placed,
    "every kind of index": rich,
    components: inService(rich, { components: true }),
    "auth replicas": inService(rich, { replicas: true }),
    "a projection's table": inService(rich, { projections: true }),
    "all of them": inService(rich, { components: true, replicas: true, projections: true }),
  };
  it.each(Object.entries(schemas))("%s", (_, schema) => {
    const first = open(schema, "global:main");
    for (const shard of ["global:main", "org:o1", "org:o2", "user:u1"]) {
      const key = templateKey(schema, shard);
      // The first shard's, or its own where its name matters.
      const same = key === templateKey(schema, "global:main");
      expect(same).toBe(!(shard.startsWith("org:") && schema.manifest.tables.placed));
      const from = same ? first : open(schema, shard);
      keepTemplate(from.driver.db, key);
      const real = open(schema, shard);
      const copy = open(schema, shard, key);
      expect([real.copied, copy.copied]).toEqual([false, true]);
      expect(real.report).toMatchObject({ changed: true });
      expect(all(copy.driver.db)).toEqual(all(real.driver.db));
      // The next wake finds nothing to do in either.
      expect(copy.engine.migrate()).toEqual(real.engine.migrate());
      expect(all(copy.driver.db)).toEqual(all(real.driver.db));
      real.driver.close();
      copy.driver.close();
    }
    expect(all(first.driver.db).objects.length).toBeGreaterThan(5);
    first.driver.close();
  });

  it("the harness: the second shard of a schema is one, whatever harness has the first", async () => {
    const copies = vi.spyOn(DatabaseSync.prototype, "deserialize");
    const schema = defineSchema({ shards, tables: { notes: defineTable({ text: v.string() }), onlyHere: defineTable({ x: v.number() }) } });
    using a = emberTest({ schema, modules: { notes } });
    await a.mutation(api.notes.add, { text: "a" });
    expect(copies).toHaveBeenCalledTimes(0);
    using b = emberTest({ schema, modules: { notes } });
    for (const [t, shard, had] of [[a, "org:1", []], [b, "global:main", []], [a, "global:main", ["a"]]] as const) expect(await t.query(api.notes.list, {}, { shard })).toEqual(had);
    expect(copies).toHaveBeenCalledTimes(2);
    // What one writes is in no other.
    await b.mutation(api.notes.add, { text: "b" });
    using c = emberTest({ schema, modules: { notes } });
    expect(await c.query(api.notes.list, {})).toEqual([]);
    expect(await a.query(api.notes.list, {})).toEqual(["a"]);
    const fresh = open(schema, "global:main");
    expect(all(shardOf(c, "global:main").db)).toEqual(all(fresh.driver.db));
    copies.mockRestore();
  });

  it("a copy grows, and rolls back", () => {
    const key = templateKey(plain, "org:2");
    keepTemplate(open(plain, "org:1").driver.db, key);
    const { driver } = open(plain, "org:2", key);
    driver.exec("CREATE TABLE big (x TEXT)");
    const count = () => driver.exec("SELECT count(*) AS n FROM big").rows[0]!.n;
    driver.transaction(() => {
      for (let i = 0; i < 500; i++) driver.exec("INSERT INTO big VALUES (?)", "x".repeat(10_000));
    });
    expect(() => driver.transaction(() => (driver.exec("DELETE FROM big"), driver.exec("INSERT INTO nowhere VALUES (1)")))).toThrow();
    expect(count()).toBe(500);
  });

  it("without DatabaseSync's serialize (Node 22) every shard migrates", async () => {
    const { serialize } = DatabaseSync.prototype;
    const schema = defineSchema({ shards, tables: { notes: defineTable({ text: v.string() }), onNode22: defineTable({ x: v.number() }) } });
    const before = templateStats();
    try {
      (DatabaseSync.prototype as { serialize?: unknown }).serialize = undefined;
      using t = emberTest({ schema, modules: { notes } });
      for (const shard of ["org:1", "org:2"]) {
        await t.mutation(api.notes.add, { text: shard }, { shard });
        expect(await t.query(api.notes.list, {}, { shard })).toEqual([shard]);
      }
    } finally {
      DatabaseSync.prototype.serialize = serialize;
    }
    expect(templateStats()).toEqual(before);
  });
});

describe("what a template is for", () => {
  it("one schema: another order of the tables, another index kind or private SQL is another", () => {
    const [a, b] = [defineTable({ x: v.number() }), defineTable({ y: v.string() })];
    const ab = defineSchema({ tables: { a, b } });
    const ba = defineSchema({ tables: { b, a } });
    expect(ba.manifest.hash).toBe(ab.manifest.hash);
    const keyOf = (s: SchemaDefinition) => templateKey(s, "org:1");
    expect(keyOf(defineSchema({ tables: { a, b } }))).toBe(keyOf(ab));
    const withSql = defineSchema({ tables: { a, b }, privateSql: { tables: ["l"], ddl: ["create table if not exists l (k text)"] } });
    const [name, kind] = [...ab.indexKinds][0]!;
    const withKind = Object.assign(Object.create(Object.getPrototypeOf(ab) as object) as typeof ab, ab, { indexKinds: new Map([...ab.indexKinds, [name, { ...kind }]]) });
    expect(new Set([ab, ba, withSql, withKind].map(keyOf)).size).toBe(4);
  });

  it("they take a bounded memory together, and the one not used for longest goes first", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE x (b BLOB)");
    db.prepare("INSERT INTO x VALUES (zeroblob(?))").run(TEMPLATE_BYTES / 4);
    const has = (key: string) => fromTemplate(new DatabaseSync(":memory:"), key);
    for (const k of ["k1", "k2", "k3"]) keepTemplate(db, k);
    expect(has("k1")).toBe(true);
    keepTemplate(db, "k4");
    expect(["k1", "k2", "k3", "k4"].map(has)).toEqual([true, false, true, true]);
    keepTemplate(db, "k4");
    expect(templateStats()).toEqual({ count: 3, bytes: 3 * db.serialize().byteLength });
    db.prepare("INSERT INTO x VALUES (zeroblob(?))").run(TEMPLATE_BYTES);
    keepTemplate(db, "large");
    expect(has("large")).toBe(false);
    expect(templateStats().count).toBe(3);
  });

  it("a manifest's hash is known by its whole text", () => {
    const body = () => structuredClone({ ...rich.manifest }) as typeof rich.manifest;
    expect(manifestHash(body())).toBe(rich.manifest.hash);
    const other = body();
    (other.tables.notes!.document as unknown as { fields: Record<string, { optional: boolean }> }).fields.text!.optional = true;
    const changed = manifestHash(other);
    expect(changed).not.toBe(rich.manifest.hash);
    expect(manifestHash(other)).toBe(changed);
    expect(manifestHash({ ...rich.manifest, tables: Object.fromEntries(Object.entries(rich.manifest.tables).reverse()) })).toBe(rich.manifest.hash);
  });
});

describe("the databases of a test that is over", () => {
  let gc: () => void;
  beforeEach(() => {
    v8.setFlagsFromString("--expose-gc");
    gc = vm.runInNewContext("gc") as () => void;
  });
  afterEach(() => {
    vi.useRealTimers();
    seen.length = 0;
  });
  const realSetTimeout = globalThis.setTimeout;
  const collect = async () => {
    for (let i = 0; i < 6; i++) {
      gc();
      await new Promise((r) => realSetTimeout(r, 5));
    }
  };
  /** The database of `global:main` of a harness that `use` was done with. */
  const ended = async (use: (t: ReturnType<typeof convexTest>) => Promise<unknown>) => {
    const t = convexTest(plain, { "./notes.ts": notes });
    await use(t);
    return new WeakRef(shardOf(await t.ember(), "global:main").db);
  };

  it("V8 counts them", () => {
    const { driver } = open(plain, "org:1");
    expect(weightOf(driver.db).byteLength).toBe(driver.db.serialize().byteLength);
  });

  it("are collected, with a job of a day later too, and not while `t` is there", async () => {
    const t = convexTest(plain, { "./notes.ts": notes });
    await t.mutation(api.notes.later, { ms: 86_400_000, text: "kept" });
    const kept = new WeakRef(shardOf(await t.ember(), "global:main").db);
    const over = await ended((x) => x.mutation(api.notes.add, { text: "a" }));
    const withJob = await ended((x) => x.mutation(api.notes.later, { ms: 86_400_000, text: "b" }));
    await collect();
    expect([over, withJob, kept].map((db) => db.deref() === undefined)).toEqual([true, true, false]);
    expect(await t.query(api.notes.list, {})).toEqual([]);
    t.close();
  });

  it("a job runs at its time under fake timers, though the test dropped `t`", async () => {
    vi.useFakeTimers();
    await ended((x) => x.mutation(api.notes.later, { ms: 86_400_000, text: "late" }));
    await collect();
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(86_400_000);
    await vi.waitFor(() => expect(seen).toEqual(["late"]));
  });
});
