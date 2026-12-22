// `notMigrated` (#240): the builders `ember migrate convex` could not convert whole. Their functions are registered and
// refuse every call before any of the app's code runs.
import { describe, expect, expectTypeOf, it } from "vitest";
import { actionGeneric, internalMutationGeneric, makeFunctionReference, mutationGeneric, notMigrated, queryGeneric, v, type MutationCtx, type QueryCtx } from "../src/index.ts";
import { fresh } from "./fixtures.ts";

const refusal = /^orgMutation is not migrated yet, so every function built with it refuses its calls/;
type Registered = { args: { kind: string; fields: Record<string, unknown> }; handler: unknown; notMigrated?: string };

describe("notMigrated", () => {
  it("refuses queries, mutations and actions, and runs nothing of them: middlewares, authorize, handler", async () => {
    const ran: string[] = [];
    const seen = (what: string) => () => (ran.push(what), undefined);
    const stub = notMigrated("orgMutation");
    const q = queryGeneric.use(seen("before") as never).use(stub).use(seen("after") as never)({ authorize: seen("authorize"), handler: seen("query") });
    const m = mutationGeneric.use(stub)({ args: { n: v.number() }, handler: (ctx: MutationCtx) => (ran.push("mutation"), ctx.db.insert("rooms" as never, {} as never)) });
    const internal = internalMutationGeneric.use(stub)(seen("internal"));
    const a = actionGeneric.use(stub)({ handler: async () => void ran.push("action") });
    const nested = queryGeneric({ handler: (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">("m:q")) });
    const env = fresh({ functions: { "m:q": q, "m:m": m, "m:internal": internal } as never });
    expect(() => env.engine.runQuery("m:q" as never, {})).toThrow(expect.objectContaining({ code: "InvalidFunction", message: expect.stringMatching(refusal) }));
    expect(() => env.engine.runQuery(nested as never, {})).toThrow(refusal);
    expect(() => env.engine.runMutation("m:m" as never, { n: 1 })).toThrow(refusal);
    expect(() => env.engine.runMutation("m:internal" as never, {})).toThrow(refusal);
    await expect((async () => (a as unknown as { handler: (ctx: unknown, args: unknown) => unknown }).handler({}, {}))()).rejects.toThrow(refusal);
    expect(ran).toEqual([]);
  });

  it("keeps the arguments of the builder and of the function, and leaves out what is not an Ember validator", () => {
    const zod = { parse: (x: unknown) => x, _def: {} };
    const build = mutationGeneric.use({ args: { org: v.string(), at: v.optional(v.number()) }, handler: notMigrated<{ org: string }>("orgMutation") });
    const of = (def: unknown) => (build as unknown as (d: unknown) => Registered)(def);
    const handler = () => null;
    const fields = (f: Registered) => Object.fromEntries(Object.entries(f.args.fields));
    // As the same builder would have them if it converted.
    const same = mutationGeneric.use({ args: { org: v.string(), at: v.optional(v.number()) }, handler: () => undefined })({ args: { n: v.number() }, handler }) as unknown as Registered;
    expect(of({ args: { n: v.number() }, handler }).args).toEqual(same.args);
    expect(Object.keys(fields(of({ args: v.object({ n: v.number() }), handler })))).toEqual(["org", "at", "n"]);
    expect(Object.keys(fields(of({ args: { n: v.number(), x: zod }, handler })))).toEqual(["org", "at", "n"]);
    expect(Object.keys(fields(of({ args: zod, handler })))).toEqual(["org", "at"]);
    // The builder's own too: `{ ...SessionIdArg }` of convex-helpers has validators of Convex.
    const session = mutationGeneric.use({ args: { sessionId: { kind: "string", isOptional: "required" }, org: v.string() } as never, handler: notMigrated("sessionMutation") });
    expect(Object.keys(fields((session as unknown as (d: unknown) => Registered)({ args: { n: v.number() }, handler })))).toEqual(["org", "n"]);
    // An argument both declare is an error of a builder that works; here nothing runs.
    expect(Object.keys(fields(of({ args: { org: v.id("orgs") }, handler })))).toEqual(["org", "at"]);
    expect(of({ handler }).notMigrated).toBe("orgMutation");
    // The builder says it refuses too, with the handler its functions have.
    const { notMigrated: name, handler: refuse } = build as unknown as Registered;
    expect([name, refuse]).toEqual(["orgMutation", of({ handler }).handler]);
    expect(mutationGeneric).not.toHaveProperty("notMigrated");
    expect(() => of({ args: {} })).toThrow(/missing handler/);
  });

  it("types the ctx fields the original added", () => {
    mutationGeneric.use(notMigrated<{ org: string; role: unknown }>("orgMutation"))({
      handler: (ctx) => {
        expectTypeOf(ctx.org).toEqualTypeOf<string>();
        expectTypeOf(ctx.role).toEqualTypeOf<unknown>();
        expectTypeOf(ctx.db.insert).toBeFunction();
        return null;
      },
    });
  });
});
