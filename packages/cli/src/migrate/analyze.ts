// The sync analysis of `ember migrate convex` (PLAN §22 L9): which functions of a Convex codebase become synchronous
// in Ember (PLAN D6), as a greatest fixed point over the TypeScript program.
//
// Candidates are the handlers of queries and mutations (also built through convex-helpers' customQuery/customMutation),
// every function with a parameter typed QueryCtx / MutationCtx / DatabaseReader / DatabaseWriter (or a type built
// from them), the functions nested in those, convex-helpers trigger callbacks and middlewares, and the async functions
// that await one of them (transitively). Every candidate starts as "sync"; one is dropped when it awaits (or returns)
// something that stays a Promise: real I/O (`fetch`, `ctx.runAction`, `new Promise`), a function that stays async, or a
// value whose type is a Promise not covered by the rules or is unknown. Dropping repeats until nothing changes, so
// recursion and helper chains of any depth settle, and a function nested in a dropped one is dropped with it (a
// function that stays async is left exactly as it was, for a human to split).
//
// Symbols, not names: `ctx` is whatever the parameter is called, `const { db } = ctx` and `const db = ctx.db` are
// followed, and calls resolve to their declarations across modules through the checker. Types of `convex/*` need not
// resolve (the package may not be installed): ctx types are recognised by name when their declaration is outside the
// project, and the type checker is consulted only for awaits no rule covers.

import ts from "typescript";
import { Awaits } from "./awaits.ts";
import { Callers } from "./callers.ts";
import { InnerDb } from "./inner-db.ts";
import { HandedOut } from "./handed-out.ts";
import { RunBy } from "./run-by.ts";
import { Caches, MODULE_WHY } from "./caches.ts";
import { isMerge } from "./claims.ts";
import { ComponentCalls } from "./component-calls.ts";
import { Total } from "./total.ts";
import { inOrder } from "./type-order.ts";
import type { State } from "./module-state.ts";
import { Generators } from "./generators.ts";
import { GivenQueries } from "./given-queries.ts";
import type { Tests } from "./tested.ts";
import { fnOf, Held, isCondition, outer, type RunAll, type SlotPlan } from "./held.ts";
import { BUILDERS, CTX_TYPES, CUSTOM_BUILDERS, EMBER_SERVER, isServerModule, isSyncCtxCall, QUERY_TERMINALS, type BuilderKind } from "./apis.ts";
import { Edits, skipSpace } from "./edits.ts";
import { ctxParts } from "./ctx-parts.ts";
import { type CtxWrapper, ctxWrapper, onlyPasses } from "./given-ctx.ts";
import { ownMembers } from "./own-members.ts";
import { MEMBERS, ownCtx } from "./own-ctx.ts";
import { StartedCalls, STAYS } from "./started.ts";
import { WrittenTypes } from "./written-types.ts";
import { MemberWrites } from "./member-writes.ts";
import { isOwn, References } from "./references.ts";
import { MOST_NAMED, TableLists } from "./table-lists.ts";
import { Wrapped } from "./wrapped.ts";

export type FnNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;
export type Severity = "manual" | "review" | "info";
export interface Finding {
  /** Path relative to the source root. */
  file: string;
  line: number;
  severity: Severity;
  /** Short kebab-case category (`mixed-io`, `async-handler`...). */
  code: string;
  message: string;
}
export type Role = "handler" | "helper" | "nested" | "transitive" | "middleware" | "trigger";

export interface Candidate {
  node: FnNode;
  kind: "query" | "mutation";
  role: Role;
  name: string;
  parent?: Candidate;
  /** Why it stays async (empty while it converts). */
  blockers: Blocker[];
  /**
   * A helper taking a ctx of queries/mutations and of actions (`QueryCtx | ActionCtx`, #238 item 5): never rewritten in
   * place (actions keep it); when it can be synchronous and synchronous code calls it, a synchronous copy (`Twin`) is
   * added next to it for that code. `param`: the mixed ctx parameter; `stmt`: the top-level statement copied.
   */
  mixed?: { param: ts.ParameterDeclaration; stmt: ts.Statement; name: ts.Identifier; caller?: ts.Node };
  /**
   * An async function without a ctx whose awaits have synchronous forms (WebCrypto SHA-256 / HMAC-SHA-256, #238 item
   * 7), or that awaits only such functions; every caller in the project awaits it. When it stays async it is not
   * reported on its own: its callers name it as an async function.
   */
  pure?: true;
  /**
   * Its parameters that are functions returning a Promise (`asyncMap(list, fn)`, #238 item 6): synchronous where they
   * are given synchronous ones. Without a ctx, a call that hands it real I/O keeps the original (a copy is added, as for
   * `mixed`); with one, every call must hand it synchronous functions.
   */
  callbacks?: ts.ParameterDeclaration[];
  /** It gives a function of its own that runs one of `callbacks`: `const once = (load) => { let p; return () => (p ??= load()); }`. */
  isLoader?: true;
}

/** The synchronous copy of a mixed-ctx helper (`Candidate.mixed`) and the references that call it instead. */
export interface Twin {
  c: Candidate;
  /** Its name (`getUserSync`). */
  name: string;
  /** The references in synchronous code renamed to the copy; `local` is the name in that file, `module` the import to add. */
  refs: Array<{ id: ts.Identifier; local: string; module?: string }>;
  /** The copy's own edits (over its file's text): those of a synchronous candidate, the name, the narrowed ctx type. */
  edits: Edits;
}

/** What a WebCrypto call becomes: `sha256(data)`, `hmacSha256(key, data)`, or the raw key bytes (`importKey`). */
/** `buffer`: the result is read in another way than as bytes, and has to be an ArrayBuffer. */
type CryptoPlan = { fn: "sha256" | "hmacSha256" | "key"; args: ts.Expression[]; buffer?: boolean };

/** What `make` gives, made when it is first asked for. */
export function lazy<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

/** One reason a candidate stays async: `why` is the sentence (`awaits \`loadUser\` (lib/users.ts:4), which ...`). */
interface Blocker {
  /** It is only that not all its callers are known. */
  unseen?: true;
  node: ts.Node;
  why: string;
  io: boolean;
  /** The candidate it waits on (a cascade), or its parent for a nested function inside one that stays async. */
  via?: Candidate;
}

/**
 * Where a Promise comes from, for the root-cause report only (roots.ts): the conversion reads `k`, `why` and `io`.
 * `async-function`: an async function that is not a candidate (`decl`); the others are reason classes keyed on `at`.
 */
export type RootKind = "async-function" | "fetch" | "run-action" | "timer" | "new-promise" | "promise-method" | "promise-all" | "held-promise" | "promise-cache" | "unknown-type" | "promise-type" | "started-promise" | "unknown-caller";
export type Klass = {
  k: "value" | "sync" | "promise" | "unknown";
  why?: string;
  io?: boolean;
  /** Report only: the candidate that stays async (a cascade). */
  via?: Candidate;
  /** Report only: the argument of a `Promise.all` that stays async (its elements are explained by roots.ts). */
  all?: ts.Expression;
  /** Report only: the depth `allBlocks` split `all` at (roots.ts asks for the same pieces). */
  allDepth?: number;
  /** Report only: a root (reason class, the node it is keyed on, the declaration of an async non-candidate). */
  root?: { kind: RootKind; at: ts.Node; decl?: FnNode };
};
/** Why a function that only hashes stays as it is, and the root of that (`Analysis.hashStays`). */
type HashStays = { why: string; root: NonNullable<Klass["root"]> };
/** How often `Analysis.hashStays` looks at functions again for one question, before it takes what they said last. */
const MOST_AGAIN = 1_000;
/**
 * Of a function that `Analysis.handsOn` looks at: what it asked that is in a circle or leads into one, whether that is all of it, and whether what was
 * left out can only add what is handed on.
 */
type Way = { met: Set<unknown>; isWhole: boolean; isSure: boolean };
type Answers = { handed: Map<FnNode, { out: Klass | undefined; met: ReadonlySet<unknown> }>; nothing: Set<FnNode> };
const newAnswers = (): [Answers, Answers] => [{ handed: new Map(), nothing: new Set() }, { handed: new Map(), nothing: new Set() }];

export const isFnNode = (n: ts.Node): n is FnNode =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
/** Whether a function reads its `arguments`, in it, its defaults or its arrows: not a member of that name, nor those of a function in it. */
export function usesArguments(fn: FnNode): boolean {
  const visit = (n: ts.Node): boolean => {
    if (ts.isIdentifier(n) && n.text === "arguments") return !((ts.isPropertyAccessExpression(n.parent) || ts.isPropertyAssignment(n.parent) || ts.isMethodDeclaration(n.parent) || ts.isMethodSignature(n.parent) || ts.isPropertySignature(n.parent)) && n.parent.name === n) && !(ts.isBindingElement(n.parent) && n.parent.propertyName === n);
    return !(ts.isFunctionLike(n) && !ts.isArrowFunction(n)) && !!ts.forEachChild(n, visit);
  };
  return !ts.isArrowFunction(fn) && [...fn.parameters, ...(fn.body ? [fn.body] : [])].some(visit);
}

/** The function whose own body `n` is in. */
const homeOf = (n: ts.Node): FnNode | undefined => {
  let p: ts.Node | undefined = n.parent;
  while (p && !isFnNode(p)) p = p.parent;
  return p;
};
export function skipOuter(e: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
    else return e;
  }
}

export const isAsync = (fn: FnNode) => !!ts.getModifiers(fn)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
const PROMISE_TYPES = new Set(["Promise", "PromiseLike"]);
/** Whether it is in a file that has no types. */
export const isJs = (n: ts.Node): boolean => /\.[cm]?jsx?$/.test(n.getSourceFile().fileName);
/** Source text on one line, cut at `max` characters (names in messages). */
export const norm = (n: ts.Node, max = 80): string => {
  const t = n.getText().replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
/** What to do with a function that is put on a ctx (`ctx-wrapper`). */
const MORE = "In Convex that takes turns with what else runs: the order may be another one. Do the rest in the functions that call it, by its name";
const WAITS = "Make it synchronous: its own item says what it waits for";
const UNKNOWN = "Who calls it on that ctx is judged as if it were Convex's, which it may not be. Call it as a function of its own, not as the ctx's";
/** The annotation of the error a `.catch` rewrite catches: Convex typed the rejection reason as any. */
const CAUGHT_TYPE = ": any";
export const LOGICAL = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken]);
/** Array methods that add nothing to the array and hand it to nobody (but its callback's last parameter), with how many parameters leave it out. */
const ARRAY_READS = new Map(Object.entries({ map: 2, flatMap: 2, forEach: 2, filter: 2, some: 2, every: 2, find: 2, findIndex: 2, findLast: 2, findLastIndex: 2, reduce: 3, reduceRight: 3, slice: 0, concat: 0, at: 0, includes: 0, indexOf: 0, lastIndexOf: 0, join: 0, entries: 0, keys: 0, values: 0, pop: 0, shift: 0 }));
export const LOGICAL_ASSIGN = new Set([ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
/** A value that gets into an array after its initializer (`spread`: the elements of `e`), or a use of it that is not followed (`why`). */
type ArrayEntry = { e: ts.Expression; spread: boolean; how: string } | { why: string };
export const isSettle = (n: ts.Node): boolean => {
  if (!ts.isCallExpression(n)) return false;
  const c = skipOuter(n.expression);
  return ts.isPropertyAccessExpression(c) && ["then", "catch", "finally"].includes(c.name.text);
};
/** A `yield` of the function that `n` is in. */
const hasYield = (n: ts.Node): boolean => ts.isYieldExpression(n) || (!ts.isFunctionLike(n) && !!ts.forEachChild(n, (x) => hasYield(x) || undefined));
/** The function type of a callback that returns a Promise: `(x: A) => Promise<B>`, optional or in parentheses too. */
export const promiseFn = (t: ts.TypeNode | undefined): ts.FunctionTypeNode | undefined => {
  if (!t) return undefined;
  if (ts.isParenthesizedTypeNode(t)) return promiseFn(t.type);
  if (ts.isUnionTypeNode(t)) {
    const fns = t.types.filter((x) => x.kind !== ts.SyntaxKind.UndefinedKeyword);
    return fns.length === 1 ? promiseFn(fns[0]) : undefined;
  }
  const promise = (r: ts.TypeNode): boolean => (ts.isUnionTypeNode(r) ? r.types.some(promise) : ts.isParenthesizedTypeNode(r) ? promise(r.type) : ts.isTypeReferenceNode(r) && PROMISE_TYPES.has(r.typeName.getText()));
  return ts.isFunctionTypeNode(t) && promise(t.type) ? t : undefined;
};
/** Whether `n` is written in `of`. */
const isInside = (n: ts.Node, of: ts.Node): boolean => n === of || (!!n.parent && isInside(n.parent, of));
export const promiseReturn = (fn: FnNode) => !!fn.type && ts.isTypeReferenceNode(fn.type) && PROMISE_TYPES.has(fn.type.typeName.getText()) && fn.type.typeArguments?.length === 1;

/**
 * The parameters that a call gives something to, in the order of its arguments: a leading `this: T` is among
 * `fn.parameters`, and no argument is for it. Whatever goes from an argument to its parameter, or back, goes by these.
 */
export function paramsOf(fn: { readonly parameters: ts.NodeArray<ts.ParameterDeclaration> } | undefined): readonly ts.ParameterDeclaration[] {
  if (!fn) return [];
  const first = fn.parameters[0];
  return first && ts.isIdentifier(first.name) && first.name.text === "this" ? fn.parameters.slice(1) : fn.parameters;
}

/** Visits the nodes of a function's own code, its body and the defaults of its parameters: nested functions are not entered. */
export function forEachDirect(fn: FnNode, cb: (n: ts.Node) => void): void {
  const body = fn.body;
  if (!body) return;
  const visit = (n: ts.Node) => {
    cb(n);
    if (isFnNode(n) || ts.isClassLike(n)) return;
    ts.forEachChild(n, visit);
  };
  for (const p of fn.parameters) {
    if (!ts.isIdentifier(p.name)) visit(p.name);
    if (p.initializer) visit(p.initializer);
  }
  if (ts.isBlock(body)) ts.forEachChild(body, visit);
  else visit(body);
}

/** Two branches of one value: a Promise (then an unknown) wins, else synchronous when either branch is. */
function join(a: Klass, b: Klass): Klass {
  if (a.k === "promise") return a;
  if (b.k === "promise") return b;
  if (a.k === "unknown") return a;
  if (b.k === "unknown") return b;
  return a.k === "sync" || b.k === "sync" ? { k: "sync" } : { k: "value" };
}

/** The base of a method chain and its method names: `helper(ctx).withIndex(...).first()` → helper(ctx), [withIndex, first]. `isBase`: a call that is one, though of a member (`H.mergedStream(...)`). */
export function queryBase(e: ts.Expression, isBase?: (x: ts.CallExpression) => boolean): { base: ts.Expression; segs: string[] } {
  const segs: string[] = [];
  for (;;) {
    e = skipOuter(e);
    if (ts.isCallExpression(e) && isBase?.(e)) return { base: e, segs };
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(skipOuter(e.expression))) e = e.expression;
    else if (ts.isPropertyAccessExpression(e)) {
      segs.unshift(e.name.text);
      e = e.expression;
    } else return { base: e, segs };
  }
}

/** How a reference (`x`, `x[i]`) is written: the value of `x = value`, "other" for any other write, undefined for a read. */
export function writeOf(ref: ts.Expression): ts.Expression | "other" | undefined {
  let n: ts.Node = ref;
  while (ts.isParenthesizedExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isSatisfiesExpression(n.parent) || ts.isTypeAssertionExpression(n.parent)) n = n.parent;
  const p = n.parent;
  if (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken ? p.right : "other";
  if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) return "other";
  if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === n) return "other";
  // A destructuring target: `[q] = ...`, `({ q } = ...)`.
  let t: ts.Node = n;
  while (ts.isArrayLiteralExpression(t.parent) || ts.isObjectLiteralExpression(t.parent) || ts.isShorthandPropertyAssignment(t.parent) || ts.isPropertyAssignment(t.parent) || ts.isSpreadElement(t.parent) || ts.isSpreadAssignment(t.parent) || ts.isParenthesizedExpression(t.parent)) t = t.parent;
  if (t !== n && ts.isBinaryExpression(t.parent) && t.parent.left === t && t.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return "other";
  if (t !== n && (ts.isForOfStatement(t.parent) || ts.isForInStatement(t.parent)) && t.parent.initializer === t) return "other";
  return undefined;
}

/**
 * A bare `return` (not awaited) in the try block of a `try` with a `catch`, in the same function. In async code the
 * Promise it returns settles after the try is left, so its rejection skips that catch; once synchronous, the same
 * error is thrown inside the try and the catch runs.
 */
function returnedInTry(e: ts.Node): ts.ReturnStatement | undefined {
  const r = upParens(e).parent;
  if (!ts.isReturnStatement(r)) return undefined;
  for (let p: ts.Node = r; !isFnNode(p) && !ts.isSourceFile(p); p = p.parent) {
    const t = p.parent;
    if (ts.isTryStatement(t) && t.tryBlock === p && t.catchClause) return r;
  }
  return undefined;
}
/** A list that nothing else holds: a literal, or what `.map(f)` gives. */
function isMadeThere(e: ts.Expression): boolean {
  const x = skipOuter(e);
  if (ts.isConditionalExpression(x)) return isMadeThere(x.whenTrue) && isMadeThere(x.whenFalse);
  return ts.isArrayLiteralExpression(x) || (ts.isCallExpression(x) && ts.isPropertyAccessExpression(skipOuter(x.expression)) && ["map", "flatMap"].includes((skipOuter(x.expression) as ts.PropertyAccessExpression).name.text));
}
const isMember = (n: ts.Node): n is ts.PropertyAccessExpression | ts.ElementAccessExpression => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
/** Out of parentheses and casts, which change no value. */
export function outerOf(n: ts.Node): ts.Node {
  while (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isSatisfiesExpression(n.parent) || ts.isTypeAssertionExpression(n.parent)) n = n.parent;
  return n;
}
/** Whether `p` is a `for` that begins with `d`, and its part `n` comes after that: one value of `d` for all the turns. (`for…of` and `for…in` make one for each.) */
export const isForOver = (p: ts.Node, n: ts.Node, d: ts.Node): boolean => ts.isForStatement(p) && !!p.initializer && n !== p.initializer && p.initializer.pos <= d.pos && d.end <= p.initializer.end;
const namesOf = new WeakMap<ts.SourceFile, Map<string, ts.Identifier[]>>();
/** Every identifier `name` in `root`, in the order of the file. A file is gone through once, for all its names. */
export function namesIn(root: ts.Node, name: string): ts.Identifier[] {
  const sf = root.getSourceFile();
  let all = namesOf.get(sf);
  if (!all) {
    const found = (all = new Map<string, ts.Identifier[]>());
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) found.get(n.text)?.push(n) ?? found.set(n.text, [n]);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    namesOf.set(sf, all);
  }
  const names = all.get(name) ?? [];
  return root === sf ? names.slice() : names.filter((n) => n.pos >= root.pos && n.end <= root.end);
}

/** The outermost parenthesized expression around `n` (`n` itself without parentheses). */
function upParens(n: ts.Node): ts.Node {
  while (ts.isParenthesizedExpression(n.parent)) n = n.parent;
  return n;
}

/** The reason a cascade names first: an own await or return before `inside X`. */
const firstBlocker = (c: Candidate): Blocker | undefined => c.blockers.find((b) => !b.why.startsWith("inside ")) ?? c.blockers[0];
const verbOf = (b: Blocker) => (b.why.startsWith("inside ") ? "is inside" : b.why.slice(0, b.why.indexOf(" ")));

/** The `await` whose operand is `e` (through parentheses). */
function awaitOf(e: ts.Node): ts.AwaitExpression | undefined {
  const p = upParens(e).parent;
  return ts.isAwaitExpression(p) ? p : undefined;
}
/** `const x = await ...` (no annotation, a plain name): the declaration an awaited value is held in. */
function constOfAwait(aw: ts.AwaitExpression | undefined): ts.VariableDeclaration | undefined {
  if (!aw) return undefined;
  const n = upParens(aw);
  const p = n.parent;
  if (ts.isVariableDeclaration(p) && p.initializer === n && !p.type && ts.isIdentifier(p.name) && ts.isVariableDeclarationList(p.parent) && p.parent.flags & ts.NodeFlags.Const) return p;
  return undefined;
}
/** A WebCrypto algorithm: `"NAME"` or `{ name: "NAME" }` (names compare case-insensitively, as WebCrypto does). */
function isAlgo(e: ts.Expression | undefined, name: string): boolean {
  if (!e) return false;
  const x = skipOuter(e);
  if (ts.isStringLiteralLike(x)) return x.text.toUpperCase() === name;
  if (!ts.isObjectLiteralExpression(x) || x.properties.length !== 1) return false;
  const p = x.properties[0]!;
  return ts.isPropertyAssignment(p) && propName(p) === "name" && ts.isStringLiteralLike(p.initializer) && p.initializer.text.toUpperCase() === name;
}
/** What a property (or a binding's key) is called, however it is written: `name`, `"name"` or `["name"]`; undefined when it is computed. */
export const keyOf = (name: ts.Node | undefined): string | undefined => {
  if (name && ts.isComputedPropertyName(name)) return ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined;
  return name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : undefined;
};
const propName = (p: ts.ObjectLiteralElementLike): string | undefined => keyOf(p.name);
/** The member that an object gets under a name, unless a spread or a computed key after it may give it another. */
export function lastOf(o: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined {
  const p = o.properties.findLast((x) => ts.isSpreadAssignment(x) || [undefined, name].includes(propName(x)));
  return p && !ts.isSpreadAssignment(p) && propName(p) === name ? p : undefined;
}
const handlerIn = (def: ts.ObjectLiteralExpression) => lastOf(def, "handler");
/** A node that is only a type: `class A extends make(x)` has an expression there, which runs. */
export function isTypeOnly(n: ts.Node): boolean {
  return ts.isTypeNode(n) && !(ts.isExpressionWithTypeArguments(n) && ts.isHeritageClause(n.parent) && n.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(n.parent.parent));
}
/** Inside a type (`typeof f`, an annotation): a reference that names a declaration, never calls it. */
export function inType(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if (isTypeOnly(p)) return true;
    if (ts.isStatement(p) || isFnNode(p)) return false;
  }
  return false;
}
/** `base`, or `base2`, `base3`... : the first not a word of any of `texts`. */
function fresh(base: string, texts: string[]): string {
  const used = (n: string) => texts.some((t) => new RegExp(`(^|[^\\w$])${n.replace(/\$/g, "\\$")}($|[^\\w$])`).test(t));
  let n = base;
  for (let i = 2; used(n); i++) n = `${base}${i}`;
  return n;
}
/** Why a WebCrypto call stays a Promise. */
function cryptoWhy(method: string, call: ts.CallExpression): string {
  const [first] = call.arguments;
  const what = `\`crypto.subtle.${method}(${first ? `${norm(first, 30)}, …` : ""})\``;
  const other = method === "digest" ? ["SHA-1", "SHA-384", "SHA-512", "MD5"].find((name) => isAlgo(first, name)) : undefined;
  if (other) return `${what} (WebCrypto is asynchronous, and Ember has no synchronous ${other}, only \`sha256\`: hash in an action, and give what it answers to a mutation)`;
  return `${what} (WebCrypto is asynchronous: \`sha256\` and \`hmacSha256\` replace only a SHA-256 digest or an HMAC-SHA-256 signature, of what is typed as bytes, that is awaited or returned there)`;
}
/** `check(ctx as any)`, or the use itself: `RULES`. */
export const useText = (at: ts.Node): string => {
  const up = outerOf(at).parent;
  return norm(ts.isCallExpression(up) || ts.isPropertyAccessExpression(up) ? up : at, 40);
};
/** What the app's Better Auth component changes in the analysis (better-auth.ts). */
export interface AuthHooks {
  /** Code of the functions that build Better Auth's options and instance: it leaves the functions directory. */
  owns(n: ts.Node): boolean;
  /** The component's `GenericCtx` type: a ctx of queries, mutations and actions. */
  isGenericCtx(name: ts.Identifier): boolean;
  /** What a call of the component's client is once converted (undefined: another call). */
  classify(e: ts.CallExpression): Klass | undefined;
  /** The handlers of `createClient({ triggers })`, which run in the mutation that writes, and the call each is given to. */
  readonly triggerCalls: ReadonlyMap<FnNode, ts.CallExpression>;
  /** The component's calls that other code replaces (`authCompat.ts`'s, which fails by itself in an action). */
  readonly converted: ReadonlySet<ts.Node>;
}

/** One function registered on each of a list of tables (`registerLoop`). */
export interface RegisterLoop {
  /** `for (const table of over) …`, or `over.forEach(…);`. */
  loop: ts.Statement;
  over: ts.Expression;
  /** The function that registers: `(table) => triggers.register(table, fn)`. (None: the loop does.) */
  make?: ts.ArrowFunction | ts.FunctionDeclaration;
  tables: readonly string[];
  /** The constants that the loop has them of. */
  lists: readonly ts.VariableDeclaration[];
  /** The others that its condition asks: `if (!SKIP.includes(table))`. */
  asks: readonly ts.VariableDeclaration[];
}
interface LoopAt {
  loop: ts.Statement;
  over: ts.Expression;
  each?: ts.VariableDeclaration | ts.ParameterDeclaration;
  where?: Where;
}
/** `if (is) watch(table)`, or `if (is) continue; watch(table)`: for those of which it is not so. */
export interface Where {
  is: ts.Expression;
  isNot: boolean;
}
/** What keeps a `Triggers` as it is: a use of it that is not converted, or what is not read of the list that a loop goes over. */
interface Unmoved {
  at: ts.Node;
  loop?: LoopAt;
  why?: string;
}

/** `T` of the `Promise<T>` a type names. */
export function promiseText(t: ts.TypeNode | undefined): string | undefined {
  if (!t) return undefined;
  if (ts.isParenthesizedTypeNode(t)) return promiseText(t.type);
  if (ts.isUnionTypeNode(t)) return t.types.map((x) => promiseText(x)).find(Boolean);
  return ts.isTypeReferenceNode(t) && PROMISE_TYPES.has(t.typeName.getText()) && t.typeArguments?.length === 1 ? t.typeArguments[0]!.getText() : undefined;
}

/** Whether `undefined` is one of the values of a type, as it is written: what `.get(key)` gives needs no cast to it. */
const EMPTY_TYPES = new Set(["undefined", "void", "any", "unknown"]);
const mayBeEmpty = (type: string | undefined): boolean => !!type?.split("|").some((t) => EMPTY_TYPES.has(t.trim()));
/** What stands before `cache.has(key)` in the place of the test `n` of `get`: `cache?.has(key)` may be `undefined`, which only a condition takes for `false`. */
const asksHas = (n: ts.Expression, isMissing: boolean, get: ts.Expression): string => (isMissing ? "!" : ts.isOptionalChain(get) && !isCondition(n) ? "!!" : "");

const OTHERS = "not only queries and mutations may call it";
const ALWAYS_TRUE = "`ctx.auth.getUserIdentity()` is a Promise, always truthy without its `await`";
/** `export default` on a declaration. */
const isDefaultExport = (n: ts.Node): boolean => !!ts.getModifiers(n as ts.HasModifiers)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

export class Analysis {
  readonly checker: ts.TypeChecker;
  private indexed: References | undefined;
  private wraps: Wrapped | undefined;
  readonly candidates = new Map<FnNode, Candidate>();
  /** Handlers of actions and httpActions (never touched). */
  readonly actionHandlers = new Set<FnNode>();
  /** Symbols bound to a ctx path (`ctx`, `ctx.db`, `ctx.auth`...). */
  readonly roots = new Map<ts.Symbol, string[]>();
  /** Candidates that end synchronous. */
  readonly sync = new Set<FnNode>();
  /** convex-helpers trigger registrations: `<triggers>.register("table", fn)`. */
  readonly triggerRegistrations: Array<{ call: ts.CallExpression; table: string; fn: FnNode | null; registry: ts.Symbol; loop?: RegisterLoop }> = [];
  private readonly triggers: Array<{ table: string; fn: FnNode | undefined }> = [];
  /** The triggers that a write to `table` may fire (undefined: one that is not a function the analysis can see). */
  triggersOf(table: string): Array<FnNode | undefined> {
    return this.triggers.filter((t) => t.table === table || t.table === "*" || table === "*").map((t) => t.fn);
  }
  /** There may be triggers that the analysis does not read. */
  unknownTrigger(): void {
    this.triggers.push({ table: "*", fn: undefined });
    this.unreadTriggers = true;
  }
  /** `unknownTrigger` was called: a file that is left out may register some. */
  unreadTriggers = false;
  /** Whether it is known that a write to `table` fires one. */
  hasTriggers(table: string): boolean {
    return table !== "*" && this.triggers.some((t) => t.table === table);
  }
  readonly findings: Finding[] = [];
  /** The finding `reportBlocked` made for each candidate that stays async (for the root-cause report). */
  readonly findingOf = new Map<Candidate, Finding>();
  /** The items of functions that stay async only because of who may call them. */
  readonly unseenItems = new Map<Finding, FnNode>();
  private readonly nodeOf = new WeakMap<Finding, ts.Node>();
  /**
   * Report only (roots.ts): classify without asking the checker for the type of an expression, which would type-check
   * function bodies the fixed point never needed (memory). `byDeclaration` reads the declared annotation instead.
   */
  typeless = false;
  /** The synchronous copies to add, by the mixed-ctx helper they copy (`planTwins`). */
  readonly twins = new Map<FnNode, Twin>();
  /** The copies that each file declares or names, and where it names them. */
  private readonly twinsIn = lazy(() => {
    const out = new Map<ts.SourceFile, Map<Twin, Twin["refs"]>>();
    const of = (n: ts.Node, t: Twin): Twin["refs"] => {
      const sf = n.getSourceFile();
      const all = out.get(sf) ?? new Map<Twin, Twin["refs"]>();
      const refs = all.get(t) ?? [];
      out.set(sf, all.set(t, refs));
      return refs;
    };
    for (const t of this.twins.values()) {
      of(t.c.node, t);
      for (const r of t.refs) of(r.id, t).push(r);
    }
    return out;
  });
  /** Set before `run` in an app that uses `@convex-dev/better-auth`. */
  auth: AuthHooks | undefined;
  /** Promises held before they are awaited. */
  readonly held = new Held(this);
  /** Caches of them, and what module-level variables keep of the database. */
  readonly components = new ComponentCalls(this);
  readonly total = new Total(this);
  readonly caches = new Caches(this, this.held);
  readonly program: ts.Program;
  /** Files of the app (absolute paths), not `_generated` nor node_modules. */
  readonly files: ReadonlySet<string>;
  /** A file's path in the output, relative to the functions folder. */
  readonly rel: (file: string) => string;
  /** What a file is called to a person: the original of a copy (outside.ts), else `rel`. */
  readonly name: (file: string) => string;

  /** The claims of the user's row that the app's own `ember.claims` returns (identity.ts). */
  replacedClaims: ReadonlySet<string> = new Set();

  /** The functions folder. */
  folder = "";
  /** What only tests use, which is not in the program (test-files.ts). */
  tests: Tests | undefined;

  constructor(program: ts.Program, files: ReadonlySet<string>, rel: (file: string) => string, name = rel) {
    this.program = program;
    this.files = files;
    this.rel = rel;
    this.name = name;
    this.checker = inOrder(program);
  }

  // ---------------------------------------------------------------------------------------------- symbols

  symbolOf(n: ts.Node): ts.Symbol | undefined {
    // `{ x }`: the value, not the property, also when it is asked of the name.
    const p = ts.isIdentifier(n) && n.parent && ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? n.parent : n;
    if (this.symbols.has(p)) return this.symbols.get(p);
    const s = ts.isShorthandPropertyAssignment(p) ? this.checker.getShorthandAssignmentValueSymbol(p) : this.checker.getSymbolAtLocation(p);
    this.symbols.set(p, s);
    return s;
  }
  private readonly symbols = new Map<ts.Node, ts.Symbol | undefined>();
  /** The declaration a name refers to, through imports (undefined when it does not resolve). */
  declOf(n: ts.Node): ts.Declaration | undefined {
    if (this.decls.has(n)) return this.decls.get(n);
    const d = this.resolve(n);
    this.decls.set(n, d);
    return d;
  }
  private readonly decls = new Map<ts.Node, ts.Declaration | undefined>();
  private resolve(n: ts.Node): ts.Declaration | undefined {
    let s = this.symbolOf(n);
    if (s && s.flags & ts.SymbolFlags.Alias) {
      try {
        s = this.checker.getAliasedSymbol(s);
      } catch {
        return undefined;
      }
    }
    const d = s?.valueDeclaration ?? s?.declarations?.[0];
    return this.cut.size && d && this.isCut(d) ? undefined : d;
  }
  /** The functions where a chain of them is cut that is too long to follow (chains.ts): their names say nothing of what they are. */
  cut: ReadonlyMap<FnNode, unknown> = new Map();
  private isCut(d: ts.Declaration): boolean {
    const f = isFnNode(d) ? d : (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) && d.initializer ? skipOuter(d.initializer) : undefined;
    return !!f && isFnNode(f) && this.cut.has(f);
  }
  /** Where the loops over files and functions are: what throws there is a fault with that file, which can be left out (left-out.ts). */
  at: ts.Node | undefined;
  /** Runs `run` on each of `all`, with `at` where it is: a throw names that file. (What asked for it is `at` again after it.) */
  each<T>(all: Iterable<T>, at: (x: T) => ts.Node, run: (x: T) => void): void {
    const before = this.at;
    for (const x of all) {
      this.at = at(x);
      run(x);
    }
    this.at = before;
  }
  /** The same for the files of the program: those that are converted, or those `of` names. */
  eachFile(run: (sf: ts.SourceFile) => void, of = (sf: ts.SourceFile): boolean => this.files.has(sf.fileName)): void {
    this.each(this.program.getSourceFiles().filter(of), (sf) => sf, run);
  }
  /** `Promise.<name>(...)` → `<name>`: of the language's `Promise`, not of one that the app has, or imports, under that name. */
  promiseStatic(e: ts.Expression): string | undefined {
    const x = skipOuter(e);
    const c = ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
    const on = c && ts.isPropertyAccessExpression(c) ? skipOuter(c.expression) : undefined;
    return on && ts.isIdentifier(on) && on.text === "Promise" && this.isGlobal(on) ? (c as ts.PropertyAccessExpression).name.text : undefined;
  }
  inProject(n: ts.Node): boolean {
    return this.files.has(n.getSourceFile().fileName);
  }
  /**
   * `{ module, name }` of an imported binding (`import { a as b } from "m"`: b → { m, a }), or of `ns.name`. One of
   * convex-helpers is itself also when the app imports it through a module of its own that exports it again.
   */
  importOf(e: ts.Expression): { module: string; name: string } | undefined {
    e = skipOuter(e);
    const direct = this.namedImport(e);
    const outside = direct?.module.startsWith(".") ? this.exportOf(e) : undefined;
    return outside?.module.startsWith("convex-helpers/") ? outside : direct;
  }
  /** The module outside the app, and the name there, that an imported name stands for, through the app's own barrels. */
  exportOf(e: ts.Expression): { module: string; name: string } | undefined {
    const x = skipOuter(e);
    if (ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression)) {
      const ns = this.symbolOf(x.expression)?.declarations;
      return ns?.length === 1 && ts.isNamespaceImport(ns[0]!) ? this.originOf(ns[0]!.parent.parent.moduleSpecifier, x.name.text) : undefined;
    }
    const d = ts.isIdentifier(x) ? this.symbolOf(x)?.declarations : undefined;
    return d?.length === 1 ? this.importedAs(d[0]!, 0) : undefined;
  }
  private importedAs(d: ts.Declaration, depth: number): { module: string; name: string } | undefined {
    if (ts.isImportSpecifier(d)) return this.originOf(d.parent.parent.parent.moduleSpecifier, (d.propertyName ?? d.name).text, depth);
    // (`export { query as default }` of the app's own. The default of a package is not a name of it.)
    return ts.isImportClause(d) && this.moduleOf(d.parent.moduleSpecifier) ? this.originOf(d.parent.moduleSpecifier, "default", depth) : undefined;
  }
  /** The file of the app that a specifier names. */
  moduleOf(spec: ts.Expression): ts.SourceFile | undefined {
    const sf = this.checker.getSymbolAtLocation(spec)?.valueDeclaration;
    return sf && ts.isSourceFile(sf) && this.files.has(sf.fileName) ? sf : undefined;
  }
  /** What `name` of a module is, outside the app. */
  originOf(spec: ts.Expression, name: string, depth = 0): { module: string; name: string } | undefined {
    const mod = this.checker.getSymbolAtLocation(spec);
    const sf = this.moduleOf(spec);
    if (!mod || !sf) return ts.isStringLiteral(spec) ? { module: spec.text, name } : undefined;
    if (depth > 32) return undefined;
    const own = mod.exports?.get(ts.escapeLeadingUnderscores(name))?.declarations;
    if (own) {
      const d = own[0]!;
      if (own.length !== 1 || !ts.isExportSpecifier(d)) return undefined;
      const inner = d.propertyName ?? d.name;
      if (d.parent.parent.moduleSpecifier) return this.originOf(d.parent.parent.moduleSpecifier, inner.text, depth + 1);
      const local = this.checker.getExportSpecifierLocalTargetSymbol(d)?.declarations;
      return local?.length === 1 ? this.importedAs(local[0]!, depth + 1) : undefined;
    }
    // Of several `export *`, the one that has it. (One that is not there, as `_generated` may be, has any name.)
    const stars = sf.statements.filter((s): s is ts.ExportDeclaration => ts.isExportDeclaration(s) && !s.exportClause && !!s.moduleSpecifier);
    const all = stars.flatMap((s) => {
      const of = this.checker.getSymbolAtLocation(s.moduleSpecifier!);
      const isThere = stars.length === 1 || !of || !!this.moduleOf(s.moduleSpecifier!) || this.checker.getExportsOfModule(of).some((x) => x.name === name);
      return (isThere && this.originOf(s.moduleSpecifier!, name, depth + 1)) || [];
    });
    return all.length === 1 ? all[0] : all.find((x) => isServerModule(x.module) && Object.hasOwn(BUILDERS, x.name));
  }
  private namedImport(e: ts.Expression): { module: string; name: string } | undefined {
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
      const ns = this.symbolOf(e.expression)?.declarations?.[0];
      if (ns && ts.isNamespaceImport(ns)) return { module: (ns.parent.parent.moduleSpecifier as ts.StringLiteral).text, name: e.name.text };
      return undefined;
    }
    if (!ts.isIdentifier(e)) return undefined;
    const d = this.symbolOf(e)?.declarations?.[0];
    if (d && ts.isImportSpecifier(d)) return { module: (d.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text, name: (d.propertyName ?? d.name).text };
    return undefined;
  }
  /**
   * The function a callee or handler expression names (in the project): the first, when it may be another (`declaredAs`).
   * No answer means "not known": that it is given another value (`reassigned`), that the shared one stays where its copy does
   * not reach. Never "not the app's", nor "there is nothing to look at": what is decided by it must refuse, or have an item.
   */
  functionOf(e: ts.Expression): FnNode | undefined {
    return this.found(e, false);
  }
  /**
   * The function that is written for it, also where a member may be given another later (member-writes.ts): for who asks for that
   * itself (module-state.ts, `isReplaced`), or looks at what is written there and has no item where nothing is found.
   */
  writtenFn(e: ts.Expression): FnNode | undefined {
    return this.found(e, true);
  }
  private found(e: ts.Expression, asWritten: boolean): FnNode | undefined {
    e = skipOuter(e);
    if (isFnNode(e)) return e;
    const f = this.made(e, 0, asWritten);
    return f && this.candidates.get(f)?.mixed && !this.reachesCopy(e) ? undefined : f;
  }
  /**
   * The same, of a member that may be another (member-writes.ts): the one that is declared there, and in `more` whether an object
   * that goes by the same type has its own. For who looks itself at what is put there: `functionOf` says that it is not known.
   */
  declaredFn(e: ts.Expression): { f: FnNode; more: boolean } | undefined {
    const x = skipOuter(e);
    const f = this.functionOf(x);
    const d = !f && ts.isPropertyAccessExpression(x) ? this.declOf(x.name) : undefined;
    const again = d && this.memberWrites.of(d);
    const own = again ? this.fnOfDecl(d) : f;
    return own && { f: own, more: !!again?.hasOther };
  }
  /**
   * Every function that a call of `e` may run, for who must not miss one: `functionOf`, what a callback parameter is given, those of
   * a record, and those that a member may be (`declaredFn`). None where nothing says that it is the app's; undefined when it is, and
   * one of them is not seen.
   */
  mayRun(e: ts.Expression): readonly FnNode[] | undefined {
    const x = skipOuter(e);
    const f = this.functionOf(x);
    const all = f ? [f] : (this.handedTo(x) ?? this.heldAt(x));
    const d = !all && ts.isPropertyAccessExpression(x) ? this.declOf(x.name) : undefined;
    return all ?? (d && this.memberWrites.of(d) ? this.memberWrites.insteadOf(d) : []);
  }
  /**
   * Whether what `e` names is replaced by the synchronous copy, where `e` is a helper that actions call too: its own name is,
   * and a use of it inside a function that converts. `R.open` of `const R = { open: check }` is not: `check` there is the
   * one that actions call, which stays async.
   */
  private reachesCopy(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (depth > 8) return false;
    const name = ts.isPropertyAccessExpression(x) ? x.name : ts.isIdentifier(x) ? x : undefined;
    const d = name && this.declOf(name);
    if (this.fnOfDecl(d)) return true;
    if (ts.isPropertyAccessExpression(x)) return this.reachesCopy(x.expression, depth + 1);
    if (d) {
      const v = ts.isBindingElement(d) ? d.parent.parent : d;
      return ts.isVariableDeclaration(v) && !!v.initializer && this.reachesCopy(v.initializer, depth + 1);
    }
    const f = ts.isCallExpression(x) ? this.made(x.expression) : fnOf(x);
    return !!f && this.sync.has(f);
  }
  /**
   * Whether what is called may be a function of the app. `functionOf` has no answer for one that is assigned again, or that is
   * found by a key, or is a parameter: that says it is not known, not that it is a package's.
   */
  mayBeOwn(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (!ts.isIdentifier(x) && !ts.isPropertyAccessExpression(x)) return true;
    const d = this.declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
    return !!d && this.inProject(d);
  }
  /** The declarations of a name: one, or one per member of a union or an intersection (overloads count as one). */
  declaredAs(name: ts.Node): ts.Declaration[] {
    const out: ts.Declaration[] = [];
    let s = this.symbolOf(name);
    if (s && s.flags & ts.SymbolFlags.Alias) s = this.checker.getAliasedSymbol(s);
    for (const d of s?.declarations ?? []) if (!ts.isModuleDeclaration(d) && !ts.isTypeAliasDeclaration(d) && !ts.isInterfaceDeclaration(d) && !out.some((o) => o.parent === d.parent)) out.push(d);
    return out;
  }
  /** Whether a variable, a parameter or a function is given another value after its declaration. */
  reassigned(d: ts.Declaration): boolean {
    if (!(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d) || ts.isFunctionDeclaration(d))) return false;
    if (ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const) return false;
    return this.references.isWritten(d);
  }
  /** Every use of a `const`; null when the module that exports it is taken whole. */
  constUses(d: ts.VariableDeclaration): readonly ts.Identifier[] | null {
    return this.references.exposed(d) ? null : this.references.of(d);
  }
  /** Whether nothing reads what a call gives: `await Promise.all(list);`. */
  private isDropped(n: ts.Node): boolean {
    let x = outerOf(n).parent;
    if (ts.isAwaitExpression(x)) x = outerOf(x).parent;
    return ts.isExpressionStatement(x) || ts.isVoidExpression(x);
  }
  /** What lets an `await` go (awaits.ts), once the functions that are synchronous are known. */
  private awaits!: Awaits;
  /** The calls that are not awaited where they are made (started.ts). */
  readonly started = new StartedCalls(this);
  /** Where the value of an `async function*` is read (generators.ts). */
  readonly generators = new Generators(this);
  /** The parameters that are given a query (given-queries.ts). */
  readonly givenQueries = new GivenQueries(this);
  /** What triggers do with `ctx.innerDb` (inner-db.ts); from the end of step 1. */
  readonly innerDb = new InnerDb(this);
  readonly written = new WrittenTypes(this);
  /** The members that are given another function after their declaration (member-writes.ts). */
  private readonly memberWrites = new MemberWrites(this);
  /** The function that is written for the member `e`, where only a `Proxy` may give another: for who asks what that gives (touches.ts). */
  behindProxy(e: ts.PropertyAccessExpression): FnNode | undefined {
    const d = this.declOf(e.name);
    return d && this.memberWrites.of(d)?.isProxied ? this.writtenFn(e) : undefined;
  }
  /** The builders whose handler a function is (`query`, a custom one). */
  private readonly builders = new Map<FnNode, ts.Expression[]>();
  builtOver(f: FnNode): readonly ts.Expression[] {
    return this.builders.get(f) ?? [];
  }
  /** Why a call that waits is not followed: what runs has no body here, or is assigned again. */
  private unfollowed(e: ts.CallExpression, k: Klass): Klass {
    const x = skipOuter(e.expression);
    const d = ts.isIdentifier(x) || ts.isPropertyAccessExpression(x) ? this.declOf(ts.isPropertyAccessExpression(x) ? x.name : x) : undefined;
    if (!d || !this.inProject(d)) return k;
    if (isFnNode(d) && !this.fnOfDecl(d)) return { k: "promise", why: `\`${this.nameOf(d)}\` (${this.where(d)}), whose declaration has no body: what runs is not seen`, root: { kind: "async-function", at: e, decl: d } };
    const again = this.reassigned(d) ? { at: d } : this.memberWrites.of(d);
    const what = again?.isAnother ? "whose function may be another: an object that goes by the same type has its own" : "whose function is assigned again";
    if (again) return { ...k, why: `\`${norm(e, 60)}\`, ${what} (${this.where(again.at)})`, io: false };
    // `for (const one of fleet) one.berth = still;`, and `one.berth.crane.lift(id)` later.
    const stop = this.callers.records.stopOf(x);
    return stop ? { ...k, why: `${k.why}, whose function may be another: what it is a member of is changed, or goes out of sight, at \`${norm(stop, 40)}\` (${this.where(stop)})` } : k;
  }
  private readonly others = new Map<ts.PropertyAccessExpression, readonly FnNode[]>();
  /**
   * What else `x` may be, which its type says is the member `f` of the object that a factory gives: of
   * `lent(ctx, { may: { lent: far } })`, where the helper says `given: { may?: ReturnType<typeof rules> }`.
   */
  private othersAt(x: ts.PropertyAccessExpression, f: FnNode): readonly FnNode[] {
    const on = skipOuter(x.expression);
    if (this.typeless || !ts.isObjectLiteralExpression(ts.isPropertyAssignment(f.parent) ? f.parent.parent : f.parent) || !(ts.isIdentifier(on) || ts.isPropertyAccessExpression(on))) return [];
    let all = this.others.get(x);
    if (!all) this.others.set(x, (all = this.callers.records.calledAt(x)?.filter((g) => g !== f) ?? []));
    return all;
  }
  isOverloaded(fn: FnNode): boolean {
    return this.overloads(fn).length > 0;
  }
  /** The other declarations of a function or a method in the same place: its overloads. */
  private overloads(fn: FnNode): FnNode[] {
    const name = ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) ? fn.name : undefined;
    const all = name ? this.checker.getSymbolAtLocation(name)?.declarations : undefined;
    return (all ?? []).filter((x): x is FnNode => x !== fn && x.parent === fn.parent && isFnNode(x));
  }
  /** The function `e` gives: one by name, or one that another returns (`loader(ctx)`, a `const` of it, one of the object it returns). */
  private made(e: ts.Expression, depth = 0, asWritten = false): FnNode | undefined {
    const x = skipOuter(e);
    if (depth > 6) return undefined;
    if (isFnNode(x)) return x;
    if (ts.isIdentifier(x)) {
      const d = this.declOf(x);
      if (d && this.reassigned(d)) return undefined;
      const f = this.fnOfDecl(d);
      if (f || !d || !this.inProject(d)) return f;
      if (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent) && !d.initializer && !d.dotDotDotToken) {
        // `const { user } = loaders(ctx)`.
        const v = d.parent.parent;
        const key = keyOf(d.propertyName ?? d.name);
        return key && ts.isVariableDeclaration(v) && v.initializer ? this.member(v.initializer, key, depth + 1, asWritten) : undefined;
      }
      return ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.initializer && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const && ts.isCallExpression(skipOuter(d.initializer)) ? this.made(d.initializer, depth + 1, asWritten) : undefined;
    }
    if (ts.isPropertyAccessExpression(x)) {
      const d = this.declOf(x.name);
      const f = this.fnOfDecl(d);
      return f ? (!asWritten && this.memberWrites.of(d!) ? undefined : f) : this.member(x.expression, x.name.text, depth + 1, asWritten);
    }
    const r = ts.isCallExpression(x) ? this.returnedBy(x, depth, asWritten) : undefined;
    return r && this.made(r, depth + 1, asWritten);
  }
  /** The one expression a call of a plain project function returns. */
  private returnedBy(call: ts.CallExpression, depth: number, asWritten = false): ts.Expression | undefined {
    const f = this.made(call.expression, depth + 1, asWritten);
    const rs = f && !isAsync(f) && !this.builderKind(call.expression) ? this.returnsOf(f) : [];
    return rs.length === 1 ? (rs[0] ?? undefined) : undefined;
  }
  /** The function under `key` in the object literal `e` gives. */
  private member(e: ts.Expression, key: string, depth: number, asWritten = false): FnNode | undefined {
    const x = skipOuter(e);
    if (depth > 6) return undefined;
    if (ts.isObjectLiteralExpression(x)) {
      // (A spread, or a name that is computed, may give it another.)
      const p = x.properties.some((q) => ts.isSpreadAssignment(q) || keyOf(q.name) === undefined) ? undefined : x.properties.filter((q) => keyOf(q.name) === key).pop();
      if (!p) return undefined;
      return ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? this.made(p.initializer, depth + 1, asWritten) : ts.isShorthandPropertyAssignment(p) ? this.made(p.name, depth + 1, asWritten) : undefined;
    }
    if (ts.isIdentifier(x)) {
      const d = this.constDecl(x);
      return d && this.isOnlyRead(d, asWritten) ? this.member(d.initializer!, key, depth + 1, asWritten) : undefined;
    }
    const r = ts.isCallExpression(x) ? this.returnedBy(x, depth, asWritten) : undefined;
    return r && this.member(r, key, depth + 1, asWritten);
  }
  private readonly onlyRead = { found: new Map<ts.Node, boolean>(), written: new Map<ts.Node, boolean>() };
  /**
   * Whether an object keeps the members it was written with: every use of the name that holds it reads one of them, or gives
   * the object to a name, or to a function of the project, that does no more. Anything else may put another function there.
   */
  private isOnlyRead(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement, asWritten: boolean): boolean {
    const known = asWritten ? this.onlyRead.written : this.onlyRead.found;
    const hit = known.get(d);
    if (hit !== undefined) return hit;
    known.set(d, true); // (given to itself: what its other uses are)
    const named = (name: ts.BindingName | undefined, to: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement): boolean =>
      !!name && (ts.isIdentifier(name) ? this.isOnlyRead(to, asWritten) : ts.isObjectBindingPattern(name) && name.elements.every((b) => !b.dotDotDotToken && ts.isIdentifier(b.name)));
    /** Handed to a function of the project as one of its arguments, or as a field of one. */
    const handed = (arg: ts.Expression, key?: string): boolean => {
      const call = arg.parent;
      if (!ts.isCallExpression(call) || call.expression === arg) return false;
      const callee = skipOuter(call.expression);
      if (key === undefined && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Object" && this.isGlobal(callee.expression)) return ["keys", "values", "entries", "freeze"].includes(callee.name.text);
      const f = this.made(callee, 0, asWritten);
      const p = f && paramsOf(f)[call.arguments.indexOf(arg)];
      if (!p || p.dotDotDotToken || p.initializer || call.arguments.some(ts.isSpreadElement)) return false;
      if (key === undefined) return named(p.name, p);
      const b = ts.isObjectBindingPattern(p.name) && !p.name.elements.some((q) => q.dotDotDotToken) ? p.name.elements.filter((q) => keyOf(q.propertyName ?? q.name) === key) : undefined;
      return !!b && b.every((q) => named(q.name, q));
    };
    const read = (e: ts.Expression): boolean => {
      const x = outer(e);
      const p = x.parent;
      if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) {
        const at = outer(p);
        if (writeOf(at) !== undefined || ts.isDeleteExpression(at.parent)) return false;
        // (`R.rules.open = other`: an object in it is read as this one is.)
        const t = this.checker.getTypeAtLocation(p);
        return t.getCallSignatures().length > 0 || read(p);
      }
      if (ts.isVariableDeclaration(p) && p.initializer === x) return named(p.name, p);
      if (ts.isSpreadAssignment(p) || ts.isTypeOfExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isIfStatement(p) || ts.isExpressionStatement(p)) return true;
      if (ts.isConditionalExpression(p)) return p.condition === x;
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
        const key = keyOf(p.name);
        return key !== undefined && handed(outer(p.parent), key);
      }
      return ts.isCallExpression(p) && handed(x);
    };
    const st = ts.isVariableDeclaration(d) ? d.parent.parent : undefined;
    const local = this.refsOf(d);
    const ok = !local.some((n) => ts.isExportAssignment(n.parent)) && (st && ts.isVariableStatement(st) && ts.isSourceFile(st.parent) ? this.everywhere(d) : local).every((n) => read(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n));
    known.set(d, ok);
    return ok;
  }
  private readonly useCache = new Map<FnNode, ts.Expression[] | null>();
  /**
   * Where a function is used, as an expression that is called or handed over: by its name, and as what `loader(ctx)`
   * returns it in (`const load = loader(ctx)`, `loaders.user`). Null when some use cannot be followed.
   */
  usesOf(fn: FnNode): ts.Expression[] | null {
    const hit = this.useCache.get(fn);
    if (hit !== undefined) return hit;
    this.useCache.set(fn, null); // (a function that returns itself)
    const out: ts.Expression[] = [];
    const seen = new Set<ts.Node>();
    let ok = true;
    const lost = () => void (ok = false);
    const calls = (f: FnNode, go: (call: ts.CallExpression) => void): void => {
      const uses = isAsync(f) ? null : this.usesOf(f);
      if (!uses) return lost();
      for (const u of uses) ts.isCallExpression(u.parent) && u.parent.expression === u ? go(u.parent) : lost();
    };
    const refs = (d: ts.VariableDeclaration | ts.BindingElement, go: (r: ts.Expression) => void): void => {
      const st = ts.isVariableDeclaration(d) ? d.parent.parent : undefined;
      if (st && ts.isVariableStatement(st) && ts.getModifiers(st)?.length) return lost();
      for (const r of this.refsOf(d)) go(r);
    };
    const flow = (e: ts.Expression): void => {
      const x = outer(e);
      if (seen.has(x)) return;
      seen.add(x);
      const p = x.parent;
      if (ts.isCallExpression(p)) return void out.push(x);
      if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return this.declName(fn) === p.name ? undefined : refs(p, flow);
      if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) {
        const f = ts.isArrowFunction(p) ? p : fnOf(p);
        return f ? calls(f, flow) : lost();
      }
      if ((ts.isPropertyAssignment(p) && p.initializer === x) || ts.isShorthandPropertyAssignment(p)) {
        const key = keyOf(p.name);
        return key ? object(p.parent, key) : lost();
      }
      if (ts.isExpressionStatement(p)) return;
      lost();
    };
    const object = (e: ts.Expression, key: string): void => {
      const x = outer(e);
      if (seen.has(x)) return;
      seen.add(x);
      const p = x.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === x) return p.name.text === key ? flow(p) : undefined;
      if (ts.isVariableDeclaration(p)) {
        if (ts.isIdentifier(p.name)) return refs(p, (r) => object(r, key));
        if (!ts.isObjectBindingPattern(p.name)) return lost();
        for (const b of p.name.elements) {
          if (b.dotDotDotToken) lost();
          else if (keyOf(b.propertyName ?? b.name) === key) ts.isIdentifier(b.name) ? refs(b, flow) : lost();
        }
        return;
      }
      if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) {
        const f = ts.isArrowFunction(p) ? p : fnOf(p);
        return f ? calls(f, (c) => object(c, key)) : lost();
      }
      lost();
    };
    if (this.declName(fn)) {
      const named = this.refsTo(fn);
      if (!named) lost();
      else for (const r of named) if (!inType(r)) flow(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
    } else if (ts.isFunctionDeclaration(fn)) lost();
    else if (ts.isMethodDeclaration(fn)) {
      const key = keyOf(fn.name);
      if (key && ts.isObjectLiteralExpression(fn.parent)) object(fn.parent, key);
      else lost();
    } else flow(fn);
    const got = ok ? out : null;
    this.useCache.set(fn, got);
    return got;
  }
  /** Every call of `f`; null when some cannot be seen (it is handed over, exported in a way that is not followed). */
  callsOf(f: FnNode): ts.CallExpression[] | null {
    const uses = this.usesOf(f);
    return uses?.every((u) => (u.parent as ts.CallExpression).expression === u) ? uses.map((u) => u.parent as ts.CallExpression) : null;
  }
  private readonly calledBy = new Map<FnNode, { calls: ts.CallExpression[]; built: boolean } | null>();
  /**
   * The same, through the records and the lists that hold `f` too (`RULES[kind].open(input)`), and whether a builder of the
   * app or of Convex runs it as well, as a handler or an `input`; null when some use of it is neither.
   */
  runOf(f: FnNode): { calls: ts.CallExpression[]; built: boolean } | null {
    const named = this.callsOf(f);
    if (named) return { calls: named, built: false };
    // (What a record holds is the function itself, never its synchronous copy.)
    if (this.typeless || this.candidates.get(f)?.mixed || (ts.isMethodDeclaration(f) && ts.isClassLike(f.parent))) return null;
    let out = this.calledBy.get(f);
    if (out !== undefined) return out;
    out = null;
    const ends = this.callers.records.ends(f);
    const calls = ends.flatMap(({ at, call }) => (call && ts.isCallExpression(at.parent) && at.parent.expression === at ? [at.parent] : []));
    const others = ends.length - calls.length;
    const built = this.callers.isRegistered(f);
    if (ends.length || built) out = others === ends.filter((e) => !e.call && this.callers.registers(e.at, f)).length ? { calls, built } : null;
    this.calledBy.set(f, out);
    return out;
  }
  private readonly runBy = new Map<ts.Expression, FnNode[] | null>();
  /** Every function a call may run, one by its name or those that a record holds; undefined when some are out of sight. */
  heldAt(callee: ts.Expression): FnNode[] | undefined {
    const x = skipOuter(callee);
    const f = this.functionOf(x);
    if (f && !this.references.hasKin(f) && (isFnNode(x) || this.declaredAs(ts.isPropertyAccessExpression(x) ? x.name : x).length < 2)) return [f];
    if (this.typeless || !this.mayBeOwn(x)) return undefined;
    let out = this.runBy.get(x);
    if (out === undefined) this.runBy.set(x, (out = this.callers.records.calledAt(x) ?? null));
    return out ?? undefined;
  }
  /** The same, each of which is there what the codemod makes of it: not one that an action may call too, which stays asynchronous there (`functionOf`). */
  runsAt(callee: ts.Expression): FnNode[] | undefined {
    const named = this.functionOf(callee);
    const fns = this.heldAt(callee);
    return fns?.some((f) => f !== named && this.candidates.get(f)?.mixed) ? undefined : fns;
  }
  /** Every identifier of that text, whatever it names. */
  *spelled(name: string): Generator<ts.Identifier> {
    for (const ids of this.identifiers().ids.get(name)?.values() ?? []) yield* ids;
  }
  private index: { ids: Map<string, Map<ts.SourceFile, ts.Identifier[]>>; as: Map<string, Set<string>> } | undefined;
  /**
   * The project's identifiers by their text, in source order, and the other names one is imported or exported under
   * (`a as b`, `export default a`). Made once: a walk of the project for each declaration would be quadratic.
   */
  private identifiers(): NonNullable<Analysis["index"]> {
    if (this.index) return this.index;
    const ids = new Map<string, Map<ts.SourceFile, ts.Identifier[]>>();
    const as = new Map<string, Set<string>>();
    const also = (name: string, other: string) => void (name !== other && as.set(name, (as.get(name) ?? new Set()).add(other)));
    for (const sf of this.program.getSourceFiles()) {
      if (!this.files.has(sf.fileName)) continue;
      const visit = (n: ts.Node): void => {
        if (ts.isIdentifier(n)) {
          const files = ids.get(n.text) ?? new Map<ts.SourceFile, ts.Identifier[]>();
          const list = files.get(sf);
          if (list) list.push(n);
          else ids.set(n.text, files.set(sf, [n]));
        } else if ((ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) && n.propertyName) also(n.propertyName.text, n.name.text);
        else if (ts.isImportClause(n) && n.name) also("default", n.name.text);
        else if (ts.isExportAssignment(n) && ts.isIdentifier(skipOuter(n.expression))) also((skipOuter(n.expression) as ts.Identifier).text, "default");
        else if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name && isDefaultExport(n)) also(n.name.text, "default");
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    return (this.index = { ids, as });
  }
  /** The identifiers that read `name` inside `scope`, in source order. */
  private within(scope: ts.Node, name: string): readonly ts.Identifier[] {
    const all = this.identifiers().ids.get(name)?.get(scope.getSourceFile()) ?? [];
    const first = (pos: number) => {
      let [lo, hi] = [0, all.length];
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (all[mid]!.pos < pos) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    return ts.isSourceFile(scope) ? all : all.slice(first(scope.pos), first(scope.end));
  }
  private readonly groups = new Map<string, Map<ts.Node, ts.Identifier[]>>();
  /** The identifiers that name `d` (a declaration, or a function by its own), under the names it is imported by too. */
  private naming(d: ts.Node, name: string, by: "declaration" | "function"): ts.Identifier[] {
    const { ids, as } = this.identifiers();
    const names = new Set([name]);
    for (const n of names) for (const other of as.get(n) ?? []) names.add(other);
    const out: ts.Identifier[] = [];
    let found = 0;
    for (const n of names) {
      let g = this.groups.get(`${by} ${n}`);
      if (!g) {
        this.groups.set(`${by} ${n}`, (g = new Map()));
        for (const list of ids.get(n)?.values() ?? [])
          for (const id of list) {
            const to = by === "function" ? this.fnOfDecl(this.declOf(id)) : this.declOf(id);
            if (!to) continue;
            const same = g.get(to);
            if (same) same.push(id);
            else g.set(to, [id]);
          }
      }
      const mine = g.get(d);
      if (mine?.length) found++;
      out.push(...(mine ?? []));
    }
    if (found < 2) return out;
    const order = this.fileOrder;
    return out.sort((x, y) => order.get(x.getSourceFile())! - order.get(y.getSourceFile())! || x.pos - y.pos);
  }
  private get fileOrder(): Map<ts.SourceFile, number> {
    return (this.fileNumbers ??= new Map(this.program.getSourceFiles().map((f, i) => [f, i])));
  }
  private fileNumbers: Map<ts.SourceFile, number> | undefined;
  /** Every reference to a declaration in every file. */
  private everywhere(d: ts.NamedDeclaration): ts.Identifier[] {
    return this.naming(d, d.name!.getText(), "declaration").filter((n) => n !== d.name && !ts.isImportSpecifier(n.parent) && !ts.isExportSpecifier(n.parent) && !ts.isImportClause(n.parent) && !ts.isExportAssignment(n.parent));
  }
  varRefs(d: ts.VariableDeclaration): ts.Identifier[] {
    const st = d.parent.parent;
    return ts.isVariableStatement(st) && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? this.everywhere(d) : this.refsOf(d);
  }
  /** `this.cache`, `Loader.cache`, `loader.load`: every access to a member of a class. */
  memberRefs(d: ts.PropertyDeclaration | ts.ParameterDeclaration | ts.MethodDeclaration): ts.Expression[] {
    return this.everywhere(d).flatMap((r) => (ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? [r.parent] : []));
  }
  /** Every place that names `d`: a type, a field. */
  named(d: ts.NamedDeclaration): ts.Identifier[] {
    return this.everywhere(d);
  }
  /** Why a function that uses a cache keeps its Promises; undefined when it does not. */
  runs(f: FnNode, seen: ReadonlySet<FnNode> = new Set()): Klass | undefined {
    const c = this.candidateOf(f);
    if (!c) {
      const action = this.actionHandlers.has(f) || this.insideAction(f) || this.takesAction(f);
      // (A closure of one that stays: `const get = (id) => …` in an async function that an action may call too.)
      const around = action || isAsync(f) || promiseReturn(f) ? undefined : homeOf(f);
      if (around) return this.runs(around, seen);
      return action || isAsync(f) || promiseReturn(f) ? { k: "promise", why: action ? `\`${this.nameOf(f)}\` (${this.where(f)}), code of an action, whose loads stay Promises: give it a cache of its own` : this.asyncFnWhat(f), root: { kind: "async-function", at: f, decl: f } } : undefined;
    }
    if (!this.sync.has(f)) return { k: "promise", why: this.cascadeWhat(c), io: c.blockers.some((b) => b.io), via: c };
    // A helper that takes callbacks converts in place, for every one of its calls, or not at all.
    if (c.mixed)
      for (const call of this.callsOf(f) ?? [undefined]) {
        const home = call && fnOf(call);
        const k = call && this.callbacksBlock(call, c, 0);
        if (k) return k;
        // What gets a copy keeps its original too, and that one makes this call as well.
        const kept = call && home && this.copiedAround(call).some((o) => o !== c && !seen.has(o.node) && !!this.runs(o.node, new Set([...seen, f])));
        if (kept || !home || !this.candidates.has(home) || !this.sync.has(home)) return { k: "promise", why: `\`${c.name}\` (${this.where(f)}), which code that stays async calls too`, root: { kind: "async-function", at: f, decl: f } };
      }
    return undefined;
  }
  /** The functions around `n` that get a synchronous copy: their originals, which stay async, hold `n` too. */
  private copiedAround(n: ts.Node): Candidate[] {
    const out: Candidate[] = [];
    for (let f = homeOf(n); f; f = homeOf(f)) {
      const c = this.candidates.get(f);
      if (c?.mixed) out.push(c);
    }
    return out;
  }

  /** The function a declaration declares (`function f`, `const f = () => ...`, a method), in the project. */
  fnOfDecl(d: ts.Declaration | undefined): FnNode | undefined {
    return d && this.inProject(d) ? this.bodyOf(d) : undefined;
  }
  /** The same, in any file of the program. */
  bodyOf(d: ts.Declaration): FnNode | undefined {
    // An overload: the declaration with the body. Without one (`declare`, `abstract`), what runs is not seen.
    if (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) return d.body ? d : this.overloads(d).find((x) => x.body);
    if ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer) {
      const i = skipOuter(d.initializer);
      if (isFnNode(i)) return i;
    }
    return undefined;
  }
  /**
   * The function that `evaluate(rule, ask)` calls, of a package of the same repository: its source is in the program. It is not
   * converted, and only read for what it does with what it is given.
   */
  ofPackage(callee: ts.Expression): FnNode | undefined {
    const x = skipOuter(callee);
    const d = ts.isIdentifier(x) ? this.declOf(x) : undefined;
    if (!d || this.inProject(d) || !isOwn(d.getSourceFile()) || !(ts.isFunctionDeclaration(d) || (ts.isVariableDeclaration(d) && !!(d.parent.flags & ts.NodeFlags.Const))) || this.references.isWritten(d)) return undefined;
    const f = this.bodyOf(d);
    return f && !f.asteriskToken ? f : undefined;
  }
  /** The initializer of the `const` a name refers to (in the project). */
  constInit(id: ts.Identifier): ts.Expression | undefined {
    const d = this.declOf(id);
    if (d && ts.isVariableDeclaration(d) && d.initializer && this.inProject(d) && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const && ts.isIdentifier(d.name)) return d.initializer;
    return undefined;
  }

  /** The declaration of the `const` with an initializer a name refers to (in the project). */
  constDecl(id: ts.Identifier): ts.VariableDeclaration | undefined {
    return this.constInit(id) ? (this.declOf(id) as ts.VariableDeclaration) : undefined;
  }
  private readonly refs = new Map<ts.Node, ts.Identifier[]>();
  /** Every reference to a local variable in its scope, in source order. */
  refsOf(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement): ts.Identifier[] {
    const hit = this.refs.get(d);
    if (hit) return hit;
    const out: ts.Identifier[] = [];
    const sym = this.symbolOf(d.name);
    const name = d.name.getText();
    let scope: ts.Node = d;
    while (scope.parent && !isFnNode(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
    if (sym)
      for (const n of this.within(scope, name))
        if (n !== d.name && !inType(n) && (ts.isExportSpecifier(n.parent) || this.symbolOf(n) === sym)) out.push(n);
    this.refs.set(d, out);
    return out;
  }
  /** The values added to an array const after its initializer, the ones the analysis follows. */
  valuesAdded(d: ts.VariableDeclaration): ts.Expression[] {
    return this.arrayEntries(d).flatMap((x) => ("e" in x ? [x.e] : []));
  }

  // --------------------------------------------------------------------------------------------- builders

  /** How many values were followed one use further, in the whole app, by all that reads it (records.ts). */
  followed = 0;
  /** The same, for whose cache one is (one-load.ts). It has a ceiling of its own: who calls what is known without it. */
  owned = 0;
  /** The first that was not followed because there was too much: what comes after it is not known. */
  tooFar: ts.Node | undefined;
  /** The uses of what the app declares. */
  get references(): References {
    return (this.indexed ??= new References(this));
  }
  /** The app's own functions that take a builder and give one back. */
  get wrapped(): Wrapped {
    return (this.wraps ??= new Wrapped(this, this.references));
  }

  /** query / mutation / action when `e` is a function builder (the `_generated/server` ones, generic, or custom). */
  builderKind(e: ts.Expression): BuilderKind | undefined {
    e = skipOuter(e);
    // (Kept, not bounded by a depth: past a bound, the handlers of a builder on many others would stay as they are, unsaid.)
    if (!this.kinds.has(e)) {
      this.kinds.set(e, undefined);
      this.kinds.set(e, this.readKind(e));
    }
    return this.kinds.get(e);
  }
  private readonly kinds = new Map<ts.Expression, BuilderKind | undefined>();
  private readKind(e: ts.Expression): BuilderKind | undefined {
    const imp = this.importOf(e);
    if (imp && (/(^|\/)_generated\/server(\.js)?$/.test(imp.module) || imp.module === "convex/server")) return BUILDERS[imp.name];
    if (ts.isCallExpression(e)) {
      const callee = this.importOf(e.expression)?.name ?? (ts.isIdentifier(e.expression) ? e.expression.text : undefined);
      if (callee && CUSTOM_BUILDERS.has(callee) && e.arguments[0]) return this.builderKind(e.arguments[0]);
      const wrapped = this.wrapped.baseOf(e, (x) => this.builderKind(x));
      if (wrapped) return this.builderKind(wrapped.base);
      // A function of the app that only returns builders of one kind: `withRole("admin")({ … })`.
      const f = this.functionOf(e.expression);
      const kinds = f ? this.returnsOf(f).map((r) => (r ? this.builderKind(r) : undefined)) : [];
      return kinds.length && kinds.every((k) => k === kinds[0]) ? kinds[0] : undefined;
    }
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) {
      const d = this.declOf(ts.isPropertyAccessExpression(e) ? e.name : e);
      if (d && ts.isVariableDeclaration(d) && d.initializer && this.inProject(d) && !this.reassigned(d)) return this.builderKind(d.initializer);
    }
    return undefined;
  }

  /** The handler of `query({ handler })` / `query(fn)`. */
  handlerOf(call: ts.CallExpression): FnNode | undefined {
    const a = call.arguments[0];
    if (!a) return undefined;
    const arg = this.definitionOf(call);
    if (!arg) return this.functionOf(a);
    for (const p of arg.properties) {
      if (propName(p) !== "handler") continue;
      if (ts.isMethodDeclaration(p)) return p;
      if (ts.isPropertyAssignment(p)) return this.functionOf(p.initializer);
      if (ts.isShorthandPropertyAssignment(p)) {
        const d = this.symbolOf(p)?.valueDeclaration;
        if (d && (ts.isFunctionDeclaration(d) || ts.isVariableDeclaration(d)) && !this.reassigned(d)) return this.fnOfDecl(d);
      }
    }
    return undefined;
  }

  /** What a function is made from: the object written in the call that registers it, or in a `const` that nothing else uses. */
  definitionOf(call: ts.CallExpression): ts.ObjectLiteralExpression | undefined {
    const arg = call.arguments[0] && skipOuter(call.arguments[0]);
    if (!arg || !ts.isIdentifier(arg)) return arg && ts.isObjectLiteralExpression(arg) ? arg : undefined;
    const init = this.constInit(arg);
    const def = init && skipOuter(init);
    if (!def || !ts.isObjectLiteralExpression(def)) return undefined;
    const d = this.declOf(arg)!;
    return !this.references.exposed(d) && this.references.of(d).every((r) => r === arg) ? def : undefined;
  }
  /** Whether the handler of a definition is that one and no other: nothing after it may have another, and nothing writes to its name. */
  isFixed(call: ts.CallExpression, h: FnNode): boolean {
    if (call.arguments.length !== 1) return false;
    const def = this.definitionOf(call);
    if (!def) return this.isOnly(call.arguments[0]!, h);
    const p = handlerIn(def);
    return !!p && (p === h || (ts.isPropertyAssignment(p) ? this.isOnly(p.initializer, h) : ts.isShorthandPropertyAssignment(p) && this.isOnly(p.name, h)));
  }
  /** `books.lend` or `books["lend"]`, where `books` is a constant: its literal, and what that has by that name. */
  private memberOf(x: ts.Expression): { of?: ts.ObjectLiteralExpression; d?: ts.Node | undefined } {
    const on = isMember(x) ? skipOuter(x.expression) : undefined;
    const init = on && ts.isIdentifier(on) ? this.constInit(on) : undefined;
    const of = init && skipOuter(init);
    if (!of || !ts.isObjectLiteralExpression(of)) return {};
    const key = ts.isPropertyAccessExpression(x) ? x.name.text : ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression) ? x.argumentExpression.text : undefined;
    return { of, d: key === undefined ? undefined : lastOf(of, key) };
  }
  /** Whether what an expression names is `h`, always: `lend`, `books.lend` of a module, or of a constant that nothing changes. */
  private isOnly(e: ts.Expression, h: FnNode, depth = 0): boolean {
    const x = skipOuter(e);
    if (x === h) return true;
    if (depth > 8) return false;
    if (ts.isCallExpression(x)) {
      // (`make("m")`: what a function of the app that has one `return` gives. Not `logged(async (ctx) => …)`: what it gives runs what it is given.)
      if (!x.arguments.every((y) => !ts.isSpreadElement(y) && this.isOnlyData(this.checker.getTypeAtLocation(y)))) return false;
      const [by, r] = [this.made(x.expression), this.returnedBy(x, 0)];
      return !!by && !!r && this.isOnly(x.expression, by, depth + 1) && this.isOnly(r, h, depth + 1);
    }
    if (!(ts.isIdentifier(x) || isMember(x))) return false;
    const { of, d: member } = this.memberOf(x);
    const d = of ? member : !ts.isElementAccessExpression(x) && this.declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
    if (!d) return false;
    if (ts.isFunctionDeclaration(d)) return this.bodyOf(d) === h && !this.reassigned(d);
    if (ts.isVariableDeclaration(d)) return !!d.initializer && this.inProject(d) && !!(d.parent.flags & ts.NodeFlags.Const) && this.isOnly(d.initializer, h, depth + 1);
    if (!of || d.parent !== of) return false;
    const v = this.declOf(skipOuter((x as ts.PropertyAccessExpression).expression))!;
    // (`BOOKS.lend = …`, `Object.assign(BOOKS, …)`, `const other = BOOKS`; and `BOOKS.init()`, which may write to its `this`.)
    const hasThis = (n: ts.Node): boolean => n.kind === ts.SyntaxKind.ThisKeyword || !!ts.forEachChild(n, (y) => hasThis(y) || undefined);
    const isRead = (r: ts.Identifier): boolean => {
      const m = r.parent;
      if (!isMember(m) || m.expression !== r || writeOf(m)) return false;
      const call = outerOf(m).parent;
      if (!ts.isCallExpression(call) || call.expression !== outerOf(m)) return true;
      const f = this.functionOf(m);
      return !!f && !hasThis(f);
    };
    if (hasThis(of) || this.references.exposed(v) || !this.references.of(v).every(isRead)) return false;
    return d === h || (ts.isPropertyAssignment(d) && this.isOnly(d.initializer, h, depth + 1));
  }
  /** Whether a type says that a value has no function in it: a primitive, or a list or an object of these. */
  private isOnlyData(t: ts.Type, depth = 0): boolean {
    if (t.isUnionOrIntersection()) return t.types.every((x) => this.isOnlyData(x, depth));
    if (t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined)) return true;
    if (!(t.flags & ts.TypeFlags.Object) || depth > 3) return false;
    if (this.checker.isArrayType(t) || this.checker.isTupleType(t)) return this.checker.getTypeArguments(t as ts.TypeReference).every((x) => this.isOnlyData(x, depth + 1));
    return !t.getCallSignatures().length && !t.getConstructSignatures().length && !this.checker.getIndexInfosOfType(t).length && t.getProperties().length > 0 && t.getProperties().every((p) => this.isOnlyData(this.checker.getTypeOfSymbol(p), depth + 1));
  }
  /**
   * Whether a type says that a value is no Promise: a primitive, a list, or an object with a member that a Promise has not.
   * (An `async` function is a `() => void`, a `() => object` and a `() => {}` too.)
   */
  private isNoPromise(t: ts.Type): boolean {
    if (t.isUnion()) return t.types.every((x) => this.isNoPromise(x));
    // (`Promise<string> & { tag: string }`, `interface Tagged<T> extends Promise<T>`.)
    if (t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) && t.getProperty("then")) return false;
    if (t.isIntersection()) return t.types.some((x) => this.isNoPromise(x));
    if (t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined)) return true;
    if (!(t.flags & ts.TypeFlags.Object)) return false;
    return this.checker.isArrayType(t) || this.checker.isTupleType(t) || t.getProperties().some((p) => !(p.flags & ts.SymbolFlags.Optional) && !p.name.startsWith("__@") && !(p.name in Promise.prototype));
  }
  /**
   * Says that the handler of a query or a mutation was not found: `query(def)`, `handler: store.get("x")`, `{ handler, ...base }`. What
   * runs may still be asynchronous, and then fails on every call. (Not of one whose type says that it answers no Promise.)
   */
  private unreadHandler(call: ts.CallExpression, kind: BuilderKind): void {
    const arg = call.arguments[0];
    if (!arg) return;
    const def = this.definitionOf(call);
    const p = def && handlerIn(def);
    const at = p && ts.isPropertyAssignment(p) ? p.initializer : p && ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
    const type = this.checker.getTypeAtLocation(at ?? arg);
    const member = at ? undefined : type.getProperty("handler");
    const calls = (member ? this.checker.getTypeOfSymbolAtLocation(member, arg) : type).getCallSignatures();
    // (Of `{ handler, ...base }` the type is that of what is seen of `base`.)
    const isSeen = !!p || !def?.properties.some((x) => propName(x) === "handler");
    if (isSeen && calls.length && calls.every((s) => this.isNoPromise(s.getReturnType()))) return;
    // (`books["lend"]!` of a `Record`, whose type does not say it: the function there does.)
    const d = at && this.memberOf(skipOuter(at)).d;
    const h = d && (ts.isPropertyAssignment(d) ? this.functionOf(d.initializer) : ts.isMethodDeclaration(d) ? d : undefined);
    const own = h && this.isOnly(at!, h) ? this.checker.getSignatureFromDeclaration(h) : undefined;
    if (own && this.isNoPromise(own.getReturnType())) return;
    const name = this.nameOf(call);
    const what = at ? `its handler is \`${norm(at, 50)}\`` : `its definition is \`${norm(arg, 50)}\``;
    this.find(call, "manual", "unread-handler", `${kind} ${name}: ${what}, and which function runs was not followed. Ember runs queries and mutations synchronously (PLAN D6), so one that is still async fails on every call with "returned a Promise". Write it in place, \`${norm(call.expression, 30)}({ args: { ... }, handler: (ctx, args) => { ... } })\`, or as a function of its own that \`handler\` names, and run the codemod again`);
  }

  // -------------------------------------------------------------------------------------------- ctx types

  /** What a parameter type annotation gives: the kinds it covers and the ctx path it stands for. */
  ctxType(t: ts.TypeNode | undefined, depth = 0): { kinds: Set<BuilderKind>; path: string[] } | undefined {
    if (!t || depth > 10) return undefined;
    if (ts.isParenthesizedTypeNode(t)) return this.ctxType(t.type, depth + 1);
    if (ts.isIntersectionTypeNode(t) || ts.isUnionTypeNode(t)) {
      let out: { kinds: Set<BuilderKind>; path: string[] } | undefined;
      for (const m of t.types) {
        const r = this.ctxType(m, depth + 1);
        if (!r) continue;
        if (!out) out = { kinds: new Set(r.kinds), path: r.path };
        else {
          for (const k of r.kinds) out.kinds.add(k);
          if (r.path.length < out.path.length) out.path = r.path;
        }
      }
      return out;
    }
    if (ts.isTypeLiteralNode(t)) {
      // (`{ db: QueryCtx["db"] }`, `{ runQuery: QueryCtx["runQuery"] }`: a part of a ctx, under its own name.)
      const parts = t.members.flatMap((m) => this.partOf(m, depth) ?? []);
      const db = parts.find((p) => p.key === "db");
      if (db) return { kinds: db.kinds, path: ["ctx"] };
      if (!parts.length || !parts.every((p) => this.isCtxs(p.key))) return undefined;
      return { kinds: new Set(parts.flatMap((p) => [...p.kinds])), path: ["ctx"] };
    }
    if (ts.isIndexedAccessTypeNode(t)) return this.indexedCtx(t, depth);
    let name: ts.EntityName | ts.Expression | undefined;
    let args: readonly ts.TypeNode[] | undefined;
    if (ts.isTypeReferenceNode(t)) {
      name = t.typeName;
      args = t.typeArguments;
    } else if (ts.isExpressionWithTypeArguments(t)) {
      name = t.expression;
      args = t.typeArguments;
    } else return undefined;
    const last = ts.isQualifiedName(name) ? name.right : ts.isPropertyAccessExpression(name) ? name.name : (name as ts.Identifier);
    if (!ts.isIdentifier(last)) return undefined;
    if (["Pick", "Omit", "Readonly", "Partial", "Required", "NonNullable"].includes(last.text) && args?.[0]) return this.ctxType(args[0], depth + 1);
    const d = this.declOf(last);
    if (d && this.inProject(d)) {
      if (ts.isTypeAliasDeclaration(d)) return this.ctxType(d.type, depth + 1);
      if (ts.isInterfaceDeclaration(d)) {
        // All it extends, in each of its declarations: with an ActionCtx among them, it is an action's.
        let out: { kinds: Set<BuilderKind>; path: string[] } | undefined;
        for (const i of this.checker.getSymbolAtLocation(d.name)?.declarations ?? [d])
          for (const h of (ts.isInterfaceDeclaration(i) && i.heritageClauses) || [])
            for (const x of h.types) {
              const r = this.ctxType(x, depth + 1);
              if (!out) out = r && { kinds: new Set(r.kinds), path: r.path };
              else for (const k of r?.kinds ?? []) out.kinds.add(k);
            }
        return out?.kinds.has("action") ? { ...out, kinds: new Set(["action"]) } : out;
      }
      return undefined;
    }
    if (this.auth?.isGenericCtx(last)) return { kinds: new Set(["query", "mutation", "action"]), path: ["ctx"] };
    const base = CTX_TYPES[last.text];
    return base ? { kinds: new Set([base.kind]), path: base.path } : undefined;
  }

  /**
   * Indexed access on a ctx type: `QueryCtx["db"]` (the ctx path one segment down) and `Parameters<typeof fn>[i]`
   * (the type of `fn`'s parameter `i`: its annotation, or the ctx of a query/mutation handler for `[0]`).
   */
  /** `runQuery: QueryCtx["runQuery"]`, of a type literal: a member of the ctx under its own name. */
  private partOf(m: ts.TypeElement, depth = 0): { key: string; kinds: Set<BuilderKind> } | undefined {
    const key = ts.isPropertySignature(m) ? keyOf(m.name) : undefined;
    if (key === undefined || !MEMBERS.has(key)) return undefined;
    const r = this.ctxType((m as ts.PropertySignature).type, depth + 1);
    return r?.path.join(".") === `ctx.${key}` ? { key, kinds: r.kinds } : undefined;
  }
  /** Whether nothing but a ctx has a member of this name in the app (ctx-parts.ts). */
  private isCtxs(key: string): boolean {
    if (!this.hasParts) {
      this.hasParts = true; // (Asked while it is looked for: no.)
      this.parts = ctxParts(this, (m) => this.partOf(m)?.key);
    }
    return this.parts.has(key);
  }
  private parts: ReadonlySet<string> = new Set();
  private hasParts = false;

  private indexedCtx(t: ts.IndexedAccessTypeNode, depth: number): { kinds: Set<BuilderKind>; path: string[] } | undefined {
    const idx = t.indexType;
    if (!ts.isLiteralTypeNode(idx)) return undefined;
    const obj = t.objectType;
    if (ts.isLiteralTypeNode(idx) && ts.isNumericLiteral(idx.literal) && ts.isTypeReferenceNode(obj)) {
      const ref = ts.isQualifiedName(obj.typeName) ? obj.typeName.right : obj.typeName;
      const q = obj.typeArguments?.[0];
      if (ref.text !== "Parameters" || !q || !ts.isTypeQueryNode(q)) return undefined;
      const fn = this.fnOfDecl(this.declOf(ts.isQualifiedName(q.exprName) ? q.exprName.right : q.exprName));
      const p = paramsOf(fn)[Number(idx.literal.text)];
      if (!fn || !p || this.overloads(fn).length) return undefined; // (`Parameters` reads the last overload)
      if (p.type) return this.ctxType(p.type, depth + 1);
      const c = this.candidates.get(fn);
      return c && (c.role === "handler" || c.role === "middleware") && p === paramsOf(fn)[0] ? { kinds: new Set([c.kind]), path: ["ctx"] } : undefined;
    }
    if (!ts.isStringLiteral(idx.literal)) return undefined;
    const r = this.ctxType(obj, depth + 1);
    return r ? { kinds: r.kinds, path: [...r.path, idx.literal.text] } : undefined;
  }

  /** Binds a parameter (identifier or `{ db, auth }` pattern) to a ctx path. */
  bind(name: ts.BindingName, path: string[]): void {
    if (ts.isIdentifier(name)) {
      const s = this.symbolOf(name);
      if (s) this.roots.set(s, path);
      return;
    }
    if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        if (el.dotDotDotToken) continue;
        const prop = keyOf(el.propertyName ?? el.name);
        if (prop !== undefined) this.bind(el.name, this.ctxMember(path, prop, el));
      }
    }
  }
  /**
   * The path of a member of a ctx. A trigger of convex-helpers has its database twice, `ctx.innerDb` being the one that fires no
   * triggers: they read the same.
   */
  private ctxMember(path: string[], name: string, at: ts.Node): string[] {
    return [...path, name === "innerDb" && path.length === 1 && this.inTrigger(at) ? "db" : name];
  }
  /** Whether code is written in a function registered on a `Triggers`, or in one that is given the ctx of these, and of nothing else. */
  private inTrigger(n: ts.Node | undefined): boolean {
    for (; n; n = n.parent) if (isFnNode(n) && (this.candidates.get(n)?.role === "trigger" || this.innerDb.reads(n))) return true;
    return false;
  }

  /** Whether a symbol is (part of) a ctx. */
  isCtx(s: ts.Symbol): boolean {
    return this.roots.has(s);
  }
  /** The ctx path an expression stands for (`ctx.db` → ["ctx", "db"]), or undefined. */
  ctxPath(e: ts.Expression): string[] | undefined {
    e = skipOuter(e);
    if (ts.isIdentifier(e)) {
      const s = this.symbolOf(e);
      return s && this.roots.get(s);
    }
    if (ts.isPropertyAccessExpression(e)) {
      const p = this.ctxPath(e.expression);
      return p ? this.ctxMember(p, e.name.text, e) : undefined;
    }
    // `triggers.wrapDB(ctx)` becomes `ctx`: Ember fires triggers on every write. `stream(ctx.db, schema)` becomes `ctx.db`.
    return ts.isCallExpression(e) && (this.isWrapDB(e) || this.isStreamDb(e)) ? this.ctxPath(e.arguments[0]!) : undefined;
  }
  /** The `Triggers` of convex-helpers a name holds. */
  registryOf(e: ts.Expression): ts.VariableDeclaration | undefined {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? this.constInit(x) : undefined;
    const made = init && skipOuter(init);
    const of = made && ts.isNewExpression(made) ? this.exportOf(made.expression) : undefined;
    return of?.name === "Triggers" && of.module === "convex-helpers/server/triggers" ? (this.declOf(x) as ts.VariableDeclaration) : undefined;
  }
  /** `triggers.wrapDB(ctx)`, of a `Triggers` whose every registration goes to ember/triggers.ts. */
  isWrapDB(n: ts.CallExpression): boolean {
    const callee = skipOuter(n.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "wrapDB" || n.arguments.length !== 1 || ts.isSpreadElement(n.arguments[0]!)) return false;
    const d = this.registryOf(callee.expression);
    return !!d && this.registrationsMove(d);
  }
  /** `stream(ctx.db, schema)` of convex-helpers (`paginator` is the same function): Ember's own queries do what its do. */
  isStreamDb(n: ts.CallExpression): boolean {
    if (n.arguments.length !== 2 || !(this.isStreamCall(n, "stream", "stream") || this.isStreamCall(n, "paginator", "pagination"))) return false;
    const path = this.ctxPath(n.arguments[0]!);
    return path?.length === 2 && path[1] === "db";
  }
  /** `mergedStream(streams, orderBy)` of convex-helpers: Ember's `mergeStreams`. */
  isMerged(n: ts.CallExpression): boolean {
    return n.arguments.length === 2 && this.isStreamCall(n, "mergedStream", "stream");
  }
  private isStreamCall(n: ts.CallExpression, name: string, module: string): boolean {
    const r = n.arguments.some(ts.isSpreadElement) ? undefined : this.importOf(n.expression);
    return r?.name === name && r.module.replace(/\.js$/, "") === `convex-helpers/server/${module}`;
  }
  /** The `Triggers` of a `triggers.wrapDB(ctx)`. In Convex a write runs the triggers of that one, and in Ember those of all. */
  wrappedBy(n: ts.CallExpression): ts.VariableDeclaration {
    return this.registryOf((skipOuter(n.expression) as ts.PropertyAccessExpression).expression)!;
  }
  private readonly moving = new Map<ts.VariableDeclaration, readonly Unmoved[]>();
  /** Whether a `Triggers` is only wrapped with, and registered on at the top level of a module, with functions written there. */
  registrationsMove(d: ts.VariableDeclaration): boolean {
    return !this.unmoved(d).length;
  }
  /** The first uses of a `Triggers` that are anything else. */
  private unmoved(d: ts.VariableDeclaration): readonly Unmoved[] {
    const hit = this.moving.get(d);
    if (hit) return hit;
    const whole = this.references.exposed(d);
    const all: Unmoved[] = [...(whole ? [{ at: whole }] : []), ...this.references.of(d).flatMap((r) => this.unmovedAt(r))];
    // (Two loops may go over one list.)
    const out = all.filter((x, i) => all.findIndex((y) => y.at === x.at) === i).slice(0, MOST_NAMED);
    this.moving.set(d, out);
    return out;
  }
  private unmovedAt(r: ts.Identifier): readonly Unmoved[] {
    const p = outerOf(r).parent;
    if (!ts.isPropertyAccessExpression(p) || p.questionDotToken || writeOf(p) !== undefined) return [{ at: p }];
    if (p.name.text === "wrapDB") return [];
    const call = outerOf(p).parent;
    if (p.name.text !== "register" || !ts.isCallExpression(call) || call.expression !== outerOf(p)) return [{ at: call }];
    const [table, fn] = call.arguments;
    if (ts.isExpressionStatement(call.parent) && ts.isSourceFile(call.parent.parent) && call.arguments.length === 2 && ts.isStringLiteralLike(table!) && isFnNode(skipOuter(fn!))) return [];
    const loop = this.loopOf(call);
    return "loop" in loop ? [] : loop;
  }
  /** The same, for the items: `tables()` (lists.ts:3), and what is not known of it. */
  unmovedText(d: ts.VariableDeclaration): string {
    const all = this.unmoved(d);
    const each = all.map((x, i) => {
      const { loop, over } = x.loop ?? {};
      const how = loop && (ts.isForOfStatement(loop) ? `for (${norm(loop.initializer)} of ${norm(over!, 60)})` : `${norm(over!, 60)}.forEach`);
      const of = how && loop !== all[i - 1]?.loop?.loop ? `, so the tables of \`${how}\` are not known for sure` : "";
      return `\`${norm(x.at, 60)}\` (${this.where(x.at)})${of}${x.why ? `: ${x.why}` : ""}`;
    });
    return `Not converted${all.length === MOST_NAMED ? ", the first three" : ""}: ${each.join("; ")}`;
  }
  /**
   * The loop that registers one function on a list of tables, in one of these forms:
   *
   *   const watch = (table: Shelf) => triggers.register(table, async (ctx, change) => { … });
   *   for (const table of SHELVES) watch(table);
   *   for (const table of SHELVES) { if (table !== "maps") watch(table); }
   *   for (const table of SHELVES) { if (table === "maps") continue; watch(table); }
   *   for (const table of SHELVES) triggers.register(table, async (ctx, change) => { … });
   *   SHELVES.forEach((table) => watch(table));   // the same, with a `return`
   *   SHELVES.forEach(watch);
   *
   * Nothing else calls `watch`, and the names in `SHELVES` are known for sure (table-lists.ts).
   */
  registerLoop(call: ts.CallExpression): RegisterLoop | undefined {
    const loop = this.loopOf(call);
    return "loop" in loop ? loop : undefined;
  }
  private readonly loops = new Map<ts.CallExpression, RegisterLoop | readonly Unmoved[]>();
  /** (Not converted: the call when it is no such loop, or what is not known of its list.) */
  private loopOf(call: ts.CallExpression): RegisterLoop | readonly Unmoved[] {
    let hit = this.loops.get(call);
    if (!hit) this.loops.set(call, (hit = this.readLoop(call)));
    return hit;
  }
  private readLoop(call: ts.CallExpression): RegisterLoop | readonly Unmoved[] {
    const none = [{ at: call }];
    const [table, fn] = call.arguments;
    if (call.arguments.length !== 2 || !ts.isIdentifier(table!) || !isFnNode(fn!)) return none;
    const named = this.symbolOf(table)?.valueDeclaration;
    const own = this.loopAt(call);
    if (own) return own.each === named ? this.tablesOf(own, table) : none;
    // `(table) => triggers.register(table, fn)`, or that as the one statement of a body.
    const block = (ts.isExpressionStatement(call.parent) || ts.isReturnStatement(call.parent)) && ts.isBlock(call.parent.parent) && call.parent.parent.statements.length === 1 ? call.parent.parent : undefined;
    const make = (block ?? call).parent;
    if (!(ts.isArrowFunction(make) || ts.isFunctionDeclaration(make)) || make.body !== (block ?? call)) return none;
    const [param] = make.parameters;
    if (make.parameters.length !== 1 || !ts.isIdentifier(param!.name) || param!.initializer || param!.dotDotDotToken || param!.questionToken || ("asteriskToken" in make && make.asteriskToken)) return none;
    if (make.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) || named !== param || this.reassigned(param!)) return none;
    const d = ts.isFunctionDeclaration(make) ? make : make.parent;
    if (ts.isVariableDeclaration(d) ? !!d.type || !ts.isIdentifier(d.name) || !ts.isSourceFile(d.parent.parent.parent) || !(d.parent.flags & ts.NodeFlags.Const) : !ts.isSourceFile(d.parent)) return none;
    const uses = this.references.of(d);
    const run = uses[0]?.parent;
    if (uses.length !== 1 || this.references.exposed(d) || this.overloads(make).length || !run || !ts.isCallExpression(run) || run.arguments.length !== 1 || run.typeArguments) return none;
    const given = run.arguments[0]!;
    // (`TABLES.forEach(watch)`: a place and the list, which it is given too, are nothing to one with one parameter.)
    const at = given === uses[0] ? this.forEachAt(run) : run.expression === uses[0] ? this.loopAt(run) : undefined;
    if (!at || at.loop.getSourceFile() !== call.getSourceFile() || (given !== uses[0] && (!ts.isIdentifier(given) || !at.each || this.symbolOf(given)?.valueDeclaration !== at.each))) return none;
    return this.tablesOf(at, table, make);
  }
  /** `for (const table of TABLES) …`, or `TABLES.forEach((table) => …)`, at the top level, that does `call` and nothing else; `where`: for those that a condition says. */
  private loopAt(call: ts.CallExpression): LoopAt | undefined {
    if (ts.isArrowFunction(call.parent)) return this.forEachBy(call.parent);
    if (!ts.isExpressionStatement(call.parent)) return undefined;
    const alone = (x: ts.Statement): ts.Statement => (ts.isBlock(x.parent) && x.parent.statements.length === 1 ? x.parent : x);
    let x = alone(call.parent);
    const when = ts.isIfStatement(x.parent) && x.parent.thenStatement === x && !x.parent.elseStatement ? x.parent : undefined;
    if (when) x = alone(when);
    // `{ if (table === "maps") continue; watch(table); }`
    const [first, second] = !when && ts.isBlock(x.parent) && x.parent.statements.length === 2 ? x.parent.statements : [];
    const but = second === x && ts.isIfStatement(first!) && !first.elseStatement ? first : undefined;
    if (but) x = x.parent as ts.Block;
    const isFn = ts.isArrowFunction(x.parent);
    if (but) {
      const then = ts.isBlock(but.thenStatement) && but.thenStatement.statements.length === 1 ? but.thenStatement.statements[0]! : but.thenStatement;
      if (!(isFn ? ts.isReturnStatement(then) && !then.expression : ts.isContinueStatement(then) && !then.label)) return undefined;
    }
    const is = (when ?? but)?.expression;
    const at = isFn ? this.forEachBy(x.parent as ts.ArrowFunction) : this.forOfAt(x);
    return at && { ...at, ...(is ? { where: { is, isNot: !!but } } : {}) };
  }
  private forOfAt(does: ts.Statement): LoopAt | undefined {
    const loop = does.parent;
    if (!ts.isForOfStatement(loop) || loop.statement !== does || loop.awaitModifier || !ts.isSourceFile(loop.parent)) return undefined;
    const each = ts.isVariableDeclarationList(loop.initializer) && loop.initializer.flags & ts.NodeFlags.Const ? loop.initializer.declarations[0] : undefined;
    return each && ts.isIdentifier(each.name) ? { loop, over: loop.expression, each } : undefined;
  }
  /** `TABLES.forEach(fn);`, of a `fn` that has only the name. */
  private forEachBy(fn: ts.ArrowFunction): LoopAt | undefined {
    const [each] = fn.parameters;
    if (fn.parameters.length !== 1 || !ts.isIdentifier(each!.name) || each!.initializer || each!.dotDotDotToken || fn.modifiers?.length || this.reassigned(each!)) return undefined;
    const at = ts.isCallExpression(fn.parent) && fn.parent.arguments[0] === fn ? this.forEachAt(fn.parent) : undefined;
    return at && { ...at, each: each! };
  }
  private forEachAt(call: ts.CallExpression): LoopAt | undefined {
    const { expression: on, parent: loop } = call;
    const isEach = ts.isPropertyAccessExpression(on) && on.name.text === "forEach" && !on.questionDotToken && !call.questionDotToken && call.arguments.length === 1;
    return isEach && ts.isExpressionStatement(loop) && ts.isSourceFile(loop.parent) ? { loop, over: on.expression } : undefined;
  }
  private readonly lists = new TableLists(this);
  /** (`table`: the first of what `register` is given.) */
  private tablesOf(at: LoopAt, table: ts.Expression, make?: RegisterLoop["make"]): RegisterLoop | readonly Unmoved[] {
    const { loop, over, each, where } = at;
    const on = this.registryOf((skipOuter((table.parent as ts.CallExpression).expression) as ts.PropertyAccessExpression).expression);
    // (A class of that name that is not the one of convex-helpers.)
    if (!on) return [{ at: table.parent }];
    const of = this.lists.of(over, each, on.getSourceFile(), where);
    if ("unread" in of) return of.unread.map((x) => ({ at: x.at, loop: at, why: x.why }));
    // (`Object.keys(BY) as "docs"[]`: `triggerOn("audit")` would not type-check.)
    const type = this.checker.getTypeAtLocation(table);
    const may = this.checker.getBaseConstraintOfType(type) ?? type;
    const out = isJs(loop) ? undefined : of.names.find((name) => !this.checker.isTypeAssignableTo(this.checker.getStringLiteralType(name), may));
    if (out !== undefined) return [{ at: over, loop: at, why: `its type leaves out \`${out}\`` }];
    const lists = this.lists.constantsIn(over);
    return { loop, over, tables: of.names, lists, asks: where ? this.lists.constantsIn(where.is).filter((d) => !lists.includes(d)) : [], ...(make ? { make } : {}) };
  }
  /** Segments of a call chain on a ctx path: `ctx.db.query("t").withIndex(...).collect()` → ctx, db, query, withIndex, collect. */
  chain(e: ts.Expression): string[] | undefined {
    e = skipOuter(e);
    if (ts.isCallExpression(e)) return this.isWrapDB(e) || this.isStreamDb(e) ? this.ctxPath(e) : this.chain(e.expression);
    if (ts.isPropertyAccessExpression(e)) {
      const s = this.chain(e.expression);
      return s ? this.ctxMember(s, e.name.text, e) : undefined;
    }
    return this.ctxPath(e);
  }
  isSyncCtxCall(e: ts.Expression): boolean {
    e = skipOuter(e);
    if (!ts.isCallExpression(e)) return false;
    const segs = this.chain(e);
    return !!segs && !segs.some((s) => s === "then" || s === "catch" || s === "finally") && isSyncCtxCall(segs);
  }
  /**
   * A call that a query has the answer of at once, and an action a Promise: what a function that became synchronous must
   * refuse there (`syncValue`), whoever calls it. Not `ctx.db`, nor `ctx.meta`: an action has none, so it fails as it did in
   * Convex. But `ctx.db.system.get(id)` becomes a call of `ctx.storage` or `ctx.scheduler`, which it has.
   */
  private isPromiseInActions(n: ts.CallExpression): boolean {
    const callee = skipOuter(n.expression);
    const up = outerOf(n).parent;
    // (In an app that was converted.)
    if (ts.isCallExpression(up) && this.importOf(up.expression)?.name === "syncValue") return false;
    if (this.components.turnCtx(n)) return true;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "getUserIdentity") return true;
    if (!this.isSyncCtxCall(n)) return false;
    const segs = this.chain(n)!;
    return (segs[1] !== "db" && segs[1] !== "meta") || (segs[2] === "system" && !(ts.isPropertyAccessExpression(up) && ts.isCallExpression(up.parent)));
  }
  /** Whether the call is written as `syncValue(ctx.auth.getUserIdentity())`: what comes out of it is no Promise. */
  refusesInActions(n: ts.CallExpression): boolean {
    return this.isPromiseInActions(n) && !this.callers.isOwnCtx(this.components.turnCtx(n) ?? n) && !this.auth?.converted.has(n);
  }
  /** `ctx.db.query(...)...` without a terminal (`.collect()`...): a query, iterable in Convex. */
  isOpenQuery(e: ts.Expression): boolean {
    const segs = this.chain(e);
    return !!segs && segs[0] === "ctx" && segs[1] === "db" && segs[2] === "query" && !QUERY_TERMINALS.has(segs[segs.length - 1]!);
  }

  // ----------------------------------------------------------------------------------------- candidates

  add(node: FnNode, kind: "query" | "mutation", role: Role, name: string, parent?: Candidate): Candidate {
    const prev = this.candidates.get(node);
    if (prev) return prev;
    const c: Candidate = { node, kind, role, name, blockers: [], ...(parent ? { parent } : {}) };
    this.candidates.set(node, c);
    return c;
  }

  nameOf(fn: ts.Node): string {
    let n: ts.Node | undefined = fn;
    for (let i = 0; n && i < 6; i++, n = n.parent) {
      if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) return n.name.text;
      if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text !== "handler") return n.name.text;
    }
    return "<anonymous>";
  }
  line(n: ts.Node): number {
    const sf = n.getSourceFile();
    return sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  }
  where(n: ts.Node): string {
    return `${this.name(n.getSourceFile().fileName)}:${this.line(n)}`;
  }
  find(n: ts.Node, severity: Severity, code: string, message: string): void {
    const f: Finding = { file: this.name(n.getSourceFile().fileName), line: this.line(n), severity, code, message };
    this.findings.push(f);
    this.nodeOf.set(f, n);
  }
  /** Adds to what an item says of a call that its handler was not found; false: there is none. */
  addToUnread(call: ts.CallExpression, text: string): boolean {
    const f = this.findings.find((x) => x.code === "unread-handler" && this.nodeOf.get(x) === call);
    if (f && !f.message.endsWith(text)) f.message += text;
    return !!f;
  }
  /** Whether something in `e` has an item that says that a handler was not found. */
  isUnread(e: ts.Expression): boolean {
    return this.findings.some((x) => {
      const n = x.code === "unread-handler" ? this.nodeOf.get(x) : undefined;
      return !!n && n.getSourceFile() === e.getSourceFile() && n.pos >= e.pos && n.end <= e.end;
    });
  }
  /** Drops the findings about code the output only has in a comment: inside a key of `gone` and outside its value. */
  forget(gone: ReadonlyMap<ts.Node, ts.Node | undefined>): void {
    if (!gone.size) return;
    const inside = (n: ts.Node, of: ts.Node) => n.getSourceFile() === of.getSourceFile() && n.pos >= of.pos && n.end <= of.end;
    const stays = (f: Finding) => {
      const n = this.nodeOf.get(f);
      return !n || ![...gone].some(([node, kept]) => inside(n, node) && !(kept && inside(n, kept)));
    };
    this.findings.splice(0, this.findings.length, ...this.findings.filter(stays));
  }

  /** Finds every candidate, binds ctx roots and settles the fixed point. */
  run(): void {
    const sources = this.program.getSourceFiles().filter((sf) => this.files.has(sf.fileName));
    // 1. Builders: handlers of queries/mutations (candidates) and of actions (left alone); middlewares; triggers.
    for (const sf of sources) {
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n)) this.visitCall(n);
        ts.forEachChild(n, visit);
      };
      this.at = sf;
      visit(sf);
    }
    this.at = undefined;
    this.callers = new Callers(this, this.actionMiddlewares);
    this.handedOut = new HandedOut(this);
    this.addMiddlewares();
    // 2. Helpers: a parameter typed with a ctx type.
    for (const sf of sources) {
      const visit = (n: ts.Node) => {
        if (isFnNode(n) && !this.actionHandlers.has(n) && !this.auth?.owns(n)) this.visitParams(n);
        ts.forEachChild(n, visit);
      };
      this.at = sf;
      visit(sf);
    }
    // (`{ innerDb: MutationCtx["db"]; … }`: the ctx of a trigger, whatever its type says.)
    for (const [fn, at] of this.innerDb.all()) {
      const p = paramsOf(fn)[at]!;
      if (this.candidates.has(fn)) continue;
      this.bind(p.name, ["ctx"]);
      this.add(fn, "mutation", "helper", this.nameOf(fn));
    }
    // 2b. Pure helpers: async functions without a ctx that await WebCrypto calls with a synchronous form.
    for (const sf of sources) {
      const visit = (n: ts.Node) => {
        if (isFnNode(n) && (this.mayBePure(n) || this.mayPassOn(n)) && this.awaitsCrypto(n) && this.awaitedOnly(n)) this.add(n, "query", "helper", this.nameOf(n)).pure = true;
        ts.forEachChild(n, visit);
      };
      this.at = sf;
      visit(sf);
    }
    // 2c. Helpers that run a function they are given (`asyncMap(list, fn)`).
    for (const sf of sources) {
      const visit = (n: ts.Node) => {
        if (isFnNode(n)) this.addCallbacks(n);
        ts.forEachChild(n, visit);
      };
      this.at = sf;
      visit(sf);
    }
    // 2d. Functions that give the ctx back with functions of their own on it: these are what a caller of `ctx.db.insert` calls.
    const wrappers = new Map<FnNode, CtxWrapper>();
    for (const sf of sources) {
      if (!sf.text.includes("Proxy")) continue;
      const visit = (n: ts.Node) => {
        const w = isFnNode(n) && !this.actionHandlers.has(n) ? ctxWrapper(this, n) : undefined;
        if (w) {
          wrappers.set(w.fn, w);
          this.bind(w.param.name, ["ctx"]);
          this.bindLocals(w.fn);
          for (const { fn, passes } of w.own) {
            this.add(fn, "mutation", "helper", this.nameOf(fn));
            for (const call of passes) this.passesOn.add(call);
          }
        }
        ts.forEachChild(n, visit);
      };
      this.at = sf;
      visit(sf);
    }
    // 3. Nested functions, local ctx aliases; then 4. functions awaiting candidates, to a fixed point. A mixed-ctx
    // helper makes no caller a candidate (an untyped caller may be handed an ActionCtx); a pure one makes pure callers.
    for (const c of [...this.candidates.values()]) {
      this.at = c.node;
      this.addNested(c);
    }
    const spread = (): void => {
      for (let grew = true; grew; ) {
        grew = false;
        const anyPure = [...this.candidates.values()].some((c) => c.pure);
        for (const sf of sources) {
          const visit = (n: ts.Node) => {
            if (isFnNode(n) && !this.candidates.has(n) && !this.insideAction(n)) {
              // (One that something else may call stays as it is.)
              const callee = this.callers.unseen(n) ? undefined : this.usesCandidate(n, (c) => (!c.mixed || !!c.mixed.caller) && !c.pure);
              if (callee) {
                if (!this.takesAction(n)) {
                  this.addNested(this.add(n, callee.kind, "transitive", this.nameOf(n)));
                  grew = true;
                }
              } else if (anyPure && (this.mayBePure(n) || this.mayPassOn(n)) && this.usesCandidate(n, (c) => !!c.pure) && this.awaitedOnly(n)) {
                const c = this.add(n, "query", "transitive", this.nameOf(n));
                c.pure = true;
                this.addNested(c);
                grew = true;
              }
            }
            ts.forEachChild(n, visit);
          };
          this.at = sf;
          visit(sf);
        }
      }
      for (const c of this.candidates.values()) {
        this.at = c.node;
        if (!c.parent) this.bindLocals(c.node);
      }
    };
    spread();
    // 5. Helpers that are given a query, and nothing of a ctx (`bounded(ctx.db.query("books"), 10)`).
    const given = this.givenQueries.find(sources, (fn) => !this.insideAction(fn));
    for (const fn of given) this.addNested(this.add(fn, "query", "helper", this.nameOf(fn)));
    if (given.length) spread();
    this.caches.find(sources);
    this.at = undefined;
    this.settle();
    this.awaits = new Awaits(this, ownCtx(this));
    // (What such a function does besides goes on by turns in Convex with what its caller does, and nothing at the caller says it.)
    for (const { fn, own } of wrappers.values())
      for (const o of own) {
        if (this.sync.has(o.fn) && onlyPasses(this, o, (n) => this.started.touches(n))) continue;
        const does = this.sync.has(o.fn) ? `does more than the \`ctx.db.${o.name}\` that it is asked for. ${MORE}` : `stays async, and who calls \`ctx.db.${o.name}\` on that ctx does not wait for it. ${WAITS}`;
        this.find(fn, "manual", "ctx-wrapper", `\`${this.nameOf(fn)}\` gives back a ctx with its own \`${o.name}\` (${this.where(o.fn)}), which ${does}`);
      }
    ownMembers(this, wrappers, (n) => this.started.touches(n), (at, name, why, how) => this.find(at, "manual", "ctx-wrapper", `The app puts its own \`${name ? `ctx.${name}` : "ctx"}\` here${why}. ${{ more: MORE, waits: WAITS, unknown: UNKNOWN }[how]}`));
    this.planTwins();
  }

  /** Whether an expression is a whole `ctx` of Ember's own, on which nothing of the app's is put (own-ctx.ts). */
  isOwnCtx(e: ts.Expression): boolean {
    return this.ctxPath(e)?.length === 1 && this.awaits.isOwn(e);
  }

  /** The functions of convex-helpers builders: of queries and mutations (as found), and of actions. */
  private readonly middlewares: Array<{ fn: FnNode; kind: Candidate["kind"]; name: string; at?: ts.Identifier }> = [];
  private readonly actionMiddlewares = new Set<FnNode>();
  /** Each `onSuccess` of a customization, and what it runs in. */
  readonly hookKinds = new Map<FnNode, BuilderKind>();
  /** What a customization of a query or a mutation gives with an `onSuccess` that is not found. */
  unseenHook: ts.Node | undefined;
  /** Those of a query or mutation builder that action code uses too: they stay async (`addMiddlewares`). */
  readonly sharedWithActions = new Set<FnNode>();
  /** Who may call each function (callers.ts); from the end of step 1. */
  callers!: Callers;
  handedOut!: HandedOut;
  /** Who may run each function: in one run, and in one of two that may be compared (run-by.ts). */
  readonly oneRun = new RunBy(this, true);
  readonly twoRuns = new RunBy(this, false);
  /**
   * The function of a query or mutation builder becomes synchronous, whatever the type of its ctx: `(ctx: { auth: Auth })`.
   * Not when something else may call it: in an action `ctx.auth.getUserIdentity()` is a Promise, always truthy without its `await`,
   * so a check would pass for everyone. (The function of an action builder is not followed: builders.ts reads it, and refuses.)
   */
  private addMiddlewares(): void {
    for (const fn of this.actionMiddlewares) for (const hook of this.hooksOf(fn)) this.hookKinds.set(hook, "action");
    this.each(this.middlewares, (m) => m.fn, ({ fn, kind, name }) => {
      for (const hook of this.hooksOf(fn)) this.hookKinds.set(hook, kind);
      const gives = this.returnsOf(fn).filter((r) => !!r && !!this.checker.getNonNullableType(this.checker.getTypeAtLocation(r)).getProperty("onSuccess"));
      if (gives.length > this.hooksOf(fn).length) this.unseenHook ??= gives[0] ?? undefined;
      const caller = this.callers.unseen(fn);
      if (caller) {
        // Queries and mutations get a copy of it, or the builder is one that refuses.
        const p = paramsOf(fn)[0];
        const copy = p && !this.actionMiddlewares.has(fn) && !this.candidates.has(fn) && !this.insideAction(fn) && this.hooksOf(fn).every((h) => isInside(h, fn)) ? this.twinShape(fn, p, this.takesAction(fn)) : "";
        if (typeof copy !== "string") {
          this.add(fn, kind, "helper", this.nameOf(fn)).mixed = { ...copy, param: p!, caller };
          this.bind(p!.name, ["ctx"]);
        } else if (!this.candidates.get(fn)?.mixed) this.sharedWithActions.add(fn);
        return;
      }
      this.add(fn, kind, "middleware", name);
      const p = paramsOf(fn)[0];
      if (p) this.bind(p.name, ["ctx"]);
      // `onSuccess: ({ ctx, args, result }) => …`: `ctx` is the one `input` got. (One written there is nested in it.)
      for (const hook of this.hooksOf(fn)) {
        if (this.callers.unseen(hook)) continue;
        const got = paramsOf(hook)[0]?.name;
        if (got && ts.isObjectBindingPattern(got)) for (const x of got.elements) if (!x.dotDotDotToken && keyOf(x.propertyName ?? x.name) === "ctx") this.bind(x.name, ["ctx"]);
        if (!isInside(hook, fn)) this.add(hook, kind, "middleware", `${name}'s onSuccess`);
      }
    });
  }
  /** Who may call a function besides queries and mutations: `` `check(ctx as any)`, users.ts:12 ``. */
  useWhat(fn: FnNode): string {
    const say = (at: ts.Node): string => (isFnNode(at) ? `what calls it cannot be seen, ${this.where(at)}` : `\`${useText(at)}\`, ${this.where(at)}`);
    const [at, top] = [this.callers.unseen(fn) ?? fn, this.callers.topOf(fn) ?? fn];
    return at === top ? say(at) : `${say(at)}; in the end, because of ${isFnNode(top) ? `${this.nameOf(top)}: ` : ""}${say(top)}`;
  }
  /** The parameters of a function that are one that returns a Promise, and that it gives no other value. */
  private givenFns(fn: FnNode): ts.ParameterDeclaration[] {
    return fn.parameters.filter((p) => ts.isIdentifier(p.name) && !p.dotDotDotToken && this.isCallback(p.type) && !this.reassigned(p));
  }
  private addCallbacks(fn: FnNode): void {
    const params = this.givenFns(fn);
    if (!params.length) return;
    const c = this.candidates.get(fn);
    if (c) {
      if (!c.mixed && c.role === "helper") c.callbacks = params;
      return;
    }
    if (!(isAsync(fn) || promiseReturn(fn) || (!fn.type && this.givesPromise(fn)) || this.isLoader(fn, params)) || this.actionHandlers.has(fn) || this.insideAction(fn) || this.takesAction(fn)) return;
    const shape = this.twinShape(fn);
    // (The original and its copy have a type each, where it is written there.)
    if (typeof shape === "string" || !params.every((p) => promiseFn(p.type))) return;
    const h = this.add(fn, "query", "helper", this.nameOf(fn));
    h.pure = true;
    h.mixed = { ...shape, param: params[0]! };
    h.callbacks = params;
    if (this.isLoader(fn, params)) h.isLoader = true;
  }
  /** Whether a function gives one of its own that runs what it is given: `(load) => { let p; return () => (p ??= load()); }`. */
  private isLoader(fn: FnNode, params: readonly ts.ParameterDeclaration[]): boolean {
    const back = this.returnsOf(fn).map((r) => r && skipOuter(r));
    return !!back.length && back.every((r) => !!r && isFnNode(r) && params.some((p) => this.refsOf(p).some((x) => fnOf(x) === r)));
  }
  /**
   * The type of a callback that returns a Promise: written there (`promiseFn`), or that of a member (`Checks["book"]`), which
   * goes with the function: of `type Checks = ReturnType<typeof checks>`, or a type that is written for it (written-types.ts).
   */
  isCallback(t: ts.TypeNode | undefined, depth = 0): boolean {
    if (!t || promiseFn(t)) return !!t;
    const [of, ...more] = (ts.isUnionTypeNode(t) ? [...t.types] : [t]).filter((x) => !isNone(x));
    if (!of || more.length) return false;
    // (`type MayBook = Checks["book"]`, and `Checks["book"] | null`.)
    const d0 = ts.isTypeReferenceNode(of) && !of.typeArguments && ts.isIdentifier(of.typeName) && depth < 4 ? this.declOf(of.typeName) : undefined;
    if (d0 && ts.isTypeAliasDeclaration(d0) && !d0.typeParameters && this.inProject(d0) && !promiseFn(d0.type)) return this.isCallback(d0.type, depth + 1);
    if (!ts.isIndexedAccessTypeNode(of)) return false;
    const [s, ...others] = this.checker.getTypeFromTypeNode(of).getCallSignatures();
    const d = s && !others.length ? s.declaration : undefined;
    return !!d && this.inProject(d) && (isFnNode(d) || ts.isMethodSignature(d) || ts.isFunctionTypeNode(d)) && !!this.checker.getPropertyOfType(this.checker.getApparentType(s!.getReturnType()), "then");
  }
  /** Whether a function with no return type written returns a Promise, by its type. */
  private givesPromise(fn: FnNode): boolean {
    const s = this.checker.getSignatureFromDeclaration(fn);
    return !!s && !!this.checker.getPropertyOfType(this.checker.getApparentType(s.getReturnType()), "then");
  }
  /** The candidate and the parameter a call to a callback parameter runs (`fn(x)` in `asyncMap(list, fn)`). */
  private callbackParam(e: ts.Expression): { c: Candidate; p: ts.ParameterDeclaration } | undefined {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.declOf(x) : undefined;
    if (!d || !ts.isParameter(d) || !isFnNode(d.parent) || this.reassigned(d)) return undefined;
    const c = this.candidates.get(d.parent);
    return c?.callbacks?.includes(d) ? { c, p: d } : undefined;
  }
  /** What keeps a function handed over as a callback from being synchronous (undefined: nothing). */
  callbackBlock(arg: ts.Expression | undefined, depth = 0): Klass | undefined {
    if (!arg || !isGiven(arg) || skipOuter(arg).kind === ts.SyntaxKind.NullKeyword) return undefined;
    const own = this.callbackParam(arg);
    if (own) return own.c.mixed ? (this.sync.has(own.c.node) ? undefined : { k: "promise", why: this.asyncFnWhat(own.c.node), root: { kind: "async-function", at: arg, decl: own.c.node } }) : this.siteBlock(own.c, own.p, depth + 1);
    const fns = this.callbacksOf(arg);
    if (!fns) return { k: "promise", why: `its callback \`${norm(arg, 40)}\` is not a function the analysis can see`, root: { kind: "promise-all", at: arg } };
    for (const f of fns) {
      const b = this.fnBlock(f, arg, depth);
      if (b) return b;
    }
    return undefined;
  }
  private fnBlock(f: FnNode, arg: ts.Expression, depth: number): Klass | undefined {
    const c = this.candidateOf(f);
    if (c) return this.sync.has(f) ? undefined : { k: "promise", why: `its callback ${this.cascadeWhat(c)}`, io: c.blockers.some((b) => b.io), via: c };
    if (isAsync(f) || promiseReturn(f)) return { k: "promise", why: `its callback ${this.asyncFnWhat(f)}`, root: { kind: "async-function", at: arg, decl: f } };
    return this.badReturn(f, depth);
  }
  /** The functions the project hands to the callback parameter a call runs; undefined when `e` is not one, or some are out of sight. */
  handedTo(e: ts.Expression, depth = 0): FnNode[] | undefined {
    const own = this.callbackParam(e);
    const refs = own && depth < 6 ? this.refsTo(own.c.node) : undefined;
    if (!own || !refs) return undefined;
    const i = paramsOf(own.c.node).indexOf(own.p);
    const out: FnNode[] = [];
    for (const r of refs) {
      if (inType(r)) continue;
      const callee = upParens(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      const call = ts.isCallExpression(callee.parent) && callee.parent.expression === callee && !callee.parent.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? callee.parent : undefined;
      if (!call) return undefined;
      const arg = isGiven(call.arguments[i]) ? call.arguments[i] : own.p.initializer; // (`fn = load`: of a call that gives none)
      if (!arg || skipOuter(arg).kind === ts.SyntaxKind.NullKeyword) continue;
      const more = this.callbacksOf(arg) ?? this.handedTo(arg, depth + 1);
      if (!more) return undefined;
      out.push(...more);
    }
    return out;
  }
  /** What runs for each item of `list.map(e)`: that function, or what every call of the project hands over as `e`, a callback parameter. */
  eachFns(e: ts.Expression): FnNode[] | undefined {
    return this.callbacksOf(e) ?? this.handedTo(e);
  }
  /** What some call hands to a callback parameter that is not synchronous (undefined: every call hands a synchronous function). */
  private siteBlock(c: Candidate, p: ts.ParameterDeclaration, depth: number): Klass | undefined {
    const name = (p.name as ts.Identifier).text;
    const refs = depth > 6 ? null : this.refsTo(c.node);
    const i = paramsOf(c.node).indexOf(p);
    for (const r of refs ?? [undefined]) {
      if (r && inType(r)) continue;
      const callee = r && upParens(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      const call = callee?.parent;
      if (!call || !ts.isCallExpression(call) || call.expression !== callee || call.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return { k: "promise", why: `\`${name}\`, a function its callers hand over, and not every call of \`${c.name}\` can be followed`, root: { kind: "async-function", at: p, decl: c.node } };
      const b = this.callbackBlock(call.arguments[i], depth);
      if (b) return { ...b, why: `\`${name}\`, which the call at ${this.where(call)} hands over: ${b.why}` };
    }
    const b = p.initializer && this.callbackBlock(p.initializer, depth);
    return b ? { ...b, why: `\`${name}\`, of a call that hands over none: ${b.why}` } : undefined;
  }
  /** What keeps a call of a helper that takes callbacks from being synchronous at this place. */
  private callbacksBlock(call: ts.CallExpression, c: Candidate, depth: number): Klass | undefined {
    for (const p of c.callbacks ?? []) {
      const i = paramsOf(c.node).indexOf(p);
      if (call.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return { k: "promise", why: `\`${c.name}\`, whose callback is in a spread`, root: { kind: "async-function", at: call, decl: c.node } };
      const b = this.callbackBlock(isGiven(call.arguments[i]) ? call.arguments[i] : p.initializer, depth);
      if (b) return { ...b, why: `\`${c.name}\`, ${b.why}` };
    }
    return undefined;
  }
  /** `asyncMap(list, fn)` of convex-helpers: `Array.from(list, fn)` once `list` and `fn` are synchronous. */
  asyncMapOf(call: ts.CallExpression): { list: ts.Expression; fn: ts.Expression } | undefined {
    const imp = this.importOf(call.expression);
    const [list, fn] = call.arguments;
    return imp?.module === "convex-helpers" && imp.name === "asyncMap" && ts.isIdentifier(skipOuter(call.expression)) && call.arguments.length === 2 && list && fn && !ts.isSpreadElement(list) && !ts.isSpreadElement(fn) ? { list, fn } : undefined;
  }
  /** The names the output no longer uses (`asyncMap`, replaced by `Array.from`): their import goes when none is left. */
  readonly replaced = new Set<ts.Identifier>();

  /** A function with a parameter typed with an ActionCtx (alone or in a union). */
  private takesAction(fn: FnNode): boolean {
    return fn.parameters.some((p) => !!this.ctxType(p.type)?.kinds.has("action"));
  }
  /** An async function outside actions that is not a candidate yet: may it become a pure one? */
  private mayBePure(fn: FnNode): boolean {
    return isAsync(fn) && !this.candidates.has(fn) && !this.actionHandlers.has(fn) && !this.insideAction(fn) && !this.takesAction(fn);
  }
  /** The same of one that is not `async`, and has given back the Promise of a function that hashes (`passedOn`). */
  private mayPassOn(fn: FnNode): boolean {
    return !isAsync(fn) && this.canPassOn(fn) && !this.candidates.has(fn) && !this.insideAction(fn) && !this.takesAction(fn) && this.mayGivePromise(fn);
  }
  /** Whether one of the types a function returns is a Promise (`Promise<string> | null`). */
  private mayGivePromise(fn: FnNode): boolean {
    const t = this.checker.getSignatureFromDeclaration(fn)?.getReturnType();
    return !!t && this.hasPromise(t);
  }
  /** A call or a name that stays one when it is rewritten (no `?.`, whose short circuit parentheses end). */
  private plainCall(x: ts.Expression): boolean {
    if (ts.isIdentifier(x)) return true;
    if (!(ts.isCallExpression(x) || ts.isPropertyAccessExpression(x)) || ts.isOptionalChain(x)) return false;
    return !ts.isCallExpression(x) || !(this.promiseStatic(x) || isSettle(x) || this.subtleMethod(x));
  }
  /** Whether `fn` awaits a WebCrypto call that has a synchronous form. */
  private awaitsCrypto(fn: FnNode): boolean {
    let hit = false;
    forEachDirect(fn, (n) => {
      const x = hit ? undefined : (n as ts.Node) === fn.body && ts.isExpression(n) ? skipOuter(n) : (ts.isAwaitExpression(n) || ts.isReturnStatement(n)) && n.expression ? skipOuter(n.expression) : undefined;
      if (x && ts.isCallExpression(x)) hit = !!this.subtleMethod(x) && !!this.cryptoPlan(x);
    });
    return hit;
  }
  /** Whether nothing that uses `fn` in the project tells its value from its Promise (`asPromise`), so making it synchronous changes no caller. */
  private awaitedOnly(fn: FnNode): boolean {
    return this.asPromise(fn) === undefined;
  }
  /**
   * The first use of `fn` that may tell its value from its Promise; null when its uses cannot all be found. The others are a call whose
   * result, itself or in a branch (`own ? hash(own) : undefined`), is awaited, returned by an async function, or an item of the list of
   * a `Promise.all`: one that is written there, or what `list.map((x) => hash(x))` or `list.map(hash)` gives. (Whether the calls beside
   * it there see a difference is asked once it is synchronous: `StartedCalls`.) A function that is not `async` may give it back too
   * (`const sign = (loan: string) => hash(loan)`), when the same is so of each use of that one: else, the use of that one is given.
   */
  asPromise(fn: FnNode): ts.Identifier | null | undefined {
    if (this.asking.has(fn) || this.noUse.has(fn)) return undefined; // (one that calls itself)
    const isFirst = !this.asking.size;
    if (isFirst) this.noUseYet.clear();
    this.asking.add(fn);
    const use = this.useAsPromise(fn);
    this.asking.delete(fn);
    if (use === undefined) {
      this.noUse.add(fn);
      this.noUseYet.add(fn);
    } else if (isFirst) for (const f of this.noUseYet) this.noUse.delete(f);
    return use;
  }
  private readonly asking = new Set<FnNode>();
  /**
   * Those of which `asPromise` found no such use. One that was found in a circle rests on those that were asked then, above it: a use of one of them
   * ends the whole question, so it holds as long as that goes on, and for good when the first one that was asked has none either. Else those that
   * were found on the way (`noUseYet`) are asked again.
   */
  private readonly noUse = new Set<FnNode>();
  private readonly noUseYet = new Set<FnNode>();
  /** The functions that are not `async` and give back the Promise of one that `asPromise` was asked of. */
  private readonly givesBack = new Set<FnNode>();
  /** Of each function, those that give back its Promise and may be synchronous with it. */
  private readonly passedOn = new Map<FnNode, Set<FnNode>>();
  private useAsPromise(fn: FnNode): ts.Identifier | null | undefined {
    const isItem = (list: ts.Node): boolean => {
      const u = upParens(list);
      const p = u.parent;
      if (ts.isSpreadElement(p)) return ts.isArrayLiteralExpression(p.parent) && isItem(p.parent);
      return ts.isCallExpression(p) && this.promiseStatic(p) === "all" && p.arguments[0] === u;
    };
    let of: ts.Identifier | undefined;
    const awaited = (call: ts.Node): boolean => {
      if (awaitOf(call)) return true;
      const u = upParens(call);
      const p = u.parent;
      if (ts.isConditionalExpression(p) && p.condition !== u) return awaited(p);
      if (ts.isArrayLiteralExpression(p)) return isItem(p);
      let home: ts.Node | undefined = p;
      if (ts.isReturnStatement(p)) while (home && !isFnNode(home)) home = home.parent;
      if (!home || !isFnNode(home) || !(ts.isReturnStatement(p) || home.body === u)) return false;
      return isAsync(home) || mapped(home) || passes(home);
    };
    const passes = (home: FnNode): boolean => {
      this.givesBack.add(home);
      if (!this.canPassOn(home)) return false;
      const use = this.asPromise(home);
      if (use) of = use;
      if (use !== undefined) return false;
      this.passedOn.set(fn, (this.passedOn.get(fn) ?? new Set()).add(home));
      return true;
    };
    /** Given to the `map` of a list. */
    const mapped = (f: ts.Node): boolean => {
      const u = upParens(f);
      const to = u.parent;
      return ts.isCallExpression(to) && to.arguments[0] === u && ts.isPropertyAccessExpression(to.expression) && to.expression.name.text === "map" && !ts.isOptionalChain(to) && this.isArray(to.expression.expression) && isItem(to);
    };
    const refs = this.refsTo(fn);
    const use = refs && refs.find((r) => {
      const callee = ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r;
      const call = upParens(callee).parent;
      return !(ts.isCallExpression(call) && upParens(call.expression) === upParens(callee) ? awaited(call) : mapped(callee));
    });
    return of ?? use;
  }
  /** `const sign: Sign = (loan) => hash(loan)`: that type would still say a Promise. */
  private isTypedElsewhere(fn: FnNode): boolean {
    const d = this.declName(fn)?.parent;
    return !!d && ts.isVariableDeclaration(d) && !!d.type;
  }
  private canPassOn(fn: FnNode): boolean {
    return !(fn as ts.FunctionDeclaration).asteriskToken && !this.overloads(fn).length && !this.isTypedElsewhere(fn);
  }
  /** Whether a call is what `fn` returns, itself or in a branch. */
  private isReturned(call: ts.Node, fn: FnNode): boolean {
    const u = upParens(call);
    const p = u.parent;
    return ts.isConditionalExpression(p) && p.condition !== u ? this.isReturned(p, fn) : ts.isReturnStatement(p) || fn.body === u;
  }
  /** Whether the type of a call has a Promise. */
  private mayWait(call: ts.Expression): boolean {
    return this.hasPromise(this.checker.getTypeAtLocation(call));
  }
  hasPromise(t: ts.Type): boolean {
    return (t.isUnion() ? t.types : [t]).some((x) => !!this.checker.getPropertyOfType(this.checker.getApparentType(x), "then"));
  }
  /** Those that give back the Promise of `fn`, say so in the type they are written with, and stay as they are. */
  private *staysPassed(fn: FnNode): Generator<FnNode> {
    for (const f of this.passedOn.get(fn) ?? []) if (!this.becomesSync(f) && promiseText(f.type) !== undefined) yield f;
  }

  /** The name a function is declared under (`function f`, `const f = ...`), or undefined (a default export too). */
  declName(fn: FnNode): ts.Identifier | undefined {
    if (ts.isFunctionDeclaration(fn)) return fn.name && !isDefaultExport(fn) ? fn.name : undefined;
    const d = upParens(fn).parent;
    return ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.initializer && upParens(skipOuter(d.initializer)) === upParens(fn) ? d.name : undefined;
  }
  private readonly refCache = new Map<FnNode, ts.Identifier[] | null>();
  /**
   * The references to `fn` across the project (calls, callbacks, `ns.fn`), without its declaration and import/export
   * specifiers; null when one cannot be followed: a default export, a re-export (`export { f } from`, `export { f as g }`).
   */
  refsTo(fn: FnNode): ts.Identifier[] | null {
    const hit = this.refCache.get(fn);
    if (hit !== undefined) return hit;
    const decl = this.declName(fn);
    let out: ts.Identifier[] | null = decl ? [] : null;
    if (decl)
      for (const n of this.naming(fn, decl.text, "function")) {
        const p = n.parent;
        if (n === decl || ts.isImportSpecifier(p) || (ts.isFunctionDeclaration(p) && p.name === n)) continue; // (a binding: its references are here too)
        if (!ts.isExportSpecifier(p) && !ts.isExportAssignment(p)) out?.push(n);
        else if (ts.isExportAssignment(p) || p.parent.parent.moduleSpecifier || (p.propertyName && p.propertyName.text !== p.name.text)) out = null;
      }
    this.refCache.set(fn, out);
    return out;
  }

  /** Whether `e` is a module by its name: `lib`, `lib.rules` (`export * as rules`), a `const` of one, `await import("./lib")`. */
  isModule(e: ts.Expression): boolean {
    let x = skipOuter(e);
    if (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
    if (ts.isCallExpression(x)) return x.expression.kind === ts.SyntaxKind.ImportKeyword;
    const s = this.symbolOf(ts.isPropertyAccessExpression(x) ? x.name : x);
    if (s && (s.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(s) : s).flags & ts.SymbolFlags.ValueModule) return true;
    const init = ts.isIdentifier(x) ? this.constInit(x) : undefined;
    return !!init && this.isModule(init);
  }

  /**
   * Whether a mixed-ctx helper can get a synchronous copy: a top-level function or const, whose ctx is only read
   * (`ctx.x`, passed on) so that narrowing its type keeps it valid, referenced only in forms the copy's name can
   * replace (a local name, a named import, `ns.f`). The shape, or why not.
   */
  private twinShape(fn: FnNode, ctx?: ts.ParameterDeclaration, narrows = true): { stmt: ts.Statement; name: ts.Identifier } | string {
    if (this.candidates.has(fn)) return "another of its parameters is a ctx too";
    if (this.overloads(fn).length) return "it has overloads";
    const name = this.declName(fn);
    let stmt: ts.Statement | undefined;
    if (name && ts.isFunctionDeclaration(fn) && ts.isSourceFile(fn.parent)) stmt = fn;
    else if (name && ts.isVariableDeclaration(name.parent) && ts.isVariableDeclarationList(name.parent.parent) && name.parent.parent.declarations.length === 1 && ts.isVariableStatement(name.parent.parent.parent) && ts.isSourceFile(name.parent.parent.parent.parent)) stmt = name.parent.parent.parent;
    if (!name || !stmt) return "it is not a named top-level function";
    const p = ctx;
    if (p && narrows && ts.isIdentifier(p.name)) {
      const sym = this.symbolOf(p.name);
      let bad: ts.Node | undefined;
      const visit = (n: ts.Node): void => {
        if (bad) return;
        if (ts.isIdentifier(n) && n !== p.name && n.text === p.name.getText() && this.symbolOf(n) === sym) {
          const u = upParens(n);
          const q = u.parent;
          const ok = (ts.isPropertyAccessExpression(q) && q.expression === u) || (ts.isCallExpression(q) && q.arguments.includes(u as ts.Expression));
          if (!ok) bad = q;
        }
        ts.forEachChild(n, visit);
      };
      if (fn.body) visit(fn.body);
      if (bad) return `it inspects its ctx: \`${norm(bad, 50)}\``;
    }
    const refs = this.refsTo(fn);
    if (!refs) return "it is a default export or re-exported";
    if ((this.symbolOf(name)?.declarations?.length ?? 0) > 1) return "it has overloads";
    for (const r of refs) {
      const d = this.symbolOf(r)?.declarations?.[0];
      // (`RULES[kind].f` may be of a module that has no copy.)
      const named = ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? this.isModule(r.parent.expression) : d && (ts.isImportSpecifier(d) || d === name.parent || d === fn);
      if (!named) return `\`${norm(r.parent, 50)}\` (${this.where(r)}) names it in a form the copy cannot take`;
      // `need.locked = true`: the copy would read its own.
      const x = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      const q = x.parent;
      const given = ts.isCallExpression(q) && q.expression !== x ? skipOuter(q.expression) : undefined;
      const member = (ts.isPropertyAccessExpression(q) || ts.isElementAccessExpression(q)) && q.expression === x;
      const asCall = member && ts.isPropertyAccessExpression(q) && ["call", "apply", "bind"].includes(q.name.text) && ts.isCallExpression(q.parent) && q.parent.expression === q;
      if ((member && !asCall) || (given && ts.isPropertyAccessExpression(given) && ["Object", "Reflect"].includes(given.expression.getText()))) return `\`${norm(q, 50)}\` (${this.where(r)}) uses it as an object`;
    }
    return { stmt, name };
  }

  /** Whether a function is only an action's: what it does with its ctx stays async. */
  isActions(fn: FnNode): boolean {
    return !this.candidates.has(fn) && (this.actionHandlers.has(fn) || this.insideAction(fn) || this.takesAction(fn));
  }
  private insideAction(n: ts.Node): boolean {
    if (this.auth?.owns(n)) return true; // it runs in the Auth Durable Object, as an action's code does
    for (let p: ts.Node | undefined = n; p; p = p.parent) if (isFnNode(p) && this.actionHandlers.has(p)) return true;
    return false;
  }

  private visitCall(n: ts.CallExpression): void {
    const kind = this.builderKind(n.expression);
    if (kind) {
      const h = this.handlerOf(n);
      if (kind !== "action" && !this.builderKind(n) && !(h && this.isFixed(n, h))) this.unreadHandler(n, kind);
      if (!h) return;
      if (kind === "action") {
        this.actionHandlers.add(h);
        return;
      }
      this.add(h, kind, "handler", this.nameOf(n));
      this.builders.set(h, [...this.builtOver(h), n.expression]);
      const p = paramsOf(h)[0];
      if (p) this.bind(p.name, ["ctx"]);
      return;
    }
    const callee = this.importOf(n.expression);
    // convex-helpers middlewares: customQuery(base, customCtx(fn)) / customQuery(base, { args, input })
    if (callee && CUSTOM_BUILDERS.has(callee.name) && n.arguments[0]) {
      const base = this.builderKind(n.arguments[0]);
      const mw = n.arguments[1] && this.middlewareOf(n.arguments[1]);
      if (mw && (base === "query" || base === "mutation")) this.middlewares.push({ fn: mw, kind: base, name: this.nameOf(n), ...this.middlewareName(n.arguments[1]!) });
      else if (mw) this.actionMiddlewares.add(mw);
      return;
    }
    const given = this.components.callback(n);
    if (given) {
      const name = `${this.nameOf(n)}'s ${given.name}`;
      if (!given.fn) this.find(given.at, "manual", "unread-handler", `${name}: \`${norm(given.at, 60)}\` was not followed. Ember's component runs it in a ${given.kind}, which is synchronous (PLAN D6): write the function in place, or take \`async\` and \`await\` out of it by hand`);
      else if (isInside(given.fn, n)) {
        this.add(given.fn, given.kind, "handler", name);
        const p = paramsOf(given.fn)[0];
        if (p) this.bind(p.name, ["ctx"]);
      } else this.middlewares.push({ fn: given.fn, kind: given.kind, name, ...(ts.isIdentifier(skipOuter(given.at)) ? { at: skipOuter(given.at) as ts.Identifier } : {}) });
      return;
    }
    // convex-helpers triggers: <triggers>.register("table", fn)
    const on = skipOuter(n.expression);
    const registry = ts.isPropertyAccessExpression(on) && on.name.text === "register" ? skipOuter(on.expression) : undefined;
    if (registry && ts.isIdentifier(registry)) {
      const made = this.constInit(registry);
      const init = made && skipOuter(made);
      // (By its declaration: a file that imports it has a name of its own for it.)
      const of = this.declOf(registry);
      const reg = of && ts.isVariableDeclaration(of) ? this.symbolOf(of.name) : undefined;
      if (!init || !reg || !ts.isNewExpression(init) || this.importOf(init.expression)?.name !== "Triggers") return;
      const [t, f] = n.arguments;
      const fn = f ? this.functionOf(f) : undefined;
      const loop = this.registerLoop(n);
      const tables = loop?.tables ?? (t && ts.isStringLiteralLike(t) ? [t.text] : []);
      for (const table of tables) this.triggerRegistrations.push({ call: n, table, fn: fn && isFnNode(skipOuter(f!)) ? fn : null, registry: reg, ...(loop ? { loop } : {}) });
      for (const table of tables.length ? tables : ["*"]) this.triggers.push({ table, fn });
      if (fn) {
        this.add(fn, "mutation", "trigger", `trigger ${tables.join(", ") || "?"}`);
        const p = paramsOf(fn)[0];
        if (p) this.bind(p.name, ["ctx"]);
      }
    }
  }

  /** Where a customization names its function: what is written there may be the name of a copy. */
  private middlewareName(e: ts.Expression, depth = 0): { at?: ts.Identifier } {
    e = skipOuter(e);
    const name = (x: ts.Expression | undefined) => (x && ts.isIdentifier(skipOuter(x)) ? { at: skipOuter(x) as ts.Identifier } : {});
    if (ts.isCallExpression(e)) return this.importOf(e.expression)?.name === "customCtx" ? name(e.arguments[0]) : e.arguments[0] ? this.middlewareName(e.arguments[0], depth) : {};
    if (ts.isIdentifier(e)) {
      const init = depth < 8 ? this.constInit(e) : undefined;
      return init ? this.middlewareName(init, depth + 1) : {};
    }
    const p = ts.isObjectLiteralExpression(e) ? e.properties.find((x) => keyOf(x.name) === "input") : undefined;
    return p && ts.isPropertyAssignment(p) ? name(p.initializer) : p && ts.isShorthandPropertyAssignment(p) ? { at: p.name } : {};
  }
  /** Whether every query and mutation builder made with `fn` takes its synchronous copy. */
  buildersCopy(fn: FnNode): boolean {
    const t = this.twins.get(fn);
    return !!t && this.sync.has(fn) && this.middlewares.every((m) => m.fn !== fn || t.refs.some((r) => r.id === m.at));
  }
  /** The `fn` of `customCtx(fn)` or the `input` of `{ args, input }`, written there or held by a constant. */
  middlewareOf(e: ts.Expression, depth = 0): FnNode | undefined {
    e = skipOuter(e);
    if (ts.isCallExpression(e) && e.arguments[0]) {
      const name = this.importOf(e.expression)?.name;
      return name === "customCtx" ? this.functionOf(e.arguments[0]) : name === "customCtxAndArgs" ? this.middlewareOf(e.arguments[0], depth) : undefined;
    }
    if (ts.isIdentifier(e)) {
      const init = depth < 8 ? this.constInit(e) : undefined;
      return init && !isFnNode(skipOuter(init)) ? this.middlewareOf(init, depth + 1) : undefined;
    }
    return ts.isObjectLiteralExpression(e) ? this.memberFn(e, "input") : undefined;
  }
  /** The function an object literal has as `name`: a method, a value, or a shorthand. */
  memberFn(o: ts.ObjectLiteralExpression, name: string): FnNode | undefined {
    const p = o.properties.find((x) => keyOf(x.name) === name);
    if (!p || ts.isMethodDeclaration(p)) return p;
    if (ts.isPropertyAssignment(p)) return this.functionOf(p.initializer);
    return ts.isShorthandPropertyAssignment(p) ? this.fnOfDecl(this.checker.getShorthandAssignmentValueSymbol(p)?.declarations?.map((d) => (ts.isImportSpecifier(d) ? this.declOf(d.name) : d))[0]) : undefined;
  }
  /** The `onSuccess` functions a customization's `input` returns: convex-helpers runs them after the handler. */
  hooksOf(input: FnNode): FnNode[] {
    const out = this.returnsOf(input).map((r) => {
      const x = r && skipOuter(r);
      const o = x && ts.isIdentifier(x) ? this.constInit(x) : x;
      const y = o && skipOuter(o);
      return y && ts.isObjectLiteralExpression(y) ? this.memberFn(y, "onSuccess") : undefined;
    });
    return [...new Set(out.filter((f) => f !== undefined))];
  }

  /** Whether a function is given to what a package declares, or to a builder: the type there is not the app's, and to ask for it goes through every builder under it. */
  private isGivenOutside(fn: ts.Node): boolean {
    let x: ts.Node = fn;
    while (ts.isParenthesizedExpression(x.parent) || ts.isObjectLiteralElement(x.parent) || ts.isObjectLiteralExpression(x.parent) || ts.isArrayLiteralExpression(x.parent)) x = x.parent;
    const call = x.parent;
    if (!ts.isCallExpression(call) || call.expression === x) return false;
    if (this.builderKind(call.expression)) return true;
    const callee = skipOuter(call.expression);
    const d = this.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
    return !!this.importOf(callee) && !(d && this.inProject(d) && !ts.isImportSpecifier(d) && !ts.isImportClause(d) && !ts.isNamespaceImport(d));
  }
  /** The type the app writes for a function where it goes: `entry({ flush: async (ctx, run) => … })`, `{ check: hasCopies }`. */
  givenSignature(at: ts.Expression | ts.MethodDeclaration | ts.ShorthandPropertyAssignment | FnNode): ts.SignatureDeclaration | undefined {
    const isMember = ts.isMethodDeclaration(at) || ts.isShorthandPropertyAssignment(at);
    if (!isMember && !ts.isExpression(at)) return undefined;
    if (this.isGivenOutside(at)) return undefined;
    const member = isMember && ts.isObjectLiteralExpression(at.parent) ? this.checker.getContextualType(at.parent)?.getProperty(at.name.getText()) : undefined;
    const t = isMember ? member && this.checker.getTypeOfSymbolAtLocation(member, at) : this.checker.getContextualType(at);
    const [of, ...more] = t ? this.checker.getSignaturesOfType(this.checker.getNonNullableType(t), ts.SignatureKind.Call) : [];
    const d = more.length ? undefined : of?.declaration;
    return d && !ts.isJSDocSignature(d) && this.inProject(d) ? d : undefined;
  }
  /** Whether a type is that of what a helper runs: it is written again with the helper, or with its copy. */
  isHelpersOwn(d: ts.Node): boolean {
    const c = ts.isParameter(d.parent) ? this.candidates.get(d.parent.parent as FnNode) : undefined;
    // (One that makes a function of it, `memoize(load)`, and stays as it is: its type is any other.)
    return !!c?.callbacks?.includes(d.parent as ts.ParameterDeclaration) && (!c.isLoader || this.becomesSync(c.node) || this.twins.has(c.node));
  }
  /** The files of the app. */
  sources(): ts.SourceFile[] {
    return this.program.getSourceFiles().filter((sf) => this.files.has(sf.fileName) && !sf.isDeclarationFile);
  }
  private givenType(fn: FnNode, p: ts.ParameterDeclaration): ts.TypeNode | undefined {
    const at = this.givenSignature(fn)?.parameters.filter((x) => !(ts.isIdentifier(x.name) && x.name.text === "this"))[paramsOf(fn).indexOf(p)];
    return at?.dotDotDotToken ? undefined : at?.type;
  }
  private visitParams(fn: FnNode): void {
    if (!fn.body) return; // (an overload, `declare`, `abstract`: what runs is another declaration)
    for (const p of fn.parameters) {
      const t = this.ctxType(p.type ?? this.givenType(fn, p));
      if (!t) continue;
      const hasAction = t.kinds.has("action");
      if (hasAction && t.kinds.size > 1) {
        // (That of a builder, a handler or a trigger is one already: it has a copy, becomes synchronous, or says why not.)
        const own = this.candidates.get(fn);
        if (own && p === (own.mixed?.param ?? paramsOf(fn)[0])) continue;
        const twin = this.twinShape(fn, p);
        if (typeof twin === "string") {
          this.find(p, "manual", "mixed-ctx", `${this.nameOf(fn)} takes both a query/mutation ctx and an ActionCtx: in Ember the first is synchronous and the second is not, and no synchronous copy can be made (${twin}); split it (one sync helper for queries/mutations, the action calls it through ctx.runQuery/runMutation)`);
          continue;
        }
        this.bind(p.name, t.path);
        this.add(fn, t.kinds.has("mutation") ? "mutation" : "query", "helper", this.nameOf(fn)).mixed = { ...twin, param: p };
        continue;
      }
      if (hasAction) continue;
      const caller = this.callers.unseen(fn);
      if (caller && !this.candidates.has(fn)) {
        if (!fn.body) return; // (An overload: the one with a body answers.)
        // Not only queries and mutations may run it: these get a copy, or it stays as it is.
        if (this.insideAction(fn) || this.sharedWithActions.has(fn)) return;
        const twin = this.twinShape(fn, p, false);
        if (typeof twin === "string") {
          if (this.callers.isUsed(fn)) {
            this.find(p, "manual", "mixed-ctx", `${this.nameOf(fn)} takes a query/mutation ctx, and ${OTHERS} (${this.useWhat(fn)}). In an action ${ALWAYS_TRUE}, so it stays async, and no synchronous copy can be made (${twin}): split it (one sync helper for queries and mutations, one async for actions)`);
            this.unseenItems.set(this.findings.at(-1)!, fn);
          }
          return;
        }
        this.bind(p.name, t.path);
        this.add(fn, t.kinds.has("mutation") ? "mutation" : "query", "helper", this.nameOf(fn)).mixed = { ...twin, param: p, caller };
        continue;
      }
      this.bind(p.name, t.path);
      this.add(fn, t.kinds.has("mutation") ? "mutation" : "query", "helper", this.nameOf(fn));
    }
  }

  private addNested(c: Candidate): void {
    const visit = (n: ts.Node) => {
      if (n !== c.node && isFnNode(n) && n.body) {
        const own = this.add(n, c.kind, "nested", `${c.name} (nested function)`, c);
        const params = this.givenFns(n);
        if (params.every((p) => promiseFn(p.type)) && this.isLoader(n, params)) {
          own.callbacks = params;
          own.isLoader = true;
        }
        this.addNested(own);
        return;
      }
      ts.forEachChild(n, visit);
    };
    for (const p of c.node.parameters) visit(p);
    // (`(load) => () => load()`: what it gives is one.)
    if (c.node.body) ts.isBlock(c.node.body) ? ts.forEachChild(c.node.body, visit) : visit(c.node.body);
  }

  /** `const db = ctx.db`, `const { db, auth } = ctx` inside candidates. */
  private bindLocals(fn: FnNode): void {
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && n.initializer) {
        const p = this.ctxPath(n.initializer);
        if (p) this.bind(n.name, p);
      }
      ts.forEachChild(n, visit);
    };
    for (const p of fn.parameters) visit(p);
    if (fn.body) visit(fn.body);
  }

  /** A candidate (one `ok` accepts) this function awaits or returns a call of (makes it a transitive candidate). */
  private usesCandidate(fn: FnNode, ok: (c: Candidate) => boolean): Candidate | undefined {
    let hit: Candidate | undefined;
    forEachDirect(fn, (n) => {
      if (hit) return;
      const e = ts.isAwaitExpression(n) ? n.expression : ts.isReturnStatement(n) ? n.expression : n === fn.body && !ts.isBlock(n) ? (n as ts.Expression) : undefined;
      if (e) hit = this.candidateIn(e, fn, 0, ok);
      // (`for await (const row of rows)`, of a generator that a caller hands it.)
      const loop = (ts.isForOfStatement(n) && n.awaitModifier) || (ts.isYieldExpression(n) && n.asteriskToken) ? n.expression : undefined;
      for (const c of loop ? this.generators.given(loop).calls : []) {
        const by = this.candidates.get(this.functionOf(c.expression)!);
        if (by && ok(by)) hit = by;
      }
    });
    return hit;
  }
  /**
   * The candidate an awaited or returned expression calls: directly, in a branch of a conditional or `??`/`||`/`&&`,
   * as an element or the callback (by name too) of a `Promise.all`, or under `.then`/`.catch`/`.finally`.
   */
  private candidateIn(e: ts.Expression, self: FnNode, depth: number, ok: (c: Candidate) => boolean): Candidate | undefined {
    if (depth > 8) return undefined;
    const x = skipOuter(e);
    const sub = (y: ts.Expression) => this.candidateIn(y, self, depth + 1, ok);
    if (ts.isAwaitExpression(x)) return sub(x.expression);
    if (ts.isConditionalExpression(x)) return sub(x.whenTrue) ?? sub(x.whenFalse);
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return sub(x.right);
    if (ts.isArrayLiteralExpression(x)) {
      for (const el of x.elements) {
        const c = sub(ts.isSpreadElement(el) ? el.expression : el);
        if (c) return c;
      }
      return undefined;
    }
    if (ts.isIdentifier(x)) {
      const init = this.constInit(x);
      if (init) return sub(init);
      // (`let p = cache.get(id); if (!p) cache.set(id, (p = load(ctx, id)));`. In a class, whose cache is not followed, who calls it says why.)
      const d = this.declOf(x);
      const given = d && ts.isVariableDeclaration(d) && fnOf(d) === self && !ts.isClassLike(self.parent) ? this.held.assigned(d) : undefined;
      for (const y of given ?? []) {
        const c = sub(y);
        if (c) return c;
      }
      return undefined;
    }
    if (!ts.isCallExpression(x)) return undefined;
    const ps = this.promiseStatic(x);
    if (ps) return ps === "all" || ps === "resolve" ? (x.arguments[0] ? sub(x.arguments[0]) : undefined) : undefined;
    const callee = skipOuter(x.expression);
    if (isSettle(x)) return sub((callee as ts.PropertyAccessExpression).expression);
    const pick = (f: FnNode | undefined) => {
      const c = f && f !== self ? this.candidates.get(f) : undefined;
      return c && ok(c) ? c : undefined;
    };
    if (ts.isPropertyAccessExpression(callee) && (callee.name.text === "map" || callee.name.text === "flatMap") && x.arguments[0]) {
      const c = pick(this.callbackOf(x.arguments[0]));
      if (c) return c;
    }
    const named = this.functionOf(callee);
    if (named) return pick(named);
    // (`desk.seats()`, of an object that is followed)
    for (const f of (ts.isPropertyAccessExpression(callee) && this.heldAt(callee)) || []) {
      const c = pick(f);
      if (c) return c;
    }
    return undefined;
  }

  /**
   * The candidate a call to `f` is classified against: none for a pure helper that stays async (it was never a
   * database helper: its callers name it as an async function, as before it was a candidate).
   */
  candidateOf(f: FnNode): Candidate | undefined {
    const c = this.candidates.get(f);
    return c && this.hidden(c) ? undefined : c;
  }
  /** A pure helper that stays async, or a function nested in one: not reported, not a cascade. */
  hidden(c: Candidate): boolean {
    for (let x: Candidate | undefined = c; x; x = x.parent) if (x.pure && !this.sync.has(x.node)) return true;
    return false;
  }
  /** A function that only a call of the app runs: one that is given a ctx, or a load. Not `memoize(load)`, which may be called as the module loads. */
  runsInCall(fn: FnNode): boolean {
    for (let c = this.candidates.get(fn); c; c = c.parent) if (c.isLoader) return false;
    return this.candidates.has(fn) || this.actionHandlers.has(fn);
  }
  /** Whether `fn` itself is synchronous in the output: not one that only gets a synchronous copy (`twins`). */
  becomesSync(fn: FnNode): boolean {
    return this.sync.has(fn) && !this.isMixed(fn);
  }
  /** Whether `fn` is one that gets a synchronous copy, or is in one. */
  isMixed(fn: FnNode): boolean {
    // (By where it is written, as its edits are: one that is given a `ctx` of its own has no `parent`.)
    for (let f: FnNode | undefined = fn; f; f = homeOf(f)) if (this.candidates.get(f)?.mixed) return true;
    return false;
  }
  /** Whether `n` is in a function that is synchronous in the output, or has a copy that is. */
  isInSync(n: ts.Node): boolean {
    const f = fnOf(n);
    const c = f && this.candidates.get(f);
    return !!c && this.converts(c);
  }
  /** Whether the output makes `c` synchronous: in `sync`, and not in a mixed-ctx helper that gets no copy. */
  converts(c: Candidate): boolean {
    if (!this.sync.has(c.node)) return false;
    for (let x: Candidate | undefined = c; x; x = x.parent) if (x.mixed && !this.twins.has(x.node)) return false;
    return true;
  }

  // ------------------------------------------------------------------------------------- classification

  /** What an expression is once the candidates in `this.sync` are synchronous. */
  classify(e: ts.Expression, depth = 0): Klass {
    if (depth > 12) return { k: "unknown", why: "an expression nested too deep to follow", root: { kind: "unknown-type", at: e } };
    e = skipOuter(e);
    // An awaited expression is a value: what it awaits is checked at the await itself (`ownBlocks` visits every await
    // of the function), so `return await f()` or `const u = await f(); return u` name `f` once, not twice.
    if (ts.isAwaitExpression(e)) return { k: "value" };
    // Per branch: a conditional is what its branches are. `a ?? b` (`||`, `&&`) only when `a` is a plain value: a
    // Promise there is always truthy in Convex and a document or null once synchronous, so the result would change.
    const field = ts.isPropertyAccessExpression(e) ? this.caches.readBy(e) : undefined;
    if (field) return this.caches.klass(field, this.home);
    if (ts.isConditionalExpression(e)) {
      const one = this.classify(e.whenTrue, depth + 1);
      return one.k === "promise" ? one : join(one, one.k === "unknown" ? this.besideUnknown(e.whenFalse, depth + 1) : this.classify(e.whenFalse, depth + 1));
    }
    if (ts.isBinaryExpression(e) && LOGICAL.has(e.operatorToken.kind)) {
      const left = this.classify(e.left, depth + 1);
      // (A slot, or an entry of a cache, that may be empty: `cache.get(key) ?? load(key)`, rewritten to ask for that.)
      if (left.k === "value" || (left.k === "sync" && this.maybeEmpty(e.left))) return join(left, this.classify(e.right, depth + 1));
      return left.k === "sync" ? this.byType(e) : left;
    }
    if (ts.isBinaryExpression(e) && !this.typeless && (e.operatorToken.kind === ts.SyntaxKind.EqualsToken || LOGICAL_ASSIGN.has(e.operatorToken.kind))) {
      const right = this.classify(e.right, depth + 1);
      if (e.operatorToken.kind === ts.SyntaxKind.EqualsToken) return right;
      const left = this.classify(e.left, depth + 1);
      return left.k === "sync" && !this.maybeEmpty(e.left) ? this.byType(e) : join(left, right);
    }
    if (ts.isCallExpression(e)) {
      const callee = skipOuter(e.expression);
      const ps = this.promiseStatic(e);
      const cache = this.caches.readBy(e);
      if (cache) return this.caches.klass(cache, this.home);
      if (ps) return this.classifyPromiseStatic(e, ps, depth);
      if (this.isSyncCtxCall(e) || this.isQueryTerminal(e)) return { k: "sync" };
      const sm = this.subtleMethod(e);
      if (sm) return this.cryptoPlan(e) ? { k: "sync" } : { k: "promise", why: cryptoWhy(sm, e), root: { kind: "promise-method", at: e.expression } };
      if (isSettle(e)) {
        const r = this.settleKlass(e, depth);
        if (r) return r;
      }
      const auth = this.auth?.classify(e) ?? this.components.classify(e);
      if (auth) return auth;
      const segs = this.chain(e);
      if (segs && segs[0] === "ctx" && segs[1] === "runAction") return { k: "promise", why: `\`ctx.runAction(${e.arguments[0] ? norm(e.arguments[0], 60) : ""})\` (an action-only call)`, io: true, root: { kind: "run-action", at: e } };
      if (ts.isIdentifier(callee) && callee.text === "fetch" && !this.inProjectDecl(callee)) return { k: "promise", why: "`fetch` (I/O: an action-only call)", io: true, root: { kind: "fetch", at: e } };
      const cb = this.callbackParam(callee);
      if (cb) return (cb.c.mixed ? undefined : this.siteBlock(cb.c, cb.p, 0)) ?? { k: "sync" };
      const am = this.asyncMapOf(e);
      if (am) {
        const list = this.classify(am.list, depth + 1);
        if (list.k !== "value" && list.k !== "sync") return list;
        const b = this.callbackBlock(am.fn, depth);
        return b ? { ...b, why: `\`asyncMap\`, ${b.why}` } : { k: "sync" };
      }
      const f = this.functionOf(callee);
      if (f) {
        const is = this.callOf(f, e, depth) ?? this.madeBy(e, f);
        if (is.k === "promise" || is.k === "unknown") return is;
        // `RULES[kind].visible`: each function it is declared to be, when they are not one.
        const all = isFnNode(callee) ? [] : this.declaredAs(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
        for (const d of all.length > 1 ? all : []) {
          const g = this.fnOfDecl(d);
          const other = g === f ? undefined : g ? this.callOf(g, e, depth) : this.unfollowed(e, this.byType(e));
          if (other?.k === "promise") return other;
        }
        for (const g of ts.isPropertyAccessExpression(callee) ? this.othersAt(callee, f) : []) {
          const other = this.callOf(g, e, depth) ?? this.inLoader(g) ?? this.neverWaits(g, this.byType(e));
          if (other.k === "promise" || other.k === "unknown") return other;
        }
        return is;
      }
      const k = this.byType(e);
      if (k.k !== "promise") return k;
      // `const rule = RULES[kind]; await rule.open(input)`: each function that the records hold there.
      const fns = this.runsAt(callee);
      if (fns) {
        const of = (g: FnNode): Klass => this.callOf(g, e, depth) ?? this.inLoader(g) ?? this.neverWaits(g, k);
        return fns.slice(1).reduce((all, g) => (all.k === "promise" ? all : join(all, all.k === "unknown" ? this.unasked(e, () => of(g)) : of(g))), of(fns[0]!));
      }
      return (this.typeless ? undefined : this.inField(e)) ?? this.unfollowed(e, k);
    }
    if (ts.isNewExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "Promise") return { k: "promise", why: "`new Promise` (only an action can wait on it)", io: true, root: { kind: "new-promise", at: e } };
    if (ts.isIdentifier(e)) {
      const init = this.constInit(e);
      if (init) return this.classify(init, depth + 1);
      const k = this.byType(e);
      return k.k !== "value" && !this.typeless ? (this.classifyLet(e, depth) ?? k) : k;
    }
    const k = this.byType(e);
    return k.k === "promise" && !this.typeless ? (this.inField(e) ?? k) : k;
  }
  /**
   * The same of what is beside something `unknown`, where only a Promise says more: so nobody asks what is handed on by the functions that it calls
   * (`handsOn`), which is never a Promise. Without this, one unknown call in a circle of functions is looked for again at each branch.
   */
  private besideUnknown(e: ts.Expression, depth: number): Klass {
    const x = skipOuter(e);
    if (ts.isConditionalExpression(x) && depth <= 12) return join(this.besideUnknown(x.whenTrue, depth + 1), this.besideUnknown(x.whenFalse, depth + 1));
    const k = ts.isCallExpression(x) ? this.unasked(x, () => this.classify(x, depth)) : undefined;
    // (A Promise that is found after that is one only when nothing is handed on.)
    return k && k.k !== "promise" ? k : this.classify(e, depth);
  }
  private notAsked: ts.CallExpression | undefined;
  private unasked(call: ts.CallExpression, run: () => Klass): Klass {
    const { notAsked } = this;
    this.notAsked = call;
    try {
      return run();
    } finally {
      this.notAsked = notAsked;
    }
  }
  /** The function whose reasons are being asked for (`ownBlocks`). */
  private home: FnNode | undefined;
  private readonly inLet = new Set<ts.VariableDeclaration>();
  /** What a `let` that is given Promises holds: what each of its values is. */
  private classifyLet(e: ts.Identifier, depth: number): Klass | undefined {
    const d = this.declOf(e);
    if (!d || !ts.isVariableDeclaration(d) || !this.inProject(d) || !ts.isVariableDeclarationList(d.parent)) return undefined;
    if (!fnOf(d)) return this.byType(e).k !== "promise" ? undefined : { k: "promise", why: `\`${e.text}\` (${this.where(d)}), a Promise kept at module level: ${MODULE_WHY}`, root: { kind: "promise-cache", at: d } };
    this.way.met.add(d);
    if (this.inLet.has(d)) return { k: "sync" }; // `p = p ?? load()`: what the other values are
    const values = this.held.assigned(d);
    if (!values?.length) return undefined;
    const waits = values.find((v) => this.waitsOn(v, d));
    if (waits) return { k: "promise", why: `\`${e.text}\` (${this.where(d)}), a queue: each Promise waits for the one before (\`${norm(waits, 50)}\`). A query or a mutation runs alone in its shard, so nothing has to wait: run the work directly`, root: { kind: "promise-cache", at: d } };
    this.inLet.add(d);
    try {
      return values.map((v) => this.classify(v, depth + 1)).reduce(join);
    } finally {
      this.inLet.delete(d);
    }
  }
  /** `tail.then(...)`, given to `tail`. */
  private waitsOn(v: ts.Expression, d: ts.VariableDeclaration): boolean {
    const x = skipOuter(v);
    if (ts.isIdentifier(x)) return this.inLet.size === 0 && this.constInit(x) ? this.waitsOn(this.constInit(x)!, d) : false;
    if (!ts.isCallExpression(x) || !isSettle(x)) return false;
    let hit = false;
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && this.declOf(n) === d) hit = true;
      ts.forEachChild(n, visit);
    };
    visit((skipOuter(x.expression) as ts.PropertyAccessExpression).expression);
    return hit;
  }
  /** Whether `e` may hold no Promise, in a way the output asks for with `=== undefined` or `.has(key)`. */
  private maybeEmpty(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (this.caches.readBy(x)) return true;
    const d = ts.isIdentifier(x) ? this.declOf(x) : undefined;
    return !!d && ts.isVariableDeclaration(d) && !!fnOf(d) && !this.typeless;
  }
  /** A Promise, or a cache of them, in an object or a class. */
  private inField(e: ts.Expression): Klass | undefined {
    let x = skipOuter(e);
    const cached = ts.isCallExpression(x) && ts.isPropertyAccessExpression(skipOuter(x.expression)) && (skipOuter(x.expression) as ts.PropertyAccessExpression).name.text === "get";
    if (cached) x = skipOuter((skipOuter((x as ts.CallExpression).expression) as ts.PropertyAccessExpression).expression);
    const d = ts.isPropertyAccessExpression(x) ? this.declOf(x.name) : undefined;
    if (!d || !this.inProject(d) || !(ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertySignature(d) || ts.isShorthandPropertyAssignment(d))) return undefined;
    return this.fieldKlass(e, d, cached);
  }
  /** A call of a method that keeps Promises in its class (`loader.load(id)`). */
  private inClass(e: ts.CallExpression, f: FnNode): Klass | undefined {
    if (!ts.isMethodDeclaration(f) || !ts.isClassLike(f.parent)) return undefined;
    let hit: Klass | undefined;
    forEachDirect(f, (n) => {
      if (hit || !ts.isPropertyAccessExpression(n) || n.expression.kind !== ts.SyntaxKind.ThisKeyword) return;
      const d = this.declOf(n.name);
      if (d && ts.isPropertyDeclaration(d) && /\bPromise(Like)?</.test(this.checker.typeToString(this.checker.getTypeAtLocation(n), undefined, ts.TypeFormatFlags.NoTruncation))) hit = this.fieldKlass(e, d, true);
    });
    return hit;
  }
  /** `this.items.set(id, x)`, `this.one ??= x`, `this.items.set(id, (p = x))` in a method that keeps Promises in its class: each call of it stays one (`inClass`). */
  keptInClass(x: ts.Expression): boolean {
    const y = outerOf(x) as ts.Expression;
    const p = y.parent;
    const isSet = ts.isCallExpression(p) && p.arguments.at(-1) === y && ts.isPropertyAccessExpression(p.expression) && p.expression.name.text === "set";
    if (!isSet && !(ts.isBinaryExpression(p) && p.right === y && writeOf(p.left) !== undefined)) return false;
    const to = skipOuter(isSet ? ((p as ts.CallExpression).expression as ts.PropertyAccessExpression).expression : (p as ts.BinaryExpression).left);
    const f = fnOf(x);
    if (ts.isPropertyAccessExpression(to) && to.expression.kind === ts.SyntaxKind.ThisKeyword) return !!f && !!this.inClass(p as ts.CallExpression, f);
    return !isSet && this.keptInClass(p as ts.Expression);
  }
  /** A call of a function that runs what its factory was given (`const cached = memoize((k) => load(ctx, k))`). */
  private inFactory(e: ts.CallExpression, f: FnNode): Klass | undefined {
    const home = fnOf(f);
    const p = home?.parameters.find((q) => !!promiseFn(q.type) && this.refsOf(q).some((r) => fnOf(r) === f));
    if (!home || !p) return undefined;
    return { k: "promise", why: `\`${norm(e, 60)}\`, which runs \`${norm(p.name, 40)}\`, a function handed to \`${this.nameOf(home)}\` (${this.where(home)}), where the analysis does not follow it. Hand \`${this.nameOf(home)}\` the \`ctx\` and call the function there by its name (\`const load = loader(ctx)\`)`, root: { kind: "async-function", at: e, decl: home } };
  }
  private fieldKlass(e: ts.Expression, d: ts.Declaration, cached: boolean): Klass {
    return { k: "promise", why: `\`${norm(e, 60)}\`, ${cached ? "from a cache of Promises" : "a Promise"} kept in an object or a class (${this.where(d)}), where the analysis does not follow it. Keep it in a \`const\` of the function that uses it, or in a closure (\`const load = loader(ctx)\`)`, root: { kind: "promise-cache", at: d } };
  }

  /** What a call of `f` is by what is known of `f`; undefined for a function that never waited (its type says). */
  private callOf(f: FnNode, e: ts.CallExpression, depth: number): Klass | undefined {
    const c = this.candidateOf(f);
    if (c) return this.sync.has(f) ? ((c.mixed && this.callbacksBlock(e, c, depth)) ?? this.ofLoader(c) ?? (this.notAsked === e ? undefined : this.handsOn(f)) ?? { k: "sync" }) : { k: "promise", why: this.cascadeWhat(c), io: c.blockers.some((b) => b.io), via: c };
    const isKnown = isAsync(f) || promiseReturn(f) || !!this.candidates.get(f)?.callbacks;
    const hash = isKnown ? undefined : this.hashStays(f);
    if (!isKnown && !hash) return undefined;
    const root = { kind: "async-function", at: e, decl: f } as const;
    if (!this.asked.size && !this.handing.size) return { k: "promise", why: this.asyncFnWhat(f, hash), root };
    // (`hashStays` passes over most of these by their root alone, and `handsOn` over all. To say why is to ask `hashStays` of that one too: only when it is read.)
    let why: string | undefined;
    const say = (): string => (why ??= this.asyncFnWhat(f, hash));
    return {
      k: "promise",
      get why() {
        return say();
      },
      root,
    };
  }
  /**
   * What keeps from being synchronous what a function gives that runs what it is given: `io()` of `const io = once(() => fetch(url))`.
   * Which of its calls made this one is not followed, so each of them counts.
   */
  private ofLoader(c: Candidate): Klass | undefined {
    // (By where it is written: one that is given a `ctx` too, `(load) => (ctx) => load(ctx)`, is a helper in its own right.)
    for (let f = homeOf(c.node); f; f = homeOf(f)) {
      const by = this.candidates.get(f);
      const b = by?.isLoader ? this.loadsOf(by) : undefined;
      if (b) return b;
    }
    return undefined;
  }
  /** What the loads that a loader is given are, by round of `settle`: asked for at each call of each function that it gave. */
  private readonly loads = new Map<Candidate, Klass | null>();
  private readonly loading = new Set<Candidate>();
  private isLoadCut = false;
  private loadsOf(by: Candidate): Klass | undefined {
    const hit = this.loads.get(by);
    if (hit !== undefined) return hit ?? undefined;
    this.way.met.add(by);
    // (A load that calls what the same loader gave: any other load that stays a Promise is found where it is given.)
    if (this.loading.has(by)) return void (this.isLoadCut = true);
    this.loading.add(by);
    const what = `what \`${by.name}\` (${this.where(by.node)}) gives`;
    const calls = this.callsOf(by.node);
    let out: Klass | undefined = calls ? undefined : { k: "promise", why: `${what}, and not every call of it can be followed`, root: { kind: "async-function", at: by.node, decl: by.node } };
    for (const call of calls ?? []) {
      const b = this.callbacksBlock(call, by, 1);
      if (b) out = { ...b, why: `${what}, made at ${this.where(call)} by ${b.why}` };
      if (out) break;
    }
    this.loading.delete(by);
    if (!this.loading.size) this.isLoadCut = false;
    // (What was found while another was still asked for may lack what that one finds.)
    if (out || !this.isLoadCut) this.loads.set(by, out ?? null);
    return out;
  }
  /** The same of what a function gives that runs what it is given, and that has to stay as it is: `once(() => loadSeats(ctx))`. */
  private inLoader(f: FnNode): Klass | undefined {
    for (let c = this.candidates.get(f); c; c = c.parent) {
      const why = c.callbacks && c.pure && !this.sync.has(c.node) ? firstBlocker(c)?.why : undefined;
      if (why) return { k: "promise", why: `what \`${c.name}\` (${this.where(c.node)}) gives, which stays async because it ${why}`, root: { kind: "async-function", at: f, decl: c.node } };
    }
    return undefined;
  }
  /** What a call of a function that never waited gives, by its type: a Promise that a class or a factory keeps may be a value now. */
  private madeBy(e: ts.CallExpression, f: FnNode): Klass {
    const k = this.byType(e);
    return k.k === "promise" && !this.typeless ? (this.inClass(e, f) ?? this.inFactory(e, f) ?? k) : k;
  }

  /**
   * What a function that never was async gives, one of several that a call typed as a Promise (`k`) may run. (By what it returns:
   * its own type may say `boolean` of an `any`.)
   */
  private neverWaits(f: FnNode, k: Klass): Klass {
    // (Not `T`, `object` or `{}`, which a Promise may be too.)
    const isPlain = (p: ts.Type): boolean =>
      !(p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) && (!(p.flags & ts.TypeFlags.Object) || p.getProperties().length > 0 || !!p.getStringIndexType()) && !this.checker.getPropertyOfType(p, "then");
    const gives = (e: ts.Expression | null, depth: number): boolean => {
      const x = e && skipOuter(e);
      if (!x) return true;
      const t = this.checker.getTypeAtLocation(x);
      if (depth > 6 || !(t.isUnion() ? t.types : [t]).every(isPlain)) return false;
      if (ts.isConditionalExpression(x)) return gives(x.whenTrue, depth + 1) && gives(x.whenFalse, depth + 1);
      if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return gives(x.left, depth + 1) && gives(x.right, depth + 1);
      const d = ts.isIdentifier(x) ? this.declOf(x) : undefined;
      const init = ts.isIdentifier(x) ? this.constInit(x) : undefined;
      if (d && ts.isVariableDeclaration(d)) return !!init && gives(init, depth + 1);
      if (!ts.isCallExpression(x)) return true;
      const g = this.functionOf(x.expression);
      if (g) return !isAsync(g) && this.returnsOf(g).every((r) => gives(r, depth + 1));
      const by = this.checker.getResolvedSignature(x)?.declaration;
      return !!by && !this.inProject(by);
    };
    return !isAsync(f) && this.returnsOf(f).every((r) => gives(r, 0)) ? { k: "sync" } : k;
  }

  private readonly handing = new Set<FnNode>();
  /**
   * What a function that never was async gives of a call of no known function: who waits on it, waits on that. One that is looked at now, above it or
   * itself, counts as `undefined`, so in a circle the answer depends on the way there. It is taken again, while one question goes on, only where
   * asking again would give the same:
   * - `handed`: what was found without one that is looked at now. It keeps those that a circle leads through (`met`), as `hashStaysIn` does.
   * - `nothing`: one that hands on nothing, but for what those above it may, which were left out. Those are still looked at, or hand on nothing either:
   *   what one hands on goes to all that wait for it, and ends the question. Where it does not (`x ? of(x) : fetch(x)` is a Promise whatever `of` hands
   *   on), somebody is asked after something was found (`hands`), and all these are forgotten.
   */
  private handsOn(f: FnNode): Klass | undefined {
    if (isAsync(f) || this.typeless) return undefined;
    const above = this.way;
    if (this.handing.has(f)) {
      above.met.add(f);
      return undefined;
    }
    if (!this.handing.size) this.answers = newAnswers();
    else if (this.hands !== this.handsBefore) for (const x of this.answers) x.nothing.clear();
    const found = (this.handsBefore = this.hands);
    // (What a `let` waits on is asked in another way below another `let`: `waitsOn`.)
    const { handed, nothing } = this.answers[this.inLet.size ? 1 : 0];
    const before = handed.get(f);
    if (before && ![...before.met].some((x) => this.isLookedAt(x))) {
      for (const x of before.met) above.met.add(x);
      if (before.out) this.hands++;
      return before.out;
    }
    if (nothing.has(f)) {
      above.isWhole = false;
      return undefined;
    }
    const own: Way = { met: new Set(), isWhole: true, isSure: true };
    this.way = own;
    this.handing.add(f);
    let out: Klass | undefined;
    try {
      for (const r of this.returnsOf(f)) {
        const k = r && this.classify(r);
        if (k && k.k === "unknown" && this.callsUnknown(k.root?.at)) out = k;
        if (out) break;
      }
    } finally {
      this.handing.delete(f);
      this.way = above;
    }
    if (out) this.hands++;
    else if (this.hands !== found) own.isSure = false;
    if (own.met.size) own.met.add(f);
    if (own.isWhole && ![...own.met].some((x) => this.isLookedAt(x))) handed.set(f, { out, met: own.met });
    else if (!out && own.isSure && ![...own.met].some((x) => this.isValueLookedAt(x))) nothing.add(f);
    for (const x of own.met) above.met.add(x);
    above.isWhole &&= own.isWhole;
    above.isSure &&= own.isSure;
    return out;
  }
  private answers = newAnswers();
  /** How often something was found to be handed on, so far and when `nothing` was last known to hold. */
  private hands = 0;
  private handsBefore = 0;
  private way: Way = { met: new Set(), isWhole: true, isSure: true };
  private isLookedAt(x: unknown): boolean {
    return this.handing.has(x as FnNode) || this.isValueLookedAt(x);
  }
  /** The same of what is no function. What such a one holds is not counted in `hands`, so nothing in `nothing` may rest on it. */
  private isValueLookedAt(x: unknown): boolean {
    return this.inLet.has(x as ts.VariableDeclaration) || this.following.has(x as ts.VariableDeclaration) || this.loading.has(x as Candidate);
  }

  // ------------------------------------------------------------------------------------------ WebCrypto

  /** `crypto.subtle.<method>(...)` on the global `crypto` (or `globalThis.crypto`): the method. */
  subtleMethod(e: ts.Expression): string | undefined {
    e = skipOuter(e);
    if (!ts.isCallExpression(e)) return undefined;
    const c = skipOuter(e.expression);
    if (!ts.isPropertyAccessExpression(c)) return undefined;
    const s = skipOuter(c.expression);
    if (!ts.isPropertyAccessExpression(s) || s.name.text !== "subtle") return undefined;
    const g = skipOuter(s.expression);
    const global = (ts.isIdentifier(g) && g.text === "crypto" && !this.inProjectDecl(g)) || (ts.isPropertyAccessExpression(g) && g.name.text === "crypto" && ts.isIdentifier(g.expression) && g.expression.text === "globalThis" && !this.inProjectDecl(g.expression));
    return global ? c.name.text : undefined;
  }

  private readonly cryptoPlans = new Map<ts.CallExpression, CryptoPlan | null>();
  /**
   * The synchronous form of an awaited WebCrypto call (#238 item 7), or null. `digest("SHA-256", bytes)` →
   * `sha256(bytes)`; `importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, ...)` held in a const used only as the
   * key of `sign("HMAC", key, bytes)` in the same function → the bytes, and the signature → `hmacSha256(key, bytes)`.
   * What WebCrypto refuses stays refused: an empty key by a check after it (`cryptoEdits`), one that may not sign here.
   * The inputs are typed as bytes. The result is a Uint8Array instead of an ArrayBuffer: where it is not read only through
   * `new Uint8Array(x)` or `x.byteLength`, directly or through a const, it is its `.buffer`, which is those 32 bytes.
   */
  cryptoPlan(call: ts.CallExpression): CryptoPlan | null {
    const hit = this.cryptoPlans.get(call);
    if (hit !== undefined) return hit;
    const a = call.arguments;
    let plan: CryptoPlan | null = null;
    const m = this.subtleMethod(call);
    if (m === "digest") {
      if (a.length === 2 && this.isAlgo(a[0], "SHA-256") && this.isBytes(a[1]!) && this.isWaited(call)) plan = { fn: "sha256", args: [a[1]!], ...(this.bufferUsesOk(awaitOf(call)) ? {} : { buffer: true }) };
    } else if (m === "sign") {
      const key = this.signOk(call) ? this.hmacKeyImport(skipOuter(a[1]!) as ts.Identifier) : undefined;
      if (key && this.keyUsesOk(key)) plan = { fn: "hmacSha256", args: [a[1]!, a[2]!], ...(this.bufferUsesOk(awaitOf(call)) ? {} : { buffer: true }) };
    } else if (m === "importKey") {
      if (this.hmacImportOk(call) && this.keyUsesOk(call)) plan = { fn: "key", args: [a[1]!] };
    }
    this.cryptoPlans.set(call, plan);
    return plan;
  }
  /** `"SHA-256"`, `{ name: "SHA-256" }`, or a `const` of the text. */
  private isAlgo(e: ts.Expression | undefined, name: string): boolean {
    const x = e && skipOuter(e);
    const init = x && ts.isIdentifier(x) ? this.constInit(x) : undefined;
    return isAlgo(init && ts.isStringLiteralLike(skipOuter(init)) ? init : x, name);
  }
  /** A list by its type, whose `map` is the language's own. */
  private isArray(e: ts.Expression): boolean {
    const t = this.checker.getTypeAtLocation(e);
    return (t.isUnion() ? t.types : [t]).every((x) => this.checker.isArrayType(x) || this.checker.isTupleType(x));
  }
  /** Awaited there, or returned by an async function: who calls that awaits it. */
  private isWaited(call: ts.CallExpression): boolean {
    if (awaitOf(call)) return true;
    const u = upParens(call);
    let home: ts.Node = u.parent;
    if (ts.isReturnStatement(home)) while (!isFnNode(home) && !ts.isSourceFile(home)) home = home.parent;
    return isFnNode(home) && (ts.isReturnStatement(u.parent) || home.body === u) && (isAsync(home) || (this.mayPassOn(home) && this.awaitedOnly(home)));
  }
  /** Typed as bytes (Uint8Array, Buffer); in the report's typeless mode, built as bytes (`new Uint8Array`, `.encode(...)`). */
  private isBytes(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (this.typeless) {
      if (depth > 4) return false;
      if (ts.isNewExpression(x)) return ts.isIdentifier(x.expression) && x.expression.text === "Uint8Array";
      if (ts.isCallExpression(x)) return ts.isPropertyAccessExpression(x.expression) && x.expression.name.text === "encode";
      const init = ts.isIdentifier(x) ? this.constInit(x) : undefined;
      return !!init && this.isBytes(init, depth + 1);
    }
    try {
      const t = this.checker.getTypeAtLocation(x);
      const name = t.getSymbol()?.getName();
      return !t.isUnion() && (name === "Uint8Array" || name === "Buffer");
    } catch {
      return false;
    }
  }
  /** The references to a local `const` (in the function or file declaring it). */
  private localRefs(d: ts.VariableDeclaration): ts.Identifier[] {
    const out: ts.Identifier[] = [];
    const sym = this.symbolOf(d.name);
    let scope: ts.Node = d;
    while (scope.parent && !isFnNode(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
    const name = d.name.getText();
    if (sym) for (const n of this.within(scope, name)) if (n !== d.name && this.symbolOf(n) === sym) out.push(n);
    return out;
  }
  /** The awaited result of a digest or a signature is read only as bytes (`new Uint8Array(x)`, `x.byteLength`). */
  private bufferUsesOk(aw: ts.AwaitExpression | undefined): boolean {
    if (!aw) return false;
    const read = (x: ts.Node): boolean => {
      const u = upParens(x);
      const q = u.parent;
      if (ts.isNewExpression(q) && ts.isIdentifier(q.expression) && q.expression.text === "Uint8Array" && this.isGlobal(q.expression) && q.arguments?.length === 1 && q.arguments[0] === u) return true;
      return ts.isPropertyAccessExpression(q) && q.expression === u && q.name.text === "byteLength";
    };
    if (read(aw)) return true;
    const d = constOfAwait(aw);
    return !!d && this.localRefs(d).every(read);
  }
  /** `await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, extractable, ["sign"])` held in a const. */
  private hmacImportOk(call: ts.CallExpression): boolean {
    const a = call.arguments;
    if (this.subtleMethod(call) !== "importKey" || a.length !== 5) return false;
    if (!ts.isStringLiteralLike(skipOuter(a[0]!)) || (skipOuter(a[0]!) as ts.StringLiteralLike).text !== "raw" || !this.isBytes(a[1]!)) return false;
    const alg = skipOuter(a[2]!);
    if (!ts.isObjectLiteralExpression(alg)) return false;
    let name = false;
    let hash = false;
    for (const p of alg.properties) {
      if (!ts.isPropertyAssignment(p)) return false;
      const k = propName(p);
      if (k === "name") name = ts.isStringLiteralLike(p.initializer) && p.initializer.text.toUpperCase() === "HMAC";
      else if (k === "hash") hash = this.isAlgo(p.initializer, "SHA-256");
      else return false; // `length` (a truncated key) or anything else
    }
    const uses = skipOuter(a[4]!);
    const usage = (u: ts.Expression, want: string) => ts.isStringLiteralLike(u) && u.text === want;
    const usesOk = ts.isArrayLiteralExpression(uses) && uses.elements.every((u) => usage(u, "sign") || usage(u, "verify")) && uses.elements.some((u) => usage(u, "sign"));
    const d = constOfAwait(awaitOf(call));
    return name && hash && usesOk && !!d && ts.isVariableStatement(d.parent.parent);
  }
  /** A value made there, or a name of this function used nowhere else in it. */
  private usedOnce(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (ts.isCallExpression(x) || ts.isNewExpression(x)) return true;
    const homeOf = (n: ts.Node | undefined): ts.Node | undefined => (!n || isFnNode(n) ? n : homeOf(n.parent));
    const d = ts.isIdentifier(x) ? this.declOf(x) : undefined;
    const home = homeOf(x.parent);
    if (!d || !home || homeOf(d.parent) !== home) return false;
    const sym = this.symbolOf(x);
    let once = true;
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && n !== x && n.parent !== d && n.text === (x as ts.Identifier).text && this.symbolOf(n) === sym) once = false;
      if (once) ts.forEachChild(n, visit);
    };
    visit(home);
    return once;
  }
  /** `await crypto.subtle.sign("HMAC", key, bytes)` read as bytes, the key a plain name (its import is checked apart). */
  private signOk(call: ts.CallExpression): boolean {
    const a = call.arguments;
    return this.subtleMethod(call) === "sign" && a.length === 3 && this.isAlgo(a[0], "HMAC") && ts.isIdentifier(skipOuter(a[1]!)) && this.isBytes(a[2]!) && this.isWaited(call);
  }
  /** The `importKey` call a key name is the const of. */
  private hmacKeyImport(id: ts.Identifier): ts.CallExpression | undefined {
    const d = this.declOf(id);
    if (!d || !ts.isVariableDeclaration(d) || !d.initializer) return undefined;
    const init = skipOuter(d.initializer);
    const call = ts.isAwaitExpression(init) ? skipOuter(init.expression) : undefined;
    return call && ts.isCallExpression(call) && this.hmacImportOk(call) ? call : undefined;
  }
  /** The key an `importKey` makes is used only as the key of HMAC signatures (`signOk`) in the same function. */
  private keyUsesOk(importCall: ts.CallExpression): boolean {
    const d = constOfAwait(awaitOf(importCall));
    if (!d) return false;
    const home = (n: ts.Node) => {
      let p = n.parent;
      while (p && !isFnNode(p) && !ts.isSourceFile(p)) p = p.parent;
      return p;
    };
    const refs = this.localRefs(d);
    return refs.length > 0 && refs.every((r) => {
      const u = upParens(r);
      const c = u.parent;
      return ts.isCallExpression(c) && c.arguments[1] === u && home(c) === home(d) && this.signOk(c);
    });
  }

  /** `Promise.all`, `Promise.resolve`/`reject` (unwrapped where awaited or returned), the others. */
  private classifyPromiseStatic(e: ts.CallExpression, name: string, depth: number): Klass {
    const arg = e.arguments[0];
    if (name === "all") {
      if (!arg) return { k: "promise", why: "`Promise.all()` without an argument", root: { kind: "promise-method", at: e.expression } };
      const p = this.allBlocks(arg, depth + 1);
      if (!p.length) return { k: "sync" };
      return { k: "promise", why: `\`Promise.all\`, ${p[0]!.label}: ${p[0]!.klass.why ?? "a Promise"}`, all: arg, allDepth: depth + 1 };
    }
    if ((name === "resolve" || name === "reject") && this.unwrapSite(e, name)) {
      if (name === "reject" || !arg) return { k: "sync" };
      // `Promise.resolve(x)` is a Promise whatever `x` is: unwrapped only when `x` is known not to be one.
      const r = this.classify(arg, depth + 1);
      if (r.k === "value" || r.k === "sync") return { k: "sync" };
      return r.k === "promise" ? r : { k: "promise", why: `\`Promise.resolve(${norm(arg, 40)})\` over a value of no known type (it could be a Promise)`, root: { kind: "unknown-type", at: arg } };
    }
    const why =
      name === "resolve"
        ? "`Promise.resolve` (unwrapped only where it is awaited or returned)"
        : name === "reject"
          ? returnedInTry(e)
            ? "`Promise.reject` returned inside `try` (its rejection skips the `catch`; a `throw` there would not)"
            : "`Promise.reject` (turned into `throw` only as `return`, `await ...;` or an arrow's body)"
          : name === "allSettled"
            ? "`Promise.allSettled` (no synchronous form: catch each error inside the callback, in a `try`, and use `Promise.all`)"
            : `\`Promise.${name}\` (no synchronous form: nothing runs at the same time in a query or a mutation. Await the one you need, or do it in an action)`;
    return { k: "promise", why, root: { kind: "promise-method", at: e.expression } };
  }

  /**
   * Where `Promise.resolve(x)` becomes `x` and `Promise.reject(e)` becomes `throw e`: `resolve` when its value is
   * awaited, returned (an arrow's body included), a branch of such a conditional, or an element of the array literal
   * of a `Promise.all`; `reject` only as a statement: `return`, `await ...;` or an arrow's body.
   */
  unwrapSite(call: ts.CallExpression, name: string): boolean {
    if (name === "reject") return !!this.rejectAnchor(call);
    let n: ts.Node = call;
    for (;;) {
      const p = n.parent;
      if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p)) n = p;
      else if (ts.isConditionalExpression(p) && p.condition !== n) n = p;
      else if (ts.isBinaryExpression(p) && p.right === n && LOGICAL.has(p.operatorToken.kind)) n = p;
      else if (ts.isVariableDeclaration(p) && p.initializer === n && n !== call && ts.isIdentifier(p.name) && this.held.isPromise(p)) return true; // (`const p = c ? load() : Promise.resolve(null)`)
      else if (ts.isAwaitExpression(p) || ts.isReturnStatement(p)) return true;
      else if (ts.isArrowFunction(p)) return p.body === n;
      else if (this.caches.storedBy(p, n)) return true;
      else if (ts.isArrayLiteralExpression(p)) return ts.isCallExpression(p.parent) && this.promiseStatic(p.parent) === "all" && p.parent.arguments[0] === p;
      else return false;
    }
  }
  /** The statement (or arrow body) a `Promise.reject(e)` turns into `throw e` in: `return [await] P`, `await P;`, `=> [await] P`. */
  rejectAnchor(call: ts.CallExpression): ts.Node | undefined {
    const up = ts.isAwaitExpression(call.parent) ? call.parent : call;
    const p = up.parent;
    if (up === call && returnedInTry(call)) return undefined; // the rejection skipped the catch; a throw would not
    if (ts.isReturnStatement(p) || (up !== call && ts.isExpressionStatement(p))) return p;
    if (ts.isArrowFunction(p) && p.body === up) return up;
    return undefined;
  }

  /**
   * `x.then(f)` / `x.catch(f)` / `x.finally(f)` where `x` becomes synchronous and `f` (inline or a function by name) is
   * synchronous: rewritten in place by `syncEdits` (`f(x)`, `try`/`catch`, `try`/`finally`), so synchronous. Undefined
   * when the rules do not apply (the type decides).
   */
  settleKlass(e: ts.CallExpression, depth: number): Klass | undefined {
    const callee = skipOuter(e.expression) as ts.PropertyAccessExpression;
    const recv = this.classify(callee.expression, depth + 1);
    if (recv.k === "promise" || recv.k === "unknown") return recv;
    if (recv.k !== "sync") return undefined;
    // (On a call, that is: a value with a `then` of its own is what its type says.)
    const stays = (why: string): Klass | undefined => (ts.isCallExpression(this.madeOf(callee.expression)) ? { k: "promise", why: `\`.${callee.name.text}()\` on \`${norm(callee.expression, 60)}\`, with ${why}: that is a value once synchronous, and has no \`.${callee.name.text}\`. Await it, and go on with what it gives`, root: { kind: "promise-method", at: e.expression } } : undefined);
    if (e.arguments.length !== 1) return stays(`${e.arguments.length} arguments`);
    if (returnedInTry(e)) return { k: "promise", why: `\`.${callee.name.text}()\` returned inside \`try\` (its rejection skips the \`catch\`; rewritten, the error would reach it)`, root: { kind: "promise-method", at: e.expression } };
    // (`p.then(may)`, of one that may be none, is `p` then: only one that is there.)
    const h = this.namedCallback(e.arguments[0]!);
    if (!h) return stays("a callback that is not known here");
    const c = this.candidateOf(h);
    if (c) return this.sync.has(h) ? { k: "sync" } : { k: "promise", why: `the \`.${callee.name.text}\` callback ${this.cascadeWhat(c)}`, io: c.blockers.some((b) => b.io), via: c };
    if (isAsync(h) || promiseReturn(h)) return { k: "promise", why: `the \`.${callee.name.text}\` callback ${this.asyncFnWhat(h)}`, root: { kind: "async-function", at: e, decl: h } };
    const bad = this.badReturn(h, depth);
    return bad ?? { k: "sync" };
  }

  /** What a `const` was given (`const p = check(ctx)`), or `e` itself. */
  private madeOf(e: ts.Expression): ts.Expression {
    let x = skipOuter(e);
    for (let i = 0; i < 8 && ts.isIdentifier(x); i++) x = skipOuter(this.constInit(x) ?? x);
    return x;
  }
  /**
   * The function a callback argument is: inline, a function by its name, or the only one that a member or a name may hold
   * (`ids.map(input.may)`, of `input: { may: Checks["book"] | null }`), wherever it is written. It may be none there.
   */
  callbackOf(e: ts.Expression): FnNode | undefined {
    const f = this.namedCallback(e);
    if (f) return f;
    const [one, ...others] = this.heldCallbacks(e) ?? [];
    return others.length ? undefined : one;
  }
  private namedCallback(e: ts.Expression): FnNode | undefined {
    const x = skipOuter(e);
    if (isFnNode(x)) return x;
    if (ts.isIdentifier(x)) return this.functionOf(x);
    // (`checks(ctx).book`, `RULES.book`: when no other can be there.)
    const f = ts.isPropertyAccessExpression(x) ? this.functionOf(x) : undefined;
    const all = f && this.callers.records.calledAt(x);
    return all?.length === 1 && all[0] === f ? f : undefined;
  }
  /**
   * Every function that an argument may be, also one that has a name first, or is given only sometimes: `const may = on ?
   * checks(ctx).book : undefined;`, `may ?? checks(ctx).book`. (Not one that is a parameter: `handedTo`.)
   */
  callbacksOf(e: ts.Expression): FnNode[] | undefined {
    const f = this.namedCallback(e);
    return f ? [f] : this.heldCallbacks(e);
  }
  private readonly heldBy = new Map<ts.Expression, FnNode[] | null>();
  private heldCallbacks(e: ts.Expression): FnNode[] | undefined {
    const x = skipOuter(e);
    if (this.typeless || this.callbackParam(x) || !(ts.isIdentifier(x) || ts.isPropertyAccessExpression(x) || ts.isConditionalExpression(x) || ts.isBinaryExpression(x))) return undefined;
    let held = this.heldBy.get(x);
    if (held === undefined) this.heldBy.set(x, (held = this.callers.records.calledAt(x) ?? null));
    const all = held ?? undefined;
    // (Of one that actions call too, what is handed over is the one that stays asynchronous.)
    return all?.some((y) => this.candidates.get(y)?.mixed) ? undefined : all;
  }
  /** The returned expressions of `fn`'s own body (`null` for a bare `return;`). */
  returnsOf(fn: FnNode): ReadonlyArray<ts.Expression | null> {
    if (fn.body && !ts.isBlock(fn.body)) return [fn.body];
    // (Asked again and again of what many call, which may be long.)
    const hit = this.returned.get(fn);
    if (hit) return hit;
    const out: Array<ts.Expression | null> = [];
    this.returned.set(fn, out);
    forEachDirect(fn, (n) => {
      if (ts.isReturnStatement(n)) out.push(n.expression ?? null);
    });
    return out;
  }
  private readonly returned = new Map<FnNode, Array<ts.Expression | null>>();
  /** The first return of a function that is not a candidate which stays a Promise (undefined: none). */
  private badReturn(fn: FnNode, depth: number): Klass | undefined {
    for (const r of this.returnsOf(fn)) {
      if (!r) continue;
      const k = this.classify(r, depth + 1);
      if (k.k !== "value" && k.k !== "sync") return k;
    }
    return undefined;
  }

  /**
   * A query value (synchronous in Ember, iterable and awaitable on a terminal in Convex) that is not a plain ctx chain:
   * a `const`/`let` every assignment of which is one, a conditional of two, a synchronous helper returning one, and any
   * of those with more builder calls (`.withIndex`, `.filter`, `.order`...).
   */
  isQueryValue(e: ts.Expression, seen = new Set<unknown>()): boolean {
    e = skipOuter(e);
    if (ts.isAwaitExpression(e)) return this.isQueryValue(e.expression, seen); // (a query is no Promise: the same one)
    if (this.isOpenQuery(e)) return true;
    const { base, segs } = queryBase(e, (x) => this.isMerged(x));
    if (segs.some((s) => QUERY_TERMINALS.has(s) || s === "then" || s === "catch" || s === "finally")) return false;
    return this.isQueryBase(base, seen);
  }
  /** `q.first()` (any terminal, after any builder calls) on a query value that is not a ctx chain. */
  isQueryTerminal(e: ts.CallExpression): boolean {
    const { base, segs } = queryBase(e, (x) => this.isMerged(x));
    const last = segs[segs.length - 1];
    if (!last || !QUERY_TERMINALS.has(last) || segs.slice(0, -1).some((s) => QUERY_TERMINALS.has(s) || s === "then" || s === "catch" || s === "finally")) return false;
    return this.isQueryBase(base, new Set());
  }
  private isQueryBase(b: ts.Expression, seen: Set<unknown>): boolean {
    b = skipOuter(b);
    if (seen.size > 32) return false;
    if (ts.isConditionalExpression(b)) return this.isQueryValue(b.whenTrue, seen) && this.isQueryValue(b.whenFalse, seen);
    if (ts.isIdentifier(b)) {
      if (this.ctxPath(b)) return false; // a ctx path is a chain (isOpenQuery)
      const d = this.declOf(b);
      if (d && ts.isParameter(d)) return !!this.givenQueries.argsOf(b)?.every((e) => this.isQueryValue(e, seen));
      if (!d || !ts.isVariableDeclaration(d)) return false;
      if (seen.has(d)) return true; // `q = q.filter(...)`: a query if every other assignment is one
      seen.add(d);
      const values = this.assignedValues(d);
      return !!values && values.length > 0 && values.every((v) => this.isQueryValue(v, seen));
    }
    if (ts.isCallExpression(b)) {
      if (this.isMerged(b)) return true;
      const f = this.functionOf(b.expression);
      if (!f || !this.candidates.has(f) || !this.sync.has(f)) return false;
      if (seen.has(f)) return true;
      seen.add(f);
      const rs = this.returnsOf(f);
      return rs.length > 0 && rs.every((r) => !!r && this.isQueryValue(r, seen));
    }
    return false;
  }
  private readonly assigned = new Map<ts.VariableDeclaration, ts.Expression[] | null>();
  /** Every value a `const`/`let` in the project holds (initializer and plain `=` assignments); null when written otherwise. */
  assignedValues(d: ts.VariableDeclaration, isSeen = this.inProject(d)): ts.Expression[] | null {
    if (!isSeen) return null;
    const hit = this.assigned.get(d);
    if (hit !== undefined) return hit;
    let out: ts.Expression[] | null = null;
    if (ts.isIdentifier(d.name) && ts.isVariableDeclarationList(d.parent) && !ts.isForOfStatement(d.parent.parent) && !ts.isForInStatement(d.parent.parent)) {
      const sym = this.symbolOf(d.name);
      out = d.initializer ? [d.initializer] : [];
      if (!(d.parent.flags & ts.NodeFlags.Const) && sym) {
        let scope: ts.Node = d;
        while (scope.parent && !isFnNode(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
        const visit = (n: ts.Node): void => {
          if (!out) return;
          if (ts.isIdentifier(n) && n !== d.name && n.text === d.name.getText() && this.symbolOf(n) === sym) {
            const w = writeOf(n);
            if (w === "other") out = null;
            else if (w) out.push(w);
          }
          ts.forEachChild(n, visit);
        };
        visit(scope);
      }
    }
    this.assigned.set(d, out);
    return out;
  }

  /** Whether a name is one the app declares. */
  inProjectDecl(id: ts.Identifier): boolean {
    const d = this.declOf(id);
    return !!d && this.inProject(d);
  }
  /**
   * Whether a name of the language is the language's: no declaration of the app, and no import (`import { Promise } from "acme"`).
   * (`fetch` and `crypto` are asked for by `inProjectDecl`: those of a package do the same.)
   */
  isGlobal(id: ts.Identifier): boolean {
    return !this.inProjectDecl(id) && !this.symbolOf(id)?.declarations?.some((d) => ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d));
  }
  private byType(e: ts.Expression): Klass {
    const what = e.getText().replace(/\s+/g, " ").slice(0, 60);
    if (ts.isIdentifier(skipOuter(e)) && ["setTimeout", "setInterval"].includes(e.getText())) return { k: "promise", why: `a timer (\`${what}\`: I/O, action-only)`, io: true, root: { kind: "timer", at: e } };
    if (this.typeless) return this.byDeclaration(e, what);
    let t: ts.Type;
    try {
      t = this.checker.getTypeAtLocation(e);
    } catch {
      return { k: "unknown", why: `\`${what}\`, of unknown type`, root: { kind: "unknown-type", at: e } };
    }
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return { k: "unknown", why: `\`${what}\`, of no known type (unresolved import?)`, root: { kind: "unknown-type", at: e } };
    const parts = t.isUnion() ? t.types : [t];
    if (parts.some((p) => this.checker.getPropertyOfType(this.checker.getApparentType(p), "then"))) return { k: "promise", why: `\`${what}\`, a Promise (${this.checker.typeToString(t).slice(0, 60)})`, io: true, root: { kind: "promise-type", at: e } };
    return { k: "value" };
  }

  /**
   * `byType` from declarations alone (the report's typeless mode): a call's or a name's declared annotation (return
   * type, or a function type) that is a Promise makes a Promise, nothing resolving makes it unknown, anything else
   * (no annotation included) is taken as a value.
   */
  private byDeclaration(e: ts.Expression, what: string): Klass {
    const x = skipOuter(e);
    const called = ts.isCallExpression(x);
    const target = called ? skipOuter(x.expression) : x;
    const name = ts.isPropertyAccessExpression(target) ? target.name : ts.isIdentifier(target) ? target : undefined;
    if (!name) return { k: "value" };
    const d = this.declOf(name);
    if (!d) return { k: "unknown", why: `\`${what}\`, of no known type (unresolved import?)`, root: { kind: "unknown-type", at: e } };
    let t = (d as { type?: ts.TypeNode }).type;
    if (called && t && ts.isFunctionTypeNode(t)) t = t.type;
    else if (called && !ts.isFunctionLike(d)) t = undefined;
    const promise = (n: ts.TypeNode | undefined): boolean =>
      !!n && (ts.isParenthesizedTypeNode(n) ? promise(n.type) : ts.isUnionTypeNode(n) ? n.types.some(promise) : ts.isTypeReferenceNode(n) && PROMISE_TYPES.has(ts.isQualifiedName(n.typeName) ? n.typeName.right.text : n.typeName.text));
    return promise(t) ? { k: "promise", why: `\`${what}\`, a Promise (declared ${t!.getText().slice(0, 60)})`, io: true, root: { kind: "promise-type", at: e } } : { k: "value" };
  }

  /** `Promise.all(X)` over values that are synchronous: `[a, b]`, `xs.map(fn)`/`xs.flatMap(fn)` with `fn` sync, or a const of those. */
  arrayOfSync(e: ts.Expression, depth = 0): boolean {
    return this.allBlocks(e, depth).length === 0;
  }

  /**
   * What keeps a `Promise.all` argument a Promise, element by element (empty: it is synchronous). Followed: array
   * literals (spreads included), `xs.map(fn)` and `xs.flatMap(fn)` (`fn` inline or by name, synchronous; for `flatMap`
   * each return an array of synchronous values, since a synchronous array would be flattened where its Promise was
   * not), and consts of those.
   */
  allBlocks(arr: ts.Expression, depth = 0): Array<{ label: string; klass: Klass }> {
    const e = skipOuter(arr);
    const over = `over \`${norm(e, 60)}\``;
    const opaque = (why: string) => [{ label: over, klass: { k: "promise", why, root: { kind: "promise-all", at: e } } as Klass }];
    if (depth > 12) return opaque("nested too deep to follow");
    if (ts.isArrayLiteralExpression(e)) {
      const out: Array<{ label: string; klass: Klass }> = [];
      for (const el of e.elements) {
        if (ts.isSpreadElement(el)) out.push(...this.allBlocks(el.expression, depth + 1));
        else {
          const k = this.classify(el, depth + 1);
          if (k.k !== "value" && k.k !== "sync") out.push({ label: `element \`${norm(el, 60)}\``, klass: k });
        }
      }
      return out;
    }
    if (ts.isConditionalExpression(e)) return [...this.allBlocks(e.whenTrue, depth + 1), ...this.allBlocks(e.whenFalse, depth + 1)];
    const cache = this.caches.readBy(e); // `[...cache.values()]`
    if (cache && ts.isCallExpression(e) && (skipOuter((e as ts.CallExpression).expression) as ts.PropertyAccessExpression).name.text === "values") {
      const k = this.caches.klass(cache, this.home);
      return k.k === "sync" ? [] : [{ label: over, klass: k }];
    }
    const from = this.arrayFrom(e);
    if (from && !from.fn) return this.allBlocks(from.list, depth + 1);
    const fn = from?.fn ?? (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && (e.expression.name.text === "map" || e.expression.name.text === "flatMap") ? e.arguments[0] : undefined);
    if (ts.isCallExpression(e) && fn) {
      const own = from || (e.expression as ts.PropertyAccessExpression).name.text === "map" ? this.callbackParam(fn) : undefined;
      if (own && this.handedTo(fn)) {
        const klass = own.c.mixed ? undefined : this.siteBlock(own.c, own.p, depth);
        return klass ? [{ label: over, klass }] : [];
      }
      // (`list.map(input.visible)`: each of those that the callers put there.)
      const fns = this.callbacksOf(fn);
      if (!fns) return opaque(`its callback \`${norm(fn, 40)}\` is not a function the analysis can see`);
      for (const f of fns) {
        const c = this.candidateOf(f);
        if (c && !this.sync.has(f)) return [{ label: over, klass: { k: "promise", why: this.cascadeWhat(c), io: c.blockers.some((b) => b.io), via: c } }];
        if (!c && (isAsync(f) || promiseReturn(f))) return [{ label: over, klass: { k: "promise", why: this.asyncFnWhat(f), root: { kind: "async-function", at: e, decl: f } } }];
        const bad = c ? this.handsOn(f) : this.badReturn(f, depth);
        if (bad) return [{ label: `${over}, whose callback returns`, klass: bad }];
        if (ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "flatMap") {
          for (const r of this.returnsOf(f)) {
            const x = r && skipOuter(r);
            const flat = !!x && (ts.isArrayLiteralExpression(x) || (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && ["map", "flatMap"].includes(x.expression.name.text)));
            if (!flat) return opaque(`its callback returns \`${r ? norm(r, 40) : "nothing"}\`, not an array literal or \`.map\` (flattened once synchronous)`);
            const inner = this.allBlocks(x!, depth + 1);
            if (inner.length) return inner;
          }
        }
      }
      return [];
    }
    if (ts.isIdentifier(e)) {
      const init = this.constInit(e);
      if (init) {
        // Not only what the const starts as: every value added to it later is an element too.
        const d = this.declOf(e) as ts.VariableDeclaration;
        this.way.met.add(d);
        if (this.following.has(d)) return []; // `ps.push(...ps)`: its elements are being checked already
        this.following.add(d);
        try {
          const out = this.allBlocks(init, depth + 1);
          for (const x of this.arrayEntries(d)) {
            if ("why" in x) out.push(...opaque(x.why));
            else if (x.spread) out.push(...this.allBlocks(x.e, depth + 1));
            else {
              const k = this.classify(x.e, depth + 1);
              if (k.k !== "value" && k.k !== "sync") out.push({ label: `element \`${norm(x.e, 60)}\` (added by \`${x.how}\`)`, klass: k });
            }
          }
          return out;
        } finally {
          this.following.delete(d);
        }
      }
    }
    return opaque("the analysis follows array literals, `.map(fn)`, `.flatMap(fn)`, `Array.from(list, fn)`, conditionals and consts of those");
  }
  /** `Array.from(list, fn?)`. */
  arrayFrom(e: ts.Expression): { list: ts.Expression; fn?: ts.Expression } | undefined {
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression) || e.expression.name.text !== "from") return undefined;
    const base = e.expression.expression;
    const [list, fn] = e.arguments;
    if (!ts.isIdentifier(base) || base.text !== "Array" || !this.isGlobal(base) || !list || e.arguments.length > 2 || e.arguments.some(ts.isSpreadElement)) return undefined;
    return { list, ...(fn ? { fn } : {}) };
  }

  /** The array consts `allBlocks` is inside of. */
  private readonly following = new Set<ts.VariableDeclaration>();
  private readonly entries = new Map<ts.VariableDeclaration, ArrayEntry[]>();
  /**
   * What gets into the array a `const` holds after its initializer: `push`, `unshift`, `splice`, `fill`, `ps[i] = x`,
   * through other names of it too (`const q = ps`). A use that may add to it where the analysis does not look (passed
   * to a function, returned, held in an object, exported, a method not known to only read) is an entry with its `why`.
   */
  private arrayEntries(d: ts.VariableDeclaration): ArrayEntry[] {
    const hit = this.entries.get(d);
    if (hit) return hit;
    const out: ArrayEntry[] = [];
    this.entries.set(d, out); // first: an alias cycle ends here
    const sf = d.getSourceFile();
    const name = d.name.getText(sf);
    const sym = this.symbolOf(d.name);
    const stmt = d.parent.parent;
    if (!sym || (ts.isVariableStatement(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))) {
      out.push({ why: `\`${name}\` is exported, so another module may add to it` });
      return out;
    }
    for (const n of this.refsOf(d)) this.arrayUse(n, name, out);
    return out;
  }
  /** One reference to an array const: the values it adds, nothing for a read, else why it is not followed. */
  private arrayUse(id: ts.Identifier, name: string, out: ArrayEntry[]): void {
    let n: ts.Expression = id;
    const up = (x: ts.Expression): ts.Expression => {
      while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isSatisfiesExpression(x.parent) || ts.isNonNullExpression(x.parent) || ts.isTypeAssertionExpression(x.parent)) x = x.parent;
      return x;
    };
    n = up(n);
    const p = n.parent;
    const other = () => {
      const line = id.getSourceFile().getLineAndCharacterOfPosition(id.getStart()).line + 1;
      out.push({ why: `\`${norm(p, 50)}\` (line ${line}) may add to \`${name}\` where the analysis does not look: add every element in this function` });
    };
    if (ts.isPropertyAccessExpression(p) && p.expression === n) {
      const m = p.name.text;
      const call = p.parent;
      if (m === "length") return;
      if (!ts.isCallExpression(call) || call.expression !== p) return other();
      const add = (args: readonly ts.Expression[]) => {
        for (const a of args) out.push(ts.isSpreadElement(a) ? { e: a.expression, spread: true, how: `${name}.${m}` } : { e: a, spread: false, how: `${name}.${m}` });
      };
      const args = call.arguments;
      if (m === "push" || m === "unshift") return add(args);
      if (m === "splice" && !args.slice(0, 2).some(ts.isSpreadElement)) return add(args.slice(2));
      // `fill` and `reverse` return the array itself: read only as statements.
      if (m === "fill" && args[0] && !ts.isSpreadElement(args[0]) && ts.isExpressionStatement(call.parent)) return add(args.slice(0, 1));
      if (m === "reverse" && ts.isExpressionStatement(call.parent)) return;
      const max = ARRAY_READS.get(m);
      if (max === undefined) return other();
      if (max === 0) return;
      const f = args[0] && this.callbackOf(args[0]);
      if (f && paramsOf(f).length <= max && !f.parameters.some((q) => q.dotDotDotToken) && (ts.isArrowFunction(f) || !/\barguments\b/.test(f.getText()))) return;
      return other();
    }
    if (ts.isElementAccessExpression(p) && p.expression === n) {
      const at = up(p);
      const w = writeOf(at);
      if (w === undefined) return ts.isCallExpression(at.parent) && at.parent.expression === at ? other() : undefined;
      const e = w !== "other" ? w : ts.isBinaryExpression(at.parent) && LOGICAL_ASSIGN.has(at.parent.operatorToken.kind) ? at.parent.right : undefined;
      if (!e) return other();
      out.push({ e, spread: false, how: `${name}[…] =` });
      return;
    }
    if (ts.isVariableDeclaration(p) && p.initializer === n) {
      if (ts.isArrayBindingPattern(p.name)) return; // its elements, one by one
      if (ts.isIdentifier(p.name) && ts.isVariableDeclarationList(p.parent) && p.parent.flags & ts.NodeFlags.Const) {
        out.push(...this.arrayEntries(p));
        return;
      }
      return other();
    }
    if (ts.isSpreadElement(p) || ts.isExpressionStatement(p) || ts.isIfStatement(p) || (ts.isConditionalExpression(p) && p.condition === n)) return;
    if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.expression === n) return;
    if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return;
    if (ts.isBinaryExpression(p) && COMPARISONS.has(p.operatorToken.kind)) return;
    if (ts.isCallExpression(p) && p.arguments[0] === n) {
      const ps = this.promiseStatic(p);
      if (ps && ps !== "resolve" && ps !== "reject") return;
      if (ts.isPropertyAccessExpression(p.expression) && p.expression.expression.getText() === "Array" && ["from", "isArray"].includes(p.expression.name.text) && this.isGlobal(p.expression.expression as ts.Identifier)) return;
    }
    other();
  }

  /** `` `loadUser` (lib/users.ts:4), which stays async because it awaits ... `` down to the first non-cascade reason. */
  cascadeWhat(c: Candidate): string {
    const head = `\`${c.name}\` (${this.where(c.node)}), which stays async`;
    const b = firstBlocker(c);
    if (!b) return head;
    if (!b.via) return `${head} because it ${b.why}`;
    const step = `${verbOf(b)} \`${b.via.name}\` (${this.where(b.via.node)})`;
    const seen = new Set<Candidate>([c]);
    let x = b.via;
    let r = firstBlocker(x);
    while (r?.via && !seen.has(r.via) && seen.size < 32) {
      seen.add(x);
      x = r.via;
      r = firstBlocker(x);
    }
    if (!r || r.via) return `${head} because it ${step}, which stays async`;
    if (x === b.via) return `${head} because it ${step}, which ${r.why}`;
    return `${head} because it ${step} … \`${x.name}\` (${this.where(x.node)}), which ${r.why}`;
  }
  /** Whether a function takes an ActionCtx: it is not for queries and mutations. */
  isActionOnly(f: FnNode): boolean {
    return f.parameters.some((p) => this.ctxType(p.type)?.kinds.has("action"));
  }
  /**
   * Of an async function that awaits nothing but hashes (or others like it), or one that gives back the Promise of such: what keeps it as it is, there or in one of those. A call
   * that has no synchronous form, or the use that would see its value where its Promise was.
   */
  hashStays(f: FnNode): HashStays | undefined {
    // (Asked anew each time: the answer changes with what is synchronous so far.)
    if (!this.asked.size) {
      this.settled.clear();
      if (this.triedAgain > MOST_AGAIN) for (const g of this.tried.keys()) this.tangled.add(g);
      if (this.triedFor !== this.sync.size) this.tried.clear();
      else for (const g of this.tried.keys()) if (!this.tangled.has(g)) this.tried.delete(g);
      this.triedFor = this.sync.size;
      this.triedAgain = 0;
      this.circle = { met: new Set(), isWhole: true };
    }
    const { known } = this;
    this.known = new Map();
    const out = this.hashStaysIn(f);
    this.known = known;
    return out;
  }
  /**
   * The same, for what one that is looked at awaits or returns. One that is looked at now, above it or itself, counts as `undefined`: in a circle, what is
   * said depends on the way there. So an answer is taken again only where asking again would go the same steps:
   * - `settled`: it met none of those above it, and none of those it asked is looked at now. Then each of them is asked the same and says the same. (It
   *   keeps those that a circle leads through, `met`. One that met nothing is not in it: what asks that one is not among those that it asks.)
   * - `known`, only among functions that await each other: one `undefined` is that of all that wait for it. One that is looked at on one way and not on
   *   the other leads here, where this one is looked at, so it says `undefined` on both. But what was asked on the way there is not what would be
   *   asked now, so nothing that takes such an answer is `settled` (`isWhole`).
   * - `tried`, in a circle that was gone through `MOST_AGAIN` times for one question: from there on, what each of it said last. The reason may be another
   *   one than on this way, and one that said nothing counts as one that stays.
   */
  private hashStaysIn(f: FnNode): HashStays | undefined {
    const above = this.circle;
    if (this.asked.has(f)) {
      above.met.add(f);
      this.way.isWhole = this.way.isSure = false;
      return undefined;
    }
    const isOpen = (g: FnNode): boolean => this.asked.has(g);
    const before = this.settled.get(f);
    if (before && ![...before.met].some(isOpen)) {
      for (const g of before.met) above.met.add(g);
      if (before.met.size) this.way.isWhole = this.way.isSure = false;
      return before.out;
    }
    if (this.known.has(f)) {
      above.isWhole = false;
      this.way.isWhole = this.way.isSure = false;
      return this.known.get(f);
    }
    if (this.asked.size && this.tried.has(f) && (this.tangled.has(f) || ++this.triedAgain > MOST_AGAIN)) {
      above.isWhole = this.way.isWhole = this.way.isSure = false;
      return this.tried.get(f) ?? { why: "is one of many functions that call each other, too many to follow each way through them", root: { kind: "async-function", at: f, decl: f } };
    }
    const own = { met: new Set<FnNode>(), isWhole: true };
    this.circle = own;
    this.asked.add(f);
    const out = this.stays(f);
    this.asked.delete(f);
    this.circle = above;
    if (own.met.size) own.met.add(f);
    if (own.isWhole && ![...own.met].some(isOpen)) this.settled.set(f, { out, met: own.met });
    this.known.set(f, out);
    this.tried.set(f, out);
    for (const g of own.met) above.met.add(g);
    above.isWhole &&= own.isWhole;
    return out;
  }
  /** The functions that are looked at now. */
  private readonly asked = new Set<FnNode>();
  /** Of the one looked at last: which it asked that are in a circle or lead into one, and whether they are all known. */
  private circle = { met: new Set<FnNode>(), isWhole: true };
  private readonly settled = new Map<FnNode, { out: HashStays | undefined; met: ReadonlySet<FnNode> }>();
  private known = new Map<FnNode, HashStays | undefined>();
  private readonly tried = new Map<FnNode, HashStays | undefined>();
  private triedAgain = 0;
  /** How many functions were synchronous when that was said: of those in `tangled` it is kept as long. */
  private triedFor = -1;
  private readonly tangled = new Set<FnNode>();
  private stays(f: FnNode): HashStays | undefined {
    const c = this.candidates.get(f);
    if (!(isAsync(f) || this.givesBack.has(f)) || this.takesAction(f)) return undefined;
    if (c) {
      // (What gives back the Promise of another stays for its own reason, and the other for this one.)
      const isOwn = ({ klass: { root } }: { klass: Klass }): boolean => !(root?.decl && this.passedOn.get(root.decl)?.has(f));
      const all = c.pure && !this.sync.has(f) ? this.ownBlocks(f, isOwn) : [];
      const own = all.find(isOwn) ?? all[0];
      return own?.klass.root && { why: `stays ${isAsync(f) ? "async" : "as it is"} because it ${own.verb} ${own.klass.why}`, root: own.klass.root };
    }
    let out: HashStays | undefined;
    let isHash = true;
    let waits = false;
    forEachDirect(f, (n) => {
      if (ts.isForOfStatement(n) && n.awaitModifier) isHash = false;
      const returned = ts.isCallExpression(n) && !isAsync(f) && this.isReturned(n, f);
      const x = ts.isAwaitExpression(n) ? skipOuter(n.expression) : ts.isCallExpression(n) && (this.subtleMethod(n) || (returned && this.mayWait(n))) ? n : undefined;
      if (!x) return;
      const verb = returned ? "returns" : "awaits";
      waits = true;
      const method = this.subtleMethod(x);
      const own = ts.isCallExpression(x) && !method ? this.functionOf(skipOuter(x.expression)) : undefined;
      if (method && !this.cryptoPlan(x as ts.CallExpression)) out ??= { why: `${verb} ${cryptoWhy(method, x as ts.CallExpression)}`, root: { kind: "promise-method", at: (x as ts.CallExpression).expression } };
      else if (own && !(this.candidates.get(own)?.pure && this.sync.has(own))) {
        const inner = this.hashStaysIn(own);
        if (inner) out ??= { why: `${verb} \`${this.nameOf(own)}\` (${this.where(own)}), which ${inner.why}`, root: inner.root };
        else isHash = false;
      } else if (!method && !own) isHash = false;
    });
    if (!waits || !isHash || out) return isHash ? out : undefined;
    if (!isAsync(f) && this.isTypedElsewhere(f)) return { why: "only gives back what one that hashes does, and has its type written apart from it: write it on the function, or make it `async`", root: { kind: "async-function", at: f, decl: f } };
    const use = this.asPromise(f);
    if (use === null) return { why: "only hashes, and is exported in a way that hides who calls it (a default export, or under another name)", root: { kind: "async-function", at: f, decl: f } };
    return use && { why: `only hashes, and has a use that is not known to do the same with its value as with its Promise: \`${useText(use)}\` (${this.where(use)}). Await that call where it is`, root: { kind: "started-promise", at: outerOf(use).parent } };
  }
  /** An async function outside the candidates, named with why it stays so. */
  asyncFnWhat(f: FnNode, stays?: HashStays): string {
    const action = this.isActionOnly(f);
    // A helper that takes callbacks is not reported on its own: what keeps it async is said here.
    const c = this.candidates.get(f);
    const b = c?.callbacks && !this.sync.has(f) ? firstBlocker(c) : undefined;
    if (b && !b.via) return `\`${this.nameOf(f)}\` (${this.where(f)}), which stays async because it ${b.why}`;
    const hash = stays ?? this.hashStays(f);
    if (hash) return `\`${this.nameOf(f)}\` (${this.where(f)}), which ${hash.why}`;
    const used = this.callers.unseen(f);
    return `\`${this.nameOf(f)}\` (${this.where(f)}), ${action ? "an action-only function (it takes an ActionCtx)" : used ? `an async function that is not a database helper: ${OTHERS} (${this.useWhat(f)})` : "an async function that is not a database helper"}`;
  }

  /** Why `c` cannot be synchronous (given the current `sync` set). */
  blockersOf(c: Candidate): Blocker[] {
    if (c.parent && !this.sync.has(c.parent.node)) return [{ node: c.node, why: `inside ${c.parent.name}, which stays async`, io: false, via: c.parent }];
    // (One inside a function without a `ctx`: whoever calls it, there is nothing to check.)
    let root = c;
    while (root.parent) root = root.parent;
    const caller = c.role === "helper" || c.role === "transitive" || root.pure ? undefined : this.callers.unseen(c.node);
    if (caller) return [{ node: caller, why: `cannot change, since ${OTHERS} (${this.useWhat(c.node)}): in an action ${ALWAYS_TRUE}`, io: false, unseen: true }];
    return this.ownBlocks(c.node).map(({ node, klass: r, verb }) => ({ node, why: `${verb} ${r.why ?? "a Promise"}`, io: !!r.io || r.k === "unknown", ...(r.via ? { via: r.via } : {}) }));
  }

  /** The calls of the database that a function which stands for them makes with what it was asked for (given-ctx.ts). */
  readonly passesOn = new Set<ts.Node>();

  /**
   * The awaits and returns of `fn`'s own body that stay a Promise (given the current `sync` set), in source order; then
   * what it does with a Promise that it does not await (started.ts). `verb`: what it does, before `klass.why`. With `until`, none after the first that it takes:
   * what the others wait on is not looked at.
   */
  ownBlocks(fn: FnNode, until?: (block: { klass: Klass }) => boolean): Array<{ node: ts.Node; klass: Klass; verb: string }> {
    if (!this.handing.size) return this.blocksOf(fn, until);
    // (Asked while `handsOn` goes on: what is found here becomes another answer there, so nothing is kept from one for the other.)
    const { answers, way } = this;
    const own: Way = { met: new Set(), isWhole: true, isSure: true };
    this.answers = newAnswers();
    this.way = own;
    try {
      return this.blocksOf(fn, until);
    } finally {
      Object.assign(this, { answers, way });
      for (const x of own.met) way.met.add(x);
      way.isWhole &&= own.isWhole;
      way.isSure &&= own.isSure && own.isWhole && ![...own.met].some((x) => this.isLookedAt(x));
    }
  }
  private blocksOf(fn: FnNode, until?: (block: { klass: Klass }) => boolean): Array<{ node: ts.Node; klass: Klass; verb: string }> {
    const out: Array<{ node: ts.Node; klass: Klass; verb: string }> = [];
    const { home } = this; // (what a call of another is may ask this of that one)
    this.home = fn;
    const waits = this.waitsOnReturn(fn);
    let isDone = false;
    const add = (n: ts.Node, r: Klass, returned: boolean) => {
      if (r.k !== "promise" && r.k !== "unknown") return;
      out.push({ node: n, klass: r, verb: returned ? "returns" : "awaits" });
      isDone = !!until?.({ klass: r });
    };
    const check = (n: ts.Node, e: ts.Expression, returned: boolean) => {
      const r = this.classify(e);
      // What it returns of no known type: a value, unless it is what a call of no known function gives and it waits on it.
      if (!returned || r.k === "promise" || (waits && r.k === "unknown" && this.callsUnknown(r.root?.at))) add(n, r, returned);
    };
    const generator = isAsync(fn) && !!(fn as ts.FunctionDeclaration).asteriskToken;
    forEachDirect(fn, (n) => {
      if (isDone) return;
      if (ts.isAwaitExpression(n)) check(n, n.expression, false);
      else if (ts.isForOfStatement(n) && n.awaitModifier) {
        if (!this.isQueryValue(n.expression)) add(n, this.eachOf(n.expression), false);
      } else if (generator && ts.isYieldExpression(n) && n.expression) add(n, n.asteriskToken ? this.eachOf(n.expression) : this.classify(n.expression), false);
      else if (ts.isVariableDeclarationList(n) && (n.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing) add(n, { k: "promise", why: "an `await using`", root: { kind: "promise-type", at: n } }, false);
      else if (ts.isReturnStatement(n) && n.expression) check(n, n.expression, true);
    });
    if (fn.body && !ts.isBlock(fn.body) && !isDone) check(fn.body, fn.body, true);
    if (isDone) {
      this.home = home;
      return out;
    }
    for (const h of this.held.hazards(fn)) if (h.fired) out.push({ node: h.node, klass: { k: "promise", why: h.why, root: { kind: "held-promise", at: h.node } }, verb: "awaits" });
    for (const k of this.caches.blocks(fn, out.map((x) => x.klass))) out.push({ ...k, verb: "uses" });
    this.home = home;
    for (const f of this.staysPassed(fn)) {
      const b = this.candidates.get(f)?.blockers[0];
      out.push({ node: f, verb: "is given back as a Promise by", klass: { k: "promise", why: `\`${this.nameOf(f)}\` (${this.where(f)})${b ? `, which ${b.why}` : ", whose written type says so, and which stays as it is for actions"}`, root: (b && this.hashStays(f)?.root) ?? { kind: "async-function", at: f, decl: f } } });
    }
    return [...out, ...this.started.of(fn)];
  }

  /** Whether `fn` waits on what it returns: an async function, a generator too. (What a handler returns, Ember refuses itself.) */
  waitsOnReturn(fn: FnNode): boolean {
    const role = this.candidates.get(fn)?.role;
    return isAsync(fn) && role !== "handler" && role !== "middleware" && role !== "trigger";
  }
  /** `svc.allowed(id)` of a package that is not resolved, or of an `any`: most likely it waits. */
  private callsUnknown(n: ts.Node | undefined): boolean {
    const x = n && ts.isExpression(n) ? skipOuter(n) : undefined;
    return !!x && ts.isCallExpression(x) && (this.typeless || !!(this.checker.getTypeAtLocation(skipOuter(x.expression)).flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)));
  }
  /** What the elements of the list a `for await` or a `yield*` goes over are: each is waited on. */
  private eachOf(e: ts.Expression): Klass {
    const k = this.classify(e);
    if (k.k === "promise" || k.k === "unknown" || this.typeless) return k;
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? this.constInit(x) : undefined;
    const list = init ? skipOuter(init) : x;
    if (ts.isArrayLiteralExpression(list) || (ts.isCallExpression(list) && ts.isPropertyAccessExpression(list.expression) && ["map", "flatMap"].includes(list.expression.name.text))) return this.allBlocks(x)[0]?.klass ?? k;
    const f = ts.isCallExpression(list) ? this.functionOf(list.expression) : undefined;
    if (f && (f as ts.FunctionDeclaration).asteriskToken && (!isAsync(f) || this.sync.has(f))) return k; // (each `yield` is asked there)
    if (this.givesSync(x)) return k;
    const t = this.checker.getTypeAtLocation(x);
    const of = this.checker.isArrayType(t) || this.checker.isTupleType(t) ? this.checker.getIndexTypeOfType(t, ts.IndexKind.Number) : undefined;
    // (Only of an array: `syncValues` would use up an iterator.)
    const promise = !of || (of.isUnion() ? of.types : [of]).some((p) => this.checker.getPropertyOfType(this.checker.getApparentType(p), "then"));
    return promise ? { k: "promise", why: `the elements of \`${norm(e, 60)}\` (${this.checker.typeToString(t).slice(0, 60)})`, root: { kind: "promise-type", at: x } } : k;
  }

  /** Whether what a loop reads is what generators give that are synchronous, and nothing else: `for await (const row of rows)` of a parameter. */
  givesSync(e: ts.Expression): boolean {
    const { calls, isAll } = this.generators.given(e);
    return isAll && calls.every((c) => this.sync.has(this.functionOf(c.expression)!));
  }

  /** Greatest fixed point: start with every candidate sync, drop the blocked ones until nothing changes. */
  private settle(): void {
    for (const n of this.candidates.keys()) this.sync.add(n);
    for (let changed = true; changed; ) {
      this.loads.clear(); // (the last round changes nothing, so what it finds is so)
      changed = this.caches.settle();
      for (const c of this.candidates.values()) {
        if (!this.sync.has(c.node)) continue;
        this.at = c.node;
        const b = this.blockersOf(c);
        if (b.length) {
          c.blockers = b;
          this.sync.delete(c.node);
          changed = true;
        }
      }
      // Held promises only once the rest is settled: a load that stays a Promise is its own reason, and no hazard.
      if (!changed) for (const c of this.candidates.values()) if (this.sync.has(c.node)) for (const h of this.held.hazards(c.node)) if (!h.fired && h.when()) h.fired = changed = true;
      if (!changed) changed = this.caches.hazards();
      // (Last: a call that stays a Promise is awaited as it was.)
      if (!changed) changed = this.started.settle();
    }
    this.started.report();
  }

  // ------------------------------------------------------------------------------------------- edits

  /**
   * The edits that make the sync candidates of `sf` synchronous; returns counts by change. A candidate inside a
   * mixed-ctx helper edits that helper's copy (`Twin.edits`), or nothing when it gets none. `imp` adds an import to
   * the file and returns the local name to use, `impType` one of a type of Ember or of `_generated/server`.
   */
  syncEdits(sf: ts.SourceFile, main: Edits, count: (what: string, n?: number) => void, imp: (module: string, imported: string, local?: string) => string, impType: (from: "ember" | "generated", name: string) => string): void {
    const text = sf.text;
    this.thenEdits(sf, main, count);
    const thunks: Array<readonly [RunAll, Edits]> = [];
    const own = this.candidatesOf(sf);
    const mixed = own.filter((c) => c.mixed);
    const target = (n: ts.Node): Edits | null => {
      for (const m of mixed) if (n.pos >= m.mixed!.stmt.pos && n.end <= m.mixed!.stmt.end) return this.twins.get(m.node)?.edits ?? null;
      return main;
    };
    for (const [t, refs] of this.twinsIn().get(sf) ?? []) {
      if (t.c.node.getSourceFile() === sf) this.twinOwnEdits(t);
      for (const r of refs) {
        target(r.id)!.replace(r.id.getStart(sf), r.id.end, ts.isShorthandPropertyAssignment(r.id.parent) ? `${r.id.text}: ${r.local}` : r.local);
        if (r.module) imp(r.module, t.name, r.local);
      }
    }
    this.cacheEdits(sf, target, count);
    this.keepEdits(sf, target, imp, impType);
    for (const at of new Set(this.started.unmarked(sf))) main.insert(at, `${STAYS}\n${/[ \t]*$/.exec(sf.text.slice(0, at))![0]}`);
    for (const t of this.written.of(sf)) {
      main.rearrange(t.at.getStart(sf), t.at.end, t.parts.map((p) => (typeof p === "string" || !("from" in p) ? p : impType(p.from, p.name))));
      count(t.what);
    }
    for (const c of own) {
      const fn = c.node;
      // A handler that is not `async` and stays for what it keeps at module level, or for a Promise that it does not wait for, must still be refused.
      if (c.role === "handler" && !isAsync(fn) && !this.sync.has(fn) && (this.caches.touchesModule(fn) || this.started.of(fn).length)) main.insert(fn.getStart(sf), "async ");
      if (!this.sync.has(fn)) continue;
      const e = target(fn);
      if (!e) continue;
      const asyncMod = ts.getModifiers(fn)?.find((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
      if (asyncMod) {
        e.delete(asyncMod.getStart(sf), skipSpace(text, asyncMod.end));
        count("async removed");
      }
      let promised = false;
      for (const { type } of [fn, ...this.overloads(fn)]) {
        if (!type || !ts.isTypeReferenceNode(type) || !PROMISE_TYPES.has(type.typeName.getText(sf)) || type.typeArguments?.length !== 1) continue;
        const arg = type.typeArguments[0]!;
        e.delete(type.getStart(sf), arg.getStart(sf));
        e.delete(arg.end, type.end);
        promised ||= type === fn.type;
        count("Promise<T> → T");
      }
      // (`function* open(): Generator<Doc>`, and the parameter that is given one.)
      const over = [...((fn as ts.FunctionDeclaration).asteriskToken ? [fn, ...this.overloads(fn)] : []), ...paramsOf(fn).filter((p) => this.givesSync(this.generators.useOf(p) ?? (p.name as ts.Expression)))];
      for (const { type } of over)
        if (type && ts.isTypeReferenceNode(type) && /^Async(Generator|Iterable|IterableIterator)$/.test(type.typeName.getText(sf))) e.delete(type.getStart(sf), type.getStart(sf) + "Async".length);
      if (!promised && fn.type) {
        const rs = this.returnsOf(fn);
        if (this.givesBack.has(fn)) this.unpromise(fn.type, e);
        else if (rs.length === 1) this.madeType(fn.type, rs[0], e);
      }
      for (const p of paramsOf(fn)) {
        for (const t of this.givenQueries.promisesOf(p)) this.unpromise(t, e);
        const over = this.givenQueries.iterableOf(p);
        if (!over) continue;
        const isOne = !(ts.isUnionTypeNode(over.item) || ts.isIntersectionTypeNode(over.item) || ts.isFunctionTypeNode(over.item) || ts.isConditionalTypeNode(over.item) || ts.isTypeOperatorNode(over.item));
        e.replace(over.type.getStart(sf), over.item.getStart(sf), `{ collect(): ${isOne ? "" : "("}`);
        e.replace(over.item.end, over.type.end, `${isOne ? "" : ")"}[] }`);
        count("AsyncIterable<T> of a query → { collect(): T[] }");
      }
      for (const p of c.callbacks ?? []) if (promiseFn(p.type)) this.unpromise(promiseFn(p.type)!.type, e);
      const checked: ts.Node[] = [];
      /** `syncValue(<the expression>)` in place of `[from, x.end)`, which holds it. */
      const check = (from: ts.Node, x: ts.Expression) => {
        checked.push(x);
        const bare = ts.isParenthesizedExpression(x) && !(ts.isBinaryExpression(x.expression) && x.expression.operatorToken.kind === ts.SyntaxKind.CommaToken);
        e.rearrange(from.getStart(sf), x.end, [imp(EMBER_SERVER, "syncValue"), bare ? "" : "(", [x.getStart(sf), x.end], bare ? "" : ")"]);
        count("syncValue added");
      };
      const waits = this.waitsOnReturn(fn);
      const generator = isAsync(fn) && !!(fn as ts.FunctionDeclaration).asteriskToken;
      const returned = (x: ts.Expression) => {
        if (waits && !this.awaits.plain(x)) check(x, x);
      };
      if (fn.body && !ts.isBlock(fn.body)) returned(fn.body);
      forEachDirect(fn, (n) => {
        if (ts.isReturnStatement(n) && n.expression) returned(n.expression);
        else if (generator && ts.isYieldExpression(n) && n.expression) {
          if (!n.asteriskToken && !this.awaits.plain(n.expression)) check(n.expression, n.expression);
        }
        if (ts.isAwaitExpression(n)) {
          // `await Promise.reject(e)` as a statement: the `throw` rewrite replaces the await with the rest.
          const x = n.expression;
          if (!(ts.isCallExpression(x) && this.promiseStatic(x) === "reject" && this.rejectAnchor(x))) {
            if (!this.awaits.plain(x)) check(n, x);
            else e.delete(n.getStart(sf), x.getStart(sf));
          }
          count("await removed");
          // `(await f(x)).name` → `f(x).name`: the parentheses were the await's.
          const paren = n.parent;
          if (ts.isParenthesizedExpression(paren) && (this.plainCall(x) || ts.isParenthesizedExpression(x)) && !ts.isNewExpression(paren.parent) && !/[\w$]/.test(text[paren.getStart(sf) - 1] ?? "")) {
            e.delete(paren.getStart(sf), n.getStart(sf));
            e.delete(x.end, paren.end);
          }
        } else if (ts.isVariableDeclaration(n)) {
          this.heldEdits(n, e, count);
        } else if ((ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) && promiseText(n.type) !== undefined && !this.isKeptAs(n)) {
          // `load(ctx) as Promise<Item>`: what it answers.
          const k = this.classify(n.expression).k;
          if (k === "sync" || (k === "value" && !ts.isAwaitExpression(skipOuter(n.expression)))) this.unpromise(n.type, e);
        } else if (ts.isForOfStatement(n) && n.awaitModifier) {
          e.delete(n.awaitModifier.getStart(sf), skipSpace(text, n.awaitModifier.end));
          // (Anything but a query is an array written there, or a generator that converted: started.ts.)
          if (this.isQueryValue(n.expression)) {
            if (!this.awaits.plainQuery(n.expression)) {
              checked.push(n.expression);
              e.insert(n.expression.getStart(sf), `${imp(EMBER_SERVER, "syncValue")}(`);
              count("syncValue added");
            }
            const q = skipOuter(n.expression);
            if (ts.isLeftHandSideExpression(q)) e.insert(n.expression.end, ".collect()");
            else {
              e.insert(n.expression.getStart(sf), "(");
              e.insert(n.expression.end, ").collect()");
            }
            if (checked.includes(n.expression)) e.insert(n.expression.end, ")");
            this.find(n, "info", "for-await", "`for await` over a query became `for (... of query.collect())`: the loop reads every matching document up front (a `break` no longer saves reads); use `.take(n)` or `.paginate()` for large tables");
          }
          count("for await → for");
        } else if (ts.isCallExpression(n)) {
          const callee = skipOuter(n.expression);
          const ps = this.promiseStatic(n);
          if (this.refusesInActions(n)) {
            e.insert(n.getStart(sf), `${imp(EMBER_SERVER, "syncValue")}(`);
            e.insert(n.end, ")");
            count("calls on ctx that refuse to run in an action (syncValue)");
          }
          if (ps === "all" && n.arguments[0] && this.arrayOfSync(n.arguments[0])) {
            const plan = this.held.runAllOf(n);
            if (plan) {
              e.replace(n.getStart(sf), n.arguments[0].getStart(sf), `${imp("@freecorps/ember-server", "runAll")}(`);
              thunks.push([plan, e]);
              if (plan.review) this.find(n, "review", "run-all", `${c.name}: \`${norm(n, 60)}\` became \`runAll\`, for its failure is caught at ${this.where(plan.review)} and what the other elements write stays. In Convex the elements still running went on beside the code after the \`catch\`, in no order to rely on; \`runAll\` ends every one of them before the \`catch\` runs, and the error it gets is the first in the order of the list, not in time. Check that the code from there on is right with all of them done${this.doneOnce(plan)}`);
              count("Promise.all with a caught failure → runAll");
            } else {
              // `Promise.all(cache.values())`: the values, in an array.
              const plain = this.awaits.plainList(n.arguments[0]);
              // (And an array of its own: what is done to the list later, or to the result, is not done to the other.)
              const values = !!this.caches.readBy(n.arguments[0]) || (plain && !this.isDropped(n) && !isMadeThere(n.arguments[0]));
              if (!plain) checked.push(n);
              e.replace(n.getStart(sf), n.arguments[0].getStart(sf), `${plain ? "" : `${imp(EMBER_SERVER, "syncValues")}(`}${values ? "[..." : ""}`);
              e.replace(n.arguments[0].end, n.end, `${values ? "]" : ""}${plain ? "" : ")"}`);
              if (!plain) count("syncValues added");
              count("Promise.all removed");
            }
          }
          const am = this.asyncMapOf(n);
          if (am && this.classify(n).k === "sync") {
            const id = skipOuter(n.expression) as ts.Identifier;
            const plan = this.held.runAllOf(n);
            const plain = !!plan || this.awaits.plainList(n);
            e.replace(id.getStart(sf), id.end, plan ? `${imp(EMBER_SERVER, "runAll")}(Array.from` : `${plain ? "" : `${imp(EMBER_SERVER, "syncValues")}(`}Array.from`);
            if (!plain) {
              checked.push(n);
              e.insert(n.end, ")");
              count("syncValues added");
            }
            if (plan) {
              if (plan.review) this.find(n, "review", "run-all", `${c.name}: \`${norm(n, 60)}\` became \`runAll\`, for its failure is caught at ${this.where(plan.review)}: every element ends before the \`catch\` runs, and the error it gets is the first in the order of the list, not in time. Check that the code from there on is right with all of them done${this.doneOnce(plan)}`);
              thunks.push([plan, e]);
              e.insert(n.end, ")");
            }
            this.replaced.add(id);
            count("asyncMap → Array.from");
          }
          if ((ps === "resolve" || ps === "reject") && this.unwrapSite(n, ps) && this.classify(n).k === "sync") this.unwrapEdits(n, ps, e, count);
          if (isSettle(n)) {
            const r = this.settleKlass(n, 0);
            if (r?.k === "sync") {
              const on = (callee as ts.PropertyAccessExpression).expression;
              const plain = this.awaits.plain(on);
              if (!plain) checked.push(on);
              this.settleEdits(n, e, count, plain ? undefined : imp(EMBER_SERVER, "syncValue"));
              if (!plain) count("syncValue added");
            }
          }
          const plan = this.subtleMethod(n) ? this.cryptoPlan(n) : null;
          if (plan) this.cryptoEdits(n, plan, e, imp, count);
          if (ts.isIdentifier(callee) && callee.text === "fetch" && !this.inProjectDecl(callee)) {
            this.find(n, "manual", "io-in-mutation", `${c.name}: fetch() inside a ${c.kind} (Ember runs queries and mutations without I/O, PLAN D6): move it to an action`);
          }
        }
      });
      if (checked.length) {
        let top = c;
        while (top.parent) top = top.parent;
        this.checks.set(top, [...(this.checks.get(top) ?? []), ...checked]);
      }
    }
    // (Before a `syncValue(` that is put there: it is what the element gives that is checked.)
    for (const [plan, e] of thunks) this.runAllEdits(plan, e);
    for (const [c, at] of this.checks) {
      if (c.node.getSourceFile() !== sf) continue;
      const lines = [...new Set(at.map((n) => this.line(n)))].sort((x, y) => x - y);
      this.find(c.node, "review", "sync-value", `${c.name}: ${at.length === 1 ? "1 value is" : `${at.length} values are`} checked when ${at.length === 1 ? "it is" : "they are"} read, with \`syncValue\` (line${lines.length === 1 ? "" : "s"} ${lines.slice(0, 6).join(", ")}${lines.length > 6 ? ", …" : ""}: \`${norm(at[0]!, 60)}\`${at.length > 1 ? ", …" : ""}), where nothing shows that ${at.length === 1 ? "it is" : "each is"} no Promise. One that is fails the query or the mutation with \`AsyncHandler\`: then what makes it has to become synchronous, or move to an action`);
    }
  }
  private byFile: Map<ts.SourceFile, Candidate[]> | undefined;
  /** The candidates in a file, once all are known. */
  private candidatesOf(sf: ts.SourceFile): readonly Candidate[] {
    if (!this.byFile) {
      this.byFile = new Map();
      for (const c of this.candidates.values()) this.byFile.set(c.node.getSourceFile(), [...(this.byFile.get(c.node.getSourceFile()) ?? []), c]);
    }
    return this.byFile.get(sf) ?? [];
  }
  /** What is checked when it runs, by the function it is in (the outermost one). */
  private readonly checks = new Map<Candidate, ts.Node[]>();

  /** What an element does once in the transaction, by a mark on the ctx, or merges there: in Convex the code after the `catch` may have done it before. */
  private doneOnce(plan: RunAll): string {
    const say = (what: string, by: ts.Node | undefined, so: string): string => (by ? `, and with what is ${what} by them (\`${norm(by, 40)}\`, ${this.where(by)}): ${so}` : "");
    return say("done once done", plan.once?.find((by) => !isMerge(by)), "a later call that comes to the same mark does nothing here, and in Convex it may have been the one that did it, with what it was given, so the result may be another")
      + say("merged by a key merged", plan.once?.find(isMerge), "what goes over it later finds all of them here, and in Convex it may have missed the ones still running, so the result may be another");
  }
  /** `runAll([() => a(ctx), ...xs.map((x) => () => b(ctx, x))])`: each element waits for its turn. */
  private runAllEdits(plan: RunAll, e: Edits): void {
    for (const x of plan.elements) e.prepend(x.getStart(), ts.isObjectLiteralExpression(x) ? "() => (" : "() => ");
    for (const x of plan.elements) if (ts.isObjectLiteralExpression(x)) e.insert(x.end, ")");
    for (const { fn, params } of plan.callbacks) {
      if (ts.isArrowFunction(fn)) e.prepend(fn.body.getStart(), "() => ");
      else {
        const text = fn.getText();
        const names = ["x", "i"].slice(0, params).map((n) => fresh(n, [text]));
        e.replace(fn.getStart(), fn.end, `(${names.join(", ")}) => () => ${text}(${names.join(", ")})`);
      }
    }
  }
  /** The callback an array of Promises is made with (`xs.map(fn)`, through consts), when it is one. */
  private madeWith(arr: ts.Expression, depth = 0): FnNode | undefined {
    const e = skipOuter(arr);
    if (ts.isIdentifier(e) && depth < 8) {
      const init = this.constInit(e);
      return init && this.madeWith(init, depth + 1);
    }
    const from = this.arrayFrom(e);
    if (from) return from.fn && this.callbackOf(from.fn);
    return ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ["map", "flatMap"].includes(e.expression.name.text) && e.arguments[0] ? this.callbackOf(e.arguments[0]) : undefined;
  }

  /** A const that held Promises and holds values: its declared type, and its tests for whether it was started (`Held.slot`). */
  private heldEdits(d: ts.VariableDeclaration, e: Edits, count: (what: string) => void): void {
    if (!ts.isIdentifier(d.name) || this.isKeptAs(d)) return;
    let array = false;
    if (this.constDecl(d.name)) {
      const init = skipOuter(d.initializer!);
      array = ts.isArrayLiteralExpression(init) || this.classify(init).k === "value";
      if (array ? !d.type || !this.arrayOfSync(d.name) : this.classify(init).k !== "sync") return;
    } else if (this.classifyLet(d.name, 0)?.k !== "sync" || !this.held.isPromise(d)) return;
    const plan = array ? null : this.held.slot(d);
    if (plan && typeof plan !== "string" && plan.has) return this.hasEdits(d, plan.has, e, count);
    if (plan && typeof plan !== "string" && plan.box) return this.boxEdits(plan.box, e, count);
    const filled = array ? this.held.filledOf(d.name) : undefined;
    const thunks = filled && this.held.runAllOf(filled.all)?.filled.has(d) && d.type ? (ts.isArrayTypeNode(d.type) ? d.type.elementType : (d.type as ts.TypeReferenceNode).typeArguments![0]!) : undefined;
    if (d.type) this.unpromise(d.type, e, !!plan && typeof plan !== "string" && plan.nulls.length > 0);
    // (`reads: Promise<Row>[]` → `(() => Row)[]`: each waits for its turn in `runAll`.)
    if (thunks) {
      const bare = ts.isArrayTypeNode(d.type!) && !ts.isParenthesizedTypeNode(thunks);
      e.prepend(thunks.getStart(), `${bare ? "(" : ""}() => `);
      if (bare) e.insert(thunks.end, ")");
    }
    if (!plan || typeof plan === "string") return;
    const at = (n: ts.Node) => n.getStart();
    for (const n of plan.nulls) e.replace(at(n), n.end, "undefined");
    const name = d.name.text;
    for (const t of plan.tests) {
      if ("or" in t) {
        this.orEdits(t.node, `${name} !== undefined`, name, e);
        continue;
      }
      const { node, to } = t;
      e.replace(at(node), node.end, this.standsAsTest(node) ? `${d.name.text} ${to}` : `(${d.name.text} ${to})`);
    }
    for (const r of plan.present) this.present(r, { nullable: true, maybeUndefined: false }, promiseText(d.type), e);
    for (const r of plan.reads) e.replace(at(r), r.end, ts.isShorthandPropertyAssignment(r.parent) ? `${d.name.text}: ${d.name.text} ?? null` : `(${d.name.text} ?? null)`);
    count("presence test of a held Promise → === undefined");
  }
  /** Not `keepEdits`' to write: the types of a cache of `Kept`s, and the names of its entries. */
  private isKeptAs(n: ts.VariableDeclaration | ts.AsExpression | ts.SatisfiesExpression): boolean {
    return this.caches.all.some((c) => !c.fail && c.keep && (ts.isVariableDeclaration(n) ? c.keep.names.has(n) : [...c.keep.types].some((t) => t.pos >= n.type.pos && t.end <= n.type.end)));
  }
  /** A cache of `Kept`s (kept.ts): `cache.set(id, keep(() => load(ctx, id)))`, `Map<K, Kept<V>>`, and `.read()` where an entry is waited for. */
  private keepEdits(sf: ts.SourceFile, target: (n: ts.Node) => Edits | null, imp: (module: string, imported: string, local?: string) => string, impType: (from: "ember" | "generated", name: string) => string): void {
    for (const { fail, keep } of this.caches.all) {
      if (fail || !keep) continue;
      const here = <T extends ts.Node>(xs: Iterable<T>): Array<[T, Edits]> => [...xs].flatMap((x) => (x.getSourceFile() === sf && target(x) ? [[x, target(x)!]] : []));
      for (const [t, e] of here(keep.types)) e.replace(t.typeName.getStart(sf), t.typeName.end, impType("ember", "Kept"));
      for (const [x, e] of here(keep.loads)) {
        const name = imp(EMBER_SERVER, "keep");
        // (`(async () => { … })()`: the function itself.)
        const fn = skipOuter(x.expression);
        if (ts.isArrowFunction(fn) && !fn.parameters.length && !x.arguments.length && this.sync.has(fn)) {
          e.replace(x.getStart(sf), fn.getStart(sf), `${name}(`);
          e.replace(fn.end, x.end, ")");
        } else if (isSettle(x)) {
          // (`load(id).then(f)` is written anew, as `f(load(id))`: all of that is in the function.)
          e.rearrange(x.getStart(sf), x.end, [`${name}(() => `, [x.getStart(sf), x.end], ")"]);
        } else {
          e.insert(x.getStart(sf), `${name}(() => `);
          e.insert(x.end, ")");
        }
      }
      for (const [x, e] of here(keep.reads.keys())) {
        const bare = ts.isLeftHandSideExpression(x) || ts.isParenthesizedExpression(x);
        if (!bare) e.insert(x.getStart(sf), "(");
        e.insert(x.end, `${bare ? "" : ")"}${keep.reads.get(x) ? "?" : ""}.read()`);
      }
    }
  }
  /** `(p ??= load())` → `(p ??= { value: load() }).value`, and `Promise<Item> | undefined` → `{ value: Item } | undefined`. */
  private boxEdits({ at, types }: NonNullable<SlotPlan["box"]>, e: Edits, count: (what: string) => void): void {
    for (const t of types) {
      const arg = t.typeArguments![0]!;
      e.replace(t.getStart(), arg.getStart(), "{ value: ");
      e.replace(arg.end, t.end, " }");
    }
    const isIn = ts.isParenthesizedExpression(at.parent) && !ts.isAwaitExpression(at.parent.parent); // (`await (…)` goes with its own)
    e.insert(at.right.getStart(), "{ value: ");
    e.insert(at.right.end, isIn ? " }" : " }).value");
    if (isIn) e.insert(at.parent.end, ".value");
    else e.insert(at.getStart(), "(");
    count("held Promise asked for with ??= → { value }");
  }
  /** `const hit = cache.get(key); if (hit) return hit` → `if (cache.has(key)) return hit as Item`. */
  private hasEdits(d: ts.VariableDeclaration, plan: NonNullable<SlotPlan["has"]>, e: Edits, count: (what: string) => void): void {
    if (d.type) this.unpromise(d.type, e);
    const name = d.name.getText();
    const get = skipOuter(plan.get.expression) as ts.PropertyAccessExpression;
    const text = d.getSourceFile().text;
    const has = `${text.slice(plan.get.getStart(), get.name.getStart())}has${text.slice(get.name.end, plan.get.end)}`;
    const cast = plan.get.parent;
    const type = promiseText(d.type) ?? (ts.isAsExpression(cast) ? promiseText(cast.type) : undefined) ?? this.caches.typeText(this.caches.readBy(plan.get)!, plan.get);
    // (The test no longer tells TypeScript that `hit` is there.)
    const empty = mayBeEmpty(type) || (!type && this.caches.readBy(plan.get)!.value?.maybeUndefined);
    const value = empty ? name : type ? `${name} as ${type}` : `${name}!`;
    for (const t of plan.tests) e.replace(t.node.getStart(), t.node.end, `${asksHas(t.node, t.missing, plan.get)}${has}`);
    for (const o of plan.or) this.orEdits(o, has, type && !empty ? `(${value})` : value, e, name);
    for (const r of plan.full) {
      const alone = !type || empty || this.standsAlone(r);
      e.replace(r.getStart(), r.end, `${ts.isShorthandPropertyAssignment(r.parent) ? `${name}: ` : ""}${alone ? value : `(${value})`}`);
    }
    count("cache.get(key) asked for presence → cache.has(key)");
  }
  /** `p ?? x` → `test ? p : x`; `p ??= x` → `test ? p : (p = x)`, or as a statement `if (p === undefined) p = x`. */
  private orEdits(n: ts.BinaryExpression, test: string, value: string, e: Edits, name?: string): void {
    const assigns = LOGICAL_ASSIGN.has(n.operatorToken.kind);
    const start = n.getStart();
    const right = n.right.getStart();
    if (assigns && ts.isExpressionStatement(n.parent)) return e.replace(start, right, name ? `if (!${test}) ${name} = ` : `if (${value} === undefined) ${value} = `);
    const bare = this.standsAlone(n);
    e.replace(start, right, `${bare ? "" : "("}${test} ? ${value} : ${assigns ? `(${name ?? value} = ` : ""}`);
    const close = `${assigns ? ")" : ""}${bare ? "" : ")"}`;
    if (close) e.insert(n.end, close);
  }
  /** Whether a comparison can take the place of `n` without parentheses. */
  private standsAsTest(n: ts.Expression): boolean {
    const p = n.parent;
    return ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isForStatement(p) || ts.isParenthesizedExpression(p) || ts.isConditionalExpression(p) || (ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind));
  }
  /** Whether any expression can take the place of `n` without parentheses (the `await` around it goes). */
  private standsAlone(n: ts.Expression): boolean {
    const p = n.parent;
    if (ts.isAwaitExpression(p)) return this.standsAlone(p);
    if (ts.isCallExpression(p) || ts.isNewExpression(p)) return p.expression !== n;
    return ts.isParenthesizedExpression(p) || ts.isReturnStatement(p) || (ts.isVariableDeclaration(p) && p.initializer === n) || (ts.isArrowFunction(p) && p.body === n) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === n) || (ts.isPropertyAssignment(p) && p.initializer === n) || ts.isArrayLiteralExpression(p);
  }
  /**
   * `cache.get(key)!`, where the result can be null: `!` said that a Promise was there, and over the result it would say
   * that it is not null. `type`: the result's, as the source names it.
   */
  private present(n: ts.NonNullExpression, v: { nullable: boolean; maybeUndefined: boolean } | undefined, type: string | undefined, e: Edits): void {
    if (v && !v.nullable && !v.maybeUndefined) return;
    const bang = n.end - 1;
    if (v?.maybeUndefined) return e.delete(bang, n.end);
    const alone = this.standsAlone(n);
    if (!alone) e.insert(n.getStart(), "(");
    e.replace(bang, n.end, `${type ? ` as ${type}` : " ?? null"}${alone ? "" : ")"}`);
  }
  /** The item of a value that outlives a call (module-state.ts). */
  moduleState(s: State): void {
    if (s.promise) return this.find(s.at, "manual", "module-state", `\`${s.name}\` keeps the Promise of \`${norm(s.promise, 60)}\` (${this.where(s.promise)}) after the call that starts it: a request that ends early leaves every later one that awaits it waiting for ever, with no error. ${s.awaited ? `Keep what it gives, in an \`async\` function: \`${s.awaited}\`, with a type that has no Promise` : `Start it in each call that needs it: \`await ${norm(s.promise, 40)}\``}`);
    if (s.may) return this.find(s.at, "review", "package-state", `\`${s.name}\` is made by a package as the module loads, and \`${norm(s.use, 60)}\` (${this.where(s.use)}) gives it something of a call, or changes what it answers. One isolate of Ember serves several shards: look in the package whether it keeps what it is given, or answers one object to all. If it does, a tenant may get what another's call left there: make it inside the function`);
    this.find(s.at, "manual", "module-state", `\`${s.name}\` outlives a call: one isolate of Ember serves several shards, so what one tenant's call leaves there may be shared with another's. \`${norm(s.use, 60)}\` (${this.where(s.use)}) ${s.given ? "gives it something of a call, which the package keeps, and may answer to a later one" : "is the first use that is not known to leave it as it is"}. ${s.copy ? `\`${norm(s.copy, 60)}\` (${this.where(s.copy)}) writes into what a package answered, which it may answer again: copy that first, \`JSON.parse(JSON.stringify(…))\` where it is plain data, and run the codemod again. Or make` : "Make"} it inside the function, or in a module-level \`WeakMap\` keyed by \`ctx\`; keep what has to last in a table`);
  }
  /** The caches of Promises that outlive a call and that no item names: what stays async is then an action, which has no item for it. */
  reportCaches(): void {
    for (const { s, c } of this.caches.ofCaches) {
      const what = this.caches.what(c);
      if (this.findings.some((f) => f.severity === "manual" && f.message.includes(what)) || !this.caches.isReached(s.refs)) continue;
      this.moduleState(s);
    }
  }
  /** The caches that hold values now: their types, and what asks whether an entry is there. */
  private cacheEdits(sf: ts.SourceFile, target: (n: ts.Node) => Edits | null, count: (what: string) => void): void {
    const has = (take: ts.Expression) => {
      if (!ts.isCallExpression(take)) return `${sf.text.slice(take.getStart(sf), take.end)} !== undefined`;
      const name = (skipOuter(take.expression) as ts.PropertyAccessExpression).name;
      return `${sf.text.slice(take.getStart(sf), name.getStart(sf))}has${sf.text.slice(name.end, take.end)}`;
    };
    const { states, caches } = this.caches.inFile().get(sf) ?? { states: [], caches: [] };
    for (const s of states) this.moduleState(s);
    for (const c of caches) {
      if (c.fail) continue;
      if (c.at.getSourceFile() === sf) count(c.keep ? "cache of Promises → cache of what `keep` holds" : "cache of Promises → cache of values");
      if (c.keep) {
        if (c.at.getSourceFile() === sf) this.find(c.at, "info", "kept-load", `\`${c.name}\` holds what \`keep\` gives (@freecorps/ember-server), the answer of a load or its error: ${c.keeps!.replace(/ (Let the error end the call, or|and once synchronous nothing is kept).*$/, "")}`);
        continue;
      }
      for (const t of c.types) {
        const e = t.getSourceFile() === sf ? target(t) : null;
        if (e) this.unpromise(t, e);
      }
      for (const take of c.asks) {
        const e = take.getSourceFile() === sf ? target(take) : null;
        const r = this.caches.presence(c, take);
        if (!e) continue;
        const type = this.caches.typeText(c, take);
        if (!r && ts.isNonNullExpression(take.parent)) this.present(take.parent, c.value, type, e);
        if (!r || "why" in r) continue;
        if (r.to === "or") {
          const value = sf.text.slice(take.getStart(sf), take.end);
          this.orEdits(r.node as ts.BinaryExpression, has(take), c.slot || c.value?.maybeUndefined || (!c.value && (!type || mayBeEmpty(type))) ? value : c.value && !c.value.nullable ? `${value}!` : type ? `(${value} as ${type})` : `(${value} ?? null)`, e);
        } else if (c.slot) e.replace(r.node.getStart(sf), r.node.end, ((test) => (this.standsAsTest(r.node) ? test : `(${test})`))(`${sf.text.slice(take.getStart(sf), take.end)} ${r.to === "missing" ? "===" : "!=="} undefined`));
        else e.replace(r.node.getStart(sf), r.node.end, `${asksHas(r.node, r.to === "missing", take)}${has(take)}`);
        count(c.slot ? "presence test of a held Promise → === undefined" : "cache.get(key) asked for presence → cache.has(key)");
      }
    }
  }
  /** `(id: Id) => Promise<T>` → `(id: Id) => T` where a function says what it returns, for the functions that became synchronous. */
  private madeType(t: ts.TypeNode | undefined, r: ts.Expression | null | undefined, e: Edits): void {
    if (!t || !r) return;
    const x = skipOuter(r);
    if (ts.isParenthesizedTypeNode(t)) this.madeType(t.type, r, e);
    else if (ts.isFunctionTypeNode(t)) {
      const f = this.made(x);
      if (f && this.sync.has(f)) this.unpromise(t.type, e);
    } else if (ts.isTypeLiteralNode(t))
      for (const m of t.members) {
        const key = keyOf(m.name);
        const f = key ? this.member(x, key, 0) : undefined;
        if (!f || !this.sync.has(f)) continue;
        if (ts.isMethodSignature(m) && m.type) this.unpromise(m.type, e);
        else if (ts.isPropertySignature(m) && m.type && ts.isFunctionTypeNode(m.type)) this.unpromise(m.type.type, e);
      }
  }
  /** `Promise<T>` → `T` in the type of what held Promises (an array's elements, a union's members); `empty`: its `null` → `undefined`. */
  private unpromise(t: ts.TypeNode, e: Edits, empty = false): void {
    if (ts.isUnionTypeNode(t))
      for (const [i, x] of t.types.entries()) {
        // `Promise<Item | null> | null`: `null` once.
        const twice = i > 0 && !empty && t.types.slice(0, i).some((y) => (promiseText(y) ?? "").split("|").some((m) => m.trim() === x.getText()));
        if (twice) e.delete(t.types[i - 1]!.end, x.end);
        else this.unpromise(x, e, empty);
      }
    else if (ts.isParenthesizedTypeNode(t)) this.unpromise(t.type, e, empty);
    else if (ts.isArrayTypeNode(t)) this.unpromise(t.elementType, e);
    else if (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword && empty) e.replace(t.getStart(), t.end, "undefined");
    else if (ts.isTypeReferenceNode(t) && t.typeArguments?.length === 2 && /^(Weak|Readonly)?Map$/.test(t.typeName.getText())) this.unpromise(t.typeArguments[1]!, e);
    else if (ts.isTypeReferenceNode(t) && t.typeArguments?.length === 1) {
      const arg = t.typeArguments[0]!;
      const name = t.typeName.getText();
      if (name === "Array" || name === "ReadonlyArray") this.unpromise(arg, e);
      if (!PROMISE_TYPES.has(name)) return;
      // `Promise<A | B>[]` → `(A | B)[]`.
      const wrap = ts.isArrayTypeNode(t.parent) && !(ts.isTypeReferenceNode(arg) || ts.isArrayTypeNode(arg) || ts.isTypeLiteralNode(arg) || ts.isParenthesizedTypeNode(arg) || ts.isToken(arg));
      e.replace(t.getStart(), arg.getStart(), wrap ? "(" : "");
      e.replace(arg.end, t.end, wrap ? ")" : "");
    }
  }

  /** `crypto.subtle.digest("SHA-256", d)` → `sha256(d)`, `sign("HMAC", k, d)` → `hmacSha256(k, d)`, `importKey(..., k, ...)` → `k`. */
  private cryptoEdits(n: ts.CallExpression, plan: CryptoPlan, e: Edits, imp: (module: string, imported: string) => string, count: (what: string) => void): void {
    const sf = n.getSourceFile();
    const [x, y] = plan.args as [ts.Expression, ts.Expression | undefined];
    if (plan.fn === "key") {
      // `importKey` copies the bytes: a name used elsewhere may be written after it (`secret.fill(0)`).
      const copy = !this.usedOnce(x);
      e.replace(n.getStart(sf), x.getStart(sf), copy ? "new Uint8Array(" : "");
      e.replace(x.end, n.end, copy ? ")" : "");
      // WebCrypto refuses an empty key (a secret that is not set); `hmacSha256` would sign with it.
      const d = constOfAwait(awaitOf(n))!;
      const stmt = d.parent.parent;
      const indent = /^[ \t]*/.exec(sf.text.slice(sf.text.lastIndexOf("\n", stmt.getStart(sf) - 1) + 1))![0];
      e.insert(stmt.end, `\n${indent}if (!${d.name.getText(sf)}.length) throw new DOMException("Zero-length key is not supported", "DataError");`);
      count("crypto.subtle.importKey(HMAC) → the key bytes");
      return;
    }
    e.replace(n.getStart(sf), x.getStart(sf), `${imp(EMBER_SERVER, plan.fn)}(`);
    if (y) e.replace(x.end, y.getStart(sf), ", ");
    e.replace((y ?? x).end, n.end, plan.buffer ? ").buffer" : ")");
    count(plan.fn === "sha256" ? "crypto.subtle.digest(SHA-256) → sha256" : "crypto.subtle.sign(HMAC) → hmacSha256");
  }

  /** A copy's name and narrowed ctx type: `QueryCtx | MutationCtx | ActionCtx` loses its action members, an alias is wrapped. */
  private twinOwnEdits(t: Twin): void {
    const sf = t.c.node.getSourceFile();
    const { param, name } = t.c.mixed!;
    t.edits.replace(name.getStart(sf), name.end, t.name);
    if (t.c.callbacks) return; // (no ctx to narrow)
    const type = param.type;
    if (!type) return;
    const s = type.getStart(sf);
    if (ts.isUnionTypeNode(type)) {
      const keep = type.types.filter((m) => !this.ctxType(m)?.kinds.has("action"));
      const parts: Array<string | [number, number]> = [];
      keep.forEach((m, i) => parts.push(...(i ? [" | "] : []), [m.getStart(sf), m.end]));
      t.edits.rearrange(s, type.end, parts);
    } else if (this.ctxType(type)?.kinds.has("action")) t.edits.rearrange(s, type.end, ["Exclude<", [s, type.end], ", { runAction: unknown }>"]);
  }

  /**
   * The copies to add (#238 item 5): a mixed-ctx helper that can be synchronous gets one when synchronous code calls
   * it (code inside another such helper counts once that one gets its copy), named `<name>Sync` (or a free variant).
   */
  private planTwins(): void {
    // A helper that takes callbacks and is only called from synchronous code, with synchronous ones, needs no copy. Code of
    // a function that gets a copy is not that: the original keeps its calls, with what is async.
    const alone = new Set([...this.candidates.values()].filter((c) => c.callbacks && c.mixed && this.sync.has(c.node)));
    for (let size = -1; size !== alone.size; ) {
      size = alone.size;
      for (const c of alone) {
        const refs = this.refsTo(c.node)!.filter((r) => !inType(r));
        const converts = (r: ts.Identifier): boolean => {
          const callee = upParens(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
          const home = homeOf(r);
          return ts.isCallExpression(callee.parent) && callee.parent.expression === callee && !!home && this.candidates.has(home) && this.sync.has(home) && this.copiedAround(r).every((o) => alone.has(o)) && this.classify(callee.parent).k === "sync";
        };
        if (!refs.length || !refs.every(converts)) alone.delete(c);
      }
    }
    for (const c of alone) delete c.mixed;
    const mixed = [...this.candidates.values()].filter((c) => c.mixed && this.sync.has(c.node));
    if (!mixed.length) return;
    const all = [...this.candidates.values()].filter((c) => c.mixed);
    const holder = (n: ts.Node) => all.find((m) => m.mixed!.stmt.getSourceFile() === n.getSourceFile() && n.pos >= m.mixed!.stmt.pos && n.end <= m.mixed!.stmt.end);
    const syncCode = (n: ts.Node) => {
      let p = n.parent;
      while (p && !isFnNode(p)) p = p.parent;
      return !!p && this.candidates.has(p) && this.sync.has(p);
    };
    const refs = new Map(
      mixed.map((c) => {
        const own = this.refsTo(c.node)!.filter((r) => !inType(r) && syncCode(r));
        const built = this.refsTo(c.node)!.filter((r) => this.middlewares.some((m) => m.fn === c.node && m.at === r));
        // (Kept, or handed to what may keep it, an action may call it there: `hooks.check = check`.)
        const kept = own.filter((r) => !this.callers.isRunBy(r, c.node, (at) => this.runsInCopy(at)));
        for (const r of kept) this.find(r, "manual", "mixed-ctx", `\`${useText(outerOf(r))}\` hands ${this.nameOf(c.node)} on, and ${OTHERS} there: it stays the asynchronous one, so a query or a mutation that calls it from there gets a Promise. Give each its own`);
        return [c, [...own.filter((r) => !kept.includes(r)), ...built]];
      }),
    );
    const texts = this.program.getSourceFiles().flatMap((f) => (this.files.has(f.fileName) ? [f.text] : []));
    const emitted = new Set<Candidate>();
    for (let grew = true; grew; ) {
      grew = false;
      for (const c of mixed) {
        if (emitted.has(c)) continue;
        if (refs.get(c)!.some((r) => { const h = holder(r); return h !== c && (!h || emitted.has(h)); })) {
          emitted.add(c);
          grew = true;
        }
      }
    }
    for (const c of emitted) {
      const sf = c.node.getSourceFile();
      const use = refs.get(c)!.filter((r) => { const h = holder(r); return !h || emitted.has(h); });
      const decl = c.mixed!.name.text;
      // A name free in the whole app: a barrel (`export * from`) may bring it next to any other.
      const name = fresh(`${decl}Sync`, texts);
      const out: Twin["refs"] = [];
      for (const r of use) {
        const d = this.symbolOf(r)?.declarations?.[0];
        if (d && ts.isImportSpecifier(d)) {
          const local = d.name.text === decl ? name : fresh(`${d.name.text}Sync`, [r.getSourceFile().text]);
          out.push({ id: r, local, module: (d.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text });
        } else out.push({ id: r, local: name });
      }
      this.twins.set(c.node, { c, name, refs: out, edits: new Edits(sf.text) });
    }
  }

  /**
   * Whether `at` is where a helper that converts runs a callback it is given (`await step(ctx)`, `xs.map(step)`), itself or in
   * what it gives to `.map()` and the like: synchronous code that hands it one calls its synchronous copy.
   */
  private runsInCopy(at: ts.Node): boolean {
    const own = ts.isExpression(at) ? this.callbackParam(at) : undefined;
    if (!own || !this.sync.has(own.c.node)) return false;
    let home = homeOf(at);
    for (; home && home !== own.c.node; home = homeOf(home)) {
      const x = outerOf(home);
      if (!ts.isCallExpression(x.parent) || !this.callers.records.callsBack(x.parent, x.parent.arguments.indexOf(x as ts.Expression))) return false;
    }
    return !!home;
  }

  /** `Promise.resolve(x)` → `x`, `Promise.reject(e)` → `throw e` (at the sites `unwrapSite` accepts). */
  private unwrapEdits(n: ts.CallExpression, ps: "resolve" | "reject", e: Edits, count: (what: string) => void): void {
    const sf = n.getSourceFile();
    const arg = n.arguments[0];
    if (ps === "resolve") {
      if (!arg) e.replace(n.getStart(sf), n.end, "undefined");
      else {
        const x = skipOuter(arg);
        const bare = x === arg && (ts.isIdentifier(x) || ts.isLiteralExpression(x) || ts.isCallExpression(x) || ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isArrayLiteralExpression(x) || ts.isObjectLiteralExpression(x) || ts.isParenthesizedExpression(x) || x.kind === ts.SyntaxKind.NullKeyword || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword || x.kind === ts.SyntaxKind.ThisKeyword);
        e.replace(n.getStart(sf), arg.getStart(sf), bare ? "" : "(");
        e.replace(arg.end, n.end, bare ? "" : ")");
      }
      count("Promise.resolve(x) → x");
      return;
    }
    const anchor = this.rejectAnchor(n)!;
    const thrown = arg ? null : "undefined";
    const isBody = !ts.isStatement(anchor);
    if (thrown) e.replace(anchor.getStart(sf), isBody ? anchor.end : n.end, `${isBody ? "{ " : ""}throw ${thrown}${isBody ? "; }" : ""}`);
    else {
      e.replace(anchor.getStart(sf), arg!.getStart(sf), `${isBody ? "{ " : ""}throw `);
      e.replace(arg!.end, isBody ? anchor.end : n.end, isBody ? "; }" : "");
    }
    count("Promise.reject(e) → throw e");
  }

  /**
   * `x.then(f)` → `f(x)`; `x.catch(f)` → `try { x } catch (error) { f(error) }`; `x.finally(f)` → `try { x } finally { f() }`
   * (a statement when the call is one, else an arrow called in place). `x` and `f` keep their own rewrites. A callback
   * without parameters is called without the value (`(x, f())`), as tsc requires; the caught error is `any`, as
   * Convex's `.catch` reason was.
   */
  private settleEdits(n: ts.CallExpression, e: Edits, count: (what: string) => void, check?: string): void {
    const sf = n.getSourceFile();
    const callee = skipOuter(n.expression) as ts.PropertyAccessExpression;
    const name = callee.name.text;
    const on: [number, number] = [callee.expression.getStart(sf), callee.expression.end];
    const R: Array<string | [number, number]> = check ? [`${check}(`, on, ")"] : [on];
    const h = n.arguments[0]!;
    const H: [number, number] = [h.getStart(sf), h.end];
    const cb = this.callbackOf(h);
    const takes = !cb || paramsOf(cb).length > 0;
    const call = (arg: Array<string | [number, number]>): Array<string | [number, number]> => (ts.isIdentifier(skipOuter(h)) ? [H, "(", ...arg, ")"] : ["(", H, ")(", ...arg, ")"]);
    if (name === "then") {
      e.rearrange(n.getStart(sf), n.end, takes ? call(R) : ["(", ...R, ", ", ...call([]), ")"]);
      count(".then(f) → f(x)");
      return;
    }
    const used = new Set(h.getText(sf).match(/[\w$]+/g) ?? []);
    let err = "error";
    for (let i = 2; used.has(err); i++) err = `error${i}`;
    let up: ts.Node = n;
    while (ts.isParenthesizedExpression(up.parent) || ts.isAwaitExpression(up.parent)) up = up.parent;
    const stmt = ts.isExpressionStatement(up.parent) ? up.parent : undefined;
    const handler = name === "catch" && takes ? call([err]) : call([]);
    const open = name === "finally" ? "; } finally { " : takes ? `; } catch (${err}${CAUGHT_TYPE}) { ` : "; } catch { ";
    if (stmt) e.rearrange(stmt.getStart(sf), stmt.end, ["try { ", ...R, open, ...handler, "; }"]);
    else e.rearrange(n.getStart(sf), n.end, ["(() => { try { return ", ...R, name === "finally" ? open : `${open}return `, ...handler, "; } })()"]);
    count(`.${name}(f) → try/${name}`);
  }

  /** Report lines for the candidates that stay async, the synchronous copies, and the pure helpers made synchronous. */
  reportBlocked(): void {
    this.reportThen();
    for (const c of this.candidates.values()) {
      this.at = c.node;
      if (this.sync.has(c.node)) {
        const t = this.twins.get(c.node);
        if (t) {
          const st = c.mixed!.stmt;
          const sf = st.getSourceFile();
          const lines = sf.getLineAndCharacterOfPosition(st.end).line - sf.getLineAndCharacterOfPosition(st.getStart(sf)).line + 1;
          const sites = new Set(t.refs.map((r) => `${this.name(r.id.getSourceFile().fileName)}:${this.line(r.id)}`));
          this.find(c.mixed!.stmt, "review", "sync-twin", `${c.name} ${c.callbacks ? `runs a function it is given (\`${norm(c.mixed!.param, 60)}\`), synchronous in some calls and not in others` : `takes a ctx of queries/mutations ${c.mixed!.caller ? `(\`${norm(c.mixed!.param.type ?? c.mixed!.param, 60)}\`), and ${OTHERS} (${this.useWhat(c.node)})` : `and of actions (\`${norm(c.mixed!.param.type ?? c.mixed!.param, 60)}\`)`}`}: \`${t.name}\`, a synchronous copy for queries and mutations, was added after it (${lines} lines duplicated) and ${sites.size === 1 ? "the 1 call site in synchronous code uses it" : `the ${sites.size} call sites in synchronous code use it`} (${[...sites].slice(0, 4).join(", ")}${sites.size > 4 ? ", …" : ""}); ${c.callbacks ? "the other calls" : "actions"} keep \`${c.name}\`. Keep the two in step, or merge them by hand`);
        } else if ((c.pure || this.givenQueries.isGiven(c.node)) && this.converts(c) && !c.parent) {
          this.find(c.node, "info", "sync-helper", `${c.name} became synchronous (${!c.pure ? "every call gives it a query" : c.callbacks ? "every call hands it functions that are" : "its WebCrypto calls have synchronous forms, or it awaits only functions that do"}): every caller in the functions folder awaited it; a caller elsewhere that uses its result as a Promise (\`.then\`) must await it`);
        }
        continue;
      }
      if (this.hidden(c)) continue; // a pure helper that stays async: its callers name it
      const own = c.blockers.filter((b) => !b.why.startsWith("inside "));
      if (!own.length) continue; // reported through its parent
      if (own.every((b) => b.unseen) && this.followsParent(c)) continue;
      const reasons = own.map((b) => `${b.why} (line ${this.line(b.node)})`).join("; it ");
      const io = own.some((b) => b.io);
      const usesDb = this.usesDb(c.node);
      const before = this.findings.length;
      if (c.mixed) {
        this.find(c.mixed.param, "manual", "mixed-ctx", `${c.name} takes ${c.mixed.caller ? `a query/mutation ctx, and ${OTHERS} (${this.useWhat(c.node)})` : "both a query/mutation ctx and an ActionCtx"}: in Ember the first is synchronous and the second is not, and a synchronous copy for queries and mutations would still be async because it ${reasons}; split it (one sync helper for queries/mutations, the action calls it through ctx.runQuery/runMutation)`);
      } else if (c.role === "handler") {
        this.find(c.node, "manual", "async-handler", `${c.kind} ${c.name} stays async because it ${reasons}. Ember runs queries and mutations synchronously (PLAN D6): ${io ? "move the I/O to an action (ctx.scheduler.runAfter(0, ...) from the mutation, or an action that calls ctx.runMutation)" : "make what it awaits synchronous"}`);
      } else if (c.role === "nested") {
        this.find(c.node, "review", "async-callback", `${c.name} stays async because it ${reasons}`);
      } else if (io && usesDb) {
        this.find(c.node, "manual", "mixed-io", `${c.name} mixes database access and I/O (it ${reasons}): split it into a synchronous helper (database) and an action (I/O)`);
      } else {
        this.find(c.node, "manual", "async-helper", `${c.name} stays async because it ${reasons}`);
      }
      if (this.findings.length > before) this.findingOf.set(c, this.findings[this.findings.length - 1]!);
    }
    this.at = undefined;
  }

  /**
   * `.then()` in a function that stays async, on a call that gives its value now: a value has none, and the code around it
   * may swallow that. The call goes in a function that gives a Promise, as it did, and rejects when it throws
   * (`(async () => check(ctx))().then(...)`). `call`: where that is written, unless it is under a `yield`.
   */
  private thens(sf: ts.SourceFile): Array<{ n: ts.CallExpression; fn: FnNode | undefined; call?: ts.Expression }> {
    const out: ReturnType<Analysis["thens"]> = [];
    const visit = (n: ts.Node, fn: FnNode | undefined): void => {
      if (isFnNode(n)) fn = n;
      if (isSettle(n) && !(fn && this.sync.has(fn))) {
        const on = (skipOuter((n as ts.CallExpression).expression) as ts.PropertyAccessExpression).expression;
        if (this.isValueNow(on)) {
          // (`const p = check(ctx); p.then(...)`: what `p` is given.)
          const call = this.madeOf(on);
          const by = ts.findAncestor(call, isFnNode);
          const isHere = call.getSourceFile() === sf && !(by && this.sync.has(by)) && !hasYield(call);
          out.push({ n: n as ts.CallExpression, fn, ...(isHere ? { call } : {}) });
        }
      }
      ts.forEachChild(n, (x) => visit(x, fn));
    };
    visit(sf, undefined);
    return out;
  }
  private thenEdits(sf: ts.SourceFile, e: Edits, count: (what: string) => void): void {
    for (const call of new Set(this.thens(sf).map((x) => x.call))) {
      if (!call) continue;
      const range = [call.getStart(sf), call.end] as const;
      e.rearrange(...range, ["(async () => ", range, ")()"]);
      count("calls kept a Promise for `.then()`");
    }
  }
  private reportThen(): void {
    for (const sf of this.program.getSourceFiles())
      if (this.files.has(sf.fileName))
        for (const { n, fn, call } of this.thens(sf)) {
          if (call) continue;
          const { expression: on, name } = skipOuter(n.expression) as ts.PropertyAccessExpression;
          this.find(n, "manual", "then-on-value", `${fn ? this.nameOf(fn) : "the module"}: \`${norm(on, 60)}.${name.text}()\` on a call that is synchronous in Ember: it returns the value, not a Promise, so this throws. Use \`await\``);
        }
  }
  /** Why a `.then()` cannot be written without it, on what gives its value now: two arguments, a callback that waits. */
  thenStays(n: ts.CallExpression): { why: string } | undefined {
    if (this.classify((skipOuter(n.expression) as ts.PropertyAccessExpression).expression).k !== "sync") return undefined;
    const is = this.settleKlass(n, 0);
    return is && is.k !== "sync" && is.why ? { why: is.why } : undefined;
  }
  /** Whether what this names or calls gave a Promise, and gives the value once the functions in `sync` are synchronous. (`seen`: the functions that were asked: they may give back each other's.) */
  private isValueNow(e: ts.Expression, depth = 0, seen = new Set<FnNode>()): boolean {
    const x = skipOuter(e);
    if (ts.isIdentifier(x)) {
      const init = depth < 8 ? this.constInit(x) : undefined;
      return !!init && this.isValueNow(init, depth + 1, seen);
    }
    if (!ts.isCallExpression(x) || this.promiseStatic(x) || isSettle(x)) return false;
    if (this.isSyncCtxCall(x) || this.isQueryTerminal(x) || this.components.turnCtx(x)) {
      // (Not in a function that actions call too: there it is a Promise.)
      for (let p: ts.Node = x.parent; p; p = p.parent) if (isFnNode(p) && this.candidates.get(p)?.mixed) return false;
      return true;
    }
    const f = this.functionOf(x.expression);
    const c = f && this.candidates.get(f);
    if (!c || c.mixed || !this.converts(c)) return false;
    return isAsync(f) || (!seen.has(f) && !!seen.add(f) && this.returnsOf(f).some((r) => !!r && this.isValueNow(r, 0, seen)));
  }

  /** Whether a function around `c` stays async for a reason that is not in it: `c` could not change anyway. */
  private followsParent(c: Candidate): boolean {
    for (let p = c.parent; p; p = p.parent) {
      const { pos, end } = p.node;
      if (!this.sync.has(p.node) && p.blockers.some((b) => !b.via || b.via.node.getSourceFile() !== p!.node.getSourceFile() || b.via.node.pos < pos || b.via.node.end > end)) return true;
    }
    return false;
  }

  private usesDb(fn: FnNode): boolean {
    let hit = false;
    forEachDirect(fn, (n) => {
      if (!hit && ts.isCallExpression(n) && (this.isSyncCtxCall(n) || this.components.turnCtx(n))) hit = true;
    });
    return hit;
  }
}
/** An argument that is there: not `undefined`, by its name. */
export const isGiven = (e: ts.Expression | undefined): boolean => !!e && !(ts.isIdentifier(skipOuter(e)) && (skipOuter(e) as ts.Identifier).text === "undefined");
/** `undefined`, `null`: what a type says beside the one that is meant. */
export const isNone = (t: ts.TypeNode): boolean => t.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword);
