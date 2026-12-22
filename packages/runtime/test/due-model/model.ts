// The due-index protocol's model (#247, docs/design/due-indexes.md §9): the alarm-minimum cache, the batches, the
// retries, the parking, the leases, the in-flight marker, the fallback alarm, the catalog gate, coalescing and the
// deploys of ONE due binding on ONE shard, explored exhaustively at small bounds. Pure TypeScript (no workerd API, no
// dependency): a breadth-first search over every reachable state, then a cycle search over the reachable graph. It runs
// in the `runtime` Vitest project like any other file.
//
// Bounds: 2 rows, the clock 0..T (T = 2; the value 3 = HORIZON stands for "later than the bound"), maxAttempts A = 2
// (1 in one job: a crash charge must not park a row by itself),
// batch B = 2 (so bisection, which halves a thrown batch's cap, reduces to "one row at a time"), the backoff after
// attempt n is n ticks, the fallback alarm and the gate's deferral are one tick. Environment budgets: 2 app writes, 2
// crashes, 1 platform retry of a failed alarm per turn, the job's deploy, (gate jobs) one closing of the catalog gate, and
// (operator jobs) one `due/retry`.
//
// Per job: each row's handler behavior and options.
//   good    clears the field or reschedules it one tick after the batch's `now`
//   leave   returns and leaves the row due (it wrote another field)
//   throw   throws
//   flaky   any of clear, leave, throw on each delivery
//   patch   leaves the row due and schedules a job that patches another field of it (a handler-caused write)
//   lease   returns `{ leaseJob }`: schedules an action job that later patches the row (progress), then either makes it
//           not due or fails; the row is leased (not selectable) until that job is terminal
//   datenow reschedules its row to `Date.now()`: the present at the transaction, which the clock may have moved past the
//           selection's during the await
//   mover   clears its own row and either moves the OTHER row (not in `ids`) to the horizon or deletes it: a write
//           outside the batch
//   kill    kills the isolate (CPU or memory limit) in its batch: the turn dies there (multi jobs only)
// Options: deploy (none; one that removes the `.due`; one that adds it, with the deploy's arm walk; `rollback`: two, back
// to a runtime that knows nothing of due rows, so nobody maintains the entries, the leases or the marker while rows are
// written and jobs end, then forward again, with the arm walk), the catalog gate,
// coalescing (`coalesceMs` = 1 tick), `operator` (`due/retry`, or a Data Browser edit of a parked row: the parked rows'
// entries go and each starts a new episode, between turns or during a turn's await), and `multi`: each row is its own binding (a batch of one row each), so one turn
// runs both batches, one transaction each, with nothing made durable between them: a crash in the turn rolls back every
// batch it committed, and the marker comes back holding them all (revision 5, M1 of the review of #474). A multi turn's
// rollback is the durable state at its sync (`dur`); app writes run between turns there (the single-binding jobs cover
// the writes during the await).
//
// State: per row its due value (null or 0..3), its `_ember_due` entry (none, or { st: retry | parked | leased, attempts,
// nextAt, cap, and for a lease whether the row was rewritten }) and its pending scheduled job (none, patch, lease, lease after its progress patch); the persisted
// in-flight marker (the batch selected and not yet committed or recorded, and how many rows it was written with); the persisted alarm; the platform retries
// used by the current turn and whether the last turn crashed; whether the gate is closed and the binding's durable
// deferral (a meta row: it survives a crash); the instance (booted, the cached minimum { at, head } or unknown, the
// turn's phase); the clock; whether the binding exists; whether a deploy's arm walk is pending. Bookkeeping for the checks: deliveries, thrown multi-row batches and crash
// charges per row in its current episode (an episode ends when the row stops being due, by its handler or by a write
// that changes its due or `where` fields, or when it is deleted).
//
// Steps follow the design (§3–§6). Checks. Safety, per state: I1 no lost row (outside a turn, every deliverable row has
// the alarm at or before its due time, allowing the coalescing slack, the gate's deferral and, after a crash, the
// fallback); I2 an idle shard arms nothing for the binding; I3 at most A deliveries per episode plus one per thrown
// multi-row batch or ambiguous crash, plus one when it was charged for a crash (the first such charge never parks); I4 a
// row whose handler always succeeds parks only through max(A, 2) crash charges; I5 a parked row had A deliveries in its
// episode; I9 a leased row's job is still running; per transition, I6 the handler receives only rows due at `now` and not parked, I7 a row is
// never leased twice (two lease jobs at once), I8 (multi) a row is never charged for a crash that hit another binding's
// batch (revision 5: a marker holding several batches charges nothing; each then runs alone, and only a crash with one
// batch in the marker charges), nor for a crash of a batch of several rows (whatever writes left of it in the marker).
// Liveness: no cycle in the reachable graph (every budget is finite, so a
// cycle is a busy loop) and, once the clock is spent, no quiescent state (no turn, job, gate or walk step enabled) with
// a row due and undelivered.
//
// Seeded bugs: see `DueBug` and due-bugs.test.ts.

export type Behavior = "good" | "leave" | "throw" | "flaky" | "patch" | "lease" | "mover" | "datenow" | "kill";
export type DeployKind = "none" | "remove" | "add" | "rollback";
export type DueBug =
  // Revision 1's seeds.
  | "stale-cache" // a commit does not lower the cached minimum
  | "head-kept" // a write of the head row keeps the cached minimum
  | "parked-in-min" // the minimum counts parked rows
  | "no-park" // a row the handler leaves due is not charged
  | "handler-unparks" // the handler's own writes of its ids reset their attempts
  | "batch-charges-all" // a thrown batch charges every row in it
  | "no-solo" // a thrown batch is retried as the same batch (no bisection), charging nothing
  | "no-unpark" // a write that changes the due field keeps the row's entry
  | "no-inflight" // no durable marker: a batch that crashes the isolate is delivered again uncharged
  | "inflight-survives-write" // a write that changes the due field leaves the row in the marker
  // Revision 2's seeds (review of #460).
  | "outside-ids-kept" // B1: the handler's write of a row outside `ids` keeps that row's entry
  | "min-no-join" // B1: the minimum takes every entry's next_at without the join to a due row; an empty turn keeps them
  | "write-resets-budget" // B2: a write that does not change the due field resets the attempts (a scheduled patch)
  | "write-drops-lease" // M1: a write that does not change the due field drops the lease
  | "gated-rearm-now" // Gitar: a deferred binding is re-armed at `now`
  | "no-fallback" // M2: no fallback alarm: a crash past the platform's retries loses the alarm
  | "no-recheck" // minor 3: the transaction runs the ids selected before the await, unchecked
  | "no-arm-walk" // M5: a deploy that adds a binding does not arm idle shards
  // Revision 3's seed (Gitar on revision 2).
  | "postcheck-at-selection" // the batch's `now` (handler and post-check) is the selection's clock, not the transaction's
  // Revision 5's seeds (review of #474, M1: several batches in one turn, one crashes).
  | "ambiguous-charges-all" // a marker holding several batches charges every one of them (the rows that never failed too)
  | "ambiguity-by-length" // the marker's current length decides ambiguity, not the batch count it was written with
  | "no-solo-after-ambiguous" // an ambiguous crash charges nothing but never runs its batches one per turn
  // Revision 6's seeds (review of #478).
  | "crash-parks-first" // m1: a crash charge parks at maxAttempts even when it is the episode's first
  | "rows-by-length" // m2: a crashed batch is charged when one row is left in the marker, whatever it was written with
  | "rollback-kept" // M2: entries nobody maintained during a rollback are kept
  | "rollback-drops-lease" // M2: a lease whose job still runs is dropped with them
  // Revision 8's seeds (slice 3, the operator's retry).
  | "retry-no-arm" // a retry deletes the entries but keeps the cached minimum: nothing wakes the shard for the rows
  | "retry-keeps-attempts" // a retry makes the rows deliverable with the attempts of the episode that parked them
  | "retry-drops-lease"; // a retry drops every entry of the binding, the leased rows' too
export type DueJob = { behaviors: [Behavior, Behavior]; deploy: DeployKind; gate?: boolean; coalesce?: boolean; multi?: boolean; attempts?: 1; operator?: boolean };

const R = 2;
const T = 2;
const HORIZON = 3;
const ATTEMPTS = 2;
const B = 2;
const WRITES = 2;
const CRASHES = 2;
const PLATFORM_RETRIES = 1;

/**
 * `w`: (leased) the due field changed during the lease: its release starts a new episode instead of charging. `cr`: it was
 * charged for a crash.
 */
type Entry = { st: "retry" | "parked" | "leased"; att: number; next: number; cap: number; w?: boolean; cr?: boolean } | null;
type Job = null | "patch" | "lease" | "lease-patched";
type Phase = { stage: "idle" } | { stage: "selected" | "threw" | "end"; batch: number[]; tnow: number; fired: number; fromCrash: boolean };
type Cache = { at: number | null; head: number } | null;
/** A multi turn's durable state at its sync: what a crash in the turn rolls back to. */
type Durable = { due: (number | null)[]; entry: Entry[]; job: Job[]; inflight: number[] | null; amb: boolean; suspect: boolean[]; d: number[]; tb: number[]; cc: number[] } | null;

interface State {
  due: (number | null)[];
  entry: Entry[];
  job: Job[];
  /** Deliveries, thrown multi-row batches and crash charges in the row's current episode. */
  d: number[];
  tb: number[];
  cc: number[];
  inflight: number[] | null;
  /** (single binding) How many rows the marker was written with, whatever writes remove since; 0: no marker. */
  msize: number;
  /** (multi) The marker was written with several batches: a crash it records is ambiguous, whatever writes remove since. */
  amb: boolean;
  /** (multi) bindings of an ambiguous crash: each runs alone in its turn until its batch completes (revision 5). */
  suspect: boolean[];
  dur: Durable;
  /** Bookkeeping: the batch that was running when the turn last died (empty: none was). */
  hit: number[];
  alarm: number | null;
  pr: number;
  crashed: boolean;
  gated: boolean;
  booted: boolean;
  cache: Cache;
  deferUntil: number | null;
  phase: Phase;
  now: number;
  present: boolean;
  /** A runtime without due rows serves the shard (a rollback): it keeps the entries and the marker, and maintains none. */
  rolledBack: boolean;
  pendingWake: boolean;
  writes: number;
  crashes: number;
  deploys: number;
  gateCloses: number;
  /** `due/retry` calls left (operator jobs). */
  retries: number;
}

export class ModelViolation extends Error {
  constructor(
    readonly property: string,
    readonly trace: string[],
  ) {
    super(`${property}\n  trace:\n    ${trace.join("\n    ")}`);
  }
}

const clone = (s: State): State => ({
  ...s,
  due: [...s.due],
  entry: s.entry.map((e) => (e ? { ...e } : null)),
  job: [...s.job],
  d: [...s.d],
  tb: [...s.tb],
  cc: [...s.cc],
  inflight: s.inflight ? [...s.inflight] : null,
  suspect: [...s.suspect],
  dur: s.dur ? { due: [...s.dur.due], entry: s.dur.entry.map((e) => (e ? { ...e } : null)), job: [...s.dur.job], inflight: s.dur.inflight ? [...s.dur.inflight] : null, amb: s.dur.amb, suspect: [...s.dur.suspect], d: [...s.dur.d], tb: [...s.dur.tb], cc: [...s.dur.cc] } : null,
  hit: [...s.hit],
  cache: s.cache ? { ...s.cache } : null,
  phase: s.phase.stage === "idle" ? { stage: "idle" } : { ...s.phase, batch: [...s.phase.batch] },
});

const PAIRS = (kinds: Behavior[]): Array<[Behavior, Behavior]> => {
  const out: Array<[Behavior, Behavior]> = [];
  for (let i = 0; i < kinds.length; i++) for (let j = i; j < kinds.length; j++) out.push([kinds[i]!, kinds[j]!]);
  return out;
};

/** Every job: the core behaviors × each deploy, the new behaviors' pairs, and the core pairs under the gate and coalescing. */
export function dueJobs(): DueJob[] {
  const core: Behavior[] = ["good", "leave", "throw", "flaky"];
  const out: DueJob[] = [];
  for (const behaviors of PAIRS(core)) for (const deploy of ["none", "remove", "add"] as const) out.push({ behaviors, deploy });
  for (const behaviors of [
    ["datenow", "good"],
    ["datenow", "throw"],
    ["mover", "good"],
    ["mover", "leave"],
    ["mover", "throw"],
    ["mover", "flaky"],
    ["patch", "good"],
    ["patch", "throw"],
    ["patch", "lease"],
    ["lease", "good"],
    ["lease", "leave"],
    ["lease", "throw"],
    ["lease", "lease"],
  ] as Array<[Behavior, Behavior]>)
    out.push({ behaviors, deploy: "none" });
  // The gate multiplies the state space: one job per handler kind against a failing neighbour, and the worst pair.
  for (const behaviors of [
    ["good", "throw"],
    ["leave", "flaky"],
    ["flaky", "flaky"],
  ] as Array<[Behavior, Behavior]>)
    out.push({ behaviors, deploy: "none", gate: true });
  for (const behaviors of PAIRS(core)) out.push({ behaviors, deploy: "none", coalesce: true });
  // Revision 5: two bindings sharing a turn, one of them killing the isolate (or both, or throwing).
  for (const behaviors of [
    ["kill", "good"],
    ["kill", "leave"],
    ["kill", "flaky"],
    ["kill", "kill"],
    ["good", "throw"],
    ["flaky", "flaky"],
  ] as Array<[Behavior, Behavior]>)
    out.push({ behaviors, deploy: "none", multi: true });
  // Revision 6: maxAttempts 1, where one charge parks; a rollback and forward again.
  out.push({ behaviors: ["good", "leave"], deploy: "none", attempts: 1 });
  for (const behaviors of [
    ["good", "leave"],
    ["lease", "good"],
  ] as Array<[Behavior, Behavior]>)
    out.push({ behaviors, deploy: "rollback" });
  // Revision 8: the operator's retry, over rows that park again, that succeed the next time, and beside a lease.
  for (const behaviors of [
    ["leave", "good"],
    ["flaky", "flaky"],
    ["lease", "leave"],
  ] as Array<[Behavior, Behavior]>)
    out.push({ behaviors, deploy: "none", operator: true });
  return out;
}

export const jobName = (j: DueJob): string => `${j.behaviors.join("+")}, deploy ${j.deploy}${j.gate ? ", gate" : ""}${j.coalesce ? ", coalesce" : ""}${j.multi ? ", multi" : ""}${j.attempts ? `, maxAttempts ${j.attempts}` : ""}${j.operator ? ", operator" : ""}`;

/** `safety: false` leaves the per-state and per-transition invariants out, so the liveness checks alone must find a bug. */
export function checkDue(job: DueJob, bugs: ReadonlySet<DueBug> = new Set(), opts: { safety?: boolean } = {}): { states: number; transitions: number } {
  const bug = (b: DueBug) => bugs.has(b);
  const C = job.coalesce ? 1 : 0;
  const A = job.attempts ?? ATTEMPTS;
  /** The crash charges that park a row whose handler always succeeds: never one alone. */
  const PARKING_CRASHES = Math.max(A, 2);
  const safety = opts.safety !== false;
  const eligible = (s: State, r: number) => s.present && s.due[r] !== null;
  /** When the row is next deliverable (null: never: not in the due range, parked or leased). */
  const eff = (s: State, r: number): number | null => {
    if (!eligible(s, r)) return null;
    const e = s.entry[r];
    if (!e) return s.due[r]!;
    if (e.st !== "retry") return null;
    return Math.max(s.due[r]!, e.next);
  };
  /** §3.1's two queries: rows without an entry in the due range, and entries joined to rows still in it. */
  const trueMin = (s: State): { at: number | null; head: number } => {
    let at: number | null = null;
    let head = -1;
    const take = (x: number, r: number) => {
      if (at === null || x < at) [at, head] = [x, r];
    };
    for (let r = 0; r < R; r++) {
      const e = s.entry[r];
      if (!s.present) continue;
      if (!e) {
        if (s.due[r] !== null) take(s.due[r]!, r);
      } else if (e.st === "parked") {
        if (bug("parked-in-min") && s.due[r] !== null) take(s.due[r]!, r);
      } else if (e.st === "retry") {
        if (s.due[r] !== null) take(Math.max(s.due[r]!, e.next), r);
        else if (bug("min-no-join")) take(e.next, r);
      }
    }
    return { at, head };
  };
  const arm = (s: State) => {
    if (!s.present) {
      s.alarm = null;
      return;
    }
    if (!s.cache) s.cache = trueMin(s);
    let at = s.cache.at === null ? null : Math.min(s.cache.at + C, HORIZON);
    if (at !== null && s.deferUntil !== null && !bug("gated-rearm-now")) at = Math.max(at, s.deferUntil);
    s.alarm = at;
  };
  const endEpisode = (s: State, r: number) => {
    s.d[r] = 0;
    s.tb[r] = 0;
    s.cc[r] = 0;
  };
  const charge = (s: State, r: number, tnow: number, crash: boolean) => {
    const prev = s.entry[r];
    const att = (prev?.att ?? 0) + 1;
    if (crash) s.cc[r] = Math.min(s.cc[r]! + 1, PARKING_CRASHES);
    // An episode's first crash charge never parks: the marker cannot tell a death before the handler ran.
    const spared = crash && !prev?.cr && !bug("crash-parks-first");
    const e: NonNullable<Entry> =
      att >= A && !spared ? { st: "parked", att, next: HORIZON, cap: prev?.cap ?? B } : { st: "retry", att, next: Math.min(tnow + att, HORIZON), cap: prev?.cap ?? B };
    if (crash || prev?.cr) e.cr = true;
    s.entry[r] = e;
  };
  const noMarker = (s: State) => {
    s.inflight = null;
    s.amb = false;
    s.msize = 0;
  };
  /**
   * A write by anything but the turn's handler to its own ids (an app commit, a scheduled job, the handler's write of a
   * row outside its ids). `changesDue`: the due field (or a `where` field) changed, or the row was deleted.
   */
  const write = (s: State, r: number, v: number | null, byHandler: boolean) => {
    const changesDue = v !== s.due[r];
    const wasHead = s.cache !== null && s.cache.head === r;
    s.due[r] = v;
    const e = s.entry[r];
    if (s.rolledBack) {
      if (changesDue) endEpisode(s, r);
    } else if (changesDue) {
      // A lease lasts until its job is terminal (M1); the change only means its release starts a new episode.
      if (e?.st === "leased" && !bug("write-drops-lease")) s.entry[r] = { st: "leased", att: 0, next: e.next, cap: e.cap, w: true };
      else if (!(bug("no-unpark") && !byHandler) && !(bug("outside-ids-kept") && byHandler)) s.entry[r] = null;
      if (s.inflight && !bug("inflight-survives-write")) {
        const left = s.inflight.filter((x) => x !== r);
        if (left.length) s.inflight = left;
        else noMarker(s);
      }
      endEpisode(s, r);
    } else if (e?.st === "leased" ? bug("write-drops-lease") : e && bug("write-resets-budget")) s.entry[r] = null;
    if (s.cache && !bug("stale-cache")) {
      if (wasHead && !bug("head-kept")) s.cache = null;
      else {
        const x = eff(s, r);
        if (x !== null && (s.cache.at === null || x < s.cache.at)) s.cache = { at: x, head: r };
      }
    }
  };
  const boot = (s: State) => {
    if (!s.booted) {
      s.booted = true;
      s.cache = null;
    }
  };

  /** (multi) The durable state at the turn's sync, bookkeeping included (a rolled-back delivery still happened). */
  const snapshot = (n: State): NonNullable<Durable> => ({
    due: [...n.due],
    entry: n.entry.map((e) => (e ? { ...e } : null)),
    job: [...n.job],
    inflight: n.inflight ? [...n.inflight] : null,
    amb: n.amb,
    suspect: [...n.suspect],
    d: [...n.d],
    tb: [...n.tb],
    cc: [...n.cc],
  });
  /**
   * The turn dies (a crash, or a handler that kills the isolate). The platform retries the alarm while it has retries
   * left; past them, only what the turn made durable stays: in a multi turn, every batch committed since the sync is
   * rolled back and the marker holds them all again.
   */
  const dieInTurn = (n: State, fired: number, hit: number[]) => {
    n.crashed = true;
    if (n.pr < PLATFORM_RETRIES) {
      n.pr++;
      n.alarm = Math.min(n.alarm ?? Infinity, fired);
    }
    if (job.multi && n.dur) {
      const d = n.dur;
      Object.assign(n, { due: [...d.due], entry: d.entry.map((e) => (e ? { ...e } : null)), job: [...d.job], inflight: d.inflight ? [...d.inflight] : null, amb: d.amb, suspect: [...d.suspect], d: [...d.d], tb: [...d.tb], cc: [...d.cc] });
      n.dur = null;
      n.hit = hit;
    }
    n.booted = false;
    n.cache = null;
    n.phase = { stage: "idle" };
  };

  type Out = { label: string; next: State; progress: boolean; bad?: string | undefined };
  const steps = (s: State): Out[] => {
    const out: Out[] = [];
    const idle = s.phase.stage === "idle";
    if (s.now < T) {
      const n = clone(s);
      n.now++;
      out.push({ label: "tick", next: n, progress: false });
    }
    // App writes (a client mutation, an admin edit): between turns, or during the turn's await (minor 3).
    if ((idle || (s.phase.stage === "selected" && !job.multi)) && s.writes > 0) {
      for (let r = 0; r < R; r++) {
        for (const v of [null, s.now, Math.min(s.now + 1, HORIZON)]) {
          const n = clone(s);
          n.writes--;
          if (idle) boot(n);
          write(n, r, v, false);
          if (idle) arm(n);
          out.push({ label: `write r${r}=${v}`, next: n, progress: false });
        }
      }
    }
    // The operator's retry (`due/retry`; an admin edit of a parked row does the same to that row): the parked rows' entries
    // go. Like an app write, between turns or during the turn's await.
    if (s.retries > 0 && (idle || s.phase.stage === "selected")) {
      const parked = [...Array(R).keys()].filter((r) => s.entry[r]?.st === "parked");
      if (parked.length) {
        const n = clone(s);
        n.retries--;
        if (idle) boot(n);
        for (const r of parked) {
          const e = n.entry[r]!;
          n.entry[r] = bug("retry-keeps-attempts") ? { ...e, st: "retry", next: n.now } : null;
          endEpisode(n, r);
        }
        if (bug("retry-drops-lease")) n.entry = n.entry.map(() => null);
        if (!bug("retry-no-arm")) n.cache = null;
        if (idle) arm(n);
        out.push({ label: `the operator retries [${parked.join(",")}]`, next: n, progress: false });
      }
    }
    // Scheduled jobs (handler-caused writes; no budget: they run eventually).
    if (idle) {
      for (let r = 0; r < R; r++) {
        const j = s.job[r];
        if (!j) continue;
        const done = (label: string, f: (n: State) => void) => {
          const n = clone(s);
          boot(n);
          f(n);
          arm(n);
          out.push({ label, next: n, progress: true });
        };
        if (j === "patch") done(`job patches r${r}`, (n) => ((n.job[r] = null), write(n, r, n.due[r]!, false)));
        if (j === "lease") done(`lease job of r${r} patches its progress`, (n) => ((n.job[r] = "lease-patched"), write(n, r, n.due[r]!, false)));
        if (j === "lease" || j === "lease-patched") {
          done(`lease job of r${r} succeeds`, (n) => {
            n.job[r] = null;
            if (n.entry[r]?.st === "leased" && !n.rolledBack) n.entry[r] = null;
            write(n, r, null, false);
          });
          done(`lease job of r${r} fails (terminal)`, (n) => {
            n.job[r] = null;
            // The lease is released with the job: a row still due is charged (left due after its lease).
            const e = n.entry[r];
            if (e?.st === "leased" && !n.rolledBack) {
              if (n.due[r] !== null && n.due[r]! <= n.now && !e.w) charge(n, r, n.now, false);
              else {
                n.entry[r] = null;
                endEpisode(n, r);
              }
            }
            n.cache = null;
          });
        }
      }
    }
    if (job.gate && s.gateCloses > 0 && !s.gated) {
      const n = clone(s);
      n.gateCloses--;
      n.gated = true;
      out.push({ label: "the catalog gate closes", next: n, progress: false });
    }
    if (s.gated && idle) {
      const n = clone(s);
      boot(n);
      n.gated = false;
      n.deferUntil = null;
      arm(n);
      out.push({ label: "the gate opens (its release re-arms)", next: n, progress: true });
    }
    if (idle && s.alarm !== null && s.alarm <= s.now) {
      const n = clone(s);
      boot(n);
      n.pendingWake = false;
      n.cache = null;
      const fired = s.alarm;
      // The turn's first write: the fallback alarm, durable with the marker before any handler runs (M2).
      n.alarm = n.present && !bug("no-fallback") ? Math.min(n.now + 1, HORIZON) : null;
      const base = { tnow: n.now, fired };
      if (job.multi || !n.inflight) n.hit = [];
      if (n.inflight && job.multi) {
        // The recording commits with the turn's end: a crash before it rolls back to the marker.
        n.dur = snapshot(n);
        const marker = n.inflight;
        let bad: string | undefined;
        if ((bug("ambiguity-by-length") ? marker.length > 1 : n.amb) && !bug("ambiguous-charges-all")) {
          // Revision 5: the crash is ambiguous (any batch of the turn may have caused it, the others were rolled back):
          // nothing is charged (one free delivery, like a thrown multi-row batch), and each batch runs alone next.
          for (const r of marker) {
            n.tb[r] = Math.min(n.tb[r]! + 1, A + R);
            if (!bug("no-solo-after-ambiguous")) n.suspect[r] = true;
          }
          n.inflight = null;
          n.amb = false;
          n.phase = { stage: "end", batch: marker, fromCrash: true, ...base };
          out.push({ label: `fire: ambiguous marker [${marker.join(",")}], each batch runs alone`, next: n, progress: true });
        } else {
          for (const r of marker) {
            if (s.hit.length && !s.hit.includes(r)) bad = "I8: a row charged for a crash in another binding's batch";
            charge(n, r, n.now, true);
          }
          n.inflight = null;
          n.amb = false;
          n.phase = { stage: "end", batch: marker, fromCrash: true, ...base };
          out.push({ label: `fire: in-flight marker [${marker.join(",")}] charged`, next: n, progress: true, bad });
        }
      } else if (n.inflight && !n.rolledBack) {
        n.phase = { stage: "threw", batch: n.inflight, fromCrash: true, ...base };
        out.push({ label: `fire: in-flight batch [${n.inflight.join(",")}] recorded as thrown`, next: n, progress: true });
      } else if (n.present && n.gated) {
        n.deferUntil = Math.min(n.now + 1, HORIZON);
        n.phase = { stage: "end", batch: [], fromCrash: false, ...base };
        out.push({ label: "fire: gated, deferred", next: n, progress: true });
      } else {
        n.deferUntil = null;
        const batch: number[] = [];
        if (n.present) {
          const ready = [...Array(R).keys()].filter((r) => (eff(n, r) ?? Infinity) <= n.now).sort((x, y) => n.due[x]! - n.due[y]! || x - y);
          // Bisection caps: a row joins while the batch stays within every member's cap.
          for (const r of ready) {
            const cap = Math.min(B, n.entry[r]?.cap ?? B, ...batch.map((x) => n.entry[x]?.cap ?? B));
            if (batch.length + 1 <= cap) batch.push(r);
            if (batch.length === 1 && (n.entry[r]?.cap ?? B) === 1) break;
          }
          if (!batch.length && !bug("min-no-join"))
            // A turn that selects nothing deletes the entries it finds whose row left the due range (B1).
            for (let r = 0; r < R; r++) if (n.entry[r] && n.entry[r]!.st !== "leased" && !eligible(n, r)) n.entry[r] = null;
        }
        // (multi) Each ready row is its own binding's batch; a turn that runs a suspect binding runs it alone.
        if (job.multi) {
          const solo = batch.find((r) => n.suspect[r]);
          if (solo !== undefined) batch.splice(0, batch.length, solo);
        }
        for (const r of batch) n.d[r] = Math.min(n.d[r]! + 1, A + R + 2);
        if (batch.length && !bug("no-inflight")) {
          n.inflight = [...batch];
          if (!job.multi) n.msize = batch.length;
        }
        if (job.multi) {
          n.amb = batch.length > 1;
          n.dur = snapshot(n);
        }
        n.phase = { stage: batch.length ? "selected" : "end", batch, fromCrash: false, ...base };
        out.push({ label: `fire [${batch.join(",")}]`, next: n, progress: true });
      }
    }
    if (s.phase.stage === "selected" && job.multi) {
      // One binding's transaction (the head of the turn's queue); the next runs in the same synchronous block.
      const { batch, tnow, fired } = s.phase;
      const r = batch[0]!;
      const rest = batch.slice(1);
      const hnow = s.now;
      const bad = (eff(s, r) ?? Infinity) > hnow ? "I6: the handler received a row that is not due (or is parked or leased)" : undefined;
      const outcomes: Record<string, Array<"clear" | "resched" | "leave" | "throw" | "kill">> = { good: ["clear", "resched"], leave: ["leave"], throw: ["throw"], flaky: ["clear", "leave", "throw"], kill: ["kill"] };
      for (const o of outcomes[job.behaviors[r]!] ?? []) {
        const n = clone(s);
        if (o === "kill") {
          dieInTurn(n, fired, [r]);
          out.push({ label: `r${r}'s handler kills the isolate`, next: n, progress: true, bad });
          continue;
        }
        if (o === "throw") charge(n, r, tnow, false);
        else {
          if (o === "clear") n.due[r] = null;
          else if (o === "resched") n.due[r] = Math.min(hnow + 1, HORIZON);
          const still = n.due[r] !== null && n.due[r]! <= hnow;
          if (!still) {
            n.entry[r] = null;
            if (n.due[r] === null || n.due[r]! > s.now) endEpisode(n, r);
          } else charge(n, r, hnow, false);
        }
        n.suspect[r] = false;
        const left = (n.inflight ?? []).filter((x) => x !== r);
        n.inflight = left.length ? left : null;
        if (!n.inflight) n.amb = false;
        n.cache = null;
        n.phase = rest.length ? { stage: "selected", batch: rest, tnow, fired, fromCrash: false } : { stage: "end", batch: [], tnow, fired, fromCrash: false };
        out.push({ label: `r${r}: ${o === "throw" ? "handler throws, charged" : `handler ok [${o}]`}`, next: n, progress: true, bad });
      }
    }
    if (s.phase.stage === "selected" && !job.multi) {
      const { tnow, fired } = s.phase;
      // The transaction re-checks the selection: rows written since (out of the marker) are dropped.
      const batch = bug("no-recheck") || bug("no-inflight") ? s.phase.batch : s.phase.batch.filter((r) => s.inflight?.includes(r));
      let bad: string | undefined;
      // The batch's `now`: the transaction's own clock, read after the await (`Date.now()` inside the synchronous
      // transaction returns it); the seed keeps the selection's.
      const hnow = bug("postcheck-at-selection") ? tnow : s.now;
      for (const r of batch) if ((eff(s, r) ?? Infinity) > hnow) bad = "I6: the handler received a row that is not due (or is parked or leased)";
      type O = "clear" | "resched" | "leave" | "throw" | "patch" | "lease" | "mover" | "mover-del" | "datenow";
      const options = (r: number): O[] => {
        switch (job.behaviors[r]!) {
          case "good":
            return ["clear", "resched"];
          case "leave":
            return ["leave"];
          case "throw":
            return ["throw"];
          case "flaky":
            return ["clear", "leave", "throw"];
          case "patch":
            return ["patch"];
          case "lease":
            return ["lease"];
          case "mover":
            return ["mover", "mover-del"];
          case "datenow":
            return ["datenow"];
          case "kill":
            throw new Error("kill runs in multi jobs only");
        }
      };
      const combos = batch.reduce<O[][]>((acc, r) => acc.flatMap((c) => options(r).map((o) => [...c, o])), [[]]);
      for (const combo of combos) {
        const n = clone(s);
        if (!batch.length) {
          noMarker(n);
          n.phase = { stage: "end", batch: [], tnow, fired, fromCrash: false };
          out.push({ label: "transaction: every id written since, nothing to run", next: n, progress: true, bad });
          break;
        }
        if (combo.includes("throw")) {
          n.phase = { stage: "threw", batch, tnow, fired, fromCrash: false };
          out.push({ label: `handler throws [${combo.join(",")}]`, next: n, progress: true, bad });
          continue;
        }
        let tbad = bad;
        const leased = new Set<number>();
        batch.forEach((r, i) => {
          const o = combo[i]!;
          if (bug("handler-unparks")) n.entry[r] = null;
          if (o === "clear" || o === "mover" || o === "mover-del") n.due[r] = null;
          else if (o === "resched") n.due[r] = Math.min(hnow + 1, HORIZON);
          else if (o === "datenow") n.due[r] = s.now;
          else if (o === "patch") {
            if (!n.job[r]) n.job[r] = "patch";
          } else if (o === "lease") {
            if (n.job[r] === "lease" || n.job[r] === "lease-patched") tbad ??= "I7: a row leased twice (a second lease job while the first runs)";
            n.job[r] = "lease";
            leased.add(r);
          }
          const other = 1 - r;
          if (o === "mover" && !batch.includes(other) && n.due[other] !== null && n.due[other] !== HORIZON) write(n, other, HORIZON, true);
          if (o === "mover-del" && !batch.includes(other) && n.due[other] !== null) write(n, other, null, true);
        });
        // The engine's post-check, in the handler's transaction.
        for (const r of batch) {
          const still = n.due[r] !== null && n.due[r]! <= hnow;
          if (!still) {
            n.entry[r] = null;
            // The checks' own episode ends only when the row is really past the present (the seed's engine thinks
            // a row moved to the present is done; the bookkeeping does not).
            if (n.due[r] === null || n.due[r]! > s.now) endEpisode(n, r);
          } else if (leased.has(r)) n.entry[r] = { st: "leased", att: n.entry[r]?.att ?? 0, next: HORIZON, cap: n.entry[r]?.cap ?? B, ...(n.entry[r]?.cr ? { cr: true } : {}) };
          else if (!bug("no-park")) charge(n, r, hnow, false);
        }
        n.cache = null;
        noMarker(n);
        n.phase = { stage: "end", batch, tnow, fired, fromCrash: false };
        out.push({ label: `handler ok [${combo.join(",")}]`, next: n, progress: true, bad: tbad });
      }
    }
    if (s.phase.stage === "threw") {
      const { batch, tnow, fired, fromCrash } = s.phase;
      const n = clone(s);
      // A crashed batch is as large as its marker was written: a row left alone in it by writes is not the row that crashed.
      const size = fromCrash && !bug("rows-by-length") ? s.msize : batch.length;
      let bad: string | undefined;
      if (size > 1 && (fromCrash || !bug("batch-charges-all"))) {
        // Bisection: every row's cap halves (B = 2: one row at a time); nothing is charged.
        if (!bug("no-solo"))
          for (const r of batch) n.entry[r] = { st: "retry", att: n.entry[r]?.att ?? 0, next: tnow, cap: Math.ceil(size / 2), ...(n.entry[r]?.cr ? { cr: true } : {}) };
        for (const r of batch) n.tb[r] = Math.min(n.tb[r]! + 1, R);
      } else {
        if (fromCrash && s.hit.length > 1) bad = "I8: a row charged for a crash of a batch of several rows";
        for (const r of batch) charge(n, r, tnow, fromCrash);
      }
      noMarker(n);
      n.hit = [];
      n.phase = { stage: "end", batch, tnow, fired, fromCrash };
      out.push({ label: "record failure", next: n, progress: true, bad });
    }
    if (s.phase.stage === "end") {
      const n = clone(s);
      n.cache = null;
      n.phase = { stage: "idle" };
      n.pr = 0;
      n.crashed = false;
      n.dur = null;
      arm(n);
      out.push({ label: "rearm", next: n, progress: true });
    }
    if (!s.booted && s.pendingWake && idle) {
      const n = clone(s);
      boot(n);
      n.pendingWake = false;
      arm(n);
      out.push({ label: "the deploy's arm walk wakes the shard", next: n, progress: true });
    }
    if (s.crashes > 0 && (s.booted || !idle)) {
      const n = clone(s);
      n.crashes--;
      // A failed alarm (see dieInTurn). The deferral is the durable alarm the gated turn set (the gate's own retry), so
      // it survives the crash.
      if (s.phase.stage !== "idle") {
        dieInTurn(n, s.phase.fired, s.phase.stage === "selected" ? [s.phase.batch[0]!] : []);
        // (single binding) The rows the turn was running, until the next turn records the marker.
        if (!job.multi && !s.phase.fromCrash && s.phase.stage !== "end") n.hit = [...s.phase.batch];
      }
      n.booted = false;
      n.cache = null;
      n.phase = { stage: "idle" };
      out.push({ label: idle ? "crash (eviction)" : "crash in the turn", next: n, progress: false });
    }
    if (s.deploys > 0 && idle) {
      const n = clone(s);
      n.deploys--;
      n.present = !n.present;
      n.booted = false;
      n.cache = null;
      n.deferUntil = null;
      if (job.deploy === "rollback") {
        n.rolledBack = !n.present;
        if (n.present && !bug("rollback-kept")) {
          // Forward again: what nobody maintained goes, and every row starts over; a lease whose job still runs stays, and
          // its end starts a new episode.
          for (let r = 0; r < R; r++) {
            const e = n.entry[r];
            n.entry[r] = e?.st === "leased" && n.job[r] !== null && n.job[r] !== "patch" && !bug("rollback-drops-lease") ? { st: "leased", att: 0, next: e.next, cap: e.cap, w: true } : null;
            endEpisode(n, r);
          }
          noMarker(n);
          n.hit = [];
        }
      } else if (!n.present) {
        n.entry = n.entry.map(() => null);
        noMarker(n);
        n.suspect = n.suspect.map(() => false);
      }
      n.pendingWake = n.present && !bug("no-arm-walk");
      out.push({ label: job.deploy === "rollback" ? (n.present ? "forward again" : "rollback") : n.present ? "deploy adds the .due" : "deploy removes the .due", next: n, progress: false });
    }
    return out;
  };

  const invariant = (s: State): string | null => {
    if (s.phase.stage === "idle") {
      const deliverable = [...Array(R).keys()].filter((r) => eff(s, r) !== null);
      if (!s.pendingWake)
        for (const r of deliverable) {
          const bound = Math.max(eff(s, r)! + C, s.now + (s.crashed ? 1 : 0), s.deferUntil ?? -1);
          if (s.alarm === null || s.alarm > Math.min(bound, HORIZON)) return "I1: a deliverable row with no alarm at or before it (lost row)";
        }
      if (s.booted && !deliverable.length && !s.inflight && s.alarm !== null) return "I2: an idle shard arms the alarm for the due binding";
    }
    // While rolled back, the entries describe rows nobody watches.
    if (!s.rolledBack) for (let r = 0; r < R; r++) {
      if (s.d[r]! > A + s.tb[r]! + (s.cc[r]! > 0 ? 1 : 0)) return "I3: more deliveries than the retry budget in one episode";
      const e = s.entry[r];
      const succeeds = job.behaviors[r] === "good" || job.behaviors[r] === "mover";
      if (e?.st === "parked" && succeeds && s.cc[r]! < PARKING_CRASHES) return "I4: a row whose handler always succeeds was parked without A crash charges";
      if (e?.st === "parked" && s.d[r]! < A) return "I5: a row parked without A deliveries in its episode";
      if (s.present && e?.st === "leased" && (s.job[r] === null || s.job[r] === "patch")) return "I9: a leased row whose job has ended (it is never released)";
    }
    return null;
  };

  const quiescentProblem = (s: State, progress: boolean): string | null => {
    // Checked once the clock is spent (before that, a tick may still bring the alarm due; I1 covers its placement).
    if (progress || s.now < T) return null;
    for (let r = 0; r < R; r++) {
      const x = eff(s, r);
      const wake = s.now + (s.crashed ? 1 : 0);
      if (x !== null && x + C <= s.now && (s.alarm === null || s.alarm > wake)) return "liveness: a quiescent shard leaves a due row undelivered";
    }
    return null;
  };

  const initial: State[] = [];
  const values = [null, 0, 1, HORIZON];
  for (const a of values)
    for (const b of values) {
      const s: State = {
        due: [a, b],
        entry: [null, null],
        job: [null, null],
        d: [0, 0],
        tb: [0, 0],
        cc: [0, 0],
        inflight: null,
        msize: 0,
        amb: false,
        suspect: [false, false],
        dur: null,
        hit: [],
        alarm: null,
        pr: 0,
        crashed: false,
        gated: false,
        booted: true,
        cache: null,
        deferUntil: null,
        phase: { stage: "idle" },
        now: 0,
        present: job.deploy !== "add",
        rolledBack: false,
        pendingWake: false,
        writes: WRITES,
        crashes: CRASHES,
        deploys: job.deploy === "none" ? 0 : job.deploy === "rollback" ? 2 : 1,
        gateCloses: job.gate ? 1 : 0,
        retries: job.operator ? 1 : 0,
      };
      arm(s);
      initial.push(s);
    }

  const ids = new Map<string, number>();
  const states: State[] = [];
  const parent: Array<[number, string] | null> = [];
  const succ: number[][] = [];
  const trace = (id: number): string[] => {
    const out: string[] = [];
    for (let at: number | null = id; at !== null;) {
      const p: [number, string] | null = parent[at]!;
      out.push(p ? `${p[1]} → ${show(states[at]!)}` : `init ${show(states[at]!)}`);
      at = p ? p[0] : null;
    }
    return out.reverse();
  };
  const add = (s: State, from: [number, string] | null): number => {
    const k = JSON.stringify(s);
    const have = ids.get(k);
    if (have !== undefined) return have;
    const id = states.length;
    ids.set(k, id);
    states.push(s);
    parent.push(from);
    succ.push([]);
    return id;
  };
  for (const s of initial) add(s, null);
  let transitions = 0;
  for (let i = 0; i < states.length; i++) {
    const s = states[i]!;
    const bad = safety ? invariant(s) : null;
    if (bad) throw new ModelViolation(bad, trace(i));
    const ss = steps(s);
    const q = quiescentProblem(
      s,
      ss.some((x) => x.progress),
    );
    if (q) throw new ModelViolation(q, trace(i));
    for (const st of ss) {
      transitions++;
      const to = add(st.next, [i, st.label]);
      if (safety && st.bad) throw new ModelViolation(st.bad, [...trace(i), `${st.label} → ${show(st.next)}`]);
      succ[i]!.push(to);
    }
  }

  // Cycle search (iterative DFS, three colors): any cycle is a busy loop.
  const color = new Uint8Array(states.length);
  for (let root = 0; root < states.length; root++) {
    if (color[root]) continue;
    const stack: Array<[number, number]> = [[root, 0]];
    color[root] = 1;
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const [v, i] = top;
      const next = succ[v]![i];
      if (next === undefined) {
        color[v] = 2;
        stack.pop();
        continue;
      }
      top[1]++;
      if (color[next] === 1) {
        const loop = stack.slice(stack.findIndex(([x]) => x === next)).map(([x]) => show(states[x]!));
        throw new ModelViolation("liveness: a cycle with every budget fixed (busy loop)", [...trace(next), "loop:", ...loop]);
      }
      if (!color[next]) {
        color[next] = 1;
        stack.push([next, 0]);
      }
    }
  }
  return { states: states.length, transitions };
}

function show(s: State): string {
  const rows = s.due.map((d, r) => {
    const e = s.entry[r];
    return `r${r}{due ${d}${e ? ` ${e.st} a${e.att} @${e.next}${e.cap < B ? ` cap${e.cap}` : ""}` : ""}${s.job[r] ? ` job:${s.job[r]}` : ""} d${s.d[r]}}`;
  });
  const ph = s.phase.stage === "idle" ? "idle" : `${s.phase.stage}[${s.phase.batch.join(",")}]@${s.phase.tnow}`;
  const flags = [
    s.present ? "" : s.rolledBack ? "(rolled back)" : "(no .due)",
    s.booted ? "" : "(down)",
    s.inflight ? `marker[${s.inflight.join(",")}]${s.amb ? "(ambiguous)" : ""}${s.msize > s.inflight.length ? `(of ${s.msize})` : ""}` : "",
    s.gated ? "gated" : "",
    s.deferUntil !== null ? `defer@${s.deferUntil}` : "",
    s.crashed ? "crashed" : "",
    s.suspect.some(Boolean) ? `suspect[${s.suspect.map((x, r) => (x ? r : -1)).filter((r) => r >= 0).join(",")}]` : "",
    s.cache ? `cache ${s.cache.at}/r${s.cache.head}` : "",
  ].filter(Boolean);
  return `now ${s.now} alarm ${s.alarm} ${rows.join(" ")} ${ph} ${flags.join(" ")}`;
}
