// A patch `migrateOne` returns is written when the stored document says it changes something, in both entries: not
// against the object `migrateOne` was given, which it may have changed itself, or an earlier document of the batch.
import { composeApp, createEngine, defineApp, defineSchema, defineTable, mutationGeneric, unsafeRef, v, type DataModelFromSchema, type MutationCtx } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { describe, expect, test } from "vitest";
import { Migrations as ConvexMigrations } from "../src/convex.ts";
import { Migrations } from "../src/index.ts";

const schema = defineSchema({ tables: { orgs: defineTable({ n: v.number(), seats: v.optional(v.number()), tags: v.optional(v.array(v.string())), any: v.optional(v.any()) }) } });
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
} satisfies Record<string, MigrateOne>;
type Shape = keyof typeof shapes;

const entries = {
  main: (migrateOne: MigrateOne) => new Migrations<DM>({} as never).define({ table: "orgs", migrateOne }),
  "/convex": (migrateOne: MigrateOne) => new ConvexMigrations<DM>({} as never).define({ table: "orgs", migrateOne }),
};

function shard(entry: keyof typeof entries) {
  const defs = Object.fromEntries(Object.entries(shapes).map(([k, f]) => [k, entries[entry](f)]));
  const api = {
    seed: mutationGeneric({ args: {}, handler: (ctx) => { for (let n = 0; n < 3; n++) ctx.db.insert("orgs", { n, seats: 5, tags: ["a"], any: { v: 1 } }); } }),
    nine: mutationGeneric({ args: {}, handler: (ctx) => ctx.db.patch(second(ctx as unknown as MutationCtx<DM>)._id as never, { seats: 9 } as never) }),
  };
  const app = composeApp({ schema, functions: { defs, api }, app: defineApp() });
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema: app.schema, functions: app.functions, driver });
  engine.migrate();
  engine.runMutation("api:seed", {});
  /** One batch over every org, as the component runs it. */
  const run = (shape: Shape, args: object = {}) => engine.runMutation(`defs:${shape}`, { cursor: null, batch: true, ...args }).value as { processed: number; changed: number };
  const orgs = () => driver.exec(`SELECT seats, _json FROM orgs ORDER BY _creationTime`).rows.map((r) => ({ seats: r.seats, ...(JSON.parse(String(r._json)) as object) }));
  return { run, orgs };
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

  test("a patch equal to the stored document is not written", () => {
    expect(shard(entry).run("same")).toMatchObject({ processed: 3, changed: 0 });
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
