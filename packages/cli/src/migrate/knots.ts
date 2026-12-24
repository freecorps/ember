// Sets that are made of each other (`ember migrate convex`, touches.ts): what `a` holds is what `b` holds and more, and `b` holds `a`.
// Each is asked for by a function that adds to it what it finds, and asks for others on its way. Those that go round in a circle are
// found together: all of them are asked again until none has more, and then all are kept. So however many ways lead to one, it is
// asked as often as the circle needs, which is once where there is none.

interface Entry<T> {
  all: Set<T>;
  /** Where it is among those that are not done; -1: not asked for in this round. */
  at: number;
  keep: () => void;
}

export class Knots<T> {
  private readonly open = new WeakMap<object, Map<object, Entry<T>>>();
  /** Those asked for and not done: each may still get more by one before it. */
  private readonly stack: Entry<T>[] = [];
  /** The first of the stack that what is being asked has come to. */
  private low = Infinity;

  /** The set that `known` has for `k`, or what `find` adds to a new one. In a circle, what was found so far: whoever asked is asked again. */
  ask<K extends object>(known: Map<K, ReadonlySet<T>>, k: K, find: (all: Set<T>) => void): ReadonlySet<T> {
    const done = known.get(k);
    if (done) return done;
    let of = this.open.get(known);
    if (!of) this.open.set(known, (of = new Map()));
    let x = of.get(k);
    if (x && x.at >= 0) {
      this.low = Math.min(this.low, x.at);
      return x.all;
    }
    if (!x) of.set(k, (x = { all: new Set(), at: -1, keep: () => void (known.set(k, x!.all), of.delete(k)) }));
    const outer = this.low;
    for (let before = -1; ; ) {
      const at = (x.at = this.stack.push(x) - 1);
      this.low = Infinity;
      find(x.all);
      if (this.low < at) {
        this.low = Math.min(outer, this.low);
        return x.all;
      }
      const isTied = this.low === at;
      const all = this.stack.splice(at);
      const size = all.reduce((n, y) => n + y.all.size + 1, 0);
      if (!isTied || size === before) {
        for (const y of all) y.keep();
        this.low = outer;
        return x.all;
      }
      before = size;
      for (const y of all) y.at = -1;
    }
  }
  /** Whether `f` came to a set that is not done, so that what it made of it may lack something. */
  isCut(f: () => void): boolean {
    const outer = this.low;
    this.low = Infinity;
    f();
    const is = this.low < Infinity;
    this.low = Math.min(outer, this.low);
    return is;
  }
}
