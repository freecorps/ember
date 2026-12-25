// Which functions of the app may run another (`ember migrate convex`, #238): each place where one is called, or handed over, and on
// from the functions that those are written in. One-load.ts asks it for each run that may be the owner of a cache, of every place
// where that cache is asked, so the answer is kept for each function, not for each who asks: a set of all that may run it.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode } from "./analyze.ts";
import { THERE } from "./handed-out.ts";
import { fnOf } from "./held.ts";
import type { End } from "./records.ts";

/** A function, or a package: that one runs what it was given wherever the app goes to it. */
type Runner = FnNode | string;
/** What may run a function, by number; `all`: anyone may. */
interface Above {
  bits: Uint32Array;
  all: boolean;
}
/** A place where what `to` is the number of is run. */
interface Place {
  at: ts.Node;
  to: number;
}

export class RunBy {
  private readonly a: Analysis;
  /** Of one run, not of two that may ask one cache of the module: what a customization gives a builder is before it, and another handler is another run. */
  private readonly isOneRun: boolean;
  private readonly ids = new Map<Runner, number>();
  private readonly above = new Map<number, Above>();
  /** The places in each function (`undefined`: in none), of what has been asked for. */
  private readonly places = new Map<FnNode | undefined, Place[]>();
  constructor(a: Analysis, isOneRun: boolean) {
    this.a = a;
    this.isOneRun = isOneRun;
  }

  idOf(x: Runner): number {
    let id = this.ids.get(x);
    if (id === undefined) this.ids.set(x, (id = this.ids.size));
    return id;
  }
  private readonly ended = new Map<FnNode, readonly End[]>();
  /** Where `f` ends (records.ts), each place once, however many ways lead there: `is(id)`, of helpers that hand `is` to each other. */
  endsOf(f: FnNode): readonly End[] {
    let hit = this.ended.get(f);
    if (hit) return hit;
    const seen = new Map<ts.Node, Set<boolean>>();
    hit = this.a.callers.records.ends(f).filter(({ at, call }) => {
      const of = seen.get(at) ?? new Set();
      seen.set(at, of);
      return !of.has(call) && !!of.add(call);
    });
    this.ended.set(f, hit);
    return hit;
  }
  /** All that may run `f`, with itself. */
  of(f: FnNode): Above {
    return this.above.get(this.idOf(f)) ?? this.found(f);
  }
  /** Where the code of `f`, without the functions that are written in it, runs one; complete for all that `of` was asked for. */
  placesIn(f: FnNode | undefined): readonly Place[] {
    return this.places.get(f) ?? [];
  }

  /** Who runs `x`, at which places; undefined: anyone may. */
  private next(x: Runner): Runner[] | undefined {
    const to = this.idOf(x);
    const out = new Set<Runner>();
    const add = (at: ts.Node): void => {
      const f = fnOf(at);
      const all = this.places.get(f);
      if (all) all.push({ at, to });
      else this.places.set(f, [{ at, to }]);
      if (f) out.add(f);
    };
    if (typeof x === "string") {
      for (const n of this.a.handedOut.uses(x)) add(n);
      return [...out];
    }
    const { callers, handedOut } = this.a;
    for (const { at, call } of this.endsOf(x)) {
      if (call) add(at);
      else if (callers.registers(at, x)) {
        // (A run of its own, which is given no function and no cache. An `input` runs before one.)
        if (!this.isOneRun || !(callers.isInput(x) || this.a.candidates.get(x)?.role === "handler")) return undefined;
      } else if (callers.startsAction(at, x)) {
        // (Of nobody else's, as the handler of a query or a mutation, which has no place at all.)
      } else {
        const by = handedOut.to(at);
        if (!by || !fnOf(by.call)) return undefined;
        // (A closure of this run where it comes to the place; of another one, where a package that has it from there is gone to.)
        add(by.call);
        if (by.name !== THERE) out.add(by.name);
      }
    }
    return [...out];
  }
  /** Tarjan's: those that run each other have one answer, which is there once all that they lead to have theirs. */
  private found(first: FnNode): Above {
    interface Step {
      x: Runner;
      id: number;
      next: Runner[];
      i: number;
      low: number;
      all: boolean;
    }
    const order = new Map<number, number>();
    const open: Step[] = [];
    const steps: Step[] = [];
    const start = (x: Runner): void => {
      const id = this.idOf(x);
      const next = this.next(x);
      const step: Step = { x, id, next: next ?? [], i: 0, low: order.size, all: !next };
      order.set(id, order.size);
      open.push(step);
      steps.push(step);
    };
    start(first);
    while (steps.length) {
      const s = steps.at(-1)!;
      const y = s.next[s.i++];
      if (y !== undefined) {
        const id = this.idOf(y);
        if (this.above.has(id)) continue;
        const at = order.get(id);
        if (at === undefined) start(y);
        else s.low = Math.min(s.low, at);
        continue;
      }
      steps.pop();
      const up = steps.at(-1);
      if (up) up.low = Math.min(up.low, s.low);
      if (s.low !== order.get(s.id)) continue;
      const round = open.splice(open.indexOf(s));
      const out: Above = { bits: new Uint32Array((this.ids.size >>> 5) + 1), all: round.some((r) => r.all) };
      const done = new Set<Above>();
      for (const r of round) out.bits[r.id >>> 5]! |= 1 << (r.id & 31);
      for (const r of round)
        for (const z of r.next) {
          const of = this.above.get(this.idOf(z));
          if (!of || done.has(of)) continue;
          done.add(of);
          out.all ||= of.all;
          for (let i = 0; i < of.bits.length; i++) out.bits[i]! |= of.bits[i]!;
        }
      for (const r of round) this.above.set(r.id, out);
    }
    return this.above.get(this.idOf(first))!;
  }
}
export const has = ({ bits }: Above, id: number): boolean => ((bits[id >>> 5] ?? 0) & (1 << (id & 31))) !== 0;
/** The function that `n` is, or is the body of. */
export const fnAt = (n: ts.Node): FnNode | undefined => (isFnNode(n) ? n : isFnNode(n.parent) && n.parent.body === n ? n.parent : undefined);
