// A Promise that is not awaited where it is made (#238, #534). `const p = check(ctx); if (p && !(await p)) return "denied"`:
// `p` was a Promise there, always truthy, and once `check` is synchronous it is its answer, so the test goes the other way.
// The same for a `try`: `try { ps.push(save(ctx, x)) } catch {}` never caught what `save` threw, and would now. Such a
// function stays async, with an item. (What each of them could be written as is for whoever wrote it.) Four rules, read
// once the functions that are synchronous are known (`Analysis.settle`):
//
// - What a call that becomes synchronous gave, by its name or not, may only be awaited, returned, or put in a list that is.
//   A list of them may not be looked into: `[a(), b()].filter(Boolean)`.
// - A name that is awaited somewhere in a function may not be tested or compared there before that, unless its type is a
//   primitive or a document.
// - The call and its `await` are in the same `try`: where one has a `catch` or a `finally` and the other is not in it, an
//   error would go elsewhere.
// - `for await` and `yield*` go over a query, an array written there, or a direct call of a generator that converted. Not
//   over a list that is checked first: that would run a generator to its end.
import ts from "typescript";
import { type Analysis, type Candidate, type FnNode, forEachDirect, isAsync, isFnNode, isSettle, type Klass, LOGICAL, norm, outerOf, promiseReturn, promiseStatic, skipOuter, writeOf } from "./analyze.ts";
import { EMBER_SERVER, QUERY_TERMINALS } from "./apis.ts";
import { Awaits } from "./awaits.ts";
import { ownCtx } from "./own-ctx.ts";

/** Why a function stays async: `verb` and `klass.why` are the sentence ("uses `p` ..."). */
export interface Started {
  node: ts.Node;
  klass: Klass;
  verb: string;
}
/** Where a value goes that the function does not follow: into a member, to another function. */
type Away = "away";
type Bad = { at: ts.Node; is: "tested" | "elsewhere" };

const K = ts.SyntaxKind;
/** What a list of Promises gives that is a list of them, and what takes one out. */
const SAME_LIST = new Set(["concat", "slice", "reverse", "flat"]);
const ONE_OF = new Set(["pop", "shift", "at"]);
const PUTS = new Set(["push", "unshift"]);

/** The place an error thrown at `n` goes to first: the innermost `try` block with a `catch` or a `finally`, or a `catch` with a `finally`. */
function regionOf(n: ts.Node, within?: FnNode): ts.Node | undefined {
  for (let x = n; x.parent && x !== within; x = x.parent) {
    const p = x.parent;
    if (ts.isTryStatement(p) && (x === p.tryBlock || (x === p.catchClause && p.finallyBlock))) return x;
    // (What is written as an argument runs in the call it is given to, as far as is known.)
    if (isFnNode(x) && !isInline(x)) return undefined;
  }
  return undefined;
}
/** A function written as an argument, or called where it is written. */
const isInline = (f: FnNode): boolean => {
  const x = outerOf(f);
  return ts.isCallExpression(x.parent);
};
const functionAround = (n: ts.Node): FnNode | undefined => {
  let p: ts.Node | undefined = n.parent;
  while (p && !isFnNode(p)) p = p.parent;
  return p as FnNode | undefined;
};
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

export class StartedCalls {
  private readonly a: Analysis;
  private readonly found = new Map<FnNode, Started[]>();
  private count = 0;
  constructor(a: Analysis) {
    this.a = a;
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
    let awaits: Awaits | undefined;
    const handsOver = this.handsOver();
    for (const c of a.candidates.values()) {
      if (!a.sync.has(c.node)) continue;
      const root = rootOf(c);
      const waits = this.mayWait(c);
      forEachDirect(c.node, (n) => {
        const loop = ts.isForOfStatement(n) && n.awaitModifier ? n.expression : ts.isYieldExpression(n) && n.asteriskToken && isAsync(c.node) ? n.expression : undefined;
        if (loop && !(ts.isForOfStatement(n) && a.isQueryValue(loop)) && !(awaits ??= new Awaits(a, ownCtx(a))).plainList(loop)) {
          const what = ts.isForOfStatement(n) ? ["loops", "with `for await`"] : ["yields", "with `yield*`"];
          this.add(root, n, what[0]!, `over \`${norm(loop, 60)}\` ${what[1]}, and what it gives is not known here: a loop that does not wait would take a Promise for its value. Go over an array written there, or await each value in the loop`, loop);
        }
        if (ts.isCallExpression(n) && waits) this.call(root, n, handsOver);
      });
      if (!c.parent) this.names(root);
    }
    return this.count > before;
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
  private mayWait(c: Candidate): boolean {
    for (let x: Candidate | undefined = c; x; x = x.parent) if (isAsync(x.node) || promiseReturn(x.node)) return true;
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
    if (a.isQueryTerminal(x)) return true;
    if (promiseStatic(x) || isSettle(x) || a.subtleMethod(x)) return a.classify(x).k === "sync";
    const f = a.functionOf(skipOuter(x.expression));
    if (!f || !a.sync.has(f) || (f as ts.FunctionDeclaration).asteriskToken) return false;
    return isAsync(f) || promiseReturn(f) || (depth < 8 && a.returnsOf(f).some((r) => !!r && this.gives(r, depth + 1)));
  }
  /** The same of what a function returns: a call, a branch of a conditional, a const. */
  private gives(e: ts.Expression, depth: number): boolean {
    const x = skipOuter(e);
    if (ts.isCallExpression(x)) return this.isStarted(x, depth);
    if (ts.isConditionalExpression(x)) return this.gives(x.whenTrue, depth) || this.gives(x.whenFalse, depth);
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return this.gives(x.left, depth) || this.gives(x.right, depth);
    const init = ts.isIdentifier(x) && depth < 8 ? this.a.constInit(x) : undefined;
    return !!init && this.gives(init, depth + 1);
  }
  /** `ids.map((id) => check(ctx, id))`: a list of them. */
  private isStartedList(x: ts.CallExpression): boolean {
    const callee = skipOuter(x.expression);
    if (!ts.isPropertyAccessExpression(callee) || !["map", "flatMap"].includes(callee.name.text) || !x.arguments[0]) return false;
    const f = this.a.callbackOf(x.arguments[0]);
    return !!f && this.a.sync.has(f) && (isAsync(f) || promiseReturn(f) || this.a.returnsOf(f).some((r) => !!r && this.gives(r, 0)));
  }

  private call(root: Candidate, n: ts.CallExpression, handsOver: ReadonlySet<FnNode>): void {
    const was = this.wasStarted(n);
    const isList = was ? !this.a.functionOf(skipOuter(n.expression)) && !!n.arguments[0] && !!this.a.callbackOf(n.arguments[0]) : this.isStartedList(n);
    const one = was ? !isList : this.isStarted(n);
    // (`Promise.resolve(x)`, `Promise.all(list)`: what they are given may throw, and is looked at itself. A `Promise.reject` is
    // rewritten only where its error goes to the same place.)
    const region = promiseStatic(n) ? undefined : regionOf(n);
    if (region && !one) {
      const f = this.a.functionOf(skipOuter(n.expression));
      if (f && handsOver.has(f)) this.misses(root, n, `\`${norm(n, 60)}\` inside a \`try\`, and it hands on calls that it does not wait for: their errors skip that \`try\`, and once synchronous would reach it`);
    }
    if (!one && !isList) return;
    const walk = new Walk(this.a, n, region);
    const to = one ? walk.value(n, false) : walk.list(n, false);
    if (was && !walk.waits) return; // (Nothing says that it was a Promise.)
    if (to && to !== "away") {
      // (What it is handed to may ask it.)
      const here = to.at.getSourceFile() === root.node.getSourceFile() && to.at.pos >= root.node.pos && to.at.end <= root.node.end;
      const where = to.at === n || (here && this.a.line(to.at) === this.a.line(n)) ? "" : ` (${here ? `line ${this.a.line(to.at)}` : this.a.where(to.at)})`;
      this.add(root, here ? to.at : n, "uses", `\`${norm(to.at, 60)}\`${where} without waiting for \`${norm(n, 60)}\`: it is a Promise there, always truthy, and once synchronous it is the value. Await it first, and ${to.is === "tested" ? "test" : "use"} what it gives`, n);
    } else if (region && (to || walk.missed)) this.misses(root, n, `\`${norm(n, 60)}\` inside a \`try\` that does not wait for it: its error skips that \`try\`, and once synchronous would reach it`);
    else if (walk.missed && !promiseStatic(n)) this.add(root, n, "calls", `\`${norm(n, 60)}\` outside the \`try\` that waits for it (line ${this.a.line(walk.missed)}): once synchronous, its error would not reach that \`try\`. Call it in there`, n);
  }
  private misses(root: Candidate, n: ts.CallExpression, what: string): void {
    this.add(root, n, "calls", `${what}. Await it there, or call it outside the \`try\``, n);
  }

  /** The functions that put a call they do not wait for where their caller finds it: called, they would throw what it does. */
  private handsOver(): Set<FnNode> {
    const a = this.a;
    const out = new Set<FnNode>();
    const calls = new Map<FnNode, Set<FnNode>>();
    for (const c of a.candidates.values()) {
      if (!a.sync.has(c.node)) continue;
      // (What is written as an argument is a part of the function around it.)
      let f: FnNode | undefined = c.node;
      while (f && isInline(f)) f = functionAround(f);
      if (!f) continue;
      const own = f;
      forEachDirect(c.node, (n) => {
        if (!ts.isCallExpression(n)) return;
        const g = a.functionOf(skipOuter(n.expression));
        if (g && g !== own) calls.set(g, (calls.get(g) ?? new Set()).add(own));
        if (this.isStarted(n) ? new Walk(a, n, undefined).stored(n, own) : false) out.add(own);
      });
    }
    for (const f of out) for (const g of calls.get(f) ?? []) out.add(g);
    return out;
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
      if (ts.isCallExpression(x) && promiseStatic(x) === "all" && x.arguments[0]) {
        const list = skipOuter(x.arguments[0]);
        for (const y of ts.isArrayLiteralExpression(list) ? list.elements : []) if (!ts.isSpreadElement(y)) wait(y);
        return;
      }
      const key = this.keyOf(x);
      if (key && !awaited.has(key) && (returned ? mayHoldPromise(a, x) : !this.isValue(x))) awaited.set(key, x);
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
      if (!e || this.isValue(r)) continue;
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
/** A type that holds a Promise, or that may without saying so: `any`, `T`, `{}`. */
function mayHoldPromise(a: Analysis, e: ts.Expression): boolean {
  const t = a.checker.getTypeAtLocation(e);
  // (`T & {}`: a `T` that is not null.)
  return (t.isUnion() ? t.types : [t]).some((p) => (p.isIntersection() ? p.types : [p]).some((q) => q.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) || !!a.checker.getPropertyOfType(a.checker.getApparentType(p), "then") || a.checker.typeToString(p) === "{}");
}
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

/** Where what one call gave goes: undefined where every way ends in an `await` or a `return`. */
class Walk {
  private readonly a: Analysis;
  private readonly region: ts.Node | undefined;
  private readonly from: ts.CallExpression;
  private readonly seen: Set<ts.Node>;
  /** The first `await` of it that is not in the same `try` as the call. */
  missed: ts.Node | undefined;
  /** Something waits for it. */
  waits = false;
  constructor(a: Analysis, from: ts.CallExpression, region: ts.Node | undefined, seen = new Set<ts.Node>()) {
    this.seen = seen;
    this.a = a;
    this.from = from;
    this.region = region;
  }

  /** `named`: held by a name, where only an `await`, a `return` or a list will do. */
  value(x: ts.Node, named: boolean): Bad | Away | undefined {
    if (this.seen.has(x)) return undefined;
    this.seen.add(x);
    const y = outerOf(x);
    const p = y.parent;
    const elsewhere = (): Bad | Away => (named ? { at: x, is: "elsewhere" } : "away");
    if (ts.isAwaitExpression(p)) return this.waited(p);
    if (ts.isReturnStatement(p) || ts.isYieldExpression(p) || (ts.isArrowFunction(p) && p.body === y)) return this.returned(p, y);
    if (asks(p, y)) return { at: ts.isIfStatement(p) || ts.isTemplateSpan(p) ? y : p, is: "tested" };
    if (ts.isConditionalExpression(p)) return this.value(p, named);
    if (ts.isBinaryExpression(p)) {
      if (p.operatorToken.kind === K.CommaToken && p.left === y) return named ? undefined : "away";
      if (p.operatorToken.kind !== K.EqualsToken) return this.value(p, named);
      const to = skipOuter(p.left);
      const held = ts.isIdentifier(to) ? this.named(this.a.declOf(to)) : ts.isElementAccessExpression(to) && ts.isIdentifier(skipOuter(to.expression)) ? this.listOf(skipOuter(to.expression)) : "away";
      const on = ts.isExpressionStatement(outerOf(p).parent) ? undefined : this.value(p, named);
      return on && on !== "away" ? on : held;
    }
    if (ts.isVariableDeclaration(p)) return ts.isIdentifier(p.name) ? this.named(p) : elsewhere();
    if (ts.isArrayLiteralExpression(p)) return this.list(p, false);
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p)) return named ? undefined : "away";
    if (ts.isPropertyAccessExpression(p)) {
      if (isSettle(p.parent)) return named && p.name.text !== "then" ? { at: p.parent, is: "elsewhere" } : undefined; // (asked of the `.then()` itself)
      return named ? { at: p, is: "tested" } : "away";
    }
    if (ts.isCallExpression(p) && p.expression !== y) {
      const callee = skipOuter(p.expression);
      if (ts.isPropertyAccessExpression(callee) && PUTS.has(callee.name.text)) return this.listOf(callee.expression);
      if (promiseStatic(p) === "resolve") return this.value(p, named);
      if (isTest(this.a, p)) return { at: p, is: "tested" };
      return this.given(p, y) ?? elsewhere();
    }
    return elsewhere();
  }
  /** Handed to a function of the app: what that asks of it before it waits. */
  private given(call: ts.CallExpression, x: ts.Node): Bad | undefined {
    const f = this.a.functionOf(skipOuter(call.expression));
    const d = f?.parameters[call.arguments.indexOf(x as ts.Expression)];
    if (!d || d.dotDotDotToken || !ts.isIdentifier(d.name)) return undefined;
    for (const u of this.a.references.of(d)) {
      if (writeOf(u)) continue;
      const to = new Walk(this.a, this.from, undefined, this.seen).value(u, false);
      if (to && to !== "away" && to.is === "tested") return to;
    }
    return undefined;
  }
  private waited(at: ts.Node): undefined {
    this.waits = true;
    if (regionOf(at) !== this.region) this.missed ??= at;
    return undefined;
  }
  private returned(p: ts.Node, x: ts.Node): Bad | Away | undefined {
    const f = isFnNode(p) ? p : functionAround(p)!;
    const up = outerOf(f).parent;
    const callee = ts.isCallExpression(up) ? skipOuter(up.expression) : undefined;
    if (callee && ts.isPropertyAccessExpression(callee) && ["map", "flatMap"].includes(callee.name.text) && (up as ts.CallExpression).arguments[0] === outerOf(f)) return this.list(up, false);
    if (regionOf(this.from, f)) return "away"; // (The `try` is left by then.)
    // (Its caller waits for it.) A callback is the call it is given to: `await present(ctx, () => check(ctx))`.
    if (!callee || (up as ts.CallExpression).expression === outerOf(f)) return undefined;
    if (ts.isExpressionStatement(outerOf(up).parent) && ts.isPropertyAccessExpression(callee) && callee.name.text === "forEach") return "away";
    return this.value(up, true) ?? (ts.isExpressionStatement(outerOf(up).parent) ? { at: up, is: "elsewhere" } : undefined);
  }
  private named(d: ts.Node | undefined): Bad | Away | undefined {
    if (!d || this.seen.has(d)) return undefined;
    this.seen.add(d);
    return this.each(d, (r) => this.value(r, true));
  }
  private each(d: ts.Node, to: (r: ts.Identifier) => Bad | Away | undefined): Bad | Away | undefined {
    let first: Bad | Away | undefined;
    for (const r of this.a.references.of(d)) {
      const is = writeOf(r) ? undefined : to(r);
      if (is && (!first || first === "away")) first = is;
    }
    return first;
  }

  /** A list with it in it. */
  list(x: ts.Node, named: boolean): Bad | Away | undefined {
    if (this.seen.has(x)) return undefined;
    this.seen.add(x);
    const y = outerOf(x);
    const p = y.parent;
    if (ts.isCallExpression(p) && p.expression !== y) {
      if (promiseStatic(p)) return this.value(p, false);
      return isTest(this.a, p) ? undefined : "away";
    }
    if (ts.isForOfStatement(p) && p.expression === y) {
      if (p.awaitModifier) return this.waited(p);
      const v = ts.isVariableDeclarationList(p.initializer) ? p.initializer.declarations[0] : undefined;
      return v && ts.isIdentifier(v.name) ? this.named(v) : "away";
    }
    if (ts.isReturnStatement(p) || ts.isYieldExpression(p) || (ts.isArrowFunction(p) && p.body === y)) return this.returned(p, y);
    if (ts.isVariableDeclaration(p)) {
      if (ts.isIdentifier(p.name)) return this.listNamed(p);
      let away: Away | undefined;
      for (const v of ts.isArrayBindingPattern(p.name) ? p.name.elements : []) {
        const is = ts.isBindingElement(v) && ts.isIdentifier(v.name) ? (v.dotDotDotToken ? this.listNamed(v) : this.named(v)) : undefined;
        if (is === "away") away = is;
        else if (is) return is;
      }
      return away;
    }
    if (ts.isConditionalExpression(p) || (ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind))) return ts.isConditionalExpression(p) && p.condition === y ? undefined : this.list(p, named);
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === K.EqualsToken && p.right === y) return ts.isIdentifier(skipOuter(p.left)) ? this.listNamed(this.a.declOf(skipOuter(p.left))) : "away";
    if (ts.isSpreadElement(p)) {
      const to = p.parent;
      if (ts.isArrayLiteralExpression(to)) return this.list(to, false);
      const callee = ts.isCallExpression(to) ? skipOuter(to.expression) : undefined;
      return callee && ts.isPropertyAccessExpression(callee) && PUTS.has(callee.name.text) ? this.listOf(callee.expression) : "away";
    }
    if (ts.isArrayLiteralExpression(p)) return this.list(p, false);
    if (ts.isElementAccessExpression(p) && p.expression === y) return writeOf(p) ? undefined : this.value(p, true);
    if (ts.isPropertyAccessExpression(p) && p.expression === y) {
      const call = outerOf(p).parent;
      const name = p.name.text;
      if (!ts.isCallExpression(call)) return name === "length" ? undefined : "away";
      if (PUTS.has(name)) return undefined;
      if (SAME_LIST.has(name)) return this.list(call, false);
      if (ONE_OF.has(name)) return this.value(call, true);
      this.list(call, false); // (`await Promise.all(list.filter(Boolean))` waits for them)
      return { at: call, is: "tested" };
    }
    return named ? undefined : "away";
  }
  private listOf(e: ts.Expression): Bad | Away | undefined {
    const x = skipOuter(e);
    return ts.isIdentifier(x) ? this.listNamed(this.a.declOf(x)) : "away";
  }
  private listNamed(d: ts.Node | undefined): Bad | Away | undefined {
    if (!d) return "away";
    if (this.seen.has(d)) return undefined;
    this.seen.add(d);
    return this.each(d, (r) => this.list(r, true));
  }

  /** Whether it is put where the caller of `own` finds it: a parameter, or something declared outside. */
  stored(x: ts.Node, own: FnNode): boolean {
    const y = outerOf(x);
    const p = y.parent;
    if (ts.isConditionalExpression(p) || ts.isArrayLiteralExpression(p) || ts.isSpreadElement(p)) return this.stored(p, own);
    const callee = ts.isCallExpression(p) && p.expression !== y ? skipOuter(p.expression) : undefined;
    const to = ts.isBinaryExpression(p) && p.operatorToken.kind === K.EqualsToken && p.right === y ? p.left : callee && ts.isPropertyAccessExpression(callee) && (PUTS.has(callee.name.text) || callee.name.text === "set") ? callee.expression : undefined;
    if (!to) return false;
    let base = skipOuter(to);
    while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) base = skipOuter(base.expression);
    const d = ts.isIdentifier(base) ? this.a.declOf(base) : undefined;
    return !d || ts.isParameter(d) || d.pos < own.pos || d.end > own.end;
  }
}
