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
// wait, or when they are started apart. (`await load(t); left++; const key = await hash(t); if (left > 1) ...`.) What a run has for
// itself is nothing to the other: a variable of that function, and a row that it read. What both hold goes by a name of outside too: the
// cache that the row came from, or what the runs are given.
//
// A hash may be far below many callers. So the sets that touches.ts keeps are asked first, and where a variable is used only of one
// that both have; what is known of a function or of a call is kept; and a call that nothing was found above is not gone up from again.
import ts from "typescript";
import { type Analysis, type FnNode, forEachDirect, isFnNode, isSettle, outerOf, paramsOf, skipOuter, writeOf } from "./analyze.ts";
import type { Database } from "./touches.ts";

/** Where a variable is used: in `n`, by the name `d`, which the caller of that function may give another. */
interface Use {
  n: ts.Node;
  d: ts.Node;
}
/** All of them, in order; the lists are shared, for the same ones come up by many calls. */
type Uses = Use | readonly Uses[];
/** What some code reads, and what it changes, by the variable (touches.ts). */
interface Does {
  sees: Map<ts.Node, Uses>;
  changes: Map<ts.Node, Uses>;
  /** The parameters that it calls: what these do is known where the function is called. */
  calls: Map<ts.Node, Uses>;
}
type Parts = readonly Does[];
/** What a run does before the `await`, but after another wait (`mid`), and before it waits at all (`start`). */
type Early = Record<"mid" | "start", Parts>;
/** What a run does after the `await`, in parts, the innermost first; and before it, which only two runs of one function ask for. */
interface Run {
  late: () => Parts;
  early: () => Early;
}
/** A call of a function, or one that it is given to. */
interface Around {
  c: ts.CallExpression;
  /** The function that has it. */
  home: FnNode;
  isCallee: boolean;
  /** What calls it again before it has ended: a loop, or the method of a list. */
  again: ts.Node | undefined;
  /** What runs beside it: other calls of the same function, and the rest. */
  twins: ts.Node[];
  others: ts.Node[];
  /** Whether that function has waited by then. */
  isLate: boolean;
}
/** By the function and the variable, for what it reads and for what it changes; `null`: looked for, and there is none. */
type Found = readonly [Map<FnNode, Map<ts.Node, ts.Node | null>>, Map<FnNode, Map<ts.Node, ts.Node | null>>];
export interface Race {
  /** What comes after the `await`: it reads (`isRead`) or changes what `by`, which runs beside it, changes or reads. */
  late: ts.Node;
  by: ts.Node;
  isRead: boolean;
  /** Of two runs of one function: what the other does before it awaits the hash. */
  before?: ts.Node;
}
const does = (): Does => ({ sees: new Map(), changes: new Map(), calls: new Map() });
const add = (to: Map<ts.Node, Uses>, d: ts.Node, uses: Uses): void => {
  const all = to.get(d);
  to.set(d, all && all !== uses ? [all, uses] : uses);
};
/** What `race` says of the first variable that both have. (Of few and of many, each of the few is looked for.) */
const common = (mine: ReadonlyMap<ts.Node, unknown>, other: { size: number; keys(): Iterable<ts.Node>; has(d: ts.Node): boolean }, race: (d: ts.Node) => Race | undefined): Race | undefined => {
  if (!mine.size || !other.size || (other.size < mine.size && ![...other.keys()].some((d) => mine.has(d)))) return undefined;
  for (const d of mine.keys()) {
    const found = other.has(d) ? race(d) : undefined;
    if (found) return found;
  }
  return undefined;
};
const first = <T, R>(xs: readonly T[], f: (x: T) => R | undefined): R | undefined => {
  for (const x of xs) {
    const y = f(x);
    if (y !== undefined) return y;
  }
  return undefined;
};
const once = <T>(f: () => T): (() => T) => {
  let known: { is: T } | undefined;
  return () => (known ??= { is: f() }).is;
};
/** `f`, which gives the same each time it is asked of the same node (what else it takes goes with that). */
const kept = <N extends ts.Node, A extends unknown[], R>(f: (n: N, ...more: A) => R): ((n: N, ...more: A) => R) => {
  const known = new Map<N, R>();
  return (n, ...more) => {
    if (!known.has(n)) known.set(n, f(n, ...more));
    return known.get(n)!;
  };
};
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
  of(n: ts.Expression): Race | undefined {
    const seen = new Set<ts.Node>();
    const up = (c: ts.Expression): Race | undefined => {
      const home = homeOf(c);
      if (!home?.body || seen.has(c) || this.clear.has(c)) return undefined;
      seen.add(c);
      const found = this.own(c, home);
      if (found) return found;
      // (Who waits for that function goes on sooner as well.)
      for (const x of this.callsOf(home)) {
        const at = up(x);
        if (at) return at;
      }
      return undefined;
    };
    const found = up(n);
    if (!found) for (const c of seen) this.clear.add(c);
    return found;
  }
  /** The calls that have none, nor any of those of the functions that they are in. */
  private readonly clear = new Set<ts.Node>();
  /** The same of `n` alone, not of who waits for the function that it is in. */
  private readonly own = kept((n: ts.Expression, home: FnNode): Race | undefined => {
    for (const at of this.waitsOf(n)) {
      const beside = this.startedBefore(at, home);
      if (!beside.length && !this.hasOthers(home)) continue;
      const run: Run = {
        late: () => this.lateOf(at, home),
        early: once(() => {
          const { mid, start } = this.beforeOf(at, home);
          const args = ts.isCallExpression(n) ? [this.argsOf(n)] : [];
          return this.firstWait(at, home) ? { mid: [mid, ...args], start: [start] } : { mid: [], start: [start, ...args] };
        }),
      };
      const found = this.held(run, beside) ?? this.higher(home, run);
      if (found) return found;
    }
    return undefined;
  });
  /** What a run of `f` has above it: something beside a call that it is in, or another run of the same function. */
  private higher(f: FnNode, run: Run): Race | undefined {
    if (!this.hasOthers(f)) return undefined;
    for (const { sees, changes } of run.late())
      for (const [of, isRead] of [[sees, true], [changes, false]] as const)
        for (const [d, uses] of of) {
          const by = this.clash(f, d, isRead);
          const late = by && this.place(uses, isRead);
          if (late) return { late, by, isRead };
        }
    for (const { calls } of run.late())
      for (const [d, uses] of calls) {
        const by = this.clashOf(f, d, new Set());
        const late = by && this.place(uses, false);
        if (late) return { late, by, isRead: false };
      }
    return this.above(f, run, new Set());
  }
  /** What runs beside a call of `f`, or of a function that has one, and changes `d`, which `f` reads (`isRead`), or reads what it changes. */
  private clash(f: FnNode, d: ts.Node, isRead: boolean): ts.Node | undefined {
    return this.search(this.clashes, f, d, isRead, ({ others }, _f, _d, ys) => {
      for (const y of ys) {
        const x = others.find((z) => (isRead ? this.doneBy(z).changes.has(y) : this.doneBy(z).sees.has(y) && this.useIn(z, y, true) !== null));
        if (x) return x;
      }
      return undefined;
    });
  }
  /** What runs beside a call of `f` and reads what the function changes that is given there for `d`, which `f` calls. */
  private clashOf(f: FnNode, d: ts.Node, seen: Set<ts.Node>): ts.Node | undefined {
    if (seen.has(d)) return undefined;
    seen.add(d);
    return first(this.around(f), (x) =>
      first(this.givenFor(d, f, x), (e) => {
        const { changes, calls } = this.db.changedBy(e);
        return (
          first([...changes], (y) => x.others.find((z) => this.doneBy(z).sees.has(y) && this.useIn(z, y, true) !== null) ?? this.clash(x.home, y, false)) ?? first([...calls], (y) => this.clashOf(x.home, y, seen))
        );
      }),
    );
  }
  /** Whether `f`, or a function that has a call of it, runs twice at a time, and each run of that does the other thing with `d` as well. */
  private mayMeet(f: FnNode, d: ts.Node, isRead: boolean): boolean {
    return !!this.search(this.meets, f, d, isRead, (x, g, e) => (this.meetsAt(x, g, e, isRead) ? x.c : undefined));
  }
  private meetsAt(x: Around, f: FnNode, d: ts.Node, isRead: boolean): boolean {
    const does = (n: ts.Node | undefined): boolean => !!n && this.doneBy(n)[isRead ? "changes" : "sees"].has(d);
    return (!!x.again || x.twins.length > 0) && (does(f.body) || this.insteadOf(f, x).some((g) => does(g.body)));
  }
  /** The same of what the function changes that is given to `f` for `d`, which `f` calls. */
  private mayMeetBy(f: FnNode, d: ts.Node, seen: Map<FnNode, Set<ts.Node>> = new Map()): boolean {
    const hit = this.meetsBy.get(f)?.get(d);
    if (hit !== undefined) return hit;
    const isFirst = !seen.size;
    const ds = seen.get(f) ?? seen.set(f, new Set()).get(f)!;
    if (ds.has(d)) return false;
    ds.add(d);
    const is = this.around(f).some((x) => {
      if (!this.names(f).has(d)) return this.mayMeetBy(x.home, d, seen); // (of a function around it)
      return this.givenFor(d, f, x).some((e) => {
        const { changes, calls } = this.db.changedBy(e);
        return [...changes].some((y) => this.meetsAt(x, f, y, false) || this.mayMeet(x.home, y, false)) || [...calls].some((y) => this.mayMeetBy(x.home, y, seen));
      });
    });
    const keep = (g: FnNode, y: ts.Node, was: boolean): unknown => (this.meetsBy.get(g) ?? this.meetsBy.set(g, new Map()).get(g)!).set(y, was);
    if (is) keep(f, d, true);
    else if (isFirst) for (const [g, ys] of seen) for (const y of ys) keep(g, y, false); // (all that was met on the way)
    return is;
  }
  private readonly meetsBy = new Map<FnNode, Map<ts.Node, boolean>>();
  /** Of what a run of `f` does after its hash, what may meet another run, there or further up: nothing else has to go up. */
  private meeting(f: FnNode, late: Parts): Parts {
    return late.flatMap((p) => {
      const out = does();
      for (const [d, uses] of p.sees) if (this.mayMeet(f, d, true)) out.sees.set(d, uses);
      for (const [d, uses] of p.changes) if (this.mayMeet(f, d, false)) out.changes.set(d, uses);
      for (const [d, uses] of p.calls) if (this.mayMeetBy(f, d)) out.calls.set(d, uses);
      return out.sees.size || out.changes.size || out.calls.size ? [out] : [];
    });
  }
  private readonly clashes: Found = [new Map(), new Map()];
  private readonly meets: Found = [new Map(), new Map()];
  /**
   * What `look` finds at a call of `f`, or of a function that has one, and so on, of `d` by the names that it has there (`ys`). Kept
   * by the function and the variable: many hashes come up by the same calls.
   */
  private search(known: Found, f: FnNode, d: ts.Node, isRead: boolean, look: (x: Around, f: FnNode, d: ts.Node, ys: ReadonlySet<ts.Node>) => ts.Node | undefined): ts.Node | undefined {
    const of = known[isRead ? 0 : 1];
    const at = (g: FnNode): Map<ts.Node, ts.Node | null> => of.get(g) ?? of.set(g, new Map()).get(g)!;
    const seen = new Map<FnNode, Set<ts.Node>>();
    const next: Array<[FnNode, ts.Node]> = [];
    const go = (g: FnNode, e: ts.Node): void => {
      const es = seen.get(g) ?? seen.set(g, new Set()).get(g)!;
      if (!es.has(e)) es.add(e), next.push([g, e]);
    };
    go(f, d);
    for (const [g, e] of next) {
      const hit = at(g).get(e);
      if (hit === null) continue;
      if (hit) return at(f).set(d, hit), hit;
      for (const x of this.around(g)) {
        const ys = this.givenAs(e, g, x, isRead);
        const found = ys.size ? look(x, g, e, ys) : undefined;
        if (found) return at(f).set(d, found), found;
        for (const y of ys) go(x.home, y);
      }
    }
    for (const [g, e] of next) at(g).set(e, null);
    return undefined;
  }

  /** Every call of `f` in what waits: also `list.map(f)`, which gives a list of them. (One in what is synchronous now is of the copy of `f`.) */
  private readonly callsOf = kept((f: FnNode): ts.CallExpression[] =>
    this.a.callers.records.ends(f).flatMap(({ at }) => {
      const x = outerOf(at).parent;
      const home = homeOf(x);
      return ts.isCallExpression(x) && !(home && this.a.becomesSync(home)) ? [x] : [];
    }),
  );
  /** Whether `f` is what the call runs, or one of those that it may run, and not something that it is given. */
  private isRunBy(c: ts.CallExpression, f: FnNode): boolean {
    return this.a.callers.records.ends(f).some(({ at }) => outerOf(at) === outerOf(c.expression));
  }
  /** `run` of `f` beside another run of it, or of a function that has a call of it. */
  private above(f: FnNode, run: Run, seen: Set<ts.Node>): Race | undefined {
    if (seen.has(f)) return undefined;
    seen.add(f);
    const late = this.meeting(f, run.late());
    if (!late.length) return undefined;
    for (const x of this.around(f)) {
      const { c, home, isCallee, again, isLate } = x;
      const own = this.givenBy({ late: () => late, early: run.early }, f, x);
      if (!own.late().length) continue;
      const given: Run = { late: own.late, early: once(() => ({ ...own.early(), mid: [...own.early().mid, ...this.insteadOf(f, x).map((g) => this.whole(g.body!))] })) };
      const found = (again && this.twice(given, again, again !== c && this.waitsAt(again, home))) ?? first(x.twins, (y) => this.twice(given, y, this.waits(home).some((w) => Math.min(c.end, y.end) <= w.pos && w.end <= Math.max(c.pos, y.pos))));
      if (found) return found;
      const early = once((): Early => {
        const { start, mid } = this.beforeOf(c, home);
        const args = isCallee ? [this.argsOf(c)] : [];
        const own = given.early();
        // (What it does at its start comes after a wait, when its call does.)
        return isLate ? { mid: [...own.mid, ...own.start, mid, ...args], start: [start] } : { mid: own.mid, start: [...own.start, start, ...args] };
      });
      const up = this.above(home, { late: given.late, early }, seen);
      if (up) return up;
    }
    return undefined;
  }
  /** The other functions that the call may run in place of `f`: `keys.map((key) => RUNS[key](ctx))` runs one beside another. */
  private insteadOf(f: FnNode, { c, isCallee }: Around): readonly FnNode[] {
    return isCallee ? this.runBy(c).filter((g) => g !== f) : [];
  }
  private readonly runBy = kept((c: ts.CallExpression): readonly FnNode[] => (this.a.callers.records.calledAt(c.expression) ?? []).filter((g) => g.body && this.goesOn(g.body)));
  private readonly whole = kept((n: ts.Node): Does => {
    const out = does();
    this.put(n, out);
    return out;
  });
  /** Each call of `f`, or that `f` is given to, and what is known of it whatever `f` does. */
  private readonly around = kept((f: FnNode): Around[] =>
    this.callsOf(f).flatMap((c) => {
      const home = homeOf(c);
      if (!home?.body) return [];
      // (Also of a table: `const run = RUNS[name]; await run(ctx, org)`.)
      const isCallee = this.a.functionOf(skipOuter(c.expression)) === f || this.isRunBy(c, f);
      const beside = [...this.beside(c, home), ...this.startedBefore(c, home)];
      return [{ c, home, isCallee, again: isCallee ? this.inLoop(c, home) : c, twins: isCallee ? beside.filter((x) => this.mayCall(x, f)) : [], others: isCallee ? beside.filter((x) => this.calledIn(x) !== f) : beside, isLate: this.firstWait(c, home) !== undefined }];
    }),
  );
  /** The function that `x` is a call of: `moves()`, `const q = moves();`. */
  private calledIn(x: ts.Node): FnNode | undefined {
    const y = this.callIn(x);
    return y && this.a.functionOf(skipOuter(y.expression));
  }
  private mayCall(x: ts.Node, f: FnNode): boolean {
    const y = this.callIn(x);
    return !!y && (this.calledIn(x) === f || this.isRunBy(y, f));
  }
  private callIn(x: ts.Node): ts.CallExpression | undefined {
    const only = ts.isVariableStatement(x) && x.declarationList.declarations.length === 1 ? x.declarationList.declarations[0]!.initializer : ts.isExpressionStatement(x) ? x.expression : undefined;
    const y = only ? skipOuter(only) : ts.isExpression(x) ? skipOuter(x) : x;
    return ts.isCallExpression(y) ? y : undefined;
  }
  /** Whether anything runs beside a call of `f`, or of a function that has one: where nothing does, nothing else is asked. */
  private readonly hasOthers = kept((f: FnNode): boolean => {
    const seen = new Set<FnNode>([f]);
    for (const g of seen) {
      if (this.alone.has(g)) continue;
      if (this.around(g).some((x) => x.again || x.twins.length || x.others.length)) return true;
      for (const { home } of this.around(g)) seen.add(home);
    }
    for (const g of seen) this.alone.add(g);
    return false;
  });
  private readonly alone = new Set<FnNode>();
  /** Two runs of what `run` is of. `isApart`: they are not started together. */
  private twice({ late: after, early: of }: Run, by: ts.Node, isApart: boolean): Race | undefined {
    const late = after();
    if (!late.length) return undefined;
    const { mid, start } = of();
    const early = isApart ? [...mid, ...start] : mid;
    for (const [mine, other, isRead] of [["sees", "changes", true], ["changes", "sees", false]] as const)
      for (const l of late)
        for (const e of early) {
          const found = common(l[mine], e[other], (d) => {
            const [at, before] = [this.place(l[mine].get(d)!, isRead), this.place(e[other].get(d)!, !isRead)];
            return at && before && { late: at, by, isRead, before };
          });
          if (found) return found;
        }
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
  private readonly waits = kept((home: FnNode): ts.Node[] => {
    const out: ts.Node[] = [];
    forEachDirect(home, (n) => void ((ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier)) && out.push(n)));
    return out;
  });
  /** The first wait of `home`, when it comes before `at`. */
  private firstWait(at: ts.Node, home: FnNode): ts.Node | undefined {
    return this.waits(home).find((w) => w.end <= at.pos);
  }
  /** The names that `f` has for what it is given, each with the parameter that it is of. */
  private readonly names = kept((f: FnNode): ReadonlyMap<ts.Node, number> => {
    const of = (p: ts.ParameterDeclaration | ts.BindingElement, i: number): Array<readonly [ts.Node, number]> => [[p, i], ...(ts.isIdentifier(p.name) ? [] : p.name.elements.flatMap((x) => (ts.isBindingElement(x) ? of(x, i) : [])))];
    return new Map(paramsOf(f).flatMap((p, i) => of(p, i)));
  });
  /** What `d` of `f` is for who has the call `c`: of a parameter, also what the call gives for it. (What is its own is nothing to another run, nor to who calls it.) */
  private givenAs(d: ts.Node, f: FnNode, x: Around, isRead: boolean): ReadonlySet<ts.Node> {
    const out = new Set<ts.Node>();
    const { isCallee } = x;
    const i = this.names(f).get(d);
    // (What it changes of `{ row, cache }` is the parts that it changes. Of `await load(id)`, what `load` gives, not what it reads to make that.)
    for (const e of this.givenFor(d, f, x)) for (const part of isRead || !isCallee ? [e] : this.db.partsOf(e, paramsOf(f)[i!]!)) for (const y of this.db.comesFrom(part)) out.add(y);
    if (!this.db.isLeftIn(d, f)) out.add(d);
    return out;
  }
  /** What the call has for the parameter that `d` is, or is taken out of. */
  private givenFor(d: ts.Node, f: FnNode, { c, isCallee }: Around): readonly ts.Expression[] {
    const i = this.names(f).get(d);
    const callee = skipOuter(c.expression);
    return i === undefined ? [] : isCallee ? this.givenAt(c, f, i) : [...(ts.isPropertyAccessExpression(callee) ? [callee.expression] : []), ...c.arguments.filter((x) => this.a.functionOf(x) !== f)];
  }
  /** The arguments that the call `c` of `f` has for its parameter at `i`. (After a spread, any may be it.) */
  private givenAt(c: ts.CallExpression, f: FnNode, i: number): readonly ts.Expression[] {
    const spread = c.arguments.findIndex(ts.isSpreadElement);
    if (spread >= 0 && spread <= i) return c.arguments.slice(spread);
    return paramsOf(f)[i]?.dotDotDotToken ? c.arguments.slice(i) : c.arguments.slice(i, i + 1);
  }
  /**
   * What `f` does with its parameters, it does with what the call gives it. For another run, which has variables of its own: what one of
   * `f` holds is another's too only by the name of what gave it, a cache or a parameter, and touches.ts has that one as well.
   */
  private givenBy(run: Run, f: FnNode, x: Around): Run {
    const all = (parts: Parts): Parts => {
      const up = does();
      for (const p of parts) for (const what of ["sees", "changes"] as const) for (const [d, uses] of p[what]) for (const y of this.givenAs(d, f, x, what === "sees")) if (!this.db.isOf(y, f)) add(up[what], y, uses);
      for (const p of parts)
        for (const [d, uses] of p.calls) {
          if (!this.names(f).has(d)) add(up.calls, d, uses); // (of a function around it)
          for (const e of this.givenFor(d, f, x)) {
            const { changes, calls } = this.db.changedBy(e);
            for (const y of changes) add(up.changes, y, uses);
            for (const y of calls) add(up.calls, y, uses);
          }
        }
      return up.sees.size || up.changes.size || up.calls.size ? [up] : [];
    };
    return { late: once(() => all(run.late())), early: once(() => ({ mid: all(run.early().mid), start: all(run.early().start) })) };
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
    const { sees, changes } = this.db.outline(n);
    for (const d of changes.keys()) add(to.changes, d, { n, d });
    for (const d of sees) add(to.sees, d, { n, d });
    for (const d of this.db.calledIn(n)) for (const what of ["sees", "calls"] as const) add(to[what], d, { n, d });
  }
  /** Where the first of `uses` is, of those that read it or of those that change it: undefined when none does. */
  private place(uses: Uses, isRead: boolean, seen = new Set<Uses>()): ts.Node | undefined {
    if (seen.has(uses)) return undefined;
    seen.add(uses);
    if ("d" in uses) {
      const at = this.useIn(uses.n, uses.d, isRead);
      return at === null ? undefined : (at ?? this.callTo(uses.n, uses.d, isRead) ?? uses.n);
    }
    for (const x of uses) {
      const at = this.place(x, isRead, seen);
      if (at) return at;
    }
    return undefined;
  }
  /** What of `home` runs before `at`: before the first wait, and after it. */
  private readonly beforeOf = kept((at: ts.Node, home: FnNode): Record<"mid" | "start", Does> => {
    const out = { mid: does(), start: does() };
    const wait = this.firstWait(at, home);
    for (let x = at; x !== home.body; x = x.parent) ts.forEachChild(x.parent, (y) => void (y.end <= x.pos && this.put(y, wait && y.end >= wait.end ? out.mid : out.start)));
    return out;
  });
  /** What the call `c` is given, which runs before it. */
  private readonly argsOf = kept((c: ts.CallExpression): Does => {
    const out = does();
    for (const x of c.arguments) this.put(x, out);
    return out;
  });
  /** What of `home` runs after `at`. */
  private readonly lateOf = kept((at: ts.Node, home: FnNode): Parts => {
    const out: Does[] = [];
    const put = (...all: ts.Node[]): void => {
      const late = does();
      for (const n of all) this.put(n, late);
      out.push(late);
    };
    for (let x = at; x !== home.body; x = x.parent) {
      const p = x.parent;
      const isSet = ts.isBinaryExpression(p) && p.right === x && writeOf(p.left) !== undefined;
      if (isLoop(p) || isSet || (ts.isCallExpression(p) && p.expression !== x)) put(p);
      else if (ts.isBlock(p)) out.push(this.tails(p)[p.statements.indexOf(x as ts.Statement) + 1]!);
      else if (!(ts.isIfStatement(p) || ts.isConditionalExpression(p)) || p.getChildAt(ts.isIfStatement(p) ? 2 : 0) === x) {
        const rest: ts.Node[] = [];
        ts.forEachChild(p, (y) => void (y.pos >= x.end && rest.push(y)));
        put(...rest);
      }
    }
    return out.filter((x) => x.sees.size || x.changes.size || x.calls.size);
  });
  /** What the statements of `b` do from each one on: in a long function, many calls have the same ones after them. */
  private readonly tails = kept((b: ts.Block): readonly Does[] => {
    const out = [does()];
    for (const n of [...b.statements].reverse()) {
      const [last] = out;
      const next = does();
      this.put(n, next);
      for (const what of ["sees", "changes", "calls"] as const) for (const [d, uses] of last![what]) add(next[what], d, uses);
      out.unshift(next);
    }
    return out;
  });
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
      // (`count()`, of a parameter: what it does there.)
      if (ts.isCallExpression(p) && p.expression === x) return { x: p, reads: true };
      return to === undefined ? { x, reads: true } : { x: p as ts.Expression, reads: to === "other", writes: true };
    };
    const all = uses.map(of);
    const found = isRead ? all.find((u) => u.reads) : (all.find((u) => u.writes) ?? all[0]);
    return found ? found.x : null;
  }
  /** `n`, and the functions of the app that it calls. */
  private runsIn(n: ts.Node): readonly ts.Node[] {
    const out = new Set<ts.Node>([n]);
    for (const x of out) for (const b of this.callsIn(x)) out.add(b);
    return [...out];
  }
  /** The first call in `n` that comes to `d` by a function that is not found by its name: `count()`, where `count` is taken out of an object. */
  private callTo(n: ts.Node, d: ts.Node, isRead: boolean): ts.Node | undefined {
    const does = (b: ts.Node): boolean => (isRead ? this.db.outline(b).sees.has(d) : this.db.outline(b).changes.has(d));
    if (ts.isCallExpression(n) && this.db.targets(n.expression)?.some((f) => f.body && does(f.body))) return n;
    return ts.forEachChild(n, (x) => this.callTo(x, d, isRead));
  }
  /** The bodies of the functions that `n` calls itself. */
  private readonly callsIn = kept((n: ts.Node): readonly ts.Node[] => {
    const out = new Set<ts.Node>();
    const look = (y: ts.Node): void => {
      const f = ts.isCallExpression(y) ? this.a.functionOf(skipOuter(y.expression)) : undefined;
      if (f?.body) out.add(f.body);
      ts.forEachChild(y, look);
    };
    look(n);
    return [...out];
  });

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
  private readonly goesOn = kept((x: ts.Node): boolean => {
    const seen = new Set<ts.Node>([x]);
    for (const y of seen) {
      if (waitsIn(y)) return true;
      for (const b of [...this.callsIn(y), ...this.givenIn(y).map((e) => this.a.callbackOf(e)?.body ?? e)]) if (!this.atOnce.has(b)) seen.add(b);
    }
    for (const y of seen) this.atOnce.add(y);
    return false;
  });
  /** Bodies that wait for nothing, nor do the functions that they call. */
  private readonly atOnce = new Set<ts.Node>();
  /** The calls of `home` that give a Promise, come before `at`, and are not waited for until then. */
  private startedBefore(at: ts.Node, home: FnNode): ts.Node[] {
    return this.started(home).filter(({ n, waits }) => n.end <= at.pos && waits.every((w) => w.end > at.pos) && this.goesOn(n)).map(({ n }) => n);
  }
  private readonly started = kept((home: FnNode): ReadonlyArray<{ n: ts.CallExpression; waits: ts.Node[] }> => {
    const out: Array<{ n: ts.CallExpression; waits: ts.Node[] }> = [];
    forEachDirect(home, (n) => {
      if (!ts.isCallExpression(n)) return;
      const p = outerOf(n).parent;
      if (ts.isAwaitExpression(p) || ts.isReturnStatement(p) || ts.isCallExpression(p) || ts.isPropertyAccessExpression(p) || !this.isPromise(n)) return; // (the one around it is asked)
      out.push({ n, waits: this.waitsOf(n) });
    });
    return out;
  });
  private isPromise(n: ts.Expression): boolean {
    const { checker } = this.a;
    const t = checker.getTypeAtLocation(n);
    return !(t.flags & ts.TypeFlags.Any) && (t.isUnion() ? t.types : [t]).some((x) => !!checker.getPropertyOfType(checker.getApparentType(x), "then"));
  }
  /** What the functions around `n` are given for those that it calls, by each call of them: `() => lent`, of `count()`. */
  private readonly givenIn = kept((n: ts.Node): readonly ts.Expression[] => {
    const out = new Set<ts.Expression>();
    const seen = new Set<ts.Node>(this.db.calledIn(n));
    for (const d of seen) {
      const f = homeOf(d);
      const i = f && this.names(f).get(d);
      if (!f || i === undefined) continue;
      for (const c of this.callsOf(f)) {
        const isCallee = this.a.functionOf(skipOuter(c.expression)) === f || this.isRunBy(c, f);
        for (const e of isCallee ? this.givenAt(c, f, i) : []) {
          out.add(e);
          for (const y of this.db.changedBy(e).calls) seen.add(y);
        }
      }
    }
    return [...out];
  });
  /** What `n` reads and changes, also in those. */
  private readonly doneBy = kept((n: ts.Node): { sees: ReadonlySet<ts.Node>; changes: ReadonlySet<ts.Node> } => {
    const { sees, changes } = this.db.outline(n);
    const given = this.givenIn(n).map((e) => this.db.changedBy(e));
    return { sees: new Set([...sees, ...given.flatMap((x) => [...x.sees])]), changes: new Set([...changes.keys(), ...given.flatMap((x) => [...x.changes])]) };
  });
  /** What of `others` runs beside `run`, in the function that it is of. */
  private held(run: Run, others: readonly ts.Node[]): Race | undefined {
    if (!others.length) return undefined;
    const late = run.late();
    for (const x of others) {
      const { sees, changes } = this.doneBy(x);
      for (const l of late) {
        const found =
          common(l.sees, changes, (d) => ((at) => at && { late: at, by: x, isRead: true })(this.place(l.sees.get(d)!, true))) ??
          common(l.changes, sees, (d) => (this.useIn(x, d, true) !== null ? ((at) => at && { late: at, by: x, isRead: false })(this.place(l.changes.get(d)!, false)) : undefined));
        if (found) return found;
      }
    }
    return undefined;
  }
}
