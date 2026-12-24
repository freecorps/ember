// The projections' protocol as an explicit-state model (#249, docs/design/projections.md §2), over the checker of
// ../directory-model. What the two sides decide is not mirrored: the steps call the functions of
// packages/server/src/projection-rules.ts, and only the SQL around them is written again here, with the bucket's list of builds
// (`announce`, `ready` and `heard` of gidx.ts, whose own model has the removals and the versions without the index).
//
// One projection, one bucket, a few shards. A shard's tables are one number, `content` (0: they are empty), another one after
// each mutation; `map` gives it back, or throws while the shard is `bad`. Times are left out: a window can end at once, and a
// failure is retried at once. Of the failures in a row only 0, 1 and "slow" are told apart.
//
// **Faults are bounded, progress is not**, as in ../gidx-model.

import * as rules from "../../../server/src/projection-rules.ts";
import type { ProjectionNow, ProjectionReply, ProjectionSays, ProjectionState } from "../../../server/src/projection-rules.ts";
import { check, type CheckStats, type Model, type Step } from "../directory-model/checker.ts";

export const BUGS = {
  "commit-forgotten": "the answer clears the mark, though a commit came since `map` ran",
  "no-version-check": "the bucket takes a call of its row's nonce, whatever the version",
  "nonce-not-checked": "the bucket takes a call with a higher version, whatever its nonce",
  "opening-on-none": "a call is taken by a bucket that has no row, whatever it replaces",
  "null-is-none": "a shard's first call names no bucket, and one without a row takes it",
  "conflict-is-a-repeat": "another value at the row's own version is answered as a repeat",
  "version-ignored": "`complete` does not look whether a row is of another `version`",
  "rollback-keeps-nonce": "a shard goes on under its nonce when its build becomes a lower one",
  "restore-keeps-nonce": "a shard goes on under its nonce after a restore",
  "restore-not-owed": "a restored shard does not send its row again",
  "restore-known-only": "a restore to before the shard had the projection marks nothing",
  "empty-by-tables-alone": "a shard whose tables are empty now has nothing to send, though it sent something once",
  "done-at-boot": "a shard is done with a build when it hears of it",
  "ready-without-the-walk": "`ready` is sent before the shards are done",
  "ready-after-wipe": "`ready` is accepted by a bucket that lost its data since the build was announced",
  "stamp-from-env": "a row has the build that its call names, not the highest its bucket heard of",
  "forget-without-a-mark": "a forgotten shard's row is deleted and nothing kept in its place",
  "version-alone-is-nothing": "a shard whose code has another `version` under the same build does not send its row again",
  "empty-has-a-row": "a shard whose tables are empty sends what `map` gives for them",
  "none-is-not-sent": "a shard whose tables became empty sends nothing",
  "failure-not-told": "a shard keeps to itself that `map` fails",
  "failure-not-said-again": "a shard that said that `map` fails does not say it again, though the bucket may have been told to forget it",
  "held-keeps-nonce": "a shard that was answered `held` goes on under its nonce",
  "held-value-goes-again": "a value that was `held` goes out again, though a commit came since `map` ran",
  "failure-is-no-answer": "a shard whose `map` fails is not done with a build, though the bucket knows",
  "failing-is-complete": "`complete` does not look for shards that never had a value",
  "failure-drops-the-value": "the bucket deletes the value of a shard whose `map` fails, and says nothing of it",
  "mark-swept-at-once": "the mark of a forgotten shard goes while calls from before it are still on their way",
} as const;
export type Bug = keyof typeof BUGS;

const SAYS: readonly ProjectionSays[] = ["value", "none", "failing"];
const FAULTS = ["mutate", "empty", "break", "mend", "crash", "fail", "late", "snap", "restore", "lose", "wipe", "build", "version", "recode", "rollback", "forget"] as const;
export type Fault = (typeof FAULTS)[number];
export type Job = {
  name: string;
  sources: number;
  /**
   * `settled`: the projection is ready, and the tables are empty. `sent`: they are not, and the bucket has the rows. `added`: they are
   * not, and the first build starts. `new`: they are empty, and the first build starts. The bookmark of `restore` is of this state until `snap` takes another.
   */
  start: "settled" | "sent" | "added" | "new";
  /** How often each of these can happen in a run. */
  budget: Partial<Record<Fault, number>>;
};

/** `old`: sent before the bucket was told to forget the shard, or that it is empty. */
type Msg = { says: ProjectionSays; s: number; build: number; version: number; nonce: string; was: string | null; v: number; content: number; old: number };
type Durable = { v: number; content: number; st: ProjectionState };
type Source = Durable & {
  env: ProjectionNow;
  snap: Durable;
  /** `map` throws. */
  bad: number;
  /** The call under way, whether a commit came since `map` ran, and whether the call was `held` once. In memory. */
  fly: (Msg & { touched: number; again: number }) | null;
  /**
   * For the invariants. `sent`: the bucket has taken a value of it, and lost no data since. `done`: the highest build that the bucket had its answer for, or that it had nothing to say to. `lost`: writes went missing, and no row came since, or a
   * copy of a call from before may still come. `back`: a call from before the shard was forgotten brought its row back.
   */
  sent: number;
  done: number;
  lost: number;
  back: number;
};
type Row = { nonce: string; v: number; build: number; version: number; content: number; gone: number; failing: number };
export type State = {
  src: Source[];
  ix: { inc: number; build: number; ready: number } | null;
  rows: Array<Row | null>;
  late: Msg[];
  /** The version in service, the one before it, and the last build that was announced. */
  target: ProjectionNow;
  before: ProjectionNow;
  top: number;
  /** An operator has to start a build. */
  need: number;
  walk: { build: number; inc: number; done: number } | null;
  left: number[];
  fresh: number;
};

export class ProjectionModel implements Model<State> {
  readonly name: string;
  readonly vector: ReadonlyArray<readonly [string, number]>;
  private readonly has = (b: Bug) => this.bugs.has(b);
  constructor(
    readonly j: Job,
    private readonly bugs: ReadonlySet<Bug> = new Set(),
  ) {
    this.name = j.name;
    this.vector = [...FAULTS.map((f) => [f, (j.budget[f] ?? 0) + 1] as const), ["shards", 2 ** 40], ["bucket", 2 ** 20]];
  }

  initial(): State[] {
    const { sources, start, budget } = this.j;
    const added = start === "added" || start === "new";
    const n: State = {
      src: [],
      ix: added ? null : { inc: 1, build: 1, ready: 1 },
      rows: [],
      late: [],
      target: added ? { build: 0, version: 0 } : { build: 1, version: 1 },
      before: { build: 0, version: 0 },
      top: added ? 0 : 1,
      need: added ? 1 : 0,
      walk: null,
      left: FAULTS.map((f) => budget[f] ?? 0),
      fresh: 2,
    };
    for (let s = 0; s < sources; s++) {
      const content = start === "settled" || start === "new" ? 0 : n.fresh++;
      const nonce = `${n.fresh++}`;
      const st: ProjectionState = added ? rules.NO_PROJECTION : { build: 1, version: 1, nonce, held: start === "sent" ? nonce : null, done: 1, due: null, attempts: 0, error: null, failing: false };
      const d: Durable = { v: 1, content, st };
      n.src.push({ ...d, env: { ...n.target }, snap: { ...d }, bad: 0, fly: null, sent: start === "sent" ? 1 : 0, done: st.done, lost: 0, back: 0 });
      n.rows.push(start === "sent" ? { nonce, v: 1, build: 1, version: 1, content, gone: 0, failing: 0 } : null);
    }
    return [n];
  }

  // ---- the shard (ProjectionSource)

  private nonce = (n: State) => () => `${n.fresh++}`;
  private save(x: Source, st: ProjectionState) {
    x.st = { ...st, due: st.due === null ? null : 0, error: null };
  }
  private failure = (st: ProjectionState) => rules.failed(st, "", st.attempts ? rules.PROJECTION_SLOW : 1, 0);
  /** The isolate starts, with the version of its env. */
  private boot(n: State, s: number) {
    const x = n.src[s]!;
    x.fly = null;
    // The version before the projection.
    if (!x.env.build) return;
    const empty = x.content === 0;
    const next = rules.adopt(this.has("empty-by-tables-alone") && empty ? { ...x.st, held: null, due: null } : x.st, x.env, this.nonce(n), 0, empty);
    if (!next || (this.has("version-alone-is-nothing") && x.env.build === x.st.build)) return;
    if (this.has("rollback-keeps-nonce") && x.env.build < x.st.build) next.nonce = x.st.nonce;
    if (this.has("done-at-boot")) next.done = x.env.build;
    if (next.due === null) x.done = Math.max(x.done, x.env.build);
    this.save(x, next);
  }
  private restore(n: State, s: number) {
    const x = n.src[s]!;
    const known = x.snap.st.build >= 0;
    Object.assign(x, x.snap);
    x.fly = null;
    if (!x.env.build) return;
    if (this.has("restore-known-only") && !known) return this.boot(n, s);
    const st = rules.broken(known ? x.st : undefined, x.env, this.nonce(n), 0);
    if (this.has("restore-keeps-nonce") && known) st.nonce = x.st.nonce;
    if (this.has("restore-not-owed")) st.due = null;
    this.save(x, st);
    x.lost = 0;
  }
  private commit(n: State, s: number, content: number) {
    const x = n.src[s]!;
    x.v++;
    x.content = content;
    if (x.fly) x.fly.touched = 1;
    const st = x.env.build ? rules.touch(x.st, 0) : null;
    if (st) this.save(x, st);
  }
  /** The window is over: `ProjectionSource.call`. */
  private call(n: State, s: number) {
    const x = n.src[s]!;
    const send = (says: ProjectionSays) => void (x.fly = { s, says, ...rules.stampOf(x.st, x.v), content: says === "value" ? x.content : 0, old: 0, touched: 0, again: 0 });
    if (!x.content && this.has("none-is-not-sent")) return this.save(x, { ...x.st, done: x.st.build, due: null });
    if (!x.content && !this.has("empty-has-a-row")) return send("none");
    if (!x.bad) return send("value");
    this.save(x, this.failure(x.st));
    if (!this.has("failure-not-told") && !(this.has("failure-not-said-again") && x.st.failing) && rules.tells(x.st)) send("failing");
  }
  /** Whether another try of `map` would change nothing. */
  private stuck(n: State, s: number): boolean {
    const x = n.src[s]!;
    if (!x.bad || !x.content || x.st.attempts !== rules.PROJECTION_SLOW) return false;
    const row = n.rows[s];
    return (x.st.failing && (this.has("failure-not-said-again") || (row?.nonce === x.st.nonce && row.v === x.v && row.failing > 0))) || this.has("failure-not-told");
  }
  private answer(n: State, s: number, r: Exclude<ProjectionReply, { why: "old" }>) {
    const x = n.src[s]!;
    const { touched, again, ...sent } = x.fly!;
    const next = rules.answered(x.st, sent, sent.says, r, touched && !this.has("commit-forgotten") ? 0 : null, this.nonce(n), 0);
    if (this.has("held-keeps-nonce") && !r.ok && r.why === "held") next.nonce = x.st.nonce;
    if (this.has("failure-is-no-answer") && sent.says === "failing") next.done = x.st.done;
    this.save(x, next);
    const resend = !r.ok && r.why === "held" && !again;
    if (resend && (rules.stands(sent.says, !!touched) || this.has("held-value-goes-again"))) {
      // The same as a call made now, but for a value that is not.
      x.fly = { ...x.fly!, nonce: x.st.nonce, was: x.st.held, again: 1, old: touched && sent.says === "value" ? sent.old : 0 };
      return;
    }
    x.fly = null;
    // A `held` in the run after one that ended here waits too (`refused` in projection-state.ts). Not modelled: it only sets when, as a lost call does.
    if (!r.ok && r.why === "held" && again && sent.says !== "failing") this.save(x, this.failure(x.st));
    if (r.ok) x.done = Math.max(x.done, sent.build);
    if (r.ok && sent.says !== "failing" && !n.late.some((m) => m.s === s)) x.lost = 0;
  }

  // ---- the bucket (ProjectionBucket, and the builds of GidxBucket)

  private heard(n: State, build: number) {
    n.ix ??= { inc: n.fresh++, build, ready: 0 };
    n.ix.build = Math.max(n.ix.build, build);
    return n.ix;
  }
  private judge(row: Row | null, m: Msg, own: string): "take" | ProjectionReply {
    if (row && row.nonce === m.nonce && this.has("no-version-check")) return "take";
    if (row && row.nonce === m.nonce && row.v === m.v && this.has("conflict-is-a-repeat")) return { ok: true };
    if (row && m.v > row.v && this.has("nonce-not-checked")) return "take";
    if (!row && this.has("opening-on-none")) return "take";
    const same = !!row && (m.says === "none" ? !!row.gone : m.says === "failing" ? row.failing > 0 : !row.gone && !row.failing && row.content === m.content);
    return rules.judge(row ? { nonce: row.nonce, v: row.v, same, failing: row.failing > 0 } : undefined, m, this.has("null-is-none") && !row && m.was === null ? (null as never) : own);
  }
  /** `before`: how many of the copies on their way were sent before it. */
  private receive(n: State, m: Msg, before = n.late.length): Exclude<ProjectionReply, { why: "old" }> {
    const row = n.rows[m.s]!;
    const { build, inc } = this.heard(n, m.build);
    const verdict = this.judge(row, m, `${inc}`);
    if (verdict !== "take") return verdict as Exclude<ProjectionReply, { why: "old" }>;
    const y = n.src[m.s]!;
    y.back = m.says === "none" ? 0 : m.old;
    const stamp = { nonce: m.nonce, v: m.v, build: this.has("stamp-from-env") ? m.build : build, version: m.version, content: m.content, gone: 0, failing: 0 };
    if (m.says === "value") y.sent = 1;
    else if (m.says === "none") {
      Object.assign(stamp, { gone: 1 });
      y.sent = 0;
      for (const l of n.late.slice(0, before)) if (l.s === m.s) l.old = 1;
    } else if (this.has("failure-drops-the-value")) Object.assign(stamp, { gone: 1 });
    else if (row && !row.gone && row.failing < 2) Object.assign(stamp, { version: row.version, content: row.content, failing: 1 });
    else stamp.failing = 2;
    n.rows[m.s] = stamp;
    return { ok: true };
  }
  private counts = (n: State, row: Row | null) => !!row && !row.gone && !rules.isVoid(row, n.ix!);
  /** What a reader who asks as `asked` gets of a shard: its row, or null. */
  private read(n: State, s: number): Row | null {
    const row = n.rows[s]!;
    return this.counts(n, row) && row!.failing < 2 ? row : null;
  }
  private complete(n: State, asked: ProjectionNow): boolean {
    if (!n.ix) return false;
    const others = n.rows.some((row) => this.counts(n, row) && ((!this.has("version-ignored") && row!.version !== asked.version) || (!this.has("failing-is-complete") && row!.failing === 2)));
    return rules.isComplete({ ...n.ix, since: 0, shed: 0 }, asked, others, 0);
  }

  // ---- steps

  steps(n: State): Step<State>[] {
    return this.all(n, true);
  }
  private all(st: State, faults: boolean): Step<State>[] {
    const out: Step<State>[] = [];
    const step = (kind: "progress" | "fault", label: string, run: (n: State) => void) => {
      const next = faults ? clone(st) : st;
      if (faults) run(next);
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
    const deploy = (n: State, to: ProjectionNow) => {
      n.before = n.target;
      n.target = to;
    };
    const start = (n: State, version: number) => {
      n.need = 0;
      const build = ++n.top;
      n.walk = { build, inc: this.heard(n, build).inc, done: 0 };
      deploy(n, { build, version });
    };

    st.src.forEach((x, s) => {
      if (x.env.build !== st.target.build || x.env.version !== st.target.version)
        step("progress", `s${s} starts with the version in service`, (n) => {
          n.src[s]!.env = { ...n.target };
          this.boot(n, s);
        });
      if (x.st.due !== null && x.st.build > 0 && !x.fly && !this.stuck(st, s)) step("progress", `s${s} runs map and calls`, (n) => void this.call(n, s));
      const { fly } = x;
      if (fly) {
        step("progress", `s${s}'s call and its answer`, (n) => this.answer(n, s, this.receive(n, n.src[s]!.fly!)));
        const failed = (n: State) => {
          const y = n.src[s]!;
          if (y.fly!.says !== "failing") this.save(y, this.failure(y.st));
          y.fly = null;
        };
        fault("fail", `s${s}'s call is lost`, failed);
        fault("fail", `the answer to s${s}'s call is lost`, (n) => {
          this.receive(n, n.src[s]!.fly!);
          failed(n);
        });
        fault("late", `a copy of s${s}'s call stays on its way`, (n) => {
          const { touched: _, again: __, ...m } = n.src[s]!.fly!;
          n.late.push(m);
        });
      }
      fault("crash", `s${s} restarts`, (n) => this.boot(n, s));
      fault("mutate", `s${s} changes`, (n) => this.commit(n, s, n.fresh++));
      if (x.content) fault("empty", `s${s} deletes its rows`, (n) => this.commit(n, s, 0));
      if (!x.bad) fault("break", `s${s}'s map fails from now on`, (n) => (n.src[s]!.bad = 1));
      else fault("mend", `s${s}'s map works again`, (n) => (n.src[s]!.bad = 0));
      fault("snap", `a bookmark of s${s}`, (n) => (n.src[s]!.snap = durable(n.src[s]!)));
      fault("restore", `s${s} is restored`, (n) => this.restore(n, s));
      // A state that the shard had, of this same version of the code.
      if (x.snap.st.build === x.st.build && x.snap.v < x.v)
        fault("lose", `s${s} loses writes, and nobody notices`, (n) => {
          Object.assign(n.src[s]!, n.src[s]!.snap, { fly: null, lost: 1 });
        });
      fault("forget", `the bucket forgets s${s}`, (n) => {
        const y = n.src[s]!;
        y.sent = 0;
        n.rows[s] = this.has("forget-without-a-mark") ? null : { nonce: `${n.fresh++}`, v: 0, build: 0, version: 0, content: 0, gone: 1, failing: 0 };
        for (const m of [...n.late, ...(y.fly ? [y.fly] : [])]) if (m.s === s) m.old = 1;
        y.back = 0;
      });
      const row = st.rows[s];
      if (row && st.ix && !row.gone && rules.isVoid(row, st.ix)) step("progress", `the bucket sweeps s${s}`, (n) => (n.rows[s] = null));
      // After longer than a call can be on its way.
      if (row?.gone && (this.has("mark-swept-at-once") || !(fly?.old || st.late.some((m) => m.s === s && m.old)))) step("progress", `the bucket sweeps the mark of s${s}`, (n) => (n.rows[s] = null));
    });
    st.late.forEach((m, at) => step("progress", `the copy ${at} of s${m.s}'s call arrives`, (n) => void this.receive(n, n.late.splice(at, 1)[0]!, at)));

    fault("wipe", "the bucket loses its data", (n) => {
      n.ix = null;
      n.rows.fill(null);
      for (const y of n.src) y.sent = 0;
      // A walk finds out by itself.
      if (!n.walk) n.need = 1;
    });
    if (st.need) step("progress", "a build starts", (n) => start(n, n.target.version || 1));
    if (st.target.build) {
      fault("build", "another build starts", (n) => start(n, n.target.version));
      fault("version", "a version with another map", (n) => start(n, n.target.version + 1));
      fault("recode", "a version with another map, and no build of its own", (n) => deploy(n, { build: n.target.build, version: n.target.version + 1 }));
      if (st.before.build) fault("rollback", "the version before is put back", (n) => deploy(n, { ...n.before }));
    }
    const { walk } = st;
    if (walk) {
      st.src.forEach((x, s) => {
        if (!(walk.done & (1 << s)) && x.st.done >= walk.build) step("progress", `the walk finds s${s} done`, (n) => (n.walk!.done |= 1 << s));
      });
      // A build that was rolled back meanwhile is not walked to its end.
      if (st.target.build < walk.build) step("progress", "the walk ends with its version", (n) => (n.walk = null));
      else if (walk.done === (1 << st.src.length) - 1 || this.has("ready-without-the-walk"))
        step("progress", "the bucket is told that the projection is ready", (n) => {
          n.walk = null;
          if (!n.ix || (n.ix.inc !== walk.inc && !this.has("ready-after-wipe")) || walk.build > n.ix.build) n.need = 1;
          else n.ix.ready = Math.max(n.ix.ready, walk.build);
        });
    }
    return out;
  }

  // ---- properties

  invariant(n: State): string | null {
    if (n.src.some((x) => x.back)) return "3: a call from before the shard was forgotten brought its row back";
    const forgotten = (s: number) => n.left[FAULTS.indexOf("forget")]! < (this.j.budget.forget ?? 0) && !n.src[s]!.sent;
    const readers = [n.target, n.before, ...n.src.map((x) => x.env)].filter((x) => x.build);
    for (const asked of readers) {
      if (!this.complete(n, asked)) continue;
      for (const [s, x] of n.src.entries()) {
        if (forgotten(s) || x.lost) continue;
        const row = this.read(n, s);
        const pending = x.st.due !== null && (x.env.build > 0 || x.st.build > 0);
        const by = `1: complete for build ${asked.build}, version ${asked.version}, and`;
        if (row && row.version !== asked.version) return `${by} the row of s${s} is of version ${row.version}`;
        if (row && row.content !== x.content && !pending) return `${by} the row of s${s} is old, and nothing will send it again`;
        // A shard's first change ever is there one window later. Its row is missing in no other case.
        if (!row && (x.sent || (x.content && !(pending && x.done >= n.ix!.ready)))) return `${by} s${s} has no row`;
      }
    }
    for (const [s, x] of n.src.entries()) if (n.rows[s]?.nonce === x.st.nonce && n.rows[s]!.v > x.v && !x.lost) return `2: the bucket has a later version of s${s} than s${s} itself`;
    if (!this.goal(n)) return null;
    const fails = (x: Source) => x.bad && x.content && x.st.due !== null;
    for (const [s, x] of n.src.entries()) {
      const row = n.rows[s]!;
      if (x.lost || !n.ix || !this.counts(n, row)) continue;
      if (!x.content) return `4: at rest, and s${s} has a row, though its tables are empty`;
      if (!row.failing !== !fails(x)) return `4: at rest, and s${s} is ${row.failing ? "" : "not "}said to fail`;
    }
    // A rollback to a version from before the bucket lost its data needs a build, and so does one that ended a walk.
    const waits = this.j.budget.rollback && n.ix!.ready < n.target.build;
    // One shard whose `map` fails keeps no build from its end.
    const missing = n.ix!.ready >= n.target.build && n.src.some((x, s) => fails(x) && this.read(n, s)?.version !== n.target.version);
    if (!this.complete(n, n.target)) return waits || missing || n.src.some((x, s) => x.lost || forgotten(s)) ? null : "4: at rest, and not complete";
    for (const [s, x] of n.src.entries()) {
      const row = this.read(n, s);
      if (x.lost || (forgotten(s) && !row && !fails(x)) || (row && fails(x))) continue;
      if (row ? row.content !== x.content : x.content) return `4: at rest, and the row of s${s} is ${row ? "old" : "missing"}`;
    }
    return null;
  }
  goal(n: State): boolean {
    return this.all(n, false).length === 0;
  }

  // ---- encoding: a byte per number. Nonces, contents and `inc`s are only compared, so they are named by first appearance.

  canonical(n: State): { bytes: Uint8Array; rename: (label: string) => string } {
    const out: number[] = [];
    const names = new Map<number, number>([[0, 0]]);
    const name = (x: number) => {
      let y = names.get(x);
      if (y === undefined) names.set(x, (y = names.size));
      return y;
    };
    const nonce = (x: string | null) => (x === null ? 0 : name(Number(x) || -1));
    const flag = (x: unknown) => (x ? 1 : 0);
    const durable = (x: Durable) => out.push(x.v, name(x.content), x.st.build + 1, x.st.version, nonce(x.st.nonce), nonce(x.st.held), x.st.done, flag(x.st.due !== null), x.st.attempts, flag(x.st.failing));
    const msg = (m: Msg) => out.push(SAYS.indexOf(m.says), m.s, m.build, m.version, nonce(m.nonce), nonce(m.was), m.v, name(m.content), m.old);
    for (const x of n.src) {
      durable(x);
      durable(x.snap);
      out.push(x.env.build, x.env.version, x.sent, x.done, x.lost, x.back, x.bad, flag(x.fly));
      if (x.fly) msg(x.fly), out.push(x.fly.touched, x.fly.again);
    }
    out.push(flag(n.ix));
    if (n.ix) out.push(name(n.ix.inc), n.ix.build, n.ix.ready);
    for (const r of n.rows) {
      out.push(flag(r));
      if (r) out.push(nonce(r.nonce), r.v, r.build, r.version, name(r.content), r.gone, r.failing);
    }
    out.push(n.late.length);
    n.late.forEach(msg);
    out.push(n.target.build, n.target.version, n.before.build, n.before.version, n.top, n.need, flag(n.walk));
    if (n.walk) out.push(n.walk.build, name(n.walk.inc), n.walk.done);
    out.push(...n.left, names.size);
    for (const x of out) if (!(x >= 0 && x < 256)) throw new Error(`${this.name}: ${x} does not fit a byte`);
    return { bytes: Uint8Array.from(out), rename: (l) => l };
  }
  decode(bytes: Uint8Array): State {
    let at = 0;
    const get = () => bytes[at++]!;
    const nonce = () => {
      const x = get();
      return x ? `${x}` : null;
    };
    const list = <T>(n: number, of: () => T): T[] => {
      const l: T[] = [];
      while (n--) l.push(of());
      return l;
    };
    const durable = (): Durable => ({ v: get(), content: get(), st: { build: get() - 1, version: get(), nonce: nonce() ?? "", held: nonce(), done: get(), due: get() ? 0 : null, attempts: get(), error: null, failing: get() === 1 } });
    const msg = (): Msg => ({ says: SAYS[get()]!, s: get(), build: get(), version: get(), nonce: nonce()!, was: nonce(), v: get(), content: get(), old: get() });
    const { sources } = this.j;
    return {
      src: list(sources, () => ({ ...durable(), snap: durable(), env: { build: get(), version: get() }, sent: get(), done: get(), lost: get(), back: get(), bad: get(), fly: get() ? { ...msg(), touched: get(), again: get() } : null })),
      ix: get() ? { inc: get(), build: get(), ready: get() } : null,
      rows: list(sources, () => (get() ? { nonce: nonce()!, v: get(), build: get(), version: get(), content: get(), gone: get(), failing: get() } : null)),
      late: list(get(), msg),
      target: { build: get(), version: get() },
      before: { build: get(), version: get() },
      top: get(),
      need: get(),
      walk: get() ? { build: get(), inc: get(), done: get() } : null,
      left: list(FAULTS.length, get),
      fresh: get(),
    };
  }
  show(n: State): string {
    return [...n.src, { ix: n.ix, rows: n.rows, late: n.late, target: n.target, before: n.before, need: n.need, walk: n.walk }].map((x) => JSON.stringify(x)).join("\n        ");
  }
}

const durable = (x: Durable): Durable => ({ v: x.v, content: x.content, st: { ...x.st } });
const clone = (n: State): State => ({
  ...n,
  src: n.src.map((x) => ({ ...x, st: { ...x.st }, snap: durable(x.snap), env: { ...x.env }, fly: x.fly && { ...x.fly } })),
  ix: n.ix && { ...n.ix },
  rows: n.rows.map((r) => r && { ...r }),
  late: n.late.map((m) => ({ ...m })),
  walk: n.walk && { ...n.walk },
  left: [...n.left],
});

export const run = (job: Job, bugs: readonly Bug[] = [], opts: { budget?: number } = {}): CheckStats => check(new ProjectionModel(job, new Set(bugs)), { budget: opts.budget ?? 2_000_000, por: false, liveness: true });
