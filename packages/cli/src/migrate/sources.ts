// Where an object comes from (`ember migrate convex`, #722). Its type says what code may read of it, not what it has: a getter, a `then` or
// a method with a `this` may be behind any type. So an object is known only where its source is seen. This is a closed list, short on purpose:
// what is not on it is not seen, and there is an item. Seen are:
//
// 1. the `ctx` of the handler of a Convex function, and its `db`;
// 2. a parameter that each call of its function gives 1 or 3. The function has a name of its own, and each use of the name is a plain call;
// 3. an object literal that is written where it is asked for, or right in each `return` of such a function: each member has its name there, none is
//    `then`, a getter or a function with a `this`, and `...x` is of 1, 2, 3 or 4;
// 4. a `const` that is one of these from the start.
//
// A name (2, 4, and the handler's own) counts only where each use of it is on another closed list (`isUsed`): a member of it is read or called, it is
// spread in a literal, it gets another name that is asked for the same (a `const`, a parameter of a function that is found), or it is the key of a
// `WeakMap`. The `ctx` may also be given to a package, or to a function that is not found.
//
// Two assumptions are in this, and in docs/migrate-from-convex.md:
// - the `ctx` that a handler gets is the platform's, whatever builder made the function (Convex's, `customMutation`, one of the app's own). It has the
//   members that its type says, none with a `this` of the app's, and no `then`. What a builder puts on it is not read;
// - a package, or a function that is not found, puts nothing on the `ctx` that it is given, and gives it to nobody who does.
// And the prototypes of the platform are taken to be its own.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";

interface Asks {
  /** The functions of the app that the value `e` may be. Undefined: there may be another. */
  codeOf(e: ts.Expression): readonly ts.Node[] | undefined;
  /** Whether `e` names a `const` that is a `WeakMap` of the language, and only has its methods called. */
  isWeakMap(e: ts.Expression): boolean;
  isProxy(e: ts.Expression): boolean;
  /** The functions of the app that a call runs. Undefined: not all of them are found. */
  targetsOf(x: ts.CallExpression): readonly FnNode[] | undefined;
  isLibrary(d: ts.Node | undefined): boolean;
}
/** What is asked for: a `ctx`; one of which nobody touches the `db` either; that `db`; a literal. */
type What = "ctx" | "both" | "db" | "literal";
export const isThis = (n: ts.Node): boolean => n.kind === ts.SyntaxKind.ThisKeyword || n.kind === ts.SyntaxKind.SuperKeyword || !!ts.forEachChild(n, (x) => isThis(x) || undefined);
export const nameOf = (n: ts.PropertyName | ts.BindingName): string | undefined => (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) ? n.text : undefined);
const LOGIC_PUT = new Set([ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken]);
/** `x ??= f`, `[x] = [f]`: something is put there that is not looked at. (`x += 1`, `x++`: a text or a number.) */
export function isPutTo(x: ts.Expression): boolean {
  const at = outerOf(x) as ts.Expression;
  const by = at.parent;
  return writeOf(at) !== undefined && !(ts.isBinaryExpression(by) && by.left === at && !LOGIC_PUT.has(by.operatorToken.kind)) && !ts.isPrefixUnaryExpression(by) && !ts.isPostfixUnaryExpression(by);
}
const isConst = (d: ts.Node): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);

export class Sources {
  private readonly a: Analysis;
  private readonly asks: Asks;
  private readonly known = new Map<ts.Expression, boolean>();

  constructor(a: Analysis, asks: Asks) {
    this.a = a;
    this.asks = asks;
  }
  /** Whether the source of the object `e` is seen. */
  isSeen(e: ts.Expression): boolean {
    let is = this.known.get(e);
    if (is === undefined) {
      this.known.set(e, false); // (one that is asked again on the way is not known to be)
      this.known.set(e, (is = (["ctx", "db", "literal"] as const).some((what) => this.is(e, what, e, new Set()))));
    }
    return is;
  }

  /** Whether `e` is that. `of`: the expression that is asked about. `asked`: the names on the way here. */
  private is(e: ts.Expression, what: What, of: ts.Expression, asked: Set<ts.Node>): boolean {
    const x = skipOuter(e);
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      return !!d && this.isNamed(d, what, of, asked);
    }
    if (what === "db") return ts.isPropertyAccessExpression(x) && x.name.text === "db" && this.is(x.expression, "both", of, asked);
    if (what !== "literal") return false;
    if (ts.isObjectLiteralExpression(x)) return this.isPlain(x);
    const f = ts.isCallExpression(x) && ts.isIdentifier(skipOuter(x.expression)) ? this.a.functionOf(x.expression) : undefined;
    if (!f?.body || isAsync(f) || f.asteriskToken || !this.callsOf(f)) return false;
    const all = this.a.returnsOf(f).map((r) => r && skipOuter(r));
    return all.length > 0 && all.every((r) => !!r && ts.isObjectLiteralExpression(r) && this.isPlain(r));
  }
  private isPlain(o: ts.ObjectLiteralExpression): boolean {
    return o.properties.every((p) => {
      if (ts.isSpreadAssignment(p)) return this.isSeen(p.expression);
      const name = nameOf(p.name);
      if (ts.isAccessor(p) || name === undefined || name === "then" || name === "__proto__") return false;
      return ts.isMethodDeclaration(p) ? !isThis(p) : this.asks.codeOf(ts.isPropertyAssignment(p) ? p.initializer : p.name)?.some(isThis) === false;
    });
  }
  private isNamed(d: ts.Declaration, what: What, of: ts.Expression, asked: Set<ts.Node>): boolean {
    if (asked.has(d)) return true; // (a function that calls itself with its own parameter: the other calls say it)
    asked.add(d);
    const { name } = d as ts.VariableDeclaration;
    if (!name || !ts.isIdentifier(name)) return false;
    if (isConst(d)) return !!d.initializer && this.is(d.initializer, what, of, asked) && this.isLeft(d, what, of);
    const f = d.parent;
    if (!ts.isParameter(d) || !isFnNode(f) || d.initializer || d.dotDotDotToken || usesArguments(f) || !this.isLeft(d, what, of)) return false;
    const i = paramsOf(f).indexOf(d);
    if (this.isHandler(f)) return i === 0 && (what === "ctx" || what === "both");
    return !!this.callsOf(f)?.every((c) => c.arguments.length > i && !c.arguments.slice(0, i + 1).some(ts.isSpreadElement) && this.is(c.arguments[i]!, what, of, asked));
  }
  /** Whether `f` is the handler of a Convex function and nothing else: written in its definition, or by a name that is used there only. */
  private isHandler(f: FnNode): boolean {
    if (!this.a.actionHandlers.has(f) && !this.a.builtOver(f).length) return false;
    const at = ts.isFunctionDeclaration(f) ? f : outerOf(f).parent;
    return !(ts.isFunctionDeclaration(at) || ts.isVariableDeclaration(at)) || (!this.a.references.exposed(at) && this.a.references.of(at).length === 1);
  }
  /** The calls of `f`, where it has a name of its own and each use of that is a plain call: `add(ctx)`. Undefined: something else has it. */
  private callsOf(f: FnNode): readonly ts.CallExpression[] | undefined {
    const at = ts.isFunctionDeclaration(f) ? f : outerOf(f).parent;
    if (!(at === f ? !!f.name : isConst(at) && ts.isIdentifier(at.name)) || this.a.references.exposed(at)) return undefined;
    const out: ts.CallExpression[] = [];
    for (const r of this.a.references.of(at)) {
      if (ts.isTypeQueryNode(r.parent) || ts.isImportSpecifier(r.parent) || ts.isExportSpecifier(r.parent)) continue;
      const x = outerOf(r);
      if (!ts.isIdentifier(r) || !ts.isCallExpression(x.parent) || x.parent.expression !== x) return undefined;
      out.push(x.parent);
    }
    return out.length ? out : undefined;
  }

  /** Whether each use of the name `from`, and of each that gets it there, is on the list. */
  private isLeft(from: ts.Declaration, what: What, of: ts.Expression): boolean {
    const all: Array<readonly [d: ts.Declaration, what: What]> = [[from, what]];
    for (const [d, is] of all)
      if (!this.isUsed(d, is, of, (next, as) => void (all.some(([y, z]) => y === next && z === as) || all.push([next, as])))) return false;
    return true;
  }
  /** The same of `d` itself. `to`: gets the names that have it from there. */
  private isUsed(d: ts.Declaration, what: What, of: ts.Expression, to: (d: ts.Declaration, what: What) => void): boolean {
    const { name } = d as ts.VariableDeclaration;
    // (`const { db, auth } = ctx`: members are read)
    if (ts.isObjectBindingPattern(name)) {
      if (what === "both") for (const b of name.elements) if (b.dotDotDotToken || nameOf(b.propertyName ?? b.name) === "db") to(b, b.dotDotDotToken ? "both" : "db");
      return name.elements.every((b) => nameOf(b.propertyName ?? b.name) !== undefined);
    }
    if (!ts.isIdentifier(name) || this.a.references.exposed(d) || this.a.reassigned(d)) return false;
    return this.a.references.of(d).every((r) => ts.isTypeQueryNode(r.parent) || this.isListed(outerOf(r) as ts.Expression, what, of, to));
  }
  /** Whether what is done with `x`, a use of the object, is on the list. */
  private isListed(x: ts.Expression, what: What, of: ts.Expression, to: (d: ts.Declaration, what: What) => void): boolean {
    const p = x.parent;
    if (ts.isPropertyAccessExpression(p)) {
      const at = outerOf(p) as ts.Expression;
      if (writeOf(p) !== undefined || writeOf(at) !== undefined || ts.isDeleteExpression(at.parent)) return false;
      return what !== "both" || p.name.text !== "db" || this.isListed(at, "db", of, to);
    }
    // (`{ ...ctx }` has the same `db`, `{ ...ctx, db: guarded }` has not.)
    if (ts.isSpreadAssignment(p)) return what !== "both" || p.parent.properties.slice(p.parent.properties.indexOf(p) + 1).some((y) => !!y.name && nameOf(y.name) === "db");
    if (ts.isVariableDeclaration(p)) return p.initializer === x && isConst(p) && (to(p, what), true);
    // (The `Proxy` that is asked about: who has that is asked in uses.ts.)
    if (ts.isNewExpression(p)) return x === outerOf(of) && p.arguments?.[0] === x && this.asks.isProxy(p.expression);
    if (!ts.isCallExpression(p) || p.expression === x) return false;
    const i = p.arguments.indexOf(x);
    const callee = skipOuter(p.expression);
    if (i === 0 && ts.isPropertyAccessExpression(callee) && this.asks.isWeakMap(callee.expression)) return true;
    if (p.arguments.slice(0, i + 1).some(ts.isSpreadElement) || this.a.checker.getTypeAtLocation(callee).flags & ts.TypeFlags.Any || this.asks.isLibrary(this.a.checker.getResolvedSignature(p)?.declaration)) return false;
    const fs = this.asks.targetsOf(p);
    if (!fs?.length) return what !== "literal";
    return fs.every((f) => {
      const its = usesArguments(f) ? undefined : paramsOf(f)[i];
      return !!f.body && !!its && !its.dotDotDotToken && (to(its, what), true);
    });
  }
}
