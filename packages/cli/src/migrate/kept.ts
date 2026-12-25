// A cache whose failed loads somebody may ask for again (#238). In Convex the entry is a Promise that failed, and whoever
// asks next gets that error; a cache of plain values has no entry then, and loads again, which may answer something else
// (`Held.ofCache` says when it may). Such a cache holds `Kept`s instead: `cache.set(id, keep(() => load(ctx, id)))`, and
// `await cache.get(id)` is a `.read()` (packages/server/src/keep.ts).
//
// It is the same program only in the forms accepted here, each of them asked for (`planKeep`):
//
//  - each start is one call that gives a Promise whatever happens, and that cannot fail as it is made: that error would come
//    before there is an entry;
//  - it is waited for next. Convex ends the function at a failure that nobody waits for by the time its microtasks have run,
//    and no `catch` can have it: with something else in between, what happens there depends on how long that takes;
//  - an entry is only asked for whether it is there, given another name, put in the cache, or waited for: `await`, `return`,
//    an element of an awaited `Promise.all`. Of several in one list whose failure is caught, all are loaded before the first
//    failure is thrown, by `runAll`, where that is the same (`Held.keptAll`). Where it is not, the function that has the list
//    stays async, which Ember refuses to run, and the cache is written for the others. So does one that hands a load to code
//    that is not followed (not one that an action may run: Ember waits for it there);
//  - a load does not come back to its own cache. In Convex it would wait for itself, and the function ends with that; here it
//    would call itself until the stack is full, which a `catch` may have.
//
// Anything else keeps its item, which says which of these it is.
import ts from "typescript";
import { inType, isAsync, isFnNode, isSettle, LOGICAL, norm, outerOf, paramsOf, skipOuter, type Analysis, type FnNode, writeOf } from "./analyze.ts";
import type { Cache } from "./caches.ts";
import { fnOf, isIn, isNull, isUndefined, type RunAll, testOf } from "./held.ts";

/** What is rewritten for a cache that holds `Kept`s. */
export interface KeepPlan {
  /** The calls that start a load: `keep(() => load(ctx, id))`. */
  loads: Set<ts.CallExpression>;
  /** Where an entry is waited for: `hit.read()`; `true`: it may not be there (`hit?.read()`). */
  reads: Map<ts.Expression, boolean>;
  /** Each `Promise` in the types of the cache, of its entries' names and of the casts over them. */
  types: Set<ts.TypeReferenceNode>;
  /** The variables that hold an entry. */
  names: Set<ts.VariableDeclaration>;
  /** Each `Promise.all` of several loads whose failure is caught: all of them are loaded, then the first failure is thrown. */
  lists: Map<ts.CallExpression, RunAll>;
  /**
   * The lists of several loads that cannot be written so, and the places where a load goes on that are not followed, and why.
   * The function that has one stays async, whatever else it does, and Ember refuses to run what waits for it: the cache is
   * right for all the others that ask it.
   */
  stays: Map<ts.Node, string>;
}

/** The `Promise`s of a type that are what an entry is: `Promise<T> | undefined`, `Map<K, Promise<T>>`. */
function promisesIn(t: ts.TypeNode): ts.TypeReferenceNode[] {
  if (ts.isParenthesizedTypeNode(t)) return promisesIn(t.type);
  if (ts.isUnionTypeNode(t)) return t.types.flatMap(promisesIn);
  if (!ts.isTypeReferenceNode(t)) return [];
  if (/^Promise(Like)?$/.test(t.typeName.getText()) && t.typeArguments?.length === 1) return [t];
  return /^(Weak|Readonly)?Map$/.test(t.typeName.getText()) && t.typeArguments?.length === 2 ? promisesIn(t.typeArguments[1]!) : [];
}
const ASSIGNS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);

export function planKeep(a: Analysis, c: Cache): KeepPlan | string {
  const { held, started } = a;
  const plan: KeepPlan = { loads: new Set(), reads: new Map(), types: new Set(), names: new Set(), lists: new Map(), stays: new Map() };
  const at = (n: ts.Node) => `\`${norm(n, 50)}\` (${a.where(n)})`;
  const { strict, strictNullChecks = strict } = a.program.getCompilerOptions();
  if (!strictNullChecks) return "without `strictNullChecks`, no type says where an entry may be missing";

  const ends = c.takes.flatMap((t) => held.ends(t));
  const starts = c.starts.flatMap((s) => held.begun(s.e));
  /** The lists whose failure is caught, and the loads of this cache in each. */
  const among = new Map<ts.Expression, ts.Expression[]>();
  const waits: Array<[ts.CallExpression, ts.Expression[]]> = [];
  // (`ids.map(JOBS.one)`: what each element runs is not in the list.)
  const each = (l: ts.Expression) => (ts.isCallExpression(l) ? (a.asyncMapOf(l)?.fn ?? l.arguments[0]) : undefined);
  /** The functions that may run there: by its name, or what the callers hand over under it. */
  const eachOf = (l: ts.Expression) => (each(l) ? a.eachFns(each(l)!) : undefined);
  /** Whether nothing of what goes on at `n` has to be the same: its function stays async, which Ember refuses to run. */
  const isOff = (n: ts.Node): boolean => held.isRefused(n) || [...plan.stays.keys()].some((k) => isIn(n, held.decided(k)!));
  /** Leaves the function that has `n` async; false when it is in none that Ember refuses to run for that. */
  const stay = (n: ts.Node, why: string): boolean => {
    if (!held.decided(n)) return false;
    if (!isOff(n)) plan.stays.set(n, why);
    return true;
  };
  for (const e of starts) {
    const x = skipOuter(e);
    if (!ts.isCallExpression(x) || (isSettle(x) && !isThen(x)) || a.promiseStatic(x) || a.classify(x).k !== "sync" || !held.always(x)) return `${at(x)} is not one call that always gives a Promise`;
    if (!started.isNext(e, [...ends, ...held.ends(e)])) return `${at(x)} is not waited for next`;
    const early = held.early(x);
    if (early) return `${at(early)} may fail before there is a Promise to keep`;
    const { lists, unseen } = held.listsOf(e);
    for (const n of unseen) {
      const by = ts.isCallExpression(n.parent) && n.parent.expression !== n ? n.parent : n;
      const lost = isFnNode(n) ? a.callers.records.ends(n).find((y) => !y.call && y.at !== n)?.at : undefined;
      const why = `not all that waits for ${at(x)} is seen: ${isFnNode(n) ? `not every call of \`${a.nameOf(n)}\` (${a.where(n)}) is followed${lost ? `, which goes out of sight at ${at(lost)}` : ""}` : `what ${at(by)} does with it is not followed`}`;
      if (!stay(n, why)) return why;
    }
    for (const l of lists) {
      if (!ts.isCallExpression(l) || eachOf(l)) continue;
      const why = `${at(l)} has several, and what each of them runs is not seen`;
      if (!stay(l, why)) return why;
    }
    waits.push([x, lists]);
    plan.loads.add(x);
  }
  if (!plan.loads.size) return "it is given no load";
  if (c.resets) return "an entry is taken out of it";
  for (const n of c.sees) {
    const how = ts.isPropertyAccessExpression(n) && ts.isCallExpression(n.parent) && n.parent.expression === n ? n.name.text : undefined;
    if (!(how === "get" || how === "has") && !a.caches.readBy(n as ts.Expression)) return `${at(n.parent)} asks for more than one entry`;
  }

  const typed = (t: ts.TypeNode): string | undefined => {
    const all = promisesIn(t);
    for (const p of all) plan.types.add(p);
    return all.length ? undefined : `the type ${at(t)} does not say \`Promise\` itself`;
  };
  /** Whether `e` can only be an entry, or nothing. */
  const isEntry = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    if (isNull(x) || isUndefined(x) || a.caches.readBy(x) === c) return true;
    if (ts.isCallExpression(x)) return plan.loads.has(x);
    if (ts.isConditionalExpression(x)) return isEntry(x.whenTrue) && isEntry(x.whenFalse);
    if (ts.isBinaryExpression(x)) return x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || x.operatorToken.kind === ts.SyntaxKind.BarBarToken ? isEntry(x.left) && isEntry(x.right) : ASSIGNS.has(x.operatorToken.kind) && isEntry(x.right);
    const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
    return !!d && ts.isVariableDeclaration(d) && plan.names.has(d);
  };
  const mayBe = (t: ts.Type, flags: ts.TypeFlags): boolean => (t.isUnion() ? t.types : [t]).some((p) => !!(p.flags & flags));
  /** The variables that a `!` or a cast gives an entry which may not be there: `const hit = run.items.get(id)!`. */
  const unsure = new Set<ts.Declaration>();
  /** Whether there may be no entry in `e`, which only a `!` or a cast denies: Convex waits for `undefined` there. */
  const mayLack = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
    if (d && unsure.has(d)) return true;
    if (ts.isConditionalExpression(x)) return mayLack(x.whenTrue) || mayLack(x.whenFalse);
    if (ts.isBinaryExpression(x) && !ASSIGNS.has(x.operatorToken.kind)) return mayLack(x.right);
    return mayBe(a.checker.getTypeAtLocation(x), ts.TypeFlags.Undefined) && !isPut(a, x);
  };
  const variable = (d: ts.Node | undefined, by: ts.Node): string | undefined => {
    if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !fnOf(d)) return `${at(by)} hands an entry on`;
    if (plan.names.has(d)) return undefined;
    plan.names.add(d);
    const values = held.leavesOf(d);
    const other = values ? values.find((v) => !isEntry(v)) : d;
    if (other) return `\`${d.name.text}\` (${a.where(d)}) is not always an entry of it`;
    const bad = d.type && typed(d.type);
    if (bad) return bad;
    if (!mayBe(a.checker.getTypeAtLocation(d.name), ts.TypeFlags.Undefined) && values!.some(mayLack)) unsure.add(d);
    for (const r of a.refsOf(d)) {
      const why = held.isWritten(r) || inType(r) ? undefined : follow(r);
      if (why) return why;
    }
    return undefined;
  };
  const read = (x: ts.Expression, mayMiss: boolean): string | undefined => {
    const t = a.checker.getTypeAtLocation(x);
    const f = fnOf(x);
    const isDenied = !mayBe(t, ts.TypeFlags.Undefined) && mayLack(x);
    // (`return run.p!`: who calls it waits for `undefined`, or fails at once at a `.catch` of it.)
    const none = mayBe(t, ts.TypeFlags.Null) || (!mayMiss && (isDenied ? !f || !isWaitedFor(a, f) : mayBe(t, ts.TypeFlags.Undefined)));
    if (none) return `${at(x)} may give no entry to who asks for it`;
    plan.reads.set(x, isDenied || mayBe(t, ts.TypeFlags.Undefined));
    return undefined;
  };
  /** Where an entry goes, from the expression that gives it; why it is not one of the forms. */
  const follow = (e: ts.Expression): string | undefined => {
    let x = e;
    for (let p = x.parent; ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p); p = x.parent) {
      const bad = ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) ? undefined : typed(p.type);
      if (bad) return bad;
      x = p;
    }
    const p = x.parent;
    if (testOf(x) || ts.isExpressionStatement(p)) return undefined;
    if (ts.isVariableDeclaration(p) && p.initializer === x) return variable(p, p);
    if (c.starts.some((s) => s.set === p && a.caches.storedBy(p, x))) return ts.isBinaryExpression(p) ? follow(p) : undefined;
    if (ts.isConditionalExpression(p)) return isEntry(p) ? follow(p) : `${at(p)} may be something else than an entry`;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (ASSIGNS.has(op) && p.right === x) return variable(a.declOf(skipOuter(p.left)), p) ?? follow(p);
      return LOGICAL.has(op) && isEntry(p) ? follow(p) : `${at(p)} may be something else than an entry`;
    }
    if (ts.isAwaitExpression(p)) return read(x, true);
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) return read(x, false);
    const all = ts.isArrayLiteralExpression(p) ? outerOf(p).parent : undefined;
    if (all && ts.isCallExpression(all) && a.promiseStatic(all) === "all") {
      const to = outerOf(all).parent;
      if (!ts.isAwaitExpression(to) && !ts.isReturnStatement(to) && !(ts.isArrowFunction(to) && to.body === outerOf(all))) return `${at(all)} is not waited for there`;
      if ((p as ts.ArrayLiteralExpression).elements.length > 1 && held.meets(all, c)) return `${at(all)} waits for more than that entry, and its failure is caught: the others would not be read`;
      return read(x, true);
    }
    return `${at(p)} does more with an entry than to wait for it`;
  };
  for (const e of [...c.takes, ...plan.loads]) {
    const why = follow(e);
    if (why) return why;
  }
  for (const t of c.types) {
    const why = typed(t);
    if (why) return why;
  }
  const back = comesBack(a, c, plan.loads);
  if (back) return back;

  // (Last what asks what code does, with all that it calls.)
  for (const [x, lists] of waits)
    for (const l of lists) {
      if (isOff(l)) continue;
      const isBeside = (held.filledOf(l)?.items ?? [l]).some((y) => started.isWrittenBy(x, y)) || (ts.isCallExpression(l) && eachOf(l)!.some((f) => started.isWrittenBy(x, f)));
      const why = isBeside ? `${at(l)} has several, which in Convex go on by turns, and one may write what another one loads` : undefined;
      if (why && !stay(l, why)) return why;
      if (!why && held.meets(l, c)) among.set(l, [...(among.get(l) ?? []), x]);
    }
  for (const [l, loads] of among) {
    if (isOff(l)) continue;
    const all = held.keptAll(l, loads, c);
    const by = `${at(l)} has several, and a failure is caught (${held.placesOf([l], c)}): the ones past it would not be loaded`;
    if (typeof all === "string") {
      const why = `${by}, and \`runAll\` cannot load them, for ${all}`;
      if (!stay(l, why)) return why;
      continue;
    }
    // (A load that starts later than the `catch` in Convex is there already.)
    const other = c.sees.find((n) => !held.isAsk(n));
    if (other) return `${by}, and ${at(other.parent)} asks whether one is there`;
    plan.lists.set(all.call, all.plan);
  }
  return plan;
}

/**
 * Why a load of a cache of plain values may wait for itself, where its failure is caught. Convex ends the function with that, and no
 * `catch` can have it; once synchronous the load calls itself until the stack is full, and the `catch` goes on with that error.
 * (Caught nowhere, both end with an error.) What the load runs and is not found counts as one that asks, as for `keep`.
 */
export function waitsForItself(a: Analysis, c: Cache): string | undefined {
  const { held } = a;
  const loads = c.starts.flatMap((s) => held.begun(s.e)).map(skipOuter).filter(ts.isCallExpression);
  const all = [...loads, ...c.takes.flatMap((t) => held.ends(t))];
  if (!all.some((e) => held.swallowed(e))) return undefined;
  const back = comesBack(a, c, new Set(loads));
  return back && `a failure of what \`${c.name}\` loads is caught at ${held.placesOf(all)}, and ${back}, and the function ends with that, which no \`catch\` can have. Once synchronous the load would call itself until the stack is full, and the \`catch\` would go on with that error. Do not ask for an entry inside its own load: keep a \`Set\` of what is being loaded, and stop at one that is in it before you ask`;
}
/** `load(id).then((row) => …)`: one that goes on with what a load gave. (Not what gets its failure: `.catch(f)`, `.then(f, g)`.) */
const isThen = (x: ts.CallExpression): boolean => (skipOuter(x.expression) as ts.PropertyAccessExpression).name.text === "then" && x.arguments.length === 1;
/** Whether a function gives a Promise whatever it returns, or all that call it wait for that at once. */
function isWaitedFor(a: Analysis, f: FnNode): boolean {
  if (isAsync(f)) return true;
  return a.callers.records.ends(f).every((e) => {
    const call = e.at.parent;
    if (!e.call || !ts.isCallExpression(call)) return false;
    const x = outerOf(call);
    const by = fnOf(call);
    return ts.isAwaitExpression(x.parent) || (!!by && isAsync(by) && (ts.isReturnStatement(x.parent) || (by as ts.ArrowFunction).body === x));
  });
}
/**
 * Whether the entry that `x` asks for (`cache.get(id)`) was put there just before it, in the same block: `cache.set(id, …);`, or
 * `if (!cache.has(id)) cache.set(id, …);`. By the same names, which are given nothing else. (Nothing takes an entry out of such a cache.)
 */
function isPut(a: Analysis, x: ts.Expression): boolean {
  if (!ts.isCallExpression(x) || !ts.isPropertyAccessExpression(x.expression) || x.expression.name.text !== "get" || !x.arguments[0]) return false;
  const isFixed = (e: ts.Expression): boolean => {
    const y = skipOuter(e);
    if (ts.isPropertyAccessExpression(y)) return isFixed(y.expression);
    const d = ts.isIdentifier(y) ? a.declOf(y) : undefined;
    return ts.isStringLiteralLike(y) || (!!d && !a.reassigned(d));
  };
  const [on, key] = [x.expression.expression, x.arguments[0]];
  if (!isFixed(on) || !isFixed(key)) return false;
  const isOf = (e: ts.Expression, how: string): boolean => {
    const y = skipOuter(e);
    return ts.isCallExpression(y) && ts.isPropertyAccessExpression(y.expression) && y.expression.name.text === how && norm(y.expression.expression, Infinity) === norm(on, Infinity) && !!y.arguments[0] && norm(y.arguments[0], Infinity) === norm(key, Infinity);
  };
  const sets = (s: ts.Statement): boolean => (ts.isBlock(s) ? s.statements.some(sets) : ts.isExpressionStatement(s) && isOf(s.expression, "set"));
  let s: ts.Node = x;
  while (s.parent && !ts.isStatement(s)) s = s.parent;
  const block = s.parent;
  if (!ts.isBlock(block)) return false;
  const last = block.statements[block.statements.indexOf(s as ts.Statement) - 1];
  if (!last) return false;
  if (!ts.isIfStatement(last)) return sets(last);
  const test = skipOuter(last.expression);
  return !last.elseStatement && ts.isPrefixUnaryExpression(test) && test.operator === ts.SyntaxKind.ExclamationToken && (isOf(test.operand, "has") || isOf(test.operand, "get")) && sets(last.thenStatement);
}

/**
 * Whether a load may ask its own cache for an entry. One analysis covers all the maps that a helper is given (`memo(run.books,
 * id, () => …)`, `memo(run.shelves, …)`), so each is told by the field it is in: a load of books may ask for shelves, and
 * comes back when one of shelves asks for books.
 */
function comesBack(a: Analysis, c: Cache, loads: ReadonlySet<ts.CallExpression>): string | undefined {
  const { held } = a;
  const at = (n: ts.Node) => `\`${norm(n, 50)}\` (${a.where(n)})`;
  /** The helpers that are given the map itself, and where. */
  const helpers = new Map<ts.Node, number>();
  for (const f of c.touches.keys()) {
    const i = paramsOf(f).findIndex((p) => c.holders.get(p)?.every((path) => !path.length));
    if (i >= 0) helpers.set(f, i);
  }
  // Each map is made for its field, and no field is given what another one has. (Not asked of a field that has the object of
  // them, `{ caches: c }`: the maps are in the fields of that.)
  const made = new Map<ts.Node, string>();
  const named = (d: ts.Declaration): string | undefined => {
    const { name } = d as ts.NamedDeclaration;
    return name && ts.isIdentifier(name) ? name.text : undefined;
  };
  /** Whether `e` is a map of the field `name` alone: made there, or in a `const` that is put in no field of another name. */
  const isFresh = (e: ts.Expression, name: string): boolean => {
    const x = skipOuter(e);
    if (isNull(x) || isUndefined(x)) return true;
    if (ts.isNewExpression(x)) return !x.arguments?.length;
    const d = ts.isIdentifier(x) ? a.constDecl(x) : undefined;
    if (!d || !ts.isNewExpression(skipOuter(d.initializer!)) || !isFresh(d.initializer!, name) || (made.get(d) ?? name) !== name) return false;
    made.set(d, name);
    return true;
  };
  const areApart = c.puts.every((x) => isFresh(x.e, x.name)) && [...c.fields].every(([d, path]) => {
    if (path.length) return true;
    const name = named(d);
    if (name === undefined) return false;
    if (ts.isPropertyAssignment(d)) return isFresh(d.initializer, name);
    if (ts.isShorthandPropertyAssignment(d)) return isFresh(d.name, name);
    return ts.isPropertySignature(d) && a.named(d).every((n) => {
      const x = outerOf(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n) as ts.Expression;
      const by = writeOf(x);
      return by === undefined || (by !== "other" && isFresh(by, name));
    });
  });
  /** The name of the field that a map is in; undefined: not known. */
  const fieldOf = (e: ts.Expression | undefined): string | undefined => {
    const x = e && skipOuter(e);
    if (!x || !areApart) return undefined;
    if (ts.isBinaryExpression(x) && ASSIGNS.has(x.operatorToken.kind)) return fieldOf(x.left); // (what is put there is made there)
    if (ts.isIdentifier(x)) {
      const init = a.constInit(x);
      if (init) return fieldOf(init);
      // (`const { shelves } = caches`, `({ shelves }: Caches) => …`)
      const el = a.declOf(x);
      if (!el || !ts.isBindingElement(el) || !ts.isObjectBindingPattern(el.parent) || el.initializer || el.dotDotDotToken || a.reassigned(el)) return undefined;
      const key = el.propertyName ?? el.name;
      return ts.isIdentifier(key) ? nameIn(a.checker.getTypeAtLocation(el.parent).getProperty(key.text)?.valueDeclaration) : undefined;
    }
    return ts.isPropertyAccessExpression(x) ? nameIn(a.declOf(x.name)) : undefined;
  };
  const nameIn = (d: ts.Declaration | undefined): string | undefined => (d && c.fields.get(d)?.length === 0 ? named(d) : undefined);
  /** The same, of what asks for an entry or puts one there: `run.books.get(id)`, `run.books`. */
  const askedBy = (n: ts.Node): string | undefined => {
    const x = ts.isCallExpression(n) ? skipOuter(n.expression) : ts.isBinaryExpression(n) ? skipOuter(n.left) : n;
    return ts.isPropertyAccessExpression(x) ? (fieldOf(x) ?? fieldOf(x.expression)) : undefined;
  };

  /** What runs for a load, by the field of the cache that it is for. */
  const work = new Map<string | undefined, Set<ts.Node>>();
  const add = (of: string | undefined, n: ts.Node): void => void work.set(of, (work.get(of) ?? new Set()).add(n));
  for (const x of loads) {
    const f = fnOf(x);
    const i = f ? helpers.get(f) : undefined;
    if (!f || i === undefined) {
      const by = c.starts.filter((s) => held.begun(s.e).some((e) => skipOuter(e) === x)).map((s) => askedBy(s.set));
      add(by.every((y) => y === by[0]) ? by[0] : undefined, x);
      continue;
    }
    const calls = a.usesOf(f)?.map((u) => u.parent);
    if (!calls?.every((k): k is ts.CallExpression => ts.isCallExpression(k) && !k.arguments.some(ts.isSpreadElement))) return `not every call of \`${a.nameOf(f)}\` is seen`;
    // (`load()` of `memo(cache, key, load)`: what a call gives.)
    const callee = skipOuter(x.expression);
    const param = ts.isIdentifier(callee) ? a.declOf(callee) : undefined;
    for (const k of calls) {
      if (!param || !ts.isParameter(param) || param.parent !== f) add(fieldOf(k.arguments[i]), x);
      else {
        const g = k.arguments[paramsOf(f).indexOf(param)];
        const fn = g && a.callbackOf(g);
        if (!fn?.body) return `what \`${norm(k, 50)}\` (${a.where(k)}) gives to load is not seen`;
        add(fieldOf(k.arguments[i]), fn.body);
      }
    }
  }
  for (const [of, nodes] of work)
    for (const n of nodes) {
      let bad: ts.Node | undefined;
      let unseen: ts.Node | undefined;
      /** The helpers that are given a map here: by whom, and what else, is asked at the call. */
      const asked = new Set<ts.Node>();
      const isOther = (field: string | undefined): boolean => field !== undefined && of !== undefined && field !== of;
      const visit = (y: ts.Node): void => {
        if (bad || inType(y)) return;
        if (a.caches.usedBy(y) === c && !isOther(askedBy(y))) bad = y;
        const fns = ts.isCallExpression(y) ? a.mayRun(y.expression) : [];
        if (!fns) bad = y; // (not seen: it may)
        for (const f of fns ?? []) {
          const i = helpers.get(f);
          if (i === undefined) {
            nodes.add(f.body ?? f);
            continue;
          }
          const args = (y as ts.CallExpression).arguments;
          asked.add(f);
          if (args.some(ts.isSpreadElement) || !isOther(fieldOf(args[i])) || !isPlainHelper(a, c, f)) bad = y;
          for (const g of args) {
            if (!a.checker.getTypeAtLocation(g).getCallSignatures().length) continue;
            const fn = a.callbackOf(g);
            if (fn?.body) nodes.add(fn.body);
            else bad = y;
          }
        }
        if (!bad && !fns?.some((f) => helpers.has(f)) && (ts.isCallExpression(y) || ts.isNewExpression(y)) && !a.caches.usedBy(y) && held.isUnseen(y)) unseen ??= y;
        ts.forEachChild(y, visit);
      };
      visit(n);
      for (const f of bad ? [] : held.runsIn(n)) {
        if (asked.has(f)) continue;
        if (helpers.has(f)) bad = n;
        nodes.add(isFnNode(f) ? (f.body ?? f) : f);
      }
      if (bad) return `${at(bad)}, in a load, may ask for an entry of it: in Convex that would wait for itself`;
      if (unseen) return `${at(unseen)}, in a load, runs what is not known: it may ask for an entry of it`;
    }
  return undefined;
}
/** Whether a helper that is given the map runs nothing but the map's own methods, and what it is given to load. */
function isPlainHelper(a: Analysis, c: Cache, f: FnNode): boolean {
  let is = true;
  const visit = (y: ts.Node): void => {
    if (ts.isCallExpression(y) && a.caches.usedBy(y) !== c) {
      const callee = skipOuter(y.expression);
      const d = ts.isIdentifier(callee) ? a.declOf(callee) : undefined;
      if (!(d && ts.isParameter(d) && d.parent === f)) is = false;
    }
    if (is) ts.forEachChild(y, visit);
  };
  if (f.body) visit(f.body);
  return is;
}
