// `/convex` (#239): what @convex-dev/migrations 0.3.9 does, over this package's component. (Its public example and that
// example's tests: convex-example.test.ts.)
import {
  componentBuilders,
  composeApp,
  createEngine,
  defineApp,
  defineComponent,
  defineSchema,
  defineTable,
  internalMutationGeneric,
  mutationGeneric,
  queryGeneric,
  unsafeRef,
  v,
  type DataModelFromSchema,
  type Job,
  type Limits,
  type MutationBuilder,
  type MutationCtx,
  type QueryCtx,
  type ScheduledFunction,
} from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import * as esbuild from "esbuild";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { Migrations, migrations, runToCompletion, type MigrationArgs, type MigrationFunctionReference, type MigrationsComponent, type MigrationStatus } from "../src/convex.ts";
import { STEP_BATCHES } from "../src/component.ts";
import { Migrations as MainMigrations, type MigrationStatus as MainStatus } from "../src/index.ts";

const T0 = 1_700_000_000_000;
const schema = defineSchema({
  tables: {
    orgs: defineTable({ n: v.number(), plan: v.optional(v.string()), seats: v.optional(v.number()) }).index("by_plan", ["plan"]),
    log: defineTable({ text: v.string() }),
  },
});
type DM = DataModelFromSchema<typeof schema>;
const internalMutation = internalMutationGeneric as MutationBuilder<DM, "internal">;

/** What `migrateOne` of `plan` throws at, and what it was called with. */
const probe = { failAt: -1, seen: [] as number[] };
const m = new Migrations(unsafe("migrations") as unknown as MigrationsComponent, { internalMutation, schema, defaultBatchSize: 2, migrationsLocationPrefix: "defs:" });
/** `components.<install>`, by hand. */
function unsafe(install: string) {
  const of = (type: "query" | "mutation", fn: string) => unsafeRef<typeof type>(`@${install}/lib:${fn}`);
  return { lib: { start: of("mutation", "start"), migrate: of("mutation", "migrate"), getStatus: of("query", "getStatus"), cancel: of("mutation", "cancel"), cancelAll: of("mutation", "cancelAll") } };
}

const defs = {
  plan: m.define({
    table: "orgs",
    migrateOne: (_ctx, doc) => {
      probe.seen.push(doc.n);
      if (doc.n === probe.failAt) throw new Error(`cannot migrate ${doc.n}`);
      return doc.plan === undefined ? { plan: "free" } : undefined;
    },
  }),
  seats: m.define({ table: "orgs", batchSize: 3, migrateOne: () => ({ seats: 1 }) }),
  /** Only the orgs without a plan, last one first. */
  range: m.define({
    table: "orgs",
    customRange: (q) => q.withIndex("by_plan", (q) => q.eq("plan", undefined)).order("desc"),
    migrateOne: (_ctx, doc) => void probe.seen.push(doc.n),
  }),
  heavy: m.define({ table: "orgs", batchSize: 8, migrateOne: (ctx) => void ctx.db.query("orgs").take(4) }),
  wrote: m.define({ table: "log", migrateOne: () => ({ text: "done" }) }),
  isAsync: m.define({ table: "orgs", migrateOne: (async () => ({ seats: 1 })) as never }),
  run: m.runner(),
  runPlan: m.runner(unsafeRef("defs:plan") as never),
  runAll: m.runner(["defs:plan", "defs:seats"].map((n) => unsafeRef(n) as never)),
};
const ref = (name: string) => unsafeRef(`defs:${name}`) as unknown as MigrationFunctionReference;
const main = new MainMigrations(unsafe("migrations") as never);

let op: (ctx: any) => unknown = () => null;
function shard(limits?: Partial<Limits>) {
  let now = T0;
  const api = { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }), read: queryGeneric({ args: {}, handler: (ctx) => op(ctx) }) };
  const composed = composeApp({ schema, functions: { defs, api }, app: defineApp().use(migrations).use(owner) });
  const driver = createNodeSqliteDriver();
  let jobs: Job[] = [];
  const history = new Map<string, ScheduledFunction>();
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver, now: () => now, ...(limits ? { limits } : {}), scheduledFunctions: { get: (id) => history.get(id) ?? null, list: () => [...history.values()] } });
  engine.migrate();
  const end = (id: string, kind: "success" | "failed" | "canceled") => {
    jobs = jobs.filter((j) => j.id !== id);
    history.set(id, { ...history.get(id)!, state: kind === "failed" ? { kind, error: "crashed" } : { kind } });
  };
  const run = (fn: string, args: object = {}) => {
    const r = engine.runMutation(fn, args);
    for (const j of r.scheduled) history.set(j.id, { id: j.id, _creationTime: now, name: j.fn, args: j.args, scheduledTime: j.runAt, state: { kind: "pending" }, attempts: 0 });
    jobs.push(...r.scheduled);
    for (const id of r.cancelled) end(id, "canceled");
    return r.value;
  };
  const h = {
    mutate: <T>(f: (ctx: MutationCtx<DM>) => T) => ((op = f), run("api:mutate") as T),
    read: <T>(f: (ctx: QueryCtx<DM>) => T) => ((op = f), engine.runQuery("api:read", {}).value as T),
    call: (fn: string, args: MigrationArgs = {}) => run(fn, args) as Record<string, unknown>,
    seed: (n: number, plan?: string) => h.mutate((ctx) => { for (let i = 0; i < n; i++) ctx.db.insert("orgs", { n: i, ...(plan ? { plan } : {}) }); }),
    orgs: () => h.read((ctx) => ctx.db.query("orgs").collect()),
    status: (name: string) => h.read((ctx) => m.getStatus(ctx, { migrations: [name] }))[0]!,
    jobs: () => jobs,
    end,
    advance: (ms: number) => void (now += ms),
    /** One job; one that throws stays, with an attempt charged. */
    step() {
      const j = jobs[0]!;
      const { attempts } = history.get(j.id)!;
      history.set(j.id, { ...history.get(j.id)!, state: { kind: "inProgress" } });
      try {
        run(j.fn, j.args as object);
        end(j.id, "success");
      } catch {
        history.set(j.id, { ...history.get(j.id)!, state: { kind: "pending" }, attempts: attempts + 1 });
      }
    },
    drain() {
      let ran = 0;
      while (jobs.length && ran < 200) (h.step(), ran++);
      return ran;
    },
  };
  return h;
}

// A component with a migration of its own over the same install, one level down, and an app function of the same name.
const ownSchema = defineSchema({ tables: { log: defineTable({ text: v.string() }) } });
const own = componentBuilders<typeof ownSchema, undefined>();
const ownMigrations = new Migrations(unsafe("migrations") as unknown as MigrationsComponent, { migrationsLocationPrefix: "defs:" });
const owner = defineComponent({
  name: "owner",
  schema: ownSchema,
  functions: {
    defs: { wrote: ownMigrations.define({ table: "log", migrateOne: () => ({ text: "the component's" }) }) },
    lib: {
      go: own.mutation({
        args: {},
        handler: (ctx): unknown => {
          ctx.db.insert("log", { text: "" });
          return ownMigrations.runOne(ctx as never, ref("wrote"));
        },
      }),
      nope: own.mutation({ args: {}, handler: (ctx): unknown => ownMigrations.runOne(ctx as never, ref("nope")) }),
      statuses: own.mutation({ args: {}, handler: (ctx): unknown => ownMigrations.getStatus(ctx as never, {}) }),
      texts: own.query({ args: {}, handler: (ctx): string[] => ctx.db.query("log").collect().map((r) => r.text) }),
    },
  },
}).use(migrations);

let h: ReturnType<typeof shard>;
beforeEach(() => {
  probe.failAt = -1;
  probe.seen = [];
  h = shard();
});

describe("a run", () => {
  test("runs its first batch in the call and the rest on the scheduler", () => {
    h.seed(5);
    const started = h.mutate((ctx) => m.runOne(ctx, ref("plan")));
    expect(started).toMatchObject({ name: "defs:plan", state: "inProgress", processed: 2, isDone: false, latestStart: T0 });
    expect(started.cursor).toEqual(expect.any(String));
    expect(h.orgs().map((o) => o.plan ?? null)).toEqual(["free", "free", null, null, null]);
    h.advance(10);
    expect(h.drain()).toBe(1);
    expect(h.status("plan")).toEqual({ name: "defs:plan", state: "success", processed: 5, isDone: true, cursor: null, latestStart: T0, latestEnd: T0 + 10 });
  });

  test("a done one is left alone; reset and cursor: null start over, a cursor goes on from there", () => {
    h.seed(4);
    const { cursor } = h.mutate((ctx) => m.runOne(ctx, ref("plan")));
    h.drain();
    probe.seen = [];
    h.advance(10);
    expect(h.mutate((ctx) => m.runOne(ctx, ref("plan")))).toMatchObject({ isDone: true, latestStart: T0 });
    expect(probe.seen).toEqual([]);
    for (const opts of [{ reset: true }, { cursor: null }]) {
      probe.seen = [];
      expect(h.mutate((ctx) => m.runOne(ctx, ref("plan"), opts))).toMatchObject({ processed: 2, latestStart: T0 + 10 });
      h.drain();
      expect(probe.seen).toEqual([0, 1, 2, 3]);
    }
    probe.seen = [];
    expect(h.mutate((ctx) => m.runOne(ctx, ref("plan"), { cursor: cursor! }))).toMatchObject({ processed: 2, isDone: true, state: "success" });
    expect(probe.seen).toEqual([2, 3]);
  });

  test("the stored cursor, given back, is a resume: the counters go on", () => {
    h.seed(7);
    const one = (cursor?: string | null) => h.mutate((ctx) => ctx.runMutation(unsafeRef<"mutation">("@migrations/lib:migrate"), { name: "defs:plan", fnHandle: "&defs:plan", batchSize: 2, oneBatchOnly: true, dryRun: false, ...(cursor !== undefined ? { cursor } : {}) }) as MigrationStatus);
    const first = one();
    h.advance(10);
    const second = one(first.cursor);
    expect(second).toMatchObject({ processed: 4, latestStart: T0 });
    expect(probe.seen).toEqual([0, 1, 2, 3]);
    // Another cursor, or null, starts over from there.
    expect(one(first.cursor)).toMatchObject({ processed: 2, latestStart: T0 + 10 });
    expect(one(null)).toMatchObject({ processed: 2, latestStart: T0 + 10 });
  });

  test("one that is running is left alone, with reset too", () => {
    h.seed(9);
    h.mutate((ctx) => m.runOne(ctx, ref("plan")));
    const again = h.mutate((ctx) => m.runOne(ctx, ref("plan"), { reset: true }));
    expect(again).toMatchObject({ state: "inProgress", processed: 2 });
    expect(h.jobs()).toHaveLength(1);
  });

  test("a batch that throws leaves it failed with nothing of that batch; the next run goes on from there", () => {
    h.seed(5);
    probe.failAt = 3;
    h.mutate((ctx) => m.runOne(ctx, ref("plan")));
    h.drain();
    const failed = h.status("plan");
    expect(failed).toMatchObject({ state: "failed", error: "cannot migrate 3", processed: 2, isDone: false });
    expect(Object.keys(failed)).not.toContain("batchSize");
    expect(h.orgs().map((o) => o.plan ?? null)).toEqual(["free", "free", null, null, null]);
    probe.failAt = -1;
    probe.seen = [];
    expect(h.mutate((ctx) => m.runOne(ctx, ref("plan")))).toMatchObject({ processed: 4 });
    h.drain();
    expect(probe.seen).toEqual([2, 3, 4]);
    expect(h.status("plan")).toMatchObject({ state: "success", processed: 5 });
  });

  test("customRange: only its documents, in its order, and without a schema option", () => {
    h.seed(3, "pro");
    h.seed(3);
    h.mutate((ctx) => m.runOne(ctx, ref("range")));
    h.drain();
    expect(probe.seen).toEqual([2, 1, 0]);
    expect(h.status("range")).toMatchObject({ processed: 3, isDone: true });
  });

  test("a job over the shard's limits goes on with less per job; a first batch over them is the caller's error", () => {
    h = shard({ documentsRead: 30 });
    h.seed(12);
    expect(() => h.mutate((ctx) => m.runOne(ctx, ref("heavy")))).toThrow(/documents/);
    expect(h.status("heavy").latestStart).toBe(0);
    h.mutate((ctx) => m.runOne(ctx, ref("heavy"), { batchSize: 4 }));
    expect(h.drain()).toBeGreaterThan(2);
    expect(h.status("heavy")).toMatchObject({ state: "success", processed: 12 });
  });

  test("a wrong batchSize or an unknown function throws, and records nothing", () => {
    h.seed(1);
    for (const batchSize of [0, -1, 1.5]) expect(() => h.mutate((ctx) => m.runOne(ctx, ref("plan"), { batchSize }))).toThrow(/batchSize must be/);
    expect(() => h.mutate((ctx) => m.runOne(ctx, ref("nope")))).toThrow("Can't find function defs:nope");
    // In a component, whose functions have its install path.
    expect(() => h.mutate((ctx) => ctx.runMutation(unsafeRef<"mutation">("@owner/lib:nope"), {}))).toThrow("Can't find function defs:nope");
    expect(h.read((ctx) => m.getStatus(ctx, {}))).toEqual([]);
    expect(h.mutate((ctx) => ctx.runMutation(unsafeRef<"mutation">("@owner/lib:statuses"), {}))).toEqual([]);
  });

  test("a batchSize of define or defaultBatchSize that no run could use throws there", () => {
    for (const batchSize of [0, 2.5, 5000]) {
      expect(() => m.define({ table: "orgs", batchSize, migrateOne: () => {} })).toThrow(/batchSize must be an integer in 1\.\.4096/);
      expect(() => new Migrations(m.component, { defaultBatchSize: batchSize })).toThrow(/batchSize must be an integer in 1\.\.4096/);
    }
  });

  test("an async migrateOne is refused by name, and nothing of it is written", () => {
    h.seed(1);
    expect(h.mutate((ctx) => m.runOne(ctx, ref("isAsync")))).toMatchObject({ state: "failed", error: expect.stringContaining("a mutation is synchronous") });
    expect(h.orgs()[0]!.seats).toBeUndefined();
  });

  test("called directly, a migration refuses and says how to start it", () => {
    h.seed(1);
    expect(() => h.call("defs:plan", {})).toThrow(/was called directly: start it with/);
    expect(() => h.call("defs:plan", { cursor: null, dryRun: false })).toThrow(/was called directly/);
    expect(h.call("defs:plan", { cursor: null, oneBatchOnly: true })).toMatchObject({ processed: 1, isDone: true });
    expect(h.orgs()[0]!.plan).toBe("free");
    expect(() => h.call("defs:seats", { dryRun: false, oneBatchOnly: true })).toThrow("Cursor must be specified");
  });
});

describe("a series", () => {
  const all = (ctx: MutationCtx<DM>) => m.runSerially(ctx, [ref("plan"), ref("seats"), ref("range")]);

  test("one after the other; a done one is skipped", () => {
    h.seed(5);
    h.mutate((ctx) => m.runOne(ctx, ref("seats")));
    h.drain();
    h.advance(10);
    expect(h.mutate(all)).toMatchObject({ name: "defs:plan", next: ["defs:seats", "defs:range"] });
    h.drain();
    expect(h.status("plan")).toMatchObject({ isDone: true });
    expect(h.status("seats")).toMatchObject({ isDone: true, latestStart: T0 });
    expect(h.status("range")).toMatchObject({ isDone: true, latestStart: T0 + 10 });
  });

  test("it ends at one that fails; the same call goes on from there", () => {
    h.seed(5);
    probe.failAt = 4;
    h.mutate(all);
    h.drain();
    expect(h.status("plan")).toMatchObject({ state: "failed" });
    expect(h.status("seats")).toMatchObject({ state: "unknown", latestStart: 0 });
    probe.failAt = -1;
    h.mutate(all);
    h.drain();
    expect(["plan", "seats", "range"].map((n) => h.status(n).state)).toEqual(["success", "success", "success"]);
  });

  test("nothing starts while one of them runs: the answer is the last one that does", () => {
    h.seed(9);
    h.mutate((ctx) => m.runOne(ctx, ref("seats")));
    expect(h.mutate(all)).toMatchObject({ name: "defs:seats", state: "inProgress" });
    expect(h.status("plan").state).toBe("unknown");
    h.mutate((ctx) => m.runOne(ctx, ref("plan")));
    expect(h.mutate(all)).toMatchObject({ name: "defs:seats" });
    // With reset only the first one is looked at, as in Convex: the series ends when it gets to the one that runs.
    h.mutate((ctx) => m.cancel(ctx, "plan"));
    const [seats] = h.jobs();
    h.call("defs:runAll", { reset: true });
    h.jobs().reverse(); // the series first
    h.step();
    expect(h.status("plan")).toMatchObject({ isDone: true });
    expect(h.status("seats")).toMatchObject({ state: "inProgress", processed: 3 });
    expect(h.jobs()).toEqual([seats]);
  });

  test("batchSize and reset go down the series", () => {
    h.seed(4);
    h.mutate(all);
    h.drain();
    probe.seen = [];
    h.advance(10);
    h.call("defs:runAll", { batchSize: 1, reset: true, next: ["range"] });
    h.drain();
    for (const n of ["plan", "seats", "range"]) expect(h.status(n)).toMatchObject({ isDone: true, latestStart: T0 + 10 });
    h.advance(10);
    // Without reset the done ones are only skipped.
    h.call("defs:runAll", { next: ["range"] });
    h.drain();
    expect(h.status("seats").latestStart).toBe(T0 + 10);
    h.seed(40);
    h.call("defs:runAll", { batchSize: 1, reset: true });
    while (h.status("seats").state !== "inProgress") h.step();
    expect(h.status("seats").batchSize).toBe(1);
  });

  test("of no migration it does nothing", () => {
    expect(h.mutate((ctx) => m.runSerially(ctx, []) ?? null)).toBeNull();
  });
});

describe("runner", () => {
  test("of one, of a series, and of the one named by fn", () => {
    h.seed(2);
    expect(h.call("defs:runPlan")).toMatchObject({ Name: "defs:plan", Status: "Migration was started and finished in one batch.", processed: 2, toStartOver: `{"reset":true}` });
    h.advance(1);
    expect(h.call("defs:runPlan")).toMatchObject({ Status: "Migration already done." });
    expect(h.call("defs:run", { fn: "seats" })).toMatchObject({ Name: "defs:seats" });
    h.advance(1);
    expect(h.call("defs:run", { fn: "defs:seats" })).toMatchObject({ Name: "defs:seats", Status: "Migration already done." });
    expect(h.call("defs:runAll", { next: ["range"], reset: true, batchSize: 1 })).toMatchObject({
      Name: "defs:plan",
      Status: "Migration started.",
      nextUp: ["defs:seats", "defs:range"],
      toCancel: "ember migrations cancel defs:plan",
      toMonitorStatus: "ember migrations status defs:plan",
    });
    h.drain();
    expect(h.status("range").isDone).toBe(true);
  });

  test("without a migration, or with two, it says so", () => {
    expect(() => h.call("defs:run")).toThrow("Specify the migration");
    expect(() => h.call("defs:runPlan", { fn: "seats" })).toThrow("Specify only one of fn or specificMigration");
  });

  test("a failed first batch is in the report", () => {
    h.seed(1);
    probe.failAt = 0;
    expect(h.call("defs:runPlan", { cursor: null })).toMatchObject({ Status: "Migration failed: cannot migrate 0", toStartOver: `{"reset":true}` });
  });

  test("oneBatchOnly: a batch per call, nothing on the scheduler, unknown in between; any other run goes on from there", () => {
    h.seed(7);
    h.call("defs:runAll", { oneBatchOnly: true });
    expect(h.status("plan")).toMatchObject({ state: "unknown", processed: 2, isDone: false });
    h.call("defs:runAll", { oneBatchOnly: true, batchSize: 2 });
    expect(h.status("plan")).toMatchObject({ state: "unknown", processed: 4 });
    expect(Object.keys(h.status("plan"))).not.toContain("batchSize");
    expect(h.jobs()).toEqual([]);
    h.call("defs:runPlan");
    expect(h.status("plan")).toMatchObject({ state: "inProgress", processed: 6 });
    h.mutate((ctx) => m.cancel(ctx, "plan"));
    expect(h.status("plan").state).toBe("canceled");
  });

  test("one paused by oneBatchOnly goes on with ember migrations run too", () => {
    h.seed(5);
    h.call("defs:runPlan", { oneBatchOnly: true });
    const r = h.mutate((ctx) => main.run(ctx, "defs:plan") as { status: MainStatus });
    expect(r.status).toMatchObject({ status: "running", processed: 2 });
    h.drain();
    expect(h.status("plan")).toMatchObject({ state: "success", processed: 5 });
  });
});

describe("dryRun", () => {
  test("runOne throws what it would have done, and nothing is written", () => {
    h.seed(3);
    const dry = (opts: object) => {
      try {
        h.mutate((ctx) => m.runOne(ctx, ref("plan"), { dryRun: true, ...opts }));
      } catch (e) {
        return (e as { data: { kind: string; status: object } }).data;
      }
      throw new Error("it did not throw");
    };
    vi.spyOn(console, "debug").mockImplementation(() => {});
    expect(dry({})).toMatchObject({ kind: "DRY RUN", status: { name: "defs:plan", processed: 2, isDone: false, state: "unknown", cursor: expect.any(String) } });
    expect(console.debug).toHaveBeenCalledWith("DRY RUN: Example change", { before: expect.objectContaining({ n: 0 }), after: expect.objectContaining({ plan: "free" }) });
    expect(dry({ batchSize: 9 })).toMatchObject({ status: { processed: 3, isDone: true, state: "success", cursor: null } });
    probe.failAt = 1;
    expect(dry({})).toMatchObject({ status: { state: "failed", error: "cannot migrate 1", processed: 0 } });
    vi.restoreAllMocks();
    expect(h.orgs().every((o) => o.plan === undefined)).toBe(true);
    expect(h.status("plan").latestStart).toBe(0);
    expect(h.jobs()).toEqual([]);
  });

  test("a runner answers with the report; of a done migration it needs reset or a cursor", () => {
    h.seed(3);
    expect(h.call("defs:runAll", { dryRun: true })).toMatchObject({ DryRun: "No changes were committed.", Status: "DRY RUN: Migration started.", processed: 2, nextUp: ["defs:seats"] });
    h.call("defs:runPlan");
    h.drain();
    expect(() => h.call("defs:runPlan", { dryRun: true })).toThrow(/is done, so there is nothing to try/);
    expect(h.call("defs:runPlan", { dryRun: true, reset: true })).toMatchObject({ processed: 2 });
    expect(h.status("plan")).toMatchObject({ processed: 3, isDone: true });
  });

  test("it goes on from the cursor of an unfinished run", () => {
    h.seed(5);
    h.call("defs:runPlan", { oneBatchOnly: true });
    probe.seen = [];
    expect(h.call("defs:runPlan", { dryRun: true })).toMatchObject({ processed: 4 });
    expect(probe.seen).toEqual([2, 3]);
    expect(h.status("plan").processed).toBe(2);
  });
});

describe("status and cancel", () => {
  test("getStatus: the names given, last one first; without names the newest, oldest first", () => {
    h.seed(1);
    for (const n of ["plan", "seats", "range"]) h.mutate((ctx) => m.runOne(ctx, ref(n)));
    const names = (o: Parameters<typeof m.getStatus>[1]) => h.read((ctx) => m.getStatus(ctx, o)).map((s) => s.name.slice(5));
    expect(names({ migrations: ["plan", ref("seats"), "nope"] })).toEqual(["nope", "seats", "plan"]);
    expect(names({})).toEqual(["plan", "seats", "range"]);
    expect(names({ limit: 2 })).toEqual(["seats", "range"]);
  });

  test("cancel stops it with what it had left; a new run goes on from the cursor", () => {
    h.seed(9);
    h.mutate((ctx) => m.runSerially(ctx, [ref("plan"), ref("seats")]));
    expect(h.mutate((ctx) => m.cancel(ctx, "plan"))).toMatchObject({ state: "canceled", processed: 2, next: ["defs:seats"] });
    expect(h.jobs()).toEqual([]);
    expect(h.status("plan")).toMatchObject({ state: "canceled", processed: 2, isDone: false });
    probe.seen = [];
    h.mutate((ctx) => m.runOne(ctx, ref("plan")));
    h.drain();
    expect(probe.seen).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(h.status("seats").state).toBe("unknown");
    // Done: as it was.
    expect(h.mutate((ctx) => m.cancel(ctx, ref("plan")))).toMatchObject({ state: "success", isDone: true });
    expect(() => h.mutate((ctx) => m.cancel(ctx, "nope"))).toThrow("Migration defs:nope not found");
  });

  test("cancelAll: every one that runs; what is not done is answered as it is", () => {
    h.seed(9);
    h.mutate((ctx) => m.runOne(ctx, ref("plan")));
    h.mutate((ctx) => m.runOne(ctx, ref("seats")));
    h.call("defs:run", { fn: "range", oneBatchOnly: true });
    h.mutate((ctx) => m.runOne(ctx, ref("wrote")));
    expect(h.mutate((ctx) => m.cancelAll(ctx)).map((s) => [s.name, s.state])).toEqual([["defs:plan", "canceled"], ["defs:seats", "canceled"], ["defs:range", "unknown"]]);
    expect(h.jobs()).toEqual([]);
    expect(h.status("wrote").state).toBe("success");
  });

  test.each([["canceled", "canceled"], ["failed", "failed"], ["success", "unknown"]] as const)("a job %s from outside: the migration is %s, not running, and a new run goes on", (kind, state) => {
    h.seed(5);
    h.mutate((ctx) => m.runOne(ctx, ref("plan")));
    h.end(h.jobs()[0]!.id, kind);
    expect(h.status("plan")).toMatchObject({ state, processed: 2 });
    expect(h.mutate((ctx) => m.cancel(ctx, "plan")).state).toBe(state);
    expect(h.mutate((ctx) => m.runOne(ctx, ref("plan")))).toMatchObject({ state: "inProgress", processed: 4 });
    h.drain();
    expect(h.status("plan")).toMatchObject({ state: "success", processed: 5 });
  });
});

describe("runToCompletion", () => {
  const go = (opts: Parameters<typeof runToCompletion>[3] = {}, name = "plan") => h.mutate((ctx) => runToCompletion(ctx, m.component, ref(name), opts));

  test("every batch in the call, none on the scheduler; it goes on from the stored cursor", () => {
    h.seed(7);
    h.call("defs:runPlan", { oneBatchOnly: true });
    probe.seen = [];
    expect(go()).toMatchObject({ state: "success", processed: 7 });
    expect(probe.seen).toEqual([2, 3, 4, 5, 6]);
    expect(go({ cursor: null, batchSize: 3 })).toMatchObject({ processed: 7, isDone: true });
    expect(h.jobs()).toEqual([]);
  });

  test("it throws the error of a batch, and leaves one that is running alone", () => {
    h.seed(7);
    probe.failAt = 3;
    expect(() => go()).toThrow("cannot migrate 3");
    probe.failAt = -1;
    h.mutate((ctx) => m.runOne(ctx, ref("plan")));
    expect(go()).toMatchObject({ state: "inProgress", processed: 2 });
  });
});

test("in a component its migrations are its own functions, not the app's of the same name", () => {
  h.mutate((ctx) => ctx.db.insert("log", { text: "the app's" }));
  expect(h.mutate((ctx) => ctx.runMutation(unsafeRef<"mutation">("@owner/lib:go"), {}))).toMatchObject({ state: "success", processed: 1 });
  expect(h.read((ctx) => ctx.runQuery(unsafeRef<"query">("@owner/lib:texts"), {}))).toEqual(["the component's"]);
  expect(h.read((ctx) => ctx.db.query("log").collect())[0]!.text).toBe("the app's");
});

test("a job runs up to STEP_BATCHES batches", () => {
  h.seed(2 * STEP_BATCHES + 4);
  h.mutate((ctx) => m.runOne(ctx, ref("plan")));
  h.step();
  expect(h.status("plan").processed).toBe(2 + 2 * STEP_BATCHES);
});

test("the main entry bundles nothing of /convex", async () => {
  const inputs = async (from: string) => {
    const r = await esbuild.build({
      stdin: { contents: `export * from ${JSON.stringify(from)}`, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
      bundle: true,
      write: false,
      format: "esm",
      conditions: ["@freecorps/ember-source"],
      metafile: true,
      logLevel: "silent",
    });
    return Object.keys(r.metafile.inputs).filter((f) => /src\/convex/.test(f));
  };
  expect(await inputs("./src/index.ts")).toEqual([]);
  expect(await inputs("./src/convex.ts")).toHaveLength(1);
});
