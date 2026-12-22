// Where a function goes, and what a call may run, through the values that hold functions (`ember migrate convex`):
//
//   const RULES = { a: { visible: async (ctx) => … }, b: { visible: … } } as const;
//   const rule = RULES[kind]; await rule.visible(ctx);
//
// `ends(fn)` follows a function from where it is written to each place it is called, through constants, members, records,
// lists, arguments and results of the app's functions. `calledAt(e)` answers the other way: every function a callee may
// be. Both know all or nothing: a use that is not followed (a library, a write by a computed name, a module taken whole)
// is a lost end, and a record with one has no answer.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, writeOf, type Analysis, type FnNode } from "./analyze.ts";
import { isInNamespace, type References } from "./references.ts";

/** Where a function ends: called at `at` (or given there to what calls it in place), or out of sight. */
export interface End {
  at: ts.Node;
  call: boolean;
}

/** Any member of an object (a computed name), an element of a list, and any member at any depth. */
const ANY: unique symbol = Symbol("any");
const ITEM: unique symbol = Symbol("item");
const DEEP: unique symbol = Symbol("deep");
type Key = string | typeof ANY | typeof ITEM | typeof DEEP;
/** The members from a value to the function in it; none: the value is the function. */
type Path = readonly Key[];

/** Methods of arrays and Promises that call what they are given, there. */
export const CALLS_BACK = new Set(["map", "flatMap", "forEach", "filter", "find", "findIndex", "some", "every", "reduce", "sort", "then", "catch", "finally"]);
/** Those that give an element to a function, and what their result has. */
const EACH = new Map<string, "none" | "item" | "list">([["map", "none"], ["flatMap", "none"], ["forEach", "none"], ["some", "none"], ["every", "none"], ["findIndex", "none"], ["find", "item"], ["filter", "list"]]);
const SAME_LIST = new Set(["slice", "concat", "toReversed", "toSorted"]);
const ONE_OF_LIST = new Set(["at", "pop", "shift"]);
const WRITES = new Set(["push", "unshift", "splice", "set", "add", "assign", "defineProperty", "fill", "reverse", "sort", "copyWithin", "delete", "clear"]);
const DEPTH = 10;

export class Records {
  private readonly a: Analysis;
  /** Whether an argument is a function that a query or a mutation runs: `query({ handler })`, `migrations.define({ migrateOne })`. */
  private readonly runs: (call: ts.CallExpression, index: number, path: readonly unknown[]) => boolean;
  readonly references: References;
  private readonly ended = new Map<FnNode, End[]>();
  private readonly intactly = new Map<ts.Declaration, boolean>();

  constructor(a: Analysis, references: References, runs: Records["runs"]) {
    this.a = a;
    this.references = references;
    this.runs = runs;
  }

  private symbolOf(n: ts.Identifier): ts.Symbol | undefined {
    const s = this.a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? n.parent : n);
    if (!s || !(s.flags & ts.SymbolFlags.Alias) || s.declarations?.some(ts.isNamespaceImport)) return s;
    return this.a.checker.getAliasedSymbol(s);
  }

  // ------------------------------------------------------------------------------- from a function to its calls

  /** Every place `fn` ends. */
  ends(fn: FnNode): readonly End[] {
    const hit = this.ended.get(fn);
    if (hit) return hit;
    // (A function that returns itself: out of sight.)
    this.ended.set(fn, [{ at: fn, call: false }]);
    const walk = new Walk(this, this.a, this.runs);
    if (ts.isFunctionDeclaration(fn)) walk.uses(fn, []);
    else if (ts.isMethodDeclaration(fn)) {
      if (ts.isObjectLiteralExpression(fn.parent)) walk.member(fn, []);
      else for (const r of this.references.of(fn)) walk.use(r, []);
    } else walk.follow(fn, []);
    this.ended.set(fn, walk.ends);
    return walk.ends;
  }

  /** Every place the function at `path` in what a parameter gets ends. */
  endsOf(param: ts.ParameterDeclaration, path: Path): readonly End[] {
    const walk = new Walk(this, this.a, this.runs);
    walk.named(param.name, path);
    return walk.ends;
  }

  // -------------------------------------------------------------------------------- from a call to its functions

  /** Every function a callee may be, each from the app; undefined when they cannot all be told. */
  calledAt(callee: ts.Expression): FnNode[] | undefined {
    const out = this.values(callee, [], 0);
    return out?.length ? [...new Set(out)] : undefined;
  }
  private values(e: ts.Expression, path: Path, depth: number): FnNode[] | undefined {
    if (depth > 4 * DEPTH || path.length > DEPTH) return undefined;
    const x = skipOuter(e);
    const to = (y: ts.Expression, p: Path) => this.values(y, p, depth + 1);
    const all = (xs: ReadonlyArray<FnNode[] | undefined>) => (xs.every((y) => y) ? xs.flatMap((y) => y!) : undefined);
    if (isFnNode(x)) return path.length ? undefined : [x];
    if (ts.isConditionalExpression(x)) return all([to(x.whenTrue, path), to(x.whenFalse, path)]);
    if (ts.isBinaryExpression(x) && (x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || x.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return all([to(x.left, path), to(x.right, path)]);
    // (What is no function is not what runs: the call would throw.)
    if (ts.isLiteralExpression(x) || x.kind === ts.SyntaxKind.NullKeyword || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword || (ts.isIdentifier(x) && x.text === "undefined")) return [];
    if (ts.isObjectLiteralExpression(x)) {
      const [k, ...rest] = path;
      if (k === undefined || k === ITEM) return undefined;
      return all(
        x.properties.map((p) => {
          if (ts.isSpreadAssignment(p)) return to(p.expression, path);
          const key = keyOf(p.name);
          if (!fits(k, key)) return [];
          if (ts.isMethodDeclaration(p)) return rest.length ? [] : [p];
          if (ts.isShorthandPropertyAssignment(p)) return to(p.name, rest);
          return ts.isPropertyAssignment(p) ? to(p.initializer, rest) : undefined;
        }),
      );
    }
    if (ts.isArrayLiteralExpression(x)) {
      const [k, ...rest] = path;
      return k === undefined ? undefined : all(x.elements.map((y, i) => (ts.isSpreadElement(y) ? to(y.expression, path) : typeof k === "string" && k !== String(i) ? [] : to(y, rest))));
    }
    if (ts.isCallExpression(x)) {
      const of = objectStatic(x);
      const arg = x.arguments[0];
      if (!of) {
        // What a function of the app returns, whatever it is given: `{ open: opener("a") }`.
        const fns = this.values(x.expression, [], depth + 1);
        return fns?.length ? all(fns.flatMap((f) => (isAsyncFn(f) || f.asteriskToken ? [undefined] : this.a.returnsOf(f).map((r) => (r ? to(r, path) : []))))) : undefined;
      }
      if (!arg) return undefined;
      if (of === "freeze") return to(arg, path);
      if (of === "values" && path.length) return to(arg, [ANY, ...path.slice(1)]);
      if (of === "entries" && path.length > 1) return path[1] === "0" ? [] : to(arg, [ANY, ...path.slice(2)]);
      return undefined;
    }
    if (ts.isElementAccessExpression(x)) return to(x.expression, [ts.isStringLiteralLike(x.argumentExpression) || ts.isNumericLiteral(x.argumentExpression) ? x.argumentExpression.text : ANY, ...path]);
    if (!ts.isIdentifier(x) && !(ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.name))) return undefined;
    const name = (ts.isIdentifier(x) ? x : x.name) as ts.Identifier;
    const ds = (this.symbolOf(name)?.declarations ?? []).filter((d) => !ts.isTypeAliasDeclaration(d) && !ts.isInterfaceDeclaration(d));
    const isSpace = ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression) && !!this.a.symbolOf(x.expression)?.declarations?.some(ts.isNamespaceImport);
    if (ts.isPropertyAccessExpression(x) && !isSpace) return to(x.expression, [x.name.text, ...path]);
    if (!ds.length || !this.a.inProject(ds[0]!)) return undefined;
    if (ds.every(ts.isFunctionDeclaration)) {
      const own = ds.filter((d) => d.body);
      return own.length === 1 && !path.length && !this.isWritten(own[0]!) ? own : undefined;
    }
    const d = ds.length === 1 ? ds[0]! : undefined;
    if (!d) return undefined;
    // `const x = …`, `const { a: { b } } = …`, `for (const x of …)`
    const keys: Key[] = [];
    let v: ts.Node = d;
    while (ts.isBindingElement(v)) {
      if (v.dotDotDotToken || v.initializer) return undefined;
      const key = ts.isArrayBindingPattern(v.parent) ? String(v.parent.elements.indexOf(v)) : keyOf(v.propertyName ?? v.name);
      keys.unshift(key);
      v = v.parent.parent;
    }
    if (!ts.isVariableDeclaration(v) || !ts.isVariableDeclarationList(v.parent) || this.isWritten(d)) return undefined;
    const from = ts.isForOfStatement(v.parent.parent) ? v.parent.parent.expression : v.initializer;
    if (!from) return undefined;
    const p: Key[] = [...(ts.isForOfStatement(v.parent.parent) ? [ITEM as Key] : []), ...keys, ...path];
    return p.length && !this.intact(d) ? undefined : to(from, p);
  }
  private isWritten(d: ts.Declaration): boolean {
    return this.references.of(d).some((r) => writeOf(r) !== undefined);
  }
  /** Whether every use of what a constant holds is seen, and none changes it. */
  private intact(d: ts.Declaration): boolean {
    const hit = this.intactly.get(d);
    if (hit !== undefined) return hit;
    this.intactly.set(d, true);
    const walk = new Walk(this, this.a, () => false);
    walk.uses(d, [DEEP]);
    if (ts.isVariableDeclaration(d) && d.initializer) walk.selves(d.initializer);
    const ok = walk.ends.every((e) => e.call);
    this.intactly.set(d, ok);
    return ok;
  }
}

/** One value followed to its ends. */
class Walk {
  readonly ends: End[] = [];
  private readonly r: Records;
  private readonly a: Analysis;
  private readonly runs: ConstructorParameters<typeof Records>[2];
  private readonly seen = new Map<ts.Node, Array<Path>>();
  constructor(r: Records, a: Analysis, runs: ConstructorParameters<typeof Records>[2]) {
    this.r = r;
    this.a = a;
    this.runs = runs;
  }

  private lost(at: ts.Node): void {
    this.ends.push({ at, call: false });
  }
  /** The uses of a declared name whose value has the function at `path`. */
  uses(d: ts.Node, path: Path): void {
    const open = isInNamespace(d) ? d : this.r.references.exposed(d);
    if (open) return this.lost(open);
    for (const r of this.r.references.of(d)) this.use(r, path);
  }
  use(r: ts.Identifier, path: Path): void {
    this.follow(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r, path);
  }
  /** From a member of an object literal, or what it holds. */
  member(p: ts.ObjectLiteralElementLike, path: Path): void {
    const o = p.parent as ts.ObjectLiteralExpression;
    const at: Path = ts.isSpreadAssignment(p) ? path : [keyOf(p.name), ...path];
    // `this.check(ctx)` in another method, and `rules.a.check` where the type says whose it is.
    if (!ts.isSpreadAssignment(p)) for (const r of this.r.references.of(p)) this.use(r, path);
    for (const self of selvesOf(o)) this.follow(self, at);
    this.follow(o, at);
  }
  /** The `this` of the methods of the objects written in `e`. */
  selves(e: ts.Node): void {
    const visit = (n: ts.Node): void => {
      if (ts.isObjectLiteralExpression(n)) for (const self of selvesOf(n)) this.follow(self, [DEEP]);
      if (!isFnNode(n)) ts.forEachChild(n, visit);
    };
    visit(e);
  }

  /** What is done with the value of `e`. */
  follow(e: ts.Node, path: Path): void {
    const x = outerOf(e);
    const before = this.seen.get(x) ?? [];
    if (before.some((p) => p.length === path.length && p.every((k, i) => k === path[i]))) return;
    if (path.length > DEPTH) return this.lost(x);
    this.seen.set(x, [...before, path]);
    const p = x.parent;
    const deep = path[0] === DEEP;
    const on = (n: ts.Node, to: Path) => this.follow(n, to);
    if (ts.isVariableDeclaration(p)) return p.initializer === x ? this.named(p.name, path) : undefined;
    if (ts.isParameter(p) || ts.isBindingElement(p)) return p.initializer === x ? this.named(p.name, path) : undefined;
    if (ts.isBinaryExpression(p)) return this.binary(p, x, path);
    if (ts.isConditionalExpression(p)) return p.condition === x ? undefined : on(p, path);
    if (ts.isAwaitExpression(p)) return on(p, path);
    if (ts.isPropertyAccessExpression(p) || (ts.isElementAccessExpression(p) && p.expression === x)) return this.access(p, path);
    // (A name or an index: `other[x]`.)
    if (ts.isElementAccessExpression(p)) return undefined;
    if (ts.isCallExpression(p)) {
      if (p.expression !== x) return this.argument(p, x, path);
      // (An object with the function in it is no function: the call would throw.)
      return void (path.length && !deep ? undefined : this.ends.push({ at: x, call: true }));
    }
    if (ts.isPropertyAssignment(p)) return this.member(p, path);
    if (ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p)) return this.member(p, path);
    if (ts.isArrayLiteralExpression(p)) return on(p, [ITEM, ...path]);
    if (ts.isSpreadElement(p) && ts.isArrayLiteralExpression(p.parent)) return on(p.parent, path);
    if (ts.isReturnStatement(p) || (isFnNode(p) && p.body === x)) return this.returned(isFnNode(p) ? p : enclosing(p), x, path);
    if (ts.isForOfStatement(p) && p.expression === x) {
      const one = path[0] === ITEM ? path.slice(1) : deep ? path : undefined;
      return one && ts.isVariableDeclarationList(p.initializer) ? this.named(p.initializer.declarations[0]!.name, one) : this.lost(x);
    }
    if (ts.isExportAssignment(p)) return this.uses(p, path);
    if (ts.isDeleteExpression(p)) return deep ? this.lost(x) : undefined;
    if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isForStatement(p) || ts.isSwitchStatement(p) || ts.isCaseClause(p) || ts.isForInStatement(p)) return undefined;
    if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isVoidExpression(p) || ts.isExpressionStatement(p) || (ts.isTemplateSpan(p) && !ts.isTaggedTemplateExpression(p.parent.parent))) return undefined;
    if (!this.isPlain(x, path)) this.lost(x);
  }

  private binary(p: ts.BinaryExpression, x: ts.Node, path: Path): void {
    const op = p.operatorToken.kind;
    if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) {
      if (p.left === x) return undefined;
      const to = skipOuter(p.left);
      const d = ts.isIdentifier(to) ? this.a.declOf(to) : undefined;
      if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) return this.isPlain(x, path) ? undefined : this.lost(x);
      this.uses(d, path);
      return this.follow(p, path);
    }
    const passes = op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || ((op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken) && p.right === x);
    return passes ? this.follow(p, path) : undefined;
  }

  /** `x.k`, `x[k]`. */
  private access(p: ts.PropertyAccessExpression | ts.ElementAccessExpression, path: Path): void {
    const [k, ...rest] = path;
    const name = ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) || ts.isNumericLiteral(p.argumentExpression) ? p.argumentExpression.text : ANY;
    const x = outerOf(p);
    const call = ts.isCallExpression(x.parent) && x.parent.expression === x ? x.parent : undefined;
    // `f.call(…)`, `f.valueOf()`, or `.then(…)` of a Promise of `f` hand it over; `f.name`, or a member the app puts on it, is not `f`.
    if (k === undefined) return typeof name === "string" && (name === "name" || name === "length" || !(name in Function.prototype || name in Promise.prototype)) ? undefined : this.lost(x);
    if (writeOf(x as ts.Expression) !== undefined) return k === DEEP ? this.lost(x) : undefined;
    const list = k === ITEM || (k === DEEP && this.isList(p.expression));
    if (call && typeof name === "string" && list) {
      if (k === DEEP && WRITES.has(name)) return this.lost(x);
      if (this.listCall(call, name, k === DEEP ? path : rest, path)) return undefined;
    }
    if (k === ITEM && typeof name === "string" && !/^\d+$/.test(name)) return name === "length" ? undefined : this.lost(x);
    if (k === DEEP) return this.isPlain(x, path) ? undefined : this.follow(p, path);
    if (name === ANY || fits(k!, name)) this.follow(p, rest);
  }
  /** `list.map((one) => …)`, `list.find(…)`: `one` is the path in an element, `list` that in the list. */
  private listCall(call: ts.CallExpression, method: string, one: Path, list: Path): boolean {
    if (SAME_LIST.has(method)) return this.follow(call, list), true;
    if (ONE_OF_LIST.has(method)) return this.follow(call, one), true;
    const result = EACH.get(method);
    const cb = call.arguments[0];
    if (!result || !cb) return false;
    const [f, ...more] = this.r.calledAt(cb) ?? [];
    if (!f || more.length || f.parameters.length > 2 || usesArguments(f)) this.lost(call);
    else if (f.parameters[0]) this.named(f.parameters[0].name, f.parameters[0].dotDotDotToken ? [ITEM, ...one] : one);
    if (result !== "none") this.follow(call, result === "item" ? one : list);
    return true;
  }

  private argument(call: ts.CallExpression, x: ts.Node, path: Path): void {
    const i = call.arguments.indexOf(x as ts.Expression);
    const callee = skipOuter(call.expression);
    if (i < 0 || call.arguments.slice(0, i).some(ts.isSpreadElement)) return this.lost(x);
    if (this.runs(call, i, path)) return undefined;
    const of = objectStatic(call);
    if (of && i === 0) {
      if (of === "keys") return undefined;
      if (of === "freeze" || of === "seal") return this.follow(call, path);
      if (path.length && of === "values") return this.follow(call, [ITEM, ...(path[0] === DEEP ? path : path.slice(1))]);
      if (path.length && of === "entries") return this.follow(call, [ITEM, "1", ...(path[0] === DEEP ? path : path.slice(1))]);
    }
    if (i === 0 && this.isKey(callee)) return undefined;
    if (!path.length && ts.isPropertyAccessExpression(callee) && CALLS_BACK.has(callee.name.text) && i < 2) return void this.ends.push({ at: x, call: true });
    if (this.isPlain(x, path)) return undefined;
    const fns = this.r.calledAt(callee);
    if (!fns) return this.lost(x);
    for (const f of fns) {
      if (usesArguments(f)) return this.lost(x);
      const rest = f.parameters.at(-1)?.dotDotDotToken ? f.parameters.length - 1 : Infinity;
      const p = f.parameters[Math.min(i, rest)];
      if (p) this.named(p.name, i >= rest ? [ITEM, ...path] : path);
    }
  }

  /** `seen.get(x)`: a key of the language's own `Map` calls nothing, and only looks for it (one of a WeakMap is never given back). */
  private isKey(callee: ts.Expression): boolean {
    if (!ts.isPropertyAccessExpression(callee)) return false;
    const on = skipOuter(callee.expression);
    const init = ts.isIdentifier(on) ? this.a.constInit(on) : undefined;
    const made = init && skipOuter(init);
    if (!made || !ts.isNewExpression(made) || !ts.isIdentifier(made.expression)) return false;
    const kind = made.expression.text;
    if (!(["get", "has", "delete"].includes(callee.name.text) ? /^(Weak)?(Map|Set)$/ : ["set", "add"].includes(callee.name.text) ? /^Weak(Map|Set)$/ : /^$/).test(kind)) return false;
    const isLibrary = this.a.symbolOf(made.expression)?.declarations?.every((d) => this.a.program.isSourceFileDefaultLibrary(d.getSourceFile()));
    // (Its methods are its own: every use of it is a call of one.)
    const d = this.a.declOf(on as ts.Identifier);
    return !!isLibrary && !!d && !this.r.references.exposed(d) && this.r.references.of(d).every((r) => ts.isPropertyAccessExpression(r.parent) && r.parent.expression === r && ts.isCallExpression(r.parent.parent) && r.parent.parent.expression === r.parent);
  }

  /** The value goes where the calls of `fn` do. */
  private returned(fn: FnNode | undefined, x: ts.Node, path: Path): void {
    if (this.isPlain(x, path)) return undefined;
    if (!fn || fn.asteriskToken) return this.lost(x);
    for (const e of this.r.ends(fn)) {
      const p = e.at.parent;
      if (e.call && ts.isCallExpression(p) && p.expression === e.at) this.follow(p, path);
      else this.lost(x);
    }
  }

  named(name: ts.BindingName, path: Path): void {
    if (ts.isIdentifier(name)) return this.uses(name.parent, path);
    const [k, ...rest] = path;
    if (k === undefined) return undefined;
    const to = k === DEEP ? path : rest;
    for (const [i, el] of name.elements.entries()) {
      if (ts.isOmittedExpression(el)) continue;
      if (ts.isArrayBindingPattern(name)) {
        if (el.dotDotDotToken) this.named(el.name, [ITEM, ...to]);
        else if (k === ITEM || fits(k, String(i))) this.named(el.name, to);
      } else if (el.dotDotDotToken) this.named(el.name, path);
      else if (k !== ITEM && fits(k, keyOf(el.propertyName ?? el.name))) this.named(el.name, to);
    }
  }

  /** An array, a Map or a Set, by its type, or what may be one (`any`). */
  private isList(e: ts.Expression): boolean {
    const t = this.a.checker.getApparentType(this.a.checker.getTypeAtLocation(e));
    return !!(t.flags & ts.TypeFlags.Any) || (t.isUnion() ? t.types : [t]).some((u) => /^(Readonly)?(Array|Map|Set)$|^Weak(Map|Set)$/.test(u.symbol?.name ?? ""));
  }
  /** Whether a member at any depth is a string, a number and the like: no function is in it. */
  private isPlain(x: ts.Node, path: Path): boolean {
    if (path[0] !== DEEP) return false;
    const plain = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
    const is = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(is) : (t.flags & plain) !== 0);
    return is(this.a.checker.getTypeAtLocation(x));
  }
}

/** Whether a member called `name` may be the one at `k`. */
const fits = (k: Key, name: Key): boolean => k === name || k === ANY || k === DEEP || name === ANY || k === ITEM;
/** What a member is called; `ANY` when it is computed. */
const keyOf = (n: ts.Node): Key => (ts.isComputedPropertyName(n) ? (ts.isStringLiteralLike(n.expression) ? n.expression.text : ANY) : ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) || ts.isPrivateIdentifier(n) ? n.text : ANY);
/** `Object.<name>(…)`. */
const objectStatic = (n: ts.CallExpression): string | undefined => {
  const c = skipOuter(n.expression);
  return ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === "Object" ? c.name.text : undefined;
};
/** The function `n` is in: none in a class's field, or in an accessor. */
export const enclosing = (n: ts.Node): FnNode | undefined => {
  let p: ts.Node | undefined = n.parent;
  while (p && !ts.isFunctionLike(p) && !ts.isClassLike(p)) p = p.parent;
  return p && isFnNode(p) ? p : undefined;
};
/** What a class or a function has in it that runs with the `this` around it: `extends`, computed names, decorators. */
const outsideOf = (n: ts.Node): ts.Node[] => {
  const { name } = n as ts.MethodDeclaration;
  const own = name && ts.isComputedPropertyName(name) ? [name] : [];
  if (!ts.isClassLike(n)) return own;
  const around = (m: ts.Node): ts.Node[] => ((m as ts.PropertyDeclaration).modifiers ?? []).filter(ts.isDecorator);
  return [...(n.heritageClauses ?? []), ...around(n), ...n.members.flatMap((m) => [...(m.name && ts.isComputedPropertyName(m.name) ? [m.name] : []), ...around(m), ...(ts.isFunctionLike(m) ? m.parameters.flatMap(around) : [])])];
};
/** The `this` that is the object `o`: in its methods and their arrows, not in their inner functions. */
function selvesOf(o: ts.ObjectLiteralExpression): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node): void => {
    if (n.kind === ts.SyntaxKind.ThisKeyword) out.push(n);
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
    // (A class, or a function, has a `this` of its own but in what is evaluated around it: `extends f(this)`, `[f(this)]()`.)
    if (ts.isClassLike(n) || (ts.isFunctionLike(n) && !ts.isArrowFunction(n))) return outsideOf(n).forEach(visit);
    ts.forEachChild(n, visit);
  };
  for (const p of o.properties) {
    const f = ts.isPropertyAssignment(p) ? skipOuter(p.initializer) : p;
    if ((ts.isMethodDeclaration(f) || ts.isFunctionExpression(f) || ts.isAccessor(f)) && f.body) [...f.parameters, f.body].forEach(visit);
  }
  return out;
}
const isAsyncFn = (f: FnNode): boolean => !!ts.getModifiers(f)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
export const usesArguments = (f: FnNode): boolean => {
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (hit || ts.isTypeNode(n)) return;
    if (ts.isIdentifier(n) && n.text === "arguments") hit = true;
    ts.forEachChild(n, visit);
  };
  if (!ts.isArrowFunction(f) && f.body) visit(f.body);
  return hit;
};
