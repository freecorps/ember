// What is read sooner than it was (`ember migrate convex`, #696). A helper that only hashes becomes synchronous, and an action still
// awaits it: `const key = await hash(title); return key + shelf.at`. WebCrypto took longer than a call beside it that waits for
// little, `async () => { await turn(); shelf.at = "b"; }`; now nothing is waited for, so what comes after that `await` runs before the
// change. The same the other way round: what comes after it changes `shelf`, and the call beside it reads it.
//
// Such a hash stays async, with an item. What runs beside the function that awaits it (`beside`): the other items of the list that
// its call is in, what was started before and is not waited for yet, and, where its call is not waited for at once, what comes
// after it. Then the same of the function that calls it, which ends sooner too, up to the action. What is read and changed is what
// touches.ts finds: a variable, by any name that it follows. What it does not know (`any`) is no reason: an action calls services,
// and each of them would be one. Two calls of one function are not held to each other: they go on in the order they are started in.
import ts from "typescript";
import { type Analysis, type FnNode, forEachDirect, isFnNode, isSettle, outerOf, paramsOf, skipOuter, writeOf } from "./analyze.ts";
import type { Database } from "./touches.ts";

/** What an `await` comes before, by the variable (touches.ts): what it reads, and what it changes, with a place for each. */
interface Late {
  sees: Map<ts.Node, ts.Node>;
  changes: Map<ts.Node, ts.Node>;
}
export interface Race {
  /** What comes after the `await`: it reads (`isRead`) or changes what `by`, which runs beside it, changes or reads. */
  late: ts.Node;
  by: ts.Node;
  isRead: boolean;
}
const KEEPS = new Set(["push", "add", "set", "unshift", "delete"]);
const isIn = (n: ts.Node, of: ts.Node): boolean => n.getSourceFile() === of.getSourceFile() && n.pos >= of.pos && n.end <= of.end;
const isLoop = (n: ts.Node): boolean => ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n);
const homeOf = (n: ts.Node): FnNode | undefined => {
  let p = n.parent;
  while (p && !isFnNode(p)) p = p.parent;
  return p;
};
const waitsIn = (n: ts.Node): boolean => ts.isAwaitExpression(n) || (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "then") || !!ts.forEachChild(n, waitsIn);

export class Races {
  private readonly a: Analysis;
  private readonly db: Database;
  constructor(a: Analysis, db: Database) {
    this.a = a;
    this.db = db;
  }

  /** The first thing that the call `n`, which gives its value at once now, may make another: undefined when there is none. */
  of(n: ts.Expression, seen = new Set<ts.Node>()): Race | undefined {
    const home = homeOf(n);
    if (!home?.body || seen.has(n)) return undefined;
    seen.add(n);
    for (const at of this.waitsOf(n)) {
      const late = this.lateOf(at, home);
      const found = this.held(late, this.startedBefore(at, home), at) ?? this.above(home, late, new Set());
      if (found) return found;
    }
    // (Who waits for that function goes on sooner as well.)
    for (const c of this.callsOf(home)) {
      const found = this.of(c, seen);
      if (found) return found;
    }
    return undefined;
  }

  /** Every call of `f`: also `list.map(f)`, which gives a list of them. */
  private callsOf(f: FnNode): ts.CallExpression[] {
    return this.a.callers.records.ends(f).flatMap(({ at }) => {
      const x = outerOf(at).parent;
      return ts.isCallExpression(x) ? [x] : [];
    });
  }
  /** `late` of `f` beside what runs with each call of `f`, and with each call of the function that has that call. */
  private above(f: FnNode, late: Late, seen: Set<ts.Node>): Race | undefined {
    if (seen.has(f)) return undefined;
    seen.add(f);
    for (const c of this.callsOf(f)) {
      const home = homeOf(c);
      if (!home?.body) continue;
      const there = this.givenBy(late, f, c);
      const found = this.held(there, [...this.beside(c, home), ...this.startedBefore(c, home)], c) ?? this.above(home, there, seen);
      if (found) return found;
    }
    return undefined;
  }
  /** What `f` does with its parameters, it does with what the call `c` gives it. */
  private givenBy(late: Late, f: FnNode, c: ts.CallExpression): Late {
    const isCallee = this.a.functionOf(skipOuter(c.expression)) === f;
    const callee = skipOuter(c.expression);
    const of = (d: ts.Node): readonly ts.Expression[] => {
      let p: ts.Node = d;
      while (ts.isBindingElement(p)) p = p.parent.parent;
      const i = ts.isParameter(p) ? paramsOf(f).indexOf(p) : -1;
      if (i < 0) return [];
      if (isCallee) return c.arguments.slice(i, i + 1);
      return [...(ts.isPropertyAccessExpression(callee) ? [callee.expression] : []), ...c.arguments.filter((x) => this.a.functionOf(x) !== f)];
    };
    const to = (m: Map<ts.Node, ts.Node>) => new Map([...m, ...[...m].flatMap(([d, x]) => of(d).flatMap((e) => [...this.db.of(e).sees].flatMap((y) => (typeof y === "string" ? [] : [[y, x] as const]))))]);
    return { sees: to(late.sees), changes: to(late.changes) };
  }

  // --------------------------------------------------------------------------------------------- what comes after

  /** Each `await`, in the same function, that waits for the Promise `n` or for one that has it in it; `others`: what is in a list with it. */
  private waitsOf(n: ts.Expression, others: ts.Node[] = []): ts.AwaitExpression[] {
    for (let x = outerOf(n); ; x = outerOf(x.parent)) {
      const p = x.parent;
      if (ts.isAwaitExpression(p)) return [p];
      if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return this.a.refsOf(p).flatMap((r) => (r === p.name ? [] : this.waitsOf(r, others)));
      if (ts.isArrayLiteralExpression(p)) others.push(...p.elements.filter((y) => y !== x));
      else if (ts.isPropertyAccessExpression(p) ? !isSettle(p.parent) : ts.isCallExpression(p) ? !this.a.promiseStatic(p) && !isSettle(p) : !ts.isSpreadElement(p) && !ts.isBinaryExpression(p) && !(ts.isConditionalExpression(p) && p.condition !== x)) return [];
    }
  }
  /** What of `home` runs after `at`. */
  private lateOf(at: ts.Node, home: FnNode): Late {
    const late: Late = { sees: new Map(), changes: new Map() };
    const put = (n: ts.Node): void => {
      // (A function that is declared there is asked where it is called.)
      if (ts.isFunctionDeclaration(n) || (ts.isVariableStatement(n) && n.declarationList.declarations.every((d) => d.initializer && isFnNode(skipOuter(d.initializer))))) return;
      const { sees, changes } = this.db.of(n);
      for (const d of changes.keys()) if (typeof d !== "string" && !late.changes.has(d)) late.changes.set(d, this.useIn(n, d, false) ?? n);
      for (const d of sees) {
        if (typeof d === "string" || late.sees.has(d)) continue;
        const use = this.useIn(n, d, true);
        if (use !== null) late.sees.set(d, use ?? n);
      }
    };
    for (let x = at; x !== home.body; x = x.parent) {
      const p = x.parent;
      const isSet = ts.isBinaryExpression(p) && p.right === x && writeOf(p.left) !== undefined;
      if (isLoop(p) || isSet || (ts.isCallExpression(p) && p.expression !== x)) put(p);
      else if (!(ts.isIfStatement(p) || ts.isConditionalExpression(p)) || p.getChildAt(ts.isIfStatement(p) ? 2 : 0) === x) ts.forEachChild(p, (y) => void (y.pos >= x.end && put(y)));
    }
    return late;
  }
  /**
   * A use of `d` that `n` runs, of those that read it or of those that change it. `undefined`: it goes by another name there.
   * `null`: none of them reads it, as of `out.key = key` and `out.push(key)`.
   */
  private useIn(n: ts.Node, d: ts.Node, isRead: boolean): ts.Node | null | undefined {
    if (!(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || !ts.isIdentifier(d.name)) return undefined;
    const runs = this.runsIn(n);
    const uses = this.a.refsOf(d).filter((r) => r !== d.name && runs.some((x) => isIn(r, x)));
    if (!uses.length) return undefined;
    const of = (r: ts.Node): { x: ts.Expression; reads: boolean } => {
      let x = outerOf(r) as ts.Expression;
      while ((ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent)) && x.parent.expression === x) x = outerOf(x.parent) as ts.Expression;
      const to = writeOf(x);
      const p = x.parent;
      if (ts.isCallExpression(p) && p.expression === x && ts.isPropertyAccessExpression(x)) return KEEPS.has(x.name.text) && ts.isExpressionStatement(outerOf(p).parent) ? { x, reads: false } : { x: x.expression, reads: true };
      return { x, reads: to === undefined || to === "other" };
    };
    const found = uses.map(of).find((u) => !isRead || u.reads);
    return found ? found.x : null;
  }
  /** `n`, and the functions of the app that it calls. */
  private runsIn(n: ts.Node): readonly ts.Node[] {
    const out = new Set<ts.Node>([n]);
    for (const x of out) {
      const look = (y: ts.Node): void => {
        const f = ts.isCallExpression(y) ? this.a.functionOf(skipOuter(y.expression)) : undefined;
        if (f?.body) out.add(f.body);
        ts.forEachChild(y, look);
      };
      look(x);
    }
    return [...out];
  }

  // -------------------------------------------------------------------------------------------- what runs beside it

  /** What runs beside the call `c`: the others of its list, and what comes after it until it is waited for. */
  private beside(c: ts.CallExpression, home: FnNode): ts.Node[] {
    const out: ts.Node[] = [];
    const until = Math.min(...this.waitsOf(c, out).map((w) => w.pos), home.end);
    let at: ts.Node = c;
    while (at !== home.body && !ts.isStatement(at)) at = at.parent;
    if (at === home.body || ts.isReturnStatement(at) || until < at.end) return out.filter((x) => this.goesOn(x));
    const after: ts.Node[] = [];
    for (let x = at; x !== home.body; x = x.parent) if (ts.isBlock(x.parent)) after.push(...x.parent.statements.filter((y) => y.pos >= at.end && y.end <= until));
    const first = after.findIndex((x) => this.goesOn(x));
    return [...out.filter((x) => this.goesOn(x)), ...(first < 0 ? [] : after.slice(first))];
  }
  /** Whether it does anything after a wait: what it does before that is done by then, in Convex too. */
  private goesOn(x: ts.Node): boolean {
    return this.runsIn(x).some(waitsIn);
  }
  /** The calls of `home` that give a Promise, come before `at`, and are not waited for until then. */
  private startedBefore(at: ts.Node, home: FnNode): ts.Node[] {
    const out: ts.Node[] = [];
    forEachDirect(home, (n) => {
      if (!ts.isCallExpression(n) || n.end > at.pos || !this.isPromise(n)) return;
      if (ts.isCallExpression(outerOf(n).parent) || ts.isPropertyAccessExpression(outerOf(n).parent)) return; // (that one is asked)
      if (this.waitsOf(n).every((w) => w.end > at.pos) && !ts.isReturnStatement(outerOf(n).parent) && this.goesOn(n)) out.push(n);
    });
    return out;
  }
  private isPromise(n: ts.Expression): boolean {
    const { checker } = this.a;
    const t = checker.getTypeAtLocation(n);
    return !(t.flags & ts.TypeFlags.Any) && (t.isUnion() ? t.types : [t]).some((x) => !!checker.getPropertyOfType(checker.getApparentType(x), "then"));
  }
  private held(late: Late, others: readonly ts.Node[], c: ts.Node): Race | undefined {
    const same = ts.isCallExpression(c) ? this.a.functionOf(skipOuter(c.expression)) : undefined;
    for (const x of others) {
      const y = ts.isExpression(x) ? skipOuter(x) : x;
      const f = ts.isCallExpression(y) ? this.a.functionOf(skipOuter(y.expression)) : undefined;
      if (f && f === same) continue;
      const { sees, changes } = this.db.of(x);
      for (const [d, at] of late.sees) if (changes.has(d)) return { late: at, by: x, isRead: true };
      for (const [d, at] of late.changes) if (sees.has(d) && this.useIn(x, d, true) !== null) return { late: at, by: x, isRead: false };
    }
    return undefined;
  }
}
