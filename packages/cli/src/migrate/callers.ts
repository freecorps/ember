// Who may call a function of the app (`ember migrate convex`). In an action `ctx.auth.getUserIdentity()` stays a Promise,
// always truthy without its `await`: a check that became synchronous would let every caller in there. So a function
// becomes synchronous only when each reference to it sits in code known to run as a query or a mutation:
//
// - the function registered with one (`query({ handler })`, a `customQuery`, a trigger), or
// - another function of the app for which the same holds,
//
// and calls it there (or gives it to `.map()` and the like). A reference that is no call is followed to where the function
// is called (records.ts): through a constant, a record of functions, a helper of the app it is given to, a wrapper that
// returns another. Every end that is not such a call is a caller nobody can see: an action, a library, a module taken
// whole, a function outside the app's folder. No type is asked: `ctx as any`, or an `any` parameter, hides what a caller
// has. References: references.ts.

import ts from "typescript";
import { isFnNode, keyOf, lazy, outerOf, paramsOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { BUILDERS, COMPONENT_CALLBACKS, CUSTOM_BUILDERS, type BuilderKind } from "./apis.ts";
import { Records, type End } from "./records.ts";
import { isInNamespace, isTest, textOf, type References } from "./references.ts";

const isEmber = (module: string) => module.startsWith("@freecorps/ember-server");
const isServer = (module: string) => module === "convex/server" || isEmber(module) || /(^|\/)_generated\/server(\.js)?$/.test(module);

/** A function, or a class: its methods run where its instances are used. */
type Unit = FnNode | ts.ClassLikeDeclaration;

export class Callers {
  private readonly a: Analysis;
  private readonly guarded: ReadonlySet<FnNode>;
  /** The functions a query or a mutation is registered with, and the calls that do. (An action builder's own: `guarded`.) */
  private readonly registered = new Map<FnNode, Set<ts.Node>>();
  /** Those that are the function of a customization of convex-helpers. */
  private readonly inputs = new Set<FnNode>();
  /** Those of a `customCtx`, which return what goes on the ctx itself. */
  private readonly onlyCtx = new Set<FnNode>();
  /** `triggers.register(table, fn)`, each of them. */
  readonly triggers: ts.CallExpression[] = [];
  /** `customMutation(mutation, …)`, and one of which it is not known what it makes. */
  private readonly customs: ts.CallExpression[] = [];
  /** The uses of each function, class or object of the app. */
  readonly references: References;
  /** Where each function is called. */
  readonly records: Records;
  /** The functions and the classes of the app: what is outside its folder may be called by anything. */
  private readonly units = new Set<Unit>();
  /** Why a unit is not known: the reference to blame, or itself when it has no name to follow. */
  private readonly unknown = new Map<Unit, End>();

  private readonly taking = new Map<FnNode, boolean>();

  /** `guarded`: the functions of the builders of actions. builders.ts reads all they reach, and refuses what became synchronous. */
  constructor(a: Analysis, guarded: ReadonlySet<FnNode>) {
    this.a = a;
    this.guarded = guarded;
    this.references = a.references;
    const app = a.program.getSourceFiles().filter((sf) => a.files.has(sf.fileName) && !isTest(a.program, sf));
    a.each(app, (sf) => sf, (sf) => this.register(sf, guarded));
    for (const [fn, call] of a.auth?.triggerCalls ?? []) this.registered.set(fn, new Set([call]));
    // (What an `input` returns as `onSuccess` runs where it does.)
    const isHook = (fn: FnNode, at: ts.Node, path: readonly unknown[]) => path.length === 1 && path[0] === "onSuccess" && this.inputs.has(fn) && this.registers(at, fn);
    this.records = new Records(a, this.references, (call, i, path) => this.runs(call, i, path), isHook);
    const visit = (n: ts.Node): void => {
      if (isFnNode(n)) this.units.add(this.unitOf(n) ?? n);
      else if (ts.isClassLike(n)) this.units.add(n);
      ts.forEachChild(n, visit);
    };
    a.each(app, (sf) => sf, visit);
    // Greatest fixed point: all are known until a reference says otherwise.
    for (let before = -1; before !== this.unknown.size; ) {
      before = this.unknown.size;
      a.each(this.units, (u) => u, (u) => {
        const at = this.unknown.has(u) ? undefined : this.blame(u);
        if (at) this.unknown.set(u, at);
      });
    }
  }

  /** What may call `fn` besides queries and mutations: the reference (or `fn`, when its callers cannot be seen). */
  unseen(fn: FnNode): ts.Node | undefined {
    if (isTest(this.a.program, fn.getSourceFile())) return undefined;
    const u = this.unitOf(fn) ?? fn;
    return this.units.has(u) ? this.unknown.get(u)?.at : fn;
  }
  /**
   * What makes `fn` unknown in the end: the callers are followed up to the one that is no function of the app whose own
   * callers are to blame: an action's call, or a use that is not understood.
   */
  topOf(fn: FnNode): ts.Node | undefined {
    let end = this.unknown.get(this.unitOf(fn) ?? fn);
    if (!end) return this.unseen(fn);
    // (Each was blamed on one already unknown: it ends.)
    for (const seen = new Set<End>(); end.call && !seen.has(end); ) {
      seen.add(end);
      let up: End | undefined;
      for (let p: ts.Node | undefined = end.at; p && !up; p = p.parent) {
        if (isFnNode(p) && this.a.actionHandlers.has(p)) return end.at;
        if (isFnNode(p) || ts.isClassLike(p)) up = this.unknown.get(p);
      }
      if (!up) break;
      end = up;
    }
    return end.at;
  }
  private runsAt(e: End): boolean {
    return this.isKnown(e.at) || (!!e.by && this.isKnown(e.by));
  }
  /** Whether `n` is in code known to run as a query or a mutation. */
  isKnown(n: ts.Node): boolean {
    let last: Unit | undefined;
    let own: FnNode | undefined;
    let stored = false;
    for (let p: ts.Node | undefined = n; p; p = p.parent) {
      if (!isFnNode(p) && !ts.isClassLike(p)) continue;
      if (isFnNode(p) && this.a.actionHandlers.has(p)) return false;
      if (isFnNode(p) && !last) own = p;
      // (Written here, called elsewhere: kept by the helper it was given to. One whose own calls are all known is not where
      // it is written: `const open = opener("a")` calls `opener`, not what it returns.
      // Where its calls are not seen, only a ctx of its own is another's.)
      const end = this.unknown.get(p);
      if (end && (end.call || (isFnNode(p) && this.takesCtx(p))) && !this.runsKnown(own)) return false;
      if (isFnNode(p) && this.registered.has(p)) return (!stored && !this.unknown.has(p)) || this.runsKnown(own);
      stored ||= isFnNode(p) && isStored(p);
      last = p;
    }
    return (!!last && !stored && (ts.isClassLike(last) || this.isNamed(last)) && this.units.has(last) && !this.unknown.has(last)) || this.runsKnown(own);
  }
  /** Whether a function is known to run there by its own calls, wherever it is written (the one a wrapper returns). */
  private runsKnown(fn: FnNode | undefined): boolean {
    return !!fn && this.units.has(fn) && !this.registered.has(fn) && !this.unitOf(fn) && !this.unknown.has(fn);
  }
  /** Whether it is an `input`: what it returns as `ctx` is on that of each handler. */
  isInput(fn: FnNode): boolean {
    return this.inputs.has(fn);
  }
  /** Whether it is an `input` by `customCtx`: what it returns is on the ctx of each handler, member by member. */
  givesOnlyCtx(fn: FnNode): boolean {
    return this.onlyCtx.has(fn);
  }
  /** Whether queries or mutations use it: they lose something when it stays asynchronous. */
  isUsed(fn: FnNode): boolean {
    return !this.isNamed(fn) || this.registered.has(fn) || this.records.ends(fn).some((e) => e.call && this.isKnown(e.at));
  }

  // ------------------------------------------------------------------------------------------ registrations

  /**
   * The kind of a builder, when it is certain: Convex's own, one of convex-helpers made from one, a `const` that is one,
   * or a function of the app that only returns such. (`let`, a conditional or a table may hold an action's.)
   */
  private kindOf(e: ts.Expression): BuilderKind | undefined {
    if (!this.kinds.has(e)) {
      this.kinds.set(e, undefined);
      this.kinds.set(e, this.readKind(e));
    }
    return this.kinds.get(e);
  }
  private readonly kinds = new Map<ts.Expression, BuilderKind | undefined>();
  private readKind(e: ts.Expression): BuilderKind | undefined {
    const x = skipOuter(e);
    const r = this.a.exportOf(x);
    if (r && isServer(r.module)) return Object.hasOwn(BUILDERS, r.name) ? BUILDERS[r.name] : undefined;
    if (ts.isCallExpression(x)) {
      const callee = skipOuter(x.expression);
      const h = this.a.importOf(callee);
      if (h && CUSTOM_BUILDERS.has(h.name) && !h.module.startsWith(".")) return x.arguments[0] && this.kindOf(x.arguments[0]);
      // (An app that was converted: `query.use(...)`.)
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "use") return this.kindOf(callee.expression);
      const wrapped = this.a.wrapped.baseOf(x, (y) => this.a.builderKind(y));
      if (wrapped) return this.kindOf(wrapped.base);
      const f = this.a.functionOf(callee);
      const kinds = f ? this.a.returnsOf(f).map((y) => y && this.kindOf(y)) : [];
      return kinds.length && kinds.every((k) => k && k === kinds[0]) ? kinds[0]! : undefined;
    }
    // (In the app's own wrapper: an action's, when one of those it is given is.)
    const given = this.a.wrapped.given(e)?.map((y) => this.kindOf(y));
    if (given?.length) return given.every((k) => k) ? (given.find((k) => k === "action") ?? given[0]) : undefined;
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    return init && this.kindOf(init);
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
        if (own !== "query" && own !== "action" && (own || CUSTOM_BUILDERS.has(this.a.importOf(n.expression)?.name ?? "")) && this.isMade(n)) this.customs.push(n);
        if (kind === "query" || kind === "mutation") add(this.a.handlerOf(n), n);
        else if (own && this.isMade(n)) {
          // `customQuery(query, …)`, `query.use(…)` (not a factory of the app: what it does with an argument is its own)
          const mw = n.arguments.at(-1);
          const input = mw && this.a.middlewareOf(mw);
          const fn = input ?? (mw && (this.a.functionOf(mw) ?? this.a.handlerOf(n)));
          if (fn && (own !== "action" || guarded.has(fn))) add(fn, n);
          if (input) this.inputs.add(input);
          const of = mw && skipOuter((ts.isIdentifier(skipOuter(mw)) && this.a.constInit(skipOuter(mw) as ts.Identifier)) || mw);
          if (input && of && ts.isCallExpression(of) && this.a.importOf(of.expression)?.name === "customCtx") this.onlyCtx.add(input);
        } else {
          add(this.a.components.callback(n)?.fn, n);
          if (this.registersTrigger(n)) {
            this.triggers.push(n);
            add(n.arguments[1] && this.a.functionOf(n.arguments[1]), n);
          }
          // (Ember's own, in an app that was converted: `defineTriggers({ … })`.)
          const r = this.a.importOf(n.expression);
          if (r && (isEmber(r.module) || r.name === "defineTriggers") && !Object.hasOwn(BUILDERS, r.name)) for (const x of n.arguments) if (ts.isObjectLiteralExpression(x)) for (const p of x.properties) add(ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? this.a.functionOf(p.initializer) : undefined, n);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  /** Whether a builder, or what registers a trigger, is given it: it runs it. */
  isRegistered(fn: FnNode): boolean {
    return this.registered.has(fn);
  }
  /** A reference that is what registers `fn`: in the call that does, not in a function there. */
  registers(r: ts.Node, fn: FnNode): boolean {
    const calls = this.registered.get(fn);
    for (let p = r.parent; calls && p && !isFnNode(p); p = p.parent) if (calls.has(p)) return true;
    return false;
  }

  /** A reference that makes `fn` the handler of an action (`internalAction({ handler: fn })`), which is no query's and no mutation's. */
  startsAction(r: ts.Node, fn: FnNode): boolean {
    for (let p = r.parent; p && !isFnNode(p); p = p.parent) if (ts.isCallExpression(p) && this.kindOf(p.expression) === "action" && this.a.handlerOf(p) === fn) return true;
    return false;
  }

  /** What runs after the handler of a mutation, in its transaction: each `onSuccess` that an `input` of the app returns; the builder of which it is not seen. */
  readonly afterHandlers = lazy((): FnNode[] | ts.CallExpression => {
    const out: FnNode[] = [];
    for (const n of this.customs) {
      const given = n.arguments.at(-1);
      let mw = given && skipOuter(given);
      for (let i = 0; mw && ts.isIdentifier(mw) && i < 8; i++) {
        const init = this.a.constInit(mw);
        if (!init) break;
        mw = skipOuter(init);
      }
      const from = mw && this.a.importOf(ts.isCallExpression(mw) ? mw.expression : mw);
      // (`customCtx(fn)`: what `fn` returns is the ctx.)
      if (from && /^convex-helpers\//.test(from.module) && (from.name === "customCtx" || from.name === "NoOp")) continue;
      const input = given && (this.a.middlewareOf(given) ?? this.a.functionOf(given));
      if (!input?.body) return n;
      for (const r of this.a.returnsOf(input)) {
        const x = r && skipOuter(r);
        const init = x && ts.isIdentifier(x) ? this.a.constInit(x) : x;
        const o = init && skipOuter(init);
        if (!o || !ts.isObjectLiteralExpression(o) || o.properties.some((p) => ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)))) return n;
        if (!o.properties.some((p) => keyOf(p.name) === "onSuccess")) continue;
        const hook = this.a.memberFn(o, "onSuccess");
        if (!hook?.body) return n;
        out.push(hook);
      }
    }
    return out;
  });

  /** `triggers.register(table, fn)` of convex-helpers, wherever it is written: `fn` runs in the mutation that writes. */
  private registersTrigger(call: ts.CallExpression): boolean {
    const callee = skipOuter(call.expression);
    return ts.isPropertyAccessExpression(callee) && callee.name.text === "register" && !!this.a.registryOf(callee.expression);
  }
  /** Whether what is at `path` in an argument is a function that `call` runs in a query or a mutation. */
  private runs(call: ts.CallExpression, i: number, path: readonly unknown[]): boolean {
    const kind = this.kindOf(call.expression);
    if (kind) return kind !== "action" && i === 0 && (!path.length || (path.length === 1 && path[0] === "handler"));
    if (this.registersTrigger(call)) return i === 1 && !path.length;
    return componentRuns(this.a, call, i, path, (e) => this.kindOf(e));
  }

  // ------------------------------------------------------------------------------------------------ the rule

  private isNamed(fn: FnNode): boolean {
    if (ts.isFunctionDeclaration(fn)) return true;
    const at = ts.isMethodDeclaration(fn) ? fn : outerOf(fn).parent;
    if (ts.isMethodDeclaration(at) || ts.isPropertyAssignment(at) || ts.isPropertyDeclaration(at)) {
      const d = ts.isObjectLiteralExpression(at.parent) ? outerOf(at.parent).parent : undefined;
      return ts.isClassLike(at.parent) || (!!d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && isConst(d));
    }
    return (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name) && isConst(at)) || ts.isExportAssignment(at);
  }
  /** The class of a method. */
  private unitOf(fn: FnNode): Unit | undefined {
    const at = ts.isMethodDeclaration(fn) ? fn : outerOf(fn).parent;
    return (ts.isMethodDeclaration(at) || ts.isPropertyDeclaration(at)) && ts.isClassLike(at.parent) ? at.parent : undefined;
  }
  /** The first reference that is not a call in known code. */
  private blame(u: Unit): End | undefined {
    const lost = (at: ts.Node): End => ({ at, call: false });
    // (A namespace may go anywhere whole, with all that is in it.)
    if (isInNamespace(u)) return lost(u);
    if (ts.isClassLike(u)) {
      const own = ts.isVariableDeclaration(outerOf(u).parent) ? (outerOf(u).parent as ts.VariableDeclaration) : u;
      // (`{ Guard: class { … } }`, `() => class { … }`: nothing names it.)
      if (own === u ? ts.isClassExpression(u) : !isConst(own as ts.VariableDeclaration)) return lost(u);
      const open = this.references.exposed(own) ?? givesItself(u, own);
      if (open) return lost(open);
      const bad = [...this.references.of(own), ...(own === u ? [] : this.references.of(u))].find((r) => !(this.isClassUse(r) && this.isKnown(r)));
      if (bad) return lost(bad);
      // (A field that holds no function is only data: `this.engineId`.)
      for (const m of u.members) {
        const f = isFnNode(m) ? m : ts.isPropertyDeclaration(m) && m.initializer ? skipOuter(m.initializer) : undefined;
        if (!f || !isFnNode(f)) continue;
        // (One that has no ctx, of a parameter or of the object, only reads data: who calls it by another class says nothing.
        // `rows.filter(this.isActive)` in the class above it: another of its name goes there.)
        const has = this.takesCtx(f) || this.hasCtx(f);
        const uses = [...this.references.of(m).filter((r) => has || this.references.names(r, m)), ...(has ? this.references.ofKin(m) : [])];
        const at = m.name && textOf(m.name) === undefined ? m : uses.find((r) => !this.isCall(r));
        if (at) return lost(at);
      }
      return undefined;
    }
    if (this.a.actionHandlers.has(u)) return lost(u);
    if (u.parameters.some((p) => [...(this.a.ctxType(p.type)?.kinds ?? [])].join() === "action")) return lost(u);
    const ends = this.records.ends(u);
    // Written in known code, and not kept there: it runs there, unless a call elsewhere is seen. (Or in the call that registers it.)
    // One with a ctx of its own gets it from what calls it: `kept.run = wrap(async (c) => check(c))`.
    if (!this.isNamed(u) && !isStored(u) && (this.registered.has(u) || this.isKnown(u.parent))) return ends.find((e) => (e.call ? !this.runsAt(e) : !this.registered.has(u) && this.takesCtx(u)));
    return ends.find((e) => (e.call ? !this.runsAt(e) : !this.registers(e.at, u)));
  }
  /** Whether a parameter may be a ctx: by its type, or, when that says nothing, by where it goes. */
  private takesCtx(fn: FnNode): boolean {
    let takes = this.taking.get(fn);
    if (takes === undefined) this.taking.set(fn, (takes = this.mayTakeCtx(fn)));
    return takes;
  }
  private mayTakeCtx(fn: FnNode): boolean {
    const on = new Set(["auth", "db", "storage", "scheduler", "runQuery", "runMutation"]);
    return fn.parameters.some((p) => {
      const t = this.a.checker.getTypeAtLocation(p);
      if (!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter))) return ["auth", "db", "runQuery"].some((k) => t.getProperty(k));
      if (!ts.isIdentifier(p.name)) return p.name.elements.some((x) => ts.isBindingElement(x) && on.has((x.propertyName ?? x.name).getText()));
      return this.references.of(p).some((r) => {
        const x = outerOf(r);
        return ts.isCallExpression(x.parent) ? x.parent.arguments[0] === x : ts.isPropertyAccessExpression(x.parent) ? on.has(x.parent.name.text) : ts.isSpreadAssignment(x.parent) || ts.isVariableDeclaration(x.parent);
      });
    });
  }
  /** Whether a method may have a ctx: a parameter is one or holds one (`{ ctx, id }`), or the object does (`this.ctx`, `this.db`). */
  private hasCtx(fn: FnNode, seen = new Set<FnNode>()): boolean {
    if (seen.has(fn)) return false;
    seen.add(fn);
    const { checker } = this.a;
    /** `depth`: how far inside it is looked for. */
    const isCtx = (t: ts.Type, at: ts.Node, depth: number): boolean => {
      if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) return true;
      if (t.isUnionOrIntersection()) return t.types.some((x) => isCtx(x, at, depth));
      if (!(t.flags & ts.TypeFlags.Object)) return false;
      if (checker.isArrayType(t) || checker.isTupleType(t)) return checker.getTypeArguments(t as ts.TypeReference).some((x) => isCtx(x, at, depth));
      return ["auth", "db", "runQuery"].some((k) => t.getProperty(k)) || (depth > 0 && t.getProperties().some((p) => isCtx(checker.getTypeOfSymbolAtLocation(p, at), at, depth - 1)));
    };
    const uses = (n: ts.Node): boolean => {
      if (n.kind !== ts.SyntaxKind.ThisKeyword) return !!ts.forEachChild(n, (x) => uses(x) || undefined);
      const m = outerOf(n).parent;
      // (The object itself, given to something.)
      if (!ts.isPropertyAccessExpression(m)) return true;
      const called = ts.isCallExpression(outerOf(m).parent) && (outerOf(m).parent as ts.CallExpression).expression === outerOf(m);
      const own = called ? this.a.functionOf(m) : undefined;
      if (own) return this.hasCtx(own, seen);
      // (Not told which: it may hold one. A method with no body here has it in the classes under it.)
      if (called && this.a.mayBeOwn(m) && !(ts.isMethodDeclaration(this.a.declOf(m.name)!) && !this.a.fnOfDecl(this.a.declOf(m.name)))) return true;
      return ["auth", "db", "storage", "scheduler", "runQuery", "runMutation"].includes(m.name.text) || isCtx(checker.getTypeAtLocation(m), m, 2);
    };
    return fn.parameters.some((p) => isCtx(checker.getTypeAtLocation(p), p, 2)) || (!!fn.body && uses(fn.body));
  }
  /**
   * Whether the ctx a call is made on is that of a function written where it is registered (`query({ handler: async (ctx)
   * => … })`): nothing else has that function, so its ctx is a query's or a mutation's.
   */
  isOwnCtx(call: ts.Expression): boolean {
    let e = call;
    for (let i = 0; i < 20; i++) {
      e = skipOuter(e);
      if (ts.isCallExpression(e) || ts.isPropertyAccessExpression(e)) {
        e = e.expression;
        continue;
      }
      let d: ts.Node | undefined = ts.isIdentifier(e) ? this.a.declOf(e) : undefined;
      while (d && ts.isBindingElement(d)) d = d.parent.parent;
      if (d && ts.isVariableDeclaration(d) && d.initializer && isConst(d)) {
        e = d.initializer;
        continue;
      }
      return !!d && ts.isParameter(d) && isFnNode(d.parent) && paramsOf(d.parent)[0] === d && !d.initializer && this.isInPlace(d.parent);
    }
    return false;
  }
  private isInPlace(fn: FnNode): boolean {
    if (ts.isFunctionDeclaration(fn)) return false;
    const at = ts.isMethodDeclaration(fn) ? fn : outerOf(fn).parent;
    const o = ts.isObjectLiteralExpression(at.parent) ? outerOf(at.parent).parent : at;
    const names = (n: ts.Node): boolean => n.kind === ts.SyntaxKind.ThisKeyword || (ts.isFunctionExpression(fn) && !!fn.name && ts.isIdentifier(n) && n.text === fn.name.text) || !!ts.forEachChild(n, (x) => names(x) || undefined);
    return !this.guarded.has(fn) && !!this.registered.get(fn)?.has(o) && !names(fn.body!);
  }
  /**
   * Whether a reference to `fn` is a call of it, or ends only where queries and mutations call it (`copied`: or where a
   * helper runs what it is given, whose synchronous copy the reference goes to).
   */
  isRunBy(r: ts.Identifier, fn: FnNode, copied: (at: ts.Node) => boolean): boolean {
    const own = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
    return this.records.endsFrom(r).every((e) => (e.call ? e.at === own || this.isKnown(e.at) || copied(e.at) : this.registers(e.at, fn)));
  }
  /** A method called, in known code. */
  private isCall(r: ts.Identifier): boolean {
    const x = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
    return ts.isCallExpression(x.parent) && (x.parent.expression === x || this.records.callsBack(x.parent, x.parent.arguments.indexOf(x as ts.Expression))) && this.isKnown(r);
  }
  /** `new C()`, `C.of()`, `extends C`, `x instanceof C`. */
  private isClassUse(r: ts.Identifier): boolean {
    const x = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
    const p = x.parent;
    return (ts.isNewExpression(p) && p.expression === x) || (ts.isPropertyAccessExpression(p) && p.expression === x && !isWritten(p)) || ts.isExpressionWithTypeArguments(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword);
  }
}

/**
 * Whether `call` gives a function to an official component (or convex-helpers' migrations) that runs it in a query or a
 * mutation of its own (`COMPONENT_CALLBACKS`): a method of what one of its constructors made, or a function it exports.
 */
export function componentRuns(a: Analysis, call: ts.CallExpression, i: number, path: readonly unknown[], kindOf: (e: ts.Expression) => BuilderKind | undefined): boolean {
  const callee = skipOuter(call.expression);
  const made = (e: ts.Expression): { module: string; by: ts.NewExpression | ts.CallExpression } | undefined => {
    const x = ts.isIdentifier(skipOuter(e)) ? a.constInit(skipOuter(e) as ts.Identifier) : e;
    const y = x && skipOuter(x);
    const module = y && (ts.isNewExpression(y) || ts.isCallExpression(y)) ? a.exportOf(y.expression)?.module : undefined;
    return module ? { module, by: y as ts.CallExpression } : undefined;
  };
  const direct = a.exportOf(callee);
  const from = direct ?? (ts.isPropertyAccessExpression(callee) ? made(callee.expression) : made(callee));
  if (!from) return false;
  const name = direct?.name ?? (ts.isPropertyAccessExpression(callee) ? callee.name.text : "()");
  // (`makeMigration(internalMutation)`: with a builder of mutations.)
  if (name === "()" && kindOf((from as { by: ts.CallExpression }).by.arguments?.[0] ?? callee) !== "mutation") return false;
  return COMPONENT_CALLBACKS.some((c) => (from.module === c.module || from.module.startsWith(`${c.module}/`)) && c.call === name && c.argument === i && c.members.some((m) => m.length === path.length && m.every((k, n) => k === "*" || k === path[n])));
}

/** `hooks.check = async (ctx) => …`, `hooks.push(…)`: kept for a caller that is not seen. */
const isStored = (fn: FnNode): boolean => {
  const p = outerOf(fn).parent;
  const callee = ts.isCallExpression(p) ? skipOuter(p.expression) : undefined;
  const name = callee && (ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : "");
  return isWritten(fn, "right") || (!!name && ["push", "unshift", "splice", "set", "add"].includes(name));
};
const isConst = (d: ts.VariableDeclaration): boolean => ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
/** Where a class hands itself out while it is defined: a decorator, or `this` and its name in what is static. */
const givesItself = (u: ts.ClassLikeDeclaration, own: ts.Node): ts.Node | undefined => {
  const names = [u.name, (own as ts.VariableDeclaration).name].map((x) => x && ts.isIdentifier(x) && x.text);
  const uses = (n: ts.Node): ts.Node | undefined => (n.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(n) && names.includes(n.text)) ? n : ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n) ? undefined : ts.forEachChild(n, uses));
  const decorated = (n: ts.Node) => (n as ts.PropertyDeclaration).modifiers?.find(ts.isDecorator);
  for (const m of u.members) {
    const isStatic = ts.isPropertyDeclaration(m) && m.modifiers?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
    const at = decorated(m) ?? (isFnNode(m) || ts.isConstructorDeclaration(m) ? m.parameters.map(decorated).find((x) => x) : undefined) ?? (ts.isClassStaticBlockDeclaration(m) ? uses(m.body) : isStatic && m.initializer ? uses(m.initializer) : undefined);
    if (at) return at;
  }
  return decorated(u);
};
const isWritten = (n: ts.Node, side: "left" | "right" = "left"): boolean => {
  const x = outerOf(n);
  return ts.isBinaryExpression(x.parent) && x.parent[side] === x && x.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
};
