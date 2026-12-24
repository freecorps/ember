// A class of the app that extends `ConvexError` (`ember migrate convex`, #735). Its constructor takes `(data)`, and that of Ember's
// `AppError`, which the name stands for from now on, takes `(code, message, data)`: left as it is, `super(what)` gives the code
// `what`, and no data. So the class extends `ErrorBase` of ember/errors.ts, which is made from an error of the app, and its `super`
// is given what `new ConvexError(what)` is rewritten to: `super(errors.AppError(what))`. The payload is the same one.
//
// Only a class whose every `super(...)` has one argument, and that sets nothing which Ember reads of an error, is rewritten. Any
// other, and any other use of `ConvexError` as a value, may come to call it with `(data)`: it has an item. `instanceof` and types
// are not among them.
import ts from "typescript";
import { type Analysis, inType, isFnNode, keyOf, skipOuter, writeOf } from "./analyze.ts";

/** What Ember reads of an error, besides its message. */
const READ = new Set(["code", "data", "kind", "status"]);

/** Whether `e` names Convex's `ConvexError`, also through a module of the app that exports it again. */
export function isConvexError(a: Analysis, e: ts.Expression): boolean {
  const by = a.exportOf(e) ?? a.importOf(e);
  return by?.name === "ConvexError" && by.module.startsWith("convex/");
}
const baseOf = (c: ts.ClassLikeDeclaration): ts.ExpressionWithTypeArguments | undefined => c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];

/** What a class has of `ConvexError`. */
export interface ErrorClass {
  /** What it extends, where that is `ConvexError` itself. */
  base?: ts.ExpressionWithTypeArguments;
  supers: ts.CallExpression[];
  /** Why it is not rewritten, and where that is. */
  refused?: { at: ts.Node; why: string };
}
/** Undefined: it does not extend `ConvexError`, nor a class of the app that does. */
export function errorClassOf(a: Analysis, c: ts.ClassLikeDeclaration): ErrorClass | undefined {
  const base = baseOf(c);
  if (!base || !comesFrom(a, base.expression)) return undefined;
  const isDirect = isConvexError(a, base.expression);
  const supers: ts.CallExpression[] = [];
  let refused: ErrorClass["refused"];
  const refuse = (at: ts.Node, why: string): void => void (refused ??= { at, why });
  for (const m of c.members) {
    const name = m.name && keyOf(m.name);
    if (!isStatic(m) && name !== undefined && READ.has(name)) refuse(m, `it has a \`${name}\` of its own, which Ember reads of an error`);
    if (!ts.isConstructorDeclaration(m)) continue;
    for (const p of m.parameters) if (ts.isIdentifier(p.name) && READ.has(p.name.text) && ts.getModifiers(p)?.length) refuse(p, `it has a \`${p.name.text}\` of its own, which Ember reads of an error`);
  }
  const visit = (n: ts.Node): void => {
    if (ts.isClassLike(n) || (isFnNode(n) && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)))) return; // (another `this`)
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.SuperKeyword) {
      supers.push(n);
      if (isDirect && (n.arguments.length !== 1 || ts.isSpreadElement(n.arguments[0]!))) refuse(n, `\`${short(n)}\` does not give it one argument`);
    }
    if (n.kind === ts.SyntaxKind.ThisKeyword && !inType(n)) {
      const p = n.parent;
      const key = ts.isPropertyAccessExpression(p) && p.expression === n ? p.name.text : undefined;
      if (key === undefined ? !isPlain(p, n as ts.Expression) : READ.has(key) && writeOf(p as ts.Expression) !== undefined) refuse(p, `\`${short(p)}\` may set what Ember reads of an error`);
    }
    ts.forEachChild(n, visit);
  };
  for (const m of c.members) if (!isStatic(m)) ts.forEachChild(m, visit);
  return { ...(isDirect ? { base } : {}), supers, ...(refused ? { refused } : {}) };
}
const isStatic = (m: ts.ClassElement): boolean => ts.canHaveModifiers(m) && !!ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
/** `Object.setPrototypeOf(this, Missing.prototype)`, `Error.captureStackTrace(this, Missing)`: neither sets a member that is read. */
const isPlain = (p: ts.Node, e: ts.Expression): boolean => ts.isCallExpression(p) && p.arguments[0] === e && /^(Object\.setPrototypeOf|Error\.captureStackTrace)$/.test(p.expression.getText().replace(/[\s?!]/g, ""));
const short = (n: ts.Node): string => n.getText().replace(/\s+/g, " ").slice(0, 60);
function comesFrom(a: Analysis, e: ts.Expression, depth = 0): boolean {
  if (isConvexError(a, e)) return true;
  const x = skipOuter(e);
  const d = depth < 16 && (ts.isIdentifier(x) || ts.isPropertyAccessExpression(x)) ? a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x) : undefined;
  const init = d && ts.isVariableDeclaration(d) && d.initializer ? skipOuter(d.initializer) : undefined;
  const c = d && ts.isClassLike(d) ? d : init && ts.isClassLike(init) ? init : undefined;
  const base = c && baseOf(c);
  return !!base && comesFrom(a, base.expression, depth + 1);
}

/** Whether `n` uses `ConvexError` as a value in a way that is not rewritten: `const E = ConvexError`, `make(ConvexError)`, `ConvexError.prototype`, an export of it. */
export function isLostUse(a: Analysis, n: ts.Node): boolean {
  if (ts.isExportDeclaration(n)) return !n.isTypeOnly && !n.exportClause && !!n.moduleSpecifier && isValues(n.moduleSpecifier);
  if (ts.isExportSpecifier(n)) {
    const from = n.parent.parent;
    if (n.isTypeOnly || from.isTypeOnly) return false;
    if (from.moduleSpecifier) return isValues(from.moduleSpecifier) && (n.propertyName ?? n.name).text === "ConvexError";
    const s = a.checker.getExportSpecifierLocalTargetSymbol(n)?.declarations?.[0];
    return !!s && ts.isImportSpecifier(s) && !s.isTypeOnly && !s.parent.parent.isTypeOnly && isValues(s.parent.parent.parent.moduleSpecifier) && (s.propertyName ?? s.name).text === "ConvexError";
  }
  // (`await import("convex/values")`, `require("convex/values")`: whatever is taken out of it.)
  if (ts.isCallExpression(n)) return (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require")) && !!n.arguments[0] && isValues(n.arguments[0]);
  if (!(ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) || inType(n)) return false;
  const p = n.parent;
  if ((ts.isPropertyAccessExpression(p) && p.name === n) || ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
  if (ts.isIdentifier(n) && !ts.isPropertyAccessExpression(p)) {
    // (`values["ConvexError"]`, `const { ConvexError } = values`)
    const d = a.symbolOf(n)?.declarations?.[0];
    if (d && ts.isNamespaceImport(d) && isValues(d.parent.parent.moduleSpecifier)) return true;
  }
  if (!isConvexError(a, n)) return false;
  let at: ts.Node = n;
  while (at.parent && ts.isExpression(at.parent) && skipOuter(at.parent) === n) at = at.parent;
  const by = at.parent;
  if (ts.isNewExpression(by) && by.expression === at) return false;
  if (ts.isBinaryExpression(by) && by.right === at && by.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return false;
  return !(ts.isExpressionWithTypeArguments(by) && ts.isHeritageClause(by.parent) && ts.isClassLike(by.parent.parent)); // (`errorClassOf`)
}
const isValues = (e: ts.Expression): boolean => ts.isStringLiteralLike(e) && e.text === "convex/values";
