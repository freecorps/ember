// Which functions a call may run (#238): a name may stand for more than the first declaration the checker gives for it.
// `RULES[kind].visible` is the `visible` of every entry, `(on ? a : b).load` the one of either, `base.load` the one of
// a subclass, `let` whatever was assigned last. Taken for one function, a call loses its `await` while another of them
// still returns a Promise, and `if (!(await rule.visible(...)))` passes for everyone. The rule: one function when it is
// proven to be that one, else none. What is asked is every object, class and module of the program (not only of the
// functions folder) that has the name, that is written to, or that goes through a function that writes to it.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, skipOuter, writeOf } from "./analyze.ts";

/** A function (or a value that may be one) under a name, in an object literal, a class or a module, or written there. */
type Member = { node: ts.Node; of: ts.ObjectLiteralExpression | ts.ClassLikeDeclaration | ts.SourceFile | ts.Expression; static?: boolean };
/** Whether `n` is `f`, or what holds it (a property, a method, a declaration). */
const holds = (n: ts.Node, f: ts.Node): boolean => n.getSourceFile() === f.getSourceFile() && n.pos <= f.pos && n.end >= f.end;

/** What a property, a member of a class or an access is called; `*` when it is computed. */
const keyOf = (n: ts.Node | undefined): string => {
  if (n && ts.isComputedPropertyName(n)) n = n.expression;
  return n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isPrivateIdentifier(n) || ts.isNumericLiteral(n)) && !(ts.isIdentifier(n) && ts.isComputedPropertyName(n.parent)) ? n.text : "*";
};
const isStatic = (n: ts.Node): boolean => !!ts.getModifiers(n as ts.HasModifiers)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
const isWritten = (n: ts.Expression): boolean => writeOf(n) !== undefined;
/** `Object.assign(x, ...)` and the like: they write members of `x` whose names are not seen here. */
const WRITERS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "set"]);

export class Reach {
  private readonly a: Analysis;
  private index: { members: Map<string, Member[]>; written: Set<ts.Declaration>; spreads: Map<string, Member[]> | undefined; literals: ts.ObjectLiteralExpression[] } | undefined;
  private readonly answers = new Map<ts.Expression, ts.Node[] | undefined>();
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
    if (!this.answers.has(x)) this.answers.set(x, this.ask(x, f));
    return this.answers.get(x);
  }
  private ask(x: ts.Expression, f: FnNode): ts.Node[] | undefined {
    const access = ts.isPropertyAccessExpression(x) ? x : undefined;
    const d = this.a.declOf(access ? access.name : x);
    if (!d) return [];
    const declared = this.several(access?.name ?? x);
    if (this.reassigned(d)) return [d];
    if (!access) return declared.length > 1 ? [d] : undefined;
    if (access.expression.kind === ts.SyntaxKind.SuperKeyword) return undefined;
    if (declared.length > 1) return declared;
    // An export of a module: of that one, when the module is named, not a value that may be another one.
    if ((ts.isVariableDeclaration(d) || ts.isFunctionDeclaration(d)) && this.isModule(access.expression)) return undefined;
    const key = keyOf(access.name);
    const all = [...this.named(key), ...this.named("*")].filter((m) => !holds(m.node, f));
    if (!all.length) return undefined;
    const type = this.typeOf(access.expression);
    // (A Proxy is another object than the one it is made over.)
    const exact = this.isIn(access.expression, f, key);
    const may = (exact ? all.filter((m) => ts.isExpression(m.node) && !ts.isNewExpression(m.node)) : all).filter((m) => this.related(m, type));
    return may.length ? [f, ...may.map((m) => m.node)] : undefined;
  }
  /** The object literals of the program with a member of one of these names. */
  objects(names: readonly string[]): Set<ts.ObjectLiteralExpression> {
    return new Set(names.flatMap((k) => (this.all().members.get(k) ?? []).flatMap((m) => (!ts.isExpression(m.node) && !ts.isSourceFile(m.of) && ts.isObjectLiteralExpression(m.of) ? [m.of] : []))));
  }
  /** What a member of one of these names is written to (`x` of `x.db = ...`). */
  writtenTo(names: readonly string[]): ts.Expression[] {
    return names.flatMap((k) => (this.all().members.get(k) ?? []).flatMap((m) => (ts.isPropertyAccessExpression(m.node) ? [m.node.expression] : [])));
  }
  /** What has a member of this name: written there, or brought by a spread. */
  private named(key: string): Member[] {
    const all = this.all();
    if (!all.spreads) {
      all.spreads = new Map();
      for (const o of all.literals)
        for (const p of o.properties) {
          if (!ts.isSpreadAssignment(p)) continue;
          const t = this.typeOf(p.expression);
          for (const q of (t.isUnion() ? t.types : [t]).flatMap((u) => this.a.checker.getPropertiesOfType(this.a.checker.getApparentType(u)))) {
            const m: Member = { node: q.valueDeclaration ?? p, of: o };
            const list = all.spreads.get(q.name);
            if (list) list.push(m);
            else all.spreads.set(q.name, [m]);
          }
        }
    }
    return [...(all.members.get(key) ?? []), ...(all.spreads.get(key) ?? [])];
  }
  /** Whether `e` names a module (`import * as lib`, `lib.users`, a `const` of one, `await import(...)`). */
  private isModule(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (ts.isAwaitExpression(x)) return this.isModule(x.expression, depth);
    if (ts.isCallExpression(x)) return x.expression.kind === ts.SyntaxKind.ImportKeyword;
    if (!ts.isIdentifier(x) && !ts.isPropertyAccessExpression(x)) return false;
    let s = this.a.symbolOf(ts.isIdentifier(x) ? x : x.name);
    if (s && s.flags & ts.SymbolFlags.Alias) s = this.a.checker.getAliasedSymbol(s);
    if (s && s.flags & ts.SymbolFlags.Module && !(s.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Function | ts.SymbolFlags.Variable))) return true;
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    return !!init && depth < 8 && this.isModule(init, depth + 1);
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
  private isIn(e: ts.Expression, f: FnNode, key: string): boolean {
    const x = skipOuter(e);
    const c = ts.isIdentifier(x) || ts.isPropertyAccessExpression(x) ? this.a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x) : undefined;
    if (c && ts.isClassDeclaration(c)) return true;
    const o = this.origin(e, 0);
    if (!o) return false;
    if (ts.isNewExpression(o)) return this.made(this.a.declOf(skipOuter(o.expression)), f, key, 0);
    return f.parent === o || o.properties.some((p) => ts.isPropertyAssignment(p) && skipOuter(p.initializer) === f);
  }
  /** Whether an instance of `c` has `f` under this name: its own, or inherited and not overridden on the way. */
  private made(c: ts.Declaration | undefined, f: FnNode, key: string, depth: number): boolean {
    if (!c || !ts.isClassLike(c) || depth > 16) return false;
    const own = c.members.filter((m) => m.name && !(isFnNode(m) && !m.body) && !isStatic(m) && [key, "*"].includes(keyOf(m.name)));
    if (own.length) return own.every((m) => holds(m, f));
    const base = c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
    return !!base && this.made(this.a.declOf(skipOuter(base.expression)), f, key, depth + 1);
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
        if (!type || [...this.named(x.name.text), ...this.named("*")].some((m) => ts.isExpression(m.node) && this.related(m, type))) return undefined;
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
    // A generic class or a type with arguments is not ruled out by them: only by a member it does not have.
    const generic = (t: ts.Type) => !!(t.flags & ts.TypeFlags.TypeParameter) || !!(t as ts.TypeReference).target?.typeParameters?.length;
    const has = (x: ts.Type, y: ts.Type) => c.getPropertiesOfType(y).every((p) => p.flags & ts.SymbolFlags.Optional || c.getPropertyOfType(x, p.name));
    const fits = (x: ts.Type, y: ts.Type) => parts(y).some((p) => c.isTypeAssignableTo(x, p) || ((generic(x) || generic(p)) && !!c.getPropertiesOfType(p).length && has(x, p)));
    if (ts.isSourceFile(m.of)) {
      const s = c.getSymbolAtLocation(m.of);
      return !s || fits(c.getTypeOfSymbolAtLocation(s, m.of), to);
    }
    if (ts.isClassLike(m.of)) {
      const s = c.getSymbolAtLocation(m.of.name ?? m.of);
      return !s || fits(m.static ? c.getTypeOfSymbolAtLocation(s, m.of) : c.getDeclaredTypeOfSymbol(s), to);
    }
    const t = c.getWidenedType(this.typeOf(m.of));
    // `obj[prop] = value` on an `any` says nothing of which object, or which member: it would be all. When the `any` is
    // a parameter, what the function is given counts instead (`given`).
    if (t.flags & ts.TypeFlags.Any && ts.isExpression(m.node) && !ts.isPropertyAccessExpression(m.node)) return false;
    // (An object that is written to: it may be the one the call reads, under a wider or a narrower type.)
    return fits(t, to) || (ts.isExpression(m.node) && parts(t).some((p) => fits(to, p)));
  }

  /** Every member of the program's sources by its name, and the variables and parameters that are assigned again. One walk. */
  private all(): NonNullable<Reach["index"]> {
    if (this.index) return this.index;
    const members = new Map<string, Member[]>();
    const written = new Set<ts.Declaration>();
    const literals: ts.ObjectLiteralExpression[] = [];
    const modules = new Set<ts.SourceFile>();
    const calls = new Map<string, Array<ts.CallExpression | ts.NewExpression>>();
    /** The names a function is imported under, by its own (`import { install as put }`). */
    const aliases = new Map<string, Set<string>>();
    const writes: Array<{ key: string; m: Member }> = [];
    const add = (key: string, m: Member) => {
      const list = members.get(key);
      if (list) list.push(m);
      else members.set(key, [m]);
    };
    const write = (key: string, m: Member) => {
      add(key, m);
      writes.push({ key, m });
    };
    const module = (at: ts.Node | undefined) => {
      const sf = at && this.a.checker.getSymbolAtLocation(at)?.valueDeclaration;
      if (sf && ts.isSourceFile(sf) && !sf.isDeclarationFile) modules.add(sf);
    };
    const visit = (n: ts.Node): void => {
      if (ts.isObjectLiteralExpression(n)) {
        for (const p of n.properties) if (!ts.isSpreadAssignment(p)) add(keyOf(p.name), { node: p, of: n });
        if (n.properties.some(ts.isSpreadAssignment)) literals.push(n);
      } else if (ts.isClassLike(n)) {
        for (const p of n.members) if (p.name && !(isFnNode(p) && !p.body)) add(keyOf(p.name), { node: p, of: n, static: isStatic(p) });
      } else if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        if (isWritten(n)) write(ts.isPropertyAccessExpression(n) ? keyOf(n.name) : keyOf(ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression : undefined), { node: n, of: n.expression });
      } else if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const callee = skipOuter(n.expression);
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : undefined;
        if (n.expression.kind === ts.SyntaxKind.ImportKeyword) module(n.arguments?.[0]);
        else if (name && n.arguments?.length) {
          const on = ts.isNewExpression(n) ? name === "Proxy" : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && ["Object", "Reflect"].includes(callee.expression.text) && WRITERS.has(name);
          if (on) {
            if (!ts.isObjectLiteralExpression(skipOuter(n.arguments[0]!))) write("*", { node: n, of: n.arguments[0]! });
          } else {
            const list = calls.get(name);
            if (list) list.push(n);
            else calls.set(name, [n]);
          }
        }
      } else if (ts.isIdentifier(n) && isWritten(n)) {
        // (`({ visible } = B)` writes the variable, not the property.)
        const d = this.a.declOf(ts.isShorthandPropertyAssignment(n.parent) ? n.parent : n);
        if (d) written.add(d);
      } else if (ts.isNamespaceImport(n)) module(n.parent.parent.moduleSpecifier);
      else if (ts.isNamespaceExport(n)) module(n.parent.moduleSpecifier);
      else if (ts.isImportSpecifier(n) && n.propertyName) aliases.set(n.propertyName.text, (aliases.get(n.propertyName.text) ?? new Set()).add(n.name.text));
      ts.forEachChild(n, visit);
    };
    for (const sf of this.a.program.getSourceFiles()) if (!sf.isDeclarationFile && !/[\\/]node_modules[\\/]/.test(sf.fileName)) visit(sf);
    for (const sf of modules) {
      const s = this.a.checker.getSymbolAtLocation(sf);
      for (const x of s ? this.a.checker.getExportsOfModule(s) : []) {
        const d = (x.flags & ts.SymbolFlags.Alias ? this.a.checker.getAliasedSymbol(x) : x).valueDeclaration;
        if (d) add(x.name, { node: d, of: sf });
      }
    }
    // A function that writes to what it is given (`install(A, IO)`, `wrap(A)` over a Proxy): each argument is written to.
    const seen = new Set<string>();
    for (const { key, m } of writes) {
      if (ts.isClassLike(m.of) || ts.isSourceFile(m.of)) continue;
      // (`const t: any = A`: what is written to is A.)
      const held = ts.isIdentifier(skipOuter(m.of)) ? this.a.declOf(skipOuter(m.of)) : undefined;
      if (held && ts.isVariableDeclaration(held) && held.initializer && this.typeOf(m.of).flags & ts.TypeFlags.Any && !seen.has(`${held.pos} ${key} ${held.getSourceFile().fileName}`)) {
        seen.add(`${held.pos} ${key} ${held.getSourceFile().fileName}`);
        write(key, { node: m.node, of: held.initializer });
      }
      const p = this.parameter(m.of);
      if (!p || seen.has(`${p.pos} ${p.end} ${key} ${p.getSourceFile().fileName}`)) continue;
      seen.add(`${p.pos} ${p.end} ${key} ${p.getSourceFile().fileName}`);
      const at = p.parent.parameters.indexOf(p);
      const name = nameOfFn(p.parent);
      for (const n of name ? [name, ...(aliases.get(name) ?? [])] : [])
        for (const c of calls.get(n) ?? []) {
          const callee = skipOuter(c.expression);
          const d = this.a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
          if (!d || !(d === p.parent || holds(d, p.parent) || d.parent === p.parent.parent)) continue;
          for (const x of p.dotDotDotToken ? c.arguments!.slice(at) : c.arguments!.slice(at, at + 1)) write(key, { node: c, of: ts.isSpreadElement(x) ? x.expression : x });
        }
    }
    return (this.index = { members, written, spreads: undefined, literals });
  }
  /** The parameter an expression is, through `const`s. */
  private parameter(e: ts.Expression, depth = 0): ts.ParameterDeclaration | undefined {
    const x = skipOuter(e);
    if (!ts.isIdentifier(x) || depth > 8) return undefined;
    const d = this.a.declOf(x);
    if (d && ts.isParameter(d)) return d;
    return d && ts.isVariableDeclaration(d) && d.initializer ? this.parameter(d.initializer, depth + 1) : undefined;
  }
}
/** The name a function is called by: its own, or its variable's or property's. */
function nameOfFn(f: ts.SignatureDeclaration): string | undefined {
  if (f.name) return keyOf(f.name);
  let p: ts.Node = f.parent;
  while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) p = p.parent;
  return ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) ? keyOf(p.name) : undefined;
}
