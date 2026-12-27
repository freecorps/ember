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
// they say, but not where one is cast to, nor `any`; and all calls are to be seen. A `Map` that a function makes for itself, and that
// never leaves it, is none of these.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, outerOf, paramsOf, skipOuter, usesArguments } from "./analyze.ts";
import { fnOf } from "./held.ts";

const lib = (a: Analysis, s: ts.Symbol | undefined): boolean => !!s?.declarations?.length && s.declarations.every((d) => a.program.isSourceFileDefaultLibrary(d.getSourceFile()));

/** What a `Map` does that gives nobody the map itself, as `set` does, and `forEach`, to its callback. */
const KEEPS_IT = new Set(["get", "has", "delete", "clear", "keys", "values", "entries"]);
/** What a Promise has: a type that asks for one of these alone may be one. */
const OF_A_PROMISE = new Set(["then", "catch", "finally", "constructor", "toString", "toLocaleString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable"]);
const partsOf = (t: ts.Type): readonly ts.Type[] => (t.isUnion() ? t.types : [t]);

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
    const thenOf = (t: ts.Type) => checker.getPropertyOfType(checker.getApparentType(t), "then");
    // (`Map<K, Promise<V>>` says so: no map of values is given as one. `V | Promise<V>` does not, nor `{ then?: … }`.)
    const saysSo = (t: ts.Type): boolean => partsOf(t).every((p) => { const then = thenOf(p); return !!then && !(then.flags & ts.SymbolFlags.Optional); });
    return this.puts().every(({ of, value }) => {
      if (saysSo(of)) return true;
      if (value && partsOf(checker.getTypeAtLocation(skipOuter(value))).some(thenOf)) return false;
      return (value ? this.isValue(value) : false) || !!(of.flags & ts.TypeFlags.Any && value) || !(mayBePromise(this.a, of) || names.has(this.nameOf(of)));
    });
  }
  /** `mayBePromise`, but for a `T extends { _id: string }`: what has to have a member that no Promise has is none. */
  private mayBe(t: ts.Type): boolean {
    const { checker } = this.a;
    const asks = (c: ts.Type): boolean => !mayBePromise(this.a, c) && checker.getPropertiesOfType(c).some((m) => !(m.flags & ts.SymbolFlags.Optional) && !m.name.startsWith("__@") && !OF_A_PROMISE.has(m.name));
    const isNone = (p: ts.Type): boolean => {
      if (checker.getPropertyOfType(checker.getApparentType(p), "then")) return false;
      return (p.isIntersection() ? p.types : [p]).some((q) => {
        const c = q.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(q) : undefined;
        return !!c && partsOf(c).every(asks);
      });
    };
    return partsOf(t).some((p) => mayBePromise(this.a, p) && !isNone(p));
  }
  private nameOf(t: ts.Type): string {
    return this.a.checker.typeToString(t, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType);
  }
  private isValue(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    return ts.isAwaitExpression(x) || (!!init && ts.isAwaitExpression(skipOuter(init))) || !this.mayBe(this.a.checker.getTypeAtLocation(x));
  }
  private all: Array<{ of: ts.Type; value: ts.Expression | undefined }> | undefined;
  /**
   * Each `map.set(key, value)` of the app, and each `new Map(entries)`: without its value where that is not a list of pairs. Not
   * those of a `Map` that stays where it is made.
   */
  private puts(): Array<{ of: ts.Type; value: ts.Expression | undefined }> {
    if (this.all) return this.all;
    const all: Array<{ of: ts.Type; value: ts.Expression | undefined }> = (this.all = []);
    const { checker } = this.a;
    const visit = (n: ts.Node): void => {
      ts.forEachChild(n, visit);
      if (ts.isNewExpression(n) && n.arguments?.length) {
        const of = this.valueOf(checker.getTypeAtLocation(n));
        const p = outerOf(n).parent;
        if (of && !(ts.isVariableDeclaration(p) && this.staysIn(p)) && !this.isPairs(n.arguments[0]!)) all.push({ of, value: undefined });
      }
      if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && (ts.isPropertyAccessExpression(n) ? n.name.text : ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined) === "set") {
        const on = checker.getTypeAtLocation(n.expression);
        const of = on.flags & ts.TypeFlags.Any ? on : this.valueOf(checker.getNonNullableType(on));
        const call = outerOf(n).parent;
        const x = skipOuter(n.expression);
        const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
        if (of && !(d && ts.isVariableDeclaration(d) && this.staysIn(d))) all.push({ of, value: ts.isCallExpression(call) && skipOuter(call.expression) === n && !call.arguments.slice(0, 2).some(ts.isSpreadElement) ? call.arguments[1] : undefined });
      }
    };
    for (const sf of this.a.program.getSourceFiles()) if (this.a.files.has(sf.fileName)) visit(sf);
    return all;
  }
  /**
   * Whether `d` is `const byId = new Map()` in a function, of which only the methods are called, and that is gone over: nothing else
   * ever has that map, whatever is in it, nor does a callback that calls them. (`set` gives the map: its result is not used.)
   */
  private staysIn(d: ts.VariableDeclaration): boolean {
    const made = d.initializer && skipOuter(d.initializer);
    if (!fnOf(d) || !ts.isIdentifier(d.name) || !(d.parent.flags & ts.NodeFlags.Const) || !made || !ts.isNewExpression(made) || !ts.isIdentifier(made.expression) || !lib(this.a, this.a.checker.getSymbolAtLocation(made.expression)) || !this.valueOf(this.a.checker.getTypeAtLocation(made))) return false;
    return this.a.references.of(d).every((r) => {
      const at = outerOf(r);
      const p = at.parent;
      if (ts.isSpreadElement(p)) return ts.isArrayLiteralExpression(p.parent);
      if (ts.isForOfStatement(p)) return p.expression === at;
      if (!ts.isPropertyAccessExpression(p) || p.expression !== at) return false;
      if (p.name.text === "size") return true;
      const call = p.parent;
      return ts.isCallExpression(call) && call.expression === p && (KEEPS_IT.has(p.name.text) || (p.name.text === "set" && ts.isExpressionStatement(call.parent)));
    });
  }
  private isPairs(e: ts.Expression): boolean {
    const { checker } = this.a;
    const item = checker.getIndexTypeOfType(checker.getTypeAtLocation(skipOuter(e)), ts.IndexKind.Number);
    if (!item) return !!this.valueOf(checker.getTypeAtLocation(skipOuter(e))); // (`new Map(other)`, filled where that was)
    const pair = checker.isTupleType(item) ? checker.getTypeArguments(item as ts.TypeReference)[1] : undefined;
    return !!pair && !this.mayBe(pair);
  }
}

/** A type that holds a Promise, or that may without saying so: `any`, `T`, `{}`. */
export function mayBePromise(a: Analysis, t: ts.Type): boolean {
  // (`T & {}`: a `T` that is not null.)
  return (t.isUnion() ? t.types : [t]).some((p) => (p.isIntersection() ? p.types : [p]).some((q) => q.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) || !!a.checker.getPropertyOfType(a.checker.getApparentType(p), "then") || a.checker.typeToString(p) === "{}");
}
