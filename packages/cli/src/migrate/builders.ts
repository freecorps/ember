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

import ts from "typescript";
import { isAsync, isFnNode, norm, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { BUILDERS, CUSTOM_BUILDERS, QUERY_TERMINALS, type BuilderKind } from "./apis.ts";
import { claimAdvice, identityUses, isIdentityCall } from "./identity.ts";

export type BuilderPlan =
  /** `customCtx(triggers.wrapDB)`: Ember fires triggers on every write, so the base builder is the same. */
  | { form: "base" }
  /** `customCtx(fn)` */
  | { form: "ctx"; fn: ts.Expression }
  /**
   * `{ args, input }`, inline. `only`: the names of the arguments `input` gets, or the constant that has them as keys,
   * when it may read others: convex-helpers hands it those the customization declares, Ember's middleware gets every
   * argument of the call.
   */
  | { form: "object"; object: ts.ObjectLiteralExpression; input: ts.PropertyAssignment; only?: string[] | string }
  /** `base`: whether the base is a builder of Convex, or one made from it, so that the refusing one can stay on it. */
  | { form: "refuse"; reasons: string[]; base: boolean };

/** Members of `ctx` that Ember's code and the handlers rely on: a builder that adds one replaces it. */
const OWN_CTX = ["db", "auth", "storage", "scheduler", "runQuery", "runMutation", "runAction", "vectorSearch", "sql", "meta", "__proto__"];
/** The rest of what Ember's `ctx` has: reading one is not reading what an earlier builder added. */
const EMBER_CTX = ["now", "random", "component", "authCommands", "authAdmin", "env", "shards", "shard", "onShard", "images", "browser", "aiSearch"];
/** The calls on `ctx` a builder may make: reads, whose answer is the same in Ember. (A write fires triggers there.) */
const READS = new Set(["db.get", "db.query", "db.normalizeId", "auth.getUserIdentity", "storage.getUrl", "storage.getMetadata", "runQuery"]);
/** An action's own: each runs a function of its own. */
const ACTION_CALLS = new Set(["runMutation", "runAction"]);
/** What Ember's identity has as Convex's does; the other claims are in its `claims`. */
const IDENTITY = new Set(["subject", "issuer"]);
const QUERY_METHODS = new Set(["withIndex", "withSearchIndex", "fullTableScan", "order", "filter", ...QUERY_TERMINALS]);
const KIND: Record<string, BuilderKind> = { customQuery: "query", customMutation: "mutation", customAction: "action" };
/** The argument constants of convex-helpers, written out: their validators are Convex's, which Ember does not take. */
const HELPER_ARGS: Record<string, { names: string[]; text: (v: string) => string }> = {
  SessionIdArg: { names: ["sessionId"], text: (v) => `{ sessionId: ${v}.string() }` },
};
/** What to write for an `args` that is one of those constants, given the local name of `v`. */
export function helperArgs(a: Analysis, e: ts.Expression): ((v: string) => string) | undefined {
  const r = a.exportOf(e);
  return r?.module.startsWith("convex-helpers/") && Object.hasOwn(HELPER_ARGS, r.name) ? HELPER_ARGS[r.name]!.text : undefined;
}

const HOW = {
  arguments: "its arguments cannot be read",
  helpers: (name: string) => `\`${name}\` is not known to be convex-helpers' own`,
  base: "what it is built on is not one of Convex's builders, or a constant made from one",
  zod: "it validates with zod: use `v` validators and their refinements",
  named: "its customization is not `customCtx(fn)` or `{ args, input }` written inline",
  triggers: "not every trigger of its `Triggers` was converted: each must be a top-level `register(\"table\", (ctx, change) => ...)`, without `innerDb`, and the builder on Convex's own `mutation`",
  fn: (what: string) => `\`${what}\` is not one function the codemod can read: a \`const\` or a \`function\` of the app, declared once and never reassigned`,
  extra: "its function takes a parameter more, which each definition passes (or has a rest parameter, or uses `arguments`): make the builder a function of it, `withRole({ role })({ args, handler })`",
  onSuccess: "`input` returns `onSuccess`: return it from the middleware",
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

export function planBuilder(a: Analysis, n: ts.CallExpression, which: string): BuilderPlan {
  const [base, mod] = n.arguments;
  if (!base || !mod || n.arguments.some(ts.isSpreadElement)) return { form: "refuse", reasons: [HOW.arguments], base: false };
  const reasons = new Set<string>();
  const refuse = (...more: string[]): BuilderPlan => ({ form: "refuse", reasons: [...new Set([...reasons, ...more])], base: onConvex });
  const kind = KIND[which];
  const onConvex = isBuilder(a, base, kind);
  if (!onConvex) reasons.add(HOW.base);
  if (/^z/.test(which)) return refuse(HOW.zod);
  if (!isHelper(a, n.expression, which, "customFunctions")) return refuse(HOW.helpers(n.expression.getText()));
  const isAction = kind === "action";
  const m = skipOuter(mod);

  if (ts.isCallExpression(m)) {
    if (a.importOf(m.expression)?.name !== "customCtx") return refuse(HOW.named);
    if (!isHelper(a, m.expression, "customCtx", "customFunctions")) return refuse(HOW.helpers("customCtx"));
    const arg = m.arguments[0];
    if (m.arguments.length !== 1 || !arg || ts.isSpreadElement(arg)) return refuse(HOW.arguments);
    const x = skipOuter(arg);
    if (ts.isPropertyAccessExpression(x) && x.name.text === "wrapDB") {
      if (kind !== "mutation" || !isConvexBuilder(a, base) || !triggersConverted(a, x.expression)) reasons.add(HOW.triggers);
      return reasons.size ? refuse() : { form: "base" };
    }
    const fn = readFn(a, arg);
    if (!fn) return refuse(HOW.fn(norm(arg, 40)));
    new Reader(a, isAction, reasons).builder(fn, 1, (r) => r.keys(r.returned, true));
    return reasons.size ? refuse() : { form: "ctx", fn: arg };
  }

  if (!ts.isObjectLiteralExpression(m)) return refuse(HOW.named);
  const prop = (name: string) => m.properties.filter((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name);
  const [input] = prop("input");
  const [args] = prop("args");
  if (!input || m.properties.length !== (args ? 2 : 1)) return refuse(HOW.named);
  const fn = readFn(a, input.initializer);
  if (!fn) return refuse(HOW.fn(norm(input.initializer, 40)));
  new Reader(a, isAction, reasons).builder(fn, 2, (r) => r.inputResult());
  const declared = declaredArgs(a, args?.initializer);
  if (!declared) return refuse(HOW.unknownArgs);
  if (declared.names?.length !== 0) checkHandlers(a, n, declared.names, reasons);
  if (reasons.size) return refuse();
  const only = readsOtherArgs(a, fn, declared.names ?? []) ? (declared.constant ?? declared.names) : undefined;
  return { form: "object", object: m, input, ...(only ? { only } : {}) };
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
export function isBuilder(a: Analysis, e: ts.Expression, kind: BuilderKind | undefined, depth = 0): boolean {
  if (depth > 8) return false;
  if (isConvexBuilder(a, e, kind)) return true;
  const x = skipOuter(e);
  if (ts.isCallExpression(x)) {
    const name = a.importOf(x.expression)?.name;
    if (name && CUSTOM_BUILDERS.has(name)) return !kind || KIND[name.replace(/^zC/, "c")] === kind;
    // (One the app wraps refuses by itself.)
    const wrapped = a.wrapped.baseOf(x, (y) => a.builderKind(y));
    return !!wrapped && isBuilder(a, wrapped.base, kind, depth + 1);
  }
  const init = ts.isIdentifier(x) ? constantOf(a, x) : undefined;
  return !!init && isBuilder(a, init, kind, depth + 1);
}

/** The only declaration of what a name refers to, through imports. */
function onlyDecl(a: Analysis, id: ts.Identifier): ts.Declaration | undefined {
  const s = targetOf(a, id);
  return s?.declarations?.length === 1 ? s.declarations[0] : undefined;
}
function targetOf(a: Analysis, id: ts.Node): ts.Symbol | undefined {
  const s = a.symbolOf(ts.isIdentifier(id) && ts.isShorthandPropertyAssignment(id.parent) ? id.parent : id);
  return s && s.flags & ts.SymbolFlags.Alias ? a.checker.getAliasedSymbol(s) : s;
}
/** The initializer of the `const` of the app a name refers to. */
function constantOf(a: Analysis, id: ts.Identifier): ts.Expression | undefined {
  const d = onlyDecl(a, id);
  if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !a.inProject(d)) return undefined;
  return ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const ? d.initializer : undefined;
}

const references = new WeakMap<Analysis, Map<ts.Symbol, ts.Identifier[]>>();
/**
 * Every use of a name of the app, its declaration and the import and export specifiers left out; undefined when some
 * cannot be seen: its module is taken whole somewhere (`import()`, `export * as`, `f(ns)`).
 */
function usesOf(a: Analysis, d: ts.Node): ts.Identifier[] | undefined {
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
    for (const sf of a.program.getSourceFiles()) if (!sf.isDeclarationFile && !/\/(node_modules|_generated)\//.test(sf.fileName)) visit(sf);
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
function outer(n: ts.Node): ts.Node {
  let x = n;
  while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isNonNullExpression(x.parent) || ts.isSatisfiesExpression(x.parent) || ts.isTypeAssertionExpression(x.parent)) x = x.parent;
  return x;
}
/** Whether a name is assigned to: `x = …`, `x++`, `[x] = …`, `({ y: x } = …)`, `for (x of …)`. */
function isAssigned(id: ts.Node): boolean {
  let x = outer(id);
  for (let p = x.parent; ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p); p = x.parent) x = outer(p);
  const p = x.parent;
  if (ts.isBinaryExpression(p)) return p.left === x && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken;
  return (ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === x;
}

/** The function an expression is, when it is written there or is one declaration of the app that nothing changes. */
function readFn(a: Analysis, e: ts.Expression, depth = 0): FnNode | undefined {
  const x = skipOuter(e);
  if (isFnNode(x)) return "asteriskToken" in x && x.asteriskToken ? undefined : x;
  if (!ts.isIdentifier(x) || depth > 8) return undefined;
  const d = onlyDecl(a, x);
  if (d && ts.isFunctionDeclaration(d) && a.inProject(d)) return d.body && !d.asteriskToken && usesOf(a, x)?.every((u) => !isAssigned(u)) ? d : undefined;
  const init = constantOf(a, x);
  return init && readFn(a, init, depth + 1);
}

const mentions = (n: ts.Node, name: string): boolean => (ts.isIdentifier(n) && n.text === name) || !!ts.forEachChild(n, (x) => mentions(x, name));

/** Whether a function, or one of the app it calls, uses more of the identity than Ember's has under the same name. */
function readsClaims(a: Analysis, fn: FnNode, seen = new Set<FnNode>()): boolean {
  if (seen.has(fn)) return false;
  seen.add(fn);
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (hit) return;
    if (isIdentityCall(n)) hit = identityUses(a, n).some((u) => !u.field || !IDENTITY.has(u.field));
    const f = ts.isCallExpression(n) ? a.functionOf(n.expression) : undefined;
    if (f) hit ||= readsClaims(a, f, seen);
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return hit;
}

/** Whether every trigger of a `Triggers` is one the codemod converts (rewrite.ts `triggerRegistrations`). */
function triggersConverted(a: Analysis, e: ts.Expression): boolean {
  const id = skipOuter(e);
  const init = ts.isIdentifier(id) ? constantOf(a, id) : undefined;
  if (!init || !ts.isNewExpression(init) || !isHelper(a, init.expression, "Triggers", "triggers")) return false;
  return !!usesOf(a, id)?.every((r) => {
    const p = outer(r).parent;
    if (!ts.isPropertyAccessExpression(p) || p.questionDotToken) return false;
    if (p.name.text === "wrapDB") return !isAssigned(p);
    const call = p.parent;
    if (p.name.text !== "register" || !ts.isCallExpression(call) || call.expression !== p || !ts.isExpressionStatement(call.parent) || !ts.isSourceFile(call.parent.parent)) return false;
    const [table, fn] = call.arguments;
    const f = fn && skipOuter(fn);
    return call.arguments.length === 2 && ts.isStringLiteralLike(table!) && !!f && isFnNode(f) && (!isAsync(f) || a.becomesSync(f)) && !mentions(f, "innerDb") && !readsClaims(a, f);
  });
}

// ------------------------------------------------------------------------------------------------ the function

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
  private readonly a: Analysis;
  private readonly isAction: boolean;
  private readonly reasons: Set<string>;
  constructor(a: Analysis, isAction: boolean, reasons: Set<string>) {
    this.a = a;
    this.isAction = isAction;
    this.reasons = reasons;
  }

  /** `most`: the parameters the converted code passes. */
  builder(fn: FnNode, most: number, result: (r: this) => void): void {
    if (fn.parameters.length > most || fn.parameters.some((p) => p.dotDotDotToken || p.initializer) || usesArguments(fn)) this.reasons.add(HOW.extra);
    this.returned = this.a.returnsOf(fn).filter((r) => r !== null);
    const ctx = fn.parameters[0]?.name;
    this.ctx = ctx && this.a.checker.getSymbolAtLocation(ctx);
    result(this);
    // Again while it learns that a call is a Promise: `const load = (ctx, id) => ctx.db.get(id)`.
    for (let before = -1; before !== this.promises.size; ) {
      before = this.promises.size;
      this.seen.clear();
      this.read(fn, 0, ["ctx"]);
    }
    const isRead = (n: ts.Node): boolean => (isFnNode(n) && this.seen.has(n)) || (!!n.parent && isRead(n.parent));
    for (const call of this.identities) for (const u of identityUses(this.a, call, isRead)) if (!u.field || !IDENTITY.has(u.field)) this.reasons.add(HOW.identity(norm(u.node, 60), u.field));
  }

  /** `{ ctx: { ... }, args: {} }` */
  inputResult(): void {
    for (const e of this.returned) {
      const o = this.literal(e);
      if (!o) {
        this.reasons.add(HOW.returns);
        continue;
      }
      for (const p of o.properties) {
        const name = p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;
        const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
        if (name === "ctx" && value) this.keys([value], true);
        else if (name === "args") {
          const args = value && this.literal(value);
          if (!args || args.properties.length) this.reasons.add(HOW.args);
        } else this.reasons.add(name === "onSuccess" ? HOW.onSuccess : HOW.returns);
      }
    }
  }
  /** Every key an object literal adds to `ctx`. */
  keys(values: readonly ts.Expression[], top = false): void {
    for (const e of values) {
      const o = this.literal(e);
      if (!o) {
        this.reasons.add(HOW.returns);
        continue;
      }
      if (top) this.added.add(o);
      for (const p of o.properties) {
        if (ts.isSpreadAssignment(p)) {
          // Its own `...ctx` adds nothing (`use` checks what is done with it).
          if (top && this.ctx && this.a.symbolOf(skipOuter(p.expression)) === this.ctx) continue;
          this.keys([p.expression]);
          continue;
        }
        const name = (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
        if (name === undefined) this.reasons.add(HOW.returns);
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

  /** Reads a function whose parameter `at` is `path` (none: it gets nothing of `ctx`). */
  private read(fn: FnNode, at = -1, path: readonly string[] = []): void {
    const key = `${at}:${path.join(".")}`;
    const seen = this.seen.get(fn) ?? new Set();
    if (seen.has(key)) return;
    this.seen.set(fn, seen.add(key));
    const name = this.a.nameOf(fn);
    // (A call in synchronous code goes to the synchronous copy of a helper that has one; the builder's own function has no call.)
    const copied = this.seen.size > 1 && this.a.twins.has(fn) && this.a.sync.has(fn);
    if (this.isAction && this.a.becomesSync(fn)) this.reasons.add(HOW.sync(name));
    if (!this.isAction && !copied && (this.a.sharedWithActions.has(fn) || this.a.callers.unseen(fn))) return void this.reasons.add(HOW.shared(name));
    if (!this.isAction && isAsync(fn) && !copied && !this.a.becomesSync(fn)) this.reasons.add(HOW.async);
    if (isAsync(fn)) this.promises.add(fn);
    const ctx = new Map<ts.Symbol, readonly string[]>();
    const param = fn.parameters[at];
    if (param) {
      if (param.dotDotDotToken || param.initializer || usesArguments(fn)) this.reasons.add(HOW.ctx(norm(param, 40)));
      const bind = (n: ts.Node, p: readonly string[]) => {
        const s = this.a.checker.getSymbolAtLocation(n);
        if (s) ctx.set(s, p);
      };
      if (ts.isIdentifier(param.name)) bind(param.name, path);
      else if (ts.isObjectBindingPattern(param.name) && param.name.elements.every((x) => !x.dotDotDotToken && !x.initializer && ts.isIdentifier(x.name) && (!x.propertyName || ts.isIdentifier(x.propertyName)))) {
        for (const x of param.name.elements) bind(x.name, [...path, ((x.propertyName ?? x.name) as ts.Identifier).text]);
      } else this.reasons.add(HOW.ctx(norm(param, 40)));
    }
    const visit = (n: ts.Node): void => {
      // (`f(ctx)<T>` is one of its types too, with a call in it.)
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
      if (isIdentityCall(n)) this.identities.add(n);
      if (n.kind === ts.SyntaxKind.ThisKeyword) this.reasons.add(HOW.calls("this"));
      if (ts.isIdentifier(n) && !isMemberName(n) && !isDeclaredName(n)) {
        const s = this.a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) ? n.parent : n);
        const p = s && ctx.get(s);
        if (p) this.use(fn, n, p);
        else this.name(n);
      }
      if (ts.isCallExpression(n)) this.call(fn, n);
      if (ts.isAwaitExpression(n) && !this.isAction && !this.known(n.expression)) this.reasons.add(HOW.promise(norm(n, 60)));
      if (ts.isForOfStatement(n) && n.awaitModifier && !this.isAction) this.reasons.add(HOW.promise(norm(n.expression, 60)));
      // A function inside: what it returns is its caller's, which is not followed.
      if (n !== fn && isFnNode(n) && (this.isAction ? this.a.becomesSync(n) : isAsync(n))) this.reasons.add(this.isAction ? HOW.sync(this.a.nameOf(n)) : HOW.promise(norm(n, 60)));
      ts.forEachChild(n, visit);
    };
    for (const p of fn.parameters) {
      visit(p.name); // (the defaults in a pattern)
      if (p.initializer) visit(p.initializer);
    }
    if (fn.body) visit(fn.body);
  }

  /** One use of `ctx`, or of the member of it at `path`. */
  private use(fn: FnNode, id: ts.Identifier, path: readonly string[]): void {
    let at = outer(id);
    const p = at.parent;
    const bad = () => void this.reasons.add(HOW.ctx(norm(at.parent, 60)));
    if (ts.isSpreadAssignment(p)) return path.length === 1 && this.added.has(p.parent) ? undefined : bad();
    if (ts.isCallExpression(p) && p.expression !== at) {
      const i = p.arguments.indexOf(at as ts.Expression);
      const f = readFn(this.a, p.expression);
      if (i < 0 || p.arguments.slice(0, i).some(ts.isSpreadElement) || !f || !f.parameters[i] || path.length > 2) return bad();
      return this.read(f, i, path);
    }
    let members = path.slice(1);
    while (ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at && !at.parent.questionDotToken) {
      members = [...members, at.parent.name.text];
      at = outer(at.parent);
    }
    // A field the builder it is made from added (`ctx.user.role`): read, or a method of the language's own on it.
    const [first] = members;
    if (first !== undefined && !OWN_CTX.includes(first) && !EMBER_CTX.includes(first)) return this.isPlainRead(at) ? undefined : bad();
    const name = members.join(".");
    if (!(READS.has(name) || (this.isAction && ACTION_CALLS.has(name))) || !ts.isCallExpression(at.parent) || at.parent.expression !== at || at.parent.questionDotToken) {
      // `db.query(...)` is a call in the middle of a chain: the loop above stops at it.
      return bad();
    }
    const call = queryChain(at.parent);
    if (!call) return bad();
    if (name !== "db.normalizeId") this.settled(fn, call);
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
    while (ts.isCallExpression(at) || ts.isPropertyAccessExpression(at)) at = skipOuter(at.expression);
    const d = ts.isIdentifier(at) ? this.a.symbolOf(at)?.declarations : undefined;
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

/** A declaration outside every function. */
function isTopLevel(d: ts.Node): boolean {
  for (let p: ts.Node = d.parent; p; p = p.parent) if (isFnNode(p)) return false;
  return true;
}

function usesArguments(fn: FnNode): boolean {
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n.text === "arguments") hit = true;
    // An arrow function has its parent's `arguments`.
    if (!hit && !(isFnNode(n) && !ts.isArrowFunction(n))) ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return hit;
}

// ------------------------------------------------------------------------------------------------ the arguments

/** The names in an object literal of validators, all written out. */
function literalNames(e: ts.Expression): string[] | undefined {
  const o = skipOuter(e);
  if (!ts.isObjectLiteralExpression(o)) return undefined;
  const names = o.properties.map((p) => ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined));
  return names.every((x) => x !== undefined) ? names : undefined;
}
/** What an `args` declares: its names when they are written out, and the constant that holds it. */
function declaredArgs(a: Analysis, e: ts.Expression | undefined): { names: string[] | undefined; constant?: string } | undefined {
  if (!e) return { names: [] };
  const names = literalNames(e);
  if (names) return { names };
  const x = skipOuter(e);
  if (!ts.isIdentifier(x)) return undefined;
  const helper = a.exportOf(x);
  if (helper?.module.startsWith("convex-helpers/") && Object.hasOwn(HELPER_ARGS, helper.name)) return { names: HELPER_ARGS[helper.name]!.names };
  const init = constantOf(a, x);
  const own = init && usesOf(a, x)?.every((u) => isRead(u)) ? literalNames(init) : undefined;
  return own ? { names: own, constant: x.text } : undefined;
}
/** A constant used as an `args`, spread, or read by name: never changed. */
const isRead = (u: ts.Identifier): boolean => {
  const p = outer(u).parent;
  return !isAssigned(u) && (ts.isPropertyAssignment(p) || ts.isSpreadAssignment(p));
};

/** Whether a function may read, of its second parameter, a name for which `beyond` holds, or the whole of it. */
function readsArgs(a: Analysis, fn: FnNode, beyond: (name: string) => boolean): boolean {
  const byName = (p: ts.ObjectBindingPattern) =>
    p.elements.every((x) => {
      const name = x.propertyName ?? x.name;
      return !x.dotDotDotToken && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && !beyond(name.text);
    });
  const p = fn.parameters[1];
  if (usesArguments(fn) || fn.parameters.some((x) => x.dotDotDotToken)) return true;
  if (!p) return false;
  if (ts.isObjectBindingPattern(p.name)) return !byName(p.name);
  if (!ts.isIdentifier(p.name)) return true;
  const param = a.checker.getSymbolAtLocation(p.name);
  let other = false;
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n !== p.name && !isMemberName(n) && a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) ? n.parent : n) === param) {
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
 */
function checkHandlers(a: Analysis, builder: ts.CallExpression, names: string[] | undefined, reasons: Set<string>): void {
  if (!names) return void reasons.add(HOW.unknownArgs);
  const where = (n: ts.Node) => `\`${a.nameOf(n)}\` (${a.where(n)})`;
  const again = (e: ts.Expression | undefined, at: ts.Node) => {
    const own = declaredArgs(a, e)?.names;
    const both = own?.filter((x) => names.includes(x));
    if (!own) reasons.add(HOW.handlers(where(at)));
    else if (both!.length) reasons.add(HOW.twice(both!.map((x) => `\`${x}\``).join(", "), where(at)));
  };
  const propOf = (o: ts.ObjectLiteralExpression, name: string) => o.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === name);
  const definition = (call: ts.CallExpression): void => {
    const def = call.arguments.length === 1 ? skipOuter(call.arguments[0]!) : undefined;
    let handler: FnNode | undefined;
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
      const mod = p.arguments[1] && skipOuter(p.arguments[1]);
      const args = mod && ts.isObjectLiteralExpression(mod) ? propOf(mod, "args") : undefined;
      if (args) again(ts.isPropertyAssignment(args) ? args.initializer : undefined, p);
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

/** `name`, or `name2`, ...: one that means nothing to the code of `moved`, so that a wrapper around it hides nothing of it. */
export function freshName(a: Analysis, name: string, moved: readonly ts.Node[], taken: readonly string[] = []): string {
  const used = new Set(taken);
  const visit = (n: ts.Node, of: ts.Node): void => {
    // Not one it declares itself (`(ctx) => ...`).
    if (ts.isIdentifier(n) && !isMemberName(n)) {
      const d = a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) ? n.parent : n)?.declarations;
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
  const customs = (e: ts.Expression, depth = 0): ts.CallExpression[] => {
    if (depth > 8) return [];
    const x = skipOuter(e);
    if (ts.isCallExpression(x)) {
      const name = a.importOf(x.expression)?.name;
      if (name && CUSTOM_BUILDERS.has(name)) return [x, ...(x.arguments[0] ? customs(x.arguments[0], depth + 1) : [])];
      const wrapped = a.wrapped.baseOf(x, (y) => a.builderKind(y));
      if (wrapped) return [x, ...customs(wrapped.base, depth + 1)];
      // A factory: `withRole("admin")({ ... })`.
      const f = a.functionOf(x.expression);
      return f ? a.returnsOf(f).flatMap((r) => (r ? customs(r, depth + 1) : [])) : [];
    }
    if (!ts.isIdentifier(x) && !ts.isPropertyAccessExpression(x)) return [];
    const d = a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
    return d && (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer && a.inProject(d) ? customs(d.initializer, depth + 1) : [];
  };
  for (const sf of a.program.getSourceFiles()) {
    if (!a.files.has(sf.fileName)) continue;
    const visit = (n: ts.Node): void => {
      // A builder's call (never the call that makes one): `authed({ args, handler })`, `authed(async (ctx) => ...)`.
      if (ts.isCallExpression(n) && n.arguments.length === 1) {
        const def = skipOuter(n.arguments[0]!);
        const makes = ts.isObjectLiteralExpression(def) ? def.properties.some((p) => p.name?.getText() === "handler") : isFnNode(def);
        if (makes) for (const c of customs(n.expression)) {
          const names = out.get(c) ?? [];
          names.push(`${a.rel(sf.fileName)}:${a.nameOf(n)}`);
          out.set(c, names);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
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
  if (ts.isCallExpression(m) && !viaCtx && m.arguments[0]) m = skipOuter(m.arguments[0]); // customCtxAndArgs({ ... })
  const fn = viaCtx ? a.functionOf((m as ts.CallExpression).arguments[0]!) : a.middlewareOf(m);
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
