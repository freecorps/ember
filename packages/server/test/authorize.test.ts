// Identity tracking and `authorize` (docs/design/dx.md §3.13): what lets the runtime share a query result between
// identities. A run that never read the identity answers the same for everyone; `authorize` is the per-caller check
// in front of a handler that has no `ctx.auth`.
import { describe, expect, expectTypeOf, test } from "vitest";
import { authorizeChannel, defineErrors, fromAuth, makeFunctionReference, mutationGeneric, NestedQueryMemo, newQueryProfile, queryGeneric, runLocalQuery, v, type IdentityTrack, type QueryCtx } from "../src/index.ts";
import { fresh, schema, withUser } from "./fixtures.ts";

const errors = defineErrors({ Forbidden: {} });
const query = queryGeneric;
const mutation = mutationGeneric;

describe("identity tracking", () => {
  const ada = { subject: "ada" };
  const run = (env: ReturnType<typeof fresh>, fn: unknown, args: Record<string, unknown> = {}, identity: { subject: string } | null = ada, phase?: "authorize" | "handler") => {
    const track = { read: false };
    try {
      const r = env.engine.runQuery(fn as never, args, { identity }, { identity: track, ...(phase ? { phase } : {}) });
      return { value: r.value, read: track.read, readSet: r.readSet };
    } catch (e) {
      return { error: (e as { code: string }).code, read: track.read };
    }
  };

  test("reads through getUserIdentity, require, middlewares and nested runQuery are seen, even when they throw", () => {
    const none = query({ handler: (ctx: QueryCtx) => ctx.db.query("users").collect().length });
    const who = query({ handler: (ctx: QueryCtx) => ctx.auth.getUserIdentity()?.subject ?? null });
    const must = query({ handler: (ctx: QueryCtx) => ctx.auth.require().subject });
    const withMe = query.use((ctx) => ({ ctx: { me: ctx.auth.getUserIdentity() } }))({ handler: () => 1 });
    const nested = query({ handler: (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">("m:who")) });
    const env = fresh({ functions: { "m:who": who, "m:nested": nested } });
    expect(run(env, none)).toMatchObject({ value: 0, read: false });
    expect(run(env, who)).toMatchObject({ value: "ada", read: true });
    expect(run(env, must, {}, null)).toMatchObject({ error: "Unauthenticated", read: true });
    expect(run(env, withMe)).toMatchObject({ value: 1, read: true });
    expect(run(env, "m:nested")).toMatchObject({ value: "ada", read: true });
  });

  test("a read of a token's own field is told apart from the rest of the identity, however it is made (#570)", () => {
    const caller = { subject: "ada", issuer: "i", exp: 9, iat: 1, claims: { role: "admin", jti: "j1", nested: { exp: 1 } } };
    const tokenRead = (handler: (ctx: QueryCtx) => unknown, identity: object = caller, before?: (track: IdentityTrack) => void) => {
      const env = fresh({ functions: { "m:jti": query({ handler: (ctx: QueryCtx) => ctx.auth.getUserIdentity()?.claims?.jti ?? null }) } });
      const track: IdentityTrack = { read: false };
      const { value } = env.engine.runQuery(query({ handler }) as never, {}, { identity: identity as typeof caller }, { identity: track, nested: new NestedQueryMemo() });
      before?.(track);
      expect(value === undefined ? null : JSON.parse(JSON.stringify(value))).toEqual(JSON.parse(JSON.stringify(handler({ auth: { getUserIdentity: () => identity }, runQuery: () => "j1" } as never) ?? null)));
      expect(track.read).toBe(true);
      return track.token === true;
    };
    const me = (ctx: QueryCtx) => ctx.auth.getUserIdentity()!;
    for (const handler of [
      (ctx: QueryCtx) => [me(ctx).subject, me(ctx).issuer, me(ctx).claims?.role, me(ctx).claims?.nested],
      (ctx: QueryCtx) => Object.keys(me(ctx).claims!).sort(),
      (ctx: QueryCtx) => "jti" in me(ctx).claims!,
    ])
      expect(tokenRead(handler)).toBe(false);
    for (const handler of [
      (ctx: QueryCtx) => me(ctx).exp,
      (ctx: QueryCtx) => me(ctx).claims?.jti,
      (ctx: QueryCtx) => ({ ...me(ctx).claims }),
      (ctx: QueryCtx) => Object.entries(me(ctx).claims!),
      (ctx: QueryCtx) => structuredClone(me(ctx)),
      (ctx: QueryCtx) => JSON.stringify(me(ctx)).length,
      (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">("m:jti")),
    ])
      expect(tokenRead(handler)).toBe(true);
    // The identity in the value is read when the value is encoded, not before.
    expect(tokenRead(me, caller, (track) => expect(track.token).toBeUndefined())).toBe(true);
    // Without such a field there is nothing to read, and the identity is handed over as it is.
    expect(tokenRead(me, { subject: "ada", claims: { role: "admin" } })).toBe(false);
  });

  test("the copy a query receives is its own: writable, and the caller's identity stays as it was", () => {
    const caller = { subject: "ada", exp: 9, claims: { jti: "j1" } };
    const write = query({
      handler: (ctx: QueryCtx) => {
        const me = ctx.auth.getUserIdentity()!;
        me.exp = 10;
        me.claims!.jti = "mine";
        return [me.exp, me.claims!.jti, ctx.auth.getUserIdentity() === me];
      },
    });
    const { value } = fresh().engine.runQuery(write as never, {}, { identity: caller }, { identity: { read: false } });
    expect(value).toEqual([10, "mine", true]);
    expect(caller).toEqual({ subject: "ada", exp: 9, claims: { jti: "j1" } });
  });

  test("the claim check of a nested `fromAuth` query is a read of the identity, allowed or refused (#570)", () => {
    const orgs = query({ shard: { org: fromAuth("org") }, handler: () => "of the org" } as never);
    const byToken = query({ shard: { org: fromAuth("jti") }, handler: () => "of the token" } as never);
    const outer = (fn: string) => query({ handler: (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">(fn)) });
    const { engine } = fresh({ functions: { "m:orgs": orgs, "m:byToken": byToken, "m:outer": outer("m:orgs"), "m:outerToken": outer("m:byToken") }, shardName: () => "org:a" });
    const read = (fn: string, claims: Record<string, unknown> | null, nested?: NestedQueryMemo) => {
      const track: IdentityTrack = { read: false };
      let got: unknown;
      try {
        got = engine.runQuery(fn as never, {}, { identity: claims && { subject: "ada", claims } }, { identity: track, ...(nested ? { nested } : {}) }).value;
      } catch (e) {
        got = (e as { code: string }).code;
      }
      return [got, track.read, track.token === true];
    };
    for (const nested of [undefined, new NestedQueryMemo()]) {
      expect(read("m:outer", { org: "a" }, nested)).toEqual(["of the org", true, false]);
      expect(read("m:outer", { org: "b" }, nested)).toEqual(["WrongShard", true, false]);
      expect(read("m:outer", null, nested)).toEqual(["Unauthenticated", true, false]);
      expect(read("m:outerToken", { jti: "a" }, nested)).toEqual(["of the token", true, true]);
    }
  });

  test("so is everything in it, without a token field too, in a query or a mutation (#570)", () => {
    const at = new Date(5);
    const claims = JSON.parse('{"banned":true,"org":{"role":"guest"},"teams":[{"id":1}],"__proto__":{"x":1}}') as Record<string, unknown>;
    const caller = { subject: "ada", claims: { ...claims, at, set: new Map([["k", { n: 1 }]]), raw: new Uint8Array([1]) } as Record<string, unknown> };
    Object.defineProperty(caller.claims, "__proto__", { value: { x: 1 }, enumerable: true, configurable: true, writable: true });
    const before = structuredClone(caller);
    const edit = (ctx: { auth: { getUserIdentity(): unknown } }) => {
      const me = ctx.auth.getUserIdentity() as { subject: string; claims: any };
      expect(me).toEqual(before);
      expect(Object.keys(me.claims)).toEqual(Object.keys(caller.claims));
      delete me.claims.banned;
      me.subject = "root";
      me.claims.org.role = "admin";
      me.claims.teams[0].id = 2;
      me.claims.teams.push(1);
      me.claims.at.setTime(6);
      me.claims.set.get("k").n = 2;
      me.claims.raw[0] = 2;
      expect(ctx.auth.getUserIdentity()).toBe(me);
      return null;
    };
    const { engine } = fresh();
    for (const track of [undefined, { read: false }]) engine.runQuery(query({ handler: edit }) as never, {}, { identity: caller as never }, track && { identity: track });
    engine.runMutation(mutation({ handler: edit }) as never, {}, { identity: caller as never });
    expect(authorizeChannel({ authorize: (me) => edit({ auth: { getUserIdentity: () => me } }) === null }, caller as never, { name: "c", param: "", shard: "s:1" })).toBe(true);
    expect(caller).toEqual(before);
    expect(at.getTime()).toBe(5);
  });

  test("a data-dependent branch reads the identity only when it runs", () => {
    const env = fresh();
    const author = withUser(env);
    const branch = query({
      handler: (ctx: QueryCtx) => {
        const rows = ctx.db.query("messages").collect();
        return rows.some((m) => m.likes > 10) ? (ctx.auth.getUserIdentity()?.subject ?? null) : rows.length;
      },
    });
    expect(run(env, branch)).toMatchObject({ value: 0, read: false });
    env.insert("messages", { channel: "a", author, body: "hot", likes: 11 });
    expect(run(env, branch)).toMatchObject({ value: "ada", read: true });
  });
});

describe("authorize", () => {
  const room = query({
    args: { channel: v.string() },
    errors: [errors.Forbidden],
    authorize: (ctx, { channel }) => {
      const me = ctx.auth.require();
      if (!ctx.db.query("users").withIndex("by_email", (q) => q.eq("email", `${me.subject}@x.dev`)).first() || channel === "closed") ctx.fail.Forbidden();
    },
    handler: (ctx, { channel }) => ctx.db.query("messages").withIndex("by_channel", (q) => q.eq("channel", channel)).collect().length,
  });

  test("full runs check first; the phases run the check or the handler alone, each with its own read set", () => {
    const env = fresh({ functions: { "m:room": room } });
    withUser(env); // ada@x.dev
    const ada = { identity: { subject: "ada" } };
    const bob = { identity: { subject: "bob" } };
    expect(env.engine.runQuery("m:room", { channel: "a" }, ada).value).toBe(0);
    expect(() => env.engine.runQuery("m:room", { channel: "a" }, bob)).toThrow(expect.objectContaining({ code: "Forbidden" }));
    expect(() => env.engine.runQuery("m:room", { channel: "a" }, { identity: null })).toThrow(expect.objectContaining({ code: "Unauthenticated" }));
    const check = env.engine.runQuery("m:room", { channel: "a" }, ada, { phase: "authorize" });
    expect(check.value).toBeUndefined();
    expect(check.readSet.map((e) => e.table)).toEqual(["users"]);
    // The handler phase skips the check (the runtime gates it) and never reads the identity.
    const track = { read: false };
    const data = env.engine.runQuery("m:room", { channel: "a" }, bob, { phase: "handler", identity: track });
    expect(data.readSet.map((e) => e.table)).toEqual(["messages"]);
    expect(track.read).toBe(false);
    // A refusal keeps the reads that decided it (the array the caller passed).
    const readSet: never[] = [];
    expect(() => env.engine.runQuery("m:room", { channel: "a" }, bob, { phase: "authorize", readSet })).toThrow();
    expect((readSet as Array<{ table: string }>).map((e) => e.table)).toEqual(["users"]);
    expect(env.engine.functionInfo("m:room")).toMatchObject({ authorize: true });
  });

  test("middlewares run before the check and before the handler; onSuccess only after the handler", () => {
    const calls: string[] = [];
    const q2 = query.use((ctx) => {
      calls.push("mw");
      return { ctx: { tag: "t" }, onSuccess: () => void calls.push("after") };
    });
    const fn = q2({
      authorize: (ctx) => {
        calls.push(`authorize:${ctx.tag}`);
      },
      handler: (ctx) => {
        calls.push(`handler:${ctx.tag}`);
        return 1;
      },
    });
    const env = fresh({ functions: { "m:fn": fn } });
    env.engine.runQuery("m:fn", {}, { identity: null });
    expect(calls).toEqual(["mw", "authorize:t", "mw", "handler:t", "after"]);
  });

  test("only queries take authorize; it must be synchronous; replicas run it too", () => {
    expect(() => (mutationGeneric as any)({ authorize: () => {}, handler: () => 1 })).toThrow(/queries only/);
    const slow = query({ authorize: (async () => {}) as never, handler: () => 1 });
    const env = fresh({ functions: { "m:slow": slow } });
    expect(() => env.engine.runQuery("m:slow", {}, { identity: null })).toThrow(expect.objectContaining({ code: "AsyncHandler" }));
    const reader = { get: () => null, scan: () => [] };
    expect(() => runLocalQuery(room, { channel: "closed" }, { schema, reader, identity: null })).toThrow(expect.objectContaining({ code: "Unauthenticated" }));
  });

  test("types: the handler of a query with authorize has no ctx.auth", () => {
    query({
      authorize: (ctx) => {
        expectTypeOf(ctx.auth.require).toBeFunction();
      },
      handler: (ctx) => {
        // @ts-expect-error ctx.auth is not available next to authorize: read the identity in authorize
        void ctx.auth;
        return ctx.db.query("users").collect();
      },
    });
  });
});

describe("query profile (ember dev feedback)", () => {
  test("counts scanned rows, rows a filter drops, the largest collect and ctx.db.sql calls, nested ones included", () => {
    const sqlCount = query({ handler: (ctx: QueryCtx) => (ctx.db.sql`SELECT count(*) AS n FROM users` as unknown[]).length });
    const env = fresh({ functions: { "m:sqlCount": sqlCount } });
    const author = withUser(env);
    for (let i = 0; i < 30; i++) env.insert("messages", { channel: "a", author, body: `m${i}`, likes: i });
    const profileOf = (fn: unknown) => {
      const profile = newQueryProfile();
      env.engine.runQuery(fn as never, {}, { identity: null }, { profile });
      return profile;
    };
    const filtered = query({ handler: (ctx: QueryCtx) => ctx.db.query("messages").withIndex("by_channel", (q) => q.eq("channel", "a")).filter((q) => q.gte(q.field("likes"), 25)).collect() });
    expect(profileOf(filtered)).toEqual({ scanned: 30, filteredOut: 25, collectRows: 5, sql: 0 });
    const taken = query({ handler: (ctx: QueryCtx) => ctx.db.query("messages").withIndex("by_channel", (q) => q.eq("channel", "a")).take(3) });
    expect(profileOf(taken)).toEqual({ scanned: 3, filteredOut: 0, collectRows: 0, sql: 0 });
    const both = query({
      handler: (ctx: QueryCtx) => {
        ctx.db.query("messages").withIndex("by_channel", (q) => q.eq("channel", "a")).take(2);
        ctx.db.query("users").collect();
        return ctx.runQuery(makeFunctionReference<"query">("m:sqlCount"));
      },
    });
    expect(profileOf(both)).toEqual({ scanned: 3, filteredOut: 0, collectRows: 1, sql: 1 });
  });
});
