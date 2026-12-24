// A call is read by what it calls, however that is written: `(ctx.db.get)(id)`, `ctx.db.get!(id)`, `(ctx.db.get as any)(id)`
// and `ctx.db.get?.(id)` convert as `ctx.db.get(id)` does, with the same items.

import ts from "typescript";
import { expect, it } from "vitest";
import { app, compare, HEAD } from "./migrate-app.ts";

const fn = (kind: string, body: string) => `export const f = ${kind}({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${body} } });\n`;
const NEED = `const need = async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return {}; };\n`;
const ANY = `declare const other: any;\n`;
const TRIGGERS = `const triggers = new Triggers<any>();\n`;
const COUNT = `({ args: {}, handler: async (ctx) => (await ctx.db.query("docs").collect()).length });\n`;

/** One call each; between `«` and `»`: what is called. */
const CALLS: Record<string, string> = {
  get: fn("query", `const d = await «ctx.db.get»(id); return d?.body;`),
  getThen: fn("query", `return await «ctx.db.get(id).then»((d) => d?.body);`),
  getAll: fn("query", `const [a, b] = await «Promise.all»([ctx.db.get(id), ctx.db.get(id)]); return [a, b];`),
  table: fn("query", `const d = await «ctx.db.query»("docs").collect(); return d.length;`),
  collect: fn("query", `const d = await «ctx.db.query("docs").collect»(); return d.length;`),
  take: fn("query", `const d = await «ctx.db.query("docs").order("desc").take»(2); return d.length;`),
  normalizeId: fn("query", `return «ctx.db.normalizeId»("docs", id);`),
  insert: fn("mutation", `return await «ctx.db.insert»("docs", { body: "a" });`),
  patch: fn("mutation", `await «ctx.db.patch»(id, { body: "a" }); return 1;`),
  runQuery: ANY + fn("action", `return await «ctx.runQuery»(other.b.g, { id });`),
  runQueryInQuery: ANY + fn("query", `return await «ctx.runQuery»(other.b.g, { id });`),
  runMutation: ANY + fn("mutation", `return await «ctx.runMutation»(other.b.g, { id });`),
  runAfter: ANY + fn("mutation", `await «ctx.scheduler.runAfter»(0, other.b.g, { id }); return 1;`),
  cancel: ANY + fn("mutation", `await «ctx.scheduler.cancel»(other.job); return 1;`),
  getUrl: fn("query", `return await «ctx.storage.getUrl»("a" as Id<"_storage">);`),
  deleteFile: fn("mutation", `await «ctx.storage.delete»("a" as Id<"_storage">); return 1;`),
  identity: fn("query", `const who = await «ctx.auth.getUserIdentity»(); return who?.email;`),
  helper: `const whoIs = async (ctx: QueryCtx) => await ctx.auth.getUserIdentity();\n` + fn("query", `const who = await «whoIs»(ctx); return who?.email;`),
  query: `export const f = «query»${COUNT}`,
  customQuery: `${NEED}const b = «customQuery»(query, customCtx(need));\nexport const f = b${COUNT}`,
  customCtx: `${NEED}const b = customQuery(query, «customCtx»(need));\nexport const f = b${COUNT}`,
  customCtxAndArgs: `${NEED}const b = customQuery(query, «customCtxAndArgs»({ args: {}, input: async (ctx) => { await need(ctx); return { ctx: {}, args: {} }; } }));\nexport const f = b${COUNT}`,
  built: `${NEED}const b = customQuery(query, customCtx(need));\nexport const f = «b»${COUNT}`,
  wrapDB: `${TRIGGERS}const b = customMutation(mutation, customCtx(async (ctx) => «triggers.wrapDB»(ctx)));\nexport const f = b${COUNT}`,
  register: `${TRIGGERS}«triggers.register»("docs", async (ctx, change) => { await ctx.db.insert("audit", { by: "x" }); });\nconst b = customMutation(mutation, customCtx(triggers.wrapDB));\nexport const f = b${COUNT}`,
  // (Kept for a caller that is not seen.)
  push: `const checks: any[] = [];\n«checks.push»(async (ctx: QueryCtx) => (await ctx.auth.getUserIdentity())?.email);\n` + fn("query", `return checks.length;`),
};
const FORMS: Record<string, (callee: string) => string> = {
  plain: (x) => x,
  parens: (x) => `(${x})`,
  nonNull: (x) => `${x}!`,
  asAny: (x) => `(${x} as any)`,
  all: (x) => `((${x})! as any)!`,
  optional: (x) => `${x}?.`,
};
/** Those said once for the app, of the first place. */
const ONCE = ["identity-claims", "trigger-builder"];
/** The code as a tree, without what the forms write: parentheses, `!`, `as any` and `?.`. Then its comments. */
const bare = (code: string): string => {
  const sf = ts.createSourceFile("a.ts", code, ts.ScriptTarget.Latest, true);
  const tree = (n: ts.Node): string => {
    while (ts.isParenthesizedExpression(n) || (ts.isAsExpression(n) && n.type.kind === ts.SyntaxKind.AnyKeyword) || ts.isNonNullExpression(n)) n = n.expression;
    const parts: string[] = [];
    ts.forEachChild(n, (x) => void (x.kind === ts.SyntaxKind.QuestionDotToken || parts.push(tree(x))));
    return parts.length ? `${ts.SyntaxKind[n.kind]}(${parts.join(", ")})` : n.getText(sf);
  };
  const comments = new Set<string>();
  const visit = (n: ts.Node): void => {
    for (const c of [...(ts.getLeadingCommentRanges(code, n.pos) ?? []), ...(ts.getTrailingCommentRanges(code, n.end) ?? [])]) comments.add(code.slice(c.pos, c.end));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [tree(sf), ...comments].join("\n");
};

it("a call converts the same in every form it can be written in", async () => {
  const files: Record<string, string> = {};
  for (const [call, text] of Object.entries(CALLS)) for (const [form, write] of Object.entries(FORMS)) files[`${call}_${form}.ts`] = HEAD + text.replace(/«(.*)»/s, (_, x: string) => write(x));
  const { r } = await app("call-forms", `export const nothing = 1;\n`, files, true);
  const of = (call: string, form: string) => {
    const file = `${call}_${form}.ts`;
    const items = r.findings.filter((f) => f.file === file && !ONCE.includes(f.code));
    return { code: bare(r.outputs[file]!.replace(/^(import|\/\/).*\n/gm, "")), items: items.map((f) => `${f.severity} ${f.code}`).sort() };
  };
  expect(ONCE.map((code) => r.findings.filter((f) => f.code === code).length)).toEqual([1, 1]);
  const differ: unknown[] = [];
  for (const call of Object.keys(CALLS)) for (const form of Object.keys(FORMS)) if (JSON.stringify(of(call, form)) !== JSON.stringify(of(call, "plain"))) differ.push({ [`${call}_${form}`]: of(call, form), plain: of(call, "plain") });
  expect(differ).toEqual([]);
}, 60_000);

/** An object of the app's that is called `Promise`, and refuses what is empty: its calls are not the language's. */
const OWN_PROMISE = `const Promise = { all: async (xs: any[]) => { for (const x of xs) if (!(await x)) throw new Error("denied"); return xs; }, resolve: async (x: any) => { if (!(await x)) throw new Error("denied"); return x; } };`;
it.each([
  ["of the file", `${OWN_PROMISE}\n`, {}],
  ["of another file", "", { "lib.ts": `export ${OWN_PROMISE}\n` }],
])("a `Promise` of the app, %s, is not the language's", async (where, pre, files) => {
  const isIn = `const isIn = async (ctx: QueryCtx) => !!(await ctx.auth.getUserIdentity());\n`;
  const uses = { all: "await Promise.all([isIn(ctx)]);", resolve: "await Promise.resolve(isIn(ctx));", then: "await Promise.resolve(isIn(ctx)).then((x: any) => x);" };
  const fns = Object.entries(uses).map(([k, use]) => `export const ${k}Fn = query({ args: { id: v.id("docs") }, handler: async (ctx) => { ${use} return "secret"; } });\n`).join("");
  const a = await app(`own-promise-${where.replace(/ /g, "-")}`, `${HEAD}${pre ? "" : `import { Promise } from "./lib";\n`}${pre}${isIn}${fns}`, files);
  const out = await compare(a, Object.keys(uses).map((k) => ({ fn: `${k}Fn`, kind: "query" as const })));
  for (const k of Object.keys(uses)) expect(out[`${k}Fn`]!.original, k).toEqual([{ error: "denied" }, { value: "secret" }]);
  // (They stay `async`, each with its item: refused for everyone.)
  for (const k of Object.keys(uses)) expect(out[`${k}Fn`]!.converted[0], a.text).toEqual({ error: expect.stringMatching(/denied|returned a Promise/) });
  expect(a.r.findings.filter((f) => f.code === "async-handler" && f.severity === "manual")).toHaveLength(3);
}, 60_000);

it("a helper for both kinds of `ctx`, by the type of the constant it is in, has its copy named in the report", async () => {
  const text = `${HEAD}type Check = (ctx: QueryCtx | ActionCtx, by: string) => Promise<string>;
export const who: Check = async (ctx, by) => { const x = await ctx.auth.getUserIdentity(); if (!x) throw new Error("denied"); return by; };
export const readFn = query({ args: { id: v.id("docs") }, handler: async (ctx) => await who(ctx, "a") });
export const actFn = action({ args: {}, handler: async (ctx) => await who(ctx, "b") });\n`;
  const a = await app("both-by-type", text, {}, true);
  expect(a.r.notConverted).toEqual([]);
  expect(a.r.findings.filter((f) => f.code === "sync-twin").map((f) => f.message)).toEqual([expect.stringContaining("who takes a ctx of queries/mutations and of actions (`ctx`): `whoSync`")]);
});
