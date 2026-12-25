// `await ctx.runQuery(internal.loans.facts, args)` in an action (`ember migrate convex`, #769). Convex sends the arguments as text,
// runs the function in an isolate of its own, and makes a new value of the text that comes back. So once it was waited for, nothing
// that the function left running can reach what it was given, what it gave, or anything else that the action has.
//
// It is so of Convex's own `ctx` only, and an app may write another: `{ ...ctx, async runQuery(ref, args) { ... } }`. A `ctx` is
// Convex's where it is
//
// - the first parameter of a function that is given to `action`, `internalAction` or `httpAction` of `_generated/server`, or
// - a parameter of a function of the app, of which each use is a call that gives it one of these;
//
// and no use of it does more than read a member, copy it with `...`, or give it to a function of the app of which the same is true.
// Anything else is not known: a `ctx` in an object, of a class, or by a type.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, outerOf, paramsOf, skipOuter, usesArguments } from "./analyze.ts";
import { BUILDERS, isServerModule } from "./apis.ts";

const RUNS = new Set(["runQuery", "runMutation", "runAction"]);
const isConst = (d: ts.Node): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);

export class ActionCalls {
  private readonly a: Analysis;
  private readonly known = new Map<ts.ParameterDeclaration, boolean>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** Whether `x` is such a call. */
  is(x: ts.CallExpression): boolean {
    const callee = skipOuter(x.expression);
    const on = ts.isPropertyAccessExpression(callee) && RUNS.has(callee.name.text) ? skipOuter(callee.expression) : undefined;
    const d = on && ts.isIdentifier(on) ? this.a.declOf(on) : undefined;
    return !!d && ts.isParameter(d) && this.isCtx(d);
  }
  /** Whether the parameter `d` is Convex's `ctx`, always. */
  private isCtx(d: ts.ParameterDeclaration): boolean {
    const hit = this.known.get(d);
    if (hit !== undefined) return hit;
    // (Asked together: one may give it to another, and that back to it.)
    const all = new Set([d]);
    const kept = new Set<ts.ParameterDeclaration>();
    let is = true;
    for (const p of all) is &&= this.isGiven(p, all) && !!kept.add(p);
    for (const p of kept) is &&= this.isKept(p, kept);
    if (is) for (const p of all) this.known.set(p, true);
    else this.known.set(d, false);
    return is;
  }
  /** Whether each call of its function gives `d` a `ctx`, where each of `all`, to which it adds the parameters that they give, is one. */
  private isGiven(d: ts.ParameterDeclaration, all: Set<ts.ParameterDeclaration>): boolean {
    const f = d.parent;
    if (!isFnNode(f) || !f.body) return false;
    const i = paramsOf(f).indexOf(d);
    if (this.isHandler(f)) return i === 0;
    const x = ts.isFunctionDeclaration(f) ? f : outerOf(f).parent;
    if (!(ts.isFunctionDeclaration(x) || (isConst(x) && !(ts.isFunctionExpression(f) && f.name))) || this.a.reassigned(x) || this.a.references.exposed(x)) return false;
    const uses = this.a.references.of(x).filter((r) => !ts.isTypeQueryNode(r.parent));
    return uses.length > 0 && uses.every((r) => {
      if (this.isHandler(r)) return i === 0;
      const at = outerOf(r);
      const c = at.parent;
      const e = ts.isCallExpression(c) && c.expression === at && !c.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? c.arguments[i] : undefined;
      const p = e && ts.isIdentifier(skipOuter(e)) ? this.a.declOf(skipOuter(e)) : undefined;
      return !!p && ts.isParameter(p) && !!all.add(p);
    });
  }
  /** `action(f)`, `action({ handler: f })`, where the app names what that gives only as a reference: it may call it, with a `ctx` of its own. */
  private isHandler(f: FnNode | ts.Identifier): boolean {
    let x: ts.Node = ts.isMethodDeclaration(f) ? f : outerOf(f);
    const p = ts.isMethodDeclaration(x) ? x : x.parent;
    if (ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p)) {
      if (!ts.isIdentifier(p.name) || p.name.text !== "handler" || !ts.isObjectLiteralExpression(p.parent)) return false;
      x = outerOf(p.parent);
    }
    const c = x.parent;
    if (!ts.isCallExpression(c) || c.arguments[0] !== x) return false;
    const from = this.a.importOf(c.expression);
    if (!from || !isServerModule(from.module) || !Object.hasOwn(BUILDERS, from.name) || BUILDERS[from.name] !== "action") return false;
    const d = outerOf(c).parent;
    return ts.isExportAssignment(d) || (isConst(d) && !this.a.references.exposed(d) && this.a.references.of(d).every((r) => ts.isTypeQueryNode(r.parent) || this.isReference(r)));
  }
  /** `ask`, of `internal.desk.ask`. */
  private isReference(r: ts.Identifier): boolean {
    let x: ts.Expression = r;
    if (ts.isPropertyAccessExpression(r.parent) && r.parent.name === r) for (x = r.parent; ts.isPropertyAccessExpression(x); x = skipOuter(x.expression));
    return x !== r && /(^|\/)_generated\/api(\.js)?$/.test(this.a.importOf(x)?.module ?? "");
  }
  /** Whether each use of the parameter `d` leaves the `ctx` as it is, where that is so of `all`, to which it adds those that it is given to. */
  private isKept(d: ts.ParameterDeclaration, all: Set<ts.ParameterDeclaration>): boolean {
    if (!ts.isIdentifier(d.name) || d.initializer || d.dotDotDotToken || (isFnNode(d.parent) && usesArguments(d.parent)) || this.a.reassigned(d)) return false;
    return this.a.references.of(d).every((r) => {
      const x = outerOf(r) as ts.Expression;
      const p = x.parent;
      if (ts.isTypeQueryNode(p) || ts.isSpreadAssignment(p)) return true;
      if (ts.isPropertyAccessExpression(p)) return isRead(p);
      if (!ts.isCallExpression(p) || p.expression === x) return false;
      const i = p.arguments.indexOf(x);
      const f = p.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : this.a.functionOf(p.expression);
      const to = f?.body && paramsOf(f)[i];
      return !!to && !!all.add(to);
    });
  }
}
/** Whether the member `m` is read there, not set: `ctx.runQuery(ref)`, `ctx.storage.get(id)`, `const run = ctx.runQuery`. */
function isRead(m: ts.PropertyAccessExpression): boolean {
  const p = outerOf(m).parent;
  return ts.isCallExpression(p) || ts.isPropertyAccessExpression(p) || ts.isAwaitExpression(p) || ts.isVariableDeclaration(p) || ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === outerOf(m));
}
