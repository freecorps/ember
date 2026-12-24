// Going back to the release before `/convex` (#239): that one opens the component's rows with its own schema (here: its
// tables, as they were). An app that only used the main entry can; one with a chain or a pause of `/convex` once these
// are over.
import { anyComponents, composeApp, createEngine, defineApp, defineComponent, defineSchema, defineTable, mutationGeneric, unsafeRef, v, type Job, type MutationCtx, type ScheduledFunction } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { expect, test } from "vitest";
import { Migrations as ConvexMigrations, type MigrationFunctionReference, type MigrationsComponent } from "../src/convex.ts";
import * as convex from "../src/convex.ts";
import { Migrations, migrations } from "../src/index.ts";

const n = v.number();
const before = defineComponent({
  name: "migrations",
  functions: {},
  schema: defineSchema({
    tables: {
      migrations: defineTable({
        name: v.string(),
        fn: v.string(),
        status: v.union(v.literal("running"), v.literal("done"), v.literal("failed"), v.literal("canceled")),
        cursor: v.union(v.string(), v.null()),
        batchSize: v.union(n, v.null()),
        lastBatchSize: v.optional(n),
        stepBatches: v.optional(n),
        processed: n,
        changed: n,
        failed: n,
        batches: n,
        lastError: v.optional(v.string()),
        run: n,
        pendingJob: v.optional(v.string()),
        next: v.array(v.object({ name: v.string(), fn: v.string() })),
        startedAt: n,
        updatedAt: n,
        finishedAt: v.optional(n),
      })
        .index("by_name", ["name"])
        .index("by_status", ["status", "name"]),
    },
  }),
});

const schema = defineSchema({ tables: { orgs: defineTable({ seats: v.optional(n) }) } });
const main = new Migrations(anyComponents.migrations);
const asConvex = new ConvexMigrations(anyComponents.migrations as MigrationsComponent, { defaultBatchSize: 1 });
const migrateOne = () => ({ seats: 1 });
const fails = () => {
  throw new Error("no");
};
const defs = {
  ends: main.define({ table: "orgs", migrateOne }),
  fails: main.define({ table: "orgs", migrateOne: fails }),
  waits: main.define({ table: "orgs", batchSize: 1, migrateOne }),
  stops: main.define({ table: "orgs", migrateOne }),
  first: asConvex.define({ table: "orgs", migrateOne }),
  second: asConvex.define({ table: "orgs", migrateOne }),
  run: asConvex.runner(),
};
const ref = (name: string) => unsafeRef(`defs:${name}`) as unknown as MigrationFunctionReference;

let op: (ctx: MutationCtx) => unknown;
/** A shard of three orgs, over either entry's component: they share the table. */
function start(component: typeof migrations) {
  const composed = composeApp({ schema, functions: { defs, api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => void op(ctx) }) } }, app: defineApp().use(component) });
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver, scheduledFunctions: { get: (id) => pending(id), list: () => [] } });
  engine.migrate();
  let jobs: Job[] = [];
  const pending = (id: string): ScheduledFunction | null => {
    const j = jobs.find((x) => x.id === id);
    return j ? { id, _creationTime: j.runAt, name: j.fn, args: j.args, scheduledTime: j.runAt, state: { kind: "pending" }, attempts: 0 } : null;
  };
  const run = (fn: string, args: object = {}) => {
    const r = engine.runMutation(fn, args);
    jobs = [...jobs.filter((j) => !r.cancelled.includes(j.id)), ...r.scheduled];
  };
  const mutate = (f: (ctx: MutationCtx) => unknown) => ((op = f), run("api:mutate"));
  mutate((ctx) => {
    for (let i = 0; i < 3; i++) ctx.db.insert("orgs", {});
  });
  return {
    driver,
    run,
    mutate,
    /** This release again, after `back`. */
    forward: () => void engine.migrate(),
    drain() {
      for (let j = jobs.shift(); j; j = jobs.shift()) run(j.fn, j.args as object);
    },
    rows: () => driver.exec(`SELECT name, status FROM "migrations$migrations" ORDER BY name`).rows.map((r) => `${r.name} ${r.status}`),
  };
}
type Shard = ReturnType<typeof start>;
/** The shard's database, opened by the release before. */
const back = (h: Shard) => {
  const composed = composeApp({ schema, functions: {}, app: defineApp().use(before) });
  return createEngine({ schema: composed.schema, functions: composed.functions, driver: h.driver }).migrate();
};

test("migrations only the main entry ran go back, in every status", () => {
  const h = start(migrations);
  h.mutate((ctx) => main.runSerially(ctx, ["defs:ends", "defs:fails"]));
  h.drain();
  h.mutate((ctx) => {
    main.runSerially(ctx, ["defs:waits", "defs:ends"]);
    main.run(ctx, "defs:stops");
    main.cancel(ctx, "defs:stops");
  });
  const rows = ["defs:ends done", "defs:fails failed", "defs:stops canceled", "defs:waits running"];
  expect(h.rows()).toEqual(rows);
  back(h);
  expect(h.rows()).toEqual(rows);
});

test("those of /convex too, running and done, and forward again", () => {
  const h = start(convex.migrations as unknown as typeof migrations);
  h.mutate((ctx) => asConvex.runOne(ctx, ref("first")));
  expect(h.rows()).toEqual(["defs:first running"]);
  back(h);
  h.forward();
  h.drain();
  expect(h.rows()).toEqual(["defs:first done"]);
  back(h);
});

test("a series of /convex on its way is refused, by name, until it is done or canceled", () => {
  const h = start(convex.migrations as unknown as typeof migrations);
  const series = (ctx: MutationCtx) => asConvex.runSerially(ctx, [ref("second"), ref("first")]);
  h.mutate(series);
  expect(() => back(h)).toThrow(/field chain was removed but documents still have it/);
  h.mutate((ctx) => asConvex.cancelAll(ctx));
  back(h);
  h.forward();
  h.mutate(series);
  h.drain();
  expect(h.rows()).toEqual(["defs:first done", "defs:second done"]);
  back(h);
});

test("a oneBatchOnly in between is refused, until it is done", () => {
  const h = start(convex.migrations as unknown as typeof migrations);
  h.run("defs:run", { fn: "defs:first", oneBatchOnly: true });
  expect(() => back(h)).toThrow(/field paused was removed but documents still have it/);
  h.run("defs:run", { fn: "defs:first" });
  h.drain();
  expect(h.rows()).toEqual(["defs:first done"]);
  back(h);
});
