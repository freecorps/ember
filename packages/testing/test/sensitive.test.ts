// `withIdentity(identity, { session })` (#1092): what the session store says now, which only `sensitive` functions ask.
import { actionGeneric as action, anyApi, type ApiFromModules, defineSchema, defineShard, defineTable, fromAuth, mutationGeneric as mutation, queryGeneric as query, unsafeRef, v } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { convexTest } from "../src/convex-test.ts";
import { emberTest } from "../src/index.ts";

const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { log: defineTable({ what: v.string() }) } });
type Who = { subject: string; claims?: Record<string, unknown> } | null;
const said = (i: Who) => i && `${i.subject} ${String(i.claims?.role)}`;
const who = (ctx: { auth: { getUserIdentity(): Who } }) => said(ctx.auth.getUserIdentity());
/** In an action. */
const whoCalls = async (ctx: { auth: { getUserIdentity(): Promise<Who> } }) => said(await ctx.auth.getUserIdentity());
const m = {
  read: query({ handler: (ctx) => who(ctx) }),
  plain: mutation({ handler: (ctx) => who(ctx) }),
  plainAction: action({ handler: (ctx) => whoCalls(ctx) }),
  erase: mutation({ sensitive: true, handler: (ctx) => (ctx.db.insert("log", { what: "erased" }), who(ctx)) }),
  eraseAction: action({ sensitive: true, handler: async (ctx): Promise<unknown> => [await whoCalls(ctx), await ctx.runMutation(unsafeRef<"mutation">("m:erase"), {})] }),
  claims: mutation({ sensitive: true, handler: (ctx) => ctx.auth.getUserIdentity()?.claims }),
  /** No client's call: the function inside is not asked about. */
  nested: action({ handler: (ctx): Promise<unknown> => ctx.runMutation(unsafeRef<"mutation">("m:erase"), {}) }),
  inOrg: mutation({ sensitive: true, shard: { org: fromAuth("org") }, handler: (ctx) => ctx.shard }),
  inOrgAction: action({ sensitive: true, shard: { org: fromAuth("org") }, handler: async (ctx) => ctx.shard }),
  issuer: mutation({ sensitive: true, handler: (ctx) => ctx.auth.getUserIdentity()?.issuer }),
  log: query({ handler: (ctx) => ctx.db.query("log").collect().length }),
};
const api = (anyApi as unknown as ApiFromModules<{ m: typeof m }>).m;
const ended = { code: "unauthenticated" };

describe("withIdentity(identity, { session })", () => {
  it("emberTest: a session that ended is refused by sensitive functions, and by no other", async () => {
    using t = emberTest({ schema, modules: { m } });
    const ana = t.withIdentity({ subject: "ana", claims: { role: "owner" } }, { session: null });
    await expect(ana.mutation(api.erase)).rejects.toMatchObject(ended);
    await expect(ana.action(api.eraseAction)).rejects.toMatchObject(ended);
    expect(await t.query(api.log)).toBe(0);
    expect([await ana.query(api.read), await ana.mutation(api.plain), await ana.action(api.plainAction), await ana.action(api.nested)]).toEqual(Array(4).fill("ana owner"));
  });

  it("emberTest: a sensitive function runs with what the session says now", async () => {
    using t = emberTest({ schema, modules: { m } });
    const ana = t.withIdentity({ subject: "ana", claims: { role: "owner", org: "a" } }, { session: { claims: { role: "member", org: "b" } } });
    expect(await ana.mutation(api.erase)).toBe("ana member");
    expect(await ana.action(api.eraseAction)).toEqual(["ana member", "ana member"]);
    expect([await ana.query(api.read), await ana.mutation(api.plain)]).toEqual(["ana owner", "ana owner"]);
    // An action's shard is that of the session's claims (the Worker checks it first); a mutation's is the one the client is in,
    // which its session no longer names.
    expect(await ana.action(api.inOrgAction)).toBe("org:b");
    await expect(ana.mutation(api.inOrg)).rejects.toMatchObject({ code: "WrongShard" });
    // What the session does not say is the token's, but for a claim that is gone.
    const token = { subject: "ana", claims: { role: "owner", org: "a", plan: "pro" } };
    expect(await t.withIdentity(token, { session: { claims: { role: "member", plan: undefined } } }).mutation(api.claims)).toEqual({ role: "member", org: "a" });
    // Somebody else's session is none of the caller's.
    await expect(t.withIdentity({ subject: "ana" }, { session: { subject: "bia" } }).mutation(api.erase)).rejects.toMatchObject(ended);
  });

  it("without the option, and with nobody signed in, a sensitive function runs as any other", async () => {
    using t = emberTest({ schema, modules: { m } });
    expect(await t.mutation(api.erase)).toBeNull();
    expect(await t.withIdentity({ subject: "ana", claims: { role: "owner" } }).mutation(api.erase)).toBe("ana owner");
    expect(await t.withIdentity({ subject: "ana", claims: { role: "owner" } }, {}).action(api.eraseAction)).toEqual(["ana owner", "ana owner"]);
  });

  it("convexTest: the same, and what a session does not say is the caller's", async () => {
    using t = convexTest(schema, { "ember/m.ts": m });
    const sarah = { name: "Sarah", role: "owner" };
    const subject = String(await t.withIdentity(sarah).query(api.read)).split(" ")[0];
    const gone = t.withIdentity(sarah, { session: null });
    await expect(gone.mutation(api.erase)).rejects.toMatchObject(ended);
    await expect(gone.action(api.eraseAction)).rejects.toMatchObject(ended);
    expect(await gone.mutation(api.plain)).toBe(`${subject} owner`);
    const demoted = t.withIdentity(sarah, { session: { role: "member" } });
    expect(await demoted.mutation(api.erase)).toBe(`${subject} member`);
    expect(await demoted.query(api.read)).toBe(`${subject} owner`);
    expect(await t.withIdentity({ ...sarah, tokenIdentifier: "its|own" }, { session: { role: "member" } }).mutation(api.claims)).toEqual({ name: "Sarah", role: "member", tokenIdentifier: "its|own" });
    expect(await t.withIdentity({ ...sarah, issuer: "https://id.example" }, { session: {} }).mutation(api.issuer)).toBe("https://id.example");
  });
});
