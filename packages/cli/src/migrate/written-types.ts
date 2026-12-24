// The types that the app writes for functions and for queries (#245): once the functions they are of are synchronous, and
// once a query is Ember's, they say what is no longer so.
//
//   interface Rule { check(ctx: QueryCtx, id: Id<"books">): Promise<boolean> }    // every `check` is synchronous now
//   function overdue(ctx: QueryCtx): AsyncIterable<Doc<"loans">>                  // Ember's queries are read with `.collect()`
//
// Types only: none of this decides what converts, and a type that is not understood is left as it is, for `tsc` to name.
import ts from "typescript";
import type { Analysis, FnNode } from "./analyze.ts";
import { isFnNode, LOGICAL, skipOuter } from "./analyze.ts";

/** What a function type is given: only functions that are synchronous now, or others too. */
type Given = "sync" | "both";
/** A function as a type of the app has it: `(x: A) => B`, or a method `run(x: A): B`. */
type Written = ts.FunctionTypeNode | ts.MethodSignature;
const PROMISES = new Set(["Promise", "PromiseLike"]);
const LISTS = new Set(["Array", "ReadonlyArray"]);
/** Types of Convex and of convex-helpers that a query is given as, and Ember's is not. */
const QUERIES = new Set(["AsyncIterable", "QueryStream"]);
/** What an async generator is declared to return → a synchronous one. */
const GENERATORS: Record<string, string> = { AsyncGenerator: "Generator", AsyncIterable: "Iterable", AsyncIterableIterator: "IterableIterator" };

const isWritten = (d: ts.Node | undefined): d is Written => !!d && (ts.isFunctionTypeNode(d) || ts.isMethodSignature(d));
const nameOfType = (t: ts.TypeNode): string | undefined => (ts.isTypeReferenceNode(t) ? t.typeName.getText() : undefined);
/** The members of a union, through parentheses. */
const membersOf = (t: ts.TypeNode): ts.TypeNode[] => (ts.isUnionTypeNode(t) ? t.types.flatMap(membersOf) : ts.isParenthesizedTypeNode(t) ? membersOf(t.type) : [t]);
/** The `Promise<T>` of a returned type, itself or in a union. */
const promiseOf = (t: ts.TypeNode | undefined): ts.TypeReferenceNode | undefined =>
  t && membersOf(t).find((x): x is ts.TypeReferenceNode => ts.isTypeReferenceNode(x) && PROMISES.has(x.typeName.getText()) && x.typeArguments?.length === 1);

/** What is written in place of a type. */
export interface TypeEdit {
  at: ts.TypeNode;
  /** Text, a range of the source with its own edits, or a type to import from Ember (`ember`) or `_generated/server`. */
  parts: ReadonlyArray<string | readonly [number, number] | { from: "ember" | "generated"; name: string }>;
  /** What the report counts it as. */
  what: string;
}

export class WrittenTypes {
  private readonly a: Analysis;
  constructor(a: Analysis) {
    this.a = a;
  }

  private all: Map<ts.SourceFile, TypeEdit[]> | undefined;
  /** The types to write again in a file. */
  of(sf: ts.SourceFile): readonly TypeEdit[] {
    this.all ??= this.read();
    return this.all.get(sf) ?? [];
  }

  private read(): Map<ts.SourceFile, TypeEdit[]> {
    const { a } = this;
    const files = a.sources();
    const given = new Map<Written, Given | "async">();
    const gives = (d: Written, sync: boolean) => {
      const was = given.get(d);
      given.set(d, !was ? (sync ? "sync" : "async") : (was === "sync") === sync ? was : "both");
    };
    /** `{ check: rules.first }`: the type that is given is another that the app has written. */
    const from = new Map<Written, Set<Written>>();
    const rows = new Map<Written, boolean>();
    const out = new Map<ts.SourceFile, TypeEdit[]>();
    const put = (e: TypeEdit | undefined) => {
      if (!e) return;
      const sf = e.at.getSourceFile();
      const list = out.get(sf);
      if (!list) out.set(sf, [e]);
      else if (!list.some((x) => x.at === e.at)) list.push(e);
    };
    /** A function that is given where a type of the app says what it is; no `fn`: a value that is not known to be one of the app's. */
    const read = (at: ts.Expression | ts.MethodDeclaration | ts.ShorthandPropertyAssignment, fn?: FnNode) => {
      if (this.isOutside(at)) return;
      const d = a.givenSignature(at);
      if (!isWritten(d) || a.isHelpersOwn(d)) return;
      if (promiseOf(d.type)) {
        const own = isFnNode(at) || ts.isMethodDeclaration(at) ? undefined : this.signatureOf(at);
        if (own === d) return;
        if (isWritten(own) && promiseOf(own.type) && a.inProject(own)) {
          const all = from.get(d);
          if (all) all.add(own);
          else from.set(d, new Set([own]));
        } else gives(d, fn ? a.becomesSync(fn) : !ts.isMethodDeclaration(at) && this.areSync(at));
      } else if (this.isOfQuery(d.type)) rows.set(d, rows.get(d) !== false && !!fn && this.givesQueries(fn, d.type!));
    };
    const visit = (n: ts.Node): void => {
      if (isFnNode(n)) {
        if (!ts.isFunctionDeclaration(n)) read(n as ts.Expression | ts.MethodDeclaration, n);
        if (n.type && this.isOfQuery(n.type) && !this.a.isMixed(n) && this.givesQueries(n, n.type)) put(this.query(n.type));
        if (n.type && n.asteriskToken && a.becomesSync(n)) put(this.generator(n.type));
      } else if (ts.isClassLike(n)) this.implemented(n, gives);
      else if (ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) put(this.held(n.expression, n.type));
      else if (this.isGiven(n)) {
        const fn = ts.isCallExpression(n) ? undefined : a.functionOf(ts.isShorthandPropertyAssignment(n) ? n.name : n);
        if (fn || (!this.isOutside(n) && !this.isPlain(n))) read(n, fn);
      } else if (ts.isVariableDeclaration(n) && n.type && n.initializer && this.isOfQuery(n.type) && this.areQueries(n.initializer, n.type)) put(this.query(n.type));
      else if (ts.isVariableDeclaration(n) && n.type && n.initializer) put(this.held(n.initializer, n.type));
      ts.forEachChild(n, visit);
    };
    for (const sf of files) visit(sf);
    // What is given by another type is as that one ends: it says `Promise` unless all that it is given is synchronous.
    for (const d of from.keys()) if (!given.has(d)) given.set(d, "sync");
    for (let changed = true; changed; ) {
      changed = false;
      for (const [d, all] of from)
        if (given.get(d) === "sync" && [...all].some((x) => given.get(x) !== "sync" && !a.isHelpersOwn(x))) {
          gives(d, false);
          changed = true;
        }
    }
    for (const [d, by] of given) if (by !== "async") put(this.promise(d, by));
    for (const [d, ok] of rows) if (ok) put(this.query(d.type!));
    return out;
  }

  /**
   * `load(ctx) as Promise<Loan>`, `const p: Promise<Loan> = load(ctx)`, in a function that stays async, of a `load` that is synchronous
   * now. The text of such a function is left as it was, so only a type that `tsc` would refuse there, and did not before.
   */
  private held(e: ts.Expression, t: ts.TypeNode): TypeEdit | undefined {
    const at = promiseOf(t);
    const x = skipOuter(e);
    if (!at || !ts.isCallExpression(x)) return undefined;
    const fn = this.a.functionOf(x.expression);
    if (fn ? !this.a.becomesSync(fn) : this.a.classify(x).k !== "sync") return undefined;
    for (let n: ts.Node = x; n.parent; n = n.parent) if (isFnNode(n) && this.a.sync.has(n)) return undefined; // (edited with its function)
    if (this.isStillRight(x, t)) return undefined;
    return { at, parts: [[at.typeArguments![0]!.getStart(), at.typeArguments![0]!.end]], what: "Promise<T> → T" };
  }

  /** Whether `tsc` takes the value that a call gives now for the type that was written of its Promise: `any`, the `undefined` of both. */
  private isStillRight(x: ts.CallExpression, t: ts.TypeNode): boolean {
    const { checker } = this.a;
    const now = checker.getAwaitedType(checker.getTypeAtLocation(x));
    const written = checker.getTypeFromTypeNode(t);
    if (!now || !ts.isAsExpression(t.parent)) return !!now && checker.isTypeAssignableTo(now, written);
    // (A cast is taken when one of the types that the value may have fits.)
    const parts = (y: ts.Type) => (y.isUnion() ? y.types : [y]);
    return parts(now).some((y) => checker.isTypeAssignableTo(y, written)) || parts(written).some((y) => checker.isTypeAssignableTo(y, now));
  }
  /** Whether what a call gives is a function of the app that is synchronous now, whichever: `once(() => itemsOf(ctx))`. */
  private areSync(e: ts.Expression | ts.ShorthandPropertyAssignment): boolean {
    const fns = ts.isShorthandPropertyAssignment(e) ? undefined : this.a.callers.records.calledAt(e);
    return !!fns?.length && fns.every((f) => this.a.becomesSync(f));
  }
  /** The declaration of the function that a value is, by its type. */
  private signatureOf(e: ts.Expression | ts.ShorthandPropertyAssignment): ts.SignatureDeclaration | ts.JSDocSignature | undefined {
    const { checker } = this.a;
    const s = ts.isShorthandPropertyAssignment(e) ? checker.getShorthandAssignmentValueSymbol(e) : undefined;
    const t = ts.isShorthandPropertyAssignment(e) ? s && checker.getTypeOfSymbolAtLocation(s, e) : checker.getTypeAtLocation(e);
    const all = t ? checker.getSignaturesOfType(checker.getNonNullableType(t), ts.SignatureKind.Call) : [];
    return all.length === 1 ? all[0]!.declaration : undefined;
  }
  /** Whether a value is no function, by its type. */
  private isPlain(e: ts.Expression | ts.ShorthandPropertyAssignment): boolean {
    return this.signatureOf(e) === undefined;
  }
  /** A value that is given somewhere, by a name or as what a call returns: not what is called, nor a part of a longer name. */
  private isGiven(n: ts.Node): n is ts.Identifier | ts.PropertyAccessExpression | ts.CallExpression | ts.ShorthandPropertyAssignment {
    if (ts.isShorthandPropertyAssignment(n)) return true;
    if (!ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n) && !ts.isCallExpression(n)) return false;
    let x: ts.Node = n;
    while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isConditionalExpression(x.parent) || (ts.isBinaryExpression(x.parent) && LOGICAL.has(x.parent.operatorToken.kind))) x = x.parent;
    const p = x.parent;
    if (ts.isPropertyAssignment(p) || ts.isVariableDeclaration(p)) return p.initializer === x && (!ts.isVariableDeclaration(p) || !!p.type);
    if (ts.isCallExpression(p) || ts.isNewExpression(p)) return p.expression !== x;
    if (ts.isBinaryExpression(p)) return p.right === x;
    return ts.isArrayLiteralExpression(p) || ts.isReturnStatement(p) || ts.isSatisfiesExpression(p) || (ts.isArrowFunction(p) && p.body === x);
  }
  /**
   * Whether a value is given to a function of a package, whose types are no types of the app: also as a member of an object. (The checker
   * is not asked: a builder made from a thousand others is too deep for it.)
   */
  private isOutside(n: ts.Node): boolean {
    let x = n;
    for (; !((ts.isCallExpression(x.parent) || ts.isNewExpression(x.parent)) && x.parent.expression !== x); x = x.parent) {
      const p = x.parent;
      const isPart = ts.isParenthesizedExpression(p) || ts.isObjectLiteralExpression(p) || ts.isArrayLiteralExpression(p) || ts.isPropertyAssignment(p) || ts.isConditionalExpression(p) || (ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind));
      if (!isPart) return false;
    }
    const call = x.parent as ts.CallExpression | ts.NewExpression;
    if (call.typeArguments) return false;
    let root = skipOuter(call.expression);
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = skipOuter(root.expression);
    let d: ts.Node | undefined = ts.isIdentifier(root) ? this.a.symbolOf(root)?.declarations?.[0] : undefined;
    if (!d || !(ts.isImportSpecifier(d) || ts.isNamespaceImport(d) || ts.isImportClause(d))) return false;
    while (!ts.isImportDeclaration(d)) d = d.parent;
    return !this.a.moduleOf(d.moduleSpecifier);
  }
  /** `class Shelf implements Store`: its methods are of the interface's types too. */
  private implemented(c: ts.ClassLikeDeclaration, gives: (d: Written, sync: boolean) => void): void {
    for (const h of c.heritageClauses ?? [])
      if (h.token === ts.SyntaxKind.ImplementsKeyword)
        for (const t of h.types)
          for (const m of c.members) {
            const s = m.name && this.a.checker.getTypeAtLocation(t).getProperty(m.name.getText());
            const d = s?.valueDeclaration;
            const written = d && ts.isPropertySignature(d) ? d.type : d;
            const fn = ts.isMethodDeclaration(m) ? m : ts.isPropertyDeclaration(m) && m.initializer ? this.a.functionOf(m.initializer) : undefined;
            if (fn && isWritten(written) && this.a.inProject(written) && promiseOf(written.type)) gives(written, this.a.becomesSync(fn));
          }
  }

  /** `Promise<T>` → `T`, or `T | Promise<T>` where another function that is given there stays async. */
  private promise(d: Written, by: Given): TypeEdit | undefined {
    const at = promiseOf(d.type)!;
    const arg = at.typeArguments![0]!;
    const others = membersOf(d.type!).filter((x) => x !== at);
    // (`T | Promise<T>` as the app has it: a function of either kind fits.)
    if (membersOf(arg).every((x) => others.some((o) => o.getText() === x.getText()))) return undefined;
    const wrap = ts.isFunctionTypeNode(arg) || ts.isConditionalTypeNode(arg);
    const range = [arg.getStart(), arg.end] as const;
    const value = wrap && (others.length || by === "both") ? ["(", range, ")"] : [range];
    return by === "sync" ? { at, parts: value, what: "Promise<T> → T" } : { at, parts: [...value, ` | ${at.typeName.getText()}<`, range, ">"], what: "Promise<T> → T | Promise<T>" };
  }

  private generator(t: ts.TypeNode): TypeEdit | undefined {
    const name = nameOfType(t);
    if (!name || !Object.hasOwn(GENERATORS, name)) return undefined;
    return { at: t, parts: [GENERATORS[name]!, [t.getStart() + name.length, t.end]], what: "AsyncGenerator<T> → Generator<T>" };
  }

  /** The element of a list's type: `T[]`, `Array<T>`. */
  private elementOf(t: ts.TypeNode): ts.TypeNode | undefined {
    if (ts.isParenthesizedTypeNode(t)) return this.elementOf(t.type);
    if (ts.isTypeOperatorNode(t) && t.operator === ts.SyntaxKind.ReadonlyKeyword) return this.elementOf(t.type);
    if (ts.isArrayTypeNode(t)) return ts.isParenthesizedTypeNode(t.elementType) ? t.elementType.type : t.elementType;
    return ts.isTypeReferenceNode(t) && LISTS.has(t.typeName.getText()) ? t.typeArguments?.[0] : undefined;
  }
  private isOfQuery(t: ts.TypeNode | undefined): boolean {
    if (!t) return false;
    const of = this.elementOf(t) ?? t;
    return QUERIES.has(nameOfType(of) ?? "") && this.tableOf(of) !== undefined;
  }
  /** The table whose documents a type is of: `AsyncIterable<Doc<"loans">>`. */
  private tableOf(t: ts.TypeNode): string | undefined {
    const doc = ts.isTypeReferenceNode(t) && t.typeArguments?.length === 1 ? t.typeArguments[0]! : undefined;
    const { checker } = this.a;
    const id = doc && checker.getTypeAtLocation(doc).getProperty("_id");
    const brand = id && checker.getTypeOfSymbolAtLocation(id, doc).getProperty("__tableName");
    const table = brand && checker.getTypeOfSymbolAtLocation(brand, doc);
    return table?.isStringLiteral() ? table.value : undefined;
  }
  /** `AsyncIterable<Doc<"loans">>` → `OrderedQuery<DataModel["loans"]>`. */
  private query(t: ts.TypeNode): TypeEdit {
    const at = this.elementOf(t) ?? t;
    const name = nameOfType(at)!;
    const parts = [{ from: "ember", name: "OrderedQuery" }, "<", { from: "generated", name: "DataModel" }, `[${JSON.stringify(this.tableOf(at)!)}]>`] as const;
    return { at, parts, what: `${name} of a table → OrderedQuery` };
  }
  private givesQueries(fn: FnNode, t: ts.TypeNode): boolean {
    if (fn.asteriskToken) return false;
    const rs = this.a.returnsOf(fn);
    return rs.length > 0 && rs.every((r) => !!r && this.areQueries(r, t));
  }
  /** Whether a value of this type is a query, or a list of queries. */
  private areQueries(e: ts.Expression, t: ts.TypeNode): boolean {
    if (!this.elementOf(t)) return this.a.isQueryValue(e);
    const x = skipOuter(e);
    if (ts.isArrayLiteralExpression(x)) return x.elements.length > 0 && x.elements.every((y) => !ts.isSpreadElement(y) && this.a.isQueryValue(y));
    if (!ts.isCallExpression(x) || !ts.isPropertyAccessExpression(x.expression) || x.expression.name.text !== "map" || !x.arguments[0]) return false;
    const fn = this.a.functionOf(x.arguments[0]);
    const rs = fn && !fn.asteriskToken ? this.a.returnsOf(fn) : [];
    return rs.length > 0 && rs.every((r) => !!r && this.a.isQueryValue(r));
  }
}
