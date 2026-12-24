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
const CONVEX = /\/(node_modules\/(convex|convex-helpers|@convex-dev\/[^/]+)|_generated)\//;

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
  /** The same, of what it has in it too: `{ ctx: QueryCtx; ids: ItemId[] }`. */
  const holding = new Map<ts.Type, readonly string[]>();
  const holds = (t: ts.Type, depth = 0): readonly string[] => {
    const known = holding.get(t);
    if (known || depth > 3) return known ?? [];
    holding.set(t, []);
    const inside = typesOf(t).flatMap((x) => (x.flags & ts.TypeFlags.Object ? checker.getPropertiesOfType(x).filter((p) => p.declarations?.some((d) => a.inProject(d))) : []));
    const out = [...new Set([...fits(t), ...inside.flatMap((p) => holds(checker.getTypeOfSymbol(p), depth + 1))])];
    holding.set(t, out);
    return out;
  };
  const isConvex = (d: ts.Node): boolean => CONVEX.test(d.getSourceFile().fileName);
  /** Whether what a type has under a name is Convex's, or is where it is written in the app, which is looked at there. */
  const isKnown = (t: ts.Type, name: string): boolean =>
    typesOf(t).every((x) => {
      const by = checker.getPropertyOfType(x, name)?.declarations;
      return !!by?.length && by.every((d) => isConvex(d) || (a.inProject(d) && (ts.isPropertySignature(d) || ts.isMethodSignature(d) || ts.isPropertyAssignment(d))));
    });
  const typeOf = (e: ts.Node): ts.Type => checker.getTypeAtLocation(e);
  const lose = (which: Iterable<string>): void => {
    for (const m of [...which]) names.delete(m);
  };

  /** A value where one with such a member is asked for. */
  const given = (e: ts.Expression, to: ts.Type | undefined): void => {
    if (!to) return;
    const asked = holds(to);
    if (asked.length) {
      const t = typeOf(e);
      if (isAny(t)) lose(asked);
      else if (!isNothing(t)) lose(fits(to).filter((m) => !isKnown(t, m)));
    }
    // (`list.map(labelsOf)` of an `any[]`.)
    const x = skipOuter(e);
    if (!(isFnNode(x) || ts.isIdentifier(x) || ts.isPropertyAccessExpression(x))) return;
    const calls = checker.getSignaturesOfType(checker.getNonNullableType(to), ts.SignatureKind.Call);
    if (!calls.length) return;
    for (const f of checker.getSignaturesOfType(typeOf(x), ts.SignatureKind.Call))
      f.parameters.forEach((p, at) => {
        const which = holds(checker.getTypeOfSymbol(p));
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
      if (key !== undefined) lose(checker.getPropertyOfType(t, key)?.declarations?.some(isConvex) ? names : [key]);
      else if (isAny(t)) lose(isNew(a, n.expression) ? [] : names);
      else lose(fits(t));
    }
    if (ts.isCallExpression(n) && n.arguments[0] && writes(n)) {
      const t = typeOf(n.arguments[0]);
      lose(isAny(t) ? (isNew(a, n.arguments[0]) ? [] : names) : fits(t));
    }
    // A type that the app says a value has.
    if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) {
      const to = checker.getTypeFromTypeNode(n.type);
      const from = typeOf(skipOuter(n.expression));
      const has = isAny(from) ? [] : holds(from);
      lose(holds(to).filter((m) => !has.includes(m)));
      if (!isAny(from)) lose(fits(to).filter((m) => !isKnown(from, m)));
    }
    if (ts.isTypePredicateNode(n)) lose(n.type ? holds(checker.getTypeFromTypeNode(n.type)) : []);
    // What a package gives.
    if ((ts.isCallExpression(n) && n.expression.kind !== ts.SyntaxKind.SuperKeyword) || ts.isNewExpression(n)) {
      const by = checker.getResolvedSignature(n)?.declaration;
      if (!by || (!a.inProject(by) && !isConvex(by))) lose(fits(typeOf(n)));
      n.arguments?.forEach((e, at) => {
        if (ts.isSpreadElement(e)) lose(isAny(typeOf(e.expression)) ? askedAfter(n, at) : []);
        else given(e, askedOf(n, at));
      });
    }
    if (isPosition(n)) given(n, checker.getContextualType(n));
    ts.forEachChild(n, visit);
  };
  /** The names that the parameters from `at` on ask for. */
  const askedAfter = (call: ts.CallExpression | ts.NewExpression, at: number): readonly string[] => {
    const by = checker.getResolvedSignature(call)?.declaration;
    return by && a.inProject(by) && !ts.isJSDocSignature(by) ? by.parameters.slice(at).flatMap((p) => [...holds(typeOf(p))]) : [];
  };
  a.eachFile((sf) => ts.forEachChild(sf, visit));
  return names;
}
