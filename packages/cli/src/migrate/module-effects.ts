// What a module of the app does as it loads (#238). Convex ran it with Better Auth whenever the auth module or http.ts
// imported it, by any chain of imports: `registry.register(rule)` in one may be what refuses a sign-up. Ember loads the
// modules `discover()` finds, and what those import. A module of the first set that is not in the second never runs, so one
// that does more than declare things closes ember/auth.config.ts. The other way round, Ember loads modules that Convex did not
// load for Better Auth: what one does to a package that the options use too (a rule it adds, or takes away) would reach them
// only after the conversion. (What it does to the app's own constants, auth-path.ts sees.)

import ts from "typescript";
import { isFnNode, isTypeOnly, type Analysis } from "./analyze.ts";
import { sharedPackage, type OptionsPath } from "./auth-path.ts";

/** The packages some modules import that may keep something the app's code can change. */
export function packagesOf(files: Iterable<string>, source: (f: string) => ts.SourceFile | undefined): Set<string> {
  return new Set([...files].flatMap((f) => (source(f) ? importedBy(source(f)!, false) : [])).filter(sharedPackage));
}

/** The modules a file imports as it loads. `used`: only the imports a build keeps, those of a name some code uses. */
function importedBy(sf: ts.SourceFile, used: boolean): string[] {
  const names = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (isTypeOnly(n) || ts.isImportDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
    if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) names.add(n.text);
    ts.forEachChild(n, visit);
  };
  if (used) visit(sf);
  return sf.statements.flatMap((st) => {
    if (ts.isImportEqualsDeclaration(st)) return ts.isExternalModuleReference(st.moduleReference) && ts.isStringLiteralLike(st.moduleReference.expression) ? [st.moduleReference.expression.text] : [];
    if (!(ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) || !st.moduleSpecifier) return [];
    if (ts.isExportDeclaration(st) ? st.isTypeOnly : st.importClause?.isTypeOnly) return [];
    const c = ts.isImportDeclaration(st) ? st.importClause : undefined;
    const b = c?.namedBindings;
    const locals = [...(c?.name ? [c.name.text] : []), ...(b ? (ts.isNamespaceImport(b) ? [b.name.text] : b.elements.flatMap((s) => (s.isTypeOnly ? [] : [s.name.text]))) : [])];
    return c && used && !locals.some((x) => names.has(x)) ? [] : [(st.moduleSpecifier as ts.StringLiteral).text];
  });
}

/** Every module some modules load, themselves too. */
export function loadedFrom(from: Iterable<string>, source: (f: string) => ts.SourceFile | undefined, resolve: (from: string, spec: string) => string | undefined, used = false): Set<string> {
  const all = new Set(from);
  for (const f of all) {
    const sf = source(f);
    for (const spec of sf ? importedBy(sf, used) : []) {
      const to = resolve(f, spec);
      if (to !== undefined) all.add(to);
    }
  }
  return all;
}

/** Of some modules, those that load one of the packages, themselves or through others (but not through `stop`), and which. */
export function usersOf(files: Iterable<string>, packages: ReadonlySet<string>, source: (f: string) => ts.SourceFile | undefined, resolve: (from: string, spec: string) => string | undefined, stop: ReadonlySet<string> = new Set()): Map<string, string> {
  const users = new Map<string, string>();
  const importers = new Map<string, string[]>();
  for (const f of files) {
    const sf = source(f);
    for (const spec of sf ? importedBy(sf, false) : []) {
      const to = resolve(f, spec);
      if (to === undefined) {
        if (packages.has(spec) && !users.has(f)) users.set(f, spec);
      } else if (!stop.has(to)) importers.set(to, importers.get(to) ?? []).get(to)!.push(f);
    }
  }
  for (const [f, by] of users) for (const x of importers.get(f) ?? []) if (!users.has(x)) users.set(x, by);
  return users;
}

/** The statements of a module that do something as it loads: any but a declaration, an import or an export of a plain value. */
export function effectsOf(sf: ts.SourceFile, path: OptionsPath): ts.Statement[] {
  const pure = (e: ts.Expression | undefined) => !e || path.pure(e);
  return sf.statements.filter((st) => {
    if (ts.isImportDeclaration(st)) return !st.importClause && !/^\.{1,2}(\/|$)/.test((st.moduleSpecifier as ts.StringLiteral).text); // a package, for what it does
    if (ts.getCombinedModifierFlags(st as unknown as ts.Declaration) & ts.ModifierFlags.Ambient) return false;
    if (ts.isVariableStatement(st)) return !st.declarationList.declarations.every((d) => pure(d.initializer));
    if (ts.isExportAssignment(st)) return !pure(st.expression);
    if (ts.isClassDeclaration(st)) return !!ts.getDecorators(st)?.length || !(st.heritageClauses ?? []).every((h) => h.types.every((t) => isTypeOnly(t) || pure(t.expression))) || st.members.some((m) => ts.isClassStaticBlockDeclaration(m) || (ts.isPropertyDeclaration(m) && !!ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword) && !pure(m.initializer)));
    if (ts.isEnumDeclaration(st)) return !st.members.every((m) => pure(m.initializer));
    if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && /^console\.\w+$/.test(st.expression.expression.getText()) && pure(st.expression)) return false;
    return !(isFnNode(st) || ts.isExportDeclaration(st) || ts.isImportEqualsDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEmptyStatement(st) || (ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression)));
  });
}

/** Whether a module exports actions and no query or mutation: the Worker loads one of those when an action of it first runs. */
export function onlyActions(a: Analysis, sf: ts.SourceFile): boolean {
  const module = a.checker.getSymbolAtLocation(sf);
  const kinds = (module ? a.checker.getExportsOfModule(module) : []).map((s) => {
    const d = (s.flags & ts.SymbolFlags.Alias ? a.checker.getAliasedSymbol(s) : s).valueDeclaration;
    const e = d && (ts.isVariableDeclaration(d) ? d.initializer : ts.isExportAssignment(d) ? d.expression : undefined);
    return e && ts.isCallExpression(e) ? a.builderKind(e.expression) : undefined;
  });
  return kinds.includes("action") && !kinds.includes("query") && !kinds.includes("mutation");
}
