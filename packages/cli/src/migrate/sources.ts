// Where an object comes from (`ember migrate convex`, #722). Its type says what code may read of it, not what it has: a getter, a `then` or
// a method with a `this` may be behind any type. So an object is known only where its source is seen. That is:
//
// - the `ctx` of the handler of a Convex function, and what is in it (`ctx.db`);
// - an object literal that is plain: each name is written, none is `then`, there is no accessor, no method has a `this`, and what is spread in it is
//   seen as well;
// - a `const` that has one of these, a parameter that each call gives one of these, and what a function of the app returns of them.
//
// The first is an assumption: a handler's `ctx` is the platform's, whatever builder made the function (Convex's, `customMutation`, one of the
// app's own). It has the members that its type says, no getter or method with a `this` of the app's, and no `then`. What a builder puts on it is not
// read. (docs/migrate-from-convex.md says so too.) An object that the app makes and calls a `ctx`, or casts to one, is not such a `ctx`.
//
// It is so where the handler gets it. What the app puts on it from there on is looked at, by each name of it and in each function of the app that
// is found to get it: it is not written to again, and a member that is put on it is no `then`, and has no `this`. A package, and a function that is not
// found, are taken to put nothing on it.
//
// A literal that has a name stays as it is written only where each use of the name reads it, calls a member of it, copies it with `...`, or
// gives it to a function of the app that does no more. Anything else is not seen.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, LOGICAL, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";

interface Asks {
  /** The functions of the app that the value `e` may be. Undefined: there may be another. */
  codeOf(e: ts.Expression): readonly ts.Node[] | undefined;
  /** By its type: a text, a number, nothing. */
  isValue(e: ts.Expression): boolean;
  isProxy(e: ts.Expression): boolean;
}
export const isThis = (n: ts.Node): boolean => n.kind === ts.SyntaxKind.ThisKeyword || n.kind === ts.SyntaxKind.SuperKeyword || !!ts.forEachChild(n, (x) => isThis(x) || undefined);
export const nameOf = (n: ts.PropertyName | ts.BindingName): string | undefined => (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) ? n.text : undefined);
const LOGIC_PUT = new Set([ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken]);
/** `x ??= f`, `[x] = [f]`: something is put there that is not looked at. (`x += 1`, `x++`: a text or a number.) */
export function isPutTo(x: ts.Expression): boolean {
  const at = outerOf(x) as ts.Expression;
  const by = at.parent;
  return writeOf(at) !== undefined && !(ts.isBinaryExpression(by) && by.left === at && !LOGIC_PUT.has(by.operatorToken.kind)) && !ts.isPrefixUnaryExpression(by) && !ts.isPostfixUnaryExpression(by);
}
/** The members to take of an object, from the outside in. */
type Path = readonly string[];
const isConst = (d: ts.Node): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);

export class Sources {
  private readonly a: Analysis;
  private readonly asks: Asks;
  private readonly known = new Map<ts.Expression, boolean>();

  constructor(a: Analysis, asks: Asks) {
    this.a = a;
    this.asks = asks;
  }
  /** Whether the source of the object `e` is seen, whatever it is. */
  isSeen(e: ts.Expression): boolean {
    let is = this.known.get(e);
    if (is === undefined) this.known.set(e, (is = this.at(e, [], new Set())));
    return is;
  }

  /** The same of what `e` has under `path`. `asked`: what is asked already, on the way here. */
  private at(e: ts.Expression, path: Path, asked: Set<string>): boolean {
    const x = skipOuter(e);
    const to = (y: ts.Expression, p = path): boolean => this.at(y, p, asked);
    if (!path.length && this.asks.isValue(x)) return true;
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return to(x.left) && to(x.right);
    if (ts.isAwaitExpression(x)) return to(x.expression);
    if (ts.isPropertyAccessExpression(x)) return to(x.expression, [x.name.text, ...path]);
    if (ts.isObjectLiteralExpression(x)) return this.inLiteral(x, path, asked);
    if (ts.isCallExpression(x)) {
      const f = this.a.functionOf(x.expression);
      return !!f?.body && !f.asteriskToken && this.isOnce(f, path, asked, () => this.a.returnsOf(f).every((r) => !!r && to(r)));
    }
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return !!d && this.ofName(d, path, asked);
  }
  private isOnce(d: ts.Node, path: Path, asked: Set<string>, is: () => boolean): boolean {
    const key = `${d.getSourceFile().fileName}:${d.pos}:${d.end}:${path.join(".")}`;
    return asked.has(key) || (asked.add(key), is());
  }
  private inLiteral(o: ts.ObjectLiteralExpression, path: Path, asked: Set<string>): boolean {
    const [name, ...rest] = path;
    if (name === undefined) return this.isPlain(o, asked);
    for (const p of [...o.properties].reverse()) {
      if (ts.isSpreadAssignment(p)) {
        const of = this.a.checker.getTypeAtLocation(p.expression);
        const m = of.getProperty(name);
        if (!m && !(of.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) continue;
        return !!m && !(m.flags & ts.SymbolFlags.Optional) && this.at(p.expression, path, asked);
      }
      const own = nameOf(p.name);
      if (own === undefined) return false;
      if (own === name) return ts.isPropertyAssignment(p) ? this.at(p.initializer, rest, asked) : ts.isShorthandPropertyAssignment(p) && this.at(p.name, rest, asked);
    }
    return false;
  }
  private isPlain(o: ts.ObjectLiteralExpression, asked: Set<string>): boolean {
    return o.properties.every((p) => {
      if (ts.isSpreadAssignment(p)) return this.at(p.expression, [], asked);
      const name = nameOf(p.name);
      if (ts.isAccessor(p) || name === undefined || name === "then" || name === "__proto__") return false;
      return ts.isMethodDeclaration(p) ? !isThis(p) : this.asks.codeOf(ts.isPropertyAssignment(p) ? p.initializer : p.name)?.some(isThis) === false;
    });
  }

  /** Of a name: what its `const` has, or what each call gives its parameter. */
  private ofName(d: ts.Declaration, path: Path, asked: Set<string>): boolean {
    // (`{ ctx, by }`, `const { db } = ctx`)
    if (ts.isBindingElement(d)) {
      const name = nameOf(d.propertyName ?? d.name);
      const of = d.parent.parent;
      return ts.isObjectBindingPattern(d.parent) && !d.initializer && !d.dotDotDotToken && name !== undefined && this.isLeft(d) && this.ofName(of, [name, ...path], asked);
    }
    if (ts.isVariableDeclaration(d)) return isConst(d) && !!d.initializer && this.isOnce(d, path, asked, () => this.at(d.initializer!, path, asked) && this.stays(d, d.initializer!));
    const f = d.parent;
    if (!ts.isParameter(d) || !isFnNode(f) || d.initializer || d.dotDotDotToken || usesArguments(f)) return false;
    return this.isOnce(d, path, asked, () => {
      const i = paramsOf(f).indexOf(d);
      if (this.isHandler(f)) return i === 0 && this.isLeft(d);
      const calls = this.a.callsOf(f) ?? this.callsBy(f);
      return !!calls?.length && calls.every((c) => {
        const e = c.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : c.arguments[i];
        return !!e && this.at(e, path, asked) && this.stays(d, e);
      });
    });
  }
  private callsBy(f: FnNode): readonly ts.CallExpression[] | undefined {
    const of = this.a.runOf(f);
    return of && !of.built ? of.calls : undefined;
  }
  /** Whether `f` is the handler of a Convex function and nothing else: written in its definition, or by a name that is used there only. */
  private isHandler(f: FnNode): boolean {
    if (!this.a.actionHandlers.has(f) && !this.a.builtOver(f).length) return false;
    const at = ts.isFunctionDeclaration(f) ? f : outerOf(f).parent;
    return !(ts.isFunctionDeclaration(at) || ts.isVariableDeclaration(at)) || (!this.a.references.exposed(at) && this.a.references.of(at).length === 1);
  }

  /** Whether `d`, which has the value of `e`, leaves it as it is. */
  private stays(d: ts.Declaration, e: ts.Expression): boolean {
    return this.a.ctxPath(e) ? this.isLeft(d) : this.isKept(d);
  }

  /** Whether nobody who has the `ctx` by the name `from`, or gets it there, puts another there, or a member on it that has a `this` or is its `then`. */
  private isLeft(from: ts.Declaration): boolean {
    let is = this.left.get(from);
    if (is !== undefined) return is;
    const all = new Set<ts.Node>([from]);
    is = true;
    for (const d of all) if (!(is = this.leaves(d, all))) break;
    this.left.set(from, is);
    return is;
  }
  private readonly left = new Map<ts.Node, boolean>();
  /** The same of the uses of `d` itself. `to`: gets the names that have it from there. */
  private leaves(d: ts.Node, to: Set<ts.Node>): boolean {
    const { name } = d as ts.VariableDeclaration;
    if (ts.isObjectBindingPattern(name)) return name.elements.forEach((b) => to.add(b)), true;
    if (!ts.isIdentifier(name)) return true;
    return !this.a.reassigned(d as ts.Declaration) && this.a.references.of(d).every((r) => {
      let x = outerOf(r) as ts.Expression;
      let member: ts.PropertyAccessExpression | ts.ElementAccessExpression | undefined;
      for (let p = x.parent; (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x; p = x.parent) x = outerOf((member = p)) as ts.Expression;
      const value = writeOf(x);
      if (value === "other") return !!member && !isPutTo(x);
      if (value) {
        const key = !member ? undefined : ts.isPropertyAccessExpression(member) ? member.name.text : ts.isStringLiteralLike(member.argumentExpression) ? member.argumentExpression.text : undefined;
        return key !== undefined && key !== "then" && key !== "__proto__" && this.asks.codeOf(value)?.some(isThis) === false;
      }
      // (`note({ ctx, by })`)
      for (let p = x.parent; ts.isObjectLiteralExpression(p.parent) && ts.isObjectLiteralElement(p); p = x.parent) x = outerOf(p.parent) as ts.Expression;
      const p = x.parent;
      if (ts.isVariableDeclaration(p) && p.initializer === x) return to.add(p), true;
      const i = ts.isCallExpression(p) ? p.arguments.indexOf(x) : -1;
      if (i < 0) return true;
      const callee = skipOuter((p as ts.CallExpression).expression);
      // (`Object.assign(ctx, ...)`)
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && /^(Object|Reflect)$/.test(callee.expression.text)) return i > 0 || /^(entries|get|has|keys|ownKeys|values)$/.test(callee.name.text);
      const given = this.a.functionOf((p as ts.CallExpression).expression);
      const its = given?.body ? paramsOf(given)[i] : undefined;
      if (its) to.add(its);
      return true;
    });
  }

  /** Whether each use of the object that `d` names leaves it as it is written. */
  private isKept(d: ts.Node, seen = new Set<ts.Node>()): boolean {
    if (seen.has(d)) return true;
    seen.add(d);
    const name = (d as ts.VariableDeclaration).name;
    if (ts.isObjectBindingPattern(name)) return name.elements.every((b) => !b.dotDotDotToken && this.isKept(b, seen));
    if (!ts.isIdentifier(name)) return false;
    return this.a.references.of(d).every((r) => ts.isTypeQueryNode(r.parent) || this.isRead(r, seen));
  }
  private isRead(e: ts.Expression, seen: Set<ts.Node>): boolean {
    const x = outerOf(e) as ts.Expression;
    const p = x.parent;
    if (writeOf(x) !== undefined) return false;
    if (ts.isSpreadAssignment(p) || ts.isTypeOfExpression(p) || ts.isExpressionStatement(p) || ts.isIfStatement(p)) return true;
    if (ts.isPropertyAccessExpression(p) && p.expression === x) return this.isRead(p, seen);
    if (ts.isCallExpression(p) && p.expression === x) return true;
    if (this.asks.isValue(e)) return true;
    if (ts.isVariableDeclaration(p)) return p.initializer === x && isConst(p) && this.isKept(p, seen);
    if (ts.isConditionalExpression(p)) return p.condition === x || this.isRead(p, seen);
    if (ts.isBinaryExpression(p)) return LOGICAL.has(p.operatorToken.kind) && this.isRead(p, seen);
    if (ts.isNewExpression(p)) return p.arguments?.[0] === x && this.asks.isProxy(p.expression);
    if (!ts.isCallExpression(p)) return false;
    const i = p.arguments.indexOf(x);
    const f = p.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : this.a.functionOf(p.expression);
    const to = f?.body && !usesArguments(f) ? paramsOf(f)[i] : undefined;
    return !!to && !to.dotDotDotToken && this.isKept(to, seen);
  }
}
