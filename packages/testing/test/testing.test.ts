import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { anyApi, AppError, MAX_ANSWER_BYTES, fromAuth, defineErrors, defineSchema, defineTriggers, defineShard, defineTable, actionGeneric as action, mutationGeneric as mutation, queryGeneric as query, internalMutationGeneric as internalMutation, unsafeRef, v, type ApiFromModules, type MutationCtx } from "@freecorps/ember-server";
import { emberTest, type EmberTestOptions, expectError } from "../src/index.ts";
import { AUTH_HOST, type AuthHost } from "../src/held-run.ts";
import { harnessCatalog } from "../src/catalog-layout.ts";
import { harnessReplicas } from "../src/replicas-layout.ts";

const schema = defineSchema({
  shards: { room: defineShard({ key: v.string() }), org: defineShard({ key: v.string() }) },
  tables: {
    messages: defineTable({ room: v.string(), body: v.string(), author: v.optional(v.string()) }).index("by_room", ["room"]),
    log: defineTable({ what: v.string() }),
  },
});
const errors = defineErrors({ EmptyMessage: {}, TooLong: { data: v.object({ max: v.number() }) } });

const messages = {
  list: query({ args: { room: v.string() }, handler: (ctx, { room }) => ctx.db.query("messages").withIndex("by_room", (q) => q.eq("room", room)).collect().map((m) => (m as { body: string }).body) }),
  send: mutation({
    args: { room: v.string(), body: v.string() },
    errors: [errors.EmptyMessage, errors.TooLong],
    handler: (ctx, { room, body }) => {
      if (!body) ctx.fail.EmptyMessage();
      if (body.length > 5) ctx.fail.TooLong({ max: 5 });
      const id = ctx.db.insert("messages", { room, body, ...(ctx.auth.getUserIdentity() ? { author: ctx.auth.getUserIdentity()!.subject } : {}) });
      ctx.scheduler.runAfter(60_000, "messages:audit", { what: `sent ${body}` });
      return id;
    },
  }),
  audit: internalMutation({ args: { what: v.string() }, handler: (ctx, { what }) => ctx.db.insert("log", { what }) }),
  log: query({ handler: (ctx) => ctx.db.query("log").collect().map((r) => (r as { what: string }).what) }),
  shout: action({ args: { room: v.string(), body: v.string() }, handler: async (ctx, a): Promise<number> => {
    await ctx.runMutation(unsafeRef<"mutation">("messages:send"), { room: a.room, body: a.body.toUpperCase() });
    return ((await ctx.runQuery(unsafeRef<"query">("messages:list"), { room: a.room })) as string[]).length;
  } }),
  byRoom: query({ shard: { room: "room" }, args: { room: v.string() }, handler: (ctx) => ctx.db.query("messages").collect().length }),
  inOrg: query({ shard: { org: fromAuth("org") }, handler: (ctx) => ctx.db.query("log").collect().map((r) => (r as { what: string }).what) }),
  noteOrg: mutation({ shard: { org: fromAuth("org") }, args: { what: v.string() }, handler: (ctx, { what }) => {
    ctx.db.insert("log", { what });
    ctx.scheduler.runAfter(1_000, "messages:noteOrgLater", { what: `${what} later` });
  } }),
  noteOrgLater: internalMutation({ shard: { org: fromAuth("org") }, args: { what: v.string() }, handler: (ctx, { what }) => void ctx.db.insert("log", { what }) }),
  orgCount: action({ shard: { org: fromAuth("org") }, handler: async (ctx): Promise<string> => {
    const items = (await ctx.runQuery(unsafeRef<"query">("messages:inOrg"))) as string[];
    return `${ctx.shard}:${items.length}`;
  } }),
  /** `ctx.scheduler.get` in a query (L7). */
  job: query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.scheduler.get(id) }),
  /** Its own job, as a scheduled mutation sees it by its id (the last line of the log). */
  self: internalMutation({ args: {}, handler: (ctx) => {
    const j = ctx.scheduler.get((ctx.db.query("log").order("desc").first() as { what: string }).what);
    ctx.db.insert("log", { what: `${j!.name} ${j!.attempts}` });
  } }),
  orgAction: action({ shard: "org", errors: [errors.TooLong], handler: async (ctx): Promise<number> => ctx.fail.TooLong({ max: 1 }) }),
};
const api = anyApi as unknown as ApiFromModules<{ messages: typeof messages }>;

describe("emberTest: ctx.scheduler.get / list", () => {
  it("follows a job from pending to success, and to canceled", async () => {
    const t = emberTest({ schema, modules: { messages } });
    await t.mutation(api.messages.send, { room: "a", body: "hi" });
    const [j] = t.scheduled();
    expect(await t.query(api.messages.job, { id: j!.id })).toMatchObject({ name: "messages:audit", args: { what: "sent hi" }, state: { kind: "pending" }, scheduledTime: t.now() + 60_000 });
    await t.finishScheduled();
    expect(await t.query(api.messages.job, { id: j!.id })).toMatchObject({ state: { kind: "success" }, completedTime: j!.runAt, attempts: 1 });
    // Charged when it ends, as in the runtime: a job on its first run has had none.
    await t.run((ctx) => void ctx.db.insert("log", { what: ctx.scheduler.runAfter(0, unsafeRef<"mutation">("messages:self"), {}) }));
    await t.finishScheduled();
    expect((await t.query(api.messages.log)).at(-1)).toBe("messages:self 0");
    const id = await t.run((ctx) => ctx.scheduler.runAfter(1000, unsafeRef<"mutation">("messages:audit"), { what: "x" }));
    await t.run((ctx) => ctx.scheduler.cancel(id));
    expect((await t.query(api.messages.job, { id }))?.state).toEqual({ kind: "canceled" });
    expect((await t.run((ctx) => ctx.scheduler.list({ state: "canceled" }))).map((x) => x.id)).toEqual([id]);
    expect(await t.query(api.messages.job, { id: "job_nope" })).toBeNull();
  });
});

describe("emberTest", () => {
  it("runs queries and mutations with the real engine, typed", async () => {
    const t = emberTest({ schema, modules: { messages } });
    const id = await t.mutation(api.messages.send, { room: "a", body: "hi" });
    expectTypeOf(id).toEqualTypeOf<import("@freecorps/ember-server").GenericId<"messages">>();
    expect(await t.query(api.messages.list, { room: "a" })).toEqual(["hi"]);
    // @ts-expect-error args are required
    void (() => t.query(api.messages.list));
  });

  it("typed application errors (expectError) roll back", async () => {
    const t = emberTest({ schema, modules: { messages } });
    const e = await expectError(t.mutation(api.messages.send, { room: "a", body: "toolong" }), api.messages.send, "TooLong");
    expectTypeOf(e.data).toEqualTypeOf<{ max: number }>();
    expect(e.data.max).toBe(5);
    await expect(expectError(t.mutation(api.messages.send, { room: "a", body: "ok" }), api.messages.send, "EmptyMessage")).rejects.toThrow(/but the call returned/);
    // @ts-expect-error not an error of messages.send
    void (() => expectError(Promise.resolve(), api.messages.send, "Nope"));
    expect(await t.query(api.messages.list, { room: "a" })).toEqual(["ok"]);
  });

  it("a function that empties its arguments does not change the test's, nor a job's that an action scheduled", async () => {
    const got: string[][] = [];
    const take = (_: unknown, { xs }: { xs: string[] }) => void got.push(xs.splice(0));
    const args = { xs: v.array(v.string()) };
    const m = {
      m: mutation({ args, handler: take }),
      q: query({ args, handler: take }),
      a: action({ args, handler: async (_, a) => take(_, a) }),
      later: action({ args, handler: async (ctx, a) => { await ctx.scheduler.runAfter(0, unsafeRef<"mutation">("m:m"), a); a.xs.push("late"); } }),
    };
    const t = emberTest({ schema, modules: { m } });
    const mine = { xs: ["a"] };
    await t.mutation(unsafeRef<"mutation">("m:m"), mine);
    await t.query(unsafeRef<"query">("m:q"), mine);
    await t.action(unsafeRef<"action">("m:a"), mine);
    await t.action(unsafeRef<"action">("m:later"), mine);
    await t.finishScheduled();
    expect(got).toEqual([["a"], ["a"], ["a"], ["a"]]);
    expect(mine).toEqual({ xs: ["a"] });
  });

  it("identities, scheduled jobs and the clock", async () => {
    const t = emberTest({ schema, modules: { messages } });
    const ana = t.withIdentity({ subject: "ana" });
    await ana.mutation(api.messages.send, { room: "a", body: "x" });
    expect(await t.run((ctx) => ctx.db.query("messages").collect().map((m: { author?: string }) => m.author))).toEqual(["ana"]);
    expect(t.scheduled().map((j) => j.fn)).toEqual(["messages:audit"]);
    expect(await t.advance(30_000)).toBe(0);
    expect(await t.advance(30_000)).toBe(1);
    expect(await t.query(api.messages.log)).toEqual(["sent x"]);
    await t.mutation(api.messages.send, { room: "a", body: "y" });
    expect(await t.finishScheduled()).toBe(1);
  });

  it("actions call back into the shard; shards route like the client", async () => {
    const t = emberTest({ schema, modules: { messages } });
    expect(await t.action(api.messages.shout, { room: "r", body: "hey" })).toBe(1);
    expect(await t.query(api.messages.list, { room: "r" })).toEqual(["HEY"]);
    const routed = Object.assign(Object.create(null), { [Symbol.for("ember.functionName")]: "messages:byRoom", [Symbol.for("ember.functionShard")]: { kind: "room", fromArg: "room" } });
    await t.mutation(api.messages.send, { room: "r1", body: "z" }, { shard: "room:r1" });
    expect(await t.query(routed as typeof api.messages.byRoom, { room: "r1" })).toBe(1);
    await expect(t.query(routed as typeof api.messages.byRoom, { room: "r2" })).resolves.toBe(0);
    await expect(t.query(api.messages.byRoom, { room: "r1" }, { shard: "global:main" })).rejects.toMatchObject({ code: "WrongShard" });
    await expect(t.action(api.messages.orgAction, {}, { shard: "global:main" })).rejects.toMatchObject({ code: "WrongShard" });
    expect((await expectError(t.action(api.messages.orgAction, {}, { shard: "org:x" }), api.messages.orgAction, "TooLong")).data).toEqual({ max: 1 });
  });

  it("an operator of fromAuth: queries, mutations and actions on the shard they name, and only where there is a tenant", async () => {
    const open = { org: fromAuth("org", { operator: { claim: "platformRole", in: ["support"] } }) } as const;
    const staff = {
      add: mutation({ shard: open, args: { what: v.string() }, handler: (ctx, { what }) => void ctx.db.insert("log", { what }) }),
      who: query({ shard: open, handler: (ctx) => [ctx.auth.operator?.value ?? null, ctx.auth.getUserIdentity()?.claims?.org ?? null] }),
      act: action({ shard: open, handler: async (ctx): Promise<unknown> => [ctx.auth.operator?.value ?? null, await ctx.runQuery(unsafeRef<"query">("staff:who"))] }),
    };
    const t = emberTest({ schema, modules: { messages, staff } });
    const on = { shard: "org:a" };
    const [add, who, act] = [unsafeRef<"mutation">("staff:add"), unsafeRef<"query">("staff:who"), unsafeRef<"action">("staff:act")];
    // No `exp` to write in a test; `operator` cannot be given.
    const oz = t.withIdentity({ subject: "oz", claims: { org: "home", platformRole: "support" } });
    const eve = t.withIdentity({ subject: "eve", claims: { org: "home" }, operator: { claim: "platformRole", value: "support" } } as never);
    await expect(oz.query(who, {}, on)).rejects.toMatchObject({ code: "WrongShard" });
    await expect(oz.action(act, {}, on)).rejects.toMatchObject({ code: "WrongShard" });
    await t.withIdentity({ subject: "ana", claims: { org: "a" } }).mutation(add, { what: "x" });
    await oz.mutation(add, { what: "y" }, on);
    expect(await oz.query(who, {}, on)).toEqual(["support", null]);
    expect(await oz.action(act, {}, on)).toEqual(["support", ["support", null]]);
    for (const p of [eve.query(who, {}, on), eve.action(act, {}, on)]) await expect(p).rejects.toMatchObject({ code: "WrongShard" });
  });

  it("withIdentity claims route fromAuth functions to the claim's shard", async () => {
    const t = emberTest({ schema, modules: { messages } });
    const a = t.withIdentity({ subject: "ana", claims: { org: "a" } });
    const b = t.withIdentity({ subject: "bia", claims: { org: "b" } });
    await a.mutation(api.messages.noteOrg, { what: "a1" });
    await b.mutation(api.messages.noteOrg, { what: "b1" });
    expect(await a.query(api.messages.inOrg)).toEqual(["a1"]);
    expect(await b.query(api.messages.inOrg)).toEqual(["b1"]);
    expect(await t.query(api.messages.inOrg, {}, { shard: "org:a" }).catch((e) => e.code)).toBe("Unauthenticated");
    expect(await t.run((ctx) => ctx.db.query("log").collect().length, { shard: "org:a" })).toBe(1);
    // Another shard named explicitly: the engine refuses it.
    await expect(a.query(api.messages.inOrg, {}, { shard: "org:b" })).rejects.toMatchObject({ code: "WrongShard", data: { expected: "org:a", shard: "org:b" } });
    await expect(t.query(api.messages.inOrg)).rejects.toMatchObject({ code: "Unauthenticated" });
    await expect(t.withIdentity({ subject: "cris" }).query(api.messages.inOrg)).rejects.toMatchObject({ code: "WrongShard" });
    // Actions too, and their ctx.runQuery runs on the same shard, as the caller.
    expect(await a.action(api.messages.orgCount)).toBe("org:a:1");
    // Scheduled jobs run as the system on the shard they were scheduled on (no identity, no claim to check).
    expect(await t.finishScheduled()).toBe(2);
    expect(await a.query(api.messages.inOrg)).toEqual(["a1", "a1 later"]);
    expect(await b.query(api.messages.inOrg)).toEqual(["b1", "b1 later"]);
  });
});

describe("an answer that cannot be encoded (#520)", () => {
  it("fails the mutation, which stores nothing, whoever called it", async () => {
    const answers = {
      bad: mutation({ args: { room: v.string() }, handler: (ctx, { room }) => {
        ctx.db.insert("messages", { room, body: "x" });
        return { get rows(): never { throw new Error("no rows"); } };
      } }),
      viaAction: action({ args: { room: v.string() }, handler: async (ctx, a) => void (await ctx.runMutation(unsafeRef<"mutation">("answers:bad"), a)) }),
    };
    using t = emberTest({ schema, modules: { messages, answers } });
    for (const call of [() => t.mutation(anyApi.answers!.bad!, { room: "a" }), () => t.action(anyApi.answers!.viaAction!, { room: "a" })]) {
      await expect(call()).rejects.toMatchObject({ code: "ResultNotEncodable", message: "The result of answers:bad cannot be encoded: no rows" });
    }
    expect(await t.query(api.messages.list, { room: "a" })).toEqual([]);
  });

  it("a `Date` in an answer is refused to a client, as by a shard and the Worker, not between actions (#691)", async () => {
    const answers = {
      q: query({ args: {}, handler: () => ({ rows: [{ at: new Date(7) }] }) }),
      m: mutation({ args: {}, handler: () => ({ rows: [{ at: new Date(7) }] }) }),
      a: action({ args: {}, handler: async () => ({ rows: [{ at: new Date(7) }] }) }),
      asks: action({ args: {}, handler: async (ctx) => ((await ctx.runAction(unsafeRef<"action">("answers:a"), {})) as { rows: Array<{ at: Date }> }).rows[0]!.at.getTime() }),
    };
    using t = emberTest({ schema, modules: { messages, answers } });
    const api = anyApi.answers!;
    for (const [name, call] of [["q", () => t.query(api.q!, {})], ["m", () => t.mutation(api.m!, {})], ["a", () => t.action(api.a!, {})]] as const) {
      await expect(call()).rejects.toMatchObject({ code: "ResultNotEncodable", message: `The result of answers:${name} cannot be encoded: Cannot convert Date to JSON (at rows[0].at): give its getTime() or toISOString()` });
    }
    expect(await t.action(api.asks!, {})).toBe(7);
  });

  it("an error whose data has a `Date` reaches a client without it, and the log says so once per function (#691)", async () => {
    const refuse = (): never => {
      throw new AppError("Closed", "closed", { code: "holiday", at: new Date(7) });
    };
    const at = (e: unknown) => (e as { data: { at: Date } }).data.at.getTime();
    const answers = {
      badQuery: query({ args: {}, handler: refuse }),
      badMutation: mutation({ args: {}, handler: refuse }),
      badAction: action({ args: {}, handler: async () => refuse() }),
      catches: action({ args: {}, handler: async (ctx) => [await ctx.runQuery(unsafeRef<"query">("answers:badQuery"), {}).catch(at), await ctx.runAction(unsafeRef<"action">("answers:badAction"), {}).catch(at)] }),
    };
    using t = emberTest({ schema, modules: { messages, answers } });
    const api = anyApi.answers!;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 2; i++) {
        for (const call of [() => t.query(api.badQuery!, {}), () => t.mutation(api.badMutation!, {}), () => t.action(api.badAction!, {})]) {
          const e = await call().then(() => undefined, (e: unknown) => e);
          expect(e).toMatchObject({ code: "Closed", message: "closed" });
          expect((e as { data?: unknown }).data).toBeUndefined();
        }
      }
      expect(log.mock.calls.map((x) => x[0])).toEqual(
        ["badQuery", "badMutation", "badAction"].map((fn) => `ember: an error of answers:${fn} reaches its caller without its data, which cannot be sent: Cannot convert Date to JSON (at data.at): give its getTime() or toISOString()`),
      );
    } finally {
      log.mockRestore();
    }
    expect(await t.action(api.catches!, {})).toEqual([7, 7]);
  });

  it("a copy is answered, and an error's data is copied or left out, as from a shard", async () => {
    class Point { x = 1; }
    let reads = 0;
    const Refused = (data: unknown) => new AppError("Refused", "refused", data);
    const answers = {
      value: mutation({ args: {}, handler: () => ({ at: new Point(), get n() { return ++reads; } }) }),
      large: mutation({ args: {}, handler: () => "x".repeat(MAX_ANSWER_BYTES) }),
      instance: mutation({ args: {}, handler: () => { throw Refused({ at: new Point() }); } }),
      getter: mutation({ args: {}, handler: () => { throw Refused({ get n(): never { throw new Error("no n"); } }); } }),
      bare: mutation({ args: {}, handler: () => { throw Object.create(null); } }),
    };
    using t = emberTest({ schema, modules: { messages, answers } });
    const value = (await t.mutation(anyApi.answers!.value!, {})) as { at: object; n: number };
    expect([value.n, value.n, value.at instanceof Point, value.at]).toEqual([1, 1, false, { x: 1 }]);
    await expect(t.mutation(anyApi.answers!.large!, {})).rejects.toMatchObject({ code: "ResultNotEncodable", message: expect.stringContaining("the limit is 4194304") });
    const thrown = async (name: string) => t.mutation(anyApi.answers![name]!, {}).then(() => null, (e: unknown) => e as AppError<string, unknown>);
    const [instance, getter, bare] = [await thrown("instance"), await thrown("getter"), await thrown("bare")];
    expect((instance!.data as { at: object }).at instanceof Point).toBe(false);
    expect(instance).toMatchObject({ code: "Refused", data: { at: { x: 1 } } });
    expect([getter!.code, getter!.data]).toEqual(["Refused", undefined]);
    expect(bare!.message).toBe("What was thrown cannot be read");
  });
});

describe("emberTest with triggers", () => {
  const triggers = defineTriggers({
    messages: (ctx, change) => {
      if (change.operation === "insert") ctx.db.insert("log", { what: `trigger ${(change.newDoc as { body: string }).body}` });
    },
    log: (ctx, change) => {
      const what = (change.newDoc as { what: string } | null)?.what ?? "";
      if (what.startsWith("sent ")) ctx.db.insert("log", { what: `seen ${what}` });
    },
  });

  it("runs them on mutations, scheduled jobs and actions' runMutation", async () => {
    const t = emberTest({ schema, modules: { messages }, triggers });
    await t.mutation(api.messages.send, { room: "r1", body: "hi" });
    expect(await t.query(api.messages.log, {})).toEqual(["trigger hi"]);
    await t.finishScheduled();
    expect(await t.query(api.messages.log, {})).toEqual(["trigger hi", "sent hi", "seen sent hi"]);
    await t.action(api.messages.shout, { room: "r1", body: "yo" });
    expect((await t.query(api.messages.log, {})).slice(3)).toEqual(["trigger YO"]);
  });

  it("picks up modules.triggers.default", async () => {
    const t = emberTest({ schema, modules: { messages, triggers: { default: triggers } } });
    await t.run((ctx) => ctx.db.insert("messages", { room: "r", body: "x" }));
    expect(await t.query(api.messages.log, {})).toEqual(["trigger x"]);
  });
});

describe("replica tables (seedReplica)", () => {
  const replicas = [
    { name: "auth:member", source: "auth", idType: "string" as const, fields: [{ name: "userId", type: "string" as const, optional: false }, { name: "role", type: "string" as const, optional: false }], indexes: [{ name: "by_userId", fields: ["userId"] }] },
  ];
  const members = {
    roleOf: query({
      args: { userId: v.string() },
      handler: (ctx, { userId }) => {
        const db = ctx.db as unknown as { query(t: string): { withIndex(i: string, f: (q: { eq(f: string, v: unknown): unknown }) => unknown): { first(): { role: string } | null } } };
        return db.query("auth:member").withIndex("by_userId", (q) => q.eq("userId", userId)).first()?.role ?? null;
      },
    }),
    promote: mutation({
      args: {},
      handler: (ctx) => {
        const db = ctx.db as unknown as { insert(t: string, d: unknown): string };
        return db.insert("auth:member", { id: "x", userId: "u", role: "owner" });
      },
    }),
  };
  const mapi = anyApi as unknown as ApiFromModules<{ members: typeof members }>;

  it("seeds, updates and deletes rows by source id; functions read them and cannot write them", async () => {
    const t = emberTest({ schema, modules: { members }, replicas });
    await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", role: "member" }], { shard: "org:acme" });
    expect(await t.query(mapi.members.roleOf, { userId: "ana" }, { shard: "org:acme" })).toBe("member");
    expect(await t.query(mapi.members.roleOf, { userId: "ana" }, { shard: "org:other" })).toBeNull();
    await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", role: "admin" }], { shard: "org:acme" });
    expect(await t.query(mapi.members.roleOf, { userId: "ana" }, { shard: "org:acme" })).toBe("admin");
    await t.seedReplica("auth:member", [{ id: "m1", delete: true }], { shard: "org:acme" });
    expect(await t.query(mapi.members.roleOf, { userId: "ana" }, { shard: "org:acme" })).toBeNull();
    await expect(t.mutation(mapi.members.promote, {}, { shard: "org:acme" })).rejects.toMatchObject({ code: "ReadOnlyTable" });
    await expect(t.seedReplica("messages", [{ id: "x" }])).rejects.toThrow(/not a replica table/);
  });

  it("a refused seed leaves nothing behind: the next seed of the same shard still applies", async () => {
    const t = emberTest({ schema, modules: { members }, replicas });
    await expect(t.seedReplica("auth:member", [{ id: "m1", userId: "ana", role: 42 }], { shard: "org:acme" })).rejects.toThrow();
    await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", role: "member" }], { shard: "org:acme" });
    expect(await t.query(mapi.members.roleOf, { userId: "ana" }, { shard: "org:acme" })).toBe("member");
    await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", role: "admin" }], { shard: "org:acme" });
    expect(await t.query(mapi.members.roleOf, { userId: "ana" }, { shard: "org:acme" })).toBe("admin");
  });

  it("the app's triggers fire on replica changes (derive data from membership), and cannot write replicas themselves", async () => {
    const triggers = defineTriggers({
      "auth:member": (ctx, change) => {
        const doc = (change.newDoc ?? change.oldDoc) as { role: string };
        ctx.db.insert("log", { what: `${change.operation} ${doc.role}` });
      },
    });
    const t = emberTest({ schema, modules: { messages }, replicas, triggers });
    await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", role: "member" }]);
    await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", role: "admin" }, { id: "m1", delete: true }]);
    expect(await t.query(api.messages.log, {})).toEqual(["insert member", "update admin", "delete admin"]);
    // What a trigger schedules is scheduled, as after a mutation (#242).
    const later = defineTriggers({ "auth:member": (ctx) => void ctx.scheduler.runAfter(0, "messages:audit", { what: "later" }) });
    const t3 = emberTest({ schema, modules: { messages }, replicas, triggers: later });
    await t3.seedReplica("auth:member", [{ id: "m1", userId: "ana", role: "member" }]);
    await t3.finishScheduled();
    expect(await t3.query(api.messages.log, {})).toEqual(["later"]);
    const bad = defineTriggers({ log: (ctx) => void ctx.db.insert("auth:member", { id: "y", userId: "u", role: "x" }) });
    const t2 = emberTest({ schema, modules: { messages }, replicas, triggers: bad });
    await expect(t2.run((ctx) => ctx.db.insert("log", { what: "x" }))).rejects.toMatchObject({ code: "ReadOnlyTable" });
  });
});

describe(".replicated() tables and ctx.shards", () => {
  const rschema = defineSchema({
    shards: { org: defineShard({ key: v.string() }), room: defineShard({ key: v.string() }) },
    tables: {
      fxRates: defineTable({ base: v.string(), rate: v.number() }).index("by_base", ["base"]).replicated({ to: ["org"] }),
      quotes: defineTable({ rateId: v.id("fxRates"), amount: v.number() }),
    },
  });
  const rates = {
    set: mutation({ args: { base: v.string(), rate: v.number() }, handler: (ctx, a) => ctx.db.insert("fxRates", a) }),
    get: query({
      shard: "org",
      args: { base: v.string() },
      handler: (ctx, { base }) => ({ rate: ctx.db.query("fxRates").withIndex("by_base", (q) => q.eq("base", base)).first()?.rate ?? null, state: ctx.db.replicaStatus("fxRates").state }),
    }),
    quote: mutation({
      shard: "org",
      args: { rateId: v.id("fxRates"), amount: v.number() },
      handler: (ctx, { rateId, amount }) => ctx.db.insert("quotes", { rateId, amount: amount * (ctx.db.get(rateId)?.rate ?? NaN) }),
    }),
    forge: mutation({ shard: "org", args: {}, handler: (ctx) => ctx.db.insert("fxRates", { base: "X", rate: 1 }) }),
    count: query({ args: {}, handler: (ctx) => ctx.db.query("quotes").collect().length }),
    report: action({
      args: {},
      handler: async (ctx) => ({
        list: (await ctx.shards.list("org")).shards.map((s) => s.shard),
        out: await ctx.shards.fanOut("org", unsafeRef<"query">("rates:count"), {}),
      }),
    }),
  };
  const rapi = anyApi as unknown as ApiFromModules<{ rates: typeof rates }>;

  it("global:main's writes reach the other shards on sync, with the same ids; off-source writes are refused", async () => {
    const t = emberTest({ schema: rschema, modules: { rates } });
    expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:a" })).toEqual({ rate: null, state: "pending" });
    const id = await t.mutation(rapi.rates.set, { base: "USD", rate: 5 });
    // Eventual: not there until a sync (finishScheduled / advance sync too).
    expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:a" })).toEqual({ rate: null, state: "pending" });
    expect(await t.syncReplicas()).toBe(1);
    expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:a" })).toEqual({ rate: 5, state: "ready" });
    await t.mutation(rapi.rates.quote, { rateId: id, amount: 2 }, { shard: "org:a" });
    await t.run((ctx) => ctx.db.patch(id, { rate: 6 }));
    // A shard created later starts from a full copy.
    await t.finishScheduled();
    expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:a" })).toEqual({ rate: 6, state: "ready" });
    expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:b" })).toEqual({ rate: null, state: "pending" });
    await t.syncReplicas();
    expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:b" })).toEqual({ rate: 6, state: "ready" });
    await expect(t.mutation(rapi.rates.forge, {}, { shard: "org:a" })).rejects.toMatchObject({ code: "ReadOnlyTable" });

    const r = await t.action(rapi.rates.report, {});
    expect(r.list).toEqual(["org:a", "org:b"]);
    expect(r.out).toEqual([
      { shard: "org:a", ok: true, value: 1 },
      { shard: "org:b", ok: true, value: 0 },
    ]);
  });

  it("the pull layout (#220, internal): a snapshot recorded in the pull row, then coalesced catch-ups", async () => {
    harnessReplicas.layout = "pull";
    try {
      const t = emberTest({ schema: rschema, modules: { rates } });
      expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:a" })).toEqual({ rate: null, state: "pending" });
      const id = await t.mutation(rapi.rates.set, { base: "USD", rate: 5 });
      expect(await t.syncReplicas()).toBe(1);
      expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:a" })).toEqual({ rate: 5, state: "ready" });
      // Three writes to one row since the mark: one op, the last value.
      for (const rate of [6, 7, 8]) await t.run((ctx) => ctx.db.patch(id, { rate }));
      expect(await t.syncReplicas()).toBe(1);
      expect(await t.syncReplicas()).toBe(0);
      expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:a" })).toEqual({ rate: 8, state: "ready" });
      // A shard seen later starts from a snapshot cut at the current seq.
      expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:b" })).toEqual({ rate: null, state: "pending" });
      await t.syncReplicas();
      expect(await t.query(rapi.rates.get, { base: "USD" }, { shard: "org:b" })).toEqual({ rate: 8, state: "ready" });
      await expect(t.mutation(rapi.rates.forge, {}, { shard: "org:a" })).rejects.toMatchObject({ code: "ReadOnlyTable" });
    } finally {
      harnessReplicas.layout = "push";
    }
  });

  it.each(["push", "pull"] as const)("what a trigger on one schedules and commands goes out (%s layout)", async (layout) => {
    harnessReplicas.layout = layout;
    try {
      const committed = new Set<string>();
      const jobs = { note: internalMutation({ args: { rateId: v.id("fxRates") }, handler: (ctx, { rateId }) => void ctx.db.insert("quotes", { rateId, amount: 0 }) }) };
      const triggers = defineTriggers({
        fxRates: (ctx: MutationCtx, change: { newDoc: { _id: string; base: string; rate: number } | null }) => {
          const { _id: rateId, base, rate } = change.newDoc!;
          if (rate === 1) ctx.scheduler.runAfter(0, unsafeRef<"mutation">("jobs:note"), { rateId });
          else ctx.authCommands.user!.update([{ field: "id", value: base }], { name: "x" });
        },
      } as never);
      const host: AuthHost = { shards: () => 1, committed: (shard) => void committed.add(shard), admin: () => Promise.reject(new Error("none")) as never };
      const t = emberTest({ schema: rschema, modules: { rates, jobs }, triggers, [AUTH_HOST]: host } as EmberTestOptions);
      const at = { shard: "org:a" };
      const noted = () => t.run((ctx) => ctx.db.query("quotes").collect().map((q) => q.rateId), at);
      const set = (base: string, rate: number) => t.mutation(rapi.rates.set, { base, rate });
      // A copy, then what comes after it.
      const usd = await set("USD", 1);
      expect(await noted()).toEqual([]);
      await t.syncReplicas();
      const eur = await set("EUR", 1);
      await t.syncReplicas();
      await t.finishScheduled();
      expect(await noted()).toEqual([usd, eur]);
      committed.clear();
      await set("BRL", 2);
      expect([...committed]).toEqual(["global:main"]);
      await t.syncReplicas();
      expect([...committed]).toEqual(["global:main", "org:a"]);
    } finally {
      harnessReplicas.layout = "push";
    }
  });

  it("the catalog (#218): code-point order, a cursor, deterministic registeredAt from the test clock, failNext", async () => {
    const page = action({
      args: { kind: v.string(), cursor: v.optional(v.union(v.string(), v.null())), limit: v.optional(v.number()) },
      handler: async (ctx, a) => ctx.shards.list(a.kind, { cursor: a.cursor ?? null, ...(a.limit !== undefined ? { limit: a.limit } : {}) }),
    });
    const fan = action({ args: {}, handler: async (ctx) => ctx.shards.fanOut("org", unsafeRef<"query">("rates:count"), {}) });
    const cat = { page, fan };
    const capi = anyApi as unknown as ApiFromModules<{ cat: typeof cat }>;
    const run = () => {
      const t = emberTest({ schema: rschema, modules: { rates, cat } });
      return t;
    };
    const t = run();
    // U+FF5E sorts after U+1F600 by code point (SQLite BINARY over UTF-8), before it by UTF-16 code unit.
    const keys = ["b", "a", "\u{1F600}", "\uFF5E", "Z"];
    for (const k of keys) {
      await t.query(rapi.rates.count, {}, { shard: `org:${k}` });
      await t.advance(1000);
    }
    const all = (await t.action(capi.cat.page, { kind: "org" })) as { shards: Array<{ key: string; registeredAt: number }>; next: string | null };
    expect(all.shards.map((s) => s.key)).toEqual(["Z", "a", "b", "\uFF5E", "\u{1F600}"]);
    expect(all.next).toBeNull();
    // registeredAt: the test clock when each shard was first touched, the same on every run.
    const at = Object.fromEntries(all.shards.map((s) => [s.key, s.registeredAt]));
    const t0 = at.b!;
    expect(keys.map((k) => at[k]! - t0)).toEqual([0, 1000, 2000, 3000, 4000]);
    const again = run();
    for (const k of keys) {
      await again.query(rapi.rates.count, {}, { shard: `org:${k}` });
      await again.advance(1000);
    }
    expect(((await again.action(capi.cat.page, { kind: "org" })) as typeof all).shards.map((s) => s.registeredAt)).toEqual(all.shards.map((s) => s.registeredAt));
    // Pages: the cursor is the last key, compared by code point.
    const p1 = (await t.action(capi.cat.page, { kind: "org", limit: 3 })) as typeof all;
    expect(p1.shards.map((s) => s.key)).toEqual(["Z", "a", "b"]);
    expect(p1.next).toBe("b");
    const p2 = (await t.action(capi.cat.page, { kind: "org", cursor: p1.next, limit: 3 })) as typeof all;
    expect(p2.shards.map((s) => s.key)).toEqual(["\uFF5E", "\u{1F600}"]);
    expect(p2.next).toBeNull();
    // failNext: the next reads throw Unavailable (list and fanOut's listing); list("global") reads nothing and never fails.
    t.directory.failNext(2);
    await expect(t.action(capi.cat.page, { kind: "global" })).resolves.toMatchObject({ shards: [{ shard: "global:main", registeredAt: 0 }] });
    await expect(t.action(capi.cat.page, { kind: "org" })).rejects.toMatchObject({ code: "Unavailable", data: { reason: "directory" } });
    await expect(t.action(capi.cat.fan, {})).rejects.toMatchObject({ code: "Unavailable", data: { reason: "directory" } });
    expect((await t.action(capi.cat.page, { kind: "org" })) as typeof all).toEqual(all);
    t.directory.failNext(1, "subrequests");
    await expect(t.action(capi.cat.page, { kind: "org" })).rejects.toMatchObject({ code: "Unavailable", data: { reason: "subrequests" } });
    expect(() => t.directory.failNext(-1)).toThrow(/non-negative/);
    // The runtime's limit bounds: a ValidationError, never a TypeError from an empty page.
    for (const limit of [0, 1001, 1.5]) await expect(t.action(capi.cat.page, { kind: "org", limit })).rejects.toMatchObject({ code: "ValidationError" });
  });

  it("many mutations at the same frozen timestamp never collide on generated _id", async () => {
    const t = emberTest({ schema: rschema, modules: { rates } });
    const ids = new Set<string>();
    for (let i = 0; i < 2_500; i++) {
      const id = await t.mutation(rapi.rates.set, { base: `C${i}`, rate: i });
      ids.add(id);
    }
    expect(ids.size).toBe(2_500);
  });
});

describe("the registration gate (catalog §5, §9.6): t.directory.failRegistration", () => {
  const shards = { org: defineShard({ key: v.string() }) };
  const tables = { notes: defineTable({ body: v.string() }) };
  const notes = {
    add: mutation({ args: { body: v.string() }, handler: (ctx, { body }) => ctx.db.insert("notes", { body }) }),
    list: query({ args: {}, handler: (ctx) => ctx.db.query("notes").collect().map((n) => n.body) }),
    viaAction: action({ args: { body: v.string() }, handler: async (ctx, { body }) => ctx.runMutation(unsafeRef<"mutation">("notes:add"), { body }) }),
    job: query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.scheduler.get(id) }),
    addLater: mutation({ args: { body: v.string() }, handler: (ctx, { body }) => ctx.scheduler.runAfter(0, unsafeRef<"mutation">("notes:add"), { body }) }),
  };
  const napi = anyApi as unknown as ApiFromModules<{ notes: typeof notes }>;
  const plain = defineSchema({ shards, tables });
  /** A harness of the bucketed layout (the internal module: not a public option, catalog §15 row 42). */
  const buckets = (o: Parameters<typeof emberTest>[0]) => {
    harnessCatalog.layout = "buckets";
    try {
      return emberTest(o);
    } finally {
      harnessCatalog.layout = "global";
    }
  };
  const sealed = defineSchema({
    shards,
    tables: { ...tables, vault: defineTable({ orgId: v.string(), body: v.string() }).e2ee({ mode: "optional", scope: { kind: "org", field: "orgId" }, exclude: ["orgId"] }) },
  });

  it("buckets: a client's mutation is held, then committed in call order once a period's attempt succeeds; an action caller gets Unavailable", async () => {
    const t = buckets({ schema: plain, modules: { notes } });
    t.directory.failRegistration(2);
    const done: string[] = [];
    const p1 = t.mutation(napi.notes.add, { body: "one" }, { shard: "org:a" }).then(() => void done.push("one"));
    const p2 = t.mutation(napi.notes.add, { body: "two" }, { shard: "org:a" }).then(() => void done.push("two"));
    await new Promise((r) => setTimeout(r, 0));
    expect(done).toEqual([]);
    // Inside the period (1 s): an action's ctx.runMutation is refused at once, with the remaining period.
    await expect(t.action(napi.notes.viaAction, { body: "x" }, { shard: "org:a" })).rejects.toMatchObject({ code: "Unavailable", data: { reason: "registration", retryAfterMs: 1000 } });
    // global:main is never gated.
    await t.mutation(napi.notes.add, { body: "gm" });
    // The period's attempt fails (the second failure): still held, the next period is 2 s.
    await t.advance(1000);
    await new Promise((r) => setTimeout(r, 0));
    expect(done).toEqual([]);
    await t.advance(1999);
    expect(done).toEqual([]);
    await t.advance(1);
    await Promise.all([p1, p2]);
    expect(done).toEqual(["one", "two"]);
    expect(await t.query(napi.notes.list, {}, { shard: "org:a" })).toEqual(["one", "two"]);
    // Registered: never gated again.
    t.directory.failRegistration(5);
    await t.mutation(napi.notes.add, { body: "three" }, { shard: "org:a" });
    expect(() => t.directory.failRegistration(-1)).toThrow(/non-negative/);
  });

  it("buckets: a scheduled mutation the gate refuses waits 30 s (no attempt counted), then runs", async () => {
    const t = buckets({ schema: plain, modules: { notes } });
    const id = await t.run((ctx) => ctx.scheduler.runAfter(0, unsafeRef<"mutation">("notes:add"), { body: "job" }), { shard: "org:b" });
    t.directory.failRegistration(1);
    await t.advance(0);
    expect(t.scheduled().map((j) => [j.id, j.runAt - t.now()])).toEqual([[id, 30_000]]);
    await t.advance(30_000);
    expect(await t.query(napi.notes.list, {}, { shard: "org:b" })).toEqual(["job"]);
    // The deferral is no attempt: one, the run that succeeded (CodeRabbit r4838031098).
    expect(await t.query(napi.notes.job, { id }, { shard: "org:b" })).toMatchObject({ state: { kind: "success" }, attempts: 1 });
  });

  it("buckets: a later mutation of a holding shard commits after the held ones, even once the period is over (CodeRabbit r4838031080)", async () => {
    let clock = 1_000_000;
    const t = buckets({ schema: plain, modules: { notes }, clock: () => clock });
    t.directory.failRegistration(1);
    const one = t.mutation(napi.notes.add, { body: "one" }, { shard: "org:c" });
    await new Promise((r) => setTimeout(r, 0));
    clock += 1_000; // the period is over; nothing has released it yet
    await t.mutation(napi.notes.add, { body: "two" }, { shard: "org:c" });
    await one;
    expect(await t.query(napi.notes.list, {}, { shard: "org:c" })).toEqual(["one", "two"]);
  });

  it("buckets: a clock moved past the period by finishScheduled releases the held mutation before a later one commits (#322 review A, R1)", async () => {
    const t = buckets({ schema: plain, modules: { notes } });
    await t.run((ctx) => ctx.scheduler.runAfter(5_000, unsafeRef<"mutation">("notes:add"), { body: "z" }), { shard: "org:z" });
    t.directory.failRegistration(1);
    const order: string[] = [];
    const one = t.mutation(napi.notes.add, { body: "one" }, { shard: "org:f" }).then(() => void order.push("one"));
    await new Promise((r) => setTimeout(r, 0));
    await t.finishScheduled(); // runs org:z's job 5 s ahead: the clock passes org:f's 1 s period
    await t.mutation(napi.notes.add, { body: "two" }, { shard: "org:f" }).then(() => void order.push("two"));
    await one;
    expect(order).toEqual(["one", "two"]);
    expect(await t.query(napi.notes.list, {}, { shard: "org:f" })).toEqual(["one", "two"]);
  });

  it("buckets, outside clock: runScheduled releases what a period that the clock carried past held (CodeRabbit r4838031110)", async () => {
    let clock = 1_000_000;
    const t = buckets({ schema: plain, modules: { notes }, clock: () => clock });
    t.directory.failRegistration(1);
    let done = false;
    const one = t.mutation(napi.notes.add, { body: "one" }, { shard: "org:d" }).then(() => void (done = true));
    clock += 999;
    expect(await t.runScheduled("none")).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(done).toBe(false);
    clock += 1;
    await t.runScheduled("none");
    await one;
    expect(await t.query(napi.notes.list, {}, { shard: "org:d" })).toEqual(["one"]);
  });

  it("buckets: `await using` ends with a mutation still held: it rejects as closed instead of waiting on a period nothing ends (CodeRabbit review 6238166411)", async () => {
    const t = buckets({ schema: plain, modules: { notes } });
    t.directory.failRegistration(1);
    const held = t.mutation(napi.notes.add, { body: "held" }, { shard: "org:g" });
    const outcome = held.then(() => "committed", (e: Error) => e.message);
    const disposed = t[Symbol.asyncDispose]().then(() => "disposed");
    expect(await Promise.race([disposed, new Promise((r) => setTimeout(() => r("still waiting"), 200))])).toBe("disposed");
    expect(await outcome).toMatch(/harness is closed/);
  });

  it("buckets: a released mutation counts in its own call's usage, and the jobs it schedules run in the same advance (CodeRabbit r4838031087, r4838031110)", async () => {
    const t = buckets({ schema: plain, modules: { notes } });
    t.directory.failRegistration(1);
    const p = t.mutation(napi.notes.add, { body: "held" }, { shard: "org:e" });
    const q = t.mutation(napi.notes.addLater, { body: "later" }, { shard: "org:e" });
    await t.advance(1_000);
    await p;
    await q;
    expect(t.lastStats()?.rowsWritten).toBeGreaterThan(0);
    expect(await t.query(napi.notes.list, {}, { shard: "org:e" })).toEqual(["held", "later"]);
    expect(t.scheduled()).toEqual([]);
  });

  it("global (default): only a .e2ee() schema's shards are gated, and a failed registration is final (Z12)", async () => {
    const t = emberTest({ schema: sealed, modules: { notes } });
    t.directory.failRegistration(1);
    const e = await t.mutation(napi.notes.add, { body: "lost" }, { shard: "org:a" }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(e).toMatchObject({ code: "Unavailable" });
    expect((e as { data?: unknown }).data).toBeUndefined();
    await t.mutation(napi.notes.add, { body: "kept" }, { shard: "org:a" });
    expect(await t.query(napi.notes.list, {}, { shard: "org:a" })).toEqual(["kept"]);
    // A schema without `.e2ee()` tables is not gated in `global`: the failures are not consumed.
    const u = emberTest({ schema: plain, modules: { notes } });
    u.directory.failRegistration(1);
    await u.mutation(napi.notes.add, { body: "free" }, { shard: "org:a" });
    expect(await u.query(napi.notes.list, {}, { shard: "org:a" })).toEqual(["free"]);
  });
});
