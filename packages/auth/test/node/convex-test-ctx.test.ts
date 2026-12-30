// `ctx.authCommands` and `ctx.authAdmin` in a `convexTest` whose Better Auth is registered (#242): applied by the Auth DO's
// own code over the test's auth database, with the app's database hooks, and delivered to the organizations' shards. A gym.
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ActionCtx, anyApi, authCommandResult, componentBuilders, defineApp, defineComponent, defineSchema, defineShard, defineTable, defineTriggers, fromAuth, internalActionGeneric as internalAction, internalMutationGeneric as internalMutation, type MutationCtx, mutationGeneric as mutation, queryGeneric as query, runActionAs, unsafeRef, v } from "@freecorps/ember-server";
import { convexTest, type ConvexTestModules, type ConvexTestOptions, type TestConvex } from "@freecorps/ember-testing/convex-test";
import { getCurrentAdapter } from "@better-auth/core/context";
import { organization } from "better-auth/plugins";
import { sso } from "@better-auth/sso";
import { type AuthEnv, defineAuth, onShard } from "../../src/index.ts";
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
  tables: { log: defineTable({ what: v.string() }), names: defineTable({ of: v.string(), name: v.string() }).replicated() },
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
  note: internalMutation({ args: { what: v.string() }, handler: (ctx, { what }) => log(ctx, what) }),
  /** Of the caller's own gym: what the app itself calls has no claim to check. */
  mine: internalMutation({ shard: { gym: fromAuth("org") as never }, args: { what: v.string() }, handler: (ctx, { what }) => log(ctx, what) }),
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
/** Bia is out of the gym again. */
const leave = async (w: World, user: string) => {
  for (const m of await w.all("member")) if (m.userId === user) await w.t.mutation(w.adapter.deleteOne, { input: { model: "member", where: [{ field: "_id", value: m._id }] } });
};
/** One of a shard that is not `id`'s, of four. */
const elsewhere = async (w: World, model: "organization" | "user", id: string) => {
  for (let i = 0; ; i++) {
    const made = await w.create(model, model === "user" ? user(`far${i}`) : org(`far${i}`));
    if (shardOf(made, 4) !== shardOf(id, 4)) return made;
  }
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

describe.each([1, 4])("a hook that takes long, %i Auth shards", (authShards) => {
  const wait = (ms: number) => new Promise<undefined>((go) => setTimeout(() => go(undefined), ms));

  it("a command's has 8 s of the test's clock: then it is undone, tried again, and HookFailed in the end", async () => {
    const warned = mute("warn");
    const w = start({}, { authShards });
    const { id, bia } = await world(w);
    // With several shards the hook runs twice: the member's user is registered in between, with their own shard.
    const most = authShards === 1 ? 7_900 : 3_900;
    onMember = () => wait(most);
    await w.send([["member", "create", member(id, bia), told]], id);
    await w.finish();
    expect(await w.log(id)).toEqual(["insert owner", "insert member", "done"]);
    expect(warned).not.toHaveBeenCalled();
    await leave(w, bia);
    onMember = () => wait(8_100);
    await w.send([["member", "create", member(id, bia), told]], id);
    await w.finish();
    expect(await w.log(id)).toEqual(["insert owner", "insert member", "done", "delete ", "failed: HookFailed"]);
    expect(await w.members(id)).toEqual(["owner"]);
    expect(warned.mock.calls).toEqual([[expect.stringMatching(/member\.create waits, and is tried again: .*did not finish within its deadline/)]]);
  });

  // What a timer's callback sets is the hook's too, though the test's clock runs it.
  const poll = (ms: number) => new Promise<undefined>((go) => {
    const turn = () => void ((ms -= 100) < 0 ? go(undefined) : setTimeout(turn, 100));
    turn();
  });
  const guarded = () => new Promise<undefined>((go) => {
    const guard = setTimeout(() => {}, 30_000);
    setTimeout(() => (clearTimeout(guard), setTimeout(() => go(undefined), 300)), 300);
  });
  it.each<[string, () => Promise<undefined>, string, string]>([
    ["a poll past both limits", () => poll(9_000), "failed: HookFailed", "Unavailable"],
    ["two waits, together past both", () => new Promise((go) => setTimeout(() => setTimeout(() => go(undefined), 5_000), 5_000)), "failed: HookFailed", "Unavailable"],
    ["a poll within both", () => poll(800), "done", "member"],
    ["a guard cleared in a callback", guarded, "done", "member"],
  ])("timers set in another's callback: %s", async (_, hook, command, admin) => {
    mute("warn");
    const w = start({}, { authShards });
    const { id, bia } = await world(w);
    onMember = hook;
    await w.send([["member", "create", member(id, bia), told]], id);
    await w.finish();
    expect((await w.log(id)).at(-1)).toBe(command);
    await leave(w, bia);
    let answered: string | undefined;
    void (w.admin(id, "member", "create", member(id, bia)) as Promise<{ role: string }>).then((m) => (answered = m.role), (e: { code: string }) => (answered = e.code));
    for (; answered === undefined; await turn()) vi.advanceTimersByTime(100);
    expect(answered).toBe(admin);
    // As above, the Auth shard goes on after `Unavailable`: past its own limit it ends in real time, and must not in the next test.
    await w.finish();
  });

  it("a call of ctx.authAdmin has 2 s: then it is Unavailable", async () => {
    const w = start({}, { authShards });
    const { id, bia } = await world(w);
    for (const [ms, answer] of [[authShards === 1 ? 1_900 : 900, "member"], [2_100, "Unavailable"]] as const) {
      onMember = () => wait(ms);
      let answered: string | undefined;
      const write = (w.admin(id, "member", "create", member(id, bia)) as Promise<{ role: string }>).then((m) => (answered = m.role), (e: { code: string }) => (answered = e.code));
      while (answered === undefined) {
        await turn();
        if (vi.getTimerCount()) vi.advanceTimersByTime(100);
      }
      await write;
      expect(answered).toBe(answer);
      if (answer === "member") await leave(w, bia);
    }
    // As there, what the Auth shard was doing is not undone.
    await w.finish();
    expect(await w.members(id)).toEqual(["owner", "member"]);
    await leave(w, bia);
    // Nor does it take along what the test writes meanwhile, when it fails after all.
    onMember = async () => {
      await wait(3_000);
      throw new Error("the door is shut");
    };
    let refused = false;
    const write = expect(w.admin(id, "member", "create", member(id, bia)).finally(() => (refused = true))).rejects.toMatchObject({ code: "Unavailable" });
    for (; !refused; await turn()) if (vi.getTimerCount()) vi.advanceTimersByTime(100);
    await write;
    const caio = w.create("user", user("Caio"));
    await w.finish();
    expect((await w.all("user")).map((u) => u._id)).toContain(await caio);
    expect(await w.members(id)).toEqual(["owner"]);
  });

  it("what no timer holds up counts for nothing, however far a test moves the clock", async () => {
    const warned = mute("warn");
    const w = start({}, { authShards });
    const { id, bia } = await world(w);
    // Some of it, a timer, and the rest.
    onMember = async () => {
      await work();
      await wait(1_000);
      await work();
      await wait(1_000);
    };
    await w.send([["member", "create", member(id, bia), told]], id);
    await w.finish();
    expect(await w.log(id)).toEqual(["insert owner", "insert member", "done"]);
    expect(warned).not.toHaveBeenCalled();
  });
});

/** Of the event loop, whatever fakes the timers. */
const turn = ((set) => () => new Promise((go) => set(go, 1)))(globalThis.setTimeout);
/** What takes longer than a few turns, and no timer. */
const work = async () => {
  const key = await crypto.subtle.importKey("raw", new Uint8Array(16), "PBKDF2", false, ["deriveBits"]);
  await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(16), iterations: 300_000 }, key, 256);
};

describe.each([1, 4])("how far a test moves the clock says nothing of a hook that waits for no timer, %i Auth shards", (authShards) => {
  it("a call of ctx.authAdmin, in an action that waits itself", async () => {
    const w = start({}, { authShards });
    const { id, bia } = await world(w);
    onMember = async () => (await work(), undefined);
    const waited = w.t.action(async (ctx) => {
      await new Promise((go) => setTimeout(go, 1_000));
      return ctx.authAdmin.member!.create(member(id, bia));
    }, {}, { shard: `gym:${id}` });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await waited).toMatchObject({ userId: bia });
    await leave(w, bia);
    const begun = w.admin(id, "member", "create", member(id, bia));
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(5_000), await turn();
    expect(await begun).toMatchObject({ userId: bia });
  });

  it.each([1_000, 10_000, 60_000])("a command, with finishAllScheduledFunctions moving it by %i ms at a time", async (ms) => {
    const warned = mute("warn");
    const w = start({}, { authShards });
    const { id, bia } = await world(w);
    onMember = async () => (await work(), undefined);
    await w.send([["member", "create", member(id, bia), told]], id);
    await w.t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(ms));
    expect(await w.log(id)).toEqual(["insert owner", "insert member", "done"]);
    expect(warned).not.toHaveBeenCalled();
  });

  it("only setTimeout is faked, and the clock is real: what the hook waits for counts all the same", async () => {
    mute("warn");
    const w = start({}, { authShards });
    const { id, bia } = await world(w);
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onMember = () => new Promise((go) => setTimeout(() => go(undefined), 30_000));
    const write = w.admin(id, "member", "create", member(id, bia)).then(() => "ok", (e: { code: string }) => e.code);
    let answered = false;
    void write.then(() => (answered = true));
    for (; !answered; await turn()) vi.runAllTimers();
    expect(await write).toBe("Unavailable");
  });
});

describe("ctx.authCommands", () => {
  it("one that is tried again: finishAllScheduledFunctions gets there in small steps, and says so when it cannot", async () => {
    mute("warn");
    const w = start();
    const { id, bia } = await world(w);
    let failures = 3;
    onMember = () => {
      if (failures-- > 0) throw new Error("the door is shut");
    };
    await w.send([["member", "create", member(id, bia), told]], id);
    await w.t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(100));
    expect(await w.log(id)).toEqual(["insert owner", "insert member", "done"]);
    await leave(w, bia);
    failures = 1;
    await w.send([["member", "create", member(id, bia)]], id);
    vi.advanceTimersByTime(0);
    await w.t.finishInProgressScheduledFunctions();
    await expect(w.t.finishAllScheduledFunctions(() => {})).rejects.toThrow(/a command of ctx\.authCommands in gym:.* waits until .*vi\.runAllTimers does/);
    await w.finish();
    expect(await w.members(id)).toEqual(["owner", "member"]);
  });

  it("one that is tried again, with a clock that moves by itself, as the real one: waited for, and no round of the jobs", async () => {
    mute("warn");
    const w = start();
    const { id, bia } = await world(w);
    let failures = 1;
    onMember = () => {
      if (failures-- > 0) throw new Error("the door is shut");
    };
    await w.send([["member", "create", member(id, bia), told]], id);
    // A second, in turns of about a millisecond each.
    await w.t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1), 5);
    expect(await w.log(id)).toEqual(["insert owner", "insert member", "done"]);
    await leave(w, bia);
    failures = Infinity;
    await w.send([["member", "create", member(id, bia)]], id);
    // Its first wait, a second as above, at once.
    vi.advanceTimersByTime(0);
    await w.t.finishInProgressScheduledFunctions();
    vi.advanceTimersByTime(1_000);
    // The waits double: two seconds are waited for. One that takes thousands of turns is said, and the turns are counted, not the time.
    await expect(w.t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1), 50)).rejects.toThrow(/a command of ctx\.authCommands in gym:.* waits until .* in 2000 turns .*vi\.runAllTimers does/);
    // (About 5,000 turns of the event loop, a millisecond or more each: 6 s on a fast machine.)
  }, 30_000);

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

  it("a hook that calls the app: onShard, once per key and test (#1046)", async () => {
    const note = (gymId: string, what: string) => ({ fn: unsafeRef<"mutation">("gym:note") as never, args: { what } as never, shard: `gym:${gymId}` });
    const calling = defineAuth((env: AuthEnv) => ({
      ...(config() as object),
      databaseHooks: {
        member: {
          create: {
            before: async (m: { organizationId: string; userId: string }) => {
              const n = note(m.organizationId, `joins: ${m.userId.length > 0}`);
              const once = () => onShard(env, n.shard).runMutation(n.fn, n.args, { key: m.userId });
              await Promise.all([once(), once()]);
              await once();
              await expect(onShard(env, n.shard).runMutation(n.fn, n.args, { key: "" })).rejects.toMatchObject({ code: "ValidationError" });
              await expect(onShard(env, "nope").runMutation(n.fn, n.args)).rejects.toMatchObject({ code: "bad_shard" });
              await onShard(env, n.shard).runMutation(unsafeRef<"mutation">("gym:mine") as never, { what: `mine: ${String(env.WORD)}` } as never);
              await expect(onShard(env, n.shard).runMutation(unsafeRef<"mutation">("gym:nobody") as never, {} as never)).rejects.toMatchObject({ code: "FunctionNotFound" });
            },
          },
        },
      },
    }) as never);
    for (let i = 0; i < 2; i++) {
      const env = { WORD: "before" };
      const w = start({ "../ember/auth.config.ts": { default: calling } }, { env });
      const { id, bia } = await world(w);
      env.WORD = "after";
      await w.send([["member", "create", member(id, bia)]], id);
      await w.finish();
      expect((await w.log(id)).filter((l) => l.startsWith("mine"))).toEqual(["mine: after"]);
      expect((await w.log(id)).filter((l) => l.startsWith("joins"))).toEqual(["joins: true"]); // three calls in the hook, with one key
    }
  });

  it("onShard where no Ember runs says so", async () => {
    await expect(onShard({}, "global:main").runQuery(unsafeRef<"query">("gym:log") as never, {} as never)).rejects.toThrow(/onShard: the app's functions cannot be reached here/);
  });

  it("a hook that waits for a call of the test", async () => {
    const w = start();
    const { id, bia } = await world(w);
    const warned = mute("warn");
    onMember = () => w.t.run(async () => 1).then(() => undefined);
    await w.send([["member", "create", member(id, bia)]], id);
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

  it("one that a trigger on a `.replicated()` table writes in another shard goes too", async () => {
    const named = defineTriggers({ names: (ctx: MutationCtx, c: { newDoc: { of: string; name: string } | null }) => {
      if (ctx.shard === `gym:${c.newDoc!.of}`) ctx.authCommands.organization!.update(by("id", c.newDoc!.of), { name: c.newDoc!.name });
    } } as never);
    const w = start({ "../ember/triggers.ts": { default: named } });
    const { id } = await world(w);
    // The first is in the copy that the shard starts from, the second comes after it.
    for (const name of ["Iron", "Steel"]) {
      await w.t.run(async (ctx) => void ctx.db.insert("names", { of: id, name }));
      await w.finish();
      expect(await w.all("organization")).toMatchObject([{ name }]);
    }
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
    // A command is still held to the app's own ember.shards, and refused when nobody can say what they are.
    const { "../ember/auth.config.ts": __, ...none } = rest;
    const broken = { get default(): never { throw new Error("no such door"); } };
    for (const [auth, one, two] of [
      [config({ shards: 4 }), "ok", "CommandNotRoutable"],
      [defineAuth(((env: { SHARDS?: string }) => config({ shards: Number(env.SHARDS) })) as never), "ok", "CommandNotRoutable"],
      [undefined, "InvalidFunction", "InvalidFunction"],
      ["no config", "InvalidFunction", "InvalidFunction"],
      [broken, "InvalidFunction", "InvalidFunction"],
    ] as const) {
      const s = convexTest(schema, { ...none, ...(auth && { "../ember/auth.config.ts": auth === broken ? broken : { default: auth } }) }, { env: { SHARDS: "4" } });
      open.push(s);
      const say = (field: string) => (s.mutation(api.gym.send, { commands: [["user", "delete", by(field, "x")]] } as never) as Promise<unknown>).then(() => "ok", (e: { code: string; message: string }) => (e.code === "InvalidFunction" ? expect(e.message).toMatch(/ember\.shards.*register\(t\)/) : undefined, e.code));
      expect([await say("id"), await say("name")]).toEqual([one, two]);
      // One that has no command needs none of it.
      expect(await s.query(api.gym.log, {} as never)).toEqual([]);
    }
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
  it("answered Unavailable, and the next call waits for a hook that nothing moves: the console says what for", async () => {
    const warned = mute("warn");
    const w = start();
    const { id, bia } = await world(w);
    onMember = () => new Promise((go) => setTimeout(() => go(undefined), 5_000));
    const write = expect(w.admin(id, "member", "create", member(id, bia))).rejects.toMatchObject({ code: "Unavailable" });
    let answered = false;
    void write.then(() => (answered = true));
    for (; !answered; await turn()) if (vi.getTimerCount() && Date.now() < NOW + 2_000) vi.advanceTimersByTime(500);
    const next = w.members(id);
    await vi.waitFor(() => expect(warned).toHaveBeenCalledWith(expect.stringMatching(/answered Unavailable, .*still runs.*vi\.runAllTimers\(\)/)), { timeout: 4_000 });
    vi.advanceTimersByTime(3_000);
    expect(await next).toEqual(["owner", "member"]);
  });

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
    const away = await elsewhere(w, "organization", id);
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
    // Each is a call to another shard, so none is made inside the command: it is undone, and starts again with the answer.
    expect(seen.slice(-3)).toMatchObject([{ id: ana }, { id: away }, [{ id: mine }]]);
    expect(await w.members(id)).toEqual(["owner", "member"]);
  });

  it("what a hook asks is answered as the Auth object answers it", async () => {
    mute("warn");
    const secret = { schema: { member: { additionalFields: { note: { type: "string", required: false, returned: false } } } } };
    const w = start({ "../ember/auth.config.ts": { default: config({ shards: 4 }, { plugins: [organization(secret as never), sso()] }) } });
    const { id, ana, bia } = await world(w);
    const here = shardOf(id, 4);
    const orgs: string[] = [];
    for (let i = 0; orgs.length < 9; i++) {
      const o = await w.create("organization", org(`o${i}`));
      if (shardOf(o, 4) !== here) orgs.push(o);
    }
    await w.create("verification", { identifier: "door", value: "open", expiresAt: NOW + 1e6, createdAt: NOW, updatedAt: NOW });
    const far = await elsewhere(w, "user", id);
    const mine = (await w.all("member"))[0]!._id;
    type Adapter = Record<"update" | "updateMany" | "findMany" | "findOne" | "create" | "count" | "delete", (o: object) => Promise<unknown>>;
    let seen: unknown;
    const asks: Array<[what: string, ask: (a: Adapter) => Promise<unknown>, told: string, seen?: unknown]> = [
      ["a scatter", (a) => a.findMany({ model: "invitation", where: by("email", "bia@gym.test") }), "failed: CommandNotRoutable"],
      ["a row's user changed", (a) => a.update({ model: "member", where: by("id", mine), update: { userId: bia } }), "failed: CommandNotRoutable"],
      ["updateMany of a directory key", (a) => a.updateMany({ model: "organization", where: by("id", id), update: { slug: "new" } }), "failed: CommandNotRoutable"],
      ["nine rows of other shards", async (a) => { for (const o of orgs) await a.findOne({ model: "organization", where: by("id", o) }); }, "failed: HookFailed"],
      // (With the user of the new member, whom their shard is asked for.)
      ["seven", async (a) => { const names = []; for (const o of orgs.slice(2)) names.push(((await a.findOne({ model: "organization", where: by("id", o) })) as { name: string }).name); return names.length; }, "done", 7],
      ["a verification of another shard", (a) => a.findOne({ model: "verification", where: by("identifier", "door") }), "done", null],
      ["a verification of its own", async (a) => {
        await a.create({ model: "verification", data: { identifier: "mine", value: "v", expiresAt: new Date(NOW + 1e6), createdAt: new Date(NOW), updatedAt: new Date(NOW) } });
        return ((await a.findOne({ model: "verification", where: by("identifier", "mine") })) as { value: string }).value;
      }, "done", "v"],
      ["memberships by a field that is never returned", (a) => a.findMany({ model: "member", where: [...by("userId", ana), ...by("note", "x")] }), "failed: CommandNotRoutable"],
      ["a provider by its domain", (a) => a.findOne({ model: "ssoProvider", where: by("domain", "gym.test") }), "failed: CommandNotRoutable"],
      ["a key that is taken", (a) => a.update({ model: "organization", where: by("id", id), update: { slug: "o0" } }), "failed: HookFailed"],
      ["a user's memberships written by the user", (a) => a.delete({ model: "member", where: by("userId", far) }), "failed: CommandNotRoutable"],
    ];
    for (const [what, ask, answer, value] of asks) {
      seen = undefined;
      onMember = async () => void (seen = await ask((await getCurrentAdapter({} as never)) as never));
      const before = (await w.log(id)).length;
      await w.send([["member", "create", member(id, bia), told]], id);
      await w.finish();
      const log = (await w.log(id)).slice(before);
      expect([what, log.at(-1), seen]).toEqual([what, expect.stringContaining(answer), value]);
      onMember = () => undefined;
      await leave(w, bia);
      expect(await w.members(id)).toEqual(["owner"]);
    }
    expect((await w.all("organization")).find((o) => o._id === id)).toMatchObject({ slug: "iron" });
  });

  it("a key that no index of a table keeps unique has one owner; a user's memberships are deleted on their own shard only", async () => {
    const customer = { additionalFields: { stripeCustomerId: { type: "string", required: false } } };
    const w = start({ "../ember/auth.config.ts": { default: config({ shards: 4, hiddenUserFields: [] }, { user: customer }) } });
    const { id, ana, bia } = await world(w);
    for (const u of [ana, ana, bia]) {
      await w.send([["user", "update", by("id", u), { stripeCustomerId: "cus_1" }, told]]);
      await w.finish();
    }
    expect(await w.log()).toEqual(["done", "done", "failed: Conflict"]);
    expect((await w.all("user")).filter((u) => u.stripeCustomerId)).toMatchObject([{ _id: ana }]);
    // Somebody of the shard of a gym, who is in another shard's too.
    const [here, there] = [id, await elsewhere(w, "organization", id)];
    let cy = await w.create("user", user("c0"));
    for (let i = 1; shardOf(cy, 4) !== shardOf(here, 4); i++) cy = await w.create("user", user(`c${i}`));
    for (const o of [here, there]) await w.create("member", member(o, cy));
    onMember = async () => void (await ((await getCurrentAdapter({} as never)) as never as { deleteMany(o: object): Promise<number> }).deleteMany({ model: "member", where: by("userId", cy) }));
    await w.send([["member", "create", member(here, bia)]], here);
    await w.finish();
    expect((await w.all("member")).filter((m) => m.userId === cy)).toMatchObject([{ organizationId: there }]);
  });

  it("one that waits holds back its own Auth shard's, and no other's", async () => {
    mute("warn");
    const w = start(four);
    const { id, bia } = await world(w);
    const away = await elsewhere(w, "organization", id);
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

it("a row that a hook writes: an integer id never given before, though the newest row is gone", async () => {
  const hook = async () => {
    const at = (await getCurrentAdapter(undefined as never)) as { create(o: object): Promise<{ id: unknown }> };
    made.push((await at.create({ model: "organization", data: { name: "new", slug: `new${made.length}`, createdAt: new Date() } })).id);
  };
  const made: unknown[] = [];
  const own = config({}, { databaseHooks: { user: { update: { before: hook } } }, advanced: { database: { generateId: "serial" } } });
  const w = start({ "../ember/auth.config.ts": { default: own } });
  const { id, ana } = await world(w);
  const gone = await w.create("organization", org("gone"));
  await w.t.mutation(w.adapter.deleteOne, { input: { model: "organization", where: [{ field: "_id", value: gone }] } });
  for (const name of ["A", "B"]) await w.admin(undefined, "user", "update", by("id", ana), { name });
  expect([id, gone, ...made]).toEqual(["1", "2", "3", "4"]);
  expect(await w.create("organization", org("last"))).toBe("5");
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
