// The one condition for removing an `await` (#238): nothing can wait there, or the value is checked when it runs.
// analyze.ts keeps a function async when something it waits on is KNOWN to stay a Promise. For what is left there are
// two answers, given here. Plain: a call on the function's own ctx, a direct call of a function that is synchronous now,
// what the language makes (a literal, `!x`, `rows.map(f)`), and names and branches of those. Its `await` is dropped.
// Anything else (a method of an object, a parameter, a field, a generic) may hold a Promise that no rule over TypeScript
// sees: its `await` becomes `syncValue(...)`, which refuses a Promise and fails the query or the mutation.
//
// The `return` of an async function waits too, so it gets the same two answers. This is what makes a direct call plain:
// whatever a function that was async returns now, it is no Promise.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, isSettle, LOGICAL, skipOuter } from "./analyze.ts";
import { rootOf } from "./own-ctx.ts";

/** What a type of the language's own library is when it is no Promise. */
const VALUES = new Set([ts.SyntaxKind.StringKeyword, ts.SyntaxKind.NumberKeyword, ts.SyntaxKind.BooleanKeyword, ts.SyntaxKind.BigIntKeyword, ts.SyntaxKind.VoidKeyword, ts.SyntaxKind.ArrayType, ts.SyntaxKind.TupleType, ts.SyntaxKind.TypePredicate, ts.SyntaxKind.LiteralType]);
/** The functions of the language that make an array. */
const LISTS: Record<string, readonly string[] | undefined> = { Array: ["from", "of"], Object: ["keys", "values", "entries"] };
/** Its classes that make something else than an instance, or hand on what they are given. */
const NOT_VALUES = new Set(["Promise", "Proxy", "Object", "Function"]);

export class Awaits {
  private readonly a: Analysis;
  private readonly own: ReadonlySet<ts.Symbol>;
  /** Asked once the functions that are synchronous are known. `own`: the names of a ctx of Ember's (own-ctx.ts). */
  constructor(a: Analysis, own: ReadonlySet<ts.Symbol>) {
    this.a = a;
    this.own = own;
  }

  /** Whether nothing that `e` may evaluate to is a Promise after the conversion. */
  plain(e: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const a = this.a;
    const x = skipOuter(e);
    if (seen.has(x)) return true; // (`q = q.next()`: what the other values are)
    seen.add(x);
    const to = (y: ts.Expression) => this.plain(y, seen);
    if (a.caches.isKeptRead(e)) return true; // (`hit.read()`: `keep` refused a Promise)
    if (ts.isAwaitExpression(x) || ts.isLiteralExpression(x) || ts.isTemplateExpression(x) || isFnNode(x) || ts.isClassExpression(x)) return true;
    if (ts.isPrefixUnaryExpression(x) || ts.isPostfixUnaryExpression(x) || ts.isTypeOfExpression(x) || ts.isVoidExpression(x) || ts.isDeleteExpression(x) || ts.isArrayLiteralExpression(x)) return true;
    if (x.kind === ts.SyntaxKind.NullKeyword || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword) return true;
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => ts.isSpreadAssignment(p) || (!ts.isComputedPropertyName(p.name!) && (p.name as ts.Identifier).text !== "then"));
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isBinaryExpression(x)) {
      const op = x.operatorToken.kind;
      if (LOGICAL.has(op)) return to(x.left) && to(x.right);
      if (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.CommaToken) return to(x.right);
      return ![ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken].includes(op);
    }
    if (ts.isIdentifier(x)) {
      const d = a.declOf(x);
      if (!d) return x.text === "undefined";
      const values = ts.isVariableDeclaration(d) ? a.assignedValues(d) : null;
      return !!values?.length && values.every(to);
    }
    if (ts.isNewExpression(x)) return this.isInstance(x.expression);
    if (ts.isPropertyAccessExpression(x) && x.name.text === "length") return this.isList(x.expression);
    return ts.isCallExpression(x) && this.plainCall(x, seen);
  }

  private plainCall(x: ts.CallExpression, seen: Set<ts.Node>): boolean {
    const a = this.a;
    const ps = this.a.promiseStatic(x);
    if (ps) return ps === "all" || ps === "reject" || (ps === "resolve" && (!x.arguments[0] || this.plain(x.arguments[0], seen))); // (the elements of an `all` are asked there)
    if (a.refusesInActions(x)) return true; // (checked by itself)
    if (a.asyncMapOf(x)) return true; // (so are its elements)
    if (a.auth?.converted.has(x)) return true; // (authCompat.ts gives a value, or fails)
    if (a.isSyncCtxCall(x) || a.components.turnCtx(x)) return this.isOwn(a.components.turnCtx(x) ?? x);
    if (a.auth?.classify(x)?.k === "sync") {
      // `authComponent.getAuthUser(ctx)`: the generated one gives a Promise where the ctx is an action's.
      const ctx = x.arguments[0] && skipOuter(x.arguments[0]);
      const of = ctx && ts.isIdentifier(ctx) ? a.symbolOf(ctx) : undefined;
      return !!of && this.own.has(of);
    }
    if (a.subtleMethod(x)) return true;
    const callee = skipOuter(x.expression);
    if (isSettle(x)) {
      // What it is called on is asked there; what is left is what its function gives.
      const f = x.arguments[0] && a.callbackOf(x.arguments[0]);
      return (callee as ts.PropertyAccessExpression).name.text === "finally" || (!!f && this.plainFn(f, seen));
    }
    if (a.isQueryTerminal(x)) return this.plainQuery((callee as ts.PropertyAccessExpression).expression, new Set());
    if (this.isDirect(callee)) {
      const f = a.functionOf(callee);
      if (f) return this.plainFn(f, seen);
    }
    if (this.isList(x)) return true;
    return this.isLibraryCall(x);
  }
  /**
   * `String(x)`, `Object.keys(x)`, `rows.map(f).join()`: a function of the language's library that says it gives an array,
   * a string... Of a method only when what it is called on is the language's too: a `Set` by its type may be any object.
   */
  private isLibraryCall(x: ts.CallExpression, depth = 0): boolean {
    const d = this.a.checker.getResolvedSignature(x)?.declaration;
    if (!d || !this.isLibrary(d) || !d.type) return false;
    if (!VALUES.has(d.type.kind) && !(ts.isTypeReferenceNode(d.type) && ["Array", "Map", "Set", "Date", "Record"].includes(d.type.typeName.getText()))) return false;
    const callee = skipOuter(x.expression);
    return ts.isIdentifier(callee) ? this.isLibrary(this.a.declOf(callee)) : ts.isPropertyAccessExpression(callee) && this.isBuiltIn(callee.expression, depth);
  }
  /** An object, a list or a text of the language's: `Object`, `"a"`, `new Set()`, and what their own methods give. */
  private isBuiltIn(e: ts.Expression, depth: number): boolean {
    const x = skipOuter(e);
    if (depth > 12) return false;
    if (ts.isStringLiteralLike(x) || ts.isTemplateExpression(x) || this.isList(x)) return true;
    if (ts.isNewExpression(x)) return ts.isIdentifier(x.expression) && this.isLibrary(this.a.declOf(x.expression)) && this.isInstance(x.expression);
    if (ts.isCallExpression(x)) return this.isLibraryCall(x, depth + 1);
    if (!ts.isIdentifier(x)) return false;
    const init = this.a.constInit(x);
    return init ? this.isBuiltIn(init, depth + 1) : this.isLibrary(this.a.declOf(x));
  }
  /** Whether a call of `f` gives no Promise: it waited on what it returns, or each thing it returns is plain. */
  private plainFn(f: FnNode, seen: Set<ts.Node>): boolean {
    if ((f as ts.FunctionDeclaration).asteriskToken) return true; // (an iterator)
    const c = this.a.candidates.get(f);
    if (!f.body || (isAsync(f) && !(c && this.a.converts(c)))) return false;
    if (this.a.waitsOnReturn(f) || seen.has(f)) return true;
    seen.add(f);
    return this.a.returnsOf(f).every((r) => !r || this.plain(r, seen));
  }
  /** A function by its own name or import, that nothing else can be: not a member of an object, a class or an instance. */
  private isDirect(callee: ts.Expression): boolean {
    if (isFnNode(callee)) return true;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    if (ts.isPropertyAccessExpression(callee)) {
      const of = ts.isIdentifier(callee.expression) ? this.a.symbolOf(callee.expression)?.declarations?.[0] : undefined;
      if (!of || !ts.isNamespaceImport(of)) return false;
    }
    const d = this.a.declOf(name);
    return !!d && (ts.isFunctionDeclaration(d) || ts.isVariableDeclaration(d)) && !this.a.reassigned(d) && this.a.declaredAs(name).length === 1;
  }

  /** A query, and what its terminal gives, on a ctx of Ember's in every form it takes. */
  plainQuery(q: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const a = this.a;
    let x = skipOuter(q);
    while (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
    if (a.isOpenQuery(x)) return this.isOwn(x);
    while (ts.isCallExpression(x) && ts.isPropertyAccessExpression(skipOuter(x.expression)) && !a.functionOf(x.expression)) x = skipOuter((skipOuter(x.expression) as ts.PropertyAccessExpression).expression);
    if (a.isOpenQuery(x)) return this.isOwn(x);
    if (seen.has(x)) return true;
    seen.add(x);
    const to = (y: ts.Expression) => this.plainQuery(y, seen);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isIdentifier(x)) {
      const d = a.declOf(x);
      const values = d && ts.isVariableDeclaration(d) ? a.assignedValues(d) : a.givenQueries.argsOf(x);
      return !!values?.length && values.every(to);
    }
    const f = ts.isCallExpression(x) && this.isDirect(skipOuter(x.expression)) ? a.functionOf(x.expression) : undefined;
    return !!f && a.returnsOf(f).every((r) => !!r && to(r));
  }
  /** Whether what an expression starts from is a `ctx` of Ember's own, or a part of one. */
  isOwn(e: ts.Expression): boolean {
    const s = rootOf(this.a, e);
    return !!s && this.own.has(s);
  }

  /** Whether no element of a list is a Promise: what `Promise.all` and `for await` wait on. */
  plainList(e: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const a = this.a;
    const x = skipOuter(e);
    const to = (y: ts.Expression) => this.plainList(y, seen);
    if (seen.has(x)) return true;
    seen.add(x);
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => (ts.isSpreadElement(y) ? to(y.expression) : ts.isOmittedExpression(y) || this.plain(y)));
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isIdentifier(x)) {
      // (Named once more, something may be put in it.)
      const init = a.constInit(x);
      if (init) return a.constUses(a.declOf(x) as ts.VariableDeclaration)?.length === 1 && to(init);
      return a.givesSync(x) && a.generators.given(x).calls.every((c) => this.isDirect(skipOuter(c.expression)));
    }
    if (!ts.isCallExpression(x)) return false;
    const callee = skipOuter(x.expression);
    const f = a.functionOf(callee);
    if (f && isAsync(f) && (f as ts.FunctionDeclaration).asteriskToken) return this.isDirect(callee) && a.sync.has(f); // (each `yield` is asked there)
    const each = a.asyncMapOf(x)?.fn;
    if (each) return (isFnNode(skipOuter(each)) || this.isDirect(skipOuter(each))) && this.plainFn(a.callbackOf(each)!, new Set());
    const how = ts.isPropertyAccessExpression(callee) && x.arguments[0] ? callee.name.text : "";
    const given = ts.isPropertyAccessExpression(callee) && (how === "map" || how === "flatMap") && x.arguments[0] && this.isList(callee.expression) ? a.callbackOf(x.arguments[0]) : undefined;
    if (!given || !(isFnNode(skipOuter(x.arguments[0]!)) || this.isDirect(skipOuter(x.arguments[0]!)))) return false;
    // (What `flatMap` is given is an array of them.)
    return how === "map" ? this.plainFn(given, new Set()) : (!isAsync(given) || a.sync.has(given)) && a.returnsOf(given).every((r) => !!r && to(r));
  }

  /** An array for certain, also where its type is not known: what a query of Ember's collects, a literal, and arrays made of those. */
  isList(e: ts.Expression, depth = 0): boolean {
    const a = this.a;
    let x = skipOuter(e);
    if (depth > 12) return false;
    while (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
    if (ts.isArrayLiteralExpression(x)) return true;
    if (ts.isIdentifier(x)) {
      const init = a.constInit(x);
      return !!init && this.isList(init, depth + 1);
    }
    if (!ts.isCallExpression(x)) return false;
    if (this.a.promiseStatic(x) === "all") return true;
    const callee = skipOuter(x.expression);
    if (!ts.isPropertyAccessExpression(callee)) return false;
    const name = callee.name.text;
    const of = skipOuter(callee.expression);
    if (ts.isIdentifier(of) && LISTS[of.text]?.includes(name)) return this.isLibrary(a.declOf(of)); // (`Array.from(new Set(ids))`)
    if (name === "collect" || name === "take") return (a.isSyncCtxCall(x) && this.isOwn(x)) || (a.isQueryTerminal(x) && this.plainQuery(callee.expression));
    return ["map", "flatMap", "filter", "slice", "concat", "flat", "sort", "reverse", "toSorted", "toReversed"].includes(name) && this.isList(callee.expression, depth + 1);
  }
  /** Whether `new C()` gives a `C`, which is no Promise: a class of the language's, or one seen here that returns nothing else. */
  private isInstance(c: ts.Expression, depth = 0): boolean {
    const x = skipOuter(c);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (!d || depth > 8) return false;
    if (this.isLibrary(d)) return !NOT_VALUES.has((x as ts.Identifier).text);
    if (!ts.isClassDeclaration(d) || !this.a.inProject(d)) return false;
    const base = d.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
    if (base && !this.isInstance(base.expression, depth + 1)) return false;
    return d.members.every((m) => {
      if (m.name && (ts.isComputedPropertyName(m.name) || (m.name as ts.Identifier).text === "then")) return false;
      let returns = false;
      const visit = (n: ts.Node): void => {
        if (ts.isReturnStatement(n) && n.expression) returns = true;
        else if (!ts.isFunctionLike(n) && !ts.isClassLike(n)) ts.forEachChild(n, visit);
      };
      if (ts.isConstructorDeclaration(m) && m.body) visit(m.body);
      return !returns;
    });
  }

  private isLibrary(d: ts.Node | undefined): boolean {
    return !!d && this.a.program.isSourceFileDefaultLibrary(d.getSourceFile());
  }
}
