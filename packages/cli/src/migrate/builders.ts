// convex-helpers' function builders (`customQuery`/`customMutation`/`customAction` and the zod ones): whether one converts
// whole into a `.use()` middleware, and if not, why (#240, docs/design/txn-state.md §2). A builder usually checks who is
// calling, so one that does not convert whole becomes `.use(notMigrated("…"))`, which refuses every call.
//
// The rule is a list of what converts, never of what does not: every part of a builder must be in one of the forms this
// file reads completely, and anything else refuses. A static type never shows that something is absent: a cast, an
// annotation or an overload may hide what a value holds.
//
// - The names (`customQuery`, `customCtx`, `Triggers`, the base) are convex-helpers' and Convex's own, by symbol.
// - The function is one visible declaration, called with what the converted code calls it with.
// - Its `ctx` is only read, in the calls of READS, or handed to a function of the app held to the same rule.
// - Of the identity it uses only whether there is one, and what Ember's has under the same name.
// - What it returns is an object literal whose keys are all written out, none of them one of `ctx`'s own.
// - In a query or a mutation, a Promise is awaited where it is made, so that dropping the `await` changes nothing; in an
//   action, no function it reaches became synchronous.
// - The arguments it declares do not reach the handlers, in the original: no handler may tell the difference.
// - `onSuccess` gets the ctx that `input` got, and the arguments it reads by name are the function's own, as the call sent
//   them: a copy made before the handler runs.
// - What a definition passes besides (`extra`) is read by name: two functions of one builder share the object in Convex.
// - A write goes to a table without triggers, or through a `db` that fires them in Convex too: in Ember every write does.
//   A builder's `db` fires them when each `return` of its function wraps it.
// - It is not made from itself.

import ts from "typescript";
import { isAsync, isFnNode, keyOf, norm, paramsOf, skipOuter, usesArguments, type Analysis, type FnNode } from "./analyze.ts";
import { dbArgs, dbTable } from "./db-call.ts";
import { replacedMember } from "./own-ctx.ts";
import { BUILDERS, CUSTOM_BUILDERS, isServerModule, QUERY_TERMINALS, type BuilderKind } from "./apis.ts";
import { claimAdvice, identityUses, isIdentityCall, movesClaim, type IdentityUse } from "./identity.ts";
import { keepsData, statesOf, type BuilderStates, type State } from "./states.ts";
import { isOwn, isTest } from "./references.ts";

export type BuilderPlan =
  /** `customCtx(triggers.wrapDB)`: Ember fires triggers on every write, so the base builder is the same. `NoOp` does nothing. */
  | { form: "base"; of: "triggers" | "NoOp"; does: Does }
  /** All it does is keep values for its triggers, which become states of the transaction (states.ts): the base builder too. */
  | { form: "base"; of: "states"; does: Does; states: BuilderStates; name?: ts.Expression }
  /** `customCtx(fn)`; `name`: the constant that holds it. */
  | { form: "ctx"; fn: ts.Expression; name?: ts.Expression; takes: Takes; does: Does }
  /**
   * `{ args, input }`. `only`: the names of the arguments `input` gets, or the constant that has them as keys, when it may
   * read others: convex-helpers hands it those the customization declares, Ember's middleware gets every argument of the
   * call.
   */
  | { form: "object"; custom: Customization; only?: string[] | string; takes: Takes; does: Does; states?: BuilderStates }
  /** `base`: whether the base is a builder of Convex, or one made from it, so that the refusing one can stay on it. */
  | { form: "refuse"; reasons: string[]; base: boolean };

/** `{ args, input }` */
export interface Customization {
  object: ts.ObjectLiteralExpression;
  input: ts.PropertyAssignment | ts.ShorthandPropertyAssignment | ts.MethodDeclaration;
  args?: ts.Expression;
  /** The constant that holds it, where the builder is made. */
  name?: ts.Expression;
}
/** What its functions declare that they are given: the converted code passes no more, which their types would refuse. */
interface Takes {
  /** `input(ctx, args)`: how many of the two. */
  input: number;
  /** `onSuccess({ ctx, args, result })`: which; none: it has no parameter. */
  onSuccess: string[];
  /** One of them reads its `args`: those the call came with, whatever the handler did to its own. */
  hookArgs?: boolean;
  /**
   * The parameter that gets what each definition says besides `args`, `handler` and `returns` (`{ role: "admin", args, … }`).
   * The builder becomes a function of it: `forRole({ role: "admin" })({ args, … })`.
   */
  extra?: ts.ParameterDeclaration;
}
/** What a builder does that matters to one made from it. */
interface Does {
  /** The arguments it takes away from the handlers; undefined: not known. */
  args: string[] | undefined;
  /** The fields it adds to `ctx`. */
  adds: string[];
  onSuccess: boolean;
  /** Its `ctx.db` fires triggers, in Convex. */
  fires: Fires;
}
/** Whose triggers a write runs in Convex: those of the `Triggers` that wraps its `db`. (`true`: nobody asks which.) */
type Fires = ts.VariableDeclaration | boolean;

/** Members of `ctx` that Ember's code and the handlers rely on: a builder that adds one replaces it. */
const OWN_CTX = ["db", "auth", "storage", "scheduler", "runQuery", "runMutation", "runAction", "vectorSearch", "sql", "meta", "__proto__"];
/** The rest of what Ember's `ctx` has: reading one is not reading what an earlier builder added. */
const EMBER_CTX = ["now", "random", "component", "authCommands", "authAdmin", "env", "shards", "shard", "onShard", "images", "browser", "aiSearch"];
/** The calls on `ctx` a builder may make: reads, whose answer is the same in Ember. */
const READS = new Set(["db.get", "db.query", "db.normalizeId", "auth.getUserIdentity", "storage.getUrl", "storage.getMetadata", "runQuery"]);
/** An action's own: each runs a function of its own. */
const ACTION_CALLS = new Set(["runMutation", "runAction"]);
/** Those that schedule, or run a function of its own, in the same transaction. */
const JOBS = new Set(["scheduler.runAfter", "scheduler.runAt", "scheduler.cancel", "runMutation"]);
/** Writes: in Ember each fires the triggers of its table (`Reader.write`). */
const WRITES = new Set(["db.insert", "db.patch", "db.replace", "db.delete"]);
/** What of its `ctx` it may give a function of the app by itself. */
const HANDED = new Set(["db", "scheduler", "auth"]);
/** What Convex gives a trigger besides what a builder added to `ctx`. */
/** What of a trigger's `ctx` writes to no table there. (`innerDb`: `innerUses` reads it.) */
const NO_WRITES = new Set(["auth", "storage", "scheduler", "innerDb"]);
export const TRIGGER_CTX: ReadonlySet<string> = new Set(["db", "auth", "storage", "scheduler", "runQuery", "runMutation"]);
/** What Ember's identity has as Convex's does; the other claims are in its `claims`. */
const IDENTITY = new Set(["subject", "issuer"]);
/** Whether what is read of an identity is the same in Ember, once it is converted. */
const isKept = (a: Analysis, u: IdentityUse): boolean => u.field !== undefined && (IDENTITY.has(u.field) || movesClaim(a, u));
const QUERY_METHODS = new Set(["withIndex", "withSearchIndex", "fullTableScan", "order", "filter", ...QUERY_TERMINALS]);
const KIND: Record<string, BuilderKind> = { customQuery: "query", customMutation: "mutation", customAction: "action" };
/** The argument constants of convex-helpers, written out: their validators are Convex's, which Ember does not take. */
const HELPER_ARGS: Record<string, { names: string[]; text: (v: string) => string }> = {
  SessionIdArg: { names: ["sessionId"], text: (v) => `sessionId: ${v}.string()` },
};
/** The members of one of those constants: their names, and what to write for them, given the local name of `v`. */
export function helperArgs(a: Analysis, e: ts.Expression): (typeof HELPER_ARGS)[string] | undefined {
  const r = a.exportOf(e);
  return r?.module.startsWith("convex-helpers/") && Object.hasOwn(HELPER_ARGS, r.name) ? HELPER_ARGS[r.name] : undefined;
}

const HOW = {
  arguments: "its arguments cannot be read",
  helpers: (name: string) => `\`${name}\` is not known to be convex-helpers' own`,
  base: "what it is built on is not one of Convex's builders, or a constant made from one",
  zod: "it validates with zod: use `v` validators and their refinements",
  named: "its customization is not `customCtx(fn)` or `{ args, input }`, written there or in a constant that is used for nothing else",
  triggers: "not every trigger of its `Triggers` was converted: each must be a `register(\"table\", (ctx, change) => ...)` at the top level, or in a function that one loop calls for each of a list of tables, which hands its `innerDb` on in no other way than `note({ db: ctx.innerDb })`, and the builder one of mutations (docs/design/txn-state.md)",
  triggersTwice: "what it is built on wraps `ctx.db` with triggers already (in Convex a write through both never ends): wrap it once",
  triggersSome: "in Convex only some of what it returns has the `ctx.db` that fires triggers (another `return`, or a `...ctx` after it), and in Ember every write does: return `triggers.wrapDB(ctx)` each time, last",
  cycle: "it is made from itself",
  overCycle: "it is made from a builder that is made from itself",
  triggerReads: (names: string) => `a trigger reads ${names} of the \`ctx\` a builder made: in Ember triggers run for every write, with a \`ctx\` of their own (docs/design/txn-state.md)`,
  states: (why: string) => `what it keeps for them does not become a \`defineTxnState\`: ${why}`,
  writes: (what: string) => `\`${what}\` writes through a \`ctx.db\` that fires no triggers in Convex, and in Ember every write does: the app has triggers, and the table it writes to is one of theirs, or is not written there as a string`,
  writesOther: (what: string, table: string) => `\`${what}\` writes, or may write, to \`${table}\`, which has a trigger of another \`Triggers\` than the one that wraps its \`ctx.db\`. In Convex that trigger does not run for it, and in Ember every write runs those of all`,
  fn: (what: string) => `\`${what}\` is not one function the codemod can read: a \`const\` or a \`function\` of the app, declared once and never reassigned`,
  extra: "its function has a rest parameter or a default for `ctx` or `args`, uses `arguments`, or takes more than convex-helpers gives it: name what it takes",
  extraWhole: "its function changes what each definition passes, or hands it on whole, and builders made from this one share it: read what it needs by name",
  extraGiven: (where: string) => `its function takes a parameter more, which each definition passes, and what ${where} passes cannot be read: make the builder a function of it, \`withRole({ role })({ args, handler })\``,
  onSuccess: "its `onSuccess` cannot be read: write it as one function that takes `({ ctx, args, result })`",
  onSuccessUnder: "what it is built on has an `onSuccess`, which convex-helpers runs after this one's: it sees what this one flushed, and in Ember every flush is after the `onSuccess` of all of them. Put it in a builder over this one, or keep one",
  onSuccessArgs: "its `onSuccess` uses `args` as a whole, or an argument a builder takes away: name the ones it needs",
  onSuccessTwice: "what it is built on has an `onSuccess` too: convex-helpers runs the last builder's first, and Ember the first one's. Keep one",
  noArgs: (where: string) => `its \`input\` may read arguments it does not declare, and ${where} declares none, so nothing checks them: declare them in both`,
  args: "`input` returns arguments for the handler: return them in `ctx`",
  returns: "it must return an object literal with every key written out (or a constant that is one, used for nothing else)",
  ctx: (use: string) => `what it does with \`ctx\` cannot be followed: \`${use}\``,
  replaces: (name: string) => (name === "db" ? "it replaces `ctx.db`: check access in the middleware, or in a query's `authorize` (its functions now call `ctx.db` without `await`, so one of your own must be synchronous)" : `it replaces \`ctx.${name}\`: keep Ember's, and give yours another name`),
  calls: (what: string) => `it calls \`${what}\`, which cannot be followed`,
  async: "it stays async, and the middleware of a query or a mutation is synchronous",
  shared: (name: string) => `\`${name}\` stays async because not only queries and mutations may call it, and their middleware is synchronous: give these a synchronous copy`,
  identity: (use: string, field?: string) => `\`${use}\`: Ember's identity has \`subject\` and \`issuer\`, and the other claims in \`claims\`, so a check on them would let everyone through: ${field === undefined ? "read what it needs from `claims`" : claimAdvice(field)}`,
  promise: (what: string) => `\`${what}\` is a Promise that is not awaited there, or an \`await\` of something else than \`ctx\` and the app's functions`,
  sync: (name: string) => `\`${name}\`, which it calls, became synchronous for queries and mutations, and in an action its calls on \`ctx\` are Promises: give the action a copy of its own`,
  unknownArgs: "what its `args` declares cannot be read: name them in an object literal, or in a constant",
  handlers: (where: string) => `the handler of ${where} would see the arguments the builder takes away (it uses its arguments as a whole, or cannot be read): name the ones it needs`,
  hidden: "its `args` are taken away from the handlers, and not every function built with it can be seen",
  twice: (names: string, where: string) => `${names} is declared by it and by ${where}: declare it once`,
};

const plans = new WeakMap<Analysis, Map<ts.Node, BuilderPlan>>();
/** What becomes of a builder. (Asked once everything is settled: it is kept.) */
export function planBuilder(a: Analysis, n: ts.CallExpression, which: string): BuilderPlan {
  let known = plans.get(a);
  if (!known) plans.set(a, (known = new Map()));
  // Those it is made from first, one after the other: a plan inside a plan, however many, would run out of stack.
  const todo: ts.CallExpression[] = [];
  let at: ts.CallExpression | undefined = n;
  // Of those, the first that is on the cycle: the ones over it are only made from it.
  let on = -1;
  while (at && !known.has(at)) {
    todo.push(at);
    const under = builderUnder(a, at);
    if (under === "cycle" || (under && todo.includes(under))) {
      on = under === "cycle" ? todo.length - 1 : todo.indexOf(under);
      break;
    }
    at = under;
  }
  const below = on < 0 && at ? known.get(at) : undefined;
  const isOver = on >= 0 || (below?.form === "refuse" && below.reasons.some((r) => r === HOW.cycle || r === HOW.overCycle));
  for (const [i, x] of [...todo.entries()].reverse()) known.set(x, isOver ? { form: "refuse", reasons: [on >= 0 && i >= on ? HOW.cycle : HOW.overCycle], base: false } : makePlan(a, x, a.importOf(x.expression)?.name ?? which));
  return known.get(n)!;
}
/** What a base is, through constants: the call that makes it, or an expression of another kind. */
function madeBy(a: Analysis, base: ts.Expression): ts.Expression | "cycle" {
  const seen = new Set<ts.Node>();
  for (let x = skipOuter(base); ; ) {
    const init = ts.isIdentifier(x) ? constantOf(a, x) : undefined;
    if (!init) return x;
    if (seen.has(init)) return "cycle";
    seen.add(init);
    x = skipOuter(init);
  }
}
/** The custom builder that the base of one is, itself or through what the app wraps it with. */
function builderUnder(a: Analysis, n: ts.CallExpression): ts.CallExpression | "cycle" | undefined {
  const seen = new Set<ts.Node>([n]);
  for (let e = n.arguments[0]; e; ) {
    const x = madeBy(a, e);
    if (x === "cycle") return x;
    if (!ts.isCallExpression(x)) return undefined;
    if (CUSTOM_BUILDERS.has(a.importOf(x.expression)?.name ?? "")) return x;
    if (seen.has(x)) return "cycle";
    seen.add(x);
    e = a.wrapped.baseOf(x, (y) => a.builderKind(y))?.base;
  }
  return undefined;
}
/** Whether a name only stands for itself: `const d: any = e; const e: any = d;`. */
export const isMadeFromItself = (a: Analysis, e: ts.Expression): boolean => madeBy(a, e) === "cycle";

const chains = new WeakMap<BuilderPlan, Does>();
/** What the builders a base is made from do, together. (One that refuses every call does nothing more.) */
function chainOf(a: Analysis, base: ts.Expression): Does {
  const none: Does = { args: [], adds: [], onSuccess: false, fires: false };
  const x = madeBy(a, base);
  const which = x !== "cycle" && ts.isCallExpression(x) ? a.importOf(x.expression)?.name : undefined;
  if (!which || !CUSTOM_BUILDERS.has(which)) return none;
  const n = x as ts.CallExpression;
  const plan = planBuilder(a, n, which);
  if (plan.form === "refuse") return none;
  // (Kept: that of the one below is there already.)
  let hit = chains.get(plan);
  if (!hit) {
    const below = chainOf(a, n.arguments[0]!);
    const { does } = plan;
    chains.set(plan, (hit = { args: below.args && does.args && [...below.args, ...does.args], adds: [...below.adds, ...does.adds], onSuccess: below.onSuccess || does.onSuccess, fires: below.fires || does.fires }));
  }
  return hit;
}
/** Whether the functions built with a builder run at all, and whether their `ctx.db` fires triggers in Convex. */
export function runsWith(a: Analysis, builder: ts.Expression): { refuses: boolean; fires: Fires } {
  for (let e: ts.Expression | undefined = builder; e; ) {
    const x = madeBy(a, e);
    if (x === "cycle") return { refuses: true, fires: false };
    if (!ts.isCallExpression(x)) break;
    const which = a.importOf(x.expression)?.name;
    if (which && CUSTOM_BUILDERS.has(which)) {
      if (planBuilder(a, x, which).form === "refuse") return { refuses: true, fires: false };
      e = x.arguments[0];
    } else if (a.wrapped.baseOf(x, (y) => a.builderKind(y))) return { refuses: true, fires: false };
    else break;
  }
  return { refuses: false, fires: chainOf(a, builder).fires };
}

/** What a builder, and those it is made from, keep for their triggers (states.ts). */
export function keepsOf(a: Analysis, builder: ts.Expression): ReadonlySet<string> {
  const out = new Set<string>();
  for (let e: ts.Expression | undefined = builder; e; ) {
    const x = madeBy(a, e);
    const which = x !== "cycle" && ts.isCallExpression(x) ? a.importOf(x.expression)?.name : undefined;
    if (!which || !CUSTOM_BUILDERS.has(which)) break;
    for (const s of statesIn(planBuilder(a, x as ts.CallExpression, which))?.states ?? []) out.add(s.key);
    e = (x as ts.CallExpression).arguments[0];
  }
  return out;
}
/** Whether a builder is made with the customization whose own function is `fn`, itself or under others. */
export function isMadeWith(a: Analysis, builder: ts.Expression, fn: FnNode): boolean {
  for (let e: ts.Expression | undefined = builder; e; ) {
    const x = madeBy(a, e);
    const which = x !== "cycle" && ts.isCallExpression(x) ? a.importOf(x.expression)?.name : undefined;
    if (!which || !CUSTOM_BUILDERS.has(which)) return false;
    const [base, mod] = (x as ts.CallExpression).arguments;
    if (mod && a.middlewareOf(mod) === fn) return true;
    e = base;
  }
  return false;
}
/** The functions of the customizations that a builder is made with, and the builder that each is over. */
export function chainFns(a: Analysis, builder: ts.Expression): Array<{ fn: FnNode; base: ts.Expression }> {
  const out: Array<{ fn: FnNode; base: ts.Expression }> = [];
  for (let x = madeBy(a, builder); x !== "cycle" && ts.isCallExpression(x) && x.arguments[1] && CUSTOM_BUILDERS.has(a.importOf(x.expression)?.name ?? ""); x = madeBy(a, x.arguments[0]!)) {
    const own = a.middlewareOf(x.arguments[1]);
    if (own) out.push({ fn: own, base: x.arguments[0]! });
  }
  return out;
}
/** Those that put something on a `ctx` that has what `fn` keeps: itself, those of the builders under it, and over it. */
export function addersOf(a: Analysis, fn: FnNode): ReadonlySet<FnNode> {
  const out = new Set([fn]);
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && CUSTOM_BUILDERS.has(a.importOf(n.expression)?.name ?? "") && n.arguments[1]) {
      const all = chainFns(a, n).map((x) => x.fn);
      if (all.includes(fn)) for (const x of all) out.add(x);
    }
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit);
  return out;
}

/** A use of a builder that is no definition, nor makes another builder that is only used for those. `builder`: with what was put on it. */
export interface OtherUse {
  at: ts.Node;
  kind: BuilderKind;
  builder?: ts.CallExpression;
  /** It is a module that has builders, and not one of them. */
  isWhole?: true;
}
const others = new WeakMap<Analysis, readonly OtherUse[]>();
/**
 * Every use of `mutation` and the others of Convex that does not lead to a call that defines a function, in a converted file, as
 * the codemod reads it: `{ m: mutation }`, `[mutation]`, `test ? internalQuery : mutation`, `wrap(mutation)` of a package.
 */
export function otherUses(a: Analysis): readonly OtherUse[] {
  const hit = others.get(a);
  if (hit) return hit;
  const out: OtherUse[] = [];
  const seen = new Set<ts.Node>();
  const follow = (value: ts.Node, kind: BuilderKind, builder?: ts.CallExpression): void => {
    if (seen.has(value)) return;
    seen.add(value);
    let x = outer(value);
    if (ts.isPropertyAccessExpression(x.parent) && x.parent.name === x) x = outer(x.parent);
    const p = x.parent;
    const lost = () => void out.push({ at: x, kind, ...(builder ? { builder } : {}) });
    if (ts.isCallExpression(p) && p.expression === x) {
      // (What it defines is read there: `follow` in trigger-writes.ts.)
      return a.files.has(p.getSourceFile().fileName) && a.builderKind(p.expression) === kind ? undefined : lost();
    }
    if (ts.isCallExpression(p) && a.builderKind(p) === kind) return follow(p, kind, p);
    const held = ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && ts.isVariableDeclarationList(p.parent) && p.parent.flags & ts.NodeFlags.Const ? p.name : undefined;
    if (held) {
      const uses = usesOf(a, held);
      return uses ? uses.forEach((u) => follow(u, kind, builder)) : lost();
    }
    // `const withRole = (role) => customMutation(mutation, …)`, called for a builder.
    const fn = ts.isArrowFunction(p) ? p : ts.isReturnStatement(p) ? ts.findAncestor(p, isFnNode) : undefined;
    const name = fn && (ts.isFunctionDeclaration(fn) ? fn.name : ts.isVariableDeclaration(outer(fn).parent) ? (outer(fn).parent as ts.VariableDeclaration).name : undefined);
    const calls = name && ts.isIdentifier(name) ? usesOf(a, name)?.map((u) => outer(ts.isPropertyAccessExpression(u.parent) && u.parent.name === u ? u.parent : u)).map((u) => (ts.isCallExpression(u.parent) && u.parent.expression === u && a.builderKind(u.parent) === kind ? u.parent : undefined)) : undefined;
    if (calls?.every((c) => c)) return calls.forEach((c) => follow(c!, kind, c));
    lost();
  };
  /** The builder of Convex that a name, or `lib.query` of a module, is, through the app's own barrels. */
  const kindOf = (e: ts.Expression): BuilderKind | undefined => ofServer(a.exportOf(e));
  const ofServer = (from: { module: string; name: string } | undefined): BuilderKind | undefined => (from && isServerModule(from.module) && Object.hasOwn(BUILDERS, from.name) ? BUILDERS[from.name] : undefined);
  /** Whether a module has them: `_generated/server`, or one of the app that exports some again. */
  const hasBuilders = (spec: ts.Expression | undefined, depth = 0): boolean => {
    if (!spec || !ts.isStringLiteralLike(spec)) return false;
    if (isServerModule(spec.text)) return true;
    const all = depth > 32 ? undefined : a.moduleOf(spec)?.statements.filter(ts.isExportDeclaration);
    return !!all?.some((s) => (!s.exportClause ? hasBuilders(s.moduleSpecifier, depth + 1) : ts.isNamedExports(s.exportClause) && s.exportClause.elements.some((x) => ofServer(a.originOf(spec, x.name.text)))));
  };
  /** The module that a name is the whole of. */
  const nsOf = (d: ts.Declaration | undefined): ts.Expression | undefined => (d && ts.isNamespaceImport(d) ? d.parent.parent.moduleSpecifier : undefined);
  /** It goes somewhere whole: what is called of it there is not known. */
  const whole = (at: ts.Node) => void out.push({ at, kind: "mutation", isWhole: true });
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n))) return;
    if (ts.isExportDeclaration(n)) {
      const c = n.exportClause;
      if (n.isTypeOnly || !c) return;
      // `export * as server from "./_generated/server"`, and `export { server }` of one that is imported.
      const isWhole = ts.isNamespaceExport(c) ? hasBuilders(n.moduleSpecifier) : !n.moduleSpecifier && c.elements.some((x) => !x.isTypeOnly && hasBuilders(nsOf(a.checker.getExportSpecifierLocalTargetSymbol(x)?.declarations?.[0])));
      return isWhole ? whole(n) : undefined;
    }
    if (ts.isImportEqualsDeclaration(n)) {
      // `import read = server.query`, `import server = require("./_generated/server")`. (Not `import Ctx = server.QueryCtx`.)
      const r = n.moduleReference;
      const isModule = ts.isExternalModuleReference(r);
      const spec = isModule ? r.expression : nsOf(a.symbolOf(ts.isIdentifier(r) ? r : r.left)?.declarations?.[0]);
      if (!n.isTypeOnly && spec && (isModule || ts.isIdentifier(r) ? hasBuilders(spec) : ofServer(a.originOf(spec, r.right.text)))) whole(n);
      return;
    }
    // `await import("./_generated/server")`.
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require")) && hasBuilders(n.arguments[0])) whole(n);
    if (ts.isIdentifier(n) && !isDeclaredName(n) && !isMemberName(n)) {
      const p = n.parent;
      const spec = nsOf(a.symbolOf(n)?.declarations?.[0]);
      const member = spec && ts.isPropertyAccessExpression(p) && p.expression === n ? p : undefined;
      const kind = kindOf(member ?? n);
      if (kind) follow(member ?? n, kind);
      else if (spec && !member && hasBuilders(spec)) whole(n);
    }
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit, (sf) => isOwn(sf) && !isTest(a.program, sf));
  others.set(a, out);
  return out;
}
/** The calls that define functions with each builder made with it; undefined when one is used for more than that, or than to make another. */
export function madeWith(a: Analysis, fn: FnNode): ReadonlySet<ts.Node> | undefined {
  const out = new Set<ts.Node>();
  let ok = true;
  const seen = new Set<ts.Node>();
  const follow = (value: ts.Node): void => {
    if (seen.has(value)) return;
    seen.add(value);
    let x = outer(value);
    if (ts.isPropertyAccessExpression(x.parent) && x.parent.name === x) x = outer(x.parent); // (`builders.lend`)
    const p = x.parent;
    if (ts.isCallExpression(p) && p.expression === x) return void out.add(p);
    if (ts.isCallExpression(p) && p.arguments[0] === x && CUSTOM_BUILDERS.has(a.importOf(p.expression)?.name ?? "")) return follow(p);
    const uses = ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && ts.isVariableDeclarationList(p.parent) && p.parent.flags & ts.NodeFlags.Const ? usesOf(a, p.name) : undefined;
    if (uses) uses.forEach(follow);
    else ok = false;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && CUSTOM_BUILDERS.has(a.importOf(n.expression)?.name ?? "") && n.arguments[1] && a.middlewareOf(n.arguments[1]) === fn) follow(n);
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit, (sf) => a.files.has(sf.fileName) && !sf.isDeclarationFile);
  return ok ? out : undefined;
}
/**
 * A use of a function given to builders as their `input` that is something else, `undefined` when there is none: what calls it by itself
 * (`(await withRuns(ctx)).ctx`) writes through the `ctx` it answers, and calls its `onSuccess` or leaves it out. `isFine`: one that is read.
 */
export function usedApart(a: Analysis, fn: FnNode, isFine: (u: ts.Identifier) => boolean): ts.Node | undefined {
  if (ts.isMethodDeclaration(fn)) return undefined;
  const held = outer(fn).parent;
  const name = ts.isFunctionDeclaration(fn) ? fn.name : ts.isVariableDeclaration(held) ? held.name : undefined;
  if (!name) return undefined;
  const inputs = new Set<ts.Node>();
  const visit = (n: ts.Node): void => {
    const read = ts.isCallExpression(n) && n.arguments[1] && CUSTOM_BUILDERS.has(a.importOf(n.expression)?.name ?? "") ? readCustom(a, n.arguments[1]) : undefined;
    if (read && typeof read === "object" && "custom" in read) {
      const { input } = read.custom;
      if (!ts.isMethodDeclaration(input)) inputs.add(ts.isPropertyAssignment(input) ? skipOuter(input.initializer) : input.name);
    }
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit, (sf) => a.files.has(sf.fileName) && !sf.isDeclarationFile);
  const uses = usesOf(a, name);
  // (`ReturnType<typeof withRuns>` calls nothing.)
  return uses ? uses.find((u) => !inputs.has(u) && !ts.isTypeQueryNode(u.parent) && !isFine(u)) : name;
}
const statesIn = (plan: BuilderPlan): BuilderStates | undefined => (plan.form === "base" && plan.of === "states" ? plan.states : plan.form === "object" ? plan.states : undefined);

/** A customization: `customCtx(fn)`, `{ args, input }`, `NoOp`, or the constant that holds one; else why it is not read. */
function readCustom(a: Analysis, e: ts.Expression, name?: ts.Expression): { ctx: ts.Expression; name?: ts.Expression } | { custom: Customization } | "NoOp" | { why: string } {
  const x = skipOuter(e);
  if (ts.isIdentifier(x)) {
    if (isHelper(a, x, "NoOp", "customFunctions")) return "NoOp";
    const init = name ? undefined : constantOf(a, x);
    return init && usesOf(a, x)?.every((u) => isCustomizing(a, u)) ? readCustom(a, init, x) : { why: HOW.named };
  }
  if (ts.isCallExpression(x)) {
    const which = a.importOf(x.expression)?.name;
    if (which !== "customCtx" && which !== "customCtxAndArgs") return { why: HOW.named };
    if (!isHelper(a, x.expression, which, "customFunctions")) return { why: HOW.helpers(which) };
    const arg = x.arguments[0];
    if (x.arguments.length !== 1 || !arg || ts.isSpreadElement(arg)) return { why: HOW.arguments };
    if (which === "customCtx") return !name || isHeldCtx(a, x) ? { ctx: arg, ...(name ? { name } : {}) } : { why: HOW.named };
    return ts.isObjectLiteralExpression(skipOuter(arg)) ? readCustom(a, arg, name) : { why: HOW.named };
  }
  if (!ts.isObjectLiteralExpression(x)) return { why: HOW.named };
  const prop = (key: string) => x.properties.find((p) => keyOf(p.name) === key);
  const [input, args] = [prop("input"), prop("args")];
  if (!input || !(ts.isPropertyAssignment(input) || ts.isShorthandPropertyAssignment(input) || ts.isMethodDeclaration(input)) || x.properties.length !== (args ? 2 : 1)) return { why: HOW.named };
  const value = args && (ts.isPropertyAssignment(args) ? args.initializer : ts.isShorthandPropertyAssignment(args) ? args.name : undefined);
  if (args && !value) return { why: HOW.unknownArgs };
  return { custom: { object: x, input, ...(value ? { args: value } : {}), ...(name ? { name } : {}) } };
}
/** A name given to a custom builder as its customization. */
function isCustomizing(a: Analysis, u: ts.Identifier): boolean {
  const x = outer(u);
  return ts.isCallExpression(x.parent) && x.parent.arguments[1] === x && CUSTOM_BUILDERS.has(a.importOf(x.parent.expression)?.name ?? "");
}
/** `const signedIn = customCtx(fn)`, used for builders only: it becomes `const signedIn = fn`. */
export function isHeldCtx(a: Analysis, call: ts.CallExpression): boolean {
  const d = outer(call).parent;
  const arg = call.arguments[0] && skipOuter(call.arguments[0]);
  if (!arg || !ts.isVariableDeclaration(d) || d.type || !ts.isIdentifier(d.name) || constantOf(a, d.name) !== d.initializer || !isHelper(a, call.expression, "customCtx", "customFunctions")) return false;
  return !(ts.isPropertyAccessExpression(arg) && arg.name.text === "wrapDB") && !!usesOf(a, d.name)?.every((u) => isCustomizing(a, u));
}
/** Whether an object literal is a customization held by a constant. */
export function isHeldObject(a: Analysis, o: ts.ObjectLiteralExpression): boolean {
  let d: ts.Node = outer(o).parent;
  if (ts.isCallExpression(d) && a.importOf(d.expression)?.name === "customCtxAndArgs") d = outer(d).parent;
  return ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && !!usesOf(a, d.name)?.some((u) => isCustomizing(a, u));
}

function makePlan(a: Analysis, n: ts.CallExpression, which: string): BuilderPlan {
  const [base, mod] = n.arguments;
  if (!base || !mod || n.arguments.some(ts.isSpreadElement)) return { form: "refuse", reasons: [HOW.arguments], base: false };
  const reasons = new Set<string>();
  const refuse = (...more: string[]): BuilderPlan => ({ form: "refuse", reasons: [...new Set([...reasons, ...more])], base: onConvex });
  const kind = KIND[which];
  const onConvex = isBuilder(a, base, kind);
  if (!onConvex) reasons.add(HOW.base);
  if (/^z/.test(which)) return refuse(HOW.zod);
  if (!isHelper(a, n.expression, which, "customFunctions")) return refuse(HOW.helpers(n.expression.getText()));
  const read = readCustom(a, mod);
  if (read !== "NoOp" && "why" in read) return refuse(read.why);
  const below = onConvex ? chainOf(a, base) : { args: undefined, adds: [], onSuccess: false, fires: false };
  if (read === "NoOp") return reasons.size ? refuse() : { form: "base", of: "NoOp", does: { args: [], adds: [], onSuccess: false, fires: false } };
  const reader = new Reader(a, kind, reasons, below.fires);

  if ("ctx" in read) {
    const x = skipOuter(read.ctx);
    if (ts.isPropertyAccessExpression(x) && x.name.text === "wrapDB") {
      if (below.fires) reasons.add(HOW.triggersTwice);
      reader.triggers(x.expression);
      return reasons.size ? refuse() : { form: "base", of: "triggers", does: { args: [], adds: [], onSuccess: false, fires: a.registryOf(x.expression) ?? true } };
    }
    const fn = readFn(a, read.ctx);
    if (!fn) return refuse(HOW.fn(norm(read.ctx, 40)));
    const extra = reader.builder(fn, 1, (r) => r.ctxResult());
    if (extra) checkExtra(a, n, reasons);
    return reasons.size ? refuse() : { form: "ctx", fn: read.ctx, ...(read.name ? { name: read.name } : {}), takes: { input: paramsOf(fn).length, onSuccess: [], ...(extra ? { extra } : {}) }, does: { args: [], ...reader.does } };
  }

  const { custom } = read;
  const { input } = custom;
  const fn = ts.isMethodDeclaration(input) ? input : readFn(a, ts.isPropertyAssignment(input) ? input.initializer : input.name);
  if (!fn || !!fn.asteriskToken) return refuse(HOW.fn(norm(input, 40)));
  const declared = declaredArgs(a, custom.args);
  const kept = kind === "mutation" ? statesOf(a, fn, declared?.names?.length === 0) : undefined;
  if (kept && "why" in kept) reasons.add(HOW.states(kept.why));
  else if (kept) {
    reader.states = kept;
    if (kept.flushes.length && below.onSuccess) reasons.add(HOW.onSuccessUnder);
  }
  const extra = reader.builder(fn, 2, (r) => r.inputResult());
  if (extra) checkExtra(a, n, reasons);
  if (!declared) return refuse(HOW.unknownArgs);
  if (declared.names?.length !== 0) checkHandlers(a, n, declared.names, reasons);
  // What a builder takes away is not in the `args` of an `onSuccess` over it.
  const gone = below.args && declared.names && [...below.args, ...declared.names];
  if (reader.does.onSuccess && below.onSuccess) reasons.add(HOW.onSuccessTwice);
  for (const [hook, args] of reader.hookArgs) if (readsArgs(a, hook, (name) => !gone || gone.includes(name), args)) reasons.add(HOW.onSuccessArgs);
  const only = readsOtherArgs(a, fn, declared.names ?? []) ? (declared.constant ?? declared.names) : undefined;
  if (only && declared.names?.length === 0) checkHandlers(a, n, [], reasons, true);
  if (reasons.size) return refuse();
  const { states } = reader;
  if (states?.whole && !extra) return { form: "base", of: "states", does: { args: [], ...reader.does }, states, ...(custom.name ? { name: custom.name } : {}) };
  // (A constant with a type of its own says itself what `input` takes.)
  const typed = custom.name && ts.isIdentifier(custom.name) && (onlyDecl(a, custom.name) as ts.VariableDeclaration | undefined)?.type;
  const takes = { input: typed ? Math.max(2, paramsOf(fn).length) : paramsOf(fn).length, onSuccess: reader.told(), hookArgs: reader.hookArgs.size > 0, ...(extra ? { extra } : {}) };
  return { form: "object", custom, ...(only ? { only } : {}), takes, does: { args: declared.names, ...reader.does }, ...(states ? { states } : {}) };
}

// ------------------------------------------------------------------------------------------------ names, by symbol

function isHelper(a: Analysis, e: ts.Expression, name: string, module: string): boolean {
  const r = a.exportOf(e);
  return r?.name === name && r.module === `convex-helpers/server/${module}`;
}
/** One of Convex's own builders, of `kind` when given. */
function isConvexBuilder(a: Analysis, e: ts.Expression, kind?: BuilderKind): boolean {
  const r = a.exportOf(e);
  if (!r || r.name === "httpAction" || r.name === "httpActionGeneric" || !Object.hasOwn(BUILDERS, r.name)) return false;
  return (/(^|\/)_generated\/server(\.js)?$/.test(r.module) || r.module === "convex/server") && (!kind || BUILDERS[r.name] === kind);
}
/** A builder of Convex, a call that makes one from it (converted or refused by itself), or a constant that is one. */
export function isBuilder(a: Analysis, e: ts.Expression, kind: BuilderKind | undefined): boolean {
  const seen = new Set<ts.Node>();
  for (let at: ts.Expression | undefined = e; at; ) {
    const x = madeBy(a, at);
    if (x === "cycle" || seen.has(x)) return false;
    seen.add(x);
    if (isConvexBuilder(a, x, kind)) return true;
    if (!ts.isCallExpression(x)) return false;
    const name = a.importOf(x.expression)?.name;
    if (name && CUSTOM_BUILDERS.has(name)) return !kind || KIND[name.replace(/^zC/, "c")] === kind;
    // (One the app wraps refuses by itself.)
    at = a.wrapped.baseOf(x, (y) => a.builderKind(y))?.base;
  }
  return false;
}

/** The only declaration of what a name refers to, through imports. */
export function onlyDecl(a: Analysis, id: ts.Identifier): ts.Declaration | undefined {
  const s = targetOf(a, id);
  return s?.declarations?.length === 1 ? s.declarations[0] : undefined;
}
function targetOf(a: Analysis, id: ts.Node): ts.Symbol | undefined {
  const s = a.symbolOf(id);
  return s && s.flags & ts.SymbolFlags.Alias ? a.checker.getAliasedSymbol(s) : s;
}
/** The initializer of the `const` of the app a name refers to. */
export function constantOf(a: Analysis, id: ts.Identifier): ts.Expression | undefined {
  const d = onlyDecl(a, id);
  if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !a.inProject(d)) return undefined;
  return ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const ? d.initializer : undefined;
}

const references = new WeakMap<Analysis, Map<ts.Symbol, ts.Identifier[]>>();
/**
 * Every use of a name of the app, its declaration and the import and export specifiers left out; undefined when some
 * cannot be seen: its module is taken whole somewhere (`import()`, `export * as`, `f(ns)`).
 */
export function usesOf(a: Analysis, d: ts.Node): ts.Identifier[] | undefined {
  let index = references.get(a);
  if (!index) {
    const all: Map<ts.Symbol, ts.Identifier[]> = new Map();
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && !isDeclaredName(n) && (!isMemberName(n) || isNamespaceMember(a, n))) {
        const s = targetOf(a, n);
        if (s) all.set(s, [...(all.get(s) ?? []), n]);
      }
      ts.forEachChild(n, visit);
    };
    // (Those of the app, and what it imports from outside its folder.)
    a.eachFile(visit, (sf) => !sf.isDeclarationFile && !/\/(node_modules|_generated)\//.test(sf.fileName));
    references.set(a, (index = all));
  }
  const s = targetOf(a, d);
  if (s?.declarations?.some((x) => a.callers.references.exposed(x))) return undefined;
  return (s && index.get(s)) ?? [];
}
const isDeclaredName = (n: ts.Identifier): boolean =>
  ts.isImportSpecifier(n.parent) || ts.isExportSpecifier(n.parent) || ts.isImportClause(n.parent) || ts.isNamespaceImport(n.parent) || ((ts.isVariableDeclaration(n.parent) || ts.isFunctionDeclaration(n.parent) || ts.isParameter(n.parent) || ts.isBindingElement(n.parent)) && n.parent.name === n);
/** `x.name`, `{ name: ... }`: a member's name, not a reference. */
const isMemberName = (n: ts.Identifier): boolean => ((ts.isPropertyAccessExpression(n.parent) || ts.isPropertyAssignment(n.parent) || ts.isMethodDeclaration(n.parent)) && n.parent.name === n) || (ts.isBindingElement(n.parent) && n.parent.propertyName === n);
const isNamespaceMember = (a: Analysis, n: ts.Identifier): boolean => {
  const p = n.parent;
  return ts.isPropertyAccessExpression(p) && ts.isIdentifier(p.expression) && !!a.symbolOf(p.expression)?.declarations?.some(ts.isNamespaceImport);
};

/** Out of parentheses and casts, which change no value. */
export function outer(n: ts.Node): ts.Node {
  let x = n;
  while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isNonNullExpression(x.parent) || ts.isSatisfiesExpression(x.parent) || ts.isTypeAssertionExpression(x.parent)) x = x.parent;
  return x;
}
/** Whether a name is assigned to: `x = …`, `x++`, `[x] = …`, `({ y: x } = …)`, `for (x of …)`. */
export function isAssigned(id: ts.Node): boolean {
  let x = outer(id);
  for (let p = x.parent; ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p); p = x.parent) x = outer(p);
  const p = x.parent;
  if (ts.isBinaryExpression(p)) return p.left === x && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken;
  return (ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === x;
}

/** The function an expression is, when it is written there or is one declaration of the app that nothing changes. */
export function readFn(a: Analysis, e: ts.Expression, depth = 0): FnNode | undefined {
  const x = skipOuter(e);
  if (isFnNode(x)) return "asteriskToken" in x && x.asteriskToken ? undefined : x;
  if (!ts.isIdentifier(x) || depth > 8) return undefined;
  const d = onlyDecl(a, x);
  if (d && ts.isFunctionDeclaration(d) && a.inProject(d)) return d.body && !d.asteriskToken && usesOf(a, x)?.every((u) => !isAssigned(u)) ? d : undefined;
  const init = constantOf(a, x);
  return init && readFn(a, init, depth + 1);
}


/** Whether a function, or one of the app it calls, uses more of the identity than Ember's has under the same name. */
function readsClaims(a: Analysis, fn: FnNode, seen = new Set<FnNode>()): boolean {
  if (seen.has(fn)) return false;
  seen.add(fn);
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (hit) return;
    if (isIdentityCall(n)) hit = identityUses(a, n).some((u) => !isKept(a, u));
    if (ts.isCallExpression(n)) {
      const f = a.writtenFn(n.expression);
      const fns = f ? [f] : a.mayBeOwn(n.expression) ? a.callers.records.calledAt(skipOuter(n.expression)) : [];
      // (One of the app that is not told may read any.)
      hit ||= !fns || fns.some((g) => readsClaims(a, g, seen));
    }
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return hit;
}

/** Whether every trigger of a `Triggers` is one the codemod converts (rewrite.ts `triggerRegistrations`). */
function triggersConverted(a: Analysis, e: ts.Expression): boolean {
  const id = skipOuter(e);
  const d = a.registryOf(id);
  if (!d || !ts.isIdentifier(id) || constantOf(a, id) !== d.initializer || !a.registrationsMove(d)) return false;
  return triggerFns(a, d).every((f) => (!isAsync(f) || a.becomesSync(f)) && innerUses(a, f) !== undefined && !nesting(a).mixed.has(f) && !readsClaims(a, f));
}
/** The functions registered on a `Triggers`. */
export const triggerFns = (a: Analysis, d: ts.VariableDeclaration): FnNode[] => a.triggerRegistrations.filter((r) => r.registry.declarations?.includes(d)).flatMap((r) => (r.fn ? [r.fn] : []));

/**
 * The members of its `ctx` a trigger reads that Convex does not give it: a builder added them (`wrapDB({ ...ctx, viewer })`),
 * and in Ember they are not there. `ctx` itself: it goes where it is not followed.
 */
export function triggerReads(a: Analysis, fn: FnNode, at = 0, seen = new Set<string>(), has = TRIGGER_CTX): string[] {
  const key = `${fn.getSourceFile().fileName}:${fn.pos}:${at}`;
  const own = seen.size === 0;
  const p = paramsOf(fn)[at];
  // (What the trigger itself does with `innerDb` is `innerUses`'s.)
  const given = (name: string) => has.has(name) || (own && name === "innerDb");
  if (!p || seen.has(key)) return usesArguments(fn) ? ["ctx"] : [];
  seen.add(key);
  if (p.dotDotDotToken || p.initializer || usesArguments(fn)) return ["ctx"];
  const out: string[] = [];
  const pattern = (name: ts.ObjectBindingPattern) => {
    for (const x of name.elements) {
      const field = x.propertyName ?? x.name;
      const text = !x.dotDotDotToken && (ts.isIdentifier(field) || ts.isStringLiteral(field)) ? field.text : "ctx";
      if (!given(text)) out.push(text);
    }
  };
  if (ts.isObjectBindingPattern(p.name)) return pattern(p.name), out;
  const param = a.checker.getSymbolAtLocation(p.name);
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
    if (ts.isIdentifier(n) && n !== p.name && !isMemberName(n) && a.symbolOf(n) === param) {
      const x = outer(n);
      const up = x.parent;
      if (ts.isPropertyAccessExpression(up) && up.expression === x) return void (given(up.name.text) || out.push(up.name.text));
      if (ts.isElementAccessExpression(up) && up.expression === x && ts.isStringLiteralLike(up.argumentExpression)) return void (given(up.argumentExpression.text) || out.push(up.argumentExpression.text));
      if (ts.isVariableDeclaration(up) && ts.isObjectBindingPattern(up.name)) return pattern(up.name);
      const i = ts.isCallExpression(up) ? up.arguments.indexOf(x as ts.Expression) : -1;
      const f = i >= 0 && !(up as ts.CallExpression).arguments.slice(0, i).some(ts.isSpreadElement) ? readFn(a, (up as ts.CallExpression).expression) : undefined;
      out.push(...(f ? triggerReads(a, f, i, seen, has) : ["ctx"]));
    }
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return [...new Set(out)];
}

const NOT_WHO = new Set([...TRIGGER_CTX].filter((x) => x !== "auth"));
/** Whether a trigger may ask who is calling: it uses `ctx.auth`, or its `ctx` goes where it is not followed. */
export const asksWho = (a: Analysis, fn: FnNode): boolean => triggerReads(a, fn, 0, new Set(), NOT_WHO).some((x) => x === "auth" || x === "ctx");
/**
 * Where a `Triggers` wraps a `ctx` whose `auth` may be the app's own: its triggers get that one in Convex, and in Ember the one of who
 * calls. (`customCtx(triggers.wrapDB)`: the `ctx` is the builder's.)
 */
export function wrapsOther(a: Analysis, registry: ts.Symbol): string | undefined {
  const isOwn = (e: ts.Expression): boolean => {
    const o = skipOuter(e);
    if (!ts.isObjectLiteralExpression(o)) return a.isOwnCtx(o);
    return o.properties.every((p) => (ts.isSpreadAssignment(p) ? isOwn(p.expression) : !!p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && !["auth", "__proto__"].includes(p.name.text)));
  };
  for (const d of registry.declarations ?? []) for (const r of a.references.of(d)) {
    const m = outer(r).parent;
    const call = outer(m).parent;
    if (ts.isPropertyAccessExpression(m) && ts.isCallExpression(call) && call.expression === outer(m) && a.isWrapDB(call) && !isOwn(call.arguments[0]!)) {
      // (Then no `ctx` of the app is known to be Ember's.)
      const by = replacedMember(a);
      return `\`${norm(call, 60)}\`, ${a.where(call)}${by ? `, and \`${norm(by, 60)}\`, ${a.where(by)}, puts another member on what may be a \`ctx\`` : ""}`;
    }
  }
  return undefined;
}

const DB_READS = new Set(["get", "query", "normalizeId", "system"]);
/** The same of an object that is handed on: `c.db.system.get(id)` becomes a call of `c.storage` or `c.scheduler`, which it may not have. */
const HANDED_READS = new Set(["get", "query", "normalizeId"]);
export interface InnerUses {
  /** Where the trigger names it. */
  at: (ts.Identifier | ts.StringLiteral)[];
  /** The tables it writes to through it; `undefined`: one that is not known. */
  tables: ReadonlySet<string | undefined>;
  /** The members of the objects it is handed on in. */
  handed: readonly ts.PropertyAssignment[];
}
/**
 * What a trigger does with `ctx.innerDb`, the database that fires no triggers: a read there is one of `ctx.db`, and so is a
 * write when the triggers it would run do not run for triggers (`nesting`). So is what a function of the app does with it, when
 * it is handed on in an object written there (`note({ db: ctx.innerDb, scheduler: ctx.scheduler }, id)`) and that function is
 * read whole. Undefined when it may do more (`note(ctx.innerDb)`, an object with anything that is not a member of `ctx`).
 */
export function innerUses(a: Analysis, fn: FnNode): InnerUses | undefined {
  const p = paramsOf(fn)[0];
  const param = p && ts.isIdentifier(p.name) ? a.checker.getSymbolAtLocation(p.name) : undefined;
  const out: (ts.Identifier | ts.StringLiteral)[] = [];
  let ok = true;
  const isCtx = (e: ts.Expression | undefined): boolean => !!e && !!param && ts.isIdentifier(skipOuter(e)) && a.symbolOf(skipOuter(e)) === param;
  const tables = new Set<string | undefined>();
  const handed: ts.PropertyAssignment[] = [];
  const isRead = (e: ts.Expression, reads: ReadonlySet<string> = DB_READS): boolean => {
    const x = outer(e);
    if (!ts.isPropertyAccessExpression(x.parent) || x.parent.expression !== x) return false;
    const name = `db.${x.parent.name.text}`;
    const call = outer(x.parent).parent;
    if (!WRITES.has(name) || !ts.isCallExpression(call) || skipOuter(call.expression) !== x.parent) return reads.has(x.parent.name.text);
    tables.add(dbTable(a.checker, x.parent.name.text, call.arguments));
    return true;
  };
  /** A name that holds it. */
  const held = (name: ts.BindingName, d: ts.Node, reads?: ReadonlySet<string>): boolean => ts.isIdentifier(name) && !a.references.exposed(d) && a.references.of(d).every((r) => ts.isIdentifier(r) && isRead(r, reads));
  /** `note({ db: ctx.innerDb, scheduler: ctx.scheduler }, id)`: all that `note` does with it is known. */
  const isHanded = (e: ts.Expression): boolean => {
    const p = outer(e).parent;
    const o = p.parent;
    if (!ts.isPropertyAssignment(p) || !ts.isObjectLiteralExpression(o)) return false;
    const key = keyOf(p.name);
    const isOfCtx = (x: ts.ObjectLiteralElementLike): boolean => {
      const v = ts.isPropertyAssignment(x) ? skipOuter(x.initializer) : undefined;
      return !!v && keyOf(x.name) !== undefined && ts.isPropertyAccessExpression(v) && !v.questionDotToken && isCtx(v.expression) && (x === p || (v.name.text !== "innerDb" && keyOf(x.name) !== key));
    };
    const call = outer(o).parent;
    if (key === undefined || !o.properties.every(isOfCtx) || !ts.isCallExpression(call)) return false;
    const i = call.arguments.indexOf(outer(o) as ts.Expression);
    const f = i < 0 || call.arguments.slice(0, i).some(ts.isSpreadElement) ? undefined : readFn(a, call.expression);
    return !!f && takes(f, i, key) && !!handed.push(p);
  };
  const taken = new Set<string>();
  /** Whether a function only reads and writes with the member `key` of its parameter `at`, itself or through others. */
  const takes = (f: FnNode, at: number, key: string): boolean => {
    const own = `${f.getSourceFile().fileName}:${f.pos}:${at}:${key}`;
    if (taken.has(own)) return true;
    taken.add(own);
    const param = paramsOf(f)[at];
    if (!param || param.dotDotDotToken || param.initializer || usesArguments(f)) return false;
    const pattern = (name: ts.ObjectBindingPattern): boolean => name.elements.every((x) => !x.dotDotDotToken && keyOf(x.propertyName ?? x.name) !== undefined && (keyOf(x.propertyName ?? x.name) !== key || (!x.initializer && held(x.name, x, HANDED_READS))));
    if (ts.isObjectBindingPattern(param.name)) return pattern(param.name);
    return a.references.of(param).every((r) => {
      const x = outer(r);
      const up = x.parent;
      if (ts.isPropertyAccessExpression(up) && up.expression === x) return !up.questionDotToken && (up.name.text === key ? isRead(up, HANDED_READS) || (isConst(outer(up).parent) && held((outer(up).parent as ts.VariableDeclaration).name, outer(up).parent, HANDED_READS)) : !isAssigned(up));
      if (isConst(up) && up.initializer === x && ts.isObjectBindingPattern(up.name)) return pattern(up.name);
      const i = ts.isCallExpression(up) ? up.arguments.indexOf(x as ts.Expression) : -1;
      const g = i < 0 || (up as ts.CallExpression).arguments.slice(0, i).some(ts.isSpreadElement) ? undefined : readFn(a, (up as ts.CallExpression).expression);
      return !!g && takes(g, i, key);
    });
  };
  const isConst = (d: ts.Node): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && !!(d.parent.flags & ts.NodeFlags.Const);
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === "innerDb") {
      const up = n.parent;
      if (ts.isPropertyAccessExpression(up) && up.name === n) {
        const d = outer(up).parent;
        ok &&= isCtx(up.expression) && (isRead(up) || isHanded(up) || (isConst(d) && d.initializer === outer(up) && held(d.name, d)));
        out.push(n as ts.Identifier);
      } else if (ts.isBindingElement(up) && (up.propertyName ?? up.name) === n) {
        const of = up.parent.parent;
        ok &&= !up.initializer && !up.dotDotDotToken && (of === p || (isConst(of) && isCtx(of.initializer))) && held(up.name, up);
        out.push(n as ts.Identifier | ts.StringLiteral);
      } else {
        const s = ts.isIdentifier(n) ? a.symbolOf(ts.isShorthandPropertyAssignment(up) ? up : n) : undefined;
        // (A name of the trigger's own: what it holds was asked where it was declared.)
        ok &&= !!s?.valueDeclaration && (ts.isBindingElement(s.valueDeclaration) || ts.isVariableDeclaration(s.valueDeclaration));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return ok ? { at: out, tables, handed } : undefined;
}

export interface Nesting {
  /** The tables whose triggers did not run for what triggers write: all of it goes through `innerDb`. */
  not: ReadonlySet<string>;
  /** Triggers that write through `innerDb` to a table that others write to through `db`, which runs its triggers. */
  mixed: ReadonlyMap<FnNode, string>;
}
const nestings = new WeakMap<Analysis, Nesting>();
/**
 * What `ctx.innerDb` becomes (docs/design/txn-state.md §2). In Convex each write says whether it fires triggers; in Ember
 * each trigger says whether it runs for what triggers write (`trigger(fn, { nested: false })`). By table: the two are the
 * same when all that the app's triggers write to it goes one way.
 */
export function nesting(a: Analysis): Nesting {
  const hit = nestings.get(a);
  if (hit) return hit;
  const all = new Set<string>(a.triggerRegistrations.map((r) => r.table));
  const fired = (tables: ReadonlySet<string | undefined>) => (tables.has(undefined) ? [...all] : [...all].filter((t) => tables.has(t)));
  const inner = new Map<FnNode, string[]>();
  // (A trigger of a file that is left out may write to any of them.)
  const wrapped = new Set<string>(a.unreadTriggers ? all : []);
  for (const { fn } of a.triggerRegistrations) {
    if (!fn) continue;
    inner.set(fn, fired(innerUses(a, fn)?.tables ?? new Set()));
    for (const t of fired(writtenBy(a, fn, 0))) wrapped.add(t);
  }
  const mixed = new Map([...inner].flatMap(([fn, ts]) => ts.filter((t) => wrapped.has(t)).slice(0, 1).map((t) => [fn, t] as const)));
  const out: Nesting = { not: new Set([...inner.values()].flat().filter((t) => !wrapped.has(t))), mixed };
  nestings.set(a, out);
  return out;
}

const triggered = new WeakMap<Analysis, { tables: Set<string> | undefined }>();
/** The tables with a trigger; undefined when a `Triggers` is not followed. */
function triggeredTables(a: Analysis): Set<string> | undefined {
  let hit = triggered.get(a);
  if (!hit) {
    const tables = new Set<string>(a.triggerRegistrations.map((r) => r.table));
    // (One in a file that is left out is not read.)
    let all = !a.unreadTriggers;
    const visit = (n: ts.Node): void => {
      if (ts.isNewExpression(n) && (a.exportOf(n.expression)?.name ?? n.expression.getText()) === "Triggers") {
        const d = outer(n).parent;
        all &&= ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && a.registryOf(d.name) === d && a.registrationsMove(d);
      }
      ts.forEachChild(n, visit);
    };
    a.eachFile(visit, (sf) => !sf.isDeclarationFile && a.files.has(sf.fileName) && /\bTriggers\b/.test(sf.text));
    triggered.set(a, (hit = { tables: all ? tables : undefined }));
  }
  return hit.tables;
}

// ------------------------------------------------------------------------------------------------ the function

/** The tables a function of a mutation writes to through its `ctx`, itself or in those it calls; `undefined`: one that is not known. */
export function writtenBy(a: Analysis, fn: FnNode, at: number): ReadonlySet<string | undefined> {
  const reader = new Reader(a, "mutation", new Set(), true);
  reader.read(fn, at, ["ctx"]);
  return reader.written;
}

/** Reads the function of a builder, and those of the app it reaches; each thing it cannot follow is a reason. */
class Reader {
  /** What the function returns (without a bare `return;`). */
  returned: ts.Expression[] = [];
  /** The object literals that are the added ctx: a `...ctx` there adds nothing. */
  private readonly added = new Set<ts.Node>();
  private readonly seen = new Map<FnNode, Set<string>>();
  /** Functions whose call is a Promise in Convex. */
  private readonly promises = new Set<FnNode>();
  /** The calls that answer the identity. */
  private readonly identities = new Set<ts.Node>();
  /** The function's own `ctx`. */
  private ctx: ts.Symbol | undefined;
  readonly does: Omit<Does, "args"> = { adds: [], onSuccess: false, fires: false };
  /** The `onSuccess` functions, and what each calls its `args`. */
  private readonly hooks = new Set<FnNode>();
  readonly hookArgs = new Map<FnNode, ts.BindingName>();
  /** Expressions of a `ctx` that fires triggers, in a place of the answer where one may be: `db: triggers.wrapDB(ctx).db`. */
  private readonly values = new Set<ts.Node>();
  /** The constants that hold one, or its `db`. */
  private readonly firing = new Map<ts.Symbol, Fires>();
  /** The tables it writes to; `undefined`: one that is not known. */
  readonly written = new Set<string | undefined>();
  /** What it keeps for its triggers, that is not its any more. */
  states: BuilderStates | undefined;
  private readonly a: Analysis;
  private readonly kind: BuilderKind | undefined;
  private readonly isAction: boolean;
  private readonly reasons: Set<string>;
  /** Whether the `ctx.db` it gets fires triggers in Convex. */
  private readonly fires: Fires;
  constructor(a: Analysis, kind: BuilderKind | undefined, reasons: Set<string>, fires: Fires) {
    this.a = a;
    this.kind = kind;
    this.isAction = kind === "action";
    this.reasons = reasons;
    this.fires = fires;
  }

  /** `most`: the parameters it has besides the one for what a definition passes, which is the answer. */
  builder(fn: FnNode, most: number, result: (r: this) => void): ts.ParameterDeclaration | undefined {
    const extra = paramsOf(fn)[most];
    if (paramsOf(fn).length > most + 1 || paramsOf(fn).some((p) => p.dotDotDotToken || (p.initializer && p !== extra)) || usesArguments(fn)) this.reasons.add(HOW.extra);
    this.returned = this.a.returnsOf(fn).filter((r) => r !== null);
    const ctx = paramsOf(fn)[0]?.name;
    this.ctx = ctx && this.a.checker.getSymbolAtLocation(ctx);
    if (extra && readsArgs(this.a, fn, () => false, extra.name)) this.reasons.add(HOW.extraWhole);
    result(this);
    // (A function that may end without a `return` answers nothing: its handlers have Convex's own `ctx.db`.)
    const ends = this.returned.length === this.a.returnsOf(fn).length && !(fn.flags & ts.NodeFlags.HasImplicitReturn && fn.body && ts.isBlock(fn.body));
    if (this.does.fires && !(ends && this.wrapping.every((x) => x))) this.reasons.add(HOW.triggersSome);
    // Again while it learns that a call is a Promise: `const load = (ctx, id) => ctx.db.get(id)`.
    for (let before = -1; before !== this.promises.size; ) {
      before = this.promises.size;
      this.seen.clear();
      this.read(fn, 0, ["ctx"]);
      for (const hook of this.hooks) if (!isWithin(hook, fn)) this.read(hook);
      for (const f of this.states?.flushes ?? []) this.read(f.fn, f.at, ["ctx"], f.fires);
    }
    const isRead = (n: ts.Node): boolean => (isFnNode(n) && this.seen.has(n)) || (!!n.parent && isRead(n.parent));
    for (const call of this.identities) for (const u of identityUses(this.a, call, isRead)) if (!isKept(this.a, u)) this.reasons.add(HOW.identity(norm(u.node, 60), u.field));
    return extra;
  }

  /** The `Triggers` whose `wrapDB` it uses: each trigger must be one that Ember fires as well. */
  triggers(of: ts.Expression): void {
    if (this.kind !== "mutation" || !triggersConverted(this.a, of)) return void this.reasons.add(HOW.triggers);
    const reads = [...new Set(triggerFns(this.a, this.a.registryOf(of)!).flatMap((f) => triggerReads(this.a, f)))].filter((x) => !this.states?.states.some((s) => s.key === x));
    if (reads.length) this.reasons.add(HOW.triggerReads(reads.map((x) => (x === "ctx" ? "what is not known" : `\`ctx.${x}\``)).join(", ")));
  }
  /** `triggers.wrapDB(…)`, there or in a constant. */
  private wrapCall(e: ts.Expression): ts.CallExpression | undefined {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? constantOf(this.a, x) : undefined;
    const y = init ? skipOuter(init) : x;
    return ts.isCallExpression(y) && this.a.isWrapDB(y) ? y : undefined;
  }
  /** The `db` of one: `triggers.wrapDB(ctx).db`, or `const { db } = triggers.wrapDB(ctx)`. */
  private wrapDb(e: ts.Expression): ts.CallExpression | undefined {
    const x = skipOuter(e);
    if (ts.isPropertyAccessExpression(x)) return x.name.text === "db" && !x.questionDotToken ? this.wrapCall(x.expression) : undefined;
    const d = ts.isIdentifier(x) ? onlyDecl(this.a, x) : undefined;
    const of = d && ts.isBindingElement(d) && !d.dotDotDotToken && !d.initializer && keyOf(d.propertyName ?? d.name) === "db" ? d.parent.parent : undefined;
    return of && ts.isVariableDeclaration(of) && of.initializer && of.parent.flags & ts.NodeFlags.Const ? this.wrapCall(of.initializer) : undefined;
  }
  /** Whether the `ctx.db` of each thing it returns fires triggers. */
  private readonly wrapping: boolean[] = [];
  private answer(read: () => void): void {
    this.wrapping.push(false);
    read();
  }
  /** The answer's `ctx.db` fires triggers. */
  private wraps(call: ts.CallExpression, value: ts.Expression): void {
    this.values.add(skipOuter(value));
    const by = this.a.wrappedBy(call);
    if (this.does.fires && this.does.fires !== by) this.reasons.add(HOW.triggersSome);
    this.does.fires = by;
    this.wrapping[this.wrapping.length - 1] = true;
    if (this.fires) this.reasons.add(HOW.triggersTwice);
    // (`wrapDB({ ...ctx, viewer })` gives back what it is given, too.)
    const given = skipOuter(call.arguments[0]!);
    if (this.a.symbolOf(given) !== this.ctx || !this.ctx) this.keys([given], true);
  }

  /** `{ ... }` of `customCtx` */
  ctxResult(): void {
    for (const e of this.returned) this.answer(() => this.keys([e], true));
  }
  /** `{ ctx: { ... }, args: {}, onSuccess }` */
  inputResult(): void {
    for (const e of this.returned) this.answer(() => this.inputAnswer(e));
  }
  private inputAnswer(e: ts.Expression): void {
    const o = this.literal(e);
    if (!o) {
      this.reasons.add(HOW.returns);
      return;
    }
    for (const p of o.properties) {
      if (this.states?.gone.has(p)) continue;
      const name = keyOf(p.name);
      const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
      if (name === "ctx" && value) this.keys([value], true);
      else if (name === "args") {
        const args = value && this.literal(value);
        if (!args || args.properties.length) this.reasons.add(HOW.args);
      } else if (name === "onSuccess") this.hook(ts.isMethodDeclaration(p) ? p : value && readFn(this.a, value));
      else this.reasons.add(HOW.returns);
    }
  }
  /** `onSuccess: async ({ ctx, args, result }) => { … }` */
  private hook(fn: FnNode | undefined): void {
    const got = paramsOf(fn)[0];
    if (!fn || fn.asteriskToken || paramsOf(fn).length > 1 || got?.dotDotDotToken || got?.initializer || usesArguments(fn)) return void this.reasons.add(HOW.onSuccess);
    this.does.onSuccess = true;
    this.hooks.add(fn);
    if (!got) return;
    if (!ts.isObjectBindingPattern(got.name)) return void this.reasons.add(HOW.onSuccess);
    for (const x of got.name.elements) {
      const name = keyOf(x.propertyName ?? x.name);
      if (x.dotDotDotToken || x.initializer || !["ctx", "args", "result"].includes(name ?? "")) this.reasons.add(HOW.onSuccess);
      if (name === "ctx" && !ts.isIdentifier(x.name)) this.reasons.add(HOW.onSuccess);
      if (name === "args") this.hookArgs.set(fn, x.name);
    }
  }
  /** What the `onSuccess` functions declare of `{ ctx, args, result }`, by their type when they have one. */
  told(): string[] {
    const all = ["ctx", "args", "result"];
    const of = [...this.hooks].map((fn) => {
      const p = paramsOf(fn)[0];
      const own = p?.type && this.a.checker.getTypeAtLocation(p);
      return !p ? [] : !own || own.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) ? all : own.getProperties().map((x) => x.name);
    });
    return all.filter((x) => of.some((names) => names.includes(x)));
  }
  /** Every key an object literal adds to `ctx`. */
  keys(values: readonly ts.Expression[], top = false): void {
    for (const e of values) {
      const wrapped = this.wrapCall(e);
      if (wrapped) {
        this.wraps(wrapped, e);
        continue;
      }
      const o = this.literal(e);
      if (!o) {
        this.reasons.add(HOW.returns);
        continue;
      }
      if (top) this.added.add(o);
      const before = this.wrapping.at(-1);
      for (const p of o.properties) {
        if (this.states?.gone.has(p)) continue;
        if (ts.isSpreadAssignment(p)) {
          // Its own `...ctx` adds nothing (`use` checks what is done with it), but puts Convex's `db` back.
          if (top && this.ctx && this.a.symbolOf(skipOuter(p.expression)) === this.ctx) {
            if (!before && this.wrapping.at(-1)) this.reasons.add(HOW.triggersSome);
            continue;
          }
          this.keys([p.expression]);
          continue;
        }
        const name = (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
        const db = name === "db" ? this.wrapDb(ts.isPropertyAssignment(p) ? p.initializer : (p as ts.ShorthandPropertyAssignment).name) : undefined;
        if (name !== undefined && name !== "db") this.does.adds.push(name);
        if (db) this.wraps(db, ts.isPropertyAssignment(p) ? p.initializer : (p as ts.ShorthandPropertyAssignment).name);
        else if (name === undefined) this.reasons.add(HOW.returns);
        else if (OWN_CTX.includes(name)) this.reasons.add(HOW.replaces(name));
      }
    }
  }
  /** An object literal, or a constant that is one and is used once, here. */
  private literal(e: ts.Expression): ts.ObjectLiteralExpression | undefined {
    const x = skipOuter(e);
    if (ts.isObjectLiteralExpression(x)) return x;
    if (!ts.isIdentifier(x)) return undefined;
    const init = constantOf(this.a, x);
    const o = init && skipOuter(init);
    return o && ts.isObjectLiteralExpression(o) && usesOf(this.a, x)?.every((u) => u === x) ? o : undefined;
  }

  /** Reads a function whose parameter `at` is `path` (none: it gets nothing of `ctx`), of a `ctx` that fires those triggers. */
  read(fn: FnNode, at = -1, path: readonly string[] = [], fires: Fires = false): void {
    const key = `${at}:${path.join(".")}${fires ? "!" : ""}`;
    const seen = this.seen.get(fn) ?? new Set();
    if (seen.has(key)) return;
    this.seen.set(fn, seen.add(key));
    const name = this.a.nameOf(fn);
    // (A call in synchronous code goes to the synchronous copy of a helper that has one, and so does the builder's own function when it can.)
    const copied = !this.isAction && (this.seen.size > 1 ? this.a.twins.has(fn) && this.a.sync.has(fn) : this.a.buildersCopy(fn));
    if (this.isAction && this.a.becomesSync(fn)) this.reasons.add(HOW.sync(name));
    if (!this.isAction && !copied && (this.a.sharedWithActions.has(fn) || this.a.callers.unseen(fn))) return void this.reasons.add(HOW.shared(name));
    if (!this.isAction && isAsync(fn) && !copied && !this.a.becomesSync(fn)) this.reasons.add(HOW.async);
    if (isAsync(fn)) this.promises.add(fn);
    const ctx = new Map<ts.Symbol, readonly string[]>();
    const param = paramsOf(fn)[at];
    if (param) {
      if (param.dotDotDotToken || param.initializer || usesArguments(fn)) this.lose(param, 40);
      const bind = (n: ts.Node, p: readonly string[]) => {
        const s = this.a.checker.getSymbolAtLocation(n);
        if (s) ctx.set(s, p);
        // (Another call may give it one that fires none.)
        if (s && fires) this.firing.set(s, fires);
        else if (s) this.firing.delete(s);
      };
      if (ts.isIdentifier(param.name)) bind(param.name, path);
      else if (ts.isObjectBindingPattern(param.name) && param.name.elements.every((x) => !x.dotDotDotToken && !x.initializer && ts.isIdentifier(x.name) && (!x.propertyName || ts.isIdentifier(x.propertyName)))) {
        for (const x of param.name.elements) bind(x.name, [...path, ((x.propertyName ?? x.name) as ts.Identifier).text]);
      } else this.lose(param, 40);
    }
    const own = (name: ts.Node, p: readonly string[], by: ts.CallExpression) => {
      const s = this.a.checker.getSymbolAtLocation(name);
      if (s) ctx.set(s, p);
      if (s) this.firing.set(s, this.a.wrappedBy(by));
    };
    // What `ctx` is called besides: in an `onSuccess` written here, and in a constant that holds `triggers.wrapDB(ctx)`.
    const names = (n: ts.Node): void => {
      if (this.states?.gone.has(n)) return;
      const got = isFnNode(n) && this.hooks.has(n) ? paramsOf(n)[0]?.name : undefined;
      if (got && ts.isObjectBindingPattern(got)) {
        for (const x of got.elements) {
          const s = keyOf(x.propertyName ?? x.name) === "ctx" ? this.a.checker.getSymbolAtLocation(x.name) : undefined;
          if (s) ctx.set(s, ["ctx"]);
        }
      }
      const by = ts.isVariableDeclaration(n) && n.initializer && ts.isCallExpression(skipOuter(n.initializer)) ? this.wrapCall(n.initializer) : undefined;
      if (ts.isVariableDeclaration(n) && by) {
        const isConst = ts.isVariableDeclarationList(n.parent) && n.parent.flags & ts.NodeFlags.Const;
        if (isConst && ts.isIdentifier(n.name)) own(n.name, ["ctx"], by);
        else if (isConst && ts.isObjectBindingPattern(n.name) && n.name.elements.every((x) => !x.dotDotDotToken && !x.initializer && ts.isIdentifier(x.name) && (!x.propertyName || ts.isIdentifier(x.propertyName)))) for (const x of n.name.elements) own(x.name, ["ctx", (x.propertyName ?? x.name).getText()], by);
        else this.lose(n, 60);
      }
      ts.forEachChild(n, names);
    };
    names(fn);
    const visit = (n: ts.Node): void => {
      // (`f(ctx)<T>` is one of its types too, with a call in it.)
      if ((ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) || this.states?.gone.has(n)) return;
      if (isIdentityCall(n)) this.identities.add(n);
      if (n.kind === ts.SyntaxKind.ThisKeyword) this.reasons.add(HOW.calls("this"));
      if (ts.isIdentifier(n) && !isMemberName(n) && !isDeclaredName(n)) {
        const s = this.a.symbolOf(n);
        const p = s && ctx.get(s);
        if (p) this.use(fn, n, p);
        else this.name(n);
      }
      if (ts.isCallExpression(n)) this.call(fn, n);
      // (Only the tables are asked for of a trigger: `writtenBy`, which decides what `triggers` asks. One that wraps its own `ctx` may write to any, as `use` says.)
      if (ts.isCallExpression(n) && this.a.isWrapDB(n) && this.fires !== true) this.triggers((skipOuter(n.expression) as ts.PropertyAccessExpression).expression);
      if (ts.isAwaitExpression(n) && !this.isAction && !this.known(n.expression)) this.reasons.add(HOW.promise(norm(n, 60)));
      if (ts.isForOfStatement(n) && n.awaitModifier && !this.isAction) this.reasons.add(HOW.promise(norm(n.expression, 60)));
      // A function inside: what it returns is its caller's, which is not followed.
      const isHook = isFnNode(n) && this.hooks.has(n);
      if (n !== fn && isFnNode(n) && (this.isAction ? this.a.becomesSync(n) : isAsync(n) && !(isHook && (copied ? this.a.sync.has(n) : this.a.becomesSync(n))))) this.reasons.add(this.isAction ? HOW.sync(this.a.nameOf(n)) : isHook ? HOW.async : HOW.promise(norm(n, 60)));
      ts.forEachChild(n, visit);
    };
    for (const p of paramsOf(fn)) {
      visit(p.name); // (the defaults in a pattern)
      if (p.initializer) visit(p.initializer);
    }
    if (fn.body) visit(fn.body);
  }

  /** `ctx` goes where it is not followed: it may write to any table there. */
  private lose(at: ts.Node, chars: number): void {
    this.reasons.add(HOW.ctx(norm(at, chars)));
    this.written.add(undefined);
  }
  /** A call gives it to a function of the app; what the names of that one are, while another call of it is read, is kept. */
  private handOn(f: FnNode, i: number, path: readonly string[], fires: Fires): void {
    const before = new Map(this.firing);
    this.read(f, i, path, fires === this.fires ? false : fires);
    this.firing.clear();
    for (const [s, by] of before) this.firing.set(s, by);
  }
  /** One use of `ctx`, or of the member of it at `path`. */
  private use(fn: FnNode, id: ts.Identifier, path: readonly string[]): void {
    let at = outer(id);
    let p = at.parent;
    const bad = () => {
      const x = outer(id).parent;
      const field = path[1] ?? (ts.isPropertyAccessExpression(x) && x.expression === outer(id) ? x.name.text : undefined);
      // (Data that a builder added writes nothing, nor do these of Convex's own. What else it added may: `put: (by) => db.insert(…)`.)
      if (field !== undefined && (NO_WRITES.has(field) || keepsData(this.a, field))) return void this.reasons.add(HOW.ctx(norm(at.parent, 60)));
      this.lose(at.parent, 60);
    };
    if (this.values.has(id)) return;
    const s = this.a.symbolOf(id);
    let fires: Fires = this.fires || (!!s && this.firing.get(s)) || false;
    // `triggers.wrapDB(ctx)` is `ctx`, and what is written through it fires them.
    if (ts.isCallExpression(p) && p.arguments[0] === at && this.a.isWrapDB(p)) {
      if (path.length > 1 || fires) return bad();
      fires = this.a.wrappedBy(p);
      if (this.values.has(p) || ts.isVariableDeclaration(outer(p).parent)) return;
      at = outer(p);
      p = at.parent;
    }
    if (ts.isSpreadAssignment(p)) return path.length === 1 && this.added.has(p.parent) ? undefined : bad();
    if (ts.isCallExpression(p) && p.expression !== at) {
      const i = p.arguments.indexOf(at as ts.Expression);
      const f = readFn(this.a, p.expression);
      if (i < 0 || p.arguments.slice(0, i).some(ts.isSpreadElement) || !f || !paramsOf(f)[i] || path.length > 2) return bad();
      return this.handOn(f, i, path, fires);
    }
    let members = path.slice(1);
    while (ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at && !at.parent.questionDotToken) {
      members = [...members, at.parent.name.text];
      if (this.values.has(at.parent)) return;
      at = outer(at.parent);
    }
    // `book(ctx.scheduler, run)`: what the function does with it is read as the `ctx`'s.
    const given = at.parent;
    if (members.length === 1 && HANDED.has(members[0]!) && ts.isCallExpression(given) && given.expression !== at) {
      const i = given.arguments.indexOf(at as ts.Expression);
      const f = readFn(this.a, given.expression);
      const own = f && paramsOf(f)[i]?.name;
      return i < 0 || given.arguments.slice(0, i).some(ts.isSpreadElement) || !own || !ts.isIdentifier(own) ? bad() : this.handOn(f, i, ["ctx", members[0]!], fires);
    }
    // A field the builder it is made from added (`ctx.user.role`): read, or a method of the language's own on it.
    const [first] = members;
    if (first !== undefined && !OWN_CTX.includes(first) && !EMBER_CTX.includes(first)) return this.isPlainRead(at) ? undefined : bad();
    const name = members.join(".");
    if (!(READS.has(name) || JOBS.has(name) || WRITES.has(name) || (this.isAction && ACTION_CALLS.has(name))) || !ts.isCallExpression(at.parent) || at.parent.expression !== at || at.parent.questionDotToken) {
      // `db.query(...)` is a call in the middle of a chain: the loop above stops at it.
      return bad();
    }
    const call = queryChain(at.parent);
    if (!call) return bad();
    if (WRITES.has(name)) this.written.add(dbTable(this.a.checker, name.slice("db.".length), at.parent.arguments));
    if (WRITES.has(name) && !fires && !this.isUntriggered(at.parent, name)) this.reasons.add(HOW.writes(norm(at.parent, 60)));
    const other = WRITES.has(name) && typeof fires === "object" ? this.firesOther(at.parent, name, fires) : undefined;
    if (other) this.reasons.add(HOW.writesOther(norm(at.parent, 60), other));
    if (name !== "db.normalizeId") this.settled(fn, call);
  }

  /** Whether no trigger is on the table a write goes to, by the name written there. */
  private isUntriggered(call: ts.CallExpression, name: string): boolean {
    const tables = triggeredTables(this.a);
    if (!tables) return false;
    const table = tableOf(this.a, call, name);
    return !tables.size || (table !== undefined && !tables.has(table));
  }

  /** The table of a write that has a trigger of another `Triggers` than the one that wraps its `db`; one that is not known may. */
  private firesOther(call: ts.CallExpression, name: string, by: ts.VariableDeclaration): string | undefined {
    const table = dbTable(this.a.checker, name.slice("db.".length), call.arguments);
    return this.a.triggerRegistrations.find((r) => !r.registry.declarations?.includes(by) && (table === undefined || r.table === table))?.table;
  }

  /** A member read for its value: not written, deleted or called, unless what is called is a method of the language's. */
  private isPlainRead(at: ts.Node): boolean {
    const p = at.parent;
    if (isAssigned(at) || ts.isDeleteExpression(p)) return false;
    if (!ts.isCallExpression(p) || p.expression !== at) return !ts.isTaggedTemplateExpression(p);
    const x = skipOuter(at as ts.Expression);
    const d = ts.isPropertyAccessExpression(x) ? targetOf(this.a, x.name)?.declarations : undefined;
    return !!d?.length && d.every((y) => this.a.program.isSourceFileDefaultLibrary(y.getSourceFile()));
  }

  /** A name that is not `ctx`: a function of the app used as a value goes where it cannot be followed. */
  private name(n: ts.Identifier): void {
    const p = outer(n).parent;
    if (ts.isCallExpression(p) && p.expression === outer(n)) return;
    const f = readFn(this.a, n);
    if (f && this.hooks.has(f) && ((ts.isPropertyAssignment(p) && keyOf(p.name) === "onSuccess") || (ts.isShorthandPropertyAssignment(p) && n.text === "onSuccess"))) return;
    if (f && (this.isAction ? this.a.becomesSync(f) : isAsync(f) || this.a.sync.has(f))) this.reasons.add(HOW.calls(n.text));
  }

  private call(fn: FnNode, n: ts.CallExpression): void {
    const callee = skipOuter(n.expression);
    const f = readFn(this.a, callee);
    if (f) {
      this.read(f);
      if (this.promises.has(f)) this.settled(fn, n);
      return;
    }
    // Something of the app that is not one function: a method, a member, a `let`, a parameter, or a member of an object of
    // the app whose type does not say.
    const named = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    const d = ts.isIdentifier(named) ? targetOf(this.a, named)?.declarations : undefined;
    let root: ts.Expression = callee;
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root) || ts.isElementAccessExpression(root)) root = skipOuter(root.expression);
    const global = !d?.length && ts.isIdentifier(root) && root !== callee && onlyDecl(this.a, root);
    if (!ts.isIdentifier(named) || d?.some((x) => this.a.inProject(x)) || (global && this.a.inProject(global) && isTopLevel(global))) this.reasons.add(HOW.calls(norm(callee, 40)));
  }

  /** A Promise must be awaited where it is made, or be what `fn` returns: synchronous, its value is there at once. */
  private settled(fn: FnNode, call: ts.Node): void {
    if (this.isAction) return;
    const x = outer(call);
    const p = x.parent;
    if (ts.isAwaitExpression(p)) return;
    if (ts.isArrayLiteralExpression(p) && promiseAll(outer(p).parent) && ts.isAwaitExpression(outer(outer(p).parent).parent)) return;
    let home: ts.Node = p;
    let tried = false;
    while (!isFnNode(home) && home.parent) {
      tried ||= ts.isTryStatement(home);
      home = home.parent;
    }
    if (home === fn && !tried && (ts.isReturnStatement(p) || fn.body === x)) return void this.promises.add(fn);
    // (What an `onSuccess` answers is only waited for.)
    if (isFnNode(home) && this.hooks.has(home) && !tried && (ts.isReturnStatement(p) || home.body === x)) return;
    this.reasons.add(HOW.promise(norm(call, 60)));
  }
  /** An `await` of a call the reader checks: on `ctx`, of a function of the app, or of a list of them. */
  private known(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (!ts.isCallExpression(x)) return false;
    if (promiseAll(x)) return (x.arguments[0] as ts.ArrayLiteralExpression).elements.every((y) => this.known(y));
    if (readFn(this.a, x.expression)) return true;
    // The start of the chain is a name `use` has checked, or will: `ctx.db.query(...).first()`, `db.get(...)`.
    let at: ts.Expression = x;
    while (ts.isCallExpression(at) || ts.isPropertyAccessExpression(at)) at = skipOuter(ts.isCallExpression(at) && this.a.isWrapDB(at) ? at.arguments[0]! : at.expression);
    const s = ts.isIdentifier(at) ? this.a.symbolOf(at) : undefined;
    const d = s?.declarations;
    if (s && this.firing.has(s)) return !!this.a.ctxPath(at);
    return !!d?.length && d.every((y) => ts.isParameter(y) || (ts.isBindingElement(y) && ts.isParameter(y.parent.parent))) && !!this.a.ctxPath(at);
  }
}

/** The whole call `ctx.db.query(...)` starts (`.withIndex(...).first()`), up to the one that runs it; any other as it is. */
function queryChain(call: ts.CallExpression): ts.CallExpression | undefined {
  const callee = skipOuter(call.expression);
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "query") return call;
  for (let at = call; ; ) {
    const m = outer(at).parent;
    if (!ts.isPropertyAccessExpression(m) || !QUERY_METHODS.has(m.name.text) || m.questionDotToken || !ts.isCallExpression(m.parent) || m.parent.expression !== m) return undefined;
    at = m.parent;
    if (QUERY_TERMINALS.has(m.name.text)) return at;
  }
}
/** `Promise.all([...])` */
const promiseAll = (n: ts.Node): boolean =>
  ts.isCallExpression(n) && n.expression.getText() === "Promise.all" && n.arguments.length === 1 && ts.isArrayLiteralExpression(n.arguments[0]!) && !n.arguments[0].elements.some(ts.isSpreadElement);

/** Whether `n` is written in `of`. */
const isWithin = (n: ts.Node, of: ts.Node): boolean => n === of || (!!n.parent && isWithin(n.parent, of));
/** The table a write names: `db.insert("t", doc)`, `db.patch("t", id, doc)`. */
function tableOf(a: Analysis, call: ts.CallExpression, name: string): string | undefined {
  const { table } = dbArgs(a.checker, name.slice("db.".length), call.arguments);
  const x = table && skipOuter(table);
  return x && ts.isStringLiteralLike(x) ? x.text : undefined;
}
/** A declaration outside every function. */
export function isTopLevel(d: ts.Node): boolean {
  for (let p: ts.Node = d.parent; p; p = p.parent) if (isFnNode(p)) return false;
  return true;
}

// ------------------------------------------------------------------------------------------------ the arguments

/** The names in an object literal of validators, all written out, or of a constant of convex-helpers. */
function literalNames(a: Analysis, e: ts.Expression): string[] | undefined {
  const o = skipOuter(e);
  if (!ts.isObjectLiteralExpression(o)) return undefined;
  const names = o.properties.flatMap<string | undefined>((p) => (ts.isSpreadAssignment(p) ? helperArgs(a, skipOuter(p.expression))?.names : undefined) ?? ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined));
  return names.every((x) => x !== undefined) ? names : undefined;
}
/** What an `args` declares: its names when they are written out, and the constant that holds it. */
function declaredArgs(a: Analysis, e: ts.Expression | undefined): { names: string[] | undefined; constant?: string } | undefined {
  if (!e) return { names: [] };
  const names = literalNames(a, e);
  if (names) return { names };
  const x = skipOuter(e);
  const helper = helperArgs(a, x);
  if (helper) return { names: helper.names };
  if (!ts.isIdentifier(x)) return undefined;
  const init = constantOf(a, x);
  const own = init && usesOf(a, x)?.every((u) => isRead(u)) ? literalNames(a, init) : undefined;
  return own ? { names: own, constant: x.text } : undefined;
}
/** A constant used as an `args`, spread, or read by name: never changed. */
const isRead = (u: ts.Identifier): boolean => {
  const p = outer(u).parent;
  return !isAssigned(u) && (ts.isPropertyAssignment(p) || ts.isSpreadAssignment(p));
};

/** Whether a function may read, of its second parameter (or `of` one called `name`), a name for which `beyond` holds, or the whole of it. */
function readsArgs(a: Analysis, fn: FnNode, beyond: (name: string) => boolean, name: ts.BindingName | undefined = paramsOf(fn)[1]?.name): boolean {
  const byName = (p: ts.ObjectBindingPattern) =>
    p.elements.every((x) => {
      const name = x.propertyName ?? x.name;
      return !x.dotDotDotToken && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && !beyond(name.text);
    });
  if (usesArguments(fn) || paramsOf(fn).some((x) => x.dotDotDotToken)) return true;
  if (!name) return false;
  if (ts.isObjectBindingPattern(name)) return !byName(name);
  if (!ts.isIdentifier(name)) return true;
  const param = a.checker.getSymbolAtLocation(name);
  let other = false;
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n !== name && !isMemberName(n) && a.symbolOf(n) === param) {
      const x = outer(n);
      const up = x.parent;
      if (ts.isPropertyAccessExpression(up) && up.expression === x) other ||= beyond(up.name.text) || isAssigned(up) || ts.isDeleteExpression(outer(up).parent);
      else other ||= !(ts.isVariableDeclaration(up) && ts.isObjectBindingPattern(up.name) && byName(up.name));
    }
    if (!other) ts.forEachChild(n, visit);
  };
  visit(fn);
  return other;
}
/** Whether `input` may read, or change, an argument its customization does not declare. */
const readsOtherArgs = (a: Analysis, fn: FnNode, names: readonly string[]): boolean => readsArgs(a, fn, (name) => !names.includes(name));

/**
 * convex-helpers takes a builder's arguments away before the handler; in Ember they stay. So every function built with it
 * must be in sight, declare none of them again, and have a handler that reads its arguments by name, those not among them.
 * `declares`: only that each declares arguments. (`input` gets all of those of a function that does not, unchecked.)
 */
function checkHandlers(a: Analysis, builder: ts.CallExpression, names: string[] | undefined, reasons: Set<string>, declares = false): void {
  if (!names) return void reasons.add(HOW.unknownArgs);
  const where = (n: ts.Node) => `\`${a.nameOf(n)}\` (${a.where(n)})`;
  const again = (e: ts.Expression | undefined, at: ts.Node) => {
    const own = declaredArgs(a, e)?.names;
    const both = own?.filter((x) => names.includes(x));
    if (!own) reasons.add(HOW.handlers(where(at)));
    else if (both!.length) reasons.add(HOW.twice(both!.map((x) => `\`${x}\``).join(", "), where(at)));
  };
  const propOf = (o: ts.ObjectLiteralExpression, name: string) => o.properties.find((p) => keyOf(p.name) === name);
  const definition = (call: ts.CallExpression): void => {
    const def = call.arguments.length === 1 ? skipOuter(call.arguments[0]!) : undefined;
    let handler: FnNode | undefined;
    if (declares) return void (def && ts.isObjectLiteralExpression(def) && propOf(def, "args") && !def.properties.some(ts.isSpreadAssignment) ? undefined : reasons.add(HOW.noArgs(where(call))));
    if (def && ts.isObjectLiteralExpression(def) && def.properties.every((p) => p.name && ts.isIdentifier(p.name))) {
      const args = propOf(def, "args");
      if (args) again(ts.isPropertyAssignment(args) ? args.initializer : ts.isShorthandPropertyAssignment(args) ? args.name : undefined, call);
      const h = propOf(def, "handler");
      handler = h && ts.isMethodDeclaration(h) ? h : h && (ts.isPropertyAssignment(h) || ts.isShorthandPropertyAssignment(h)) ? readFn(a, ts.isPropertyAssignment(h) ? h.initializer : h.name) : undefined;
    } else if (def) handler = readFn(a, def);
    if (!handler || readsArgs(a, handler, (x) => names.includes(x))) reasons.add(HOW.handlers(where(call)));
  };
  const seen = new Set<ts.Node>();
  const follow = (value: ts.Node): void => {
    if (seen.has(value)) return;
    seen.add(value);
    const x = outer(value);
    const p = x.parent;
    if (ts.isCallExpression(p) && p.expression === x) return definition(p);
    if (ts.isCallExpression(p) && p.arguments[0] === x && CUSTOM_BUILDERS.has(a.importOf(p.expression)?.name ?? "")) {
      const read = p.arguments[1] ? readCustom(a, p.arguments[1]) : undefined;
      if (read && read !== "NoOp" && "custom" in read && read.custom.args) again(read.custom.args, p);
      return follow(p);
    }
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && ts.isVariableDeclarationList(p.parent) && p.parent.flags & ts.NodeFlags.Const) {
      const uses = usesOf(a, p.name);
      return uses ? uses.forEach(follow) : void reasons.add(HOW.hidden);
    }
    reasons.add(HOW.hidden);
  };
  follow(builder);
}

/** What a definition says besides these goes to the builder's function. */
const DEFINITION = new Set(["args", "handler", "returns"]);
/** The members of a definition that go to the builder's function: none for a function alone; undefined: not every one is a value written there. */
export function extraOf(a: Analysis, call: ts.CallExpression): Array<ts.PropertyAssignment | ts.ShorthandPropertyAssignment> | undefined {
  const def = call.arguments.length === 1 ? skipOuter(call.arguments[0]!) : undefined;
  if (def && !ts.isObjectLiteralExpression(def)) return readFn(a, def) ? [] : undefined;
  if (!def) return undefined;
  const out: Array<ts.PropertyAssignment | ts.ShorthandPropertyAssignment> = [];
  for (const p of def.properties) {
    const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
    if (name === undefined) return undefined;
    if (DEFINITION.has(name)) continue;
    if ((ts.isPropertyAssignment(p) && isData(a, p.initializer)) || (ts.isShorthandPropertyAssignment(p) && isData(a, p.name))) out.push(p);
    else return undefined;
  }
  return out;
}
/** A value that is only data, the same whenever it is read: never a function, which may be given `ctx`. */
function isData(a: Analysis, e: ts.Expression, depth = 0): boolean {
  const x = skipOuter(e);
  if (depth > 8) return false;
  if (ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) || ts.isBigIntLiteral(x) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(x.kind)) return true;
  if (ts.isPrefixUnaryExpression(x)) return x.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(x.operand);
  if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => isData(a, y, depth + 1));
  if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && isData(a, p.initializer, depth + 1));
  // (`ROLES.admin`: a member of a constant that is only data, or of an enum.)
  let of: ts.Expression = x;
  while (ts.isPropertyAccessExpression(of)) of = skipOuter(of.expression);
  if (!ts.isIdentifier(of)) return false;
  if (of !== x) {
    const d = onlyDecl(a, of);
    if (d && ts.isEnumDeclaration(d)) return true;
  }
  const init = constantOf(a, of);
  return !!init && isData(a, init, depth + 1);
}
/** Whether each use of a builder can be written with what it passes apart, and passes only data. */
function checkExtra(a: Analysis, builder: ts.CallExpression, reasons: Set<string>): void {
  const d = builder.parent;
  const uses = ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && !d.type && constantOf(a, d.name) === builder ? usesOf(a, d.name) : undefined;
  if (!uses) return void reasons.add(HOW.extraGiven("a definition that is not in sight"));
  for (const u of uses) {
    const x = outer(u);
    const p = x.parent;
    // (One built on it gives it nothing: convex-helpers does not hand it on.)
    if (ts.isCallExpression(p) && p.arguments[0] === x && CUSTOM_BUILDERS.has(a.importOf(p.expression)?.name ?? "")) continue;
    if (!ts.isCallExpression(p) || p.expression !== x || !extraOf(a, p)) reasons.add(HOW.extraGiven(`\`${a.nameOf(p)}\` (${a.where(p)})`));
  }
}
/** Whether an expression is a builder that became a function of what a definition passes. */
export function isFactory(a: Analysis, e: ts.Expression): boolean {
  if (!ts.isIdentifier(skipOuter(e))) return false;
  const x = madeBy(a, e);
  const which = x !== "cycle" && ts.isCallExpression(x) ? a.importOf(x.expression)?.name : undefined;
  if (!which || !CUSTOM_BUILDERS.has(which)) return false;
  const plan = planBuilder(a, x as ts.CallExpression, which);
  return (plan.form === "ctx" || plan.form === "object") && !!plan.takes.extra;
}

/** `name`, or `name2`, ...: one that means nothing to the code of `moved`, so that a wrapper around it hides nothing of it. */
export function freshName(a: Analysis, name: string, moved: readonly ts.Node[], taken: readonly string[] = []): string {
  const used = new Set(taken);
  const visit = (n: ts.Node, of: ts.Node): void => {
    // Not one it declares itself (`(ctx) => ...`).
    if (ts.isIdentifier(n) && !isMemberName(n)) {
      const d = a.symbolOf(n)?.declarations;
      if (!d?.length || d.some((x) => x.getSourceFile() !== of.getSourceFile() || x.pos < of.pos || x.end > of.end)) used.add(n.text);
    }
    ts.forEachChild(n, (x) => visit(x, of));
  };
  for (const n of moved) visit(n, n);
  let out = name;
  for (let i = 2; used.has(out); i++) out = `${name}${i}`;
  return out;
}

// ------------------------------------------------------------------------------------------------ the report

const behind = new WeakMap<Analysis, ReadonlyMap<ts.CallExpression, string[]>>();
/** The functions of the app each custom builder call stands behind, through builders made from it: `file:name`. */
export function functionsBehind(a: Analysis): ReadonlyMap<ts.CallExpression, string[]> {
  const known = behind.get(a);
  if (known) return known;
  const out = new Map<ts.CallExpression, string[]>();
  behind.set(a, out);
  const customs = (e: ts.Expression, seen = new Set<ts.Node>()): ts.CallExpression[] => {
    const x = skipOuter(e);
    if (seen.has(x)) return [];
    seen.add(x);
    if (ts.isCallExpression(x)) {
      const name = a.importOf(x.expression)?.name;
      if (name && CUSTOM_BUILDERS.has(name)) return [x, ...(x.arguments[0] ? customs(x.arguments[0], seen) : [])];
      const wrapped = a.wrapped.baseOf(x, (y) => a.builderKind(y));
      if (wrapped) return [x, ...customs(wrapped.base, seen)];
      // A factory: `withRole("admin")({ ... })`.
      const f = a.writtenFn(x.expression);
      return f ? a.returnsOf(f).flatMap((r) => (r ? customs(r, seen) : [])) : [];
    }
    if (!ts.isIdentifier(x) && !ts.isPropertyAccessExpression(x)) return [];
    const d = a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
    return d && (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer && a.inProject(d) ? customs(d.initializer, seen) : [];
  };
  a.eachFile((sf) => {
    const visit = (n: ts.Node): void => {
      // A builder's call (never the call that makes one), whatever it is given: `authed({ args, handler })`, `authed(...def)`.
      if (ts.isCallExpression(n) && n.arguments.length && a.builderKind(n.expression) && !a.builderKind(n)) for (const c of customs(n.expression)) {
        const names = out.get(c) ?? [];
        names.push(`${a.rel(sf.fileName)}:${a.nameOf(n)}`);
        out.set(c, names);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  });
  return out;
}

const PRINTABLE = new Set(["Doc", "Id", "Array", "ReadonlyArray", "Record", "Set", "Map", "Date", "string", "number", "boolean", "bigint", "null", "undefined", "unknown", "void", "true", "false", "readonly"]);
/**
 * The type of what a refused builder's `input` (or `customCtx` function) added to `ctx`, for its handlers: `{ user:
 * Doc<"users"> }`. A field whose type needs a name of another file is `unknown`. Undefined: nothing is known to be added.
 */
export function addedCtxType(a: Analysis, n: ts.CallExpression): string | undefined {
  const mod = n.arguments[1];
  if (!mod) return undefined;
  let m = skipOuter(mod);
  if (ts.isIdentifier(m)) m = skipOuter(a.constInit(m) ?? m);
  const viaCtx = ts.isCallExpression(m) && a.importOf(m.expression)?.name === "customCtx";
  const fn = a.middlewareOf(m);
  if (!fn) return undefined;
  const fields = new Map<string, string>();
  for (const r of a.returnsOf(fn)) {
    if (!r) continue;
    let t: ts.Type | undefined = a.checker.getAwaitedType(a.checker.getTypeAtLocation(skipOuter(r)));
    if (!viaCtx) {
      const c = t?.getProperty("ctx");
      t = c && a.checker.getTypeOfSymbolAtLocation(c, r);
    }
    if (!t || t.flags & ts.TypeFlags.Any) continue;
    for (const p of t.getProperties()) {
      if (OWN_CTX.includes(p.name) || !/^[A-Za-z_$][\w$]*$/.test(p.name)) continue;
      const text = a.checker.typeToString(a.checker.getTypeOfSymbolAtLocation(p, r), r, ts.TypeFormatFlags.NoTruncation);
      const names = text.replace(/"(?:[^"\\]|\\.)*"/g, '""').match(/[A-Za-z_$][\w$]*(?!\??:)\b(?!\??:)/g) ?? [];
      const type = text.length <= 200 && names.every((x) => PRINTABLE.has(x)) ? text : "unknown";
      fields.set(p.name, fields.has(p.name) && fields.get(p.name) !== type ? "unknown" : type);
    }
  }
  return fields.size ? `{ ${[...fields].map(([k, t]) => `${k}: ${t}`).join("; ")} }` : undefined;
}

export interface AppStates {
  states: State[];
  gone: ReadonlySet<ts.Node>;
  flushes: BuilderStates["flushes"];
  tests: BuilderStates["tests"];
}
const kept = new WeakMap<Analysis, AppStates>();
/** The states of the transaction that the converted builders' values became, and what goes with them (states.ts). */
export function appStates(a: Analysis): AppStates {
  let out = kept.get(a);
  if (out) return out;
  const states = new Set<State>();
  const gone = new Set<ts.Node>();
  const flushes: BuilderStates["flushes"] = [];
  const tests = new Set<BuilderStates["tests"][number]>();
  const visit = (n: ts.Node): void => {
    const which = ts.isCallExpression(n) ? a.importOf(n.expression)?.name : undefined;
    if (which && CUSTOM_BUILDERS.has(which)) {
      const plan = planBuilder(a, n as ts.CallExpression, which);
      const of = statesIn(plan);
      flushes.push(...(of?.flushes ?? []));
      for (const s of of?.states ?? []) states.add(s);
      for (const t of of?.tests ?? []) tests.add(t);
      for (const x of of?.gone ?? []) gone.add(x);
      // The constant that held it: nothing is left of it.
      const held = plan.form === "base" && plan.of === "states" && plan.name ? onlyDecl(a, plan.name as ts.Identifier)?.parent.parent : undefined;
      if (held) gone.add(held);
    }
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit, (sf) => a.files.has(sf.fileName) && !sf.isDeclarationFile);
  kept.set(a, (out = { states: [...states], gone, flushes, tests: [...tests] }));
  return out;
}
