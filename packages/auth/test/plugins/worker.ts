// Test-only Worker: an Ember app wired the way the generated entry is (functions + the Better Auth Durable Object with
// the profile outbox), with the plugin config of `auth.config.ts`.
import { env } from "cloudflare:workers";
import { authOutbox, createEmberWorker } from "@freecorps/ember-runtime";
import createEngine from "@freecorps/ember-server";
import type { AuthCommandIn, AuthCommandOut } from "../../src/commands.ts";
import { withInternalRefreshForTests } from "../../src/refresh/test-flag.ts";
import { withTestShards } from "../../src/shards/flag.ts";
import { emberAuthLazy } from "../../src/lazy.ts";
import { emberAuth, type ProfileSyncHook } from "../../src/worker.ts";
import authConfig, { ember, GENERIC_OAUTH2, GENERIC_OIDC, ORIGIN } from "./auth.config.ts";
import { GOOGLE_APIS, google, IDP, idp, interceptFetch, PWNED, pwned } from "./fakes.ts";
import * as app from "./app.ts";
import { shapes } from "./shapes.ts";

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
/**
 * Auth commands (#235, `commands.test.ts`): on, each `applyCommands` call goes through it, to lose an answer, delay a
 * call past its timeout, or abort the Auth DO at a chosen point (`abort`: the object is reset, its storage kept).
 */
export interface CommandCall {
  source: string;
  batch: AuthCommandIn[];
  run(): Promise<AuthCommandOut[]>;
  abort(): void;
}
export const commandGate: { on?: ((call: CommandCall) => Promise<AuthCommandOut[]>) | undefined } = {};
export class Auth extends outbox.wrap(auth.Auth) {
  override applyCommands(source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]> {
    const run = () => super.applyCommands(source, batch);
    return commandGate.on ? commandGate.on({ source, batch, run, abort: () => this.ctx.abort("test: the Auth DO crashes") }) : run();
  }
}

/**
 * #217 c2, review A-2: Auth shards (N = 2, the `testShards` flag) wrapped by `authOutbox`, as D-c16 runs them with
 * profile sync on. The outbox's drain moves the alarm first, then the uniqueness directory's alarm runs: the alarm the
 * handler leaves is recorded at its end (`directoryOutboxAlarms`), before workerd can fire the next one.
 */
export const shardsOutbox = authOutbox({ shard: SHARD, fn: "users:sync", batch: 2, journalGraceMs: 500, backoffBaseMs: 20, backoffMaxMs: 100 });
/** #217 c5c review A B1's seed: on, the app's hook passes the outbox a context without the Auth shard's consistent read. */
export const dropConsistentRead = { on: false };
const shardsHookOf: ProfileSyncHook = (event, user, c) => shardsOutbox.onUserChange(event, user, dropConsistentRead.on ? { storage: c.storage, env: c.env } : c);
const shardsSettings = (binding: string) => withTestShards({ project: "plug-shards", binding, onUserChange: shardsHookOf }, { shards: 2, placeKey: "5a".repeat(32) });
export const shardsOutboxAuth = emberAuth({ emailAndPassword: { enabled: true } }, shardsSettings("AUTH_SHARDS_OUTBOX"));
// The same through `emberAuthLazy`, as the generated Worker entry builds it: its `Auth` forwards the alarm to the full class.
export const shardsOutboxLazy = emberAuthLazy(async () => ({ default: { emailAndPassword: { enabled: true } } }), shardsSettings("AUTH_SHARDS_OUTBOX_LAZY"), () => import("../../src/worker.ts"));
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

/**
 * Gitar r4853775695: Auth shards (N = 2) whose profile hook records the change and never sets the alarm (an app's own
 * hook, or the outbox's while it is disabled). A test holds the home's `queryKey` (`globalThis[HOOK_ALARM_GATE]`) so
 * shard 0's alarm waits in D's check while a user change on shard 0 runs the hook; the alarm each handler leaves is
 * recorded at its end (`hookAlarms`).
 */
export const HOOK_ALARM_GATE = Symbol.for("ember.test.hookAlarmGate");
export const HOOK_PLACE_KEY = "5a".repeat(32);
export const hookEvents: string[] = [];
export const hookAlarms: Array<{ at: number | null; endedAt: number; hooked: boolean }> = [];
const gateOf = () => (globalThis as unknown as Record<symbol, { started: boolean; wait: Promise<void> } | undefined>)[HOOK_ALARM_GATE];
const shardsHook = emberAuth({ emailAndPassword: { enabled: true }, baseURL: "http://localhost", trustedOrigins: ["http://localhost"] }, withTestShards({ project: "plug-hook", binding: "AUTH_SHARDS_HOOK", onUserChange: (event) => void hookEvents.push(event) }, { shards: 2, placeKey: HOOK_PLACE_KEY }));
export class ShardsHookAuth extends shardsHook.Auth {
  override async queryKey(m: Parameters<InstanceType<typeof shardsHook.Auth>["queryKey"]>[0]) {
    const gate = gateOf();
    if (gate) {
      gate.started = true;
      await gate.wait;
    }
    return super.queryKey(m);
  }
  /** Records the alarm each handler leaves, and whether the hook ran during it. */
  override async alarm(info?: AlarmInvocationInfo): Promise<void> {
    const events = hookEvents.length;
    await (super.alarm as (i?: AlarmInvocationInfo) => Promise<void>).call(this, info);
    hookAlarms.push({ at: await this.ctx.storage.getAlarm(), endedAt: Date.now(), hooked: hookEvents.length > events });
  }
}

/** M2 on PR #477: an Auth DO at N = 1 whose plugins keep state on `this` (`shapes.ts`). */
export const shapesAuth = emberAuth({ emailAndPassword: { enabled: true }, baseURL: ORIGIN, trustedOrigins: [ORIGIN], plugins: shapes }, { project: "plug-shapes", binding: "AUTH_SHAPES" });
export const ShapesAuth = shapesAuth.Auth;

/** #235: the commands' sender, with short waits (`commands.test.ts`). */
export const COMMANDS = { batch: 4, timeoutMs: 400, backoffBaseMs: 20, backoffMaxMs: 100 };

// One app Worker serves the N = 1 plugin tests and the Auth shards above (N = 2): their profile rows reach
// `global:main`'s inbox (#217 c5c), which a deployment's app Worker accepts from its own `emberAuth`'s `appSync`. The
// N = 1 deliveries are unchanged by it (they never use the inbox).
const worker = createEmberWorker({ schema: app.schema, functions: { app, users: { sync: app.sync } }, auth: { ...auth, appSync: shardsOutboxAuth.appSync! }, authCommands: COMMANDS, createEngine });
ember.revoke = (match) => worker.revokeSockets(env as never, SHARD, match);

export default worker;
export { ORIGIN };
