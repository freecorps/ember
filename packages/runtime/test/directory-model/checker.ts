// The explicit-state model checker of the bucketed shard catalog (#218, docs/design/catalog.md §12.1). Pure Node, no
// dependency: breadth-first search over canonical states with a 64-bit hashed visited set, parent records for
// counterexample traces, sleep-set partial-order reduction for the safety pass, and a liveness pass (the progress
// subgraph has no cycle outside goal states, and every state without an enabled progress step is a goal state).
// Every run returns its statistics (state vector, product, reachable states, transitions, transitions per second,
// depth, peak memory, collision probability) and fails when its state budget is exceeded: it never cuts silently.

/** One step from a state (catalog §12.1 "Steps"). */
export interface Step<S> {
  /** Names this step in every state where it is enabled (sleep sets compare labels): actor, action, message. */
  label: string;
  /** The DO, the registry or the CLI taking the step; steps of different actors may be independent. */
  actor: string;
  /** Channels the step sends to or receives from (`*`: all, e.g. a deploy restarting everything). */
  chans: readonly string[];
  /** F12: a fault (crash, failed RPC, version change...) or progress (everything else, retries included). */
  kind: "progress" | "fault";
  next: S;
}

export interface Model<S> {
  name: string;
  /** Every initial state (a job's nondeterministic initial choices). */
  initial(): S[];
  /** The enabled steps, in a deterministic order (a trace replays them by index). */
  steps(s: S): Step<S>[];
  /**
   * The canonical form of `s` (sets sorted, symmetric actors ordered): its key (JSON; `parse` reads it back) and the
   * renaming of `s`'s step labels into the canonical state's (the sleep sets travel with the state).
   */
  canonical(s: S): { key: string; rename: (label: string) => string };
  parse(key: string): S;
  /** A violated safety property, or null. */
  invariant(s: S): string | null;
  goal(s: S): boolean;
  /** The state vector: each component with its domain size (their product bounds the reachable states). */
  vector: ReadonlyArray<readonly [string, number]>;
}

export interface CheckOptions {
  /** Hard cap on reachable states (catalog §12.1: ≤ 2.5·10⁶ at S bounds, ≤ 10⁸ at F). */
  budget: number;
  /** Sleep-set partial-order reduction (safety only; never used by the liveness pass). Default true. */
  por?: boolean;
  /** Run the liveness pass (keeps every state's key for it). Default true. */
  liveness?: boolean;
  /** Wall-clock cap in ms (the seeded bugs' 30 s); exceeding it throws. */
  timeLimitMs?: number;
}

export interface CheckStats {
  model: string;
  vector: ReadonlyArray<readonly [string, number]>;
  product: number;
  states: number;
  transitions: number;
  depth: number;
  ms: number;
  transitionsPerSecond: number;
  peakRssMb: number;
  peakHeapMb: number;
  collisionProbability: number;
  por: boolean;
  liveness: boolean;
}

export class Violation extends Error {
  constructor(
    readonly property: string,
    readonly trace: string[],
    readonly stats: Partial<CheckStats>,
  ) {
    super(`${property}\n${trace.join("\n")}`);
    this.name = "Violation";
  }
}

export class BudgetExceeded extends Error {}

// ------------------------------------------------------------------------------------------------ the visited set

/** Two independent 32-bit hashes of a string (FNV-1a and a murmur-style mix): a 64-bit fingerprint. */
function hash64(s: string): [number, number] {
  let a = 0x811c9dc5;
  let b = 0x9747b28c ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
    b ^= b >>> 15;
  }
  a ^= a >>> 16;
  a = Math.imul(a, 0x85ebca6b);
  a ^= a >>> 13;
  b = Math.imul(b ^ (b >>> 13), 0xc2b2ae35);
  b ^= b >>> 16;
  a >>>= 0;
  b >>>= 0;
  return a === 0 && b === 0 ? [0, 1] : [a, b];
}

/**
 * The visited set (catalog §12.1 "Memory"): 64-bit fingerprints in open addressing over two `Uint32Array`s at a load
 * factor ≤ 0.5, each slot naming its state number (parents are indexed by it, so a rehash keeps them).
 */
class Visited {
  private hi = new Uint32Array(1 << 16);
  private lo = new Uint32Array(1 << 16);
  private no = new Uint32Array(1 << 16);
  size = 0;

  /** The state number of `key`, inserting it as `size` when new: `[number, isNew]`. */
  add(key: string): [number, boolean] {
    if (2 * (this.size + 1) > this.hi.length) this.grow();
    const [h, l] = hash64(key);
    const mask = this.hi.length - 1;
    for (let i = (h ^ Math.imul(l, 0x9e3779b1)) & mask; ; i = (i + 1) & mask) {
      if (this.hi[i] === 0 && this.lo[i] === 0) {
        this.hi[i] = h;
        this.lo[i] = l;
        this.no[i] = this.size;
        return [this.size++, true];
      }
      if (this.hi[i] === h && this.lo[i] === l) return [this.no[i]!, false];
    }
  }

  private grow(): void {
    const [hi, lo, no] = [this.hi, this.lo, this.no];
    const n = hi.length * 2;
    this.hi = new Uint32Array(n);
    this.lo = new Uint32Array(n);
    this.no = new Uint32Array(n);
    const mask = n - 1;
    for (let j = 0; j < hi.length; j++) {
      const h = hi[j]!;
      const l = lo[j]!;
      if (h === 0 && l === 0) continue;
      let i = (h ^ Math.imul(l, 0x9e3779b1)) & mask;
      while (this.hi[i] !== 0 || this.lo[i] !== 0) i = (i + 1) & mask;
      this.hi[i] = h;
      this.lo[i] = l;
      this.no[i] = no[j]!;
    }
  }

  get bytes(): number {
    return this.hi.byteLength * 3;
  }
}

/** Parent records (a 4 B parent slot and a 1 B step index per state), growable. */
class Parents {
  parent = new Uint32Array(1 << 16);
  step = new Uint8Array(1 << 16);
  set(no: number, parent: number, step: number): void {
    if (no >= this.parent.length) {
      const p = new Uint32Array(this.parent.length * 2);
      p.set(this.parent);
      this.parent = p;
      const s = new Uint8Array(this.step.length * 2);
      s.set(this.step);
      this.step = s;
    }
    this.parent[no] = parent;
    this.step[no] = step;
  }
}

const ROOT = 0xffffffff;

// ------------------------------------------------------------------------------------------------ the search

interface Entry {
  key: string;
  no: number;
  /** Sleep set (labels in this canonical state's terms). */
  sleep: ReadonlySet<string>;
  /** On a revisit with a smaller sleep set: only these steps are explored again. */
  only: ReadonlySet<string> | null;
}

function independent(a: { actor: string; chans: readonly string[] }, b: { actor: string; chans: readonly string[] }): boolean {
  if (a.actor === b.actor) return false;
  for (const c of a.chans) if (c === "*" || b.chans.includes(c) || b.chans.includes("*")) return false;
  return !b.chans.includes("*");
}

const EMPTY: ReadonlySet<string> = new Set();

/** Node's memory usage (this package's types are workerd's, which have no `process`). */
const memoryUsage = (): { rss: number; heapUsed: number } => (globalThis as unknown as { process: { memoryUsage(): { rss: number; heapUsed: number } } }).process.memoryUsage();

/** Runs the safety pass (BFS, sleep sets when `por`) and then the liveness pass; throws a `Violation` with a trace. */
export function check<S>(model: Model<S>, opts: CheckOptions): CheckStats {
  const por = opts.por ?? true;
  const liveness = opts.liveness ?? true;
  const t0 = performance.now();
  const visited = new Visited();
  const parents = new Parents();
  const keys: string[] = [];
  /** Non-empty stored sleep sets (an absent entry is the empty set, which never needs re-exploring). */
  const sleeps = new Map<number, ReadonlySet<string>>();
  let transitions = 0;
  let depth = 0;
  let peakRss = 0;
  let peakHeap = 0;
  const sample = () => {
    const m = memoryUsage();
    peakRss = Math.max(peakRss, m.rss);
    peakHeap = Math.max(peakHeap, m.heapUsed);
  };
  const stats = (): CheckStats => {
    const ms = performance.now() - t0;
    const n = visited.size;
    return {
      model: model.name,
      vector: model.vector,
      product: model.vector.reduce((p, [, d]) => p * d, 1),
      states: n,
      transitions,
      depth,
      ms: Math.round(ms),
      transitionsPerSecond: Math.round(transitions / Math.max(ms / 1000, 1e-3)),
      peakRssMb: Math.round(peakRss / 2 ** 20),
      peakHeapMb: Math.round(peakHeap / 2 ** 20),
      collisionProbability: (n * n) / 2 ** 65,
      por,
      liveness,
    };
  };
  const traceTo = (no: number, last?: string): string[] => {
    const path: number[] = [];
    for (let n = no; parents.parent[n] !== ROOT; n = parents.parent[n]!) path.push(parents.step[n]!);
    let root = no;
    while (parents.parent[root] !== ROOT) root = parents.parent[root]!;
    const init = model.initial()[parents.step[root]!]!;
    let key = model.canonical(init).key;
    const out = [`  init  ${key}`];
    for (const i of path.reverse()) {
      const st = model.steps(model.parse(key))[i]!;
      key = model.canonical(st.next).key;
      out.push(`  ${st.kind === "fault" ? "FAULT" : "step "} ${st.label}\n        ${key}`);
    }
    if (last) out.push(`  ${last}`);
    return out;
  };
  const guard = () => {
    if (visited.size > opts.budget) throw new BudgetExceeded(`${model.name}: more than ${opts.budget} states (budget exceeded; reduce the job's bounds in a stated way)`);
    if (opts.timeLimitMs !== undefined && performance.now() - t0 > opts.timeLimitMs) throw new BudgetExceeded(`${model.name}: over ${opts.timeLimitMs} ms`);
  };

  let frontier: Entry[] = [];
  model.initial().forEach((s, i) => {
    const { key } = model.canonical(s);
    const [no, fresh] = visited.add(key);
    if (!fresh) return;
    parents.set(no, ROOT, i);
    if (liveness) keys[no] = key;
    const bad = model.invariant(s);
    if (bad) throw new Violation(bad, traceTo(no), stats());
    frontier.push({ key, no, sleep: EMPTY, only: null });
  });

  while (frontier.length) {
    sample();
    const next: Entry[] = [];
    for (const { key, no, sleep, only } of frontier) {
      const steps = model.steps(model.parse(key));
      if (steps.length > 255) throw new Error(`${model.name}: more than 255 steps from one state`);
      const byLabel = new Map(steps.map((st) => [st.label, st]));
      const done: Step<S>[] = [];
      steps.forEach((st, i) => {
        if (por && (sleep.has(st.label) || (only !== null && !only.has(st.label)))) return;
        transitions++;
        const c = model.canonical(st.next);
        const [to, fresh] = visited.add(c.key);
        let z: Set<string> | null = null;
        if (por) {
          z = new Set();
          for (const u of [...sleep, ...done.map((d) => d.label)]) {
            const us = byLabel.get(u);
            if (us && independent(us, st)) z.add(c.rename(u));
          }
          done.push(st);
        }
        if (fresh) {
          parents.set(to, no, i);
          if (liveness) keys[to] = c.key;
          const bad = model.invariant(st.next);
          if (bad) throw new Violation(bad, traceTo(to), stats());
          if (z && z.size) sleeps.set(to, z);
          next.push({ key: c.key, no: to, sleep: z ?? EMPTY, only: null });
        } else if (z) {
          const old = sleeps.get(to);
          if (!old) return;
          const again = new Set([...old].filter((u) => !z.has(u)));
          if (!again.size) return;
          const keep = new Set([...old].filter((u) => z.has(u)));
          if (keep.size) sleeps.set(to, keep);
          else sleeps.delete(to);
          next.push({ key: c.key, no: to, sleep: keep, only: again });
        }
      });
      guard();
    }
    if (next.length) depth++;
    frontier = next;
  }
  sample();

  if (liveness) checkLiveness(model, keys, visited, traceTo, stats);
  sample();
  return stats();
}

/**
 * F12: in the progress subgraph (stuttering steps excluded), no cycle outside goal states, and every state with no
 * enabled non-stuttering progress step is a goal state. Without the reduction (sleep sets do not preserve cycles).
 */
function checkLiveness<S>(model: Model<S>, keys: string[], visited: Visited, traceTo: (no: number, last?: string) => string[], stats: () => CheckStats): void {
  const n = keys.length;
  const goal = new Uint8Array(n);
  for (let i = 0; i < n; i++) goal[i] = model.goal(model.parse(keys[i]!)) ? 1 : 0;
  /** Progress successors of `i` that leave the state and are not goals (the edges a forbidden cycle could use). */
  const succ = (i: number): number[] | null => {
    const out: number[] = [];
    let any = false;
    for (const st of model.steps(model.parse(keys[i]!))) {
      if (st.kind !== "progress") continue;
      const k = model.canonical(st.next).key;
      if (k === keys[i]) continue; // stuttering
      any = true;
      const [to, fresh] = visited.add(k);
      if (fresh) throw new Error(`${model.name}: the liveness pass reached a state the safety pass did not`);
      if (!goal[to]) out.push(to);
    }
    return any ? out : null;
  };
  const color = new Uint8Array(n); // 0 white, 1 on the stack, 2 done
  for (let start = 0; start < n; start++) {
    if (goal[start] || color[start]) continue;
    const stack: Array<{ no: number; out: number[]; i: number }> = [];
    const push = (no: number) => {
      const out = succ(no);
      if (out === null) throw new Violation("liveness: a non-goal state with no progress step enabled (deadlock)", traceTo(no), stats());
      color[no] = 1;
      stack.push({ no, out, i: 0 });
    };
    push(start);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      if (top.i === top.out.length) {
        color[top.no] = 2;
        stack.pop();
        continue;
      }
      const to = top.out[top.i++]!;
      if (color[to] === 1) {
        const cycle = stack.slice(stack.findIndex((f) => f.no === to)).map((f) => `        ${keys[f.no]}`);
        throw new Violation("liveness: a cycle of progress steps outside the goal states (livelock)", traceTo(to, `cycle back to it through:\n${cycle.join("\n")}`), stats());
      }
      if (color[to] === 0) push(to);
    }
  }
}

/** The run's report (catalog §12.1: each run prints its vector, product, reachable states, rate, depth, memory). */
export function formatStats(s: CheckStats, label = s.model): string {
  const vec = s.vector.map(([c, d]) => `${c}=${d}`).join(" ");
  return [
    `${label}: ${s.states.toLocaleString("en-US")} states, ${s.transitions.toLocaleString("en-US")} transitions, depth ${s.depth}, ${(s.ms / 1000).toFixed(2)} s, ${s.transitionsPerSecond.toLocaleString("en-US")} transitions/s, peak RSS ${s.peakRssMb} MB (heap ${s.peakHeapMb} MB), collision probability ${s.collisionProbability.toExponential(1)}, POR ${s.por ? "on" : "off"}, liveness ${s.liveness ? "on" : "off"}`,
    `  vector (product ${s.product.toExponential(2)}): ${vec}`,
  ].join("\n");
}
