// Whether calls that go on by turns ask a cache for the same load (`ember migrate convex`, touches.ts `memoOf`).
//
//   function known(ctx, memo, id, long) { … const p = nameOf(ctx, id, long); memo.names.set(id, p); return p; }
//   await Promise.all([late(), known(ctx, memo, id, false)]);   // `late` waits, and then asks with `true`
//
// In Convex the one that comes to the cache first starts the load, and once synchronous it is the first that is written. That
// may be the other one. It does not show when both start the same load: when all that it goes by is in its key, or is the same
// for both. So each way from the two calls, or from the function that a list calls for each, to the load is followed, and what
// the load goes by has to end in the same thing on all of them. Accepted, and nothing else:
//
//  - a literal, and a constant of the module;
//  - a variable or a parameter from outside of the calls, given once: of a function that they are written in, of the one that
//    makes the cache or one around it (each has one of them for one cache), of the query or the mutation itself; its `ctx` too;
//  - a member of such a thing, and what operators, literals and `await` make of them;
//  - what a function of the app gives that only reads, called with such things (`await scope()`).
//
// `Date.now()` is the same only where one query or mutation has all that ask, and the cache is made in it and kept nowhere else
// (`isInOneRun`): Convex's clock stands still for that run, so nobody can tell there who asked first, and here the first that is
// written gives its time, as without a cache. Not `new Date()`, a clock of the app's own, or what a caller says the time is: these
// are what they are. Whether a member is written meanwhile is asked by who compares two calls (`clash`, touches.ts), as for
// everything else that they read.
//
// Two caches that one function asks (`once(sights.docs, id, load)`, `once(sights.nexts, id, load)`) are two where it is seen that
// they are made at two places, and that all that hold them only ask them or hand them on (`newsOf`).
import ts from "typescript";
import { inType, isAsync, isFnNode, isGiven, keyOf, LOGICAL, norm, outerOf, paramsOf, skipOuter, usesArguments, writeOf, type Analysis, type FnNode } from "./analyze.ts";
import { fnOf, isIn, type Part } from "./held.ts";
import { MOST_HANDED, WORK } from "./records.ts";
import { fnAt, has } from "./run-by.ts";
import { SetAgain } from "./set-again.ts";
import { isValue } from "./uses.ts";

/** A name that what is followed goes by, and the member of it: `reach`, `.ids`. */
interface Dep {
  d: ts.Declaration;
  path: string;
}
/** What cannot be told to be the same for all, and where it is. */
interface Odd {
  odd: ts.Node;
  /** That it is `Date.now()`: the same for all in one query or mutation, in Convex. */
  isClock?: boolean;
}
/** What an expression is, as text, with the names that it goes by. */
type Said = ReadonlyArray<string | Dep | Odd>;
const isDep = (x: string | Dep | Odd): x is Dep => typeof x !== "string" && "d" in x;
const isOdd = (x: string | Dep | Odd): x is Odd => typeof x !== "string" && "odd" in x;
/** What the load goes by: the name that it has there, and the last call that gave it. */
interface Need {
  name: string;
  said: Said;
  at: ts.Node;
}

/** One way to a load, as far as it is followed. */
interface Way {
  start: ts.Expression;
  /** What holds the cache. */
  on: Said | undefined;
  /** The last name that had it: `sights`, of `(options.sights ?? newSights()).docs`. */
  was?: Dep | undefined;
  key: readonly Part[] | undefined;
  needs: readonly Need[];
  depth: number;
  /** The variable that has the one entry: `let pending`. */
  slot?: ts.Declaration | undefined;
  /** Where the cache is made, when a call is given a new one: `level(ctx, { said: new Map() }, id)`. */
  made?: ts.Node | undefined;
  /** The names of a function that the calls are written in are those of the run that makes them, where they run it again too. */
  isHere?: boolean;
}
/** A start of a load: the key, and what holds the entry (`memo.names`), or the variable that does. */
export interface Start {
  e: ts.Expression;
  key?: ts.Expression;
  on?: ts.Expression | ts.Declaration;
}
/** What the readers of keys in held.ts have, for the names of this file. */
export interface Keys {
  partsOf(e: ts.Expression): Part[] | undefined;
  isClear(parts: readonly Part[]): boolean;
  /** How a key is made, as text: of two that are made alike and are the same, each name is. */
  shapeOf(parts: readonly Part[]): string;
  /** Whether no key made as `x` is one made as `y`. */
  isApart(x: readonly Part[], y: readonly Part[]): boolean;
  /** The names that `n` has from around it, those of the functions there that it runs too, and its ctx. */
  namesIn(n: ts.Node): ReadonlyArray<{ x: ts.Identifier; d: ts.Declaration }> | undefined;
  /** What `n` runs that gives another value each time. */
  randomIn(n: ts.Node): ts.Node | undefined;
}

const MOST_WAYS = 400;
const MOST_DEEP = 12;
/** Operators that only make a value of two. (`==` and `+` may run a `toString`; a type that has one is asked for in touches.ts.) */
const PURE = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/", "%", "&&", "||", "??"]);

/** Calls that go on by turns with others: where they are written, and all that they run. */
export interface Actor {
  at: ts.Node;
  runs: ReadonlySet<ts.Node>;
  /** That it is one run, with all in it that may ask by turns; not two calls, each with what it makes. */
  isWhole?: boolean;
  /** The call that runs them, where they are the body of a function: what it does not give is nothing there. */
  by?: ts.CallExpression;
}
/** Why what two calls get from one cache goes by who asks first, and what may be done about it. */
export interface Other {
  why: string;
  so: string;
}
/** Where a cache is asked, or filled: what holds the entry there. `slot`: the field that holds the one entry (`pending?: Promise<T>`). */
export interface Asked {
  at: ts.Node;
  on: ts.Expression | undefined;
  slot: string | undefined;
}
/**
 * Whether all that `x` runs asks a cache that is made there, on each way down to it, and that is gone when `x` ends: nobody who
 * comes later, or is beside it, finds what was kept. Of a `try`: its `catch` never meets that cache again.
 */
export function isOwn(a: Analysis, keys: Keys, asked: readonly Asked[], x: Actor): boolean {
  return new OneLoad(a, keys, x, true).isOwn(asked);
}
const one = <T,>(x: T | undefined): T[] | undefined => x && [x];
/** What the call `c` leaves out of what `f` takes, as text: two calls that leave out the same are one for `isOwn`. Undefined: nothing that is seen. */
export function leftOut(f: FnNode, c: ts.CallExpression): string | undefined {
  const all = paramsOf(f).map((_, i) => {
    if (c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return "?";
    const x = c.arguments[i] && skipOuter(c.arguments[i]!);
    if (!x || !isGiven(x)) return "";
    const names = ts.isObjectLiteralExpression(x) ? x.properties.map((p) => (!ts.isSpreadAssignment(p) && !!p.name && !ts.isComputedPropertyName(p.name) ? keyOf(p.name) : undefined)) : [undefined];
    return names.includes(undefined) ? "?" : JSON.stringify(names.toSorted());
  });
  return all.every((x) => x === "?") ? undefined : all.join();
}
/** Whether what `x` and `y` (or the items that both are) get from a cache goes by who asks first; `looks`: where it is asked for what is not loaded there. */
export function notOneLoad(a: Analysis, keys: Keys, starts: readonly Start[], looks: readonly ts.Node[], x: Actor, y: Actor): Other | undefined {
  const [one, two] = [new OneLoad(a, keys, x), new OneLoad(a, keys, y)];
  const other = (why: string): Other => ({ why, so: "Put it in the key, or give each the same" });
  const mine = one.ways(starts);
  if (typeof mine === "string") return other(mine);
  const others = x === y ? mine : two.ways(starts);
  if (typeof others === "string") return other(others);
  const look = (others.length && looks.find((n) => one.isRun(n))) || (mine.length && looks.find((n) => two.isRun(n)));
  if (look) return { why: `\`${norm(look.parent, 40)}\` (${a.where(look)}) asks whether it has been loaded, and does not load it`, so: "Load it there too, or ask when the other is done" };
  const why = one.compare(mine, others);
  return why === undefined ? undefined : other(why);
}

const hasThis = (n: ts.Node): boolean => n.kind === ts.SyntaxKind.ThisKeyword || !!ts.forEachChild(n, hasThis);
/** `.ripe` of `.palate.ripe`, after `palate`; undefined: it is not there. */
const after = (path: string, name: string): string | undefined => (path === `.${name}` || path.startsWith(`.${name}.`) ? path.slice(name.length + 1) : undefined);
/** On a path: each element of a list. (No name of a member that is an identifier.) */
const ITEM = ".[*]";
const SAME = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
const STRICT = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
/** `by.put("pt")`, `by["put"]("pt")`, `new by.Put()`, a template: the method has the object as its `this`. */
const isRun = (e: ts.Expression): boolean => {
  const x = outerOf(e);
  const p = x.parent;
  return ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === x) || (ts.isTaggedTemplateExpression(p) && p.tag === x);
};
/** A question that is still open; `isAsked`: something has gone by its answer. */
interface Open {
  isAsked: boolean;
}
type Asks<K> = Map<K, boolean | Open>;

class OneLoad {
  private readonly a: Analysis;
  private readonly keys: Keys;
  private readonly by: Actor;
  /**
   * That it does not run what a customization gives a builder: that runs before each handler. (Not where two calls are compared:
   * each may run one, and both ask a cache of the module.)
   */
  private readonly isOneRun: boolean;
  /** That it is asked of all that the app does with a cache, not of what these calls run (`newsOf`). */
  private readonly isOfApp: boolean;
  constructor(a: Analysis, keys: Keys, by: Actor, isOneRun = false, isOfApp = false) {
    this.a = a;
    this.keys = keys;
    this.by = by;
    this.isOneRun = isOneRun;
    this.isOfApp = isOfApp;
    this.steady = OneLoad.steady.get(a) ?? new Map();
    OneLoad.steady.set(a, this.steady);
  }

  private readonly yes: Array<() => void> = [];
  /**
   * The answer to a question that may come back to itself (`walk(memo, depth - 1)`, in itself): what hands on what it was given has it
   * from nobody else, so it is as all the others say. Should one of them say no, what has gone by the open one is asked again.
   */
  private once<K>(of: Asks<K>, key: K, ask: () => boolean): boolean {
    const hit = of.get(key);
    if (typeof hit === "boolean") return hit;
    if (hit) return (hit.isAsked = true);
    const open: Open = { isAsked: false };
    of.set(key, open);
    const from = this.yes.length;
    const is = ask();
    if (!is && open.isAsked) for (const forget of this.yes.splice(from)) forget();
    of.set(key, is);
    if (is) this.yes.push(() => of.delete(key));
    return is;
  }

  /** Each way on which the calls come to the load, with what it goes by there; a text: why that is not known. */
  ways(starts: readonly Start[]): Way[] | string {
    const done: Way[] = [];
    const todo: Way[] = [];
    for (const s of starts) {
      const at = skipOuter(s.e);
      if (!this.isRun(at)) continue;
      const uses = this.keys.namesIn(at);
      if (!uses) return `what \`${norm(at, 40)}\` (${this.a.where(at)}) goes by is not known`;
      const needs = uses.map(({ x }) => {
        let top: ts.Expression = x;
        while (ts.isPropertyAccessExpression(top.parent) && top.parent.expression === top && !(ts.isCallExpression(top.parent.parent) && top.parent.parent.expression === top.parent) && !this.a.references.isGetter(top.parent)) top = top.parent;
        return { name: norm(top, 40), said: this.says(top), at: top };
      });
      const on = s.on && (ts.isExpression(s.on) ? this.says(s.on) : [{ d: s.on, path: "" }]);
      todo.push({ start: s.e, on, slot: s.on && !ts.isExpression(s.on) ? s.on : undefined, key: s.key ? this.keys.partsOf(s.key) : [], needs, depth: 0 });
    }
    const seen = new Set<string>();
    while (todo.length) {
      const way = this.inKey(this.settled(todo.pop()!));
      // (A function that calls itself, and hands on what it was given.)
      const said = [way.on ?? [], way.key?.map((p) => (typeof p === "string" ? p : { d: p.d, path: p.path })) ?? ["?"], ...way.needs.map((n) => n.said), way.was ? [way.was] : []].map((x) => this.text(x)).join(" | ") + `${way.start.pos} ${!!way.isHere}`;
      if (seen.has(said)) continue;
      seen.add(said);
      const next = this.next(way);
      if (!next) done.push(way);
      else todo.push(...next);
      if (seen.size > MOST_WAYS) return "it is asked for in too many ways";
    }
    // (One that makes a cache of its own shares it with no other.)
    return this.by.isWhole ? done : done.filter((w) => {
      const made = this.maker(w);
      const f = made && fnOf(made);
      return !f || !this.isActive(f) || (f !== this.by.at && isIn(this.by.at, f));
    });
  }
  compare(mine: readonly Way[], others: readonly Way[]): string | undefined {
    const pairs = mine.flatMap((x) => others.filter((y) => this.mayMeet(x, y)).map((y) => [x, y] as const));
    // (What is known to be two things says more than what is not known.)
    for (const isKnown of [true, false])
      for (const [x, y] of pairs) {
        const why = this.differ(x, y, isKnown);
        if (why) return why;
      }
    return undefined;
  }
  /** Whether the calls run the code at `n`. */
  isRun(n: ts.Node): boolean {
    for (let p: ts.Node | undefined = n; p; p = p.parent) {
      if (p === this.by.at || this.by.runs.has(p)) return true;
      if (isFnNode(p) && p !== n) return this.isCalled(p);
    }
    return false;
  }
  private readonly called = new Map<FnNode, boolean>();
  /** Whether they run a function that is written in what they run: not one that is only made there (`{ one: …, all: … }`). */
  private isCalled(f: FnNode): boolean {
    let is = this.called.get(f);
    if (is !== undefined) return is;
    const runBy = this.isOneRun ? this.a.oneRun : this.a.twoRuns;
    const above = runBy.of(f);
    is =
      above.all ||
      [this.by.at, ...this.by.runs].some((n) => {
        const g = fnAt(n);
        if (g) return has(above, runBy.idOf(g));
        return runBy.placesIn(fnOf(n)).some((p) => isIn(p.at, n) && has(above, p.to));
      });
    this.called.set(f, is);
    return is;
  }
  /** Whether the calls run `f`. */
  private isActive(f: FnNode): boolean {
    return !!f.body && this.isRun(f.body);
  }

  // --------------------------------------------------------------------------------- a cache of their own
  // What is not listed here is from outside, or leaves.

  /** Whether more has been followed for all that ask than an app needs: it is said once, and what is asked then is not told to be theirs. */
  private isOver(at: ts.Node): boolean {
    if (++this.a.owned <= WORK) return false;
    this.a.tooFar ??= at;
    return true;
  }
  isOwn(asked: readonly Asked[]): boolean {
    const here = asked.filter((x) => this.isRun(x.at));
    return here.length > 0 && here.every((x) => !!x.on && this.isMade(x.on, "", x.slot));
  }
  private readonly making: Asks<string> = new Map();
  /** Whether what `e` is, or has at `path`, is a new cache each time that the calls come there, or nothing. */
  private isMade(e: ts.Expression, path: string, slot: string | undefined): boolean {
    const x = skipOuter(e);
    const to = (y: ts.Expression): boolean => this.isMade(y, path, slot);
    if (x.kind === ts.SyntaxKind.NullKeyword || !isGiven(x)) return true;
    if (this.isEmpty(x, path, slot)) return true;
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isBinaryExpression(x)) return [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(x.operatorToken.kind) && to(x.left) && to(x.right);
    if (ts.isPropertyAccessExpression(x)) return ts.isIdentifier(x.name) && !this.a.references.isGetter(x) && this.isMade(x.expression, `.${x.name.text}${path}`, slot);
    if (ts.isObjectLiteralExpression(x) && path) return !!this.sourcesAt(x, path)?.every((y) => this.isMade(y.e, y.path, slot));
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    const top = d && this.topOf({ d, path });
    if (!top) return false;
    // (A name of a function that has the calls in it is from before them, but one that is declared in them.)
    const f = fnOf(top.d);
    // (Or of the one function that they are the body of, of which the call that runs it gives nothing there.)
    const isLeftOut = f?.body === this.by.at && !!this.by.by && ts.isParameter(top.d) && this.isLeftOut(top.d, f, this.by.by, top.path);
    if (!f || this.isSetAgain(top.d) || !(isIn(top.d, this.by.at) || isLeftOut || (this.isActive(f) && !isIn(this.by.at, f)))) return false;
    const key = `${top.d.getSourceFile().fileName}:${top.d.pos}${top.path}`;
    return this.once(this.making, key, () => this.keeps(top.d, top.path) && (ts.isParameter(top.d) ? this.isGivenNew(top.d, f, top.path, slot) : ts.isVariableDeclaration(top.d) && !!top.d.initializer && this.isMade(top.d.initializer, top.path, slot)));
  }
  /**
   * Whether the call `c` of `f` is seen to give nothing at `path` of the parameter `d`: no argument, `undefined`, or a literal without
   * that name, and no default that has it. That its type may be `undefined` says nothing.
   */
  private isLeftOut(d: ts.ParameterDeclaration, f: FnNode, c: ts.CallExpression, path: string): boolean {
    const i = paramsOf(f).indexOf(d);
    if (i < 0 || c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return false;
    const e = c.arguments[i];
    // (The default, and the calls that it makes of itself: `isGivenNew`.)
    return !e || this.isWithout(e, path);
  }
  /** `{ limit }`, of which `.badges` is asked. */
  private isWithout(e: ts.Expression, path: string): boolean {
    const x = skipOuter(e);
    if (!isGiven(x)) return true;
    return !!path && ts.isObjectLiteralExpression(x) && x.properties.every((p) => !ts.isSpreadAssignment(p) && !!p.name && !ts.isComputedPropertyName(p.name) && ![path.split(".")[1], "__proto__"].includes(keyOf(p.name)));
  }
  /** Whether each of the calls that they make of `f` gives its parameter `d` a new one, or nothing, for which its default is one. */
  private isGivenNew(d: ts.ParameterDeclaration, f: FnNode, path: string, slot: string | undefined): boolean {
    if (d.dotDotDotToken || this.a.callers.isRegistered(f) || usesArguments(f) || f.asteriskToken || (d.initializer && !this.isMade(d.initializer, path, slot))) return false;
    const i = paramsOf(f).indexOf(d);
    return this.a.oneRun.endsOf(f).every(({ at, call }) => {
      if (!call) return false;
      if (!this.isRun(at)) return true;
      const c = outerOf(at).parent;
      if (!ts.isCallExpression(c) || c.expression !== outerOf(at) || c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return false;
      return !c.arguments[i] || this.isMade(c.arguments[i]!, path, slot);
    });
  }
  /**
   * Whether `e` makes one with nothing in it: `new Map()`, `{}`, or a function that returns one written there. (Not `{ ...memo }`,
   * `new Map(memo)`.) `isWaited`: what an `async` one returns is waited for, `await requireDesk(ctx)`.
   */
  private isEmpty(e: ts.Expression, path: string, slot: string | undefined, depth = 0, isWaited = false): boolean {
    const x = skipOuter(e);
    if (ts.isAwaitExpression(x)) return this.isEmpty(x.expression, path, slot, depth, true);
    if (x.kind === ts.SyntaxKind.NullKeyword || !isGiven(x)) return true;
    if (ts.isCallExpression(x)) {
      const f = depth < 4 ? this.a.functionOf(x.expression) : undefined;
      const all = f && !f.asteriskToken && (isWaited || !isAsync(f)) ? this.a.returnsOf(f) : [];
      return all.length > 0 && all.every((r) => !!r && this.isEmpty(r, path, slot, depth + 1, isWaited));
    }
    if (path) {
      const at = ts.isObjectLiteralExpression(x) ? this.memberAt(x, path) : undefined;
      return at === null || (!!at && this.isEmpty(at.e, at.path, slot, depth));
    }
    if (ts.isNewExpression(x)) return !x.arguments?.length && ts.isIdentifier(x.expression) && /^(Weak)?Map$/.test(x.expression.text) && this.a.isGlobal(x.expression);
    if (!ts.isObjectLiteralExpression(x)) return false;
    return x.properties.every((p) => {
      const name = !ts.isSpreadAssignment(p) && !ts.isComputedPropertyName(p.name) ? keyOf(p.name) : undefined;
      if (slot === undefined || name === undefined || name === "__proto__") return false;
      return name !== slot || (ts.isPropertyAssignment(p) && (p.initializer.kind === ts.SyntaxKind.NullKeyword || !isGiven(p.initializer)));
    });
  }

  /** What the first name of `path` has in a literal, and the rest of the path; null: it has none of that name. Undefined: not told. */
  private memberAt(x: ts.ObjectLiteralExpression, path: string): { e: ts.Expression; path: string } | null | undefined {
    const [name, ...rest] = path.split(".").slice(1);
    let p: ts.ObjectLiteralElementLike | undefined;
    for (const q of x.properties.toReversed()) {
      if (!(ts.isSpreadAssignment(q) || !q.name || ts.isComputedPropertyName(q.name) || [name, "__proto__"].includes(keyOf(q.name)))) continue;
      p = q;
      if (!ts.isSpreadAssignment(q)) break;
      // (`{ ...baseOf(), links: new Map() }`, of a function that gives a literal: that one has the name, or what is before it may.)
      const of = this.givenBy(q.expression).map((r) => r && this.memberAt(r, path));
      if (!of.length || of.includes(undefined)) return undefined;
      if (of.every((r) => r !== null)) return { e: q.expression, path };
      if (of.some((r) => r !== null)) return undefined;
      p = undefined;
    }
    if (!p) return null;
    if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) || ts.isComputedPropertyName(p.name) || keyOf(p.name) !== name) return undefined;
    return { e: ts.isPropertyAssignment(p) ? p.initializer : p.name, path: rest.map((y) => `.${y}`).join("") };
  }

  /**
   * All that a literal may have at `path`: under the name, or by a spread that comes after it, `{ ...given, label }`. None: it has nothing
   * there. Undefined: not told.
   */
  private sourcesAt(x: ts.ObjectLiteralExpression, path: string): Array<{ e: ts.Expression; path: string }> | undefined {
    const [name, ...rest] = path.split(".").slice(1);
    const out: Array<{ e: ts.Expression; path: string }> = [];
    for (const p of x.properties.toReversed()) {
      if (ts.isSpreadAssignment(p)) {
        out.push({ e: p.expression, path });
        continue;
      }
      const key = p.name && !ts.isComputedPropertyName(p.name) ? keyOf(p.name) : undefined;
      if (key === undefined || key === "__proto__") return undefined;
      if (key !== name) continue;
      if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) return undefined;
      return [...out, { e: ts.isPropertyAssignment(p) ? p.initializer : p.name, path: rest.map((y) => `.${y}`).join("") }];
    }
    return out;
  }

  /** The literals that a call of a function of the app gives, or that are written there (`barrel ? { barrel } : {}`); null: nothing, `undefined`: something else. */
  private givenBy(e: ts.Expression): Array<ts.ObjectLiteralExpression | null | undefined> {
    const x = skipOuter(e);
    const one = (y: ts.Expression): Array<ts.ObjectLiteralExpression | null | undefined> => {
      const all = this.givenBy(y);
      return all.length ? all : [undefined];
    };
    if (x.kind === ts.SyntaxKind.NullKeyword || !isGiven(x)) return [null];
    if (ts.isObjectLiteralExpression(x)) return [x];
    if (ts.isConditionalExpression(x)) return [...one(x.whenTrue), ...one(x.whenFalse)];
    const f = ts.isCallExpression(x) ? this.a.functionOf(x.expression) : undefined;
    if (!f || f.asteriskToken || isAsync(f) || this.a.callers.isRegistered(f)) return [];
    return this.a.returnsOf(f).map((r) => {
      const y = r && skipOuter(r);
      return y && ts.isObjectLiteralExpression(y) ? y : undefined;
    });
  }

  private readonly kept: Asks<string> = new Map();
  /** Whether what the variable or the parameter `d` has at `path` stays in the call: it is asked there, or handed to a function that keeps it so. */
  private keeps(d: ts.Declaration, path: string): boolean {
    if (this.isOver(d)) return false;
    const { name } = d as ts.NamedDeclaration;
    if (name && ts.isObjectBindingPattern(name)) return this.keepsIn(name, path);
    const key = `${d.getSourceFile().fileName}:${d.pos}${path}`;
    const home = fnOf(d);
    return this.once(this.kept, key, () => !!name && ts.isIdentifier(name) && !!home && !this.a.references.exposed(d) && this.a.references.of(d).every((r) => inType(r) || (this.isBeside(r, path) && this.stays(r, path)) || ((this.isHeld(r, home) || (this.isLent(r, home) && (this.isOfApp || this.isOfRun(r, home)))) && this.stays(r, path))));
  }
  /** `{ memo, at }`: the names that a pattern gives to what is at `path`. */
  private keepsIn(name: ts.BindingName, path: string): boolean {
    if (!path || !ts.isObjectBindingPattern(name)) return false;
    return name.elements.every((el) => {
      const key = el.dotDotDotToken ? undefined : keyOf(el.propertyName ?? el.name);
      if (key === undefined) return false;
      if (path !== `.${key}` && !path.startsWith(`.${key}.`)) return true;
      const rest = path.slice(key.length + 1);
      return ts.isIdentifier(el.name) ? this.keeps(el, rest) : this.keepsIn(el.name, rest);
    });
  }
  /**
   * Whether each function around `n`, in `home`, is only called in `home`, or by a function of the app that is given it there and
   * only calls it itself (`once(memo.names, id, async () => …)`): what it has from `home` goes nowhere with it.
   */
  private isHeld(n: ts.Node, home: FnNode, seen = new Set<FnNode>()): boolean {
    for (let g = fnOf(n); g && g !== home; g = fnOf(g)) {
      if (seen.has(g)) continue;
      seen.add(g);
      if (!isIn(g, home) || !this.a.callers.records.ends(g).every((e) => {
        const at = isIn(e.at, home) ? e.at : e.by;
        return e.call && !!at && isIn(at, home) && this.isHeld(at, home, seen);
      })) return false;
    }
    return true;
  }
  /**
   * Whether each function around `n`, in `home`, is only called while the calls run, though `home` gives it back: a factory's
   * `return { isFree: async (id) => …, nameOf }`, whose object each caller keeps to itself, up to the function that is asked for. What
   * is listed in `isLet` leaves the object where it is, or hands it to one that does; anything else may keep it.
   */
  private isLent(n: ts.Node, home: FnNode): boolean {
    if (!this.isOneRun) return false;
    for (let g = fnOf(n); g && g !== home; g = fnOf(g)) if (!isIn(g, home) || !this.isLentFn(g)) return false;
    return true;
  }
  private isLentFn(g: FnNode): boolean {
    if (g.asteriskToken || this.a.callers.isRegistered(g)) return false;
    if (ts.isFunctionDeclaration(g)) return !!g.name && this.isLetName(g, g.name, "");
    // (`{ async isFree(id) { … } }`)
    if (ts.isMethodDeclaration(g)) return ts.isObjectLiteralExpression(g.parent) && this.isLetIn(g.parent, keyOf(g.name), "");
    return (ts.isArrowFunction(g) || ts.isFunctionExpression(g)) && this.isLet(g, "");
  }
  /** Of each use of a name that has such a function at `path`. */
  private isLetName(d: ts.Declaration, name: ts.BindingName | undefined, path: string): boolean {
    if (!name) return false;
    if (!ts.isIdentifier(name))
      return (
        !!path &&
        ts.isObjectBindingPattern(name) &&
        name.elements.every((el) => {
          if (el.dotDotDotToken) return this.isLetName(el, el.name, path);
          const key = keyOf(el.propertyName ?? el.name);
          const rest = key === undefined ? undefined : after(path, key);
          return key !== undefined && (rest === undefined || (!el.initializer && this.isLetName(el, el.name, rest)));
        })
      );
    const home = fnOf(d);
    return !!home && !this.a.references.exposed(d) && this.a.references.of(d).every((r) => inType(r) || this.isBeside(r, path) || ((this.isHeld(r, home) || this.isLent(r, home)) && this.isLet(r, path)));
  }
  private readonly lent = new Map<ts.Node, Asks<string>>();
  /**
   * Whether the function that `e` has at `path` goes no further than the calls that are asked for: a call, a constant, a member, an
   * argument of a function that lets it no further, and what one of these gives back to a caller. What is done with another member
   * (`given.barrel`, of `{ barrel, palate }`) lets nothing out: whatever has the function was followed there from where it is written.
   */
  private isLet(e: ts.Node, path: string): boolean {
    const x = outerOf(e);
    let of = this.lent.get(x);
    if (!of) this.lent.set(x, (of = new Map()));
    return this.once(of, path, () => {
      // (A cast says that it is a text, or anything.)
      const t = this.a.checker.getTypeAtLocation(x);
      return !isValue(t) && !(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && this.isLetAt(x, path);
    });
  }
  /** Of the literal `x`, which has it at `name`. */
  private isLetIn(x: ts.ObjectLiteralExpression, name: string | undefined, path: string): boolean {
    return name !== undefined && this.isWithoutThis(x) && this.isLet(x, `.${name}${path}`);
  }
  /** `given.barrel`, of what has a function or a cache at `.palate`: wherever that is asked, in a closure too, it has nothing of it. */
  private isBeside(e: ts.Node, path: string): boolean {
    const x = outerOf(e);
    const p = x.parent;
    return !!path && ts.isPropertyAccessExpression(p) && p.expression === x && this.isMember(p) && after(path, p.name.text) === undefined;
  }
  /** A field of an object of the app's own, or a method that does not speak of `this`. */
  private isMember(p: ts.PropertyAccessExpression): boolean {
    return this.isPlainObject(p.expression) && ts.isIdentifier(p.name) && !this.a.references.isGetter(p) && this.a.inProjectDecl(p.name);
  }
  private isLetAt(x: ts.Node, path: string): boolean {
    if (this.isOver(x)) return false;
    const p = x.parent;
    if (ts.isExpressionStatement(p) || ts.isIfStatement(p) || ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p)) return true;
    if (ts.isAwaitExpression(p)) return this.isLet(p, path);
    if (this.isBeside(x, path)) return true;
    if (path.startsWith(ITEM) && !ts.isVariableDeclaration(p)) return this.isLetEach(x, path);
    if (ts.isPropertyAccessExpression(p) && p.expression === x) {
      const rest = this.isMember(p) ? after(path, p.name.text) : undefined;
      return rest !== undefined && this.isLet(p, rest);
    }
    if (ts.isPropertyAssignment(p) && p.initializer === x) return this.isLetIn(p.parent, keyOf(p.name), path);
    if (ts.isShorthandPropertyAssignment(p)) return this.isLetIn(p.parent, p.name.text, path);
    // (`{ ...given, mark }`: under the same name, or that one has another now.)
    if (ts.isSpreadAssignment(p)) return !!path && this.isPlainObject(x) && this.isWithoutThis(p.parent) && this.isLet(p.parent, path);
    if (ts.isConditionalExpression(p)) return p.condition === x || this.isLet(p, path);
    // (`isOpen && rows.length > 1`: a function, or an object that has one, is not what that gives.)
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && p.left === x) return true;
    if (ts.isBinaryExpression(p)) return SAME.has(p.operatorToken.kind) || ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(p.operatorToken.kind) && this.isLet(p, path));
    if (ts.isVariableDeclaration(p) && p.initializer === x) return ts.isVariableDeclarationList(p.parent) && !!(p.parent.flags & ts.NodeFlags.Const) && this.isLetName(p, p.name, path);
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) {
      const f = fnOf(x);
      if (!f?.body || (!this.isOfApp && f.body === this.by.at) || f.asteriskToken || this.a.callers.isRegistered(f)) return false;
      return this.a.oneRun.endsOf(f).every(({ at, call }) => {
        if (call && !this.isOfApp && !this.isRun(at)) return true;
        const c = outerOf(at).parent;
        if (!call || !ts.isCallExpression(c)) return false;
        return c.expression === outerOf(at) ? this.isLet(c, path) : !!path && c.arguments[0] === outerOf(at) && this.isMapped(c) && this.isLet(c, `${ITEM}${path}`);
      });
    }
    if (!ts.isCallExpression(p)) return false;
    if (p.expression === x) return true;
    // (`ids.map(isFree)`: a list calls it for each, there and then, and keeps nothing of it.)
    if (!path && p.arguments[0] === x && this.isMapped(p)) return true;
    // (`await stream(…).filterWith(isFree).take(3)`)
    if (!path && this.a.checker.getTypeAtLocation(x).getCallSignatures().length && this.a.handedOut.to(x)?.isDone) return true;
    const i = p.arguments.indexOf(x as ts.Expression);
    const fns = i < 0 || p.arguments.slice(0, i).some(ts.isSpreadElement) ? undefined : (this.a.callers.records.calledAt(p.expression) ?? one(this.a.ofPackage(p.expression)));
    return !!fns?.length && fns.every((f) => {
      const d = paramsOf(f)[i];
      if (usesArguments(f) || paramsOf(f).slice(0, i + 1).some((q) => q.dotDotDotToken)) return false;
      return !d || this.isLetName(d, d.name, path);
    });
  }
  /**
   * Of a list whose elements have it: `const ready = await Promise.all(rows.map(async (row) => ({ row, how: { palate } })))`, of which
   * only the length is asked, or each is given to a function that is written there, `ready.map((x) => tasteOf(ctx, x.how))`.
   */
  private isLetEach(x: ts.Node, path: string): boolean {
    const p = x.parent;
    if (ts.isCallExpression(p)) return p.arguments[0] === x && this.a.callers.records.isAll(p) && this.isLet(p, path);
    if (!ts.isPropertyAccessExpression(p) || p.expression !== x) return false;
    if (p.name.text === "length") return !this.a.inProjectDecl(p.name as ts.Identifier);
    const c = outerOf(p).parent;
    const f = ts.isCallExpression(c) && c.expression === outerOf(p) && this.isMapped(c) ? skipOuter(c.arguments[0]!) : undefined;
    if (!f || !isFnNode(f) || f.asteriskToken || usesArguments(f) || paramsOf(f).length > 2 || paramsOf(f).some((q) => q.dotDotDotToken)) return false;
    const d = paramsOf(f)[0];
    return !d || this.isLetName(d, d.name, path.slice(ITEM.length));
  }
  /** Whether no method of a literal speaks of the literal as `this`: `{ ripe, self() { return this; } }` lets it out by another member. */
  private isWithoutThis(x: ts.ObjectLiteralExpression): boolean {
    const is = (f: ts.Node | undefined): boolean => !f || ts.isArrowFunction(f) || !hasThis(f);
    return x.properties.every((q) => {
      if (ts.isSpreadAssignment(q)) return this.isPlainObject(q.expression);
      if (ts.isPropertyAssignment(q)) return is(isFnNode(skipOuter(q.initializer)) ? skipOuter(q.initializer) : this.a.functionOf(q.initializer));
      return is(ts.isShorthandPropertyAssignment(q) ? this.a.functionOf(q.name) : q);
    });
  }
  private readonly here: Asks<string> = new Map();
  /**
   * Whether what `n` finds in `home` is of a run of `home` that the calls make: that they run `home` too says nothing of a closure that
   * they are given (`opts.shed ?? shedOf(ctx)`). Each function around `n` is asked for as a member of what they have made themselves.
   */
  private isOfRun(n: ts.Node, home: FnNode): boolean {
    for (let g = fnOf(n); g && g !== home; g = fnOf(g)) if (!isIn(g, home) || !this.isHere(g, home)) return false;
    return true;
  }
  private isHere(g: FnNode, home: FnNode): boolean {
    return this.once(this.here, `${g.getSourceFile().fileName}:${g.pos} ${home.pos}`, () => this.a.oneRun.endsOf(g).every(({ at }) => !this.isRun(at) || (isIn(at, home) ? this.isOfRun(at, home) : ts.isExpression(at) && this.isBorn(at, "", home))));
  }
  /** Whether what `e` has at `path` is made in the calls by `home`, or by a function written there, or is nothing. (Nobody puts another one there: `isLet`.) */
  private isBorn(e: ts.Expression, path: string, home: FnNode, depth = 0): boolean {
    const x = skipOuter(e);
    let of = this.born.get(x);
    if (!of) this.born.set(x, (of = new Map()));
    const key = `${home.pos}:${home.getSourceFile().fileName}${path}`;
    return this.once(of, key, () => !this.isOver(x) && this.isBornAt(x, path, home, depth));
  }
  private readonly born = new Map<ts.Node, Asks<string>>();
  private isBornAt(x: ts.Expression, path: string, home: FnNode, depth: number): boolean {
    if (depth > MOST_HANDED) return false;
    const to = (y: ts.Expression, at = path): boolean => this.isBorn(y, at, home, depth + 1);
    if (x.kind === ts.SyntaxKind.NullKeyword || !isGiven(x)) return true;
    if (isFnNode(x)) return !path;
    if (ts.isAwaitExpression(x)) return to(x.expression);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isBinaryExpression(x)) return [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(x.operatorToken.kind) && to(x.left) && to(x.right);
    if (ts.isPropertyAccessExpression(x)) return ts.isIdentifier(x.name) && !this.a.references.isGetter(x) && to(x.expression, `.${x.name.text}${path}`);
    if (ts.isObjectLiteralExpression(x)) return !!path && !!this.sourcesAt(x, path)?.every((y) => to(y.e, y.path));
    if (ts.isCallExpression(x) && path.startsWith(ITEM)) {
      if (this.a.callers.records.isAll(x)) return to(x.arguments[0]!);
      const f = this.isMapped(x) ? skipOuter(x.arguments[0]!) : undefined;
      const all = f && isFnNode(f) && !f.asteriskToken ? this.a.returnsOf(f) : [];
      return all.length > 0 && all.every((y) => !!y && to(y, path.slice(ITEM.length)));
    }
    if (ts.isCallExpression(x)) {
      const f = this.a.functionOf(x.expression);
      const all = f && !f.asteriskToken && !this.a.callers.isRegistered(f) ? this.a.returnsOf(f) : [];
      return all.length > 0 && all.every((y) => !!y && (f === home ? this.isOf(y, path, home) : to(y)));
    }
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    const top = d && this.topOf({ d, path });
    const f = top && fnOf(top.d);
    if (!f || !(isIn(x, f) && this.isOfRun(x, f))) return false;
    if (ts.isFunctionDeclaration(top.d)) return !top.path && this.isRun(top.d);
    if (this.isSetAgain(top.d)) return false;
    if (!ts.isParameter(top.d)) return this.isRun(top.d) && ts.isVariableDeclaration(top.d) && !!top.d.initializer && to(top.d.initializer, top.path);
    const { d: of, path: at } = top as { d: ts.ParameterDeclaration; path: string };
    if (of.dotDotDotToken || this.a.callers.isRegistered(f) || usesArguments(f) || f.asteriskToken || (of.initializer && !to(of.initializer, at))) return false;
    // (Who runs `f` as what these calls are the body of; else each of the calls that they make of it.)
    if (f.body === this.by.at ? !this.by.by || !this.isLeftOut(of, f, this.by.by, at) : !this.isActive(f)) return false;
    const i = paramsOf(f).indexOf(of);
    const ends = this.a.oneRun.endsOf(f);
    // (Who calls it but itself? A callback is where it is written.)
    if (f.body !== this.by.at && ends.every((y) => (y.at !== f && isIn(y.at, f)) || !this.isRun(y.at))) return false;
    return ends.every((y) => {
      if (!this.isRun(y.at)) return true;
      const c = outerOf(y.at).parent;
      // (`ready.map((x) => …)`: each of the list.)
      if (y.call && !i && ts.isCallExpression(c) && c.arguments[0] === outerOf(y.at) && this.isMapped(c)) return to((skipOuter(c.expression) as ts.PropertyAccessExpression).expression, `${ITEM}${at}`);
      if (!y.call || !ts.isCallExpression(c) || c.expression !== outerOf(y.at) || c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return false;
      return !c.arguments[i] || to(c.arguments[i]!, at);
    });
  }
  /** Whether what `home` gives back as `e` has at `path` a function that is written in `home`. */
  private isOf(e: ts.Expression, path: string, home: FnNode, depth = 0): boolean {
    const x = skipOuter(e);
    if (depth > MOST_DEEP) return false;
    if (isFnNode(x)) return !path && isIn(x, home);
    if (ts.isObjectLiteralExpression(x) && path) {
      const own = x.properties.findLast((q) => ts.isMethodDeclaration(q) && `.${keyOf(q.name)}` === path);
      if (own && x.properties.every((q) => q === own || (!ts.isSpreadAssignment(q) && !!q.name && !ts.isComputedPropertyName(q.name) && `.${keyOf(q.name)}` !== path))) return true;
      const at = this.memberAt(x, path);
      return !!at && this.isOf(at.e, at.path, home, depth + 1);
    }
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (!d || !isIn(d, home)) return false;
    if (ts.isFunctionDeclaration(d)) return !path;
    return ts.isVariableDeclaration(d) && !this.isSetAgain(d) && !!d.initializer && this.isOf(d.initializer, path, home, depth + 1);
  }
  private isMapped(c: ts.CallExpression): boolean {
    const to = skipOuter(c.expression);
    if (!ts.isPropertyAccessExpression(to) || to.name.text !== "map" || c.arguments.length !== 1 || this.a.inProjectDecl(to.name as ts.Identifier)) return false;
    const { checker } = this.a;
    const t = checker.getTypeAtLocation(to.expression);
    return (t.isUnion() ? t.types : [t]).every((y) => checker.isArrayType(y) || checker.isTupleType(y));
  }
  /** An object of the app's own that is no function (`isFree.bind(null)` gives another one), and whose methods do not speak of it as `this`. */
  private isPlainObject(e: ts.Node): boolean {
    const t = this.a.checker.getTypeAtLocation(e);
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) || t.getCallSignatures().length) return false;
    return t.getProperties().every((s) => (s.declarations ?? []).every((d) => !hasThis(d)));
  }

  /** Whether the value of `e`, which has the cache at `path`, stays there too. */
  private stays(e: ts.Node, path: string): boolean {
    const x = outerOf(e);
    const p = x.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === x) {
      const name = `.${p.name.text}`;
      const isCalled = ts.isCallExpression(outerOf(p).parent) && (outerOf(p).parent as ts.CallExpression).expression === outerOf(p);
      // (`memo.names.get(id)`, `memo.pending ??= …`: an entry. A method of the app's has the object as its `this`.)
      if (!path) return !isCalled || !this.a.inProjectDecl(p.name as ts.Identifier);
      if (path === name || path.startsWith(`${name}.`)) return !isCalled && this.stays(p, path.slice(name.length));
      return !isCalled;
    }
    if (ts.isElementAccessExpression(p) && p.expression === x) return !path;
    if (ts.isVariableDeclaration(p) && p.initializer === x) return ts.isVariableDeclarationList(p.parent) && !!(p.parent.flags & ts.NodeFlags.Const) && this.keeps(p, path);
    if (ts.isParameter(p) && p.initializer === x) return this.keeps(p, path);
    if (ts.isIfStatement(p) || ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p)) return true;
    if (ts.isConditionalExpression(p)) return p.condition === x || this.stays(p, path);
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if ([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(op)) return true;
      return [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(op) && this.stays(p, path);
    }
    if (ts.isShorthandPropertyAssignment(p)) return this.stays(p.parent, `.${p.name.text}${path}`);
    if (ts.isPropertyAssignment(p) && p.initializer === x) {
      const name = keyOf(p.name);
      return name !== undefined && this.stays(p.parent, `.${name}${path}`);
    }
    // (Of the object that has it. Of the cache itself, it takes what is in it.)
    if (ts.isSpreadAssignment(p)) return !!path && this.stays(p.parent, path);
    if (!ts.isCallExpression(p) || p.expression === x) return false;
    const i = p.arguments.indexOf(x as ts.Expression);
    const fns = i < 0 || p.arguments.slice(0, i).some(ts.isSpreadElement) ? undefined : this.a.callers.records.calledAt(p.expression);
    return !!fns?.every((f) => {
      const d = paramsOf(f)[i];
      if (usesArguments(f) || paramsOf(f).slice(0, i + 1).some((q) => q.dotDotDotToken)) return false;
      return !d || (ts.isIdentifier(d.name) ? this.keeps(d, path) : this.keepsIn(d.name, path));
    });
  }

  /** (Whoever asks: it goes by the app alone.) */
  private static readonly steady = new WeakMap<Analysis, Asks<string>>();
  private readonly steady: Asks<string>;
  /**
   * Whether what `d` has at `path` is what it was made with: whoever has it reads it, or hands it to a function that does, and nothing
   * else in the app sets a member of that name on what may be the same object: a setter of its own, by `this`.
   */
  private isSteady(d: ts.Declaration, path: string): boolean {
    if (!path) return true;
    if (this.isOver(d)) return false;
    const { name } = d as ts.NamedDeclaration;
    if (name && ts.isObjectBindingPattern(name))
      return name.elements.every((el) => {
        const key = el.dotDotDotToken ? undefined : keyOf(el.propertyName ?? el.name);
        const rest = key === undefined ? undefined : after(path, key);
        // (`...rest` is another object, of the same members.)
        return el.dotDotDotToken ? !path.slice(1).includes(".") || this.isSteady(el, path) : key !== undefined && (rest === undefined || this.isSteady(el, rest));
      });
    const key = `${d.getSourceFile().fileName}:${d.pos}${path}`;
    return this.once(this.steady, key, () => !!name && ts.isIdentifier(name) && !SetAgain.of(this.a).may(d, path, this.isOwnMade(d)) && !this.a.references.exposed(d) && this.a.references.of(d).every((r) => inType(r) || this.isRead(r, path)));
  }
  /** Whether no name that is not followed has what `d` has: a parameter, whose calls are followed, or a constant that it was made for, or read. */
  private isOwnMade(d: ts.Declaration): boolean {
    if (ts.isParameter(d)) return true;
    if (!ts.isVariableDeclaration(d) || !d.initializer || this.isSetAgain(d)) return false;
    const made = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      if (x.kind === ts.SyntaxKind.NullKeyword || !isGiven(x)) return true;
      if (ts.isAwaitExpression(x)) return made(x.expression);
      if (ts.isConditionalExpression(x)) return made(x.whenTrue) && made(x.whenFalse);
      if (ts.isBinaryExpression(x)) return LOGICAL.has(x.operatorToken.kind) && made(x.left) && made(x.right);
      return SetAgain.of(this.a).isNew(x);
    };
    return made(d.initializer);
  }
  /** Of one use of it. What is not listed may set it. */
  private isRead(e: ts.Node, path: string): boolean {
    const x = outerOf(e);
    const p = x.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === x) {
      const rest = after(path, p.name.text);
      if (isRun(p) && !this.a.ctxPath(x as ts.Expression)) return false;
      return rest === undefined || (writeOf(p) === undefined && !ts.isDeleteExpression(outerOf(p).parent) && (!rest || this.isRead(p, rest)));
    }
    if (ts.isElementAccessExpression(p) && p.expression === x) return writeOf(p) === undefined && !isRun(p) && !ts.isDeleteExpression(outerOf(p).parent) && !path.slice(1).includes(".");
    if (ts.isVariableDeclaration(p) && p.initializer === x) return ts.isVariableDeclarationList(p.parent) && !!(p.parent.flags & ts.NodeFlags.Const) && this.isSteady(p, path);
    if (ts.isParameter(p) && p.initializer === x) return this.isSteady(p, path);
    if (ts.isIfStatement(p) || (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) || ts.isTypeOfExpression(p)) return true;
    if (ts.isConditionalExpression(p)) return p.condition === x || this.isRead(p, path);
    // (`by == "l"` may make a text of it.)
    if (ts.isBinaryExpression(p)) return (SAME.has(p.operatorToken.kind) && (STRICT.has(p.operatorToken.kind) || [p.left, p.right].some((y) => y.kind === ts.SyntaxKind.NullKeyword || !isGiven(y)))) || (LOGICAL.has(p.operatorToken.kind) && this.isRead(p, path));
    if (ts.isShorthandPropertyAssignment(p)) return this.isRead(p.parent, `.${p.name.text}${path}`);
    if (ts.isPropertyAssignment(p) && p.initializer === x) {
      const name = keyOf(p.name);
      return name !== undefined && this.isRead(p.parent, `.${name}${path}`);
    }
    if (ts.isSpreadAssignment(p)) return !path.slice(1).includes(".") || this.isRead(p.parent, path);
    if (!ts.isCallExpression(p) || p.expression === x) return false;
    const i = p.arguments.indexOf(x as ts.Expression);
    const fns = i < 0 || p.arguments.slice(0, i).some(ts.isSpreadElement) ? undefined : this.a.callers.records.calledAt(p.expression);
    return !!fns?.every((f) => !usesArguments(f) && !paramsOf(f).slice(0, i + 1).some((q) => q.dotDotDotToken) && (!paramsOf(f)[i] || this.isSteady(paramsOf(f)[i]!, path)));
  }

  /** Whether two ways may come to one entry. */
  private mayMeet(x: Way, y: Way): boolean {
    const [f, g] = [this.maker(x), this.maker(y)];
    if (f && g && f !== g) return false;
    // (Two queries: no run has both.)
    const [q, r] = [this.runOf(x), this.runOf(y)];
    if (q && r && q !== r) return false;
    // (`once(sights.docs, id, …)` and `once(sights.nexts, id, …)`: two maps, one function that asks them.)
    const [m, n] = [this.mapsOf(x), this.mapsOf(y)];
    if (m && n && ![...m].some((z) => n.has(z))) return false;
    return !x.key || !y.key || x === y || !this.keys.isApart(x.key, y.key);
  }
  private nameOf(way: Way): Dep | undefined {
    const [x, ...more] = way.on ?? [];
    return x && !more.length && isDep(x) ? x : way.was;
  }
  private mapsOf(way: Way): ReadonlySet<ts.Node> | undefined {
    const x = this.nameOf(way);
    return x && (this.app ??= new OneLoad(this.a, this.keys, this.by, true, true)).newsOf(x);
  }
  private app: OneLoad | undefined;
  private readonly news = new Map<string, ReadonlySet<ts.Node> | undefined>();
  /**
   * Where what a name has at a path is made: each `new Map()`, or literal, that it may be. All that hold it on the way only ask it,
   * or hand it on (`keeps`), so nothing else is ever put there, and what is made at two places is two things. Undefined: not told.
   */
  private newsOf(from: Dep): ReadonlySet<ts.Node> | undefined {
    const keyOfDep = ({ d, path }: Dep) => `${d.getSourceFile().fileName}:${d.pos}${path}`;
    const key = keyOfDep(from);
    if (this.news.has(key)) return this.news.get(key);
    const seen = new Set<string>();
    const out = new Set<ts.Node>();
    const names: Dep[] = [from];
    const go = (): boolean => {
      for (let x = names.pop(); x; x = names.pop()) {
        const top = this.topOf(x);
        const f = top && fnOf(top.d);
        if (!f || this.isSetAgain(top.d)) return false;
        // (`walk(sights, depth - 1)`, in itself.)
        if (seen.has(keyOfDep(top))) continue;
        seen.add(keyOfDep(top));
        const all = !this.keeps(top.d, top.path) ? undefined : ts.isParameter(top.d) ? this.givenTo(top.d, f) : ts.isVariableDeclaration(top.d) && top.d.initializer ? [top.d.initializer] : undefined;
        if (!all?.every((e) => this.newsAt(e, top.path, out, names))) return false;
      }
      return true;
    };
    const is = go() ? out : undefined;
    this.news.set(key, is);
    return is;
  }
  /** All that a parameter may be: what each call gives, and its default. */
  private givenTo(d: ts.ParameterDeclaration, f: FnNode): ts.Expression[] | undefined {
    if (d.dotDotDotToken || this.a.callers.isRegistered(f) || usesArguments(f) || f.asteriskToken) return undefined;
    const i = paramsOf(f).indexOf(d);
    const out = d.initializer ? [d.initializer] : [];
    for (const { at, call } of this.a.oneRun.endsOf(f)) {
      const c = outerOf(at).parent;
      if (!call || !ts.isCallExpression(c) || c.expression !== outerOf(at) || c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return undefined;
      if (c.arguments[i]) out.push(c.arguments[i]!);
    }
    return out;
  }
  /** Puts what `e` makes at `path` in `out`, and the names that it may be in `names`; false: it may be something else. */
  private newsAt(e: ts.Expression, path: string, out: Set<ts.Node>, names: Dep[], depth = 0): boolean {
    const x = skipOuter(e);
    const to = (y: ts.Expression, at = path): boolean => this.newsAt(y, at, out, names, depth + 1);
    if (depth > 8) return false;
    if (x.kind === ts.SyntaxKind.NullKeyword || !isGiven(x)) return true;
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isBinaryExpression(x)) return [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(x.operatorToken.kind) && to(x.left) && to(x.right);
    if (ts.isPropertyAccessExpression(x)) return ts.isIdentifier(x.name) && !this.a.references.isGetter(x) && to(x.expression, `.${x.name.text}${path}`);
    if (ts.isCallExpression(x)) {
      const f = this.a.functionOf(x.expression);
      const given = f && !f.asteriskToken && !isAsync(f) ? this.a.returnsOf(f) : [];
      return given.length > 0 && given.every((r) => !!r && to(r));
    }
    if (ts.isObjectLiteralExpression(x) && path) return !!this.sourcesAt(x, path)?.every((y) => to(y.e, y.path));
    if (ts.isObjectLiteralExpression(x) || (ts.isNewExpression(x) && !path && this.isEmpty(x, "", undefined))) return !!out.add(x);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return !!d && names.push({ d, path }) > 0;
  }
  /** The query or the mutation whose names a way ends in. */
  private runOf(way: Way): FnNode | undefined {
    for (const x of [...(way.on ?? []), ...way.needs.flatMap((n) => n.said)]) {
      const f = isDep(x) ? fnOf(x.d) : undefined;
      if (f && this.isRoot(f)) return f;
    }
    return undefined;
  }
  private isRoot(f: FnNode): boolean {
    return this.a.callers.isRegistered(f) && !this.a.oneRun.endsOf(f).some((e) => e.call);
  }
  private differ(x: Way, y: Way, isKnown: boolean): string | undefined {
    const place = (n: Need): string => {
      const at = n.said.find(isOdd)?.odd ?? n.at;
      return `\`${norm(at, 40)}\` (${this.a.where(at)})`;
    };
    for (const [i, n] of x.needs.entries()) {
      const m = y.needs[i];
      if (!m || x.needs.length !== y.needs.length) return `two loads may have one key: \`${norm(x.start, 40)}\` (${this.a.where(x.start)}) and \`${norm(y.start, 40)}\` (${this.a.where(y.start)})`;
      if (isKnown && this.text(n.said) !== this.text(m.said)) return `\`${n.name}\` is not in its key, and is not the same for all who ask: ${place(n)} and ${place(m)}`;
      const odd = isKnown ? undefined : [[n, x] as const, [m, y] as const].find(([z, way]) => z.said.some((s) => (isOdd(s) && !(s.isClock && this.isInOneRun(way))) || (isDep(s) && !this.isOnce(s, way))));
      if (odd) return `\`${n.name}\` is not in its key, and is not known to be the same for all who ask: ${place(odd[0])}`;
    }
    return undefined;
  }
  private text(said: Said): string {
    return said.map((x) => (isDep(x) ? `<${this.a.where(x.d)} ${x.d.pos}${x.path}>` : isOdd(x) ? (x.isClock ? "now" : "?") : x)).join(" ");
  }
  private isInRun: boolean | undefined;
  /** Whether one query or mutation has all that ask, and the cache too: it is made there, and kept nowhere else. */
  private isInOneRun(way: Way): boolean {
    return !!this.mapsOf(way) && (this.isInRun ??= this.a.started.isInRun(this.by.at));
  }

  /** `(sights ?? newSights()).docs`, where the first is by now a constant that is made there: that one, since it is not nothing. */
  private settled(way: Way): Way {
    const [open, x, or, ...rest] = way.on ?? [];
    if (open !== "(" || !x || !isDep(x) || or !== "??") return way;
    let depth = 1;
    const end = rest.findIndex((y) => (depth += y === "(" ? 1 : y === ")" ? -1 : 0) === 0);
    const [path = "", ...more] = rest.slice(end + 1);
    if (end < 0 || more.length || typeof path !== "string" || (path && !path.startsWith("."))) return way;
    const [to, ...others] = this.dep(x.d, `${x.path}${path}`);
    // (Not a `let`, which may be nothing by then.)
    const isMadeThere = !!to && !others.length && isDep(to) && ts.isVariableDeclaration(to.d) && !this.isSetAgain(to.d) && !!this.maker({ ...way, on: [to] });
    return isMadeThere ? { ...way, on: [to] } : way;
  }
  /** The way with what is in its key by now said as that. */
  private inKey(way: Way): Way {
    const { key } = way;
    if (!key?.length || !this.keys.isClear(key)) return way;
    const shape = this.keys.shapeOf(key);
    // (`const key = by.big; by.big = false;`: the load goes by another than the key has.)
    const inKey = (x: string | Dep | Odd): string | Dep | Odd => {
      const i = isDep(x) && this.isSteady(x.d, x.path) ? key.findIndex((p) => typeof p !== "string" && p.d === x.d && `${x.path}.`.startsWith(`${p.path}.`)) : -1;
      return i < 0 ? x : `<${i} of ${shape}>${(x as Dep).path.slice((key[i] as Exclude<Part, string>).path.length)}`;
    };
    return { ...way, needs: way.needs.map((n) => ({ ...n, said: n.said.map(inKey) })) };
  }

  /**
   * Where the cache is made, when it is told: each run of the function around it has one of its own. Nobody puts
   * another in its place: after `b.said = a.said` two have one, whatever each was made with.
   */
  private maker(way: Way): ts.Node | undefined {
    if (way.made) return way.made;
    const [x, ...more] = way.on ?? [];
    if (!x || more.length || !isDep(x) || !ts.isVariableDeclaration(x.d) || !fnOf(x.d)) return undefined;
    // (`let pending`: the variable is the cache. Not `let said = new Map()`, which may be another by then.)
    if (!x.path && x.d === way.slot) return x.d;
    return x.d.initializer && !this.isSetAgain(x.d) && this.isFresh(x.d.initializer, x.path) && this.isSteady(x.d, x.path) ? x.d : undefined;
  }
  /** Whether what is at `path` of `e` is made there: `{ names: new Map() }`, or what a function gives that makes it. */
  private isFresh(e: ts.Expression, path: string, depth = 0): boolean {
    const x = skipOuter(e);
    const f = ts.isCallExpression(x) && depth < 4 ? this.a.functionOf(x.expression) : undefined;
    const all = f ? this.a.returnsOf(f) : [];
    if (f) return all.length > 0 && all.every((r) => !!r && this.isFresh(r, path, depth + 1));
    const at = this.select(x, path);
    const member = !at && ts.isObjectLiteralExpression(x) ? this.memberAt(x, path) : undefined;
    if (member) return depth < 4 && this.isFresh(member.e, member.path, depth + 1);
    return !!at && (path && at !== x ? this.isFresh(at, "", depth) : ts.isNewExpression(at) || ts.isObjectLiteralExpression(at));
  }
  /** Whether it is the same for all who ask: from outside of the calls, or of the function that makes the cache, or of the run itself. */
  private isOnce(x: Dep, way: Way): boolean {
    const f = fnOf(x.d);
    if (!f) return ts.isVariableDeclaration(x.d) && !!(x.d.parent.flags & ts.NodeFlags.Const);
    if (this.isSetAgain(x.d)) return false;
    if (this.by.isWhole) return (isIn(this.by.at, f) || (!!this.maker(way) && isIn(this.maker(way)!, f)) || this.isRoot(f)) && !this.isLooped(x.d, f);
    if (f !== this.by.at && isIn(this.by.at, f)) return (way.isHere || !this.isActive(f)) && !this.isLooped(x.d, f);
    if (this.isActive(f)) return false;
    const made = this.maker(way);
    return ((!!made && isIn(made, f)) || this.isRoot(f)) && !this.isLooped(x.d, f);
  }
  private isSetAgain(d: ts.Declaration): boolean {
    let v: ts.Declaration = d;
    while (ts.isBindingElement(v)) v = v.parent.parent;
    return !(ts.isParameter(v) || (ts.isVariableDeclaration(v) && ts.isVariableDeclarationList(v.parent) && !!(v.parent.flags & ts.NodeFlags.Const))) || (ts.isParameter(v) && this.a.reassigned(d));
  }
  private isLooped(d: ts.Node, f: FnNode): boolean {
    let isWaited = false;
    // (`for (const x of xs) await Promise.all(ids.map((id) => load(id, x)))`: these are done before the next `x`.)
    const waits = (loop: ts.Node): boolean => {
      for (let p = this.by.at; p !== loop && p; p = p.parent) isWaited ||= ts.isAwaitExpression(p);
      return isWaited;
    };
    for (let p = d.parent; p !== f && p; p = p.parent) if (ts.isIterationStatement(p, false) && !(isIn(this.by.at, p) && waits(p))) return true;
    return false;
  }

  /** The ways that `way` goes on to, one for each call of a function that has one of its names; undefined: it is at its end. */
  private next(way: Way): Way[] | undefined {
    const asks = [...((!this.maker(way) && way.on) || []), ...way.needs.flatMap((n) => n.said)];
    if (!way.needs.some((n) => n.said.some((x) => isDep(x) && !this.isOnce(x, way)))) return undefined;
    if (way.depth > MOST_DEEP) return undefined;
    // (The function that is the furthest in: its names are given by what those around it have.)
    let f: FnNode | undefined;
    for (const x of asks) {
      if (!isDep(x) || this.isOnce(x, way)) continue;
      const g = fnOf(x.d)!;
      if (!f || isIn(g, f)) f = g;
    }
    if (!f) return undefined;
    const by = f;
    const isLocal = (x: Dep): boolean => {
      let d: ts.Declaration = x.d;
      while (ts.isBindingElement(d)) d = d.parent.parent;
      return ts.isVariableDeclaration(d);
    };
    // (`const long = o.long`: what it is given, there.)
    if (asks.some((x) => isDep(x) && fnOf(x.d) === by && isLocal(x) && !this.isOnce(x, way)))
      return [this.replaced(way, by, (x) => (isLocal(x) ? this.local(x) : [x]), undefined)];
    const lost = (at: ts.Node): Way => this.replaced(way, by, () => [{ odd: at }], at);
    const out: Way[] = [];
    // (Each item of the list gets another.)
    if (by === this.by.at) out.push(this.replaced(way, by, (x) => [{ odd: x.d }], undefined));
    else if (isIn(this.by.at, by)) out.push({ ...way, isHere: true });
    if (this.a.callers.isRegistered(by) || usesArguments(by) || by.asteriskToken) return [...out, lost(by)];
    const isActive = this.isActive(by);
    const ends = this.a.oneRun.endsOf(by);
    for (const { at, call } of ends) {
      if (call && isActive && (!this.isRun(at) || (by === this.by.at && at === by))) continue;
      const c = outerOf(at).parent;
      // (`ids.map(f)`: each gets another.)
      out.push(call && ts.isCallExpression(c) && c.expression === outerOf(at) ? { ...this.replaced(way, by, (x) => this.given(x, by, c), c), made: this.maker(way) ?? this.newAt(way, by, c) } : lost(at));
    }
    // (Called, and never by these: `ids.map((id) => ({ id, desk: deskOf(ctx) }))` asks no desk.)
    return out.length || ends.length ? out : [lost(by)];
  }
  /** `const { long } = o`: the declaration that a name comes from, and the member of it. Undefined: not told (`...rest`, a default). */
  private topOf({ d, path }: Dep): Dep | undefined {
    if (!ts.isBindingElement(d)) return { d, path };
    const key = d.dotDotDotToken || d.initializer || !ts.isObjectBindingPattern(d.parent) ? undefined : keyOf(d.propertyName ?? d.name);
    return key === undefined ? undefined : this.topOf({ d: d.parent.parent, path: `.${key}${path}` });
  }
  /** What a variable is given where it is declared. */
  private local(x: Dep): Said {
    const top = this.topOf(x);
    const said = top && !this.isSetAgain(top.d) && this.isSteady(top.d, top.path) && ts.isVariableDeclaration(top.d) && top.d.initializer ? this.member(top.d.initializer, top.path) : undefined;
    // (`const { long } = o; o.long = true;`: it has what was there then.)
    return said?.every((y) => !isDep(y) || this.isSteady(y.d, y.path)) ? said : [{ odd: x.d }];
  }
  /** `way` with what `to` gives for each name of `f`. */
  private replaced(way: Way, f: FnNode, to: (x: Dep) => Said, at: ts.Node | undefined): Way {
    const isOf = (x: Dep): boolean => fnOf(x.d) === f && !this.isOnce(x, way);
    const go = (said: Said): Said => said.flatMap((x) => (isDep(x) && isOf(x) ? to(x) : [x]));
    const key: Part[] = [];
    let isKnown = !!way.key;
    for (const p of way.key ?? []) {
      if (typeof p === "string" || fnOf(p.d) !== f || !at || this.isOnce(p, way)) {
        key.push(p);
        continue;
      }
      const e = ts.isParameter(p.d) && ts.isIdentifier(p.d.name) && ts.isCallExpression(at) && this.isSteady(p.d, p.path) ? at.arguments[paramsOf(f).indexOf(p.d)] : undefined;
      const x = e && (p.path ? this.select(e, p.path) : e);
      const more = x && this.keys.partsOf(x);
      if (more) key.push(...more);
      else isKnown = false;
    }
    return { start: way.start, slot: way.slot, on: way.on && (this.maker(way) ? way.on : go(way.on)), was: this.nameOf(way), key: isKnown ? key : undefined, needs: way.needs.map((n) => ({ name: n.name, said: go(n.said), at: n.said.some((x) => isDep(x) && isOf(x)) ? (at ?? n.at) : n.at })), depth: way.depth + 1, made: way.made };
  }
  /** What the call `c` of `f` gives as the cache, or the default of that, where it is a new one. */
  private newAt(way: Way, f: FnNode, c: ts.CallExpression): ts.Node | undefined {
    const [x, ...more] = way.on ?? [];
    const top = x && !more.length && isDep(x) ? this.topOf(x) : undefined;
    const i = top && ts.isParameter(top.d) && !top.d.dotDotDotToken ? paramsOf(f).indexOf(top.d) : -1;
    if (!top || i < 0 || c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return undefined;
    const e = isGiven(c.arguments[i]) ? c.arguments[i] : (top.d as ts.ParameterDeclaration).initializer;
    return e && this.isFresh(e, top.path) && this.isSteady(top.d, top.path) ? e : undefined;
  }
  /** What the call `c` of `f` gives as `x`. */
  private given(x: Dep, f: FnNode, c: ts.CallExpression): Said {
    const top = this.topOf(x);
    const d = top?.d;
    // (`unit ??= "l"`, `o.long = true`: it is not what the call gives.)
    if (!d || !ts.isParameter(d) || d.dotDotDotToken || this.isSetAgain(d) || !this.isSteady(d, top.path)) return [{ odd: x.d }];
    const { path } = top;
    const i = paramsOf(f).indexOf(d);
    if (c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return [{ odd: c }];
    const e = c.arguments[i];
    if (!e || !isGiven(e)) return d.initializer ? this.member(d.initializer, path) : ["undefined"];
    const said = this.member(e, path);
    // (`at = Date.now()`: of what may be nothing, the default.)
    if (!d.initializer || !(this.a.checker.getTypeAtLocation(e).flags & ts.TypeFlags.Any || this.mayBeNothing(e))) return said;
    return [...said, "??", ...this.member(d.initializer, path)];
  }
  private mayBeNothing(e: ts.Expression): boolean {
    const t = this.a.checker.getTypeAtLocation(e);
    return (t.isUnion() ? t.types : [t]).some((u) => !!(u.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Unknown)));
  }

  /** The expression at `path` in what is written out as `e`; `e` itself has no more to select. Undefined: not told. */
  private select(e: ts.Expression, path: string): ts.Expression | undefined {
    let x = skipOuter(e);
    for (const name of path.split(".").slice(1)) {
      if (!ts.isObjectLiteralExpression(x)) return undefined;
      const p = x.properties.findLast((q) => ts.isSpreadAssignment(q) || !q.name || ts.isComputedPropertyName(q.name) || keyOf(q.name) === name);
      if (!p || !(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) || ts.isComputedPropertyName(p.name)) return undefined;
      x = skipOuter(ts.isPropertyAssignment(p) ? p.initializer : p.name);
    }
    return x;
  }
  /** What the member at `path` of `e` is. */
  private member(e: ts.Expression, path: string): Said {
    if (!path) return this.says(e);
    const x = skipOuter(e);
    if (ts.isObjectLiteralExpression(x)) {
      const [name, ...rest] = path.split(".").slice(1);
      const at = x.properties.findLastIndex((q) => ts.isSpreadAssignment(q) || !q.name || ts.isComputedPropertyName(q.name) || keyOf(q.name) === name);
      const p = x.properties[at];
      if (!p) return ["undefined"];
      const more = rest.map((r) => `.${r}`).join("");
      if (ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name)) return this.member(p.initializer, more);
      if (ts.isShorthandPropertyAssignment(p)) return this.member(p.name, more);
      // (`{ ...options }`, and none of that name after it.)
      return ts.isSpreadAssignment(p) && x.properties.slice(0, at).every((q) => ts.isSpreadAssignment(q) ? false : keyOf(q.name) !== name) ? this.member(p.expression, path) : [{ odd: x }];
    }
    const said = this.says(x);
    const [one, ...more] = said;
    return one && !more.length && isDep(one) ? this.dep(one.d, `${one.path}${path}`) : [...said, path];
  }
  /** A name: what it stands for, when it is a constant that stands for another. */
  private dep(d: ts.Declaration, path: string): Said {
    const init = ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && !this.isSetAgain(d) && fnOf(d) ? d.initializer : undefined;
    if (!init) return [{ d, path }];
    const x = skipOuter(init);
    if (ts.isIdentifier(x)) return this.member(x, path);
    // (`const unit = o.unit; o.unit = "pt";`: two things, and so is what `o` was made with.)
    if (ts.isPropertyAccessExpression(x)) return this.says(x).every((y) => !isDep(y) || this.isSteady(y.d, y.path)) ? this.member(x, path) : [{ d, path }];
    const at = ts.isObjectLiteralExpression(x) && path && !this.isFresh(x, path) && this.isSteady(d, path) ? this.member(x, path) : undefined;
    return at && !at.some(isOdd) ? at : [{ d, path }];
  }

  /** What `e` is: the names that it goes by, in what is made of them. What is not listed is not known. */
  private says(e: ts.Expression, depth = 0): Said {
    const x = skipOuter(e);
    const odd: Said = [{ odd: x }];
    const all = (...ys: ReadonlyArray<ts.Expression | string>): Said => ["(", ...ys.flatMap((y) => (typeof y === "string" ? [y] : this.says(y, depth + 1))), ")"];
    if (depth > 12) return odd;
    if (ts.isStringLiteralLike(x)) return [JSON.stringify(x.text)];
    if (ts.isNumericLiteral(x) || ts.isBigIntLiteral(x) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(x.kind)) return [x.getText()];
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      if (!d) return x.text === "undefined" ? ["undefined"] : odd;
      if (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) return this.dep(d, "");
      return (ts.isFunctionDeclaration(d) || ts.isEnumDeclaration(d)) && !fnOf(d) ? [`${x.text}@${this.a.where(d)} ${d.pos}`] : odd;
    }
    if (ts.isPropertyAccessExpression(x)) return this.a.references.isGetter(x) ? odd : this.member(x.expression, `.${x.name.text}`);
    if (ts.isAwaitExpression(x)) return this.says(x.expression, depth + 1);
    if (ts.isPrefixUnaryExpression(x)) return [ts.SyntaxKind.ExclamationToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(x.operator) ? all(ts.tokenToString(x.operator)!, x.operand) : odd;
    if (ts.isBinaryExpression(x)) return PURE.has(x.operatorToken.getText()) ? all(x.left, x.operatorToken.getText(), x.right) : odd;
    if (ts.isConditionalExpression(x)) return all(x.condition, "?", x.whenTrue, ":", x.whenFalse);
    if (ts.isTemplateExpression(x)) return all(JSON.stringify(x.head.text), ...x.templateSpans.flatMap((s) => [s.expression, JSON.stringify(s.literal.text)]));
    if (ts.isArrayLiteralExpression(x)) return x.elements.some(ts.isSpreadElement) ? odd : all("[", ...x.elements.flatMap((y) => [y, ","]), "]");
    if (ts.isObjectLiteralExpression(x)) {
      const parts = x.properties.map((p) => (ts.isPropertyAssignment(p) && keyOf(p.name) !== undefined ? ([`${keyOf(p.name)}:`, p.initializer] as const) : ts.isShorthandPropertyAssignment(p) ? ([`${p.name.text}:`, p.name] as const) : ts.isSpreadAssignment(p) ? (["...", p.expression] as const) : undefined));
      return parts.every((p) => !!p) ? all("{", ...parts.flatMap((p) => p!), "}") : odd;
    }
    // (What is run: the function itself, by all that it has from around it.)
    if (isFnNode(x)) {
      const names = this.keys.namesIn(x);
      return names ? [`fn@${this.a.where(x)} ${x.pos}`, ...names.flatMap(({ x: y, d }) => (y === (d as ts.NamedDeclaration).name ? [] : this.says(y, depth + 1)))] : odd;
    }
    if (ts.isCallExpression(x) && !x.arguments.some(ts.isSpreadElement)) {
      const callee = skipOuter(x.expression);
      if (!x.arguments.length && ts.isPropertyAccessExpression(callee) && callee.name.text === "now" && ts.isIdentifier(callee.expression) && callee.expression.text === "Date" && this.a.isGlobal(callee.expression)) return [{ odd: x, isClock: true }];
      if (ts.isIdentifier(callee) && ["String", "Number", "Boolean"].includes(callee.text) && this.a.isGlobal(callee)) return all(callee.text, "(", ...x.arguments, ")");
      const fns = this.a.heldAt(x.expression);
      const { writes, changes } = this.a.started.touches(x);
      if (!fns?.length || writes.size || changes.size || this.keys.randomIn(x)) return odd;
      return all(x.expression, "(", ...x.arguments.flatMap((y) => [y, ","]), ")");
    }
    return odd;
  }
}
