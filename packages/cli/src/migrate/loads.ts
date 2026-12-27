// What Convex loads to run a function (`ember migrate convex`): its file, and what that imports. A module does something by being
// loaded (`triggers.register("loans", …)`), so one that a function's file does not import did nothing in its runs. The CLI of Convex
// bundles with esbuild, which leaves out an import that is only of types.

import { dirname, posix } from "node:path";
import ts from "typescript";
import type { Analysis } from "./analyze.ts";

export class Loads {
  private readonly next = new Map<ts.SourceFile, readonly ts.SourceFile[]>();
  private readonly all = new Map<ts.SourceFile, ReadonlySet<ts.SourceFile>>();
  private readonly effects = new Map<string, boolean>();
  private readonly a: Analysis;
  constructor(a: Analysis) {
    this.a = a;
  }

  /** The files that are loaded with `sf` for sure, itself too. Not one that only `import()` or `require()` names, which may not run. */
  with(sf: ts.SourceFile): ReadonlySet<ts.SourceFile> {
    const hit = this.all.get(sf);
    if (hit) return hit;
    const out = new Set([sf]);
    for (const f of out) for (const to of this.importsOf(f)) out.add(to);
    this.all.set(sf, out);
    return out;
  }

  /** `files` in the order Convex runs them: what a module imports, in the order it is written, and then itself. Of those `from` loads; of all: from the one that loads most of them. */
  inOrder(files: ReadonlySet<ts.SourceFile>, of?: ts.SourceFile): ts.SourceFile[] {
    const from: Array<{ sf: ts.SourceFile; n: number }> = of ? [{ sf: of, n: 0 }] : [];
    if (!of) this.a.eachFile((sf) => void from.push({ sf, n: [...this.with(sf)].filter((x) => files.has(x)).length }));
    const [out, seen] = [new Set<ts.SourceFile>(), new Set<ts.SourceFile>()];
    const run = (sf: ts.SourceFile): void => {
      if (seen.has(sf)) return;
      seen.add(sf);
      this.importsOf(sf).forEach(run);
      if (files.has(sf)) out.add(sf);
    };
    from.sort((x, y) => y.n - x.n).forEach((x) => run(x.sf));
    return [...out];
  }

  /** Whether `from` comes to load `to`, by any import that is there when it runs: then `to` may be run after a part of `from`, in a cycle. */
  reaches(from: ts.SourceFile, to: ts.SourceFile): boolean {
    let hit = this.reached.get(from);
    if (!hit) {
      hit = new Set<ts.SourceFile>();
      for (const x of this.valuesOf(from)) hit.add(x);
      for (const f of hit) for (const x of this.valuesOf(f)) hit.add(x);
      this.reached.set(from, hit);
    }
    return hit.has(to);
  }
  private readonly reached = new Map<ts.SourceFile, Set<ts.SourceFile>>();

  private importsOf(sf: ts.SourceFile): readonly ts.SourceFile[] {
    let hit = this.next.get(sf);
    // (`"sideEffects": false`: it is left out when nothing that is kept takes a value from it.)
    if (!hit) this.next.set(sf, (hit = this.valuesOf(sf).filter((to) => this.hasEffects(to))));
    return hit;
  }
  private readonly values = new Map<ts.SourceFile, readonly ts.SourceFile[]>();
  /** What a file imports that is not only types. */
  private valuesOf(sf: ts.SourceFile): readonly ts.SourceFile[] {
    const hit = this.values.get(sf);
    if (hit) return hit;
    const { verbatimModuleSyntax, preserveValueImports } = this.a.program.getCompilerOptions();
    const keepsAll = !!verbatimModuleSyntax || !!preserveValueImports || /\.[cm]?jsx?$/.test(sf.fileName);
    const out: ts.SourceFile[] = [];
    for (const st of sf.statements) {
      const spec = ts.isImportDeclaration(st) || ts.isExportDeclaration(st) ? st.moduleSpecifier : ts.isImportEqualsDeclaration(st) && ts.isExternalModuleReference(st.moduleReference) ? st.moduleReference.expression : undefined;
      const to = spec && this.a.checker.getSymbolAtLocation(spec)?.valueDeclaration;
      if (!to || !ts.isSourceFile(to) || to.isDeclarationFile) continue;
      const names = ts.isImportDeclaration(st) ? namesOf(st) : ts.isImportEqualsDeclaration(st) ? [st.name] : undefined;
      const isType = ts.isImportDeclaration(st) ? !!st.importClause?.isTypeOnly : (st as ts.ExportDeclaration | ts.ImportEqualsDeclaration).isTypeOnly;
      if (isType || (names && !keepsAll && !names.some((n) => this.isUsed(n, sf)))) continue;
      out.push(to);
    }
    this.values.set(sf, out);
    return out;
  }

  /** Whether an imported name is read as a value. */
  private isUsed(name: ts.Identifier, sf: ts.SourceFile): boolean {
    const { checker } = this.a;
    const of = checker.getSymbolAtLocation(name);
    if (!of) return false;
    const symbolOf = (n: ts.Identifier) => (ts.isShorthandPropertyAssignment(n.parent) ? checker.getShorthandAssignmentValueSymbol(n.parent) : ts.isExportSpecifier(n.parent) ? checker.getExportSpecifierLocalTargetSymbol(n.parent) : checker.getSymbolAtLocation(n));
    const visit = (n: ts.Node): boolean => {
      if (ts.isIdentifier(n) && n.text === name.text && symbolOf(n) === of) return true;
      return !!ts.forEachChild(n, (x) => isKept(n, x) && visit(x));
    };
    return visit(sf);
  }

  /** Whether the package.json over a file lets a bundler leave it out when nothing is taken from it. */
  private hasEffects(sf: ts.SourceFile): boolean {
    const at = ts.findConfigFile(dirname(sf.fileName), ts.sys.fileExists, "package.json") ?? "";
    let hit = this.effects.get(at);
    if (hit === undefined) {
      const { config } = at ? (ts.readConfigFile(at, ts.sys.readFile) as { config?: { sideEffects?: unknown } }) : {};
      this.effects.set(at, (hit = config?.sideEffects === undefined || config.sideEffects === true));
    }
    return hit;
  }
}

/** The names of an import that are not only types; undefined for `import "./triggers"`, which is there to be loaded. */
function namesOf(st: ts.ImportDeclaration): ts.Identifier[] | undefined {
  const c = st.importClause;
  if (!c) return undefined;
  const by = c.namedBindings;
  return [...(c.name ? [c.name] : []), ...(!by ? [] : ts.isNamespaceImport(by) ? [by.name] : by.elements.filter((x) => !x.isTypeOnly).map((x) => x.name))];
}
/**
 * Whether `n` is a part of `of` that is still there, as a value, once esbuild took the types out. The parts are listed: a name in any
 * other place may be gone, and its import with it.
 */
function isKept(of: ts.Node, n: ts.Node): boolean {
  const has = (kind: ts.SyntaxKind): boolean => !!ts.canHaveModifiers(of) && !!ts.getModifiers(of)?.some((m) => m.kind === kind);
  if (has(ts.SyntaxKind.DeclareKeyword)) return false;
  if (ts.isHeritageClause(of)) return of.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(of.parent);
  if (ts.isExpressionWithTypeArguments(of)) return n === of.expression;
  if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return false;
  if (ts.isExportDeclaration(of)) return !of.isTypeOnly && !of.moduleSpecifier;
  // (`export { What }` may be a value for all that esbuild sees.)
  if (ts.isExportSpecifier(of)) return !of.isTypeOnly;
  if (ts.isPropertyDeclaration(of)) return !has(ts.SyntaxKind.AbstractKeyword) && (n === of.initializer || (n === of.name && !!of.initializer));
  if (ts.isFunctionLike(of)) return !!(of as ts.FunctionLikeDeclaration).body;
  return KEPT.has(of.kind);
}
const { SyntaxKind: K } = ts;
/** What keeps each part that is not a type. */
const KEPT = new Set([
  // Statements.
  K.SourceFile, K.Block, K.VariableStatement, K.VariableDeclarationList, K.VariableDeclaration, K.ExpressionStatement, K.ReturnStatement, K.ThrowStatement, K.IfStatement,
  K.ForStatement, K.ForOfStatement, K.ForInStatement, K.WhileStatement, K.DoStatement, K.SwitchStatement, K.CaseBlock, K.CaseClause, K.DefaultClause, K.TryStatement, K.CatchClause, K.LabeledStatement,
  K.ClassDeclaration, K.ClassStaticBlockDeclaration, K.ExportAssignment, K.NamedExports,
  // Expressions, and the parts they are made of.
  K.ParenthesizedExpression, K.AsExpression, K.SatisfiesExpression, K.NonNullExpression, K.TypeAssertionExpression, K.PropertyAccessExpression, K.ElementAccessExpression, K.CallExpression, K.NewExpression,
  K.TaggedTemplateExpression, K.TemplateExpression, K.TemplateSpan, K.AwaitExpression, K.YieldExpression, K.VoidExpression, K.TypeOfExpression, K.DeleteExpression, K.PrefixUnaryExpression, K.PostfixUnaryExpression,
  K.BinaryExpression, K.ConditionalExpression, K.SpreadElement, K.ArrayLiteralExpression, K.ObjectLiteralExpression, K.PropertyAssignment, K.ShorthandPropertyAssignment, K.SpreadAssignment, K.ComputedPropertyName,
  K.ClassExpression, K.Parameter, K.ObjectBindingPattern, K.ArrayBindingPattern, K.BindingElement,
]);

/** The modules that one of the output loads, by their paths without the extension. (An import that is only used as a type counts too.) */
export function loadedBy(module: string, isModule: (m: string) => boolean, textOf: (m: string) => string): ReadonlySet<string> {
  const out = new Set<string>();
  const next = [module];
  for (const m of next) {
    for (const st of ts.createSourceFile(`${m}.ts`, textOf(m), ts.ScriptTarget.Latest).statements) {
      if (!(ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) || !st.moduleSpecifier || !ts.isStringLiteral(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith(".")) continue;
      if (ts.isExportDeclaration(st) ? st.isTypeOnly : !!st.importClause?.isTypeOnly || namesOf(st)?.length === 0) continue;
      const path = posix.join(posix.dirname(m), st.moduleSpecifier.text).replace(/\.[cm]?[jt]sx?$/, "");
      const to = [path, posix.join(path, "index")].find(isModule);
      if (to === undefined || out.has(to)) continue;
      out.add(to);
      next.push(to);
    }
  }
  return out;
}
