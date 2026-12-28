// The explicit-state model checker of the bucketed shard catalog (#218, docs/design/catalog.md §12.1). Pure Node, no
// dependency: breadth-first search over canonical states, sleep-set partial-order reduction for the safety pass, and a
// liveness pass (the progress subgraph has no cycle outside goal states, and every state without an enabled progress
// step is a goal state). Every run returns its statistics (state vector, product, reachable states, transitions,
// transitions per second, depth, memory, collision probability) and fails when its state budget is exceeded: it never
// cuts silently. It fails too when the reduction skips a step to a state that was not met before.
//
// Memory (catalog §12.1 "Memory", D-24). A state is stored only as what the search needs, never as an object or JSON:
//   - the visited set: hash compaction (as in SPIN's and TLC's fingerprint sets): the 64-bit fingerprint of the
//     state's canonical bytes, in open addressing over `Uint32Array`s at a load factor ≤ 0.5, plus the state number
//     each slot names (parents, sleep sets and colors are indexed by it, so a rehash moves nothing else). Two states
//     with one fingerprint would be merged: the probability over a run is ≈ n²/2⁶⁵, printed with every run;
//   - a parent record per state (a 4 B parent number and a 1 B step index) for counterexample traces, which replay
//     the steps from the initial state;
//   - the BFS frontier: the current and the next layer, each entry its state number, its sleep sets as bitsets and
//     the model's canonical bytes (the model's compact encoding), in 1 MiB chunks;
//   - sleep sets: a bitset over interned step labels per state (empty: all zero words);
//   - the liveness pass: the graph the safety pass met (4 B per step, its target and its kind; 5 B per state), one goal
//     bit, two color bits and one "seen" bit per state, a frontier of state numbers and a DFS stack of them.
// `bytesPerState` in the stats is the sum of those structures' peak sizes over the states.

/** One step from a state (catalog §12.1 "Steps"). */
export interface Step<S> {
  /** Names this step in every state where it is enabled (sleep sets compare labels): actor, action, message. */
  label: string;
  /** The DO, the registry or the CLI taking the step; steps of different actors may be independent. */
  actor: string;
  /**
   * Every channel the step receives from or sends to (`*`: all, e.g. a deploy restarting everything). Two steps of
   * different actors are independent when neither touches a channel the other touches (§12.1). Channels are multisets
   * (a message may be delivered in any order), so two sends to one channel commute; a sub-model with a FIFO channel
   * must give the order its own channel or actor, or this rule is unsound for it.
   */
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
   * The canonical form of `s` (multisets sorted, symmetric actors ordered) as compact bytes, which `decode` reads back,
   * and the renaming of `s`'s step labels into the canonical state's (the sleep sets travel with the state).
   */
  canonical(s: S): { bytes: Uint8Array; rename: (label: string) => string };
  decode(bytes: Uint8Array): S;
  /** A readable form of a state (traces). */
  show(s: S): string;
  /** A violated safety property, or null. */
  invariant(s: S): string | null;
  /** A component of `s` outside its domain in `vector` (then the product would not bound the run): the run throws. */
  outside?(s: S): string | null;
  goal(s: S): boolean;
  /** The state vector: each component with its domain size (their product bounds the reachable states). */
  vector: ReadonlyArray<readonly [string, number]>;
}

export interface CheckOptions {
  /** Hard cap on reachable states (catalog §12.1: ≤ 2.5·10⁶ at S bounds, C2's 4·10⁶ and D's 6·10⁶ excepted; ≤ 10⁸ at F). */
  budget: number;
  /** Sleep-set partial-order reduction (safety only; never used by the liveness pass). Default true. */
  por?: boolean;
  /** Run the liveness pass. Default true. */
  liveness?: boolean;
  /** Wall-clock cap in ms over both passes (the seeded bugs' 30 s); exceeding it throws. */
  timeLimitMs?: number;
}

export interface CheckStats {
  model: string;
  vector: ReadonlyArray<readonly [string, number]>;
  product: number;
  states: number;
  /** Transitions of the safety pass (the liveness pass's are `livenessTransitions`). */
  transitions: number;
  livenessTransitions: number;
  depth: number;
  /** Wall time, both passes. */
  ms: number;
  safetyMs: number;
  livenessMs: number;
  /** Safety-pass transitions per second of the safety pass. */
  transitionsPerSecond: number;
  /** The checker's structures at their peak (visited set, parents, sleep sets, frontiers, liveness colors), per state. */
  bytesPerState: number;
  structureMb: number;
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

// ------------------------------------------------------------------------------------------------ fingerprints

let HI = 0;
let LO = 0;
/** Two independent 32-bit hashes of `b` (FNV-1a and a murmur-style mix) into HI, LO: a 64-bit fingerprint, never 0. */
function hash64(b: Uint8Array): void {
  let a = 0x811c9dc5;
  let h = 0x9747b28c ^ b.length;
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!;
    a = Math.imul(a ^ c, 0x01000193);
    h = Math.imul(h ^ c, 0x5bd1e995);
    h ^= h >>> 15;
  }
  a ^= a >>> 16;
  a = Math.imul(a, 0x85ebca6b);
  a ^= a >>> 13;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  HI = a >>> 0;
  LO = h >>> 0;
  if (HI === 0 && LO === 0) LO = 1;
}

/**
 * The visited set: 64-bit fingerprints in open addressing over `Uint32Array`s at a load factor ≤ 0.5, each slot naming
 * its state number.
 */
class Visited {
  private hi = new Uint32Array(1 << 16);
  private lo = new Uint32Array(1 << 16);
  private no = new Uint32Array(1 << 16);
  size = 0;
  /** Whether the last `add` inserted. */
  fresh = false;

  /** The state number of fingerprint (HI, LO), inserting it as `size` when new (`fresh`). */
  add(): number {
    if (2 * (this.size + 1) > this.hi.length) this.grow();
    const h = HI;
    const l = LO;
    const mask = this.hi.length - 1;
    for (let i = (h ^ Math.imul(l, 0x9e3779b1)) & mask; ; i = (i + 1) & mask) {
      if (this.hi[i] === 0 && this.lo[i] === 0) {
        this.hi[i] = h;
        this.lo[i] = l;
        this.no[i] = this.size;
        this.fresh = true;
        return this.size++;
      }
      if (this.hi[i] === h && this.lo[i] === l) {
        this.fresh = false;
        return this.no[i]!;
      }
    }
  }

  /** The state number of fingerprint (HI, LO), or -1. */
  find(): number {
    const h = HI;
    const l = LO;
    const mask = this.hi.length - 1;
    for (let i = (h ^ Math.imul(l, 0x9e3779b1)) & mask; ; i = (i + 1) & mask) {
      if (this.hi[i] === 0 && this.lo[i] === 0) return -1;
      if (this.hi[i] === h && this.lo[i] === l) return this.no[i]!;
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

/** Parent records (a 4 B parent number and a 1 B step index per state), growable. */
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
  get bytes(): number {
    return this.parent.byteLength + this.step.byteLength;
  }
}

const ROOT = 0xffffffff;

// ------------------------------------------------------------------------------------------------ sleep sets

/** Step labels, interned: a sleep set is a bitset over their ids. */
class Labels {
  private ids = new Map<string, number>();
  readonly names: string[] = [];
  id(label: string): number {
    let i = this.ids.get(label);
    if (i === undefined) {
      i = this.names.length;
      this.ids.set(label, i);
      this.names.push(label);
    }
    return i;
  }
  /** Words a bitset needs to hold every label seen so far. */
  get words(): number {
    return Math.max(1, (this.names.length + 31) >>> 5);
  }
}

type Bits = Uint32Array;
const has = (b: Bits, i: number): boolean => i >>> 5 < b.length && (b[i >>> 5]! & (1 << (i & 31))) !== 0;
const empty = (b: Bits): boolean => b.every((w) => w === 0);
function setBit(b: Bits, i: number): Bits {
  if (i >>> 5 >= b.length) {
    const c = new Uint32Array((i >>> 5) + 1);
    c.set(b);
    b = c;
  }
  b[i >>> 5]! |= 1 << (i & 31);
  return b;
}
/** `a & ~b` (with `andNot`) or `a & b`. */
function combine(a: Bits, b: Bits, andNot: boolean): Bits {
  const out = new Uint32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = andNot ? a[i]! & ~(b[i] ?? 0) : a[i]! & (b[i] ?? 0);
  return out;
}
const NO_BITS: Bits = new Uint32Array(0);

/** Each state's stored sleep set (the bits it was last explored with), `w` words per state; zero words: empty. */
class SleepStore {
  private w = 1;
  private data = new Uint32Array(1 << 16);
  get(no: number): Bits {
    const at = no * this.w;
    return at + this.w <= this.data.length ? this.data.slice(at, at + this.w) : new Uint32Array(this.w);
  }
  set(no: number, b: Bits): void {
    let used = b.length;
    while (used > 0 && b[used - 1] === 0) used--;
    if (used > this.w) this.widen(used);
    const need = (no + 1) * this.w;
    if (need > this.data.length) {
      let n = this.data.length * 2;
      while (n < need) n *= 2;
      const d = new Uint32Array(n);
      d.set(this.data);
      this.data = d;
    }
    const at = no * this.w;
    for (let i = 0; i < this.w; i++) this.data[at + i] = b[i] ?? 0;
  }
  private widen(w: number): void {
    const states = Math.floor(this.data.length / this.w);
    const d = new Uint32Array(states * w);
    for (let s = 0; s < states; s++) for (let i = 0; i < this.w; i++) d[s * w + i] = this.data[s * this.w + i]!;
    this.data = d;
    this.w = w;
  }
  get bytes(): number {
    return this.data.byteLength;
  }
}

// ------------------------------------------------------------------------------------------------ the frontier

/**
 * A BFS layer: entries of (state number, sleep bits, "only" bits or none, canonical bytes), appended to 1 MiB chunks
 * and read back in order. Each entry lies in one chunk.
 */
class Layer {
  private chunks: Uint8Array[] = [];
  private used: number[] = [];
  count = 0;
  private static readonly CHUNK = 1 << 20;

  push(no: number, sleep: Bits, only: Bits | null, bytes: Uint8Array): void {
    // The entry's header holds the word counts in one byte each and the byte length in two: refuse what would not fit.
    if (sleep.length > 255 || (only !== null && only.length > 254)) throw new Error(`a sleep set of more than ${255 * 32} step labels does not fit the frontier's encoding`);
    if (bytes.length > 0xffff) throw new Error(`a canonical state of ${bytes.length} bytes does not fit the frontier's encoding (≤ 65,535)`);
    const size = 4 + 2 + 4 * sleep.length + (only ? 4 * only.length : 0) + 2 + bytes.length;
    let c = this.chunks[this.chunks.length - 1];
    let at = this.used[this.used.length - 1] ?? 0;
    if (!c || at + size > c.length) {
      c = new Uint8Array(Math.max(Layer.CHUNK, size));
      this.chunks.push(c);
      this.used.push(0);
      at = 0;
    }
    c[at++] = no & 0xff;
    c[at++] = (no >>> 8) & 0xff;
    c[at++] = (no >>> 16) & 0xff;
    c[at++] = no >>> 24;
    c[at++] = sleep.length;
    c[at++] = only ? only.length + 1 : 0;
    for (const set of only ? [sleep, only] : [sleep]) {
      for (const w of set) {
        c[at++] = w & 0xff;
        c[at++] = (w >>> 8) & 0xff;
        c[at++] = (w >>> 16) & 0xff;
        c[at++] = w >>> 24;
      }
    }
    c[at++] = bytes.length & 0xff;
    c[at++] = bytes.length >>> 8;
    c.set(bytes, at);
    this.used[this.used.length - 1] = at + bytes.length;
    this.count++;
  }

  *entries(): Generator<{ no: number; sleep: Bits; only: Bits | null; bytes: Uint8Array }> {
    for (let k = 0; k < this.chunks.length; k++) {
      const c = this.chunks[k]!;
      const end = this.used[k]!;
      let at = 0;
      while (at < end) {
        const no = (c[at]! | (c[at + 1]! << 8) | (c[at + 2]! << 16) | (c[at + 3]! << 24)) >>> 0;
        const ws = c[at + 4]!;
        const wo = c[at + 5]!;
        at += 6;
        const read = (n: number): Bits => {
          const b = new Uint32Array(n);
          for (let i = 0; i < n; i++, at += 4) b[i] = (c[at]! | (c[at + 1]! << 8) | (c[at + 2]! << 16) | (c[at + 3]! << 24)) >>> 0;
          return b;
        };
        const sleep = ws ? read(ws) : NO_BITS;
        const only = wo ? read(wo - 1) : null;
        const len = c[at]! | (c[at + 1]! << 8);
        at += 2;
        const bytes = c.subarray(at, at + len);
        at += len;
        yield { no, sleep, only, bytes };
      }
      this.chunks[k] = new Uint8Array(0); // read once: release it
    }
  }

  get bytes(): number {
    return this.chunks.reduce((n, c) => n + c.byteLength, 0);
  }
}

// ------------------------------------------------------------------------------------------------ the graph

const PROGRESS = 0x80000000;

/**
 * Every step of every state, the ones that the reduction skips included, and each state's goal bit: what the liveness
 * pass is about. The safety pass has each of these states and steps at hand once, so it is recorded there, and the model
 * is not asked again. A step is its target's number and a bit for its kind.
 */
class Graph {
  private steps = new Uint32Array(1 << 16);
  /** Where each state's steps start, and how many they are (at most 255). */
  private from = new Uint32Array(1 << 14);
  private count = new Uint8Array(1 << 14);
  private goals = new Uint32Array(1 << 9);
  private used = 0;

  goal(no: number): void {
    const w = no >>> 5;
    if (w >= this.goals.length) this.goals = grown(this.goals, w + 1);
    this.goals[w]! |= 1 << (no & 31);
  }
  isGoal(no: number): boolean {
    const w = no >>> 5;
    return w < this.goals.length && (this.goals[w]! & (1 << (no & 31))) !== 0;
  }
  /** The next steps recorded are `no`'s, `count` of them. */
  start(no: number, count: number): void {
    if (no >= this.from.length) {
      this.from = grown(this.from, no + 1);
      const c = new Uint8Array(this.from.length);
      c.set(this.count);
      this.count = c;
    }
    this.from[no] = this.used;
    this.count[no] = count;
  }
  /** A step to the state numbered `to`. */
  step(to: number, progress: boolean): void {
    if (this.used === this.steps.length) this.steps = grown(this.steps, this.used + 1);
    this.steps[this.used++] = to + (progress ? PROGRESS : 0);
  }
  /** The steps of `no` are those from `begin(no)` to before `end(no)`. */
  begin(no: number): number {
    return this.from[no]!;
  }
  end(no: number): number {
    return this.from[no]! + this.count[no]!;
  }
  to(step: number): number {
    return this.steps[step]! & 0x7fffffff;
  }
  progress(step: number): boolean {
    return this.steps[step]! >= PROGRESS;
  }
  get bytes(): number {
    return this.steps.byteLength + this.from.byteLength + this.count.byteLength + this.goals.byteLength;
  }
}

function grown(a: Uint32Array<ArrayBuffer>, need: number): Uint32Array<ArrayBuffer> {
  const b = new Uint32Array(Math.max(a.length * 2, need));
  b.set(a);
  return b;
}

// ------------------------------------------------------------------------------------------------ the search

function independent(a: { actor: string; chans: readonly string[] }, b: { actor: string; chans: readonly string[] }): boolean {
  if (a.actor === b.actor) return false;
  for (const c of a.chans) if (c === "*" || b.chans.includes(c) || b.chans.includes("*")) return false;
  return !b.chans.includes("*");
}

/** Node's memory usage (this package's types are workerd's, which have no `process`). */
const memoryUsage = (): { rss: number; heapUsed: number } => (globalThis as unknown as { process: { memoryUsage(): { rss: number; heapUsed: number } } }).process.memoryUsage();

/** Runs the safety pass (BFS, sleep sets when `por`) and then the liveness pass; throws a `Violation` with a trace. */
export function check<S>(model: Model<S>, opts: CheckOptions): CheckStats {
  const por = opts.por ?? true;
  const liveness = opts.liveness ?? true;
  const t0 = performance.now();
  const visited = new Visited();
  const parents = new Parents();
  const labels = new Labels();
  const sleeps = new SleepStore();
  const graph = liveness ? new Graph() : null;
  let transitions = 0;
  let livenessTransitions = 0;
  let depth = 0;
  let peakRss = 0;
  let peakHeap = 0;
  let peakFrontier = 0;
  let livenessBytes = 0;
  let safetyMs = 0;
  let livenessMs = 0;
  const sample = () => {
    const m = memoryUsage();
    peakRss = Math.max(peakRss, m.rss);
    peakHeap = Math.max(peakHeap, m.heapUsed);
  };
  const stats = (): CheckStats => {
    const ms = performance.now() - t0;
    const n = visited.size;
    const structure = visited.bytes + parents.bytes + sleeps.bytes + peakFrontier + livenessBytes;
    const sMs = safetyMs || ms;
    return {
      model: model.name,
      vector: model.vector,
      product: model.vector.reduce((p, [, d]) => p * d, 1),
      states: n,
      transitions,
      livenessTransitions,
      depth,
      ms: Math.round(ms),
      safetyMs: Math.round(sMs),
      livenessMs: Math.round(livenessMs),
      transitionsPerSecond: Math.round(transitions / Math.max(sMs / 1000, 1e-3)),
      bytesPerState: Math.round(structure / Math.max(n, 1)),
      structureMb: Math.round(structure / 2 ** 20),
      peakRssMb: Math.round(peakRss / 2 ** 20),
      peakHeapMb: Math.round(peakHeap / 2 ** 20),
      collisionProbability: (n * n) / 2 ** 65,
      por,
      liveness,
    };
  };
  const initial = model.initial();
  /** The steps from an initial state to `no`, and the state they end in. */
  const walkTo = (no: number): { at: S; trace: string[] } => {
    const path: number[] = [];
    for (let n = no; parents.parent[n] !== ROOT; n = parents.parent[n]!) path.push(parents.step[n]!);
    let root = no;
    while (parents.parent[root] !== ROOT) root = parents.parent[root]!;
    let s = model.decode(model.canonical(initial[parents.step[root]!]!).bytes);
    const out = [`  init  ${model.show(s)}`];
    for (const i of path.reverse()) {
      const st = model.steps(s)[i]!;
      s = model.decode(model.canonical(st.next).bytes);
      out.push(`  ${st.kind === "fault" ? "FAULT" : "step "} ${st.label}\n        ${model.show(s)}`);
    }
    return { at: s, trace: out };
  };
  const traceTo = (no: number, last?: string): string[] => [...walkTo(no).trace, ...(last ? [`  ${last}`] : [])];
  /** The states from `no` on, by these steps (their indexes): each read once, however long the way is. */
  const along = (no: number, by: readonly number[]): string[] => {
    let { at } = walkTo(no);
    return [model.show(at), ...by.map((i) => model.show((at = model.decode(model.canonical(model.steps(at)[i]!.next).bytes))))];
  };
  const guard = () => {
    if (visited.size > opts.budget) throw new BudgetExceeded(`${model.name}: more than ${opts.budget} states (budget exceeded; reduce the job's bounds in a stated way)`);
    if (opts.timeLimitMs !== undefined && performance.now() - t0 > opts.timeLimitMs) throw new BudgetExceeded(`${model.name}: over ${opts.timeLimitMs} ms`);
  };
  const admit = (s: S, no: number) => {
    const bad = model.invariant(s);
    if (bad) throw new Violation(bad, traceTo(no), stats());
    const out = model.outside?.(s);
    if (out) throw new Error(`${model.name}: a state leaves its state vector (${out}); the vector must bound every component`);
    if (graph && model.goal(s)) graph.goal(no);
  };

  let frontier = new Layer();
  const roots: number[] = [];
  initial.forEach((s, i) => {
    const { bytes } = model.canonical(s);
    hash64(bytes);
    const no = visited.add();
    if (!visited.fresh) return;
    parents.set(no, ROOT, i);
    roots.push(no);
    admit(s, no);
    frontier.push(no, NO_BITS, null, bytes);
  });

  /** Step index + 1 of each label id in the state being expanded (0: not enabled there). */
  let slot = new Int32Array(64);
  while (frontier.count) {
    sample();
    const current = frontier.bytes;
    const next = new Layer();
    for (const { no, sleep, only, bytes } of frontier.entries()) {
      const steps = model.steps(model.decode(bytes));
      if (steps.length > 255) throw new Error(`${model.name}: more than 255 steps from one state`);
      const ids = steps.map((st) => labels.id(st.label));
      if (por) {
        if (slot.length < labels.names.length) slot = new Int32Array(labels.names.length * 2);
        ids.forEach((id, i) => (slot[id] = i + 1));
      }
      const done: number[] = [];
      // A state comes back with `only` some of its steps to take: all of them were recorded the first time.
      const record = only === null ? graph : null;
      record?.start(no, steps.length);
      for (let i = 0; i < steps.length; i++) {
        const st = steps[i]!;
        if (por && (has(sleep, ids[i]!) || (only !== null && !has(only, ids[i]!)))) {
          if (only === null) {
            // It is skipped since another order of the steps leads there: that one was taken before, and numbered it. With
            // this held for each state's steps, no state is lost, whatever is wrong with the sleep sets.
            hash64(model.canonical(st.next).bytes);
            const to = visited.find();
            if (to < 0) throw new Error(`${model.name}: the reduction skipped ${st.label}, which leads to a state not met before`);
            record?.step(to, st.kind === "progress");
          }
          continue;
        }
        transitions++;
        const c = model.canonical(st.next);
        hash64(c.bytes);
        const to = visited.add();
        const fresh = visited.fresh;
        record?.step(to, st.kind === "progress");
        let z: Bits | null = null;
        if (por) {
          z = new Uint32Array(labels.words);
          const consider = (u: number) => {
            const j = slot[u]! - 1;
            if (j >= 0 && independent(steps[j]!, st)) z = setBit(z!, labels.id(c.rename(labels.names[u]!)));
          };
          for (let w = 0; w < sleep.length; w++) for (let bit = 0; bit < 32; bit++) if (sleep[w]! & (1 << bit)) consider(w * 32 + bit);
          for (const j of done) consider(ids[j]!);
          done.push(i);
        }
        if (fresh) {
          parents.set(to, no, i);
          admit(st.next, to);
          if (z && !empty(z)) sleeps.set(to, z);
          next.push(to, z && !empty(z) ? z : NO_BITS, null, c.bytes);
        } else if (z) {
          const old = sleeps.get(to);
          if (empty(old)) continue;
          const again = combine(old, z, true);
          if (empty(again)) continue;
          const keep = combine(old, z, false);
          sleeps.set(to, keep);
          next.push(to, empty(keep) ? NO_BITS : keep, again, c.bytes);
        }
      }
      if (por) for (const id of ids) slot[id] = 0;
      guard();
    }
    peakFrontier = Math.max(peakFrontier, current + next.bytes);
    if (next.count) depth++;
    frontier = next;
  }
  sample();
  safetyMs = performance.now() - t0;

  if (graph) {
    const t1 = performance.now();
    const r = checkLiveness(graph, visited.size, roots, traceTo, along, stats, sample, guard);
    livenessTransitions = r.transitions;
    livenessBytes = r.bytes;
    livenessMs = performance.now() - t1;
  }
  sample();
  const done = stats();
  // `outside` held at every state, so the product bounds them: more states than it is a vector that does not describe
  // the state (a component missing from it, or a domain too small).
  if (done.states > done.product) throw new Error(`${model.name}: ${done.states} states exceed the state vector's product ${done.product.toExponential(2)}`);
  return done;
}

/**
 * F12: in the progress subgraph (stuttering steps excluded), no cycle outside goal states, and every state with no
 * enabled non-stuttering progress step is a goal state. Without the reduction (sleep sets do not preserve cycles).
 * A BFS over every step visits each state once (a "seen" bit); from each non-goal state not yet colored it runs a DFS
 * over progress steps into non-goal states (two color bits: white, on the stack, done), so a cycle is found when it
 * closes on the stack. Both read the graph alone.
 */
function checkLiveness(graph: Graph, n: number, roots: readonly number[], traceTo: (no: number, last?: string) => string[], along: (no: number, by: readonly number[]) => string[], stats: () => CheckStats, sample: () => void, guard: () => void): { transitions: number; bytes: number } {
  const seen = new Uint32Array((n + 31) >>> 5);
  const color = new Uint8Array((n + 3) >>> 2);
  const colorOf = (i: number) => (color[i >>> 2]! >>> ((i & 3) * 2)) & 3;
  const setColor = (i: number, c: number) => (color[i >>> 2] = (color[i >>> 2]! & ~(3 << ((i & 3) * 2))) | (c << ((i & 3) * 2)));
  let transitions = 0;
  let peakLayers = 0;
  let peakStack = 0;

  /** The DFS's stack: each state, and the next of its steps to look at. */
  const stack: number[] = [];
  const next: number[] = [];
  const push = (no: number) => {
    let any = false;
    for (let e = graph.begin(no), end = graph.end(no); e < end; e++) {
      if (!graph.progress(e)) continue;
      transitions++;
      if (graph.to(e) !== no) any = true; // else stuttering
    }
    if (!any) throw new Violation("liveness: a non-goal state with no progress step enabled (deadlock)", traceTo(no), stats());
    setColor(no, 1);
    guard();
    stack.push(no);
    next.push(graph.begin(no));
    peakStack = Math.max(peakStack, stack.length);
  };
  const dfs = (start: number) => {
    push(start);
    while (stack.length) {
      const no = stack[stack.length - 1]!;
      const e = next[next.length - 1]!++;
      if (e >= graph.end(no)) {
        setColor(no, 2);
        stack.pop();
        next.pop();
        continue;
      }
      const to = graph.to(e);
      if (!graph.progress(e) || to === no || graph.isGoal(to)) continue;
      const c = colorOf(to);
      if (c === 1) {
        // `next` is past the step taken from each state of the stack; the last one's closes the cycle.
        const at = stack.indexOf(to);
        const cycle = along(to, stack.slice(at, -1).map((x, k) => next[at + k]! - 1 - graph.begin(x))).map((x) => `        ${x}`);
        throw new Violation("liveness: a cycle of progress steps outside the goal states (livelock)", traceTo(to, `cycle back to it through:\n${cycle.join("\n")}`), stats());
      }
      if (c === 0) push(to);
    }
  };

  const mark = (no: number): boolean => {
    if (seen[no >>> 5]! & (1 << (no & 31))) return false;
    seen[no >>> 5]! |= 1 << (no & 31);
    return true;
  };
  let layer = roots.filter(mark);
  while (layer.length) {
    sample();
    const following: number[] = [];
    for (const no of layer) {
      guard();
      if (colorOf(no) === 0 && !graph.isGoal(no)) dfs(no);
      for (let e = graph.begin(no), end = graph.end(no); e < end; e++) {
        transitions++;
        const to = graph.to(e);
        if (mark(to)) following.push(to);
      }
    }
    peakLayers = Math.max(peakLayers, layer.length + following.length);
    layer = following;
  }
  guard();
  return { transitions, bytes: graph.bytes + seen.byteLength + color.byteLength + 8 * peakLayers + 16 * peakStack };
}

/** The run's report (catalog §12.1: each run prints its vector, product, reachable states, rate, depth, memory). */
export function formatStats(s: CheckStats, label = s.model): string {
  const vec = s.vector.map(([c, d]) => `${c}=${d}`).join(" ");
  return [
    `${label}: ${s.states.toLocaleString("en-US")} states, ${s.transitions.toLocaleString("en-US")} transitions (+${s.livenessTransitions.toLocaleString("en-US")} liveness), depth ${s.depth}, ${(s.ms / 1000).toFixed(2)} s (safety ${(s.safetyMs / 1000).toFixed(2)} s), ${s.transitionsPerSecond.toLocaleString("en-US")} transitions/s, ${s.bytesPerState} B/state (${s.structureMb} MB of structures), peak RSS ${s.peakRssMb} MB (heap ${s.peakHeapMb} MB), collision probability ${s.collisionProbability.toExponential(1)}, POR ${s.por ? "on" : "off"}, liveness ${s.liveness ? "on" : "off"}`,
    `  vector (product ${s.product.toExponential(2)}): ${vec}`,
  ].join("\n");
}
