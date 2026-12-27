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
// Or merged by a key, in a `Map` of it, by one function that does nothing else by whether it was there:
//
//     const before = run.waiting.get(key);
//     if (!before) { run.waiting.set(key, { ...input }); return true; }
//     run.waiting.set(key, { ...before, scope: wider(before.scope, input.scope) });
//     return true;
//
// The first is asked and marked with nothing between, so of all that come to it, in any order, one goes on, and the others leave it to
// that one. Of the second all go on in the same way, and the last of a key has what all of them put there. Only these forms, and the same by `if (!run.started) { run.started = true; ... }`: what reads the mark in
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
/** What a function gives back at the end: `return true;`, `return;`, or nothing. Undefined for another value, or no end. */
const endOf = (all: readonly ts.Statement[]): string | undefined => {
  const [s, ...more] = all;
  if (more.length) return undefined;
  if (!s) return "";
  if (!ts.isReturnStatement(s)) return undefined;
  const e = s.expression && skipOuter(s.expression);
  return !e ? "" : [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind) ? e.getText() : undefined;
};
/** `return;`, or `return null;` in a function that gives nothing else back, wherever it ends. */
const isBareReturn = (s: ts.Statement): boolean => {
  if (ts.isBlock(s)) return s.statements.length === 1 && isBareReturn(s.statements[0]!);
  const gives = ts.isReturnStatement(s) ? endOf([s]) : undefined;
  if (!gives) return gives === "";
  let f: ts.Node = s;
  while (!ts.isFunctionLike(f)) f = f.parent;
  const body = "body" in f && f.body && ts.isBlock(f.body as ts.Node) ? (f.body as ts.Block) : undefined;
  const isSame = (n: ts.Node): boolean => ts.isFunctionLike(n) || ts.isClassLike(n) || (ts.isReturnStatement(n) ? endOf([n]) === gives : !ts.forEachChild(n, (y) => !isSame(y) || undefined));
  return !!body && endOf(body.statements.slice(-1)) === gives && isSame(body);
};
/** `run.started = true;` of `if (run) run.started = true;`: there is no mark where there is no `run`. */
const inGuard = (s: ts.Statement | undefined): ts.Statement | undefined => {
  if (!s || !ts.isIfStatement(s) || s.elseStatement) return s;
  const then = ts.isBlock(s.thenStatement) ? (s.thenStatement.statements.length === 1 ? s.thenStatement.statements[0]! : undefined) : s.thenStatement;
  const by = skipOuter(s.expression);
  const mark = ts.isIdentifier(by) && then ? setOf(then) : undefined;
  return mark && textOf(mark.on).startsWith(`${by.getText()}.`) ? then : s;
};

/** What an `if` takes, and marks as taken next: what is asked of, and what is marked. Undefined for any other `if`. */
function takes(s: ts.IfStatement): { asked: Mark; marked: Mark } | undefined {
  if (s.elseStatement) return undefined;
  let e = skipOuter(s.expression);
  let marks: ts.Statement | undefined;
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
    e = skipOuter(e.operand);
    marks = ts.isBlock(s.thenStatement) ? s.thenStatement.statements[0] : undefined;
  } else if (isBareReturn(s.thenStatement) && ts.isBlock(s.parent)) marks = s.parent.statements[s.parent.statements.indexOf(s) + 1];
  const marked = setOf(inGuard(marks));
  const asked = marked && (marked.key === undefined ? (isPath(e) ? { on: e } : undefined) : markOf(e, "has"));
  return asked && marked && asked.key === marked.key && textOf(asked.on) === textOf(marked.on) ? { asked, marked } : undefined;
}
/** `run.waiting.set(key, { ... })`, where `before` is only copied, or read by a member. */
const putOf = (s: ts.Statement | undefined, before: string): Required<Mark> | undefined => {
  const x = s && ts.isExpressionStatement(s) ? skipOuter(s.expression) : undefined;
  const callee = x && ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
  if (!x || !ts.isCallExpression(x) || !callee || !ts.isPropertyAccessExpression(callee) || callee.name.text !== "set" || x.arguments.length !== 2) return undefined;
  const [key, value] = [x.arguments[0]!, skipOuter(x.arguments[1]!)];
  const on = skipOuter(callee.expression);
  if (!ts.isIdentifier(key) || !isPath(on) || !ts.isObjectLiteralExpression(value)) return undefined;
  const isKept = (n: ts.Node): boolean => ts.isFunctionLike(n) || !!ts.forEachChild(n, (y) => {
    if (!ts.isIdentifier(y) || y.text !== before) return isKept(y) || undefined;
    const isName = (ts.isPropertyAccessExpression(n) && n.name === y) || (ts.isPropertyAssignment(n) && n.name === y);
    return isName || (ts.isPropertyAccessExpression(n) && n.expression === y) || (ts.isSpreadAssignment(n) && n.parent === value) ? undefined : true;
  });
  return isKept(value) ? undefined : { on, key: key.text };
};
/** What is merged by a key: the `if (!before)` of it, and the three places that name the `Map`. */
function merges(s: ts.Statement): { by: ts.IfStatement; on: readonly ts.Expression[] } | undefined {
  const isThen = ts.isBlock(s.parent) && ts.isIfStatement(s.parent.parent) && s.parent.parent.thenStatement === s.parent;
  const at = isThen ? s.parent.parent as ts.IfStatement : s;
  const body = at.parent;
  if (!ts.isBlock(body) || !ts.isFunctionLike(body.parent) || ts.getCombinedModifierFlags(body.parent as ts.Declaration) & ts.ModifierFlags.Async || ("asteriskToken" in body.parent && body.parent.asteriskToken)) return undefined;
  const all = body.statements;
  const by = all.indexOf(at) + (isThen ? 0 : ts.isVariableStatement(s) ? 1 : -1);
  const [first, next, last] = [all[by - 1], all[by], all[by + 1]];
  if (!first || !next || !ts.isIfStatement(next) || next.elseStatement || !ts.isBlock(next.thenStatement) || !ts.isVariableStatement(first) || !(first.declarationList.flags & ts.NodeFlags.Const)) return undefined;
  const [d, ...more] = first.declarationList.declarations;
  const x = d?.initializer && skipOuter(d.initializer);
  const callee = x && ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
  if (more.length || !d || !ts.isIdentifier(d.name) || !x || !ts.isCallExpression(x) || !callee || !ts.isPropertyAccessExpression(callee) || callee.name.text !== "get" || x.arguments.length !== 1) return undefined;
  const [on, key, before] = [skipOuter(callee.expression), x.arguments[0]!, d.name.text];
  const e = skipOuter(next.expression);
  if (!ts.isPrefixUnaryExpression(e) || e.operator !== ts.SyntaxKind.ExclamationToken || !ts.isIdentifier(skipOuter(e.operand)) || skipOuter(e.operand).getText() !== before) return undefined;
  const [none, some] = [putOf(next.thenStatement.statements[0], before), putOf(last, before)];
  const [one, other] = [endOf(next.thenStatement.statements.slice(1)), endOf(all.slice(by + 2))];
  // (`{ set; }` alone would go on to the other `set`.)
  if (!none || !some || next.thenStatement.statements.length < 2 || one === undefined || one !== other || !ts.isIdentifier(key) || !isPath(on)) return undefined;
  return [none, some].every((y) => y.key === key.text && textOf(y.on) === textOf(on)) ? { by: next, on: [on, none.on, some.on] } : undefined;
}
/** The name of the `Set` or the flag that what is done once is marked in: `started`. Undefined of what is merged by a key. */
export const markedBy = (by: ts.Node): string | undefined => (ts.isIfStatement(by) ? takes(by)?.asked.on.name.text : undefined);
/** Whether it is what is merged by a key, and not what is done once. */
export const isMerge = (by: ts.Node): boolean => ts.isIfStatement(by) && !takes(by);
/** The `if` by which `on`, `run.queued` or `run.started`, is taken: of where it is asked, and of where it is marked. */
export function claimOf(on: ts.Expression): ts.IfStatement | undefined {
  const x = skipOuter(on);
  let s: ts.Node = x;
  while (!ts.isStatement(s)) {
    s = s.parent;
    if (!s || ts.isSourceFile(s) || ts.isFunctionLike(s)) return undefined;
  }
  const merge = merges(s);
  if (merge?.on.includes(x)) return merge.by;
  const guard = ts.isBlock(s.parent) ? s.parent.parent : s.parent;
  if (ts.isIfStatement(guard) && inGuard(guard) === s) s = guard;
  let by: ts.Node | undefined = s;
  if ((ts.isExpressionStatement(s) || s === guard) && ts.isBlock(s.parent)) {
    const at = s.parent.statements.indexOf(s as ts.Statement);
    by = at ? s.parent.statements[at - 1] : s.parent.parent;
  }
  if (!by || !ts.isIfStatement(by)) return undefined;
  const of = takes(by);
  return of && (of.asked.on === x || of.marked.on === x) ? by : undefined;
}
