// What a convex-helpers builder keeps while a mutation runs, for its triggers to fill and its `onSuccess` to write out →
// `defineTxnState` (#240, docs/design/txn-state.md §3 "Codemod mapping"):
//
//   input: async (ctx) => {
//     const touched = new Set<Id<"books">>();
//     return { ctx: triggers.wrapDB({ ...ctx, touched }), args: {}, onSuccess: async () => { await reindex(ctx, touched); } };
//   }
//
// Each value is a key of the literal given to `wrapDB` that a trigger reads. It becomes a state when all of this is read:
//
// - What makes it is a value of the language and nothing else: literals, `new Set/Map/Array(…)` of such, or a function whose whole
//   body is one `return` of those (`plain`).
// - `onSuccess` does nothing but flush them, each once, one after the other: `await f(ctx, value)`, or a loop over the record
//   that makes them (`await RUNS[k].flush(ctx, ctx[k])`), there or in a function that is read with what the call gives it: a loop is each
//   of its keys in turn. A check of one value after its flush (`if (touched.size) throw …`) stays, word for word, at the end of that flush.
// - A check after them that only finds what was added to one after its flush, and then only throws or logs, goes: Ember throws. What it
//   compares is run (`Watch`, fresh.ts). Then a value, or a part of it, may be nowhere that no `ctx` leads to (`keepsRun`).
// - A flush reads nothing of `ctx` that a builder added, but for these.
// - Where the flush of a value that nothing used may do something (fresh.ts), the builder asks for it itself, in a `.use()`: in Convex
//   `onSuccess` ran in each of its mutations.
// - Every `ctx.<key>` of the app is a read, in a converted file, and a `ctx` that has them is only used by a member's name, or handed to
//   functions that are followed (trigger-writes.ts, `strayUse`). Two answers to one question: that one follows the values, and
//   `readsOf` looks at every member of that name in the app, where a type may say that it could be one, and never that a value is none.
//
// Each is a list of what is accepted. Anything else is a reason, and the builder refuses as before (builders.ts).

import ts from "typescript";
import { inType, isAsync, isFnNode, keyOf, norm, paramsOf, skipOuter, usesArguments, type Analysis, type FnNode } from "./analyze.ts";
import { CUSTOM_BUILDERS } from "./apis.ts";
import { isIdle, Watch, type Compared, type Fresh } from "./fresh.ts";
import { Packaged } from "./packaged.ts";
import { readsOutside, strayUse } from "./trigger-writes.ts";
import { appStates, constantOf, freshName, isAssigned, isTopLevel, madeWith, onlyDecl, outer, readFn, triggerFns, triggerReads, usedApart, usesOf, writtenBy } from "./builders.ts";

export interface State {
  key: string;
  /** The constant it becomes. */
  name: string;
  /** Its declaration goes before this statement (`after`: after it). */
  at: ts.Statement;
  after: boolean;
  create: string;
  /** `(ctx, value) => …` */
  flush?: string;
  order?: number;
  /** Its flush does something also when nothing used it: the builder asks for it, so that it runs in each of its mutations. */
  always?: boolean;
}
export interface BuilderStates {
  states: State[];
  /** What the builder does not do any more: nothing in it is read, and it is taken out where the builder stays. */
  gone: ReadonlySet<ts.Node>;
  /** The functions that flush, which parameter of each is `ctx`, and the `Triggers` whose triggers that `ctx` fires in Convex. */
  flushes: Array<{ fn: FnNode; at: number; fires: ts.VariableDeclaration | false }>;
  /** The check of what was added after a flush, that Ember does itself, and the keys a later flush may add to. */
  late?: { at: ts.Node; adds: readonly string[] };
  /** The keys that `onSuccess` checks after the flush of another: nothing may hold one of these besides the `ctx`. */
  checked: ReadonlySet<string>;
  /** `withRuns(ctx).ctx`, in a function that only tests call. */
  tests: readonly ForTests[];
  /** Nothing else is left of the builder. */
  whole: boolean;
}
type Result = BuilderStates | { why: string };
export interface ForTests {
  at: ts.PropertyAccessExpression;
  ctx: ts.Identifier;
  fn: FnNode;
}

/** `ctx.<key>`, and the parameters whose written type has it. */
export interface StateReads {
  reads: ts.PropertyAccessExpression[];
  params: ts.ParameterDeclaration[];
}

const WHY = {
  create: (key: string) => `what makes \`${key}\` is more than literals and \`new Set()\`, \`new Map()\` or \`new Array()\` of them, there or in a function whose whole body is one \`return\` of that: it would run at another time, or not at all`,
  over: (what: string) => `\`${what}\` in the literal given to \`wrapDB\` may add, or replace, what the triggers read: write each key there`,
  used: (key: string) => `\`input\` uses \`${key}\` for more than its \`ctx\` and \`onSuccess\``,
  flush: (what: string) => `in \`onSuccess\`, \`${what}\` is not a call that flushes one of them, always, with its \`ctx\` and its value`,
  late: (what: string) => `in \`onSuccess\`, \`${what}\` asks whether something was added after a flush, and does more then than \`throw\` or \`console\`: in Ember such a mutation always fails (\`TxnStateFlushed\`)`,
  stored: (key: string, what: string, where: string) => `\`${what}\` (${where}) puts \`${key}\`, or a part of it, where it may be used after its flush: what is added to it by another way than \`ctx.${key}\` is not seen in Ember, and \`onSuccess\` checks for that. Take it from \`ctx\` where it is used`,
  check: (what: string) => `in \`onSuccess\`, \`${what}\` is a check that cannot be kept in the flush of one value: it must come after that flush, ask only about that value (a comparison with a literal, or a function that returns one), not hold for a value that nothing used, and \`throw new Error("…")\``,
  reads: (what: string, field: string) => `\`${what}\` reads ${field} of its \`ctx\`, which Convex does not give it and a builder may: a flush has the \`ctx\` of every mutation`,
  use: (what: string, where: string) => `\`${what}\` (${where}) uses a \`ctx\` that has it in a way that is neither a read that can be rewritten, nor another member's name, nor an argument of functions that are followed`,
  packaged: (what: string, where: string) => `\`${what}\` (${where}) gives a \`ctx\` that has it to a package that may run a function of the app with it, or give it back: write each thing that the app gives that package in place, or in a constant that nothing else uses: a text or a number, or a literal of them. No type is enough (a \`{ name: string }\` may have a callback too). And where its answer is handed on whole, it may be an object of the app too: write the options in the call, or read the members of the answer (\`const { ok } = …\`)`,
  hidden: "not every function built with it can be seen",
  apart: (what: string, where: string) => `\`${what}\` (${where}) uses the function that makes it for something else than the \`input\` of a builder: what calls it by itself is given a \`ctx\` of its own, and says itself whether \`onSuccess\` runs`,
  twice: (key: string) => `\`onSuccess\` flushes \`${key}\` more than once`,
  shape: "`input` does not return one object literal, with what it keeps in the literal given to `wrapDB`",
  several: (key: string) => `another builder adds \`${key}\` too: make both from one \`{ args, input }\``,
  read: (key: string, where: string) => `\`${key}\` is used at ${where} in a way that is not a read of \`ctx.${key}\``,
  refills: (key: string, what: string, own: boolean) => `\`${what}\`, or a trigger that its writes run, uses \`${key}\` ${own ? "while it is" : "after it was"} flushed. In Convex nothing writes out what is added then, and in Ember every such call fails (\`TxnStateFlushed\`): write to a table without that trigger${own ? "" : `, or flush \`${key}\` last`}`,
  outside: (key: string, where: string, by: string) => `\`ctx.${key}\` is read at ${where} for ${by} too, which is no mutation: only a mutation has \`ctx.txn\``,
  files: (key: string) => `what makes \`${key}\` and what flushes it are not in one module`,
};

/** The object literal of an expression, or of the constant it names. */
const literalOf = (a: Analysis, e: ts.Expression): ts.ObjectLiteralExpression | undefined => {
  const x = skipOuter(e);
  const y = ts.isIdentifier(x) ? constantOf(a, x) : x;
  const o = y && skipOuter(y);
  return o && ts.isObjectLiteralExpression(o) ? o : undefined;
};
const valueOf = (p: ts.ObjectLiteralElementLike): ts.Expression | undefined => (ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined);
const statementOf = (n: ts.Node): ts.Statement => {
  let x = n;
  while (!ts.isSourceFile(x.parent)) x = x.parent;
  return x as ts.Statement;
};
/** The one expression a function answers. */
const answerOf = (a: Analysis, fn: FnNode): ts.Expression | undefined => {
  const all = a.returnsOf(fn);
  return all.length === 1 && all[0] ? all[0] : undefined;
};
/** The expression that is all a function does. */
const wholeOf = (fn: FnNode): ts.Expression | undefined => {
  if (!fn.body || isAsync(fn) || fn.asteriskToken || usesArguments(fn)) return undefined;
  if (!ts.isBlock(fn.body)) return fn.body;
  const [only, more] = fn.body.statements;
  return only && !more && ts.isReturnStatement(only) ? only.expression : undefined;
};
/** What a name or an expression is, while `onSuccess` is read. */
type Value =
  | { is: "ctx"; fires: boolean }
  /** The object that has all of them. */
  | { is: "all" }
  | { is: "value"; key: string }
  /** The record of `{ create, flush }`, one entry of it, its keys, its entries, one key, one `[key, entry]`. */
  | { is: "record" | "keys" | "entries"; of: ts.VariableDeclaration }
  | { is: "entry" | "key" | "pair"; of: ts.VariableDeclaration; key: string };
type Scope = Map<ts.Symbol, Value>;

/** One flush. `callee(args)`: what flushes it; `checks`: what follows it there, with the names of the module that they use (`names`). */
interface Flush {
  key: string;
  callee: string;
  args: ReadonlyArray<"ctx" | "state">;
  checks: Array<(state: string) => string>;
  names: Set<string>;
  at: ts.Statement;
  fn: FnNode;
  arg: number;
  fires: boolean;
}

class Maker {
  readonly gone = new Set<ts.Node>();
  readonly made = new Map<string, { create: string; at: ts.Statement; after: boolean; fresh: Fresh }>();
  /** Its flushes in their order. */
  readonly order: Flush[] = [];
  why: string | undefined;
  /** The check of what was added after a flush: the first statement of it that would do something. */
  late: ts.Node | undefined;
  /** The keys whose check moves to the end of their own flush, from after that of another. */
  readonly moved = new Set<string>();
  /** What it compares. */
  readonly compared: readonly Compared[];
  private readonly watch: Watch;
  /** The scope of the statement that is read. */
  private scope: Scope = new Map();
  /** The functions read whose code asks a `ctx` for one of them. */
  private readonly ofCtx = new Set<FnNode>();
  private reading: FnNode | undefined;
  /** The constants of `input` that hold a value of a key, or all those of a record. */
  private readonly held = new Map<ts.Symbol, string | "all">();
  private readonly helpers = new Set<FnNode>();
  private readonly a: Analysis;
  constructor(a: Analysis) {
    this.a = a;
    this.watch = new Watch(a, {
      is: (e) => {
        const v = this.value(e, this.scope);
        if (!v || v.is === "pair") return undefined;
        // (`ctx[key]`, of the wrapped one.)
        if (v.is === "ctx") return { is: v.fires ? "all" : "ctx" };
        if (v.is === "entry" || v.is === "key" || v.is === "value") return { is: v.is as "key", key: v.key };
        if (v.is !== "keys" && v.is !== "entries") return { is: v.is as "all" };
        const keys = this.keysOf(v.of);
        return keys && { is: v.is, keys };
      },
      member: (key, name) => {
        const of = this.record;
        return of && this.member(of, key, name);
      },
      done: (key) => ({ count: this.order.length, own: this.order.some((o) => o.key === key) }),
    });
    this.compared = this.watch.compared;
  }
  /** The record they are made from, when there is one. */
  private record: ts.VariableDeclaration | undefined;
  private fail(why: string): undefined {
    this.why ??= why;
    return undefined;
  }

  // ------------------------------------------------------------------------------------------------ what makes them

  /** Whether an expression means the same at the top level of its module. */
  private hoists(e: ts.Expression): boolean {
    let ok = true;
    const visit = (n: ts.Node): void => {
      if (n.kind === ts.SyntaxKind.ThisKeyword || ts.isAwaitExpression(n) || (isFnNode(n) && isAsync(n))) ok = false;
      const member = (ts.isPropertyAccessExpression(n.parent) || ts.isPropertyAssignment(n.parent) || ts.isMethodDeclaration(n.parent) || ts.isQualifiedName(n.parent)) && (n.parent as { name?: ts.Node; right?: ts.Node }).name === n;
      if (ts.isIdentifier(n) && !member) {
        const d = this.a.symbolOf(n)?.declarations?.[0];
        const inside = !!d && d.getSourceFile() === e.getSourceFile() && d.pos >= e.pos && d.end <= e.end;
        if (d && !inside && d.getSourceFile() === e.getSourceFile() && !isTopLevel(d) && !ts.isImportSpecifier(d) && !ts.isImportClause(d) && !ts.isNamespaceImport(d)) ok = false;
      }
      ts.forEachChild(n, visit);
    };
    visit(e);
    return ok;
  }
  /** A name of the language: `Set`, that no declaration of the app or import is. */
  private isGlobal(e: ts.Expression, ...names: string[]): boolean {
    const s = ts.isIdentifier(e) && names.includes(e.text) ? this.a.checker.getSymbolAtLocation(e) : undefined;
    return !!s && !(s.flags & ts.SymbolFlags.Alias) && !!s.declarations?.length && s.declarations.every((d) => d.getSourceFile().isDeclarationFile && !this.a.inProject(d));
  }
  /**
   * The value an expression makes, when that is all it does and it makes another each time: literals, `new Set/Map/Array(…)` of
   * such, a call of a function whose whole body is one `return` of those.
   */
  private plain(e: ts.Expression, depth = 0): { fresh: Fresh } | undefined {
    const x = skipOuter(e);
    if (depth > 8) return undefined;
    if (ts.isStringLiteralLike(x)) return { fresh: x.text };
    if (ts.isNumericLiteral(x)) return { fresh: Number(x.text) };
    if (x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword) return { fresh: x.kind === ts.SyntaxKind.TrueKeyword };
    if (x.kind === ts.SyntaxKind.NullKeyword) return { fresh: null };
    if (ts.isIdentifier(x)) return x.text === "undefined" ? { fresh: undefined } : undefined;
    if (ts.isPrefixUnaryExpression(x)) return x.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(x.operand) ? { fresh: -Number(x.operand.text) } : undefined;
    const list = (xs: readonly ts.Expression[]): Fresh[] | undefined => {
      const all = xs.map((y) => (ts.isSpreadElement(y) || ts.isOmittedExpression(y) ? undefined : this.plain(y, depth + 1)));
      return all.every((y) => y !== undefined) ? all.map((y) => y.fresh) : undefined;
    };
    if (ts.isArrayLiteralExpression(x)) {
      const all = list(x.elements);
      return all && { fresh: all };
    }
    if (ts.isObjectLiteralExpression(x)) {
      const out: { [key: string]: Fresh } = {};
      for (const p of x.properties) {
        const key = keyOf(p.name);
        const v = ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) ? this.plain(p.initializer, depth + 1) : undefined;
        if (!v || key === undefined || key === "__proto__") return undefined;
        out[key] = v.fresh;
      }
      return { fresh: out };
    }
    if (ts.isNewExpression(x) && this.isGlobal(x.expression, "Set", "Map", "Array")) {
      const all = list(x.arguments ?? []);
      try {
        return all && { fresh: Reflect.construct({ Set, Map, Array }[x.expression.getText()]!, all) as Fresh };
      } catch {
        return undefined; // (`new Set(1)` throws: each call would.)
      }
    }
    if (!ts.isCallExpression(x) || x.arguments.length || x.questionDotToken) return undefined;
    const callee = skipOuter(x.expression);
    // (`RUNS.words.create()`)
    const on = ts.isPropertyAccessExpression(callee) && !callee.questionDotToken ? this.value(callee.expression, new Map()) : undefined;
    const f = on?.is === "entry" ? this.member(on.of, on.key, (callee as ts.PropertyAccessExpression).name.text) : readFn(this.a, callee);
    return f && this.plainFn(f, depth);
  }
  private plainFn(f: FnNode, depth = 0): { fresh: Fresh } | undefined {
    const whole = paramsOf(f).length ? undefined : wholeOf(f);
    return whole && this.plain(whole, depth + 1);
  }
  /** A key and what makes its value, as `input` or a function without parameters writes it. */
  private make(key: string, e: ts.Expression, type?: ts.TypeNode): void {
    const value = this.plain(e);
    // (One of its types may be a name of the function's own.)
    if (this.made.has(key) || !value || !this.hoists(e)) return void this.fail(WHY.create(key));
    const body = ts.isObjectLiteralExpression(skipOuter(e)) ? `(${e.getText()})` : e.getText();
    this.made.set(key, { create: `()${type ? `: ${type.getText()}` : ""} => ${body}`, at: statementOf(e), after: false, ...value });
  }

  /** The keys of the literal given to `wrapDB`: those the triggers read. */
  keys(o: ts.ObjectLiteralExpression, wanted: ReadonlySet<string>, ctx: ts.Symbol | undefined): void {
    for (const p of o.properties) {
      if (ts.isSpreadAssignment(p)) {
        const x = skipOuter(p.expression);
        if (ctx && this.a.symbolOf(x) === ctx) continue;
        const plain = literalOf(this.a, x)?.properties.map((y) => keyOf(y.name));
        // (`...more`, after it, may put another in its place.)
        if (plain && !plain.some((k) => k === undefined || wanted.has(k))) continue;
        const init = ts.isIdentifier(x) ? constantOf(this.a, x) : undefined;
        const from = init ? skipOuter(init) : x;
        // `const runs = { touched: new Set() }`
        if (plain?.every((k) => k !== undefined && wanted.has(k)) && plain.length && ts.isObjectLiteralExpression(from) && init && !isTopLevel(onlyDecl(this.a, x as ts.Identifier)!)) {
          this.all(from);
          this.gone.add(p);
          this.hold(x as ts.Identifier, "all");
          continue;
        }
        const unknown = () => void this.fail(WHY.over(norm(p, 40)));
        if (!ts.isCallExpression(from) || from.arguments.length) {
          unknown();
          continue;
        }
        const f = readFn(this.a, from.expression);
        const answer = f && !paramsOf(f).length && !isAsync(f) ? answerOf(this.a, f) : undefined;
        // (One that makes none of them is the builder's own.)
        const named = answer && literalOf(this.a, answer)?.properties.map((y) => keyOf(y.name));
        if (named && !named.some((k) => k === undefined || wanted.has(k))) continue;
        const keys = answer && this.all(answer);
        if (!f || !keys?.some((k) => wanted.has(k))) {
          unknown();
          continue;
        }
        if (wholeOf(f) !== answer) this.fail(WHY.create(keys.find((k) => wanted.has(k))!));
        if (keys.some((k) => !wanted.has(k))) for (const k of keys) (wanted as Set<string>).add(k);
        this.helpers.add(f);
        this.gone.add(p);
        if (init) this.hold(x as ts.Identifier, "all");
        continue;
      }
      const key = keyOf(p.name);
      if (key === undefined || !wanted.has(key)) continue;
      const value = valueOf(p);
      const x = value && skipOuter(value);
      const d = x && ts.isIdentifier(x) ? onlyDecl(this.a, x) : undefined;
      this.gone.add(p);
      // A constant of `input` that holds it. (One of the module is shared by every mutation.)
      if (d && ts.isVariableDeclaration(d) && !isTopLevel(d) && constantOf(this.a, x as ts.Identifier)) {
        this.make(key, d.initializer!, d.type);
        this.hold(x as ts.Identifier, key);
      } else if (value && !(x && ts.isIdentifier(x))) this.make(key, value);
      else this.fail(WHY.create(key));
    }
  }
  private hold(id: ts.Identifier, key: string): void {
    const d = onlyDecl(this.a, id) as ts.VariableDeclaration;
    const s = this.a.checker.getSymbolAtLocation(d.name);
    const st = d.parent.parent;
    if (!s || !ts.isVariableStatement(st) || st.declarationList.declarations.length !== 1) return void this.fail(WHY.create(key));
    this.held.set(s, key);
    this.gone.add(st);
  }
  /** Each constant is read by the literal and by `onSuccess`, and nowhere else. */
  heldElsewhere(within: readonly ts.Node[]): void {
    for (const [s, key] of this.held) for (const u of usesOf(this.a, (s.valueDeclaration as ts.VariableDeclaration).name) ?? [s.valueDeclaration!]) if (!within.some((w) => w.getSourceFile() === u.getSourceFile() && w.pos <= u.pos && u.end <= w.end)) this.fail(WHY.used(key === "all" ? u.getText() : key));
  }

  /** `Object.fromEntries(Object.keys(RUNS).map((k) => [k, RUNS[k].create()]))`, or a literal: the keys it answers. */
  private all(e: ts.Expression): string[] | undefined {
    const o = literalOf(this.a, e);
    if (o) {
      const keys = o.properties.map((p) => keyOf(p.name));
      if (keys.some((k) => k === undefined)) return undefined;
      for (const p of o.properties) {
        const v = valueOf(p);
        if (v) this.make(keyOf(p.name)!, v);
        else this.fail(WHY.create(keyOf(p.name)!));
      }
      return keys as string[];
    }
    const from = this.libraryCall(e, "fromEntries");
    const map = from && skipOuter(from);
    if (!map || !ts.isCallExpression(map) || map.arguments.length !== 1) return undefined;
    const callee = skipOuter(map.expression);
    const f = readFn(this.a, map.arguments[0]!);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "map" || !f || isAsync(f)) return undefined;
    const list = this.value(callee.expression, new Map());
    const answer = wholeOf(f);
    const pair = answer && skipOuter(answer);
    if (!list || (list.is !== "keys" && list.is !== "entries") || paramsOf(f).length !== 1 || !pair || !ts.isArrayLiteralExpression(pair) || pair.elements.length !== 2) return undefined;
    const keys = this.keysOf(list.of);
    if (!keys) return undefined;
    for (const key of keys) {
      const scope: Scope = new Map();
      this.bind(paramsOf(f)[0]!.name, { is: list.is === "keys" ? "key" : "pair", of: list.of, key }, scope);
      const [k, v] = pair.elements.map(skipOuter) as [ts.Expression, ts.Expression];
      const at = this.value(k, scope);
      const made = ts.isCallExpression(v) && !v.arguments.length ? skipOuter(v.expression) : undefined;
      const member = made && ts.isPropertyAccessExpression(made) && this.value(made.expression, scope)?.is === "entry" ? made.name.text : undefined;
      const fn = member === undefined ? undefined : this.member(list.of, key, member);
      const value = fn && this.plainFn(fn);
      if (at?.is !== "key" || !fn) return undefined;
      if (!value) return this.fail(WHY.create(key)), keys;
      this.made.set(key, { create: `() => ${entryText(list.of, key)}.${member}()`, at: statementOf(list.of), after: true, ...value });
    }
    return keys;
  }
  /** `Object.keys(x)` → x */
  private libraryCall(e: ts.Expression, name: string): ts.Expression | undefined {
    const x = skipOuter(e);
    if (!ts.isCallExpression(x) || x.arguments.length !== 1) return undefined;
    const callee = skipOuter(x.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== name || !ts.isIdentifier(callee.expression) || callee.expression.text !== "Object") return undefined;
    const d = this.a.declOf(callee.expression);
    if (d && this.a.inProject(d)) return undefined;
    return x.arguments[0];
  }
  /** What a record of the module is: a literal, also under `Object.freeze`. */
  private recordIn(e: ts.Expression): ts.ObjectLiteralExpression | undefined {
    return literalOf(this.a, this.libraryCall(e, "freeze") ?? e);
  }
  /** The keys of a record of the module, in its order; undefined when some cannot be read. */
  private keysOf(d: ts.VariableDeclaration): string[] | undefined {
    const o = this.recordIn(d.initializer!);
    const keys = o?.properties.map((p) => keyOf(p.name));
    // (Numbers go first, whatever the order they are written in.)
    if (!keys?.length || !keys.every((k) => k !== undefined && !/^\d/.test(k)) || new Set(keys).size !== keys.length || !this.isOnlyRead(d)) return undefined;
    this.record ??= d;
    return this.record === d ? (keys as string[]) : undefined;
  }
  private readonly read = new Map<ts.Node, boolean>();
  /** Whether nothing changes a record of the module, or a list of its keys: each use is one of these. */
  private isOnlyRead(d: ts.VariableDeclaration, depth = 0): boolean {
    const known = this.read.get(d);
    if (known !== undefined) return known;
    this.read.set(d, true);
    const isRead = (u: ts.Node): boolean => {
      const x = outer(u);
      const p = x.parent;
      if (inType(u) || ts.isExportAssignment(p)) return true;
      if (isAssigned(x) || ts.isDeleteExpression(p)) return false;
      if (ts.isForOfStatement(p) || ts.isSpreadElement(p)) return p.expression === x;
      // `RUNS[key].flush(…)`, `KEYS.map(…)`: a function of it is called, a member of an entry is read.
      if (ts.isPropertyAccessExpression(p) || (ts.isElementAccessExpression(p) && p.expression === x)) {
        const m = outer(p);
        if (ts.isCallExpression(m.parent) && m.parent.expression === m) return !ts.isPropertyAccessExpression(p) || !CHANGES_LIST.has(p.name.text);
        return isRead(p);
      }
      if (ts.isVariableDeclaration(p)) return p.initializer === x && isConstant(p) && (ts.isObjectBindingPattern(p.name) || (ts.isIdentifier(p.name) && depth < 4 && this.isOnlyRead(p, depth + 1)));
      if (!ts.isCallExpression(p)) return ts.isBinaryExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isIfStatement(p) || ts.isTemplateSpan(p);
      // `Object.keys(RUNS)`, whose list is another, and an argument of a function that only does such with it.
      if (["keys", "entries", "values"].some((name) => this.libraryCall(p, name) === x)) {
        const list = outer(p).parent;
        return !ts.isVariableDeclaration(list) || (ts.isIdentifier(list.name) && isConstant(list) && depth < 4 && this.isOnlyRead(list, depth + 1));
      }
      const f = readFn(this.a, p.expression);
      const at = f && paramsOf(f)[p.arguments.indexOf(x as ts.Expression)];
      return !!at && depth < 8 && !p.arguments.some(ts.isSpreadElement) && ts.isIdentifier(at.name) && !at.dotDotDotToken && !usesArguments(f) && this.readOnly(at, isRead);
    };
    const ok = this.readOnly(d, isRead);
    this.read.set(d, ok);
    return ok;
  }
  private readOnly(d: ts.VariableDeclaration | ts.ParameterDeclaration, isRead: (u: ts.Node) => boolean): boolean {
    if (ts.isParameter(d)) {
      if (this.read.has(d)) return this.read.get(d)!;
      this.read.set(d, true);
    }
    const ok = !!usesOf(this.a, d.name)?.every(isRead);
    if (ts.isParameter(d)) this.read.set(d, ok);
    return ok;
  }
  /** `RUNS[key].flush`: `{ create, flush }`, or what a function that gives back its argument is given. */
  private member(d: ts.VariableDeclaration, key: string, name: string): FnNode | undefined {
    const p = this.recordIn(d.initializer!)?.properties.find((x) => keyOf(x.name) === key);
    let v = p && valueOf(p);
    const call = v && skipOuter(v);
    if (call && ts.isCallExpression(call) && call.arguments.length === 1) {
      const f = readFn(this.a, call.expression);
      const back = f && paramsOf(f).length === 1 && !paramsOf(f)[0]!.initializer && !paramsOf(f)[0]!.dotDotDotToken ? wholeOf(f) : undefined;
      if (!f || !back || !ts.isIdentifier(skipOuter(back)) || this.a.symbolOf(skipOuter(back)) !== this.a.checker.getSymbolAtLocation(paramsOf(f)[0]!.name)) return undefined;
      v = call.arguments[0];
    }
    // (`...more` or a second one of that name may be the one that runs, and so may what is put in a constant that something else uses.)
    const x = v && skipOuter(v);
    if (x && ts.isIdentifier(x) && usesOf(this.a, x)?.length !== 1) return undefined;
    const all = x && literalOf(this.a, x)?.properties;
    const names = all?.map((y) => keyOf(y.name));
    if (!all || names!.includes(undefined) || new Set(names).size !== names!.length) return undefined;
    const m = all.find((y) => keyOf(y.name) === name);
    if (!m) return undefined;
    if (ts.isMethodDeclaration(m)) return m.asteriskToken ? undefined : m;
    const e = valueOf(m);
    return e && readFn(this.a, e);
  }

  // ------------------------------------------------------------------------------------------------ what flushes them

  private bind(name: ts.BindingName, v: Value | undefined, scope: Scope): void {
    const set = (n: ts.Node, x: Value | undefined) => {
      const s = this.a.checker.getSymbolAtLocation(n);
      if (s && x) scope.set(s, x);
    };
    if (ts.isIdentifier(name)) return set(name, v);
    if (v?.is === "pair" && ts.isArrayBindingPattern(name)) {
      name.elements.forEach((x, i) => {
        if (ts.isBindingElement(x) && !x.initializer && !x.dotDotDotToken) this.bind(x.name, i === 0 ? { ...v, is: "key" } : i === 1 ? { ...v, is: "entry" } : undefined, scope);
      });
    }
  }
  private value(e: ts.Expression, scope: Scope, depth = 0): Value | undefined {
    const x = skipOuter(e);
    if (depth > 8) return undefined;
    if (ts.isIdentifier(x)) {
      const s = this.a.symbolOf(x);
      const known = s && scope.get(s);
      if (known) return known;
      const key = s && this.held.get(s);
      if (key) return key === "all" ? { is: "all" } : { is: "value", key };
      const d = onlyDecl(this.a, x);
      const init = constantOf(this.a, x);
      if (!init || !d) return undefined;
      return isTopLevel(d) && ts.isObjectLiteralExpression(skipOuter(this.libraryCall(init, "freeze") ?? init)) ? { is: "record", of: d as ts.VariableDeclaration } : this.value(init, scope, depth + 1);
    }
    for (const [name, is] of [["keys", "keys"], ["entries", "entries"]] as const) {
      const of = this.libraryCall(x, name);
      const r = of && this.value(of, scope, depth + 1);
      if (r) return r.is === "record" ? { is, of: r.of } : undefined;
    }
    if (!ts.isPropertyAccessExpression(x) && !ts.isElementAccessExpression(x)) return undefined;
    const by = ts.isPropertyAccessExpression(x) ? x.name.text : this.keyIn(x.argumentExpression, scope);
    if (by === undefined || x.questionDotToken) return undefined;
    const on = skipOuter(x.expression);
    const of = this.value(on, scope, depth + 1);
    // `runs[k]`, of the constant that holds all of them.
    if (of?.is === "all") return this.made.has(by) ? { is: "value", key: by } : undefined;
    if (of?.is === "ctx" && of.fires && this.made.has(by)) {
      if (this.reading) this.ofCtx.add(this.reading);
      return { is: "value", key: by };
    }
    if (of?.is === "record" && this.keysOf(of.of)?.includes(by)) return { is: "entry", of: of.of, key: by };
    return undefined;
  }
  private keyIn(e: ts.Expression, scope: Scope): string | undefined {
    const x = skipOuter(e);
    if (ts.isStringLiteralLike(x)) return x.text;
    const v = this.value(x, scope);
    return v?.is === "key" ? v.key : undefined;
  }

  /** Reads the statements of `onSuccess`, and of the functions it calls to flush: these forms, and no other. */
  run(fn: FnNode, scope: Scope, depth = 0): void {
    if (depth > 4 || !fn.body || fn.asteriskToken || usesArguments(fn)) return void this.fail(WHY.flush(norm(fn, 40)));
    const before = this.reading;
    this.reading = depth ? fn : undefined;
    this.body(fn.body, scope, depth);
    this.reading = before;
  }
  private body(body: ts.ConciseBody, scope: Scope, depth: number): void {
    if (!ts.isBlock(body)) return this.flush(body, scope, depth, true);
    const { statements } = body;
    for (const s of statements) {
      // (Anywhere else it ends the function, and what follows never runs.)
      if (ts.isReturnStatement(s) && s === statements.at(-1)) s.expression && this.flush(s.expression, scope, depth, true);
      else this.statement(s, scope, depth);
    }
  }
  private statement(s: ts.Statement, scope: Scope, depth: number): void {
    if (this.why || ts.isEmptyStatement(s)) return;
    this.scope = scope;
    if (ts.isExpressionStatement(s)) return this.watch.puts(s.expression) ? undefined : this.flush(s.expression, scope, depth, false);
    if (ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of s.declarationList.declarations) if (!ts.isIdentifier(d.name) || !d.initializer || !(this.value(d.initializer, scope) || this.watch.declares(d))) this.fail(WHY.flush(norm(s, 60)));
      return;
    }
    if (ts.isForOfStatement(s) && !s.awaitModifier && ts.isVariableDeclarationList(s.initializer) && s.initializer.flags & ts.NodeFlags.Const) {
      const list = this.value(s.expression, scope);
      const keys = list && (list.is === "keys" || list.is === "entries") ? this.keysOf(list.of) : undefined;
      // `for (const key of late) console.error(key);`
      if (!list && this.watch.isNothing(s.expression) && this.reports(s.statement, scope)) return void (this.late ??= s);
      if (!list || !keys) return void this.fail(WHY.flush(norm(s, 60)));
      for (const key of keys) {
        const inner: Scope = new Map(scope);
        this.bind(s.initializer.declarations[0]!.name, { is: list.is === "keys" ? "key" : "pair", of: (list as { of: ts.VariableDeclaration }).of, key }, inner);
        for (const x of ts.isBlock(s.statement) ? s.statement.statements : [s.statement]) this.statement(x, inner, depth);
      }
      return;
    }
    if (ts.isIfStatement(s)) {
      if (!this.watch.isNever(s.expression) || s.elseStatement) return this.check(s, scope);
      return this.reports(s.thenStatement, scope) ? void (this.late ??= s) : void this.fail(WHY.late(norm(s, 60)));
    }
    this.fail(WHY.flush(norm(s, 60)));
  }
  /** `if (process.env.VITEST) throw new Error(…); console.error(…);`: it only says so. */
  private reports(s: ts.Statement, scope: Scope): boolean {
    if (ts.isBlock(s)) return s.statements.every((x) => this.reports(x, scope));
    if (ts.isIfStatement(s)) return this.isQuiet(s.expression, scope) && this.reports(s.thenStatement, scope) && (!s.elseStatement || this.reports(s.elseStatement, scope));
    if (ts.isThrowStatement(s)) return this.isQuiet(s.expression, scope);
    if (ts.isVariableStatement(s)) return s.declarationList.declarations.every((d) => ts.isIdentifier(d.name) && !!d.initializer && this.isQuiet(d.initializer, scope));
    const call = ts.isExpressionStatement(s) ? skipOuter(s.expression) : undefined;
    const callee = call && ts.isCallExpression(call) ? skipOuter(call.expression) : undefined;
    return !!callee && ts.isPropertyAccessExpression(callee) && this.isGlobal(callee.expression, "console") && this.isQuiet(call!, scope);
  }
  /** Whether an expression does nothing but work something out: it waits for nothing, assigns nothing, has no `ctx` and calls only what is not the app's. */
  private isQuiet(e: ts.Node, scope: Scope): boolean {
    if (ts.isAwaitExpression(e) || ts.isDeleteExpression(e) || ts.isTaggedTemplateExpression(e) || isAssigned(e) || (isFnNode(e) && !ts.isArrowFunction(e))) return false;
    if (ts.isIdentifier(e)) {
      const s = this.a.symbolOf(e);
      if (s && (scope.get(s)?.is === "ctx" || this.a.ctxPath(e))) return false;
    }
    if (ts.isCallExpression(e) || ts.isNewExpression(e)) {
      const callee = skipOuter(e.expression);
      const d = this.a.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(callee) ? callee.name : callee)?.declarations;
      if (!d?.length || !d.every((x) => x.getSourceFile().isDeclarationFile && !this.a.inProject(x))) return false;
    }
    return ts.forEachChild(e, (x) => (this.isQuiet(x, scope) ? undefined : true)) !== true;
  }
  /** Whether what the flush `at` adds to `key` is seen by the check after it. */
  seesLate(key: string, at: number): boolean {
    return !!this.late && this.compared.some((c) => c.key === key && c.from <= at && c.to > at);
  }

  /** `if (RUNS[k].pending(ctx[k])) throw …`, once that value was flushed: the same words, at the end of its flush. */
  private check(s: ts.IfStatement, scope: Scope): void {
    const then = ts.isBlock(s.thenStatement) ? s.thenStatement.statements : [s.thenStatement];
    const thrown = then.length === 1 && ts.isThrowStatement(then[0]!) ? skipOuter(then[0].expression) : undefined;
    const keys = new Set<string>();
    const says = this.onFresh(s.expression, scope, keys);
    const [key] = keys;
    const flushed = this.order.find((o) => o.key === key);
    // (A value that nothing used is not flushed in Ember, so its check does not run: in Convex it must have passed.)
    const passes = !!says && !says.is && !s.elseStatement && keys.size === 1 && !!flushed;
    if (!passes || !thrown || !ts.isNewExpression(thrown) || !this.isGlobal(thrown.expression, "Error") || thrown.arguments?.length !== 1 || !this.isText(thrown.arguments[0]!, scope) || !this.isThere(s.expression, scope, flushed.at)) {
      // (A flush that depends on something is no check.)
      return void this.fail((thrown ? WHY.check : WHY.flush)(norm(s, 60)));
    }
    if (this.order.at(-1) !== flushed) this.moved.add(flushed.key);
    flushed.checks.push((state) => `if (${this.textOf(s.expression, scope, state)}) throw ${this.textOf(thrown, scope, state)};`);
    this.namesIn(s, scope, flushed.names);
  }
  /** What an expression says of values that nothing used, when it asks about them (`keys`) and nothing else. */
  private onFresh(e: ts.Expression, scope: Scope, keys: Set<string>, depth = 0): { is: Fresh } | undefined {
    const x = skipOuter(e);
    if (depth > 8) return undefined;
    const v = this.value(x, scope);
    if (v?.is === "value") {
      keys.add(v.key);
      return { is: this.made.get(v.key)?.fresh };
    }
    if (v) return undefined;
    const to = (y: ts.Expression) => this.onFresh(y, scope, keys, depth + 1);
    if (ts.isNumericLiteral(x)) return { is: Number(x.text) };
    if (ts.isStringLiteralLike(x)) return { is: x.text };
    if (x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword) return { is: x.kind === ts.SyntaxKind.TrueKeyword };
    if (ts.isPropertyAccessExpression(x) && !x.questionDotToken) {
      const on = to(x.expression)?.is;
      const name = x.name.text;
      if (on instanceof Set || on instanceof Map) return name === "size" ? { is: on.size } : undefined;
      if (Array.isArray(on)) return name === "length" ? { is: on.length } : undefined;
      return on && typeof on === "object" && Object.hasOwn(on, name) ? { is: on[name] } : undefined;
    }
    if (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken) {
      const on = to(x.operand);
      return on && { is: !on.is };
    }
    if (ts.isBinaryExpression(x)) {
      const [l, r] = [to(x.left), to(x.right)];
      const does = l && r ? COMPARES[x.operatorToken.kind] : undefined;
      return does && { is: does(l!.is as number, r!.is as number) };
    }
    if (!ts.isCallExpression(x) || x.questionDotToken) return undefined;
    const callee = skipOuter(x.expression);
    const on = ts.isPropertyAccessExpression(callee) ? this.value(callee.expression, scope) : undefined;
    const fn = on?.is === "entry" ? this.member(on.of, on.key, (callee as ts.PropertyAccessExpression).name.text) : ts.isIdentifier(callee) ? readFn(this.a, callee) : undefined;
    const whole = fn && wholeOf(fn);
    if (!whole || paramsOf(fn).length !== x.arguments.length || paramsOf(fn).some((p) => p.dotDotDotToken || p.initializer || !ts.isIdentifier(p.name))) return undefined;
    const given = x.arguments.map((y) => this.value(y, scope));
    if (given.some((y) => y?.is !== "value")) return undefined;
    const inner: Scope = new Map();
    paramsOf(fn).forEach((p, i) => this.bind(p.name, given[i], inner));
    return this.onFresh(whole, inner, keys, depth + 1);
  }
  /** What an error says: strings, and the keys of the record. */
  private isText(e: ts.Expression, scope: Scope): boolean {
    const x = skipOuter(e);
    if (ts.isStringLiteralLike(x) || this.value(x, scope)?.is === "key") return true;
    if (ts.isTemplateExpression(x)) return x.templateSpans.every((y) => this.isText(y.expression, scope));
    return ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken && this.isText(x.left, scope) && this.isText(x.right, scope);
  }
  /** Whether the functions of the app an expression names can be named where the state is. */
  private isThere(e: ts.Expression, scope: Scope, at: ts.Statement): boolean {
    let ok = true;
    const visit = (n: ts.Node): void => {
      if (ts.isExpression(n) && this.value(n, scope)) return;
      if (ts.isPropertyAccessExpression(n)) return visit(n.expression);
      if (ts.isIdentifier(n)) ok &&= !!this.topLevel(n) && n.getSourceFile() === at.getSourceFile();
      ts.forEachChild(n, visit);
    };
    visit(e);
    return ok;
  }
  /** The names that an expression asks its module for. */
  private namesIn(e: ts.Node, scope: Scope, to: Set<string>): void {
    const visit = (n: ts.Node): void => {
      const v = ts.isExpression(n) ? this.value(n, scope) : undefined;
      if (v?.is === "entry") to.add((v.of.name as ts.Identifier).text);
      if (v) return;
      if (ts.isIdentifier(n)) to.add(n.text);
      ts.forEachChild(n, visit);
    };
    visit(e);
  }
  /** The same words, with what they call the value, the record's entry and its key where the flush is written. */
  private textOf(e: ts.Expression, scope: Scope, state: string): string {
    const start = e.getStart();
    let out = e.getText();
    const at: Array<[number, number, string]> = [];
    const visit = (n: ts.Node): void => {
      const v = ts.isExpression(n) ? this.value(n, scope) : undefined;
      if (v?.is === "value" || v?.is === "key" || v?.is === "entry") return void at.push([n.getStart() - start, n.end - start, v.is === "value" ? state : v.is === "key" ? JSON.stringify(v.key) : entryText(v.of, v.key)]);
      if (ts.isPropertyAccessExpression(n)) return visit(n.expression);
      ts.forEachChild(n, visit);
    };
    visit(e);
    for (const [from, to, text] of at.reverse()) out = out.slice(0, from) + text + out.slice(to);
    return out;
  }
  /** `await reindex(ctx, touched)`; `answered`: what the function answers, that its caller waits for. */
  private flush(e: ts.Expression, scope: Scope, depth: number, answered: boolean): void {
    const x = skipOuter(e);
    const call = ts.isAwaitExpression(x) ? skipOuter(x.expression) : x;
    const bad = () => void this.fail(WHY.flush(norm(e, 60)));
    if ((call === x && !answered) || !ts.isCallExpression(call) || call.questionDotToken || call.arguments.some(ts.isSpreadElement)) return bad();
    const callee = skipOuter(call.expression);
    const args = call.arguments.map((y) => this.value(y, scope));
    const on = ts.isPropertyAccessExpression(callee) ? this.value(callee.expression, scope) : undefined;
    const entry = on?.is === "entry" ? on : undefined;
    const fn = entry ? this.member(entry.of, entry.key, (callee as ts.PropertyAccessExpression).name.text) : ts.isIdentifier(callee) ? readFn(this.a, callee) : undefined;
    if (!fn) return bad();
    const ctxAt = args.findIndex((v) => v?.is === "ctx");
    const values = args.flatMap((v) => (v?.is === "value" ? [v.key] : []));
    if (args.length === 2 && ctxAt >= 0 && values.length === 1 && this.isLeaf(fn, args)) {
      const [key] = values as [string];
      if (entry && entry.key !== key) return bad();
      if (this.order.some((o) => o.key === key)) return void this.fail(WHY.twice(key));
      const decl = entry ? entry.of : this.topLevel(callee as ts.Identifier);
      if (!decl) return bad();
      const names = new Set<string>();
      this.namesIn(callee, scope, names);
      this.order.push({
        key,
        callee: entry ? `${entryText(entry.of, key)}.${(callee as ts.PropertyAccessExpression).name.text}` : callee.getText(),
        args: args.map((v) => (v!.is === "ctx" ? "ctx" : "state")),
        checks: [],
        names,
        at: entry ? statementOf(entry.of) : statementOf(call),
        fn,
        arg: ctxAt,
        fires: (args[ctxAt] as { fires: boolean }).fires,
      });
      return;
    }
    // One that flushes several: read as if it were written here.
    if (entry || args.some((v) => !v) || !args.length || paramsOf(fn).some((p) => p.dotDotDotToken || p.initializer || !ts.isIdentifier(p.name))) return bad();
    const inner: Scope = new Map();
    paramsOf(fn).forEach((p, i) => this.bind(p.name, args[i], inner));
    this.helpers.add(fn);
    this.run(fn, inner, depth + 1);
  }
  /** Whether a function given `ctx` and one value writes it out itself: it is not one that calls another to. */
  private isLeaf(fn: FnNode, args: ReadonlyArray<Value | undefined>): boolean {
    const only = fn.body && ts.isBlock(fn.body) && fn.body.statements.length === 1 ? fn.body.statements[0] : undefined;
    return !(only && ts.isForOfStatement(only) && this.value(only.expression, new Map()) !== undefined) && paramsOf(fn).length >= args.length;
  }
  /** A name of its module, which code at the top level of the file that calls it may use. */
  private topLevel(id: ts.Identifier): ts.Declaration | undefined {
    const d = this.a.symbolOf(id)?.declarations?.[0];
    return d && (ts.isImportSpecifier(d) || isTopLevel(d)) ? d : undefined;
  }

  /** Those that stay: nothing of the app calls them now. */
  readonly keeps = new Set<FnNode>();
  /** The functions that only made or flushed them go too: whoever else calls one would find nothing. */
  dropHelpers(within: readonly ts.Node[]): void {
    const statements = [...this.helpers].map((f) => statementOf(f));
    const isIn = (u: ts.Node, w: ts.Node) => w.getSourceFile() === u.getSourceFile() && w.pos <= u.pos && u.end <= w.end;
    for (const f of this.helpers) {
      const st = statementOf(f);
      const name = ts.isFunctionDeclaration(f) ? f.name : ts.isVariableStatement(st) && st.declarationList.declarations.length === 1 ? st.declarationList.declarations[0]!.name : undefined;
      const uses = name && ts.isIdentifier(name) ? usesOf(this.a, name) : undefined;
      if (uses?.every((u) => [...within, ...statements].some((w) => isIn(u, w)))) {
        // (The app's tests may call one that is exported, with what they make themselves. One that asks a `ctx` for them finds nothing.)
        if (!this.ofCtx.has(f) && isExported(this.a, st)) this.keeps.add(f);
        else this.gone.add(st);
      } else this.fail(WHY.used(name?.getText() ?? norm(f, 40)));
    }
  }
}
/** `export` there, or by its name. */
function isExported(a: Analysis, st: ts.Statement): boolean {
  const m = a.checker.getSymbolAtLocation(st.getSourceFile());
  return (m ? a.checker.getExportsOfModule(m) : []).some((e) => (e.flags & ts.SymbolFlags.Alias ? a.checker.getAliasedSymbol(e) : e).declarations?.some((d) => d.getSourceFile() === st.getSourceFile() && st.pos <= d.pos && d.end <= st.end));
}
const isConstant = (d: ts.VariableDeclaration): boolean => ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
/** What changes a list. */
const CHANGES_LIST = new Set(["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin"]);
const entryText = (record: ts.VariableDeclaration, key: string): string => `${(record.name as ts.Identifier).text}${/^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`}`;
const COMPARES: { readonly [kind: number]: (l: number, r: number) => boolean } = {
  [ts.SyntaxKind.GreaterThanToken]: (l, r) => l > r,
  [ts.SyntaxKind.GreaterThanEqualsToken]: (l, r) => l >= r,
  [ts.SyntaxKind.LessThanToken]: (l, r) => l < r,
  [ts.SyntaxKind.LessThanEqualsToken]: (l, r) => l <= r,
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: (l, r) => l === r,
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: (l, r) => l !== r,
};
const callText = (f: Flush, ctx = "ctx", state = "state"): string => `${f.callee}(${f.args.map((x) => (x === "ctx" ? ctx : state)).join(", ")})`;
/** Its parameters hide no name that it uses. */
function flushText(a: Analysis, f: Flush): string {
  const ctx = freshName(a, "ctx", [], [...f.names]);
  const state = freshName(a, "state", [], [...f.names]);
  const call = callText(f, ctx, state);
  return `(${ctx}, ${state}) => ${f.checks.length ? `{\n    ${[`${call};`, ...f.checks.map((x) => x(state))].join("\n    ")}\n  }` : call}`;
}

/**
 * What a `{ args, input }` keeps for its triggers. Undefined: its triggers read nothing it adds, or something that is not
 * there to be kept (`triggerReads` says so).
 */
function readStates(a: Analysis, fn: FnNode, isEmpty: boolean): Result | undefined {
  // `return { ctx: triggers.wrapDB({ ...ctx, touched }), args: {}, onSuccess }`
  const answer = answerOf(a, fn);
  const o = answer && skipOuter(answer);
  if (!o || !ts.isObjectLiteralExpression(o)) return undefined;
  const prop = (key: string) => o.properties.find((p) => keyOf(p.name) === key);
  const held = prop("ctx");
  const ctxValue = held && valueOf(held);
  if (!ctxValue) return undefined;
  let wrapped = skipOuter(ctxValue);
  const names: ts.Symbol[] = [];
  if (ts.isIdentifier(wrapped)) {
    const s = a.symbolOf(wrapped);
    const init = constantOf(a, wrapped);
    if (!s || !init) return undefined;
    names.push(s);
    wrapped = skipOuter(init);
  }
  if (!ts.isCallExpression(wrapped) || !a.isWrapDB(wrapped)) return undefined;
  const given = skipOuter(wrapped.arguments[0]!);
  if (!ts.isObjectLiteralExpression(given)) return undefined;
  const registry = a.registryOf((skipOuter(wrapped.expression) as ts.PropertyAccessExpression).expression);
  const reads = new Set(registry ? triggerFns(a, registry).flatMap((f) => triggerReads(a, f)).filter((x) => x !== "ctx" && x !== "innerDb") : []);
  if (!reads.size) return undefined;

  const m = new Maker(a);
  const own = paramsOf(fn)[0]?.name;
  const raw = own && a.checker.getSymbolAtLocation(own);
  m.keys(given, reads, raw);
  if (!m.made.size && !m.why) return undefined;
  const hook = prop("onSuccess");
  const inline = hook && (ts.isMethodDeclaration(hook) ? hook : valueOf(hook));
  const after = inline && (ts.isMethodDeclaration(inline) ? inline : readFn(a, inline));
  if (hook && (!after || paramsOf(after).length > 1)) return { why: WHY.shape };
  if (hook && after && !m.why) {
    const scope: Scope = new Map();
    if (raw) scope.set(raw, { is: "ctx", fires: false });
    for (const s of names) scope.set(s, { is: "ctx", fires: true });
    const got = paramsOf(after)[0]?.name;
    if (got && ts.isObjectBindingPattern(got)) {
      // (convex-helpers gives it the ctx that `input` got.)
      for (const x of got.elements) {
        const s = keyOf(x.propertyName ?? x.name) === "ctx" ? a.checker.getSymbolAtLocation(x.name) : undefined;
        if (s) scope.set(s, { is: "ctx", fires: false });
      }
    }
    m.run(after, scope);
    m.gone.add(hook);
  }
  const within = [...m.gone];
  m.heldElsewhere(within);
  m.dropHelpers(within);
  if (m.why) return { why: m.why };

  // In Ember a flush has the `ctx` of every mutation: nothing of a builder's but the states.
  for (const f of m.order) {
    const field = triggerReads(a, f.fn, f.arg).find((x) => !(f.fires && m.made.has(x)));
    if (field) return { why: WHY.reads(callText(f), field === "ctx" ? "what is not known" : `\`${field}\``) };
  }
  // In Convex a value that a flush fills again, itself or through a trigger, stays there: in Ember its own is written out as
  // well, and with one flushed before the mutation fails (`TxnStateFlushed`), also where a check after it would let it through.
  // (In Ember a write runs the triggers of every `Triggers`.)
  const adds = new Set<string>();
  for (const [i, f] of m.order.entries()) {
    const before = new Set(m.order.slice(0, i + 1).map((x) => x.key));
    const run = new Set<FnNode>();
    const fire = (from: FnNode, at: number): void => {
      const tables = writtenBy(a, from, at);
      for (const r of a.triggerRegistrations) if (r.fn && !run.has(r.fn) && (tables.has(r.table) || tables.has(undefined))) {
        run.add(r.fn);
        fire(r.fn, 0);
      }
    };
    if (f.fires) fire(f.fn, f.arg);
    const reads = new Set([...(f.fires ? triggerReads(a, f.fn, f.arg) : []), ...[...run].flatMap((t) => triggerReads(a, t))].filter((key) => before.has(key)));
    // (Unless the app asks for it itself after each flush, and says so. What it adds to its own is never seen there.)
    for (const key of reads) if (key !== f.key && m.seesLate(key, i)) reads.delete(key), adds.add(key);
    const [again] = reads;
    if (again) return { why: WHY.refills(again, callText(f), again === f.key) };
  }

  const states: State[] = [];
  for (const [key, made] of m.made) {
    const i = m.order.findIndex((x) => x.key === key);
    const flushed = m.order[i];
    if (flushed && flushed.at.getSourceFile() !== made.at.getSourceFile()) return { why: WHY.files(key) };
    // (After the record that makes it, or before the builder: a flush only runs once every module is there.)
    states.push({ key, name: "", at: made.at, after: made.after, create: made.create, ...(flushed ? { flush: flushText(a, flushed), ...(m.order.length > 1 ? { order: i + 1 } : {}), ...(isIdle(a, flushed.fn, flushed.args, made.fresh) ? {} : { always: true }) } : {}) });
  }
  const left = given.properties.filter((p) => !m.gone.has(p));
  const whole = isEmpty && left.every((p) => ts.isSpreadAssignment(p) && a.symbolOf(skipOuter(p.expression)) === (paramsOf(fn)[0] && a.checker.getSymbolAtLocation(paramsOf(fn)[0]!.name))) && isOnly(fn, m.gone, answer!);
  // (A flush after it may add to it by a way that is no `ctx`, which only the check would see where it was.)
  const checked = new Set(m.late ? m.made.keys() : m.moved);
  for (const f of m.order) {
    if (checked.has(f.key)) {
      const kept = keepsRun(a, paramsOf(f.fn)[1 - f.arg]?.name);
      if (kept) return { why: WHY.stored(f.key, norm(kept, 60), a.where(kept)) };
    }
  }
  return { states, gone: m.gone, flushes: m.order.map((x) => ({ fn: x.fn, at: x.arg, fires: x.fires && registry! })), whole, ...(m.late ? { late: { at: m.late, adds: [...adds] } } : {}), checked, tests: [] };
}
/** Whether `input` does nothing but make them and answer. */
function isOnly(fn: FnNode, gone: ReadonlySet<ts.Node>, answer: ts.Expression): boolean {
  if (!fn.body || !ts.isBlock(fn.body)) return true;
  return fn.body.statements.every((s) => gone.has(s) || (ts.isReturnStatement(s) && !!s.expression && skipOuter(s.expression) === skipOuter(answer)) || (ts.isVariableStatement(s) && s.declarationList.declarations.every((d) => !!d.initializer && ts.isCallExpression(skipOuter(d.initializer)) && /\.wrapDB$/.test((skipOuter(d.initializer) as ts.CallExpression).expression.getText()))));
}

// ------------------------------------------------------------------------------------------------ the whole app

interface Known {
  /** By the function `input` is. */
  by: Map<FnNode, Result | undefined>;
  reads: Map<string, StateReads>;
}
const known = new WeakMap<Analysis, Known>();

/** What the function of a `{ args, input }` keeps for triggers; `isEmpty`: it declares no arguments. */
export function statesOf(a: Analysis, fn: FnNode, isEmpty: boolean): Result | undefined {
  let k = known.get(a);
  if (!k) known.set(a, (k = { by: new Map(), reads: new Map() }));
  if (k.by.has(fn)) return k.by.get(fn);
  let out = readStates(a, fn, isEmpty);
  k.by.set(fn, out);
  if (out && !("why" in out)) {
    const all = out;
    const given = givenTo(fn);
    const reads = new Set<ts.Node>();
    for (const s of out.states) {
      const r = readsOf(a, s.key, out.gone, fn, given);
      if ("why" in r) {
        out = r;
        break;
      }
      k.reads.set(s.key, r);
      for (const x of r.reads) reads.add(x);
      s.name = nameFor(a, s);
    }
    if (out === all) {
      for (const s of all.states) if (all.checked.has(s.key)) for (const r of k.reads.get(s.key)!.reads) {
        const kept: ts.Node | undefined = out === all ? keepsRun(a, r) : undefined;
        if (kept) out = { why: WHY.stored(s.key, norm(kept, 60), a.where(kept)) };
      }
    }
    const tests: ForTests[] = [];
    const apart = out === all ? usedApart(a, fn, (u) => {
      const of = all.whole ? forTests(a, u) : undefined;
      return !!of && !!tests.push(of);
    }) : undefined;
    all.tests = tests;
    if (apart) out = { why: WHY.apart(norm(outer(apart).parent, 60), a.where(apart)) };
    const made = out === all ? madeWith(a, fn) : undefined;
    const stray = made && strayUse(a, fn, all, reads, made);
    if (stray) out = { why: (Packaged.isCall(a, stray) ? WHY.packaged : WHY.use)(norm(stray, 60), a.where(stray)) };
    else if (out === all && !made) out = { why: WHY.hidden };
    k.by.set(fn, out);
  }
  return out;
}
/**
 * `return withRuns(ctx).ctx;`, in a function that no code of the app calls: only its tests do. In Ember its own `ctx` is that one. (What its
 * triggers fill is flushed there, which that function did not do: the item says so.)
 */
function forTests(a: Analysis, u: ts.Identifier): ForTests | undefined {
  let x = outer(u);
  const call = x.parent;
  if (!ts.isCallExpression(call) || call.expression !== x || call.arguments.length !== 1) return undefined;
  const [ctx] = call.arguments;
  x = outer(call);
  if (ts.isAwaitExpression(x.parent)) x = outer(x.parent);
  const at = x.parent;
  const fn = ts.findAncestor(at, isFnNode) as FnNode | undefined;
  if (!fn || !ts.isPropertyAccessExpression(at) || at.expression !== x || at.name.text !== "ctx" || at.questionDotToken || isAssigned(at)) return undefined;
  const d = ctx && ts.isIdentifier(ctx) ? onlyDecl(a, ctx) : undefined;
  if (!d || !ts.isParameter(d) || d.parent !== fn || d.initializer || d.dotDotDotToken || !usesOf(a, d.name)?.every((y) => !isAssigned(y))) return undefined;
  // `return withRuns(ctx).ctx`: its type is that of `ctx` then, so no other may be said of it.
  const to = outer(at).parent;
  if (!ts.isReturnStatement(to) && to !== fn && !(ts.isVariableDeclaration(to) && !to.type && isConstant(to) && !fn.type)) return undefined;
  const st = outer(fn).parent;
  if (ts.isVariableDeclaration(st) && st.type) return undefined;
  const name = ts.isFunctionDeclaration(fn) ? fn.name : ts.isVariableDeclaration(st) && isConstant(st) && ts.isIdentifier(st.name) ? st.name : undefined;
  return name && isTopLevel(ts.isFunctionDeclaration(fn) ? fn : st) && usesOf(a, name)?.every(inType) ? { at, ctx: ctx as ts.Identifier, fn } : undefined;
}

/** The methods of a list that give it back. */
const GIVES_BACK = new Set(["add", "set", "sort", "reverse", "fill"]);
/** Those that give another list, of the same things. */
const LISTS = new Set(["keys", "values", "entries", "slice", "concat", "filter", "map", "flatMap", "flat"]);
/** Those that are given a function, and call it with each. */
const CALLS = /^(forEach|map|flatMap|filter|some|every|find(Last)?(Index)?|reduce(Right)?|sort)$/;
/** Those of the language that make another of it, or only ask. */
const COPIES: { readonly [name: string]: ReadonlySet<string> } = { Object: new Set(["keys", "values", "entries"]), Array: new Set(["from", "isArray"]), JSON: new Set(["stringify"]) };
/** What of `ctx` is given data: it is written down there. */
const WRITTEN = /^(db\.(insert|patch|replace)|scheduler\.run(After|At)|runMutation)$/;
/**
 * The first use of what a mutation keeps (`ctx.touched`, or the name of a parameter that is given it) that may put it, or a part of it, somewhere
 * else: each is one of these, or it is. It may read and change it, hand it to a function of the app that does no more, make a copy, write it to a
 * table, and be the key of a `WeakMap`. What is found in it (`runs.get(id)`, what a loop gives) is a part of it, unless it is a text or a number.
 */
function keepsRun(a: Analysis, from: ts.Node | undefined): ts.Node | undefined {
  const seen = new Set<ts.Node>();
  const isLibrary = (e: ts.Node): boolean => {
    const d = a.checker.getSymbolAtLocation(e)?.declarations;
    return !!d?.length && d.every((x) => a.program.isSourceFileDefaultLibrary(x.getSourceFile()));
  };
  /** (Of a `ctx: any`, nothing says whose it is: what is kept is made of the language's own.) */
  const isMethod = (e: ts.MemberName): boolean => isLibrary(e) || (!a.checker.getSymbolAtLocation(e) && [Set, Map, Array].some((x) => Object.hasOwn(x.prototype, e.text)));
  const PLAIN = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Never;
  const isPlainType = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(isPlainType) : t.isIntersection() ? t.types.some(isPlainType) : !!(t.flags & PLAIN));
  const isPlain = (e: ts.Node): boolean => isPlainType(a.checker.getTypeAtLocation(e));
  /** A list whose things are such, by what a loop over it gives: `string[]`, `[string, number][]`, what `keys()` answers. */
  const isPlainList = (t: ts.Type): boolean => {
    const of = a.checker.isTupleType(t) ? undefined : (a.checker.getIndexTypeOfType(t, ts.IndexKind.Number) ?? (/^(Set|Map|Array)?Iterator(Object)?$|^IterableIterator$/.test(t.getSymbol()?.name ?? "") ? a.checker.getTypeArguments(t as ts.TypeReference)[0] : undefined));
    const isEach = (x: ts.Type): boolean => isPlainType(x) || (a.checker.isTupleType(x) && a.checker.getTypeArguments(x as ts.TypeReference).every(isPlainType));
    return !!of && isEach(of);
  };
  const named = (name: ts.BindingName): ts.Node | undefined => {
    if (!ts.isIdentifier(name)) return name.elements.flatMap((x) => (ts.isBindingElement(x) && !isPlain(x.name) ? (x.dotDotDotToken ? [x] : [named(x.name)]) : [])).find((x) => x);
    if (seen.has(name)) return undefined;
    seen.add(name);
    const uses = usesOf(a, name);
    return uses ? first(uses.filter((u) => !inType(u))) : name;
  };
  const first = (all: readonly ts.Node[]): ts.Node | undefined => {
    for (const x of all) {
      const bad = use(x);
      if (bad) return bad;
    }
    return undefined;
  };
  /** A list made of its things: another one, and they are the same. */
  const listed = (list: ts.Node): ts.Node | undefined => (isPlainList(a.checker.getTypeAtLocation(list)) ? undefined : use(list));
  /** `runs.get(id)`, `[...runs.values()].filter((run) => run.size)` */
  const method = (call: ts.CallExpression, name: string): ts.Node | undefined => {
    const by = CALLS.test(name) ? call.arguments[0] : undefined;
    const f = by && readFn(a, by);
    if (by && !f && !/^(Boolean|String|Number)$/.test(by.getText())) return call;
    for (const p of f ? paramsOf(f) : []) {
      const bad = p.dotDotDotToken ? p : isPlain(p.name) ? undefined : named(p.name);
      if (bad) return bad;
    }
    if (GIVES_BACK.has(name)) return use(call);
    return isPlain(call) ? undefined : LISTS.has(name) ? listed(call) : use(call);
  };
  /** `run.shelves`, of the value that is followed: a part of it that is put there stays in it. */
  const isWithin = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    if (ts.isIdentifier(x)) return seen.has((onlyDecl(a, x) as ts.NamedDeclaration | undefined)?.name ?? x);
    if (!ts.isPropertyAccessExpression(x)) return false;
    return (!!from && ts.isPropertyAccessExpression(from) && x.name.text === from.name.text && a.ctxPath(x.expression)?.length === 1) || isWithin(x.expression);
  };
  const use = (e: ts.Node): ts.Node | undefined => {
    const x = outer(e);
    const p = x.parent;
    if (ts.isExpressionStatement(p) || ts.isPrefixUnaryExpression(p) || ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isTypeOfExpression(p) || ts.isVoidExpression(p)) return undefined;
    // (`f(...runs)` gives its things to the call.)
    if (ts.isSpreadElement(p)) return ts.isArrayLiteralExpression(p.parent) ? listed(p.parent) : p.parent;
    if (ts.isSpreadAssignment(p)) return a.checker.getTypeAtLocation(x).getProperties().every((y) => isPlainType(a.checker.getTypeOfSymbolAtLocation(y, x))) && !(a.checker.getTypeAtLocation(x).flags & ts.TypeFlags.Any) ? undefined : p;
    if (ts.isForOfStatement(p)) {
      const each = p.expression === x && ts.isVariableDeclarationList(p.initializer) && p.initializer.flags & ts.NodeFlags.Const ? p.initializer.declarations[0]!.name : undefined;
      return !each ? p : ts.isIdentifier(each) && isPlain(each) ? undefined : named(each);
    }
    if (ts.isPropertyAccessExpression(p) || (ts.isElementAccessExpression(p) && p.expression === x)) {
      const m = outer(p);
      const call = m.parent;
      if (ts.isCallExpression(call) && call.expression === m) return !ts.isPropertyAccessExpression(p) || !isMethod(p.name) ? call : method(call, p.name.text);
      return isAssigned(p) || isPlain(p) ? undefined : use(p);
    }
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) return p;
      return op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.CommaToken ? use(p) : undefined;
    }
    if (ts.isConditionalExpression(p)) return p.condition === x ? undefined : use(p);
    if (ts.isVariableDeclaration(p)) return p.initializer === x && isConstant(p) ? named(p.name) : p;
    // `note({ db: ctx.innerDb, touched: ctx.touched })`
    const o = ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) ? p.parent : undefined;
    const key = o && keyOf((p as ts.PropertyAssignment).name);
    const at = (o ? outer(o) : x) as ts.Expression;
    const call = at.parent;
    if (!(ts.isCallExpression(call) || ts.isNewExpression(call)) || !call.arguments?.includes(at) || call.arguments.some(ts.isSpreadElement)) return p;
    const i = call.arguments.indexOf(at);
    const callee = skipOuter(call.expression);
    if (ts.isPropertyAccessExpression(callee) && WRITTEN.test((a.ctxPath(callee) ?? []).slice(1).join("."))) return undefined;
    if (!o && ts.isPropertyAccessExpression(callee)) {
      if (i === 0 && a.checker.getTypeAtLocation(callee.expression).getSymbol()?.name === "WeakMap" && isLibrary(callee.name)) return undefined;
      const on = skipOuter(callee.expression);
      if (/^(add|set|push|get|has|delete|includes|indexOf)$/.test(callee.name.text) && isMethod(callee.name) && isWithin(on)) return undefined;
      if (ts.isIdentifier(on) && isLibrary(on) && COPIES[on.text]?.has(callee.name.text)) return call.arguments.length > 1 ? call : isPlain(call) ? undefined : listed(call);
    }
    if (!o && ts.isNewExpression(call) && isLibrary(callee) && ["Set", "Map"].includes(callee.getText())) return a.checker.getTypeArguments(a.checker.getTypeAtLocation(call) as ts.TypeReference).every(isPlainType) ? undefined : use(call);
    const f = ts.isCallExpression(call) ? readFn(a, callee) : undefined;
    const param = f && !usesArguments(f) ? paramsOf(f)[i] : undefined;
    if (!param || param.dotDotDotToken) return call;
    if (!o) return named(param.name);
    if (key === undefined || !givenObjects(a, param, key)) return call;
    if (ts.isIdentifier(param.name)) return first((usesOf(a, param.name) ?? [param.name]).filter((u) => !inType(u)).flatMap((u) => partsOf(a, u, key)));
    const own = param.name.elements.find((y) => ts.isBindingElement(y) && keyOf(y.propertyName ?? y.name) === key) as ts.BindingElement | undefined;
    return own && named(own.name);
  };
  return !from ? undefined : ts.isIdentifier(from) || ts.isObjectBindingPattern(from) || ts.isArrayBindingPattern(from) ? named(from as ts.BindingName) : use(from);
}
/** Where a use of an object asks for its member `key`: there, or the object whole. */
function partsOf(a: Analysis, u: ts.Identifier, key: string): ts.Node[] {
  const p = outer(u).parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === outer(u)) return p.name.text === key ? [p] : [];
  if (ts.isVariableDeclaration(p) && ts.isObjectBindingPattern(p.name)) {
    const own = p.name.elements.filter((x) => x.dotDotDotToken || keyOf(x.propertyName ?? x.name) === key);
    return own.flatMap((x): readonly ts.Node[] => (ts.isIdentifier(x.name) && !x.dotDotDotToken ? (usesOf(a, x.name) ?? [x.name]) : [x]));
  }
  return [u];
}

/**
 * The key an expression is a value of, where it is what a mutation keeps for its triggers and nothing else: `ctx.touched`, a member of the object that
 * a function is given it in, a parameter that every call gives one. It is an object that each mutation makes, and that ends with it.
 */
export function keptKey(a: Analysis, e: ts.Expression, seen: readonly ts.Node[] = []): string | undefined {
  const x = skipOuter(e);
  const same = (all: ReadonlyArray<ts.Expression | undefined> | undefined, d: ts.Node): string | undefined => {
    if (seen.includes(d) || !all?.length) return undefined;
    const keys = new Set(all.map((y) => y && keptKey(a, y, [...seen, d])));
    return keys.size === 1 ? [...keys][0] : undefined;
  };
  if (ts.isIdentifier(x)) {
    const d = onlyDecl(a, x);
    const init = constantOf(a, x);
    if (d && init) return same([init], d);
    if (d && ts.isParameter(d)) return same(argumentsOf(a, d), d);
    // `({ db, touched }) => …`, of an object written in each call.
    const of = d && ts.isBindingElement(d) && !d.dotDotDotToken && !d.initializer && usesOf(a, x)?.every((u) => !isAssigned(u)) ? d.parent.parent : undefined;
    const key = of && keyOf((d as ts.BindingElement).propertyName ?? (d as ts.BindingElement).name);
    return of && key !== undefined && ts.isParameter(of) && givenObjects(a, of, key) ? same(argumentsOf(a, of)?.map((y) => partOf(y, key)), of) : undefined;
  }
  if (!ts.isPropertyAccessExpression(x) || x.questionDotToken) return undefined;
  const key = x.name.text;
  const on = skipOuter(x.expression);
  const d = ts.isIdentifier(on) ? onlyDecl(a, on) : undefined;
  if (d && ts.isParameter(d) && givenObjects(a, d, key)) return same(argumentsOf(a, d)?.map((y) => partOf(y, key)), d);
  return a.ctxPath(on)?.length === 1 && keepsData(a, key) ? key : undefined;
}
/** What `{ db: ctx.innerDb, touched: ctx.touched }` has under a key. */
const partOf = (e: ts.Expression, key: string): ts.Expression | undefined => {
  const o = skipOuter(e);
  const p = ts.isObjectLiteralExpression(o) ? o.properties.find((x) => keyOf(x.name) === key) : undefined;
  return p && valueOf(p);
};

/** The module-level `WeakMap`s keyed by something that did not become a state after all: it is not known then that the key ends with the mutation. */
export function keptCachesItems(a: Analysis): void {
  if (!a.caches.byKept.length) return;
  const states = new Set(appStates(a).states.map((s) => s.key));
  for (const { keys, at, name, use, s } of a.caches.byKept) if ([...keys].some((k) => !states.has(k))) a.moduleState(s ?? { at, name, use, refs: [] });
}

const objects = new WeakMap<Analysis, Map<string, boolean>>();
/**
 * Whether every call gives a parameter an object that is written there, `note({ db: ctx.innerDb, touched: ctx.touched }, id)`, which has `key`: what the
 * function calls `c.touched` is that member, and no `ctx`'s.
 */
export function givenObjects(a: Analysis, param: ts.ParameterDeclaration, key: string): boolean {
  let all = objects.get(a);
  if (!all) objects.set(a, (all = new Map()));
  const id = `${key} ${param.getSourceFile().fileName}:${param.pos}`;
  const hit = all.get(id);
  if (hit !== undefined) return hit;
  // (One that calls itself.)
  all.set(id, false);
  const given = argumentsOf(a, param);
  const ok = !!given?.length && given.every((e) => {
    const x = skipOuter(e);
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => !ts.isSpreadAssignment(p) && keyOf(p.name) !== undefined) && x.properties.some((p) => keyOf(p.name) === key);
    const d = ts.isIdentifier(x) ? onlyDecl(a, x) : undefined;
    return !!d && ts.isParameter(d) && ts.isIdentifier(d.name) && givenObjects(a, d, key);
  });
  all.set(id, ok);
  return ok;
}
/** What every call of its function gives a parameter; undefined when one may not be seen, or it is written to. */
function argumentsOf(a: Analysis, param: ts.ParameterDeclaration): ts.Expression[] | undefined {
  const fn = param.parent;
  if (!isFnNode(fn) || ts.isMethodDeclaration(fn) || param.dotDotDotToken || param.initializer || usesArguments(fn)) return undefined;
  if (ts.isIdentifier(param.name) && !usesOf(a, param.name)?.every((u) => !isAssigned(u))) return undefined;
  const held = outer(fn).parent;
  const name = ts.isFunctionDeclaration(fn) ? fn.name : ts.isVariableDeclaration(held) && isConstant(held) && ts.isIdentifier(held.name) ? held.name : undefined;
  const uses = name && usesOf(a, name)?.filter((u) => !inType(u));
  const i = fn.parameters.indexOf(param);
  const out: ts.Expression[] = [];
  for (const u of uses ?? []) {
    const call = outer(u).parent;
    if (!ts.isCallExpression(call) || call.expression !== outer(u) || call.arguments.some(ts.isSpreadElement) || !call.arguments[i]) return undefined;
    out.push(call.arguments[i]);
  }
  return uses && out;
}

/** Where the app reads `ctx.<key>`. */
export const readsOfState = (a: Analysis, key: string): StateReads => known.get(a)?.reads.get(key) ?? { reads: [], params: [] };

/** `touchedState`: a name of nothing else in the app's files that use it. */
function nameFor(a: Analysis, s: State): string {
  const base = `${s.key.replace(/[^A-Za-z0-9_$]/g, "_").replace(/^(\d)/, "_$1")}State`;
  const taken = (name: string) => a.program.getSourceFiles().some((sf) => a.files.has(sf.fileName) && new RegExp(`(^|[^\\w$])${name.replace(/\$/g, "\\$")}($|[^\\w$])`).test(sf.text));
  let name = base;
  for (let i = 2; taken(name); i++) name = `${base}${i}`;
  return name;
}

/** What the other builders add to `ctx`: each function of a customization, with the keys of what it answers. */
const adds = new WeakMap<Analysis, Map<FnNode, Set<string>>>();
function addedKeys(a: Analysis): ReadonlyMap<FnNode, ReadonlySet<string>> {
  let all = adds.get(a);
  if (all) return all;
  adds.set(a, (all = new Map()));
  const keys = (e: ts.Expression, to: Set<string>, depth = 0): void => {
    const x = skipOuter(e);
    if (ts.isCallExpression(x) && a.isWrapDB(x)) return keys(x.arguments[0]!, to, depth + 1);
    for (const p of (depth < 8 && literalOf(a, x)?.properties) || []) {
      if (ts.isSpreadAssignment(p)) keys(p.expression, to, depth + 1);
      const key = keyOf(p.name);
      if (key !== undefined) to.add(key);
      const v = key === "ctx" ? valueOf(p) : undefined;
      if (v) keys(v, to, depth + 1);
    }
  };
  const from = (e: ts.Expression | undefined, depth = 0): void => {
    const f = e && readFn(a, e);
    if (f) {
      const to = new Set<string>();
      for (const r of a.returnsOf(f)) if (r) keys(r, to);
      return void all!.set(f, to);
    }
    const x = e && skipOuter(e);
    if (!x || depth > 8) return;
    if (ts.isIdentifier(x)) return from(constantOf(a, x), depth + 1);
    if (ts.isCallExpression(x)) for (const y of x.arguments) from(y, depth + 1);
    for (const p of ts.isObjectLiteralExpression(x) ? x.properties : []) {
      if (ts.isMethodDeclaration(p)) {
        const to = new Set<string>();
        for (const r of a.returnsOf(p)) if (r) keys(r, to);
        all!.set(p, to);
      } else from(valueOf(p), depth + 1);
    }
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && CUSTOM_BUILDERS.has(a.importOf(n.expression)?.name ?? "")) from(n.arguments[1]);
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit, (sf) => a.files.has(sf.fileName) && !sf.isDeclarationFile);
  return all;
}

/** The literal given to `wrapDB`: what the `ctx` is that has them. */
function givenTo(input: FnNode): ts.ObjectLiteralExpression | undefined {
  let out: ts.ObjectLiteralExpression | undefined;
  const visit = (n: ts.Node): void => {
    const e = ts.isCallExpression(n) && /\bwrapDB$/.test(n.expression.getText()) && n.arguments[0] ? skipOuter(n.arguments[0]) : undefined;
    if (e && ts.isObjectLiteralExpression(e)) out ??= e;
    ts.forEachChild(n, visit);
  };
  visit(input);
  return out;
}
/** The files the app wrote, also those outside its folder that are not converted. */
const isWritten = (sf: ts.SourceFile): boolean => !sf.isDeclarationFile && !/\/(node_modules|_generated)\//.test(sf.fileName);

/** Every `ctx.<key>` of the app; why not, when one is something else, or may be. */
function readsOf(a: Analysis, key: string, gone: ReadonlySet<ts.Node>, input: FnNode, given: ts.ObjectLiteralExpression | undefined): StateReads | { why: string } {
  const { checker } = a;
  const out: StateReads = { reads: [], params: [] };
  let why = [...addedKeys(a)].some(([f, keys]) => f !== input && keys.has(key)) ? WHY.several(key) : undefined;
  const bad = (n: ts.Node) => void (why ??= WHY.read(key, a.where(n)));
  const ctx = given && checker.getTypeAtLocation(given);
  const kept = ctx && checker.getPropertyOfType(ctx, key);
  const isAny = (t: ts.Type) => !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
  /** Whether what is kept may be of a type. */
  const isValue = (type: ts.Type): boolean => {
    const [asked, has] = [type, kept ? checker.getTypeOfSymbol(kept) : type].map((t) => checker.getNonNullableType(t)) as [ts.Type, ts.Type];
    return isAny(asked) || isAny(has) || checker.isTypeAssignableTo(has, asked) || checker.isTypeAssignableTo(asked, has);
  };
  /**
   * Whether a value of a type may be that `ctx`: it asks for nothing that it does not have. (Whatever it says: `{ touched?: Set<string> }`
   * is what a helper calls its `ctx`.)
   */
  const mayBe = (type: ts.Type): boolean => {
    const t = checker.getNonNullableType(checker.getBaseConstraintOfType(type) ?? type);
    if (isAny(t) || !ctx || isAny(ctx) || !kept) return true;
    if (t.isUnion()) return t.types.some(mayBe);
    const p = checker.getPropertyOfType(t, key);
    if (!p) return true;
    if (!checker.getPropertiesOfType(t).every((x) => x.flags & ts.SymbolFlags.Optional || checker.getPropertyOfType(ctx, x.name))) return false;
    return isValue(checker.getTypeOfSymbol(p));
  };
  /** Of an object of the app that is written there, or of the class it is asked in: no `ctx`. */
  const isOther = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
    const o = init && skipOuter(init);
    if (o && ts.isObjectLiteralExpression(o)) return !gone.has(o) && !o.properties.some(ts.isSpreadAssignment) && o.properties.some((p) => keyOf(p.name) === key);
    const f = x.kind === ts.SyntaxKind.ThisKeyword ? ts.findAncestor(x, (n) => ts.isFunctionLike(n) && !ts.isArrowFunction(n)) : undefined;
    return !!f && ts.isClassLike(f.parent);
  };
  /** `put({ touched: new Set() } as LoanCtx)`: an object of the app that a helper may take for a `ctx`. One in a constant whose members are all that is read is none. */
  const isMadeUp = (o: ts.ObjectLiteralExpression): boolean => {
    const p = o.properties.find((x) => keyOf(x.name) === key && !gone.has(x));
    const value = p && valueOf(p);
    const type = value && checker.getTypeAtLocation(skipOuter(value));
    // (`{ touched: { create, flush } }` is the record that makes them: what is kept is data.)
    const isMaker = type?.getProperties().some((x) => !!x.valueDeclaration && a.inProject(x.valueDeclaration) && checker.getTypeOfSymbol(x).getCallSignatures().length > 0);
    if (!p || isMaker || (type && !isValue(type))) return false;
    const d = outer(o).parent;
    const uses = ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && a.inProject(d) ? usesOf(a, d.name) : undefined;
    return !uses?.every((u) => ts.isPropertyAccessExpression(outer(u).parent) && (outer(u).parent as ts.PropertyAccessExpression).expression === outer(u));
  };
  /** `c`, of `const note = (c: { db: Db; touched: Set<string> }) => …` whose every call gives it an object written there. */
  const isPart = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? onlyDecl(a, x) : undefined;
    return !!d && ts.isParameter(d) && givenObjects(a, d, key);
  };
  const isGiven = (o: ts.ObjectLiteralExpression): boolean => {
    const call = outer(o).parent;
    const f = ts.isCallExpression(call) ? readFn(a, call.expression) : undefined;
    const param = f && paramsOf(f)[(call as ts.CallExpression).arguments.indexOf(outer(o) as ts.Expression)];
    return !!param && givenObjects(a, param, key);
  };
  const isRead = (e: ts.Expression) => !isOther(e) && mayBe(checker.getTypeAtLocation(e));
  const visit = (n: ts.Node): void => {
    if (gone.has(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n))) return;
    if (ts.isPropertyAccessExpression(n) && n.name.text === key && isPart(n.expression)) {
      // (It has none of the `ctx`.)
    } else if (ts.isPropertyAccessExpression(n) && n.name.text === key) {
      const path = a.ctxPath(n.expression);
      if (path?.length === 1 && a.inProject(n)) {
        if (isAssigned(n) || ts.isDeleteExpression(outer(n).parent)) bad(n);
        else {
          const by = readsOutside(a).get(n);
          if (by) why ??= WHY.outside(key, a.where(n), by);
          out.reads.push(n);
        }
      } else if (path || isRead(n.expression)) bad(n);
    } else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === key) {
      if (a.ctxPath(n.expression) || isRead(n.expression)) bad(n);
    } else if (ts.isElementAccessExpression(n) && a.ctxPath(n.expression)?.length === 1 && !ts.isStringLiteralLike(n.argumentExpression)) bad(n);
    else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && !n.dotDotDotToken && keyOf(n.propertyName ?? n.name) === key) {
      const of = n.parent.parent;
      const from = ts.isVariableDeclaration(of) ? of.initializer : undefined;
      if (from ? isPart(from) : ts.isParameter(of) && givenObjects(a, of, key)) return ts.forEachChild(n, visit);
      if (from ? a.ctxPath(from)?.length === 1 || isRead(from) : mayBe(checker.getTypeAtLocation(n.parent))) bad(n);
    } else if (ts.isObjectLiteralExpression(n) && !isAssigned(n) && !isGiven(n) && (isMadeUp(n) || (n.properties.some((p) => keyOf(p.name) === key && !gone.has(p)) && n.properties.some((p) => ts.isSpreadAssignment(p) && a.ctxPath(p.expression)?.length === 1)))) bad(n);
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword && ts.isStringLiteralLike(skipOuter(n.left)) && (skipOuter(n.left) as ts.StringLiteralLike).text === key) bad(n);
    else if (ts.isParameter(n) && n.type && a.inProject(n) && n !== paramsOf(input)[0] && ts.isIdentifier(n.name) && a.ctxPath(n.name) && !givenObjects(a, n, key) && checker.getTypeAtLocation(n).getProperty(key)) out.params.push(n);
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit, isWritten);
  return why ? { why } : out;
}

const data = new WeakMap<Analysis, Map<string, boolean>>();
/** Whether what the app puts on a `ctx` under this name is data and nothing else, wherever it does: it writes to no table. */
export function keepsData(a: Analysis, key: string): boolean {
  let all = data.get(a);
  if (!all) {
    const made: Map<string, boolean> = (all = new Map());
    data.set(a, made);
    const every = new Set(a.triggerRegistrations.flatMap((r) => (r.fn ? triggerReads(a, r.fn) : [])));
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && a.isWrapDB(n) && a.ctxPath(n.arguments[0]!)?.length !== 1) {
        const o = literalOf(a, n.arguments[0]!);
        const fn = ts.findAncestor(n, isFnNode);
        const own = paramsOf(fn)[0]?.name;
        for (const k of every) {
          const m = new Maker(a);
          if (o) m.keys(o, new Set([k]), own && a.checker.getSymbolAtLocation(own));
          // (`box.ctx = running`, once it was made.)
          if (o) m.heldElsewhere([o, ...m.gone, ...(fn ? a.hooksOf(fn) : [])]);
          if (!o || m.why || m.made.has(k)) made.set(k, made.get(k) !== false && !!o && !m.why);
        }
      }
      ts.forEachChild(n, visit);
    };
    a.eachFile(visit, (sf) => a.files.has(sf.fileName) && !sf.isDeclarationFile);
  }
  return all.get(key) ?? false;
}
