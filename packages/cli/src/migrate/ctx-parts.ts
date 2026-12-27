// A helper that takes one member of the ctx by its type (`ember migrate convex`, #238):
//
//   async function labelsOf(ctx: { runQuery: QueryCtx["runQuery"] }, ids: ItemId[]) { … await ctx.runQuery(…) … }
//
// Any object with such a member fits that type, and one of the app's own (`new Counted(ctx)`) may give a Promise. So the type
// is taken for a ctx only in an app where nothing but a ctx is seen to fit it. What is looked for is not who calls the helper:
// it is anything in the app that makes, writes or hides a member of that name, and what is not recognised says no, for that
// name in the whole app. The helper then stays async, as any function of an object that is not known.
import ts from "typescript";
import { type Analysis, isFnNode, keyOf, outerOf, skipOuter, writeOf } from "./analyze.ts";
import { isNew, writes } from "./own-ctx.ts";

/** Those whose types and values are Convex's: what they give under `runQuery` is the ctx's. */
export const CONVEX = /\/(node_modules\/(convex|convex-helpers|@convex-dev\/[^/]+)|_generated)\//;

/** A ctx of `convex/server`: what it is of (`GenericQueryCtx<DataModel>`) is the app's tables. */
const CTX = /^Generic(Query|Mutation|Action)Ctx$/;
const SERVER = /\/node_modules\/convex\//;
/** The types of TypeScript's own that say which members of another type a value has. */
export const PICKS = new Set(["Pick", "Omit", "Partial", "Required", "Readonly"]);

/** The errors and validators of `convex/values`. */
const VALUES = /\/node_modules\/convex\/dist\/[^/]+\/values\//;
/** The most types that one is followed to, and the most pairs of them that one value is compared by. */
const MOST_TYPES = 5_000;

/** The members (`runQuery`) that only a ctx has in this app, of those for which it has a type `{ runQuery: QueryCtx["runQuery"] }`. */
export function ctxParts(a: Analysis, isPart: (m: ts.TypeElement) => string | undefined): ReadonlySet<string> {
  const names = new Set<string>();
  const find = (n: ts.Node): void => {
    if (ts.isTypeLiteralNode(n)) for (const m of n.members) {
      const key = isPart(m);
      if (key !== undefined && key !== "db") names.add(key);
    }
    ts.forEachChild(n, find);
  };
  a.eachFile(find);
  if (!names.size) return names;

  const { checker } = a;
  const isAny = (t: ts.Type): boolean => !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
  const isNothing = (t: ts.Type): boolean => !!(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never));
  const typesOf = (t: ts.Type): readonly ts.Type[] => (t.isUnion() ? t.types : [checker.getBaseConstraintOfType(t) ?? t].flatMap((x) => (x.isUnion() ? x.types : [x]))).filter((x) => !isNothing(x));
  /** The names that a value of a type may have. */
  const fitting = new Map<ts.Type, readonly string[]>();
  const fits = (t: ts.Type): readonly string[] => {
    let out = fitting.get(t);
    if (!out) fitting.set(t, (out = [...names].filter((m) => typesOf(t).some((x) => !!checker.getPropertyOfType(x, m)))));
    return out;
  };
  /** Whether the app says what a member is: where it writes it, or by a type that makes it (`{ [K in "a" | "b"]: R }`). */
  const isOurs = (p: ts.Symbol, of: ts.Type): boolean =>
    p.declarations?.length
      ? p.declarations.some((d) => a.inProject(d))
      : // (`type Ctxs = Record<"near" | "far", QueryCtx>`: by its name in the app.)
        [of.symbol, of.aliasSymbol].some((x) => x?.declarations?.some((d) => a.inProject(d))) || (isPick(of) && argumentsOf(of).some((x) => typesOf(x).some((y) => isOurs(p, y))));
  /** The types that a value of a type gives: its elements, its members, what it returns, what it calls a function with. */
  const inside = (t: ts.Type): readonly ts.Type[] =>
    typesOf(t).flatMap((x) => [
      ...(x.isIntersection() ? x.types : []),
      ...heldBy(x),
      ...[x.getStringIndexType(), x.getNumberIndexType()].filter((y) => !!y),
      ...(x.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) ? checker.getPropertiesOfType(x).filter((p) => isOurs(p, x)).map((p) => checker.getTypeOfSymbol(p)) : []),
      ...checker.getSignaturesOfType(x, ts.SignatureKind.Call).flatMap((c) => [checker.getReturnTypeOfSignature(c), ...c.parameters.flatMap((_, i) => callbacksAt(c, i)).flatMap(([f]) => f.parameters.map((p) => checker.getTypeOfSymbol(p)))]),
    ]);
  const isReference = (t: ts.Type): boolean => !!(((t as ts.ObjectType).objectFlags ?? 0) & ts.ObjectFlags.Reference);
  const argumentsOf = (t: ts.Type): readonly ts.Type[] => (isReference(t) ? checker.getTypeArguments(t as ts.TypeReference) : (t.aliasTypeArguments ?? []));
  /**
   * The types of the values that one of a type may have in it, for those that are not read out of it: `R` of an `R[]`, a `Set<R>`, a
   * `Box<R>`. Two are not taken for that: a ctx has the app's tables only, and `Pick<QueryCtx, "db">` has no ctx, but members of one.
   */
  const heldBy = (t: ts.Type): readonly ts.Type[] => (isCtx(t) ? [] : isPick(t) ? argumentsOf(t).flatMap(pickedOf) : [...argumentsOf(t), ...basesOf(t)]);
  const pickedOf = (t: ts.Type): readonly ts.Type[] => (isCtx(t) ? [] : t.isUnionOrIntersection() ? t.types.flatMap(pickedOf) : isPick(t) ? heldBy(t) : [t]);
  /** What a type of the app's has by the one that it extends: `interface Kept extends Set<QueryCtx>`. (`Set<T>`, of its own `T`: it has that by itself.) */
  const basesOf = (t: ts.Type): readonly ts.Type[] => {
    const of = (t as ts.TypeReference).target ?? t;
    if (!of.isClassOrInterface?.() || !of.symbol.declarations?.some((d) => a.inProject(d))) return [];
    return checker.getBaseTypes(of).flatMap(heldBy).filter((x) => !(x.flags & ts.TypeFlags.TypeParameter));
  };
  // (A tuple has no name.)
  const isCtx = (t: ts.Type): boolean => isReference(t) && CTX.test(t.symbol?.name ?? "") && !!t.symbol.declarations?.every((d) => SERVER.test(d.getSourceFile().fileName));
  const isPick = (t: ts.Type): boolean => !isReference(t) && !!t.aliasSymbol && PICKS.has(t.aliasSymbol.name) && !!t.aliasSymbol.declarations?.every((d) => a.program.isSourceFileDefaultLibrary(d.getSourceFile()));
  /** The same, of what it has in it too: `{ ctx: QueryCtx; ids: ItemId[] }`, `R[]`, `Record<string, R>`, `() => R`. */
  const holding = new Map<ts.Type, { has: readonly string[]; asks: readonly string[] }>();
  /** What a cast says that a value of a type parameter is (`isHandedOn`): who gives one is asked for that. */
  const said = new Map<ts.Type, Set<ts.Type>>();
  const holds = (t: ts.Type): readonly string[] => holdsOf(t).has;
  /** The same, and what the ctx has that a `Pick` in it is of: an `any` that is given for `Pick<QueryCtx, "db">` may be a whole one, and be taken for it later. */
  const asks = (t: ts.Type): readonly string[] => holdsOf(t).asks;
  const namesPicked = (t: ts.Type): readonly string[] =>
    isPick(t) ? argumentsOf(t).flatMap((x) => [...fits(x), ...namesPicked(x)]) : t.isUnionOrIntersection() ? t.types.flatMap(namesPicked) : [];
  const holdsOf = (t: ts.Type): { has: readonly string[]; asks: readonly string[] } => {
    const known = holding.get(t);
    if (known) return known;
    const seen = new Set([t]);
    const [out, picked] = [new Set<string>(), new Set<string>()];
    for (const x of seen) {
      for (const y of said.get(x) ?? []) seen.add(y);
      const has = holding.get(x);
      for (const m of has?.has ?? fits(x)) out.add(m);
      for (const m of has?.asks ?? namesPicked(x)) picked.add(m);
      if (!has) for (const y of inside(x)) seen.add(y);
      // (A type that grows as it is read: not known.)
      if (seen.size > MOST_TYPES) for (const m of names) out.add(m);
      if ([...names].every((m) => out.has(m))) break;
    }
    const all = { has: [...out], asks: [...new Set([...out, ...picked])] };
    holding.set(t, all);
    if (!all.asks.length) for (const x of seen) holding.set(x, all);
    return all;
  };
  const isConvex = (d: ts.Node): boolean => CONVEX.test(d.getSourceFile().fileName);
  /** Whether a type says all that a value of it has: no `any`, no `object`, no `{}`, nothing by any name, nothing of a package's. */
  const isTold = (x: ts.Type): boolean => {
    if (x.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike)) return true;
    if (!(x.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || x.getStringIndexType() || x.getNumberIndexType()) return false;
    const all = checker.getPropertiesOfType(x);
    if (!all.length) return !!x.symbol?.declarations?.length && x.symbol.declarations.every((d) => ts.isObjectLiteralExpression(d) && a.inProject(d));
    return all.every((p) => !!p.declarations?.length && p.declarations.every((d) => isConvex(d) || a.inProject(d)));
  };
  /**
   * Whether what a type has under a name is Convex's, or is where it is written in the app, which is looked at there. One that
   * has no such member does not have another's: `readShelf(ctx)`, whose parameter may have a `scheduler`, and this ctx has none.
   */
  const isKnown = (t: ts.Type, name: string): boolean =>
    typesOf(t).every((x) => {
      const has = checker.getPropertyOfType(x, name);
      // (An `any` that was given for `Pick<QueryCtx, "db">` may have the rest of a ctx too.)
      if (!has) return isTold(x) && !isPick(x);
      const by = has.declarations;
      return !!by?.length && by.every((d) => isConvex(d) || (a.inProject(d) && (ts.isPropertySignature(d) || ts.isMethodSignature(d) || ts.isPropertyAssignment(d))));
    });
  const typeOf = (e: ts.Node): ts.Type => checker.getTypeAtLocation(e);
  const lose = (which: Iterable<string>): void => {
    for (const m of [...which]) names.delete(m);
  };

  /** A value of the type `from` where `to` is asked for: `any` for one with such a member, `any[]` for a list of them. */
  const met = new Map<ts.Type, Set<ts.Type>>();
  const meets = (value: ts.Type, asks: ts.Type): void => {
    const all: Array<readonly [ts.Type, ts.Type]> = [[value, asks]];
    let pairs = 0;
    // (Each pair once in the app. Types that grow as they are read make new ones for ever: not known, as in `holds`.)
    for (const [from, to] of all) {
      const before = met.get(from) ?? new Set();
      met.set(from, before);
      if (from === to || before.has(to)) continue;
      before.add(to);
      if (++pairs > MOST_TYPES) return lose(names);
      compare(from, to, (h, o) => void all.push([h, o]));
    }
  };
  const compare = (from: ts.Type, to: ts.Type, meets: (from: ts.Type, to: ts.Type) => void): void => {
    const asked = asks(to);
    if (!asked.length || isNothing(from)) return;
    if (isAny(from)) return lose(asked);
    lose(fits(to).filter((m) => !isKnown(from, m)));
    said.get(to)?.forEach((y) => meets(from, y));
    for (const x of typesOf(from))
      for (const y of typesOf(to)) {
        // (`any[]` for `Iterable<R>`: each with each, where they are not the same thing.)
        const [has, of] = [heldBy(x), heldBy(y)];
        const same = has.length === of.length && ((x as ts.TypeReference).target === (y as ts.TypeReference).target || (!!x.aliasSymbol && x.aliasSymbol === y.aliasSymbol));
        has.forEach((h, i) => (same ? [of[i]!] : of).forEach((o) => meets(h, o)));
        const [listed, index] = [y.getNumberIndexType() ?? y.getStringIndexType(), x.getNumberIndexType() ?? x.getStringIndexType()];
        if (listed) for (const h of index ? [index] : checker.getPropertiesOfType(x).filter((p) => !p.declarations?.length || isOurs(p, x)).map((p) => checker.getTypeOfSymbol(p))) meets(h, listed);
        for (const p of y.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) ? checker.getPropertiesOfType(y) : []) {
          // (Those of the language's own and of Convex's have no other's in them, and one of a `Record<"a", R>` is declared nowhere.)
          if (p.declarations?.length && p.declarations.every((d) => isConvex(d) || a.program.isSourceFileDefaultLibrary(d.getSourceFile()))) continue;
          const h = checker.getPropertyOfType(x, p.name);
          const by = h ? checker.getTypeOfSymbol(h) : index;
          if (by) meets(by, checker.getTypeOfSymbol(p));
          else if (isPick(x)) lose(asks(checker.getTypeOfSymbol(p)));
        }
        const [gives, wants] = [x, y].map((z) => checker.getSignaturesOfType(z, ts.SignatureKind.Call).map((c) => checker.getReturnTypeOfSignature(c)));
        gives!.forEach((h) => wants!.forEach((o) => meets(h, o)));
        // (`each: (run: (c: any) => void) => void` for one whose `run` is given a ctx: what the callback gets, each by its place.)
        const mine = checker.getSignaturesOfType(x, ts.SignatureKind.Call);
        for (const of of mine.length ? checker.getSignaturesOfType(y, ts.SignatureKind.Call) : [])
          of.parameters.forEach((_, i) => {
            for (const [calls, name] of callbacksAt(of, i))
              calls.parameters.forEach((_, k) => {
                // (An interface may say `on(name, run)` a hundred times: only one that is given such a member is of interest.)
                const o = givenAt(calls, k);
                if (!o || !asks(o).length) return;
                const all = new Set(mine.flatMap((f) => callbacksAt(f, i).flatMap(([runs, as]) => (as === name ? (givenAt(runs, k) ?? []) : []))));
                all.forEach((h) => meets(h, o));
              });
          });
      }
  };
  /** What a call of a function gives for its parameter `at`, or for one of its `...rest`. */
  const givenAt = (f: ts.Signature, at: number): ts.Type | undefined => {
    const p = f.parameters[Math.min(at, f.parameters.length - 1)];
    const d = p?.valueDeclaration;
    const isRest = !!d && ts.isParameter(d) && !!d.dotDotDotToken;
    if (!p || (at >= f.parameters.length && !isRest)) return undefined;
    const t = checker.getTypeOfSymbol(p);
    return isRest ? (t.getNumberIndexType() ?? t) : t;
  };
  /** The functions that a call of `f` has by its parameter `at`: that is one, or has it for a member (`{ run: (c: QueryCtx) => void }`), with its name. */
  const callbacksAt = (f: ts.Signature, at: number): ReadonlyArray<readonly [ts.Signature, string]> => {
    const t = givenAt(f, at);
    if (!t) return [];
    let all = calledBack.get(t);
    if (!all) {
      const calls = (y: ts.Type, name: string): Array<readonly [ts.Signature, string]> => typesOf(y).flatMap((z) => checker.getSignaturesOfType(z, ts.SignatureKind.Call).map((c) => [c, name] as const));
      const members = typesOf(t).flatMap((y) => (y.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) ? checker.getPropertiesOfType(y).filter((p) => isOurs(p, y)) : []));
      calledBack.set(t, (all = [...calls(t, ""), ...members.flatMap((p) => calls(checker.getTypeOfSymbol(p), `.${p.name}`))]));
    }
    return all;
  };
  const calledBack = new Map<ts.Type, ReadonlyArray<readonly [ts.Signature, string]>>();
  /** A value where one with such a member is asked for. */
  const given = (e: ts.Expression, to: ts.Type | undefined): void => {
    if (!to) return;
    meets(typeOf(e), to);
    // (`list.map(labelsOf)` of an `any[]`.)
    const x = skipOuter(e);
    if (!(isFnNode(x) || ts.isIdentifier(x) || ts.isPropertyAccessExpression(x))) return;
    const calls = checker.getSignaturesOfType(checker.getNonNullableType(to), ts.SignatureKind.Call);
    if (!calls.length) return;
    for (const f of checker.getSignaturesOfType(typeOf(x), ts.SignatureKind.Call))
      f.parameters.forEach((p, at) => {
        const which = asks(checker.getTypeOfSymbol(p));
        if (which.length && calls.some((c) => !!c.parameters[at] && isAny(checker.getTypeOfSymbolAtLocation(c.parameters[at]!, x)))) lose(which);
      });
  };
  /** The type that an argument is given for: the parameter's own, which `any` does not change (`<C extends QueryCtx>(ctx: C)`). */
  const askedOf = (call: ts.CallExpression | ts.NewExpression, at: number): ts.Type | undefined => {
    const by = checker.getResolvedSignature(call)?.declaration;
    const p = by && a.inProject(by) && !ts.isJSDocSignature(by) ? by.parameters.filter((x) => !(ts.isIdentifier(x.name) && x.name.text === "this"))[at] : undefined;
    return p && !p.dotDotDotToken ? typeOf(p) : checker.getContextualType(call.arguments![at]!);
  };
  const isPosition = (e: ts.Node): e is ts.Expression => {
    const p = e.parent;
    if (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isPropertyDeclaration(p) || ts.isBindingElement(p) || ts.isPropertyAssignment(p)) return p.initializer === e;
    if (ts.isReturnStatement(p) || ts.isYieldExpression(p) || ts.isArrayLiteralExpression(p) || ts.isSpreadAssignment(p)) return true;
    return (ts.isArrowFunction(p) && p.body === e && !ts.isBlock(p.body)) || (ts.isBinaryExpression(p) && p.right === e && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment);
  };
  /** `ctx.runQuery`, for `runQuery`. */
  const isOwn = (e: ts.Expression, name: string): boolean => {
    const x = skipOuter(e);
    return ts.isPropertyAccessExpression(x) && x.name.text === name && isKnown(typeOf(x.expression), name);
  };

  /**
   * `ctx as Parameters<typeof findShelf>[0]`, of a parameter whose type is a type parameter, in a function that hands the very
   * same `ctx` to the handler that it wraps: `handler(ctx, ...args)`. What it is, is asked of who gives one (`said`).
   */
  const isHandedOn = (n: ts.AsExpression | ts.TypeAssertion): boolean => {
    const x = skipOuter(n.expression);
    const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
    const f = d && ts.isParameter(d) && ts.isIdentifier(d.name) && !d.initializer && !d.dotDotDotToken && !a.reassigned(d) && isFnNode(d.parent) ? d.parent : undefined;
    const t = d && typeOf(d);
    if (!f || !d || !t || !(t.flags & ts.TypeFlags.TypeParameter)) return false;
    return a.references.of(d).some((r) => {
      const at = outerOf(r);
      const call = at.parent;
      if (!ts.isCallExpression(call) || at !== r) return false;
      const i = call.arguments.indexOf(r);
      const callee = skipOuter(call.expression);
      const by = i >= 0 && !call.arguments.slice(0, i).some(ts.isSpreadElement) && ts.isIdentifier(callee) ? a.declOf(callee) : undefined;
      if (!by || !ts.isParameter(by) || by.initializer || by.dotDotDotToken || !ts.isIdentifier(by.name) || a.reassigned(by)) return false;
      const asks = checker.getSignaturesOfType(typeOf(by), ts.SignatureKind.Call);
      return asks.length === 1 && !!asks[0]!.parameters[i] && checker.getTypeOfSymbol(asks[0]!.parameters[i]!) === t;
    });
  };
  const findSaid = (n: ts.Node): void => {
    if ((ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) && isHandedOn(n)) {
      const t = typeOf(skipOuter(n.expression));
      said.set(t, (said.get(t) ?? new Set()).add(checker.getTypeFromTypeNode(n.type)));
    }
    ts.forEachChild(n, findSaid);
  };
  a.eachFile(findSaid);

  const visit = (n: ts.Node): void => {
    if (!names.size || (ts.isTypeNode(n) && !ts.isTypePredicateNode(n) && !ts.isExpressionWithTypeArguments(n))) return;
    // An object of a class, and a member that is not the ctx's own in a literal.
    if (ts.isClassElement(n) || (ts.isParameter(n) && ts.isParameterPropertyDeclaration(n, n.parent))) lose(n.name && !ts.isComputedPropertyName(n.name) && (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) ? [n.name.text] : n.name && ts.isComputedPropertyName(n.name) ? [keyOf(n.name) ?? ""] : []);
    if (ts.isObjectLiteralExpression(n))
      for (const p of n.properties) {
        const key = p.name && keyOf(p.name);
        if (ts.isSpreadAssignment(p)) {
          const t = typeOf(p.expression);
          if (isAny(t) || typesOf(t).some((x) => !!x.getStringIndexType() || !!(x.flags & ts.TypeFlags.NonPrimitive))) lose(fits(typeOf(n)));
        } else if (key === undefined || key === "__proto__") lose(fits(typeOf(n)));
        else if (names.has(key) && !(ts.isPropertyAssignment(p) && isOwn(p.initializer, key))) names.delete(key);
      }
    // A member that is written: by its name, by one that is worked out, or in what a member has (`ctx.auth.getUserIdentity = …`).
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && (writeOf(n) !== undefined || ts.isDeleteExpression(outerOf(n).parent))) {
      const key = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined;
      const t = typeOf(n.expression);
      // (`this.name = code` of a `ConvexError`: a value of `convex/values` is held by no ctx.)
      const by = key === undefined ? undefined : checker.getPropertyOfType(t, key)?.declarations;
      if (key !== undefined) lose(by?.some((d) => isConvex(d) && !VALUES.test(d.getSourceFile().fileName)) ? names : [key]);
      else if (isAny(t)) lose(isNew(a, n.expression) ? [] : names);
      else lose(fits(t));
    }
    if (ts.isCallExpression(n) && n.arguments[0] && writes(n)) {
      const t = typeOf(n.arguments[0]);
      lose(isAny(t) ? (isNew(a, n.arguments[0]) ? [] : names) : fits(t));
    }
    // A type that the app says a value has.
    if ((ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) && !isHandedOn(n)) {
      const to = checker.getTypeFromTypeNode(n.type);
      const from = typeOf(skipOuter(n.expression));
      if (isAny(from)) lose(asks(to));
      else {
        const has = holds(from);
        lose(holds(to).filter((m) => !has.includes(m)));
        meets(from, to);
      }
    }
    // `function up(c: QueryCtx): QueryCtx; function up(c: any): any { … }`: what the body gives, for what each of the others says.
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.body) {
      const by = checker.getSignatureFromDeclaration(n);
      for (const d of (n.name && checker.getSymbolAtLocation(n.name)?.declarations) ?? []) {
        const says = d !== n && isFnNode(d) && !d.body ? checker.getSignatureFromDeclaration(d) : undefined;
        if (by && says) meets(checker.getReturnTypeOfSignature(by), checker.getReturnTypeOfSignature(says));
      }
    }
    if (ts.isTypePredicateNode(n)) lose(n.type ? asks(checker.getTypeFromTypeNode(n.type)) : []);
    // What a package gives.
    if ((ts.isCallExpression(n) && n.expression.kind !== ts.SyntaxKind.SuperKeyword) || ts.isNewExpression(n)) {
      // (`new Triggers<DataModel>()`: a class that writes no constructor.)
      const by = checker.getResolvedSignature(n)?.declaration ?? (ts.isNewExpression(n) ? classAt(n.expression) : undefined);
      if (!by || (!a.inProject(by) && !isConvex(by))) lose(fits(typeOf(n)));
      // (`as<R>(value)`: what the call says it gives, that nothing it is given has.)
      const isOpen = !by || (!isConvex(by) && (!a.inProject(by) || !!(by as ts.SignatureDeclaration).typeParameters?.length));
      const gives = isOpen ? asks(typeOf(n)) : [];
      if (gives.length) {
        const callee = skipOuter(n.expression);
        const from = [...(n.arguments ?? []), ...(ts.isPropertyAccessExpression(callee) ? [callee.expression] : [])].map((x) => typeOf(ts.isSpreadElement(x) ? x.expression : x));
        lose(gives.filter((m) => !from.some((t) => !isAny(t) && asks(t).includes(m))));
      }
      n.arguments?.forEach((e, at) => {
        if (ts.isSpreadElement(e)) lose(isAny(typeOf(e.expression)) ? askedAfter(n, at) : []);
        else {
          given(e, askedOf(n, at));
          // (`handler(ctx)` of a `(ctx: Ctx) => …` whose `Ctx` is known there.)
          given(e, checker.getContextualType(e));
        }
      });
    }
    if (isPosition(n)) given(n, checker.getContextualType(n));
    // `[c] = all`, `for (c of all)`
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isArrayLiteralExpression(n.left) || ts.isObjectLiteralExpression(n.left))) meets(typeOf(n.right), typeOf(n.left));
    if (ts.isForOfStatement(n) && !ts.isVariableDeclarationList(n.initializer)) {
      const all = typeOf(n.expression);
      const each = isAny(all) ? all : (all.getNumberIndexType() ?? argumentsOf(all)[0]);
      if (each) meets(each, typeOf(n.initializer));
      else lose(asks(typeOf(n.initializer)));
    }
    ts.forEachChild(n, visit);
  };
  /** The class of Convex's that a name is: not a variable that is said to have one (`const T: typeof Triggers = other`). */
  const classAt = (e: ts.Expression): ts.ClassDeclaration | undefined => {
    const x = skipOuter(e);
    const by = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(x) ? x.name : x);
    return (by && by.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(by) : by)?.declarations?.find((d): d is ts.ClassDeclaration => ts.isClassDeclaration(d) && isConvex(d));
  };
  /** The names that the parameters from `at` on ask for. */
  const askedAfter = (call: ts.CallExpression | ts.NewExpression, at: number): readonly string[] => {
    const by = checker.getResolvedSignature(call)?.declaration;
    return by && a.inProject(by) && !ts.isJSDocSignature(by) ? by.parameters.slice(at).flatMap((p) => [...asks(typeOf(p))]) : [];
  };
  a.eachFile((sf) => ts.forEachChild(sf, visit));
  return names;
}
