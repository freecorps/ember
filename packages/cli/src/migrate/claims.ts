// What is done once in a transaction, by what the app marks as done: an object that its builder puts on the ctx, a `Set` in it of
// what is taken, and a flag.
//
//     if (run.queued.has(key)) return;
//     run.queued.add(key);
//     ...
//     if (run.started) return;
//     run.started = true;
//     await ctx.scheduler.runAfter(0, internal.shelf.sort, {});
//
// It is asked and marked with nothing between, so of all that come to it, in any order, one goes on, and the others leave it to
// that one. Only these two forms, and the same by `if (!run.started) { run.started = true; ... }`: what reads the mark in
// another way may do one thing or another by who came first.

import ts from "typescript";
import { skipOuter } from "./analyze.ts";

/** `run.queued`, `run?.queued`, `ctx.run.queued`: a member, by names from a variable on. */
const isPath = (e: ts.Expression): e is ts.PropertyAccessExpression => {
  if (!ts.isPropertyAccessExpression(e) || !ts.isIdentifier(e.name)) return false;
  const of = skipOuter(e.expression);
  return ts.isIdentifier(of) || isPath(of);
};
const textOf = (e: ts.Expression): string => {
  const x = skipOuter(e);
  return ts.isPropertyAccessExpression(x) ? `${textOf(x.expression)}.${x.name.text}` : x.getText();
};
/** The `Set` or the flag that is asked of or marked, and for a `Set` the name of what is taken. */
interface Mark {
  on: ts.PropertyAccessExpression;
  key?: string;
}
const markOf = (e: ts.Expression, method: "has" | "add"): Mark | undefined => {
  const x = skipOuter(e);
  if (!ts.isCallExpression(x)) return undefined;
  const callee = skipOuter(x.expression);
  const key = x.arguments.length === 1 ? x.arguments[0]! : undefined;
  if (!key || !ts.isIdentifier(key) || !ts.isPropertyAccessExpression(callee) || callee.name.text !== method) return undefined;
  const on = skipOuter(callee.expression);
  return isPath(on) ? { on, key: key.text } : undefined;
};
const setOf = (s: ts.Statement | undefined): Mark | undefined => {
  const e = s && ts.isExpressionStatement(s) ? skipOuter(s.expression) : undefined;
  if (!e || !ts.isBinaryExpression(e)) return e && markOf(e, "add");
  const on = skipOuter(e.left);
  return e.operatorToken.kind === ts.SyntaxKind.EqualsToken && skipOuter(e.right).kind === ts.SyntaxKind.TrueKeyword && isPath(on) ? { on } : undefined;
};
const isBareReturn = (s: ts.Statement): boolean => (ts.isBlock(s) ? s.statements.length === 1 && isBareReturn(s.statements[0]!) : ts.isReturnStatement(s) && !s.expression);

/** What an `if` takes, and marks as taken next: what is asked of, and what is marked. Undefined for any other `if`. */
function takes(s: ts.IfStatement): { asked: Mark; marked: Mark } | undefined {
  if (s.elseStatement) return undefined;
  let e = skipOuter(s.expression);
  let marks: ts.Statement | undefined;
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
    e = skipOuter(e.operand);
    marks = ts.isBlock(s.thenStatement) ? s.thenStatement.statements[0] : undefined;
  } else if (isBareReturn(s.thenStatement) && ts.isBlock(s.parent)) marks = s.parent.statements[s.parent.statements.indexOf(s) + 1];
  const marked = setOf(marks);
  const asked = marked && (marked.key === undefined ? (isPath(e) ? { on: e } : undefined) : markOf(e, "has"));
  return asked && marked && asked.key === marked.key && textOf(asked.on) === textOf(marked.on) ? { asked, marked } : undefined;
}
/** The `if` by which `on`, `run.queued` or `run.started`, is taken: of where it is asked, and of where it is marked. */
export function claimOf(on: ts.Expression): ts.IfStatement | undefined {
  const x = skipOuter(on);
  let s: ts.Node = x;
  while (!ts.isStatement(s)) {
    s = s.parent;
    if (!s || ts.isSourceFile(s) || ts.isFunctionLike(s)) return undefined;
  }
  let by: ts.Node | undefined = s;
  if (ts.isExpressionStatement(s) && ts.isBlock(s.parent)) {
    const at = s.parent.statements.indexOf(s);
    by = at ? s.parent.statements[at - 1] : s.parent.parent;
  }
  if (!by || !ts.isIfStatement(by)) return undefined;
  const of = takes(by);
  return of && (of.asked.on === x || of.marked.on === x) ? by : undefined;
}
