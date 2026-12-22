// The one condition for removing an `await` (#238): everything it can reach is synchronous after the conversion. The
// rules of analyze.ts decide what a function awaits from what they know of each form; this asks again, from the types
// and from everything a name may stand for (reach.ts), of each function they made synchronous. A function that fails
// goes back to async, with a manual item: an `await` left out before a Promise makes `if (!(await allowed()))` pass for
// everyone. `syncEdits` removes no other `await` than those that passed here.
import ts from "typescript";
import { type Analysis, type FnNode, forEachDirect, isAsync, isFnNode, isSettle, LOGICAL, norm, promiseReturn, promiseStatic, queryBase, skipOuter } from "./analyze.ts";

/** What may still be a Promise, and why. */
type Open = { at: ts.Node; why: string };

/** What reaches the database or another function when it is handed on. */
const CTX_MEMBERS = new Set(["db", "auth", "storage", "scheduler", "runQuery", "runMutation", "runAction"]);

export class Awaits {
  private readonly a: Analysis;
  /** The awaits that everything they reach lets go, by the last `check` of their function. */
  readonly removable = new Set<ts.AwaitExpression | ts.ForOfStatement>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** The first await or return of `fn` that may still give a Promise; undefined when there is none. */
  check(fn: FnNode): Open | undefined {
    let open: Open | undefined;
    const ask = (at: ts.Node, e: ts.Expression, awaited: boolean) => {
      const o = this.open(e, awaited, new Set());
      if (o && !open) open = { at, why: o.why };
      return !o;
    };
    forEachDirect(fn, (n) => {
      if (ts.isAwaitExpression(n)) {
        if (ask(n, n.expression, true)) this.removable.add(n);
      } else if (ts.isForOfStatement(n) && n.awaitModifier) {
        if (this.a.isQueryValue(n.expression) || ask(n, n.expression, true)) this.removable.add(n);
      } else if (ts.isReturnStatement(n) && n.expression) ask(n, n.expression, false);
    });
    if (fn.body && !ts.isBlock(fn.body)) ask(fn.body, fn.body, false);
    return open;
  }

  /** What of a value may still be a Promise. `awaited`: a value of no known type counts. */
  private open(e: ts.Expression, awaited: boolean, seen: Set<ts.Node>): Open | undefined {
    const x = skipOuter(e);
    if (seen.has(x)) return undefined;
    seen.add(x);
    const to = (y: ts.Expression) => this.open(y, awaited, seen);
    if (ts.isAwaitExpression(x)) return undefined; // (asked at that await)
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) ?? to(x.whenFalse);
    if (ts.isBinaryExpression(x)) {
      const op = x.operatorToken.kind;
      if (LOGICAL.has(op)) return to(x.left) ?? to(x.right);
      if (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.CommaToken) return to(x.right);
    }
    if (ts.isIdentifier(x)) {
      const init = this.a.constInit(x);
      if (init) return to(init);
    }
    if (ts.isCallExpression(x)) return this.ofCall(x, awaited, seen);
    return this.ofType(x, awaited);
  }

  private ofCall(x: ts.CallExpression, awaited: boolean, seen: Set<ts.Node>): Open | undefined {
    const a = this.a;
    if (a.isSyncCtxCall(x)) return undefined;
    if (a.subtleMethod(x)) return a.cryptoPlan(x) ? undefined : { at: x, why: `\`${norm(x, 60)}\` (WebCrypto)` };
    const ps = promiseStatic(x);
    const arg = x.arguments[0];
    if (ps === "all") return arg && this.elements(arg, seen);
    if (ps === "resolve" || ps === "reject") return ps === "resolve" && arg ? this.open(arg, true, seen) : undefined;
    if (ps) return { at: x, why: `\`Promise.${ps}\`` };
    if (isSettle(x)) return this.open((skipOuter(x.expression) as ts.PropertyAccessExpression).expression, true, seen) ?? this.given(x.arguments[0], seen);
    const { base, segs } = queryBase(x);
    if (segs.length && a.isQueryValue(base)) return ts.isCallExpression(base) && !a.isOpenQuery(base) ? this.open(base, awaited, seen) : undefined;
    return this.runs(x, awaited, seen);
  }
  /** The elements of the array given to `Promise.all`. */
  private elements(e: ts.Expression, seen: Set<ts.Node>): Open | undefined {
    const x = skipOuter(e);
    if (ts.isArrayLiteralExpression(x)) {
      for (const el of x.elements) {
        const o = ts.isSpreadElement(el) ? this.elements(el.expression, seen) : this.open(el, false, seen);
        if (o) return o;
      }
      return undefined;
    }
    if (ts.isIdentifier(x)) {
      const init = this.a.constInit(x);
      if (init) return this.elements(init, seen);
    }
    if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression)) return this.given(x.arguments[0], seen);
    return { at: x, why: `\`${norm(x, 60)}\`, an array whose elements are not seen` };
  }
  /** A function given to `.then` or `.map`. */
  private given(e: ts.Expression | undefined, seen: Set<ts.Node>): Open | undefined {
    if (!e) return undefined;
    const f = this.a.callbackOf(e);
    return f ? this.ofFunction(f, e, seen) : { at: e, why: `\`${norm(e, 40)}\`, a function that is not seen` };
  }

  /** Every function a call may run: what its type declares, and what else its name may stand for. */
  private runs(x: ts.CallExpression, awaited: boolean, seen: Set<ts.Node>): Open | undefined {
    const a = this.a;
    const callee = skipOuter(x.expression);
    const t = a.checker.getTypeAtLocation(callee);
    const signatures = (t.isUnion() ? t.types : [t]).flatMap((p) => a.checker.getSignaturesOfType(a.checker.getApparentType(p), ts.SignatureKind.Call));
    const certain = a.functionOf(callee);
    if (certain) return this.ofFunction(certain, x, seen) ?? (signatures.length > 1 && !isFnNode(callee) ? this.ofSignatures(x, signatures, seen) : undefined);
    if (signatures.length) return this.ofSignatures(x, signatures, seen) ?? (awaited ? this.ofType(x, awaited) : undefined);
    // Nothing is known of what it runs: a value, unless it is given the ctx (`return list(ctx, ...)` of a package).
    const ctx = (y: ts.Expression) => {
      const path = a.ctxPath(y);
      return !!path && (path.length === 1 || (path.length === 2 && CTX_MEMBERS.has(path[1]!)));
    };
    return this.ofType(x, awaited || x.arguments.some(ctx));
  }
  private ofSignatures(x: ts.CallExpression, signatures: readonly ts.Signature[], seen: Set<ts.Node>): Open | undefined {
    for (const s of signatures) {
      const f = this.a.fnOfDecl(s.declaration as ts.Declaration | undefined) ?? (s.declaration && isFnNode(s.declaration) && s.declaration.body && this.a.inProject(s.declaration) ? s.declaration : undefined);
      const o = f ? this.ofFunction(f, x, seen) : this.isPromise(s.getReturnType()) ? { at: x, why: `\`${norm(x, 60)}\`, a Promise` } : undefined;
      if (o) return o;
    }
    return undefined;
  }
  private ofFunction(f: FnNode, at: ts.Node, seen: Set<ts.Node>): Open | undefined {
    const a = this.a;
    if (a.candidateOf(f)) return a.sync.has(f) ? undefined : { at, why: `\`${a.nameOf(f)}\` (${a.where(f)}), which stays async` };
    if (isAsync(f) || promiseReturn(f)) return { at, why: `\`${a.nameOf(f)}\` (${a.where(f)}), an async function` };
    if (seen.has(f)) return undefined;
    seen.add(f);
    for (const r of a.returnsOf(f)) {
      const o = r && this.open(r, false, seen);
      if (o) return o;
    }
    return undefined;
  }

  private ofType(x: ts.Expression, awaited: boolean): Open | undefined {
    const t = this.a.checker.getTypeAtLocation(x);
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return awaited ? { at: x, why: `\`${norm(x, 60)}\`, of no known type` } : undefined;
    return this.isPromise(t) ? { at: x, why: `\`${norm(x, 60)}\`, a Promise` } : undefined;
  }
  private isPromise(t: ts.Type): boolean {
    const c = this.a.checker;
    return (t.isUnion() ? t.types : [t]).some((p) => !!c.getPropertyOfType(c.getApparentType(p), "then"));
  }
}
