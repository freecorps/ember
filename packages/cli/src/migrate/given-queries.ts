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
// The same for one that goes over it, once: `async function matching<T>(rows: AsyncIterable<T>, …) { for await (const row of rows) … }`.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, paramsOf, skipOuter, usesArguments } from "./analyze.ts";
import { QUERY_TERMINALS } from "./apis.ts";
import { fnOf } from "./held.ts";

type Member = ts.FunctionTypeNode | ts.MethodSignature;
/** Convex's own, by its types: not a stream of convex-helpers, nor an object of the app's that has a `take`. */
const QUERIES = new Set(["Query", "OrderedQuery", "QueryInitializer"]);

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
    if ((!members && !isOver) || usesArguments(f) || a.reassigned(p) || a.references.hasKin(f) || a.isOverloaded(f)) return undefined;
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
    return args?.length && args.every((e): e is ts.Expression => !!e && this.isQuery(e)) ? args : undefined;
  }
  private isQuery(e: ts.Expression): boolean {
    const { a } = this;
    const s = a.checker.getTypeAtLocation(skipOuter(e)).symbol;
    return QUERIES.has(s?.name ?? "") && !s!.declarations?.some((d) => a.inProject(d)) && a.isQueryValue(e);
  }

  /** What every call gives as the parameter that `e` is: a query, each of them. */
  argsOf(e: ts.Expression): readonly ts.Expression[] | undefined {
    const x = skipOuter(e);
    const d = this.args.size && ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return d && ts.isParameter(d) ? this.args.get(d) : undefined;
  }
  /** The same of what `q.take(n)` is called on. */
  argsOfRead(n: ts.CallExpression): readonly ts.Expression[] {
    const callee = skipOuter(n.expression);
    return (ts.isPropertyAccessExpression(callee) && this.argsOf(callee.expression)) || [];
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
