// `ember migrate convex`: a function whose definition, or handler, is not written in the call that registers it. One in a
// constant that nothing else uses converts; of any other an item says that it was not found, and it stays as it was.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { app, compare, HEAD, REFUSED, root } from "./migrate-app.ts";

const ARGS = `args: { id: v.id("docs") }`;
const RUN = `async (ctx: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return "secret"; }`;
const [RIGHT, ASYNC] = [[{ error: "denied" }, { value: "secret" }], [1, 2].map(() => ({ error: expect.stringMatching(/returned a Promise/) }))];
/** The types of what no asynchronous function answers, and a value of each. */
const QUIET = [["string | null", '"a"'], ["number[]", "[1]"], ["readonly [string, 1]", '["a", 1]'], ["{ title: string } | null", '{"title":"a"}'], ["boolean & { by?: 1 }", "true"]] as const;
const said = (r: Awaited<ReturnType<typeof app>>["r"]) => r.findings.filter((f) => f.code === "unread-handler").map((f) => [f.severity, /^(\w+ \w+): its (.*?), and which function runs was not followed/.exec(f.message)?.slice(1).join(": ") ?? /^`.*?`: where this (?:\w+ builder|module, which has function builders,) goes was not followed/.exec(f.message)?.[0]]);

describe("ember migrate convex: definitions", () => {
  const FOUND: Record<string, [source: string, files?: Record<string, string>]> = {
    made: [`const make = () => ${RUN};\nexport const q = query({ ${ARGS}, handler: make() });`],
    madeOfData: [`const make = (o: { word: string; all: string[] }) => async (ctx: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return o.word; };\nexport const q = query({ ${ARGS}, handler: make({ word: "secret", all: ["a"] }) });`],
    constant: [`const def = { ${ARGS}, handler: ${RUN} };\nexport const q = query(def);`],
    after: [`export const q = query({ ...{}, ${ARGS}, handler: ${RUN} });`],
    cast: [`const def = { ${ARGS}, async handler(ctx: any) { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return "secret"; } } as const;\nexport const q = query(def as any);`],
    imported: [`import { def } from "./defs";\nexport const q = query(def);`, { "defs.ts": `import { v } from "convex/values";\nexport const def = { ${ARGS}, handler: ${RUN} };\n` }],
    named: [`const read = ${RUN};\nconst def = { ${ARGS}, handler: read };\nexport const q = query(def);`],
    namespace: [`import * as books from "./defs";\nexport const q = query({ ${ARGS}, handler: books.read });`, { "defs.ts": `export const read = ${RUN};\n` }],
    member: [`const BOOKS = { read: ${RUN}, other: async () => 1 };\nexport const q = query({ ${ARGS}, handler: BOOKS.read });`],
    custom: [`const signed = customQuery(query, customCtx(async (ctx) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return { word: "secret" }; }));\nconst def = { ${ARGS}, handler: async (ctx: any) => { await ctx.db.query("docs").collect(); return ctx.word; } };\nexport const q = signed(def);`],
  };
  it.each(Object.entries(FOUND))("converts: %s", async (name, [source, files]) => {
    const a = await app(`definition-${name}`, `${HEAD}${source}\n`, files);
    expect((await compare(a, [{ fn: "q", kind: "query" }])).q).toEqual({ original: RIGHT, converted: RIGHT });
    expect(said(a.r)).toEqual([]);
  }, 60_000);

  // Used for something else too, changed, or not seen: an action keeps the function it had.
  const LOST: Record<string, [source: string, what: string]> = {
    shared: [`const def = { ${ARGS}, handler: ${RUN} };\nexport const q = query(def);\nexport const act = action(def);`, "definition is `def`"],
    called: [`const def = { ${ARGS}, handler: ${RUN} };\nexport const q = query(def);\nexport const act = action({ ${ARGS}, handler: async (ctx) => await def.handler(ctx) });`, "definition is `def`"],
    changed: [`const def = { ${ARGS}, handler: async (_: any) => "open" };\ndef.handler = ${RUN};\nexport const q = query(def);`, "definition is `def`"],
    variable: [`let def = { ${ARGS}, handler: ${RUN} };\nexport const q = query(def);`, "definition is `def`"],
    spread: [`const base = { handler: ${RUN} };\nexport const q = query({ ...base, ${ARGS} });`, "definition is `{ ...base, args: { id: v.id(\"docs\") } }`"],
    store: [`const store = new Map<string, any>();\nstore.set("read", ${RUN});\nexport const q = query({ ${ARGS}, handler: store.get("read") });\nexport const act = action({ ${ARGS}, handler: async (ctx) => await store.get("read")(ctx) });`, 'handler is `store.get("read")`'],
    made: [`const make = () => { if (Date.now() > 0) return ${RUN}; return async () => "open"; };\nexport const q = query({ ${ARGS}, handler: make() });`, "handler is `make()`"],
    madeOfOne: [`const logged = (f: any) => (ctx: any) => f(ctx);\nexport const q = query({ ${ARGS}, handler: logged(${RUN}) });`, "handler is `logged(async (ctx: any) => { if (!(await ctx.auth…`"],
    // What an object has after its `handler` may have another one, and that is what runs.
    after: [`const base = { handler: ${RUN} };\nexport const q = query({ ${ARGS}, handler: async () => "open", ...base });`, "definition is `{ args: { id: v.id(\"docs\") }, handler: async () =…`"],
    afterMade: [`const make = (): any => ({ handler: ${RUN} });\nexport const q = query({ ${ARGS}, handler: async () => "open", ...make() });`, "definition is `{ args: { id: v.id(\"docs\") }, handler: async () =…`"],
    afterHeld: [`const base = { handler: ${RUN} };\nconst def = { ${ARGS}, handler: () => "open", ...base };\nexport const q = query(def);`, "definition is `def`"],
    memberChanged: [`const BOOKS: any = { read: async () => "open" };\nBOOKS.read = ${RUN};\nexport const q = query({ ${ARGS}, handler: BOOKS.read });`, "handler is `BOOKS.read`"],
    memberAssigned: [`const BOOKS = { read: async (_: any): Promise<string> => "open" };\nObject.assign(BOOKS, { read: ${RUN} });\nexport const q = query({ ${ARGS}, handler: BOOKS.read });`, "handler is `BOOKS.read`"],
    memberByText: [`const BOOKS: Record<string, any> = { read: ${RUN} };\nexport const q = query({ ${ARGS}, handler: BOOKS["read"]! });`, "handler is `BOOKS[\"read\"]!`"],
    memberInit: [`const BOOKS = { read: async (_: any): Promise<string> => "open", init() { this.read = ${RUN}; } };\nBOOKS.init();\nexport const q = query({ ${ARGS}, handler: BOOKS.read });`, "handler is `BOOKS.read`"],
    memberInitOutside: [`function init(this: any) { this.read = ${RUN}; }\nconst BOOKS = { read: async (_: any): Promise<string> => "open", init };\nBOOKS.init();\nexport const q = query({ ${ARGS}, handler: BOOKS.read });`, "handler is `BOOKS.read`"],
    // (A Promise with one more member is one.)
    tagged: [`interface Tagged<T> extends Promise<T> { tag: string }\nconst held: Record<string, any> = { run: ${RUN} };\nconst run: (ctx: any) => Tagged<string> = held["ru" + "n"];\nexport const q = query({ ${ARGS}, handler: run });`, "handler is `run`"],
    taggedBoth: [`const held: Record<string, any> = { run: ${RUN} };\nconst run: (ctx: any) => Promise<string> & { tag: string } = held["ru" + "n"];\nexport const q = query({ ${ARGS}, handler: run });`, "handler is `run`"],
    // An asynchronous function has these types too.
    ...Object.fromEntries(["void", "object", "{}", "{} | null", "unknown", "string | {}", "{ title?: string }", "{ toString(): string }"].map((t) => [`typed ${t}`, [`const held: Record<string, any> = { run: ${RUN} };\nconst run: (ctx: any) => ${t} = held["ru" + "n"];\nexport const q = query({ ${ARGS}, handler: run });`, "handler is `run`"] as [string, string]])),
  };
  it.each(Object.entries(LOST))("says that it did not find: %s", async (name, [source, what]) => {
    const a = await app(`definition-lost-${name.replace(/\W/g, (x) => x.charCodeAt(0).toString(16))}`, `${HEAD}${source}\n`);
    const acts = source.includes("const act =");
    const out = await compare(a, [{ fn: "q", kind: "query" }, ...(acts ? [{ fn: "act", kind: "action" } as const] : [])]);
    expect(out.q).toEqual({ original: RIGHT, converted: ASYNC });
    if (acts) expect(out.act).toEqual({ original: RIGHT, converted: RIGHT });
    expect(said(a.r)).toEqual([["manual", `query q: ${what}`]]);
  }, 60_000);

  it("says nothing of an action, nor of a handler whose type says that it answers no Promise", async () => {
    const a = await app(
      "definition-quiet",
      `${HEAD}const make = (n: number) => (_: any) => n;
const typed = <T,>(x: T) => (_: any): T => x;
${QUIET.map(([type, value], i) => `export const t${i} = query({ ${ARGS}, handler: typed<${type}>(${value}) });\n`).join("")}const held: any = { run: ${RUN} };
const BOOKS: Record<string, any> = { "re-ad": (_: any) => 2, lend: async () => 1 };
export const text = query({ ${ARGS}, handler: BOOKS["re-ad"]! });
export const q = query({ ${ARGS}, handler: make(1) });
export const act = action({ ${ARGS}, handler: held.run });\n`,
    );
    expect(await compare(a, [{ fn: "q", kind: "query" }, { fn: "text", kind: "query" }, { fn: "act", kind: "action" }, ...QUIET.map((_, i) => ({ fn: `t${i}`, kind: "query" as const }))])).toEqual({
      ...Object.fromEntries(QUIET.map(([, value], i) => [`t${i}`, { original: [{ value: JSON.parse(value) }, { value: JSON.parse(value) }], converted: [{ value: JSON.parse(value) }, { value: JSON.parse(value) }] }])),
      q: { original: [{ value: 1 }, { value: 1 }], converted: [{ value: 1 }, { value: 1 }] },
      text: { original: [{ value: 2 }, { value: 2 }], converted: [{ value: 2 }, { value: 2 }] },
      act: { original: RIGHT, converted: RIGHT },
    });
    expect(said(a.r)).toEqual([]);
  }, 60_000);
});

describe("ember migrate convex: a builder that is not called by its name", () => {
  it.each<[string, string, which: string]>([
    ["in an object", `const B = { m: query };\nexport const q = B.m({ ${ARGS}, handler: ${RUN} });`, "m: query"],
    ["in an object, by its text", `const B = { m: query };\nexport const q = B["m"]({ ${ARGS}, handler: ${RUN} });`, "m: query"],
    ["one of two", `const B = Date.now() > 0 ? query : internalQuery;\nexport const q = B({ ${ARGS}, handler: ${RUN} });`, "Date.now() > 0 ? query : internalQuery"],
    ["in an object, by shorthand", `const B = { query, action };\nexport const q = B.query({ ${ARGS}, handler: ${RUN} });`, "query"],
    ["in an object by shorthand, by its text", `const B = { query };\nexport const q = B["query"]({ ${ARGS}, handler: ${RUN} });`, "query"],
    ["taken out of an object by shorthand", `const { query: mine } = { query };\nexport const q = mine({ ${ARGS}, handler: ${RUN} });`, "query"],
    ["given by shorthand", `const crud = ({ query: read }: any) => ({ q: read({ ${ARGS}, handler: ${RUN} }) });\nexport const { q } = crud({ query });`, "query"],
    ["bound", `const B: any = query.bind(null);\nexport const q = B({ ${ARGS}, handler: ${RUN} });`, "query.bind"],
    ["after a comma", `export const q = (0, query)({ ${ARGS}, handler: ${RUN} });`, "0, query"],
    ["the default of a parameter", `const make = (def: any, build: any = query) => build(def);\nexport const q = make({ ${ARGS}, handler: ${RUN} });`, "build: any = query"],
    ["set where there was none", `let B: any;\nB ??= query;\nexport const q = B({ ${ARGS}, handler: ${RUN} });`, "B ??= query"],
    ["in a list", `const B = [query];\nexport const q = B[0]!({ ${ARGS}, handler: ${RUN} });`, "[query]"],
  ])("says that what it defines is not converted: %s", async (name, source, which) => {
    const a = await app(`builder-${name.replace(/\W+/g, "-")}`, `${HEAD}${source}\n`);
    expect((await compare(a, [{ fn: "q", kind: "query" }])).q).toEqual({ original: RIGHT, converted: ASYNC });
    expect(said(a.r)).toEqual([["manual", `\`${which}\`: where this query builder goes was not followed`]]);
  }, 60_000);
  // By a module of the app that has Convex's own, or is given one.
  const SERVER = "./_generated/server";
  const CALL = `({ ${ARGS}, handler: ${RUN} });`;
  const [LIB, READ] = ["lib.query({ args: { id: v.id(\"docs\") }, handler: async (ctx…", "read({ args: { id: v.id(\"docs\") }, handler: async (ctx: any…"];
  it.each<[string, lib: string, source: string, items: string[]]>([
    ["export from", `export { query } from "${SERVER}";`, `import * as lib from "./lib";\nexport const q = lib.query${CALL}`, [LIB]],
    ["export *", `export * from "${SERVER}";`, `import * as lib from "./lib";\nexport const q = lib.query${CALL}`, [LIB]],
    ["import and export", `import { query } from "${SERVER}";\nexport { query };`, `import * as lib from "./lib";\nexport const q = lib.query${CALL}`, [LIB]],
    ["two export *", `export * from "${SERVER}";\nexport * from "./more";`, `import { query as read } from "./lib";\nexport const q = read${CALL}`, [READ]],
    ["the default", `export { query as default } from "${SERVER}";`, `import read from "./lib";\nexport const q = read${CALL}`, [READ]],
    ["by its file", `export { query } from "${SERVER}.js";`, `import * as lib from "./lib";\nexport const q = lib.query${CALL}`, [LIB]],
    ["the whole module", `export * as server from "${SERVER}";`, `import { server } from "./lib";\nexport const q = server.query${CALL}`, [`export * as server from "${SERVER}";`]],
    ["the whole module, imported", `import * as server from "${SERVER}";\nexport { server };`, `import { server } from "./lib";\nexport const q = server.query${CALL}`, ["export { server };"]],
    ["another name of the module", `export { query as rd } from "${SERVER}";`, `import * as lib from "./lib";\nconst L: any = lib;\nexport const q = L.rd${CALL}`, ["lib"]],
    ["taken out of the module", `export { query as rd } from "${SERVER}";`, `import * as lib from "./lib";\nconst { rd } = lib;\nexport const q = rd${CALL}`, ["lib"]],
    ["the module, asked for", `export { query as rd } from "${SERVER}";`, `const lib = await import("./lib");\nexport const q = lib.rd${CALL}`, ['await import("./lib")']],
    ["its own", `export const own = customQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {} }) });`, `import * as lib from "./lib";\nconst L: any = lib;\nexport const q = L.own${CALL}`, ["customQuery(query, { args: {}, input: async () => ({ ctx: {…"]],
  ])("says it of one that a module of the app has: %s", async (name, lib, source, items) => {
    const files = { "lib.ts": `${lib.includes("customQuery") ? `import { customQuery } from "convex-helpers/server/customFunctions";\nimport { query } from "${SERVER}";\n` : ""}${lib}\n`, "more.ts": "export const more = 1;\n" };
    const a = await app(`builder-module-${name.replace(/\W+/g, "-")}`, `${HEAD}${source}\n`, files);
    expect((await compare(a, [{ fn: "q", kind: "query" }])).q).toEqual({ original: RIGHT, converted: ASYNC });
    expect(a.r.findings.filter((f) => f.code === "unread-handler").map((f) => [f.severity, /^`(.*?)`: where/.exec(f.message)?.[1]])).toEqual(items.map((x) => ["manual", x]));
  }, 60_000);
  it("says it of `import read = server.query`", async () => {
    const { r } = await app("builder-import-equals", `import { v } from "convex/values";\nimport * as server from "./_generated/server";\nimport read = server.query;\nimport Ctx = server.QueryCtx;\nexport const q = read({ ${ARGS}, handler: ${RUN} });\nexport type C = Ctx;\n`, {}, true);
    expect(said(r)).toEqual([["manual", "`import read = server.query;`: where this module, which has function builders, goes was not followed"]]);
  }, 60_000);
  it("says it of one given to a package by shorthand, beside the trigger that it is given", async () => {
    const { r } = await app("builder-package", `${HEAD}import { make } from "maker";\nexport const { q } = make({ mutation, onComplete: async (ctx: MutationCtx) => { await ctx.db.insert("docs", { body: "a" }); } });\n`, {}, true);
    expect(said(r)).toContainEqual(["manual", "`mutation`: where this mutation builder goes was not followed"]);
  }, 60_000);
  it("says nothing of a module that is only read by name, nor of its types", async () => {
    const a = await app("builder-module-quiet", `import { v } from "convex/values";\nimport * as server from "./_generated/server";\nimport type * as types from "./_generated/server";\nimport * as lib from "./lib";\nconst L: any = lib;\nexport type C = types.QueryCtx;\nexport const q = server.query({ ${ARGS}, handler: async (ctx: server.QueryCtx) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return L.word as string; } });\n`, { "lib.ts": `export type { QueryCtx } from "./_generated/server";\nexport const word = "secret";\n` });
    expect((await compare(a, [{ fn: "q", kind: "query" }])).q).toEqual({ original: RIGHT, converted: RIGHT });
    expect(said(a.r)).toEqual([]);
  }, 60_000);
  // An app whose `convex/_generated` is not there: Convex's three modules in it are known, and are none of the app's. Any other may be.
  it.each<[string, string, items: string[]]>([
    ["is Convex's own", `import { query } from "./_generated/server";\nexport const all = query({ args: {}, handler: async (ctx) => await ctx.db.query("docs").collect() });`, []],
    ["is Convex's own, by its file", `import { query } from "./_generated/server.js";\nexport const all = query({ args: {}, handler: async (ctx) => await ctx.db.query("docs").collect() });`, []],
    ["may be the app's", `import { query as other } from "@lib/_generated/index";\nexport const all = [other];`, ["customQuery(convexQuery, { args: {}, input: async () => ({ …"]],
  ])("a module that is not found, of a name that a builder of the app has: %s", (name, source, items) => {
    const dir = join(root, `builder-missing-${name.replace(/\W+/g, "-")}`);
    mkdirSync(join(dir, "convex"), { recursive: true });
    const lib = `import { customQuery } from "convex-helpers/server/customFunctions";\nimport { query as convexQuery } from "./_generated/server";\nexport const query = customQuery(convexQuery, { args: {}, input: async () => ({ ctx: {}, args: {} }) });\nexport const mine = query({ args: {}, handler: async () => 1 });\n`;
    for (const [file, text] of Object.entries({ "lib.ts": lib, "b.ts": `${source}\n` })) writeFileSync(join(dir, "convex", file), text);
    const r = migrateConvex({ src: join(dir, "convex"), dryRun: true });
    expect(r.findings.filter((f) => f.code === "unread-handler").map((f) => /^`(.*?)`: where/.exec(f.message)?.[1])).toEqual(items);
  });
  // (`codes`: of each item it has.)
  it.each<[string, string, codes: string[]]>([
    ["and is only called", `let B = query;\nexport const q = B({ ${ARGS}, handler: ${RUN} });`, ["async-handler"]],
    ["and is set again", `let B: any = customQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {} }) });\nB = customQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {} }) });\nexport const q = B({ ${ARGS}, handler: ${RUN} });`, ["custom-builder"]],
    ["and is set again, with a handler that is not found", `const run: any = { f: ${RUN} };\nlet B: any = customQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {} }) });\nB = customQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {} }) });\nexport const q = B({ ${ARGS}, handler: run.f });`, ["unread-handler", "unread-handler"]],
    ["and is kept in an object too", `let B = query;\nconst all = { B };\nexport const q = all.B({ ${ARGS}, handler: ${RUN} });`, ["unread-handler"]],
  ])("says it once for one in a `let`: %s", async (name, source, codes) => {
    const a = await app(`builder-let-${name.replace(/\W+/g, "-")}`, `${HEAD}${source}\n`);
    expect((await compare(a, [{ fn: "q", kind: "query" }])).q).toEqual({ original: RIGHT, converted: ASYNC });
    expect(a.r.findings.filter((f) => f.severity === "manual").map((f) => f.code)).toEqual(codes);
  }, 60_000);
  // A local component, as Convex generates it: its `_generated/server.ts` is code, not types only.
  const DESK = {
    "desk/convex.config.ts": `import { defineComponent } from "convex/server";\nexport default defineComponent("desk");\n`,
    "desk/_generated/server.ts": `import { queryGeneric, mutationGeneric, type MutationBuilder, type QueryBuilder } from "convex/server";\nexport const query: QueryBuilder<any, "public"> = queryGeneric;\nexport const mutation: MutationBuilder<any, "public"> = mutationGeneric;\n`,
    "desk/shelves.ts": `import { mutation, query } from "./_generated/server";\nimport { own } from "../b";\nexport const get = query({ args: {}, handler: async (ctx) => await ctx.db.query("shelves").collect() });\nexport const put = mutation({ args: {}, handler: async () => 1 });\nexport const mine = own({ args: {}, handler: async () => 1 });\nconst kept = { m: query };\nexport const held = kept.m({ args: {}, handler: async () => 1 });\n`,
  };
  const OWN = `export const own = customQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {} }) });\nexport const q = own({ ${ARGS}, handler: ${RUN} });\n`;
  it("says nothing of the functions of a local component, which has an item of its own", async () => {
    const { r } = await app("builder-component", `${HEAD}${OWN}`, DESK, true);
    expect(r.findings.filter((f) => f.severity === "manual").map((f) => [f.code, f.file])).toEqual([["local-component", "desk/convex.config.ts"]]);
    expect(r.outputs["b.ts"]).not.toContain("async (ctx: any) => { if (!(await");
  }, 60_000);
  it("and still says it of a builder that a converted function takes from there", async () => {
    const lib = { ...DESK, "desk/lib.ts": `import { query } from "./_generated/server";\nexport const B = { m: query };\nexport const { n } = { n: query };\nexport const alone = { m: query };\n` };
    const { r } = await app("builder-component-lib", `${HEAD}import { B, n } from "./desk/lib";\n${OWN}export const q2 = B.m({ ${ARGS}, handler: ${RUN} });\nexport const q3 = n({ ${ARGS}, handler: ${RUN} });\n`, lib, true);
    expect(r.findings.filter((f) => f.code === "unread-handler").map((f) => [f.file, f.line])).toEqual([["desk/lib.ts", 2], ["desk/lib.ts", 3]]);
  }, 60_000);
  it("says nothing of an action's", async () => {
    const a = await app("builder-action", `${HEAD}const B = { m: action };\nexport const act = B.m({ ${ARGS}, handler: ${RUN} });\n`);
    expect((await compare(a, [{ fn: "act", kind: "action" }])).act).toEqual({ original: RIGHT, converted: RIGHT });
    expect(said(a.r)).toEqual([]);
  }, 60_000);
});

describe("ember migrate convex: `SessionIdArg` of convex-helpers, whose validators are Convex's", () => {
  const ALL = `import * as sess from "convex-helpers/server/sessions";\n`;
  const own = (args: string, more = "") => `const own = customQuery(query, { args: ${args}, input: async (ctx, { sessionId }: any) => { ${more} return { ctx: { s: sessionId }, args: {} }; } });\nexport const read = own({ args: {}, handler: async (ctx: any) => ctx.s });`;
  it.each<[string, string, written: string, refuses?: true]>([
    ["spread by a builder", own("{ ...SessionIdArg }"), "args: { sessionId: v.string() }"],
    ["spread by a builder, beside another", own("{ n: v.optional(v.number()), ...SessionIdArg }"), "args: { n: v.optional(v.number()), sessionId: v.string() }"],
    ["the whole of a builder's", own("SessionIdArg"), "args: { sessionId: v.string() }"],
    ["spread by a builder that is refused", own("{ ...SessionIdArg }", "for (const x of [ctx]) void x;"), "args: { sessionId: v.string() }", true],
    ["spread by a function", `export const read = query({ args: { ...SessionIdArg }, handler: async (_ctx, a) => a.sessionId });`, "args: { sessionId: v.string() }"],
    ["the whole of a function's", `export const read = query({ args: SessionIdArg, handler: async (_ctx, a) => a.sessionId });`, "args: { sessionId: v.string() }"],
    // By its module: the import goes with it.
    ["of the module, spread by a builder", `${ALL}${own("{ ...sess.SessionIdArg }")}`, "args: { sessionId: v.string() }"],
    ["of the module, the whole of a builder's", `${ALL}${own("sess.SessionIdArg")}`, "args: { sessionId: v.string() }"],
    ["of the module, spread by a function", `${ALL}export const read = query({ args: { ...sess.SessionIdArg }, handler: async (_ctx, a) => a.sessionId });`, "args: { sessionId: v.string() }"],
    // (Beside another of its name: the last one counts, as it did.)
    ["over one of its name", `export const read = query({ args: { sessionId: v.number(), ...SessionIdArg }, handler: async (_ctx, a) => a.sessionId });`, "args: { sessionId: v.number(), ...{ sessionId: v.string() } }"],
    ["under one of its name", `export const read = query({ args: { ...SessionIdArg, sessionId: v.optional(v.string()) }, handler: async (_ctx, a) => a.sessionId });`, "args: { ...{ sessionId: v.string() }, sessionId: v.optional(v.string()) }"],
    ["in a constant", `const base = { ...SessionIdArg };\nexport const read = query({ args: base, handler: async (_ctx, a) => a.sessionId });`, "const base = { sessionId: v.string() };"],
  ])("%s", async (name, source, written, refuses) => {
    const a = await app(`session-${name.replace(/\W+/g, "-")}`, `${HEAD}${source}\n`);
    const code = a.text.replace(/^\/\/.*$/gm, "");
    expect(code).toContain(written);
    expect(code).not.toContain("convex-helpers");
    expect(a.r.findings.filter((f) => f.severity === "manual" && f.message.includes("SessionIdArg"))).toEqual([]);
    const { read } = await compare(a, [{ fn: "read", kind: "query", args: { sessionId: "s", id: undefined } }]);
    expect(read!.original).toEqual([{ value: "s" }, { value: "s" }]);
    expect(read!.converted).toEqual(refuses ? [REFUSED, REFUSED] : read!.original);
  }, 60_000);
  it.each<[string, string, left: string, item: string]>([
    ["exported again", `export { SessionIdArg };\n${own("{ ...SessionIdArg }")}`, 'import { SessionIdArg } from "convex-helpers/server/sessions";', "SessionIdArg"],
    ["exported again by another name", `export { SessionIdArg as arg };\n${own("{ ...SessionIdArg }")}`, 'import { SessionIdArg } from "convex-helpers/server/sessions";', "SessionIdArg"],
    ["its module, exported again", `${ALL}export { sess };\n${own("{ ...sess.SessionIdArg }")}`, ALL.trim(), "sess"],
  ])("keeps its import, and says it: %s", async (name, source, left, item) => {
    const { r } = await app(`session-again-${name.replace(/\W+/g, "-")}`, `${HEAD}${source}\n`, {}, true);
    expect(r.outputs["b.ts"]).toContain(left);
    expect(r.outputs["b.ts"]).toContain("args: { sessionId: v.string() }");
    expect(r.findings.filter((f) => f.severity === "manual" && f.code === "convex-helpers").map((f) => /`(.*?)`/.exec(f.message)![1])).toContain(item);
  }, 60_000);
  it("says what else a module of convex-helpers is used for, and keeps its import", async () => {
    const { r } = await app("session-module", `${HEAD}${ALL}const ids: sess.SessionId[] = [];\nexport const n = [ids.length, sess.vSessionId, sess.vSessionId];\nexport const read = query({ args: { ...sess.SessionIdArg }, handler: async (_ctx, a) => a.sessionId });\n`, {}, true);
    expect(r.outputs["b.ts"]).toContain(ALL);
    expect(r.outputs["b.ts"]).toContain("args: { sessionId: v.string() }");
    expect(r.findings.filter((f) => f.code === "convex-helpers" && f.message.includes("sess.")).map((f) => [f.severity, /`(.*?)`/.exec(f.message)![1]])).toEqual([["manual", "sess.SessionId"], ["manual", "sess.vSessionId"]]);
  }, 60_000);
});
