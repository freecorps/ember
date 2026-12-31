// Promises that are kept before they are awaited (#238 item 6): the entry of a cache, a slot that is filled once, and the
// elements of a `Promise.all`. In Convex the load starts where it is called and its result, or its error, arrives where it
// is awaited. Synchronous, both happen at the call. One is taken for the same program only in a form that is shown to be
// (`tells` for what a cache or a slot holds, `early` for an element), never because no harm was found:
//
//  - each start gives a Promise whatever happens, so a test of the entry says only whether there is one;
//  - it is waited for where it starts, or starts what changes nothing, or is over at once;
//  - its error comes out where it would have: the start and the wait are in the same `try`;
//  - before an element of a caught `Promise.all` is a Promise, only names, literals and safe reads run.
//
// A new form goes in there with its proof, and as a row of test/migrate-held-forms.test.ts. Anything else keeps the
// function as it was, with a manual item that says what to do. A variable of the function itself (`const p = load(ctx)`)
// is judged by started.ts alone.
import ts from "typescript";
import { forEachDirect, inType, isAsync, isFnNode, isForOver, isNone, isSettle, keyOf, LOGICAL, norm, paramsOf, promiseReturn, skipOuter, usesArguments, writeOf, type Analysis, type FnNode } from "./analyze.ts";
import { dbTables } from "./db-call.ts";
import { repeatable, type Cache } from "./caches.ts";
import { claimOf, isMerge, markedBy } from "./claims.ts";
import { isOwn, leftOut, notOneLoad, type Actor, type Asked, type Keys, type Other, type Start } from "./one-load.ts";
import type { Claims } from "./touches.ts";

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
/** Methods that run the function they are given: of an array, of a Promise. */
const RUNS_IT = /^(map|forEach|flatMap|filter|reduce|reduceRight|find|findIndex|findLast|findLastIndex|some|every|sort|toSorted|from|then|catch|finally)$/;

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
  /** `(p ??= load())`, all that is done with it: `(p ??= { value: load() }).value`. `types`: each `Promise` in its type. */
  box?: { at: ts.BinaryExpression; types: ts.TypeReferenceNode[] };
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
  /** The lists that were filled by steps, of which each element is given to a `push`: their type is one of functions then. */
  filled: Set<ts.VariableDeclaration>;
  /** The `catch` that may tell the order apart (what still ran in Convex, and which error came first): for a person to read. */
  review?: ts.Node;
  /** Where an element asks whether something is done in this transaction, and marks it as done, or merges what is there: for the same item. */
  once?: readonly ts.Node[];
}
/** `const reads: Promise<Row>[] = []; if (a) reads.push(one(ctx)); reads.push(two(ctx)); await Promise.all(reads);` */
export interface Filled {
  d: ts.VariableDeclaration;
  /** The `Promise.all` that waits for it, and what is given to each `push`, in the order they are written. */
  all: ts.CallExpression;
  items: readonly ts.Expression[];
}
/** A place where a failure is caught and the mutation goes on. */
/** Whether what a cache holds is gone when a function has run: what comes after that finds nothing of it (`Held.isGoneWith`). `by`: as that call runs it. */
type Until = (f: FnNode, by?: ts.CallExpression) => boolean;
interface Catcher {
  node: ts.Node;
  /** It reads the error. */
  looks: boolean;
  /** Not a `catch`: a function or a use the analysis does not follow. */
  unseen: boolean;
  /** It is handed the Promise, or the function that makes it: once synchronous the error may be thrown before its `try`. */
  handed: boolean;
  /** The function that it is handed, of which it runs nothing else: `matches(rule, (x) => known(ctx, x))` of a package. */
  runs?: FnNode;
  /** The `catch` clauses and the handlers that have had the error by then, this one last; `undefined`: one that is not seen. */
  had: ReadonlyArray<ts.CatchClause | FnNode | undefined>;
  /** What the mutation may run from there on; an `undefined` in it: something that is not seen. */
  after: (until?: Until, isOver?: boolean) => ReadonlyArray<ts.Node | undefined>;
}
/** What a key is made of: text, and names of the function that asks (`id`, `args.id`). */
export type Part = string | { d: ts.Declaration; path: string; e: ts.Expression };
/** A load as one of its callers asks for it: under which key, and what it runs, its names said by their place in the key. */
interface Load {
  at: ts.Node;
  parts: readonly Part[];
  says: string;
  /** The calls through which it is given what it runs, the one that starts it first; none: it is written where it starts. */
  by: readonly ts.CallExpression[];
}
/** What is kept by a cache or by a variable: each start with its key, and the function of which each run has one of its own. */
interface Kept {
  starts: ReadonlyArray<{ e: ts.Expression; key?: ts.Expression }>;
  home: FnNode | undefined;
  /** The cache; none of a variable that holds one load. */
  of?: Cache;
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
const isMap = (t: ts.Type) => (t.isUnion() ? t.types : [t]).some((p) => /^(Weak|Readonly)?Map$/.test(p.getSymbol()?.name ?? ""));
export const OR = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);
/** `p = x`, `p ??= x`, `p ||= x`. */
const GIVES = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);
export const SAME = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
/** Operators that cannot fail on numbers and strings. */
const CALCULATES = new Set([ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken]);
const isLoop = (n: ts.Node) => ts.isIterationStatement(n, false);
export const isNull = (e: ts.Expression) => skipOuter(e).kind === ts.SyntaxKind.NullKeyword;
/** What gives another value each time. */
const RANDOM = /^(random|randomUUID|getRandomValues)$/;
const isNullType = (t: ts.TypeNode) => ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword;
/** `"a"`, `` `a` ``, `1`, `-1`, `true`. */
const isValueLiteral = (x: ts.Expression): boolean =>
  ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword || (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(x.operand));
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
/** Whether a `break` or a `continue` is in a block itself. */
function jumps(n: ts.Node): boolean {
  return !isFnNode(n) && (ts.isBreakStatement(n) || ts.isContinueStatement(n) || !!ts.forEachChild(n, (x) => jumps(x) || undefined));
}
/** Whether a `catch` never lets the code after it run: it ends in a `throw` and leaves in no other way. `throws`: a call that always does. */
export function rethrows(block: ts.Block, throws?: (e: ts.CallExpression) => boolean): boolean {
  const ends = (s: ts.Statement | undefined): boolean =>
    !!s &&
    (ts.isThrowStatement(s) ||
      (!!throws && ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) && throws(s.expression)) ||
      // (Without a `break`, each clause comes to the last one, or throws.)
      (ts.isSwitchStatement(s) && s.caseBlock.clauses.some(ts.isDefaultClause) && ends(s.caseBlock.clauses.at(-1)!.statements.at(-1))) ||
      (ts.isBlock(s) && ends(s.statements[s.statements.length - 1])) ||
      (ts.isIfStatement(s) && !!s.elseStatement && ends(s.thenStatement) && ends(s.elseStatement)));
  let leaves = false;
  const visit = (n: ts.Node): void => {
    if (isFnNode(n)) return;
    if (ts.isReturnStatement(n) || ts.isBreakStatement(n) || ts.isContinueStatement(n)) leaves = true;
    ts.forEachChild(n, visit);
  };
  visit(block);
  return !leaves && ends(block);
}

/** A `finally` that lets the error go on. */
export function falls(block: ts.Block): boolean {
  let leaves = false;
  const visit = (n: ts.Node): void => {
    if (isFnNode(n)) return;
    if (ts.isReturnStatement(n) || ts.isBreakStatement(n) || ts.isContinueStatement(n)) leaves = true;
    ts.forEachChild(n, visit);
  };
  visit(block);
  return !leaves;
}

/** Whether an expression awaits something itself. */
export function awaits(e: ts.Node): boolean {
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

/** Whether `n` may end the function, or the round of a loop, that it is in. */
const hasLeave = (n: ts.Node): boolean => !isFnNode(n) && (ts.isReturnStatement(n) || ts.isThrowStatement(n) || ts.isBreakStatement(n) || ts.isContinueStatement(n) || !!ts.forEachChild(n, (x) => hasLeave(x) || undefined));

/** What a reference tests, when it asks whether the slot is empty: the expression to replace and its replacement. */
/** `row` of `row._id`, `row[key]`, and not of `row?._id`. */
const isMemberOf = (x: ts.Node): boolean => (ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent)) && x.parent.expression === x && !x.parent.questionDotToken;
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
export function isCondition(x: ts.Expression): boolean {
  const p = x.parent;
  if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) return p.expression === x;
  if (ts.isForStatement(p) || ts.isConditionalExpression(p)) return p.condition === x;
  if (ts.isPrefixUnaryExpression(p)) return p.operator === ts.SyntaxKind.ExclamationToken;
  if (ts.isParenthesizedExpression(p)) return isCondition(p);
  if (ts.isBinaryExpression(p) && (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || p.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return isCondition(p);
  return false;
}

export const isIn = (n: ts.Node, of: ts.Node): boolean => {
  for (let p: ts.Node | undefined = n; p; p = p.parent) if (p === of) return true;
  return false;
};
/** With the texts beside each other as one. */
const joined = (parts: readonly Part[]): Part[] => parts.reduce<Part[]>((out, p) => (typeof p === "string" && typeof out[out.length - 1] === "string" ? [...out.slice(0, -1), (out[out.length - 1] as string) + p] : p === "" ? out : [...out, p]), []);
/** The kinds of value that a name in a key may have, as text tells them apart; "" for any other. */
function kindsOf(p: Exclude<Part, string>, a: Analysis): string[] {
  const t = a.checker.getTypeAtLocation(p.e);
  const kinds = (t.isUnion() ? t.types : [t]).map((x) => {
    if ((x.isIntersection() ? x.types : [x]).length > 1 && x.getProperty("__tableName")) return "id";
    if (x.flags & ts.TypeFlags.NumberLike) return "number";
    if (x.flags & ts.TypeFlags.BooleanLike) return "boolean";
    if (x.isStringLiteral()) return /^[\w.+-]*$/.test(x.value) ? "word" : "text";
    return x.flags & ts.TypeFlags.StringLike ? "text" : "";
  });
  return [...new Set(kinds)];
}
/**
 * Whether two keys are the same only when each name in them is: a value alone; else what is written as text one way, with
 * a sign between two (`user:${id}:${n}`), and one text of any kind among them at most.
 */
function isClear(parts: readonly Part[], a: Analysis): boolean {
  if (parts.length < 2) return true;
  let open = 0;
  return parts.every((p, i) => {
    if (typeof p === "string") return i === 0 || i === parts.length - 1 || /[^\w.+-]/.test(p);
    if (i && typeof parts[i - 1] !== "string") return false;
    const kinds = kindsOf(p, a);
    if (kinds.includes("") || kinds.length > 1) return false;
    return kinds[0] !== "text" || !open++;
  });
}
/** The same for two names in a key that `isAlike` takes for the same kind. */
const shapeOf = (p: Exclude<Part, string>, a: Analysis): string => {
  const kinds = kindsOf(p, a);
  return kinds.includes("") ? a.checker.typeToString(a.checker.getTypeAtLocation(p.e)) : kinds.sort().join("|");
};
/** Whether two keys are made the same way: the same texts, and names of the same kinds between them. */
function isAlike(x: readonly Part[], y: readonly Part[], a: Analysis): boolean {
  const isSame = (p: Part, q: Part): boolean => {
    if (typeof p === "string" || typeof q === "string") return p === q;
    const [k, l] = [kindsOf(p, a), kindsOf(q, a)];
    if (k.includes("") || l.includes("")) return a.checker.getTypeAtLocation(p.e) === a.checker.getTypeAtLocation(q.e);
    return k.length === l.length && k.every((z) => l.includes(z));
  };
  return x.length === y.length && x.every((p, i) => isSame(p, y[i]!));
}
/** Whether no key made as `x` is one made as `y`, by the text that they begin with. */
function isApart(x: readonly Part[], y: readonly Part[]): boolean {
  const [p, q] = [x, y].map((z) => ({ text: typeof z[0] === "string" ? z[0] : "", whole: z.length === 1 && typeof z[0] === "string" })) as [{ text: string; whole: boolean }, { text: string; whole: boolean }];
  if (p.whole && q.whole) return p.text !== q.text;
  if (p.whole) return !p.text.startsWith(q.text);
  if (q.whole) return !q.text.startsWith(p.text);
  return !p.text.startsWith(q.text) && !q.text.startsWith(p.text);
}

export class Held {
  private readonly a: Analysis;
  private readonly cache = new Map<FnNode, Hazard[]>();
  private readonly slots = new Map<ts.VariableDeclaration, SlotPlan | string | null>();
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
      if (ts.isVariableDeclaration(n)) this.ofVariable(n, out);
      else if (ts.isCallExpression(n) && this.a.promiseStatic(n) === "all" && n.arguments[0]) this.ofAll(n, n.arguments[0], () => this.a.arrayOfSync(n.arguments[0]!), out);
      else if (ts.isCallExpression(n)) {
        const each = this.a.asyncMapOf(n)?.fn; // (a `Promise.all` in convex-helpers)
        if (each) this.ofAll(n, each, () => this.a.classify(n).k === "sync", out);
      }
    });
    return out;
  }

  /**
   * The outermost function around `n`, where what it does with `n` does not count once it stays as it is, for Ember refuses to
   * run it: it is a query, a mutation or a trigger, or one that whoever calls it has to wait for (`isWaited`). Undefined
   * where an action may run it, which waits for it as it did, or not every call of it is seen. (Of a helper that is no candidate,
   * and so stays async whatever it does: `isLeftBy`.)
   */
  decided(n: ts.Node): FnNode | undefined {
    let f: FnNode | undefined;
    for (let g = fnOf(n); g; g = fnOf(g)) if (this.a.candidates.has(g)) f = g;
    const c = f && this.a.candidates.get(f);
    if (f) return c && !c.pure && !c.mixed && !this.a.callers.unseen(f) && this.isWaited(f) ? f : undefined;
    for (let g = fnOf(n); g; g = fnOf(g)) f = g;
    return f && this.isLeftBy(f, new Set()) ? f : undefined;
  }
  /**
   * Whether nothing that Ember runs reaches `f`, which is no candidate: it has no ctx, and stays as it was written. It is `async`,
   * or says that it gives a Promise, and all that calls it, of which there is some, stays async already (it waits for that
   * Promise, or for something else), up to queries, mutations and triggers. Where one drops the Promise it may be synchronous.
   */
  private isLeftBy(f: FnNode, seen: Set<FnNode>): boolean {
    if (seen.has(f)) return true; // (by its other callers)
    seen.add(f);
    const calls = (isAsync(f) || promiseReturn(f)) && !(f as ts.FunctionDeclaration).asteriskToken && !this.a.callers.isRegistered(f) && !this.a.callers.unseen(f) ? this.callsTo(f) : undefined;
    return !!calls?.length && calls.every((call) => {
      let g: FnNode | undefined;
      for (let x = fnOf(call); x; x = fnOf(x)) g = x;
      const c = g && this.a.candidates.get(g);
      return !!g && (c ? !c.pure && !c.mixed && !this.a.sync.has(g) && !this.a.callers.unseen(g) && this.isWaited(g) : this.isLeftBy(g, seen));
    });
  }
  private readonly waited = new Map<FnNode, boolean>();
  /**
   * Whether all that calls `f` stays async with it, up to the query, the mutation or the trigger: each function on the way is
   * `async`, or says that it gives a Promise. (One that gives something else at once gets an item when it drops that Promise,
   * but who calls that one converts, and runs it.)
   */
  private isWaited(f: FnNode): boolean {
    const hit = this.waited.get(f);
    if (hit !== undefined) return hit;
    this.waited.set(f, true); // (one that comes back to itself: by its other callers)
    const c = this.a.candidates.get(f);
    const isRun = c?.role === "handler" || c?.role === "trigger";
    const is = isRun || (!!c && (isAsync(f) || promiseReturn(f)) && !!this.callsTo(f)?.every((call) => {
      let g: FnNode | undefined;
      for (let x = fnOf(call); x; x = fnOf(x)) g = x;
      return !!g && this.isWaited(g);
    }));
    // (What was found on the way may count on this one.)
    if (!is) for (const [g, yes] of this.waited) if (yes) this.waited.delete(g);
    this.waited.set(f, is);
    return is;
  }
  /** Whether `n` is in a function that stays async already, and that Ember refuses for it. */
  isRefused(n: ts.Node): boolean {
    const f = this.decided(n);
    return !!f && !this.a.sync.has(f);
  }
  /** Keeps the function that has `l` async, for what a cache would hold after it (kept.ts); whether that is new. */
  refuse(l: ts.Node, why: string): boolean {
    const f = this.decided(l)!;
    const all = this.hazards(f);
    if (!this.a.sync.has(f) || all.some((h) => h.node === l)) return false;
    all.push({ node: l, why, when: () => true, fired: true });
    return true;
  }

  // --------------------------------------------------------------- a cache, and a variable that is one (a, b, c)

  /** `const p = cache.get(id) ?? load(ctx, id)`, `pending ??= load(ctx)` of a function inside. */
  private ofVariable(d: ts.VariableDeclaration, out: Hazard[]): void {
    if (!this.isKept(d) || !this.isPromise(d)) return;
    const refs = this.refs(d);
    const when = () => this.a.classify(d.name as ts.Identifier).k === "sync";
    const name = d.name.getText();
    const slot = this.slot(d);
    const at = refs.find((r) => testOf(r) || this.orOf(r) || this.andOf(r));
    const of = this.leavesOf(d)!.map((x) => this.a.caches.readBy(x)).find((c) => c && !c.slot);
    if (typeof slot === "string" && at && of)
      return void out.push({ node: d, when, why: `\`${name}\` (an entry of the cache \`${of.name}\`: a Promise in Convex, which always counts as there), asked by its value at line ${this.a.line(at)} whether it is there: once synchronous it holds the result, which can itself be empty. ${this.a.caches.askFor(of)}` });
    if (typeof slot === "string" && at)
      return void out.push({ node: d, when, why: `\`${name}\` (a Promise in Convex, always truthy), tested for whether it was started at line ${this.a.line(at)}: once synchronous it holds the result, which can itself be empty (${slot}). Test what decides whether to load it instead, or start it as \`undefined\` and compare with \`=== undefined\`` });
    // (What is put in a cache too is asked there: `ofCache`.)
    if (refs.some((r) => this.a.caches.storedBy(outer(r).parent, outer(r)))) return;
    const starts = this.leavesOf(d)!.filter((x) => !isNull(x) && !isUndefined(x) && !this.a.caches.readBy(x));
    const reads = refs.filter((r) => !this.isWritten(r));
    // (A constant is given once: nothing is loaded again.)
    const kept = ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const ? undefined : { starts: starts.map((e) => ({ e })), home: fnOf(d) };
    const why = this.tells(name, starts, [...reads, ...starts], reads, kept);
    if (why) out.push({ node: starts[0]!, when, why });
  }

  /**
   * What makes a cache of Promises answer differently once it holds their results. `keeps`: but for a failed load that is asked
   * for again, which a cache of `Kept`s answers as Convex does (kept.ts).
   */
  ofCache(c: Cache, keeps = false): string | undefined {
    const starts = c.starts.flatMap((s) => this.begun(s.e).map((e) => ({ e, ...(s.key ? { key: s.key } : {}) })));
    this.askedOf.delete(c); // (once more, by what is known now)
    return this.tells(c.name, starts.map((s) => s.e), c.takes, c.sees, { starts, home: c.fields.size ? undefined : this.madeIn(c.at), of: c }, keeps);
  }
  /** The function of which each run has a map of its own: `const cache = new Map()` there, and in no field (`isStill`). */
  private madeIn(at: ts.Node): FnNode | undefined {
    const made = ts.isVariableDeclaration(at) && at.initializer && this.a.constInit(at.name as ts.Identifier) ? skipOuter(at.initializer) : undefined;
    return made && ts.isNewExpression(made) ? fnOf(at) : undefined;
  }
  /**
   * Why a cache or a variable cannot hold what its loads answer in place of their Promises. It can when nothing tells the
   * two apart, which is so when each of its loads
   *
   *  - gives a Promise whatever happens (`always`): one that answers `null` at once left nothing there in Convex either;
   *  - is waited for next, in the same run of the same function and under the same `try` (`StartedCalls.isNext`), and so by
   *    all who call that function (`StartedCalls.judge`); or may run at any time, for it only reads, and nothing changes
   *    what it reads (`StartedCalls.whyNot`); or is one call on the ctx, which Convex does at once too;
   *  - does not come back to where an entry is asked for and then not waited for: a mark of what was visited;
   *  - and, when some `try` may get its error (Convex keeps the failed load, and here there is no entry): both of the first
   *    two, so that it is the same error at the same place, and again when it is loaded again; and whoever looks for the
   *    entry loads it the same way when there is none, and waits for it when there is one (`isAsk`). What the load reads
   *    may be written in that mutation, only not where it may still run once the failure is caught (`writtenAfter`); and
   *    it is the same load, of its key and of nothing else, whose error is only read (`isOther`).
   *
   * `takes`: where what it holds is read; `sees`: where it can be seen that it holds something.
   */
  private tells(name: string, starts: readonly ts.Expression[], takes: readonly ts.Expression[], sees: readonly ts.Node[], kept: Kept | undefined, keeps = false): string | undefined {
    const { started } = this.a;
    const ends = takes.flatMap((t) => this.ends(t));
    for (const start of starts) {
      if (this.a.classify(start).k === "value") continue;
      const it = `\`${norm(start, 40)}\` (line ${this.a.line(start)})`;
      // (`Object.assign(Map.prototype, { set })`: what it does there, it does while the load runs.)
      const swapped = kept?.of?.starts.some((s) => ts.isCallExpression(s.set)) ? started.changesMaps() : undefined;
      if (swapped) return `${it} is put in \`${name}\` by a \`Map\`, and the app may have changed what every \`Map\` does (${this.a.where(swapped)}): in Convex that runs while the load does, and once synchronous after it. Leave \`Map.prototype\` as it is, and do that in a function that is called there`;
      if (!this.always(start)) return `${it} is not known to give a Promise each time: what it gives at once is there as it is in Convex, and is not told from a result here. Make what it calls an \`async\` function`;
      if (ts.isCallExpression(start) && started.isSafe(start)) continue;
      const mark = sees.find((n) => !this.isAsk(n) && this.reaches(start, fnOf(n)));
      if (mark) return `${it} comes back to line ${this.a.line(mark)}, which only asks whether it is in \`${name}\`: in Convex the entry is there while the load runs, and once synchronous only when it ends. Mark what was visited in a \`Set\` before the load`;
      const isNext = started.isNext(start, [...ends, ...this.ends(start)]);
      const loud = started.whyNot(start);
      const first = ends.find((e) => !started.isNext(start, [e])) ?? ends[0];
      if (!isNext && loud && !started.isAtOnce(start)) return `${it} starts what \`${name}\` holds, and it is waited for later${first ? ` (${this.a.where(first)})` : ""}: ${loud}, and in Convex it goes on beside what comes after it. Once synchronous it ends at the call: await it where it is started`;
      const by = this.swallowed(start) ?? ends.map((e) => this.swallowed(e)).find((x) => x);
      const all = [start, ...ends];
      const saysCaught = (by: ts.Node | undefined, c?: Cache) => by && `whose failure ${ts.isTryStatement(by) || ts.isCallExpression(by) ? "is" : "may be"} caught at ${this.placesOf(all, c)}`;
      const early = saysCaught(by);
      const keep = "Let the error end the call, or keep the failure yourself";
      if (early && !isNext) return `${it}, ${early}, starts what \`${name}\` holds, and is waited for elsewhere${first ? ` (${this.a.where(first)})` : ""}. Once synchronous the error is thrown where it starts: start it and await it in the same \`try\``;
      if (keeps) continue;
      // (A `catch` that never meets this cache again: it was made under it, and is gone.)
      const again = by && kept?.of ? all.map((e) => this.meets(e, kept.of!)).find((x) => x) : by;
      const caught = saysCaught(again, kept?.of);
      const differs = (why: string): string => `${it}, ${caught}: in Convex \`${name}\` keeps the failed load and answers the next one that asks with the same error, and once synchronous it is loaded again, which may answer something else (${why}). ${keep}`;
      const written = caught && loud ? this.writtenAfter(start, ends, kept, loud) : undefined;
      if (written) return differs(written);
      const twins = [start, ...starts.filter((x) => x !== start && this.isTwin(x, start))];
      const other = sees.find((n) => !this.isAsk(n) || !twins.some((t) => this.isBeside(n, t)));
      if (caught && other) return `${it}, ${caught}: in Convex \`${name}\` keeps the failed load, which line ${this.a.line(other)} finds, and once synchronous nothing is kept. ${keep}`;
      const why = caught && kept && this.isOther(start, ends, kept);
      if (why) return differs(why);
    }
    return undefined;
  }
  private readonly askedOf = new Map<Cache, { asked: Asked[]; own: Map<ts.Node, Map<string, boolean>> }>();
  /**
   * Where the failure of `n` may be caught by code that comes to the cache `c` again (`swallowed`, for that cache). It does not
   * where all that is run there asks a cache of its own, made there and gone with it (`isOwn`, one-load.ts), and `n` writes
   * nothing: what the loads past the failure write in Convex would be seen after it.
   */
  meets(n: ts.Expression, c: Cache): ts.Node | undefined {
    return this.swallowed(n) && this.met(n, c).next().value;
  }
  private *met(n: ts.Expression, c: Cache): Generator<ts.Node, undefined> {
    const isAll = !!c.fail || !!c.problem || !!c.resets || c.puts.length > 0 || c.top || this.a.started.touches(n).writes.size > 0;
    for (const x of this.catchers(n)) if (isAll || !this.isGoneAt(x, c)) yield x.node;
    return undefined;
  }
  /** Whether all that runs under the `catch` asks a cache `c` of its own (`isOwnIn`): that has ended by the time the failure is caught. */
  private isGoneAt(x: Catcher, c: Cache): boolean {
    const { node } = x;
    // (Of what another function is given to run, that is all that it may run of the app's: it finds nothing that is gone with it.)
    const on = x.runs ?? (x.unseen || x.handed ? undefined : ts.isTryStatement(node) ? node.tryBlock : ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : undefined);
    return !!on && this.isOwnIn(on, c);
  }
  /** Where the failure of one of `loads` may be caught, for an item: the first place, and how many more there are. With `c`: those that come to that cache again. */
  placesOf(loads: readonly ts.Expression[], c?: Cache): string {
    const all = new Set<ts.Node>();
    for (const n of loads) for (const x of c ? this.met(n, c) : this.catchers(n)) all.add(c ? (x as ts.Node) : (x as Catcher).node);
    const [first] = all;
    return `${this.a.where(first!)}${all.size > 1 ? `, and in ${all.size - 1} more place${all.size > 2 ? "s" : ""}` : ""}`;
  }
  /**
   * Whether all that a function runs asks a cache `c` that is made in that run, and is gone with it. A load that still runs in Convex
   * when its failure is caught may go on for longer: it only reads, and nobody finds what it gives, nor that it failed (its list has
   * had its failure). So of what is written, only what is written before that function ends counts.
   */
  private isGoneWith(c: Cache): Until | undefined {
    if (c.fail || c.problem || c.resets || c.puts.length || c.top) return undefined;
    return (f, by) => !!f.body && this.isOwnIn(f.body, c, by);
  }
  /** `by`: the call that runs `at`, the body of a function, and what it does not give (`opts.badges ?? badgesOf(ctx)`). */
  private isOwnIn(at: ts.Node, c: Cache, by?: ts.CallExpression): boolean {
    let of = this.askedOf.get(c);
    if (!of) {
      const slot = c.slot && ts.isIdentifier(c.slot.name) ? c.slot.name.text : undefined;
      // (`memo.pending`, `memo[id]`, `memo.names.get(id)`, `memo.names.set(id, p)`.)
      const on = (n: ts.Node): ts.Expression | undefined => {
        const x = ts.isBinaryExpression(n) ? skipOuter(n.left) : ts.isExpression(n) ? skipOuter(n) : n;
        const to = ts.isCallExpression(x) ? skipOuter(x.expression) : x;
        return ts.isPropertyAccessExpression(to) || ts.isElementAccessExpression(to) ? to.expression : undefined;
      };
      const all = new Set<ts.Node>([...c.starts.map((s) => s.set), ...c.takes, ...c.asks, ...c.sees]);
      of = { asked: [...all].map((n) => ({ at: n, on: on(n), slot })), own: new Map() };
      this.askedOf.set(c, of);
    }
    const out = by && leftOut(at.parent as FnNode, by);
    const own = of.own.get(at) ?? new Map<string, boolean>();
    of.own.set(at, own);
    let is = own.get(out ?? "?");
    if (is === undefined) own.set(out ?? "?", (is = isOwn(this.a, this.keys(), of.asked, { at, runs: new Set(), ...(by && out !== undefined ? { by } : {}) })));
    return is;
  }
  /**
   * Whether `e` gives a Promise whatever happens: a call on the ctx, of an `async` function, or of one of which each `return` does.
   * `isSaid`: only by the functions of the app. What a call on the ctx gives is a value in code that was converted before.
   */
  always(e: ts.Expression, depth = 0, isSaid = false): boolean {
    const x = skipOuter(e);
    if (depth > 8) return false;
    const to = (y: ts.Expression): boolean => this.always(y, depth + 1, isSaid);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      const of = d && ts.isVariableDeclaration(d) && fnOf(d) ? this.leavesOf(d) : null;
      return !!of?.length && (this.isFull(x) || (!of.some((y) => isNull(y) || isUndefined(y)) && !!d && ts.isVariableDeclaration(d) && !!d.initializer)) && of.every((y) => isNull(y) || isUndefined(y) || !!this.a.caches.readBy(y) || to(y));
    }
    if (ts.isBinaryExpression(x)) {
      const op = x.operatorToken.kind;
      const d = this.a.declOf(skipOuter(x.left));
      if (op === ts.SyntaxKind.EqualsToken) return to(x.right);
      if (!OR.has(op) || !to(x.right)) return false;
      if (this.a.caches.readBy(x.left)) return true;
      return !!d && ts.isVariableDeclaration(d) && !!this.leavesOf(d)?.every((y) => isNull(y) || isUndefined(y) || !!this.a.caches.readBy(y) || y === skipOuter(x.right) || to(y));
    }
    // (`cache.get(id)!`: it says so itself.)
    if (this.a.caches.readBy(x)) return ts.isNonNullExpression(x.parent);
    if (!ts.isCallExpression(x)) return false;
    if (isSettle(x)) return to((skipOuter(x.expression) as ts.PropertyAccessExpression).expression);
    if (this.a.promiseStatic(x)) return true;
    // (`RULES[kind](ctx, id)`: each that the record has)
    const fns = this.callees(x.expression);
    if (!fns?.length) return !isSaid && this.a.started.isStarted(x);
    return fns.every((g) => (isAsync(g) && !(g as ts.FunctionDeclaration).asteriskToken) || (!isAsync(g) && !!g.body && (!ts.isBlock(g.body) || leaves(g.body)) && this.a.returnsOf(g).every((r) => !!r && to(r))));
  }
  /**
   * Whether `n` asks for an entry to wait for it, or to load it when there is none: `if (hit) return hit`,
   * `if (!cache.has(id)) cache.set(id, load(id))`, `cache.get(id) ?? load(id)`, and what is only read to wait for it.
   */
  isAsk(n: ts.Node): boolean {
    if (!ts.isExpression(n)) return false;
    const x = skipOuter(n);
    if (ts.isPropertyAccessExpression(x) && ts.isCallExpression(x.parent) && x.parent.expression === x) return ["get", "has"].includes(x.name.text) && this.isAsk(x.parent);
    if (ts.isPropertyAccessExpression(x) && x.name.text === "size" && !this.a.caches.usedBy(x)) return false; // (how many there are)
    const up = outer(x).parent;
    const d = ts.isVariableDeclaration(up) ? up : ts.isBinaryExpression(up) && up.right === outer(x) && GIVES.has(up.operatorToken.kind) ? this.a.declOf(skipOuter(up.left)) : undefined;
    if (d && ts.isVariableDeclaration(d)) return this.refs(d).every((r) => this.isWritten(r) || this.isAlias(r) || this.isStored(r) || this.isAsk(r));
    const t = testOf(x);
    if (!t) return !!this.orOf(x) || this.isStored(x) || !!this.a.started.waitOf(x, false);
    const p = t.node.parent;
    const then = ts.isIfStatement(p) ? p.thenStatement : ts.isConditionalExpression(p) ? p.whenTrue : undefined;
    const other = ts.isIfStatement(p) ? p.elseStatement : ts.isConditionalExpression(p) ? p.whenFalse : undefined;
    if (!then || (p as ts.IfStatement).expression !== t.node && (p as ts.ConditionalExpression).condition !== t.node) return false;
    const [found, none] = t.to === "full" ? [then, other] : [other, then];
    const some = (y: ts.Node, is: (z: ts.Node) => boolean): boolean => is(y) || !!ts.forEachChild(y, (z) => (isFnNode(z) ? undefined : some(z, is) || undefined));
    const waits = (y: ts.Node): boolean => ts.isExpression(y) && !!this.a.started.waitOf(y, false) && (!!this.a.caches.readBy(y) || (ts.isIdentifier(y) && this.isKept(this.a.declOf(y))));
    const puts = (y: ts.Node): boolean => (ts.isCallExpression(y) || ts.isBinaryExpression(y)) && (!!this.a.caches.usedBy(y) || (ts.isBinaryExpression(y) && GIVES.has(y.operatorToken.kind) && this.isKept(this.a.declOf(skipOuter(y.left)))));
    return found ? some(found, waits) : !!none && some(none, puts);
  }
  /**
   * Whether `r`, a name of what `cache.get(key)` gave, is only tested for whether to load that key, by the one load that `c` has: `if (r) return r;`
   * before nothing but that load, `if (!r) { r = load(key); cache.set(key, r); }`, `r ?? load(key)`. (`isAsk` lets more be done on either way.)
   */
  private isReload(r: ts.Identifier, c: Cache): boolean {
    const d = this.a.declOf(r);
    const get = d && ts.isVariableDeclaration(d) && d.initializer ? skipOuter(d.initializer) : undefined;
    const key = get && ts.isCallExpression(get) && this.a.caches.readBy(get) === c ? get.arguments[0]?.getText() : undefined;
    const loads = c.starts.flatMap((s) => this.begun(s.e).map((x) => ({ x, key: s.key?.getText() })));
    /** `ctx.db.get(key)`: what it reads goes by the key alone. */
    const read = ({ x, key }: { x: ts.Expression; key: string | undefined }): string | undefined => {
      const path = ts.isCallExpression(x) ? this.a.ctxPath(x.expression) : undefined;
      return path && (x as ts.CallExpression).arguments.every((y) => ts.isStringLiteralLike(y) || y.getText() === key) ? `${path.join(".")} ${(x as ts.CallExpression).arguments.map((y) => (y.getText() === key ? "<key>" : y.getText())).join()}` : undefined;
    };
    const said = loads[0] && read(loads[0]);
    if (key === undefined || !loads.length || !loads.every((l) => (said !== undefined ? read(l) === said : this.isTwin(l.x, loads[0]!.x)))) return false;
    // (`cache.set(id, cache.get(other)!)`: what is there for `id` is not what its load gives.)
    const valuesOf = (e: ts.Expression): ts.Expression[] => this.leaves(e).flatMap((x) => (ts.isIdentifier(x) && !isUndefined(x) ? ((v) => (v && ts.isVariableDeclaration(v) && this.leavesOf(v)) || [x])(this.a.declOf(x)) : [x]));
    if (c.starts.some((s) => valuesOf(s.e).some((x) => this.a.caches.readBy(x) && !(ts.isCallExpression(x) && x.arguments[0]?.getText() === s.key?.getText())))) return false;
    const own = c.starts.filter((s) => s.key?.getText() === key).flatMap((s) => this.begun(s.e));
    const names = new Set<ts.Node>([d!]);
    const isName = (e: ts.Expression): boolean => ts.isIdentifier(skipOuter(e)) && names.has(this.a.declOf(skipOuter(e) as ts.Identifier)!);
    const isLoad = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsToken) return isName(x.left) && isLoad(x.right);
      return own.includes(x);
    };
    const isPut = (e: ts.Expression): boolean => c.starts.some((s) => s.set === skipOuter(e) && s.key?.getText() === key && (isName(s.e) || isLoad(s.e)));
    const isGiven = (s: ts.Statement | undefined): boolean => {
      if (!s || !ts.isReturnStatement(s) || !s.expression) return false;
      const x = skipOuter(s.expression);
      return isName(ts.isAwaitExpression(x) ? x.expression : x);
    };
    const isStep = (s: ts.Statement): boolean => {
      if (ts.isExpressionStatement(s)) return isPut(s.expression) || isLoad(s.expression);
      if (!ts.isVariableStatement(s)) return false;
      return s.declarationList.declarations.every((v) => !!v.initializer && ts.isIdentifier(v.name) && isLoad(v.initializer) && !!names.add(v));
    };
    const or = this.orOf(r);
    if (or) return isLoad(or.right);
    const t = testOf(r);
    let at: ts.Node | undefined = t?.node.parent;
    while (at && ts.isParenthesizedExpression(at)) at = at.parent;
    if (!t || !at || !ts.isIfStatement(at) || at.elseStatement || skipOuter(at.expression) !== t.node) return false;
    const then = ts.isBlock(at.thenStatement) ? [...at.thenStatement.statements] : [at.thenStatement];
    if (t.to === "empty") return then.length > 0 && then.every(isStep);
    if (then.length !== 1 || !isGiven(then[0]) || !ts.isBlock(at.parent)) return false;
    const rest = at.parent.statements.slice(at.parent.statements.indexOf(at) + 1);
    return rest.length > 1 && rest.slice(0, -1).every(isStep) && isGiven(rest[rest.length - 1]);
  }
  private readonly doubts = new Map<Cache, ts.Expression | null>();
  /** What is put in `c` and is not known to be a Promise (`cond ? load(id) : undefined`, `other.get(id)!`): its key is there then, and its entry is not. */
  unsure(c: Cache): ts.Expression | null {
    let hit = this.doubts.get(c);
    if (hit !== undefined) return hit;
    this.doubts.set(c, null); // (one that is put there again)
    hit = c.starts.find((s) => !this.isSure(s.e))?.e ?? null;
    this.doubts.set(c, hit);
    return hit;
  }
  /** `always`, where nothing is taken from what a type, a cast or a `!` says: a name is one by what it was given before. */
  private isSure(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    const to = (y: ts.Expression): boolean => this.isSure(y, depth + 1);
    if (depth > 8 || ts.isOptionalChain(x)) return false;
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isIdentifier(x)) return this.isSureBy(x, to);
    if (ts.isBinaryExpression(x)) return to(x.right) && (x.operatorToken.kind === ts.SyntaxKind.EqualsToken || (OR.has(x.operatorToken.kind) && this.isPromiseOrNone(skipOuter(x.left), to)));
    if (!ts.isCallExpression(x) || this.a.caches.readBy(x)) return false;
    if (isSettle(x)) return to((skipOuter(x.expression) as ts.PropertyAccessExpression).expression);
    if (this.a.promiseStatic(x)) return true;
    const fns = this.callees(x.expression);
    if (!fns?.length) return this.a.started.isStarted(x);
    return fns.every((g) => (isAsync(g) && !(g as ts.FunctionDeclaration).asteriskToken) || (!isAsync(g) && !!g.body && (!ts.isBlock(g.body) || leaves(g.body)) && this.a.returnsOf(g).every((r) => !!r && to(r))));
  }
  /** Whether `x`, where it is not empty, is a Promise: an entry of a cache, or a name of one or of a load. */
  private isPromiseOrNone(x: ts.Expression, to: (y: ts.Expression) => boolean): boolean {
    if (this.a.caches.readBy(x)) return true;
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return !!d && ts.isVariableDeclaration(d) && !!fnOf(d) && !!this.leavesOf(d)?.every((y) => isNull(y) || isUndefined(y) || !!this.a.caches.readBy(y) || to(y));
  }
  /** Whether the name `x` has a Promise where it stands: `p = load();` or `if (!p) p = load();` before it, or in `if (p) { … }`. */
  private isSureBy(x: ts.Identifier, to: (y: ts.Expression) => boolean): boolean {
    const d = this.a.declOf(x);
    if (!d || !ts.isVariableDeclaration(d) || !fnOf(d) || !ts.isVariableDeclarationList(d.parent)) return false;
    const isIt = (e: ts.Expression): boolean => ts.isIdentifier(skipOuter(e)) && this.a.declOf(skipOuter(e) as ts.Identifier) === d;
    const mayBeNull = this.leavesOf(d)?.some((y) => isNull(y) || ((c) => c && this.unsure(c))(this.a.caches.readBy(y)));
    const isTested = (e: ts.Expression, way: "empty" | "full"): boolean => this.a.refsOf(d).some((r) => ((t) => !!t && t.to === way && t.strict !== "null" && t.node === skipOuter(e) && (!t.strict || !mayBeNull))(testOf(r)));
    const isConst = !!(d.parent.flags & ts.NodeFlags.Const);
    if (isConst && d.initializer && to(d.initializer)) return true;
    if (!isConst && fnOf(x) !== fnOf(d)) return false;
    const writes = this.a.refsOf(d).filter((r) => this.isWritten(r));
    if (!isConst && writes.some((r) => fnOf(r) !== fnOf(d))) return false;
    const givenBy = (s: ts.Statement | undefined): ts.Expression | undefined => (s && ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) && s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && isIt(s.expression.left) ? s.expression.right : undefined);
    for (let n: ts.Node = x; n.parent && !isFnNode(n); n = n.parent) {
      const p = n.parent;
      if (isLoop(p) && !isIn(d, p) && writes.some((r) => isIn(r, p))) return false;
      if (ts.isIfStatement(p) && p.thenStatement === n && isTested(p.expression, "full") && !writes.some((r) => isIn(r, n) && r.pos < x.pos)) return this.isPromiseOrNone(x, to);
      if (!ts.isBlock(p)) continue;
      for (let i = p.statements.indexOf(n as ts.Statement) - 1; i >= 0; i--) {
        const s = p.statements[i]!;
        const given = givenBy(s);
        if (given) return to(given);
        if (s === d.parent.parent) return !!d.initializer && to(d.initializer);
        if (!writes.some((r) => isIn(r, s))) continue;
        if (!ts.isIfStatement(s) || s.elseStatement || !isTested(s.expression, "empty")) return false;
        const then = ts.isBlock(s.thenStatement) ? [...s.thenStatement.statements] : [s.thenStatement];
        const [last, ...others] = then.flatMap((y) => givenBy(y) ?? []).reverse();
        return !!last && writes.filter((r) => isIn(r, s)).length === others.length + 1 && to(last) && this.isPromiseOrNone(x, to);
      }
    }
    return false;
  }
  /** Whether `n` is in the function that starts `load`, under the same `try`. */
  private isBeside(n: ts.Node, load: ts.Expression): boolean {
    const f = fnOf(load)!;
    const [a, b] = [triesAround(n, f), triesAround(load, f)];
    return fnOf(n) === f && a.length === b.length && a.every((t, i) => t === b[i]);
  }
  /** The functions that start what a cache or a variable keeps. */
  private get homes(): ReadonlySet<ts.Node> {
    const out = new Set<ts.Node>();
    for (const c of this.a.caches.all) for (const s of c.starts) for (const e of this.begun(s.e)) out.add(fnOf(e)!);
    return out;
  }
  /** Whether running `n` may start a load that a cache, or a variable of a function around, keeps for others. */
  startsLoad(n: ts.CallExpression): boolean {
    const homes = this.homes;
    const seen = new Set<ts.Node>(this.own(n).runs);
    for (const f of seen) {
      if (homes.has(f) || (isFnNode(f) && this.fillsSlot(f))) return true;
      for (const g of this.own(f).runs) seen.add(g);
    }
    return false;
  }
  private readonly fills = new Map<FnNode, boolean>();
  /** `() => (p ??= load(ctx))`: whether `f` puts a Promise in a variable that is not its own. */
  private fillsSlot(f: FnNode): boolean {
    let hit = this.fills.get(f);
    if (hit !== undefined) return hit;
    hit = false;
    forEachDirect(f, (n) => {
      if (hit || !ts.isBinaryExpression(n) || !GIVES.has(n.operatorToken.kind)) return;
      const d = this.a.declOf(skipOuter(n.left));
      hit = !!d && ts.isVariableDeclaration(d) && !!fnOf(d) && fnOf(d) !== f && this.isKept(d) && this.isPromise(d);
    });
    this.fills.set(f, hit);
    return hit;
  }
  /** The calls that start what `e` holds, through the variables it was held in. */
  begun(e: ts.Expression, depth = 0): ts.Expression[] {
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
  ends(e: ts.Expression, seen = new Set<ts.Node>()): ts.Expression[] {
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
  /** Whether two loads do the same for a key: the same function, given the key and the same rest. */
  private isTwin(x: ts.Expression, y: ts.Expression): boolean {
    const said = (e: ts.Expression): string | undefined => {
      const call = skipOuter(e);
      const f = ts.isCallExpression(call) ? this.a.functionOf(call.expression) : undefined;
      const set = this.a.caches.all.flatMap((c) => c.starts).find((s) => this.begun(s.e).includes(e));
      if (!f || !ts.isCallExpression(call)) return undefined;
      // (`east.load(id)` and `west.load(id)`: the same function of two objects.)
      if (ts.isPropertyAccessExpression(skipOuter(call.expression)) && (fnOf(f) || ts.isClassLike(f.parent) || ts.isClassLike(f.parent.parent))) return undefined;
      const key = set?.key && skipOuter(set.key).getText();
      const args = call.arguments.map((a) => {
        const z = skipOuter(a);
        const path = this.a.ctxPath(z);
        if (path) return path.join(".");
        if (z.getText() === key) return "<key>";
        const d = ts.isIdentifier(z) ? this.a.constDecl(z) : undefined;
        return ts.isLiteralExpression(z) || (d && !fnOf(d)) ? z.getText() : undefined;
      });
      return args.some((a) => a === undefined) ? undefined : `${this.a.where(f)} ${f.pos} ${args.join(",")}`;
    };
    const mine = said(x);
    return mine !== undefined && mine === said(y);
  }
  /** Every function that a call runs: the one lookup of this file. Undefined: one of them is not known, so whoever asks refuses. */
  private callees(callee: ts.Expression): FnNode[] | undefined {
    return this.a.runsAt(callee) ?? this.a.handedTo(callee);
  }
  /** Whether running `n` can call `f`: also when it runs what is not known. */
  private reaches(n: ts.Node, f: FnNode | undefined): boolean {
    if (!f) return true;
    const seen = new Set<ts.Node>();
    let hit = false;
    const visit = (x: ts.Node): void => {
      if (hit) return;
      if ((ts.isCallExpression(x) || ts.isNewExpression(x)) && this.isUnseen(x)) return void (hit = true);
      if (ts.isCallExpression(x)) {
        const runs = this.a.mayRun(x.expression);
        if (!runs) return void (hit = true); // (not seen: it may)
        for (const g of [...runs, ...(this.callees(x.expression) ?? []), ...x.arguments.flatMap((y) => this.a.eachFns(y))]) {
          if (!g || seen.has(g)) continue;
          if (g === f) hit = true;
          seen.add(g);
          if (g.body) visit(g.body);
        }
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
    return hit;
  }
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
  /**
   * Whether `r` asks a held Promise for nothing but whether it was started, in a way that is rewritten or says the same
   * once synchronous (`slot`, `Caches.presence`; started.ts refuses the rest).
   */
  answers(r: ts.Expression): boolean {
    const x = skipOuter(r);
    if (this.a.typeless) return false;
    const p = outer(r).parent;
    const right = ts.isBinaryExpression(p) && p.left === outer(r) && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
    if (!testOf(r) && !this.orOf(r) && !right) return false;
    const c = this.a.caches.readBy(x);
    if (c) {
      const how = c.fail ? undefined : this.a.caches.presence(c, x);
      return how === "" || (!!how && !("why" in how));
    }
    let d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    for (let i = 0; i < 8 && d && ts.isVariableDeclaration(d) && d.initializer && d.parent.flags & ts.NodeFlags.Const; i++) {
      const from = skipOuter(d.initializer);
      const of = ts.isIdentifier(from) ? this.a.declOf(from) : undefined;
      if (!of || !ts.isVariableDeclaration(of)) break;
      d = of;
    }
    return this.isFollowed(d);
  }
  /** Whether one load alone fills a cache, or a variable that a function inside fills, and nothing asks what it holds in all. */
  isMemo(of: Cache | ts.Node | undefined): boolean {
    if (this.a.typeless || !of) return false;
    if ("kind" in of) {
      if (!ts.isVariableDeclaration(of) || !ts.isVariableDeclarationList(of.parent) || of.parent.flags & ts.NodeFlags.Const || !fnOf(of) || !this.isFollowed(of)) return false;
      return this.leavesOf(of)!.filter((x) => !isNull(x) && !isUndefined(x)).length === 1;
    }
    if (of.fail || of.problem || of.resets || !of.starts.length) return false;
    const [first, ...others] = of.starts.flatMap((x) => this.begun(x.e));
    return !!first && others.every((x) => this.isTwin(x, first)) && of.sees.every((x) => this.isAsk(x));
  }
  /** Whether what `at` runs asks such a cache only where it has made it, and leaves nobody else with it. */
  isOnlyIn(at: ts.Node, of: Cache | ts.VariableDeclaration): boolean {
    return !("kind" in of) && !of.top && !of.puts.length && this.isOwnIn(at, of);
  }
  /** Why what calls that go on by turns get from such a cache or variable goes by who asks first (one-load.ts); undefined: it does not. */
  notOneLoad(of: Cache | ts.VariableDeclaration, x: Actor, y: Actor): Other | undefined {
    // (Each asks one of its own: `ids.map((id) => scope(ctx, id))`, of which each call makes a memo. In one run, all ask the one it makes.)
    if (!x.isWhole && (this.isOnlyIn(x.at, of) || (x !== y && this.isOnlyIn(y.at, of)))) return undefined;
    const starts: Start[] =
      "kind" in of
        ? this.leavesOf(of)!.filter((e) => !isNull(e) && !isUndefined(e)).map((e) => ({ e, on: of }))
        : of.starts.flatMap((s) => {
            // (`memo.names` of `memo.names.set(id, p)`, `memo` of `memo.one ??= p` and of `memo[id] = p`.)
            const to = ts.isCallExpression(s.set) ? skipOuter(s.set.expression) : ts.isBinaryExpression(s.set) ? skipOuter(s.set.left) : undefined;
            const on = to && (ts.isPropertyAccessExpression(to) || ts.isElementAccessExpression(to)) ? to.expression : undefined;
            return this.begun(s.e).map((e) => ({ e, ...(s.key ? { key: s.key } : {}), ...(on ? { on } : {}) }));
          });
    return notOneLoad(this.a, this.keys(), starts, this.peeksAt(of), x, y);
  }
  private keys(): Keys {
    const partsOf = (e: ts.Expression): Part[] | undefined => {
      const parts = this.partsOf(e, new Map());
      return parts && joined(parts);
    };
    return { partsOf, isClear: (parts) => isClear(parts, this.a), shapeOf: (parts) => parts.map((p) => (typeof p === "string" ? JSON.stringify(p) : shapeOf(p, this.a))).join("+"), isApart, namesIn: (n) => this.namesIn(n, true), randomIn: (n) => this.randomIn(n, true) };
  }
  /** Where such a cache or variable is asked for an entry, and that is not loaded there when there is none: `cache.has(id) ? "asked" : "not yet"`. */
  private peeksAt(of: Cache | ts.VariableDeclaration): ts.Node[] {
    const starts = "kind" in of ? [] : of.starts;
    const sees = ("kind" in of ? this.a.refsOf(of).filter((r) => !this.isWritten(r)) : of.sees).filter(ts.isExpression).map((n) => {
      const call = ts.isPropertyAccessExpression(n) && ts.isCallExpression(n.parent) && n.parent.expression === n ? n.parent : undefined;
      return { n, x: call ?? n, by: call ? `${skipOuter((n as ts.PropertyAccessExpression).expression).getText()} ${call.arguments[0]?.getText()}` : n.getText() };
    });
    const isSet = (n: ts.Expression): boolean => starts.some((s) => s.set === n) || ("kind" in of && ts.isBinaryExpression(n) && this.a.declOf(skipOuter(n.left)) === of);
    /** Whether \`n\` loads it whenever it runs, itself or by a function that it calls. */
    const loads = (n: ts.Node | undefined): boolean => {
      if (!n) return false;
      if (ts.isBlock(n)) return n.statements.some((s, i) => loads(s) && n.statements.slice(0, i).every((y) => !hasLeave(y)));
      if (ts.isVariableStatement(n)) return n.declarationList.declarations.some((d) => loads(d.initializer));
      if (ts.isExpressionStatement(n) || ts.isReturnStatement(n)) return loads(n.expression);
      if (!ts.isExpression(n)) return false;
      const e = skipOuter(n);
      if (ts.isAwaitExpression(e)) return loads(e.expression);
      if (ts.isBinaryExpression(e)) return isSet(e) || (e.operatorToken.kind === ts.SyntaxKind.EqualsToken && loads(e.right));
      return ts.isCallExpression(e) && (isSet(e) || !!this.a.started.touches(e).memos?.has(of));
    };
    /** Whether \`x\` is asked for so, and where there is none that is loaded. */
    const fills = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      const up = outer(x).parent;
      if (ts.isVariableDeclaration(up)) {
        const [first] = this.a.refsOf(up).filter((r) => !this.isWritten(r)).sort((p, q) => p.pos - q.pos);
        return !!first && fnOf(first) === fnOf(x) && fills(first);
      }
      const or = this.orOf(x);
      if (or) return loads(or) || loads(or.right) || starts.some((s) => this.begun(s.e).some((b) => skipOuter(b) === skipOuter(or.right))); // (`const p = cache.get(id) ?? load(id); cache.set(id, p);`)
      const t = testOf(x);
      const p = t?.node.parent;
      if (!t || !p || !(ts.isIfStatement(p) ? p.expression === t.node : ts.isConditionalExpression(p) && p.condition === t.node)) return false;
      const [then, other] = ts.isIfStatement(p) ? [p.thenStatement, p.elseStatement] : [(p as ts.ConditionalExpression).whenTrue, (p as ts.ConditionalExpression).whenFalse];
      const [found, none] = t.to === "full" ? [then, other] : [other, then];
      if (none) return loads(none);
      if (!found || !ts.isIfStatement(p) || !ts.isBlock(p.parent) || !(ts.isBlock(found) ? leaves(found) : ts.isReturnStatement(found))) return false;
      const { statements } = p.parent;
      const rest = statements.slice(statements.indexOf(p) + 1);
      return rest.some((s, i) => loads(s) && rest.slice(0, i).every((y) => !hasLeave(y)));
    };
    // (`pending ??= load(id); return await pending;` too.)
    const orLoads = ("kind" in of ? this.a.refsOf(of).map((r) => r.parent) : starts.map((s) => s.set)).filter((n): n is ts.BinaryExpression => ts.isBinaryExpression(n) && [ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken].includes(n.operatorToken.kind) && isSet(n)).map((n) => ({ n: n.left as ts.Expression, by: n.left.getText() }));
    const asks = [...sees.filter(({ x }) => fills(x)), ...orLoads];
    // (`if (!cache.has(id)) cache.set(id, load(id)); return cache.get(id)!;`: it is there by then.)
    const blockOf = (n: ts.Node): ts.Node => {
      const p = n.parent;
      if (ts.isBlock(p) || isFnNode(p) || ts.isCaseOrDefaultClause(p) || ts.isSourceFile(p)) return p;
      // (What may not run, or not every time: `if (isOpen) pending ??= load(id);`.)
      const isMaybe = ts.isIfStatement(p) ? p.expression !== n : ts.isConditionalExpression(p) ? p.condition !== n : ts.isIterationStatement(p, false) || (ts.isBinaryExpression(p) && p.right === n && LOGICAL.has(p.operatorToken.kind));
      return isMaybe ? n : blockOf(p);
    };
    return sees.filter((s) => !asks.some((a) => a.by === s.by && a.n.pos <= s.n.pos && isIn(s.n, blockOf(a.n)))).map((s) => s.n);
  }
  /**
   * Whether a variable is one of those that are followed: it is given what a cache holds, or functions inside the one that
   * declares it fill it once (`pending ??= load(ctx)`, `if (!pending) pending = load(ctx)`). Any other that is asked
   * something before it is awaited is refused (started.ts).
   */
  private isKept(d: ts.Node | undefined): boolean {
    if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !fnOf(d)) return false;
    const of = this.leavesOf(d);
    if (!of) return false;
    if (of.some((x) => this.a.caches.readBy(x))) return true;
    const starts = of.filter((x) => !isNull(x) && !isUndefined(x));
    if (!starts.length || d.parent.flags & ts.NodeFlags.Const || of.some((x) => !starts.includes(x) && fnOf(x) !== fnOf(d))) return false;
    if (of.length - starts.length > (d.initializer ? 1 : 0)) return false;
    return starts.some((x) => fnOf(x) !== fnOf(d)) && starts.every((x) => this.isOnce(x, d));
  }
  /** `d ??= x`, `if (!d) d = x`. */
  private isOnce(x: ts.Expression, d: ts.VariableDeclaration): boolean {
    let y: ts.Expression = outer(x);
    while (ts.isConditionalExpression(y.parent) && y.parent.condition !== y) y = outer(y.parent);
    const p = y.parent;
    if (!ts.isBinaryExpression(p) || p.right !== y || this.a.declOf(skipOuter(p.left)) !== d) return false;
    if (p.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return GIVES.has(p.operatorToken.kind);
    const s = outer(p).parent;
    const by = ts.isExpressionStatement(s) && ts.isBlock(s.parent) && s.parent.statements[0] === s ? s.parent : s;
    if (!ts.isIfStatement(by.parent) || by.parent.thenStatement !== by) return false;
    const c = by.parent.expression;
    const asked = ts.isPrefixUnaryExpression(c) ? c.operand : ts.isBinaryExpression(c) ? c.left : undefined;
    return !!asked && ts.isIdentifier(skipOuter(asked)) && this.a.declOf(skipOuter(asked)) === d && testOf(skipOuter(asked))?.to === "empty";
  }
  /** Whether every value of a variable is known, and what it is asked can be answered. */
  isFollowed(d: ts.Node | undefined): boolean {
    return !this.a.typeless && this.isKept(d) && this.isPromise(d as ts.VariableDeclaration) && typeof this.slot(d as ts.VariableDeclaration) !== "string";
  }
  /** Whether `by` puts the Promise `x` in a cache or a variable that is followed (`ofCache`, `ofLet`): what is done with it is judged there. */
  keeps(by: ts.Node, x: ts.Node): boolean {
    if (this.a.typeless) return false;
    if (this.a.caches.storedIn(by, x)) return true;
    if (!ts.isBinaryExpression(by) || by.right !== x || ![ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken].includes(by.operatorToken.kind)) return false;
    const to = skipOuter(by.left);
    return ts.isIdentifier(to) && this.isFollowed(this.a.declOf(to));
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
    return ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && (p.expression.name.text === "push" || p.expression.name.text === "unshift") && !this.a.mayBeOwn(p.expression) && ts.isExpressionStatement(p.parent);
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
      // (`load()`, of a function that is given it.)
      return ((ts.isCallExpression(c) && this.callees(c.expression)) || []).some((g) => isAsync(g) || promiseReturn(g)) || this.always(c, 0, true); // (`once(() => load(ctx))`: what it gives is one)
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
    return ts.isCallExpression(p) && this.a.promiseStatic(p) === "all";
  }
  private isAlias(r: ts.Expression): boolean {
    const x = outer(r);
    const p = x.parent;
    return ts.isVariableDeclaration(p) && p.initializer === x && ts.isIdentifier(p.name) && ts.isVariableDeclarationList(p.parent) && !!(p.parent.flags & ts.NodeFlags.Const);
  }
  // ------------------------------------------------------------------------------------ a slot's presence (a)

  /** The slot's rewrite; null when nothing has to change; why it cannot be done otherwise. */
  slot(d: ts.VariableDeclaration): SlotPlan | string | null {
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
    if (!map || this.unsure(this.a.caches.readBy(init!)!) || map.name.text !== "get" || !repeatable(this.a, map.expression) || !repeatable(this.a, (init as ts.CallExpression).arguments[0]!)) return undefined;
    const refs = this.refs(d);
    if (refs.some((r) => this.isAlias(r) || this.andOf(r))) return undefined;
    const plan = { get: init as ts.CallExpression, or: [] as ts.BinaryExpression[], tests: [] as Array<{ node: ts.Expression; missing: boolean }>, full: [] as ts.Expression[] };
    const f = fnOf(d);
    for (const r of refs) {
      const t = testOf(r);
      const or = this.orOf(r);
      if (!t && !or) {
        if (!this.isWritten(r) && (this.isFull(r) || this.isSure(r))) plan.full.push(ts.isNonNullExpression(r.parent) ? r.parent : r);
        else if (!this.isWritten(r) && ts.isNonNullExpression(r.parent)) plan.full.push(r.parent);
        continue;
      }
      if (t?.strict === "null" || fnOf(r) !== f || this.changedBetween(d, r, f!)) return undefined;
      if (or) plan.or.push(or);
      else plan.tests.push({ node: t!.node, missing: t!.to === "empty" });
    }
    return { nulls: [], tests: [], reads: [], present: [], has: plan };
  }
  /**
   * `let p; return () => (p ??= load())`: whatever a load answers, `(p ??= { value: load() }).value` tells one that was made from
   * none, as long as that is all that is done with `p`. Undefined when it is not of that form; why, when a load comes back to it.
   */
  private planBox(d: ts.VariableDeclaration): SlotPlan | string | undefined {
    const [r, ...others] = this.a.refsOf(d);
    const at = r && this.orOf(r);
    const f = at && fnOf(at);
    if (!f || others.length || f === fnOf(d) || (d.initializer && !isNull(d.initializer) && !isUndefined(d.initializer))) return undefined;
    const op = at.operatorToken.kind;
    if ((op !== ts.SyntaxKind.QuestionQuestionEqualsToken && op !== ts.SyntaxKind.BarBarEqualsToken) || ts.isExpressionStatement(outer(at).parent)) return undefined;
    const of = d.type ? (ts.isUnionTypeNode(d.type) ? [...d.type.types] : [d.type]).filter((t) => !isNone(t)) : [];
    const types = of.filter((t): t is ts.TypeReferenceNode => ts.isTypeReferenceNode(t) && /^Promise(Like)?$/.test(t.typeName.getText()) && t.typeArguments?.length === 1);
    if (types.length !== of.length || (d.type && !of.length)) return undefined;
    if (this.comesBack(at.right, f, fnOf(d)!)) return "its load may ask for it again, which in Convex waits for itself";
    return { nulls: [], tests: [], reads: [], present: [], box: { at, types } };
  }
  /**
   * Whether the load `e`, which `f` keeps in a variable of `home`, may call the same `f`. Each call of `home` makes an `f` of its
   * own: `const book = once(() => load(ctx, id)); const shelf = once(async () => (await book()).shelf);` is two of them.
   */
  private comesBack(e: ts.Expression, f: FnNode, home: FnNode): boolean {
    const load = skipOuter(e);
    const callee = ts.isCallExpression(load) ? skipOuter(load.expression) : undefined;
    const param = callee && ts.isIdentifier(callee) ? this.a.declOf(callee) : undefined;
    const i = param && ts.isParameter(param) && param.parent === home ? paramsOf(home).indexOf(param) : -1;
    /** The call of `home` that made what a call of `f` names. */
    const maker = (x: ts.Expression, depth = 0): ts.CallExpression | undefined => {
      const y = skipOuter(x);
      if (ts.isCallExpression(y)) return this.a.functionOf(y.expression) === home ? y : undefined;
      let to = ts.isIdentifier(y) ? this.a.declOf(y) : ts.isPropertyAccessExpression(y) ? this.a.declOf(y.name) : undefined;
      if (to && ts.isShorthandPropertyAssignment(to)) to = this.a.checker.getShorthandAssignmentValueSymbol(to)?.valueDeclaration;
      const isOnce = to && (ts.isPropertyAssignment(to) || (ts.isVariableDeclaration(to) && ts.isVariableDeclarationList(to.parent) && !!(to.parent.flags & ts.NodeFlags.Const) && ts.isIdentifier(to.name)));
      return isOnce && depth < 6 ? maker((to as ts.PropertyAssignment | ts.VariableDeclaration).initializer!, depth + 1) : undefined;
    };
    /** `made`: the calls of `home` whose load is running. */
    const back = (from: ts.Node, made: ReadonlySet<ts.CallExpression>, seen: Set<ts.Node>): boolean => {
      if (seen.has(from)) return false;
      seen.add(from);
      const runs = new Set(this.own(from).runs);
      const calls: ts.CallExpression[] = [];
      let isSeen = true;
      const visit = (n: ts.Node): void => {
        const fns = ts.isCallExpression(n) ? this.a.mayRun(n.expression) : [];
        if (fns?.includes(f)) calls.push(n as ts.CallExpression);
        fns?.forEach((g) => runs.add(g));
        isSeen &&= !!fns;
        ts.forEachChild(n, visit);
      };
      visit(from);
      if (!isSeen) return true;
      if (runs.has(f) && (i < 0 || !calls.length)) return true;
      for (const c of calls) {
        const by = maker(c.expression);
        const fn = by && !by.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? by.arguments[i] && this.a.callbackOf(by.arguments[i]) : undefined;
        if (!by || made.has(by) || !fn || back(fn, new Set([...made, by]), new Set())) return true;
      }
      return [...runs].some((g) => g !== f && back(g, made, seen));
    };
    if (i < 0) return back(load, new Set(), new Set());
    const uses = this.a.usesOf(home)?.map((u) => outer(u).parent);
    return !uses?.every((c) => {
      const fn = ts.isCallExpression(c) && !c.arguments.slice(0, i + 1).some(ts.isSpreadElement) && c.arguments[i] ? this.a.callbackOf(c.arguments[i]) : undefined;
      return !!fn && !back(fn, new Set([c as ts.CallExpression]), new Set());
    });
  }
  /** Whether something that runs between `d` and `r` may write a variable or call a function (a loop may come round again). */
  private changedBetween(d: ts.VariableDeclaration, r: ts.Node, f: FnNode): boolean {
    for (let n = r, p = n.parent; n !== f && p; n = p, p = p.parent) if ((isLoop(p) && !(p.pos <= d.pos && p.end >= d.end)) || isForOver(p, n, d)) return true;
    let hit = false;
    const visit = (n: ts.Node): void => {
      if (hit || n.end <= d.end || n.pos >= r.pos) return;
      // (What is around `r`, `await (r ?? load())`, runs after it.)
      if (n.pos >= d.end && !isIn(r, n) && (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isAwaitExpression(n) || ts.isDeleteExpression(n) || ts.isTaggedTemplateExpression(n) || (ts.isExpression(n) && writeOf(n) !== undefined))) hit = true;
      ts.forEachChild(n, visit);
    };
    if (f.body) visit(f.body);
    return hit;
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
    const said = () => either(cached.length ? cached.map((c) => c.value) : [d.type && this.answerOf(d.type)].flatMap((of) => of ?? leaves.filter((l) => !isNull(l) && !isUndefined(l)).map((l) => this.answer(l))));
    // A test of an entry of a `Map` goes by `cache.has(key)` (`planHas`): no type says that the result is not empty (`row!`). Where it only
    // decides whether to load that key, by the one load that fills the cache, an empty one is loaded again, and answers the same if nothing is written.
    const differs = (c: Cache) => c.starts.some((s) => this.begun(s.e).some((e) => this.a.started.whyNot(e)));
    if (cached.some((c) => !c.slot && (differs(c) || refs.some((r) => (testOf(r) || this.orOf(r) || this.andOf(r)) && !this.isReload(r, c))))) return "no type says that it is not";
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
    // (`load()`, of a function that is given it by all that call it: what theirs answer.)
    const fns = this.callees(x.expression);
    return fns?.length ? either(fns.map((g) => (g.type && this.answerOf(g.type)) ?? this.returned(g))) : undefined;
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
    if (this.a.promiseStatic(x) === "all") return OBJECT;
    if (this.a.promiseStatic(x) === "resolve") return x.arguments[0] ? sub(x.arguments[0]) : UNDEFINED;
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
    for (const c of this.a.caches.all) {
      const kept = c.keep?.lists.get(n);
      if (kept) return kept;
    }
    const arg = this.a.promiseStatic(n) === "all" ? n.arguments[0] : this.a.asyncMapOf(n)?.fn;
    if (!arg || !this.writesPastFirst(arg) || !this.swallowed(n)) return undefined;
    const plan = this.runAll(n, arg);
    return typeof plan === "string" ? undefined : plan;
  }
  /**
   * The same for loads that a cache keeps (kept.ts), of which the failure of one is caught: in Convex the others have started,
   * and who asks for one of them later has its answer. So all of them are loaded, each by its `keep`, and then the first
   * failure of the list is thrown. Only of elements that do nothing but read and load, and only when
   *
   *  - nothing that may run once the failure is caught writes a table that an element reads past its first step: that one may
   *    still be running then. (The first step of each has been made by then, in the order of the list.) That is the code after
   *    the `catch`, in its function and in those that call it, the triggers of what they write, and each `onSuccess`, unless the
   *    cache is gone before (`isGoneWith`);
   *  - nor changes what a load goes by.
   */
  keptAll(list: ts.Expression, loads: readonly ts.Expression[], of: Cache): { call: ts.CallExpression; plan: RunAll } | string {
    const { started, callers } = this.a;
    let x: ts.Node = outer(list);
    while (ts.isSpreadElement(x.parent) || ts.isArrayLiteralExpression(x.parent) || (ts.isConditionalExpression(x.parent) && x.parent.condition !== x)) x = outer(ts.isSpreadElement(x.parent) ? x.parent.parent : (x.parent as ts.Expression));
    const each = ts.isCallExpression(x) ? this.a.asyncMapOf(x)?.fn : undefined; // (a `Promise.all` in itself)
    const n = each ? x : x.parent;
    if (!ts.isCallExpression(n) || (!each && (this.a.promiseStatic(n) !== "all" || n.arguments.length !== 1 || n.arguments[0] !== x))) return "the list is not made in the `Promise.all`";
    const plan: RunAll = { elements: [], callbacks: [], filled: new Set() };
    const bad = each ? this.thunk(each, plan) : this.thunks(n.arguments[0]!, plan);
    if (bad) return bad;
    const parts = [...plan.elements, ...plan.callbacks.map((c) => this.a.callbackOf(c.fn)!)];
    // (First what needs no word of what the code does: that is asked of all that it calls.)
    const until = this.isGoneWith(of);
    const hooks = callers.afterHandlers();
    if (!Array.isArray(hooks)) return `what \`${norm(hooks, 40)}\` (${this.a.where(hooks)}) runs after the handler is not seen`;
    const after: Array<[Catcher, FnNode | ts.Node]> = [];
    const caught = [...this.catchers(n)];
    for (const c of caught) {
      if (c.handed || c.unseen) return `\`${norm(c.node, 40)}\` (${this.a.where(c.node)}) may catch the failure where the analysis does not look`;
      this.isToEnd = true;
      const all = c.after(until, !!until && this.isGoneAt(c, of));
      const isToEnd = this.isToEnd;
      // (Not seen: then all that may have it in it.)
      const wide = all.includes(undefined) ? this.reach(this.lostFrom) : [];
      for (const y of [...all.filter((x) => x || !wide), ...(wide ?? []), ...(isToEnd ? hooks : [])]) {
        if (!y) return `what runs after the \`catch\` (${this.a.where(c.node)}) is not all seen${this.lostFrom[0] ? `: not every call of \`${this.a.nameOf(this.lostFrom[0])}\` (${this.a.where(this.lostFrom[0])}) is followed` : ""}`;
        after.push([c, y]);
      }
    }
    const later = noEffects();
    const past = this.pastFirst(parts);
    for (const y of parts) {
      const by = started.unknownIn(y);
      if (by) return `what an element does is not known, by ${by}`;
      const { writes, changes } = started.outside(isFnNode(y) ? y.body! : y);
      const [d] = changes.keys();
      if (writes.size) return `an element writes \`${[...writes][0]}\``;
      if (d) return `an element changes ${typeof d === "string" ? "what is outside it" : `\`${norm(d, 40)}\` (${this.a.where(d)})`}`;
      const at = this.early(y);
      if (at) return `an element may throw before it is a Promise (\`${norm(at, 40)}\`, ${this.a.where(at)})`;
      merge(later, this.later(y));
    }
    for (const [c, y] of after) {
      const does = started.touches(isFnNode(y) ? y.body! : y);
      // (Of a query, which cannot write, whatever it calls, nor what is written in it.)
      const table = this.isInQuery(y) ? undefined : shared(later.reads, does.writes);
      if (table) return `one that is still running in Convex when the failure is caught (${this.a.where(c.node)}) may read \`${table}\`, which is written after that (${this.a.where(y)})`;
      if (loads.some((e) => started.goesBy(e, y))) return `what is loaded goes by something that is changed after the \`catch\` (${this.a.where(y)})`;
      // (What still runs in Convex and what comes after the `catch` go on by turns: either may be the one that loads.)
      const all = isFnNode(y) ? y : fnOf(y);
      const first = all?.body && started.firstLoad(past, all.body);
      if (first) return `one that is still running in Convex when the failure is caught (${this.a.where(c.node)}) and what runs after that (${this.a.where(y)}) ask one cache, and what they get goes by who asks first: ${first.why}`;
    }
    const looks = caught.find((c) => c.looks);
    if (looks) plan.review = looks.node;
    return { call: n, plan };
  }
  private isInQuery(n: ts.Node): boolean {
    const f = isFnNode(n) ? n : fnOf(n);
    const of = f && this.a.candidates.get(f);
    return !!f && ((of?.role === "handler" && of.kind === "query") || this.isInQuery(f.parent));
  }
  private planRunAll(n: ts.CallExpression, arg: ts.Expression): RunAll | string {
    const plan: RunAll = { elements: [], callbacks: [], filled: new Set() };
    const bad = this.a.promiseStatic(n) === "all" ? this.thunks(arg, plan) : this.thunk(arg, plan);
    if (bad) return bad;
    const rest = noEffects();
    const parts: ts.Node[] = [...plan.elements, ...plan.callbacks.map((c) => this.a.callbackOf(c.fn)!)];
    for (const x of parts) merge(rest, this.later(x));
    for (const x of parts) {
      const counts = this.countsOutside(x);
      if (counts) return `an element changes \`${norm(counts, 40)}\` (line ${this.a.line(counts)}), which the ones still running in Convex had not changed yet when the failure was caught`;
    }
    let adds = false;
    const claims = new Set<ts.Node>();
    for (const x of parts) {
      const by = this.a.started.unknownInCaught(x);
      const does = isFnNode(x) ? x.body! : x;
      const changed = [...this.a.started.changesOf(does)];
      const known = changed.filter((d) => typeof d === "string");
      const once = known.length ? this.a.started.claimsOf(does) : undefined;
      if (once) for (const y of once) claims.add(y);
      else if (known.length && this.a.started.addsOnly(does)) adds = true;
      else if (known.length) return `what an element changes is not known${by ? `, by ${by}` : ""}, and the ones still running in Convex had not changed it yet when the failure was caught`;
      const other = changed.find((d): d is ts.Node => typeof d !== "string" && this.isChangedLate(d, x));
      if (other) return `an element changes what \`${norm(ts.isVariableDeclaration(other) || ts.isParameter(other) || ts.isBindingElement(other) ? other.name : other, 40)}\` (${this.a.where(other)}) has, which the ones still running in Convex had not changed yet when the failure was caught`;
      const at = this.early(x);
      if (at) return `an element may throw before it is a Promise (\`${norm(at, 40)}\`, ${this.a.where(at)}), which in Convex keeps the ones after it from starting. Make the function \`async\``;
    }
    if (adds && claims.size) return `one element adds to a \`Set\` on the ctx, and another asks one there for what it is to do (${this.a.where([...claims][0]!)})`;
    const steps = rest.reads.size > 0 || rest.writes.size > 0;
    for (const c of [...this.catchers(n)]) {
      if (c.handed) return `\`${norm(c.node, 40)}\` (${this.a.where(c.node)}) is handed it, and may catch the failure where the analysis does not look`;
      // (`ctx.run.ids.add(id)`: the ones still running had not added theirs yet. A builder may read it at the end: `review`.)
      if (adds) {
        const by = this.asksCtx(c);
        if (by) return `an element adds to a \`Set\` on the ctx, and ${by === c.node ? "" : `\`${norm(by, 40)}\` (${this.a.where(by)}), in what runs with `}the \`catch\` at ${this.a.where(c.node)}${by === c.node ? " is followed by what is not known, which" : ""} may read what is on the ctx: in Convex the ones still running had not added theirs yet`;
      }
      // (`if (run.queued.has(id)) return; run.queued.add(id);`: who comes to it next, in Convex, may have done it for one still running.)
      if (claims.size) {
        const by = this.asksCtx(c, claims);
        const at = [...claims][0]!;
        if (by) return `an element ${isMerge(at) ? "merges on the ctx what it puts there" : "marks on the ctx what it does once"} (\`${norm(at, 40)}\`, ${this.a.where(at)}), and ${by === c.node ? "" : `\`${norm(by, 40)}\` (${this.a.where(by)}), in what runs with `}the \`catch\` at ${this.a.where(c.node)}${by === c.node ? " is followed by what is not known, which" : ""} may read what is on the ctx in another way: in Convex the ones still running had not marked theirs yet`;
        const read = this.markedAfter(claims);
        if (read) return `an element marks on the ctx what it does once (\`${norm(read.by, 40)}\`, ${this.a.where(read.by)}), and \`${norm(read.at, 40)}\` (${this.a.where(read.at)}), in what the \`onSuccess\` of a builder runs, may read the mark: in Convex the ones still running had not marked theirs yet when the handler ended`;
        plan.once ??= [...claims];
      }
      if (adds || claims.size) plan.review ??= c.node;
      const next = steps && !plan.review ? c.after().reduce((e, x) => merge(e, x ? this.total(x) : { reads: new Set(["*"]), writes: new Set(["*"]) }), noEffects()) : undefined;
      if (next && (shared(rest.writes, new Set([...next.reads, ...next.writes])) ?? shared(rest.reads, next.writes)) !== undefined) plan.review ??= c.node;
      if (c.looks && (steps || parts.some((x) => this.throws(x)))) plan.review ??= c.node;
    }
    return plan;
  }
  /**
   * What may ask for what is on the ctx once the failure is caught: the code after it, up to the handler, or what gives it
   * another name there before (`const kept = [ctx.run.ids]`), anywhere in the functions it is written in. Nor may any of them
   * run something of a package whose code is not known, before it or after. `claims`: what the elements do once, which it may do too.
   */
  private asksCtx(c: Catcher, claims?: Claims): ts.Node | undefined {
    const { started } = this.a;
    const homes = new Set<ts.Node>();
    for (const x of [c.node, ...c.after()]) {
      if (!x) return c.node;
      const code = isFnNode(x) ? x.body! : x;
      if (x !== c.node) {
        const at = started.leavesCtx(code, claims) ? started.keepsCtx(code, claims) : code;
        if (at) return at;
      }
      let home: FnNode | undefined;
      for (let f = isFnNode(x) ? x : fnOf(x); f; f = fnOf(f)) home = f;
      if (!home) return c.node;
      homes.add(home);
    }
    for (const f of homes) {
      const at = started.keepsCtx(f, claims) ?? started.ofPackage(f);
      if (at) return at;
    }
    return undefined;
  }
  /**
   * What an `onSuccess` runs, once the handler ends, that may read a mark of `claims`, `run.started`, but to take it in the same way:
   * by the name of the mark, or by something that is given the whole object it is in and is not followed. (Not a `Map` of what is
   * merged by a key: that is there to be read at the end, and the item says so.)
   */
  private markedAfter(claims: Claims): { by: ts.Node; at: ts.Node } | undefined {
    const { a } = this;
    const { checker } = a;
    const marks = new Map([...claims].flatMap((by) => ((k) => (k ? [[k, by] as const] : []))(markedBy(by))));
    const [first] = marks.values();
    if (!first) return undefined;
    if (a.unseenHook) return { by: first, at: a.unseenHook };
    /** The mark that is in what `e` has, by its type. */
    const inside = (e: ts.Node): ts.Node | undefined => {
      const t = checker.getNonNullableType(checker.getTypeAtLocation(e));
      return [...marks].find(([k]) => (t.isUnion() ? t.types : [t]).some((x) => !!x.getProperty(k)))?.[1];
    };
    /** Whether the object `e` is only looked in by a name, asked for, given a name, or given to functions that are followed. */
    const isFollowed = (e: ts.Expression): boolean => {
      const x = ts.isParenthesizedExpression(e.parent) ? e.parent : e;
      const p = x.parent;
      if (ts.isPropertyAccessExpression(p)) return p.expression === x;
      if (ts.isPrefixUnaryExpression(p) || ts.isIfStatement(p) || ts.isExpressionStatement(p) || (ts.isVariableDeclaration(p) && p.initializer === x)) return true;
      return ts.isCallExpression(p) && p.expression !== x && !!this.callees(skipOuter(p.expression))?.length;
    };
    const isName = (n: ts.Identifier): boolean => !ts.isShorthandPropertyAssignment(n.parent) && (("name" in n.parent && n.parent.name === n) || (ts.isBindingElement(n.parent) && n.parent.propertyName === n));
    const seen = new Set<ts.Node>([...a.hookKinds].flatMap(([f, kind]) => (kind === "action" ? [] : [f])));
    let out: { by: ts.Node; at: ts.Node } | undefined;
    const look = (n: ts.Node): boolean => {
      if (ts.isTypeNode(n)) return false;
      const key = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isBindingElement(n) ? (keyOf(n.propertyName ?? n.name) ?? "") : undefined;
      const by = key === undefined ? undefined : marks.get(key);
      const isPut = by && ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      const claim = by && !isPut && ts.isPropertyAccessExpression(n) ? claimOf(n) : undefined;
      if (by && !isPut && !(claim && claims.has(claim))) out = { by, at: n };
      else if (ts.isBindingElement(n) && n.dotDotDotToken && inside(n.name)) out = { by: inside(n.name)!, at: n };
      else if ((ts.isPropertyAccessExpression(n) || (ts.isIdentifier(n) && !isName(n))) && !isFollowed(n) && inside(n)) out = { by: inside(n)!, at: n };
      return !!out || !!ts.forEachChild(n, (y) => look(y) || undefined);
    };
    for (const f of seen) {
      if (isFnNode(f) ? [...f.parameters, f.body!].some(look) : look(f)) return out;
      for (const g of this.own(f).runs) seen.add(g);
    }
    return undefined;
  }
  private readonly fillings = new Map<ts.VariableDeclaration, Filled | null>();
  /**
   * A list that is filled by steps, which is the same as one that is written in its `Promise.all`: a `const` of a function
   * that starts empty, of which the only uses are a `push` of one value each, and one `await Promise.all(list)` after them.
   * Between the first `push` and that there is nothing else than `if`s, on what is there and is not changed by an element: in
   * Convex the elements before it have made their first step by then, and here all of it, or none. `x`: the list, in the
   * `Promise.all` or in a `push`.
   */
  filledOf(x: ts.Node): Filled | undefined {
    const d = ts.isIdentifier(x) ? this.a.constDecl(x) : undefined;
    if (!d) return undefined;
    let hit = this.fillings.get(d);
    if (hit === undefined) {
      this.fillings.set(d, null);
      this.fillings.set(d, (hit = this.readFilled(d) ?? null));
    }
    return hit ?? undefined;
  }
  /** The list that `x` is pushed to, one that is `filledOf`. */
  filledBy(x: ts.Node): Filled | undefined {
    const call = x.parent;
    const callee = call && ts.isCallExpression(call) && call.arguments[0] === x ? call.expression : undefined;
    return callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "push" ? this.filledOf(callee.expression) : undefined;
  }
  private readonly gathered = new Map<ts.VariableDeclaration, ts.CallExpression | null>();
  /**
   * The `Promise.all` that gets the failure of `x`, given to `list.push(x)` of any list that only that waits for: whatever comes
   * between the two, the failure goes to who waits, or to nobody. (What `x` does beside that is asked of `filledOf` alone, and
   * a function with another list stays async: `StartedCalls.judge`.) The list is a `const` of the function, which is empty at
   * first, and has no other use than a `push` of one value each, in no function or `try` of its own, and one
   * `await Promise.all(list)` or `return Promise.all(list)` after them, in the block of the `const` and with nothing that
   * leaves it on the way.
   */
  private gatheredBy(x: ts.Node): ts.CallExpression | undefined {
    const pushOf = (n: ts.Node): ts.CallExpression | undefined => {
      const p = n.parent;
      const call = p && ts.isPropertyAccessExpression(p) && p.expression === n && p.name.text === "push" ? p.parent : undefined;
      return call && ts.isCallExpression(call) && call.expression === p && call.arguments.length === 1 && !ts.isSpreadElement(call.arguments[0]!) && ts.isExpressionStatement(call.parent) ? call : undefined;
    };
    const on = ts.isCallExpression(x.parent) && x.parent.arguments[0] === x && ts.isPropertyAccessExpression(x.parent.expression) ? x.parent.expression.expression : undefined;
    const d = on && ts.isIdentifier(on) && pushOf(on) ? this.a.constDecl(on) : undefined;
    if (!d) return undefined;
    let hit = this.gathered.get(d);
    if (hit === undefined) {
      const own = d.parent.parent;
      const block = own.parent;
      const init = skipOuter(d.initializer!);
      const refs = this.a.refsOf(d);
      const wait = refs.find((r) => !pushOf(r));
      const all = wait && ts.isCallExpression(wait.parent) && this.a.promiseStatic(wait.parent) === "all" && wait.parent.arguments.length === 1 ? wait.parent : undefined;
      const to = all && outer(all).parent;
      let last: ts.Node | undefined = to && (ts.isAwaitExpression(to) || ts.isReturnStatement(to)) ? to : undefined;
      while (last && last.parent !== block) last = isFnNode(last) || ts.isBlock(last) ? undefined : last.parent;
      const isStep = (r: ts.Node): boolean => {
        if (r.end > last!.pos) return false;
        for (let p = r.parent; p !== block; p = p.parent) if (!p.parent || isFnNode(p) || ts.isTryStatement(p)) return false;
        return true;
      };
      const isOne = !!fnOf(d) && ts.isVariableStatement(own) && ts.isBlock(block) && ts.isArrayLiteralExpression(init) && !init.elements.length && !!last;
      const is = isOne && refs.every((r) => r === wait || (pushOf(r) && isStep(r))) && block.statements.every((s) => s.end <= own.end || s.pos >= last!.pos || !hasLeave(s));
      this.gathered.set(d, (hit = is ? all! : null));
    }
    return hit ?? undefined;
  }
  private readFilled(d: ts.VariableDeclaration): Filled | undefined {
    const init = d.initializer!;
    const own = d.parent.parent;
    const block = own.parent;
    if (!fnOf(d) || !ts.isVariableStatement(own) || !ts.isBlock(block) || !ts.isArrayLiteralExpression(init) || init.elements.length) return undefined;
    const pushes = new Set<ts.Node>();
    const items: ts.Expression[] = [];
    let all: ts.CallExpression | undefined;
    for (const r of [...this.a.refsOf(d)].sort((x, y) => x.pos - y.pos)) {
      const p = r.parent;
      const call = p.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === r && p.name.text === "push" && ts.isCallExpression(call) && call.expression === p && ts.isExpressionStatement(call.parent)) {
        // (`list.push(load(ctx, (await next(ctx))._id))`: what is waited for there comes after the ones before it have started.)
        if (all || call.arguments.length !== 1 || ts.isSpreadElement(call.arguments[0]!) || awaits(call.arguments[0]!)) return undefined;
        pushes.add(call.parent);
        items.push(call.arguments[0]!);
      } else if (!all && ts.isCallExpression(p) && this.a.promiseStatic(p) === "all" && p.arguments.length === 1 && p.arguments[0] === r) all = p;
      else return undefined;
    }
    if (!all || !items.length || !ts.isAwaitExpression(all.parent)) return undefined;
    // `await` comes first in its statement: `return (await Promise.all(list)).map(f);`.
    let x: ts.Node = all.parent;
    for (let p = x.parent; !ts.isStatement(x); x = p, p = p.parent) {
      const isFirst = ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p) || ts.isSatisfiesExpression(p) || ((ts.isPropertyAccessExpression(p) || ts.isCallExpression(p)) && p.expression === x) || (ts.isVariableDeclaration(p) && p.initializer === x);
      if (!isFirst && !(ts.isVariableDeclarationList(p) && p.declarations[0] === x) && !ts.isVariableStatement(p) && !ts.isReturnStatement(p) && !ts.isExpressionStatement(p)) return undefined;
    }
    const last = block.statements.indexOf(x as ts.Statement);
    const first = block.statements.findIndex((s) => isIn([...pushes][0]!, s));
    if (first <= block.statements.indexOf(own) || last <= first) return undefined;
    const isStep = (s: ts.Statement): boolean => {
      if (ts.isBlock(s)) return s.statements.every(isStep);
      if (ts.isIfStatement(s)) return this.isStill(s.expression, items) && isStep(s.thenStatement) && (!s.elseStatement || isStep(s.elseStatement));
      return pushes.has(s);
    };
    return block.statements.slice(first, last).every(isStep) ? { d, all, items } : undefined;
  }
  /** Whether `e` is there, runs nothing and cannot fail, and is the same whichever of `items` has run. */
  private isStill(e: ts.Expression, items: readonly ts.Expression[]): boolean {
    const { started } = this.a;
    return !this.unsafe(e) && !started.unknownIn(e) && !items.some((x) => started.goesBy(e, x));
  }
  /** The elements of an array of Promises made where it is awaited; why they cannot be made to wait for their turn. */
  private thunks(arr: ts.Expression, plan: RunAll): string | undefined {
    const x = skipOuter(arr);
    const elsewhere = `\`${norm(x, 40)}\` is not made there. Make the list inside the \`Promise.all\``;
    if (x !== arr) return elsewhere;
    const filled = this.filledOf(x);
    if (filled) {
      const { type } = filled.d;
      if (type && !ts.isArrayTypeNode(type) && !(ts.isTypeReferenceNode(type) && type.typeName.getText() === "Array" && type.typeArguments?.length === 1)) return `the type \`${norm(type, 40)}\` of \`${norm(x, 40)}\` is not one of a list, written there`;
      plan.filled.add(filled.d);
      return this.startsIn(filled.items, plan, elsewhere);
    }
    if (ts.isConditionalExpression(x)) return this.thunks(x.whenTrue, plan) ?? this.thunks(x.whenFalse, plan);
    if (ts.isArrayLiteralExpression(x)) return this.startsIn(x.elements, plan, elsewhere);
    if (!ts.isCallExpression(x) || !ts.isPropertyAccessExpression(x.expression)) return elsewhere;
    const m = x.expression.name.text;
    const fn = m === "map" ? x.arguments[0] : m === "from" && ts.isIdentifier(x.expression.expression) && x.expression.expression.text === "Array" && this.a.isGlobal(x.expression.expression) ? x.arguments[1] : undefined;
    return fn && x.arguments.length === (m === "map" ? 1 : 2) ? this.thunk(fn, plan) : elsewhere;
  }
  private startsIn(elements: readonly ts.Expression[], plan: RunAll, elsewhere: string): string | undefined {
    for (const e of elements) {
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
  private thunk(fn: ts.Expression, plan: RunAll): string | undefined {
    const x = skipOuter(fn);
    const f = this.a.callbackOf(x);
    if (!f && this.a.handedTo(x)) return `its callback \`${norm(fn, 40)}\` is what its callers hand over. Write it as \`(x) => ${norm(fn, 40)}(x)\``;
    if (!f || x !== fn) return `its callback \`${norm(fn, 40)}\` is not a function the analysis can see`;
    if (isFnNode(x)) {
      if (!ts.isArrowFunction(x) || x.type) return "its callback is a `function`, or says what it returns. Write it as `(x) => { ... }`";
    } else if (paramsOf(f).length > 2 || f.parameters.some((p) => p.dotDotDotToken)) return `its callback \`${norm(fn, 40)}\` takes the list. Write it as \`(x) => ${norm(fn, 40)}(x)\``;
    plan.callbacks.push({ fn: x, params: paramsOf(f).length });
    return undefined;
  }
  /**
   * Whether what `d` has may be changed by the element `x` after its first step: `d` is a variable outside it, or its own parameter,
   * which is an element of the list. `countsOutside` has what is written there by its own name. (One of a function that the element
   * runs is made by it each time.)
   */
  private isChangedLate(d: ts.Node, x: ts.Node): boolean {
    let of: ts.Node = d;
    while (ts.isBindingElement(of)) of = of.parent.parent;
    const isParam = ts.isParameter(of);
    if (isIn(d, x) && !(isParam && of.parent === x)) return false;
    const home = isIn(d, x) ? undefined : fnOf(d);
    if (home && !isIn(x, home)) return false;
    if (isIn(d, x)) return !this.isValueOf(d) && this.isLate(d, x, new Set());
    const refs = this.a.references.of(d);
    const reached = new Set<ts.Node>([x]);
    for (const f of reached) for (const g of this.own(f).runs) reached.add(g);
    // (Another name of it, or a function that has it by its own: that is changed at some time.)
    return !refs.some((r) => isIn(r, x) && !this.isValueOf(outer(r))) || refs.some((r) => !isIn(r, x) && [...reached].some((f) => isIn(r, f))) || this.isLate(d, x, new Set());
  }
  private isValueOf(n: ts.Node): boolean {
    return this.isPrimitive(n as ts.Expression);
  }
  /** Whether a use of `d` in `x` (an element, or a function that has it as a parameter) is not known to be done with before the first step of it. */
  private isLate(d: ts.Node, x: ts.Node, asked: Set<ts.Node>): boolean {
    if (asked.has(d)) return true; // (one that calls itself)
    asked.add(d);
    const out = this.a.references.of(d).some((r) => isIn(r, x) && !this.isDoneFirst(r, x, asked));
    asked.delete(d);
    return out;
  }
  /**
   * Whether what `r` is used for is done when `x` comes to its first step, and leaves no other name of it: `sum.n += 1`,
   * `sum.seen.add(id)`, a read of a text, or a call of functions that do no more with their parameter.
   */
  private isDoneFirst(r: ts.Identifier, x: ts.Node, asked: Set<ts.Node>): boolean {
    const first = this.firstStep(x);
    if (fnOf(r) !== (isFnNode(x) ? x : fnOf(x)) || r.end > first) return false;
    let e = outer(r);
    while ((ts.isPropertyAccessExpression(e.parent) || ts.isElementAccessExpression(e.parent)) && e.parent.expression === e) e = outer(e.parent);
    if (writeOf(e) !== undefined || ts.isDeleteExpression(e.parent)) return this.madeBy(r) <= first;
    if (this.isPrimitive(e)) return true;
    const call = e.parent;
    if (!ts.isCallExpression(call) || call.end > first) return false;
    // (What it gives may be the same object: `const mine = same(sum)`.)
    const at = outer(call);
    const isLeft = at === x || ts.isExpressionStatement(at.parent) || ts.isReturnStatement(at.parent) || (isFnNode(x) && x.body === at) || this.isPrimitive(call);
    if (!isLeft) return false;
    if (call.expression === e) {
      const by = this.a.checker.getResolvedSignature(call)?.declaration;
      return ts.isPropertyAccessExpression(e) && !!by && this.a.program.isSourceFileDefaultLibrary(by.getSourceFile()) && call.arguments.every((y) => !ts.isSpreadElement(y) && !this.a.checker.getTypeAtLocation(y).getCallSignatures().length);
    }
    const i = call.arguments.indexOf(e as ts.Expression);
    const fns = i < 0 || call.arguments.slice(0, i).some(ts.isSpreadElement) ? undefined : this.callees(skipOuter(call.expression));
    return !!fns?.length && fns.every((f) => {
      const p = paramsOf(f)[i];
      return !!f.body && !(f as ts.FunctionDeclaration).asteriskToken && !usesArguments(f) && !!p && ts.isIdentifier(p.name) && !p.dotDotDotToken && !this.a.reassigned(p) && !this.isLate(p, f, asked);
    });
  }
  /**
   * Where the change that `r` is part of is made: at the end of the assignment or of the call, which may wait for what it is given
   * (`sum.n += await size(ctx)`, `ids.push(await ctx.db.insert("audit", row))`).
   */
  private madeBy(r: ts.Expression): number {
    for (let n: ts.Node = r.parent; !isFnNode(n) && !ts.isBlock(n) && !ts.isSourceFile(n); n = n.parent) {
      if (ts.isCallExpression(n) || ts.isDeleteExpression(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)) return n.end;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return n.end;
      if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) return n.end;
    }
    return Infinity;
  }
  /** Where `x` first waits; for one that waits in a loop, where that begins: what is before the `await` there comes after it the next time. */
  private firstStep(x: ts.Node): number {
    let first = Infinity;
    if (!isFnNode(x)) return first;
    forEachDirect(x, (n) => {
      if (!ts.isAwaitExpression(n) && !(ts.isForOfStatement(n) && n.awaitModifier)) return;
      let at: ts.Node = n;
      for (let y = n as ts.Node; y !== x; y = y.parent) if (ts.isIterationStatement(y, false)) at = y;
      first = Math.min(first, at.getStart());
    });
    return first;
  }
  /** What an element changes in a variable outside it, past its first step (or may change, handed to a function). */
  private countsOutside(x: ts.Node): ts.Node | undefined {
    const first = this.firstStep(x);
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
          if (local && this.changes(n, d) && !(f === x && isFnNode(x) && this.madeBy(n) <= first)) hit = outer(n).parent;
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
  /**
   * The `throw` that `n` comes to before there is a Promise, by what is written: one of a function that is not `async`, there or
   * in another such that it runs (`runsAtOnce`), or what is there to fail in the language (`isRisky`). (`early` has what may fail in any other way
   * too: with Convex's own types that is most code, `row.title.trim()` among it. So this is a list of what may fail, and what it lacks is in the guide.)
   */
  throwsAtOnce(n: ts.Node, seen = new Set<ts.Node>()): ts.Node | undefined {
    let at: ts.Node | undefined;
    const visit = (x: ts.Node, isCaught: boolean): void => {
      if (at || isFnNode(x) || ts.isClassLike(x)) return;
      if (ts.isThrowStatement(x) && !isCaught) return void (at = x);
      if (ts.isTryStatement(x)) {
        visit(x.tryBlock, isCaught || !!x.catchClause);
        for (const y of [x.catchClause, x.finallyBlock]) if (y) visit(y, isCaught);
        return;
      }
      if (!isCaught) {
        // (One that is not found may throw.)
        // (`super(text)` is of the class above, that `runsAtOnce` goes through where it is the app's.)
        if ((ts.isCallExpression(x) && x.expression.kind !== ts.SyntaxKind.SuperKeyword && !this.callees(x.expression) && this.isUnseen(x)) || this.isRisky(x)) return void (at = x);
        for (const f of this.runsAtOnce(x)) {
          if (at || seen.has(f)) continue;
          seen.add(f);
          at = this.throwsAtOnce(f, seen);
        }
      }
      ts.forEachChild(x, (y) => visit(y, isCaught));
    };
    visit(n, false);
    return at;
  }
  /**
   * The code that `x` runs and is over with, of functions that are not `async`: of the one that is called, of those that a method of the language is
   * given (`ids.map(need)`), of a getter, of what makes an object of a class, and of a generator that is gone through there.
   */
  private runsAtOnce(x: ts.Node): ts.Node[] {
    const { a } = this;
    const isRun = (f: ts.Node | undefined): f is FnNode => !!f && isFnNode(f) && !!f.body && !isAsync(f);
    if (ts.isPropertyAccessExpression(x)) return (a.symbolOf(x.name)?.declarations ?? []).flatMap((d) => (ts.isGetAccessor(d) && d.body && writeOf(x) === undefined ? [d.body] : []));
    if (!ts.isCallExpression(x) && !ts.isNewExpression(x)) return [];
    const out: ts.Node[] = [];
    if (ts.isNewExpression(x)) {
      const seen = new Set<ts.Node>();
      for (let c = ts.isIdentifier(skipOuter(x.expression)) ? a.declOf(skipOuter(x.expression)) : undefined; c && ts.isClassLike(c) && !seen.has(c); ) {
        seen.add(c);
        for (const m of c.members) {
          if (ts.isConstructorDeclaration(m) && m.body) out.push(m.body);
          else if (ts.isPropertyDeclaration(m) && m.initializer && !m.modifiers?.some((q) => q.kind === ts.SyntaxKind.StaticKeyword)) out.push(m.initializer);
        }
        const base: ts.ExpressionWithTypeArguments | undefined = c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
        c = base && ts.isIdentifier(base.expression) ? a.declOf(base.expression) : undefined;
      }
    } else {
      const p = outer(x).parent;
      const isGone = ts.isSpreadElement(p) || (ts.isForOfStatement(p) && p.expression === outer(x)) || (ts.isCallExpression(p) || ts.isNewExpression(p) ? p.expression !== outer(x) : ts.isPropertyAccessExpression(p));
      for (const f of this.callees(x.expression) ?? []) if (isRun(f) && (!(f as ts.FunctionDeclaration).asteriskToken || isGone)) out.push(f.body!);
    }
    const by = a.checker.getResolvedSignature(x)?.declaration;
    if (by && a.program.isSourceFileDefaultLibrary(by.getSourceFile()) && !isSettle(x))
      for (const e of x.arguments ?? []) for (const f of (ts.isSpreadElement(e) ? undefined : a.eachFns(e)) ?? []) if (isRun(f) && !(f as ts.FunctionDeclaration).asteriskToken) out.push(f.body!);
    return out;
  }
  /**
   * What fails by itself where the app says that it may: a member of what a `!` or a cast says is there and its type does not (`row!._id`,
   * `rows[0]!._id`, `(row as Row)._id`, `const it = row!; it._id`), of a place of a list by its number (`rows[0]._id`, `const [first] = rows`), and `JSON.parse(text)`, `BigInt(text)`, `new URL(text)`, `decodeURIComponent(text)`.
   */
  private isRisky(x: ts.Node): boolean {
    const { a } = this;
    if (ts.isCallExpression(x) || ts.isNewExpression(x)) {
      const name = skipOuter(x.expression).getText().replace(/^globalThis\./, "");
      const [text] = x.arguments ?? [];
      const isMade = !text || ts.isStringLiteralLike(skipOuter(text)) || ts.isNumericLiteral(skipOuter(text)) || (name === "JSON.parse" && /^JSON\.stringify\(/.test(skipOuter(text).getText()));
      const by = /^(JSON\.parse|BigInt|URL|RegExp|atob|decodeURI|decodeURIComponent)$/.test(name) && !isMade ? a.checker.getResolvedSignature(x)?.declaration : undefined;
      if (by && !a.inProject(by)) return true;
      // (`go!()`, `Object.keys(row!)`; `idOf(row!)`, where that reads `row._id` and does not ask.)
      if (this.isSaidToBe(x.expression) || (/^Object\.(keys|values|entries)$/.test(name) && !!text && this.isSaidToBe(text))) return true;
      return (
        ts.isCallExpression(x) &&
        (this.callees(x.expression) ?? []).some((f) => !isAsync(f) && x.arguments.some((e, i) => {
          // (After a spread, any parameter from there on may have it.)
          const spread = x.arguments.slice(0, i).findIndex(ts.isSpreadElement);
          const isRead = (d: ts.ParameterDeclaration): boolean => ts.isIdentifier(d.name) && !a.refsOf(d).some((r) => testOf(r)) && a.refsOf(d).some((r) => isMemberOf(outer(r)));
          return this.isSaidToBe(e) && (spread < 0 ? paramsOf(f).slice(i, i + 1) : paramsOf(f).slice(spread)).some(isRead);
        }))
      );
    }
    if (!(ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) || x.questionDotToken) return false;
    return this.isSaidToBe(x.expression);
  }
  /** Whether only the app says that `e` is there: `row!`, `row as Row` of a `Row | null`, `rows[0]`, and a name of one. */
  private isSaidToBe(of: ts.Expression): boolean {
    const { a } = this;
    /** A list that may be empty for all that the app asks: `rows.length` is nowhere. */
    const isList = (e: ts.Expression) => {
      const d = a.checker.isArrayType(a.checker.getTypeAtLocation(e)) ? a.declOf(skipOuter(e)) : undefined;
      const isAsked = d && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) && a.refsOf(d).some((r) => ts.isPropertyAccessExpression(outer(r).parent) && (outer(r).parent as ts.PropertyAccessExpression).name.text === "length");
      return a.checker.isArrayType(a.checker.getTypeAtLocation(e)) && !isAsked;
    };
    const isSaid = (e: ts.Expression, depth = 0): boolean => {
      let y = e;
      while (ts.isParenthesizedExpression(y)) y = y.expression;
      if (ts.isNonNullExpression(y) || ts.isAsExpression(y) || ts.isTypeAssertionExpression(y)) {
        const t = a.checker.getTypeAtLocation(y.expression);
        const isLeftOut = a.checker.getNonNullableType(t) !== t && a.checker.getNonNullableType(a.checker.getTypeAtLocation(y)) === a.checker.getTypeAtLocation(y);
        return isLeftOut || (ts.isNonNullExpression(y) && ts.isElementAccessExpression(skipOuter(y.expression))) || isSaid(y.expression, depth);
      }
      // (`rows[0]._id`: a list may be shorter. Of `rows[i]` that is not asked.)
      if (ts.isElementAccessExpression(y)) return ts.isNumericLiteral(skipOuter(y.argumentExpression)) && isList(y.expression);
      if (!ts.isIdentifier(y) || depth > 4) return false;
      const d = a.declOf(y);
      // (`if (!first) return null;`)
      if (d && (ts.isVariableDeclaration(d) || ts.isBindingElement(d)) && a.refsOf(d).some((r) => testOf(r))) return false;
      if (d && ts.isBindingElement(d) && ts.isArrayBindingPattern(d.parent) && !d.initializer && !d.dotDotDotToken) return ts.isVariableDeclaration(d.parent.parent) && !!d.parent.parent.initializer && isList(d.parent.parent.initializer);
      // (`let it: Row; it = row!;`)
      const later = d && ts.isVariableDeclaration(d) ? a.refsOf(d).flatMap((r) => ((p) => (ts.isBinaryExpression(p) && p.left === outer(r) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken ? [p.right] : []))(outer(r).parent)) : [];
      return [a.constInit(y) ?? (d && ts.isVariableDeclaration(d) ? d.initializer : undefined), ...later].some((e) => !!e && isSaid(e, depth + 1));
    };
    return isSaid(of);
  }
  /**
   * What of an element may throw, or do something else, as it is made, before there is a Promise. An `async` function does
   * not; any other only answers with one (`return ctx.db.patch(id, { n })`), made of names, literals and reads that cannot fail.
   */
  early(n: ts.Node, depth = 0): ts.Node | undefined {
    const to = (y: ts.Node): ts.Node | undefined => this.early(y, depth + 1);
    const first = (xs: readonly ts.Node[], is: (y: ts.Node) => ts.Node | undefined): ts.Node | undefined => {
      for (const y of xs) {
        const at = is(y);
        if (at) return at;
      }
      return undefined;
    };
    const plain = (y: ts.Node): ts.Node | undefined => this.unsafe(y);
    if (depth > 8) return n;
    if (isFnNode(n)) {
      if (isAsync(n) && !(n as ts.FunctionDeclaration).asteriskToken) return undefined;
      const p = n.parameters.find((q) => !ts.isIdentifier(q.name) || q.initializer);
      if (p || !n.body) return p ?? n;
      if (!ts.isBlock(n.body)) return to(n.body);
      const caches = this.a.caches;
      /** `cache.get(id)`, `cache.set(id, load(ctx, id))`, `run.first ??= load(ctx)`: only what they are given may fail. */
      const quiet = (e: ts.Expression): ts.Node | undefined => {
        const x = skipOuter(e);
        if (ts.isBinaryExpression(x) && caches.storedBy(x, x.right)) return plain(x.left) ?? to(x.right);
        if (ts.isCallExpression(x) && (caches.usedBy(x) || caches.readBy(x)) && ts.isPropertyAccessExpression(skipOuter(x.expression))) return plain((skipOuter(x.expression) as ts.PropertyAccessExpression).expression) ?? first(x.arguments, (y) => (caches.storedBy(x, y) ? to(y) : plain(y)));
        return ts.isCallExpression(x) ? to(x) : plain(x);
      };
      const step = (y: ts.Statement): ts.Node | undefined => {
        if (ts.isVariableStatement(y) && y.declarationList.declarations.every((d) => ts.isIdentifier(d.name) && d.initializer)) return first(y.declarationList.declarations.map((d) => d.initializer!), (z) => quiet(z as ts.Expression));
        if (ts.isExpressionStatement(y) && caches.usedBy(skipOuter(y.expression))) return quiet(y.expression);
        // (`if (hit) return hit;`)
        const then = ts.isIfStatement(y) && !y.elseStatement ? y.thenStatement : undefined;
        const back = then && ts.isBlock(then) ? (then.statements.length === 1 ? then.statements[0] : undefined) : then;
        if (ts.isIfStatement(y) && !y.elseStatement && this.a.total.ends(y) && this.isOfCache(y)) return undefined;
        return back && ts.isReturnStatement(back) && back.expression ? (quiet((y as ts.IfStatement).expression) ?? to(back.expression)) : y;
      };
      /** What each way through it ends in: a `return`, one side of an `if` and the other, each case of a `switch`. */
      const ends = (ys: readonly ts.Statement[], at: ts.Node): ts.Node | undefined => {
        const last = ys[ys.length - 1];
        if (!last) return at;
        const of = (y: ts.Statement): ts.Node | undefined => (ts.isBlock(y) ? ends(y.statements, y) : ends([y], y));
        const before = first(ys.slice(0, -1), (y) => step(y as ts.Statement));
        if (before) return before;
        if (ts.isReturnStatement(last)) return last.expression ? to(last.expression) : last;
        if (ts.isBlock(last)) return of(last);
        if (ts.isIfStatement(last)) return last.elseStatement ? (quiet(last.expression) ?? of(last.thenStatement) ?? of(last.elseStatement)) : last;
        if (!ts.isSwitchStatement(last)) return last;
        const { clauses } = last.caseBlock;
        // (One with nothing in it goes on to the next, and the last of them has something.)
        return plain(last.expression) ?? first(clauses, (c) => (ts.isCaseClause(c as ts.CaseClause) ? plain((c as ts.CaseClause).expression) : undefined)) ?? first(clauses, (c) => ((c as ts.CaseClause).statements.length || c === clauses[clauses.length - 1] ? ends((c as ts.CaseClause).statements, c) : undefined));
      };
      return ends(n.body.statements, n);
    }
    const x = skipOuter(n as ts.Expression);
    if (ts.isConditionalExpression(x)) return plain(x.condition) ?? to(x.whenTrue) ?? to(x.whenFalse);
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return plain(x.left) ?? to(x.right);
    if (!ts.isCallExpression(x)) return plain(x);
    const callee = skipOuter(x.expression);
    if (isSettle(x)) return to((callee as ts.PropertyAccessExpression).expression) ?? first(x.arguments, plain);
    if (this.a.promiseStatic(x) === "all" && x.arguments.length === 1) {
      const list = skipOuter(x.arguments[0]!);
      if (ts.isArrayLiteralExpression(list)) return first(list.elements, (y) => (ts.isSpreadElement(y) ? y : to(y)));
      const each = ts.isCallExpression(list) && ts.isPropertyAccessExpression(list.expression) && list.expression.name.text === "map" ? this.a.eachFns(list.arguments[0]!) : undefined;
      return each ? (plain((list as ts.CallExpression & { expression: ts.PropertyAccessExpression }).expression.expression) ?? first(each, to)) : list;
    }
    if (["resolve", "reject"].includes(this.a.promiseStatic(x) ?? "")) return first(x.arguments, plain);
    if (this.a.isSyncCtxCall(x) || this.a.isQueryTerminal(x) || this.a.components.turnCtx(x)) {
      for (let y: ts.Expression | undefined = x; y && ts.isCallExpression(y); ) {
        const at = first(y.arguments, (z) => (isFnNode(z) ? this.asksOf(z) : plain(z)));
        if (at) return at;
        const of = skipOuter(y.expression);
        y = ts.isPropertyAccessExpression(of) ? skipOuter(of.expression) : undefined;
      }
      return undefined;
    }
    const fns = this.callees(callee);
    return fns?.length ? (first(x.arguments, plain) ?? first(fns, to)) : x;
  }
  /**
   * `if (!all) { all = new Map(); memos.set(ctx.db, all); }`: names of the function, a ctx, and what is asked or put in a cache whose
   * every use is known. Nothing else: the loads of the elements before it have ended by then, which in Convex had only started, so
   * what they change must not be read there, and they must not miss what is put there.
   */
  private isOfCache(n: ts.Node): boolean {
    if (ts.isCallExpression(n)) return !!this.a.caches.usedBy(n) && n.arguments.every((y) => this.isOfCache(y));
    if (ts.isPropertyAccessExpression(n)) return !!this.a.ctxPath(n);
    const d = ts.isIdentifier(n) ? this.a.declOf(n) : undefined;
    if (d && this.a.inProject(d) && fnOf(d) !== fnOf(n)) return false;
    return !ts.forEachChild(n, (y) => (ts.isTypeNode(y) ? false : !this.isOfCache(y)));
  }
  /** `(q) => q.eq("ownerId", id)`: what in it may throw. */
  private asksOf(f: FnNode): ts.Node | undefined {
    let e = f.body && !ts.isBlock(f.body) ? skipOuter(f.body) : undefined;
    while (e && ts.isCallExpression(e)) {
      const at = e.arguments.map((y) => this.unsafe(y)).find((y) => y);
      const of = skipOuter(e.expression);
      if (at || !ts.isPropertyAccessExpression(of)) return at ?? e;
      e = skipOuter(of.expression);
    }
    return e && ts.isIdentifier(e) && this.a.declOf(e) === f.parameters[0] ? undefined : (e ?? f);
  }
  /**
   * What of an expression may throw or run code: anything but names, literals, and members of what is there by its type.
   */
  private unsafe(n: ts.Node): ts.Node | undefined {
    const x = ts.isExpression(n) ? skipOuter(n) : n;
    const to = (y: ts.Node): ts.Node | undefined => this.unsafe(y);
    const parts = (ys: readonly ts.Node[]): ts.Node | undefined => ys.map(to).find((y) => y);
    if (ts.isIdentifier(x) || ts.isLiteralExpression(x) || x.kind === ts.SyntaxKind.ThisKeyword || x.kind === ts.SyntaxKind.NullKeyword || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword || ts.isOmittedExpression(x) || isFnNode(x)) return undefined;
    if (ts.isPropertyAccessExpression(x)) return to(x.expression) ?? (!this.a.references.isGetter(x) && (x.questionDotToken || this.isThere(x.expression)) ? undefined : x);
    if (ts.isElementAccessExpression(x)) return to(x.expression) ?? to(x.argumentExpression) ?? (!this.a.references.isGetter(x) && (x.questionDotToken || this.isThere(x.expression)) ? undefined : x);
    if (ts.isObjectLiteralExpression(x)) return parts(x.properties);
    if (ts.isPropertyAssignment(x)) return (ts.isComputedPropertyName(x.name) ? to(x.name.expression) : undefined) ?? to(x.initializer);
    if (ts.isShorthandPropertyAssignment(x)) return undefined;
    if (ts.isSpreadAssignment(x)) return to(x.expression) ?? (this.a.checker.getTypeAtLocation(x.expression).getProperties().some((p) => p.flags & ts.SymbolFlags.Accessor) ? x : undefined);
    if (ts.isSpreadElement(x)) return to(x.expression) ?? (this.a.checker.isArrayType(this.a.checker.getTypeAtLocation(x.expression)) ? undefined : x);
    if (ts.isArrayLiteralExpression(x)) return parts(x.elements);
    if (ts.isConditionalExpression(x)) return parts([x.condition, x.whenTrue, x.whenFalse]);
    if (ts.isTemplateExpression(x)) return parts(x.templateSpans.map((y) => y.expression)) ?? x.templateSpans.map((y) => y.expression).find((y) => !this.isPrimitive(y));
    if (ts.isTypeOfExpression(x)) return to(x.expression);
    if (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken) return to(x.operand);
    if (ts.isBinaryExpression(x) && (LOGICAL.has(x.operatorToken.kind) || SAME.has(x.operatorToken.kind) || (CALCULATES.has(x.operatorToken.kind) && this.isPrimitive(x.left) && this.isPrimitive(x.right)))) return parts([x.left, x.right]);
    if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.InKeyword && ts.isStringLiteralLike(x.left)) return this.isOfLiterals(x.right) ? undefined : x;
    if (ts.isCallExpression(x) && !x.arguments.length && x.expression.getText() === "Date.now") return undefined;
    // (`kinds.has("loan")` of a `Set` or a `Map`, in an app where nothing else has a `has`.)
    const callee = ts.isCallExpression(x) ? x.expression : undefined;
    if (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "has" && this.isThere(callee.expression) && this.a.total.isOfSets(x as ts.CallExpression)) return parts([callee.expression, ...(x as ts.CallExpression).arguments]);
    if (ts.isCallExpression(x) && this.calculates(x)) return parts(x.arguments);
    return x;
  }
  /** `kind` of `KINDS.map((kind) => ...)`, of a `const KINDS = [{ label: "Novel" }, ...] as const`: an object, and one that is written there. */
  private isOfLiterals(e: ts.Expression): boolean {
    const { a } = this;
    const p = ts.isIdentifier(e) ? a.declOf(e) : undefined;
    if (!p || !ts.isParameter(p) || !ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken || a.reassigned(p) || !isFnNode(p.parent) || p.parent.parameters[0] !== p) return false;
    const f = outer(p.parent as ts.Expression);
    const callee = ts.isCallExpression(f.parent) && f.parent.arguments[0] === f ? f.parent.expression : undefined;
    if (!callee || !ts.isPropertyAccessExpression(callee) || callee.name.text !== "map" || !ts.isIdentifier(callee.expression)) return false;
    const t = a.checker.getTypeAtLocation(callee.expression);
    // (Nothing is put in it later: a list that is not `readonly` may be given another.)
    if (a.checker.isTupleType(t) ? !((t as ts.TypeReference).target as ts.TupleType).readonly : t.getSymbol()?.name !== "ReadonlyArray") return false;
    const said = (y: ts.Expression | undefined): ts.Expression | undefined => (y && (ts.isParenthesizedExpression(y) || ts.isSatisfiesExpression(y) || (ts.isAsExpression(y) && ts.isConstTypeReference(y.type))) ? said(y.expression) : y);
    const list = said(a.constInit(callee.expression));
    return !!list && ts.isArrayLiteralExpression(list) && list.elements.every((y) => ts.isObjectLiteralExpression(said(y)!));
  }
  /** `keyOf(loan.title)`: a call of functions of the app that only calculate and cannot fail, given texts and numbers. */
  private calculates(x: ts.CallExpression): boolean {
    const { checker, total } = this.a;
    const fns = x.questionDotToken ? undefined : this.callees(skipOuter(x.expression));
    const isGiven = (y: ts.Expression, i: number, f: FnNode): boolean => {
      const p = f.parameters[i];
      const e = ts.isParenthesizedExpression(y) ? y.expression : y;
      return !ts.isSpreadElement(e) && this.isPrimitive(e) && this.isAsSaid(e) && (!p || checker.isTypeAssignableTo(checker.getTypeAtLocation(e), checker.getTypeAtLocation(p)));
    };
    return !!fns?.length && fns.every((f) => !isAsync(f) && f.parameters.every((p, i) => i < x.arguments.length || !!p.questionToken || !!p.initializer) && total.isPlainly(f) && x.arguments.every((y, i) => isGiven(y, i, f)));
  }
  /**
   * Whether `e` is what its type says, as far as can be seen: from where it comes, nothing on the way is `any` or is only claimed
   * (`JSON.parse(text) as Loan[]`, `x!`, `xs[0]`, `counts[key]`). What a handler, a query or a package gives is as its type says.
   */
  private isAsSaid(e: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const { a } = this;
    const { checker } = a;
    const to = (y: ts.Expression): boolean => this.isAsSaid(y, seen);
    if (ts.isParenthesizedExpression(e) || ts.isSatisfiesExpression(e) || (ts.isAsExpression(e) && ts.isConstTypeReference(e.type))) return to(e.expression);
    if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e) || ts.isTemplateExpression(e) || ts.isTypeOfExpression(e) || ts.isPrefixUnaryExpression(e) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind)) return true;
    if (checker.getTypeAtLocation(e).flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
    if (a.ctxPath(e)) return true;
    if (ts.isAwaitExpression(e) || ts.isSpreadElement(e)) return to(e.expression);
    if (ts.isConditionalExpression(e)) return to(e.whenTrue) && to(e.whenFalse);
    if (ts.isBinaryExpression(e)) return to(e.left) && to(e.right);
    if (ts.isArrayLiteralExpression(e)) return e.elements.every(to);
    if (ts.isObjectLiteralExpression(e)) return e.properties.every((p) => (ts.isPropertyAssignment(p) ? isFnNode(skipOuter(p.initializer)) || to(p.initializer) : ts.isShorthandPropertyAssignment(p) ? this.isNameAsSaid(checker.getShorthandAssignmentValueSymbol(p)?.valueDeclaration, seen) : ts.isSpreadAssignment(p) ? to(p.expression) : ts.isMethodDeclaration(p)));
    // (`counts.loan` of a `Record<string, string>` may not be there.)
    if (ts.isPropertyAccessExpression(e)) return ((t) => (t.isUnion() ? t.types : [t]))(checker.getNonNullableType(checker.getTypeAtLocation(e.expression))).every((t) => !!checker.getPropertyOfType(checker.getApparentType(t), e.name.text)) && to(e.expression);
    if (ts.isIdentifier(e)) return this.isNameAsSaid(a.declOf(e), seen);
    if (!ts.isCallExpression(e)) return false;
    const fns = this.callees(skipOuter(e.expression));
    if (fns?.length) return fns.every((f) => seen.has(f) || (seen.add(f), a.returnsOf(f).every((r) => !r || to(r))));
    const callee = skipOuter(e.expression);
    const d = a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
    const isRead = a.isQueryTerminal(e) || a.isSyncCtxCall(e);
    if (!d || a.inProject(d)) return isRead;
    // (`xs.map((x) => ({ title: x.title }))`: what the callback gives, and what it is made of.)
    return (!ts.isPropertyAccessExpression(callee) || isRead || to(callee.expression)) && e.arguments.every((y) => { const f = a.callbackOf(y) ?? (isFnNode(skipOuter(y)) ? (skipOuter(y) as FnNode) : undefined); return f ? a.returnsOf(f).every((r) => !r || to(r)) : to(y); });
  }
  /** The same of what has a name: a `const` and what is put in it, the elements of a list, what a function is given at each call. */
  private isNameAsSaid(d: ts.Node | undefined, seen: Set<ts.Node>): boolean {
    const { a } = this;
    if (!d || seen.has(d)) return !!d;
    seen.add(d);
    const to = (y: ts.Expression | undefined): boolean => !!y && this.isAsSaid(y, seen);
    if (!a.inProject(d)) return true;
    if (ts.isBindingElement(d)) {
      if (ts.isArrayBindingPattern(d.parent) || (d.initializer && !to(d.initializer)) || a.reassigned(d)) return false;
      return this.isNameAsSaid(d.parent.parent, seen);
    }
    if (ts.isVariableDeclaration(d)) {
      if (ts.isForOfStatement(d.parent.parent)) return to(d.parent.parent.expression);
      if (d.exclamationToken || !d.initializer || (ts.isIdentifier(d.name) && a.reassigned(d))) return false;
      // (`list.push(x as Loan)`, `loan.title = x`.)
      const isPut = (x: ts.Node): boolean => {
        const p = x.parent;
        if (ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p)) return isPut(p);
        if (ts.isPropertyAccessExpression(p) && p.expression === x) return isPut(p) && (!ts.isCallExpression(p.parent) || p.parent.expression !== p || !/^(push|unshift|splice|fill)$/.test(p.name.text) || p.parent.arguments.every(to));
        if (ts.isElementAccessExpression(p) && p.expression === x) return isPut(p);
        return !ts.isBinaryExpression(p) || p.left !== x || p.operatorToken.kind !== ts.SyntaxKind.EqualsToken || to(p.right);
      };
      return to(d.initializer) && (!ts.isIdentifier(d.name) || a.references.of(d).every(isPut));
    }
    if (!ts.isParameter(d) || !isFnNode(d.parent) || d.dotDotDotToken || (d.initializer && !to(d.initializer)) || (ts.isIdentifier(d.name) && a.reassigned(d))) return false;
    const f = d.parent;
    const i = f.parameters.indexOf(d);
    if (a.candidates.get(f)?.role === "handler") return true;
    // (`xs.map((x) => ...)`: an element, and its place.)
    const at = ts.isExpression(f) ? outer(f).parent : undefined;
    if (at && ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression) && at.arguments[0] && skipOuter(at.arguments[0]) === f && !this.callees(at.expression)) return /^(map|flatMap|forEach|filter|some|every|find)$/.test(at.expression.name.text) && (i === 1 || to(at.expression.expression));
    const name = a.declName(f);
    const uses = name && ts.isIdentifier(name) ? a.references.of(name.parent as ts.Declaration) : undefined;
    return !!uses?.length && uses.every((u) => ts.isImportSpecifier(u.parent) || ts.isExportSpecifier(u.parent) || (ts.isCallExpression(u.parent) && u.parent.expression === u && !u.parent.arguments.slice(0, i + 1).some(ts.isSpreadElement) && (i < u.parent.arguments.length ? to(u.parent.arguments[i]) : !!d.questionToken || !!d.initializer)));
  }
  /** Whether `e` is there to have a member read, by its type, and none that it only claims (`x!`, `x as T`, `xs[i]`). */
  private isThere(e: ts.Expression): boolean {
    if (this.a.ctxPath(e)) return true;
    const x = ts.isParenthesizedExpression(e) ? e.expression : e;
    if (!ts.isIdentifier(x) && !ts.isPropertyAccessExpression(x)) return false;
    const t = this.a.checker.getTypeAtLocation(x);
    const isKnown = (t.isUnion() ? t.types : [t]).every((p) => !(p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Instantiable)));
    if (isKnown || !(t.flags & ts.TypeFlags.Any) || !ts.isIdentifier(x)) return isKnown;
    // (`rows.map((row) => ...)` over what a query gave, where Convex's types do not resolve.)
    const p = this.a.declOf(x);
    const call = p && ts.isParameter(p) && isFnNode(p.parent) ? outer(p.parent as ts.Expression).parent : undefined;
    const of = call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "map" && paramsOf(p!.parent as FnNode)[0] === p ? skipOuter(call.expression.expression) : undefined;
    const init = of && ts.isIdentifier(of) ? this.a.constDecl(of)?.initializer : of;
    const got = init && (ts.isAwaitExpression(skipOuter(init)) ? (skipOuter(init) as ts.AwaitExpression).expression : init);
    const rows = got && skipOuter(got);
    return !!rows && ts.isCallExpression(rows) && this.a.isQueryTerminal(rows) && /\.(collect|take)$/.test(rows.expression.getText());
  }
  /**
   * Whether to have the value of `e` runs no code and cannot fail, by what is written there and by no type: literals, names
   * that hold something by `at` (`isSet`), and objects and lists that are written out of these. In a text (`${x}`, `"a" + x`)
   * only what is a text, a number or a boolean where it is made. `more`: what else is accepted, a member that a test has found.
   */
  isPlain(e: ts.Expression, at: ts.Node, more: (x: ts.Expression) => boolean = () => false): boolean {
    const x = skipOuter(e);
    const to = (y: ts.Expression): boolean => this.isPlain(y, at, more);
    if (isValueLiteral(x) || isNull(x) || isUndefined(x)) return true;
    if (ts.isIdentifier(x)) return this.isSet(x, at);
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => !(p.name && keyOf(p.name) === "then") && (ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) ? to(p.initializer) : ts.isShorthandPropertyAssignment(p) && this.isSet(p.name, at)));
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => !ts.isSpreadElement(y) && to(y));
    return this.isText(x, at) || more(x);
  }
  /** A text, a number or a boolean that is written out: a literal, a template or a sum of these, or a constant that is made as one, with no type said. */
  isText(e: ts.Expression, at: ts.Node, depth = 0): boolean {
    const x = ts.isParenthesizedExpression(e) ? e.expression : e;
    const to = (y: ts.Expression): boolean => depth < 8 && this.isText(y, at, depth + 1);
    if (x !== e) return to(x);
    if (isValueLiteral(x)) return true;
    if (ts.isTemplateExpression(x)) return x.templateSpans.every((y) => to(y.expression));
    if (ts.isBinaryExpression(x)) return CALCULATES.has(x.operatorToken.kind) && to(x.left) && to(x.right);
    const d = ts.isIdentifier(x) && this.isSet(x, at) ? this.a.declOf(x) : undefined;
    return !!d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && !d.type && !!d.initializer && !this.a.reassigned(d) && to(d.initializer);
  }
  /**
   * Whether a name can be read at `at`: a parameter, or a variable that is declared before it, in a function that has it
   * around: not one that is called by its name from above the variable, or a \`case\` that another one may jump over.
   */
  private isSet(x: ts.Identifier, at: ts.Node): boolean {
    const d = this.a.declOf(x);
    let v: ts.Node | undefined = d;
    while (v && ts.isBindingElement(v)) v = v.parent.parent;
    if (!d || !v) return false;
    if (ts.isParameter(v)) return isIn(at, v.parent) && !isIn(at, v);
    if (!ts.isVariableDeclaration(v) || !ts.isVariableDeclarationList(v.parent) || ts.isCaseOrDefaultClause(v.parent.parent.parent)) return !!v && ts.isVariableDeclaration(v) && ts.isCatchClause(v.parent);
    if (ts.getCombinedModifierFlags(v) & ts.ModifierFlags.Ambient || v.getSourceFile().isDeclarationFile) return false; // (`declare const x`: it may not be there.)
    if (v.getSourceFile() !== at.getSourceFile()) return !fnOf(v);
    if (v.end > at.pos) return false;
    for (let f = fnOf(at); f && !isIn(v, f); f = fnOf(f)) if (ts.isFunctionDeclaration(f) && fnOf(v)) return false;
    return true;
  }
  private isPrimitive(e: ts.Expression, t = this.a.checker.getTypeAtLocation(e)): boolean {
    return (t.isUnion() ? t.types : [t]).every((p) => (p.isIntersection() ? p.types : [p]).some((q) => !!(q.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined))));
  }
  /** Whether `n` may throw an error of its own, not one of the database. */
  private throws(n: ts.Node): boolean {
    const seen = new Set<ts.Node>([n]);
    for (const f of seen) {
      let hit = false;
      const visit = (x: ts.Node): void => {
        if (ts.isThrowStatement(x) || (ts.isCallExpression(x) && this.a.promiseStatic(x) === "reject")) hit = true;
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
    const filled = this.filledOf(x)?.items.slice(1);
    const parts = filled ?? (ts.isArrayLiteralExpression(x) ? (x.elements.length > 1 && !ts.isSpreadElement(x.elements[0]!) ? x.elements.slice(1) : x.elements.filter(ts.isSpreadElement)) : [x]);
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
  swallowed(n: ts.Expression): ts.Node | undefined {
    if (!this.swallows.has(n)) this.swallows.set(n, this.catchers(n).next().value?.node);
    return this.swallows.get(n);
  }
  /**
   * The lists that `n` is one of several in, there or in a caller: `[known(ctx, a), known(ctx, b)]`, `ids.map((id) => …)`.
   * `unseen`: each place where it goes on and that is not followed, so that not all of them are seen: `list.push(known(ctx, id))`.
   */
  listsOf(n: ts.Expression): { lists: ts.Expression[]; unseen: ts.Node[] } {
    const lists = new Set<ts.Expression>();
    const unseen = [...this.catchers(n, new Set(), [], lists)].flatMap((c) => (c.unseen ? [c.node] : []));
    return { lists: [...lists], unseen };
  }
  /** The functions that `n` runs itself. */
  runsIn(n: ts.Node): ReadonlySet<ts.Node> {
    return this.own(n).runs;
  }
  /**
   * Whether nothing after a `catch` runs in its function, but the `finally` blocks around it: it ends there, and none of them
   * goes on by a `break` or a `continue`. With another `catch` of the function around it, only one with no `finally` there and
   * that cannot fail itself: lines of the log and a `return`, of literals and of names that hold something by then (`isPlain`).
   */
  private endsHere(b: ts.Block): boolean {
    const own = b.parent.parent as ts.TryStatement;
    const around = triesAround(own, fnOf(b)!);
    const last = [own, ...around].flatMap((t) => (t.finallyBlock ? [t.finallyBlock] : []));
    if (!leaves(b) || jumps(b) || last.some(jumps)) return false;
    if (!around.some((t) => t.catchClause && isIn(own, t.tryBlock))) return true;
    const isSure = (e: ts.Expression): boolean => this.isPlain(e, own);
    return !last.length && b.statements.every((s) => (ts.isReturnStatement(s) ? !s.expression || isSure(s.expression) : ts.isExpressionStatement(s) && this.isLog(skipOuter(s.expression)) && (skipOuter(s.expression) as ts.CallExpression).arguments.every(isSure)));
  }
  /** `console.warn(...)`, of the language. */
  private isLog(e: ts.Expression): boolean {
    return ts.isCallExpression(e) && /^console\.(debug|error|info|log|warn)$/.test(e.expression.getText()) && this.a.isGlobal((e.expression as ts.PropertyAccessExpression).expression as ts.Identifier);
  }
  /** Each place an error of `n` may be caught, from the inside out. `lists`: what `listsOf` asks, also of the code around the last one. */
  private *catchers(n: ts.Expression, seen = new Set<ts.Node>(), ran: ts.Node[] = [], lists?: Set<ts.Expression>, by?: ReadonlyMap<FnNode, ts.CallExpression>): Generator<Catcher, void> {
    // (A generator's steps run where it is read, in the function that this very call of it was handed to: `by`.)
    if (this.a.generators.isCall(n)) {
      const r = this.a.generators.readerOf(n);
      if (!r) return yield { node: n, looks: true, unseen: true, handed: true, had: [undefined], after: () => [undefined] };
      if (r.at !== n) return yield* this.catchers(r.at, seen, ran, lists, new Map([...(by ?? []), ...r.by]));
    }
    let p: ts.Node = n;
    // Until it is awaited (or thrown, once in a caller), the error is in a Promise: a handler or a function may take it.
    let promise = true;
    // `ran`: what runs on the way out, a `catch` that throws again and a `finally` (whichever way was taken).
    const caught = (node: ts.Node, from: ts.Node, looks: boolean, by?: ts.CatchClause | FnNode, isKnown = true): Catcher => {
      const had = ran.flatMap((x) => (ts.isCatchClause(x.parent) || (isFnNode(x.parent) && x.parent.body === x) ? [x.parent] : []));
      const runs = [...ran];
      const body = by && ts.isCatchClause(by) ? by.block : undefined;
      return { node, looks, unseen: false, handed: false, had: [...had, ...(by || !isKnown ? [by] : [])], after: (until, isOver) => (isOver ? this.afterwards(from, undefined, until, true) : [...runs, ...this.afterwards(from, body && this.endsHere(body) ? body : undefined, until)]) };
    };
    const unseen = (node: ts.Node, handed = true, runs?: FnNode): Catcher => ({ node, looks: true, unseen: true, handed, had: [undefined], after: () => [undefined], ...(runs ? { runs } : {}) });
    for (; p.parent && !isFnNode(p); p = p.parent) {
      const q = p.parent;
      if (ts.isAwaitExpression(q)) promise = false;
      if (promise && ts.isArrayLiteralExpression(q) && q.elements.length > 1) lists?.add(q); // (`[await a(ctx), await b(ctx)]` goes in turn.)
      if (ts.isTryStatement(q) && q.tryBlock === p) {
        const c = q.catchClause;
        if (c && !this.rethrows(c.block)) {
          yield caught(q, q.tryBlock, this.looksAt(c.variableDeclaration?.name, c.block), c);
          if (!mayThrow(c.block) && !lists) return;
        } else if (c) ran.push(c.block);
        if (q.finallyBlock && !falls(q.finallyBlock)) return yield caught(q, q.tryBlock, false);
        if (q.finallyBlock) ran.push(q.finallyBlock);
      }
      if (!promise) continue;
      if (ts.isPropertyAccessExpression(q) && q.expression === p && ts.isCallExpression(q.parent) && q.parent.expression === q) {
        const h = q.name.text === "catch" ? q.parent.arguments[0] : q.name.text === "then" ? q.parent.arguments[1] : undefined;
        const f = h && this.a.callbackOf(h);
        if (h && !(f?.body && ts.isBlock(f.body) && this.rethrows(f.body))) {
          yield caught(q.parent, p, !f || (!!paramsOf(f)[0] && (!f.body || this.looksAt(paramsOf(f)[0]!.name, f.body))), f, !!f);
          if (f?.body && !mayThrow(f.body) && !lists) return;
        } else if (f?.body) ran.push(f.body);
      } else if (ts.isCallExpression(q) && this.filledBy(p)) {
        // (`reads.push(known(ctx, id))`: an element of that list, which is waited for further down, under the same `try`.)
        const { all, items } = this.filledBy(p)!;
        if (items.length > 1) lists?.add(all.arguments[0]!);
        return yield* this.catchers(all, seen, ran, lists, by);
      } else if (!lists && ts.isCallExpression(q) && this.gatheredBy(p)) {
        return yield* this.catchers(this.gatheredBy(p)!, seen, ran, lists, by);
      } else if (ts.isCallExpression(q) && q.expression !== p && !this.passes(q) && !this.a.caches.storedBy(q, p)) return yield unseen(p);
      else if (ts.isCallExpression(q) && q.expression !== p && this.passes(q) && !this.a.promiseStatic(q)) lists?.add(q); // (`list.concat(known(ctx, id))`)
    }
    const handed = isFnNode(p) ? by?.get(p) : undefined;
    if (handed) return yield* this.catchers(handed, seen, ran, lists, by);
    if (!isFnNode(p) || seen.has(p)) return;
    seen.add(p);
    const fn = p;
    // A callback: what runs it. A handler: its caller's transaction undoes the whole of it.
    const holder = outer(fn as ts.Expression).parent;
    if (ts.isCallExpression(holder) && holder.expression !== outer(fn as ts.Expression)) {
      if (this.a.builderKind(holder.expression) || this.a.candidates.get(p)?.role === "trigger") return;
      if (this.passes(holder)) {
        lists?.add(holder);
        return yield* this.catchers(holder, seen, ran, lists);
      }
      const runs = this.runsOf(holder, outer(fn as ts.Expression)) ?? this.callsTo(fn);
      if (!runs) return yield unseen(holder.expression, true, fn);
      for (const r of runs) {
        if (this.passes(r) && !this.a.promiseStatic(r)) lists?.add(r);
        yield* this.catchers(r, seen, ran, lists);
      }
      return;
    }
    if (ts.isPropertyAssignment(holder) || ts.isMethodDeclaration(fn)) {
      const call = ts.isPropertyAssignment(holder) ? holder.parent.parent : fn.parent.parent;
      if (ts.isCallExpression(call) && this.a.builderKind(call.expression)) return;
    }
    // (A function another one makes and returns, `const load = loader(ctx)`: where it is called from there.)
    const uses = this.a.usesOf(fn);
    const refs = uses ?? this.a.refsTo(fn);
    // (Not only called by its name: `JOBS.bumpAll(ctx)`, `for (const step of STEPS) step(ctx)`.)
    const isPlain = (u: ts.Expression): boolean => {
      const x = outer(ts.isPropertyAccessExpression(u.parent) && u.parent.name === u ? u.parent : u);
      return ts.isCallExpression(x.parent) && x.parent.expression === x;
    };
    const calls = refs?.every(isPlain) ? undefined : this.callsTo(fn);
    if (calls) {
      for (const c of calls) {
        if (this.passes(c) && !this.a.promiseStatic(c)) lists?.add(c); // (`ids.map(JOBS.one)`)
        yield* this.catchers(c, seen, ran, lists);
      }
      return;
    }
    if (!refs) return yield unseen(fn, false); // its callers cannot all be seen
    for (const u of refs) {
      const x = uses ? (u as ts.Expression) : outer(ts.isPropertyAccessExpression(u.parent) && u.parent.name === u ? u.parent : u);
      const q = x.parent;
      if (ts.isCallExpression(q)) {
        // (`triggers.register("shelves", changed)`: no list has it. What catches the write that wakes it may have its error.)
        if (q.expression !== x && (this.a.builderKind(q.expression) || seen.has(q) || (lists && this.a.callers.triggers.includes(q)))) continue;
        const runs = q.expression !== x && !this.passes(q) ? this.runsOf(q, x) : [q];
        if (q.expression !== x && this.passes(q)) lists?.add(q);
        if (!runs) yield unseen(q.expression, true, fn);
        else for (const r of runs) yield* this.catchers(r, seen, ran, lists);
      } else if (!(ts.isPropertyAssignment(q) && ts.isCallExpression(q.parent.parent) && this.a.builderKind(q.parent.parent.expression))) yield unseen(x);
    }
  }
  /**
   * Every call of a function that goes through a record, a list, a constant or an option of the app (records.ts), and what
   * runs it in place (`ids.map(f)`); undefined when one is out of sight. Where a query or a mutation is registered with it
   * is no call: a failure undoes the whole of that. Not of a trigger, which runs in the write that wakes it, under what
   * catches that. (A method of a class is asked for by its name alone: `refsTo`.)
   */
  callsTo(fn: FnNode): ts.CallExpression[] | undefined {
    return this.calledAt(fn)?.map((x) => x.call);
  }
  /** The same, each with what is the function there: what is called, or an argument. `orAction`: what starts an action with it is no call either. */
  private calledAt(fn: FnNode, orAction = false): Array<{ at: ts.Expression; call: ts.CallExpression }> | undefined {
    const { callers } = this.a;
    const at = ts.isMethodDeclaration(fn) ? fn : outer(fn as ts.Expression).parent;
    if ((at.parent && ts.isClassLike(at.parent)) || this.a.candidates.get(fn)?.role === "trigger") return undefined;
    const out: Array<{ at: ts.Expression; call: ts.CallExpression }> = [];
    for (const e of callers.records.ends(fn)) {
      const at = outer(e.at as ts.Expression);
      const p = at.parent;
      if (!e.call) {
        if (callers.registers(e.at, fn) || (orAction && callers.startsAction(e.at, fn))) continue;
        return undefined;
      }
      if (!ts.isCallExpression(p)) return undefined;
      out.push({ at, call: p });
    }
    return out;
  }
  /** Where a project function runs the callback it is given (`quiet(() => wipe(ctx))`); undefined when it does more with it. */
  private runsOf(call: ts.CallExpression, given: ts.Expression): ts.CallExpression[] | undefined {
    const g = this.a.functionOf(call.expression) ?? this.a.ofPackage(call.expression);
    const p = !g || call.arguments.some(ts.isSpreadElement) ? undefined : paramsOf(g)[call.arguments.indexOf(given)];
    if (!p || !ts.isIdentifier(p.name) || p.dotDotDotToken) return undefined;
    // (`fn ? ids.map(fn) : []`: to ask whether it is there runs nothing.)
    const refs = this.a.refsOf(p).filter((r) => !((ts.isConditionalExpression(r.parent) && r.parent.condition === r) || (ts.isIfStatement(r.parent) && r.parent.expression === r)));
    const uses = refs.map((r) => r.parent);
    return uses.every((u, i): u is ts.CallExpression => ts.isCallExpression(u) && (u.expression === refs[i] || (ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === "map" && u.arguments[0] === refs[i]) || this.a.arrayFrom(u)?.fn === refs[i])) ? uses : undefined;
  }
  /** Whether a `catch` reads its error for more than the logs. */
  private looksAt(name: ts.BindingName | undefined, body: ts.Node): boolean {
    if (!name) return false;
    if (!ts.isIdentifier(name)) return true;
    let hit = false;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isExpressionStatement(n.parent) && /^console\.\w+$/.test(n.expression.getText()) && this.a.isGlobal((n.expression as ts.PropertyAccessExpression).expression as ts.Identifier)) return;
      if (ts.isIdentifier(n) && n !== name && n.text === name.text && this.a.declOf(n) === name.parent) hit = true;
      if (!hit) ts.forEachChild(n, visit);
    };
    visit(body);
    return hit;
  }
  /** Of the last `afterwards`: the functions of which not every call is followed. */
  private lostFrom: FnNode[] = [];
  /** Of the last `afterwards`: whether a way from there comes to the end of a handler, or to where it is not followed, without a function after which nothing counts. */
  private isToEnd = true;
  /**
   * The queries and the mutations that may come to one of `fns`, where what comes after a call of it is not seen: all that one of
   * these runs, before and after, has that in it. A function that goes out of sight is there only once the one that it is written
   * in has run (`return { shelf: async (s) => … }`), in a run of who came to that. Undefined: not known either.
   */
  private reach(fns: readonly FnNode[]): FnNode[] | undefined {
    const out = new Set<FnNode>();
    const seen = new Set<FnNode>();
    const climb = (f: FnNode | undefined): boolean => {
      if (!f) return false; // (the module runs it, or has it)
      if (seen.has(f)) return true;
      seen.add(f);
      const role = this.a.candidates.get(f)?.role;
      if (role === "trigger" || (role !== "handler" && this.a.callers.isRegistered(f))) return false;
      if (role === "handler") out.add(f);
      const calls = this.callsTo(f);
      return calls ? calls.every((c) => climb(fnOf(c))) : role !== "handler" && climb(fnOf(f));
    };
    return fns.length && fns.every(climb) ? [...out] : undefined;
  }
  /**
   * What a mutation may still run once `at` has failed: after it in its function (not the other side of an `if` that it is
   * in), then in its callers. `last`: the `catch` that gets it, which leaves the function. `until`: what comes after such a function,
   * or after such a call of it, does not count. One that is run for each element of a list does, whole: another of its runs may be on,
   * and its loads have not failed. Not one that is waited for before anything else is run (`runsByTurn`). `isOver`: the run after
   * which nothing counts has ended at `at`.
   */
  private afterwards(at: ts.Node, last?: ts.Block, until?: Until, isOver = false): Array<ts.Node | undefined> {
    const out: Array<ts.Node | undefined> = [];
    const seen = new Set<ts.Node>();
    const lostFrom: FnNode[] = (this.lostFrom = []);
    this.isToEnd = false;
    const lost = (f: FnNode): void => {
      this.isToEnd = true;
      out.push(undefined);
      lostFrom.push(f);
    };
    const past = new Set<ts.Node>();
    const go = (from: ts.Node, isPast = false): void => {
      const f = fnOf(from);
      if (!f?.body) this.isToEnd ||= !isPast;
      if (!f?.body || seen.has(from) || (isPast && past.has(from))) return;
      (isPast ? past : seen).add(from);
      if (isPast) {
        // (Only who runs it beside itself is looked for.)
      } else if (last && from === at) {
        out.push(last);
        for (let p = from; p !== f && p.parent; p = p.parent) if (ts.isTryStatement(p.parent) && p.parent.finallyBlock && p.parent.finallyBlock !== p) out.push(p.parent.finallyBlock);
      } else {
        let loop: ts.Node | undefined;
        for (let p = from; p !== f && p.parent; p = p.parent) if (isLoop(p)) loop = p;
        if (loop) out.push(loop);
        const visit = (n: ts.Node): void => {
          if (n.end <= from.end || n === loop) return;
          if (n.getStart() >= from.end) return void out.push(n);
          if (ts.isIfStatement(n) && isIn(from, n.thenStatement)) return visit(n.thenStatement);
          ts.forEachChild(n, visit);
        };
        visit(f.body);
      }
      const isGone = isPast || !!until?.(f);
      const uses = this.a.usesOf(f);
      if (this.a.candidates.get(f)?.role === "handler") {
        // (`mutation({ handler: go })`: and where the app calls `go` by its name.)
        const calls = this.callsTo(f);
        if (!calls) lost(f);
        // (What a customization runs after it, `onSuccess`, is not among these.)
        if (!isGone) this.isToEnd = true;
        for (const c of calls ?? []) go(c, isGone || !!until?.(f, c));
        return;
      }
      const gives = (call: ts.CallExpression, u: ts.Node): FnNode | undefined => (call.expression === u ? undefined : this.a.functionOf(call.expression)); // (`quiet(run)`: what it does after `run()`)
      if (uses?.every((u) => (u.parent as ts.CallExpression).expression === u || gives(u.parent as ts.CallExpression, u) || !this.a.mayBeOwn((u.parent as ts.CallExpression).expression))) {
        for (const u of uses) {
          const call = u.parent as ts.CallExpression;
          const g = gives(call, u);
          if (call.expression !== u && !(isGone && this.runsByTurn(call, u))) out.push(f, ...(g ? [g] : [])); // (run for the next element too)
          go(call, isGone || (call.expression === u && !!until?.(f, call)));
        }
        return;
      }
      // (`return { shelf: async (s) => …, book: … }`, which goes on in an option, a parameter or a list: as records.ts follows it, or not at all.)
      // (Nothing comes after the handler of an action, which has no part in what a mutation reads and writes.)
      const ends = this.a.callers.isRegistered(f) ? undefined : this.calledAt(f, true);
      if (!ends) return lost(f);
      for (const { at: x, call } of ends) {
        if (call.expression !== x && !(isGone && this.runsByTurn(call, x))) out.push(f);
        go(call, isGone || (call.expression === x && !!until?.(f, call)));
      }
    };
    go(at, isOver);
    return out;
  }
  /**
   * Whether the call gives `x` to a function of the app that only calls it itself, and waits for that there and then, or hands it
   * on to one that does: `aside(ctx, id, async () => …)`. So no run of `x` is on beside another by this call; who calls that
   * function, and may do so twice at once, is asked for by itself.
   */
  private runsByTurn(call: ts.CallExpression, x: ts.Node, depth = 0): boolean {
    const f = this.a.functionOf(call.expression);
    const i = call.arguments.indexOf(outer(x as ts.Expression));
    const d = f && i >= 0 ? paramsOf(f)[i] : undefined;
    if (!f || !d || depth > 4 || f.asteriskToken || !ts.isIdentifier(d.name) || d.dotDotDotToken || d.initializer || usesArguments(f) || call.arguments.slice(0, i).some(ts.isSpreadElement) || this.a.reassigned(d) || this.a.references.exposed(d)) return false;
    return this.a.references.of(d).every((r) => {
      if (inType(r)) return true;
      const at = outer(r as ts.Expression);
      const c = at.parent;
      if (!ts.isCallExpression(c) || fnOf(r) !== f || !(ts.isAwaitExpression(outer(c).parent) || ts.isReturnStatement(outer(c).parent) || outer(c) === f.body)) return false;
      return c.expression === at || this.runsByTurn(c, r, depth + 1);
    });
  }
  /**
   * Whether what a load reads may be other once its failure is caught: something but a table that may change, or a table
   * that is written by what may still run then, in that call or after it: why. (What was written before the load, both have
   * read.) `loud`: what may write it anywhere.
   *
   * A function that keeps what it is given to run (`memoized(ctx, key, () => …)`) has as many loads as callers, each with a
   * key of its own (`isOther`): each is asked for by itself, what it reads and what comes after the calls that ask for it.
   */
  private writtenAfter(start: ts.Expression, ends: readonly ts.Expression[], kept: Kept | undefined, loud: string): string | undefined {
    const { started } = this.a;
    const until = kept?.of && this.isGoneWith(kept.of);
    const ask = (reads: ts.Node, calls: readonly ts.Expression[]): string | undefined => {
      if (!started.onlyReads(reads)) return loud;
      for (const e of calls)
        for (const c of this.catchers(e))
          for (const x of c.after(until, !!until && this.isGoneAt(c, kept!.of!))) {
            if (!x) return "what else runs with it is not known";
            let by = started.isWrittenBy(reads, x) ? (isFnNode(x) ? x : fnOf(x)) : undefined;
            // (A callback has no name: the function it is written in.)
            while (by && fnOf(by) && this.a.nameOf(by) === "<anonymous>") by = fnOf(by);
            if (by) return `it reads a table that ${this.a.nameOf(by)} (${this.a.where(by)}) writes`;
          }
      return undefined;
    };
    const x = skipOuter(start);
    const f = fnOf(start);
    const run = kept?.starts.length === 1 && ts.isCallExpression(x) && x.arguments.every((y) => !!this.a.ctxPath(y)) ? this.a.declOf(x.expression as ts.Identifier) : undefined;
    const loads = run && ts.isParameter(run) && run.parent === f ? this.loadsOf(start, kept!.starts[0]!.key, kept!.home) : [];
    // (All that may catch it is in who calls the function that keeps it.)
    const isApart = !!f && Array.isArray(loads) && loads.length > 0 && loads.every((l) => l.by.length === 1 && this.a.callbackOf(l.at as ts.Expression)?.body) && [start, ...ends].every((e) => fnOf(e) === f && !triesAround(e, f).length);
    if (!isApart) return ask(start, [start, ...ends]);
    for (const l of loads as Load[]) {
      const same = (loads as Load[]).filter((y) => y.says === l.says && isAlike(y.parts, l.parts, this.a));
      const why = ask(this.a.callbackOf(l.at as ts.Expression)!.body!, same.map((y) => y.by[0]!));
      if (why) return why;
    }
    return undefined;
  }

  // ----------------------------------------------------------------------- a failed load, that is loaded again

  /** What a load that failed may answer another thing for when it is loaded again, with no table written in between. */
  private isOther(start: ts.Expression, ends: readonly ts.Expression[], kept: Kept): string | undefined {
    const by = this.randomIn(start);
    if (by) return `it has \`${norm(by, 40)}\` (${this.a.where(by)}) in it`;
    for (const e of [start, ...ends])
      for (const c of this.catchers(e))
        for (const h of c.had) {
          const at = h ? this.keepsError(h, start) : c.node;
          if (at) return `at ${this.a.where(at)} more is done with the error than to read its message, and a second load throws another one`;
        }
    const all = kept.starts.map((s) => this.loadsOf(s.e, s.key, kept.home));
    const mine = all[kept.starts.findIndex((s) => s.e === start)];
    if (!Array.isArray(mine)) return mine;
    for (const one of mine)
      for (const x of all.flatMap((ys) => (Array.isArray(ys) ? ys : [])))
        if (x !== one && !(x.says === one.says && isAlike(x.parts, one.parts, this.a)) && !isApart(x.parts, one.parts)) return `another load may have its key (${this.a.where(x.at)})`;
    return undefined;
  }
  /** What `n` runs that gives another value each time; `clock`: also what time it is. */
  private randomIn(n: ts.Node, clock = false): ts.Node | undefined {
    const isOne = (name: string): boolean => RANDOM.test(name) || (clock && name === "now");
    const seen = new Set<ts.Node>([n]);
    for (const f of seen) {
      let hit: ts.Node | undefined;
      const visit = (x: ts.Node): void => {
        if (ts.isPropertyAccessExpression(x) && isOne(x.name.text) && !this.a.functionOf(x)) hit = x;
        if (clock && ts.isNewExpression(x) && x.expression.getText() === "Date" && !x.arguments?.length) hit = x;
        if (ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression) && isOne(x.argumentExpression.text)) hit = x;
        // (`const { random } = Math`, there or in the module.)
        const d = ts.isIdentifier(x) && !hit ? this.a.declOf(x) : undefined;
        if (d && ts.isBindingElement(d) && isOne((d.propertyName ?? d.name).getText())) hit = d.propertyName ?? d.name;
        const of = d && ts.isVariableDeclaration(d) && d.initializer ? skipOuter(d.initializer) : undefined;
        if (of && (ts.isPropertyAccessExpression(of) || ts.isIdentifier(of))) seen.add(of); // (`const roll = Math.random`)
        if (!hit) ts.forEachChild(x, visit);
      };
      visit(f);
      if (hit) return hit;
      for (const g of this.own(f).runs) seen.add(g);
    }
    return undefined;
  }
  /**
   * What a `catch` or a handler does with its error but to log it, to throw it again, to ask what it is (`instanceof`) and
   * to read its `message`, its `name` or its `code` as a text or a number, under another name (`const err = e as Error`) or in
   * a function of the app that is given it too: kept, compared, handed on or written to, it shows that it is another object.
   * `start`: the load that failed.
   */
  private keepsError(by: ts.CatchClause | FnNode, start: ts.Expression): ts.Node | undefined {
    const name = ts.isCatchClause(by) ? by.variableDeclaration?.name : paramsOf(by)[0]?.name;
    if (!name) return undefined;
    if (!ts.isIdentifier(name)) return name;
    const body = ts.isCatchClause(by) ? by.block : by.body!;
    // (What stands in for another parameter reads it too: `(e, last = e) => …`.)
    const names = new Map<ts.Declaration, ts.Node>([[name.parent as ts.Declaration, ts.isCatchClause(by) ? body : by]]);
    /** `e.message`, a text or a number by what is thrown: the type of `e` is what a cast says. */
    const isValue = (m: ts.Expression): boolean =>
      ts.isPropertyAccessExpression(m) && /^(message|name|code)$/.test(m.name.text) && !this.a.references.isGetter(m) && this.throwsErrors(start, m.name.text);
    const isWritten = (x: ts.Expression, p: ts.Node): boolean => (ts.isCallExpression(p) && p.expression.getText() === "String" && p.arguments[0] === x) || ts.isTemplateSpan(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.PlusToken);
    /** The error itself, or a value of it, in what a line of the log is given. */
    const isLogged = (e: ts.Expression, isWhole: boolean): boolean => {
      for (let x: ts.Node = e; ; x = x.parent) {
        const p = x.parent;
        if (isWhole && this.writesText && isWritten(x as ts.Expression, p)) return false;
        if (ts.isCallExpression(p) && p.expression !== x) {
          if (ts.isExpressionStatement(p.parent) && this.isLog(p)) return true;
          if (p.expression.getText() !== "String") return false;
        } else if (!(ts.isObjectLiteralExpression(p) || ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isArrayLiteralExpression(p) || ts.isTemplateSpan(p) || ts.isTemplateExpression(p) || ts.isConditionalExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || (ts.isBinaryExpression(p) && (LOGICAL.has(p.operatorToken.kind) || p.operatorToken.kind === ts.SyntaxKind.PlusToken)))) return false;
      }
    };
    const isRead = (e: ts.Identifier): boolean => {
      const x = outer(e);
      const p = x.parent;
      // (`const err = e as Error;`)
      if (ts.isVariableDeclaration(p) && p.initializer === x && ts.isIdentifier(p.name) && ts.isVariableStatement(p.parent.parent) && !this.a.reassigned(p)) return !!names.set(p, fnOf(p)?.body ?? body);
      // (`tell(e)`: what it does with its parameter.)
      const f = ts.isCallExpression(p) && p.expression !== x && !p.arguments.some(ts.isSpreadElement) ? this.a.functionOf(p.expression) : undefined;
      const to = f?.body && !f.asteriskToken && !usesArguments(f) && !this.a.references.hasKin(f) ? paramsOf(f)[(p as ts.CallExpression).arguments.indexOf(x)] : undefined;
      if (to && ts.isIdentifier(to.name) && !to.initializer && !to.dotDotDotToken && !this.a.reassigned(to)) return !!names.set(to, f!);
      if (ts.isTypeOfExpression(p) || testOf(x)) return true; // (`if (!e)`, `e !== null`)
      if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InKeyword) return p.right === x && ts.isStringLiteralLike(p.left);
      // (To the \`catch\` around this one, which is asked for by itself: with none in it that may have it first.)
      if (ts.isThrowStatement(p)) return this.a.declOf(e) === name.parent && fnOf(p) === (ts.isCatchClause(by) ? fnOf(by) : by) && !triesAround(p, body).length;
      if (isLogged(x, true)) return true;
      if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return p.left === x;
      if ((ts.isCallExpression(p) && isWritten(x, p)) || ts.isTemplateSpan(p)) return !this.writesText;
      if (!ts.isPropertyAccessExpression(p) || p.expression !== x) return false;
      const m = outer(p);
      const q = m.parent;
      if (p.name.text === "toString" && ts.isCallExpression(q) && q.expression === m) return !this.writesText;
      if (p.name.text === "stack" || p.name.text === "data") return !this.a.references.isGetter(p) && isLogged(m, true);
      if (!isValue(p) || writeOf(m) !== undefined || ts.isDeleteExpression(q)) return false;
      // (`e.message.includes("no item")`, `e.message.length`: of a text.)
      return true;
    };
    let hit: ts.Node | undefined;
    for (const [d, where] of names) {
      const visit = (n: ts.Node): void => {
        if (ts.isIdentifier(n) && n !== (d as ts.VariableDeclaration).name && n.text === (d as ts.VariableDeclaration).name.getText() && this.a.declOf(n) === d && !isRead(n)) hit = n;
        if (!hit) ts.forEachChild(n, visit);
      };
      visit(where);
      if (hit) break;
    }
    return hit;
  }
  /** Whether all that `start` throws of its own is `new` of a class of errors, whose `member` is a text or a number, or is not there. */
  private throwsErrors(start: ts.Expression, member: string): boolean {
    const isError = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      if (!ts.isNewExpression(x)) return false;
      const t = this.a.checker.getTypeAtLocation(x);
      const s = t.getProperty(member);
      if (t.flags & ts.TypeFlags.Any) return /^(Convex)?Error$/.test(x.expression.getText()) && !this.a.inProject(this.a.declOf(x.expression) ?? x);
      if (!t.getProperty("message") || !t.getProperty("name")) return false;
      const of = s && this.a.checker.getTypeOfSymbolAtLocation(s, x);
      return !s || (!(s.flags & ts.SymbolFlags.Accessor) && !!of && this.isPrimitive(x, of));
    };
    const seen = new Set<ts.Node>([start]);
    for (const f of seen) {
      let ok = true;
      const visit = (x: ts.Node): void => {
        if (ts.isThrowStatement(x) && !isError(x.expression)) ok = false;
        if (ts.isCallExpression(x) && this.a.promiseStatic(x) === "reject") ok = false;
        if (ok) ts.forEachChild(x, visit);
      };
      visit(f);
      if (!ok) return false;
      for (const g of this.own(f).runs) seen.add(g);
    }
    return true;
  }
  private text: boolean | undefined;
  /** Whether the app says itself what an object is as text: a class of errors may. */
  private get writesText(): boolean {
    // (`toString() {`, `["toString"]() {`, `Odd.prototype.toString = …`, and the `name` and `message` that an error is written with.)
    return (this.text ??= this.a.program.getSourceFiles().some((sf) => this.a.files.has(sf.fileName) && /(?<![.\w])(toString|valueOf)\b|\.(toString|valueOf)\s*=(?!=)|\btoPrimitive\b|\bget\s+(\[\s*)?["'`]?(name|message)\b/.test(sf.text)));
  }
  /**
   * The loads that `start` may be, one for each caller that gives it what to run (`memoized(ctx, key, () => …)`), when each
   * is of its key and of nothing else: of what it is given, and of what a function that it runs has from around it, all but
   * the ctx is in the key, or is the same as long as what is kept is there. Else why not.
   */
  private loadsOf(start: ts.Expression, key: ts.Expression | undefined, home: FnNode | undefined): Load[] | string {
    const lost = "what its key says is not known";
    const isParam = (d: ts.Declaration, f: ts.Node | undefined): boolean => {
      while (ts.isBindingElement(d)) d = d.parent.parent;
      return ts.isParameter(d) && d.parent === f;
    };
    const isStill = (d: ts.Declaration): boolean => {
      if (!home || this.a.reassigned(d)) return false;
      if (isParam(d, home)) return true;
      const f = ts.isParameter(d) ? d.parent : fnOf(d);
      if (f !== home) return !!f && isIn(home, f);
      const list = ts.isVariableDeclaration(d) ? d.parent.parent : undefined;
      return !!list && ts.isVariableStatement(list) && list.parent === home.body;
    };
    const go = (nodes: readonly ts.Node[], parts: readonly Part[], named: ReadonlyMap<ts.Declaration, readonly Part[]>, f: FnNode | undefined, said: string, by: readonly ts.CallExpression[]): Load[] | string => {
      if (!isClear(parts, this.a)) return lost;
      const given = new Set<ts.ParameterDeclaration>();
      const says = [said];
      for (const n of nodes) {
        const uses = this.namesIn(n);
        if (!uses) return lost;
        const at: Array<[ts.Node, string]> = [];
        for (const { x, d } of uses) {
          let top: ts.Expression = x;
          let path = "";
          while (ts.isPropertyAccessExpression(top.parent) && top.parent.expression === top) [top, path] = [top.parent, `${path}.${top.parent.name.text}`];
          const i = parts.findIndex((p) => typeof p !== "string" && p.d === d && (`${path}.`).startsWith(`${p.path}.`));
          if (i >= 0) at.push([x, `<${i}>`]);
          else if (named.has(d)) at.push([x, `<${named.get(d)!.map((p) => (typeof p === "string" ? JSON.stringify(p) : parts.findIndex((q) => typeof q !== "string" && q.d === p.d && q.path === p.path))).join(" ")}>`]);
          else if (isStill(d)) at.push([x, `<${this.a.where(d)} ${d.pos}>`]);
          else if (f && ts.isParameter(d) && d.parent === f && !this.a.reassigned(d) && this.a.checker.getTypeAtLocation(x).getCallSignatures().length) given.add(d);
          else return `\`${norm(top, 40)}\` (line ${this.a.line(x)}) is not in its key`;
        }
        says.push(this.saying(n, at));
      }
      if (!given.size) return [{ at: nodes[0]!, parts, says: says.join("|"), by }];
      const uses = this.a.usesOf(f!);
      const calls = uses?.every((u) => ts.isCallExpression(u.parent) && u.parent.expression === u) ? uses.map((u) => u.parent as ts.CallExpression) : this.callsTo(f!);
      if (!calls || by.length > 4) return "not all that call it are seen";
      const out: Load[] = [];
      for (const c of calls) {
        const arg = (d: ts.ParameterDeclaration): ts.Expression | undefined => {
          const i = paramsOf(f!).indexOf(d);
          return d.dotDotDotToken || c.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : c.arguments[i];
        };
        const names = new Map<ts.Declaration, readonly Part[]>();
        const to: Part[] = [];
        for (const p of parts) {
          if (typeof p === "string" || isStill(p.d) || !fnOf(p.d)) to.push(p);
          else {
            const e = ts.isParameter(p.d) && p.d.parent === f && !p.path ? arg(p.d) : undefined;
            const more = e && this.partsOf(e, names);
            if (!more) return lost;
            to.push(...more);
          }
        }
        const runs = [...given].map(arg);
        if (!runs.every((x) => !!x)) return lost;
        const more = go(runs as ts.Expression[], joined(to), names, fnOf(c), says.join("|"), [...by, c]);
        if (!Array.isArray(more)) return more;
        out.push(...more);
      }
      return out;
    };
    const names = new Map<ts.Declaration, readonly Part[]>();
    const parts = key ? this.partsOf(key, names) : [];
    return parts ? go([skipOuter(start)], joined(parts), names, fnOf(start), "", []) : lost;
  }
  /** What a key is made of, through the constants that hold it or a part of it, which go to `names` with what each has; undefined when it is something else. */
  private partsOf(e: ts.Expression, names: Map<ts.Declaration, readonly Part[]>, depth = 0): Part[] | undefined {
    const x = skipOuter(e);
    if (ts.isStringLiteralLike(x) || ts.isNumericLiteral(x)) return [x.text];
    const all = (ys: ReadonlyArray<ts.Expression | string>): Part[] | undefined => {
      const out = ys.map((y) => (typeof y === "string" ? [y] : this.partsOf(y, names, depth + 1)));
      return depth < 8 && out.every((y) => !!y) ? out.flat() : undefined;
    };
    if (ts.isTemplateExpression(x)) return all([x.head.text, ...x.templateSpans.flatMap((y) => [y.expression, y.literal.text])]);
    if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken && this.a.checker.getTypeAtLocation(x).flags & ts.TypeFlags.StringLike) return all([x.left, x.right]);
    let of = x;
    let path = "";
    while (ts.isPropertyAccessExpression(of) && !this.a.references.isGetter(of)) [of, path] = [skipOuter(of.expression), `.${of.name.text}${path}`];
    const d = ts.isIdentifier(of) ? this.a.declOf(of) : undefined;
    if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || this.a.reassigned(d) || this.a.ctxPath(of)) return undefined;
    const init = path ? undefined : this.a.constInit(of as ts.Identifier);
    const made = init && skipOuter(init);
    if (made && (ts.isStringLiteralLike(made) || ts.isTemplateExpression(made) || ts.isBinaryExpression(made) || ts.isIdentifier(made))) {
      const parts = this.partsOf(made, names, depth + 1);
      if (parts) return names.set(d, parts), parts;
    }
    return [{ d, path, e: x }];
  }
  /**
   * The names that `n` has from the functions around it, but the ctx: those of the functions there that it runs too.
   * Undefined when it has a \`this\`.
   */
  private namesIn(n: ts.Node, withCtx = false): Array<{ x: ts.Identifier; d: ts.Declaration }> | undefined {
    const out: Array<{ x: ts.Identifier; d: ts.Declaration }> = [];
    const seen = new Set<ts.Node>([n]);
    let ok = true;
    for (const of of seen) {
      const visit = (x: ts.Node): void => {
        if (ts.isTypeNode(x)) return;
        if (x.kind === ts.SyntaxKind.ThisKeyword) ok = false;
        const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
        if (d && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d) || ts.isFunctionDeclaration(d)) && (ts.isParameter(d) || fnOf(d)) && ![...seen].some((s) => isIn(d, s)) && (withCtx || !this.a.ctxPath(x as ts.Identifier))) {
          const f = this.a.reassigned(d) ? undefined : ts.isFunctionDeclaration(d) ? d : ts.isVariableDeclaration(d) && d.initializer && isFnNode(skipOuter(d.initializer)) ? skipOuter(d.initializer) : undefined;
          if (f) seen.add(f);
          else out.push({ x: x as ts.Identifier, d });
        }
        ts.forEachChild(x, visit);
      };
      visit(of);
    }
    return ok ? out : undefined;
  }
  /** What `n` says, with the names of `at` as they are given, and those of a module by where they are declared. */
  private saying(n: ts.Node, at: ReadonlyArray<[ts.Node, string]>): string {
    const as = new Map(at);
    const say = (x: ts.Node): string => {
      const given = as.get(x);
      if (given) return given;
      if (ts.isTypeNode(x)) return "";
      if (ts.isIdentifier(x)) {
        const path = this.a.ctxPath(x);
        const d = path ? undefined : this.a.declOf(x);
        return path ? path.join(".") : d && this.a.inProject(d) ? `${x.text}@${this.a.where(d)} ${d.pos}` : x.text;
      }
      const parts: string[] = [];
      x.getChildren().forEach((y) => void parts.push(say(y)));
      return parts.length ? parts.join(" ") : x.getText();
    };
    return say(n);
  }
  /** Whether a `catch` throws whatever it is given. */
  rethrows(b: ts.Block): boolean {
    return rethrows(b, (e) => this.onlyThrows(e));
  }
  /** `refuse(code, message)`, of a function of the app that throws whatever it is given (`never`): told by what it does, not by its type. */
  private onlyThrows(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    const f = ts.isCallExpression(x) && !x.questionDotToken ? this.a.started.only((x as ts.CallExpression).expression) : undefined;
    return depth < 4 && !!f?.body && ts.isBlock(f.body) && !this.a.references.hasKin(f) && !isAsync(f) && !(f as ts.FunctionDeclaration).asteriskToken && rethrows(f.body, (y) => this.onlyThrows(y, depth + 1));
  }
  /** A call that hands on the error of what it is given: an array's methods, `Promise.all`, the `asyncMap` of convex-helpers. */
  private passes(call: ts.CallExpression): boolean {
    if (this.a.promiseStatic(call) === "all" || this.a.promiseStatic(call) === "resolve" || this.a.asyncMapOf(call)) return true;
    const c = skipOuter(call.expression);
    return ts.isPropertyAccessExpression(c) && PASSES_ERRORS.test(c.name.text) && !this.a.mayBeOwn(c);
  }

  // --------------------------------------------------------------------------------------------- effects

  private readonly totals = new Map<ts.Node, Effects>();
  /** What a node's own calls do, and the functions they run. */
  private own(n: ts.Node): { effects: Effects; runs: ReadonlySet<ts.Node> } {
    const hit = this.owned.get(n);
    if (hit) return hit;
    const effects = noEffects();
    const runs = new Set<ts.Node>();
    const visit = (y: ts.Node): void => {
      if (ts.isCallExpression(y) || ts.isNewExpression(y)) merge(effects, this.direct(y, (f) => void runs.add(f)));
      // (A loop runs the steps of the generator that it reads.)
      const loop = ts.isForOfStatement(y) || (ts.isYieldExpression(y) && y.asteriskToken) ? y.expression : undefined;
      for (const c of loop && !this.a.generators.isCall(skipOuter(loop)) ? this.a.generators.given(loop).calls : []) merge(effects, this.direct(c, (f) => void runs.add(f)));
      const queries = ts.isForOfStatement(y) ? this.a.givenQueries.readBy(y) : undefined;
      if (queries === "unknown") effects.reads.add("*");
      else queries?.forEach((e) => runs.add(e));
      ts.forEachChild(y, visit);
    };
    visit(n);
    const all = { effects, runs };
    this.owned.set(n, all);
    return all;
  }
  private readonly owned = new Map<ts.Node, { effects: Effects; runs: ReadonlySet<ts.Node> }>();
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
      if (!isFnNode(skipOuter(a))) this.a.eachFns(a)?.forEach(follow);
    }
    if (ts.isCallExpression(n)) {
      const segs = this.a.ctxPath(n.expression);
      if (segs?.[0] === "ctx") {
        const [, x, y] = segs;
        if (x === "db" && y !== undefined && segs.length === 3) {
          if (DB_READS.has(y)) for (const t of this.tablesOf(y, args)) out.reads.add(t);
          else if (DB_WRITES.has(y)) this.tablesOf(y, args).forEach(write);
        } else if (x === "db") out.reads.add("_system");
        else if (x === "storage") (y === "getUrl" || y === "getMetadata" ? out.reads : out.writes).add("_storage");
        else if (x === "scheduler") (y === "get" || y === "list" ? out.reads : out.writes).add("_scheduled_functions");
        else if (x === "runQuery") out.reads.add("*");
        else if (x !== "auth" && x !== "meta") return everything();
        return out;
      }
      // (`q.take(n)`: it reads what is asked where `q` is made, or what each call gives it.)
      const queries = this.a.givenQueries.readBy(n);
      if (queries === "unknown") out.reads.add("*");
      else queries?.forEach(follow);
      if (queries === "unknown" || queries?.size) return out;
      const component = this.a.components.touches(n);
      if (component) {
        if (component.what === "*") return everything();
        out.reads.add(component.what);
        if (component.writes) out.writes.add(component.what);
        return out;
      }
      if (this.a.auth?.classify(n)?.k === "sync") {
        out.reads.add("*");
        return out;
      }
      // (`fn(x)` in `asyncMap(list, fn)`: what its callers hand it. `RULES[key](ctx, id)`: each that may be there.)
      const given = this.callees(n.expression);
      if (given) {
        for (const g of given) follow(g);
        return out;
      }
      // (One that is known, of several.)
      const f = this.a.functionOf(n.expression);
      if (f) follow(f);
      if (f) return everything();
    }
    // (`ids.map(run)`, of a function that is not found.)
    if (args.some((x, i) => this.isLostCallback(n, x, i))) return everything();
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
    // (A member of an object of the app, or one by a key, that is not found: it may be a function that has the ctx itself.)
    if (ts.isCallExpression(n) && !ts.isIdentifier(callee) && callee.kind !== ts.SyntaxKind.SuperKeyword && callee.kind !== ts.SyntaxKind.ImportKeyword && this.a.mayBeOwn(callee)) return everything();
    return out;
  }
  /** Whether a call hands on a function that may be the app's, and which is not known: what it does is not known either. */
  private isLostCallback(n: ts.CallExpression | ts.NewExpression, x: ts.Expression, i: number): boolean {
    const y = skipOuter(x);
    if (isFnNode(y) || ts.isSpreadElement(y) || ts.isLiteralExpression(y) || this.a.ctxPath(y) || !this.a.mayBeOwn(y) || this.a.eachFns(y)) return false;
    const t = this.a.checker.getTypeAtLocation(y);
    const callee = skipOuter(n.expression);
    return t.getCallSignatures().length > 0 || (!!(t.flags & ts.TypeFlags.Any) && i < 2 && ts.isPropertyAccessExpression(callee) && RUNS_IT.test(callee.name.text));
  }
  /**
   * Whether a call runs what is not known, and may be code of the app that has the ctx: none that is followed, no call on the
   * ctx, of a component or of a package that is given no function.
   */
  isUnseen(n: ts.CallExpression | ts.NewExpression): boolean {
    const { a } = this;
    const callee = skipOuter(n.expression);
    const args = (n.arguments ?? []).map((e) => (ts.isSpreadElement(e) ? e.expression : e));
    if (ts.isCallExpression(n) && (a.ctxPath(callee)?.[0] === "ctx" || a.components.touches(n) || a.auth?.classify(n)?.k === "sync")) return false;
    if (this.callees(callee)) return false;
    if ((n.arguments ?? []).some((x, i) => this.isLostCallback(n, x, i))) return true;
    const takes = args.some((e) => this.holdsCtx(e));
    const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
    if (d && ts.isClassLike(d) && a.inProject(d)) return takes || !!fnOf(d);
    if (d && (!a.inProject(d) || this.isOfGlobal(d))) return takes && args.some((e) => !!a.eachFns(e) || a.checker.getTypeAtLocation(e).getCallSignatures().length > 0);
    return takes || a.mayBeOwn(callee);
  }
  /** `const { random } = Math;`: the same function as `Math.random`, under a name of the app's. */
  private isOfGlobal(d: ts.Declaration): boolean {
    if (!ts.isBindingElement(d) || d.initializer || d.dotDotDotToken || !ts.isObjectBindingPattern(d.parent) || !ts.isVariableDeclaration(d.parent.parent) || this.a.reassigned(d)) return false;
    const from = d.parent.parent.initializer;
    const of = from && ts.isIdentifier(from) ? this.a.checker.getSymbolAtLocation(from)?.declarations : undefined;
    const has = of?.length && keyOf(d.propertyName ?? d.name) !== undefined ? this.a.checker.getPropertyOfType(this.a.checker.getTypeAtLocation(from!), keyOf(d.propertyName ?? d.name)!)?.declarations : undefined;
    return !!has?.length && [...of!, ...has].every((x) => this.a.program.isSourceFileDefaultLibrary(x.getSourceFile()));
  }
  private holdsCtx(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const path = this.a.ctxPath(x);
    if (path) return path.length === 1 || path[1] === "db" || path[1] === "scheduler" || path[1] === "storage";
    if (ts.isObjectLiteralExpression(x)) return x.properties.some((p) => (ts.isPropertyAssignment(p) ? this.holdsCtx(p.initializer) : ts.isShorthandPropertyAssignment(p) ? !!this.a.ctxPath(p.name) : ts.isSpreadAssignment(p) ? this.holdsCtx(p.expression) : false));
    return false;
  }
  /** Each table that `ctx.db.<op>(...)` may be of: named by its first argument, or by the type of the id. `*`: any. */
  private tablesOf(op: string, args: readonly ts.Expression[]): readonly string[] {
    return dbTables(this.a.checker, op, args) ?? ["*"];
  }

  /** What each function does up to its first step, with what that starts, and past it (`laterFn`). */
  private readonly steps = new Map<FnNode, { begun: ts.Node[]; past: ts.Node[] }>();
  /** What the loads and functions of `list` may still run once the first step of each is made. */
  private pastFirst(list: readonly ts.Node[]): ts.Node[] {
    const out = new Set<ts.Node>();
    const seen = new Set<FnNode>();
    const enter = (f: FnNode): void => {
      if (seen.has(f)) return;
      seen.add(f);
      this.laterFn(f);
      const at = this.steps.get(f);
      if (!at) return void out.add(f);
      for (const n of at.past) out.add(n);
      at.begun.forEach(visit);
    };
    const visit = (n: ts.Node): void => {
      if (isFnNode(n)) return enter(n);
      if (ts.isCallExpression(n)) {
        // (`load(id).then(f)`: `f` comes after it.)
        if (isSettle(n)) for (const x of n.arguments) out.add(this.a.callbackOf(x) ?? x);
        this.callees(n.expression)?.forEach(enter);
        for (const x of n.arguments) if (!isFnNode(skipOuter(x))) this.a.eachFns(x)?.forEach(enter);
      }
      ts.forEachChild(n, visit);
    };
    list.forEach(visit);
    return [...out];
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
        if (isSettle(n)) {
          for (const a of n.arguments) merge(out, this.total(this.a.callbackOf(a) ?? a));
          merge(out, this.direct(n, () => {}));
        } else {
          const given = this.callees(n.expression);
          if (given) for (const g of given) merge(out, this.laterFn(g));
          else if (!this.a.ctxPath(n.expression)) merge(out, this.direct(n, () => {}));
          else {
            // A write that fires a trigger: it reads the row first, then writes it, then runs the trigger.
            const segs = this.a.ctxPath(n.expression)!;
            if (segs[1] === "db" && segs.length === 3 && DB_WRITES.has(segs[2]!) && this.tablesOf(segs[2]!, n.arguments).some((t) => this.a.triggersOf(t).length)) merge(out, this.ofCall(n));
          }
          for (const a of n.arguments) {
            if (!isFnNode(skipOuter(a))) for (const g of this.a.eachFns(a) ?? []) merge(out, this.laterFn(g));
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
    const out = noEffects();
    const parts = { begun: [] as ts.Node[], past: [] as ts.Node[] };
    this.steps.set(f, parts);
    /** `if (hit) return await hit;`, of the function's own statements: what comes after it does not come after that `await`. */
    const exits = new Set<ts.Node>();
    const exitOf = (n: ts.Node): ts.Node | undefined => {
      let p = n;
      while (p !== f && p.parent !== f && !(ts.isIfStatement(p.parent) && p.parent.parent === f.body)) p = p.parent;
      return ts.isIfStatement(p.parent) && p.parent.thenStatement === p && (ts.isReturnStatement(p) || ts.isThrowStatement(p) || (ts.isBlock(p) && leaves(p))) ? p : undefined;
    };
    const go = (root: FnNode | ts.Node): void => {
      let first: ts.Node | undefined;
      let loop: ts.Node | undefined;
      const look = (n: ts.Node): void => {
        if (first || !(ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier))) return;
        const exit = root === f ? exitOf(n) : undefined;
        if (exit) return void exits.add(exit);
        // The innermost await runs first: `await a(await b())`.
        first = n;
        const inner = (x: ts.Node): void => {
          if (isFnNode(x)) return;
          ts.forEachChild(x, inner);
          if (ts.isAwaitExpression(x) && first === n) first = x;
        };
        if (ts.isAwaitExpression(n)) ts.forEachChild(n, inner);
      };
      const all = (n: ts.Node): void => {
        look(n);
        if (!isFnNode(n) && !ts.isClassLike(n)) ts.forEachChild(n, all);
      };
      if (root === f) forEachDirect(f, look);
      else all(root);
      const at = first;
      if (at) for (let p: ts.Node = at; p !== f; p = p.parent) if (isLoop(p)) loop = p;
      const visit = (n: ts.Node): void => {
        if (n !== root && exits.has(n)) return go(n);
        if (n === at) {
          const x = ts.isAwaitExpression(n) ? n.expression : n;
          merge(out, this.later(x));
          (ts.isAwaitExpression(n) ? parts.begun : parts.past).push(x);
          return;
        }
        if ((!at || n.end <= at.getStart()) && !(loop && n.pos >= loop.pos)) {
          if ([...exits].some((x) => x !== root && n !== x && isIn(x, n))) return void ts.forEachChild(n, visit);
          merge(out, this.later(n)); // started before the first await, still running
          parts.begun.push(n);
          return;
        }
        // (`load(ctx, await idOf(x))`: that call comes after it too.)
        if (n !== root && (!isIn(at!, n) || ts.isCallExpression(n) || ts.isNewExpression(n))) parts.past.push(n);
        if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && (n.end > at!.end || loop)) merge(out, this.ofCall(n));
        ts.forEachChild(n, visit);
      };
      const code = root === f ? f.body : root;
      if (code) visit(code);
      if (loop) {
        merge(out, this.total(loop));
        parts.past.push(loop);
      }
    };
    go(f);
    this.laters.set(f, out);
    return out;
  }
}
