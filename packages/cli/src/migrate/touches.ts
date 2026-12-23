// What a call reads and writes of the database, by table (#534): what two calls that take turns in Convex may not share.
// In Convex the calls of `Promise.all([grant(ctx), isAdmin(ctx)])` go on by turns, one step at each `await`; once they are
// synchronous the first ends before the second begins. So `isAdmin` sees what `grant` wrote, and did not before.
//
// Everything that is not known here is `ALL`: a table that nothing names, and a call that is not followed and may come to
// a `ctx` (`mayReach`): it is given what may hold one, or it is a value that the app made, which may keep one. A function
// of a package or of the language that is given strings and rows has none. `changes` is what a call changes that is no
// table and that others may see, unless the call itself made it (`isOwn`): by its roots, which are the variables that hold
// it (`roots`). What a function changes of its parameter is changed, at the call, of the roots of that argument (`given`).
// `sees` is the variables that it reads and that may be changed.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, outerOf, promiseStatic, skipOuter } from "./analyze.ts";
import { QUERY_TERMINALS } from "./apis.ts";

const ALL = "*";
const READS = new Set(["get", "query", "normalizeId"]);
/** Of `ctx.scheduler` and `ctx.storage`. */
const ASKS = new Set(["get", "list", "getUrl", "getMetadata"]);
/** What the language has that changes nothing it is given or called on. (With `getDate`, `toISOString`, `isInteger`: `isPure`.) */
const PURE = new Set(
  "UTC encode decode btoa atob randomUUID digest sign verify importKey exportKey deriveBits deriveKey encrypt decrypt format formatToParts localeCompare normalize trunc sqrt pow log2 log10 subarray with toSpliced encodeURIComponent decodeURIComponent encodeURI decodeURI map filter some every find findIndex findLast findLastIndex includes indexOf lastIndexOf slice concat join flat flatMap reduce reduceRight at keys values entries fromEntries has get isArray from of toString toISOString toFixed getTime now trim trimStart trimEnd split startsWith endsWith toLowerCase toUpperCase padStart padEnd repeat replaceAll replace match test charAt charCodeAt codePointAt substring stringify parse min max floor ceil round abs random toSorted toReversed all resolve String Number Boolean BigInt Date Set Map Error log warn error debug info forEach eq neq gt gte lt lte and or not field search collect first take unique paginate order withIndex withSearchIndex".split(" "),
);

const isPure = (name: string): boolean => PURE.has(name) || (/^(get|to|is)[A-Z]/.test(name) && name !== "getRandomValues");
/** Of those, the ones that make a new list or object, of the same elements. */
const NEW = new Set("map filter slice concat flat flatMap split keys values entries from of fromEntries toSorted toReversed Array".split(" "));
/** What Convex has on a ctx. */
const OF_CONVEX = new Set("auth db innerDb storage scheduler runQuery runMutation runAction vectorSearch meta".split(" "));
/** What a type has that is a ctx, or a part of one. */
const OF_CTX = ["auth", "db", "runQuery", "runMutation", "runAction"];

/**
 * What holds a value: a variable or a parameter; for `this`, the function that has it; a function of a package, for what
 * it gives; what the app put on its ctx; anything.
 */
type Held = ts.Node | "ctx" | "any";
export interface Touches {
  reads: Set<string>;
  writes: Set<string>;
  /** What is changed, and how: `add` (to a `Set`) and `=true` come out the same in any order, "" does not. */
  changes: Map<Held, string>;
  sees: Set<Held>;
}
interface Own extends Touches {
  /** The code it runs that is written elsewhere: bodies of functions, initial values. */
  runs: ts.Node[];
  /** The functions among it, and what gives each its arguments: the call, or the one that it is a callback of. */
  calls: Array<{ f: FnNode; x: ts.CallExpression | ts.NewExpression | undefined }>;
}
const isShared = (x: ReadonlySet<string>, y: ReadonlySet<string>): boolean => (x.size > 0 && y.has(ALL)) || (y.size > 0 && x.has(ALL)) || [...x].some((t) => y.has(t));
const change = (to: Map<Held, string>, what: Held, how: string): unknown => to.set(what, (to.get(what) ?? how) === how ? how : "");
const isChanged = (x: Touches, y: Touches): boolean =>
  (x.changes.has("any") && y.sees.size + y.changes.size > 0) || (x.changes.size > 0 && y.sees.has("any")) || [...x.changes].some(([d, how]) => y.sees.has(d) || (y.changes.has(d) && (!how || y.changes.get(d) !== how)));
/** Whether one reads what the other writes or changes, or both change it in a way that depends on the order. */
export const clash = (x: Touches, y: Touches): boolean => isShared(x.reads, y.writes) || isShared(x.writes, y.reads) || isChanged(x, y) || isChanged(y, x);

export class Database {
  private readonly a: Analysis;
  private readonly own = new Map<ts.Node, Own>();
  private readonly known = new Map<ts.Node, Touches>();
  private readonly asking = new Set<ts.Node>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** What `n` does as it runs, with the functions it calls, and the triggers of what it writes. */
  of(n: ts.Node): Touches {
    const hit = this.known.get(n);
    if (hit) return hit;
    const all: Touches = { reads: new Set(), writes: new Set(), changes: new Map(), sees: new Set() };
    const seen = new Set<ts.Node>([n]);
    for (const x of seen) {
      const own = this.ownOf(x);
      for (const t of own.reads) all.reads.add(t);
      for (const t of own.writes) all.writes.add(t);
      for (const [d, how] of own.changes) change(all.changes, d, how);
      for (const d of own.sees) all.sees.add(d);
      for (const y of own.runs) seen.add(y); // (a `Set` goes on to what is added)
    }
    this.given(n, all.changes, seen);
    this.known.set(n, all);
    return all;
  }
  /** What is changed of a parameter of a function in `seen` is changed of what its calls there give it. */
  private given(n: ts.Node, changes: Map<Held, string>, seen: ReadonlySet<ts.Node>): void {
    const next = [...changes];
    const done = new Map<Held, string>();
    const callsOf = new Map<FnNode, Array<{ in_: ts.Node; x: ts.CallExpression | ts.NewExpression | undefined }>>();
    if (next.length) for (const in_ of seen) for (const { f, x } of this.ownOf(in_).calls) callsOf.get(f)?.push({ in_, x }) ?? callsOf.set(f, [{ in_, x }]);
    for (const [d, how] of next) {
      const f = typeof d === "string" ? undefined : ts.isParameter(d) ? d.parent : isFnNode(d) ? d : undefined;
      const body = f && (f as FnNode).body;
      if (!f || !body || body === n || !seen.has(body) || done.get(d) === how || done.get(d) === "") continue;
      done.set(d, how);
      if (!this.isIn(n, f)) changes.delete(d);
      const to = new Map<Held, string>();
      const calls = callsOf.get(f as FnNode) ?? [];
      if (!calls.length) to.set("any", "");
      for (const { in_, x } of calls) for (const e of x ? this.argsOf(x, f as FnNode, d) : []) e ? this.changed(e, how, to, in_, true) : to.set("any", "");
      for (const [y, as] of to) {
        change(changes, y, as);
        next.push([y, as]);
      }
    }
  }
  /** What the call `x` gives `f` for its parameter `d`, or for its `this` (undefined: not known). */
  private argsOf(x: ts.CallExpression | ts.NewExpression, f: FnNode, d: Held): Array<ts.Expression | undefined> {
    const callee = skipOuter(x.expression);
    const args = [...(x.arguments ?? [])];
    const on = ts.isPropertyAccessExpression(callee) ? [callee.expression] : [];
    if (d === (f as ts.Node)) return ts.isNewExpression(x) ? [] : on;
    if (callee !== f && this.functionOf(callee) !== f && !ts.isNewExpression(x)) {
      // (A callback: what the array, or the function of a package, has.)
      return this.functionOf(callee) ? [undefined] : [...on, ...args.filter((e) => !isFnNode(skipOuter(e)) && this.callback(e) !== f)];
    }
    const i = f.parameters.indexOf(d as ts.ParameterDeclaration);
    const spread = args.findIndex((e) => ts.isSpreadElement(e));
    const p = f.parameters[i];
    if (!p) return [undefined];
    const all = spread >= 0 && spread <= i ? args.slice(spread) : p.dotDotDotToken ? args.slice(i) : args.slice(i, i + 1);
    return p.initializer ? [...all, p.initializer] : all;
  }
  /** Whether it is known to do nothing but read. */
  isRead(n: ts.Node): boolean {
    const { writes, changes } = this.of(n);
    return !writes.size && !changes.size;
  }
  /** Whether what it does is gone when `fn` throws: it only changes what `fn` declares. */
  isGoneWith(n: ts.Node, fn: ts.Node): boolean {
    const { writes, changes } = this.of(n);
    return !writes.size && [...changes.keys()].every((d) => typeof d !== "string" && ts.isVariableDeclaration(ownerOf(d)) && this.isIn(d, fn));
  }
  /** The `Set` that both add to. */
  bothAdd(x: ts.Node, y: ts.Node): ts.Node | undefined {
    const other = this.of(y).changes;
    for (const [d, how] of this.of(x).changes) if (how === "add" && other.get(d) === how && typeof d !== "string") return d;
    return undefined;
  }
  /** A call on a ctx, which Convex does at once, whole. (Not a write that has a trigger to run.) */
  isAtOnce(x: ts.Expression): boolean {
    const n = skipOuter(x);
    if (!ts.isCallExpression(n)) return false;
    const segs = this.a.ctxPath(n.expression);
    const isWrite = segs?.[1] === "db" && segs.length === 3 && !READS.has(segs[2]!);
    return (this.a.isSyncCtxCall(n) && !(isWrite && this.a.triggersOf(this.tableOf(n)).length)) || this.a.isQueryTerminal(n);
  }
  /** Two writes that wait for each other's triggers, and are given nothing that these change. */
  takeTurns(x: ts.Expression, y: ts.Expression): boolean {
    const [a, b] = [this.lockedWrite(x), this.lockedWrite(y)];
    return !!a && !!b && !a.some((e) => clash(this.of(e), this.of(y))) && !b.some((e) => clash(this.of(e), this.of(x)));
  }
  /**
   * `ctx.db.insert("docs", doc)`, or a `list.map((x) => ctx.db.delete(x._id))` of them, to a table that has a trigger: the
   * arguments. convex-helpers has one lock for all such writes, which each holds until its triggers are done, and which
   * they take in the order they were made: two of them are done one after the other, in Convex too.
   */
  private lockedWrite(e: ts.Expression): readonly ts.Expression[] | undefined {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (!ts.isCallExpression(x)) return undefined;
    const segs = this.a.ctxPath(x.expression);
    if (segs) return segs[1] === "db" && segs.length === 3 && !READS.has(segs[2]!) && this.a.hasTriggers(this.tableOf(x)) ? x.arguments : undefined;
    const callee = skipOuter(x.expression);
    const each = ts.isPropertyAccessExpression(callee) && callee.name.text === "map" && x.arguments.length === 1 ? skipOuter(x.arguments[0]!) : undefined;
    return each && ts.isArrowFunction(each) && !ts.isBlock(each.body) ? this.lockedWrite(ts.isAwaitExpression(each.body) ? each.body.expression : each.body) : undefined;
  }

  private ownOf(n: ts.Node): Own {
    const hit = this.own.get(n);
    if (hit) return hit;
    const own: Own = { reads: new Set(), writes: new Set(), changes: new Map(), sees: new Set(), runs: [], calls: [] };
    this.own.set(n, own);
    const all = (): void => {
      own.reads.add(ALL);
      own.writes.add(ALL);
      own.changes.set("any", "");
    };
    const visit = (x: ts.Node): void => {
      if (ts.isTypeNode(x)) return;
      if (ts.isCallExpression(x) || ts.isNewExpression(x)) this.call(x, own, n, all);
      else if (ts.isTaggedTemplateExpression(x)) all();
      else if (ts.isDeleteExpression(x)) this.write(x.expression, "", own, n);
      else if ((ts.isPrefixUnaryExpression(x) || ts.isPostfixUnaryExpression(x)) && (x.operator === ts.SyntaxKind.PlusPlusToken || x.operator === ts.SyntaxKind.MinusMinusToken)) this.write(x.operand, "", own, n);
      else if (ts.isBinaryExpression(x) && x.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.operatorToken.kind <= ts.SyntaxKind.LastAssignment) this.write(x.left, howOf(x), own, n);
      else if (x.kind === ts.SyntaxKind.ThisKeyword) own.sees.add(thisOf(x));
      else if (ts.isIdentifier(x)) {
        if (this.isOnCtx(x)) own.sees.add("ctx");
        const d = this.isFilled(x) ? undefined : this.sharedOf(x, n);
        if (d) this.names(d, own.sees);
      }
      else if (ts.isPropertyAccessExpression(x)) {
        const g = this.a.declOf(x.name);
        for (const y of [...this.a.callers.records.membersOf(x.name.text), ...(g && !this.a.inProject(g) && this.isSeen(g) ? [g] : [])]) if (ts.isGetAccessor(y) && y.body) own.runs.push(y.body);
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
    return own;
  }
  private call(x: ts.CallExpression | ts.NewExpression, own: Own, n: ts.Node, all: () => void): void {
    const a = this.a;
    const run = (f: FnNode, by?: ts.CallExpression | ts.NewExpression): void => {
      if (!f.body) return;
      own.runs.push(f.body, ...f.parameters.flatMap((p) => p.initializer ?? []));
      own.calls.push({ f, x: by });
    };
    const callee = skipOuter(x.expression);
    const segs = ts.isCallExpression(x) ? a.ctxPath(callee) : undefined;
    if (segs?.[0] === "ctx") {
      const [, member, op] = segs;
      if (member === "auth" || op === "normalizeId") return;
      if ((member === "db" || member === "innerDb") && op && segs.length === 3) {
        const t = this.tableOf(x as ts.CallExpression);
        if (READS.has(op)) return void own.reads.add(t);
        own.writes.add(t);
        if (op !== "insert") own.reads.add(t); // (which of two that write one row is the last)
        // (`innerDb`, that a trigger has: the database without them.)
        for (const f of member === "db" ? a.triggersOf(t) : []) f ? run(f) : all();
      } else if (member === "db") own.reads.add("_system");
      else if ((member === "scheduler" || member === "storage") && op) (ASKS.has(op) ? own.reads : own.writes).add(`_${member}`);
      else if (member === "runQuery") own.reads.add(ALL);
      else all();
      return;
    }
    // (`authComponent.getAuthUser(ctx)`: of the component's own tables.)
    if (ts.isCallExpression(x) && a.auth?.classify(x)?.k === "sync" && !(ts.isPropertyAccessExpression(callee) && callee.name.text === "setUserId")) return void own.reads.add("_auth");
    for (const e of x.arguments ?? []) {
      const f = isFnNode(skipOuter(e)) ? undefined : this.callback(e);
      if (f) run(f, x); // (`ids.map(load)`, `rows.filter(R.isOpen)`)
    }
    if (ts.isCallExpression(x) && promiseStatic(x)) this.list(x.arguments[0], own);
    if (isFnNode(callee) || a.importOf(callee)?.module === "convex/values") return; // (walked; `new ConvexError(...)`)
    const f = ts.isCallExpression(x) ? this.functionOf(callee) : undefined;
    if (f?.body && a.declaredAs(callee).length <= 1) {
      // (There, `ctx.org` is a member of what it is given.)
      if (!a.inProject(f) && x.arguments?.some((e) => a.ctxPath(skipOuter(e)))) own.sees.add("ctx");
      return run(f, x as ts.CallExpression);
    }
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
    if (ts.isPropertyAccessExpression(callee) && QUERY_TERMINALS.has(name) && ts.isCallExpression(x) && a.isQueryTerminal(x)) return this.query(callee.expression, own);
    if (this.isLibrary(a.checker.getResolvedSignature(x)?.declaration)) {
      // (One of the language's calls what it is given, and nothing else.)
      if (x.arguments?.some((e) => this.isUnseen(e))) return all();
      const on = ts.isPropertyAccessExpression(callee) && !["assign", "defineProperty", "defineProperties", "setPrototypeOf", "freeze"].includes(name) ? callee.expression : x.arguments?.[0];
      if (!isPure(name) && !(on && ts.isIdentifier(on) && on.text === "Math") && !ts.isNewExpression(x)) on ? this.changed(on, name === "add" && ts.isExpressionStatement(outerOf(x).parent) && this.isSet(on) ? "add" : "", own.changes, n) : own.changes.set("any", "");
      return;
    }
    if (ts.isPropertyAccessExpression(callee) && PURE.has(name) && this.isQuery(callee.expression)) return; // (`q.withIndex(...)`)
    if (this.isRange(callee)) return;
    if (ts.isNewExpression(x) && this.made(callee, own)) return;
    if (this.mayReach(x)) return all();
    for (const e of x.arguments ?? []) if (!this.isOwn(e, n, true)) this.changed(e, "", own.changes, n);
  }
  /** The calls that `Promise.all(ps)` or `Promise.all([p, q])` waits for, started under a name. */
  private list(e: ts.Expression | undefined, own: Own): void {
    const x = e && skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (!x) return;
    if (ts.isArrayLiteralExpression(x)) return x.elements.forEach((y) => this.list(y, own));
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    if (!init) return;
    own.runs.push(init);
    this.list(init, own);
  }
  /** What is put in the list, the map or the object that `d` holds, by any name; the calls of the app that are given it. */
  private fills(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement): { put: readonly ts.Expression[]; given: ReadonlyArray<{ x: ts.CallExpression; f: FnNode; i: number }> } {
    const hit = this.filled.get(d);
    if (hit) return hit;
    const put: ts.Expression[] = [];
    const given: Array<{ x: ts.CallExpression; f: FnNode; i: number }> = [];
    const all = { put, given };
    this.filled.set(d, all);
    for (const r of this.a.references.of(d)) {
      let e: ts.Node = outerOf(r);
      while (ts.isPropertyAccessExpression(e.parent) || (ts.isElementAccessExpression(e.parent) && e.parent.expression === e)) e = outerOf(e.parent);
      const p = e.parent;
      if (ts.isBinaryExpression(p) && p.left === e && e !== outerOf(r)) put.push(p.right);
      else if (ts.isVariableDeclaration(p) && p.initializer === e && ts.isIdentifier(p.name)) {
        const other = this.fills(p);
        put.push(...other.put);
        given.push(...other.given);
      } else if (ts.isCallExpression(p)) {
        const callee = skipOuter(p.expression);
        const isOn = p.expression === e;
        if (!isOn && isValue(this.a.checker.getTypeAtLocation(e as ts.Expression))) continue;
        const f = isOn ? undefined : this.functionOf(callee);
        if (f) given.push({ x: p, f, i: p.arguments.indexOf(e as ts.Expression) });
        else if (!isPure(ts.isPropertyAccessExpression(callee) ? callee.name.text : "")) put.push(...p.arguments.filter((y) => y !== e));
      }
    }
    return all;
  }
  private readonly filled = new Map<ts.Node, ReturnType<Database["fills"]>>();
  /** Whether all of it is `isOwn`. */
  private isFilledOwn(d: ts.VariableDeclaration, isOwn: (x: ts.Expression) => boolean): boolean {
    if (this.asking.has(d)) return (this.isCut = true);
    this.asking.add(d);
    const { put, given } = this.fills(d);
    const ok = !given.length && put.every(isOwn);
    this.asking.delete(d);
    this.isWhole();
    return ok;
  }
  /** `new Denied("...")`: what making one of a class of the app runs. False when it is not all seen. */
  private made(callee: ts.Expression, own: Own, depth = 0): boolean {
    const d = ts.isIdentifier(callee) ? this.a.declOf(callee) : undefined;
    if (this.isLibrary(d) || this.a.importOf(callee)?.module === "convex/values") return true;
    if (!d || !ts.isClassDeclaration(d) || !this.isSeen(d) || depth > 8) return false;
    for (const m of d.members) {
      if (ts.isConstructorDeclaration(m) && m.body) {
        own.runs.push(m.body);
        own.calls.push({ f: m as unknown as FnNode, x: callee.parent as ts.NewExpression });
      }
      else if (ts.isPropertyDeclaration(m) && m.initializer && !isFnNode(skipOuter(m.initializer))) own.runs.push(m.initializer);
    }
    const base = d.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
    return !base || this.made(skipOuter(base.expression), own, depth + 1);
  }

  /**
   * Of the app, or of a package of the same repository: its source is in the program, by a workspace link or a path of the
   * tsconfig. It is read for what it does, and nothing else: a call on a ctx there is not followed (`ctxPath` is the app's).
   */
  private isSeen(d: ts.Node): boolean {
    const sf = d.getSourceFile();
    return this.a.inProject(d) || (!sf.isDeclarationFile && /\.[cm]?tsx?$/.test(sf.fileName) && !/\/node_modules\//.test(sf.fileName));
  }
  private functionOf(e: ts.Expression): FnNode | undefined {
    const x = skipOuter(e);
    const f = this.a.functionOf(x);
    if (f || !(ts.isIdentifier(x) || ts.isPropertyAccessExpression(x))) return f;
    const d = this.a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
    return d && !this.a.inProject(d) && this.isSeen(d) && !this.a.reassigned(d) ? this.a.bodyOf(d) : undefined;
  }
  private valuesIn(d: ts.VariableDeclaration): ts.Expression[] | null {
    return this.a.assignedValues(d, this.isSeen(d));
  }
  /** A function that is named: `load`, `R.isOpen`. */
  private callback(e: ts.Expression): FnNode | undefined {
    const x = skipOuter(e);
    return isFnNode(x) ? x : ts.isIdentifier(x) || (ts.isPropertyAccessExpression(x) && this.a.declaredAs(x.name).length <= 1) ? this.functionOf(x) : undefined;
  }
  /** Of the language, or of what runs it: `console` and `Buffer` are declared by `@types/node` and the like. */
  private isLibrary(d: ts.Node | undefined): boolean {
    const sf = d?.getSourceFile();
    return !!sf && (this.a.program.isSourceFileDefaultLibrary(sf) || GLOBALS.test(sf.fileName));
  }
  /** A function that is given to be called, and is not seen: `ids.map(load)`, of a `load` that came by a parameter. */
  private isUnseen(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (isFnNode(x) || this.callback(x) || !this.a.checker.getContextualType(e)?.getCallSignatures().length) return false;
    return !(ts.isIdentifier(x) && this.isLibrary(this.a.declOf(x))); // (`filter(Boolean)`)
  }
  /** Whether a call that is not followed may come to a ctx: what it is given, or what it is a member of, may hold one. */
  private mayReach(x: ts.CallExpression | ts.NewExpression): boolean {
    if (x.arguments?.some((e) => this.holds(e))) return true;
    // `f(...)`, `ns.f(...)`: an import of what the app does not write. All else may be a value made with a ctx.
    let e = skipOuter(x.expression);
    while (ts.isPropertyAccessExpression(e)) e = skipOuter(e.expression);
    if (!ts.isIdentifier(e)) return true;
    const own = this.a.symbolOf(e)?.declarations?.[0];
    const d = this.a.declOf(e);
    const isImport = !!own && (ts.isImportSpecifier(own) || ts.isImportClause(own) || ts.isNamespaceImport(own));
    // (`console.log(...)` in an app without the types of what runs it.)
    if (!d && !own) return !["console", "process", "Buffer"].includes(e.text);
    return !(isImport || this.isLibrary(d)) || (!!d && this.isSeen(d));
  }
  private holds(e: ts.Expression): boolean {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (isFnNode(x)) return false; // (walked where it is written)
    if (ts.isArrayLiteralExpression(x)) return x.elements.some((y) => this.holds(y));
    if (ts.isObjectLiteralExpression(x))
      return x.properties.some((p) => (ts.isPropertyAssignment(p) ? this.holds(p.initializer) : ts.isSpreadAssignment(p) ? this.holds(p.expression) : ts.isShorthandPropertyAssignment(p) ? this.holds(p.name) : false));
    return !this.callback(x) && this.mayHold(this.a.checker.getTypeAtLocation(x), x, 2);
  }
  /** Whether a value of the type may hold a ctx, up to `depth` levels in: a ctx, a function (made with one), or no type. */
  private mayHold(t: ts.Type, at: ts.Node, depth: number): boolean {
    const { checker } = this.a;
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) return !(t.flags & ts.TypeFlags.StringLike);
    if (t.isUnion()) return t.types.some((x) => this.mayHold(x, at, depth));
    if (t.isIntersection()) return !t.types.some((x) => x.flags & VALUE) && t.types.some((x) => this.mayHold(x, at, depth));
    if (!(t.flags & ts.TypeFlags.Object)) return false;
    const args = (t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t as ts.TypeReference) : [];
    // (After those it declares comes its own `this`.)
    if (args.slice(0, checker.isTupleType(t) ? undefined : ((t as ts.TypeReference).target?.typeParameters?.length ?? 0)).some((x) => this.mayHold(x, at, depth))) return true;
    if (checker.isArrayType(t) || checker.isTupleType(t) || this.isLibrary(t.symbol?.declarations?.[0])) return t.getCallSignatures().length > 0;
    if (t.getCallSignatures().length || OF_CTX.some((k) => t.getProperty(k))) return true;
    if (!depth) return false;
    return [...t.getProperties().map((p) => checker.getTypeOfSymbolAtLocation(p, at)), ...checker.getIndexInfosOfType(t).map((i) => i.type)].some((x) => this.mayHold(x, at, depth - 1));
  }
  /** Whether `d`, that `x` names and is no variable of the app, is an object that may be changed: `Box.count++`, `config.n++`. */
  private isKept(d: ts.Node | undefined, x: ts.Identifier): boolean {
    if (!d) return x.text !== "undefined" && x.text !== "arguments";
    if (ts.isVariableDeclaration(d) || ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d)) return !this.isLibrary(d) || !this.a.program.isSourceFileDefaultLibrary(d.getSourceFile());
    return ts.isClassLike(d) || ts.isFunctionDeclaration(d) || ts.isEnumDeclaration(d);
  }
  /** The variable that `x` names, when it is not `n`'s own and what it holds may be changed. */
  private sharedOf(x: ts.Identifier, n: ts.Node): ts.Declaration | undefined {
    const p = x.parent;
    if ((ts.isPropertyAccessExpression(p) && p.name === x) || (ts.isPropertyAssignment(p) && p.name === x) || (ts.isBindingElement(p) && p.propertyName === x)) return undefined;
    const d = ts.isShorthandPropertyAssignment(p) ? this.a.checker.getShorthandAssignmentValueSymbol(p)?.valueDeclaration : this.a.declOf(x);
    const other = d ?? this.a.symbolOf(x)?.declarations?.[0];
    if (other && ts.isPropertyAccessExpression(p) && !(ts.isCallExpression(p.parent) && p.parent.expression === p) && !(d && this.isSeen(d) && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) && this.isKept(other, x)) return other;
    if (!d || this.isIn(d, n) || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || !this.isSeen(d) || isGiven(d, n) || this.a.ctxPath(x)) return undefined;
    const t = this.a.checker.getTypeAtLocation(x);
    return this.a.reassigned(d) || !(isValue(t) || t.getCallSignatures().length > 0) ? d : undefined;
  }
  /** `d`, and what its value was made of: `const wrap = { box }` holds `box` too. (`isPart` false: what `d` itself may be.) */
  private names(d: ts.Declaration, to: { has(x: Held): boolean; add(x: Held): unknown }, isPart = true): void {
    const known = this.holding[isPart ? 1 : 0];
    let all = known.get(d);
    if (all && this.busy.has(d)) this.isCut = true;
    if (!all) {
      this.busy.add(d);
      known.set(d, (all = new Set([d])));
      this.valuesOf(d, all, (x) => this.roots(x, x, all!, isPart), isPart);
      // (Put there by a function, of what it was given: whose that is, is not known here.)
      for (const x of [...all]) if (x !== d && typeof x !== "string" && (ts.isParameter(x) || isFnNode(x)) && !this.isIn(d, ts.isParameter(x) ? x.parent : x)) all.add("any");
      this.busy.delete(d);
      if (!this.isWhole()) known.delete(d);
    }
    for (const x of all) to.add(x);
  }
  private readonly busy = new Set<ts.Node>();
  private isCut = false;
  /**
   * Whether what was just found may be kept. `a.b = b; b.a = a`: what is found on the way of the one is not all that the
   * other holds, and neither is what a function gives while it is asked. Only the first that was asked has it all.
   */
  private isWhole(): boolean {
    if (!this.busy.size && !this.asking.size) this.isCut = false;
    return !this.isCut;
  }
  private readonly holding = [new Map<ts.Node, Set<Held>>(), new Map<ts.Node, Set<Held>>()] as const;
  /** What `d` may hold: what it is made of, set to, and filled with. */
  private valuesOf(d: ts.Declaration, to: Set<Held>, visit: (x: ts.Expression) => void, isPart: boolean): void {
    const v = ownerOf(d);
    if (ts.isVariableDeclaration(v)) {
      const list = v.parent.parent;
      if (ts.isForOfStatement(list)) visit(list.expression);
      else for (const x of (v === d && this.valuesIn(v)) || (v.initializer ? [v.initializer] : [])) visit(x);
    }
    if (!isPart || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) return;
    const { put, given } = this.fills(d);
    put.forEach(visit);
    for (const { x, f, i } of given) {
      const p = f.parameters[i];
      if (!p || !f.body || p.dotDotDotToken || !ts.isIdentifier(p.name)) to.add("any");
      else this.through(x, f, p, to, visit, (y, all) => this.valuesOf(p, all, y, true));
    }
  }
  private readonly inside = new Map<ts.Node, ReadonlySet<Held>>();
  /** What `ask` finds in the body of `f`, seen from its call `x`: for a parameter, what the call gives. (`of`: `f`, or its parameter that is asked for. What is found there is the same for every call.) */
  private through(x: ts.CallExpression, f: FnNode, of: ts.Node, to: Set<Held>, visit: (x: ts.Expression) => void, ask: (visit: (x: ts.Expression) => void, all: Set<Held>) => void): void {
    let all = this.inside.get(of);
    if (!all) {
      if (this.asking.has(f)) return void (this.isCut = true); // (it calls itself: what it gives is what the first call does)
      this.asking.add(f);
      const found = new Set<Held>();
      ask((y) => this.roots(y, f.body!, found), found);
      this.asking.delete(f);
      if (this.isWhole()) this.inside.set(of, found);
      all = found;
    }
    for (const h of all) {
      if (typeof h === "string" || !(h === (f as ts.Node) || (ts.isParameter(h) && h.parent === f))) to.add(h);
      else for (const e of this.argsOf(x, f, h)) e ? visit(e) : to.add("any");
    }
  }
  /** The variables outside of `n`, and the parameters of `n`, that the value of `e`, or (`isPart`) what is in it, may come from. */
  private roots(e: ts.Expression, n: ts.Node, to: Set<Held>, isPart = true): void {
    const { a } = this;
    const seen = new Set<ts.Node>();
    const visit = (x: ts.Node): void => {
      if (ts.isTypeNode(x) || isFnNode(x) || seen.has(x)) return;
      seen.add(x);
      if (x.kind === ts.SyntaxKind.ThisKeyword) return void to.add(thisOf(x));
      if (ts.isExpression(x) && isValue(a.checker.getTypeAtLocation(x))) return;
      if (ts.isCallExpression(x)) {
        if (this.isOwn(x, n, true)) return;
        const f = this.functionOf(x.expression);
        if (f) {
          if (!f.body || f.asteriskToken || a.declaredAs(skipOuter(x.expression)).length > 1) return void to.add("any");
          return this.through(x, f, f, to, visit, (y) => a.returnsOf(f).forEach((r) => r && y(r)));
        }
        // (What a package keeps, and gives.)
        const d = a.checker.getResolvedSignature(x)?.declaration;
        if (d && !this.isLibrary(d)) to.add(d);
        // (`ids.map((id) => CACHE[id])`: what the callback gives.)
        for (const e of x.arguments) {
          const cb = this.callback(e);
          const gives = (y: (r: ts.Expression) => void): void => (cb ? a.returnsOf(cb).forEach((r) => r && y(r)) : undefined);
          if (cb && cb === skipOuter(e)) gives(visit);
          else if (cb?.body) this.through(x, cb, cb, to, visit, gives);
        }
      }
      if (ts.isIdentifier(x) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)) {
        const at = ts.isShorthandPropertyAssignment(x.parent) ? a.checker.getShorthandAssignmentValueSymbol(x.parent)?.valueDeclaration : a.declOf(x);
        if (a.ctxPath(x)) return void to.add("ctx");
        // (A function, a class or what a package has may be changed too; the language's own `Object` is not what is meant.)
        if (!at || !(ts.isVariableDeclaration(at) || ts.isParameter(at) || ts.isBindingElement(at)) || !this.isSeen(at)) return void (this.isKept(at ?? a.symbolOf(x)?.declarations?.[0], x) && to.add(at ?? a.symbolOf(x)?.declarations?.[0] ?? "any"));
        const d = ownerOf(at);
        if (isGiven(at, n)) to.add(d);
        else if (!this.isIn(at, n)) this.names(at, to, isPart || x !== skipOuter(e));
        else {
          // (A name in `n` of what may come from outside.)
          const from = ts.isParameter(d) ? outerOf(d.parent).parent : undefined;
          if (from && ts.isCallExpression(from) && !this.functionOf(from.expression)) [from.expression, ...from.arguments].forEach(visit);
          else if (from) to.add("any");
          this.valuesOf(at, to, visit, isPart || x !== skipOuter(e));
        }
      }
      ts.forEachChild(x, visit);
    };
    visit(e);
  }
  /** `ctx.org`: what the app put there. */
  private isOnCtx(x: ts.Identifier): boolean {
    const path = this.a.ctxPath(x);
    if (!path) return false;
    const p = x.parent;
    const member = path[1] ?? (ts.isPropertyAccessExpression(p) && p.expression === x ? p.name.text : undefined);
    return member !== undefined && !OF_CONVEX.has(member);
  }
  /** `seen.add(id);` and `cut = true;`: nothing is read of what they change. */
  private isFilled(x: ts.Identifier): boolean {
    const p = outerOf(x).parent;
    if (ts.isBinaryExpression(p) && p.left === outerOf(x)) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    return ts.isPropertyAccessExpression(p) && p.name.text === "add" && ts.isCallExpression(p.parent) && p.parent.expression === p && ts.isExpressionStatement(outerOf(p.parent).parent) && this.isSet(x);
  }
  private isSet(e: ts.Expression): boolean {
    const t = this.a.checker.getNonNullableType(this.a.checker.getTypeAtLocation(e));
    return t.symbol?.name === "Set" && this.isLibrary(t.symbol.declarations?.[0]);
  }
  /** `e = ...`, `e++`, `delete e.x`. */
  private write(e: ts.Expression, how: string, own: Own, n: ts.Node): void {
    const x = skipOuter(e);
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) {
      // (`this.code = code` in a constructor.)
      if (x.expression.kind === ts.SyntaxKind.ThisKeyword && ts.isConstructorDeclaration(n.parent)) return;
      return this.changed(x.expression, "", own.changes, n);
    }
    if (!ts.isIdentifier(x)) return void own.changes.set("any", ""); // (`[a, b] = ...`)
    const d = this.a.declOf(x);
    if (!d) own.changes.set("any", "");
    else if (!this.isIn(d, n) && !isGiven(d, n)) change(own.changes, d, how);
  }
  /** The object that `e` gives is changed, or (`deep`) a part of it: whose it may be, when it is not `n`'s own. */
  private changed(e: ts.Expression, how: string, to: Map<Held, string>, n: ts.Node, deep = false): void {
    const x = skipOuter(e);
    const kept = this.heldBy[deep ? 1 : 0];
    let of = kept.get(e);
    if (!of) kept.set(e, (of = new Map()));
    let all = of.get(n); // (asked again for each that comes to the call)
    if (!all) {
      const found = new Set<Held>();
      if (!this.isOwn(e, n, deep)) this.roots(ts.isSpreadElement(x) ? x.expression : x, n, found, deep || !ts.isIdentifier(x));
      if (this.isWhole()) of.set(n, found);
      all = found;
    }
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    for (const y of all) change(to, y, y === d ? how : "");
  }
  private readonly heldBy = [new Map<ts.Node, Map<ts.Node, ReadonlySet<Held>>>(), new Map<ts.Node, Map<ts.Node, ReadonlySet<Held>>>()] as const;
  private isIn(d: ts.Node | undefined, n: ts.Node): d is ts.Declaration {
    return !!d && n.pos <= d.pos && d.end <= n.end && d.getSourceFile() === n.getSourceFile();
  }
  /** Whether nothing outside of `n` has the value of `e`: it was made in `n`. `deep`: nor anything that is in it. */
  private isOwn(e: ts.Expression, n: ts.Node, deep = false, depth = 0): boolean {
    const a = this.a;
    const to = (y: ts.Expression, d = deep): boolean => this.isOwn(y, n, d, depth + 1);
    const x = skipOuter(e);
    if (depth > 12) return false;
    if (isFnNode(x) || isValue(a.checker.getTypeAtLocation(x))) return true;
    if (ts.isAwaitExpression(x)) return to(x.expression);
    if (ts.isSpreadElement(x)) return to(x.expression);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isBinaryExpression(x)) return to(x.left) && to(x.right);
    if (ts.isArrayLiteralExpression(x)) return !deep || x.elements.every((y) => to(y));
    if (ts.isObjectLiteralExpression(x)) return !deep || x.properties.every((p) => (ts.isPropertyAssignment(p) ? to(p.initializer) : ts.isSpreadAssignment(p) ? to(p.expression) : ts.isShorthandPropertyAssignment(p) && to(p.name)));
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return to(x.expression, true);
    if (ts.isIdentifier(x)) {
      let d = a.declOf(x);
      if (!this.isIn(d, n)) return false;
      const isPart = ts.isBindingElement(d);
      while (ts.isBindingElement(d)) d = d.parent.parent;
      if (ts.isParameter(d)) {
        // `rows.reduce((all, row) => ..., {})`: what it starts with, and the elements of the list.
        const call = isFnNode(d.parent) ? outerOf(d.parent).parent : undefined;
        const callee = call && ts.isCallExpression(call) ? skipOuter(call.expression) : undefined;
        if (!callee || !ts.isPropertyAccessExpression(callee) || !ts.isCallExpression(call!) || !this.isLibrary(a.checker.getResolvedSignature(call)?.declaration)) return false;
        const isFirst = d.parent.parameters[0] === d && callee.name.text.startsWith("reduce");
        return isFirst ? !!call.arguments[1] && to(call.arguments[1], deep || isPart) : to(callee.expression, true);
      }
      if (!ts.isVariableDeclaration(d) || !ts.isVariableDeclarationList(d.parent)) return false;
      if (ts.isForOfStatement(d.parent.parent)) return to(d.parent.parent.expression, true);
      const values = isPart ? (d.initializer && [d.initializer]) : this.valuesIn(d);
      return !!values?.length && values.every((v) => to(v, deep || isPart)) && (!(deep || isPart) || this.isFilledOwn(d, (y) => to(y, true)));
    }
    if (!ts.isCallExpression(x) && !ts.isNewExpression(x)) return false;
    if (ts.isCallExpression(x) && (a.isSyncCtxCall(x) || a.isQueryTerminal(x) || this.isQuery(x))) return true; // (a row is read anew each time)
    const f = ts.isCallExpression(x) ? this.functionOf(x.expression) : undefined;
    if (f?.asteriskToken) return false;
    if (f?.body) return a.declaredAs(skipOuter(x.expression)).length <= 1 && a.returnsOf(f).every((r) => !r || this.isOwn(r, f.body!, deep, depth + 1));
    if (!this.isLibrary(a.checker.getResolvedSignature(x)?.declaration)) return false;
    const callee = skipOuter(x.expression);
    if (ts.isNewExpression(x)) return !deep || (x.arguments ?? []).every((y) => to(y));
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    // (`groups.get(key)`: one of what it holds.)
    if (["get", "at", "find", "findLast", "pop", "shift", "sort", "reverse"].includes(name)) return to((callee as ts.PropertyAccessExpression).expression, true);
    if (!NEW.has(name)) return false;
    const each = ts.isCallExpression(x) && x.arguments[0] ? skipOuter(x.arguments[0]) : undefined;
    if (deep && (name === "map" || name === "flatMap") && each && isFnNode(each)) return a.returnsOf(each).every((y) => !y || to(y));
    return !deep || (["filter", "slice", "toSorted", "toReversed"].includes(name) && to((callee as ts.PropertyAccessExpression).expression));
  }
  private isQuery(e: ts.Expression): boolean {
    const segs = this.a.chain(e);
    return this.a.isQueryValue(e) || (segs?.[1] === "innerDb" && segs[2] === "query");
  }
  /** `q.eq("owner", owner)`, `q.field("a")`: of the callback that a query is given. */
  private isRange(callee: ts.Expression): boolean {
    let x = skipOuter(callee);
    while (ts.isPropertyAccessExpression(x) || ts.isCallExpression(x)) x = skipOuter(x.expression);
    if (ts.isConditionalExpression(x)) return this.isRange(x.whenTrue) && this.isRange(x.whenFalse);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (d && ts.isVariableDeclaration(d)) {
      // (`const scoped = q.eq("org", org); return after ? scoped.gt("name", after) : scoped;`)
      if (this.asking.has(d)) return true;
      this.asking.add(d);
      const values = this.valuesIn(d);
      const ok = !!values?.length && values.every((v) => this.isRange(v));
      this.asking.delete(d);
      return ok;
    }
    const call = d && ts.isParameter(d) && isFnNode(d.parent) ? outerOf(d.parent).parent : undefined;
    return !!call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && ["withIndex", "withSearchIndex", "filter"].includes(call.expression.name.text) && this.isQuery(call.expression.expression);
  }
  /** What a query that has a name reads: the table is where it is made. */
  private query(e: ts.Expression, own: Own): void {
    let x = skipOuter(e);
    while (ts.isCallExpression(x) && ts.isPropertyAccessExpression(skipOuter(x.expression)) && !this.a.ctxPath(x.expression) && !this.functionOf(x.expression)) x = skipOuter((skipOuter(x.expression) as ts.PropertyAccessExpression).expression);
    if (ts.isCallExpression(x)) return; // (walked, or the function that makes it is)
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    if (!init) return void own.reads.add(ALL);
    const made = this.ownOf(init);
    for (const t of made.reads) own.reads.add(t);
    own.runs.push(...made.runs);
  }
  /** The table of `ctx.db.<op>(...)`: named by its first argument, or by the type of the id. */
  tableOf(x: ts.CallExpression): string {
    const segs = this.a.ctxPath(x.expression);
    const e = x.arguments[0] && skipOuter(x.arguments[0]);
    if ((segs?.[1] !== "db" && segs?.[1] !== "innerDb") || !e) return ALL;
    if (ts.isStringLiteralLike(e)) return e.text;
    if (segs[2] === "insert" || segs[2] === "query") return ALL;
    const t = this.a.checker.getTypeAtLocation(e);
    const names = new Set<string>();
    for (const p of t.isUnion() ? t.types : [t]) {
      const s = p.getProperty("__tableName");
      const n = s && this.a.checker.getTypeOfSymbolAtLocation(s, e);
      if (!n?.isStringLiteral()) return ALL;
      names.add(n.value);
    }
    return names.size === 1 ? [...names][0]! : ALL;
  }

  /**
   * What `each`, that runs for every element of a list, reads of a table that it also writes: a query, or a `get` by an id
   * that does not come from the element. The elements read before any of them wrote, and now each sees the ones before it.
   */
  sharedRead(each: FnNode): { read: ts.Node; table: string } | undefined {
    const { writes } = this.of(each.body!);
    if (!writes.size) return undefined;
    let hit: { read: ts.Node; table: string } | undefined;
    const seen = new Set<FnNode>();
    const run = (f: FnNode, given: ReadonlySet<ts.Node>): void => {
      if (seen.has(f) || !f.body) return;
      seen.add(f);
      const own = new Set(given);
      const isOf = (n: ts.Node | undefined): boolean => !!n && ((ts.isIdentifier(n) && own.has(this.a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) ? n.parent : n)?.declarations?.[0] as ts.Node)) || !!ts.forEachChild(n, (x) => isOf(x) || undefined));
      const visit = (n: ts.Node): void => {
        if (hit) return;
        if (ts.isVariableDeclaration(n) && (isOf(n.initializer) || (ts.isForOfStatement(n.parent.parent) && isOf(n.parent.parent.expression)))) for (const d of names(n)) own.add(d);
        if (ts.isCallExpression(n)) {
          const segs = this.a.ctxPath(n.expression);
          const g = segs ? undefined : this.functionOf(n.expression);
          if (segs?.[1] === "db" && segs.length === 3 && (segs[2] === "query" || (segs[2] === "get" && !n.arguments.some(isOf)))) {
            const table = this.tableOf(n);
            if (isShared(new Set([table]), writes)) hit = { read: n, table: table === ALL ? [...writes][0]! : table };
          } else if (g) run(g, new Set([...own, ...g.parameters.flatMap((p, i) => ((p.dotDotDotToken ? n.arguments.slice(i) : n.arguments.slice(i, i + 1)).some(isOf) ? names(p) : []))]));
        }
        ts.forEachChild(n, visit);
      };
      visit(f.body);
    };
    run(each, new Set(each.parameters.flatMap(names).filter((d) => !this.a.ctxPath((d as ts.ParameterDeclaration).name as ts.Identifier))));
    return hit;
  }
}
/** `cut = true;`, by its literal. */
function howOf(x: ts.BinaryExpression): string {
  const v = skipOuter(x.right);
  const isLiteral = ts.isLiteralExpression(v) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(v.kind);
  return isLiteral && x.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isExpressionStatement(outerOf(x).parent) ? `=${v.getText()}` : "";
}
/** The variable or the parameter that a name of a pattern is in. */
function ownerOf(d: ts.Node): ts.Node {
  while (ts.isBindingElement(d)) d = d.parent.parent;
  return d;
}
/** The function or the class whose `this` it is. */
function thisOf(x: ts.Node): ts.Node {
  let f = x.parent;
  while (!ts.isSourceFile(f) && !ts.isClassLike(f) && !(ts.isFunctionLike(f) && !ts.isArrowFunction(f))) f = f.parent;
  return f;
}
/** Whether `d` is a parameter of the function of which `n` is the body. */
function isGiven(d: ts.Node, n: ts.Node): boolean {
  d = ownerOf(d);
  return ts.isParameter(d) && d.parent === n.parent && ts.isFunctionLike(n.parent);
}
const GLOBALS = /\/node_modules\/(@types\/(node|bun)|bun-types|undici-types|@cloudflare\/workers-types)\//;
const VALUE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never;
/** What cannot be changed: a text, a number, an id. */
const isValue = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(isValue) : t.isIntersection() ? t.types.some(isValue) : !!(t.flags & VALUE));
/** The declarations of the names in a parameter or a variable, one or a pattern. */
function names(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement): ts.Node[] {
  return ts.isIdentifier(d.name) ? [d] : d.name.elements.flatMap((x) => (ts.isBindingElement(x) ? names(x) : []));
}
