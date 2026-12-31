// Caches of Promises (#238 item 6): `const cache = new Map<Id, Promise<Doc | null>>()`, filled with loads as they are
// asked for, and a module-level `WeakMap` keyed by `ctx`. Synchronous, the same cache holds the results. It is the same
// program when every use of the cache can be seen, every value put in it is synchronous, and an entry that is empty is
// told from one that is not there. Followed: the cache in a variable, handed to project functions, returned by one
// (`cacheFor(ctx)`), kept per call in a `WeakMap`, in a field of an object made for the call (`type Caches = { a:
// Map<Id, Promise<A>>; pending?: Promise<C> }`). A single `let` slot (`pending ??= load(ctx)`) is held.ts's.
//
// Here too: what a module-level variable keeps of the database (documents as much as Promises). One isolate serves
// several shards, so one tenant's rows could answer another's call: every function that touches it stays as it was.
import ts from "typescript";
import { inType, isAsync, promiseText, isFnNode, keyOf, lazy, LOGICAL, norm, paramsOf, skipOuter, usesArguments, writeOf, type Analysis, type FnNode, type Klass } from "./analyze.ts";
import { isTest } from "./references.ts";
import { CUSTOM_BUILDERS } from "./apis.ts";
import { ModuleState, type State } from "./module-state.ts";
import { either, fnOf, isNull, isUndefined, OR, outer, testOf, triesAround, type Answer, type Held } from "./held.ts";
import { ownMember } from "./records.ts";
import { keptKey } from "./states.ts";
import { OF_CONVEX } from "./touches.ts";
import { planKeep, waitsForItself, type KeepPlan } from "./kept.ts";

type Holder = ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement;
/** Where the cache is inside what a variable holds: `GET` for a map around it, and the name of each field. */
type Path = readonly string[];
const GET = "()";
/** A field whose name was computed: `out[key] = accumulator.create()`. */
const ANY = "[*]";
const isField = (s: string | undefined): s is string => s !== undefined && s !== GET;
/** A `this`: the member it is asked for (any, where that is not told), and the method of a class that it is in. */
interface Says {
  readonly name: string;
  readonly at: ts.Node;
  readonly method?: string;
}
/** `Caches.selves`: `taken` has what is read of an object and not called, by its name; `byAnyName` may be any method. */
interface Selves {
  readonly says: readonly Says[];
  readonly taken: ReadonlyMap<string, readonly ts.Node[]>;
  readonly byAnyName: ts.Node | undefined;
  readonly itself: ts.Node | undefined;
}
export interface Cache {
  /** Where it is declared, and its name. */
  at: ts.Node;
  name: string;
  /** The variables, parameters and functions that hold or return it, and where it is inside (`caches.a` and `caches.b`, handed to one helper). */
  holders: Map<Holder | FnNode, Path[]>;
  /** The fields it is kept in, as declared (`a: Map<…>`) or written (`{ a: new Map() }`), and where it is inside. */
  fields: Map<ts.Declaration, Path>;
  /** What is put in a field that is not named there as one: `run["books"] = x`, `Object.fromEntries([["books", x]])`. */
  puts: Array<{ name: string; e: ts.Expression }>;
  /** A field that holds one Promise (`pending?: Promise<C>`), not a map of them. */
  slot?: ts.PropertySignature;
  /** The module-level variable that holds it. */
  top?: ts.VariableDeclaration;
  /** The function it is made in and never leaves; a file when it may leave. */
  lives: ts.Node;
  types: Set<ts.TypeNode>;
  touches: Map<FnNode, ts.Node>;
  /** What is put in it, and the `.set` call, the assignment or the property that does. */
  starts: Array<{ e: ts.Expression; set: ts.Node; key?: ts.Expression }>;
  takes: ts.Expression[];
  /** What may ask whether an entry is there by its value: the `.get(key)` calls, the reads of a field. */
  asks: ts.Expression[];
  /** What its Promises resolve to (`Held.awaited`); undefined: not known. */
  value: Answer | undefined;
  /** What tells whether a load was kept: `has`, `size`, `keys`, a read. */
  sees: ts.Node[];
  /** Something takes an entry out, or empties a field. */
  resets?: boolean;
  /** It holds what `keep` gives, a load or its error, and how it is written so (kept.ts). */
  keep?: KeepPlan;
  /** What a cache of results would answer otherwise, which is why it holds that. */
  keeps?: string;
  /** Why it cannot be followed or rewritten: a reason of its own. */
  problem?: string;
  /** Why it keeps its Promises: `problem`, or a value or a user of it that stays async. */
  fail?: Klass;
}

const COLLECTIONS = new Set(["Map", "WeakMap", "ReadonlyMap", "Set", "WeakSet", "ReadonlySet", "Array", "ReadonlyArray"]);
const MAPS = new Set(["Map", "WeakMap", "ReadonlyMap"]);
/** Types that have the fields of the type they are given. */
const WHOLE = new Set(["Readonly", "Partial", "Required", "NonNullable", "Promise", "PromiseLike", "Awaited"]);
/** Whether `Pick<T, "a" | "b">` or `Omit<T, "a">` has the field `s` of `T`; undefined: another type, or keys not written there. */
const picks = (t: ts.TypeReferenceNode, s: string | undefined): boolean | undefined => {
  const name = t.typeName.getText();
  const keys = t.typeArguments?.[1];
  if ((name !== "Pick" && name !== "Omit") || !keys || !isField(s)) return undefined;
  if (s === ANY) return true;
  const all = ts.isUnionTypeNode(keys) ? keys.types : [keys];
  if (!all.every((k) => ts.isLiteralTypeNode(k) && ts.isStringLiteral(k.literal))) return undefined;
  return all.some((k) => ((k as ts.LiteralTypeNode).literal as ts.StringLiteral).text === s) === (name === "Pick");
};
/** `"a"` of `Caches["a"]`. */
const indexOf = (t: ts.IndexedAccessTypeNode): string | undefined => (ts.isLiteralTypeNode(t.indexType) && ts.isStringLiteral(t.indexType.literal) ? t.indexType.literal.text : undefined);
const GIVES = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);
/** `caches.a`, by its name `a`. */
/** The name of what `const { a: x } = o` or `const [x] = o` takes; undefined for the rest, or a name that is computed. */
const keyIn = (el: ts.BindingElement): string | undefined => (el.dotDotDotToken ? undefined : ts.isArrayBindingPattern(el.parent) ? String(el.parent.elements.indexOf(el)) : keyOf(el.propertyName ?? el.name));
/** Whether what a copy has under `key` is written over in the same object: `{ ...base(), notes: new Map() }`. */
const isOver = (p: ts.SpreadAssignment, key: string | undefined): boolean => isField(key) && key !== ANY && p.parent.properties.some((q) => q.pos > p.pos && !ts.isSpreadAssignment(q) && keyOf(q.name) === key);
/** What `x[key]` names: a member, or any. */
const memberOf = (x: ts.ElementAccessExpression): string => {
  const key = skipOuter(x.argumentExpression);
  return ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) ? key.text : ANY;
};
const isAccess = (n: ts.Node): n is ts.PropertyAccessExpression | ts.ElementAccessExpression => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
const accessOf = (n: ts.Node): ts.PropertyAccessExpression | undefined => (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : undefined);
const exported = (v: ts.VariableDeclaration): boolean => ts.isVariableStatement(v.parent.parent) && !!ts.getModifiers(v.parent.parent)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
/** The first `this` of a function's own that `is` says yes to. */
const thisIn = (f: ts.Node, is: (x: ts.Node) => boolean): ts.Node | undefined => {
  const visit = (x: ts.Node): ts.Node | undefined => {
    if (x.kind === ts.SyntaxKind.ThisKeyword && !inType(x) && is(x)) return x;
    return x !== f && (ts.isFunctionDeclaration(x) || ts.isFunctionExpression(x) || ts.isClassLike(x)) ? undefined : ts.forEachChild(x, visit);
  };
  return visit(f);
};
const HARMLESS = new Set(["has", "delete", "clear", "keys"]);
export const MODULE_WHY = "one isolate serves several shards, so one tenant's rows could answer another's call. Make it inside the function, or in a module-level `WeakMap` keyed by `ctx`";

export class Caches {
  readonly all: Cache[] = [];
  /** Those of `all` that a function touches. */
  private readonly touched = new Map<FnNode, Cache[]>();
  private readonly a: Analysis;
  private readonly held: Held;
  /** `.get(key)` calls, and `.values()` calls, by the cache they read. */
  private readonly reads = new Map<ts.Expression, Cache>();
  private readonly sets = new Map<ts.Node, ts.Expression>();
  /** Each `get`, `has` and `set` of a cache or of a map around it, each read of its field and each assignment to it. */
  private readonly used = new Map<ts.Node, Cache>();
  /** Module-level variables that keep what the database answered: the functions that touch them, and where. */
  readonly kept = new Map<FnNode, Array<{ node: ts.Node; klass: Klass }>>();
  constructor(a: Analysis, held: Held) {
    this.a = a;
    this.held = held;
  }

  /** The cache a `.get(key)`, a `.values()` or a field reads. */
  readBy(e: ts.Expression): Cache | undefined {
    return this.reads.get(skipOuter(e));
  }
  /** Whether `e` is an entry that is waited for, of a cache of what `keep` gives. */
  isKeptRead(e: ts.Expression): boolean {
    return this.all.some((c) => !c.fail && !!c.keep?.reads.has(e));
  }
  /** The cache of which `n` asks for an entry, or puts one there. */
  usedBy(n: ts.Node): Cache | undefined {
    return this.used.get(n);
  }
  /** `run.books ??= new Map()`, of the field of a cache that is followed: it runs no code of the app. */
  isOwnMap(x: ts.BinaryExpression): boolean {
    const to = skipOuter(x.left);
    const put = skipOuter(x.right);
    if (!ts.isPropertyAccessExpression(to) || !ts.isIdentifier(skipOuter(to.expression)) || !ts.isNewExpression(put) || put.arguments?.length || !ts.isIdentifier(put.expression) || !MAPS.has(put.expression.text)) return false;
    const d = this.a.declOf(to.name);
    return !!d && this.all.some((c) => !c.fail && c.fields.get(d)?.length === 0);
  }
  /** Whether `n` is the value that `.set(key, n)` or `caches.pending = n` puts in a cache. */
  storedBy(by: ts.Node, n: ts.Node): boolean {
    return this.sets.get(by) === n;
  }

  /** The cache it puts it in, while the cache converts: `Held.ofCache` answers for what is put there. */
  storedIn(by: ts.Node, n: ts.Node): Cache | undefined {
    return this.storedBy(by, n) ? this.all.find((c) => !c.fail && c.starts.some((s) => s.set === by && s.e === n)) : undefined;
  }

  /** The functions that put a load in a cache that stays one of Promises: it goes on when they have ended. */
  *leave(): Generator<{ f: FnNode; klass: Klass }> {
    for (const c of this.all) if (c.fail) for (const s of c.starts) {
      const f = fnOf(s.set);
      if (f && this.a.classify(s.e).k !== "value") yield { f, klass: c.fail };
    }
  }

  /** Finds the caches of the app, before anything is classified. */
  find(sources: readonly ts.SourceFile[]): void {
    const seen = new Set<ts.Node>();
    for (const sf of sources) {
      this.a.at = sf;
      if (sf.text.includes("Map") || /\?\s*:\s*Promise\b|\bPromise\b.*\|/.test(sf.text)) {
        const visit = (n: ts.Node): void => {
          if (ts.isNewExpression(n) && !seen.has(n)) {
            const depth = this.depth(n);
            if (depth !== undefined) this.follow(n, depth, seen);
          } else if (ts.isPropertySignature(n) && ts.isIdentifier(n.name) && promiseText(n.type) !== undefined && this.a.named(n).some((x) => writeOf(outer(accessOf(x) ?? x)) !== undefined)) this.follow(n, 0, seen);
          ts.forEachChild(n, visit);
        };
        visit(sf);
      }
    }
    for (const c of this.all) for (const f of c.touches.keys()) this.touched.set(f, [...(this.touched.get(f) ?? []), c]);
    this.moduleStates(sources);
  }

  // -------------------------------------------------------------------------------------------- following

  /** How many maps are around the Promises a `Map` holds: 0 for `Map<K, Promise<V>>`; undefined when it holds none. */
  private depth(e: ts.Expression): number | undefined {
    const x = skipOuter(e);
    if (ts.isNewExpression(x) && !(ts.isIdentifier(x.expression) && MAPS.has(x.expression.text))) return undefined;
    const value = this.valueType(this.typeOf(x));
    if (!value) return undefined;
    let t: ts.Type | undefined = value;
    for (let n = 0; t && n < 4; n++) {
      if (this.parts(t).some((p) => this.a.checker.getPropertyOfType(this.a.checker.getApparentType(p), "then"))) return n;
      t = this.valueType(t);
    }
    return undefined;
  }
  /** (`m = new Map()` is a `Map<any, any>` by itself: what `m` is says what it holds.) */
  private typeOf(e: ts.Expression): ts.Type {
    return (ts.isNewExpression(e) && !e.typeArguments && this.a.checker.getContextualType(e)) || this.a.checker.getTypeAtLocation(e);
  }
  private parts(t: ts.Type): readonly ts.Type[] {
    return t.isUnion() ? t.types : [t];
  }
  /** `V` of a `Map<K, V>`. */
  private valueType(t: ts.Type): ts.Type | undefined {
    for (const p of this.parts(t)) {
      const name = p.getSymbol()?.name;
      if (name && MAPS.has(name) && (p as ts.TypeReference).target) return this.a.checker.getTypeArguments(p as ts.TypeReference)[1];
    }
    return undefined;
  }

  /** Where `path` leads inside a type. */
  private typeAt(t: ts.Type, path: Path, at: ts.Node): ts.Type | undefined {
    const [s, ...rest] = path;
    if (s === undefined) return t;
    let v: ts.Type | undefined;
    if (s === GET) v = this.valueType(t);
    else for (const p of this.parts(t)) if (!v) v = ((q) => q && this.a.checker.getTypeOfSymbolAtLocation(q, at))(this.a.checker.getPropertyOfType(p, s));
    return v && this.typeAt(v, rest, at);
  }
  /** Whether a type has what `path` leads to; "any" where nothing says. */
  private leads(t: ts.Type, path: Path, at: ts.Node): "yes" | "no" | "any" {
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return "any";
    const [s, ...rest] = path;
    if (s === undefined || s === ANY) return "yes";
    const v = this.typeAt(t, [s], at);
    return v ? this.leads(v, rest, at) : "no";
  }
  /** The names that a type has for what was written under one that was computed, but those of plain values; undefined when it says none. */
  private namesIn(t: ts.Type, at: ts.Node): string[] | undefined {
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) || t.getStringIndexType()) return undefined;
    const names = this.parts(t).flatMap((p) => this.a.checker.getPropertiesOfType(p)).filter((p) => !this.isPlain(this.a.checker.getTypeOfSymbolAtLocation(p, at)));
    return names.length ? [...new Set(names.map((p) => p.name))] : undefined;
  }
  /**
   * A text, a number, nothing: what no object can be. Any other type may be said of one that a computed name has put there
   * (`Object.fromEntries(…) as Runs`): no member is left out for what its type says of it.
   */
  private isPlain(t: ts.Type): boolean {
    const { Undefined, Null, Void, Never, StringLike, NumberLike, BigIntLike, BooleanLike, ESSymbolLike } = ts.TypeFlags;
    return this.parts(t).every((p) => (p.isIntersection() ? p.types.some((q) => this.isPlain(q)) : !!(p.flags & (Undefined | Null | Void | Never | StringLike | NumberLike | BigIntLike | BooleanLike | ESSymbolLike))));
  }
  /** Whether what is read under a computed name is plain by its type, and goes to no function of the app, which may ask it for more. */
  private isUsedPlain(e: ts.Expression | ts.BindingName, depth = 0): boolean {
    const { a } = this;
    if (!this.isPlain(a.checker.getTypeAtLocation(e))) return false;
    const goes = (x: ts.Expression): boolean => {
      const at = outer(x);
      const p = at.parent;
      if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== at) return !a.functionOf(p.expression)?.body && !a.mayBeOwn(p.expression) && !ts.isNewExpression(p) ? !a.checker.getResolvedSignature(p)?.declaration : true;
      return ts.isVariableDeclaration(p) && p.initializer === at && !this.isUsedPlain(p.name, depth + 1);
    };
    if (ts.isBindingElement(e.parent) || ts.isVariableDeclaration(e.parent)) return depth > 8 || !ts.isIdentifier(e) || !a.references.of(e.parent).some((r) => ts.isExpression(r) && goes(r));
    return !goes(e as ts.Expression);
  }
  /** Whether a type says nothing of what it has: `any`, `object`, `{}`, a `T`, one with an index. */
  private isOpen(t: ts.Type): boolean {
    return this.parts(t).some((p) => !!(p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive | ts.TypeFlags.Instantiable)) || !!p.getStringIndexType() || (!!(p.flags & ts.TypeFlags.Object) && !p.getProperties().length && !p.getCallSignatures().length));
  }
  /** Whether `e` is a list, a map or a set by its type, which has no field of the app's: `create: () => new Set<string>()` beside another. */
  private isCollection(e: ts.Expression, [s]: Path): boolean {
    if (!isField(s) || s === ANY || /^\d+$/.test(s)) return false;
    const parts = this.parts(this.typeOf(e));
    return parts.length > 0 && parts.every((t) => COLLECTIONS.has(t.getSymbol()?.name ?? "") && this.a.program.isSourceFileDefaultLibrary(t.getSymbol()!.declarations![0]!.getSourceFile()));
  }
  /** `Object.fromEntries(list.map(f))`, of the `f` that gives each pair. */
  private entriesOf(f: FnNode): ts.CallExpression | undefined {
    const map = outer(f as ts.Expression).parent;
    const all = ts.isCallExpression(map) && map.arguments[0] === outer(f as ts.Expression) && ts.isPropertyAccessExpression(map.expression) && map.expression.name.text === "map" ? outer(map).parent : undefined;
    return all && ts.isCallExpression(all) && all.expression.getText() === "Object.fromEntries" && this.a.isGlobal((all.expression as ts.PropertyAccessExpression).expression as ts.Identifier) ? all : undefined;
  }
  /** What the pairs of `Object.fromEntries(list.map((x) => [key, value]))` have for a value. */
  private pairsOf(x: ts.CallExpression): ts.Expression[] | undefined {
    const map = x.arguments[0] && skipOuter(x.arguments[0]);
    const f = map && ts.isCallExpression(map) && map.arguments[0] ? skipOuter(map.arguments[0]) : undefined;
    if (!f || !isFnNode(f) || this.entriesOf(f) !== x) return undefined;
    const pairs = this.a.returnsOf(f).map((r) => r && skipOuter(r));
    return pairs.every((r) => r && ts.isArrayLiteralExpression(r) && r.elements.length === 2 && !r.elements.some(ts.isSpreadElement)) ? pairs.map((r) => (r as ts.ArrayLiteralExpression).elements[1]!) : undefined;
  }
  private strays: { at: ts.Node | undefined } | undefined;
  /** The reads of a member of a ctx, wherever it is by then, and whatever its type says there (`strayCtx`). */
  private readonly ofCtx = new Set<ts.Node>();
  /**
   * The first place where the ctx of a handler or of a trigger goes where a member of it could be read without its name, so
   * that `onCtx` would not see it; undefined when there is none. What is accepted: `ctx.name` and `ctx["name"]`, another name
   * for it, a copy (`{ ...ctx, user }`), a member of an object that is written in the same function (`box.ctx = ctx`), an
   * argument of functions of the app (followed there, in an object too: `open({ ctx, id })`), what these give back, a question
   * (`if (ctx)`), and an argument of a package, which knows no name of the app's, unless it is given what holds a function of
   * the app too. Anything else is such a place. It is looked for from the ctx of each handler and trigger, and from each
   * parameter that is a ctx by its type, whoever calls it.
   */
  private strayCtx(): ts.Node | undefined {
    if (this.strays) return this.strays.at;
    const { a } = this;
    let bad: ts.Node | undefined;
    const seen = new Map<ts.Node, Set<string>>();
    const isNew = (n: ts.Node, key: string): boolean => {
      const at = seen.get(n) ?? new Set();
      if (bad || at.has(key)) return false;
      seen.set(n, at.add(key));
      return true;
    };
    const stray = (n: ts.Node): void => void (bad ??= n);
    /** `key`: "" for the ctx itself, or the member of an object that has it. */
    const hold = (d: ts.Declaration & { name?: ts.Node }, key: string): void => {
      if (!isNew(d, key)) return;
      if (ts.isVariableDeclaration(d) && exported(d)) return stray(d);
      const name = d.name!;
      if (ts.isIdentifier(name)) return a.refsOf(d as ts.VariableDeclaration).forEach((r) => use(r, key));
      if (!ts.isObjectBindingPattern(name)) return stray(d);
      for (const el of name.elements) {
        const of = keyIn(el);
        if (!key) this.ofCtx.add(el);
        if (el.dotDotDotToken) hold(el, key);
        else if (of === undefined) stray(el);
        else if (key && of === key) hold(el, "");
      }
    };
    const isOfPackage = (x: ts.CallExpression | ts.NewExpression, it: ts.Expression): boolean => {
      if (x.arguments?.some((e) => e !== it && (this.hasOwn(e) || this.runsOwn(a.checker.getTypeAtLocation(e), e)))) return false;
      const d = a.checker.getResolvedSignature(x)?.declaration;
      if (d) return !a.program.isSourceFileDefaultLibrary(d.getSourceFile()) && !a.inProject(d);
      let e = skipOuter(x.expression);
      while (ts.isPropertyAccessExpression(e)) e = skipOuter(e.expression);
      const init = ts.isIdentifier(e) ? a.constInit(e) : undefined;
      const by = init && skipOuter(init);
      const of = by && (ts.isCallExpression(by) || ts.isNewExpression(by)) ? skipOuter(by.expression) : e;
      return ts.isIdentifier(of) && !!a.importOf(of) && !a.declOf(of);
    };
    const given = (x: ts.Expression, p: ts.CallExpression | ts.NewExpression, key: string): void => {
      const fns = ts.isCallExpression(p) ? (a.heldAt(p.expression) ?? a.handedTo(p.expression)) : undefined;
      if (!fns) return isOfPackage(p, x) ? undefined : stray(p);
      const i = p.arguments!.indexOf(x);
      if (p.arguments!.slice(0, i).some(ts.isSpreadElement)) return stray(p);
      for (const f of fns) {
        const to = paramsOf(f)[i];
        if (usesArguments(f) || paramsOf(f).slice(0, i + 1).some((q) => q.dotDotDotToken)) return stray(p);
        if (to) hold(to, key);
      }
    };
    const back = (f: FnNode, key: string): void => {
      if (!isNew(f, key)) return;
      if (key === "ctx" && a.callers.isInput(f)) return; // (the ctx of a handler, which is asked by itself)
      const calls = a.runOf(f)?.calls;
      if (!calls) return stray(f);
      calls.forEach((c) => use(c, key));
    };
    const use = (e: ts.Expression, key: string): void => {
      const x = outer(e);
      const p = x.parent;
      if (bad || inType(x)) return;
      if (!key && isAccess(p) && p.expression === x) this.ofCtx.add(p);
      // (A method has the object that it is called on: `ctx.log()`, `{ ctx, log() { return this.ctx[key]; } }`.)
      if (!key && ts.isPropertyAccessExpression(p) && p.expression === x && !OF_CONVEX.has(p.name.text) && this.asksOther(p)) return stray(outer(p).parent);
      const o = ts.isObjectLiteralElement(p) && ts.isObjectLiteralExpression(p.parent) ? p.parent : undefined;
      const own = o?.properties.map((q) => this.asksItself(q, ANY)).find(Boolean);
      if (own) return stray(own);
      if (ts.isPropertyAccessExpression(p) && p.expression === x) return key && p.name.text === key ? use(p, "") : undefined;
      if (ts.isElementAccessExpression(p) && p.expression === x) return memberOf(p) === ANY ? stray(p) : key && memberOf(p) === key ? use(p, "") : undefined;
      if (ts.isCallExpression(p) && p.expression !== x && a.isWrapDB(p)) return use(p, key);
      if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== x) return given(x, p, key);
      if (ts.isSpreadAssignment(p)) return use(p.parent, key);
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) return key || keyOf(p.name) === undefined ? stray(p) : use(p.parent as ts.Expression, keyOf(p.name)!);
      if (ts.isVariableDeclaration(p)) return hold(p, key);
      if (ts.isAwaitExpression(p)) return use(p, key);
      if (ts.isConditionalExpression(p)) return p.condition === x ? undefined : use(p, key);
      if (ts.isReturnStatement(p)) return back(fnOf(p)!, key);
      if (isFnNode(p) && p.body === x) return back(p, key);
      if (ts.isExpressionStatement(p) || ts.isTypeOfExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isIfStatement(p)) return;
      if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind;
        if (LOGICAL.has(op)) return use(p, key);
        const own = op === ts.SyntaxKind.EqualsToken && !key ? ownMember(a, skipOuter(p.left)) : undefined;
        const box = own?.parent as ts.ObjectLiteralExpression | undefined;
        if (own && box && !box.properties.some((q) => this.asksItself(q, ANY))) return p.left === x ? undefined : (use(box, keyOf(own.name)!), use(p, key));
        if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken || op === ts.SyntaxKind.InKeyword) return;
      }
      stray(p);
    };
    const inputs: FnNode[] = [];
    const visit = (n: ts.Node): void => {
      // (`onSuccess: async ({ ctx }) => …`, of a builder.)
      if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) || ts.isMethodDeclaration(n)) && keyOf(n.name) === "onSuccess") {
        const e = ts.isMethodDeclaration(n) ? undefined : ts.isPropertyAssignment(n) ? n.initializer : n.name;
        const fns = ts.isMethodDeclaration(n) ? [n] : a.eachFns(e!);
        if (fns) inputs.push(...fns);
        else if (e && a.checker.getTypeAtLocation(e).getCallSignatures().some((s) => s.parameters.length > 0)) stray(n);
      }
      if (ts.isParameter(n) && isFnNode(n.parent) && a.ctxType(n.type)?.path.length === 1) hold(n, "");
      ts.forEachChild(n, visit);
    };
    a.eachFile(visit);
    for (const f of inputs) if (paramsOf(f)[0]) hold(paramsOf(f)[0]!, "ctx");
    for (const [f, c] of a.candidates) if ((c.role === "handler" || c.role === "trigger") && paramsOf(f)[0]) hold(paramsOf(f)[0]!, "");
    for (const f of a.actionHandlers) if (paramsOf(f)[0]) hold(paramsOf(f)[0]!, "");
    this.strays = { at: bad };
    return bad;
  }
  /** Whether a function that takes something is written in `n`. */
  private hasOwn(n: ts.Node): boolean {
    return (isFnNode(n) && paramsOf(n).length > 0) || !!ts.forEachChild(n, (x) => this.hasOwn(x) || undefined);
  }
  /** Whether a value of type `t` may hold a function of the app that takes something, as far as the type says. */
  private runsOwn(t: ts.Type, at: ts.Node, depth = 0): boolean {
    const { checker } = this.a;
    if (depth > 4) return true;
    return this.parts(t).some((p) => {
      if (!(p.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return false;
      if (p.getCallSignatures().some((s) => s.parameters.length > 0 && (!s.declaration || this.a.inProject(s.declaration)))) return true;
      if (checker.isArrayType(p) || checker.isTupleType(p)) return checker.getTypeArguments(p as ts.TypeReference).some((q) => this.runsOwn(q, at, depth + 1));
      return p.getProperties().some((s) => s.declarations?.some((d) => this.a.inProject(d)) && this.runsOwn(checker.getTypeOfSymbolAtLocation(s, at), at, depth + 1));
    });
  }
  private objects: Array<ts.SpreadAssignment | ts.ElementAccessExpression | ts.PropertyAssignment> | undefined;
  /** Each spread in an object of the app, each `x[key]`, and each member under a quoted name. */
  private get onObjects(): NonNullable<Caches["objects"]> {
    if (this.objects) return this.objects;
    const all: NonNullable<Caches["objects"]> = (this.objects = []);
    const visit = (n: ts.Node): void => {
      if (ts.isSpreadAssignment(n) || ts.isElementAccessExpression(n) || (ts.isPropertyAssignment(n) && ts.isStringLiteralLike(n.name))) all.push(n);
      ts.forEachChild(n, visit);
    };
    this.a.eachFile(visit);
    return all;
  }
  private said: Set<string> | undefined;
  /** Every text of the app that may be worked out as a name: the literals, but those that only name a member there, and the members of its objects. */
  private get texts(): Set<string> {
    if (this.said) return this.said;
    const all = (this.said = new Set<string>());
    const visit = (n: ts.Node): void => {
      if (ts.isStringLiteralLike(n) && !(ts.isElementAccessExpression(n.parent) && n.parent.argumentExpression === n) && !ts.isImportDeclaration(n.parent)) all.add(n.text);
      if (ts.isObjectLiteralElementLike(n) && n.name && ts.isIdentifier(n.name)) all.add(n.name.text);
      ts.forEachChild(n, visit);
    };
    this.a.eachFile(visit);
    return all;
  }
  private follow(root: ts.NewExpression | ts.PropertySignature, depth: number, seen: Set<ts.Node>): void {
    const c: Cache = { at: root, name: "", holders: new Map(), fields: new Map(), puts: [], types: new Set(), touches: new Map(), starts: [], takes: [], asks: [], sees: [], value: undefined, lives: root.getSourceFile() };
    if (ts.isPropertySignature(root)) c.slot = root;
    this.all.push(c);
    const a = this.a;
    const values: Array<Answer | undefined> = [];
    const made = new Set<ts.NewExpression | ts.ObjectLiteralExpression>();
    /** The accesses to its fields that were followed. */
    const known = new Set<ts.Node>();
    const visited = new Map<ts.Node, Set<string>>();
    /** Whether `n` is met for the first time as what holds it at `path`. */
    const first = (n: ts.Node, path: Path): boolean => {
      const at = visited.get(n) ?? new Set<string>();
      const key = path.join("\n");
      if (at.has(key)) return false;
      visited.set(n, at.add(key));
      if (path.length < 8) return true;
      lost(n); // (a type that contains itself)
      return false;
    };
    const holds = (h: Holder | FnNode, path: Path): void => void c.holders.set(h, [...(c.holders.get(h) ?? []), path]);
    const fail = (why: string) => void (c.problem ??= why);
    const lost = (n: ts.Node, by?: ts.Node) => fail(`\`${norm(n, 50)}\` (${a.where(n)}) uses it where the analysis does not look${by ? `: what it calls is not seen, and may ask for its object as \`${norm(by, 50)}\` (${a.where(by)}) does` : ""}. ${c.fields.size ? "Give its object only to functions of the project, and use each field by its name" : "Keep it in a `const` of the function that uses it and call only `get`, `set`, `has` and `delete` on it"}`);
    const inField = (n: ts.Node) => fail(`it is kept in an object or a class (${a.where(n)}), where the analysis does not follow it. Keep it in a \`const\` of the function that uses it, or in a closure (\`const load = loader(ctx)\`)`);

    const create = (n: ts.NewExpression, path: Path): void => {
      if (!first(n, path)) return;
      made.add(n);
      if (!path.some(isField)) seen.add(n);
      if (n.typeArguments?.[1]) path.length ? note(n.typeArguments[1], path.slice(1)) : c.types.add(n.typeArguments[1]);
      if (n.arguments?.length && !isNull(n.arguments[0]!) && !isUndefined(n.arguments[0]!)) fail(`it starts with entries (${a.where(n)}). Add them with \`set\``);
      if (!c.slot) {
        const v = this.typeAt(this.typeOf(n), [...path, GET], n);
        const w = v && this.held.awaited(v);
        const node = w ? undefined : this.valueNode(n, path, 0);
        if (w || node || n.typeArguments) values.push(w ? { truthy: w.truthy, maybeUndefined: w.maybeUndefined || w.empty.size > 0, nullable: w.nullable } : node && this.held.answerOf(node));
      }
      out(n, path);
    };
    const byName = new Set<string>();
    /**
     * What an app's builder puts on the ctx of its handlers, and what reads it there. A ctx goes everywhere, to packages
     * too, so it is not followed: what is on it is found by its name, in each place of the app that says it.
     */
    const onCtx = (path: Path): void => {
      const [name, ...rest] = path;
      const key = path.join("\n");
      if (byName.has(key)) return;
      byName.add(key);
      if (!isField(name) || name === ANY) return lost(root);
      const stray = this.strayCtx();
      if (stray) return lost(stray);
      // (Of a ctx, whatever its type says there; of anything else, what has such a cache by its type.)
      const has = (e: ts.Node) => this.leads(a.checker.getTypeAtLocation(e), rest, e) !== "no";
      const toCtx = (o: ts.Node) => ts.isObjectLiteralExpression(o) && this.isForCtx(o, path);
      for (const n of a.spelled(name)) {
        const p = n.parent;
        if (ts.isPropertyAccessExpression(p) && p.name === n) {
          if (this.ofCtx.has(p) || has(p)) use(p, path);
        } else if (ts.isBindingElement(p) && (p.propertyName ?? p.name) === n && ts.isObjectBindingPattern(p.parent)) {
          if (this.ofCtx.has(p) || has(p.name)) bound(p, rest);
        } else if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name === n && ts.isObjectLiteralExpression(p.parent)) {
          if (toCtx(p.parent) || has(ts.isPropertyAssignment(p) ? p.initializer : n)) literal(p.parent, path);
        } else if ((ts.isMethodDeclaration(p) || ts.isAccessor(p)) && p.name === n && toCtx(p.parent)) lost(p);
      }
      for (const n of this.onObjects) {
        // (`{ ...ctx, ...runs }`, and what names no member that can be read here: `ctx["run"]`, `{ "run": x }`, `ctx[key]`.)
        if (ts.isSpreadAssignment(n)) {
          if (this.isCtx(n.expression)) continue;
          const t = a.checker.getTypeAtLocation(n.expression);
          if (this.leads(t, path, n) === "yes") from(n.expression, path);
          else if (this.isOpen(t) && toCtx(n.parent)) lost(n);
        } else if (ts.isElementAccessExpression(n)) {
          const at = skipOuter(n.argumentExpression);
          if (ts.isStringLiteralLike(at) ? at.text === name && (this.ofCtx.has(n) || has(n)) : this.isCtx(n.expression)) lost(n);
        } else if (keyOf(n.name) === name && ts.isStringLiteralLike(n.name) && (toCtx(n.parent) || has(n.initializer))) literal(n.parent, path);
      }
      // (`Object.fromEntries(…) as Runs`: a name that `Runs` does not say may be on it too, if the app has it anywhere as a text.)
      if (named) for (const n of this.ofCtx) {
        const key = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isElementAccessExpression(n) ? memberOf(n) : keyIn(n as ts.BindingElement);
        const v = ts.isBindingElement(n) ? n.name : n;
        if (key !== undefined && !named.has(key) && !OF_CONVEX.has(key) && this.texts.has(key) && !(ts.isBindingElement(n) && n.dotDotDotToken) && has(v)) lost(n);
      }
    };
    /** The names that a type says of what is under computed ones, once it is on the ctx. */
    let named: Set<string> | undefined;
    const outs = new Map<ts.Node, Set<string>>();
    /** Where the value of `e` goes. */
    const out = (e: ts.Expression, path: Path): void => {
      const x = outer(e);
      const p = x.parent;
      const gone = outs.get(x) ?? new Set<string>();
      if (gone.has(path.join("\n"))) return;
      outs.set(x, gone.add(path.join("\n")));
      if (ts.isExpressionStatement(p) || testOf(x)) return;
      // (`for (const n of run.names)`, of what is a list by its type: only a list has what that asks for.)
      if (this.isCollection(x, path) && ((isAccess(p) && p.expression === x && (ts.isPropertyAccessExpression(p) ? p.name.text : memberOf(p)) !== path[0]) || (ts.isForOfStatement(p) && p.expression === x) || ts.isSpreadElement(p))) return;
      if (ts.isVariableDeclaration(p) || ts.isParameter(p)) return hold(p, path);
      if (ts.isPropertyDeclaration(p)) return inField(p);
      // (What an async function returns, awaited: neither a map nor an object is waited for.)
      if (ts.isAwaitExpression(p)) return out(p, path);
      if (ts.isArrayLiteralExpression(p) && !p.elements.slice(0, p.elements.indexOf(x)).some(ts.isSpreadElement)) return out(p, [String(p.elements.indexOf(x)), ...path]);
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
        const key = keyOf(p.name);
        if (key === undefined || !ts.isObjectLiteralExpression(p.parent)) return lost(p);
        c.fields.set(p, path);
        return out(p.parent, [key, ...path]);
      }
      if (ts.isSpreadAssignment(p)) {
        if (isOver(p, path[0])) return;
        // (`{ ...ctx, ...runs }`: found by its names from there on, which the type says.)
        const names = path[0] === ANY && this.isForCtx(p.parent, path) ? this.namesIn(a.checker.getTypeAtLocation(x), x) : undefined;
        for (const m of names ?? []) (named ??= new Set()).add(m);
        return names ? names.forEach((m) => out(p.parent, [m, ...path.slice(1)])) : isField(path[0]) ? out(p.parent, path) : lost(p);
      }
      if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind;
        if (p.right === x && GIVES.has(op)) {
          from(p.left, path);
          return out(p, path);
        }
        // (`caches && x`: only an empty one comes out on the left.)
        if (op === ts.SyntaxKind.AmpersandAmpersandToken && p.left === x) return;
        return LOGICAL.has(op) ? out(p, path) : lost(p);
      }
      if (ts.isConditionalExpression(p)) return out(p, path);
      if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) {
        const f = ts.isArrowFunction(p) ? p : fnOf(p);
        return f ? returned(f, path) : lost(p);
      }
      if (ts.isPropertyAccessExpression(p) && p.expression === x) return use(p, path);
      if (ts.isElementAccessExpression(p) && p.expression === x && isField(path[0])) return element(p, path);
      if (ts.isCallExpression(p) && p.expression !== x) {
        const callee = skipOuter(p.expression);
        // (Ember's triggers fire on every write: it is the ctx it is given.)
        if (a.isWrapDB(p)) return out(p, path);
        if (this.a.promiseStatic(p) === "all" && isField(path[0])) return out(p, path);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "set" && p.arguments[1] === x) return this.isMap(callee.expression) ? from(callee.expression, [GET, ...path]) : lost(p);
        // (Each that it may run: `RULES[kind].open({ ctx, cache })`. One that does not take it does nothing with it.)
        const fns = a.runsAt(callee);
        const i = p.arguments.indexOf(x);
        const params = fns?.flatMap((f) => paramsOf(f)[i] ?? []) ?? [];
        if (fns && !p.arguments.some(ts.isSpreadElement) && fns.every((f) => !usesArguments(f) && !(paramsOf(f).at(-1)?.dotDotDotToken && paramsOf(f).length <= i + 1))) return params.forEach((q) => hold(q, path));
      }
      lost(p);
    };
    /** What gives `e` its value. */
    const from = (e: ts.Expression, path: Path): void => {
      const x = skipOuter(e);
      if (isNull(x) || isUndefined(x) || this.isCollection(x, path)) return; // (a list: what may be in its place is followed from there)
      if (ts.isNewExpression(x)) return ts.isIdentifier(x.expression) && MAPS.has(x.expression.text) && (path.some(isField) ? path[0] === GET : this.depth(x) === path.length) ? create(x, path) : lost(x);
      if (ts.isObjectLiteralExpression(x) && isField(path[0])) return literal(x, path);
      if (ts.isAwaitExpression(x)) return from(x.expression, path);
      if (ts.isArrayLiteralExpression(x) && isField(path[0]) && !x.elements.some(ts.isSpreadElement)) return x.elements[Number(path[0])] ? from(x.elements[Number(path[0])]!, path.slice(1)) : lost(x);
      if (ts.isIdentifier(x)) {
        let d = a.declOf(x);
        for (; d && ts.isBindingElement(d); d = d.parent.parent as ts.Declaration) {
          const key = keyIn(d);
          if (key === undefined && !(d.dotDotDotToken && ts.isObjectBindingPattern(d.parent))) return lost(x);
          if (key !== undefined) path = [key, ...path];
        }
        return d && a.inProject(d) && (ts.isVariableDeclaration(d) || ts.isParameter(d)) ? hold(d, path) : lost(x);
      }
      if (ts.isConditionalExpression(x)) return [x.whenTrue, x.whenFalse].forEach((y) => from(y, path));
      if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return (x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [x.right] : [x.left, x.right]).forEach((y) => from(y, path));
      // (`const books = (run.books ??= new Map())`: what is there, or what is put there.)
      if (ts.isBinaryExpression(x) && GIVES.has(x.operatorToken.kind)) return (x.operatorToken.kind === ts.SyntaxKind.EqualsToken ? [x.right] : [x.left, x.right]).forEach((y) => from(y, path));
      if (ts.isCallExpression(x)) {
        const callee = skipOuter(x.expression);
        if (this.a.promiseStatic(x) === "all" && x.arguments[0] && isField(path[0])) return from(x.arguments[0], path);
        if (a.isWrapDB(x)) return from(x.arguments[0]!, path);
        const pairs = isField(path[0]) ? this.pairsOf(x) : undefined;
        if (pairs) {
          if (path.length === 1) c.puts.push(...pairs.map((e) => ({ name: path[0]!, e })));
          return pairs.forEach((y) => from(y, path.slice(1)));
        }
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "get" && this.isMap(callee.expression)) return from(callee.expression, [GET, ...path]);
        const fns = a.runsAt(callee);
        if (fns) return fns.forEach((f) => returned(f, path));
      }
      if (ts.isElementAccessExpression(x)) return from(x.expression, [memberOf(x), ...path]);
      if (ts.isPropertyAccessExpression(x)) {
        const d = a.declOf(x.name);
        return !d || ts.isPropertyDeclaration(d) || ts.isParameter(d) || x.expression.kind === ts.SyntaxKind.ThisKeyword ? inField(x) : from(x.expression, [x.name.text, ...path]);
      }
      lost(x);
    };
    const literal = (x: ts.ObjectLiteralExpression, path: Path): void => {
      if (!first(x, path)) return;
      made.add(x);
      const [key, ...rest] = path;
      for (const p of x.properties) {
        const of = this.asksItself(p, key);
        if (of) lost(of);
        if (ts.isSpreadAssignment(p)) isOver(p, key) || from(p.expression, path);
        else if (keyOf(p.name) === undefined) lost(p);
        else if (key !== ANY && keyOf(p.name) !== key) continue;
        else if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) lost(p);
        else {
          c.fields.set(p, rest);
          const v = ts.isPropertyAssignment(p) ? p.initializer : p.name;
          if (c.slot && !rest.length) start(v, p);
          else from(v, rest);
        }
      }
    };
    /** `runs[key]`, and `runs[key] = accumulator.create()`. */
    const element = (p: ts.ElementAccessExpression, path: Path): void => {
      const key = memberOf(p);
      const [name, ...rest] = path;
      if (key !== ANY && name !== ANY && key !== name) return ts.isCallExpression(outer(p).parent) && (outer(p).parent as ts.CallExpression).expression === outer(p) ? lost(outer(p).parent) : undefined;
      if ((c.slot && !rest.length) || !first(p, path)) return c.slot && !rest.length ? lost(p) : undefined;
      const x = outer(p);
      const w = x.parent;
      if (ts.isDeleteExpression(w)) return void (c.resets = true);
      if (!ts.isBinaryExpression(w) || w.left !== x || writeOf(x) === undefined) return out(p, rest);
      if (!GIVES.has(w.operatorToken.kind)) return lost(w);
      // (`run[key] = new Set()`, where it is by its name.)
      const put = skipOuter(w.right);
      if (key === ANY && name !== ANY && ts.isNewExpression(put) && !this.isMap(put)) return lost(w);
      if (!rest.length) c.puts.push({ name: key, e: w.right });
      from(w.right, rest);
      out(w, rest);
    };
    const hold = (v: ts.VariableDeclaration | ts.ParameterDeclaration, path: Path): void => {
      if (ts.isIdentifier(v.name)) {
        // (What else is given to a list has no such field. What is done with it is asked: its type may not be what it is.)
        if (this.isCollection(v.name, path)) return first(v, path) ? parts(v, path) : undefined;
      }
      if (!first(v, path)) return;
      // (It asks none of them for it: what other calls give that parameter is not this one.)
      const past = ts.isParameter(v) ? this.passes(v, path) : undefined;
      if (past) return past.forEach((d) => (d === v || first(d, path)) && holds(d, path));
      holds(v, path);
      if (v.type) note(v.type, path);
      if (ts.isParameter(v)) {
        const f = v.parent;
        if (isFnNode(f) && this.isSentTo(v, f, path)) return;
        // (Of a type, `open: (input: Input) => boolean`: what is given to it is followed where it is given.)
        if (!isFnNode(f) && inType(v)) return;
        const by = isFnNode(f) ? a.runOf(f) : null;
        const isCtx = !!by?.built && paramsOf(f as FnNode)[0] === v && isField(path[0]);
        const calls = by && (isCtx || !by.built) ? by.calls : null;
        if (!calls) return fail(`it is handed to \`${isFnNode(f) ? a.nameOf(f) : norm(f, 40)}\` (${a.where(f)}), not every call of which can be followed`);
        const i = paramsOf(f).indexOf(v);
        for (const call of calls) {
          if (call.arguments.slice(0, i + 1).some(ts.isSpreadElement)) lost(call);
          else if (call.arguments[i]) from(call.arguments[i]!, path);
        }
        if (v.initializer) from(v.initializer, path);
        // (The ctx of a handler has what the `input` of its builder returned.)
        if (isCtx) onCtx(path);
      } else {
        if (exported(v)) return fail(`it is exported (${a.where(v)}), so another module may use it. ${fnOf(v) ? "" : "Keep it, and the function that reads it, in one module"}`.trim());
        const w = ts.isIdentifier(v.name) ? this.held.assigned(v) : v.initializer && [v.initializer];
        if (!w) return lost(v);
        for (const e of w) from(e, path);
      }
      parts(v, path);
    };
    /** What reads a variable, or each name of `const { a, b } = caches`. */
    const parts = (v: Holder, path: Path): void => {
      if (ts.isIdentifier(v.name)) {
        for (const r of a.refsOf(v)) {
          if (!this.held.isWritten(r)) out(r, path);
          else if (ts.isBindingElement(v)) lost(r);
        }
        return;
      }
      const [key, ...rest] = path;
      if (!isField(key) || (ts.isArrayBindingPattern(v.name) && v.name.elements.some((el) => ts.isBindingElement(el) && el.dotDotDotToken))) return lost(v);
      let named = false;
      for (const el of v.name.elements) {
        if (!ts.isBindingElement(el)) continue;
        // (Of what is under a computed name, each may be it.)
        if (el.dotDotDotToken) {
          if (!named) bound(el, path);
          continue;
        }
        const name = keyIn(el);
        if (name === undefined) return lost(el);
        if (key === ANY ? this.isUsedPlain(el.name) : name !== key) continue;
        named = key !== ANY;
        bound(el, rest);
      }
    };
    const bound = (el: ts.BindingElement, inner: Path): void => {
      if (c.slot && !inner.length) return lost(el);
      if (!first(el, inner)) return;
      known.add(el.propertyName ?? el.name);
      holds(el, inner);
      if (el.initializer) from(el.initializer, inner);
      parts(el, inner);
    };
    const returned = (f: FnNode, path: Path): void => {
      if (!first(f, path)) return;
      holds(f, path);
      if (f.type) note(f.type, path);
      const all = path[0] === "1" ? this.entriesOf(f) : undefined;
      const by = all ? null : a.runOf(f);
      // (`customCtx((ctx) => ({ run }))` gives what is on the ctx; any other `input`, an object that has it.)
      const isOnlyCtx = a.callers.givesOnlyCtx(f);
      const isInput = !!by?.built && a.callers.isInput(f) && (isOnlyCtx ? isField(path[0]) : path[0] === "ctx" && path.length > 1);
      const calls = by && (isInput || !by.built) ? by.calls : null;
      if (!calls && !all) fail(`\`${a.nameOf(f)}\` (${a.where(f)}) returns it, and not every call of it can be followed`);
      for (const r of a.returnsOf(f)) if (r) from(r, path);
      if (isInput) onCtx(isOnlyCtx ? path : path.slice(1));
      if (all) return out(all, [ANY, ...path.slice(1)]);
      for (const call of calls ?? []) out(call, path);
    };
    /** A type that says what it is: rewritten, and everything else of that type followed too. */
    const note = (t: ts.TypeNode, path: Path): void => {
      if (c.slot && !path.length) return void c.types.add(t);
      if (ts.isTypeReferenceNode(t) && /^(Promise(Like)?|Awaited)$/.test(t.typeName.getText()) && t.typeArguments?.[0]) return note(t.typeArguments[0], path);
      if (ts.isIndexedAccessTypeNode(t)) return indexOf(t) === undefined ? undefined : note(t.objectType, [indexOf(t)!, ...path]);
      if (!path.some(isField)) return void c.types.add(t);
      const [s, ...rest] = path;
      if (ts.isParenthesizedTypeNode(t)) return note(t.type, path);
      if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) return t.types.forEach((x) => note(x, path));
      if (ts.isTypeLiteralNode(t)) return members(t.members, path);
      if (ts.isTupleTypeNode(t)) return t.elements[Number(s)] && !t.elements.some(ts.isRestTypeNode) ? note(t.elements[Number(s)]!, rest) : undefined;
      if (!ts.isTypeReferenceNode(t)) return;
      const d = ts.isIdentifier(t.typeName) ? a.declOf(t.typeName) : undefined;
      if (d && a.inProject(d) && (ts.isTypeAliasDeclaration(d) || ts.isInterfaceDeclaration(d))) return declared(d, path);
      const name = t.typeName.getText();
      if (s === GET && MAPS.has(name) && t.typeArguments?.[1]) note(t.typeArguments[1], rest);
      else if ((WHOLE.has(name) || picks(t, s)) && t.typeArguments?.[0]) note(t.typeArguments[0], path);
    };
    const members = (ms: ts.NodeArray<ts.TypeElement>, [s, ...rest]: Path): void => {
      for (const m of ms) {
        if (!m.name || (s === ANY ? this.leads(a.checker.getTypeAtLocation(m), rest, m) !== "yes" : keyOf(m.name) !== s)) continue;
        if (!ts.isPropertySignature(m) || !m.type) return lost(m);
        if (!first(m, rest)) continue;
        c.fields.set(m, rest);
        note(m.type, rest);
      }
    };
    const declared = (d: ts.TypeAliasDeclaration | ts.InterfaceDeclaration, path: Path): void => {
      if (!first(d, path) || this.isWithout(a.checker.getTypeAtLocation(d.name), path, d)) return;
      if (d.typeParameters || (ts.isInterfaceDeclaration(d) && d.heritageClauses)) return lost(d.name);
      if (ts.isInterfaceDeclaration(d)) members(d.members, path);
      else note(d.type, path);
      for (const r of a.named(d)) if (ts.isTypeReferenceNode(r.parent)) typed(r.parent, path);
        else lost(r.parent);
    };
    /** What has the type `t`. */
    const typed = (t: ts.TypeNode, path: Path): void => {
      const p = t.parent;
      if (ts.isParenthesizedTypeNode(p) || ts.isUnionTypeNode(p) || ts.isIntersectionTypeNode(p)) return typed(p, path);
      if ((ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.type === t) return hold(p, path);
      if (isFnNode(p) && p.type === t) return returned(p, path);
      if (ts.isPropertySignature(p) && p.type === t && keyOf(p.name) !== undefined) {
        const up = [keyOf(p.name)!, ...path];
        c.fields.set(p, path);
        return ts.isInterfaceDeclaration(p.parent) ? declared(p.parent, up) : typed(p.parent as ts.TypeNode, up);
      }
      if (ts.isTypeAliasDeclaration(p)) return declared(p, path);
      if (ts.isTypeReferenceNode(p) && WHOLE.has(p.typeName.getText())) return typed(p, path);
      const picked = ts.isTypeReferenceNode(p) && p.typeArguments?.[0] === t ? picks(p, path[0]) : undefined;
      if (picked !== undefined) return picked ? typed(p as ts.TypeNode, path) : undefined;
      if (ts.isIndexedAccessTypeNode(p) && p.objectType === t && indexOf(p) !== undefined) return indexOf(p) === path[0] || path[0] === ANY ? typed(p as ts.TypeNode, path.slice(1)) : undefined;
      if (ts.isTypeReferenceNode(p) && MAPS.has(p.typeName.getText()) && p.typeArguments?.[1] === t) return typed(p, [GET, ...path]);
      if (ts.isNewExpression(p) && p.typeArguments?.[1] === t && ts.isIdentifier(p.expression) && MAPS.has(p.expression.text)) return create(p, [GET, ...path]);
      // (`new Triggers<DataModel, MutationCtx & Runs>()` holds none: it says what is on the ctx, which is found by its names.)
      if (ts.isNewExpression(p) && ((of) => of?.name === "Triggers" && of.module === "convex-helpers/server/triggers")(a.exportOf(p.expression))) return;
      if (ts.isCallExpression(p) && p.typeArguments?.includes(t) && a.runsAt(skipOuter(p.expression)) && p.arguments.every((x) => given(x, path))) return;
      if ((ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) && p.type === t) {
        from(p.expression, path);
        return out(p, path);
      }
      lost(p);
    };
    /**
     * What a call that names the type (`counter<Run>({ create, flush: (ctx, run) => … })`) is given: objects that are written there, of
     * functions of the app, followed by what each takes and gives. What the call does with them is followed by their values.
     */
    const given = (e: ts.Expression, path: Path): boolean => {
      const x = skipOuter(e);
      if (ts.isObjectLiteralExpression(x)) {
        if (this.leads(this.typeOf(x), path, x) === "yes") return (literal(x, path), true);
        return x.properties.every((p) => (ts.isPropertyAssignment(p) ? given(p.initializer, path) : ts.isShorthandPropertyAssignment(p) ? given(p.name, path) : ts.isMethodDeclaration(p) && ofFn(p, path)));
      }
      if (this.isPlain(this.typeOf(x))) return true;
      const fns = this.typeOf(x).getCallSignatures().length ? a.heldAt(x) : undefined;
      return !!fns && fns.every((f) => ofFn(f, path));
    };
    const ofFn = (f: FnNode, path: Path): boolean => {
      for (const q of paramsOf(f)) if (this.leads(a.checker.getTypeAtLocation(q), path, q) === "yes") hold(q, path);
      const t = a.checker.getSignatureFromDeclaration(f)?.getReturnType();
      if (t && this.leads(a.checker.getAwaitedType(t) ?? t, path, f) === "yes") returned(f, path);
      return true;
    };
    /** What a field that holds one Promise is given. */
    const start = (e: ts.Expression, by: ts.Node): void => {
      const x = skipOuter(e);
      if (isNull(x) || isUndefined(x)) return void (c.resets ||= ts.isBinaryExpression(by));
      if (ts.isPropertyAccessExpression(x) && a.declOf(x.name) === c.slot) return lost(x); // (copied from another)
      c.starts.push({ e, set: by });
      this.sets.set(by, e);
    };
    /** A read of a field that holds one Promise, or an assignment to it. */
    const slotUse = (p: ts.PropertyAccessExpression): void => {
      const f = fnOf(p);
      if (f && !c.touches.has(f)) c.touches.set(f, p);
      const x = outer(p);
      const w = x.parent;
      if (ts.isDeleteExpression(w)) return void (c.resets = true);
      this.used.set(ts.isBinaryExpression(w) && w.left === x && writeOf(x) !== undefined ? w : p, c);
      if (!ts.isBinaryExpression(w) || w.left !== x || writeOf(x) === undefined) {
        c.takes.push(p);
        c.asks.push(p);
        c.sees.push(p);
        this.reads.set(p, c);
        return;
      }
      const settle = this.settler(p, f);
      if (settle) return fail(`the \`.${settle}\` at ${a.where(w)} changes it when a load ends (\`${norm(w, 40)}\`). Once synchronous the load ends before it is kept, so that runs first: remove it, the object lives as long as the call`);
      if (!GIVES.has(w.operatorToken.kind)) return lost(w);
      if (w.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
        c.asks.push(p);
        c.sees.push(p);
        this.reads.set(p, c);
      }
      start(w.right, w);
      if (!ts.isExpressionStatement(outer(w).parent)) {
        c.takes.push(w);
        this.reads.set(w, c);
      }
    };
    const use = (p: ts.PropertyAccessExpression, path: Path): void => {
      const m = p.name.text;
      if (isField(path[0])) {
        const rest = path.slice(1);
        if (path[0] === ANY ? this.isUsedPlain(p) : m !== path[0]) return this.asksOther(p, path[0]) ? lost(outer(p).parent, a.heldAt(p) ? undefined : this.anyThis(path[0])) : undefined;
        if (!first(p, path)) return;
        known.add(p.name);
        if (c.slot && !rest.length) return slotUse(p);
        const x = outer(p);
        const w = x.parent;
        if (ts.isDeleteExpression(w)) return void (c.resets = true);
        if (!ts.isBinaryExpression(w) || w.left !== x || writeOf(x) === undefined) return out(p, rest);
        if (!GIVES.has(w.operatorToken.kind)) return lost(w);
        from(w.right, rest);
        return out(w, rest);
      }
      const call = p.parent;
      const f = fnOf(p);
      const inner = path.length > 0; // (a map around it)
      if (f && !c.touches.has(f)) c.touches.set(f, p);
      if (!inner && ["size", "keys", "has", "get", "values"].includes(m)) c.sees.push(p);
      if (m === "size") return;
      if (!ts.isCallExpression(call) || call.expression !== p || call.arguments.some(ts.isSpreadElement)) return lost(p);
      const settle = this.settler(p, f);
      if (settle && !inner) return fail(`the \`.${settle}\` at ${a.where(call)} changes it when a load ends (\`${norm(call, 40)}\`). Once synchronous the load ends before it is put in the cache, so that runs first: remove it, the cache lives as long as the call`);
      const key = call.arguments[0];
      if (key && this.isWeak(p.expression) && !c.problem && !this.isCtx(key)) {
        const run = this.keptIn(key);
        if (run) runs.set(p, run);
        else weak.push(p);
      } else if (key && this.isWeak(p.expression)) byCtx = true;
      if (m === "get" || m === "set" || m === "has") this.used.set(call, c);
      if (m === "delete" || m === "clear") c.resets = true;
      if (HARMLESS.has(m)) return;
      if (m === "get" && key) {
        if (inner) return out(call, path.slice(1));
        c.takes.push(call);
        c.asks.push(call);
        this.reads.set(call, c);
        return;
      }
      if (m === "set" && call.arguments[1]) {
        if (inner) from(call.arguments[1], path.slice(1));
        else {
          c.starts.push({ e: call.arguments[1], set: call, key: call.arguments[0]! });
          this.sets.set(call, call.arguments[1]);
        }
        // (What `set` gives is the cache: nothing takes it in a statement, or in `ids.forEach((id) => cache.set(id, …))`.)
        const to = outer(call).parent;
        const each = ts.isArrowFunction(to) ? outer(to).parent : undefined;
        const callee = each && ts.isCallExpression(each) && each.expression !== to ? skipOuter(each.expression) : undefined;
        return ts.isExpressionStatement(to) || ts.isVoidExpression(to) || (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "forEach") ? undefined : out(call, path);
      }
      if (m === "values" && !inner && this.awaitedTogether(call)) return void this.reads.set(call, c);
      lost(call);
    };
    const weak: ts.Node[] = [];
    const runs = new Map<ts.Node, string>();
    let byCtx = false;

    if (ts.isPropertySignature(root)) {
      c.fields.set(root, []);
      c.types.add(root.type!);
      const up = [keyOf(root.name)!];
      if (ts.isInterfaceDeclaration(root.parent)) declared(root.parent, up);
      else typed(root.parent as ts.TypeNode, up);
      values.push(this.held.answerOf(root.type!) ?? this.held.awaited(a.checker.getTypeFromTypeNode(root.type!)));
    } else create(root, Array<string>(depth).fill(GET));
    // Every use of a field has to be one of those (`this.a` in a method of the object is not).
    for (const d of c.fields.keys())
      for (const r of a.named(d as ts.PropertySignature)) if (!known.has(r) && ((ts.isPropertyAccessExpression(r.parent) && r.parent.name === r) || (ts.isBindingElement(r.parent) && r.parent.propertyName === r))) lost(r.parent);
    const vars = [...c.holders.keys()].filter((h): h is ts.VariableDeclaration => !isFnNode(h) && ts.isVariableDeclaration(h));
    const top = vars.find((v) => !fnOf(v));
    if (top) c.top = top;
    const fields = [...c.fields.keys()].filter((d) => !c.fields.get(d)!.length);
    const field = c.slot ?? fields.find(ts.isPropertySignature) ?? fields[0];
    c.at = field ?? top ?? vars[0] ?? root;
    if (field) {
      const key = keyOf((field as ts.PropertySignature).name)!;
      const by = [...c.holders].find(([h, paths]) => !isFnNode(h) && ts.isIdentifier(h.name) && paths.some((path) => path.length === 1 && path[0] === key))?.[0] as Holder | undefined;
      c.name = by ? `${by.name.getText()}.${key}` : key;
    } else c.name = ts.isVariableDeclaration(c.at) ? c.at.name.getText() : ((n) => (n && !isFnNode(n) ? n.name.getText() : norm(root, 40)))([...c.holders.keys()][0]);
    const homes = new Set([...made].map(fnOf));
    const home = [...homes][0];
    if (homes.size === 1 && home && !c.holders.has(home)) c.lives = home;
    // Module level: only per call, by the ctx.
    const shared = vars.find((v) => this.atModule(v) && !(this.isWeakVar(v) && !weak.length)) ?? [...made].find((n) => this.atModule(n) && !this.isWeak(n));
    const home1 = shared && fnOf(shared);
    if (home1 && this.unseen.has(home1)) c.problem ??= `it is made in \`${a.nameOf(home1)}\` (${a.where(home1)}), which is handed over, so not every call of it can be followed. Call it by its name in the function that uses what it makes`;
    else if (shared) c.problem = `it ${home1 ? "lives as long as the isolate" : "is at module level"}${weak.length ? ` and \`${norm(weak[0]!.parent, 50)}\` keys it by something other than \`ctx\`` : ""}: ${MODULE_WHY}. (\`${norm(shared, 50)}\`, ${a.where(shared)})`;
    if (runs.size && !c.problem) this.byKept.push({ keys: new Set(runs.values()), at: c.at, name: c.name, use: [...runs.keys()][0]! });
    const trigger = !c.problem && (byCtx || !runs.size) && vars.some((v) => this.atModule(v)) ? [...c.touches.keys()].map((f) => this.inTrigger(f)).find(Boolean) : undefined;
    if (trigger) c.problem = this.triggerWhy(trigger);
    // (`new Map()` where a variable, a parameter, a function or a field says what it is.)
    if (!values.length)
      for (const [h, path] of [...[...c.holders].flatMap(([h, paths]) => paths.map((path) => [h, path] as const)), ...c.fields]) {
        const type = (h as { type?: ts.TypeNode }).type;
        const node = type && this.dig(type, path);
        if (node) values.push(this.held.answerOf(node));
      }
    c.value = either(values);
    // (By its type: `caches.pending = c ? load() : null` gives it one too.)
    if (c.slot && c.value?.nullable && this.parts(a.checker.getTypeFromTypeNode(c.slot.type!)).some((t) => t.flags & ts.TypeFlags.Null)) c.problem ??= `\`${c.name}\` can be \`null\` while nothing was loaded, and its load can answer \`null\` too. Leave it \`undefined\` until then`;
    if (!c.problem) this.checkQueue(c);
    if (!c.problem) this.checkTypes(c);
    if (!c.problem) for (const t of c.asks) {
      const why = this.testWhy(c, t);
      if (why) c.problem ??= why;
    }
    for (const f of c.touches.keys()) for (let x: FnNode | undefined = f; x; x = fnOf(x)) if (a.candidates.get(x)?.mixed?.param.type && !a.candidates.get(x)?.callbacks) c.problem ??= `\`${a.nameOf(x)}\` (${a.where(x)}), which also takes an ActionCtx, uses it. Give queries and mutations a helper of their own`;
  }
  /**
   * Whether `v` is the `args` of a function of Convex, `mutation({ handler: async (ctx, args) => ship(ctx, args) })`: what a
   * caller sends is data, so no map and no Promise comes in it, whatever a type of the helper it goes on to says it may have
   * (`{ ids: Id[]; run?: Run }`). Not one that the app calls by itself (`ship(ctx, { run })`), which Convex allowed. (What
   * the `input` of its builder adds under the same name is followed from where the app makes it.)
   */
  private isSentTo(v: ts.ParameterDeclaration, f: FnNode, path: Path): boolean {
    const a = this.a;
    if (paramsOf(f)[1] !== v || v.dotDotDotToken || v.initializer || usesArguments(f) || !isField(path[0]) || !this.isLeft(v, path)) return false;
    const own = outer(f as ts.Expression).parent;
    const o = ts.isPropertyAssignment(own) && keyOf(own.name) === "handler" ? own.parent : ts.isMethodDeclaration(f) && keyOf(f.name) === "handler" ? f.parent : undefined;
    const call = o ? (ts.isObjectLiteralExpression(o) ? outer(o).parent : undefined) : own;
    if (!call || !ts.isCallExpression(call) || skipOuter(call.arguments[0]!) !== (o ?? f) || !a.builderKind(call.expression)) return false;
    const d = outer(call).parent;
    // (Its name is given to nothing that could call it: a reference to it is by `api`.)
    return ts.isExportAssignment(d) ? false : ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && !a.references.of(d).length && !a.references.exposed(d);
  }
  /**
   * Whether the functions that have what `v` holds leave what `path` leads to in it as it was sent, with every other name of
   * it. What is accepted: to read a member, to ask whether it is there, to give it another name, to copy it (what the copy
   * holds deeper is the same, and is followed), to put it in an object that is written out, and to hand it to a function of
   * the app, which is followed too. Anything else may write to it, or hand it to who does.
   */
  private isLeft(v: ts.ParameterDeclaration | ts.VariableDeclaration | ts.BindingElement, path: Path, seen = new Set<string>()): boolean {
    const a = this.a;
    if (!isField(path[0])) return true; // (What it leads to: no map, and nothing in one, is sent.)
    if (path.includes(ANY)) return false;
    const key = `${a.where(v)} ${v.pos} ${path.join("\n")}`;
    if (seen.has(key)) return true;
    seen.add(key);
    if (ts.isObjectBindingPattern(v.name)) {
      const isNamed = v.name.elements.some((el) => !el.dotDotDotToken && keyIn(el) === path[0]);
      return v.name.elements.every((el) => {
        const name = keyIn(el);
        if (el.dotDotDotToken) return isNamed || path.length < 2 || this.isLeft(el, path, seen);
        return name !== undefined && (name !== path[0] || (!el.initializer && this.isLeft(el, path.slice(1), seen))); // (`{ run = lazy() }`)
      });
    }
    if (!ts.isIdentifier(v.name) || (ts.isVariableDeclaration(v) && exported(v))) return false;
    const isKept = (e: ts.Expression, [name, ...rest]: Path): boolean => {
      const x = outer(e);
      const p = x.parent;
      if (!isField(name) || inType(x)) return true;
      if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) {
        const m = ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(skipOuter(p.argumentExpression)) ? (skipOuter(p.argumentExpression) as ts.StringLiteralLike).text : undefined;
        const at = outer(p);
        return m !== undefined && (m !== name || (writeOf(at) === undefined && !ts.isDeleteExpression(at.parent) && isKept(p, rest)));
      }
      if (ts.isSpreadAssignment(p)) return !rest.length || isKept(p.parent, [name, ...rest]);
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) return keyOf(p.name) !== undefined && isKept(p.parent as ts.Expression, [keyOf(p.name)!, name, ...rest]);
      if (ts.isVariableDeclaration(p)) return this.isLeft(p, [name, ...rest], seen);
      if (testOf(x) || ts.isExpressionStatement(p) || ts.isTypeOfExpression(p)) return true;
      if (ts.isAwaitExpression(p) || (ts.isConditionalExpression(p) && p.condition !== x) || (ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind))) return isKept(p, [name, ...rest]);
      const f = ts.isCallExpression(p) && p.expression !== x && !p.arguments.some(ts.isSpreadElement) ? a.functionOf(p.expression) : undefined;
      if (!f || a.references.hasKin(f) || usesArguments(f) || paramsOf(f).some((q) => q.dotDotDotToken)) return false;
      const to = paramsOf(f)[(p as ts.CallExpression).arguments.indexOf(x)];
      return !to || this.isLeft(to, [name, ...rest], seen);
    };
    return a.refsOf(v as ts.VariableDeclaration).every((r) => isKept(r, path));
  }
  /** Whether a type says what it has, and nothing where `path` leads: `Base`, of `Base & { notes: Map<…> }`. */
  private isWithout(t: ts.Type, path: Path, at: ts.Node): boolean {
    return isField(path[0]) && path[0] !== ANY && !this.isOpen(t) && this.leads(t, path, at) === "no";
  }
  /**
   * The names that an object goes by from the parameter `v` on, when none may ask it for what `path` leads to: `kit` of
   * `shelfOf(ctx, id, kit: Base)`, where `path` is `notes`. Another object of another call goes by them too, with a `notes` of
   * its own, and these two are not one. Undefined where one may. What is accepted, of each name: that its type says what it has,
   * and no such member; to read or write another member by its name, when that runs nothing that has the object as `this`; to
   * take others out of it; to ask whether it is there; to give it another name in a `const`; to give it to a function of the
   * app, for a parameter of which the same is true. A cast, a copy, a computed name, `in`, a list of its keys, a function of a
   * package or of the language, to put it in another object or to return it: none of these is.
   */
  private passes(v: ts.ParameterDeclaration | ts.VariableDeclaration, path: Path, all = new Set<ts.ParameterDeclaration | ts.VariableDeclaration>()): typeof all | undefined {
    const { a } = this;
    if (all.has(v)) return all;
    all.add(v);
    if (ts.isParameter(v) && (!isFnNode(v.parent) || v.dotDotDotToken || usesArguments(v.parent) || a.runOf(v.parent)?.built)) return undefined;
    if (ts.isVariableDeclaration(v) && (!(v.parent.flags & ts.NodeFlags.Const) || exported(v))) return undefined;
    if (!this.isWithout(a.checker.getTypeAtLocation(v), path, v)) return undefined;
    if (!ts.isIdentifier(v.name)) return ts.isObjectBindingPattern(v.name) && v.name.elements.every((el) => ![undefined, path[0]].includes(keyIn(el))) ? all : undefined;
    const isPassed = (r: ts.Expression): boolean => {
      const x = outer(r);
      const p = x.parent;
      if (inType(x)) return true;
      // (`(kit as Wide).shelves` too, but for what it is given to by such a type.)
      if (ts.isPropertyAccessExpression(p) && p.expression === x) return p.name.text !== path[0] && !this.asksOther(p, path[0]);
      if (ts.isExpressionStatement(p) || testOf(x)) return true;
      if (!this.isWithout(a.checker.getTypeAtLocation(x), path, x)) return false;
      if (ts.isVariableDeclaration(p) && p.initializer === x) return !!this.passes(p, path, all);
      if (!ts.isCallExpression(p) || p.expression === x || p.arguments.some(ts.isSpreadElement)) return false;
      const i = p.arguments.indexOf(x);
      return !!a.runsAt(skipOuter(p.expression))?.every((f) => !usesArguments(f) && !paramsOf(f).some((q) => q.dotDotDotToken) && (!paramsOf(f)[i] || !!this.passes(paramsOf(f)[i]!, path, all)));
    };
    return a.refsOf(v as ts.VariableDeclaration).every(isPassed) ? all : undefined;
  }
  /** Whether an object that is written out is a ctx, or is put on one: a copy, what an `input` gives, what is given where a type has `path` on it. */
  private isForCtx(o: ts.ObjectLiteralExpression, path: Path): boolean {
    const { a } = this;
    if (o.properties.some((p) => ts.isSpreadAssignment(p) && this.isCtx(p.expression))) return true;
    const at = outer(o).parent;
    if (ts.isPropertyAssignment(at) && keyOf(at.name) === "ctx") return true;
    const f = ts.isReturnStatement(at) ? fnOf(at) : isFnNode(at) ? at : undefined;
    if (f && a.callers.isInput(f)) return true;
    const t = path[0] === ANY ? undefined : a.checker.getContextualType(o);
    return !!t && this.leads(t, path, o) !== "no";
  }
  /** Where the member `p` of an object asks for the whole object, or for `key` of it, by `this`. */
  private asksItself(p: ts.ObjectLiteralElementLike, key: string | undefined): ts.Node | undefined {
    const e = ts.isPropertyAssignment(p) ? skipOuter(p.initializer) : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
    if (e ? !ts.isFunctionExpression(e) : ts.isSpreadAssignment(p)) return e && !ts.isArrowFunction(e) && this.mayUseThis(e, key) ? p : undefined;
    const at = thisIn(e ?? p, (x) => !(ts.isPropertyAccessExpression(x.parent) && x.parent.name.text !== key && key !== ANY));
    return at && ts.isPropertyAccessExpression(at.parent) ? at.parent : at;
  }
  /** Whether what `e` gives is a function that may ask for the object it is called on. (One of a package knows no name of the app's.) */
  private mayUseThis(e: ts.Expression, key?: string): boolean {
    const { a } = this;
    if (!a.checker.getTypeAtLocation(e).getCallSignatures().length) return false;
    const fns = a.heldAt(e);
    if (fns) return fns.some((f) => !!thisIn(f, () => true));
    return a.checker.getTypeAtLocation(e).getCallSignatures().some((s) => !s.declaration || a.inProject(s.declaration)) && !!this.anyThis(key);
  }
  private readonly usesThis = new Map<string, ts.Node | undefined>();
  /**
   * Where a function of the app may ask for `key` of the object it is called on, whichever that is (with no `key`: for anything of
   * it): one outside of a class that says `this`, or a method of a class that does and may be taken off its object
   * (`{ seats: room.seats }`). Where there is none, a member whose functions are not seen (`{ seats: once(() => loadSeats(ctx)), cache }`)
   * knows no more than it was made with.
   */
  anyThis(key?: string): ts.Node | undefined {
    // (A list has methods that give what is in it: `this.slice()`.)
    const to = key === undefined || /^\d+$/.test(key) ? ANY : key;
    if (!this.usesThis.has(to)) this.usesThis.set(to, this.thisOf(to));
    return this.usesThis.get(to);
  }
  private thisOf(key: string): ts.Node | undefined {
    const { says, taken, byAnyName, itself } = this.selves;
    if (itself) return itself;
    const of = says.filter((s) => s.name === ANY || key === ANY || s.name === key);
    const free = of.find((s) => s.method === undefined);
    if (free) return free.at;
    for (const s of of) {
      const at = byAnyName ?? taken.get(s.method!)?.find((n) => this.mayBeFn(n));
      if (at) return at;
    }
    return undefined;
  }
  /** `rows[i]`: no method of a class has a number for its name. */
  private isIndex(n: ts.ElementAccessExpression): boolean {
    return !!(this.a.checker.getTypeAtLocation(n.argumentExpression).flags & ts.TypeFlags.NumberLike);
  }
  private mayBeFn(n: ts.Node): boolean {
    const t = this.a.checker.getTypeAtLocation(n);
    return !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable)) || this.parts(t).some((p) => p.getCallSignatures().length > 0);
  }
  private selvesOf: Selves | undefined;
  /** What the app does with `this`, and what it takes off an object by a name. */
  private get selves(): Selves {
    if (this.selvesOf) return this.selvesOf;
    const { a } = this;
    const says: Says[] = [];
    const taken = new Map<string, ts.Node[]>();
    let byAnyName: ts.Node | undefined;
    const take = (name: string | undefined, n: ts.Node): void => {
      if (name === undefined || name === ANY) byAnyName ??= this.mayBeFn(n) ? n : undefined;
      else if (taken.has(name)) taken.get(name)!.push(n);
      else taken.set(name, [n]);
    };
    // (`Object.prototype.hasOwnProperty.call(x, key)`: what the language has knows no method of the app.)
    const ofLanguage = (x: ts.Expression): boolean => {
      const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
      return !!d && a.program.isSourceFileDefaultLibrary(d.getSourceFile());
    };
    const visit = (n: ts.Node, inside: ts.ClassElement | "function" | undefined): void => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
      if ((n.kind === ts.SyntaxKind.ThisKeyword || n.kind === ts.SyntaxKind.SuperKeyword) && inside) {
        const method = inside !== "function" && ts.isMethodDeclaration(inside) ? inside : undefined;
        const x = outer(n as ts.Expression);
        const p = x.parent;
        const name = n.kind === ts.SyntaxKind.ThisKeyword && isAccess(p) && p.expression === x ? (ts.isPropertyAccessExpression(p) ? p.name.text : memberOf(p)) : ANY;
        const by = method && keyOf(method.name);
        // (`this.valueOf()` is `this`.)
        if (inside === "function" || method) says.push({ name: name === "valueOf" ? ANY : name, at: p, ...(by === undefined ? {} : { method: by }) });
      }
      if (isAccess(n)) {
        const x = outer(n);
        const name = ts.isPropertyAccessExpression(n) ? n.name.text : memberOf(n);
        if (name === "prototype" || name === "__proto__" || name?.startsWith("getOwnPropertyDescriptor")) byAnyName ??= name === "prototype" && ofLanguage(skipOuter(n.expression)) ? undefined : n;
        else if (!(ts.isCallExpression(x.parent) && x.parent.expression === x) && !(name === ANY && this.isIndex(n as ts.ElementAccessExpression))) take(name, n);
      } else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && !n.dotDotDotToken) take(keyIn(n), n);
      const to = ts.isClassElement(n) && ts.isClassLike(n.parent) ? n : ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n) || ts.isAccessor(n) ? "function" : ts.isClassLike(n) ? undefined : inside;
      ts.forEachChild(n, (x) => visit(x, to));
    };
    a.eachFile((n) => visit(n, undefined));
    // (`valueOf` gives the object it is called on.)
    return (this.selvesOf = { says, taken, byAnyName, itself: taken.get("valueOf")?.find((n) => this.mayBeFn(n)) });
  }
  /**
   * Whether what is done with another member of the object may ask for the whole of it: a method that is called, which has it as
   * `this`, or a function that is put there. A list gives what is in it to its methods too: `pair.map(count)`.
   */
  private asksOther(p: ts.PropertyAccessExpression, key?: string): boolean {
    const { a } = this;
    const x = outer(p);
    const w = x.parent;
    if (ts.isBinaryExpression(w) && w.left === x && writeOf(x) !== undefined) return this.mayUseThis(w.right, key);
    if (!ts.isCallExpression(w) || w.expression !== x || a.ctxPath(p)) return false;
    const d = a.declOf(p.name);
    if (d && a.program.isSourceFileDefaultLibrary(d.getSourceFile())) return p.name.text !== "hasOwnProperty";
    return this.mayUseThis(p, key);
  }
  private isMap(e: ts.Expression): boolean {
    return this.parts(this.a.checker.getTypeAtLocation(e)).some((p) => MAPS.has(p.getSymbol()?.name ?? ""));
  }
  private isWeak(e: ts.Expression): boolean {
    return this.parts(this.a.checker.getTypeAtLocation(e)).some((p) => p.getSymbol()?.name === "WeakMap");
  }
  private isWeakVar(v: ts.VariableDeclaration): boolean {
    return this.isWeak(v.name as ts.Identifier);
  }
  /** `ctx`, or `ctx.db`: both are made for one call of a function (packages/server/test/ctx-identity.test.ts). */
  private isCtx(e: ts.Expression): boolean {
    const p = this.a.ctxPath(e);
    return p?.[0] === "ctx" && (p.length === 1 || (p.length === 2 && p[1] === "db"));
  }
  /** The `.then`/`.catch`/`.finally` whose handler `n` is in, inside `f`'s own code or as `f` itself. */
  private settler(n: ts.Node, f: FnNode | undefined): string | undefined {
    for (let x: ts.Node | undefined = f ?? n; x && !ts.isSourceFile(x); x = fnOf(x)) {
      if (!isFnNode(x)) return undefined;
      const call = outer(x as ts.Expression).parent;
      const callee = ts.isCallExpression(call) ? skipOuter(call.expression) : undefined;
      if (callee && ts.isPropertyAccessExpression(callee) && callee.expression !== x && ["then", "catch", "finally"].includes(callee.name.text)) return callee.name.text;
    }
    return undefined;
  }
  /** `Promise.all(cache.values())`, spread in an array or through `Array.from`. */
  private awaitedTogether(call: ts.CallExpression): boolean {
    let p: ts.Node = outer(call).parent;
    if (ts.isSpreadElement(p)) p = p.parent;
    for (; ts.isArrayLiteralExpression(p) || (ts.isCallExpression(p) && p.expression.getText() === "Array.from" && p.arguments.length === 1); p = p.parent);
    const ps = ts.isCallExpression(p) ? this.a.promiseStatic(p) : undefined;
    return !!ps && ps !== "resolve" && ps !== "reject"; // (`allSettled` and `race` have a reason of their own)
  }
  /** A cache of the last Promise of each key, to run one after another: a mutation already does. */
  private checkQueue(c: Cache): void {
    for (const s of c.starts) {
      const visit = (n: ts.Node, depth: number): void => {
        if (c.problem || depth > 6) return;
        const x = ts.isExpression(n) ? skipOuter(n) : n;
        if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && ["then", "finally", "catch"].includes(x.expression.name.text)) {
          if (this.reaches(x.expression.expression, c, 0)) c.problem = `it is a queue: each entry waits for the one before (\`${norm(x, 50)}\`, ${this.a.where(x)}). A query or a mutation runs alone in its shard, so nothing has to wait: run the work directly`;
          return;
        }
        if (ts.isIdentifier(x)) for (const e of this.valuesOf(x)) visit(e, depth + 1);
      };
      visit(s.e, 0);
    }
  }
  private valuesOf(x: ts.Identifier): ts.Expression[] {
    const d = this.a.declOf(x);
    return d && ts.isVariableDeclaration(d) && fnOf(d) ? (this.held.assigned(d) ?? []) : [];
  }
  private reaches(e: ts.Expression, c: Cache, depth: number): boolean {
    const x = skipOuter(e);
    if (this.readBy(x) === c) return true;
    if (depth > 6) return false;
    if (ts.isBinaryExpression(x)) return this.reaches(x.left, c, depth + 1) || this.reaches(x.right, c, depth + 1);
    if (ts.isConditionalExpression(x)) return this.reaches(x.whenTrue, c, depth + 1) || this.reaches(x.whenFalse, c, depth + 1);
    if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression)) return this.reaches(x.expression.expression, c, depth + 1);
    return ts.isIdentifier(x) && this.valuesOf(x).some((v) => this.reaches(v, c, depth + 1));
  }
  /** A type written elsewhere (`type Cache = Map<string, Promise<Item>>`) is rewritten when only the cache uses it. */
  private checkTypes(c: Cache): void {
    for (const t of [...c.types]) {
      const visit = (n: ts.Node): void => {
        if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) {
          const d = this.a.declOf(n.typeName);
          if (d && ts.isTypeAliasDeclaration(d) && this.a.inProject(d) && this.depthOfType(d.name) !== undefined && !c.types.has(d.type)) {
            const alone = this.a.named(d).every((r) => [...c.types].some((u) => u.getSourceFile() === r.getSourceFile() && u.pos <= r.pos && r.end <= u.end));
            if (!alone) c.problem ??= `its type, \`${d.name.text}\` (${this.a.where(d)}), is used elsewhere too. Give the cache a type of its own`;
            c.types.add(d.type);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(t);
    }
  }
  private depthOfType(n: ts.Identifier): number | undefined {
    const v = this.valueType(this.a.checker.getTypeAtLocation(n));
    return v && (this.parts(v).some((p) => this.a.checker.getPropertyOfType(this.a.checker.getApparentType(p), "then")) || this.valueType(v)) ? 0 : undefined;
  }

  // ------------------------------------------------------------------------------------------ presence

  /** What asks whether `cache.get(key)` found something: how it is rewritten, "" when it says the same, or why it cannot be. */
  presence(c: Cache, take: ts.Expression): { node: ts.Expression; to: "has" | "missing" | "or" } | "" | { why: string } {
    const x = outer(take);
    const p = x.parent;
    const v = c.value;
    const t = testOf(x);
    const or = ts.isBinaryExpression(p) && p.left === x && OR.has(p.operatorToken.kind) ? p : undefined;
    const and = ts.isBinaryExpression(p) && p.left === x && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
    if (!t && !or && !and) return "";
    const y = skipOuter(take);
    const ask = c.slot ? `Compare it with \`undefined\`` : this.askFor(c);
    // Whatever the results are, `cache.has(key)` tells. (Their type does not: `row!`, and `rows[0]` of an `Item[]`, are an `Item` that may not be there.)
    const exact = !c.slot;
    if (exact && this.held.unsure(c)) return { why: `\`${norm(p, 50)}\` (${this.a.where(p)}) asks by its value whether an entry is there. ${ask}` };
    if (exact && t?.strict === "null") return { why: `\`${norm(t.node, 50)}\` (${this.a.where(t.node)}) compares it with \`null\`, which it never was in Convex and can be once synchronous. ${ask}` };
    if ((!v || v.maybeUndefined) && !exact) return { why: this.unknownWhy(c, take) };
    if (!exact && v && !v.maybeUndefined && (v.truthy || t?.strict === "undefined")) return "";
    if (t?.strict === "null") return v!.nullable ? { why: `\`${norm(t.node, 50)}\` (${this.a.where(t.node)}) compares it with \`null\`, which it never was in Convex and can be once synchronous. ${ask}` } : "";
    const loose = or ? or.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || or.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken : t && ts.isBinaryExpression(t.node);
    if (!exact && loose && v && !v.nullable && !v.maybeUndefined) return "";
    if (t) return { node: t.node, to: t.to === "empty" ? "missing" : "has" };
    if (!or) return { why: `\`${norm(p, 50)}\` (${this.a.where(p)}) uses a missing entry as a value. ${ask}` };
    if (ts.isCallExpression(y) ? !repeatable(this.a, y.arguments[0]!) || !repeatable(this.a, (skipOuter(y.expression) as ts.PropertyAccessExpression).expression) : !repeatable(this.a, y)) return { why: `\`${norm(or, 50)}\` (${this.a.where(or)}) asks for ${c.slot ? "a field of an object" : "a key"} that is computed there. Put ${c.slot ? "the object" : "the key"} in a \`const\`${c.slot ? "" : ` and ask \`${c.name}.has(key)\``}` };
    return { node: or, to: "or" };
  }
  /** How to ask a cache whether an entry is there. */
  askFor(c: Cache): string {
    const e = c.slot ? null : this.held.unsure(c);
    return `${e ? `\`${norm(e, 40)}\` (${this.a.where(e)}) is not known to be a Promise, and where it is \`undefined\` its key is there and no entry is: put only Promises in \`${c.name}\`, \`delete\` the key instead, and ask` : "Ask"} \`${c.name}.has(key)\``;
  }
  /** What the results of a cache are called where `take` reads it (`Item | null`), when its type is written in that file. */
  typeText(c: Cache, take: ts.Expression): string | undefined {
    const x = skipOuter(take);
    const t = c.slot ? c.slot.type : ts.isCallExpression(x) ? this.valueNode((skipOuter(x.expression) as ts.PropertyAccessExpression).expression, [], 0) : undefined;
    return t && t.getSourceFile() === take.getSourceFile() ? promiseText(t) : undefined;
  }
  /** `V` of the `Map<K, V>` that is at `path` inside a type, as it is written. */
  private dig(t: ts.TypeNode | undefined, path: Path): ts.TypeNode | undefined {
    if (!t) return undefined;
    if (ts.isParenthesizedTypeNode(t)) return this.dig(t.type, path);
    if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) return t.types.map((y) => this.dig(y, path)).find(Boolean);
    const [s, ...rest] = path;
    const inside = (ms: ts.NodeArray<ts.TypeElement>) => ms.map((m) => (ts.isPropertySignature(m) && (s === ANY || keyOf(m.name) === s) ? this.dig(m.type, rest) : undefined)).find(Boolean);
    if (ts.isTypeLiteralNode(t)) return isField(s) ? inside(t.members) : undefined;
    if (ts.isIndexedAccessTypeNode(t)) return indexOf(t) === undefined ? undefined : this.dig(t.objectType, [indexOf(t)!, ...path]);
    if (ts.isTupleTypeNode(t)) return isField(s) ? this.dig(t.elements[Number(s)], rest) : undefined;
    if (!ts.isTypeReferenceNode(t)) return undefined;
    const d = ts.isIdentifier(t.typeName) && !t.typeArguments ? this.a.declOf(t.typeName) : undefined;
    if (d && ts.isTypeAliasDeclaration(d) && !d.typeParameters) return this.dig(d.type, path);
    if (d && ts.isInterfaceDeclaration(d) && isField(s)) return inside(d.members);
    if (WHOLE.has(t.typeName.getText()) || picks(t, s)) return this.dig(t.typeArguments?.[0], path);
    const v = !isField(s) && MAPS.has(t.typeName.getText()) ? t.typeArguments?.[1] : undefined;
    return path.length ? this.dig(v, rest) : v;
  }
  /** `V` of the `Map<K, V>` at `path` inside what `e` is, as the source writes it. */
  private valueNode(e: ts.Expression, path: Path, hops: number): ts.TypeNode | undefined {
    const x = skipOuter(e);
    if (hops > 8) return undefined;
    if (ts.isNewExpression(x)) return path.length ? (path[0] === GET ? this.dig(x.typeArguments?.[1], path.slice(1)) : undefined) : x.typeArguments?.[1];
    if (ts.isObjectLiteralExpression(x)) {
      for (const p of x.properties) if (p.name && keyOf(p.name) === path[0] && ts.isPropertyAssignment(p)) return this.valueNode(p.initializer, path.slice(1), hops + 1);
      return undefined;
    }
    if (ts.isAwaitExpression(x)) return this.valueNode(x.expression, path, hops + 1);
    if (ts.isPropertyAccessExpression(x)) return this.valueNode(x.expression, [x.name.text, ...path], hops + 1);
    if (ts.isIdentifier(x)) {
      let d: ts.Declaration | undefined = this.a.declOf(x);
      for (; d && ts.isBindingElement(d); d = d.parent.parent as ts.Declaration) if (!d.dotDotDotToken) path = [keyIn(d) ?? "", ...path];
      if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d))) return undefined;
      if (d.type) return this.dig(d.type, path);
      return (ts.isVariableDeclaration(d) ? (this.held.assigned(d) ?? []) : []).map((v) => this.valueNode(v, path, hops + 1)).find(Boolean);
    }
    if (ts.isBinaryExpression(x)) return this.valueNode(x.left, path, hops + 1) ?? this.valueNode(x.right, path, hops + 1);
    if (!ts.isCallExpression(x)) return undefined;
    const callee = skipOuter(x.expression);
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "get" && this.isMap(callee.expression)) return this.valueNode(callee.expression, [GET, ...path], hops + 1);
    const f = this.a.functionOf(callee);
    return f && (f.type ? this.dig(f.type, path) : this.a.returnsOf(f).map((r) => (r ? this.valueNode(r, path, hops + 1) : undefined)).find(Boolean));
  }
  private testWhy(c: Cache, take: ts.Expression): string | undefined {
    const r = this.presence(c, take);
    return typeof r === "object" && "why" in r ? r.why : undefined;
  }
  unknownWhy(c: Cache, at: ts.Node): string {
    return `line ${this.a.line(at)} asks whether an entry is there by its value, and ${c.value ? "a result can be `undefined`" : "what its loads return is not known"}, so once synchronous an entry with nothing in it looks like a missing one. ${c.slot ? "Keep beside it whether it was loaded" : `Ask \`${c.name}.has(key)\``}`;
  }

  // -------------------------------------------------------------------------------------------- the fixed point

  /** What reading a cache is: synchronous, or why it keeps its Promises. */
  klass(c: Cache, home?: FnNode): Klass {
    if (!c.fail) return { k: "sync" };
    // The function it is kept async by has its own reason.
    for (let f = home; f; f = fnOf(f)) if (c.fail.via?.node === f) return { k: "sync" };
    return c.fail;
  }
  /** Whether something that is deployed may run code around one of `refs`. (Not a helper that nothing names: it runs nowhere.) */
  isReached(refs: readonly ts.Node[], seen = new Set<ts.Node>()): boolean {
    return refs.some((r) => {
      if (isTest(this.a.program, r.getSourceFile())) return false;
      const f = fnOf(r);
      if (!f) return true;
      if (seen.has(f)) return false;
      seen.add(f);
      const v = outer(f as unknown as ts.Expression).parent;
      const d = ts.isFunctionDeclaration(f) ? f : ts.isVariableDeclaration(v) && ts.isIdentifier(v.name) ? v : undefined;
      // (One that has no name, or is a member, runs where what is around it does, at the latest.)
      if (!d) return this.isReached([ts.isVariableDeclaration(v) || !f.parent ? f : f.parent], seen);
      return !d.name || !!(ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Default) || !!this.a.references.exposed(d) || this.isReached(this.a.references.of(d).filter((x) => !inType(x)), seen);
    });
  }
  what(c: Cache): string {
    return `the cache \`${c.name}\` (${this.a.where(c.at)})`;
  }
  drop(c: Cache, why: string): void {
    c.fail = { k: "promise", why: `${this.what(c)}, which stays one of Promises: ${why}`, root: { kind: "promise-cache", at: c.at } };
  }
  /** Drops the caches that now keep a Promise. */
  settle(): boolean {
    let changed = false;
    for (const c of this.all) {
      if (c.fail) continue;
      this.a.at = c.at;
      if (c.problem) this.drop(c, c.problem);
      else {
        const bad = this.blockedBy(c);
        if (bad) c.fail = bad;
      }
      if (c.fail) changed = true;
    }
    return changed;
  }
  private blockedBy(c: Cache): Klass | undefined {
    for (const s of c.starts) {
      const k = this.a.classify(s.e);
      if (k.k !== "sync" && k.k !== "value") return { ...k, k: "promise", why: `${this.what(c)}, which holds \`${norm(s.e, 40)}\`: ${k.why ?? "a Promise"}` };
    }
    for (const [f, at] of c.touches) {
      const k = this.a.runs(f);
      if (k) return { ...k, why: `${this.what(c)}, also used at ${this.a.where(at)} by ${k.why}` };
    }
    const { at, isTest } = this.asPromise(c);
    const why = isTest ? `asks by its value whether an entry of it is there: a Promise always counts as there, and once synchronous a result with nothing in it does not. ${this.askFor(c)}` : "may need an entry of it to be a Promise, and once synchronous it is the value. `await` the entry there, and use what it gives";
    if (at) return { k: "promise", why: `${this.what(c)}, which stays one of Promises: \`${norm(at, 60)}\` (${this.a.where(at)}) ${why}`, root: { kind: "promise-cache", at: c.at } };
    return undefined;
  }
  /**
   * What a function that is none of a query's does with an entry of `c` that it takes out (`kept.then(...)`, `kept instanceof Promise`), and
   * that a value would not do for. All that a value does for: to wait for it, to ask whether it is there, to put it in the cache again, and to
   * give it to a function of the app or to return it, for one of these. (What a function that converts does is asked by started.ts.)
   * A test of the call itself is written as `has` (`presence`); one by a name is not, and no type says that the result would answer it as the Promise did.
   */
  private asPromise(c: Cache): { at?: ts.Node; isTest?: boolean } {
    const { a } = this;
    let isTest = false;
    const seen = new Set<ts.Node>();
    const first = (all: Iterable<ts.Expression>): ts.Node | undefined => {
      for (const e of all) {
        const at = needs(e);
        if (at) return at;
      }
      return undefined;
    };
    const named = (d: ts.VariableDeclaration | ts.ParameterDeclaration): ts.Node | undefined =>
      ts.isIdentifier(d.name) ? first(a.references.of(d).filter((r) => r !== d.name && !inType(r) && writeOf(outer(r)) === undefined)) : d.name;
    const needs = (e: ts.Expression): ts.Node | undefined => {
      const x = outer(e);
      const p = x.parent;
      if (seen.has(x)) return undefined;
      seen.add(x);
      if (testOf(x) || (ts.isBinaryExpression(p) && p.left === x && LOGICAL.has(p.operatorToken.kind))) {
        isTest = !this.reads.has(skipOuter(x));
        if (isTest) return x;
        if (testOf(x)) return undefined;
      }
      if (ts.isAwaitExpression(p) || ts.isVoidExpression(p) || ts.isExpressionStatement(p) || this.storedBy(p, x)) return undefined;
      if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) {
        const f = fnOf(x)!;
        return a.candidates.has(f) ? undefined : ((calls) => (calls ? first(calls) : x))(a.callsOf(f));
      }
      if (ts.isConditionalExpression(p)) return needs(p); // (the condition is a test)
      if (ts.isBinaryExpression(p)) {
        if (LOGICAL.has(p.operatorToken.kind) || p.operatorToken.kind === ts.SyntaxKind.CommaToken) return needs(p);
        const to = p.right === x && GIVES.has(p.operatorToken.kind) && ts.isIdentifier(skipOuter(p.left)) ? a.declOf(skipOuter(p.left)) : undefined;
        return to && ts.isVariableDeclaration(to) ? (named(to) ?? needs(p)) : p;
      }
      if (ts.isVariableDeclaration(p) && p.initializer === x) return named(p);
      // (`await Promise.all([a, b])` takes what is no Promise too, and is one itself.)
      const list = ts.isSpreadElement(p) ? p.parent : p;
      const call = ts.isArrayLiteralExpression(list) ? outer(list).parent : list;
      if (ts.isCallExpression(call) && call.arguments.length === 1 && a.promiseStatic(call)) return undefined;
      if (ts.isCallExpression(p) && p.expression !== x) {
        const f = a.functionOf(p.expression);
        const to = f?.body && !p.arguments.some(ts.isSpreadElement) ? paramsOf(f)[p.arguments.indexOf(x)] : undefined;
        return to && !to.dotDotDotToken && !usesArguments(f!) ? named(to) : p;
      }
      return ts.isExpression(p) ? p : x;
    };
    for (const [e, of] of this.reads) {
      const f = of === c ? fnOf(e) : undefined;
      const at = of === c && !(f && a.candidates.has(f)) ? needs(e) : undefined;
      if (at) return { at, isTest };
    }
    return {};
  }
  /** What keeps a function that uses a cache of Promises, or that touches what a module-level variable keeps, as it was. */
  blocks(f: FnNode, own: readonly Klass[]): Array<{ node: ts.Node; klass: Klass }> {
    const out = (this.kept.get(f) ?? []).filter((x) => !own.some((k) => !!k.root && k.root.at === x.klass.root?.at));
    for (const c of this.touched.get(f) ?? []) {
      const node = c.fail && c.touches.get(f);
      const klass = node && this.klass(c, f);
      if (klass && klass.k !== "sync" && !own.some((k) => k.why?.includes(this.what(c)))) out.push({ node: node!, klass });
    }
    return out;
  }
  /** Drops a cache whose loads would fail, or see writes, at another point (once everything else has settled). */
  hazards(): boolean {
    let changed = false;
    for (const c of this.all) {
      if (c.fail) continue;
      this.a.at = c.at;
      const why = this.held.ofCache(c);
      const plan = why && !this.held.ofCache(c, true) ? planKeep(this.a, c) : undefined;
      // (Asked by `planKeep` too.)
      const back = why ? undefined : waitsForItself(this.a, c);
      delete c.keep;
      if (plan && typeof plan !== "string") {
        Object.assign(c, { keep: plan, keeps: why });
        for (const [l, at] of plan.stays) if (this.held.refuse(l, `the loads that ${this.what(c)} keeps, and ${at}. Await each in turn, or catch per element, inside of it`)) changed = true;
      }
      else if (why || back) {
        this.drop(c, back ?? (plan ? `${why}. \`keep\` (@freecorps/ember-server) holds the error too, but not here: ${plan}` : why!));
        changed = true;
      }
    }
    return changed;
  }

  // ------------------------------------------------------------------------------------- module-level state

  /** What outlives a call and is not known to stay as it is (module-state.ts): each function that names it stays as it was. */
  readonly states: State[] = [];
  /** Those that are a cache of Promises with a problem: an item that names the cache may say so already (`Analysis.reportCaches`). */
  readonly ofCaches: Array<{ s: State; c: Cache }> = [];
  /** The constants that are frozen as their module has loaded, since not every use of them can be followed. */
  readonly frozen: State[] = [];
  /** What each file has to be edited for: the caches that it declares, types or asks, and its states. */
  readonly inFile = lazy(() => {
    const out = new Map<ts.SourceFile, { caches: Set<Cache>; states: State[] }>();
    const of = (n: ts.Node) => {
      const sf = n.getSourceFile();
      const x = out.get(sf) ?? { caches: new Set(), states: [] };
      out.set(sf, x);
      return x;
    };
    for (const c of this.all) for (const n of [c.at, ...c.types, ...c.asks]) of(n).caches.add(c);
    for (const s of this.states) of(s.at).states.push(s);
    return out;
  });
  private moduleStates(sources: readonly ts.SourceFile[]): void {
    for (const s of new ModuleState(this.a).find(sources)) {
      // (Nothing says that anything is left there: who names it converts.)
      if (s.may) {
        this.states.push(s);
        continue;
      }
      const c = this.all.find((x) => (x.at === s.at || x.top === s.at) && x.problem);
      if (c) {
        if (!(s.refs.length && this.isWeak(s.refs[0]!) && s.refs.every((r) => this.keyedByCtx(r, true)))) this.ofCaches.push({ s, c });
        continue;
      }
      if (s.freeze) {
        this.frozen.push(s);
        continue;
      }
      const root = { kind: "promise-cache", at: s.at } as const;
      const [where, use] = [this.a.where(s.at), `\`${norm(s.use, 50)}\` (${this.a.where(s.use)})`];
      if (s.refs.length && this.isWeak(s.refs[0]!) && s.refs.every((r) => this.keyedByCtx(r))) {
        const trigger = s.refs.map((r) => this.inTrigger(fnOf(r))).find(Boolean);
        if (trigger) this.keep(s.refs, { k: "promise", why: `\`${s.name}\` (${where}), ${this.triggerWhy(trigger)}`, root });
        continue;
      }
      if (s.refs.length && this.isWeak(s.refs[0]!)) {
        // (Keyed by what the mutation keeps for its triggers: the same one for all of them, there and in Ember.)
        const keys = s.refs.map((r) => this.keyGiven(r)).map((key) => key && this.keptIn(key));
        if (keys.every((k) => k !== undefined)) {
          this.byKept.push({ keys: new Set(keys as string[]), at: s.at, name: s.name, use: s.use, s });
          continue;
        }
      }
      this.states.push(s);
      if (s.promise) continue; // (Its item is at the declaration. Who awaits it is async for that alone.)
      this.keep([...s.refs, ...(s.whole ?? []), s.use], { k: "promise", why: `\`${s.name}\` (${where}), which outlives a call, and ${use} may change it: ${MODULE_WHY}`, root });
    }
  }
  /** The `WeakMap`s keyed by what a mutation keeps for its triggers: right when that became a state of the transaction, which is known later. */
  readonly byKept: Array<{ keys: ReadonlySet<string>; at: ts.Node; name: string; use: ts.Node; s?: State }> = [];
  private keptIn(e: ts.Expression): string | undefined {
    return this.a.triggerRegistrations.length ? keptKey(this.a, e) : undefined;
  }
  private readonly once = new Map<FnNode, boolean>();
  /** The functions `atModule` answers for only because some use of them is out of sight. */
  private readonly unseen = new Set<FnNode>();
  /** Whether `n` runs when the module loads: outside any function, or in one that is called there. */
  private atModule(n: ts.Node): boolean {
    const f = fnOf(n);
    if (!f) return true;
    const hit = this.once.get(f);
    if (hit !== undefined) return hit;
    this.once.set(f, false);
    if (this.a.runsInCall(f)) return false;
    const uses = this.a.usesOf(f) ?? this.a.runOf(f)?.calls.map((call) => call.expression);
    // (A method of an instance runs there only when there is one: what that leaves is looked at in module-state.ts.)
    if (ts.isClassLike(f.parent) && !ts.isConstructorDeclaration(f) && !ts.getModifiers(f)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) return false;
    // (Not every use is seen, `export default function memoize`: it may be.)
    const at = uses ? uses.some((u) => ts.isCallExpression(u.parent) && u.parent.expression === u && this.atModule(u)) : !isAsync(f);
    if (!uses && at) this.unseen.add(f);
    else if (at && uses!.every((u) => !ts.isCallExpression(u.parent) || !this.atModule(u) || (!!fnOf(u) && this.unseen.has(fnOf(u)!)))) this.unseen.add(f);
    this.once.set(f, at);
    return at;
  }
  /**
   * What touches `refs` stays as it was, for the reason of `klass`: each function around one, up to one that is async, and
   * what uses a function, or an instance of a class, that is not.
   */
  private keep(refs: readonly ts.Node[], klass: Klass): void {
    const a = this.a;
    const done = new Set<ts.Node>();
    const uses = (d: ts.Node): void => {
      for (const u of a.references.of(d)) if (!inType(u)) block(u);
    };
    const made = (d: ts.VariableDeclaration | ts.BindingElement): void => {
      if (ts.isIdentifier(d.name)) uses(d);
      else for (const el of d.name.elements) if (ts.isBindingElement(el)) made(el);
    };
    const block = (node: ts.Node): void => {
      let f = node.parent;
      while (f && !ts.isFunctionLike(f) && !ts.isPropertyDeclaration(f) && !(ts.isVariableDeclaration(f) && this.atModule(f))) f = f.parent;
      if (!f || done.has(f)) return;
      done.add(f);
      // What the module makes with it as it loads: `const next = counter(state)`.
      if (ts.isVariableDeclaration(f)) return made(f);
      if (isFnNode(f) && a.candidates.has(f)) {
        this.kept.set(f, [...(this.kept.get(f) ?? []), { node, klass }]);
        if (isAsync(f)) return;
      }
      const v = outer(f as unknown as ts.Expression).parent;
      uses(ts.isConstructorDeclaration(f) ? f.parent : ts.isVariableDeclaration(v) || ts.isPropertyAssignment(v) ? v : f);
      // (A field's initial value runs with the constructor.)
      if (ts.isPropertyDeclaration(f)) uses(f.parent);
      block(f);
    };
    refs.forEach(block);
  }
  /**
   * The trigger that runs `f`, if one does. Each change has a ctx of its own in Convex (convex-helpers makes it), and
   * the triggers of a mutation share one in Ember: what the first change read would answer for the next.
   */
  private inTrigger(f: FnNode | undefined, seen = new Set<FnNode>()): string | undefined {
    if (!f || seen.has(f) || !this.a.triggerRegistrations.length) return undefined;
    seen.add(f);
    const c = this.a.candidates.get(f);
    if (c?.role === "trigger") return c.name;
    if (c?.role === "handler") return undefined;
    const uses = this.a.usesOf(f) ?? this.a.refsTo(f);
    if (!uses && this.a.triggerRegistrations.some((t) => !t.fn)) return "a trigger the analysis cannot see";
    for (const u of [...(uses ?? []).map(fnOf), fnOf(f)]) {
      const t = this.inTrigger(u, seen);
      if (t) return t;
    }
    return undefined;
  }
  private triggerWhy(trigger: string): string {
    return `keyed by \`ctx\` and used by ${trigger}: in Convex each change that fires a trigger has a \`ctx\` of its own, and in Ember the triggers of a mutation share one, so a change would be answered with what an earlier one read. Read without it in the trigger`;
  }
  /** `seen.get(key)` */
  private keyGiven(r: ts.Expression): ts.Expression | undefined {
    const p = outer(r).parent;
    return ts.isPropertyAccessExpression(p) && ts.isCallExpression(p.parent) && p.parent.expression === p ? p.parent.arguments[0] : undefined;
  }
  /** `orAction`: also by that of an action, which has one for each call too. */
  private keyedByCtx(r: ts.Expression, orAction = false): boolean {
    const p = outer(r).parent;
    const call = p.parent;
    return ts.isPropertyAccessExpression(p) && ts.isCallExpression(call) && !!call.arguments[0] && (this.isCtx(call.arguments[0]) || (orAction && this.isActionCtx(call.arguments[0])));
  }
  private isActionCtx(e: ts.Expression): boolean {
    const d = ts.isIdentifier(skipOuter(e)) ? this.a.declOf(skipOuter(e)) : undefined;
    if (!d || !ts.isParameter(d) || !ts.isIdentifier(d.name) || !isFnNode(d.parent) || this.a.references.isWritten(d)) return false;
    return (this.a.actionHandlers.has(d.parent) && paramsOf(d.parent)[0] === d) || !!this.a.ctxType(d.type)?.kinds.has("action");
  }
  /** Whether `f` touches what a module-level variable keeps of the database. */
  touchesModule(f: FnNode): boolean {
    return this.kept.has(f) || !!this.touched.get(f)?.some((c) => c.problem && c.top);
  }
}

/** An expression that gives the same value written twice, and does nothing: no member is a getter of the app. */
export function repeatable(a: Analysis, e: ts.Expression): boolean {
  const x = skipOuter(e);
  const to = (y: ts.Expression): boolean => repeatable(a, y);
  if (ts.isIdentifier(x) || ts.isLiteralExpression(x) || x.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (ts.isPropertyAccessExpression(x)) return !a.references.isGetter(x) && to(x.expression);
  if (ts.isTemplateExpression(x)) return x.templateSpans.every((s) => to(s.expression));
  // (`(run.items ??= new Map())`: the second time it is there.)
  if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken) return to(x.left) && ts.isNewExpression(skipOuter(x.right)) && !(skipOuter(x.right) as ts.NewExpression).arguments?.length && (skipOuter(x.right) as ts.NewExpression).expression.getText() === "Map";
  if (ts.isBinaryExpression(x)) return x.operatorToken.kind === ts.SyntaxKind.PlusToken && to(x.left) && to(x.right);
  if (ts.isElementAccessExpression(x)) return !a.references.isGetter(x) && to(x.expression) && to(x.argumentExpression);
  return false;
}
const isInside = (n: ts.Node, of: ts.Node): boolean => n.getSourceFile() === of.getSourceFile() && n.pos >= of.pos && n.end <= of.end;
