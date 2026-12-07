// Sub-model D, slice 2 (docs/design/catalog.md §12.1 row D, without retirement): `global:main`'s legacy copy, the
// buckets' mirror and the freeze, the root's `legacy`, the dual write and the forward, against
// packages/runtime/src/directory-legacy.ts (and the mirror queue of directory.ts). Slices 3a+ add the reader, the
// retirement, the marker, the deletion and its cursor, and the versions with different `p`; until then `legacy` stops
// at `copied` and the version dimension is `global:main`'s own: a rollback to pre-bucket code and the roll forward.
//
// Actors: `global:main` (new or old code; a restart gives it a new instance), the root (`legacy`, the freeze), buckets
// b0 and b1 (rows with their origin, the mirror queue, its batch in flight, `mirror_stopped`), and the shards: L0
// (and L1 at F), registered by old code before the migration (legacy rows only), and the registrants, A (the layout
// secret: the dual write, catalog §5) and F (no secret: `global:main` forwards it, §4.2). Shard i belongs to bucket
// i mod 2. At S one registrant, A or F (an initial choice); at F both.
//
// What each step is (a DO transaction between awaits, one RPC send, one delivery):
//   - registration: A calls its bucket (the row, origin shard, queued for the mirror in the same transaction), then
//     `registerShard` with the bucket's time; F calls `registerShard`. `global:main` in `global` (or old code) writes
//     today's legacy row; from `copying` on it writes the dual write's row, or forwards F to its bucket and then writes
//     it (V12), each write subject to `writable()` (below), and acks.
//   - `writable()`: the freeze recorded → no write (the mirror answers `frozen`); a root-first commit in flight → no
//     write (`Unavailable`, EE15); the freeze unread in this instance → a root read, whose continuation runs in the
//     ack's step (JS runs every awaiting continuation before the next input); the threshold → the freeze's root-first
//     commit and no write (`Unavailable`).
//   - root-first commits (V2): one at a time; the root merges by maximum and answers its values, which `global:main`
//     commits on the ack (`start`'s `copying`, the copy's `copied`, the freeze, the read). A lost or failed root call
//     is a fault.
//   - the copy: an alarm invocation computes a batch of 2 legacy rows by rowid (persisting its end), then sends at
//     most one `dirImport` (the 32-RPC cap, scaled down so a batch spans invocations); each ack persists the last
//     bucket done; after the last group the cursor advances, invalid names quarantined, in one transaction. Then
//     `copied`, root-first. A boot from `copying` on wakes the copy when a batch is open or a tail exists (F15).
//   - the mirror: a bucket sends its queued rows not in flight as one batch, any time (the 60 s wait and the 1,000-row
//     trigger are clock abstractions); `applied` dequeues, `frozen` stops it for good, `Unavailable` (a fault: old
//     code has no `legacyMirror`, or EE15) keeps the batch queued.
//   - faults: one crash per job (`global:main`, a bucket or a registrant), a failed or lost root call (unbounded), and
//     in the rollback scenario the rollback to pre-bucket code (its roll forward is progress).
//
// Extras (the legacy table's): `quarantine` (L0's name fails `isValidShardName`, so the copy quarantines it) and
// `freeze` (the threshold is reached once the legacy table holds one row more than the pre-migration rows).
//
// Checks: I11 (the root's `legacy` and freeze never behind `global:main`'s, V2, DD7), the copy (every legacy row the
// cursor passed is in its bucket or quarantined), legacy completeness within the mirror (a bucket row of origin
// `shard` is in the legacy table, queued or in flight, or the bucket's mirror stopped: m5, I15), the gate (a
// registration acked only with its row; the dual write's bucket row first), and no legacy write once the threshold is
// reached (EE15). Liveness: `copied` in the root and `global:main`, the cursor at the last row, every registrant
// registered, every queue drained or stopped, nothing in flight, new code.
//
// Seeded bugs: 12 (`global:main` commits a `legacy` value before the root's ack), 54 (`legacyMirror` applies a batch
// while the freeze's root-first commit is in flight), and three of this slice: "copy-groups" (the cursor advances once
// the first bucket group succeeded), "m5" (a forwarded registration is not queued for the mirror) and "f15" (the boot
// does not look for a tail). §12.1's 19, 20 and 39 need the retirement and the reader (slices 3a+).
//
// Reduction (stated, §12.1: a job over its budget is reduced in a stated way): in a rollback job at F, and in the
// rollback × freeze job at S, the rollback is the job's one crash (no other crash follows it; the rollback is itself
// a restart of `global:main`). Crashes combined with a rollback stay covered at S by the rollback × none and
// rollback × quarantine jobs, and a crash in every phase of the freeze by the none × freeze jobs at both bounds.
// Unreduced, the S rollback × freeze job had 5,107,217 states (103 s, 950 MB RSS), over the 2.5·10⁶ S budget, and the
// F rollback × none and rollback × quarantine jobs passed 10⁸ states (1,221 s and 1,347 s, 6.9 and 7.2 GB RSS).
//
// Measured (slice 2, #218; Apple M3, 8 cores, 16 GB, Node 24). §12.1's estimates for row D (with the retirement, the
// reader and the versions with different `p`, which slice 2 does not model yet): S ≤ 1.5·10⁶ states per job, F ≤
// 9.3·10⁷, ≈ 37 B per state.
//   S (`test:model`, d.test.ts: 6 jobs with safety and liveness, the POR check on the 3 version-none jobs, 5 seeded
//   bugs; 54 s in all, peak RSS 444 MB):
//     scenario              states     safety + liveness transitions   wall     B/state  peak RSS
//     none / none            30,093       114,386 +    214,567          0.4 s   194      102 MB
//     none / quarantine      17,195        67,055 +    121,463          0.2 s   340      103 MB
//     none / freeze         104,809       442,878 +    824,523          1.6 s    92      141 MB
//     rollback / none     1,324,487     7,801,005 + 14,275,554         26.5 s    95      365 MB
//     rollback / quarantine 497,769     2,851,922 +  5,051,007          9.2 s    73      392 MB
//     rollback / freeze     176,253       763,259 +  1,416,782          2.7 s   103      393 MB
//   Seeded bugs: 12 in 1 step (0 ms), 54 in 12 steps (0.7 s), copy-groups in 8 (7 ms), m5 in 6 (2 ms), f15 (a
//   deadlock) in 22 steps (13.8 s, found in the rollback / none job after the version-none jobs pass).
//   F (`test:model:f d:<row>`, one process per row under the heavy lock; POR, safety only, budget 10⁸):
//     row  scenario                 states        transitions   wall      transitions/s  B/state  peak RSS
//     d:0  none / none              1,555,119      8,107,389    16.1 s   504,167        77       373 MB
//     d:1  none / quarantine        1,145,189      5,886,638    11.6 s   508,347        99       330 MB
//     d:2  none / freeze            5,784,147     37,333,643    70.9 s   526,639        78       830 MB
//     d:3  rollback / none          2,994,945     15,935,288    31.2 s   511,351        84       565 MB
//     d:4  rollback / quarantine    2,181,770     11,482,005    22.3 s   514,050       102       543 MB
//     d:5  rollback / freeze       12,573,321     82,322,590   155.5 s   529,482        78      1.42 GB
//   Every job is under §12.1's estimates (S 1.32·10⁶ ≤ 1.5·10⁶, F 1.26·10⁷ ≤ 9.3·10⁷); bytes per state are 73–102 at
//   the jobs above 10⁵ states (A1a's header says why the compact checker exceeds the planned 37 B). Peak RSS is the
//   process's (`/usr/bin/time -l`). The largest collision probability (n²/2⁶⁵), d:5's, is 4.3·10⁻⁶.

import type { Model, Step } from "./checker.ts";

export type DExtra = "none" | "quarantine" | "freeze";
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
export type DBug = 12 | 54 | "copy-groups" | "m5" | "f15";

const KIND = ["L", "A", "F"] as const;
const L = 0;
const A = 1;
const BATCH = 2;

// Messages: type << 12 | a << 8 | b << 4 | c (each field 0..15), two bytes; the multiset is kept sorted.
const REG = 1; // → bucket of shard a: dirRegister; b = 0 from the shard (c its epoch), 1 + the shard's epoch for a forward (c the gm instance)
const REGS = 2; // → shard a: the bucket's ack (b its epoch)
const REGG = 3; // → gm: the bucket's ack of a's forward (b the gm instance, c the shard's epoch)
const RS = 4; // → gm: registerShard(a), b the shard's epoch, c = 1 with the dual write's time
const RSA = 5; // → shard a: b epoch, c = 1 ok, 0 failed (the callee crashed)
const IMP = 6; // → bucket a: dirImport, b the gm instance, c the rows (a shard mask)
const IMPA = 7; // → gm: bucket a's ack, b the gm instance
const MIR = 8; // → gm: legacyMirror from bucket a, b its instance, c the rows
const MIRA = 9; // → bucket a: b its instance, c 0 applied, 1 frozen, 2 Unavailable
const RL = 10; // → root: dirLegacy, a the proposal (1 copying, 2 copied, 3 the freeze, 4 a read), b the gm instance
const RLA = 11; // → gm: a the instance, b the root's legacy, c its freeze
const TYPE = ["", "REG", "REGS", "REGG", "RS", "RSA", "IMP", "IMPA", "MIR", "MIRA", "RL", "RLA"] as const;
const msg = (t: number, a = 0, b = 0, c = 0) => (t << 12) | (a << 8) | (b << 4) | c;
const mT = (m: number) => m >>> 12;
const mA = (m: number) => (m >>> 8) & 15;
const mB = (m: number) => (m >>> 4) & 15;
const mC = (m: number) => m & 15;
const PROPOSAL = ["", "copying", "copied", "freeze", "read"] as const;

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
  /** `global:main` in memory: instance, freeze read in this instance, the root-first commit in flight (proposal), copy woken, `dirImport` in flight (1 + bucket). */
  g: number;
  fr: number;
  inf: number;
  wk: number;
  imp: number;
  /** Ghost: a legacy write by new code at or past the threshold (EE15). */
  bad: number;
  /**
   * Per shard: kind, legacy rowid (0 none), bucket row (0 none, 1 origin shard, 2 legacy), registration bits (1
   * dir_registered, 2 catalog_registered), call in flight (1 bucket, 2 gm), epoch, and gm's held requests of that
   * shard, one per caller instance (each RPC is its own promise): bit e awaiting the forward's ack, bit 2 + e the read.
   */
  kd: number[];
  row: number[];
  br: number[];
  rg: number[];
  call: number[];
  se: number[];
  gs: number[];
  /** Per bucket: mirror stopped (frozen), instance, gm's held mirror batch (0, or 1 + epoch << 4 | rows). */
  stop: number[];
  be: number[];
  gb: number[];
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
  /** The stated reduction (§12.1, header): the rollback is the job's one crash in the rollback × freeze job, and at F in every rollback job. */
  const rollbackIsCrash = sc.version === "rollback" && (sc.extra === "freeze" || bounds.rollbackIsCrash);
  const clone = (s: State): State => ({ ...s, row: [...s.row], br: [...s.br], rg: [...s.rg], call: [...s.call], se: [...s.se], gs: [...s.gs], stop: [...s.stop], be: [...s.be], gb: [...s.gb], M: [...s.M] });

  // ------------------------------------------------------------------------------------------------- global:main

  /** The legacy upsert (EE4) with the cursor rule (§9.2): returns rows inserted. */
  function write(t: State, mask: number, checked: boolean): number {
    if (checked && big(t)) t.bad = 1;
    const atMax = t.cur >= t.mx;
    let n = 0;
    for (let i = 0; i < N; i++) if (mask & bit(i) && !t.row[i]) (t.row[i] = ++t.mx), n++;
    if (atMax && n && t.gl >= 1 && t.code === 0) t.cur = t.mx; // pre-bucket code knows no cursor
    return n;
  }
  function rootFirst(t: State, p: number): void {
    t.inf = p;
    t.M.push(msg(RL, p, t.g));
    if (bugs.has(12) && (p === 1 || p === 2)) t.gl = Math.max(t.gl, p);
  }
  /** `writable()`'s first half for a registration's legacy write (after the forward's ack, or the dual write's call). */
  function regLegacy(t: State, s: number, e: number): void {
    if (t.gf || t.inf) return void t.M.push(msg(RSA, s, e, 1));
    if (!t.fr) {
      rootFirst(t, 4);
      t.gs[s] = t.gs[s]! | bit(2 + e);
      return;
    }
    regFinish(t, s, e);
  }
  function regFinish(t: State, s: number, e: number): void {
    if (t.fr && !t.gf && !t.inf) {
      if (big(t)) rootFirst(t, 3);
      else write(t, bit(s), true);
    }
    t.M.push(msg(RSA, s, e, 1));
  }
  /** `legacyMirror` (§9.2); true when it answered `Unavailable` (the step is then a fault). */
  function mirror(t: State, b: number, e: number, rows: number): boolean {
    if (t.gf) return void t.M.push(msg(MIRA, b, e, 1)), false;
    if (bugs.has(54) && t.inf === 3) return void (write(t, rows, true), t.M.push(msg(MIRA, b, e, 0))), false;
    if (t.inf) return void t.M.push(msg(MIRA, b, e, 2)), true;
    if (!t.fr) {
      rootFirst(t, 4);
      t.gb[b] = 1 + ((e << 4) | rows);
      return false;
    }
    return mirFinish(t, b, e, rows);
  }
  function mirFinish(t: State, b: number, e: number, rows: number): boolean {
    if (t.gf) return void t.M.push(msg(MIRA, b, e, 1)), false;
    if (!t.fr || t.inf || big(t)) {
      t.M.push(msg(MIRA, b, e, 2));
      if (!t.fr || t.inf) return true;
      rootFirst(t, 3); // the threshold: `Unavailable`, and the freeze starts (progress)
      return false;
    }
    write(t, rows, true);
    t.M.push(msg(MIRA, b, e, 0));
    return false;
  }
  /** The held requests resume in the root call's step (ack or failure); true when one answered `Unavailable`. */
  function resume(t: State): boolean {
    let un = false;
    for (let s = 0; s < N; s++)
      for (let e = 0; e < 2; e++)
        if (t.gs[s]! & bit(2 + e)) {
          t.gs[s] = t.gs[s]! & ~bit(2 + e);
          regFinish(t, s, e);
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
  /** A new instance: in-memory state gone, held requests failed; new code's boot wakes the copy (F15). */
  function restart(t: State, boot: boolean): void {
    t.g++;
    t.fr = 0;
    t.inf = 0;
    t.imp = 0;
    t.wk = 0;
    for (let s = 0; s < N; s++) for (let e = 0; e < 2; e++) if (t.gs[s]! & (bit(e) | bit(2 + e))) t.M.push(msg(RSA, s, e, 0));
    t.gs.fill(0);
    for (let b = 0; b < 2; b++) if (t.gb[b]) t.M.push(msg(MIRA, b, (t.gb[b]! - 1) >>> 4, 2)), (t.gb[b] = 0);
    if (boot && t.gl >= 1 && (t.gl === 1 || t.end !== 0 || (!bugs.has("f15") && t.mx > t.cur))) t.wk = 1;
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
        add(label, to, [to, b ? "gm" : `s${a}`], "progress", (t) => {
          take(t);
          if (!t.br[a]) {
            t.br[a] = 1;
            if (!t.stop[a % 2] && !(bugs.has("m5") && b === 1)) t.Q |= bit(a);
          }
          t.M.push(b ? msg(REGG, a, c, b - 1) : msg(REGS, a, c));
        });
      } else if (ty === REGS) {
        add(label, to, [to], "progress", (t) => {
          take(t);
          if (b === t.se[a] && t.call[a] === 1) (t.rg[a] = t.rg[a]! | 1), (t.call[a] = 0);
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
          for (let i = 0; i < N; i++) if (c & bit(i) && !t.br[i]) t.br[i] = 2;
          t.M.push(msg(IMPA, a, b));
        });
      } else if (ty === MIRA) {
        add(label, to, [to], "progress", (t) => {
          take(t);
          if (b !== t.be[a]) return;
          const mine = MB[a]!;
          if (c === 0) t.Q &= ~(t.I & mine);
          if (c === 1) (t.stop[a] = 1), (t.Q &= ~mine);
          t.I &= ~mine;
        });
      } else if (ty === RL) {
        add(label, "root", ["root", "gm"], "progress", (t) => {
          take(t);
          if (a === 1 || a === 2) t.rl = Math.max(t.rl, a);
          if (a === 3) t.rf = 1;
          t.M.push(msg(RLA, b, t.rl, t.rf));
        });
        // A failed root call (unreachable, or its answer lost after the merge): `rootFirst` returns false.
        add(`root:fail(${a},${b})`, "root", ["root", "gm"], "fault", (t) => {
          take(t);
          if (b !== t.g) return;
          if (t.inf === 2) t.wk = 1; // the copy backs off and runs again
          t.inf = 0;
          resume(t);
        });
      } else if (ty === RLA) {
        add(label, "gm", ["gm", "s0", "s1", "s2", "s3", "b0", "b1", "root"], "progress", (t) => {
          take(t);
          if (a !== t.g) return;
          const p = t.inf;
          if (b > t.gl) t.wk = 1; // a phase committed or read back: the copy runs, or checks it is done
          else if (p === 2) t.wk = 0;
          t.gl = Math.max(t.gl, b);
          if (c) t.gf = 1;
          t.fr = 1;
          t.inf = 0;
          return resume(t);
        });
        add(`gm:lost(${a},${b},${c})`, "gm", ["gm", "s0", "s1", "s2", "s3", "b0", "b1"], "fault", (t) => {
          take(t);
          if (a !== t.g) return;
          if (t.inf === 2) t.wk = 1;
          t.inf = 0;
          resume(t);
        });
      } else if (ty === RS) {
        add(label, "gm", ["gm", `s${a}`, `b${a % 2}`, "root"], "progress", (t) => {
          take(t);
          if (!newCode || t.gl === 0) {
            write(t, bit(a), false); // today's row (old code; `global`: the dual write's time, same row)
            t.M.push(msg(RSA, a, b, 1));
          } else if (c) regLegacy(t, a, b);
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
    if (newCode && s.gl === 0 && !s.inf) add("cli:start", "gm", ["gm", "root"], "progress", (t) => rootFirst(t, 1));
    if (newCode && s.wk && s.gl >= 1 && !s.imp) {
      const open = s.end !== 0 || s.row.some((r) => r > s.cur);
      if (open || s.gl === 2 || !s.inf) {
        add("gm:tick", "gm", ["gm", "b0", "b1", "root"], "progress", (t) => {
          if (!t.end) {
            const next = t.row.filter((r) => r > t.cur).sort(byNumber).slice(0, BATCH);
            if (!next.length) {
              if (t.gl === 1) rootFirst(t, 2);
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
      if (q && !(s.I & MB[b]!) && !s.stop[b]) add(`b${b}:mirror`, `b${b}`, [`b${b}`, "gm"], "progress", (t) => ((t.I |= q), void t.M.push(msg(MIR, b, t.be[b], q))));
    }

    // Registrants.
    for (let i = NL; i < N; i++) {
      if (s.rg[i]! & 2 || s.call[i]) continue;
      add(`s${i}:register`, `s${i}`, [`s${i}`, `b${i % 2}`, "gm"], "progress", (t) => {
        if (t.kd[i] === A && !(t.rg[i]! & 1)) (t.call[i] = 1), t.M.push(msg(REG, i, 0, t.se[i]));
        else (t.call[i] = 2), t.M.push(msg(RS, i, t.se[i], t.kd[i] === A ? 1 : 0));
      });
    }

    // One crash per job.
    if (!s.cr) {
      add("gm:crash", "gm", ["*"], "fault", (t) => ((t.cr = 1), restart(t, t.code === 0)));
      for (let b = 0; b < 2; b++) add(`b${b}:crash`, `b${b}`, [`b${b}`], "fault", (t) => void ((t.cr = 1), (t.be[b] = t.be[b]! ^ 1), (t.I &= ~MB[b]!)));
      for (let i = NL; i < N; i++) add(`s${i}:crash`, `s${i}`, [`s${i}`], "fault", (t) => void ((t.cr = 1), (t.se[i] = t.se[i]! ^ 1), (t.call[i] = 0)));
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------------- the encoding

  const HEAD = 17;
  const PER = 7;
  function encode(s: State): Uint8Array {
    const out = new Uint8Array(HEAD + PER * N + 6 + 2 * s.M.length);
    out.set([s.code, s.rb, s.cr, s.rl, s.rf, s.gl, s.gf, s.cur, s.end, s.done, s.mx, s.qd, s.g, s.fr, s.inf, s.wk | (s.bad << 1), s.imp]);
    let at = HEAD;
    for (let i = 0; i < N; i++) for (const v of [s.kd[i]!, s.row[i]!, s.br[i]!, s.rg[i]!, s.call[i]!, s.se[i]!, s.gs[i]!]) out[at++] = v;
    for (let b = 0; b < 2; b++) out[at++] = s.stop[b]! | (s.be[b]! << 1), (out[at++] = s.gb[b]!);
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
    for (let b = 0; b < 2; b++) stop.push(x[at]! & 1), be.push(x[at++]! >>> 1), gb.push(x[at++]!);
    const Q = x[at++]!;
    const I = x[at++]!;
    const M: number[] = [];
    for (; at < x.length; at += 2) M.push((x[at]! << 8) | x[at + 1]!);
    const [code, rb, cr, rl, rf, gl, gf, cur, end, done, mx, qd, g, fr, inf, wkb, imp] = h as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number];
    return { code, rb, cr, rl, rf, gl, gf, cur, end, done, mx, qd, g, fr, inf, wk: wkb & 1, bad: wkb >>> 1, imp, kd: per(0), row: per(1), br: per(2), rg: per(3), call: per(4), se: per(5), gs: per(6), stop, be, gb, Q, I, M };
  }

  const MAX_MSGS = 10;
  const shardIdx = Array.from({ length: N }, (_, i) => i);
  return {
    name: `D(slice 2; version ${sc.version}, extra ${sc.extra}; legacy rows ${NL}, registrants ${bounds.registrants})`,
    initial() {
      const kinds = bounds.registrants === 2 ? [[A, 2]] : [[A], [2]];
      return kinds.map((rk) => ({
        code: 0, rb: 0, cr: 0, rl: 0, rf: 0, gl: 0, gf: 0, cur: 0, end: 0, done: 0, mx: NL, qd: 0, g: 0, fr: 0, inf: 0, wk: 0, imp: 0, bad: 0,
        kd: [...Array.from({ length: NL }, () => L), ...rk],
        row: shardIdx.map((i) => (i < NL ? i + 1 : 0)),
        br: shardIdx.map(() => 0), rg: shardIdx.map(() => 0), call: shardIdx.map(() => 0), se: shardIdx.map(() => 0), gs: shardIdx.map(() => 0),
        stop: [0, 0], be: [0, 0], gb: [0, 0], Q: 0, I: 0, M: [],
      }));
    },
    steps,
    canonical: (s) => ({ bytes: encode(s), rename: (l) => l }),
    decode,
    show(s) {
      const sh = shardIdx.map((i) => `${KIND[s.kd[i]!]}${i}{row${s.row[i]} b${s.br[i]} rg${s.rg[i]} call${s.call[i]} e${s.se[i]} gs${s.gs[i]}${s.Q & bit(i) ? " Q" : ""}${s.I & bit(i) ? " I" : ""}}`);
      const ms = s.M.map((m) => `${TYPE[mT(m)]}(${mA(m)},${mB(m)},${mC(m)})`);
      return `gm{${s.code ? "old" : "new"} rb${s.rb} g${s.g} legacy${s.gl} frozen${s.gf} cur${s.cur} end${s.end} done${s.done} mx${s.mx} q${s.qd} read${s.fr} inf:${PROPOSAL[s.inf]} wk${s.wk} imp${s.imp}${s.bad ? " BAD" : ""}} root{legacy${s.rl} frozen${s.rf}} b{stop${s.stop} e${s.be} held${s.gb}} ${sh.join(" ")} cr${s.cr} M[${ms.join(" ")}]`;
    },
    invariant(s) {
      if (s.gl > s.rl) return `V2/I11: global:main committed legacy ${s.gl} while the root holds ${s.rl}`;
      if (s.gf && !s.rf) return "DD7/I11: global:main committed the freeze before the root recorded it";
      if (s.bad) return "EE15/V5: global:main wrote a legacy row once the threshold was reached";
      for (let i = 0; i < N; i++) {
        if (s.row[i] && s.row[i]! <= s.cur && !s.br[i] && !(invalid(i) && s.qd)) return `§9.2: the copy cursor passed ${KIND[s.kd[i]!]}${i}'s legacy row, which is in no bucket and not quarantined`;
        if (s.br[i] === 1 && !s.row[i] && !(s.Q & bit(i)) && !(s.I & bit(i)) && !s.stop[i % 2]) return `m5/I15: ${KIND[s.kd[i]!]}${i} is in its bucket but neither in the legacy table nor queued for the mirror`;
        if (s.rg[i]! & 2 && !s.br[i] && !s.row[i]) return `F1: ${KIND[s.kd[i]!]}${i} was acked with no row`;
        if (s.kd[i] === A && s.rg[i]! & 2 && !s.br[i]) return `§5: A${i} passed the gate without its bucket row`;
      }
      return null;
    },
    outside(s) {
      if (s.M.length > MAX_MSGS) return `${s.M.length} messages in flight`;
      if (s.g > 3) return "global:main's instance";
      return null;
    },
    goal: (s) =>
      s.code === 0 && s.gl === 2 && s.rl === 2 && s.cur === s.mx && !s.end && !s.imp && !s.inf && !s.M.length && !s.I &&
      shardIdx.every((i) => i < NL || s.rg[i]! & 2) && s.gs.every((x) => !x) && s.gb.every((x) => !x) && [0, 1].every((b) => s.stop[b] || !(s.Q & MB[b]!)),
    vector: [
      ["global:main (code 2 × rollback 3 × legacy 3 × frozen 2 × cursor, batch end, max rowid ≤ N+1 each × last bucket done 3 × quarantined 2 × instance 4 × read 2 × in flight 5 × woken 2 × import 3)", 2 * 3 * 3 * 2 * (N + 1) ** 3 * 3 * 2 * 4 * 2 * 5 * 2 * 3],
      ["root (legacy 3 × frozen 2)", 6],
      [`shards ${N} (rowid ≤ N+1 × bucket row 3 × registration 4 × call 3 × epoch 2 × held 16)`, ((N + 1) * 3 * 4 * 3 * 2 * 16) ** N],
      ["buckets 2 (stopped 2 × instance 2 × held batch 33) and the queue and in-flight masks", (2 * 2 * 33) ** 2 * 4 ** N],
      [`messages (a multiset of ≤ ${MAX_MSGS} over 2¹⁶ codes; bounded by the protocol: one call per actor in flight)`, 2 ** 16],
      ["crashes", 2],
    ],
  };
}

/** The S jobs: version script × extra (6), one registrant (A or F, an initial choice) and one pre-migration row. */
export function dSJobs(): DScenario[] {
  const out: DScenario[] = [];
  for (const version of ["none", "rollback"] as const) for (const extra of ["none", "quarantine", "freeze"] as const) out.push({ version, extra });
  return out;
}

/** The F jobs: the same six scenarios, both registrants and two pre-migration rows (in different buckets). */
export const D_F_JOBS: ReadonlyArray<{ scenario: DScenario; bounds: DBounds }> = dSJobs().map((scenario) => ({ scenario, bounds: D_F }));
