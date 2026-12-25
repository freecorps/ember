// #636: a component's references name its own functions. The handles were made from the bare name, which is the app's.
import { anyComponents, defineApp, defineComponent, defineSchema, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { WorkflowManager, workflows } from "../src/index.ts";

const seen: string[] = [];
const manager = new WorkflowManager(anyComponents.workflows);
const lib = (who: string) => ({
  start: mutationGeneric({ args: {}, handler: (ctx) => manager.start(ctx, "lib:flow", {}, { onComplete: "lib:done" }) }),
  names: queryGeneric({ args: { id: v.string() }, handler: (ctx, { id }) => manager.steps(ctx, id).map((s) => s.name) }),
  flow: manager.define({
    handler: async (step) => {
      seen.push(`${who} flow`);
      await step.runMutation("lib:mut");
      await step.runQuery("lib:read");
      await step.runAction("lib:act");
      await step.runAction("&lib:act", {}, { name: "the app's" });
      await step.runMutation(unsafeRef<"mutation">("&lib:mut"), {}, { name: "the app's, by reference" });
    },
  }),
  mut: internalMutationGeneric({ args: {}, handler: () => void seen.push(`${who} mutation`) }),
  read: internalQueryGeneric({ args: {}, handler: () => void seen.push(`${who} query`) }),
  act: internalActionGeneric({ args: {}, handler: async () => void seen.push(`${who} action`) }),
  done: internalMutationGeneric({ args: { workflowId: v.string(), outcome: v.any(), context: v.any() }, handler: (_ctx, a) => void seen.push(`${who} done: ${(a.outcome as { kind: string }).kind}`) }),
});

test("in a component: the workflow, its steps and onComplete are the component's, not the app's of the same names", async () => {
  const outer = defineComponent({ name: "outer", functions: { lib: lib("component") } }).use(workflows);
  const t = emberTest({ schema: defineSchema({ tables: {} }), modules: { lib: lib("app") }, app: defineApp().use(workflows).use(outer) });
  let id = "";
  const ran = async (start: string) => {
    seen.length = 0;
    id = (await t.run((ctx) => ctx.runMutation(unsafeRef<"mutation">(start), {}))) as string;
    await t.finishScheduled();
    return [...new Set(seen)]; // the flow is replayed
  };
  expect(await ran("@outer/lib:start")).toEqual(["component flow", "component mutation", "component query", "component action", "app action", "app mutation", "component done: success"]);
  // The journal's names have no install path: a workflow under way since before #636 finds its steps.
  expect(await t.run((ctx) => ctx.runQuery(unsafeRef<"query">("@outer/lib:names"), { id }))).toEqual(["lib:mut", "lib:read", "lib:act", "the app's", "the app's, by reference"]);
  expect(await ran("lib:start")).toEqual(["app flow", "app mutation", "app query", "app action", "app done: success"]);
});

test("in a component: a workflow started before the upgrade goes on whole with what it was started with", async () => {
  const outer = defineComponent({ name: "outer", functions: { lib: lib("component") } }).use(workflows);
  const t = emberTest({ schema: defineSchema({ tables: {} }), modules: { lib: lib("app") }, app: defineApp().use(outer) });
  seen.length = 0;
  // Its row, as `start` in the component wrote it: bare handles, which are the app's functions.
  await t.run((ctx) => ctx.runMutation(unsafeRef<"mutation">("&@outer/@workflows/lib:start"), { driver: "&lib:flow", args: {}, onComplete: "&lib:done" }));
  await t.finishScheduled();
  expect([...new Set(seen)]).toEqual(["app flow", "app mutation", "app query", "app action", "app done: success"]);
});

test("a `Date` in a workflow's arguments, or in a step's, is refused with its path (#691)", async () => {
  const at = { when: { from: new Date(7) } };
  const flows = {
    start: mutationGeneric({ args: { when: v.any() }, handler: (ctx, args) => manager.start(ctx, "flows:flow", args) }),
    bad: mutationGeneric({ args: {}, handler: (ctx) => manager.start(ctx, "flows:flow", at) }),
    flow: manager.define({ args: { when: v.any() }, handler: async (step) => void (await step.runMutation("flows:mut", at)) }),
    mut: internalMutationGeneric({ args: { when: v.any() }, handler: () => 1 }),
  };
  const t = emberTest({ schema: defineSchema({ tables: {} }), modules: { flows }, app: defineApp().use(workflows) });
  await expect(t.mutation(unsafeRef<"mutation">("flows:bad"), {})).rejects.toThrow("Invalid arguments for @workflows/lib:start: args.when.from: Unsupported value Date");
  await t.mutation(unsafeRef<"mutation">("flows:start"), { when: 1 });
  await expect(t.finishScheduled()).rejects.toThrow("Invalid arguments for @workflows/lib:advance: outcome.step.args.when.from: Unsupported value Date");
});
