// What a module of the app does as it loads (#238). Convex ran it with Better Auth whenever the auth module or http.ts
// imported it, by any chain of imports: `registry.register(rule)` in one may be what refuses a sign-up. Ember loads the
// modules `discover()` finds, and what those import. A module of the first set that is not in the second never runs, so one
// that does more than declare things closes ember/auth.config.ts. The other way round, Ember loads modules that Convex did not
// load for Better Auth: what one does to a package that the options use too (a rule it adds, or takes away) would reach them
// only after the conversion. (What it does to the app's own constants, auth-path.ts sees.) And what both load, each loads in
// an order of its own: two modules that act on one such package may leave it as the other one did.

import ts from "typescript";
import { lazyActionModules } from "../build.ts";
import { isFnNode, isTypeOnly, skipOuter, type Analysis } from "./analyze.ts";
import { returned } from "./auth-config.ts";
import { loadedBy, packageName, sharedPackage, type OptionsPath } from "./auth-path.ts";

/** The packages some modules import that may keep something the app's code can change. */
export function packagesOf(files: Iterable<string>, source: (f: string) => ts.SourceFile | undefined): Set<string> {
  return new Set([...files].flatMap((f) => (source(f) ? namedBy(source(f)!) : [])).filter(sharedPackage).map(packageName));
}

/** The modules a file names: those it imports, and those its functions load as they run. */
function namedBy(sf: ts.SourceFile): string[] {
  const out = importedBy(sf, false);
  const visit = (n: ts.Node): void => {
    const spec = loadedBy(n);
    if (spec) out.push(spec.text);
    ts.forEachChild(n, visit);
  };
  if (/\b(import|require)\s*\(/.test(sf.text)) visit(sf);
  return out;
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

/** Every module some modules load, themselves too. `used`: as `importedBy`; `later`: also what their functions load as they run. */
export function loadedFrom(from: Iterable<string>, source: (f: string) => ts.SourceFile | undefined, resolve: (from: string, spec: string) => string | undefined, { used = false, later = false } = {}): Set<string> {
  const all = new Set(from);
  for (const f of all) {
    const sf = source(f);
    for (const spec of sf ? (later ? namedBy(sf) : importedBy(sf, used)) : []) {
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
    for (const spec of sf ? namedBy(sf) : []) {
      const to = resolve(f, spec);
      if (to === undefined) {
        if (packages.has(packageName(spec)) && !users.has(f)) users.set(f, packageName(spec));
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

/** Whether a statement only declares to Convex: `http.route({ … })`, `crons.daily(…)`, `authComponent.registerRoutes(http, createAuth)`. */
export function declares(st: ts.Statement, a: Analysis, path: OptionsPath): boolean {
  if (ts.isBlock(st)) return st.statements.every((x) => declares(x, a, path));
  if (ts.isForOfStatement(st)) return path.pure(st.expression) && declares(st.statement, a, path);
  const call = ts.isExpressionStatement(st) ? skipOuter(st.expression) : undefined;
  if (!call || !ts.isCallExpression(call) || !call.arguments.every((x) => path.pure(x))) return false;
  const on = skipOuter(call.expression);
  const of = ts.isPropertyAccessExpression(on) ? skipOuter(on.expression) : undefined;
  const made = of && ts.isIdentifier(of) ? a.constInit(of) : undefined;
  const by = made && skipOuter(made);
  const imp = by && (ts.isCallExpression(by) || ts.isNewExpression(by)) ? a.importOf(by.expression) : undefined;
  return !!imp && /^(convex\/server|convex-helpers(\/.*)?|@convex-dev\/better-auth)$/.test(imp.module);
}

/**
 * Whether the Worker may load a module only when an action of it first runs. The build decides that (`lazyActionModules`) from
 * the module as it runs, and here there is only its text: the build's own rule is asked of what the exports are by their text,
 * and one that this does not tell (`authed({ … })`, a builder of the app's) is taken to be an action.
 */
export function mayLoadLater(a: Analysis, sf: ts.SourceFile): boolean {
  const module = a.checker.getSymbolAtLocation(sf);
  const stand: Record<string, unknown> = {};
  for (const s of module ? a.checker.getExportsOfModule(module) : []) {
    const at = s.flags & ts.SymbolFlags.Alias ? a.checker.getAliasedSymbol(s) : s;
    const d = at.valueDeclaration;
    if (!d && !(s.flags & ts.SymbolFlags.Alias && !at.declarations?.length)) continue; // (a type)
    const type = !d || ts.isBindingElement(d) ? "action" : ts.isVariableDeclaration(d) ? kindOf(a, d.initializer) : ts.isExportAssignment(d) ? kindOf(a, d.expression) : undefined;
    if (type) stand[s.name] = { [Symbol.for("ember.function")]: true, type, visibility: "public", args: {} };
  }
  return lazyActionModules({ m: stand }).has("m");
}
/** What a value is to the registry; undefined: surely no function of it. */
function kindOf(a: Analysis, e: ts.Expression | undefined, depth = 0): "query" | "mutation" | "action" | undefined {
  const x = e && skipOuter(e);
  if (!x) return undefined;
  if (depth > 8) return "action";
  if (ts.isIdentifier(x)) {
    const init = a.constInit(x);
    const d = a.declOf(x);
    return init ? kindOf(a, init, depth + 1) : d && (isFnNode(d) || ts.isClassDeclaration(d) || ts.isEnumDeclaration(d)) ? undefined : "action";
  }
  const either = ts.isConditionalExpression(x) ? [x.whenTrue, x.whenFalse] : ts.isBinaryExpression(x) && /^(&&|\|\||\?\?)$/.test(x.operatorToken.getText()) ? [x.left, x.right] : undefined;
  if (either) return either.some((y) => kindOf(a, y, depth + 1)) ? "action" : undefined;
  if (!ts.isCallExpression(x)) return ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isAwaitExpression(x) || (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsToken) ? "action" : undefined;
  const kind = a.builderKind(x.expression);
  if (kind) return kind;
  if (a.builderKind(x)) return undefined; // a builder
  const root = ts.isPropertyAccessExpression(x.expression) ? x.expression.expression : x.expression;
  const imp = a.importOf(x.expression) ?? a.importOf(root);
  if (imp && /^(convex\/(server|values)|zod|better-auth|@convex-dev\/better-auth|@better-auth\/[^/]+)(\/|$)/.test(imp.module)) return undefined;
  if (!imp && ts.isIdentifier(root) && (a.declOf(root)?.getSourceFile().isDeclarationFile ?? true)) return undefined; // `Object.keys(…)`
  const fn = a.functionOf(x.expression);
  // (What it was given is no action unless it was given the handler of one.)
  const results = fn && returned(fn).filter((r) => { const d = a.declOf(skipOuter(r)); return !(d && ts.isParameter(d) && !x.arguments.some((y) => mayHaveFunction(a, y))); });
  const made = fn && results ? new Set(results.map((r) => kindOf(a, r, depth + 1))) : undefined;
  return made && (made.size === 1 || !results!.length) ? [...made][0] : "action";
}
function mayHaveFunction(a: Analysis, n: ts.Node, depth = 0): boolean {
  if (isFnNode(n) || depth > 8) return true;
  if (isTypeOnly(n)) return false;
  if (ts.isIdentifier(n) && !((ts.isPropertyAccessExpression(n.parent) || ts.isPropertyAssignment(n.parent)) && n.parent.name === n)) {
    const init = a.constInit(n);
    return !init || mayHaveFunction(a, init, depth + 1);
  }
  if (ts.isCallExpression(n)) return n.arguments.some((x) => mayHaveFunction(a, x, depth));
  return !!ts.forEachChild(n, (x) => mayHaveFunction(a, x, depth) || undefined);
}
