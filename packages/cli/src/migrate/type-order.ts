// TypeScript finds a type when it is asked for, and that of all it is made of first: of `const c = b.with(3)`, that of `b`, and so
// on, by calls of its own. Of a long chain, a thousand builders each made from the one before, or as many functions that each call the
// next and say no type, the first that asks for the last of them overflows its stack. `tsc` does not, as it goes through a file from
// the top. The codemod asks from anywhere (races.ts, on the way up from a hash).
//
// So the types are asked here, by a checker that asks first for what `n` is made of, the innermost first, in lists of its own. Each
// declaration is asked once. One that is in a circle with another is asked as TypeScript does it.
import ts from "typescript";

/** What has a type of its own, that others are made of. */
type Declared = ts.VariableDeclaration | ts.FunctionLikeDeclaration | ts.PropertyDeclaration | ts.ClassLikeDeclaration | ts.TypeAliasDeclaration | ts.InterfaceDeclaration | ts.ExportAssignment;
const isDeclared = (n: ts.Node): n is Declared =>
  ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isClassLike(n) || ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isExportAssignment(n);

export function inOrder(program: ts.Program): ts.TypeChecker {
  const checker = program.getTypeChecker();
  const done = new Set<ts.Node>();
  /** What `n` names: the declarations of the app, in the order that they are written. */
  const namedIn = (n: ts.Node, out: Declared[] = []): Declared[] => {
    const visit = (x: ts.Node): void => {
      if (ts.isIdentifier(x)) {
        const p = x.parent;
        const isMember = (ts.isPropertyAccessExpression(p) || ts.isJsxAttribute(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p)) && p.name === x;
        if (!isMember) add(x, out);
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
    return out;
  };
  const add = (x: ts.Identifier, out: Declared[]): void => {
    let s = ts.isShorthandPropertyAssignment(x.parent) ? checker.getShorthandAssignmentValueSymbol(x.parent) : checker.getSymbolAtLocation(x);
    if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
    // (`R.sum`, of `import * as R`: that of the module.)
    if (s && s.flags & ts.SymbolFlags.ValueModule && ts.isPropertyAccessExpression(x.parent) && x.parent.expression === x) {
      s = s.exports?.get(x.parent.name.escapedText);
      if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
    }
    for (const d of s?.declarations ?? []) {
      if (d.getSourceFile().isDeclarationFile) continue;
      let at: ts.Node = d;
      while (ts.isBindingElement(at) || ts.isObjectBindingPattern(at) || ts.isArrayBindingPattern(at)) at = at.parent;
      if (isDeclared(at) && !done.has(at)) out.push(at);
    }
  };
  /** What the type of `d` is made of: only what it says it is, where it says so. */
  const madeOf = (d: Declared): Declared[] => {
    if (ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d)) return d.type ? namedIn(d.type) : d.initializer ? namedIn(d.initializer) : ts.isVariableDeclaration(d) && ts.isForOfStatement(d.parent.parent) ? namedIn(d.parent.parent.expression) : [];
    if (ts.isFunctionDeclaration(d) && d.type) return [...d.parameters.flatMap((p) => (p.type ? namedIn(p.type) : [])), ...namedIn(d.type)];
    return namedIn(d);
  };
  const isUntyped = (n: ts.Node): n is ts.FunctionLikeDeclaration => ts.isFunctionLike(n) && "body" in n && !!n.body && !n.type && !ts.isConstructorDeclaration(n);
  /** The types that `d` has, once those that it is made of are known. */
  const ask = (d: Declared): void => {
    const visit = (n: ts.Node): void => {
      // (`type Shelf = { of: Book["title"] }`: that of a member is found when it is asked for.)
      if (ts.isPropertySignature(n)) return void checker.getTypeAtLocation(n);
      if (ts.isTypeNode(n) && !ts.isTypeAliasDeclaration(n.parent) && !ts.isTypeLiteralNode(n)) return;
      ts.forEachChild(n, visit);
      const f = isUntyped(n) ? checker.getSignatureFromDeclaration(n) : undefined;
      if (f) checker.getReturnTypeOfSignature(f);
    };
    if (!((ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d) || ts.isFunctionDeclaration(d)) && d.type)) visit(d);
    checker.getTypeAtLocation(ts.isExportAssignment(d) ? d.expression : (d.name ?? d));
  };
  const order = (n: ts.Node | undefined): void => {
    let at = n;
    while (at?.parent && !ts.isSourceFile(at.parent)) at = at.parent;
    if (!at || !at.parent || done.has(at) || (at.parent as ts.SourceFile).isDeclarationFile) return;
    done.add(at);
    const next: Array<{ d: Declared | undefined; of: Declared[] }> = [{ d: undefined, of: namedIn(at).reverse() }];
    for (;;) {
      const top = next[next.length - 1];
      if (!top) return;
      const d = top.of.pop();
      if (!d) {
        if (top.d) ask(top.d);
        next.pop();
      } else if (!done.has(d)) {
        done.add(d);
        next.push({ d, of: madeOf(d).reverse() });
      }
    }
  };
  return {
    ...checker,
    getTypeAtLocation: (n) => (order(n), checker.getTypeAtLocation(n)),
    // (Of a name, no type is asked. Of a member, that of what has it.)
    getSymbolAtLocation: (n) => (n?.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n && order(n), checker.getSymbolAtLocation(n)),
    getContextualType: (n) => (order(n), checker.getContextualType(n)),
    getResolvedSignature: (n, out, count) => (order(n), checker.getResolvedSignature(n, out, count)),
    getTypeOfSymbolAtLocation: (s, n) => (order(n), checker.getTypeOfSymbolAtLocation(s, n)),
    getTypeOfSymbol: (s) => (order(s.valueDeclaration), checker.getTypeOfSymbol(s)),
    getSignatureFromDeclaration: (f) => (order(f), checker.getSignatureFromDeclaration(f)), // (`.getReturnType()` of it)
    getReturnTypeOfSignature: (f) => (order(f.declaration), checker.getReturnTypeOfSignature(f)),
  };
}
