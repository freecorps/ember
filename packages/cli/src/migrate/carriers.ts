// Classes of the app that only hold a member of Convex's (`ember migrate convex`, #238):
//
//   class Tanks { constructor(readonly db: DatabaseWriter, readonly rows: Tank[]) {} }
//
// By its members such a class looks like a ctx, but `tanks.db.insert(…)` is Convex's own `insert`: there is nothing of the app's to
// speak of where one is handed on (own-members.ts). What is accepted is a list. In the class, in those that it extends and in each
// that extends it, a member that goes by the name of one of a ctx is a field of Convex's type with no value of its own, and what is
// put there is a parameter of the constructor, as a statement of it, for which each `new` and `super(…)` of the class gives a value of
// Convex's type. With any other write that may be to such an object, anywhere in the app, no class counts.
import ts from "typescript";
import { type Analysis, inType, isFnNode, keyOf, outerOf, skipOuter, writeOf } from "./analyze.ts";
import { isNew, writes } from "./own-ctx.ts";

export class Carriers {
  private readonly a: Analysis;
  private readonly names: ReadonlySet<string>;
  /** What a type is of a ctx: `"db"`. */
  private readonly byType: (t: ts.Type) => string | undefined;
  private readonly classes: ts.ClassLikeDeclaration[] = [];
  /** Those with a write that is not listed, and whether there is one that may be to an object of any. */
  private readonly written = new Set<ts.ClassLikeDeclaration>();
  private isLost = false;
  /** The parameters that are put there, and under which name. */
  private readonly puts = new Map<ts.ParameterDeclaration, string>();
  private readonly known = new Map<ts.ClassLikeDeclaration, boolean>();

  constructor(a: Analysis, names: ReadonlySet<string>, byType: (t: ts.Type) => string | undefined) {
    this.a = a;
    this.names = names;
    this.byType = byType;
    a.eachFile((n) => this.scan(n));
  }

  /** Whether each object that goes by the type of `c` has Convex's own members, and no other under their names. */
  has(c: ts.ClassLikeDeclaration): boolean {
    let is = this.known.get(c);
    if (is === undefined) this.known.set(c, (is = !this.isLost && this.isPlain(c)));
    return is;
  }
  private isPlain(c: ts.ClassLikeDeclaration): boolean {
    const all = new Set([c]);
    // (A set goes on over what is added to it: those that it extends, and all that extend one from `c` down.)
    const below = new Set([c]);
    for (const x of below) for (const y of this.classes) if (this.baseOf(y) === x) below.add(y);
    for (const x of below) all.add(x);
    for (let x = this.baseOf(c); x; x = this.baseOf(x)) {
      if (x === "unknown") return false;
      all.add(x);
    }
    return [...all].every((x) => this.baseOf(x) !== "unknown" && !this.written.has(x) && this.isBare(x)) && [...all].every((x) => this.isGivenOwn(x));
  }
  /** What a class extends; `"unknown"`: what is not a class of the app, by its name. */
  private baseOf(c: ts.ClassLikeDeclaration | "unknown"): ts.ClassLikeDeclaration | "unknown" | undefined {
    if (c === "unknown") return undefined;
    const by = c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
    if (!by) return undefined;
    const d = ts.isIdentifier(by) ? this.a.declOf(by) : undefined;
    return d && ts.isClassLike(d) && this.a.inProject(d) ? d : "unknown";
  }
  private isBare(c: ts.ClassLikeDeclaration): boolean {
    if (ts.canHaveDecorators(c) && ts.getDecorators(c)?.length) return false;
    return c.members.every((m) => {
      if (ts.isConstructorDeclaration(m)) return m.parameters.every((p) => !ts.isParameterPropertyDeclaration(p, m) || !ts.isIdentifier(p.name) || !this.names.has(p.name.text) || this.isParameter(p, p.name.text));
      if (ts.isSemicolonClassElement(m) || ts.isClassStaticBlockDeclaration(m)) return true;
      if (!m.name) return false;
      const key = ts.isPrivateIdentifier(m.name) ? "" : keyOf(m.name);
      if (key === undefined) return false;
      if (!this.names.has(key)) return true;
      return ts.isPropertyDeclaration(m) && !!m.type && !m.initializer && !ts.getDecorators(m)?.length && !m.modifiers?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword) && this.byType(this.a.checker.getTypeAtLocation(m.name)) === key;
    });
  }
  /** Whether the class goes nowhere but to a `new`, an `extends`, a type and its own static members, and each call of its constructor gives what is Convex's. */
  private isGivenOwn(c: ts.ClassLikeDeclaration): boolean {
    const f = c.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
    const at = f ? f.parameters.flatMap((p, i) => (this.puts.has(p) ? [[i, this.puts.get(p)!] as const] : [])) : [];
    const isRight = (args: readonly ts.Expression[]): boolean => at.every(([i, name]) => !!args[i] && !args.slice(0, i + 1).some(ts.isSpreadElement) && this.isConvexs(args[i]!, name));
    // (`return other;`: the object is another one.)
    if (!c.name || (f && returnsOne(f.body!))) return false;
    return this.a.references.of(c).every((r) => {
      const x = outerOf(r);
      const p = x.parent;
      if (inType(r) || ts.isExportSpecifier(p) || ts.isImportSpecifier(p) || ts.isImportClause(p)) return true;
      if (ts.isPropertyAccessExpression(p) && p.expression === x) return p.name.text !== "prototype" && p.name.text !== "bind";
      if (ts.isBinaryExpression(p)) return p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && p.right === x;
      if (ts.isNewExpression(p) && p.expression === x) return isRight(p.arguments ?? []);
      if (!ts.isExpressionWithTypeArguments(p) || !ts.isHeritageClause(p.parent) || !ts.isClassLike(p.parent.parent)) return false;
      // (One with no constructor hands on what it is given: not followed.)
      const own = p.parent.parent.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
      if (!own) return !at.length;
      const calls = superCalls(own.body!);
      return calls.length > 0 && calls.every((y) => isRight(y.arguments));
    });
  }
  private isConvexs(e: ts.Expression, name: string): boolean {
    const x = skipOuter(e);
    if (this.a.ctxPath(x)?.slice(1).join(".") === name) return true;
    const t = this.a.checker.getTypeAtLocation(x);
    return !(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && this.byType(t) === name;
  }
  /** `db: DatabaseWriter`, which has what the caller gave. (Who gives another object has the item, there.) */
  private isParameter(p: ts.ParameterDeclaration, name: string): boolean {
    this.puts.set(p, name);
    return ts.isIdentifier(p.name) && !!p.type && !p.initializer && !p.dotDotDotToken && !ts.getDecorators(p)?.length && !this.a.reassigned(p) && this.byType(this.a.checker.getTypeAtLocation(p.name)) === name;
  }

  private scan(n: ts.Node): void {
    if (ts.isTypeNode(n)) return;
    if (ts.isClassLike(n)) this.classes.push(n);
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
      const isWritten = writeOf(n) !== undefined || ts.isDeleteExpression(n.parent);
      const key = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined;
      if (isWritten && (key === undefined || this.names.has(key))) this.write(n, n.expression, key);
    } else if (ts.isCallExpression(n) && n.arguments[0] && writes(n)) this.write(n, n.arguments[0], undefined);
    ts.forEachChild(n, (c) => this.scan(c));
  }
  /** A write of `key` of `of`; with no key, of one that is worked out. */
  private write(n: ts.Node, of: ts.Expression, key: string | undefined): void {
    const x = skipOuter(of);
    if (this.a.ctxPath(x) || isNew(this.a, x)) return;
    if (x.kind === ts.SyntaxKind.ThisKeyword) {
      const c = classAt(n);
      if (!c) this.isLost = true;
      else if (key === undefined || !this.isFirst(n, c, key)) this.written.add(c);
      return;
    }
    const { checker } = this.a;
    const t = checker.getTypeAtLocation(x);
    // (`x.db = …` is one, of whatever `x` is. `x[key] = …`, where `x` may be such an object; of an `any`, that is not seen: in the docs.)
    if (key !== undefined || t.flags & ts.TypeFlags.TypeParameter || [...this.names].some((name) => (t.isUnion() ? t.types : [t]).some((y) => checker.getPropertyOfType(y, name)))) this.isLost = true;
  }
  /** `this.db = db;`, a statement of the constructor of `c`, of its parameter. */
  private isFirst(n: ts.Node, c: ts.ClassLikeDeclaration, name: string): boolean {
    const by = n.parent;
    if (!ts.isBinaryExpression(by) || by.left !== n || by.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isExpressionStatement(by.parent)) return false;
    const f = by.parent.parent.parent;
    if (!ts.isConstructorDeclaration(f) || f.parent !== c || f.body !== by.parent.parent) return false;
    const value = skipOuter(by.right);
    const d = ts.isIdentifier(value) ? this.a.declOf(value) : undefined;
    return !!d && ts.isParameter(d) && d.parent === f && this.isParameter(d, name);
  }
}
function returnsOne(n: ts.Node): boolean {
  if (ts.isReturnStatement(n) && n.expression) return true;
  return !!ts.forEachChild(n, (c) => !isFnNode(c) && !ts.isClassLike(c) && returnsOne(c));
}
function superCalls(n: ts.Node): ts.CallExpression[] {
  const own = ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.SuperKeyword ? [n] : [];
  const below: ts.CallExpression[] = [];
  ts.forEachChild(n, (c) => void (ts.isClassLike(c) || below.push(...superCalls(c))));
  return [...own, ...below];
}
/** The class that `this` is an object of, at `n`. */
function classAt(n: ts.Node): ts.ClassLikeDeclaration | undefined {
  for (let p = n.parent; p; p = p.parent) {
    if (ts.isArrowFunction(p)) continue;
    if (isFnNode(p) || ts.isConstructorDeclaration(p) || ts.isAccessor(p) || ts.isPropertyDeclaration(p)) return ts.isClassLike(p.parent) ? p.parent : undefined;
    if (ts.isClassStaticBlockDeclaration(p)) return undefined;
  }
  return undefined;
}
