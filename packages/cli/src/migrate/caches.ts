// Caches of Promises (#238 item 6): `const cache = new Map<Id, Promise<Doc | null>>()`, filled with loads as they are
// asked for, and a module-level `WeakMap` keyed by `ctx`. Synchronous, the same cache holds the results. It is the same
// program when every use of the cache can be seen, every value put in it is synchronous, and an entry that is empty is
// told from one that is not there. Followed: the cache in a variable, handed to project functions, returned by one
// (`cacheFor(ctx)`), kept per call in a `WeakMap`. A single `let` slot (`pending ??= load(ctx)`) is held.ts's.
//
// Here too: what a module-level variable keeps of the database (documents as much as Promises). One isolate serves
// several shards, so one tenant's rows could answer another's call: every function that touches it stays as it was.
import ts from "typescript";
import { isAsync, promiseText, isFnNode, LOGICAL, norm, promiseStatic, skipOuter, type Analysis, type FnNode, type Klass } from "./analyze.ts";
import { either, fnOf, isNull, isUndefined, outer, testOf, triesAround, type Answer, type Held } from "./held.ts";

type Holder = ts.VariableDeclaration | ts.ParameterDeclaration;
export interface Cache {
  /** Where it is declared, and its name. */
  at: ts.Node;
  name: string;
  /** The variables, parameters and functions that hold or return it, by how many maps are around the Promises. */
  holders: Map<Holder | FnNode, number>;
  types: Set<ts.TypeNode>;
  touches: Map<FnNode, ts.Node>;
  /** What is put in it, and the `.set` call. */
  starts: Array<{ e: ts.Expression; set: ts.CallExpression }>;
  takes: ts.CallExpression[];
  /** What its Promises resolve to (`Held.awaited`); undefined: not known. */
  value: Answer | undefined;
  /** What tells whether a load was kept: `has`, `size`, `keys`, a read. */
  sees: ts.Node[];
  /** Why it cannot be followed or rewritten: a reason of its own. */
  problem?: string;
  /** Why it keeps its Promises: `problem`, or a value or a user of it that stays async. */
  fail?: Klass;
}

const MAPS = new Set(["Map", "WeakMap", "ReadonlyMap"]);
const HARMLESS = new Set(["has", "delete", "clear", "keys"]);
export const MODULE_WHY = "one isolate serves several shards, so one tenant's rows could answer another's call. Make it inside the function, or in a module-level `WeakMap` keyed by `ctx`";

export class Caches {
  readonly all: Cache[] = [];
  private readonly a: Analysis;
  private readonly held: Held;
  /** `.get(key)` calls, and `.values()` calls, by the cache they read. */
  private readonly reads = new Map<ts.CallExpression, Cache>();
  private readonly sets = new Map<ts.CallExpression, Cache>();
  /** Module-level variables that keep what the database answered: the functions that touch them, and where. */
  readonly kept = new Map<FnNode, Array<{ node: ts.Node; klass: Klass }>>();
  constructor(a: Analysis, held: Held) {
    this.a = a;
    this.held = held;
  }

  /** The cache a `.get(key)` or `.values()` reads. */
  readBy(e: ts.Expression): Cache | undefined {
    const x = skipOuter(e);
    return ts.isCallExpression(x) ? this.reads.get(x) : undefined;
  }
  /** Whether `n` is the value of a `.set(key, n)` on a cache. */
  storedBy(call: ts.Node, n: ts.Node): boolean {
    return ts.isCallExpression(call) && this.sets.has(call) && call.arguments[1] === n;
  }

  /** Finds the caches of the app, before anything is classified. */
  find(sources: readonly ts.SourceFile[]): void {
    const seen = new Set<ts.Node>();
    for (const sf of sources) {
      if (sf.text.includes("Map")) {
        const visit = (n: ts.Node): void => {
          if (ts.isNewExpression(n) && !seen.has(n)) {
            const depth = this.depth(n);
            if (depth !== undefined) this.follow(n, depth, seen);
          }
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

  private follow(first: ts.NewExpression, depth: number, seen: Set<ts.Node>): void {
    const c: Cache = { at: first, name: "", holders: new Map(), types: new Set(), touches: new Map(), starts: [], takes: [], sees: [], value: undefined };
    this.all.push(c);
    const a = this.a;
    const values: Array<Answer | undefined> = [];
    const fail = (why: string) => void (c.problem ??= why);
    const lost = (n: ts.Node) => fail(`\`${norm(n, 50)}\` (${a.where(n)}) uses it where the analysis does not look. Keep it in a \`const\` of the function that uses it and call only \`get\`, \`set\`, \`has\` and \`delete\` on it`);
    const inField = (n: ts.Node) => fail(`it is kept in an object or a class (${a.where(n)}), where the analysis does not follow it. Keep it in a \`const\` of the function that uses it, or in a closure (\`const load = loader(ctx)\`)`);

    const create = (n: ts.NewExpression, d: number): void => {
      if (seen.has(n)) return;
      seen.add(n);
      for (const t of n.typeArguments ?? []) c.types.add(t);
      if (n.arguments?.length && !isNull(n.arguments[0]!) && !isUndefined(n.arguments[0]!)) fail(`it starts with entries (${a.where(n)}). Add them with \`set\``);
      let v = this.valueType(this.typeOf(n));
      for (let i = 0; i < d && v; i++) v = this.valueType(v);
      const w = v && this.held.awaited(v);
      const node = w ? undefined : this.valueNode(n, d, 0);
      if (w || node || n.typeArguments) values.push(w ? { truthy: w.truthy, maybeUndefined: w.maybeUndefined || w.empty.size > 0, nullable: w.nullable } : node && this.held.answerOf(node));
      out(n, d);
    };
    /** Where the value of `e` goes. */
    const out = (e: ts.Expression, d: number): void => {
      const x = outer(e);
      const p = x.parent;
      if (ts.isExpressionStatement(p) || testOf(x)) return;
      if (ts.isVariableDeclaration(p)) return ts.isIdentifier(p.name) ? hold(p, d) : lost(p);
      if (ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) return inField(p);
      if (ts.isParameter(p)) return hold(p, d);
      if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind;
        if (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken || op === ts.SyntaxKind.BarBarEqualsToken) {
          const to = p.right === x ? skipOuter(p.left) : undefined;
          const dl = to && ts.isIdentifier(to) ? a.declOf(to) : undefined;
          if (to && (ts.isPropertyAccessExpression(to) || ts.isElementAccessExpression(to))) return inField(p);
          if (to && !(dl && (ts.isVariableDeclaration(dl) || ts.isParameter(dl)))) return lost(p);
          if (dl) hold(dl as Holder, d);
          return out(p, d);
        }
        return LOGICAL.has(op) ? out(p, d) : lost(p);
      }
      if (ts.isConditionalExpression(p)) return out(p, d);
      if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) {
        const f = ts.isArrowFunction(p) ? p : fnOf(p);
        return f ? returned(f, d) : lost(p);
      }
      if (ts.isPropertyAccessExpression(p) && p.expression === x) return use(p, d);
      if (ts.isCallExpression(p) && p.expression !== x) {
        const callee = skipOuter(p.expression);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "set" && p.arguments[1] === x) {
          if (this.depth(callee.expression) === d + 1) return from(callee.expression, d + 1);
          return lost(p);
        }
        const f = a.functionOf(callee);
        const param = f?.parameters[p.arguments.indexOf(x)];
        if (param && ts.isIdentifier(param.name) && !param.dotDotDotToken && !p.arguments.some(ts.isSpreadElement)) return hold(param, d);
      }
      lost(p);
    };
    /** What gives `e` its value. */
    const from = (e: ts.Expression, d: number): void => {
      const x = skipOuter(e);
      if (isNull(x) || isUndefined(x)) return;
      if (ts.isNewExpression(x)) return this.depth(x) === d ? create(x, d) : lost(x);
      if (ts.isIdentifier(x)) {
        const dl = a.declOf(x);
        return dl && a.inProject(dl) && (ts.isVariableDeclaration(dl) || ts.isParameter(dl)) && ts.isIdentifier(dl.name) ? hold(dl, d) : lost(x);
      }
      if (ts.isConditionalExpression(x)) return [x.whenTrue, x.whenFalse].forEach((y) => from(y, d));
      if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return [x.left, x.right].forEach((y) => from(y, d));
      if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsToken) return from(x.right, d);
      if (ts.isCallExpression(x)) {
        const callee = skipOuter(x.expression);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "get" && this.depth(callee.expression) === d + 1) return from(callee.expression, d + 1);
        const f = a.functionOf(callee);
        if (f) return returned(f, d);
      }
      if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return inField(x);
      lost(x);
    };
    const hold = (v: Holder, d: number): void => {
      const was = c.holders.get(v);
      if (was !== undefined) return was === d ? undefined : lost(v);
      c.holders.set(v, d);
      if (v.type) c.types.add(v.type);
      const refs = a.refsOf(v);
      if (ts.isParameter(v)) {
        const f = v.parent;
        const calls = isFnNode(f) ? a.callsOf(f) : null;
        if (!calls) return fail(`it is handed to \`${isFnNode(f) ? a.nameOf(f) : norm(f, 40)}\` (${a.where(f)}), not every call of which can be followed`);
        const i = f.parameters.indexOf(v);
        for (const call of calls) {
          if (call.arguments.slice(0, i + 1).some(ts.isSpreadElement)) lost(call);
          else if (call.arguments[i]) from(call.arguments[i]!, d);
        }
        if (v.initializer) from(v.initializer, d);
      } else {
        if (exported(v)) return fail(`it is exported (${a.where(v)}), so another module may use it. ${fnOf(v) ? "" : "Keep it, and the function that reads it, in one module"}`.trim());
        const w = this.held.assigned(v);
        if (!w) return lost(v);
        for (const e of w) from(e, d);
      }
      for (const r of refs) if (!this.held.isWritten(r)) out(r, d);
    };
    const returned = (f: FnNode, d: number): void => {
      const was = c.holders.get(f);
      if (was !== undefined) return was === d ? undefined : lost(f);
      c.holders.set(f, d);
      if (isAsync(f)) return fail(`\`${a.nameOf(f)}\` (${a.where(f)}), an async function, returns it. Return it from a plain one`);
      if (f.type) c.types.add(f.type);
      for (const r of a.returnsOf(f)) if (r) from(r, d);
      const calls = a.callsOf(f);
      if (!calls) return fail(`\`${a.nameOf(f)}\` (${a.where(f)}) returns it, and not every call of it can be followed`);
      for (const call of calls) out(call, d);
    };
    const use = (p: ts.PropertyAccessExpression, d: number): void => {
      const m = p.name.text;
      const call = p.parent;
      const f = fnOf(p);
      if (f && !c.touches.has(f)) c.touches.set(f, p);
      if (!d && ["size", "keys", "has", "get", "values"].includes(m)) c.sees.push(p);
      if (m === "size") return;
      if (!ts.isCallExpression(call) || call.expression !== p || call.arguments.some(ts.isSpreadElement)) return lost(p);
      const settle = this.settler(p, f);
      if (settle && d === 0) return fail(`the \`.${settle}\` at ${a.where(call)} changes it when a load ends (\`${norm(call, 40)}\`). Once synchronous the load ends before it is put in the cache, so that runs first: remove it, the cache lives as long as the call`);
      const key = call.arguments[0];
      if (key && this.isWeak(p.expression) && !c.problem && !this.isCtx(key)) weak.push(p);
      if (HARMLESS.has(m)) return;
      if (m === "get" && key) {
        if (d) return out(call, d - 1);
        c.takes.push(call);
        this.reads.set(call, c);
        return;
      }
      if (m === "set" && call.arguments[1]) {
        if (d) from(call.arguments[1], d - 1);
        else {
          c.starts.push({ e: call.arguments[1], set: call });
          this.sets.set(call, c);
        }
        // (What `set` gives is the cache: nothing takes it in a statement, or in `ids.forEach((id) => cache.set(id, …))`.)
        const to = outer(call).parent;
        const each = ts.isArrowFunction(to) ? outer(to).parent : undefined;
        const callee = each && ts.isCallExpression(each) && each.expression !== to ? skipOuter(each.expression) : undefined;
        return ts.isExpressionStatement(to) || ts.isVoidExpression(to) || (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "forEach") ? undefined : out(call, d);
      }
      if (m === "values" && !d && this.awaitedTogether(call)) return void this.reads.set(call, c);
      lost(call);
    };
    const exported = (v: ts.VariableDeclaration) => ts.isVariableStatement(v.parent.parent) && !!ts.getModifiers(v.parent.parent)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const weak: ts.Node[] = [];

    create(first, depth);
    const vars = [...c.holders.keys()].filter((h): h is ts.VariableDeclaration => !isFnNode(h) && ts.isVariableDeclaration(h));
    const top = vars.find((v) => !fnOf(v));
    c.at = top ?? vars[0] ?? first;
    c.name = ts.isVariableDeclaration(c.at) ? c.at.name.getText() : ((n) => (n && !isFnNode(n) ? n.name.getText() : norm(first, 40)))([...c.holders.keys()][0]);
    // Module level: only per call, by the ctx.
    const shared = vars.find((v) => this.atModule(v) && !(this.isWeakVar(v) && !weak.length));
    if (shared) c.problem = `it ${fnOf(shared) ? "lives as long as the isolate" : "is at module level"}${weak.length ? ` and \`${norm(weak[0]!.parent, 50)}\` keys it by something other than \`ctx\`` : ""}: ${MODULE_WHY}`;
    const trigger = !c.problem && vars.some((v) => this.atModule(v)) ? [...c.touches.keys()].map((f) => this.inTrigger(f)).find(Boolean) : undefined;
    if (trigger) c.problem = this.triggerWhy(trigger);
    // (`new Map()` where a variable, a parameter or a function says what it is.)
    if (!values.length)
      for (const [h, d] of c.holders) {
        const node = h.type && this.dig(h.type, d);
        if (node) values.push(this.held.answerOf(node));
      }
    c.value = either(values);
    if (!c.problem) this.checkQueue(c);
    if (!c.problem) this.checkTypes(c);
    if (!c.problem) for (const t of c.takes) {
      const why = this.testWhy(c, t);
      if (why) c.problem ??= why;
    }
    for (const f of c.touches.keys()) for (let x: FnNode | undefined = f; x; x = fnOf(x)) if (a.candidates.get(x)?.mixed?.param.type && !a.candidates.get(x)?.callbacks) c.problem ??= `\`${a.nameOf(x)}\` (${a.where(x)}), which also takes an ActionCtx, uses it. Give queries and mutations a helper of their own`;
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
            const alone = this.a.typeRefs(d).every((r) => [...c.types].some((u) => u.getSourceFile() === r.getSourceFile() && u.pos <= r.pos && r.end <= u.end));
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
  presence(c: Cache, take: ts.CallExpression): { node: ts.Expression; to: "has" | "missing" | "or" } | "" | { why: string } {
    const x = outer(take);
    const p = x.parent;
    const v = c.value;
    const t = testOf(x);
    const or = ts.isBinaryExpression(p) && p.left === x && (p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || p.operatorToken.kind === ts.SyntaxKind.BarBarToken) ? p : undefined;
    const and = ts.isBinaryExpression(p) && p.left === x && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
    if (!t && !or && !and) return "";
    if (!v || v.maybeUndefined) return { why: this.unknownWhy(c, take) };
    if (t?.strict === "undefined") return "";
    if (v.truthy) return "";
    if (t?.strict === "null") return v.nullable ? { why: `\`${norm(t.node, 50)}\` (${this.a.where(t.node)}) compares it with \`null\`, which it never was in Convex and can be once synchronous. Ask \`${c.name}.has(key)\`` } : "";
    const loose = or ? or.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken : t && ts.isBinaryExpression(t.node);
    if (loose && !v.nullable) return "";
    if (t) return { node: t.node, to: t.to === "empty" ? "missing" : "has" };
    if (!or) return { why: `\`${norm(p, 50)}\` (${this.a.where(p)}) uses a missing entry as a value. Ask \`${c.name}.has(key)\`` };
    if (!repeatable(take.arguments[0]!) || !repeatable((skipOuter(take.expression) as ts.PropertyAccessExpression).expression)) return { why: `\`${norm(or, 50)}\` (${this.a.where(or)}) asks for a key that is computed there. Put the key in a \`const\` and ask \`${c.name}.has(key)\`` };
    return { node: or, to: "or" };
  }
  /** What the results of a cache are called where `take` reads it (`Item | null`), when its type is written in that file. */
  typeText(take: ts.CallExpression): string | undefined {
    const t = this.valueNode((skipOuter(take.expression) as ts.PropertyAccessExpression).expression, 0, 0);
    return t && t.getSourceFile() === take.getSourceFile() ? promiseText(t) : undefined;
  }
  /** `V` of the `Map<K, V>` a type is, `n` maps in, as it is written. */
  private dig(t: ts.TypeNode | undefined, n: number): ts.TypeNode | undefined {
    if (!t) return undefined;
    if (ts.isParenthesizedTypeNode(t)) return this.dig(t.type, n);
    if (ts.isUnionTypeNode(t)) return t.types.map((y) => this.dig(y, n)).find(Boolean);
    if (!ts.isTypeReferenceNode(t)) return undefined;
    const d = ts.isIdentifier(t.typeName) && !t.typeArguments ? this.a.declOf(t.typeName) : undefined;
    if (d && ts.isTypeAliasDeclaration(d) && !d.typeParameters) return this.dig(d.type, n);
    const v = MAPS.has(t.typeName.getText()) ? t.typeArguments?.[1] : undefined;
    return n ? this.dig(v, n - 1) : v;
  }
  /** `V` of the `Map<K, V>` that `e` is, `depth` maps in, as the source writes it. */
  private valueNode(e: ts.Expression, depth: number, hops: number): ts.TypeNode | undefined {
    const x = skipOuter(e);
    if (hops > 8) return undefined;
    if (ts.isNewExpression(x)) return depth ? this.dig(x.typeArguments?.[1], depth - 1) : x.typeArguments?.[1];
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d))) return undefined;
      if (d.type) return this.dig(d.type, depth);
      return (ts.isVariableDeclaration(d) ? (this.held.assigned(d) ?? []) : []).map((v) => this.valueNode(v, depth, hops + 1)).find(Boolean);
    }
    if (ts.isBinaryExpression(x)) return this.valueNode(x.left, depth, hops + 1) ?? this.valueNode(x.right, depth, hops + 1);
    if (!ts.isCallExpression(x)) return undefined;
    const callee = skipOuter(x.expression);
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "get" && this.depth(callee.expression) !== undefined) return this.valueNode(callee.expression, depth + 1, hops + 1);
    const f = this.a.functionOf(callee);
    return f && (f.type ? this.dig(f.type, depth) : this.a.returnsOf(f).map((r) => (r ? this.valueNode(r, depth, hops + 1) : undefined)).find(Boolean));
  }
  private testWhy(c: Cache, take: ts.CallExpression): string | undefined {
    const r = this.presence(c, take);
    return typeof r === "object" && "why" in r ? r.why : undefined;
  }
  unknownWhy(c: Cache, at: ts.Node): string {
    return `line ${this.a.line(at)} asks whether an entry is there by its value, and ${c.value ? "a result can be `undefined`" : "what its loads return is not known"}, so once synchronous an entry with nothing in it looks like a missing one. Ask \`${c.name}.has(key)\``;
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
    const classes = new Set<ts.Node>();
    const globals = new Map<string, ts.Expression[]>();
    const locals: ts.VariableDeclaration[] = [];
    const fields: Array<{ d: ts.PropertyDeclaration | ts.ParameterDeclaration; of: ts.ClassLikeDeclaration }> = [];
    for (const sf of sources) {
      const visit = (n: ts.Node): void => {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && ts.isVariableDeclarationList(n.parent)) {
          const f = fnOf(n);
          if (!f) this.moduleState(n, n.name.text, a.varRefs(n));
          else if (!a.candidates.has(f)) locals.push(n);
        } else if (ts.isPropertyDeclaration(n) && ts.isIdentifier(n.name)) {
          if (ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) this.moduleState(n, n.name.text, a.memberRefs(n));
          else fields.push({ d: n, of: n.parent });
        } else if (ts.isParameter(n) && ts.isConstructorDeclaration(n.parent) && ts.isIdentifier(n.name) && ts.getModifiers(n)?.length) fields.push({ d: n, of: n.parent.parent });
        else if (ts.isNewExpression(n) && ts.isIdentifier(skipOuter(n.expression)) && this.atModule(n)) {
          const d = a.declOf(skipOuter(n.expression));
          if (d) classes.add(d);
        } else if (ts.isIdentifier(n) && n.text === "globalThis") {
          const p = outer(n).parent;
          if (ts.isPropertyAccessExpression(p)) globals.set(p.name.text, [...(globals.get(p.name.text) ?? []), p]);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    for (const { d, of } of fields) if (classes.has(of) || (ts.isClassExpression(of) && ts.isVariableDeclaration(of.parent) && classes.has(of.parent))) this.moduleState(d, (d.name as ts.Identifier).text, a.memberRefs(d));
    for (const d of locals) {
      const refs = a.refsOf(d);
      if (refs.some((r) => fnOf(r) !== fnOf(d)) && refs.some((r) => this.saved(r).length) && this.atModule(d)) this.moduleState(d, d.name.getText(), refs);
    }
    for (const [name, refs] of globals) this.moduleState(refs[0]!, `globalThis.${name}`, refs);
  }
  private readonly once = new Map<FnNode, boolean>();
  /** Whether `n` runs when the module loads: outside any function, or in one that is called there. */
  private atModule(n: ts.Node): boolean {
    const f = fnOf(n);
    if (!f) return true;
    const hit = this.once.get(f);
    if (hit !== undefined) return hit;
    this.once.set(f, false);
    if (this.a.candidates.has(f) || this.a.actionHandlers.has(f)) return false;
    const uses = this.a.usesOf(f);
    // (Not every use is seen, `export default function memoize`: it may be.)
    const at = uses ? uses.some((u) => ts.isCallExpression(u.parent) && u.parent.expression === u && this.atModule(u)) : !isAsync(f);
    this.once.set(f, at);
    return at;
  }
  /** A variable that outlives the call and keeps what the database answered: what touches it stays as it was. */
  private moduleState(at: ts.Node, name: string, first: readonly ts.Expression[]): void {
    const a = this.a;
    // Under other names too: `const m = cache`, `put(cache, id, doc)`, and what is inside it (`const list = cache.get(id)`).
    const refs = first.map((e) => ({ e, alias: false, inside: false }));
    const seen = new Set<ts.Node>();
    for (const r of refs)
      for (const { to, inside } of this.namesFor(r.e)) {
        if (seen.has(to)) continue;
        seen.add(to);
        refs.push(...a.refsOf(to).map((e) => ({ e, alias: true, inside: r.inside || inside })));
      }
    const whole = refs.filter((r) => !r.inside).map((r) => r.e);
    if (this.all.some((c) => c.at === at && c.problem)) return;
    if (whole.length && this.isWeak(whole[0]!) && whole.every((r) => this.keyedByCtx(r))) {
      const trigger = whole.map((r) => this.inTrigger(fnOf(r))).find(Boolean);
      if (!trigger) return;
      return this.keep(at, whole, { k: "promise", why: `\`${name}\` (${a.where(at)}), ${this.triggerWhy(trigger)}`, root: { kind: "promise-cache", at } });
    }
    const stores = refs.flatMap((r) => this.saved(r.e, r.alias).map((v) => ({ ...v, at: r.e })));
    const saved = stores.find((v) => v.of.some((e) => this.fromDb(e, v.key, 0)))?.of[0];
    if (!saved) return;
    const klass: Klass = { k: "promise", why: `\`${name}\` (${a.where(at)}), ${ts.isVariableDeclaration(at) && !fnOf(at) ? "a module-level variable" : "which lives as long as the isolate,"} that keeps what \`${norm(saved, 40)}\` (${a.where(saved)}) read: ${MODULE_WHY}`.replace("isolate, that", "isolate and"), root: { kind: "promise-cache", at } };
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
      const q = this.a.functionOf(p.expression)?.parameters[p.arguments.indexOf(x)];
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
    return this.kept.has(f) || this.all.some((c) => c.problem && c.touches.has(f) && !fnOf(c.at));
  }
  /**
   * What a reference to a module-level variable puts in it: `x = v`, `x.set(k, v)`, `x[k] = v`, `x.push(v)`. With the
   * names its key is made of: what is computed from those alone (`x.set(source, new RegExp(source))`) is the same for all.
   */
  private saved(r: ts.Expression, alias = false): Array<{ of: readonly ts.Expression[]; key: ReadonlySet<ts.Declaration> }> {
    const names = (e: ts.Expression | undefined): Set<ts.Declaration> => {
      const out = new Set<ts.Declaration>();
      const visit = (n: ts.Node): void => {
        const d = ts.isIdentifier(n) ? this.a.declOf(n) : undefined;
        if (d) out.add(d);
        ts.forEachChild(n, visit);
      };
      if (e) visit(e);
      return out;
    };
    let x = outer(r);
    let key: ts.Expression | undefined;
    while ((ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent)) && x.parent.expression === x) {
      const call = x.parent.parent;
      if (ts.isPropertyAccessExpression(x.parent) && ts.isCallExpression(call) && call.expression === x.parent) {
        const m = x.parent.name.text;
        if (call.arguments.some((y) => this.a.ctxPath(y))) return []; // (`counter.add(ctx, …)`: a component's client)
        if (m === "get" || m === "at") {
          x = outer(call); // `byName.get(name)!.push(doc)`
          continue;
        }
        const args = call.arguments.map((y) => (ts.isSpreadElement(y) ? y.expression : y));
        if (m === "set") return [{ of: args.slice(1), key: names(args[0]) }];
        return ["add", "push", "unshift"].includes(m) ? [{ of: args, key: new Set() }] : [];
      }
      if (ts.isElementAccessExpression(x.parent)) key = x.parent.argumentExpression;
      x = outer(x.parent);
    }
    const p = x.parent;
    if (alias && x === outer(r)) return []; // (another value for that name)
    return ts.isBinaryExpression(p) && p.left === x && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment ? [{ of: [p.right], key: names(key) }] : [];
  }
  /** Whether a value comes from the database or from who is signed in: read there, held in a variable, or a document by its type. */
  private fromDb(e: ts.Expression, key: ReadonlySet<ts.Declaration>, depth: number): boolean {
    if (depth > 8 || !fnOf(e)) return false;
    const own = ts.isIdentifier(skipOuter(e)) ? this.a.declOf(skipOuter(e)) : undefined;
    if (own && key.has(own)) return false;
    const t = this.a.checker.getTypeAtLocation(skipOuter(e));
    if (this.parts(t).some((p) => this.isDoc(p) || (this.a.checker.isArrayType(p) && this.parts(this.a.checker.getTypeArguments(p as ts.TypeReference)[0] ?? p).some((q) => this.isDoc(q))))) return true;
    const eff = this.held.total(e);
    if (eff.reads.size) return true;
    let hit = false;
    const visit = (n: ts.Node): void => {
      if (hit || isFnNode(n)) return;
      if (ts.isCallExpression(n) && this.a.ctxPath(n.expression)?.[1] === "auth") hit = true;
      else if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) {
        let d: ts.Node | undefined = this.a.declOf(n);
        if (d && key.has(d as ts.Declaration)) return;
        while (d && (ts.isBindingElement(d) || ts.isObjectBindingPattern(d) || ts.isArrayBindingPattern(d))) d = d.parent;
        if (d && ts.isParameter(d) && isFnNode(d.parent)) hit = this.given(d, d.parent).some((v) => v === "unseen" || this.fromDb(v, new Set(), depth + 1));
        else if (d && ts.isVariableDeclaration(d) && this.a.inProject(d) && fnOf(d)) {
          const of = d.parent.parent;
          const values = ts.isForOfStatement(of) ? [of.expression] : ts.isIdentifier(d.name) ? (this.held.assigned(d) ?? []) : d.initializer ? [d.initializer] : [];
          hit = values.some((v) => !(v.pos <= n.pos && v.end >= n.end) && this.fromDb(v, key, depth + 1));
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(e);
    return hit;
  }
  /** What a parameter is given: the argument of each call, or for a callback (`rows.map((r) => ...)`) what it runs over. */
  private given(d: ts.ParameterDeclaration, f: FnNode): Array<ts.Expression | "unseen"> {
    const c = this.a.candidates.get(f);
    if (c?.role === "handler" || this.a.ctxPath(d.name as ts.Expression)) return []; // the client's arguments
    const uses = this.a.usesOf(f);
    if (!uses) return ["unseen"];
    const i = f.parameters.indexOf(d);
    return uses.flatMap((u) => {
      const call = u.parent as ts.CallExpression;
      if (call.expression === u) return call.arguments[i] ?? [];
      const callee = skipOuter(call.expression);
      return [...(ts.isPropertyAccessExpression(callee) ? [callee.expression] : []), ...call.arguments.filter((x) => x !== u && !isFnNode(skipOuter(x)))].map((x) => (ts.isSpreadElement(x) ? x.expression : x));
    });
  }
  private isDoc(t: ts.Type): boolean {
    return !(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && !!t.getProperty("_id") && !!t.getProperty("_creationTime");
  }
}

/** An expression that gives the same value written twice. */
export function repeatable(e: ts.Expression): boolean {
  const x = skipOuter(e);
  if (ts.isIdentifier(x) || ts.isLiteralExpression(x) || x.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (ts.isPropertyAccessExpression(x)) return repeatable(x.expression);
  if (ts.isTemplateExpression(x)) return x.templateSpans.every((s) => repeatable(s.expression));
  if (ts.isBinaryExpression(x)) return x.operatorToken.kind === ts.SyntaxKind.PlusToken && repeatable(x.left) && repeatable(x.right);
  if (ts.isElementAccessExpression(x)) return repeatable(x.expression) && repeatable(x.argumentExpression);
  return false;
}
/** Whether an error of either is answered by a `try` of its own function (they are in different ones). */
export const inTry = (n: ts.Node): ts.TryStatement | undefined => {
  const f = fnOf(n);
  return f && triesAround(n, f)[0];
};
