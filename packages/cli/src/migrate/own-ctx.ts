// Which ctx is the function's own (#238): `ctx.db.get(id)` is synchronous in Ember because `ctx` is the one Ember made.
// A helper called with `{ ...ctx, db: guarded }` reads through the app's own object, whose methods may wait. A ctx is
// own when it is the parameter Ember fills (a handler's, a trigger's), or a parameter that every caller, by symbol,
// gives its own ctx unchanged, and nothing here puts another member on it. The calls of any other are checked when they
// run (awaits.ts). It says yes to a ctx whose every use it knows; a member that is changed through another name of the same
// object is not seen (a package that is given `ctx`, `box.ctx["db"] = guarded`, a class that keeps it and writes to it later),
// and the reads of that ctx get no check. docs/migrate-from-convex.md lists it with the other limits.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, keyOf, outerOf, skipOuter, writeOf, paramsOf } from "./analyze.ts";
import { CUSTOM_BUILDERS } from "./apis.ts";

/** The members of a ctx whose calls the codemod makes synchronous. */
const MEMBERS = new Set(["db", "auth", "storage", "scheduler", "runQuery", "runMutation", "meta"]);
/** `Object.assign(x, ...)` and the like: they write to their first argument. */
const WRITERS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "set"]);

/** The symbols bound to a ctx path (`Analysis.roots`) that are the ctx of Ember, or a part of it. */
export function ownCtx(a: Analysis): Set<ts.Symbol> {
  if (replacedMember(a)) return new Set();
  const lost: ts.Symbol[] = [];
  /** From a ctx to the parameters and variables that are given it. */
  const given = new Map<ts.Symbol, ts.Symbol[]>();
  const from = (value: ts.Expression | undefined, to: ts.Symbol, path: readonly string[]): void => {
    const is = value && a.ctxPath(value);
    const root = value && is?.join(".") === path.join(".") ? rootOf(a, value) : undefined;
    if (!root) lost.push(to);
    else given.set(root, [...(given.get(root) ?? []), to]);
  };
  const changes = changesOf(a);
  for (const [s, path] of a.roots) {
    const d = s.valueDeclaration;
    const [holder, whole] = holderOf(d, path);
    if (!d || !holder || changes(d) || a.reassigned(d)) lost.push(s);
    else if (ts.isVariableDeclaration(holder)) from(holder.initializer, s, whole);
    else if (!isFnNode(holder.parent)) lost.push(s);
    else {
      const f = holder.parent;
      const c = a.candidates.get(f);
      const filled = paramsOf(f)[0] === holder && (c?.role === "handler" || c?.role === "middleware" || c?.role === "trigger");
      // (The synchronous copy of a helper that actions call too is called from queries and mutations only.)
      if ((a.callers.unseen(f) && !c?.mixed) || (filled && !a.builtOver(f).every((e) => keepsCtx(a, e)))) lost.push(s);
      // (A method of a class may be called through an interface.)
      if (ts.isClassLike((ts.isMethodDeclaration(f) ? f : outerOf(f).parent).parent)) lost.push(s);
      const at = paramsOf(f).indexOf(holder);
      for (const e of a.callers.records.ends(f)) {
        const call = e.at.parent;
        if (c?.mixed && !a.callers.isKnown(e.at)) continue;
        if (!e.call) {
          if (!filled && !c?.mixed) lost.push(s);
        } else if (!ts.isCallExpression(call) || call.expression !== e.at || call.arguments.slice(0, at + 1).some(ts.isSpreadElement)) lost.push(s);
        else from(call.arguments[at], s, whole);
      }
    }
  }
  const own = new Set(a.roots.keys());
  for (let s = lost.pop(); s; s = lost.pop()) if (own.delete(s)) lost.push(...(given.get(s) ?? []));
  return own;
}

/**
 * The functions that take a part of a ctx by its type (`{ runQuery: QueryCtx["runQuery"] }`, `Pick<QueryCtx, "db">`), which any
 * object with such a member fits, and are given something else than the ctx of Ember: `labelsOf(new Counted(ctx), ids)`, whose own
 * `runQuery` may wait. With the argument that is to blame. What each call may give: a ctx, whole or by a name that is typed
 * as a whole one, or an object that is written there and has the ctx's own members under their names.
 */
export function givenOther(a: Analysis): Map<FnNode, ts.Node> {
  const out = new Map<FnNode, ts.Node>();
  const parts: Array<{ f: FnNode; at: number; calls: ts.CallExpression[] }> = [];
  for (const [f, c] of a.candidates) paramsOf(f).forEach((p, at) => {
    if (c.parent || a.ctxType(p.type)?.path.length !== 1 || !isPart(a, p.type)) return;
    const calls = a.callers.records.ends(f).flatMap((e) => (e.call && ts.isCallExpression(e.at.parent) && e.at.parent.expression === e.at && (!c.mixed || a.callers.isKnown(e.at)) ? [e.at.parent] : []));
    parts.push({ f, at, calls });
  });
  const isCtx = (e: ts.Expression, depth = 0): boolean => {
    const x = skipOuter(e);
    if (depth > 6) return false;
    if (a.ctxPath(x)?.length === 1) {
      const d = rootOf(a, x)?.valueDeclaration;
      return !(d && ts.isParameter(d) && isFnNode(d.parent) && out.has(d.parent)); // (what it was given itself)
    }
    if (ts.isConditionalExpression(x)) return isCtx(x.whenTrue, depth + 1) && isCtx(x.whenFalse, depth + 1);
    if (ts.isObjectLiteralExpression(x))
      return x.properties.every((p) => {
        if (ts.isSpreadAssignment(p)) return isCtx(p.expression, depth + 1);
        const key = keyOf(p.name);
        if (key === undefined || !MEMBERS.has(key)) return key !== undefined;
        const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
        const path = value && a.ctxPath(value);
        return path?.length === 2 && path[1] === key;
      });
    const d = ts.isIdentifier(x) ? a.declOf(x) : ts.isPropertyAccessExpression(x) ? a.declOf(x.name) : undefined;
    const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
    if (d && ts.isVariableDeclaration(d)) return !!init && !a.references.of(d).some(isPropertyWrite) && isCtx(init, depth + 1);
    const t = d && (ts.isParameter(d) || ts.isPropertySignature(d) || ts.isPropertyDeclaration(d)) ? d.type : d && ts.isBindingElement(d) ? typeIn(a, d) : undefined;
    return !!t && a.ctxType(t)?.path.length === 1 && !isPart(a, t);
  };
  for (let size = -1; size !== out.size; ) {
    size = out.size;
    for (const { f, at, calls } of parts) if (!out.has(f)) for (const x of calls) {
      const e = x.arguments[at];
      if (x.arguments.slice(0, at + 1).some(ts.isSpreadElement) || (e && !isCtx(e))) {
        out.set(f, e ?? x);
        break;
      }
    }
  }
  return out;
}
/** `c.db = ...` */
function isPropertyWrite(r: ts.Expression): boolean {
  const p = outerOf(r).parent;
  return (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && (writeOf(p) !== undefined || ts.isDeleteExpression(outerOf(p).parent));
}
/** The type of `ctx` in `({ ctx, id }: { ctx: QueryCtx; id: Id }) => …`. */
function typeIn(a: Analysis, d: ts.BindingElement): ts.TypeNode | undefined {
  if (d.dotDotDotToken || d.initializer || !ts.isObjectBindingPattern(d.parent) || !ts.isParameter(d.parent.parent)) return undefined;
  const m = a.checker.getTypeAtLocation(d.parent.parent).getProperty(keyOf(d.propertyName ?? d.name) ?? "")?.valueDeclaration;
  return m && ts.isPropertySignature(m) ? m.type : undefined;
}
/** Whether a type that `ctxType` takes for a ctx says only some of its members, or none for certain. */
function isPart(a: Analysis, t: ts.TypeNode | undefined, depth = 0): boolean {
  if (!t || depth > 10) return true;
  if (ts.isParenthesizedTypeNode(t)) return isPart(a, t.type, depth + 1);
  const of = (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t) ? t.types : []).filter((m) => a.ctxType(m));
  if (ts.isUnionTypeNode(t)) return of.some((m) => isPart(a, m, depth + 1));
  if (ts.isIntersectionTypeNode(t)) return of.every((m) => isPart(a, m, depth + 1));
  if (ts.isTypeLiteralNode(t)) return true;
  if (!ts.isTypeReferenceNode(t)) return false;
  if (/^(Pick|Omit|Partial)$/.test(t.typeName.getText())) return true;
  if (/^(Readonly|Required|NonNullable)$/.test(t.typeName.getText())) return isPart(a, t.typeArguments?.[0], depth + 1);
  const d = a.declOf(ts.isQualifiedName(t.typeName) ? t.typeName.right : t.typeName);
  return !!d && a.inProject(d) && ts.isTypeAliasDeclaration(d) && isPart(a, d.type, depth + 1);
}

/** The name a ctx path starts from: `ctx` of `ctx.db.query("t").collect()`. */
export function rootOf(a: Analysis, e: ts.Expression): ts.Symbol | undefined {
  let x = skipOuter(e);
  // (`triggers.wrapDB(ctx)` becomes `ctx`: it is one of Ember's when that is.)
  while (ts.isCallExpression(x) || ts.isPropertyAccessExpression(x)) x = skipOuter(ts.isCallExpression(x) && a.isWrapDB(x) ? x.arguments[0]! : x.expression);
  return ts.isIdentifier(x) ? a.symbolOf(x) : undefined;
}
/** The parameter or the variable a name is declared in, and the ctx path of the whole of it (`["ctx"]` for `{ db }`). */
function holderOf(d: ts.Declaration | undefined, path: readonly string[]): [ts.ParameterDeclaration | ts.VariableDeclaration | undefined, readonly string[]] {
  let n: ts.Node | undefined = d;
  let whole = path;
  while (n && (ts.isBindingElement(n) || ts.isObjectBindingPattern(n))) {
    if (ts.isBindingElement(n)) {
      if (n.initializer) return [undefined, path]; // (a default: another object)
      whole = whole.slice(0, -1);
    }
    n = n.parent;
  }
  return [n && (ts.isParameter(n) || ts.isVariableDeclaration(n)) && !(ts.isParameter(n) && n.initializer) ? n : undefined, whole];
}

/** Whether something puts another member on the ctx a name stands for: `ctx.db = x`, `Object.assign(ctx, ...)`, `install(ctx)`. */
function changesOf(a: Analysis): (d: ts.Declaration) => boolean {
  const known = new Map<ts.Declaration, boolean>();
  const changes = (d: ts.Declaration): boolean => {
    const hit = known.get(d);
    if (hit !== undefined) return hit;
    known.set(d, false);
    const is = a.references.of(d).some(changed);
    known.set(d, is);
    return is;
  };
  const named = (name: ts.BindingName): boolean => (ts.isIdentifier(name) ? changes(name.parent as ts.Declaration) : name.elements.some((x) => ts.isBindingElement(x) && named(x.name)));
  const changed = (id: ts.Expression): boolean => {
    let n = outerOf(id) as ts.Expression;
    while ((ts.isPropertyAccessExpression(n.parent) || ts.isElementAccessExpression(n.parent)) && n.parent.expression === n) {
      n = outerOf(n.parent) as ts.Expression;
      if (writeOf(n) !== undefined || ts.isDeleteExpression(n.parent)) return true;
    }
    const p = n.parent;
    if (ts.isVariableDeclaration(p) && p.initializer === n) return named(p.name);
    if (!ts.isCallExpression(p) || p.expression === n) return false;
    const at = p.arguments.indexOf(n);
    if (writes(p)) return at === 0;
    return (a.callers.records.calledAt(p.expression) ?? []).some((f) => !!paramsOf(f)[at] && named(paramsOf(f)[at]!.name));
  };
  return changes;
}
/** `Object.assign(x, ...)`, `Reflect.set(x, ...)`. */
function writes(call: ts.CallExpression): boolean {
  const callee = skipOuter(call.expression);
  return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && (callee.expression.text === "Object" || callee.expression.text === "Reflect") && WRITERS.has(callee.name.text);
}
/** Where the app writes a member of a ctx on an object that is not known to be one, nor to be another: `box.ctx.db = guarded`. */
export function replacedMember(a: Analysis): ts.Node | undefined {
  let hit: ts.Node | undefined;
  const isCtx = (e: ts.Expression) => !a.ctxPath(e) && !!a.checker.getPropertyOfType(a.checker.getApparentType(a.checker.getTypeAtLocation(e)), "db");
  const visit = (n: ts.Node): void => {
    if (hit || ts.isTypeNode(n)) return;
    if (ts.isPropertyAccessExpression(n) && MEMBERS.has(n.name.text) && writeOf(n) !== undefined) hit = skipOuter(n.expression).kind !== ts.SyntaxKind.ThisKeyword && !a.ctxPath(n.expression) && !isNew(a, n.expression) ? outerOf(n).parent : undefined;
    else if (ts.isCallExpression(n) && n.arguments[0] && writes(n)) hit = isCtx(n.arguments[0]) ? n : undefined;
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit);
  return hit;
}
/** A constant that is an object written there, with nothing in it that comes from elsewhere: `const cache: any = {}`. */
function isNew(a: Analysis, e: ts.Expression): boolean {
  const x = skipOuter(e);
  const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
  const made = init && skipOuter(init);
  return !!made && ts.isObjectLiteralExpression(made) && !made.properties.some(ts.isSpreadAssignment);
}

/** What a builder is given besides its base, through a constant that holds it, and out of `customCtxAndArgs({ … })`. */
function customizationOf(a: Analysis, e: ts.Expression): ts.Expression {
  let x = skipOuter(e);
  for (let i = 0; i < 8; i++) {
    const next = ts.isIdentifier(x) ? a.constInit(x) : ts.isCallExpression(x) && a.importOf(x.expression)?.name === "customCtxAndArgs" ? x.arguments[0] : undefined;
    if (!next) break;
    x = skipOuter(next);
  }
  return x;
}

/** Whether a builder gives its handlers the ctx it is given: `query`, or a customQuery whose ctx has no `db` of its own. */
function keepsCtx(a: Analysis, builder: ts.Expression, depth = 0): boolean {
  const e = skipOuter(builder);
  const from = a.importOf(e);
  if (from && (/(^|\/)_generated\/server(\.js)?$/.test(from.module) || from.module === "convex/server")) return true;
  if (depth > 8) return false;
  if (!ts.isCallExpression(e)) {
    const d = ts.isIdentifier(e) || ts.isPropertyAccessExpression(e) ? a.declOf(ts.isPropertyAccessExpression(e) ? e.name : e) : undefined;
    return !!d && ts.isVariableDeclaration(d) && !!d.initializer && keepsCtx(a, d.initializer, depth + 1);
  }
  const name = a.importOf(e.expression)?.name ?? (ts.isIdentifier(e.expression) ? e.expression.text : "");
  if (!CUSTOM_BUILDERS.has(name) || !e.arguments[0] || !e.arguments[1] || !keepsCtx(a, e.arguments[0], depth + 1)) return false;
  const by = customizationOf(a, e.arguments[1]);
  if (a.exportOf(by)?.name === "NoOp" && a.exportOf(by)?.module === "convex-helpers/server/customFunctions") return true;
  const whole = ts.isCallExpression(by); // customCtx: what it returns is the ctx
  // `customCtx(triggers.wrapDB)`: the rewrite leaves the builder under it (Ember runs the triggers itself).
  const wrap = whole && by.arguments[0] ? skipOuter(by.arguments[0]) : undefined;
  if (wrap && ts.isPropertyAccessExpression(wrap) && wrap.name.text === "wrapDB" && ts.isIdentifier(wrap.expression)) {
    const made = a.constInit(wrap.expression);
    return !!made && ts.isNewExpression(made) && a.importOf(made.expression)?.name === "Triggers";
  }
  const f = a.middlewareOf(by);
  if (!f) return false;
  const plain = (x: ts.Expression): boolean => {
    const o = skipOuter(x);
    if (a.ctxPath(o)?.length === 1) return true;
    if (!ts.isObjectLiteralExpression(o)) {
      const t = a.checker.getTypeAtLocation(o);
      return !(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && [...MEMBERS].every((m) => !a.checker.getPropertyOfType(t, m));
    }
    // (`{ db }` of `const { db } = triggers.wrapDB(ctx)`: the name's own path.)
    const pathOf = (p: ts.ObjectLiteralElementLike) => (ts.isPropertyAssignment(p) ? a.ctxPath(p.initializer) : ts.isShorthandPropertyAssignment(p) ? a.roots.get(a.symbolOf(p)!) : undefined);
    return o.properties.every((p) => (ts.isSpreadAssignment(p) ? plain(p.expression) : !!p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && (!MEMBERS.has(p.name.text) || pathOf(p)?.join(".") === `ctx.${p.name.text}`)));
  };
  const returned = a.returnsOf(f);
  return returned.every((r) => {
    if (!r) return true;
    const o = skipOuter(r);
    if (whole) return plain(o);
    if (!ts.isObjectLiteralExpression(o) || o.properties.some(ts.isSpreadAssignment)) return false;
    const c = o.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === "ctx");
    return !c || (ts.isPropertyAssignment(c) ? plain(c.initializer) : ts.isShorthandPropertyAssignment(c) && a.ctxPath(c.name)?.length === 1);
  });
}
