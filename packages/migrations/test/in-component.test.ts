// #636: a component's references name its own functions. The handles were made from the bare name, which is the app's.
import { anyComponents, defineApp, defineComponent, defineSchema, defineTable, mutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { describe, expect, test } from "vitest";
import { migrations as convexMigrations } from "../src/convex.ts";
import { Migrations, migrations } from "../src/index.ts";

const schema = defineSchema({ tables: { log: defineTable({ text: v.string() }) } });
const m = new Migrations(anyComponents.migrations);
let appFails = false;
const lib = (who: string) => {
  const add = (what: string) => m.define({ table: "log", migrateOne: (_ctx, doc) => {
    if (appFails && who === "app") throw new Error("bad row");
    return { text: `${String(doc.text)} ${who}-${what}` };
  } });
  return {
    seed: mutationGeneric({ args: {}, handler: (ctx) => void ctx.db.insert("log", { text: "row:" }) }),
    run: mutationGeneric({ args: {}, handler: (ctx) => void m.run(ctx, "lib:one") }),
    serial: mutationGeneric({ args: {}, handler: (ctx) => void m.runSerially(ctx, ["lib:two", "lib:three"]) }),
    texts: queryGeneric({ args: {}, handler: (ctx) => ctx.db.query("log").collect().map((d) => d.text) }),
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

/** What was recorded before #636: the component's migrations with the bare handle, so the app's functions of those names. */
describe("recorded before the upgrade, in a component", () => {
  // `/convex`'s component has both entries' functions; its `migrate` runs the first batch in the call.
  const open = async () => {
    const outer = defineComponent({ name: "outer", schema, functions: { lib: lib("component") } }).use(convexMigrations);
    const t = emberTest({ schema, modules: { lib: lib("app") }, app: defineApp().use(outer) });
    const mutate = (fn: string, args = {}) => t.run((ctx) => ctx.runMutation(unsafeRef<"mutation">(fn), args));
    const read = (fn: string, args = {}) => t.run((ctx) => ctx.runQuery(unsafeRef<"query">(fn), args));
    const inner = "&@outer/@migrations/lib:";
    for (const at of ["@outer/", ""]) for (let i = 0; i < 3; i++) await mutate(`${at}lib:seed`);
    await mutate(`${inner}migrate`, { name: "lib:one", fnHandle: "&lib:one", batchSize: 1, dryRun: false, next: [{ name: "lib:two", fnHandle: "&lib:two" }] });
    return {
      mutate,
      texts: async () => ({ component: await read("@outer/lib:texts"), app: await read("lib:texts") }),
      status: () => read(`${inner}status`, { name: "lib:one" }) as Promise<{ status: string; processed: number; cursor: string; next: string[] }>,
      cancel: () => mutate(`${inner}cancel`, { name: "lib:one" }),
      start: (args: object) => mutate(`${inner}start`, { name: "lib:one", fn: "&@outer/lib:one", ...args }) as Promise<{ dryRun?: { processed: number } }>,
      migrate: (args: object) => mutate(`${inner}migrate`, { name: "lib:one", fnHandle: "&@outer/lib:one", dryRun: false, ...args }),
      finish: () => t.finishScheduled(),
    };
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
      run: (w: Awaited<ReturnType<typeof open>>) => w.mutate("@outer/lib:run"),
      "/convex's migrate": (w: Awaited<ReturnType<typeof open>>) => w.migrate({}),
      "/convex's migrate, with the cursor it answered": async (w: Awaited<ReturnType<typeof open>>) => w.migrate({ cursor: (await w.status()).cursor }),
    };
    for (const [how, start] of Object.entries(starts)) {
      test(`${over}, then ${how}: the component's function starts from the beginning, without the old chain`, async () => {
        const w = await stopped();
        const { app } = await w.texts();
        await start(w);
        expect((await w.status()).next).toEqual([]);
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
      expect((await w.start({ dryRun: true, batchSize: 10 })).dryRun?.processed).toBe(3);
      await expect(w.migrate({ dryRun: true, batchSize: 10 })).rejects.toMatchObject({ data: { status: { processed: 3, isDone: true, state: "success" } } });
      expect((await w.texts()).component).toEqual(three("row:"));
    });
  }
});
