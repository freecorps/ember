// The function builders of `ember migrate convex` (#240, docs/design/txn-state.md §2): a builder converts whole, or
// becomes one that refuses every call. Each app here runs twice, for someone signed in and for nobody: as it was written,
// under the real `convex` and `convex-helpers` (convex-oracle.ts), and converted, in Ember's engine. A converted function
// that refuses is always right; any other difference is a hole.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { anyApi, defineApp, defineComponent, mutationGeneric, notMigrated, seededRandom, type GenericShards, type GenericTables, type SchemaDefinition, type TriggersDefinition } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { afterAll, describe, expect, it, vi } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { loadProject } from "../src/config.ts";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { notMigratedWarning } from "../src/not-migrated.ts";
import { migrateCommand } from "../src/migrate/command.ts";
import { convexGenerated, oracle } from "./convex-oracle.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `migrate-builders-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const HEAD = `import { customAction, customCtx, customCtxAndArgs, customMutation, customQuery } from "convex-helpers/server/customFunctions";
import { SessionIdArg } from "convex-helpers/server/sessions";
import { Triggers } from "convex-helpers/server/triggers";
import { v } from "convex/values";
import type { Auth } from "convex/server";
import { secured } from "guards";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import { action, internalQuery, mutation, query } from "./_generated/server";
`;
/** Packages the codemod does not convert. `secured(ctx)`: convex-helpers' own row-level security, asynchronous. */
const PACKAGES: Record<string, string> = {
  "guards/index.js": `import { wrapDatabaseReader } from "convex-helpers/server/rowLevelSecurity";
export const secured = (ctx) => wrapDatabaseReader(ctx, ctx.db, { docs: { read: async (c) => (await c.auth.getUserIdentity()) !== null } });\n`,
  "guards/index.d.ts": "export declare function secured<C extends { db: unknown }>(ctx: C): C[\"db\"];\n",
  // A validator that is not one of Ember's (zod is not installed here).
  "zod/index.js": "export const z = { string: () => ({ _def: {}, parse: (x) => x }) };\n",
};
const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ docs: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }) });
`;

/** Converts an app of one module of functions, `b.ts` (and others it imports), runs codegen on it and loads it. */
async function app(name: string, b: string, files: Record<string, string> = {}) {
  const dir = join(root, name);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write("convex/schema.ts", SCHEMA);
  write("convex/b.ts", b);
  for (const [path, text] of Object.entries(files)) write(`convex/${path}`, text);
  write("ember.json", JSON.stringify({ project: "builders", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
  for (const [path, text] of Object.entries(PACKAGES)) write(`node_modules/${path}`, text);
  for (const p of ["guards", "zod"]) write(`node_modules/${p}/package.json`, JSON.stringify({ name: p, version: "0.0.0", type: "module", main: "index.js", ...(p === "guards" ? { types: "index.d.ts" } : {}) }));
  convexGenerated(dir);
  const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  const gen = await codegen(loadProject(dir));
  const load = async (f: string) => (await import(pathToFileURL(join(dir, "ember", f)).href)) as Record<string, unknown>;
  const triggers = r.files.some((f) => f.file === "triggers.ts") ? ((await load("triggers.ts")).default as TriggersDefinition) : undefined;
  const b2 = await load("b.ts");
  const t = emberTest({ schema: (await load("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>, modules: { b: b2 }, ...(triggers ? { triggers } : {}) });
  /** Whether a function is of a builder that refuses. */
  const refuses = (fn: string) => typeof (b2[fn] as { notMigrated?: string } | undefined)?.notMigrated === "string";
  return { r, gen, t, dir, refuses, text: readFileSync(join(dir, "ember", "b.ts"), "utf8") };
}
type App = Awaited<ReturnType<typeof app>>;
type Outcome = { value: unknown } | { error: string };
const REFUSED: Outcome = { error: "refused" };
const outcome = async (run: () => Promise<unknown>): Promise<Outcome> => {
  try {
    return { value: JSON.parse(JSON.stringify((await run()) ?? null, (k, x: unknown) => (k === "_id" || k === "_creationTime" ? undefined : x))) as unknown };
  } catch (e) {
    const { message } = e as Error;
    return /is not migrated yet/.test(message) ? REFUSED : { error: /denied|missing/.exec(message)?.[0] ?? `threw: ${message}` };
  }
};
const reasons = (r: MigrateResult, builder: string) => r.findings.find((f) => f.code === "custom-builder" && f.message.startsWith(`${builder} (`))?.message;

interface Call {
  fn: string;
  kind: "query" | "mutation" | "action";
  args?: Record<string, unknown>;
}
/** Makes each call on the original and on the converted app, as nobody and as ana: what each answered, and wrote. */
async function compare(a: App, calls: readonly Call[]) {
  const original = await oracle(a.dir);
  const strip = (rows: Record<string, Array<Record<string, unknown>>>) => Object.fromEntries(Object.entries(rows).map(([t, xs]) => [t, xs.map(({ _id, _creationTime, ...x }) => x)]));
  const out: Record<string, { original: Outcome[]; converted: Outcome[]; wrote?: unknown }> = {};
  for (const c of calls) {
    const got = (out[c.fn] = { original: [] as Outcome[], converted: [] as Outcome[] }) as (typeof out)[string];
    for (const subject of [undefined, "ana"]) {
      const was = original.reset();
      // (As ana: a trigger may check who writes.)
      const id = await a.t.withIdentity({ subject: "ana" }).run((ctx) => {
        const empty = (table: string) => (ctx.db.query(table as never).collect() as Array<{ _id: never }>).forEach((row) => ctx.db.delete(row._id));
        empty("docs");
        const made = ctx.db.insert("docs" as never, { body: "secret" } as never);
        empty("audit");
        return made;
      });
      const as = subject ? a.t.withIdentity({ subject }) : a.t;
      got.original.push(await outcome(() => original.call(c.fn, { id: was, ...c.args }, subject)));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const converted = await outcome(() => (as[c.kind] as (f: unknown, args: unknown) => Promise<unknown>)((anyApi as any).b[c.fn], { id, ...c.args }));
      // (The arguments a customization declares elsewhere are not the refused builder's: a call with them fails on them.)
      const refused = converted === REFUSED || ("error" in converted && a.refuses(c.fn));
      got.converted.push(refused ? REFUSED : converted);
      if (refused || c.kind !== "mutation") continue;
      const rows = await a.t.run((ctx) => Object.fromEntries(["docs", "audit"].map((table) => [table, ctx.db.query(table as never).collect()])));
      const [want, have] = [strip(original.rows() as never), strip(rows as never)];
      if (JSON.stringify(want) !== JSON.stringify(have)) got.wrote = { want, have };
    }
  }
  return out;
}
/** The calls whose answer, or writes, are neither the original's nor a refusal. */
const holes = (out: Awaited<ReturnType<typeof compare>>) =>
  Object.fromEntries(Object.entries(out).filter(([, x]) => x.wrote || x.converted.some((c, i) => c !== REFUSED && JSON.stringify(c) !== JSON.stringify(x.original[i]))));

const SIGNED = `if (!(await ctx.auth.getUserIdentity())) throw new Error("denied");`;
interface Shape {
  /** The builder. */
  is: string;
  /** What stops the conversion (undefined: it converts). */
  stops?: RegExp;
  /** What each definition has besides `args` and `handler`. */
  extra?: string;
  /** More arguments of the function, and what the caller sends for them. */
  args?: string;
  sent?: Record<string, unknown>;
  handler?: string;
  /** Statements before it. */
  pre?: string;
}
// Every handler reads the secret document (an action has no `db`): where nothing checks who calls, anyone gets it.
const READ = `async (ctx: any, { id }: any) => { const doc = await ctx.db.get(id); if (!doc) throw new Error("missing"); return [doc.body, ctx.who ?? null, ctx.role ?? null]; }`;
/** (A function of a builder that a function returns is not made synchronous: this one needs nothing.) */
const LIST = `(ctx: any) => ctx.db.query("docs").collect()`;
const ACT = `async (ctx: any) => ["secret", ctx.who ?? null]`;
const WHO = `who: (await ctx.auth.getUserIdentity())?.subject`;
const BY_WHO = `async (ctx: any, { id }: any) => { if (!ctx.who) throw new Error("denied"); return (await ctx.db.get(id))!.body; }`;
const ctxOf = (body: string, params = "ctx") => `customQuery(query, customCtx(async (${params}) => { ${body} }))`;
const inputOf = (body: string, params = "ctx", args = "{}") => `customQuery(query, { args: ${args}, input: async (${params}) => { ${body} } })`;
const role = { extra: `role: "member",` };
const byRole = (at: string) => `if (${at}?.role === "member") { ${SIGNED} }`;
const mallory = { args: `who: v.optional(v.string()),`, sent: { who: "mallory" }, handler: BY_WHO };

const SHAPES: Record<string, Shape> = {
  // What converts.
  ctxOnly: { is: ctxOf(`${SIGNED} return { role: 1 };`) },
  ctxNothing: { is: ctxOf(`${SIGNED} return {};`) },
  ctxSpread: { is: ctxOf(`${SIGNED} return { ...ctx, role: 1 };`) },
  ctxConst: { is: ctxOf(`${SIGNED} const out = { role: 1 }; return out;`) },
  ctxSpreadConst: { is: ctxOf(`${SIGNED} const out = { role: 1 }; return { ...out, more: 2 };`) },
  ctxNamed: { is: `customQuery(query, customCtx(signedIn))` },
  ctxAliased: { is: `customQuery(query, customCtx(aliased))`, pre: `const aliased = signedIn;` },
  ctxCast: { is: ctxOf(`if (!(await (ctx as any).auth.getUserIdentity())) throw new Error("denied"); return {};`) },
  ctxDestructured: { is: ctxOf(`if (!(await auth.getUserIdentity())) throw new Error("denied"); return {};`, "{ auth }") },
  ctxPassed: { is: ctxOf(`const who = await signedIn(ctx); return { role: who.role };`) },
  ctxMember: { is: ctxOf(`if (!(await identityOf(ctx.auth))) throw new Error("denied"); return {};`), pre: `const identityOf = (auth: QueryCtx["auth"]) => auth.getUserIdentity();`, stops: /what it does with `ctx`/ },
  ctxReads: { is: ctxOf(`const who = await ctx.auth.getUserIdentity(); const doc = await ctx.db.query("docs").first(); if (!who || !doc) throw new Error("denied"); return { who: who.subject, role: doc.body };`) },
  inline: { is: inputOf(`${SIGNED} return { ctx: { role: 1 }, args: {} };`) },
  inlineNoArgs: { is: `customQuery(query, { input: async (ctx) => { ${SIGNED} return { ctx: { role: 1 }, args: {} }; } })` },
  inlineConst: { is: `customMutation(mutation, { args: {}, input: async (ctx) => { ${SIGNED} const out = { ctx: { role: 1 }, args: {} }; return out; } })` },
  act: { is: `customAction(action, { args: {}, input: async (ctx) => { ${SIGNED} return { ctx: {}, args: {} }; } })` },
  actCtx: { is: `customAction(action, customCtx(async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject }; }))` },
  stacked: { is: `customQuery(ctxReads, customCtx(async (ctx: QueryCtx & { who: string; role: string }) => { if (!ctx.who.startsWith("a") || ctx.role !== "secret") throw new Error("denied"); return { role: ctx.who }; }))` },
  castBase: { is: `customQuery(query as typeof query, customCtx(signedIn))` },
  barrel: { is: `cq(query, cc(signedIn))`, pre: `import { cc, cq } from "./barrel";` },
  consumed: { is: inputOf(`${SIGNED} if (token !== "t") throw new Error("denied"); return { ctx: { role: token }, args: {} };`, "ctx, { token }", `{ token: v.string() }`), sent: { token: "t" } },
  // `input` gets the arguments it declares and no other: the function's own never reach it. Here a caller sends `who`.
  argsPassed: { is: inputOf(`return { ctx: { who: (await ctx.auth.getUserIdentity())?.subject ?? whoOf(args) }, args: {} };`, "ctx, args", `{ org: v.optional(v.string()) }`), ...mallory },
  argsOther: { is: inputOf(`return { ctx: { who: (await ctx.auth.getUserIdentity())?.subject ?? args.who }, args: {} };`, "ctx, args: any"), ...mallory },
  argsOtherPattern: { is: inputOf(`return { ctx: { who: (await ctx.auth.getUserIdentity())?.subject ?? who }, args: {} };`, "ctx, { who }: any"), ...mallory },
  argsConstant: { is: inputOf(`return { ctx: { ${WHO}, sessionId }, args: {} };`, "ctx, { sessionId }", "SessionIdArg"), ...mallory, sent: { who: "mallory", sessionId: "s" } },
  argsConstantWhole: { is: inputOf(`return { ctx: { who: (await ctx.auth.getUserIdentity())?.subject ?? whoOf(args) }, args: {} };`, "ctx, args", "SessionIdArg"), ...mallory, sent: { who: "mallory", sessionId: "s" } },

  // It replaces `ctx.db`, in every way the review of #521 found (B3), and some more.
  db: { is: ctxOf(`return { db: secured(ctx) };`), stops: /replaces `ctx\.db`/ },
  dbInline: { is: `customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: { db: secured(ctx) }, args: {} }) })`, stops: /replaces `ctx\.db`/ },
  dbSpread: { is: ctxOf(`return { ...rules(ctx) };`), stops: /object literal/ },
  dbLater: { is: ctxOf(`const out: { db?: unknown } = {}; out.db = secured(ctx); return out;`), stops: /object literal/ },
  dbInPlace: { is: ctxOf(`(ctx as any).db = secured(ctx); return ctx;`), stops: /what it does with `ctx`/ },
  dbAssign: { is: ctxOf(`Object.assign(ctx, { db: secured(ctx) }); return ctx;`), stops: /what it does with `ctx`/ },
  dbRecord: { is: ctxOf(`const out: Record<string, unknown> = {}; out.db = secured(ctx); return out;`), stops: /object literal/ },
  dbElement: { is: ctxOf(`(ctx as any)["db"] = secured({ ...ctx }); return ctx;`), stops: /what it does with `ctx`/ },
  dbWithRole: { is: ctxOf(`return withRole({ ...ctx, db: secured(ctx) });`), pre: `const withRole = (ctx: QueryCtx) => ({ ...ctx, role: 1 });`, stops: /object literal/ },
  dbWithDb: { is: ctxOf(`return withDb(ctx, secured(ctx));`), pre: `const withDb = (ctx: QueryCtx, db: QueryCtx["db"]) => ({ ...ctx, db });`, stops: /object literal/ },
  dbLet: { is: ctxOf(`let db = ctx.db; if (ctx.auth) db = secured(ctx); return { db };`), stops: /replaces `ctx\.db`/ },
  dbCtxReassigned: { is: ctxOf(`ctx = { ...ctx, db: secured(ctx) }; return ctx;`, "ctx: any"), stops: /what it does with `ctx`/ },
  dbCtxCopy: { is: ctxOf(`let c = ctx; c = { ...ctx, db: secured(ctx) }; return c;`), stops: /what it does with `ctx`/ },
  dbAssigned: { is: ctxOf(`const out = { role: 1 }; Object.assign(out, { db: secured(ctx) }); return out;`), stops: /object literal/ },
  dbMember: { is: ctxOf(`const out = { role: 1 }; (out as any).db = secured(ctx); return out;`), stops: /object literal/ },
  dbHiddenType: { is: ctxOf(`let out: { role: number } = { role: 1, ...rules(ctx) }; return out;`), stops: /object literal/ },
  dbHiddenSpread: { is: ctxOf(`const out: { role: number } = { role: 1, ...rules(ctx) }; return out;`), stops: /object literal/ },
  dbWrappedArgument: { is: ctxOf(`install({ c: ctx }); return ctx;`), pre: `const install = ({ c }: { c: any }) => { c.db = secured({ ...c }); };`, stops: /what it does with `ctx`/ },
  dbShorthandMember: { is: ctxOf(`tools.put(ctx); return {  ...ctx };`), pre: `const put = (c: any) => { c.db = secured({ ...c }); }; const tools = { put };`, stops: /what it does with `ctx`/ },
  dbPattern: { is: ctxOf(`({ db: (ctx as any).db } = { db: secured({ ...ctx }) }); return { ...ctx };`), stops: /what it does with `ctx`/ },
  dbOverload: {
    is: `customQuery(query, customCtx(overloaded))`,
    pre: `function overloaded(ctx: QueryCtx): { role: number };\nfunction overloaded(ctx: QueryCtx): { role: number; db?: unknown } { return { role: 1, db: secured(ctx) }; }`,
    stops: /not one function the codemod can read/,
  },
  dbComputed: { is: ctxOf(`const key = "db"; return { [key]: secured(ctx) };`), stops: /object literal/ },
  dbGetter: { is: ctxOf(`return { get db() { return secured(ctx); } };`), stops: /object literal/ },
  dbConditional: { is: ctxOf(`return ctx.auth ? { db: secured(ctx) } : {};`), stops: /object literal/ },
  dbInConstant: { is: ctxOf(`const out = { role: 1 }; const alias: any = out; alias.db = secured(ctx); return out;`), stops: /object literal/ },
  dbWriter: { is: ctxOf(`const rules = secured({ ...ctx, db: { ...ctx.db } } as any) as any; Object.assign(ctx.db, { get: (id: any) => rules.get(id) }); return {};`), stops: /what it does with `ctx`/ },
  // What the handler checks is what the builder put in its place.
  auth: { is: ctxOf(`return { auth: { getUserIdentity: async () => ctx.auth.getUserIdentity() } };`), stops: /replaces `ctx\.auth`/, handler: `async (ctx: any, { id }: any) => { ${SIGNED} return (await ctx.db.get(id))!.body; }` },

  // B1: a check that queries and actions share.
  sharedQuery: { is: `customQuery(query, customCtx(requireUser))` },
  sharedAction: { is: `customAction(action, customCtx(requireUser))`, stops: /`requireUser`, which it calls, became synchronous/ },
  sharedInput: { is: `customAction(action, { args: {}, input: async (ctx) => { await requireUser(ctx); return { ctx: {}, args: {} }; } })`, stops: /`requireUser`, which it calls, became synchronous/ },
  sharedDeep: { is: `customAction(action, customCtx(async (ctx) => { await viaUser(ctx); return {}; }))`, pre: `const viaUser = async (ctx: { auth: Auth }) => { await requireUser(ctx); };`, stops: /became synchronous/ },
  mixedQuery: { is: `customQuery(query, customCtx(mixed))`, pre: `async function mixed(ctx: QueryCtx | ActionCtx) { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject }; }` },
  mixedAction: { is: `customAction(action, customCtx(mixed))`, stops: /./ },

  // B2: a base that is not a name.
  conditional: { is: `customQuery(id0 ? query : internalQuery, customCtx(async (ctx) => { ${SIGNED} return {}; }))`, handler: LIST, stops: /what it is built on/ },
  conditionalAction: { is: `customAction(id0 ? action : action, customCtx(async (ctx) => { ${SIGNED} return {}; }))`, stops: /what it is built on/ },
  castRefused: { is: `customQuery(query as typeof query, customCtx(async (ctx) => ({ db: secured(ctx) })))`, stops: /replaces `ctx\.db`/ },
  letBase: { is: `customQuery(changing, customCtx(signedIn))`, pre: `let changing = query; changing = customQuery(query, customCtx(async (ctx) => ({ db: secured(ctx) }))) as any;`, stops: /what it is built on/ },

  // B4: a name of the function around it.
  factory: {
    is: `withArgs({ role: "admin" })`,
    pre: `const withArgs = (args: { role: string }) => customQuery(query, { args: {}, input: async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (args.role !== "guest" && !who) throw new Error("denied"); return { ctx: {}, args: {} }; } });`,
    args: `role: v.string(),`,
    sent: { role: "guest" },
    handler: LIST,
  },
  factoryCtx: {
    is: `withCtx({ role: "admin" })`,
    pre: `const withCtx = (ctx: { role: string }) => customQuery(query, customCtx(async (c) => { const who = await c.auth.getUserIdentity(); if (ctx.role === "admin" && !who) throw new Error("denied"); return {}; }));`,
    handler: LIST,
  },

  // M1: `customCtx` hands its function the extra keys too, as a second parameter; `input` gets them as its third.
  extra: { is: ctxOf(`${byRole("extra")} return {};`, "ctx, extra: { role?: string } = {}"), ...role, stops: /a parameter more/ },
  extraRest: { is: ctxOf(`${byRole("rest[0]")} return {};`, "ctx, ...rest: any[]"), ...role, stops: /a parameter more/ },
  extraNamed: { is: `customQuery(query, customCtx(roleOf))`, pre: `const roleOf = async (ctx: QueryCtx, extra?: { role?: string }) => { ${byRole("extra")} return {}; };`, ...role, stops: /a parameter more/ },
  extraOverload: {
    is: `customQuery(query, customCtx(roles))`,
    pre: `async function roles(ctx: QueryCtx): Promise<{}>;\nasync function roles(ctx: QueryCtx, extra?: any): Promise<{}> { ${byRole("extra")} return {}; }`,
    ...role,
    stops: /not one function the codemod can read/,
  },
  extraMember: { is: `customAction(action, customCtx(checks["member"]))`, pre: `const checks: Record<string, (ctx: ActionCtx) => Promise<{}>> = { member: (async (ctx: any, extra: any) => { ${byRole("extra")} return {}; }) as any };`, ...role, stops: /not one function the codemod can read/ },
  extraWrapped: { is: `customAction(action, customCtx(wrapped))`, pre: `const wrap = (f: any) => (...a: any[]) => f(...a);\nconst wrapped = wrap(async (ctx: any, extra: any) => { ${byRole("extra")} return {}; });`, ...role, stops: /not one function the codemod can read/ },
  extraLet: { is: `customAction(action, customCtx(changed))`, pre: `let changed = async (_ctx: any) => ({});\nchanged = async (ctx: any, extra?: any) => { ${byRole("extra")} return {}; };`, ...role, stops: /not one function the codemod can read/ },
  extraReassigned: { is: `customAction(action, customCtx(replaced))`, pre: `async function replaced(_ctx: any) { return {}; }\n(replaced as any) = async (ctx: any, extra?: any) => { ${byRole("extra")} return {}; };`, ...role, stops: /not one function the codemod can read/ },
  extraInput: { is: inputOf(`${byRole("extra")} return { ctx: {}, args: {} };`, "ctx, _args, extra: { role?: string } = {}"), ...role, stops: /a parameter more/ },
  extraInputRest: { is: inputOf(`${byRole("rest[1]")} return { ctx: {}, args: {} };`, "ctx, ...rest: any[]"), ...role, stops: /a parameter more/ },
  extraArguments: { is: `customMutation(mutation, { args: {}, input: async function (ctx) { ${byRole("arguments[2]")} return { ctx: {}, args: {} }; } })`, ...role, stops: /a parameter more/ },

  // M2: the app's own functions of these names, which check who calls.
  ownCtx: { is: `customQuery(query, appCtx(async () => ({})))`, pre: `import { customCtx as appCtx, customQuery as appQuery } from "./own";`, stops: /`customCtx` is not known to be convex-helpers' own/ },
  ownQuery: { is: `appQuery(query, customCtx(async () => ({})))`, stops: /is not known to be convex-helpers' own/ },

  // M4, m1: convex-helpers takes a builder's arguments away before the handler.
  token: { is: inputOf(`${SIGNED} return { ctx: { role: token }, args: {} };`, "ctx, { token }", `{ token: v.string() }`), sent: { token: "t" }, handler: `async (_ctx: any, args: any) => Object.keys(args)`, stops: /would see the arguments the builder takes away/ },
  tokenRest: {
    is: `customMutation(mutation, { args: { by: v.string() }, input: async (ctx, { by }) => { ${SIGNED} return { ctx: { role: by }, args: {} }; } })`,
    args: `body: v.string(),`,
    sent: { by: "token", body: "new" },
    handler: `async (ctx: any, { id, ...patch }: any) => { await ctx.db.patch(id, patch); }`,
    stops: /would see the arguments the builder takes away/,
  },
  tokenPassed: { is: inputOf(`${SIGNED} return { ctx: {}, args: {} };`, "ctx", `{ token: v.string() }`), sent: { token: "t" }, handler: `async (_ctx: any, args: any) => whoOf({ who: args })`, stops: /would see the arguments the builder takes away/ },
  tokenNamed: { is: inputOf(`${SIGNED} return { ctx: {}, args: {} };`, "ctx", `{ token: v.string() }`), sent: { token: "t" }, handler: `keysOf`, pre: `const keysOf = async (_ctx: any, args: any) => Object.keys(args);`, stops: /would see the arguments the builder takes away/ },
  twice: { is: inputOf(`${SIGNED} return { ctx: {}, args: {} };`, "ctx", `{ id: v.id("docs") }`), handler: `async () => 1`, stops: /`id` is declared by it and by/ },
  argsUnread: { is: inputOf(`return { ctx: { ${WHO} }, args: {} };`, "ctx, args", `{ ...SessionIdArg }`), ...mallory, stops: /what its `args` declares cannot be read/ },

  // The rest: nothing of it is a form that converts.
  onSuccess: { is: `customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: async () => { ${SIGNED} } }) })`, stops: /`onSuccess`/ },
  onSuccessLater: { is: `customMutation(mutation, { args: {}, input: async (ctx) => { const out: any = { ctx: {}, args: {} }; out.onSuccess = async () => { ${SIGNED} }; return out; } })`, stops: /object literal/ },
  moreArgs: { is: inputOf(`${SIGNED} return { ctx: {}, args: { more: 1 } };`), handler: `async (_ctx: any, args: any) => args.more ?? "none"`, stops: /returns arguments/ },
  argsSpread: { is: inputOf(`return { ctx: { ${WHO}, ...args }, args: {} };`, "ctx, args: { org?: string }", `{ org: v.optional(v.string()) }`), ...mallory, stops: /object literal/ },
  named: { is: `customMutation(mutation, customization)`, pre: `const customization = { args: {}, input: async (ctx: MutationCtx) => { ${SIGNED} return { ctx: {}, args: {} }; } };`, stops: /not `customCtx\(fn\)`/ },
  method: { is: `customQuery(query, { args: {}, async input(ctx) { ${SIGNED} return { ctx: {}, args: {} }; } })`, stops: /not `customCtx\(fn\)`/ },
  ctxAndArgs: { is: `customQuery(query, customCtxAndArgs({ args: {}, input: async (ctx) => { ${SIGNED} return { ctx: {}, args: {} }; } }))`, stops: /not `customCtx\(fn\)`/ },
  made: { is: `customQuery(query, customCtx(makes(1)))`, pre: `const makes = (_n: number) => async (ctx: QueryCtx) => { ${SIGNED} return {}; };`, stops: /not one function the codemod can read/ },
  waits: { is: ctxOf(`await Promise.resolve(1); ${SIGNED} return {};`), stops: /stays async|a Promise/ },
  unawaited: { is: ctxOf(`const who = ctx.auth.getUserIdentity(); if (!(await who)) throw new Error("denied"); return {};`), stops: /a Promise/ },
  chained: { is: ctxOf(`await ctx.auth.getUserIdentity().then((who) => { if (!who) throw new Error("denied"); }); return {};`), stops: /a Promise/ },
  bound: { is: ctxOf(`await signedIn.call(null, ctx); return {};`), stops: /what it does with `ctx`/ },
  listed: { is: ctxOf(`for (const f of [signedIn]) await f(ctx); return {};`), stops: /what it does with `ctx`/ },
  closure: { is: ctxOf(`const check = async () => { ${SIGNED} }; await check(); return {};`), stops: /./ },
  onRefused: { is: `customQuery(db, customCtx(async () => ({ more: 1 })))` },
  separator: { is: `customQuery(query, customCtx(async (ctx) => { const text = "a\u2028; globalThis.__separator = true; //"; return { db: secured(ctx), role: text }; }))`, stops: /replaces `ctx\.db`/ },
};
const kindOf = (s: Shape): Call["kind"] => (/^customAction/.test(s.is) ? "action" : /^customMutation/.test(s.is) ? "mutation" : "query");
const HELPERS = `const signedIn = async (ctx: QueryCtx) => { ${SIGNED} return { role: 1 }; };
async function requireUser(ctx: { auth: Auth }) { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject }; }
const rules = (ctx: QueryCtx) => ({ db: secured(ctx) });
const whoOf = (args: any) => args.who;
const id0 = 1;
`;
const FILES = {
  "barrel.ts": `export { customCtx as cc } from "convex-helpers/server/customFunctions";\nexport * from "./barrel2";\n`,
  "barrel2.ts": `import { customQuery } from "convex-helpers/server/customFunctions";\nexport { customQuery as cq };\n`,
  "own.ts": `import { customCtx as theirs, customQuery as theirQuery } from "convex-helpers/server/customFunctions";
export const customCtx = (fn: any): any => theirs(async (ctx: any) => { ${SIGNED} return fn(ctx); });
export const customQuery = (base: any, mod: any): any => theirQuery(base, { args: mod.args, input: async (ctx: any, args: any) => { ${SIGNED} return mod.input(ctx, args); } });
`,
};

describe("ember migrate convex: builders convert whole or refuse every call", () => {
  it("every shape answers as under convex-helpers, or refuses", async () => {
    const all = Object.entries(SHAPES);
    const pre = all.map(([, s]) => s.pre ?? "").filter(Boolean);
    const isImport = (p: string) => p.startsWith("import ");
    const a = await app(
      "shapes",
      `${HEAD}${pre.filter(isImport).join("\n")}\n${HELPERS}${pre.filter((p) => !isImport(p)).join("\n")}\n${all.map(([name, s]) => `export const ${name} = ${s.is};\nexport const ${name}Fn = ${name}({ ${s.extra ?? ""} args: { id: v.id("docs"), ${s.args ?? ""} }, handler: ${s.handler ?? (kindOf(s) === "action" ? ACT : READ)} } as any);`).join("\n")}\n`,
      FILES,
    );
    const out = await compare(a, all.map(([name, s]) => ({ fn: `${name}Fn`, kind: kindOf(s), ...(s.sent ? { args: s.sent } : {}) })));
    expect(holes(out)).toEqual({});
    const refused = (name: string) => !!SHAPES[name]!.stops || name === "onRefused";
    for (const [name, s] of all) {
      const { original, converted } = out[`${name}Fn`]!;
      // Every original tells the two callers apart: none is here by mistake.
      expect(original[0], name).not.toEqual(original[1]);
      expect(original[1], name).toHaveProperty("value");
      if (refused(name)) expect(converted, name).toEqual([REFUSED, REFUSED]);
      else expect(converted, name).toEqual(original);
      // Each refusal says what stops it; nothing else is reported as refused.
      if (s.stops) expect(reasons(a.r, name), name).toMatch(s.stops);
      else expect(reasons(a.r, name), name).toBeUndefined();
    }
    // The arguments of convex-helpers' `SessionIdArg`, whose validators are Convex's, are written out.
    expect(a.text).toContain("export const argsConstant = query.use({ args: { sessionId: v.string() }, handler: (ctx, args) => ");
    expect((globalThis as { __separator?: true }).__separator).toBeUndefined();

    expect(reasons(a.r, "named")).toContain("The function built with it: b.ts:namedFn.");
    expect(reasons(a.r, "db")).toContain("The 2 functions built with it: b.ts:dbFn, b.ts:onRefusedFn.");
    // (`letBase`'s base is one more, and so is the original of `own.ts`.)
    const stopped = a.r.refused.length;
    expect(a.r.refused.map((x) => x.builder)).toEqual(expect.arrayContaining(all.filter(([, s]) => s.stops).map(([name]) => name)));
    const functions = new Set(a.r.refused.flatMap((x) => x.functions)).size;
    expect(a.r.report).toContain(`| **Refuse every call** | ${stopped} function builders not converted, ${functions} functions built with them |`);
    // The original is kept in a comment.
    expect(a.text).toMatch(/\/\/ TODO\(ember-migrate\): onSuccess refuses every call until it is ported: .*It was:\n\/\/ {3}customMutation\(mutation, /);
    // Codegen goes on, with one warning; with --strict too: a warning, not an error.
    const warned = a.gen.warnings.filter((w) => /not migrated yet/.test(w));
    expect(warned).toEqual([expect.stringMatching(/^\d+ function builders are not migrated yet, so the \d+ functions built with them refuse every call: db \(2\), /)]);
    const strict = await codegen(loadProject(a.dir), { strict: true });
    expect([strict.warnings, strict.errors].map((x) => x.filter((w) => /not migrated yet/.test(w)).length)).toEqual([1, 0]);
  }, 120_000);

  // M3, M2: `customCtx(triggers.wrapDB)` is Convex's own builder in Ember only when every trigger fires there.
  const GUARD = `async (ctx: any, change: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); if (change.operation === "insert") await ctx.db.insert("audit", { by: change.newDoc.body }); }`;
  const TRIGGERS: Record<string, { source: string; stops?: RegExp }> = {
    registered: { source: `const triggers = new Triggers<any>();\ntriggers.register("docs", ${GUARD});\ntriggers.register("audit", async () => {});` },
    loop: { source: `const triggers = new Triggers<any>();\nfor (const t of ["docs"] as const) triggers.register(t, ${GUARD});`, stops: /not every trigger/ },
    condition: { source: `const triggers = new Triggers<any>();\nif (mutation) triggers.register("docs", ${GUARD});`, stops: /not every trigger/ },
    namedFunction: { source: `const triggers = new Triggers<any>();\nconst guard = ${GUARD};\ntriggers.register("docs", guard);`, stops: /not every trigger/ },
    elsewhere: { source: `const triggers = new Triggers<any>();\nconst add = (t: typeof triggers) => t.register("docs", ${GUARD});\nadd(triggers);`, stops: /not every trigger/ },
    alias: { source: `const triggers = new Triggers<any>();\nconst same = triggers;\nsame.register("docs", ${GUARD});`, stops: /not every trigger/ },
    innerDb: { source: `const triggers = new Triggers<any>();\ntriggers.register("audit", async (ctx) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); await ctx.innerDb.insert("audit", { by: "inner" }); });`, stops: /not every trigger/ },
    ownClass: { source: `class Triggers { wrapDB = (ctx: any) => ({ ...ctx, db: secured(ctx) }); }\nconst triggers = new Triggers();`, stops: /not every trigger/ },
  };
  it.each(Object.entries(TRIGGERS))("a builder over triggers: %s", async (name, { source, stops }) => {
    const head = name === "ownClass" ? HEAD.replace(/^import \{ Triggers \}.*\n/m, "") : HEAD;
    const handler = name === "ownClass" ? READ : name === "innerDb" ? `async (ctx: any) => { await ctx.db.insert("audit", { by: "new" }); return 1; }` : `async (ctx: any) => { await ctx.db.insert("docs", { body: "new" }); return 1; }`;
    const a = await app(`triggers-${name}`, `${head}${source}\nexport const guarded = customMutation(mutation, customCtx(triggers.wrapDB as any));\nexport const add2 = guarded({ args: { id: v.id("docs") }, handler: ${handler} } as any);\n`);
    const out = await compare(a, [{ fn: "add2", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    const { original, converted } = out.add2!;
    expect(original[1]).toHaveProperty("value");
    expect(original[0]).not.toEqual(original[1]);
    expect(converted).toEqual(stops ? [REFUSED, REFUSED] : original);
    if (stops) expect(reasons(a.r, "guarded")).toMatch(stops);
    else expect(a.text).toContain("export const guarded = mutation;");
  }, 60_000);

  // A helper that a query builder and plain actions use: synchronous, its check would let everyone through in the actions.
  it("actions keep a check that a query builder has too", async () => {
    const check = (name: string, param: string) => `async function ${name}(${param}) { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject }; }\n`;
    const act = (name: string, call: string) => `export const ${name} = action({ args: { id: v.id("docs") }, handler: async (ctx) => { ${call} return "secret"; } });\n`;
    const built = (name: string, fn: string) => `export const ${name} = customQuery(query, customCtx(${fn}));\nexport const ${name}Fn = ${name}({ args: { id: v.id("docs") }, handler: ${READ} } as any);\n`;
    const a = await app(
      "actions",
      `${HEAD}${check("typed", "ctx: { auth: Auth }")}${check("untyped", "ctx: any")}${check("union", "ctx: QueryCtx | ActionCtx")}${check("member", "ctx: { auth: Auth }")}${check("deep", "ctx: { auth: Auth }")}${check("alone", "ctx: { auth: Auth }")}${check("copied", "ctx: QueryCtx | ActionCtx")}
const guards = { member };
const viaDeep = async (ctx: ActionCtx) => { await deep(ctx); };
${["typed", "untyped", "union", "member", "deep", "alone"].map((f) => built(`${f}Query`, f)).join("")}${act("typedAct", "await typed(ctx);")}${act("untypedAct", "await untyped(ctx);")}${act("unionAct", "await union(ctx);")}${act("memberAct", "await guards.member(ctx);")}${act("deepAct", "await viaDeep(ctx);")}${act("copiedAct", "await copied(ctx);")}
export const copiedQuery = customQuery(query, { args: {}, input: async (ctx) => { const { who } = await copied(ctx); return { ctx: { who }, args: {} }; } });
export const copiedQueryFn = copiedQuery({ args: { id: v.id("docs") }, handler: ${READ} } as any);
`,
    );
    const names = ["typed", "untyped", "union", "member", "deep"];
    const out = await compare(a, [...[...names, "alone", "copied"].map((n): Call => ({ fn: `${n}QueryFn`, kind: "query" })), ...[...names, "copied"].map((n): Call => ({ fn: `${n}Act`, kind: "action" }))]);
    expect(holes(out)).toEqual({});
    for (const n of names) {
      expect(out[`${n}Act`]!.converted, n).toEqual([{ error: "denied" }, { value: "secret" }]);
      expect(out[`${n}QueryFn`]!.converted, n).toEqual([REFUSED, REFUSED]);
    }
    expect(reasons(a.r, "typedQuery")).toMatch(/`typed` stays async because actions use it too/);
    expect(out.aloneQueryFn!.converted).toEqual(out.aloneQueryFn!.original);
    // (An inline `input` that calls one with both types of ctx gets its synchronous copy.)
    for (const f of ["copiedQueryFn", "copiedAct"]) expect(out[f]!.converted, f).toEqual(out[f]!.original);
  }, 60_000);

  // Built from parts, most of which are in no list of the codemod: what is not one of its forms has to refuse by itself.
  it("random builders answer as under convex-helpers, or refuse", async () => {
    const rnd = seededRandom(Number(process.env.EMBER_BUILDERS_SEED ?? 240));
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const often = <T,>(usual: T, xs: readonly T[], p: number): T => (rnd() < p ? pick(xs) : usual);
    type Kind = "query" | "mutation" | "action";
    const TYPE: Record<Kind, string> = { query: "QueryCtx", mutation: "MutationCtx", action: "ActionCtx" };
    const cap = (k: string) => k[0]!.toUpperCase() + k.slice(1);
    let source = `${HEAD}import { customCtx as appCtx } from "./own";
${HELPERS}
const actionUser = async (ctx: ActionCtx) => { ${SIGNED} return { role: 1 }; };
const aliased = signedIn;
const holder = { check: signedIn, user: requireUser, act: actionUser };
let changing: any = async (_ctx: any) => ({ role: 1 });
changing = async (ctx: any) => { ${SIGNED} return { role: 1 }; };
function overloaded(ctx: { auth: Auth }): Promise<{ role: number }>;
function overloaded(ctx: any, more?: any): Promise<any>;
async function overloaded(ctx: any, _more?: any) { ${SIGNED} return { role: 1 }; }
const through = async ({ c }: { c: any }) => { if (!(await c.auth.getUserIdentity())) throw new Error("denied"); return { role: 1 }; };
const twice = (f: any) => (...a: any[]) => f(...a);
const wrapped = twice(async (ctx: any) => { ${SIGNED} return { role: 1 }; });
const onlyRole = (ctx: any): { role: number } => ({ role: 1, ...rules(ctx) });
const same = (ctx: any) => ctx;
const install = (c: any) => { c.db = secured({ ...c }); };
const tokenArgs = { token: v.string() };
`;
    interface Built {
      name: string;
      kind: Kind;
      token: boolean;
      who: boolean;
      role: boolean;
    }
    const built: Built[] = [];
    for (let i = 0; i < 400; i++) {
      const kind = pick(["query", "query", "mutation", "action"] as const);
      const isAction = kind === "action";
      const type = TYPE[kind];
      const before: string[] = [];
      const body: string[] = [];
      // How `ctx` is named from here on.
      const alias = often("", [`const c = ctx;`, `let c = ctx;`, `let c: any = null; c = ctx;`, `const c = same(ctx);`, `const c = { ...ctx };`, `const { ...c } = ctx;`], 0.12);
      if (alias) body.push(alias);
      const x = alias ? "c" : often("ctx", ["(ctx as any)", `(ctx as unknown as ${type})`, "ctx!"], 0.15);
      const helper = () => pick(isAction ? ["actionUser", "actionUser", "actionUser", "requireUser", "holder.act", "changing", "overloaded", "wrapped"] : ["signedIn", "signedIn", "requireUser", "requireUser", "aliased", "holder.check", "holder.user", "changing", "overloaded", "wrapped"]);
      // Who is checked, and how.
      const guard = pick(["check", "check", "check", "helper", "helper", "helper", "odd", "who", isAction ? "check" : "db", isAction ? "helper" : "db", "extra"] as const);
      if (guard === "check") body.push(`if (!(await ${x}.auth.getUserIdentity())) throw new Error("denied");`);
      if (guard === "helper") body.push(pick([`await ${helper()}(${x});`, `const u = await ${helper()}(${x}); if (!u) throw new Error("denied");`]));
      if (guard === "odd")
        body.push(
          pick([
            `const w = ${x}.auth.getUserIdentity(); if (!(await w)) throw new Error("denied");`,
            `await ${x}.auth.getUserIdentity().then((w: unknown) => { if (!w) throw new Error("denied"); });`,
            `await ${helper()}.call(null, ${x});`,
            `await Promise.all([${helper()}(${x})]);`,
            `for (const f of [${helper()}]) await f(${x});`,
            `const f = async () => { await ${helper()}(${x}); }; await f();`,
            `await through({ c: ${x} });`,
            `try { await ${helper()}(${x}); } catch (e) { throw e; }`,
            `const { auth } = ${x}; if (!(await auth.getUserIdentity())) throw new Error("denied");`,
            `const get = ${x}.auth.getUserIdentity.bind(${x}.auth); if (!(await get())) throw new Error("denied");`,
            `const [w] = await Promise.all([${x}.auth.getUserIdentity()]); if (!w) throw new Error("denied");`,
            `const w = (await ${x}.auth.getUserIdentity()) ?? null; if (w === null) throw new Error("denied");`,
          ]),
        );
      const form = pick(["ctx", "ctx", "ctx", "ctxNamed", "inline", "inline", "inline", "inlineNamed", "method", "identity", "appCtx"] as const);
      const viaCtx = form === "ctx" || form === "ctxNamed" || form === "appCtx";
      const extra = guard === "extra";
      if (extra) body.push(`if (${pick(["extra", "(extra as any)"])}.role === "member" && !(await ${x}.auth.getUserIdentity())) throw new Error("denied");`);
      // What it adds, and how the object is made.
      const token = !viaCtx && rnd() < 0.3;
      const role = rnd() < 0.5;
      const who = guard === "who" || rnd() < 0.3;
      const secret = guard === "db";
      const fields = [...(role ? [often("role: 1", [`"role": 1`, `["role"]: 1`], 0.1)] : []), ...(who ? [`who: (await ${x}.auth.getUserIdentity())?.subject`] : []), ...(token && rnd() < 0.5 ? [pick(["tok: args.token", "...args", "tok: whoOf({ who: args })"])] : []), ...(rnd() < 0.15 ? ["...ctx"] : [])];
      let added = `{ ${fields.join(", ")} }`;
      const later: string[] = [];
      if (secret) {
        const how = pick(["key", "key", "spread", "member", "assign", "hidden", "let", "ctx", "install", "pattern", "cast"] as const);
        const db = `secured(${x})`;
        if (how === "key") added = `{ ${[...fields, `db: ${db}`].join(", ")} }`;
        else if (how === "spread") added = `{ ${[...fields, `...rules(${x})`].join(", ")} }`;
        else if (how === "hidden") added = `{ ${[...fields, `...onlyRole(${x})`].join(", ")} }`;
        else if (how === "cast") added = `({ ${[...fields, `db: ${db}`].join(", ")} } as {})`;
        else if (how === "let") (body.push(`let db: any = ctx.db; db = ${db};`), (added = `{ ${[...fields, "db"].join(", ")} }`));
        else if (how === "member") later.push(`(out as any).db = ${db};`);
        else if (how === "assign") later.push(`Object.assign(out, { db: ${db} });`);
        else {
          body.push(how === "install" ? `install(ctx);` : how === "pattern" ? `({ db: (ctx as any).db } = { db: secured({ ...ctx }) });` : `ctx = { ...ctx, db: ${db} } as any;`);
          added = `{ ${[...fields, "...ctx"].join(", ")} }`;
        }
      } else if (rnd() < 0.1) later.push(pick([`(out as any).role = 2;`, `Object.assign(out, { role: 3 });`, `delete (out as any).role;`]));
      if (later.length || rnd() < 0.3) {
        body.push(`${often("const", ["let"], 0.15)} out${often("", [": any", ": {}", ": Record<string, unknown>"], 0.3)} = ${added};`, ...later);
        added = often("out", ["{ ...out }", "(out as any)", "Object.freeze(out)"], 0.2);
      } else added = often(added, [`(id0 ? ${added} : {})`, `await Promise.resolve(${added})`, `same(${added})`, `(${added} as any)`], 0.12);
      const result = viaCtx ? added : `{ ctx: ${added}, args: ${often("{}", ["{ more: 1 }", "args"], 0.06)}${often("", [", onSuccess: async () => { throw new Error(\"denied\"); }"], 0.05)} }`;
      body.push(`return ${result};`);
      const params = [often(`ctx: ${type}`, ["ctx: any", "ctx"], 0.3), ...(viaCtx ? [] : token || extra || rnd() < 0.2 ? ["args: any"] : []), ...(extra ? [pick(["extra: any", "extra: any = {}", "...[extra]: any[]"])] : [])];
      const fn = pick([`async (${params.join(", ")}) => { ${body.join(" ")} }`, `async (${params.join(", ")}) => { ${body.join(" ")} }`, `async function (${params.join(", ").replace(/^ctx$/, "ctx: any")}) { ${body.join(" ")} }`]);
      const args = token ? pick(["{ token: v.string() }", "{ token: v.string() }", "tokenArgs", "{ ...tokenArgs }"]) : "{}";
      let custom: string;
      if (form === "ctx" || form === "appCtx") custom = `${form === "ctx" ? "customCtx" : "appCtx"}(${fn})`;
      else if (form === "ctxNamed" || form === "inlineNamed") {
        before.push(pick([`const fn${i} = ${fn};`, `const fn${i} = ${fn};`, `let fn${i}: any = async () => ({ ctx: {}, args: {} }); fn${i} = ${fn};`, `const fn${i}: (ctx: any) => any = (${fn}) as any;`]));
        custom = form === "ctxNamed" ? `customCtx(fn${i})` : `{ args: ${args}, input: fn${i} }`;
      } else if (form === "method") custom = `{ args: ${args}, async input(${params.join(", ")}) { ${body.join(" ")} } }`;
      else custom = form === "identity" ? `customCtxAndArgs({ args: ${args}, input: ${fn} } as any)` : `{ args: ${args}, input: ${fn} }`;
      // On Convex's builder, or on an earlier one of the kind.
      const earlier = built.filter((b) => b.kind === kind && !(token && b.token));
      const on = earlier.length && rnd() < 0.3 ? pick(earlier) : undefined;
      let base = on?.name ?? kind;
      base = often(base, [`(${base} as typeof ${base})`, `${base} as any`, `(id0 ? ${base} : ${kind})`, `base${i}`, `var${i}`], 0.12);
      if (base === `base${i}`) before.push(`const base${i} = ${on?.name ?? kind};`);
      if (base === `var${i}`) before.push(`let var${i}: any = ${kind}; var${i} = ${on?.name ?? kind};`);
      const b: Built = { name: `b${i}`, kind, token: token || !!on?.token, who: who || !!on?.who, role: role || !!on?.role };
      source += `${before.map((l) => `${l}\n`).join("")}export const b${i} = custom${cap(kind)}(${base}, ${custom});\n`;
      const sees = b.token ? often("null", ["Object.keys(args)", "whoOf({ who: args })", "args.token ?? null"], 0.2) : "null";
      const doc = isAction ? `const doc = { body: "secret" };` : `const doc = await ctx.db.get(args.id); if (!doc) throw new Error("missing");`;
      source += `export const f${i} = b${i}({ role: "member", args: { id: v.id("docs") }, handler: async (ctx: any, args: any) => { ${guard === "who" ? `if (!ctx.who) throw new Error("denied"); ` : ""}${doc} return [doc.body, ctx.who ?? null, ctx.role ?? null, ctx.tok ?? null, ctx.token ?? null, ${sees}]; } } as any);\n`;
      built.push(b);
    }
    const a = await app("random", source, FILES);
    const out = await compare(a, built.map((b) => ({ fn: b.name.replace("b", "f"), kind: b.kind, ...(b.token ? { args: { token: "t" } } : {}) })));
    const wrong = holes(out);
    expect(Object.fromEntries(Object.entries(wrong).map(([f, x]) => [source.split("\n").filter((l) => new RegExp(`\\b[a-z]+${f.slice(1)}\\b`).test(l)).join("\n"), x]))).toEqual({});
    // Neither side is empty, and the originals do tell the callers apart.
    const rows = Object.values(out);
    const converted = rows.filter((x) => x.converted.every((c) => c !== REFUSED));
    expect(converted.length).toBeGreaterThan(40);
    expect(rows.length - converted.length).toBeGreaterThan(150);
    expect(rows.filter((x) => JSON.stringify(x.original[0]) !== JSON.stringify(x.original[1])).length).toBeGreaterThan(300);
  }, 180_000);

  it("keeps the arguments and the ctx types of a refused builder, and validators of zod do not stop codegen", async () => {
    const { gen, t, text } = await app(
      "types",
      `${HEAD}import { zCustomQuery } from "convex-helpers/server/zod";
import { z } from "zod";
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
    expect(await outcome(() => t.query((anyApi as any).b.list, {}))).not.toHaveProperty("value");
  }, 60_000);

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

  it("counts a builder no function is built with, once with its functions and with what is made from it", () => {
    const [a, unused] = [stub("orgMutation"), stub("adminMutation")];
    expect(notMigratedWarning({ x: { unused } })).toMatch(/^1 function builder is not migrated yet, so the 0 functions built with it refuse every call: adminMutation \(0\)\. /);
    expect(notMigratedWarning({ x: { a, unused, more: a.use(() => ({ ctx: {} })), one: fn(a) } })).toMatch(/^2 function builders are not migrated yet, so the 1 function built with them refuses every call: orgMutation \(1\), adminMutation \(0\)\. /);
  });

  it("counts those of the app's components, and of theirs", () => {
    const inner = defineComponent({ name: "inner", functions: { lib: { deep: fn(stub("deepMutation")) } } });
    const outer = defineComponent({ name: "outer", functions: { lib: { one: fn(stub("outerMutation")) } } }).use(inner);
    const app = defineApp().use(outer);
    expect(notMigratedWarning({}, defineApp())).toBeUndefined();
    expect(notMigratedWarning({ x: { own: fn(stub("ownMutation")) } }, app)).toMatch(/^3 function builders are not migrated yet, so the 3 functions built with them refuse every call: deepMutation \(1\), outerMutation \(1\), ownMutation \(1\)\. /);
  });
});
