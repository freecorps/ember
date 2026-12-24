// Where an error is caught for good, with the mutation going on (`ember migrate convex`): from the place it is thrown out to each
// place that calls the function it is in (records.ts), through the Promise it is in until that is awaited.
//
// What an error does is known only in the forms listed here: every call of the function is seen, and what each does with the
// Promise is to await it, to return it, to give it to `Promise.all`, or to put it in a name or a list for which the same holds.
// Any other use may catch it, so it counts as one that does.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { falls, isNull, isUndefined } from "./held.ts";

/** What catches it: a `try`, a `.catch()`; not `sure`: a use that is not followed, where it may be. */
export interface Catch {
  at: ts.Node;
  sure: boolean;
}

/** What of a statement or a call has its errors caught: the block of a `try`, `f()` of `f().catch(…)`, `Promise.allSettled([…])`. */
export function guardedBy(n: ts.Node): readonly ts.Node[] {
  if (ts.isTryStatement(n)) return n.catchClause ? [n.tryBlock] : [];
  if (!ts.isCallExpression(n)) return [];
  const callee = skipOuter(n.expression);
  if (!ts.isPropertyAccessExpression(callee)) return [];
  if (callee.name.text === "catch" || (callee.name.text === "then" && n.arguments.length > 1)) return [n.expression];
  return callee.name.text === "allSettled" ? n.arguments : [];
}

/**
 * The same where the code goes on after it: not by a `catch` that always throws, by itself or by a function of the app whose code
 * does (its type may say `never` of any); also by a `finally` that returns.
 */
export function endedBy(a: Analysis, n: ts.Node): readonly ts.Node[] {
  const throws = (b: ts.Block) => a.held.rethrows(b);
  if (ts.isTryStatement(n)) {
    const { tryBlock, catchClause, finallyBlock } = n;
    if (finallyBlock && !falls(finallyBlock)) return catchClause ? [tryBlock, catchClause] : [tryBlock];
    return catchClause && !throws(catchClause.block) ? [tryBlock] : [];
  }
  if (ts.isCallExpression(n) && a.promiseStatic(n) === "any") return n.arguments;
  const guarded = guardedBy(n);
  if (!guarded.length || !ts.isCallExpression(n)) return guarded;
  const name = (skipOuter(n.expression) as ts.PropertyAccessExpression).name.text;
  if (name === "allSettled") return guarded;
  const h = n.arguments[name === "catch" ? 0 : 1];
  if (!h || isNull(h) || isUndefined(h)) return [];
  const f = a.callbackOf(h);
  return f?.body && ts.isBlock(f.body) && throws(f.body) ? [] : guarded;
}

export class Catches {
  private readonly a: Analysis;
  /** The functions that something else than the app calls, and the calls that give them to it: an error out of one ends the mutation. */
  private readonly begun: ReadonlyMap<FnNode, ReadonlySet<ts.Node>>;
  /** The triggers: an error in one comes out of the write that ran it, and a `catch` there is of another matter. */
  private readonly triggers: ReadonlySet<FnNode>;
  constructor(a: Analysis, begun: ReadonlyMap<FnNode, ReadonlySet<ts.Node>>) {
    this.a = a;
    this.begun = begun;
    this.triggers = new Set(a.triggerRegistrations.flatMap((r) => r.fn ?? []));
  }

  /** Each place where an error of the call or the function at `n` is caught, or may be. */
  of(n: ts.Expression): readonly Catch[] {
    const out = new Map<ts.Node, Catch>();
    const seen = new Set<ts.Node>();
    const add = (at: ts.Node, sure: boolean): void => void (out.get(at)?.sure || out.set(at, { at, sure }));
    const lost = (at: ts.Node): void => add(at, false);

    /** Where a name goes that holds the Promise, or a list of them. */
    const uses = (d: ts.Node | undefined): void => {
      if (!d || !this.a.inProject(d)) return void (d && lost(d));
      if (seen.has(d)) return;
      seen.add(d);
      const open = this.a.references.exposed(d);
      if (open) return lost(open);
      for (const r of this.a.references.of(d)) {
        const x = outerOf(r) as ts.Expression;
        const p = x.parent;
        if (ts.isPropertyAccessExpression(p) && p.expression === x && ["push", "unshift", "length"].includes(p.name.text)) continue;
        if (ts.isBinaryExpression(p) && p.left === x && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) continue;
        from(x, true);
      }
    };
    /** Where the callers of a function have what it throws. */
    const leave = (fn: FnNode): void => {
      if (seen.has(fn) || this.triggers.has(fn)) return;
      seen.add(fn);
      const starts = this.begun.get(fn);
      for (const e of this.a.callers.records.ends(fn)) {
        const call = e.at.parent;
        const isGiven = ts.isCallExpression(call) && call.expression !== e.at;
        if (e.call || (isGiven && this.a.asyncMapOf(call)?.fn === skipOuter(e.at as ts.Expression))) from(call as ts.CallExpression, holds(this.a.checker, call) || !!(fn as ts.FunctionExpression).asteriskToken);
        else if (!starts || !ts.findAncestor(e.at, (x) => starts.has(x))) lost(e.at);
      }
    };
    /** `waits`: it is in a Promise, or in what has one, that nothing awaited yet. */
    const from = (n: ts.Expression, waits: boolean): void => {
      for (let p: ts.Node = n; p.parent && !ts.isSourceFile(p.parent); p = p.parent) {
        const q = p.parent;
        if (endedBy(this.a, q).includes(p)) {
          const fn = ts.findAncestor(q, (x) => isFnNode(x) && this.triggers.has(x));
          return fn ? undefined : add(q, true);
        }
        if (isFnNode(q)) return leave(q);
        if (ts.isFunctionLike(q) || ts.isClassLike(q)) return lost(q);
        if (!waits || p === skipped(q)) continue;
        if (ts.isReturnStatement(q) || ts.isArrayLiteralExpression(q) || ts.isSpreadElement(q)) continue;
        if (ts.isConditionalExpression(q) && q.condition !== p) continue;
        if (ts.isBinaryExpression(q) && PASSES.has(q.operatorToken.kind)) continue;
        if (ts.isPropertyAccessExpression(q) && ["then", "catch", "finally", "next"].includes(q.name.text)) continue;
        if (ts.isCallExpression(q)) {
          if (q.expression === p || ["all", "resolve", "allSettled"].includes(this.a.promiseStatic(q) ?? "")) continue;
          const callee = skipOuter(q.expression);
          const list = ts.isPropertyAccessExpression(callee) && callee.name.text === "push" ? skipOuter(callee.expression) : undefined;
          if (!list || !ts.isIdentifier(list)) return lost(p);
          uses(this.a.declOf(list));
        } else if (ts.isVariableDeclaration(q) && ts.isIdentifier(q.name)) uses(q);
        else if (ts.isBinaryExpression(q) && q.operatorToken.kind === ts.SyntaxKind.EqualsToken && q.right === p && ts.isIdentifier(skipOuter(q.left))) uses(this.a.declOf(skipOuter(q.left) as ts.Identifier));
        else if (ts.isForOfStatement(q) && q.expression === p && ts.isVariableDeclarationList(q.initializer) && ts.isIdentifier(q.initializer.declarations[0]!.name)) {
          if (holds(this.a.checker, q.initializer.declarations[0]!.name)) uses(q.initializer.declarations[0]);
        } else if (ts.isYieldExpression(q) && isAsync(q)) waits = false; // (An `async function*` awaits what it yields.)
        else if (!(ts.isAwaitExpression(q) || ts.isExpressionStatement(q) || ts.isVoidExpression(q) || ts.isIfStatement(q) || ts.isPrefixUnaryExpression(q) || ts.isConditionalExpression(q))) return lost(p);
        // (Here it is awaited, or goes on by a name; once synchronous it is thrown here.)
        waits = false;
      }
    };
    from(n, true);
    return [...out.values()];
  }
}

const PASSES = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.CommaToken]);
/** `(x)`, `x as T`, `x!`: what it is around. */
const skipped = (n: ts.Node): ts.Node | undefined => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n) ? n.expression : undefined);
const isAsync = (n: ts.Node): boolean => !!((ts.getCombinedModifierFlags(ts.findAncestor(n, isFnNode) as ts.Declaration)) & ts.ModifierFlags.Async);
/** Whether what a call gives is a Promise or has one: in a list, or a member; or what an `async function*` gives, which throws once it is read. (A function in it is followed by itself.) */
function holds(checker: ts.TypeChecker, n: ts.Node, t = checker.getTypeAtLocation(n), depth = 0): boolean {
  if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) return true;
  if (t.isUnionOrIntersection() && !(t.flags & ts.TypeFlags.Intersection)) return t.types.some((x) => holds(checker, n, x, depth));
  if (!(t.flags & ts.TypeFlags.Object)) return false;
  if (t.getProperty("then") || t.getProperties().some((p) => p.name.startsWith("__@asyncIterator"))) return true;
  if (checker.isArrayType(t) || checker.isTupleType(t)) return checker.getTypeArguments(t as ts.TypeReference).some((x) => holds(checker, n, x, depth));
  return depth < 2 && t.getProperties().some((p) => holds(checker, n, checker.getTypeOfSymbolAtLocation(p, n), depth + 1));
}
