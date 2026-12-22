// The function builders of `ember migrate convex` (#240, docs/design/txn-state.md §2): a builder converts whole, or
// becomes one that refuses every call. The converted code runs here: each function behaves as the original or throws, and
// a permission check is never lost.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { anyApi, mutationGeneric, notMigrated, seededRandom, type GenericShards, type GenericTables, type SchemaDefinition } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { afterAll, describe, expect, it, vi } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { loadProject } from "../src/config.ts";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { notMigratedWarning } from "../src/not-migrated.ts";
import { migrateCommand } from "../src/migrate/command.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `migrate-builders-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const HEAD = `import { customAction, customCtx, customCtxAndArgs, customMutation, customQuery } from "convex-helpers/server/customFunctions";
import { v } from "convex/values";
import type { QueryCtx } from "./_generated/server";
import { action, internalMutation, mutation, query } from "./_generated/server";
`;
const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ docs: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }) });
`;

/** Converts an app of one module, `b.ts`, runs codegen on it and loads it. */
async function app(name: string, b: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, "convex"), { recursive: true });
  writeFileSync(join(dir, "convex", "schema.ts"), SCHEMA);
  writeFileSync(join(dir, "convex", "b.ts"), b);
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "builders", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
  // A stand-in for zod, which is not installed here: a validator that is not one of Ember's.
  mkdirSync(join(dir, "node_modules", "zod"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "zod", "package.json"), JSON.stringify({ name: "zod", version: "0.0.0", type: "module", main: "index.js" }));
  writeFileSync(join(dir, "node_modules", "zod", "index.js"), "export const z = { string: () => ({ _def: {}, parse: (x) => x }) };\n");
  const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  // `convex-helpers` is not installed here: what still imports it is a named customization, never called. The names stand in.
  const file = join(dir, "ember", "b.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^import \{([^}]*)\} from "convex-helpers[^"]*";$/gm, (_m, names: string) => names.split(",").map((n) => `const ${n.trim()} = (x: any) => x;`).join(" ")));
  const gen = await codegen(loadProject(dir));
  const load = async (f: string) => (await import(pathToFileURL(join(dir, "ember", f)).href)) as Record<string, unknown>;
  const t = emberTest({ schema: (await load("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>, modules: { b: await load("b.ts") } });
  const id = await t.run((ctx) => ctx.db.insert("docs", { body: "secret" }));
  return { r, gen, t, id, dir, text: readFileSync(file, "utf8") };
}
const outcome = (p: Promise<unknown>): Promise<unknown> => p.then((value) => ({ value }), (e: Error) => ({ error: /is not migrated yet/.test(e.message) ? "refused" : e.message.replace(/^.*?(denied|missing).*$/s, "$1") }));
const reasons = (r: MigrateResult, builder: string) => r.findings.find((f) => f.code === "custom-builder" && f.message.startsWith(`${builder} (`))?.message;

// Every one reads the secret document, and lets in only someone signed in.
const READ = `handler: async (ctx, { id }) => { const doc = await ctx.db.get(id); if (!doc) throw new Error("missing"); return doc.body; }`;
const SIGNED = `if (!(await ctx.auth.getUserIdentity())) throw new Error("denied");`;
/** name → [source of the builder, extra keys of the function's definition, what stops the conversion (undefined: it converts)]. */
const SHAPES: Record<string, [source: string, extra: string, stops?: RegExp]> = {
  ctxOnly: [`customQuery(query, customCtx(async (ctx) => { ${SIGNED} return { ok: true }; }))`, ""],
  ctxNothing: [`customQuery(query, customCtx(async (ctx) => { ${SIGNED} return {}; }))`, ""],
  ctxSpread: [`customQuery(query, customCtx(async (ctx) => { ${SIGNED} return { ...ctx, db: ctx.db, ok: true }; }))`, ""],
  ctxNamed: [`customQuery(query, customCtx(signedIn))`, ""],
  ctxHelper: [`customQuery(query, customCtx(async (ctx) => { const who = await signedIn(ctx); return who; }))`, ""],
  inline: [`customQuery(query, { args: {}, input: async (ctx) => { ${SIGNED} return { ctx: { ok: true }, args: {} }; } })`, ""],
  inlineConst: [`customMutation(mutation, { args: {}, input: async (ctx) => { ${SIGNED} const out = { ctx: { ok: true }, args: {} }; return out; } })`, ""],
  inlineBranches: [`customMutation(mutation, { args: {}, input: async (ctx) => { ${SIGNED} return Math.random() > 2 ? { ctx: {}, args: {} } : { ctx: { ok: true }, args: {} }; } })`, ""],
  act: [`customAction(action, { args: {}, input: async (ctx) => { ${SIGNED} return { ctx: {}, args: {} }; } })`, ""],

  wrappedDb: [`customQuery(query, customCtx(async (ctx) => ({ db: guarded(ctx) })))`, "", /replaces `ctx\.db`/],
  wrappedDbInline: [`customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: { db: guarded(ctx) }, args: {} }) })`, "", /replaces `ctx\.db`/],
  wrappedDbSpread: [`customQuery(query, customCtx(async (ctx) => ({ ...rules(ctx) })))`, "", /replaces `ctx\.db`/],
  wrappedDbLater: [`customQuery(query, customCtx(async (ctx) => { const out: { db?: unknown } = {}; out.db = guarded(ctx); return out; }))`, "", /replaces `ctx\.db`/],
  wrappedDbInPlace: [`customQuery(query, customCtx(async (ctx) => { (ctx as any).db = guarded(ctx); return ctx; }))`, "", /changes the `ctx` object/],
  wrappedDbAssign: [`customQuery(query, customCtx(async (ctx) => { Object.assign(ctx, { db: guarded(ctx) }); return {}; }))`, "", /changes the `ctx` object/],
  wrappedDbRecord: [`customQuery(query, customCtx(async (ctx) => { const out: Record<string, unknown> = {}; out.db = guarded(ctx); return out; }))`, "", /has no known type/],
  wrappedDbObject: [`customQuery(query, customCtx(async (ctx): Promise<object> => { const out: object = Object.fromEntries([["db", guarded(ctx)]]); return out; }))`, "", /has no known type/],
  wrappedDbUnion: [`customQuery(query, customCtx(async (ctx) => { const out: { db: unknown } | { open: true } = pickDb(ctx)[0]!; return out; }))`, "", /replaces `ctx\.db`/],
  wrappedDbElsewhere: [`customQuery(query, customCtx(async (ctx) => { install(ctx); return {}; }))`, "", /changes the `ctx` object/],
  wrappedDbUntyped: [`customQuery(query, customCtx(async (ctx) => { installAny(1, ctx); return {}; }))`, "", /changes the `ctx` object/],
  wrappedDbAlias: [`customQuery(query, customCtx(async (ctx) => { const c = ctx as any; c.db = guarded(ctx); return {}; }))`, "", /changes the `ctx` object/],
  wrappedDbElement: [`customQuery(query, customCtx(async (ctx) => { (ctx as any)["db"] = guarded(ctx); return {}; }))`, "", /changes the `ctx` object/],
  wrappedDbMember: [`customQuery(query, customCtx(async (ctx) => { Object.assign(ctx.db, { get: guarded({ ...ctx, db: { ...ctx.db } } as any).get }); return {}; }))`, "", /changes the `ctx` object/],
  // `customCtx` hands its function the extra keys too, as its second parameter.
  ctxExtra: [`customQuery(query, customCtx(async (ctx, extra: { role?: string } = {}) => { if (extra.role === "member") { ${SIGNED} } return {}; }))`, `role: "member",`, /second parameter/],
  ctxExtraRest: [`customQuery(query, customCtx(async (ctx, ...rest: any[]) => { if (rest[0]?.role === "member") { ${SIGNED} } return {}; }))`, `role: "member",`, /second parameter/],
  ctxExtraNamed: [`customQuery(query, customCtx(byRole))`, `role: "member",`, /second parameter/],
  extraDefault: [`customMutation(mutation, { args: {}, input: async (ctx, _args, extra: { role?: string } = {}) => { if (extra.role === "member") { ${SIGNED} } return { ctx: {}, args: {} }; } })`, `role: "member",`, /third parameter/],
  extraRest: [`customMutation(mutation, { args: {}, input: async (ctx, ...rest: any[]) => { if (rest[1]?.role === "member") { ${SIGNED} } return { ctx: {}, args: {} }; } })`, `role: "member",`, /third parameter/],
  extraArguments: [`customMutation(mutation, { args: {}, input: async function (ctx) { if (arguments[2]?.role === "member") { ${SIGNED} } return { ctx: {}, args: {} }; } })`, `role: "member",`, /third parameter/],
  onSuccess: [`customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: async () => { ${SIGNED} } }) })`, "", /`onSuccess`/],
  onSuccessLater: [`customMutation(mutation, { args: {}, input: async (ctx) => { const out: any = { ctx: {}, args: {} }; out.onSuccess = async () => { ${SIGNED} }; return out; } })`, "", /cannot be read/],
  named: [`customMutation(mutation, customization)`, "", /not written inline/],
  method: [`customQuery(query, { args: {}, async input(ctx) { ${SIGNED} return { ctx: {}, args: {} }; } })`, "", /not written inline/],
  ctxAndArgs: [`customQuery(query, customCtxAndArgs({ args: {}, input: async (ctx) => { ${SIGNED} return { ctx: {}, args: {} }; } }))`, "", /not written inline/],
  waits: [`customQuery(query, customCtx(async (ctx) => { await fetch("https://example.com"); ${SIGNED} return {}; }))`, "", /stays async/],
  actExtra: [`customAction(action, { args: {}, input: async (ctx, _args, extra: { role?: string } = {}) => { if (extra.role === "member") { ${SIGNED} } return { ctx: {}, args: {} }; } })`, `role: "member",`, /third parameter/],
  // What the handler checks is what the builder put in its place.
  wrappedAuth: [`customQuery(query, customCtx(async (ctx) => ({ auth: { getUserIdentity: async () => ctx.auth.getUserIdentity() } })))`, "", /replaces `ctx\.auth`/],
  // Built on one that is refused.
  onRefused: [`customQuery(wrappedDb, customCtx(async () => ({ more: 1 })))`, ""],
};
const HELPERS = `const signedIn = async (ctx: QueryCtx) => { ${SIGNED} return { ok: true }; };
const guarded = (ctx: QueryCtx) => ({ ...ctx.db, get: async (id: any) => ((await ctx.auth.getUserIdentity()) ? await ctx.db.get(id) : null) });
const rules = (ctx: QueryCtx) => ({ db: guarded(ctx) });
const pickDb = (ctx: QueryCtx): Array<{ db: unknown } | { open: true }> => [{ db: guarded(ctx) }];
const install = (ctx: QueryCtx) => { (ctx as any).db = guarded({ ...ctx } as QueryCtx); };
const installAny = (_n: number, c: any) => { c.db = guarded({ ...c }); };
const byRole = async (ctx: QueryCtx, extra?: { role?: string }) => { if (extra?.role === "member") { ${SIGNED} } return {}; };
const customization = { args: {}, input: async (ctx: QueryCtx) => { ${SIGNED} return { ctx: {}, args: {} }; } };
`;
const typeOf = (source: string) => (source.startsWith("customAction") ? "action" : source.startsWith("customMutation") ? "mutation" : "query");
const refuses = (name: string) => !!SHAPES[name]![2] || name === "onRefused";

describe("ember migrate convex: builders convert whole or refuse every call", () => {
  it("every shape: nobody who is not signed in gets in, and a converted builder lets the others in", async () => {
    const handler = (name: string) => (name === "wrappedAuth" ? `handler: async (ctx, { id }) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return (await ctx.db.get(id))!.body; }` : name.startsWith("act") ? `handler: async () => "secret"` : READ);
    const { r, gen, t, id, dir, text } = await app(
      "shapes",
      `${HEAD}${HELPERS}${Object.entries(SHAPES).map(([name, [source, extra]]) => `export const ${name} = ${source};\nexport const ${name}Fn = ${name}({ ${extra} args: { id: v.id("docs") }, ${handler(name)} });`).join("\n")}\n`,
    );
    const call = (as: typeof t, name: string) => outcome((as[typeOf(SHAPES[name]![0])] as typeof t.query)((anyApi as any).b[`${name}Fn`], { id }));
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const name of Object.keys(SHAPES)) {
      got[name] = [await call(t, name), await call(t.withIdentity({ subject: "ana" }), name)];
      want[name] = refuses(name) ? [{ error: "refused" }, { error: "refused" }] : [{ error: "denied" }, { value: "secret" }];
    }
    expect(got).toEqual(want);

    // Each refusal says what stops it and what is behind it; nothing else is reported as refused.
    for (const [name, [, , stops]] of Object.entries(SHAPES)) {
      if (stops) expect(reasons(r, name), name).toMatch(stops);
      else expect(reasons(r, name), name).toBeUndefined();
    }
    expect(reasons(r, "named")).toContain("The function built with it: b.ts:namedFn.");
    expect(reasons(r, "wrappedDb")).toContain("The 2 functions built with it: b.ts:wrappedDbFn, b.ts:onRefusedFn.");
    const stopped = Object.values(SHAPES).filter((s) => s[2]).length;
    expect(r.refused).toHaveLength(stopped);
    expect(r.report).toContain(`| **Refuse every call** | ${stopped} function builders not converted, ${stopped + 1} functions built with them |`);
    // The original is kept in a comment.
    expect(text).toMatch(/\/\/ TODO\(ember-migrate\): onSuccess refuses every call until it is ported: .*It was:\n\/\/ {3}customMutation\(mutation, /);
    // Codegen goes on, with one warning that has both numbers.
    const warned = gen.warnings.filter((w) => /not migrated yet/.test(w));
    expect(warned).toEqual([expect.stringContaining(`${stopped} function builders are not migrated yet, so the ${stopped + 1} functions built with them refuse every call: wrappedDb (2), `)]);
    // With --strict too: a warning, not an error.
    const strict = await codegen(loadProject(dir), { strict: true });
    expect([strict.warnings, strict.errors].map((x) => x.filter((w) => /not migrated yet/.test(w)).length)).toEqual([1, 0]);
  }, 60_000);

  it("keeps the arguments and the ctx types of a refused builder, and validators of zod do not stop codegen", async () => {
    const { gen, t, text } = await app(
      "types",
      `${HEAD.replace("customCtx,", "customCtx, zCustomQuery,")}import { z } from "zod";
export const withOrg = customMutation(mutation, {
  args: { org: v.string(), doc: v.id("docs") },
  input: async (ctx, { org }: { org: string }) => ({ ctx: { org, tags: ["a"], at: new Date(0) }, args: { org } }),
});
export const add = withOrg({ args: { n: v.number() }, handler: async (ctx, { n }) => ctx.org + ctx.tags.length + n });
export const zod = zCustomQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {} }) });
export const list = zod({ args: { x: z.string(), id: v.id("docs") }, handler: async () => 1 });
`,
    );
    expect(text).toContain('mutation.use({ args: { org: v.string(), doc: v.id("docs") }, handler: notMigrated<{ org: string; tags: string[]; at: Date }>("withOrg") });');
    const of = (name: string) => gen.manifest.functions.find((f) => f.name === `b:${name}`)!;
    expect(Object.keys(of("add").args!.fields).sort()).toEqual(["doc", "n", "org"]);
    expect(Object.keys(of("list").args!.fields)).toEqual(["id"]);
    expect(await outcome(t.query((anyApi as any).b.list, {}))).not.toHaveProperty("value");
  }, 60_000);

  it("random builders: as the original, or refused", async () => {
    const rnd = seededRandom(240);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    type B = { name: string; kind: "Query" | "Mutation"; converts: boolean; who: boolean; audit: boolean };
    const built: B[] = [];
    let source = `${HEAD}${HELPERS}`;
    for (let i = 0; i < 160; i++) {
      const kind = pick(["Query", "Mutation"] as const);
      const form = pick(["ctx", "ctx", "inline", "inline", "inline", "named", "method", "ctxAndArgs"] as const);
      const guard = pick(["check", "check", "helper", "db", "extra"] as const);
      const ret = pick(["literal", "const", "branch"] as const);
      const audit = form !== "ctx" && kind === "Mutation" && rnd() < 0.25;
      const moreArgs = form !== "ctx" && rnd() < 0.2;
      const who = rnd() < 0.5;
      // Built on an earlier one of its kind, or on the raw builder.
      const earlier = built.filter((b) => b.kind === kind && !b.audit);
      const base = earlier.length && rnd() < 0.25 ? pick(earlier) : undefined;
      const check = guard === "check" ? SIGNED : guard === "helper" ? "await signedIn(ctx);" : guard === "extra" ? `if (extra.role === "member") { ${SIGNED} }` : "";
      const added = `{ ${[...(who ? [`who: (await ctx.auth.getUserIdentity())?.subject`] : []), ...(guard === "db" ? ["db: guarded(ctx)"] : [])].join(", ")} }`;
      const whole = form === "ctx" ? added : `{ ctx: ${added}, args: ${moreArgs ? "{ more: 1 }" : "{}"}${audit ? `, onSuccess: async () => { await ctx.db.insert("audit", { by: "b${i}" }); }` : ""} }`;
      const body = ret === "const" ? `const out = ${whole}; return out;` : ret === "branch" ? `return id0 ? ${whole} : ${whole};` : `return ${whole};`;
      const params = `ctx: any${form === "ctx" ? "" : ", _args: any"}${guard === "extra" ? ", extra: { role?: string } = {}" : ""}`;
      const fn = `async (${params}) => { const id0 = 1; ${check} ${body} }`;
      const object = `{ args: {}, input: ${fn} }`;
      const custom = form === "ctx" ? `customCtx(${fn})` : form === "inline" ? object : form === "named" ? `named${i}` : form === "method" ? `{ args: {}, async input(${params}) { const id0 = 1; ${check} ${body} } }` : `customCtxAndArgs(${object})`;
      if (form === "named") source += `const named${i} = ${object};\n`;
      source += `export const b${i} = custom${kind}(${base?.name ?? kind.toLowerCase()}, ${custom});\n`;
      source += `export const f${i} = b${i}({ ${guard === "extra" ? `role: "member", ` : ""}args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => { const doc = await ctx.db.get(id); if (!doc) throw new Error("missing"); return doc.body + (${who || base?.who ? "ctx.who" : `""`}); } });\n`;
      built.push({ name: `b${i}`, kind, who: who || !!base?.who, audit: audit || !!base?.audit, converts: (form === "ctx" || form === "inline") && (guard === "check" || guard === "helper") && !audit && !moreArgs && (base?.converts ?? true) });
    }
    const { t, id } = await app("random", source);
    const ana = t.withIdentity({ subject: "ana" });
    const wrong: unknown[] = [];
    for (const [i, b] of built.entries()) {
      const call = (as: typeof t) => outcome((as[b.kind.toLowerCase() as "query"] as typeof t.query)((anyApi as any).b[`f${i}`], { id }));
      const [anonymous, signed] = [await call(t), await call(ana)];
      const want = b.converts ? [{ error: "denied" }, { value: `secret${b.who ? "ana" : ""}` }] : [{ error: "refused" }, { error: "refused" }];
      if (JSON.stringify([anonymous, signed]) !== JSON.stringify(want)) wrong.push({ b, anonymous, signed });
    }
    expect(wrong).toEqual([]);
    // Both kinds are well represented.
    const converted = built.filter((b) => b.converts).length;
    expect(converted).toBeGreaterThan(25);
    expect(built.length - converted).toBeGreaterThan(50);
  }, 120_000);

  it("what the dropped customization alone used goes with it, and what is kept is still converted", async () => {
    const { r, text } = await app(
      "cleanup",
      `${HEAD}export const org = customMutation(mutation, { args: { doc: v.id("docs") }, input: async (ctx, { doc }) => { const d = await ctx.db.get(doc); return { ctx: { d }, args: {}, onSuccess: async () => { await fetch("https://example.com"); } }; } });
export const set = org({ args: {}, handler: async (ctx, { doc }) => { await ctx.db.patch(doc, { body: "x" }); } });
`,
    );
    // No import of convex-helpers, and no item about the `fetch` that only the comment has.
    expect(text).not.toMatch(/^import .*convex-helpers/m);
    expect(r.findings.filter((f) => f.file.endsWith("b.ts")).map((f) => f.code)).toEqual(["custom-builder"]);
    expect(text).toContain("handler: (ctx, { doc }) => { ctx.db.patch(doc");
    expect(text).toMatch(/^\/\/ .*await fetch\(/m);
  }, 60_000);

  it("`--check` prints how many refuse, and the functions behind them", async () => {
    const dir = join(root, "check");
    mkdirSync(join(dir, "convex"), { recursive: true });
    writeFileSync(join(dir, "convex", "a.ts"), `${HEAD}export const m = customMutation(mutation, later);\nexport const n = customMutation(m, customCtx(async () => ({ x: 1 })));\nexport const one = m({ args: {}, handler: async () => null });\nexport const two = n({ args: {}, handler: async () => null });\n`);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(await migrateCommand(["convex", "--dry-run", "--check", "--report", "r.md"])).toBe(1);
      expect(said.mock.calls.map((c) => String(c[0]))).toContain("migrate convex --check: 1 function builder(s) not converted; the 2 function(s) built with them refuse every call");
    } finally {
      process.chdir(cwd);
      said.mockRestore();
    }
  });
});

describe("the warning of codegen, dev and deploy", () => {
  const stub = (name: string) => mutationGeneric.use(notMigrated(name));
  const fn = (b: ReturnType<typeof stub>) => b({ handler: () => null });

  it("counts builders and functions once each, the most used first; none, no warning", () => {
    const [a, b, other] = [stub("orgMutation"), stub("adminMutation"), stub("orgMutation")];
    const shared = fn(a);
    expect(notMigratedWarning({ x: { ok: mutationGeneric({ handler: () => null }), n: 1, nothing: null } })).toBeUndefined();
    // Two modules with a builder of one name each: two builders. A function exported twice: one.
    expect(notMigratedWarning({ x: { shared, two: fn(a), b: fn(b) }, y: { again: shared, other: fn(other) } })).toMatch(/^3 function builders are not migrated yet, so the 4 functions built with them refuse every call: orgMutation \(2\), adminMutation \(1\), orgMutation \(1\)\. /);
    expect(notMigratedWarning({ x: { shared } })).toMatch(/^1 function builder is not migrated yet, so the 1 function built with it refuses every call: orgMutation \(1\)\. /);
  });
});
