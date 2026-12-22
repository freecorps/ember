// Whether a `ctx`, or its `auth`, is the one Convex gave (`ember migrate convex`): the first parameter of a function that is
// registered, or what every call of a helper hands on of one. An app may make its own (`need({ ...ctx, auth: { getUserIdentity:
// … } })`), and what that answers is no identity of Ember's. A list of what is real: a name that does not resolve, a call out
// of sight and an object the app writes are not.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { BUILDERS, CUSTOM_BUILDERS } from "./apis.ts";

type Test = (e: ts.Expression) => boolean;
type Seen = Set<ts.Node>;

/** A `ctx` of Convex's own. */
export function isRealCtx(a: Analysis, e: ts.Expression, seen: Seen = new Set()): boolean {
  const x = skipOuter(e);
  if (ts.isCallExpression(x)) return a.isWrapDB(x) && isRealCtx(a, x.arguments[0]!, seen);
  const d = declared(a, x);
  if (!d) return false;
  if (ts.isVariableDeclaration(d)) return isConst(d) && ts.isIdentifier(d.name) && isRealCtx(a, d.initializer!, seen);
  if (ts.isParameter(d)) return isGiven(a, d, d.name, "ctx", (y) => isRealCtx(a, y, seen), seen);
  // `onSuccess: ({ ctx }) => …`, and a helper that takes it among others: `({ ctx, id }) => …`
  const p = d.parent.parent;
  const key = keyOf(d);
  if (key === undefined || !ts.isParameter(p) || !isFnNode(p.parent)) return false;
  if (a.hookKinds.has(p.parent)) return key === "ctx" && !isAssigned(a, p.parent, d.name) && a.callers.records.ends(p.parent).every((end) => !end.call);
  return isGiven(a, p, d.name, "member", (y) => {
    const value = memberOf(y, key);
    return !!value && isRealCtx(a, value, seen);
  }, seen);
}

/** The `auth` of one: `ctx.auth`, `const { auth } = ctx`, a parameter that is given it. */
export function isRealAuth(a: Analysis, e: ts.Expression, seen: Seen = new Set()): boolean {
  return isAuthOfCtx(a, e, seen) && isAuthKept(a);
}
function isAuthOfCtx(a: Analysis, e: ts.Expression, seen: Seen): boolean {
  const x = skipOuter(e);
  if (ts.isPropertyAccessExpression(x)) return x.name.text === "auth" && isRealCtx(a, x.expression, seen);
  const d = declared(a, x);
  if (!d) return false;
  if (ts.isVariableDeclaration(d)) return isConst(d) && ts.isIdentifier(d.name) && isAuthOfCtx(a, d.initializer!, seen);
  if (ts.isParameter(d)) return isGiven(a, d, d.name, "member", (y) => isAuthOfCtx(a, y, seen), seen);
  const from = d.parent.parent;
  const key = keyOf(d);
  if (key === undefined) return false;
  if (ts.isVariableDeclaration(from)) return key === "auth" && isConst(from) && isRealCtx(a, from.initializer!, seen);
  if (!ts.isParameter(from) || !isFnNode(from.parent)) return false;
  const before = new Set(seen);
  if (key === "auth" && isGiven(a, from, d.name, "ctx", (y) => isRealCtx(a, y, seen), seen)) return true;
  return isGiven(a, from, d.name, "member", (y) => {
    const value = memberOf(y, key);
    return !!value && isAuthOfCtx(a, value, before);
  }, before);
}

const kept = new WeakMap<Analysis, boolean>();
/** Whether nothing in the app changes the `auth` of a real one: `ctx.auth = …`, `Object.assign(ctx, …)`. */
function isAuthKept(a: Analysis): boolean {
  const hit = kept.get(a);
  if (hit !== undefined) return hit;
  // (Asked again on the way: of the same code.)
  kept.set(a, true);
  const isReal = (e: ts.Expression) => isRealCtx(a, e) || isAuthOfCtx(a, e, new Set());
  const isChange = (n: ts.Node): boolean => {
    if (ts.isPropertyAccessExpression(n) && !(n.name.text === "auth" || n.name.text === "getUserIdentity")) return false;
    if (ts.isPropertyAccessExpression(n) || (ts.isElementAccessExpression(n) && !(ts.isStringLiteralLike(n.argumentExpression) && !["auth", "getUserIdentity"].includes(n.argumentExpression.text)))) return isWritten(outerOf(n)) && isReal(n.expression);
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || !n.arguments[0]) return false;
    const of = n.expression.expression.getText();
    return (of === "Object" || of === "Reflect") && /^(assign|define|set)/.test(n.expression.name.text) && isReal(n.arguments[0]);
  };
  let changed = false;
  const visit = (n: ts.Node): void => {
    changed ||= isChange(n);
    if (!changed) ts.forEachChild(n, visit);
  };
  for (const sf of a.program.getSourceFiles()) if (!changed && a.files.has(sf.fileName)) visit(sf);
  kept.set(a, !changed);
  return !changed;
}

/** The one declaration of a local name. */
function declared(a: Analysis, x: ts.Expression): ts.VariableDeclaration | ts.ParameterDeclaration | (ts.BindingElement & { parent: ts.ObjectBindingPattern }) | undefined {
  const ds = ts.isIdentifier(x) ? a.symbolOf(ts.isShorthandPropertyAssignment(x.parent) && x.parent.name === x ? x.parent : x)?.declarations : undefined;
  const d = ds?.length === 1 ? ds[0]! : undefined;
  if (!d || !a.inProject(d)) return undefined;
  return ts.isVariableDeclaration(d) || ts.isParameter(d) || (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent)) ? (d as ReturnType<typeof declared>) : undefined;
}
const isConst = (d: ts.VariableDeclaration): boolean => !!d.initializer && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
/** `{ auth }`, `{ auth: a }`: the member a name is taken from; none for `...rest`, a default or a pattern in it. */
function keyOf(d: ts.BindingElement): string | undefined {
  const name = d.propertyName ?? d.name;
  return !d.dotDotDotToken && !d.initializer && ts.isIdentifier(d.name) && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}
/** The value of a member of an object written there, every other one by its name. */
function memberOf(e: ts.Expression, key: string): ts.Expression | undefined {
  const o = skipOuter(e);
  if (!ts.isObjectLiteralExpression(o) || !o.properties.every((p) => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))) return undefined;
  const all = o.properties.filter((p) => (p.name as ts.Identifier).text === key);
  const [p] = all;
  return all.length !== 1 || !p ? undefined : ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
}

/**
 * Whether a parameter is given what `test` holds for by everything that calls its function; `name`: what it is called there,
 * which nothing writes to. `as`: a `ctx` may also be the one a registered function gets.
 */
function isGiven(a: Analysis, p: ts.ParameterDeclaration, name: ts.BindingName, as: "ctx" | "member", test: Test, seen: Seen): boolean {
  const fn = p.parent;
  if (!isFnNode(fn) || p.dotDotDotToken || p.initializer || !ts.isIdentifier(name) || isAssigned(a, fn, name)) return false;
  // (Of one that calls itself, the other calls say.)
  if (seen.has(name)) return true;
  seen.add(name);
  const i = fn.parameters.indexOf(p);
  const by = as === "ctx" && i === 0 ? registrations(a).get(fn) : undefined;
  const ends = a.callers.records.ends(fn);
  const isSo = ({ at, call }: (typeof ends)[number]): boolean => {
    const given = call ? argumentAt(at, i) : undefined;
    return call ? !!given && test(given) : !!by && isIn(at, by);
  };
  return (!!by || !!ends.length) && ends.every(isSo);
}
/** What a call of `at` gives its parameter `i`. */
export function argumentAt(at: ts.Node, i: number): ts.Expression | undefined {
  const c = at.parent;
  return ts.isCallExpression(c) && c.expression === at && !c.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? c.arguments[i] : undefined;
}
function isIn(at: ts.Node, calls: ReadonlySet<ts.Node>): boolean {
  for (let p: ts.Node | undefined = at; p && !isFnNode(p); p = p.parent) if (calls.has(p)) return true;
  return false;
}

const registered = new WeakMap<Analysis, Map<FnNode, Set<ts.Node>>>();
/** The functions that Convex, or a builder of convex-helpers on one of its own, gives a `ctx`, and the calls that register each. */
function registrations(a: Analysis): Map<FnNode, Set<ts.Node>> {
  const hit = registered.get(a);
  if (hit) return hit;
  const out = new Map<FnNode, Set<ts.Node>>();
  registered.set(a, out);
  const add = (fn: FnNode | undefined, call: ts.Node) => void (fn && out.set(fn, (out.get(fn) ?? new Set()).add(call)));
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      if (isBuilderOf(a, n.expression)) add(a.handlerOf(n), n);
      else if (isCustomBuilder(a, n.expression)) {
        if (n.arguments[0] && n.arguments[1] && isBuilderOf(a, n.arguments[0])) add(a.middlewareOf(n.arguments[1]), n);
      } else if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "register" && n.arguments[1]) {
        const d = a.triggersOf(n.expression.expression);
        if (d && isWrappedWithReal(a, d)) add(a.functionOf(n.arguments[1]), n);
      }
    }
    ts.forEachChild(n, visit);
  };
  for (const sf of a.program.getSourceFiles()) if (a.files.has(sf.fileName)) visit(sf);
  return out;
}
const isCustomBuilder = (a: Analysis, e: ts.Expression): boolean => {
  const h = a.importOf(e);
  return !!h && CUSTOM_BUILDERS.has(h.name) && h.module.startsWith("convex-helpers/");
};
/** One of Convex's builders, one of convex-helpers on it (one that gives another `auth` refuses), or a function that only answers such. */
function isBuilderOf(a: Analysis, e: ts.Expression, depth = 0): boolean {
  const seen = new Set<ts.Node>();
  for (let x = skipOuter(e); !seen.has(x); ) {
    seen.add(x);
    const r = a.exportOf(x);
    if (r) return (r.module === "convex/server" || /(^|\/)_generated\/server(\.js)?$/.test(r.module)) && Object.hasOwn(BUILDERS, r.name);
    if (ts.isCallExpression(x)) {
      if (isCustomBuilder(a, x.expression) && x.arguments[0]) x = skipOuter(x.arguments[0]);
      else {
        const f = depth < 4 ? a.functionOf(x.expression) : undefined;
        const all = f ? a.returnsOf(f) : [];
        return !!all.length && all.every((y) => !!y && isBuilderOf(a, y, depth + 1));
      }
      continue;
    }
    const d = ts.isIdentifier(x) || ts.isPropertyAccessExpression(x) ? a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x) : undefined;
    if (!d || !ts.isVariableDeclaration(d) || !isConst(d) || !a.inProject(d)) return false;
    x = skipOuter(d.initializer!);
  }
  return false;
}
/** Whether what a `Triggers` wraps is always a real `ctx`, or one with members more, none of them `auth`. */
function isWrappedWithReal(a: Analysis, d: ts.VariableDeclaration): boolean {
  const isWhole = (e: ts.Expression): boolean => {
    const o = skipOuter(e);
    if (!ts.isObjectLiteralExpression(o)) return isRealCtx(a, o);
    return o.properties.every((p) => (ts.isSpreadAssignment(p) ? isWhole(p.expression) : !!p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && !["auth", "__proto__"].includes(p.name.text)));
  };
  return a.references.of(d).every((r) => {
    const x = outerOf(outerOf(r).parent);
    if (!ts.isPropertyAccessExpression(x) || x.name.text !== "wrapDB") return true;
    const c = x.parent;
    if (!ts.isCallExpression(c)) return false;
    return c.expression === x ? !!c.arguments[0] && isWhole(c.arguments[0]) : a.exportOf(c.expression)?.name === "customCtx";
  });
}

/** Whether code of `fn` writes to the name `name`. */
export function isAssigned(a: Analysis, fn: FnNode, name: ts.Node): boolean {
  if (!ts.isIdentifier(name)) return true;
  const s = a.symbolOf(name);
  const visit = (n: ts.Node): boolean => (ts.isIdentifier(n) && n.text === name.text && n !== name && isWritten(outerOf(n)) && a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) ? n.parent : n) === s) || !!ts.forEachChild(n, visit);
  return visit(fn);
}
/** `x = …`, `x++`, `[x] = …`, `({ x } = …)`, `for (x of …)`, `delete x`. */
export function isWritten(x: ts.Node): boolean {
  const p = x.parent;
  if (ts.isBinaryExpression(p)) return p.left === x && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken;
  if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === x;
  if (ts.isDeleteExpression(p)) return true;
  if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) return isWritten(outerOf(p));
  return (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && isWritten(outerOf(p.parent));
}
