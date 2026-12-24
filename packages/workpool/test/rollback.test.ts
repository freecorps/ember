// Going back to the release before `/convex` (#239): that one opens a pool's rows with its own schema (here: its tables, as
// they were). An app that only used the main entry can; one with items of `/convex` once they are gone.
import { createEngine, defineApp, defineComponent, defineSchema, defineTable, composeApp, internalActionGeneric, mutationGeneric, unsafeRef, v, AppError, anyComponents } from "@freecorps/ember-server";
import { expect, test } from "vitest";
import { Workpool as ConvexWorkpool, type WorkpoolComponent } from "../src/convex.ts";
import { Workpool, workpool, vResultValidator, retryValidator } from "../src/index.ts";
import { harness } from "./harness.ts";

const n = v.number();
const before = defineComponent({
  name: "workpool",
  functions: {},
  schema: defineSchema({
    tables: {
      work: defineTable({
        kind: v.union(v.literal("action"), v.literal("mutation")),
        fn: v.string(),
        args: v.any(),
        status: v.union(v.literal("pending"), v.literal("running"), v.literal("success"), v.literal("failed"), v.literal("canceled")),
        rank: n,
        seq: n,
        attempts: n,
        retry: v.optional(retryValidator),
        onComplete: v.optional(v.string()),
        context: v.optional(v.any()),
        key: v.optional(v.string()),
        job: v.optional(v.string()),
        attemptAt: v.optional(n),
        cancelRequested: v.optional(v.boolean()),
        lastError: v.optional(v.string()),
        result: v.optional(vResultValidator),
        onCompleteError: v.optional(v.string()),
        enqueuedAt: n,
        startedAt: v.optional(n),
        finishedAt: v.optional(n),
      })
        .index("by_queue", ["status", "rank", "seq"])
        .index("by_key", ["key"], { sparse: true })
        .index("by_finished", ["status", "finishedAt"])
        .aggregate("by_status", { by: ["status", "rank"] }),
      pool: defineTable({
        maxParallelism: v.optional(n),
        retentionMs: v.optional(n),
        reclaimIntervalMs: v.optional(n),
        nextSeq: n,
        cancelBefore: n,
        tickAt: v.optional(n),
        tickJob: v.optional(v.string()),
        totals: v.object({ enqueued: n, succeeded: n, failed: n, canceled: n, retries: n, reclaimed: n }),
      }),
    },
  }),
});

const main = new Workpool(anyComponents.pool, { maxParallelism: 3 });
const convex = new ConvexWorkpool(anyComponents.pool as WorkpoolComponent);
const act = unsafeRef<"action">("w:act");
const RETENTION = 60_000;
const functions = {
  w: {
    act: internalActionGeneric({
      args: { how: v.string() },
      handler: async (_ctx, { how }) => {
        if (how === "fails") throw new AppError("X", "x failed", { n: 1 });
        if (how === "hangs") await new Promise(() => {});
        return how;
      },
    }),
    main: mutationGeneric({
      args: {},
      handler: (ctx) => {
        const ids = ["ends", "fails", "hangs", "hangs", "hangs", "waits", "waits"].map((how) => main.enqueueAction(ctx, act, { how }, { key: how === "ends" ? how : `${how}${ctx.random()}`, retry: how === "hangs", context: { how } }));
        main.cancel(ctx, ids.at(-1)!);
        return null;
      },
    }),
    convex: mutationGeneric({ args: {}, handler: (ctx) => void convex.enqueueAction(ctx, act, { how: "ends" }) }),
  },
};
const schema = defineSchema({ tables: {} });

const start = () => harness({ schema, functions, app: defineApp().use(workpool, { name: "pool", config: { retentionMs: RETENTION } }) });
type Shard = ReturnType<typeof start>;
/** The shard's database, opened by the release before. */
const back = (h: Shard) => {
  const composed = composeApp({ schema, functions: {}, app: defineApp().use(before, { name: "pool" }) });
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver: h.driver });
  return engine.migrate();
};
const rows = (h: Shard) => h.sql(`SELECT status, COUNT(*) AS n FROM "pool$work" GROUP BY status ORDER BY status`).map((r) => `${r.status} ${r.n}`);

test("a pool only the main entry used goes back, with items in every state", async () => {
  const h = start();
  h.mutate("w:main");
  await h.runDue();
  expect(rows(h)).toEqual(["canceled 1", "failed 1", "pending 1", "running 3", "success 1"]);
  back(h);
  expect(rows(h)).toEqual(["canceled 1", "failed 1", "pending 1", "running 3", "success 1"]);
});

test("one with items of /convex is refused, by name, until their retention is over", async () => {
  const h = start();
  h.mutate("w:convex");
  await h.runDue();
  expect(rows(h)).toEqual(["success 1"]);
  expect(() => back(h)).toThrow(/field convex was removed but documents still have it/);
  h.advance(2 * RETENTION);
  await h.runDue();
  expect(rows(h)).toEqual([]);
  back(h);
});
