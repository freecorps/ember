// Which ctx is the function's own (#238): `ctx.db.get(id)` is synchronous in Ember because `ctx` is the one Ember made.
// A helper called with `{ ...ctx, db: guarded }` reads through the app's own object, whose methods may wait. A ctx is
// own when it is the parameter Ember fills (a handler's, a trigger's), or a parameter that every caller, by symbol,
// gives its own ctx unchanged, and nothing here puts another member on it. The calls of any other are checked when they
// run (awaits.ts). It says yes to a ctx whose every use it knows; a member that is changed through another name of the same
// object is not seen (a package that is given `ctx`, `box.ctx["db"] = guarded`, a class that keeps it and writes to it later),
// and the reads of that ctx get no check. docs/migrate-from-convex.md lists it with the other limits.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, keyOf, norm, outerOf, skipOuter, usesArguments, writeOf, paramsOf } from "./analyze.ts";
import { CUSTOM_BUILDERS } from "./apis.ts";
import { type CtxWrapper, MEMBERS, onlyPasses } from "./given-ctx.ts";

/** `Object.assign(x, ...)` and the like: they write to their first argument. */
const WRITERS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "set"]);

/** The symbols bound to a ctx path (`Analysis.roots`) that are the ctx of Ember, or a part of it. */
export function ownCtx(a: Analysis): Set<ts.Symbol> {
  if (replacedMember(a)) return new Set();
  const lost: ts.Symbol[] = [];
  /** From a ctx to the parameters and variables that are given it. */
  const given = new Map<ts.Symbol, ts.Symbol[]>();
  const from = (value: ts.Expression | undefined, to: ts.Symbol, path: readonly string[]): void => {
    const is = value && a.ctxPath(value);
    const root = value && is?.join(".") === path.join(".") ? rootOf(a, value) : undefined;
    if (!root) lost.push(to);
    else given.set(root, [...(given.get(root) ?? []), to]);
  };
  const changes = changesOf(a);
  for (const [s, path] of a.roots) {
    const d = s.valueDeclaration;
    const [holder, whole] = holderOf(d, path);
    if (!d || !holder || changes(d) || a.reassigned(d)) lost.push(s);
    else if (ts.isVariableDeclaration(holder)) from(holder.initializer, s, whole);
    else if (!isFnNode(holder.parent)) lost.push(s);
    else {
      const f = holder.parent;
      const c = a.candidates.get(f);
      const filled = paramsOf(f)[0] === holder && (c?.role === "handler" || c?.role === "middleware" || c?.role === "trigger");
      // (The synchronous copy of a helper that actions call too is called from queries and mutations only.)
      if ((a.callers.unseen(f) && !c?.mixed) || (filled && !a.builtOver(f).every((e) => keepsCtx(a, e)))) lost.push(s);
      // (A method of a class may be called through an interface.)
      if (ts.isClassLike((ts.isMethodDeclaration(f) ? f : outerOf(f).parent).parent)) lost.push(s);
      const at = paramsOf(f).indexOf(holder);
      for (const e of a.callers.records.ends(f)) {
        const call = e.at.parent;
        if (c?.mixed && !a.callers.isKnown(e.at)) continue;
        if (!e.call) {
          if (!filled && !c?.mixed) lost.push(s);
        } else if (!ts.isCallExpression(call) || call.expression !== e.at || call.arguments.slice(0, at + 1).some(ts.isSpreadElement)) lost.push(s);
        else from(call.arguments[at], s, whole);
      }
    }
  }
  const own = new Set(a.roots.keys());
  for (let s = lost.pop(); s; s = lost.pop()) if (own.delete(s)) lost.push(...(given.get(s) ?? []));
  return own;
}

/** What a function is given for its ctx that is not one, or may not be, and what more there is to say of it. */
interface Odd {
  readonly node: ts.Node;
  readonly why?: string;
}
/** `odd`: objects of the app. `dark`: what is not seen to its end, where only its type says that it is a ctx. */
interface Gives {
  readonly odd: readonly Odd[];
  readonly dark?: ts.Node;
}
const CTX: Gives = { odd: [] };
const isOdd = (node: ts.Node, why?: string): Gives => ({ odd: [{ node, ...(why ? { why } : {}) }] });

/**
 * An item for each object of the app that a function which became synchronous is given for its ctx: `labelsOf(new Counted(ctx), ids)`,
 * whose own `runQuery` may wait. The call fails then, so the item is where the object is given or written: the function is as
 * it should be for who gives it a ctx. What is one: the ctx of Ember by any name, a copy of it, one that a package gives a
 * function of a query or a mutation, an object with the ctx's own members under their names, and what a wrapper of the app
 * gives (given-ctx.ts) when all it puts there is synchronous. A value is followed to where it is written, through variables,
 * objects, fields and functions of the app. One that is not seen to its end is told by its type: a whole ctx is one, and a part
 * of it (`{ runQuery: QueryCtx["runQuery"] }`, `Pick<QueryCtx, "db">`), which any object with such a member fits, has an item.
 */
export function reportOther(a: Analysis, wrappers: ReadonlyMap<FnNode, CtxWrapper>): void {
  const changes = changesOf(a, true);
  const all = (xs: readonly Gives[]): Gives => {
    const dark = xs.find((x) => x.dark)?.dark;
    return { odd: xs.flatMap((x) => x.odd), ...(dark ? { dark } : {}) };
  };

  // --- where a value is written: `RULES[kind].visible({ ctx, id })`, for the `ctx` of `({ ctx, id }) => isShown(ctx, id)`
  const sources = new Map<ts.Node, Map<string, readonly ts.Expression[] | undefined>>();
  /** What `path` in a parameter, a constant or a field may be; undefined when some of it is not seen. */
  const sourcesOf = (d: ts.Declaration, path: readonly string[]): readonly ts.Expression[] | undefined => {
    const known = sources.get(d) ?? new Map<string, readonly ts.Expression[] | undefined>();
    sources.set(d, known);
    const key = path.join("\n");
    // (One that is given itself again, in a function that calls itself: nothing new.)
    if (!known.has(key)) {
      known.set(key, []);
      known.set(key, readSources(d, path));
    }
    return known.get(key);
  };
  const each = (xs: readonly ts.Expression[] | undefined, path: readonly string[]): readonly ts.Expression[] | undefined => {
    const out: ts.Expression[] = [];
    for (const x of xs ?? []) {
      const of = within(x, path);
      if (!of) return undefined;
      out.push(...of);
    }
    return xs?.length ? [...new Set(out)] : undefined;
  };
  /** The arguments that a parameter gets, of every call. */
  const argumentsOf = (d: ts.ParameterDeclaration): readonly ts.Expression[] | undefined => {
    const f = d.parent;
    const at = f.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === "this")).indexOf(d);
    const calls: Array<ts.CallExpression | ts.NewExpression> = [];
    if (ts.isConstructorDeclaration(f)) {
      for (const r of a.references.of(f.parent)) {
        const p = outerOf(r).parent;
        if (ts.isTypeNode(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword)) continue;
        if (!ts.isNewExpression(p) || p.expression !== outerOf(r)) return undefined;
        calls.push(p);
      }
    } else {
      if (!isFnNode(f) || usesArguments(f) || a.references.hasKin(f)) return undefined;
      for (const e of a.callers.records.ends(f)) {
        if (!e.call || !ts.isCallExpression(e.at.parent) || e.at.parent.expression !== e.at) return undefined;
        calls.push(e.at.parent);
      }
    }
    const out: ts.Expression[] = d.initializer ? [d.initializer] : [];
    for (const call of calls) {
      const given = call.arguments ?? [];
      if (given.slice(0, at + 1).some(ts.isSpreadElement)) return undefined;
      if (given[at]) out.push(given[at]!);
    }
    return out.length ? out : undefined;
  };
  const readSources = (d: ts.Declaration, path: readonly string[]): readonly ts.Expression[] | undefined => {
    if (path.length > 4) return undefined;
    if (ts.isBindingElement(d)) {
      const key = keyOf(d.propertyName ?? d.name);
      const of = d.parent.parent;
      if (d.initializer || d.dotDotDotToken || key === undefined || !ts.isObjectBindingPattern(d.parent) || a.reassigned(d)) return undefined;
      return ts.isVariableDeclaration(of) && !of.initializer ? undefined : sourcesOf(of, [key, ...path]);
    }
    if (ts.isPropertyDeclaration(d)) {
      const put = a.references.of(d).flatMap((r) => writeOf(accessOf(r)) ?? []);
      return put.includes("other") ? undefined : each([...(d.initializer ? [d.initializer] : []), ...(put as ts.Expression[])], path);
    }
    if (!(ts.isVariableDeclaration(d) || ts.isParameter(d)) || (path.length && ts.isIdentifier(d.name) && a.references.of(d).some(isPropertyWrite))) return undefined;
    if (ts.isVariableDeclaration(d)) return each(a.held.assigned(d) ?? undefined, path);
    return a.reassigned(d) || d.dotDotDotToken ? undefined : each(argumentsOf(d), path);
  };
  /** The same, of an expression. */
  const within = (e: ts.Expression, path: readonly string[]): readonly ts.Expression[] | undefined => {
    if (!path.length) return [e];
    const x = skipOuter(e);
    if (ts.isIdentifier(x)) {
      const d = a.declOf(x);
      return d && a.inProject(d) ? sourcesOf(d, path) : undefined;
    }
    if (ts.isPropertyAccessExpression(x)) return within(x.expression, [x.name.text, ...path]);
    if (ts.isConditionalExpression(x)) {
      const [y, z] = [within(x.whenTrue, path), within(x.whenFalse, path)];
      return y && z && [...y, ...z];
    }
    if (!ts.isObjectLiteralExpression(x)) return undefined;
    const [name, ...rest] = path;
    for (const p of [...x.properties].reverse()) {
      if (ts.isSpreadAssignment(p)) {
        if (mayHave(p.expression, name!)) return undefined;
        continue;
      }
      const key = keyOf(p.name);
      if (key === undefined || key === "__proto__") return undefined;
      if (key !== name) continue;
      return ts.isPropertyAssignment(p) ? within(p.initializer, rest) : ts.isShorthandPropertyAssignment(p) ? within(p.name, rest) : undefined;
    }
    return undefined;
  };
  const mayHave = (e: ts.Expression, name: string): boolean => {
    const t = a.checker.getTypeAtLocation(e);
    return !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) || !!t.getStringIndexType() || !!a.checker.getPropertyOfType(t, name);
  };

  // --- what a value is
  const known = new Map<ts.Node, Gives>();
  /** What an expression gives. (Asked again while it is looked for, a ctx: another part of the circle says otherwise.) */
  const gives = (e: ts.Expression): Gives => {
    const x = skipOuter(e);
    let out = known.get(x);
    if (!out) {
      known.set(x, CTX);
      known.set(x, (out = read(x)));
    }
    return out;
  };
  const logical = (x: ts.Expression): readonly ts.Expression[] | undefined =>
    ts.isConditionalExpression(x) ? [x.whenTrue, x.whenFalse] : ts.isBinaryExpression(x) && (x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || x.operatorToken.kind === ts.SyntaxKind.BarBarToken) ? [x.left, x.right] : undefined;
  /** What a call of a function of the app gives, by `of` of each `return`. */
  const returned = (x: ts.CallExpression, of: (e: ts.Expression) => Gives): Gives => {
    const f = a.functionOf(x.expression);
    if (!f?.body || a.references.hasKin(f) || (f as ts.FunctionDeclaration).asteriskToken) return { odd: [], dark: x };
    return all(a.returnsOf(f).map((r) => (r ? of(r) : CTX)));
  };
  const read = (x: ts.Expression): Gives => {
    if (x.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(x) && x.text === "undefined")) return CTX;
    if (ts.isAwaitExpression(x)) return gives(x.expression);
    const some = logical(x);
    if (some) return all(some.map(gives));
    if (ts.isObjectLiteralExpression(x)) return literal(x);
    if (ts.isNewExpression(x)) return ts.isIdentifier(x.expression) && a.importOf(x.expression) && !a.declOf(x.expression) ? { odd: [], dark: x } : isOdd(x);
    if (ts.isCallExpression(x)) {
      if (a.isWrapDB(x)) return gives(x.arguments[0]!);
      const f = a.functionOf(x.expression);
      const w = f && !a.references.hasKin(f) ? wrappers.get(f) : undefined;
      if (!w) return returned(x, gives);
      const at = paramsOf(w.fn).indexOf(w.param);
      const given = x.arguments.slice(0, at + 1).some(ts.isSpreadElement) ? undefined : x.arguments[at];
      const put = w.own.flatMap((own) => {
        const name = `\`${own.name}\` (${a.where(own.fn)})`;
        if (!a.sync.has(own.fn)) return [{ node: x, why: `it has ${name}, which stays async: what is synchronous now asks it, and fails (\`AsyncHandler\`) until that is synchronous too` }];
        return onlyPasses(a, own, (n) => a.started.touches(n)) ? [] : [{ node: x, why: `it has ${name}, which does more than the \`ctx.db.${own.name}\` that it is asked for, and in Convex that takes turns with what else runs: the order may be another one. Do the rest in the functions that call it, by its name` }];
      });
      return all([given ? gives(given) : { odd: [], dark: x }, { odd: put }]);
    }
    const isCtx = a.ctxPath(x)?.length === 1;
    const d = ts.isIdentifier(x) ? a.declOf(x) : ts.isPropertyAccessExpression(x) ? a.declOf(x.name) : undefined;
    if (d && (ts.isVariableDeclaration(d) || ts.isParameter(d)) && changes(d)) return isCtx && ts.isParameter(d) ? CTX : isOdd(x); // (`Object.assign(c, { runQuery: … })`; `ctx.db = guarded` has its own rule)
    if (d && ts.isParameter(d) && isPackages(d)) return CTX;
    // (What a function was given for its ctx is asked at its calls.)
    if (isCtx && d && ts.isParameter(d) && !a.reassigned(d)) return CTX;
    if (isCtx && !d) return CTX;
    const from = d && a.inProject(d) ? sourcesOf(d, []) : undefined;
    const out = from && all(from.map(gives));
    const isWhole = (t: ts.TypeNode | undefined): boolean => !!t && a.ctxType(t)?.path.length === 1 && !isPart(a, t);
    const whole = !!d && (ts.isParameter(d) || ts.isVariableDeclaration(d) || ts.isPropertySignature(d) || ts.isPropertyDeclaration(d) ? isWhole(d.type) : ts.isBindingElement(d) && isWhole(typeIn(a, d)));
    const inside = out ?? (ts.isPropertyAccessExpression(x) ? ((xs) => xs && all(xs.map(gives)))(within(x.expression, [x.name.text])) : undefined);
    return { odd: inside?.odd ?? [], ...(whole || (inside && !inside.dark) ? {} : { dark: inside?.dark ?? x }) };
  };
  const literal = (x: ts.ObjectLiteralExpression): Gives =>
    all(
      x.properties.map((p) => {
        if (ts.isSpreadAssignment(p)) return [...MEMBERS].some((m) => mayHave(p.expression, m)) ? gives(p.expression) : CTX;
        const key = keyOf(p.name);
        if (key === undefined) return { odd: [], dark: x };
        if (!MEMBERS.has(key)) return CTX;
        const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
        return value ? member(value, key, x) : isOdd(x);
      }),
    );
  /** What is under `key` of the object `of`: the ctx's own, by its path or its type, or something else. */
  const member = (e: ts.Expression, key: string, of: ts.Expression, depth = 0): Gives => {
    const x = skipOuter(e);
    if (depth > 8) return { odd: [], dark: of };
    const to = (y: ts.Expression) => member(y, key, of, depth + 1);
    const path = a.ctxPath(x);
    if (path) return path.length !== 2 || path[1] !== key ? isOdd(of) : ts.isPropertyAccessExpression(x) ? gives(x.expression) : CTX;
    const some = logical(x);
    if (some) return all(some.map(to));
    if (isFnNode(x) || ts.isNewExpression(x)) return isOdd(of);
    if (ts.isObjectLiteralExpression(x)) return x.properties.length && x.properties.every((p) => ts.isSpreadAssignment(p) && a.ctxPath(p.expression)?.[1] === key) ? CTX : isOdd(of);
    if (ts.isCallExpression(x)) return a.isStreamDb(x) ? CTX : returned(x, to);
    const d = ts.isIdentifier(x) ? a.declOf(x) : ts.isPropertyAccessExpression(x) ? a.declOf(x.name) : undefined;
    if (d && isFnNode(d)) return isOdd(of);
    const type = d && (ts.isParameter(d) || ts.isVariableDeclaration(d) || ts.isPropertySignature(d) || ts.isPropertyDeclaration(d)) ? d.type : d && ts.isBindingElement(d) ? typeIn(a, d) : undefined;
    const from = d && a.inProject(d) ? sourcesOf(d, []) : undefined;
    const out = from && all(from.map(to));
    return { odd: out?.odd ?? [], ...((type && a.ctxType(type)?.path.join(".") === `ctx.${key}`) || (out && !out.dark) ? {} : { dark: of }) };
  };
  /** The ctx of `migrations.define({ migrateOne: (ctx, row) => … })`: what a package runs in a query or a mutation, or types so. */
  const isPackages = (d: ts.ParameterDeclaration): boolean => {
    const f = d.parent;
    if (d.type || !isFnNode(f) || paramsOf(f)[0] !== d) return false;
    if (a.callers.isRegistered(f) || !a.callers.records.ends(f).length) return true; // (no use of it is left: each is one of `COMPONENT_CALLBACKS`)
    const t = a.checker.getTypeAtLocation(d);
    return (t.isIntersection() ? t.types : [t]).some((p) => /^Generic(Query|Mutation)Ctx$/.test(p.symbol?.name ?? "") && p.symbol.declarations?.every((x) => !a.inProject(x)));
  };

  const said = new Map<ts.Node, { why: string | undefined; to: Set<FnNode> }>();
  for (const [f, c] of a.candidates) paramsOf(f).forEach((p, at) => {
    if (a.ctxType(p.type)?.path.length !== 1 || !a.sync.has(f)) return;
    const isOnlyPart = isPart(a, p.type);
    const got: Gives[] = p.initializer ? [gives(p.initializer)] : [];
    for (const e of a.callers.records.ends(f)) {
      const call = e.at.parent;
      if (!e.call || !ts.isCallExpression(call) || (c.mixed && !a.callers.isKnown(e.at))) continue;
      if (call.expression === e.at) {
        const given = call.arguments[at];
        if (call.arguments.slice(0, at + 1).some(ts.isSpreadElement)) got.push({ odd: [], dark: call });
        else if (given) got.push(gives(given));
      } else if (!at) {
        // (`[new Counted(ctx)].map(labelsOf)`)
        const list = ts.isPropertyAccessExpression(call.expression) ? skipOuter(call.expression.expression) : undefined;
        got.push(list && ts.isArrayLiteralExpression(list) && !list.elements.some(ts.isSpreadElement) ? all(list.elements.map(gives)) : { odd: [], dark: call });
      }
    }
    const { odd, dark } = all(got);
    for (const { node, why } of [...odd, ...(dark && isOnlyPart ? got.flatMap((g) => (g.dark ? [{ node: g.dark, why: undefined }] : [])) : [])]) {
      const x = said.get(node) ?? { why, to: new Set<FnNode>() };
      said.set(node, { why: x.why ?? why, to: x.to.add(f) });
    }
  });
  for (const [node, { why, to }] of said) {
    const [first, ...more] = to;
    const who = `\`${a.nameOf(first!)}\` (${a.where(first!)})${more.length ? ` and ${more.length} more` : ""}`;
    const what = why ?? "it is not known to be the one that Ember makes. What is synchronous now asks it, and fails (`AsyncHandler`) when what it has under the same names (`runQuery`, `db`) gives a Promise. Give the `ctx` itself or an object that has its own members (`{ runQuery: ctx.runQuery }`), or make what this has there synchronous";
    a.find(node, "manual", "other-ctx", `\`${norm(node, 60)}\` is what ${who} gets for its \`ctx\`, and ${what}`);
  }
}
/** `c.db = ...` */
function isPropertyWrite(r: ts.Expression): boolean {
  const p = outerOf(r).parent;
  return (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && (writeOf(p) !== undefined || ts.isDeleteExpression(outerOf(p).parent));
}
/** `x.name` of its `name`. */
const accessOf = (r: ts.Expression): ts.Expression => (ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? (outerOf(r.parent) as ts.Expression) : r);
/** The type of `ctx` in `({ ctx, id }: { ctx: QueryCtx; id: Id }) => …`, and in `const { ctx } = input`. */
function typeIn(a: Analysis, d: ts.BindingElement): ts.TypeNode | undefined {
  if (d.dotDotDotToken || d.initializer || !ts.isObjectBindingPattern(d.parent)) return undefined;
  const m = a.checker.getTypeAtLocation(d.parent.parent).getProperty(keyOf(d.propertyName ?? d.name) ?? "")?.valueDeclaration;
  return m && ts.isPropertySignature(m) ? m.type : undefined;
}
/** Whether a type that `ctxType` takes for a ctx says only some of its members, or none for certain. */
function isPart(a: Analysis, t: ts.TypeNode | undefined, depth = 0): boolean {
  if (!t || depth > 10) return true;
  if (ts.isParenthesizedTypeNode(t)) return isPart(a, t.type, depth + 1);
  const of = (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t) ? t.types : []).filter((m) => a.ctxType(m));
  if (ts.isUnionTypeNode(t)) return of.some((m) => isPart(a, m, depth + 1));
  if (ts.isIntersectionTypeNode(t)) return of.every((m) => isPart(a, m, depth + 1));
  if (ts.isTypeLiteralNode(t)) return true;
  if (!ts.isTypeReferenceNode(t)) return false;
  if (/^(Pick|Omit|Partial)$/.test(t.typeName.getText())) return true;
  if (/^(Readonly|Required|NonNullable)$/.test(t.typeName.getText())) return isPart(a, t.typeArguments?.[0], depth + 1);
  const d = a.declOf(ts.isQualifiedName(t.typeName) ? t.typeName.right : t.typeName);
  return !!d && a.inProject(d) && ts.isTypeAliasDeclaration(d) && isPart(a, d.type, depth + 1);
}

/** The name a ctx path starts from: `ctx` of `ctx.db.query("t").collect()`. */
export function rootOf(a: Analysis, e: ts.Expression): ts.Symbol | undefined {
  let x = skipOuter(e);
  // (`triggers.wrapDB(ctx)` becomes `ctx`: it is one of Ember's when that is.)
  while (ts.isCallExpression(x) || ts.isPropertyAccessExpression(x)) x = skipOuter(ts.isCallExpression(x) && a.isWrapDB(x) ? x.arguments[0]! : x.expression);
  return ts.isIdentifier(x) ? a.symbolOf(x) : undefined;
}
/** The parameter or the variable a name is declared in, and the ctx path of the whole of it (`["ctx"]` for `{ db }`). */
function holderOf(d: ts.Declaration | undefined, path: readonly string[]): [ts.ParameterDeclaration | ts.VariableDeclaration | undefined, readonly string[]] {
  let n: ts.Node | undefined = d;
  let whole = path;
  while (n && (ts.isBindingElement(n) || ts.isObjectBindingPattern(n))) {
    if (ts.isBindingElement(n)) {
      if (n.initializer) return [undefined, path]; // (a default: another object)
      whole = whole.slice(0, -1);
    }
    n = n.parent;
  }
  return [n && (ts.isParameter(n) || ts.isVariableDeclaration(n)) && !(ts.isParameter(n) && n.initializer) ? n : undefined, whole];
}

/**
 * Whether something puts another member on the ctx a name stands for: `ctx.db = x`, `Object.assign(ctx, ...)`, `install(ctx)`.
 * `ofEmber`: another of those that Ember makes. What the app has there under a name of its own is the app's: `ctx.run.asked += 1`.
 */
function changesOf(a: Analysis, ofEmber = false): (d: ts.Declaration) => boolean {
  /** By declaration: whether the ctx itself is asked for, or (`isIn`) what a member of it has. */
  const known = [new Map<ts.Declaration, boolean>(), new Map<ts.Declaration, boolean>()] as const;
  const changes = (d: ts.Declaration, isIn: boolean): boolean => {
    const at = known[isIn ? 1 : 0];
    const hit = at.get(d);
    if (hit !== undefined) return hit;
    at.set(d, false);
    const is = a.references.of(d).some((r) => changed(r, isIn));
    at.set(d, is);
    return is;
  };
  /** Whether a member of the ctx is the app's. (One under a computed name may be any.) */
  const isApps = (name: string | undefined): boolean => ofEmber && name !== undefined && !MEMBERS.has(name) && name !== "__proto__";
  const named = (name: ts.BindingName, isIn: boolean): boolean => {
    if (ts.isIdentifier(name)) return changes(name.parent as ts.Declaration, isIn);
    return name.elements.some((x) => ts.isBindingElement(x) && !(!isIn && !x.dotDotDotToken && isApps(keyOf(x.propertyName ?? x.name))) && named(x.name, isIn || !x.dotDotDotToken));
  };
  const changed = (id: ts.Expression, isIn: boolean): boolean => {
    let n = outerOf(id) as ts.Expression;
    while ((ts.isPropertyAccessExpression(n.parent) || ts.isElementAccessExpression(n.parent)) && n.parent.expression === n) {
      const p: ts.PropertyAccessExpression | ts.ElementAccessExpression = n.parent;
      if (!isIn && isApps(ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : undefined)) return false;
      isIn = true;
      n = outerOf(p) as ts.Expression;
      if (writeOf(n) !== undefined || ts.isDeleteExpression(n.parent)) return true;
    }
    const p = n.parent;
    if (ts.isVariableDeclaration(p) && p.initializer === n) return named(p.name, isIn);
    if (!ts.isCallExpression(p) || p.expression === n) return false;
    const at = p.arguments.indexOf(n);
    if (writes(p)) return at === 0;
    return (a.callers.records.calledAt(p.expression) ?? []).some((f) => !!paramsOf(f)[at] && named(paramsOf(f)[at]!.name, isIn));
  };
  return (d) => changes(d, false);
}
/** `Object.assign(x, ...)`, `Reflect.set(x, ...)`. */
function writes(call: ts.CallExpression): boolean {
  const callee = skipOuter(call.expression);
  return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && (callee.expression.text === "Object" || callee.expression.text === "Reflect") && WRITERS.has(callee.name.text);
}
/** Where the app writes a member of a ctx on an object that is not known to be one, nor to be another: `box.ctx.db = guarded`. */
export function replacedMember(a: Analysis): ts.Node | undefined {
  let hit: ts.Node | undefined;
  const isCtx = (e: ts.Expression) => !a.ctxPath(e) && !!a.checker.getPropertyOfType(a.checker.getApparentType(a.checker.getTypeAtLocation(e)), "db");
  const visit = (n: ts.Node): void => {
    if (hit || ts.isTypeNode(n)) return;
    if (ts.isPropertyAccessExpression(n) && MEMBERS.has(n.name.text) && writeOf(n) !== undefined) hit = skipOuter(n.expression).kind !== ts.SyntaxKind.ThisKeyword && !a.ctxPath(n.expression) && !isNew(a, n.expression) ? outerOf(n).parent : undefined;
    else if (ts.isCallExpression(n) && n.arguments[0] && writes(n)) hit = isCtx(n.arguments[0]) ? n : undefined;
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit);
  return hit;
}
/** A constant that is an object written there, with nothing in it that comes from elsewhere: `const cache: any = {}`. */
function isNew(a: Analysis, e: ts.Expression): boolean {
  const x = skipOuter(e);
  const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
  const made = init && skipOuter(init);
  return !!made && ts.isObjectLiteralExpression(made) && !made.properties.some(ts.isSpreadAssignment);
}

/** What a builder is given besides its base, through a constant that holds it, and out of `customCtxAndArgs({ … })`. */
function customizationOf(a: Analysis, e: ts.Expression): ts.Expression {
  let x = skipOuter(e);
  for (let i = 0; i < 8; i++) {
    const next = ts.isIdentifier(x) ? a.constInit(x) : ts.isCallExpression(x) && a.importOf(x.expression)?.name === "customCtxAndArgs" ? x.arguments[0] : undefined;
    if (!next) break;
    x = skipOuter(next);
  }
  return x;
}

/** Whether a builder gives its handlers the ctx it is given: `query`, or a customQuery whose ctx has no `db` of its own. */
function keepsCtx(a: Analysis, builder: ts.Expression, depth = 0): boolean {
  const e = skipOuter(builder);
  const from = a.importOf(e);
  if (from && (/(^|\/)_generated\/server(\.js)?$/.test(from.module) || from.module === "convex/server")) return true;
  if (depth > 8) return false;
  if (!ts.isCallExpression(e)) {
    const d = ts.isIdentifier(e) || ts.isPropertyAccessExpression(e) ? a.declOf(ts.isPropertyAccessExpression(e) ? e.name : e) : undefined;
    return !!d && ts.isVariableDeclaration(d) && !!d.initializer && keepsCtx(a, d.initializer, depth + 1);
  }
  const name = a.importOf(e.expression)?.name ?? (ts.isIdentifier(e.expression) ? e.expression.text : "");
  if (!CUSTOM_BUILDERS.has(name) || !e.arguments[0] || !e.arguments[1] || !keepsCtx(a, e.arguments[0], depth + 1)) return false;
  const by = customizationOf(a, e.arguments[1]);
  if (a.exportOf(by)?.name === "NoOp" && a.exportOf(by)?.module === "convex-helpers/server/customFunctions") return true;
  const whole = ts.isCallExpression(by); // customCtx: what it returns is the ctx
  // `customCtx(triggers.wrapDB)`: the rewrite leaves the builder under it (Ember runs the triggers itself).
  const wrap = whole && by.arguments[0] ? skipOuter(by.arguments[0]) : undefined;
  if (wrap && ts.isPropertyAccessExpression(wrap) && wrap.name.text === "wrapDB" && ts.isIdentifier(wrap.expression)) {
    const made = a.constInit(wrap.expression);
    return !!made && ts.isNewExpression(made) && a.importOf(made.expression)?.name === "Triggers";
  }
  const f = a.middlewareOf(by);
  if (!f) return false;
  const plain = (x: ts.Expression): boolean => {
    const o = skipOuter(x);
    if (a.ctxPath(o)?.length === 1) return true;
    if (!ts.isObjectLiteralExpression(o)) {
      const t = a.checker.getTypeAtLocation(o);
      return !(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && [...MEMBERS].every((m) => !a.checker.getPropertyOfType(t, m));
    }
    // (`{ db }` of `const { db } = triggers.wrapDB(ctx)`: the name's own path.)
    const pathOf = (p: ts.ObjectLiteralElementLike) => (ts.isPropertyAssignment(p) ? a.ctxPath(p.initializer) : ts.isShorthandPropertyAssignment(p) ? a.roots.get(a.symbolOf(p)!) : undefined);
    return o.properties.every((p) => (ts.isSpreadAssignment(p) ? plain(p.expression) : !!p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && (!MEMBERS.has(p.name.text) || pathOf(p)?.join(".") === `ctx.${p.name.text}`)));
  };
  const returned = a.returnsOf(f);
  return returned.every((r) => {
    if (!r) return true;
    const o = skipOuter(r);
    if (whole) return plain(o);
    if (!ts.isObjectLiteralExpression(o) || o.properties.some(ts.isSpreadAssignment)) return false;
    const c = o.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === "ctx");
    return !c || (ts.isPropertyAssignment(c) ? plain(c.initializer) : ts.isShorthandPropertyAssignment(c) && a.ctxPath(c.name)?.length === 1);
  });
}
