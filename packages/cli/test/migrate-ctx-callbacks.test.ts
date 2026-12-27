// A helper that takes one member of the ctx by its type (`{ runQuery: QueryCtx["runQuery"] }`), in an app where something else is what a
// callback is called with (`ember migrate convex`, #238): `{ each(run: (c: any) => void): void }`, given for one that says that it gives
// a ctx. The two types name each other nowhere, so what each says of its callback is compared, by its place.
import { describe, expect, it } from "vitest";
import { answered, app } from "./migrate-app.ts";

const HEAD = `import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalQuery, query, type QueryCtx } from "./_generated/server";
const NAMES = (internal as any).b.names;
export const names = internalQuery({ args: { ids: v.array(v.string()) }, handler: async (ctx, { ids }) => { const out: string[] = []; for (const id of ids) out.push((await ctx.db.get(id as Id<"docs">))?.body ?? "none"); return out; } });
async function tagsOf(ctx: { runQuery: QueryCtx["runQuery"] }, ids: readonly string[]): Promise<string[]> { const all: string[] = await ctx.runQuery(NAMES, { ids: [...ids] }); return all.map((x) => "#" + x); }
`;
const API = { "_generated/api.js": 'import { anyApi } from "convex/server";\nexport const internal = anyApi;\n' };
const f = (body: string, name = "f") => `export const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body} } });\n`;
/** `crane`, a value of the type `is`, given for one of the type `asks`, whose callback asks with what it gets as `c`. */
const given = (is: string, value: string, asks: string, call: string) => `const crane: ${is} = ${value};\n${f(`const lift: ${asks} = crane; const all: Array<Promise<string[]>> = []; ${call} return (await Promise.all(all)).concat(await tagsOf(ctx, [id]));`)}`;
const ASKS = "{ all.push(tagsOf(c, [id])); }";

let n = 0;
const converted = async (source: string) => {
  const { r } = await app(`ctx-callbacks-${++n}`, HEAD + source, API, true);
  return { isSync: /^function tagsOf\(/m.test(r.outputs["b.ts"]!), said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
};

describe("a helper that takes one member of the ctx, beside a callback", () => {
  it.each<[string, string]>([
    ["of a method", given("{ each(run: (c: any) => void): void }", "{ each(run) { run(1); } }", "{ each(run: (c: QueryCtx) => void): void }", `lift.each((c) => ${ASKS});`)],
    ["of a function", given("(run: (c: any) => void) => void", "(run) => { run(1); }", "(run: (c: QueryCtx) => void) => void", `lift((c) => ${ASKS});`)],
    ["that may be missing", given("(run?: (c: any) => void) => void", "(run) => { run?.(1); }", "(run: ((c: QueryCtx) => void) | undefined) => void", `lift((c) => ${ASKS});`)],
    ["in the second place", given("(at: number, run: (c: any) => void) => void", "(_at, run) => { run(1); }", "(at: number, run: (c: QueryCtx) => void) => void", `lift(1, (c) => ${ASKS});`)],
    ["for the second thing that it gets", given("(run: (at: number, c: any) => void) => void", "(run) => { run(1, 1); }", "(run: (at: number, c: QueryCtx) => void) => void", `lift((_at, c) => ${ASKS});`)],
    ["for the rest of what it gets", given("(run: (...all: any[]) => void) => void", "(run) => { run(1); }", "(run: (c: QueryCtx) => void) => void", `lift((c) => ${ASKS});`)],
    ["of the rest of what is given", given("(...run: Array<(c: any) => void>) => void", "(...run) => { run[0]!(1); }", "(run: (c: QueryCtx) => void) => void", `lift((c) => ${ASKS});`)],
    ["that gets an object with it", given("(run: (i: { c: any }) => void) => void", "(run) => { run({ c: 1 }); }", "(run: (i: { c: QueryCtx }) => void) => void", `lift(({ c }) => ${ASKS});`)],
    ["that is a member of what is given", given("(by: { run: (c: any) => void }) => void", "(by) => { by.run(1); }", "(by: { run: (c: QueryCtx) => void }) => void", `lift({ run: (c) => ${ASKS} });`)],
    ["that is a method of what is given", given("{ each(by: { run(c: any): void }): void }", "{ each(by) { by.run(1); } }", "{ each(by: { run(c: QueryCtx): void }): void }", `lift.each({ run: (c) => ${ASKS} });`)],
    ["that is a member which may be missing", given("(by?: { run?: (c: any) => void }) => void", "(by) => { by?.run?.(1); }", "(by: { run?: (c: QueryCtx) => void }) => void", `lift({ run: (c) => ${ASKS} });`)],
    ["of an object that is given to a function", `type Crane = { each(run: (c: any) => void): void };\nasync function lifted(lift: { each(run: (c: QueryCtx) => void): void }, id: string) { const all: Array<Promise<string[]>> = []; lift.each((c) => ${ASKS}); return await Promise.all(all); }\nconst crane: Crane = { each(run) { run(1); } };\n${f("return [await lifted(crane, id), await tagsOf(ctx, [id])];")}`],
  ])("%s, that gets any where a ctx is said: stays", async (_, source) => {
    const { isSync, said } = await converted(source);
    expect(isSync).toBe(false);
    expect(said.join("\n")).toMatch(/tagsOf stays async|f stays async/);
  });

  // (Each with each would be 14,400 pairs.)
  const events = (name: string, c: string) => `interface ${name} {\n${Array.from({ length: 120 }, (_, i) => `  on(name: "lift ${i}", run: (c: ${c}, at: ${i}) => void): void;`).join("\n")}\n}\n`;
  it.each([["texts", "number | string", "string"], ["the ctx", "QueryCtx", "QueryCtx"]])("of a hundred overloads, that get %s: converts", async (_, near, far) => {
    expect(await converted(`${events("Near", near)}${events("Far", far)}const near: Near = { on() {} };\n${f("const far: Far = near; void far; return await tagsOf(ctx, [id]);")}`)).toEqual({ isSync: true, said: [] });
  });
  it("of another member of what is given, that gets any: converts", async () => {
    expect(await converted(`const crane: (by: { run: (c: QueryCtx) => void; say: (x: any) => void }) => void = () => {};\n${f("const lift: (by: { run: (c: QueryCtx) => void; say: (x: string) => void }) => void = crane; void lift; return await tagsOf(ctx, [id]);")}`)).toEqual({ isSync: true, said: [] });
  });

  it("that gets the ctx, and any in another place: converts, and answers as the original", async () => {
    const source = `type Lift = (run: (at: number, c: QueryCtx) => string) => string[];
const lifted = (c: QueryCtx, run: (at: any, c: QueryCtx) => string): string[] => [run(1, c), run(2, c)];
const over = (rows: string[], run: (row: any, at: number) => string): string[] => rows.map((row, at) => run(row, at));
type Over = (rows: string[], run: (row: string, at: number) => string) => string[];
${f(`const lift: Lift = (run) => lifted(ctx, run); const each: Over = over; const tags = await tagsOf(ctx, [id, id]); return [lift((at, c) => at + typeof c.db), each(tags, (x, at) => x + at)];`)}
${f("const none: (run: (c: QueryCtx) => void) => number = () => 1; return [none(() => {}), await tagsOf(ctx, [id])];", "never")}`;
    const a = await app(`ctx-callbacks-${++n}`, HEAD + source, API);
    expect(a.text).toMatch(/^function tagsOf\(/m);
    const out = await answered(a, ["f", "never"].map((fn) => ({ fn, kind: "query" })));
    for (const x of Object.values(out)) expect(x).toEqual({ original: x.original, converted: x.original });
    expect(out.f!.original[0]).toEqual({ value: [["1object", "2object"], ["#secret0", "#secret1"]] });
  });
});
