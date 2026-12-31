// Test-only Worker: an Ember app wired the way the generated entry is (functions + the Better Auth Durable Object with
// the profile outbox), with the plugin config of `auth.config.ts`.
import { DurableObject, env } from "cloudflare:workers";
import { stripe } from "@better-auth/stripe";
import { authOutbox, createEmberWorker, Shard as EmberShard } from "@freecorps/ember-runtime";
import createEngine from "@freecorps/ember-server";
import { admin, magicLink, organization, phoneNumber, username } from "better-auth/plugins";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { createAccessControl } from "better-auth/plugins/access";
import type { AuthCommandIn, AuthCommandOut } from "../../src/commands.ts";
import { withInternalRefreshForTests } from "../../src/refresh/test-flag.ts";
import { withTestShards } from "../../src/shards/flag.ts";
import { emberAuthLazy } from "../../src/lazy.ts";
import { emberAuth, type ProfileSyncHook } from "../../src/worker.ts";
import authConfig, { ember, GENERIC_OAUTH2, GENERIC_OIDC, magicLinks, ORIGIN, PRICE_PRO, stripeClient } from "./auth.config.ts";
import { GOOGLE_APIS, google, IDP, idp, interceptFetch, PWNED, pwned } from "./fakes.ts";
import * as app from "./app.ts";
import * as claims from "./claims-app.ts";
import * as operator from "./operator-app.ts";
import { shapes } from "./shapes.ts";
import { subsReplicas, subsTriggers } from "./subscriptions-world.ts";

export { System } from "@freecorps/ember-runtime";
export { SessionsOneAuth, SessionsTwoAuth } from "./session-events-world.ts";
export { SubsFourAuth, SubsOneAuth, SubsSerialAuth } from "./subscriptions-world.ts";
export { OrgStripeFourAuth, OrgStripeOneAuth } from "./org-stripe.ts";
export { HidesConfigAuth, HidesFourAuth, HidesNeitherAuth, HidesReplicasAuth, HidesSyncAuth } from "./init-hides.ts";
export { InitWritesFourAuth, InitWritesOneAuth } from "./init-writes.ts";
export { OrgFrozenFourAuth, OrgFrozenOneAuth, OrgGetterFourAuth, OrgGetterOneAuth, OrgInstanceFourAuth, OrgInstanceOneAuth } from "./org-options.ts";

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
  /** The Auth shard it reached (`ShardsCommandsAuth`: one of 4; else 0). */
  shard: number;
  source: string;
  batch: AuthCommandIn[];
  run(): Promise<AuthCommandOut[]>;
  abort(): void;
}
export const commandGate: { on?: ((call: CommandCall) => Promise<AuthCommandOut[]>) | undefined } = {};
/** Runs once the object has its answer about a session, before it gives it (`revoke.test.ts`). */
export const lookupGate: { on?: (() => Promise<void>) | undefined } = {};
export class Auth extends outbox.wrap(auth.Auth) {
  override async lookupSession(...a: Parameters<InstanceType<typeof auth.Auth>["lookupSession"]>) {
    const said = await super.lookupSession(...a);
    await lookupGate.on?.();
    return said;
  }
  override applyCommands(source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]> {
    const run = () => super.applyCommands(source, batch);
    return commandGate.on ? commandGate.on({ shard: 0, source, batch, run, abort: () => this.ctx.abort("test: the Auth DO crashes") }) : run();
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

/**
 * #235 slice 2 (`commands-shards.test.ts`): commands to N = 4 Auth shards, with the models that name one another across
 * them (organizations with teams, subscriptions). `cmdHooks.on` is the app's database hooks, for every op of `user` and
 * `member`; the calls go through `commandGate`, with the shard each reached.
 */
export const CMD_SHARDS = 4;
export const CMD_PLACE_KEY = "3c".repeat(32);
export const cmdHooks: { on?: ((model: string, op: string, row: Record<string, unknown>, ctx: unknown) => Promise<false | void>) | undefined; after?: ((model: string, op: string) => void) | undefined; /** The other shards run a version that does not know a reserve's `state`, nor says whether a user was deleted. */ oldDirectory?: boolean; /** An Auth shard no other shard can read or register with. */ down?: number | undefined; /** An Auth shard that answers no delivery. */ deaf?: number | undefined; /** Each call a deaf shard got, and the request id of each reserve. */ calls?: { deaf: number; reserves: Set<string> } | undefined } = {};
const cmdHooksOf = (model: string) =>
  Object.fromEntries(
    ["create", "update", "delete"].map((op) => [
      op,
      { before: async (row: Record<string, unknown>, ctx: unknown) => cmdHooks.on?.(model, op, row, ctx), after: async () => cmdHooks.after?.(model, op) },
    ]),
  );
const shardsCommandsOptions = {
  emailAndPassword: { enabled: true },
  baseURL: ORIGIN,
  trustedOrigins: [ORIGIN],
  databaseHooks: { user: cmdHooksOf("user"), member: cmdHooksOf("member") },
  plugins: [
    organization({ teams: { enabled: true } }),
    stripe({ stripeClient, stripeWebhookSecret: "whsec_test_ember_commands", subscription: { enabled: true, plans: [{ name: "pro", priceId: PRICE_PRO }] } }),
  ],
};
const shardsCommandsSettings = () => withTestShards({ project: "plug-commands", binding: "AUTH_SHARDS_COMMANDS" }, { shards: CMD_SHARDS, placeKey: CMD_PLACE_KEY });
export const shardsCommands = emberAuth(shardsCommandsOptions, shardsCommandsSettings());
export const shardsCommandsLazy = emberAuthLazy(async () => ({ default: shardsCommandsOptions }), shardsCommandsSettings(), () => import("../../src/worker.ts"));
export const cmdShardName = (k: number) => (k === 0 ? "auth" : `auth:${k}`);
export class ShardsCommandsAuth extends shardsCommands.Auth {
  override reserve({ state, ...m }: Parameters<InstanceType<typeof shardsCommands.Auth>["reserve"]>[0]) {
    cmdHooks.calls?.reserves.add(m.r);
    return super.reserve(state && !cmdHooks.oldDirectory ? { ...m, state } : m);
  }
  #index(): number {
    const ns = (env as { AUTH_SHARDS_COMMANDS: DurableObjectNamespace }).AUTH_SHARDS_COMMANDS;
    return Array.from({ length: CMD_SHARDS }, (_, k) => k).findIndex((k) => ns.idFromName(cmdShardName(k)).equals(this.ctx.id));
  }
  override async refAdd(m: Parameters<InstanceType<typeof shardsCommands.Auth>["refAdd"]>[0]) {
    if (cmdHooks.down === this.#index()) throw new Error("test: this Auth shard is down");
    const a = await super.refAdd(m);
    return cmdHooks.oldDirectory && "deleted" in a ? { deleted: true as const } : a;
  }
  override async deliver(m: Parameters<InstanceType<typeof shardsCommands.Auth>["deliver"]>[0]) {
    if (cmdHooks.deaf === this.#index()) {
      if (cmdHooks.calls) cmdHooks.calls.deaf++;
      await new Promise(() => {});
    }
    return super.deliver(m);
  }
  override async remote(m: Parameters<InstanceType<typeof shardsCommands.Auth>["remote"]>[0]) {
    if (cmdHooks.down === this.#index()) throw new Error("test: this Auth shard is down");
    return super.remote(m);
  }
  override applyCommands(source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]> {
    const run = () => super.applyCommands(source, batch);
    return commandGate.on ? commandGate.on({ shard: this.#index(), source, batch, run, abort: () => this.ctx.abort("test: the Auth shard crashes") }) : run();
  }
}
/**
 * #235 slice 3 (`commands-tenant.test.ts`): the same app at one Auth DO and at N = 4, with every model of the tenant
 * checks and fields only a system source writes. The commands' options are read on every call, so a test sets them;
 * `tenantHooks.on` is the app's `before` hooks (its answer included), `down` an Auth shard no other can read.
 */
export const tenantCommands: { system?: string[]; userShard?: string; orgMemberUsers?: boolean } = {};
export const tenantHooks: { /** Better Auth's own hooks before somebody joins. */ joining?: ((by: "accept" | "addMember") => void | Promise<void>) | undefined; /** Better Auth's own hooks around a member's removal. */ removing?: ((when: "before" | "after") => void | Promise<void>) | undefined; on?: ((model: string, op: string, row: Record<string, unknown>) => unknown) | undefined; /** The app's `beforeUpdateTeam`. */ updatingTeam?: (() => unknown) | undefined; /** Before each call an Auth shard gets from another one. */ remote?: ((op: string, model: string) => Promise<void>) | undefined; down?: number | undefined; /** Each `applyCommands` call goes through it: `abort` resets the Auth shard it reached, its storage kept. */ apply?: ((call: { run(): Promise<AuthCommandOut[]>; abort(): void }) => Promise<AuthCommandOut[]>) | undefined } = {};
const tenantHooksOf = (model: string) => Object.fromEntries(["create", "update", "delete"].map((op) => [op, { before: async (row: Record<string, unknown>) => tenantHooks.on?.(model, op, row) }]));
/** Columns whose values are stored in another form than they are given (`import-again.test.ts`). */
const storedForms = {
  prefs: { type: "json", required: false },
  tags: { type: "string[]", required: false },
  // Encrypted, as it were: another text each time, and the same one read back.
  sealed: { type: "string", required: false, transform: { input: (v: unknown) => (typeof v === "string" ? `${crypto.randomUUID()}:${v}` : v), output: (v: unknown) => (typeof v === "string" ? v.slice(37) : v) } },
  salted: { type: "string", required: false, transform: { input: (v: unknown) => (typeof v === "string" ? crypto.randomUUID() : v) } },
};
const tenantOptions = {
  emailAndPassword: { enabled: true },
  baseURL: ORIGIN,
  trustedOrigins: [ORIGIN],
  databaseHooks: Object.fromEntries(["user", "session", "member", "team", "teamMember", "organization", "invitation"].map((m) => [m, tenantHooksOf(m)])),
  session: { cookieCache: { enabled: true } },
  hooks: { before: createAuthMiddleware(async (ctx) => ember.before?.(ctx)), after: createAuthMiddleware(async (ctx) => {
    ember.seen?.(ctx.path, ctx.context.session);
    if (ember.readAfter) await getSessionFromCtx(ctx);
  }) },
  emailVerification: { sendVerificationEmail: async () => {} },
  user: { deleteUser: { enabled: true }, additionalFields: { locale: { type: "string", required: false }, tier: { type: "string", required: false, input: false }, vault: { type: "string", required: false, returned: false }, ...storedForms } },
  plugins: [
    organization({
      teams: { enabled: true },
      ac: createAccessControl({ project: ["read"] }),
      dynamicAccessControl: { enabled: true },
      organizationHooks: { beforeAcceptInvitation: async () => tenantHooks.joining?.("accept"), beforeAddMember: async () => tenantHooks.joining?.("addMember"), beforeRemoveMember: async () => tenantHooks.removing?.("before"), afterRemoveMember: async () => tenantHooks.removing?.("after"), beforeUpdateTeam: async () => tenantHooks.updatingTeam?.() as never },
      // `stripeCustomerId` as the stripe plugin's organization mode declares it.
      schema: { member: { additionalFields: { seat: { type: "number", required: false, input: false } } }, organization: { additionalFields: { stripeCustomerId: { type: "string", required: false, input: false } } } },
    }),
    admin(),
    phoneNumber({ sendOTP: () => {} }),
    username({ immutableUsername: true }),
    magicLink({ sendMagicLink: ({ email, url, token }) => void magicLinks.push({ email, url, token }) }),
    stripe({ stripeClient, stripeWebhookSecret: "whsec_test_ember_tenant", subscription: { enabled: true, plans: [{ name: "pro", priceId: PRICE_PRO }] } }),
  ],
  ember: { commands: tenantCommands },
};
export const tenantOne = emberAuth(tenantOptions as never, { project: "plug-tenant", binding: "AUTH_TENANT_ONE" });
export const tenantFour = emberAuth(tenantOptions as never, withTestShards({ project: "plug-tenant", binding: "AUTH_TENANT_FOUR" }, { shards: CMD_SHARDS, placeKey: CMD_PLACE_KEY }));
export class TenantOneAuth extends tenantOne.Auth {
  override applyCommands(source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]> {
    const run = () => super.applyCommands(source, batch);
    return tenantHooks.apply ? tenantHooks.apply({ run, abort: () => this.ctx.abort("test: the Auth DO crashes") }) : run();
  }
}
/** The same with integer ids, which Better Auth converts (`Number`) on their way to SQLite; `serialInit.run`: what a plugin does in its `init`. */
export const serialInit: { run?: (ctx: { adapter: never }) => Promise<void> } = {};
export const tenantSerial = emberAuth({ ...tenantOptions, plugins: [...tenantOptions.plugins, { id: "serial-init", init: async (ctx: { adapter: never }) => serialInit.run?.(ctx) }], advanced: { database: { generateId: "serial" } } } as never, { project: "plug-tenant", binding: "AUTH_TENANT_SERIAL" });
/** The first field of the bookmark that a boot of the object of this name reads (`null`: it cannot be read); the platform's own without an entry. */
export const generations = new Map<string, string | null>();
export class TenantSerialAuth extends tenantSerial.Auth {
  constructor(ctx: DurableObjectState, env: never) {
    const real = ctx.storage.getCurrentBookmark.bind(ctx.storage);
    ctx.storage.getCurrentBookmark = async () => {
      const g = generations.get(ctx.id.name ?? "auth");
      if (g === null) throw new Error("test: no bookmark");
      return g === undefined ? real() : (await real()).replace(/^[0-9a-f]+/i, g);
    };
    super(ctx, env);
  }
}
/** Columns with names of their own (`fieldName`), hidden fields' among them (`auth-aliases.test.ts`), at one Auth DO and at N = 4. */
const renamedOptions = {
  baseURL: ORIGIN,
  session: { fields: { token: "session_token" } },
  user: { additionalFields: { vault: { type: "string", required: false, returned: false, fieldName: "vault_col" } } },
  plugins: [organization({ teams: { enabled: true }, schema: { organization: { fields: { name: "org_name" } }, teamMember: { fields: { membershipKey: "member_key" } } } })],
  ember: { commands: tenantCommands },
};
export const renamedOne = emberAuth(renamedOptions as never, { project: "plug-renamed", binding: "AUTH_RENAMED_ONE" });
export const renamedFour = emberAuth(renamedOptions as never, withTestShards({ project: "plug-renamed", binding: "AUTH_RENAMED_FOUR" }, { shards: CMD_SHARDS, placeKey: CMD_PLACE_KEY }));
export const RenamedOneAuth = renamedOne.Auth;
export const RenamedFourAuth = renamedFour.Auth;
/** The commands' side of an Auth DO of the version before the tenant checks: it has `applyCommands` only, and refuses for good. */
export class BeforeTenantsAuth extends DurableObject {
  applyCommands(source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]> {
    return Promise.resolve(batch.map((c) => (source === "global:main" ? { id: c.id, ok: true } : { id: c.id, ok: false, error: { code: "CommandRefused", message: "only global:main sends Auth commands" } })));
  }
}
export class TenantFourAuth extends tenantFour.Auth {
  override applyCommands(source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]> {
    const run = () => super.applyCommands(source, batch);
    return tenantHooks.apply ? tenantHooks.apply({ run, abort: () => this.ctx.abort("test: the Auth shard crashes") }) : run();
  }
  override async remote(m: Parameters<InstanceType<typeof tenantFour.Auth>["remote"]>[0]) {
    const ns = (env as { AUTH_TENANT_FOUR: DurableObjectNamespace }).AUTH_TENANT_FOUR;
    if (tenantHooks.down !== undefined && ns.idFromName(cmdShardName(tenantHooks.down)).equals(this.ctx.id)) throw new Error("test: this Auth shard is down");
    await tenantHooks.remote?.(m.op, m.args.modelKey ?? m.args.model);
    return super.remote(m);
  }
}

/**
 * Whose Auth shards an app shard's commands go to, by the app shard's id; one it does not name has the Auth DO above. A
 * deployment has one answer, fixed when its module loads, and a `Shard` reads the number of Auth shards once, at its boot.
 * So the answer is each instance's own (`sendCommandsTo`, `helpers.ts`): an answer for the whole isolate would also be
 * kept by any other shard that happened to boot meanwhile (`global:main`, called to register a new shard).
 */
export type CommandsHost = { commands: typeof auth.commands };
export type SessionsHost = Pick<typeof auth, "sessionEvents">;
export const commandsTo = new Map<string, CommandsHost>();
/** #235 slice 5b: whose session events an app shard gets, by its id, the same way (`session-events.test.ts`). */
export const sessionsFrom = new Map<string, SessionsHost>();
/** Whom an app shard asks for its copies again, by its id, the same way (`auth-restore.test.ts`): N Auth shards, or the one Auth DO. */
export const copiesFrom = new Map<string, { family?: NonNullable<typeof shardsOutboxAuth.appSync>["replicas"]; one: () => unknown }>();
/** The rows of session events each app shard named here is sent, as they arrive. */
export const sessionWire = new Map<string, unknown[]>();
/** How many of them each delivery to it carried. */
export const sessionCalls = new Map<string, number[]>();
export class Shard extends EmberShard {
  constructor(ctx: DurableObjectState, e: ConstructorParameters<typeof EmberShard>[1]) {
    super(ctx, e);
    const to = commandsTo.get(ctx.id.toString());
    // The instance's configuration, which it reads from here on: its boot makes the engine after an `await`.
    const own = this as unknown as { cfg: { auth: object } };
    if (to) own.cfg = { ...own.cfg, auth: { ...own.cfg.auth, commands: to.commands } };
    const events = sessionsFrom.get(ctx.id.toString())?.sessionEvents;
    if (events) own.cfg = { ...own.cfg, auth: { ...own.cfg.auth, sessionEvents: events } };
    const copies = copiesFrom.get(ctx.id.toString());
    if (copies) own.cfg = { ...own.cfg, auth: { ...own.cfg.auth, appSync: { ...shardsOutboxAuth.appSync!, replicas: copies.family } }, replicas: { ...subsReplicas, sources: { auth: copies.one } } } as never;
  }
  override authInbox(...a: Parameters<EmberShard["authInbox"]>): ReturnType<EmberShard["authInbox"]> {
    return hanging.has(a[0]) ? new Promise(() => {}) : super.authInbox(...a);
  }
  override authSessionEvents(...a: Parameters<EmberShard["authSessionEvents"]>): ReturnType<EmberShard["authSessionEvents"]> {
    if (hanging.has(a[0])) return new Promise(() => {});
    sessionWire.get(a[0])?.push(...a[2]);
    sessionCalls.get(a[0])?.push(a[2].length);
    return super.authSessionEvents(...a);
  }
}

/** The app shards that never answer an Auth object's delivery (#597, `slow-targets.test.ts`). */
export const hanging = new Set<string>();

/** #235: the commands' sender, with short waits (`commands.test.ts`). */
export const COMMANDS = { batch: 4, timeoutMs: 400, backoffBaseMs: 20, backoffMaxMs: 100 };

/** An app whose JWTs and cookie cache live for an hour (`revoke.test.ts`). */
export const hourAuth = emberAuth({ baseURL: ORIGIN, emailAndPassword: { enabled: true }, ember: { jwtTtl: "1h", cookieCacheMaxAge: 3_600 } }, { project: "plug-hour", binding: "AUTH_HOUR" });
export const HourAuth = hourAuth.Auth;

// One app Worker serves the N = 1 plugin tests and the Auth shards above (N = 2): their profile rows reach
// `global:main`'s inbox (#217 c5c), which a deployment's app Worker accepts from its own `emberAuth`'s `appSync`. The
// N = 1 deliveries are unchanged by it (they never use the inbox).
export const appAuth = { ...auth, appSync: shardsOutboxAuth.appSync! };
const worker = createEmberWorker({ schema: app.schema, functions: { app, claims, operator, users: { sync: app.sync } }, auth: appAuth, authCommands: COMMANDS, replicas: subsReplicas, triggers: subsTriggers, createEngine });
ember.revoke = (match) => worker.revokeSockets(env as never, SHARD, match);

export default worker;
export { ORIGIN };
