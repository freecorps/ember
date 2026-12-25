// Where a function goes, and what a call may run, through the values that hold functions (`ember migrate convex`):
//
//   const RULES = { a: { visible: async (ctx) => … }, b: { visible: … } } as const;
//   const rule = RULES[kind]; await rule.visible(ctx);
//
// `ends(fn)` follows a function from where it is written to each place it is called, through constants, members, records,
// lists, arguments and results of the app's functions. `calledAt(e)` answers the other way: every function a callee may
// be. Both know all or nothing: a use that is not followed (a library, a write by a computed name, a module taken whole)
// is a lost end, and a record with one has no answer. Lost is what every use is that is not listed here as followed or as
// harmless (`if (f)`, `f === g`, another member). JavaScript has more ways than any list: what is missed fails when it
// runs (`syncValue`, analyze.ts).

import ts from "typescript";
import { isFnNode, outerOf, paramsOf, skipOuter, usesArguments, writeOf, type Analysis, type FnNode } from "./analyze.ts";
import { Knots } from "./knots.ts";
import { isInNamespace, type References } from "./references.ts";

/** Where a function ends: called at `at` (or given there to what calls it in place), or out of sight. */
export interface End {
  at: ts.Node;
  call: boolean;
  /** The call that hands it to what calls it there, by a parameter: `each(ids, load)`, of the `fn(x)` in `each`. It runs there for no other. */
  by?: ts.CallExpression;
}

/** Any member of an object (a computed name), an element of a list, and any member at any depth. */
const ANY: unique symbol = Symbol("any");
const ITEM: unique symbol = Symbol("item");
const DEEP: unique symbol = Symbol("deep");
/** The name of a member; `ANY`: whatever it is called, `COPY`: it is in another object too, by a spread. */
type Name = string | typeof ANY | typeof COPY;
const COPY: unique symbol = Symbol("copy");
type Key = string | typeof ANY | typeof ITEM | typeof DEEP;
/** The members from a value to the function in it; none: the value is the function. */
type Path = readonly Key[];

/** Methods of arrays and Promises that call what they are given, there. */
const CALLS_BACK = new Set(["map", "flatMap", "forEach", "filter", "find", "findIndex", "some", "every", "reduce", "sort", "then", "catch", "finally"]);
/** Those that give an element to a function, and what their result has. */
const EACH = new Map<string, "none" | "item" | "list">([["map", "none"], ["flatMap", "none"], ["forEach", "none"], ["some", "none"], ["every", "none"], ["findIndex", "none"], ["find", "item"], ["filter", "list"]]);
const SAME_LIST = new Set(["slice", "concat", "toReversed", "toSorted"]);
const ONE_OF_LIST = new Set(["at", "pop", "shift"]);
const WRITES = new Set(["push", "unshift", "splice", "set", "add", "assign", "defineProperty", "fill", "reverse", "sort", "copyWithin", "delete", "clear"]);
/** What every object has and gives nothing of it. (`valueOf` gives it whole.) */
const TELLS = new Set(["hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toString", "toLocaleString"]);
/** Members that the language calls itself, on the object that has them (with those of every object). */
const BY_LANGUAGE = new Set(["then", "toJSON", "next", "return", "throw"]);
/** `f.call(on)`: the `this` is said there. */
const OF_FUNCTIONS = new Set(["call", "apply", "bind"]);
const DEPTH = 10;
/** How many are asked for on the way to one: past it the language itself may run out of room. */
export const MOST_DEEP = 500;
/** The same for the helpers that hand one object on to each other: each takes more of that room than the rest (`Records.changes`). */
export const MOST_HANDED = 200;
/** A function that is not seen, or a change of what is asked for. */
const OTHER: unique symbol = Symbol("other");
/** It goes back to every call of a function, of which one may be what is asked for and others not. */
const BACK: unique symbol = Symbol("back");
type Change = typeof OTHER | typeof BACK;
const NONE: ReadonlySet<never> = new Set();
/** How far one function is followed: no app of the corpus comes near. */
export const STEPS = 50_000;
/**
 * How far all of an app's are, together. A helper is followed once for each parameter and member that it is given (`Frame`), so
 * this grows with the app: one of 600 modules takes a tenth. Past it, what is asked is lost.
 */
export const WORK = 1_000_000;

export class Records {
  private readonly a: Analysis;
  /** Whether an argument is a function that a query or a mutation runs: `query({ handler })`, `migrations.define({ migrateOne })`. */
  private readonly runs: (call: ts.CallExpression, index: number, path: readonly unknown[]) => boolean;
  readonly references: References;
  private readonly ended = new Map<FnNode, End[]>();
  private readonly ran = new Set<FnNode>();
  /** What is not known to stay under a path of what a name has; none: it is, wherever that goes. */
  private readonly changed = new Map<string, Map<ts.Node, ReadonlySet<FnNode | Change>>>();
  /** The functions at a path in what an expression is; `OTHER`: one that is not seen. */
  private readonly told = new Map<string, Map<ts.Expression, ReadonlySet<FnNode | Change>>>();
  /** `walk(desk)` in `walk` itself: what `desk` is there is made of itself. */
  private readonly knots = new Knots<FnNode | Change>();
  private depth = 0;
  private handed = 0;
  private readonly ids = new Map<ts.Node, number>();
  private written: ReadonlyMap<string, ts.Node[]> | undefined;

  /** Whether what `fn` returns at a path goes, by its use at `at`, to what runs it in a query or a mutation: `onSuccess`. */
  readonly isHook: (fn: FnNode, at: ts.Node, path: readonly unknown[]) => boolean;
  constructor(a: Analysis, references: References, runs: Records["runs"], isHook: Records["isHook"] = () => false) {
    this.a = a;
    this.references = references;
    this.runs = runs;
    this.isHook = isHook;
  }

  idOf(n: ts.Node): number {
    const id = this.ids.get(n) ?? this.ids.size;
    this.ids.set(n, id);
    return id;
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
    const isCut = this.knots.isCut(() => this.walked(walk, fn));
    const { ends } = walk;
    if (walk.isRun) this.ran.add(fn);
    if (isCut) this.ended.delete(fn);
    else this.ended.set(fn, ends);
    return ends;
  }
  private walked(walk: Walk, fn: FnNode): void {
    if (ts.isFunctionDeclaration(fn)) walk.uses(fn, []);
    else if (ts.isMethodDeclaration(fn)) {
      if (ts.isObjectLiteralExpression(fn.parent)) walk.member(fn, []);
      else for (const r of [...this.references.of(fn), ...this.references.ofKin(fn)]) walk.use(r, []);
    } else {
      walk.follow(fn, []);
      // `async function me(ctx) { kept.f = me; … }`
      if (ts.isFunctionExpression(fn) && fn.name) walk.uses(fn, []);
    }
  }

  /** Every expression that the function `fn` itself was followed through to its ends: `desk.open` in `const open = desk.open`. (For test/references-check.ts.) */
  way(fn: FnNode): ReadonlySet<ts.Node> {
    const walk = new Walk(this, this.a, this.runs);
    this.walked(walk, fn);
    return walk.way;
  }
  /** Every place the function that `r` names ends, from there. */
  endsFrom(r: ts.Identifier): readonly End[] {
    const walk = new Walk(this, this.a, this.runs);
    walk.use(r, []);
    return walk.ends;
  }
  /** Whether a call gives what it is given to an array or a Promise of the language, which call it there. */
  callsBack(call: ts.CallExpression, i: number): boolean {
    const callee = skipOuter(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || !CALLS_BACK.has(callee.name.text) || i > (callee.name.text === "then" ? 1 : 0)) return false;
    const ds = this.a.symbolOf(callee.name as ts.Identifier)?.declarations;
    // (Of what has no type, unless the app has a member of that name: `const list: any = { map(f) { kept.f = f; } }`.)
    if (!ds?.length) return !this.methodNamed(callee.name.text);
    return ds.every((d) => this.a.program.isSourceFileDefaultLibrary(d.getSourceFile()));
  }

  /** The members of that name that the app writes, on any object or class. */
  membersOf(name: string): readonly ts.Node[] {
    return this.ownMembers().get(name) ?? [];
  }
  /**
   * The first of them that an array's `map` may be taken for: a method, or what holds a function or may, that takes a
   * function first. Not `{ text, map: number[] }`, nor `{ map: (cell: string) => cell.trim() }`: neither is given a callback.
   */
  methodNamed(name: string): ts.Node | undefined {
    const { checker } = this.a;
    const parts = (t: ts.Type): readonly ts.Type[] => (t.isUnionOrIntersection() ? t.types.flatMap(parts) : [t]);
    const isOpen = (t: ts.Type): boolean => !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) || checker.typeToString(t) === "{}";
    const takes = (s: ts.Signature, at: ts.Node): boolean => {
      const p = s.parameters[0];
      if (!p) return false;
      const t = checker.getTypeOfSymbolAtLocation(p, at);
      const d = p.valueDeclaration;
      const first = d && ts.isParameter(d) && d.dotDotDotToken && checker.isArrayType(t) ? checker.getTypeArguments(t as ts.TypeReference) : [t];
      return first.flatMap(parts).some((x) => isOpen(x) || x.getCallSignatures().length > 0 || x.symbol?.name === "Function");
    };
    return this.membersOf(name).find((n) => {
      const e = ts.isPropertyAssignment(n) ? n.initializer : ts.isPropertyAccessExpression(n) ? n : ((n as ts.NamedDeclaration).name ?? n);
      return parts(checker.getTypeAtLocation(e)).some((t) => isOpen(t) || t.symbol?.name === "Function" || t.getCallSignatures().some((s) => takes(s, e)));
    });
  }
  /** The members of objects and classes that the app writes. */
  private ownMembers(): ReadonlyMap<string, ts.Node[]> {
    if (this.written) return this.written;
    const out = new Map<string, ts.Node[]>();
    this.written = out;
    const visit = (n: ts.Node): void => {
      const name = ts.isObjectLiteralElement(n) || ts.isClassElement(n) ? n.name : ts.isPropertyAccessExpression(n) && writeOf(n) !== undefined ? n.name : undefined;
      const text = name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined);
      if (text !== undefined) out.get(text)?.push(n) ?? out.set(text, [n]);
      ts.forEachChild(n, visit);
    };
    this.a.eachFile(visit);
    return out;
  }

  private called: { names: Set<string>; open: boolean } | undefined;
  /**
   * Whether what an object has under `name` may be called on that object, which is its `this` then: the app calls a member of
   * that name, on whatever it is, or one of a name that is not known; or the language does (`then`, `toString`). An object that
   * other code is given is not followed at all, and neither is one that is given as a `this`.
   */
  isCalledOn(name: Key): boolean {
    if (!isName(name) || name in Object.prototype || BY_LANGUAGE.has(name)) return true;
    if (!this.called) {
      const called: { names: Set<string>; open: boolean } = (this.called = { names: new Set(), open: false });
      const visit = (n: ts.Node): void => {
        if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
          const x = outerOf(n);
          const p = x.parent;
          if (((ts.isCallExpression(p) || ts.isPropertyAccessExpression(p)) && p.expression === x && (ts.isCallExpression(p) || OF_FUNCTIONS.has(p.name.text))) || (ts.isTaggedTemplateExpression(p) && p.tag === x)) {
            if (ts.isPropertyAccessExpression(n)) called.names.add(n.name.text);
            else {
              const t = this.a.checker.getTypeAtLocation(n.argumentExpression);
              for (const u of t.isUnion() ? t.types : [t]) u.isStringLiteral() ? called.names.add(u.value) : (called.open ||= !(u.flags & ts.TypeFlags.NumberLike));
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      this.a.eachFile(visit);
    }
    return this.called.open || this.called.names.has(name);
  }

  /** Every place the function at `path` in what a parameter gets ends. */
  endsOf(param: ts.ParameterDeclaration, path: Path): readonly End[] {
    const walk = new Walk(this, this.a, this.runs);
    walk.named(param.name, path);
    return walk.ends;
  }

  // ----------------------------------------------------------------------------------- the members that are looked at
  // One object with a function for each thing to load, handed to all helpers: each function is followed to each helper, and there
  // is nothing to follow there but in those that name its member. So what a helper names is read once.

  private readonly names = new Map<ts.Node, ReadonlySet<Name>>();
  private readonly circles = new Knots<Name>();
  private readonly byName = new Map<FnNode, ReadonlyMap<Name, readonly End[]>>();

  /** Whether following member `k` of what `d` is comes to nothing: no use of `d` names it, there or where it is handed. */
  isUnnamed(d: ts.Node, k: Key | undefined): boolean {
    if (!isName(k)) return false;
    return !this.isNamed(this.namesNow(d), k);
  }
  private isNamed(names: ReadonlySet<Name>, k: string): boolean {
    return names.has(ANY) || names.has(k) || (names.has(COPY) && !!this.a.caches.anyThis(k));
  }
  /** (While the names are being read, what is known of them so far is not all.) */
  private namesNow(n: ts.Node): ReadonlySet<Name> {
    let names: ReadonlySet<Name> = ALL_NAMES;
    return this.circles.isCut(() => void (names = this.namesOf(n))) ? ALL_NAMES : names;
  }
  /** `ends(fn)`, without the calls whose result has nothing that names `k`. */
  endsWith(fn: FnNode, k: Key | undefined): readonly End[] {
    if (!isName(k)) return this.ends(fn);
    let of = this.byName.get(fn);
    if (!of) {
      const out = new Map<Name, End[]>();
      const isCut = this.knots.isCut(() => {
        for (const e of this.ends(fn)) {
          const call = e.at.parent;
          const names = e.call && ts.isCallExpression(call) && call.expression === e.at ? this.namesNow(call) : ALL_NAMES;
          for (const name of names) out.get(name)?.push(e) ?? out.set(name, [e]);
        }
      });
      if (!isCut) this.byName.set(fn, out);
      of = out;
    }
    const names: Name[] = of.has(COPY) && this.a.caches.anyThis(k) ? [ANY, k, COPY] : [ANY, k];
    return [...new Set(names.flatMap((name) => of.get(name) ?? []))];
  }
  /** The members that are named of what `n` declares, or of the value it is; `ANY`: a use that is none of those here. */
  private namesOf(n: ts.Node): ReadonlySet<Name> {
    return this.circles.ask(this.names, n, (found) => {
      if (this.isDeep) return void found.add(ANY);
      this.depth++;
      if (!isNamedOnly(n)) this.named(n, found);
      else if (isInNamespace(n) || this.references.exposed(n)) found.add(ANY);
      else
        for (const r of this.references.of(n)) {
          if (found.has(ANY)) break;
          if (ts.isPropertyAccessExpression(r.parent) && r.parent.name === r) found.add(ANY);
          else this.named(r, found);
        }
      this.depth--;
    });
  }
  private named(e: ts.Node, found: Set<Name>): void {
    this.a.followed++;
    const x = outerOf(e);
    const p = x.parent;
    const of = (n: ts.Node): void => {
      for (const name of this.namesOf(n)) found.add(name);
    };
    const binding = (name: ts.BindingName): void => {
      if (ts.isIdentifier(name)) return of(name.parent);
      if (ts.isArrayBindingPattern(name)) return void found.add(ANY);
      for (const el of name.elements) {
        const key = el.dotDotDotToken ? ANY : keyOf(el.propertyName ?? el.name);
        found.add(typeof key === "string" ? key : ANY);
      }
    };
    if (ts.isVariableDeclaration(p) && p.initializer === x) return binding(p.name);
    if (ts.isExpressionStatement(p) || (ts.isIfStatement(p) && p.expression === x) || (ts.isConditionalExpression(p) && p.condition === x)) return;
    if (ts.isAwaitExpression(p) || ts.isConditionalExpression(p) || (ts.isBinaryExpression(p) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(p.operatorToken.kind))) return this.named(p, found);
    // (`{ ...ctx, desk }`: the copy has them too, for a function in it that says `this` as well.)
    if (ts.isSpreadAssignment(p)) return found.add(COPY), this.named(p.parent, found);
    if (ts.isPropertyAccessExpression(p) && ts.isIdentifier(p.name)) return void found.add(isName(p.name.text) ? p.name.text : ANY);
    const i = ts.isCallExpression(p) ? p.arguments.indexOf(x as ts.Expression) : -1;
    if (!ts.isCallExpression(p) || i < 0 || p.arguments.slice(0, i).some(ts.isSpreadElement) || objectStatic(p) || this.runs(p, i, ["handler"])) return void found.add(ANY);
    let fns: readonly FnNode[] | undefined;
    const isCut = this.knots.isCut(() => void (fns = this.valuesSoFar(p.expression)));
    if (isCut || !fns) return void found.add(ANY);
    for (const f of fns) {
      const to = paramsOf(f)[i];
      if (usesArguments(f) || paramsOf(f).slice(0, i + 1).some((x) => x.dotDotDotToken)) found.add(ANY);
      else if (to) binding(to.name);
    }
  }

  // -------------------------------------------------------------------------------- from a call to its functions

  /** Every function a callee may be, each from the app; undefined when they cannot all be told. */
  calledAt(callee: ts.Expression): FnNode[] | undefined {
    const out = this.valuesSoFar(callee);
    return out?.length ? [...out] : undefined;
  }
  /**
   * The same of one that there may be none of: `spec.lends?.(input)`, where nobody gives `lends`. (Not where it goes round: what is
   * known so far is not all.)
   */
  mayBe(callee: ts.Expression): FnNode[] | undefined {
    let out: readonly FnNode[] | undefined;
    const isCut = this.knots.isCut(() => void (out = this.values(callee, [])));
    return !out || (isCut && !out.length) ? undefined : [...new Set(out)];
  }
  /**
   * `calledAt` of `r.size`, in `[...READS, ...WRITES].reduce((sum, r) => sum + r.size(), 0)`: those of each in the list. (By itself: a
   * call in a `reduce` that waits for the one before it is for who asks to know.)
   */
  calledInReduce(callee: ts.Expression): readonly FnNode[] | undefined {
    const x = skipOuter(callee);
    const of = ts.isPropertyAccessExpression(x) ? skipOuter(x.expression) : undefined;
    const d = of && ts.isIdentifier(of) ? this.a.declOf(of) : undefined;
    if (!d || !ts.isParameter(d) || !isFnNode(d.parent) || !ts.isIdentifier(d.name) || d.initializer || d.dotDotDotToken || this.references.isWritten(d)) return undefined;
    const call = outerOf(d.parent).parent;
    if (!ts.isCallExpression(call) || !isReduce(call) || skipOuter(call.arguments[0]!) !== d.parent || paramsOf(d.parent).indexOf(d) !== 1) return undefined;
    if (!this.callsBack(call, 0) || !this.isArray(this.listOf(call))) return undefined;
    const path = [(x as ts.PropertyAccessExpression).name.text];
    const out = this.valuesSoFar(this.listOf(call), [ITEM, ...path]);
    return out?.length && this.intact(d, path) ? [...new Set(out)] : undefined;
  }
  /** `calledAt` for what is followed while another is asked for: none, where all that is known so far is that it goes round. */
  valuesSoFar(callee: ts.Expression, path: Path = []): readonly FnNode[] | undefined {
    const before = this.stop;
    this.stop = undefined;
    let out: readonly FnNode[] | undefined;
    const isCut = this.knots.isCut(() => void (out = this.values(callee, path)));
    this.stop = before ?? (out ? undefined : this.stop);
    return out?.length || isCut ? out : undefined;
  }
  /** Where what has the member is changed, or goes out of sight: of what is asked for now, and of each callee that has no answer by it. */
  private stop: ts.Node | undefined;
  private readonly stops = new Map<ts.Expression, ts.Node>();
  private readonly changedAt = new Map<ts.Node, ts.Node>();
  /** Where `calledAt` stopped, for a callee that it had no answer for. */
  stopOf(callee: ts.Expression): ts.Node | undefined {
    return this.stops.get(skipOuter(callee));
  }
  private values(e: ts.Expression, path: Path): readonly FnNode[] | undefined {
    const out = this.valuesAt(e, path);
    if (out) return out;
    const x = skipOuter(e);
    if (!path.length && this.stop) this.stops.set(x, this.stop);
    return undefined;
  }
  private valuesAt(e: ts.Expression, path: Path): readonly FnNode[] | undefined {
    const x = skipOuter(e);
    if (isFnNode(x)) return path.length ? undefined : [x];
    if (path.length > DEPTH) return undefined;
    if (this.isDeep) return void (this.a.tooFar ??= x);
    const key = path.map(keyText).join("");
    const known = this.told.get(key) ?? new Map<ts.Expression, ReadonlySet<FnNode | Change>>();
    this.told.set(key, known);
    this.depth++;
    const all = this.knots.ask(known, x, (found) => {
      if (found.has(OTHER)) return;
      if (this.a.followed >= WORK) this.a.tooFar ??= x;
      const fns = this.a.followed >= WORK ? undefined : this.valuesOf(x, path);
      if (fns) for (const f of fns) found.add(f);
      else {
        found.add(OTHER);
        // (`{ ...row, desk: theirs(ctx) }`: what it is a member of is not seen.)
        if (path.length && ts.isCallExpression(x)) this.stop ??= x;
      }
    });
    this.depth--;
    return all.has(OTHER) ? undefined : ([...all] as FnNode[]);
  }
  private valuesOf(x: ts.Expression, path: Path): readonly FnNode[] | undefined {
    this.a.followed++;
    const to = (y: ts.Expression, p: Path) => this.values(y, p);
    const all = (xs: ReadonlyArray<readonly FnNode[] | undefined>) => (xs.every((y) => y) ? xs.flatMap((y) => y!) : undefined);
    if (ts.isConditionalExpression(x)) return all([to(x.whenTrue, path), to(x.whenFalse, path)]);
    if (ts.isBinaryExpression(x) && (x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || x.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return all([to(x.left, path), to(x.right, path)]);
    // (What is no function is not what runs: the call would throw.)
    if (ts.isLiteralExpression(x) || x.kind === ts.SyntaxKind.NullKeyword || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword || (ts.isIdentifier(x) && x.text === "undefined")) return [];
    if (ts.isObjectLiteralExpression(x)) {
      const [k, ...rest] = path;
      if (k === undefined || k === ITEM || !this.keepsOwn(x, k)) return undefined;
      if (x.properties.some((p) => p.name && keyOf(p.name) === "__proto__")) return undefined;
      // (`{ ...row, slip }`: whatever `row` has under that name, this object is what is there. Not `{ slip, ...row }`, nor a
      // function put over one of the same name: `{ ...ctx, runQuery: mine }`.)
      const own = !rest.length ? -1 : x.properties.findLastIndex((p) => !ts.isSpreadAssignment(p) && !ts.isAccessor(p) && keyOf(p.name) === k);
      return all(
        x.properties.slice(Math.max(own, 0)).map((p) => {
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
      // (After a spread, an index may be any.)
      const spread = x.elements.findIndex(ts.isSpreadElement);
      return k === undefined ? undefined : all(x.elements.map((y, i) => (ts.isSpreadElement(y) ? to(y.expression, [ITEM, ...rest]) : typeof k === "string" && k !== String(i) && (spread < 0 || i < spread) ? [] : to(y, rest))));
    }
    // `await Promise.all(rows.map(async (row) => ({ … })))`
    if (ts.isAwaitExpression(x)) {
      const all = skipOuter(x.expression);
      const list = ts.isCallExpression(all) && this.isAll(all) ? skipOuter(all.arguments[0]!) : undefined;
      return list && ts.isCallExpression(list) && this.eachOf(list, 0) === "map" ? this.elements(list, path, true) : undefined;
    }
    if (ts.isCallExpression(x)) {
      const method = this.eachOf(x, 0);
      if (method === "map") return this.elements(x, path, false);
      if (method === "filter" && isElement(path[0])) return to(this.listOf(x), [ITEM, ...path.slice(1)]);
      const of = objectStatic(x);
      const arg = x.arguments[0];
      if (!of) {
        // What a function of the app returns, whatever it is given: `{ open: opener("a") }`.
        const fns = this.valuesSoFar(x.expression);
        const back = (f: FnNode, r: ts.Expression) => {
          // (`entry({ run })`, of `entry = (x) => x`: what it was given.)
          const d = ts.isIdentifier(skipOuter(r)) ? this.symbolOf(skipOuter(r) as ts.Identifier)?.valueDeclaration : undefined;
          const i = d && ts.isParameter(d) && ts.isIdentifier(d.name) && !d.dotDotDotToken && !d.initializer ? paramsOf(f).indexOf(d) : -1;
          if (i < 0) return to(r, path);
          const given = x.arguments[i];
          return !given || x.arguments.slice(0, i + 1).some(ts.isSpreadElement) || this.references.isWritten(d!) || usesArguments(f) ? undefined : this.ifIntact(d!, path, to(given, path));
        };
        return fns ? all(fns.flatMap((f) => (isAsyncFn(f) || f.asteriskToken ? [undefined] : this.a.returnsOf(f).map((r) => (r ? back(f, r) : []))))) : undefined;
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
      return own.length === 1 && !path.length && !this.references.isWritten(own[0]!) ? own : undefined;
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
    if (ts.isParameter(v)) return this.given(v, d, [...keys, ...path]);
    if (!ts.isVariableDeclaration(v) || !ts.isVariableDeclarationList(v.parent) || this.references.isWritten(d)) return void (this.stop ??= path.length ? v : undefined);
    const from = ts.isForOfStatement(v.parent.parent) ? v.parent.parent.expression : v.initializer;
    if (!from) return undefined;
    const p: Key[] = [...(ts.isForOfStatement(v.parent.parent) ? [ITEM as Key] : []), ...keys, ...path];
    return p.length ? this.ifIntact(d, path, to(from, p)) : to(from, p);
  }
  /** The method that gives each element of an array to its argument `i`: none for what is no array by its type. */
  eachOf(call: ts.CallExpression, i: number): string | undefined {
    const callee = skipOuter(call.expression);
    return i === 0 && ts.isPropertyAccessExpression(callee) && EACH.has(callee.name.text) && this.callsBack(call, 0) && this.isArray(callee.expression) ? callee.name.text : undefined;
  }
  private listOf(call: ts.CallExpression): ts.Expression {
    return (skipOuter(call.expression) as ts.PropertyAccessExpression).expression;
  }
  private isArray(e: ts.Expression): boolean {
    const t = this.a.checker.getApparentType(this.a.checker.getTypeAtLocation(e));
    return (t.isUnion() ? t.types : [t]).every((u) => this.a.checker.isArrayType(u) || this.a.checker.isTupleType(u));
  }
  /** `Promise.all(list)`, whose result has what the elements give. */
  isAll(call: ts.CallExpression): boolean {
    return call.arguments.length === 1 && !ts.isSpreadElement(call.arguments[0]!) && this.a.promiseStatic(call) === "all";
  }
  /** Those in the elements that `list.map(fn)` makes, by what `fn` returns. (`isAwaited`: what an async one gives is waited for.) */
  private elements(call: ts.CallExpression, path: Path, isAwaited: boolean): readonly FnNode[] | undefined {
    const [k, ...rest] = path;
    const fns = isElement(k) && rest.length ? this.valuesSoFar(call.arguments[0]!) : undefined;
    if (!fns || fns.some((f) => f.asteriskToken || (isAsyncFn(f) && !isAwaited))) return undefined;
    const found = fns.flatMap((f) => this.a.returnsOf(f)).map((r) => (r ? this.values(r, rest) : []));
    return found.every((x) => x) ? found.flatMap((x) => x!) : undefined;
  }
  /** Those at `path` in what every call gives the parameter `v`: `desk.seats()`, of `(ctx: QueryCtx, desk: Desk) => …`. (`d`: the name that has it.) */
  private given(v: ts.ParameterDeclaration, d: ts.Declaration, path: Path): readonly FnNode[] | undefined {
    const f = v.parent;
    // (A function that is given one is asked by itself: `Analysis.handedTo`.)
    if (!path.length || !isFnNode(f) || v.dotDotDotToken || usesArguments(f) || this.references.isWritten(d)) return undefined;
    const i = paramsOf(f).indexOf(v);
    // (`given: { desk?: Desk } = {}`: of a call that gives none.)
    const own = v.initializer ? this.values(v.initializer, path) : [];
    const out: FnNode[] = [...(own ?? [])];
    const ends = this.ends(f);
    const all = !!own && !this.ran.has(f) && ends.every((e) => {
      const call = e.at.parent;
      if (!e.call || !ts.isCallExpression(call)) return false;
      // `rows.map((row) => serve(ctx, row.slip))`
      if (call.expression !== e.at) {
        const each = i === 0 && this.eachOf(call, call.arguments.indexOf(e.at as ts.Expression)) ? this.values(this.listOf(call), [ITEM, ...path]) : undefined;
        out.push(...(each ?? []));
        return !!each;
      }
      if (call.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return false;
      const fns = call.arguments[i] ? this.values(call.arguments[i]!, path) : [];
      out.push(...(fns ?? []));
      return !!fns;
    });
    return all && this.intact(d, path) ? out : undefined;
  }
  /** `fns`, the functions at `path` in what `d` was given, when nothing changes there. (Where they are not known, no use of it is looked at.) */
  private ifIntact(d: ts.Declaration, path: Path, fns: readonly FnNode[] | undefined): readonly FnNode[] | undefined {
    return fns && (!path.length || this.intact(d, path)) ? fns : undefined;
  }
  /** Whether no method that is written in an object puts something else under `k` of it: `{ seats, close() { this.seats = none; } }`. */
  private keepsOwn(o: ts.ObjectLiteralExpression, k: Key): boolean {
    const path: Path = k === DEEP ? [DEEP] : [k, DEEP];
    return !this.changesAt(o, path, (walk) => walk.self(o, path)).size;
  }
  /**
   * Whether every use of what a constant holds is seen, and none changes what is under `path` there. (Its other members may
   * change: `desk.cache.rows.set(id, …)`, of `{ seats: () => …, cache }`.)
   */
  private intact(d: ts.Declaration, path: Path): boolean {
    const to = (is: (k: Key) => boolean): Path => ((i) => [...(i < 0 ? path : path.slice(0, i)), DEEP])(path.findIndex(is));
    // (First all of a list, once for every member of what is in it: seldom does something change there.)
    const all = to((k) => typeof k !== "string");
    const at = to((k) => k === ANY || k === DEEP);
    if (!this.changes(d, all).size || (at.length > all.length && !this.changes(d, at).size)) return true;
    this.stop ??= this.changedAt.get(d);
    return false;
  }
  /** What changes there (`OTHER`), and whether what `d` has goes back to those who call the function it is in (`BACK`). */
  changes(d: ts.Declaration, path: Path): ReadonlySet<FnNode | Change> {
    return this.changesAt(d, path, (walk) => {
      walk.uses(d, path);
      if (ts.isVariableDeclaration(d) && d.initializer) walk.selves(d.initializer);
    });
  }
  private changesAt(n: ts.Node, path: Path, follow: (walk: Walk) => void): ReadonlySet<FnNode | Change> {
    const key = path.map(keyText).join("");
    const known = this.changed.get(key) ?? new Map<ts.Node, ReadonlySet<FnNode | Change>>();
    this.changed.set(key, known);
    this.depth++;
    this.handed++;
    // (A helper that hands it to one that hands it back: both are asked until neither has more.)
    const all = this.knots.ask(known, n, (found) => {
      if (found.has(OTHER)) return;
      const walk = new Walk(this, this.a, () => false, true);
      follow(walk);
      if (walk.isBack) found.add(BACK);
      const lost = walk.ends.find((e) => !e.call);
      if (lost) found.add(OTHER), this.changedAt.set(n, lost.at);
    });
    this.depth--;
    this.handed--;
    return all.has(OTHER) ? all : NONE;
  }
  /** Whether it is time to ask no further on the way to another answer. */
  get isDeep(): boolean {
    return this.depth > MOST_DEEP || this.handed > MOST_HANDED;
  }
}

/**
 * A function of the app that the value came into, by one of its parameters and at one path: it is followed there once, however many
 * calls give it. What goes back goes to each of them, and to no other.
 */
interface Frame {
  readonly fn: FnNode;
  readonly id: number;
  readonly from: Given[];
  /** The paths at which it is returned. */
  readonly back: Path[];
}
interface Given {
  readonly call: ts.CallExpression;
  /** The argument that it is. */
  readonly given: ts.Node;
  /** Where the call is. */
  readonly up: Frame | undefined;
}

/** One value followed to its ends. */
class Walk {
  /** (`in`: where it is called, if in a helper that it was given to.) */
  private readonly found: { at: ts.Node; call: boolean; in?: Frame | undefined }[] = [];
  private readonly frames = new Map<string, Frame>();
  private readonly r: Records;
  private readonly a: Analysis;
  private readonly runs: ConstructorParameters<typeof Records>[2];
  private readonly seen = new Map<ts.Node, Set<string>>();
  private steps = 0;
  /** Whether a query or a mutation runs it: what it is given there comes from no call. */
  isRun = false;
  /** Whether it went back to all calls of the function that the value was in to begin with. */
  isBack = false;
  private isLost = false;
  /** What a helper is given goes back to the call that gave it (`defineRule({ … })`), not to every call of it. */
  private frame: Frame | undefined;
  /** Whether what puts another value where the function is loses it too (`Records.intact`). */
  private readonly asksWrites: boolean;
  constructor(r: Records, a: Analysis, runs: ConstructorParameters<typeof Records>[2], asksWrites = false) {
    this.r = r;
    this.a = a;
    this.runs = runs;
    this.asksWrites = asksWrites;
  }

  private lost(at: ts.Node): void {
    this.isLost = true;
    this.found.push({ at, call: false });
  }
  /** `map((x) => ...)`: a function that is written where it is given, to what calls it there. */
  private isCalledBack(f: ts.Node): boolean {
    const x = outerOf(f);
    const call = x.parent;
    return ts.isCallExpression(call) && this.r.callsBack(call, call.arguments.indexOf(x as ts.Expression));
  }
  /** What had the function itself, and not an object that it is a member of. */
  get way(): Set<ts.Node> {
    return new Set([...this.seen].flatMap(([x, keys]) => ([...keys].some((k) => k.endsWith("|")) ? [x] : [])));
  }
  /** Every place where it ended. */
  get ends(): End[] {
    return this.found.flatMap(({ at, call, in: frame }): End[] => (call ? [...this.handing(at, frame)].map((by) => (by ? { at, call, by } : { at, call })) : [{ at, call }]));
  }
  /** The calls that hand it to what calls it at `at`, by its name alone; undefined among them: one that hands it on otherwise, or it is called where it was made. */
  private handing(at: ts.Node, frame: Frame | undefined, seen = new Set<Frame>()): Set<ts.CallExpression | undefined> {
    const out = new Set<ts.CallExpression | undefined>();
    // (Of one that is typed to give a Promise. Any other converts though it is not known, with a check of what it gives.)
    // (By its name alone, in the function itself: what is kept, and called from there, may be what another call left.)
    if (!frame || !this.isNamed(at, frame.fn)) return out.add(undefined);
    if (seen.has(frame)) return out;
    seen.add(frame);
    for (const f of frame.from) for (const by of f.up ? this.handing(f.given, f.up, seen) : [f.call]) out.add(by);
    return out;
  }
  /** Whether `x`, in `f` itself, is the name of a parameter of `f` that is given a function. */
  private isNamed(x: ts.Node, f: FnNode): boolean {
    const e = skipOuter(x as ts.Expression);
    const d = ts.isIdentifier(e) ? this.a.declOf(e) : undefined;
    let fn: ts.Node = x.parent;
    // (`items.map((x) => fn(x))` too: `map` runs that one there.)
    while (!ts.isSourceFile(fn) && (!isFnNode(fn) || this.isCalledBack(fn))) fn = fn.parent;
    return fn === f && !!d && d.parent === f && ts.isParameter(d) && this.a.isCallback(d.type) && !this.r.references.isWritten(d);
  }
  private within(frame: Frame | undefined, f: () => void): void {
    const outer = this.frame;
    this.frame = frame;
    f();
    this.frame = outer;
  }
  /** The uses of a declared name whose value has the function at `path`. */
  uses(d: ts.Node, path: Path): void {
    if (this.r.isUnnamed(d, path[0])) return;
    const open = isInNamespace(d) ? d : this.r.references.exposed(d);
    if (open) return this.lost(open);
    // (Of a name outside the helper the value came into, another call of it may be the one that reads it.)
    const own = this.frame && isIn(d, this.frame.fn) ? this.frame : undefined;
    // (Not by `within` and `use`: this is on the way to each next one, and `MOST_DEEP` of them have to fit.)
    const outer = this.frame;
    this.frame = own;
    for (const r of this.r.references.of(d)) this.follow(whole(r), path);
    this.frame = outer;
  }
  use(r: ts.Identifier, path: Path): void {
    this.follow(whole(r), path);
  }
  /** From a member of an object literal, or what it holds. */
  member(p: ts.ObjectLiteralElementLike, path: Path): void {
    const o = p.parent as ts.ObjectLiteralExpression;
    const key = ts.isSpreadAssignment(p) ? undefined : keyOf(p.name);
    if (key === "__proto__") return this.lost(p);
    const at: Path = key === undefined ? path : [key, ...path];
    // `this.check(ctx)` in another method, and `rules.a.check` where the type says whose it is.
    if (key !== undefined) this.within(undefined, () => {
      for (const r of this.r.references.of(p)) this.use(r, path);
    });
    this.self(o, at);
    this.follow(o, at);
  }
  /** The `this` of the methods of the objects written in `e`. */
  selves(e: ts.Node): void {
    const visit = (n: ts.Node): void => {
      if (ts.isObjectLiteralExpression(n)) this.self(n, [DEEP]);
      if (!isFnNode(n)) ts.forEachChild(n, visit);
    };
    visit(e);
  }
  /** The `this` that is the object `o`: in the methods written in it, and in the functions of the app it is given. */
  self(o: ts.ObjectLiteralExpression, path: Path): void {
    const of = (f: FnNode | ts.AccessorDeclaration) => {
      for (const self of thisIn(f)) this.within(undefined, () => this.follow(self, path));
    };
    for (const p of o.properties) {
      if (ts.isMethodDeclaration(p) || ts.isAccessor(p)) {
        of(p);
        continue;
      }
      const e = ts.isShorthandPropertyAssignment(p) ? p.name : ts.isSpreadAssignment(p) ? p.expression : p.initializer;
      const written = skipOuter(e);
      if (isFnNode(written)) {
        of(written);
        continue;
      }
      const t = this.a.checker.getTypeAtLocation(e);
      // (Not of the function that is followed: it is where it was already.)
      if (!ts.isSpreadAssignment(p) && path[0] === keyOf(p.name)) continue;
      const isAny = (h: ts.Type): boolean => !!(h.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
      const partsOf = (h: ts.Type): readonly ts.Type[] => (h.isUnion() ? h.types : [h]);
      /** What may be a function there: under `name`, or under any, in a spread of which no type says what it has. */
      const held: Array<{ name: Key; t: ts.Type }> = !ts.isSpreadAssignment(p)
        ? [{ name: keyOf(p.name), t }]
        : isAny(t) ? [{ name: ANY, t }] : partsOf(t).flatMap((u) => u.getProperties()).filter((s) => s.name !== path[0]).map((s) => ({ name: s.name, t: this.a.checker.getTypeOfSymbolAtLocation(s, e) }));
      for (const { name, t: h } of held) {
        // (What nothing calls on the object that has it has another `this`, or none.)
        if (!this.r.isCalledOn(name)) continue;
        // (What a library gives knows nothing of the app's objects.)
        const own = partsOf(h).flatMap((u) => u.getCallSignatures()).flatMap((s) => (s.declaration && this.a.inProject(s.declaration) ? [s.declaration] : []));
        const written = own.filter((d): d is FnNode => isFnNode(d) && !!d.body);
        written.forEach(of);
        if (!isAny(h) && written.length === own.length) continue;
        // (`{ check: tools.check }` of an `any`, `{ check: step }` where only its type is known, `...tools`.)
        const fns = !ts.isSpreadAssignment(p) ? this.r.valuesSoFar(e) : typeof name === "string" ? this.r.valuesSoFar(e, [name]) : undefined;
        if (fns) fns.forEach(of);
        else if (this.a.caches.anyThis(typeof path[0] === "string" ? path[0] : undefined)) this.lost(p);
      }
    }
  }

  /** What is done with the value of `e`. What is not listed is lost. */
  follow(e: ts.Node, path: Path): void {
    if (this.asksWrites && this.isLost) return; // (one is enough: `Records.changes`)
    const x = outerOf(e);
    const key = `${this.frame?.id ?? ""}|${path.map(keyText).join("")}`;
    const before = this.seen.get(x);
    if (before?.has(key)) return;
    if (path.length > DEPTH) return this.lost(x);
    if (++this.steps > STEPS || this.a.followed >= WORK) {
      this.a.tooFar ??= x;
      return this.lost(x);
    }
    if (before) before.add(key);
    else this.seen.set(x, new Set([key]));
    this.a.followed++;
    const p = x.parent;
    const deep = path[0] === DEEP;
    const on = (n: ts.Node, to: Path) => this.follow(n, to);
    if (this.isPlain(x, path)) return undefined;
    // `= x`, and `{ [member]: name }`, whose value it is
    if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && (p.initializer === x || (ts.isBindingElement(p) && p.propertyName === x))) return this.named(p.name, path);
    if (ts.isBinaryExpression(p)) return this.binary(p, x, path);
    if (ts.isConditionalExpression(p)) return p.condition === x ? undefined : on(p, path);
    if (ts.isAwaitExpression(p)) return on(p, path);
    if (ts.isPropertyAccessExpression(p) || (ts.isElementAccessExpression(p) && p.expression === x)) return this.access(p, path);
    // (A name or an index: `other[x]`.)
    if (ts.isElementAccessExpression(p) || ts.isComputedPropertyName(p)) return undefined;
    if (ts.isCallExpression(p)) {
      if (p.expression !== x) return this.argument(p, x, path);
      // (An object with the function in it is no function: the call would throw.)
      return void (path.length && !deep ? undefined : this.found.push({ at: x, call: true, in: this.frame }));
    }
    if (ts.isShorthandPropertyAssignment(p)) return p.objectAssignmentInitializer === x ? this.lost(x) : this.member(p, path);
    // (`{ ...f }` has what the app put on `f`, not `f`.)
    if (ts.isSpreadAssignment(p) && !path.length) return undefined;
    if (ts.isPropertyAssignment(p) || ts.isSpreadAssignment(p)) return this.member(p, path);
    if (ts.isArrayLiteralExpression(p)) return on(p, [ITEM, ...path]);
    // (After a spread, an index may be any.)
    if (ts.isSpreadElement(p) && ts.isArrayLiteralExpression(p.parent)) return on(p.parent, isIndex(path[0]) ? [ITEM, ...path.slice(1)] : path);
    if (ts.isReturnStatement(p) || (isFnNode(p) && p.body === x)) return this.returned(isFnNode(p) ? p : enclosing(p), x, path);
    if (ts.isForOfStatement(p) && p.expression === x) {
      const one = path[0] === ITEM || isIndex(path[0]) ? path.slice(1) : deep ? path : undefined;
      return one && ts.isVariableDeclarationList(p.initializer) ? this.named(p.initializer.declarations[0]!.name, one) : this.lost(x);
    }
    if (ts.isExportAssignment(p)) return this.uses(p, path);
    if (ts.isDeleteExpression(p)) return deep ? this.lost(x) : undefined;
    if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isForStatement(p) || ts.isSwitchStatement(p) || ts.isCaseClause(p) || ts.isForInStatement(p)) return undefined;
    if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isVoidExpression(p) || ts.isExpressionStatement(p) || (ts.isTemplateSpan(p) && !ts.isTaggedTemplateExpression(p.parent.parent))) return undefined;
    this.lost(x);
  }

  private binary(p: ts.BinaryExpression, x: ts.Node, path: Path): void {
    const op = p.operatorToken.kind;
    // `f ??= g` gives what was there.
    if (isLogicalWrite(p) && p.left === x) return this.follow(p, path);
    if (op === ts.SyntaxKind.EqualsToken || isLogicalWrite(p)) {
      if (p.left === x) return undefined;
      const to = skipOuter(p.left);
      const d = ts.isIdentifier(to) ? this.a.declOf(to) : undefined;
      const own = d ? undefined : ownMember(this.a, to);
      if (own) {
        this.within(this.frame && isIn(own, this.frame.fn) ? this.frame : undefined, () => this.member(own, path));
        return this.follow(p, path);
      }
      if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) return this.lost(x);
      this.uses(d, path);
      return this.follow(p, path);
    }
    if (COMPARES.has(op) || ((op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken) && p.left === x)) return undefined;
    const passes = op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken;
    return passes ? this.follow(p, path) : this.lost(x);
  }

  /** `x.k`, `x[k]`. */
  private access(p: ts.PropertyAccessExpression | ts.ElementAccessExpression, path: Path): void {
    const [k, ...rest] = path;
    const name = ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) || ts.isNumericLiteral(p.argumentExpression) ? p.argumentExpression.text : ANY;
    const x = outerOf(p);
    const call = ts.isCallExpression(x.parent) && x.parent.expression === x ? x.parent : undefined;
    if (k === undefined) return this.isOther(name) ? undefined : this.lost(x);
    if (writeOf(x as ts.Expression) !== undefined) {
      if (k === DEEP || (this.asksWrites && fits(k, name))) return this.lost(x);
      return isLogicalWrite(x.parent) && fits(k, name) ? this.follow(x.parent, rest) : undefined;
    }
    if (k !== name && typeof name === "string") {
      // What a Promise of it gives.
      if (name === "then" && call) {
        if (call.arguments.length) return this.callback(call, 0, path) ? undefined : this.lost(call);
        return this.follow(call, path);
      }
      if ((name === "catch" || name === "finally") && call) return this.follow(call, path);
      if (name in Promise.prototype) return TELLS.has(name) ? undefined : this.lost(x);
    }
    const inList = k === ITEM || (isIndex(k) && typeof name === "string" && !isIndex(name));
    if (call && typeof name === "string" && (inList || (k === DEEP && this.isList(p.expression)))) {
      if (k === DEEP && WRITES.has(name)) return this.lost(x);
      if (this.listCall(call, name, k === DEEP ? path : rest, k === DEEP ? path : [ITEM, ...rest])) return undefined;
      if (k === DEEP && this.isList(p.expression, false)) return this.follow(call, path);
    }
    if (inList && typeof name === "string" && !isIndex(name)) return name === "length" ? undefined : this.lost(x);
    if (k === DEEP) return this.follow(p, path);
    if (fits(k, name)) this.follow(p, rest);
  }
  /** A member of a function, or of a Promise of one, that does not hand it over: `f.name`, what the app puts on it. (`f.call`, `f.valueOf`, `.then` do.) */
  private isOther(name: Key): boolean {
    return typeof name === "string" && (name === "name" || name === "length" || TELLS.has(name) || !(name in Function.prototype || name in Promise.prototype));
  }
  /** What a function given in place gets first. */
  private callback(call: ts.CallExpression, i: number, path: Path, at = 0): boolean {
    const cb = call.arguments[i];
    const fns = cb && this.r.valuesSoFar(cb);
    const [f, ...more] = fns ?? [];
    if (fns && !f) return true;
    if (!f || more.length || usesArguments(f)) return false;
    const one = paramsOf(f)[at];
    if (one) this.within(undefined, () => this.named(one.name, one.dotDotDotToken ? [ITEM, ...path] : path));
    return true;
  }
  /** `list.map((one) => …)`, `list.find(…)`: `one` is the path in an element, `list` that in the list. */
  private listCall(call: ts.CallExpression, method: string, one: Path, list: Path): boolean {
    if (SAME_LIST.has(method)) return this.follow(call, list), true;
    if (ONE_OF_LIST.has(method)) return this.follow(call, one), true;
    const result = EACH.get(method);
    const cb = call.arguments[0];
    // (`list.reduce((sum, one) => …, 0)`: the second it is given, and the fourth is the list.)
    if (this.asksWrites && cb && isReduce(call)) {
      if ((this.r.valuesSoFar(cb) ?? []).some((f) => paramsOf(f).some((p, i) => i > 2 || !!p.dotDotDotToken)) || !this.callback(call, 0, one, 1)) this.lost(call);
      return true;
    }
    if (!result || !cb) return false;
    // (The third thing it is given is the list.)
    if ((this.r.valuesSoFar(cb) ?? []).some((f) => paramsOf(f).length > 2) || !this.callback(call, 0, one)) this.lost(call);
    if (result !== "none") this.follow(call, result === "item" ? one : list);
    return true;
  }

  private argument(call: ts.CallExpression, x: ts.Node, path: Path): void {
    const i = call.arguments.indexOf(x as ts.Expression);
    const callee = skipOuter(call.expression);
    if (i < 0 || call.arguments.slice(0, i).some(ts.isSpreadElement)) return this.lost(x);
    if (this.runs(call, i, path)) return void (this.isRun = true);
    // (convex-helpers' own: `customCtxAndArgs(x)` is `x`, `customCtx(fn)` calls `fn` in an `input` of its own.)
    const helper = i === 0 ? this.a.exportOf(callee) : undefined;
    if (helper?.module === "convex-helpers/server/customFunctions" && helper.name === "customCtxAndArgs") return this.follow(call, path);
    if (helper?.module === "convex-helpers/server/customFunctions" && helper.name === "customCtx" && !path.length) return this.follow(call, ["input"]);
    // (One object in each element: `Promise.all(rows.map(async (row) => ({ ...row, slip })))`.)
    if (i === 0 && path[0] === ITEM && isName(path[1]) && this.r.isAll(call)) return this.follow(call, path);
    const of = objectStatic(call);
    if (of && i === 0) {
      if (of === "keys") return undefined;
      if (of === "freeze" || of === "seal") return this.follow(call, path);
      if (path.length && of === "values") return this.follow(call, [ITEM, ...(path[0] === DEEP ? path : path.slice(1))]);
      if (path.length && of === "entries") return this.follow(call, [ITEM, "1", ...(path[0] === DEEP ? path : path.slice(1))]);
    }
    if (i === 0 && this.isKey(callee)) return undefined;
    // (Of an object that is followed whole: a function in it, which is only called there.)
    if ((!path.length || path[0] === DEEP) && this.r.callsBack(call, i)) return void this.found.push({ at: x, call: true, in: this.frame });
    const fns = this.r.valuesSoFar(callee);
    if (!fns) return this.lost(x);
    for (const f of fns) {
      if (usesArguments(f)) return this.lost(x);
      const params = paramsOf(f);
      const rest = params.at(-1)?.dotDotDotToken ? params.length - 1 : Infinity;
      const p = params[Math.min(i, rest)];
      if (p) this.enter(f, p, i >= rest ? [ITEM, ...path] : path, call, x);
    }
  }
  /** Into the helper that a call gives it to; or, if it was followed there, to where it goes from the call. */
  private enter(fn: FnNode, p: ts.ParameterDeclaration, path: Path, call: ts.CallExpression, given: ts.Node): void {
    const key = `${this.r.idOf(p)}|${path.map(keyText).join("")}`;
    const known = this.frames.get(key);
    // (What a helper does with it is the same for whoever calls: asked once for all. Where it goes back, only to this call.)
    if (this.asksWrites && !known && ts.isIdentifier(p.name)) {
      if (this.r.isDeep) {
        this.a.tooFar ??= given;
        return this.lost(given);
      }
      const all = this.r.changes(p, path);
      if (!all.has(OTHER)) return;
      if (!all.has(BACK)) return this.lost(given);
    }
    const up = this.frame;
    if (known?.from.some((g) => g.call === call && g.given === given && g.up === up)) return;
    const frame = known ?? { fn, id: this.frames.size + 1, from: [], back: [] };
    frame.from.push({ call, given, up });
    this.frames.set(key, frame);
    if (!known) this.within(frame, () => this.named(p.name, path));
    // (What is found meanwhile goes to every call that is in `from`.)
    else for (const back of [...known.back]) this.follow(call, back);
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
    if (!fn || fn.asteriskToken) return this.lost(x);
    const { frame } = this;
    if (frame?.fn === fn) {
      const key = path.map(keyText).join("");
      if (frame.back.some((p) => p.map(keyText).join("") === key)) return;
      frame.back.push(path);
      for (const { call, up } of [...frame.from]) this.within(up, () => this.follow(call, path));
      return;
    }
    this.isBack = true;
    // (A method of a class may be called through an interface, or what it extends: callers.ts asks for each use of the class.)
    const at = ts.isMethodDeclaration(fn) ? fn : outerOf(fn).parent;
    if (ts.isClassLike(at.parent)) return this.lost(x);
    this.within(undefined, () => {
      for (const e of this.r.endsWith(fn, path[0])) {
        const p = e.at.parent;
        if (e.call && ts.isCallExpression(p) && p.expression === e.at) this.follow(p, path);
        // `rows.map((row) => ({ ...row, slip }))`: in each element of what it gives.
        else if (e.call && ts.isCallExpression(p) && isName(path[0]) && this.r.eachOf(p, p.arguments.indexOf(e.at as ts.Expression)) === "map") this.follow(p, [ITEM, ...path]);
        else if (e.call || !this.r.isHook(fn, e.at, path)) this.lost(x);
      }
    });
  }

  named(name: ts.BindingName, path: Path): void {
    if (ts.isIdentifier(name)) return this.uses(name.parent, path);
    const [k, ...rest] = path;
    const to = k === DEEP ? path : rest;
    for (const [i, el] of name.elements.entries()) {
      if (ts.isOmittedExpression(el)) continue;
      if (ts.isArrayBindingPattern(name)) {
        if (k === undefined) this.lost(el);
        else if (el.dotDotDotToken) this.named(el.name, k === DEEP ? path : [ITEM, ...to]);
        else if (k === ITEM || fits(k, String(i))) this.named(el.name, to);
        continue;
      }
      if (el.dotDotDotToken) {
        if (k !== undefined) this.named(el.name, path);
        continue;
      }
      const key = keyOf(el.propertyName ?? el.name);
      const ofList = (k === ITEM || isIndex(k)) && typeof key === "string" && !isIndex(key);
      if (k !== undefined && !ofList && fits(k, key)) this.named(el.name, to);
      else if (k === undefined ? !this.isOther(key) : ofList ? key !== "length" : typeof key === "string" && key in Promise.prototype && !TELLS.has(key)) this.lost(el);
    }
  }

  /** An array, a Map or a Set, by its type, or what may be one (`any`). */
  private isList(e: ts.Expression, orUntyped = true): boolean {
    const t = this.a.checker.getApparentType(this.a.checker.getTypeAtLocation(e));
    return (orUntyped && !!(t.flags & ts.TypeFlags.Any)) || (t.isUnion() ? t.types : [t]).some((u) => /^(Readonly)?(Array|Map|Set)$|^Weak(Map|Set)$/.test(u.symbol?.name ?? ""));
  }
  /** Whether a member at any depth is a string, a number and the like: no function is in it. */
  private isPlain(x: ts.Node, path: Path): boolean {
    if (path[0] !== DEEP) return false;
    const plain = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
    const is = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(is) : (t.flags & plain) !== 0);
    return is(this.a.checker.getTypeAtLocation(x));
  }
}

/** `list.reduce(f, first)`. (Without a first value, that is one of the list.) */
const isReduce = (call: ts.CallExpression): boolean => {
  const callee = skipOuter(call.expression);
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "reduce" && call.arguments.length === 2 && !call.arguments.some(ts.isSpreadElement);
};
/** `rules.check` for the name `check` in it. */
const whole = (r: ts.Identifier): ts.Node => (ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
const isIn = (n: ts.Node, outer: ts.Node): boolean => n.getSourceFile() === outer.getSourceFile() && n.pos >= outer.pos && n.end <= outer.end;
const isIndex = (k: Key | undefined): boolean => typeof k === "string" && /^\d+$/.test(k);
/** An element of a list, whichever or by its index. */
const isElement = (k: Key | undefined): boolean => k === ITEM || k === ANY || isIndex(k);
/** A member of an object, and none that a list, a Promise or a function of the language may have. */
const isName = (k: Key | undefined): k is string => typeof k === "string" && !isIndex(k) && !(k in Promise.prototype) && !(k in Function.prototype);
/** What is asked for by what it declares: a constant, a parameter. */
const isNamedOnly = (n: ts.Node): n is ts.Declaration => ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n);
const ALL_NAMES: ReadonlySet<Name> = new Set([ANY]);
export const isLogicalWrite = (n: ts.Node): boolean => ts.isBinaryExpression(n) && [ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken].includes(n.operatorToken.kind);
const COMPARES = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword]);
/** A name, as text to compare. */
const keyText = (k: Key): string => (typeof k === "string" ? `.${k}` : k === ANY ? "*" : k === ITEM ? "[]" : "**");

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
/** `box.ctx` of `const box = { ctx, … }`, an object written in the same function: what is put there goes where the member of the literal does. */
export const ownMember = (a: Analysis, to: ts.Expression): ts.PropertyAssignment | ts.ShorthandPropertyAssignment | undefined => {
  if (!ts.isPropertyAccessExpression(to)) return undefined;
  const on = skipOuter(to.expression);
  const init = ts.isIdentifier(on) ? a.constInit(on) : undefined;
  const o = init && skipOuter(init);
  if (!o || !ts.isObjectLiteralExpression(o) || !enclosing(o) || enclosing(o) !== enclosing(to)) return undefined;
  const same = o.properties.filter((m) => !ts.isSpreadAssignment(m) && keyOf(m.name) === to.name.text);
  const [p] = same;
  return p && same.length === 1 && (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) ? p : undefined;
};
/** What a class or a function has in it that runs with the `this` around it: `extends`, computed names, decorators. */
const outsideOf = (n: ts.Node): ts.Node[] => {
  const { name } = n as ts.MethodDeclaration;
  const own = name && ts.isComputedPropertyName(name) ? [name] : [];
  if (!ts.isClassLike(n)) return own;
  const around = (m: ts.Node): ts.Node[] => ((m as ts.PropertyDeclaration).modifiers ?? []).filter(ts.isDecorator);
  return [...(n.heritageClauses ?? []), ...around(n), ...n.members.flatMap((m) => [...(m.name && ts.isComputedPropertyName(m.name) ? [m.name] : []), ...around(m), ...(ts.isFunctionLike(m) ? m.parameters.flatMap(around) : [])])];
};
/** The `this` of a call of `f`: in it and its arrows, not in its inner functions. */
function thisIn(f: FnNode | ts.AccessorDeclaration): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node): void => {
    if (n.kind === ts.SyntaxKind.ThisKeyword) out.push(n);
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
    // (A class, or a function, has a `this` of its own but in what is evaluated around it: `extends f(this)`, `[f(this)]()`.)
    if (ts.isClassLike(n) || (ts.isFunctionLike(n) && !ts.isArrowFunction(n))) return outsideOf(n).forEach(visit);
    ts.forEachChild(n, visit);
  };
  if (!ts.isArrowFunction(f) && f.body) [...f.parameters, f.body].forEach(visit);
  return out;
}
const isAsyncFn = (f: FnNode): boolean => !!ts.getModifiers(f)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
