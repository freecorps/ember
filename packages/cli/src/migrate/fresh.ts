// What code does with a value that nothing used yet, found by running it on that value (`ember migrate convex`, #240): a value that a
// builder keeps for its triggers is flushed in every mutation in Convex, and in Ember only once something asked for it. The two are the
// same when the flush of an unused one does nothing (`isIdle`).
//
// It runs the function as it is written, on a copy of the value, with a closed list of statements and calls: a loop over nothing, a
// test that says no, an early `return`. All else stops it (`Stop`), and then the answer is that it may do something. What it changes is
// its own: the copy, and what the function makes.
//
// The same runs a check that `onSuccess` does after the flushes (`Watch`): of what a mutation kept there is only known that it is what it
// was (`Told`: two of one text are the same).
//
// Both answers go one way: "does nothing" and "says no" take code away, so each is only given for what is on a list here, about values that
// are all known (`isKnown`: also what is in a list, at any depth). The methods that are run are the language's own, on the value itself: a
// loop over a list that it adds to goes on over what it added. Whatever is thrown on the way is an answer that is not known.

import ts from "typescript";
import { isAsync, keyOf, paramsOf, skipOuter, usesArguments, type Analysis, type FnNode } from "./analyze.ts";
import { constantOf, outer, readFn } from "./builders.ts";

/** A value of the language, as what makes it says: the one that nothing used yet. */
export type Fresh = string | number | boolean | null | undefined | Set<Fresh> | Map<Fresh, Fresh> | Fresh[] | { [key: string]: Fresh };

/** Something that it does not run. */
class Stop extends Error {}
const stop = (): never => {
  throw new Stop();
};
/** The `ctx`, and what is read of it: it may be handed on, and nothing else is known of it. */
const CTX = Symbol("ctx");
/** What code reads of a kept value, by its text; `at`: how many flushes were done when it was read, by the key of the value. */
class Told {
  readonly text: string;
  readonly at: ReadonlyMap<string, number>;
  constructor(text: string, at: ReadonlyMap<string, number>) {
    this.text = text;
    this.at = at;
  }
}
/** The record of what makes and flushes them, an entry of it, and the object with all of the values. */
class Known {
  readonly of: { is: "record" } | { is: "all" } | { is: "entry"; key: string };
  constructor(of: Known["of"]) {
    this.of = of;
  }
}
class Closure {
  readonly fn: FnNode;
  readonly names: Names;
  constructor(fn: FnNode, names: Names) {
    this.fn = fn;
    this.names = names;
  }
}
/** What an `async` function answers, or `Promise.all`: it is waited for where it is called, or given back there. */
class Later {
  readonly value: unknown;
  constructor(value: unknown) {
    this.value = value;
  }
}
/** What `values()` and its like answer: it is gone through once, over what is there by then. */
class Iter {
  readonly each: Iterable<unknown>;
  constructor(each: Iterable<unknown>) {
    this.each = each;
  }
}
type Names = Map<ts.Symbol, unknown>;
type End = { returned: unknown } | undefined;

const LOOPS = 100;
const STEPS = 2000;
const isPrimitive = (v: unknown): v is string | number | boolean | null | undefined => v === null || ["string", "number", "boolean", "undefined"].includes(typeof v);
/** `{ count: 0 }`: an object that the code itself makes, or that is in the value. */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));
type List = unknown[] | Set<unknown> | Map<unknown, unknown>;
const isList = (v: unknown): v is List => Array.isArray(v) || v instanceof Set || v instanceof Map;
/** Whether all of a value is known: nothing that a mutation kept is in it, no `ctx`, and no function. */
function isKnown(v: unknown, depth = 0): boolean {
  if (isPrimitive(v)) return true;
  if (depth > 8 || (v instanceof Set || v instanceof Map ? v.size : Array.isArray(v) ? v.length : 0) > LOOPS) return false;
  const all = v instanceof Map ? [...v].flat(1) : isList(v) ? [...v] : isRecord(v) ? Object.values(v) : undefined;
  return !!all && all.every((x) => isKnown(x, depth + 1));
}
/** The methods it calls when all of what they are on, and are given, is known. */
const METHODS: ReadonlyArray<readonly [abstract: abstract new (...args: never) => object, names: ReadonlySet<string>]> = [
  [Set, new Set(["has", "add", "delete", "clear", "keys", "values", "entries"])],
  [Map, new Set(["has", "get", "set", "delete", "clear", "keys", "values", "entries"])],
  [Array, new Set(["includes", "indexOf", "slice", "concat", "join", "push", "keys", "values", "entries"])],
];
const CHANGES = new Set(["add", "set", "delete", "clear", "push"]);
const ITERATORS = new Set(["keys", "values", "entries"]);
/** Those that are given a function, and call it with each. */
const EACH = new Set(["map", "filter", "forEach", "some", "every", "flatMap"]);
const BINARY: { readonly [kind: number]: (l: never, r: never) => unknown } = {
  [ts.SyntaxKind.GreaterThanToken]: (l, r) => l > r,
  [ts.SyntaxKind.GreaterThanEqualsToken]: (l, r) => l >= r,
  [ts.SyntaxKind.LessThanToken]: (l, r) => l < r,
  [ts.SyntaxKind.LessThanEqualsToken]: (l, r) => l <= r,
  [ts.SyntaxKind.PlusToken]: (l, r) => l + r,
  [ts.SyntaxKind.MinusToken]: (l, r) => l - r,
  [ts.SyntaxKind.AsteriskToken]: (l, r) => l * r,
};

/** Their right side is only run sometimes. */
const SOMETIMES: ReadonlySet<ts.SyntaxKind> = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);

/** What the reader of `onSuccess` knows (states.ts). */
export interface Outside {
  /** What an expression is there. */
  is(e: ts.Expression): { is: "ctx" } | { is: "record" } | { is: "all" } | { is: "entry"; key: string } | { is: "key" | "value"; key: string } | { is: "keys" | "entries"; keys: readonly string[] } | undefined;
  /** `RUNS[key].pending` */
  member(key: string, name: string): FnNode | undefined;
  /** How many flushes are done, and whether that of `key` is. */
  done(key: string): { count: number; own: boolean };
}
/** Two reads of the value of `key` were asked to be the same: after `from` flushes, and after `to` of them. */
export interface Compared {
  key: string;
  from: number;
  to: number;
}

class Run {
  private readonly a: Analysis;
  private readonly outside: Outside | undefined;
  readonly compared: Compared[] = [];
  private steps = 0;
  /** Whether it is not known that what is read now is run: then it may change nothing. */
  private maybe = false;
  constructor(a: Analysis, outside?: Outside) {
    this.a = a;
    this.outside = outside;
  }

  call(fn: FnNode, args: readonly unknown[], around: Names = new Map(), depth = 0): unknown {
    if (depth > 12 || !fn.body || fn.asteriskToken || usesArguments(fn)) return stop();
    const names: Names = new Map(around);
    paramsOf(fn).forEach((p, i) => {
      if (p.dotDotDotToken) stop();
      this.bind(p.name, args[i] === undefined && p.initializer ? this.value(p.initializer, names, depth) : args[i], names);
    });
    const out = ts.isBlock(fn.body) ? this.block(fn.body.statements, names, depth)?.returned : this.value(fn.body, names, depth);
    return isAsync(fn) ? new Later(out instanceof Later ? out.value : out) : out;
  }

  // ------------------------------------------------------------------------------------------------ statements

  private block(all: readonly ts.Statement[], names: Names, depth: number): End {
    for (const s of all) {
      const end = this.statement(s, names, depth);
      if (end) return end;
    }
    return undefined;
  }
  private statement(s: ts.Statement, names: Names, depth: number): End {
    if (++this.steps > STEPS) return stop();
    if (ts.isBlock(s)) return this.block(s.statements, new Map(names), depth);
    if (ts.isEmptyStatement(s)) return undefined;
    if (ts.isExpressionStatement(s)) return void this.value(s.expression, names, depth);
    if (ts.isReturnStatement(s)) return { returned: s.expression && this.value(s.expression, names, depth) };
    if (ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of s.declarationList.declarations) this.bind(d.name, d.initializer ? this.value(d.initializer, names, depth) : stop(), names);
      return undefined;
    }
    if (ts.isIfStatement(s)) {
      const next = this.test(s.expression, names, depth) ? s.thenStatement : s.elseStatement;
      return next && this.statement(next, new Map(names), depth);
    }
    if (ts.isWhileStatement(s)) {
      for (let i = 0; this.test(s.expression, names, depth); i++) {
        const end = i < LOOPS ? this.statement(s.statement, new Map(names), depth) : stop();
        if (end) return end;
      }
      return undefined;
    }
    if (ts.isForOfStatement(s) && !s.awaitModifier && ts.isVariableDeclarationList(s.initializer) && s.initializer.flags & ts.NodeFlags.Const) {
      let n = 0;
      for (const x of this.each(this.value(s.expression, names, depth))) {
        if (++n > LOOPS) return stop();
        const inner: Names = new Map(names);
        this.bind(s.initializer.declarations[0]!.name, x, inner);
        const end = this.statement(s.statement, inner, depth);
        if (end) return end;
      }
      return undefined;
    }
    return stop();
  }
  private bind(name: ts.BindingName, v: unknown, names: Names): void {
    if (ts.isIdentifier(name)) {
      const s = this.a.checker.getSymbolAtLocation(name);
      return s ? void names.set(s, v) : stop();
    }
    for (const x of name.elements) {
      const key = ts.isBindingElement(x) && !x.dotDotDotToken && !x.initializer && ts.isObjectBindingPattern(name) ? keyOf(x.propertyName ?? x.name) : undefined;
      if (key === undefined) stop();
      else this.bind((x as ts.BindingElement).name, this.member(v, key), names);
    }
  }
  /** Something is changed now: not where it is not known whether that is run. */
  private changes(): void {
    if (this.maybe) stop();
  }
  /** What a loop goes over: the list itself. */
  private each(v: unknown): Iterable<unknown> {
    if (v instanceof Iter) {
      this.changes();
      return v.each;
    }
    return isList(v) ? v : stop();
  }
  /** Each thing of a list, as it is now. */
  private list(v: unknown): unknown[] {
    const out: unknown[] = [];
    for (const x of this.each(v)) if (out.push(x) > LOOPS) stop();
    return out;
  }

  // ------------------------------------------------------------------------------------------------ expressions

  private test(e: ts.Expression, names: Names, depth: number): boolean {
    return this.truth(this.value(e, names, depth));
  }
  /** (A list or an object is one, whatever is in it.) */
  private truth(v: unknown): boolean {
    return isPrimitive(v) ? !!v : isList(v) || isRecord(v) ? true : stop();
  }
  private member(on: unknown, key: string): unknown {
    if (on === CTX) return CTX;
    if (on instanceof Told) return new Told(`${on.text}.${key}`, on.at);
    if (on instanceof Known) return this.entry(on, key);
    if (on instanceof Set || on instanceof Map) return key === "size" && isKnown(on) ? on.size : stop();
    if (Array.isArray(on)) return key === "length" ? on.length : stop();
    // (A member that it does not have may be the language's own, or one that the app gives every object.)
    return isRecord(on) && Object.hasOwn(on, key) ? on[key] : stop();
  }
  /** `RUNS[key]`, `runs[key]` */
  private entry(on: Known, key: string): unknown {
    if (on.of.is === "record") return new Known({ is: "entry", key });
    return on.of.is === "all" ? this.kept(key) : stop();
  }
  /** (Before its own flush, any other may add to it.) */
  private kept(key: string): Told {
    const { count, own } = this.outside!.done(key);
    return new Told(`${key}${own ? "" : ` before ${count}`}`, new Map([[key, count]]));
  }
  value(e: ts.Expression, names: Names, depth: number): unknown {
    const x = skipOuter(e);
    if (++this.steps > STEPS) return stop();
    const there = this.outside?.is(x);
    if (there) {
      if (there.is === "ctx") return CTX;
      if (there.is === "key") return there.key;
      if (there.is === "keys") return [...there.keys];
      if (there.is === "entries") return there.keys.map((key) => [key, new Known({ is: "entry", key })]);
      return there.is === "value" ? this.kept(there.key) : new Known(there.is === "entry" ? { is: "entry", key: there.key } : { is: there.is });
    }
    const of = (y: ts.Expression) => this.value(y, names, depth);
    if (ts.isAwaitExpression(x)) {
      const v = of(x.expression);
      return v instanceof Later ? v.value : v;
    }
    if (ts.isStringLiteralLike(x)) return x.text;
    if (ts.isNumericLiteral(x)) return Number(x.text);
    if (x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword) return x.kind === ts.SyntaxKind.TrueKeyword;
    if (x.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isArrowFunction(x) || ts.isFunctionExpression(x)) return new Closure(x, names);
    if (ts.isIdentifier(x)) {
      const s = this.a.symbolOf(x);
      if (s && names.has(s)) return names.get(s);
      if (x.text === "undefined") return undefined;
      const init = constantOf(this.a, x);
      const own = init && skipOuter(init);
      return own && (ts.isStringLiteralLike(own) || ts.isNumericLiteral(own)) ? of(own) : stop();
    }
    if (ts.isTemplateExpression(x)) return x.head.text + x.templateSpans.map((y) => this.text(of(y.expression)) + y.literal.text).join("");
    if (ts.isConditionalExpression(x)) return of(this.test(x.condition, names, depth) ? x.whenTrue : x.whenFalse);
    if (ts.isArrayLiteralExpression(x)) return x.elements.flatMap((y) => (ts.isSpreadElement(y) ? this.list(of(y.expression)) : [ts.isOmittedExpression(y) ? stop() : of(y)]));
    if (ts.isPropertyAccessExpression(x)) {
      const on = of(x.expression);
      return x.questionDotToken && (on === undefined || on === null) ? undefined : this.member(on, x.name.text);
    }
    if (ts.isElementAccessExpression(x) && !x.questionDotToken) {
      const [on, key] = [of(x.expression), of(x.argumentExpression)];
      return on instanceof Known && typeof key === "string" ? this.entry(on, key) : stop();
    }
    if (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken) {
      const v = of(x.operand);
      return v instanceof Told ? new Told(`!${v.text}`, v.at) : !this.truth(v);
    }
    if (ts.isBinaryExpression(x)) return this.binary(x, names, depth);
    if (ts.isNewExpression(x) && this.isGlobal(x.expression, "Set", "Map")) {
      const [from, more] = x.arguments ?? [];
      return more ? stop() : this.from((skipOuter(x.expression) as ts.Identifier).text, from ? this.list(of(from)) : []);
    }
    return ts.isCallExpression(x) && !x.questionDotToken && !x.arguments.some(ts.isSpreadElement) ? this.answer(x, names, depth) : stop();
  }
  private text(v: unknown): string {
    return isPrimitive(v) ? String(v) : stop();
  }
  private from(name: string, all: unknown[]): unknown {
    if (name === "Set") return isKnown(all) ? new Set(all) : stop();
    // (Which of two reads is which is not known: one may only be what is put under a key.)
    return all.every((y) => Array.isArray(y) && y.length === 2 && isKnown(y[0])) ? new Map(all as Array<[unknown, unknown]>) : stop();
  }
  private binary(x: ts.BinaryExpression, names: Names, depth: number): unknown {
    const op = x.operatorToken.kind;
    const of = (y: ts.Expression) => this.value(y, names, depth);
    if (SOMETIMES.has(op)) {
      const l = of(x.left);
      if (l instanceof Told) {
        const before = this.maybe;
        this.maybe = true;
        const r = of(x.right);
        this.maybe = before;
        return this.told(x, l, r);
      }
      const is = this.truth(l);
      const goesOn = op === ts.SyntaxKind.QuestionQuestionToken ? l === null || l === undefined : is === (op === ts.SyntaxKind.AmpersandAmpersandToken);
      return goesOn ? of(x.right) : l;
    }
    if (op === ts.SyntaxKind.EqualsToken) {
      this.changes();
      // `run.count = 0`
      const to = skipOuter(x.left);
      const on = ts.isPropertyAccessExpression(to) ? of(to.expression) : stop();
      const name = (to as ts.PropertyAccessExpression).name.text;
      return isRecord(on) && Object.hasOwn(on, name) ? (on[name] = of(x.right)) : stop();
    }
    const [l, r] = [of(x.left), of(x.right)];
    if (l instanceof Told || r instanceof Told) {
      const isSame = op === ts.SyntaxKind.EqualsEqualsEqualsToken;
      if (!(l instanceof Told && r instanceof Told && l.text === r.text && (isSame || op === ts.SyntaxKind.ExclamationEqualsEqualsToken))) return this.told(x, l, r);
      // (One that is only asked for sometimes sees nothing for sure.)
      if (!this.maybe) for (const [key, from] of l.at) this.compared.push({ key, from: Math.min(from, r.at.get(key)!), to: Math.max(from, r.at.get(key)!) });
      return isSame;
    }
    if (![l, r].every((v) => isPrimitive(v) || isList(v) || isRecord(v))) return stop();
    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) return l === r;
    if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken) return l !== r;
    return BINARY[op] && isPrimitive(l) && isPrimitive(r) ? BINARY[op](l as never, r as never) : stop();
  }
  /** `run.count > 0`: what it gives is not known, and it is the same each time. */
  private told(x: ts.BinaryExpression, l: unknown, r: unknown): Told {
    const op = x.operatorToken.kind;
    if (!(BINARY[op] || op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken || SOMETIMES.has(op))) return stop();
    const text = (v: unknown) => (v instanceof Told ? v.text : isPrimitive(v) ? (typeof v === "string" ? JSON.stringify(v) : Object.is(v, -0) ? "-0" : String(v)) : stop());
    const at = [l, r].flatMap((v) => (v instanceof Told ? [...v.at] : []));
    return new Told(`(${text(l)} ${x.operatorToken.getText()} ${text(r)})`, new Map(at.map(([key]) => [key, Math.min(...at.filter(([k]) => k === key).map(([, n]) => n))])));
  }
  /** What a call answers. What is only there later is waited for at once: what runs in between is not known. */
  private answer(x: ts.CallExpression, names: Names, depth: number): unknown {
    const out = this.called(x, names, depth);
    const p = outer(x).parent;
    return out instanceof Later && !(ts.isAwaitExpression(p) || ts.isReturnStatement(p) || ts.isArrowFunction(p)) ? stop() : out;
  }
  private called(x: ts.CallExpression, names: Names, depth: number): unknown {
    const callee = skipOuter(x.expression);
    const args = () => x.arguments.map((y) => this.value(y, names, depth));
    const given = (f: Closure | FnNode, xs: readonly unknown[]) => (f instanceof Closure ? this.call(f.fn, xs, f.names, depth + 1) : this.call(f, xs, undefined, depth + 1));
    if (!ts.isPropertyAccessExpression(callee)) {
      const s = ts.isIdentifier(callee) ? this.a.symbolOf(callee) : undefined;
      const held = s && names.get(s);
      const f = held instanceof Closure ? held : readFn(this.a, callee);
      return f ? given(f, args()) : stop();
    }
    const name = callee.name.text;
    if (callee.questionDotToken) return stop();
    if (this.isGlobal(callee.expression, "Object", "Array", "Promise")) {
      const all = args();
      const [v] = all;
      const of = `${(skipOuter(callee.expression) as ts.Identifier).text}.${name}`;
      if (all.length !== 1) return stop();
      if (of === "Array.from") return this.list(v);
      // (Two that wait run in turns.)
      if (of === "Promise.all") return new Later(this.list(v).map((y) => (y instanceof Later ? stop() : y)));
      if (!isRecord(v)) return stop();
      return of === "Object.keys" ? Object.keys(v) : of === "Object.values" ? Object.values(v) : of === "Object.entries" ? Object.entries(v) : stop();
    }
    const on = this.value(callee.expression, names, depth);
    if (on instanceof Known) {
      const f = on.of.is === "entry" ? this.outside!.member(on.of.key, name) : undefined;
      return f ? given(f, args()) : stop();
    }
    if (!isList(on) || (Array.isArray(on) && on.length > LOOPS)) return stop();
    const xs = args();
    const [f, second] = xs;
    if (CHANGES.has(name)) this.changes();
    if (f instanceof Closure) {
      if (!EACH.has(name) || xs.length !== 1 || !(Array.isArray(on) || name === "forEach")) return stop();
      const each = (...ys: unknown[]): unknown => {
        const y = given(f, ys);
        return y instanceof Later ? stop() : y;
      };
      if (!Array.isArray(on) || name === "forEach") return void on.forEach((y: unknown, i: unknown) => void each(y, i, on));
      if (name === "map") return on.map((y, i) => each(y, i, on));
      // (What is not known may be a list, whose things it takes.)
      if (name === "flatMap") {
        return on.flatMap((y, i) => {
          const z = each(y, i, on);
          return isPrimitive(z) || isList(z) || isRecord(z) ? z : stop();
        });
      }
      const is = (y: unknown, i: number) => this.truth(each(y, i, on));
      return name === "some" ? on.some(is) : name === "every" ? on.every(is) : on.filter(is);
    }
    // What is read of a mutation's may be put at the end of a list, or under a key that is known, and taken from there: no more is asked of a list that has one.
    if (Array.isArray(on) && name === "push" && xs.length === 1) return on.push(f);
    if (on instanceof Map && name === "set" && xs.length === 2 && isKnown(f)) return on.set(f, second);
    if (on instanceof Map && name === "get" && xs.length === 1 && isKnown(f) && isKnown([...on.keys()])) return on.get(f);
    if (on instanceof Map && ITERATORS.has(name) && !xs.length) return new Iter(on[name as "keys"]());
    if (!METHODS.some(([type, names]) => on instanceof type && names.has(name)) || !isKnown(on) || !isKnown(xs)) return stop();
    const out = (on as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!(...xs);
    return ITERATORS.has(name) ? new Iter(out as Iterable<unknown>) : out;
  }
  /** A name of the language: `Object`, that no declaration of the app or import is. */
  private isGlobal(e: ts.Expression, ...names: string[]): boolean {
    const x = skipOuter(e);
    const s = ts.isIdentifier(x) && names.includes(x.text) ? this.a.checker.getSymbolAtLocation(x) : undefined;
    return !!s && !(s.flags & ts.SymbolFlags.Alias) && !!s.declarations?.length && s.declarations.every((d) => d.getSourceFile().isDeclarationFile && !this.a.inProject(d));
  }
}

/** Whether a function given a `ctx` and a value that nothing used does nothing. `args`: which of the two each argument is. */
export function isIdle(a: Analysis, fn: FnNode, args: ReadonlyArray<"ctx" | "state">, fresh: Fresh): boolean {
  try {
    new Run(a).call(fn, args.map((x) => (x === "ctx" ? CTX : structuredClone(fresh))));
    return true;
  } catch {
    return false;
  }
}

/** What `onSuccess` works out for itself around the flushes: names of its own, and what it puts in them. */
export class Watch {
  private readonly a: Analysis;
  private readonly run: Run;
  private readonly names: Names = new Map();
  constructor(a: Analysis, outside: Outside) {
    this.a = a;
    this.run = new Run(a, outside);
  }
  get compared(): readonly Compared[] {
    return this.run.compared;
  }
  private tried<T>(work: () => T): { v: T } | undefined {
    const before = this.run.compared.length;
    try {
      return { v: work() };
    } catch {
      this.run.compared.length = before;
      return undefined;
    }
  }
  /** `const late = …` */
  declares(d: ts.VariableDeclaration): boolean {
    const s = ts.isIdentifier(d.name) && d.initializer ? this.a.checker.getSymbolAtLocation(d.name) : undefined;
    const got = s && this.tried(() => this.run.value(d.initializer!, this.names, 0));
    if (got) this.names.set(s, got.v);
    return !!got;
  }
  /** `seen.set(key, …)`, of a name of its own. */
  puts(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const callee = ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
    const s = callee && ts.isPropertyAccessExpression(callee) && CHANGES.has(callee.name.text) ? this.a.symbolOf(skipOuter(callee.expression)) : undefined;
    return !!s && this.names.has(s) && !!this.tried(() => this.run.value(x, this.names, 0));
  }
  /** Whether a test says no, whatever the mutation kept. */
  isNever(e: ts.Expression): boolean {
    const got = this.tried(() => this.run.value(e, this.names, 0));
    return !!got && isPrimitive(got.v) && !got.v;
  }
  /** Whether a list is empty, whatever the mutation kept. */
  isNothing(e: ts.Expression): boolean {
    const got = this.tried(() => this.run.value(e, this.names, 0));
    return !!got && Array.isArray(got.v) && !got.v.length;
  }
}
