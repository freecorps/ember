// Helpers that are given a query by a type of the app's own (`ember migrate convex`, #245):
//
//   async function bounded<T>(q: { take: (n: number) => Promise<T[]> }, limit: number) { const rows = await q.take(limit + 1); … }
//   await bounded(ctx.db.query("loans").withIndex("by_member", (q) => q.eq("member", id)), 10);
//
// Nothing there says `ctx` or a database, and the type fits other things than a query. So every call is to be seen, each of them has
// to give a query, and the function may do no more with it than read it: `q.take(n)`, where the type names the member. From then on
// the parameter is a query like the `const` it could have been, for all that asks (`Analysis.isQueryValue`): the function is a
// database helper, and what it reads is what the calls give it.
//
// The query may be made by another function of the app, which does no more than give it: `bounded(newest(ctx), 10)`, of
// `const newest = (ctx: QueryCtx) => ctx.db.query("loans").order("desc")` (#898).
//
// The same for one that goes over it, once: `async function matching<T>(rows: AsyncIterable<T>, …) { for await (const row of rows) … }`.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, outerOf, paramsOf, skipOuter, usesArguments } from "./analyze.ts";
import { QUERY_TERMINALS } from "./apis.ts";
import { fnOf } from "./held.ts";
import { testsGiveQuery } from "./tested.ts";

type Member = ts.FunctionTypeNode | ts.MethodSignature;
/** Convex's own, by its types: not a stream of convex-helpers, nor an object of the app's that has a `take`. */
const QUERIES = new Set(["Query", "OrderedQuery", "QueryInitializer"]);

/** What makes a query of a query. */
const BUILDS = new Set(["withIndex", "withSearchIndex", "fullTableScan", "order", "filter"]);

/** The functions in a type of an object that has only those a query is read by; undefined for any other type. */
function membersOf(t: ts.TypeNode | undefined): Map<string, Member> | undefined {
  if (!t || !ts.isTypeLiteralNode(t) || !t.members.length) return undefined;
  const out = new Map<string, Member>();
  for (const m of t.members) {
    const f = ts.isPropertySignature(m) ? m.type : m;
    if (!m.name || !ts.isIdentifier(m.name) || m.questionToken || !QUERY_TERMINALS.has(m.name.text) || out.has(m.name.text) || !f || !(ts.isFunctionTypeNode(f) || ts.isMethodSignature(f)) || f.typeParameters || !promiseOf(f)) return undefined;
    out.set(m.name.text, f);
  }
  return out;
}
const promiseOf = (f: Member): ts.TypeReferenceNode | undefined => (f.type && ts.isTypeReferenceNode(f.type) && f.type.typeName.getText() === "Promise" && f.type.typeArguments?.length === 1 ? f.type : undefined);

/** The `T` of an `AsyncIterable<T>` of the language. */
function itemOf(a: Analysis, t: ts.TypeNode | undefined): ts.TypeNode | undefined {
  if (!t || !ts.isTypeReferenceNode(t) || t.typeName.getText() !== "AsyncIterable" || t.typeArguments?.length !== 1) return undefined;
  return a.checker.getSymbolAtLocation(t.typeName)?.declarations?.every((d) => a.program.isSourceFileDefaultLibrary(d.getSourceFile())) ? t.typeArguments[0] : undefined;
}

/** Whether something else than its own parameters says what the type of `f` is: `const size: Size = async (q) => …`, a member of what `satisfies Sizes`, a method of a class that implements one. */
export function isTypedBy(a: Analysis, f: FnNode): boolean {
  if (ts.isFunctionDeclaration(f)) return false;
  const member = ts.isMethodDeclaration(f) ? f : ts.isPropertyDeclaration(outerOf(f).parent) ? (outerOf(f).parent as ts.PropertyDeclaration) : undefined;
  if (member && ts.isClassLike(member.parent) && member.parent.heritageClauses?.length) return true;
  const e = ts.isMethodDeclaration(f) ? f.parent : f;
  return ts.isExpression(e) && !!a.checker.getContextualType(e);
}

export class GivenQueries {
  private readonly a: Analysis;
  /** What every call gives, of each parameter that is given a query. */
  private readonly args = new Map<ts.ParameterDeclaration, readonly ts.Expression[]>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** Finds them, once it is known what is a `ctx`: the functions that are given one, and were no database helpers. */
  find(sources: readonly ts.SourceFile[], isAsked: (fn: FnNode) => boolean): FnNode[] {
    const out = new Set<FnNode>();
    const visit = (n: ts.Node): void => {
      if (isFnNode(n) && isAsked(n)) for (const p of paramsOf(n)) {
        const args = this.given(n, p);
        if (!args) continue;
        this.args.set(p, args);
        if (!this.a.candidates.has(n)) out.add(n);
      }
      ts.forEachChild(n, visit);
    };
    for (const sf of sources) visit(sf);
    return [...out];
  }
  private given(f: FnNode, p: ts.ParameterDeclaration): readonly ts.Expression[] | undefined {
    const { a } = this;
    if (!isAsync(f) || (f as ts.FunctionDeclaration).asteriskToken || !f.body || !ts.isIdentifier(p.name) || p.initializer || p.questionToken || p.dotDotDotToken) return undefined;
    const members = membersOf(p.type);
    const isOver = !!itemOf(a, p.type);
    if ((!members && !isOver) || usesArguments(f) || a.reassigned(p) || a.references.hasKin(f) || a.isOverloaded(f) || isTypedBy(a, f)) return undefined;
    const isRead = (r: ts.Identifier): boolean => {
      const m = r.parent;
      if (!members) return fnOf(r) === f && ts.isForOfStatement(m) && !!m.awaitModifier && m.expression === r;
      return fnOf(r) === f && ts.isPropertyAccessExpression(m) && m.expression === r && !m.questionDotToken && members.has(m.name.text) && ts.isCallExpression(m.parent) && m.parent.expression === m && !m.parent.questionDotToken;
    };
    const uses = a.references.of(p).filter((r) => r !== p.name);
    if (!uses.length || (isOver && uses.length > 1) || !uses.every(isRead)) return undefined;
    const calls = a.callers.unseen(f) ? null : a.callsOf(f);
    const i = paramsOf(f).indexOf(p);
    const args = calls?.map((c) => (c.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : c.arguments[i]));
    return args?.length && args.every((e): e is ts.Expression => !!e && this.isQuery(e)) && this.isOnlyCalled(f) && testsGiveQuery(a, f, i) ? args : undefined;
  }
  private isQuery(e: ts.Expression, seen: ReadonlySet<ts.Node> = new Set()): boolean {
    if (ts.isParenthesizedExpression(e)) return this.isQuery(e.expression, seen);
    if (ts.isConditionalExpression(e)) return this.isQuery(e.whenTrue, seen) && this.isQuery(e.whenFalse, seen);
    // (`q as AsyncIterable<Loan>`, `q satisfies Rows`: the type that is named there would not fit any more.)
    if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) return false;
    return this.isOfQuery(e) && (this.a.isQueryValue(e) || this.isMadeQuery(e, seen));
  }
  /**
   * Whether it is what a function of the app gives, and that gives a query wherever it returns: `newest(ctx)`, `newest(ctx).filter(…)`, or a
   * `const` that has it. (That it becomes synchronous is not known yet here: `isQueryValue` asks it of the parameter, and where it does not, what
   * the parameter gives is awaited as before.)
   */
  private isMadeQuery(e: ts.Expression, seen: ReadonlySet<ts.Node>): boolean {
    const { a } = this;
    let x = skipOuter(e);
    for (let on = x; ts.isCallExpression(on) && ts.isPropertyAccessExpression(on.expression) && BUILDS.has(on.expression.name.text) && !a.functionOf(on.expression); ) x = on = skipOuter(on.expression.expression);
    const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
    const values = d && ts.isVariableDeclaration(d) ? a.assignedValues(d) : undefined;
    if (values) return !seen.has(d!) && values.length > 0 && values.every((v) => this.isQuery(v, new Set([...seen, d!])));
    const f = ts.isCallExpression(x) ? a.functionOf(x.expression) : undefined;
    if (!f || seen.has(f) || !a.candidates.has(f) || isAsync(f) || (f as ts.FunctionDeclaration).asteriskToken) return false;
    const all = a.returnsOf(f);
    return all.length > 0 && all.every((r) => !!r && this.isQuery(r, new Set([...seen, f])));
  }
  /** Whether it is a query of Convex's own by its type. */
  private isOfQuery(e: ts.Expression): boolean {
    const s = this.a.checker.getTypeAtLocation(e).symbol;
    return QUERIES.has(s?.name ?? "") && !s!.declarations?.some((d) => this.a.inProject(d));
  }
  /** Whether `f` is only ever called by its own name: one that has another (`const size: Size = own`) has the type of that too. */
  private isOnlyCalled(f: FnNode): boolean {
    const p = outerOf(f).parent;
    const d = !ts.isFunctionDeclaration(f) && !ts.isMethodDeclaration(f) && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) ? p : f;
    return this.a.references.of(d).every((r) => {
      const callee = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      return ts.isCallExpression(callee.parent) && callee.parent.expression === callee;
    });
  }

  isGiven(f: FnNode): boolean {
    return paramsOf(f).some((p) => this.args.has(p));
  }
  /** What every call gives as the parameter that `e` is: a query, each of them. */
  argsOf(e: ts.Expression): readonly ts.Expression[] | undefined {
    const x = skipOuter(e);
    const d = this.args.size && ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return d && ts.isParameter(d) ? this.args.get(d) : undefined;
  }
  /**
   * Where the query `e` is made, by the names that it goes by: each value that `q` has, or is given, and those that they name. Not
   * what is made in `e` itself. undefined: one is not known.
   */
  sourcesOf(e: ts.Expression, out = new Set<ts.Expression>()): ReadonlySet<ts.Expression> | undefined {
    const { a } = this;
    let x = skipOuter(e);
    for (;;) {
      const callee = ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
      if (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
      else if (callee && ts.isPropertyAccessExpression(callee) && !a.ctxPath(callee) && !a.functionOf(callee)) x = skipOuter(callee.expression);
      else break;
    }
    if (ts.isCallExpression(x)) return out;
    if (ts.isConditionalExpression(x)) return this.sourcesOf(x.whenTrue, out) && this.sourcesOf(x.whenFalse, out);
    const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
    const values = d && ts.isVariableDeclaration(d) ? a.assignedValues(d) : this.argsOf(x);
    if (!values?.length) return undefined;
    for (const v of values) {
      if (out.has(v)) continue;
      out.add(v);
      if (!this.sourcesOf(v, out)) return undefined;
    }
    return out;
  }
  /** The same of what `q.take(n)`, or `for await (const row of q)`, reads, where that is a query; undefined: it is none. */
  readBy(n: ts.CallExpression | ts.ForOfStatement): ReadonlySet<ts.Expression> | "unknown" | undefined {
    const callee = skipOuter(n.expression);
    const q = ts.isForOfStatement(n) ? n.expression : ts.isPropertyAccessExpression(callee) && QUERY_TERMINALS.has(callee.name.text) ? callee.expression : undefined;
    return q && (this.argsOf(q) || this.isOfQuery(q)) ? (this.sourcesOf(q) ?? "unknown") : undefined;
  }
  /** The `Promise<T>` of each member in the type of such a parameter, which is `T` now. */
  promisesOf(p: ts.ParameterDeclaration): ts.TypeNode[] {
    return this.args.has(p) ? [...(membersOf(p.type)?.values() ?? [])].map((f) => f.type!) : [];
  }
  /** `AsyncIterable<T>`, the type of one that is gone over, and its `T`: Ember's queries are read with `collect()`. */
  iterableOf(p: ts.ParameterDeclaration): { type: ts.TypeNode; item: ts.TypeNode } | undefined {
    const item = this.args.has(p) ? itemOf(this.a, p.type) : undefined;
    return item && { type: p.type!, item };
  }
}
