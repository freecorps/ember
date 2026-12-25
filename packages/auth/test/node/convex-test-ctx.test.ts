// `ctx.authCommands` and `ctx.authAdmin` in a `convexTest` whose Better Auth is registered (#242): applied by the Auth DO's
// own code over the test's auth database, with the app's database hooks, and delivered to the organizations' shards. A gym.
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ActionCtx, anyApi, authCommandResult, componentBuilders, defineApp, defineComponent, defineSchema, defineShard, defineTable, defineTriggers, internalActionGeneric as internalAction, internalMutationGeneric as internalMutation, type MutationCtx, mutationGeneric as mutation, queryGeneric as query, runActionAs, unsafeRef, v } from "@freecorps/ember-server";
import { convexTest, type ConvexTestModules, type ConvexTestOptions, type TestConvex } from "@freecorps/ember-testing/convex-test";
import { getCurrentAdapter } from "@better-auth/core/context";
import { organization } from "better-auth/plugins";
import { defineAuth } from "../../src/index.ts";
import { bucketOfTag, shardOf } from "../../src/routing.ts";
import { register } from "../../src/test.ts";

/** What the app's hook on a new member does; the test sets it. */
let onMember: (m: { userId: string; organizationId: string; role: string }, ctx: unknown) => unknown = () => undefined;
/** A plugin that adds a hook as it starts. */
const lowerCase = { id: "lower", init: () => ({ options: { databaseHooks: { organization: { create: { before: async (o: { slug: string }) => ({ data: { ...o, slug: o.slug.toLowerCase() } }) } } } } }) };
const config = (ember: object = {}, more: object = {}) =>
  defineAuth({
    emailAndPassword: { enabled: true },
    user: { additionalFields: { pin: { type: "string", required: false, returned: false }, debt: { type: "string", required: false } } },
    databaseHooks: { user: { create: { before: async (u: { name: string }) => ({ data: { ...u, name: u.name.trim() } }) } }, member: { create: { before: (m: never, ctx: unknown) => onMember(m, ctx) } } },
    plugins: [organization()],
    ...more,
    ember: { hiddenUserFields: ["debt"], replicate: { organization: { shard: "gym" } }, ...ember },
  } as never);

const schema = defineSchema({
  shards: { gym: defineShard({ key: v.string() }) },
  tables: { log: defineTable({ what: v.string() }) },
});
type Cmd = [model: string, op: "create" | "update" | "delete" | "deleteMany", ...args: unknown[]];
const call = (api: unknown, [model, op, ...args]: Cmd) => (api as Record<string, Record<string, (...a: unknown[]) => unknown>>)[model]![op]!(...args);
const log = (ctx: MutationCtx, what: string) => void ctx.db.insert("log", { what });
const gym = {
  log: query({ handler: (ctx) => ctx.db.query("log").collect().map((r) => r.what) }),
  members: query({ handler: (ctx) => ctx.db.query("auth:member").collect().map((m) => m.role) }),
  /** Commands (`onComplete` by name: `gym:done`). */
  send: mutation({
    args: { commands: v.array(v.any()), fail: v.optional(v.boolean()) },
    handler: (ctx, { commands, fail }) => {
      const out = (commands as Cmd[]).map((c) => call(ctx.authCommands, c));
      if (fail) throw new Error("no");
      return out;
    },
  }),
  done: internalMutation({ args: authCommandResult, handler: (ctx, r) => log(ctx, r.ok ? "done" : `failed: ${r.error!.code}`) }),
  admin: internalAction({ args: { model: v.string(), op: v.string(), args: v.array(v.any()) }, handler: (ctx, { model, op, args }) => call(ctx.authAdmin, [model, op as never, ...args]) }),
};
const api = anyApi as never as { gym: { [K in keyof typeof gym]: never } };
const triggers = defineTriggers({
  "auth:member": (ctx: MutationCtx, change: { operation: string; newDoc: { role: string } | null }) => {
    if (change.newDoc?.role === "bad") throw new Error("no such role");
    log(ctx, `${change.operation} ${change.newDoc?.role ?? ""}`);
  },
} as never);
const modules: ConvexTestModules = { "../ember/_generated/api.ts": {}, "../ember/gym.ts": gym, "../ember/auth.config.ts": { default: config() }, "../ember/triggers.ts": { default: triggers } };

const open: Array<{ close(): void }> = [];
const start = (more: ConvexTestModules = {}, opts?: ConvexTestOptions) => {
  vi.useFakeTimers({ now: NOW });
  const t = convexTest(schema, { ...modules, ...more }, opts);
  open.push(t);
  const { adapter } = register(t);
  const create = async (model: string, data: Record<string, unknown>) => (await t.mutation(adapter.create, { input: { model, data } }))._id;
  const all = async (model: string) => (await t.query(adapter.findMany, { model, paginationOpts: { numItems: 100, cursor: null } })).page;
  const at = (id?: string) => ({ shard: id === undefined ? "global:main" : `gym:${id}` }) as never;
  return {
    t,
    adapter,
    create,
    all,
    send: (commands: Cmd[], id?: string, more: object = {}) => t.mutation(api.gym.send, { commands, ...more } as never, at(id)) as Promise<unknown[]>,
    admin: (id: string | undefined, model: string, op: string, ...args: unknown[]) => t.action(async (ctx) => call(ctx.authAdmin, [model, op as never, ...args]) as Promise<never>, {}, at(id)),
    finish: () => t.finishAllScheduledFunctions(vi.runAllTimers),
    log: (id?: string): Promise<string[]> => t.query(api.gym.log, {} as never, at(id)),
    members: (id: string): Promise<string[]> => t.query(api.gym.members, {} as never, at(id)),
  };
};
type World = ReturnType<typeof start>;
const NOW = 1_800_000_000_000;
const user = (name: string) => ({ name, email: `${name.trim().toLowerCase()}@gym.test`, emailVerified: true, createdAt: NOW, updatedAt: NOW });
const org = (slug: string) => ({ name: slug, slug, createdAt: NOW });
const member = (organizationId: string, userId: string, role = "member") => ({ organizationId, userId, role, createdAt: NOW });
/** A gym with an owner, and somebody who is not in it. */
const world = async (w: World) => {
  const [id, ana, bia] = [await w.create("organization", org("iron")), await w.create("user", user("Ana")), await w.create("user", user("Bia"))];
  await w.create("member", member(id, ana, "owner"));
  return { id, ana, bia };
};
const told = { onComplete: "gym:done" };
const by = (field: string, value: string | number) => [{ field, value }];
const mute = (method: "warn" | "error") => vi.spyOn(console, method).mockImplementation(() => {});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  onMember = () => undefined;
  for (const t of open.splice(0)) t.close();
});

describe.each([1, 4])("ctx.authCommands, %i Auth shards", (authShards) => {
  it("are applied through Better Auth when the scheduled functions run, and reach the shard", async () => {
    const w = start({}, { authShards });
    const { id, bia } = await world(w);
    onMember = (m) => ({ data: { ...m, role: `${m.role},guest` } });
    const [sent] = (await w.send([["member", "create", member(id, bia, "trainer")]], id)) as [{ rowId: string }];
    // Not yet: the mutation only wrote the command.
    expect(await w.members(id)).toEqual(["owner"]);
    await w.finish();
    expect(await w.members(id)).toEqual(["owner", "trainer,guest"]);
    expect(await w.log(id)).toEqual(["insert owner", "insert trainer,guest"]);
    expect(await w.t.query(w.adapter.findOne, { model: "member", where: [{ field: "_id", value: sent.rowId }] })).toMatchObject({ userId: bia, role: "trainer,guest", _creationTime: expect.any(Number) });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("several, by an id and by a key; what onComplete is told", async () => {
    const w = start({}, { authShards });
    const { id, ana } = await world(w);
    await w.send([["user", "update", by("email", "ana@gym.test"), { name: "Ana B" }], ["organization", "update", by("slug", "iron"), { name: "Iron" }, told], ["member", "deleteMany", by("organizationId", id)]]);
    await w.finish();
    expect((await w.all("user")).find((u) => u._id === ana)).toMatchObject({ name: "Ana B" });
    expect(await w.all("organization")).toMatchObject([{ name: "Iron" }]);
    expect(await w.members(id)).toEqual([]);
    expect(await w.log(id)).toEqual(["insert owner", "delete "]);
    expect(await w.log()).toEqual(["done"]);
  });

  it("creates a user and what names them in one mutation", async () => {
    const w = start({}, { authShards });
    const { id } = await world(w);
    await w.t.mutation(async (ctx) => {
      const { rowId } = ctx.authCommands.user!.create(user(" Caio "));
      ctx.authCommands.member!.create(member(id, rowId));
    });
    await w.finish();
    // The app's hook on a new user ran.
    expect((await w.all("user")).map((u) => u.name)).toContain("Caio");
    expect(await w.members(id)).toEqual(["owner", "member"]);
  });

  it("a shard writes its own organization's; a failure is told to onComplete, or on the console", async () => {
    const warned = mute("warn");
    const w = start({}, { authShards });
    const { id, bia } = await world(w);
    const other = await w.create("organization", org("other"));
    await w.t.mutation(async (ctx) => {
      ctx.authCommands.member!.create(member(id, bia), told);
      ctx.authCommands.organization!.update(by("id", id), { name: "Mine now" });
    }, {}, { shard: `gym:${other}` });
    await w.finish();
    expect(await w.log(other)).toEqual([expect.stringMatching(/^failed: /)]);
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/^ember: AuthCommandFailed: NotFound: .*authCommands\.organization\.update/));
    expect(await w.members(id)).toEqual(["owner"]);
    expect(await w.all("organization")).toMatchObject([{ name: "iron" }, { name: "other" }]);
  });

  it("a mutation that fails sends none", async () => {
    const w = start({}, { authShards });
    const { id } = await world(w);
    await expect(w.send([["organization", "update", by("id", id), { name: "x" }]], id, { fail: true })).rejects.toThrow();
    await w.finish();
    expect(await w.all("organization")).toMatchObject([{ name: "iron" }]);
  });
});

describe("ctx.authCommands", () => {
  it("the hooks that a plugin adds as it starts run", async () => {
    const w = start({ "../ember/auth.config.ts": { default: config({}, { plugins: [organization(), lowerCase] }) } });
    await w.send([["organization", "create", org("STEEL")]]);
    await w.finish();
    expect(await w.all("organization")).toMatchObject([{ name: "STEEL", slug: "steel" }]);
  });

  it("one is due as its mutation commits: finishInProgressScheduledFunctions waits for it", async () => {
    const w = start();
    const { id } = await world(w);
    await w.send([["organization", "update", by("id", id), { name: "Iron" }]], id);
    vi.advanceTimersByTime(0);
    // It runs alone: a call made meanwhile comes after it.
    const read = w.all("organization");
    await w.t.finishInProgressScheduledFunctions();
    expect(await read).toMatchObject([{ name: "Iron" }]);
  });

  it("a hook that throws: tried again, said once, HookFailed in the end", async () => {
    const warned = mute("warn");
    const w = start();
    const { id, bia } = await world(w);
    onMember = () => {
      throw new Error("the door is shut");
    };
    await w.t.run(async (ctx) => void ctx.authCommands.member!.create(member(id, bia), told), { shard: `gym:${id}` });
    await w.finish();
    expect(await w.log(id)).toEqual(["insert owner", "failed: HookFailed"]);
    expect(warned.mock.calls).toEqual([[expect.stringMatching(/^convexTest: authCommands\.member\.create waits, and is tried again: .*the door is shut/)]]);
    expect(Date.now() - NOW).toBeGreaterThan(10 * 60_000);
  });

  it("a hook that waits for a timer, and for a call of the test", async () => {
    const w = start();
    const { id, bia } = await world(w);
    onMember = () => new Promise((go) => setTimeout(() => go(undefined), 30_000));
    await w.send([["member", "create", member(id, bia)]], id);
    await w.finish();
    expect(await w.members(id)).toEqual(["owner", "member"]);
    const warned = mute("warn");
    onMember = () => w.t.run(async () => 1).then(() => undefined);
    await w.send([["member", "delete", [...by("organizationId", id), ...by("userId", bia)]], ["member", "create", member(id, bia)]], id);
    await w.finish();
    expect(warned).toHaveBeenCalledWith(expect.stringContaining("t.run inside"));
  });

  it("a trigger that a command's row runs: its own commands go too, and its error leaves the row waiting", async () => {
    const w = start({ "../ember/triggers.ts": { default: defineTriggers({ "auth:member": (ctx: MutationCtx, c: { operation: string; newDoc: { role: string; organizationId: string } | null }) => {
      if (c.newDoc?.role === "bad") throw new Error("no such role");
      if (c.operation === "insert") ctx.authCommands.organization!.update(by("id", c.newDoc!.organizationId), { name: `with ${c.newDoc!.role}` });
    } } as never) } });
    const { id, bia } = await world(w);
    const refused = mute("error");
    await w.send([["member", "create", member(id, bia, "guest")]], id);
    await w.finish();
    expect(await w.all("organization")).toMatchObject([{ name: "with guest" }]);
    await w.send([["member", "update", by("userId", bia), { role: "bad" }]], id);
    await w.finish();
    expect(refused).toHaveBeenCalledWith(expect.stringContaining(`gym:${id} refused the rows`), expect.any(Error));
    expect(await w.members(id)).toEqual(["owner", "guest"]);
    await w.send([["member", "update", by("userId", bia), { role: "good" }]], id);
    await w.finish();
    expect(await w.members(id)).toEqual(["owner", "good"]);
  });

  it("without Better Auth in the test: refused, naming register", async () => {
    vi.useFakeTimers({ now: NOW });
    const { "../ember/triggers.ts": _, ...rest } = modules;
    const t = convexTest(schema, rest);
    open.push(t);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await t.mutation(api.gym.send, { commands: [["user", "delete", by("id", "x")]] } as never);
    for (const finish of [() => t.finishAllScheduledFunctions(vi.runAllTimers), () => t.finishInProgressScheduledFunctions()]) {
      await expect(finish()).rejects.toThrow(/wait in global:main, and .*@freecorps\/ember-auth\/test.*register\(t\)/);
    }
    await expect(t.action(async (ctx) => ctx.authAdmin.user!.count(by("id", "x")))).rejects.toThrow(/ctx\.authAdmin: .*register\(t\)/);
    const n = convexTest(schema, modules, { authShards: 4 });
    open.push(n);
    await expect(n.query(async () => 1)).rejects.toThrow(/authShards.*register\(t\)/);
  });

  it("a Better Auth that does not start: its error, from what waits for the commands", async () => {
    const printed = mute("error");
    const broken = { id: "broken", init: () => Promise.reject(new Error("no key for the door")) };
    const w = start({ "../ember/auth.config.ts": { default: config({}, { plugins: [organization(), broken] }) } });
    const { id } = await world(w);
    await w.send([["organization", "update", by("id", id), { name: "Iron" }]], id);
    await expect(w.finish()).rejects.toThrow("no key for the door");
    expect(printed).toHaveBeenCalled();
  });

  it("closed while one is applied: nothing more is written, or told", async () => {
    const [printed, warned] = [mute("error"), mute("warn")];
    const w = start();
    const { id, bia } = await world(w);
    let go!: (x?: undefined) => void;
    const reached = new Promise<void>((ok) => (onMember = () => (ok(), new Promise((r) => (go = r)))));
    await w.send([["member", "create", member(id, bia)]], id);
    vi.advanceTimersByTime(0);
    await reached;
    w.t.close();
    go();
    await w.t.finishInProgressScheduledFunctions();
    expect([printed.mock.calls, warned.mock.calls]).toEqual([[], []]);
  });
});

describe.each([1, 4])("ctx.authAdmin, %i Auth shards", (authShards) => {
  it("reads and writes, by the shard's authority; the shards have the rows when it answers", async () => {
    const w = start({}, { authShards });
    const { id, ana, bia } = await world(w);
    // Its id is of its organization's shard, as the Auth object draws it.
    expect(bucketOfTag((await w.all("member"))[0]!._id)).toBe(authShards === 1 ? undefined : bucketOfTag(id));
    expect(await w.admin(undefined, "user", "findOne", by("email", "ana@gym.test"))).toMatchObject({ id: ana, name: "Ana" });
    expect(await w.admin(id, "member", "findMany", by("organizationId", id))).toMatchObject([{ userId: ana, role: "owner" }]);
    expect(await w.admin(id, "member", "create", member(id, bia))).toMatchObject({ userId: bia, role: "member" });
    expect(await w.members(id)).toEqual(["owner", "member"]);
    expect(await w.admin(id, "member", "count", by("organizationId", id))).toBe(2);
    expect(await w.admin(undefined, "user", "update", by("id", bia), { name: "Bia B" })).toMatchObject({ name: "Bia B" });
    await w.admin(undefined, "user", "delete", by("id", bia));
    expect(await w.members(id)).toEqual(["owner"]);
    const other = await w.create("organization", org("other"));
    expect(await w.admin(other, "member", "findMany", by("organizationId", id))).toEqual([]);
    await expect(w.admin(other, "organization", "update", by("id", id), { name: "x" })).rejects.toMatchObject({ code: "NotFound" });
  });

  it("never answers a secret field, which the test's adapter does", async () => {
    const w = start({}, { authShards });
    const { ana } = await world(w);
    await w.create("session", { token: "secret", userId: ana, expiresAt: NOW + 1e6, createdAt: NOW, updatedAt: NOW, ipAddress: "::1" });
    await w.t.mutation(w.adapter.updateOne, { input: { model: "user", update: { pin: "1234", debt: "10" }, where: [{ field: "_id", value: ana }] } });
    expect((await w.all("session"))[0]).toMatchObject({ token: "secret" });
    expect((await w.all("user"))[0]).toMatchObject({ pin: "1234", debt: "10" });
    const session = (await w.admin(undefined, "session", "findOne", by("userId", ana))) as object;
    expect(session).toMatchObject({ userId: ana });
    expect(session).not.toHaveProperty("token");
    const shown = await w.admin(undefined, "user", "findOne", by("id", ana));
    expect(shown).not.toHaveProperty("pin");
    expect(shown).not.toHaveProperty("debt");
    await expect(w.admin(undefined, "session", "findOne", by("userId", ana), { select: ["token"] })).rejects.toThrow();
    await w.create("account", { userId: ana, accountId: ana, providerId: "credential", password: "hash", createdAt: NOW, updatedAt: NOW });
    expect((await w.all("account"))[0]).toMatchObject({ password: "hash" });
    const [account] = (await w.admin(undefined, "account", "findMany", by("userId", ana))) as [object];
    expect(account).toMatchObject({ userId: ana });
    expect(account).not.toHaveProperty("password");
  });
});

describe("ctx.authAdmin", () => {
  it("a hook that throws is Unavailable, at once; a call inside t.run's callback is refused", async () => {
    const w = start();
    const { id, bia } = await world(w);
    onMember = () => {
      throw new Error("the door is shut");
    };
    await expect(w.admin(id, "member", "create", member(id, bia))).rejects.toMatchObject({ code: "Unavailable", message: expect.stringContaining("the door is shut") });
    expect(await w.members(id)).toEqual(["owner"]);
  });

  it("an action that a component tries again writes once; a component's own function has none", async () => {
    const c = componentBuilders();
    const retries = defineComponent({
      name: "retries",
      schema: defineSchema({ tables: {} }),
      functions: {
        lib: {
          twice: c.action({ args: { fn: v.string(), args: v.any() }, handler: async (ctx: ActionCtx, { fn, args }: { fn: string; args: unknown }) => [await runActionAs(ctx, unsafeRef<"action">(fn), args, "k"), await runActionAs(ctx, unsafeRef<"action">(fn), args, "k")] }),
          own: c.action({ handler: (ctx) => (ctx as unknown as ActionCtx).authAdmin.user!.count(by("id", "x")) }),
        },
      },
    } as never);
    const w = start({ "../ember/ember.config.ts": { default: defineApp().use(retries as never) } });
    const { id, bia } = await world(w);
    const run = { model: "member", op: "create", args: [member(id, bia)] };
    const twice = await w.t.action(async (ctx) => ctx.runAction(unsafeRef<"action">("@retries/lib:twice"), { fn: "&gym:admin", args: run }), {}, { shard: `gym:${id}` });
    expect(twice).toEqual([(twice as unknown[])[1], (twice as unknown[])[1]]);
    expect(await w.members(id)).toEqual(["owner", "member"]);
    await expect(w.t.action(async (ctx) => ctx.runAction(unsafeRef<"action">("@retries/lib:own"), {}))).rejects.toMatchObject({ code: "InvalidFunction", message: expect.stringContaining("not available in component functions") });
  });

  it("closed while it runs", async () => {
    const w = start();
    const { id, bia } = await world(w);
    let go!: (x?: undefined) => void;
    const reached = new Promise<void>((ok) => (onMember = () => (ok(), new Promise((r) => (go = r)))));
    const write = w.admin(id, "member", "create", member(id, bia));
    const refused = expect(write).rejects.toThrow("this harness is closed");
    await reached;
    w.t.close();
    go();
    await refused;
  });
});

describe("what several Auth shards refuse", () => {
  const four = { "../ember/auth.config.ts": { default: config({ shards: 4 }) } };
  it.each([["the app's ember.shards", four, undefined], ["the option authShards", {}, { authShards: 4 }]] as const)("%s", async (_, more, opts) => {
    const w = start(more, opts);
    const { ana } = await world(w);
    await expect(w.send([["user", "update", by("name", "Ana"), { name: "x" }]])).rejects.toMatchObject({ code: "CommandNotRoutable" });
    await expect(w.admin(undefined, "user", "findMany", by("name", "Ana"))).rejects.toMatchObject({ code: "CommandNotRoutable" });
    expect(await w.admin(undefined, "user", "count", by("id", ana))).toBe(1);
  });

  it("and one takes", async () => {
    const w = start(four, { authShards: 1 });
    await world(w);
    mute("warn");
    await w.send([["user", "update", by("name", "Ana"), { name: "x" }]]);
    await w.finish();
    expect((await w.all("user")).map((u) => u.name)).toEqual(["x", "Bia"]);
    expect(await w.admin(undefined, "user", "findMany", by("name", "x"))).toHaveLength(1);
  });

  it("a hook's write to another shard, a move to one, and a read that scans, whatever the hook does with the error", async () => {
    const w = start(four);
    const { id, ana, bia } = await world(w);
    // One whose owner is another shard.
    let away = await w.create("organization", org("o0"));
    for (let i = 1; shardOf(away, 4) === shardOf(id, 4); i++) away = await w.create("organization", org(`o${i}`));
    const mine = (await w.all("member"))[0]!._id;
    await expect(w.send([["member", "update", by("id", mine), { organizationId: away }]])).rejects.toMatchObject({ code: "CommandNotRoutable" });
    type Adapter = { update(o: object): Promise<unknown>; findMany(o: object): Promise<unknown[]>; findOne(o: object): Promise<unknown> };
    const tries: Array<(a: Adapter) => Promise<unknown>> = [
      (a) => a.update({ model: "organization", where: by("id", away), update: { name: "taken" } }),
      (a) => a.update({ model: "member", where: by("id", mine), update: { organizationId: away } }),
      (a) => a.findMany({ model: "user", where: by("name", "Ana") }),
    ];
    for (const [i, attempt] of tries.entries()) {
      onMember = async () => void (await attempt((await getCurrentAdapter({} as never)) as never).catch(() => {}));
      await w.send([["member", "create", member(id, bia), told]], id);
      await w.finish();
      expect(await w.log(id)).toEqual(["insert owner", ...Array.from({ length: i + 1 }, () => "failed: CommandNotRoutable")]);
    }
    expect((await w.all("organization")).map((o) => o.name)).not.toContain("taken");
    expect(await w.members(id)).toEqual(["owner"]);
    // What names its shards is read, wherever it is.
    const seen: unknown[] = [];
    onMember = async () => {
      const a = (await getCurrentAdapter({} as never)) as never as Adapter;
      seen.push(await a.findOne({ model: "user", where: by("email", "ana@gym.test") }), await a.findOne({ model: "organization", where: by("id", away) }), await a.findMany({ model: "member", where: by("userId", ana) }));
    };
    await w.send([["member", "create", member(id, bia), told]], id);
    await w.finish();
    expect(seen).toMatchObject([{ id: ana }, { id: away }, [{ id: mine }]]);
    expect(await w.members(id)).toEqual(["owner", "member"]);
  });

  it("one that waits holds back its own Auth shard's, and no other's", async () => {
    mute("warn");
    const w = start(four);
    const { id, bia } = await world(w);
    let away = await w.create("organization", org("o0"));
    for (let i = 1; shardOf(away, 4) === shardOf(id, 4); i++) away = await w.create("organization", org(`o${i}`));
    onMember = () => {
      throw new Error("the door is shut");
    };
    const soon = async () => (vi.advanceTimersByTime(0), w.t.finishInProgressScheduledFunctions());
    await w.send([["member", "create", member(id, bia)]]);
    await soon();
    await w.send([["organization", "update", by("id", id), { name: "held" }], ["organization", "update", by("id", away), { name: "free" }]]);
    await soon();
    const names = async () => (await w.all("organization")).filter((o) => o._id === id || o._id === away).map((o) => o.name);
    expect(await names()).toEqual(["iron", "free"]);
    onMember = () => undefined;
    await w.finish();
    expect(await names()).toEqual(["held", "free"]);
  });

  it("a member who is nobody: waited for, then USER_NOT_FOUND", async () => {
    mute("warn");
    const w = start(four);
    const { id } = await world(w);
    await w.t.run(async (ctx) => void ctx.authCommands.member!.create(member(id, "nobody"), told), { shard: `gym:${id}` });
    await w.finish();
    expect(await w.log(id)).toEqual(["insert owner", "failed: USER_NOT_FOUND"]);
    expect(Date.now() - NOW).toBeGreaterThan(60_000);
  });

  it("authShards of no number of shards, or of an app that cannot have them", async () => {
    for (const authShards of [0, 3, 128]) await expect(start({}, { authShards }).t.query(async () => 1)).rejects.toThrow("a power of two from 1 to 64");
    const own = { "../ember/auth.config.ts": { default: config({}, { advanced: { database: { generateId: "serial" } } }) } };
    await expect(start(own, { authShards: 2 }).t.query(async () => 1)).rejects.toThrow();
  });
});

describe("what production does after a write, and a test does not", () => {
  it("the profile sync and the session events: said once", async () => {
    const warned = mute("warn");
    const users = { "../ember/users.ts": { sync: internalMutation({ handler: () => {} }) } };
    const events = { "../ember/auth.config.ts": { default: config({ replicate: { organization: { shard: "gym" }, events: { session: { to: () => "global:main", fn: unsafeRef("gym:done") } } } }) } };
    const w = start({ ...users, ...events });
    const { ana } = await world(w);
    for (const token of ["a", "b"]) await w.create("session", { token, userId: ana, expiresAt: NOW + 1e6, createdAt: NOW, updatedAt: NOW });
    expect(warned.mock.calls).toEqual([[expect.stringContaining("users:sync does not run in a test")], [expect.stringContaining("session events")]]);
    // An app that has neither.
    const plain = start();
    await plain.create("session", { token: "c", userId: (await world(plain)).ana, expiresAt: NOW + 1e6, createdAt: NOW, updatedAt: NOW });
    expect(warned).toHaveBeenCalledTimes(2);
  });
});
