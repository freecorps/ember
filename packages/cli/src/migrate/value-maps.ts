// Whether what a generic helper has from the `Map` it is given is a value, never a Promise (`ember migrate convex`, #245):
//
//   async function memoize<K, V>(cache: Map<K, V>, key: K, read: () => Promise<V>) {
//     const hit = cache.get(key);
//     if (hit !== undefined || cache.has(key)) return hit as V;
//     …
//   }
//
// `V` says nothing there: a `Map<K, Promise<Loan>>` may be given too, and then `hit !== undefined` asks whether a load has started.
// So each call is asked which `Map` it gives, and each place that fills one of these what it puts there. Types are taken for what
// they say, but not where one is cast to, nor `any`; and all calls are to be seen.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, outerOf, paramsOf, skipOuter, usesArguments } from "./analyze.ts";

const lib = (a: Analysis, s: ts.Symbol | undefined): boolean => !!s?.declarations?.length && s.declarations.every((d) => a.program.isSourceFileDefaultLibrary(d.getSourceFile()));

export class ValueMaps {
  private readonly a: Analysis;
  private readonly known = new Map<ts.ParameterDeclaration, boolean>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** Whether `hit` is a `const` with what `cache.get(key)` gives, of a parameter `cache` that only ever has values. */
  isOf(hit: ts.Expression): boolean {
    const init = ts.isIdentifier(hit) ? this.a.constInit(hit) : undefined;
    const call = init && skipOuter(init);
    if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== "get" || !lib(this.a, this.a.checker.getSymbolAtLocation(call.expression.name))) return false;
    const d = this.parameterOf(call.expression.expression);
    return !!d && this.isKnown(d);
  }
  private parameterOf(e: ts.Expression): ts.ParameterDeclaration | undefined {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return d && ts.isParameter(d) && isFnNode(d.parent) && ts.isIdentifier(d.name) && !d.initializer && !d.dotDotDotToken && !this.a.reassigned(d) && !usesArguments(d.parent) ? d : undefined;
  }
  private isKnown(d: ts.ParameterDeclaration): boolean {
    let is = this.known.get(d);
    if (is === undefined) {
      const given = new Set<ts.Type>();
      is = this.given(d, given, new Set()) && given.size > 0 && this.isFilledWithValues(given);
      this.known.set(d, is);
    }
    return is;
  }
  /** What the maps that every call gives as `d` hold, by their types; false: one is not seen, or may hold a Promise. */
  private given(d: ts.ParameterDeclaration, out: Set<ts.Type>, seen: Set<ts.Node>): boolean {
    if (seen.has(d)) return true;
    seen.add(d);
    const f = d.parent as FnNode;
    const i = paramsOf(f).indexOf(d);
    const calls = this.a.callers.unseen(f) ? null : this.a.callsOf(f);
    return !!calls?.length && calls.every((c) => {
      const arg = c.arguments[i];
      if (!arg || c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return false;
      const v = this.valueOf(this.a.checker.getTypeAtLocation(skipOuter(arg)));
      if (!v) return false;
      // (Another helper that hands on what it is given.)
      const from = v.flags & ts.TypeFlags.TypeParameter ? this.parameterOf(arg) : undefined;
      if (from) return this.given(from, out, seen);
      if (mayBePromise(this.a, v)) return false;
      out.add(v);
      return true;
    });
  }
  /** The `V` of a `Map<K, V>` of the language. */
  private valueOf(t: ts.Type): ts.Type | undefined {
    if (t.symbol?.name !== "Map" || !lib(this.a, t.symbol)) return undefined;
    return this.a.checker.getTypeArguments(t as ts.TypeReference)[1];
  }
  /**
   * Whether nothing in the app puts a Promise in a map of such a type, or in one that does not say what it has: a cast, `any`,
   * or, in a generic helper, what is not waited for there.
   */
  private isFilledWithValues(given: ReadonlySet<ts.Type>): boolean {
    const names = new Set([...given].map((t) => this.nameOf(t)));
    const { checker } = this.a;
    const isPromise = (t: ts.Type): boolean => (t.isUnion() ? t.types : [t]).some((p) => !!checker.getPropertyOfType(checker.getApparentType(p), "then"));
    return this.puts().every(({ of, value }) => {
      if (isPromise(of)) return true; // (`Map<K, Promise<V>>` says so)
      if (value && isPromise(checker.getTypeAtLocation(skipOuter(value)))) return false;
      return (value ? this.isValue(value) : false) || !!(of.flags & ts.TypeFlags.Any && value) || !(mayBePromise(this.a, of) || names.has(this.nameOf(of)));
    });
  }
  private nameOf(t: ts.Type): string {
    return this.a.checker.typeToString(t, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType);
  }
  private isValue(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    return ts.isAwaitExpression(x) || (!!init && ts.isAwaitExpression(skipOuter(init))) || !mayBePromise(this.a, this.a.checker.getTypeAtLocation(x));
  }
  private all: Array<{ of: ts.Type; value: ts.Expression | undefined }> | undefined;
  /** Each `map.set(key, value)` of the app, and each `new Map(entries)`: without its value where that is not a list of pairs. */
  private puts(): Array<{ of: ts.Type; value: ts.Expression | undefined }> {
    if (this.all) return this.all;
    const all: Array<{ of: ts.Type; value: ts.Expression | undefined }> = (this.all = []);
    const { checker } = this.a;
    const visit = (n: ts.Node): void => {
      ts.forEachChild(n, visit);
      if (ts.isNewExpression(n) && n.arguments?.length) {
        const of = this.valueOf(checker.getTypeAtLocation(n));
        if (of && !this.isPairs(n.arguments[0]!)) all.push({ of, value: undefined });
      }
      if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && (ts.isPropertyAccessExpression(n) ? n.name.text : ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined) === "set") {
        const on = checker.getTypeAtLocation(n.expression);
        const of = on.flags & ts.TypeFlags.Any ? on : this.valueOf(checker.getNonNullableType(on));
        const call = outerOf(n).parent;
        if (of) all.push({ of, value: ts.isCallExpression(call) && skipOuter(call.expression) === n && !call.arguments.slice(0, 2).some(ts.isSpreadElement) ? call.arguments[1] : undefined });
      }
    };
    for (const sf of this.a.program.getSourceFiles()) if (this.a.files.has(sf.fileName)) visit(sf);
    return all;
  }
  private isPairs(e: ts.Expression): boolean {
    const { checker } = this.a;
    const item = checker.getIndexTypeOfType(checker.getTypeAtLocation(skipOuter(e)), ts.IndexKind.Number);
    if (!item) return !!this.valueOf(checker.getTypeAtLocation(skipOuter(e))); // (`new Map(other)`, filled where that was)
    const pair = checker.isTupleType(item) ? checker.getTypeArguments(item as ts.TypeReference)[1] : undefined;
    return !!pair && !mayBePromise(this.a, pair);
  }
}

/** A type that holds a Promise, or that may without saying so: `any`, `T`, `{}`. */
export function mayBePromise(a: Analysis, t: ts.Type): boolean {
  // (`T & {}`: a `T` that is not null.)
  return (t.isUnion() ? t.types : [t]).some((p) => (p.isIntersection() ? p.types : [p]).some((q) => q.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) || !!a.checker.getPropertyOfType(a.checker.getApparentType(p), "then") || a.checker.typeToString(p) === "{}");
}
