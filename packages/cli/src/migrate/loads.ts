// What Convex loads to run a function (`ember migrate convex`): its file, and what that imports. A module does something by being
// loaded (`triggers.register("loans", …)`), so one that a function's file does not import did nothing in its runs. The CLI of Convex
// bundles with esbuild, which leaves out an import that is only of types.

import { dirname, posix } from "node:path";
import ts from "typescript";
import { isTypeOnly, type Analysis } from "./analyze.ts";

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

  private importsOf(sf: ts.SourceFile): readonly ts.SourceFile[] {
    const hit = this.next.get(sf);
    if (hit) return hit;
    const { verbatimModuleSyntax, preserveValueImports } = this.a.program.getCompilerOptions();
    const isKept = !!verbatimModuleSyntax || !!preserveValueImports || /\.[cm]?jsx?$/.test(sf.fileName);
    const out: ts.SourceFile[] = [];
    for (const st of sf.statements) {
      const spec = ts.isImportDeclaration(st) || ts.isExportDeclaration(st) ? st.moduleSpecifier : ts.isImportEqualsDeclaration(st) && ts.isExternalModuleReference(st.moduleReference) ? st.moduleReference.expression : undefined;
      const to = spec && this.a.checker.getSymbolAtLocation(spec)?.valueDeclaration;
      if (!to || !ts.isSourceFile(to) || to.isDeclarationFile) continue;
      const names = ts.isImportDeclaration(st) ? namesOf(st) : ts.isImportEqualsDeclaration(st) ? [st.name] : undefined;
      const isType = ts.isImportDeclaration(st) ? !!st.importClause?.isTypeOnly : (st as ts.ExportDeclaration | ts.ImportEqualsDeclaration).isTypeOnly;
      if (isType || (names && !isKept && !names.some((n) => this.isUsed(n, sf)))) continue;
      // (`"sideEffects": false`: what no value is taken from is left out.)
      if (names?.some((n) => this.isUsed(n, sf)) || this.hasEffects(to)) out.push(to);
    }
    this.next.set(sf, out);
    return out;
  }

  /** Whether an imported name is read as a value. */
  private isUsed(name: ts.Identifier, sf: ts.SourceFile): boolean {
    const { checker } = this.a;
    const of = checker.getSymbolAtLocation(name);
    if (!of) return false;
    const symbolOf = (n: ts.Identifier) => (ts.isShorthandPropertyAssignment(n.parent) ? checker.getShorthandAssignmentValueSymbol(n.parent) : ts.isExportSpecifier(n.parent) ? checker.getExportSpecifierLocalTargetSymbol(n.parent) : checker.getSymbolAtLocation(n));
    const visit = (n: ts.Node): boolean => {
      if (isErased(n)) return false;
      // (`export { What }` may be a value for all that esbuild sees, so the import stays.)
      if (ts.isIdentifier(n) && n.text === name.text && symbolOf(n) === of) return true;
      return !!ts.forEachChild(n, visit);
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
/** Whether nothing of a node is left once the types are out: imports apart, a type, what is declared or abstract, a signature without a body. */
function isErased(n: ts.Node): boolean {
  if (ts.isImportDeclaration(n) || ts.isImportEqualsDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || isTypeOnly(n)) return true;
  if (ts.isExportDeclaration(n)) return n.isTypeOnly || !!n.moduleSpecifier;
  if (ts.isExportSpecifier(n)) return n.isTypeOnly;
  if (ts.isHeritageClause(n)) return n.token === ts.SyntaxKind.ImplementsKeyword;
  if (ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword || m.kind === ts.SyntaxKind.AbstractKeyword)) return !ts.isClassLike(n) || !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword);
  return ts.isIndexSignatureDeclaration(n) || ((ts.isFunctionLike(n) && !ts.isTypeNode(n)) && !(n as ts.FunctionLikeDeclaration).body);
}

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
