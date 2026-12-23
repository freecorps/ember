// Whether a `ctx`, or its `auth`, is the one Convex gave (`ember migrate convex`): the first parameter of a function that is
// registered, or what every call of a helper hands on of one. An app may make its own (`need({ ...ctx, auth: { getUserIdentity:
// … } })`), and what that answers is no identity of Ember's. A list of what is real: a name that does not resolve, a call out
// of sight and an object the app writes are not.

import ts from "typescript";
import { isFnNode, outerOf, paramsOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { BUILDERS, CUSTOM_BUILDERS } from "./apis.ts";
import { classesOf } from "./classes.ts";
import { isOwn, isTest } from "./references.ts";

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
  return isAuthKept(a) && isAuthOfCtx(a, e, seen);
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
/** The members that make a `ctx` answer who asks. */
const WHO = new Set(["auth", "getUserIdentity"]);
/** Of `Object` and `Reflect`: those that write to what they are given first, and those that call any function. */
const WRITERS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "set", "deleteProperty", "apply", "construct"]);
/**
 * Whether nothing in the app may change the `auth` of a real one. Asked of the write, not of what it writes to: a `ctx` has too
 * many ways to a name (`[ctx].forEach(become)`, `const box = { ctx }`, `this.c`), so a write of a member `auth` or
 * `getUserIdentity` to any object counts, one by a computed name to what may be a `ctx` by its type too, and `Object.assign` and
 * the like, unless what they write to is an object made there, or is seen to be other members. In every file of the app that
 * the functions import, also beside their directory. (Not a package that writes to the `ctx` it is given.)
 */
function isAuthKept(a: Analysis): boolean {
  let out = kept.get(a);
  if (out === undefined) {
    let changed = false;
    const visit = (n: ts.Node): void => {
      changed ||= changesAuth(a, n);
      if (!changed) ts.forEachChild(n, visit);
    };
    for (const sf of a.program.getSourceFiles()) if (!changed && isOwn(sf) && !isTest(a.program, sf)) visit(sf);
    kept.set(a, (out = !changed));
  }
  return out;
}
function changesAuth(a: Analysis, n: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(n)) {
    // (`_.assign(ctx, …)` is as good as `Object.assign`.)
    if (/^(assign|defineProperty|defineProperties)$/.test(n.name.text) && !isGlobal(a, n.expression) && !a.functionOf(n)) return isWriter(a, n, n.name.text);
    return /^__define[GS]etter__$/.test(n.name.text) || (WHO.has(n.name.text) && isWritten(outerOf(n)));
  }
  if (ts.isElementAccessExpression(n)) return isWritten(outerOf(n)) && mayName(a, n.argumentExpression) && mayBeCtx(a, n.expression, new Set());
  return ts.isIdentifier(n) && isGlobal(a, n) && writesByName(a, n);
}
/** The global `Object` or `Reflect`. */
const isGlobal = (a: Analysis, e: ts.Expression): boolean => ts.isIdentifier(e) && (e.text === "Object" || e.text === "Reflect") && !a.inProjectDecl(e);
/** Whether a use of the global `Object` or `Reflect` may write one of the two: the call itself is read, any other use of a writer is not. */
function writesByName(a: Analysis, n: ts.Identifier): boolean {
  if (ts.isTypeNode(n.parent)) return false;
  const x = outerOf(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n);
  const p = x.parent;
  // `Object(x)`, `x.constructor === Object`, `x instanceof Object`
  if (ts.isCallExpression(p) && p.expression === x) return false;
  if (ts.isBinaryExpression(p) && p.operatorToken.kind !== ts.SyntaxKind.EqualsToken && p.operatorToken.kind !== ts.SyntaxKind.CommaToken) return false;
  const name = ts.isPropertyAccessExpression(p) ? p.name.text : ts.isElementAccessExpression(p) && ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : undefined;
  if (name === undefined) return true;
  return WRITERS.has(name) && isWriter(a, p, name);
}
/** Whether `f`, one of the writers, may write one of the two where it is used: called there, its arguments say. */
function isWriter(a: Analysis, f: ts.Node, name: string): boolean {
  const call = outerOf(f).parent;
  if (!ts.isCallExpression(call) || call.expression !== outerOf(f) || call.arguments.some(ts.isSpreadElement)) return true;
  const [to, ...rest] = call.arguments;
  if (!to || isMade(a, to)) return false;
  if (name === "assign") return !rest.every(isOther);
  if (name === "defineProperties") return !rest[0] || !isOther(rest[0]);
  return !["defineProperty", "set", "deleteProperty"].includes(name) || !rest[0] || mayName(a, rest[0]);
}
/** An object literal, each member of it by a name that is neither. */
const isOther = (e: ts.Expression): boolean => {
  const o = skipOuter(e);
  return ts.isObjectLiteralExpression(o) && o.properties.every((p) => (ts.isSpreadAssignment(p) ? isOther(p.expression) : !!p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && !WHO.has(p.name.text)));
};
/** An object written there, or a constant that is one: no `ctx` of Convex's, whatever it holds. */
const isMade = (a: Analysis, e: ts.Expression): boolean => {
  const x = skipOuter(e);
  const o = ts.isIdentifier(x) ? a.constInit(x) : x;
  return !!o && [ts.SyntaxKind.ObjectLiteralExpression, ts.SyntaxKind.ArrayLiteralExpression].includes(skipOuter(o).kind);
};
/** Whether a computed name may be one of the two: by its text, or its type. */
function mayName(a: Analysis, e: ts.Expression): boolean {
  const x = skipOuter(e);
  if (ts.isStringLiteralLike(x)) return WHO.has(x.text);
  const t = a.checker.getTypeAtLocation(x);
  return (t.isUnion() ? t.types : [t]).some((u) => (u.isStringLiteral() ? WHO.has(u.value) : !(u.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.ESSymbolLike))));
}
/**
 * Whether what is written to may be a `ctx` or an `auth`: of no type, of any object, or of a type that has one of the two, there
 * or where a constant, a parameter or a function's answer got it. A type with an index has what it is given (`o: Record<string, () => unknown>`, called
 * with `ctx.auth as any`), but one of plain values only.
 */
function mayBeCtx(a: Analysis, e: ts.Expression, seen: Seen): boolean {
  if (isMade(a, e)) return false;
  const PLAIN = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Never;
  const isPlain = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(isPlain) : !!(t.flags & PLAIN));
  const isOpen = (t: ts.Type): boolean => {
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter | ts.TypeFlags.NonPrimitive)) return true;
    if (t.isUnionOrIntersection()) return t.types.some(isOpen);
    if ([...WHO].some((m) => t.getProperty(m))) return true;
    const of = t.getStringIndexType();
    return !!of && !isPlain(of);
  };
  // (What it was before a cast: `(c as Record<string, number>)[k] = …`.)
  let x = e;
  for (; ; x = (x as ts.AsExpression).expression) {
    if (isOpen(a.checker.getTypeAtLocation(x))) return true;
    if (x === skipOuter(x)) break;
  }
  if (seen.has(x)) return false;
  seen.add(x);
  // (`const held = (): Record<string, string> => ctx.auth as any`)
  const fn = ts.isCallExpression(x) ? a.functionOf(x.expression) : undefined;
  if (fn) return a.returnsOf(fn).some((y) => !y || mayBeCtx(a, y, seen));
  // (One of the app that is not told may answer a `ctx`.)
  if (ts.isCallExpression(x) && a.mayBeOwn(x.expression)) return true;
  if (ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression)) {
    const of = a.constInit(x.expression);
    const value = of && memberOf(of, x.name.text);
    return !!value && mayBeCtx(a, value, seen);
  }
  const d = declared(a, x);
  if (!d) return false;
  if (ts.isVariableDeclaration(d)) return !!d.initializer && mayBeCtx(a, d.initializer, seen);
  const [p, key] = ts.isParameter(d) ? [d, undefined] : [d.parent.parent, keyOf(d)];
  if (!ts.isParameter(p) || !isFnNode(p.parent)) return false;
  const i = paramsOf(p.parent).indexOf(p);
  return a.callers.records.ends(p.parent).some(({ at, call }) => {
    const given = call ? argumentAt(at, i) : undefined;
    const value = given && (key === undefined ? given : memberOf(given, key));
    return !!value && mayBeCtx(a, value, seen);
  });
}

/** The one declaration of a local name. */
function declared(a: Analysis, x: ts.Expression): ts.VariableDeclaration | ts.ParameterDeclaration | (ts.BindingElement & { parent: ts.ObjectBindingPattern }) | undefined {
  const ds = ts.isIdentifier(x) ? a.symbolOf(ts.isShorthandPropertyAssignment(x.parent) && x.parent.name === x ? x.parent : x)?.declarations : undefined;
  const d = ds?.length === 1 ? ds[0]! : undefined;
  if (!d || !isOwn(d.getSourceFile())) return undefined;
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
  const i = paramsOf(fn).indexOf(p);
  const by = as === "ctx" && i === 0 ? registrations(a).get(fn) : undefined;
  const ends = a.callers.records.ends(fn);
  const isSo = ({ at, call }: (typeof ends)[number]): boolean => {
    const given = call ? argumentAt(at, i) : undefined;
    return call ? !!given && test(given) : !!by && isIn(at, by);
  };
  return (!!by || !!ends.length) && classesOf(a).isSeen(fn) && ends.every(isSo);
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
      } else {
        const callee = skipOuter(n.expression);
        const d = ts.isPropertyAccessExpression(callee) && callee.name.text === "register" && n.arguments[1] ? a.registryOf(callee.expression) : undefined;
        if (d && isWrappedWithReal(a, d)) add(a.functionOf(n.arguments[1]!), n);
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
  // (Any other use may wrap: `const { wrapDB } = triggers`, `triggers["wrapDB"]`.)
  return !a.references.exposed(d) && a.references.of(d).every((r) => {
    const m = outerOf(r).parent;
    const x = outerOf(m);
    const c = x.parent;
    if (!ts.isPropertyAccessExpression(m) || !ts.isCallExpression(c)) return false;
    if (m.name.text === "register") return c.expression === x;
    if (m.name.text !== "wrapDB") return false;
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
