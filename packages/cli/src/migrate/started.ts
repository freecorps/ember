// A Promise that is not awaited where it is made (#238, #534). `const p = check(ctx); if (p && !(await p)) return "denied"`:
// `p` was a Promise there, always truthy, and once `check` is synchronous it is its answer, so the test goes the other way.
// The same for an error: `try { ps.push(save(ctx, x)) } catch {}` never caught what `save` threw, and would now. Such a
// function stays async, with an item. (What each of them could be written as is for whoever wrote it.)
//
// What is known to be the same is a short list, and all the rest has an item. A call that gave a Promise and is
// synchronous now is awaited or returned there, or it is written in one of these ways, all of it in one function
// (`places`, `judge`):
//
// a. an element of an array, written there or `list.map(callback)` of a real array, that is itself the argument of
//    `await Promise.all(...)` or `return Promise.all(...)`;
// b. `const p = call` (or a `const` of such an array), and every use of `p` is `await p`, `return p` or an element as in (a),
//    in the same statements as the `const` or in an `if` or a block among them: in no loop, function or `try` of its own.
//    Between the call and the first wait there are only other `const`s of what cannot be told apart from there: literals,
//    names and their members, reads of a ctx, other such calls, and `await`s of those (`isStill`);
// c. a statement of its own, or `void call`.
//
// Every call may fail, but for `ctx.auth`. In (b) and (c), and in (a) next to another that writes, its error comes sooner
// than it did, so it has to reach the end of the query or the mutation unseen (`catcher`): there is no `try` in the
// function, and who calls it only awaits or returns that call, up to the handler. And in Convex calls take turns at each
// `await`: one that reads what another writes, or that writes while something else is asked, is not the same (touches.ts).
//
// (`Analysis.settle` asks once the functions that are synchronous are known.) Two more rules are about what a function is
// given:
//
// - A name that is awaited somewhere in a function may not be tested or compared there before that, unless its type is a
//   primitive or a document.
// - `for await` and `yield*` go over a query or a direct call of a generator that converted. Not over a list that is
//   checked first: that would run a generator to its end.
import ts from "typescript";
import { type Analysis, type Candidate, type FnNode, forEachDirect, isAsync, isFnNode, isSettle, type Klass, LOGICAL, norm, outerOf, promiseReturn, skipOuter, writeOf, paramsOf } from "./analyze.ts";
import { BUILDERS, EMBER_SERVER, QUERY_TERMINALS } from "./apis.ts";
import { Awaits } from "./awaits.ts";
import { awaits, testOf } from "./held.ts";
import { LeftUnderWay } from "./left.ts";
import type { Other } from "./one-load.ts";
import { ownCtx } from "./own-ctx.ts";
import { Races } from "./races.ts";
import { type Claims, clash, Database, isCounting, type SharedRow, type Touches } from "./touches.ts";
import { mayBePromise, ValueMaps } from "./value-maps.ts";

/** Why a function stays async: `verb` and `klass.why` are the sentence ("uses `p` ..."). */
export interface Started {
  node: ts.Node;
  klass: Klass;
  verb: string;
}
/** What waits for a value, there. `list`: the array it is an element of; `by`: the function that returns it. */
interface Wait {
  at: ts.Node;
  list?: ts.Expression;
  by?: FnNode;
}

const K = ts.SyntaxKind;
/** `p = x`, `p ??= x`, `p ||= x`. */
const KEEPS = new Set([K.EqualsToken, K.QuestionQuestionEqualsToken, K.BarBarEqualsToken]);
const SETTLES = new Set(["then", "catch", "finally"]);
/** A function of any kind, a field's initial value, a static block: its code runs when something else says so. */
/** What an element of a list is: of `...ids.map(load)`, the call. */
const listed = (e: ts.Node): ts.Expression => skipOuter((ts.isSpreadElement(e) ? e.expression : e) as ts.Expression);
const isOwnRun = (n: ts.Node): boolean => ts.isFunctionLike(n) || ts.isPropertyDeclaration(n) || ts.isClassStaticBlockDeclaration(n);
const runOf = (n: ts.Node): ts.Node => {
  let p = n.parent;
  while (p.parent && !isOwnRun(p)) p = p.parent;
  return p;
};
/** The function around `n`, and the first `try` on the way to it: also from its `catch`, and its `finally`. */
function around(n: ts.Node): { fn: ts.Node; tried?: ts.TryStatement } {
  let tried: ts.TryStatement | undefined;
  let p = n.parent;
  for (; p.parent && !isOwnRun(p); p = p.parent) if (ts.isTryStatement(p)) tried ??= p;
  return tried ? { fn: p, tried } : { fn: p };
}
/** The whole that is `x` when it is `x`: out of parentheses, casts, the branches of a conditional, the right side of `&&`. */
function wholeOf(x: ts.Node): ts.Node {
  for (;;) {
    const y = outerOf(x);
    const p = y.parent;
    if ((ts.isConditionalExpression(p) && p.condition !== y) || (ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind) && p.right === y)) x = p;
    else return y;
  }
}
/** `if (x)`, `x ? a : b`, `!x`, `x === y`, `typeof x`, `` `${x}` ``: what is asked of `x`, a direct child of `p`. */
function asks(p: ts.Node, x: ts.Node): boolean {
  if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isSwitchStatement(p) || ts.isCaseClause(p)) return p.expression === x;
  if (ts.isConditionalExpression(p) || ts.isForStatement(p)) return p.condition === x;
  if (ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isTemplateSpan(p)) return true;
  if (!ts.isBinaryExpression(p)) return false;
  const op = p.operatorToken.kind;
  if (LOGICAL.has(op)) return p.left === x;
  return op !== K.CommaToken && op !== K.EqualsToken && !(p.left === x && op >= K.FirstAssignment && op <= K.LastAssignment && ![K.QuestionQuestionEqualsToken, K.BarBarEqualsToken, K.AmpersandAmpersandEqualsToken].includes(op));
}

/** What a second run reads: of a function that is not `async`, and was left as it was for a Promise that it does not wait for. */
export const STAYS = "// TODO(ember-migrate): stays as it was, for what it does with a Promise (see the migration report).";
/** The statement, the property or the member that `f` is written in. */
function markedAt(f: ts.Node): ts.Node {
  while (!ts.isStatement(f) && !ts.isObjectLiteralElementLike(f) && !ts.isClassElement(f)) f = f.parent;
  return f;
}
const isMarked = (f: FnNode): boolean => {
  const at = markedAt(f);
  return at.getSourceFile().text.slice(at.pos, at.getStart()).includes(STAYS);
};
/** Of calls that go on by turns and ask one cache (one-load.ts). */
const whoFirst = ({ why, so }: Other): string => `what each gets from one cache goes by who asks first: ${why}. In Convex that is the one that waits least before, and once synchronous the one that is written first. ${so}`;

export class StartedCalls {
  private readonly a: Analysis;
  private readonly db: Database;
  /**
   * The same, which also follows a function that a helper is given and calls: for what the items of a list do, and the elements of a
   * `Promise.all` whose failure is caught (held.ts `planRunAll`).
   */
  private readonly following: Database;
  private readonly left: LeftUnderWay;
  private readonly valueMaps: ValueMaps;
  private readonly found = new Map<FnNode, Started[]>();
  /** The sets that two calls of a list add to. */
  private readonly adds = new Map<ts.Node, { root: Candidate; n: ts.Node; x: ts.Node }>();
  /** The lists of which each item reads or changes a row that another may write, with the function around each. */
  /** The lists whose calls insert into one table, whose rows may come in another order; `by`: beside another call. */
  private readonly rows = new Map<ts.Node, { root: Candidate; table: string; at: ts.Node; by?: ts.Node }>();
  private readonly shared = new Map<ts.Node, { root: Candidate; shared: readonly SharedRow[] }>();
  /** The lists of which each item adds to one list, or changes what it is given. */
  private readonly items = new Map<ts.Node, { root: Candidate; adds?: ts.Node; given?: boolean }>();
  /** Where the calls of a list may fail, and a `catch` looks at the error. */
  private readonly failing = new Map<ts.Node, { root: Candidate; fail: [ts.Node, ts.Node]; by: ts.Node }>();
  /** The calls that are put in what stays a cache of Promises: they go on when the function that made them ends. */
  private readonly alone = new Set<ts.CallExpression>();
  private count = 0;
  private awaits: Awaits;
  private races: Races;
  private sync = 0;
  constructor(a: Analysis) {
    this.a = a;
    this.db = new Database(a);
    this.following = new Database(a, true);
    this.left = new LeftUnderWay(a, this.db);
    this.valueMaps = new ValueMaps(a);
    this.races = new Races(a, this.db);
    this.awaits = new Awaits(a, new Set());
  }

  /** What keeps `fn` async (the function around the others: those in it follow). */
  of(fn: FnNode): readonly Started[] {
    return this.found.get(fn) ?? [];
  }

  /**
   * Looks at the functions that are synchronous now; whether one of them has to stay async. Asked again until none does:
   * what is found stays, also when the call it is about stays async in the end (then the function has that reason too).
   */
  settle(): boolean {
    const a = this.a;
    const before = this.count;
    a.at = undefined;
    this.awaits = new Awaits(a, ownCtx(a));
    // (What it keeps goes by who is synchronous now.)
    if (a.sync.size !== this.sync) this.races = new Races(a, this.db);
    this.sync = a.sync.size;
    const gives = new Map<FnNode, Candidate>();
    this.judged.clear();
    for (const c of a.candidates.values()) {
      if (!a.sync.has(c.node)) continue;
      a.at = c.node;
      const root = rootOf(c);
      const waits = this.mayWait(c);
      forEachDirect(c.node, (n) => {
        const loop = ts.isForOfStatement(n) && n.awaitModifier ? n.expression : ts.isYieldExpression(n) && n.asteriskToken && isAsync(c.node) ? n.expression : undefined;
        if (loop && !(ts.isForOfStatement(n) && a.isQueryValue(loop)) && !this.awaits.plainList(loop)) {
          const what = ts.isForOfStatement(n) ? ["loops", "with `for await`"] : ["yields", "with `yield*`"];
          this.add(root, n, what[0]!, `over \`${norm(loop, 60)}\` ${what[1]}, and what it gives is not known here: a loop that does not wait would take a Promise for its value. Go over a direct call of a generator, or await each value in the loop`, loop);
        }
        const then = isSettle(n) ? a.thenStays(n as ts.CallExpression) : undefined;
        if (then) this.add(root, n, "calls", then.why, n);
        if (ts.isCallExpression(n) && waits) this.call(n, root, gives);
        const left = (ts.isCallExpression(n) || ts.isNewExpression(n)) && !a.typeless ? this.left.why(n) : undefined;
        if (left) this.add(root, n, "calls", left, n);
        if (ts.isCallExpression(n) && a.subtleMethod(n)) this.within.push([root, n]);
        if (ts.isExpression(n) && waits && this.holds(n)) this.taken(n, n, root, gives);
      });
      if (!c.parent) this.names(root);
      if (!c.mixed && (isAsync(c.node) || promiseReturn(c.node)) && !(c.node as ts.FunctionDeclaration).asteriskToken) gives.set(c.node, root);
    }
    // Every place where one of them is called, by any name: also in code that is no function of a query's.
    for (const [f, root] of gives) {
      a.at = f;
      for (const e of a.callers.records.ends(f)) this.end(e, f, root, gives);
    }
    for (const [root, n] of this.within.splice(0)) {
      a.at = n;
      if (!this.found.has(root.node)) this.sooner(root, n, true);
    }
    for (const n of this.alone) {
      a.at = n;
      this.leftAlone(n);
    }
    // Who calls one that stays as it is, and does not wait for it, stays too: nothing there would refuse.
    const stays = new Map<FnNode, { verb: string; klass: Klass }>();
    for (const { f, klass } of a.caches.leave()) stays.set(f, { verb: "uses", klass });
    for (const [f, [x]] of this.found) stays.set(f, x!);
    for (const [f, { verb, klass }] of stays) {
      a.at = f;
      const seen = new Set<ts.Node>();
      const up = (at: ts.Node): void => {
        if (seen.has(at)) return;
        seen.add(at);
        const x = outerOf(ts.isPropertyAccessExpression(at.parent) && at.parent.name === at ? at.parent : at);
        if (ts.isCallExpression(x.parent) && ts.isAwaitExpression(outerOf(x.parent).parent)) return;
        const run = runOf(at);
        const by = isFnNode(run) ? a.candidates.get(run) : undefined;
        if (by && a.sync.has(by.node) && rootOf(by).node !== f)
          return this.add(rootOf(by), at, "uses", `\`${a.nameOf(f)}\` (${a.where(f)}) without waiting for it, and that one has to stay as it is: it ${verb} ${klass.why}`, klass.root?.at ?? f);
        if (by) return;
        // Code that is no candidate (a constructor, a function that makes a callback) has it for whoever runs it.
        const cls = ts.isFunctionLike(run) || ts.isPropertyDeclaration(run) ? run.parent : undefined;
        if (ts.isGetAccessor(run)) return a.references.of(run).forEach(up);
        if (cls && ts.isClassLike(cls)) return void (ts.isConstructorDeclaration(run) || ts.isPropertyDeclaration(run) ? a.references.of(cls).filter((r) => !isInType(r)).forEach(up) : undefined);
        if (isFnNode(run)) for (const e of a.callers.records.ends(run)) up(e.at);
        if (ts.isFunctionLike(run)) up(run);
      };
      for (const { at } of a.callers.records.ends(f)) up(at);
    }
    a.at = undefined;
    return this.count > before;
  }

  /**
   * `this.loads.set(id, bump(ctx, id))` in what stays an object of Promises, in a function that does not wait for it: who
   * calls that function goes on beside `bump`, and a synchronous one would be over before it. (One that reads the Promise
   * has the reason that it is one.)
   */
  private leftAlone(n: ts.CallExpression): void {
    const a = this.a;
    const seen = new Set<ts.Node>();
    const up = (at: ts.Node): void => {
      const run = runOf(at);
      if (seen.has(run)) return;
      seen.add(run);
      const by = isFnNode(run) ? a.candidates.get(run) : undefined;
      if (by && a.sync.has(by.node)) this.add(rootOf(by), at, "calls", `${at === n ? "" : `\`${norm(outerOf(at).parent, 60)}\`, which keeps `}\`${norm(n, 60)}\`${at === n ? "" : ` (${a.where(n)})`} for later and does not wait for it: in Convex it goes on beside what comes after it. Await it where it is started`, n);
      if (by) return;
      if (isFnNode(run)) for (const e of a.callers.records.ends(run)) up(e.at);
    };
    up(n);
  }

  private again: boolean | undefined;
  /**
   * Whether the codemod runs again on what it wrote. A call that is synchronous there gave a Promise only in what stayed
   * async (`const row = ctx.db.get(id); if (!row)` is how the rest is written), and a call of the app's own functions only
   * where something still waits for it: nothing else tells `check(ctx)`, that was async, from `label(ctx)`, that never was.
   */
  private get isAgain(): boolean {
    return (this.again ??= this.a.program.getSourceFiles().some((sf) => this.a.files.has(sf.fileName) && sf.statements.some((s) => ts.isImportDeclaration(s) && (s.moduleSpecifier as ts.StringLiteral).text === EMBER_SERVER)));
  }
  /** Where to say in `sf` that a helper stays, that was never `async`: nothing else in it tells that it waits. */
  *unmarked(sf: ts.SourceFile): Generator<number> {
    for (const f of this.found.keys()) if (f.getSourceFile() === sf && this.a.candidates.get(f)?.role !== "handler" && !isAsync(f) && !promiseReturn(f) && !isMarked(f)) yield markedAt(f).getStart(sf);
  }
  private mayWait(c: Candidate): boolean {
    for (let x: Candidate | undefined = c; x; x = x.parent) if (isAsync(x.node) || promiseReturn(x.node) || isMarked(x.node)) return true;
    return !this.isAgain;
  }
  /** Whether what `x` calls, or `ids.map(f)` does, is a function that is synchronous as it is written, and may have been changed to be. */
  private wasStarted(x: ts.CallExpression): boolean {
    const callee = skipOuter(x.expression);
    const f = ts.isPropertyAccessExpression(callee) && callee.name.text === "map" && x.arguments[0] ? this.a.callbackOf(x.arguments[0]) : this.a.functionOf(callee);
    return this.isAgain && !!f && this.a.candidates.has(f) && !isAsync(f) && !promiseReturn(f);
  }

  private add(root: Candidate, node: ts.Node, verb: string, why: string, on: ts.Node): void {
    const list = this.found.get(root.node) ?? [];
    if (list.some((x) => x.node === node)) return;
    if (!list.length) this.found.set(root.node, list);
    this.count++;
    list.push({ node, verb, klass: { k: "promise", why, root: { kind: "started-promise", at: on } } });
  }

  // ------------------------------------------------------------------------------------- what a call gave

  /** Whether a call gave a Promise, and gives the value now. */
  isStarted(x: ts.CallExpression, depth = 0): boolean {
    const a = this.a;
    if (a.isSyncCtxCall(x)) {
      const segs = a.chain(x)!;
      return !segs.includes("normalizeId") && (!segs.includes("query") || QUERY_TERMINALS.has(segs[segs.length - 1]!));
    }
    if (a.isQueryTerminal(x) || a.auth?.classify(x)?.k === "sync" || a.components.turnCtx(x)) return true;
    if (a.promiseStatic(x) || isSettle(x) || a.subtleMethod(x)) return a.classify(x).k === "sync";
    // (`fn(x)`, of a function that is given it by all that call it. `RULES[kind](x)`: one of those that it has.)
    const own = a.functionOf(skipOuter(x.expression));
    return (a.runsAt(x.expression) ?? a.handedTo(x.expression) ?? (own ? [own] : [])).some((f) => a.sync.has(f) && !(f as ts.FunctionDeclaration).asteriskToken && (isAsync(f) || promiseReturn(f) || (depth < 8 && this.handsOne(f, depth))));
  }
  /**
   * Whether a function that is not `async` gives back what one gave that is, some steps further. (Kept while the same functions are synchronous: each of
   * several calls in each of them made eight steps millions. Fewer steps left find no more, so what was not found holds for those too.)
   */
  private handsOne(f: FnNode, depth: number): boolean {
    const { a } = this;
    if (this.handed.size !== a.sync.size) this.handed = { size: a.sync.size, found: new Map(), none: new Map() };
    const { found, none } = this.handed;
    if ((found.get(f) ?? -1) >= depth) return true;
    if ((none.get(f) ?? Infinity) <= depth) return false;
    const is = a.returnsOf(f).some((r) => !!r && this.gives(r, depth + 1));
    // (Of a `let` that is given again and again, and of a circle, this one may be known by now, from further on.)
    if (is) found.set(f, Math.max(found.get(f) ?? -1, depth));
    else none.set(f, Math.min(none.get(f) ?? Infinity, depth));
    return is;
  }
  private handed = { size: -1, found: new Map<FnNode, number>(), none: new Map<FnNode, number>() };
  /** The same of what a function returns: a call, a branch of a conditional, a const. */
  private gives(e: ts.Expression, depth: number): boolean {
    const x = skipOuter(e);
    if (ts.isCallExpression(x)) return this.isStarted(x, depth);
    if (ts.isConditionalExpression(x)) return this.gives(x.whenTrue, depth) || this.gives(x.whenFalse, depth);
    if (ts.isBinaryExpression(x) && (LOGICAL.has(x.operatorToken.kind) || KEEPS.has(x.operatorToken.kind))) return this.gives(x.left, depth) || this.gives(x.right, depth);
    if (this.a.caches.readBy(x)) return true;
    const d = ts.isIdentifier(x) && depth < 8 ? this.a.declOf(x) : undefined;
    return !!d && ts.isVariableDeclaration(d) && !!this.a.held.leavesOf(d)?.some((y) => this.gives(y, depth + 1));
  }
  /** `ids.map((id) => check(ctx, id))`: a list of them. */
  private isStartedList(x: ts.CallExpression): boolean {
    const callee = skipOuter(x.expression);
    const each = this.a.arrayFrom(x)?.fn ?? (ts.isPropertyAccessExpression(callee) && ["map", "flatMap"].includes(callee.name.text) ? x.arguments[0] : undefined);
    return !!each && !!this.eachFns(each)?.some((f) => this.a.sync.has(f) && (isAsync(f) || promiseReturn(f) || this.a.returnsOf(f).some((r) => !!r && this.gives(r, 0))));
  }
  /** What runs for each item of a list. (Of a callback parameter: one that stays async is given to the original of the helper, and this is about its synchronous copy.) */
  private eachFns(e: ts.Expression): FnNode[] | undefined {
    const { a } = this;
    return a.callbacksOf(e) ?? a.handedTo(e)?.filter((g) => a.sync.has(g) || !(isAsync(g) || promiseReturn(g)));
  }

  private readonly judged = new Set<ts.CallExpression>();
  /** Where a function that gave a Promise ends (records.ts): called, given to `.map()`, or where it cannot be followed. */
  private end(e: { at: ts.Node; call: boolean }, f: FnNode, root: Candidate, gives: Map<FnNode, Candidate>): void {
    const a = this.a;
    const call = outerOf(e.at).parent;
    const made = this.madeBy(e.at);
    if (!made && (!e.call || !ts.isCallExpression(call))) {
      // (One that is registered, or that others may call too, is another's to answer for: callers.ts.)
      const role = a.candidates.get(f)?.role;
      if (role === "nested" || !role) this.add(root, e.at, "gives", `${ts.isIdentifier(e.at) ? `\`${e.at.text}\`` : `\`${norm(f, 60)}\``}, which gave a Promise, to code that is not followed (${outerOf(e.at) === outerOf(f) ? "" : `\`${norm(e.at, 60)}\`, `}${a.where(e.at)}): once synchronous it gives a value there. Call it here, and give what it returns`, e.at);
      return;
    }
    const run = runOf(call);
    const by = isFnNode(run) ? a.candidates.get(run) : undefined;
    // (It stays async: nothing it does goes unseen. But a function that only hashes is synchronous there too.)
    const stays = !!by && !a.sync.has(by.node);
    if (stays && !(root.pure && !root.mixed)) return;
    const each = made ? (this.a.asyncMapOf(made) ? undefined : "from") : methodOf(call as ts.CallExpression, e.at);
    if (each && SETTLES.has(each)) return; // (`x.then(f)`: what that gives is asked there.)
    this.judge(call as ts.CallExpression, each, by && !stays ? rootOf(by) : root, gives);
    // (Actions call the original of one that gets a copy, which waits as it did.)
    // (In a helper that only hashes, and is synchronous too: what it started before its hash is asked there.)
    if (!by || stays || a.isMixed(by.node)) this.sooner(root, call as ts.CallExpression);
    else if (rootOf(by).pure) this.within.push([root, call as ts.CallExpression]);
  }
  /** The hashes in what becomes synchronous too, asked last: what is found of the two calls themselves says more. */
  private within: Array<readonly [root: Candidate, n: ts.CallExpression]> = [];
  /** `const key = await hash(title); return key + shelf.at`, in a function that stays async, beside a call that changes `shelf` (races.ts). `isWithin`: in one that becomes synchronous too. */
  private sooner(root: Candidate, n: ts.CallExpression, isWithin = false): void {
    const { a } = this;
    const race = root.pure && !root.mixed && a.total.hashes(root.node) ? (isWithin ? this.races.before(n) : this.races.of(n)) : undefined;
    if (!race) return;
    const at = (x: ts.Node): string => `\`${norm(x, 60)}\` (${a.where(x)})`;
    // (`OPS.get(kind)!(shelf)`: what it does is not found, so it may be that.)
    const [does, other] = race.isRead ? ["read", race.isUnseen ? "may change" : "changes"] : ["changed", race.isUnseen ? "may read" : "reads"];
    const beside = !race.leftBy ? "beside it" : race.leftBy === race.by ? "which may go on after it was waited for" : `which ${at(race.leftBy)} left running`;
    const by = race.before ? `another run of that function ${other} before its own hash, ${at(race.before)}${race.isUnseen ? " (not all that runs there is found)" : ""}: they come to it one by one, and ` : `${at(race.by)}, ${beside}, ${other}${race.isUnseen ? " (not all that runs there is found)" : ""}: `;
    this.add(root, n, "is awaited", `(${a.where(n)}) before ${at(race.late)} is ${does}, which ${by}WebCrypto took longer than a call that waits for little, and once synchronous nothing is waited for, so this comes sooner. ${race.isRead ? "Read" : "Change"} it before the \`await\`, or ${race.leftBy && !race.before ? "wait for that call where it is made" : `await the ${race.before ? "runs" : "two calls"} in turn`}`, n);
  }
  /** `asyncMap(ids, f)` of convex-helpers, `Array.from(ids, f)`: the call that `f`, at `at`, is given to, and that calls it for each. */
  private madeBy(at: ts.Node): ts.CallExpression | undefined {
    const x = outerOf(at);
    const call = x.parent;
    return ts.isCallExpression(call) && (this.a.asyncMapOf(call) ?? this.a.arrayFrom(call))?.fn === x ? call : undefined;
  }
  /** What `n` goes over: `list` of `list.map(f)`, `asyncMap(list, f)` and `Array.from(list, f)`. */
  private listOf(n: ts.CallExpression): ts.Expression | undefined {
    const callee = skipOuter(n.expression);
    return (this.a.asyncMapOf(n) ?? this.a.arrayFrom(n))?.list ?? (ts.isPropertyAccessExpression(callee) && this.isMap(n) ? callee.expression : undefined);
  }
  private call(n: ts.CallExpression, root: Candidate, gives: Map<FnNode, Candidate>): void {
    const was = this.wasStarted(n);
    const isList = was ? !this.a.functionOf(skipOuter(n.expression)) && !!n.arguments[0] && !!this.a.callbackOf(n.arguments[0]) : this.isStartedList(n);
    if (isList || was || this.isStarted(n)) this.judge(n, isList ? "map" : undefined, root, gives);
  }

  // --------------------------------------------------------------------------- the ways it may be written

  /** What waits for `x` there: `await x`, `return x`, or `await Promise.all([x])`. `isList`: `x` is a list of them. */
  waitOf(x: ts.Node, isList: boolean): Wait | undefined {
    const y = isList ? outerOf(x) : wholeOf(x);
    const p = y.parent;
    if (isList) {
      // (`list.flatMap((x) => [first(x), second(x)])`: one list of them all.)
      const f = ts.isArrowFunction(p) && p.body === y ? p : ts.isReturnStatement(p) ? runOf(p) : undefined;
      const flat = f && outerOf(f).parent;
      if (flat && ts.isCallExpression(flat) && methodOf(flat, f) === "flatMap" && this.isMap(flat)) return this.waitOf(flat, true);
      // (`Promise.all([...list.map(load), other])`: its items are items of that array.)
      if (ts.isSpreadElement(p) && ts.isArrayLiteralExpression(p.parent)) return this.waitOf(p.parent, true);
      if (ts.isConditionalExpression(p) && p.condition !== y) return this.waitOf(p, true); // (`Promise.all(ids ? ids.map(load) : [])`)
      // (What waits for the `Promise.all` is asked of that call.)
      return ts.isCallExpression(p) && this.a.promiseStatic(p) === "all" && p.arguments[0] === y && this.isStarted(p) ? { at: p, list: y as ts.Expression } : undefined;
    }
    if (ts.isArrayLiteralExpression(p)) return this.waitOf(p, true);
    const fn = runOf(p);
    if (ts.isAwaitExpression(p)) return { at: p };
    // (An async generator waits for what it yields.)
    if (ts.isYieldExpression(p)) return !p.asteriskToken && isFnNode(fn) && isAsync(fn) ? { at: p } : undefined;
    if (ts.isArrowFunction(p) && p.body === y) return { at: p.body, by: p };
    return ts.isReturnStatement(p) && isFnNode(fn) && !(fn as ts.FunctionDeclaration).asteriskToken ? { at: p, by: fn } : undefined;
  }
  /** `await Promise.all([hash(book), fetch(url)])`: the list of a `Promise.all` that `n` is an item of, or a list of them. */
  private itemOf(n: ts.Node, isList: boolean): ts.Expression | undefined {
    const y = isList ? outerOf(n) : wholeOf(n);
    const p = y.parent;
    if (ts.isArrayLiteralExpression(p) && !isList) return this.itemOf(p, true);
    if (ts.isSpreadElement(p) && isList && ts.isArrayLiteralExpression(p.parent)) return this.itemOf(p.parent, true);
    return isList && ts.isCallExpression(p) && this.a.promiseStatic(p) === "all" && p.arguments[0] === y ? (y as ts.Expression) : undefined;
  }
  /**
   * Why a call of a function that hashes is not the same as an item of a `Promise.all`, which takes values: what of it may fail, or
   * what it reads that something else may change while it waits. `undefined`: it is the same. `null`: it is not a call of such a one.
   */
  private notFree(n: ts.CallExpression, isList: boolean): string | null | undefined {
    const { a } = this;
    const fns = isList ? this.eachIn(n) : a.runsAt(n.expression);
    if (!fns?.length || !fns.every((f) => a.total.hashes(f))) return null;
    const f = fns.find((y) => a.total.why(y) || a.total.unsteady(y));
    if (!f) return undefined;
    const fails = a.total.why(f);
    if (fails) return `\`${norm(fails, 40)}\` (${a.where(fails)}) may fail, and once synchronous its error would come before what is beside it has started`;
    const reads = a.total.unsteady(f);
    return reads && `it reads \`${norm(reads, 40)}\` (${a.where(reads)}) after it has waited, which may have changed by then, and once synchronous it reads it before what is beside it has started`;
  }
  /** Whether every item of `list` is a call of a function that hashes, and is the same: none does anything to another. */
  private allFree(list: ts.Expression): boolean {
    const x = skipOuter(list);
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => (ts.isSpreadElement(y) ? this.allFree(y.expression) : ts.isCallExpression(skipOuter(y)) && this.notFree(skipOuter(y) as ts.CallExpression, false) === undefined));
    return ts.isCallExpression(x) && !!this.eachIn(x) && this.notFree(x, true) === undefined;
  }
  /** `each`: the method of a list that calls it for each. */
  private judge(n: ts.CallExpression, each: string | undefined, root: Candidate, gives: Map<FnNode, Candidate>): void {
    if (this.judged.has(n)) return;
    this.judged.add(n);
    const isList = !!each;
    if (each && !this.isMap(n)) return this.eachOf(root, n, each);
    const wait = this.waitOf(n, isList);
    const among = this.itemOf(n, isList);
    const differs = among && this.notFree(n, isList);
    // (Where all of them are synchronous, one that is no such call may change what the other is given.)
    if (among && differs === undefined && (!wait || this.allFree(among))) return;
    if (wait) return this.waited(root, n, n, wait, gives);
    const y = isList ? outerOf(n) : wholeOf(n);
    const p = y.parent;
    if (this.a.held.keeps(p, y)) return;
    if (ts.isVariableDeclaration(p) && !isLocalConst(p) && this.a.held.isFollowed(p)) return;
    if (ts.isPropertyAccessExpression(p) && isSettle(outerOf(p).parent)) return; // (what comes after it is asked of the `.then()`)
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p)) return this.dropped(root, n, p);
    if (this.a.keptInClass(y as ts.Expression)) return void this.alone.add(n);
    // (`reads.push(load(ctx))`: an element of a list that is filled by steps.)
    const filled = isList ? undefined : this.a.held.filledBy(y);
    const waits = filled && this.waitOf(filled.all.arguments[0]!, true);
    if (waits) return this.waited(root, n, n, waits, gives);
    if (!isList && this.pushed(root, n, gives)) return;
    const inList = !isList && ts.isArrayLiteralExpression(p);
    const d = inList ? outerOf(p).parent : p;
    if (ts.isVariableDeclaration(d) && isLocalConst(d) && !this.a.references.exposed(d)) return this.kept(root, n, d, isList || inList, gives);
    this.uses(root, n, ts.isIfStatement(p) || ts.isTemplateSpan(p) || !ts.isExpression(p) ? y : p, asks(p, y), differs ?? undefined);
  }
  /**
   * `list.map(...)` of an array: one that is made in sight, or one by its type (`ids: Id<"docs">[]`, and no `any`) in an app
   * that has no `map` of its own on any object or class: what is typed as an array and is none has its `map` from somewhere.
   * `flatMap` too, when each `return` of its callback is an array written there: the result is one list of the same calls.
   */
  private isMap(n: ts.CallExpression): boolean {
    if (this.a.arrayFrom(n)?.fn) return true;
    const callee = skipOuter(n.expression);
    if (!ts.isPropertyAccessExpression(callee) || !(callee.name.text === "map" || (callee.name.text === "flatMap" && this.givesLists(n)))) return false;
    return this.isArray(callee.expression, callee.name.text);
  }
  /** Whether `e.<method>(...)` is the array's own. */
  isArray(e: ts.Expression, method: string): boolean {
    return this.awaits.isList(e) || (this.isTypedList(e) && !this.a.callers.records.methodNamed(method));
  }
  private isTypedList(e: ts.Expression): boolean {
    const { checker } = this.a;
    const type = checker.getNonNullableType(checker.getTypeAtLocation(e));
    return (type.isUnion() ? type.types : [type]).every((t) => checker.isArrayType(t) || checker.isTupleType(t)) || this.isListArg(e);
  }
  /** An argument that the validator of the function says is one: `query({ args: { ids: v.array(v.id("docs")) }, handler: async (ctx, { ids }) => ... })`. */
  private isListArg(e: ts.Expression): boolean {
    const { a } = this;
    const x = skipOuter(e);
    const d = a.declOf(ts.isPropertyAccessExpression(x) ? x.expression : x);
    const p = d && ts.isBindingElement(d) && !d.initializer && !d.dotDotDotToken ? d.parent.parent : d;
    if (!d || !p || !ts.isParameter(p) || ts.isBindingElement(d) === ts.isPropertyAccessExpression(x) || a.reassigned(d)) return false;
    const name = ts.isBindingElement(d) ? (d.propertyName ?? d.name).getText() : (x as ts.PropertyAccessExpression).name.text;
    const def = ts.isPropertyAssignment(outerOf(p.parent).parent) ? outerOf(p.parent).parent.parent : p.parent.parent;
    if (!ts.isObjectLiteralExpression(def) || paramsOf(p.parent)[1] !== p || def.properties.some((y) => ts.isSpreadAssignment(y))) return false;
    const call = outerOf(def).parent;
    const by = ts.isCallExpression(call) && call.arguments[0] && skipOuter(call.arguments[0]) === def ? a.importOf(call.expression) : undefined;
    if (!by || !BUILDERS[by.name] || !/(^|\/)_generated\/server(\.js)?$/.test(by.module) || memberOf(def, "handler") !== p.parent) return false;
    const args = memberOf(def, "args");
    const is = args && ts.isObjectLiteralExpression(args) && !args.properties.some((y) => ts.isSpreadAssignment(y)) ? memberOf(args, name) : undefined;
    const v = is && ts.isCallExpression(is) ? skipOuter(is.expression) : undefined;
    return !!v && ts.isPropertyAccessExpression(v) && v.name.text === "array" && a.importOf(v.expression)?.module === "convex/values";
  }
  private givesLists(n: ts.CallExpression): boolean {
    const f = n.arguments[0] && this.a.callbackOf(n.arguments[0]);
    return !!f && !isAsync(f) && this.a.returnsOf(f).every((r) => !!r && ts.isArrayLiteralExpression(skipOuter(r)));
  }
  /** A callback that gives a Promise, given to anything but the `map` of an array. */
  private eachOf(root: Candidate, n: ts.CallExpression, each: string): void {
    const on = (skipOuter(n.expression) as ts.PropertyAccessExpression).expression;
    const own = this.isTypedList(on) ? this.a.callers.records.methodNamed(each) : undefined;
    if (each === "map" || (each === "flatMap" && this.givesLists(n)))
      return this.add(root, n, "calls", `\`${norm(n, 60)}\` on ${own ? `what only its type says is an array, in an app that has a \`${each}\` of its own (${this.a.where(own)})` : "what is not known to be an array"}: what another \`${each}\` does with the Promise of each item is not known. If it is an array, write \`[...${norm(on, 40)}].${each}(...)\``, n);
    if (each === "forEach") return this.add(root, n, "calls", `\`${norm(n, 60)}\`, which waits for none of them: in Convex they go on by turns with what comes after it, and once synchronous each ends before that. Write \`for (const x of ${norm(on, 40)}) await ...\``, n);
    this.uses(root, n, n, each !== "flatMap");
  }
  /** `at`: `n`, or the name it has there. */
  private waited(root: Candidate, n: ts.CallExpression, at: ts.Node, wait: Wait, gives: Map<FnNode, Candidate>): void {
    // (An async function waits for what it returns; who calls another has the Promise.)
    if (wait.by && !isAsync(wait.by) && !gives.has(wait.by)) gives.set(wait.by, root);
    if (wait.by && !this.isSafe(n) && around(wait.at).tried) return this.missed(root, n);
    const each = this.eachIn(n);
    // (`asyncMap(ids, load)` of convex-helpers: a `Promise.all` in itself, and maybe in another.)
    if (!wait.list && !(each && this.a.asyncMapOf(n))) return;
    const list = skipOuter(wait.list ?? n);
    const others = (this.a.held.filledOf(list)?.items ?? (ts.isArrayLiteralExpression(list) ? list.elements : [])).filter((x) => !isIn(at, x));
    // (What a function declares itself is gone when it throws.)
    const { fn, tried } = around(wait.at);
    const stays = (x: ts.Node): boolean => !this.db.isRead(x) && (!!tried || !this.db.isGoneWith(x, fn));
    const writes = each?.some((f) => f.body && stays(f.body)) ? n : others.find(stays);
    // (`Promise.all([...]).catch(f)`: caught there.)
    if (writes && (isSettled(wait.at) || this.catcher(wait.at, "given")) && !this.runsAll(wait, n)) return this.before(root, n, writes);
    // (`[load(ctx, a), load(ctx, (await next(ctx))._id)]`: the first may fail while the second is not called yet, and in Convex no
    // `catch` gets that.)
    const next = ts.isArrayLiteralExpression(list) && !this.isSafe(n) ? list.elements.slice(list.elements.findIndex((x) => isIn(at, x)) + 1).find((x) => awaits(x)) : undefined;
    if (next && this.catcher(wait.at)) return this.before(root, n, next);
    // (`[load(ctx, a), early(ctx, b)]`: nor where a later one throws as it is called, for nobody waits for the first then.)
    const early = this.isSafe(n) ? undefined : this.throwsAfter(at, list, each);
    if (early && this.catcher(wait.at)) return this.add(root, n, "calls", `\`${norm(n, 60)}\` in a list of which a later element may throw as it is made (\`${norm(early, 40)}\`, ${this.a.where(early)}), and a failure is caught (${this.a.where(this.catcher(wait.at)!)}): in Convex that leaves the first without who waits for it, and its error ends the whole function. Make the function that throws \`async\``, n);
    if (each?.some((f) => this.amongItems(root, n, f))) return;
    // (`list.flatMap((x) => [first(x), second(x)])`: of all the items, beside those of its own.)
    for (let x: ts.Node = n; !ts.isStatement(x); x = x.parent) {
      const f = ts.isCallExpression(x) && x !== n && methodOf(x, x.arguments[0] ?? x) === "flatMap" && this.isMap(x) ? this.a.callbackOf(x.arguments[0]!) : undefined;
      if (f && isIn(n, f) && this.amongItems(root, x as ts.CallExpression, f)) return;
    }
    if (!this.runsAll(wait, n)) this.errors(root, wait.at, wait.list ?? n);
    this.turns(root, n, others);
  }
  /** What may throw in an element after the one at `at`, before it is a Promise: in a list that is filled by steps, what is not known not to. */
  private throwsAfter(at: ts.Node, list: ts.Expression, each: readonly FnNode[] | undefined): ts.Node | undefined {
    const { held } = this.a;
    const first = <T>(xs: readonly T[], f: (x: T) => ts.Node | undefined): ts.Node | undefined => xs.reduce<ts.Node | undefined>((e, x) => e ?? f(x), undefined);
    const own = each && first(each, (f) => (isAsync(f) || !f.body ? undefined : held.throwsAtOnce(f.body)));
    if (own) return own;
    const filled = held.filledOf(list)?.items;
    const items = filled ?? (ts.isArrayLiteralExpression(list) ? list.elements : []);
    return first(items.slice(items.findIndex((x) => isIn(at, x)) + 1), (x) => (filled ? held.early(x) : held.throwsAtOnce(x)));
  }
  /** The function that is called for each of a list, or each of those that it may be: of `list.map(f)`, of `asyncMap(list, f)`. */
  private eachIn(n: ts.CallExpression): FnNode[] | undefined {
    const each = (this.a.asyncMapOf(n) ?? this.a.arrayFrom(n))?.fn ?? (n.arguments[0] && this.isMap(n) ? n.arguments[0] : undefined);
    return each && this.eachFns(each);
  }
  /**
   * A helper that is `map` written out: `const out = []; for (const x of xs) out.push(fn(x)); return Promise.all(out);`, of a
   * function that all its callers give it, and with nothing between the loop and what waits. Judged as `xs.map(fn)` is.
   */
  private pushed(root: Candidate, n: ts.CallExpression, gives: Map<FnNode, Candidate>): boolean {
    const { a } = this;
    const push = outerOf(n).parent;
    const to = ts.isCallExpression(push) && push.arguments.length === 1 && ts.isExpressionStatement(push.parent) ? skipOuter(push.expression) : undefined;
    const out = to && ts.isPropertyAccessExpression(to) && to.name.text === "push" && ts.isIdentifier(to.expression) ? a.declOf(to.expression) : undefined;
    if (!out || !ts.isVariableDeclaration(out) || !isLocalConst(out) || !out.initializer || !ts.isArrayLiteralExpression(skipOuter(out.initializer)) || (skipOuter(out.initializer) as ts.ArrayLiteralExpression).elements.length) return false;
    const body = push.parent.parent;
    const by = ts.isBlock(body) && body.statements.every((y) => y === push.parent || this.isCount(y, n, body)) ? body.parent : body;
    const x = ts.isForOfStatement(by) && !by.awaitModifier && ts.isVariableDeclarationList(by.initializer) ? by.initializer.declarations[0]!.name : undefined;
    const first = n.arguments[0] && skipOuter(n.arguments[0]);
    if (!x || !ts.isIdentifier(x) || !first || !ts.isIdentifier(first) || a.declOf(first) !== x.parent || by.parent !== out.parent.parent.parent) return false;
    const uses = a.references.of(out).filter((r) => !isInType(r) && skipOuter(to!) !== r.parent);
    const wait = uses.length === 1 ? this.waitOf(uses[0]!, true) : undefined;
    const after = (by.parent as ts.Block).statements[(by.parent as ts.Block).statements.indexOf(by as ts.Statement) + 1];
    // (One that stays async is given to the original of the helper: this is about its synchronous copy.)
    const fns = a.handedTo(n.expression) && this.eachFns(n.expression);
    if (!wait || !after || !isIn(uses[0]!, after) || (!ts.isReturnStatement(after) && !ts.isVariableStatement(after) && !ts.isExpressionStatement(after)) || !fns?.length || around(wait.at).tried) return false;
    if (wait.by && !isAsync(wait.by) && !gives.has(wait.by)) gives.set(wait.by, root);
    const writes = fns.some((f) => f.body && !this.db.isRead(f.body));
    if (writes && this.catcher(wait.at, "given") && !this.runsAll(wait, n)) this.before(root, n, wait.at);
    else for (const f of fns) if (this.amongItems(root, n, f, (by as ts.ForOfStatement).expression)) break;
    return true;
  }
  /** `i++;` or `i += 1;` in the loop `body`, of a `let` that nothing else than the arguments of `n` asks: `let i = 0; for (...) { out.push(fn(x, i)); i++; }`. */
  private isCount(y: ts.Statement, n: ts.CallExpression, body: ts.Node): boolean {
    const e = ts.isExpressionStatement(y) ? skipOuter(y.expression) : undefined;
    const to = e && ts.isPostfixUnaryExpression(e) ? e.operand : e && ts.isBinaryExpression(e) && [K.PlusEqualsToken, K.MinusEqualsToken].includes(e.operatorToken.kind) && ts.isNumericLiteral(e.right) ? e.left : undefined;
    const d = to && ts.isIdentifier(to) ? this.a.declOf(to) : undefined;
    if (!d || !ts.isVariableDeclaration(d) || !d.initializer || !ts.isNumericLiteral(skipOuter(d.initializer)) || d.parent.parent.parent !== body.parent.parent) return false;
    return this.a.references.of(d).every((r) => r === to || n.arguments.includes(r));
  }
  /** Whether what waits becomes `runAll`, which runs every call also after one has failed (held.ts, which has its own item to review). */
  private runsAll(wait: Wait, n: ts.CallExpression): boolean {
    return [wait.at, n].some((x) => ts.isCallExpression(x) && !!this.a.held.runAllOf(x));
  }
  /** What the items of one list do to each other, which go on by turns too; whether the function has to stay as it is. */
  private amongItems(root: Candidate, n: ts.CallExpression, each: FnNode, on = this.listOf(n)): boolean {
    if (!each.body) return false;
    if (!this.db.isOneTurn(each)) {
      const list = this.listOf(n);
      // (Known less by the first: `fits(rule, (r) => r.of === row.of)`, whose function runs what `fits` calls.)
      const known = this.db.among(each, list);
      const does = known.clash ? this.following.among(each, list) : known;
      if (does.clash || (does.given && !list) || this.db.changesTwice(each, list)) {
        this.add(root, n, "calls", `\`${norm(n, 60)}\`, of which an item reads or changes what another one changes: in Convex they go on by turns, one step at each \`await\`, and once synchronous each ends before the next begins, which may read something else. Do them in turn, \`for (const x of ...) await ...\`, or keep what each needs in a variable of its own`, n);
        return true;
      }
      const free = this.db.outOfTurn(each);
      if (free) {
        const { at, table } = free;
        this.add(root, n, "calls", `\`${norm(n, 60)}\`, of which an item writes a row of one of several tables (\`${norm(at, 60)}\`, ${this.a.where(at)}), and a trigger of one of them reads or changes ${table === "*" ? "what may be another" : `\`${table}\``}, which has none: in Convex only the writes that have a trigger wait for each other, so the others are done before it runs, and once synchronous each write ends, with its triggers, before the next begins. Do them in turn, \`for (const x of ...) await ...\`, in the order that is meant`, n);
        return true;
      }
      const other = this.db.otherLoad(each);
      if (other) {
        this.add(root, n, "calls", `\`${norm(n, 60)}\`, and ${whoFirst(other)}`, n);
        return true;
      }
      if (does.adds || does.given) this.items.set(n, { root, ...does });
    }
    const shared = this.db.sharedRead(each, on);
    if (shared.length) this.shared.set(n, { root, shared });
    const [rows] = this.db.rowsApart(each).filter((x) => !shared.some((y) => !y.own && (y.table === x.table || y.table === "*")));
    if (rows) this.rows.set(skipOuter(n), { root, table: rows.table, at: rows.at });
    return false;
  }
  /**
   * `try { await Promise.all([row(ctx), guard(ctx)]) } catch (e) { ... e ... }`: the error that it gets is that of the first
   * to fail in Convex, and of the first of the list once they are synchronous. (Without a `catch` there, the caller gets it:
   * docs/migrate-from-convex.md.)
   */
  private errors(root: Candidate, at: ts.Node, list: ts.Expression): void {
    if (this.failing.has(at)) return;
    const by = this.errorRead(at);
    const fail: ts.Node[] = [];
    const look = (e: ts.Expression, as?: ts.Node): void => {
      const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
      const filled = this.a.held.filledOf(x);
      if (filled) return filled.items.forEach((y) => look(y));
      const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
      if (init) return look(init, x);
      if (ts.isArrayLiteralExpression(x)) return x.elements.forEach((y) => look(y));
      const each = ts.isCallExpression(x) ? this.eachIn(x) : undefined;
      if (each?.length ? each.some((f) => (f.body ? this.db.mayFail(f.body) : this.db.mayFail(x))) : this.db.mayFail(x)) fail.push(as ?? x, ...(each?.length ? [as ?? x] : []));
    };
    look(list);
    if (fail.length < 2) return;
    const both: [ts.Node, ts.Node] = [fail[0]!, fail[1]!];
    if (by) this.failing.set(at, { root, fail: both, by });
    else this.unread.set(at, { root, fail: both });
  }
  /** The lists that may fail twice, of which nothing in the same function looks at the error. */
  private readonly unread = new Map<ts.Node, { root: Candidate; fail: [ts.Node, ts.Node] }>();
  /** The loads that are put in a cache while they go on (`isPutAway`). */
  private readonly putAway = new Set<ts.Node>();
  /** What looks at an error that comes out of `n`, in a function that calls the one of `n`, where that is by a load of `putAway`. */
  private readFurther(n: ts.Node, isBy = false, seen = [new Set<ts.Node>(), new Set<ts.Node>()] as const): ts.Node | undefined {
    const { fn } = around(n);
    const mine = seen[isBy ? 1 : 0];
    if (!isFnNode(fn) || mine.has(fn) || (this.a.candidates.get(fn)?.role === "handler" && !this.a.declName(fn))) return undefined;
    mine.add(fn);
    for (const e of this.a.callers.records.ends(fn)) {
      const call = outerOf(e.at).parent;
      const at = e.call && ts.isCallExpression(call) ? call : e.at;
      const is = isBy || this.putAway.has(at);
      const by = this.errorRead(at);
      const found = by ? (is ? by : undefined) : this.readFurther(at, is, seen);
      if (found) return found;
    }
    return undefined;
  }
  /** What gets the error of the Promise at `at`, in the same function, and looks at it or hands it on. */
  private errorRead(at: ts.Node): ts.Node | undefined {
    const uses = (f: ts.Node, name: ts.BindingName | undefined): boolean => {
      const isIt = (n: ts.Node): boolean => (ts.isIdentifier(n) && n !== name && n.text === (name as ts.Identifier).text && this.a.declOf(n) === name!.parent) || !!ts.forEachChild(n, (x) => isIt(x) || undefined);
      return !!name && (!ts.isIdentifier(name) || isIt(f));
    };
    for (let n = at; n.parent && !isOwnRun(n); n = n.parent) {
      const p = n.parent;
      const call = ts.isPropertyAccessExpression(p) && p.expression === n && isSettle(outerOf(p).parent) ? (outerOf(p).parent as ts.CallExpression) : undefined;
      const h = call && (p as ts.PropertyAccessExpression).name.text !== "finally" ? call.arguments[(p as ts.PropertyAccessExpression).name.text === "catch" ? 0 : 1] : undefined;
      if (h) {
        const f = this.a.callbackOf(h);
        return !f?.body || uses(f.body, paramsOf(f)[0]?.name) ? h : undefined;
      }
      if (ts.isTryStatement(p) && p.tryBlock === n && p.catchClause) return uses(p.catchClause.block, p.catchClause.variableDeclaration?.name) ? p.catchClause : undefined;
    }
    return undefined;
  }
  /** In Convex, the calls of a list go on by turns. */
  private turns(root: Candidate, n: ts.CallExpression, others: readonly ts.Expression[]): void {
    if (this.db.isAtOnce(n)) return;
    const mine = this.db.of(n);
    for (const x of others) {
      const y = skipOuter(x);
      // (One that comes first and is done at once; and of two calls that clash, the first says so.)
      if (x.end <= n.pos && (this.db.isAtOnce(x) || (ts.isCallExpression(y) && this.isStarted(y)))) continue;
      const other = (ts.isIdentifier(x) && this.a.constInit(x)) || x;
      if (this.db.takeTurns(n, x)) continue;
      const both = this.db.bothAdd(n, other);
      if (both) this.adds.set(both, { root, n, x });
      if (clash(mine, this.db.of(other))) return this.add(root, n, "calls", `\`${norm(n, 60)}\` beside \`${norm(x, 60)}\`, and one reads or changes what the other writes: in Convex they go on by turns, one step at each \`await\`, and once synchronous the first ends before the second begins, which may read something else. Await each in turn, in the order that is meant`, n);
      const [one, two] = x.end <= n.pos ? [other, n] : [n, other];
      const table = this.db.rowsOfBoth(one, two);
      if (table) this.rows.set(listed(one), { root, table, at: listed(one), by: listed(two) });
      const load = this.db.otherLoad(n, other);
      if (load) return this.add(root, n, "calls", `\`${norm(n, 60)}\` beside \`${norm(x, 60)}\`, and ${whoFirst(load)}`, n);
    }
  }
  private dropped(root: Candidate, n: ts.CallExpression, at: ts.Node): void {
    if (this.isSafe(n)) return;
    if (this.a.held.startsLoad(n)) return this.add(root, n, "calls", `\`${norm(n, 60)}\` without waiting for it, and it starts what a cache keeps for whoever asks next: they wait for the same load in Convex, and get its error where they do, and once synchronous it ends, or fails, here. Await it`, n);
    if (around(n).tried) return this.missed(root, n);
    const on = isSettle(n) ? skipOuter((skipOuter(n.expression) as ts.PropertyAccessExpression).expression) : undefined;
    if (on && this.holds(on)) return this.add(root, n, "calls", `\`${norm(n, 60)}\` without waiting for it, on what a cache keeps: that is a value once synchronous, and has no \`.then\`. Await it, and go on with what it gives`, n);
    const catcher = this.catcher(at);
    if (catcher) this.add(root, n, "calls", `\`${norm(n, 60)}\` without waiting for it: its error goes nowhere, and once synchronous it may be caught (${this.a.where(catcher)}). Await it, in a \`try\` if it may fail`, n);
    else if (!this.db.isAtOnce(n) && !this.db.isRead(n)) this.add(root, n, "calls", `\`${norm(n, 60)}\` without waiting for it, and it changes something: in Convex what comes after it runs before it ends, and once synchronous after it. Await it, where it is meant to be done`, n);
  }
  /** `const p = call`, or a `const` of a list with it. */
  private kept(root: Candidate, n: ts.CallExpression, d: ts.VariableDeclaration, isList: boolean, gives: Map<FnNode, Candidate>): void {
    const uses = this.a.references.of(d).filter((r) => !isInType(r));
    if (!uses.length) return this.dropped(root, n, d);
    const block = d.parent.parent.parent;
    let isDone = this.isSafe(n);
    // (A variable that is asked whether it was called, or put in a cache: held.ts writes that, and answers for what is between.)
    if (!isList && uses.some((r) => this.a.held.keeps(outerOf(r).parent, outerOf(r)) || (!this.waitOf(r, false) && this.a.held.answers(r)))) {
      for (const r of uses) this.taken(r, r, root, gives);
      return;
    }
    for (const r of [...uses].sort((x, y) => x.pos - y.pos)) {
      const wait = this.waitOf(r, isList);
      const at = outerOf(r).parent;
      if (!wait) return this.uses(root, n, ts.isExpression(at) && !ts.isArrayLiteralExpression(at) ? at : r, this.isAsked(r));
      for (let x: ts.Node = r.parent; x !== block; x = x.parent) if (!isStep(x)) return this.uses(root, n, at, false);
      if (!isDone) {
        const other = this.between(n, r, block);
        const load = other && this.db.otherLoad(n, other);
        if (load) return this.add(root, n, "uses", `\`${norm(other, 60)}\` between \`${norm(n, 60)}\` and what waits for it, and ${whoFirst(load)}`, n);
        if (other) return this.before(root, n, other);
        isDone = isCertain(r, block);
      }
      this.waited(root, n, r, wait, gives);
    }
    if (this.isSafe(n)) return;
    // (In a `try` whose `catch` throws all of it again, and gets it there and here.)
    const { tried } = around(n);
    const throws = uses.some((r) => this.waitsBetween(n, r, block)) ? "same" : "given";
    if (tried && (this.catcher(n, throws) || uses.some((r) => around(r).tried !== tried))) return this.before(root, n, d);
    const catcher = this.catcher(d, throws);
    if (catcher) this.add(root, n, "calls", `\`${norm(n, 60)}\` and waits for it later: once synchronous its error comes sooner, and it may be caught (${this.a.where(catcher)}). Call it where it is awaited`, n);
  }

  /** Whether `e` reads what a cache or a variable keeps of such calls, which held.ts and caches.ts follow. */
  private holds(e: ts.Expression): boolean {
    const { held, caches } = this.a;
    if (ts.isCallExpression(e) || ts.isPropertyAccessExpression(e)) return !!caches.readBy(e) && !caches.readBy(e)!.fail && writeOf(outerOf(e) as ts.Expression) === undefined;
    if (!ts.isIdentifier(e) || (ts.isPropertyAccessExpression(e.parent) && e.parent.name === e)) return false;
    const d = this.a.declOf(e);
    return !!d && ts.isVariableDeclaration(d) && d.name !== e && writeOf(outerOf(e) as ts.Expression) === undefined && !(isLocalConst(d) && !this.isTaken(d)) && held.isFollowed(d) && !!held.leavesOf(d)?.some((x) => this.wasGiven(skipOuter(x)));
  }
  /** Whether `x` gave a Promise: a call that is synchronous now, one of a function that is given, a read of a cache. */
  private wasGiven(x: ts.Expression): boolean {
    return !!this.a.caches.readBy(x) || (ts.isCallExpression(x) && (this.isStarted(x) || !!this.a.handedTo(x.expression)?.length));
  }
  /** `const p = cache.get(id)`: of a call that is kept there (the calls of a `const p = call` are asked in `kept`). */
  private isTaken(d: ts.VariableDeclaration): boolean {
    return !!this.a.held.leavesOf(d)?.some((x) => this.a.caches.readBy(x));
  }
  /** What is done with a Promise that was kept: waited for, kept again, or asked whether it is there in a way that is rewritten. */
  private taken(e: ts.Expression, x: ts.Expression, root: Candidate, gives: Map<FnNode, Candidate>): void {
    const { held } = this.a;
    const isList = ts.isCallExpression(e) && ts.isPropertyAccessExpression(skipOuter(e.expression)) && (skipOuter(e.expression) as ts.PropertyAccessExpression).name.text === "values";
    const from = isList ? outerOf(x).parent : undefined;
    const isCopy = !!from && ts.isCallExpression(from) && from.arguments.length === 1 && !!this.a.arrayFrom(from);
    const wait = this.waitOf(isCopy ? from : x, isList);
    if (wait) {
      if (wait.by && !isAsync(wait.by) && !gives.has(wait.by)) gives.set(wait.by, root);
      return;
    }
    const y = isList ? outerOf(x) : wholeOf(x);
    const p = y.parent;
    const goesOn = (): void => (ts.isBinaryExpression(p) && !ts.isExpressionStatement(outerOf(p).parent) ? this.taken(e, p as ts.Expression, root, gives) : undefined);
    if (held.keeps(p, y)) return goesOn();
    if (!isList && held.answers(y as ts.Expression)) return ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind) && p.operatorToken.kind !== K.AmpersandAmpersandToken && !testOf(y as ts.Expression) ? goesOn() : undefined;
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p) || (ts.isPropertyAccessExpression(p) && isSettle(p.parent))) return;
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && (held.isFollowed(p) || !this.a.references.of(p).length)) return;
    this.uses(root, e, ts.isIfStatement(p) || ts.isTemplateSpan(p) || !ts.isExpression(p) ? y : p, asks(p, y));
  }
  /** Whether one of `ends`, or a later read of the entry it is put in, waits for `n` next: with nothing between that could tell. */
  isNext(e: ts.Expression, ends: readonly ts.Expression[]): boolean {
    const n = skipOuter(e) as ts.CallExpression;
    const { fn, tried } = around(n);
    const body = isFnNode(fn) ? fn.body : undefined;
    return [...ends, ...this.readsAfter(n, body)].some((x) => isIn(n, x) || (!!body && around(x).fn === fn && around(x).tried === tried && x.pos >= n.end && !this.between(n, x, body)));
  }
  /** What an element of a `Promise.all` whose failure is caught changes that it did not make itself. */
  changesOf(n: ts.Node): Iterable<ts.Node | string> {
    return this.following.of(n).changes.keys();
  }
  /** What `n` runs of which it is not known what it does: the first such place, to name. */
  unknownIn(n: ts.Node, db: Database = this.db): string {
    const at = db.of(isFnNode(n) ? (n.body ?? n) : n).unknown;
    return at ? `\`${norm(at, 50)}\` (${this.a.where(at)})` : "";
  }
  /** The same of an element of a `Promise.all` whose failure is caught. */
  unknownInCaught(n: ts.Node): string {
    const at = this.following.of(isFnNode(n) ? (n.body ?? n) : n).lost;
    return at ? `\`${norm(at, 50)}\` (${this.a.where(at)})` : this.unknownIn(n, this.following);
  }
  /** What `n` changes, as an item says it: the place that is not known, a table, a variable. */
  private what(n: ts.Node, does = this.db.of(n)): string {
    const at = this.unknownIn(n);
    if (at) return `, or may: what ${at} does is not known`;
    const { writes, changes } = does;
    const [table] = writes;
    const [d] = changes.keys();
    return table !== undefined ? ` (it writes \`${table}\`)` : d && typeof d !== "string" ? ` (\`${norm(d, 50)}\`, ${this.a.where(d)})` : "";
  }
  addsOnly(n: ts.Node): boolean {
    return this.following.addsOnly(n);
  }
  /** The one function that `callee` calls, when nothing in the app puts another in its place. */
  only(callee: ts.Expression): FnNode | undefined {
    return this.db.only(callee);
  }
  claimsOf(n: ts.Node): Claims | undefined {
    return this.following.claimsOf(n);
  }
  leavesCtx(n: ts.Node, claims?: Claims): boolean {
    return this.following.leavesCtx(n, claims);
  }
  keepsCtx(n: ts.Node, claims?: Claims): ts.Node | undefined {
    return this.following.keepsCtx(n, claims);
  }
  ofPackage(n: ts.Node): ts.Node | undefined {
    return this.following.ofPackage(n);
  }
  /** Whether Convex does `n` whole where it is called too: a call on the ctx. Only its error comes later. */
  isAtOnce(n: ts.Expression): boolean {
    return this.db.isAtOnce(n);
  }
  /** Whether what the call `n` runs is not found, or not all of it. */
  isOpen(n: ts.Node): boolean {
    return this.db.runsOf(n).open.includes(n);
  }
  /** What `n` reads, writes and changes as it runs. */
  touches(n: ts.Node): Touches {
    return this.db.of(n);
  }
  /** Where a method of every `Map` may get another in its place. */
  changesMaps(): ts.Node | undefined {
    return this.db.changesMaps();
  }
  /** The same, without the variables that each run of it has for itself. */
  outside(n: ts.Node): Touches {
    return this.db.outside(n);
  }
  /** Whether `n` only reads, and what it reads besides tables cannot be changed. */
  onlyReads(n: ts.Node): boolean {
    return this.db.isRead(n) && !this.db.of(n).sees.size;
  }
  /** Why what those of a list get from a cache goes by who asks it first, of all that `n` runs with them. */
  firstLoad(list: readonly ts.Node[], n: ts.Node): Other | undefined {
    return this.db.firstLoad(list, n);
  }
  /** Whether what `x` runs may change something that `n` reads, but a table. */
  goesBy(n: ts.Node, x: ts.Node): boolean {
    const none = { reads: new Set<string>(), writes: new Set<string>() };
    const { sees, asks = false } = this.outside(n);
    const does = this.outside(isFnNode(x) ? (x.body ?? x) : x);
    return (sees.size > 0 || asks) && (isCounting({ sees }, does) || clash({ ...none, changes: new Map(), sees, asks }, { ...none, changes: does.changes, sees: new Set(), ...(does.changesGiven ? { changesGiven: does.changesGiven } : {}) }) || this.db.meet(n, isFnNode(x) ? (x.body ?? x) : x));
  }
  /** Whether what `x` runs may write a table that `n` reads. */
  isWrittenBy(n: ts.Node, x: ts.Node): boolean {
    return clash(this.db.of(n), { reads: new Set(), writes: this.db.of(isFnNode(x) ? (x.body ?? x) : x).writes, changes: new Map(), sees: new Set() });
  }
  /** Why it matters when `n` runs; undefined: it only reads, and nothing changes what it reads. */
  whyNot(n: ts.Expression): string | undefined {
    const does = this.db.outside(n);
    if (does.writes.size || does.changes.size) return `it changes something${this.what(n, does)}`;
    if (does.sees.size) return "it reads what may be changed";
    if (!does.reads.size) return undefined;
    for (const by of this.writers(n)) {
      if (!by) return "what else runs with it is not known";
      if (clash(does, { reads: new Set(), writes: this.db.of(by.body ?? by).writes, changes: new Map(), sees: new Set() })) return `it reads a table that ${this.a.nameOf(by)} (${this.a.where(by)}) writes`;
    }
    return undefined;
  }
  /** The mutations that may run `n`, and an `undefined` for the callers that are not seen. */
  private writers(n: ts.Node): Array<FnNode | undefined> {
    // (A query cannot write, whatever it calls.)
    return this.runsOf(n).flatMap((c) => (c?.kind === "query" ? [] : [c?.node]));
  }
  /** Whether nothing but a query or a mutation runs `n`: not an action, nor what the module does as it loads. */
  isInRun(n: ts.Node): boolean {
    const all = this.runsOf(n);
    return all.length > 0 && !all.includes(undefined);
  }
  /** The queries and the mutations that may run `n`, and an `undefined` for the callers that are not seen, or are neither. */
  private runsOf(n: ts.Node): Array<Candidate | undefined> {
    const out: Array<Candidate | undefined> = [];
    const seen = new Set<ts.Node>();
    const climb = (f: ts.Node): void => {
      if (seen.has(f)) return;
      seen.add(f);
      if (ts.isSourceFile(f)) return void out.push(undefined); // (what the module calls as it loads may keep it)
      const c = isFnNode(f) ? this.a.candidates.get(f) : undefined;
      if (c?.role === "handler") {
        out.push(c);
        // (`mutation({ handler: go })`: and who calls `go` by its name.)
        const calls = this.a.held.callsTo(c.node);
        if (!calls) out.push(undefined);
        for (const x of calls ?? []) climb(runOf(x));
        return;
      }
      const up = runOf(f);
      if (isFnNode(up)) return climb(up);
      const uses = isFnNode(f) ? this.a.usesOf(f) : null;
      if (!uses) out.push(undefined);
      else for (const u of uses) climb(runOf(u));
    };
    climb(runOf(n));
    return out;
  }

  /** `if (!cache.has(id)) cache.set(id, load(ctx, id)); return cache.get(id)!;`: where what it put there is read again, and waited for. */
  private readsAfter(n: ts.CallExpression, body: ts.Node | undefined): ts.Expression[] {
    const y = wholeOf(n);
    const c = this.a.caches.storedIn(y.parent, y);
    const key = ts.isCallExpression(y.parent) ? y.parent.arguments[0]?.getText() : undefined;
    const out: ts.Expression[] = [];
    const visit = (x: ts.Node): void => {
      if (isFnNode(x)) return;
      if (ts.isExpression(x) && this.a.caches.readBy(x) === c && (ts.isCallExpression(x) ? x.arguments[0]?.getText() : undefined) === key && this.waitOf(x, false)) out.push(x);
      ts.forEachChild(x, visit);
    };
    if (c && body) ts.forEachChild(body, visit);
    return out;
  }
  /** `ids.forEach((id) => { cache.set(id, load(ctx, id)); })`: an error there comes out of the call of `forEach`. */
  private outOfEach(n: ts.Node): ts.Node {
    const { fn, tried } = around(n);
    const call = outerOf(fn).parent;
    if (tried || !isFnNode(fn) || isAsync(fn) || !ts.isCallExpression(call) || methodOf(call, fn) !== "forEach") return n;
    return this.isArray((skipOuter(call.expression) as ts.PropertyAccessExpression).expression, "forEach") ? this.outOfEach(call) : n;
  }

  /** `ctx.auth`: it does not fail, and has nothing to do with the database. (And what is given to `Promise.resolve` is asked itself.) */
  isSafe(n: ts.CallExpression): boolean {
    return !isSettle(n) && (this.a.chain(n)?.[1] === "auth" || ["resolve", "reject"].includes(this.a.promiseStatic(n) ?? ""));
  }
  /** The first thing that runs after `n` and before `end` that is not known to leave no trace. */
  private between(n: ts.CallExpression, end: ts.Node, block: ts.Node): ts.Node | undefined {
    const to = end.getStart();
    const visit = (x: ts.Node): ts.Node | undefined => {
      if (x.end <= n.end || x.getStart() >= to) return undefined;
      if (x.getStart() >= n.end && x.end <= to) return this.isStill(x, n) && (this.db.isAtOnce(n) || ((!clash(this.db.of(n), this.db.of(x)) || this.isPutAway(x, n)) && !this.db.otherLoad(n, x))) ? undefined : x;
      // (`const [a, b] = await ...`: the names come after what they are given.)
      return ts.isVariableDeclaration(x) ? visit(x.initializer!) : ts.forEachChild(x, visit);
    };
    return visit(block);
  }
  /**
   * `cache.set(key, pending);` beside a call `n` that changes nothing but variables that each run of it has for itself. A `Map` that is
   * followed gets two references there: it reads nothing of what is made in `n`, which is all that could tell how far that went.
   */
  private isPutAway(x: ts.Node, n: ts.CallExpression): boolean {
    const put = ts.isExpressionStatement(x) ? skipOuter(x.expression) : x;
    if (!ts.isCallExpression(put) || put.arguments.length !== 2 || !this.a.caches.storedIn(put, put.arguments[1]!)) return false;
    // (`Map` may be the name of a class of the app's, whose `set` does what it likes.)
    const by = this.a.checker.getResolvedSignature(put)?.declaration;
    if (!by || !this.a.program.isSourceFileDefaultLibrary(by.getSourceFile())) return false;
    // (A name that nothing gives another value: `row.id` may be one of an object that `n` changes, or that runs something.)
    const isFixed = (e: ts.Expression): boolean => {
      const d = ts.isIdentifier(skipOuter(e)) ? this.a.declOf(skipOuter(e)) : undefined;
      return !!d && (ts.isParameter(d) || ts.isVariableDeclaration(d)) && !this.a.reassigned(d);
    };
    const is = put.arguments.every(isFixed) && !this.db.outside(n).changes.size;
    if (is) this.putAway.add(n);
    return is;
  }
  /** Whether `x`, that runs while `n` does, only reads, and `n` does not write. */
  private isStill(x: ts.Node, n: ts.CallExpression): boolean {
    const to = (y: ts.Node): boolean => this.isStill(y, n);
    if (ts.isTypeNode(x) || (ts.isToken(x) && !ts.isExpression(x))) return true; // (no code)
    if (ts.isExpressionStatement(x)) return this.isPut(x.expression);
    if (ts.isVariableStatement(x)) return to(x.declarationList);
    if (ts.isVariableDeclarationList(x)) return !!(x.flags & ts.NodeFlags.Const) && !(x.flags & ts.NodeFlags.Using) && x.declarations.every(to);
    if (ts.isVariableDeclaration(x)) return isPlainName(x.name) && !!x.initializer && to(x.initializer);
    if (!ts.isExpression(x)) return ts.isPropertyAssignment(x) && !ts.isComputedPropertyName(x.name) ? to(x.initializer) : ts.isShorthandPropertyAssignment(x);
    const e = skipOuter(x);
    if (ts.isIdentifier(e) || ts.isLiteralExpression(e) || [K.ThisKeyword, K.NullKeyword, K.TrueKeyword, K.FalseKeyword].includes(e.kind)) return true;
    if (ts.isAwaitExpression(e) || ts.isPropertyAccessExpression(e)) return to(e.expression);
    if (ts.isElementAccessExpression(e)) return to(e.expression) && to(e.argumentExpression);
    if (ts.isArrayLiteralExpression(e)) return e.elements.every(to);
    if (ts.isObjectLiteralExpression(e)) return e.properties.every(to);
    if (!ts.isCallExpression(e)) return false;
    // (Of one that is made at once, all that is asked is that nothing else is done.)
    const isList = this.isStartedList(e) && this.isMap(e);
    if (!this.db.isRead(e) || !(this.db.isAtOnce(e) || this.isStarted(e) || isList)) return false;
    if (this.db.of(e).reads.size && !this.db.isAtOnce(n) && this.db.of(n).writes.size) return false;
    return this.db.isAtOnce(e) || (isList ? to(this.listOf(e)!) : e.arguments.every(to));
  }

  /** `cache.set(id, p)`, `last = p`: of what is followed. And `run.books ??= new Map()`, the map of a cache where there is none yet. */
  private isPut(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (ts.isBinaryExpression(x) && (x.operatorToken.kind === K.QuestionQuestionEqualsToken || x.operatorToken.kind === K.BarBarEqualsToken) && this.a.caches.isOwnMap(x)) return true;
    const y = ts.isCallExpression(x) ? x.arguments[1] : ts.isBinaryExpression(x) ? x.right : undefined;
    const isName = (z: ts.Expression): boolean => ts.isIdentifier(skipOuter(z)) || ts.isStringLiteralLike(skipOuter(z)) || (ts.isPropertyAccessExpression(skipOuter(z)) && isName((skipOuter(z) as ts.PropertyAccessExpression).expression));
    return !!y && this.a.held.keeps(x, y) && isName(y) && (!ts.isCallExpression(x) || isName(x.arguments[0]!));
  }

  private readonly caught = { same: new Map<ts.Node, ts.Node | undefined>(), given: new Map<ts.Node, ts.Node | undefined>() };
  /**
   * Where an error of the code at `n` may be caught, or is not known not to be: a `try`, or a call that does not just wait.
   * One whose `catch` throws again is none: `any` error, where in Convex the same `catch` gets it; only the `same` one that it is
   * given where something else is waited for while the call goes on (its error then skips every `catch`, and is seen as it is).
   */
  private catcher(n: ts.Node, throws: "given" | "same" = "same"): ts.Node | undefined {
    const caught = this.caught[throws];
    let { fn, tried } = around(n);
    for (let x = n; tried; x = tried, { fn, tried } = around(tried)) if (!isIn(x, tried.tryBlock) || !(this.throwsIt(tried) || (throws === "given" && this.passesOn(tried)))) return tried;
    if (!caught.has(fn)) {
      caught.set(fn, undefined); // (one that calls itself: as the other calls)
      caught.set(fn, this.catcherOf(fn, throws));
    }
    return caught.get(fn);
  }
  /** Whether something may be waited for in `block` after `n` started and before `r` is. */
  private waitsBetween(n: ts.Node, r: ts.Node, block: ts.Node): boolean {
    let from = n.end;
    for (let x = n.parent; x && x !== block; x = x.parent) if (ts.isIterationStatement(x, false)) from = Math.min(from, x.pos);
    let is = false;
    const visit = (x: ts.Node): void => {
      if (is || isFnNode(x) || x.end <= from || x.pos >= r.pos) return;
      const waits = ts.isAwaitExpression(x) || ts.isYieldExpression(x) || (ts.isForOfStatement(x) && !!x.awaitModifier);
      if (waits && !isIn(r, x) && !isIn(n, x)) is = true;
      ts.forEachChild(x, visit);
    };
    visit(block);
    return is;
  }
  /**
   * Whether a `try` lets each error go on, and nobody can tell there what else still ran: its `catch` throws whatever it is
   * given, and reads nothing that may change, in the database or out of it.
   */
  private passesOn(t: ts.TryStatement): boolean {
    if (!t.catchClause || t.finallyBlock || !this.a.held.rethrows(t.catchClause.block)) return false;
    const { reads, sees } = this.db.of(t.catchClause.block);
    // (`any`: what is caught may be anything that was thrown, and is what the `catch` gets here too.)
    return !reads.size && [...sees].every((d) => (d === "any" ? this.seesItself(t.catchClause!) : typeof d !== "string" && isIn(d, t.catchClause!)));
  }
  /** Whether a `catch`, with all that it calls, names no variable but its own, what it gives them, and constants with a fixed value. */
  private seesItself(clause: ts.CatchClause): boolean {
    const { a } = this;
    const all = new Set<ts.Node>([clause]);
    let is = true;
    const isFixed = (d: ts.Declaration): boolean => {
      const init = ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const ? d.initializer && skipOuter(d.initializer) : undefined;
      return !!init && (ts.isLiteralExpression(init) || isFnNode(init));
    };
    for (const of of all) {
      const visit = (x: ts.Node): void => {
        if (!is || ts.isTypeNode(x)) return;
        if (x.kind === K.ThisKeyword || (ts.isIdentifier(x) && ["globalThis", "global", "window", "self", "arguments"].includes(x.text))) is = false;
        if (ts.isCallExpression(x)) {
          const fs = a.runsAt(x.expression);
          if (fs) fs.forEach((f) => all.add(f));
          else if (a.mayBeOwn(x.expression)) is = false;
        }
        const d = ts.isIdentifier(x) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x) && !(ts.isPropertyAssignment(x.parent) && x.parent.name === x) ? a.declOf(x) : undefined;
        if (d && a.inProject(d) && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) && !isIn(d, of) && !isFixed(d)) is = false;
        ts.forEachChild(x, visit);
      };
      visit(of);
    }
    return is;
  }
  /**
   * Whether a `catch` throws the very error that it is given, after nothing but lines on the console: not another
   * (`throw new Error("wrapped " + e.message)`).
   */
  private throwsIt(t: ts.TryStatement): boolean {
    const c = t.catchClause;
    const d = c?.variableDeclaration;
    if (!c || !d || !ts.isIdentifier(d.name) || t.finallyBlock || this.a.reassigned(d)) return false;
    const last = c.block.statements.at(-1);
    const isIt = (e: ts.Expression | undefined): boolean => !!e && ts.isIdentifier(skipOuter(e)) && this.a.declOf(skipOuter(e) as ts.Identifier) === d;
    if (!last || !ts.isThrowStatement(last) || !isIt(last.expression)) return false;
    // (Fixed text, and what the error says of itself.)
    const isText = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      if (ts.isLiteralExpression(x) || isIt(x)) return true;
      if (ts.isPropertyAccessExpression(x)) return isIt(x.expression) && ["message", "name", "stack"].includes(x.name.text);
      if (ts.isBinaryExpression(x)) return x.operatorToken.kind === K.PlusToken && isText(x.left) && isText(x.right);
      return ts.isTemplateExpression(x) && x.templateSpans.every((y) => isText(y.expression));
    };
    return c.block.statements.slice(0, -1).every((y) => {
      const x = ts.isExpressionStatement(y) ? skipOuter(y.expression) : undefined;
      const callee = x && ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
      return !!callee && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "console" && this.a.isGlobal(callee.expression) && (x as ts.CallExpression).arguments.every(isText);
    });
  }
  private catcherOf(fn: ts.Node, throws: "given" | "same"): ts.Node | undefined {
    if (!isFnNode(fn)) return fn;
    const isHandler = this.a.candidates.get(fn)?.role === "handler";
    if (isHandler && !this.a.declName(fn)) return undefined; // (the end of the query or the mutation)
    let given = 0;
    for (const e of this.a.callers.records.ends(fn)) {
      const call = outerOf(e.at).parent;
      const made = this.madeBy(e.at);
      if (!made && (!e.call || !ts.isCallExpression(call))) {
        if (isHandler && !given++) continue; // (where it is registered)
        return e.at;
      }
      const each = made ? (this.a.asyncMapOf(made) ? undefined : "from") : methodOf(call as ts.CallExpression, e.at);
      const wait = each && !this.isMap(call as ts.CallExpression) ? undefined : this.waitOf(call, !!each);
      if (!wait || wait.list) return call;
      const up = this.catcher(wait.at, throws);
      if (up) return up;
    }
    return undefined;
  }

  // ------------------------------------------------------------------------------------------------- the items

  private uses(root: Candidate, n: ts.Expression, at: ts.Node, isTested: boolean, differs?: string): void {
    const [on, where] = this.placed(root, n, at);
    if (differs) return this.add(root, on, "uses", `\`${norm(at, 60)}\`${where} without waiting for \`${norm(n, 60)}\`: ${differs}. Await it before, in a line of its own`, n);
    this.add(root, on, "uses", `\`${norm(at, 60)}\`${where} without waiting for \`${norm(n, 60)}\`: it is a Promise there, ${isTested ? "always truthy, and once synchronous it is the value. Await it first, and test what it gives" : "and what is done with it is not followed. Await it first, and use what it gives"}`, n);
  }
  private before(root: Candidate, n: ts.CallExpression, at: ts.Node): void {
    const [on, where] = this.placed(root, n, at);
    if (norm(at, 60) === norm(n, 60)) return this.add(root, on, "starts", `\`${norm(n, 60)}\`${where}, and more runs before it is waited for: once synchronous, its error would come before that, and what it writes. Await it there, or call it where it is awaited`, n);
    this.add(root, on, "uses", `\`${norm(at, 60)}\`${where} between \`${norm(n, 60)}\` and what waits for it: once synchronous, its error would come before that, and what it writes. Await it there, or call it where it is awaited`, n);
  }
  private missed(root: Candidate, n: ts.CallExpression): void {
    this.add(root, n, "calls", `\`${norm(n, 60)}\` inside a \`try\` that does not wait for it: its error skips that \`try\`, and once synchronous would reach it. Await it there, or call it outside the \`try\``, n);
  }
  /** What the item is at, and how it says where that is. */
  private placed(root: Candidate, n: ts.Node, at: ts.Node): [ts.Node, string] {
    const isHere = isIn(at, root.node);
    return [isHere ? at : n, at === n || (isHere && this.a.line(at) === this.a.line(n)) ? "" : ` (${isHere ? `line ${this.a.line(at)}` : this.a.where(at)})`];
  }
  /** `tools.note(ctx);`, in what is synchronous now: nothing says that it does not go on (left.ts). */
  private unwatched(): void {
    const { a } = this;
    if (a.typeless) return;
    const left = new LeftUnderWay(a, this.db, undefined, 0, true);
    for (const c of a.candidates.values()) {
      if (!a.sync.has(c.node)) continue;
      forEachDirect(c.node, (n) => {
        const what = ts.isCallExpression(n) || ts.isNewExpression(n) ? left.unwatched(n) : undefined;
        if (what) a.find(n, "review", "left-under-way", `${rootOf(c).name}: ${what}`);
      });
    }
  }
  /** Once all is settled: the lists that converted, of which the items read what the others write. */
  report(): void {
    this.unwatched();
    for (const [set, { root, n, x }] of this.adds)
      if (this.a.sync.has(root.node)) this.a.find(n, "review", "parallel-writes", `${root.name}: \`${norm(n, 60)}\` and \`${norm(x, 60)}\` add to one \`Set\` (${this.a.where(set)}): in Convex they go on by turns, and now all that the first adds comes before what the second adds. It holds the same; check that nothing depends on its order`);
    const say = (root: Candidate, at: ts.Node, code: string, what: string): void => void (this.a.sync.has(root.node) && this.a.find(at, "review", code, `${root.name}: ${what}`));
    for (const [list, { root, shared }] of this.shared) for (const { read, table, isWrite, own } of shared) {
      if (own) {
        say(root, read, "parallel-writes", `each item of \`${norm(list, 40)}\` reads its own row (\`${norm(read, 60)}\`), and writes it by what it read (\`${norm(own.write, 60)}\`), or answers by it: if \`${norm(own.given, 40)}\` has one id twice, in Convex both read the row before either wrote, and now the second sees what the first wrote. Go over \`[...new Set(${norm(own.given, 40)})]\`, or refuse a list that has one twice`);
        continue;
      }
      const component = table.startsWith("_component:") ? table.slice("_component:".length) : undefined;
      if (component) {
        say(root, read, "parallel-writes", `each item of \`${norm(list, 40)}\` calls ${component} more than once, or after a wait that not all of them have${read === list ? "" : ` (\`${norm(read, 60)}\`)`}: in Convex they go on by turns, one step at each \`await\`, and now each ends before the next begins, so another item may be the one that gets what is left of a limit, or comes first. Check that this is what is meant`);
        continue;
      }
      const t = table === "*" ? "a table that is not known here" : `\`${table}\``;
      say(root, read, "parallel-writes", isWrite
        ? `\`${norm(read, 60)}\` changes a row of ${t} for each item of \`${norm(list, 40)}\`, by an id that two of them may have: in Convex they go on by turns, and now each ends before the next begins, so the last of the list has the last word. Check that this is what is meant`
        : `\`${norm(read, 60)}\` reads ${t}, which \`${norm(list, 40)}\` also writes for each item: in Convex the items read before any of them wrote, and now each sees what the ones before it wrote. It differs only when two items are about the same row. Check that this is what is meant`);
    }
    for (const [list, { root, table, at, by }] of this.rows)
      say(root, at.getSourceFile() === list.getSourceFile() ? at : list, "parallel-writes", `${by ? `\`${norm(list, 60)}\` and \`${norm(by, 60)}\`, started together,` : `the items of \`${norm(list, 60)}\``} insert into ${table === "*" ? "a table that is not known here" : `\`${table}\``}${by ? "" : " more than once, or after a wait that not all of them have"}: in Convex they go on by turns, one step at each \`await\`, and now each ends, with its triggers, before the next begins. The rows are the same, made in another order. Check that nothing reads them by it (\`_creationTime\`, \`.first()\`, \`.order()\`, \`.take(n)\`)`);
    for (const [list, { root, adds, given }] of this.items) {
      if (adds) say(root, list, "parallel-writes", `each item of \`${norm(list, 60)}\` adds to one list or \`Set\` (${this.a.where(adds)}): in Convex they go on by turns, and now all that one adds comes before what the next adds. It holds the same; check that nothing depends on its order`);
      if (given) say(root, list, "parallel-writes", `each item of \`${norm(list, 60)}\` changes what it is given: if one object is in the list twice, in Convex both change it by turns, and now one after the other. Check that no two are the same`);
    }
    for (const [at, { root, fail }] of this.unread) {
      const by = this.readFurther(at);
      if (by) this.failing.set(at, { root, fail, by });
    }
    for (const { root, fail: [x, y], by } of this.failing.values())
      say(root, x, "parallel-errors", `${x === y ? `two items of \`${norm(x, 60)}\`` : `\`${norm(x, 60)}\` and \`${norm(y, 60)}\``} may both fail, and the error is looked at (${this.a.where(by)}): in Convex it is that of the first to fail, and now that of the first of the list. Check that the two may be taken for each other, or await them in the order that is meant`);
  }

  // -------------------------------------------------------------------------------- names that are awaited

  /** A name that `root` awaits, and asks something of without waiting. */
  private names(root: Candidate): void {
    const a = this.a;
    const awaited = new Map<string, ts.Expression>();
    const reads: ts.Expression[] = [];
    const wait = (e: ts.Expression, returned = false): void => {
      const x = skipOuter(e);
      if (ts.isConditionalExpression(x)) return wait(x.whenTrue, returned), wait(x.whenFalse, returned);
      if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return wait(x.left, returned), wait(x.right, returned);
      if (ts.isCallExpression(x) && this.a.promiseStatic(x) === "all" && x.arguments[0]) {
        const list = skipOuter(x.arguments[0]);
        for (const y of ts.isArrayLiteralExpression(list) ? list.elements : []) if (!ts.isSpreadElement(y)) wait(y);
        return;
      }
      const key = this.keyOf(x);
      if (key && !awaited.has(key) && (returned ? mayBePromise(a, a.checker.getTypeAtLocation(x)) : !this.isValue(x))) awaited.set(key, x);
    };
    const visit = (n: ts.Node, fn: FnNode): void => {
      if (ts.isTypeNode(n)) return;
      if (isFnNode(n)) fn = n;
      if (ts.isAwaitExpression(n)) wait(n.expression);
      else if (a.waitsOnReturn(fn) && ((ts.isReturnStatement(n) && n.expression) || (ts.isArrowFunction(n) && !ts.isBlock(n.body)))) wait((ts.isReturnStatement(n) ? n.expression : n.body) as ts.Expression, true);
      if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) reads.push(n);
      ts.forEachChild(n, (x) => visit(x, fn));
    };
    visit(root.node, root.node);
    if (!awaited.size) return;
    for (const r of reads) {
      const key = awaited.size && this.isAsked(r) ? this.keyOf(r) : undefined;
      const e = key && awaited.get(key);
      if (!e || this.isValue(r) || a.held.answers(r)) continue;
      const up = outerOf(r).parent;
      this.add(root, r, "uses", `\`${norm(ts.isIfStatement(up) || ts.isTemplateSpan(up) ? r : up, 60)}\` (line ${a.line(r)}) without waiting for \`${norm(r, 60)}\`, which it awaits elsewhere (line ${a.line(e)}): a Promise there is always truthy, and its value is not. Await it once, before`, r);
    }
  }
  /** Whether something is asked of `r` itself: a condition, a comparison, `r instanceof Promise`, `r?.then`, `Boolean(r)`. */
  private isAsked(r: ts.Expression): boolean {
    if (ts.isPropertyAccessExpression(r.parent) && r.parent.name === r) return false;
    let x: ts.Node = outerOf(r);
    for (;;) {
      const p: ts.Node = x.parent;
      if (asks(p, x)) return true;
      if ((ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind)) || (ts.isConditionalExpression(p) && p.condition !== x)) x = outerOf(p);
      else {
        if (ts.isPropertyAccessExpression(p) && p.expression === x) return p.name.text === "then" && !(ts.isCallExpression(p.parent) && p.parent.expression === p);
        return ts.isCallExpression(p) && p.expression !== x && isTest(this.a, p);
      }
    }
  }
  /** What is no Promise by its type (a primitive, a document), or by what it is given. */
  private isValue(e: ts.Expression): boolean {
    const d = ts.isIdentifier(e) ? this.a.declOf(e) : undefined;
    const values = d && ts.isVariableDeclaration(d) ? this.a.assignedValues(d) : null;
    if (values?.length && values.every((v) => isMade(skipOuter(v)))) return true;
    if (this.valueMaps.isOf(e)) return true;
    const t = this.a.checker.getTypeAtLocation(e);
    return (t.isUnion() ? t.types : [t]).every((p) => !!(p.flags & PRIMITIVE) || (!!p.getProperty("_id") && !!p.getProperty("_creationTime") && !p.getProperty("then")));
  }
  /** A name, or a member of one: `extra`, `box.ok`, `this.p`, through the consts that are another name of it. */
  private keyOf(e: ts.Expression, depth = 0): string | undefined {
    const a = this.a;
    const x = skipOuter(e);
    if (depth > 8) return undefined;
    if (x.kind === K.ThisKeyword) return "this";
    if (ts.isPropertyAccessExpression(x)) {
      const of = this.keyOf(x.expression, depth + 1);
      return of && `${of}.${x.name.text}`;
    }
    if (ts.isElementAccessExpression(x)) {
      const of = this.keyOf(x.expression, depth + 1);
      return of && `${of}.${ts.isStringLiteralLike(x.argumentExpression) ? x.argumentExpression.text : `[${x.argumentExpression.getText()}]`}`;
    }
    if (!ts.isIdentifier(x)) return undefined;
    const init = a.constInit(x);
    const other = init && this.keyOf(init, depth + 1);
    if (other) return other;
    const d = a.symbolOf(x)?.declarations?.[0];
    if (!d) return undefined;
    // `const { ok } = made`
    if (ts.isBindingElement(d) && !d.dotDotDotToken && ts.isObjectBindingPattern(d.parent) && ts.isVariableDeclaration(d.parent.parent) && d.parent.parent.initializer) {
      const name = d.propertyName ?? d.name;
      const of = ts.isIdentifier(name) || ts.isStringLiteral(name) ? this.keyOf(d.parent.parent.initializer, depth + 1) : undefined;
      if (of) return `${of}.${(name as ts.Identifier).text}`;
    }
    return `${d.getSourceFile().fileName}:${d.pos}`;
  }
}

const PRIMITIVE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never;
/** A value the language makes there, or one that was waited for. */
const isMade = (x: ts.Expression): boolean =>
  ts.isAwaitExpression(x) || ts.isLiteralExpression(x) || ts.isTemplateExpression(x) || ts.isArrayLiteralExpression(x) || ts.isObjectLiteralExpression(x) || isFnNode(x) || ts.isPrefixUnaryExpression(x) || [K.NullKeyword, K.TrueKeyword, K.FalseKeyword].includes(x.kind);
/** `Boolean(x)`, `isPromise(x)`: a function that says what its argument is. */
function isTest(a: Analysis, call: ts.CallExpression): boolean {
  const callee = skipOuter(call.expression);
  if (ts.isIdentifier(callee) && callee.text === "Boolean") return true;
  const type = a.checker.getResolvedSignature(call)?.declaration?.type;
  return !!type && ts.isTypePredicateNode(type);
}
const rootOf = (c: Candidate): Candidate => {
  while (c.parent) c = c.parent;
  return c;
};

/** The method that a call gives the function at `at` to; undefined: it calls it. */
const methodOf = (call: ts.CallExpression, at: ts.Node): string | undefined => {
  const callee = skipOuter(call.expression);
  return callee === skipOuter(at as ts.Expression) ? undefined : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
};
/** `x.then(...)`, `x.catch(...)`. */
/** `{ name: value }`, or the method of that name. */
function memberOf(o: ts.ObjectLiteralExpression, name: string): ts.Node | undefined {
  const p = o.properties.find((x) => x.name?.getText() === name);
  return p && ts.isPropertyAssignment(p) ? skipOuter(p.initializer) : p;
}
const isSettled = (x: ts.Node): boolean => ts.isPropertyAccessExpression(outerOf(x).parent) && isSettle(outerOf(outerOf(x).parent).parent);
const isIn = (n: ts.Node, of: ts.Node): boolean => of.pos <= n.pos && n.end <= of.end && n.getSourceFile() === of.getSourceFile();
/** `const p = ...` in the statements of a function or a block. */
const isLocalConst = (d: ts.VariableDeclaration): boolean => ts.isIdentifier(d.name) && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const) && !(d.parent.flags & ts.NodeFlags.Using) && ts.isVariableStatement(d.parent.parent) && ts.isBlock(d.parent.parent.parent);
/** A name, or a pattern of names alone. */
const isPlainName = (n: ts.BindingName): boolean => ts.isIdentifier(n) || n.elements.every((x) => ts.isOmittedExpression(x) || (!x.initializer && !(x.propertyName && ts.isComputedPropertyName(x.propertyName)) && isPlainName(x.name)));
/** What a use may be in, and still run once, there: a part of an expression, a statement, a block, an `if`. */
const isStep = (n: ts.Node): boolean =>
  (ts.isExpression(n) && !ts.isFunctionLike(n) && !ts.isClassLike(n)) ||
  [K.Block, K.IfStatement, K.VariableStatement, K.VariableDeclarationList, K.VariableDeclaration, K.ExpressionStatement, K.ReturnStatement, K.ThrowStatement, K.PropertyAssignment, K.ShorthandPropertyAssignment, K.SpreadAssignment, K.TemplateSpan].includes(n.kind);
/** Whether `n` runs whenever `block` goes on after it. */
function isCertain(n: ts.Node, block: ts.Node): boolean {
  for (let x = n; x !== block; x = x.parent) {
    const p = x.parent;
    if ((ts.isIfStatement(p) && p.expression !== x) || (ts.isConditionalExpression(p) && p.condition !== x) || (ts.isBinaryExpression(p) && p.right === x && p.operatorToken.kind !== K.EqualsToken) || p.flags & ts.NodeFlags.OptionalChain) return false;
  }
  return true;
}
const isInType = (n: ts.Node): boolean => {
  for (let p = n.parent; p && !ts.isStatement(p); p = p.parent) if (ts.isTypeNode(p) && !ts.isExpressionWithTypeArguments(p)) return true;
  return false;
};
