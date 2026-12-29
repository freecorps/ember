// A patch `migrateOne` returns is written when the stored document says it changes something, in both entries: not
// against the object `migrateOne` was given, which it may have changed itself, or an earlier document of the batch.
import { composeApp, createEngine, defineApp, defineSchema, defineTable, mutationGeneric, unsafeRef, v, type DataModelFromSchema, type MutationCtx } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { describe, expect, test } from "vitest";
import { Migrations as ConvexMigrations } from "../src/convex.ts";
import { Migrations } from "../src/index.ts";

const schema = defineSchema({ tables: { orgs: defineTable({ n: v.number(), seats: v.optional(v.number()), tags: v.optional(v.array(v.string())), any: v.optional(v.any()) }), notes: defineTable({ text: v.string() }) } });
type DM = DataModelFromSchema<typeof schema>;
type Org = DM["orgs"]["document"];
type MigrateOne = (ctx: MutationCtx<DM>, doc: Org) => Partial<Org> | void;

const second = (ctx: MutationCtx<DM>) => ctx.db.query("orgs").collect().find((o) => o.n === 1)!;
const shapes = {
  /** Changes an array of `doc` in place. */
  push: (_ctx, doc) => {
    const tags = doc.tags ?? [];
    tags.push("x");
    return { tags };
  },
  nested: (_ctx, doc) => {
    (doc.any as { v: number }).v = 2;
    return { any: doc.any };
  },
  whole: (_ctx, doc) => {
    doc.seats = 7;
    return doc;
  },
  /** The first one writes the second, whose own patch, from what the page read, comes after. */
  other: (ctx, doc) => {
    if (doc.n === 0) ctx.db.patch(second(ctx)._id, { seats: 9 });
    return { seats: doc.seats ?? 1 };
  },
  nestedMutation: (ctx, doc) => {
    if (doc.n === 0) ctx.runMutation(unsafeRef<"mutation">("api:nine"), {});
    return { seats: doc.seats ?? 1 };
  },
  same: (_ctx, doc) => ({ seats: doc.seats!, tags: [...doc.tags!] }),
  /** Changes `doc` in place and writes it itself, by each way to write it. */
  pushAndPatch: (ctx, doc) => {
    doc.tags!.push("x");
    ctx.db.patch(doc._id, { tags: doc.tags! });
  },
  pushAndReplace: (ctx, doc) => {
    doc.tags!.push("x");
    const { _id, _creationTime, ...fields } = doc;
    ctx.db.replace(_id, fields);
  },
  addAndIncrement: (ctx, doc) => {
    doc.seats!++;
    ctx.db.increment(doc._id, "seats", 1);
  },
  pushAndNested: (ctx, doc) => {
    doc.tags!.push("x");
    ctx.runMutation(unsafeRef<"mutation">("api:push"), { id: doc._id });
  },
  /** The same, and a patch of another field. */
  pushPatchAndReturn: (ctx, doc) => {
    doc.tags!.push("x");
    ctx.db.patch(doc._id, { tags: doc.tags! });
    return { seats: 5 };
  },
  /** Changes `doc` in place and leaves it at that, beside a write to something else. */
  forgotten: (ctx, doc) => {
    doc.tags!.push("x");
    if (doc.n === 0) ctx.db.insert("notes", { text: "hi" });
  },
  /** What the document has already. */
  writesTheSame: (ctx, doc) => ctx.db.patch(doc._id, { tags: [...doc.tags!] }),
  /** The first one writes the second, which then changes its own copy and writes nothing. */
  otherAndForgotten: (ctx, doc) => {
    if (doc.n === 0) ctx.db.patch(second(ctx)._id, { seats: 9 });
    doc.tags!.push("x");
  },
} satisfies Record<string, MigrateOne>;
type Shape = keyof typeof shapes;

const entries = {
  main: (migrateOne: MigrateOne) => new Migrations<DM>({} as never).define({ table: "orgs", migrateOne }),
  "/convex": (migrateOne: MigrateOne) => new ConvexMigrations<DM>({} as never).define({ table: "orgs", migrateOne }),
};

/** The same tables, with orgs that nothing may change 1 ms after they were made (`.retain()`). */
const old = defineSchema({ tables: { orgs: defineTable(schema.tables.orgs.validator).retain({ hot: 1, by: "_creationTime" }), notes: defineTable({ text: v.string() }) } });

function shard(entry: keyof typeof entries, of: typeof schema | typeof old = schema) {
  let now = 1_700_000_000_000;
  const defs = Object.fromEntries(Object.entries(shapes).map(([k, f]) => [k, entries[entry](f)]));
  const api = {
    seed: mutationGeneric({ args: {}, handler: (ctx) => { for (let n = 0; n < 3; n++) ctx.db.insert("orgs", { n, seats: 5, tags: ["a"], any: { v: 1 } }); } }),
    push: mutationGeneric({ args: { id: v.id("orgs") }, handler: (ctx, { id }) => ctx.db.patch(id as never, { tags: ["a", "x"] } as never) }),
    nine: mutationGeneric({ args: {}, handler: (ctx) => ctx.db.patch(second(ctx as unknown as MutationCtx<DM>)._id as never, { seats: 9 } as never) }),
  };
  const app = composeApp({ schema: of, functions: { defs, api }, app: defineApp() });
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema: app.schema, functions: app.functions, driver, now: () => now });
  engine.migrate();
  engine.runMutation("api:seed", {});
  now += 1000;
  /** One batch over every org, as the component runs it. */
  const run = (shape: Shape, args: object = {}) => engine.runMutation(`defs:${shape}`, { cursor: null, batch: true, ...args }).value as { processed: number; changed: number };
  const orgs = () => driver.exec(`SELECT seats, _json FROM orgs ORDER BY _creationTime`).rows.map((r) => ({ seats: r.seats, ...(JSON.parse(String(r._json)) as object) }));
  const nine = () => engine.runMutation("api:nine", {});
  return { run, orgs, nine };
}

describe.each(Object.keys(entries) as Array<keyof typeof entries>)("%s", (entry) => {
  test.each<[Shape, object]>([
    ["push", { tags: ["a", "x"] }],
    ["nested", { any: { v: 2 } }],
    ["whole", { seats: 7 }],
  ])("a patch made by changing the document in place is written (%s)", (shape, expected) => {
    const h = shard(entry);
    expect(h.run(shape)).toMatchObject({ processed: 3, changed: 3 });
    for (const org of h.orgs()) expect(org).toMatchObject(expected);
  });

  test.each<[Shape]>([["other"], ["nestedMutation"]])("a patch equal to what the page read is written over an earlier document's write (%s)", (shape) => {
    const h = shard(entry);
    h.run(shape);
    expect(h.orgs().map((o) => o.seats)).toEqual([5, 5, 5]);
  });

  test("rows that .retain() froze are migrated, whatever way migrateOne writes them", () => {
    const h = shard(entry, old);
    expect(h.nine).toThrow(/old enough to leave the shard/);
    for (const shape of ["push", "pushAndPatch", "nestedMutation"] as const) h.run(shape);
    expect(h.orgs()).toMatchObject([0, 1, 2].map(() => ({ seats: 5, tags: ["a", "x", "x"] })));
    expect(h.nine).toThrow(/old enough to leave the shard/);
  });

  test("a patch equal to the stored document is not written", () => {
    expect(shard(entry).run("same")).toMatchObject({ processed: 3, changed: 0 });
  });

  const dryRun = (shape: Shape) => {
    try {
      shard(entry).run(shape, { dryRun: true });
    } catch (e) {
      return (e as { data: { changed: number; samples: Array<{ before: object; after: object }> } }).data;
    }
    throw new Error("a dry run ends with an error");
  };

  test.each<[Shape, object, object]>([
    ["pushAndPatch", { tags: ["a"] }, { tags: ["a", "x"] }],
    ["pushAndReplace", { tags: ["a"] }, { tags: ["a", "x"] }],
    ["addAndIncrement", { seats: 5 }, { seats: 6 }],
    ["pushAndNested", { tags: ["a"] }, { tags: ["a", "x"] }],
    ["pushPatchAndReturn", { tags: ["a"] }, { tags: ["a", "x"] }],
  ])("a document changed in place and written by migrateOne itself counts, in a dry run too (%s)", (shape, before, after) => {
    const h = shard(entry);
    expect(h.run(shape)).toMatchObject({ processed: 3, changed: 3 });
    for (const org of h.orgs()) expect(org).toMatchObject(after);
    const sample = { before, after };
    expect(dryRun(shape)).toMatchObject({ changed: 3, samples: [sample, sample, sample] });
  });

  test.each<[Shape]>([["forgotten"], ["writesTheSame"]])("one that is stored as it was does not count (%s)", (shape) => {
    expect(shard(entry).run(shape)).toMatchObject({ processed: 3, changed: 0 });
    expect(dryRun(shape)).toMatchObject({ changed: 0, samples: [] });
  });

  test("one that an earlier document's migrateOne wrote counts, and the dry run shows it as the page read it", () => {
    expect(shard(entry).run("otherAndForgotten")).toMatchObject({ processed: 3, changed: 1 });
    expect(dryRun("otherAndForgotten")).toMatchObject({ changed: 1, samples: [{ before: { seats: 5, tags: ["a"] }, after: { seats: 9, tags: ["a"] } }] });
  });

  test("a dry run shows the document as it was stored, not as migrateOne left it", () => {
    let report: unknown;
    try {
      shard(entry).run("push", { dryRun: true });
    } catch (e) {
      report = (e as { data: unknown }).data;
    }
    expect(report).toMatchObject({ changed: 3, samples: [{ before: { tags: ["a"] }, after: { tags: ["a", "x"] } }, {}, {}] });
  });
});
