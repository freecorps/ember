// A `ctx` with what a builder kept, given to a function of a package (`ember migrate convex`, trigger-writes.ts).
//
// A package knows none of the app's names, so it does not ask for `ctx.touched`. The app may, after it: what the package
// hands back (`box(ctx).value`), or gives to a function of the app that it was given (`run({ ctx, fn })`), is the same `ctx`.
// So the call is only let through when
//
// - its declared return type, as the package wrote it, is plain data, promises of that or `void`: no `any`, `unknown`, `object`, type
//   parameter or function at any depth, and no class;
// - the parameter that gets it asks for a `ctx` by its members (`{ runMutation: … }`): one that takes any object may tell what is in
//   it (`keys(ctx)`, `has(ctx, name)`); nor does it ask for what a builder kept, by its name or by any;
// - no object of the app beside the `ctx` may have it afterwards (`fill(ctx, out)`);
// - no function of the app reaches the package by this call: not in its arguments, nor in the constant it is a method of, what
//   made that, or what else is called on it; and the app hands none to that package anywhere, in any position. One that cannot tell a `ctx` from data does not count (blind.ts).
//
// `await limiter.limit(ctx, "lend")` is one. What is not seen here is a no.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, type Analysis } from "./analyze.ts";
import { Blind } from "./blind.ts";

/** (TypeScript's own library is in there too: `Object.keys(ctx)` is no package's.) */
const isPackaged = (a: Analysis, d: ts.Node): boolean => /\/node_modules\//.test(d.getSourceFile().fileName) && !a.program.isSourceFileDefaultLibrary(d.getSourceFile());
/** What Convex gives every `ctx` of a mutation. */
const MEMBERS = ["db", "runQuery", "runMutation", "auth", "scheduler", "storage"];
const PRIMITIVE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Never;
const DEEP = 8;

/** Whether nothing but data can be of a type: no function, nothing that may hold one, or a `ctx`. */
export function isDataType(a: Analysis, t: ts.Type, seen: ReadonlySet<ts.Type> = new Set()): boolean {
  const { checker } = a;
  if (t.flags & PRIMITIVE || seen.has(t)) return true;
  if (seen.size > DEEP) return false;
  const inner = new Set(seen).add(t);
  const all = (xs: readonly ts.Type[]) => xs.every((x) => isDataType(a, x, inner));
  if (t.isUnion()) return all(t.types);
  // (A branded id: `string & { __tableName: "books" }`.)
  if (t.isIntersection()) return t.types.some((x) => x.flags & PRIMITIVE) || all(t.types);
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

/** Whether a type has a function that the app declares in it, and that is not `blind`: `{ note: (by: string) => void }`. */
function hasOwnFn(a: Analysis, t: ts.Type, blind: Blind, depth = 0): boolean {
  if (depth > 3) return true;
  if (t.isUnionOrIntersection()) return t.types.some((x) => hasOwnFn(a, x, blind, depth));
  const isOwn = (s: ts.Symbol | undefined) => !!s?.declarations?.some((d) => !isPackaged(a, d) && !/\/_generated\//.test(d.getSourceFile().fileName) && !a.program.isSourceFileDefaultLibrary(d.getSourceFile()));
  if ([...t.getCallSignatures(), ...t.getConstructSignatures()].some((s) => s.declaration && isOwn(t.symbol) && !(!ts.isJSDocSignature(s.declaration) && blind.is(s.declaration)))) return true;
  return !!(t.flags & ts.TypeFlags.Object) && t.getProperties().some((p) => isOwn(p) && hasOwnFn(a, a.checker.getTypeOfSymbol(p), blind, depth + 1));
}

/** What an expression has of the `ctx` that is followed: it is it, or holds it. */
export type Kept = (e: ts.Expression) => "ctx" | "inside" | undefined;

export class Packaged {
  private readonly a: Analysis;
  /** The names of what the builders keep. */
  private readonly keys: ReadonlySet<string>;
  readonly blind: Blind;
  constructor(a: Analysis, keys: ReadonlySet<string>) {
    this.a = a;
    this.keys = keys;
    this.blind = new Blind(a, keys);
  }
  /** Whether a call that is given a `ctx` only takes it, and answers data. */
  onlyTakes(n: ts.CallExpression, kept: Kept): boolean {
    const isCtx = (e: ts.Expression) => kept(e) === "ctx";
    const callee = skipOuter(n.expression);
    const on = ts.isPropertyAccessExpression(callee) ? skipOuter(callee.expression) : undefined;
    const d = ts.isIdentifier(callee) || on ? this.a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
    if (!d || !isPackaged(this.a, d) || !this.answersData(n) || !this.asksForCtx(n, kept)) return false;
    if (!n.arguments.every((x) => this.isClean(ts.isSpreadElement(x) ? x.expression : x, isCtx) && !this.isMutable(ts.isSpreadElement(x) ? x.expression : x, isCtx))) return false;
    if (on && !(ts.isIdentifier(on) && this.isNamespace(on)) && !(this.isClean(on, isCtx) && this.isOnlyCalled(on))) return false;
    return !this.given().packages.has(packageOf(d));
  }
  /** Whether a node is a call of something that a package declares. */
  static isCall(a: Analysis, n: ts.Node): boolean {
    if (!ts.isCallExpression(n)) return false;
    const callee = skipOuter(n.expression);
    const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
    return !!d && isPackaged(a, d);
  }
  private isNamespace(e: ts.Identifier): boolean {
    return !!this.a.symbolOf(e)?.declarations?.some(ts.isNamespaceImport);
  }
  /** By what the package declares: what a type parameter stands for here may be the `ctx`. */
  private answersData(n: ts.CallExpression): boolean {
    const d = this.a.checker.getResolvedSignature(n)?.declaration;
    if (!d || ts.isJSDocSignature(d) || !d.type || !isPackaged(this.a, d)) return false;
    return isDataType(this.a, this.a.checker.getTypeFromTypeNode(d.type));
  }

  /** Whether each parameter that gets the `ctx`, or an object with it, says so. */
  private asksForCtx(n: ts.CallExpression, kept: Kept): boolean {
    const { checker } = this.a;
    const d = checker.getResolvedSignature(n)?.declaration;
    // (Nor for what a builder kept, by its name or by any.)
    const mayAsk = (t: ts.Type): boolean => (t.isUnionOrIntersection() ? t.types.some(mayAsk) : checker.getIndexInfosOfType(t).length > 0 || checker.getPropertiesOfType(t).some((p) => this.keys.has(p.name)));
    const names = (t: ts.Type | undefined): boolean => {
      const of = t && (checker.getBaseConstraintOfType(t) ?? t);
      return !!of && !(of.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && !mayAsk(of) && checker.getPropertiesOfType(of).some((p) => MEMBERS.includes(p.name));
    };
    return n.arguments.every((x, i) => {
      const e = skipOuter(x);
      const p = d && !ts.isJSDocSignature(d) ? d.parameters[i] : undefined;
      const t = p?.type && !p.dotDotDotToken && !n.arguments.slice(0, i).some(ts.isSpreadElement) ? checker.getTypeFromTypeNode(p.type) : undefined;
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

  /** Whether something beside the `ctx` may have it afterwards: `fill(ctx, out)`. (What is written there, no name has.) */
  private isMutable(e: ts.Expression, isCtx: (e: ts.Expression) => boolean): boolean {
    const x = skipOuter(e);
    const to = (y: ts.Expression) => this.isMutable(y, isCtx);
    if (isCtx(x) || isFnNode(x)) return false;
    if (ts.isObjectLiteralExpression(x)) return x.properties.some((p) => (ts.isSpreadAssignment(p) ? to(p.expression) : ts.isPropertyAssignment(p) ? to(p.initializer) : ts.isShorthandPropertyAssignment(p) && to(p.name)));
    if (ts.isArrayLiteralExpression(x)) return x.elements.some((y) => to(ts.isSpreadElement(y) ? y.expression : y));
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) || to(x.whenFalse);
    let root = x;
    while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = skipOuter(root.expression);
    // (`internal.books.lend`)
    const d = ts.isIdentifier(root) ? this.a.declOf(root) : undefined;
    return !(d && this.isOutside(d)) && x.kind !== ts.SyntaxKind.NullKeyword && !isDataType(this.a, this.a.checker.getTypeAtLocation(x));
  }

  /** Whether an expression brings no function of the app. */
  private isClean(e: ts.Expression, isCtx: (e: ts.Expression) => boolean, depth = 0): boolean {
    const x = skipOuter(e);
    const to = (y: ts.Expression) => this.isClean(y, isCtx, depth + 1);
    if (depth > DEEP) return false;
    if (isCtx(x)) return !hasOwnFn(this.a, this.a.checker.getTypeAtLocation(x), this.blind);
    if (ts.isClassExpression(x)) return false;
    if (isFnNode(x)) return this.blind.is(x);
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => (ts.isSpreadAssignment(p) ? to(p.expression) : ts.isPropertyAssignment(p) ? to(p.initializer) : ts.isShorthandPropertyAssignment(p) ? to(p.name) : ts.isMethodDeclaration(p) && this.blind.is(p)));
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => to(ts.isSpreadElement(y) ? y.expression : y));
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isAwaitExpression(x)) return to(x.expression);
    const data = () => isDataType(this.a, this.a.checker.getTypeAtLocation(x));
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      if (!d) return x.text === "undefined";
      if (this.isOutside(d)) return true;
      if (this.given().names.has(d)) return false;
      if (ts.isFunctionDeclaration(d)) return this.blind.is(d);
      // (What it is declared as may leave out what it holds.)
      const init = ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const ? d.initializer : undefined;
      return init ? to(init) : data();
    }
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return data() || to(x.expression);
    if (ts.isCallExpression(x) || ts.isNewExpression(x)) {
      const callee = skipOuter(x.expression);
      const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? this.a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
      return !!d && this.isOutside(d) ? (x.arguments ?? []).every((y) => to(ts.isSpreadElement(y) ? y.expression : y)) && (!ts.isPropertyAccessExpression(callee) || to(callee.expression)) : data();
    }
    return data();
  }
  /** Of a package, the language, or what Convex generates (`components.rateLimiter`). */
  private isOutside(d: ts.Node): boolean {
    return isPackaged(this.a, d) || /\/_generated\//.test(d.getSourceFile().fileName) || this.a.program.isSourceFileDefaultLibrary(d.getSourceFile());
  }

  /** Whether a constant that holds something of a package is only what methods are called on, and none is given a function. */
  private isOnlyCalled(on: ts.Expression): boolean {
    // (`new Limiter(components.limiter).limit(ctx, "lend")`: nothing else has it.)
    if (ts.isNewExpression(on)) return true;
    const d = ts.isIdentifier(on) ? this.a.declOf(on) : undefined;
    if (!d || !ts.isVariableDeclaration(d) || this.isOutside(d)) return false;
    const { references } = this.a.callers;
    return !references.exposed(d) && references.of(d).every((r) => {
      const at = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      const m = at.parent;
      const call = ts.isPropertyAccessExpression(m) && m.expression === at ? outerOf(m).parent : undefined;
      return !!call && ts.isCallExpression(call) && call.expression === outerOf(m) && !this.isGivenFn(call);
    });
  }
  /** Whether a value may be a function of the app that is not `blind`, or have one. */
  bringsFn(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    const to = (y: ts.Expression) => this.bringsFn(y, depth + 1);
    if (depth > DEEP || ts.isClassExpression(x)) return true;
    if (isFnNode(x)) return !this.blind.is(x);
    if (ts.isObjectLiteralExpression(x)) return x.properties.some((p) => (ts.isSpreadAssignment(p) ? to(p.expression) : ts.isPropertyAssignment(p) ? to(p.initializer) : ts.isShorthandPropertyAssignment(p) ? to(p.name) : !(ts.isMethodDeclaration(p) && this.blind.is(p))));
    if (ts.isArrayLiteralExpression(x)) return x.elements.some(to);
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      if (!d || this.isOutside(d)) return false;
      if (ts.isClassLike(d)) return true;
      if (ts.isFunctionLike(d)) return !this.blind.is(d);
      if (ts.isVariableDeclaration(d) && d.initializer && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const && ts.isIdentifier(d.name)) return to(d.initializer);
      if (ts.isVariableDeclaration(d) && d.initializer && ts.isIdentifier(d.name) && to(d.initializer)) return true;
    }
    const t = this.a.checker.getTypeAtLocation(x);
    return !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) || hasOwnFn(this.a, t, this.blind) || this.mayTake(x);
  }
  /**
   * Whether a value that is not seen here may have a function of the app: `let options: HookOptions`,
   * `Object.freeze(options)`, `all.get("a")`. (Of an `any`, by what is asked for in its place.)
   */
  mayTake(e: ts.Expression): boolean {
    const { checker } = this.a;
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    const symbol = ts.isIdentifier(x) ? this.a.symbolOf(x) : undefined;
    const types = [checker.getTypeAtLocation(x), ...(symbol ? [checker.getTypeOfSymbol(symbol)] : [])];
    const asked = types[0]!.flags & ts.TypeFlags.Any ? checker.getContextualType(x) : undefined;
    if (asked) types.push(asked);
    if (types.every((t) => isDataType(this.a, t))) return false;
    const from = this.origin(x);
    return from === "brings" || (from === "app" && types.some((t) => this.takes(t)));
  }
  /**
   * Whose a value is. Only what a package, the language or Convex made with nothing of the app's is theirs: `new Limiter()`,
   * `limiter.options`, `components.limiter`. What they give back may be what they were given: it is the app's when the type that they
   * declare for it has a type parameter (`Object.freeze`, `Object.assign`, `Map.get`, `defaults`), and `brings` a function when an argument does.
   */
  private origin(e: ts.Expression, depth = 0): "outside" | "app" | "brings" {
    const x = skipOuter(e);
    if (depth > DEEP) return "app";
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isAwaitExpression(x)) return this.origin(x.expression, depth + 1);
    if (ts.isCallExpression(x) || ts.isNewExpression(x)) {
      if (x.arguments?.some((y) => this.bringsFn(y, depth + 1))) return "brings";
      const on = this.origin(x.expression, depth + 1);
      return on === "outside" && this.givesBack(x) ? "app" : on;
    }
    if (!ts.isIdentifier(x)) return "app";
    const d = this.a.declOf(x);
    if (!d || this.isOutside(d)) return "outside";
    const init = this.a.constInit(x);
    return init ? this.origin(init, depth + 1) : "app";
  }
  /** Whether the declared type of what a call gives has a type parameter: `<T>(o: T) => Readonly<T>`, `get(key: K): V | undefined`. */
  private givesBack(n: ts.CallExpression | ts.NewExpression): boolean {
    const d = this.a.checker.getResolvedSignature(n)?.declaration;
    // (`ctx.db.get(id)` gives a document.)
    if (!d || ts.isJSDocSignature(d) || /\/node_modules\/convex\//.test(d.getSourceFile().fileName)) return false;
    if (ts.isConstructorDeclaration(d)) return !!d.parent.typeParameters?.length;
    const has = (t: ts.Node): boolean => (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && !!this.a.symbolOf(t.typeName)?.declarations?.some(ts.isTypeParameterDeclaration)) || !!ts.forEachChild(t, has);
    return !!d.type && has(d.type);
  }
  private readonly taking = new Map<ts.Type, boolean>();
  /**
   * Whether a type may have a function of the app. Asked the safe way round: it may, unless all that it holds is seen, and is data or
   * Convex's own. (`any`, `unknown`, any function and what is too deep to read may: `Record<string, any>` holds a hook as well as a text.)
   */
  private takes(t: ts.Type, depth = 0): boolean {
    const { checker } = this.a;
    const hit = this.taking.get(t);
    if (hit !== undefined || depth > 3) return hit ?? true;
    const isLanguage = (d: ts.Declaration) => this.a.program.isSourceFileDefaultLibrary(d.getSourceFile());
    const isKnown = (d: ts.Declaration) => /\/node_modules\/convex\/|\/_generated\//.test(d.getSourceFile().fileName) || isLanguage(d);
    const all = (ts_: readonly ts.Type[]) => ts_.some((u) => this.takes(u, depth + 1));
    const isAny = (of: ts.Type): boolean => {
      if (of.isUnionOrIntersection()) return of.types.some((u) => this.takes(u, depth));
      if (of.flags & ts.TypeFlags.TypeParameter) {
        const base = checker.getBaseConstraintOfType(of);
        return base && base !== of ? this.takes(base, depth + 1) : true;
      }
      // (`let options: object`, `{ meta?: any }`)
      if (of.flags & (ts.TypeFlags.NonPrimitive | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
      if (!(of.flags & ts.TypeFlags.Object)) return false;
      if (checker.isArrayType(of) || checker.isTupleType(of)) return all(checker.getTypeArguments(of as ts.TypeReference));
      const ds = of.symbol?.declarations ?? [];
      // (`Map<string, HookOptions>`, `Promise<HookOptions>`)
      const args = (of as ts.TypeReference).target ? checker.getTypeArguments(of as ts.TypeReference) : [];
      // (`Record<string, any>` and `Partial<HookOptions>` are declared there too: their members say.)
      if (ds.length && ds.every(isLanguage) && !(of.symbol.flags & ts.SymbolFlags.TypeLiteral) && of.symbol.name !== "Function" && !of.getCallSignatures().length) return all(args);
      // (An object of a class has its methods.)
      if (of.symbol && of.symbol.flags & ts.SymbolFlags.Class && ds.some((d) => this.isOutside(d))) return all(args);
      const isTaking = ({ declaration: d }: ts.Signature) => !!d && !isKnown(d);
      if ([...of.getCallSignatures(), ...of.getConstructSignatures()].some(isTaking)) return true;
      // (A `ctx` has its own, whatever type the app gives them; what is beside them is asked: `{ storage?: string; onHit?: … }`.)
      const isOwn = (m: ts.Symbol) => m.name === "db" || (MEMBERS.includes(m.name) && !!of.getProperty("db"));
      const inside = of.getProperties().filter((m) => !m.declarations?.some(isKnown) && !isOwn(m)).map((m) => checker.getTypeOfSymbol(m));
      return all([...inside, ...checker.getIndexInfosOfType(of).map((i) => i.type)]);
    };
    this.taking.set(t, false);
    const out = isAny(t);
    // (A "no" from deep inside is of no other place.)
    if (out || !depth) this.taking.set(t, out);
    else this.taking.delete(t);
    return out;
  }

  private registered: { packages: ReadonlySet<string>; names: ReadonlySet<ts.Node> } | undefined;
  /** The packages that the app hands one of its functions to, which another call may run: `const stop = onEvent((ctx) => …)`, `hooks.push(…)`. */
  private given(): { packages: ReadonlySet<string>; names: ReadonlySet<ts.Node> } {
    if (this.registered) return this.registered;
    const out = new Set<string>();
    const names = new Set<ts.Node>();
    this.registered = { packages: out, names };
    const add = (...es: ts.Expression[]) => {
      for (const e of es) {
        const name = this.packageBy(e);
        if (name) out.add(name);
        // (`options.onLimit = (ctx) => …`: a constant that had none.)
        let x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
        while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) x = skipOuter(x.expression);
        const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
        // (Data has none, whatever it was given with: `onEvent(name, fn)`.)
        if (d && ts.isVariableDeclaration(d) && !isDataType(this.a, this.a.checker.getTypeAtLocation(d.name))) names.add(d);
      }
    };
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        if (this.isGivenFn(n)) add(n.expression, ...(n.arguments ?? []));
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && !ts.isIdentifier(n.left)) {
        if (this.bringsFn(n.right)) add(n.left);
      } else if (ts.isHeritageClause(n) && n.token === ts.SyntaxKind.ExtendsKeyword) add(...n.types.map((t) => t.expression));
      ts.forEachChild(n, visit);
    };
    this.a.eachFile(visit, (sf) => !sf.isDeclarationFile && !isPackaged(this.a, sf) && !/\/_generated\//.test(sf.fileName));
    return this.registered;
  }
  /** Whether a call hands what it calls a function of the app. */
  private isGivenFn(n: ts.CallExpression | ts.NewExpression): boolean {
    const d = this.a.checker.getResolvedSignature(n)?.declaration;
    return !!n.arguments?.some((x, i) => this.isGiven(x, d && !ts.isJSDocSignature(d) ? d.parameters[i] : undefined));
  }
  /** (Of an `any`, the parameter says what it is: a `ctx`, or data.) */
  private isGiven(e: ts.Expression, p: ts.ParameterDeclaration | undefined): boolean {
    return this.isGivenAs(e, p?.type && !p.dotDotDotToken ? this.a.checker.getTypeFromTypeNode(p.type) : undefined);
  }
  private isGivenAs(e: ts.Expression, as: ts.Type | undefined): boolean {
    const { checker } = this.a;
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    const of = as && (checker.getBaseConstraintOfType(as) ?? as);
    if (of && ts.isObjectLiteralExpression(x) && x.properties.every((q) => ts.isPropertyAssignment(q) || ts.isShorthandPropertyAssignment(q)))
      return x.properties.some((q) => {
        const m = checker.getPropertyOfType(of, q.name!.getText());
        return this.isGivenAs((ts.isPropertyAssignment(q) ? q.initializer : q.name) as ts.Expression, m && checker.getTypeOfSymbol(m));
      });
    if (of && ts.isIdentifier(x) && checker.getTypeAtLocation(x).flags & ts.TypeFlags.Any && !(of.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) {
      const d = this.a.declOf(x);
      if (d && (ts.isParameter(d) || ts.isBindingElement(d)) && (isDataType(this.a, of) || checker.getPropertiesOfType(of).some((q) => MEMBERS.includes(q.name)))) return false;
    }
    return this.bringsFn(e);
  }
  /** The package that an expression is of, or is made by: `hooks` of `hooks.push`, `limiter` of `new Limiter()`. */
  private packageBy(e: ts.Expression, depth = 0): string | undefined {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (depth > DEEP) return undefined;
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isCallExpression(x) || ts.isNewExpression(x)) {
      const d = ts.isPropertyAccessExpression(x) ? this.a.declOf(x.name) : undefined;
      return this.packageBy(x.expression, depth + 1) ?? (d && isPackaged(this.a, d) ? packageOf(d) : undefined);
    }
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (d && isPackaged(this.a, d)) return packageOf(d);
    return d && ts.isVariableDeclaration(d) && d.initializer ? this.packageBy(d.initializer, depth + 1) : undefined;
  }
}
/**
 * `@acme/limits`, of a file in it. (The files of convex-helpers keep nothing of each other: what `customMutation` is given does not
 * come to `rateLimit`.)
 */
const packageOf = (d: ts.Node): string => {
  const [, name = "", file = ""] = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)(.*)/.exec(d.getSourceFile().fileName) ?? [];
  return name === "convex-helpers" ? name + file : name;
};
