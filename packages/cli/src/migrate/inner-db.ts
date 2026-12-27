// What a trigger does with `ctx.innerDb`, the database that fires no triggers (`ember migrate convex`, #240; docs/design/txn-state.md
// "`innerDb` writes"):
//
//   await restock(ctx.innerDb, change.newDoc.tray);                  // by itself
//   await label({ db: ctx.innerDb, scheduler: ctx.scheduler, id });  // in an object, written there or in a constant
//   await queue(ctx, { … });                                         // in the `ctx`, given whole to a helper that reads `ctx.innerDb`
//
// A read there is one of `ctx.db`, and so is a write when the triggers it would run do not run for what triggers write: `nesting` in
// builders.ts asks for the tables. So each use is followed, into the functions of the app that are given it. What is accepted is a
// list; the first use that is not on it (`lost`) says that the trigger may do more.
import ts from "typescript";
import { inType, isFnNode, keyOf, paramsOf, skipOuter, usesArguments, type Analysis, type FnNode } from "./analyze.ts";
import { isAssigned, outer, readFn } from "./builders.ts";
import { dbTables } from "./db-call.ts";
import { isTypedBy } from "./given-queries.ts";
import { useInTests } from "./tested.ts";

const INNER = "innerDb";
const WRITES = new Set(["insert", "patch", "replace", "delete"]);
/** (`db.system.get(id)` becomes a call of `ctx.storage` or `ctx.scheduler`: what is given the database alone, or in an object, may not have it.) */
const HANDED_READS: ReadonlySet<string> = new Set(["get", "query", "normalizeId"]);
const DB_READS: ReadonlySet<string> = new Set([...HANDED_READS, "system"]);

type Name = ts.Identifier | ts.StringLiteral;
type Member = ts.PropertyAssignment | ts.ShorthandPropertyAssignment;
/** `from`, which becomes `to`, a part of it; without one it goes: `(ctx as Own)` → `ctx`, `{ innerDb }: Own = ctx` → `{ innerDb } = ctx`. */
export interface Said {
  from: ts.Node;
  to?: ts.Expression;
}
export interface InnerUses {
  /** Where the function names it on its `ctx`. */
  at: readonly Name[];
  /** What is said there of the type of that `ctx`, which is `TriggerCtx`. */
  said: readonly Said[];
  /** The tables written to through it; `undefined`: one that is not known. */
  tables: ReadonlySet<string | undefined>;
  /** The members of the objects it is handed on in. */
  handed: readonly Member[];
}
/** The same, of one function that has a trigger's `ctx`, and what it does not say. */
interface Scan {
  at: Name[];
  said: Said[];
  tables: Set<string | undefined>;
  handed: Member[];
  /** The functions that it gives its `ctx` whole. */
  gives: Given[];
  /** `line<typeof ctx>(…)`: a type made of that of the `ctx`, which has no `innerDb` in Ember. */
  typed?: ts.Node;
  /** The first use of the database that is not followed. */
  lost?: ts.Node;
  /** A use of the `ctx` whole that is not followed: who reads `innerDb` there is not known. */
  open?: ts.Node;
}
interface Given {
  fn: FnNode;
  at: number;
  /** What is written as the argument. */
  arg: ts.Expression;
}
const isConst = (d: ts.Node): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
/** Whether a value of the type may be a function. */
function isCallable(a: Analysis, t: ts.Type): boolean {
  if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) return true;
  if (t.flags & ts.TypeFlags.Instantiable) {
    const of = a.checker.getBaseConstraintOfType(t);
    return !of || of === t || isCallable(a, of);
  }
  if (t.isUnionOrIntersection()) return t.types.some((x) => isCallable(a, x));
  // (`Function` and `{}` have no signature, and a function is one of either. The object that is written there, `{}`, is none.)
  const isOpen = !!(t.flags & ts.TypeFlags.Object) && !((t as ts.ObjectType).objectFlags & ts.ObjectFlags.ObjectLiteral) && !t.getProperties().length && !a.checker.getIndexInfosOfType(t).length;
  return isOpen || t.getCallSignatures().length > 0 || /^(Function|Object)$/.test(t.getSymbol()?.name ?? "");
}
/** Whether it is called there, with what it is a member of as its `this`. */
const isCalled = (m: ts.Node): boolean => {
  const p = outer(m).parent;
  return (ts.isCallExpression(p) && p.expression === outer(m)) || (ts.isTaggedTemplateExpression(p) && p.tag === outer(m));
};

export class InnerDb {
  private readonly a: Analysis;
  private readonly scans = new Map<FnNode, Map<number, Scan>>();
  /** The helpers that are given a trigger's `ctx` whole, by nothing else, and read `innerDb` on it: which parameter it is. */
  private readers: Map<FnNode, number> | undefined;
  constructor(a: Analysis) {
    this.a = a;
  }

  /** What the trigger does with it; undefined when it may do more than what is followed (`lost`). */
  uses(fn: FnNode): InnerUses | undefined {
    if (this.lost(fn)) return undefined;
    const own = this.scan(fn, 0);
    const [tables, handed] = [new Set(own.tables), [...own.handed]];
    for (const g of this.reached(fn, 0)) {
      if (!this.reads(g.fn)) continue;
      const s = this.scan(g.fn, g.at);
      for (const t of s.tables) tables.add(t);
      handed.push(...s.handed);
    }
    return { at: own.at, said: this.saidBy(own), tables, handed };
  }
  /** The tables that a trigger is seen to write to through it, also where it may do more. */
  seen(fn: FnNode): ReadonlySet<string | undefined> {
    return new Set([this.scan(fn, 0), ...this.reached(fn, 0).map((g) => this.scan(g.fn, g.at))].flatMap((s) => [...s.tables]));
  }
  /** Beside what is said where it reads it: what is said of a `ctx` that it gives to a helper that is typed `TriggerCtx`. */
  private saidBy(s: Scan): Said[] {
    return [...s.said, ...s.gives.flatMap((g) => (this.reads(g.fn) ? this.cast(g.arg) : []))];
  }
  /** The casts around a `ctx`. (One to `any` goes on as it is: it says nothing.) */
  private cast(x: ts.Expression): Said[] {
    const to = skipOuter(x);
    return x === to || this.a.checker.getTypeAtLocation(x).flags & ts.TypeFlags.Any ? [] : [{ from: x, to }];
  }
  /** The first use that is not followed, in the trigger or in a function that it gives its `ctx`. */
  lost(fn: FnNode): ts.Node | undefined {
    const own = this.scan(fn, 0).lost;
    if (own) return own;
    const open = [{ fn, at: 0 }, ...this.reached(fn, 0)].map((g) => this.scan(g.fn, g.at).open).find((x) => !!x);
    if (open && this.isReadElsewhere()) return open;
    for (const g of this.reached(fn, 0)) if (this.namesIt(g.fn, g.at) && !this.reads(g.fn)) return this.scan(g.fn, g.at).lost ?? this.why.get(g.fn) ?? g.fn;
    const { at, typed } = this.scan(fn, 0);
    return typed && (at.length || this.reached(fn, 0).some((g) => this.reads(g.fn))) ? typed : undefined;
  }
  /** Whether it is such a helper: `ctx.innerDb` is `ctx.db` there. */
  reads(fn: FnNode): boolean {
    return this.all().has(fn);
  }
  private elsewhere: boolean | undefined;
  /** Whether something reads `innerDb` that is no trigger and no such helper: a `ctx` that is not followed may come there, and has none in Ember. */
  private isReadElsewhere(): boolean {
    if (this.elsewhere === undefined) {
      const known = new Set<ts.Node>([...this.all()].flatMap(([fn, at]) => this.scan(fn, at).at));
      for (const { fn } of this.a.triggerRegistrations) if (fn) for (const n of this.scan(fn, 0).at) known.add(n);
      this.elsewhere = [...this.a.spelled(INNER)].some((n) => !known.has(n) && !inType(n) && ((ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) || (ts.isBindingElement(n.parent) && (n.parent.propertyName ?? n.parent.name) === n)));
    }
    return this.elsewhere;
  }
  /** Such helpers, and which parameter has the `ctx`. */
  all(): ReadonlyMap<FnNode, number> {
    this.readers ??= this.find();
    return this.readers;
  }
  /** Such helpers of a file, whose `ctx` is typed `TriggerCtx`, and where each names it. */
  readersIn(sf: ts.SourceFile): Array<{ param: ts.ParameterDeclaration; index: number; at: readonly Name[]; said: readonly Said[] }> {
    return [...this.all()].flatMap(([fn, at]) => (fn.getSourceFile() === sf ? [{ param: paramsOf(fn)[at]!, index: at, at: this.scan(fn, at).at, said: this.saidBy(this.scan(fn, at)) }] : []));
  }
  // ------------------------------------------------------------------------------------ the helpers with the `ctx`

  /** Why one that reads it is not followed. */
  private readonly why = new Map<FnNode, ts.Node>();
  /** Every function that is given the `ctx` of `fn` whole, itself or by another. */
  private reached(fn: FnNode, at: number): Array<{ fn: FnNode; at: number }> {
    const out: Array<{ fn: FnNode; at: number }> = [];
    const seen = new Set<FnNode>([fn]);
    const next = [...this.scan(fn, at).gives];
    for (let g = next.pop(); g; g = next.pop()) {
      if (seen.has(g.fn)) continue;
      seen.add(g.fn);
      out.push(g);
      next.push(...this.scan(g.fn, g.at).gives);
    }
    return out;
  }
  private namesIt(fn: FnNode, at: number): boolean {
    return [{ fn, at }, ...this.reached(fn, at)].some((g) => {
      const s = this.scan(g.fn, g.at);
      return s.at.length > 0 || !!s.lost || this.asksIt(g.fn, g.at);
    });
  }
  /** Whether its type says that the `ctx` it is given has one: Ember's has none. */
  private asksIt(fn: FnNode, at: number): boolean {
    const { checker } = this.a;
    const p = checker.getPropertyOfType(checker.getTypeAtLocation(paramsOf(fn)[at]!), INNER);
    return !!p && !(p.flags & ts.SymbolFlags.Optional);
  }
  /** Whether the type of its parameter can be `TriggerCtx`: it is said there, and by nothing else. */
  private isTyped(fn: FnNode, at: number): boolean {
    return paramsOf(fn)[at]!.type ? !isTypedBy(this.a, fn) : !this.asksIt(fn, at);
  }
  private find(): Map<FnNode, number> {
    const { a } = this;
    const triggers = new Set(a.triggerRegistrations.flatMap((r) => (r.fn ? [r.fn] : [])));
    const good = new Map<FnNode, number>();
    for (const t of triggers) for (const g of this.reached(t, 0)) if (this.namesIt(g.fn, g.at)) good.set(g.fn, g.at);
    if (!good.size) return good;
    const drop = (fn: FnNode, why: ts.Node): void => {
      good.delete(fn);
      // (Where it is itself all that is known, the place is what names it besides its calls.)
      this.why.set(fn, why === fn ? (a.references.of(fn).find((r) => !ts.isImportSpecifier(r.parent) && !isCalled(r))?.parent ?? fn) : why);
    };
    for (const [fn, at] of [...good]) {
      const s = this.scan(fn, at);
      const p = paramsOf(fn)[at]!;
      const bad = s.lost ?? s.open ?? s.typed ?? useInTests(a, fn) ?? (this.isTyped(fn, at) ? undefined : p);
      if (bad) drop(fn, bad);
    }
    // Every call gives it a trigger's `ctx`: a handler's has no `innerDb`. And what it gives its own to is followed too.
    const isCtx = (e: ts.Expression | undefined): boolean => {
      const x = e && skipOuter(e);
      const d = x && ts.isIdentifier(x) ? a.declOf(x) : undefined;
      if (!d || !ts.isParameter(d) || !isFnNode(d.parent)) return false;
      const i = paramsOf(d.parent).indexOf(d);
      return triggers.has(d.parent) ? i === 0 : good.get(d.parent) === i;
    };
    for (let was = -1; was !== good.size; ) {
      was = good.size;
      for (const [fn, at] of [...good]) {
        const calls = a.callsOf(fn);
        const other = calls?.find((c) => !isCtx(c.arguments[at]));
        const lost = this.scan(fn, at).gives.find((g) => this.namesIt(g.fn, g.at) && good.get(g.fn) !== g.at);
        const bad = calls ? (other ?? (lost && (this.why.get(lost.fn) ?? lost.fn))) : fn;
        if (bad) drop(fn, bad);
      }
    }
    return good;
  }

  // -------------------------------------------------------------------------------------------------- one function

  /** What a function does with the `ctx` that is its parameter `at`. */
  private scan(fn: FnNode, at: number): Scan {
    let own = this.scans.get(fn);
    if (!own) this.scans.set(fn, (own = new Map()));
    let s = own.get(at);
    if (!s) own.set(at, (s = this.read(fn, at)));
    return s;
  }
  private read(fn: FnNode, at: number): Scan {
    const { a } = this;
    const out: Scan = { at: [], said: [], tables: new Set(), handed: [], gives: [] };
    const p = paramsOf(fn)[at];
    if (!p) return out;
    const isTrigger = a.triggerRegistrations.some((r) => r.fn === fn);
    const follow = new Follow(a, out, p, isTrigger ? paramsOf(fn)[1] : undefined, isTrigger ? DB_READS : HANDED_READS);
    const pattern = (name: ts.ObjectBindingPattern): void => {
      for (const x of name.elements) {
        const field = x.propertyName ?? x.name;
        if (x.dotDotDotToken || keyOf(field as ts.PropertyName) === undefined) out.open ??= x;
        else if (keyOf(field as ts.PropertyName) === INNER) {
          if (x.initializer || !(ts.isIdentifier(field) || ts.isStringLiteral(field))) out.lost ??= x;
          else out.at.push(field), follow.name(x.name, x);
        }
      }
    };
    const uses = ts.isIdentifier(p.name) ? a.references.of(p) : [];
    if (ts.isObjectBindingPattern(p.name)) pattern(p.name);
    else if (a.reassigned(p)) out.lost = p;
    for (const r of uses) {
      if (r === p.name) continue;
      const x = outer(r) as ts.Expression;
      const up = x.parent;
      if (ts.isPropertyAccessExpression(up) && up.expression === x) {
        if (up.name.text !== INNER) continue;
        if (up.questionDotToken || !ts.isIdentifier(up.name)) out.lost ??= up;
        else out.at.push(up.name), out.said.push(...this.cast(x)), follow.db(up);
      } else if (ts.isElementAccessExpression(up) && up.expression === x && ts.isStringLiteralLike(up.argumentExpression)) {
        if (up.argumentExpression.text === INNER) out.lost ??= up;
      } else if (isConst(up) && up.initializer === x && ts.isObjectBindingPattern(up.name)) {
        const was = out.at.length;
        pattern(up.name);
        if (out.at.length > was) out.said.push(...this.cast(x), ...(up.type ? [{ from: up.type }] : []));
      } else {
        const to = givenTo(a, x);
        // (`both(ctx, ctx)`: which of the two is which is not followed.)
        if (to && out.gives.some((g) => g.fn === to.fn && g.at !== to.at)) out.open ??= up;
        if (to) out.gives.push({ ...to, arg: x });
        else out.open ??= ts.isObjectLiteralElement(up) ? up.parent : up;
      }
    }
    // (`const c = ctx; c.innerDb`: any other place that says its name.)
    const known = new Set<ts.Node>(out.at);
    // `typeof ctx.innerDb`, in a type.
    const types = (n: ts.Node): void => {
      const x = ts.isTypeQueryNode(n) ? n.exprName : ts.isQualifiedName(n) ? n.left : undefined;
      if (x && ts.isIdentifier(x) && a.declOf(x) === p) {
        if (ts.isQualifiedName(n) && n.right.text === INNER) out.at.push(n.right);
        // (`c: typeof ctx`, of a function that is given it: it has the type that `ctx` has.)
        else if (ts.isTypeQueryNode(n) && !ts.isParameter(n.parent)) out.typed ??= n;
      }
      ts.forEachChild(n, types);
    };
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return types(n);
      if (out.lost) return;
      if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === INNER && !known.has(n)) {
        const s = ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) ? (ts.isShorthandPropertyAssignment(n.parent) ? a.checker.getShorthandAssignmentValueSymbol(n.parent) : a.symbolOf(n)) : undefined;
        // (A name of the function's own: what it holds is asked where it is declared. The name of a member: what is put there is.)
        const isName = !!s?.valueDeclaration && (ts.isBindingElement(s.valueDeclaration) || ts.isVariableDeclaration(s.valueDeclaration) || ts.isParameter(s.valueDeclaration));
        if (!isName && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) out.lost = n;
      }
      ts.forEachChild(n, visit);
    };
    visit(fn);
    return out;
  }
}

/** The function of the app that is given `x` as an argument, one that is read whole. */
function givenTo(a: Analysis, x: ts.Node): { fn: FnNode; at: number } | undefined {
  const call = x.parent;
  const at = ts.isCallExpression(call) && !call.questionDotToken ? call.arguments.indexOf(x as ts.Expression) : -1;
  if (at < 0 || (call as ts.CallExpression).arguments.slice(0, at).some(ts.isSpreadElement)) return undefined;
  const fn = readFn(a, (call as ts.CallExpression).expression);
  const p = paramsOf(fn)[at];
  return !fn || !p || p.dotDotDotToken || p.initializer || usesArguments(fn) ? undefined : { fn, at };
}

/** Follows the database: by its names, as an argument, and as a member of an object that is an argument. */
class Follow {
  private readonly a: Analysis;
  private readonly out: Scan;
  /** The `ctx` it is of, and what a trigger is given beside it: the change. */
  private readonly ctx: ts.ParameterDeclaration;
  private readonly change: ts.ParameterDeclaration | undefined;
  private readonly reads: ReadonlySet<string>;
  /** The parameters that are followed, with the member of an object that has it. */
  private readonly taken = new Map<ts.ParameterDeclaration, Set<string>>();
  constructor(a: Analysis, out: Scan, ctx: ts.ParameterDeclaration, change: ts.ParameterDeclaration | undefined, reads: ReadonlySet<string>) {
    this.a = a;
    this.out = out;
    this.ctx = ctx;
    this.change = change;
    this.reads = reads;
  }
  private lose(n: ts.Node): void {
    this.out.lost ??= n;
  }

  /** One use of it. `reads`: what may be read by it there. */
  db(e: ts.Expression, reads = this.reads): void {
    const x = outer(e);
    const up = x.parent;
    if (ts.isPropertyAccessExpression(up) && up.expression === x) {
      const name = up.name.text;
      const call = outer(up).parent;
      if (up.questionDotToken) return this.lose(up);
      if (!WRITES.has(name) || !ts.isCallExpression(call) || call.expression !== outer(up)) return reads.has(name) ? undefined : this.lose(up);
      for (const t of dbTables(this.a.checker, name, call.arguments) ?? [undefined]) this.out.tables.add(t);
      return;
    }
    if (isConst(up) && up.initializer === x) return this.name(up.name, up, reads);
    if ((ts.isPropertyAssignment(up) && up.initializer === x) || ts.isShorthandPropertyAssignment(up)) return this.member(up);
    const to = givenTo(this.a, x);
    if (!to) return this.lose(up);
    const p = paramsOf(to.fn)[to.at]!;
    if (this.isNew(p, "")) this.name(p.name, p, HANDED_READS);
  }
  /** A name that holds it: a constant, or a parameter. */
  name(name: ts.BindingName, d: ts.Node, reads = this.reads): void {
    if (!ts.isIdentifier(name)) return this.lose(name);
    for (const r of this.a.references.of(d)) if (r !== name) this.db(r, reads);
  }
  private isNew(p: ts.ParameterDeclaration, key: string): boolean {
    const keys = this.taken.get(p) ?? new Set();
    this.taken.set(p, keys);
    return !keys.has(key) && !!keys.add(key);
  }

  /** `note({ db: ctx.innerDb, scheduler: ctx.scheduler, id })`, or the object in a constant that is only given on. */
  private member(m: Member): void {
    const o = m.parent;
    const key = keyOf(m.name);
    if (key === undefined || !o.properties.every((x) => x === m || (keyOf(x.name) !== undefined && keyOf(x.name) !== key && this.isOther(x)))) return this.lose(m);
    const x = outer(o);
    const d = x.parent;
    if (isConst(d) && d.initializer === x && ts.isIdentifier(d.name)) {
      this.out.handed.push(m);
      for (const r of this.a.references.of(d)) if (r !== d.name) this.held(r, key, false);
      return;
    }
    if (this.object(x, key)) this.out.handed.push(m);
  }
  /**
   * What is beside it: of the trigger's `ctx`, of the change, or a value that is no function. (`c.put()` has the object as its
   * `this`. And one with an `innerDb` of its own is a `ctx`, which has none in Ember.)
   */
  private isOther(p: ts.ObjectLiteralElementLike): boolean {
    const v = ts.isPropertyAssignment(p) ? skipOuter(p.initializer) : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
    if (!v) return false;
    const of = (e: ts.Expression): ts.Node | undefined => {
      const x = skipOuter(e);
      const s = ts.isIdentifier(x) ? (ts.isShorthandPropertyAssignment(x.parent) ? this.a.checker.getShorthandAssignmentValueSymbol(x.parent) : this.a.symbolOf(x)) : undefined;
      return s?.valueDeclaration;
    };
    if (ts.isPropertyAccessExpression(v) && !v.questionDotToken && of(v.expression) === this.ctx) return true;
    let root: ts.Expression = v;
    while (ts.isPropertyAccessExpression(root)) root = skipOuter(root.expression);
    if (this.change && of(root) === this.change) return true;
    const t = this.a.checker.getTypeAtLocation(v);
    return !isCallable(this.a, t) && !this.a.checker.getPropertyOfType(t, INNER);
  }
  /** An object that has it as its member `key`, given to a function: what that one does with it. */
  private object(x: ts.Node, key: string): boolean {
    const to = givenTo(this.a, x);
    if (!to) return this.lose(x.parent), false;
    const p = paramsOf(to.fn)[to.at]!;
    if (!this.isNew(p, key)) return true;
    if (ts.isObjectBindingPattern(p.name)) this.pattern(p.name, key);
    else if (ts.isIdentifier(p.name)) {
      for (const r of this.a.references.of(p)) if (r !== p.name) this.held(r, key, true);
    } else this.lose(p);
    return true;
  }
  /** One use of a name of such an object: a parameter, or the constant that it is written in, which is no `ctx` to what converts it. */
  private held(r: ts.Expression, key: string, isGiven: boolean): void {
    const x = outer(r);
    const up = x.parent;
    if (ts.isPropertyAccessExpression(up) && up.expression === x) {
      if (up.name.text !== key) return isAssigned(up) || ts.isDeleteExpression(outer(up).parent) || isCalled(up) ? this.lose(outer(up).parent) : undefined;
      return up.questionDotToken || !isGiven ? this.lose(up) : this.db(up, HANDED_READS);
    }
    if (isGiven && isConst(up) && up.initializer === x && ts.isObjectBindingPattern(up.name)) return this.pattern(up.name, key);
    this.object(x, key);
  }
  private pattern(name: ts.ObjectBindingPattern, key: string): void {
    for (const x of name.elements) {
      const field = keyOf((x.propertyName ?? x.name) as ts.PropertyName);
      if (x.dotDotDotToken || field === undefined || (field === key && x.initializer)) this.lose(x);
      else if (field === key) this.name(x.name, x, HANDED_READS);
    }
  }
}
