// Which ctx is the function's own (#238): `ctx.db.get(id)` is synchronous in Ember because `ctx` is the one Ember
// made. A helper called with `{ ...ctx, db: guarded }` reads through the app's own object, whose methods may wait: the
// calls through that parameter are then calls like any other, and keep their `await`.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, LOGICAL, skipOuter } from "./analyze.ts";

/** The members of a ctx whose calls the codemod makes synchronous. */
const MEMBERS = ["db", "auth", "storage", "scheduler", "runQuery", "runMutation", "meta"];

/** The parameters (their symbols) that may be given a ctx, or a member of one, that the app made itself. */
export function replacedCtx(a: Analysis): Set<ts.Symbol> {
  const out = new Set<ts.Symbol>();
  const seen = new Set<ts.Node>();
  const name = (n: ts.ObjectLiteralElementLike) => (n.name && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) ? n.name.text : undefined);
  /** Whether an object literal is a ctx with a member of its own in place of Ember's. */
  const replaces = (o: ts.ObjectLiteralExpression): boolean =>
    o.properties.some((p) => {
      const k = name(p);
      if (!k || !MEMBERS.includes(k)) return false;
      const v = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
      const path = v && (ts.isShorthandPropertyAssignment(p) ? shorthand(p) : a.ctxPath(v));
      return !(path?.length === 2 && path[0] === "ctx" && path[1] === k);
    }) && (o.properties.some((p) => ts.isSpreadAssignment(p) && a.ctxPath(p.expression)?.length === 1) || o.properties.every((p) => MEMBERS.includes(name(p) ?? "")) || isArgument(o));
  const shorthand = (p: ts.ShorthandPropertyAssignment) => {
    const s = a.symbolOf(p);
    return s && a.roots.get(s);
  };
  const isArgument = (n: ts.Expression): boolean => {
    const p = outer(n);
    return ts.isCallExpression(p.parent) && p.parent.arguments.includes(p);
  };
  const outer = (n: ts.Expression): ts.Expression => {
    let x: ts.Node = n;
    while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isSatisfiesExpression(x.parent) || ts.isNonNullExpression(x.parent) || ts.isTypeAssertionExpression(x.parent) || ts.isAwaitExpression(x.parent) || (ts.isConditionalExpression(x.parent) && x.parent.condition !== x) || (ts.isBinaryExpression(x.parent) && LOGICAL.has(x.parent.operatorToken.kind))) x = x.parent;
    return x as ts.Expression;
  };
  /** Where a replaced ctx (or member) goes from here: a variable, a return, an argument, another object. */
  const flow = (from: ts.Expression): void => {
    const x = outer(from);
    if (seen.has(x)) return;
    seen.add(x);
    const p = x.parent;
    if (ts.isVariableDeclaration(p) && p.initializer === x) names(p.name);
    else if (ts.isCallExpression(p) && p.arguments.includes(x)) {
      const at = p.arguments.indexOf(x);
      const callee = skipOuter(p.expression);
      const f = a.functionOf(callee);
      for (const n of f ? [f] : a.mayRun(callee)) {
        const fn = isFnNode(n) ? n : a.fnOfDecl(n as ts.Declaration);
        if (fn?.parameters[at]) names(fn.parameters[at].name);
      }
    } else if (ts.isSpreadAssignment(p)) flow(p.parent);
    else if ((ts.isPropertyAssignment(p) && p.initializer === x) || ts.isShorthandPropertyAssignment(p)) flow(p.parent as ts.ObjectLiteralExpression);
    else if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) {
      let f: ts.Node = p;
      while (f && !isFnNode(f)) f = f.parent;
      for (const r of f ? (a.refsTo(f as FnNode) ?? []) : []) {
        const callee = ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r;
        if (ts.isCallExpression(callee.parent) && callee.parent.expression === callee) flow(callee.parent);
      }
    }
  };
  const names = (n: ts.BindingName): void => {
    if (!ts.isIdentifier(n)) {
      for (const el of n.elements) if (!ts.isOmittedExpression(el)) names(el.name);
      return;
    }
    const s = a.symbolOf(n);
    if (!s || out.has(s)) return;
    out.add(s);
    let scope: ts.Node = n;
    while (scope.parent && !isFnNode(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
    const visit = (r: ts.Node): void => {
      if (ts.isIdentifier(r) && r !== n && r.text === n.text) {
        if (ts.isShorthandPropertyAssignment(r.parent) ? a.symbolOf(r.parent) === s : a.symbolOf(r) === s) flow(r);
      }
      ts.forEachChild(r, visit);
    };
    visit(scope);
  };
  // `ctx.db = guarded`: from there on, and in what was handed the same object.
  for (const e of a.reach.writtenTo(MEMBERS)) {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) && a.ctxPath(x)?.length === 1 ? a.declOf(x) : undefined;
    if (d && (ts.isParameter(d) || ts.isVariableDeclaration(d))) names(d.name);
  }
  for (const o of a.reach.objects(MEMBERS)) if (replaces(o)) flow(o);
  return out;
}
