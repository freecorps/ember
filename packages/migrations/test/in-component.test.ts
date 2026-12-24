// #636: a component's references name its own functions. The handles were made from the bare name, which is the app's.
import { anyComponents, defineApp, defineComponent, defineSchema, defineTable, mutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { afterEach, describe, expect, test, vi } from "vitest";
import { migrations as convexMigrations, runToCompletion } from "../src/convex.ts";
import { Migrations, migrations } from "../src/index.ts";

const schema = defineSchema({ tables: { log: defineTable({ text: v.string() }) } });
const m = new Migrations(anyComponents.migrations);
let appFails = false;
afterEach(() => void vi.restoreAllMocks());
let componentFails = false;
const lib = (who: string) => {
  const add = (what: string) => m.define({ table: "log", migrateOne: (_ctx, doc) => {
    if (who === "app" ? appFails : componentFails) throw new Error("bad row");
    return { text: `${String(doc.text)} ${who}-${what}` };
  } });
  return {
    seed: mutationGeneric({ args: {}, handler: (ctx) => void ctx.db.insert("log", { text: "row:" }) }),
    run: mutationGeneric({ args: {}, handler: (ctx) => void m.run(ctx, "lib:one") }),
    serial: mutationGeneric({ args: {}, handler: (ctx) => void m.runSerially(ctx, ["lib:two", "lib:three"]) }),
    texts: queryGeneric({ args: {}, handler: (ctx) => ctx.db.query("log").collect().map((d) => d.text) }),
    all: mutationGeneric({ args: {}, handler: (ctx) => m.runSerially(ctx, ["lib:one", "lib:two"]) }),
    series: mutationGeneric({ args: {}, handler: (ctx) => m.runSerially(ctx, ["lib:one", "lib:two", "lib:three"]) }),
    states: queryGeneric({ args: {}, handler: (ctx) => ["lib:one", "lib:two", "lib:three"].map((n) => m.status(ctx, n)?.status) }),
    one: add("one"),
    two: add("two"),
    three: add("three"),
  };
};

test("in a component: run and runSerially take the component's migrations, not the app's of the same names", async () => {
  const outer = defineComponent({ name: "outer", schema, functions: { lib: lib("component") } }).use(migrations);
  const t = emberTest({ schema, modules: { lib: lib("app") }, app: defineApp().use(migrations).use(outer) });
  const call = async (fn: string) => {
    await t.run((ctx) => ctx.runMutation(unsafeRef<"mutation">(fn), {}));
    await t.finishScheduled();
  };
  const read = (fn: string) => t.run((ctx) => ctx.runQuery(unsafeRef<"query">(fn), {}));
  for (const at of ["@outer/", ""]) await call(`${at}lib:seed`);
  await call("@outer/lib:run");
  await call("@outer/lib:serial");
  expect(await read("@outer/lib:texts")).toEqual(["row: component-one component-two component-three"]);
  expect(await read("@outer/lib:states")).toEqual(["done", "done", "done"]); // recorded under the names it asks by
  expect(await read("lib:texts")).toEqual(["row:"]);
  await call("lib:run");
  await call("lib:serial");
  expect(await read("lib:texts")).toEqual(["row: app-one app-two app-three"]);
});

type Status = { fn: string; status: string; processed: number; cursor: string; next: string[]; batchSize: number | null; lastError?: string };
const inner = "&@outer/@migrations/lib:";

/** A component and an app with migrations of the same names, three rows each. `/convex`'s component has both entries' functions. */
const world = async () => {
  const outer = defineComponent({ name: "outer", schema, functions: { lib: lib("component") } }).use(convexMigrations);
  const t = emberTest({ schema, modules: { lib: lib("app") }, app: defineApp().use(outer) });
  const mutate = (fn: string, args = {}) => t.run((ctx) => ctx.runMutation(unsafeRef<"mutation">(fn), args));
  const read = (fn: string, args = {}) => t.run((ctx) => ctx.runQuery(unsafeRef<"query">(fn), args));
  for (const at of ["@outer/", ""]) for (let i = 0; i < 3; i++) await mutate(`${at}lib:seed`);
  const status = (name = "lib:one") => read(`${inner}status`, { name }) as Promise<Status>;
  return {
    mutate,
    texts: async () => ({ component: await read("@outer/lib:texts"), app: await read("lib:texts") }),
    status,
    cancel: (name = "lib:one") => mutate(`${inner}cancel`, { name }),
    start: (args: object) => mutate(`${inner}start`, { name: "lib:one", fn: "&@outer/lib:one", ...args }) as Promise<{ status: Status; dryRun?: { processed: number } }>,
    migrate: (args: object) => mutate(`${inner}migrate`, { name: "lib:one", fnHandle: "&@outer/lib:one", dryRun: false, ...args }),
    finish: () => t.finishScheduled(),
    /** From an action's ctx: a transaction per call. Two that start each other over would never end. */
    toCompletion: (fn: string) => {
      let calls = 0;
      const runMutation = async (ref: ReturnType<typeof unsafeRef<"mutation">>, args: Record<string, unknown>) => {
        if (++calls > 20) throw new Error("no end in sight");
        return t.run((ctx) => ctx.runMutation(ref, args));
      };
      return runToCompletion({ runMutation } as never, { lib: { migrate: unsafeRef<"mutation">(`${inner}migrate`) } } as never, fn as never, { name: "lib:one", batchSize: 1 });
    },
  };
};
type World = Awaited<ReturnType<typeof world>>;

/** What was recorded before #636: the component's migrations with the bare handle, so the app's functions of those names. */
describe("recorded before the upgrade, in a component", () => {
  const open = async (after = ["lib:two"]) => {
    const w = await world();
    await w.migrate({ fnHandle: "&lib:one", batchSize: 1, next: after.map((name) => ({ name, fnHandle: `&${name}` })) });
    return w;
  };
  const three = (text: string) => [text, text, text];

  test("one that runs goes on to its end with the function it started with, and so does its chain", async () => {
    const w = await open();
    expect(await w.status()).toMatchObject({ status: "running", processed: 1 });
    await w.mutate("@outer/lib:run"); // the upgraded code asks for it again: it is left alone
    await w.finish();
    expect(await w.texts()).toEqual({ component: three("row:"), app: three("row: app-one app-two") });
  });

  for (const over of ["canceled", "failed", "done"]) {
    const stopped = async () => {
      const w = await open();
      if (over === "canceled") await w.cancel();
      appFails = over === "failed";
      await w.finish().finally(() => void (appFails = false));
      expect(await w.status()).toMatchObject({ status: over, processed: over === "done" ? 3 : 1, next: over === "failed" ? ["lib:two"] : [] });
      return w;
    };
    const starts = {
      run: (w: World) => w.mutate("@outer/lib:run"),
      "/convex's migrate": (w: World) => w.migrate({}),
      "/convex's migrate, with the cursor it answered": async (w: World) => w.migrate({ cursor: (await w.status()).cursor }),
    };
    for (const [how, start] of Object.entries(starts)) {
      test(`${over}, then ${how}: the component's function starts from the beginning, without the old chain`, async () => {
        const w = await stopped();
        const { app } = await w.texts();
        await start(w);
        expect(await w.status()).toMatchObject({ next: [], batchSize: null }); // the batch size was the other one's too
        await w.finish();
        expect(await w.texts()).toEqual({ component: three("row: component-one"), app });
        expect(await w.status()).toMatchObject({ status: "done", processed: 3 });
        await w.mutate("@outer/lib:run"); // now the record is the component's: nothing to do
        await w.finish();
        expect((await w.texts()).component).toEqual(three("row: component-one"));
      });
    }
    test(`${over}, then a dry run: from the beginning too`, async () => {
      const w = await stopped();
      expect((await w.start({ dryRun: true })).dryRun?.processed).toBe(3);
      await expect(w.migrate({ dryRun: true })).rejects.toMatchObject({ data: { status: { processed: 3, isDone: true, state: "success" } } });
      expect((await w.texts()).component).toEqual(three("row:"));
    });
  }

  test("runSerially while the old one runs: nothing is queued after it, and the next call runs the whole series", async () => {
    const w = await open([]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { note } = (await w.mutate("@outer/lib:all")) as { note?: string };
    expect(note).toBe("migrations: lib:one runs with &lib:one, which is not &@outer/lib:one. Once it is over, start from the component @outer: lib:one, lib:two");
    expect(error.mock.calls).toEqual([[`${note} (lib:one was asked for)`]]);
    expect((await w.status()).next).toEqual([]);
    await w.finish();
    expect(await w.texts()).toEqual({ component: three("row:"), app: three("row: app-one") });
    await w.mutate("@outer/lib:all");
    await w.finish();
    expect(await w.texts()).toEqual({ component: three("row: component-one component-two"), app: three("row: app-one") });
  });

  test("the component's chain meets an old one that runs: it ends before it, and the one before says so", async () => {
    const w = await world();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await w.mutate("@outer/lib:all");
    await w.start({ name: "lib:two", fn: "&lib:two" });
    await w.finish();
    expect(error).toHaveBeenCalledOnce();
    expect(await w.texts()).toEqual({ component: three("row: component-one"), app: three("row: app-two") });
    expect((await w.status()).lastError).toBe("migrations: lib:two runs with &lib:two, which is not &@outer/lib:two. Once it is over, start from the component @outer: lib:two");
    await w.mutate("@outer/lib:all");
    await w.finish();
    expect((await w.texts()).component).toEqual(three("row: component-one component-two"));
  });

  test("a series whose first is done and whose next is an old one that runs: the caller is told that nothing started", async () => {
    const w = await world();
    await w.migrate({});
    await w.start({ name: "lib:two", fn: "&lib:two" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = (await w.mutate("@outer/lib:series")) as { status: Status; note?: string };
    expect(r).toMatchObject({ status: { name: "lib:one", status: "done", next: [] } });
    expect(r.note).toBe("migrations: lib:two runs with &lib:two, which is not &@outer/lib:two. Once it is over, start from the component @outer: lib:two, lib:three");
    expect(error.mock.calls).toEqual([[`${r.note} (lib:one was asked for)`]]);
    await w.finish();
    // `done`, and `fn` says of which function.
    expect(await w.status("lib:two")).toMatchObject({ status: "done", fn: "&lib:two" });
    expect((await w.texts()).component).toEqual(three("row: component-one"));
    expect(await w.mutate("@outer/lib:series")).not.toHaveProperty("note");
    await w.finish();
    expect(await w.status("lib:two")).toMatchObject({ status: "done", fn: "&@outer/lib:two" });
    expect((await w.texts()).component).toEqual(three("row: component-one component-two component-three"));
    expect(await w.mutate("@outer/lib:series")).not.toHaveProperty("note"); // all done
  });

  test("an old chain passes over what the component has done, and the component's stays done", async () => {
    const w = await open(["lib:two", "lib:three"]);
    await w.migrate({ name: "lib:two", fnHandle: "&@outer/lib:two" }); // in one batch
    await w.finish();
    await w.migrate({ name: "lib:two", fnHandle: "&@outer/lib:two" });
    await w.finish();
    expect(await w.texts()).toEqual({ component: three("row: component-two"), app: three("row: app-one app-three") });
    expect((await w.status()).lastError).toBeUndefined();
  });

  const two = { name: "lib:two", fnHandle: "&@outer/lib:two", batchSize: 1 };
  const taken: Record<string, (w: World) => Promise<unknown>> = {
    paused: (w) => w.migrate({ ...two, oneBatchOnly: true }),
    canceled: (w) => w.migrate(two).then(() => w.cancel("lib:two")),
    failed: (w) => {
      componentFails = true;
      return w.migrate(two).finally(() => void (componentFails = false));
    },
    running: (w) => w.migrate(two),
  };
  for (const [state, take] of Object.entries(taken)) {
    test(`an old chain meets one of the component's that is ${state}: it ends there, the one before is done and says why`, async () => {
      const w = await open(["lib:two", "lib:three"]);
      await take(w);
      const before = await w.status("lib:two");
      const { component } = await w.texts();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await w.finish();
      const said = error.mock.calls.map((c) => String(c[0]));
      expect((await w.texts()).app).toEqual(three("row: app-one")); // its last batch too, and nothing after it
      const one = await w.status();
      expect(one).toMatchObject({ status: "done", processed: 3, next: [] });
      expect(await w.status("lib:three")).toBeNull();
      expect(one.lastError).toBe(
        state === "running"
          ? "migrations: lib:two runs with &@outer/lib:two, which is not &lib:two. Once it is over, start from the component @outer: lib:three"
          : `migrations: lib:two (${before.status}) belongs to &@outer/lib:two, and &lib:two is another function, which cannot go on with it or start it over. Start it from the component @outer, and then the rest of its chain, which did not run: lib:three`,
      );
      expect(said).toEqual([`${one.lastError} (the chain ended after lib:one, which is done)`]);
      if (state === "running") expect(await w.texts()).toMatchObject({ component: three("row: component-two") });
      else {
        expect(await w.status("lib:two")).toEqual(before);
        expect((await w.texts()).component).toEqual(component);
      }
      // `/convex` has no error for it: it is done.
      expect(await w.migrate({ fnHandle: "&lib:one" })).toMatchObject({ isDone: true, state: "success" });
      expect(await w.migrate({ fnHandle: "&lib:one" })).not.toHaveProperty("error");
      // A clean run of it has nothing to say.
      await w.start({ fn: "&lib:one", reset: true });
      expect((await w.status()).lastError).toBeUndefined();
      await w.finish();
      expect(await w.status()).toMatchObject({ status: "done" });
      expect((await w.status()).lastError).toBeUndefined();
    });
  }
});

describe("the component's function and the app's of its name, in turn", () => {
  const three = (text: string) => [text, text, text];
  for (const first of ["&@outer/lib:one", "&lib:one"]) {
    test(`from ${first}, twice each: each is applied once at most`, async () => {
      const w = await world();
      const other = first === "&lib:one" ? "&@outer/lib:one" : "&lib:one";
      for (const fn of [first, other, first, other]) {
        await w.start({ fn });
        await w.finish();
      }
      // The app's has no say over the component's record. The component's takes over the app's, once.
      expect(await w.texts()).toEqual({ component: three("row: component-one"), app: three(first === "&lib:one" ? "row: app-one" : "row:") });
    });
  }

  test("two runToCompletion loops at once: the component's ends, the app's stops with an error that names both", async () => {
    const w = await world();
    const [app, component] = await Promise.allSettled([w.toCompletion("&lib:one"), w.toCompletion("&@outer/lib:one")]);
    expect(component).toMatchObject({ status: "fulfilled", value: { isDone: true, processed: 3 } });
    expect(app).toMatchObject({ status: "rejected", reason: { code: "MigrationOfComponent" } });
    expect(String((app as PromiseRejectedResult).reason)).toMatch(/lib:one \(canceled\) belongs to &@outer\/lib:one, and &lib:one is another function/);
    expect(await w.texts()).toEqual({ component: three("row: component-one"), app: ["row: app-one", "row:", "row:"] });
  });

  const refused = { code: "MigrationOfComponent" };
  test("the app's on a component's that is not over: an error, and nothing changes", async () => {
    const w = await world();
    await w.migrate({ batchSize: 1, oneBatchOnly: true });
    for (const over of ["paused", "canceled", "failed"]) {
      if (over !== "paused") await w.migrate({ batchSize: 1, cursor: null });
      if (over === "canceled") await w.cancel();
      if (over === "failed") {
        componentFails = true;
        await w.finish().finally(() => void (componentFails = false));
      }
      const before = [await w.status(), await w.texts()];
      for (const args of [{}, { reset: true }, { dryRun: true }, { next: [{ name: "lib:two", fn: "&lib:two" }] }]) await expect(w.start({ fn: "&lib:one", ...args })).rejects.toMatchObject(refused);
      for (const args of [{}, { reset: true }, { cursor: null }, { dryRun: true }]) await expect(w.migrate({ fnHandle: "&lib:one", ...args })).rejects.toMatchObject(refused);
      expect([await w.status(), await w.texts()]).toEqual(before);
    }
  });

  test("the app's on a component's that runs or is done: nothing, but an error to start it over", async () => {
    const w = await world();
    await w.migrate({ batchSize: 1 });
    const live = await w.status();
    await w.start({ fn: "&lib:one", next: [{ name: "lib:two", fn: "&lib:two" }] });
    await expect(w.start({ fn: "&lib:one", reset: true })).rejects.toMatchObject(refused);
    await w.migrate({ fnHandle: "&lib:one", reset: true }); // as in Convex: one that runs is left alone
    expect(await w.status()).toEqual(live);
    await w.finish();
    const done = await w.status();
    await w.start({ fn: "&lib:one" });
    await w.migrate({ fnHandle: "&lib:one" });
    await expect(w.start({ fn: "&lib:one", reset: true })).rejects.toMatchObject(refused);
    for (const args of [{ reset: true }, { cursor: null }, { cursor: null, dryRun: true }]) await expect(w.migrate({ fnHandle: "&lib:one", ...args })).rejects.toMatchObject(refused);
    expect(await w.status()).toEqual(done);
    expect(done).toMatchObject({ status: "done", processed: 3 });
    expect(await w.texts()).toEqual({ component: three("row: component-one"), app: three("row:") });
  });
});

describe("a migration with a name of its own, whose function moves to another module", () => {
  const plan = () => ({ plan: m.define({ table: "log", batchSize: 1, migrateOne: (_ctx, doc) => {
    if (appFails && doc.text === "row:" && ++seen > 1) throw new Error("bad row");
    return { text: `${String(doc.text)} plan` };
  } }) });
  let seen = 0;
  const open = async () => {
    const t = emberTest({ schema, modules: { old: plan(), moved: plan(), lib: lib("app") }, app: defineApp().use(convexMigrations) });
    const mutate = (fn: string, args = {}) => t.run((ctx) => ctx.runMutation(unsafeRef<"mutation">(fn), args));
    for (let i = 0; i < 3; i++) await mutate("lib:seed");
    return {
      mutate,
      complete: (fn: string) => t.run((ctx) => runToCompletion(ctx as never, anyComponents.migrations as never, unsafeRef<"mutation">(fn) as never, { name: "plan-v1" })),
      start: async (fn: string) => {
        await mutate("@migrations/lib:start", { name: "plan-v1", fn: `&${fn}` });
        await t.finishScheduled();
      },
      status: () => t.run((ctx) => ctx.runQuery(unsafeRef<"query">("@migrations/lib:status"), { name: "plan-v1" })) as Promise<Status>,
      texts: () => t.run((ctx) => ctx.runQuery(unsafeRef<"query">("lib:texts"), {})),
    };
  };
  const all = ["row: plan", "row: plan", "row: plan"];

  test("done: it stays done", async () => {
    const w = await open();
    await w.complete("old:plan");
    await w.complete("moved:plan");
    await w.start("moved:plan");
    expect(await w.texts()).toEqual(all);
  });

  for (const over of ["paused", "canceled", "failed"]) {
    for (const how of ["complete", "start"] as const) {
      test(`${over}, then ${how}: it goes on from where it was`, async () => {
        const w = await open();
        if (over === "failed") {
          seen = 0;
          appFails = true;
          await w.start("old:plan").finally(() => void (appFails = false));
        } else await w.mutate("@migrations/lib:migrate", { name: "plan-v1", fnHandle: "&old:plan", dryRun: false, oneBatchOnly: over === "paused" });
        if (over === "canceled") await w.mutate("@migrations/lib:cancel", { name: "plan-v1" });
        expect(await w.status()).toMatchObject({ status: over === "paused" ? "canceled" : over, processed: 1 });
        await w[how]("moved:plan");
        expect(await w.status()).toMatchObject({ status: "done", processed: 3 });
        expect(await w.texts()).toEqual(all);
      });
    }
  }
});
