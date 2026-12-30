// The singleton RPCs allowed off the steady state (PLAN D16, #221), with exact counts: test/singleton-guard.test.ts
// and examples/files-auth-jobs/test/singletons.test.ts (the real Auth DO) assert them. The list shrinks as the issues
// land: the test that uses an entry fails once its call is gone, and the entry goes with it.
//
// #220's pull layout (slice 3, D-73) adds and removes no entry: `registerShard` stays the catalog's RPC there (it only
// stops writing a target row), so `firstRegistration`/`dailyRegistration` stay with #218. The calls the layout retires
// (a target's post-restore `resync` and the buckets catalog's announcement) were never entries here; they are held at
// 0 by test/singleton-guard-pull.test.ts.
//
// Per layout (#218 slice 8, D-87): ALLOWED holds every entry of the `global` layout (an environment created before
// slice 8: the catalog in global:main), the guard's `runtime` project run. A NEW environment is born bucketed: there,
// test/singleton-guard.test.ts's `replicas` project run asserts `firstRegistration` and `dailyRegistration` at 0 (a
// shard registers once, in its bucket: not a singleton), `ctxShards` is ALLOWED_BUCKETS' (the root's occupancy pages,
// not global:main), and the other entries are ALLOWED's. A bucket's first contact with the root for a (kind, bucket)
// pair is not an entry: once per pair for good, measured exactly (one per pair, 64 for 10,000 shards) by #218's
// acceptance criterion 1, test/directory-acceptance-boots.test.ts.
import type { SingletonCounts } from "../src/singletons.ts";

export type Calls = { counts: SingletonCounts; calls: string[] };
export const NONE: Calls = { counts: { global: 0, system: 0, auth: 0 }, calls: [] };

export const ALLOWED = {
  firstRegistration: {
    expect: { counts: { global: 1, system: 0, auth: 0 }, calls: ["global.registerShard"] },
    reason: "a shard's first contact registers it in global:main's shard catalog (once)",
    removedBy: "#218",
  },
  dailyRegistration: {
    expect: { counts: { global: 1, system: 0, auth: 0 }, calls: ["global.registerShard"] },
    reason: "a shard registers again when its last registration is over a day old (how the catalog heals after a restore of global:main)",
    removedBy: "#218",
  },
  sessionCheck: {
    expect: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.lookupSession"] },
    reason: "a bearer token that is not a JWT (a session token) is looked up in the Auth DO, on every request that carries one; for a socket on one, in an app with ember.claims, again by its shard: once per token and `ember.jwtTtl` while it has traffic (#651)",
    removedBy: "by design (D-b3); one Auth DO at N = 1, the token's Auth shard at N > 1 (#217 c)",
  },
  jwksFetch: {
    expect: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.getJwks"] },
    reason: "a Worker isolate without an embedded JWKS (EMBER_AUTH_JWKS) fetches the Auth DO's keys on its first JWT (then every 15 min, or on an unknown kid)",
    removedBy: "by design (D-b3); one Auth DO at N = 1, the token's Auth shard at N > 1 (#217 c)",
  },
  authCommands: {
    expect: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.applyCommands"] },
    reason:
      "a mutation that issued Auth commands (ctx.authCommands): the shard's alarm sends them to the Auth DO, one call per batch of up to 32 per Auth shard, off the mutation's own ack path; a mutation that issues none adds no call. From any shard but `global:main` the same one call is `auth.applyTenantCommands` (slice 3), which examples/files-auth-jobs/test/singletons.test.ts counts on the real Auth DO",
    removedBy: "by design (#235, docs/design/auth-commands.md §11, decision 13); one Auth DO at N = 1, the target's own Auth shard at N > 1 (#235 slice 2)",
  },
  authAdmin: {
    expect: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.readRows"] },
    reason:
      "an action that calls ctx.authAdmin: one call per read, and one per write (`auth.applyCommands`, `auth.applyTenantCommands` from any shard but `global:main`), plus one per `retry` or redirect it follows within its 2 s. Only the action's own calls: an action that makes none adds none. `organizationExists` of `admitShard` is one such read for each organization and location a day, and one per question about an id that is no organization's, under the app's own limit (test/admit-shard.test.ts). The real Auth DO's are counted in examples/files-auth-jobs/test/singletons.test.ts",
    removedBy: "by design (#235, docs/design/auth-commands.md §11, decision 13); one Auth DO at N = 1, the row's own Auth shard at N > 1",
  },
  routedToGlobal: {
    expect: { counts: { global: 1, system: 0, auth: 0 }, calls: ["global.query"] },
    reason: "a function explicitly routed to global:main runs there",
    removedBy: "by design",
  },
  ctxShards: {
    expect: { counts: { global: 1, system: 0, auth: 0 }, calls: ["global.shardDirectory"] },
    reason: "ctx.shards.list reads the shard catalog, which lives in global:main",
    removedBy: "by design (paged, rare: fan-outs and admin)",
  },
  admin: {
    expect: { counts: { global: 0, system: 1, auth: 0 }, calls: ["system.state"] },
    reason: "admin endpoints read the System DO (cron state, restore journal)",
    removedBy: "by design",
  },
  crons: {
    expect: { counts: { global: 0, system: 1, auth: 0 }, calls: ["system.tick"] },
    reason: "the Cron Trigger wakes the System DO, which dispatches the due crons",
    removedBy: "by design",
  },
} satisfies Record<string, { expect: Calls; reason: string; removedBy: string }>;

/** The `buckets` layout's own entries (a new environment, #218 slice 8): the root is a singleton (`root`). */
export const ALLOWED_BUCKETS = {
  ctxShards: {
    expect: { counts: { global: 0, system: 0, auth: 0, root: 1 }, calls: ["root.dirOccupancy"] },
    reason:
      "ctx.shards.list reads the directory root's occupancy (which buckets hold the kind), then those buckets: one root.dirOccupancy per page, exactly ⌈shards / page size⌉ for a full listing. Only an action's (or an admin read's) ctx.shards reaches it: no query, mutation or subscription can call it, and no sharded operation's own path does",
    removedBy: "by design (paged, rare: fan-outs and admin; D-87, #250; #218 slice 8)",
  },
  bucketWake: {
    expect: { counts: { global: 0, system: 0, auth: 0, root: 1 }, calls: ["root.dirOccupy"] },
    reason:
      "a bucket's boot re-asserts the pairs it holds to the root in one batched dirOccupy (catalog §4.5 V1, what 6b′'s root-loss recovery relies on): off every ack path, in the bucket's own scope (its `_dir.reassert` point; the shard whose call woke it counts 0), never in a sharded query's, mutation's, subscription's or action's; at most one per bucket wake: a bucket wakes only after an idle eviction, so at most N per idle period per environment (N × 3600 s / the idle time an hour at worst, sparse traffic; about N an hour with the hourly aggregates' alarm), independent of the shard count and bounded whatever the request rate",
    removedBy: "by design (D-87, #250; catalog §4.5 V1)",
  },
  lostMarker: {
    expect: { counts: { global: 0, system: 0, auth: 0, root: 1 }, calls: ["root.dirRootStatus"] },
    reason:
      "in an app with a global index, global:main with the layout secret and without its record of `open` (a restore to before it, a marker from a runtime that stored no record beside it, or a migration under way) asks the root whether the layout is open: once per boot, in `restoreFinish` and in the walk of an index's build; at most once a minute while its index entries may be wrong. The answer `open` is stored, and no later boot asks (routing.md §3.2, catalog.md §4.6)",
    removedBy: "by design (#248)",
  },
  projectionNotice: {
    expect: { counts: { global: 1, system: 0, auth: 0 }, calls: ["global.projNotice"] },
    reason:
      "in an app with a projection whose `to` is `global:main`: an index bucket whose rows changed tells `global:main`, which then asks it for them. From the bucket's alarm alone, off every ack path and in no operation's scope; at most one a second from each bucket, whatever the number of tenants that changed and of projections, so at most the number of index buckets a second in all; at most one a minute from a bucket that `global:main` does not come to; none when no row changed",
    removedBy: "by design (#249, docs/design/projections.md §2.1)",
  },
} satisfies Record<string, { expect: Calls; reason: string; removedBy: string }>;
