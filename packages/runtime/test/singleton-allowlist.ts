// The singleton RPCs allowed off the steady state (PLAN D16, #221), with exact counts: test/singleton-guard.test.ts
// and examples/files-auth-jobs/test/singletons.test.ts (the real Auth DO) assert them. The list shrinks as the issues
// land: the test that uses an entry fails once its call is gone, and the entry goes with it.
//
// #220's pull layout (slice 3, D-73) adds and removes no entry: `registerShard` stays the catalog's RPC there (it only
// stops writing a target row), so `firstRegistration`/`dailyRegistration` stay with #218. The calls the layout retires
// (a target's post-restore `resync` and the buckets catalog's announcement) were never entries here; they are held at
// 0 by test/singleton-guard-pull.test.ts.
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
    reason: "a bearer token that is not a JWT (a session token) is looked up in the Auth DO, on every request that carries one",
    removedBy: "#217",
  },
  jwksFetch: {
    expect: { counts: { global: 0, system: 0, auth: 1 }, calls: ["auth.getJwks"] },
    reason: "a Worker isolate without an embedded JWKS (EMBER_AUTH_JWKS) fetches the Auth DO's keys on its first JWT (then every 15 min, or on an unknown kid)",
    removedBy: "#217",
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
