// `await ctx.storage.get(id)` in an action (`ember migrate convex`). Convex gives a `Blob`. Ember gives a `StoredFile`, whose bytes are still to
// come: `size`, `text()`, `arrayBuffer()`, `body`, and `blob()` for the rest (`type`, `slice()`, `stream()`, a `Response` or a form that is
// given it). Where a place does no more than what both have, once, it stays. Everywhere else it gets the `Blob`, which it had.
import ts from "typescript";
import { type Analysis, isFnNode, outerOf, skipOuter } from "./analyze.ts";
import { usesOf } from "./builders.ts";

/** Both have them, and read the bytes: a `StoredFile` once, a `Blob` as often as it is asked. */
const READS = new Set(["text", "arrayBuffer"]);
const SAME = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

/** Whether the call is `ctx.storage.get(id)`, which only an action has. */
export function isStorageGet(a: Analysis, call: ts.CallExpression): boolean {
  const callee = skipOuter(call.expression);
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "get" && call.arguments.length === 1 && isStorage(a, callee.expression);
}
/** `ctx.storage`, `const { storage } = ctx`, or by its type. */
function isStorage(a: Analysis, e: ts.Expression): boolean {
  const x = skipOuter(e);
  if (a.checker.getTypeAtLocation(x).symbol?.name === "StorageActionWriter") return true;
  if (ts.isPropertyAccessExpression(x)) return x.name.text === "storage" && isActionCtx(a, x.expression);
  if (!ts.isIdentifier(x)) return false;
  const init = a.constInit(x);
  if (init) return isStorage(a, init);
  const d = a.declOf(x);
  if (!d || !ts.isBindingElement(d) || (d.propertyName ?? d.name).getText() !== "storage") return false;
  const from = d.parent.parent;
  return ts.isParameter(from) ? isCtxParameter(a, from) : ts.isVariableDeclaration(from) && !!from.initializer && isActionCtx(a, from.initializer);
}
function isActionCtx(a: Analysis, e: ts.Expression): boolean {
  const x = skipOuter(e);
  if (!ts.isIdentifier(x)) return false;
  const d = a.declOf(x);
  return !!d && ts.isParameter(d) && isCtxParameter(a, d);
}
/** The `ctx` of an action's handler, or of a helper: by its type, or its name where that says nothing. */
function isCtxParameter(a: Analysis, d: ts.ParameterDeclaration): boolean {
  if (d.type && d.type.kind !== ts.SyntaxKind.AnyKeyword) return /ActionCtx/.test(d.type.getText()) || a.checker.getTypeAtLocation(d).symbol?.name === "GenericActionCtx";
  if (ts.isIdentifier(d.name) && d.name.text === "ctx") return true;
  const f = d.parent;
  if (!isFnNode(f) || f.parameters[0] !== d) return false;
  for (let p: ts.Node = f.parent, i = 0; i < 4; p = p.parent, i++) {
    if (ts.isCallExpression(p)) return (a.builderKind(p.expression) === "action" || a.importOf(p.expression)?.name === "httpAction") && a.handlerOf(p) === f;
  }
  return false;
}
/** Whether all that is done with what the call gives is the same on a `StoredFile`. */
export function isStoredFileEnough(a: Analysis, call: ts.CallExpression): boolean {
  const got = outerOf(call);
  if (!ts.isAwaitExpression(got.parent)) return false;
  let reads = 0;
  /** `home`: what runs once for each file, the function or the loop that it is taken in. */
  const fits = (x: ts.Node, home: ts.Node | undefined, isName: boolean): boolean => {
    const at = outerOf(x);
    const p = at.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === at) {
      if (p.name.text === "size") return !ts.isDeleteExpression(p.parent);
      const by = outerOf(p).parent;
      return READS.has(p.name.text) && ts.isCallExpression(by) && by.expression === outerOf(p) && around(p) === home && ++reads === 1;
    }
    if (ts.isPrefixUnaryExpression(p)) return p.operator === ts.SyntaxKind.ExclamationToken;
    if (ts.isIfStatement(p) || ts.isExpressionStatement(p)) return true;
    if (ts.isConditionalExpression(p)) return p.condition === at;
    if (ts.isBinaryExpression(p)) return SAME.has(p.operatorToken.kind) || (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && p.left === at);
    if (isName || !ts.isVariableDeclaration(p) || !ts.isIdentifier(p.name) || !(p.parent.flags & ts.NodeFlags.Const)) return false;
    const st = p.parent.parent;
    if (ts.isVariableStatement(st) && st.modifiers?.length) return false;
    return usesOf(a, p.name)?.every((u) => ts.isTypeQueryNode(u.parent) || fits(u, home, true)) ?? false;
  };
  return fits(got.parent, around(got), false);
}
/** The function or the loop that `n` is in. */
function around(n: ts.Node): ts.Node | undefined {
  let p: ts.Node | undefined = n.parent;
  while (p && !isFnNode(p) && !ts.isIterationStatement(p, false)) p = p.parent;
  return p;
}
