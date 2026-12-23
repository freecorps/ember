// A `ctx` with what a builder kept, given to a function of a package (`ember migrate convex`, trigger-writes.ts).
//
// A package knows none of the app's names, so it does not ask for `ctx.touched`. The app may, after it: what the package
// hands back (`box(ctx).value`), or gives to a function of the app that it was given (`run({ ctx, fn })`), is the same `ctx`.
// So the call is only let through when
//
// - its declared return type, as the package wrote it, is plain data, promises of that or `void`: no `any`, `unknown`, `object`, type
//   parameter or function at any depth, and no class;
// - the parameter that gets it asks for a `ctx` by its members (`{ runMutation: … }`): one that takes any object may tell what is in
//   it (`keys(ctx)`, `has(ctx, name)`);
// - no function of the app reaches the package by this call: not in its arguments, nor in the constant it is a method of, what
//   made that, or what else is called on it.
//
// `await limiter.limit(ctx, "lend")` is one. What is not seen here is a no.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, type Analysis } from "./analyze.ts";

/** (TypeScript's own library is in there too: `Object.keys(ctx)` is no package's.) */
const isPackaged = (a: Analysis, d: ts.Node): boolean => /\/node_modules\//.test(d.getSourceFile().fileName) && !a.program.isSourceFileDefaultLibrary(d.getSourceFile());
/** What Convex gives every `ctx` of a mutation. */
const MEMBERS = ["db", "runQuery", "runMutation", "auth", "scheduler", "storage"];
const PRIMITIVE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Never;
const DEEP = 8;

/** Whether nothing but data can be of a type: no function, nothing that may hold one, or a `ctx`. */
export function isDataType(a: Analysis, t: ts.Type, seen: ReadonlySet<ts.Type> = new Set()): boolean {
  const { checker } = a;
  if (t.flags & PRIMITIVE || seen.has(t)) return true;
  if (seen.size > DEEP) return false;
  const inner = new Set(seen).add(t);
  const all = (xs: readonly ts.Type[]) => xs.every((x) => isDataType(a, x, inner));
  if (t.isUnion()) return all(t.types);
  // (A branded id: `string & { __tableName: "books" }`.)
  if (t.isIntersection()) return t.types.some((x) => x.flags & PRIMITIVE) || all(t.types);
  if (!(t.flags & ts.TypeFlags.Object)) return false;
  if (checker.isArrayType(t) || checker.isTupleType(t)) return all(checker.getTypeArguments(t as ts.TypeReference));
  const of = t.symbol?.declarations ?? [];
  if (["Promise", "PromiseLike"].includes(t.symbol?.name ?? "") && of.length && of.every((d) => a.program.isSourceFileDefaultLibrary(d.getSourceFile()))) return all(checker.getTypeArguments(t as ts.TypeReference));
  if (t.symbol && t.symbol.flags & ts.SymbolFlags.Class) return false;
  if (t.getCallSignatures().length || t.getConstructSignatures().length) return false;
  const members = [...t.getProperties().map((p) => checker.getTypeOfSymbol(p)), ...checker.getIndexInfosOfType(t).map((i) => i.type)];
  // (`{}`, and a mapped type of a parameter, are of anything.)
  return !!members.length && all(members);
}

/** Whether a type has a function that the app declares in it: `{ note: (by: string) => void }`. */
function hasOwnFn(a: Analysis, t: ts.Type, depth = 0): boolean {
  if (depth > 3) return true;
  if (t.isUnionOrIntersection()) return t.types.some((x) => hasOwnFn(a, x, depth));
  const isOwn = (s: ts.Symbol | undefined) => !!s?.declarations?.some((d) => !isPackaged(a, d) && !/\/_generated\//.test(d.getSourceFile().fileName) && !a.program.isSourceFileDefaultLibrary(d.getSourceFile()));
  if ([...t.getCallSignatures(), ...t.getConstructSignatures()].some((s) => s.declaration && isOwn(t.symbol))) return true;
  return !!(t.flags & ts.TypeFlags.Object) && t.getProperties().some((p) => isOwn(p) && hasOwnFn(a, a.checker.getTypeOfSymbol(p), depth + 1));
}

/** What an expression has of the `ctx` that is followed: it is it, or holds it. */
export type Kept = (e: ts.Expression) => "ctx" | "inside" | undefined;

export class Packaged {
  private readonly a: Analysis;
  constructor(a: Analysis) {
    this.a = a;
  }
  /** Whether a call that is given a `ctx` only takes it, and answers data. */
  onlyTakes(n: ts.CallExpression, kept: Kept): boolean {
    const isCtx = (e: ts.Expression) => kept(e) === "ctx";
    const callee = skipOuter(n.expression);
    const on = ts.isPropertyAccessExpression(callee) ? skipOuter(callee.expression) : undefined;
    const d = ts.isIdentifier(callee) || on ? this.a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
    if (!d || !isPackaged(this.a, d) || !this.answersData(n) || !this.asksForCtx(n, kept)) return false;
    if (!n.arguments.every((x) => (ts.isSpreadElement(x) ? this.isClean(x.expression, isCtx) : this.isClean(x, isCtx)))) return false;
    if (on && !(ts.isIdentifier(on) && this.isNamespace(on)) && !(this.isClean(on, isCtx) && this.isOnlyCalled(on))) return false;
    return !this.given().has(packageOf(d));
  }
  private isNamespace(e: ts.Identifier): boolean {
    return !!this.a.symbolOf(e)?.declarations?.some(ts.isNamespaceImport);
  }
  /** By what the package declares: what a type parameter stands for here may be the `ctx`. */
  private answersData(n: ts.CallExpression): boolean {
    const d = this.a.checker.getResolvedSignature(n)?.declaration;
    if (!d || ts.isJSDocSignature(d) || !d.type || !isPackaged(this.a, d)) return false;
    return isDataType(this.a, this.a.checker.getTypeFromTypeNode(d.type));
  }

  /** Whether each parameter that gets the `ctx`, or an object with it, says so. */
  private asksForCtx(n: ts.CallExpression, kept: Kept): boolean {
    const { checker } = this.a;
    const d = checker.getResolvedSignature(n)?.declaration;
    const names = (t: ts.Type | undefined): boolean => {
      const of = t && (checker.getBaseConstraintOfType(t) ?? t);
      return !!of && !(of.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && checker.getPropertiesOfType(of).some((p) => MEMBERS.includes(p.name));
    };
    return n.arguments.every((x, i) => {
      const e = skipOuter(x);
      const p = d && !ts.isJSDocSignature(d) ? d.parameters[i] : undefined;
      const t = p?.type && !p.dotDotDotToken && !n.arguments.slice(0, i).some(ts.isSpreadElement) ? checker.getTypeFromTypeNode(p.type) : undefined;
      if (!kept(e)) return true;
      if (kept(e) === "ctx") return names(t);
      if (!ts.isObjectLiteralExpression(e)) return false;
      return e.properties.every((q) => {
        const value = ts.isPropertyAssignment(q) ? q.initializer : ts.isShorthandPropertyAssignment(q) ? q.name : ts.isSpreadAssignment(q) ? q.expression : undefined;
        if (!value || !kept(skipOuter(value))) return true;
        const m = kept(skipOuter(value)) === "ctx" && !!q.name && !!t && checker.getPropertyOfType(checker.getBaseConstraintOfType(t) ?? t, q.name.getText());
        return !!m && names(checker.getTypeOfSymbol(m));
      });
    });
  }

  /** Whether an expression brings no function of the app. */
  private isClean(e: ts.Expression, isCtx: (e: ts.Expression) => boolean, depth = 0): boolean {
    const x = skipOuter(e);
    const to = (y: ts.Expression) => this.isClean(y, isCtx, depth + 1);
    if (depth > DEEP) return false;
    if (isCtx(x)) return !hasOwnFn(this.a, this.a.checker.getTypeAtLocation(x));
    if (isFnNode(x) || ts.isClassExpression(x)) return false;
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => (ts.isSpreadAssignment(p) ? to(p.expression) : ts.isPropertyAssignment(p) ? to(p.initializer) : ts.isShorthandPropertyAssignment(p) && to(p.name)));
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => to(ts.isSpreadElement(y) ? y.expression : y));
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isAwaitExpression(x)) return to(x.expression);
    const data = () => isDataType(this.a, this.a.checker.getTypeAtLocation(x));
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      if (!d) return x.text === "undefined";
      if (this.isOutside(d)) return true;
      // (What it is declared as may leave out what it holds.)
      const init = ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const ? d.initializer : undefined;
      return init ? to(init) : data();
    }
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return data() || to(x.expression);
    if (ts.isCallExpression(x) || ts.isNewExpression(x)) {
      const callee = skipOuter(x.expression);
      const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? this.a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
      return !!d && this.isOutside(d) ? (x.arguments ?? []).every((y) => to(ts.isSpreadElement(y) ? y.expression : y)) && (!ts.isPropertyAccessExpression(callee) || to(callee.expression)) : data();
    }
    return data();
  }
  /** Of a package, the language, or what Convex generates (`components.rateLimiter`). */
  private isOutside(d: ts.Node): boolean {
    return isPackaged(this.a, d) || /\/_generated\//.test(d.getSourceFile().fileName) || this.a.program.isSourceFileDefaultLibrary(d.getSourceFile());
  }

  /** Whether a constant that holds something of a package is only what methods are called on, and none is given a function. */
  private isOnlyCalled(on: ts.Expression): boolean {
    const d = ts.isIdentifier(on) ? this.a.declOf(on) : undefined;
    if (!d || this.isOutside(d)) return true;
    const { references } = this.a.callers;
    return !references.exposed(d) && references.of(d).every((r) => {
      const at = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      const m = at.parent;
      const call = ts.isPropertyAccessExpression(m) && m.expression === at ? outerOf(m).parent : undefined;
      return !!call && ts.isCallExpression(call) && call.expression === outerOf(m) && !call.arguments.some((x) => this.bringsFn(x));
    });
  }
  /** Whether a function of the app is seen in what is given to a package elsewhere. */
  private bringsFn(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (depth > DEEP || isFnNode(x) || ts.isClassExpression(x)) return true;
    if (ts.isObjectLiteralExpression(x)) return x.properties.some((p) => (ts.isSpreadAssignment(p) ? this.bringsFn(p.expression, depth + 1) : ts.isPropertyAssignment(p) ? this.bringsFn(p.initializer, depth + 1) : !ts.isShorthandPropertyAssignment(p) || this.bringsFn(p.name, depth + 1)));
    if (ts.isArrayLiteralExpression(x)) return x.elements.some((y) => this.bringsFn(y, depth + 1));
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      if (!d || this.isOutside(d)) return false;
      if (ts.isFunctionLike(d) || ts.isClassLike(d)) return true;
      if (ts.isVariableDeclaration(d) && d.initializer) return this.bringsFn(d.initializer, depth + 1);
    }
    return hasOwnFn(this.a, this.a.checker.getTypeAtLocation(x));
  }

  private registered: ReadonlySet<string> | undefined;
  /** The packages that a statement of the app hands one of its functions to: `onEvent((ctx) => …);`, which another call may run. */
  private given(): ReadonlySet<string> {
    if (this.registered) return this.registered;
    const out = new Set<string>();
    const visit = (n: ts.Node): void => {
      if (ts.isExpressionStatement(n)) {
        let x = skipOuter(n.expression);
        if (ts.isAwaitExpression(x) || ts.isVoidExpression(x)) x = skipOuter(x.expression);
        const callee = ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
        const d = callee && (ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee)) ? this.a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
        if (d && isPackaged(this.a, d) && (x as ts.CallExpression).arguments.some((y) => this.bringsFn(y))) out.add(packageOf(d));
      }
      ts.forEachChild(n, visit);
    };
    for (const sf of this.a.program.getSourceFiles()) if (!sf.isDeclarationFile && !isPackaged(this.a, sf) && !/\/_generated\//.test(sf.fileName)) visit(sf);
    return (this.registered = out);
  }
}
/** `@acme/limits`, of a file in it. */
const packageOf = (d: ts.Node): string => /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(d.getSourceFile().fileName)?.[1] ?? "";
