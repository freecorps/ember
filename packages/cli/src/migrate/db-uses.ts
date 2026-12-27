// What the app does with a `db` besides calling its methods (`ember migrate convex`, #240). The one of `triggers.wrapDB(ctx)` is
// another object than `ctx.db` in Convex, with an `insert`, a `patch`, a `replace` and a `delete` of its own. In Ember triggers
// fire on `ctx.db` itself, so there is one: what is set on it is there for both, and `===`, a `WeakSet` or a `Map` cannot tell
// them apart. No copy would do: its methods would be the same functions. So each such use is named, and the app decides.
//
// A short list of what is plain, and the rest is named, never followed further: a method called on it, also through a constant; a
// name whose every use is plain; a parameter of a function of the app whose every use is plain; the helpers of convex-helpers that only
// read through it. Put anywhere else (a member, a setter, a list, what a function answers, a class, a package) it is named there. What
// starts it is every member `db` or `innerDb`, of any object. Not seen: what a package does with the `ctx` it is given, and a `ctx`
// read as a list, or by a key that is not known, when nothing there says it is a `ctx`.

import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, keyOf, norm, outerOf, paramsOf, skipOuter, usesArguments } from "./analyze.ts";
import { appStates } from "./builders.ts";
import { argumentAt, isWritten } from "./real-ctx.ts";
import { isOwn, isTest } from "./references.ts";

/** The members of Convex's `db`: each may be one more thing that is not the same there. */
const METHODS = new Set(["get", "query", "insert", "patch", "replace", "delete", "normalizeId", "system"]);
/** What any object or function has, and may give the `db` itself, or change it. (Another name is of no `db`, until it is written: that is named.) */
const INHERITED = new Set(["then", "catch", "finally", "bind", "call", "apply", "constructor", "valueOf", "isPrototypeOf", "__proto__", "__defineGetter__", "__defineSetter__"]);
const SAME = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
/** The modules of convex-helpers that read through the `db` they are given, and keep it for nothing else. (rowLevelSecurity: the second
 * argument; the first is a `ctx`, which the app's rules get.) */
const READS = /^convex-helpers\/(validators|server\/(relationships|pagination|stream))(\.js)?$/;
const RULED = /^convex-helpers\/server\/rowLevelSecurity(\.js)?$/;
/** `d ??= x`, `d ||= x`: written, and what it gives may be `d` itself. */
const isKept = (x: ts.Node): boolean => ts.isBinaryExpression(x.parent) && x.parent.left === x && (x.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken || x.parent.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken);
const ROOTS = ["db", "innerDb"];

type Member = ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.BindingElement | ts.PropertyAssignment | ts.ShorthandPropertyAssignment | ts.CallExpression | ts.SetAccessorDeclaration;

/** The places where a `db` is changed, compared, or put where it is not followed. */
export function strayDbUses(a: Analysis): ts.Node[] {
  const stray = new Set<ts.Node>();
  const seen = new Set<ts.Node>();
  const queue: ts.Expression[] = [];
  const handed = new Set(a.triggerRegistrations.flatMap((r) => (r.fn && a.innerDb.uses(r.fn)?.handed) || []));

  const use = (e: ts.Expression): void => {
    const x = outerOf(e) as ts.Expression;
    if (seen.has(x)) return;
    seen.add(x);
    queue.push(x);
  };
  /** A name of it: a constant, a variable, a parameter. What is put in a variable later is named there. */
  const bind = (name: ts.BindingName): void => {
    if (seen.has(name)) return;
    seen.add(name);
    if (ts.isIdentifier(name)) {
      if (a.references.exposed(name.parent)) stray.add(name);
      for (const r of a.references.of(name.parent)) if (r !== name && (!isWritten(outerOf(r)) || isKept(outerOf(r))) && !ts.isTypeQueryNode(r.parent)) use(r);
      return;
    }
    for (const el of name.elements) {
      if (ts.isOmittedExpression(el)) continue;
      const k = ts.isArrayBindingPattern(name) || el.dotDotDotToken ? undefined : memberOf(a, el);
      if (k === undefined) stray.add(el);
      else if (METHODS.has(k)) bind(el.name);
    }
  };
  /** What a call gives to a function of the app, one that its name says: a declaration, or a constant. */
  const give = (call: ts.CallExpression, i: number): void => {
    const callee = skipOuter(call.expression);
    const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? a.declOf(ts.isIdentifier(callee) ? callee : callee.name) : undefined;
    const isNamed = !!d && (ts.isFunctionDeclaration(d) || (ts.isVariableDeclaration(d) && !!d.initializer && !!(ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) && isFnNode(skipOuter(d.initializer))));
    const fns = isNamed ? a.callers.records.calledAt(callee) : undefined;
    if (!fns?.length || (ts.isFunctionDeclaration(d!) && a.references.of(d).some((r) => isWritten(outerOf(r))))) return void stray.add(call);
    for (const fn of fns) {
      const ps = paramsOf(fn as FnNode);
      if (!(fn as FnNode).body || usesArguments(fn as FnNode) || ps.slice(0, i + 1).some((y) => y.dotDotDotToken) || call.arguments.slice(0, i).some(ts.isSpreadElement)) stray.add(call);
      else if (ps[i]) bind(ps[i].name);
    }
  };

  const follow = (x: ts.Expression): void => {
    const p = x.parent;
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) {
      const name = memberOf(a, p);
      const y = outerOf(p) as ts.Expression;
      if (name === undefined || isWritten(y)) return void stray.add(name === undefined ? p : y.parent);
      if (METHODS.has(name)) return use(y);
      // (`db.insert.bind(db)` is the method as it was.)
      const call = y.parent;
      if (INHERITED.has(name) && !(ts.isCallExpression(call) && call.expression === y && isOwnThis(a, x, call.arguments[0]))) stray.add(call);
      return;
    }
    if (isKept(x)) return use(p as ts.Expression);
    // (`validate(v.id("books"), id, { db: ctx.db })`)
    const o = (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && outerOf(p.parent).parent;
    if (o && ts.isCallExpression(o) && READS.test(a.importOf(skipOuter(o.expression))?.module ?? "")) return;
    if (isWritten(x)) return; // (`ctx.db = other`: that `ctx` is a copy, rewrite.ts)
    if (ts.isCallExpression(p)) {
      if (p.expression === x) return;
      const callee = skipOuter(p.expression);
      if (ts.isPropertyAccessExpression(callee) && isOwnThis(a, skipOuter(callee.expression), x)) return;
      const from = a.importOf(callee)?.module ?? "";
      return READS.test(from) || (RULED.test(from) && p.arguments[1] === x) ? undefined : give(p, p.arguments.indexOf(x));
    }
    if ((ts.isVariableDeclaration(p) || ts.isBindingElement(p) || (ts.isParameter(p) && !ts.isParameterPropertyDeclaration(p, p.parent))) && p.initializer === x) return bind(p.name);
    if (ts.isConditionalExpression(p)) return p.condition === x ? undefined : use(p);
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (SAME.has(op) && isPlain(p.left === x ? p.right : p.left)) return;
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken || (op === ts.SyntaxKind.AmpersandAmpersandToken && p.right === x)) return use(p);
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return;
    }
    if (ts.isExpressionStatement(p) || ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isIfStatement(p)) return;
    // (`note({ db: ctx.innerDb, scheduler: ctx.scheduler })` in a trigger, to a function that was read whole: inner-db.ts)
    if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && handed.has(p)) return;
    stray.add(p);
  };

  for (const { n, name } of membersOf(a)) {
    if (ts.isSetAccessor(n) || (ts.isCallExpression(n) && /defineProperty$/.test(n.expression.getText()))) stray.add(n);
    else if (ts.isBindingElement(n)) {
      const from = n.parent.parent;
      if (name !== undefined || ((ts.isVariableDeclaration(from) || ts.isParameter(from)) && isOfDb(a, from))) bind(n.name);
    } else if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) stray.add(n);
    else if (ts.isCallExpression(n) ? name !== undefined || mayHaveDb(a, n.arguments[0]!) : name !== undefined ? !isData(a, n, name) : mayHaveDb(a, n.expression)) use(n);
  }
  for (let next = queue.pop(); next; next = queue.pop()) follow(next);
  return [...stray].sort((x, y) => a.where(x).localeCompare(a.where(y), "en", { numeric: true }));
}

/** `db.insert.bind(db)`, `db.insert.call(db, …)`: `method` is one of the very `db` it is given. */
function isOwnThis(a: Analysis, method: ts.Expression, given: ts.Expression | undefined): boolean {
  if (ts.isPropertyAccessExpression(method) && INHERITED.has(method.name.text)) method = skipOuter(method.expression);
  return !!given && ts.isPropertyAccessExpression(method) && METHODS.has(method.name.text) && method.expression.getText() === given.getText();
}
const textOf = (a: Analysis, e: ts.Expression): string | undefined => {
  const x = skipOuter(e);
  if (ts.isStringLiteralLike(x) || ts.isNumericLiteral(x)) return x.text;
  const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
  const is = init && skipOuter(init);
  return is && ts.isStringLiteralLike(is) ? is.text : undefined;
};
/** The name of the member that is read or taken; none when its key is computed, and is no constant. */
const memberOf = (a: Analysis, n: ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.BindingElement | ts.PropertyAssignment | ts.ShorthandPropertyAssignment): string | undefined => {
  if (ts.isPropertyAccessExpression(n)) return n.name.text;
  if (ts.isElementAccessExpression(n)) return textOf(a, n.argumentExpression);
  const name = (ts.isBindingElement(n) && n.propertyName) || n.name;
  return ts.isComputedPropertyName(name) ? textOf(a, name.expression) : keyOf(name);
};
/** What no object is equal to: `null`, `undefined`, a text, a number. */
const isPlain = (e: ts.Expression): boolean => {
  const x = skipOuter(e);
  return ts.isLiteralExpression(x) || [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(x.kind) || (ts.isIdentifier(x) && x.text === "undefined") || ts.isTypeOfExpression(x) || ts.isVoidExpression(x);
};
/** `CONFIG.db`, of a constant that has it written there, of texts and numbers, and that nothing but its members is asked of: no `db` gets there. */
function isData(a: Analysis, n: ts.PropertyAccessExpression | ts.ElementAccessExpression, name: string): boolean {
  const on = skipOuter(n.expression);
  const init = ts.isIdentifier(on) ? a.constInit(on) : undefined;
  const made = init && skipOuter(init);
  const d = made && outerOf(made).parent;
  if (!d || !ts.isObjectLiteralExpression(made) || !ts.isVariableDeclaration(d) || a.references.exposed(d)) return false;
  const isSo = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    return ts.isLiteralExpression(x) || (ts.isObjectLiteralExpression(x) && x.properties.every((p) => ts.isPropertyAssignment(p) && isSo(p.initializer)));
  };
  const all = made.properties.filter((p) => ts.isSpreadAssignment(p) || keyOf(p.name) === undefined || keyOf(p.name) === name);
  if (all.length !== 1 || !ts.isPropertyAssignment(all[0]!) || !isSo(all[0].initializer)) return false;
  return a.references.of(d).every((r) => {
    const m = outerOf(r).parent;
    return r === d.name || (ts.isPropertyAccessExpression(m) && !isWritten(outerOf(m)));
  });
}
/** Whether an object read by a computed key may be a `ctx`: by its name, its type, or what a call gives a parameter. */
function mayHaveDb(a: Analysis, e: ts.Expression, seen = new Set<ts.Node>()): boolean {
  const x = skipOuter(e);
  if (seen.has(x)) return false;
  seen.add(x);
  if (a.ctxPath(x)?.length === 1 || a.checker.getPropertyOfType(a.checker.getApparentType(a.checker.getTypeAtLocation(x)), "db")) return true;
  const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
  return !!d && (ts.isVariableDeclaration(d) || ts.isParameter(d)) && isOfDb(a, d, seen);
}
function isOfDb(a: Analysis, d: ts.VariableDeclaration | ts.ParameterDeclaration, seen = new Set<ts.Node>()): boolean {
  if (ts.isVariableDeclaration(d)) return !!d.initializer && mayHaveDb(a, d.initializer, seen);
  if (!isFnNode(d.parent)) return false;
  const i = paramsOf(d.parent).indexOf(d);
  return a.callers.records.ends(d.parent).some(({ at, call }) => {
    const value = call ? argumentAt(at, i) : undefined;
    return !!value && mayHaveDb(a, value, seen);
  });
}

/** Where a `db` is read or taken, in every file of the app; without a `name`, by a key that is not known. */
function membersOf(a: Analysis): Array<{ n: Member; name?: string }> {
  const out: Array<{ n: Member; name?: string }> = [];
  const add = (name: string | undefined, n: Member) => void ((name === undefined || ROOTS.includes(name)) && out.push({ n, ...(name === undefined ? {} : { name }) }));
  // (`runs[key].flush(wrapped, wrapped[key])`, that `defineTxnState` does now.)
  const { gone } = appStates(a);
  const visit = (n: ts.Node): void => {
    if (gone.has(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n))) return;
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) add(memberOf(a, n), n);
    else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && !n.dotDotDotToken) add(memberOf(a, n), n);
    else if (ts.isSetAccessor(n)) add(keyOf(n.name) ?? "", n);
    else if (ts.isCallExpression(n) && n.arguments.length > 1 && /^(Reflect\.get|(Reflect|Object)\.defineProperty)$/.test(n.expression.getText())) {
      const name = textOf(a, n.arguments[1]!);
      if (name !== undefined || n.expression.getText() === "Reflect.get") add(name, n);
    }
    else if (ts.isObjectLiteralExpression(n) && isWritten(outerOf(n))) for (const p of n.properties) if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) add(memberOf(a, p), p);
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit, (sf) => isOwn(sf) && !isTest(a.program, sf));
  return out;
}

/** The item about them, one for the app, where it first wraps: only an app that wraps has two. */
export function dbUsesItem(a: Analysis): void {
  let first: ts.Node | undefined;
  const visit = (n: ts.Node): void => {
    if (first) return;
    // (By its name alone: `const { wrapDB } = triggers`, or a registry that a function is given, wraps as well.)
    if (ts.isIdentifier(n) && (n.text === "wrapDB" || n.text === "writerWithTriggers")) first = n;
    else ts.forEachChild(n, visit);
  };
  a.eachFile(visit);
  // (What this follows is not what decides who calls a function.)
  const before = a.followed;
  const uses = first ? strayDbUses(a) : [];
  a.followed = before;
  if (!first || !uses.length) return;
  const list = uses.slice(0, 10).map((n) => `\`${norm(n, 60)}\` (${a.where(n)})`);
  a.find(first, "manual", "trigger-builder", `in Convex \`triggers.wrapDB(ctx).db\` is another object than \`ctx.db\`. In Ember there is one \`ctx.db\`, and it fires the triggers. This app changes a \`db\`, compares it, or puts it where it is not followed: ${list.join(", ")}${uses.length > 10 ? `, and ${uses.length - 10} more` : ""}. What is set on the one is there on the other, and they are equal: check that nothing there, an access check above all, depends on which of the two it has`);
}
