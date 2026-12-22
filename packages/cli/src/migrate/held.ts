// Promises held before they are awaited (#238 item 6): `const p = load(ctx, id); ...; await p`, and arrays of them. In
// Convex the load starts where it is called and its result, or its error, arrives where it is awaited. Synchronous, both
// happen at the call. That is the same program unless something in between can tell, and these are the ways it can:
//
//  a. the variable is tested for "was it started" (`p ? await p : ...`): a Promise is always truthy, a document or null
//     is not. Rewritten to `=== undefined` where the types allow it, else a blocker;
//  b. a `try` around the await that is not around the call (or the other way around): the error is caught elsewhere;
//  c. a write between the two that a later step of the load would have seen (its first step had already been issued);
//  d. a `Promise.all` whose failure is caught while the mutation goes on: the other elements' writes had started in
//     Convex, and the ones after the failure never run in Ember.
//
// Whatever cannot be shown to be none of these keeps the function as it was, with a manual item that says what to do.
import ts from "typescript";
import { forEachDirect, isAsync, isFnNode, isSettle, LOGICAL, norm, promiseReturn, promiseStatic, skipOuter, writeOf, type Analysis, type FnNode } from "./analyze.ts";
import { inTry, repeatable, type Cache } from "./caches.ts";

/** What a piece of code reads and writes, by table; `*`: some table, not known which. */
export interface Effects {
  reads: Set<string>;
  writes: Set<string>;
}
export const noEffects = (): Effects => ({ reads: new Set(), writes: new Set() });
const merge = (to: Effects, from: Effects): Effects => {
  for (const t of from.reads) to.reads.add(t);
  for (const t of from.writes) to.writes.add(t);
  return to;
};
/** A table both sets name (`*` names every table). */
const shared = (a: ReadonlySet<string>, b: ReadonlySet<string>): string | undefined => {
  if (!a.size || !b.size) return undefined;
  if (a.has("*")) return [...b][0];
  if (b.has("*")) return [...a][0];
  return [...a].find((t) => b.has(t));
};
const DB_READS = new Set(["get", "query"]);
const DB_WRITES = new Set(["insert", "patch", "replace", "delete"]);
/** Methods that call their callback and let its error through (arrays, `Promise`). */
const PASSES_ERRORS = /^(map|forEach|flatMap|filter|reduce|reduceRight|find|findIndex|findLast|findLastIndex|some|every|from|then|finally)$/;

/** The rewrite of a slot tested for presence: its `null`s start as `undefined`, its tests compare with `undefined`. */
export interface SlotPlan {
  nulls: ts.Expression[];
  /** `to`: a comparison to put after the name; `or`: `p ?? x` (`||`, `??=`, `||=`), as a conditional. */
  tests: Array<{ node: ts.Expression; to: string } | { node: ts.BinaryExpression; or: true }>;
  /** Uses that read the empty slot's `null`: `(p ?? null)`. */
  reads: ts.Expression[];
  /** `p!`, over a result that can be null. */
  present: ts.NonNullExpression[];
  /** The entry of a cache, whose tests ask the cache itself: `cache.has(key)`, exact whatever the results are. */
  has?: { get: ts.CallExpression; or: ts.BinaryExpression[]; tests: Array<{ node: ts.Expression; missing: boolean }>; full: ts.Expression[] };
  box?: undefined;
}
/**
 * The other rewrite, exact whatever the load answers: the slot holds `{ value: load() }` where it was started, so its
 * tests, its `null`s and its `undefined`s stay as they are, and what reads it reads `p.value`.
 */
export interface BoxPlan {
  box: true;
  starts: ts.Expression[];
  /** Reads; `sure`: known to be started there, else `null` or `undefined` is what an unstarted one reads as. */
  reads: Array<{ node: ts.Identifier; sure: boolean }>;
  /** `(p ??= load())` where its value is read. */
  given: ts.BinaryExpression[];
  ors: ts.BinaryExpression[];
  /** What an unstarted one reads as; `p`: itself, whichever empty value it is. */
  empty: "null" | "undefined" | "p";
  /** Casts around the whole value, whose Promise becomes a box too. */
  casts: ts.TypeNode[];
}
/** What a load may answer: always truthy, perhaps `undefined`, perhaps `null`. */
export interface Answer {
  truthy: boolean;
  maybeUndefined: boolean;
  nullable: boolean;
}
const OBJECT: Answer = { truthy: true, maybeUndefined: false, nullable: false };
const FALSY: Answer = { truthy: false, maybeUndefined: false, nullable: false };
const NULLABLE: Answer = { truthy: false, maybeUndefined: false, nullable: true };
const UNDEFINED: Answer = { truthy: false, maybeUndefined: true, nullable: false };
/** All of them together; undefined when one is not known. */
export const either = (xs: ReadonlyArray<Answer | undefined>): Answer | undefined =>
  xs.length && xs.every((x) => x) ? { truthy: xs.every((x) => x!.truthy), maybeUndefined: xs.some((x) => x!.maybeUndefined), nullable: xs.some((x) => x!.nullable) } : undefined;
/** What the reads of a ctx answer, by their last name. */
const READS = new Map<string, Answer>([...["get", "first", "unique", "getUserIdentity", "getUrl", "getMetadata"].map((k) => [k, NULLABLE] as const), ...["collect", "take", "paginate"].map((k) => [k, OBJECT] as const), ...["insert", "generateUploadUrl", "runAfter", "runAt"].map((k) => [k, FALSY] as const)]);
/** The parts of a `Promise.all` argument that become functions: elements of a literal, callbacks of a `map`. */
export interface RunAll {
  elements: ts.Expression[];
  callbacks: Array<{ fn: ts.Expression; params: number }>;
  /** The `catch` that may tell the order apart (what still ran in Convex, and which error came first): for a person to read. */
  review?: ts.Node;
}
/** A place where a failure is caught and the mutation goes on. */
interface Catcher {
  node: ts.Node;
  /** It reads the error. */
  looks: boolean;
  /** Not a `catch`: a function or a use the analysis does not follow. */
  unseen: boolean;
  /** It is handed the Promise, or the function that makes it: once synchronous the error may be thrown before its `try`. */
  handed: boolean;
  /** What the mutation may do from there on. */
  after: () => Effects;
}
export interface Hazard {
  node: ts.Node;
  why: string;
  /** The hazard is one only while this is true (what it is about becomes synchronous). */
  when: () => boolean;
  /** It was one when everything else had settled, so it keeps the function as it was (and `when` is false from then on). */
  fired?: boolean;
}

/** `x` with the parentheses, casts and `!` around it. */
export function outer(x: ts.Expression): ts.Expression {
  for (;;) {
    const p = x.parent;
    if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p)) x = p;
    else return x;
  }
}
const skipParens = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? skipParens(e.expression) : e);
const isMap = (t: ts.Type) => (t.isUnion() ? t.types : [t]).some((p) => /^(Weak|Readonly)?Map$/.test(p.getSymbol()?.name ?? ""));
export const OR = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);
/** `p = x`, `p ??= x`, `p ||= x`. */
const GIVES = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);
const isLoop = (n: ts.Node) => ts.isIterationStatement(n, false);
export const isNull = (e: ts.Expression) => skipOuter(e).kind === ts.SyntaxKind.NullKeyword;
const isNullType = (t: ts.TypeNode) => ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword;
export const isUndefined = (e: ts.Expression) => {
  const x = skipOuter(e);
  return (ts.isIdentifier(x) && x.text === "undefined") || ts.isVoidExpression(x);
};
export const fnOf = (n: ts.Node): FnNode | undefined => {
  let p: ts.Node | undefined = n.parent;
  while (p && !isFnNode(p)) p = p.parent;
  return p;
};
/** The `try` statements whose `catch` or `finally` would answer for an error thrown at `n`, up to `top`. */
export function triesAround(n: ts.Node, top: ts.Node): ts.TryStatement[] {
  const out: ts.TryStatement[] = [];
  for (let p = n; p !== top && p.parent; p = p.parent) {
    const t = p.parent;
    if (ts.isTryStatement(t) && (t.tryBlock === p || (t.catchClause === p && t.finallyBlock))) out.push(t);
  }
  return out;
}
/** Whether a block's end is never reached: it returns or throws on every way through. */
function leaves(b: ts.Block): boolean {
  const ends = (s: ts.Statement | undefined): boolean =>
    !!s &&
    (ts.isReturnStatement(s) ||
      ts.isThrowStatement(s) ||
      (ts.isBlock(s) && ends(s.statements[s.statements.length - 1])) ||
      (ts.isIfStatement(s) && !!s.elseStatement && ends(s.thenStatement) && ends(s.elseStatement)) ||
      (ts.isTryStatement(s) && ((!!s.finallyBlock && ends(s.finallyBlock)) || (ends(s.tryBlock) && (!s.catchClause || ends(s.catchClause.block))))));
  return ends(b);
}
/** Whether a `catch` never lets the code after it run: it ends in a `throw` and leaves in no other way. */
function rethrows(block: ts.Block): boolean {
  const ends = (s: ts.Statement | undefined): boolean =>
    !!s && (ts.isThrowStatement(s) || (ts.isBlock(s) && ends(s.statements[s.statements.length - 1])) || (ts.isIfStatement(s) && !!s.elseStatement && ends(s.thenStatement) && ends(s.elseStatement)));
  let leaves = false;
  const visit = (n: ts.Node): void => {
    if (isFnNode(n)) return;
    if (ts.isReturnStatement(n) || ts.isBreakStatement(n) || ts.isContinueStatement(n)) leaves = true;
    ts.forEachChild(n, visit);
  };
  visit(block);
  return !leaves && ends(block);
}

/** Whether an expression awaits something itself. */
function awaits(e: ts.Node): boolean {
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (isFnNode(n)) return;
    if (ts.isAwaitExpression(n)) hit = true;
    if (!hit) ts.forEachChild(n, visit);
  };
  visit(e);
  return hit;
}
/** Whether a `catch` or a handler may throw by itself. */
function mayThrow(b: ts.Node): boolean {
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (ts.isThrowStatement(n)) hit = true;
    if (!hit && !isFnNode(n)) ts.forEachChild(n, visit);
  };
  visit(b);
  return hit;
}

/** What a reference tests, when it asks whether the slot is empty: the expression to replace and its replacement. */
export function testOf(r: ts.Expression): { node: ts.Expression; to: "empty" | "full"; strict?: "null" | "undefined" } | undefined {
  const x = outer(r);
  const p = x.parent;
  if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return { node: p, to: "empty" };
  if (ts.isBinaryExpression(p)) {
    const other = p.left === x ? p.right : p.left;
    const op = p.operatorToken.kind;
    const eq = op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsEqualsToken;
    const ne = op === ts.SyntaxKind.ExclamationEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken;
    const strict = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken;
    if ((eq || ne) && (isNull(other) || isUndefined(other))) return { node: p, to: eq ? "empty" : "full", ...(strict ? { strict: isNull(other) ? "null" : "undefined" } : {}) };
  }
  return isCondition(x) ? { node: x, to: "full" } : undefined;
}
/** Whether only the truth of `x` counts. */
function isCondition(x: ts.Expression): boolean {
  const p = x.parent;
  if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) return p.expression === x;
  if (ts.isForStatement(p) || ts.isConditionalExpression(p)) return p.condition === x;
  if (ts.isPrefixUnaryExpression(p)) return p.operator === ts.SyntaxKind.ExclamationToken;
  if (ts.isParenthesizedExpression(p)) return isCondition(p);
  if (ts.isBinaryExpression(p) && (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || p.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return isCondition(p);
  return false;
}

export class Held {
  private readonly a: Analysis;
  private readonly cache = new Map<FnNode, Hazard[]>();
  private readonly slots = new Map<ts.VariableDeclaration, SlotPlan | BoxPlan | string | null>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** What makes `fn` answer differently once its held promises are values. */
  hazards(fn: FnNode): Hazard[] {
    const hit = this.cache.get(fn);
    if (hit) return hit;
    const out: Hazard[] = [];
    if (this.a.typeless) return out; // (the report's cheap mode: it asks for no types)
    this.cache.set(fn, out);
    forEachDirect(fn, (n) => {
      if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name) && ts.isVariableDeclarationList(n.parent) && n.parent.flags & ts.NodeFlags.Const) this.ofConst(fn, n, out);
      else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && ts.isVariableDeclarationList(n.parent) && !(n.parent.flags & ts.NodeFlags.Const)) this.ofLet(fn, n, out);
      else if (ts.isCallExpression(n) && promiseStatic(n) === "all" && n.arguments[0]) this.ofAll(n, n.arguments[0], () => this.a.arrayOfSync(n.arguments[0]!), out);
      else if (ts.isCallExpression(n)) {
        const each = this.a.asyncMapOf(n)?.fn; // (a `Promise.all` in convex-helpers)
        if (each) this.ofAll(n, each, () => this.a.classify(n).k === "sync", out);
      }
    });
    return out;
  }

  // -------------------------------------------------------------------------------- a held promise (a, b, c)

  private ofConst(fn: FnNode, d: ts.VariableDeclaration, out: Hazard[]): void {
    const init = skipOuter(d.initializer!);
    if (ts.isAwaitExpression(init) || isFnNode(init)) return;
    const name = d.name.getText();
    const refs = this.refs(d);
    const alls = refs.filter((r) => this.inAll(r));
    // An array of promises: started where each value gets in, awaited at the `Promise.all`.
    const isArray = (x: ts.Expression): boolean => {
      const e = skipOuter(x);
      if (ts.isConditionalExpression(e)) return isArray(e.whenTrue) && isArray(e.whenFalse);
      return ts.isArrayLiteralExpression(e) || (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ["map", "flatMap", "from"].includes(e.expression.name.text));
    };
    const array = alls.length > 0 && isArray(init);
    if (!array && !ts.isCallExpression(init) && !ts.isConditionalExpression(init) && !(ts.isBinaryExpression(init) && LOGICAL.has(init.operatorToken.kind))) return;
    if (!array && !this.wasPromise(fn, d, refs)) return;
    const when = array ? () => this.a.arrayOfSync(d.name as ts.Identifier) : () => this.a.classify(d.initializer!).k === "sync";
    // (What is read from a cache was started where it was put in: `ofCache`.)
    const leaves = array ? [] : this.leavesOf(d)!;
    const cached = leaves.some((x) => this.a.caches.readBy(x));
    const literal = array && ts.isArrayLiteralExpression(init) ? init.elements.map((x) => (ts.isSpreadElement(x) ? x.expression : x)) : cached ? leaves.filter((x) => !this.a.caches.readBy(x) && !isNull(x) && !isUndefined(x)) : [init];
    // (`const p = load(id); ps.push(p)`: started where `p` is.)
    const starts = array ? [...literal, ...this.a.valuesAdded(d)].filter((x) => !ts.isLiteralExpression(skipOuter(x))).flatMap((x) => this.begun(x)) : literal;
    const uses = array ? alls : refs.filter((r) => !testOf(r) && !this.isAlias(r) && !this.isStored(r));
    if (!array) this.ofSlot(d, refs, when, out);
    const first = uses.filter((u) => !uses.some((v) => v !== u && this.settledBefore(v, u)));
    for (const use of first) {
      for (const start of starts) {
        const b = this.caughtApart(fn, start, use, name);
        if (b) out.push({ node: use, when, why: b });
        const c = b ? undefined : this.wroteBetween(fn, start, use, name);
        if (c) out.push({ node: use, when, why: c });
        if (b || c) break;
      }
    }
  }
  /** a: its tests cannot be rewritten. */
  private ofSlot(d: ts.VariableDeclaration, refs: readonly ts.Identifier[], when: () => boolean, out: Hazard[]): void {
    const slot = this.slot(d);
    if (typeof slot !== "string") return;
    const at = refs.find((r) => testOf(r) || this.orOf(r) || this.andOf(r))!;
    out.push({ node: d, when, why: `\`${d.name.getText()}\` (a Promise in Convex, always truthy), tested for whether it was started at line ${this.a.line(at)}: once synchronous it holds the result, which can itself be empty (${slot}). Test what decides whether to load it instead, or start it as \`undefined\` and compare with \`=== undefined\`` });
  }
  /** A `let` that is given Promises: `let p; if (a) p = load(ctx)`, `pending ??= load(ctx)` in a function inside. */
  private ofLet(fn: FnNode, d: ts.VariableDeclaration, out: Hazard[]): void {
    const leaves = this.leavesOf(d);
    const starts = leaves?.filter((x) => !isNull(x) && !isUndefined(x) && !this.a.caches.readBy(x));
    if (!leaves || !starts || !(starts.length < leaves.length && leaves.some((x) => this.a.caches.readBy(x))) && !starts.some((x) => this.a.classify(x).k === "sync")) return;
    const refs = this.refs(d);
    if (!this.wasPromise(fn, d, refs)) return;
    const name = d.name.getText();
    const when = () => this.a.classify(d.name as ts.Identifier).k === "sync";
    this.ofSlot(d, refs, when, out);
    const uses: ts.Expression[] = refs.filter((r) => !testOf(r) && !this.isAlias(r) && !this.isStored(r) && !this.isWritten(r));
    for (const r of refs) {
      const w = outer(r).parent;
      if (this.isWritten(r) && ts.isExpression(w) && !ts.isExpressionStatement(outer(w).parent)) uses.push(w); // `return (p ??= load())`
    }
    const memo = refs.some((r) => testOf(r) || this.orOf(r));
    for (const start of starts) {
      const f = fnOf(start)!;
      const after = uses.filter((u) => fnOf(u) === f && u.getStart() > start.end);
      for (const use of uses) {
        if (after.includes(use) && after.some((v) => v !== use && this.settledBefore(v, use))) continue;
        const why = fnOf(use) === f ? (this.caughtApart(f, start, use, name) ?? this.wroteBetween(f, start, use, name)) : this.across(start, use, name, uses.some((u) => fnOf(u) === f));
        if (why) out.push({ node: use, when, why });
        if (why) break;
      }
      let again = f !== fnOf(d);
      for (let p: ts.Node = start; p !== f && p.parent; p = p.parent) if (isLoop(p) && !(p.pos <= d.pos && p.end >= d.end)) again = true;
      const why = memo && again ? (this.askedAgain(start, name, refs, fnOf(d)!) ?? this.missed(start, refs.filter((r) => !this.isWritten(r)), name, fnOf(d)!)) : undefined;
      if (why) out.push({ node: start, when, why });
    }
  }

  // ------------------------------------------------------------------------------------------------ caches

  /** What makes a cache of Promises answer differently once it holds their results. */
  ofCache(c: Cache): string | undefined {
    const ends = c.takes.flatMap((t) => this.ends(t));
    for (const s of c.starts) {
      for (const start of this.begun(s.e)) {
        const f = fnOf(start);
        if (!f || this.a.classify(start).k === "value") continue;
        const here = ends.some((e) => fnOf(e) === f) || this.ends(start).length > 0;
        for (const end of ends) {
          const why = fnOf(end) === f ? (this.caughtApart(f, start, end, c.name) ?? this.wroteBetween(f, start, end, c.name)) : this.across(start, end, c.name, here);
          if (why) return why;
        }
        const alone = this.floats(f) && ends[0] ? this.leftRunning(start, ends[0], c.name) : undefined;
        const why = alone ?? this.askedAgain(start, c.name, c.sees, c.lives) ?? this.missed(start, c.sees, c.name, c.lives, this.twinLoads(start, c)) ?? (c.takes.some((t) => fnOf(t) === f) ? undefined : this.marks(start, f, c));
        if (why) return why;
      }
    }
    return undefined;
  }
  /** The calls that start what `e` holds, through the variables it was held in. */
  private begun(e: ts.Expression, depth = 0): ts.Expression[] {
    const x = skipOuter(e);
    if (depth > 6) return [x];
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      const leaves = d && ts.isVariableDeclaration(d) && fnOf(d) ? this.leavesOf(d) : null;
      return leaves ? leaves.flatMap((y) => this.begun(y, depth + 1)) : [x];
    }
    return this.leaves(x).flatMap((y) => (isNull(y) || isUndefined(y) || this.a.caches.readBy(y) ? [] : [y]));
  }
  /** Where the Promise `e` gives is awaited, returned or handed on. */
  private ends(e: ts.Expression, seen = new Set<ts.Node>()): ts.Expression[] {
    const x = outer(e);
    if (seen.has(x) || testOf(x)) return [];
    seen.add(x);
    const p = x.parent;
    if (this.isStored(x) || ts.isExpressionStatement(p) || ts.isVoidExpression(p)) return [];
    if (ts.isConditionalExpression(p)) return this.ends(p, seen);
    let d: ts.Declaration | undefined;
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) d = p;
    else if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      const left = skipOuter(p.left);
      if (p.right === x && (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken || op === ts.SyntaxKind.BarBarEqualsToken) && ts.isIdentifier(left)) {
        d = this.a.declOf(left);
        return [...(d && ts.isVariableDeclaration(d) ? this.a.refsOf(d).filter((r) => !this.isWritten(r)).flatMap((r) => this.ends(r, seen)) : []), ...this.ends(p, seen)];
      }
      if (LOGICAL.has(op)) return this.ends(p, seen);
    }
    return d && ts.isVariableDeclaration(d) ? this.a.refsOf(d).filter((r) => !this.isWritten(r)).flatMap((r) => this.ends(r, seen)) : [x];
  }
  /** b and c between two functions: which `try`, and which writes, are around each depends on who calls them. */
  private across(start: ts.Expression, end: ts.Expression, name: string, settledHere: boolean): string | undefined {
    const t = inTry(start) ?? inTry(end);
    if (t) return `\`${norm(start, 40)}\` (line ${this.a.line(start)}) starts what \`${name}\` holds and another function awaits it at line ${this.a.line(end)}, one of them in the \`try\` of line ${this.a.line(t)}. Once synchronous the error is thrown where it starts: start it and await it in the same \`try\``;
    return settledHere ? undefined : this.leftRunning(start, end, name);
  }
  /** c: started, and nobody waits for it before the handler goes on to write. */
  private leftRunning(start: ts.Expression, end: ts.Expression, name: string): string | undefined {
    const later = this.later(start);
    if (!later.reads.size && !later.writes.size) return undefined;
    const all = this.around(start);
    const table = shared(later.reads, all.writes) ?? shared(later.writes, new Set([...all.reads, ...all.writes]));
    return table === undefined ? undefined : `\`${norm(start, 40)}\` (line ${this.a.line(start)}) starts what \`${name}\` holds and it is awaited later, at line ${this.a.line(end)}, in a mutation that also writes ${table === "*" ? "a table the analysis cannot tell" : `\`${table}\``}, which a later step of it uses. Once synchronous it finishes where it starts: await it there, or start it where it is awaited`;
  }
  /** Whether some call of `f` lets the Promise it returns go on alone: `void load(id)`, `ids.forEach(load)`. */
  private floats(f: FnNode): boolean {
    return (this.a.usesOf(f) ?? []).some((u) => {
      const q = u.parent;
      if (!ts.isCallExpression(q)) return false;
      if (q.expression !== u) return ts.isPropertyAccessExpression(q.expression) && q.expression.name.text === "forEach";
      const p = outer(q).parent;
      return ts.isExpressionStatement(p) || ts.isVoidExpression(p);
    });
  }
  /**
   * A load that failed: Convex keeps its rejected Promise, and every later ask gets the same error; synchronous, nothing
   * is kept and it is asked again. The same error comes back unless something was written in between.
   */
  private askedAgain(start: ts.Expression, name: string, asks: readonly ts.Node[], lives: ts.Node): string | undefined {
    const own = this.total(start);
    if (!own.writes.size) {
      if (shared(own.reads, this.around(start).writes) === undefined) return undefined;
      if (!this.follows(start, own.reads, asks, lives)) return undefined;
    }
    const at = this.swallowed(start);
    return at ? `\`${norm(start, 40)}\` (line ${this.a.line(start)}), whose failure ${ts.isTryStatement(at) || ts.isCallExpression(at) ? "is" : "may be"} caught at ${this.a.where(at)} while the mutation goes on: in Convex \`${name}\` keeps the failed load and answers the next one that asks with the same error, and once synchronous it is loaded again. Let the error end the mutation, or keep the failure yourself` : undefined;
  }
  /**
   * A failed load that is caught, and something that would have found it kept: other than its own test, and than the
   * test of a load that is the same (asked again, it fails with the same error).
   */
  private missed(start: ts.Expression, sees: readonly ts.Node[], name: string, lives: ts.Node, twins: readonly ts.Expression[] = []): string | undefined {
    const beside = (n: ts.Node, load: ts.Expression) => {
      const f = fnOf(load)!;
      const [a, b] = [triesAround(n, f), triesAround(load, f)];
      return fnOf(n) === f && a.length === b.length && a.every((t, i) => t === b[i]);
    };
    const others = sees.filter((n) => !beside(n, start) && !twins.some((t) => beside(n, t)));
    const at = others.length && this.follows(start, undefined, others, lives) ? this.swallowed(start) : undefined;
    return at ? `\`${norm(start, 40)}\` (line ${this.a.line(start)}), whose failure ${ts.isTryStatement(at) || ts.isCallExpression(at) ? "is" : "may be"} caught at ${this.a.where(at)}: in Convex \`${name}\` keeps the failed load, which line ${this.a.line(others[0]!)} finds, and once synchronous nothing is kept. Keep what failed yourself, inside the \`catch\`` : undefined;
  }
  /** The other loads of a cache that do what `start` does for a key: the same function, given the key and the same rest. */
  private twinLoads(start: ts.Expression, c: Cache): ts.Expression[] {
    const said = (e: ts.Expression): string | undefined => {
      const x = skipOuter(e);
      const f = ts.isCallExpression(x) ? this.a.functionOf(x.expression) : undefined;
      const set = c.starts.find((s) => this.begun(s.e).includes(e));
      if (!f || !set || !ts.isCallExpression(x)) return undefined;
      const key = set.key && skipOuter(set.key).getText();
      const args = x.arguments.map((a) => {
        const y = skipOuter(a);
        const path = this.a.ctxPath(y);
        if (path) return path.join(".");
        if (y.getText() === key) return "<key>";
        const d = ts.isIdentifier(y) ? this.a.constDecl(y) : undefined;
        return ts.isLiteralExpression(y) || (d && !fnOf(d)) ? y.getText() : undefined;
      });
      return args.some((a) => a === undefined) ? undefined : `${this.a.where(f)} ${f.pos} ${args.join(",")}`;
    };
    const mine = said(start);
    return mine === undefined ? [] : c.starts.flatMap((s) => this.begun(s.e)).filter((e) => e !== start && said(e) === mine);
  }
  /**
   * Whether one of `asks` may run after `start` and, with `tables`, after a write to one of them in between. In the
   * order of the source; what is in a loop or in a callback runs in any order, and so does what a call does inside.
   * Followed up to the callers, as far as `lives` (the function the cache is made in).
   */
  private follows(start: ts.Node, tables: ReadonlySet<string> | undefined, asks: readonly ts.Node[], lives: ts.Node): boolean {
    const homes = new Set(asks.map(fnOf));
    const reached = new Map<ts.Node, boolean>();
    const asking = (n: ts.Node): boolean => {
      const seen = new Set<ts.Node>([n]);
      for (const f of seen) {
        const hit = reached.get(f);
        if (hit || (f !== n && homes.has(f as FnNode))) return true;
        if (hit === undefined) for (const g of f === n && !isFnNode(n) ? this.own(n).runs : this.own(f).runs) seen.add(g);
      }
      for (const f of seen) reached.set(f, false);
      return false;
    };
    const done = new Set<string>();
    const go = (from: ts.Node, wrote: boolean): boolean => {
      const f = fnOf(from);
      if (!f || done.has(`${from.pos} ${from.end} ${wrote}`)) return false;
      done.add(`${from.pos} ${from.end} ${wrote}`);
      const events: Array<{ n: ts.Node; anyOrder: ts.Node | undefined }> = [];
      const visit = (n: ts.Node, loop: ts.Node | undefined): void => {
        const inner = loop ?? (isLoop(n) || (isFnNode(n) && n !== f) ? n : undefined);
        ts.forEachChild(n, (c) => visit(c, inner));
        const again = !!inner && inner.pos <= from.pos && inner.end >= from.end;
        if ((ts.isCallExpression(n) || ts.isNewExpression(n) || asks.includes(n)) && (n.getStart() >= from.end || again)) events.push({ n, anyOrder: inner });
      };
      if (f.body) visit(f.body, undefined);
      const loops = new Map<ts.Node, { writes: boolean; asks: boolean }>();
      for (const { n, anyOrder } of events) {
        const call = ts.isCallExpression(n) || ts.isNewExpression(n);
        const w = !!tables && call && shared(tables, this.ofCall(n).writes) !== undefined;
        const q = asks.includes(n) || (call && asking(n));
        const loop = anyOrder && (loops.get(anyOrder) ?? { writes: false, asks: false });
        if (loop) loops.set(anyOrder, { writes: loop.writes || w, asks: loop.asks || q });
        const l = loop && loops.get(anyOrder!)!;
        if (q && (wrote || !tables || w)) return true;
        if (l?.writes && l.asks) return true;
        if (w) wrote = true;
      }
      if (f === lives || this.a.candidates.get(f)?.role === "handler") return false;
      const uses = this.a.usesOf(f);
      if (!uses) return true; // (its callers cannot all be seen)
      return uses.some((u) => {
        const call = u.parent as ts.CallExpression;
        // Handed over: run again for the next element, after what this one did.
        if (call.expression !== u && (!tables || shared(tables, this.total(f).writes) !== undefined)) return true;
        return go(call, wrote);
      });
    };
    return go(start, false);
  }
  /** `if (seen.has(id)) return; seen.set(id, walk(id))`, where the load comes back here: the entry was there before it went on. */
  private marks(start: ts.Expression, f: FnNode, c: Cache): string | undefined {
    const tests = c.sees.find((n) => fnOf(n) === f);
    if (!tests || !this.reaches(start, f)) return undefined;
    return `\`${norm(start, 40)}\` (line ${this.a.line(start)}) comes back to the function that starts it, which stops at what line ${this.a.line(tests)} finds: in Convex the entry is there while the load runs, and once synchronous only when it ends. Mark what was visited in a \`Set\` before the load`;
  }
  /** Whether running `n` can call `f`. */
  private reaches(n: ts.Node, f: FnNode): boolean {
    const seen = new Set<ts.Node>();
    let hit = false;
    const visit = (x: ts.Node): void => {
      if (hit) return;
      if (ts.isCallExpression(x))
        for (const g of [this.a.functionOf(x.expression), ...x.arguments.map((y) => this.a.callbackOf(y))]) {
          if (!g || seen.has(g)) continue;
          if (g === f) hit = true;
          seen.add(g);
          if (g.body) visit(g.body);
        }
      ts.forEachChild(x, visit);
    };
    visit(n);
    return hit;
  }
  /** Everything the handlers that can reach `n` read and write; anything, when some cannot be seen. */
  private around(n: ts.Node): Effects {
    const home = fnOf(n);
    const hit = home && this.arounds.get(home);
    if (hit) return hit;
    const out = noEffects();
    if (home) this.arounds.set(home, out);
    const seen = new Set<FnNode>();
    const climb = (f: FnNode | undefined): void => {
      if (!f || seen.has(f)) return;
      seen.add(f);
      const c = this.a.candidates.get(f);
      // (A query cannot write, whatever it calls.)
      if (c?.role === "handler") return void merge(out, c.kind === "query" ? { reads: this.total(f).reads, writes: new Set() } : this.total(f));
      const up = fnOf(f);
      if (up) return climb(up);
      const uses = this.a.usesOf(f);
      if (!uses) {
        out.reads.add("*");
        out.writes.add("*");
      } else for (const u of uses) climb(fnOf(u));
    };
    climb(home);
    return out;
  }
  private readonly arounds = new Map<FnNode, Effects>();

  // --------------------------------------------------------------------------------------------- variables

  private readonly values = new Map<ts.VariableDeclaration, ts.Expression[] | null>();
  /** Every value a variable is given (`=`, `??=`, `||=`, its initializer); null when it is written in another way. */
  assigned(d: ts.VariableDeclaration): ts.Expression[] | null {
    const hit = this.values.get(d);
    if (hit !== undefined) return hit;
    let out: ts.Expression[] | null = d.initializer ? [d.initializer] : [];
    if (!ts.isVariableDeclarationList(d.parent) || ts.isForOfStatement(d.parent.parent) || ts.isForInStatement(d.parent.parent)) out = null;
    else if (!(d.parent.flags & ts.NodeFlags.Const))
      for (const r of this.a.refsOf(d)) {
        const w = writeOf(outer(r));
        const p = outer(r).parent;
        if (w === undefined || !out) continue;
        if (w !== "other") out.push(w);
        else if (ts.isBinaryExpression(p) && (p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken || p.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken)) out.push(p.right);
        else out = null;
      }
    this.values.set(d, out);
    return out;
  }
  isWritten(r: ts.Identifier): boolean {
    const p = outer(r).parent;
    return ts.isBinaryExpression(p) && p.left === outer(r) && writeOf(outer(r)) !== undefined;
  }
  /** The values an expression may give: the branches of a conditional, both sides of `??`. */
  private leaves(e: ts.Expression): ts.Expression[] {
    const x = skipOuter(e);
    if (ts.isConditionalExpression(x)) return [...this.leaves(x.whenTrue), ...this.leaves(x.whenFalse)];
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return [...this.leaves(x.left), ...this.leaves(x.right)];
    return [x];
  }
  /** The values a variable may hold, itself left out (`p = p ?? load()`). */
  leavesOf(d: ts.VariableDeclaration): ts.Expression[] | null {
    return this.assigned(d)?.flatMap((e) => this.leaves(e)).filter((e) => !(ts.isIdentifier(e) && this.a.declOf(e) === d)) ?? null;
  }
  /** Put in a cache or an array: it is awaited where it is taken out. */
  private isStored(r: ts.Expression): boolean {
    const x = outer(r);
    const p = x.parent;
    if (this.a.caches.storedBy(p, x)) return true;
    return ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && (p.expression.name.text === "push" || p.expression.name.text === "unshift") && !this.a.functionOf(p.expression) && ts.isExpressionStatement(p.parent);
  }
  /** `p ?? x`, `p || x`, `p ??= x`, `p ||= x`. */
  private orOf(r: ts.Expression): ts.BinaryExpression | undefined {
    const x = outer(r);
    const p = x.parent;
    return ts.isBinaryExpression(p) && p.left === x && OR.has(p.operatorToken.kind) && !testOf(x) ? p : undefined;
  }
  /** `p && x` as a value, where `x` is not `p` itself. */
  private andOf(r: ts.Expression): boolean {
    const x = outer(r);
    const p = x.parent;
    if (!ts.isBinaryExpression(p) || p.left !== x || p.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken || testOf(x)) return false;
    let y = skipOuter(p.right);
    if (ts.isAwaitExpression(y)) y = skipOuter(y.expression);
    return !(ts.isIdentifier(y) && this.a.declOf(y) === this.a.declOf(skipOuter(x)));
  }

  /** Every reference to a const, under its other names too (`const q = p`). */
  private refs(d: ts.VariableDeclaration, seen = new Set<ts.Node>()): ts.Identifier[] {
    if (seen.has(d)) return [];
    seen.add(d);
    return this.a.refsOf(d).flatMap((r) => (this.isAlias(r) ? [r, ...this.refs(outer(r).parent as ts.VariableDeclaration, seen)] : [r]));
  }
  /** Whether the source holds a Promise there (code that is synchronous already, converted before, holds the value). */
  private wasPromise(fn: FnNode, d: ts.VariableDeclaration, refs: readonly ts.Identifier[]): boolean {
    const leaves = this.leavesOf(d) ?? [];
    if (leaves.some((e) => this.a.caches.readBy(e))) return true;
    const starts = leaves.filter((e) => !isNull(e) && !isUndefined(e) && !this.plain(e));
    if (!starts.length) return false;
    if (isAsync(fn) || refs.some((r) => ts.isAwaitExpression(outer(r).parent) || this.inAll(r))) return true;
    return starts.some((c) => {
      const f = ts.isCallExpression(c) ? this.a.functionOf(c.expression) : undefined;
      return !!f && (isAsync(f) || promiseReturn(f));
    });
  }
  /** A ctx call whose result is a value in Convex too: `ctx.db.normalizeId(...)`, a query not run yet. */
  private plain(e: ts.Expression): boolean {
    if (!ts.isCallExpression(e)) return false;
    const segs = this.a.ctxPath(e.expression);
    return (segs?.[1] === "db" && segs[segs.length - 1] === "normalizeId") || this.a.isOpenQuery(e);
  }
  /** Whether a variable held Promises in the source. */
  isPromise(d: ts.VariableDeclaration): boolean {
    const fn = fnOf(d);
    return !!fn && this.wasPromise(fn, d, this.refs(d));
  }
  private inAll(r: ts.Expression): boolean {
    let p: ts.Node = outer(r).parent;
    if (ts.isSpreadElement(p)) p = p.parent;
    if (ts.isArrayLiteralExpression(p)) p = p.parent;
    return ts.isCallExpression(p) && promiseStatic(p) === "all";
  }
  private isAlias(r: ts.Expression): boolean {
    const x = outer(r);
    const p = x.parent;
    return ts.isVariableDeclaration(p) && p.initializer === x && ts.isIdentifier(p.name) && ts.isVariableDeclarationList(p.parent) && !!(p.parent.flags & ts.NodeFlags.Const);
  }
  /** Whether `v` always ran before `u`: a statement of a block around `u`, before it, outside any branch or callback. */
  private settledBefore(v: ts.Node, u: ts.Node): boolean {
    if (v.end > u.getStart()) return false;
    let p = v;
    while (p.parent && !ts.isStatement(p)) {
      const q = p.parent;
      if (isFnNode(q) || (ts.isConditionalExpression(q) && q.condition !== p) || (ts.isBinaryExpression(q) && q.right === p && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(q.operatorToken.kind))) return false;
      p = q;
    }
    if (!(ts.isExpressionStatement(p) || ts.isVariableStatement(p) || ts.isIfStatement(p) || ts.isReturnStatement(p)) || !ts.isBlock(p.parent)) return false;
    if (ts.isIfStatement(p) && !(v.pos >= p.expression.pos && v.end <= p.expression.end)) return false;
    return p.parent.pos <= u.pos && p.parent.end >= u.end;
  }

  /** b: the call and the await answer to different `try` statements. */
  private caughtApart(fn: FnNode, start: ts.Expression, use: ts.Expression, name: string): string | undefined {
    const what = `\`${name}\`, which the call at line ${this.a.line(start)} starts`;
    const now = "Once synchronous the error is thrown at the call: put the call where its result is awaited";
    const x = outer(use);
    const p = x.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === x && ts.isCallExpression(p.parent) && p.parent.expression === p && (p.name.text === "catch" || p.name.text === "finally" || (p.name.text === "then" && p.parent.arguments.length > 1)))
      return `${what} and whose \`.${p.name.text}\` handler is at line ${this.a.line(p.name)}. ${now}, inside a \`try\``;
    const ofStart = triesAround(start, fn);
    const ofUse = triesAround(use, fn);
    const apart = ofUse.find((t) => !ofStart.includes(t)) ?? ofStart.find((t) => !ofUse.includes(t));
    if (apart) return `${what}, with the \`try\` of line ${this.a.line(apart)} around ${ofUse.includes(apart) ? "the await and not the call" : "the call and not the await"}. ${now}, in the same \`try\``;
    // Awaited in a function called from who knows where: any `try` of this function may be around that call.
    if (fnOf(use) !== fn) {
      let t: ts.TryStatement | undefined;
      const visit = (n: ts.Node): void => {
        if (ts.isTryStatement(n) && !ofStart.includes(n)) t ??= n;
        ts.forEachChild(n, visit);
      };
      visit(fn.body!);
      if (t) return `${what} and a function inside awaits at line ${this.a.line(use)}, perhaps called in the \`try\` of line ${this.a.line(t)}. ${now}, in the same \`try\``;
    }
    return undefined;
  }

  /** c: something between the call and the await writes what a later step of the load reads (or the other way around). */
  private wroteBetween(fn: FnNode, start: ts.Expression, use: ts.Expression, name: string): string | undefined {
    const later = this.later(start);
    if (!later.reads.size && !later.writes.size) return undefined;
    let from = start.end;
    let to = fnOf(use) === fn ? use.getStart() : fn.end;
    // A loop around only one of the two runs its whole body between them.
    for (let p: ts.Node = start; p !== fn; p = p.parent) if (isLoop(p) && !(p.pos <= use.pos && p.end >= use.end)) from = Math.min(from, p.getStart());
    if (fnOf(use) === fn) for (let p: ts.Node = use; p !== fn; p = p.parent) if (isLoop(p) && !(p.pos <= start.pos && p.end >= start.end)) to = Math.max(to, p.end);
    let hit: { at: ts.Node; table: string; loadReads: boolean } | undefined;
    const visit = (n: ts.Node): void => {
      if (hit || n.end <= from || n.getStart() >= to) return;
      if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && n.getStart() >= from && n.end <= to && !(n.pos <= start.pos && n.end >= start.end) && !(n.pos >= start.pos && n.end <= start.end)) {
        const e = this.ofCall(n);
        const w = shared(later.reads, e.writes);
        const r = w ?? shared(later.writes, new Set([...e.reads, ...e.writes]));
        if (r !== undefined) hit = { at: n, table: r, loadReads: w !== undefined };
      }
      if (!hit) ts.forEachChild(n, visit);
    };
    visit(fn.body!);
    if (!hit) return undefined;
    const table = hit.table === "*" ? "a table the analysis cannot tell" : `\`${hit.table}\``;
    return `\`${name}\`, started at line ${this.a.line(start)} and still running at line ${this.a.line(hit.at)}, where \`${norm(hit.at, 50)}\` ${hit.loadReads ? "writes" : "uses"} ${table}, which a later step of it ${hit.loadReads ? "reads" : "writes"}. Once synchronous it finishes at the call: put the call before or after that line, whichever you mean, and await it there`;
  }

  // ------------------------------------------------------------------------------------ a slot's presence (a)

  /** The slot's rewrite; null when nothing has to change; why it cannot be done otherwise. */
  slot(d: ts.VariableDeclaration): SlotPlan | BoxPlan | string | null {
    const hit = this.slots.get(d);
    if (hit !== undefined) return hit;
    const why = this.planSlot(d);
    const plan = typeof why === "string" ? (this.planHas(d) ?? this.planBox(d) ?? why) : why;
    this.slots.set(d, plan);
    return plan;
  }
  /**
   * `const hit = cache.get(key); if (hit) return hit`: whatever the results are, `cache.has(key)` says whether one is
   * there, as long as nothing may change the cache or the key between the two.
   */
  private planHas(d: ts.VariableDeclaration): SlotPlan | undefined {
    const init = d.initializer && skipOuter(d.initializer);
    const map = init && ts.isCallExpression(init) && this.a.caches.readBy(init) && ts.isPropertyAccessExpression(skipOuter(init.expression)) ? (skipOuter(init.expression) as ts.PropertyAccessExpression) : undefined;
    if (!map || map.name.text !== "get" || !repeatable(map.expression) || !repeatable((init as ts.CallExpression).arguments[0]!)) return undefined;
    const refs = this.refs(d);
    if (refs.some((r) => this.isAlias(r) || this.andOf(r))) return undefined;
    const plan = { get: init as ts.CallExpression, or: [] as ts.BinaryExpression[], tests: [] as Array<{ node: ts.Expression; missing: boolean }>, full: [] as ts.Expression[] };
    const f = fnOf(d);
    for (const r of refs) {
      const t = testOf(r);
      const or = this.orOf(r);
      if (!t && !or) {
        if (!this.isWritten(r) && this.isFull(r)) plan.full.push(ts.isNonNullExpression(r.parent) ? r.parent : r);
        else if (!this.isWritten(r) && ts.isNonNullExpression(r.parent)) plan.full.push(r.parent);
        continue;
      }
      if (t?.strict === "null" || fnOf(r) !== f || this.changedBetween(d, r, f!)) return undefined;
      if (or) plan.or.push(or);
      else plan.tests.push({ node: t!.node, missing: t!.to === "empty" });
    }
    return { nulls: [], tests: [], reads: [], present: [], has: plan };
  }
  /** Whether something that runs between `d` and `r` may write a variable or call a function (a loop may come round again). */
  private changedBetween(d: ts.VariableDeclaration, r: ts.Node, f: FnNode): boolean {
    for (let p = r; p !== f && p.parent; p = p.parent) if (isLoop(p) && !(p.pos <= d.pos && p.end >= d.end)) return true;
    let hit = false;
    const visit = (n: ts.Node): void => {
      if (hit || n.end <= d.end || n.pos >= r.pos) return;
      if (n.pos >= d.end && (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isAwaitExpression(n) || ts.isDeleteExpression(n) || ts.isTaggedTemplateExpression(n) || (ts.isExpression(n) && writeOf(n) !== undefined))) hit = true;
      ts.forEachChild(n, visit);
    };
    if (f.body) visit(f.body);
    return hit;
  }
  /** `a` of `a && load()`: what comes out of it is empty. */
  private passed(l: ts.Expression): boolean {
    const x = outer(l);
    return ts.isBinaryExpression(x.parent) && x.parent.left === x && x.parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
  }
  /** Only where the readable rewrite cannot be shown to say the same. */
  private planBox(d: ts.VariableDeclaration): BoxPlan | undefined {
    const leaves = this.leavesOf(d);
    const refs = this.refs(d);
    if (!leaves || refs.some((r) => this.isAlias(r) || ts.isExportSpecifier(r.parent))) return undefined;
    // What is empty and stays as it is: `a` in `a && load()`, `false`, `0`.
    const falsy = (l: ts.Expression) => (this.passed(l) && this.a.classify(l).k === "value") || l.kind === ts.SyntaxKind.FalseKeyword || (ts.isLiteralExpression(l) && /^(0|""|''|``)$/.test(l.getText()));
    const starts: ts.Expression[] = [];
    const casts: ts.TypeNode[] = [];
    for (const l of leaves) {
      if (isNull(l) || isUndefined(l) || falsy(l)) continue;
      const solid = ts.isArrayLiteralExpression(l) || ts.isObjectLiteralExpression(l) || (ts.isStringLiteralLike(l) && l.text !== "") || l.kind === ts.SyntaxKind.TrueKeyword;
      // (Another variable may hold a Promise or nothing, which its box would not tell.)
      if (this.a.caches.readBy(l) || ts.isIdentifier(l) || (!solid && this.a.classify(l).k !== "sync")) return undefined;
      // A branch or the whole value: not `load() ?? x`, whose left side is asked for its own value.
      let x: ts.Expression = outer(l);
      starts.push(ts.isParenthesizedExpression(x) ? l : x);
      if (ts.isParenthesizedExpression(x) && skipParens(x) !== l) starts[starts.length - 1] = x;
      for (;;) {
        const p = x.parent;
        if (ts.isParenthesizedExpression(p) || (ts.isConditionalExpression(p) && p.condition !== x)) x = p;
        else if (ts.isBinaryExpression(p) && p.right === x && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) x = p;
        else if (ts.isBinaryExpression(p) && p.right === x && LOGICAL.has(p.operatorToken.kind) && ts.isIdentifier(skipOuter(p.left)) && this.a.declOf(skipOuter(p.left)) === d) x = p;
        else if ((ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) && this.boxable(p.type)) {
          if (!casts.includes(p.type)) casts.push(p.type);
          x = p;
        } else break;
      }
      const p = x.parent;
      if (!((ts.isVariableDeclaration(p) && p === d) || (ts.isBinaryExpression(p) && p.right === x && GIVES.has(p.operatorToken.kind)))) return undefined;
    }
    if (d.type && !this.boxable(d.type)) return undefined;
    const nulls = leaves.some(isNull);
    const undefs = leaves.some(isUndefined) || !d.initializer;
    const plan: BoxPlan = { box: true, starts, casts, reads: [], given: [], ors: [], empty: (nulls && undefs) || leaves.some(falsy) ? "p" : nulls ? "null" : "undefined" };
    for (const r of refs) {
      const x = outer(r);
      const p = x.parent;
      const or = this.orOf(r);
      if (this.isWritten(r)) {
        const w = outer(p as ts.Expression);
        if (!ts.isExpressionStatement(w.parent) && !testOf(p as ts.Expression)) {
          if (!ts.isParenthesizedExpression(p.parent) && !this.standsAlone(p as ts.Expression)) return undefined;
          plan.given.push(p as ts.BinaryExpression);
        }
      } else if (or) plan.ors.push(or);
      else if (testOf(r) || (ts.isBinaryExpression(p) && p.left === x && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) {
        if (skipParens(x) !== r) return undefined;
      } else {
        // (`p.then(...)`: where it was started, what it holds takes the Promise's place.)
        const settles = ts.isPropertyAccessExpression(p) && p.expression === x && ts.isCallExpression(p.parent) && isSettle(p.parent) && this.isFull(r) && this.a.settleKlass(p.parent, 0)?.k === "sync";
        if (settles) plan.reads.push({ node: r, sure: true });
        else if (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || (ts.isCallExpression(p) && p.expression === x)) return undefined;
        else plan.reads.push({ node: r, sure: this.isFull(r) });
      }
    }
    return plan;
  }
  /** `p ??= load()` alone as what is returned, awaited or given: parentheses can go around it. */
  private standsAlone(n: ts.Expression): boolean {
    const p = n.parent;
    return ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === n) || (ts.isVariableDeclaration(p) && p.initializer === n);
  }
  /** `Promise<T>`, with `null` and `undefined` beside it. */
  private boxable(t: ts.TypeNode): boolean {
    if (ts.isParenthesizedTypeNode(t)) return this.boxable(t.type);
    if (ts.isUnionTypeNode(t)) return t.types.every((x) => x.kind === ts.SyntaxKind.UndefinedKeyword || isNullType(x) || this.boxable(x));
    if (!ts.isTypeReferenceNode(t) || t.typeArguments?.length !== 1) return false;
    // (`ReturnType<typeof load>`: what `load` answers, once it is synchronous.)
    const q = t.typeArguments[0]!;
    return /^Promise(Like)?$/.test(t.typeName.getText()) || (t.typeName.getText() === "ReturnType" && ts.isTypeQueryNode(q) && ts.isIdentifier(q.exprName) && !!this.a.functionOf(q.exprName));
  }
  /** Whether a slot is known to have been started where it is read. */
  private isFull(r: ts.Identifier): boolean {
    const t = this.a.checker.getTypeAtLocation(r);
    const known = (t.isUnion() ? t.types : [t]).every((p) => !(p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && !!this.a.checker.getPropertyOfType(p, "then"));
    const d = this.a.declOf(r);
    return known || (!!d && ts.isVariableDeclaration(d) && !!(d.parent.flags & ts.NodeFlags.Const) && this.guarded(r, d));
  }
  private planSlot(d: ts.VariableDeclaration): SlotPlan | string | null {
    const refs = this.refs(d);
    const fn = fnOf(d);
    const leaves = this.leavesOf(d);
    if (!fn || !leaves || !this.wasPromise(fn, d, refs)) return null;
    const tests = refs.flatMap((r) => testOf(r) ?? []);
    const ors = refs.flatMap((r) => this.orOf(r) ?? []);
    const and = refs.some((r) => this.andOf(r));
    if (!tests.length && !ors.length && !and) return null;
    // What a cache holds, where a helper that is given one names it `Promise<V>`.
    const cached = leaves.flatMap((l) => this.a.caches.readBy(l) ?? []);
    const said = () => either(cached.length ? cached.map((c) => c.value) : d.type ? [this.answerOf(d.type)] : leaves.filter((l) => !isNull(l) && !isUndefined(l)).map((l) => this.answer(l)));
    const known = this.awaited(this.a.checker.getTypeAtLocation(d.name)) ?? said();
    const v = known && { empty: new Set<string>(), ...known };
    if (!v) return "its type is not known";
    if (v.truthy && !v.empty.has("other") && !v.maybeUndefined) return null; // the result is always an object: the tests answer the same
    if (v.maybeUndefined) return "its type includes `undefined`";
    const nulls = leaves.filter(isNull);
    if (v.empty.has("other") || leaves.some((l) => !isNull(l) && !isUndefined(l) && this.a.classify(l).k !== "sync")) return "what it holds when it was not started is not a plain `null` or `undefined`";
    if (nulls.length && (leaves.some(isUndefined) || cached.length || !d.initializer)) return "it starts as `null` in one place and as `undefined` in another";
    // A strict test for the other empty value was always false.
    if (tests.some((t) => t.strict && t.strict !== (nulls.length ? "null" : "undefined"))) return "a test compares it with an empty value it never holds";
    if (refs.some((r) => this.isAlias(r))) return "it has another name";
    if (and) return "what `&&` gives for one is its value";
    const isConst = !!(d.parent.flags & ts.NodeFlags.Const);
    const banged = v.nullable ? refs.flatMap((r) => (ts.isNonNullExpression(r.parent) && !testOf(r) && !this.orOf(r) ? [r.parent] : [])) : [];
    return {
      nulls,
      present: banged,
      tests: [
        ...tests.map((t) => ({ node: t.node, to: t.to === "empty" ? "=== undefined" : "!== undefined" })),
        ...ors.filter((o) => v.nullable || o.operatorToken.kind === ts.SyntaxKind.BarBarToken || o.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken).map((node) => ({ node, or: true as const })),
      ],
      reads: nulls.length ? refs.filter((r) => !testOf(r) && !this.orOf(r) && !this.isWritten(r) && !banged.some((b) => b.expression === r) && !this.guarded(r, d) && (isConst || this.maybeNull(r))) : [],
    };
  }
  /** Whether a `let` can still be empty where it is read, as its type there says. */
  private maybeNull(r: ts.Identifier): boolean {
    const t = this.a.checker.getTypeAtLocation(r);
    return (t.isUnion() ? t.types : [t]).some((p) => p.flags & ts.TypeFlags.Null);
  }
  /** Inside the branch of a plain test of the same slot, where it is known to be full. */
  private guarded(r: ts.Node, d: ts.VariableDeclaration): boolean {
    for (let p = r; p.parent && !isFnNode(p); p = p.parent) {
      const q = p.parent;
      const cond = ts.isIfStatement(q) && q.thenStatement === p ? q.expression : ts.isConditionalExpression(q) && q.whenTrue === p ? q.condition : undefined;
      if (!cond) continue;
      const x = skipOuter(cond);
      if (ts.isIdentifier(x) && this.a.declOf(x) === d) return true;
    }
    return false;
  }
  /** What a load answers where the checker does not know (Convex's types may not resolve): what its ctx call is known to, or its function says. */
  private answer(e: ts.Expression): Answer | undefined {
    const x = skipOuter(e);
    if (!ts.isCallExpression(x)) return undefined;
    const segs = this.a.isSyncCtxCall(x) ? this.a.chain(x) : undefined;
    if (segs) return READS.get(segs[segs.length - 1]!);
    const f = this.a.functionOf(x.expression);
    return f && ((f.type && this.answerOf(f.type)) ?? this.returned(f));
  }
  private readonly returning = new Map<FnNode, Answer | null>();
  /** What a function's own `return`s say it answers, where no type does. */
  private returned(f: FnNode): Answer | undefined {
    const hit = this.returning.get(f);
    if (hit !== undefined) return hit ?? undefined;
    this.returning.set(f, null); // (one that returns what it returns)
    const out = this.a.returnsOf(f).map((r) => (r ? this.gives(r, 0) : UNDEFINED));
    if (f.body && ts.isBlock(f.body) && !leaves(f.body)) out.push(UNDEFINED);
    const all = either(out);
    this.returning.set(f, all ?? null);
    return all;
  }
  /** What an expression answers once awaited, by its type or by how it is written. */
  private gives(e: ts.Expression, depth: number): Answer | undefined {
    const x = skipOuter(e);
    if (depth > 8) return undefined;
    const sub = (y: ts.Expression) => this.gives(y, depth + 1);
    if (ts.isAwaitExpression(x)) return sub(x.expression);
    if (isNull(x)) return NULLABLE;
    if (isUndefined(x)) return UNDEFINED;
    if (ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x) || ts.isNewExpression(x) || isFnNode(x)) return OBJECT;
    if (ts.isLiteralExpression(x) || ts.isTemplateExpression(x) || ts.isTypeOfExpression(x) || ts.isPrefixUnaryExpression(x) || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword) return FALSY;
    if (ts.isConditionalExpression(x)) return either([sub(x.whenTrue), sub(x.whenFalse)]);
    if (ts.isBinaryExpression(x)) {
      const op = x.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return either([sub(x.left), sub(x.right)]);
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
        // What is on the left is never the empty value here; it may be another that is false.
        const right = sub(x.right);
        return right && { ...right, truthy: right.truthy && !!sub(x.left)?.truthy };
      }
    }
    const typed = this.typed(this.a.checker.getTypeAtLocation(x), 0);
    if (typed) return typed;
    if (ts.isIdentifier(x)) {
      const init = this.a.constDecl(x)?.initializer;
      return init && sub(init);
    }
    if (!ts.isCallExpression(x)) return undefined;
    if (isSettle(x)) {
      const c = skipOuter(x.expression) as ts.PropertyAccessExpression;
      const h = x.arguments[0] && this.a.callbackOf(x.arguments[0]);
      if (c.name.text === "finally") return sub(c.expression);
      const then = h && this.returned(h);
      return c.name.text === "then" ? then : either([sub(c.expression), then]);
    }
    if (promiseStatic(x) === "all") return OBJECT;
    if (promiseStatic(x) === "resolve") return x.arguments[0] ? sub(x.arguments[0]) : UNDEFINED;
    return this.answer(x);
  }
  private typed(type: ts.Type, depth: number): Answer | undefined {
    const out = { ...OBJECT };
    for (const q of type.isUnion() ? type.types : [type]) {
      if (q.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.InstantiableNonPrimitive)) return undefined;
      if (this.a.checker.getPropertyOfType(this.a.checker.getApparentType(q), "then")) {
        const v = this.a.checker.getAwaitedType(q);
        const a = v && depth < 2 ? this.typed(v, depth + 1) : undefined;
        if (!a) return undefined;
        out.truthy &&= a.truthy;
        out.maybeUndefined ||= a.maybeUndefined;
        out.nullable ||= a.nullable;
        continue;
      }
      if (q.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) out.maybeUndefined = true;
      if (q.flags & ts.TypeFlags.Null) out.nullable = true;
      if (!(q.flags & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive))) out.truthy = false;
    }
    return out;
  }
  /** `T` of the `Promise<T>` in a type, as it is written. */
  answerOf(t: ts.TypeNode): Answer | undefined {
    if (ts.isParenthesizedTypeNode(t)) return this.answerOf(t.type);
    if (ts.isUnionTypeNode(t)) return either(t.types.filter((x) => x.kind !== ts.SyntaxKind.UndefinedKeyword && !isNullType(x)).map((x) => this.answerOf(x)));
    return ts.isTypeReferenceNode(t) && t.typeArguments?.length === 1 && /^Promise(Like)?$/.test(t.typeName.getText()) ? this.written(t.typeArguments[0]!, 0) : undefined;
  }
  private written(t: ts.TypeNode, depth: number): Answer | undefined {
    if (depth > 6) return undefined;
    if (ts.isParenthesizedTypeNode(t)) return this.written(t.type, depth + 1);
    if (ts.isUnionTypeNode(t)) return either(t.types.map((x) => this.written(x, depth + 1)));
    if (isNullType(t)) return NULLABLE;
    if (ts.isArrayTypeNode(t) || ts.isTupleTypeNode(t) || ts.isTypeLiteralNode(t) || ts.isFunctionTypeNode(t)) return OBJECT;
    if (ts.isTypeReferenceNode(t)) {
      const name = ts.isIdentifier(t.typeName) ? t.typeName : undefined;
      const from = name && this.a.importOf(name);
      if (from && /_generated\/dataModel(\.js)?$/.test(from.module)) return from.name === "Doc" ? OBJECT : from.name === "Id" ? FALSY : undefined;
      const d = name && this.a.declOf(name);
      if (d && ts.isTypeAliasDeclaration(d) && !d.typeParameters && this.a.inProject(d)) return this.written(d.type, depth + 1);
    }
    return this.typed(this.a.checker.getTypeFromTypeNode(t), 2);
  }
  /** What the Promise in a type resolves to: always truthy, perhaps `undefined`; and what else the type holds. */
  awaited(t: ts.Type): { truthy: boolean; maybeUndefined: boolean; nullable: boolean; empty: Set<"null" | "undefined" | "other"> } | undefined {
    const parts = t.isUnion() ? t.types : [t];
    const empty = new Set<"null" | "undefined" | "other">();
    let truthy = true;
    let maybeUndefined = false;
    let nullable = false;
    let some = false;
    for (const p of parts) {
      if (p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return undefined;
      if (p.flags & ts.TypeFlags.Null) empty.add("null");
      else if (p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) empty.add("undefined");
      else if (!this.a.checker.getPropertyOfType(this.a.checker.getApparentType(p), "then")) empty.add("other");
      else {
        const v = this.a.checker.getAwaitedType(p);
        if (!v) return undefined;
        some = true;
        for (const q of v.isUnion() ? v.types : [v]) {
          if (q.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.InstantiableNonPrimitive)) return undefined;
          if (q.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) maybeUndefined = true;
          if (q.flags & ts.TypeFlags.Null) nullable = true;
          // (An id is `string & { __tableName }`: an intersection, not an object.)
          if (!(q.flags & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive))) truthy = false;
        }
      }
    }
    return some ? { truthy, maybeUndefined, nullable, empty } : undefined;
  }

  // ------------------------------------------------------------------------------- a caught Promise.all (d)

  private ofAll(n: ts.CallExpression, arg: ts.Expression, when: () => boolean, out: Hazard[]): void {
    const w = this.writesPastFirst(arg);
    const at = w && this.swallowed(n);
    if (!w || !at) return;
    const plan = this.runAll(n, arg);
    if (typeof plan !== "string") return;
    out.push({
      node: n,
      when,
      why: `\`${norm(n, 60)}\`, whose failure ${ts.isTryStatement(at) || ts.isCallExpression(at) ? "is" : "may be"} caught at ${this.a.where(at)} while the mutation goes on: in Convex the writes of the other elements (\`${norm(w, 40)}\`) had started and stay, and one after another the ones past the failure would not run. \`runAll\` of @freecorps/ember-server runs them all, but ${plan}. Catch per element, inside the callback, or rethrow`,
    });
  }
  private readonly plans = new Map<ts.CallExpression, RunAll | string>();
  /**
   * A `Promise.all` of writes whose failure is caught becomes `runAll([() => ..., ...])`: every element runs, the first
   * error is thrown at the end. Convex runs every step a mutation has started, also after its handler has answered
   * (crates/isolate/src/environment/udf/mod.rs), so the same writes are made. Two things may come in another order, and are
   * listed for review: steps past an element's first one, which Convex runs beside what the mutation does after the
   * failure, in no order an app can rely on; and the error the `catch` looks at, the first in time there. What the
   * elements count in variables outside them, and a Promise that started before, no order explains: manual.
   */
  runAll(n: ts.CallExpression, arg: ts.Expression): RunAll | string {
    const hit = this.plans.get(n);
    if (hit !== undefined) return hit;
    const plan = this.planRunAll(n, arg);
    this.plans.set(n, plan);
    return plan;
  }
  /** The rewrite of a `Promise.all` (or an `asyncMap`) that needs one: its failure is caught and it can be done exactly. */
  runAllOf(n: ts.CallExpression): RunAll | undefined {
    const arg = promiseStatic(n) === "all" ? n.arguments[0] : this.a.asyncMapOf(n)?.fn;
    if (!arg || !this.writesPastFirst(arg) || !this.swallowed(n)) return undefined;
    const plan = this.runAll(n, arg);
    return typeof plan === "string" ? undefined : plan;
  }
  private planRunAll(n: ts.CallExpression, arg: ts.Expression): RunAll | string {
    const plan: RunAll = { elements: [], callbacks: [] };
    const bad = promiseStatic(n) === "all" ? this.thunks(arg, plan) : this.thunk(arg, plan);
    if (bad) return bad;
    const rest = noEffects();
    const parts: ts.Node[] = [...plan.elements, ...plan.callbacks.map((c) => this.a.callbackOf(c.fn)!)];
    for (const x of parts) merge(rest, this.later(x));
    for (const x of parts) {
      const counts = this.countsOutside(x);
      if (counts) return `an element changes \`${norm(counts, 40)}\` (line ${this.a.line(counts)}), which the ones still running in Convex had not changed yet when the failure was caught`;
    }
    for (const x of parts) {
      const at = this.throwsNow(x);
      if (at) return `an element may throw before it is a Promise (${this.a.where(at)}), which in Convex keeps the ones after it from starting. Make the function \`async\``;
    }
    const steps = rest.reads.size > 0 || rest.writes.size > 0;
    for (const c of [...this.catchers(n)]) {
      if (c.handed) return `\`${norm(c.node, 40)}\` (${this.a.where(c.node)}) is handed it, and may catch the failure where the analysis does not look`;
      const next = steps && !plan.review ? c.after() : undefined;
      if (next && (shared(rest.writes, new Set([...next.reads, ...next.writes])) ?? shared(rest.reads, next.writes)) !== undefined) plan.review ??= c.node;
      if (c.looks && (steps || parts.some((x) => this.throws(x)))) plan.review ??= c.node;
    }
    return plan;
  }
  /** The elements of an array of Promises made where it is awaited; why they cannot be made to wait for their turn. */
  private thunks(arr: ts.Expression, plan: RunAll): string | undefined {
    const x = skipOuter(arr);
    const elsewhere = `\`${norm(x, 40)}\` is not made there. Make the list inside the \`Promise.all\``;
    if (x !== arr) return elsewhere;
    if (ts.isConditionalExpression(x)) return this.thunks(x.whenTrue, plan) ?? this.thunks(x.whenFalse, plan);
    if (ts.isArrayLiteralExpression(x)) {
      for (const e of x.elements) {
        if (ts.isSpreadElement(e)) {
          const bad = this.thunks(e.expression, plan);
          if (bad) return bad;
          continue;
        }
        const y = skipOuter(e);
        if (ts.isOmittedExpression(y)) return elsewhere;
        if (awaits(y)) return `\`${norm(y, 40)}\` awaits something before it starts. Await it before the \`Promise.all\``;
        // (A name: what it holds has started already.)
        const held = this.leaves(y).find((l) => ts.isIdentifier(l) && !isUndefined(l) && this.a.classify(l).k !== "value");
        if (held) return `\`${norm(held, 40)}\` started before it. Start it inside the \`Promise.all\``;
        plan.elements.push(e);
      }
      return undefined;
    }
    if (!ts.isCallExpression(x) || !ts.isPropertyAccessExpression(x.expression)) return elsewhere;
    const m = x.expression.name.text;
    const fn = m === "map" ? x.arguments[0] : m === "from" && x.expression.expression.getText() === "Array" ? x.arguments[1] : undefined;
    return fn && x.arguments.length === (m === "map" ? 1 : 2) ? this.thunk(fn, plan) : elsewhere;
  }
  private thunk(fn: ts.Expression, plan: RunAll): string | undefined {
    const x = skipOuter(fn);
    const f = this.a.callbackOf(x);
    if (!f || x !== fn) return `its callback \`${norm(fn, 40)}\` is not a function the analysis can see`;
    if (isFnNode(x)) {
      if (!ts.isArrowFunction(x) || x.type) return "its callback is a `function`, or says what it returns. Write it as `(x) => { ... }`";
    } else if (f.parameters.length > 2 || f.parameters.some((p) => p.dotDotDotToken)) return `its callback \`${norm(fn, 40)}\` takes the list. Write it as \`(x) => ${norm(fn, 40)}(x)\``;
    plan.callbacks.push({ fn: x, params: f.parameters.length });
    return undefined;
  }
  /** What an element changes in a variable outside it, past its first step (or may change, handed to a function). */
  private countsOutside(x: ts.Node): ts.Node | undefined {
    let first = Infinity;
    if (isFnNode(x)) forEachDirect(x, (n) => void (ts.isAwaitExpression(n) && (first = Math.min(first, n.getStart()))));
    let hit: ts.Node | undefined;
    const inside = (d: ts.Node, f: ts.Node): boolean => d.getSourceFile() === f.getSourceFile() && d.pos >= f.pos && d.end <= f.end;
    const fns = new Set<ts.Node>([x]);
    for (const f of fns) {
      const visit = (n: ts.Node): void => {
        if (hit) return;
        if (n.kind === ts.SyntaxKind.ThisKeyword && this.changes(n as ts.Expression)) hit = outer(n as ts.Expression).parent;
        if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
          const d = this.a.declOf(n);
          const local = d && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) && !inside(d, f) && !inside(d, x) && !this.a.ctxPath(n);
          if (local && this.changes(n, d) && !(f === x && isFnNode(x) && outer(n).parent.end <= first)) hit = outer(n).parent;
        }
        ts.forEachChild(n, visit);
      };
      visit(f);
      if (hit) return hit;
      for (const g of this.own(f).runs) fns.add(g);
    }
    return undefined;
  }
  private changes(r: ts.Expression, d?: ts.Declaration): boolean {
    let x = outer(r);
    if (writeOf(x) !== undefined) return true;
    for (; (ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent)) && x.parent.expression === x; x = outer(x.parent)) {
      const at = outer(x.parent);
      if (writeOf(at) !== undefined || ts.isDeleteExpression(at.parent)) return true;
      if (ts.isPropertyAccessExpression(x.parent) && ts.isCallExpression(at.parent) && at.parent.expression === at) return /^(push|unshift|splice|pop|shift|sort|reverse|fill|copyWithin|set|add|delete|clear)$/.test(x.parent.name.text);
    }
    // Handed to a function: one that was made to be filled (`collect(ctx, row, out)`).
    const p = x.parent;
    const init = d && ts.isVariableDeclaration(d) && d.initializer ? skipOuter(d.initializer) : undefined;
    return ts.isCallExpression(p) && p.expression !== x && !!init && (ts.isArrayLiteralExpression(init) || ts.isObjectLiteralExpression(init) || ts.isNewExpression(init));
  }
  /** A `throw` that `n` reaches before it has answered with a Promise: of a function that is not `async`. */
  private throwsNow(n: ts.Node): ts.Node | undefined {
    const isAsync = (f: ts.Node): boolean => ts.canHaveModifiers(f) && !!ts.getModifiers(f)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
    const seen = new Set<ts.Node>([n]);
    for (const f of seen) {
      if (isAsync(f)) continue;
      let hit: ts.Node | undefined;
      const visit = (x: ts.Node): void => {
        if (hit || (x !== f && isFnNode(x))) return;
        if (ts.isThrowStatement(x)) hit = x;
        else ts.forEachChild(x, visit);
      };
      visit(f);
      if (hit) return hit;
      for (const g of this.own(f).runs) seen.add(g);
    }
    return undefined;
  }
  /** Whether `n` may throw an error of its own, not one of the database. */
  private throws(n: ts.Node): boolean {
    const seen = new Set<ts.Node>([n]);
    for (const f of seen) {
      let hit = false;
      const visit = (x: ts.Node): void => {
        if (ts.isThrowStatement(x) || (ts.isCallExpression(x) && promiseStatic(x) === "reject")) hit = true;
        if (!hit) ts.forEachChild(x, visit);
      };
      visit(f);
      if (hit) return true;
      for (const g of this.own(f).runs) seen.add(g);
    }
    return false;
  }
  /** A write in an element that is not the first (it is what would not run). */
  private writesPastFirst(arg: ts.Expression): ts.Node | undefined {
    const x = skipOuter(arg);
    const parts = ts.isArrayLiteralExpression(x) ? (x.elements.length > 1 && !ts.isSpreadElement(x.elements[0]!) ? x.elements.slice(1) : x.elements.filter(ts.isSpreadElement)) : [x];
    for (const p of parts) {
      const e = ts.isSpreadElement(p) ? skipOuter(p.expression) : skipOuter(p);
      let d = ts.isIdentifier(e) ? this.a.constDecl(e) : undefined;
      for (let of = d; of; ) {
        d = of;
        const i = skipOuter(of.initializer!);
        of = ts.isIdentifier(i) ? this.a.constDecl(i) : undefined;
      }
      const cache = this.a.caches.readBy(e);
      const values = cache ? cache.starts.map((s) => s.e) : d ? [d.initializer!, ...this.a.valuesAdded(d)] : [e];
      for (const v of values) if (this.total(this.a.callbackOf(v) ?? v).writes.size) return v;
    }
    return undefined;
  }
  private readonly swallows = new Map<ts.Expression, ts.Node | undefined>();
  /** Where an error of `n` may be caught with the mutation going on: in its function, or in one that calls it. */
  private swallowed(n: ts.Expression): ts.Node | undefined {
    if (!this.swallows.has(n)) this.swallows.set(n, this.catchers(n).next().value?.node);
    return this.swallows.get(n);
  }
  /** Each place an error of `n` may be caught, from the inside out. */
  private *catchers(n: ts.Expression, seen = new Set<ts.Node>(), ran: ts.Node[] = []): Generator<Catcher, void> {
    let p: ts.Node = n;
    // Until it is awaited (or thrown, once in a caller), the error is in a Promise: a handler or a function may take it.
    let promise = true;
    // `ran`: what runs on the way out, a `catch` that throws again and a `finally` (whichever way was taken).
    const caught = (node: ts.Node, from: ts.Node, looks: boolean): Catcher => ({ node, looks, unseen: false, handed: false, after: () => ran.reduce((e, b) => merge(e, this.total(b)), this.afterwards(from)) });
    const unseen = (node: ts.Node, handed = true): Catcher => ({ node, looks: true, unseen: true, handed, after: () => ({ reads: new Set(["*"]), writes: new Set(["*"]) }) });
    for (; p.parent && !isFnNode(p); p = p.parent) {
      const q = p.parent;
      if (ts.isAwaitExpression(q)) promise = false;
      if (ts.isTryStatement(q) && q.tryBlock === p) {
        const c = q.catchClause;
        if (c && !rethrows(c.block)) {
          yield caught(q, q.tryBlock, this.looksAt(c.variableDeclaration?.name, c.block));
          if (!mayThrow(c.block)) return;
        } else if (c) ran.push(c.block);
        if (q.finallyBlock && !this.falls(q.finallyBlock)) return yield caught(q, q.tryBlock, false);
        if (q.finallyBlock) ran.push(q.finallyBlock);
      }
      if (!promise) continue;
      if (ts.isPropertyAccessExpression(q) && q.expression === p && ts.isCallExpression(q.parent) && q.parent.expression === q) {
        const h = q.name.text === "catch" ? q.parent.arguments[0] : q.name.text === "then" ? q.parent.arguments[1] : undefined;
        const f = h && this.a.callbackOf(h);
        if (h && !(f?.body && ts.isBlock(f.body) && rethrows(f.body))) {
          yield caught(q.parent, p, !f || (!!f.parameters[0] && (!f.body || this.looksAt(f.parameters[0].name, f.body))));
          if (f?.body && !mayThrow(f.body)) return;
        } else if (f?.body) ran.push(f.body);
      } else if (ts.isCallExpression(q) && q.expression !== p && !this.passes(q) && !this.a.caches.storedBy(q, p)) return yield unseen(p);
    }
    if (!isFnNode(p) || seen.has(p)) return;
    seen.add(p);
    const fn = p;
    // A callback: what runs it. A handler: its caller's transaction undoes the whole of it.
    const holder = outer(fn as ts.Expression).parent;
    if (ts.isCallExpression(holder) && holder.expression !== outer(fn as ts.Expression)) {
      if (this.a.builderKind(holder.expression) || this.a.candidates.get(p)?.role === "trigger") return;
      if (this.passes(holder)) return yield* this.catchers(holder, seen, ran);
      const runs = this.runsOf(holder, outer(fn as ts.Expression));
      if (!runs) return yield unseen(holder.expression);
      for (const r of runs) yield* this.catchers(r, seen, ran);
      return;
    }
    if (ts.isPropertyAssignment(holder) || ts.isMethodDeclaration(fn)) {
      const call = ts.isPropertyAssignment(holder) ? holder.parent.parent : fn.parent.parent;
      if (ts.isCallExpression(call) && this.a.builderKind(call.expression)) return;
    }
    // (A function another one makes and returns, `const load = loader(ctx)`: where it is called from there.)
    const uses = this.a.usesOf(fn);
    const refs = uses ?? this.a.refsTo(fn);
    if (!refs) return yield unseen(fn, false); // its callers cannot all be seen
    for (const u of refs) {
      const x = uses ? (u as ts.Expression) : outer(ts.isPropertyAccessExpression(u.parent) && u.parent.name === u ? u.parent : u);
      const q = x.parent;
      if (ts.isCallExpression(q)) {
        if (q.expression !== x && (this.a.builderKind(q.expression) || seen.has(q))) continue;
        const runs = q.expression !== x && !this.passes(q) ? this.runsOf(q, x) : [q];
        if (!runs) yield unseen(q.expression);
        else for (const r of runs) yield* this.catchers(r, seen, ran);
      } else if (!(ts.isPropertyAssignment(q) && ts.isCallExpression(q.parent.parent) && this.a.builderKind(q.parent.parent.expression))) yield unseen(x);
    }
  }
  /** Where a project function runs the callback it is given (`quiet(() => wipe(ctx))`); undefined when it does more with it. */
  private runsOf(call: ts.CallExpression, given: ts.Expression): ts.CallExpression[] | undefined {
    const g = this.a.functionOf(call.expression);
    const p = call.arguments.some(ts.isSpreadElement) ? undefined : g?.parameters[call.arguments.indexOf(given)];
    if (!p || !ts.isIdentifier(p.name) || p.dotDotDotToken) return undefined;
    const uses = this.a.refsOf(p).map((r) => r.parent);
    return uses.every((u, i): u is ts.CallExpression => ts.isCallExpression(u) && u.expression === this.a.refsOf(p)[i]) ? uses : undefined;
  }
  /** Whether a `catch` reads its error for more than the logs. */
  private looksAt(name: ts.BindingName | undefined, body: ts.Node): boolean {
    if (!name) return false;
    if (!ts.isIdentifier(name)) return true;
    let hit = false;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isExpressionStatement(n.parent) && /^console\.\w+$/.test(n.expression.getText())) return;
      if (ts.isIdentifier(n) && n !== name && n.text === name.text && this.a.declOf(n) === name.parent) hit = true;
      if (!hit) ts.forEachChild(n, visit);
    };
    visit(body);
    return hit;
  }
  /** What a mutation may still read and write once `at` has failed: after it in its function, then in its callers. */
  private afterwards(at: ts.Node): Effects {
    const out = noEffects();
    const seen = new Set<ts.Node>();
    const go = (from: ts.Node): void => {
      const f = fnOf(from);
      if (!f?.body || seen.has(from)) return;
      seen.add(from);
      let loop: ts.Node | undefined;
      for (let p = from; p !== f && p.parent; p = p.parent) if (isLoop(p)) loop = p;
      const visit = (n: ts.Node): void => {
        const again = !!loop && n.pos >= loop.pos && n.end <= loop.end;
        if (n.end <= from.end && !again && !(loop && n.pos <= loop.pos && n.end >= loop.end)) return;
        if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && (n.getStart() >= from.end || again)) merge(out, this.ofCall(n));
        ts.forEachChild(n, visit);
      };
      visit(f.body);
      if (this.a.candidates.get(f)?.role === "handler") return;
      const uses = this.a.usesOf(f);
      if (!uses) {
        out.reads.add("*");
        out.writes.add("*");
        return;
      }
      for (const u of uses) {
        const call = u.parent as ts.CallExpression;
        if (call.expression !== u) {
          merge(out, this.total(f)); // (run for the next element too)
          const g = this.a.functionOf(call.expression); // (`quiet(run)`: what it does after `run()`)
          if (g) merge(out, this.total(g));
        }
        go(call);
      }
    };
    go(at);
    return out;
  }
  /** A `finally` that lets the error go on. */
  private falls(block: ts.Block): boolean {
    let leaves = false;
    const visit = (n: ts.Node): void => {
      if (isFnNode(n)) return;
      if (ts.isReturnStatement(n) || ts.isBreakStatement(n) || ts.isContinueStatement(n)) leaves = true;
      ts.forEachChild(n, visit);
    };
    visit(block);
    return !leaves;
  }
  /** A call that hands on the error of what it is given: an array's methods, `Promise.all`. */
  private passes(call: ts.CallExpression): boolean {
    if (promiseStatic(call) === "all" || promiseStatic(call) === "resolve") return true;
    const c = skipOuter(call.expression);
    return ts.isPropertyAccessExpression(c) && PASSES_ERRORS.test(c.name.text) && !this.a.functionOf(c);
  }

  // --------------------------------------------------------------------------------------------- effects

  private readonly totals = new Map<ts.Node, Effects>();
  /** What a node's own calls do, and the functions they run. */
  private own(n: ts.Node): { effects: Effects; runs: Set<ts.Node> } {
    const effects = noEffects();
    const runs = new Set<ts.Node>();
    const visit = (y: ts.Node): void => {
      if (ts.isCallExpression(y) || ts.isNewExpression(y)) merge(effects, this.direct(y, (f) => void runs.add(f)));
      ts.forEachChild(y, visit);
    };
    visit(n);
    return { effects, runs };
  }
  /**
   * Everything `n` may read and write, through the functions it calls. Each function is looked at once: the ones that
   * call each other in a circle share one answer (Tarjan's components, on a stack of its own: a call chain can be long).
   */
  total(n: ts.Node): Effects {
    const hit = this.totals.get(n);
    if (hit) return hit;
    type Frame = { n: ts.Node; index: number; low: number; effects: Effects; next: ts.Node[] };
    const open = new Map<ts.Node, Frame>();
    const component: Frame[] = [];
    const work: Frame[] = [];
    const enter = (x: ts.Node): void => {
      const { effects, runs } = this.own(x);
      const f = { n: x, index: open.size, low: open.size, effects, next: [...runs] };
      open.set(x, f);
      component.push(f);
      work.push(f);
    };
    enter(n);
    while (work.length) {
      const f = work[work.length - 1]!;
      const to = f.next.pop();
      if (to) {
        const done = this.totals.get(to);
        const on = done ? undefined : open.get(to);
        if (done) merge(f.effects, done);
        else if (on) f.low = Math.min(f.low, on.index);
        else enter(to);
        continue;
      }
      work.pop();
      if (f.low === f.index) {
        const all = component.splice(component.lastIndexOf(f));
        for (const m of all) if (m !== f) merge(f.effects, m.effects);
        for (const m of all) this.totals.set(m.n, f.effects);
      }
      const up = work[work.length - 1];
      if (up) {
        up.low = Math.min(up.low, f.low);
        merge(up.effects, f.effects);
      }
    }
    return this.totals.get(n)!;
  }
  private ofCall(n: ts.CallExpression | ts.NewExpression): Effects {
    const out = noEffects();
    merge(out, this.direct(n, (f) => void merge(out, this.total(f))));
    return out;
  }
  /** What one call does itself; the functions it runs are handed to `follow`. */
  private direct(n: ts.CallExpression | ts.NewExpression, follow: (f: ts.Node) => void): Effects {
    let hit = this.directs.get(n);
    if (!hit) {
      const runs: ts.Node[] = [];
      this.directs.set(n, (hit = { effects: this.look(n, (f) => void runs.push(f)), runs }));
    }
    hit.runs.forEach(follow);
    return hit.effects;
  }
  private readonly directs = new Map<ts.Node, { effects: Effects; runs: ts.Node[] }>();
  private look(n: ts.CallExpression | ts.NewExpression, follow: (f: ts.Node) => void): Effects {
    const out = noEffects();
    const write = (t: string) => {
      out.writes.add(t);
      for (const fn of this.a.triggersOf(t)) {
        if (fn) follow(fn);
        else everything();
      }
    };
    const everything = () => {
      out.reads.add("*");
      out.writes.add("*");
      return out;
    };
    const args = n.arguments ?? [];
    for (const a of args) {
      const f = isFnNode(skipOuter(a)) ? undefined : this.a.callbackOf(a);
      if (f) follow(f);
    }
    if (ts.isCallExpression(n)) {
      const segs = this.a.ctxPath(n.expression);
      if (segs?.[0] === "ctx") {
        const [, x, y] = segs;
        if (x === "db" && y !== undefined && segs.length === 3) {
          if (DB_READS.has(y)) out.reads.add(this.tableOf(y, args));
          else if (DB_WRITES.has(y)) write(this.tableOf(y, args));
        } else if (x === "db") out.reads.add("_system");
        else if (x === "storage") (y === "getUrl" || y === "getMetadata" ? out.reads : out.writes).add("_storage");
        else if (x === "scheduler") (y === "get" || y === "list" ? out.reads : out.writes).add("_scheduled_functions");
        else if (x === "runQuery") out.reads.add("*");
        else if (x !== "auth" && x !== "meta") return everything();
        return out;
      }
      if (this.a.auth?.classify(n)?.k === "sync") {
        out.reads.add("*");
        return out;
      }
      const f = this.a.functionOf(n.expression);
      const given = f ? [f] : this.a.handedTo(n.expression); // (`fn(x)` in `asyncMap(list, fn)`: what its callers hand it)
      if (given) {
        for (const g of given) follow(g);
        return out;
      }
    }
    // Not followed: harmless only when it cannot reach the database, which takes a ctx, or a function that has one.
    const callee = skipOuter(n.expression);
    if (ts.isPropertyAccessExpression(callee) && ["get", "set", "has", "delete"].includes(callee.name.text) && isMap(this.a.checker.getTypeAtLocation(callee.expression))) return out; // (`caches.set(ctx, …)`)
    if (args.some((a) => this.holdsCtx(ts.isSpreadElement(a) ? a.expression : a))) return everything();
    const base = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
    if (ts.isIdentifier(callee)) {
      const d = this.a.declOf(callee);
      if (d && this.a.inProject(d) && !ts.isClassDeclaration(d)) return everything(); // a parameter or a variable that holds a function
    } else if (ts.isPropertyAccessExpression(callee) && (DB_WRITES.has(callee.name.text) || callee.name.text === "runMutation") && !this.a.ctxPath(base)) {
      const t = this.a.checker.getTypeAtLocation(base);
      if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return everything();
    }
    return out;
  }
  private holdsCtx(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const path = this.a.ctxPath(x);
    if (path) return path.length === 1 || path[1] === "db" || path[1] === "scheduler" || path[1] === "storage";
    if (ts.isObjectLiteralExpression(x)) return x.properties.some((p) => (ts.isPropertyAssignment(p) ? this.holdsCtx(p.initializer) : ts.isShorthandPropertyAssignment(p) ? !!this.a.ctxPath(p.name) : ts.isSpreadAssignment(p) ? this.holdsCtx(p.expression) : false));
    return false;
  }
  /** The table of `ctx.db.<op>(...)`: named by its first argument, or by the type of the id. */
  private tableOf(op: string, args: readonly ts.Expression[]): string {
    const a = args[0];
    if (!a) return "*";
    const x = skipOuter(a);
    if (ts.isStringLiteralLike(x)) return x.text;
    if (op === "insert" || op === "query") return "*";
    const t = this.a.checker.getTypeAtLocation(x);
    const names = new Set<string>();
    for (const p of t.isUnion() ? t.types : [t]) {
      const s = p.getProperty("__tableName");
      const n = s && this.a.checker.getTypeOfSymbolAtLocation(s, x);
      if (!n?.isStringLiteral()) return "*";
      names.add(n.value);
    }
    return names.size === 1 ? [...names][0]! : "*";
  }

  /**
   * A read, in what `each` runs for one element, of a row that does not come from the element (nothing in the read
   * mentions it), in a table `each` also writes: every element reads and writes the same row.
   */
  sharedRow(each: FnNode): { read: ts.Node; table: string } | undefined {
    const writes = this.total(each).writes;
    if (!writes.size) return undefined;
    let hit: { read: ts.Node; table: string } | undefined;
    const seen = new Set<FnNode>();
    const run = (f: FnNode, given: ReadonlySet<ts.Symbol>): void => {
      if (seen.has(f)) return;
      seen.add(f);
      const own = new Set(given);
      const mentions = (n: ts.Node | undefined): boolean => {
        let yes = false;
        const look = (x: ts.Node): void => {
          if (ts.isIdentifier(x)) {
            const s = this.a.symbolOf(ts.isShorthandPropertyAssignment(x.parent) ? x.parent : x);
            if (s && own.has(s)) yes = true;
          }
          if (!yes) ts.forEachChild(x, look);
        };
        if (n) look(n);
        return yes;
      };
      const bind = (n: ts.BindingName): void => {
        if (ts.isIdentifier(n)) {
          const s = this.a.symbolOf(n);
          if (s) own.add(s);
        } else for (const e of n.elements) if (ts.isBindingElement(e)) bind(e.name);
      };
      const visit = (n: ts.Node): void => {
        if (hit) return;
        if (ts.isVariableDeclaration(n)) {
          const list = n.parent.parent;
          if (mentions(n.initializer) || (ts.isForOfStatement(list) && mentions(list.expression))) bind(n.name);
        }
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && mentions(n.right)) bind(n.left);
        if (ts.isCallExpression(n)) {
          const segs = this.a.ctxPath(n.expression);
          if (segs?.length === 3 && segs[1] === "db" && DB_READS.has(segs[2]!)) {
            // The whole chain: `ctx.db.query("t").withIndex("by_k", (q) => q.eq("k", row.k)).first()`.
            let all: ts.Node = n;
            while ((ts.isPropertyAccessExpression(all.parent) || ts.isCallExpression(all.parent)) && all.parent.expression === all) all = all.parent;
            const table = mentions(all) ? undefined : shared(new Set([this.tableOf(segs[2]!, n.arguments)]), writes);
            if (table !== undefined) hit = { read: all, table };
          } else {
            const g = this.a.functionOf(n.expression);
            if (g) {
              const passed = new Set<ts.Symbol>();
              g.parameters.forEach((p, i) => {
                const s = ts.isIdentifier(p.name) ? this.a.symbolOf(p.name) : undefined;
                if (!(p.dotDotDotToken ? n.arguments.slice(i) : n.arguments.slice(i, i + 1)).some(mentions)) return;
                if (s) passed.add(s);
                else for (const e of (p.name as ts.BindingPattern).elements) if (ts.isBindingElement(e) && ts.isIdentifier(e.name)) passed.add(this.a.symbolOf(e.name)!);
              });
              run(g, new Set([...own, ...passed]));
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      if (f.body) visit(f.body);
    };
    const first = new Set<ts.Symbol>();
    const params = (n: ts.BindingName): void => {
      if (ts.isIdentifier(n)) first.add(this.a.symbolOf(n)!);
      else for (const e of n.elements) if (ts.isBindingElement(e)) params(e.name);
    };
    for (const p of each.parameters) params(p.name);
    // (A helper mapped by name with a ctx bound elsewhere has its ctx as a parameter: it is not the element.)
    for (const s of [...first]) if (this.a.isCtx(s)) first.delete(s);
    run(each, first);
    return hit;
  }

  private readonly laters = new Map<FnNode, Effects>();
  /** What a load does after the step it issues at the call (a direct `ctx.db` call has nothing more to do). */
  later(e: ts.Node): Effects {
    const out = noEffects();
    const visit = (n: ts.Node): void => {
      if (isFnNode(n)) {
        merge(out, this.laterFn(n));
        return;
      }
      if (ts.isCallExpression(n)) {
        if (isSettle(n)) for (const a of n.arguments) merge(out, this.total(this.a.callbackOf(a) ?? a));
        else {
          const f = this.a.functionOf(n.expression);
          const given = f ? [f] : this.a.handedTo(n.expression);
          if (given) for (const g of given) merge(out, this.laterFn(g));
          else if (!this.a.ctxPath(n.expression)) merge(out, this.direct(n, () => {}));
          else {
            // A write that fires a trigger: it reads the row first, then writes it, then runs the trigger.
            const segs = this.a.ctxPath(n.expression)!;
            if (segs[1] === "db" && segs.length === 3 && DB_WRITES.has(segs[2]!) && this.a.triggersOf(this.tableOf(segs[2]!, n.arguments)).length) merge(out, this.ofCall(n));
          }
          for (const a of n.arguments) {
            const g = isFnNode(skipOuter(a)) ? undefined : this.a.callbackOf(a);
            if (g) merge(out, this.laterFn(g));
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(e);
    return out;
  }
  private laterFn(f: FnNode): Effects {
    const hit = this.laters.get(f);
    if (hit) return hit;
    this.laters.set(f, this.total(f)); // (recursive: all of it)
    let first: ts.Node | undefined;
    let loop: ts.Node | undefined;
    forEachDirect(f, (n) => {
      if (first || !(ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier))) return;
      // The innermost await runs first: `await a(await b())`.
      first = n;
      const inner = (x: ts.Node): void => {
        if (isFnNode(x)) return;
        ts.forEachChild(x, inner);
        if (ts.isAwaitExpression(x) && first === n) first = x;
      };
      if (ts.isAwaitExpression(n)) ts.forEachChild(n, inner);
    });
    const out = noEffects();
    if (!first) merge(out, f.body ? this.later(f.body) : noEffects());
    else {
      for (let p: ts.Node = first; p !== f; p = p.parent) if (isLoop(p)) loop = p;
      const at = first;
      const visit = (n: ts.Node): void => {
        if (n === at) {
          merge(out, this.later(ts.isAwaitExpression(n) ? n.expression : n));
          return;
        }
        if (n.end <= at.getStart() && !(loop && n.pos >= loop.pos)) {
          merge(out, this.later(n)); // started before the first await, still running
          return;
        }
        if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && (n.end > at.end || loop)) merge(out, this.ofCall(n));
        ts.forEachChild(n, visit);
      };
      if (f.body) visit(f.body);
      if (loop) merge(out, this.total(loop));
    }
    this.laters.set(f, out);
    return out;
  }
}
