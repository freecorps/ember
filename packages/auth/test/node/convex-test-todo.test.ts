// A `convexTest` of an app whose ember/auth.config.ts still has `todo("…")`s (#242): the suite runs, and what a missing option
// would decide is an error that names it. Each function of the app here would make its test pass falsely without that.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anyApi, defineSchema, defineShard, defineTable, actionGeneric as action, mutationGeneric as mutation, queryGeneric as query, unsafeRef, v } from "@freecorps/ember-server";
import { convexTest, type ConvexTestModules } from "@freecorps/ember-testing/convex-test";
import { organization, twoFactor } from "better-auth/plugins";
import { defineAuth, todo } from "../../src/index.ts";
import { register } from "../../src/test.ts";

const schema = defineSchema({ shards: { gym: defineShard({ key: v.string() }) }, tables: { log: defineTable({ what: v.string() }) } });
const gym = {
  members: query({ handler: (ctx) => ctx.db.query("auth:member").collect().map((m) => m.role) }),
  teams: query({ handler: (ctx) => ctx.db.query("auth:team").collect().length }),
  paying: query({ handler: (ctx) => ctx.db.query("auth:user").withIndex("by_plan", (q) => q.eq("plan", "pro")).collect().length }),
  who: query({ handler: (ctx) => ctx.auth.getUserIdentity()?.claims }),
  /** Answers whether somebody may join: a hook of Better Auth's may say no. */
  join: action({
    args: { userId: v.string(), organizationId: v.string() },
    handler: async (ctx, a) => {
      try {
        await ctx.authAdmin.member!.create({ ...a, role: "member", createdAt: Date.now() });
        return "joined";
      } catch {
        return "refused";
      }
    },
  }),
  joinLater: mutation({ args: { userId: v.string(), organizationId: v.string() }, handler: (ctx, a) => void ctx.authCommands.member!.create({ ...a, role: "member", createdAt: Date.now() }) }),
  joinSoon: mutation({ args: { userId: v.string(), organizationId: v.string() }, handler: (ctx, a) => void ctx.scheduler.runAfter(0, unsafeRef<"action">("gym:join"), a) }),
};
const api = anyApi as never as { gym: { [K in keyof typeof gym]: never } };
const NOW = 1_800_000_000_000;

const open: Array<{ close(): void }> = [];
const start = (config: () => unknown, more: ConvexTestModules = {}) => {
  const t = convexTest(schema, { "../ember/_generated/api.ts": {}, "../ember/auth.config.ts": async () => ({ default: config() }), "../ember/gym.ts": gym, ...more });
  open.push(t);
  const { adapter } = register(t);
  const create = async (model: string, data: Record<string, unknown>) => (await t.mutation(adapter.create, { input: { model, data } }))._id;
  const world = async () => {
    const [id, ana] = [await create("organization", { name: "iron", slug: "iron", createdAt: NOW }), await create("user", { name: "Ana", email: "ana@gym.test", emailVerified: true, createdAt: NOW, updatedAt: NOW })];
    await create("member", { organizationId: id, userId: ana, role: "owner", createdAt: NOW });
    return { id, ana, at: { shard: `gym:${id}` } as never };
  };
  const session = async (userId: string) => ({ subject: userId, sessionId: await create("session", { token: "s", userId, expiresAt: NOW * 2, createdAt: NOW, updatedAt: NOW }) });
  return { t, adapter, create, world, session };
};
const ember = { replicate: { organization: { shard: "gym" } } };
const withTodo = (options: () => object = () => ({}), own: object = {}) => () => defineAuth({ databaseHooks: todo("databaseHooks (convex/auth.ts:9)"), plugins: [organization()], ...options(), ember: { ...ember, ...own } } as never);
const HOOKS = /databaseHooks \(convex\/auth\.ts:9\)/;

let warned: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (warned = vi.spyOn(console, "warn").mockImplementation(() => {})));
afterEach(() => {
  for (const t of open.splice(0)) t.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const warnings = () => warned.mock.calls.map((c: unknown[]) => String(c[0]));

describe("the suite runs", () => {
  it("what the test writes, the copies, the triggers' shard and the identities; the missing options are told once", async () => {
    const load = { "../ember/auth.config.ts": () => import("./fixtures/todo.auth.config.ts") };
    // (A module of the app that has the config too, and comes first.)
    const more = { "../ember/_generated/api.ts": {}, "../ember/a.ts": async () => ({ config: (await load["../ember/auth.config.ts"]()).default }), ...load };
    for (let i = 0; i < 2; i++) {
      const { t, world, session } = start(() => undefined, more);
      const { ana, at } = await world();
      expect(await t.query(api.gym.members, {} as never, at)).toEqual(["owner"]);
      expect(await t.withIdentity(await session(ana)).query(api.gym.who, {} as never, at)).toMatchObject({ mail: "ana@gym.test" });
      // The second test has the module as the first one left it, and knows what it lacks.
      await expect(t.action(async (ctx) => ctx.authAdmin.user!.count([]))).rejects.toThrow(/what mail\.ts does as it loads .*\n.*emailVerification .*\n.*the plugin stripe\(\)/);
    }
    expect(warnings()).toEqual([expect.stringMatching(/missing:\n {2}- what mail\.ts does as it loads \(convex\/auth\.ts:3\)\n {2}- emailVerification .*\n {2}- the plugin stripe\(\) .*\n.*would add to auth:user .* reads as absent/)]);
  });

  it("two tests at once", async () => {
    const load = { "../ember/_generated/api.ts": {}, "../ember/auth.config.ts": () => import("./fixtures/todo.auth.config.ts") };
    await Promise.all([1, 2].map(async () => {
      const { t, world } = start(() => undefined, load);
      await world();
      await expect(t.action(async (ctx) => ctx.authAdmin.user!.count([]))).rejects.toThrow("emailVerification");
    }));
  });

  it("after a test without Better Auth, which reads the file and cannot", async () => {
    vi.resetModules();
    const load = { "../ember/_generated/api.ts": {}, "../ember/auth.config.ts": () => import("./fixtures/todo.auth.config.ts") };
    const plain = convexTest(schema, load);
    open.push(plain);
    expect(await plain.run(() => 1)).toBe(1);
    const { t, world } = start(() => undefined, load);
    await world();
    await expect(t.action(async (ctx) => ctx.authAdmin.user!.count([]))).rejects.toThrow("emailVerification");
  });

  it("nothing is said, and Better Auth starts, without a todo", async () => {
    const { t, world } = start(() => defineAuth({ plugins: [organization()], ember } as never));
    await world();
    expect(await t.action(async (ctx) => ctx.authAdmin.user!.count([]))).toBe(1);
    expect(warnings()).toEqual([]);
  });

  it("only while the file is read: elsewhere a todo() throws, also in a hook that runs meanwhile", async () => {
    let read!: (config: unknown) => void;
    const { t } = start(() => undefined, { "../ember/auth.config.ts": () => new Promise((go) => (read = (config) => go({ default: config }))) });
    const first = t.run(() => 1);
    await vi.waitFor(() => expect(read).toBeDefined());
    expect(() => todo("a hook (convex/auth.ts:30)")).toThrow("TODO(ember): ember/auth.config.ts is missing a hook (convex/auth.ts:30)");
    // (Not in the reading: this one is the test's.)
    expect(withTodo()).toThrow("databaseHooks");
    read(defineAuth({ plugins: [organization()], ember } as never));
    expect(await first).toBe(1);
  });
});

describe("what a missing option decides is refused", () => {
  it("a write through Better Auth, also when the app catches the error: a hook that says no may be missing", async () => {
    const { t, create, world } = start(withTodo());
    const { id, at } = await world();
    const bia = await create("user", { name: "Bia", email: "bia@gym.test", emailVerified: true, createdAt: NOW, updatedAt: NOW });
    await expect(t.action(api.gym.join, { userId: bia, organizationId: id } as never, at)).rejects.toThrow(HOOKS);
    // Once: the next call is another one.
    expect(await t.query(api.gym.members, {} as never, at)).toEqual(["owner"]);
  });

  it("a command, and a scheduled function that writes: the wait for them fails", async () => {
    vi.useFakeTimers({ now: NOW });
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const fn of [api.gym.joinLater, api.gym.joinSoon]) {
      const { t, create, world } = start(withTodo());
      const { id, at } = await world();
      const bia = await create("user", { name: "Bia", email: "bia@gym.test", emailVerified: true, createdAt: NOW, updatedAt: NOW });
      await t.mutation(fn, { userId: bia, organizationId: id } as never, at);
      await expect(t.finishAllScheduledFunctions(vi.runAllTimers)).rejects.toThrow(HOOKS);
      // Nobody waits for them here: the next call of the test says it.
      await t.mutation(fn, { userId: bia, organizationId: id } as never, at);
      await vi.advanceTimersByTimeAsync(600_000);
      await expect(t.query(api.gym.members, {} as never, at)).rejects.toThrow(HOOKS);
    }
  });

  it("a model, a field and a copied table that a missing plugin may have", async () => {
    const { t, create, adapter, world } = start(withTodo(() => ({ plugins: [organization(), todo("the plugin billing() (convex/auth.ts:20)", "plugin")] })));
    const { at } = await world();
    const BILLING = /the plugin billing\(\) \(convex\/auth\.ts:20\)/;
    await expect(create("subscription", { plan: "pro" })).rejects.toThrow(BILLING);
    await expect(t.query(adapter.findOne, { model: "user", where: [{ field: "plan", value: "pro" }] })).rejects.toThrow(BILLING);
    await expect(t.query(api.gym.teams, {} as never, at)).rejects.toThrow(BILLING);
    await expect(t.query(api.gym.paying, {} as never, at)).rejects.toThrow(BILLING);
    expect(await t.query(api.gym.members, {} as never, at)).toEqual(["owner"]);
  });

  it("a claim of a field that is not there; one that has it stays", async () => {
    const claims = { claims: ({ user }: { user: Record<string, unknown> }) => ({ banned: user.banned === true, name: user.name }) };
    const missing = start(withTodo(() => ({ plugins: [organization(), todo("the plugin admin() (convex/auth.ts:21)", "plugin")] }), claims));
    const w = await missing.world();
    const ana = await missing.session(w.ana);
    await expect(missing.t.withIdentity(ana).query(api.gym.who, {} as never, w.at)).rejects.toThrow(/ember\.claims reads user\.banned.*\n.*databaseHooks.*\n.*the plugin admin\(\)/);
    const there = start(withTodo(() => ({ user: { additionalFields: { banned: { type: "boolean", required: false } } }, plugins: [organization(), todo("x", "plugin")] }), claims));
    const w2 = await there.world();
    expect(await there.t.withIdentity(await there.session(w2.ana)).query(api.gym.who, {} as never, w2.at)).toMatchObject({ banned: false, name: "Ana" });
  });

  it("ember.claims with a todo() inside: no identity without them", async () => {
    const { t, world, session } = start(withTodo(undefined, { claims: () => todo("the claims (convex/auth.ts:40)") }));
    const { ana, at } = await world();
    await expect(t.withIdentity(await session(ana)).query(api.gym.who, {} as never, at)).rejects.toThrow("the claims (convex/auth.ts:40)");
  });

  it("at the first call: an option of `ember` that says who has what", async () => {
    for (const [own, at] of [
      [() => ({ claims: todo("X") }), "ember.claims"],
      [() => ({ shards: todo("X") }), "ember.shards"],
      [() => ({ replicate: todo("X") }), "ember.replicate"],
      [() => ({ replicate: { organization: { shard: todo("X") } } }), "ember.replicate.organization.shard"],
      [() => ({ hiddenUserFields: todo("X") }), "ember.hiddenUserFields"],
    ] as const) {
      const { t } = start(() => defineAuth({ plugins: [organization()], ember: { ...ember, ...own() } } as never));
      await expect(t.run(() => 1), at).rejects.toThrow(`${at} is still to write`);
    }
    const whole = start(() => defineAuth({ ember: todo("X") } as never));
    await expect(whole.t.run(() => 1)).rejects.toThrow("ember is still to write");
    // What a test does not go by.
    const ttl = start(() => defineAuth({ plugins: [organization(), twoFactor()], ember: { ...ember, jwtTtl: todo("X") } } as never));
    expect(await ttl.t.run(() => 1)).toBe(1);
  });

  it("a copy whose plugin is missing says so", async () => {
    const { t } = start(() => defineAuth({ plugins: [todo("the plugin organization() (convex/auth.ts:8)", "plugin")], ember } as never));
    await expect(t.run(() => 1)).rejects.toThrow(/needs the organization\(\) plugin.*\n.*missing:\n.*the plugin organization\(\) \(convex\/auth\.ts:8\)/);
  });
});
