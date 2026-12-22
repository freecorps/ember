// Which functions a call may run (#238): a name may stand for more than the first declaration the checker gives for it.
// `RULES[kind].visible` is the `visible` of every entry, `(on ? a : b).load` the one of either, `base.load` the one of
// a subclass, `let` whatever was assigned last. Taken for one function, a call loses its `await` while another of them
// still returns a Promise, and `if (!(await rule.visible(...)))` passes for everyone. The rule: one function when it is
// certainly that one, else none.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, skipOuter, writeOf } from "./analyze.ts";

/** A function (or a value that may be one) under a name, in an object literal or a class, or written there. */
type Member = { node: ts.Node; of: ts.ObjectLiteralExpression | ts.ClassLikeDeclaration | ts.Expression; static?: boolean };

/** What a property, a member of a class or an access is called; `*` when it is computed. */
const keyOf = (n: ts.Node | undefined): string => {
  if (n && ts.isComputedPropertyName(n)) n = n.expression;
  return n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isPrivateIdentifier(n) || ts.isNumericLiteral(n)) && !(ts.isIdentifier(n) && ts.isComputedPropertyName(n.parent)) ? n.text : "*";
};
const isWritten = (n: ts.Expression): boolean => writeOf(n) !== undefined;
/** `Object.assign(x, ...)` and the like: they write members of `x` whose names are not seen here. */
const WRITERS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "set"]);

export class Reach {
  private readonly a: Analysis;
  private index: { members: Map<string, Member[]>; written: Set<ts.Declaration> } | undefined;
  constructor(a: Analysis) {
    this.a = a;
  }

  /** Whether a variable or a parameter is given another value after its declaration. */
  reassigned(d: ts.Declaration): boolean {
    return this.all().written.has(d);
  }

  /** Every function `e` may name when it is not certainly `f`, the one of the first declaration; undefined when it is. */
  others(e: ts.Expression, f: FnNode): ts.Node[] | undefined {
    const x = skipOuter(e);
    const access = ts.isPropertyAccessExpression(x) ? x : undefined;
    const d = this.a.declOf(access ? access.name : x);
    if (!d) return [];
    if (ts.isVariableDeclaration(d)) return this.reassigned(d) || this.several(access?.name ?? x).length > 1 ? [d] : undefined;
    if (!access || ts.isFunctionDeclaration(d) || access.expression.kind === ts.SyntaxKind.SuperKeyword) return undefined;
    const declared = this.several(access.name);
    if (declared.length > 1) return declared;
    const key = keyOf(access.name);
    const { members } = this.all();
    const writes = (k: string) => (members.get(k) ?? []).filter((m) => ts.isExpression(m.node));
    const same = [...(members.get(key) ?? []), ...(members.get("*") ?? [])].filter((m) => !(m.node.pos <= f.pos && m.node.end >= f.end));
    if (!same.length) return undefined;
    const type = this.typeOf(access.expression);
    const exact = this.isIn(access.expression, f);
    const may = (exact ? [...writes(key), ...writes("*")] : same).filter((m) => this.related(m, type));
    return may.length ? [f, ...may.map((m) => m.node)] : undefined;
  }

  /** The declarations of a name: one, or one per member of a union or an intersection (overloads count as one). */
  private several(name: ts.Node): ts.Declaration[] {
    const out: ts.Declaration[] = [];
    let s = this.a.symbolOf(name);
    if (s && s.flags & ts.SymbolFlags.Alias) s = this.a.checker.getAliasedSymbol(s);
    for (const d of s?.declarations ?? []) if (!ts.isModuleDeclaration(d) && !ts.isTypeAliasDeclaration(d) && !ts.isInterfaceDeclaration(d) && !out.some((o) => o.parent === d.parent)) out.push(d);
    return out;
  }

  /** Whether `e` is certainly the object that has `f`: its literal, a class by its name, or an instance made with `new`, through `const`s. */
  private isIn(e: ts.Expression, f: FnNode): boolean {
    const x = skipOuter(e);
    const c = ts.isIdentifier(x) || ts.isPropertyAccessExpression(x) ? this.a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x) : undefined;
    if (c && ts.isClassDeclaration(c)) return true;
    const o = this.origin(e, 0);
    if (!o || ts.isNewExpression(o)) return !!o;
    return f.parent === o || o.properties.some((p) => ts.isPropertyAssignment(p) && skipOuter(p.initializer) === f);
  }
  private readonly tracing = new Set<ts.Node>();
  private origin(e: ts.Expression, depth: number): ts.ObjectLiteralExpression | ts.NewExpression | undefined {
    const x = skipOuter(e);
    if (depth > 8 || this.tracing.has(x)) return undefined;
    this.tracing.add(x);
    try {
      const to = (y: ts.Expression) => this.origin(y, depth + 1);
      if (ts.isObjectLiteralExpression(x)) return x;
      if (ts.isNewExpression(x)) {
        const c = this.a.declOf(skipOuter(x.expression));
        return c && ts.isClassLike(c) ? x : undefined;
      }
      if (ts.isAwaitExpression(x)) return to(x.expression);
      if (ts.isIdentifier(x)) {
        const init = this.a.constInit(x);
        return init && to(init);
      }
      if (ts.isPropertyAccessExpression(x)) {
        const d = this.a.declOf(x.name);
        // `users.get` of a module: `import * as lib`, `lib.users.get`.
        if (d && ts.isVariableDeclaration(d)) return d.initializer && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const && this.a.inProject(d) ? to(d.initializer) : undefined;
        const o = to(x.expression);
        const p = o && ts.isObjectLiteralExpression(o) && !o.properties.some((q) => ts.isSpreadAssignment(q) || keyOf(q.name) === "*") ? o.properties.filter((q) => keyOf(q.name) === x.name.text) : [];
        const type = p.length === 1 ? this.typeOf(x.expression) : undefined;
        if (!type || [...(this.all().members.get(x.name.text) ?? []), ...(this.all().members.get("*") ?? [])].some((m) => ts.isExpression(m.node) && this.related(m, type))) return undefined;
        return ts.isPropertyAssignment(p[0]!) ? to(p[0].initializer) : undefined;
      }
      if (ts.isCallExpression(x)) {
        const callee = skipOuter(x.expression);
        if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Object" && callee.name.text === "freeze") return x.arguments[0] && to(x.arguments[0]);
        const g = this.a.functionOf(callee);
        // (`null` has no such function: what is called there is the other one.)
        const [r, ...more] = (g ? this.a.returnsOf(g) : []).filter((y) => y && skipOuter(y).kind !== ts.SyntaxKind.NullKeyword && !(ts.isIdentifier(skipOuter(y)) && (skipOuter(y) as ts.Identifier).text === "undefined"));
        return r && !more.length ? to(r) : undefined;
      }
      return undefined;
    } finally {
      this.tracing.delete(x);
    }
  }

  private typeOf(e: ts.Expression): ts.Type {
    return this.a.checker.getTypeAtLocation(skipOuter(e));
  }
  /** Whether a value of the type `to` may be the object or the instance `m` is in. */
  private related(m: Member, to: ts.Type): boolean {
    const c = this.a.checker;
    const parts = (t: ts.Type): ts.Type[] => (t.isUnion() ? t.types.flatMap(parts) : [c.getApparentType(t)]);
    const fits = (x: ts.Type, y: ts.Type) => parts(y).some((p) => c.isTypeAssignableTo(x, p));
    if (ts.isClassLike(m.of)) {
      const s = c.getSymbolAtLocation(m.of.name ?? m.of);
      return !s || fits(m.static ? c.getTypeOfSymbolAtLocation(s, m.of) : c.getDeclaredTypeOfSymbol(s), to);
    }
    const t = c.getWidenedType(this.typeOf(m.of));
    // `obj[prop] = value` on an `any` (a Proxy's trap) says nothing of which object, or which member: it would be all.
    if (t.flags & ts.TypeFlags.Any && ts.isExpression(m.node) && !ts.isPropertyAccessExpression(m.node)) return false;
    // (An object that is written to: it may be the one the call reads, under a wider or a narrower type.)
    return fits(t, to) || (ts.isExpression(m.node) && parts(t).some((p) => fits(to, p)));
  }

  /** Every member of the project by its name, and the variables and parameters that are assigned again. One walk. */
  private all(): NonNullable<Reach["index"]> {
    if (this.index) return this.index;
    const members = new Map<string, Member[]>();
    const written = new Set<ts.Declaration>();
    const add = (key: string, m: Member) => {
      const list = members.get(key);
      if (list) list.push(m);
      else members.set(key, [m]);
    };
    const visit = (n: ts.Node): void => {
      if (ts.isObjectLiteralExpression(n)) {
        for (const p of n.properties) if (!ts.isSpreadAssignment(p)) add(keyOf(p.name), { node: p, of: n });
      } else if (ts.isClassLike(n)) {
        for (const p of n.members)
          if (p.name && !(isFnNode(p) && !p.body)) add(keyOf(p.name), { node: p, of: n, static: !!ts.getModifiers(p as ts.HasModifiers)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword) });
      } else if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        if (isWritten(n)) add(ts.isPropertyAccessExpression(n) ? keyOf(n.name) : keyOf(ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression : undefined), { node: n, of: n.expression });
      } else if (ts.isCallExpression(n)) {
        const callee = skipOuter(n.expression);
        const on = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && ["Object", "Reflect"].includes(callee.expression.text) && WRITERS.has(callee.name.text) ? n.arguments[0] : undefined;
        if (on && !ts.isObjectLiteralExpression(skipOuter(on))) add("*", { node: n, of: on });
      } else if (ts.isIdentifier(n) && isWritten(n)) {
        const d = this.a.declOf(n);
        if (d) written.add(d);
      }
      ts.forEachChild(n, visit);
    };
    for (const sf of this.a.program.getSourceFiles()) if (this.a.files.has(sf.fileName)) visit(sf);
    return (this.index = { members, written });
  }
}
