// #636: a component's references name its own functions. The handles were made from the bare name, which is the app's.
import { anyComponents, defineApp, defineComponent, defineSchema, defineTable, mutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { Migrations, migrations } from "../src/index.ts";

const schema = defineSchema({ tables: { log: defineTable({ text: v.string() }) } });
const m = new Migrations(anyComponents.migrations);
const lib = (who: string) => {
  const add = (what: string) => m.define({ table: "log", migrateOne: (_ctx, doc) => ({ text: `${String(doc.text)} ${who}-${what}` }) });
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
