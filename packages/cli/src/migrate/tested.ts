// What the tests of the app give a function of it (`ember migrate convex`, #245). They are nobody's callers, and are no part of the
// program (test-files.ts): so they are read as they are written, without types. What is read is a closed list: the function is
// imported by its name, or with its module, and is only called, with `….db.query("loans")` written there. Any other use says no.
import ts from "typescript";
import { inType, isFnNode, outerOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";

/** The files that only tests use, and what file an import in one of them means. */
export interface Tests {
  files: ReadonlyArray<{ file: string; text: string }>;
  resolve(from: string, specifier: string): string | undefined;
}
const BUILDS = new Set(["withIndex", "withSearchIndex", "fullTableScan", "order", "filter"]);

function isQueryThere(e: ts.Expression | undefined): boolean {
  let x = e;
  for (;;) {
    while (x && ts.isParenthesizedExpression(x)) x = x.expression;
    if (x && ts.isConditionalExpression(x)) return isQueryThere(x.whenTrue) && isQueryThere(x.whenFalse);
    if (!x || !ts.isCallExpression(x) || !ts.isPropertyAccessExpression(x.expression)) return false;
    const { name, expression: on } = x.expression;
    if (name.text === "query") return ts.isIdentifier(on) ? on.text === "db" : ts.isPropertyAccessExpression(on) && on.name.text === "db";
    if (!BUILDS.has(name.text)) return false;
    x = on;
  }
}

/** The names each module exports `f` by; "" where it is in something else that the module exports. */
function exportsOf(a: Analysis, f: FnNode): Map<string, Set<string>> {
  const p = outerOf(f).parent;
  const own: ts.Node = !ts.isFunctionDeclaration(f) && ts.isVariableDeclaration(p) ? p : f;
  const out = new Map<string, Set<string>>();
  for (const sf of a.program.getSourceFiles()) {
    const m = a.files.has(sf.fileName) ? a.checker.getSymbolAtLocation(sf) : undefined;
    for (const e of m ? a.checker.getExportsOfModule(m) : []) {
      const s = e.flags & ts.SymbolFlags.Alias ? a.checker.getAliasedSymbol(e) : e;
      const has = (d: ts.Node) => d.getSourceFile() === f.getSourceFile() && d.pos <= f.pos && f.end <= d.end;
      if (s.declarations?.some(has)) out.set(sf.fileName, (out.get(sf.fileName) ?? new Set()).add(s.declarations.includes(own as ts.Declaration) ? e.name : ""));
    }
  }
  return out;
}

/** Whether each test that has `f` only calls it, and gives it a query as its argument `i`. */
export const testsGiveQuery = (a: Analysis, f: FnNode, i: number): boolean => !useInTests(a, f, i, isQueryThere);
/** The first place where a test uses `f`, and does not call it with an argument `i` that is `isOk`. */
export function useInTests(a: Analysis, f: FnNode, i = 0, isOk: (e: ts.Expression | undefined) => boolean = () => false): ts.Node | undefined {
  const { tests } = a;
  const names = tests?.files.length ? exportsOf(a, f) : new Map<string, Set<string>>();
  if (!tests || !names.size) return undefined;
  for (const { file, text } of tests.files) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const of = (spec: ts.Node | undefined) => (spec && ts.isStringLiteralLike(spec) && !/\s/.test(spec.text) ? names.get(tests.resolve(file, spec.text) ?? "") : undefined);
    const locals = new Set<string>();
    const modules = new Map<string, Set<string>>();
    let at: ts.Node | undefined;
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause || st.importClause.isTypeOnly) continue;
      const by = of(st.moduleSpecifier);
      const b = st.importClause.namedBindings;
      if (by?.has("")) return st;
      if (by?.has("default") && st.importClause.name) locals.add(st.importClause.name.text);
      if (by && b && ts.isNamespaceImport(b)) modules.set(b.name.text, by);
      if (by && b && ts.isNamedImports(b)) for (const x of b.elements) if (by.has((x.propertyName ?? x.name).text)) locals.add(x.name.text);
    }
    const isCalled = (e: ts.Node): boolean => {
      const callee = outerOf(e);
      const call = callee.parent;
      return ts.isCallExpression(call) && call.expression === callee && !call.arguments.slice(0, i + 1).some(ts.isSpreadElement) && isOk(call.arguments[i]);
    };
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n))) return;
      // (`export … from`, `import("./lib")`, `vi.mock("./lib")`: not followed.)
      if ((ts.isExportDeclaration(n) && of(n.moduleSpecifier)) || (ts.isCallExpression(n) && n.arguments.some(of))) at = n;
      if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) {
        const by = modules.get(n.text);
        const member = by && ts.isPropertyAccessExpression(n.parent) ? n.parent : undefined;
        if (by && (!member || (by.has(member.name.text) && !isCalled(member)))) at ??= n;
        if (locals.has(n.text) && !isCalled(n)) at ??= n;
      }
      if (!at) ts.forEachChild(n, visit);
    };
    visit(sf);
    if (at) return at;
  }
  return undefined;
}
