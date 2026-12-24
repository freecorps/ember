// A ctx that the app gives back with members of its own (`ember migrate convex`, #238):
//
//   function stamped<Ctx extends MutationCtx>(ctx: Ctx, by: Stamp): Ctx {
//     const db = ctx.db;
//     const insert = async (table, value) => await db.insert(table, { ...value, ...by });
//     const wrapped = new Proxy(db, { get(t, p, r) { if (p === "insert") return insert; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } });
//     return { ...ctx, db: wrapped };
//   }
//
// What such a call gives is the ctx for who is given it, as long as `insert` becomes synchronous too: the functions it puts
// there are candidates of their own. One that does more than the call it is asked for is an item (`onlyPasses`). The forms are a
// list of what is accepted; any other object that is typed as a ctx is taken for one, as in the rest of the codemod.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, keyOf, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";
import { MEMBERS } from "./own-ctx.ts";

/** A function that an app's wrapper puts on the ctx it gives back: `insert` of `ctx.db`. */
export interface Own {
  readonly fn: FnNode;
  readonly name: string;
  /** Its calls of the member that it stands for, with the table it is given: `db.insert(table, { ...value, ...by })`. */
  readonly passes: ReadonlySet<ts.Node>;
}
export interface CtxWrapper {
  readonly fn: FnNode;
  readonly param: ts.ParameterDeclaration;
  readonly own: readonly Own[];
}

/** `f` as a wrapper of the ctx it is given; undefined when it is not one that is seen whole. */
export function ctxWrapper(a: Analysis, f: FnNode): CtxWrapper | undefined {
  if (!f.body || !ts.isBlock(f.body) || isAsync(f) || (f as ts.FunctionDeclaration).asteriskToken || usesArguments(f) || a.callers.unseen(f)) return undefined;
  const returns = a.returnsOf(f).map((r) => r && skipOuter(r));
  if (!returns.length || !returns.every((r): r is ts.ObjectLiteralExpression => !!r && ts.isObjectLiteralExpression(r))) return undefined;
  const [spread] = returns[0]!.properties;
  const from = spread && ts.isSpreadAssignment(spread) ? skipOuter(spread.expression) : undefined;
  const param = from && ts.isIdentifier(from) ? a.declOf(from) : undefined;
  if (!param || !ts.isParameter(param) || param.parent !== f || !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken || a.reassigned(param)) return undefined;
  const type = a.ctxType(boundOf(a, param.type));
  if (type?.path.length !== 1 || type.kinds.has("action")) return undefined;

  /** The members from the ctx it is given to `e`: `[]` for the ctx itself. */
  const pathOf = (e: ts.Expression, depth = 0): readonly string[] | undefined => {
    const x = skipOuter(e);
    if (depth > 6) return undefined;
    if (ts.isPropertyAccessExpression(x)) {
      const at = pathOf(x.expression, depth + 1);
      return at && [...at, x.name.text];
    }
    if (!ts.isIdentifier(x)) return undefined;
    const d = a.declOf(x);
    if (d === param) return [];
    if (d && ts.isBindingElement(d) && !d.initializer && !d.dotDotDotToken && ts.isObjectBindingPattern(d.parent) && ts.isVariableDeclaration(d.parent.parent) && d.parent.parent.initializer && !a.reassigned(d)) {
      const at = pathOf(d.parent.parent.initializer, depth + 1);
      const key = keyOf(d.propertyName ?? d.name);
      return at && key !== undefined ? [...at, key] : undefined;
    }
    const init = a.constInit(x);
    return init && pathOf(init, depth + 1);
  };
  const own: Own[] = [];
  /** What `fn` hands on of what it is asked for. */
  const passesOf = (fn: FnNode, name: string): ReadonlySet<ts.Node> => {
    const out = new Set<ts.Node>();
    const [table] = paramsOf(fn);
    const visit = (n: ts.Node): void => {
      if (isFnNode(n)) return;
      if (ts.isCallExpression(n) && n.arguments[0] && pathOf(n.expression)?.join(".") === `db.${name}`) {
        const at = skipOuter(n.arguments[0]);
        if (table && ts.isIdentifier(at) && a.declOf(at) === table && !table.initializer && !a.reassigned(table)) out.add(n);
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(fn.body!, visit);
    if (!ts.isBlock(fn.body!)) visit(fn.body!);
    return out;
  };
  const isOwnOr = (key: string, e: ts.Expression): boolean => {
    if (pathOf(e)?.join(".") === key) return true;
    const put = key === "db" ? proxyOf(a, e, (x) => pathOf(x)?.join(".") === "db") : undefined;
    if (put) own.push(...put.map(({ fn, name }) => ({ fn, name, passes: passesOf(fn, name) })));
    return !!put;
  };
  for (const r of returns)
    if (!r.properties.every((p, i) => {
      if (ts.isSpreadAssignment(p)) return i === 0 && pathOf(p.expression)?.length === 0;
      const key = keyOf(p.name);
      if (i === 0 || key === undefined || key === "__proto__") return false;
      const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
      return !MEMBERS.has(key) || (!!value && isOwnOr(key, value));
    })) return undefined;
  return own.length ? { fn: f, param, own } : undefined;
}

/**
 * Whether all that `own` does is the one call that it is asked for, and it changes nothing. Anything else in the database goes
 * on by turns in Convex with what its caller does (`Promise.all([ctx.db.insert("logs", …), ctx.db.query("items").collect()])`),
 * and nothing at the caller says it.
 */
export function onlyPasses(a: Analysis, { fn, passes }: Own, touches: (n: ts.Node) => { reads: ReadonlySet<string>; writes: ReadonlySet<string>; changes: ReadonlyMap<unknown, unknown> }): boolean {
  let ok = passes.size > 0;
  const isOwn = (n: ts.Node | undefined): boolean => !!n && (n === fn || isOwn(n.parent));
  const visit = (n: ts.Node): void => {
    if (!ok || isFnNode(n)) return;
    if (passes.has(n)) {
      let x = outerOf(n);
      if (ts.isAwaitExpression(x.parent)) x = outerOf(x.parent);
      // (One of two is the last thing that is done there.)
      if (passes.size > 1 && !ts.isReturnStatement(x.parent)) ok = false;
      return (n as ts.CallExpression).arguments.forEach(visit);
    }
    if (ts.isAwaitExpression(n) && !passes.has(skipOuter(n.expression))) ok = false;
    if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)) {
      const { reads, writes, changes } = touches(n);
      if (reads.size || writes.size || changes.size) ok = false;
    }
    const to = ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment ? n.left : ts.isDeleteExpression(n) ? n.expression : (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && writeOf(n.operand) !== undefined ? n.operand : undefined;
    // (`rest.by = by`, of an object that is written there, is not told from one that is given.)
    const at = to && skipOuter(to);
    if (at && !(ts.isIdentifier(at) && isOwn(a.declOf(at)))) ok = false;
    ts.forEachChild(n, visit);
  };
  visit(fn.body!);
  // (What the function reads after it waited may have been changed by what else runs.)
  const last = Math.max(...[...passes].map((n) => n.end));
  const after = (n: ts.Node): void => {
    if (!ok || ts.isTypeNode(n)) return;
    const d = n.getStart() > last && ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n) ? a.declOf(n) : undefined;
    if (d && !isOwn(d) && a.inProject(d) && !ts.isFunctionLike(d) && !isFixedValue(a, d)) ok = false;
    ts.forEachChild(n, after);
  };
  after(fn.body!);
  return ok;
}
/** A constant that holds a text, a number, or another value with nothing in it. */
function isFixedValue(a: Analysis, d: ts.Declaration): boolean {
  const init = ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && !a.reassigned(d) ? d.initializer && skipOuter(d.initializer) : undefined;
  return !!init && (ts.isLiteralExpression(init) || isFnNode(init) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(init.kind));
}

/** `MutationCtx` of `<Ctx extends MutationCtx>(ctx: Ctx)`. */
function boundOf(a: Analysis, t: ts.TypeNode | undefined): ts.TypeNode | undefined {
  const d = t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) ? a.declOf(t.typeName) : undefined;
  return d && ts.isTypeParameterDeclaration(d) ? d.constraint : t;
}

/**
 * The functions that `new Proxy(ctx.db, { get(t, p) { … } })` answers by name, when all else is what the database has:
 * `if (p === "insert") return insert;`, any number of them, and then the member of the target, bound to it or as it is.
 */
function proxyOf(a: Analysis, e: ts.Expression, isDb: (e: ts.Expression) => boolean): Array<Omit<Own, "passes">> | undefined {
  let x = skipOuter(e);
  if (ts.isIdentifier(x)) {
    const init = a.constInit(x);
    if (!init) return undefined;
    x = skipOuter(init);
  }
  if (!ts.isNewExpression(x) || !ts.isIdentifier(x.expression) || x.expression.text !== "Proxy" || a.inProjectDecl(x.expression)) return undefined;
  const [target, traps] = x.arguments ?? [];
  const only = traps && ts.isObjectLiteralExpression(skipOuter(traps)) ? (skipOuter(traps) as ts.ObjectLiteralExpression).properties : undefined;
  const trap = only?.length === 1 && only[0]!.name && keyOf(only[0]!.name) === "get" ? only[0]! : undefined;
  const g = trap && (ts.isMethodDeclaration(trap) ? trap : ts.isPropertyAssignment(trap) ? skipOuter(trap.initializer) : undefined);
  if (!target || !isDb(target) || !g || !isFnNode(g) || !g.body || !ts.isBlock(g.body) || isAsync(g) || (g as ts.MethodDeclaration).asteriskToken || usesArguments(g)) return undefined;
  const params = paramsOf(g);
  const [t, p, r] = params;
  if (!t || !p || params.length > 3 || params.some((q) => !ts.isIdentifier(q.name) || q.initializer || q.dotDotDotToken || a.reassigned(q))) return undefined;
  const is = (y: ts.Expression | undefined, d: ts.Declaration | undefined): boolean => !!y && !!d && ts.isIdentifier(skipOuter(y)) && a.declOf(skipOuter(y) as ts.Identifier) === d;

  const own: Array<Omit<Own, "passes">> = [];
  let read: ts.Declaration | undefined;
  /** `Reflect.get(t, p, r)`, `t[p]`, and the constant that holds it. */
  const isRead = (y: ts.Expression): boolean => {
    const z = skipOuter(y);
    if (is(z, read)) return true;
    if (ts.isElementAccessExpression(z)) return is(z.expression, t) && is(z.argumentExpression, p);
    return ts.isCallExpression(z) && z.expression.getText() === "Reflect.get" && !a.inProjectDecl((z.expression as ts.PropertyAccessExpression).expression as ts.Identifier) && is(z.arguments[0], t) && is(z.arguments[1], p) && (z.arguments.length === 2 || (z.arguments.length === 3 && (is(z.arguments[2], r) || is(z.arguments[2], t))));
  };
  const isAnswer = (y: ts.Expression): boolean => {
    const z = skipOuter(y);
    if (isRead(z)) return true;
    if (!ts.isConditionalExpression(z) || !isRead(z.whenFalse)) return false;
    const test = skipOuter(z.condition);
    const bound = skipOuter(z.whenTrue);
    return (
      ts.isBinaryExpression(test) && test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && ts.isTypeOfExpression(test.left) && isRead(test.left.expression) && ts.isStringLiteral(test.right) && test.right.text === "function" &&
      ts.isCallExpression(bound) && ts.isPropertyAccessExpression(bound.expression) && bound.expression.name.text === "bind" && isRead(bound.expression.expression) && bound.arguments.length === 1 && is(bound.arguments[0], t)
    );
  };
  const statements = [...g.body.statements];
  const last = statements.pop();
  if (!last || !ts.isReturnStatement(last) || !last.expression) return undefined;
  for (const s of statements) {
    if (ts.isIfStatement(s) && !s.elseStatement && !read) {
      const test = skipOuter(s.expression);
      const then = ts.isBlock(s.thenStatement) && s.thenStatement.statements.length === 1 ? s.thenStatement.statements[0]! : s.thenStatement;
      const name = ts.isBinaryExpression(test) && test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && is(test.left, p) && ts.isStringLiteralLike(skipOuter(test.right)) ? (skipOuter(test.right) as ts.StringLiteralLike).text : undefined;
      const fn = name !== undefined && ts.isReturnStatement(then) && then.expression ? putFn(a, then.expression, g) : undefined;
      if (!fn) return undefined;
      own.push({ fn, name: name! });
    } else if (ts.isVariableStatement(s) && !read && s.declarationList.flags & ts.NodeFlags.Const && s.declarationList.declarations.length === 1 && ts.isIdentifier(s.declarationList.declarations[0]!.name) && s.declarationList.declarations[0]!.initializer && isRead(s.declarationList.declarations[0]!.initializer)) read = s.declarationList.declarations[0]!;
    else return undefined;
  }
  return own.length && isAnswer(last.expression) ? own : undefined;
}

/** The function of the app that the trap `g` gives, when nothing else uses it. */
function putFn(a: Analysis, e: ts.Expression, g: FnNode): FnNode | undefined {
  const x = skipOuter(e);
  if (isFnNode(x)) return x;
  const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
  if (!d || !(ts.isVariableDeclaration(d) || ts.isFunctionDeclaration(d)) || a.reassigned(d)) return undefined;
  const init = ts.isVariableDeclaration(d) ? a.constInit(x as ts.Identifier) : undefined;
  const fn = ts.isVariableDeclaration(d) ? init && skipOuter(init) : d;
  const isIn = (n: ts.Node | undefined): boolean => !!n && (n === g || isIn(n.parent));
  const isUse = (r: ts.Expression): boolean => {
    const y = outerOf(r) as ts.Expression;
    return ts.isReturnStatement(y.parent) && isIn(y);
  };
  return fn && isFnNode(fn) && fn.body && !(fn as ts.FunctionDeclaration).asteriskToken && a.references.of(d).every(isUse) ? fn : undefined;
}
