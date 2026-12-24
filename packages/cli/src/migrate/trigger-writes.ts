// What a mutation does with its `ctx`, followed from its handler into the functions of the app it is handed to
// (`ember migrate convex`).
//
// The writes that fired no trigger in Convex. There a trigger of convex-helpers runs for what is
// written through `triggers.wrapDB(ctx).db`; in Ember it runs for every write to its table. So: which of them write to a table
// with a trigger, or to one that is not known, through a `db` that is not wrapped.
//
// And the reads of what a builder kept for its triggers (states.ts). There only the functions built with it have
// `ctx.touched`, and code may ask (`ctx.touched?.add(id)`); in Ember every mutation has the state. A `ctx` that has them must
// be in sight wherever it goes (`strayUse`): code that asks it by another way than a read that is rewritten finds nothing now.
// There no type says that something is no `ctx`, and a name that may be one of several is all of them (`either`): each use is
// one of those listed, or the first that is not is the answer.

import { isBuiltin } from "node:module";
import ts from "typescript";
import { isFnNode, keyOf, norm, outerOf, paramsOf, skipOuter, usesArguments, writeOf, type Analysis, type FnNode } from "./analyze.ts";
import { CUSTOM_BUILDERS, type BuilderKind } from "./apis.ts";
import { addersOf, appStates, chainFns, isMadeWith, keepsOf, otherUses, runsWith, TRIGGER_CTX, triggerReads, writtenBy } from "./builders.ts";
import { componentRuns } from "./callers.ts";
import { Catches, endedBy, guardedBy, type Catch } from "./caught.ts";
import { classesOf } from "./classes.ts";
import { Loads } from "./loads.ts";
import { ctxPathOf, Packaged } from "./packaged.ts";
import { readsOfState, type BuilderStates } from "./states.ts";

/**
 * What a name holds: a `ctx` (`has`: what a copy of it declares; `keeps`: what the builders kept in it) or a `db`, wrapped or not, an object or a list with
 * such in it, or a function. `either`, only where every use counts: one of these, or (`open`) something that is not known. `lost`: something made
 * from a `ctx`, that is not known, so each use of it counts. (Nothing: not made from one.) `keys`: every key of an object.
 */
type Held = { is: "lost" } | { is: "either"; of: ReadonlyArray<Held>; open: boolean } | { is: "ctx"; fires: boolean; keeps?: ReadonlySet<string>; has?: Map<string, Held> } | { is: "db"; fires: boolean } | { is: "object"; has: Map<string, Held>; list?: "exact" | "loose"; keys?: ReadonlySet<string> } | { is: "fn"; fn: FnNode };
type Names = Map<ts.Symbol, Held>;
/** The arguments before the document of each write, when the table is named. */
const WRITES: Record<string, number> = { insert: 2, patch: 3, replace: 3, delete: 2 };
/** The calls followed for one mutation, and how deep: past them, it may write. */
const WALKS = 5000;
const DEEP = 60;
const EITHER = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken]);
const ASSIGNS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);

const keyText = (h: Held | undefined): string => {
  if (!h) return "";
  if (h.is === "lost") return "?!";
  if (h.is === "fn") return `f${h.fn.getSourceFile().fileName}:${h.fn.pos}`;
  if (h.is === "either") return `(${h.of.map(keyText).join("|")}${h.open ? "|?" : ""})`;
  const has = "has" in h && h.has ? `{${[...h.has].map(([k, x]) => `${k}:${keyText(x)}`).join()}}` : "";
  return h.is === "object" ? `${h.list ?? ""}${has}` : `${h.is}${h.fires}${"keeps" in h && h.keeps ? [...h.keeps].join("+") : ""}${has}`;
};
/** Whether a write through it, or through what it holds, fires no trigger. */
const isOpen = (h: Held | undefined): boolean => !!h && h.is !== "fn" && h.is !== "lost" && (h.is === "either" ? h.of.some(isOpen) : ("fires" in h && !h.fires) || ("has" in h && !!h.has && [...h.has.values()].some(isOpen)));
/** Whether one through it fires some. */
const isFiring = (h: Held | undefined): boolean => each(h).some((x) => ("fires" in x && x.fires) || ("has" in x && !!x.has && [...x.has.values()].some(isFiring)));
/** Each `ctx` in it. */
const ctxsIn = (h: Held | undefined): Array<Extract<Held, { is: "ctx" }>> => (!h || h.is === "fn" || h.is === "lost" ? [] : h.is === "either" ? h.of.flatMap(ctxsIn) : [...(h.is === "ctx" ? [h] : []), ...("has" in h && h.has ? [...h.has.values()].flatMap(ctxsIn) : [])]);
/** Whether there is something in it that is not known, and made from a `ctx`. */
const hasLost = (h: Held | undefined): boolean => !!h && (h.is === "lost" || (h.is === "either" ? h.of.some(hasLost) : h.is !== "fn" && "has" in h && !!h.has && [...h.has.values()].some(hasLost)));
/** Whether there is a `ctx` in it with what a builder kept. */
const hasKept = (h: Held | undefined): boolean => hasLost(h) || ctxsIn(h).some((c) => c.keeps?.size);
/** Each thing it may be. */
const each = (h: Held | undefined): ReadonlyArray<Exclude<Held, { is: "either" }>> => (!h ? [] : h.is === "either" ? h.of.flatMap(each) : [h]);
/** All that a value may be, as one. */
const eitherOf = (hs: ReadonlyArray<Held | undefined>): Held | undefined => {
  const of = new Map(hs.flatMap(each).map((h) => [keyText(h), h] as const));
  const open = hs.some((h) => !h || (h.is === "either" && h.open));
  return of.size === 0 ? undefined : of.size === 1 && !open ? [...of.values()][0] : { is: "either", of: [...of.values()], open };
};
/** Whether a function reads the object it is called on. */
const usesThis = (fn: ts.Node): boolean => {
  const visit = (n: ts.Node): boolean => n.kind === ts.SyntaxKind.ThisKeyword || (!(ts.isFunctionLike(n) && !ts.isArrowFunction(n)) && !ts.isClassLike(n) && !!ts.forEachChild(n, visit));
  return !ts.isArrowFunction(fn) && !!ts.forEachChild(fn, visit);
};
const isIn = (n: ts.Node, of: ts.Node): boolean => n.getSourceFile() === of.getSourceFile() && of.pos <= n.pos && n.end <= of.end;
const LOST: Held = { is: "lost" };
/** What a function that calls itself answers, before that is seen. */
const NOTHING: Held = { is: "either", of: [], open: false };
/** A function of the app, or what may have one, that is not known. */
const UNKNOWN: Held = { is: "either", of: [], open: true };
/** What `ctx` has of Convex's own to call. */
const OWN_CALLS = new Set(["runQuery", "runMutation", "runAction", "vectorSearch"]);
/** Of what a value may be: the one that fires none. */
const worstOf = (hs: ReadonlyArray<Held | undefined>): Held | undefined => hs.find(isOpen) ?? hs.find((h) => h);
/** The function that runs `n`. */
const runnerOf = (n: ts.Node): ts.Node | undefined => ts.findAncestor(n.parent, (p) => ts.isFunctionLike(p));

/** What is asked of the ways a `ctx` goes. `name`: the registered function it is of, `lend (loans.ts:12)`. */
interface Watch {
  /** The functions followed. `host`: a trigger, a builder's own function and what flushes a state. */
  from: ReadonlySet<BuilderKind | "host">;
  /** Only a `db` that this `Triggers` wraps fires one, and the triggers of the others are followed too. */
  by?: ts.VariableDeclaration;
  /** What is defined in these files fires none of its triggers. */
  notIn?: ReadonlySet<ts.SourceFile>;
  /** The file whose functions are followed next. */
  file?(sf: ts.SourceFile): void;
  /** A write through a `db` that fires no triggers. */
  write?(name: string, call: ts.CallExpression, method: string): void;
  /** A `ctx` or a `db` goes where it is not followed; `keeps`: what every `ctx` in it has of the builders. */
  lost?(name: string, keeps: ReadonlySet<string>, isRun: boolean, at?: ts.Node): void;
  /** A migration returns what is patched into a row of `table`. */
  patches?(name: string, table: string): void;
  /** `ctx.<key>`; `keeps`: what the builders of the function keep. `isRun`: it is not one that refuses every call. */
  read?(name: string, n: ts.PropertyAccessExpression, keeps: ReadonlySet<string>, isRun: boolean): void;
  /** A function that something else than the app calls, a handler, a trigger; `at`: the call that gives it. */
  start?(fn: FnNode, at: ts.Node): void;
  /** A function that is followed with a `ctx`, in the one named. */
  walks?(name: string, fn: FnNode): void;
  /** The kind of a function whose handler is followed. */
  kind?(name: string, kind: BuilderKind): void;
  /** One whose handler is not found: `handler: logged(async (ctx) => …)`, `mutation(def)`. */
  unread?(name: string, kind: BuilderKind, fires: boolean, isRun: boolean, call: ts.CallExpression): void;
  /** A builder is used for more than what is followed: what is defined with it is not known. */
  other?(name: string, kind: BuilderKind, fires: boolean): void;
  /** A write inside a `try` with a `catch`, or a promise with one. */
  caught?(name: string, call: ts.CallExpression, method: string): void;
  /** A write through a `db` that fires triggers. (No `method`: by a name that is worked out.) With it, `lost` is told of what fires them. */
  fired?(name: string, call: ts.CallExpression, method: string | undefined): void;
  /** Each mutation also runs the functions of its builders, in the file it is in. */
  chains?: boolean;
  /** The keys that `lost` is told of every use for that is not followed for sure, as for `of`. */
  every?: ReadonlySet<string>;
  /** Only of the `ctx` that `states` are kept in, before any plan is made; `use`: one that is none of `reads`, nor followed. `made`: every call of a builder made with it. */
  of?: { input: FnNode; states: BuilderStates; reads: ReadonlySet<ts.Node>; made: ReadonlySet<ts.Node>; use(n: ts.Node): void };
}

/** The functions that may write to one of `tables` with no trigger fired in Convex; `by`: with none of that `Triggers`, and the triggers of others too. */
export function unwrappedWrites(a: Analysis, tables: ReadonlySet<string>, by?: ts.VariableDeclaration): string[] {
  const out = new Set<string>();
  follow(a, {
    from: new Set(["mutation"]),
    ...(by ? { by } : {}),
    write: (name, call, method) => void (mayBeOf(a, call, method, tables) && out.add(name)),
    lost: (name) => void out.add(name),
    unread: (name, kind, fires, isRun, call) => {
      if (!isRun || fires) return;
      // (With `by`: one that fires no trigger at all was told of all the tables.)
      const isOther = !!by && kind === "mutation" && !!runsWith(a, call.expression).fires;
      const of = [...tables].map((t) => `\`${t}\``).join(", ");
      const text = isOther ? `. In Convex its writes did not fire the triggers of another \`Triggers\` than its own, and in Ember they do (${of})` : `. In Convex its writes fired no trigger, and in Ember they do (${of})`;
      if (by && !isOther ? !a.addToUnread(call, "") : !a.addToUnread(call, text)) out.add(name);
    },
    other: (name, _kind, fires) => void (fires || out.add(name)),
    // (What a migration returns is patched into the row.)
    patches: (name, table) => void (tables.has(table) && out.add(name)),
  });
  return [...out];
}

const none: ReadonlySet<string> = new Set();
/** Follows the `ctx` of each function of the app that `on` asks about. */
function follow(a: Analysis, watch: Watch): void {
  /** The one whose handler is followed. */
  let name = "";
  let isRun = true;
  /** Another handler than the one that is followed may run: `unread` says it of all that the function does with its `ctx`. */
  let isOther = false;
  const tellLost: NonNullable<Watch["lost"]> = (...x) => void (isOther || watch.lost?.(...x));
  /** Whether a `db` that a `Triggers` wraps fires the triggers that are asked about. */
  const firedBy = (d: ts.VariableDeclaration | boolean): boolean => !!d && (!watch.by || d === watch.by) && !(file && watch.notIn?.has(file));
  /** The file of the function that is followed. */
  let file: ts.SourceFile | undefined;
  const enter = (sf: ts.SourceFile | undefined): void => {
    file = sf;
    if (sf) watch.file?.(sf);
  };
  const runsIn = (builder: ts.Expression): { refuses: boolean; fires: boolean } => {
    const { refuses, fires } = runsWith(a, builder);
    return { refuses, fires: firedBy(fires) };
  };
  /** In a builder's own function: what it keeps, there from the object that has the rest of `ctx`. */
  let adds: ReadonlySet<string> | undefined;
  /** What each function followed returns, by what it is given. */
  let seen = new Map<string, Held | undefined>();
  let depth = 0;
  const active = new Set<string>();
  /** Of the functions that call themselves: what they were seen to answer, and how often that was asked. */
  const [again, assumed, rounds] = [new Set<string>(), new Map<string, Held | undefined>(), new Map<string, number>()];
  /** What is worth a word when it is out of sight: a `db` that fires no triggers, or for who asks about reads, any `ctx`. */
  const matters = (h: Held | undefined): boolean => (watch.fired ? isFiring(h) : watch.of ? hasKept(h) : watch.read ? ctxsIn(h).length > 0 || hasLost(h) : isOpen(h));
  /** What the `ctx` of the one that is followed has of the builders. */
  let kept = none;
  /** A use that is not followed, when all of them count: the `ctx` may come to a read there. */
  const use = watch.of ? watch.of.use : watch.every && ((_: ts.Node): void => tellLost(name, kept, isRun));
  /** Of what a value may be: the one that is asked about, or all. */
  const worst = use ? eitherOf : worstOf;
  /** Whether `key` of it is what a builder kept. */
  const asks = (h: Held | undefined, key: string): boolean => each(h).some((x) => x.is === "ctx" && !!x.keeps?.has(key));
  /** How many `try` with a `catch` are around what is read. */
  let tries = 0;
  /** What is being read: where a `ctx` that is lost is. */
  let reading: ts.Node | undefined;
  const lost = (...hs: ReadonlyArray<Held | undefined>): void => {
    if (watch.of) return void (reading && watch.of.use(reading));
    const all = hs.flatMap(ctxsIn).map((h) => h.keeps ?? none);
    tellLost(name, new Set([...(all[0] ?? kept)].filter((k) => all.every((x) => x.has(k)))), isRun, reading);
  };

  const lostAt = (n: ts.Node, h: Held): void => {
    const p = outerOf(n as ts.Expression).parent;
    reading = ts.isExpression(p) || ts.isForInStatement(p) || ts.isForOfStatement(p) ? p : n;
    lost(h);
  };
  const symbolOf = (n: ts.Node) => a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? n.parent : n);
  const bind = (at: ts.BindingName, h: Held | undefined, names: Names): void => {
    if (ts.isIdentifier(at)) {
      const s = h && a.symbolOf(at);
      if (s) names.set(s, (use && names.has(s) && eitherOf([names.get(s), h])) || h);
      return;
    }
    at.elements.forEach((x, i) => {
      if (ts.isOmittedExpression(x)) return;
      const key = ts.isArrayBindingPattern(at) ? String(i) : keyOf(x.propertyName ?? x.name);
      if (use && !x.dotDotDotToken && (key === undefined ? matters(h) : asks(h, key))) use(x);
      const rest = (y: Held | undefined): Held | undefined => (y?.is === "either" ? { ...y, of: y.of.map((z) => rest(z)!) } : y?.is === "object" && y.list ? { ...y, list: "loose" as const } : y);
      const own = x.dotDotDotToken ? rest(h) : key === undefined ? (matters(h) ? h : undefined) : member(h, key);
      const byDefault = x.initializer && (use || !own) ? held(x.initializer, names) : undefined;
      bind(x.name, use && x.initializer ? eitherOf([own, byDefault]) : (own ?? byDefault), names);
    });
  };
  const member = (h: Held | undefined, key: string): Held | undefined => {
    if (h?.is === "either") return eitherOf([...h.of.map((x) => member(x, key)), ...(h.open ? [undefined] : [])]);
    if (h?.is === "lost") return h;
    // (Of an object that is written out, one it does not have is what a prototype answers.)
    if (h?.is === "object") return h.list === "loose" && /^\d+$/.test(key) ? worst([...h.has.values()]) : (h.has.get(key) ?? (use && h.keys && !h.keys.has(key) && matters(h) ? LOST : undefined));
    if (h?.is !== "ctx") return undefined;
    return h.has?.get(key) ?? (key === "db" ? { is: "db", fires: h.fires } : key === "innerDb" ? { is: "db", fires: false } : undefined);
  };
  /** The key of `x["key"]`, `x[0]`. */
  const indexOf = (x: ts.ElementAccessExpression): string | undefined => {
    const i = skipOuter(x.argumentExpression);
    return ts.isStringLiteralLike(i) || ts.isNumericLiteral(i) ? i.text : undefined;
  };
  const held = (e: ts.Expression, names: Names): Held | undefined => {
    const x = skipOuter(e);
    if (isFnNode(x)) return { is: "fn", fn: x };
    if (ts.isIdentifier(x)) {
      const s = symbolOf(x);
      const f = s && names.get(s);
      const fn = f ? undefined : a.functionOf(x);
      // (One that something may write to is another by then.)
      if (fn && use) return eitherOf((a.callers.records.calledAt(x) ?? [undefined]).map((y) => y && { is: "fn", fn: y }));
      return f || (fn && { is: "fn", fn });
    }
    if (ts.isAwaitExpression(x)) return held(x.expression, names);
    if (ts.isPropertyAccessExpression(x)) return member(held(x.expression, names), x.name.text);
    if (ts.isElementAccessExpression(x)) {
      const key = indexOf(x);
      return key === undefined ? undefined : member(held(x.expression, names), key);
    }
    if (ts.isCallExpression(x)) return call(x, names);
    if (ts.isConditionalExpression(x)) return worst([held(x.whenTrue, names), held(x.whenFalse, names)]);
    if (ts.isBinaryExpression(x)) {
      if (EITHER.has(x.operatorToken.kind)) return worst([held(x.left, names), held(x.right, names)]);
      return ASSIGNS.has(x.operatorToken.kind) || x.operatorToken.kind === ts.SyntaxKind.CommaToken ? held(x.right, names) : undefined;
    }
    if (ts.isArrayLiteralExpression(x)) return listOf(x.elements, names);
    return ts.isObjectLiteralExpression(x) ? merged(x.properties.map((p) => [ts.isSpreadAssignment(p) ? undefined : (keyOf(p.name) ?? "?"), ts.isSpreadAssignment(p) ? valueOf(p.expression, names) : ts.isPropertyAssignment(p) ? valueOf(p.initializer, names) : ts.isShorthandPropertyAssignment(p) ? valueOf(p.name, names) : use && ts.isMethodDeclaration(p) ? { is: "fn", fn: p } : use && ts.isAccessor(p) ? (mentions(p, names) ? LOST : UNKNOWN) : undefined])) : undefined;
  };
  /** Whether a function reads the object it is of, or a name that a `ctx` is in. */
  const mentions = (fn: ts.Node, names: Names): boolean => {
    const visit = (n: ts.Node): boolean => (ts.isIdentifier(n) && matters(names.get(symbolOf(n)!))) || !!ts.forEachChild(n, visit);
    return usesThis(fn) || visit(fn);
  };
  /** What a member of an object is. */
  const valueOf = (e: ts.Expression, names: Names): Held | undefined => held(e, names) ?? (use && !packaged.isSafe(e) ? UNKNOWN : undefined);
  /** An object by its parts, in order (no key: a spread). `{ ...ctx, reader }` is a `ctx` too, with the `db` that comes last. */
  const merged = (parts: ReadonlyArray<readonly [string | undefined, Held | undefined]>): Held | undefined => {
    // (One of several objects: what each would make.)
    const at = parts.findIndex(([key, h]) => h?.is === "either" && h !== UNKNOWN && key === undefined);
    if (at >= 0) {
      const h = parts[at]![1] as Extract<Held, { is: "either" }>;
      return eitherOf([...h.of, ...(h.open ? [undefined] : [])].map((x) => merged(parts.map((p, i) => (i === at ? [p[0], x] : p)))));
    }
    let ctx: Extract<Held, { is: "ctx" }> | undefined;
    const has = new Map<string, Held>();
    let keys: Set<string> | undefined = new Set();
    for (const [key, h] of parts) {
      if (key !== undefined) {
        keys?.add(key);
        if (h) has.set(key, h);
        else if (key !== "db") has.delete(key);
        if (ctx && key === "db" && h?.is === "db") ctx = { ...ctx, fires: h.fires };
        continue;
      }
      if (h?.is === "lost") return h;
      if (h === UNKNOWN) has.set("?", h);
      if (h?.is === "object" && h.keys) for (const k of h.keys) keys?.add(k);
      else keys = undefined;
      if (h?.is === "ctx") (ctx = { is: "ctx", fires: h.fires, ...(h.keeps ? { keeps: h.keeps } : {}) }), has.delete("db");
      if (h && "has" in h && h.has) for (const [k, y] of h.has) has.set(k, y);
    }
    if (ctx && adds) ctx = { ...ctx, keeps: new Set([...(ctx.keeps ?? none), ...adds]) };
    return ctx ? { ...ctx, ...(has.size ? { has } : {}) } : has.size ? { is: "object", has, ...(keys && !keys.has("__proto__") ? { keys } : keys ? { keys: new Set<string>() } : {}) } : undefined;
  };
  const listOf = (xs: readonly ts.Expression[], names: Names): Held | undefined => {
    const { given, exact } = givenBy(xs, names);
    const has = new Map(given.flatMap((h, i): Array<[string, Held]> => (h ? [[String(i), h]] : [])));
    return has.size ? { is: "object", has, list: exact ? "exact" : "loose" } : undefined;
  };
  /** What each argument, or element, is; not `exact`: after a spread that is not seen whole, one may be at any place. */
  const givenBy = (xs: readonly ts.Expression[], names: Names): { given: Array<Held | undefined>; exact: boolean } => {
    const given: Array<Held | undefined> = [];
    let exact = true;
    for (const x of xs) {
      const h = held(ts.isSpreadElement(x) ? x.expression : x, names);
      if (!ts.isSpreadElement(x)) given.push(h);
      else {
        exact = false;
        for (const y of each(h)) if (y.is === "object") given.push(...y.has.values());
      }
    }
    return { given, exact };
  };

  /** Follows a call: what it returns, as far as that is seen. */
  const call = (n: ts.CallExpression, names: Names): Held | undefined => {
    if (a.isWrapDB(n) && use) return eitherOf(each(n.arguments[0] && held(n.arguments[0], names)).map((h) => (h.is === "ctx" ? { ...h, fires: firedBy(a.wrappedBy(n)) } : undefined)));
    if (use) return callOf(n, names, use);
    if (a.isWrapDB(n)) {
      const h = n.arguments[0] && held(n.arguments[0], names);
      return { is: "ctx", fires: firedBy(a.wrappedBy(n)), ...(h?.is === "ctx" && h.keeps ? { keeps: h.keeps } : {}), ...(h?.is === "ctx" && h.has ? { has: new Map([...h.has].filter(([k]) => k !== "db")) } : {}) };
    }
    const callee = skipOuter(n.expression);
    const on = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? held(callee.expression, names) : undefined;
    const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isElementAccessExpression(callee) ? indexOf(callee) : undefined;
    if (on?.is === "db") {
      // (By a name that is computed, it may be any.)
      if (tries && method !== undefined && Object.hasOwn(WRITES, method)) watch.caught?.(name, n, method);
      if (on.fires && (method === undefined || Object.hasOwn(WRITES, method))) watch.fired?.(name, n, method);
      if (!on.fires && method === undefined && matters(on)) lost(on);
      else if (!on.fires && method !== undefined && Object.hasOwn(WRITES, method)) watch.write?.(name, n, method);
      return undefined;
    }
    let { given, exact } = givenBy(n.arguments, names);
    const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
    if (!given.some((h) => h && h.is !== "fn")) return undefined;
    // `Object.assign({}, ctx, { reader })` is the object that the spread makes.
    const of = method !== undefined && ts.isPropertyAccessExpression(callee) && ["Object", "Reflect", "Promise"].includes(callee.expression.getText()) && !(d && a.inProject(d)) ? `${callee.expression.getText()}.${method}` : undefined;
    if (of === "Object.assign" && exact && !isKept(n.arguments[0])) return merged(given.map((h) => [undefined, h]));
    if (of === "Object.freeze" || of === "Promise.resolve") return given[0];
    let target = on === undefined || method === undefined ? undefined : member(on, method);
    if (!target && !on) target = held(callee, names);
    let own = target?.is === "fn" ? target.fn : a.functionOf(callee);
    // `lend.call(null, ctx)`
    if (!own && method === "call" && ts.isPropertyAccessExpression(callee)) {
      const f = held(callee.expression, names);
      own = f?.is === "fn" ? f.fn : a.functionOf(callee.expression);
      if (own) given = given.slice(1);
    }
    reading = n;
    const to = own ? [own] : a.callers.records.calledAt(callee);
    const open = given.some(matters);
    if (to?.every((fn) => runs(fn))) return worst(to.map((fn) => walk(runs(fn)!, given, exact, names)));
    // One of the app that is not told may write, and so may a function given to one that is not the app's. (A library knows
    // none of the app's tables.)
    if (open && (of !== undefined || (d ? a.inProject(d) : !isOutside(callee)) || ["call", "apply", "bind"].includes(method ?? "") || given.some((h) => h?.is === "fn"))) lost(...given);
    return undefined;
  };

  // ---------------------------------------------------------------------------------- what is asked of a `ctx` with what a builder kept

  /** A call that is given one, or is of a member of what holds one: every function it may run is followed, or it is a use. */
  const callOf = (n: ts.CallExpression, names: Names, use: (n: ts.Node) => void): Held | undefined => {
    const callee = skipOuter(n.expression);
    const by = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? callee : undefined;
    const method = by && (ts.isPropertyAccessExpression(by) ? by.name.text : indexOf(by));
    const on = by && held(by.expression, names);
    let { given, exact } = givenBy(n.arguments, names);
    const open = given.some(matters);
    if (!open && !matters(on)) return undefined;
    const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
    const of = by && ts.isIdentifier(by.expression) && !(d && a.inProject(d)) && !(a.declOf(by.expression) && a.inProject(a.declOf(by.expression)!)) ? `${by.expression.text}.${method}` : undefined;
    // `Object.assign({}, ctx, { reader })` is the object that the spread makes.
    if (of === "Object.assign" && exact && !isKept(n.arguments[0])) {
      if (isOver(n.arguments.map((e, i) => [e, given[i]]))) use(n);
      return merged(given.map((h) => [undefined, h]));
    }
    if ((of === "Object.freeze" || of === "Promise.resolve") && exact && given.length === 1) return given[0];
    let fns = fnsOf(callee, names);
    if (!fns && method === "call" && by && exact) {
      fns = fnsOf(by.expression, names);
      // (It has the first one as its `this`.)
      if (fns && (matters(given[0]) || fns.some(usesThis))) use(n);
      given = given.slice(1);
    }
    if (fns?.every((fn) => runs(fn))) {
      if (matters(on) && fns.some(usesThis)) use(n);
      // (A generator gives what it answers by its `next()`.)
      if (given.some(matters) && fns.some((fn) => "asteriskToken" in fn && fn.asteriskToken)) return LOST;
      return given.some(matters) ? eitherOf(fns.map((fn) => walk(runs(fn)!, given, exact, names))) : undefined;
    }
    // (One that no builder added is Convex's.)
    const isAdded = each(on).some((x) => x.is !== "ctx" || (method !== undefined && !!(x.has?.get("?") ?? x.has?.get(method))));
    if (matters(on) && method !== undefined && !OWN_CALLS.has(method) && isAdded && someUsesThis()) use(n);
    if (open && !packaged.onlyTakes(n, (e) => {
      const h = held(e, names);
      return !matters(h) ? undefined : each(h).every((x) => x.is === "ctx" && ![...(x.has?.values() ?? [])].some((y) => y === UNKNOWN || each(y).some((z) => z.is !== "db"))) ? "ctx" : "inside";
    })) return use(n), LOST;
    return undefined;
  };
  const packaged = new Packaged(a, watch.every ?? new Set(watch.of?.states.states.map((s) => s.key)));
  type Added = { has: Map<string, Held>; open: boolean };
  let onKept: Added | undefined;
  /** What else than the states the builders put on a `ctx` that has them. */
  const added = (): Added => (onKept ??= addedBy(addersOf(a, watch.of!.input)));
  /** What the functions of some builders put on `ctx` that is a function, or may have one; `open`: and what is not known. */
  const addedBy = (fns: Iterable<FnNode>): Added => {
    const out: Added = { has: new Map(), open: false };
    const from = (e: ts.Expression, fn: FnNode, deep = 0): void => {
      const x = skipOuter(e);
      const to = (y: ts.Expression) => from(y, fn, deep + 1);
      const s = ts.isIdentifier(x) ? a.symbolOf(x) : undefined;
      // (The `ctx` it was given has what those under it put there.)
      if (s && paramsOf(fn).some((p) => ts.isIdentifier(p.name) && a.symbolOf(p.name) === s)) return;
      const init = ts.isIdentifier(x) && deep < 8 ? a.constInit(x) : undefined;
      if (init) to(init);
      else if (ts.isCallExpression(x) && a.isWrapDB(x)) to(x.arguments[0]!);
      else if (ts.isConditionalExpression(x)) to(x.whenTrue), to(x.whenFalse);
      else if (ts.isObjectLiteralExpression(x))
        for (const p of x.properties) {
          const key = keyOf(p.name);
          if (ts.isSpreadAssignment(p)) to(p.expression);
          else if (key === undefined) out.open = true;
          else if (own.has(key) || key === "db" || key === "innerDb") continue;
          else {
            const h: Held | undefined = ts.isMethodDeclaration(p) ? { is: "fn", fn: p } : ts.isAccessor(p) ? (usesThis(p) ? LOST : UNKNOWN) : valueOf(ts.isPropertyAssignment(p) ? p.initializer : p.name as ts.Identifier, new Map());
            if (h) out.has.set(key, out.has.has(key) ? UNKNOWN : h);
          }
        }
      else if (!packaged.isSafe(x)) out.open = true;
    };
    for (const fn of fns)
      for (const r of a.returnsOf(fn)) {
        const x = r && skipOuter(r);
        const o = x && ts.isIdentifier(x) ? skipOuter(a.constInit(x) ?? x) : x;
        if (!o) continue;
        const p = ts.isObjectLiteralExpression(o) ? o.properties.find((y) => keyOf(y.name) === "ctx") : undefined;
        // (`{ args, input }` answers `{ ctx, args }`, and `customCtx(fn)` what is put there.)
        if (p && (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))) from(ts.isPropertyAssignment(p) ? p.initializer : p.name, fn);
        else from(o, fn);
      }
    return out;
  };
  /** Every function a callee may be. */
  const fnsOf = (e: ts.Expression, names: Names): readonly FnNode[] | undefined => {
    const h = held(e, names);
    if (h) return each(h).every((x) => x.is === "fn") && !(h.is === "either" && h.open) ? each(h).flatMap((x) => (x.is === "fn" ? [x.fn] : [])) : undefined;
    const known = a.callers.records.calledAt(e);
    const m = known ? undefined : classesOf(a).methodAt(e);
    return known ?? (m && [m]);
  };
  let withThis: boolean | undefined;
  /** Whether a function of the app that is no method of a class reads the object it is called on. */
  const someUsesThis = (): boolean => {
    const visit = (n: ts.Node): boolean => ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ((ts.isMethodDeclaration(n) || ts.isAccessor(n)) && !ts.isClassLike(n.parent))) && usesThis(n)) || !!ts.forEachChild(n, visit);
    return (withThis ??= a.program.getSourceFiles().some((sf) => !sf.isDeclarationFile && !/\/(node_modules|_generated)\//.test(sf.fileName) && visit(sf)));
  };
  /** Whether what comes after the `ctx`, in an object made from it, may put another value in the place of one that is kept. */
  const isOver = (parts: ReadonlyArray<readonly [ts.Expression, Held | undefined]>): boolean => {
    const at = parts.findIndex(([, h]) => each(h).some((x) => x.is === "ctx" && x.keeps?.size));
    return at >= 0 && parts.slice(at + 1).some(([e, h]) => !each(h).some((x) => x.is === "ctx") && !lacks(e));
  };
  /** Whether an object is one that is written out, without a key that is kept. */
  const lacks = (e: ts.Expression, deep = 0): boolean => {
    const x = skipOuter(e);
    const to = (y: ts.Expression) => lacks(y, deep + 1);
    if (deep > 8) return false;
    if (ts.isObjectLiteralExpression(x))
      return x.properties.every((p) => {
        if (ts.isSpreadAssignment(p)) return to(p.expression);
        const key = keyOf(p.name);
        return key !== undefined && !own.has(key);
      });
    if (ts.isIdentifier(x)) {
      const init = a.constInit(x);
      return a.ctxPath(x)?.length === 1 || (init ? to(init) : x.text === "undefined");
    }
    if (ts.isAwaitExpression(x)) return to(x.expression);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isBinaryExpression(x) && EITHER.has(x.operatorToken.kind)) return (x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || to(x.left)) && to(x.right);
    if (ts.isCallExpression(x)) return a.isWrapDB(x) ? to(x.arguments[0]!) : !!a.callers.records.calledAt(x.expression)?.every((fn) => a.returnsOf(fn).every((r) => !r || to(r)));
    return x.kind === ts.SyntaxKind.NullKeyword || x.kind === ts.SyntaxKind.FalseKeyword;
  };
  /** The one with the body, of a function with overloads; undefined: a class that extends its own may have another. */
  const runs = (fn: FnNode): FnNode | undefined => {
    const all = fn.body ? [fn] : ((fn.name && a.symbolOf(fn.name)?.declarations) ?? []).filter((d): d is FnNode => isFnNode(d) && !!d.body);
    return all.length === 1 && !(ts.isMethodDeclaration(all[0]!) && ts.isClassLike(all[0]!.parent) && isExtended(all[0]!.parent)) ? all[0] : undefined;
  };
  /** `Object.assign(box, …)` writes to what has a name. */
  const isKept = (e: ts.Expression | undefined): boolean => !!e && !ts.isObjectLiteralExpression(skipOuter(e));
  /** Named by an import of a package: also when it is not installed here. */
  const isOutside = (e: ts.Expression, depth = 0): boolean => moduleOf(e, depth) !== undefined;
  const moduleOf = (e: ts.Expression, depth = 0): string | undefined => {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isCallExpression(x)) x = skipOuter(x.expression);
    const s = ts.isIdentifier(x) ? a.symbolOf(x)?.declarations?.[0] : undefined;
    const made = s && ts.isVariableDeclaration(s) && ts.isVariableDeclarationList(s.parent) && s.parent.flags & ts.NodeFlags.Const && s.initializer ? skipOuter(s.initializer) : undefined;
    // (`const mail = new Mailer(components.mailer)`)
    if (made && depth < 8 && (ts.isNewExpression(made) || ts.isCallExpression(made))) return moduleOf(made.expression, depth + 1);
    const from = s && ts.findAncestor(s, ts.isImportDeclaration);
    return from && ts.isStringLiteral(from.moduleSpecifier) && !from.moduleSpecifier.text.startsWith(".") ? from.moduleSpecifier.text : undefined;
  };
  let extended: Set<ts.Declaration> | undefined;
  const isExtended = (c: ts.ClassLikeDeclaration): boolean => {
    if (!extended) {
      extended = new Set();
      const visit = (n: ts.Node): void => {
        const base = ts.isClassLike(n) && n.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
        const d = base && a.declOf(ts.isPropertyAccessExpression(base) ? base.name : base);
        if (d) extended!.add(d);
        ts.forEachChild(n, visit);
      };
      a.eachFile(visit);
    }
    return extended.has(c);
  };

  /** Whether an expression that is `open` is put where this does not follow it: a field, a class, a list's method. */
  const isLost = (n: ts.Expression, h: Held, fn: FnNode): boolean => {
    const x = outerOf(n);
    const p = x.parent;
    if (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) {
      if (p.expression !== x) return false;
      const key = ts.isPropertyAccessExpression(p) ? p.name.text : indexOf(p);
      if (h.is === "db") {
        // (A write that is called was judged there.)
        const q = outerOf(p).parent;
        return (key === undefined || Object.hasOwn(WRITES, key)) && !(ts.isCallExpression(q) && skipOuter(q.expression) === p);
      }
      return key === undefined || (h.is === "object" && !!h.list && !/^(\d+|length)$/.test(key));
    }
    if (ts.isCallExpression(p) || ts.isExpressionStatement(p) || ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isArrayLiteralExpression(p) || ts.isShorthandPropertyAssignment(p)) return false;
    if (ts.isSpreadElement(p) || ts.isAwaitExpression(p) || ts.isVoidExpression(p) || ts.isTypeOfExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isTemplateSpan(p)) return false;
    if (ts.isPropertyAssignment(p)) return keyOf(p.name) === undefined;
    if (ts.isSpreadAssignment(p)) return h.is === "db";
    if (ts.isConditionalExpression(p) || ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) return false;
    if (ts.isBinaryExpression(p)) {
      if (!ASSIGNS.has(p.operatorToken.kind) || p.left === x) return false;
      // (A name of the module is read by other functions, that this may not follow.)
      const d = ts.isIdentifier(p.left) ? a.symbolOf(p.left)?.valueDeclaration : undefined;
      return !d || !runnerOf(d);
    }
    if (ts.isReturnStatement(p) || ts.isArrowFunction(p)) return (ts.isArrowFunction(p) ? p : runnerOf(p)) !== fn;
    if (ts.isNewExpression(p)) {
      const d = a.declOf(ts.isPropertyAccessExpression(p.expression) ? p.expression.name : p.expression);
      return d ? a.inProject(d) : !isOutside(p.expression);
    }
    return true;
  };

  /**
   * The uses of a `ctx` that has what a builder kept, or of what holds one: a member's name, another name, a spread, an
   * argument (`callOf` judged those). Every other one may ask it for a member that this does not see.
   */
  const isNamed = (n: ts.Expression, h: Held, fn: FnNode): boolean => {
    if (each(h).some((y) => y.is === "lost")) return false;
    const x = outerOf(n) as ts.Expression;
    const p = x.parent;
    const isList = each(h).some((y) => y.is === "object" && y.list);
    // (`Promise.resolve(ctx).then((c) => …)`)
    if (ts.isPropertyAccessExpression(p)) return p.expression === x && !(p.name.text in Object.prototype) && !(p.name.text in Promise.prototype) && !(isList && p.name.text !== "length");
    if (ts.isElementAccessExpression(p)) return p.expression === x && indexOf(p) !== undefined;
    if (ts.isCallExpression(p)) return p.expression !== x;
    if (ts.isSpreadElement(p)) return isList && (ts.isArrayLiteralExpression(p.parent) || ts.isCallExpression(p.parent));
    if (ts.isSpreadAssignment(p)) return ts.isObjectLiteralExpression(p.parent);
    if (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) return p.initializer === x;
    if (ts.isArrayLiteralExpression(p) || ts.isShorthandPropertyAssignment(p) || ts.isAwaitExpression(p) || ts.isExpressionStatement(p)) return true;
    if (ts.isPropertyAssignment(p)) return keyOf(p.name) !== undefined;
    if (ts.isConditionalExpression(p)) return p.condition !== x;
    if (ts.isBinaryExpression(p)) {
      if (EITHER.has(p.operatorToken.kind) || p.operatorToken.kind === ts.SyntaxKind.CommaToken) return true;
      const d = p.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(p.left) ? a.symbolOf(p.left)?.valueDeclaration : undefined;
      // (One of the function around this one is read there, where this is not known.)
      return !!d && isIn(d, fn);
    }
    return (ts.isReturnStatement(p) || ts.isArrowFunction(p)) && (ts.isArrowFunction(p) ? p : runnerOf(p)) === fn;
  };
  /** `ctx.touched`, `ctx["touched"]` that is no read, and an object made from `ctx` that may have another in its place. */
  const isAsked = (n: ts.Node, names: Names, reads: ReadonlySet<ts.Node>): boolean => {
    if (ts.isPropertyAccessExpression(n)) return own.has(n.name.text) && !reads.has(n) && asks(held(n.expression, names), n.name.text);
    if (ts.isElementAccessExpression(n)) return own.has(indexOf(n) ?? "") && asks(held(n.expression, names), indexOf(n)!);
    if (!ts.isObjectLiteralExpression(n)) return false;
    const parts = n.properties.map((p) => [p, ts.isSpreadAssignment(p) ? held(p.expression, names) : undefined] as const);
    const at = parts.findIndex(([, h]) => each(h).some((x) => x.is === "ctx" && x.keeps?.size));
    return at >= 0 && parts.slice(at + 1).some(([p, h]) => (ts.isSpreadAssignment(p) ? !each(h).some((x) => x.is === "ctx") && !lacks(p.expression) : own.has(keyOf(p.name) ?? "")));
  };

  const walk = (fn: FnNode, args: ReadonlyArray<Held | undefined>, exact: boolean, around: Names): Held | undefined => {
    // (One written in another function also reads the names of that one.)
    const key = `${fn.getSourceFile().fileName}:${fn.pos}|${exact}|${tries > 0}|${args.map(keyText).join()}|${runnerOf(fn) ? [...around.values()].map(keyText).join() : ""}`;
    // (One that is being followed: it answers what it was seen to, until that is all.)
    if (use && active.has(key) && args.some(matters)) return again.add(key), assumed.has(key) ? assumed.get(key) : NOTHING;
    if (seen.has(key) || !fn.body) return seen.get(key);
    watch.walks?.(name, fn);
    if (seen.size > WALKS || depth > DEEP) {
      if (args.some(matters)) lost(...args);
      return undefined;
    }
    seen.set(key, undefined);
    active.add(key);
    depth++;
    const from = reading;
    const names: Names = new Map(around);
    const every = exact ? undefined : worst(args);
    paramsOf(fn).forEach((p, i) => {
      const rest = p.dotDotDotToken ? args.slice(exact ? i : 0) : undefined;
      const h = rest ? (rest.some((y) => y) ? ({ is: "object", list: exact ? "exact" : "loose", has: new Map(rest.flatMap((y, j): Array<[string, Held]> => (y ? [[String(j), y]] : []))) } as const) : undefined) : exact ? args[i] : every;
      const byDefault = p.initializer && (use || !h) ? held(p.initializer, names) : undefined;
      bind(p.name, use && p.initializer && (!exact || i < args.length) ? eitherOf([h, byDefault]) : (h ?? byDefault), names);
    });
    // What each name may be, first: a function written above an assignment reads it too.
    const learn = (n: ts.Node): void => {
      if (ts.isTypeNode(n)) return;
      if (ts.isVariableDeclaration(n) && n.initializer) bind(n.name, held(n.initializer, names), names);
      if (n !== fn && ts.isFunctionLike(n)) for (const p of n.parameters) if (p.initializer) bind(p.name, held(p.initializer, names), names);
      if (ts.isBinaryExpression(n) && ASSIGNS.has(n.operatorToken.kind) && ts.isIdentifier(n.left)) {
        const s = a.symbolOf(n.left);
        const h = worst([s && names.get(s), held(n.right, names)]);
        if (s && h) names.set(s, h);
      }
      ts.forEachChild(n, learn);
    };
    learn(fn.body);
    learn(fn.body);
    // (`c = b; b = a; a = ctx;`)
    const known = () => [...names.values()].map(keyText).join();
    for (let i = 0, before = ""; use && before !== (before = known()); i++) {
      if (i > 8) {
        use(fn);
        break;
      }
      learn(fn.body);
    }
    const results: Array<Held | undefined> = ts.isBlock(fn.body) ? [] : [held(fn.body, names)];
    const visit = (n: ts.Node): void => {
      if ((ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) || watch.of?.states.gone.has(n)) return;
      if (ts.isReturnStatement(n) && n.expression && runnerOf(n) === fn) results.push(held(n.expression, names));
      if (ts.isCallExpression(n)) call(n, names);
      if (watch.read && ts.isPropertyAccessExpression(n)) {
        const h = held(n.expression, names);
        for (const x of each(h)) if (x.is === "ctx") watch.read(name, n, x.keeps ?? none, isRun);
      }
      if (watch.of && isAsked(n, names, watch.of.reads)) watch.of.use(n);
      // `ctx.put = put`
      if (use && ts.isBinaryExpression(n) && ASSIGNS.has(n.operatorToken.kind)) {
        const to = skipOuter(n.left);
        if ((ts.isPropertyAccessExpression(to) || ts.isElementAccessExpression(to)) && matters(held(to.expression, names)) && !packaged.isSafe(n.right)) use(n);
      }
      if (isRead(n)) {
        const h = held(n, names);
        if (h && matters(h) && (isLost(n, h, fn) || (use && !isNamed(n, h, fn)))) lostAt(n, h);
      } else if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n) || ts.isCallExpression(n) || ts.isConditionalExpression(n) || ts.isAwaitExpression(n) || (ts.isBinaryExpression(n) && (EITHER.has(n.operatorToken.kind) || (use && (ASSIGNS.has(n.operatorToken.kind) || n.operatorToken.kind === ts.SyntaxKind.CommaToken))))) {
        const h = held(n, names);
        if (h && matters(h) && (isLost(n, h, fn) || (use && !isNamed(n, h, fn)))) lostAt(n, h);
      }
      const guarded = guardedBy(n);
      if (!guarded.length) return void ts.forEachChild(n, visit);
      ts.forEachChild(n, (x) => {
        tries += guarded.includes(x) ? 1 : 0;
        visit(x);
        tries -= guarded.includes(x) ? 1 : 0;
      });
    };
    if (usesArguments(fn) && args.some(matters)) lost(...args);
    for (const p of paramsOf(fn)) if (p.initializer) visit(p.initializer);
    visit(fn.body);
    depth--;
    active.delete(key);
    reading = from;
    const result = worst(results);
    if (again.delete(key) && keyText(result) !== keyText(assumed.get(key))) {
      const round = (rounds.get(key) ?? 0) + 1;
      if (round < 4) {
        rounds.set(key, round);
        assumed.set(key, result);
        for (const k of [...seen.keys()].slice([...seen.keys()].indexOf(key))) seen.delete(k);
        return walk(fn, args, exact, around);
      }
      // (`(c, n) => n ? { c: wrap(c, n - 1) } : c`)
      use?.(fn);
      seen.set(key, LOST);
      return LOST;
    }
    seen.set(key, result);
    return result;
  };
  const nameAt = (at: ts.Node) => `\`${a.nameOf(at)}\` (${a.where(at)})`;
  const start = (fn: FnNode, at: ts.Node, fires: boolean, keeps = none, i = 0, given = (ctx: Held): Held => ctx, puts: Added | undefined = watch.of && keeps.size ? added() : undefined, which?: readonly boolean[], by?: string): Held | undefined => {
    name = by ?? nameAt(at);
    seen = new Map();
    tries = 0;
    reading = fn;
    kept = keeps;
    // (What a package is given, the app may call too.)
    if (!by) watch.start?.(fn, at);
    // (A `ctx` that has something not known is one that a package may not have.)
    const has = puts && new Map([...puts.has, ...(puts.open ? [["?", UNKNOWN] as const] : [])]);
    const ctx = given({ is: "ctx", fires, keeps, ...(has?.size ? { has } : {}) });
    // (`onComplete: ({ ctx }) => …`)
    if (which) return walk(fn, which.map((is) => (is ? { is: "ctx", fires, keeps, has: new Map([["ctx", ctx]]) } : undefined)), true, new Map());
    return walk(fn, [...new Array<undefined>(i), ctx], true, new Map());
  };

  /** `onSuccess: ({ ctx }) => …` */
  const runHooks = (fn: FnNode, at: ts.Node, keeps: ReadonlySet<string>, fires = false): void => {
    for (const hook of a.hooksOf(fn)) start(hook, at, fires, keeps, 0, (ctx) => ({ is: "object", has: new Map([["ctx", ctx]]) }));
  };

  const followed = new Set<FnNode>();
  /** The definitions whose handler is followed. */
  const begun = new Set<ts.Node>();
  /** What the `ctx` of the functions built with it has. */
  const own = new Set(watch.of?.states.states.map((s) => s.key));
  // (What this follows is not what decides who calls a function.)
  const before = a.followed;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const kind = a.builderKind(n.expression);
      const h = kind && watch.from.has(kind) ? a.handlerOf(n) : undefined;
      if (watch.chains && kind === "mutation" && !a.builderKind(n) && !runsIn(n.expression).refuses)
        for (const { fn, base } of chainFns(a, n.expression)) {
          const { fires } = runsIn(base);
          start(fn, n, fires);
          runHooks(fn, n, none, fires);
        }
      if (watch.of) {
        if (watch.of.made.has(n)) kind === "mutation" && !a.builderKind(n) && h && a.isFixed(n, h) ? (begun.add(n), start(h, n, true, own)) : watch.of.use(n);
      } else if (kind && watch.from.has(kind) && !h && !a.builderKind(n)) {
        const { refuses, fires } = kind === "mutation" ? runsIn(n.expression) : { refuses: false, fires: false };
        name = `\`${a.nameOf(n)}\` (${a.where(n)})`;
        watch.unread?.(name, kind, fires, !refuses, n);
      } else if (h) {
        const { refuses, fires } = kind === "mutation" ? runsIn(n.expression) : { refuses: false, fires: false };
        isRun = !refuses;
        // (`{ handler, ...base }`, `let handler`: another may run.)
        const isFixed = a.isFixed(n, h);
        isOther = !isFixed && !fires && !!watch.unread;
        if (isRun || watch.read) start(h, n, fires, watch.read && kind === "mutation" ? keepsOf(a, n.expression) : none, 0, undefined, watch.every && addedBy(chainFns(a, n.expression).map((x) => x.fn)));
        isRun = true;
        isOther = false;
        if (kind !== "mutation") watch.kind?.(name, kind!);
        if (!isFixed) watch.unread?.(`\`${a.nameOf(n)}\` (${a.where(n)})`, kind!, fires, !refuses, n);
      } else if (!kind && watch.from.has("mutation")) component(n), handed(n);
      const base = watch.from.has("host") && CUSTOM_BUILDERS.has(a.importOf(n.expression)?.name ?? "") ? n.arguments[0] : undefined;
      const fn = base && n.arguments[1] && a.middlewareOf(n.arguments[1]);
      if (fn && watch.of) {
        const under = isMadeWith(a, base, watch.of.input);
        adds = under || fn === watch.of.input ? own : undefined;
        const answer = adds && start(fn, n, false, under ? own : none);
        if (under) {
          if (hidesIn(answer, n.arguments[1]!) || !a.returnsOf(fn).every((r) => !r || leaves(r, n.arguments[1]!))) watch.of.use(fn);
          runHooks(fn, n, own);
        }
      } else if (fn) {
        adds = keepsOf(a, n);
        // (Its `ctx` is the one of the builder under it.)
        const { fires } = runsIn(base!);
        start(fn, n, fires, keepsOf(a, base));
        runHooks(fn, n, adds, fires);
      }
      adds = undefined;
    } else if (ts.isNewExpression(n) && !watch.of && watch.from.has("mutation")) handed(n);
    // `hooks.forEach(onHit)`: a call of it that is not seen.
    else if (ts.isIdentifier(n) && !watch.of && watch.from.has("mutation") && packaged.isValue(n) && runsWhat(n)) watch.lost?.(`a function given to \`${norm(outerOf(n), 60)}\` (${a.where(n)}) (it is used as a value: call it in place)`, none, true);
    ts.forEachChild(n, visit);
  };
  /** `customCtx(fn)`: what it answers is put on the `ctx`; that of `{ args, input }` has it as `ctx`. */
  const isCustomCtx = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
    return init ? isCustomCtx(init) : ts.isCallExpression(x) && a.importOf(x.expression)?.name === "customCtx";
  };
  /** Whether what a builder over this one answers has the `ctx` in a member: `customCtx((ctx) => ({ self: ctx }))`. */
  const hidesIn = (h: Held | undefined, mod: ts.Expression): boolean => {
    const inside = (y: Held | undefined) => each(y).some((x) => "has" in x && !!x.has && [...x.has.values()].some(hasKept));
    if (isCustomCtx(mod)) return inside(h);
    return each(h).some((x) => ("has" in x && x.has ? [...x.has] : []).some(([k, y]) => (k === "ctx" ? inside(y) || each(y).some((z) => z.is !== "ctx") : hasKept(y))));
  };
  /** Whether what it answers has no other value for a key that is kept. */
  const leaves = (r: ts.Expression, mod: ts.Expression): boolean => {
    if (isCustomCtx(mod)) return lacks(r);
    const x = skipOuter(r);
    const o = ts.isIdentifier(x) ? skipOuter(a.constInit(x) ?? x) : x;
    const p = ts.isObjectLiteralExpression(o) && !o.properties.some((y) => ts.isSpreadAssignment(y) || keyOf(y.name) === undefined) ? o.properties.find((y) => keyOf(y.name) === "ctx") : undefined;
    const ctx = p && (ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined);
    return !!ctx && lacks(ctx);
  };
  /** What `component` read, under the name of the function that is defined. */
  const read = new Set<ts.Node>();
  /** `migrations.define({ table: "books", migrateOne })`: a component runs it in a mutation of its own. */
  const component = (n: ts.CallExpression): void => {
    const find = (e: ts.Expression, i: number, path: readonly string[], o?: ts.ObjectLiteralExpression): void => {
      const x = skipOuter(e);
      if (ts.isObjectLiteralExpression(x)) {
        for (const p of x.properties) {
          const key = keyOf(p.name);
          const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
          if (key !== undefined && value) find(value, i, [...path, key], x);
          else if (key !== undefined && ts.isMethodDeclaration(p) && componentRuns(a, n, i, [...path, key], (y) => a.builderKind(y))) followed.add(p), start(p, n, false);
        }
        return;
      }
      const fn = a.functionOf(x);
      if (!componentRuns(a, n, i, path, (y) => a.builderKind(y))) return;
      read.add(x);
      // (A function that is not told may write: also what no declaration of the app says, as `own.one` of an `own: any`.)
      if (!fn) return void (packaged.isSafe(x) || watch.lost?.(nameAt(n), none, true));
      followed.add(fn);
      start(fn, n, false);
      // (What it returns is patched into the row.)
      const table = path[0] === "migrateOne" ? o?.properties.find((p) => keyOf(p.name) === "table") : undefined;
      const of = table && ts.isPropertyAssignment(table) ? skipOuter(table.initializer) : undefined;
      if (of && ts.isStringLiteralLike(of) && a.returnsOf(fn).some((r) => r)) watch.patches?.(name, of.text);
    };
    n.arguments.forEach((x, i) => void (ts.isSpreadElement(x) || find(x, i, [])));
  };
  /**
   * A package that may run a function in a mutation. (Convex's own, and convex-helpers, are known: `COMPONENT_CALLBACKS`, the builders. Node
   * has no `ctx` but one that it is given, and who gives it one is named for that: `bus.emit("lent", ctx)`.)
   */
  const runsWhat = (e: ts.Expression): boolean => {
    const from = moduleOf(e);
    return from !== undefined && !/^(convex|convex-helpers)(\/|$)/.test(from) && !isBuiltin(from);
  };
  /** Any package may run what it is given in a mutation of its own: `new Pool(components.pool, { onComplete: async (ctx, job) => … })`. */
  const handed = (n: ts.CallExpression | ts.NewExpression): void => {
    // (`define(mutation, { handler })` is named as a use of `mutation`, where its writes fire no trigger.)
    const isNamed = !!watch.other && otherUses(a).some((u) => u.kind === "mutation" && u.at.parent === n && !(u.builder && (({ refuses, fires }) => refuses || fires)(runsIn(u.builder))));
    if (runsWhat(n.expression) && !isNamed) for (const x of n.arguments ?? []) if (!a.builderKind(x)) given(x, n);
  };
  /** The functions of the app in it, each that may take a `ctx`. What is not seen whole, and is not safe (packaged.ts), may have one. */
  const given = (e: ts.Expression, at: ts.CallExpression | ts.NewExpression, depth = 0, told = new Set<ts.Node>()): void => {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    const to = (y: ts.Expression) => given(y, at, depth + 1, told);
    const by = `a function given to \`${ts.isNewExpression(at) ? "new " : ""}${norm(at.expression, 60)}\` (${a.where(at)})`;
    const mayHave = (n: ts.Node) => watch.lost?.(`${by} (\`${norm(n, 40)}\` may have one: write what it is given in place)`, none, true);
    const run = (fn: FnNode): void => {
      if (followed.has(fn)) return;
      followed.add(fn);
      const ps = paramsOf(fn).filter((p) => mayBeCtx(p));
      if (ps.length) start(fn, at, false, none, 0, (ctx) => ctx, undefined, paramsOf(fn).map((p) => ps.includes(p)), by);
    };
    /** What else is put in what a name has: `options = { … }`, `options.onComplete = …`. A use that may put something there is told. */
    const puts = (d: ts.Declaration): void => {
      // (What the same package made: its own calls are asked about one by one.)
      const isTheirs = moduleOf(x) === moduleOf(at.expression);
      if (a.references.exposed(d)) mayHave(d);
      for (const r of a.references.of(d)) {
        let left = outerOf(r);
        while ((ts.isPropertyAccessExpression(left.parent) || ts.isElementAccessExpression(left.parent)) && left.parent.expression === left) left = outerOf(left.parent);
        if (ts.isBinaryExpression(left.parent) && left.parent.left === left && ASSIGNS.has(left.parent.operatorToken.kind)) to(left.parent.right);
        else if (!(isTheirs && left !== outerOf(r)) && !packaged.isOnlyRead(r, (call) => runsWhat(call.expression))) mayHave(left.parent);
      }
    };
    const path = ctxPathOf(a, x);
    // (A `ctx`, or Convex's own of it: where that goes is followed from who has it.)
    if (read.has(x) || (path && (path.length === 1 || TRIGGER_CTX.has(path[1]!)))) return;
    if (depth > 8) return void mayHave(x);
    if (ts.isObjectLiteralExpression(x)) {
      for (const p of x.properties) {
        if (ts.isMethodDeclaration(p)) run(p);
        else if (ts.isAccessor(p)) mayHave(p);
        else to(ts.isPropertyAssignment(p) ? p.initializer : ts.isSpreadAssignment(p) ? p.expression : p.name);
      }
    } else if (ts.isArrayLiteralExpression(x)) x.elements.forEach(to);
    else if (ts.isConditionalExpression(x)) to(x.whenTrue), to(x.whenFalse);
    else {
      const fn = a.functionOf(x);
      const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
      if (fn) run(fn);
      if (d && ((ts.isVariableDeclaration(d) && ts.isIdentifier(d.name)) || ts.isFunctionDeclaration(d)) && a.files.has(d.getSourceFile().fileName)) {
        if (told.has(d)) return;
        told.add(d);
        if (!fn && ts.isVariableDeclaration(d) && d.initializer) to(d.initializer);
        puts(d);
      } else if (!fn && !packaged.isSafe(x) && moduleOf(x) !== moduleOf(at.expression)) mayHave(x);
    }
  };
  /** Whether what a package gives a parameter may be a `ctx`, or have one, by its type. */
  const mayBeCtx = (p: ts.ParameterDeclaration): boolean => {
    const t = a.checker.getTypeAtLocation(p);
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) return true;
    const isCtx = (u: ts.Type): boolean => (u.isUnionOrIntersection() ? u.types.some(isCtx) : ["db", "runMutation", "ctx"].some((k) => !!a.checker.getPropertyOfType(u, k)));
    return isCtx(t);
  };
  a.eachFile((sf) => (enter(sf), visit(sf)));
  enter(undefined);
  if (watch.of) {
    const { of } = watch;
    a.each(a.triggerRegistrations, (r) => r.call, (r) => void (r.fn && start(r.fn, r.call, true, own)));
    a.each(of.states.flushes, (f) => f.fn, (f) => start(f.fn, f.fn, true, f.fires ? own : none, f.at));
    // (One in a file that is not converted, or that no function is defined by.)
    for (const n of of.made) if (!begun.has(n)) of.use(n);
  }
  if (watch.by) {
    const { by } = watch;
    // (What goes through `innerDb` runs no trigger in Ember either: `nesting` in builders.ts.)
    const inner = (ctx: Held): Held => (ctx.is === "ctx" ? { ...ctx, has: new Map([["innerDb", { is: "db", fires: true }]]) } : ctx);
    a.each(a.triggerRegistrations, (r) => r.call, (r) => void (r.fn && !r.registry.declarations?.includes(by) && start(r.fn, r.call, false, none, 0, inner, undefined, undefined, `the trigger on \`${r.table}\` (${a.where(r.call)})`)));
  }
  if (watch.other)
    for (const u of otherUses(a)) {
      if (!watch.from.has(u.kind)) continue;
      enter(u.at.getSourceFile());
      const { refuses, fires } = u.builder && u.kind === "mutation" ? runsIn(u.builder) : { refuses: false, fires: false };
      // (A record, or another name: the functions are where it is called.)
      const p = u.at.parent;
      const isMade = ts.isCallExpression(p) && (p.expression === u.at || p.arguments.length > 1);
      if (!refuses) watch.other(`what is defined through \`${norm(ts.isVariableDeclaration(u.at.parent) || ts.isSourceFile(u.at.parent.parent) ? u.at : u.at.parent, 60)}\` (${a.where(u.at)}${isMade ? "" : ": look for what calls it"})`, u.kind, fires);
    }
  if (watch.from.has("host") && !watch.of) {
    const { states, flushes } = appStates(a);
    const every = new Set(states.map((s) => s.key));
    // (The write of a trigger only puts what it runs in line: an error of that comes out of the write of the mutation.)
    if (!watch.fired) a.each(a.triggerRegistrations, (r) => r.call, (r) => void (r.fn && start(r.fn, r.call, true, every)));
    if (flushes.length) a.each(flushes, (f) => f.fn, (f) => start(f.fn, f.fn, true, every, f.at));
  }
  a.followed = before;
}

/**
 * The first use of a `ctx` with what `input` keeps that is neither one of `reads`, nor another member's name, nor an argument of
 * functions that are followed: `k in ctx`, `Object.keys(ctx)`, `ctx[k]`, `const { touched } = ctx`, `TOOLS.get("note")(ctx)`, a definition
 * whose handler is not found, a read in a file that is not converted. There the value is asked of a `ctx` that does not have it any more.
 */
export function strayUse(a: Analysis, input: FnNode, states: BuilderStates, reads: ReadonlySet<ts.Node>, made: ReadonlySet<ts.Node>): ts.Node | undefined {
  let at: ts.Node | undefined;
  follow(a, { from: new Set(["mutation", "host"]), of: { input, states, reads, made, use: (n) => void (at ??= n) } });
  return at;
}

/** `calls`: the writes themselves. */
interface Caught {
  by: readonly string[];
  at: ts.Node | undefined;
  calls: ReadonlySet<ts.Node>;
}
const caughtIn = new WeakMap<Analysis, Caught>();
/** The functions with a write inside a `try` with a `catch` that may run a trigger that fills a state. */
export function caughtWrites(a: Analysis): Caught {
  const hit = caughtIn.get(a);
  if (hit) return hit;
  const keys = new Set(appStates(a).states.map((s) => s.key));
  const tables = new Set<string>();
  const all = a.triggerRegistrations.filter((r) => r.fn);
  // (Itself, or through the triggers its own writes run.)
  for (let before = -1; before !== tables.size; ) {
    before = tables.size;
    for (const r of all) if (triggerReads(a, r.fn!).some((k) => keys.has(k)) || [...writtenBy(a, r.fn!, 0)].some((t) => (t === undefined ? before > 0 : tables.has(t)))) tables.add(r.table);
  }
  const by = new Set<string>();
  const calls = new Set<ts.Node>();
  if (tables.size) follow(a, { from: new Set(["mutation", "host"]), caught: (name, call, method) => void (mayBeOf(a, call, method, tables) && (by.add(name), calls.add(call))) });
  const out = { by: [...by], at: [...calls][0], calls };
  caughtIn.set(a, out);
  return out;
}

/**
 * The items about a write to a table with a trigger, whose error is caught: when a trigger throws there, Convex keeps the row and what
 * the triggers wrote, and Ember undoes all of it (contracts.md, "Triggers"). A trigger can throw by any call, so each one counts.
 */
export function survivedTriggersItems(a: Analysis): void {
  const tables = new Set(a.triggerRegistrations.map((r) => r.table));
  if (!tables.size) return;
  // (What may have filled a state has an item that says it.)
  const { calls } = caughtWrites(a);
  const writes = new Map<ts.CallExpression, Set<string>>();
  const gone = new Map<ts.Node, Set<string>>();
  const begun = new Map<FnNode, Set<ts.Node>>();
  const walked = new Map<FnNode, Set<string>>();
  const put = <K>(to: Map<K, Set<string>>, key: K, name: string): void => void to.set(key, (to.get(key) ?? new Set()).add(name));
  follow(a, {
    from: new Set(["mutation", "host"]),
    start: (fn, at) => void begun.set(fn, (begun.get(fn) ?? new Set()).add(at)),
    walks: (name, fn) => put(walked, fn, name),
    fired: (name, call, method) => void (calls.has(call) || (method !== undefined && !mayBeOf(a, call, method, tables)) || put(writes, call, name)),
    lost: (name, _keeps, isRun, at) => void (isRun && at && put(gone, at, name)),
  });
  const catches = new Catches(a, begun);
  const guards = guardsOf(a);
  /** Those of `names` that come to the function that `at` is in; all, when it is not seen which: it has no `ctx`, as in `attempt(() => put(ctx))`. */
  const comingTo = (at: ts.Node, names: ReadonlySet<string>): string[] => {
    for (let fn = ts.findAncestor(at, isFnNode); fn; fn = ts.findAncestor(fn.parent, isFnNode)) {
      const own = [...names].filter((x) => walked.get(fn!)?.has(x));
      if (own.length || begun.has(fn)) return own;
    }
    return [...names];
  };
  /** (One that is not followed counts where something of the app catches errors, or when it is a package's.) */
  const counts = (c: Catch): boolean => c.sure || guards.length > 0 || isOfPackage(a, c.at);
  const of = [...tables].map((t) => `\`${t}\``).join(", ");
  const why = "When a trigger throws there, Convex keeps the row and what the triggers wrote, and Ember undoes that write with all that its triggers did. Let the error end the mutation, or check what the trigger refuses before the write and answer there. (A trigger that catches its own error keeps the row too, but then the `catch` of the mutation does not run, so what it answers may change)";
  for (const [call, names] of writes) {
    const all = catches.of(call).filter(counts);
    const at = all.find((c) => c.sure) ?? all[0];
    if (!at) continue;
    const by = new Set((all.some((c) => !c.sure) ? [...names] : all.flatMap((c) => comingTo(c.at, names))));
    if (!by.size) continue;
    const where = at.sure ? `where its error is caught (${a.where(at.at)}) and the mutation goes on` : `and its error goes where it is not followed (${a.where(at.at)}), so it may be caught and the mutation go on`;
    a.find(call, "manual", "trigger-builder", `\`${norm(call, 60)}\` writes to a table with a trigger (${of}) ${where}: ${list([...by])}. ${why}`);
  }
  // (It may write in a `try` there, or be written with in one here.)
  const isNear = (names: ReadonlySet<string>): ts.Node | undefined => guards.find((g) => comingTo(g, names).length);
  const may = [...gone].flatMap(([at, names]) => {
    const c = ts.isExpression(at) ? catches.of(at).find(counts) : undefined;
    const by = c?.at ?? isNear(names);
    return by ? [{ at, by, names }] : [];
  });
  if (may.length) a.find(may[0]!.at, "manual", "trigger-builder", `a \`ctx\` that fires triggers goes where it is not followed (${may.slice(0, 5).map((x) => a.where(x.at)).join(", ")}${may.length > 5 ? `, and ${may.length - 5} more` : ""}), so it may write to a table with a trigger (${of}) where the error is caught, as at ${a.where(may[0]!.by)}, and the mutation goes on: ${list([...new Set(may.flatMap((x) => [...x.names]))])}. ${why}`);
}
/** Each place in the app that catches an error for good, but in what is no part of a mutation: a query, an action, a trigger. */
function guardsOf(a: Analysis): ts.Node[] {
  const out: ts.Node[] = [];
  const triggers = new Set(a.triggerRegistrations.map((r) => r.fn));
  const visit = (n: ts.Node): void => {
    if (isFnNode(n) && (a.actionHandlers.has(n) || triggers.has(n))) return;
    if (ts.isCallExpression(n) && a.builderKind(n.expression) === "query" && !a.builderKind(n)) return;
    if (endedBy(a, n).length) out.push(n);
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit);
  return out;
}
/** Whether a value is given to a function that is not the app's: `limit(f)`, `new Job(f)`, `queue.add(f)`, where a package made `queue`. */
function isOfPackage(a: Analysis, at: ts.Node): boolean {
  const call = ts.findAncestor(at, (n) => ts.isCallExpression(n) || ts.isNewExpression(n)) as ts.CallExpression | ts.NewExpression | undefined;
  if (!call || !call.arguments?.some((x) => x.pos <= at.pos && at.end <= x.end) || a.functionOf(call.expression)) return false;
  let of = skipOuter(call.expression);
  if (a.importOf(of)) return true;
  for (let depth = 0; depth < 20; depth++) {
    if (ts.isPropertyAccessExpression(of) || ts.isCallExpression(of) || ts.isNewExpression(of) || ts.isAwaitExpression(of)) of = skipOuter(of.expression);
    else if (!ts.isIdentifier(of)) return false;
    else {
      const from = a.importOf(of);
      if (from && !from.module.startsWith(".")) return true;
      const made = a.constInit(of);
      if (!made) return false;
      of = skipOuter(made);
    }
  }
  return false;
}

const reached = new WeakMap<Analysis, Map<ts.Node, string>>();
/** Every `ctx.<name>` that a query or an action comes to, and one that does. */
export function readsOutside(a: Analysis): ReadonlyMap<ts.Node, string> {
  let out = reached.get(a);
  if (out) return out;
  const all = new Map<ts.Node, string>();
  reached.set(a, (out = all));
  follow(a, { from: new Set(["query", "action"]), read: (name, n) => void (all.has(n) || all.set(n, name)) });
  return out;
}

/**
 * The items about what a builder kept: for each, the functions that come to a read of it and are built without it, or may; and
 * those whose `catch` may be after a write that filled one.
 */
export function stateReadsItems(a: Analysis): void {
  const { states } = appStates(a);
  if (!states.length) return;
  const caught = caughtWrites(a);
  if (caught.at) a.find(caught.at, "manual", "txn-state", `a write that may fill ${states.map((s) => `\`${s.name}\``).join(" or ")} is inside a \`try\` with a \`catch\`: ${list(caught.by)}. When its trigger throws there, Convex undoes nothing of the value and goes on, and in Ember the write is undone, so the value may say what did not happen: the mutation fails with \`TxnStateRolledBack\`. Let the error through, or do that part in a \`ctx.runMutation\`, which has its own`);
  const by = new Map(states.map((s) => [s.key, new Set<string>()]));
  const told = new Set<ts.Node>();
  const starts = new Set<ts.Node>();
  const away = new Map(states.map((s) => [s.key, new Set<string>()]));
  const outside = new Set<string>();
  const unread: Array<{ name: string; call: ts.CallExpression; kind: BuilderKind }> = [];
  follow(a, {
    start: (fn) => void starts.add(fn),
    lost: (name, keeps, isRun) => {
      if (isRun) for (const [key, names] of away) if (!keeps.has(key)) names.add(`${name}, whose \`ctx\` goes where it is not followed`);
    },
    // (One of the builder's own has none that is not found: `strayUse`.)
    unread: (name, kind, _fires, isRun, call) => {
      if (isRun) unread.push({ name: `${name}, whose handler is not followed`, call, kind });
      if (kind !== "mutation") outside.add(name);
    },
    other: (name, kind) => {
      for (const names of away.values()) names.add(name);
      if (kind !== "mutation") outside.add(name);
    },
    kind: (name, kind) => void (kind !== "mutation" && outside.add(name)),
    from: new Set(["mutation", "query", "action", "host"]),
    every: new Set(states.map((s) => s.key)),
    read: (name, n, keeps, isRun) => {
      told.add(n);
      if (isRun && !keeps.has(n.name.text) && readsOfState(a, n.name.text).reads.includes(n)) by.get(n.name.text)?.add(name);
    },
  });
  for (const s of states) {
    const without = [...by.get(s.key)!];
    const { reads } = readsOfState(a, s.key);
    for (const r of reads) if (!told.has(r)) without.push(`what calls ${a.where(r)}, which is not seen`);
    const isShared = reads.some((r) => !ts.findAncestor(r, (n) => starts.has(n)));
    // (What has an item that its handler was not found is told there.)
    for (const u of isShared ? unread : []) if (!a.addToUnread(u.call, `. It is built without the builder that made \`ctx.${s.key}\`, and may come to a read of it: ${u.kind === "mutation" ? "it had none, and now it has one" : "it has no `ctx.txn`, so that read fails"}`)) away.get(s.key)!.add(u.name);
    // (One whose `ctx` goes out of sight may come to a read in a function that others call.)
    if (isShared) without.push(...[...away.get(s.key)!].filter((n) => !without.some((w) => n.startsWith(w))));
    if (!without.length) continue;
    a.find(reads.find((r) => !told.has(r)) ?? s.at, "manual", "txn-state", `\`ctx.${s.key}\` was there only in what is built with the builder that made it, and \`ctx.txn.get(${s.name})\` is there in every mutation. So where the code does without it (\`?.\`, \`if (ctx.${s.key})\`, a parameter that may be missing), it now has it, and ${s.flush ? "what it puts there is flushed" : "keeps what it puts there"}: ${list(without)}. ${without.some((w) => [...outside].some((n) => w.startsWith(n))) ? "A query or an action among them has no `ctx.txn`, and fails if it comes to one. " : ""}Decide what these do`);
  }
}
const list = (xs: readonly string[]) => `${xs.slice(0, 40).join(", ")}${xs.length > 40 ? `, and ${xs.length - 40} more` : ""}`;

/** A name that is read as a value (not one that is declared, a key, or a member's). */
function isRead(n: ts.Node): n is ts.Identifier {
  if (!ts.isIdentifier(n)) return false;
  const p = n.parent;
  if (ts.isPropertyAccessExpression(p)) return p.expression === n;
  if (ts.isBindingElement(p) || ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isParameter(p)) return p.initializer === n;
  return !ts.isFunctionLike(p) || (ts.isArrowFunction(p) && p.body === n);
}

/** Whether a write may be to one of `tables`: by the name written there, or by the type of the id. */
function mayBeOf(a: Analysis, call: ts.CallExpression, method: string, tables: ReadonlySet<string>): boolean {
  const first = call.arguments[0] && skipOuter(call.arguments[0]);
  if (!first) return true;
  if (method === "insert" || call.arguments.length === WRITES[method]) {
    if (ts.isStringLiteralLike(first)) return tables.has(first.text);
    const t = a.checker.getTypeAtLocation(first);
    const all = t.isUnion() ? t.types : [t];
    return !all.every((x) => x.isStringLiteral()) || all.some((x) => tables.has((x as ts.StringLiteralType).value));
  }
  const t = a.checker.getTypeAtLocation(first);
  return (t.isUnion() ? t.types : [t]).some((x) => {
    if (x.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) return false;
    const of = x.getProperty("__tableName");
    const named = of && a.checker.getTypeOfSymbolAtLocation(of, first);
    const all = !named ? [] : named.isUnion() ? named.types : [named];
    return !all.length || all.some((y) => !y.isStringLiteral() || tables.has(y.value));
  });
}

/** `const B = { m: mutation }`, `test ? query : internalQuery`: what is defined with a builder that is not followed is not converted, nor said to be. */
export function heldBuildersItems(a: Analysis): void {
  const told = new Set<ts.Node>();
  // `let build = customQuery(…)`, only called: each function it builds converts, or has an item of its own (`builtByAssigned`).
  const isOnlyCalled = (at: ts.Node, kind: BuilderKind): boolean => {
    const by = at.parent;
    if (a.builderKind(at as ts.Expression) !== kind) return false;
    const name = ts.isVariableDeclaration(by) ? by.name : ts.isBinaryExpression(by) && ts.isExpressionStatement(by.parent) ? skipOuter(by.left) : undefined;
    const d = name && ts.isIdentifier(name) ? a.declOf(name) : undefined;
    const uses = d && ts.isVariableDeclaration(d) ? a.constUses(d) : undefined;
    return !!uses?.every((r) => {
      const x = outerOf(r);
      const w = writeOf(x as ts.Expression);
      if (w) return w !== "other";
      const call = x.parent;
      return ts.isCallExpression(call) && call.expression === x && (a.builderKind(x as ts.Expression) === kind || (a.reassigned(d!) && !!a.handlerOf(call)));
    });
  };
  // A file that is not converted (a local component, one that the codemod failed on, another package) has an item of its own, which is
  // of the functions there too. What converted code takes from it is said here: `export const B = { m: query }`.
  const isElsewhere = (at: ts.Node): boolean => {
    if (a.inProject(at)) return false;
    if (ts.isExportDeclaration(at)) return false;
    if (ts.isCallExpression(at.parent) && at.parent.expression === at) return true;
    const isTaken = (d: ts.Node): boolean => {
      if (ts.isVariableDeclaration(d) && !ts.isIdentifier(d.name)) return d.name.elements.some((e) => ts.isBindingElement(e) && isTaken(e));
      const { references } = a.callers;
      const whole = references.exposed(d);
      return (!!whole && a.inProject(whole)) || references.of(d).some((r) => a.inProject(r));
    };
    const holder = ts.findAncestor(at, (n) => (ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isExportAssignment(n)) && !ts.findAncestor(n.parent, isFnNode));
    return !holder || !isTaken(holder);
  };
  for (const u of otherUses(a)) {
    // (`export * as server from "./_generated/server"` is a statement.)
    const by = ts.isSourceFile(u.at.parent) ? u.at : u.at.parent;
    // (What a package of Convex's own is given a builder for has its item: also in an object, `new Migrations(it, { internalMutation })`.)
    let given: ts.Node = by;
    while (ts.isPropertyAssignment(given) || ts.isShorthandPropertyAssignment(given) || ts.isObjectLiteralExpression(given) || ts.isAsExpression(given) || ts.isParenthesizedExpression(given)) given = given.parent;
    const module = ts.isCallExpression(given) || ts.isNewExpression(given) ? a.importOf(given.expression)?.module : undefined;
    if (u.kind === "action" || told.has(by) || /^(convex|convex-helpers|@convex-dev)(\/|$)/.test(module ?? "") || (u.builder && runsWith(a, u.builder).refuses) || isOnlyCalled(u.at, u.kind) || isElsewhere(u.at)) continue;
    told.add(by);
    const what = ts.isVariableDeclaration(by) || ts.isSourceFile(by.parent) ? u.at : by;
    a.find(u.at, "manual", "unread-handler", `\`${norm(what, 60)}\`: where ${u.isWhole ? "this module, which has function builders," : `this ${u.kind} builder`} goes was not followed, so what is defined with it was not converted. Ember runs queries and mutations synchronously (PLAN D6), so a handler that is still async fails on every call with "returned a Promise". Call the builder by its name where each function is defined, and run the codemod again`);
  }
}

/** The item about triggers, one for the app: what else fires them in Ember. */
export function triggersItem(a: Analysis): void {
  const all = a.triggerRegistrations;
  const at = all[0]?.registry.valueDeclaration ?? all[0]?.call;
  if (!at) return;
  const tables = new Map<string, Set<ts.Symbol>>();
  for (const r of all) tables.set(r.table, (tables.get(r.table) ?? new Set()).add(r.registry));
  const writes = unwrappedWrites(a, new Set(tables.keys()));
  const twice = [...tables].filter(([, by]) => by.size > 1).map(([t]) => `\`${t}\``);
  const parts = ["`triggers.wrapDB(ctx)` became `ctx`: Ember fires triggers on the writes of every mutation, also of those built without it, and not on a write that changes nothing (`ctx.db.patch(id, {})`). Check that no trigger is there to refuse one of these"];
  if (writes.length) parts.push(`${writes.length === 1 ? "This may write" : `These ${writes.length} may write`} to a table with a trigger (${[...tables.keys()].map((t) => `\`${t}\``).join(", ")}) without \`wrapDB\`. In Convex that ran no trigger, and in Ember it does: ${list(writes)}. Decide whether the trigger may run there`);
  // (Of a table that has them of two, `twice` says it.)
  const registries = new Set(all.map((r) => r.registry));
  const others = new Set<string>();
  const reached = new Set<string>();
  for (const s of registries.size > 1 ? registries : []) {
    const own = new Set([...tables].filter(([, by]) => by.size === 1 && by.has(s)).map(([t]) => t));
    const by = s.valueDeclaration;
    const found = own.size && by && ts.isVariableDeclaration(by) ? unwrappedWrites(a, own, by).filter((w) => !writes.includes(w)) : [];
    for (const w of found) others.add(w);
    if (found.length) for (const t of own) reached.add(`\`${t}\``);
  }
  if (others.size) parts.push(`${others.size === 1 ? "One may write" : `${others.size} may write`} to a table whose trigger is of another \`Triggers\` than the one that wraps their \`ctx.db\` (${[...reached].join(", ")}). In Convex that trigger did not run then, and in Ember it does: ${list([...others])}. Decide whether it may run there`);
  if (twice.length) parts.push(`${twice.join(", ")}: more than one \`Triggers\` has a trigger on it. In Convex a write runs those of the one it is wrapped with, and in Ember all of them`);
  a.find(at, writes.length || others.size || twice.length ? "manual" : "review", "trigger-builder", parts.join(". "));
}

/**
 * The item about the order of the triggers of a table that several files register: Convex runs them in the order that the function's
 * own file loads those, and Ember in one, that of ember/triggers.ts.
 */
export function triggersOrderItem(a: Analysis): void {
  const loads = new Loads(a);
  const all = loads.inOrder(new Set(a.triggerRegistrations.map((r) => r.call.getSourceFile())));
  const told = new Set<string>();
  for (const { registry, table } of a.triggerRegistrations) {
    const own = a.triggerRegistrations.filter((r) => r.registry === registry && r.table === table);
    const files = new Set(own.map((r) => r.call.getSourceFile()));
    if (files.size < 2 || told.has(`${table} ${a.where(registry.declarations![0]!)}`)) continue;
    told.add(`${table} ${a.where(registry.declarations![0]!)}`);
    const other: string[] = [];
    a.eachFile((sf) => {
      const has = (n: ts.Node): boolean => (ts.isCallExpression(n) && a.builderKind(n.expression) === "mutation" && !a.builderKind(n)) || !!ts.forEachChild(n, has);
      const own = loads.inOrder(files, sf);
      if (own.length > 1 && all.filter((x) => own.includes(x)).some((x, i) => x !== own[i]) && has(sf)) other.push(a.name(sf.fileName));
    });
    if (other.length) a.find(own[0]!.call, "manual", "trigger-builder", `the triggers on \`${table}\` are registered in ${files.size} files. In Convex they run in the order that the function's own file loads those, and in Ember in one order for all (ember/triggers.ts: ${all.filter((x) => files.has(x)).map((x) => a.name(x.fileName)).join(", ")}). It is another one for the functions of ${list(other)}. Check that the order makes no difference, or register them in one file`);
  }
}

/** What may write, by the file it is defined in; `call`, `method`: the write, when it was found. */
interface Writer {
  name: string;
  file: ts.SourceFile | undefined;
  call?: ts.CallExpression;
  method?: string;
  /** Its handler was not found, and it has an item for that. */
  unread?: boolean;
}
/** The writes that run no trigger of `by`, the ones of the functions in `notIn` too. */
function writersWithout(a: Analysis, by: ts.VariableDeclaration, notIn: ReadonlySet<ts.SourceFile>): Map<string, Writer> {
  const out = new Map<string, Writer>();
  let file: ts.SourceFile | undefined;
  const add = (name: string, call?: ts.CallExpression, method?: string, unread?: boolean): void => void out.set(`${name} ${call ? a.where(call) : ""} ${call?.pos} ${file?.fileName}`, { name, file, ...(call ? { call } : {}), ...(method ? { method } : {}), ...(unread ? { unread } : {}) });
  follow(a, {
    from: new Set(["mutation"]),
    chains: true,
    by,
    notIn,
    file: (sf) => void (file = sf),
    write: add,
    lost: (name) => add(name),
    unread: (name, _kind, fires, isRun, call) => void (isRun && !fires && add(name, call, undefined, true)),
    other: (name, _kind, fires) => void (fires || add(name)),
  });
  return out;
}

/**
 * The items about triggers that Convex did not always load. There one runs when the file that registers it was loaded with the function
 * that writes, and in Ember for every write. (Registered in the file of the `Triggers`, it is there wherever that wraps.)
 */
export function unloadedTriggersItems(a: Analysis): void {
  const loads = new Loads(a);
  for (const s of new Set(a.triggerRegistrations.map((r) => r.registry))) {
    const by = s.valueDeclaration;
    if (!by || !ts.isVariableDeclaration(by)) continue;
    const own = a.triggerRegistrations.filter((r) => r.registry === s);
    const away = new Map<ts.SourceFile, Set<ts.SourceFile>>();
    for (const at of new Set(own.map((r) => r.call.getSourceFile()))) {
      const without = new Set<ts.SourceFile>();
      a.eachFile((sf) => void (loads.with(sf).has(at) || without.add(sf)));
      if (at !== by.getSourceFile()) away.set(at, without);
    }
    if (!away.size) continue;
    const before = writersWithout(a, by, new Set());
    const writers = [...writersWithout(a, by, new Set([...away.values()].flatMap((x) => [...x])))].filter(([key]) => !before.has(key)).map(([, w]) => w);
    for (const [at, without] of away) {
      const regs = own.filter((r) => r.call.getSourceFile() === at);
      const on = new Set(regs.map((r) => r.table));
      // (A write may run one through another's: that of `loans` writes to `events`.)
      const tables = new Set(on);
      for (let n = -1; n !== tables.size; ) {
        n = tables.size;
        for (const r of own) if (r.call.getSourceFile() !== at && r.fn && [...writtenBy(a, r.fn, 0)].some((t) => t === undefined || tables.has(t))) tables.add(r.table);
      }
      const names = new Set<string>();
      const what = `${regs.length > 1 ? "triggers" : "the trigger"} on ${[...on].map((t) => `\`${t}\``).join(", ")}`;
      for (const w of writers) {
        if (!w.file || !without.has(w.file) || (w.call && w.method && !mayBeOf(a, w.call, w.method, tables))) continue;
        if (!w.unread || !a.addToUnread(w.call!, `. Its file does not load \`${a.where(regs[0]!.call)}\`, so in Convex it ran without ${what} registered there, and in Ember it runs with it`)) names.add(w.name);
      }
      if (names.size) a.find(regs[0]!.call, "manual", "trigger-builder", `this file registers ${what}. In Convex a trigger runs only for a function whose own file loads the one that registers it, by its imports, and in Ember for every write to its table. ${names.size === 1 ? "This may write there from a file that" : `These ${names.size} may write there from files that`} did not load it for sure (an \`import()\` may not run, and one that is only of types is left out): ${list([...names])}. Decide whether ${regs.length > 1 ? "the triggers" : "the trigger"} may run there`);
    }
  }
}
