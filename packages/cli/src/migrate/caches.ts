// Caches of Promises (#238 item 6): `const cache = new Map<Id, Promise<Doc | null>>()`, filled with loads as they are
// asked for, and a module-level `WeakMap` keyed by `ctx`. Synchronous, the same cache holds the results. It is the same
// program when every use of the cache can be seen, every value put in it is synchronous, and an entry that is empty is
// told from one that is not there. Followed: the cache in a variable, handed to project functions, returned by one
// (`cacheFor(ctx)`), kept per call in a `WeakMap`, in a field of an object made for the call (`type Caches = { a:
// Map<Id, Promise<A>>; pending?: Promise<C> }`). A single `let` slot (`pending ??= load(ctx)`) is held.ts's.
//
// Here too: what a module-level variable keeps of the database (documents as much as Promises). One isolate serves
// several shards, so one tenant's rows could answer another's call: every function that touches it stays as it was.
import ts from "typescript";
import { inType, isAsync, promiseText, isFnNode, keyOf, LOGICAL, norm, paramsOf, promiseStatic, skipOuter, writeOf, type Analysis, type FnNode, type Klass } from "./analyze.ts";
import { CUSTOM_BUILDERS } from "./apis.ts";
import { ModuleState } from "./module-state.ts";
import { either, fnOf, isNull, isUndefined, OR, outer, testOf, triesAround, type Answer, type Held } from "./held.ts";

type Holder = ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement;
/** Where the cache is inside what a variable holds: `GET` for a map around it, and the name of each field. */
type Path = readonly string[];
const GET = "()";
const isField = (s: string | undefined): s is string => s !== undefined && s !== GET;
export interface Cache {
  /** Where it is declared, and its name. */
  at: ts.Node;
  name: string;
  /** The variables, parameters and functions that hold or return it, and where it is inside (`caches.a` and `caches.b`, handed to one helper). */
  holders: Map<Holder | FnNode, Path[]>;
  /** The fields it is kept in, as declared (`a: Map<…>`) or written (`{ a: new Map() }`), and where it is inside. */
  fields: Map<ts.Declaration, Path>;
  /** A field that holds one Promise (`pending?: Promise<C>`), not a map of them. */
  slot?: ts.PropertySignature;
  /** The module-level variable that holds it. */
  top?: ts.VariableDeclaration;
  /** The function it is made in and never leaves; a file when it may leave. */
  lives: ts.Node;
  types: Set<ts.TypeNode>;
  touches: Map<FnNode, ts.Node>;
  /** What is put in it, and the `.set` call, the assignment or the property that does. */
  starts: Array<{ e: ts.Expression; set: ts.Node; key?: ts.Expression }>;
  takes: ts.Expression[];
  /** What may ask whether an entry is there by its value: the `.get(key)` calls, the reads of a field. */
  asks: ts.Expression[];
  /** What its Promises resolve to (`Held.awaited`); undefined: not known. */
  value: Answer | undefined;
  /** What tells whether a load was kept: `has`, `size`, `keys`, a read. */
  sees: ts.Node[];
  /** Something takes an entry out, or empties a field. */
  resets?: boolean;
  /** Why it cannot be followed or rewritten: a reason of its own. */
  problem?: string;
  /** Why it keeps its Promises: `problem`, or a value or a user of it that stays async. */
  fail?: Klass;
}

/** One place where a variable is reached. `via`: the parameter it came in by, in the function that `e` is in. */
interface Reached {
  e: ts.Expression;
  alias: boolean;
  inside: boolean;
  via: ts.ParameterDeclaration | undefined;
}

const MAPS = new Set(["Map", "WeakMap", "ReadonlyMap"]);
/** Types that have the fields of the type they are given. */
const WHOLE = new Set(["Readonly", "Partial", "Required", "NonNullable", "Promise", "PromiseLike", "Awaited"]);
/** Whether `Pick<T, "a" | "b">` or `Omit<T, "a">` has the field `s` of `T`; undefined: another type, or keys not written there. */
const picks = (t: ts.TypeReferenceNode, s: string | undefined): boolean | undefined => {
  const name = t.typeName.getText();
  const keys = t.typeArguments?.[1];
  if ((name !== "Pick" && name !== "Omit") || !keys || !isField(s)) return undefined;
  const all = ts.isUnionTypeNode(keys) ? keys.types : [keys];
  if (!all.every((k) => ts.isLiteralTypeNode(k) && ts.isStringLiteral(k.literal))) return undefined;
  return all.some((k) => ((k as ts.LiteralTypeNode).literal as ts.StringLiteral).text === s) === (name === "Pick");
};
/** `"a"` of `Caches["a"]`. */
const indexOf = (t: ts.IndexedAccessTypeNode): string | undefined => (ts.isLiteralTypeNode(t.indexType) && ts.isStringLiteral(t.indexType.literal) ? t.indexType.literal.text : undefined);
const GIVES = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);
/** `caches.a`, by its name `a`. */
/** The name of what `const { a: x } = o` or `const [x] = o` takes; undefined for the rest, or a name that is computed. */
const keyIn = (el: ts.BindingElement): string | undefined => (el.dotDotDotToken ? undefined : ts.isArrayBindingPattern(el.parent) ? String(el.parent.elements.indexOf(el)) : keyOf(el.propertyName ?? el.name));
const accessOf = (n: ts.Node): ts.PropertyAccessExpression | undefined => (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : undefined);
const HARMLESS = new Set(["has", "delete", "clear", "keys"]);
export const MODULE_WHY = "one isolate serves several shards, so one tenant's rows could answer another's call. Make it inside the function, or in a module-level `WeakMap` keyed by `ctx`";

export class Caches {
  readonly all: Cache[] = [];
  private readonly a: Analysis;
  private readonly held: Held;
  private readonly state: ModuleState;
  /** `.get(key)` calls, and `.values()` calls, by the cache they read. */
  private readonly reads = new Map<ts.Expression, Cache>();
  private readonly sets = new Map<ts.Node, ts.Expression>();
  /** Each `get`, `has` and `set` of a cache or of a map around it, each read of its field and each assignment to it. */
  private readonly used = new Map<ts.Node, Cache>();
  /** Module-level variables that keep what the database answered: the functions that touch them, and where. */
  readonly kept = new Map<FnNode, Array<{ node: ts.Node; klass: Klass }>>();
  constructor(a: Analysis, held: Held) {
    this.a = a;
    this.held = held;
    this.state = new ModuleState(a, held);
  }

  /** The cache a `.get(key)`, a `.values()` or a field reads. */
  readBy(e: ts.Expression): Cache | undefined {
    return this.reads.get(skipOuter(e));
  }
  /** The cache of which `n` asks for an entry, or puts one there. */
  usedBy(n: ts.Node): Cache | undefined {
    return this.used.get(n);
  }
  /** Whether `n` is the value that `.set(key, n)` or `caches.pending = n` puts in a cache. */
  storedBy(by: ts.Node, n: ts.Node): boolean {
    return this.sets.get(by) === n;
  }

  /** The cache it puts it in, while the cache converts: `Held.ofCache` answers for what is put there. */
  storedIn(by: ts.Node, n: ts.Node): Cache | undefined {
    return this.storedBy(by, n) ? this.all.find((c) => !c.fail && c.starts.some((s) => s.set === by && s.e === n)) : undefined;
  }

  /** The functions that put a load in a cache that stays one of Promises: it goes on when they have ended. */
  *leave(): Generator<{ f: FnNode; klass: Klass }> {
    for (const c of this.all) if (c.fail) for (const s of c.starts) {
      const f = fnOf(s.set);
      if (f && this.a.classify(s.e).k !== "value") yield { f, klass: c.fail };
    }
  }

  /** Finds the caches of the app, before anything is classified. */
  find(sources: readonly ts.SourceFile[]): void {
    const seen = new Set<ts.Node>();
    for (const sf of sources) {
      this.a.at = sf;
      if (sf.text.includes("Map") || /\?\s*:\s*Promise\b|\bPromise\b.*\|/.test(sf.text)) {
        const visit = (n: ts.Node): void => {
          if (ts.isNewExpression(n) && !seen.has(n)) {
            const depth = this.depth(n);
            if (depth !== undefined) this.follow(n, depth, seen);
          } else if (ts.isPropertySignature(n) && ts.isIdentifier(n.name) && promiseText(n.type) !== undefined && this.a.named(n).some((x) => writeOf(outer(accessOf(x) ?? x)) !== undefined)) this.follow(n, 0, seen);
          ts.forEachChild(n, visit);
        };
        visit(sf);
      }
    }
    if (this.a.candidates.size) this.moduleStates(sources);
  }

  // -------------------------------------------------------------------------------------------- following

  /** How many maps are around the Promises a `Map` holds: 0 for `Map<K, Promise<V>>`; undefined when it holds none. */
  private depth(e: ts.Expression): number | undefined {
    const x = skipOuter(e);
    if (ts.isNewExpression(x) && !(ts.isIdentifier(x.expression) && MAPS.has(x.expression.text))) return undefined;
    const value = this.valueType(this.typeOf(x));
    if (!value) return undefined;
    let t: ts.Type | undefined = value;
    for (let n = 0; t && n < 4; n++) {
      if (this.parts(t).some((p) => this.a.checker.getPropertyOfType(this.a.checker.getApparentType(p), "then"))) return n;
      t = this.valueType(t);
    }
    return undefined;
  }
  /** (`m = new Map()` is a `Map<any, any>` by itself: what `m` is says what it holds.) */
  private typeOf(e: ts.Expression): ts.Type {
    return (ts.isNewExpression(e) && !e.typeArguments && this.a.checker.getContextualType(e)) || this.a.checker.getTypeAtLocation(e);
  }
  private parts(t: ts.Type): readonly ts.Type[] {
    return t.isUnion() ? t.types : [t];
  }
  /** `V` of a `Map<K, V>`. */
  private valueType(t: ts.Type): ts.Type | undefined {
    for (const p of this.parts(t)) {
      const name = p.getSymbol()?.name;
      if (name && MAPS.has(name) && (p as ts.TypeReference).target) return this.a.checker.getTypeArguments(p as ts.TypeReference)[1];
    }
    return undefined;
  }

  /** Where `path` leads inside a type. */
  private typeAt(t: ts.Type, path: Path, at: ts.Node): ts.Type | undefined {
    const [s, ...rest] = path;
    if (s === undefined) return t;
    let v: ts.Type | undefined;
    if (s === GET) v = this.valueType(t);
    else for (const p of this.parts(t)) if (!v) v = ((q) => q && this.a.checker.getTypeOfSymbolAtLocation(q, at))(this.a.checker.getPropertyOfType(p, s));
    return v && this.typeAt(v, rest, at);
  }
  private follow(root: ts.NewExpression | ts.PropertySignature, depth: number, seen: Set<ts.Node>): void {
    const c: Cache = { at: root, name: "", holders: new Map(), fields: new Map(), types: new Set(), touches: new Map(), starts: [], takes: [], asks: [], sees: [], value: undefined, lives: root.getSourceFile() };
    if (ts.isPropertySignature(root)) c.slot = root;
    this.all.push(c);
    const a = this.a;
    const values: Array<Answer | undefined> = [];
    const made = new Set<ts.NewExpression | ts.ObjectLiteralExpression>();
    /** The accesses to its fields that were followed. */
    const known = new Set<ts.Node>();
    const visited = new Map<ts.Node, Set<string>>();
    /** Whether `n` is met for the first time as what holds it at `path`. */
    const first = (n: ts.Node, path: Path): boolean => {
      const at = visited.get(n) ?? new Set<string>();
      const key = path.join("\n");
      if (at.has(key)) return false;
      visited.set(n, at.add(key));
      if (path.length < 8) return true;
      lost(n); // (a type that contains itself)
      return false;
    };
    const holds = (h: Holder | FnNode, path: Path): void => void c.holders.set(h, [...(c.holders.get(h) ?? []), path]);
    const fail = (why: string) => void (c.problem ??= why);
    const lost = (n: ts.Node) => fail(`\`${norm(n, 50)}\` (${a.where(n)}) uses it where the analysis does not look. ${c.fields.size ? "Give its object only to functions of the project, and use each field by its name" : "Keep it in a `const` of the function that uses it and call only `get`, `set`, `has` and `delete` on it"}`);
    const inField = (n: ts.Node) => fail(`it is kept in an object or a class (${a.where(n)}), where the analysis does not follow it. Keep it in a \`const\` of the function that uses it, or in a closure (\`const load = loader(ctx)\`)`);

    const create = (n: ts.NewExpression, path: Path): void => {
      if (!first(n, path)) return;
      made.add(n);
      if (!path.some(isField)) seen.add(n);
      if (n.typeArguments?.[1]) path.length ? note(n.typeArguments[1], path.slice(1)) : c.types.add(n.typeArguments[1]);
      if (n.arguments?.length && !isNull(n.arguments[0]!) && !isUndefined(n.arguments[0]!)) fail(`it starts with entries (${a.where(n)}). Add them with \`set\``);
      if (!c.slot) {
        const v = this.typeAt(this.typeOf(n), [...path, GET], n);
        const w = v && this.held.awaited(v);
        const node = w ? undefined : this.valueNode(n, path, 0);
        if (w || node || n.typeArguments) values.push(w ? { truthy: w.truthy, maybeUndefined: w.maybeUndefined || w.empty.size > 0, nullable: w.nullable } : node && this.held.answerOf(node));
      }
      out(n, path);
    };
    /** Where the value of `e` goes. */
    const out = (e: ts.Expression, path: Path): void => {
      const x = outer(e);
      const p = x.parent;
      if (ts.isExpressionStatement(p) || testOf(x)) return;
      if (ts.isVariableDeclaration(p) || ts.isParameter(p)) return hold(p, path);
      if (ts.isPropertyDeclaration(p)) return inField(p);
      // (What an async function returns, awaited: neither a map nor an object is waited for.)
      if (ts.isAwaitExpression(p)) return out(p, path);
      if (ts.isArrayLiteralExpression(p) && !p.elements.slice(0, p.elements.indexOf(x)).some(ts.isSpreadElement)) return out(p, [String(p.elements.indexOf(x)), ...path]);
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
        const key = keyOf(p.name);
        if (key === undefined || !ts.isObjectLiteralExpression(p.parent)) return lost(p);
        c.fields.set(p, path);
        return out(p.parent, [key, ...path]);
      }
      if (ts.isSpreadAssignment(p)) return isField(path[0]) ? out(p.parent, path) : lost(p);
      if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind;
        if (p.right === x && GIVES.has(op)) {
          from(p.left, path);
          return out(p, path);
        }
        // (`caches && x`: only an empty one comes out on the left.)
        if (op === ts.SyntaxKind.AmpersandAmpersandToken && p.left === x) return;
        return LOGICAL.has(op) ? out(p, path) : lost(p);
      }
      if (ts.isConditionalExpression(p)) return out(p, path);
      if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) {
        const f = ts.isArrowFunction(p) ? p : fnOf(p);
        return f ? returned(f, path) : lost(p);
      }
      if (ts.isPropertyAccessExpression(p) && p.expression === x) return use(p, path);
      if (ts.isCallExpression(p) && p.expression !== x) {
        const callee = skipOuter(p.expression);
        if (promiseStatic(p) === "all" && isField(path[0])) return out(p, path);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "set" && p.arguments[1] === x) return this.isMap(callee.expression) ? from(callee.expression, [GET, ...path]) : lost(p);
        const f = a.functionOf(callee);
        const param = f && paramsOf(f)[p.arguments.indexOf(x)];
        if (param && !param.dotDotDotToken && !p.arguments.some(ts.isSpreadElement)) return hold(param, path);
      }
      lost(p);
    };
    /** What gives `e` its value. */
    const from = (e: ts.Expression, path: Path): void => {
      const x = skipOuter(e);
      if (isNull(x) || isUndefined(x)) return;
      if (ts.isNewExpression(x)) return ts.isIdentifier(x.expression) && MAPS.has(x.expression.text) && (path.some(isField) ? path[0] === GET : this.depth(x) === path.length) ? create(x, path) : lost(x);
      if (ts.isObjectLiteralExpression(x) && isField(path[0])) return literal(x, path);
      if (ts.isAwaitExpression(x)) return from(x.expression, path);
      if (ts.isArrayLiteralExpression(x) && isField(path[0]) && !x.elements.some(ts.isSpreadElement)) return x.elements[Number(path[0])] && from(x.elements[Number(path[0])]!, path.slice(1));
      if (ts.isIdentifier(x)) {
        let d = a.declOf(x);
        for (; d && ts.isBindingElement(d); d = d.parent.parent as ts.Declaration) {
          const key = keyIn(d);
          if (key === undefined && !(d.dotDotDotToken && ts.isObjectBindingPattern(d.parent))) return lost(x);
          if (key !== undefined) path = [key, ...path];
        }
        return d && a.inProject(d) && (ts.isVariableDeclaration(d) || ts.isParameter(d)) ? hold(d, path) : lost(x);
      }
      if (ts.isConditionalExpression(x)) return [x.whenTrue, x.whenFalse].forEach((y) => from(y, path));
      if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return (x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [x.right] : [x.left, x.right]).forEach((y) => from(y, path));
      if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsToken) return from(x.right, path);
      if (ts.isCallExpression(x)) {
        const callee = skipOuter(x.expression);
        if (promiseStatic(x) === "all" && x.arguments[0] && isField(path[0])) return from(x.arguments[0], path);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "get" && this.isMap(callee.expression)) return from(callee.expression, [GET, ...path]);
        const f = a.functionOf(callee);
        if (f) return returned(f, path);
      }
      if (ts.isPropertyAccessExpression(x)) {
        const d = a.declOf(x.name);
        return !d || ts.isPropertyDeclaration(d) || ts.isParameter(d) || x.expression.kind === ts.SyntaxKind.ThisKeyword ? inField(x) : from(x.expression, [x.name.text, ...path]);
      }
      lost(x);
    };
    const literal = (x: ts.ObjectLiteralExpression, path: Path): void => {
      if (!first(x, path)) return;
      made.add(x);
      const [key, ...rest] = path;
      for (const p of x.properties) {
        if (ts.isSpreadAssignment(p)) from(p.expression, path);
        else if (keyOf(p.name) === undefined) lost(p);
        else if (keyOf(p.name) !== key) continue;
        else if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) lost(p);
        else {
          c.fields.set(p, rest);
          const v = ts.isPropertyAssignment(p) ? p.initializer : p.name;
          if (c.slot && !rest.length) start(v, p);
          else from(v, rest);
        }
      }
    };
    const hold = (v: ts.VariableDeclaration | ts.ParameterDeclaration, path: Path): void => {
      if (!first(v, path)) return;
      holds(v, path);
      if (v.type) note(v.type, path);
      if (ts.isParameter(v)) {
        const f = v.parent;
        const calls = isFnNode(f) ? a.callsOf(f) : null;
        if (!calls) return fail(`it is handed to \`${isFnNode(f) ? a.nameOf(f) : norm(f, 40)}\` (${a.where(f)}), not every call of which can be followed`);
        const i = paramsOf(f).indexOf(v);
        for (const call of calls) {
          if (call.arguments.slice(0, i + 1).some(ts.isSpreadElement)) lost(call);
          else if (call.arguments[i]) from(call.arguments[i]!, path);
        }
        if (v.initializer) from(v.initializer, path);
      } else {
        if (exported(v)) return fail(`it is exported (${a.where(v)}), so another module may use it. ${fnOf(v) ? "" : "Keep it, and the function that reads it, in one module"}`.trim());
        const w = ts.isIdentifier(v.name) ? this.held.assigned(v) : v.initializer && [v.initializer];
        if (!w) return lost(v);
        for (const e of w) from(e, path);
      }
      parts(v, path);
    };
    /** What reads a variable, or each name of `const { a, b } = caches`. */
    const parts = (v: Holder, path: Path): void => {
      if (ts.isIdentifier(v.name)) {
        for (const r of a.refsOf(v)) {
          if (!this.held.isWritten(r)) out(r, path);
          else if (ts.isBindingElement(v)) lost(r);
        }
        return;
      }
      const [key, ...rest] = path;
      if (!isField(key) || (ts.isArrayBindingPattern(v.name) && v.name.elements.some((el) => ts.isBindingElement(el) && el.dotDotDotToken))) return lost(v);
      let named = false;
      for (const el of v.name.elements) {
        if (!ts.isBindingElement(el)) continue;
        const name = el.dotDotDotToken ? key : keyIn(el);
        if (el.dotDotDotToken ? named : name !== undefined && name !== key) continue;
        const inner = el.dotDotDotToken ? path : rest;
        if (name === undefined || (c.slot && !inner.length)) return lost(el);
        named = true;
        known.add(el.propertyName ?? el.name);
        holds(el, inner);
        if (el.initializer) from(el.initializer, inner);
        parts(el, inner);
      }
    };
    const returned = (f: FnNode, path: Path): void => {
      if (!first(f, path)) return;
      holds(f, path);
      if (f.type) note(f.type, path);
      for (const r of a.returnsOf(f)) if (r) from(r, path);
      const calls = a.callsOf(f);
      if (!calls) return fail(`\`${a.nameOf(f)}\` (${a.where(f)}) returns it, and not every call of it can be followed`);
      for (const call of calls) out(call, path);
    };
    /** A type that says what it is: rewritten, and everything else of that type followed too. */
    const note = (t: ts.TypeNode, path: Path): void => {
      if (c.slot && !path.length) return void c.types.add(t);
      if (ts.isTypeReferenceNode(t) && /^(Promise(Like)?|Awaited)$/.test(t.typeName.getText()) && t.typeArguments?.[0]) return note(t.typeArguments[0], path);
      if (ts.isIndexedAccessTypeNode(t)) return indexOf(t) === undefined ? undefined : note(t.objectType, [indexOf(t)!, ...path]);
      if (!path.some(isField)) return void c.types.add(t);
      const [s, ...rest] = path;
      if (ts.isParenthesizedTypeNode(t)) return note(t.type, path);
      if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) return t.types.forEach((x) => note(x, path));
      if (ts.isTypeLiteralNode(t)) return members(t.members, path);
      if (ts.isTupleTypeNode(t)) return t.elements[Number(s)] && !t.elements.some(ts.isRestTypeNode) ? note(t.elements[Number(s)]!, rest) : undefined;
      if (!ts.isTypeReferenceNode(t)) return;
      const d = ts.isIdentifier(t.typeName) ? a.declOf(t.typeName) : undefined;
      if (d && a.inProject(d) && (ts.isTypeAliasDeclaration(d) || ts.isInterfaceDeclaration(d))) return declared(d, path);
      const name = t.typeName.getText();
      if (s === GET && MAPS.has(name) && t.typeArguments?.[1]) note(t.typeArguments[1], rest);
      else if ((WHOLE.has(name) || picks(t, s)) && t.typeArguments?.[0]) note(t.typeArguments[0], path);
    };
    const members = (ms: ts.NodeArray<ts.TypeElement>, [s, ...rest]: Path): void => {
      for (const m of ms) {
        if (!m.name || keyOf(m.name) !== s) continue;
        if (!ts.isPropertySignature(m) || !m.type) return lost(m);
        if (!first(m, rest)) continue;
        c.fields.set(m, rest);
        note(m.type, rest);
      }
    };
    const declared = (d: ts.TypeAliasDeclaration | ts.InterfaceDeclaration, path: Path): void => {
      if (!first(d, path)) return;
      if (d.typeParameters || (ts.isInterfaceDeclaration(d) && d.heritageClauses)) return lost(d.name);
      if (ts.isInterfaceDeclaration(d)) members(d.members, path);
      else note(d.type, path);
      for (const r of a.named(d)) if (ts.isTypeReferenceNode(r.parent)) typed(r.parent, path);
        else lost(r.parent);
    };
    /** What has the type `t`. */
    const typed = (t: ts.TypeNode, path: Path): void => {
      const p = t.parent;
      if (ts.isParenthesizedTypeNode(p) || ts.isUnionTypeNode(p) || ts.isIntersectionTypeNode(p)) return typed(p, path);
      if ((ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.type === t) return hold(p, path);
      if (isFnNode(p) && p.type === t) return returned(p, path);
      if (ts.isPropertySignature(p) && p.type === t && keyOf(p.name) !== undefined) {
        const up = [keyOf(p.name)!, ...path];
        c.fields.set(p, path);
        return ts.isInterfaceDeclaration(p.parent) ? declared(p.parent, up) : typed(p.parent as ts.TypeNode, up);
      }
      if (ts.isTypeAliasDeclaration(p)) return declared(p, path);
      if (ts.isTypeReferenceNode(p) && WHOLE.has(p.typeName.getText())) return typed(p, path);
      const picked = ts.isTypeReferenceNode(p) && p.typeArguments?.[0] === t ? picks(p, path[0]) : undefined;
      if (picked !== undefined) return picked ? typed(p as ts.TypeNode, path) : undefined;
      if (ts.isIndexedAccessTypeNode(p) && p.objectType === t && indexOf(p) !== undefined) return indexOf(p) === path[0] ? typed(p as ts.TypeNode, path.slice(1)) : undefined;
      if (ts.isTypeReferenceNode(p) && MAPS.has(p.typeName.getText()) && p.typeArguments?.[1] === t) return typed(p, [GET, ...path]);
      if (ts.isNewExpression(p) && p.typeArguments?.[1] === t) return create(p, [GET, ...path]);
      if ((ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) && p.type === t) {
        from(p.expression, path);
        return out(p, path);
      }
      lost(p);
    };
    /** What a field that holds one Promise is given. */
    const start = (e: ts.Expression, by: ts.Node): void => {
      const x = skipOuter(e);
      if (isNull(x) || isUndefined(x)) return void (c.resets ||= ts.isBinaryExpression(by));
      if (ts.isPropertyAccessExpression(x) && a.declOf(x.name) === c.slot) return lost(x); // (copied from another)
      c.starts.push({ e, set: by });
      this.sets.set(by, e);
    };
    /** A read of a field that holds one Promise, or an assignment to it. */
    const slotUse = (p: ts.PropertyAccessExpression): void => {
      const f = fnOf(p);
      if (f && !c.touches.has(f)) c.touches.set(f, p);
      const x = outer(p);
      const w = x.parent;
      if (ts.isDeleteExpression(w)) return void (c.resets = true);
      this.used.set(ts.isBinaryExpression(w) && w.left === x && writeOf(x) !== undefined ? w : p, c);
      if (!ts.isBinaryExpression(w) || w.left !== x || writeOf(x) === undefined) {
        c.takes.push(p);
        c.asks.push(p);
        c.sees.push(p);
        this.reads.set(p, c);
        return;
      }
      const settle = this.settler(p, f);
      if (settle) return fail(`the \`.${settle}\` at ${a.where(w)} changes it when a load ends (\`${norm(w, 40)}\`). Once synchronous the load ends before it is kept, so that runs first: remove it, the object lives as long as the call`);
      if (!GIVES.has(w.operatorToken.kind)) return lost(w);
      if (w.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
        c.asks.push(p);
        c.sees.push(p);
        this.reads.set(p, c);
      }
      start(w.right, w);
      if (!ts.isExpressionStatement(outer(w).parent)) {
        c.takes.push(w);
        this.reads.set(w, c);
      }
    };
    const use = (p: ts.PropertyAccessExpression, path: Path): void => {
      const m = p.name.text;
      if (isField(path[0])) {
        const rest = path.slice(1);
        if (m !== path[0] || !first(p, path)) return;
        known.add(p.name);
        if (c.slot && !rest.length) return slotUse(p);
        const x = outer(p);
        const w = x.parent;
        if (ts.isDeleteExpression(w)) return void (c.resets = true);
        if (!ts.isBinaryExpression(w) || w.left !== x || writeOf(x) === undefined) return out(p, rest);
        if (!GIVES.has(w.operatorToken.kind)) return lost(w);
        from(w.right, rest);
        return out(w, rest);
      }
      const call = p.parent;
      const f = fnOf(p);
      const inner = path.length > 0; // (a map around it)
      if (f && !c.touches.has(f)) c.touches.set(f, p);
      if (!inner && ["size", "keys", "has", "get", "values"].includes(m)) c.sees.push(p);
      if (m === "size") return;
      if (!ts.isCallExpression(call) || call.expression !== p || call.arguments.some(ts.isSpreadElement)) return lost(p);
      const settle = this.settler(p, f);
      if (settle && !inner) return fail(`the \`.${settle}\` at ${a.where(call)} changes it when a load ends (\`${norm(call, 40)}\`). Once synchronous the load ends before it is put in the cache, so that runs first: remove it, the cache lives as long as the call`);
      const key = call.arguments[0];
      if (key && this.isWeak(p.expression) && !c.problem && !this.isCtx(key)) weak.push(p);
      if (m === "get" || m === "set" || m === "has") this.used.set(call, c);
      if (m === "delete" || m === "clear") c.resets = true;
      if (HARMLESS.has(m)) return;
      if (m === "get" && key) {
        if (inner) return out(call, path.slice(1));
        c.takes.push(call);
        c.asks.push(call);
        this.reads.set(call, c);
        return;
      }
      if (m === "set" && call.arguments[1]) {
        if (inner) from(call.arguments[1], path.slice(1));
        else {
          c.starts.push({ e: call.arguments[1], set: call, key: call.arguments[0]! });
          this.sets.set(call, call.arguments[1]);
        }
        // (What `set` gives is the cache: nothing takes it in a statement, or in `ids.forEach((id) => cache.set(id, …))`.)
        const to = outer(call).parent;
        const each = ts.isArrowFunction(to) ? outer(to).parent : undefined;
        const callee = each && ts.isCallExpression(each) && each.expression !== to ? skipOuter(each.expression) : undefined;
        return ts.isExpressionStatement(to) || ts.isVoidExpression(to) || (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "forEach") ? undefined : out(call, path);
      }
      if (m === "values" && !inner && this.awaitedTogether(call)) return void this.reads.set(call, c);
      lost(call);
    };
    const exported = (v: ts.VariableDeclaration) => ts.isVariableStatement(v.parent.parent) && !!ts.getModifiers(v.parent.parent)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const weak: ts.Node[] = [];

    if (ts.isPropertySignature(root)) {
      c.fields.set(root, []);
      c.types.add(root.type!);
      const up = [keyOf(root.name)!];
      if (ts.isInterfaceDeclaration(root.parent)) declared(root.parent, up);
      else typed(root.parent as ts.TypeNode, up);
      values.push(this.held.answerOf(root.type!) ?? this.held.awaited(a.checker.getTypeFromTypeNode(root.type!)));
    } else create(root, Array<string>(depth).fill(GET));
    // Every use of a field has to be one of those (`this.a` in a method of the object is not).
    for (const d of c.fields.keys())
      for (const r of a.named(d as ts.PropertySignature)) if (!known.has(r) && ((ts.isPropertyAccessExpression(r.parent) && r.parent.name === r) || (ts.isBindingElement(r.parent) && r.parent.propertyName === r))) lost(r.parent);
    const vars = [...c.holders.keys()].filter((h): h is ts.VariableDeclaration => !isFnNode(h) && ts.isVariableDeclaration(h));
    const top = vars.find((v) => !fnOf(v));
    if (top) c.top = top;
    const fields = [...c.fields.keys()].filter((d) => !c.fields.get(d)!.length);
    const field = c.slot ?? fields.find(ts.isPropertySignature) ?? fields[0];
    c.at = field ?? top ?? vars[0] ?? root;
    if (field) {
      const key = keyOf((field as ts.PropertySignature).name)!;
      const by = [...c.holders].find(([h, paths]) => !isFnNode(h) && ts.isIdentifier(h.name) && paths.some((path) => path.length === 1 && path[0] === key))?.[0] as Holder | undefined;
      c.name = by ? `${by.name.getText()}.${key}` : key;
    } else c.name = ts.isVariableDeclaration(c.at) ? c.at.name.getText() : ((n) => (n && !isFnNode(n) ? n.name.getText() : norm(root, 40)))([...c.holders.keys()][0]);
    const homes = new Set([...made].map(fnOf));
    const home = [...homes][0];
    if (homes.size === 1 && home && !c.holders.has(home)) c.lives = home;
    // Module level: only per call, by the ctx.
    const shared = vars.find((v) => this.atModule(v) && !(this.isWeakVar(v) && !weak.length)) ?? [...made].find((n) => this.atModule(n) && !this.isWeak(n));
    const home1 = shared && fnOf(shared);
    if (home1 && this.unseen.has(home1)) c.problem ??= `it is made in \`${a.nameOf(home1)}\` (${a.where(home1)}), which is handed over, so not every call of it can be followed. Call it by its name in the function that uses what it makes`;
    else if (shared) c.problem = `it ${home1 ? "lives as long as the isolate" : "is at module level"}${weak.length ? ` and \`${norm(weak[0]!.parent, 50)}\` keys it by something other than \`ctx\`` : ""}: ${MODULE_WHY}`;
    const trigger = !c.problem && vars.some((v) => this.atModule(v)) ? [...c.touches.keys()].map((f) => this.inTrigger(f)).find(Boolean) : undefined;
    if (trigger) c.problem = this.triggerWhy(trigger);
    // (`new Map()` where a variable, a parameter, a function or a field says what it is.)
    if (!values.length)
      for (const [h, path] of [...[...c.holders].flatMap(([h, paths]) => paths.map((path) => [h, path] as const)), ...c.fields]) {
        const type = (h as { type?: ts.TypeNode }).type;
        const node = type && this.dig(type, path);
        if (node) values.push(this.held.answerOf(node));
      }
    c.value = either(values);
    // (By its type: `caches.pending = c ? load() : null` gives it one too.)
    if (c.slot && c.value?.nullable && this.parts(a.checker.getTypeFromTypeNode(c.slot.type!)).some((t) => t.flags & ts.TypeFlags.Null)) c.problem ??= `\`${c.name}\` can be \`null\` while nothing was loaded, and its load can answer \`null\` too. Leave it \`undefined\` until then`;
    if (!c.problem) this.checkQueue(c);
    if (!c.problem) this.checkTypes(c);
    if (!c.problem) for (const t of c.asks) {
      const why = this.testWhy(c, t);
      if (why) c.problem ??= why;
    }
    for (const f of c.touches.keys()) for (let x: FnNode | undefined = f; x; x = fnOf(x)) if (a.candidates.get(x)?.mixed?.param.type && !a.candidates.get(x)?.callbacks) c.problem ??= `\`${a.nameOf(x)}\` (${a.where(x)}), which also takes an ActionCtx, uses it. Give queries and mutations a helper of their own`;
  }
  private isMap(e: ts.Expression): boolean {
    return this.parts(this.a.checker.getTypeAtLocation(e)).some((p) => MAPS.has(p.getSymbol()?.name ?? ""));
  }
  private isWeak(e: ts.Expression): boolean {
    return this.parts(this.a.checker.getTypeAtLocation(e)).some((p) => p.getSymbol()?.name === "WeakMap");
  }
  private isWeakVar(v: ts.VariableDeclaration): boolean {
    return this.isWeak(v.name as ts.Identifier);
  }
  /** `ctx`, or `ctx.db`: both are made for one call of a function (packages/server/test/ctx-identity.test.ts). */
  private isCtx(e: ts.Expression): boolean {
    const p = this.a.ctxPath(e);
    return p?.[0] === "ctx" && (p.length === 1 || (p.length === 2 && p[1] === "db"));
  }
  /** The `.then`/`.catch`/`.finally` whose handler `n` is in, inside `f`'s own code or as `f` itself. */
  private settler(n: ts.Node, f: FnNode | undefined): string | undefined {
    for (let x: ts.Node | undefined = f ?? n; x && !ts.isSourceFile(x); x = fnOf(x)) {
      if (!isFnNode(x)) return undefined;
      const call = outer(x as ts.Expression).parent;
      const callee = ts.isCallExpression(call) ? skipOuter(call.expression) : undefined;
      if (callee && ts.isPropertyAccessExpression(callee) && callee.expression !== x && ["then", "catch", "finally"].includes(callee.name.text)) return callee.name.text;
    }
    return undefined;
  }
  /** `Promise.all(cache.values())`, spread in an array or through `Array.from`. */
  private awaitedTogether(call: ts.CallExpression): boolean {
    let p: ts.Node = outer(call).parent;
    if (ts.isSpreadElement(p)) p = p.parent;
    for (; ts.isArrayLiteralExpression(p) || (ts.isCallExpression(p) && p.expression.getText() === "Array.from" && p.arguments.length === 1); p = p.parent);
    const ps = ts.isCallExpression(p) ? promiseStatic(p) : undefined;
    return !!ps && ps !== "resolve" && ps !== "reject"; // (`allSettled` and `race` have a reason of their own)
  }
  /** A cache of the last Promise of each key, to run one after another: a mutation already does. */
  private checkQueue(c: Cache): void {
    for (const s of c.starts) {
      const visit = (n: ts.Node, depth: number): void => {
        if (c.problem || depth > 6) return;
        const x = ts.isExpression(n) ? skipOuter(n) : n;
        if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && ["then", "finally", "catch"].includes(x.expression.name.text)) {
          if (this.reaches(x.expression.expression, c, 0)) c.problem = `it is a queue: each entry waits for the one before (\`${norm(x, 50)}\`, ${this.a.where(x)}). A query or a mutation runs alone in its shard, so nothing has to wait: run the work directly`;
          return;
        }
        if (ts.isIdentifier(x)) for (const e of this.valuesOf(x)) visit(e, depth + 1);
      };
      visit(s.e, 0);
    }
  }
  private valuesOf(x: ts.Identifier): ts.Expression[] {
    const d = this.a.declOf(x);
    return d && ts.isVariableDeclaration(d) && fnOf(d) ? (this.held.assigned(d) ?? []) : [];
  }
  private reaches(e: ts.Expression, c: Cache, depth: number): boolean {
    const x = skipOuter(e);
    if (this.readBy(x) === c) return true;
    if (depth > 6) return false;
    if (ts.isBinaryExpression(x)) return this.reaches(x.left, c, depth + 1) || this.reaches(x.right, c, depth + 1);
    if (ts.isConditionalExpression(x)) return this.reaches(x.whenTrue, c, depth + 1) || this.reaches(x.whenFalse, c, depth + 1);
    if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression)) return this.reaches(x.expression.expression, c, depth + 1);
    return ts.isIdentifier(x) && this.valuesOf(x).some((v) => this.reaches(v, c, depth + 1));
  }
  /** A type written elsewhere (`type Cache = Map<string, Promise<Item>>`) is rewritten when only the cache uses it. */
  private checkTypes(c: Cache): void {
    for (const t of [...c.types]) {
      const visit = (n: ts.Node): void => {
        if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) {
          const d = this.a.declOf(n.typeName);
          if (d && ts.isTypeAliasDeclaration(d) && this.a.inProject(d) && this.depthOfType(d.name) !== undefined && !c.types.has(d.type)) {
            const alone = this.a.named(d).every((r) => [...c.types].some((u) => u.getSourceFile() === r.getSourceFile() && u.pos <= r.pos && r.end <= u.end));
            if (!alone) c.problem ??= `its type, \`${d.name.text}\` (${this.a.where(d)}), is used elsewhere too. Give the cache a type of its own`;
            c.types.add(d.type);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(t);
    }
  }
  private depthOfType(n: ts.Identifier): number | undefined {
    const v = this.valueType(this.a.checker.getTypeAtLocation(n));
    return v && (this.parts(v).some((p) => this.a.checker.getPropertyOfType(this.a.checker.getApparentType(p), "then")) || this.valueType(v)) ? 0 : undefined;
  }

  // ------------------------------------------------------------------------------------------ presence

  /** What asks whether `cache.get(key)` found something: how it is rewritten, "" when it says the same, or why it cannot be. */
  presence(c: Cache, take: ts.Expression): { node: ts.Expression; to: "has" | "missing" | "or" } | "" | { why: string } {
    const x = outer(take);
    const p = x.parent;
    const v = c.value;
    const t = testOf(x);
    const or = ts.isBinaryExpression(p) && p.left === x && OR.has(p.operatorToken.kind) ? p : undefined;
    const and = ts.isBinaryExpression(p) && p.left === x && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
    if (!t && !or && !and) return "";
    const y = skipOuter(take);
    // (Whatever the results are, `cache.has(key)` tells.)
    const exact = !c.slot && !and && t?.strict !== "null";
    if ((!v || v.maybeUndefined) && !exact) return { why: this.unknownWhy(c, take) };
    if (v && !v.maybeUndefined && (v.truthy || t?.strict === "undefined")) return "";
    const ask = c.slot ? `Compare it with \`undefined\`` : `Ask \`${c.name}.has(key)\``;
    if (t?.strict === "null") return v!.nullable ? { why: `\`${norm(t.node, 50)}\` (${this.a.where(t.node)}) compares it with \`null\`, which it never was in Convex and can be once synchronous. ${ask}` } : "";
    const loose = or ? or.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || or.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken : t && ts.isBinaryExpression(t.node);
    if (loose && v && !v.nullable && !v.maybeUndefined) return "";
    if (t) return { node: t.node, to: t.to === "empty" ? "missing" : "has" };
    if (!or) return { why: `\`${norm(p, 50)}\` (${this.a.where(p)}) uses a missing entry as a value. ${ask}` };
    if (ts.isCallExpression(y) ? !repeatable(this.a, y.arguments[0]!) || !repeatable(this.a, (skipOuter(y.expression) as ts.PropertyAccessExpression).expression) : !repeatable(this.a, y)) return { why: `\`${norm(or, 50)}\` (${this.a.where(or)}) asks for ${c.slot ? "a field of an object" : "a key"} that is computed there. Put ${c.slot ? "the object" : "the key"} in a \`const\`${c.slot ? "" : ` and ask \`${c.name}.has(key)\``}` };
    return { node: or, to: "or" };
  }
  /** What the results of a cache are called where `take` reads it (`Item | null`), when its type is written in that file. */
  typeText(c: Cache, take: ts.Expression): string | undefined {
    const x = skipOuter(take);
    const t = c.slot ? c.slot.type : ts.isCallExpression(x) ? this.valueNode((skipOuter(x.expression) as ts.PropertyAccessExpression).expression, [], 0) : undefined;
    return t && t.getSourceFile() === take.getSourceFile() ? promiseText(t) : undefined;
  }
  /** `V` of the `Map<K, V>` that is at `path` inside a type, as it is written. */
  private dig(t: ts.TypeNode | undefined, path: Path): ts.TypeNode | undefined {
    if (!t) return undefined;
    if (ts.isParenthesizedTypeNode(t)) return this.dig(t.type, path);
    if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) return t.types.map((y) => this.dig(y, path)).find(Boolean);
    const [s, ...rest] = path;
    const inside = (ms: ts.NodeArray<ts.TypeElement>) => this.dig(ms.map((m) => (ts.isPropertySignature(m) && keyOf(m.name) === s ? m.type : undefined)).find(Boolean), rest);
    if (ts.isTypeLiteralNode(t)) return isField(s) ? inside(t.members) : undefined;
    if (ts.isIndexedAccessTypeNode(t)) return indexOf(t) === undefined ? undefined : this.dig(t.objectType, [indexOf(t)!, ...path]);
    if (ts.isTupleTypeNode(t)) return isField(s) ? this.dig(t.elements[Number(s)], rest) : undefined;
    if (!ts.isTypeReferenceNode(t)) return undefined;
    const d = ts.isIdentifier(t.typeName) && !t.typeArguments ? this.a.declOf(t.typeName) : undefined;
    if (d && ts.isTypeAliasDeclaration(d) && !d.typeParameters) return this.dig(d.type, path);
    if (d && ts.isInterfaceDeclaration(d) && isField(s)) return inside(d.members);
    if (WHOLE.has(t.typeName.getText()) || picks(t, s)) return this.dig(t.typeArguments?.[0], path);
    const v = !isField(s) && MAPS.has(t.typeName.getText()) ? t.typeArguments?.[1] : undefined;
    return path.length ? this.dig(v, rest) : v;
  }
  /** `V` of the `Map<K, V>` at `path` inside what `e` is, as the source writes it. */
  private valueNode(e: ts.Expression, path: Path, hops: number): ts.TypeNode | undefined {
    const x = skipOuter(e);
    if (hops > 8) return undefined;
    if (ts.isNewExpression(x)) return path.length ? (path[0] === GET ? this.dig(x.typeArguments?.[1], path.slice(1)) : undefined) : x.typeArguments?.[1];
    if (ts.isObjectLiteralExpression(x)) {
      for (const p of x.properties) if (p.name && keyOf(p.name) === path[0] && ts.isPropertyAssignment(p)) return this.valueNode(p.initializer, path.slice(1), hops + 1);
      return undefined;
    }
    if (ts.isAwaitExpression(x)) return this.valueNode(x.expression, path, hops + 1);
    if (ts.isPropertyAccessExpression(x)) return this.valueNode(x.expression, [x.name.text, ...path], hops + 1);
    if (ts.isIdentifier(x)) {
      let d: ts.Declaration | undefined = this.a.declOf(x);
      for (; d && ts.isBindingElement(d); d = d.parent.parent as ts.Declaration) if (!d.dotDotDotToken) path = [keyIn(d) ?? "", ...path];
      if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d))) return undefined;
      if (d.type) return this.dig(d.type, path);
      return (ts.isVariableDeclaration(d) ? (this.held.assigned(d) ?? []) : []).map((v) => this.valueNode(v, path, hops + 1)).find(Boolean);
    }
    if (ts.isBinaryExpression(x)) return this.valueNode(x.left, path, hops + 1) ?? this.valueNode(x.right, path, hops + 1);
    if (!ts.isCallExpression(x)) return undefined;
    const callee = skipOuter(x.expression);
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "get" && this.isMap(callee.expression)) return this.valueNode(callee.expression, [GET, ...path], hops + 1);
    const f = this.a.functionOf(callee);
    return f && (f.type ? this.dig(f.type, path) : this.a.returnsOf(f).map((r) => (r ? this.valueNode(r, path, hops + 1) : undefined)).find(Boolean));
  }
  private testWhy(c: Cache, take: ts.Expression): string | undefined {
    const r = this.presence(c, take);
    return typeof r === "object" && "why" in r ? r.why : undefined;
  }
  unknownWhy(c: Cache, at: ts.Node): string {
    return `line ${this.a.line(at)} asks whether an entry is there by its value, and ${c.value ? "a result can be `undefined`" : "what its loads return is not known"}, so once synchronous an entry with nothing in it looks like a missing one. ${c.slot ? "Keep beside it whether it was loaded" : `Ask \`${c.name}.has(key)\``}`;
  }

  // -------------------------------------------------------------------------------------------- the fixed point

  /** What reading a cache is: synchronous, or why it keeps its Promises. */
  klass(c: Cache, home?: FnNode): Klass {
    if (!c.fail) return { k: "sync" };
    // The function it is kept async by has its own reason.
    for (let f = home; f; f = fnOf(f)) if (c.fail.via?.node === f) return { k: "sync" };
    return c.fail;
  }
  private what(c: Cache): string {
    return `the cache \`${c.name}\` (${this.a.where(c.at)})`;
  }
  drop(c: Cache, why: string): void {
    c.fail = { k: "promise", why: `${this.what(c)}, which stays one of Promises: ${why}`, root: { kind: "promise-cache", at: c.at } };
  }
  /** Drops the caches that now keep a Promise. */
  settle(): boolean {
    let changed = false;
    for (const c of this.all) {
      if (c.fail) continue;
      this.a.at = c.at;
      if (c.problem) this.drop(c, c.problem);
      else {
        const bad = this.blockedBy(c);
        if (bad) c.fail = bad;
      }
      if (c.fail) changed = true;
    }
    return changed;
  }
  private blockedBy(c: Cache): Klass | undefined {
    for (const s of c.starts) {
      const k = this.a.classify(s.e);
      if (k.k !== "sync" && k.k !== "value") return { ...k, k: "promise", why: `${this.what(c)}, which holds \`${norm(s.e, 40)}\`: ${k.why ?? "a Promise"}` };
    }
    for (const [f, at] of c.touches) {
      const k = this.a.runs(f);
      if (k) return { ...k, why: `${this.what(c)}, also used at ${this.a.where(at)} by ${k.why}` };
    }
    return undefined;
  }
  /** What keeps a function that uses a cache of Promises, or that touches what a module-level variable keeps, as it was. */
  blocks(f: FnNode, own: readonly Klass[]): Array<{ node: ts.Node; klass: Klass }> {
    const out = (this.kept.get(f) ?? []).filter((x) => !own.some((k) => k.root?.at === x.klass.root!.at));
    for (const c of this.all) {
      const node = c.fail && c.touches.get(f);
      const klass = node && this.klass(c, f);
      if (klass && klass.k !== "sync" && !own.some((k) => k.why?.includes(this.what(c)))) out.push({ node: node!, klass });
    }
    return out;
  }
  /** Drops a cache whose loads would fail, or see writes, at another point (once everything else has settled). */
  hazards(): boolean {
    let changed = false;
    for (const c of this.all) {
      if (c.fail) continue;
      this.a.at = c.at;
      const why = this.held.ofCache(c);
      if (why) {
        this.drop(c, why);
        changed = true;
      }
    }
    return changed;
  }

  // ------------------------------------------------------------------------------------- module-level state

  /**
   * What lives as long as the isolate: a module-level variable, a static field, a field of an instance made at module
   * level, a variable of a function called there whose inner functions keep it (`const getUser = memoize(...)`), and
   * `globalThis`.
   */
  private moduleStates(sources: readonly ts.SourceFile[]): void {
    const a = this.a;
    const news: ts.NewExpression[] = [];
    const extended: ts.ClassLikeDeclaration[] = [];
    const globals = new Map<string, ts.Expression[]>();
    const locals: ts.VariableDeclaration[] = [];
    const ofFns = new Map<string, ts.Expression[]>();
    const push = (to: Map<string, ts.Expression[]>, k: string, e: ts.Expression) => void to.set(k, [...(to.get(k) ?? []), e]);
    const fields: Array<{ d: ts.PropertyDeclaration | ts.ParameterDeclaration; of: ts.ClassLikeDeclaration }> = [];
    for (const sf of sources) {
      this.a.at = sf;
      const visit = (n: ts.Node): void => {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && ts.isVariableDeclarationList(n.parent)) {
          const f = fnOf(n);
          if (!f) this.moduleState(n, n.name.text, a.varRefs(n));
          else if (!a.candidates.has(f)) locals.push(n);
        } else if (ts.isPropertyDeclaration(n) && ts.isIdentifier(n.name)) {
          if (ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) this.moduleState(n, n.name.text, a.memberRefs(n));
          else fields.push({ d: n, of: n.parent });
        } else if (ts.isParameter(n) && ts.isConstructorDeclaration(n.parent) && ts.isIdentifier(n.name) && ts.getModifiers(n)?.length) fields.push({ d: n, of: n.parent.parent });
        else if (ts.isNewExpression(n) && ts.isIdentifier(skipOuter(n.expression))) news.push(n);
        else if (ts.isClassLike(n) && n.heritageClauses?.length) extended.push(n);
        // (`make(Log)`: who gets the class may make one.)
        if (ts.isClassDeclaration(n) && n.name && a.named(n).some((x) => isGiven(x, n.name!))) this.made.add(n);
        if (ts.isIdentifier(n) && n.text === "globalThis") {
          const p = outer(n).parent;
          for (const g of ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) ? a.varRefs(p) : [n]) {
            const x = outer(g).parent;
            const name = ts.isPropertyAccessExpression(x) ? x.name.text : ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression) ? x.argumentExpression.text : undefined;
            if (name !== undefined) push(globals, name, x as ts.Expression);
          }
        } else if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && writeOf(outer(n)) !== undefined) {
          // (`isOpen.done = true`, of a function.)
          const d = a.declOf(n.expression);
          if (d && ts.isFunctionDeclaration(d) && d.name && !fnOf(d)) push(ofFns, `${d.getSourceFile().fileName} ${d.pos} ${n.name.text}`, n);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    // (An instance made at module level may make others there, in its methods: until there are no more.)
    for (let was = -1; was !== this.made.size; ) {
      was = this.made.size;
      this.once.clear();
      this.unseen.clear();
      for (const n of news) {
        const d = !this.isMade(a.declOf(skipOuter(n.expression))) && this.atModule(n) ? a.declOf(skipOuter(n.expression)) : undefined;
        if (d) this.made.add(d);
      }
      // (What a class made there extends runs on the same instance.)
      for (const c of extended) {
        const base = c.heritageClauses!.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
        const d = this.isMade(c) && base ? a.declOf(skipOuter(base)) : undefined;
        if (d) this.made.add(d);
      }
    }
    for (const { d, of } of fields) if (this.isMade(of)) this.moduleState(d, (d.name as ts.Identifier).text, a.memberRefs(d));
    for (const d of locals) {
      const refs = a.refsOf(d);
      if (refs.some((r) => fnOf(r) !== fnOf(d)) && refs.some((r) => this.state.writes(r).length) && this.atModule(d)) this.moduleState(d, d.name.getText(), refs);
    }
    for (const [name, refs] of globals) this.moduleState(refs[0]!, `globalThis.${name}`, refs);
    for (const [w] of ofFns.values()) {
      const { expression, name } = w as ts.PropertyAccessExpression;
      const all = (a.refsTo(a.declOf(expression) as FnNode) ?? [expression as ts.Identifier]).map((r) => outer(r).parent);
      const refs = all.filter((x): x is ts.PropertyAccessExpression => ts.isPropertyAccessExpression(x) && x.name.text === name.text);
      this.moduleState(w!, `${expression.getText()}.${name.text}`, refs.length ? refs : [w!]);
    }
  }
  /** The classes an instance of which is made when the module loads (`const LOG = new Log()`), or may be. */
  private readonly made = new Set<ts.Node>();
  private isMade(c: ts.Node | undefined): boolean {
    return !!c && (this.made.has(c) || (ts.isClassExpression(c) && ts.isVariableDeclaration(c.parent) && this.made.has(c.parent)));
  }
  private readonly once = new Map<FnNode, boolean>();
  /** The functions `atModule` answers for only because some use of them is out of sight. */
  private readonly unseen = new Set<FnNode>();
  /** Whether `n` runs when the module loads: outside any function, or in one that is called there. */
  private atModule(n: ts.Node): boolean {
    const f = fnOf(n);
    if (!f) return true;
    const hit = this.once.get(f);
    if (hit !== undefined) return hit;
    this.once.set(f, false);
    if (this.a.candidates.has(f) || this.a.actionHandlers.has(f)) return false;
    const uses = this.a.usesOf(f);
    // (A method of an instance runs there only when there is one.)
    if (ts.isClassLike(f.parent) && !ts.isConstructorDeclaration(f) && !ts.getModifiers(f)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) && !this.isMade(f.parent)) return false;
    // (Not every use is seen, `export default function memoize`: it may be.)
    const at = uses ? uses.some((u) => ts.isCallExpression(u.parent) && u.parent.expression === u && this.atModule(u)) : !isAsync(f);
    if (!uses && at) this.unseen.add(f);
    else if (at && uses!.every((u) => !ts.isCallExpression(u.parent) || !this.atModule(u) || (!!fnOf(u) && this.unseen.has(fnOf(u)!)))) this.unseen.add(f);
    this.once.set(f, at);
    return at;
  }
  private readonly calls = new Map<FnNode, { all: ReadonlySet<ts.CallExpression>; spread: readonly ts.CallExpression[] }>();
  /** Every call of `f`, and those that give a list in the place of arguments. */
  private callsTo(f: FnNode): { all: ReadonlySet<ts.CallExpression>; spread: readonly ts.CallExpression[] } {
    let hit = this.calls.get(f);
    if (!hit) {
      const all = this.a.callsOf(f) ?? [];
      this.calls.set(f, (hit = { all: new Set(all), spread: all.filter((c) => c.arguments.some(ts.isSpreadElement)) }));
    }
    return hit;
  }
  /**
   * Where a variable is reached, from where it is named (`first`): under other names too (`const m = cache`,
   * `put(cache, id, doc)`), what is inside it (`const list = cache.get(id)`), and what a function gives (`given`:
   * `const state = () => kept; state().ok = true`).
   *
   * What came in by a parameter (`via`) goes back only to the calls that gave it there: `const same = (x) => x` gives the
   * variable at `same(kept)`, and nothing of it at the other thousand calls. So the walk stays near the variable: one that
   * follows each constant to every call of a helper that all the app uses grows with the square of the app.
   */
  private reached(first: readonly ts.Expression[]): { refs: Reached[]; given: Reached[] } {
    const a = this.a;
    const refs: Reached[] = first.map((e) => ({ e, alias: false, inside: false, via: undefined }));
    const given: Reached[] = [];
    const seen = new Map<ts.Node, Set<ts.ParameterDeclaration | undefined>>();
    const isNew = (n: ts.Node, via: ts.ParameterDeclaration | undefined): boolean => {
      const by = seen.get(n) ?? new Set();
      if (by.has(via)) return false;
      seen.set(n, by.add(via));
      return true;
    };
    const give = (call: ts.CallExpression, r: Reached): void => {
      if (isNew(call, r.via)) given.push({ ...r, e: call, alias: true });
    };
    // The calls that something of it was given to, and the parameters whose value comes back.
    const passed = new Map<ts.CallExpression, Array<{ i: number; r: Reached }>>();
    const back = new Map<ts.ParameterDeclaration, { f: FnNode; i: number; inside: boolean }>();
    const step = (r: Reached, all: Reached[]): void => {
      const x = outer(r.e);
      for (let n: ts.Node = x; n.parent; n = n.parent) {
        const call = n.parent;
        const i = ts.isCallExpression(call) ? call.arguments.indexOf(n as ts.Expression) : -1;
        if (i < 0) continue;
        passed.set(call as ts.CallExpression, [...(passed.get(call as ts.CallExpression) ?? []), { i, r }]);
        for (const b of back.values()) if (b.i === i && this.callsTo(b.f).all.has(call as ts.CallExpression)) give(call as ts.CallExpression, { ...r, inside: b.inside });
      }
      const p = x.parent;
      const f = ts.isReturnStatement(p) ? fnOf(p) : ts.isArrowFunction(p) && p.body === x ? p : undefined;
      if (f && r.via?.parent === f) {
        if (!back.has(r.via)) {
          const b = { f, i: paramsOf(f).indexOf(r.via), inside: r.inside };
          back.set(r.via, b);
          const { all: calls, spread } = this.callsTo(f);
          for (const [call, by] of passed) if (calls.has(call)) for (const y of by) if (y.i === b.i) give(call, { ...y.r, inside: b.inside });
          for (const call of spread) give(call, { ...r, via: undefined });
        }
      } else if (f && isNew(f, r.via)) for (const call of this.callsTo(f).all) give(call, r);
      for (const { to, inside } of this.namesFor(r.e)) {
        let d: ts.Node = to;
        while (ts.isBindingElement(d)) d = d.parent.parent;
        // (By a call: `f(kept)`. A default, `(x = kept) => x`, is what every call without one has.)
        const via = ts.isParameter(d) ? (d.initializer && r.e.pos >= d.pos && r.e.end <= d.end ? undefined : d) : r.via && isInside(d, r.via.parent) ? r.via : undefined;
        if (isNew(to, via)) all.push(...a.refsOf(to).map((e) => ({ e, alias: true, inside: r.inside || inside, via })));
      }
    };
    for (let [m, n] = [0, 0]; m < refs.length || n < given.length; ) {
      if (m < refs.length) step(refs[m++]!, refs);
      else step(given[n++]!, given);
    }
    return { refs, given };
  }
  /** A variable that outlives the call and keeps what the database answered: what touches it stays as it was. */
  private moduleState(at: ts.Node, name: string, first: readonly ts.Expression[]): void {
    const a = this.a;
    a.at = at;
    // (A builder of convex-helpers holds no row, and the type of one made from a thousand others is too deep for the checker.)
    const init = ts.isVariableDeclaration(at) && at.initializer ? skipOuter(at.initializer) : undefined;
    if (init && ts.isCallExpression(init) && CUSTOM_BUILDERS.has(a.importOf(init.expression)?.name ?? "")) return;
    const { refs, given } = this.reached(first);
    const whole = refs.filter((r) => !r.inside).map((r) => r.e);
    if (this.all.some((c) => (c.at === at || c.top === at) && c.problem)) return;
    if (whole.length && this.isWeak(whole[0]!) && whole.every((r) => this.keyedByCtx(r))) {
      const trigger = whole.map((r) => this.inTrigger(fnOf(r))).find(Boolean);
      if (!trigger) return;
      return this.keep(at, whole, { k: "promise", why: `\`${name}\` (${a.where(at)}), ${this.triggerWhy(trigger)}`, root: { kind: "promise-cache", at } });
    }
    const stores = [...refs, ...given].flatMap((r) => this.state.writes(r.e, r.alias));
    const by = this.state.taint(whole, refs.filter((r) => r.inside).map((r) => r.e), stores);
    if (!by) return;
    const what = `\`${norm(by.by, 40)}\` (${a.where(by.by)})`;
    const lives = ts.isVariableDeclaration(at) && !fnOf(at) ? "a module-level variable that" : this.unseen.has(fnOf(at)!) ? `which may live as long as the isolate (not every call of \`${a.nameOf(fnOf(at)!)}\` can be followed) and` : "which lives as long as the isolate and";
    const klass: Klass = { k: "promise", why: `\`${name}\` (${a.where(at)}), ${lives} ${by.how === "value" ? `keeps what ${what} read` : by.how === "tells" ? `an earlier call writes and ${what} reads` : `is written where ${what} decides`}: ${MODULE_WHY}`, root: { kind: "promise-cache", at } };
    this.keep(at, [...whole, ...stores.map((v) => v.at)], klass);
  }
  /** What touches `refs` stays as it was, for the reason of `klass`. */
  private keep(at: ts.Node, refs: readonly ts.Expression[], klass: Klass): void {
    const a = this.a;
    const blocked = new Set<FnNode>();
    const block = (f: FnNode | undefined, node: ts.Node): void => {
      if (!f || blocked.has(f)) return;
      blocked.add(f);
      if (a.candidates.has(f)) this.kept.set(f, [...(this.kept.get(f) ?? []), { node, klass }]);
      // A plain function (`remember(id, doc)`), a method: what uses it.
      else for (const u of a.usesOf(f) ?? a.refsTo(f) ?? (f.name ? a.memberRefs(f as ts.MethodDeclaration) : [])) block(fnOf(u), u);
    };
    for (const r of refs) block(fnOf(r), r);
  }
  /**
   * The variables that name the same object as `r`, or one inside it (`inside`). A string or a number has no other name:
   * assigning to a variable that started as one (`let left = LIMIT; left -= n`) changes nothing else.
   */
  private namesFor(r: ts.Expression): Array<{ to: Holder | ts.BindingElement; inside: boolean }> {
    let x = outer(r);
    let inside = false;
    for (;;) {
      const p = x.parent;
      if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) {
        const call = p.parent;
        const called = ts.isCallExpression(call) && call.expression === p;
        if (called && !(ts.isPropertyAccessExpression(p) && ["get", "at"].includes(p.name.text))) return [];
        inside = true;
        x = outer(called ? call : p);
      } else if ((ts.isBinaryExpression(p) && LOGICAL.has(p.operatorToken.kind)) || (ts.isConditionalExpression(p) && p.condition !== x)) x = outer(p);
      else break;
    }
    const p = x.parent;
    const parts = this.parts(this.a.checker.getTypeAtLocation(x));
    if (parts.every((t) => t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined))) return [];
    const named = (n: ts.BindingName, to: Holder | ts.BindingElement, deep: boolean): Array<{ to: Holder | ts.BindingElement; inside: boolean }> =>
      ts.isIdentifier(n) ? [{ to, inside: deep }] : n.elements.flatMap((el) => (ts.isBindingElement(el) ? named(el.name, el, true) : []));
    if ((ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.initializer === x) return named(p.name, p, inside);
    if (ts.isForOfStatement(p) && p.expression === x && ts.isVariableDeclarationList(p.initializer)) return p.initializer.declarations.flatMap((d) => named(d.name, d, true));
    if (ts.isBinaryExpression(p) && p.right === x && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(skipOuter(p.left))) {
      const d = this.a.declOf(skipOuter(p.left));
      return d && ts.isVariableDeclaration(d) && fnOf(d) ? [{ to: d, inside }] : [];
    }
    if (ts.isCallExpression(p) && p.expression !== x) {
      const f = this.a.functionOf(p.expression);
      const q = f && paramsOf(f)[p.arguments.indexOf(x)];
      return q && !q.dotDotDotToken ? named(q.name, q, inside) : [];
    }
    return [];
  }
  /**
   * The trigger that runs `f`, if one does. Each change has a ctx of its own in Convex (convex-helpers makes it), and
   * the triggers of a mutation share one in Ember: what the first change read would answer for the next.
   */
  private inTrigger(f: FnNode | undefined, seen = new Set<FnNode>()): string | undefined {
    if (!f || seen.has(f) || !this.a.triggerRegistrations.length) return undefined;
    seen.add(f);
    const c = this.a.candidates.get(f);
    if (c?.role === "trigger") return c.name;
    if (c?.role === "handler") return undefined;
    const uses = this.a.usesOf(f) ?? this.a.refsTo(f);
    if (!uses && this.a.triggerRegistrations.some((t) => !t.fn)) return "a trigger the analysis cannot see";
    for (const u of [...(uses ?? []).map(fnOf), fnOf(f)]) {
      const t = this.inTrigger(u, seen);
      if (t) return t;
    }
    return undefined;
  }
  private triggerWhy(trigger: string): string {
    return `keyed by \`ctx\` and used by ${trigger}: in Convex each change that fires a trigger has a \`ctx\` of its own, and in Ember the triggers of a mutation share one, so a change would be answered with what an earlier one read. Read without it in the trigger`;
  }
  private keyedByCtx(r: ts.Expression): boolean {
    const p = outer(r).parent;
    const call = p.parent;
    return ts.isPropertyAccessExpression(p) && ts.isCallExpression(call) && !!call.arguments[0] && this.isCtx(call.arguments[0]);
  }
  /** Whether `f` touches what a module-level variable keeps of the database. */
  touchesModule(f: FnNode): boolean {
    return this.kept.has(f) || this.all.some((c) => c.problem && c.touches.has(f) && c.top);
  }
}

/** An expression that gives the same value written twice, and does nothing: no member is a getter of the app. */
export function repeatable(a: Analysis, e: ts.Expression): boolean {
  const x = skipOuter(e);
  const to = (y: ts.Expression): boolean => repeatable(a, y);
  if (ts.isIdentifier(x) || ts.isLiteralExpression(x) || x.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (ts.isPropertyAccessExpression(x)) return !((a.checker.getSymbolAtLocation(x.name)?.flags ?? 0) & ts.SymbolFlags.Accessor) && to(x.expression);
  if (ts.isTemplateExpression(x)) return x.templateSpans.every((s) => to(s.expression));
  if (ts.isBinaryExpression(x)) return x.operatorToken.kind === ts.SyntaxKind.PlusToken && to(x.left) && to(x.right);
  if (ts.isElementAccessExpression(x)) return to(x.expression) && to(x.argumentExpression);
  return false;
}
const isInside = (n: ts.Node, of: ts.Node): boolean => n.getSourceFile() === of.getSourceFile() && n.pos >= of.pos && n.end <= of.end;
/** Whether the name `x` of a class (declared as `own`) hands the class itself to something, which may make an instance of it. */
function isGiven(x: ts.Identifier, own: ts.Identifier): boolean {
  const e = outer(x);
  const p = e.parent;
  if (x === own || inType(x) || ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isExportSpecifier(p) || ts.isExpressionWithTypeArguments(p)) return false;
  if (ts.isNewExpression(p) || ts.isPropertyAccessExpression(p)) return p.expression !== e;
  return !(ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword);
}
