// Who may call a function of the app (`ember migrate convex`). In an action `ctx.auth.getUserIdentity()` stays a Promise,
// always truthy without its `await`: a check that became synchronous would let every caller in there. So a function
// becomes synchronous only when each reference to it sits in code known to run as a query or a mutation:
//
// - the function registered with one (`query({ handler })`, a `customQuery`, a trigger), or
// - another function of the app for which the same holds,
//
// and calls it there (or gives it to `.map()` and the like). Every other reference is a caller nobody can see: an action,
// a wrapper (`withLog(handler)`), a table of handlers, a library, a module taken whole, a function outside the app's
// folder. No type is asked: `ctx as any`, or an `any` parameter, hides what a caller has. References: references.ts.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { BUILDERS, CUSTOM_BUILDERS, type BuilderKind } from "./apis.ts";
import { isTest, References, textOf } from "./references.ts";

/** Methods of arrays and Promises that call what they are given, there. */
const CALLS_BACK = new Set(["map", "flatMap", "forEach", "filter", "find", "findIndex", "some", "every", "reduce", "sort", "then", "catch", "finally"]);
const isEmber = (module: string) => module.startsWith("@freecorps/ember-server");
const isServer = (module: string) => module === "convex/server" || isEmber(module) || /(^|\/)_generated\/server(\.js)?$/.test(module);

/** A function, or a class: its methods run where its instances are used. */
type Unit = FnNode | ts.ClassLikeDeclaration;

export class Callers {
  private readonly a: Analysis;
  /** The functions a query or a mutation is registered with, and the calls that do. (An action builder's own: `guarded`.) */
  private readonly registered = new Map<FnNode, Set<ts.Node>>();
  /** The uses of each function, class or object of the app. */
  readonly references: References;
  /** The functions and classes that are judged. Any other (outside the app's folder, in no name) is not known. */
  private readonly units = new Set<Unit>();
  /** Why a unit is not known: the reference to blame, or itself when it has no name to follow. */
  private readonly unknown = new Map<Unit, ts.Node>();

  /** `guarded`: the functions of the builders of actions. builders.ts reads all they reach, and refuses what became synchronous. */
  constructor(a: Analysis, guarded: ReadonlySet<FnNode>) {
    this.a = a;
    this.references = new References(a);
    const app = a.program.getSourceFiles().filter((sf) => a.files.has(sf.fileName) && !isTest(sf));
    for (const sf of app) this.register(sf, guarded);
    for (const [fn, call] of a.auth?.triggerCalls ?? []) this.registered.set(fn, new Set([call]));
    for (const fn of this.registered.keys()) this.units.add(fn);
    for (const sf of app) this.declare(sf);
    // Greatest fixed point: all are known until a reference says otherwise.
    for (let before = -1; before !== this.unknown.size; ) {
      before = this.unknown.size;
      for (const u of this.units) {
        const at = this.unknown.has(u) ? undefined : this.blame(u);
        if (at) this.unknown.set(u, at);
      }
    }
  }

  /** What may call `fn` besides queries and mutations: the reference (or `fn`, when its callers cannot be seen). */
  unseen(fn: FnNode): ts.Node | undefined {
    if (isTest(fn.getSourceFile())) return undefined;
    if (this.registered.has(fn) || this.isNamed(fn)) return this.unknown.get(this.unitOf(fn) ?? fn);
    return this.isKnown(fn.parent) ? undefined : fn;
  }
  /** Whether `n` is in code known to run as a query or a mutation. */
  isKnown(n: ts.Node): boolean {
    let last: Unit | undefined;
    for (let p: ts.Node | undefined = n; p; p = p.parent) {
      if (!isFnNode(p) && !ts.isClassLike(p)) continue;
      if (isFnNode(p) && this.a.actionHandlers.has(p)) return false;
      if (isFnNode(p) && this.registered.has(p)) return !this.unknown.has(p);
      if (isFnNode(p) && isStored(p)) return false;
      last = p;
    }
    return !!last && (ts.isClassLike(last) || this.isNamed(last)) && this.units.has(last) && !this.unknown.has(last);
  }
  /** Whether queries or mutations use it: they lose something when it stays asynchronous. */
  isUsed(fn: FnNode): boolean {
    const d = this.isNamed(fn) ? this.declOf(fn) : undefined;
    if (!d) return true;
    const holder = this.containerOf(d);
    return [d, ...(holder ? [holder] : [])].some((x) => this.references.of(x).some((r) => this.isKnown(r) || this.registers(r, fn)));
  }

  // ------------------------------------------------------------------------------------------ registrations

  /**
   * The kind of a builder, when it is certain: Convex's own, one of convex-helpers made from one, a `const` that is one,
   * or a function of the app that only returns such. (`let`, a conditional or a table may hold an action's.)
   */
  private kindOf(e: ts.Expression, depth = 0): BuilderKind | undefined {
    if (depth > 8) return undefined;
    const x = skipOuter(e);
    const r = this.a.exportOf(x);
    if (r && isServer(r.module)) return Object.hasOwn(BUILDERS, r.name) ? BUILDERS[r.name] : undefined;
    if (ts.isCallExpression(x)) {
      const callee = skipOuter(x.expression);
      const h = this.a.importOf(callee);
      if (h && CUSTOM_BUILDERS.has(h.name) && !h.module.startsWith(".")) return x.arguments[0] && this.kindOf(x.arguments[0], depth + 1);
      // (An app that was converted: `query.use(...)`.)
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "use") return this.kindOf(callee.expression, depth + 1);
      const f = this.a.functionOf(callee);
      const kinds = f ? this.a.returnsOf(f).map((y) => y && this.kindOf(y, depth + 1)) : [];
      return kinds.length && kinds.every((k) => k && k === kinds[0]) ? kinds[0]! : undefined;
    }
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    return init && this.kindOf(init, depth + 1);
  }
  /** Whether a call makes a builder itself: convex-helpers' own, or `.use()`. */
  private isMade(n: ts.CallExpression): boolean {
    const callee = skipOuter(n.expression);
    const h = this.a.importOf(callee);
    return (!!h && CUSTOM_BUILDERS.has(h.name) && !h.module.startsWith(".")) || (ts.isPropertyAccessExpression(callee) && callee.name.text === "use");
  }
  private register(sf: ts.SourceFile, guarded: ReadonlySet<FnNode>): void {
    const add = (fn: FnNode | undefined, call: ts.Node) => {
      if (fn) this.registered.set(fn, (this.registered.get(fn) ?? new Set()).add(call));
    };
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const kind = this.kindOf(n.expression);
        const own = this.kindOf(n);
        if (kind === "query" || kind === "mutation") add(this.a.handlerOf(n), n);
        else if (own && this.isMade(n)) {
          // `customQuery(query, …)`, `query.use(…)` (not a factory of the app: what it does with an argument is its own)
          const mw = n.arguments.at(-1);
          const fn = mw && (this.a.middlewareOf(mw) ?? this.a.functionOf(mw) ?? this.a.handlerOf(n));
          if (fn && (own !== "action" || guarded.has(fn))) add(fn, n);
        } else {
          const t = this.a.triggerRegistrations.find((r) => r.call === n);
          if (t) add(n.arguments[1] && this.a.functionOf(n.arguments[1]), n);
          // (Ember's own, in an app that was converted: `defineTriggers({ … })`.)
          const r = this.a.importOf(n.expression);
          if (r && (isEmber(r.module) || r.name === "defineTriggers") && !Object.hasOwn(BUILDERS, r.name)) for (const x of n.arguments) if (ts.isObjectLiteralExpression(x)) for (const p of x.properties) add(ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? this.a.functionOf(p.initializer) : undefined, n);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  /** A reference that is what registers `fn`: in the call that does, not in a function there. */
  private registers(r: ts.Node, fn: FnNode): boolean {
    const calls = this.registered.get(fn);
    for (let p = r.parent; calls && p && !isFnNode(p); p = p.parent) if (calls.has(p)) return true;
    return false;
  }

  // --------------------------------------------------------------------------------------------- references

  /** What names a function: `function f`, `const f = …`, `export default`, `const o = { f }`; a method's is its own. */
  private declOf(fn: FnNode): ts.Node | undefined {
    if (ts.isFunctionDeclaration(fn)) return fn;
    const at = ts.isMethodDeclaration(fn) ? fn : outerOf(fn).parent;
    if (ts.isMethodDeclaration(at) || ts.isPropertyAssignment(at) || ts.isPropertyDeclaration(at)) return ts.isClassLike(at.parent) || this.containerOf(at) ? at : undefined;
    return (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name) && isConst(at)) || ts.isExportAssignment(at) ? at : undefined;
  }
  /** The constant whose object has a member. */
  private containerOf(member: ts.Node): ts.VariableDeclaration | undefined {
    if (!ts.isObjectLiteralExpression(member.parent)) return undefined;
    const d = outerOf(member.parent).parent;
    return ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && isConst(d) ? d : undefined;
  }
  private isNamed(fn: FnNode): boolean {
    return !!this.declOf(fn);
  }
  private unitOf(fn: FnNode): Unit | undefined {
    const d = this.declOf(fn);
    return d && ts.isClassLike(d.parent) ? d.parent : undefined;
  }
  private declare(sf: ts.SourceFile): void {
    const visit = (n: ts.Node): void => {
      if (ts.isClassLike(n)) this.units.add(n);
      else if (isFnNode(n) && this.isNamed(n)) this.units.add(this.unitOf(n) ?? n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // ------------------------------------------------------------------------------------------------ the rule

  /** The first reference that is not a call in known code. */
  private blame(u: Unit): ts.Node | undefined {
    // (A namespace may go anywhere whole, with all that is in it.)
    if (isInNamespace(u)) return u;
    if (ts.isClassLike(u)) {
      const own = ts.isVariableDeclaration(outerOf(u).parent) ? outerOf(u).parent : u;
      // (`{ Guard: class { … } }`, `() => class { … }`: nothing names it.)
      if (own === u ? ts.isClassExpression(u) : !isConst(own as ts.VariableDeclaration)) return u;
      const open = this.references.exposed(own);
      if (open) return open;
      const bad = this.references.of(own).find((r) => !(this.isClassUse(r) && this.isKnown(r)));
      if (bad) return bad;
      // (A field that holds no function is only data: `this.engineId`.)
      for (const m of u.members) {
        if (!isFnNode(m) && !(ts.isPropertyDeclaration(m) && m.initializer && isFnNode(skipOuter(m.initializer)))) continue;
        const at = m.name && textOf(m.name) === undefined ? m : this.references.of(m).find((r) => !this.isCall(r));
        if (at) return at;
      }
      return undefined;
    }
    if (this.a.actionHandlers.has(u)) return u;
    const d = this.declOf(u);
    // (Written in the call that registers it: nothing else names it.)
    if (!d) return this.registered.has(u) ? undefined : u;
    if (u.parameters.some((p) => [...(this.a.ctxType(p.type)?.kinds ?? [])].join() === "action")) return u;
    const holder = this.containerOf(d);
    const open = this.references.exposed(holder ?? d);
    if (open) return open;
    if (holder) {
      if (textOf((d as ts.MethodDeclaration).name) === undefined) return u;
      // `of(d)` has the uses of a member only when each `holder.x` is one written in this literal. With a type of its own
      // (`const checks: Checks = { … }`) it is a member of the type, or nothing.
      const literal = d.parent as ts.ObjectLiteralExpression;
      const isOwn = (x: ts.Node): boolean => ts.isPropertyAccessExpression(x.parent) && x.parent.expression === x && !isWritten(x.parent) && this.isMemberOf(x.parent.name, literal);
      const at = this.references.of(holder).find((r) => !isOwn(r)) ?? selvesIn(literal).find((x) => !isOwn(x));
      if (at) return at;
    }
    return this.references.of(d).find((r) => !this.registers(r, u) && !this.isCall(r));
  }
  /** Whether a name is of a member written in `literal`, and of nothing else. */
  private isMemberOf(name: ts.Node, literal: ts.ObjectLiteralExpression): boolean {
    const ds = this.a.symbolOf(name)?.declarations;
    return ds?.length === 1 && ds[0]!.parent === literal;
  }
  /** Called, or given to what calls it in place, in known code. */
  private isCall(r: ts.Identifier): boolean {
    const x = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
    const p = x.parent;
    // (`export default f`: its imports are references. Those of `export default f as any` are not.)
    if (ts.isExportAssignment(p)) return p.expression === r;
    if (!ts.isCallExpression(p)) return false;
    const inPlace = p.expression === x || (ts.isPropertyAccessExpression(p.expression) && CALLS_BACK.has(p.expression.name.text));
    return inPlace && this.isKnown(r);
  }
  /** `new C()`, `C.of()`, `extends C`, `x instanceof C`. */
  private isClassUse(r: ts.Identifier): boolean {
    const x = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
    const p = x.parent;
    return (ts.isNewExpression(p) && p.expression === x) || (ts.isPropertyAccessExpression(p) && p.expression === x && !isWritten(p)) || ts.isExpressionWithTypeArguments(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword);
  }
}

/** `hooks.check = async (ctx) => …`, `hooks.push(…)`: kept for a caller that is not seen. */
const isStored = (fn: FnNode): boolean => {
  const p = outerOf(fn).parent;
  return isWritten(fn, "right") || (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && ["push", "unshift", "splice", "set", "add"].includes(p.expression.name.text));
};
const isConst = (d: ts.VariableDeclaration): boolean => ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
const isInNamespace = (n: ts.Node): boolean => {
  let p: ts.Node | undefined = n.parent;
  while (p && !ts.isModuleBlock(p)) p = p.parent;
  return !!p;
};
/** Every `this` in an object's functions (one of a class there is the class's). */
const selvesIn = (o: ts.ObjectLiteralExpression): ts.Node[] => {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node): void => {
    if (n.kind === ts.SyntaxKind.ThisKeyword) out.push(n);
    if (!ts.isClassLike(n) && !ts.isTypeNode(n)) ts.forEachChild(n, visit);
  };
  visit(o);
  return out;
};
const isWritten = (n: ts.Node, side: "left" | "right" = "left"): boolean => {
  const x = outerOf(n);
  return ts.isBinaryExpression(x.parent) && x.parent[side] === x && x.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
};
