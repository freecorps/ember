// What is read sooner than it was (`ember migrate convex`, #696). A helper that only hashes becomes synchronous, and an action still
// awaits it: `const key = await hash(title); return key + shelf.at`. WebCrypto took longer than a call beside it that waits for
// little, `async () => { await turn(); shelf.at = "b"; }`; now nothing is waited for, so what comes after that `await` runs before the
// change. The same the other way round: what comes after it changes `shelf`, and the call beside it reads it.
//
// Such a hash stays async, with an item. What runs beside the function that awaits it (`beside`): the other items of the list that
// its call is in, what was started before and is not waited for yet, or was left running by what was waited for (`leaves`: `void
// mark(shelf)`, in `start` of `await start()`), and, where its call is not waited for at once, what comes after it. Then the same of the function that calls it, which ends sooner too, up to the action. What is read and changed is what
// touches.ts finds: a variable, by any name that it follows. A call of the app of which it is not found what it runs may wait, and
// may do anything (`ANY`). Not one on `ctx`, nor one of a package: that has only what it is given.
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
import { ActionCalls } from "./action-calls.ts";
import { type Analysis, type FnNode, forEachDirect, isAsync, isFnNode, isSettle, LOGICAL, outerOf, paramsOf, skipOuter, writeOf } from "./analyze.ts";
import { type Frame, Frames } from "./frames.ts";
import { type Database, defaultsIn, type Left } from "./touches.ts";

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
  /** Nothing is waited for from its start on: it is of a function that becomes synchronous whole. So one is over before the next starts. */
  isAtOnce?: boolean | undefined;
  /** The hash is in a helper that becomes synchronous: what a call above it only names is asked in what is called (`argsAtOnce`). */
  isBelow?: boolean | undefined;
}
/** A call of a function, or one that it is given to. */
interface Around {
  c: ts.CallExpression;
  /** The function that has it, and that run of it: who calls that is looked for next. */
  home: FnNode;
  up: Frame;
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
type Found = readonly [Kept, Kept];
type Kept = readonly [Map<Frame, Map<ts.Node, ts.Node | null>>, Map<Frame, Map<ts.Node, ts.Node | null>>];
interface Done {
  sees: ReadonlySet<ts.Node>;
  changes: ReadonlySet<ts.Node>;
}
export interface Race {
  /** What comes after the `await`: it reads (`isRead`) or changes what `by`, which runs beside it, changes or reads. */
  late: ts.Node;
  by: ts.Node;
  isRead: boolean;
  /** Of two runs of one function: what the other does before it awaits the hash. */
  before?: ts.Node;
  /** The call that was waited for and left `by` running; `by` is that call itself where it is not known what it left. */
  leftBy?: ts.Node;
  /** What `by` runs is not found, or `late`, or what runs beside it: it may. */
  isUnseen?: true;
}
const does = (): Does => ({ sees: new Map(), changes: new Map(), calls: new Map() });
const add = (to: Map<ts.Node, Uses>, d: ts.Node, uses: Uses): void => {
  const all = to.get(d);
  to.set(d, all && all !== uses ? [all, uses] : uses);
};
/** Anything: what a call reads and changes of which it is not found what it runs. */
const ANY: ts.Node = ts.factory.createIdentifier("any");
interface Names {
  size: number;
  keys(): Iterable<ts.Node>;
  has(d: ts.Node): boolean;
}
/** What `race` says of the first variable that both have, by the name that each has it by. (Of few and of many, each of the few is looked for.) */
const common = (mine: Names, other: Names, race: (d: ts.Node, e: ts.Node) => Race | undefined): Race | undefined => {
  if (!mine.size || !other.size || (other.size < mine.size && ![...other.keys()].some((d) => mine.has(d)))) return undefined;
  for (const d of mine.keys()) {
    const found = d !== ANY && other.has(d) ? race(d, d) : undefined;
    if (found) return found;
  }
  return undefined;
};
/** The same where one of them does what is not found: with any variable that `mayChange`. */
const unseen = (mine: Names, other: Names, mayChange: (d: ts.Node) => boolean, race: (d: ts.Node, e: ts.Node) => Race | undefined): Race | undefined => {
  const of = (x: Names): ts.Node | undefined => (x.has(ANY) ? ANY : [...x.keys()].find(mayChange));
  const [d, e] = mine.has(ANY) || other.has(ANY) ? [of(mine), of(other)] : [];
  const found = d && e && race(d, e);
  return found && { ...found, isUnseen: true };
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
const kept = <N extends object, A extends unknown[], R>(f: (n: N, ...more: A) => R): ((n: N, ...more: A) => R) => {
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
/** An object, a list or a function that is written there, or a `new Map()`: nothing else has it yet. */
const isMadeHere = (e: ts.Expression): boolean => ts.isObjectLiteralExpression(e) || ts.isArrayLiteralExpression(e) || ts.isNewExpression(e) || isFnNode(e);
const waitsIn = (n: ts.Node, over?: ReadonlySet<ts.Node>): boolean => !over?.has(n) && (ts.isAwaitExpression(n) || (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "then") || !!ts.forEachChild(n, (x) => waitsIn(x, over)));

const bodiesOf = ({ bodies, done }: Left["runs"]): readonly ts.Node[] => (done.size ? bodies.filter((b) => !done.has(b)) : bodies);
/** The calls that a body leaves running, and the bodies that it runs. */
interface LeftIn {
  calls: readonly ts.Expression[];
  isUnsure: boolean;
  runs: ReadonlyArray<readonly [body: ts.Node, isAwaited: boolean]>;
}

export class Races {
  private readonly a: Analysis;
  private readonly db: Database;
  private readonly actionCalls: ActionCalls;
  private readonly frames: Frames;
  constructor(a: Analysis, db: Database) {
    this.a = a;
    this.db = db;
    this.actionCalls = new ActionCalls(a);
    this.frames = new Frames(a, (f) => this.callsOf(f), (c, f) => this.isCalleeOf(c, f), (f) => !!this.lostAt(f), (f) => this.isHandler(f));
  }

  /** The first thing that the call `n`, which gives its value at once now, may make another: undefined when there is none. */
  of(n: ts.Expression): Race | undefined {
    const seen = new Map<Frame, Set<ts.Node>>();
    const up = (c: ts.Expression, of: Frame): Race | undefined => {
      if (!of.fn.body || seen.get(of)?.has(c) || this.clear.get(of)?.has(c) || this.clear.get(this.frames.of(of.fn))?.has(c)) return undefined;
      (seen.get(of) ?? seen.set(of, new Set()).get(of)!).add(c);
      const found = this.own(of)(c);
      if (found) return found;
      // (Who waits for that function goes on sooner as well.)
      for (const x of this.frames.callers(of)) {
        const at = x.up && up(x.c, x.up);
        if (at) return at;
      }
      return undefined;
    };
    const home = homeOf(n);
    const found = home && up(n, this.frames.of(home));
    if (!found) for (const [of, cs] of seen) for (const c of cs) (this.clear.get(of) ?? this.clear.set(of, new Set()).get(of)!).add(c);
    return this.named(found);
  }
  /**
   * The same for a function that becomes synchronous whole: of what it started itself before `n`, and of what runs beside a call of it, further up,
   * in one that stays async. (`void late(plan); const tag = await planTag(plan);`, where `planTag` reads `plan` after its hash.) What comes after its
   * call is asked there, by `of`.
   */
  before(n: ts.Expression): Race | undefined {
    const home = homeOf(n);
    return (
      home?.body &&
      this.named(
        first(this.waitsOf(n), (at) => {
          const run = { ...this.runAt(n, at, home), isAtOnce: true, isBelow: true };
          return this.held(run, this.startedBefore(at, home)) ?? this.higher(this.frames.of(home), run);
        }),
      )
    );
  }
  /** The calls that have none, nor any of those of the functions that they are in. */
  private readonly clear = new Map<Frame, Set<ts.Node>>();
  /** The same of `n` alone, not of who waits for the function that it is in. */
  private readonly own = kept((of: Frame) =>
    kept((n: ts.Expression): Race | undefined => {
      for (const at of this.waitsOf(n)) {
        const beside = this.startedBefore(at, of.fn);
        if (!beside.length && !this.hasOthers(of)) continue;
        const run = this.runAt(n, at, of.fn);
        const found = this.held(run, beside) ?? this.higher(of, run);
        if (found) return found;
      }
      return undefined;
    }),
  );
  private runAt(n: ts.Expression, at: ts.Node, home: FnNode): Run {
    return {
      late: () => this.lateOf(at, home),
      early: once(() => {
        const { mid, start } = this.beforeOf(at, home);
        const args = ts.isCallExpression(n) ? [this.argsOf(n)] : [];
        return this.firstWait(at, home) ? { mid: [mid, ...args], start: [start] } : { mid: [], start: [start, ...args] };
      }),
    };
  }
  /** What a run of `f` has above it: something beside a call that it is in, or another run of the same function. */
  private higher(f: Frame, run: Run): Race | undefined {
    if (!this.hasOthers(f)) return undefined;
    for (const { sees, changes } of run.late())
      for (const [of, isRead] of [[sees, true], [changes, false]] as const)
        for (const [d, uses] of of) {
          const by = this.clash(f, d, isRead);
          const late = by && this.place(uses, isRead);
          if (late) return { late, by, isRead, ...this.unseenAt(d, by) };
        }
    for (const { calls } of run.late())
      for (const [d, uses] of calls) {
        const by = this.clashOf(f, d, new Set());
        const late = by && this.place(uses, false);
        if (late) return { late, by, isRead: false, ...this.unseenAt(d, by) };
      }
    return this.above(f, run, new Set());
  }
  /** What runs beside a call of `f`, or of a function that has one, and changes `d`, which `f` reads (`isRead`), or reads what it changes. */
  private clash(f: Frame, d: ts.Node, isRead: boolean): ts.Node | undefined {
    return this.search(this.clashes, f, d, isRead, ({ others }, _f, _d, ys, isLeft) => {
      for (const y of ys) {
        const x = others.find((z) => this.hasOf(this.doneBy(z), isRead ? "changes" : "sees", y) && (!isLeft(y) || this.doneBy(z)[isRead ? "changes" : "sees"].has(ANY) || this.comesTo(z, y)) && (isRead || this.useIn(z, y, true) !== null));
        if (x) return x;
      }
      return undefined;
    });
  }
  /** What runs beside a call of `f` and reads what the function changes that is given there for `d`, which `f` calls. */
  private clashOf(f: Frame, d: ts.Node, seen: Set<ts.Node>): ts.Node | undefined {
    if (seen.has(d)) return undefined;
    seen.add(d);
    return first(this.around(f), (x) =>
      first(this.givenFor(d, f.fn, x), (e) => {
        const { changes: own, calls, isOpen } = this.db.changedBy(e);
        const changes = isOpen ? [...own, ANY] : [...own];
        return (
          first(changes, (y) => x.others.find((z) => this.hasOf(this.doneBy(z), "sees", y) && this.useIn(z, y, true) !== null) ?? this.clash(x.up, y, false)) ?? first([...calls], (y) => this.clashOf(x.up, y, seen))
        );
      }),
    );
  }
  /** Whether `f`, or a function that has a call of it, runs twice at a time, and each run of that does the other thing with `d` as well. */
  private mayMeet(f: Frame, d: ts.Node, isRead: boolean): boolean {
    return !!this.search(this.meets, f, d, isRead, (x, g, e) => (this.meetsAt(x, g.fn, e, isRead) ? x.c : undefined));
  }
  private meetsAt(x: Around, f: FnNode, d: ts.Node, isRead: boolean): boolean {
    const does = (n: ts.Node | undefined): boolean => !!n && this.hasOf(this.doneBy(n), isRead ? "changes" : "sees", d);
    return (!!x.again || x.twins.length > 0) && (does(f.body) || this.insteadOf(f, x).some((o) => this.hasOf({ sees: new Set(o.sees.keys()), changes: new Set(o.changes.keys()) }, isRead ? "changes" : "sees", d)));
  }
  /** The same of what the function changes that is given to `f` for `d`, which `f` calls. */
  private mayMeetBy(f: Frame, d: ts.Node, seen: Map<Frame, Set<ts.Node>> = new Map()): boolean {
    const hit = this.meetsBy.get(f)?.get(d);
    if (hit !== undefined) return hit;
    const isFirst = !seen.size;
    const ds = seen.get(f) ?? seen.set(f, new Set()).get(f)!;
    if (ds.has(d)) return false;
    ds.add(d);
    const is = this.around(f).some((x) => {
      if (!this.names(f.fn).has(d)) return this.mayMeetBy(x.up, d, seen); // (of a function around it)
      return this.givenFor(d, f.fn, x).some((e) => {
        const { changes: own, calls, isOpen } = this.db.changedBy(e);
        const changes = isOpen ? [...own, ANY] : [...own];
        return changes.some((y) => this.meetsAt(x, f.fn, y, false) || this.mayMeet(x.up, y, false)) || [...calls].some((y) => this.mayMeetBy(x.up, y, seen));
      });
    });
    const keep = (g: Frame, y: ts.Node, was: boolean): unknown => (this.meetsBy.get(g) ?? this.meetsBy.set(g, new Map()).get(g)!).set(y, was);
    if (is) keep(f, d, true);
    else if (isFirst) for (const [g, ys] of seen) for (const y of ys) keep(g, y, false); // (all that was met on the way)
    return is;
  }
  private readonly meetsBy = new Map<Frame, Map<ts.Node, boolean>>();
  /** Of what a run of `f` does after its hash, what may meet another run, there or further up: nothing else has to go up. */
  private meeting(f: Frame, late: Parts): Parts {
    return late.flatMap((p) => {
      const out = does();
      for (const [d, uses] of p.sees) if (this.mayMeet(f, d, true)) out.sees.set(d, uses);
      for (const [d, uses] of p.changes) if (this.mayMeet(f, d, false)) out.changes.set(d, uses);
      for (const [d, uses] of p.calls) if (this.mayMeetBy(f, d)) out.calls.set(d, uses);
      return out.sees.size || out.changes.size || out.calls.size ? [out] : [];
    });
  }
  private readonly clashes: Found = [[new Map(), new Map()], [new Map(), new Map()]];
  private readonly meets: Found = [[new Map(), new Map()], [new Map(), new Map()]];
  /**
   * What `look` finds at a call of `f`, or of a function that has one, and so on, of `d` by the names that it has there (`ys`). Kept
   * by the function and the variable: many hashes come up by the same calls. `isLeft`: the function that has `y` is among those that
   * were left on the way, so what another call beside it does to `y` of this run is not what that function gives a helper: that is of
   * a call of its own, asked there.
   */
  private search(known: Found, f: Frame, d: ts.Node, isRead: boolean, look: (x: Around, f: Frame, d: ts.Node, ys: ReadonlySet<ts.Node>, isLeft: (y: ts.Node) => boolean) => ts.Node | undefined): ts.Node | undefined {
    const at = (g: Frame, isLeft: boolean): Map<ts.Node, ts.Node | null> => ((of) => of.get(g) ?? of.set(g, new Map()).get(g)!)(known[isRead ? 0 : 1][isLeft ? 1 : 0]);
    const seen = [new Map<Frame, Set<ts.Node>>(), new Map<Frame, Set<ts.Node>>()] as const;
    const next: Array<[g: Frame, e: ts.Node, isLeft: boolean]> = [];
    const go = (g: Frame, e: ts.Node, isLeft: boolean): void => {
      // (What none does to it, none does to it when it is left. What is known to have none is not gone through again.)
      if (at(g, false).get(e) === null || (isLeft && (seen[0].get(g)?.has(e) || at(g, true).get(e) === null))) return;
      const of = seen[isLeft ? 1 : 0];
      const es = of.get(g) ?? of.set(g, new Set()).get(g)!;
      if (!es.has(e)) es.add(e), next.push([g, e, isLeft]);
    };
    go(f, d, false);
    for (const [g, e, was] of next) {
      const hit = at(g, was).get(e);
      if (hit === null) continue;
      if (hit) return at(f, false).set(d, hit), hit;
      const isLeft = known === this.clashes && (was || homeOf(e) === g.fn); // (`meets` does not ask)
      for (const x of this.around(g)) {
        const given = this.givenAs(e, g.fn, x, isRead);
        // (`loans.push(loan)`: who has the list has the object, though nothing else in `g` names the variable.)
        const more = known === this.clashes && !given.has(e) ? this.alsoNamed(e) : [];
        const ys = more.length ? new Set([...given, ...more]) : given;
        const found = ys.size ? look(x, g, e, ys, (y) => isLeft && y === e) : undefined;
        if (found) return at(f, false).set(d, found), found;
        for (const y of ys) go(x.up, y, isLeft && y === e);
      }
    }
    for (const [g, e, isLeft] of next) at(g, isLeft).set(e, null);
    return undefined;
  }

  /**
   * Every call of `f` in what waits: also `list.map(f)`, which gives a list of them. (One in what is synchronous now is of the copy of `f`, or `f` is
   * synchronous too: then what is beside it there is not asked, started.ts did, but what is above.)
   */
  private readonly callsOf = kept((f: FnNode): ts.CallExpression[] =>
    this.everyCallOf(f).filter((c) => {
      const home = homeOf(c);
      return !(home && this.a.becomesSync(home) && !this.a.becomesSync(f));
    }),
  );
  /** The same, wherever it is: for what `f` is given. */
  private readonly everyCallOf = kept((f: FnNode): ts.CallExpression[] =>
    this.a.callers.records.ends(f).flatMap(({ at }) => {
      const x = outerOf(at).parent;
      return ts.isCallExpression(x) ? [x] : [];
    }),
  );
  /** Whether `f` is what the call runs, or one of those that it may run, and not something that it is given. */
  private isCalleeOf(c: ts.CallExpression, f: FnNode): boolean {
    return this.a.writtenFn(skipOuter(c.expression)) === f || this.isRunBy(c, f);
  }
  private isRunBy(c: ts.CallExpression, f: FnNode): boolean {
    return this.a.callers.records.ends(f).some(({ at }) => outerOf(at) === outerOf(c.expression));
  }
  /** `run` of `f` beside another run of it, or of a function that has a call of it. */
  private above(f: Frame, run: Run, seen: Set<Frame>): Race | undefined {
    if (seen.has(f)) return undefined;
    seen.add(f);
    const lost = this.lostAt(f.fn);
    const left = lost && this.leftIn(run, lost);
    if (left) return left;
    const late = this.meeting(f, run.late());
    if (!late.length) return undefined;
    for (const x of this.around(f)) {
      const { c, home, isCallee, again, isLate } = x;
      const own = this.givenBy({ ...run, late: () => late }, f.fn, x);
      if (!own.late().length) continue;
      const given: Run = { ...own, early: once(() => ({ ...own.early(), mid: [...own.early().mid, ...this.insteadOf(f.fn, x)] })) };
      const found = (again && this.twice(given, again, again !== c && this.waitsAt(again, home))) ?? first(x.twins, (y) => this.twice(given, y, ts.isAwaitExpression(y) || this.waits(home).some((w) => Math.min(c.end, y.end) <= w.pos && w.end <= Math.max(c.pos, y.pos))));
      if (found) return found;
      const early = once((): Early => {
        const { start, mid } = this.beforeOf(c, home);
        const args = isCallee ? [run.isBelow ? this.argsAtOnce(c, f.fn) : this.argsOf(c)] : [];
        const own = given.early();
        // (What it does at its start comes after a wait, when its call does.)
        return isLate ? { mid: [...own.mid, ...own.start, mid, ...args], start: [start] } : { mid: own.mid, start: [...own.start, start, ...args] };
      });
      // (Of a run that waited before the call: what comes before that wait, all of them do first.)
      const up = this.above(x.up, { late: given.late, early, isAtOnce: run.isAtOnce && !isLate, isBelow: run.isBelow }, seen);
      if (up) return up;
    }
    return undefined;
  }
  private isHandler(f: FnNode): boolean {
    return this.a.actionHandlers.has(f) || this.a.candidates.get(f)?.role === "handler";
  }
  /** Where `f` goes, when not all of its calls are found: `new Map([["lend", f]])`. (Convex calls a handler, each run by itself.) */
  private readonly lostAt = kept((f: FnNode): ts.Node | undefined => {
    if (this.isHandler(f)) return undefined;
    return this.a.callers.records.ends(f).find(({ at, call }) => {
      const x = outerOf(at);
      return !call && !(ts.isCallExpression(x.parent) && homeOf(x));
    })?.at;
  });
  /** What a run does late that another variable's change, or read, would show, beside what is not known. */
  private leftIn(run: Run, by: ts.Node): Race | undefined {
    const other = new Map([[ANY, undefined]]);
    return first(run.late(), (l) => {
      const race = (isRead: boolean) => (d: ts.Node): Race | undefined => ((late) => late && { late, by, isRead })(this.place(l[isRead ? "sees" : "changes"].get(d)!, isRead));
      return unseen(l.sees, other, this.mayChange, race(true)) ?? unseen(l.changes, other, this.mayChange, race(false));
    });
  }
  /** The other functions that the call may run in place of `f`: `keys.map((key) => RUNS[key](ctx))` runs one beside another. */
  private insteadOf(f: FnNode, { c, isCallee }: Around): readonly Does[] {
    if (!isCallee) return [];
    const { fs, isOpen } = this.runBy(c);
    return [...fs.filter((g) => g !== f).map((g) => this.whole(g.body!)), ...(isOpen ? [this.anyOf(c)] : [])];
  }
  private readonly runBy = kept((c: ts.CallExpression): { fs: readonly FnNode[]; isOpen: boolean } => {
    const own = this.db.runBy(c.expression);
    // (`f()`, of a parameter `f`: what the calls give for it.)
    const { fs, isOpen } = own ? { fs: own, isOpen: false } : this.givenIn(c);
    return { fs: fs.filter((g) => g.body && this.goesOn(g.body)), isOpen: isOpen || (!own && this.db.runsOf(c).open.includes(c)) };
  });
  private readonly anyOf = kept((n: ts.Node): Does => ({ sees: new Map([[ANY, { n, d: ANY }]]), changes: new Map([[ANY, { n, d: ANY }]]), calls: new Map() }));
  private readonly whole = kept((n: ts.Node): Does => {
    const out = does();
    this.put(n, out);
    return out;
  });
  /** Each call of `f`, or that `f` is given to, and what is known of it whatever `f` does. */
  private readonly around = kept((of: Frame): Around[] =>
    this.frames.callers(of).flatMap(({ c, up }) => {
      const home = up?.fn;
      if (!up || !home?.body) return [];
      // (Also of a table: `const run = RUNS[name]; await run(ctx, org)`.)
      const f = of.fn;
      const isCallee = this.isCalleeOf(c, f);
      // (Its own list is all synchronous. Not so what it started and does not wait for: `void late(plan); return await tag(plan);`.)
      if (this.a.becomesSync(home)) return [{ c, home, up, isCallee, again: undefined, twins: [], others: this.startedBefore(c, home), isLate: this.firstWait(c, home) !== undefined }];
      const beside = [...this.beside(c, home), ...this.startedBefore(c, home)];
      return [{ c, home, up, isCallee, again: isCallee ? this.inLoop(c, home) : c, twins: isCallee ? beside.filter((x) => this.mayCall(x, f)) : [], others: isCallee ? beside.filter((x) => this.calledIn(x) !== f) : beside, isLate: this.firstWait(c, home) !== undefined }];
    }),
  );
  /** The function that `x` is a call of: `moves()`, `const q = moves();`. */
  private calledIn(x: ts.Node): FnNode | undefined {
    const y = this.callIn(x);
    return y && this.a.writtenFn(skipOuter(y.expression));
  }
  private mayCall(x: ts.Node, f: FnNode): boolean {
    if (ts.isAwaitExpression(x)) return this.leaves(x).some((y) => this.mayCall(y, f));
    const y = this.callIn(x);
    return !!y && (this.calledIn(x) === f || this.isRunBy(y, f));
  }
  private callIn(x: ts.Node): ts.CallExpression | undefined {
    const only = ts.isVariableStatement(x) && x.declarationList.declarations.length === 1 ? x.declarationList.declarations[0]!.initializer : ts.isExpressionStatement(x) ? x.expression : undefined;
    const y = only ? skipOuter(only) : ts.isExpression(x) ? skipOuter(x) : x;
    return ts.isCallExpression(y) ? y : undefined;
  }
  /** Whether anything runs beside a call of `f`, or of a function that has one: where nothing does, nothing else is asked. */
  private readonly hasOthers = kept((f: Frame): boolean => {
    const seen = new Set<Frame>([f]);
    for (const g of seen) {
      if (this.alone.has(g)) continue;
      if (this.lostAt(g.fn) || this.around(g).some((x) => x.again || x.twins.length || x.others.length)) return true;
      for (const { up } of this.around(g)) seen.add(up);
    }
    for (const g of seen) this.alone.add(g);
    return false;
  });
  private readonly alone = new Set<Frame>();
  /** Two runs of what `run` is of. `isApart`: they are not started together. */
  private twice({ late: after, early: of, isAtOnce }: Run, by: ts.Node, isApart: boolean): Race | undefined {
    const late = after();
    if (!late.length) return undefined;
    const { mid, start } = of();
    const early = isApart || isAtOnce ? [...mid, ...start] : mid;
    // (What is found says more than what is not.)
    for (const isFound of [true, false])
      for (const [mine, other, isRead] of [["sees", "changes", true], ["changes", "sees", false]] as const)
        for (const l of late)
          for (const e of early) {
            const race = (d: ts.Node, o: ts.Node): Race | undefined => {
              const [at, before] = [this.place(l[mine].get(d)!, isRead), this.place(e[other].get(o)!, !isRead)];
              return at && before && { late: at, by, isRead, before };
            };
            const found = isFound ? common(l[mine], e[other], race) : unseen(l[mine], e[other], this.mayChange, race);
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
  private givenAs(d: ts.Node, f: FnNode, x: Pick<Around, "c" | "isCallee">, isRead: boolean): ReadonlySet<ts.Node> {
    const out = new Set<ts.Node>();
    const { isCallee } = x;
    const i = this.names(f).get(d);
    // (What it changes of `{ row, cache }` is the parts that it changes. Of `await load(id)`, what `load` gives, not what it reads to make that.)
    for (const e of this.givenFor(d, f, x)) for (const part of isRead || !isCallee || i === undefined ? [e] : this.db.partsOf(e, paramsOf(f)[i!]!)) for (const y of this.db.comesFrom(part)) out.add(y);
    if (!this.db.isLeftIn(d, f)) out.add(d);
    return out;
  }
  /** What the call has for the parameter that `d` is, or is taken out of. */
  private givenFor(d: ts.Node, f: FnNode, { c, isCallee }: Pick<Around, "c" | "isCallee">): readonly ts.Expression[] {
    const i = this.names(f).get(d);
    const callee = skipOuter(c.expression);
    // (`this`, of a method: `tagger` of `tagger.tag()`.)
    if (d === f && isCallee) return ts.isPropertyAccessExpression(callee) ? [callee.expression] : [];
    return i === undefined ? [] : isCallee ? this.givenAt(c, f, i) : [...(ts.isPropertyAccessExpression(callee) ? [callee.expression] : []), ...c.arguments.filter((x) => this.a.writtenFn(x) !== f)];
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
            const { changes, calls, isOpen } = this.db.changedBy(e);
            for (const y of isOpen ? [...changes, ANY] : changes) add(up.changes, y, uses);
            for (const y of calls) add(up.calls, y, uses);
          }
        }
      return up.sees.size || up.changes.size || up.calls.size ? [up] : [];
    };
    return { ...run, late: once(() => all(run.late())), early: once(() => ({ mid: all(run.early().mid), start: all(run.early().start) })) };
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
  /** `but`: a part of `n` that ran before: a variable of `home` that only that part has is nothing to the rest (`hex(await digest(shelf.at))`). */
  private put(n: ts.Node, to: Does, but?: ts.Node, home = homeOf(n)): void {
    // (A function that is declared there is asked where it is called.)
    if (ts.isFunctionDeclaration(n) || (ts.isVariableStatement(n) && n.declarationList.declarations.every((d) => d.initializer && isFnNode(skipOuter(d.initializer))))) return;
    const { sees, changes } = this.db.outline(n);
    const isOver = (d: ts.Node): boolean => !!but && !!home && this.isNamed(d) && this.db.isOf(d, home) && this.a.refsOf(d).every((r) => !isIn(r, n) || isIn(r, but));
    for (const d of changes.keys()) if (!isOver(d)) for (const y of this.namesOf(d, n, false)) add(to.changes, y, { n, d });
    for (const d of sees) if (!isOver(d)) for (const y of this.namesOf(d, n, true)) add(to.sees, y, { n, d });
    for (const d of this.db.calledIn(n)) for (const what of ["sees", "calls"] as const) add(to[what], d, { n, d });
    if (this.isOpen(n)) for (const what of ["sees", "changes"] as const) add(to[what], ANY, { n, d: ANY });
  }
  private isNamed(d: ts.Node): d is ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement {
    return (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) && ts.isIdentifier(d.name);
  }
  /** Where the first of `uses` is, of those that read it or of those that change it: undefined when none does. */
  private place(uses: Uses, isRead: boolean, seen = new Set<Uses>()): ts.Node | undefined {
    if (seen.has(uses)) return undefined;
    seen.add(uses);
    if ("d" in uses) {
      const at = this.useIn(uses.n, uses.d, isRead);
      if (at === null) return undefined;
      if (at && isIn(at, uses.n)) return at;
      // (In a function that is given: the call of it says more than what that function does, further up.)
      return this.callTo(uses.n, uses.d, isRead, !!at) ?? at ?? uses.n;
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
    // (`(st: St, was = st.n)`: it reads that as it is called. `{ n }` alone is asked of what the call has for it: `argsAtOnce`.)
    for (const p of home.parameters) for (const e of [...(p.initializer ? [p.initializer] : []), ...defaultsIn(p.name)]) if (!this.isNaming(e)) this.put(e, out.start);
    return out;
  });
  /** What the call `c` is given, which runs before it. */
  private readonly argsOf = kept((c: ts.CallExpression): Does => {
    const out = does();
    for (const x of c.arguments) this.put(x, out);
    return out;
  });
  /** The same of a call of `f`, but for what only names an object: `out`, of `hashInto(chunk, i, out)`, is read and changed in there. */
  private argsAtOnce(c: ts.CallExpression, f: FnNode): Does {
    const out = does();
    const spread = c.arguments.findIndex(ts.isSpreadElement);
    for (const [i, x] of c.arguments.entries()) {
      // (After a spread, any parameter from there on may have it. `...[{ n }, st]` is not followed: it counts as read.)
      const isAfter = spread >= 0 && spread <= i;
      const isTaken = paramsOf(f).some((p, k) => (p.dotDotDotToken ? !ts.isIdentifier(p.name) && (isAfter || k <= i) : (isAfter ? k >= spread : k === i) && this.takesOut(p.name, x)));
      if (isTaken || !this.isNaming(x)) this.put(x, out);
    }
    return out;
  }
  /**
   * Whether the pattern `p` reads, of what it is given, something that may be another later: a text (`{ n }`), a member that is replaced
   * (`{ all }`, with `st.all = [...]`), or a copy (`{ ...rest }`). `e`: what is given, where it is written in the call, `{ out, n: st.n }`: that is asked by `isNaming`.
   */
  private takesOut(p: ts.BindingName, e: ts.Expression | undefined): boolean {
    if (ts.isIdentifier(p)) return false;
    const x = e && skipOuter(e);
    const { checker } = this.a;
    const of = checker.getTypeAtLocation(x ?? p);
    return p.elements.some((y, i) => {
      if (ts.isOmittedExpression(y)) return false;
      if (y.dotDotDotToken) return true;
      if (ts.isArrayBindingPattern(p)) return !(x && ts.isArrayLiteralExpression(x)) || this.takesOut(y.name, x.elements[i]);
      const key = y.propertyName ?? (y.name as ts.Identifier);
      if (ts.isComputedPropertyName(key)) return true;
      if (x && ts.isObjectLiteralExpression(x)) {
        const m = x.properties.find((q) => q.name && ts.isPropertyName(q.name) && !ts.isComputedPropertyName(q.name) && q.name.text === key.text);
        return !!m && this.takesOut(y.name, ts.isPropertyAssignment(m) ? m.initializer : ts.isShorthandPropertyAssignment(m) ? m.name : undefined);
      }
      const t = checker.getTypeAtLocation(y);
      return (this.db.isPlainValue(y) && !t.getCallSignatures().length) || this.db.isSetSomewhere(key.text, of, t) || this.takesOut(y.name, undefined);
    });
  }
  private isNaming(e: ts.Expression): boolean {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (isFnNode(x) || x.kind === ts.SyntaxKind.ThisKeyword) return true;
    if (this.db.isPlainValue(x) && !ts.isIdentifier(x)) return ts.isLiteralExpression(x);
    if (ts.isSpreadElement(e)) return false;
    if (ts.isIdentifier(x)) return !((d) => d && this.a.reassigned(d))(this.a.declOf(x));
    if (ts.isPropertyAccessExpression(x)) return this.isNaming(x.expression) && !this.db.isSetSomewhere(x.name.text, this.a.checker.getTypeAtLocation(x.expression), this.a.checker.getTypeAtLocation(x));
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => this.isNaming(y));
    return ts.isObjectLiteralExpression(x) && x.properties.every((p) => (ts.isPropertyAssignment(p) ? !ts.isComputedPropertyName(p.name) && this.isNaming(p.initializer) : ts.isShorthandPropertyAssignment(p) ? this.isNaming(p.name) : isFnNode(p)));
  }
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
      if (ts.isCallExpression(p) && p.expression !== x) {
        const late = does();
        this.put(p, late, x);
        out.push(late);
      } else if (isLoop(p) || isSet) put(p);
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
    if (!this.isNamed(d)) return undefined;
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
  /** The first call in `n` that comes to `d`; `isGiven`: by a function that is not found by its name, as `count` that is taken out of an object. */
  private callTo(n: ts.Node, d: ts.Node, isRead: boolean, isGiven = false): ts.Node | undefined {
    const does = (b: ts.Node): boolean => (isRead ? this.db.outline(b).sees.has(d) : this.db.outline(b).changes.has(d));
    if (ts.isCallExpression(n) && !(isGiven && this.a.writtenFn(skipOuter(n.expression))) && this.db.targets(n.expression)?.some((f) => f.body && does(f.body))) return n;
    return ts.forEachChild(n, (x) => this.callTo(x, d, isRead, isGiven));
  }
  /** The bodies of the functions that `n` calls itself, but for those of a package that are done when they gave their result. */
  private readonly callsIn = kept((n: ts.Node): readonly ts.Node[] => bodiesOf(this.db.runsOf(n)));
  /** Whether `n`, or what it calls, calls what is not found. */
  private isOpen(n: ts.Node, left?: Left): boolean {
    if (left?.over.size) return left.runs.open.length > 0 || bodiesOf(left.runs).some((b) => this.isOpen(b));
    if (this.opens.has(n)) return true;
    const seen = new Set<ts.Node>([n]);
    for (const y of seen) {
      if (this.opens.has(y) || this.db.runsOf(y).open.length) return this.opens.add(n), true;
      for (const b of this.callsIn(y)) if (!this.shut.has(b)) seen.add(b);
    }
    for (const y of seen) this.shut.add(y);
    return false;
  }
  private readonly opens = new Set<ts.Node>();
  private readonly shut = new Set<ts.Node>();

  // -------------------------------------------------------------------------------------------- what runs beside it

  /** What runs beside the call `c`: the others of its list, and what comes after it until it is waited for. */
  private beside(c: ts.CallExpression, home: FnNode): ts.Node[] {
    const list: ts.Node[] = [];
    const until = Math.min(...this.waitsOf(c, list).map((w) => w.pos), home.end);
    // (`[c(), await load(id)]`: all of that comes beside `c()`, not only what it leaves.)
    const out = list.map((x) => (ts.isAwaitExpression(x) ? x.expression : x));
    let at: ts.Node = c;
    while (at !== home.body && !ts.isStatement(at)) at = at.parent;
    if (at === home.body || ts.isReturnStatement(at) || until < at.end) return out.filter((x) => this.goesOn(x));
    const after: ts.Node[] = [];
    for (let x = at; x !== home.body; x = x.parent) if (ts.isBlock(x.parent)) after.push(...x.parent.statements.filter((y) => y.pos >= at.end && y.end <= until));
    const first = after.findIndex((x) => this.goesOn(x));
    return [...out.filter((x) => this.goesOn(x)), ...(first < 0 ? [] : after.slice(first))];
  }
  /** Whether it does anything after a wait: what it does before that is done by then, in Convex too. */
  private readonly goesOn = kept((x: ts.Node): boolean => !this.db.isOverWithIt(x) && this.mayGoOn(x));
  private mayGoOn(x: ts.Node, left?: Left): boolean {
    const seen = new Set<ts.Node>([x]);
    for (const y of seen) {
      const own = y === x ? left : undefined;
      const runs = own?.runs ?? this.db.runsOf(y);
      const given = own ? this.givenTo(own.calls) : this.givenIn(y);
      // (What is not found may wait.)
      if (waitsIn(y, own?.over) || runs.open.length || runs.waits || given.isOpen) return true;
      for (const b of [...bodiesOf(runs), ...given.fs.flatMap((f) => f.body ?? [])]) if (!this.atOnce.has(b)) seen.add(b);
    }
    for (const y of seen) if (y !== x || !left) this.atOnce.add(y);
    return false;
  }
  /** Bodies that wait for nothing, nor do the functions that they call. */
  private readonly atOnce = new Set<ts.Node>();
  /** The calls of `home` that give a Promise, come before `at`, and are not waited for until then; and each `await` before it that leaves something running. */
  private startedBefore(at: ts.Node, home: FnNode): ts.Expression[] {
    return this.started(home).filter(({ n, waits }) => n.end <= at.pos && waits.every((w) => w.end > at.pos) && (ts.isAwaitExpression(n) || this.mayGoOn(n, this.leftOf(n)))).map(({ n }) => n);
  }
  private readonly started = kept((home: FnNode): ReadonlyArray<{ n: ts.Expression; waits: ts.Node[] }> => {
    const out: Array<{ n: ts.Expression; waits: ts.Node[] }> = [];
    forEachDirect(home, (n) => {
      if (this.isAlone(n) && this.starts(n)) out.push({ n, waits: this.waitsOf(n) });
      else if (ts.isAwaitExpression(n) && this.leaves(n).length) out.push({ n, waits: [] });
    });
    return out;
  });
  /** A call that is not waited for where it is. (Of one in a `Promise.all`, or with a `then`, the one around it is asked.) */
  private isAlone(n: ts.Node): n is ts.Expression {
    const isRead = ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isBindingElement(n);
    if (!(ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n) || (isRead && this.db.isAccessor(n)))) return false;
    const p = outerOf(n).parent;
    return !(ts.isAwaitExpression(p) || ts.isReturnStatement(p) || (ts.isCallExpression(p) && !!this.a.promiseStatic(p)) || (ts.isPropertyAccessExpression(p) && ts.isCallExpression(p.parent)));
  }
  /** Whether something may go on after `n` is done: it gives a Promise, what it runs is not found, or that starts such a call. */
  private starts(n: ts.Expression): boolean {
    const seen = new Set<ts.Node>([n]);
    const look = (x: ts.Expression): boolean => {
      const isCall = ts.isCallExpression(x) || ts.isNewExpression(x) || ts.isTaggedTemplateExpression(x);
      const isLate = isCall ? this.db.isLate(x) : undefined;
      if (isLate !== undefined) return isLate;
      // (`const own = stamped(ctx)`, that only makes functions: these are asked where they are called.)
      if (isCall && this.db.isOverWithIt(x, x === n ? this.leftOf(x).over : undefined)) return false;
      const { runs } = x === n ? this.leftOf(x) : { runs: this.db.runsOf(x) };
      if (runs.open.length || (isCall && this.db.isThenable(x))) return true;
      // (`ids.forEach(mark)`: what each gives is dropped.)
      if (ts.isCallExpression(x) && this.a.functionOf(skipOuter(x.expression)) === undefined && x.arguments.some((y) => !isFnNode(skipOuter(y)) && this.db.runBy(y)?.some(isAsync))) return true;
      for (const b of bodiesOf(runs)) seen.add(b);
      if (ts.isCallExpression(x) || ts.isNewExpression(x)) for (const y of x.arguments ?? []) for (const f of this.db.functionsOf(y) ?? []) if (f.body) seen.add(f.body);
      for (const f of this.db.trapsOf(x)) if (f.body) seen.add(f.body);
      return false;
    };
    for (const b of seen) {
      // (`(row) => mark(row)`: what it gives back is not waited for either.)
      const visit = (x: ts.Node): boolean => (!isFnNode(x) && !ts.isClassLike(x) && (((this.isAlone(x) || (ts.isCallExpression(x) && ts.isReturnStatement(outerOf(x).parent))) && look(x)) || ts.forEachChild(x, visit))) || false;
      if (b === n ? look(n) : visit(b)) return true;
      // (`${desk}`, whose `toString` starts one; `signal.onabort = () => { ... }`)
      for (const c of this.db.looseIn(b, b === n ? this.leftOf(n).over : undefined)) {
        if (isFnNode(c.parent) && isAsync(c.parent)) return true;
        seen.add(c);
      }
    }
    return false;
  }
  /** What the call `n` may still do once it was made (touches.ts). */
  private leftOf(n: ts.Expression): Left {
    return this.db.leftOf(n, this.isOver);
  }
  /**
   * Whether nothing that `at` waits for goes on after it. It is known where all that runs there is found, and each call there that
   * may go on is waited for too: `await`, what an `async` function returns, the list of a `Promise.all`. Else it may.
   */
  private readonly isOver = (at: ts.AwaitExpression): boolean => ((x) => !x.calls.length && !x.isUnsure)(this.after(at));
  private leaves(at: ts.AwaitExpression): readonly ts.Expression[] {
    return this.after(at).calls;
  }
  /**
   * The calls that go on after `at`: one that nobody waits for, `void mark(shelf)`, in what it runs. `isUnsure`: there may be more, as it
   * waits for what is not found, or for a package that has a function to call.
   */
  private after(at: ts.AwaitExpression): { calls: readonly ts.Expression[]; isUnsure: boolean } {
    const known = this.afters.get(at);
    if (known) return known;
    const calls = new Set<ts.Expression>();
    const seen = new Set<ts.Node>();
    let isUnsure = false;
    let isWhole = true;
    // (Each body once, by the first that runs it: all that a call runs comes after the function that it names.)
    const go = (n: ts.Node, isAwaited: boolean): void => {
      if (seen.has(n)) return;
      seen.add(n);
      const own = this.leftBehind(n, isAwaited);
      if (!own) return void (isUnsure = true, isWhole = false);
      own.calls.forEach((x) => calls.add(x));
      isUnsure ||= own.isUnsure;
      own.runs.forEach(([b, is]) => go(b, is));
    };
    go(at, true);
    const out = { calls: [...calls], isUnsure };
    // (Asked for on the way to one of those: it is not known yet.)
    if (isWhole) this.afters.set(at, out);
    return out;
  }
  private readonly afters = new Map<ts.AwaitExpression, { calls: readonly ts.Expression[]; isUnsure: boolean }>();
  /** The same of `n`, an `await` or a body, without the bodies that it runs: these are `runs`, in order, and whether what each gives is waited for. Undefined: it is being asked. */
  private leftBehind(n: ts.Node, isGiven: boolean): LeftIn | undefined {
    const known = this.behind[isGiven ? 1 : 0];
    if (known.has(n)) return known.get(n);
    known.set(n, undefined);
    const out = new Set<ts.Expression>();
    const next: Array<[ts.Node, boolean]> = [];
    let isUnsure = false;
    // `isAwaited`: what `x` gives is waited for.
    const ends = (x: ts.Node, isAwaited: boolean): void => {
      if (ts.isTypeNode(x) || ts.isClassLike(x) || isFnNode(x)) return;
      if (ts.isAwaitExpression(x)) return ends(x.expression, true);
      if (ts.isReturnStatement(x)) return x.expression && ends(x.expression, isAwaited);
      if (ts.isExpression(x) && !ts.isCallExpression(x)) {
        const y = skipOuter(x);
        if (y !== x) return ends(y, isAwaited);
        if (ts.isConditionalExpression(x)) return ends(x.condition, false), ends(x.whenTrue, isAwaited), ends(x.whenFalse, isAwaited);
        if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return ends(x.left, isAwaited), ends(x.right, isAwaited);
      }
      if (ts.isCallExpression(x) && isAwaited) return endsCall(x);
      if (this.isAlone(x) && !this.db.isOfLanguage(x) && this.starts(x)) return ts.isCallExpression(x) && this.isEnded(x) ? endsCall(x) : void out.add(x);
      // (What a statement has is not what the function gives.)
      ts.forEachChild(x, (y) => ends(y, isAwaited && ts.isStatement(x)));
    };
    const body = (f: FnNode, isAwaited: boolean): void => {
      if (f.body) next.push([f.body, isAwaited]);
    };
    const endsCall = (x: ts.CallExpression): void => {
      const callee = skipOuter(x.expression);
      const on = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
      const how = this.a.promiseStatic(x);
      const given = (e: ts.Expression, isAwaited: boolean): void => {
        const y = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
        if (isFnNode(y)) return body(y, isAwaited);
        ends(y, isAwaited);
        for (const f of this.db.functionsOf(y) ?? []) body(f, isAwaited);
      };
      if (how) {
        const list = x.arguments[0] && skipOuter(x.arguments[0]);
        if (how === "race" || how === "any") return void out.add(x); // (it leaves the others)
        if (!list) return;
        if (how === "resolve") return given(x.arguments[0]!, true);
        if (how !== "all" && how !== "allSettled") return void (isUnsure = true);
        if (ts.isArrayLiteralExpression(list)) return list.elements.forEach((e) => given(e, !ts.isSpreadElement(e)));
        // (`ids.map((id) => load(id))`: each of them.)
        const each = ts.isCallExpression(list) && ts.isPropertyAccessExpression(skipOuter(list.expression)) && (skipOuter(list.expression) as ts.PropertyAccessExpression).name.text === "map" ? list : undefined;
        const f = each?.arguments[0] && this.db.runBy(each.arguments[0]);
        if (!each || !f || this.db.isLate(each) !== undefined) return void (isUnsure = true);
        for (const g of f) body(g, true);
        return ends((skipOuter(each.expression) as ts.PropertyAccessExpression).expression, false);
      }
      if (on && isSettle(x)) return ends(on, true), x.arguments.forEach((e) => given(e, true));
      // (Convex runs it elsewhere: only what makes its arguments may go on here.)
      if (this.actionCalls.is(x)) return x.arguments.forEach((e) => ends(e, false));
      const runs = this.db.runsOf(x);
      if (runs.open.length || this.db.goesOnAfter(x)) {
        isUnsure = true;
        // (Of what it is given, only what that leaves itself.)
        return x.arguments.forEach((e) => given(e, true));
      }
      // (`await read(id)`, of a parameter: what each call around it gives.)
      const from = this.db.paramCalled(callee);
      const by = from && this.givenTo(new Set([from]));
      isUnsure ||= !!by?.isOpen;
      for (const f of by?.fs ?? []) body(f, true);
      const own = this.db.runBy(callee)?.filter((f) => f.body);
      if (on) ends(on, false);
      for (const f of own ?? []) body(f, true);
      // (`again(() => load(id))`, of the app: what it is given is asked where `again` calls it, which waits for it or not.)
      for (const e of x.arguments) own?.length ? ends(e, false) : given(e, false);
      for (const b of runs.bodies) {
        if (own?.length && runs.handed.bodies.has(b)) continue;
        if (isFnNode(b.parent)) body(b.parent, false);
        else next.push([b, false]);
      }
    };
    if (n.parent && isFnNode(n.parent) && n.parent.body === n) n.parent.parameters.forEach((y) => ends(y, false));
    ends(n, isGiven);
    const own: LeftIn = { calls: [...out], isUnsure, runs: next };
    known.set(n, own);
    return own;
  }
  private readonly behind: readonly [Map<ts.Node, LeftIn | undefined>, Map<ts.Node, LeftIn | undefined>] = [new Map(), new Map()];
  /** `const p = mark(shelf); …; await p;`: whether an `await` that comes later in the same block, whatever happens between, ends the call `x`. */
  private isEnded(x: ts.CallExpression): boolean {
    let at: ts.Node = x;
    while (!ts.isStatement(at)) {
      if (isFnNode(at)) return false;
      at = at.parent;
    }
    const block = at.parent;
    if (!ts.isBlock(block)) return false;
    const from = block.statements.indexOf(at as ts.Statement);
    const leaves = (y: ts.Node): boolean => !isFnNode(y) && (ts.isReturnStatement(y) || ts.isThrowStatement(y) || ts.isBreakOrContinueStatement(y) || !!ts.forEachChild(y, (z) => leaves(z) || undefined));
    return this.waitsOf(x).some((w) => {
      const isRace = (y: ts.Node): boolean => (ts.isCallExpression(y) && ["race", "any"].includes(this.a.promiseStatic(y) ?? "")) || !!ts.forEachChild(y, (z) => isRace(z) || undefined);
      let on: ts.Node = w;
      for (; on.parent !== block; on = on.parent) {
        const up = on.parent;
        if (!up || ts.isSourceFile(up) || isFnNode(up) || (ts.isStatement(up) && !ts.isExpressionStatement(up) && !ts.isVariableStatement(up) && !ts.isReturnStatement(up))) return false;
        if ((ts.isConditionalExpression(up) && up.condition !== on) || (ts.isBinaryExpression(up) && LOGICAL.has(up.operatorToken.kind) && up.right === on)) return false;
      }
      const to = block.statements.indexOf(on as ts.Statement);
      return to > from && !isRace(w.expression) && !block.statements.slice(from + 1, to).some(leaves);
    });
  }
  /** What the functions around `n` are given for those that it calls, by each call of them: `() => lent`, of `count()`. */
  private readonly givenIn = kept((n: ts.Node): Done & { fs: readonly FnNode[]; isOpen: boolean } => this.givenTo(this.db.calledIn(n)));
  private givenTo(calls: ReadonlySet<ts.Node>): Done & { fs: readonly FnNode[]; isOpen: boolean } {
    const out = { sees: new Set<ts.Node>(), changes: new Set<ts.Node>(), fs: new Set<FnNode>(), isOpen: false };
    const seen = new Set(calls);
    for (const d of seen) {
      const all = this.givenAll(d);
      const f = homeOf(d);
      if (!all.length || !f || this.lostAt(f)) out.isOpen = true;
      for (const { by } of all) {
        for (const what of ["sees", "changes"] as const) for (const y of by[what]) out[what].add(y);
        for (const y of by.fs) out.fs.add(y);
        for (const y of by.calls) seen.add(y);
        out.isOpen ||= by.isOpen;
      }
    }
    return { ...out, fs: [...out.fs] };
  }
  /** What `n` reads and changes, also in those. Of an `await`, only what it leaves running; but all of one that is a function's body. */
  private readonly doneBy = kept((n: ts.Node): Done => (ts.isAwaitExpression(n) && !isFnNode(n.parent) ? this.doneAfter(n) : this.doneWith(n)));
  /** The same of a call that was started before: not what its arguments waited for. */
  private readonly leftBy = kept((n: ts.Expression): Done => (ts.isAwaitExpression(n) ? this.doneBy(n) : this.doneWith(n, this.leftOf(n))));
  /** What the calls that `at` leaves running do, by the names that `at` has for it: of `await start(shelf)`, what `void mark(x)` in `start` does to `x`. */
  private doneAfter(at: ts.AwaitExpression): Done {
    const all = this.doneWith(at.expression);
    const out = { sees: new Set<ts.Node>(), changes: new Set<ts.Node>() };
    for (const y of this.leaves(at)) {
      const own = this.leftBy(y);
      for (const what of ["sees", "changes"] as const) {
        const names = this.namesAt(own[what], y, at, what === "sees");
        // (`this.box`, of a method: what the object has by other names is not told apart.)
        for (const d of [...names].some(isFnNode) ? [...names, ...all[what]] : names) if (d === ANY || all[what].has(d)) out[what].add(d);
      }
    }
    return out;
  }
  /** What `ds`, of `n`, are called by who called the function that `n` is in, and so on up to `at`. */
  private namesAt(ds: ReadonlySet<ts.Node>, n: ts.Node, at: ts.Node, isRead: boolean): ReadonlySet<ts.Node> {
    const out = new Set(ds);
    const homes = new Map<FnNode, Set<ts.Node>>();
    const next: Array<[f: FnNode, d: ts.Node]> = [];
    const go = (f: FnNode | undefined, d: ts.Node): void => {
      out.add(d);
      if (!f || f === homeOf(at)) return;
      const of = homes.get(f) ?? homes.set(f, new Set()).get(f)!;
      if (!of.has(d)) of.add(d), next.push([f, d]);
    };
    for (const d of ds) go(homeOf(n), d);
    for (const [f, d] of next) for (const c of this.callsOf(f)) for (const y of this.givenAs(d, f, { c, isCallee: this.isCalleeOf(c, f) }, isRead)) go(homeOf(c), y);
    return out;
  }
  /** Whether not all that `n` runs is found. */
  private isUnseenIn(n: ts.Expression): boolean {
    return ts.isAwaitExpression(n) ? this.leaves(n).some((x) => this.isUnseenIn(x)) : this.isOpen(n, this.leftOf(n)) || this.leftOf(n).runs.waits;
  }
  /** `race` with what an `await` left running in place of that. */
  private named(race: Race | undefined): Race | undefined {
    if (!race || !ts.isExpression(race.by) || !ts.isAwaitExpression(race.by)) return race;
    const leaves = this.leaves(race.by).filter((x) => ((y) => y.sees.size || y.changes.size)(this.leftBy(x)));
    return { ...race, by: leaves.length === 1 ? leaves[0]! : race.by.expression, leftBy: race.by.expression };
  }
  private doneWith(n: ts.Node, left?: Left): Done {
    const { sees, changes } = left?.outline ?? this.db.outline(n);
    const given = left ? this.givenTo(left.calls) : this.givenIn(n);
    const lost = given.isOpen || this.isOpen(n, left) ? [ANY] : [];
    const all = (ds: Iterable<ts.Node>, isRead: boolean): ts.Node[] => [...ds].flatMap((d) => [...this.namesOf(d, n, isRead)]);
    return { sees: new Set([...all(sees, true), ...given.sees, ...lost]), changes: new Set([...all(changes.keys(), false), ...given.changes, ...lost]) };
  }
  /** `d`, that `n` reads or changes; of a parameter of a function that made what `n` calls, also what is given for it: `shelf`, of `const write = lineOf(shelf)`. */
  private namesOf(d: ts.Node, n: ts.Node, isRead: boolean): Iterable<ts.Node> {
    let of = d;
    while (ts.isBindingElement(of)) of = of.parent.parent;
    const f = ts.isParameter(of) ? of.parent : undefined;
    return !f || !isFnNode(f) || isIn(n, f) ? [d] : (isRead ? this.seenAs : this.changedAs)(d, f);
  }
  private readonly seenAs = kept((d: ts.Node, f: FnNode): ReadonlySet<ts.Node> => this.madeWith(d, f, true));
  private readonly changedAs = kept((d: ts.Node, f: FnNode): ReadonlySet<ts.Node> => this.madeWith(d, f, false));
  private madeWith(d: ts.Node, f: FnNode, isRead: boolean): ReadonlySet<ts.Node> {
    const out = new Set<ts.Node>([d]);
    const next: Array<[FnNode, ts.Node]> = [[f, d]];
    for (const [g, e] of next)
      for (const c of this.callsOf(g))
        for (const y of this.givenAs(e, g, { c, isCallee: this.isCalleeOf(c, g) }, isRead)) {
          if (out.has(y)) continue;
          out.add(y);
          const home = homeOf(c);
          if (home && this.names(home).has(y)) next.push([home, y]);
        }
    return out;
  }
  /** Whether one that reads or changes `of` (`what`) does so with `d`. */
  private hasOf(of: Done, what: "sees" | "changes", d: ts.Node): boolean {
    return of[what].has(d) || (d === ANY ? of[what].size > 0 : of[what].has(ANY) && this.db.mayChange(d));
  }
  /**
   * Whether `n` comes to `d`, a variable of a function `f` that it is outside of, by another way than what `f` gives to a helper. In
   * `both(one, two)` of `f`, `both` calls the two of that run of `f`: another call of `both` has others.
   */
  private comesTo(n: ts.Node, d: ts.Node): boolean {
    const f = homeOf(d);
    if (!f || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) return true;
    const of = this.without.get(f) ?? this.without.set(f, new Map()).get(f)!;
    if (!of.has(n)) of.set(n, this.runsWithout(n, f));
    const seen = of.get(n);
    return !seen || this.isKept(d) || this.a.refsOf(d).some((r) => seen.some((x) => isIn(r, x)));
  }
  /**
   * Whether the object that `d` holds may be had by another name: it is used as a value (`loans.push(loan)`, `kept.s = loan`), and
   * not only for a member (`loan.at`) that is none.
   */
  private readonly isKept = kept((d: ts.Node): boolean => {
    if (!(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || this.db.isPlainValue(d)) return false;
    // (`const loan = loans.at(-1)`: it has another name to begin with.)
    const init = ts.isVariableDeclaration(d) && d.initializer ? skipOuter(d.initializer) : undefined;
    if (!init || !isMadeHere(init)) return true;
    return this.a.refsOf(d).some((r) => {
      if (r === d.name) return false;
      let x = outerOf(r) as ts.Expression;
      // (`loans.at(0)!`, `loans.get(id)!.of`: what it gives is, or is in, the object.)
      while ((ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent) || ts.isCallExpression(x.parent)) && x.parent.expression === x) x = outerOf(x.parent) as ts.Expression;
      return writeOf(x) === undefined && !ts.isExpressionStatement(x.parent) && !this.db.isPlainValue(x);
    });
  });
  /**
   * What the object that `d`, a variable, holds, or one that is in it, goes by where it has another name: `d`, that is put in a list;
   * `row`, of `desk.rows.forEach((row) => kept.push(row))`; and the function whose `this` it is, `constructor() { all.push(this); }`.
   */
  private readonly alsoNamed = kept((d: ts.Node): readonly ts.Node[] => {
    if (!(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || this.db.isPlainValue(d)) return [];
    const out = new Set<ts.Node>(this.isKept(d) ? [d] : []);
    const isThisKept = (n: ts.Node): boolean => (n.kind === ts.SyntaxKind.ThisKeyword && !(ts.isPropertyAccessExpression(n.parent) || ts.isElementAccessExpression(n.parent))) || (!ts.isClassLike(n) && !!ts.forEachChild(n, isThisKept));
    const run = (x: ts.Expression): void => this.db.runsOf(x).bodies.forEach((b) => void (ts.isFunctionLike(b.parent) && isThisKept(b) && out.add(b.parent)));
    if (ts.isVariableDeclaration(d) && d.initializer && ts.isNewExpression(skipOuter(d.initializer))) run(skipOuter(d.initializer));
    for (const r of this.a.refsOf(d)) {
      if (r === d.name) continue;
      for (let x = outerOf(r) as ts.Expression, p = x.parent; ; x = outerOf(p) as ts.Expression, p = x.parent) {
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) continue;
        if (!ts.isCallExpression(p)) break;
        if (p.expression === x) run(p);
        for (const e of p.arguments) for (const f of e === x ? [] : (this.db.functionsOf(e) ?? [])) for (const y of this.names(f).keys()) if (this.isKept(y)) out.add(y);
      }
    }
    return [...out];
  });
  private readonly without = new Map<FnNode, Map<ts.Node, readonly ts.Node[] | undefined>>();
  /** What `n` runs that is in `f`, or has it in it, but for what `f` gives. Undefined: not all of it is found. */
  private runsWithout(n: ts.Node, f: FnNode): readonly ts.Node[] | undefined {
    const seen = new Set<ts.Node>([n]);
    const params = new Set<ts.Node>();
    for (const x of seen) {
      const { bodies, handed } = this.db.runsOf(x);
      for (const b of bodies) if (!handed.bodies.has(b)) seen.add(b);
      const next = new Set([...handed.params, ...this.db.calledIn(x)]);
      for (const p of next) {
        if (params.has(p)) continue;
        params.add(p);
        const all = this.givenAll(p);
        if (!all.length) return undefined;
        for (const { e, by } of all) {
          if (isIn(e, f)) continue;
          if (by.isOpen) return undefined;
          for (const g of by.fs) if (g.body) seen.add(g.body);
          for (const q of by.calls) next.add(q);
        }
      }
    }
    return [...seen].filter((x) => isIn(x, f) || isIn(f, x));
  }
  /** What each call gives for the parameter `p` of its function, and what that does. */
  private readonly givenAll = kept((p: ts.Node): ReadonlyArray<{ e: ts.Expression; by: ReturnType<Database["changedBy"]> }> => {
    const f = homeOf(p);
    // (Of `(f) => f()`, given to `map`, what the list has.)
    return f ? this.everyCallOf(f).flatMap((c) => this.givenFor(p, f, { c, isCallee: this.isCalleeOf(c, f) }).map((e) => ({ e, by: this.db.changedBy(e) }))) : [];
  });
  private unseenAt(d: ts.Node, by: ts.Node): { isUnseen?: true } {
    return d === ANY || this.doneBy(by).sees.has(ANY) || (ts.isExpression(by) && ts.isAwaitExpression(by) ? this.isUnseenIn(by) : this.db.runsOf(by).waits) ? { isUnseen: true } : {};
  }
  private readonly mayChange = (d: ts.Node): boolean => this.db.mayChange(d);
  /** What of `others` runs beside `run`, in the function that it is of. */
  private held(run: Run, others: readonly ts.Expression[]): Race | undefined {
    if (!others.length) return undefined;
    const late = run.late();
    for (const isFound of [true, false])
      for (const x of others) {
        const { sees, changes } = this.leftBy(x);
        // (`OPS.get("a")!(shelf)` is taken to change what it is given.)
        const isUnseen = this.isUnseenIn(x) ? { isUnseen: true as const } : {};
        const both = (mine: Names, other: Names, race: (d: ts.Node, e: ts.Node) => Race | undefined): Race | undefined => (isFound ? common(mine, other, race) : unseen(mine, other, this.mayChange, race));
        for (const l of late) {
          const found =
            both(l.sees, changes, (d) => ((at) => at && { late: at, by: x, isRead: true, ...isUnseen })(this.place(l.sees.get(d)!, true))) ??
            both(l.changes, sees, (d, e) => (this.useIn(x, e, true) !== null ? ((at) => at && { late: at, by: x, isRead: false, ...isUnseen })(this.place(l.changes.get(d)!, false)) : undefined));
          if (found) return found;
        }
      }
    return undefined;
  }
}
