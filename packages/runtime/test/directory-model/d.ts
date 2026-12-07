// Sub-model D, slice 2 (docs/design/catalog.md §12.1 row D, without retirement): `global:main`'s legacy copy, the
// buckets' mirror and the freeze, the root's `legacy`, the dual write and the forward, against
// packages/runtime/src/directory-legacy.ts (and the mirror queue of directory.ts). Slices 3a+ add the reader, the
// retirement, the marker, the deletion and its cursor, and the versions with different `p`; slice 6b adds the root's
// reset (its `legacy` and freeze `unknown`, V1, FF4) and slice 5b the restore of `global:main` (its meta and legacy table
// rolled back, DD7's read back). Until then the version dimension is `global:main`'s own: a rollback to pre-bucket
// code and the roll forward; `legacy` stops at `copied`, except in the retire job, where the operator's `retire` (slice
// 3a's command, abstracted to its root-first commit) takes it to `retired`, so the checks that depend on the phase
// after an await meet a retirement (CodeRabbit r4832167711).
//
// Actors: `global:main` (new or old code; a restart gives it a new instance), the root (`legacy`, the freeze), buckets
// b0 and b1 (rows with their origin, the mirror queue, its batch in flight, `mirror_stopped`), and the shards: L0
// (and L1 at F), registered by old code before the migration (legacy rows only), and the registrants, A (the layout
// secret: the dual write, catalog §5) and F (no secret: `global:main` forwards it, §4.2). Shard i belongs to bucket
// i mod 2. At S one registrant, A or F (an initial choice); at F both. In the version-none jobs, A's bucket may refuse
// it (a stale layout: `DirectoryMismatch`, no row), and keeps refusing it; A then registers through `global:main`
// without the bucket's time, today's row in `global` and the forward from `copying` on (CodeRabbit r4832167869).
//
// The state vector lists every component with its domain; `outside` checks each one at every state, and the checker
// fails a run whose states exceed the vector's product.
//
// What each step is (a DO transaction between awaits, one RPC send, one delivery):
//   - registration: A calls its bucket (the row, origin shard, queued for the mirror and the alarm armed in the same
//     step, before the answer), then `registerShard` with the bucket's time; F calls `registerShard`. Old code, and
//     new code in `global` without the dual write's time, write today's legacy row; new code writes the dual write's
//     row (in every phase), or from `copying` on forwards F to its bucket and then writes it, each through
//     `legacyWritable` (below), and acks.
//   - `legacyWritable` (V12, m9): the freeze recorded, in its own round trip or pending (FF4) → the ack without the
//     write; the freeze read in flight → the request joins it (shared, `readFreeze`: its failure refuses every request
//     it holds, m9); another root call in flight → the request waits for it and runs again; the freeze unread in this
//     instance → the freeze read (a failure refuses the registration, m9); the threshold → the freeze's root-first call and the ack
//     without the write; after retirement → the ack without the write. A continuation runs in the step of the root call
//     it awaited (JS runs every awaiting continuation before the next input), and each one runs every check again and
//     decides in its write's own synchronous section (`legacyWritable(apply)`), so waiters decide one after another,
//     each after the previous one's write (CodeRabbit r4832167862). The mirror's `writable()` answers `Unavailable`
//     instead of waiting, and checks `retired` again after its freeze read.
//   - root-first calls (V2): one at a time; the root merges by maximum and answers its values, which `global:main`
//     commits on the ack (`start`'s `copying`, the copy's `copied`, the freeze, a read). A proposal is pending
//     (persisted) from its send to a commit, and every call carries the pending proposal merged in; a boot with one
//     pending wakes the alarm, which sends it again first (A7). A lost or failed root call is a fault; the alarm's own
//     calls are retried by the alarm. The operator's `start` is sent again only after it answered ok:false (a `start`
//     whose call died with the instance is left to the boot's repair).
//   - the copy: an alarm invocation computes a batch of 2 legacy rows by rowid (persisting its end), then sends at
//     most one `dirImport` (the 32-RPC cap, scaled down so a batch spans invocations); each ack persists the last
//     bucket done; after the last group the cursor advances, invalid names quarantined, in one transaction. Then
//     `copied`, root-first. A boot from `copying` on wakes the copy when a batch is open or a tail exists (F15).
//   - the mirror: a bucket's alarm (armed: a durable bit) sends its queued rows not in flight as one batch (the 60 s
//     wait and the 1,000-row trigger are clock abstractions); `applied` dequeues, `frozen` stops it for good,
//     `Unavailable` (a fault: old code has no `legacyMirror`, or EE15) keeps the batch queued; the alarm is armed
//     again while rows remain. A bucket instance's first delivery boots it, which arms a queue with no alarm (I15).
//   - faults: one crash per job (`global:main`, a bucket, a registrant, or a bucket reset after a queued row's commit
//     and before its alarm's arm, whose caller's call fails), a failed or lost root call (unbounded), and in the
//     rollback scenario the rollback to pre-bucket code (its roll forward is progress). A bucket reset during its
//     alarm leaves the alarm armed (the platform retries it).
//
// Extras (the legacy table's): `quarantine` (L0's name fails `isValidShardName`, so the copy quarantines it) and
// `freeze` (the threshold is reached once the legacy table holds one row more than the pre-migration rows).
//
// Checks: I11 (the root's `legacy` and freeze never behind `global:main`'s, V2, DD7), the copy (every legacy row the
// cursor passed is in its bucket or quarantined), legacy completeness within the mirror (a bucket row of origin
// `shard` is in the legacy table, queued or in flight, or the bucket's mirror stopped: m5, I15), the gate (a
// registration acked only with its row; the dual write's bucket row first, unless its bucket refused it), no legacy
// write once the threshold is reached (EE15: the cap is exact, the write that crosses it being the last, §9.2), no
// legacy write once the root holds `retired`, the mirror's rows (a row queued or in a batch has its bucket row of
// origin `shard`: the code asserts it before sending a batch, so `applied` dequeues exactly what `global:main` wrote;
// Mira r4832046084), and V12 (a ghost checked at the ack: a registration acked without its legacy row, while the freeze
// is neither recorded, nor in flight, nor pending, and before retirement, is one a legacy-only reader would miss).
// Liveness: `copied` (`retired` in the retire job) in the root and `global:main`, the cursor at the last row, every
// registrant registered, every queue drained or stopped, nothing in flight, new code.
//
// Seeded bugs: 12 (`global:main` commits a `legacy` value before the root's ack), 54 (`legacyMirror` applies a batch
// while the freeze's root-first commit is in flight), and eleven of this slice: "copy-groups" (the cursor advances once
// the first bucket group succeeded), "m5" (a forwarded registration is not queued for the mirror), "f15" (the boot
// does not look for a tail), "b1-skip" (the old rule: no legacy write while any root call is in flight, and a failed
// read acks without one; V12), "boot-arm" (no re-arm at boot: a reset before the arm strands the queue),
// "boot-pending" (the boot does not repair a pending proposal: a crash after the root's ack of `copying` leaves
// `global:main` at `global`) and "arm-after-answer" (round 0's order: the bucket answers, then arms; a reset in between
// strands the queue, since the caller, answered ok, never retries and nothing else boots the bucket), "queue-apart" (the
// row queued in a transaction apart from its bucket row's, a reset between them: the mirror rows check),
// "retire-recheck" (the phase checked only before the freeze read's await: a read that commits `retired` is followed by a
// write; the retire job), "cap-apart" (every waiter of a freeze read decides before any writes: a write past the
// threshold; two registrants, so the none × freeze job at F bounds) and "no-refusal-fallback" (a refused shard calls its
// bucket again instead of `global:main`: it never registers). §12.1's 19, 20 and 39 need the reader (slices 3a+).
//
// Reductions (stated, §12.1: a job over its budget is reduced in a stated way). The bucket's refusal is explored in the
// version-none jobs only (S and F): it is a registrant's path, independent of `global:main`'s code, and the rollback ×
// freeze job is already within 12% of D's S budget. The retire job runs with new code only (a pre-bucket `global:main`
// after retirement refuses every call, §9.5, which this slice does not model). Only at F, in the rollback jobs, the
// rollback is the job's one crash (no other crash follows it; the rollback is itself a restart of `global:main`).
// Crashes combined with a rollback stay covered at S, where every job runs unreduced (the rollback × none, × quarantine
// and × freeze jobs), and a crash in every phase of the freeze by the none × freeze jobs at both bounds. Unreduced,
// slice 2's first model already passed 10⁸ states in the F rollback × none and rollback × quarantine jobs (1,221 s and
// 1,347 s, 6.9 and 7.2 GB RSS); this model only adds state. The S rollback × freeze job, which the first model
// reduced, runs unreduced (fix round 1, B7): 5.37·10⁶ states, within D's S budget of 6·10⁶, the exception §12.1's per-job
// budget states for D (every other sub-model but C2 has 2.5·10⁶), which `d.test.ts` enforces on every D S job.
//
// Measured (slice 2, #218, fix round 4; Apple M3, 8 cores, 16 GB, Node 24). §12.1's estimates for row D (with the
// reader and the versions with different `p`, which slice 2 does not model yet): S ≤ 1.5·10⁶ states per job,
// F ≤ 9.3·10⁷, ≈ 37 B per state.
//   S (`test:model`, d.test.ts: 7 jobs with safety and liveness, the POR check on the 4 version-none jobs, the vector
//   check on the 7, 13 seeded bugs; d.test.ts alone 188 s, peak RSS 905 MB; each job below in its own process):
//     scenario              states     safety + liveness transitions   wall     B/state  peak RSS
//     none / none            67,043       242,538 +    467,607          1.0 s   143      144 MB
//     none / quarantine      39,519       143,841 +    270,325          0.6 s   175      135 MB
//     none / freeze         235,341       884,929 +  1,710,091          3.6 s    82      170 MB
//     none / retire         144,315       583,364 +  1,088,504          2.2 s   104      165 MB
//     rollback / none     1,636,681     9,130,585 + 16,895,630         32.3 s    80      444 MB
//     rollback / quarantine 621,602     3,255,072 +  5,869,397         11.4 s   103      278 MB
//     rollback / freeze   5,367,371    30,481,357 + 56,068,069        110.2 s    99      954 MB
//   The rollback jobs' counts are fix round 2's: the refusal and the retire job are version-none only.
//   Seeded bugs: 12 in 1 step (2 ms), 54 in 12 steps (1.7 s), copy-groups in 8 (13 ms), m5 in 6 (7 ms), f15 (a
//   deadlock) in 22 steps (16.7 s, in the rollback / none job, run first), b1-skip (V12) in 6 (4 ms), boot-arm (a
//   deadlock) in 19 (0.5 s), boot-pending (a deadlock) in 7 (0.4 s), arm-after-answer (a deadlock) in 16 (0.5 s),
//   queue-apart (mirror rows) in 2 (< 1 ms), retire-recheck in 16 (0.1 s, the retire job), no-refusal-fallback (a
//   livelock) in 14 (0.3 s), cap-apart (EE15) in 10 (74 ms, the none / freeze job at F bounds).
//   F (`test:model:f d:<row>`, one process per row under the heavy lock; POR, safety only, budget 10⁸):
//     row  scenario                 states        transitions   wall      transitions/s  B/state  peak RSS
//     d:0  none / none              6,448,284     35,430,293    77.4 s   457,874        76       857 MB
//     d:1  none / quarantine        4,534,857     24,187,656    53.3 s   454,107        94       827 MB
//     d:2  none / freeze           20,043,726    122,856,219   270.1 s   454,805        93       2.42 GB
//     d:3  rollback / none          4,926,582     25,145,977    57.2 s   440,002        96       911 MB
//     d:4  rollback / quarantine    3,644,664     18,287,544    41.3 s   443,115        73       643 MB
//     d:5  rollback / freeze       16,725,130     96,668,996   218.5 s   442,498        68       1.63 GB
//     d:6  none / retire           12,704,925     74,194,239   161.8 s   458,445        79       1.41 GB
//   d:3–d:5 are fix round 2's runs: their scenarios' code and S counts are unchanged since.
//   Against §12.1's estimates: every F job is under 9.3·10⁷ (the largest, d:2, 2.0·10⁷); two S jobs are over the
//   1.5·10⁶ per-job estimate, rollback / none (1.64·10⁶) and the unreduced rollback / freeze (5.37·10⁶), both within
//   D's stated S budget above. Bytes per state are 68–104 at the jobs above 10⁵ states (A1a's header says why the
//   compact checker exceeds the planned 37 B). Peak RSS is the process's (`/usr/bin/time -l`). The largest collision
//   probability (n²/2⁶⁵), d:2's, is 1.1·10⁻⁵.

import type { Model, Step } from "./checker.ts";

export type DExtra = "none" | "quarantine" | "freeze" | "retire";
export interface DScenario {
  version: "none" | "rollback";
  extra: DExtra;
}
export interface DBounds {
  /** Pre-migration legacy rows (L0..). */
  legacy: 1 | 2;
  /** One registrant (A or F, an initial choice) or both. */
  registrants: 1 | 2;
  /** The stated reduction (§12.1) for every rollback job: the rollback is the job's one crash. */
  rollbackIsCrash: boolean;
}
export const D_S: DBounds = { legacy: 1, registrants: 1, rollbackIsCrash: false };
export const D_F: DBounds = { legacy: 2, registrants: 2, rollbackIsCrash: true };
export type DBug = 12 | 54 | "copy-groups" | "m5" | "f15" | "b1-skip" | "boot-arm" | "boot-pending" | "arm-after-answer" | "queue-apart" | "retire-recheck" | "cap-apart" | "no-refusal-fallback";

const KIND = ["L", "A", "F"] as const;
const L = 0;
const A = 1;
const BATCH = 2;

// Messages: type << 12 | a << 8 | b << 4 | c (each field 0..15), two bytes; the multiset is kept sorted.
const REG = 1; // → bucket of shard a: dirRegister; b = 0 from the shard (c its epoch), 1 + the shard's epoch for a forward (c the gm instance)
const REGS = 2; // → shard a: the bucket's answer (b its epoch), c = 1 a failure (the bucket crashed before answering), 2 a refusal (a stale layout)
const REGG = 3; // → gm: the bucket's ack of a's forward (b the gm instance, c the shard's epoch)
const RS = 4; // → gm: registerShard(a), b the shard's epoch, c = 1 with the dual write's time
const RSA = 5; // → shard a: b epoch, c = 1 ok, 0 failed (the callee crashed)
const IMP = 6; // → bucket a: dirImport, b the gm instance, c the rows (a shard mask)
const IMPA = 7; // → gm: bucket a's ack, b the gm instance
const MIR = 8; // → gm: legacyMirror from bucket a, b its instance, c the rows
const MIRA = 9; // → bucket a: b its instance, c 0 applied, 1 frozen, 2 Unavailable, 3 retired
const RL = 10; // → root: dirLegacy, a the proposal (legacy rank 0..2 | the freeze << 2; 0 a read), b the gm instance
const RLA = 11; // → gm: a the instance, b the root's legacy, c its freeze
const REGF = 12; // → gm: the bucket's failure on a's forward (it crashed before answering), b the gm instance, c the shard's epoch
const TYPE = ["", "REG", "REGS", "REGG", "RS", "RSA", "IMP", "IMPA", "MIR", "MIRA", "RL", "RLA", "REGF"] as const;
const msg = (t: number, a = 0, b = 0, c = 0) => (t << 12) | (a << 8) | (b << 4) | c;
const mT = (m: number) => m >>> 12;
const mA = (m: number) => (m >>> 8) & 15;
const mB = (m: number) => (m >>> 4) & 15;
const mC = (m: number) => m & 15;
/** A proposal's text: its `legacy` (0 none) and the freeze. */
const proposal = (p: number) => [["", "copying", "copied", "retired"][p & 3], p & 4 ? "freeze" : ""].filter(Boolean).join("+") || "read";

interface State {
  /** `global:main`'s code (0 new, 1 old), the rollback script (0 before, 1 rolled back, 2 rolled forward), crashes used. */
  code: number;
  rb: number;
  cr: number;
  /** The root: `legacy` rank and the freeze. */
  rl: number;
  rf: number;
  /** `global:main` persisted: `dir_legacy`, `dir_frozen_at`, the copy cursor, the batch end, the last bucket done (+1), max(rowid), L0 quarantined. */
  gl: number;
  gf: number;
  cur: number;
  end: number;
  done: number;
  mx: number;
  qd: number;
  /** `dir_root_pending`: the proposal sent and not yet acked by a commit (legacy rank | freeze << 2), carried by every root call. */
  pd: number;
  /** `global:main` in memory: instance, freeze read in this instance, the root-first call in flight (0, or 1 + its proposal | 8 when the alarm's | 16 when the freeze read), copy woken, `dirImport` in flight (1 + bucket). */
  g: number;
  fr: number;
  inf: number;
  wk: number;
  imp: number;
  /** The operator's `start`: 0 not outstanding (never sent, or it answered ok:false), 1 outstanding, 2 answered ok or its call died with the instance. */
  st: number;
  /**
   * Ghosts: bit 0 a legacy write by new code at or past the threshold (EE15); bit 1 a registration acked without its
   * legacy row, the freeze neither recorded, nor in flight, nor pending (V12); bit 2 a legacy write once the root holds
   * `retired` (slice 3a+'s readers drop the legacy source then).
   */
  bad: number;
  /**
   * Per shard: kind, legacy rowid (0 none), bucket row (0 none, 1 origin shard, 2 legacy), registration bits (1
   * dir_registered, 2 catalog_registered, 4 refused by its bucket: a stale layout, so it registers through global:main), call in flight (1 bucket, 2 gm), epoch, and gm's held requests of that
   * shard, one per caller instance (each RPC is its own promise): bit e awaiting the forward's ack, bit 2 + e awaiting
   * a root call (`legacyWritable`), bit 4 + e that root call being the freeze read, its own or joined (refused if it fails, m9).
   */
  kd: number[];
  row: number[];
  br: number[];
  rg: number[];
  call: number[];
  se: number[];
  gs: number[];
  /**
   * Per bucket: mirror stopped (frozen), instance, gm's held mirror batch (0, or 1 + epoch << 4 | rows), the alarm
   * armed (durable), and booted (an instance runs its constructor's re-arm on its first delivery).
   */
  stop: number[];
  be: number[];
  gb: number[];
  al: number[];
  bt: number[];
  /** Shard masks: queued for the mirror, in a batch in flight. */
  Q: number;
  I: number;
  M: number[];
}

const byNumber = (x: number, y: number) => x - y;
const bit = (i: number) => 1 << i;
const bucketMask = (n: number, b: number) => Array.from({ length: n }, (_, i) => i).filter((i) => i % 2 === b).reduce((m, i) => m | bit(i), 0);

export function dModel(sc: DScenario, bounds: DBounds, bugs: ReadonlySet<DBug> = new Set()): Model<State> {
  const NL = bounds.legacy;
  const N = NL + bounds.registrants;
  const MB = [bucketMask(N, 0), bucketMask(N, 1)];
  const legacyRows = (t: State) => t.row.filter((r) => r !== 0).length;
  const big = (t: State) => sc.extra === "freeze" && legacyRows(t) >= NL + 1;
  const invalid = (i: number) => sc.extra === "quarantine" && i === 0;
  /** The legacy phase the job ends at: `retired` in the retire job (the operator's `retire`), else `copied`. */
  const END = sc.extra === "retire" ? 3 : 2;
  /** The bucket's refusal of a shard with a stale layout (stated reduction: the version-none jobs only, header). */
  const refusal = sc.version === "none";
  /** The stated reduction (§12.1, header): at F, in every rollback job, the rollback is the job's one crash. */
  const rollbackIsCrash = sc.version === "rollback" && bounds.rollbackIsCrash;
  const clone = (s: State): State => ({ ...s, row: [...s.row], br: [...s.br], rg: [...s.rg], call: [...s.call], se: [...s.se], gs: [...s.gs], stop: [...s.stop], be: [...s.be], gb: [...s.gb], al: [...s.al], bt: [...s.bt], M: [...s.M] });
  /** The in-flight root call: its proposal's freeze (EE15's own round trip), and whether the alarm (the tick) made it. */
  const freezing = (t: State) => t.inf !== 0 && ((t.inf - 1) & 4) !== 0;
  const tickCall = (t: State) => t.inf !== 0 && ((t.inf - 1) & 8) !== 0;
  /** The in-flight call is the freeze read (`readFreeze`, a registration's or the mirror's): every request joins it. */
  const freezeRead = (t: State) => t.inf !== 0 && ((t.inf - 1) & 16) !== 0;

  // ------------------------------------------------------------------------------------------------- global:main

  /** The legacy upsert (EE4) with the cursor rule (§9.2): returns rows inserted. */
  function write(t: State, mask: number, checked: boolean): number {
    if (checked && big(t)) t.bad |= 1;
    if (mask && t.rl >= 3) t.bad |= 4;
    const atMax = t.cur >= t.mx;
    let n = 0;
    for (let i = 0; i < N; i++) if (mask & bit(i) && !t.row[i]) (t.row[i] = ++t.mx), n++;
    // The cursor rule is new code's (`LegacyCatalog.write`); pre-bucket code (`code` 1, a rollback) knows no cursor
    // and leaves it where it was, so the rows it writes stay ahead of it for the tail copy (F15).
    if (atMax && n && t.gl >= 1 && t.code === 0) t.cur = t.mx;
    return n;
  }
  /** A root-first call proposing `legacy` rank L and the freeze F, with the pending proposal merged in (persisted first). */
  function rootFirst(t: State, L: number, F: number, tick = false, read = false): void {
    const p = Math.max(L, t.pd & 3) | ((F | (t.pd >> 2)) << 2);
    if (p) t.pd = p;
    t.inf = 1 + (p | (tick ? 8 : 0) | (read ? 16 : 0));
    t.M.push(msg(RL, p, t.g));
    if (bugs.has(12) && L) t.gl = Math.max(t.gl, L);
  }
  /** `registerShard`'s ack of a registration whose legacy write `legacyWritable` decided (V12's ghost checked here). */
  function ackReg(t: State, s: number, e: number): void {
    if (!t.row[s] && !t.gf && !freezing(t) && !(t.pd & 4) && t.gl < 3 && (t.pd & 3) !== 3) t.bad |= 2;
    t.M.push(msg(RSA, s, e, 1));
  }
  /**
   * A registration's legacy write (`legacyWritable`, after the forward's ack or with the dual write's time): skipped
   * only for the freeze (recorded, in its own round trip, or pending: FF4); any other root call in flight is waited
   * out; an unread freeze is read (the caller owns that read: refused if it fails, m9); the threshold starts the freeze;
   * after retirement, no write. `resumed`: run again after a root call (the code's checks run again after every await,
   * and decide in the write's own synchronous section: CodeRabbit r4832167711, r4832167862).
   */
  function regLegacy(t: State, s: number, e: number, resumed = false): void {
    // Seeded bug "retire-recheck": the phase checked only before the await (the code before a2b532ea). A pending
    // `retired` (sent, its answer lost) may be in the root: no write either, as for a pending freeze (FF4).
    if ((t.gl >= 3 || (t.pd & 3) === 3) && !(resumed && bugs.has("retire-recheck"))) return ackReg(t, s, e);
    if (bugs.has("b1-skip")) {
      // The old rule: no write while any root call is in flight, and a failed read acks without one.
      if (t.gf || t.inf) return ackReg(t, s, e);
      if (!t.fr) return void (rootFirst(t, 0, 0), (t.gs[s] = t.gs[s]! | bit(2 + e) | bit(4 + e)));
      return oldRegFinish(t, s, e);
    }
    if (t.gf || freezing(t) || t.pd & 4) return ackReg(t, s, e);
    // The freeze read in flight is shared: a request that joins it is refused with it (R4).
    if (t.inf) return void (t.gs[s] = t.gs[s]! | bit(2 + e) | (freezeRead(t) ? bit(4 + e) : 0));
    if (!t.fr) return void (rootFirst(t, 0, 0, false, true), (t.gs[s] = t.gs[s]! | bit(2 + e) | bit(4 + e)));
    if (big(t)) return rootFirst(t, 0, 1), ackReg(t, s, e);
    write(t, bit(s), true);
    ackReg(t, s, e);
  }
  function oldRegFinish(t: State, s: number, e: number): void {
    if (t.fr && !t.gf && !t.inf) {
      if (big(t)) rootFirst(t, 0, 1);
      else write(t, bit(s), true);
    }
    ackReg(t, s, e);
  }
  /** `legacyMirror` (§9.2); true when it answered `Unavailable` (the step is then a fault). */
  function mirror(t: State, b: number, e: number, rows: number): boolean {
    if (t.gl >= 3) return void t.M.push(msg(MIRA, b, e, 3)), false;
    if (t.gf) return void t.M.push(msg(MIRA, b, e, 1)), false;
    if (bugs.has(54) && freezing(t)) return void (write(t, rows, true), t.M.push(msg(MIRA, b, e, 0))), false;
    if (t.inf) return void t.M.push(msg(MIRA, b, e, 2)), true;
    if (!t.fr) {
      rootFirst(t, 0, 0, false, true);
      t.gb[b] = 1 + ((e << 4) | rows);
      return false;
    }
    return mirFinish(t, b, e, rows);
  }
  function mirFinish(t: State, b: number, e: number, rows: number): boolean {
    if (t.gl >= 3 && !bugs.has("retire-recheck")) return void t.M.push(msg(MIRA, b, e, 3)), false;
    if (t.gf) return void t.M.push(msg(MIRA, b, e, 1)), false;
    // A pending `retired` (sent, its answer lost): `Unavailable` until the repair commits it.
    if ((t.pd & 3) === 3 && !bugs.has("retire-recheck")) return void t.M.push(msg(MIRA, b, e, 2)), true;
    if (!t.fr || t.inf || big(t)) {
      t.M.push(msg(MIRA, b, e, 2));
      if (!t.fr || t.inf) return true;
      rootFirst(t, 0, 1); // the threshold: `Unavailable`, and the freeze starts (progress)
      return false;
    }
    write(t, rows, true);
    t.M.push(msg(MIRA, b, e, 0));
    return false;
  }
  /**
   * The held requests resume in the root call's step (ack or failure): a registration whose own read failed is refused
   * (m9; or skips the write if frozen), the others run `legacyWritable` again. True when a mirror batch answered `Unavailable`.
   */
  function resume(t: State, failed: boolean): boolean {
    let un = false;
    const held: Array<[number, number, number]> = [];
    for (let s = 0; s < N; s++)
      for (let e = 0; e < 2; e++)
        if (t.gs[s]! & bit(2 + e)) {
          held.push([s, e, t.gs[s]! & bit(4 + e)]);
          t.gs[s] = t.gs[s]! & ~(bit(2 + e) | bit(4 + e));
        }
    // Seeded bug "cap-apart": every waiter decides before any of them writes (the code before a2b532ea: the size
    // checked in `legacyWritable`, the write after its await), so a write past the threshold follows one under it.
    const decided = bugs.has("cap-apart") && !failed ? held.map(() => t.gl < 3 && (t.pd & 3) !== 3 && !t.gf && !freezing(t) && !(t.pd & 4) && !t.inf && t.fr === 1 && !big(t)) : null;
    for (const [k, [s, e, own]] of held.entries()) {
      if (bugs.has("b1-skip")) oldRegFinish(t, s, e);
      else if (failed && own) t.gf ? ackReg(t, s, e) : t.M.push(msg(RSA, s, e, 0));
      else if (decided?.[k]) (write(t, bit(s), true), ackReg(t, s, e));
      else regLegacy(t, s, e, true);
    }
    for (let b = 0; b < 2; b++) {
      const h = t.gb[b]!;
      if (!h) continue;
      t.gb[b] = 0;
      un = mirFinish(t, b, (h - 1) >>> 4, (h - 1) & 15) || un;
    }
    return un;
  }
  /** The legacy rows of the open batch (cur, end], and its bucket groups after the last one done. */
  const batchRows = (t: State) => t.row.map((r, i) => (r > t.cur && r <= t.end ? i : -1)).filter((i) => i >= 0);
  function groupsLeft(t: State): number[] {
    const left = new Set<number>();
    for (const i of batchRows(t)) if (!invalid(i) && i % 2 >= t.done) left.add(i % 2);
    return [...left].sort(byNumber);
  }
  function commitBatch(t: State): void {
    for (const i of batchRows(t)) if (invalid(i)) t.qd = 1;
    t.cur = t.end;
    t.end = 0;
    t.done = 0;
  }
  function sendGroup(t: State): void {
    const left = groupsLeft(t);
    if (!left.length) return commitBatch(t);
    const b = left[0]!;
    const rows = batchRows(t).filter((i) => i % 2 === b && !invalid(i)).reduce((m, i) => m | bit(i), 0);
    t.imp = 1 + b;
    t.M.push(msg(IMP, b, t.g, rows));
  }
  /** A failed root call (unreachable, or its answer lost): the pending proposal stays; the alarm's own call retries. */
  function rootFailed(t: State): boolean {
    if (tickCall(t)) t.wk = 1;
    if (t.st === 1) t.st = 0; // `start` answered ok:false: the operator sends it again
    t.inf = 0;
    return resume(t, true);
  }
  /**
   * A new instance: in-memory state gone, held requests failed; new code's boot wakes the alarm for a pending proposal
   * (V2, A7) and the copy (F15). The operator's outstanding `start` died with the instance and is not sent again.
   */
  function restart(t: State, boot: boolean): void {
    t.g++;
    t.fr = 0;
    t.inf = 0;
    t.imp = 0;
    t.wk = 0;
    if (t.st === 1) t.st = 2;
    for (let s = 0; s < N; s++) for (let e = 0; e < 2; e++) if (t.gs[s]! & (bit(e) | bit(2 + e))) t.M.push(msg(RSA, s, e, 0));
    t.gs.fill(0);
    for (let b = 0; b < 2; b++) if (t.gb[b]) t.M.push(msg(MIRA, b, (t.gb[b]! - 1) >>> 4, 2)), (t.gb[b] = 0);
    if (boot && t.pd && !bugs.has("boot-pending")) t.wk = 1;
    if (boot && t.gl >= 1 && (t.gl === 1 || t.end !== 0 || (!bugs.has("f15") && t.mx > t.cur))) t.wk = 1;
  }

  // ------------------------------------------------------------------------------------------------- the buckets

  /** A bucket instance's first delivery runs its constructor: a queue with no alarm is armed (I15). */
  function bootBucket(t: State, b: number): void {
    if (t.bt[b]) return;
    t.bt[b] = 1;
    if (!bugs.has("boot-arm") && !t.stop[b] && t.Q & MB[b]!) t.al[b] = 1;
  }
  /** A bucket reset: a new instance; an alarm handler that was running (a batch in flight) is retried by the platform. */
  function restartBucket(t: State, b: number): void {
    t.be[b] = t.be[b]! ^ 1;
    if (t.I & MB[b]!) t.al[b] = 1;
    t.I &= ~MB[b]!;
    t.bt[b] = 0;
  }

  // ------------------------------------------------------------------------------------------------- the steps

  function steps(s: State): Step<State>[] {
    const out: Step<State>[] = [];
    const add = (label: string, actor: string, chans: string[], kind: "progress" | "fault", f: (t: State) => void | boolean) => {
      const t = clone(s);
      const fault = f(t) === true;
      t.M.sort(byNumber);
      out.push({ label, actor, chans, kind: fault ? "fault" : kind, next: t });
    };
    const inbox = (m: number): string => {
      const ty = mT(m);
      if (ty === REGF) return "gm";
      if (ty === REG || ty === IMP) return `b${ty === REG ? mA(m) % 2 : mA(m)}`;
      if (ty === REGS || ty === RSA) return `s${mA(m)}`;
      if (ty === MIRA) return `b${mA(m)}`;
      if (ty === RL) return "root";
      return "gm";
    };
    const newCode = s.code === 0;

    // Deliveries (one per distinct message).
    for (const [k, m] of s.M.entries()) {
      if (k > 0 && s.M[k - 1] === m) continue;
      const take = (t: State) => t.M.splice(t.M.indexOf(m), 1);
      const ty = mT(m);
      const [a, b, c] = [mA(m), mB(m), mC(m)];
      const to = inbox(m);
      const label = `${to}:${TYPE[ty]}(${a},${b},${c})`;
      if (ty === REG) {
        const bk = a % 2;
        // A shard with a stale layout (an incarnation the root does not hold): the bucket refuses it, writing nothing
        // (`DirectoryMismatch`), and refuses it again on every call; the shard then registers without the bucket's time.
        const refused = refusal && !b && (s.rg[a]! & 4) !== 0;
        const queues = !refused && !s.br[a] && !s.stop[bk] && !(bugs.has("m5") && b === 1);
        // The first refusal is the environment's choice (a fault); once refused, every call is refused (progress).
        if (refusal && !b)
          add(`${to}:refuse(${a},${c})`, to, [to, `s${a}`], refused ? "progress" : "fault", (t) => {
            take(t);
            bootBucket(t, bk);
            t.M.push(msg(REGS, a, c, 2));
          });
        if (!refused) {
          add(label, to, [to, b ? "gm" : `s${a}`], "progress", (t) => {
            take(t);
            bootBucket(t, bk);
            if (!t.br[a]) t.br[a] = 1;
            // The row, queued in the same transaction, and the alarm armed before the answer (I15).
            if (queues) (t.Q |= bit(a)), (t.al[bk] = 1);
            t.M.push(b ? msg(REGG, a, c, b - 1) : msg(REGS, a, c));
          });
        }
        // A reset after the queued row's commit and before the arm (the job's one crash): no alarm, no answer.
        if (queues && !s.cr)
          add(`${to}:crash-before-arm(${a},${b},${c})`, to, [to, b ? "gm" : `s${a}`], "fault", (t) => {
            take(t);
            bootBucket(t, bk);
            t.br[a] = 1;
            t.Q |= bit(a);
            t.cr = 1;
            restartBucket(t, bk);
            t.M.push(b ? msg(REGF, a, c, b - 1) : msg(REGS, a, c, 1));
          });
        // Seeded bug: the row queued for the mirror in a transaction of its own, before its catalog row's; a reset between
        // the two leaves a queued row with no catalog row (Mira r4832046084: an `applied` answer would dequeue it unsent).
        if (bugs.has("queue-apart") && queues && !s.cr)
          add(`${to}:queue-then-reset(${a},${b},${c})`, to, [to, b ? "gm" : `s${a}`], "fault", (t) => {
            take(t);
            bootBucket(t, bk);
            t.Q |= bit(a);
            t.cr = 1;
            restartBucket(t, bk);
            t.M.push(b ? msg(REGF, a, c, b - 1) : msg(REGS, a, c, 1));
          });
        // Seeded bug: the arm after the answer (round 0's order). A reset in between leaves the queued row with no
        // alarm, and the caller, answered ok, never retries, so no delivery boots the bucket to re-arm it.
        if (bugs.has("arm-after-answer") && queues && !s.cr)
          add(`${to}:answer-then-reset(${a},${b},${c})`, to, [to, b ? "gm" : `s${a}`], "fault", (t) => {
            take(t);
            bootBucket(t, bk);
            if (!t.br[a]) t.br[a] = 1;
            t.Q |= bit(a);
            t.M.push(b ? msg(REGG, a, c, b - 1) : msg(REGS, a, c));
            t.cr = 1;
            restartBucket(t, bk);
          });
      } else if (ty === REGS) {
        add(label, to, [to], "progress", (t) => {
          take(t);
          if (b === t.se[a] && t.call[a] === 1) (t.rg[a] = t.rg[a]! | (c === 2 ? 4 : c ? 0 : 1)), (t.call[a] = 0);
        });
      } else if (ty === REGF) {
        add(label, "gm", ["gm", `s${a}`], "progress", (t) => {
          take(t);
          if (b !== t.g || !(t.gs[a]! & bit(c))) return;
          t.gs[a] = t.gs[a]! & ~bit(c);
          t.M.push(msg(RSA, a, c, 0)); // the forward failed: registerShard refuses
        });
      } else if (ty === RSA) {
        add(label, to, [to], "progress", (t) => {
          take(t);
          if (b === t.se[a] && t.call[a] === 2) {
            if (c) t.rg[a] = t.rg[a]! | 2;
            t.call[a] = 0;
          }
        });
      } else if (ty === IMP) {
        add(label, to, [to, "gm"], "progress", (t) => {
          take(t);
          bootBucket(t, a);
          for (let i = 0; i < N; i++) if (c & bit(i) && !t.br[i]) t.br[i] = 2;
          t.M.push(msg(IMPA, a, b));
        });
      } else if (ty === MIRA) {
        add(label, to, [to], "progress", (t) => {
          take(t);
          if (b !== t.be[a]) return;
          const mine = MB[a]!;
          // c: 0 applied, 1 frozen, 2 Unavailable, 3 retired (frozen and retired stop the mirror for good).
          if (c === 0) t.Q &= ~(t.I & mine);
          if (c === 1 || c === 3) (t.stop[a] = 1), (t.Q &= ~mine), (t.al[a] = 0);
          t.I &= ~mine;
          if (c !== 1 && c !== 3 && t.Q & mine) t.al[a] = 1; // more queued, or `Unavailable`'s backoff: armed again
        });
      } else if (ty === RL) {
        add(label, "root", ["root", "gm"], "progress", (t) => {
          take(t);
          t.rl = Math.max(t.rl, a & 3);
          if (a & 4) t.rf = 1;
          t.M.push(msg(RLA, b, t.rl, t.rf));
        });
        // A failed root call (unreachable before the merge): `rootFirst` returns false.
        add(`root:fail(${a},${b})`, "root", ["root", "gm"], "fault", (t) => {
          take(t);
          if (b !== t.g) return;
          return rootFailed(t);
        });
      } else if (ty === RLA) {
        add(label, "gm", ["gm", "s0", "s1", "s2", "s3", "b0", "b1", "root"], "progress", (t) => {
          take(t);
          if (a !== t.g) return;
          if (b > t.gl) t.wk = 1; // a phase committed or read back: the copy runs, or checks it is done
          else if (tickCall(t) && ((t.inf - 1) & 3) === 2) t.wk = 0; // `copied` acked: the copy is done
          t.gl = Math.max(t.gl, b);
          if (c) t.gf = 1;
          t.fr = 1;
          t.inf = 0;
          t.pd = 0; // the commit covers every proposal the root may have merged
          if (t.st === 1) t.st = 2;
          // Progress even when a held mirror batch now answers `Unavailable`: the step consumed the root's answer.
          resume(t, false);
        });
        add(`gm:lost(${a},${b},${c})`, "gm", ["gm", "s0", "s1", "s2", "s3", "b0", "b1"], "fault", (t) => {
          take(t);
          if (a !== t.g) return;
          return rootFailed(t);
        });
      } else if (ty === RS) {
        add(label, "gm", ["gm", `s${a}`, `b${a % 2}`, "root"], "progress", (t) => {
          take(t);
          if (!newCode || (t.gl === 0 && !c)) {
            write(t, bit(a), false); // today's row (old code, or `global` without the dual write's time)
            t.M.push(msg(RSA, a, b, 1));
          } else if (c) regLegacy(t, a, b); // the dual write, in every phase (`global` included)
          else {
            t.M.push(msg(REG, a, 1 + b, t.g)); // the forward (V12)
            t.gs[a] = t.gs[a]! | bit(b);
          }
        });
      } else if (ty === REGG) {
        add(label, "gm", ["gm", `s${a}`, "root"], "progress", (t) => {
          take(t);
          if (b !== t.g || !(t.gs[a]! & bit(c))) return;
          t.gs[a] = t.gs[a]! & ~bit(c);
          regLegacy(t, a, c);
        });
      } else if (ty === IMPA) {
        add(label, "gm", ["gm", "b0", "b1"], "progress", (t) => {
          take(t);
          if (b !== t.g || !newCode) return;
          t.imp = 0;
          t.done = a + 1;
          if (bugs.has("copy-groups") || !groupsLeft(t).length) commitBatch(t);
          t.wk = 1;
        });
      } else if (ty === MIR) {
        add(label, "gm", ["gm", `b${a}`, "root"], "progress", (t) => {
          take(t);
          if (!newCode) return void t.M.push(msg(MIRA, a, b, 2)), true; // pre-bucket code: no such method
          return mirror(t, a, b, c);
        });
      }
    }

    // global:main's own steps.
    // The operator's `start` (test scaffolding until 4a1): sent again only after it answered ok:false.
    if (newCode && s.gl === 0 && !s.inf && s.st === 0) add("cli:start", "gm", ["gm", "root"], "progress", (t) => ((t.st = 1), rootFirst(t, 1, 0)));
    // The retire job: the operator's `retire` (slice 3a+'s command, abstracted to its root-first commit) once the copy
    // is done, sent again until it is committed (a crash between the root's ack and the commit is repaired at boot).
    if (sc.extra === "retire" && newCode && s.gl === 2 && !s.inf && s.cur === s.mx && !s.end && !s.imp) add("cli:retire", "gm", ["gm", "root"], "progress", (t) => rootFirst(t, 3, 0));
    // The alarm: a pending proposal first (in any phase), then the copy.
    if (newCode && s.wk && !s.imp && s.pd) {
      if (!s.inf) add("gm:repair", "gm", ["gm", "root"], "progress", (t) => rootFirst(t, 0, 0, true));
    } else if (newCode && s.wk && s.gl >= 1 && !s.imp) {
      const open = s.end !== 0 || s.row.some((r) => r > s.cur);
      if (open || s.gl === 2 || !s.inf) {
        add("gm:tick", "gm", ["gm", "b0", "b1", "root"], "progress", (t) => {
          if (!t.end) {
            const next = t.row.filter((r) => r > t.cur).sort(byNumber).slice(0, BATCH);
            if (!next.length) {
              if (t.gl === 1) rootFirst(t, 2, 0, true);
              else t.wk = 0;
              return;
            }
            t.end = next.at(-1)!;
            t.done = 0;
          }
          sendGroup(t);
        });
      }
    }
    if (sc.version === "rollback" && s.rb === 0 && !(rollbackIsCrash && s.cr)) add("gm:rollback", "gm", ["*"], "fault", (t) => ((t.code = 1), (t.rb = 1), (t.cr = rollbackIsCrash ? 1 : t.cr), restart(t, false)));
    if (s.rb === 1) add("gm:roll-forward", "gm", ["*"], "progress", (t) => ((t.code = 0), (t.rb = 2), restart(t, true)));

    // Buckets: the mirror's batch.
    for (let b = 0; b < 2; b++) {
      const q = s.Q & MB[b]! & ~s.I;
      // The alarm fires (and boots the bucket): one batch.
      if (q && s.al[b] && !(s.I & MB[b]!) && !s.stop[b]) add(`b${b}:mirror`, `b${b}`, [`b${b}`, "gm"], "progress", (t) => ((t.al[b] = 0), (t.bt[b] = 1), (t.I |= q), void t.M.push(msg(MIR, b, t.be[b], q))));
    }

    // Registrants.
    for (let i = NL; i < N; i++) {
      if (s.rg[i]! & 2 || s.call[i]) continue;
      add(`s${i}:register`, `s${i}`, [`s${i}`, `b${i % 2}`, "gm"], "progress", (t) => {
        // A refused shard registers through global:main without the bucket's time (the forward from `copying` on),
        // unless the seeded bug "no-refusal-fallback" sends it back to the bucket that keeps refusing it.
        if (t.kd[i] === A && !(t.rg[i]! & 1) && (!(t.rg[i]! & 4) || bugs.has("no-refusal-fallback"))) (t.call[i] = 1), t.M.push(msg(REG, i, 0, t.se[i]));
        else (t.call[i] = 2), t.M.push(msg(RS, i, t.se[i], t.kd[i] === A && t.rg[i]! & 1 ? 1 : 0));
      });
    }

    // One crash per job.
    if (!s.cr) {
      add("gm:crash", "gm", ["*"], "fault", (t) => ((t.cr = 1), restart(t, t.code === 0)));
      for (let b = 0; b < 2; b++) add(`b${b}:crash`, `b${b}`, [`b${b}`], "fault", (t) => void ((t.cr = 1), restartBucket(t, b)));
      for (let i = NL; i < N; i++) add(`s${i}:crash`, `s${i}`, [`s${i}`], "fault", (t) => void ((t.cr = 1), (t.se[i] = t.se[i]! ^ 1), (t.call[i] = 0)));
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------------- the encoding

  const HEAD = 18;
  const PER = 7;
  function encode(s: State): Uint8Array {
    const out = new Uint8Array(HEAD + PER * N + 6 + 2 * s.M.length);
    out.set([s.code, s.rb, s.cr, s.rl, s.rf, s.gl, s.gf, s.cur, s.end, s.done, s.mx, s.qd, s.g, s.fr, s.inf, s.wk | (s.bad << 1) | (s.st << 4), s.imp, s.pd]);
    let at = HEAD;
    for (let i = 0; i < N; i++) for (const v of [s.kd[i]!, s.row[i]!, s.br[i]!, s.rg[i]!, s.call[i]!, s.se[i]!, s.gs[i]!]) out[at++] = v;
    for (let b = 0; b < 2; b++) (out[at++] = s.stop[b]! | (s.be[b]! << 1) | (s.al[b]! << 2) | (s.bt[b]! << 3)), (out[at++] = s.gb[b]!);
    out[at++] = s.Q;
    out[at++] = s.I;
    for (const m of s.M) (out[at++] = m >>> 8), (out[at++] = m & 255);
    return out;
  }
  function decode(x: Uint8Array): State {
    const h = Array.from(x.subarray(0, HEAD));
    const per = (k: number) => Array.from({ length: N }, (_, i) => x[HEAD + i * PER + k]!);
    let at = HEAD + PER * N;
    const stop: number[] = [];
    const be: number[] = [];
    const gb: number[] = [];
    const al: number[] = [];
    const bt: number[] = [];
    for (let b = 0; b < 2; b++) stop.push(x[at]! & 1), be.push((x[at]! >>> 1) & 1), al.push((x[at]! >>> 2) & 1), bt.push(x[at++]! >>> 3), gb.push(x[at++]!);
    const Q = x[at++]!;
    const I = x[at++]!;
    const M: number[] = [];
    for (; at < x.length; at += 2) M.push((x[at]! << 8) | x[at + 1]!);
    const [code, rb, cr, rl, rf, gl, gf, cur, end, done, mx, qd, g, fr, inf, wkb, imp, pd] = h as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number];
    return { code, rb, cr, rl, rf, gl, gf, cur, end, done, mx, qd, pd, g, fr, inf, wk: wkb & 1, bad: (wkb >>> 1) & 7, st: wkb >>> 4, imp, kd: per(0), row: per(1), br: per(2), rg: per(3), call: per(4), se: per(5), gs: per(6), stop, be, gb, al, bt, Q, I, M };
  }

  const MAX_MSGS = 10;
  const shardIdx = Array.from({ length: N }, (_, i) => i);

  // ---------------------------------------------------------------------------------------------- the vector

  // Every component of the state with its domain (values 0..size − 1): `outside` checks each one, and `vector` is
  // their product, so a reachable state outside the product fails the run instead of passing unchecked.
  type Scalar = { [K in keyof State]: State[K] extends number ? K : never }[keyof State];
  type PerActor = { [K in keyof State]: State[K] extends number[] ? K : never }[keyof State];
  const GM: ReadonlyArray<readonly [Scalar, number, string]> = [
    ["code", 2, "code"], ["rb", 3, "rollback"], ["gl", 4, "legacy"], ["gf", 2, "frozen"], ["cur", N + 1, "cursor"], ["end", N + 1, "batch end"],
    ["mx", N + 1, "max rowid"], ["done", 3, "last bucket done"], ["qd", 2, "quarantined"], ["pd", 8, "pending"], ["g", 4, "instance"],
    ["fr", 2, "read"], ["inf", 33, "in flight"], ["wk", 2, "woken"], ["imp", 3, "import"], ["st", 3, "start"], ["bad", 8, "ghosts"],
  ];
  const ROOT: ReadonlyArray<readonly [Scalar, number, string]> = [["rl", 4, "legacy"], ["rf", 2, "frozen"]];
  const CRASHES: ReadonlyArray<readonly [Scalar, number, string]> = [["cr", 2, "crashes"]];
  const SHARD: ReadonlyArray<readonly [PerActor, number, string]> = [
    ["kd", 3, "kind"], ["row", N + 1, "rowid"], ["br", 3, "bucket row"], ["rg", 8, "registration"], ["call", 3, "call"], ["se", 2, "epoch"], ["gs", 64, "held"],
  ];
  const BUCKET: ReadonlyArray<readonly [PerActor, number, string]> = [["stop", 2, "stopped"], ["be", 2, "instance"], ["gb", 33, "held batch"], ["al", 2, "armed"], ["bt", 2, "booted"]];
  const product = (c: ReadonlyArray<readonly [unknown, number, string]>) => c.reduce((p, [, d]) => p * d, 1);
  /** Each component as `name (key) domain`: d.test.ts checks every key of the state is named in the vector. */
  const names = (c: ReadonlyArray<readonly [string, number, string]>) => c.map(([k, d, n]) => `${n} (${k}) ${d}`).join(" × ");
  /** Multisets of at most MAX_MSGS message codes (16 bits each): Σ_k C(2¹⁶ + k − 1, k). */
  const MSG_SETS = Array.from({ length: MAX_MSGS + 1 }, (_, k) => k).reduce((sum, k) => {
    let c = 1;
    for (let j = 1; j <= k; j++) c = (c * (2 ** 16 + j - 1)) / j;
    return sum + c;
  }, 0);
  const inDomain = (v: number, d: number) => Number.isInteger(v) && v >= 0 && v < d;
  return {
    name: `D(slice 2; version ${sc.version}, extra ${sc.extra}; legacy rows ${NL}, registrants ${bounds.registrants})`,
    initial() {
      const kinds = bounds.registrants === 2 ? [[A, 2]] : [[A], [2]];
      return kinds.map((rk) => ({
        code: 0, rb: 0, cr: 0, rl: 0, rf: 0, gl: 0, gf: 0, cur: 0, end: 0, done: 0, mx: NL, qd: 0, pd: 0, g: 0, fr: 0, inf: 0, wk: 0, imp: 0, st: 0, bad: 0,
        kd: [...Array.from({ length: NL }, () => L), ...rk],
        row: shardIdx.map((i) => (i < NL ? i + 1 : 0)),
        br: shardIdx.map(() => 0), rg: shardIdx.map(() => 0), call: shardIdx.map(() => 0), se: shardIdx.map(() => 0), gs: shardIdx.map(() => 0),
        stop: [0, 0], be: [0, 0], gb: [0, 0], al: [0, 0], bt: [1, 1], Q: 0, I: 0, M: [],
      }));
    },
    steps,
    canonical: (s) => ({ bytes: encode(s), rename: (l) => l }),
    decode,
    show(s) {
      const sh = shardIdx.map((i) => `${KIND[s.kd[i]!]}${i}{row${s.row[i]} b${s.br[i]} rg${s.rg[i]} call${s.call[i]} e${s.se[i]} gs${s.gs[i]}${s.Q & bit(i) ? " Q" : ""}${s.I & bit(i) ? " I" : ""}}`);
      const ms = s.M.map((m) => `${TYPE[mT(m)]}(${mA(m)},${mB(m)},${mC(m)})`);
      return `gm{${s.code ? "old" : "new"} rb${s.rb} g${s.g} legacy${s.gl} frozen${s.gf} cur${s.cur} end${s.end} done${s.done} mx${s.mx} q${s.qd} pending:${s.pd ? proposal(s.pd) : "-"} read${s.fr} inf:${s.inf ? `${proposal((s.inf - 1) & 7)}${(s.inf - 1) & 8 ? "(alarm)" : ""}${(s.inf - 1) & 16 ? "(freeze read)" : ""}` : "-"} wk${s.wk} imp${s.imp} start${s.st}${s.bad ? ` BAD${s.bad}` : ""}} root{legacy${s.rl} frozen${s.rf}} b{stop${s.stop} e${s.be} held${s.gb} armed${s.al} booted${s.bt}} ${sh.join(" ")} cr${s.cr} M[${ms.join(" ")}]`;
    },
    invariant(s) {
      if (s.gl > s.rl) return `V2/I11: global:main committed legacy ${s.gl} while the root holds ${s.rl}`;
      if (s.gf && !s.rf) return "DD7/I11: global:main committed the freeze before the root recorded it";
      if (s.bad & 1) return "EE15/V5: global:main wrote a legacy row once the threshold was reached";
      if (s.bad & 2) return "V12: a registration was acked without its legacy row (a legacy-only reader that sees the ack misses the row), the freeze neither recorded, in flight nor pending";
      if (s.bad & 4) return "retired: a legacy row was written once the root held `retired`";
      for (let i = 0; i < N; i++) {
        if (s.row[i] && s.row[i]! <= s.cur && !s.br[i] && !(invalid(i) && s.qd)) return `§9.2: the copy cursor passed ${KIND[s.kd[i]!]}${i}'s legacy row, which is in no bucket and not quarantined`;
        if ((s.Q | s.I) & bit(i) && s.br[i] !== 1) return `mirror rows: ${KIND[s.kd[i]!]}${i} is ${s.I & bit(i) ? "in a mirror batch" : "queued for the mirror"} without its bucket row of origin shard`;
        if (s.br[i] === 1 && !s.row[i] && !(s.Q & bit(i)) && !(s.I & bit(i)) && !s.stop[i % 2]) return `m5/I15: ${KIND[s.kd[i]!]}${i} is in its bucket but neither in the legacy table nor queued for the mirror`;
        if (s.rg[i]! & 2 && !s.br[i] && !s.row[i]) return `F1: ${KIND[s.kd[i]!]}${i} was acked with no row`;
        // Bucket first, unless its bucket refused it (a stale layout): then today's legacy row, or the forward's bucket row (F1 above).
        if (s.kd[i] === A && s.rg[i]! & 2 && !s.br[i] && !(s.rg[i]! & 4)) return `§5: A${i} passed the gate without its bucket row`;
      }
      return null;
    },
    outside(s) {
      for (const [k, d, n] of [...GM, ...ROOT, ...CRASHES]) if (!inDomain(s[k], d)) return `${n} (${k}) is ${s[k]}, outside 0..${d - 1}`;
      for (const [comps, count] of [[SHARD, N], [BUCKET, 2]] as const)
        for (const [k, d, n] of comps) {
          if (s[k].length !== count) return `${k} has ${s[k].length} entries, not ${count}`;
          for (const [i, v] of s[k].entries()) if (!inDomain(v, d)) return `${n} (${k}[${i}]) is ${v}, outside 0..${d - 1}`;
        }
      for (const k of ["Q", "I"] as const) if (!inDomain(s[k], 2 ** N)) return `${k} is ${s[k]}, not a mask of ${N} shards`;
      if (s.M.length > MAX_MSGS) return `${s.M.length} messages in flight`;
      for (const [i, m] of s.M.entries()) {
        if (!inDomain(m, 2 ** 16) || !TYPE[mT(m)]) return `message ${m} is not a 16-bit code of a known type`;
        if (i > 0 && s.M[i - 1]! > m) return "the message multiset is not sorted";
      }
      return null;
    },
    goal: (s) =>
      s.code === 0 && s.gl === END && s.rl === END && s.cur === s.mx && !s.end && !s.imp && !s.inf && !s.M.length && !s.I &&
      shardIdx.every((i) => i < NL || s.rg[i]! & 2) && s.gs.every((x) => !x) && s.gb.every((x) => !x) && [0, 1].every((b) => s.stop[b] || !(s.Q & MB[b]!)),
    vector: [
      [`global:main (${names(GM)})`, product(GM)],
      [`root (${names(ROOT)})`, product(ROOT)],
      [`shards ${N} (${names(SHARD)})`, product(SHARD) ** N],
      [`buckets 2 (${names(BUCKET)}), the queue (Q) and in-flight (I) masks (2^${N} each)`, product(BUCKET) ** 2 * 4 ** N],
      [`messages (M) (a multiset of ≤ ${MAX_MSGS} 16-bit codes)`, MSG_SETS],
      [names(CRASHES), product(CRASHES)],
    ],
  };
}

/** The S jobs: version script × extra (6), plus none × retire (7), one registrant (A or F, an initial choice) and one pre-migration row. */
export function dSJobs(): DScenario[] {
  const out: DScenario[] = [];
  for (const version of ["none", "rollback"] as const) for (const extra of ["none", "quarantine", "freeze"] as const) out.push({ version, extra });
  // Retirement with new code only: a pre-bucket `global:main` after retirement refuses every call (§9.5), not this slice's.
  out.push({ version: "none", extra: "retire" });
  return out;
}

/** The F jobs: the same seven scenarios, both registrants and two pre-migration rows (in different buckets). */
export const D_F_JOBS: ReadonlyArray<{ scenario: DScenario; bounds: DBounds }> = dSJobs().map((scenario) => ({ scenario, bounds: D_F }));
