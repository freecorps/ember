// What is written to a variable that outlives the call (#238): a module-level one, a static field, `globalThis.x`. One
// isolate serves several shards, so what one tenant's call leaves there may answer another's. It is left alone only where
// neither what is written nor whether it is written can depend on `ctx`, on the arguments or on anything that was read:
//
//  - a memo: one function has every use of it, writes what its key alone gives (`cache.set(source, new RegExp(source))`,
//    `client ??= new Client()`), and has nothing of the call between the test and the write. It answers the same with the
//    entry there and without it;
//  - a write that every call makes, before anything of the call was asked or could throw, and that nothing but the log
//    reads: `calls++`.
//
// Everything else is refused: a set of ids that passed a check says "yes" to the next tenant though no row is in it.
import ts from "typescript";
import { isFnNode, LOGICAL, paramsOf, skipOuter, writeOf, type Analysis, type FnNode } from "./analyze.ts";
import { fnOf, outer, type Held } from "./held.ts";

/** One write: where it names the variable, the code that writes, the values, and the key it is put under. */
export interface StateWrite {
  at: ts.Expression;
  node: ts.Node;
  of: readonly ts.Expression[];
  key?: ts.Expression | undefined;
}
/** What of a call a write depends on: a value it is given, or what decides whether it is made; or what is told by it later. */
export interface Tainted {
  by: ts.Node;
  how: "value" | "decides" | "tells";
}
/** The methods of the language's own collections (and of any other object of those names) that change nothing. */
const LOOKS = new Set(
  "at concat entries every exec filter find findIndex findLast findLastIndex flat flatMap forEach getDate getDay getFullYear getHours getMinutes getMonth getSeconds getTime has hasOwnProperty includes indexOf isPrototypeOf join keys lastIndexOf map match matchAll propertyIsEnumerable reduce reduceRight replace replaceAll search slice some split test toISOString toJSON toLocaleString toReversed toSorted toSpliced toString valueOf values with".split(" "),
);
const PUTS = new Set(["set", "add", "push", "unshift"]);
const INTO = /^(Object\.(assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\.(set|defineProperty|deleteProperty|setPrototypeOf))$/;
const isAssignment = (n: ts.Node): n is ts.BinaryExpression => ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
const isIn = (n: ts.Node, of: ts.Node): boolean => n.getSourceFile() === of.getSourceFile() && n.pos >= of.pos && n.end <= of.end;

type Keys = ReadonlySet<ts.Declaration>;
const NONE: Keys = new Set();

export class ModuleState {
  private readonly a: Analysis;
  private readonly held: Held;
  constructor(a: Analysis, held: Held) {
    this.a = a;
    this.held = held;
  }

  /** What the reference `r` to a variable that outlives the call writes there. `alias`: another name of it. */
  writes(r: ts.Expression, alias = false): StateWrite[] {
    let x = outer(r);
    let key: ts.Expression | undefined;
    const by = (node: ts.Node, of: readonly ts.Expression[], k = key): StateWrite[] => [{ at: r, node, of, key: k }];
    const values = (xs: readonly ts.Expression[]) => xs.map((y) => (ts.isSpreadElement(y) ? y.expression : y));
    while ((ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent)) && x.parent.expression === x) {
      const p = x.parent;
      const call = p.parent;
      if (ts.isPropertyAccessExpression(p) && ts.isCallExpression(call) && call.expression === p) {
        const m = p.name.text;
        if (call.arguments.some((y) => this.isCtx(y))) return []; // (`counter.add(ctx, …)`: a component's client)
        if (m === "get" || m === "at") {
          x = outer(call); // `byName.get(name)!.push(doc)`
          continue;
        }
        if (m === "set") return by(call, values(call.arguments.slice(1)), call.arguments[0]);
        if (PUTS.has(m)) return by(call, values(call.arguments));
        return !LOOKS.has(m) && this.isOfLanguage(x) ? by(call, values(call.arguments)) : [];
      }
      key = ts.isElementAccessExpression(p) ? p.argumentExpression : key;
      x = outer(p);
    }
    const p = x.parent;
    if (ts.isDeleteExpression(p)) return by(p, []);
    if (ts.isCallExpression(p) && p.arguments[0] === x && INTO.test(p.expression.getText())) return by(p, values(p.arguments.slice(1)));
    if (alias && x === outer(r)) return []; // (another value for that name)
    if (isAssignment(p) && p.left === x) return by(p, [p.right]);
    if (writeOf(x) === undefined) return [];
    // `x++`; a target of `[x] = …`, of `for (x of …)`.
    for (let n: ts.Node = p; !ts.isStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n); n = n.parent) {
      if (isAssignment(n)) return by(n, [n.right]);
      if (ts.isForOfStatement(n) || ts.isForInStatement(n)) return by(n, [n.expression]);
    }
    return by(p, []);
  }
  /** The ctx of a query or a mutation, or an action's. */
  private isCtx(e: ts.Expression): boolean {
    const d = this.a.ctxPath(e) ? undefined : this.a.declOf(skipOuter(e));
    if (!d) return !!this.a.ctxPath(e);
    return ts.isParameter(d) && isFnNode(d.parent) && paramsOf(d.parent)[0] === d && this.a.actionHandlers.has(d.parent);
  }
  /** A `Map`, an array, a `Date`: its methods are those of the language. (What has no type may be one, unless a package made it.) */
  private isOfLanguage(e: ts.Expression): boolean {
    const d = this.a.declOf(skipOuter(e));
    const made = d && ts.isVariableDeclaration(d) && d.initializer ? skipOuter(d.initializer) : undefined;
    if (made && (ts.isNewExpression(made) || ts.isCallExpression(made)) && this.a.importOf(made.expression)) return false;
    const t = this.a.checker.getTypeAtLocation(e);
    return (t.isUnion() ? t.types : [t]).some((p) => !!(p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) || !!p.getSymbol()?.declarations?.some((d) => this.a.program.isSourceFileDefaultLibrary(d.getSourceFile())));
  }

  /**
   * What makes the writes to a variable depend on the call that makes them; undefined when nothing does. `refs`: where it
   * is named; `inside`: where another name of what is in it is (`const hit = cache.get(key)`).
   */
  taint(refs: readonly ts.Expression[], inside: readonly ts.Expression[], all: readonly StateWrite[]): Tainted | undefined {
    const writes = all.filter((w) => fnOf(w.node)); // (the others are done as the module loads)
    if (!writes.length) return undefined;
    if (writes.every((w) => refs.includes(w.at)) && inside.every((r) => fnOf(r) === fnOf(refs[0]!)) && this.isMemo(refs, writes)) return undefined;
    for (const w of writes) {
      const by = [...w.of, ...(w.key ? [w.key] : [])].map((e) => this.of(e, NONE)).find((x) => x);
      if (by) return { by, how: "value" };
      const decides = this.toCall(w.node, new Set());
      if (decides) return { by: decides, how: "decides" };
    }
    // (`if (ran) return "yes"; ran = true; await check(ctx);`: whoever comes next is told by what an earlier call left.)
    const read = [...refs, ...inside].find((r) => fnOf(r) && !writes.some((w) => w.at === r) && !isLogged(r));
    return read && { by: read, how: "tells" };
  }

  // ---------------------------------------------------------------------------------------------------- a memo

  private isMemo(refs: readonly ts.Expression[], writes: readonly StateWrite[]): boolean {
    const f = fnOf(refs[0]!);
    if (!f || refs.some((r) => fnOf(r) !== f)) return false;
    const own = new Set(refs.flatMap((r) => this.a.declOf(ts.isPropertyAccessExpression(r) ? r.name : r) ?? []));
    const under = new Set<string | undefined>(refs.map((r) => this.placeOf(r, writes.find((x) => x.at === r))));
    if (under.size !== 1 || under.has(undefined)) return false;
    const first = refs.reduce((x, r) => (r.getStart() < x.getStart() ? r : x));
    return writes.every((w) => {
      if (w.of.length !== 1 || !(ts.isCallExpression(w.node) ? /\.set$/.test(w.node.expression.getText()) : isAssignment(w.node))) return false;
      const keys = this.names(w.key);
      return !this.of(w.of[0]!, keys) && (this.isAlone(f, first, keys, own) || this.isSetFirst(refs, first, w, f, keys, own));
    });
  }
  /** From its first use on, the function has nothing of the call: `function re(source) { ... }`. */
  private isAlone(f: FnNode, first: ts.Node, keys: Keys, own: Keys): boolean {

    if (!f.body || !ts.isBlock(f.body)) return !!f.body && !this.of(f.body, keys, own);
    return f.body.statements.every((s) => s.end <= first.pos || !this.of(s, keys, own));
  }
  /**
   * `if (!client) client = new Client();`, `if (!cache.has(key)) cache.set(key, …)`: the statements from the first use to
   * the write have nothing of the call and do not leave, and what reads it comes after them, where it is always there.
   */
  private isSetFirst(refs: readonly ts.Expression[], first: ts.Node, w: StateWrite, f: FnNode, keys: Keys, own: Keys): boolean {
    let at: ts.Node = w.node;
    while (at !== f && !(ts.isBlock(at.parent) && isIn(first, at.parent))) at = at.parent;
    const block = at.parent;
    if (at === f || !ts.isBlock(block)) return false;
    const run = block.statements.filter((s) => s.end > first.pos && s.pos <= at.pos);
    return run.every((s) => !this.of(s, keys, own) && !leavesOut(s)) && refs.every((r) => isIn(r, block));
  }
  /** Where in the variable `r` reads or writes: "" the variable itself, `.name` a field of it, `[key]` an entry; undefined, more than one. */
  private placeOf(r: ts.Expression, w: StateWrite | undefined): string | undefined {
    const d = this.a.declOf(ts.isPropertyAccessExpression(r) ? r.name : r);
    // (A `let`, or a field, that is given its value whole: `client = new Client()`, `client.send()`.)
    if (d && ((ts.isVariableDeclaration(d) && !(d.parent.flags & ts.NodeFlags.Const)) || ts.isPropertyDeclaration(d)) && (!w || (isAssignment(w.node) && w.node.left === outer(r)))) return "";
    const p = outer(r).parent;
    if (ts.isElementAccessExpression(p)) return `[${skipOuter(p.argumentExpression).getText()}]`;
    if (!ts.isPropertyAccessExpression(p) || p.expression !== outer(r)) return undefined;
    const call = p.parent;
    if (!ts.isCallExpression(call) || call.expression !== p) return `.${p.name.text}`;
    return ["get", "has", "set"].includes(p.name.text) && call.arguments[0] ? `[${skipOuter(call.arguments[0]).getText()}]` : undefined;
  }
  private names(e: ts.Expression | undefined): Set<ts.Declaration> {
    const out = new Set<ts.Declaration>();
    const visit = (n: ts.Node): void => {
      const d = ts.isIdentifier(n) ? this.a.declOf(n) : undefined;
      if (d) out.add(d);
      ts.forEachChild(n, visit);
    };
    if (e) visit(e);
    return out;
  }

  // ------------------------------------------------------------------------------------- what is of the call

  /** What in `e` is of the call, or not known not to be: `ctx`, an argument, what was read. `keys`: the names its key is made of. */
  private of(e: ts.Node, keys: Keys, own: Keys = NONE, depth = 0): ts.Node | undefined {
    let hit: ts.Node | undefined;
    const visit = (n: ts.Node): void => {
      if (hit || ts.isTypeNode(n)) return;
      if (ts.isPropertyAccessExpression(n) && own.size && own.has(this.a.declOf(n.name)!)) return; // (`this.client`, itself)
      if (n.kind === ts.SyntaxKind.ThisKeyword || ts.isAwaitExpression(n) || ts.isYieldExpression(n)) return void (hit = n);
      if (ts.isIdentifier(n) && !isNameOnly(n)) {
        if (this.a.ctxPath(n) || n.text === "arguments") return void (hit = n);
        const d = ts.isShorthandPropertyAssignment(n.parent) ? this.a.checker.getShorthandAssignmentValueSymbol(n.parent)?.valueDeclaration : this.a.declOf(n);
        if (d && !keys.has(d) && !own.has(d) && !isIn(d, e) && !this.isFree(d, keys, depth)) return void (hit = n);
      }
      ts.forEachChild(n, visit);
    };
    visit(e);
    return hit;
  }
  /** Whether what `d` holds is known to have nothing of the call. */
  private isFree(d: ts.Declaration, keys: Keys, depth: number): boolean {
    const f = fnOf(d);
    if (!f && !ts.isParameter(d)) return true; // of the module, of a package, of the language
    if (depth > 6) return false;
    let v: ts.Node = d;
    while (ts.isBindingElement(v)) {
      if (keys.has(v)) return true;
      if (v.initializer && this.of(v.initializer, keys, NONE, depth + 1)) return false;
      v = v.parent.parent;
    }
    if (ts.isFunctionDeclaration(v) || ts.isClassDeclaration(v)) return !this.of(v, keys, NONE, depth + 1);
    if (ts.isVariableDeclaration(v)) {
      const list = v.parent.parent;
      const values = ts.isForOfStatement(list) || ts.isForInStatement(list) ? [list.expression] : ts.isIdentifier(v.name) ? this.held.assigned(v) : v.initializer ? [v.initializer] : null;
      if (!values || !f || values.some((x) => this.of(x, keys, new Set([v as ts.Declaration]), depth + 1))) return false;
      return ts.isForOfStatement(list) || ts.isForInStatement(list) || !!(v.parent.flags & ts.NodeFlags.Const) || values.every((x) => !this.way(x, f, keys, new Set([v as ts.Declaration]), v.pos));
    }
    if (!ts.isParameter(v) || !isFnNode(v.parent)) return false;
    // A parameter: what every call gives it.
    const g = v.parent;
    if (this.a.candidates.get(g)?.role === "handler" || this.a.candidates.get(g)?.role === "trigger" || this.a.actionHandlers.has(g)) return false;
    const uses = this.a.usesOf(g);
    const i = paramsOf(g).indexOf(v);
    return (
      !!uses?.length &&
      uses.every((u) => {
        const call = u.parent;
        if (!ts.isCallExpression(call) || call.arguments.some(ts.isSpreadElement)) return false;
        const given = call.expression === u ? [call.arguments[i] ?? v.initializer] : [call.expression, ...call.arguments.filter((x) => x !== u)];
        return given.every((x) => !x || !this.of(x, NONE, NONE, depth + 1));
      })
    );
  }

  /** What decides whether `n` runs, up to the start of `f`: a condition of the call, or code of it before `n` that may leave or throw. */
  private way(n: ts.Node, f: FnNode, keys: Keys, own: Keys, from: number, depth = 0): ts.Node | undefined {
    const of = (e: ts.Node | undefined) => e && this.of(e, keys, own, depth + 1);
    /** Code that ran before: nothing of the call that calls, waits, leaves or throws. */
    const passed = (s: ts.Node): ts.Node | undefined => (s.end <= from || !of(s) ? undefined : mayLeave(s));
    for (let x: ts.Node = n; x !== f && x.parent; x = x.parent) {
      const p = x.parent;
      if (ts.isBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)) {
        for (const s of p.statements) {
          if (s === x) break;
          const by = passed(s);
          if (by) return by;
        }
      }
      if (ts.isIfStatement(p) && p.expression !== x && of(p.expression)) return p.expression;
      if (ts.isConditionalExpression(p) && p.condition !== x && of(p.condition)) return p.condition;
      if (ts.isIterationStatement(p, false)) {
        // (What a turn does after it decides whether there is another.)
        const by = of(ts.isForStatement(p) ? p.condition : (p as ts.ForOfStatement | ts.WhileStatement).expression) ?? passed(p.statement);
        if (by) return by;
      }
      if (ts.isCaseOrDefaultClause(p) && of(p.parent.parent.expression)) return p.parent.parent.expression;
      if (ts.isCatchClause(p) && passed(p.parent.tryBlock)) return p.parent.tryBlock;
      if (ts.isTryStatement(p) && p.finallyBlock === x) {
        const by = passed(p.tryBlock);
        if (by) return by;
      }
      if (ts.isBinaryExpression(p) && p.right === x && LOGICAL.has(p.operatorToken.kind) && of(p.left)) return p.left;
      if (ts.isExpression(p) && !isFnNode(p)) {
        // (Its operands before it.)
        let by: ts.Node | undefined;
        ts.forEachChild(p, (y) => void (y.end <= x.pos && (by ??= passed(y))));
        if (by) return by;
      }
    }
    return undefined;
  }
  /** The same up to where a query or a mutation starts, through every call of the functions around it. */
  private toCall(n: ts.Node, seen: Set<ts.Node>): ts.Node | undefined {
    const f = fnOf(n);
    if (!f || seen.has(f)) return undefined;
    const by = this.way(n, f, NONE, NONE, -1);
    if (by) return by;
    seen.add(f);
    const role = this.a.candidates.get(f)?.role;
    if (role === "handler" || role === "trigger" || this.a.actionHandlers.has(f)) return undefined;
    const uses = this.a.usesOf(f);
    if (!uses) return f; // (who calls it is not known)
    for (const u of uses) {
      const call = u.parent;
      // (Handed over: what it is called for, and whether, is up to another.)
      if (!ts.isCallExpression(call) || call.expression !== u) return u;
      const up = this.toCall(call, seen);
      if (up) return up;
    }
    return undefined;
  }
}

/** `console.log(calls)`. */
function isLogged(r: ts.Node): boolean {
  for (let n = r; !ts.isStatement(n); n = n.parent) if (ts.isCallExpression(n) && /^console\.\w+$/.test(n.expression.getText()) && ts.isExpressionStatement(n.parent)) return true;
  return false;
}
/** `name` of `x.name` and of `{ name: 1 }`: it reads no variable. */
function isNameOnly(n: ts.Identifier): boolean {
  const p = n.parent;
  return (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n) || (ts.isBindingElement(p) && p.propertyName === n) || ts.isMethodDeclaration(p) || ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p);
}
/** Whether `n` returns, throws, or goes on elsewhere by itself. */
function leavesOut(n: ts.Node): boolean {
  if (isFnNode(n)) return false;
  return ts.isReturnStatement(n) || ts.isThrowStatement(n) || ts.isBreakOrContinueStatement(n) || !!ts.forEachChild(n, (x) => leavesOut(x) || undefined);
}
/** Code in `n` that may leave or throw (or wait): not a read of a variable or of a field. */
function mayLeave(n: ts.Node): ts.Node | undefined {
  if (isFnNode(n) || ts.isTypeNode(n)) return undefined;
  if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isAwaitExpression(n) || ts.isYieldExpression(n) || ts.isTaggedTemplateExpression(n) || ts.isThrowStatement(n) || ts.isReturnStatement(n) || ts.isBreakOrContinueStatement(n)) return n;
  return ts.forEachChild(n, mayLeave);
}
