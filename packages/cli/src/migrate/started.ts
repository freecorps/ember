// A Promise that is not awaited where it is made (#238, #534). `const p = check(ctx); if (p && !(await p)) return "denied"`:
// `p` was a Promise there, always truthy, and once `check` is synchronous it is its answer, so the test goes the other way.
// The same for an error: `try { ps.push(save(ctx, x)) } catch {}` never caught what `save` threw, and would now. Such a
// function stays async, with an item. (What each of them could be written as is for whoever wrote it.)
//
// What is known to be the same is a short list, and all the rest is not (`Walk`). What a call gave, that is synchronous
// now, has to end on every path in
//
// - an `await` or a `return` of it, by itself, by a name of the same function (a default is one) or as an element of a list
//   that ends in `await Promise.all(list)`;
// - a parameter of a function called there by its name, that is only awaited or returned in it;
// - a statement that drops it.
//
// And its error, and what it writes, have to come out where they did: the call and the `await` are in the same function and
// the same `try`, with nothing between them that shows the difference (`before`). What is dropped in a `try`, or in a function that is called in one or given away, is not. (`Analysis.settle` asks once the
// functions that are synchronous are known.) Two more rules are about what a function is given:
//
// - A name that is awaited somewhere in a function may not be tested or compared there before that, unless its type is a
//   primitive or a document.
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
/** What is done with it that is not known to be the same. `apart`: its error would go elsewhere. `before`: what runs before it is awaited. */
type Open = { at: ts.Node; is: "tested" | "elsewhere" | "apart" | "before" };
interface Effects {
  does: 0 | 1 | 2;
  fails: boolean;
}
/** What runs a piece of code, and the `try` that an error of it goes to first. */
interface Place {
  fn: ts.Node;
  region: ts.Node | undefined;
}

const K = ts.SyntaxKind;
/** The calls on a ctx that change something. (Not `ctx.auth`, and not a read.) */
const WRITES = new Set(["insert", "patch", "replace", "delete", "runAfter", "runAt", "cancel", "store", "generateUploadUrl", "runMutation", "runAction"]);
const PUTS = new Set(["push", "unshift"]);
const SETTLES = new Set(["then", "catch", "finally"]);
/** The methods of an array that call what they are given there, before they return. */
const EACH = new Set(["map", "flatMap", "forEach", "filter", "some", "every", "find", "findIndex", "findLast", "findLastIndex", "reduce", "reduceRight"]);

/** The method of an array that a function written as its argument is given to: `ids.map((id) => ...)`. */
function eachOf(a: Analysis, f: ts.Node): string | undefined {
  const x = outerOf(f);
  const call = x.parent;
  if (!ts.isCallExpression(call) || call.arguments[0] !== x) return undefined;
  const callee = skipOuter(call.expression);
  return ts.isPropertyAccessExpression(callee) && EACH.has(callee.name.text) && !a.functionOf(callee) ? callee.name.text : undefined;
}
/** A function of any kind, a field's initial value, a static block: its code runs when something else says so. */
const isOwnRun = (n: ts.Node): boolean => ts.isFunctionLike(n) || ts.isPropertyDeclaration(n) || ts.isClassStaticBlockDeclaration(n);
const runOf = (n: ts.Node): ts.Node => {
  let p = n.parent;
  while (p.parent && !isOwnRun(p)) p = p.parent;
  return p;
};
/** Where the code of `n` runs. A `try` counts with its `catch` or its `finally`, and a `catch` with a `finally`. */
function placeOf(a: Analysis, n: ts.Node): Place {
  let region: ts.Node | undefined;
  for (let x = n; x.parent; x = x.parent) {
    const p = x.parent;
    if (!region && ts.isTryStatement(p) && (x === p.tryBlock || (x === p.catchClause && p.finallyBlock))) region = x;
    if (x !== n && isOwnRun(x) && !eachOf(a, x)) return { fn: x, region };
  }
  return { fn: n.getSourceFile(), region };
}
const caught = new WeakMap<ts.Node, boolean>();
/** Whether an error of `fn` may be caught by who calls it, or by who calls that: also when one of them is not known. */
function mayCatch(a: Analysis, fn: ts.Node, seen = new Set<ts.Node>()): boolean {
  if (seen.has(fn)) return false;
  seen.add(fn);
  if (!isFnNode(fn)) return true;
  if (a.candidates.get(fn)?.role === "handler") return false;
  return a.callers.records.ends(fn).some((e) => {
    const at = placeOf(a, e.at);
    return !e.call || !!at.region || mayCatch(a, at.fn, seen);
  });
}
const isSame = (x: Place, y: Place): boolean => x.fn === y.fn && x.region === y.region;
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
    const drops = new Map<FnNode, ts.Node>();
    const gives = new Map<FnNode, Candidate>();
    this.judged.clear();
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
        const then = isSettle(n) ? a.thenStays(n as ts.CallExpression) : undefined;
        if (then) this.add(root, n, "calls", then.why, n);
        if (ts.isCallExpression(n) && waits) this.call(n, root, drops, gives);
      });
      if (!c.parent) this.names(root);
      if (!c.mixed && (isAsync(c.node) || promiseReturn(c.node)) && !(c.node as ts.FunctionDeclaration).asteriskToken) gives.set(c.node, root);
    }
    // Every place where one of them is called, by any name: also in code that is no function of a query's.
    for (const [f, root] of gives) for (const e of a.callers.records.ends(f)) this.end(e, f, root, drops, gives);
    this.dropped(drops);
    // Who calls one that stays as it is, and does not wait for it, stays too: nothing there would refuse.
    for (const f of this.found.keys()) {
      const seen = new Set<ts.Node>();
      const up = (at: ts.Node): void => {
        if (seen.has(at)) return;
        seen.add(at);
        const x = outerOf(ts.isPropertyAccessExpression(at.parent) && at.parent.name === at ? at.parent : at);
        if (ts.isCallExpression(x.parent) && ts.isAwaitExpression(outerOf(x.parent).parent)) return;
        const run = runOf(at);
        const by = isFnNode(run) ? a.candidates.get(run) : undefined;
        if (by && a.sync.has(by.node) && rootOf(by).node !== f)
          return this.add(rootOf(by), at, "uses", `\`${a.nameOf(f)}\` (${a.where(f)}) without waiting for it, and that one has to stay as it is: it ${this.found.get(f)![0]!.verb} ${this.found.get(f)![0]!.klass.why}`, this.found.get(f)![0]!.klass.root!.at);
        if (by) return;
        // Code that is no candidate (a constructor, a function that makes a callback) has it for whoever runs it.
        const cls = ts.isFunctionLike(run) || ts.isPropertyDeclaration(run) ? run.parent : undefined;
        if (cls && ts.isClassLike(cls)) return void (ts.isConstructorDeclaration(run) || ts.isPropertyDeclaration(run) ? a.references.of(cls).filter((r) => !isInType(r)).forEach(up) : undefined);
        if (isFnNode(run)) for (const e of a.callers.records.ends(run)) up(e.at);
        if (ts.isFunctionLike(run)) up(run);
      };
      for (const { at } of a.callers.records.ends(f)) up(at);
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

  private readonly judged = new Set<ts.CallExpression>();
  /** Where a function that gave a Promise ends (records.ts): called, given to `.map()`, or where it cannot be followed. */
  private end(e: { at: ts.Node; call: boolean }, f: FnNode, root: Candidate, drops: Map<FnNode, ts.Node>, gives: Map<FnNode, Candidate>): void {
    const a = this.a;
    const call = e.at.parent;
    if (!e.call || !ts.isCallExpression(call)) {
      // (One that is registered, or that others may call too, is another's to answer for: callers.ts.)
      const role = a.candidates.get(f)?.role;
      if (role === "nested" || !role) this.add(root, e.at, "gives", `${ts.isIdentifier(e.at) ? `\`${e.at.text}\`` : `\`${norm(f, 60)}\``}, which gave a Promise, to code that is not followed (${outerOf(e.at) === outerOf(f) ? "" : `\`${norm(e.at, 60)}\`, `}${a.where(e.at)}): once synchronous it gives a value there. Call it here, and give what it returns`, e.at);
      return;
    }
    const run = runOf(call);
    const by = isFnNode(run) ? a.candidates.get(run) : undefined;
    if (by && !a.sync.has(by.node)) return; // (It stays async: nothing it does goes unseen.)
    const each = call.expression === e.at ? undefined : (skipOuter(call.expression) as ts.PropertyAccessExpression).name.text;
    if (each && SETTLES.has(each)) return; // (`x.then(f)`: what that gives is asked there.)
    this.judge(call, each, by ? rootOf(by) : root, drops, gives);
  }
  private call(n: ts.CallExpression, root: Candidate, drops: Map<FnNode, ts.Node>, gives: Map<FnNode, Candidate>): void {
    const was = this.wasStarted(n);
    const isList = was ? !this.a.functionOf(skipOuter(n.expression)) && !!n.arguments[0] && !!this.a.callbackOf(n.arguments[0]) : this.isStartedList(n);
    if (isList || was || this.isStarted(n)) this.judge(n, isList ? "map" : undefined, root, drops, gives, was);
  }
  /** `each`: the method of a list that calls it for each. */
  private judge(n: ts.CallExpression, each: string | undefined, root: Candidate, drops: Map<FnNode, ts.Node>, gives: Map<FnNode, Candidate>, was = false): void {
    if (this.judged.has(n)) return;
    this.judged.add(n);
    // (What `Promise.resolve(x)` or `x.then(f)` is given may throw, and is looked at itself. A `Promise.reject` is rewritten
    // only where its error goes to the same place.)
    const own = placeOf(this.a, n);
    const walk = new Walk(this.a, n, own);
    const open: Open | undefined = !each ? walk.value(n) : each === "map" || each === "flatMap" ? walk.list(n) : each === "forEach" ? walk.isDropped(n) : { at: n, is: "tested" };
    if (!open) {
      if (walk.drops && isFnNode(own.fn) && !drops.has(own.fn)) drops.set(own.fn, n);
      // (An async function waits for what it returns.)
      if (walk.returns && isFnNode(own.fn) && !isAsync(own.fn) && !gives.has(own.fn)) gives.set(own.fn, root);
      return;
    }
    if (open.is === "apart" && promiseStatic(n)) return;
    // (What it is handed to may ask it.)
    const here = open.at.getSourceFile() === root.node.getSourceFile() && open.at.pos >= root.node.pos && open.at.end <= root.node.end;
    const where = open.at === n || (here && this.a.line(open.at) === this.a.line(n)) ? "" : ` (${here ? `line ${this.a.line(open.at)}` : this.a.where(open.at)})`;
    const text = `\`${norm(n, 60)}\``;
    if (open.is === "tested") this.add(root, here ? open.at : n, "uses", `\`${norm(open.at, 60)}\`${where} without waiting for ${text}: it is a Promise there, always truthy, and once synchronous it is the value. Await it first, and test what it gives`, n);
    else if (open.is === "elsewhere") this.add(root, here ? open.at : n, "uses", `\`${norm(open.at, 60)}\`${where} without waiting for ${text}: it is a Promise there, and what is done with it is not followed. Await it first, and use what it gives`, n);
    else if (open.is === "before") this.add(root, here ? open.at : n, "uses", `\`${norm(open.at, 60)}\`${where} between ${text} and what waits for it: once synchronous, its error would come before that, and what it writes. Await it there, or call it where it is awaited`, n);
    else if (own.region) this.misses(root, n, `${text} inside a \`try\` that does not wait for it: its error skips that \`try\`, and once synchronous would reach it`);
    else this.add(root, n, "calls", `${text} and waits for it elsewhere${where}, in another function or in a \`try\`: once synchronous, its error would come here. Call it where it is awaited`, n);
  }
  private misses(root: Candidate, n: ts.CallExpression, what: string): void {
    this.add(root, n, "calls", `${what}. Await it there, or call it outside the \`try\``, n);
  }

  /**
   * The functions that drop a call: its error went nowhere, and comes out of them now. So each may only be called by its
   * name, outside a `try`, and so on for what calls it. (Of a query or a mutation it is the end.) Else the one that drops
   * it stays: were it only who has the `try`, nothing would be left to tell it by when the codemod runs again.
   */
  private dropped(drops: Map<FnNode, ts.Node>): void {
    const a = this.a;
    for (const [f, n] of drops) {
      const c = a.candidates.get(f);
      if (!c || c.role === "handler") continue;
      const run = runOf(n);
      const from = rootOf((isFnNode(run) && a.candidates.get(run)) || c);
      const stays = (why: string) => this.add(from, n, "calls", `\`${norm(n, 60)}\` without waiting for it: its error goes nowhere, and once synchronous would ${why}. Await it, in a \`try\` if it may fail`, n);
      const name = a.declName(f);
      const uses = name && a.references.exposed(name.parent) === undefined ? a.references.of(ts.isFunctionLike(name.parent) ? name.parent : name.parent) : undefined;
      if (!uses) {
        stays(`come out of \`${a.nameOf(f)}\`, which is given to others`);
        continue;
      }
      for (const r of uses) {
        const x = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
        const by = runOf(r);
        if (!isFnNode(by) || !a.sync.has(by)) continue; // (left as it is: `outside`)
        if (!ts.isCallExpression(x.parent) || x.parent.expression !== x) {
          stays(`come out where \`${norm(x, 60)}\` (${a.where(x)}) is called`);
          continue;
        }
        const at = placeOf(a, x.parent);
        if (at.region) stays(`reach the \`try\` around \`${norm(x.parent, 60)}\` (${a.where(x.parent)})`);
        else if (isFnNode(at.fn) && !drops.has(at.fn)) drops.set(at.fn, n); // (a `Map` goes on to what is added)
      }
    }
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

/** Where what one call gave goes: undefined when every way ends where it is known to be the same. */
class Walk {
  private readonly a: Analysis;
  private readonly from: ts.CallExpression;
  private readonly place: Place;
  private readonly seen: Set<ts.Node>;
  /** Something waits for it. */
  waits = false;
  /** Nothing does, in one of the ways. */
  drops = false;
  /** Its function returns it. */
  returns = false;
  constructor(a: Analysis, from: ts.CallExpression, place: Place, seen = new Set<ts.Node>()) {
    this.a = a;
    this.from = from;
    this.place = place;
    this.seen = seen;
  }

  value(x: ts.Node): Open | undefined {
    const y = outerOf(x);
    const p = y.parent;
    if (this.seen.has(y)) return undefined;
    this.seen.add(y);
    if (ts.isAwaitExpression(p)) return this.waited(p);
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === y)) return this.returned(p, y);
    // (An async generator waits for what it yields.)
    if (ts.isYieldExpression(p)) return !p.asteriskToken && isFnNode(this.place.fn) && isAsync(this.place.fn) ? this.waited(p) : { at: p, is: "elsewhere" };
    if (asks(p, y)) return { at: ts.isIfStatement(p) || ts.isTemplateSpan(p) ? y : p, is: "tested" };
    if (ts.isConditionalExpression(p)) return this.value(p);
    if (ts.isBinaryExpression(p)) {
      if (p.operatorToken.kind === K.CommaToken && p.left === y) return this.isDropped(p);
      if (p.operatorToken.kind !== K.EqualsToken) return this.value(p);
      const to = skipOuter(p.left);
      const held = ts.isIdentifier(to) ? this.named(this.a.declOf(to), p) : ts.isElementAccessExpression(to) ? this.listOf(to.expression, p) : { at: p, is: "elsewhere" as const };
      return held ?? (ts.isExpressionStatement(outerOf(p).parent) ? undefined : this.value(p));
    }
    if (ts.isVariableDeclaration(p)) return ts.isIdentifier(p.name) ? this.named(p, p) : { at: p, is: "elsewhere" };
    // (`who = ctx.auth.getUserIdentity()`: a default, of a parameter or in a pattern, is under a name of the same function.)
    if ((ts.isParameter(p) || ts.isBindingElement(p)) && p.initializer === y && ts.isIdentifier(p.name)) return this.named(p, p);
    if (ts.isArrayLiteralExpression(p)) return this.list(p);
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p)) return this.isDropped(p);
    if (ts.isPropertyAccessExpression(p) && isSettle(p.parent)) return x === this.from || p.name.text === "then" ? this.waited(p.parent) : { at: p.parent, is: "elsewhere" }; // (what comes after it is asked of the `.then()`)
    if (ts.isPropertyAccessExpression(p) && p.name.text === "then") return { at: p, is: "tested" };
    if (ts.isCallExpression(p) && p.expression !== y) {
      const callee = skipOuter(p.expression);
      if (ts.isPropertyAccessExpression(callee) && PUTS.has(callee.name.text) && ts.isExpressionStatement(outerOf(p).parent)) return this.listOf(callee.expression, p);
      if (promiseStatic(p) === "resolve") return this.value(p);
      return isTest(this.a, p) ? { at: p, is: "tested" } : this.given(p, y);
    }
    return { at: ts.isIdentifier(x) && !ts.isShorthandPropertyAssignment(p) ? (ts.isExpression(p) ? p : x) : x, is: "elsewhere" };
  }
  private waited(at: ts.Node): Open | undefined {
    this.waits = true;
    return isSame(placeOf(this.a, at), this.place) ? this.before(at) : { at, is: "apart" };
  }
  /**
   * What runs between the call and `at`, where it is waited for, and shows that its error comes sooner, or what it writes:
   * a way out (`if (!row) return null`), a write, in a `try` a variable that is set. (Two reads: whichever comes first.)
   */
  private before(at: ts.Node): Open | undefined {
    const a = this.a;
    const { from, place } = this;
    const isIn = (n: ts.Node, of: ts.Node): boolean => of.pos <= n.pos && n.end <= of.end && n.getSourceFile() === of.getSourceFile();
    if (a.isSyncCtxCall(from) || a.isQueryTerminal(from) || promiseStatic(from)) return undefined; // (made at once in Convex too)
    const body = (place.fn as ts.FunctionLikeDeclaration).body ?? place.fn;
    const { does, fails } = this.effects(from);
    // (What throws in a query or a mutation, outside a `try`, leaves nothing written.)
    if (!place.region && !caught.has(place.fn)) caught.set(place.fn, mayCatch(a, place.fn));
    const isCaught = !!place.region || caught.get(place.fn)!;
    const isLoop = (n: ts.Node): boolean => ts.isIterationStatement(n, false) || (ts.isCallExpression(n) && n !== from && !!n.arguments[0] && isFnNode(skipOuter(n.arguments[0])) && !!eachOf(a, skipOuter(n.arguments[0])) && isIn(from, n.arguments[0]));
    let start = isIn(from, body) ? from.end : body.pos;
    let end = at.getStart();
    if (isIn(from, at)) {
      // `await Promise.all([check(ctx), log(ctx)])`: when one throws, the others were called too in Convex.
      if (!fails || !isCaught) return undefined;
      for (let n: ts.Node = from; n !== at; n = n.parent) if (does === 2 && isLoop(n)) return { at: from, is: "before" };
      let next: ts.Node | undefined;
      const visit = (n: ts.Node): void => {
        if (next || n.end <= from.end || (ts.isFunctionLike(n) && !eachOf(a, n))) return;
        if (n.pos >= from.end && (ts.isCallExpression(n) || ts.isNewExpression(n)) && this.effectsOf(n).does === 2) return void (next = n);
        ts.forEachChild(n, visit);
      };
      visit(at);
      return next && { at: next, is: "before" };
    }
    // All of a loop, when the call is made in it for each and waited for after it.
    if (isIn(from, body))
      for (let n: ts.Node = from; n !== body; n = n.parent) {
        if (!isLoop(n)) continue;
        if (!isIn(at, n)) start = n.getStart();
        else if (end < start) (start = n.getStart()), (end = n.end);
      }
    const isBefore = (n: ts.Node): boolean => {
      if (ts.isReturnStatement(n) || ts.isThrowStatement(n) || ts.isBreakOrContinueStatement(n)) return (fails || does === 2) && !this.isOfCallback(n);
      if (fails && place.region && this.sets(n)) return true;
      if (!ts.isCallExpression(n) && !ts.isNewExpression(n)) return false;
      const other = this.effectsOf(n).does;
      return (does === 2 && other > 0) || (other === 2 && (does === 1 || (fails && isCaught)));
    };
    let first: ts.Node | undefined;
    const visit = (n: ts.Node): void => {
      if (first || n.end <= start || n.pos >= end || n === from || n === at || (ts.isFunctionLike(n) && !eachOf(a, n))) return;
      if (n.getStart() >= start && n.end <= end && isBefore(n)) return void (first = n);
      ts.forEachChild(n, visit);
    };
    visit(body);
    return first && { at: first, is: "before" };
  }
  /** `return` in `ids.forEach((id) => { ... })`. */
  private isOfCallback(n: ts.Node): boolean {
    for (let p = n.parent; p && p !== this.place.fn; p = p.parent) if (ts.isFunctionLike(p)) return true;
    return false;
  }
  /** A variable or a member that is set, or a list that is changed, other than what the walk is about. */
  private sets(n: ts.Node): boolean {
    const isOwn = (e: ts.Node): boolean => ts.isIdentifier(e) && this.seen.has(this.a.declOf(e)!);
    if (ts.isBinaryExpression(n) || ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) {
      const to = skipOuter(ts.isBinaryExpression(n) ? n.left : n.operand);
      return !!writeOf(to) && !isOwn(to);
    }
    if (!ts.isCallExpression(n) || !ts.isExpressionStatement(outerOf(n).parent)) return false;
    const callee = skipOuter(n.expression);
    return ts.isPropertyAccessExpression(callee) && !isOwn(skipOuter(callee.expression));
  }
  /** What code does with the database: nothing, reads it (1), or writes (2: also what is not known), and whether it may throw. */
  private effects(n: ts.Node, seen = new Set<ts.Node>()): Effects {
    const all: Effects = { does: 0, fails: false };
    const visit = (x: ts.Node): void => {
      if (ts.isThrowStatement(x)) all.fails = true;
      if (ts.isCallExpression(x) || ts.isNewExpression(x)) {
        const { does, fails } = this.effectsOf(x, seen);
        all.does = Math.max(all.does, does) as Effects["does"];
        all.fails ||= fails;
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
    return all;
  }
  private effectsOf(x: ts.CallExpression | ts.NewExpression, seen = new Set<ts.Node>()): Effects {
    const a = this.a;
    const segs = ts.isCallExpression(x) ? a.chain(x) : undefined;
    if (segs?.[0] === "auth") return { does: 0, fails: false };
    if (segs) return { does: (a.isSyncCtxCall(x) || segs.includes("query")) && !segs.some((s) => WRITES.has(s)) ? 1 : 2, fails: false };
    if (a.isQueryValue(x) || (ts.isCallExpression(x) && a.isQueryTerminal(x))) return { does: 1, fails: false };
    const f = ts.isCallExpression(x) ? a.functionOf(skipOuter(x.expression)) : undefined;
    if (f?.body) return seen.has(f) ? { does: 0, fails: false } : (seen.add(f), this.effects(f.body, seen));
    // (`ids.filter(...)`, `Object.keys(x)`, `console.log(x)`: the language's own.)
    const of = a.checker.getResolvedSignature(x)?.declaration?.getSourceFile();
    return { does: (x.arguments ?? []).some((e) => a.ctxPath(e)) ? 2 : 0, fails: !of || !a.program.isSourceFileDefaultLibrary(of) };
  }
  isDropped(at: ts.Node): Open | undefined {
    this.drops = true;
    return this.place.region ? { at, is: "apart" } : undefined;
  }
  /** Its caller waits for it: what it calls there is a call like this one. */
  private returned(p: ts.Node, y: ts.Node): Open | undefined {
    const f = isFnNode(p) ? p : runOf(p);
    const each = eachOf(this.a, f);
    const up = outerOf(f).parent as ts.CallExpression;
    if (each) return each === "map" || each === "flatMap" ? this.list(up) : each === "forEach" ? this.isDropped(up) : { at: up, is: "tested" };
    const at = placeOf(this.a, y);
    if (at.fn !== this.place.fn) return { at: p, is: "apart" };
    this.waits = this.returns = true;
    return at.region || this.place.region ? { at: p, is: "apart" } : this.before(y); // (The `try` is left by then.)
  }

  /** A `const`, a `let` or a parameter of the same function: every use of it. */
  private named(d: ts.Node | undefined, at: ts.Node): Open | undefined {
    if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || !this.isHere(d)) return { at, is: "elsewhere" };
    return this.seen.has(d) ? undefined : this.each(d, (r) => this.value(r));
  }
  private isHere(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement): boolean {
    return (!ts.isVariableDeclaration(d) || ts.isVariableDeclarationList(d.parent)) && !(ts.isParameter(d) && ts.isParameterPropertyDeclaration(d, d.parent)) && placeOf(this.a, d).fn === this.place.fn && !this.a.references.exposed(d);
  }
  private each(d: ts.Node, to: (r: ts.Identifier) => Open | undefined): Open | undefined {
    this.seen.add(d);
    const [waits, drops] = [this.waits, this.drops];
    this.waits = this.drops = false;
    let first: Open | undefined;
    for (const r of this.a.references.of(d)) {
      if (writeOf(r) || isInType(r)) continue;
      const is = to(r);
      // (What is asked of it says more than where it goes.)
      if (is && (!first || (first.is !== "tested" && is.is === "tested"))) first = is;
    }
    if (!first && !this.waits) first = this.isDropped(d);
    this.waits ||= waits;
    this.drops ||= drops;
    return first;
  }
  /** Handed to a function of the app by its name, that only awaits or returns that parameter. Its error comes there. */
  private given(call: ts.CallExpression, x: ts.Node): Open | undefined {
    const at: Open = { at: call, is: "elsewhere" };
    const a = this.a;
    const callee = skipOuter(call.expression);
    const f = ts.isIdentifier(callee) || (ts.isPropertyAccessExpression(callee) && a.isModule(callee.expression)) ? a.functionOf(callee) : undefined;
    const i = call.arguments.indexOf(x as ts.Expression);
    const d = f?.parameters[i];
    if (!f || !d || i < 0 || call.arguments.slice(0, i).some(ts.isSpreadElement) || d.dotDotDotToken || !ts.isIdentifier(d.name) || a.references.isWritten(d) || a.declaredAs(callee).length > 1) return at;
    if (f.body && /\barguments\b/.test(f.body.getText())) return at;
    if (this.seen.has(d)) return undefined;
    const inner = new Walk(a, this.from, { fn: f, region: undefined }, this.seen);
    const is = inner.each(d, (r) => inner.value(r));
    this.waits ||= inner.waits;
    this.drops ||= inner.drops;
    if (is) return is;
    // (In a `try`, what runs in it before that `await` counts too.)
    if (this.place.region || !isSame(placeOf(a, call), this.place)) return { at: call, is: "apart" };
    const before = this.before(call);
    if (before) return before;
    return inner.returns && !isAsync(f) ? this.value(call) : undefined;
  }

  /** A list with it in it. */
  list(x: ts.Node): Open | undefined {
    const y = outerOf(x);
    const p = y.parent;
    if (this.seen.has(y)) return undefined;
    this.seen.add(y);
    const open: Open = { at: x, is: "elsewhere" };
    if (ts.isCallExpression(p) && p.expression !== y) return promiseStatic(p) === "all" ? this.value(p) : isTest(this.a, p) ? undefined : { at: p, is: "elsewhere" };
    // (A loop that waits, over an array written there: `settle` asks what it goes over.)
    if (ts.isForOfStatement(p) && p.expression === y && p.awaitModifier && !ts.isIdentifier(x)) return this.waited(p);
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === y)) {
      const f = isFnNode(p) ? p : runOf(p);
      return eachOf(this.a, f) === "flatMap" ? this.list(outerOf(f).parent) : open;
    }
    if (ts.isYieldExpression(p) && p.asteriskToken && !ts.isIdentifier(x)) return this.waited(p);
    if (ts.isVariableDeclaration(p)) return ts.isIdentifier(p.name) ? this.listNamed(p, p) : open;
    if (ts.isConditionalExpression(p) || (ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind))) return ts.isConditionalExpression(p) && p.condition === y ? undefined : this.list(p);
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === K.EqualsToken && p.right === y && ts.isIdentifier(skipOuter(p.left)) && ts.isExpressionStatement(outerOf(p).parent)) return this.listNamed(this.a.declOf(skipOuter(p.left)), p);
    if (ts.isSpreadElement(p)) {
      if (ts.isArrayLiteralExpression(p.parent)) return this.list(p.parent);
      const callee = ts.isCallExpression(p.parent) ? skipOuter(p.parent.expression) : undefined;
      return callee && ts.isPropertyAccessExpression(callee) && PUTS.has(callee.name.text) && ts.isExpressionStatement(outerOf(p.parent).parent) ? this.listOf(callee.expression, p.parent) : open;
    }
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p)) return this.isDropped(p);
    if (ts.isElementAccessExpression(p) && p.expression === y && writeOf(p)) return undefined;
    if (ts.isPropertyAccessExpression(p) && p.expression === y) {
      const call = outerOf(p).parent;
      if (!ts.isCallExpression(call)) return p.name.text === "length" ? undefined : { at: p, is: "elsewhere" };
      if (PUTS.has(p.name.text) && ts.isExpressionStatement(outerOf(call).parent)) return undefined;
      return { at: call, is: "tested" };
    }
    return open;
  }
  private listOf(e: ts.Expression, at: ts.Node): Open | undefined {
    const x = skipOuter(e);
    return ts.isIdentifier(x) ? this.listNamed(this.a.declOf(x), at) : { at, is: "elsewhere" };
  }
  private listNamed(d: ts.Node | undefined, at: ts.Node): Open | undefined {
    if (!d || !ts.isVariableDeclaration(d) || !this.isHere(d)) return { at, is: "elsewhere" };
    return this.seen.has(d) ? undefined : this.each(d, (r) => this.list(r));
  }
}
const isInType = (n: ts.Node): boolean => {
  for (let p = n.parent; p && !ts.isStatement(p); p = p.parent) if (ts.isTypeNode(p) && !ts.isExpressionWithTypeArguments(p)) return true;
  return false;
};
