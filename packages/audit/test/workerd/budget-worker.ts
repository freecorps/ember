/**
 * The exhausted-budget test's app (budget.workerd.test.ts): the audit component fanning out over the `org` kind, and
 * action jobs handed over (`dispatchAction`, leased) instead of run by the shard, so the test delivers each to the real
 * queue consumer: claim, the action in the Worker (its own shard's calls are RPCs), settle, as on Cloudflare (R18).
 */
import { DurableObject } from "cloudflare:workers";
import { defineApp, defineSchema, defineTable, v } from "@freecorps/ember-server";
import { createEmberWorker, type ActionJobMessage, type JobInput } from "@freecorps/ember-runtime";
import { audit } from "../../src/index.ts";

export { Shard, System } from "@freecorps/ember-runtime";

/**
 * The `org` shards as the fan-out sees them: the one RPC it makes on each, `enqueueJob`, answered without storage (the
 * test drops their archive jobs anyway). As real Shards, each of the run's ~850 schedulings was a commit and an alarm
 * that commits again, and each of the 400 shards' first one a new SQLite database booted with the runtime's DDL: most
 * of the test's time (locally 2.0 s with them, 0.5 s without), past its 30 s timeout on a loaded CI runner. One
 * instance for all of them, since even an instance that never touches storage gets a database file of its own. Each
 * call is still a Durable Object RPC, counted against the invocation's cap by the caller before it is sent: R18's
 * arithmetic is unchanged.
 */
export class OrgShards extends DurableObject {
  async enqueueJob(shard: string, job: JobInput): Promise<{ id: string | null }> {
    // Recorded, so the test still sees which `org` shards the fan-out scheduled (this object runs in the test's isolate).
    probes.orgJobs.push(shard);
    return { id: job.jobId ?? null };
  }
}

/**
 * `env` with its `SHARD` namespace sending every `org` shard to the one `OrgShards` instance, and every other shard
 * (`global:main`) to the real Shard: the env of the queue consumer's invocations the test drives (the pages run there).
 */
export function withOrgShards(env: Cloudflare.Env): Cloudflare.Env {
  const real = env.SHARD;
  const orgs = env.ORG_SHARDS.idFromName("org");
  const SHARD = new Proxy(real, {
    get(target, prop) {
      if (prop === "idFromName") return (name: string) => (name.startsWith("org:") ? orgs : target.idFromName(name));
      if (prop === "get") return (id: DurableObjectId, o?: DurableObjectNamespaceGetDurableObjectOptions) => (orgs.equals(id) ? env.ORG_SHARDS.get(orgs) : target.get(id, o));
      const v = Reflect.get(target, prop) as unknown;
      // A native binding's methods want the binding itself as `this`.
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { ...env, SHARD };
}

/** The action jobs the shards dispatched, in order. */
export const probes = { actions: [] as ActionJobMessage[], orgJobs: [] as string[] };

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
