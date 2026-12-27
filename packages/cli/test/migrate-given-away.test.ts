// What a run gathers in, given to code that is not followed before it is full (`ember migrate convex`, #238): a package that keeps it can be
// asked for it by what runs beside that, between two turns of the loop. So the change of it is no matter of that run alone. The app here is
// of a mill: which sacks are in, by a package that shows them (`granary`). Each form is asked as a loop, and as a loop in a function of the
// run (`by a function`), beside a call that asks the package, and beside one that does not.
import { describe, expect, it } from "vitest";
import { answered, app, REFUSED } from "./migrate-app.ts";
import { migrateFiles } from "./migrate-oracle.ts";

const GRANARY = {
  "../node_modules/granary/package.json": '{ "name": "granary", "version": "0.0.0", "type": "module", "main": "index.js", "types": "index.d.ts" }',
  "../node_modules/granary/index.js": `let last;
export const lend = (x) => { last = x; };
export const shown = () => { const x = typeof last === "function" ? last() : (last?.sacks ?? last?.[0] ?? last); return typeof x === "number" ? x : (x?.size ?? -1); };
export const yard = { sign: undefined };
export class Loft { constructor(x) { last = x; } }
export const stamp = (_text, x) => { last = x; return ""; };
export const weigh = (names) => names.length;
`,
  "../node_modules/granary/index.d.ts": `export declare function lend(x: unknown): void;
export declare function shown(): number;
export declare const yard: { sign: any };
export declare class Loft { constructor(x: unknown); }
export declare function stamp(text: TemplateStringsArray, ...of: unknown[]): string;
export declare function weigh(names: readonly string[]): number;
`,
};
const HEAD = `import { v } from "convex/values";
import { lend, Loft, shown, stamp, weigh, yard } from "granary";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
type Any = QueryCtx | MutationCtx;
void [lend, Loft, shown, stamp, weigh, yard];
`;
const SACKS = "const sacks = new Set<string>(); ";
const LOOP = 'for await (const d of ctx.db.query("docs")) sacks.add(d.body);';
const INNER = `const haul = async () => { ${LOOP} }; await haul();`;
const milled = (body: string) => `async function milled(ctx: Any) { ${body} return [...sacks].sort().join(); }\n`;
/** `milled` beside `other`, which reads a table and then asks (`gives`). */
const beside = (gives: string, name = "f") => `async function ${name}Other(ctx: Any) { await ctx.db.query("audit").first(); return ${gives}; }\nexport const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { void id; return await Promise.all([milled(ctx), ${name}Other(ctx)]); } });\n`;

let n = 0;
const converted = async (source: string) => {
  const { r } = await app(`given-away-${++n}`, HEAD + source, GRANARY, true);
  return { isSync: /^export const f = \w+\(\{.*handler: \(ctx/m.test(r.outputs["b.ts"]!), said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
};

describe("what a run gathers in, given to a package before it is full", () => {
  // [what comes before the loop, what else the module has]
  const GIVEN: ReadonlyArray<[string, string, string?]> = [
    ["by itself", `${SACKS}lend(sacks);`],
    ["and waited for", `${SACKS}await lend(sacks);`],
    ["in an object", `${SACKS}lend({ sacks });`],
    ["in a list", `${SACKS}lend([sacks]);`],
    ["in a list that is filled", `${SACKS}const all: unknown[] = []; all.push(sacks); lend(all);`],
    ["as a member of what it has", `${SACKS}yard.sign = sacks;`],
    ["to a class of it", `${SACKS}new Loft(sacks);`],
    ["to a tag of it", `${SACKS}stamp\`in: \${sacks}\`;`],
    ["in a function that names it", `${SACKS}lend(() => sacks.size);`],
    ["in a function with a name", `${SACKS}const full = () => sacks.size; lend(full);`],
    ["by another name", `${SACKS}const also = sacks; lend(also);`],
    ["with the object that it is of", "const bay = { sacks: new Set<string>() }; lend(bay); const { sacks } = bay;"],
    ["by `call`", `${SACKS}lend.call(null, sacks);`],
    ["by `Reflect`", `${SACKS}Reflect.apply(lend, null, [sacks]);`],
    ["by a method of a list", `${SACKS}[sacks].forEach(lend);`],
    ["by a function of the app", `${SACKS}hang(sacks);`, "function hang(x: unknown) { lend({ sacks: x }); }\n"],
    ["as what a function of the app gives back", `${SACKS}lend(same(sacks));`, "function same<T>(x: T): T { return x; }\n"],
    ["by the function that makes it", "const sacks = fresh();", "function fresh() { const all = new Set<string>(); lend(all); return all; }\n"],
    ["by a class of the app", `${SACKS}new Bay(sacks);`, "class Bay { constructor(readonly of: Set<string>) { lend(this.of); } }\n"],
  ];
  it.each(GIVEN)("%s: stays beside what asks the package, by itself and by a function", async (_, before, more = "") => {
    for (const loop of [LOOP, INNER]) {
      const { isSync, said } = await converted(more + milled(`${before} ${loop}`) + beside("shown()"));
      expect(isSync).toBe(false);
      expect(said.join("\n")).toMatch(/query f stays async/);
    }
  });

  it.each<[string, string, string?]>([
    ["in each turn, after it was changed", `${SACKS}for await (const d of ctx.db.query("docs")) { sacks.add(d.body); lend(sacks); }`],
    ["and changed by a function of the app", `${SACKS}lend(sacks); await haul(ctx, sacks);`, `async function haul(ctx: Any, sacks: Set<string>) { ${LOOP} }\n`],
    ["by the function of the app that changes it", `${SACKS}await haul(ctx, sacks);`, `async function haul(ctx: Any, sacks: Set<string>) { lend(sacks); ${LOOP} }\n`],
    ["and is an object of a class of the app", 'const bay = new Bay(); bay.show(); for await (const d of ctx.db.query("docs")) bay.put(d.body); const sacks = [String(bay.of.size)];', "class Bay { readonly of = new Set<string>(); show() { lend(this.of); } put(x: string) { this.of.add(x); } }\n"],
    ["by the constructor of a class of the app", 'const bay = new Bay(); for await (const d of ctx.db.query("docs")) bay.put(d.body); const sacks = [String(bay.of.size)];', "class Bay { readonly of = new Set<string>(); constructor() { lend(this.of); } put(x: string) { this.of.add(x); } }\n"],
  ])("%s: stays", async (_, body, more = "") => {
    expect((await converted(more + milled(body) + beside("shown()"))).isSync).toBe(false);
  });

  it("is asked for by a member of what the package has: stays", async () => {
    expect((await converted(milled(`${SACKS}lend(sacks); ${LOOP}`) + beside("yard.sign?.size ?? 0"))).isSync).toBe(false);
  });

  it("answers as the original where nobody asks the package, where it is full by then, and where it is a copy or a text that is given", async () => {
    const of = (name: string, body: string, gives = "shown()") => (milled(body) + beside(gives, name)).replaceAll("milled", `${name}Milled`);
    const source = [
      of("alone", `${SACKS}lend(sacks); ${LOOP}`, "1"),
      of("full", `${SACKS}${LOOP} lend(sacks);`, "2"),
      of("fullInner", `${SACKS}${INNER} lend(sacks);`, "2"),
      of("each", 'const sacks = new Set<string>(); for await (const d of ctx.db.query("docs")) { const one = new Set<string>(); one.add(d.body); sacks.add(String(one.size)); }', "weigh([])"),
      of("copied", `${SACKS}lend([...sacks].length); weigh([...sacks]); ${INNER}`, "weigh([])"),
      of("size", `${SACKS}lend(sacks.size); ${LOOP}`, "weigh([])"),
      of("own", `${SACKS}const all: Array<Set<string>> = []; all.push(sacks); console.log(sacks.size); ${LOOP}`, "weigh([])"),
    ].join("");
    const names = ["alone", "full", "fullInner", "each", "copied", "size", "own"];
    const a = await app(`given-away-${++n}`, HEAD + source, GRANARY);
    for (const name of names) expect(a.text).toMatch(new RegExp(`^function ${name}Milled\\(`, "m"));
    expect(a.r.findings.filter((x) => x.severity === "manual")).toEqual([]);
    const out = await answered(a, names.map((fn) => ({ fn, kind: "query" as const })));
    for (const [fn, x] of Object.entries(out)) expect(x, fn).toEqual({ original: x.original, converted: x.original });
    expect(out.full!.original[0]).toEqual({ value: ["secret", 2] });
  });

  it.each([
    ["the database", 'const first = await ctx.db.query("docs").withIndex("by_creation_time").order("desc").first(); return (await ctx.db.get(first!._id))!.body;', "sync"],
    ["the package", 'return shown();', "stays"],
  ])("in an app with no `_generated`, where a ctx has no type, beside one that asks %s", (_, body, is) => {
    const code = `import { lend, shown } from "granary";\nimport { query, type QueryCtx } from "./_generated/server";\nvoid shown;\nasync function milled(ctx: QueryCtx) { ${SACKS}lend(sacks); ${LOOP} return sacks.size; }\nasync function other(ctx: QueryCtx) { ${body} }\nexport const f = query({ args: {}, handler: async (ctx) => await Promise.all([milled(ctx), other(ctx)]) });\n`;
    const files = Object.fromEntries(Object.entries(GRANARY).map(([path, text]) => [path.replace("../", ""), text]));
    const { findings } = migrateFiles({ "a.ts": code, ...files });
    expect(findings.filter((x) => x.code === "async-handler")).toHaveLength(is === "sync" ? 0 : 1);
  });

  it("tells, under Convex, how far the other one was: that is what the conversion would lose", async () => {
    const more = 'export const f = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { void id; for (const body of ["rye", "oat"]) await ctx.db.insert("docs", { body }); return await Promise.all([milled(ctx), asks()]); } });\nasync function asks() { return shown(); }\n';
    const a = await app(`given-away-${++n}`, HEAD + milled(`${SACKS}lend(sacks); ${LOOP}`) + more, GRANARY);
    const { f } = await answered(a, [{ fn: "f", kind: "mutation" }]);
    expect(f).toEqual({ original: [{ value: ["oat,rye,secret", 0] }, { value: ["oat,rye,secret", 0] }], converted: [REFUSED, REFUSED] });
  });
});
