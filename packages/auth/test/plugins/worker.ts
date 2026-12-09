// Test-only Worker: an Ember app wired the way the generated entry is (functions + the Better Auth Durable Object with
// the profile outbox), with the plugin config of `auth.config.ts`.
import { env } from "cloudflare:workers";
import { authOutbox, createEmberWorker } from "@freecorps/ember-runtime";
import createEngine from "@freecorps/ember-server";
import { withInternalRefreshForTests } from "../../src/refresh/test-flag.ts";
import { withTestShards } from "../../src/shards/flag.ts";
import { emberAuthLazy } from "../../src/lazy.ts";
import { emberAuth } from "../../src/worker.ts";
import authConfig, { ember, GENERIC_OAUTH2, GENERIC_OIDC, ORIGIN } from "./auth.config.ts";
import { GOOGLE_APIS, google, IDP, idp, interceptFetch, PWNED, pwned } from "./fakes.ts";
import * as app from "./app.ts";

export { Shard, System } from "@freecorps/ember-runtime";

// The sso and genericOAuth plugins reach the IdP with the global fetch, from inside the Auth DO (same isolate); so do
// haveIBeenPwned (the range API) and oneTap (Google's keys).
interceptFetch(IDP, (r) => idp.handle(r));
interceptFetch(PWNED, (r) => pwned.handle(r));
interceptFetch(GOOGLE_APIS, (r) => google.handle(r));
for (const c of [GENERIC_OIDC, GENERIC_OAUTH2]) idp.clients.set(c.clientId, c.clientSecret);

export const SHARD = "global:main";
const outbox = authOutbox({ shard: SHARD, fn: "users:sync", journalGraceMs: 500, backoffBaseMs: 20, backoffMaxMs: 100 });
// The feed (#217 b2) on, behind the internal test flag: `feed.test.ts` runs the plugins' rows of §3.1's table.
export const auth = emberAuth(authConfig, withInternalRefreshForTests({ project: "plug", strictHashing: true, apiKeys: true, onUserChange: outbox.onUserChange }));
export const Auth = outbox.wrap(auth.Auth);

/**
 * #217 c2, review A-2: Auth shards (N = 2, the `testShards` flag) wrapped by `authOutbox`, as D-c16 runs them with
 * profile sync on. The outbox's drain moves the alarm first, then the uniqueness directory's alarm runs: the alarm the
 * handler leaves is recorded at its end (`directoryOutboxAlarms`), before workerd can fire the next one.
 */
export const shardsOutbox = authOutbox({ shard: SHARD, fn: "users:sync", batch: 2, journalGraceMs: 500, backoffBaseMs: 20, backoffMaxMs: 100 });
const shardsSettings = (binding: string) => withTestShards({ project: "plug-shards", binding, onUserChange: shardsOutbox.onUserChange }, { shards: 2, placeKey: "5a".repeat(32) });
const shardsOutboxAuth = emberAuth({ emailAndPassword: { enabled: true } }, shardsSettings("AUTH_SHARDS_OUTBOX"));
// The same through `emberAuthLazy`, as the generated Worker entry builds it: its `Auth` forwards the alarm to the full class.
const shardsOutboxLazy = emberAuthLazy(async () => ({ default: { emailAndPassword: { enabled: true } } }), shardsSettings("AUTH_SHARDS_OUTBOX_LAZY"), () => import("../../src/worker.ts"));
export const directoryOutboxAlarms: Array<{ at: number | null; endedAt: number }> = [];
/** The outbox-wrapped class, recording the alarm its handler leaves. */
const recording = <C extends abstract new (...args: any[]) => { ctx: DurableObjectState }>(Base: C) => {
  abstract class Recording extends Base {
    async alarm(info?: AlarmInvocationInfo): Promise<void> {
      // The outbox wrap's alarm (it calls the Auth class's own after its drain).
      await ((Base.prototype as { alarm(i?: AlarmInvocationInfo): Promise<void> }).alarm).call(this, info);
      directoryOutboxAlarms.push({ at: await this.ctx.storage.getAlarm(), endedAt: Date.now() });
    }
  }
  return Recording;
};
export const ShardsOutboxAuth = recording(shardsOutbox.wrap(shardsOutboxAuth.Auth) as unknown as abstract new (...args: any[]) => { ctx: DurableObjectState }) as unknown as typeof shardsOutboxAuth.Auth;
export const ShardsOutboxLazyAuth = recording(shardsOutbox.wrap(shardsOutboxLazy.Auth) as unknown as abstract new (...args: any[]) => { ctx: DurableObjectState }) as unknown as typeof shardsOutboxLazy.Auth;

const worker = createEmberWorker({ schema: app.schema, functions: { app, users: { sync: app.sync } }, auth, createEngine });
ember.revoke = (match) => worker.revokeSockets(env as never, SHARD, match);

export default worker;
export { ORIGIN };
