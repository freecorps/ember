// Where the value of an `async function*` is read (`ember migrate convex`, #238):
//
//   const rows = open(ctx, cache);
//   return await firstOf(ctx, rows, 5);   // async function firstOf(ctx, rows: AsyncIterable<Doc<"loans">>, n) { for await (const row of rows) … }
//
// Calling one runs nothing: each of its steps runs where it is read, so an error of a step comes out of that `for await`. It is
// followed from the call to the one place that reads it: a `for await` or a `yield*`, there, through a `const` or a parameter
// that nothing else uses and whose type is one of an async iterable. All else that may be done with it (`next()`, a member that
// keeps it, two loops, a closure that may run when another one reads it, a function that gives it back) is not followed.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, outerOf, paramsOf, skipOuter, usesArguments } from "./analyze.ts";
import { fnOf } from "./held.ts";

/** A loop that reads what a call gives; `by`: for each function it was handed to on the way there, the call that did. */
export interface Reader {
  readonly at: ts.Expression;
  readonly by: ReadonlyMap<FnNode, ts.CallExpression>;
}
type Named = (ts.ParameterDeclaration | ts.VariableDeclaration) & { name: ts.Identifier };

export class Generators {
  private readonly a: Analysis;
  constructor(a: Analysis) {
    this.a = a;
  }

  /** Whether `e` calls an `async function*` of the app. */
  isCall(e: ts.Expression): e is ts.CallExpression {
    const f = ts.isCallExpression(e) ? this.a.functionOf(e.expression) : undefined;
    return !!f && isAsync(f) && !!(f as ts.FunctionDeclaration).asteriskToken;
  }

  /** The place that reads what the call gives; undefined when it goes where it is not followed. */
  readerOf(call: ts.CallExpression): Reader | undefined {
    if (!this.read.has(call)) this.read.set(call, this.follow(call, new Map(), 0));
    return this.read.get(call);
  }
  private readonly read = new Map<ts.CallExpression, Reader | undefined>();
  private follow(e: ts.Expression, by: ReadonlyMap<FnNode, ts.CallExpression>, depth: number): Reader | undefined {
    if (depth > 8) return undefined;
    const x = outerOf(e) as ts.Expression;
    const p = x.parent;
    if (isLoop(p) && p.expression === x) return { at: e, by };
    if (ts.isVariableDeclaration(p) && p.initializer === x) {
      const use = this.onlyUse(p);
      return use && this.follow(use, by, depth + 1);
    }
    if (!ts.isCallExpression(p) || p.expression === x) return undefined;
    const f = this.a.functionOf(p.expression);
    const at = p.arguments.indexOf(x);
    const d = f && !by.has(f) && !p.arguments.slice(0, at).some(ts.isSpreadElement) ? paramsOf(f)[at] : undefined;
    const use = d && this.onlyUse(d);
    return use && this.follow(use, new Map([...by, [f!, p]]), depth + 1);
  }

  /** The calls that give what the loop over `e` reads, each of them; `isAll`: nothing else does. */
  given(e: ts.Expression, depth = 0): { calls: readonly ts.CallExpression[]; isAll: boolean } {
    const none = { calls: [], isAll: false };
    const x = skipOuter(e);
    if (this.isCall(x)) return { calls: [x], isAll: true };
    const d = ts.isIdentifier(x) && depth < 8 ? this.a.declOf(x) : undefined;
    if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d)) || this.onlyUse(d) !== x) return none;
    if (ts.isVariableDeclaration(d)) return d.initializer ? this.given(d.initializer, depth + 1) : none;
    const f = d.parent as FnNode;
    const at = paramsOf(f).indexOf(d);
    const calls = this.callsOf(f);
    if (!calls?.length) return none;
    const all = calls.map((c) => (c.arguments[at] && !c.arguments.slice(0, at + 1).some(ts.isSpreadElement) ? this.given(c.arguments[at]!, depth + 1) : none));
    return { calls: [...new Set(all.flatMap((g) => g.calls))], isAll: all.every((g) => g.isAll) };
  }

  /** The `rows` of the loop, for the parameter `rows`. */
  useOf(d: ts.ParameterDeclaration): ts.Identifier | undefined {
    return this.onlyUse(d);
  }
  /** The one use of a `const` or a parameter, in the function that it is of. */
  private onlyUse(d: ts.Declaration): ts.Identifier | undefined {
    if (!isNamed(d) || this.a.reassigned(d) || this.a.references.exposed(d)) return undefined;
    const f = ts.isParameter(d) ? d.parent : fnOf(d);
    if (ts.isParameter(d) && (!isFnNode(d.parent) || d.initializer || d.dotDotDotToken || usesArguments(d.parent) || this.a.references.hasKin(d.parent))) return undefined;
    if (!this.isIterable(d)) return undefined;
    const [use, more] = this.a.references.of(d);
    return use && !more && f && fnOf(use) === f ? use : undefined;
  }
  /** Whether its type says that it is gone over by `for await`: not `any`, nor a list that a generator is cast to. */
  private isIterable(d: Named): boolean {
    const { checker } = this.a;
    const t = checker.getApparentType(checker.getTypeAtLocation(d.name));
    return (t.isUnion() ? t.types : [t]).some((p) => p.getProperties().some((q) => String(q.escapedName).startsWith("__@asyncIterator")));
  }
  /** Every call of a function, by any name; undefined when one is not seen. */
  private callsOf(f: FnNode): ts.CallExpression[] | undefined {
    const out: ts.CallExpression[] = [];
    for (const { at, call } of this.a.callers.records.ends(f)) {
      const p = outerOf(at).parent;
      if (!call || !ts.isCallExpression(p) || skipOuter(p.expression) !== skipOuter(at as ts.Expression)) return undefined;
      out.push(p);
    }
    return out;
  }
}
const isNamed = (d: ts.Declaration): d is Named => (ts.isParameter(d) || (ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && ts.isVariableStatement(d.parent.parent))) && ts.isIdentifier(d.name);
/** `for await (const x of e)`, `yield* e`. */
const isLoop = (n: ts.Node): n is ts.ForOfStatement | ts.YieldExpression => (ts.isForOfStatement(n) && !!n.awaitModifier) || (ts.isYieldExpression(n) && !!n.asteriskToken);
