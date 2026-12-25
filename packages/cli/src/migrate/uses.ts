// Whether every use of a function is known (`ember migrate convex`, #722). A call that only makes functions, `const own = stamped(desk)`,
// starts nothing: they run where they are called, and that is asked there. It is so only where each use of such a function is one of
// these:
//
// - it is called, or read in a way that runs nothing (`typeof own`);
// - the function around it gives it back, by itself or in an object literal: what the call of that gives is followed in the same way;
// - it is the value of a `const`, or of a member of an object literal that is plain, and each use of the object is one of these;
// - it is given to a function of the app, and each use of the parameter is one of these. What that function gives back of it is followed at each
//   call, and is found once.
//
// A member that the same literal gives another value, `by` of `{ ctx, by: "a" }`, is not it.
//
// A literal is plain where nobody else gets at what it has: each name in it is known, none is `then`, it has no accessor, and each other
// member is no function by its type, or one that is found and has no `this`, or one of Convex's. (`this` in a function that is written in
// the literal is a use of it.) It stays so: what is put in it later is asked for the same. One form of `Proxy` counts as such an object:
// `new Proxy(ctx.db, { get(target, k) { if (k === "insert") return insert; ... } })`.
//
// Anything else may call it, at any time: `signal.onabort = f`, `rows.set(id, f)`, a `toString` of an object that is put in a text.
// There is no list of what does. A use that is not in this file is one that is not known.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, LOGICAL, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";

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
  /** Whether `home` gives it back, and whether that is by a call of what it gives. `seen`: what was asked for this, and not for another parameter. */
  readonly out: { gives: Gives; readonly seen: Map<ts.Node, Set<string>> };
  /** What a call of it gives is asked for too: `() => insert`. */
  readonly isDeep: boolean;
  /** One of the list of a `Promise.all`: what comes of the list is there when all of it is done. */
  readonly item: ts.Node | undefined;
  /** The members that it is under, by all that is seen until now. Another member has it not, where that is a text by its type. */
  readonly names: Set<string>;
  /** Those that were passed over by that. Where it is under one of them after all, it is asked again. */
  readonly others: Set<string>;
  /** The object literal that has it was written with these members too, and what they have is not it: `by`, of `{ ctx, by: "a" }`. */
  readonly beside: ReadonlySet<string>;
  /** The parameters that were asked (`keyOf`), and what the function of each gives back of it. `null`: it is being asked. */
  readonly given: Map<ts.Node, Map<string, Gives | null>>;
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
  /** The functions of the app that the value `e` may be, or that `...e` gives an object. Undefined: there may be another. */
  membersOf(e: ts.Expression, isSpread: boolean): readonly ts.Node[] | undefined;
}
/** The members that every object, list or function has: `own.valueOf()` gives `own`, and `own.bind(box)` another of it. */
const COMMON = new Set([Object.prototype, Function.prototype, Array.prototype].flatMap((p) => Object.getOwnPropertyNames(p)));
const SAME = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
const VALUE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
const LOGIC_PUT = new Set([ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken]);
const isMember = (n: ts.Node): n is ts.PropertyAccessExpression | ts.ElementAccessExpression => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
const isConst = (d: ts.Node): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
const isThis = (n: ts.Node): boolean => n.kind === ts.SyntaxKind.ThisKeyword || n.kind === ts.SyntaxKind.SuperKeyword || !!ts.forEachChild(n, (x) => isThis(x) || undefined);
/** What a name says to every object, or to `await`. */
const isTaken = (name: string): boolean => COMMON.has(name) || name === "then";
const nameOf = (n: ts.PropertyName | ts.BindingName): string | undefined => (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) ? n.text : undefined);
/** `x ??= f`, `[x] = [f]`: something is put there that is not looked at. (`x += 1`, `x++`: a text or a number.) */
function isPutTo(x: ts.Expression): boolean {
  const at = outerOf(x) as ts.Expression;
  const by = at.parent;
  return writeOf(at) !== undefined && !(ts.isBinaryExpression(by) && by.left === at && !LOGIC_PUT.has(by.operatorToken.kind)) && !ts.isPrefixUnaryExpression(by) && !ts.isPostfixUnaryExpression(by);
}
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
      const w: Asked = { home: functionAround(x), out: { gives: undefined, seen: new Map() }, isDeep: !!given?.isDeep, item, names, others: new Set(), beside: NONE, given: new Map() };
      if (!this.isKnown(x, w)) return undefined;
      // (`put(own.by); own.by = f;`)
      if ([...w.others].some((y) => names.has(y) || names.has(ANY))) continue;
      return w.out.gives ? { gives: { isDeep: w.out.gives === "deep", names } } : {};
    }
  }
  /** Whether `d` was asked before for the same, or is now. */
  private wasAsked(d: ts.Node, w: Asked): boolean {
    const of = w.out.seen.get(d) ?? w.out.seen.set(d, new Set()).get(d)!;
    return of.has(keyOf(w)) || !of.add(keyOf(w));
  }

  /** Whether what has the function `n`, or the value `n` with one in it, is known to do no more with it than call it. */
  private isKnown(n: ts.Node, w: Asked): boolean {
    /** Of what is taken out of it, or made of it. */
    const next: Asked = w.beside.size ? { ...w, beside: NONE } : w;
    // (Its `this` is any object that has it. Of one that is written in a literal: `isPlain`.)
    if (ts.isFunctionDeclaration(n)) return !isThis(n) && this.areKnown(n, w);
    if (ts.isFunctionExpression(n) && ((n.name && !this.areKnown(n, w)) || (isThis(n) && !ts.isPropertyAssignment(outerOf(n).parent)))) return false;
    // (`{ go() { ... } }`)
    if (ts.isMethodDeclaration(n)) return this.isIn(n, w);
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
    if ((ts.isPropertyAssignment(p) && p.initializer === x) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p)) return this.isIn(p, w);
    if (ts.isVariableDeclaration(p) && p.initializer === x) return isConst(p) && this.isNamed(p, w);
    if (isMember(p) && p.expression === x) {
      // (`own.name = "a"`: another value is put there, and `own` goes nowhere but to a function that has a `this`.)
      const to = outerOf(p);
      if (ts.isBinaryExpression(to.parent) && to.parent.left === to && to.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return this.isOwnName(p) && this.calls.membersOf(to.parent.right, false)?.some(isThis) === false;
      if (ts.isPropertyAccessExpression(p) && w.beside.has(p.name.text)) return true;
      // (`(own as any).put()`: a name that no type of it has may be one that has a `this`.)
      const isNamed = !ts.isPropertyAccessExpression(p) || w.names.has(p.name.text) || !!this.a.symbolOf(p.name);
      // (`own.put()`, of a type that a caller gave: what runs has `own` for its `this`.)
      const fs = ts.isCallExpression(to.parent) && to.parent.expression === to ? this.calls.targetsOf(to.parent) : undefined;
      return isNamed && this.isOwnName(p) && !fs?.some((f) => isThis(f) && !this.wasAsked(f, next) && !this.isThisKnown(f, next)) && this.isKnown(p, next);
    }
    return ts.isCallExpression(p) && (p.expression === x ? !w.isDeep || this.isKnown(p, next) : this.isGivenTo(p, x, w));
  }
  /** Whether `e` is another member than it is under, `own.name` or `own.size()`, and a text, a number or nothing by its type. */
  private isOther(e: ts.Expression, w: Asked): boolean {
    const x = ts.isCallExpression(e) ? skipOuter(e.expression) : e;
    return ts.isPropertyAccessExpression(x) && !isPutTo(x) && this.isBeside(x.name.text, e, w);
  }
  private isBeside(name: string, n: ts.Node, w: Asked): boolean {
    const is = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(is) : t.isIntersection() ? t.types.some(is) : !!(t.flags & VALUE));
    return !w.names.has(name) && !w.names.has(ANY) && is(this.a.checker.getTypeAtLocation(n)) && !!w.others.add(name);
  }
  /** Of what an object literal has: the literal, where it is plain. */
  private isIn(m: ts.Node, asked: Asked): boolean {
    const o = m.parent;
    if (!ts.isObjectLiteralExpression(o)) return false;
    const w: Asked = { ...asked, beside: besideOf(o, m) };
    if (!ts.isSpreadAssignment(m)) w.names.add(nameOf((m as ts.PropertyAssignment).name) ?? ANY);
    return this.wasAsked(o, w) || (this.isPlain(o, w, m) && this.isKnown(o, w));
  }
  /** Whether each `this` in `n` is known, where it is what is asked for. */
  private isThisKnown(n: ts.Node, w: Asked): boolean {
    return n.kind === ts.SyntaxKind.ThisKeyword ? this.isKnown(n, w) : n.kind !== ts.SyntaxKind.SuperKeyword && !ts.forEachChild(n, (y) => !this.isThisKnown(y, w) || undefined);
  }
  /** Whether nobody but who has the literal `o` gets at what is in it (see above). `m`: the member that has what is asked for. */
  private isPlain(o: ts.ObjectLiteralExpression, w: Asked, m?: ts.Node): boolean {
    return this.isThisKnown(o, w) && o.properties.every((y) => {
      const name = y.name && nameOf(y.name);
      if (ts.isAccessor(y) || (!ts.isSpreadAssignment(y) && (name === undefined || name === "then" || name === "__proto__"))) return false;
      if (ts.isMethodDeclaration(y) || (ts.isPropertyAssignment(y) && isFnNode(skipOuter(y.initializer)))) return true;
      const fs = this.calls.membersOf(ts.isPropertyAssignment(y) ? y.initializer : ts.isSpreadAssignment(y) ? y.expression : y.name, ts.isSpreadAssignment(y));
      return fs ? !fs.some(isThis) : y === m;
    });
  }
  /** `const own = ...`, or `const { insert } = ...`. */
  private isNamed(d: ts.VariableDeclaration | ts.ParameterDeclaration, w: Asked): boolean {
    if (ts.isIdentifier(d.name)) return this.areKnown(d, w);
    const next: Asked = { ...w, beside: NONE };
    return ts.isObjectBindingPattern(d.name) && d.name.elements.every((b) => !b.dotDotDotToken && !b.initializer && ts.isIdentifier(b.name) && (w.beside.has(nameOf(b.propertyName ?? b.name) ?? ANY) || this.isBeside(nameOf(b.propertyName ?? b.name) ?? ANY, b.name, w) || this.areKnown(b, next)));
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
    // (A getter, a constructor, an iterator: what has what they give is not followed.)
    if (!f || !isFnNode(f) || f.asteriskToken) return false;
    const m = ts.isMethodDeclaration(f) ? f : outerOf(f).parent;
    const by = (ts.isMethodDeclaration(m) || ts.isPropertyAssignment(m)) && ts.isObjectLiteralExpression(m.parent) ? outerOf(m.parent).parent : undefined;
    if (by && ts.isNewExpression(by) && this.calls.isProxy(by.expression)) return this.isTrap(f, m as ts.MethodDeclaration | ts.PropertyAssignment, by, x, w) && this.isKnown(by, { ...w, beside: NONE });
    if (f === w.home) return (w.out.gives = w.isDeep ? "deep" : (w.out.gives ?? "it")), true;
    return !isAsync(f) && this.isKnown(f, deepOf(w));
  }
  /**
   * `x` is what the trap `f`, the member `m` of the handler of the `Proxy` `by`, gives for one name, `if (k === "insert") return insert;`,
   * and for the others what the target has, which is Convex's, or plain. The `Proxy` that `f` is given is only handed on:
   * `Reflect.get(target, k, receiver)`.
   */
  private isTrap(f: FnNode, m: ts.MethodDeclaration | ts.PropertyAssignment, by: ts.NewExpression, x: ts.Expression, w: Asked): boolean {
    const [target, k, receiver] = f.parameters;
    const [on, handler] = by.arguments ?? [];
    if (!on || !handler || skipOuter(handler) !== m.parent || (m.parent as ts.ObjectLiteralExpression).properties.length !== 1 || nameOf(m.name) !== "get" || isThis(f) || usesArguments(f) || f.parameters.some((d) => !ts.isIdentifier(d.name) || !!d.dotDotDotToken)) return false;
    const isOf = (e: ts.Expression | undefined, d: ts.ParameterDeclaration | undefined): boolean => !!e && !!d && ts.isIdentifier(skipOuter(e)) && this.a.declOf(skipOuter(e)) === d;
    const isRead = (e: ts.Expression): boolean => ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.getText() === "Reflect.get" && isOf(e.arguments[0], target) && isOf(e.arguments[1], k);
    /** `Reflect.get(target, k)`, a `const` of it, and that with the target for its `this`. */
    const isTargets = (e: ts.Expression): boolean => {
      const y = skipOuter(e);
      if (ts.isConditionalExpression(y)) return isTargets(y.whenTrue) && isTargets(y.whenFalse);
      if (ts.isCallExpression(y) && ts.isPropertyAccessExpression(y.expression) && y.expression.name.text === "bind") return y.arguments.length === 1 && isOf(y.arguments[0], target) && isTargets(y.expression.expression);
      const init = ts.isIdentifier(y) ? this.a.constInit(y) : undefined;
      return isRead(init ? skipOuter(init) : y);
    };
    /** The name that `e` is given for, in an `if` of its own. */
    const nameFor = (e: ts.Expression): string | undefined => {
      let at: ts.Node = e.parent;
      while (ts.isBlock(at.parent)) at = at.parent;
      const is = ts.isIfStatement(at.parent) && at.parent.thenStatement === at ? skipOuter(at.parent.expression) : undefined;
      return is && ts.isBinaryExpression(is) && is.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && isOf(is.left, k) && ts.isStringLiteralLike(is.right) ? is.right.text : undefined;
    };
    const areKnown = (n: ts.Node): boolean => {
      if (isFnNode(n) || ts.isClassLike(n)) return true;
      if (!ts.isReturnStatement(n) || !n.expression) return !ts.forEachChild(n, (y) => !areKnown(y) || undefined);
      return outerOf(x).parent === n || isTargets(n.expression) || this.calls.membersOf(n.expression, false)?.some(isThis) === false;
    };
    const name = nameFor(x);
    if (name === undefined || isTaken(name) || !areKnown(f.body!)) return false;
    if (receiver && !this.a.references.of(receiver).every((r) => ts.isCallExpression(r.parent) && isRead(r.parent) && r.parent.arguments[2] === r)) return false;
    w.names.add(name);
    return this.calls.membersOf(on, true)?.some(isThis) === false;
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
      const its = w.given.get(d) ?? w.given.set(d, new Map()).get(d)!;
      if (!its.has(keyOf(w))) {
        const own: Asked = { ...w, home: f, out: { gives: undefined, seen: new Map() } };
        its.set(keyOf(w), null);
        if (!this.isNamed(d, own)) return false;
        its.set(keyOf(w), own.out.gives);
      }
      // (One that is being asked calls itself: it may give it back by any way that is not read yet.)
      const of = its.get(keyOf(w)) === null ? "deep" : its.get(keyOf(w))!;
      gives = of === "deep" ? of : (gives ?? of);
    }
    return !gives || this.isKnown(c, gives === "deep" ? deepOf(w) : { ...w, beside: NONE });
  }
  /** `hooks.note = f`, of `const hooks = {}`, which is plain: `hooks` is asked for each use of it. */
  private isPutInOwn(to: ts.Expression, w: Asked): boolean {
    const x = skipOuter(to);
    if (!isMember(x) || !this.isOwnName(x)) return false;
    w.names.add(ts.isPropertyAccessExpression(x) ? x.name.text : ANY);
    const on = skipOuter(x.expression);
    const d = ts.isIdentifier(on) ? this.a.declOf(on) : undefined;
    const init = d && isConst(d) && d.initializer ? skipOuter(d.initializer) : undefined;
    return !!init && ts.isObjectLiteralExpression(init) && (this.wasAsked(init, w) || this.isPlain(init, w)) && this.isNamed(d as ts.VariableDeclaration, w);
  }
  /** Whether the member `x` has a name that is known, and that not every object has. */
  private isOwnName(x: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean {
    if (ts.isPropertyAccessExpression(x)) return !isTaken(x.name.text);
    const t = this.a.checker.getTypeAtLocation(x.argumentExpression);
    return (t.isUnion() ? t.types : [t]).every((y) => (y.isStringLiteral() ? !isTaken(y.value) : !!(y.flags & ts.TypeFlags.NumberLike)));
  }
}
/** The same, asked for what a call of it gives. */
const deepOf = (w: Asked): Asked => ({ ...w, isDeep: true, beside: NONE });
/** What the answer for a declaration goes by, but for who asks. */
const keyOf = (w: Asked): string => `${w.isDeep} ${[...w.beside].sort().join()}`;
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
