// A Convex function that a package made (`ember migrate convex`, #617): `export { listBooks } from "ready"`. In Convex it is a function
// of the app, by the name of the export. The codemod does not convert the code of a package, so it stays one of `convex/server`,
// which Ember does not run: an item at the export, or where a route gets it. By its type; where the package has none, it may be one.
import ts from "typescript";
import { type Analysis, isFnNode, norm, skipOuter } from "./analyze.ts";
import { REWRITTEN } from "./deps.ts";

export interface Packaged {
  at: ts.Node;
  /** What makes it, where a call does. */
  by?: ts.Expression;
  message: string;
}
/** What a type says: a Convex function, nothing (`any`), or that it is another thing. */
type Is = "function" | "open" | undefined;

const typeOf = (checker: ts.TypeChecker, t: ts.Type): Is => {
  if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return "open";
  // (`RegisteredQuery`, `PublicHttpAction`)
  return ["isConvexFunction", "isHttp"].some((x) => ((p) => p && checker.getTypeOfSymbol(p) === checker.getTrueType())(t.getProperty(x))) ? "function" : undefined;
};
const ONLY = "Convex runs it as a function of this app. The codemod does not convert the code of a package, and Ember does not run what `convex/server` made";
const DO = "Write it in the app, or use a package made for Ember";

export function packageFunctions(a: Analysis, sf: ts.SourceFile): Packaged[] {
  const { checker } = a;
  const out: Packaged[] = [];
  /** The package that a specifier names, but for those that the codemod has rules for. */
  const packageOf = (spec: ts.Expression | undefined): string | undefined => {
    if (!spec || !ts.isStringLiteral(spec) || spec.text.startsWith(".") || REWRITTEN.test(spec.text) || a.moduleOf(spec)) return undefined;
    return spec.text;
  };
  const say = (at: ts.Node, what: string, from: string, is: Is, by?: ts.Expression): void => {
    const who = by ? `is a Convex function made with \`${from}\`` : `is a Convex function of \`${from}\``;
    out.push({ at, ...(by && { by }), message: is === "function" ? `\`${what}\` ${who}. ${ONLY}. ${DO}` : `\`${what}\` comes from \`${from}\`, and its type says nothing here, so it is not known whether it is a Convex function. If it is one: ${ONLY}. ${DO}` });
  };
  /** The package that the value of `e` comes from: `listBooks`, `ready.api.listBooks`, `staffQuery({ ... })`, `new Ready().list`. */
  const from = (e: ts.Expression, depth = 0): { module: string; isMade: boolean } | undefined => {
    let x = skipOuter(e);
    let isMade = false;
    for (;;) {
      if (ts.isCallExpression(x) || ts.isNewExpression(x)) isMade = true;
      else if (!ts.isPropertyAccessExpression(x) && !ts.isElementAccessExpression(x)) break;
      x = skipOuter(x.expression);
    }
    if (!ts.isIdentifier(x) || depth > 8) return undefined;
    const d = a.symbolOf(x)?.declarations?.[0];
    if (!d) return undefined;
    const spec = ts.isImportSpecifier(d) ? d.parent.parent.parent.moduleSpecifier : ts.isNamespaceImport(d) ? d.parent.parent.moduleSpecifier : ts.isImportClause(d) ? d.parent.moduleSpecifier : undefined;
    const own = packageOf(spec);
    if (own) return { module: own, isMade };
    // (Through a module of the app that exports it again.)
    const again = spec && a.exportOf(x)?.module;
    if (again) return again.startsWith(".") || REWRITTEN.test(again) || /(^|\/)_generated\//.test(again) ? undefined : { module: again, isMade };
    const v = a.declOf(x);
    const next = (y: ts.Expression | undefined): ReturnType<typeof from> => {
      const z = y && from(y, depth + 1);
      return z && { module: z.module, isMade: z.isMade || isMade };
    };
    if (v && ts.isVariableDeclaration(v) && v.initializer && !isFnNode(skipOuter(v.initializer))) return next(v.initializer);
    if (v && ts.isBindingElement(v) && ts.isVariableDeclaration(v.parent.parent)) return next(v.parent.parent.initializer);
    const f = isMade ? a.functionOf(x) : undefined;
    for (const r of f ? a.returnsOf(f) : []) {
      const z = r && next(r);
      if (z) return z;
    }
    return undefined;
  };
  const look = (at: ts.Node, e: ts.Expression, what: string): void => {
    const of = from(e);
    // (Only of what a package made: the type of a builder of the app that is made from a thousand others is too deep to ask for.)
    const is = of && typeOf(checker, checker.getTypeAtLocation(ts.isIdentifier(at) ? at : e));
    // (Of a call that gives anything, nothing says that it makes a function.)
    if (of && is && !(is === "open" && of.isMade)) say(at, what, of.module, is, of.isMade ? e : undefined);
  };
  const names = (n: ts.BindingName, e: ts.Expression): void => {
    if (ts.isIdentifier(n)) return look(n, e, n.text);
    for (const x of n.elements) if (ts.isBindingElement(x)) names(x.name, e);
  };
  /** `export { listBooks } from "ready"`, `export * from "ready"`. */
  const again = (s: ts.ExportDeclaration, module: string): void => {
    const all = checker.getSymbolAtLocation(s.moduleSpecifier!);
    if (!s.exportClause) {
      // (`export *` leaves the default export out.)
      for (const x of all ? checker.getExportsOfModule(all) : []) {
        const to = x.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(x) : x;
        const is = x.name !== "default" && to.flags & ts.SymbolFlags.Value ? typeOf(checker, checker.getTypeOfSymbol(to)) : undefined;
        if (is) say(s, x.name, module, is);
      }
      if (!all) say(s, norm(s, 60), module, "open");
      return;
    }
    if (!ts.isNamedExports(s.exportClause)) return; // (`export * as ready`: an object, which Convex does not run)
    for (const x of s.exportClause.elements) {
      if (x.isTypeOnly) continue;
      const symbol = checker.getExportSpecifierLocalTargetSymbol(x) ?? checker.getSymbolAtLocation(x.name);
      const to = symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      // (A type has no value.)
      if (all && to && !(to.flags & ts.SymbolFlags.Value) && to.declarations?.length) continue;
      const is = all && to ? typeOf(checker, checker.getTypeOfSymbol(to)) : "open";
      if (is) say(x, (x.propertyName ?? x.name).text, module, is);
    }
  };
  for (const s of sf.statements) {
    if (ts.isExportDeclaration(s) && !s.isTypeOnly) {
      const module = packageOf(s.moduleSpecifier);
      if (module) again(s, module);
      else if (!s.moduleSpecifier && s.exportClause && ts.isNamedExports(s.exportClause)) for (const x of s.exportClause.elements) if (!x.isTypeOnly) local(x);
    } else if (ts.isExportAssignment(s)) look(s, s.expression, norm(s.expression, 60));
    else if (ts.isVariableStatement(s) && s.modifiers?.some((y) => y.kind === ts.SyntaxKind.ExportKeyword)) for (const d of s.declarationList.declarations) if (d.initializer) names(d.name, d.initializer);
  }
  /** `export { list }`, of a name of this file. */
  function local(x: ts.ExportSpecifier): void {
    const name = x.propertyName ?? x.name;
    const target = checker.getExportSpecifierLocalTargetSymbol(x);
    if (!target || !ts.isIdentifier(name)) return;
    const to = target.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(target) : target;
    const typed = (): Is => (to.flags & ts.SymbolFlags.Value || !to.declarations?.length ? typeOf(checker, checker.getTypeOfSymbol(to)) : undefined);
    const d = target.declarations?.[0];
    const spec = d && (ts.isImportSpecifier(d) && !d.isTypeOnly && !d.parent.parent.isTypeOnly ? d.parent.parent.parent.moduleSpecifier : ts.isImportClause(d) ? d.parent.moduleSpecifier : undefined);
    const own = packageOf(spec);
    if (own) {
      const is = typed();
      if (is) say(x, name.text, own, is);
    } else if (d && ts.isVariableDeclaration(d) && d.initializer) {
      const of = from(d.initializer);
      const is = of && typed();
      if (of && is && !(is === "open" && of.isMade)) say(x, name.text, of.module, is, of.isMade ? d.initializer : undefined);
    }
  }
  // `http.route({ path, method, handler: hook })`.
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
      const e = ts.isPropertyAssignment(n) ? n.initializer : n.name;
      const call = n.parent.parent;
      if (n.name.getText(sf) === "handler" && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "route") look(n, e, norm(e, 60));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Their items. Not of `makeList(query)`: that of the app's builder, which it was given, says so. */
export function packageItems(a: Analysis, all: readonly Packaged[]): void {
  for (const { at, by, message } of all) if (!by || !a.isUnread(by)) a.find(at, "manual", "package-function", message);
}
