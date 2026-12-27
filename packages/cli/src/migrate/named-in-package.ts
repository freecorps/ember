// By what name of which package an expression goes, however the app calls it (#598): `once` of lodash is one by each of
//
//   import { once as o } from "lodash";   const keep = _.once;   const { once } = _;   const util = { once };
//   export { once } from "lodash";        export default { once };   const { once } = require("lodash");
import ts from "typescript";
import { type Analysis, keyOf, LOGICAL, skipOuter } from "./analyze.ts";

export interface InPackage {
  module: string;
  /** Its last name there; "default", or "" for the module itself. */
  name: string;
}

/** `isOne`: which one is looked for, where `e` may be one of several (`flag ? once : memoize`); any, when it is not said. */
export function namedInPackage(a: Analysis, e: ts.Expression, isOne: (x: InPackage) => boolean = () => true): InPackage | undefined {
  const seen = new Set<ts.Node | ts.Symbol>();
  const isNew = (x: ts.Node | ts.Symbol): boolean => !seen.has(x) && seen.size < 200 && !!seen.add(x);

  const ofModule = (spec: ts.Expression | undefined, name: string): InPackage | undefined => {
    if (!spec || !ts.isStringLiteralLike(spec)) return undefined;
    const sf = a.moduleOf(spec);
    if (!sf) return spec.text.startsWith(".") ? undefined : { module: spec.text, name };
    const own = name ? a.checker.getSymbolAtLocation(spec)?.exports?.get(ts.escapeLeadingUnderscores(name)) : undefined;
    return own ? ofSymbol(own) : a.originOf(spec, name);
  };
  const ofSymbol = (s: ts.Symbol | undefined): InPackage | undefined => (s && isNew(s) ? s.declarations?.map(ofDeclaration).find((x) => x) : undefined);
  const ofDeclaration = (d: ts.Declaration): InPackage | undefined => {
    if (ts.isImportSpecifier(d)) return ofModule(d.parent.parent.parent.moduleSpecifier, (d.propertyName ?? d.name).text);
    if (ts.isImportClause(d)) return ofModule(d.parent.moduleSpecifier, "default");
    if (ts.isNamespaceImport(d)) return ofModule(d.parent.parent.moduleSpecifier, "");
    if (ts.isImportEqualsDeclaration(d)) return ts.isExternalModuleReference(d.moduleReference) ? ofModule(d.moduleReference.expression, "") : undefined;
    if (ts.isExportSpecifier(d)) return d.parent.parent.moduleSpecifier ? ofModule(d.parent.parent.moduleSpecifier, (d.propertyName ?? d.name).text) : ofSymbol(a.checker.getExportSpecifierLocalTargetSymbol(d));
    if (ts.isShorthandPropertyAssignment(d)) return ofSymbol(a.checker.getShorthandAssignmentValueSymbol(d));
    if (ts.isExportAssignment(d)) return of(d.expression);
    if (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) return d.initializer && of(d.initializer);
    if (!ts.isBindingElement(d) || !ts.isObjectBindingPattern(d.parent) || d.dotDotDotToken) return undefined;
    const from = d.parent.parent;
    const key = keyOf(d.propertyName ?? d.name);
    return ts.isVariableDeclaration(from) && from.initializer && key !== undefined ? member(from.initializer, key) : undefined;
  };
  /** `key` of what `e` gives: a package, or something of it, or an object that the app writes out. */
  const member = (e: ts.Expression, key: string): InPackage | undefined => {
    const base = of(e);
    return base ? { module: base.module, name: key } : ofSymbol(a.checker.getPropertyOfType(a.checker.getTypeAtLocation(e), key));
  };
  const of = (e: ts.Expression): InPackage | undefined => {
    const x = skipOuter(e);
    if (!isNew(x)) return undefined;
    if (ts.isAwaitExpression(x)) return of(x.expression);
    if (ts.isConditionalExpression(x) || (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind))) {
      const all = (ts.isConditionalExpression(x) ? [x.whenTrue, x.whenFalse] : [x.left, x.right]).flatMap((y) => of(y) ?? []);
      return all.find(isOne) ?? all[0];
    }
    if (ts.isCallExpression(x)) {
      const callee = skipOuter(x.expression);
      const d = ts.isIdentifier(callee) && callee.text === "require" ? a.declOf(callee) : undefined;
      const isLoad = callee.kind === ts.SyntaxKind.ImportKeyword || (callee.getText() === "require" && !(d && a.inProject(d) && (ts.isVariableDeclaration(d) ? d.initializer : ts.isFunctionDeclaration(d) && d.body)));
      if (isLoad) return ofModule(x.arguments[0], "");
      return of(ts.isPropertyAccessExpression(callee) && callee.name.text === "bind" ? callee.expression : callee); // (`lib.of(1).once`)
    }
    if (ts.isPropertyAccessExpression(x)) return member(x.expression, x.name.text) ?? ofSymbol(a.symbolOf(x.name));
    if (ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression)) return member(x.expression, x.argumentExpression.text);
    return ts.isIdentifier(x) ? ofSymbol(a.symbolOf(x)) : undefined;
  };
  return of(e);
}
