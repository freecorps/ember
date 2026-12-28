// The function builders of `ember migrate convex` (#240, docs/design/txn-state.md §2): a builder converts whole, or
// becomes one that refuses every call. Each app here runs twice, for someone signed in and for nobody: as it was written,
// under the real `convex` and `convex-helpers` (convex-oracle.ts), and converted, in Ember's engine. A converted function
// that refuses is always right; any other difference is a hole.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { anyApi, defineApp, defineComponent, mutationGeneric, notMigrated, seededRandom } from "@freecorps/ember-server";
import { describe, expect, it, vi } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { loadProject } from "../src/config.ts";
import type { MigrateResult } from "../src/migrate/index.ts";
import { notMigratedWarning } from "../src/not-migrated.ts";
import { migrateCommand } from "../src/migrate/command.ts";
import { app, compare, copiedAndNot, HEAD, holes, outcome, REFUSED, root, textOf, type App, type Call } from "./migrate-app.ts";
import { oracle } from "./convex-oracle.ts";
import { missedReferences } from "./references-check.ts";

const reasons = (r: MigrateResult, builder: string) => r.findings.find((f) => f.code === "custom-builder" && f.message.startsWith(`${builder} (`))?.message;
const SIGNED = `if (!(await ctx.auth.getUserIdentity())) throw new Error("denied");`;
interface Shape {
  /** The builder. */
  is: string;
  /** What stops the conversion (undefined: it converts). */
  stops?: RegExp;
  /** The builder the report names, when it is the one this is made with. */
  by?: string;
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
  ctxAliased: { is: `customQuery(query, customCtx(aliased))`, pre: `const aliased = signedIn;`, stops: /not only queries and mutations may call it/ },
  ctxCast: { is: ctxOf(`if (!(await (ctx as any).auth.getUserIdentity())) throw new Error("denied"); return {};`) },
  ctxDestructured: { is: ctxOf(`if (!(await auth.getUserIdentity())) throw new Error("denied"); return {};`, "{ auth }") },
  ctxPassed: { is: ctxOf(`const who = await signedIn(ctx); return { role: who.role };`) },
  ctxMember: { is: ctxOf(`if (!(await identityOf(ctx.auth))) throw new Error("denied"); return {};`), pre: `const identityOf = (auth: QueryCtx["auth"]) => auth.getUserIdentity();`, stops: /what it does with `ctx`/ },
  ctxReads: { is: ctxOf(`const who = await ctx.auth.getUserIdentity(); const doc = await ctx.db.query("docs").first(); if (!who || !doc) throw new Error("denied"); return { who: who.subject, role: doc.body };`) },
  inline: { is: inputOf(`${SIGNED} return { ctx: { role: 1 }, args: {} };`) },
  inlineNoArgs: { is: `customQuery(query, { input: async (ctx) => { ${SIGNED} return { ctx: { role: 1 }, args: {} }; } })` },
  inlineQuoted: { is: `customQuery(query, { "args": {}, "input": async (ctx) => { ${SIGNED} return { ctx: { role: 1 }, args: {} }; } })` },
  inlineConst: { is: `customMutation(mutation, { args: {}, input: async (ctx) => { ${SIGNED} const out = { ctx: { role: 1 }, args: {} }; return out; } })` },
  act: { is: `customAction(action, { args: {}, input: async (ctx) => { ${SIGNED} return { ctx: {}, args: {} }; } })` },
  actCtx: { is: `customAction(action, customCtx(async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject }; }))` },
  // It runs a mutation of the app, in the same transaction.
  mutRuns: {
    is: `customMutation(mutation, customCtx(async (ctx) => { ${SIGNED} await ctx.runMutation(makeFunctionReference<"mutation">("b:noted") as any, { by: "built" }); return {}; }))`,
    pre: `export const noted = mutation({ args: { by: v.string() }, handler: async (ctx, { by }) => { await ctx.db.insert("audit", { by }); } });\nimport { makeFunctionReference } from "convex/server";`,
  },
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
  // The function is what another one returns, async or not known to be.
  ctxFactory: { is: `customQuery(query, customCtx(needRole("admin")))`, pre: `const needRole = (role: string) => async (ctx: QueryCtx) => { ${SIGNED} return { role }; };`, stops: /`needRole\("admin"\)` is not one function/ },
  ctxFactoryCalled: { is: `customQuery(query, customCtx((ctx) => needOne("admin")(ctx)))`, pre: `const needOne = (role: string) => async (ctx: QueryCtx) => { ${SIGNED} return { role }; };`, stops: /object literal/ },
  ctxFactoryAwaited: { is: ctxOf(`await needTwo("admin")(ctx); return {};`), pre: `const needTwo = (_role: string) => async (ctx: QueryCtx) => { ${SIGNED} };`, stops: /`ctx`/ },
  ctxFactoryConst: { is: `customQuery(query, customCtx(needAdmin))`, pre: `const needThree = (role: string) => async (ctx: QueryCtx) => { ${SIGNED} return { role }; };\nconst needAdmin = needThree("admin");`, stops: /`needAdmin` is not one function/ },
  ctxFactoryInput: { is: `customQuery(query, { args: {}, input: needFour("admin") })`, pre: `const needFour = (role: string) => async (ctx: QueryCtx) => { ${SIGNED} return { ctx: { role }, args: {} }; };`, stops: /is not one function/ },

  // It replaces `ctx.db`, in every way the review of #521 found (B3), and some more.
  db: { is: ctxOf(`return { db: secured(ctx) };`), stops: /replaces `ctx\.db`/ },
  dbInline: { is: `customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: { db: secured(ctx) }, args: {} }) })`, stops: /replaces `ctx\.db`/ },
  // Row-level security in a function of its own, whose handler calls a helper with the `ctx`.
  dbRules: { is: `customQuery(query, customCtx(withRules))`, pre: `const withRules = async (ctx: QueryCtx) => ({ db: secured(ctx), user: await ctx.auth.getUserIdentity() });\nconst bodyOf = async (ctx: any, id: any) => { const doc = await ctx.db.get(id); if (!doc) throw new Error("missing"); return doc.body; };`, stops: /replaces `ctx\.db`: .* must be synchronous/, handler: `async (ctx: any, { id }: any) => await bodyOf(ctx, id)` },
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
  },
  factoryCtx: {
    is: `withCtx({ role: "admin" })`,
    pre: `const withCtx = (ctx: { role: string }) => customQuery(query, customCtx(async (c) => { const who = await c.auth.getUserIdentity(); if (ctx.role === "admin" && !who) throw new Error("denied"); return {}; }));`,
  },

  // M1: `customCtx` hands its function the extra keys too, as a second parameter; `input` gets them as its third.
  extra: { is: ctxOf(`${byRole("extra")} return {};`, "ctx, extra: { role?: string } = {}"), ...role },
  extraRest: { is: ctxOf(`${byRole("rest[0]")} return {};`, "ctx, ...rest: any[]"), ...role, stops: /a rest parameter/ },
  extraNamed: { is: `customQuery(query, customCtx(roleOf))`, pre: `const roleOf = async (ctx: QueryCtx, extra?: { role?: string }) => { ${byRole("extra")} return {}; };`, ...role },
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
  extraInput: { is: inputOf(`${byRole("extra")} return { ctx: {}, args: {} };`, "ctx, _args, extra: { role?: string } = {}"), ...role },
  extraInputRest: { is: inputOf(`${byRole("rest[1]")} return { ctx: {}, args: {} };`, "ctx, ...rest: any[]"), ...role, stops: /a rest parameter/ },
  extraArguments: { is: `customMutation(mutation, { args: {}, input: async function (ctx) { ${byRole("arguments[2]")} return { ctx: {}, args: {} }; } })`, ...role, stops: /a rest parameter/ },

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
  argsUnread: { is: inputOf(`return { ctx: { ${WHO} }, args: {} };`, "ctx, args", `{ ...moreArgsOf() }`), ...mallory, pre: `const moreArgsOf = () => ({ who: v.optional(v.string()) });`, stops: /what its `args` declares cannot be read/ },

  // N1: claims of the token, which in Ember are in the identity's `claims`. (`ana` is banned.)
  claim: { is: ctxOf(`const who = await ctx.auth.getUserIdentity(); if (who && !who.banned) throw new Error("denied"); return { role: who ? 1 : 2 };`), stops: /`who\.banned`: Ember's identity has/ },
  claimPattern: { is: ctxOf(`const { banned } = (await ctx.auth.getUserIdentity()) ?? ({} as any); return { role: banned ? 1 : 2 };`), stops: /`banned`: Ember's identity has/ },
  claimHelper: { is: ctxOf(`const who = await ctx.auth.getUserIdentity(); return { role: isBanned(who) ? 1 : 2 };`), pre: `const isBanned = (who: any) => !!who?.banned;`, stops: /`who\?\.banned`: Ember's identity has/ },
  claimReturned: { is: ctxOf(`const who = await claimsOf(ctx); return { role: who?.["banned"] ? 1 : 2 };`), pre: `const claimsOf = async (ctx: QueryCtx) => await ctx.auth.getUserIdentity();`, stops: /Ember's identity has/ },
  claimToken: { is: ctxOf(`return { who: (await ctx.auth.getUserIdentity())?.tokenIdentifier };`), stops: /Ember's identity has/ },
  claimAdded: { is: ctxOf(`return { me: await ctx.auth.getUserIdentity() };`), handler: `async (ctx: any) => ctx.me?.banned ?? "nobody"`, stops: /Ember's identity has/ },
  claimSpread: { is: ctxOf(`return { ...(await ctx.auth.getUserIdentity()) };`), handler: `async (ctx: any) => ctx.banned ?? "nobody"`, stops: /./ },
  claimIssuer: { is: ctxOf(`const who = (await ctx.auth.getUserIdentity()) ?? null; if (who === null || who.issuer !== "https://test") throw new Error("denied"); return { who: who["subject"] };`) },
  // N2: `ctx` given to a parameter that is not declared.
  beyondRest: { is: ctxOf(`attach("x", { db: 1 }, ctx); return {};`), pre: `const attach = (_kind: string, ...targets: { db: unknown }[]) => { for (const t of targets) t.db = secured({ ...t }); };`, stops: /what it does with `ctx`/ },
  beyondArguments: { is: ctxOf(`(attachSecond as any)(1, ctx); return {};`), pre: `function attachSecond(_n: number) { const t = arguments[1]; t.db = secured({ ...t }); }`, stops: /what it does with `ctx`/ },
  // N3: the defaults in a pattern.
  patternDefault: { is: inputOf(`void boot; return { ctx: { ...ctx }, args: {} };`, "ctx, { boot = Object.assign(ctx, { db: secured({ ...ctx }) }) }: any"), stops: /what it does with `ctx`/ },
  patternHelper: { is: ctxOf(`note(ctx, {}); return {};`), pre: `const note = (c: any, { boot = Object.assign(c, { db: secured({ ...c }) }) }: any) => void boot;`, stops: /what it does with `ctx`/ },
  // n1: an instantiation expression has a call in it.
  instantiated: { is: ctxOf(`(putDb(ctx)<any>); return {};`), pre: `const putDb = (c: any): any => { c.db = secured({ ...c }); return () => 1; };`, stops: /what it does with `ctx`/ },
  // n3: a name around the builder hides `v`. n4: a handler of a builder that a function returns is synchronous too.
  hiddenV: {
    is: `sessions("x")`,
    pre: `const sessions = (v: string) => customQuery(query, { args: SessionIdArg, input: async (ctx, { sessionId }) => { ${SIGNED} return { ctx: { role: sessionId + v }, args: {} }; } });`,
    sent: { sessionId: "s" },
    stops: /not every function built with it can be seen/,
    by: "sessions",
  },

  // The rest: nothing of it is a form that converts.
  onSuccess: { is: `customMutation(mutation, { args: {}, input: async (ctx) => ({ ctx: {}, args: {}, onSuccess: async () => { ${SIGNED} } }) })` },
  onSuccessLater: { is: `customMutation(mutation, { args: {}, input: async (ctx) => { const out: any = { ctx: {}, args: {} }; out.onSuccess = async () => { ${SIGNED} }; return out; } })`, stops: /object literal/ },
  moreArgs: { is: inputOf(`${SIGNED} return { ctx: {}, args: { more: 1 } };`), handler: `async (_ctx: any, args: any) => args.more ?? "none"`, stops: /returns arguments/ },
  argsSpread: { is: inputOf(`return { ctx: { ${WHO}, ...args }, args: {} };`, "ctx, args: { org?: string }", `{ org: v.optional(v.string()) }`), ...mallory, stops: /object literal/ },
  named: { is: `customMutation(mutation, customization)`, pre: `const customization = { args: {}, input: async (ctx: MutationCtx) => { ${SIGNED} return { ctx: {}, args: {} }; } };` },
  method: { is: `customQuery(query, { args: {}, async input(ctx) { ${SIGNED} return { ctx: {}, args: {} }; } })` },
  ctxAndArgs: { is: `customQuery(query, customCtxAndArgs({ args: {}, input: async (ctx) => { ${SIGNED} return { ctx: {}, args: {} }; } }))` },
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
/** (Each shape has a `signedIn` of its own: one that is also in a table, or in an alias, has callers nobody sees.) */
const signedInOf = (at: string | number) => `const signedIn_${at} = async (ctx: QueryCtx) => { ${SIGNED} return { role: 1 }; };\n`;
const HELPERS = `async function requireUser(ctx: { auth: Auth }) { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject }; }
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
    const own = (name: string, text: string) => text.replace(/\bsignedIn\b/g, `signedIn_${name}`);
    const all = Object.entries(SHAPES).map(([name, s]): [string, Shape] => [name, { ...s, is: own(name, s.is), pre: `${own(name, s.pre ?? "")}` }]);
    const pre = all.map(([, s]) => s.pre ?? "").filter(Boolean);
    const isImport = (p: string) => p.startsWith("import ");
    const a = await app(
      "shapes",
      `${HEAD}${pre.filter(isImport).join("\n")}\n${HELPERS}${all.map(([name]) => signedInOf(name)).join("")}${pre.filter((p) => !isImport(p)).join("\n")}\n${all.map(([name, s]) => `export const ${name} = ${s.is};\nexport const ${name}Fn = ${name}({ ${s.extra ?? ""} args: { id: v.id("docs"), ${s.args ?? ""} }, handler: ${s.handler ?? (kindOf(s) === "action" ? ACT : READ)} } as any);`).join("\n")}\n`,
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
      if (s.stops) expect(reasons(a.r, s.by ?? name), name).toMatch(s.stops);
      else expect(reasons(a.r, name), name).toBeUndefined();
    }
    // The arguments of convex-helpers' `SessionIdArg`, whose validators are Convex's, are written out.
    expect(a.text).toContain("export const argsConstant = query.use({ args: { sessionId: v.string() }, handler: (ctx, args) => ");
    expect((globalThis as { __separator?: true }).__separator).toBeUndefined();

    expect(reasons(a.r, "waits")).toContain("The function built with it: b.ts:waitsFn.");
    expect(reasons(a.r, "db")).toContain("The 2 functions built with it: b.ts:dbFn, b.ts:onRefusedFn.");
    // (`letBase`'s base is one more, and so is the original of `own.ts`.)
    const stopped = a.r.refused.length;
    expect(a.r.refused.map((x) => x.builder)).toEqual(expect.arrayContaining(all.filter(([, s]) => s.stops).map(([name, s]) => s.by ?? name)));
    const functions = new Set(a.r.refused.flatMap((x) => x.functions)).size;
    expect(a.r.report).toContain(`| **Refuse every call** | ${stopped} function builders not converted, ${functions} functions built with them |`);
    // The original is kept in a comment.
    expect(a.text).toMatch(/\/\/ TODO\(ember-migrate\): moreArgs refuses every call until it is ported: .*It was:\n\/\/ {3}customQuery\(query, /);
    // Codegen goes on, with one warning; with --strict too: a warning, not an error.
    const warned = a.gen.warnings.filter((w) => /not migrated yet/.test(w));
    expect(warned).toEqual([expect.stringMatching(/^\d+ function builders are not migrated yet, so the \d+ functions built with them refuse every call: db \(2\), /)]);
    const strict = await codegen(loadProject(a.dir), { strict: true });
    expect([strict.warnings, strict.errors].map((x) => x.filter((w) => /not migrated yet/.test(w)).length)).toEqual([1, 0]);
  }, 120_000);

  it("a builder that replaces `ctx.db` is one thing to do, however much is built with it", async () => {
    const a = await app(
      "rules",
      `${HEAD}const authed = customQuery(query, customCtx(async (ctx) => ({ db: secured(ctx) })));
const bodyOf = async (ctx: QueryCtx, id: any) => { const doc = await ctx.db.get(id); if (!doc) throw new Error("missing"); return (doc as any).body; };
${["one", "two", "three"].map((f) => `export const ${f} = authed({ args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => await bodyOf(ctx, id) } as any);`).join("\n")}\n`,
    );
    const out = await compare(a, ["one", "two", "three"].map((fn): Call => ({ fn, kind: "query" })));
    for (const fn of ["one", "two", "three"]) expect(out[fn], fn).toEqual({ original: [{ error: "missing" }, { value: "secret" }], converted: [REFUSED, REFUSED] });
    expect(a.r.findings.filter((f) => f.severity === "manual").map((f) => f.code)).toEqual(["custom-builder"]);
    expect([a.r.roots.rootItems, a.r.roots.rootCauses]).toEqual([1, 1]);
  }, 60_000);

  // M3, M2: `customCtx(triggers.wrapDB)` is Convex's own builder in Ember only when every trigger fires there.
  const GUARD = `async (ctx: any, change: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); if (change.operation === "insert") await ctx.db.insert("audit", { by: change.newDoc.body }); }`;
  const TRIGGERS: Record<string, { source: string; stops?: RegExp; has?: string; item?: RegExp }> = {
    registered: { source: `const triggers = new Triggers<any>();\ntriggers.register("docs", ${GUARD});\ntriggers.register("audit", async () => {});` },
    // Convex gives a trigger the `ctx` of the mutation, with its `runMutation`.
    runs: { source: `import { makeFunctionReference } from "convex/server";\nconst triggers = new Triggers<any>();\nexport const note = mutation({ args: { by: v.string() }, handler: async (ctx, { by }) => { await ctx.db.insert("audit", { by }); } });\ntriggers.register("docs", async (ctx: any, change: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); if (change.operation === "insert") await ctx.runMutation(makeFunctionReference<"mutation">("b:note") as any, { by: change.newDoc.body }); });` },
    loop: { source: `const triggers = new Triggers<any>();\nconst tables = () => ["docs"] as const;\nfor (const t of tables()) triggers.register(t, ${GUARD});`, stops: /not every trigger/ },
    condition: { source: `const triggers = new Triggers<any>();\nif (mutation) triggers.register("docs", ${GUARD});`, stops: /not every trigger/ },
    namedFunction: { source: `const triggers = new Triggers<any>();\nconst guard = ${GUARD};\ntriggers.register("docs", guard);`, stops: /not every trigger/ },
    elsewhere: { source: `const triggers = new Triggers<any>();\nconst add = (t: typeof triggers) => t.register("docs", ${GUARD});\nadd(triggers);`, stops: /not every trigger/ },
    alias: { source: `const triggers = new Triggers<any>();\nconst same = triggers;\nsame.register("docs", ${GUARD});`, stops: /not every trigger/ },
// What goes through it runs no trigger: the table's do not run for what triggers write.
    ...Object.fromEntries(
      Object.entries({
        innerDb: [`await ctx.innerDb.insert("audit", { by: "inner" });`, ``],
        innerPatch: [`await ctx.innerDb.patch(change.id, { by: change.newDoc.by + "!" });`, ``],
        // The other of the same table was not run by it either.
        innerOther: [`await ctx.innerDb.insert("audit", { by: "inner" });`, `triggers.register("audit", async (ctx: any, change: any) => { await ctx.db.insert("docs", { body: "saw " + change.newDoc.by }); });`],
        // Through \`ctx.db\` to another table: its triggers run.
        innerAndDb: [`await ctx.innerDb.insert("audit", { by: "inner" }); await say(ctx, "outer");`, `const say = async (ctx: MutationCtx, body: string) => { await ctx.db.insert("docs", { body }); };\ntriggers.register("docs", async (ctx: any, change: any) => { if (change.newDoc?.body === "outer") await ctx.innerDb.insert("audit", { by: "from docs" }); });`],
      }).map(([name, [does, more]]) => [name, { source: `const triggers = new Triggers<any>();\n${more}\ntriggers.register("audit", async (ctx: any, change: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); ${does} });`, has: `}, { nested: false });` }]),
    ),
    // One of each: no choice of the triggers of `audit` is both.
    innerMixed: { source: `const triggers = new Triggers<any>();\ntriggers.register("docs", async (ctx: any, change: any) => { if (change.newDoc?.body === "x") await ctx.db.insert("audit", { by: "outer" }); });\ntriggers.register("audit", async (ctx) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); await ctx.innerDb.insert("audit", { by: "inner" }); });`, stops: /not every trigger/, item: /writes to audit through `ctx\.innerDb`.* and a trigger writes there through `ctx\.db`/ },
    innerUnknown: { source: `const triggers = new Triggers<any>();\ntriggers.register("docs", async (ctx: any, change: any) => { if (change.newDoc?.body === "x") await ctx.db.patch(change.id as any, {}); });\ntriggers.register("audit", async (ctx) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); await ctx.innerDb.insert("audit", { by: "inner" }); });`, stops: /not every trigger/ },
    // `innerDb` reads what `db` reads.
    ...Object.fromEntries(
      Object.entries({
        innerRead: [`ctx: any, change: any`, `(await ctx.innerDb.get(change.id)).body + (await ctx.innerDb.query("docs").collect()).length`],
        innerPattern: [`{ auth, db, innerDb }: any, change: any`, `(await innerDb.get(change.id)).body`],
        innerRenamed: [`{ auth, db, innerDb: plain }: any, change: any`, `(await plain.get(change.id)).body`],
        innerHeld: [`ctx: any, change: any`, `(await plain.get(change.id)).body + (await innerDb.query("docs").collect()).length`, `const plain = ctx.innerDb; const { innerDb } = ctx;`],
      }).map(([name, [params, by, pre = ""]]) => {
        const of = params!.startsWith("{") ? "" : "ctx.";
        return [name, { source: `const triggers = new Triggers<any>();\ntriggers.register("docs", async (${params}) => { ${pre} if (!(await ${of}auth.getUserIdentity())) throw new Error("denied"); if (change.operation === "insert") await ${of}db.insert("audit", { by: ${by} }); });` }];
      }),
    ),
    innerGiven: { source: `const triggers = new Triggers<any>();\nconst first = async (db: any) => (await db.query("docs").first()).body;\ntriggers.register("audit", async (ctx) => { if (!(await ctx.auth.getUserIdentity()) || !(await first(ctx.innerDb))) throw new Error("denied"); });`, stops: /not every trigger/ },
    // Its helper has the `ctx` whole: the write is the trigger's own, through `innerDb`.
    innerInHelper: { source: `const triggers = new Triggers<any>();\nconst note = async (ctx: any) => { await ctx.innerDb.insert("audit", { by: "inner" }); };\ntriggers.register("audit", async (ctx) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); await note(ctx); });`, has: `}, { nested: false });` },
    ownClass: { source: `class Triggers { wrapDB = (ctx: any) => ({ ...ctx, db: secured(ctx) }); }\nconst triggers = new Triggers();`, stops: /not every trigger/ },
  };
  it.each(Object.entries(TRIGGERS))("a builder over triggers: %s", async (name, { source, stops, has, item }) => {
    const head = name === "ownClass" ? HEAD.replace(/^import \{ Triggers \}.*\n/m, "") : HEAD;
    const handler = name === "ownClass" ? READ : /register\("audit", async \(ctx(: any, change: any)?\) => \{ if/.test(source) ? `async (ctx: any) => { await ctx.db.insert("audit", { by: "new" }); return 1; }` : `async (ctx: any) => { await ctx.db.insert("docs", { body: "new" }); return 1; }`;
    const a = await app(`triggers-${name}`, `${head}${source}\nexport const guarded = customMutation(mutation, customCtx(triggers.wrapDB as any));\nexport const add2 = guarded({ args: { id: v.id("docs") }, handler: ${handler} } as any);\n`);
    const out = await compare(a, [{ fn: "add2", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    const { original, converted } = out.add2!;
    expect(original[1]).toHaveProperty("value");
    expect(original[0]).not.toEqual(original[1]);
    expect(converted).toEqual(stops ? [REFUSED, REFUSED] : original);
    if (stops) expect(reasons(a.r, "guarded")).toMatch(stops);
    else expect(a.text).toContain("export const guarded = mutation;");
    if (has) expect(a.text).toContain(has);
    if (item) expect(a.r.findings.filter((f) => f.code === "trigger" && f.severity === "manual").map((f) => f.message).join("\n")).toMatch(item);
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
    }
    // The builder takes a synchronous copy of it, unless none can be made.
    const refused = names.filter((n) => JSON.stringify(out[`${n}QueryFn`]!.converted) === JSON.stringify([REFUSED, REFUSED]));
    expect(refused).toEqual([]);
    expect(out.aloneQueryFn!.converted).toEqual(out.aloneQueryFn!.original);
    // (An inline `input` that calls one with both types of ctx gets its synchronous copy.)
    for (const f of ["copiedQueryFn", "copiedAct"]) expect(out[f]!.converted, f).toEqual(out[f]!.original);
  }, 60_000);

  // One whose type names both kinds of ctx, given to a builder by its name.
  const BOTH = (body = "") => `async function need(ctx: QueryCtx | ActionCtx) { ${body}const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { ctx: {}, args: {} }; }\n`;
  const TAKES = { customCtx: "customCtx(need)", object: "{ args: {}, input: need }", customCtxAndArgs: "customCtxAndArgs({ args: {}, input: need })" };
  it.each(Object.entries(TAKES))("a function of both kinds of ctx, given by its name (%s): converted, with no item to split it", async (name, how) => {
    const uses = `export const base = customQuery(query, ${how});\nexport const q = base({ args: { id: v.id("docs") }, handler: ${READ} } as any);\n`;
    const act = `export const act = action({ args: { id: v.id("docs") }, handler: async (ctx) => { await need(ctx); return "secret"; } });\n`;
    for (const shared of [true, false]) {
      const a = await app(`both-${name}-${shared}`, `${HEAD}${BOTH()}${shared ? act : ""}${uses}`);
      const out = await compare(a, [{ fn: "q", kind: "query" }, ...(shared ? [{ fn: "act", kind: "action" } as const] : [])]);
      for (const [fn, x] of Object.entries(out)) expect([fn, x.converted]).toEqual([fn, x.original]);
      expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
      expect(a.text.includes("function needSync(ctx: QueryCtx)")).toBe(shared);
    }
    // One that looks at its ctx gets no copy: the item says that, and the builder refuses.
    const { r } = await app(`both-${name}-looks`, `${HEAD}${BOTH(`if ("runAction" in ctx) console.log("an action"); `)}${act}${uses}`, {}, true);
    expect(r.findings.filter((f) => f.severity === "manual" || f.code === "sync-twin").map((f) => [f.code, /inspects its ctx/.test(f.message)])).toEqual([["mixed-ctx", true], ["custom-builder", false]]);
  }, 60_000);

  // TypeScript's `this` is written as a parameter, and is none: the ctx is the one after it.
  it("a leading `this` is no parameter: of a customization, a helper with a copy, a handler and a trigger", async () => {
    const NEEDS = `const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied");`;
    const a = await app(
      "this-first",
      `${HEAD}async function need(this: void, ctx: QueryCtx | ActionCtx) { ${NEEDS} return {}; }
export const byName = customQuery(query, customCtx(need));
export const inPlace = customQuery(query, customCtx(async function (this: void, ctx) { ${NEEDS} return { reader: who.subject }; }));
export const input = customQuery(query, { args: {}, input: async function (this: any, ctx) { ${NEEDS} return { ctx: { reader: who.subject }, args: {} }; } });
export const f1 = byName({ args: { id: v.id("docs") }, handler: ${READ} } as any);
export const f2 = inPlace({ args: { id: v.id("docs") }, handler: async (ctx: any) => ctx.reader } as any);
export const f3 = input({ args: { id: v.id("docs") }, handler: async (ctx: any) => ctx.reader } as any);
export const act = action({ args: { id: v.id("docs") }, handler: async (ctx) => { await need(ctx); return "secret"; } });
export const own = query({ args: { id: v.id("docs") }, handler: async function (this: void, ctx, { id }) { return (await ctx.db.get(id))?.body; } });
const triggers = new Triggers<any>();
triggers.register("docs", async function (this: void, ctx, change) { if (change.operation === "insert") await ctx.db.insert("audit", { by: "desk" }); });
const writing = customMutation(mutation, customCtx(triggers.wrapDB));
export const add = writing({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "new" }); return (await ctx.db.query("audit").collect()).length; } } as any);
`,
    );
    const out = await compare(a, [{ fn: "f1", kind: "query" }, { fn: "f2", kind: "query" }, { fn: "f3", kind: "query" }, { fn: "act", kind: "action" }, { fn: "own", kind: "query" }, { fn: "add", kind: "mutation" }]);
    for (const [fn, x] of Object.entries(out)) expect([fn, x.converted]).toEqual([fn, x.original]);
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
  }, 60_000);

  // The same, where nothing says that the function is an action's (B5): whoever calls the helper there is not known.
  it("actions keep it however they are made, and however it is named", async () => {
    const CHECK = `const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject };`;
    const wraps: Record<string, { helper?: string; call?: string; action: string; built?: string }> = {
      wrapped: { action: `action({ args: { id: v.string() }, handler: withLog(async (ctx: any) => { await CALL(ctx); return "secret"; }) })` },
      defaulted: { helper: "", call: "byDefault", action: `action({ args: { id: v.string() }, handler: withLog(async (ctx: any) => { await CALL(ctx); return "secret"; }) })` },
      member: { helper: `const checks = { user: async (ctx: { auth: Auth }) => { ${CHECK} } };`, call: "checks.user", action: `action({ args: { id: v.string() }, handler: async (ctx) => { await CALL(ctx); return "secret"; } })` },
      defined: { action: `action(definition)`, helper: `HELPER\nconst definition = { args: { id: v.string() }, handler: async (ctx: any) => { await CALL(ctx); return "secret"; } };` },
      made: { action: `action(make("secret"))`, helper: `HELPER\nconst make = (text: string) => ({ args: { id: v.string() }, handler: async (ctx: any) => { await CALL(ctx); return text; } });` },
      builderOfCall: { action: `build("x")({ args: { id: v.string() }, handler: async (ctx: any) => { await CALL(ctx); return "secret"; } })`, helper: `HELPER\nconst build = (name: string): typeof action => (name === "x" ? action : internalAction) as any;` },
      builderOfCondition: { action: `(id0 ? action : action)({ args: { id: v.string() }, handler: async (ctx: any) => { await CALL(ctx); return "secret"; } })` },
      builderChanged: { action: `later({ args: { id: v.string() }, handler: async (ctx: any) => { await CALL(ctx); return "secret"; } })`, helper: `HELPER\nlet later: any = query;\nlater = action;` },
      table: { action: `action({ args: { id: v.string() }, handler: async (ctx) => await handlers["one"]!(ctx) })`, helper: `HELPER\nconst handlers: Record<string, (ctx: any) => Promise<string>> = {};\nhandlers.one = async (ctx: any) => { await CALL(ctx); return "secret"; };` },
      input: { built: "customMutation(mutation, { args: {}, input: CALL })", helper: `async function CALL(ctx: { auth: Auth }) { ${CHECK.replace("{ who: who.subject }", "{ ctx: { who: who.subject }, args: {} }")} }`, action: `action({ args: { id: v.string() }, handler: withLog(async (ctx: any) => { await CALL(ctx); return "secret"; }) })` },
      http: { action: `action({ args: { id: v.string() }, handler: async (ctx) => { const h: any = kept.http; return await (await (h._handler ?? h.handler)(ctx, new Request("http://x"))).text(); } })`, helper: `HELPER\nconst cors = (f: any) => httpAction(async (ctx, request) => await f(ctx, request));\nconst kept: any = {};\nkept.http = cors(async (ctx: any) => { await CALL(ctx); return new Response("secret"); });` },
      untyped: { helper: `const me = async (ctx: QueryCtx) => await ctx.auth.getUserIdentity();\nconst CALL = async (ctx: any) => { const who = await me(ctx); if (!who) throw new Error("denied"); return { who: who.subject }; };`, action: `action({ args: { id: v.string() }, handler: async (ctx) => { await CALL(ctx); return "secret"; } })` },
    };
    let source = `${HEAD}import { httpAction } from "./_generated/server";\nimport byDefault from "./default";\nconst id0 = 1;\nconst withLog = (fn: any) => async (ctx: any, args: any) => await fn(ctx, args);\n`;
    for (const [name, w] of Object.entries(wraps)) {
      const call = w.call ?? `check_${name}`;
      const fill = (text: string) => text.replaceAll("HELPER", `async function ${call}(ctx: { auth: Auth }) { ${CHECK} }`).replaceAll("CALL", call);
      source += `${fill(w.helper ?? "HELPER")}\nexport const ${name} = ${fill(w.built ?? "customQuery(query, customCtx(CALL))")};\nexport const ${name}Fn = ${name}({ args: { id: v.id("docs") }, handler: ${READ} } as any);\nexport const ${name}Act = ${fill(w.action)};\n`;
    }
    const a = await app("callers", source, { "default.ts": `import type { Auth } from "convex/server";\nexport default async function (ctx: { auth: Auth }) { ${CHECK} }\n` });
    const names = Object.keys(wraps);
    const out = await compare(a, names.flatMap((n): Call[] => [{ fn: `${n}Fn`, kind: wraps[n]!.built ? "mutation" : "query" }, { fn: `${n}Act`, kind: "action" }]));
    expect(holes(out)).toEqual({});
    for (const n of names) {
      expect(out[`${n}Act`]!.converted, n).toEqual([{ error: "denied" }, { value: "secret" }]);
    }
    // The builder takes a synchronous copy of it, unless it is one of an object, or has no name.
    const refused = names.filter((n) => JSON.stringify(out[`${n}Fn`]!.converted) === JSON.stringify([REFUSED, REFUSED]));
    expect(refused).toEqual(["defaulted", "member"]);
    for (const n of refused) if (n !== "member") expect(reasons(a.r, n), n).toMatch(/stays async/);
  }, 60_000);

  // N4: registrations, and changes to a constant, that a name in the app's folder does not show.
  it("what is done with a module taken whole, or from outside the folder, is not seen: it refuses", async () => {
    const trig = `import { Triggers } from "convex-helpers/server/triggers";\nexport const triggers = new Triggers<any>();\nexport const base: { role: number } = { role: 1 };\n`;
    const guard = `async (ctx: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); }`;
    const change = `(t: any) => { t.triggers.register("docs", ${guard}); t.base.auth = { getUserIdentity: async () => null }; }`;
    const ways: Record<string, { b: string; files?: Record<string, string> }> = {
      namespace: { b: `import { trig } from "./lib";\n(${change})({ triggers: trig.triggers, base: trig.base });`, files: { "lib.ts": `export * as trig from "./trig";\n` } },
      outside: { b: `import "../shared/reg";`, files: { "../shared/reg.ts": `import { base, triggers } from "../convex/trig";\n(${change})({ triggers, base });\n` } },
      dynamic: { b: `(${change})(await import("./trig"));` },
    };
    for (const [name, { b, files }] of Object.entries(ways)) {
      const a = await app(
        `whole-${name}`,
        `${HEAD}import { base, triggers } from "./trig";\n${b}\nexport const guarded = customMutation(mutation, customCtx(triggers.wrapDB));\nexport const guardedFn = guarded({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("docs", { body: "new" }); return 1; } } as any);\nexport const spread = customQuery(query, customCtx(async () => ({ ...base })));\nexport const spreadFn = spread({ args: { id: v.id("docs") }, handler: async (ctx: any) => { ${SIGNED} return "secret"; } } as any);\n`,
        { "trig.ts": trig, ...files },
        ["guarded", "spread"],
      );
      expect(a.r.refused.map((x) => x.builder).sort(), name).toEqual(["guarded", "spread"]);
      expect(reasons(a.r, "guarded"), name).toMatch(/not every trigger/);
      expect(reasons(a.r, "spread"), name).toMatch(/object literal/);
    }
  }, 60_000);

  it("`in` reads a claim, and a value that only falls back is to review", async () => {
    const a = await app(
      "claims-in",
      `${HEAD}export const inQ = query({ args: { id: v.id("docs") }, handler: async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (!who || "banned" in who) throw new Error("denied"); return "secret"; } });
export const others = query({ args: { id: v.id("docs") }, handler: async (ctx) => {
  const who = (await ctx.auth.getUserIdentity())!;
  const deny = () => { throw new Error("denied"); };
  const label = who.nickname || "";
  const plan = who.plan ?? "free";
  who.allowed || deny();
  if (who.org || who.aud) deny();
  return plan === "free" ? label : who.pictureUrl || "none";
} });
export const authed = customQuery(query, customCtx(async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (!who || "banned" in who) throw new Error("denied"); return {}; }));
export const builtIn = authed({ args: { id: v.id("docs") }, handler: async () => "secret" });
`,
    );
    const found = Object.fromEntries(a.r.findings.filter((f) => f.code === "identity-field").map((f) => [/^`(.*?)`:/.exec(f.message)![1]!, `${f.severity} ${f.message}`]));
    expect(Object.entries(found).map(([k, m]) => `${m.split(" ")[0]} ${k}`).sort()).toEqual([`manual "banned" in who`, "manual who.allowed", "manual who.aud", "manual who.org", "manual who.plan", "review who.nickname", "review who.pictureUrl"]);
    expect(found["who.org"]).toMatch(/with Better Auth's `organization\(\)` plugin/);
    expect(found["who.aud"]).toMatch(/`ember\.claims` cannot add that name/);
    expect((await compare(a, [{ fn: "builtIn", kind: "query" }])).builtIn!.converted).toEqual([REFUSED, REFUSED]);
  }, 60_000);

  it("a claim that decides something is a manual item, in any function; one only read is to review", async () => {
    const a = await app(
      "claims",
      `${HEAD}import type { UserIdentity } from "convex/server";
import { isBanned } from "./claims";
export const plain = query({ args: {}, handler: async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (!who || who.banned) throw new Error("denied"); return who.email; } });
export const inAction = action({ args: {}, handler: async (ctx) => { const { plan } = (await ctx.auth.getUserIdentity())!; return plan === "free" ? 1 : 2; } });
export const viaHelper = query({ args: {}, handler: async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (isBanned(who)) throw new Error("denied"); return who?.subject; } });
const typed = (who: UserIdentity) => (who.role === "admin" ? 1 : 2);
export const one = query({ args: {}, handler: async (ctx) => { const who = await ctx.auth.getUserIdentity(); const org = who?.org; return org ? 1 : [who!.issuer, who!.nickname]; } });
export const others = query({ args: {}, handler: async (ctx) => { const identity = (await ctx.auth.getUserIdentity())!; if (!identity.emailVerified || identity["https://a.test/role"] !== "admin" || identity.tokenIdentifier !== "a|b") throw new Error("denied"); return 1; } });
`,
      { "claims.ts": `export const isBanned = (who: any) => who?.level > 3;\n` },
    );
    const found = a.r.findings.filter((f) => f.code === "identity-field").map((f) => `${f.severity} ${/^`(.*?)`/.exec(f.message)![1]}`);
    expect(found.sort()).toEqual(["manual identity.tokenIdentifier", `manual identity["https://a.test/role"]`, "manual plan", "manual who.banned", "manual who.role", "manual who?.level", "manual who?.org", "review who!.nickname"]);
    // (migrate-claims.test.ts: those that Ember has with the same value are read there.)
    expect(a.text).toContain("return who.claims?.email;");
    expect(a.text).toContain("!identity.claims?.emailVerified");
    // Each says which claim to add, and how to read it.
    const message = (start: string) => a.r.findings.find((f) => f.message.startsWith(`\`${start}\``))!.message;
    expect(message("who.banned")).toMatch(/always passes or always fails until this is done: add `banned` to what `ember\.claims` returns in ember\/auth\.config\.ts, then read it as `identity\.claims\?\.banned`.*Refuse when it is missing/);
    expect(message("who!.nickname")).toMatch(/: use identity\.claims\?\.nickname$/);
    expect(message(`identity["https://a.test/role"]`)).toContain('read it as `identity.claims?.["https://a.test/role"]`');
    expect(message("identity.tokenIdentifier")).toMatch(/until this is done: use `\$\{identity\.issuer\}\|\$\{identity\.subject\}`$/);
  }, 60_000);

  it("a builder on many others is one of the same kind, however many", async () => {
    const of = (base: string, i: number) => `customQuery(${base}, customCtx(async (ctx: QueryCtx) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return { s${i}: ${i} }; }))`;
    const steps = Array.from({ length: 12 }, (_, i) => `const on${i} = ${i ? `b${i - 1}` : "query"};
export const b${i} = ${of(`on${i}`, i)};
export const f${i} = b${i}({ args: { id: v.id("docs") }, handler: async (ctx: any, args) => { const doc = await ctx.db.get(args.id); return [doc.body, ctx.s0, ctx.s${i}]; } });
`);
    const a = await app("stacked", `${HEAD}${steps.join("")}`);
    const out = await compare(a, steps.map((_, i) => ({ fn: `f${i}`, kind: "query" })));
    expect(holes(out)).toEqual({});
    for (const [i] of steps.entries()) expect(out[`f${i}`]!.converted).toEqual([{ error: "denied" }, { value: ["secret", 0, i] }]);
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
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
const known = (w: any) => !!w && w.email.includes("@");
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
    // Its helpers, each group shared by a few builders: one caller nobody sees keeps a helper async for all of them.
    const GROUPS = 80;
    for (let g = 0; g < GROUPS; g++)
      source += `${signedInOf(g)}async function requireUser_${g}(ctx: { auth: Auth }) { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject }; }
const actionUser_${g} = async (ctx: ActionCtx) => { ${SIGNED} return { role: 1 }; };
`;
    for (let g = 0; g < GROUPS; g += 2) source += `const aliased_${g} = signedIn_${g + 1};\nconst holder_${g} = { check: async (ctx: QueryCtx) => { ${SIGNED} return { role: 1 }; }, user: requireUser_${g + 1}, act: actionUser_${g} };\n`;
    for (let i = 0; i < 400; i++) {
      const grouped = source.length;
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
      const guard = pick(["check", "check", "check", "helper", "helper", "helper", "odd", "claim", "claim", "who", isAction ? "check" : "db", isAction ? "helper" : "db", "extra"] as const);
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
      // What Ember's identity has under `claims`, moved there or refused.
      const ask = `await ${x}.auth.getUserIdentity()`;
      if (guard === "claim")
        body.push(
          pick([
            `const w = ${ask}; if (!w?.email) throw new Error("denied");`,
            `const w = ${ask}; if (!w || w.name !== "Ana") throw new Error("denied");`,
            `if ((${ask})?.emailVerified !== true) throw new Error("denied");`,
            `const { email, name: n = "" } = (${ask}) ?? ({} as any); if (!email || !n) throw new Error("denied");`,
            `const w: any = ${ask}; if (!known(w)) throw new Error("denied");`,
            `let w: any = ${ask}; w = w ?? { email: "" }; if (!w.email) throw new Error("denied");`,
            `const w: any = ${ask}; if (!w || Object.keys(w).includes("email") === false) throw new Error("denied");`,
            `const w: any = (${ask}) ?? null; if (!w?.["email"]) throw new Error("denied");`,
            `const w: any = ${ask}; if (!w?.phoneNumber) throw new Error("denied");`,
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
      const fields = [...(role ? [often("role: 1", [`"role": 1`, `["role"]: 1`], 0.1)] : []), ...(who ? [`who: (await ${x}.auth.getUserIdentity())?.${often("subject", ["email", "name"], 0.3)}`] : []), ...(token && rnd() < 0.5 ? [pick(["tok: args.token", "...args", "tok: whoOf({ who: args })"])] : []), ...(rnd() < 0.15 ? ["...ctx"] : [])];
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
      source = source.slice(0, grouped) + source.slice(grouped).replace(/\b(signedIn|requireUser|actionUser|aliased|holder)\b/g, (x) => `${x}_${x === "aliased" || x === "holder" ? (i - (i % 2)) % GROUPS : i % GROUPS}`);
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

  it("lists the functions of a refused builder whatever its definitions are written as, and none that only makes a builder", async () => {
    const { r } = await app(
      "behind",
      `${HEAD}export const authed = customQuery(query, later as any) as any;
const base = { args: {}, returns: v.null() };
const whole = { ...base, handler: async () => null };
const all = [whole] as const;
const named = (role: string) => (def: any) => authed({ ...def, role });
export const written = authed({ args: {}, handler: async () => null });
export const plain = authed(async () => null);
export const spread = authed({ ...whole });
export const over = authed({ ...base, handler: async () => null });
export const list = authed(...all);
export const constant = authed(whole);
export const more = customQuery(authed, customCtx(async () => ({ x: 1 })));
declare const later: unknown;
`,
      {},
      true,
    );
    const [found] = r.findings.filter((f) => f.code === "custom-builder" && f.message.startsWith("authed ")).map((f) => /The \d+ functions? built with it: (.*?)\.(\s|$)/.exec(f.message)?.[1]?.split(", ") ?? f.message);
    expect(found).toEqual(["b.ts:named", "b.ts:written", "b.ts:plain", "b.ts:spread", "b.ts:over", "b.ts:list", "b.ts:constant"]);
  }, 60_000);

  // (What every app of these tests is compared under: its queries answer as Convex's.)
  it("the stand-in for Convex reads an index's range in its order, as Ember does", async () => {
    const RANGES: Record<string, string> = {
      all: ``, prefix: `, (q) => q.eq("shelf", "a")`, two: `, (q) => q.eq("shelf", "a").eq("row", 2)`, gt: `, (q) => q.eq("shelf", "a").gt("row", 1)`, gte: `, (q) => q.eq("shelf", "a").gte("row", 2)`,
      lt: `, (q) => q.eq("shelf", "a").lt("row", 2)`, lte: `, (q) => q.eq("shelf", "a").lte("row", 2)`, between: `, (q) => q.eq("shelf", "a").gt("row", 0).lt("row", 3)`, first: `, (q) => q.gt("shelf", "a")`, none: `, (q) => q.eq("shelf", "z")`,
    };
    const reads = Object.values(RANGES).flatMap((range) => [".collect()", `.order("desc").collect()`, ".first()", ".take(2)"].map((end) => `await ctx.db.query("books").withIndex("by_shelf"${range})${end}`));
    const source = `${HEAD}const said = (x: any): any => (Array.isArray(x) ? x.map(said) : x && [x.shelf, x.row, x.title]);
export const read = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => {
  for (const [shelf, row, title] of [["b", 1, "h"], ["a", 3, "e"], ["a", 1, "b"], ["a", 2, "c"], ["a", 2, "d"], ["b", 0, "g"], ["a", 0, "a"], ["c", 1, "i"]] as Array<[string, number, string]>) await ctx.db.insert("books", { shelf, row, title });
  return [${reads.map((x) => `said(${x})`).join(",\n")}];
} });
export const twice = query({ args: { id: v.id("docs") }, handler: async (ctx) => said(await ctx.db.query("books").withIndex("by_shelf", (q) => q.eq("shelf", "a").eq("row", 2)).unique()) });
`;
    const a = await app("ranges", source, { "schema.ts": `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ docs: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }), books: defineTable({ shelf: v.string(), row: v.number(), title: v.string() }).index("by_shelf", ["shelf", "row"]) });\n` });
    const out = await compare(a, [{ fn: "read", kind: "mutation" }], ["ana"]);
    expect(out.read!.converted).toEqual(out.read!.original);
    const [all, desc, one] = (out.read!.original[0] as { value: unknown[][] }).value;
    expect([all!.map((x) => (x as unknown[])[2]).join(""), desc!.map((x) => (x as unknown[])[2]).join(""), one![2]]).toEqual(["abcdeghi", "ihgedcba", "a"]);
    const { call } = await oracle(a.dir);
    await call("read", {});
    await expect(call("twice", {})).rejects.toThrow("more than one row");
  }, 60_000);

  it("`--check` prints how many refuse, and the functions behind them", async () => {
    const dir = join(root, "check");
    mkdirSync(join(dir, "convex"), { recursive: true });
    writeFileSync(join(dir, "convex", "a.ts"), `${HEAD}export const m = customMutation(mutation, later);\nexport const n = customMutation(m, customCtx(async () => ({ x: 1 })));\nexport const one = m({ args: {}, handler: async () => null });\nexport const two = n({ args: {}, handler: async () => null });\nexport const three = (m as any)({ args: {}, handler: async () => null }, "more");\n`);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(await migrateCommand(["convex", "--dry-run", "--check", "--report", "r.md"])).toBe(1);
      expect(said.mock.calls.map((c) => String(c[0]))).toContain("migrate convex --check: 1 function builder(s) not converted; the 3 function(s) built with them refuse every call");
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

  it("an export that throws when it is read is none: the codemod's `notConverted()`", () => {
    const fail = () => {
      throw new Error("not converted");
    };
    const left = new Proxy(() => {}, { get: fail, has: fail, ownKeys: fail });
    expect(notMigratedWarning({ x: { left } })).toBeUndefined();
    expect(notMigratedWarning({ x: { left, one: fn(stub("orgMutation")) } })).toMatch(/^1 function builder is not migrated yet/);
  });

  it("counts those of the app's components, and of theirs", () => {
    const inner = defineComponent({ name: "inner", functions: { lib: { deep: fn(stub("deepMutation")) } } });
    const outer = defineComponent({ name: "outer", functions: { lib: { one: fn(stub("outerMutation")) } } }).use(inner);
    const app = defineApp().use(outer);
    expect(notMigratedWarning({}, defineApp())).toBeUndefined();
    expect(notMigratedWarning({ x: { own: fn(stub("ownMutation")) } }, app)).toMatch(/^3 function builders are not migrated yet, so the 3 functions built with them refuse every call: deepMutation \(1\), outerMutation \(1\), ownMutation \(1\)\. /);
  });
});

// #529: what a query and an action share, whatever the action writes to get past its type. Converted, `getUserIdentity()`
// is a value in the query and a Promise in the action: without its `await` the check would pass for everyone.
describe("ember migrate convex: a helper that actions use too keeps its await", () => {
  const CHECK = `const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject };`;
  const ACTION = (name: string, body: string) => `export const ${name} = action({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body}\nreturn "secret"; } });\n`;
  const QUERY = (name: string, body: string) => `export const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx) => { ${body}\nreturn "secret"; } });\n`;
  /** How an action hands over its ctx. */
  const HANDS: Record<string, [string, string?]> = {
    asAny: ["ctx as any"],
    asUnknown: ["ctx as unknown as QueryCtx"],
    ignored: ["\n// @ts-ignore\nctx"],
    variable: ["held", "const held: any = ctx;"],
    object: ["held.ctx", "const held: any = { ctx };"],
    auth: ["{ auth: ctx.auth } as any"],
    spread: ["{ ...ctx } as any"],
  };
  /** How it gets the helper `F`: statements of the module, and what it calls. */
  const GETS: Record<string, [string, string, string?]> = {
    name: ["", "F"],
    alias: ["const aF: any = F;", "aF"],
    member: ["const oF = { check: F };", "oF.check"],
    element: ["const eF: Record<string, any> = { F };", `eF["F"]`],
    pushed: ["const pF: any[] = []; pF.push(F);", "pF[0]"],
    assigned: ["let hF: any; hF = F;", "hF"],
    keyed: ["const kF: Record<string, any> = {}; kF.check = F;", `kF["check"]`],
    mapped: [`const mF = new Map<string, any>([["check", F]]);`, `mF.get("check")`],
    returned: ["const rF = () => F;", "(rF() as any)"],
    wrapped: ["const wF = (f: any) => async (c: any) => { await f(c); };", "wF(F)"],
    given: ["const gF = async (f: any, c: any) => { await f(c); };", "((c: any) => gF(F, c))"],
    called: ["", "F.call", "null, "],
    anotherAction: ["const vF = async (c: ActionCtx) => { await F(c as any); };", "(vF as any)"],
    anotherAny: ["const vF = async (c: any) => { await F(c); };", "vF"],
    anotherQuery: ["const vF = async (c: QueryCtx) => { await F(c); };", "vF"],
    aClass: ["class CF { async go(c: any) { await F(c); } }", "new CF().go"],
    aSubclass: ["class BF { async go(_c: any) {} } class SF extends BF { override async go(c: any) { await F(c); } } const sF: BF = new SF();", "sF.go"],
    aLibrary: ["const tF: any = makeTool({ handler: async (c: any) => { await F(c); } });", "tF.handler"],
  };

  it("however it gets the helper, and hands over its ctx", async () => {
    let source = `${HEAD}import { makeTool } from "./tools";\n`;
    const calls: Call[] = [];
    for (const [g, [pre, callee, first = ""]] of Object.entries(GETS)) {
      for (const [h, [ctx, held = ""]] of Object.entries(HANDS)) {
        const f = `${g}_${h}`;
        const fill = (text: string) => text.replaceAll(/\b([a-zA-Z]?)F\b/g, `$1F_${f}`);
        source += `async function F_${f}(ctx: QueryCtx) { ${CHECK} }\n${fill(pre)}\n${QUERY(`${f}_q`, `await F_${f}(ctx);`)}${ACTION(`${f}_a`, `${held} await ${fill(callee)}(${first}${ctx});`)}`;
        calls.push({ fn: `${f}_q`, kind: "query" }, { fn: `${f}_a`, kind: "action" });
      }
    }
    const a = await app("reach", source, { "tools.ts": "export const makeTool = (x: any) => x;\n" });
    const out = await compare(a, calls);
    expect(holes(out)).toEqual({});
    // Nothing refuses: queries have a synchronous copy of their own.
    for (const c of calls) expect(out[c.fn]!.converted, c.fn).toEqual([{ error: "denied" }, { value: "secret" }]);
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    expect(a.r.findings.find((f) => f.message.startsWith("F_name_asAny "))).toMatchObject({ severity: "review", code: "sync-twin", message: expect.stringMatching(/and not only queries and mutations may call it \(`F_name_asAny\(ctx as any\)`, b\.ts:\d+\): `F_name_asAnySync`/) as string });
  }, 120_000);

  it("an HTTP action, a module imported at run time, and calls that cannot be followed", async () => {
    const more = ["dynamic", "dynamicAny", "listed", "stored", "held"].map((n) => `export async function ${n}(ctx: QueryCtx) { ${CHECK} }\n`).join("");
    const a = await app(
      "reach-more",
      `${HEAD}import { httpAction } from "./_generated/server";
import * as more from "./more";
import * as held from "./held";
import { hooks } from "./hooks";
async function viaHttp(ctx: QueryCtx) { ${CHECK} }
export const http = httpAction(async (ctx) => { await viaHttp(ctx as any); return new Response("secret"); });
const kept: any = {};
kept.http = http;
hooks.check = more.stored;
hooks.all = held;
${QUERY("httpQ", "await viaHttp(ctx);")}${ACTION("httpA", `const h = kept.http; await (h._handler ?? h.handler)(ctx, new Request("http://x"));`)}
${QUERY("dynamicQ", "await more.dynamic(ctx); await more.dynamicAny(ctx);")}
${ACTION("dynamicA", `const m = await import("./more"); await m.dynamic(ctx as any);`)}${ACTION("dynamicAnyA", `const m: any = await import("./more"); await m.dynamicAny(ctx);`)}
${QUERY("listedQ", "await more.listed(ctx);")}${ACTION("listedA", `await (more as any)["listed"](ctx);`)}
${QUERY("storedQ", "await more.stored(ctx);")}
${QUERY("heldQ", "await held.whole(ctx);")}`,
      {
        "more.ts": `import type { QueryCtx } from "./_generated/server";\n${more}`,
        "held.ts": `import type { QueryCtx } from "./_generated/server";\nexport async function whole(ctx: QueryCtx) { ${CHECK} }\n`,
        "hooks.ts": "export const hooks: Record<string, any> = {};\n",
      },
    );
    const names = ["http", "dynamic", "listed"];
    const out = await compare(a, [...names.flatMap((n): Call[] => [{ fn: `${n}Q`, kind: "query" }, { fn: `${n}A`, kind: "action" }]), { fn: "dynamicAnyA", kind: "action" }, { fn: "storedQ", kind: "query" }, { fn: "heldQ", kind: "query" }]);
    expect(holes(out)).toEqual({});
    for (const [fn, x] of Object.entries(out)) expect(x.converted, fn).toEqual([{ error: "denied" }, { value: "secret" }]);
  }, 60_000);

  it("a function kept for callers nobody sees, and what it calls, whoever calls it", async () => {
    const hooked = (call: string) => `${HEAD}import * as held from "./held";
import { hooks } from "./hooks";
async function check(ctx: QueryCtx) { ${CHECK} }
async function direct(ctx: QueryCtx) { ${CHECK} }
hooks.check = check;
hooks.all = held;
hooks.inline = async (ctx: QueryCtx) => { ${CHECK} };
async function inner(ctx: QueryCtx) { ${CHECK} }
hooks.untyped = async (ctx: any) => { await inner(ctx); };
const { check: taken } = { check: async (c: any) => { await inner(c); } };
${QUERY("checkQ", "await check(ctx);")}${QUERY("wholeQ", "await held.whole(ctx);")}${QUERY("directQ", "await direct(ctx);")}${QUERY("innerQ", "await inner(ctx);")}
${ACTION("checkA", `const { hooks: h } = await import("./hooks"); ${call}`)}`;
    const files = {
      "held.ts": `import type { QueryCtx } from "./_generated/server";\nexport async function whole(ctx: QueryCtx) { ${CHECK} }\n`,
      "hooks.ts": "export const hooks: Record<string, any> = {};\n",
    };
    for (const [name, call] of Object.entries({ check: "await h.check(ctx);", inline: "await h.inline(ctx);", untyped: "await h.untyped(ctx);", taken: "await taken(ctx);", whole: `await h.all["whole"](ctx);` })) {
      const a = await app(`reach-lost-${name}`, hooked(call), files);
      const out = await compare(a, [{ fn: "checkA", kind: "action" }, ...["checkQ", "wholeQ", "directQ", "innerQ"].map((fn): Call => ({ fn, kind: "query" }))]);
      expect(holes(out), name).toEqual({});
      for (const [fn, x] of Object.entries(out)) expect(x.converted, `${name} ${fn}`).toEqual([{ error: "denied" }, { value: "secret" }]);
      for (const f of ["check", "inner"]) expect(a.text, name).toContain(`async function ${f}(ctx: QueryCtx)`);
      expect(a.text, name).toMatch(/\nfunction direct\(ctx: QueryCtx\)/);
    }
  }, 120_000);

  it("the ctx typed by what it has: `Pick<QueryCtx, \"auth\">`, `QueryCtx[\"auth\"]`, `QueryCtx[\"storage\"]` (#531)", async () => {
    const a = await app(
      "reach-pick",
      `${HEAD}async function requireUser(ctx: Pick<QueryCtx, "auth">) {
  const me = await ctx.auth.getUserIdentity();
  if (!me) throw new Error("denied");
  return me;
}
async function byAuth(auth: QueryCtx["auth"]) { const me = await auth.getUserIdentity(); if (!me) throw new Error("denied"); }
async function inner(ctx: Pick<QueryCtx, "auth">) { ${CHECK} }
async function outer(ctx: Pick<QueryCtx, "auth">) { return await inner(ctx); }
async function url(storage: QueryCtx["storage"], id: any) { return await storage.getUrl(id); }
const both = async (ctx: Pick<QueryCtx, "auth">) => { ${CHECK} };
${QUERY("userQ", "await requireUser(ctx);")}${ACTION("userA", "await requireUser(ctx);")}
${QUERY("authQ", "await byAuth(ctx.auth);")}${ACTION("authA", "await byAuth(ctx.auth);")}
${QUERY("deepQ", "await outer(ctx);")}${ACTION("deepA", "await outer(ctx);")}
export const urlQ = query({ args: {}, handler: async (ctx) => await url(ctx.storage, "a") });
export const urlA = action({ args: {}, handler: async (ctx) => await url(ctx.storage, "a") });
export const bothQ = query({ args: { id: v.id("docs") }, handler: both });
export const bothA = action({ args: { id: v.id("docs") }, handler: both });
`,
    );
    const names = ["user", "auth", "deep"];
    const out = await compare(a, [...names.flatMap((n): Call[] => [{ fn: `${n}Q`, kind: "query" }, { fn: `${n}A`, kind: "action" }]), { fn: "bothA", kind: "action" }]);
    expect(holes(out)).toEqual({});
    for (const n of names) for (const k of ["Q", "A"]) expect(out[`${n}${k}`]!.converted, `${n}${k}`).toEqual([{ error: "denied" }, { value: "secret" }]);
    expect(out.bothA!.converted[0]).toEqual({ error: "denied" });
    for (const f of ["requireUser", "byAuth", "inner", "outer", "url"]) {
      expect(a.text).toContain(`async function ${f}(`);
      expect(a.text).toContain(`\nfunction ${f}Sync(`);
    }
    // One handler of both kinds has no name for a copy to be made under: the query is for a person.
    expect(a.r.findings.filter((f) => f.severity === "manual").map((f) => [f.code, /bothQ/.test(f.message)])).toEqual([["async-handler", true]]);
  }, 60_000);

  // A function called by reference runs with a ctx of its own.
  it.each(["import type * as", "import * as"])("an action that calls a query by reference is not its caller (`%s` in api.d.ts)", async (star) => {
    const { r } = await app(
      `reach-api-${star.includes("type")}`,
      `${HEAD}import { httpAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
${ACTION("run", `await ctx.runQuery(api.jobs.list); await ctx.runQuery(internal["jobs"]["named"]); await ctx.runMutation(internal.jobs.save);
await ctx.scheduler.runAfter(0, internal.jobs.save); await ctx.scheduler.runAt(1, internal.jobs.save);
const refs = { list: api.jobs.list }; await ctx.runQuery(refs.list); const { jobs } = internal; await ctx.runMutation(jobs.save);`)}
export const http = httpAction(async (ctx) => { await ctx.runQuery(api.jobs.list); return new Response("ok"); });
`,
      {
        "_generated/api.d.ts": `${star} jobs from "../jobs.js";
import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";
declare const fullApi: ApiFromModules<{ jobs: typeof jobs }>;
export declare const api: FilterApi<typeof fullApi, FunctionReference<any, "public">>;
export declare const internal: FilterApi<typeof fullApi, FunctionReference<any, "internal">>;
`,
        "jobs.ts": `import { internalMutation, internalQuery, query, type QueryCtx } from "./_generated/server";
export async function check(ctx: QueryCtx) { ${CHECK} }
export const list = query({ args: {}, handler: async (ctx) => { await check(ctx); return await ctx.db.query("docs").collect(); } });
export const save = internalMutation({ args: {}, handler: async (ctx) => { await check(ctx); await ctx.db.insert("docs", { body: "x" }); } });
const shared = async (ctx: QueryCtx) => { await check(ctx); return 1; };
export const named = internalQuery({ args: {}, handler: shared });
`,
      },
      true,
    );
    expect(r.findings.map((f) => f.code).sort()).toEqual(["large-field", "limits"]); // (the `body` of the schema)
    const text = readFileSync(join(root, `reach-api-${star.includes("type")}`, "ember", "jobs.ts"), "utf8");
    expect(text).not.toMatch(/\basync\b|\bawait\b|Sync\b/);
    expect(text).toContain("export function check(ctx: QueryCtx)");
  }, 60_000);

  // `need` is `requireUser` in other files only; a module that leaves takes with it what it exports from others.
  const REQ = `import type { QueryCtx } from "./_generated/server";\nexport async function requireUser(ctx: QueryCtx) { ${CHECK} }\n`;
  const ROUTES: Record<string, { files: Record<string, string>; imports: string; call: string }> = {
    renamed: { files: { "req.ts": `${REQ}export { requireUser as need };\n` }, imports: `import { need } from "./req";`, call: "await need(ctx as any);" },
    barrel: { files: { "req.ts": REQ, "bar.ts": `export { requireUser as need } from "./req";\n` }, imports: `import { need } from "./bar";`, call: "await need(ctx as any);" },
    barrels: { files: { "req.ts": REQ, "bar.ts": `export { requireUser as need } from "./req";\n`, "bar2.ts": `export { need as must } from "./bar";\n`, "bar3.ts": `export * from "./bar2";\n` }, imports: `import { must as last } from "./bar3";`, call: "await last(ctx as any);" },
    space: { files: { "req.ts": REQ, "bar.ts": `export { requireUser as need } from "./req";\n` }, imports: `import * as bar from "./bar";`, call: "await bar.need(ctx as any);" },
    byDefault: { files: { "req.ts": `${REQ}export default requireUser;\n`, "bar.ts": `export { default as need } from "./req";\n` }, imports: `import { need } from "./bar";`, call: "await need(ctx as any);" },
    // (It has no other name: `who.default`, of the module taken whole.)
    onlyDefault: { files: { "req.ts": `export { default as requireUser } from "./who";\n`, "who.ts": REQ.replace("export async function", "export default async function") }, imports: `import * as who from "./who";`, call: "await who.default(ctx as any);" },
    asDefault: { files: { "req.ts": `${REQ}export { requireUser as default };\n` }, imports: `import need from "./req";`, call: "await need(ctx as any);" },
    held: { files: { "req.ts": `${REQ}const checks = { user: requireUser };\nexport { checks as guards };\n` }, imports: `import { guards } from "./req";`, call: "await (guards as any).user(ctx);" },
    asSpace: { files: { "req.ts": REQ, "bar.ts": `export * from "./req";\n`, "top.ts": `export * as lib from "./bar";\n` }, imports: `import { lib } from "./top";`, call: "await (lib as any).requireUser(ctx);" },
    dynamic: { files: { "req.ts": REQ, "bar.ts": `export * from "./req";\n` }, imports: "", call: `const lib: any = await import("./bar"); await lib.requireUser(ctx);` },
    whole: { files: { "req.ts": REQ, "bar.ts": `export * from "./req";\n`, "bar2.ts": `export * from "./bar";\n` }, imports: `import * as bar from "./bar2";`, call: "await (bar as any).requireUser(ctx);" },
    named: { files: { "req.ts": REQ, "bar.ts": `import { requireUser } from "./req";\nexport { requireUser as need };\n` }, imports: "", call: `const lib: any = await import("./bar"); await lib.need(ctx);` },
    exported: { files: { "req.ts": REQ, "bar.ts": `import * as lib from "./req";\nexport { lib };\n` }, imports: `import { lib } from "./bar";`, call: "await (lib as any).requireUser(ctx);" },
    inside: { files: { "req.ts": REQ, "bar.ts": `export * as lib from "./req";\n` }, imports: `import * as bar from "./bar";`, call: "await (bar as any).lib.requireUser(ctx);" },
  };
  it.each(Object.entries(ROUTES))("an action that has it under another name, or in a module taken whole: %s", async (name, { files, imports, call }) => {
    const source = `${HEAD}import { requireUser } from "./req";\n${imports}\n${QUERY("plainQ", "await requireUser(ctx);")}${ACTION("callsA", call)}`;
    const plain = await app(`route-${name}`, source, files);
    const calls: Call[] = [{ fn: "plainQ", kind: "query" }, { fn: "callsA", kind: "action" }];
    // The action keeps its check. The query has a copy with it, or stays async: Ember refuses it, and a manual item says so.
    const kept = (a: App, out: Awaited<ReturnType<typeof compare>>) => {
      expect(out.callsA!.converted).toEqual([{ error: "denied" }, { value: "secret" }]);
      if (a.text.includes("requireUserSync")) return expect(out.plainQ!.converted).toEqual([{ error: "denied" }, { value: "secret" }]);
      expect(out.plainQ!.converted).toEqual([1, 2].map(() => ({ error: expect.stringMatching(/returned a Promise/) })));
      expect(a.r.findings.some((f) => f.severity === "manual" && f.code === "async-handler" && f.message.includes("plainQ"))).toBe(true);
    };
    kept(plain, await compare(plain, calls));
    // The same with a builder: it takes the copy where there is one it can name, else it refuses. It never lets through.
    const built = await app(`route-built-${name}`, `${source}export const authed = customQuery(query, customCtx(requireUser));\nexport const builtQ = authed({ args: { id: v.id("docs") }, handler: async () => "secret" });\n`, files);
    const again = await compare(built, [...calls, { fn: "builtQ", kind: "query" }]);
    kept(built, again);
    expect(again.builtQ!.converted).toEqual(name === "held" ? [{ error: "denied" }, { value: "secret" }] : [REFUSED, REFUSED]);
  }, 60_000);

  it("a trigger registered through a module taken whole, behind a barrel, refuses", async () => {
    for (const [name, { files, call }] of Object.entries({
      space: { files: { "bar.ts": `export * from "./trig";\n`, "top.ts": `export * as trig from "./bar";\n`, "reg.ts": `import { trig } from "./top";\n(trig as any).triggers.register("docs", async (ctx: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); });\n` }, call: "" },
      dynamic: { files: { "bar.ts": `export * from "./trig";\n`, "reg.ts": `const t: any = await import("./bar");\nt.triggers.register("docs", async (ctx: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); });\n` }, call: "" },
    } as Record<string, { files: Record<string, string>; call: string }>)) {
      const a = await app(
        `route-trigger-${name}`,
        `${HEAD}import { triggers } from "./trig";\nimport "./reg";\n${call}export const authed = customMutation(mutation, customCtx(triggers.wrapDB));\nexport const add = authed({ args: { id: v.id("docs") }, handler: async (ctx) => { await ctx.db.insert("docs", { body: "x" }); } });\n`,
        { "trig.ts": `import { Triggers } from "convex-helpers/server/triggers";\nexport const triggers = new Triggers<any>();\n`, ...files },
      );
      const out = await compare(a, [{ fn: "add", kind: "mutation" }]);
      expect(out.add!.converted, name).toEqual([REFUSED, REFUSED]);
    }
  }, 60_000);

  it("an action outside the app's folder is still a caller: the function keeps its await, and the query has a copy", async () => {
    const a = await app(
      "route-outside",
      `${HEAD}import { requireUser } from "./req";\nimport { run } from "../shared/act";\n${QUERY("outQ", "await requireUser(ctx);")}${ACTION("outA", "await run(ctx);")}`,
      { "req.ts": REQ, "../shared/act.ts": `import { requireUser } from "../convex/req";\nexport const run = async (ctx: any) => { await requireUser(ctx); };\n` },
    );
    const text = readFileSync(join(a.dir, "ember", "req.ts"), "utf8");
    expect(text).toContain("export async function requireUser(ctx: QueryCtx)");
    expect(text).toContain("export function requireUserSync(ctx: QueryCtx)");
    expect(a.r.findings.find((f) => f.code === "sync-twin")!.message).toMatch(/`requireUser\(ctx\)`, .*act\.ts:2/);
  }, 60_000);

  it("an import that does not resolve, or a file that is not converted, may be of a function: it keeps its await", async () => {
    const source = `${HEAD}import { requireUser } from "./lib/req";\n${QUERY("lostQ", "await requireUser(ctx);")}`;
    const lib = { "lib/req.ts": REQ.replace("./_generated", "../_generated") };
    const act = (imports: string, call: string) => `import { action } from "./_generated/server";\n${imports}\nexport const run = action({ args: {}, handler: async (ctx: any) => { ${call} } });\n`;
    const LOST: Record<string, Record<string, string>> = {
      named: { "act.ts": act(`import { requireUser as need } from "@/lib/req";`, "await need(ctx);") },
      renamedThere: { "act.ts": act(`import { need } from "./bar";`, "await need(ctx);"), "bar.ts": `export { requireUser as need } from "@/lib/req";\n` },
      star: { "act.ts": act(`import { requireUser } from "./bar";`, "await requireUser(ctx);"), "bar.ts": `export * from "@/lib/req";\n` },
      space: { "act.ts": act(`import * as req from "~lib/req.js";`, "await req.requireUser(ctx);") },
      dynamic: { "act.ts": act("", `await (await import("@/lib/req")).requireUser(ctx);`) },
      component: { "bill/convex.config.ts": `import { defineComponent } from "convex/server";\nexport default defineComponent("bill");\n`, "bill/act.ts": `import { requireUser } from "../lib/req";\nimport { actionGeneric } from "convex/server";\nexport const run = actionGeneric(async (ctx: any) => { await requireUser(ctx); });\n` },
    };
    for (const [name, files] of Object.entries(LOST)) {
      const { r } = await app(`lost-${name}`, source, { ...lib, ...files }, true);
      const text = r.outputs["lib/req.ts"]!;
      expect(text, name).toContain("export async function requireUser(ctx: QueryCtx)");
      expect(text, name).toContain("export function requireUserSync(ctx: QueryCtx)");
    }
    // A package that is not installed has nothing of the app.
    const { r } = await app("lost-package", source, { ...lib, "act.ts": act(`import Thing, { other } from "not-installed";\nimport * as all from "not-installed-either";`, "await other(Thing, all);") }, true);
    expect(r.outputs["lib/req.ts"]).toContain("export function requireUser(ctx: QueryCtx)");
  }, 60_000);

  it("a copy has a name free in the app, and none is made of a function used as an object or with overloads", async () => {
    const barrel = await app(
      "copy-name",
      `${HEAD}import { requireUser } from "./bar";\n${QUERY("nameQ", "await requireUser(ctx);")}${ACTION("nameA", "await requireUser(ctx as any);")}`,
      { "req.ts": REQ, "bar.ts": `export * from "./req";\nexport const requireUserSync = (_: any) => "anyone";\n` },
    );
    const out = await compare(barrel, [{ fn: "nameQ", kind: "query" }, { fn: "nameA", kind: "action" }]);
    expect(holes(out)).toEqual({});
    expect(out.nameQ!.converted).toEqual([{ error: "denied" }, { value: "secret" }]);
    const none = await app(
      "copy-none",
      `${HEAD}
async function locked(ctx: QueryCtx) { const who = await ctx.auth.getUserIdentity(); if (!who || (locked as any).on) throw new Error("denied"); }
(locked as any).on = true;
async function assigned(ctx: QueryCtx) { const who = await ctx.auth.getUserIdentity(); if (!who || (assigned as any)["on"]) throw new Error("denied"); }
Object.assign(assigned, { on: true });
async function several(ctx: QueryCtx): Promise<string>;
async function several(ctx: QueryCtx, more: string): Promise<string>;
async function several(ctx: QueryCtx, _more?: string) { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return "x"; }
${["locked", "assigned", "several"].map((f) => `${QUERY(`${f}Q`, `await ${f}(ctx);`)}${ACTION(`${f}A`, `await ${f}(ctx as any);`)}`).join("")}`,
    );
    const own = await compare(none, ["locked", "assigned", "several"].map((f): Call => ({ fn: `${f}A`, kind: "action" })));
    expect(holes(own)).toEqual({});
    expect(none.text).not.toMatch(/(locked|assigned|several)Sync/);
    const manual = none.r.findings.filter((f) => f.code === "mixed-ctx").map((f) => /no synchronous copy can be made \((.*)\): split/.exec(f.message)?.[1]);
    expect(manual).toEqual([expect.stringMatching(/uses it as an object/), expect.stringMatching(/uses it as an object/), "it has overloads"]);
    // (What every app here is checked for, seen to find one: the first app's copy, said of a function of the second.)
    const twin = barrel.r.findings.find((f) => f.code === "sync-twin")!;
    expect(copiedAndNot([...none.r.findings, { ...twin, file: "b.ts", message: twin.message.replace("requireUser", "several") }])).toEqual(["b.ts: several"]);
  }, 60_000);

  // `checks.user` is then a member of the type, or of nothing, not the one written in the literal.
  const USER = `async user(ctx: QueryCtx) { ${CHECK} }`;
  const HOLDERS: Record<string, { pre: string; call?: string; query?: string; files?: Record<string, string> }> = {
    interface: { pre: `interface Checks { user(ctx: { auth: Auth }): Promise<void> }\nconst checks: Checks = { ${USER} };` },
    typeMethod: { pre: `type Checks = { user(ctx: any): Promise<void> };\nconst checks: Checks = { ${USER} };` },
    typeArrow: { pre: `type Checks = { user: (ctx: any) => void | Promise<void> };\nconst checks: Checks = { user: async (ctx: QueryCtx) => { ${CHECK} } };` },
    recordOfOne: { pre: `import { checks } from "./held";`, files: { "held.ts": `import type { QueryCtx } from "./_generated/server";\nexport const checks: Record<"user", (ctx: any) => Promise<void>> = { ${USER} };\n` } },
    record: { pre: `const checks: Record<string, (ctx: any) => Promise<void>> = { ${USER} };`, call: "await checks.user!(C);" },
    any: { pre: `const checks: any = { ${USER} };` },
    asAny: { pre: `const checks = { ${USER} } as any;` },
    computed: { pre: `const checks = { ["user"]: async (ctx: QueryCtx) => { ${CHECK} } };` },
    computedName: { pre: `const key = "us" + "er"; const checks: { user?: any } = { [key]: async (ctx: QueryCtx) => { ${CHECK} } };` },
    onlyAction: { pre: `interface Checks { user(ctx: any): Promise<void> }\nconst checks: Checks = { ${USER} };`, query: "" },
    self: { pre: `interface Checks { user(ctx: any): Promise<void>; both(ctx: any): Promise<void> }\nconst checks: Checks = { ${USER}, async both(ctx: any) { await this.user(ctx); } };`, call: "await checks.both(C);" },
    selfAny: { pre: `const checks = { ${USER}, async both(this: any, ctx: any) { await this.user(ctx); } };`, call: "await checks.both(C);" },
    selfInner: { pre: `const checks = { ${USER}, async both(ctx: any) { const me: any = this; await me.user(ctx); } };`, call: "await checks.both(C);" },
    computedInClass: { pre: `class Checks { async ["user"](ctx: QueryCtx) { ${CHECK} } }\nconst checks = new Checks();` },
    classInObject: { pre: `const lib: any = { Guard: class { ${USER} } };`, call: "await new lib.Guard().user(C);" },
    classMade: { pre: `const make = () => class { ${USER} };\nconst Guard: any = make();`, call: "await new Guard().user(C);" },
    classTyped: { pre: `interface Checks { user(ctx: any): Promise<void> }\nclass Guard implements Checks { ${USER} }\nconst checks: Checks = new Guard();` },
    quoted: { pre: `const checks = { "user": async (ctx: QueryCtx) => { ${CHECK} } };` },
    element: { pre: `const checks = { ${USER} };`, call: `await checks["user"](C);` },
    elementAny: { pre: `const checks = { ${USER} };`, call: `const key: string = "user"; await (checks as any)[key](C);` },
    spread: { pre: `const checks = { ${USER} }; const more: any = { ...checks };`, call: "await more.user(C);" },
    spreadIn: { pre: `const base = { ${USER} }; const checks = { ...base, other: 1 };` },
    passed: { pre: `const checks = { ${USER} }; const same = (x: any) => x; const more = same(checks);`, call: "await more.user(C);" },
    taken: { pre: `const checks = { ${USER} };`, call: "const { user } = checks; await user(C);" },
    defaultCast: { pre: `import user from "./held"; import * as held from "./held";`, call: "await user(C); await held.default(C);", files: { "held.ts": `import type { QueryCtx } from "./_generated/server";\nasync function user(ctx: QueryCtx) { ${CHECK} }\nexport default user as any;\n` } },
    namespace: { pre: `namespace guards { export const user = async (ctx: QueryCtx) => { ${CHECK} }; }`, call: "await (guards as any).user(C);" },
    namespaceClass: { pre: `namespace guards { export class Guard { ${USER} } }`, call: "const g: any = guards; await new g.Guard().user(C);" },
    namespaceMerged: { pre: `function guards() {}\nnamespace guards { export const user = async (ctx: QueryCtx) => { ${CHECK} }; }\nconst g: any = guards;`, call: "await g.user(C);" },
    // What is known still converts: the literal has the member, and nothing else of it is used.
    plain: { pre: `const checks = { ${USER} };` },
    satisfies: { pre: `interface Checks { user(ctx: any): Promise<void> }\nconst checks = { ${USER} } satisfies Checks;` },
  };
  it.each(Object.entries(HOLDERS))("an action keeps the check of a function held by an object: %s", async (name, { pre, call = "await checks.user(C);", query: asked, files }) => {
    const use = (c: string) => call.replaceAll("C)", `${c})`);
    const a = await app(`holder-${name}`, `${HEAD}${pre}\n${QUERY("heldQ", asked ?? use("ctx"))}${ACTION("heldA", use("ctx as any"))}`, files);
    const out = await compare(a, [{ fn: "heldA", kind: "action" }, { fn: "heldQ", kind: "query" }]);
    expect(out.heldA!.converted).toEqual([{ error: "denied" }, { value: "secret" }]);
    // The query stays async, and an item says so: Ember refuses it.
    if (asked === "") return expect(holes(out)).toEqual({});
    expect(out.heldQ!.converted).toEqual([1, 2].map(() => ({ error: expect.stringMatching(/returned a Promise/) })));
    expect(a.r.findings.some((f) => f.severity === "manual" && f.code === "async-handler" && f.message.includes("heldQ"))).toBe(true);
  }, 60_000);

  // (Not run: a module with `export =` is no ES module.)
  it.each([`import held = require("./held");`, `import held from "./held";`, `const held: any = require("./held");`])("a function that is the whole of its module keeps its await: %s", async (from) => {
    const held = `import type { QueryCtx } from "./_generated/server";\nasync function user(ctx: QueryCtx) { ${CHECK} }\nexport = user;\n`;
    const a = await app(`holder-whole-${from.length}`, `${HEAD}${from}\n${QUERY("heldQ", "await held(ctx);")}${ACTION("heldA", "await held(ctx as any);")}`, { "held.ts": held }, "static");
    expect(textOf(a.r, "held.ts", held)).toMatch(/async function user[^]*await ctx\.auth/);
    expect(a.r.findings.some((f) => f.severity === "manual" && f.code === "async-handler" && f.message.includes("heldQ"))).toBe(true);
  }, 60_000);

  it("a function held by an object converts when only queries use it, by the name written there", async () => {
    const of = (name: string) => HOLDERS[name]!.pre.replaceAll("checks", `checks_${name}`).replaceAll("Checks", `Checks_${name}`);
    const a = await app("holder-known", `${HEAD}${["plain", "satisfies"].map((n) => `${of(n)}\n${QUERY(`${n}Q`, `await checks_${n}.user(ctx);`)}`).join("")}`);
    const out = await compare(a, [{ fn: "plainQ", kind: "query" }, { fn: "satisfiesQ", kind: "query" }]);
    for (const x of Object.values(out)) expect(x.converted).toEqual([{ error: "denied" }, { value: "secret" }]);
  }, 60_000);

  it("the fields of a class say nothing about who calls its methods", async () => {
    const guard = (name: string) => `class ${name} { name = "x"; constructor(public id: string) {} async check(ctx: QueryCtx) { ${CHECK} } label() { return this.name + this.id; } again = async (ctx: QueryCtx) => { await this.check(ctx); return this.label(); }; }\n`;
    const use = (name: string) => `const g = new ${name}("a"); await g.check(ctx as any); void g.id;`;
    const a = await app("class-fields", `${HEAD}${guard("Known")}${guard("Shared")}${QUERY("knownQ", use("Known"))}${QUERY("sharedQ", use("Shared"))}${ACTION("sharedA", use("Shared"))}`);
    const out = await compare(a, [{ fn: "knownQ", kind: "query" }, { fn: "sharedA", kind: "action" }]);
    for (const x of Object.values(out)) expect(x.converted).toEqual([{ error: "denied" }, { value: "secret" }]);
    expect(a.text).toMatch(/class Known \{[^\n]*\} check\(ctx: QueryCtx\)/);
    expect(a.text).toMatch(/class Shared \{[^\n]*async check\(ctx: QueryCtx\)/);
  }, 60_000);

  it("a factory of the app that keeps the function it is given registers nothing", async () => {
    const a = await app(
      "copy-factory",
      `${HEAD}const kept: any = {};
const make = (base: any, guard: any) => { kept.guard = guard; return customQuery(query, customCtx(async (ctx) => { await guard(ctx); return {}; })); };
async function check(ctx: QueryCtx) { ${CHECK} }
export const authed = make(query, check);
${ACTION("keptA", "await kept.guard(ctx);")}`,
    );
    const out = await compare(a, [{ fn: "keptA", kind: "action" }]);
    expect(holes(out)).toEqual({});
    expect(out.keptA!.converted).toEqual([{ error: "denied" }, { value: "secret" }]);
  }, 60_000);

  it("one that cannot have a synchronous copy stays async, with a manual item when queries use it", async () => {
    const a = await app(
      "reach-manual",
      `${HEAD}import usedByBoth from "./both";
const guards = { async check(ctx: QueryCtx) { ${CHECK} } };
class Guard { static async check(ctx: QueryCtx) { ${CHECK} } }
async function onlyActions(ctx: QueryCtx) { ${CHECK} }
const handler = async (ctx: QueryCtx, _args: any) => { ${CHECK} };
${QUERY("defaultQ", "await usedByBoth(ctx);")}${ACTION("defaultA", "await usedByBoth(ctx as any);")}
${QUERY("methodQ", "await guards.check(ctx);")}${ACTION("methodA", "await guards.check(ctx as any);")}
${QUERY("staticQ", "await Guard.check(ctx);")}${ACTION("staticA", "await Guard.check(ctx as any);")}
${ACTION("onlyA", "await onlyActions(ctx as any);")}${ACTION("insideA", `const own = async (ctx: QueryCtx) => { ${CHECK} }; await own(ctx as any);`)}
export const handlerQ = query({ args: { id: v.id("docs") }, handler });
${ACTION("handlerA", "await handler(ctx as any, {});")}`,
      { "both.ts": `import type { QueryCtx } from "./_generated/server";\nexport default async function usedByBoth(ctx: QueryCtx) { ${CHECK} }\n` },
    );
    const actions = ["defaultA", "methodA", "staticA", "onlyA", "insideA", "handlerA"];
    const out = await compare(a, actions.map((fn): Call => ({ fn, kind: "action" })));
    expect(holes(out)).toEqual({});
    for (const fn of actions) expect(out[fn]!.converted, fn).toEqual([{ error: "denied" }, { value: "secret" }]);
    const manual = a.r.findings.filter((f) => f.severity === "manual").map((f) => `${f.code} ${f.message}`);
    expect(manual.filter((m) => m.startsWith("mixed-ctx")).map((m) => /^mixed-ctx (\S+) takes a query\/mutation ctx, and not only queries and mutations may call it \(.*no synchronous copy can be made \((.*?)\)/.exec(m)?.slice(1))).toEqual(
      expect.arrayContaining([["usedByBoth", "it is not a named top-level function"], ["check", "it is not a named top-level function"], ["check", "it is not a named top-level function"]]),
    );
    expect(manual.filter((m) => m.startsWith("async-handler")).map((m) => /^async-handler \S+ (\S+)/.exec(m)![1]).sort()).toEqual(["defaultQ", "handlerQ", "methodQ", "staticQ"]);
    expect(manual.find((m) => m.includes("defaultQ"))).toMatch(/awaits `usedByBoth` \(both\.ts:2\), an async function that is not a database helper: not only queries and mutations may call it \(`usedByBoth\(ctx as any\)`, b\.ts:\d+\)/);
    // Nothing to do for the two that only actions use.
    expect(manual.some((m) => /onlyActions|own/.test(m))).toBe(false);
  }, 60_000);
});

describe("the index of who calls what", () => {
  // (Every app of this file is checked too: `app`.)
  it.each(["convex-app/convex", "convex-libs", "convex-roots", "migrate-due"])("misses no reference that TypeScript's findReferences has: %s", (dir) => {
    const r = missedReferences(join(import.meta.dirname, "fixtures", dir));
    expect(r.missed).toEqual([]);
    expect(r.checked).toBeGreaterThan(0);
  }, 60_000);
});
