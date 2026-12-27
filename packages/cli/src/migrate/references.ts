// The uses of what the app declares (`ember migrate convex`), by symbol: every identifier of every file of the program
// that is not a declaration file or a package, its aliases followed to the end (`import { a as b }`, `export { a as b }
// from`, `export *`, through any number of modules). A module whose namespace leaves (`import()`, `require`,
// `export * as`, `f(ns)`) exposes all it exports, what it exports from others included: their uses are not all here.
// An import that does not resolve (a path alias of a tsconfig that is not read here) may be of whatever has that name.
// `test/references-check.ts` holds this index to the language service's own `findReferences`.

import ts from "typescript";
import { outerOf, skipOuter, writeOf, type Analysis } from "./analyze.ts";

/** Written by the app, in its functions directory or beside it: not a declaration file, nor a package. */
export const isOwn = (sf: ts.SourceFile): boolean => !sf.isDeclarationFile && !/\/node_modules\//.test(sf.fileName);

const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;
/** The same, and `test.setup.ts`, which only tests have run for them. */
const TEST_OR_SETUP = /(\.(test|spec)|(^|\/)test\.setup)\.[cm]?[jt]sx?$/;
const deployed = new Map([TEST, TEST_OR_SETUP].map((names) => [names, new WeakMap<ts.Program, Set<ts.SourceFile>>()]));
/** A test is not deployed: what it calls is no caller. One that the app imports is no test, whatever its name. */
export function isTest(program: ts.Program, sf: ts.SourceFile, names = TEST): boolean {
  const isNamedSo = (f: ts.SourceFile) => names.test(f.fileName);
  if (!isNamedSo(sf)) return false;
  let app = deployed.get(names)!.get(program);
  if (!app) {
    deployed.get(names)!.set(program, (app = new Set(program.getSourceFiles().filter((f) => isOwn(f) && !isNamedSo(f)))));
    const checker = program.getTypeChecker();
    for (const f of app) {
      const visit = (n: ts.Node): void => {
        const spec = ts.isImportDeclaration(n) || ts.isExportDeclaration(n) ? n.moduleSpecifier : ts.isExternalModuleReference(n) ? n.expression : ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText() === "require") ? n.arguments[0] : undefined;
        const to = spec && checker.getSymbolAtLocation(spec)?.declarations?.find(ts.isSourceFile);
        if (to) app!.add(to);
        ts.forEachChild(n, visit);
      };
      visit(f);
    }
  }
  return !app.has(sf);
}

/** The text a declaration is looked up by. A computed name (`["user"]`) has none: `of` would miss its uses. */
export const textOf = (name: ts.Node | undefined): string | undefined => (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)) ? name.text : undefined);

/** A namespace may go anywhere whole, with all that is in it. */
export const isInNamespace = (n: ts.Node): boolean => {
  let p: ts.Node | undefined = n.parent;
  while (p && !ts.isModuleBlock(p)) p = p.parent;
  return !!p;
};

type Heritage = Record<"up" | "down", Map<ts.Node, Set<ts.Node>>>;

export class References {
  private readonly a: Analysis;
  private readonly checker: ts.TypeChecker;
  /** By the declaration they name; members (`x.name`) apart, by their text. */
  private readonly plain = new Map<ts.Node, ts.Identifier[]>();
  private readonly members = new Map<string, ts.Identifier[]>();
  /** Every other name something is imported or exported under, in any file. */
  private readonly renamed = new Map<string, Set<string>>();
  private readonly exposures = new Map<ts.Node, ts.Node>();
  /** Every module that is taken whole, each time. */
  private readonly wholes: Array<{ m: ts.Symbol; at: ts.Node }> = [];
  /** Imports that do not resolve: by the name they ask for, and of a whole module, by the last part of its path. */
  private readonly lost = { names: new Map<string, ts.Node>(), modules: new Map<string, ts.Node>() };
  private readonly walked = new Set<ts.Symbol>();
  private readonly resolved = new Map<ts.Identifier, readonly ts.Declaration[]>();
  private readonly writes = new Map<ts.Node, boolean>();
  private readonly found = new Map<ts.Node, readonly ts.Identifier[]>();
  /** The names of the app's getters; "" for one whose name is made as it runs. */
  private readonly getters = new Set<string>();

  constructor(a: Analysis) {
    this.a = a;
    this.checker = a.checker;
    a.eachFile((sf) => this.walk(sf), (sf) => isOwn(sf) && !isTest(a.program, sf));
    this.guess();
  }

  /** The uses of what `d` declares: not its imports and exports, nor its types. */
  of(d: ts.Node): readonly ts.Identifier[] {
    const hit = this.found.get(d);
    if (hit) return hit;
    const own = textOf((d as ts.VariableDeclaration).name);
    const names = new Set<string>(own === undefined ? [] : [own]);
    if (ts.isExportAssignment(d) || ts.getCombinedModifierFlags(d as ts.Declaration) & ts.ModifierFlags.Default) names.add("default");
    for (const n of names) for (const m of this.renamed.get(n) ?? []) names.add(m);
    const out = [...(this.plain.get(d) ?? [])];
    for (const name of names) for (const n of this.members.get(name) ?? []) if (this.declared(n).includes(d as ts.Declaration)) out.push(n);
    this.found.set(d, out);
    // (`q.note()` of a `Quiet`: that of a class that extends it, or implements it, too.)
    for (const b of this.above(d)) for (const n of this.of(b)) if (!out.includes(n)) out.push(n);
    return out;
  }
  /**
   * The uses of a method by the type of a class that it overrides it in, or of one that overrides it: `desk.whoIs(ctx)`, of
   * a `Desk` that is a `NightDesk`. (Not one by a type that only looks the same: `named` has all.)
   */
  ofKin(d: ts.Node): readonly ts.Identifier[] {
    const name = ts.isClassElement(d) ? textOf(d.name) : undefined;
    if (name === undefined || !this.members.has(name)) return [];
    const kin = this.kinOf(d as ts.ClassElement, name).filter((m) => m !== d);
    return kin.length ? this.named(name).filter((n) => this.declared(n).some((x) => kin.includes(x)) && !this.declared(n).includes(d as ts.Declaration)) : [];
  }
  /** Whether `f` is a method that another class has too, in what its own extends or in what extends it: a call by its type may be of that one. */
  hasKin(f: ts.Node): boolean {
    const d = ts.isPropertyDeclaration(f.parent) ? f.parent : f;
    const name = ts.isClassElement(d) && ts.isClassLike(d.parent) ? textOf(d.name) : undefined;
    return name !== undefined && this.kinOf(d as ts.ClassElement, name).some((m) => m !== d);
  }
  /** Every `x.name` in the app, whatever it is of. */
  named(name: string): readonly ts.Identifier[] {
    return this.members.get(name) ?? [];
  }
  /** A member of a class, and those of its name in what the class extends or implements, and in what extends it, at any depth. */
  private kinOf(d: ts.ClassElement, name: string): ts.Node[] {
    const isStatic = (m: ts.Node) => !!(ts.getCombinedModifierFlags(m as ts.Declaration) & ts.ModifierFlags.Static);
    const { up, down } = this.heritage;
    return [up, down].flatMap((next) => {
      const seen = new Set<ts.Node>([d.parent]);
      for (const c of seen) for (const other of next.get(c) ?? []) seen.add(other);
      return [...seen].flatMap((c) => (ts.isClassLike(c) || ts.isInterfaceDeclaration(c) ? (c.members as ts.NodeArray<ts.ClassElement | ts.TypeElement>).filter((m) => textOf(m.name) === name && isStatic(m) === isStatic(d)) : []));
    });
  }
  /** Each class and interface of the app: those that it names in `extends` or `implements`, and those that name it there. */
  private get heritage(): Heritage {
    if (this.related) return this.related;
    const out: Heritage = { up: new Map(), down: new Map() };
    const link = (of: Map<ts.Node, Set<ts.Node>>, a: ts.Node, b: ts.Node) => void of.set(a, (of.get(a) ?? new Set()).add(b));
    const visit = (n: ts.Node): void => {
      if (ts.isClassLike(n) || ts.isInterfaceDeclaration(n))
        for (const t of (n.heritageClauses ?? []).flatMap((h) => h.types)) {
          const type = this.checker.getTypeAtLocation(t);
          for (const b of (type.isIntersection() ? type.types : [type]).flatMap((x) => x.symbol?.declarations ?? [])) {
            link(out.up, n, b);
            link(out.down, b, n);
          }
        }
      ts.forEachChild(n, visit);
    };
    this.a.eachFile(visit);
    return (this.related = out);
  }
  private related: Heritage | undefined;
  /** Whether `r` names `d` itself, not what `d` overrides. */
  names(r: ts.Identifier, d: ts.Declaration): boolean {
    return this.declared(r).includes(d);
  }
  /** What a member of a class is another one of: of the class it extends, of an interface it implements. */
  private above(d: ts.Node): readonly ts.Declaration[] {
    const name = ts.isClassElement(d) && ts.isClassLike(d.parent) ? textOf(d.name) : undefined;
    if (name === undefined) return [];
    const types = ((d.parent as ts.ClassLikeDeclaration).heritageClauses ?? []).flatMap((h) => [...h.types]);
    return types.flatMap((t) => this.checker.getTypeAtLocation(t).getProperty(name)?.declarations ?? []).filter((b) => b !== d && !b.getSourceFile().isDeclarationFile);
  }
  /** Whether one of its uses gives it another value. */
  isWritten(d: ts.Node): boolean {
    let hit = this.writes.get(d);
    if (hit === undefined) this.writes.set(d, (hit = this.of(d).some((r) => writeOf(r) !== undefined)));
    return hit;
  }
  /**
   * Whether nothing that is deployed names `d`, which its module exports by its own name: only tests, and `test.setup.ts`, do. Not one
   * that another module has a name for, by an import that it does not use or by `export * from` too: that is no use of it, and what
   * is behind it may be.
   */
  isForTests(d: ts.Node): boolean {
    const isLeft = (n: ts.Node): boolean => isTest(this.a.program, n.getSourceFile(), TEST_OR_SETUP);
    if (this.exposed(d) || this.of(d).some((r) => !isLeft(r))) return false;
    if (!this.passed) {
      const passed = (this.passed = new Set());
      const add = (s: ts.Symbol | undefined): void => (s ? this.target(s).declarations : undefined)?.forEach((x) => passed.add(x));
      for (const sf of this.a.program.getSourceFiles()) {
        if (!isOwn(sf) || isLeft(sf)) continue;
        for (const st of sf.statements) {
          const names = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : ts.isExportDeclaration(st) ? st.exportClause : undefined;
          if (ts.isImportDeclaration(st) && st.importClause?.name) add(this.checker.getSymbolAtLocation(st.importClause.name));
          if (names && (ts.isNamedImports(names) || ts.isNamedExports(names))) for (const x of names.elements) add(this.checker.getSymbolAtLocation(x.name));
          if (ts.isExportDeclaration(st) && !st.exportClause && st.moduleSpecifier) {
            const m = this.checker.getSymbolAtLocation(st.moduleSpecifier);
            if (m) this.checker.getExportsOfModule(m).forEach(add);
          }
        }
      }
    }
    return !this.passed.has(d);
  }
  private passed: Set<ts.Node> | undefined;
  /** Where the module that exports `d` is taken whole, if one is: uses of it may not be in `of`. */
  exposed(d: ts.Node): ts.Node | undefined {
    return this.exposures.get(d);
  }
  /** Every place where a module that exports `d` is taken whole. */
  exposedAt(d: ts.Node): ts.Node[] {
    const has = (m: ts.Symbol, depth: number): boolean =>
      this.checker.getExportsOfModule(m).some((e) => {
        const s = this.target(e);
        return !!s.declarations?.includes(d as ts.Declaration) || (depth < 8 && !!(s.flags & ts.SymbolFlags.Module) && has(s, depth + 1));
      });
    return this.exposed(d) ? this.wholes.filter((w) => has(w.m, 0)).map((w) => w.at) : [];
  }

  /**
   * Whether to read `m` (`x.name`, `x["name"]`) may run a getter of the app: that of its type, or, where the type only says
   * that there is a member, of that name. A field of a row, or of an object that is written out, is none.
   */
  isGetter(m: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean {
    const key = ts.isPropertyAccessExpression(m) ? m.name : skipOuter(m.argumentExpression);
    const s = this.checker.getSymbolAtLocation(key) ?? (ts.isStringLiteralLike(key) ? this.checker.getTypeAtLocation(m.expression).getProperty(key.text) : undefined);
    if (s && s.flags & ts.SymbolFlags.Accessor) return true;
    if (!this.getters.size || this.checker.isArrayLikeType(this.checker.getTypeAtLocation(m.expression))) return false;
    return (this.getters.has("") || this.getters.has(textOf(key) ?? "") || textOf(key) === undefined) && !(s?.declarations?.length && s.declarations.every((d) => ts.isPropertyAssignment(d) || ts.isShorthandPropertyAssignment(d)));
  }

  private walk(sf: ts.SourceFile): void {
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return this.renames(n);
      if (ts.isImportEqualsDeclaration(n)) {
        if (ts.isExternalModuleReference(n.moduleReference)) this.open(n.moduleReference.expression, n);
        else {
          this.rename(ts.isIdentifier(n.moduleReference) ? n.moduleReference : n.moduleReference.right, n.name);
          // (`import * as K from "./k"; import Q = K;`, also `import at = K.LIST` in a namespace: what is done to `Q`, or by it, is not looked for.)
          let of: ts.EntityName = n.moduleReference;
          while (ts.isQualifiedName(of)) of = of.left;
          const s = this.symbolOf(of);
          const m = s && this.target(s);
          if (m && m.flags & ts.SymbolFlags.Module) this.expose(m, n);
        }
        return;
      }
      if (ts.isExportAssignment(n) && ts.isIdentifier(skipOuter(n.expression))) this.rename(skipOuter(n.expression) as ts.Identifier, "default");
      if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) this.open(n.arguments[0], n);
      if (ts.isIdentifier(n)) this.use(n);
      if (ts.isGetAccessor(n)) this.getters.add(textOf(n.name) ?? "");
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  private use(n: ts.Identifier): void {
    if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) {
      const list = this.members.get(n.text);
      if (list) list.push(n);
      else this.members.set(n.text, [n]);
      return;
    }
    const s = this.symbolOf(n);
    const ns = s?.declarations?.find(ts.isNamespaceImport);
    if (ns) {
      const x = outerOf(n);
      if (!(ts.isPropertyAccessExpression(x.parent) && x.parent.expression === x && x === n)) this.open(ns.parent.parent.moduleSpecifier, n);
      return;
    }
    // (Its own name in a declaration, that of an overload too.)
    if (s?.declarations?.some((d) => (d as ts.VariableDeclaration).name === n)) return;
    for (const d of s?.declarations ?? []) {
      const list = this.plain.get(d);
      if (list) list.push(n);
      else this.plain.set(d, [n]);
    }
  }
  private renames(n: ts.ImportDeclaration | ts.ExportDeclaration): void {
    if (ts.isImportDeclaration(n)) {
      if (n.importClause?.name) this.rename("default", n.importClause.name);
      const b = n.importClause?.namedBindings;
      // (All of a package that is not installed has a default, or a namespace: by the module's name.)
      if ((n.importClause?.name || (b && ts.isNamespaceImport(b))) && !this.checker.getSymbolAtLocation(n.moduleSpecifier)) this.lose(n.moduleSpecifier, n);
      if (b && ts.isNamedImports(b)) for (const s of b.elements) {
        this.rename(s.propertyName ?? s.name, s.name);
        this.seek(s);
      }
      return;
    }
    if (n.exportClause && ts.isNamespaceExport(n.exportClause)) return this.open(n.moduleSpecifier, n);
    if (!n.exportClause && !this.checker.getSymbolAtLocation(n.moduleSpecifier!)) this.lose(n.moduleSpecifier!, n);
    for (const s of n.exportClause ? n.exportClause.elements : []) {
      this.rename(s.propertyName ?? s.name, s.name);
      if (n.moduleSpecifier) this.seek(s);
      // `import * as lib from "./x"; export { lib }`
      const local = n.moduleSpecifier ? undefined : this.checker.getExportSpecifierLocalTargetSymbol(s)?.declarations?.find(ts.isNamespaceImport);
      if (local) this.open(local.parent.parent.moduleSpecifier, s);
    }
  }
  private rename(from: ts.ModuleExportName | string, to: ts.ModuleExportName | string): void {
    const [f, t] = [from, to].map((x) => (typeof x === "string" ? x : x.text)) as [string, string];
    if (f === t) return;
    const list = this.renamed.get(f);
    if (list) list.add(t);
    else this.renamed.set(f, new Set([t]));
  }

  /** A module is taken whole: all it exports is exposed, through `export … from` too. */
  private open(spec: ts.Node | undefined, at: ts.Node): void {
    const m = spec && this.checker.getSymbolAtLocation(spec);
    if (m) return this.expose(m, at);
    if (spec && ts.isStringLiteralLike(spec)) return this.lose(spec, at);
    // (`import(path)`: which one is not known.)
    if (spec) for (const sf of this.a.program.getSourceFiles()) {
      const s = this.a.files.has(sf.fileName) ? this.checker.getSymbolAtLocation(sf) : undefined;
      if (s) this.expose(s, at);
    }
  }
  private expose(m: ts.Symbol, at: ts.Node): void {
    const sf = m.valueDeclaration?.getSourceFile();
    this.wholes.push({ m, at });
    if (this.walked.has(m) || !sf || sf.isDeclarationFile) return;
    this.walked.add(m);
    // (`export = f`: what `require` and `import()` answer.)
    const whole = m.exports?.get(ts.InternalSymbolName.ExportEquals);
    for (const e of [...this.checker.getExportsOfModule(m), ...(whole ? [whole] : [])]) {
      const s = this.target(e);
      if (s.flags & ts.SymbolFlags.Module) this.expose(s, at);
      for (const d of s.declarations ?? []) if (!this.exposures.has(d)) this.exposures.set(d, at);
    }
  }

  private lose(spec: ts.Node, at: ts.Node): void {
    if (ts.isStringLiteralLike(spec)) this.lost.modules.set(stem(spec.text), at);
  }
  /** `import { x } from "…"`, when nothing is known to be that `x`. (What Convex generates, and may not be there, is no module of the app.) */
  private seek(s: ts.ImportSpecifier | ts.ExportSpecifier): void {
    const from = ts.isImportSpecifier(s) ? s.parent.parent.parent.moduleSpecifier : s.parent.parent.moduleSpecifier;
    if (from && ts.isStringLiteral(from) && /(^|\/)_generated\/(api|dataModel|server)(\.js)?$/.test(from.text)) return;
    const x = this.checker.getSymbolAtLocation(s.name);
    if (!x || !this.target(x).declarations?.length) this.lost.names.set((s.propertyName ?? s.name).text, s);
  }
  private guess(): void {
    const { names, modules } = this.lost;
    if (names.size || modules.size) for (const sf of this.a.program.getSourceFiles()) {
      const m = this.a.files.has(sf.fileName) ? this.checker.getSymbolAtLocation(sf) : undefined;
      if (!m) continue;
      const whole = modules.get(stem(sf.fileName));
      if (whole) this.expose(m, whole);
      for (const e of this.checker.getExportsOfModule(m)) {
        const at = names.get(e.name);
        if (at) for (const d of this.target(e).declarations ?? []) if (!this.exposures.has(d)) this.exposures.set(d, at);
      }
    }
  }

  private target(s: ts.Symbol): ts.Symbol {
    return s.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(s) : s;
  }
  private symbolOf(n: ts.Identifier): ts.Symbol | undefined {
    const s = this.a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? n.parent : n);
    return s && !s.declarations?.some(ts.isNamespaceImport) ? this.target(s) : s;
  }
  private declared(n: ts.Identifier): readonly ts.Declaration[] {
    let out = this.resolved.get(n);
    if (!out) this.resolved.set(n, (out = this.symbolOf(n)?.declarations ?? []));
    return out;
  }
}

/** `@/lib/auth.js`, `/app/convex/lib/auth/index.ts` → `auth` */
const stem = (path: string): string => /([^/]*)$/.exec(path.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, ""))![1]!;
