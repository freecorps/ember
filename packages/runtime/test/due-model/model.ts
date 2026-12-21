// The due-index protocol's model (#247, docs/design/due-indexes.md §9): the alarm-minimum cache, the batches, the
// retries, the parking, the in-flight marker and the deploys of ONE due index on ONE shard, explored exhaustively at
// small bounds. Pure TypeScript (no workerd API, no dependency): a breadth-first search over every reachable state, then
// a cycle search over the reachable graph. It runs in the `runtime` Vitest project like any other file (all 30 jobs and
// the seeded bugs in about 2 s).
//
// Bounds: 2 rows, the clock 0..T (T = 2; the value 3 = HORIZON stands for "later than the bound"), maxAttempts A = 2,
// batch B = 2, the backoff after attempt n is n ticks. Per job: each row's handler behavior ("good" makes it not due,
// by clearing the field or rescheduling it one tick ahead; "leave" returns and leaves it due; "throw" throws; "flaky"
// does any of the three on each delivery) and the deploy (none; one that removes the `.due`; one that adds it to a
// table whose rows are already due). Environment budgets: 2 app writes, 1 crash, the job's deploy.
//
// State: per row its due value (null or 0..3) and its `_ember_due` entry (none, or { st: retry | solo | parked,
// attempts, nextAt }); the persisted in-flight marker (`due_inflight`: the batch selected and not yet committed or
// recorded); the instance (booted, the cached minimum { at, head } or unknown, the turn's phase); the persisted alarm;
// the clock; whether the index exists; whether a deploy that added it still waits for the shard's first wake.
// Bookkeeping for the checks: deliveries and thrown multi-row batches per row in its current episode.
//
// Steps follow the design (§4, §5): `write` is an app commit (un-parks the row: deletes its entry and takes it out of the
// in-flight marker; updates the cached minimum incrementally, dropping it when the written row is the head; arms in the
// same output gate); `fire` is an alarm turn (re-reads; an in-flight marker left by a crash is recorded as a thrown
// batch; otherwise it selects up to B due rows in index order, skipping parked rows and rows backing off, a row marked
// solo running alone, and makes the marker durable before the handler runs); `handle` is the handler's transaction with
// the engine's post-check (a row still due is charged one attempt: backoff, then parked at A; the marker cleared);
// `record` writes a thrown batch's failure in its own transaction (a multi-row batch marks its rows solo and charges
// nothing; a solo row is charged); `rearm` ends the turn. Faults: `crash` (memory lost, the persisted alarm and marker
// kept: the platform retries a failed alarm) and `deploy` (the index added or removed, the instance restarted; a removal
// drops the index's entries and marker). `wake` is the first request after a deploy that added the index.
//
// Checks. Safety, per state: I1 no lost row (outside a turn, every deliverable row has the alarm at or before it), I2
// an idle shard arms nothing for the index, I3 bounded deliveries (A per episode, plus one per thrown multi-row batch),
// I4 a row whose handler always succeeds never parks, I5 a parked row had A deliveries in its episode. Liveness: the
// reachable graph has no cycle (every environment budget is finite, so a cycle is a busy loop: turns that change
// nothing), and a quiescent state (no turn step enabled) leaves no row due at `now` undelivered.
//
// Seeded bugs (due-bugs.test.ts): "stale-cache" (a commit does not lower the cached minimum), "head-kept" (a write
// of the head row keeps the cached minimum), "parked-in-min" (the minimum counts parked rows), "no-park" (a row left
// due is not charged), "handler-unparks" (the handler's own write resets the row's attempts), "batch-charges-all" (a
// thrown batch charges every row in it), "no-solo" (a thrown batch is retried as the same batch, charging nothing),
// "no-unpark" (an app write leaves the row's entry), "no-inflight" (no durable marker: a batch that crashes the isolate
// is delivered again uncharged), "inflight-survives-write" (an app write leaves the row in the marker). The model found
// the last two in the design's first draft.

export type Behavior = "good" | "leave" | "throw" | "flaky";
export type DeployKind = "none" | "remove" | "add";
export type DueBug =
  | "stale-cache"
  | "head-kept"
  | "parked-in-min"
  | "no-park"
  | "handler-unparks"
  | "batch-charges-all"
  | "no-solo"
  | "no-unpark"
  | "no-inflight"
  | "inflight-survives-write";
export type DueJob = { behaviors: [Behavior, Behavior]; deploy: DeployKind };

const R = 2;
const T = 2;
const HORIZON = 3;
const A = 2;
const B = 2;
const WRITES = 2;
const CRASHES = 1;

type Entry = {
  st: "retry" | "solo" | "parked";
  att: number;
  next: number;
} | null;
type Phase = { stage: "idle" } | { stage: "selected" | "threw" | "end"; batch: number[]; tnow: number };
type Cache = { at: number | null; head: number } | null;

interface State {
  due: (number | null)[];
  entry: Entry[];
  /** Deliveries in the row's current episode (since it was last written by the app or made not due by its handler). */
  d: number[];
  /** Thrown multi-row batches that held the row in its current episode. */
  tb: number[];
  booted: boolean;
  /** The persisted in-flight marker (`due_inflight`): the batch selected and not yet committed or recorded. */
  inflight: number[] | null;
  cache: Cache;
  phase: Phase;
  alarm: number | null;
  now: number;
  present: boolean;
  pendingWake: boolean;
  writes: number;
  crashes: number;
  deploys: number;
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
  d: [...s.d],
  tb: [...s.tb],
  cache: s.cache ? { ...s.cache } : null,
  inflight: s.inflight ? [...s.inflight] : null,
  phase: s.phase.stage === "idle" ? { stage: "idle" } : { ...s.phase, batch: [...s.phase.batch] },
});

const key = (s: State): string => JSON.stringify(s);

export function dueJobs(): DueJob[] {
  const kinds: Behavior[] = ["good", "leave", "throw", "flaky"];
  const out: DueJob[] = [];
  for (let i = 0; i < kinds.length; i++)
    for (let j = i; j < kinds.length; j++) for (const deploy of ["none", "remove", "add"] as const) out.push({ behaviors: [kinds[i]!, kinds[j]!], deploy });
  return out;
}

/** `safety: false` leaves the per-state invariants out, so the liveness checks alone must find a seeded bug. */
export function checkDue(job: DueJob, bugs: ReadonlySet<DueBug> = new Set(), opts: { safety?: boolean } = {}): { states: number; transitions: number } {
  const bug = (b: DueBug) => bugs.has(b);
  const eligible = (s: State, r: number) => s.present && s.due[r] !== null;
  /** When the row is next deliverable (null: never: not eligible, or parked). */
  const eff = (s: State, r: number, countParked = false): number | null => {
    if (!eligible(s, r)) return null;
    const e = s.entry[r];
    if (!e) return s.due[r]!;
    if (e.st === "parked") return countParked ? s.due[r]! : null;
    return Math.max(s.due[r]!, e.next);
  };
  const trueMin = (s: State): { at: number | null; head: number } => {
    let at: number | null = null;
    let head = -1;
    for (let r = 0; r < R; r++) {
      const x = eff(s, r, bug("parked-in-min"));
      if (x !== null && (at === null || x < at)) [at, head] = [x, r];
    }
    return { at, head };
  };
  const arm = (s: State) => {
    if (!s.present) {
      s.alarm = null;
      return;
    }
    if (!s.cache) s.cache = trueMin(s);
    s.alarm = s.cache.at;
  };
  /** A row stops being in its current episode: its counters restart. */
  const endEpisode = (s: State, r: number) => {
    s.d[r] = 0;
    s.tb[r] = 0;
  };
  const charge = (s: State, r: number, tnow: number) => {
    const prev = s.entry[r];
    const att = (prev?.att ?? 0) + 1;
    // A row marked solo stays solo for the rest of its episode (it runs alone until it is not due or parked).
    s.entry[r] =
      att >= A
        ? { st: "parked", att, next: HORIZON }
        : {
            st: prev?.st === "solo" ? "solo" : "retry",
            att,
            next: Math.min(tnow + att, HORIZON),
          };
  };

  const steps = (s: State): Array<{ label: string; next: State; progress: boolean }> => {
    const out: Array<{ label: string; next: State; progress: boolean }> = [];
    const idle = s.phase.stage === "idle";
    if (s.now < T) {
      const n = clone(s);
      n.now++;
      out.push({ label: "tick", next: n, progress: false });
    }
    if (idle && s.writes > 0) {
      for (let r = 0; r < R; r++) {
        for (const v of [null, s.now, Math.min(s.now + 1, HORIZON)]) {
          const n = clone(s);
          n.writes--;
          if (!n.booted) {
            n.booted = true;
            n.pendingWake = false;
            n.cache = null;
          }
          const wasHead = n.cache !== null && n.cache.head === r;
          n.due[r] = v;
          if (!bug("no-unpark")) n.entry[r] = null;
          // The write also takes the row out of a persisted in-flight marker (a crash's batch from its previous episode).
          if (n.inflight && !bug("inflight-survives-write")) {
            const left = n.inflight.filter((x) => x !== r);
            n.inflight = left.length ? left : null;
          }
          endEpisode(n, r);
          if (n.cache && !bug("stale-cache")) {
            if (wasHead && !bug("head-kept")) n.cache = null;
            else {
              const x = eff(n, r);
              if (x !== null && (n.cache.at === null || x < n.cache.at)) n.cache = { at: x, head: r };
            }
          }
          arm(n);
          out.push({ label: `write r${r}=${v}`, next: n, progress: false });
        }
      }
    }
    if (idle && s.alarm !== null && s.alarm <= s.now) {
      const n = clone(s);
      n.booted = true;
      n.pendingWake = false;
      n.cache = null;
      if (n.inflight) {
        // The previous turn died between selecting this batch and committing or recording it: recorded as a throw.
        n.phase = { stage: "threw", batch: n.inflight, tnow: n.now };
        out.push({
          label: `fire: in-flight batch [${n.inflight.join(",")}] recorded as thrown`,
          next: n,
          progress: true,
        });
      } else {
        const batch: number[] = [];
        if (n.present) {
          const ready = [...Array(R).keys()]
            .filter((r) => eligible(n, r) && n.entry[r]?.st !== "parked" && (eff(n, r) ?? Infinity) <= n.now)
            .sort((x, y) => n.due[x]! - n.due[y]! || x - y);
          if (ready.length && n.entry[ready[0]!]?.st === "solo") batch.push(ready[0]!);
          else for (const r of ready) if (batch.length < B && n.entry[r]?.st !== "solo") batch.push(r);
        }
        for (const r of batch) n.d[r] = Math.min(n.d[r]! + 1, A + R + 1);
        if (batch.length && !bug("no-inflight")) n.inflight = [...batch];
        n.phase = {
          stage: batch.length ? "selected" : "end",
          batch,
          tnow: n.now,
        };
        out.push({
          label: `fire [${batch.join(",")}]`,
          next: n,
          progress: true,
        });
      }
    }
    if (s.phase.stage === "selected") {
      const { batch, tnow } = s.phase;
      type Outcome = "clear" | "resched" | "leave" | "throw";
      const options = (r: number): Outcome[] => {
        switch (job.behaviors[r]!) {
          case "good":
            return ["clear", "resched"];
          case "leave":
            return ["leave"];
          case "throw":
            return ["throw"];
          case "flaky":
            return ["clear", "leave", "throw"];
        }
      };
      const combos: Outcome[][] = batch.reduce<Outcome[][]>((acc, r) => acc.flatMap((c) => options(r).map((o) => [...c, o])), [[]]);
      for (const combo of combos) {
        const n = clone(s);
        if (combo.includes("throw")) {
          n.phase = { stage: "threw", batch, tnow };
          out.push({
            label: `handle throws [${combo.join(",")}]`,
            next: n,
            progress: true,
          });
          continue;
        }
        batch.forEach((r, i) => {
          const o = combo[i]!;
          if (o === "clear") n.due[r] = null;
          else if (o === "resched") n.due[r] = Math.min(tnow + 1, HORIZON);
          // "leave" patches another field: the row is written, its due value unchanged.
          if (bug("handler-unparks")) n.entry[r] = null;
        });
        // The engine's post-check, in the handler's transaction.
        for (const r of batch) {
          const still = n.due[r] !== null && n.due[r]! <= tnow;
          if (!still) {
            n.entry[r] = null;
            endEpisode(n, r);
          } else if (!bug("no-park")) charge(n, r, tnow);
        }
        n.cache = null;
        n.inflight = null;
        n.phase = { stage: "end", batch, tnow };
        out.push({
          label: `handle ok [${combo.join(",")}]`,
          next: n,
          progress: true,
        });
      }
    }
    if (s.phase.stage === "threw") {
      const { batch, tnow } = s.phase;
      const n = clone(s);
      if (batch.length > 1 && !bug("batch-charges-all")) {
        if (!bug("no-solo")) for (const r of batch) n.entry[r] = { st: "solo", att: n.entry[r]?.att ?? 0, next: tnow };
        for (const r of batch) n.tb[r] = Math.min(n.tb[r]! + 1, R);
      } else for (const r of batch) charge(n, r, tnow);
      n.inflight = null;
      n.phase = { stage: "end", batch, tnow };
      out.push({ label: "record failure", next: n, progress: true });
    }
    if (s.phase.stage === "end") {
      const n = clone(s);
      n.cache = null;
      n.phase = { stage: "idle" };
      arm(n);
      out.push({ label: "rearm", next: n, progress: true });
    }
    if (!s.booted && s.pendingWake && idle) {
      const n = clone(s);
      n.booted = true;
      n.pendingWake = false;
      n.cache = null;
      arm(n);
      out.push({
        label: "wake (first request after the deploy)",
        next: n,
        progress: true,
      });
    }
    if (s.crashes > 0 && (s.booted || !idle)) {
      const n = clone(s);
      n.crashes--;
      n.booted = false;
      n.cache = null;
      n.phase = { stage: "idle" };
      out.push({ label: "crash", next: n, progress: false });
    }
    if (s.deploys > 0) {
      const n = clone(s);
      n.deploys--;
      n.present = !n.present;
      n.booted = false;
      n.cache = null;
      n.phase = { stage: "idle" };
      // A removed `.due` drops its entries and its in-flight marker (at the new version's first wake, §6.4).
      if (!n.present) {
        n.entry = n.entry.map(() => null);
        n.inflight = null;
      }
      n.pendingWake = n.present;
      out.push({
        label: n.present ? "deploy adds the .due" : "deploy removes the .due",
        next: n,
        progress: false,
      });
    }
    return out;
  };

  const invariant = (s: State): string | null => {
    if (s.phase.stage === "idle") {
      for (let r = 0; r < R; r++) {
        const x = eff(s, r);
        if (x === null || s.pendingWake) continue;
        if (s.alarm === null || s.alarm > Math.max(x, s.now)) return "I1: a deliverable row with no alarm at or before it (lost row)";
      }
      if (s.booted && [...Array(R).keys()].every((r) => eff(s, r) === null) && s.alarm !== null) return "I2: an idle shard arms the alarm for the due index";
    }
    for (let r = 0; r < R; r++) {
      if (s.d[r]! > A + s.tb[r]!) return "I3: more deliveries than the retry budget in one episode";
      const e = s.entry[r];
      if (e?.st === "parked" && job.behaviors[r] === "good") return "I4: a row whose handler always succeeds was parked";
      if (e?.st === "parked" && s.d[r]! < A) return "I5: a row parked without A deliveries in its episode";
    }
    return null;
  };

  const quiescentProblem = (s: State, progress: boolean): string | null => {
    if (progress) return null;
    for (let r = 0; r < R; r++) {
      const x = eff(s, r);
      if (x !== null && x <= s.now) return "liveness: a quiescent shard leaves a due row undelivered";
    }
    return null;
  };

  // Initial states: every due value per row, the alarm armed from them.
  const initial: State[] = [];
  const values = [null, 0, 1, HORIZON];
  for (const a of values)
    for (const b of values) {
      const s: State = {
        due: [a, b],
        entry: [null, null],
        d: [0, 0],
        tb: [0, 0],
        booted: true,
        inflight: null,
        cache: null,
        phase: { stage: "idle" },
        alarm: null,
        now: 0,
        present: job.deploy !== "add",
        pendingWake: false,
        writes: WRITES,
        crashes: CRASHES,
        deploys: job.deploy === "none" ? 0 : 1,
      };
      arm(s);
      initial.push(s);
    }

  // Breadth-first search with parents for traces; the graph is kept for the cycle search.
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
    const k = key(s);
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
    const bad = opts.safety === false ? null : invariant(s);
    if (bad) throw new ModelViolation(bad, trace(i));
    const ss = steps(s);
    const q = quiescentProblem(
      s,
      ss.some((x) => x.progress),
    );
    if (q) throw new ModelViolation(q, trace(i));
    for (const st of ss) {
      transitions++;
      succ[i]!.push(add(st.next, [i, st.label]));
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
    return `r${r}{due ${d}${e ? ` ${e.st} a${e.att} @${e.next}` : ""} d${s.d[r]}}`;
  });
  const ph = s.phase.stage === "idle" ? "idle" : `${s.phase.stage}[${s.phase.batch.join(",")}]@${s.phase.tnow}`;
  return `now ${s.now} alarm ${s.alarm} ${rows.join(" ")} ${ph}${s.present ? "" : " (no .due)"}${s.booted ? "" : " (down)"}${s.cache ? ` cache ${s.cache.at}/r${s.cache.head}` : ""}`;
}
