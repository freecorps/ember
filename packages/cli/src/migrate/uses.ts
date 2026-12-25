// Whether every use of a function is known (`ember migrate convex`, #722). A call that only makes functions, `const own = stamped(desk)`,
// starts nothing: they run where they are called, and that is asked there. It is so only where each use of such a function is one of
// these:
//
// - it is called, or read in a way that runs nothing (`typeof own`);
// - the function around it gives it back, by itself or in an object literal: what the call of that gives is followed in the same way;
// - it is the value of a `const`, or of a member of an object that a `const` has from a literal, and each use of the `const` is one of these;
// - it is given to a function of the app, and each use of the parameter is one of these. What that function gives back of it is followed at each
//   call, and is found once.
//
// A member that the same literal gives another value, `by` of `{ ctx, by: "a" }`, is not it.
//
// Anything else may call it, at any time: `signal.onabort = f`, `rows.set(id, f)`, a `toString` of an object that is put in a text.
// There is no list of what does. A use that is not in this file is one that is not known.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, LOGICAL, outerOf, paramsOf, skipOuter, usesArguments } from "./analyze.ts";

/** The functions that a function made and gives back. */
export interface Given {
  /** Also as what a call of what it gives gives: `() => insert`. */
  readonly isDeep: boolean;
  /** The members of objects that they are under. `ANY`: any. */
  readonly names: ReadonlySet<string>;
}
type Gives = "it" | "deep" | undefined;
/** What the uses are asked for. */
interface Asked {
  /** The function that asks: what it gives back is followed by who calls it. */
  readonly home: ts.Node | undefined;
  /** Whether `home` gives it back, and whether that is by a call of what it gives. */
  readonly out: { gives: Gives };
  /** What a call of it gives is asked for too: `() => insert`. */
  readonly isDeep: boolean;
  /** It is an accessor, which a read runs. */
  readonly isAccessor: boolean;
  /** One of the list of a `Promise.all`: what comes of the list is there when all of it is done. */
  readonly item: ts.Node | undefined;
  /** The members that it is under, by all that is seen until now. Another member has it not, where that is a text by its type. */
  readonly names: Set<string>;
  /** Those that were passed over by that. Where it is under one of them after all, it is asked again. */
  readonly others: Set<string>;
  /** The object literal that has it was written with these members too, and what they have is not it: `by`, of `{ ctx, by: "a" }`. */
  readonly beside: ReadonlySet<string>;
  /** What was asked, each by `beside`: of a parameter, what its function gives back of it. `null`: it is being asked. */
  readonly seen: Map<ts.Node, Map<string, Gives | null>>;
}
const ANY = "*";
const NONE: ReadonlySet<string> = new Set();
export const allGiven = (all: ReadonlyArray<Given | undefined>): Given | undefined => {
  const some = all.filter((x) => x !== undefined);
  return some.length ? { isDeep: some.some((x) => x.isDeep), names: new Set(some.flatMap((x) => [...x.names])) } : undefined;
};
interface Calls {
  /** The functions of the app that a call runs. Undefined: not all of them are found. */
  targetsOf(x: ts.CallExpression): readonly FnNode[] | undefined;
  isProxy(e: ts.Expression): boolean;
}
/** The members that every object, list or function has: `own.valueOf()` gives `own`, and `own.bind(box)` another of it. */
const COMMON = new Set([Object.prototype, Function.prototype, Array.prototype].flatMap((p) => Object.getOwnPropertyNames(p)));
const SAME = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
const VALUE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
const isMember = (n: ts.Node): n is ts.PropertyAccessExpression | ts.ElementAccessExpression => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
const isConst = (d: ts.Node): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
const nameOf = (n: ts.PropertyName | ts.BindingName): string | undefined => (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) ? n.text : undefined);
/** The function whose code `n` is in: its body, or a value that a parameter has where it is given none. */
function functionAround(n: ts.Node): ts.Node | undefined {
  let p = n.parent;
  while (p && !ts.isFunctionLike(p) && !ts.isClassLike(p)) p = p.parent;
  return p;
}

export class Uses {
  private readonly a: Analysis;
  private readonly calls: Calls;

  constructor(a: Analysis, calls: Calls) {
    this.a = a;
    this.calls = calls;
  }
  /**
   * What the function around `x` gives back of it, where each use of `x` is known: of a function that is written there, or of a call
   * that gives some which it made (`given`). Undefined: something else may call one. `item`: `Asked`.
   */
  of(x: ts.Node, given?: Given, item?: ts.Node): { readonly gives?: Given } | undefined {
    const names = new Set(given?.names);
    for (;;) {
      const w: Asked = { home: functionAround(x), out: { gives: undefined }, isDeep: !!given?.isDeep, isAccessor: ts.isAccessor(x), item, names, others: new Set(), beside: NONE, seen: new Map() };
      if (!this.isKnown(x, w)) return undefined;
      // (`put(own.by); own.by = f;`)
      if ([...w.others].some((y) => names.has(y) || names.has(ANY))) continue;
      return w.out.gives ? { gives: { isDeep: w.out.gives === "deep", names } } : {};
    }
  }
  /** Whether `d` was asked before, or is now. */
  private wasAsked(d: ts.Node, w: Asked): boolean {
    const of = w.seen.get(d) ?? w.seen.set(d, new Map()).get(d)!;
    const by = [...w.beside].sort().join();
    return of.has(by) || !of.set(by, null);
  }

  /** Whether what has the function `n`, or the value `n` with one in it, is known to do no more with it than call it. */
  private isKnown(n: ts.Node, w: Asked): boolean {
    /** Of what is taken out of it, or made of it. */
    const next: Asked = w.beside.size ? { ...w, beside: NONE } : w;
    if (ts.isFunctionDeclaration(n)) return this.areKnown(n, w);
    if (ts.isFunctionExpression(n) && n.name && !this.areKnown(n, w)) return false;
    // (`{ go() { ... } }`)
    if (ts.isMethodDeclaration(n) || ts.isAccessor(n)) return this.isIn(n, w);
    if (!ts.isExpression(n)) return false;
    if (this.isOther(n, w)) return true;
    const x = outerOf(n) as ts.Expression;
    const p = x.parent;
    if (x === w.item) return true;
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) return this.isGivenBack(x, w);
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p) || ts.isTypeOfExpression(p)) return true;
    if (ts.isPrefixUnaryExpression(p)) return p.operator === ts.SyntaxKind.ExclamationToken;
    if (ts.isIfStatement(p)) return true;
    if (ts.isConditionalExpression(p)) return p.condition === x || this.isKnown(p, w);
    if (ts.isAwaitExpression(p)) return this.isKnown(p, w);
    if (ts.isBinaryExpression(p)) {
      if (SAME.has(p.operatorToken.kind)) return true;
      if (LOGICAL.has(p.operatorToken.kind)) return this.isKnown(p, w);
      return p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === x && this.isPutInOwn(p.left, next) && this.isKnown(p, w);
    }
    if ((ts.isPropertyAssignment(p) && p.initializer === x) || ts.isShorthandPropertyAssignment(p) || (ts.isSpreadAssignment(p) && !w.isAccessor)) return this.isIn(p, w);
    if (ts.isVariableDeclaration(p) && p.initializer === x) return isConst(p) && this.isNamed(p, w);
    if (isMember(p) && p.expression === x) {
      // (`own.name = "a"`: another value is put there, and `own` goes nowhere.)
      const to = outerOf(p);
      if (ts.isBinaryExpression(to.parent) && to.parent.left === to && to.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return this.isOwnName(p);
      if (ts.isPropertyAccessExpression(p) && w.beside.has(p.name.text)) return true;
      return !w.isAccessor && this.isOwnName(p) && this.isKnown(p, next);
    }
    if (ts.isCallExpression(p)) return p.expression === x ? !w.isDeep || this.isKnown(p, next) : this.isGivenTo(p, x, w);
    // (`new Proxy(own, { ... })` is another name of it.)
    return ts.isNewExpression(p) && p.arguments?.[0] === x && this.calls.isProxy(p.expression) && this.isKnown(p, next);
  }
  /** Whether `e` is another member than it is under, `own.name` or `own.size()`, and a text, a number or nothing by its type. */
  private isOther(e: ts.Expression, w: Asked): boolean {
    const x = ts.isCallExpression(e) ? skipOuter(e.expression) : e;
    return ts.isPropertyAccessExpression(x) && this.isBeside(x.name.text, e, w);
  }
  private isBeside(name: string, n: ts.Node, w: Asked): boolean {
    const is = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(is) : t.isIntersection() ? t.types.some(is) : !!(t.flags & VALUE));
    return !w.names.has(name) && !w.names.has(ANY) && is(this.a.checker.getTypeAtLocation(n)) && !!w.others.add(name);
  }
  /** Of what an object literal has: the literal, where its members are named, none is what `await` calls, and each `this` in it is known as well. */
  private isIn(m: ts.Node, asked: Asked): boolean {
    const o = m.parent;
    if (!ts.isObjectLiteralExpression(o)) return false;
    const w: Asked = { ...asked, beside: besideOf(o, m) };
    const isOwn = (y: ts.Node): boolean => (y.kind === ts.SyntaxKind.ThisKeyword ? this.isKnown(y, w) : y.kind !== ts.SyntaxKind.SuperKeyword && !ts.forEachChild(y, (z) => !isOwn(z) || undefined));
    if (!ts.isSpreadAssignment(m)) w.names.add(nameOf((m as ts.PropertyAssignment).name) ?? ANY);
    if (this.wasAsked(o, w)) return true;
    return !o.properties.some((y) => y.name && ts.isIdentifier(y.name) && y.name.text === "then") && isOwn(o) && this.isKnown(o, w);
  }
  /** `const own = ...`, or `const { insert } = ...`. */
  private isNamed(d: ts.VariableDeclaration | ts.ParameterDeclaration, w: Asked): boolean {
    if (ts.isIdentifier(d.name)) return this.areKnown(d, w);
    const next: Asked = { ...w, beside: NONE };
    return ts.isObjectBindingPattern(d.name) && !w.isAccessor && d.name.elements.every((b) => !b.dotDotDotToken && !b.initializer && ts.isIdentifier(b.name) && (w.beside.has(nameOf(b.propertyName ?? b.name) ?? ANY) || this.isBeside(nameOf(b.propertyName ?? b.name) ?? ANY, b.name, w) || this.areKnown(b, next)));
  }
  /** Each use of what `d` declares. */
  private areKnown(d: ts.FunctionDeclaration | ts.FunctionExpression | ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement, w: Asked): boolean {
    // (Of a module's own, those of other modules are not all looked for.)
    if (!ts.isParameter(d) && !functionAround(d)) return false;
    if (!ts.isParameter(d) && this.wasAsked(d, w)) return true; // (a parameter: `isGivenTo`)
    return this.a.references.of(d).every((r) => ts.isTypeQueryNode(r.parent) || this.isKnown(r, w));
  }
  /** The function around `x` gives it back. */
  private isGivenBack(x: ts.Expression, w: Asked): boolean {
    const f = functionAround(x);
    if (f === w.home) return (w.out.gives = w.isDeep ? "deep" : (w.out.gives ?? "it")), true;
    if (!f || !isFnNode(f) || isAsync(f) || f.asteriskToken) return false;
    // (`new Proxy(db, { get: () => insert })`: a read of it gives what `get` does.)
    const o = ts.isMethodDeclaration(f) ? f.parent : ts.isPropertyAssignment(f.parent) ? f.parent.parent : undefined;
    const name = ts.isMethodDeclaration(f) ? f.name : ts.isPropertyAssignment(f.parent) ? f.parent.name : undefined;
    const by = o && ts.isObjectLiteralExpression(o) ? outerOf(o).parent : undefined;
    if (by && ts.isNewExpression(by) && this.calls.isProxy(by.expression) && by.arguments?.[1] && skipOuter(by.arguments[1]) === o) return !!name && ts.isIdentifier(name) && name.text === "get" && !!w.names.add(ANY) && this.isKnown(by, { ...w, beside: NONE });
    return this.isKnown(f, deepOf(w));
  }
  /** `x` is an argument of the call `c`, of a function of the app. */
  private isGivenTo(c: ts.CallExpression, x: ts.Expression, w: Asked): boolean {
    const i = c.arguments.indexOf(x);
    const fs = c.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : this.calls.targetsOf(c);
    if (!fs?.length) return false;
    let gives: Gives;
    for (const f of fs) {
      const d = paramsOf(f)[i];
      if (!d || d.dotDotDotToken || !f.body || f.asteriskToken || usesArguments(f)) return false;
      const own: Asked = { ...w, home: f, out: { gives: undefined } };
      const by = [...w.beside].sort().join();
      if (!this.wasAsked(d, w)) {
        if (!this.isNamed(d, own)) return false;
        w.seen.get(d)!.set(by, own.out.gives);
      }
      // (One that is being asked calls itself: it may give it back by any way that is not read yet.)
      const its = w.seen.get(d)!.get(by) === null ? "deep" : w.seen.get(d)!.get(by)!;
      gives = its === "deep" ? its : (gives ?? its);
    }
    return !gives || this.isKnown(c, gives === "deep" ? deepOf(w) : { ...w, beside: NONE });
  }
  /** `hooks.note = f`, of `const hooks = {}`: `hooks` is asked for each use of it. */
  private isPutInOwn(to: ts.Expression, w: Asked): boolean {
    const x = skipOuter(to);
    if (!isMember(x) || !this.isOwnName(x)) return false;
    w.names.add(ts.isPropertyAccessExpression(x) ? x.name.text : ANY);
    const on = skipOuter(x.expression);
    const d = ts.isIdentifier(on) ? this.a.declOf(on) : undefined;
    const init = d && isConst(d) && d.initializer ? skipOuter(d.initializer) : undefined;
    return !!init && (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)) && this.isNamed(d as ts.VariableDeclaration, w);
  }
  /** Whether the member `x` has a name that is known, and that not every object has. */
  private isOwnName(x: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean {
    if (ts.isPropertyAccessExpression(x)) return !COMMON.has(x.name.text) && x.name.text !== "then";
    const t = this.a.checker.getTypeAtLocation(x.argumentExpression);
    return (t.isUnion() ? t.types : [t]).every((y) => (y.isStringLiteral() ? !COMMON.has(y.value) && y.value !== "then" : !!(y.flags & ts.TypeFlags.NumberLike)));
  }
}
/** The same, asked for what a call of it gives. */
const deepOf = (w: Asked): Asked => ({ ...w, isDeep: true, beside: NONE, seen: w.isDeep ? w.seen : new Map() });
/** The members that the literal `o` has beside `m`, where nothing after them there may be another of the same name. */
function besideOf(o: ts.ObjectLiteralExpression, m: ts.Node): ReadonlySet<string> {
  const out = new Set<string>();
  for (const y of o.properties) {
    const name = y.name && nameOf(y.name);
    if (name === undefined) out.clear();
    else if (y !== m) out.add(name);
  }
  if (!ts.isSpreadAssignment(m)) out.delete(nameOf((m as ts.PropertyAssignment).name) ?? ANY);
  return out;
}
