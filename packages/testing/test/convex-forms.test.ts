// The other call forms of convex-test 0.0.76 (#242): `convexTest({ schema, modules })`, functions written in the call,
// `ctx.db.system`, `TestConvex<typeof schema>`, and `finishAllScheduledFunctions` while a function waits for a timer.
// What is not supported says what to do. The app is a gym.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actionGeneric as action,
  anyApi,
  DEFAULT_LIMITS,
  defineApp,
  defineSchema,
  defineShard,
  defineTable,
  internalActionGeneric as internalAction,
  internalMutationGeneric as internalMutation,
  MAX_LIMITS,
  mutationGeneric as mutation,
  queryGeneric as query,
  unsafeRef,
  v,
  type ApiFromModules,
  type AppDefinition,
  type DataModelFromSchema,
} from "@freecorps/ember-server";
import { convexTest, defineTestApp, type ComponentRegistration, type ConvexTestOptions, type TestConvex, type TestConvexForDataModel, type TestConvexForDataModelAndIdentity, type TestConvexRoot } from "../src/convex-test.ts";
import { harnessCatalog } from "../src/catalog-layout.ts";

const schema = defineSchema({
  shards: { gym: defineShard({ key: v.string() }) },
  tables: {
    classes: defineTable({ name: v.string(), seats: v.number() }).index("by_name", ["name"]),
    posters: defineTable({ file: v.optional(v.file()) }),
  },
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const gym = {
  names: query({ handler: (ctx) => ctx.db.query("classes").collect().map((c) => c.name) }),
  add: mutation({ args: { name: v.string() }, handler: (ctx, { name }) => ctx.db.insert("classes", { name, seats: 1 }) }),
  addLater: mutation({ args: { name: v.string(), ms: v.number() }, handler: (ctx, { name, ms }) => ctx.scheduler.runAfter(ms, unsafeRef<"mutation">("gym:add"), { name }) }),
  me: query({ handler: (ctx) => ctx.auth.getUserIdentity()?.subject ?? null }),
  /** Waits an hour, as one that retries does, and then writes. */
  slow: internalAction({
    args: { name: v.string() },
    handler: async (ctx, { name }) => {
      await sleep(3_600_000);
      await ctx.runMutation(unsafeRef<"mutation">("gym:add"), { name });
    },
  }),
  startSlow: mutation({ args: { name: v.string() }, handler: (ctx, a) => ctx.scheduler.runAfter(1000, unsafeRef<"action">("gym:slow"), a) }),
  broken: internalMutation({ handler: () => {
    throw new TypeError("no such class");
  } }),
  brokenAction: internalAction({ handler: async (ctx) => {
    await ctx.runMutation(unsafeRef<"mutation">("gym:broken"), {});
  } }),
  start: mutation({ args: { fn: v.string() }, handler: (ctx, { fn }) => ctx.scheduler.runAfter(0, unsafeRef<"mutation">(fn), {}) }),
  system: action({ handler: async () => null }),
  drop: mutation({ args: { file: v.string() }, handler: (ctx, { file }) => ctx.storage.delete(file) }),
  readsSystem: query({ handler: (ctx) => typeof (ctx.db as { system?: unknown }).system }),
};
const api = anyApi as unknown as ApiFromModules<{ gym: typeof gym }>;

const open: Array<{ close(): void }> = [];
const start = (opts?: ConvexTestOptions) => {
  const t = convexTest(schema, { gym }, opts);
  open.push(t);
  return t;
};
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  harnessCatalog.layout = "global";
  for (const t of open.splice(0)) t.close();
});

describe("convexTest({ schema, modules })", () => {
  it("is convexTest(schema, modules), with Ember's options in the same object", async () => {
    using t = convexTest({ schema, modules: { gym }, transactionLimits: false, defaultShard: "gym:north", limits: { rowsWritten: 1 } });
    await t.mutation(api.gym.add, { name: "yoga" });
    expect(await t.query(api.gym.names, {})).toEqual(["yoga"]);
    expect(await t.query(api.gym.names, {}, { shard: "gym:south" })).toEqual([]);
    await expect(t.run((ctx) => [1, 2].forEach((seats) => ctx.db.insert("classes", { name: "x", seats })))).rejects.toMatchObject({ code: "TooManyWrites" });
  });

  it("transactionLimits: true: the app's limits, which hold without it too", async () => {
    using t = convexTest({ schema, modules: { gym }, transactionLimits: true, limits: { rowsWritten: 1 } });
    await expect(t.run((ctx) => [1, 2].forEach((seats) => ctx.db.insert("classes", { name: "x", seats })))).rejects.toMatchObject({ code: "TooManyWrites" });
  });

  describe("transactionLimits with values", () => {
    const seed = (n: number) => (ctx: { db: { insert(table: "classes", doc: { name: string; seats: number }): unknown } }) => {
      for (let seats = 0; seats < n; seats++) ctx.db.insert("classes", { name: `yoga ${seats}`, seats });
    };

    it("documentsRead, bytesRead and bytesWritten are the app's limits: for the error, and for what is left", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      using t = convexTest({ schema, modules: { gym }, transactionLimits: { documentsRead: 10.5, bytesRead: 5000, bytesWritten: 4000 } });
      await t.run(seed(10));
      const left = await t.run((ctx) => {
        ctx.db.query("classes").take(3);
        const { documentsRead, bytesRead, bytesWritten } = ctx.meta.getTransactionMetrics();
        return [documentsRead, bytesRead.used + bytesRead.remaining, bytesWritten];
      });
      expect(left).toEqual([{ used: 3, remaining: 7 }, 5000, { used: 0, remaining: 4000 }]);
      expect(await t.query(api.gym.names, {})).toHaveLength(10);
      await t.run(seed(1));
      await expect(t.query(api.gym.names, {})).rejects.toMatchObject({ code: "TooManyDocumentsRead" });
      await expect(t.run((ctx) => ctx.db.insert("classes", { name: "x".repeat(4001), seats: 1 }))).rejects.toMatchObject({ code: "TooManyBytesWritten" });
      await t.run((ctx) => ctx.db.insert("classes", { name: "x".repeat(3000), seats: 100 }));
      await t.run((ctx) => ctx.db.insert("classes", { name: "x".repeat(3000), seats: 101 }));
      await expect(t.run((ctx) => ctx.db.query("classes").order("desc").take(2))).rejects.toMatchObject({ code: "TooManyBytesRead" });
      expect(warn).not.toHaveBeenCalled();
    });

    it("the limit of documents is not hidden by that of SQLite rows, and `limits` goes before both", async () => {
      const metrics = async (transactionLimits: object, limits?: object, app?: AppDefinition) => {
        using t = convexTest({ schema, transactionLimits, ...(limits ? { limits } : {}), ...(app ? { app } : {}) });
        return await t.run((ctx) => {
          const m = ctx.meta.getTransactionMetrics();
          return [m.documentsRead.remaining, m.rowsRead.remaining, m.rowsWritten.remaining];
        });
      };
      expect(await metrics({ documentsRead: 100 })).toEqual([100, DEFAULT_LIMITS.rowsRead, DEFAULT_LIMITS.rowsWritten]);
      expect(await metrics({ documentsRead: 32_000 })).toEqual([32_000, 128_000, DEFAULT_LIMITS.rowsWritten]);
      expect(await metrics({ documentsRead: 100 }, undefined, defineApp({ limits: { rowsRead: 150, rowsWritten: 7 } }))).toEqual([100, 400, 7]);
      expect(await metrics({ documentsRead: 100, rowsRead: 150 })).toEqual([100, 150, DEFAULT_LIMITS.rowsWritten]);
      expect(await metrics({ documentsRead: 100 }, { documentsRead: 50, rowsRead: 60, rowsWritten: undefined })).toEqual([50, 60, DEFAULT_LIMITS.rowsWritten]);
      // More than Ember can give: what it can.
      for (const most of [MAX_LIMITS.documentsRead + 1, Infinity]) expect(await metrics({ documentsRead: most, rowsWritten: most })).toEqual([MAX_LIMITS.documentsRead, MAX_LIMITS.rowsRead, MAX_LIMITS.rowsWritten]);
      expect(await metrics({})).toEqual([DEFAULT_LIMITS.documentsRead, DEFAULT_LIMITS.rowsRead, DEFAULT_LIMITS.rowsWritten]);
    });

    it("what Ember has no limit of checks nothing, and one warning names it", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      using t = convexTest({ schema, modules: { gym }, transactionLimits: { databaseQueries: 1, documentsWritten: 2, functionsScheduled: 1, scheduledFunctionArgsBytes: 1, documentsRead: 100 } });
      await t.run(seed(5));
      expect(await t.query(api.gym.names, {})).toHaveLength(5);
      const left = await t.run((ctx) => {
        const m = ctx.meta.getTransactionMetrics();
        return [m.databaseQueries, m.documentsWritten, m.functionsScheduled, m.scheduledFunctionArgsBytes].map((x) => x.remaining === Infinity);
      });
      expect(left).toEqual([true, true, true, true]);
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/transactionLimits\.databaseQueries, \.documentsWritten, \.functionsScheduled, \.scheduledFunctionArgsBytes check nothing/)]]);
      using _ = convexTest({ schema, transactionLimits: { filesRead: 1, databaseQueries: undefined } as never });
      expect(warn.mock.calls.slice(1)).toEqual([[expect.stringMatching(/transactionLimits\.filesRead checks nothing/)]]);
    });

    it("another name, or what is no number of 1 or more, is an error", () => {
      for (const [given, says] of [[{ documentRead: 1 }, /unknown transactionLimits\.documentRead \(known: .*documentsRead/], [{ bytesRead: 0 }, /bytesRead must be a number of 1 or more/], [{ bytesRead: NaN }, /1 or more/], [{ bytesRead: "9" }, /1 or more/], ["yes", /a boolean or an object/], [[1], /a boolean or an object/]] as const) {
        expect(() => convexTest({ schema, transactionLimits: given as never }), String(says)).toThrow(says);
      }
    });
  });

  it("no schema, no modules: an error that says what to do", async () => {
    for (const none of [() => convexTest(undefined as never), () => convexTest({ modules: { gym } } as never)]) expect(none).toThrow(/no schema.*ember\/schema\.ts/);
    using t = convexTest(schema);
    for (const call of [t.query(api.gym.names, {}), t.mutation(api.gym.add, { name: "x" }), t.action(api.gym.system, {})]) await expect(call).rejects.toThrow(/given no modules.*import\.meta\.glob/);
    expect(await t.run((ctx) => ctx.db.query("classes").collect())).toEqual([]);
  });

  it("withRequestMetadata, jwks, defineTestApp: the same", async () => {
    const t = start();
    expect(() => t.withRequestMetadata({ ip: "203.0.113.1" })).toThrow(/t\.withRequestMetadata is not supported.*t\.fetch\(path, \{ headers \}\)/);
    expect(() => t.jwks()).toThrow(/t\.jwks is not supported.*signJwt/);
    expect(() => defineTestApp({ schema })).toThrow(/defineTestApp is not supported.*call convexTest in each test.*ember\.config\.ts.*`app`/);
  });
});

describe("functions written in the call", () => {
  it("t.query reads, and awaits; what it is given to write with is nothing", async () => {
    const t = start();
    await t.mutation(api.gym.add, { name: "yoga" });
    const seen = await t.withIdentity({ subject: "ana" }).query(async (ctx, args) => {
      const first = await ctx.db.query("classes").withIndex("by_name", (q) => q.eq("name", "yoga")).first();
      await sleep(1);
      return { first: first?.name, me: ctx.auth.getUserIdentity()?.subject, nested: await ctx.runQuery(api.gym.me, {}), args, jobs: ctx.scheduler.list().length };
    }, { a: 1 });
    expect(seen).toEqual({ first: "yoga", me: "ana", nested: "ana", args: { a: 1 }, jobs: 0 });
    const members = await t.query((ctx) => [Object.keys(ctx).sort(), Object.keys(ctx.db).sort(), Object.keys(ctx.scheduler).sort(), Object.keys(ctx.storage).sort()]);
    expect(members).toEqual([["auth", "db", "meta", "now", "runQuery", "scheduler", "storage"], ["aggregate", "get", "normalizeId", "query", "replicaStatus", "sql", "system"], ["get", "list"], ["getMetadata", "getUrl"]]);
    // (As in Convex: the type has no `insert`, nor has the object.)
    await expect(t.query((ctx) => (ctx.db as unknown as { insert(t: string, d: object): void }).insert("classes", {}))).rejects.toThrow("insert is not a function");
  });

  it("t.mutation is one transaction: kept whole, with its jobs, or undone whole", async () => {
    vi.useFakeTimers();
    const t = start();
    const id = await t.mutation(async (ctx) => {
      await ctx.db.insert("classes", { name: "yoga", seats: 1 });
      await Promise.resolve();
      return ctx.scheduler.runAfter(10, unsafeRef<"mutation">("gym:add"), { name: "boxing" });
    });
    expect(await t.query(api.gym.names, {})).toEqual(["yoga"]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.gym.names, {})).toEqual(["yoga", "boxing"]);
    expect(await t.query((ctx) => ctx.db.system.get(id))).toMatchObject({ _id: id, state: { kind: "success" } });
    await expect(
      t.mutation(async (ctx) => {
        await ctx.db.insert("classes", { name: "lost", seats: 1 });
        await Promise.resolve();
        throw new Error("changed my mind");
      }),
    ).rejects.toThrow("changed my mind");
    // An answer that has no encoded form fails it too, as it does one of the app's.
    await expect(t.mutation((ctx) => (ctx.db.insert("classes", { name: "lost", seats: 1 }), () => 1))).rejects.toThrow(/given to t\.mutation cannot be encoded/);
    expect(await t.query(api.gym.names, {})).toEqual(["yoga", "boxing"]);
    expect(await t.mutation((ctx) => Object.keys(ctx.storage).includes("store"))).toBe(false);
  });

  it("t.action calls the app, outside a transaction", async () => {
    const t = start();
    const names = await t.action(async (ctx, args) => {
      await ctx.runMutation(api.gym.add, args as { name: string });
      return ctx.runQuery(api.gym.names, {});
    }, { name: "yoga" });
    expect(names).toEqual(["yoga"]);
    expect(await t.withIdentity({ subject: "ana" }).action(async (ctx) => (await ctx.auth.getUserIdentity())?.subject)).toBe("ana");
    await expect(t.action(async () => () => 1)).rejects.toThrow(/given to t\.action cannot be encoded/);
  });

  it("each runs in the shard of the options, and waits for nothing inside another", async () => {
    const t = start();
    await t.mutation((ctx) => ctx.db.insert("classes", { name: "yoga", seats: 1 }), {}, { shard: "gym:north" });
    const names = async (shard: string) => [await t.query((ctx) => ctx.db.query("classes").collect().length, {}, { shard }), await t.action(async (ctx) => (await ctx.runQuery(api.gym.names, {})).length, {}, { shard })];
    expect([await names("gym:north"), await names("global:main")]).toEqual([[1, 1], [0, 0]]);
    await expect(t.query(async () => t.query(api.gym.names, {}))).rejects.toThrow(/t\.query inside .*a function given to t\.mutation or t\.query/);
  });
});

describe("ctx.db.system", () => {
  it("_scheduled_functions: Convex's documents, in each state", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const print = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = start();
    const [soon, bad] = [await t.mutation(api.gym.addLater, { name: "yoga", ms: 10 }), await t.mutation(api.gym.start, { fn: "gym:broken" })];
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.setSystemTime(2_000_000);
    const late = await t.mutation(api.gym.addLater, { name: "boxing", ms: 500 });
    const { all, pending, last } = await t.run(async (ctx) => {
      const jobs = () => ctx.db.system.query("_scheduled_functions");
      return {
        all: await jobs().collect(),
        pending: await jobs().filter((q) => q.eq(q.field("state.kind"), "pending")).unique(),
        last: await jobs().order("desc").first(),
      };
    });
    expect(all).toEqual([
      { _id: soon, _creationTime: 1_000_000, name: "gym:add", args: [{ name: "yoga" }], scheduledTime: 1_000_010, completedTime: expect.any(Number), state: { kind: "success" } },
      { _id: bad, _creationTime: 1_000_000, name: "gym:broken", args: [{}], scheduledTime: 1_000_000, completedTime: expect.any(Number), state: { kind: "failed", error: expect.stringContaining("no such class") } },
      { _id: late, _creationTime: 2_000_000, name: "gym:add", args: [{ name: "boxing" }], scheduledTime: 2_000_500, state: { kind: "pending" } },
    ]);
    expect([pending, last]).toEqual([all[2], all[2]]);
    expect(print).toHaveBeenCalledOnce();
    // One that this very transaction schedules is there, and gone when it is undone.
    await expect(t.run((ctx) => {
      const id = ctx.scheduler.runAfter(5, unsafeRef<"mutation">("gym:add"), { name: "x" });
      expect(ctx.db.system.get("_scheduled_functions", id)).toMatchObject({ _id: id, state: { kind: "pending" } });
      expect([...ctx.db.system.query("_scheduled_functions")]).toHaveLength(4);
      throw new Error("undone");
    })).rejects.toThrow("undone");
    expect(await t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(10).length)).toBe(3);
  });

  it("_storage: the files that are there, not one that was deleted or is not uploaded yet", async () => {
    const t = start();
    const [a, b] = await t.run(async (ctx) => [await ctx.storage.store(new Blob(["one"], { type: "text/plain" })), await ctx.storage.store(new Blob(["two!"]))] as const);
    const files = () => t.query((ctx) => ctx.db.system.query("_storage").collect());
    const sha256 = expect.stringMatching(/^[0-9a-f]{64}$/) as string;
    expect((await files()).sort((x, y) => x.size - y.size)).toEqual([{ _id: a, _creationTime: expect.any(Number), size: 3, sha256, contentType: "text/plain" }, { _id: b, _creationTime: expect.any(Number), size: 4, sha256 }]);
    const pending = await t.mutation((ctx) => ctx.storage.generateUploadUrl().storageId);
    await t.mutation(api.gym.drop, { file: a });
    expect((await files()).map((f) => f._id)).toEqual([b]);
    expect(await t.query((ctx) => [a, b, pending].map((id) => ctx.db.system.get("_storage", id)?.size ?? null))).toEqual([null, 4, null]);
    expect(await t.query((ctx) => [ctx.db.system.normalizeId("_storage", b), ctx.db.system.normalizeId("_scheduled_functions", b)])).toEqual([b, null]);
  });

  it("another table, an id of another one, and what it does not do: errors", async () => {
    const t = start();
    const id = await t.mutation(api.gym.add, { name: "yoga" });
    const fails = (fn: (system: Record<string, (...a: unknown[]) => unknown>) => unknown) => expect(t.run((ctx) => fn(ctx.db.system as never))).rejects;
    await fails((s) => s.query!("classes")).toThrow(/"classes" is no system table/);
    await fails((s) => s.get!(id)).toThrow(/is no id of a system table/);
    await fails((s) => s.get!("_storage", "job_1")).toThrow('"job_1" is no id of _storage');
    await fails((s) => (s.query!("_storage") as { paginate(o: object): unknown }).paginate({})).toThrow(/\.paginate is not supported.*use order, filter/);
    for (const name of ["a", "b"]) await t.mutation(api.gym.addLater, { name, ms: 3_600_000 });
    await fails((s) => (s.query!("_scheduled_functions") as { unique(): unknown }).unique()).toThrow("unique() query on _scheduled_functions returned more than one result");
  });

  it("an app's functions have none, as in production", async () => {
    expect(await start().query(api.gym.readsSystem, {})).toBe("undefined");
  });
});

describe("scheduled functions", () => {
  it("finishAllScheduledFunctions goes on moving the timers while a function waits for one", async () => {
    vi.useFakeTimers();
    const t = start();
    await t.mutation(api.gym.startSlow, { name: "yoga" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.gym.names, {})).toEqual(["yoga"]);
  });

  it("one from before the timers were faked runs when it is due, and is left out when it is not", async () => {
    const t = start();
    await t.mutation(api.gym.addLater, { name: "yoga", ms: 0 });
    await t.mutation(api.gym.addLater, { name: "boxing", ms: 3_600_000 });
    vi.useFakeTimers();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.gym.names, {})).toEqual(["yoga"]);
    expect((await t.ember()).scheduled()).toHaveLength(1);
  });

  it("timers given back meanwhile, or an advanceTimers that throws: an error, not a wait without end", async () => {
    vi.useFakeTimers();
    const t = start();
    await t.mutation(api.gym.startSlow, { name: "yoga" });
    let n = 0;
    await expect(t.finishAllScheduledFunctions(() => (n++ ? vi.useRealTimers() : vi.advanceTimersByTime(1000)))).rejects.toThrow(/timers were restored or replaced/);
    vi.useFakeTimers();
    const u = start();
    await u.mutation(api.gym.startSlow, { name: "yoga" });
    let m = 0;
    await expect(u.finishAllScheduledFunctions(() => {
      vi.advanceTimersByTime(1000);
      if (m++ > 2) throw new Error("the test's own");
    })).rejects.toThrow("the test's own");
  });

  it("one that fails is printed, with what it threw and where", async () => {
    vi.useFakeTimers();
    const print = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = start();
    for (const fn of ["gym:broken", "gym:brokenAction"]) {
      await t.mutation(api.gym.start, { fn });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(print.mock.lastCall![0]).toBe(`Error when running scheduled function ${fn}`);
      const e = print.mock.lastCall![1] as Error;
      expect([e.constructor, e.message]).toEqual([TypeError, "no such class"]);
      expect(e.stack).toContain("convex-forms.test.ts");
    }
    expect(print).toHaveBeenCalledTimes(2);
  });

  it("one that its shard put off (not registered yet) runs later, and is not lost", async () => {
    harnessCatalog.layout = "buckets";
    vi.useFakeTimers();
    const t = start({ defaultShard: "gym:north" });
    await t.mutation(api.gym.addLater, { name: "yoga", ms: 10 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(api.gym.names, {})).toEqual(["yoga"]);
    // An action needs no registration to schedule in a shard; the mutation it scheduled does.
    (await t.ember()).directory.failRegistration(1);
    await t.action(async (ctx) => ctx.onShard("gym:south").scheduler.runAfter(10, unsafeRef<"mutation">("gym:add"), { name: "boxing" }));
    vi.advanceTimersByTime(10);
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(api.gym.names, {}, { shard: "gym:south" })).toEqual([]);
    vi.advanceTimersByTime(60_000);
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(api.gym.names, {}, { shard: "gym:south" })).toEqual(["boxing"]);
  });
});

it("TestConvex<typeof schema>: a helper's `t`, with the schema's documents in `ctx.db`", async () => {
  const seats = (t: TestConvex<typeof schema>) =>
    t.run(async (ctx) => {
      const c = await ctx.db.query("classes").withIndex("by_name", (q) => q.eq("name", "yoga")).unique();
      const n: number | undefined = c?.seats;
      // @ts-expect-error a field that the table does not have
      void c?.price;
      // @ts-expect-error a table that the schema does not have
      expect(() => ctx.db.query("trainers")).toThrow();
      // @ts-expect-error the document lacks `seats`
      expect(() => ctx.db.insert("classes", { name: "x" })).toThrow();
      return n;
    });
  const any = (t: TestConvex) => t.query((ctx) => ctx.db.query("classes").collect().length);
  const t = start();
  await t.mutation(api.gym.add, { name: "yoga" });
  expect([await seats(t), await seats(t.withIdentity({ name: "Ana" })), await any(t)]).toEqual([1, 1, 1]);
});

it("the types over a data model: what convexTest and withIdentity give, for a helper that names DataModel", async () => {
  // As codegen's, of an app whose auth is replicated and that has a projection.
  type Row = { document: { _id: string }; fieldPaths: "_id"; indexes: { by_id: ["_id"] }; ext: {} };
  type DataModel = DataModelFromSchema<typeof schema> & { "projection:totals": Row; "auth:member": { document: { _id: string; _creationTime: number; userId: string }; fieldPaths: "_id" | "userId"; indexes: { by_userId: ["userId", "_creationTime"] }; ext: {} } };
  const open = (): TestConvexForDataModelAndIdentity<DataModel> => start();
  const seats = (t: TestConvexForDataModel<DataModel>) =>
    t.run(async (ctx) => {
      const n: number | undefined = (await ctx.db.query("classes").first())?.seats;
      // @ts-expect-error a table that the data model does not have
      expect(() => ctx.db.query("trainers")).toThrow();
      return n;
    });
  const root: TestConvexRoot<DataModel> = open();
  await root.mutation(api.gym.add, { name: "yoga" });
  const ana: TestConvexForDataModel<DataModel> = root.withIdentity({ name: "Ana" });
  expect([await seats(root), await seats(ana), await seats(ana.withIdentity({ name: "Bia" }))]).toEqual([1, 1, 1]);
  // @ts-expect-error only what convexTest gives has it, in Convex's types
  void ana.registerComponent;
  // Both ways, as in Convex's types, where the two are one.
  const named = (t: TestConvex<typeof schema>) => t.run((ctx) => ctx.db.query("classes").collect().length);
  expect(await named(root)).toBe(1);
  // @ts-expect-error the data model of another app
  void ((): TestConvexForDataModelAndIdentity<{ trainers: DataModel["classes"] }> => start());
  const install: ComponentRegistration<{ n: number }> = (t, name) => void t.registerComponent(name, schema, {});
  void install;
});
