// `t.registerComponent` of convex-test 0.0.76 over Ember components (#242): installed before the first call, under any
// name, with the config that ember.config.ts gives; what cannot be installed says what to do. The app is a gym whose
// lockers are a component. The published components' `register`: each package's test/convex-example.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { componentsOf, defineApp, defineComponent, defineSchema, defineTable, internalMutationGeneric as internalMutation, mutationGeneric as mutation, queryGeneric as query, unsafeRef, v, type ComponentApi } from "@freecorps/ember-server";
import { convexTest, type ConvexTestModules, type ConvexTestOptions, type TestConvex } from "../src/convex-test.ts";

const lockerSchema = defineSchema({ tables: { lockers: defineTable({ member: v.string() }) } });
const lib = {
  take: mutation({ args: { member: v.string() }, handler: (ctx, { member }) => ctx.db.insert("lockers", { member }) }),
  taken: query({ handler: (ctx) => ctx.db.query("lockers").collect().map((l) => l.member) }),
  size: query({ handler: (ctx) => (ctx as unknown as { component: { config?: { size: number } } }).component.config?.size ?? 0 }),
};
const lockers = defineComponent({ name: "lockers", schema: lockerSchema, functions: { lib }, config: v.optional(v.object({ size: v.number() })) });
const folder: ConvexTestModules = { "./lockers/schema.ts": { default: lockerSchema }, "./lockers/component.ts": async () => ({ default: lockers, lockers }) };

const app = defineApp().use(lockers).use(lockers, { name: "upstairs" });
const components = componentsOf(app);
const schema = defineSchema({ tables: { members: defineTable({ name: v.string() }) } });
const gym = {
  join: mutation({ args: { name: v.string() }, handler: (ctx, { name }) => {
    ctx.db.insert("members", { name });
    ctx.runMutation(components.lockers.lib.take, { member: name });
  } }),
  joinUpstairs: mutation({ args: { name: v.string() }, handler: (ctx, { name }) => void ctx.runMutation(components.upstairs.lib.take, { member: name }) }),
  later: mutation({ handler: (ctx) => ctx.scheduler.runAfter(0, unsafeRef<"mutation">("gym:clean"), {}) }),
  clean: internalMutation({ handler: (ctx) => void ctx.runMutation(components.lockers.lib.take, { member: "cleaner" }) }),
};
const fn = (name: string) => unsafeRef<"mutation">(`gym:${name}`);
const modules: ConvexTestModules = { "../ember/_generated/api.ts": {}, "../ember/gym.ts": gym };

const open: Array<{ close(): void }> = [];
const start = (more: ConvexTestModules = {}, opts?: ConvexTestOptions) => {
  const t = convexTest(schema, { ...modules, ...more }, opts);
  open.push(t);
  return t;
};
afterEach(() => {
  for (const t of open.splice(0)) t.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const taken = (t: TestConvex, api: ComponentApi<typeof lockers>) => t.run((ctx) => ctx.runQuery(api.lib.taken, {}));

describe("t.registerComponent", () => {
  it("installs the component, and gives the references to its functions", async () => {
    const t = start();
    const api = t.registerComponent<ComponentApi<typeof lockers>>("lockers", lockerSchema, folder);
    await t.mutation(fn("join"), { name: "Ana" });
    expect(await taken(t, api)).toEqual(["Ana"]);
    expect(await t.run((ctx) => ctx.db.query("members").collect().map((m) => m.name))).toEqual(["Ana"]);
  });

  it("a name is an install of its own", async () => {
    const t = start();
    const [down, up] = ["lockers", "upstairs"].map((name) => t.registerComponent<ComponentApi<typeof lockers>>(name, lockerSchema, folder));
    await t.mutation(fn("join"), { name: "Ana" });
    await t.mutation(fn("joinUpstairs"), { name: "Bia" });
    expect([await taken(t, down!), await taken(t, up!)]).toEqual([["Ana"], ["Bia"]]);
  });

  it("the install of ember.config.ts keeps its config, from the modules or from `app`", async () => {
    const config = defineApp().use(lockers, { config: { size: 40 } });
    for (const t of [start({ "../ember/ember.config.ts": async () => ({ default: config }) }), start({}, { app: config })]) {
      const api = t.registerComponent<ComponentApi<typeof lockers>>("lockers", lockerSchema, folder);
      t.registerComponent("upstairs", lockerSchema, folder);
      expect(await t.run((ctx) => ctx.runQuery(api.lib.size, {}))).toBe(40);
      expect(await t.run((ctx) => ctx.runQuery(components.upstairs.lib.size, {}))).toBe(0);
    }
  });

  it("the ember.config.ts among the modules is the app: its components without a register, its limits; the option wins", async () => {
    const config = defineApp({ limits: { rowsWritten: 1 } }).use(lockers);
    const t = start({ "../ember/ember.config.ts": { default: config } });
    await expect(t.mutation(fn("join"), { name: "Ana" })).rejects.toMatchObject({ code: "TooManyWrites" });
    const other = start({ "../ember/ember.config.ts": { default: config } }, { app });
    await other.mutation(fn("join"), { name: "Ana" });
    expect(await taken(other, components.lockers)).toEqual(["Ana"]);
    await expect(start({ "../ember/ember.config.ts": {} }).mutation(fn("join"), { name: "Ana" })).rejects.toThrow("../ember/ember.config.ts has no defineApp(...)");
  });

  it("the same component of a config that gives it one inside is the same", async () => {
    const inner = defineComponent({ name: "keys", functions: {} });
    const t = start({}, { app: defineApp().use(lockers.use(inner)) });
    t.registerComponent("lockers", lockerSchema, folder);
    await t.mutation(fn("join"), { name: "Ana" });
  });

  it("another component under the name is an error", async () => {
    const other = defineComponent({ name: "lockers", schema: lockerSchema, functions: { lib: { taken: lib.taken } } });
    const t = start({}, { app: defineApp().use(other) });
    t.registerComponent("lockers", lockerSchema, folder);
    await expect(t.mutation(fn("join"), { name: "Ana" })).rejects.toThrow('"lockers" is already another component');
    const twice = start();
    twice.registerComponent("lockers", lockerSchema, folder);
    twice.registerComponent("lockers", lockerSchema, { "./other.ts": { other } });
    await expect(twice.mutation(fn("join"), { name: "Ana" })).rejects.toThrow('"lockers" is already another component');
  });

  it("after the first call of t, also through an identity, it is an error", async () => {
    const t = start();
    const call = t.withIdentity({ subject: "ana" }).query(async () => 1);
    expect(() => t.registerComponent("lockers", lockerSchema, folder)).toThrow("after the first call of t");
    expect(await call).toBe(1);
  });

  it("what is not an Ember component says what to do", async () => {
    const t = start();
    const convexs = { tables: {}, export: () => "{}" } as unknown as typeof lockerSchema;
    expect(() => t.registerComponent("lockers", convexs, folder)).toThrow(/not one of @freecorps\/ember-server's defineSchema.*defineComponent.*register\(t\)/);
    expect(() => t.registerComponent("lockers/keys", lockerSchema, folder)).toThrow("a component inside another comes with it");
    expect(() => t.registerComponent("", lockerSchema, folder)).toThrow("the name that the app installs it by");
    expect(() => t.registerComponent("lockers", lockerSchema, undefined as unknown as ConvexTestModules)).toThrow("no modules");
    const first = async (glob: ConvexTestModules) => {
      const x = start();
      x.registerComponent("lockers", lockerSchema, glob);
      return x.mutation(fn("join"), { name: "Ana" });
    };
    await expect(first({ "./lockers/lib.ts": lib })).rejects.toThrow("none of its modules exports a component with that schema");
    const other = defineComponent({ name: "other", schema: lockerSchema, functions: {} });
    await expect(first({ "./a.ts": { lockers, other } })).rejects.toThrow("more than one component with that schema");
    // One with another schema is not it.
    await first({ ...folder, "./keys.ts": { keys: defineComponent({ name: "keys", schema, functions: {} }) } });
    // Its tests and what is generated are not loaded.
    const never = () => Promise.reject(new Error("loaded"));
    await first({ ...folder, "./lockers/lockers.test.ts": never, "./lockers/_generated/api.ts": never });
  });

  it("a config that the component needs comes from ember.config.ts", async () => {
    const strict = defineComponent({ name: "lockers", schema: lockerSchema, functions: { lib }, config: v.object({ size: v.number() }) });
    const t = start();
    t.registerComponent("lockers", lockerSchema, { "./component.ts": { strict } });
    await expect(t.mutation(fn("join"), { name: "Ana" })).rejects.toThrow(/invalid config: .*Its config is the install's in ember\/ember\.config\.ts/);
  });
});

describe("a component that the test did not install", () => {
  it("says how to: from a function, from t.run and from a scheduled function", async () => {
    const t = start();
    t.registerComponent("upstairs", lockerSchema, folder);
    const how = /Function @lockers\/lib:take not found\. The component "lockers" is not installed in this test \(installed: upstairs\).*register\(t\)/;
    await expect(t.mutation(fn("join"), { name: "Ana" })).rejects.toThrow(how);
    await expect(t.run((ctx) => ctx.runMutation(components.lockers.lib.take, { member: "Ana" }))).rejects.toThrow(how);
    vi.useFakeTimers();
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    await t.mutation(fn("later"), {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(printed).toHaveBeenCalledExactlyOnceWith("Error when running scheduled function gym:clean", expect.objectContaining({ message: expect.stringMatching(how) }));
  });

  it("and one that it did install, without that function, does not", async () => {
    const t = start();
    t.registerComponent("lockers", lockerSchema, folder);
    const e = await t.run((ctx) => ctx.runMutation(unsafeRef<"mutation">("@lockers/lib:nothing"), {})).catch((x: Error) => x.message);
    expect(e).toBe("Function @lockers/lib:nothing not found");
  });
});
