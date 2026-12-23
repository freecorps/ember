// Functions of the app that take a function builder and give one back (`ember migrate convex`):
//
//   export function counted<B>(builder: B): B {
//     const build = builder as unknown as (definition: unknown) => unknown;
//     return ((definition: Definition) => build({ ...definition, handler: timed(definition.handler) })) as unknown as B;
//   }
//   const query = counted(baseQuery);
//
// What such a call returns is a builder of the kind of the one it was given: its handlers run where that one runs them.
// That holds only when nothing else gets them, so all of it is proven:
//
// - the builder's parameter is only called, with one definition, by that name or a `const` that is it;
// - every `return` is one function of one parameter, the definition, and every `return` of that one is such a call;
// - the definition's function (itself, or its `handler`) ends only in such a call, or is called by a function that does.
//
// The codemod does not convert what the wrapper does to a handler: such a builder refuses every call, as a `customQuery`
// that did not convert (rewrite.ts). One made from an action's builder is left as it is: its handlers stay asynchronous.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, type Analysis, type FnNode, paramsOf } from "./analyze.ts";
import type { BuilderKind } from "./apis.ts";
import { enclosing, Records, usesArguments } from "./records.ts";
import type { References } from "./references.ts";

export class Wrapped {
  private readonly a: Analysis;
  private readonly references: References;
  private readonly records: Records;
  /** By function and parameter: the calls of the builder it is given, or none when it is no wrapper. */
  private readonly proven = new Map<ts.ParameterDeclaration, ReadonlySet<ts.CallExpression> | undefined>();
  private readonly bases = new Map<ts.CallExpression, { fn: FnNode; param: ts.ParameterDeclaration; base: ts.Expression } | undefined>();

  private readonly giving = new Map<FnNode, boolean>();

  constructor(a: Analysis, references: References) {
    this.a = a;
    this.references = references;
    this.records = new Records(a, references, () => false);
  }

  /** The builder that `call` gives back wrapped, and the function of the app that does it. `kindOf`: that of an argument. */
  baseOf(call: ts.CallExpression, kindOf: (e: ts.Expression) => BuilderKind | undefined): { fn: FnNode; base: ts.Expression } | undefined {
    if (this.bases.has(call)) return this.bases.get(call);
    this.bases.set(call, undefined);
    if (!this.a.files.has(call.getSourceFile().fileName) || call.arguments.some(ts.isSpreadElement)) return undefined;
    // (Asked of every call: first what the function called returns, which most answer at once.)
    const callee = this.a.functionOf(call.expression);
    if (!callee || !this.givesFunctions(callee)) return undefined;
    const given = call.arguments.filter((x) => kindOf(x));
    const [fn, ...others] = given.length === 1 ? (this.records.calledAt(call.expression) ?? []) : [];
    const param = fn && paramsOf(fn)[call.arguments.indexOf(given[0]!)];
    if (!fn || others.length || !param || !this.prove(fn, param)) return undefined;
    const out = { fn, param, base: given[0]! };
    this.bases.set(call, out);
    return out;
  }
  /** The builders that `callee`, a parameter of a wrapper or a `const` that is it, may be: undefined when one is not known. */
  given(callee: ts.Expression): ts.Expression[] | undefined {
    const at = outerOf(callee).parent;
    const [param] = [...this.proven].find(([, calls]) => calls?.has(at as ts.CallExpression)) ?? [];
    if (!param) return undefined;
    const ends = this.records.ends(param.parent as FnNode);
    const bases = ends.map((e) => (e.call && ts.isCallExpression(e.at.parent) ? this.bases.get(e.at.parent) : undefined));
    return bases.every((b) => b?.param === param) ? bases.map((b) => b!.base) : undefined;
  }

  /** Every call of a wrapper that gives a builder back. */
  callsTo(fn: FnNode, kindOf: (e: ts.Expression) => BuilderKind | undefined): ts.CallExpression[] {
    return this.records.ends(fn).flatMap((e) => (ts.isCallExpression(e.at.parent) && this.baseOf(e.at.parent, kindOf) ? [e.at.parent] : []));
  }

  private givesFunctions(fn: FnNode): boolean {
    let gives = this.giving.get(fn);
    if (gives === undefined) this.giving.set(fn, (gives = fn.parameters.length > 0 && this.a.returnsOf(fn).some((r) => r && (isFnNode(skipOuter(r)) || ts.isIdentifier(skipOuter(r))))));
    return gives;
  }
  private prove(fn: FnNode, param: ts.ParameterDeclaration): ReadonlySet<ts.CallExpression> | undefined {
    if (this.proven.has(param)) return this.proven.get(param);
    this.proven.set(param, undefined);
    const calls = isPlainFn(fn) && !param.dotDotDotToken && !param.initializer ? this.callsOf(param) : undefined;
    if (!calls?.size || !this.a.returnsOf(fn).length) return undefined;
    // (What the builder does with a definition is its own; everything else is followed.)
    const records = new Records(this.a, this.references, (call, i, path) => calls.has(call) && i === 0 && (!path.length || (path.length === 1 && path[0] === "handler")));
    for (const r of this.a.returnsOf(fn)) {
      const [given, ...others] = (r && records.calledAt(r)) ?? [];
      const definition = given && paramsOf(given)[0];
      if (!given || others.length || !isPlainFn(given) || given.parameters.length !== 1 || definition!.dotDotDotToken || definition!.initializer) return undefined;
      const answers = this.a.returnsOf(given);
      if (!answers.length || !answers.every((x) => x && isMade(x, calls))) return undefined;
      const seen = new Set<FnNode>();
      const isRun = (at: ts.Node): boolean => {
        const by = enclosing(at);
        if (!by || by === given || by === fn) return false;
        if (seen.has(by)) return true;
        seen.add(by);
        return records.ends(by).every((e) => e.call && isRun(e.at));
      };
      if (![[], ["handler"]].every((path) => records.endsOf(definition!, path).every((e) => e.call && isRun(e.at)))) return undefined;
    }
    this.proven.set(param, calls);
    return calls;
  }
  /** Every use of the builder's parameter, when each is a call with one definition. */
  private callsOf(param: ts.ParameterDeclaration): Set<ts.CallExpression> | undefined {
    const out = new Set<ts.CallExpression>();
    const follow = (d: ts.ParameterDeclaration | ts.VariableDeclaration): boolean =>
      ts.isIdentifier(d.name) &&
      this.references.of(d).every((r) => {
        const x = outerOf(r);
        const p = x.parent;
        if (ts.isVariableDeclaration(p)) return p.initializer === x && ts.isVariableDeclarationList(p.parent) && !!(p.parent.flags & ts.NodeFlags.Const) && follow(p);
        if (!ts.isCallExpression(p) || p.expression !== x || p.arguments.length !== 1 || ts.isSpreadElement(p.arguments[0]!)) return false;
        return !!out.add(p);
      });
    return follow(param) ? out : undefined;
  }
}

const isMade = (e: ts.Expression, calls: ReadonlySet<ts.Node>): boolean => {
  const x = skipOuter(e);
  return ts.isConditionalExpression(x) ? isMade(x.whenTrue, calls) && isMade(x.whenFalse, calls) : calls.has(x);
};
/** One that answers what it returns, and says what it is given. */
const isPlainFn = (f: FnNode): boolean => !f.asteriskToken && !ts.getModifiers(f)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) && !usesArguments(f) && isFnNode(f);
