/**
 * The Key Transparency component world over the real engine (`emberTest`), shared by the component tests: the app
 * (`e2eeComponent` with `config.kt`), the auth replicas, an independent witness, and a relay that feeds it.
 */
import { anyApi, componentsOf, defineApp, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type ApiFromModules } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import type { KtSubmission } from "../../src/kt/core.ts";
import { idpKeys, newWitness } from "../kt-world.ts";

export const SECRET = "kt-relay-secret-0123456789";

export const ORG = { shard: "org:acme" };
export const GLOBAL = { shard: "global:main" };

export function makeApp(o: { kt?: boolean; directoryMode?: "replicated" | "sharded"; witnessUrl?: string; ktExtra?: Record<string, unknown>; env?: Record<string, unknown> } = {}) {
  const directoryMode = o.directoryMode ?? "replicated";
  const app = defineApp().use(e2eeComponent, { config: { directoryMode, allowUserRecoveryReset: true, ...(o.kt === false ? {} : { kt: { batchDelayMs: 1000, idpKeys, ...(o.witnessUrl ? { witnessUrl: o.witnessUrl } : {}), ...o.ktExtra } }) } });
  const components = componentsOf(app) as unknown as { e2ee: E2eeComponentApi };
  const e2ee = new E2ee(components.e2ee, { directoryMode, recentAuth: () => true });
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }), e2ee_dir: defineShard({ key: v.string() }) }, tables: { plain: defineTable({ x: v.string() }) } });
  const modules = {
    chain: {
      appendOrg: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendOrgLink(ctx, x.link) }),
      orgLinks: queryGeneric({ args: {}, handler: (ctx: any) => e2ee.orgLinks(ctx) }),
      appendUser: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
      appendUserSharded: mutationGeneric({ shard: { e2ee_dir: "userId" }, args: { userId: v.string(), link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
      userLinks: queryGeneric({ args: { userId: v.string() }, handler: (ctx: any, x: any) => e2ee.userLinks(ctx, x.userId) }),
    },
    kt: {
      orgProof: queryGeneric({ args: { fromSize: v.optional(v.number()) }, handler: (ctx: any, x: any) => e2ee.ktOrgProof(ctx, x.fromSize !== undefined ? { fromSize: x.fromSize } : {}) }),
      orgConsistency: queryGeneric({ args: { from: v.number(), to: v.number() }, handler: (ctx: any, x: any) => e2ee.ktOrgConsistency(ctx, x.from, x.to) }),
      userConsistency: queryGeneric({ args: { userId: v.string(), from: v.number(), to: v.number() }, handler: (ctx: any, x: any) => e2ee.ktUserConsistency(ctx, x.userId, x.from, x.to) }),
      userProof: queryGeneric({ args: { userId: v.string(), fromSize: v.optional(v.number()) }, handler: (ctx: any, x: any) => e2ee.ktUserProof(ctx, x.userId, x.fromSize !== undefined ? { fromSize: x.fromSize } : {}) }),
      submission: queryGeneric({ args: { logId: v.string(), fromSize: v.number() }, handler: (ctx: any, x: any) => e2ee.ktSubmission(ctx, x.logId, x.fromSize) }),
      status: queryGeneric({ args: { logId: v.string() }, handler: (ctx: any, x: any) => ctx.runQuery(components.e2ee.kt.status, { logId: x.logId }) }),
      publish: mutationGeneric({ args: { logId: v.string(), shrink: v.optional(v.number()) }, handler: (ctx: any, x: any) => ctx.runMutation(components.e2ee.kt.publish, x) }),
      relayed: mutationGeneric({
        args: { logId: v.string(), attempt: v.number(), outcome: v.any(), witnessUrl: v.optional(v.string()), witnessId: v.optional(v.string()), policyKeyId: v.optional(v.string()) },
        handler: (ctx: any, x: any) => ctx.runMutation(components.e2ee.kt.relayed, x),
      }),
      /** `kt.submission` as the relay asks it (`witnessId`, `bounds`, `maxEpochs`). */
      rawSubmission: queryGeneric({ args: { a: v.any() }, handler: (ctx: any, x: any) => ctx.runQuery(components.e2ee.kt.submission, x.a) }),
      unblock: mutationGeneric({ args: { o: v.any() }, handler: (ctx: any, x: any) => e2ee.ktUnblock(ctx, x.o) }),
    },
  };
  return { app, e2ee, schema, modules, api: anyApi as unknown as ApiFromModules<typeof modules> };
}

export const replicas = [
  { name: "auth:organization", source: "auth", idType: "string" as const, fields: [{ name: "name", type: "string" as const, optional: false }], indexes: [] },
  {
    name: "auth:member",
    source: "auth",
    idType: "string" as const,
    fields: [
      { name: "userId", type: "string" as const, optional: false },
      { name: "organizationId", type: "string" as const, optional: false },
      { name: "role", type: "string" as const, optional: false },
    ],
    indexes: [{ name: "by_userId", fields: ["userId"] }],
  },
];

export async function world(o: Parameters<typeof makeApp>[0] = {}) {
  const w = makeApp(o);
  const t = emberTest({ schema: w.schema, modules: w.modules, app: w.app, replicas, now: 1_800_000_000_000, ...(o.env ? { env: o.env } : {}) });
  await t.seedReplica("auth:organization", [{ id: "acme", name: "Acme" }], ORG);
  await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", organizationId: "acme", role: "owner" }, { id: "m2", userId: "bob", organizationId: "acme", role: "member" }], ORG);
  const { witness, clock } = newWitness({ directoryMode: o.directoryMode ?? "replicated" });
  clock.now = t.now();
  return { ...w, t, witness, clock };
}
export type W = Awaited<ReturnType<typeof world>>;
export const as = (w: W, user: string) => w.t.withIdentity({ subject: user });

/**
 * Relays a log's submissions to the witness until it is caught up, returning the reads of each submission. A witness
 * ahead of the local log (no submission from its size either) is a divergence, never "caught up": it throws.
 */
export async function relay(w: W, logId: string, shard: { shard: string }) {
  w.clock.now = w.t.now();
  const reads: number[] = [];
  for (;;) {
    const size = (await w.witness.highest(logId))?.treeSize ?? 0;
    const { value, stats } = await w.t.measure(() => w.t.query(w.api.kt.submission, { logId, fromSize: size }, shard));
    const sub = value as KtSubmission | null;
    if (!sub) {
      const local = ((await w.t.query(w.api.kt.status, { logId }, shard)) as { treeSize: number }).treeSize;
      if (size > local) throw new Error(`relay: the witness (size ${size}) is ahead of the local log (size ${local})`);
      return { size, reads };
    }
    reads.push(stats.documentsRead);
    await w.witness.submit(sub);
  }
}

