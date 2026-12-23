// `triggers.wrapDB(ctx)` of convex-helpers gives a new object, `{ ...ctx, db }` (`ember migrate convex`, #240): what is changed
// on it is not changed on `ctx`, nor the other way. In Ember the triggers fire on `ctx.db` itself, so what the codemod writes in
// its place must be a copy wherever something may keep it. Each app runs under the real convex-helpers and converted
// (migrate-app.ts), for nobody and for someone signed in: the same answer and the same rows, or a refusal.
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes, REFUSED, type App } from "./migrate-app.ts";

const SIGNED = (c: string) => `if (!(await ${c}.auth.getUserIdentity())) throw new Error("denied");`;
/** Denies who is not signed in, unless the `ctx` was marked. */
const TRUSTED = (c: string) => `if (!(${c} as any).trusted) { ${SIGNED("ctx")} }`;
const PRE = `const triggers = new Triggers<any, any>();
triggers.register("audit", async (ctx: any, change: any) => { if (change.operation === "insert" && change.newDoc.by === "lent") await ctx.db.insert("docs", { body: "seen" }); });
const system: any = { getUserIdentity: async () => ({ subject: "system" }) };
const none: any = { get: () => null };
const trust = (c: any): void => { c.trusted = true; };
const lent = async (c: MutationCtx) => { await c.db.insert("audit", { by: "lent" }); };
`;
const handler = (body: string, pre = "") => `${HEAD}${PRE}${pre}
export const lend = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body} return "secret"; } });\n`;
const RIGHT = [{ error: "denied" }, { value: "secret" }];

const converted = async (name: string, text: string): Promise<App> => {
  const a = await app(`wrapped-ctx-${name.replace(/\W+/g, "-")}`, text);
  const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
  expect(out.lend!.original, name).toEqual(RIGHT);
  expect(holes(out), a.text).toEqual({});
  expect(out.lend!.converted, a.text).toEqual(RIGHT);
  return a;
};

describe("ember migrate convex: what `triggers.wrapDB(ctx)` gives is an object of its own", () => {
  const MINE = "const mine = triggers.wrapDB(ctx);";
  it.each<[string, string, string?]>([
    ["another `auth` on it", `${MINE} mine.auth = system as any; await lent(mine); ${SIGNED("ctx")}`],
    ["another `auth` on it, by a key", `${MINE} (mine as any)["auth"] = system; await lent(mine); ${SIGNED("ctx")}`],
    ["another `db` on it", `${MINE} await lent(mine); mine.db = none; ${SIGNED("ctx")} if (!(await ctx.db.get(id))) return "none";`],
    ["a member of the app's", `${MINE} (mine as any).trusted = true; await lent(mine); ${TRUSTED("ctx")}`],
    ["`Object.assign`", `${MINE} Object.assign(mine, { trusted: true }); await lent(mine); ${TRUSTED("ctx")}`],
    ["`Object.defineProperty`", `${MINE} Object.defineProperty(mine, "trusted", { value: true }); await lent(mine); ${TRUSTED("ctx")}`],
    ["`Reflect.set`", `${MINE} Reflect.set(mine, "trusted", true); await lent(mine); ${TRUSTED("ctx")}`],
    ["`delete`", `${MINE} await lent(mine); delete (mine as any).auth; ${SIGNED("ctx")}`],
    ["a helper that writes to it", `${MINE} trust(mine); await lent(mine); ${TRUSTED("ctx")}`],
    ["a helper that is given it", `trust(triggers.wrapDB(ctx)); await lent(triggers.wrapDB(ctx)); ${TRUSTED("ctx")}`],
    ["a helper that gives it", `const mine = firing(ctx); trust(mine); await lent(mine); ${TRUSTED("ctx")}`, `const firing = (c: MutationCtx) => triggers.wrapDB(c);\n`],
    ["a `let`", `let mine; mine = triggers.wrapDB(ctx); (mine as any).trusted = true; await lent(mine); ${TRUSTED("ctx")}`],
    ["with a cast", `const mine: any = (triggers.wrapDB(ctx as any)) as any; mine.trusted = true; await lent(mine); ${TRUSTED("ctx")}`],
    ["one of two", `const mine: any = id ? triggers.wrapDB(ctx) : ctx; mine.trusted = true; await lent(mine); ${TRUSTED("ctx")}`],
    ["in an object", `const box: any = { mine: triggers.wrapDB(ctx) }; box.mine.trusted = true; await lent(box.mine); ${TRUSTED("ctx")}`],
    ["in a list", `for (const c of [triggers.wrapDB(ctx)]) { (c as any).trusted = true; await lent(c); } ${TRUSTED("ctx")}`],
    ["in a callback", `[triggers.wrapDB(ctx)].forEach((c: { trusted?: boolean }) => { c.trusted = true; }); await lent(triggers.wrapDB(ctx)); ${TRUSTED("ctx")}`],
    ["in a class", `new Desk(triggers.wrapDB(ctx)).open(); await lent(triggers.wrapDB(ctx)); ${TRUSTED("ctx")}`, "class Desk { c: { trusted?: boolean }; constructor(c: { trusted?: boolean }) { this.c = c; } open(): void { this.c.trusted = true; } }\n"],
    ["taken from an object's member", `const box: any = {}; box.mine = triggers.wrapDB(ctx); trust(box.mine); await lent(box.mine); ${TRUSTED("ctx")}`],
    ["one of another", `const one = triggers.wrapDB(ctx); const two = triggers.wrapDB(ctx); trust(one); await lent(two); ${TRUSTED("two")}`],
    ["of a `ctx` that has another name", `const all = ctx; const mine = triggers.wrapDB(all); trust(mine); await lent(mine); ${TRUSTED("ctx")}`],
    ["`===`", `const mine = triggers.wrapDB(ctx); await lent(mine); if ((mine as any) !== ctx) { ${SIGNED("ctx")} }`],
    ["a key of a set", `const seen = new WeakSet<object>([triggers.wrapDB(ctx)]); await lent(triggers.wrapDB(ctx)); if (!seen.has(ctx)) { ${SIGNED("ctx")} }`],
    ["written where it is made", `(triggers.wrapDB(ctx) as any).auth = system; await lent(triggers.wrapDB(ctx)); ${SIGNED("ctx")}`],
    // What `ctx` gets later is not on it.
    ["a member that `ctx` gets later", `${MINE} (ctx as any).trusted = true; await lent(mine); ${TRUSTED("mine")}`],
    ["a helper that writes to `ctx` later", `${MINE} trust(ctx); await lent(mine); ${TRUSTED("mine")}`],
    ["`Object.assign` on `ctx` later", `${MINE} Object.assign(ctx, { trusted: true }); await lent(mine); ${TRUSTED("mine")}`],
    ["a member that `ctx` loses later", `trust(ctx); ${MINE} delete (ctx as any).trusted; await lent(mine); if ((mine as any).trusted) { ${SIGNED("ctx")} }`],
  ])("%s", async (name, body, pre) => void (await converted(name, handler(body, pre))), 60_000);

  // (What the app put there may wait: the check refuses it, for everyone.)
  it("another `auth` that `ctx` gets later", async () => {
    const a = await app("wrapped-ctx-later-auth", handler(`${MINE} ctx.auth = system as any; await lent(mine); ${SIGNED("mine")}`));
    const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
    expect(out.lend!.original).toEqual(RIGHT);
    expect(holes(out), a.text).toEqual({});
  }, 60_000);

  it("a builder whose function changes it refuses", async () => {
    const a = await app("wrapped-ctx-builder", `${HEAD}${PRE}const lending = customMutation(mutation, { args: {}, input: async (ctx) => { ${MINE} (mine as any).trusted = true; await lent(mine); ${TRUSTED("ctx")} return { ctx: {}, args: {} }; } });
export const lend = lending({ args: { id: v.id("docs") }, handler: async () => "secret" });\n`);
    const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
    expect(out.lend).toEqual({ original: RIGHT, converted: [REFUSED, REFUSED] });
  }, 60_000);

  // A trigger gets the `auth` of the `ctx` that was wrapped, as it is when the trigger runs: in Ember always the one of who calls.
  const ASKS = `const asking = new Triggers<any, any>();\nasking.register("audit", async (ctx: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); });\nconst nobody: any = { getUserIdentity: async () => null };\n`;
  const PUT = `.db.insert("audit", { by: "x" });`;
  it.each<[string, string, boolean, string?]>([
    ["of `ctx`", `await asking.wrapDB(ctx)${PUT}`, true],
    ["of `ctx` in a name", `const mine = asking.wrapDB(ctx); await mine${PUT}`, true],
    ["of `ctx`, in a helper", `await put(ctx);`, true, `const put = async (c: MutationCtx) => { await asking.wrapDB(c)${PUT} };\n`],
    ["of a `ctx` that got another", `ctx.auth = nobody; await asking.wrapDB(ctx)${PUT}`, false],
    ["of a `ctx` that gets another later", `const mine = asking.wrapDB(ctx); ctx.auth = nobody; await mine${PUT}`, false],
    ["of a copy with another, in a helper", `await put({ ...ctx, auth: nobody });`, false, `const put = async (c: MutationCtx) => { await asking.wrapDB(c)${PUT} };\n`],
  ])("a trigger that asks who is calling: %s", async (name, body, converts, pre = "") => {
    const a = await app(`wrapped-ctx-asks-${name.replace(/\W+/g, "-")}`, handler(body, ASKS + pre));
    const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
    expect(out.lend!.original).toEqual(converts ? RIGHT : [RIGHT[0], RIGHT[0]]);
    expect(out.lend!.converted, a.text).toEqual(converts ? RIGHT : [REFUSED, REFUSED]);
    expect(a.r.findings.some((f) => f.severity === "manual" && f.code === "trigger" && f.message.includes("asks who is calling"))).toBe(!converts);
  }, 60_000);

  it("a trigger that asks who is calling, of a builder's `ctx` with a member more", async () => {
    await converted("asks-more", `${HEAD}${ASKS}const lending = customMutation(mutation, customCtx((ctx) => asking.wrapDB({ ...ctx, desk: 1 })));
export const lend = lending({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx${PUT} return "secret"; } });\n`);
  }, 60_000);

  it("a builder that is assigned again: its functions refuse, each with an item", async () => {
    const made = (k: number) => `customMutation(mutation, customCtx(async (ctx) => { ${SIGNED("ctx")} return { k: ${k} }; }))`;
    const a = await app("wrapped-ctx-assigned", `${HEAD}let lending = ${made(1)};\nlending = ${made(2)} as any;\nexport const lend = lending({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "x" }); return "secret"; } });\n`);
    const out = await compare(a, [{ fn: "lend", kind: "mutation" }]);
    expect(out.lend!.original).toEqual(RIGHT);
    expect(out.lend!.converted[0]).toEqual(RIGHT[0]);
    expect(out.lend!.converted[1]).toEqual({ error: expect.stringMatching(/returned a Promise/) });
    expect(a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message)).toEqual([expect.stringMatching(/^lend was not converted: `lending`, which builds it, is assigned again/)]);
  }, 60_000);
});
