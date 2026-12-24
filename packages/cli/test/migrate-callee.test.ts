// `ember migrate convex` (#238): an `await` goes only where what is called is synchronous in the output, whatever way the
// function takes to the call. Each case is a check that answers no, before and after the conversion (migrate-oracle.ts): by a
// helper that converts, by one that actions call too (it stays async, next to its synchronous copy), and by one that asks a
// service. An `await` left out before a Promise lets everyone in.
import { describe, expect, it } from "vitest";
import { type Files, migrateFiles, onConvex, onEmber } from "./migrate-oracle.ts";

const HEAD = 'import { query, action, type QueryCtx, type ActionCtx } from "./_generated/server";\n';
const FUNCTIONS = {
  own: "export async function F(ctx: QueryCtx, id: string): Promise<boolean> {\n  return ((await ctx.db.get(id as never)) as any)?.closed === true;\n}\n",
  shared: "export async function F(ctx: QueryCtx | ActionCtx, id: string): Promise<boolean> {\n  return id !== \"\" && (await ctx.auth.getUserIdentity()) !== null;\n}\n",
  remote: "export async function F(ctx: QueryCtx, id: string): Promise<boolean> {\n  return (await fetch(id)).ok;\n}\n",
};
/** Another function of the same type, that asks a service. */
const G = "export async function G(ctx: unknown, id: string): Promise<boolean> {\n  return (await fetch(id)).ok;\n}\n";
const YES = "export async function Y(ctx: QueryCtx, id: string): Promise<boolean> {\n  return !!(await ctx.db.get(id as never));\n}\n";
type Shape = { pre?: string; ask: string; before?: string; more?: Files };
const RULE = "type Rule = (ctx: any, id: string) => Promise<boolean>;\n";
/** How the function gets to where it is called. `ask` is what is awaited. */
const SHAPES: Record<string, Shape> = {
  "its own name": { ask: "F(ctx, id)" },
  "a record": { pre: "const R = { open: F };", ask: "R.open(ctx, id)" },
  "a record of a type": { pre: "const R: Record<string, Rule> = { open: F };", ask: "R.open!(ctx, id)" },
  "a record of any type": { pre: "const R: any = { open: F };", ask: "R.open(ctx, id)" },
  "a record by a name in quotes": { pre: 'const R = { open: F };', ask: 'R["open"](ctx, id)' },
  "a record with its shorthand": { pre: "const R = { F };", ask: "R.F(ctx, id)" },
  "a record in a record": { pre: "const R = { a: { open: F } };", ask: "R.a.open(ctx, id)" },
  "a destructured record": { pre: "const R = { open: F };\nconst { open } = R;", ask: "open(ctx, id)" },
  "the same, renamed": { pre: "const R = { open: F };\nconst { open: is } = R;", ask: "is(ctx, id)" },
  "the same, with a default": { pre: "const R: { open?: Rule } = {};\nconst { open = F } = R;", ask: "open(ctx, id)" },
  "an alias": { pre: "const is = F;", ask: "is(ctx, id)" },
  "an alias of an alias": { pre: "const is = F;\nconst two = is;", ask: "two(ctx, id)" },
  "an alias with a cast": { pre: "const is = F as Rule;", ask: "is(ctx, id)" },
  "a conditional alias": { pre: "const is = Math.random() < 2 ? F : G;", ask: "is(ctx, id)" },
  "a conditional call": { ask: 'kind === "b" ? F(ctx, id) : G(ctx, id)' },
  "a conditional callee": { ask: '(kind === "b" ? F : Y)(ctx, id)' },
  "a re-export": { ask: "is(ctx, id)", more: { "again.ts": 'export { F as is } from "./f";\n' }, pre: 'import { is } from "./again";' },
  "a re-export of all": { ask: "F2(ctx, id)", more: { "again.ts": 'export * from "./f";\n' }, pre: 'import { F as F2 } from "./again";' },
  "a namespace": { ask: "ns.F(ctx, id)", pre: 'import * as ns from "./f";' },
  "a namespace under another name": { ask: "R.F(ctx, id)", pre: 'import * as ns from "./f";\nconst R = ns;' },
  "a namespace in a record": { ask: "R.ns.F(ctx, id)", pre: 'import * as ns from "./f";\nconst R = { ns };' },
  "a record of another module": { ask: "R.open(ctx, id)", pre: 'import { R } from "./again";', more: { "again.ts": 'import { F } from "./f";\nexport const R = { open: F };\n' } },
  "a default export": { ask: "R.open(ctx, id)", pre: 'import R from "./again";', more: { "again.ts": 'import { F } from "./f";\nexport default { open: F };\n' } },
  "an array": { pre: "const L = [F];", ask: "L[0]!(ctx, id)" },
  "an array, destructured": { pre: "const [is] = [F] as [Rule];", ask: "is(ctx, id)" },
  "each of an array": { pre: "const L = [F];", before: 'for (const f of L) if (!(await f(ctx, id))) return "denied";', ask: "Y(ctx, id)" },
  "a map of an array": { pre: "const L = [F];", ask: "Promise.all(L.map((f) => f(ctx, id))).then((xs) => xs.every(Boolean))" },
  "all of an array": { pre: "const L = [F];", ask: "(await Promise.all(L.map((f) => f(ctx, id))))[0]" },
  "a callback by its name": { ask: "(await Promise.all([ctx].map((c) => F(c, id))))[0]" },
  "a Map": { pre: 'const M = new Map([["open", F]]);', ask: 'M.get("open")!(ctx, id)' },
  "a default parameter": { pre: "async function by(ctx: QueryCtx, id: string, f = F) {\n  await ctx.db.get(id as never);\n  return await f(ctx, id);\n}", ask: "by(ctx, id)" },
  "a parameter": { pre: "async function by(ctx: QueryCtx, id: string, f: Rule) {\n  await ctx.db.get(id as never);\n  return await f(ctx, id);\n}", ask: "by(ctx, id, F)" },
  "a parameter in an object": { pre: "async function by(ctx: QueryCtx, id: string, { f }: { f: Rule }) {\n  await ctx.db.get(id as never);\n  return await f(ctx, id);\n}", ask: "by(ctx, id, { f: F })" },
  "a class field": { pre: "class S {\n  open = F;\n}\nconst s = new S();", ask: "s.open(ctx, id)" },
  "a static field": { pre: "class S {\n  static open = F;\n}", ask: "S.open(ctx, id)" },
  "a field given by the constructor": { pre: "class S {\n  constructor(readonly open: Rule) {}\n}\nconst s = new S(F);", ask: "s.open(ctx, id)" },
  "a getter": { pre: "const R = {\n  get open() {\n    return F;\n  },\n};", ask: "R.open(ctx, id)" },
  "a method that calls it": { pre: "const R = {\n  open(ctx: any, id: string) {\n    return F(ctx, id);\n  },\n};", ask: "R.open(ctx, id)" },
  "a function that gives it": { pre: "const make = () => F;", ask: "make()(ctx, id)" },
  "a function that gives a record": { pre: "const make = () => ({ open: F });", ask: "make().open(ctx, id)" },
  "the same, held": { pre: "const make = () => ({ open: F });\nconst R = make();", ask: "R.open(ctx, id)" },
  "a function that is given ctx and gives a record": { pre: "const make = (ctx: any) => ({ open: (id: string) => F(ctx, id) });", ask: "make(ctx).open(id)" },
  "a bound function": { pre: "const is = F.bind(null);", ask: "is(ctx, id)" },
  "by call": { ask: "F.call(null, ctx, id)" },
  "by apply": { ask: "F.apply(null, [ctx, id])" },
  "a frozen record": { pre: "const R = Object.freeze({ open: F });", ask: "R.open(ctx, id)" },
  "a spread of a record": { pre: "const R0 = { open: F };\nconst R = { ...R0 };", ask: "R.open(ctx, id)" },
  // What is there at the call is not what was written there.
  "a `let` given another": { pre: "let is: Rule = Y;\nis = F;", ask: "is(ctx, id)" },
  "a record written later": { pre: "const R: { open: Rule } = { open: Y };\nR.open = F;", ask: "R.open(ctx, id)" },
  "the same, by a name in quotes": { pre: 'const R: { open: Rule } = { open: Y };\nR["open"] = F;', ask: "R.open(ctx, id)" },
  "the same, in a function": { pre: "const R: { open: Rule } = { open: Y };\nfunction set() {\n  R.open = F;\n}\nset();", ask: "R.open(ctx, id)" },
  "the same, by another name": { pre: "const R: { open: Rule } = { open: Y };\nconst S = R;\nS.open = F;", ask: "R.open(ctx, id)" },
  "the same, by Object.assign": { pre: "const R: { open: Rule } = { open: Y };\nObject.assign(R, { open: F });", ask: "R.open(ctx, id)" },
  "the same, by a function": { pre: "const R: { open: Rule } = { open: Y };\nfunction put(r: any) {\n  r.open = F;\n}\nput(R);", ask: "R.open(ctx, id)" },
  "the same, by a loop": { pre: "const R: any = { open: Y };\nfor (const k of Object.keys(R)) R[k] = F;", ask: "R.open(ctx, id)" },
  "the same, in a record that holds it": { pre: "const R: { open: Rule } = { open: Y };\nconst all = [R];\nall[0]!.open = F;", ask: "R.open(ctx, id)" },
  "the same, in another module": { pre: 'import { R } from "./again";\nimport "./set";', more: { "again.ts": 'import { Y } from "./f";\nexport const R: { open: (ctx: any, id: string) => Promise<boolean> } = { open: Y };\n', "set.ts": 'import { R } from "./again";\nimport { F } from "./f";\nR.open = F;\n' }, ask: "R.open(ctx, id)" },
  "a member given twice": { pre: "const R = { open: Y, ...{ open: F } };", ask: "R.open(ctx, id)" },
  "a member after a spread": { pre: "const R = { ...{ open: Y }, open: F };", ask: "R.open(ctx, id)" },
  "a computed name after it": { pre: 'const k = "open";\nconst R: { open: Rule } = { open: Y, [k]: F };', ask: "R.open(ctx, id)" },
  "a record in a record, written later": { pre: "const R = { a: { open: Y as Rule } };\nR.a.open = F;", ask: "R.a.open(ctx, id)" },
  "the same, the inner one": { pre: "const R = { a: { open: Y as Rule } };\nR.a = { open: F };", ask: "R.a.open(ctx, id)" },
  "a spread of a record written later": { pre: "const R0: { open: Rule } = { open: Y };\nR0.open = F;\nconst R = { ...R0 };", ask: "R.open(ctx, id)" },
  "a frozen record, written before": { pre: "const R0: { open: Rule } = { open: Y };\nR0.open = F;\nconst R = Object.freeze(R0);", ask: "R.open(ctx, id)" },
  "an array written by its index": { pre: "const L: Rule[] = [Y];\nL[0] = F;", ask: "L[0]!(ctx, id)" },
  "an array that is given another": { pre: "const L: Rule[] = [Y];\nL.unshift(F);", ask: "L[0]!(ctx, id)" },
  "an array that is given another, by another name": { pre: "const L: Rule[] = [Y];\nconst M = L;\nM.unshift(F);", ask: "L[0]!(ctx, id)" },
  "each of an array that is given another": { pre: "const L: Rule[] = [Y];\nfunction put(l: Rule[]) {\n  l.push(F);\n}\nput(L);", before: 'for (const f of L) if (!(await f(ctx, id))) return "denied";', ask: "Y(ctx, id)" },
  "an array, destructured after it is given another": { pre: "const L: Rule[] = [Y];\nL[0] = F;\nconst [is] = L;", ask: "is!(ctx, id)" },
  "an alias of a record's, written later": { pre: "const R: { open: Rule } = { open: Y };\nR.open = F;\nconst is = R.open;", ask: "is(ctx, id)" },
  "a record of a function, written later": { pre: "const R: { open: Rule } = { open: Y };\nconst make = () => R;\nmake().open = F;", ask: "make().open(ctx, id)" },
  "a local record written later": { before: "const R: { open: Rule } = { open: Y };\n  R.open = F;", ask: "R.open(ctx, id)" },
  "a class field written later": { pre: "class S {\n  open: Rule = Y;\n}\nconst s = new S();\ns.open = F;", ask: "s.open(ctx, id)" },
  "a field of a subclass": { pre: "class S {\n  open: Rule = Y;\n}\nclass T extends S {\n  open: Rule = F;\n}\nconst s: S = new T();", ask: "s.open(ctx, id)" },
  "a default parameter that is given": { pre: "async function by(ctx: QueryCtx, id: string, f: Rule = Y) {\n  await ctx.db.get(id as never);\n  return await f(ctx, id);\n}", ask: "by(ctx, id, F)" },
  "a destructured default that is given": { pre: "const R: { open?: Rule } = { open: F };\nconst { open = Y } = R;", ask: "open(ctx, id)" },
};
const files = (kind: keyof typeof FUNCTIONS, s: Shape): Files => ({
  "f.ts": `${HEAD}${FUNCTIONS[kind]}${G}${YES}`,
  ...s.more,
  "a.ts": `${HEAD}import { F, G, Y } from "./f";\n${RULE}${s.pre ?? ""}\nexport const see = query({ handler: async (ctx: QueryCtx, { id, kind }: { id: string; kind: string }) => {\n  ${s.before ?? ""}\n  if (!(await ${/^(Promise|\(await|kind)/.test(s.ask) ? `(${s.ask})` : s.ask})) return "denied";\n  return "secret";\n} });\nexport const act = action({ handler: async (ctx: ActionCtx) => {\n  ${kind === "own" ? "" : 'await F(ctx as never, "x");'}\n} });\n`,
});

/** Where every step from the function to the call is seen, and nothing can put another one there. */
const CONVERTS: Record<string, readonly string[]> = {
  own: ["its own name", "a record", "a record of a type", "a record with its shorthand", "a destructured record", "the same, renamed", "a re-export", "a re-export of all", "a namespace", "a namespace under another name", "a record of another module", "a callback by its name", "a method that calls it", "a function that gives it", "a function that gives a record", "the same, held", "a function that is given ctx and gives a record", "a record by a name in quotes", "a record in a record", "an alias", "an alias of an alias", "an alias with a cast", "a conditional callee", "an array", "an array, destructured", "each of an array", "a frozen record", "a spread of a record", "a member given twice", "a member after a spread", "a computed name after it", "a parameter in an object"],
  shared: ["its own name", "a re-export of all", "a namespace", "a namespace under another name", "a callback by its name"],
  remote: [],
};
for (const kind of ["own", "shared", "remote"] as const)
  describe(`a check that says no: ${{ own: "a helper that converts", shared: "a helper that actions call too", remote: "one that asks a service" }[kind]}`, () => {
    for (const [name, s] of Object.entries(SHAPES))
      it(name, async () => {
        const app = files(kind, s);
        expect(await onConvex(app)).toBe("denied");
        const r = migrateFiles(app);
        const out = { ...app, ...r.outputs };
        const got = await onEmber(out);
        // What is proven converts, and answers. The rest is refused as it runs, and has an item.
        expect(got).toBe(CONVERTS[kind]!.includes(name) ? "denied" : "AsyncHandler");
        if (got !== "denied") expect(r.findings.some((f) => f.severity === "manual" && / see stays async/.test(f.message))).toBe(true);
      });
  });

// A helper that runs the function it is given, called by a query and by an action: what the query hands it may become
// synchronous, what the action hands it may not. The action's check is asked too: it is the one that has no engine behind it.
const STEP = "step: (ctx: any, id: string) => Promise<boolean>";
/** `W` runs what it is given, some of them through another helper. */
const HELPERS: Record<string, string> = {
  "one helper": `const W = async (ctx: any, id: string, ${STEP}) => {\n  if (!(await step(ctx, id))) throw new Error("denied");\n};`,
  "one of queries": `const W = async (ctx: QueryCtx, id: string, ${STEP}) => {\n  if (!(await step(ctx, id))) throw new Error("denied");\n};`,
  "two helpers": `const I = async (ctx: any, id: string, ${STEP}) => {\n  if (!(await step(ctx, id))) throw new Error("denied");\n};\nconst W = async (ctx: any, id: string, ${STEP}) => {\n  await I(ctx, id, step);\n};`,
  "two, the inner of queries": `const I = async (ctx: QueryCtx, id: string, ${STEP}) => {\n  if (!(await step(ctx, id))) throw new Error("denied");\n};\nconst W = async (ctx: any, id: string, ${STEP}) => {\n  await I(ctx, id, step);\n};`,
  "two, in the other order": `const W = async (ctx: any, id: string, ${STEP}) => {\n  await I(ctx, id, step);\n};\nconst I = async (ctx: any, id: string, ${STEP}) => {\n  if (!(await step(ctx, id))) throw new Error("denied");\n};`,
  "two, that give the answer": `const I = async (ctx: any, id: string, ${STEP}) => {\n  return await step(ctx, id);\n};\nconst W = async (ctx: any, id: string, ${STEP}) => {\n  if (!(await I(ctx, id, step))) throw new Error("denied");\n};`,
  "two, inside a map": `const I = async (ctx: any, id: string, ${STEP}) => {\n  return await step(ctx, id);\n};\nconst W = async (ctx: any, id: string, ${STEP}) => {\n  const all = await Promise.all([id].map(async (x) => await I(ctx, x, step)));\n  if (!all[0]) throw new Error("denied");\n};`,
  "three helpers": `const I = async (ctx: any, id: string, ${STEP}) => {\n  if (!(await step(ctx, id))) throw new Error("denied");\n};\nconst J = async (ctx: any, id: string, ${STEP}) => {\n  await I(ctx, id, step);\n};\nconst W = async (ctx: any, id: string, ${STEP}) => {\n  await J(ctx, id, step);\n};`,
  "a helper with a check of its own": `async function own(ctx: QueryCtx | ActionCtx): Promise<boolean> {\n  return (await ctx.auth.getUserIdentity()) !== null;\n}\nconst I = async (ctx: any, id: string, ${STEP}) => {\n  if (!(await step(ctx, id))) throw new Error("denied");\n};\nasync function W(ctx: QueryCtx | ActionCtx, id: string, f: any) {\n  await I(ctx, id, own);\n}`,
};
describe("a check handed to a helper that queries and actions call", () => {
  // What the query hands over, and what the action does.
  for (const [given, q, a] of [["the action's asks a service", "own", "G"], ["the same check", "shared", "F"], ["both ask a service", "remote", "F"]] as const)
    for (const [name, pre] of Object.entries(HELPERS))
      it(`${name}: ${given}`, async () => {
        const app: Files = {
          "f.ts": `${HEAD}${FUNCTIONS[q]}${G}`,
          "a.ts": `${HEAD}import { F, G } from "./f";\n${pre}\nexport const see = query({ handler: async (ctx: QueryCtx, { id }: { id: string }) => {\n  await W(ctx, id, F);\n  return "secret";\n} });\nexport const act = action({ handler: async (ctx: ActionCtx, { id }: { id: string }) => {\n  await W(ctx as any, id, ${a});\n  return "secret";\n} });\n`,
        };
        const r = migrateFiles(app);
        const out = { ...app, ...r.outputs };
        for (const fn of ["see", "act"] as const) expect(await onConvex(app, [], fn), fn).toBe("denied");
        expect(await onEmber(out, [], "act")).toBe("denied");
        const got = await onEmber(out);
        expect(["denied", "AsyncHandler"]).toContain(got);
        if (got !== "denied") expect(r.findings.some((f) => f.severity === "manual" && / see stays async/.test(f.message))).toBe(true);
      });
});
