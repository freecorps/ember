// What is read sooner than it was (`ember migrate convex`, #696). A helper that only hashes becomes synchronous, and an action still
// awaits it: `const key = await hash(title); return key + shelf.at`. WebCrypto took longer than a call beside it that waits for
// little, `async () => { await turn(); shelf.at = "b"; }`; now nothing is waited for, so what comes after that `await` runs before the
// change. The same the other way round: what comes after it changes `shelf`, and the call beside it reads it.
//
// Such a hash stays async, with an item. What runs beside the function that awaits it (`beside`): the other items of the list that
// its call is in, what was started before and is not waited for yet, and, where its call is not waited for at once, what comes
// after it. Then the same of the function that calls it, which ends sooner too, up to the action. What is read and changed is what
// touches.ts finds: a variable, by any name that it follows. What it does not know (`any`) is no reason: an action calls services,
// and each of them would be one.
//
// Two runs of one function (`titles.map(async (t) => ...)`) go on in the order they are started in, so what they do after the hash
// comes out the same. What one does before its hash and another sees after its own does too while they all come to it together, as
// from the start of a `map`: each stops at its `await`, and then each goes on. Not when they come to it one by one: after another
// wait, or when they are started apart. (`await load(t); left++; const key = await hash(t); if (left > 1) ...`.)
import ts from "typescript";
import { type Analysis, type FnNode, forEachDirect, isFnNode, isSettle, outerOf, paramsOf, skipOuter, writeOf } from "./analyze.ts";
import type { Database } from "./touches.ts";

/** What some code reads, and what it changes, by the variable (touches.ts), with a place for each. */
interface Does {
  sees: Map<ts.Node, ts.Node>;
  changes: Map<ts.Node, ts.Node>;
}
/** What a run does after the `await`, before it but after another wait (`mid`), and before it waits at all (`start`). */
type Run = Record<"late" | "mid" | "start", Does>;
const does = (): Does => ({ sees: new Map(), changes: new Map() });
const both = (x: Does, y: Does): Does => ({ sees: new Map([...y.sees, ...x.sees]), changes: new Map([...y.changes, ...x.changes]) });
export interface Race {
  /** What comes after the `await`: it reads (`isRead`) or changes what `by`, which runs beside it, changes or reads. */
  late: ts.Node;
  by: ts.Node;
  isRead: boolean;
  /** Of two runs of one function: what the other does before it awaits the hash. */
  before?: ts.Node;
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
      const run: Run = { late: this.lateOf(at, home), ...this.beforeOf(at, ts.isCallExpression(n) ? n.arguments : [], home) };
      const found = this.held(run, this.startedBefore(at, home), at) ?? this.above(home, run, new Set());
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
  /** `run` of `f` beside what runs with each call of `f`, and with each call of the function that has that call. */
  private above(f: FnNode, run: Run, seen: Set<ts.Node>): Race | undefined {
    if (seen.has(f)) return undefined;
    seen.add(f);
    for (const c of this.callsOf(f)) {
      const home = homeOf(c);
      if (!home?.body) continue;
      const isCallee = this.a.functionOf(skipOuter(c.expression)) === f;
      const given = this.givenBy(run, f, c);
      const again = isCallee ? this.inLoop(c, home) : c;
      const found = (again && this.twice(given, again, again !== c && this.waitsAt(again, home))) ?? this.held(given, [...this.beside(c, home), ...this.startedBefore(c, home)], c);
      if (found) return found;
      const { start, mid } = this.beforeOf(c, isCallee ? c.arguments : [], home);
      // (What it does at its start comes after a wait, when its call does.)
      const isLate = this.firstWait(c, home) !== undefined;
      const up = this.above(home, { late: given.late, mid: isLate ? both(mid, both(given.start, given.mid)) : both(mid, given.mid), start: isLate ? start : both(start, given.start) }, seen);
      if (up) return up;
    }
    return undefined;
  }
  /** Two runs of what `run` is of. `isApart`: they are not started together. */
  private twice({ late, mid, start }: Run, by: ts.Node, isApart: boolean): Race | undefined {
    const early = isApart ? both(mid, start) : mid;
    for (const [d, at] of late.sees) if (early.changes.has(d)) return { late: at, by, isRead: true, before: early.changes.get(d)! };
    for (const [d, at] of late.changes) if (early.sees.has(d)) return { late: at, by, isRead: false, before: early.sees.get(d)! };
    return undefined;
  }
  /** The loop of `home` that the call `c` is in, when it does not wait for it there. */
  private inLoop(c: ts.CallExpression, home: FnNode): ts.Node | undefined {
    const waits = this.waitsOf(c);
    for (let x: ts.Node = c; x !== home.body; x = x.parent) if (isLoop(x.parent) && !waits.some((w) => isIn(w, x.parent))) return x.parent;
    return undefined;
  }
  private waitsAt(n: ts.Node, home: FnNode): boolean {
    return this.waits(home).some((w) => isIn(w, n));
  }
  private waits(home: FnNode): ts.Node[] {
    const out: ts.Node[] = [];
    forEachDirect(home, (n) => void ((ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier)) && out.push(n)));
    return out;
  }
  /** The first wait of `home`, when it comes before `at`. */
  private firstWait(at: ts.Node, home: FnNode): ts.Node | undefined {
    return this.waits(home).find((w) => w.end <= at.pos);
  }
  /** What `f` does with its parameters, it does with what the call `c` gives it. */
  private givenBy(run: Run, f: FnNode, c: ts.CallExpression): Run {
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
    const all = ({ sees, changes }: Does): Does => ({ sees: to(sees), changes: to(changes) });
    return { late: all(run.late), mid: all(run.mid), start: all(run.start) };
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
  private put(n: ts.Node, to: Does): void {
    // (A function that is declared there is asked where it is called.)
    if (ts.isFunctionDeclaration(n) || (ts.isVariableStatement(n) && n.declarationList.declarations.every((d) => d.initializer && isFnNode(skipOuter(d.initializer))))) return;
    const { sees, changes } = this.db.of(n);
    for (const d of changes.keys()) if (typeof d !== "string" && !to.changes.has(d)) to.changes.set(d, this.useIn(n, d, false) ?? n);
    for (const d of sees) {
      if (typeof d === "string" || to.sees.has(d)) continue;
      const use = this.useIn(n, d, true);
      if (use !== null) to.sees.set(d, use ?? n);
    }
  }
  /** What of `home` runs before `at`, and `args`, which it is given: before the first wait, and after it. */
  private beforeOf(at: ts.Node, args: readonly ts.Node[], home: FnNode): Pick<Run, "mid" | "start"> {
    const out = { mid: does(), start: does() };
    const wait = this.firstWait(at, home);
    const put = (n: ts.Node): void => this.put(n, wait && n.end >= wait.end ? out.mid : out.start);
    args.forEach(put);
    for (let x = at; x !== home.body; x = x.parent) ts.forEachChild(x.parent, (y) => void (y.end <= x.pos && put(y)));
    return out;
  }
  /** What of `home` runs after `at`. */
  private lateOf(at: ts.Node, home: FnNode): Does {
    const late = does();
    const put = (n: ts.Node): void => this.put(n, late);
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
    const of = (r: ts.Node): { x: ts.Expression; reads: boolean; writes?: boolean } => {
      let x = outerOf(r) as ts.Expression;
      while ((ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent)) && x.parent.expression === x) x = outerOf(x.parent) as ts.Expression;
      const to = writeOf(x);
      const p = x.parent;
      if (ts.isCallExpression(p) && p.expression === x && ts.isPropertyAccessExpression(x)) {
        const writes = KEEPS.has(x.name.text);
        return writes ? { x: p, reads: !ts.isExpressionStatement(outerOf(p).parent), writes } : { x: x.expression, reads: true };
      }
      return to === undefined ? { x, reads: true } : { x: p as ts.Expression, reads: to === "other", writes: true };
    };
    const all = uses.map(of);
    const found = isRead ? all.find((u) => u.reads) : (all.find((u) => u.writes) ?? all[0]);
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
  private held(run: Run, others: readonly ts.Node[], c: ts.Node): Race | undefined {
    const { late } = run;
    const same = ts.isCallExpression(c) ? this.a.functionOf(skipOuter(c.expression)) : undefined;
    const home = homeOf(c);
    for (const x of others) {
      // (`const q = moves();`)
      const only = ts.isVariableStatement(x) && x.declarationList.declarations.length === 1 ? x.declarationList.declarations[0]!.initializer : ts.isExpressionStatement(x) ? x.expression : undefined;
      const y = only ? skipOuter(only) : ts.isExpression(x) ? skipOuter(x) : x;
      const f = ts.isCallExpression(y) ? this.a.functionOf(skipOuter(y.expression)) : undefined;
      if (f && f === same) {
        const isApart = !!home?.body && this.waits(home).some((w) => Math.min(c.end, x.end) <= w.pos && w.end <= Math.max(c.pos, x.pos));
        const found = this.twice(run, x, isApart);
        if (found) return found;
        continue;
      }
      const { sees, changes } = this.db.of(x);
      for (const [d, at] of late.sees) if (changes.has(d)) return { late: at, by: x, isRead: true };
      for (const [d, at] of late.changes) if (sees.has(d) && this.useIn(x, d, true) !== null) return { late: at, by: x, isRead: false };
    }
    return undefined;
  }
}
