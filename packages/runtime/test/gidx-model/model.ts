// The global indexes' protocol as an explicit-state model (#248, docs/design/routing.md §4), over the checker of
// ../directory-model. It mirrors `GidxSource` and `GidxBucket` (packages/server/src/gidx.ts): a step here is one
// transaction or one synchronous turn there. Shards hold a few rows whose key moves; index `i` keeps key `k` in bucket
// `(k + i) mod buckets`; a batch takes one pair of the outbox, and a page of a resend is one row.
//
// **Faults are bounded, progress is not.** Every mutation, crash, lost answer, late copy, restore, emptied bucket... is
// taken from a job's budget, at every state. So a run is finite, and the liveness pass finds what does not end.
//
// A call's delivery and its answer are one step: between them only the bucket changes, which the shard cannot see. An
// answer that is lost, and a call that never arrives, are steps of their own; a copy of a call can arrive at any later
// state (`late`).

import { check, type CheckStats, type Model, type Step } from "../directory-model/checker.ts";

export const BUGS = {
  "ack-ignores-ver": "the ack deletes a pair that changed after the batch was read",
  "mark-strict": "a batch at the mark's own version is refused",
  "no-mark": "the bucket applies a batch whatever its version",
  "nonce-not-checked": "a batch only has to name the epoch, not the nonce",
  "late-opening-accepted": "an opening is accepted whatever nonce it replaces",
  "opening-on-none": "an opening that replaces a nonce is accepted by a bucket that holds none",
  "floor-before-last-page": "every call of an epoch makes the earlier epochs void, also one that says `more`",
  "late-more-reopens": "a call at the mark's version can turn `more` on again",
  "page-outside-the-lane": "a resend's page is applied without the mark's check",
  "ready-without-the-walk": "`ready` is sent before the shards are done",
  "boot-drops-job": "a restart forgets the resend in progress",
  "owed-says-done": "a shard that owes a resend says it is done with the build",
  "done-with-a-closed-lane": "a shard is done with a build while a lane is still to be opened",
  "stamp-from-env": "a source takes the build that the call names, not the highest its bucket heard of",
  "complete-ignores-open-resend": "a call does not say `more` while a resend is owed or running",
  "complete-counts-void": "`complete` also looks at sources that are void",
  "announce-after-the-deploy": "shards can be done with a build that its buckets have not heard of",
  "drop-up-to-the-live-build": "a drop does not count the builds that were announced and never deployed",
  "number-given-twice": "a build takes a number that shards may be done with, as from a registry that went back",
  "ready-after-wipe": "`ready` is accepted by a bucket that lost its data since the build was announced",
  "drop-without-build": "a page of a drop does not look whether the index is wanted again",
  "job-widened-keeps-cursor": "a resend that ends takes the shard's build of now, not the one it began with",
  "restore-known-buckets-only": "after a restore, only the buckets the restored shard remembers are opened",
} as const;
export type Bug = keyof typeof BUGS;

export type Job = {
  name: string;
  sources: number;
  buckets: number;
  indexes: number;
  rows: number;
  keys: number;
  /** `settled`: the index is ready, the shards are empty. `added`: rows are there, and the index's first build started. */
  start: "settled" | "added";
  /** How often each of these can happen in a run. */
  budget: Partial<Record<Fault, number>>;
};
const FAULTS = ["mutate", "crash", "fail", "late", "snap", "restore", "lose", "wipe", "build", "rollback", "forget", "remove", "abort"] as const;
export type Fault = (typeof FAULTS)[number];

type Pair = [row: number, key: number, present: number];
type Msg = { s: number; i: number; b: number; open: number; ep: number; nonce: number; was: number; v: number; more: number; build: number; pairs: Pair[]; page: number };
type Lane = { ep: number; nonce: number; more: number; owed: number };
/** `i` -1: the buckets of `open` (a bit each) are still to be opened. `b` -1: a resend to every bucket. */
type Resend = { i: number; b: number; build: number; cur: number; open: number };
/** What a restore brings back. `out`: the version, 0 for none. `st`: the build done, 0 = owed. */
type Durable = { v: number; row: number[]; out: number[]; lanes: Array<Lane | null>; st: number[]; job: Resend | null };
type Source = Durable & {
  env: number[];
  snap: Durable | null;
  /** In memory: openings under way (`[nonce, was]`), calls in flight, the page's pairs per lane. */
  opening: Array<[number, number] | null>;
  fly: Array<Msg | null>;
  page: Array<Pair[] | null> | null;
  /** For the invariants. `brk`: lanes whose bucket has not heard that the history broke. `lost`: writes went missing. */
  brk: number[];
  lost: number;
};
/** `gone`: forgotten, to be swept. `past`: from before the index was last removed (for the invariants only). */
type Held = { ep: number; nonce: number; ver: number; more: number; floor: number; build: number; gone: number; past: number };
type Bucket = { ix: Array<{ inc: number; build: number; ready: number } | null>; src: Array<Held | null>; ent: number[] };
export type State = {
  src: Source[];
  buc: Bucket[];
  late: Msg[];
  /** Per index: the build wanted; whether the schema has it; whether an operator has to start a build. */
  target: number[];
  /** Per index: the last number the registry gave: to a build, also one whose deploy failed, or to a removal. */
  top: number[];
  on: number[];
  need: number[];
  walk: Array<{ build: number; inc: number[]; done: number; sent: number } | null>;
  /** Drops under way: per bucket and index, up to which build (0: none). */
  drop: number[];
  /** What an operator told a bucket to forget: 1 until the shard calls it again, 2 until the shard's rule ran. */
  forgot: number[];
  /** For the invariants: a drop ended with the index still there, and no version that keeps it. */
  kept: number;
  left: number[];
  fresh: number;
};

const NONE = 0;

export class GidxModel implements Model<State> {
  readonly name: string;
  readonly vector: ReadonlyArray<readonly [string, number]>;
  constructor(
    readonly j: Job,
    readonly bugs: ReadonlySet<Bug> = new Set(),
  ) {
    this.name = j.name;
    // The budgets, and the durable state of every lane, bounded far above what they reach.
    this.vector = [...FAULTS.map((f) => [f, (j.budget[f] ?? 0) + 1] as const), ["shards", 2 ** 40], ["buckets", 2 ** 40]];
  }

  // ---- layout
  private at(b: number, k: number, i: number) {
    return (k + i) % this.j.buckets === b;
  }
  private bucketOf(i: number, k: number) {
    return (k + i) % this.j.buckets;
  }
  private lane(i: number, b: number) {
    return i * this.j.buckets + b;
  }
  private pair(i: number, r: number, k: number) {
    return (i * this.j.rows + r) * this.j.keys + (k - 1);
  }
  private held(i: number, s: number) {
    return i * this.j.sources + s;
  }
  private entry(i: number, s: number, r: number, k: number) {
    return ((i * this.j.sources + s) * this.j.rows + r) * this.j.keys + (k - 1);
  }
  private readonly has = (b: Bug) => this.bugs.has(b);

  initial(): State[] {
    const { sources, buckets, indexes, rows, keys, start, budget } = this.j;
    const zeros = (n: number) => new Array<number>(n).fill(0);
    const nulls = <T>(n: number) => new Array<T | null>(n).fill(null);
    const added = start === "added";
    const source = (): Source => ({
      v: 0,
      row: Array.from({ length: rows }, (_, r) => (added ? (r % keys) + 1 : 0)),
      out: zeros(indexes * rows * keys),
      lanes: nulls(indexes * buckets),
      st: Array.from({ length: indexes }, () => (added ? 0 : 1)),
      job: null,
      env: Array.from({ length: indexes }, () => 1),
      snap: null,
      opening: nulls(indexes * buckets),
      fly: nulls(indexes * buckets),
      page: null,
      brk: zeros(indexes * buckets),
      lost: 0,
    });
    let fresh = 1;
    const bucket = (): Bucket => ({
      ix: Array.from({ length: indexes }, () => (added ? null : { inc: fresh++, build: 1, ready: 1 })),
      src: nulls(indexes * sources),
      ent: zeros(indexes * sources * rows * keys),
    });
    const s: State = {
      src: Array.from({ length: sources }, source),
      buc: Array.from({ length: buckets }, bucket),
      late: [],
      target: Array.from({ length: indexes }, () => 1),
      top: Array.from({ length: indexes }, () => 1),
      on: Array.from({ length: indexes }, () => 1),
      need: Array.from({ length: indexes }, () => 0),
      walk: nulls(indexes),
      drop: zeros(buckets * indexes),
      forgot: zeros(buckets * sources),
      kept: 0,
      left: FAULTS.map((f) => budget[f] ?? 0),
      fresh: 0,
    };
    s.fresh = fresh;
    if (added) for (let i = 0; i < indexes; i++) if (this.has("announce-after-the-deploy")) s.need[i] = 2;
    else this.announce(s, i);
    return [s];
  }

  /** Each bucket hears of the build before any shard can (the deploy comes after), and says its `inc`. */
  private announce(st: State, i: number) {
    const build = st.target[i]!;
    const inc = st.buc.map((y) => {
      const ix = (y.ix[i] ??= { inc: st.fresh++, build: 0, ready: 0 });
      ix.build = Math.max(ix.build, build);
      return ix.inc;
    });
    st.walk[i] = { build, inc, done: 0, sent: 0 };
  }

  // ---- the shard (GidxSource)

  private crash(x: Source) {
    x.opening.fill(null);
    x.fly.fill(null);
    x.page = null;
  }
  private boot(x: Source) {
    this.crash(x);
    if (this.has("boot-drops-job")) x.job = null;
  }
  /** §3.6's rule. */
  private broken(st: State, s: number) {
    const x = st.src[s]!;
    const known = x.lanes.map((l) => l !== null);
    x.lanes.fill(null);
    x.st.fill(0);
    let open = (1 << this.j.buckets) - 1;
    if (this.has("restore-known-buckets-only")) {
      open = 0;
      known.forEach((k, l) => k && (open |= 1 << (l % this.j.buckets)));
    }
    x.job = open ? { i: -1, b: -1, build: 0, cur: 0, open } : null;
    this.crash(x);
    x.brk.fill(1);
    x.lost = 0;
    for (let b = 0; b < this.j.buckets; b++) st.forgot[b * this.j.sources + s] = 0;
  }
  private resending(x: Source, i: number, b: number, owed: number): boolean {
    return owed === 1 || (x.job !== null && x.job.i === i && (x.job.b === -1 || x.job.b === b)) || x.st[i]! < x.env[i]!;
  }
  private waiting(x: Source, i: number, b: number): Pair[] {
    const out: Pair[] = [];
    for (let k = 1; k <= this.j.keys; k++) for (let r = 0; r < this.j.rows; r++) if (this.at(b, k, i) && x.out[this.pair(i, r, k)]) out.push([r, k, 0]);
    return out;
  }
  /** `call`: the lane's next message, or null. `look`: whether there is one; changes nothing. */
  private call(st: State, s: number, i: number, b: number, look = false): Msg | null {
    const x = st.src[s]!;
    const l = this.lane(i, b);
    if (!st.on[i] || x.fly[l]) return null;
    const lane = x.lanes[l] ?? null;
    const page = x.page?.[l] ?? [];
    const all = this.waiting(x, i, b);
    const out = all.slice(0, 1);
    const more = !this.has("complete-ignores-open-resend") && this.resending(x, i, b, lane?.owed ?? 0) ? 1 : all.length > 1 ? 1 : 0;
    if (!page.length && !out.length && lane?.ep !== 0 && (!lane?.more || more)) return null;
    const pairs = [...page, ...out].map(([r, k]): Pair => [r, k, x.row[r] === k ? 1 : 0]);
    const m = { s, i, b, v: x.v, more, build: x.env[i]!, pairs, page: page.length };
    if (lane && lane.ep > 0) return { ...m, open: 0, ep: lane.ep, nonce: lane.nonce, was: NONE };
    if (look) return { ...m, open: 1, ep: 0, nonce: NONE, was: NONE };
    const o = (x.opening[l] ??= [st.fresh++, lane?.nonce ?? NONE]);
    return { ...m, open: 1, ep: 0, nonce: o[0], was: o[1] };
  }
  private answer(st: State, m: Msg, r: Reply) {
    const x = st.src[m.s]!;
    const l = this.lane(m.i, m.b);
    x.fly[l] = null;
    if (r.why === "held") {
      x.opening[l] = [m.nonce, r.nonce];
      if (x.lanes[l]) x.lanes[l]!.nonce = r.nonce;
      else x.lanes[l] = { ep: 0, nonce: r.nonce, more: 0, owed: 0 };
      return;
    }
    if (r.why === "behind") return this.broken(st, m.s);
    if (r.why === "unknown") {
      Object.assign(x.lanes[l]!, { ep: 0, nonce: NONE, owed: 1 });
      return;
    }
    for (const [row, k] of m.pairs.slice(m.page)) {
      const p = this.pair(m.i, row, k);
      if (x.out[p]! <= m.v || this.has("ack-ignores-ver")) x.out[p] = 0;
    }
    if (m.open) {
      x.opening[l] = null;
      x.brk[l] = 0;
      x.lanes[l] = { ep: r.ep, nonce: m.nonce, more: m.more, owed: x.lanes[l]?.owed ?? 0 };
    } else if (x.lanes[l]) x.lanes[l]!.more = m.more;
    if (m.page) {
      x.page![l] = null;
      this.endPage(x);
    }
  }
  private startable(x: Source, st: State): Resend | null {
    if (x.job) return x.job.i >= 0 ? x.job : null;
    for (let i = 0; i < this.j.indexes; i++) if (st.on[i] && x.st[i]! < x.env[i]!) return { i, b: -1, build: x.env[i]!, cur: 0, open: 0 };
    const l = x.lanes.findIndex((y) => y?.owed === 1);
    return l < 0 ? null : { i: Math.floor(l / this.j.buckets), b: l % this.j.buckets, build: 0, cur: 0, open: 0 };
  }
  private resend(x: Source, st: State) {
    const job = this.startable(x, st)!;
    if (!x.job) {
      x.job = { ...job };
      for (let b = 0; b < this.j.buckets; b++) {
        if (job.b !== -1 && job.b !== b) continue;
        const l = this.lane(job.i, b);
        const lane = x.lanes[l];
        if (!lane) continue;
        lane.owed = 0;
        if (job.b === -1) {
          lane.ep = 0;
          if (x.fly[l] && !x.fly[l]!.open) x.fly[l] = null;
        }
      }
    }
    x.page = new Array<Pair[] | null>(this.j.indexes * this.j.buckets).fill(null);
    const [r, k] = [job.cur, x.row[job.cur]!];
    if (k && (job.b === -1 || this.at(job.b, k, job.i))) x.page[this.lane(job.i, this.bucketOf(job.i, k))] = [[r, k, 1]];
    this.endPage(x);
  }
  private endPage(x: Source) {
    if (!x.page || x.page.some((p) => p)) return;
    x.page = null;
    const job = x.job!;
    if (job.cur < this.j.rows - 1) {
      job.cur++;
      return;
    }
    if (job.b === -1) x.st[job.i] = this.has("job-widened-keeps-cursor") ? x.env[job.i]! : job.build;
    x.job = null;
  }
  private done(x: Source, i: number): number {
    if (this.has("owed-says-done")) return x.env[i]!;
    if (!this.has("done-with-a-closed-lane")) for (let b = 0; b < this.j.buckets; b++) if (x.lanes[this.lane(i, b)]?.ep === 0) return 0;
    return x.st[i]!;
  }

  // ---- the bucket (GidxBucket)

  private receive(st: State, m: Msg): Reply {
    const y = st.buc[m.b]!;
    const at = this.held(m.i, m.s);
    let h = y.src[at] ? { ...y.src[at]! } : null;
    const outside = this.has("page-outside-the-lane") && m.page > 0;
    if (!m.open) {
      if (!h) return { why: "unknown" };
      if (h.ep !== m.ep || (h.nonce !== m.nonce && !this.has("nonce-not-checked"))) return { why: "behind" };
    } else if (h?.nonce !== m.nonce) {
      const holds = h?.nonce ?? NONE;
      if (holds !== m.was && !this.has("late-opening-accepted") && !(holds === NONE && this.has("opening-on-none"))) return { why: "held", nonce: holds };
      if (h) h = { ...h, ep: h.ep + 1, nonce: m.nonce, ver: -1, more: 1, gone: 0, past: 0 };
    }
    if (h && !outside && !this.has("no-mark") && (m.v < h.ver || (this.has("mark-strict") && m.v === h.ver))) return { why: "behind" };
    const ix = (y.ix[m.i] ??= { inc: st.fresh++, build: m.build, ready: 0 });
    ix.build = Math.max(ix.build, m.build);
    h ??= { ep: 1, nonce: m.nonce, ver: -1, more: 1, floor: 0, build: 0, gone: 0, past: 0 };
    const more = m.more && (m.v > h.ver || h.more || this.has("late-more-reopens")) ? 1 : 0;
    if (!more || this.has("floor-before-last-page")) h.floor = h.ep;
    h.more = more;
    h.ver = outside ? Math.max(h.ver, m.v) : m.v;
    h.build = this.has("stamp-from-env") ? m.build : ix.build;
    y.src[at] = h;
    for (const [r, k, present] of m.pairs) y.ent[this.entry(m.i, m.s, r, k)] = present ? h.ep : 0;
    return { why: "ok", ep: h.ep };
  }
  private valid(y: Bucket, i: number, s: number, r: number, k: number): boolean {
    const [h, ix] = [y.src[this.held(i, s)], y.ix[i]];
    const ep = y.ent[this.entry(i, s, r, k)]!;
    return !!ep && !!h && !!ix && ep >= h.floor && h.build >= ix.ready;
  }
  private complete(y: Bucket, i: number, build: number): boolean {
    const ix = y.ix[i];
    if (!ix || ix.ready < build) return false;
    for (let s = 0; s < this.j.sources; s++) {
      const h = y.src[this.held(i, s)];
      if (h?.more && (h.build >= ix.ready || this.has("complete-counts-void"))) return false;
    }
    return true;
  }
  private void(y: Bucket): boolean {
    for (let i = 0; i < this.j.indexes; i++)
      for (let s = 0; s < this.j.sources; s++) {
        if (y.src[this.held(i, s)]?.gone) return true;
      }
    return false;
  }
  private dropOf(st: State, i: number, s: number, b: number) {
    st.buc[b]!.src[this.held(i, s)] = null;
    for (let r = 0; r < this.j.rows; r++) for (let k = 1; k <= this.j.keys; k++) st.buc[b]!.ent[this.entry(i, s, r, k)] = 0;
  }

  // ---- steps

  steps(st: State): Step<State>[] {
    return this.all(st, true);
  }

  private all(st: State, faults: boolean): Step<State>[] {
    const { sources, buckets, indexes, rows, keys } = this.j;
    const out: Step<State>[] = [];
    const step = (kind: "progress" | "fault", label: string, run: (n: State) => void) => {
      // `goal` only asks whether there is one.
      if (!faults) return void out.push({ label, actor: "*", chans: ["*"], kind, next: st });
      const next = clone(st);
      run(next);
      out.push({ label, actor: "*", chans: ["*"], kind, next });
    };
    const fault = (f: Fault, label: string, run: (n: State) => void) => {
      const at = FAULTS.indexOf(f);
      if (faults && st.left[at]! > 0)
        step("fault", label, (n) => {
          n.left[at]!--;
          run(n);
        });
    };
    /** Every shard runs the version whose build is `target`. */
    const deploy = (n: State) => {
      for (const x of n.src) {
        x.env = [...n.target];
        this.boot(x);
      }
    };
    const start = (n: State, i: number) => {
      if (!this.has("number-given-twice")) n.target[i] = ++n.top[i]!;
      n.need[i] = 0;
      deploy(n);
      this.announce(n, i);
    };

    st.src.forEach((x, s) => {
      if (x.job?.i === -1)
        for (let b = 0; b < buckets; b++)
          if (x.job.open & (1 << b))
            step("progress", `s${s} opens b${b} anew`, (n) => {
              const y = n.src[s]!;
              for (let i = 0; i < indexes; i++) if (n.on[i]) y.lanes[this.lane(i, b)] ??= { ep: 0, nonce: NONE, more: 0, owed: 0 };
              y.job!.open &= ~(1 << b);
              if (!y.job!.open) y.job = null;
            });
      if (!x.page && this.startable(x, st)) step("progress", `s${s} reads a page`, (n) => this.resend(n.src[s]!, n));
      for (let i = 0; i < indexes; i++)
        for (let b = 0; b < buckets; b++) {
          const l = this.lane(i, b);
          const m = x.fly[l];
          if (m) {
            const arrive = (n: State) => {
              if (n.forgot[b * sources + s]) n.forgot[b * sources + s] = 2;
              return this.receive(n, n.src[s]!.fly[l]!);
            };
            step("progress", `b${b} answers s${s} i${i}`, (n) => {
              const reply = arrive(n);
              this.answer(n, n.src[s]!.fly[l]!, reply);
            });
            const failed = (n: State) => {
              n.src[s]!.fly[l] = null;
              n.src[s]!.lanes[l] ??= { ep: 0, nonce: NONE, more: 0, owed: 0 };
            };
            fault("fail", `the call of s${s} i${i} to b${b} is lost`, failed);
            fault("fail", `the answer of b${b} to s${s} i${i} is lost`, (n) => {
              arrive(n);
              failed(n);
            });
            continue;
          }
          if (!this.call(st, s, i, b, true)) continue;
          const send = (n: State) => (n.src[s]!.fly[l] = this.call(n, s, i, b)!);
          step("progress", `s${s} i${i} calls b${b}`, send);
          fault("late", `s${s} i${i} calls b${b}, and a copy stays on its way`, (n) => n.late.push(structuredClone(send(n))));
        }
      for (let r = 0; r < rows; r++)
        for (let k = 0; k <= keys; k++)
          if (x.row[r] !== k)
            fault("mutate", `s${s} row ${r} gets key ${k || "none"}`, (n) => {
              const y = n.src[s]!;
              y.v++;
              for (const key of [y.row[r]!, k]) for (let i = 0; i < indexes; i++) if (key && n.on[i]) y.out[this.pair(i, r, key)] = y.v;
              y.row[r] = k;
            });
      if (x.page || x.job || x.fly.some((m) => m) || x.opening.some((o) => o)) fault("crash", `s${s} restarts`, (n) => this.boot(n.src[s]!));
      if (!x.snap) fault("snap", `a bookmark of s${s}`, (n) => (n.src[s]!.snap = durable(n.src[s]!)));
      for (const lose of [false, true])
        fault(lose ? "lose" : "restore", lose ? `s${s} loses its writes since the bookmark` : `s${s} is restored`, (n) => {
          const y = n.src[s]!;
          Object.assign(y, structuredClone(x.snap ?? durable(this.initial()[0]!.src[s]!)));
          this.crash(y);
          if (lose) y.lost = 1;
          else this.broken(n, s);
        });
      for (let i = 0; i < indexes; i++) {
        if (x.env[i]! < st.target[i]!) {
          step("progress", `s${s} runs the current version again`, (n) => {
            n.src[s]!.env = [...n.target];
            this.boot(n.src[s]!);
          });
          break;
        }
        if (st.on[i] && x.env[i]! > 1)
          fault("rollback", `s${s} runs the version before, for i${i}`, (n) => {
            n.src[s]!.env[i]!--;
            this.boot(n.src[s]!);
          });
      }
    });

    st.late.forEach((m, at) => {
      if (faults) step("fault", `the copy to b${m.b} of s${m.s} i${m.i} arrives`, (n) => void this.receive(n, n.late.splice(at, 1)[0]!));
    });

    st.buc.forEach((y, b) => {
      fault("wipe", `b${b} loses its data`, (n) => {
        // A walk that has not told it `ready` finds out by itself; else it is the operator's to build again.
        for (let i = 0; i < indexes; i++) if (n.on[i] && !n.need[i] && (!n.walk[i] || n.walk[i]!.sent & (1 << b))) n.need[i] = 1;
        n.buc[b] = { ix: y.ix.map(() => null), src: y.src.map(() => null), ent: y.ent.map(() => 0) };
      });
      for (let s = 0; s < sources; s++)
        if (y.src.some((h, at) => h && !h.gone && at % sources === s))
          fault("forget", `b${b} forgets s${s}`, (n) => {
            n.forgot[b * sources + s] = 1;
            n.buc[b]!.src.forEach((h, at) => {
              if (h && at % sources === s) Object.assign(h, { ep: h.ep + 1, nonce: n.fresh++, floor: h.ep + 1, more: 0, gone: 1 });
            });
          });
      if (this.void(y))
        step("progress", `b${b} sweeps`, (n) => {
          for (let i = 0; i < indexes; i++) for (let s = 0; s < sources; s++) if (y.src[this.held(i, s)]?.gone) {
            this.dropOf(n, i, s, b);
            // The limit of §3.8: a first opening in flight since before `forget` may meet a bucket that swept the source.
            n.late = n.late.filter((m) => m.b !== b || m.s !== s || m.i !== i || !m.open || m.was !== NONE);
          }
        });
      for (let i = 0; i < indexes; i++) {
        const upTo = st.drop[b * indexes + i]!;
        if (!upTo) continue;
        step("progress", `b${b} drops a page of i${i}`, (n) => {
          const ix = n.buc[b]!.ix[i];
          const over = () => void (n.drop[b * indexes + i] = 0);
          if (!ix || (ix.build > upTo && !this.has("drop-without-build"))) {
            // Nobody wants the index again, and its entries stay for good.
            if (ix && !n.on[i]) n.kept = 1;
            return over();
          }
          if (ix.ready) Object.assign(ix, { ready: 0, inc: n.fresh++ });
          const at = y.ent.findIndex((ep, e) => ep && Math.floor(e / (sources * rows * keys)) === i);
          if (at >= 0) return void (n.buc[b]!.ent[at] = 0);
          for (let s = 0; s < sources; s++) this.dropOf(n, i, s, b);
          n.buc[b]!.ix[i] = null;
          over();
        });
      }
    });

    for (let i = 0; i < indexes; i++) {
      const walk = st.walk[i];
      if (!walk) {
        if (st.need[i] === 1 && st.on[i]) step("progress", `a build of i${i} starts`, (n) => start(n, i));
        if (st.need[i] === 2)
          step("progress", `the build of i${i} is announced`, (n) => {
            n.need[i] = 0;
            this.announce(n, i);
          });
        continue;
      }
      for (let s = 0; s < sources; s++)
        if (!(walk.done & (1 << s)) && this.done(st.src[s]!, i) >= walk.build) step("progress", `the walk of i${i} finds s${s} done`, (n) => (n.walk[i]!.done |= 1 << s));
      if (walk.done !== (1 << sources) - 1 && !this.has("ready-without-the-walk")) continue;
      for (let b = 0; b < buckets; b++)
        if (!(walk.sent & (1 << b)))
          step("progress", `b${b} is told that i${i} is ready`, (n) => {
            const w = n.walk[i]!;
            const ix = n.buc[b]!.ix[i];
            if (!ix || (ix.inc !== w.inc[b] && !this.has("ready-after-wipe"))) {
              n.need[i] = 1;
              n.walk[i] = null;
              return;
            }
            ix.ready = Math.max(ix.ready, w.build);
            w.sent |= 1 << b;
            if (w.sent === (1 << buckets) - 1) n.walk[i] = null;
          });
    }
    for (let i = 0; i < indexes; i++) {
      if (!st.on[i]) {
        step("progress", `a version with i${i} again`, (n) => {
          n.on[i] = 1;
          // The limit of §3.7: a call in flight since before the removal may meet a bucket that dropped the index.
          n.late = n.late.filter((m) => m.i !== i);
          for (const y of n.buc) y.src.forEach((h, at) => h && Math.floor(at / sources) === i && (h.past = 1));
          for (const x of n.src) x.st[i] = x.row.some((k) => k) ? 0 : n.top[i]! + 1;
          start(n, i);
        });
        continue;
      }
      fault("build", `another build of i${i} starts`, (n) => start(n, i));
      fault("abort", `another build of i${i} is announced, and its deploy fails`, (n) => {
        n.top[i]!++;
        for (const y of n.buc) {
          const ix = (y.ix[i] ??= { inc: n.fresh++, build: 0, ready: 0 });
          ix.build = Math.max(ix.build, n.top[i]!);
        }
      });
      fault("remove", `a version without i${i}`, (n) => {
        n.on[i] = 0;
        n.need[i] = 0;
        n.top[i]!++;
        n.walk[i] = null;
        n.buc.forEach((y, b) => {
          const ix = y.ix[i];
          if (ix) Object.assign(ix, { ready: 0, inc: n.fresh++ });
          n.drop[b * indexes + i] = this.has("drop-up-to-the-live-build") ? n.target[i]! : n.top[i]!;
        });
        for (const x of n.src) {
          this.boot(x);
          x.st[i] = 0;
          if (x.job?.i === i) x.job = null;
          for (let b = 0; b < buckets; b++) x.lanes[this.lane(i, b)] = null;
          for (let r = 0; r < rows; r++) for (let k = 1; k <= keys; k++) x.out[this.pair(i, r, k)] = 0;
          for (let b = 0; b < buckets; b++) x.brk[this.lane(i, b)] = 0;
          // A bookmark from before the removal has the index; it is another question (§3.6).
          x.snap = null;
        }
      });
    }
    return out;
  }

  // ---- properties

  invariant(st: State): string | null {
    const { sources, indexes, rows, keys } = this.j;
    if (st.kept) return "9: a dropped index still has its entries, and nothing will delete them";
    for (let i = 0; i < indexes; i++) {
      for (let s = 0; s < sources; s++) {
        const x = st.src[s]!;
        for (let r = 0; r < rows; r++) {
          const k = x.row[r]!;
          if (!k) continue;
          const b = this.bucketOf(i, k);
          if (!this.complete(st.buc[b]!, i, 1) || this.valid(st.buc[b]!, i, s, r, k)) continue;
          if (!st.on[i]) return `4: b${b} says complete for i${i}, which no version keeps`;
          // Exception (a): the pair waits, and the bucket was not told of a backlog in a lane the shard still has.
          const h = st.buc[b]!.src[this.held(i, s)];
          const told = x.lanes[this.lane(i, b)] && h?.more && !h.past;
          if ((x.out[this.pair(i, r, k)] && !told) || x.brk[this.lane(i, b)] || x.lost || st.forgot[b * sources + s]) continue;
          return `4: b${b} says complete for i${i}, and row ${r} of s${s} is missing`;
        }
      }
    }
    // 8, where nothing but a build makes a shard send again: a call that says `more` makes nothing void that is still true.
    if (!this.j.budget.restore && !this.j.budget.lose && !this.j.budget.forget)
      for (let i = 0; i < indexes; i++)
        for (let s = 0; s < sources; s++)
          for (let r = 0; r < rows; r++) {
            const x = st.src[s]!;
            const k = x.row[r]!;
            if (!k || x.out[this.pair(i, r, k)]) continue;
            const b = this.bucketOf(i, k);
            const [h, ep] = [st.buc[b]!.src[this.held(i, s)], st.buc[b]!.ent[this.entry(i, s, r, k)]!];
            if (h?.more && ep && ep < h.floor) return `8: b${b} hides row ${r} of s${s} in i${i} while its resend still runs`;
          }
    if (!this.goal(st)) return null;
    for (let i = 0; i < indexes; i++) {
      for (let b = 0; b < this.j.buckets; b++) {
        // A shard that lost a lane with its writes cannot end what it told the bucket (§3.6: the next build does).
        if (!this.complete(st.buc[b]!, i, st.target[i]!) && !st.src.some((x) => x.lost)) return `7: at rest, and b${b} is not complete for i${i}`;
        for (let s = 0; s < sources; s++) {
          if (st.src[s]!.lost || st.forgot[b * sources + s] === 2) continue;
          for (let r = 0; r < rows; r++)
            for (let k = 1; k <= keys; k++) {
              const now = st.src[s]!.row[r] === k && this.at(b, k, i) && !st.forgot[b * sources + s];
              if (this.valid(st.buc[b]!, i, s, r, k) !== now) return `2: at rest, and b${b} ${now ? "misses" : "still has"} key ${k} of row ${r} of s${s} in i${i}`;
            }
        }
      }
    }
    return null;
  }
  /** At rest: nothing is left to do. */
  goal(st: State): boolean {
    return this.all(st, false).length === 0;
  }

  // ---- encoding

  /**
   * One byte per number, in a fixed order. Nonces are named by their first appearance. A source's epochs are only
   * compared, and a new one is above all, so their ranks say as much and stay finite.
   */
  canonical(st: State): { bytes: Uint8Array; rename: (label: string) => string } {
    const { sources, buckets, indexes, rows, keys } = this.j;
    const out: number[] = [];
    const put = (...x: number[]) => {
      for (const n of x) out.push(n);
    };
    const names = new Map<number, number>([[NONE, NONE]]);
    const name = (n: number) => {
      let x = names.get(n);
      if (x === undefined) names.set(n, (x = names.size));
      return x;
    };
    const ranks: number[][] = [];
    for (let at = 0; at < sources; at++) {
      const x = st.src[at]!;
      for (let i = 0; i < indexes; i++)
        for (let b = 0; b < buckets; b++) {
          const l = this.lane(i, b);
          const h = st.buc[b]!.src[this.held(i, at)];
          const used = new Set([0, x.lanes[l]?.ep ?? 0, x.snap?.lanes[l]?.ep ?? 0, x.fly[l]?.ep ?? 0, h?.ep ?? 0, h?.floor ?? 0]);
          for (const m of st.late) if (m.s === at && m.i === i && m.b === b) used.add(m.ep);
          for (let e = this.entry(i, at, 0, 1), n = rows * keys; n--; e++) used.add(st.buc[b]!.ent[e]!);
          ranks.push([...used].sort((c, d) => c - d));
        }
    }
    const rank = (at: number, l: number, ep: number) => ranks[at * indexes * buckets + l]!.indexOf(ep);
    const pairs = (x: Pair[]) => {
      put(x.length);
      for (const q of x) put(...q);
    };
    const msg = (m: Msg | null) => {
      if (!m) return put(0);
      put(1, m.s, m.i, m.b, m.open, rank(m.s, this.lane(m.i, m.b), m.ep), name(m.nonce), name(m.was), m.v, m.more, m.build, m.page);
      pairs(m.pairs);
    };
    const held = (x: Durable, at: number) => {
      put(x.v, ...x.row, ...x.out);
      x.lanes.forEach((l, n) => (l ? put(1, rank(at, n, l.ep), name(l.nonce), l.more, l.owed) : put(0)));
      put(...x.st);
      if (x.job) put(1, x.job.i + 1, x.job.b + 1, x.job.build, x.job.cur, x.job.open);
      else put(0);
    };
    st.src.forEach((x, at) => {
      held(x, at);
      put(...x.env, x.snap ? 1 : 0);
      if (x.snap) held(x.snap, at);
      for (const o of x.opening) if (o) put(1, name(o[0]), name(o[1]));
      else put(0);
      x.fly.forEach(msg);
      put(x.page ? 1 : 0);
      if (x.page) for (const q of x.page) pairs(q ?? []);
      put(...x.brk, x.lost);
    });
    st.buc.forEach((y, b) => {
      for (const ix of y.ix) if (ix) put(1, name(ix.inc), ix.build, ix.ready);
      else put(0);
      y.src.forEach((h, n) => {
        if (!h) return put(0);
        const [at, l] = [n % sources, this.lane(Math.floor(n / sources), b)];
        put(1, rank(at, l, h.ep), name(h.nonce), h.ver + 1, h.more, rank(at, l, h.floor), h.build, h.gone, h.past);
      });
      y.ent.forEach((ep, e) => {
        const n = Math.floor(e / (rows * keys));
        put(ep && rank(n % sources, this.lane(Math.floor(n / sources), b), ep));
      });
    });
    put(st.late.length);
    st.late.forEach(msg);
    put(...st.target, ...st.top, ...st.on, ...st.need);
    for (const w of st.walk) if (w) put(1, w.build, ...w.inc.map(name), w.done, w.sent);
    else put(0);
    put(...st.drop, ...st.forgot, st.kept, ...st.left, names.size);
    for (const n of out) if (!(n >= 0 && n < 256)) throw new Error(`${this.name}: ${n} does not fit a byte`);
    return { bytes: Uint8Array.from(out), rename: (l) => l };
  }
  decode(bytes: Uint8Array): State {
    const { sources, buckets, indexes, rows, keys } = this.j;
    let at = 0;
    const get = () => bytes[at++]!;
    const some = (n: number) => list(n, get);
    const lanes = indexes * buckets;
    const pairs = () => list(get(), (): Pair => [get(), get(), get()]);
    const msg = (): Msg | null => {
      if (!get()) return null;
      const [s, i, b, open, ep, nonce, was, v, more, build, page] = some(11) as [number, number, number, number, number, number, number, number, number, number, number];
      return { s, i, b, open, ep, nonce, was, v, more, build, page, pairs: pairs() };
    };
    const held = (): Durable => ({
      v: get(),
      row: some(rows),
      out: some(indexes * rows * keys),
      lanes: list(lanes, () => (get() ? { ep: get(), nonce: get(), more: get(), owed: get() } : null)),
      st: some(indexes),
      job: get() ? { i: get() - 1, b: get() - 1, build: get(), cur: get(), open: get() } : null,
    });
    return {
      src: list(sources, () => ({
        ...held(),
        env: some(indexes),
        snap: get() ? held() : null,
        opening: list(lanes, (): [number, number] | null => (get() ? [get(), get()] : null)),
        fly: list(lanes, msg),
        page: get()
          ? list(lanes, () => {
              const q = pairs();
              return q.length ? q : null;
            })
          : null,
        brk: some(lanes),
        lost: get(),
      })),
      buc: list(buckets, () => ({
        ix: list(indexes, () => (get() ? { inc: get(), build: get(), ready: get() } : null)),
        src: list(indexes * sources, () => (get() ? { ep: get(), nonce: get(), ver: get() - 1, more: get(), floor: get(), build: get(), gone: get(), past: get() } : null)),
        ent: some(indexes * sources * rows * keys),
      })),
      late: list(get(), () => msg()!),
      target: some(indexes),
      top: some(indexes),
      on: some(indexes),
      need: some(indexes),
      walk: list(indexes, () => (get() ? { build: get(), inc: some(buckets), done: get(), sent: get() } : null)),
      drop: some(buckets * indexes),
      forgot: some(buckets * sources),
      kept: get(),
      left: some(FAULTS.length),
      fresh: get(),
    };
  }
  show(st: State): string {
    const x = st.src.map((y) => JSON.stringify({ v: y.v, row: y.row, out: y.out, lanes: y.lanes, st: y.st, env: y.env, job: y.job, page: y.page, opening: y.opening, fly: y.fly.filter((m) => m), brk: y.brk, lost: y.lost }));
    return [...x, JSON.stringify({ buc: st.buc, late: st.late, walk: st.walk, need: st.need, target: st.target, on: st.on, drop: st.drop, forgot: st.forgot })].join("\n        ");
  }
}

type Reply = { why: "ok"; ep: number } | { why: "held"; nonce: number } | { why: "behind" } | { why: "unknown" };

const list = <T>(n: number, of: () => T): T[] => {
  const out: T[] = [];
  while (n--) out.push(of());
  return out;
};
const lanesOf = (l: Array<Lane | null>) => l.map((x) => x && { ...x });
const msgOf = (m: Msg | null) => m && { ...m, pairs: m.pairs.map((p): Pair => [...p]) };
const durable = (x: Durable): Durable => ({ v: x.v, row: [...x.row], out: [...x.out], lanes: lanesOf(x.lanes), st: [...x.st], job: x.job && { ...x.job } });
const clone = (s: State): State => ({
  src: s.src.map((x) => ({
    ...durable(x),
    env: [...x.env],
    snap: x.snap && durable(x.snap),
    opening: x.opening.map((o) => o && [o[0], o[1]]),
    fly: x.fly.map(msgOf),
    page: x.page && x.page.map((p) => p && p.map((q): Pair => [...q])),
    brk: [...x.brk],
    lost: x.lost,
  })),
  buc: s.buc.map((y) => ({ ix: y.ix.map((i) => i && { ...i }), src: y.src.map((h) => h && { ...h }), ent: [...y.ent] })),
  late: s.late.map((m) => msgOf(m)!),
  target: [...s.target],
  top: [...s.top],
  on: [...s.on],
  need: [...s.need],
  walk: s.walk.map((w) => w && { ...w, inc: [...w.inc] }),
  drop: [...s.drop],
  forgot: [...s.forgot],
  kept: s.kept,
  left: [...s.left],
  fresh: s.fresh,
});

export const run = (job: Job, bugs: readonly Bug[] = [], opts: { budget?: number; liveness?: boolean; timeLimitMs?: number } = {}): CheckStats =>
  check(new GidxModel(job, new Set(bugs)), { budget: opts.budget ?? 2_000_000, por: false, liveness: opts.liveness ?? true, ...(opts.timeLimitMs ? { timeLimitMs: opts.timeLimitMs } : {}) });
