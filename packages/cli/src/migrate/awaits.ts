// The one condition for removing an `await` (#238): what it waits on is proven not to be a Promise after the
// conversion. The rules of analyze.ts decide what a function awaits from what they know of each form; this asks again,
// of each function they made synchronous, and lets through only what is on its list: a call of `ctx`'s own, a function
// that is synchronous and whose returned values are themselves proven, a value whose type cannot be a Promise, and data
// (what comes from the database or the arguments). Anything else (`any`, `unknown`, a type parameter, `{}`, `object`,
// `void`, a function that is not seen, an array that something else writes to) may wait. The function then goes back
// to async, with a manual item: an `await` left out before a Promise makes `if (!(await allowed()))` pass for everyone.
// `syncEdits` removes no other `await` than those that passed here.
import ts from "typescript";
import { type Analysis, type Candidate, type FnNode, forEachDirect, isAsync, isFnNode, isSettle, type Klass, LOGICAL, norm, promiseReturn, promiseStatic, queryBase, skipOuter, writeOf } from "./analyze.ts";

/** What may still be a Promise, and why. */
export type Open = {
  at: ts.Node;
  why: string;
  /** The candidate that stays async, or the root (roots.ts): one for a callee or a type, however many wait on it. */
  via?: Candidate;
  root?: Klass["root"];
  /** Only a type parameter: what the call gives it may tell. */
  generic?: boolean;
};
/** `strict`: the value is awaited, so all it may be has to be proven; else only a Promise counts (a handler's result). */
type Ask = { strict: boolean; seen: Set<ts.Node> };

/** What reaches the database or another function when it is handed on. */
const CTX_MEMBERS = new Set(["db", "auth", "storage", "scheduler", "runQuery", "runMutation", "runAction"]);
/** Array methods that return (some of) the same elements, and those that only read them. */
const SAME = new Set(["filter", "slice", "reverse", "sort", "toReversed", "toSorted", "concat", "splice"]);
const READS = new Set([...SAME, "map", "flatMap", "forEach", "some", "every", "find", "findLast", "findIndex", "findLastIndex", "includes", "indexOf", "lastIndexOf", "join", "entries", "keys", "values", "at", "reduce", "reduceRight", "pop", "shift"]);
/** The types of the platform's own functions. */
const PLATFORM = /[\\/]node_modules[\\/](@types[\\/]node|@cloudflare[\\/]workers-types|undici-types|bun-types)[\\/]/;
const PLAIN = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Never;

export class Awaits {
  private readonly a: Analysis;
  /** The awaits that everything they reach lets go, by the last `check` of their function. */
  readonly removable = new Set<ts.AwaitExpression | ts.ForOfStatement>();
  /** Functions whose returned values are proven, with the functions that are synchronous now. */
  private readonly proven = new Set<FnNode>();
  constructor(a: Analysis) {
    this.a = a;
  }
  /** Before a pass over every function: what was proven rested on functions that may be async by now. */
  reset(): void {
    this.removable.clear();
    this.proven.clear();
  }

  /** The first await, yield or return of `fn` that may still give a Promise; undefined when there is none. */
  check(fn: FnNode): Open | undefined {
    let open: Open | undefined;
    const ask = (at: ts.Node, find: () => Open | undefined) => {
      const o = find();
      if (o && !open) open = { ...o, at };
      return !o;
    };
    const generator = !!(fn as ts.FunctionDeclaration).asteriskToken && isAsync(fn);
    forEachDirect(fn, (n) => {
      if (ts.isAwaitExpression(n)) {
        if (ask(n, () => this.awaited(n.expression))) this.removable.add(n);
      } else if (ts.isForOfStatement(n) && n.awaitModifier) {
        if (ask(n, () => this.iterated(n.expression))) this.removable.add(n);
      } else if (ts.isYieldExpression(n) && n.expression && generator) ask(n, () => (n.asteriskToken ? this.iterated(n.expression!) : this.awaited(n.expression!)));
      else if (ts.isReturnStatement(n) && n.expression) ask(n, () => this.open(n.expression!, { strict: generator, seen: new Set() }));
      else if (ts.isVariableDeclarationList(n) && (n.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing) ask(n, () => ({ at: n, why: "`await using`" }));
    });
    if (fn.body && !ts.isBlock(fn.body)) ask(fn.body, () => this.open(fn.body as ts.Expression, { strict: false, seen: new Set() }));
    return open;
  }
  private awaited(e: ts.Expression): Open | undefined {
    const ask: Ask = { strict: true, seen: new Set() };
    const o = this.open(e, ask);
    // Nothing open in the whole of it: so is each function it went through.
    if (!o) for (const n of ask.seen) if (isFnNode(n)) this.proven.add(n);
    return o;
  }
  /** `for await (... of e)`, `yield* e`: each element is waited on. */
  private iterated(e: ts.Expression): Open | undefined {
    if (this.a.isQueryValue(e)) return undefined;
    const x = skipOuter(e);
    const f = ts.isCallExpression(x) ? this.a.functionOf(x.expression) : undefined;
    if (f && (f as ts.FunctionDeclaration).asteriskToken && isAsync(f)) return this.ofFunction(f, x, { strict: false, seen: new Set() });
    return this.elements(e, { strict: true, seen: new Set() });
  }

  /** What of a value may still be a Promise. */
  private open(e: ts.Expression, ask: Ask): Open | undefined {
    const x = skipOuter(e);
    if (ask.seen.has(x)) return undefined;
    ask.seen.add(x);
    const to = (y: ts.Expression) => this.open(y, ask);
    if (ts.isAwaitExpression(x)) return undefined; // (asked at that await)
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) ?? to(x.whenFalse);
    if (ts.isBinaryExpression(x)) {
      const op = x.operatorToken.kind;
      if (LOGICAL.has(op)) return to(x.left) ?? to(x.right);
      if (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.CommaToken) return to(x.right);
    }
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      const values = d && ts.isVariableDeclaration(d) ? this.a.assignedValues(d) : null;
      if (values?.length) {
        for (const v of values) {
          const o = to(v);
          if (o) return o;
        }
        return undefined;
      }
    }
    if (ts.isCallExpression(x)) return this.ofCall(x, ask);
    // An object or an array written here is one, also with a value of no known type spread in it.
    if (ts.isArrayLiteralExpression(x) || (ts.isObjectLiteralExpression(x) && !x.properties.some((p) => p.name && (ts.isComputedPropertyName(p.name) || (p.name as ts.Identifier).text === "then")))) return undefined;
    return this.ofType(x, ask);
  }

  private ofCall(x: ts.CallExpression, ask: Ask): Open | undefined {
    const a = this.a;
    if (a.isSyncCtxCall(x)) return undefined;
    if (a.subtleMethod(x)) return a.cryptoPlan(x) ? undefined : { at: x, why: `\`${norm(x, 60)}\` (WebCrypto)`, root: { kind: "promise-method", at: x.expression } };
    const waits: Ask = ask.strict ? ask : { strict: true, seen: new Set() };
    const ps = promiseStatic(x);
    const arg = x.arguments[0];
    if (ps === "all") return arg && this.elements(arg, waits);
    if (ps === "resolve" || ps === "reject") return ps === "resolve" && arg ? this.open(arg, waits) : undefined;
    if (ps) return { at: x, why: `\`Promise.${ps}\``, root: { kind: "promise-method", at: x.expression } };
    if (isSettle(x)) return this.open((skipOuter(x.expression) as ts.PropertyAccessExpression).expression, waits) ?? this.given(x.arguments[0], ask);
    const { base, segs } = queryBase(x);
    if (segs.length && a.isQueryValue(base)) return ts.isCallExpression(base) && !a.isOpenQuery(base) ? this.open(base, ask) : undefined;
    return this.runs(x, ask);
  }

  /** The elements of what is given to `Promise.all`, a `for await` or a `yield*`: each is waited on. */
  private elements(e: ts.Expression, ask: Ask): Open | undefined {
    const x = skipOuter(e);
    const to = (y: ts.Expression) => this.elements(y, ask);
    const each = (list: readonly ts.Expression[]) => {
      for (const el of list) {
        const o = ts.isSpreadElement(el) ? to(el.expression) : this.open(el, ask);
        if (o) return o;
      }
      return undefined;
    };
    if (ts.isArrayLiteralExpression(x)) return each(x.elements.filter((el) => !ts.isOmittedExpression(el)));
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) ?? to(x.whenFalse);
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return to(x.left) ?? to(x.right);
    if (ts.isIdentifier(x)) {
      const init = this.a.constInit(x);
      const added = init && this.added(x);
      if (added) return ask.seen.has(init) ? undefined : (ask.seen.add(init), to(init) ?? each(added));
    }
    if (ts.isCallExpression(x)) {
      const callee = skipOuter(x.expression);
      if (ts.isPropertyAccessExpression(callee) && this.isArray(callee.expression)) {
        const name = callee.name.text;
        if (name === "map") return this.given(x.arguments[0], ask);
        if (name === "flatMap") {
          const f = x.arguments[0] && this.a.callbackOf(x.arguments[0]);
          if (f && !isAsync(f)) {
            for (const r of this.a.returnsOf(f)) {
              const o = r && to(r);
              if (o) return o;
            }
            return undefined;
          }
        } else if (SAME.has(name)) return to(callee.expression) ?? (name === "concat" ? this.concat(x.arguments, ask) : undefined);
      } else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Array" && callee.name.text === "from" && x.arguments[0])
        return x.arguments[1] ? this.given(x.arguments[1], ask) : to(x.arguments[0]);
    }
    const t = this.elementType(this.a.checker.getTypeAtLocation(x));
    const is = t ? this.kindOf(t) : "open";
    if (is === "plain" || (is === "open" && this.isData(x))) return undefined;
    return { at: x, why: `\`${norm(x, 60)}\`, an array whose elements are not seen`, root: { kind: "promise-all", at: x } };
  }
  private concat(args: readonly ts.Expression[], ask: Ask): Open | undefined {
    for (const y of args) {
      const o = this.isArray(y) ? this.elements(y, ask) : this.open(y, ask);
      if (o) return o;
    }
    return undefined;
  }
  /** What is put in the array a `const` holds, by every use of it; undefined when one use is not known to only read it. */
  private added(id: ts.Identifier): ts.Expression[] | undefined {
    const d = this.a.declOf(id) as ts.VariableDeclaration;
    const refs = this.a.refsOfConst(d);
    if (!refs) return undefined;
    const out: ts.Expression[] = [];
    for (const r of refs) {
      let n: ts.Expression = r;
      while (ts.isParenthesizedExpression(n.parent) || ts.isNonNullExpression(n.parent)) n = n.parent;
      const p = n.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === n) {
        const call = ts.isCallExpression(p.parent) && p.parent.expression === p ? p.parent : undefined;
        if (p.name.text === "length" && writeOf(p) === undefined) continue;
        if (call && (p.name.text === "push" || p.name.text === "unshift")) {
          out.push(...call.arguments);
          continue;
        }
        // (A callback with a third parameter has the array itself.)
        const f = call?.arguments[0] && this.a.callbackOf(call.arguments[0]);
        if (call && READS.has(p.name.text) && !(p.name.text === "splice" && call.arguments.length > 2) && !(f && f.parameters.length > (p.name.text.startsWith("reduce") ? 3 : 2)) && !(p.name.text === "sort" || p.name.text === "reverse" ? !ts.isExpressionStatement(call.parent) && !this.whole(call) : false)) continue;
        return undefined;
      }
      if (ts.isElementAccessExpression(p) && p.expression === n) {
        const w = writeOf(p);
        if (w === "other") return undefined;
        if (w) out.push(w);
        continue;
      }
      if (this.whole(n) || (ts.isForOfStatement(p) && p.expression === n) || ts.isSpreadElement(p)) continue;
      return undefined;
    }
    return out;
  }
  /** `Promise.all(x)`: it only reads the array. */
  private whole(n: ts.Expression): boolean {
    return ts.isCallExpression(n.parent) && promiseStatic(n.parent) !== undefined && n.parent.arguments[0] === n;
  }

  /** A function given to `.then` or `.map`. */
  private given(e: ts.Expression | undefined, ask: Ask): Open | undefined {
    if (!e) return undefined;
    const f = this.a.callbackOf(e);
    return f ? this.ofFunction(f, e, ask) : { at: e, why: `\`${norm(e, 40)}\`, a function that is not seen`, root: { kind: "unknown-type", at: e } };
  }

  /** Every function a call may run: what its type declares, and what else its name may stand for. */
  private runs(x: ts.CallExpression, ask: Ask): Open | undefined {
    const a = this.a;
    const callee = skipOuter(x.expression);
    const t = a.checker.getTypeAtLocation(callee);
    const signatures = (t.isUnion() ? t.types : [t]).flatMap((p) => a.checker.getSignaturesOfType(a.checker.getApparentType(p), ts.SignatureKind.Call));
    const certain = a.functionOf(callee);
    if (certain) return this.ofFunction(certain, x, ask) ?? (signatures.length > 1 && !isFnNode(callee) ? this.ofSignatures(x, signatures, ask) : undefined);
    const several = a.mayRun(callee);
    for (const n of several) {
      const f = isFnNode(n) ? n : a.fnOfDecl(n as ts.Declaration);
      const o = f ? this.ofFunction(f, x, ask) : { at: x, why: `\`${norm(x, 60)}\`, which may run another function than the one declared (${a.where(n)})`, root: { kind: "unknown-type" as const, at: x } };
      if (o) return o;
    }
    if (signatures.length) return this.ofSignatures(x, signatures, ask);
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "console" && !a.declOf(callee.expression)) return undefined;
    // Nothing is known of what it runs: when nobody waits on it, a value, unless it is given the ctx (`return list(ctx, ...)`
    // of a package).
    const ctx = (y: ts.Expression) => {
      const path = a.ctxPath(y);
      return !!path && (path.length === 1 || (path.length === 2 && CTX_MEMBERS.has(path[1]!)));
    };
    return this.ofType(x, ask.strict || !x.arguments.some(ctx) ? ask : { strict: true, seen: new Set() });
  }
  private ofSignatures(x: ts.CallExpression, signatures: readonly ts.Signature[], ask: Ask): Open | undefined {
    for (const s of signatures) {
      const d = s.declaration;
      const f = this.a.fnOfDecl(d as ts.Declaration | undefined) ?? (d && isFnNode(d) && d.body && this.a.inProject(d) ? d : undefined);
      if (f) {
        const o = this.ofFunction(f, x, ask);
        if (o) return o;
        continue;
      }
      // `console.log(...)`, `xs.forEach(...)`: a `void` of the language's or the platform's own library is one.
      if (d && (this.a.program.isSourceFileDefaultLibrary(d.getSourceFile()) || PLATFORM.test(d.getSourceFile().fileName)) && !ts.isJSDocSignature(d) && d.type?.kind === ts.SyntaxKind.VoidKeyword) continue;
      const o = this.typed(x, signatures.length === 1 ? this.a.checker.getTypeAtLocation(x) : s.getReturnType(), ask);
      if (o) return o;
    }
    return undefined;
  }
  private ofFunction(f: FnNode, at: ts.Node, ask: Ask): Open | undefined {
    const a = this.a;
    const name = `\`${a.nameOf(f)}\` (${a.where(f)})`;
    const c = a.candidateOf(f);
    if (c && !a.sync.has(f)) return { at, why: `${name}, which stays async`, via: c };
    if (!c && (isAsync(f) || promiseReturn(f))) return { at, why: `${name}, an async function`, root: { kind: "async-function", at, decl: f } };
    // What it returns: when it is awaited, that has to be proven too. (A generator returns an iterator.)
    if ((c && !ask.strict) || ask.seen.has(f) || this.proven.has(f) || (f as ts.FunctionDeclaration).asteriskToken) return undefined;
    ask.seen.add(f);
    let byCall = false;
    for (const r of a.returnsOf(f)) {
      const o = r && this.open(r, ask);
      if (!o) continue;
      if (o.generic && ts.isCallExpression(at)) {
        const t = a.checker.getTypeAtLocation(at);
        if (this.kindOf((c && a.checker.getAwaitedType(t)) || t) === "plain") {
          byCall = true;
          continue;
        }
      }
      return (ts.isExpression(at) && skipOuter(at) === f) || o.via || o.root?.kind === "async-function" || / which returns /.test(o.why) ? o : { ...o, why: `${name}, which returns ${o.why}` };
    }
    if (byCall) ask.seen.delete(f); // (proven for this call only)
    return undefined;
  }

  // --------------------------------------------------------------------------------------------- types and data

  private ofType(x: ts.Expression, ask: Ask): Open | undefined {
    return this.typed(x, this.a.checker.getTypeAtLocation(x), ask);
  }
  private typed(x: ts.Expression, t: ts.Type, ask: Ask): Open | undefined {
    const is = this.kindOf(t);
    if (is === "promise") return { at: x, why: `\`${norm(x, 60)}\`, a Promise`, root: { kind: "promise-type", at: x } };
    if (is === "plain" || !ask.strict || this.isData(x)) return undefined;
    const of = t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) ? "of no known type" : `of the type \`${norm2(this.a.checker.typeToString(t))}\`, which may be a Promise`;
    return { at: x, why: `\`${norm(x, 60)}\`, ${of}`, root: { kind: "unknown-type", at: x }, generic: !!(t.flags & ts.TypeFlags.TypeParameter) };
  }
  /** Whether a value of this type is a Promise, cannot be one, or may be (`any`, `{}`, `object`, `void`, a type parameter). */
  private kindOf(t: ts.Type, depth = 0): "promise" | "plain" | "open" {
    const c = this.a.checker;
    if (t.flags & PLAIN) return "plain";
    if (t.isUnion()) {
      const kinds = t.types.map((p) => this.kindOf(p, depth));
      return kinds.includes("promise") ? "promise" : kinds.includes("open") ? "open" : "plain";
    }
    if (t.isIntersection() && t.types.some((p) => p.flags & PLAIN)) return "plain"; // (an `Id`)
    if (t.flags & ts.TypeFlags.Instantiable) {
      const b = depth < 4 ? c.getBaseConstraintOfType(t) : undefined;
      return b && b !== t ? this.kindOf(b, depth + 1) : "open";
    }
    if (!(t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return "open";
    if (c.getPropertyOfType(t, "then")) return "promise";
    // `{}` and `Object` hold anything; an object with members of its own is one that has them.
    const own = c.getPropertiesOfType(t).length || c.getSignaturesOfType(t, ts.SignatureKind.Call).length || c.getSignaturesOfType(t, ts.SignatureKind.Construct).length || c.getIndexInfosOfType(t).length;
    return own && t.getSymbol()?.getName() !== "Object" ? "plain" : "open";
  }
  private isArray(e: ts.Expression): boolean {
    const t = this.a.checker.getTypeAtLocation(e);
    if (t.flags & ts.TypeFlags.Any) return this.isData(e);
    return (t.isUnion() ? t.types : [t]).every((p) => this.a.checker.isArrayType(p) || this.a.checker.isTupleType(p) || !!(p.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
  }
  private elementType(t: ts.Type): ts.Type | undefined {
    const c = this.a.checker;
    if (c.isArrayType(t) || c.isTupleType(t)) return c.getIndexTypeOfType(t, ts.IndexKind.Number);
    return ["Set", "ReadonlySet", "Iterable", "IterableIterator", "ArrayIterator", "SetIterator", "MapIterator", "Generator"].includes(t.getSymbol()?.getName() ?? "") ? c.getTypeArguments(t as ts.TypeReference)[0] : undefined;
  }

  /**
   * Whether a value of no known type is data: it provably crossed the database (a row that the real `ctx.db` read, a
   * result of `ctx.runQuery`), the wire (the arguments of a registered function) or `JSON.parse`, where no Promise goes.
   * A field of what a plain helper is given is data only when its type says a document and every caller gives it one:
   * of an `any`, a caller may hand over an object that holds a Promise.
   */
  private isData(e: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const x = skipOuter(e);
    if (seen.has(x)) return true;
    seen.add(x);
    const is = this.comesFromData(x, seen);
    if (!is) seen.delete(x);
    return is;
  }
  private comesFromData(x: ts.Expression, seen: Set<ts.Node>): boolean {
    const a = this.a;
    const to = (y: ts.Expression) => this.isData(y, seen);
    if (ts.isAwaitExpression(x)) return to(x.expression);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return to(x.left) && to(x.right);
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return to(x.expression);
    if (ts.isIdentifier(x)) {
      const d = a.declOf(x);
      return !!d && this.boundTo(d, seen);
    }
    const all = (f: FnNode) => {
      const returned = a.returnsOf(f);
      return returned.length > 0 && returned.every((r) => !r || value(r));
    };
    const value = (y: ts.Expression) => this.isPrimitive(y) || to(y);
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => (ts.isPropertyAssignment(p) ? value(p.initializer) : ts.isShorthandPropertyAssignment(p) ? this.isPrimitive(p.name) || this.isShorthandData(p, seen) : ts.isSpreadAssignment(p) && to(p.expression)));
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((el) => (ts.isSpreadElement(el) ? to(el.expression) : value(el)));
    if (ts.isCallExpression(x)) {
      if (a.isSyncCtxCall(x)) return true;
      const callee = skipOuter(x.expression);
      if (promiseStatic(x) === "all" && x.arguments[0]) return to(x.arguments[0]);
      if (ts.isPropertyAccessExpression(callee)) {
        if (ts.isIdentifier(callee.expression) && callee.expression.text === "JSON" && callee.name.text === "parse") return true;
        const g = callee.name.text === "map" && x.arguments[0] && this.isArray(callee.expression) ? a.callbackOf(x.arguments[0]) : undefined;
        if (g) return (!isAsync(g) || a.sync.has(g)) && all(g);
        if ((SAME.has(callee.name.text) && callee.name.text !== "concat") || ["find", "findLast", "at", "pop", "shift"].includes(callee.name.text)) return to(callee.expression);
      }
      const { base, segs } = queryBase(x);
      if (segs.length && a.isQueryValue(base)) return true;
      const f = a.functionOf(callee);
      const c = f && a.candidateOf(f);
      return !!f && !!c && a.sync.has(f) && all(f);
    }
    return false;
  }
  private boundTo(d: ts.Declaration, seen: Set<ts.Node>): boolean {
    if (ts.isBindingElement(d)) {
      // `const { value } = row`: of data, like the row.
      let p: ts.Node = d;
      while (ts.isBindingElement(p) || ts.isObjectBindingPattern(p) || ts.isArrayBindingPattern(p)) p = p.parent;
      return !d.initializer && this.boundTo(p as ts.Declaration, seen);
    }
    if (ts.isParameter(d)) {
      if (this.a.reach.reassigned(d)) return false;
      const f = d.parent;
      const c = isFnNode(f) ? this.a.candidates.get(f) : undefined;
      if (c?.role === "handler") return f.parameters[1] === d && this.isRegistered(f);
      // The element a callback of an array method is given, or the value a `.then` is.
      const call = f.parent;
      if (!ts.isCallExpression(call) || call.arguments[0] !== (f as ts.Node)) return this.isGivenData(f, d, seen);
      if (f.parameters[0] !== d) return false;
      const on = skipOuter(call.expression);
      return ts.isPropertyAccessExpression(on) && (on.name.text === "then" || (READS.has(on.name.text) && !on.name.text.startsWith("reduce"))) && this.isData(on.expression, seen);
    }
    if (!ts.isVariableDeclaration(d) || !this.a.inProject(d)) return false;
    const loop = d.parent.parent;
    if (ts.isForOfStatement(loop)) return this.isData(loop.expression, seen) || this.a.isQueryValue(loop.expression);
    if (!ts.isIdentifier(d.name)) return !!d.initializer && this.isData(d.initializer, seen);
    const values = this.a.assignedValues(d);
    return !!values?.length && values.every((v) => this.isData(v, seen));
  }
  private isShorthandData(p: ts.ShorthandPropertyAssignment, seen: Set<ts.Node>): boolean {
    const d = this.a.declOf(p);
    return !!d && this.boundTo(d, seen);
  }
  /** The handler of a builder of Convex's own: a custom one may put anything in the arguments. */
  private isRegistered(f: ts.Node): boolean {
    let n: ts.Node = f.parent;
    while (n && !ts.isCallExpression(n) && !ts.isStatement(n)) n = n.parent;
    const from = n && ts.isCallExpression(n) ? this.a.importOf(n.expression) : undefined;
    return !!from && (/(^|\/)_generated\/server(\.js)?$/.test(from.module) || from.module === "convex/server");
  }
  /** A parameter with the type of a document, in a helper whose every reference is a call that gives it data. */
  private isGivenData(f: ts.Node, d: ts.ParameterDeclaration, seen: Set<ts.Node>): boolean {
    if (!isFnNode(f)) return false;
    const t = this.a.checker.getNonNullableType(this.a.checker.getTypeAtLocation(d));
    if (!(t.isUnion() ? t.types : [t]).every((p) => !!p.getProperty("_id") && !!p.getProperty("_creationTime"))) return false;
    const refs = this.a.refsTo(f);
    const at = f.parameters.indexOf(d);
    return !!refs?.length && refs.every((r) => {
      const callee = ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r;
      const call = callee.parent;
      const given = ts.isCallExpression(call) && call.expression === callee && !call.arguments.some(ts.isSpreadElement) ? call.arguments[at] : undefined;
      return !!given && this.isData(given, seen);
    });
  }
  private isPrimitive(e: ts.Expression): boolean {
    const t = this.a.checker.getTypeAtLocation(e);
    return (t.isUnion() ? t.types : [t]).every((p) => !!(p.flags & PLAIN) || (p.isIntersection() && p.types.some((q) => q.flags & PLAIN)));
  }
}
const norm2 = (t: string) => t.replace(/\s+/g, " ").slice(0, 60);
