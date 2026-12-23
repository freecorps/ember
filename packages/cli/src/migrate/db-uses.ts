// What the app does with a `db` besides calling its methods (`ember migrate convex`, #240). The one of `triggers.wrapDB(ctx)` is
// another object than `ctx.db` in Convex, with an `insert`, a `patch`, a `replace` and a `delete` of its own. In Ember triggers
// fire on `ctx.db` itself, so there is one: what is set on it is there for both, and `===`, a `WeakSet` or a `Map` cannot tell
// them apart. No copy would do: its methods would be the same functions. So each such use is named, and the app decides.
//
// A list of what is plain, by where a `db` goes, not by its type: a call of a method, a name, a parameter, a member, an answer,
// all followed. A member is followed by its name, in any object (`{ writer: ctx.db }`: every `.writer`). Not seen: what a package
// does with the `ctx` it is given, and a `ctx` read by a computed key, or as a list, when nothing there says it is a `ctx`.

import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, keyOf, norm, outerOf, paramsOf, skipOuter, usesArguments } from "./analyze.ts";
import { argumentAt, isWritten } from "./real-ctx.ts";
import { isOwn, isTest } from "./references.ts";

/** The members of Convex's `db`: each may be one more thing that is not the same there. */
const METHODS = new Set(["get", "query", "insert", "patch", "replace", "delete", "normalizeId", "system"]);
const SAME = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
const ELSE = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]);
const SETS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
/** Those that keep nothing of what they are given, and answer none of it. */
const READERS = /^(console\.\w+|Object\.(keys|hasOwn|getOwnPropertyNames)|Boolean|String)$/;

/** `{ db: d } = ctx`, of an assignment, too. */
type Member = ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.BindingElement | ts.PropertyAssignment | ts.ShorthandPropertyAssignment;

/** The places where a `db` is changed, compared, or goes where it is not followed. */
export function strayDbUses(a: Analysis): ts.Node[] {
  const stray = new Set<ts.Node>();
  /** The expressions followed; `copy`: an object made of a `db`, new in Convex too. */
  const seen = { db: new Set<ts.Node>(), copy: new Set<ts.Node>() };
  const names = { db: new Set<ts.Node>(), copy: new Set<ts.Node>() };
  const keys = new Set<string>();
  const members = membersOf(a);
  const queue: Array<() => void> = [];

  const use = (e: ts.Expression, copy = false): void => {
    const x = outerOf(e) as ts.Expression;
    const all = copy ? seen.copy : seen.db;
    if (all.has(x)) return;
    all.add(x);
    queue.push(() => follow(x, copy));
  };
  /** A member of the name `name`, in any object, may be one from here on. */
  const key = (name: string): void => {
    if (keys.has(name)) return;
    keys.add(name);
    for (const n of members.get(name) ?? []) {
      if (ts.isBindingElement(n)) bind(n.name);
      else if (ts.isPropertyAssignment(n)) put(n.initializer, n);
      else if (ts.isShorthandPropertyAssignment(n)) put(n.name, n);
      else if (!isData(a, n, name)) use(n);
    }
  };
  const bind = (name: ts.BindingName, copy = false): void => {
    if (ts.isIdentifier(name)) {
      const all = copy ? names.copy : names.db;
      if (all.has(name)) return;
      all.add(name);
      if (a.references.exposed(name.parent)) stray.add(name);
      for (const r of a.references.of(name.parent)) {
        const p = r.parent;
        // (`x = other` puts another there.)
        if (r !== name && !isWritten(outerOf(r)) && !ts.isImportSpecifier(p) && !ts.isExportSpecifier(p) && !ts.isImportClause(p) && !ts.isTypeQueryNode(p)) use(r, copy);
      }
      return;
    }
    for (const el of name.elements) {
      if (ts.isOmittedExpression(el)) continue;
      const k = ts.isArrayBindingPattern(name) ? undefined : keyOf(el.propertyName ?? el.name);
      if (el.dotDotDotToken) bind(el.name, true);
      else if (k === undefined) stray.add(el);
      else if (METHODS.has(k)) bind(el.name);
    }
  };
  /** What is assigned to. */
  const put = (e: ts.Expression, at: ts.Node, copy = false): void => {
    const to = skipOuter(ts.isBinaryExpression(e) ? e.left : e);
    if (ts.isIdentifier(to)) {
      const d = ts.isShorthandPropertyAssignment(to.parent) ? a.checker.getShorthandAssignmentValueSymbol(to.parent)?.valueDeclaration : a.declOf(to);
      return d && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) && ts.isIdentifier(d.name) ? bind(d.name, copy) : void stray.add(at);
    }
    const name = ts.isPropertyAccessExpression(to) ? to.name.text : ts.isElementAccessExpression(to) ? textOf(to.argumentExpression) : undefined;
    return name === undefined ? void stray.add(at) : key(name);
  };
  /** What a call gives to a function of the app. */
  const give = (fn: Pick<FnNode, "parameters"> & ts.Node, call: ts.CallExpression | ts.NewExpression, i: number, copy: boolean): void => {
    const ps = paramsOf(fn);
    const p = ps[i];
    if (!(fn as FnNode).body || usesArguments(fn as FnNode) || ps.slice(0, i + 1).some((y) => y.dotDotDotToken) || (call.arguments ?? []).slice(0, i).some(ts.isSpreadElement)) return void stray.add(call);
    if (!p) return;
    bind(p.name, copy);
    if (ts.isParameterPropertyDeclaration(p, p.parent) && ts.isIdentifier(p.name)) key(p.name.text);
  };
  const answer = (x: ts.Expression, copy: boolean): void => {
    const fn = ts.findAncestor(x.parent, ts.isFunctionLike);
    // (A getter answers under its name.)
    const name = fn && ts.isGetAccessor(fn) ? keyOf(fn.name) : undefined;
    if (name !== undefined) return key(name);
    if (!fn || !isFnNode(fn) || fn.asteriskToken) return void stray.add(x.parent);
    for (const { at, call } of a.callers.records.ends(fn)) {
      const c = at.parent;
      if (call && ts.isCallExpression(c) && c.expression === at) use(c, copy);
      else stray.add(at);
    }
  };

  const follow = (x: ts.Expression, copy: boolean): void => {
    const p = x.parent;
    const on = (e: ts.Expression) => use(e, copy);
    const lost = () => void stray.add(p);
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) {
      const name = ts.isPropertyAccessExpression(p) ? p.name.text : textOf(p.argumentExpression);
      const y = outerOf(p) as ts.Expression;
      if (isWritten(y)) return copy ? undefined : void stray.add(y.parent);
      if (name === "then" || name === "catch" || name === "finally") return lost();
      if (ts.isCallExpression(y.parent) && y.parent.expression === y) return;
      if (name === undefined || METHODS.has(name)) use(y);
      return;
    }
    if (isWritten(x)) return; // (`ctx.db = other`: that `ctx` is a copy, rewrite.ts)
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (SAME.has(op)) return isPlain(p.left === x ? p.right : p.left) ? undefined : lost();
      if (ELSE.has(op) || (p.right === x && (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken))) return on(p);
      if (!SETS.has(op)) return;
      on(p);
      return put(p.left, p, copy);
    }
    if (ts.isConditionalExpression(p)) return p.condition === x ? undefined : on(p);
    if (ts.isAwaitExpression(p)) return on(p);
    if (ts.isExpressionStatement(p) || ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isVoidExpression(p) || ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isForStatement(p)) return;
    if (ts.isTemplateSpan(p)) return ts.isTaggedTemplateExpression(p.parent.parent) ? lost() : undefined;
    if (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) {
      if (ts.isParameter(p) && ts.isParameterPropertyDeclaration(p, p.parent) && ts.isIdentifier(p.name)) key(p.name.text);
      return bind(p.name, copy);
    }
    if (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) {
      const name = keyOf(p.name);
      return name === undefined ? lost() : key(name);
    }
    if (ts.isShorthandPropertyAssignment(p)) return key(p.name.text);
    if (ts.isSpreadAssignment(p)) return use(p.parent, true);
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) return answer(x, copy);
    // (`const { insert } = ctx.db; await insert(…)`)
    if (ts.isCallExpression(p) && p.expression === x) return;
    if (ts.isCallExpression(p)) {
      const callee = skipOuter(p.expression);
      // (`mark.call(null, ctx.db)`: its arguments are not those of `mark`. `ctx.db.insert.bind(ctx.db)` is the method as it was.)
      if (ts.isPropertyAccessExpression(callee) && ["call", "apply", "bind"].includes(callee.name.text)) {
        const of = skipOuter(callee.expression);
        return ts.isPropertyAccessExpression(of) && METHODS.has(of.name.text) && p.arguments[0] === x && of.expression.getText() === x.getText() ? undefined : lost();
      }
      const fns = a.callers.records.calledAt(callee);
      if (fns?.length) return fns.forEach((fn) => give(fn, p, p.arguments.indexOf(x), copy));
      if (/^(convex|convex-helpers)(\/|$)/.test(a.importOf(callee)?.module ?? "")) return;
      const root = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
      return READERS.test(callee.getText()) && ts.isIdentifier(root) && !a.inProjectDecl(root) ? undefined : lost();
    }
    if (ts.isNewExpression(p)) {
      const d = a.declOf(ts.isPropertyAccessExpression(p.expression) ? p.expression.name : p.expression);
      const made = d && ts.isClassLike(d) && a.inProject(d) ? d.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body) : undefined;
      return made ? give(made, p, p.arguments!.indexOf(x), copy) : lost();
    }
    lost();
  };

  for (const n of ["db", "innerDb"]) key(n);
  for (const n of members.get("") ?? []) {
    if (ts.isElementAccessExpression(n) && mayHaveDb(a, n.expression)) use(n);
    else if (ts.isBindingElement(n) && (ts.isVariableDeclaration(n.parent.parent) || ts.isParameter(n.parent.parent)) && isOfDb(a, n.parent.parent)) bind(n.name);
  }
  for (let next = queue.pop(); next; next = queue.pop()) next();
  return [...stray].sort((x, y) => a.where(x).localeCompare(a.where(y), "en", { numeric: true }));
}

const textOf = (e: ts.Expression): string | undefined => {
  const x = skipOuter(e);
  return ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) ? x.text : undefined;
};
/** What no object is equal to: `null`, `undefined`, a text, a number. */
const isPlain = (e: ts.Expression): boolean => {
  const x = skipOuter(e);
  return ts.isLiteralExpression(x) || [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(x.kind) || (ts.isIdentifier(x) && x.text === "undefined") || ts.isTypeOfExpression(x) || ts.isVoidExpression(x);
};
/** `CONFIG.db`, of a constant that has it written there: a text, a number, an object of such. */
function isData(a: Analysis, n: ts.PropertyAccessExpression | ts.ElementAccessExpression, name: string): boolean {
  const on = skipOuter(n.expression);
  const init = ts.isIdentifier(on) ? a.constInit(on) : undefined;
  const made = init && skipOuter(init);
  if (!made || !ts.isObjectLiteralExpression(made)) return false;
  const isSo = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    return isPlain(x) || (ts.isObjectLiteralExpression(x) && x.properties.every((p) => ts.isPropertyAssignment(p) && isSo(p.initializer)));
  };
  const all = made.properties.filter((p) => ts.isSpreadAssignment(p) || keyOf(p.name) === undefined || keyOf(p.name) === name);
  return all.length === 1 && ts.isPropertyAssignment(all[0]!) && isSo(all[0].initializer);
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

/** Where a member is read or taken, by its name (`""`: by a key that is computed), in every file of the app. */
function membersOf(a: Analysis): Map<string, Member[]> {
  const out = new Map<string, Member[]>();
  const add = (name: string, n: Member) => void (out.get(name)?.push(n) ?? out.set(name, [n]));
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
    if (ts.isPropertyAccessExpression(n)) add(n.name.text, n);
    else if (ts.isElementAccessExpression(n)) add(textOf(n.argumentExpression) ?? "", n);
    else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && !n.dotDotDotToken) add(keyOf(n.propertyName ?? n.name) ?? "", n);
    else if (ts.isObjectLiteralExpression(n) && isWritten(outerOf(n))) for (const p of n.properties) if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) add(keyOf(p.name) ?? "", p);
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
    if (ts.isPropertyAccessExpression(n) && n.name.text === "wrapDB" && a.registryOf(n.expression)) first = n;
    else ts.forEachChild(n, visit);
  };
  a.eachFile(visit);
  // (What this follows is not what decides who calls a function.)
  const before = a.followed;
  const uses = first ? strayDbUses(a) : [];
  a.followed = before;
  if (!first || !uses.length) return;
  const list = uses.slice(0, 10).map((n) => `\`${norm(n, 60)}\` (${a.where(n)})`);
  a.find(first, "manual", "trigger-builder", `in Convex \`triggers.wrapDB(ctx).db\` is another object than \`ctx.db\`. In Ember there is one \`ctx.db\`, and it fires the triggers. This app changes a \`db\`, compares it, or gives it to what is not followed: ${list.join(", ")}${uses.length > 10 ? `, and ${uses.length - 10} more` : ""}. What is set on the one is there on the other, and they are equal: check that nothing there, an access check above all, depends on which of the two it has`);
}
