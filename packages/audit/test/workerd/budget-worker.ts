/**
 * The exhausted-budget test's app (budget.workerd.test.ts): the audit component fanning out over the `org` kind, and
 * action jobs handed over (`dispatchAction`, leased) instead of run by the shard, so the test delivers each to the real
 * queue consumer: claim, the action in the Worker (its own shard's calls are RPCs), settle, as on Cloudflare (R18).
 */
import { defineApp, defineSchema, defineTable, v } from "@freecorps/ember-server";
import { createEmberWorker, type ActionJobMessage } from "@freecorps/ember-runtime";
import { audit } from "../../src/index.ts";

export { Shard, System } from "@freecorps/ember-runtime";

/** The action jobs the shards dispatched, in order. */
export const probes = { actions: [] as ActionJobMessage[] };

const schema = defineSchema({ tables: { notes: defineTable({ text: v.string() }) } });

export const app = defineApp().use(audit, { config: { retainDays: 0, shardKinds: ["org"] } });

export default createEmberWorker({
  schema,
  functions: {},
  app,
  dispatchAction: async (_env, msg) => {
    probes.actions.push(msg);
  },
});
