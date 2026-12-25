// `ember migrate convex` (#245): a helper that gives the function it was handed to `map`, by its name: `ids.map(fn)`, as
// `ids.map((id) => fn(id))` does. What every call hands over is seen, so both have the same verdict, and where they convert
// the app answers and writes what it did (migrate-app.ts).
import { beforeAll, describe, expect, it } from "vitest";
import { type App, app, compare, HEAD, holes, type Call } from "./migrate-app.ts";
import { migrateFiles } from "./migrate-oracle.ts";

const BATCH = "async function inBatches<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> { const out: R[] = []; for (let i = 0; i < items.length; i += 2) out.push(...(await Promise.all(items.slice(i, i + 2).map(fn)))); return out; }";
const LENT = "const isLent = async (ctx: QueryCtx, id: string): Promise<boolean> => (await ctx.db.get(id as any)) !== null;";
/** Of the ids that hold a row, those that `keep` lets through. */
const SHELF = `async function shelf(ctx: QueryCtx, ids: string[], keep?: (id: string) => Promise<boolean>) { const all = await Promise.all(ids.map((id) => ctx.db.get(id as any))); const open = ids.filter((_, i) => all[i] !== null); const oks = keep ? await Promise.all(open.map(keep)) : []; return keep ? open.filter((_, i) => oks[i]).length : open.length; }`;
/** What a factory gives: an object with functions that have its `ctx`. */
const RULES = `function rules(ctx: QueryCtx, by: string) { return { lent: async (x: string) => (await ctx.db.get(x as any)) !== null && by !== "", named: async (x: string) => x.length > by.length }; }
type Rules = ReturnType<typeof rules>;`;
/** Those that a rule lets through; `type`: of the rule. */
const allowed = (type: string) => `async function allowed(ctx: QueryCtx, ids: string[], least?: number, fn?: ${type}) { const all = await Promise.all(ids.map((x) => ctx.db.get(x as any))); const oks = fn ? await Promise.all(ids.map(fn)) : []; return all.filter((row, i) => row !== null && (!fn || oks[i])).length >= (least ?? 1); }`;
const RULE = "(x: string) => Promise<boolean>";
const BODY = "(await ctx.db.get(x as any) as any).body";

/** `use`: what the handler does, with `ids`, the row's id three times. */
const CONVERTED: Record<string, { pre: string; use: string; kind?: "mutation"; also?: string }> = {
  "in batches": { pre: BATCH, use: `return await inBatches(ids, async (x) => ${BODY});` },
  "in batches, one that has a name": { pre: BATCH, use: `const one = async (x: string) => ${BODY}; return await inBatches(ids, one);` },
  "that gives back its Promise": { pre: BATCH, use: "return (await inBatches(ids, (x) => ctx.db.get(x as any))).length;" },
  "in batches, that write": { pre: BATCH, kind: "mutation", use: 'await inBatches(ids, async (x) => { await ctx.db.insert("audit", { by: x === ids[0] ? "a" : "b" }); }); return null;' },
  "an optional one, given and not": { pre: `${LENT}\n${SHELF}`, use: "return [await shelf(ctx, ids), await shelf(ctx, ids, async (x) => await isLent(ctx, x)), await shelf(ctx, ids, (x) => isLent(ctx, x)), await shelf(ctx, ids, undefined)];" },
  "an optional one that nobody gives": { pre: SHELF, use: "return await shelf(ctx, ids);" },
  "handed on by another": { pre: `${BATCH}\nasync function each<T, R>(items: T[], one: (x: T) => Promise<R>) { return await inBatches(items, one); }`, use: `return await each(ids, async (x) => ${BODY});` },
  "in a list that has a name": { pre: "async function every<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> { const all = items.map(fn); return await Promise.all(all); }", use: `return await every(ids, async (x) => ${BODY});` },
  "given back as it is": { pre: "function every<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> { return Promise.all(items.map(fn)); }", use: `return await every(ids, async (x) => ${BODY});` },
  "by Array.from": { pre: "async function every<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> { return await Promise.all(Array.from(items, fn)); }", use: `return await every(ids, async (x) => ${BODY});` },
  "also of an action, which hands over something else": { pre: BATCH, use: `return await inBatches(ids, async (x) => ${BODY});`, also: 'return await inBatches(["a", "b", "c"], async (x) => { await new Promise((r) => setTimeout(r, 1)); return x.toUpperCase(); });' },
  "called one after another, also by an action": { pre: "async function each<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> { const out: R[] = []; for (const x of items) out.push(await fn(x)); return out; }", use: `return await each(ids, async (x) => ${BODY});`, also: 'return await each(["a", "b"], async (x) => { await new Promise((r) => setTimeout(r, 1)); return x.toUpperCase(); });' },
  "a member of what a factory gives": { pre: `${RULES}\n${allowed(RULE)}`, use: 'const may = rules(ctx, "ana"); return [await allowed(ctx, ids, undefined, may.lent), await allowed(ctx, ids, 3, may.named), await allowed(ctx, ids)];' },
  "the same, typed by the object": { pre: `${RULES}\n${allowed('Rules["lent"]')}`, use: 'const may = rules(ctx, "ana"); return [await allowed(ctx, ids, 1, may.lent), await allowed(ctx, ids, 4, may.lent)];' },
  "the same, of a type that is written": { pre: `interface Rules { lent: (x: string) => Promise<boolean> }\nfunction rules(ctx: QueryCtx): Rules { return { lent: async (x) => (await ctx.db.get(x as any)) !== null }; }\n${allowed('Rules["lent"]')}`, use: "const may = rules(ctx); return await allowed(ctx, ids, 1, may.lent);" },
  "a member that has a name first, or is given only sometimes": { pre: `${RULES}\n${allowed('Rules["lent"]')}`, use: 'const lent = rules(ctx, "ana").lent; const may = ids.length ? rules(ctx, "ana").lent : undefined; const none = ids.length ? undefined : rules(ctx, "").lent; return [await allowed(ctx, ids, 1, lent), await allowed(ctx, ids, 3, may), await allowed(ctx, ids, 1, none), await allowed(ctx, ids, 3, none ?? rules(ctx, "").lent), await allowed(ctx, ids, 3, ids.length > 5 ? undefined : may)];' },
  "one of two members": { pre: `${RULES}\n${allowed(RULE)}`, use: 'const may = rules(ctx, "ana"); const one = ids.length > 5 ? may.lent : may.named; return [await allowed(ctx, ids, 3, one), await allowed(ctx, ids, 3, ids.length > 5 ? may.named : may.lent)];' },
  "of an object that is an option": { pre: `${RULES}\nasync function lentOf(ctx: QueryCtx, ids: string[], given: { may?: Rules; most?: number } = {}) { const may = given.may ?? rules(ctx, "ana"); let n = 0; for (const x of ids) if (n < (given.most ?? 9) && (await may.lent(x))) n++; return n; }`, use: 'return [await lentOf(ctx, ids), await lentOf(ctx, ids, { most: 1 }), await lentOf(ctx, ids, { may: rules(ctx, "") }), await lentOf(ctx, ids, { may: rules(ctx, "ana"), most: 2 })];' },
  "of an object that is a parameter, also called later": { pre: `${RULES}\n${allowed('Rules["lent"]')}\nasync function none(ctx: QueryCtx, ids: string[], may: Rules) { if (await allowed(ctx, ids, 9, may.lent)) return false; const later = { due: () => allowed(ctx, ids, 1, may.lent) }; return !(await later.due()); }`, use: 'return [await none(ctx, ids, rules(ctx, "ana")), await none(ctx, ids, rules(ctx, ""))];' },
  "of an object that is handed on, also in a spread": { pre: `${RULES}\n${allowed('Rules["lent"]')}\ninterface Given { may?: Rules; most?: number }\nasync function row(ctx: QueryCtx, ids: string[], given: Given) { const may = given.may ?? rules(ctx, "ana"); return await allowed(ctx, ids, given.most, may.lent); }\nasync function rows(ctx: QueryCtx, lists: string[][], given: Given) { const may = given.may ?? rules(ctx, "ana"); return await Promise.all(lists.map((ids) => row(ctx, ids, { ...given, may }))); }`, use: 'return [await rows(ctx, [ids, []], {}), await rows(ctx, [ids], { most: 9 }), await row(ctx, ids, { may: rules(ctx, "") })];' },
  "an option that is the member itself, or null": { pre: `${RULES}\ntype MayLend = Rules["lent"];\nasync function board(ctx: QueryCtx, given: { may: MayLend | null; ids: string[] }) { const n = (await ctx.db.query("docs").collect()).length; return [n, given.may ? await Promise.all(given.ids.map(given.may)) : null]; }`, use: 'const may = ids.length ? rules(ctx, "ana").lent : null; return [await board(ctx, { may, ids }), await board(ctx, { may: null, ids })];' },
  "the same, of a type that has a name, and null": { pre: `${RULES}\ntype MayLend = Rules["lent"];\n${allowed("MayLend | null")}`, use: 'const may = ids.length ? rules(ctx, "ana").lent : null; return [await allowed(ctx, ids, 3, may), await allowed(ctx, ids, 1, null)];' },
  "a member, given to map there": { pre: RULES, use: 'const may = rules(ctx, "ana"); return await Promise.all(ids.map(may.lent));' },
};
/** The same, by a function around it. (Not of `Array.from`, which has no such row, nor of the action's: what one may run is asked for all that call it.) */
const called = (s: string) => s.replace(/\.map\((fn|keep)\)/g, ".map((y) => $1(y))");
const NAMES = /\b(inBatches|isLent|shelf|each|every|rules|Rules|allowed|lentOf|none|row|rows|Given|board|MayLend)\b/g;
const handler = (kind: string, name: string, ctx: string, body: string) => `export const ${name} = ${kind}({ args: { id: v.id("docs") }, handler: async (ctx: ${ctx}, args: any) => { const ids: string[] = [args.id, args.id, args.id]; ${body} } });\n`;
const manualOf = (r: App["r"]) => r.findings.filter((f) => f.severity === "manual").map((f) => `${f.line}: ${f.message}`);

describe("a function that is given to `map` by its name, as it was handed over", () => {
  const all = Object.values(CONVERTED).flatMap((c) => [c, c.also ? c : { ...c, pre: called(c.pre) }]);
  const calls: Call[] = all.flatMap((c, i) => [{ fn: `see${i}`, kind: c.kind ?? "query" }, ...(c.also ? [{ fn: `act${i}`, kind: "action" as const }] : [])]);
  let a: App;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    const code = all.map((c, i) => {
      const own = `${c.pre}\n${handler(c.kind ?? "query", `see${i}`, c.kind ? "MutationCtx" : "QueryCtx", c.use)}${c.also ? handler("action", `act${i}`, "ActionCtx", c.also) : ""}`;
      return own.replace(NAMES, `$1${i}`);
    });
    a = await app("callback-names", HEAD + code.join(""));
    out = await compare(a, calls, [undefined]);
  }, 120_000);

  it("converts, whether it is called there or only named, and says nothing", () => expect(manualOf(a.r)).toEqual([]));
  it.each(Object.keys(CONVERTED).map((name, i) => [name, i] as const))("answers and writes the same: %s", (_name, i) => {
    for (const fn of [`see${2 * i}`, `see${2 * i + 1}`, `act${2 * i}`, `act${2 * i + 1}`]) {
      const got = out[fn];
      if (!got) continue;
      expect(got.original[0]).toHaveProperty("value");
      expect(holes({ [fn]: got })).toEqual({});
    }
  });
});

const QUERY = 'import { action, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";\nconst far = async (x: string) => (await fetch(`https://books.example/${x}`)).ok;\n';
const query = (body: string, name = "see", kind = "query") => `export const ${name} = ${kind}({ args: {}, handler: async (ctx: ${kind === "query" ? "QueryCtx" : "MutationCtx"}, { ids }: any) => { ${body} } });\n`;
const READ = "(x: string) => ctx.db.get(x as any)";
/** `item`: what the item about it says. `alone`: only by its name, for the reason that it gives. */
const STAYS: Record<string, { code: string; item: RegExp }> = {
  "one that is handed I/O": { code: `${BATCH}\n${query("return await inBatches(ids, far);")}`, item: /see stays async.*far/ },
  "an optional one that is handed I/O once": { code: `${LENT}\n${SHELF}\n${query("return [await shelf(ctx, ids, (x) => isLent(ctx, x)), await shelf(ctx, ids, far)];")}`, item: /see stays async/ },
  "one that is I/O when none is given": { code: `async function every(items: string[], fn: (x: string) => Promise<any> = far) { return await Promise.all(items.map(fn)); }\n${query(`return [await every(ids), await every(ids, ${READ})];`)}`, item: /see stays async/ },
  "the same, of a helper with a ctx": { code: `async function every(ctx: QueryCtx, items: string[], fn: (x: string) => Promise<any> = far) { return [await Promise.all(items.map(fn)), await ctx.db.get(items[0] as any)]; }\n${query("return await every(ctx, ids);")}`, item: /far/ },
  "one that is given another value in the helper": { code: `async function every(ctx: QueryCtx, items: string[], fn?: (x: string) => Promise<any>) { fn ??= far; return [await Promise.all(items.map(fn)), await ctx.db.get(items[0] as any)]; }\n${query("return await every(ctx, ids);")}`, item: /stays async/ },
  "one that the helper keeps, and an action calls": { code: `const tools: any = {};\nasync function every(ctx: QueryCtx, items: string[], fn: (c: QueryCtx, x: string) => Promise<any>) { tools.run = (c: any) => fn(c, items[0]!); return await ctx.db.get(items[0] as any); }\nconst name = async (ctx: QueryCtx, x: string) => { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return who.name; };\n${query("return await every(ctx, ids, name);")}export const act = action({ args: {}, handler: async (ctx: any) => await tools.run(ctx) });\n`, item: /`tools` outlives a call/ },
  ...Object.fromEntries(
    ([
      ["that is written to", "const may = rules(ctx, 'ana'); may.lent = far;"],
      ["that is written to by its name", "const may = rules(ctx, 'ana'); may['lent'] = far;"],
      ["that a helper writes to", "const may = rules(ctx, 'ana'); swap(may);"],
      ["that is merged into", "const may = rules(ctx, 'ana'); Object.assign(may, { lent: far });"],
      ["of a copy that is written to", "const may = { ...rules(ctx, 'ana') }; may.lent = far;"],
      ["of a copy with one of its own", "const may = { ...rules(ctx, 'ana'), lent: far };"],
      ["of an object that may be another", "let may = rules(ctx, 'ana'); if (ids.length) may = { lent: far, named: far };"],
    ] as const).map(([what, body]) => [`a member of what a factory gives, ${what}`, { code: `${RULES}\n${allowed(RULE)}\nfunction swap(of: Rules) { of.lent = far; }\n${query(`${body} return await allowed(ctx, ids, 1, may.lent);`)}`, item: /see stays async/ }]),
  ),
  ...Object.fromEntries(
    // (One of them hands over what the type names; the other, of the same type, what does I/O.)
    [allowed('Rules["lent"]'), called(allowed('Rules["lent"]'))].map((by, i): [string, { code: string; item: RegExp }] => [
      `a member of an object that another factory gives by the same type${i ? ", called there" : ""}`,
      { code: `${RULES}\nfunction others(): Rules { return { lent: far, named: far }; }\n${by}\n${query("const may = rules(ctx, 'ana'); return await allowed(ctx, ids, 1, may.lent);")}${query("const may = others(); return await allowed(ctx, ids, 1, may.lent);", "other")}`, item: /see stays async.*other stays async/s },
    ]),
  ),
  ...Object.fromEntries(
    ([
      ["that has a name first, of one that is written to", "const may = rules(ctx, 'ana'); may.lent = far; const keep = may.lent;", "keep"],
      ["on a condition, or I/O", "const keep = ids.length ? rules(ctx, 'ana').lent : far;", "keep"],
      ["or else I/O", "const keep = ids.length ? rules(ctx, 'ana').lent : undefined;", "keep ?? far"],
      ["whose name is given another", "let keep = rules(ctx, 'ana').lent; if (ids.length) keep = far;", "keep"],
      ["of an object that may be another's", "const may: Rules = ids.length ? rules(ctx, 'ana') : { lent: far, named: far }; const keep = may.lent;", "keep"],
    ] as const).map(([what, body, keep]) => [`a member of what a factory gives, ${what}`, { code: `${RULES}\n${allowed(RULE)}\n${query(`${body} return await allowed(ctx, ids, 1, ${keep});`)}`, item: /see stays async/ }]),
  ),
  ...Object.fromEntries(
    ([
      ["that is given one with I/O", "given: { may?: Rules } = {}", "{ may: { lent: far, named: far } }"],
      ["that is given one with I/O later", "given: { may?: Rules } = {}", "o", "const o: { may?: Rules } = {}; o.may = { lent: far, named: far };"],
      ["that is given one with I/O that has a name", "given: { may?: Rules } = {}", "o", "const mine = { lent: far, named: far }; const o: { may?: Rules } = {}; o.may = mine;"],
      ["that is given one that is not known", "given: { may?: Rules } = {}", "JSON.parse(ids[0])"],
      ["that has one with I/O when it is not given", "given: { may?: Rules } = { may: { lent: far, named: far } }", "{}"],
    ] as Array<[what: string, given: string, arg: string, first?: string]>).map(([what, given, arg, first = ""]) => [`an object that is an option, ${what}`, { code: `${RULES}\nasync function lent(ctx: QueryCtx, ids: string[], ${given}) { const may = given.may ?? rules(ctx, "ana"); let n = 0; for (const x of ids) if (await may.lent(x)) n++; return n; }\n${query(`${first} await lent(ctx, ids, ${arg});`)}`, item: /see stays async/ }]),
  ),
  ...Object.fromEntries(
    ([
      ["is I/O", "{ may: far, ids }"],
      ["is I/O sometimes", "{ may: ids.length ? rules(ctx, 'ana').lent : far, ids }"],
      ["is written to", "o", "const o = { may: rules(ctx, 'ana').lent, ids }; o.may = far;"],
      ["is not known", "{ ...JSON.parse(ids[0]), ids }"],
    ] as Array<[what: string, given: string, first?: string]>).map(([what, given, first = ""]) => [`an option that is the member itself, which ${what}`, { code: `${RULES}\nasync function board(ctx: QueryCtx, given: { may: Rules["lent"] | null; ids: string[] }) { return given.may ? await Promise.all(given.ids.map(given.may)) : null; }\n${query(`${first} return [await board(ctx, { may: rules(ctx, 'ana').lent, ids }), await board(ctx, ${given})];`)}`, item: /see stays async/ }]),
  ),
  ...Object.fromEntries(
    ([
      ["is given one with I/O later", "const o: Given = {}; o.may = { lent: far, named: far };", "o"],
      ["is given one that has a name, later", "const mine = { lent: far, named: far }; const o: Given = {}; o.may = mine;", "o"],
      ["is given what another factory makes", "", "{ may: others() }"],
      ["is given what is not known, by a cast", "", "{ may: JSON.parse(ids[0]) as Rules }"],
      ["is written to by a key", "const o: Given = { may: rules(ctx, 'ana') }; for (const k of ['may'] as const) o[k] = { lent: far, named: far };", "o"],
      ["is written to by a helper", "const o: Given = { may: rules(ctx, 'ana') }; swap(o);", "o"],
      ["is merged into", "const o: Given = { may: rules(ctx, 'ana') }; Object.assign(o, { may: others() });", "o"],
    ] as const).map(([what, first, arg]) => [`a member of an option that ${what}, given to map there`, { code: `${RULES}\ninterface Given { may?: Rules | null }\nfunction others() { return { lent: far, named: far }; }\nfunction swap(o: Given) { o.may = { lent: far, named: far }; }\nasync function each(ctx: QueryCtx, ids: string[], given: Given = {}) { const n = (await ctx.db.query("docs").collect()).length; const may = given.may ?? rules(ctx, "ana"); return [n, await Promise.all(ids.map(may.lent))]; }\n${query(`${first} return await each(ctx, ids, ${arg});`)}`, item: /see stays async/ }]),
  ),
  ...Object.fromEntries(
    ([
      ["I/O", "far"],
      ["I/O sometimes", "ids.length ? far : null"],
      ["what is not known", "JSON.parse(ids[0])"],
      ["a name that is given I/O later", "may", "let may: MayLend = null; if (ids.length) may = far;"],
      ["one of a list with I/O", "one", "for (const one of [rules(ctx, 'ana').lent, far])"],
    ] as Array<[what: string, arg: string, first?: string]>).map(([what, arg, first = ""]) => [`one of a type that has a name, or null, which is handed ${what}`, { code: `${RULES}\ntype MayLend = Rules["lent"] | null;\n${allowed("MayLend")}\n${query(`await allowed(ctx, ids, 1, rules(ctx, 'ana').lent); ${first} await allowed(ctx, ids, 1, ${arg});`)}`, item: /see stays async/ }]),
  ),
  "a member of what a parameter is, which one call gives with I/O": { code: `${RULES}\n${allowed('Rules["lent"]')}\nasync function some(ctx: QueryCtx, ids: string[], may: Rules) { return await allowed(ctx, ids, 1, may.lent); }\n${query("return [await some(ctx, ids, rules(ctx, 'ana')), await some(ctx, ids, { lent: far, named: far })];")}`, item: /see stays async/ },
  "a member of an object that a helper writes to, and is a parameter": { code: `${RULES}\n${allowed('Rules["lent"]')}\nasync function some(ctx: QueryCtx, ids: string[], may: Rules) { if (ids.length) may.lent = far; return await allowed(ctx, ids, 1, may.lent); }\n${query("return await some(ctx, ids, rules(ctx, 'ana'));")}`, item: /see stays async/ },
  "of a helper that is called where nothing is seen": { code: `${BATCH}\nexport const tools: any = { inBatches };\n${query(`return await tools.inBatches(ids, ${READ});`)}`, item: /see stays async/ },
};
describe("what stays async, by its name and called", () => {
  it.each(Object.entries(STAYS))("%s", (_name, { code, item }) => {
    for (const b of [code, called(code)]) {
      const r = migrateFiles({ "b.ts": QUERY + b });
      expect(manualOf(r).join("\n")).toMatch(item);
      expect(r.outputs["b.ts"] ?? "").not.toMatch(/export const see = query\(\{ args: \{\}, handler: \(/);
    }
  });
  // (`runAll` runs them all, and is written with a function around each.)
  it("writes that go on after an error that is caught: by its name, with an item that says how to write it", () => {
    const code = `${BATCH}\n${query('try { await inBatches(ids as string[], async (x) => { const row = await ctx.db.get(x as any); if (!row) throw new Error("missing"); await ctx.db.insert("audit", { by: x } as any); }); } catch { return "none"; } return "all";', "see", "mutation")}`;
    expect(manualOf(migrateFiles({ "b.ts": QUERY + code })).join("\n")).toMatch(/whose failure is caught.*Write it as `\(x\) => fn\(x\)`/);
    const r = migrateFiles({ "b.ts": QUERY + called(code) });
    expect(manualOf(r)).toEqual([]);
    expect(r.outputs["b.ts"]).toContain("runAll(items.slice(i, i + 2).map((y) => () => fn(y)))");
  });
});

/** Both start all, and wait for them together. Once synchronous, one ends before the next starts. */
const ORDER: Record<string, string> = {
  "an error that is caught, of what only reads": `${BATCH}\n${query('try { await inBatches(ids as string[], async (x) => { const row = await ctx.db.get(x as any); if (!row) throw new Error("missing"); }); } catch { return "none"; } return "all";', "see", "mutation")}`,
  "a count that each reads before it waits, and changes after": `${BATCH}\n${query("let n = 0; await inBatches(ids as string[], async (x) => { const was = n; await ctx.db.get(x as any); n = was + 1; }); return n;")}`,
};
describe("the order that its calls run in is asked for by its name too", () => {
  it.each(Object.entries(ORDER))("%s", (_name, code) => {
    const [byName, byCall] = [code, called(code)].map((b) => migrateFiles({ "b.ts": QUERY + b }).findings.map((f) => `${f.severity} ${f.code}`).sort());
    expect(byCall!.length).toBeGreaterThan(0);
    expect(byName).toEqual(byCall);
  });
});
