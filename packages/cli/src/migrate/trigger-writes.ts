// What a mutation does with its `ctx`, followed from its handler into the functions of the app it is handed to
// (`ember migrate convex`).
//
// The writes that fired no trigger in Convex. There a trigger of convex-helpers runs for what is
// written through `triggers.wrapDB(ctx).db`; in Ember it runs for every write to its table. So: which of them write to a table
// with a trigger, or to one that is not known, through a `db` that is not wrapped.
//
// And the reads of what a builder kept for its triggers (states.ts). There only the functions built with it have
// `ctx.touched`, and code may ask (`ctx.touched?.add(id)`); in Ember every mutation has the state. A `ctx` that has them must
// be in sight wherever it goes (`strayUse`): code that asks it by another way than a member's name finds nothing now.

import ts from "typescript";
import { isFnNode, keyOf, outerOf, paramsOf, skipOuter, usesArguments, type Analysis, type FnNode } from "./analyze.ts";
import { CUSTOM_BUILDERS, type BuilderKind } from "./apis.ts";
import { appStates, isMadeWith, keepsOf, runsWith, triggerReads, writtenBy } from "./builders.ts";
import { componentRuns } from "./callers.ts";
import { readsOfState, type BuilderStates } from "./states.ts";

/** What a name holds: a `ctx` (`has`: what a copy of it declares; `keeps`: what the builders kept in it) or a `db`, wrapped or not, an object or a list with such in it, or a function. */
type Held = { is: "ctx"; fires: boolean; keeps?: ReadonlySet<string>; has?: Map<string, Held> } | { is: "db"; fires: boolean } | { is: "object"; has: Map<string, Held>; list?: "exact" | "loose" } | { is: "fn"; fn: FnNode };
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
  if (h.is === "fn") return `f${h.fn.getSourceFile().fileName}:${h.fn.pos}`;
  const has = "has" in h && h.has ? `{${[...h.has].map(([k, x]) => `${k}:${keyText(x)}`).join()}}` : "";
  return h.is === "object" ? `${h.list ?? ""}${has}` : `${h.is}${h.fires}${"keeps" in h && h.keeps ? [...h.keeps].join("+") : ""}${has}`;
};
/** Whether a write through it, or through what it holds, fires no trigger. */
const isOpen = (h: Held | undefined): boolean => !!h && h.is !== "fn" && (("fires" in h && !h.fires) || ("has" in h && !!h.has && [...h.has.values()].some(isOpen)));
/** Each `ctx` in it. */
const ctxsIn = (h: Held | undefined): Array<Extract<Held, { is: "ctx" }>> => (!h || h.is === "fn" ? [] : [...(h.is === "ctx" ? [h] : []), ...("has" in h && h.has ? [...h.has.values()].flatMap(ctxsIn) : [])]);
/** Whether there is a `ctx` in it with what a builder kept. */
const hasKept = (h: Held | undefined): boolean => ctxsIn(h).some((c) => c.keeps?.size);
/** Of what a value may be: the one that fires none. */
const worstOf = (hs: ReadonlyArray<Held | undefined>): Held | undefined => hs.find(isOpen) ?? hs.find((h) => h);
/** The function that runs `n`. */
const runnerOf = (n: ts.Node): ts.Node | undefined => ts.findAncestor(n.parent, (p) => ts.isFunctionLike(p));

/** What is asked of the ways a `ctx` goes. `name`: the registered function it is of, `lend (loans.ts:12)`. */
interface Watch {
  /** The functions followed. `host`: a trigger, a builder's own function and what flushes a state. */
  from: ReadonlySet<BuilderKind | "host">;
  /** A write through a `db` that fires no triggers. */
  write?(name: string, call: ts.CallExpression, method: string): void;
  /** A `ctx` or a `db` goes where it is not followed; `keeps`: what every `ctx` in it has of the builders. */
  lost?(name: string, keeps: ReadonlySet<string>, isRun: boolean): void;
  /** A migration returns what is patched into a row of `table`. */
  patches?(name: string, table: string): void;
  /** `ctx.<key>`; `keeps`: what the builders of the function keep. `isRun`: it is not one that refuses every call. */
  read?(name: string, n: ts.PropertyAccessExpression, keeps: ReadonlySet<string>, isRun: boolean): void;
  /** A function that something else than the app calls: a handler, a trigger. */
  start?(fn: FnNode): void;
  /** The kind of a function whose handler is followed. */
  kind?(name: string, kind: BuilderKind): void;
  /** One whose handler is not found: `handler: logged(async (ctx) => …)`, `mutation(def)`. */
  unread?(name: string, kind: BuilderKind, fires: boolean, isRun: boolean, call: ts.CallExpression): void;
  /** A write inside a `try` with a `catch`, or a promise with one. */
  caught?(name: string, call: ts.CallExpression, method: string): void;
  /** Only of the `ctx` that `states` are kept in, before any plan is made; `use`: one that is not a member's name, nor followed. */
  of?: { input: FnNode; states: BuilderStates; use(n: ts.Node): void };
}

/** The functions that may write to one of `tables` with no trigger fired in Convex. */
export function unwrappedWrites(a: Analysis, tables: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  follow(a, {
    from: new Set(["mutation"]),
    write: (name, call, method) => void (mayBeOf(a, call, method, tables) && out.add(name)),
    lost: (name) => void out.add(name),
    unread: (name, _kind, fires, isRun, call) => {
      if (isRun && !fires && !a.addToUnread(call, `. In Convex its writes fired no trigger, and in Ember they do (${[...tables].map((t) => `\`${t}\``).join(", ")})`)) out.add(name);
    },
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
  /** In a builder's own function: what it keeps, there from the object that has the rest of `ctx`. */
  let adds: ReadonlySet<string> | undefined;
  /** What each function followed returns, by what it is given. */
  let seen = new Map<string, Held | undefined>();
  let depth = 0;
  /** What is worth a word when it is out of sight: a `db` that fires no triggers, or for who asks about reads, any `ctx`. */
  const matters = (h: Held | undefined): boolean => (watch.of ? hasKept(h) : watch.read ? ctxsIn(h).length > 0 : isOpen(h));
  /** Of what a value may be: the one that is asked about. */
  const worst = (hs: ReadonlyArray<Held | undefined>): Held | undefined => (watch.of && hs.find(hasKept)) || worstOf(hs);
  /** How many `try` with a `catch` are around what is read. */
  let tries = 0;
  /** What is being read: where a `ctx` that is lost is. */
  let reading: ts.Node | undefined;
  const lost = (...hs: ReadonlyArray<Held | undefined>): void => {
    if (watch.of) return void (reading && watch.of.use(reading));
    const all = hs.flatMap(ctxsIn).map((h) => h.keeps ?? none);
    watch.lost?.(name, new Set([...(all[0] ?? none)].filter((k) => all.every((x) => x.has(k)))), isRun);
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
      if (s) names.set(s, h);
      return;
    }
    at.elements.forEach((x, i) => {
      if (ts.isOmittedExpression(x)) return;
      const key = ts.isArrayBindingPattern(at) ? String(i) : keyOf(x.propertyName ?? x.name);
      if (key === undefined && !x.dotDotDotToken && watch.of && hasKept(h)) watch.of.use(x);
      const own = x.dotDotDotToken ? (h?.is === "object" && h.list ? { ...h, list: "loose" as const } : h) : key === undefined ? (matters(h) ? h : undefined) : member(h, key);
      bind(x.name, own ?? (x.initializer && held(x.initializer, names)), names);
    });
  };
  const member = (h: Held | undefined, key: string): Held | undefined => {
    if (h?.is === "object") return h.list === "loose" && /^\d+$/.test(key) ? worst([...h.has.values()]) : h.has.get(key);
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
    return ts.isObjectLiteralExpression(x) ? merged(x.properties.map((p) => [ts.isSpreadAssignment(p) ? undefined : (keyOf(p.name) ?? "?"), ts.isSpreadAssignment(p) ? held(p.expression, names) : ts.isPropertyAssignment(p) ? held(p.initializer, names) : ts.isShorthandPropertyAssignment(p) ? held(p.name, names) : undefined])) : undefined;
  };
  /** An object by its parts, in order (no key: a spread). `{ ...ctx, reader }` is a `ctx` too, with the `db` that comes last. */
  const merged = (parts: ReadonlyArray<readonly [string | undefined, Held | undefined]>): Held | undefined => {
    let ctx: Extract<Held, { is: "ctx" }> | undefined;
    const has = new Map<string, Held>();
    for (const [key, h] of parts) {
      if (key !== undefined) {
        if (h) has.set(key, h);
        else if (key !== "db") has.delete(key);
        if (ctx && key === "db" && h?.is === "db") ctx = { ...ctx, fires: h.fires };
        continue;
      }
      if (h?.is === "ctx") (ctx = { is: "ctx", fires: h.fires, ...(h.keeps ? { keeps: h.keeps } : {}) }), has.delete("db");
      if (h && "has" in h && h.has) for (const [k, y] of h.has) has.set(k, y);
    }
    if (ctx && adds) ctx = { ...ctx, keeps: new Set([...(ctx.keeps ?? none), ...adds]) };
    return ctx ? { ...ctx, ...(has.size ? { has } : {}) } : has.size ? { is: "object", has } : undefined;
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
        if (h?.is === "object") given.push(...h.has.values());
      }
    }
    return { given, exact };
  };

  /** Follows a call: what it returns, as far as that is seen. */
  const call = (n: ts.CallExpression, names: Names): Held | undefined => {
    if (a.isWrapDB(n)) {
      const h = n.arguments[0] && held(n.arguments[0], names);
      return { is: "ctx", fires: true, ...(h?.is === "ctx" && h.keeps ? { keeps: h.keeps } : {}), ...(h?.is === "ctx" && h.has ? { has: new Map([...h.has].filter(([k]) => k !== "db")) } : {}) };
    }
    const callee = skipOuter(n.expression);
    const on = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? held(callee.expression, names) : undefined;
    const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isElementAccessExpression(callee) ? indexOf(callee) : undefined;
    if (on?.is === "db") {
      // (By a name that is computed, it may be any.)
      if (tries && method !== undefined && Object.hasOwn(WRITES, method)) watch.caught?.(name, n, method);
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
    // (A package's function may give back what it is given: `const c = keep(ctx)`.)
    return watch.of && d && open && mayBeCtx(n) ? worst(given) : undefined;
  };
  /** By its type. */
  const mayBeCtx = (n: ts.CallExpression): boolean => {
    const t = a.checker.getAwaitedType(a.checker.getTypeAtLocation(n));
    return !t || !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) || !!t.getProperty("db");
  };
  /** The one with the body, of a function with overloads; undefined: a class that extends its own may have another. */
  const runs = (fn: FnNode): FnNode | undefined => {
    const all = fn.body ? [fn] : ((fn.name && a.symbolOf(fn.name)?.declarations) ?? []).filter((d): d is FnNode => isFnNode(d) && !!d.body);
    return all.length === 1 && !(ts.isMethodDeclaration(all[0]!) && ts.isClassLike(all[0]!.parent) && isExtended(all[0]!.parent)) ? all[0] : undefined;
  };
  /** `Object.assign(box, …)` writes to what has a name. */
  const isKept = (e: ts.Expression | undefined): boolean => !!e && !ts.isObjectLiteralExpression(skipOuter(e));
  /** Named by an import of a package: also when it is not installed here. */
  const isOutside = (e: ts.Expression, depth = 0): boolean => {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isCallExpression(x)) x = skipOuter(x.expression);
    const s = ts.isIdentifier(x) ? a.symbolOf(x)?.declarations?.[0] : undefined;
    const made = s && ts.isVariableDeclaration(s) && ts.isVariableDeclarationList(s.parent) && s.parent.flags & ts.NodeFlags.Const && s.initializer ? skipOuter(s.initializer) : undefined;
    // (`const mail = new Mailer(components.mailer)`)
    if (made && depth < 8 && (ts.isNewExpression(made) || ts.isCallExpression(made))) return isOutside(made.expression, depth + 1);
    const from = s && ts.findAncestor(s, ts.isImportDeclaration);
    return !!from && ts.isStringLiteral(from.moduleSpecifier) && !from.moduleSpecifier.text.startsWith(".");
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
      for (const sf of a.program.getSourceFiles()) if (a.files.has(sf.fileName)) visit(sf);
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
   * argument of what is followed. Every other one may ask it for a member that this does not see.
   */
  const isNamed = (n: ts.Expression, h: Held, fn: FnNode, names: Names): boolean => {
    const x = outerOf(n) as ts.Expression;
    const p = x.parent;
    if (ts.isPropertyAccessExpression(p)) return p.expression === x && !(p.name.text in Object.prototype) && !(h.is === "object" && h.list && p.name.text !== "length");
    if (ts.isElementAccessExpression(p)) return p.expression === x && indexOf(p) !== undefined;
    if (ts.isCallExpression(p)) return p.expression !== x && isSeen(p, names);
    if (ts.isSpreadElement(p)) return h.is === "object" && !!h.list && (ts.isArrayLiteralExpression(p.parent) || (ts.isCallExpression(p.parent) && isSeen(p.parent, names)));
    if (ts.isSpreadAssignment(p)) return ts.isObjectLiteralExpression(p.parent);
    if (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) return p.initializer === x;
    if (ts.isArrayLiteralExpression(p) || ts.isShorthandPropertyAssignment(p) || ts.isAwaitExpression(p) || ts.isExpressionStatement(p)) return true;
    if (ts.isPropertyAssignment(p)) return keyOf(p.name) !== undefined;
    if (ts.isConditionalExpression(p)) return p.condition !== x;
    if (ts.isBinaryExpression(p)) {
      if (EITHER.has(p.operatorToken.kind) || p.operatorToken.kind === ts.SyntaxKind.CommaToken) return true;
      const d = p.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(p.left) ? a.symbolOf(p.left)?.valueDeclaration : undefined;
      return !!d && !!runnerOf(d);
    }
    if (ts.isReturnStatement(p) || ts.isArrowFunction(p)) return (ts.isArrowFunction(p) ? p : runnerOf(p)) === fn;
    return ts.isNewExpression(p) && p.expression !== x && isOutside(p.expression);
  };
  /** A call whose arguments are followed, or of a package, which knows none of the app's names. (`call` told those that are not.) */
  const isSeen = (n: ts.CallExpression, names: Names): boolean => {
    if (a.isWrapDB(n)) return true;
    const callee = skipOuter(n.expression);
    const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? a.symbolOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee)?.declarations?.[0] : undefined;
    // The language's own: these give back what they are given, and `Object.keys(ctx)`, `list.push(ctx)` do not.
    if (d && a.program.isSourceFileDefaultLibrary(d.getSourceFile())) return ["Object.assign", "Object.freeze", "Promise.resolve"].includes(callee.getText()) && !!held(n, names);
    return true;
  };

  const walk = (fn: FnNode, args: ReadonlyArray<Held | undefined>, exact: boolean, around: Names): Held | undefined => {
    // (One written in another function also reads the names of that one.)
    const key = `${fn.getSourceFile().fileName}:${fn.pos}|${exact}|${tries > 0}|${args.map(keyText).join()}|${runnerOf(fn) ? [...around.values()].map(keyText).join() : ""}`;
    if (seen.has(key) || !fn.body) return seen.get(key);
    if (seen.size > WALKS || depth > DEEP) {
      if (args.some(matters)) lost(...args);
      return undefined;
    }
    seen.set(key, undefined);
    depth++;
    const from = reading;
    const names: Names = new Map(around);
    const every = exact ? undefined : worst(args);
    paramsOf(fn).forEach((p, i) => {
      const rest = p.dotDotDotToken ? args.slice(exact ? i : 0) : undefined;
      const h = rest ? (rest.some((y) => y) ? ({ is: "object", list: exact ? "exact" : "loose", has: new Map(rest.flatMap((y, j): Array<[string, Held]> => (y ? [[String(j), y]] : []))) } as const) : undefined) : exact ? args[i] : every;
      bind(p.name, h ?? (p.initializer && held(p.initializer, names)), names);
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
    const results: Array<Held | undefined> = ts.isBlock(fn.body) ? [] : [held(fn.body, names)];
    const visit = (n: ts.Node): void => {
      if ((ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) || watch.of?.states.gone.has(n)) return;
      if (ts.isReturnStatement(n) && n.expression && runnerOf(n) === fn) results.push(held(n.expression, names));
      if (ts.isCallExpression(n)) call(n, names);
      if (watch.read && ts.isPropertyAccessExpression(n)) {
        const h = held(n.expression, names);
        if (h?.is === "ctx") watch.read(name, n, h.keeps ?? none, isRun);
      }
      if (isRead(n)) {
        const h = held(n, names);
        if (h && matters(h) && (isLost(n, h, fn) || (watch.of && !isNamed(n, h, fn, names)))) lostAt(n, h);
      } else if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n) || ts.isCallExpression(n) || ts.isConditionalExpression(n) || ts.isAwaitExpression(n) || (ts.isBinaryExpression(n) && (EITHER.has(n.operatorToken.kind) || (watch.of && (ASSIGNS.has(n.operatorToken.kind) || n.operatorToken.kind === ts.SyntaxKind.CommaToken))))) {
        const h = held(n, names);
        if (h && matters(h) && (isLost(n, h, fn) || (watch.of && !isNamed(n, h, fn, names)))) lostAt(n, h);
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
    reading = from;
    const result = worst(results);
    seen.set(key, result);
    return result;
  };
  const start = (fn: FnNode, at: ts.Node, fires: boolean, keeps = none, i = 0) => {
    name = `\`${a.nameOf(at)}\` (${a.where(at)})`;
    seen = new Map();
    tries = 0;
    reading = fn;
    watch.start?.(fn);
    walk(fn, [...new Array<undefined>(i), { is: "ctx", fires, keeps }], true, new Map());
  };

  /** What the `ctx` of the functions built with it has. */
  const own = new Set(watch.of?.states.states.map((s) => s.key));
  // (What this follows is not what decides who calls a function.)
  const before = a.followed;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const kind = a.builderKind(n.expression);
      const h = kind && watch.from.has(kind) ? a.handlerOf(n) : undefined;
      if (watch.of) {
        if (kind === "mutation" && !a.builderKind(n) && isMadeWith(a, n.expression, watch.of.input)) h ? start(h, n, true, own) : watch.of.use(n);
      } else if (kind && watch.from.has(kind) && !h && !a.builderKind(n)) {
        const { refuses, fires } = kind === "mutation" ? runsWith(a, n.expression) : { refuses: false, fires: false };
        name = `\`${a.nameOf(n)}\` (${a.where(n)})`;
        watch.unread?.(name, kind, fires, !refuses, n);
      } else if (h && kind !== "mutation") {
        start(h, n, false);
        watch.kind?.(name, kind!);
      }
      else if (h) {
        const { refuses, fires } = runsWith(a, n.expression);
        isRun = !refuses;
        if (isRun || watch.read) start(h, n, fires, watch.read ? keepsOf(a, n.expression) : none);
        isRun = true;
      } else if (!kind && watch.from.has("mutation")) component(n);
      const base = watch.from.has("host") && CUSTOM_BUILDERS.has(a.importOf(n.expression)?.name ?? "") ? n.arguments[0] : undefined;
      const fn = base && n.arguments[1] && a.middlewareOf(n.arguments[1]);
      if (fn && watch.of) {
        const under = isMadeWith(a, base, watch.of.input);
        adds = under || fn === watch.of.input ? own : undefined;
        if (adds) start(fn, n, false, under ? own : none);
      } else if (fn) {
        adds = keepsOf(a, n);
        start(fn, n, false, keepsOf(a, base));
      }
      adds = undefined;
    }
    ts.forEachChild(n, visit);
  };
  /** `migrations.define({ table: "books", migrateOne })`: a component runs it in a mutation of its own. */
  const component = (n: ts.CallExpression): void => {
    const find = (e: ts.Expression, i: number, path: readonly string[], o?: ts.ObjectLiteralExpression): void => {
      const x = skipOuter(e);
      if (ts.isObjectLiteralExpression(x)) {
        for (const p of x.properties) {
          const key = keyOf(p.name);
          const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
          if (key !== undefined && value) find(value, i, [...path, key], x);
          else if (key !== undefined && ts.isMethodDeclaration(p) && componentRuns(a, n, i, [...path, key], (y) => a.builderKind(y))) start(p, n, false);
        }
        return;
      }
      const fn = a.functionOf(x);
      if (!fn || !componentRuns(a, n, i, path, (y) => a.builderKind(y))) return;
      start(fn, n, false);
      // (What it returns is patched into the row.)
      const table = path[0] === "migrateOne" ? o?.properties.find((p) => keyOf(p.name) === "table") : undefined;
      const of = table && ts.isPropertyAssignment(table) ? skipOuter(table.initializer) : undefined;
      if (of && ts.isStringLiteralLike(of) && a.returnsOf(fn).some((r) => r)) watch.patches?.(name, of.text);
    };
    n.arguments.forEach((x, i) => void (ts.isSpreadElement(x) || find(x, i, [])));
  };
  for (const sf of a.program.getSourceFiles()) if (a.files.has(sf.fileName)) visit(sf);
  if (watch.of) for (const r of a.triggerRegistrations) if (r.fn) start(r.fn, r.call, true, own);
  if (watch.from.has("host") && !watch.of) {
    const { states, flushes } = appStates(a);
    const every = new Set(states.map((s) => s.key));
    for (const r of a.triggerRegistrations) if (r.fn) start(r.fn, r.call, true, every);
    for (const f of flushes) start(f.fn, f.fn, true, every, f.at);
  }
  a.followed = before;
}

/** What of a statement or a call has its errors caught: the block of a `try`, `f()` of `f().catch(…)`, `Promise.allSettled([…])`. */
function guardedBy(n: ts.Node): readonly ts.Node[] {
  if (ts.isTryStatement(n)) return n.catchClause ? [n.tryBlock] : [];
  if (!ts.isCallExpression(n)) return [];
  const callee = skipOuter(n.expression);
  if (!ts.isPropertyAccessExpression(callee)) return [];
  if (callee.name.text === "catch" || (callee.name.text === "then" && n.arguments.length > 1)) return [n.expression];
  return callee.name.text === "allSettled" ? n.arguments : [];
}

/**
 * The first use of a `ctx` with what `input` keeps that is neither a member's name nor an argument of a converted function that
 * is followed: `k in ctx`, `Object.keys(ctx)`, `ctx[k]`, `TOOLS.get("note")(ctx)`, a definition whose handler is not found. There
 * the value may be asked for without its name being written, and it is no member of `ctx` any more.
 */
export function strayUse(a: Analysis, input: FnNode, states: BuilderStates): ts.Node | undefined {
  let at: ts.Node | undefined;
  follow(a, { from: new Set(["mutation", "host"]), of: { input, states, use: (n) => void (at ??= n) } });
  return at;
}

const caughtIn = new WeakMap<Analysis, { by: string[]; at: ts.Node | undefined }>();
/** The functions with a write inside a `try` with a `catch` that may run a trigger that fills a state. */
export function caughtWrites(a: Analysis): { by: readonly string[]; at: ts.Node | undefined } {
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
  let at: ts.Node | undefined;
  if (tables.size) follow(a, { from: new Set(["mutation", "host"]), caught: (name, call, method) => void (mayBeOf(a, call, method, tables) && (by.add(name), (at ??= call))) });
  const out = { by: [...by], at };
  caughtIn.set(a, out);
  return out;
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
    kind: (name, kind) => void (kind !== "mutation" && outside.add(name)),
    from: new Set(["mutation", "query", "action", "host"]),
    read: (name, n, keeps, isRun) => {
      told.add(n);
      if (isRun && !keeps.has(n.name.text)) by.get(n.name.text)?.add(name);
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
  if (writes.length) parts.push(`${writes.length === 1 ? "This function writes" : `These ${writes.length} functions write`}, or may write, to a table with a trigger (${[...tables.keys()].map((t) => `\`${t}\``).join(", ")}) without \`wrapDB\`. In Convex that ran no trigger, and in Ember it does: ${list(writes)}. Decide whether the trigger may run there`);
  if (twice.length) parts.push(`${twice.join(", ")}: more than one \`Triggers\` has a trigger on it. In Convex a write runs those of the one it is wrapped with, and in Ember all of them`);
  a.find(at, writes.length || twice.length ? "manual" : "review", "trigger-builder", parts.join(". "));
}
