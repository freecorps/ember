// Sub-model A1a (docs/design/catalog.md §12.1): registration, the gate and the server-side backoff (§4.2, §5), the
// server side with one client mutation per shard. Slice 1 checks it with the crash fault; slice 4a1 adds the
// hibernation-eviction jobs (the fault kind is a scenario dimension, Z7).
//
// Eviction (4a1, Z7, AA2, BB3). A hibernation eviction needs an idle shard: no registration in flight (the in-shard
// retries' timers and an RPC keep it in memory), so the step is enabled only then. It clears memory, never storage: the
// held entry is lost, but its socket stays open and carries `hold` (the attachment), and the persisted backoff stays.
// The mutation is then "lost" (`l`), the wake pending (`W`). **The wake is its own step**, enabled by the alarm armed
// at ≤ `dir_reg_until` (or by any incoming call): the boot scan cuts every socket carrying `hold`, keeps it as a lost
// holder until the period's end when the period still runs, and closes it with 1013 at once otherwise. A lost holder is
// closed by the period's outcome: a failure closes it as it closes what is held, a success closes it at once (its
// mutation is gone from `pending`; the client resends and the registered shard commits). Seeded bug 30 records held
// mutations only in memory (no `hold`): the eviction leaves a socket nobody closes (`o`), which liveness catches; bug 35
// closes the `hold` sockets at the boot at once, which the BB3 check catches.
//
// Actors: shards S0..S(k-1) (same kind, bucket b0; symmetric, so states are canonical under their permutation), b0, b1
// (it only receives misrouted calls, I3: a shard whose secret names another layout routes there and is refused), the
// root as an abstract `dirOccupy` answer (ok, not adopted, failed), and `global:main` (new code: forward to b0 and
// write the legacy row before acking with the layout; old code: today's legacy write and a `global`-mode ack).
//
// Every registration trigger (the boot, a due job, an import batch, the idle alarm, a re-announce, a resend, the
// period's alarm) is one attempt step enabled in every state where it may call the bucket (BB2). An attempt is the §4.2
// path: the bucket (b0, or b1 for another layout), then on a refusal the forward through `global:main`; so an attempt
// calls each bucket at most once, and the per-period bound counts attempts, per bucket (§5). In the `buckets` layout,
// outside the failure state, an attempt sequence has 3 in-shard attempts, whose failure enters the failure state. In
// the `global` layout the gate is today's (`openCatalogGate`, K2): one `registerShard` call, and its failure answers
// what was held with a final result. In the failure state the clock is a step ("period running" → "period ended"), and
// only the period's one attempt may run once it ended; its failure doubles the backoff (capped) and closes what was
// held (1013: the client resends), its success commits.
//
// The period's attempt is persisted (D-23, §5): the attempt step records it (`A`, the 4a1 runtime's meta field beside
// `dir_reg_backoff`/`dir_reg_until`) in the transaction that sends it, so "one bucket RPC per period" holds across
// crashes. A boot that finds it recorded and unanswered counts it as the period's failed attempt: the backoff doubles
// and a new period starts, in one transaction (the answer to the old instance is dropped). Seeded bug "16-crash" keeps
// the attempt in memory only (a crash forgets it), which reviewer A's 13-step trace showed the checks must catch.
//
// A forward carries the `global:main` instance that sent it (D-28): b0's answer to a crashed instance's call reaches no
// one, as an RPC's answer reaches only its caller, and never settles the new instance's forward of the same shard
// instance's retry. Seeded bug "gm-fwd" matches answers by (shard, instance) only, as the model did before.
//
// Bounds. S: one shard, backoff levels 0..1, one crash. F: two symmetric shards, backoff levels 0..2, one crash.
// Messages are not capped by a rule: a shard's instance has one registration in flight (the protocol's own rule), and
// every reachable state stays inside the vector, which `outside` enforces (the run throws otherwise). Per shard and
// instance: ≤ 3 calls in flight or waiting (one live chain of ≤ 2 entries, a forward's two legs, plus ≤ 1 orphaned leg
// of a crashed `global:main`), with ≤ 3 instances (epochs 0..2: the job's one crash and the rollback's restart). This
// deviates from §12.1's S bound (≤ 1 message in flight) on purpose: the rule "an attempt waits until no call of the
// shard, an older instance's included, is in flight" would remove the race the instance epoch exists for (a new
// instance's call while an older one's is still in flight), so a stale answer reaching the new instance would never
// be explored. No job applies it, at S or at F (D-26). Measured maxima at S: 6 calls per shard, 3 per instance; one root message in flight. Faults: one
// crash of a shard, b0 or `global:main` per job; a failed RPC (b0, the root or `global:main` unavailable) is a fault
// step too (F12), unbounded in count; the version change (a rollback to a release without the secret: every actor
// restarts, persisted state stays) is the job's scenario dimension.
//
// Where the stale-call race is explored (D-26). S explores it exhaustively for one shard in every scenario, with two
// and with three instances. At F (two shards sharing b0's waiting calls and its one `dirOccupy`), from probes that
// search each row for the state:
//   - two instances of a shard with calls at b0 at once: rows 0 (absent / new: the forward, depth 5), 3 (ours / old:
//     direct, depth 3), 4 (other / new: b1's refusal, then the forward, depth 9) and 2;
//   - three instances (the crash and the rollback's restart): row 2, the only F row where they can meet at b0 (a third
//     instance needs the rollback, and after it an unregistered shard reaches b0 only through the new `global:main`;
//     rows 2 and 5 are the rollback rows, and row 5's old `global:main` never forwards). Row 2 reaches it within 8 steps:
//     a shard's epoch-2 forward and its epoch-0 call at b0, with the other shard's call waiting there. Row 2 used to
//     run with that rule as a stated reduction, under which no state has a third instance's call at b0 beside an older
//     one's (re-check N2); since D-28 it fits its budget unreduced;
//   - off b0: row 5 (b1 and the old `global:main`).
//
// Checks (safety): no rejection in the `buckets` layout (W1), no bucket call while a period runs and at most one
// attempt per period, across crashes (X-M1, BB2, D-23), a socket closed only at its period's end (BB3), a held
// mutation answered within one period (I12), every gated commit covered by a row in b0 or in the legacy table (F1, I3),
// `global:main` settling a forward only with its own call's answer (D-28). Every check reads a ghost that the
// protocol's own steps set (never a seed's branch), and a seeded bug shows each is wired. Liveness (F12): every waiting
// gate opens, every shard registers, every mutation is final.
//
// Measured (slice 1, #218; Apple M3, 8 cores, 16 GB, Node 24; the compact checker of D-24, `checker.ts`). §12.1's
// estimates: ≈ 37 B per state (measured 45–76 B at large jobs, §12.1 now says why), 2–5·10⁵ transitions/s, A1a F ≤
// 9.96·10⁷ states per job, S ≤ 3.83·10⁵.
//   S (`test:model`: the 10 jobs with safety and liveness, the checker's own tests, POR against no POR and the seeded
//   bugs; 4 s in all): the largest job, other/new/rollback, has 222,115 states (9.6·10⁵ safety and 1.9·10⁶ liveness
//   transitions, 2.2 s, 9.9·10⁵ transitions/s, 63 B per state, 117 MB peak RSS), under §12.1's S estimate and the
//   2.5·10⁶ S budget; the next, ours/new/rollback, 43,877. Each seeded bug is found in ≤ 30 ms (1 to 13 steps).
//   F (`test:model:f <row>`, one process per row under the heavy lock; POR, safety only, budget 10⁸):
//     row  scenario                  states        transitions   wall      transitions/s  B/state  peak RSS
//     0    absent / new / none           49,588        220,318     0.4 s   591,119        91        77 MB
//     1    absent / old / none            4,730         19,028     0.1 s   367,860        734       64 MB
//     2    ours / new / rollback     48,316,363    297,107,416   477.8 s   621,833        58      3.50 GB
//     3    ours / old / none            246,712      1,004,792     1.4 s   741,345        48       103 MB
//     4    other / new / none         2,401,782     10,610,374    16.1 s   657,564        69       429 MB
//     5    other / old / rollback     7,799,176     47,534,100    65.9 s   720,821        45       732 MB
//   Slice 4a1 (same machine; the crash rows above unchanged): the 10 eviction S jobs reach 100 to 21,245 states (the
//   largest other/new/rollback, 0.17 s); the S suite with all 20 jobs and the seeded bugs takes ≈ 10 s, bugs 30 and 35
//   ≈ 3 s each. The eviction F rows (fault: eviction):
//     6    absent / new / none            3,337          9,924     0.1 s   266,373        1041      69 MB
//     7    ours / old / none             59,860        186,996     0.4 s   695,707        71        81 MB
//     8    other / old / rollback     1,966,986     10,418,293    14.2 s   741,402        44       290 MB
//   No row is reduced. Before D-28, row 2 passed 10⁸ states unreduced (876 s, 6.6 GB RSS); D-28's `global` gate (one
//   call, no in-shard retries) removes more states than the `global:main` instance adds. Peak RSS is the process's;
//   the V8 heap stays ≤ 70 MB.
//   Bytes per state: 45–69 B at the rows above 10⁵ states against §12.1's planned 37 B, since the visited set is 12 B
//   per slot at a load factor between 0.25 and 0.5 after a doubling (24–48 B per state, §12.1 counts 16 B), plus a 5 B
//   parent record, a sleep bitset and the two frontier layers. Transitions/s: 6.2–7.4·10⁵ at those rows, above
//   §12.1's 2–5·10⁵. The collision probability (n²/2⁶⁵) of the largest job, row 2, is 6.3·10⁻⁵.

import type { Model, Step } from "./checker.ts";

export type Secret = "absent" | "ours" | "other";
export interface A1aScenario {
  secret: Secret;
  globalMain: "new" | "old";
  version: "none" | "rollback";
  fault: "crash" | "eviction";
}
export interface A1aBounds {
  shards: 1 | 2;
  maxBackoff: number;
}
export const A1A_S: A1aBounds = { shards: 1, maxBackoff: 1 };
export const A1A_F: A1aBounds = { shards: 2, maxBackoff: 2 };

/**
 * Seeded bugs (catalog §12.1) this sub-model must catch: 16 (a trigger that calls the bucket while the backoff is
 * active); "16-crash", its crash variant (D-23: the period's attempt kept in memory only, so a crash forgets it and the
 * boot calls again in the same period); and, as extra A1a variants of B2's two (slice 1 has no B2), 1 (the gate limited
 * to `.e2ee()` schemas) and 2 (a gate failure answered with a final result). "bb3" (the third in-shard failure closes
 * held sockets at once) and "i12" (a failed period leaves what it held held) show the BB3 and I12 checks are wired.
 * 4a1's eviction jobs add 30 (held mutations recorded in memory only, no `hold`: liveness) and 35 (a boot closing the
 * `hold` sockets at once instead of at the period's end: BB3). "gm-fwd" matches a forward's
 * answer to `global:main`'s waiter by (shard, instance) only, so the answer to a crashed `global:main` instance's call
 * settles the new instance's forward of a retry (what the model itself did before D-28, CodeRabbit's slice-1 finding).
 */
export type A1aBug = 1 | 2 | 16 | "16-crash" | "bb3" | "i12" | "gm-fwd" | 30 | 35;

/**
 * A mutation: pending (its frame on the way), held, resent (closed with 1013, the resend on the way), committed,
 * rejected; lost (its held entry cleared by an eviction, its socket open and carrying `hold`); orphaned (seeded bug 30:
 * lost with no `hold`, so no boot scan finds the socket).
 */
type Mut = "p" | "h" | "r" | "c" | "x" | "l" | "o";
const MUTS: readonly Mut[] = ["p", "h", "r", "c", "x", "l", "o"];
/** Targets: b0, b1, `global:main`. */
const T_B0 = 0;
const T_B1 = 1;
const T_GM = 2;
const TARGET = ["b0", "b1", "gm"] as const;

interface Shard {
  /** Persisted `dir_layout`. */
  L: number;
  /** Persisted registration: bit 1 `dir_registered`, bit 2 `catalog_registered`. */
  R: number;
  /** Persisted failure state: 0 none, else the backoff level (1 s, 2 s, ... capped). */
  B: number;
  /** The clock: 1 once `now ≥ dir_reg_until`. */
  E: number;
  /** Persisted: the period's attempt was sent (D-23). */
  A: number;
  /** The registration in flight: 0, or 1 + 3·k + target, with k the attempt (1..3 in-shard, 0 the period's). */
  g: number;
  /**
   * Instance epoch 0..2 (a crash starts a new instance; answers to an older one are dropped). Three instances at most:
   * the job's one crash and the rollback's restart. One bit would alias the first and the third instance (the third
   * would take the first one's stale answer as its own), which the slice-1 review's rerun found.
   */
  e: number;
  m: Mut;
  /** Evicted with a socket carrying `hold`: the wake (alarm, or any incoming call) is pending. */
  W: number;
  // Ghosts (the checks' bookkeeping).
  /** Bucket calls started in the current period (a crash does not reset it; a new period does). */
  a: number;
  /** The commit needed a registration row (gated by the spec's table, §5). */
  n: number;
  /** Period ends the mutation stayed held through. */
  h: number;
  /** Sticky violations: q a bucket call while a period runs, z a close before the period's end, X a rejection in `buckets`. */
  q: number;
  z: number;
  X: number;
}
const inFlight = (k: number, t: number) => 1 + 3 * k + t;
const kOf = (g: number) => ((g - 1) / 3) | 0;
const tOf = (g: number) => (g - 1) % 3;

// Messages, two bytes each when encoded: type << 6 | shard << 5 | epoch << 3 | payload (the multiset is sorted).
// A forward (`global:main`'s call to b0) and its answer carry the `global:main` instance that sent it: the answer to
// a crashed instance's call reaches no one (an RPC answers its own caller), never the new instance's waiter (D-28).
const M_B0 = 0; // dirRegister(shard, epoch); payload: 0 the shard's own call, 1 + gm instance a forward
const M_B1 = 1;
const M_GM = 2; // registerShard
const M_RT = 3; // dirOccupy, b0 → root
const M_B0R = 4; // the root's answer to b0; payload: 0 ok, 1 not adopted, 2 failed
const M_S = 5; // an answer to a shard; payload: 0 ok, 1 misrouted, 2 failed, 3 buckets-mode ack, 4 global-mode ack
const M_GMR = 6; // b0's answer to a forward; payload: gm instance << 1 | (0 ok, 1 failed)
const TYPE = ["b0", "b1", "gm", "rt", "b0r", "S", "gmr"] as const;
const S_ANS = ["ok", "mm", "f", "B", "G"] as const;
const B0R_ANS = ["ok", "na", "f"] as const;
const msg = (type: number, i: number, e: number, payload: number) => (type << 6) | (i << 5) | (e << 3) | payload;
const mType = (m: number) => m >>> 6;
const mShard = (m: number) => (m >>> 5) & 1;
const mEpoch = (m: number) => (m >>> 3) & 3;
const mPay = (m: number) => m & 7;
const shardMsg = (t: number) => t !== M_RT && t !== M_B0R;
/**
 * b0's waiting calls (shard << 4 | epoch << 2 | forward, forward = 0 or 1 + gm instance, as `M_B0`'s payload) and
 * `global:main`'s awaited forwards (shard << 2 | epoch; all of its current instance, since a crash clears them).
 */
const wait = (i: number, e: number, fwd: number) => (i << 4) | (e << 2) | fwd;
const wShard = (w: number) => w >>> 4;
const wEpoch = (w: number) => (w >>> 2) & 3;
const wFwd = (w: number) => w & 3;
const fwdWait = (i: number, e: number) => (i << 2) | e;
const qShard = (q: number) => q >>> 2;
const qEpoch = (q: number) => q & 3;

interface State {
  /** The version change happened (the secret is then absent). */
  v: number;
  /** Crashes used. */
  f: number;
  /** The schema has `.e2ee()` tables (initial choice). */
  e2: number;
  /** The root adopted the layout (initial choice; `adopt` is a progress step). */
  ra: number;
  S: Shard[];
  /** b0: rows (bit per shard), the (shards, kind) pair held, a `dirOccupy` in flight, the waiting calls. */
  b0: { rows: number; k: number; o: number; w: number[] };
  /**
   * `global:main`: legacy rows (bit per shard), its instance (0..2: the job's one crash and the rollback's restart), the
   * forwards it awaits, and the ghost y (it settled a forward with the answer to another instance's call).
   */
  gm: { leg: number; i: number; q: number[]; y: number };
  M: number[];
}

const cloneShard = (s: Shard): Shard => ({ L: s.L, R: s.R, B: s.B, E: s.E, A: s.A, g: s.g, e: s.e, m: s.m, W: s.W, a: s.a, n: s.n, h: s.h, q: s.q, z: s.z, X: s.X });
const clone = (s: State): State => ({ v: s.v, f: s.f, e2: s.e2, ra: s.ra, S: s.S.map(cloneShard), b0: { rows: s.b0.rows, k: s.b0.k, o: s.b0.o, w: [...s.b0.w] }, gm: { leg: s.gm.leg, i: s.gm.i, q: [...s.gm.q], y: s.gm.y }, M: [...s.M] });
const removeOne = (a: number[], x: number) => a.splice(a.indexOf(x), 1);
const byNumber = (x: number, y: number) => x - y;

export function a1aModel(sc: A1aScenario, bounds: A1aBounds, bugs: ReadonlySet<A1aBug> = new Set()): Model<State> {
  const K = bounds.shards;
  if (bounds.maxBackoff > 3) throw new Error("A1a encodes backoff levels 0..3");
  const secret = (st: State): Secret => (st.v ? "absent" : sc.secret);
  /** `buckets` layout knowledge (§5): the secret, or a persisted `dir_layout`. */
  const buckets = (st: State, sh: Shard) => secret(st) !== "absent" || sh.L === 1;
  const gated = (st: State, sh: Shard) => (buckets(st, sh) ? (bugs.has(1) ? st.e2 === 1 : true) : st.e2 === 1);
  /** The spec's gate (§5), independent of any bug: the commit needs a row. */
  const needsRow = (st: State, sh: Shard) => buckets(st, sh) || st.e2 === 1;
  const open = (st: State, sh: Shard) => (buckets(st, sh) ? sh.R !== 0 : (sh.R & 2) !== 0);
  /** §4.2: the secret's bucket (another layout routes to b1), the persisted layout's, or the forward. */
  const route = (st: State, sh: Shard): number => (secret(st) === "ours" ? T_B0 : secret(st) === "other" ? T_B1 : sh.L ? T_B0 : T_GM);
  const send = (st: State, i: number, e: number, t: number) => st.M.push(msg(t === T_B0 ? M_B0 : t === T_B1 ? M_B1 : M_GM, i, e, 0));
  /** The failure state applies (`buckets` only: `global` keeps today's gate). */
  const failing = (st: State, sh: Shard) => buckets(st, sh) && sh.B > 0;
  /** Shard `i`'s calls in flight or waiting anywhere (of instance `e`, or any): messages, b0's waiting calls, awaited forwards. */
  const callsOf = (st: State, i: number, e?: number) =>
    st.M.filter((m) => shardMsg(mType(m)) && mShard(m) === i && (e === undefined || mEpoch(m) === e)).length +
    st.b0.w.filter((w) => wShard(w) === i && (e === undefined || wEpoch(w) === e)).length +
    st.gm.q.filter((q) => qShard(q) === i && (e === undefined || qEpoch(q) === e)).length;

  /** A final rejection of what is held (the W1 ghost is set by the step itself whenever the layout is `buckets`). */
  function reject(st: State, sh: Shard): void {
    sh.m = "x";
    if (buckets(st, sh)) sh.X = 1;
  }
  /** Closes the held socket with 1013 (the BB3 ghost: only at a period's end). */
  function closeHeld(sh: Shard): void {
    if (!sh.E) sh.z = 1;
    sh.m = "r";
  }

  function crashShard(st: State, i: number): void {
    const sh = st.S[i]!;
    sh.e++;
    sh.g = 0;
    sh.W = 0;
    // A crash closes the socket (a lost or orphaned one too): the client resends after reconnecting.
    if (sh.m === "h" || sh.m === "l" || sh.m === "o") sh.m = "r";
    // The boot (D-23): a recorded period attempt with no answer is that period's failure, recorded with the next period.
    if (sh.A) {
      sh.A = 0;
      if (!bugs.has("16-crash") && failing(st, sh)) {
        sh.B = Math.min(sh.B + 1, bounds.maxBackoff);
        sh.E = 0;
        sh.a = 0;
      }
    }
  }
  /** b0's answer to a call: to the shard, or to the forward's `global:main` instance. */
  const b0Answer = (i: number, e: number, fwd: number, ok: boolean) => (fwd ? msg(M_GMR, i, e, ((fwd - 1) << 1) | (ok ? 0 : 1)) : msg(M_S, i, e, ok ? 0 : 2));
  function crashB0(st: State): void {
    for (const w of st.b0.w) st.M.push(b0Answer(wShard(w), wEpoch(w), wFwd(w), false));
    st.b0.w = [];
    st.b0.o = 0;
    st.M = st.M.filter((m) => mType(m) !== M_RT && mType(m) !== M_B0R);
  }
  function crashGm(st: State): void {
    for (const q of st.gm.q) st.M.push(msg(M_S, qShard(q), qEpoch(q), 2));
    st.gm.q = [];
    st.gm.i++;
  }

  /** A shard's registration attempt failed (after any forward). */
  function failed(st: State, i: number): void {
    const sh = st.S[i]!;
    const k = kOf(sh.g);
    sh.g = 0;
    if (!buckets(st, sh)) {
      // `global`: today's gate (`openCatalogGate`, shard.ts) makes one `registerShard` call and answers what waited
      // with a final `mres` `Unavailable` when it fails (K2): no in-shard retries, no failure state.
      if (sh.m === "h") reject(st, sh);
      return;
    }
    if (k >= 1 && k < 3) {
      // The next in-shard attempt (backoff 50, 200 ms: a retry is progress, the failure was the fault).
      const t = route(st, sh);
      sh.g = inFlight(k + 1, t);
      send(st, i, sh.e, t);
      return;
    }
    // 1013 at the period's end, to what is held and to a lost holder alike; the client resends.
    if (k === 0 && (sh.m === "h" || sh.m === "l") && !bugs.has("i12")) closeHeld(sh);
    if (k === 3 && sh.m === "h") {
      if (bugs.has(2)) reject(st, sh);
      else if (bugs.has("bb3")) closeHeld(sh);
    }
    sh.B = sh.B === 0 ? 1 : Math.min(sh.B + 1, bounds.maxBackoff);
    sh.E = 0;
    sh.A = 0;
    sh.a = 0;
  }
  function succeeded(st: State, i: number, bit: number, layout: boolean): void {
    const sh = st.S[i]!;
    sh.g = 0;
    sh.R |= bit;
    if (layout) sh.L = 1;
    sh.B = 0;
    sh.E = 0;
    sh.A = 0;
    sh.a = 0;
    if (sh.m === "h") {
      sh.m = "c";
      sh.n = 1;
    }
    // A lost holder is closed at once: its entry is gone, the client resends, the registered shard commits it.
    // Its pending wake has nothing left to close (as `crashShard` clears it).
    if (sh.m === "l") {
      sh.m = "r";
      sh.W = 0;
    }
  }

  const label = (m: number) => {
    const t = mType(m);
    if (t === M_RT) return "rt";
    if (t === M_B0R) return `b0r:${B0R_ANS[mPay(m)]}`;
    const pay = t === M_S ? S_ANS[mPay(m)] : t === M_GMR ? `${mPay(m) & 1 ? "f" : "ok"}@gm${mPay(m) >>> 1}` : t === M_B0 && mPay(m) ? `fwd@gm${mPay(m) - 1}` : String(mPay(m));
    return `${TYPE[t]}#${mShard(m)}:e${mEpoch(m)}:${pay}`;
  };

  function steps(s0: State): Step<State>[] {
    const out: Step<State>[] = [];
    const seen = new Set<string>();
    const add = (lbl: string, actor: string, chans: string[], kind: "progress" | "fault", f: (st: State) => void) => {
      if (seen.has(lbl)) return;
      seen.add(lbl);
      const st = clone(s0);
      f(st);
      out.push({ label: lbl, actor, chans, kind, next: st });
    };
    const shardChans = s0.S.map((_, i) => `S#${i}`);

    s0.S.forEach((sh, i) => {
      const A = `S#${i}`;
      // The client's frame (first send or resend) reaches the shard.
      if (sh.m === "p" || sh.m === "r") {
        add(`${A}:mut`, A, [`c#${i}`], "progress", (st) => {
          const x = st.S[i]!;
          if (!gated(st, x) || open(st, x)) {
            x.m = "c";
            x.n = needsRow(st, x) ? 1 : 0;
          } else {
            x.m = "h";
            x.h = 0;
          }
        });
      }
      // The attempt step: any trigger, sharing the one registration in flight (BB2); in a period, only once it ended
      // and only if its attempt is not recorded yet (D-23). An older instance's calls may still be in flight (the race the
      // instance epoch exists for).
      const mayCall = !failing(s0, sh) || (sh.E === 1 && sh.A === 0) || (bugs.has(16) && sh.A === 0);
      // An evicted shard runs nothing until its wake (a trigger would wake it first: the wake step).
      if (sh.g === 0 && sh.R === 0 && sh.W === 0 && mayCall) {
        const t = route(s0, sh);
        add(`${A}:attempt`, A, [A, TARGET[t]!], "progress", (st) => {
          const x = st.S[i]!;
          if (failing(st, x)) {
            if (!x.E) x.q = 1;
            x.a++;
            x.A = 1; // persisted with the send (D-23)
            x.g = inFlight(0, t);
          } else x.g = inFlight(1, t);
          send(st, i, x.e, t);
        });
      }
      // The clock: the period ends.
      if (failing(s0, sh) && sh.E === 0) {
        add(`${A}:clock`, A, [], "progress", (st) => {
          const x = st.S[i]!;
          x.E = 1;
          if (x.m === "h" || x.m === "l") x.h++;
        });
      }
      // The wake after an eviction (AA2): the boot scan cuts the socket carrying `hold`; it is closed at the period's
      // end (a lost holder), or at once when the period already ended (BB3).
      if (sh.W === 1) {
        add(`${A}:wake`, A, [A], "progress", (st) => {
          const x = st.S[i]!;
          x.W = 0;
          if (bugs.has(35) || !(failing(st, x) && x.E === 0)) closeHeld(x);
        });
      }
      // A hibernation eviction (the job's one fault): only an idle shard, no registration in flight (Z7). A held mutation
      // with no registration in flight exists only inside a period: the gate's run starts in the turn that holds it.
      if (s0.f === 0 && sc.fault === "eviction" && sh.g === 0 && callsOf(s0, i, sh.e) === 0 && (sh.m !== "h" || failing(s0, sh))) {
        add(`${A}:evict`, A, [A, "faults"], "fault", (st) => {
          st.f = 1;
          const x = st.S[i]!;
          x.e++;
          if (x.m === "h") {
            if (bugs.has(30)) x.m = "o";
            else {
              x.m = "l";
              x.W = 1;
            }
          }
        });
      }
      // A crash (the job's one fault).
      if (s0.f === 0 && sc.fault === "crash") {
        add(`${A}:crash`, A, [A, "faults"], "fault", (st) => {
          st.f = 1;
          crashShard(st, i);
        });
      }
    });

    for (const m of s0.M) {
      const t = mType(m);
      const i = mShard(m);
      const e = mEpoch(m);
      const pay = mPay(m);
      const lbl = label(m);
      switch (t) {
        case M_S: {
          const A = `S#${i}`;
          // A failure answer may send the next in-shard attempt (b0, b1 or the forward); a misroute sends the forward.
          add(`${A}:recv ${lbl}`, A, [A, "b0", "b1", "gm"], "progress", (st) => {
            removeOne(st.M, m);
            const x = st.S[i]!;
            if (x.e !== e || x.g === 0) return; // an answer to an earlier instance
            const ans = S_ANS[pay]!;
            if (ans === "ok" || ans === "B") succeeded(st, i, 1, true);
            else if (ans === "G") succeeded(st, i, 2, false);
            else if (ans === "mm") {
              x.g = inFlight(kOf(x.g), T_GM);
              send(st, i, x.e, T_GM);
            } else failed(st, i);
          });
          break;
        }
        case M_B0: {
          const reply = pay ? "gm" : `S#${i}`;
          add(`b0:recv ${lbl}`, "b0", ["b0", reply, "rt"], "progress", (st) => {
            removeOne(st.M, m);
            if (st.b0.k) {
              st.b0.rows |= 1 << i;
              st.M.push(b0Answer(i, e, pay, true));
              return;
            }
            st.b0.w.push(wait(i, e, pay));
            if (!st.b0.o) {
              st.b0.o = 1;
              st.M.push(msg(M_RT, 0, 0, 0));
            }
          });
          add(`b0:unavailable ${lbl}`, "b0", ["b0", reply], "fault", (st) => {
            removeOne(st.M, m);
            st.M.push(b0Answer(i, e, pay, false));
          });
          break;
        }
        case M_B0R: {
          const ans = B0R_ANS[pay]!;
          add(`b0:root answer ${ans}`, "b0", ["b0", ...s0.b0.w.map((w) => (wFwd(w) ? "gm" : `S#${wShard(w)}`))], "progress", (st) => {
            removeOne(st.M, m);
            st.b0.o = 0;
            if (ans === "ok") st.b0.k = 1;
            for (const w of st.b0.w) {
              if (ans === "ok") st.b0.rows |= 1 << wShard(w);
              st.M.push(b0Answer(wShard(w), wEpoch(w), wFwd(w), ans === "ok"));
            }
            st.b0.w = [];
          });
          break;
        }
        case M_RT: {
          const answer = (a: number) => (st: State) => (removeOne(st.M, m), st.M.push(msg(M_B0R, 0, 0, a)));
          if (s0.ra) add("root:answer ok", "root", ["rt", "b0"], "progress", answer(0));
          else add("root:answer not adopted", "root", ["rt", "b0"], "fault", answer(1));
          add("root:unavailable", "root", ["rt", "b0"], "fault", answer(2));
          break;
        }
        case M_B1: {
          add(`b1:recv ${lbl}`, "b1", ["b1", `S#${i}`], "progress", (st) => (removeOne(st.M, m), st.M.push(msg(M_S, i, e, 1))));
          break;
        }
        case M_GM: {
          add(`gm:recv ${lbl}`, "gm", ["gm", "b0", `S#${i}`], "progress", (st) => {
            removeOne(st.M, m);
            if (sc.globalMain === "old") {
              st.gm.leg |= 1 << i;
              st.M.push(msg(M_S, i, e, 4));
            } else {
              st.gm.q.push(fwdWait(i, e));
              st.M.push(msg(M_B0, i, e, 1 + st.gm.i));
            }
          });
          add(`gm:unavailable ${lbl}`, "gm", ["gm", `S#${i}`], "fault", (st) => (removeOne(st.M, m), st.M.push(msg(M_S, i, e, 2))));
          break;
        }
        case M_GMR: {
          add(`gm:recv ${lbl}`, "gm", ["gm", `S#${i}`], "progress", (st) => {
            removeOne(st.M, m);
            const from = pay >>> 1;
            const ok = (pay & 1) === 0;
            // The answer to an earlier instance's forward reaches no one: that instance's RPC died with it (D-28).
            if (from !== st.gm.i && !bugs.has("gm-fwd")) return;
            const j = st.gm.q.indexOf(fwdWait(i, e));
            if (j < 0) return;
            if (from !== st.gm.i) st.gm.y = 1;
            st.gm.q.splice(j, 1);
            if (ok) st.gm.leg |= 1 << i; // V12: the legacy row before the ack
            st.M.push(msg(M_S, i, e, ok ? 3 : 2));
          });
          break;
        }
      }
    }

    if (!s0.ra) add("root:adopt", "root", ["rt"], "progress", (st) => (st.ra = 1));
    if (s0.f === 0 && sc.fault === "crash") {
      add("b0:crash", "b0", ["b0", "rt", "gm", ...shardChans, "faults"], "fault", (st) => ((st.f = 1), crashB0(st)));
      add("gm:crash", "gm", ["gm", ...shardChans, "faults"], "fault", (st) => ((st.f = 1), crashGm(st)));
    }
    if (sc.version === "rollback" && s0.v === 0) {
      add("env:rollback", "env", ["*"], "fault", (st) => {
        st.v = 1;
        st.S.forEach((_, i) => crashShard(st, i));
        crashB0(st);
        crashGm(st);
      });
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------------- the encoding

  const SHARD_BYTES = 4;
  /** The state as bytes with shard indices renamed by `perm` (old index → new index). */
  function encode(s: State, perm: readonly number[]): Uint8Array {
    const nw = s.b0.w.length;
    const nq = s.gm.q.length;
    const nm = s.M.length;
    const out = new Uint8Array(2 + K * SHARD_BYTES + 3 + nw + nq + 2 * nm);
    const bits = (x: number) => perm.reduce((acc, to, from) => acc | (x & (1 << from) ? 1 << to : 0), 0);
    out[0] = s.v | (s.f << 1) | (s.e2 << 2) | (s.ra << 3) | (s.b0.k << 4) | (s.b0.o << 5);
    out[1] = bits(s.b0.rows) | (bits(s.gm.leg) << 2) | (s.gm.i << 4) | (s.gm.y << 6);
    let at = 2;
    for (let j = 0; j < K; j++) {
      const sh = s.S[perm.indexOf(j)]!;
      out[at++] = sh.L | (sh.R << 1) | (sh.E << 3) | (sh.A << 4) | (sh.e << 5) | (sh.n << 7);
      out[at++] = sh.B | (MUTS.indexOf(sh.m) << 2) | (sh.q << 5) | (sh.z << 6) | (sh.X << 7);
      out[at++] = Math.min(sh.a, 3) | (Math.min(sh.h, 3) << 2) | (sh.g << 4);
      out[at++] = sh.W;
    }
    const list = (xs: number[], shift: number) => {
      out[at++] = xs.length;
      const r = xs.map((x) => ((x & ~(1 << shift)) | (perm[(x >>> shift) & 1]! << shift)) >>> 0).sort(byNumber);
      for (const x of r) out[at++] = x;
    };
    list(s.b0.w, 4);
    list(s.gm.q, 2);
    out[at++] = nm;
    const ms = s.M.map((m) => (shardMsg(mType(m)) ? (m & ~(1 << 5)) | (perm[mShard(m)]! << 5) : m)).sort(byNumber);
    for (const m of ms) {
      out[at++] = m >>> 8;
      out[at++] = m & 255;
    }
    return out;
  }
  function decode(b: Uint8Array): State {
    let at = 2;
    const S: Shard[] = [];
    for (let j = 0; j < K; j++) {
      const [x, y, z, w] = [b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!];
      at += SHARD_BYTES;
      S.push({ L: x & 1, R: (x >>> 1) & 3, E: (x >>> 3) & 1, A: (x >>> 4) & 1, e: (x >>> 5) & 3, n: (x >>> 7) & 1, B: y & 3, m: MUTS[(y >>> 2) & 7]!, q: (y >>> 5) & 1, z: (y >>> 6) & 1, X: (y >>> 7) & 1, a: z & 3, h: (z >>> 2) & 3, g: z >>> 4, W: w });
    }
    const list = () => {
      const n = b[at++]!;
      const r = Array.from(b.subarray(at, at + n));
      at += n;
      return r;
    };
    const w = list();
    const q = list();
    const nm = b[at++]!;
    const M: number[] = [];
    for (let j = 0; j < nm; j++, at += 2) M.push((b[at]! << 8) | b[at + 1]!);
    return { v: b[0]! & 1, f: (b[0]! >>> 1) & 1, e2: (b[0]! >>> 2) & 1, ra: (b[0]! >>> 3) & 1, S, b0: { rows: b[1]! & 3, k: (b[0]! >>> 4) & 1, o: (b[0]! >>> 5) & 1, w }, gm: { leg: (b[1]! >>> 2) & 3, i: (b[1]! >>> 4) & 3, q, y: (b[1]! >>> 6) & 1 }, M };
  }
  const perms = K === 1 ? [[0]] : [
    [0, 1],
    [1, 0],
  ];
  const identity = (l: string) => l;
  const lt = (x: Uint8Array, y: Uint8Array) => {
    for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
    return x.length < y.length;
  };

  // ---------------------------------------------------------------------------------------------- the vector

  const mb = bounds.maxBackoff + 1;
  /**
   * One shard's persisted and in-memory fields: L 2 × R 4 × B × E 2 × A 2 × in flight 13 × epoch 3 × mutation 6 (the
   * five of slice 1 and "lost", 4a1; "orphaned" exists only under seeded bug 30) × wake pending 2. §12.1 counts the
   * lost mutation with its wake as one more local state (131); the wake bit is kept apart here, an upper bound.
   */
  const local = 2 * 4 * mb * 2 * 2 * 13 * 3 * 6 * 2;
  /** Ghosts a, n, h ∈ 0..1 (more is a violation, which ends the run); q, z, X are 0 in every state kept. */
  const ghosts = 2 * 2 * 2;
  /**
   * One shard's calls in flight or waiting, per instance (epoch): ≤ 3 (enforced) of its 22 positions (messages b0 4:
   * its own and a forward of each `global:main` instance; b1 1, gm 1, answers 5, forward answers 6: ok or failed, to
   * each instance; b0's waiting calls 4; an awaited forward 1), as a multiset. Derivation:
   * an instance has one live chain, which holds ≤ 2 entries (a forward: `global:main`'s awaited entry and its b0 leg),
   * plus ≤ 1 orphan (a crash of `global:main` answers the shard while the forward's b0 leg still drains, and the shard's
   * next attempt starts a new chain beside it). Three instances (epochs 0..2).
   */
  const PER_EPOCH = 3;
  const POSITIONS = 22;
  const multisets = (n: number, k: number) => {
    let total = 0;
    for (let j = 0, c = 1; j <= k; j++, c = (c * (n + j - 1)) / j) total += j === 0 ? 1 : c;
    return total;
  };
  const calls = multisets(POSITIONS, PER_EPOCH) ** 3;
  const perShard = local * ghosts * calls;

  return {
    name: `A1a(${sc.secret}, global:main ${sc.globalMain}, version ${sc.version}, ${sc.fault}; ${K} shard${K > 1 ? "s" : ""}, backoff ≤ ${bounds.maxBackoff})`,
    initial() {
      const out: State[] = [];
      for (const e2 of [0, 1])
        for (const ra of [0, 1]) {
          const sh: Shard = { L: 0, R: 0, B: 0, E: 0, A: 0, g: 0, e: 0, m: "p", W: 0, a: 0, n: 0, h: 0, q: 0, z: 0, X: 0 };
          out.push({ v: 0, f: 0, e2, ra, S: Array.from({ length: K }, () => ({ ...sh })), b0: { rows: 0, k: 0, o: 0, w: [] }, gm: { leg: 0, i: 0, q: [], y: 0 }, M: [] });
        }
      return out;
    },
    steps,
    canonical(s) {
      let best = encode(s, perms[0]!);
      let perm = perms[0]!;
      for (const p of perms.slice(1)) {
        const b = encode(s, p);
        if (lt(b, best)) [best, perm] = [b, p];
      }
      const moved = perm.some((to, from) => to !== from);
      return { bytes: best, rename: moved ? (l) => l.replace(/#(\d)/g, (_, d: string) => `#${perm[Number(d)]}`) : identity };
    },
    decode,
    show(s) {
      const sh = s.S.map((x, i) => `S${i}{L${x.L} R${x.R} B${x.B} E${x.E} A${x.A} g${x.g ? `${kOf(x.g)}${TARGET[tOf(x.g)]}` : "-"} e${x.e} m:${x.m}${x.W ? " W" : ""} a${x.a} n${x.n} h${x.h}${x.q ? " q" : ""}${x.z ? " z" : ""}${x.X ? " X" : ""}}`);
      const w = s.b0.w.map((x) => `${wShard(x)}e${wEpoch(x)}${wFwd(x) ? `f@gm${wFwd(x) - 1}` : ""}`);
      const q = s.gm.q.map((x) => `${qShard(x)}e${qEpoch(x)}`);
      return `${secret(s)} v${s.v} f${s.f} e2${s.e2} ra${s.ra} ${sh.join(" ")} b0{rows${s.b0.rows} k${s.b0.k} o${s.b0.o} w[${w}]} gm{leg${s.gm.leg} i${s.gm.i} q[${q}]${s.gm.y ? " y" : ""}} M[${s.M.map(label).join(" ")}]`;
    },
    invariant(s) {
      for (const [i, sh] of s.S.entries()) {
        if (sh.X) return `W1: S${i}'s held mutation was rejected in the buckets layout (a gate failure answered with a final result)`;
        if (sh.q) return `X-M1/BB2: S${i} called its bucket while its backoff period was running`;
        if (sh.a > 1) return `X-M1/BB2: S${i} made more than one bucket call in one period`;
        if (sh.z) return `BB3: S${i}'s socket was closed before its period's end`;
        if (sh.h > 1) return `I12: S${i}'s held mutation was not answered within one period`;
        if (sh.m === "c" && sh.n && !(s.b0.rows & (1 << i)) && !(s.gm.leg & (1 << i))) return `F1/I3: S${i} committed a gated mutation with no row in b0 or in the legacy table`;
      }
      if (s.gm.y) return "D-28: global:main settled a forward with the answer to an earlier instance's call";
      return null;
    },
    outside(s) {
      for (const [i, sh] of s.S.entries()) {
        if (sh.B > bounds.maxBackoff || sh.a > 1 || sh.h > 1 || sh.e > 2) return `S${i}'s backoff, epoch or ghosts`;
        for (let e = 0; e < 3; e++) {
          const c = callsOf(s, i, e);
          if (c > PER_EPOCH) return `S${i}'s instance ${e} has ${c} calls in flight or waiting`;
        }
      }
      if (s.gm.i > 2) return "global:main's instance";
      const root = s.M.filter((m) => mType(m) === M_RT || mType(m) === M_B0R).length;
      return root > 1 ? `${root} root messages in flight` : null;
    },
    goal: (s) => s.S.every((sh) => sh.R !== 0 && (sh.m === "c" || sh.m === "x")),
    vector: [
      [K === 1 ? `S0 (local ${local} × ghosts ${ghosts} × calls ${calls})` : `S0, S1 symmetric: a multiset of 2 over local ${local} × ghosts ${ghosts} × calls ${calls}`, K === 1 ? perShard : (perShard * (perShard + 1)) / 2],
      ["b0.rows", 2 ** K],
      ["b0.pair_held", 2],
      ["b0.occupy_in_flight", 2],
      ["root channel (none / dirOccupy / answer ok, not adopted, failed)", 5],
      ["root.adopted", 2],
      ["global_main.legacy", 2 ** K],
      ["global_main.instance", 3],
      ["env.version (the secret follows)", 2],
      ["env.crashes", 2],
      ["env.e2ee", 2],
    ],
  };
}

/**
 * The S jobs (catalog §12.1): every scenario; secret absent × rollback is not a scenario (10), × the fault kind, crash
 * or eviction (4a1, Z7): 20 jobs.
 */
export function a1aSJobs(): A1aScenario[] {
  const out: A1aScenario[] = [];
  for (const fault of ["crash", "eviction"] as const)
    for (const secret of ["absent", "ours", "other"] as const)
      for (const globalMain of ["new", "old"] as const)
        for (const version of ["none", "rollback"] as const) if (!(secret === "absent" && version === "rollback")) out.push({ secret, globalMain, version, fault });
  return out;
}

/**
 * The F jobs: the scenario dimensions covered pairwise, each with its bounds. Rows 0 to 5 are slice 1's, with the crash
 * fault; slice 4a1 makes the fault kind a dimension (Z7) and adds rows 6 to 8 with the eviction, which cover every
 * level of the secret, both releases of `global:main` and both versions with it (so every pair with the fault appears).
 * None is reduced (D-26): row 2, the largest, passed 10⁸ states before D-28 and now fits.
 */
export const A1A_F_JOBS: ReadonlyArray<{ scenario: A1aScenario; bounds: A1aBounds }> = [
  { scenario: { secret: "absent", globalMain: "new", version: "none", fault: "crash" }, bounds: A1A_F },
  { scenario: { secret: "absent", globalMain: "old", version: "none", fault: "crash" }, bounds: A1A_F },
  { scenario: { secret: "ours", globalMain: "new", version: "rollback", fault: "crash" }, bounds: A1A_F },
  { scenario: { secret: "ours", globalMain: "old", version: "none", fault: "crash" }, bounds: A1A_F },
  { scenario: { secret: "other", globalMain: "new", version: "none", fault: "crash" }, bounds: A1A_F },
  { scenario: { secret: "other", globalMain: "old", version: "rollback", fault: "crash" }, bounds: A1A_F },
  { scenario: { secret: "absent", globalMain: "new", version: "none", fault: "eviction" }, bounds: A1A_F },
  { scenario: { secret: "ours", globalMain: "old", version: "none", fault: "eviction" }, bounds: A1A_F },
  { scenario: { secret: "other", globalMain: "old", version: "rollback", fault: "eviction" }, bounds: A1A_F },
];
