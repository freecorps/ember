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
  "removal-up-to-the-live-build": "a removal has the live build's number, not one after every build that was announced",
  "number-given-twice": "a build takes a number that shards may be done with, as from a registry that went back",
  "ready-after-wipe": "`ready` is accepted by a bucket that lost its data since the build was announced",
  "remove-without-build": "a bucket removes an index without looking whether it is wanted again",
  "removal-keeps-inc": "a removal does not change `inc`, so that a `ready` from before it is accepted",
  "removal-unseen": "a deploy that has the index does not see that another one has removed it meanwhile",
  "old-calls-count": "a bucket takes a call that names a build from before the index was removed",
  "lookup-ignores-since": "a lookup of a version from before the index was removed can be complete",
  "held-back-drops-owed": "a version that holds the index back ends a lane's resend, and nothing owes it any more",
  "held-back-resent": "a lane of an index that is held back is resent, and given up again, without end",
  "epochs-start-at-one": "every new source starts at epoch 1, as one that was forgotten did",
  "resend-keeps-epochs": "a resend for a new build does not open the lanes anew",
  "job-widened-keeps-cursor": "a resend that ends takes the shard's build of now, not the one it began with",
  "closed-for-good": "a shard that lost the proof of an open layout never gets it again",
  "closed-is-no-break": "such a shard goes on where it was, once it has the proof again",
  "gap-unseen": "the walk does not see that a version without the index served since the build began",
  "gap-walked-again": "after such a version the walk begins again with the same build, not with a new one",
  "gap-without-a-number": "the build after such a version takes calls from before it, since no removal was recorded",
  "gap-keeps-ready": "the buckets that took `ready` before such a version came to light keep it",
  "new-shard-unseen": "`ready` only waits for the shards that were there when the walk began",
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
  /**
   * `settled`: the index is ready, the shards are empty. `added`: rows are there, and the index's first build starts.
   * `bookmarked`: settled, with row 0 delivered, and a bookmark of that.
   */
  start: "settled" | "added" | "bookmarked";
  /** The last `unborn` sources are created later (`born`). */
  unborn?: number;
  /** How often each of these can happen in a run. */
  budget: Partial<Record<Fault, number>>;
};
const FAULTS = ["mutate", "crash", "fail", "late", "snap", "restore", "lose", "wipe", "build", "rollback", "forget", "remove", "abort", "race", "close", "gap", "born"] as const;
export type Fault = (typeof FAULTS)[number];

type Pair = [row: number, key: number, present: number];
type Msg = { s: number; i: number; b: number; open: number; ep: number; nonce: number; was: number; v: number; more: number; build: number; pairs: Pair[]; page: number };
type Lane = { ep: number; nonce: number; more: number; owed: number };
/** `i` -1: the buckets of `open` (a bit each) are still to be opened. `b` -1: a resend to every bucket. */
type Resend = { i: number; b: number; build: number; cur: number; open: number };
/**
 * What a restore brings back. `out`: the version, 0 for none. `st`: the build done, 0 = owed. `since`: the env's build when
 * the lanes were last forgotten. `has`: whether the schema it was migrated to has the index.
 */
type Durable = { v: number; row: number[]; out: number[]; lanes: Array<Lane | null>; st: number[]; since: number[]; has: number[]; job: Resend | null };
type Source = Durable & {
  /** The version that it runs: its build per index (0: held back), and whether it has the index. */
  env: number[];
  on: number[];
  snap: Durable | null;
  /** 1: it has no proof that the layout is open, so it records and sends nothing, but knows that its history broke (§3.2). */
  closed: number;
  /** In memory: openings under way (`[nonce, was]`), calls in flight, the page's pairs per lane. */
  opening: Array<[number, number] | null>;
  fly: Array<Msg | null>;
  page: Array<Pair[] | null> | null;
  /** For the invariants. `brk`: lanes whose bucket has not heard that the history broke. `lost`: writes went missing, and
   * the last number given to the index by then, plus 1 (0: nothing is lost). A later build repairs it. */
  brk: number[];
  lost: number[];
  /** 1: it runs, or was created by, a version without the index that the CLI did not put there. */
  gap: number[];
};
/** `gone`: forgotten, to be swept. */
type Held = { ep: number; nonce: number; ver: number; more: number; floor: number; build: number; gone: number };
/** `seq`: the last number of a source, by lane: the code has one for all, and a lane's own is where numbers are closest. */
type Bucket = { ix: Array<{ inc: number; build: number; ready: number; since: number } | null>; src: Array<Held | null>; seq: number[]; ent: number[] };
export type State = {
  src: Source[];
  buc: Bucket[];
  late: Msg[];
  /** Per index: the build wanted; whether the schema has it; whether an operator has to start a build. */
  target: number[];
  /** Per index: the last number the registry gave: to a build, also one whose deploy failed, or to a removal (`cut`). */
  top: number[];
  cut: number[];
  on: number[];
  need: number[];
  /** `known`: the sources there were when it began. */
  walk: Array<{ build: number; inc: number[]; done: number; sent: number; known: number } | null>;
  /** Per index: a version without it has served since its last build began, and the CLI has not dealt with that. */
  gone: number[];
  born: number[];
  /** Removals that a bucket was not told of yet: per bucket and index, the number (0: none). */
  drop: number[];
  /**
   * Per bucket and source as `src`: an operator told the bucket to forget it, and no call of the shard was accepted since.
   * 2: a late first opening has made a source of it, which nobody takes back until then (the limit of §3.8).
   */
  forgot: number[];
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
    const { sources, buckets, indexes, rows, keys, start, budget, unborn = 0 } = this.j;
    const zeros = (n: number) => new Array<number>(n).fill(0);
    const nulls = <T>(n: number) => new Array<T | null>(n).fill(null);
    const added = start === "added";
    const source = (): Source => ({
      v: 0,
      row: Array.from({ length: rows }, (_, r) => (added ? (r % keys) + 1 : 0)),
      out: zeros(indexes * rows * keys),
      lanes: nulls(indexes * buckets),
      st: Array.from({ length: indexes }, () => (added ? 0 : 1)),
      since: Array.from({ length: indexes }, () => (added ? 0 : 1)),
      has: Array.from({ length: indexes }, () => 1),
      job: null,
      env: Array.from({ length: indexes }, () => (added ? 0 : 1)),
      on: Array.from({ length: indexes }, () => 1),
      snap: null,
      closed: 0,
      opening: nulls(indexes * buckets),
      fly: nulls(indexes * buckets),
      page: null,
      brk: zeros(indexes * buckets),
      lost: zeros(indexes),
      gap: zeros(indexes),
    });
    let fresh = 1;
    const bucket = (): Bucket => ({
      ix: Array.from({ length: indexes }, () => (added ? null : { inc: fresh++, build: 1, ready: 1, since: 0 })),
      src: nulls(indexes * sources),
      seq: zeros(indexes * sources),
      ent: zeros(indexes * sources * rows * keys),
    });
    const s: State = {
      src: Array.from({ length: sources }, source),
      buc: Array.from({ length: buckets }, bucket),
      late: [],
      target: Array.from({ length: indexes }, () => (added ? 0 : 1)),
      top: Array.from({ length: indexes }, () => (added ? 0 : 1)),
      cut: zeros(indexes),
      on: Array.from({ length: indexes }, () => 1),
      // The first version holds the index back, since its buckets have not heard of it: the build follows.
      need: Array.from({ length: indexes }, () => (added ? 1 : 0)),
      walk: nulls(indexes),
      gone: zeros(indexes),
      born: Array.from({ length: sources }, (_, at) => (at < sources - unborn ? 1 : 0)),
      drop: zeros(buckets * indexes),
      forgot: zeros(buckets * indexes * sources),
      left: FAULTS.map((f) => budget[f] ?? 0),
      fresh: 0,
    };
    s.fresh = fresh;
    s.src.forEach((x, at) => !s.born[at] && [x.row, x.env, x.on, x.has, x.st, x.since].forEach((of) => of.fill(0)));
    if (start === "bookmarked")
      s.src.forEach((x, at) => {
        [x.v, x.row[0]] = [1, 1];
        for (let i = 0; i < indexes; i++) {
          const y = s.buc[this.bucketOf(i, 1)]!;
          const nonce = s.fresh++;
          x.lanes[this.lane(i, this.bucketOf(i, 1))] = { ep: 1, nonce, more: 0, owed: 0 };
          y.src[this.held(i, at)] = { ep: 1, nonce, ver: 1, more: 0, floor: 1, build: 1, gone: 0 };
          y.seq[this.held(i, at)] = 1;
          y.ent[this.entry(i, at, 0, 1)] = 1;
        }
        x.snap = durable(x);
      });
    return [s];
  }

  /** Each bucket hears of the build before any shard can (the deploy comes after), and says its `inc`. */
  private announce(st: State, i: number, cut = st.cut[i]!) {
    const build = st.target[i]!;
    const since = cut && !this.has("old-calls-count") ? cut + 1 : 0;
    const inc = st.buc.map((y) => {
      const ix = (y.ix[i] ??= { inc: st.fresh++, build: 0, ready: 0, since: 0 });
      ix.build = Math.max(ix.build, build);
      if (since > ix.since) Object.assign(ix, { since, ready: 0, inc: st.fresh++ });
      return ix.inc;
    });
    st.walk[i] = { build, inc, done: 0, sent: 0, known: this.there(st) };
  }
  private there(st: State): number {
    return st.born.reduce((m, b, s) => m | (b << s), 0);
  }
  /**
   * What `s` writes under a version without index `i` is recorded nowhere, and nobody told the buckets. Before the walk gives
   * `ready` the CLI has to see that; a bucket that has it answers without those writes until a command looks (exception (c)).
   */
  private without(st: State, s: number, i: number) {
    const [x, w] = [st.src[s]!, st.walk[i]];
    x.on[i] = 0;
    this.boot(x);
    x.gap[i] = 1;
    const seen = w && !w.sent;
    x.lost[i] = seen ? w.build : st.top[i]! + 1;
  }

  // ---- the shard (GidxSource)

  private crash(x: Source) {
    x.opening.fill(null);
    x.fly.fill(null);
    x.page = null;
  }
  /** The isolate starts, and its version migrates the shard to its schema (`migrated`). */
  private boot(x: Source) {
    this.crash(x);
    if (this.has("boot-drops-job")) x.job = null;
    for (let i = 0; i < this.j.indexes; i++) {
      if (x.has[i] === x.on[i]) continue;
      x.has[i] = x.on[i]!;
      const empty = !x.row.some((k) => k);
      x.st[i] = x.on[i] && empty ? x.env[i]! : 0;
      x.since[i] = x.on[i] ? x.env[i]! : 0;
      if (!x.gap[i]) x.lost[i] = 0;
      x.gap[i] = 0;
      if (x.job?.i === i) x.job = null;
      for (let b = 0; b < this.j.buckets; b++) {
        x.lanes[this.lane(i, b)] = null;
        // What a restore still has to open stays open.
        x.brk[this.lane(i, b)] = x.on[i] && x.job && x.job.open & (1 << b) ? 1 : 0;
      }
      for (let r = 0; r < this.j.rows; r++) for (let k = 1; k <= this.j.keys; k++) x.out[this.pair(i, r, k)] = 0;
    }
  }
  /** §3.6's rule. */
  private broken(st: State, s: number) {
    const x = st.src[s]!;
    const known = x.lanes.map((l) => l !== null);
    x.lanes.fill(null);
    x.st.fill(0);
    x.since = x.has.map((h, i) => (h ? x.env[i]! : 0));
    let open = (1 << this.j.buckets) - 1;
    if (this.has("restore-known-buckets-only")) {
      open = 0;
      known.forEach((k, l) => k && (open |= 1 << (l % this.j.buckets)));
    }
    x.job = open ? { i: -1, b: -1, build: 0, cur: 0, open } : null;
    this.crash(x);
    x.brk.fill(1);
    x.lost.fill(0);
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
    // A bucket that has refused this version waits for the next one: the lane backs off.
    if (!x.on[i] || !x.env[i] || x.fly[l] || x.env[i]! < (st.buc[b]!.ix[i]?.since ?? 0)) return null;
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
  private answer(st: State, m: Msg, r: Exclude<Reply, { why: "old" }>) {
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
  private startable(x: Source): Resend | null {
    if (x.job) return x.job.i >= 0 && x.env[x.job.i] ? x.job : null;
    return this.nextJob(x);
  }
  private nextJob(x: Source): Resend | null {
    for (let i = 0; i < this.j.indexes; i++) if (x.on[i] && x.st[i]! < x.env[i]!) return { i, b: -1, build: x.env[i]!, cur: 0, open: 0 };
    const l = x.lanes.findIndex((y, at) => y?.owed === 1 && (x.env[Math.floor(at / this.j.buckets)]! > 0 || this.has("held-back-resent")));
    return l < 0 ? null : { i: Math.floor(l / this.j.buckets), b: l % this.j.buckets, build: 0, cur: 0, open: 0 };
  }
  /** A resend of an index that this version holds back: the next step ends it, and a lane's is owed again. */
  private heldBack(x: Source): boolean {
    return x.job !== null && x.job.i >= 0 && !x.env[x.job.i];
  }
  private resend(x: Source) {
    if (this.heldBack(x)) {
      if (x.job!.b !== -1 && !this.has("held-back-drops-owed")) x.lanes[this.lane(x.job!.i, x.job!.b)]!.owed = 1;
      // In the code the next one starts at once. Apart, so that the checker, which skips a step that changes nothing, sees a loop.
      x.job = null;
      return;
    }
    const job = this.startable(x)!;
    if (!x.job) {
      x.job = { ...job };
      for (let b = 0; b < this.j.buckets; b++) {
        if (job.b !== -1 && job.b !== b) continue;
        const l = this.lane(job.i, b);
        const lane = x.lanes[l];
        if (!lane) continue;
        lane.owed = 0;
        // Not when every lane is newer than what the resend is for.
        if (job.b === -1 && !this.has("resend-keeps-epochs") && (x.st[job.i] || x.since[job.i] !== job.build)) {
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
    if (!x.on[i] || x.closed) return 0;
    if (this.has("owed-says-done")) return x.env[i]!;
    if (x.job?.i === -1) return 0;
    if (!this.has("done-with-a-closed-lane")) for (let b = 0; b < this.j.buckets; b++) if (x.lanes[this.lane(i, b)]?.ep === 0) return 0;
    return x.st[i]!;
  }

  // ---- the bucket (GidxBucket)

  private receive(st: State, m: Msg): Reply {
    const y = st.buc[m.b]!;
    if (m.build < (y.ix[m.i]?.since ?? 0)) return { why: "old" };
    const at = this.held(m.i, m.s);
    let h = y.src[at] ? { ...y.src[at]! } : null;
    const outside = this.has("page-outside-the-lane") && m.page > 0;
    if (!m.open) {
      if (!h) return { why: "unknown" };
      if (h.ep !== m.ep || (h.nonce !== m.nonce && !this.has("nonce-not-checked"))) return { why: "behind" };
    } else if (h?.nonce !== m.nonce) {
      const holds = h?.nonce ?? NONE;
      if (holds !== m.was && !this.has("late-opening-accepted") && !(holds === NONE && this.has("opening-on-none"))) return { why: "held", nonce: holds };
      if (h) h = { ...h, ep: h.ep + 1, nonce: m.nonce, ver: -1, more: 1, gone: 0 };
    }
    if (h && !outside && !this.has("no-mark") && (m.v < h.ver || (this.has("mark-strict") && m.v === h.ver))) return { why: "behind" };
    const ix = (y.ix[m.i] ??= { inc: st.fresh++, build: m.build, ready: 0, since: 0 });
    ix.build = Math.max(ix.build, m.build);
    h ??= { ep: this.has("epochs-start-at-one") ? 1 : ++y.seq[at]!, nonce: m.nonce, ver: -1, more: 1, floor: 0, build: 0, gone: 0 };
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
    if (!ix || ix.ready < build || (build < ix.since && !this.has("lookup-ignores-since"))) return false;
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
    const current = (n: State, s: number) => {
      const x = n.src[s]!;
      x.env = [...n.target];
      x.on = [...n.on];
      this.boot(x);
    };
    /** Every shard runs the version with the index whose build is `target`. */
    const deploy = (n: State, i: number) => {
      n.on[i] = 1;
      n.need[i] = 0;
      for (let s = 0; s < sources; s++) if (n.born[s]) current(n, s);
    };
    const start = (n: State, i: number) => {
      // What a version without the index did is a removal that nobody recorded.
      if (n.gone[i] && !this.has("gap-without-a-number")) n.cut[i] = ++n.top[i]!;
      n.gone[i] = 0;
      if (!this.has("number-given-twice")) n.target[i] = ++n.top[i]!;
      if (this.has("announce-after-the-deploy")) {
        deploy(n, i);
        n.need[i] = 2;
        return;
      }
      this.announce(n, i);
      deploy(n, i);
    };

    st.src.forEach((x, s) => {
      if (!st.born[s]) {
        if (st.walk.some((w) => w && !w.sent))
          fault("born", `s${s} is created, by a version without the index`, (n) => {
            n.born[s] = 1;
            for (let i = 0; i < indexes; i++) this.without(n, s, i);
          });
        return;
      }
      if (x.closed && !this.has("closed-for-good"))
        step("progress", `s${s} hears that the layout is open`, (n) => {
          n.src[s]!.closed = 0;
          if (!this.has("closed-is-no-break")) this.broken(n, s);
        });
      if (x.job?.i === -1 && !x.closed)
        for (let b = 0; b < buckets; b++)
          if (x.job.open & (1 << b))
            step("progress", `s${s} opens b${b} anew`, (n) => {
              const y = n.src[s]!;
              for (let i = 0; i < indexes; i++) if (y.on[i]) y.lanes[this.lane(i, b)] ??= { ep: 0, nonce: NONE, more: 0, owed: 0 };
              y.job!.open &= ~(1 << b);
              if (!y.job!.open) y.job = null;
            });
      if (!x.closed && !x.page && (this.startable(x) || this.heldBack(x))) step("progress", `s${s} reads a page`, (n) => this.resend(n.src[s]!));
      for (let i = 0; i < indexes; i++)
        for (let b = 0; b < buckets; b++) {
          const l = this.lane(i, b);
          const m = x.fly[l];
          if (m) {
            const arrive = (n: State) => {
              const reply = this.receive(n, n.src[s]!.fly[l]!);
              if (reply.why === "ok") n.forgot[b * indexes * sources + this.held(i, s)] = 0;
              return reply;
            };
            const failed = (n: State) => {
              n.src[s]!.fly[l] = null;
              n.src[s]!.lanes[l] ??= { ep: 0, nonce: NONE, more: 0, owed: 0 };
            };
            step("progress", `b${b} answers s${s} i${i}`, (n) => {
              const reply = arrive(n);
              if (reply.why === "old") failed(n);
              else this.answer(n, n.src[s]!.fly[l]!, reply);
            });
            fault("fail", `the call of s${s} i${i} to b${b} is lost`, failed);
            fault("fail", `the answer of b${b} to s${s} i${i} is lost`, (n) => {
              arrive(n);
              failed(n);
            });
            continue;
          }
          if (x.closed || !this.call(st, s, i, b, true)) continue;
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
              for (const key of [y.row[r]!, k]) for (let i = 0; i < indexes; i++) if (key && y.on[i] && !y.closed) y.out[this.pair(i, r, key)] = y.v;
              y.row[r] = k;
            });
      if (x.page || x.job || x.fly.some((m) => m) || x.opening.some((o) => o)) fault("crash", `s${s} restarts`, (n) => this.boot(n.src[s]!));
      if (!x.snap) fault("snap", `a bookmark of s${s}`, (n) => (n.src[s]!.snap = durable(n.src[s]!)));
      for (const lose of [false, true])
        fault(lose ? "lose" : "restore", lose ? `s${s} loses its writes since the bookmark` : `s${s} is restored`, (n) => {
          const y = n.src[s]!;
          Object.assign(y, durable(x.snap ?? this.initial()[0]!.src[s]!));
          this.crash(y);
          if (lose) y.lost = n.top.map((t) => t + 1);
          else this.broken(n, s);
          this.boot(y);
        });
      // Restored to before `open` or before it registered; or a version without the layout's secret, or with another one.
      if (!x.closed)
        for (const back of [true, false])
          fault("close", `s${s} ${back ? "is restored, and" : "starts, and"} has no proof of an open layout`, (n) => {
            const y = n.src[s]!;
            if (back) Object.assign(y, durable(x.snap ?? this.initial()[0]!.src[s]!));
            this.boot(y);
            y.closed = 1;
            y.brk.fill(1);
          });
      for (let i = 0; i < indexes; i++) {
        if (x.env[i] !== st.target[i] || x.on[i] !== st.on[i]) {
          step("progress", `s${s} runs the current version`, (n) => current(n, s));
          break;
        }
        if (st.on[i])
          fault("gap", `s${s} runs a version without i${i}, outside the CLI`, (n) => {
            this.without(n, s, i);
            n.gone[i] = 1;
          });
        // Also to one from before the index was removed, and to one that holds it back (0).
        if (st.on[i] && x.env[i])
          fault("rollback", `s${s} runs the version before, for i${i}`, (n) => {
            n.src[s]!.env[i]!--;
            this.boot(n.src[s]!);
          });
      }
    });

    st.late.forEach((m, at) => {
      if (faults) step("fault", `the copy to b${m.b} of s${m.s} i${m.i} arrives`, (n) => {
        n.late.splice(at, 1);
        const lane = m.b * indexes * sources + this.held(m.i, m.s);
        const none = !n.buc[m.b]!.src[this.held(m.i, m.s)];
        if (this.receive(n, m).why === "ok" && none && m.was === NONE && n.forgot[lane]) n.forgot[lane] = 2;
      });
    });

    st.buc.forEach((y, b) => {
      fault("wipe", `b${b} loses its data`, (n) => {
        // A walk that has not told it `ready` finds out by itself; else it is the operator's to build again.
        for (let i = 0; i < indexes; i++) if (n.on[i] && !n.need[i] && (!n.walk[i] || n.walk[i]!.sent & (1 << b))) n.need[i] = 1;
        n.buc[b] = { ix: y.ix.map(() => null), src: y.src.map(() => null), seq: y.seq.map(() => 0), ent: y.ent.map(() => 0) };
      });
      for (let s = 0; s < sources; s++)
        if (y.src.some((h, at) => h && !h.gone && at % sources === s))
          fault("forget", `b${b} forgets s${s}`, (n) => {
            n.buc[b]!.src.forEach((h, at) => {
              if (!h || at % sources !== s) return;
              n.forgot[b * indexes * sources + at] = 1;
              Object.assign(h, { ep: h.ep + 1, nonce: n.fresh++, floor: h.ep + 1, more: 0, gone: 1 });
            });
          });
      if (this.void(y))
        step("progress", `b${b} sweeps`, (n) => {
          for (let i = 0; i < indexes; i++) for (let s = 0; s < sources; s++) if (y.src[this.held(i, s)]?.gone) {
            this.dropOf(n, i, s, b);
          }
        });
      for (let i = 0; i < indexes; i++) {
        const upTo = st.drop[b * indexes + i]!;
        if (!upTo) continue;
        step("progress", `b${b} removes i${i}`, (n) => {
          const ix = n.buc[b]!.ix[i];
          n.drop[b * indexes + i] = 0;
          if (ix && Math.max(ix.build, ix.since) > upTo && !this.has("remove-without-build")) return;
          for (let s = 0; s < sources; s++) this.dropOf(n, i, s, b);
          n.buc[b]!.ix[i] = { inc: n.fresh++, build: 0, ready: 0, since: this.has("old-calls-count") ? 0 : upTo + 1 };
        });
      }
    });

    for (let i = 0; i < indexes; i++) {
      const walk = st.walk[i];
      // During the walk as well as after it: the buckets refuse a build before the removal, so the walk may never end.
      if (st.on[i] && !st.need[i] && st.cut[i]! > st.target[i]! && !this.has("removal-unseen"))
        step("progress", `the deploy sees that i${i} was removed after its number`, (n) => {
          n.need[i] = 1;
          n.walk[i] = null;
        });
      // Before the first `ready`, or by a later run or deploy: also when some buckets have it already, or all.
      if (st.on[i] && st.gone[i] && !this.has("gap-unseen"))
        step("progress", `it comes to light that a version without i${i} served`, (n) => {
          n.gone[i] = 0;
          if (this.has("gap-walked-again") && n.walk[i]) return void (n.walk[i]!.done = 0);
          n.need[i] = 1;
          n.walk[i] = null;
          // A removal that nobody recorded.
          if (!this.has("gap-without-a-number")) n.cut[i] = ++n.top[i]!;
          for (const x of n.src) if (x.lost[i]) x.lost[i] = Math.min(x.lost[i]!, n.target[i]!);
          if (!this.has("gap-keeps-ready")) for (const y of n.buc) if (y.ix[i]) Object.assign(y.ix[i]!, { ready: 0, inc: n.fresh++ });
        });
      if (!walk) {
        if (st.need[i] === 1 && st.on[i]) step("progress", `a build of i${i} starts`, (n) => start(n, i));
        if (st.need[i] === 2)
          step("progress", `the build of i${i} is announced`, (n) => {
            n.need[i] = 0;
            this.announce(n, i);
          });
        continue;
      }
      if (st.gone[i] && !walk.sent && !this.has("gap-unseen")) continue;
      for (let s = 0; s < sources; s++)
        if (st.born[s] && !(walk.done & (1 << s)) && this.done(st.src[s]!, i) >= walk.build) step("progress", `the walk of i${i} finds s${s} done`, (n) => (n.walk[i]!.done |= 1 << s));
      const all = this.has("new-shard-unseen") ? walk.known : this.there(st);
      if ((walk.done & all) !== all && !this.has("ready-without-the-walk")) continue;
      for (let b = 0; b < buckets; b++)
        if (!(walk.sent & (1 << b)))
          step("progress", `b${b} is told that i${i} is ready`, (n) => {
            const w = n.walk[i]!;
            const ix = n.buc[b]!.ix[i];
            if (!ix || ix.since > w.build || (ix.inc !== w.inc[b] && !this.has("ready-after-wipe"))) {
              n.need[i] = n.on[i]!;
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
        step("progress", `a version with i${i} again`, (n) => start(n, i));
        // The other of two deploys: its number is the one before the removal's, and it lands after it.
        fault("race", `a deploy with i${i} that began before the removal lands`, (n) => {
          n.target[i] = n.cut[i]! - 1;
          // A bucket that has removed the index names a higher number, and the deploy starts again with one.
          if (n.buc.some((y) => (y.ix[i]?.since ?? 0) > n.target[i]!)) return start(n, i);
          this.announce(n, i, 0);
          deploy(n, i);
        });
        continue;
      }
      if (st.target[i]) fault("build", `another build of i${i} starts`, (n) => start(n, i));
      fault("abort", `another build of i${i} is announced, and its deploy fails`, (n) => {
        n.top[i]!++;
        for (const y of n.buc) {
          const ix = (y.ix[i] ??= { inc: n.fresh++, build: 0, ready: 0, since: 0 });
          ix.build = Math.max(ix.build, n.top[i]!);
        }
      });
      // A shard goes on with the version before until its step to the current one: it may sleep through all of this.
      fault("remove", `a version without i${i}`, (n) => {
        n.on[i] = 0;
        n.need[i] = n.gone[i] = 0;
        // Its `ready` may be on its way.
        if (n.walk[i]?.done !== this.there(n)) n.walk[i] = null;
        const live = n.target[i]!;
        // One number is taken by another deploy just before.
        n.top[i]! += this.j.budget.race ? 2 : 1;
        n.cut[i] = n.top[i]!;
        n.target[i] = 0;
        n.buc.forEach((y, b) => {
          const ix = y.ix[i];
          if (ix) Object.assign(ix, { ready: 0, inc: this.has("removal-keeps-inc") ? ix.inc : n.fresh++ });
          n.drop[b * indexes + i] = this.has("removal-up-to-the-live-build") ? live : n.top[i]!;
        });
      });
    }
    return out;
  }

  // ---- properties

  invariant(st: State): string | null {
    const { sources, buckets, indexes, rows, keys } = this.j;
    const lost = (s: number, i: number, b: number) => (st.buc[b]!.ix[i]?.ready ?? 0) < st.src[s]!.lost[i]!;
    for (let i = 0; i < indexes; i++) {
      // A bucket that lost its data has also lost what it knew of a removal.
      if (!st.on[i] && !this.j.budget.wipe)
        for (let b = 0; b < buckets; b++) if (!st.drop[b * indexes + i] && st.buc[b]!.src.some((h, at) => h && Math.floor(at / sources) === i)) return `9: b${b} still has something of i${i}, which was removed`;
      for (let s = 0; s < sources; s++) {
        const x = st.src[s]!;
        for (let r = 0; r < rows; r++) {
          const k = x.row[r]!;
          if (!k) continue;
          const b = this.bucketOf(i, k);
          const since = st.buc[b]!.ix[i]?.since ?? 0;
          // Lookups of the lowest build, and of the lowest that the bucket still accepts.
          const ask = [1, since].filter((build) => build && this.complete(st.buc[b]!, i, build));
          if (!ask.length || this.valid(st.buc[b]!, i, s, r, k)) continue;
          if (!st.on[i]) return `4: b${b} says complete for i${i}, which no version keeps`;
          // Exception (a): the pair waits, and the bucket was not told of a backlog in a lane the shard still has.
          const h = st.buc[b]!.src[this.held(i, s)];
          // By this history of the lane: not before the index was removed, nor by writes that are lost.
          const told = x.lanes[this.lane(i, b)] && h?.more && h.build > st.cut[i]! && !x.lost[i];
          // A shard whose version the bucket refuses, or that holds the index back, tells it nothing. A lookup of that same
          // version must not be complete; one of a later version is exception (c), a rollback made outside the CLI.
          const refused = x.env[i]! < Math.max(1, since);
          if ((x.out[this.pair(i, r, k)] && (refused ? ask.every((build) => build > x.env[i]!) : !told)) || x.brk[this.lane(i, b)] || lost(s, i, b) || st.forgot[b * indexes * sources + this.held(i, s)]) continue;
          return `4: b${b} says complete for i${i}, and row ${r} of s${s} is missing`;
        }
      }
    }
    // 8, where nothing but a build makes a shard send again: a call that says `more` makes nothing void that is still true.
    if (!this.j.budget.restore && !this.j.budget.close && !this.j.budget.lose && !this.j.budget.forget && !this.j.budget.gap)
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
        const forgot = (s: number) => st.forgot[b * indexes * sources + this.held(i, s)]!;
        if (!this.complete(st.buc[b]!, i, st.target[i]!) && !st.src.some((_, s) => lost(s, i, b) || forgot(s) === 2)) return `7: at rest, and b${b} is not complete for i${i}`;
        for (let s = 0; s < sources; s++) {
          if (lost(s, i, b) || forgot(s) === 2) continue;
          for (let r = 0; r < rows; r++)
            for (let k = 1; k <= keys; k++) {
              const now = st.src[s]!.row[r] === k && this.at(b, k, i) && !forgot(s);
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
          const used = new Set([0, x.lanes[l]?.ep ?? 0, x.snap?.lanes[l]?.ep ?? 0, x.fly[l]?.ep ?? 0, h?.ep ?? 0, h?.floor ?? 0, st.buc[b]!.seq[this.held(i, at)]!]);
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
      put(...x.st, ...x.since, ...x.has);
      if (x.job) put(1, x.job.i + 1, x.job.b + 1, x.job.build, x.job.cur, x.job.open);
      else put(0);
    };
    st.src.forEach((x, at) => {
      held(x, at);
      put(...x.env, ...x.on, x.closed, x.snap ? 1 : 0);
      if (x.snap) held(x.snap, at);
      for (const o of x.opening) if (o) put(1, name(o[0]), name(o[1]));
      else put(0);
      x.fly.forEach(msg);
      put(x.page ? 1 : 0);
      if (x.page) for (const q of x.page) pairs(q ?? []);
      put(...x.brk, ...x.lost, ...x.gap);
    });
    st.buc.forEach((y, b) => {
      for (const ix of y.ix) if (ix) put(1, name(ix.inc), ix.build, ix.ready, ix.since);
      else put(0);
      y.src.forEach((h, n) => {
        const [at, l] = [n % sources, this.lane(Math.floor(n / sources), b)];
        put(rank(at, l, y.seq[n]!));
        if (!h) return put(0);
        put(1, rank(at, l, h.ep), name(h.nonce), h.ver + 1, h.more, rank(at, l, h.floor), h.build, h.gone);
      });
      y.ent.forEach((ep, e) => {
        const n = Math.floor(e / (rows * keys));
        put(ep && rank(n % sources, this.lane(Math.floor(n / sources), b), ep));
      });
    });
    put(st.late.length);
    st.late.forEach(msg);
    put(...st.target, ...st.top, ...st.cut, ...st.on, ...st.need);
    put(...st.born, ...st.gone);
    for (const w of st.walk) if (w) put(1, w.build, ...w.inc.map(name), w.done, w.sent, w.known);
    else put(0);
    put(...st.drop, ...st.forgot, ...st.left, names.size);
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
      since: some(indexes),
      has: some(indexes),
      job: get() ? { i: get() - 1, b: get() - 1, build: get(), cur: get(), open: get() } : null,
    });
    return {
      src: list(sources, () => ({
        ...held(),
        env: some(indexes),
        on: some(indexes),
        closed: get(),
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
        lost: some(indexes),
        gap: some(indexes),
      })),
      buc: list(buckets, () => {
        const seq: number[] = [];
        return {
          ix: list(indexes, () => (get() ? { inc: get(), build: get(), ready: get(), since: get() } : null)),
          src: list(indexes * sources, () => {
            seq.push(get());
            return get() ? { ep: get(), nonce: get(), ver: get() - 1, more: get(), floor: get(), build: get(), gone: get() } : null;
          }),
          seq,
          ent: some(indexes * sources * rows * keys),
        };
      }),
      late: list(get(), () => msg()!),
      target: some(indexes),
      top: some(indexes),
      cut: some(indexes),
      on: some(indexes),
      need: some(indexes),
      born: some(sources),
      gone: some(indexes),
      walk: list(indexes, () => (get() ? { build: get(), inc: some(buckets), done: get(), sent: get(), known: get() } : null)),
      drop: some(buckets * indexes),
      forgot: some(buckets * indexes * sources),
      left: some(FAULTS.length),
      fresh: get(),
    };
  }
  show(st: State): string {
    const x = st.src.map((y) => JSON.stringify({ v: y.v, row: y.row, out: y.out, lanes: y.lanes, st: y.st, since: y.since, has: y.has, env: y.env, on: y.on, closed: y.closed, job: y.job, page: y.page, opening: y.opening, fly: y.fly.filter((m) => m), brk: y.brk, lost: y.lost, gap: y.gap }));
    return [...x, JSON.stringify({ buc: st.buc, late: st.late, walk: st.walk, need: st.need, target: st.target, cut: st.cut, on: st.on, drop: st.drop, forgot: st.forgot })].join("\n        ");
  }
}

type Reply = { why: "ok"; ep: number } | { why: "held"; nonce: number } | { why: "behind" } | { why: "unknown" } | { why: "old" };

const list = <T>(n: number, of: () => T): T[] => {
  const out: T[] = [];
  while (n--) out.push(of());
  return out;
};
const lanesOf = (l: Array<Lane | null>) => l.map((x) => x && { ...x });
const msgOf = (m: Msg | null) => m && { ...m, pairs: m.pairs.map((p): Pair => [...p]) };
const durable = (x: Durable): Durable => ({ v: x.v, row: [...x.row], out: [...x.out], lanes: lanesOf(x.lanes), st: [...x.st], since: [...x.since], has: [...x.has], job: x.job && { ...x.job } });
const clone = (s: State): State => ({
  src: s.src.map((x) => ({
    ...durable(x),
    env: [...x.env],
    on: [...x.on],
    closed: x.closed,
    snap: x.snap && durable(x.snap),
    opening: x.opening.map((o) => o && [o[0], o[1]]),
    fly: x.fly.map(msgOf),
    page: x.page && x.page.map((p) => p && p.map((q): Pair => [...q])),
    brk: [...x.brk],
    lost: [...x.lost],
    gap: [...x.gap],
  })),
  buc: s.buc.map((y) => ({ ix: y.ix.map((i) => i && { ...i }), src: y.src.map((h) => h && { ...h }), seq: [...y.seq], ent: [...y.ent] })),
  late: s.late.map((m) => msgOf(m)!),
  target: [...s.target],
  top: [...s.top],
  cut: [...s.cut],
  on: [...s.on],
  need: [...s.need],
  born: [...s.born],
  gone: [...s.gone],
  walk: s.walk.map((w) => w && { ...w, inc: [...w.inc] }),
  drop: [...s.drop],
  forgot: [...s.forgot],
  left: [...s.left],
  fresh: s.fresh,
});

export const run = (job: Job, bugs: readonly Bug[] = [], opts: { budget?: number; liveness?: boolean; timeLimitMs?: number } = {}): CheckStats =>
  check(new GidxModel(job, new Set(bugs)), { budget: opts.budget ?? 2_000_000, por: false, liveness: opts.liveness ?? true, ...(opts.timeLimitMs ? { timeLimitMs: opts.timeLimitMs } : {}) });
