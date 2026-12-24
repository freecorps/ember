// Operator mode of `fromAuth(claim, { operator })` (docs/design/operator-routing.md): who gets in, what the function sees of
// them, and that nothing of a member's reaches an operator by a shared result, or the other way round.
import { describe, expect, test } from "vitest";
import { checkShard, defineSchema, defineTable, fromAuth, makeFunctionReference, mutationGeneric, NestedQueryMemo, OPERATOR_TOKEN_S, outsideIdentity, queryGeneric, v, type Identity, type IdentityTrack, type MutationCtx, type QueryCtx } from "../src/index.ts";
import { fresh, withUser } from "./fixtures.ts";

const query = queryGeneric;
const mutation = mutationGeneric;
const staff = { claim: "platformRole", in: ["admin", "support"], keepClaims: ["locale"] } as const;
const byOrg = { org: fromAuth("org") } as const;
const open = { org: fromAuth("org", { operator: staff }) } as const;

const seen = (ctx: QueryCtx | MutationCtx) => ({ operator: ctx.auth.operator, claims: ctx.auth.getUserIdentity()?.claims ?? null, subject: ctx.auth.getUserIdentity()?.subject ?? null });
const functions = {
  "m:who": query({ shard: open, handler: seen }),
  "m:count": query({ shard: open, handler: (ctx: QueryCtx) => ctx.db.query("users").collect().length }),
  "m:isAdmin": query({ shard: open, handler: (ctx: QueryCtx) => ctx.auth.getUserIdentity()?.claims?.orgRole === "admin" }),
  "m:members": query({ shard: byOrg, handler: (ctx: QueryCtx) => ctx.db.query("users").collect().length }),
  "m:viaMembers": query({ shard: open, handler: (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">("m:members")) }),
  "m:viaCount": query({ shard: open, handler: (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">("m:count")) }),
  "m:membersViaCount": query({ shard: byOrg, handler: (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">("m:count")) }),
  "m:support": query({ shard: { org: fromAuth("org", { operator: { claim: "platformRole", in: ["support"] } }) }, handler: (ctx: QueryCtx) => ctx.db.query("users").collect().length }),
  "m:viaSupport": query({ shard: open, handler: (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">("m:support")) }),
  "m:plain": query({ handler: seen }),
  "m:viaPlain": query({ shard: open, handler: (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">("m:plain")) }),
  "m:gatedWho": query({ shard: open, authorize: () => {}, handler: seen as never }),
  "m:gatedCount": query({ shard: open, authorize: () => {}, handler: (ctx) => ctx.db.query("users").collect().length }),
  "m:gatedMembers": query({ shard: byOrg, authorize: () => {}, handler: (ctx) => ctx.db.query("users").collect().length }),
  "m:rename": mutation({
    shard: open,
    args: { name: v.string() },
    handler: (ctx: MutationCtx, { name }) => {
      ctx.db.insert("users", { name, email: `${name}@x.test`, admin: false } as never);
      return { ...seen(ctx), plain: ctx.runQuery(makeFunctionReference<"query">("m:plain")), nested: ctx.runMutation(makeFunctionReference<"mutation">("m:touch")) };
    },
  }),
  "m:touch": mutation({ handler: seen }),
  "m:touchOpen": mutation({ shard: open, handler: seen }),
  "m:clear": mutation({ handler: (ctx: MutationCtx) => ctx.db.query("users").collect().forEach((u) => ctx.db.delete(u._id)) }),
  /** Writes the first row, calls a function that lets operators in, and fails. */
  "m:addThenFail": mutation({
    handler: (ctx: MutationCtx) => {
      ctx.db.insert("users", { name: "x", email: "x@x.test", admin: false } as never);
      ctx.runMutation(makeFunctionReference<"mutation">("m:touchOpen"));
      ctx.runQuery(makeFunctionReference<"query">("m:count"));
      throw new Error("no after all");
    },
  }),
  "m:outer": mutation({ handler: (ctx: MutationCtx) => ({ in: ctx.runMutation(makeFunctionReference<"mutation">("m:rename"), { name: "n" }), out: seen(ctx) }) }),
};

const now = 1_700_000_000;
const token = { iat: now, exp: now + 300 };
const op: Identity = { subject: "opal", ...token, claims: { org: "home", orgRole: "admin", platformRole: "support", email: "o@x.test", locale: "pt", sid: "s1", plan: "pro" } };
const member: Identity = { subject: "mia", ...token, claims: { org: "acme", orgRole: "admin", platformRole: "support", email: "m@x.test" } };
const eve: Identity = { subject: "eve", ...token, claims: { org: "home", platformRole: "user" } };

function env(rows = true) {
  const e = fresh({ functions, shardName: () => "org:acme" });
  if (rows) withUser(e);
  const run = (fn: string, identity: Identity | null, o: { args?: object; phase?: "authorize" | "handler"; memo?: NestedQueryMemo } = {}) => {
    const track: IdentityTrack = { read: false };
    try {
      return { value: e.engine.runQuery(fn, o.args ?? {}, { identity }, { identity: track, ...(o.phase ? { phase: o.phase } : {}), ...(o.memo ? { nested: o.memo } : {}) }).value, read: track.read };
    } catch (x) {
      return { code: (x as { code: string }).code, message: (x as Error).message, read: track.read };
    }
  };
  return { ...e, run };
}

describe("the option", () => {
  test("its short form is a claim that is exactly true", () => {
    expect(query({ shard: { org: fromAuth("org", { operator: "platformOperator" }) }, handler: () => 1 }).shard).toEqual({ kind: "org", fromClaim: "org", operator: { claim: "platformOperator", in: [true], keepClaims: [] } });
  });
  test.each<[unknown, RegExp]>([
    [{ operator: "org" }, /cannot make an operator/],
    [{ operator: "email" }, /cannot make an operator/],
    [{ operator: { claim: "platformRole", in: [] } }, /in must list/],
    [{ operator: { claim: "platformRole", in: ["admin", ""] } }, /in must list/],
    [{ operator: { claim: "platformRole", in: [false] } }, /in must list/],
    [{ operator: { claim: "platformRole", in: "admin" } }, /in must list/],
    [{ operator: { claim: "platformRole", in: ["admin"], keep: [] } }, /claim name or/],
    [{ operator: {} }, /claim name or/],
    [{}, /second argument/],
    [null, /second argument/],
    ...["orgRole", "org_role", "memberRole", "teamRole", "tenantAdmin", "companyId", "customerId", "groups", "permissions", "owner", "isOrgAdmin", "is_org_admin", "isTeamOwner", "currentOrgRole", "userOrgRole", "activeTeam", "isOwner", "isMember", "isCurrentOrgAdmin", "companyRole", "customerAdmin"].map((c) => [{ operator: { claim: c, in: ["admin"] } }, /claim cannot make an operator: it says what somebody is in their own/] as [unknown, RegExp]),
    ...["org", "orgRole", "role", "roles", "organizationRole", "activeOrganizationId", "memberRole", "teamId", "permissions", "accessRole", "access_role", "isAdmin", "is_admin", "admin", "owner", "isOwner", "companyId", "groups", "isOrgAdmin", "isTeamOwner", "isMember", "currentOrg", "userTeamId", "companyStaff"].map((c) => [{ operator: { claim: "platformRole", in: ["admin"], keepClaims: [c] } }, /keepClaims cannot have/] as [unknown, RegExp]),
  ])("%j is refused", (options, why) => {
    expect(() => fromAuth("org", options as never)).toThrow(why);
  });
  test.each(["platformRole", "role", "isStaff", "isAdmin", "origin", "customerSupport", "companyStaff", "is_company_staff", "userRole", "issuerRole"])("%s can be the operator claim, also named again in keepClaims", (claim) => {
    expect(fromAuth("org", { operator: { claim, in: ["admin"], keepClaims: [claim, "locale", "administrativeArea"] } }).operator).toMatchObject({ claim });
  });
  test("keepClaims cannot have the claim of the shard, whatever its name", () => {
    expect(() => fromAuth("customer", { operator: { claim: "platformRole", in: ["admin"], keepClaims: ["customer"] } })).toThrow(/keepClaims cannot have customer/);
  });
});

describe("who gets in", () => {
  test("a member is a member, also with an operator's claim", () => {
    expect(env().run("m:who", member).value).toEqual({ operator: null, claims: member.claims, subject: "mia" });
  });
  test("an operator sees the claims about the person only: a role in their own organization is not one here", () => {
    const e = env();
    expect(e.run("m:who", op).value).toEqual({ operator: { claim: "platformRole", value: "support" }, claims: { platformRole: "support", email: "o@x.test", locale: "pt", sid: "s1" }, subject: "opal" });
    expect(e.run("m:isAdmin", op).value).toBe(false);
    expect(e.run("m:isAdmin", member).value).toBe(true);
  });
  test("others, and functions without the option, are refused as before", () => {
    const e = env();
    expect(e.run("m:who", eve).code).toBe("WrongShard");
    expect(e.run("m:who", null).code).toBe("Unauthenticated");
    expect(e.run("m:members", op).code).toBe("WrongShard");
    for (const value of [["support"], "support,admin", true, 1, null, { support: true }]) expect(e.run("m:who", { ...op, claims: { ...op.claims, platformRole: value } }).code).toBe("WrongShard");
  });
  test("a claim that is not the identity's own makes nobody an operator", () => {
    expect(env().run("m:who", { subject: "x", ...token, claims: Object.create({ platformRole: "support" }) as Record<string, unknown> }).code).toBe("WrongShard");
  });
  test("a token without exp, or for longer than an hour, makes no operator; its member goes on", () => {
    const e = env();
    expect(e.run("m:who", { ...op, exp: now + OPERATOR_TOKEN_S }).value).toBeDefined();
    expect(e.run("m:who", { ...op, exp: now + OPERATOR_TOKEN_S + 1 }).code).toBe("WrongShard");
    const { exp: _, ...forEver } = op;
    expect(e.run("m:who", forEver).code).toBe("WrongShard");
    expect(e.run("m:who", { ...member, exp: now + 10 * OPERATOR_TOKEN_S }).value).toBeDefined();
    // An iat in the future takes nothing off its life, nor does it add any.
    expect(e.run("m:who", { ...op, iat: now + 86_400, exp: now + 86_400 + 300 }).code).toBe("WrongShard");
    expect(e.run("m:who", { ...op, iat: now + 60, exp: now + 360 }).value).toBeDefined();
    // Without iat, what is left of it counts.
    const { iat: _i, ...noIat } = op;
    const at = (left: number) => checkShard("m:who", functions["m:who"].shard, "org:acme", {}, { identity: { ...noIat, exp: now + left } }, { now: now * 1000 });
    expect(at(OPERATOR_TOKEN_S)?.identity?.operator).toBeDefined();
    expect(() => at(OPERATOR_TOKEN_S + 1)).toThrow(/WrongShard|runs in the shard/);
  });
  test("a shard with nothing in it answers an operator what it answers anyone; a member may go on", () => {
    const e = env(false);
    const [o, x] = [e.run("m:count", op), e.run("m:count", eve)];
    expect(o).toEqual(x);
    expect(o.code).toBe("WrongShard");
    expect(e.run("m:count", member).value).toBe(0);
    e.engine.runMutation("m:rename", { name: "ada" }, { identity: member });
    expect(e.run("m:count", op).value).toBe(1);
  });
  test("a row of a transaction that is rolled back leaves the shard empty for an operator, in a batch too", () => {
    const e = env(false);
    expect(() => e.engine.runMutation("m:addThenFail", {}, { identity: op })).toThrow(/no after all/);
    expect(e.run("m:count", op).code).toBe("WrongShard");
    const [failed] = e.engine.runMutationBatch([{ name: "m:addThenFail", args: {}, ctx: { identity: op } }] as never);
    expect(failed).toMatchObject({ ok: false });
    expect(e.engine.occupied()).toBe(false);
    // Once it is saved, a yes is kept, also when the row goes.
    e.engine.runMutation("m:rename", { name: "ada" }, { identity: member });
    expect(e.engine.occupied()).toBe(true);
    e.engine.runMutation("m:clear", {}, { identity: member });
    expect(e.engine.occupied()).toBe(true);
  });
  test("copies of replicated tables, which every shard gets, are no tenant; its own rows are", () => {
    let shard = "global:main";
    const schema = defineSchema({ tables: { users: defineTable({ name: v.string() }), rates: defineTable({ k: v.string() }).replicated() } });
    const e = fresh({ schema: schema as never, functions: { "m:rates": query({ shard: open, handler: (ctx: QueryCtx) => ctx.db.query("rates").collect().length }) }, shardName: () => shard });
    const rates = (identity: Identity) => e.engine.runQuery("m:rates", {}, { identity }).value;
    e.insert("rates", { k: "usd" });
    shard = "org:acme";
    expect(rates(member)).toBe(1);
    expect(() => rates(op)).toThrow(expect.objectContaining({ code: "WrongShard" }));
    e.insert("users", { name: "ada" });
    expect(rates(op)).toBe(1);
  });
  test("`operator` in an identity from outside is not taken", () => {
    const forged = { ...eve, operator: { claim: "platformRole", value: "admin" } } as Identity;
    expect(outsideIdentity(forged)).toEqual(eve);
    expect(env().run("m:who", forged).code).toBe("WrongShard");
  });
});

describe("what a result says to whom", () => {
  test("the check, its refusal for a long life, and what a function sees of an operator belong to the token; a member's do not", () => {
    const e = env();
    const token = (fn: string, identity: Identity | null, phase?: "authorize" | "handler") => {
      const track: IdentityTrack = { read: false };
      let code: string | undefined;
      try {
        e.engine.runQuery(fn, {}, { identity }, { identity: track, ...(phase ? { phase } : {}) });
      } catch (x) {
        code = (x as { code: string }).code;
      }
      return [track.token === true, code];
    };
    const long = { ...op, exp: now + 7 * 86_400 };
    for (const fn of ["m:who", "m:count", "m:viaCount"]) {
      expect(token(fn, op), fn).toEqual([true, undefined]);
      expect(token(fn, long), fn).toEqual([true, "WrongShard"]);
      expect(token(fn, member), fn).toEqual([false, undefined]);
      expect(token(fn, eve), fn).toEqual([false, "WrongShard"]);
    }
    // The handler's own phase checks nothing: a result that did not look at the caller stays everyone's.
    expect(token("m:gatedCount", op, "handler")).toEqual([false, undefined]);
    expect(token("m:gatedWho", op, "handler")).toEqual([true, undefined]);
    expect(token("m:gatedWho", op, "authorize")).toEqual([true, undefined]);
    // Unless it refuses, which is for that token's life too.
    expect(token("m:gatedCount", long, "handler")).toEqual([true, "WrongShard"]);
  });
  test("no phase hands a function the identity of somebody who is neither a member nor an operator", () => {
    const e = env();
    const long = { ...op, exp: now + 7 * 86_400 };
    for (const who of [long, eve, { ...op, exp: undefined } as never as Identity]) for (const phase of ["authorize", "handler"] as const) expect(e.run("m:gatedWho", who, { phase }), phase).toMatchObject({ code: "WrongShard", read: true });
    expect(e.run("m:gatedMembers", op, { phase: "handler" }).code).toBe("WrongShard");
    expect(e.run("m:gatedCount", null, { phase: "handler" }).value).toBe(1);
  });
  test("reading operator reads the identity", () => {
    const e = env();
    const only = query({ shard: open, handler: (ctx: QueryCtx) => ctx.auth.operator !== null });
    const track: IdentityTrack = { read: false };
    expect(e.engine.runQuery(only as never, {}, { identity: op }, { identity: track, phase: "handler" }).value).toBe(true);
    expect(track.read).toBe(true);
    expect(e.run("m:count", op, { phase: "handler" })).toEqual({ value: 1, read: false });
  });
  test("the handler phase, which checks nothing, hides the same claims", () => {
    expect(env().run("m:who", op, { phase: "handler" }).value).toMatchObject({ operator: { value: "support" }, claims: { platformRole: "support" } });
    expect(env().run("m:isAdmin", op, { phase: "handler" }).value).toBe(false);
  });
  test("a nested function decides for itself: one for members only refuses the operator, with or without a memo", () => {
    for (const memo of [undefined, new NestedQueryMemo()]) {
      const e = env();
      const o = memo ? { memo } : {};
      expect(e.run("m:viaMembers", member, o)).toEqual({ value: 1, read: true });
      expect(e.run("m:viaMembers", op, o).code).toBe("WrongShard");
      expect(e.run("m:viaSupport", op, o).value).toBe(1);
      expect(e.run("m:viaSupport", { ...op, claims: { ...op.claims, platformRole: "admin" } }, o).code).toBe("WrongShard");
    }
  });
  test("a nested function open to the same callers, or to more, leaves the result shared", () => {
    const e = env();
    expect(e.run("m:viaCount", op, { phase: "handler" })).toEqual({ value: 1, read: false });
    expect(e.run("m:membersViaCount", member, { phase: "handler" })).toEqual({ value: 1, read: false });
  });
  test("operator mode goes on in what the function calls", () => {
    const e = env();
    expect(e.run("m:viaPlain", op).value).toMatchObject({ operator: { value: "support" }, claims: { platformRole: "support" } });
    expect(e.run("m:plain", op).value).toMatchObject({ operator: null, claims: op.claims });
    const r = e.engine.runMutation("m:rename", { name: "ada" }, { identity: op }).value as Record<string, { operator: unknown; claims: object }>;
    for (const x of [r, r.plain!, r.nested!] as Array<{ operator: unknown; claims: object }>) {
      expect(x.operator).toEqual({ claim: "platformRole", value: "support" });
      expect(x.claims).not.toHaveProperty("orgRole");
    }
  });
  test("a mutation that calls one in operator mode is not in it itself", () => {
    const r = env().engine.runMutation("m:outer", {}, { identity: op }).value as Record<string, { operator: unknown; claims: object }>;
    expect(r.in!.operator).toEqual({ claim: "platformRole", value: "support" });
    expect(r.out).toEqual({ operator: null, claims: op.claims, subject: "opal" });
  });
  test("an identity in operator mode stays in it on the operator's own shard (an action that goes on there)", () => {
    const mode = checkShard("m:who", functions["m:who"].shard, "org:acme", {}, { identity: op })!;
    expect(checkShard("m:who", functions["m:who"].shard, "org:home", {}, mode)).toBe(mode);
    expect(() => checkShard("m:members", functions["m:members"].shard, "org:home", {}, mode)).toThrow(/has none/);
  });
});
