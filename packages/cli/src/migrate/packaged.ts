// What the app gives to a package (`ember migrate convex`, trigger-writes.ts).
//
// A package knows none of the app's names, so it does not ask for the `ctx.touched` that a builder kept. The app may, after it: what the package
// hands back (`box(ctx).value`), or gives to a function of the app that it was given (`run({ ctx, fn })`), is the same `ctx`.
// So a call that is given such a `ctx` is only let through when
//
// - its declared return type, as the package wrote it, is plain data, promises of that or `void`;
// - the parameter that gets it asks for a `ctx` by its members (`{ runMutation: … }`): one that takes any object may tell what is in
//   it (`keys(ctx)`, `has(ctx, name)`); nor does it ask for what a builder kept, by its name or by any;
// - all else that it is given is safe (`isSafe`);
// - what it is called on is the package's own: its module, or what it made;
// - and that is so of every call of that package in the app, and no value of the package goes where this does not see it (`reached`).
//
// What is safe is told by the value, never by its type: a type is a lower bound (a `{ name: string }` may have a callback too, through
// a parameter, a return type, a type parameter, a subclass or a cast). So it is a primitive, or a literal that is seen whole. Everything else is a no.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, writeOf, type Analysis } from "./analyze.ts";
import { Blind, hasPlainOnly } from "./blind.ts";
import { isOwn, isTest } from "./references.ts";

const isGenerated = (d: ts.Node): boolean => /\/_generated\//.test(d.getSourceFile().fileName);
/** (TypeScript's own library is in there too: `Object.keys(ctx)` is no package's.) */
const isPackaged = (a: Analysis, d: ts.Node): boolean => /\/node_modules\//.test(d.getSourceFile().fileName) && !isGenerated(d) && !a.program.isSourceFileDefaultLibrary(d.getSourceFile());
/** What Convex gives every `ctx` of a mutation. */
const MEMBERS = ["db", "runQuery", "runMutation", "auth", "scheduler", "storage"];
const PRIMITIVE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined;
const DEEP = 8;

type Member = ts.PropertyAccessExpression | ts.ElementAccessExpression;
const isMember = (n: ts.Node): n is Member => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
type Call = ts.CallExpression | ts.NewExpression;
const isCallOrNew = (n: ts.Node): n is Call => ts.isCallExpression(n) || ts.isNewExpression(n);
/** What an argument, or an element, is. */
const inner = (e: ts.Expression): ts.Expression => skipOuter(ts.isSpreadElement(e) ? e.expression : e);
const isConst = (d: ts.Node): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
const isWritten = (n: ts.Node): boolean => writeOf(n as ts.Expression) !== undefined || ts.isDeleteExpression(n.parent);

/**
 * Whether a type names no function: `{ __tableName: "books" }`. (Not `any`, a type parameter or a method: `Object.assign("lend", { onHit: fn })` is a
 * `string & { onHit: … }`, and an object when it runs.)
 */
function hasNoFunction(a: Analysis, t: ts.Type, depth = 0): boolean {
  if (t.flags & (PRIMITIVE | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Void | ts.TypeFlags.Never)) return true;
  if (depth > DEEP) return false;
  if (t.isUnionOrIntersection()) return t.types.every((x) => hasNoFunction(a, x, depth + 1));
  if (!(t.flags & ts.TypeFlags.Object) || t.getCallSignatures().length || t.getConstructSignatures().length) return false;
  return [...t.getProperties().map((p) => a.checker.getTypeOfSymbol(p)), ...a.checker.getIndexInfosOfType(t).map((i) => i.type)].every((x) => hasNoFunction(a, x, depth + 1));
}
/** Whether a type is a primitive with a brand on it. */
const isBranded = (a: Analysis, t: ts.IntersectionType): boolean => t.types.some((x) => isPrimitive(a, x)) && t.types.every((x) => isPrimitive(a, x) || hasNoFunction(a, x));
/** Whether a value of the type is a text, a number, a `boolean`, `null` or `undefined`. (A branded id is: `string & { __tableName: "books" }`.) */
function isPrimitive(a: Analysis, t: ts.Type): boolean {
  if (t.isUnion()) return t.types.every((x) => isPrimitive(a, x));
  if (t.isIntersection()) return isBranded(a, t);
  if (t.flags & ts.TypeFlags.TypeParameter) {
    const of = a.checker.getBaseConstraintOfType(t);
    return !!of && of !== t && isPrimitive(a, of);
  }
  return !!(t.flags & PRIMITIVE);
}
/** Whether a package declares that nothing but data comes from it: no function, nothing that may hold one, or a `ctx`. */
function isDataType(a: Analysis, t: ts.Type, seen: ReadonlySet<ts.Type> = new Set()): boolean {
  const { checker } = a;
  if (t.flags & (PRIMITIVE | ts.TypeFlags.Void | ts.TypeFlags.Never) || seen.has(t)) return true;
  if (seen.size > DEEP) return false;
  const within = new Set(seen).add(t);
  const all = (xs: readonly ts.Type[]) => xs.every((x) => isDataType(a, x, within));
  if (t.isUnion()) return all(t.types);
  if (t.isIntersection()) return isBranded(a, t) || all(t.types);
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

/** The types of the objects in a value: its own, and those of its members and elements. */
function objectsIn(a: Analysis, t: ts.Type, to: Set<ts.Type> = new Set(), depth = 0): Set<ts.Type> {
  const { checker } = a;
  if (depth > DEEP || to.has(t)) return to;
  const into = (x: ts.Type) => void objectsIn(a, x, to, depth + 1);
  if (t.isUnion()) t.types.forEach(into);
  if (t.isUnion() || isPrimitive(a, t) || t.getCallSignatures().length) return to;
  // (`T`: it may be any.)
  to.add(t);
  // (Of the language's own, such as `PromiseLike<Item>` and `Map<string, Item>`, by what they are of. `Record<string, Item>` is no type of its own: by its members.)
  const isLanguage = !!t.symbol && !!(t.symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class)) && !!t.symbol.declarations?.some((d) => a.program.isSourceFileDefaultLibrary(d.getSourceFile()));
  if (checker.isArrayType(t) || checker.isTupleType(t) || isLanguage) (t as ts.TypeReference).target && checker.getTypeArguments(t as ts.TypeReference).forEach(into);
  else [...t.getProperties().map((p) => checker.getTypeOfSymbol(p)), ...checker.getIndexInfosOfType(t).map((i) => i.type)].forEach(into);
  return to;
}

/** The path of a `ctx` that an expression stands for, also by the name of a `{ ctx }`. */
export const ctxPathOf = (a: Analysis, e: ts.Expression): readonly string[] | undefined => (ts.isShorthandPropertyAssignment(e.parent) ? a.roots.get(a.symbolOf(e.parent)!) : a.ctxPath(e));

/** What an expression has of the `ctx` that is followed: it is it, or holds it. */
export type Kept = (e: ts.Expression) => "ctx" | "inside" | undefined;

export class Packaged {
  private readonly a: Analysis;
  /** The names of what the builders keep. */
  private readonly keys: ReadonlySet<string>;
  private readonly blind: Blind;
  constructor(a: Analysis, keys: ReadonlySet<string>) {
    this.a = a;
    this.keys = keys;
    this.blind = new Blind(a, keys, (d) => this.isUntouched(d));
  }
  /** Whether a call that is given a `ctx` only takes it, and answers data. */
  onlyTakes(n: ts.CallExpression, kept: Kept): boolean {
    const d = Packaged.calledBy(this.a, n);
    if (!d || !this.answersData(n) || !this.takesOnly(n, packageOf(d), kept)) return false;
    const callee = skipOuter(n.expression);
    return (ts.isIdentifier(callee) || this.isOf(callee, packageOf(d))) && !this.reached.has(packageOf(d)) && !this.reached.has(ANY);
  }
  /** What a package declares of what a call calls. */
  private static calledBy(a: Analysis, n: Call): ts.Declaration | undefined {
    const callee = skipOuter(n.expression);
    const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
    return d && isPackaged(a, d) ? d : undefined;
  }
  static isCall(a: Analysis, n: ts.Node): boolean {
    return ts.isCallExpression(n) && !!Packaged.calledBy(a, n);
  }
  /** By what the package declares: what a type parameter stands for here may be the `ctx`. */
  private answersData(n: ts.CallExpression): boolean {
    const d = this.a.checker.getResolvedSignature(n)?.declaration;
    if (!d || ts.isJSDocSignature(d) || !d.type || !isPackaged(this.a, d)) return false;
    return isDataType(this.a, this.a.checker.getTypeFromTypeNode(d.type));
  }
  /** Whether a call of a package is given a `ctx`, by a parameter that says so, and what is safe. */
  private takesOnly(n: Call, by: string, kept: Kept): boolean {
    return this.asksForCtx(n, kept) && !!n.arguments?.every((x) => this.isSafe(x, by, (e) => kept(e) === "ctx"));
  }

  /** Whether each parameter that gets the `ctx`, or an object with it, says so. */
  private asksForCtx(n: Call, kept: Kept): boolean {
    const { checker } = this.a;
    const args = n.arguments ?? [];
    const d = checker.getResolvedSignature(n)?.declaration;
    // (Nor for what a builder kept, by its name or by any.)
    const mayAsk = (t: ts.Type): boolean => (t.isUnionOrIntersection() ? t.types.some(mayAsk) : checker.getIndexInfosOfType(t).length > 0 || checker.getPropertiesOfType(t).some((p) => this.keys.has(p.name)));
    const names = (t: ts.Type | undefined): boolean => {
      const of = t && (checker.getBaseConstraintOfType(t) ?? t);
      return !!of && !(of.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && !mayAsk(of) && checker.getPropertiesOfType(of).some((p) => MEMBERS.includes(p.name));
    };
    return args.every((x, i) => {
      const e = skipOuter(x);
      const p = d && !ts.isJSDocSignature(d) ? d.parameters[i] : undefined;
      const t = p?.type && !p.dotDotDotToken && !args.slice(0, i).some(ts.isSpreadElement) ? checker.getTypeFromTypeNode(p.type) : undefined;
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

  // ------------------------------------------------------------------------------------------------- what is safe

  /**
   * Whether a value has no function of the app, now or later, that could tell a `ctx` from data. It is
   *
   * - a primitive, by its type;
   * - a literal, with safe values in it: an object without accessors, a list, one of two, or a function that is `blind`;
   * - a `const` of such a literal, or a function of the app that is `blind`, that nothing else touches (`isUntouched`);
   * - what Convex generates (`components.limiter`, `internal.books.lend`);
   * - what the package `by`, that gets it, made itself, and nothing else touches: its calls are judged one by one (`reached`);
   * - the `ctx` that is followed.
   *
   * Not so: any call of the app's or of another package's, any instance, any parameter, any `let`, a member that is no primitive.
   */
  isSafe(e: ts.Expression, by?: string, isCtx: (e: ts.Expression) => boolean = () => false, depth = 0): boolean {
    const x = inner(e);
    const to = (y: ts.Expression) => this.isSafe(y, by, isCtx, depth + 1);
    if (depth > DEEP) return false;
    if (isCtx(x) || (!ts.isSpreadElement(e) && this.isPrimitive(e))) return true;
    if (isFnNode(x)) return this.blind.is(x);
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => (ts.isSpreadAssignment(p) ? to(p.expression) : ts.isPropertyAssignment(p) ? to(p.initializer) : ts.isShorthandPropertyAssignment(p) ? to(p.name) : ts.isMethodDeclaration(p) && this.blind.is(p)));
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => ts.isOmittedExpression(y) || to(y));
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    let root = x;
    while (isMember(root)) root = skipOuter(root.expression);
    const d = ts.isIdentifier(root) ? this.a.declOf(root) : undefined;
    if (d && isGenerated(d)) return !this.reached.has(GENERATED);
    if (by !== undefined && this.isOf(x, by)) return true;
    if (x !== root || !d || !isOwn(d.getSourceFile())) return false;
    if (ts.isFunctionDeclaration(d)) return this.blind.is(d) && this.isUntouched(d, by);
    return isConst(d) && !!d.initializer && ts.isIdentifier(d.name) && to(d.initializer) && this.isUntouched(d, by);
  }
  /** (Of a cast, by both types: `fn as unknown as string` is none.) */
  private isPrimitive(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const of = this.a.checker.getTypeAtLocation(x);
    return isPrimitive(this.a, this.a.checker.getTypeAtLocation(e)) && (x === e || !!(of.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) || isPrimitive(this.a, of));
  }
  /**
   * Whether nothing puts more into what `d` names than its literal has: each use of it reads a primitive of it (`LIMITS.rate`), calls it when it
   * is a function, or gives it to the package `by`, also in another such literal. Not so an assignment to a member, `Object.assign(d, …)`,
   * `Object.defineProperty(d, …)`, a function of the app, another package, another name, a list or a `return`: there it may get one.
   */
  private isUntouched(d: ts.Declaration, by?: string): boolean {
    return !this.a.references.exposed(d) && this.a.references.of(d).every((r) => this.isOnlyRead(r, (call) => by !== undefined && this.packageCalled(call) === by));
  }
  /** One use of it. `gets`: a call that may have it. */
  isOnlyRead(r: ts.Identifier, gets: (call: Call) => boolean, depth = 0): boolean {
    let at = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
    if (isWritten(at)) return false;
    // (`PLACE[book.kind]`, where the key is `any`.)
    const init = ts.isElementAccessExpression(at.parent) && at.parent.expression === at && ts.isIdentifier(at) ? this.a.constInit(at) : undefined;
    if (init && !isWritten(outerOf(at.parent)) && hasPlainOnly(this.a, skipOuter(init))) return true;
    for (let first = true; ; first = false) {
      const p = at.parent;
      if (!first && this.isPrimitive(at as ts.Expression)) return true;
      if (!isMember(p) || p.expression !== at) return (first && ts.isCallExpression(p) && p.expression === at) || ts.isExportAssignment(p) || (depth < DEEP && this.isGivenTo(at, gets, depth));
      at = outerOf(p);
      if (isWritten(at)) return false;
    }
  }
  /** Whether it is an argument of such a call, also in a literal, or in a `const` of one that goes nowhere else. */
  private isGivenTo(n: ts.Node, gets: (call: Call) => boolean, depth: number): boolean {
    let at = outerOf(n);
    for (;;) {
      const p = at.parent;
      if (isCallOrNew(p)) return p.expression !== at && gets(p);
      if (isConst(p) && p.initializer === at && ts.isIdentifier(p.name)) return !this.a.references.exposed(p) && this.a.references.of(p).every((r) => this.isOnlyRead(r, gets, depth + 1));
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p)) at = outerOf(p.parent);
      else if (ts.isArrayLiteralExpression(p)) at = outerOf(p);
      else if (ts.isSpreadElement(p) || (ts.isConditionalExpression(p) && p.condition !== at)) at = ts.isSpreadElement(p) ? p : outerOf(p);
      else return false;
    }
  }

  // ------------------------------------------------------------------------------------------------- what a package has

  /** Whether a name is a function, or a class, of a package that is no call there: `hooks.forEach(onHit)`. (A tag of JSX is one.) */
  isValue(n: ts.Identifier): boolean {
    const p = n.parent;
    if ((p as ts.NamedDeclaration).name === n || ts.isTypeNode(p) || ts.isTypeQueryNode(p) || ts.isImportClause(p) || ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isExportAssignment(p) || ts.isJsxOpeningLikeElement(p) || ts.isJsxClosingElement(p)) return false;
    const x = outerOf(n).parent;
    if ((isCallOrNew(x) || isMember(x)) && x.expression === outerOf(n)) return false;
    const d = this.a.declOf(n);
    return !!d && isPackaged(this.a, d) && (ts.isFunctionLike(d) || ts.isClassLike(d) || (ts.isVariableDeclaration(d) && this.a.checker.getTypeAtLocation(n).getCallSignatures().length > 0));
  }

  /** The package that a call calls: by what is declared, or by what made what it is called on. */
  private packageCalled(n: Call): string | undefined {
    const d = Packaged.calledBy(this.a, n);
    return d ? packageOf(d) : this.rootOf(n.expression);
  }
  /** The package that the first name of `x.y().z` is of, or that made it. */
  private rootOf(e: ts.Expression, depth = 0): string | undefined {
    let x = skipOuter(e);
    while (isMember(x) || isCallOrNew(x) || ts.isAwaitExpression(x)) x = skipOuter(x.expression);
    let d: ts.Node | undefined = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (!d || depth > DEEP) return undefined;
    if (isPackaged(this.a, d)) return packageOf(d);
    while (ts.isBindingElement(d) || ts.isObjectBindingPattern(d) || ts.isArrayBindingPattern(d)) d = d.parent;
    return isConst(d) && d.initializer ? this.rootOf(d.initializer, depth + 1) : undefined;
  }
  /** Whether an expression is the package's own, and nothing of the app touches it. */
  private isOf(e: ts.Expression, by: string): boolean {
    if (this.rootOf(e) !== by) return false;
    let x = skipOuter(e);
    while (isMember(x) || isCallOrNew(x) || ts.isAwaitExpression(x)) x = skipOuter(x.expression);
    const d = this.a.declOf(x)!;
    return isPackaged(this.a, d) || this.isKept(d, by);
  }

  private readonly keeps = new Map<string, boolean>();
  /** Whether each use of a name of the app that has a value of a package is one that `goes` lets through. */
  private isKept(d: ts.Declaration, by: string, from?: Call): boolean {
    const at = (n: ts.Node) => `${n.getSourceFile().fileName}:${n.pos}:${n.end}`;
    const key = `${at(d)}|${by}|${from ? at(from) : ""}`;
    const hit = this.keeps.get(key);
    if (hit !== undefined) return hit;
    this.keeps.set(key, true);
    const out = !this.a.references.exposed(d) && this.a.references.of(d).every((r) => this.goes(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r, by, from));
    this.keeps.set(key, out);
    return out;
  }
  /**
   * Whether a value of a package goes only where it can be seen: a method is called on it with what is safe, a primitive is read of it, it gets a
   * `const` name, it is given to the package itself or to Convex (`app.use(limiter)`, `defineSchema({ ...tables })`). What a call answers (`from`),
   * declared as plain data, may go anywhere, unless it is given back to the package or may be an object that the app gave (`mayGiveBack`): nothing is
   * ever put on it. Not so: a function of the package that is used as a value
   * (`hooks.forEach(onHit)`), an instance in an object, a field, a parameter or another package, and a class that is extended.
   */
  private goes(e: ts.Node, by: string, from?: Call): boolean {
    const x = outerOf(e) as ts.Expression;
    const p = x.parent;
    if (isWritten(x)) return false;
    if (isMember(p) && p.expression === x) return this.goes(p, by, from);
    if (isCallOrNew(p) && p.expression === x) return this.isFedSafe(p, by) && this.goes(p, by, p);
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p) || (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) || (ts.isIfStatement(p) && p.expression === x)) return true;
    if (this.isPrimitive(x)) return true;
    if (ts.isAwaitExpression(p)) return this.goes(p, by, from);
    if (ts.isExportAssignment(p)) return ts.isIdentifier(x) || this.isKept(p, by, from);
    if (ts.isVariableDeclaration(p) && p.initializer === x) {
      const names = (n: ts.BindingName, d: ts.Declaration): ts.Declaration[] => (ts.isIdentifier(n) ? [d] : n.elements.flatMap((y) => (ts.isOmittedExpression(y) ? [] : names(y.name, y))));
      return isConst(p) && names(p.name, p).every((d) => this.isKept(d, by, from));
    }
    const type = this.a.checker.getTypeAtLocation(x);
    // (Its own type too: what the package's own promise is of is only seen once it is awaited.)
    if (from && isDataType(this.a, type) && !this.mayGiveBack(from, by) && !this.isGiven(type, by)) return true;
    return this.isHandedTo(x, by);
  }
  /**
   * Whether what a call answers may be an object that the package holds, and that the app may put a function on later: `wrap(o)`, `box({ inner: o }).value`,
   * `last()`. A call that is not given the `ctx` may always answer one, and one with an argument that has a name of the app's in it: the package may have put more
   * on it, so its type need not be that of what it was given. Of a call that only takes the `ctx` and what is written in place (`limiter.limit(ctx, "lend")`), the
   * answer is one when something that the app gave has its type: a type may only say that it is one.
   */
  private mayGiveBack(n: Call, by: string): boolean {
    let out = this.gives.get(n);
    if (out === undefined) {
      out = !n.arguments?.some((x) => ctxPathOf(this.a, skipOuter(x))?.length === 1) || n.arguments.some((x) => this.hasNamed(x));
      out ||= this.isGiven(this.a.checker.getTypeAtLocation(n), by);
      this.gives.set(n, out);
    }
    return out;
  }
  private readonly gives = new Map<Call, boolean>();
  /** Whether something that the app gave the package has the type, or one in it. */
  private isGiven(t: ts.Type, by: string): boolean {
    return [...objectsIn(this.a, t)].some((to) => [...this.givenTo(by)].some((of) => this.a.checker.isTypeAssignableTo(of, to)));
  }
  /** Whether an argument is, or has at any depth, a value that the app has another name for: neither a primitive nor the `ctx`. */
  private hasNamed(e: ts.Expression, depth = 0): boolean {
    const x = inner(e);
    const to = (y: ts.Expression) => this.hasNamed(y, depth + 1);
    if (depth > DEEP) return true;
    if (ctxPathOf(this.a, x)?.length === 1 || (!ts.isSpreadElement(e) && this.isPrimitive(e))) return false;
    if (isFnNode(x)) return this.hasCaptured(x);
    if (ts.isObjectLiteralExpression(x)) return x.properties.some((p) => (ts.isSpreadAssignment(p) ? to(p.expression) : ts.isPropertyAssignment(p) ? to(p.initializer) : ts.isShorthandPropertyAssignment(p) ? to(p.name) : this.hasCaptured(p)));
    if (ts.isArrayLiteralExpression(x)) return x.elements.some((y) => !ts.isOmittedExpression(y) && to(y));
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) || to(x.whenFalse);
    return !this.isGenerated(x);
  }
  /** `components.limiter`, `internal.books.lend`. */
  private isGenerated(e: ts.Expression): boolean {
    let root = e;
    while (isMember(root)) root = skipOuter(root.expression);
    const d = ts.isIdentifier(root) ? this.a.declOf(root) : undefined;
    return !!d && isGenerated(d);
  }
  /** Whether a function names something from outside it that is no primitive: it may answer that. */
  private hasCaptured(fn: ts.Node): boolean {
    let hit = false;
    const visit = (n: ts.Node): void => {
      if (hit || ts.isTypeNode(n)) return;
      if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) {
        const d = this.a.declOf(n);
        hit = !!d && isOwn(d.getSourceFile()) && !(d.getSourceFile() === fn.getSourceFile() && fn.pos <= d.pos && d.end <= fn.end) && !this.isPrimitive(n);
      }
      ts.forEachChild(n, visit);
    };
    visit(fn);
    return hit;
  }
  private readonly given = new Map<string, Set<ts.Type>>();
  /** The types of the objects that the app gives to a package, in any call of it. */
  private givenTo(by: string): ReadonlySet<ts.Type> {
    if (!this.given.size) {
      this.given.set("", new Set());
      const add = (e: ts.Expression, to: Set<ts.Type>, depth = 0): void => {
        const x = inner(e);
        if (depth > DEEP || ctxPathOf(this.a, x) || this.isGenerated(x)) return;
        // (A callback gives what it answers.)
        if (isFnNode(x)) return this.a.returnsOf(x).forEach((y) => y && add(y, to, depth + 1));
        const type = this.a.checker.getTypeAtLocation(x);
        if (ts.isObjectLiteralExpression(x)) {
          to.add(type);
          for (const p of x.properties) if (!ts.isMethodDeclaration(p) && !ts.isAccessor(p)) add(ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : p.expression, to, depth + 1);
        } else if (ts.isArrayLiteralExpression(x)) {
          to.add(type);
          for (const y of x.elements) if (!ts.isOmittedExpression(y)) add(y, to, depth + 1);
        } else objectsIn(this.a, type, to);
      };
      const visit = (n: ts.Node): void => {
        const of = isCallOrNew(n) && n.arguments?.length ? this.packageCalled(n) : undefined;
        if (of) {
          const to = this.given.get(of) ?? new Set();
          this.given.set(of, to);
          for (const x of (n as Call).arguments!) add(x, to);
        }
        ts.forEachChild(n, visit);
      };
      this.a.eachFile(visit, (sf) => isOwn(sf) && !isGenerated(sf) && !isTest(this.a.program, sf));
    }
    return this.given.get(by) ?? this.given.get("")!;
  }
  /** (Convex's own functions run none in a mutation that is built here: a definition is no value of a package.) */
  private isHandedTo(n: ts.Node, by: string): boolean {
    let at = outerOf(n);
    for (;;) {
      const p = at.parent;
      if (isCallOrNew(p)) {
        const to = p.expression !== at ? this.packageCalled(p) : undefined;
        return to !== undefined && (to === by || to === "convex");
      }
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p)) at = outerOf(p.parent);
      else if (ts.isArrayLiteralExpression(p)) at = outerOf(p);
      else if (ts.isSpreadElement(p)) at = p;
      else return false;
    }
  }
  /** Whether all that a call of the package is given is safe, or a `ctx`. (What a builder put on that one, `onlyTakes` asks where it matters.) */
  private isFedSafe(n: Call, by: string): boolean {
    const isCtx = (e: ts.Expression) => ctxPathOf(this.a, e)?.length === 1;
    const kept = (e: ts.Expression, depth = 0): ReturnType<Kept> => {
      const x = skipOuter(e);
      if (isCtx(x)) return "ctx";
      const has = (y: ts.Expression) => depth < DEEP && !!kept(y, depth + 1);
      return ts.isObjectLiteralExpression(x) && x.properties.some((q) => (ts.isPropertyAssignment(q) ? has(q.initializer) : ts.isShorthandPropertyAssignment(q) ? has(q.name) : ts.isSpreadAssignment(q) && has(q.expression))) ? "inside" : undefined;
    };
    return !n.arguments?.length || this.takesOnly(n, by, kept);
  }

  private found: Set<string> | undefined;
  /** The packages that may have a function of the app, from any call or use of them in any file; `GENERATED`: something is put on what Convex generates. */
  private get reached(): ReadonlySet<string> {
    if (this.found) return this.found;
    const out = (this.found = new Set<string>());
    const { checker } = this.a;
    const isTop = (d: ts.Node): boolean => ts.isSourceFile(d) || ts.isSourceFile(d.parent) || ts.isModuleBlock(d.parent) || (ts.isVariableDeclaration(d) && !ts.isForOfStatement(d.parent.parent));
    /** All that a module exports, by the packages it is of. */
    const whole = (m: ts.Symbol | undefined): void => {
      const sf = m?.valueDeclaration;
      if (!m || !sf) return;
      if (isPackaged(this.a, sf)) return void out.add(packageOf(sf));
      if (isGenerated(sf)) return;
      for (const s of checker.getExportsOfModule(m)) {
        const d = (s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s).declarations?.[0];
        if (d && isPackaged(this.a, d)) out.add(packageOf(d));
      }
    };
    const visit = (n: ts.Node): void => {
      if ((ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) || ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return;
      if (isCallOrNew(n)) {
        // (`Object.assign("lend", o)`: an object, by the type of a text with a brand.)
        const [first] = n.arguments ?? [];
        if (first && /^Object\.assign$/.test(n.expression.getText()) && this.isPrimitive(first)) out.add(ANY);
        const d = Packaged.calledBy(this.a, n);
        // (Also on what this knows only by its type: `(limiter: Limiter) => limiter.on(fn)`.)
        if (d && !this.isFedSafe(n, packageOf(d))) out.add(packageOf(d));
        const [spec] = n.arguments ?? [];
        if (spec && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) {
          if (ts.isStringLiteralLike(spec)) whole(checker.getSymbolAtLocation(spec));
          else out.add(ANY);
        }
      }
      if (ts.isIdentifier(n) && (n.parent as ts.NamedDeclaration).name !== n && !(ts.isBindingElement(n.parent) && n.parent.propertyName === n)) {
        const d = this.a.declOf(n);
        if (d && isPackaged(this.a, d) && !this.goes(n, packageOf(d))) out.add(packageOf(d));
        // `import * as all from "./barrel"`
        else if (d && ts.isSourceFile(d) && !(ts.isPropertyAccessExpression(outerOf(n).parent) && (outerOf(n).parent as Member).expression === outerOf(n))) whole(checker.getSymbolAtLocation(d));
      } else if (ts.isPropertyAccessExpression(n) || ts.isShorthandPropertyAssignment(n)) {
        // `all.onHit`, `{ onHit }`
        const d = this.a.declOf(n.name);
        if (d && isPackaged(this.a, d) && isTop(d) && !this.goes(ts.isPropertyAccessExpression(n) ? n : n.name, packageOf(d))) out.add(packageOf(d));
      }
      // `components.limiter.hook = fn`, `Object.assign(internal, …)`
      if (ts.isIdentifier(n)) {
        const d = this.a.declOf(n);
        let at = outerOf(n);
        while (isMember(at.parent) && at.parent.expression === at && !isWritten(at)) at = outerOf(at.parent);
        if (d && isGenerated(d) && (isWritten(at) || (ts.isCallExpression(at.parent) && at.parent.arguments[0] === at && /^(Object|Reflect)\./.test(at.parent.expression.getText())))) out.add(GENERATED);
      }
      ts.forEachChild(n, visit);
    };
    this.a.eachFile(visit, (sf) => isOwn(sf) && !isGenerated(sf) && !isTest(this.a.program, sf));
    return out;
  }
}
const GENERATED = "_generated";
/** `import(path)`, `Object.assign("lend", o)`: it may be any. */
const ANY = "*";
/**
 * `@acme/limits`, of a file in it. (The files of convex-helpers keep nothing of each other: what `customMutation` is given does not
 * come to `rateLimit`.)
 */
const packageOf = (d: ts.Node): string => {
  const [, name = "", file = ""] = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)(.*)/.exec(d.getSourceFile().fileName) ?? [];
  return name === "convex-helpers" ? name + file : name;
};
