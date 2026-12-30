// Test-only Worker: this app on workerd (Miniflare), wired the way the entry that `ember dev` / `ember deploy`
// generates is: functions + crons + the Better Auth Durable Object.
import { env } from "cloudflare:workers";
import { authOutbox, createEmberWorker, type EmberWorker } from "@freecorps/ember-runtime";
import { fromInternet } from "@freecorps/ember-example-testing/edge";
import { authReplicaSpec, defineAuth, onShard } from "@freecorps/ember-auth";
import { emberAuth } from "@freecorps/ember-auth/worker";
import { emberAuthLazy } from "@freecorps/ember-auth/lazy";
import { withTestShards } from "../../../packages/auth/src/shards/flag.ts";
import app from "../ember/ember.config.ts";
import authConfig from "../ember/auth.config.ts";
import crons from "../ember/crons.ts";
import createEngine from "@freecorps/ember-server";
import schema from "../ember/schema.ts";
import http from "../ember/http.ts";
import * as files from "../ember/files.ts";
import * as invites from "../ember/invites.ts";
import * as orgs from "../ember/orgs.ts";
import * as rates from "../ember/rates.ts";
import * as users from "../ember/users.ts";
import * as testing from "./testing.ts";
import { testingRef } from "./refs.ts";

export { Shard, System } from "@freecorps/ember-runtime";

// Profile sync: user changes are forwarded to `internal.users.sync` when the app defines it (this one does not).
// Organization replication (`ember.replicate` in auth.config.ts): the spec the CLI computes at build and embeds.
const outbox = authOutbox({
  shard: "global:main",
  replicate: authReplicaSpec(authConfig, { project: "files-auth-jobs" })!,
  replication: { backoffBaseMs: 20, backoffMaxMs: 100 },
});
/**
 * Worker-side refresh (#217 b5, `ember.refresh`): this app's config with the mode on. `AUTH`: `feedMaxAge` 2 s, so
 * B = A + S = 3 s bounds the revocation tests (refresh.test.ts). `AUTH_LAZY`: 60 s, so a measure of singleton RPCs
 * (singletons.test.ts) never meets a snapshot refresh that a clock decided; and no `ember.claims`, with which a cookie
 * request asks the Auth object (#651), measured there on `AUTH`.
 */
const { claims: _claims, ...withoutClaims } = authConfig.ember!;
/** A callback of Better Auth that writes in the app (auth-callbacks.test.ts): its key is the link's token. */
const emailAndPassword = {
  enabled: true,
  sendResetPassword: async ({ user, token }: { user: { email: string }; token: string }) => {
    await onShard(env as unknown as Record<string, unknown>, "org:mails").runMutation(testingRef.queueReset, { org: "mails", to: user.email, token }, { key: token });
  },
};
const withRefresh = (feedMaxAge: string, ember: typeof withoutClaims) => defineAuth({ ...authConfig, emailAndPassword, ember: { ...ember, refresh: { mode: "worker", feedMaxAge } } });
export const refreshConfig = withRefresh("2s", authConfig.ember!);
export const lazyRefreshConfig = withRefresh("60s", withoutClaims);
export const auth = emberAuth(refreshConfig, { project: "files-auth-jobs", onUserChange: outbox.onUserChange });
export const Auth = outbox.wrap(auth.Auth);
// The form the generated entry uses (`emberAuthLazy`, Better Auth loaded on the object's first event), with the same
// outbox: its own binding (AUTH_LAZY), reached directly by profile-sync-off.test.ts.
export const LazyAuth = outbox.wrap(
  emberAuthLazy(async () => ({ default: lazyRefreshConfig }), { project: "files-auth-jobs", onUserChange: outbox.onUserChange, binding: "AUTH_LAZY" }).Auth,
);
/**
 * #217 c5b2 (replica-family.test.ts): the same app's Auth at N = 4 Auth shards (the internal `testShards` flag, from
 * the auth package's source: tests only), wrapped by the same outbox, so its shards deliver into this app's org shards
 * as `auth` (shard 0) and `auth:<k>`. Every RPC of the package's stubs is recorded with the shard it reached; a test
 * may end the admin fan-out's calls itself (`deadline`).
 */
export const SHARDS_PLACE_KEY = "5a".repeat(32);
export const SHARDS_RPCS: Array<[shard: number, method: string]> = [];
export const REPLICAS_DEADLINE: { of?: () => Promise<unknown> | undefined } = {};
export const shardsAuth = emberAuth(
  authConfig,
  withTestShards(
    { project: "files-auth-jobs", binding: "AUTH_SHARDS" },
    { shards: 4, placeKey: SHARDS_PLACE_KEY, observeRpc: (k, m) => void SHARDS_RPCS.push([k, m]), deadline: (of) => (of === "replicas" ? REPLICAS_DEADLINE.of?.() : undefined) },
  ),
);
export const ShardsAuth = outbox.wrap(shardsAuth.Auth);

/** Alarm runs of each Auth object (by `id.toString()`), counted around the outbox's handler (profile-sync-off.test.ts). */
export const authAlarms = new Map<string, number>();
for (const C of [Auth, LazyAuth, ShardsAuth]) {
  const proto = C.prototype as unknown as { alarm(): Promise<void> };
  const alarm = proto.alarm;
  proto.alarm = async function (this: { ctx: DurableObjectState }) {
    const id = this.ctx.id.toString();
    authAlarms.set(id, (authAlarms.get(id) ?? 0) + 1);
    return alarm.call(this);
  };
}

/** A clock the tests can move (Durable Objects run in the test's isolate): `ctx.now` is `Date.now() + skew`. */
export const clock = { skew: 0 };

// As Cloudflare's edge: every request carries a cf-connecting-ip (`fromInternet`), so the deployed default of Better
// Auth's rate limiter runs here too (#285).
const worker = createEmberWorker({
  schema,
  functions: { files, invites, orgs, rates, users, testing },
  // ember/ember.config.ts: the app's dashboard screens (dashboard.test.ts).
  app,
  http,
  crons,
  auth,
  replicas: outbox.replicas,
  createEngine: (o) => createEngine({ ...o, now: () => Date.now() + clock.skew }),
  scheduler: { maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 100 },
  files: { gcGraceMs: 60_000 },
});
export default { ...worker, fetch: (request, env, ctx) => worker.fetch(fromInternet(request), env, ctx) } satisfies EmberWorker;
