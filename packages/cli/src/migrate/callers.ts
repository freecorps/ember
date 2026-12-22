// Who may call a function of the app (`ember migrate convex`). In an action `ctx.auth.getUserIdentity()` stays a Promise,
// always truthy without its `await`: a check that became synchronous would let every caller in there. So a function
// becomes synchronous only when each reference to it sits in code known to run as a query or a mutation:
//
// - the function registered with one (`query({ handler })`, a `customQuery`, a trigger), or
// - another function of the app for which the same holds,
//
// and calls it there (or gives it to `.map()` and the like). Every other reference is a caller nobody can see: an action,
// a wrapper (`withLog(handler)`), a table of handlers, a library, a module taken whole. No type is asked: `ctx as any`,
// or an `any` parameter, hides what a caller has.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { BUILDERS, CUSTOM_BUILDERS, type BuilderKind } from "./apis.ts";

/** Methods of arrays and Promises that call what they are given, there. */
const CALLS_BACK = new Set(["map", "flatMap", "forEach", "filter", "find", "findIndex", "some", "every", "reduce", "sort", "then", "catch", "finally"]);
const isTest = (sf: ts.SourceFile) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(sf.fileName);
const isEmber = (module: string) => module.startsWith("@freecorps/ember-server");
const isServer = (module: string) => module === "convex/server" || isEmber(module) || /(^|\/)_generated\/server(\.js)?$/.test(module);

/** A function, or a class: its methods run where its instances are used. */
type Unit = FnNode | ts.ClassLikeDeclaration;

export class Callers {
  private readonly a: Analysis;
  /** The functions a query or a mutation is registered with, and the calls that do. (An action builder's own: `guarded`.) */
  private readonly registered = new Map<FnNode, Set<ts.Node>>();
  /** References to each function, class or object of the app that has a name, by its declaration. */
  private readonly refs = new Map<ts.Node, ts.Identifier[]>();
  /** Modules taken whole, where what is done with their exports is not seen: `import()`, `export * as`, `f(ns)`. */
  private readonly opened = new Map<ts.SourceFile, ts.Node>();
  /** Why a unit is not known: the reference to blame, or itself when it has no name to follow. */
  private readonly unknown = new Map<Unit, ts.Node>();

  /** `guarded`: the functions of the builders of actions. builders.ts reads all they reach, and refuses what became synchronous. */
  constructor(a: Analysis, guarded: ReadonlySet<FnNode>) {
    this.a = a;
    // (A test is not deployed. A file out of the app's folder is read for what it does with the app's.)
    const app = a.program.getSourceFiles().filter((sf) => a.files.has(sf.fileName) && !isTest(sf));
    const all = a.program.getSourceFiles().filter((sf) => !sf.isDeclarationFile && !/\/(node_modules|_generated)\//.test(sf.fileName) && !isTest(sf));
    for (const sf of app) this.register(sf, guarded);
    const units = new Set<Unit>(this.registered.keys());
    const names = new Set<string>(["default"]);
    for (const sf of app) this.declare(sf, units, names);
    for (const sf of all) this.index(sf, names);
    // Greatest fixed point: all are known until a reference says otherwise.
    for (let before = -1; before !== this.unknown.size; ) {
      before = this.unknown.size;
      for (const u of units) {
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
    return !!last && (ts.isClassLike(last) || this.isNamed(last)) && !this.unknown.has(last);
  }
  /** Whether queries or mutations use it: they lose something when it stays asynchronous. */
  isUsed(fn: FnNode): boolean {
    const d = this.isNamed(fn) ? this.declOf(fn) : undefined;
    return !d || (this.refs.get(d) ?? []).some((r) => this.isKnown(r) || this.registers(r, fn));
  }
  /** Whether every use of what a module declares can be seen. */
  isOpen(sf: ts.SourceFile): boolean {
    return this.opened.has(sf);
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
  private register(sf: ts.SourceFile, guarded: ReadonlySet<FnNode>): void {
    const add = (fn: FnNode | undefined, call: ts.Node) => {
      if (fn) this.registered.set(fn, (this.registered.get(fn) ?? new Set()).add(call));
    };
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const kind = this.kindOf(n.expression);
        const own = this.kindOf(n);
        if (kind === "query" || kind === "mutation") add(this.a.handlerOf(n), n);
        else if (own) {
          // `customQuery(query, …)`, `query.use(…)`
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
  private declare(sf: ts.SourceFile, units: Set<Unit>, names: Set<string>): void {
    const visit = (n: ts.Node): void => {
      const named = isFnNode(n) ? this.declOf(n) : ts.isClassLike(n) ? n : undefined;
      if (named) {
        units.add((isFnNode(n) ? this.unitOf(n) : undefined) ?? (n as Unit));
        const holder = this.containerOf(named);
        const own = ts.isClassLike(named) && ts.isVariableDeclaration(outerOf(named).parent) ? outerOf(named).parent : named;
        for (const d of [own, ...(holder ? [holder] : [])]) {
          this.refs.set(d, []);
          const name = (d as ts.FunctionDeclaration).name;
          if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) names.add(name.text);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  private index(sf: ts.SourceFile, names: ReadonlySet<string>): void {
    // What they are called here: `import { f as g }`, `import f from`.
    const here = new Set(names);
    const open = (spec: ts.Node | undefined, at: ts.Node) => {
      const m = spec && this.a.checker.getSymbolAtLocation(spec)?.valueDeclaration;
      if (m && ts.isSourceFile(m) && !this.opened.has(m)) this.opened.set(m, at);
    };
    const imports = (n: ts.Node): void => {
      if ((ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) && n.propertyName) here.add(n.name.text).add(n.propertyName.text);
      if (ts.isImportClause(n) && n.name) here.add(n.name.text);
      if (!ts.isStatement(n) || ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) ts.forEachChild(n, imports);
    };
    for (const st of sf.statements) imports(st);
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
      if (ts.isExportDeclaration(n) && n.exportClause && ts.isNamespaceExport(n.exportClause)) open(n.moduleSpecifier, n);
      if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) open(n.moduleReference.expression, n);
      if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) open(n.arguments[0], n);
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return;
      if (ts.isIdentifier(n)) {
        const s = this.a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? n.parent : n);
        const ns = s?.declarations?.find(ts.isNamespaceImport);
        if (ns) {
          const x = outerOf(n);
          if (!(ts.isPropertyAccessExpression(x.parent) && x.parent.expression === x && x === n)) open(ns.parent.parent.moduleSpecifier, n);
        } else if (here.has(n.text) || (ts.isPropertyAccessExpression(n.parent) && names.has(n.text))) {
          const t = s && s.flags & ts.SymbolFlags.Alias ? this.a.checker.getAliasedSymbol(s) : s;
          for (const d of t?.declarations ?? []) if (this.refs.has(d) && !isNameOf(n, d)) this.refs.get(d)!.push(n);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // ------------------------------------------------------------------------------------------------ the rule

  /** The first reference that is not a call in known code. */
  private blame(u: Unit): ts.Node | undefined {
    if (ts.isClassLike(u)) {
      const own = ts.isVariableDeclaration(outerOf(u).parent) ? outerOf(u).parent : u;
      if (!this.refs.has(own) || (own !== u && !isConst(own as ts.VariableDeclaration))) return u;
      const open = this.opened.get(u.getSourceFile());
      if (open) return open;
      const bad = this.refs.get(own)!.find((r) => !(this.isClassUse(r) && this.isKnown(r)));
      if (bad) return bad;
      for (const m of u.members) {
        const at = this.refs.get(m)?.find((r) => !this.isCall(r));
        if (at) return at;
      }
      return undefined;
    }
    if (this.a.actionHandlers.has(u) || ts.isModuleBlock(u.parent)) return u;
    const d = this.declOf(u);
    // (Written in the call that registers it: nothing else names it.)
    if (!d) return this.registered.has(u) ? undefined : u;
    if (u.parameters.some((p) => [...(this.a.ctxType(p.type)?.kinds ?? [])].join() === "action")) return u;
    const open = this.opened.get(u.getSourceFile());
    if (open) return open;
    const holder = this.containerOf(d);
    if (holder) {
      const at = this.refs.get(holder)?.find((r) => !(ts.isPropertyAccessExpression(r.parent) && r.parent.expression === r && !isWritten(r.parent)));
      if (at) return at;
    }
    return this.refs.get(d)?.find((r) => !this.registers(r, u) && !this.isCall(r));
  }
  /** Called, or given to what calls it in place, in known code. */
  private isCall(r: ts.Identifier): boolean {
    const x = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
    const p = x.parent;
    if (ts.isExportAssignment(p)) return true; // (`export default f`: its imports are references.)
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
const isNameOf = (n: ts.Identifier, d: ts.Declaration): boolean => (d as ts.FunctionDeclaration).name === n;
const isWritten = (n: ts.Node, side: "left" | "right" = "left"): boolean => {
  const x = outerOf(n);
  return ts.isBinaryExpression(x.parent) && x.parent[side] === x && x.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
};
