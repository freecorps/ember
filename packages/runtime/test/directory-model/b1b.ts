// Sub-model B1b (docs/design/catalog.md §12.1, slice 5a′): losses and acks. The registry's counters and `dir_losses`
// (one number per cause, the seeded allocator V9), the directory root's mirror of them, `ack-loss` under the registry
// lock (m1: check, the compare-and-set that names the loss, the root's ack; BB5's stored `ack_fast` and the
// unconditional re-send), the per-version check, the holding period with a rollback restarting it, the shed rule (m10,
// CR3: a bump's scope bucket's shed record, its availability watch and the progress read), and the conservative-loss
// rule (M3, Y5, Z3, AA5: the rebuild, the refinement, a late re-assertion of an older `root_do_id` and the
// `root-reset-evidence:` loss it records, BB5's pull). No `spread_s` facet (D-53 struck it with M1).
//
// Actors. `migrate` and `reregister` (the scripts' registry writers: an allocation is two statements, the row then the
// counter, 4b2-6, with a crash between them and a re-run), the CLI's `ack-loss`, the directory root (its own allocation
// before a registry is bound, its loss events, the rebuild, the refinement, the late re-assertion's rule, the pull),
// the deployed versions (a rollback is a fault, the forward deploy progress), two shards S1, S2 of one scope bucket
// (active: re-registration due after the bump; idle: may stay missing until its next activity; a failed
// re-registration with its retry pending), the bucket (up / down / back up with its gap not yet recorded) and its shed
// record for the bump's generation: none / running (a record 0, 1 or ≥ 2 ticks old) / stopped. S1 may start with its
// row lost by the bucket (the incident the bump recovers, review A B2 on #367): the bucket classifies a call as a
// re-registration by the shard's `rereg` flag (a registered shard always sends it) or by its row, so a lost-row
// shard's failed call and its `late` retry are recorded like any other's; bug 63 drops the flag, making them a first
// registration's, which records nothing (EE17).
//
// Time is explicit: one `tick` ages every timer by one step of `max(2W, 90 min) / 2` (so "2 ticks" is each rule's
// window: `2 × 24 h` for a legacy loss, `t0 + 2W` for a bump, `at + 2W` for a root reset, `max(2W, 90 min)` after a
// bucket's last record). Timing assumptions, each a guard on `tick` (stated by §4.3 and §4.4): an active shard's
// re-registration lands within W of its becoming due (the bump's deployment, or its activity; no tick while one is a
// tick overdue), and a failed call's retry lands within 90 min (no tick while a retry is a tick old).
//
// Checks. I7: one allocator (no number names two causes across the registry and the root), at most one number per
// cause, `acked ≤ since` on both sides, and no ack while an active version does not carry the loss (a ghost the ack's
// compare-and-set sets). I1 (in the jobs where every failed call is seen): no shard active in the holding period is
// missing when the ack lands (a ghost, set by the compare-and-set). The unseen-failure jobs (DD12, CR3b: a failed call
// may leave the record unchanged) check the residual's actual property instead: a shard missing after the ack holds a
// retry whose failure left the record unchanged; and their witness (`witness: true`) must reach such an ack, or the
// model would silently exclude the residual. Z3/I8: once the late re-assertion of an older identity was delivered, the
// archive scrub is refused (it is allowed only when every recorded loss is a conservative root reset refined `new` and
// acknowledged). Liveness: every loss becomes ackable and is acknowledged, and a fast ack of a conservative loss
// followed by the evidence records the `root-reset-evidence:` loss, POST lost or not (BB5's pull).
//
// Seeded bugs (§12.1's numbering): 3 (an ack that skips the per-version check), 5 (an allocation without the cause
// check: a re-run allocates again), 9 (the root allocates in its own storage with the registry bound), 21 (an ack that
// ignores the shed rule), 31 (the late re-assertion leaves an acknowledged conservative loss refined `new`), 36 (no
// pull of a registry ack the root has not received), 38 (a failed re-registration and its later success leave no
// record), 41 (a call after the watch stopped restarts it), 52 (the progress read without `t0`: a rollback's restart
// leaves a stopped watch stopped), 53 (the watch's firing runs its stop check before its gap check), 63 (a registered
// shard re-registering without `rereg`: the bucket that lost its row takes it for a first registration).
//
// Bounds (S): ≤ 3 loss numbers (4 causes: `flip:`, `bump:`, `root-reset:`, `root-reset-evidence:`), one fault of each
// kind (a crash between the allocator's statements, a rollback, a failed call, a lost ack POST, a bucket outage), two
// shards, one scope bucket. Every step names channel `*` (no partial-order reduction: the steps share the registry).
// Under-approximations: an idle shard's activity is modelled only inside the holding period (a later one is "its next
// activity", where it may be missing by design); a re-send by a later registry writer (an `ack-loss` re-run, a deploy)
// is a fault-kind step, never relied on for liveness, which is why the conservative job's liveness needs the pull.

import type { Model, Step } from "./checker.ts";

export type B1bScript = "none" | "legacy" | "bump" | "legacyBump" | "rootFirst" | "conservative";
export interface B1bScenario {
  script: B1bScript;
  /** DD12's unseen-failure jobs: a failed call may leave the bucket's record unchanged. */
  unseen?: boolean;
}
export type B1bBug = 3 | 5 | 9 | 21 | 31 | 36 | 38 | 41 | 52 | 53 | 63;

// Causes (one slot each in the registry's and the root's rows: the loss number, 0 = none).
const FLIP = 0;
const BUMP = 1;
const RESET = 2;
const EVID = 3;
const CAUSES = ["flip", "bump", "root-reset", "root-reset-evidence"] as const;

// State layout (one byte each).
const BOUND = 0; // the registry is bound (EMBER_REGISTRY)
const RS = 1; // registry dir_loss_since
const RA = 2; // registry dir_loss_acked
const RN = 3; // 3..6: registry rows per cause
const RFAST = 7; // ack_fast stored on the registry's latest acked row
const MS = 8; // root since
const MA = 9; // root acked
const MN = 10; // 10..13: root rows per cause
const ALLOC = 14; // a script's allocation: 0 none, 1 row inserted (counter not raised), 2 crashed after the row
const SP = 15; // script progress
const VER = 16; // 0: every active version carries the loss; 1: a rollback is active
const HP = 17; // the bump's holding period: ticks since t0 (0..2), 3 = not started
const LG = 18; // the legacy loss's window: ticks since max(t0, opened_at) (0..2), 3 = not started
const REC = 19; // shed record: 0 none, 1..3 running (last record 0, 1, ≥ 2 ticks old), 4 stopped
const BD = 20; // bucket: 0 up, 1 down, 2 back up, its gap not yet recorded
const SH = 21; // 21, 22: shards
const AK = 23; // ack-loss: 0 idle, 1 checked (not fast), 2 checked (fast), 3 registry written
const AKL = 24; // the loss it checked
const RB = 25; // 25, 26: rebuild of the root-reset loss / of the evidence loss: 0 not started, 1 running, 2 finished
const AGE = 27; // 27, 28: ticks since those losses were recorded (0..2)
const REF = 29; // refinement: 0 none, 1 new, 2 reset
const TRUTH = 30; // conservative job: 1 = the root really was reset (a late re-assertion will reveal it)
const LATE = 31; // the late re-assertion: 0 none, 1 in flight, 2 delivered
const FAULTS = 32; // faults used (bits)
const GHOST = 33; // ghosts (bits)
const SEED = 34; // migrate's read of the root's counter (V9)
const STALE = 35; // the watch started before the holding period's current t0 (a rollback's forward restarted it, EE9)
const LOST = 36; // bits: the bucket lost shard i's row (S1 only, initially); its successful re-registration restores it
const LEN = 37;

// Shards.
const L = 0; // listed (re-registered under the bump's generation, or before any bump)
const ST = 1; // active, re-registration due (0 ticks)
const IDLE = 2; // idle, missing until its next activity
const F0 = 3; // failed call, retry pending (0 / 1 tick old); seen, or unseen for a structural reason
const F1 = 4;
const U0 = 5; // failed call the bucket did not record although its watch ran (DD12's residual, unseen jobs only)
const U1 = 6;
const IDLE_OLD = 7; // idle, listed before the bump
const ST1 = 8; // active, re-registration due for a tick (it lands before the next one: within W)

const F_CRASH = 1;
const F_ROLLBACK = 2;
const F_FAIL = 4;
const F_POST = 8;
const F_DOWN = 16;

const G_VERSION = 1;
const G_TWICE = 2;
const G_I1 = 4;
const G_WITNESS = 8;
const G_FASTACK = 16;

type State = Uint8Array;

export function b1bModel(sc: B1bScenario, bugs: ReadonlySet<B1bBug> = new Set(), o: { witness?: boolean } = {}): Model<State> {
  const bug = (b: B1bBug) => bugs.has(b);
  const conservative = sc.script === "conservative";
  const bumpScript = sc.script === "bump" || sc.script === "legacyBump";
  const final = { none: 0, legacy: 1, bump: 2, legacyBump: 3, rootFirst: 4, conservative: 0 }[sc.script];
  /** The script's registry operation holds the registry lock (migrate, reregister; rootFirst's migrate from its read). */
  const locked = (s: State) => s[ALLOC] !== 0 || (sc.script === "rootFirst" ? s[SP] === 2 || s[SP] === 3 : s[SP]! < final);
  /** The cause the script allocates next (null: none). */
  const allocating = (s: State): number | null => {
    if (sc.script === "legacy") return s[SP] === 0 ? FLIP : null;
    if (sc.script === "bump") return s[SP] === 0 ? BUMP : null;
    if (sc.script === "legacyBump") return s[SP] === 0 ? FLIP : s[SP] === 1 ? BUMP : null;
    if (sc.script === "rootFirst") return s[SP] === 3 ? FLIP : null;
    return null;
  };
  const recorded = (s: State, c: number) => s[RN + c] !== 0 || s[MN + c] !== 0;
  const number = (s: State, c: number) => s[RN + c]! || s[MN + c]!;
  const maxRows = (s: State, base: number) => Math.max(s[base]!, s[base + 1]!, s[base + 2]!, s[base + 3]!);
  const copy = (s: State) => Uint8Array.from(s);

  /** The registry allocator: one atomic statement in the model (the root's calls), seeded (V9). */
  const registryAllocate = (n: State, c: number, seed: number) => {
    if (n[RN + c] !== 0) return n[RN + c]!;
    const k = Math.max(n[RS]!, n[RA]!, seed, maxRows(n, RN)) + 1;
    n[RN + c] = k;
    n[RS] = Math.max(n[RS]!, k);
    return k;
  };
  /** A root-side loss (root reset, or the evidence): the registry allocates when bound, the root mirrors it. */
  const rootLoss = (n: State, c: number) => {
    let k: number;
    if (n[BOUND] && !bug(9)) k = registryAllocate(n, c, n[MS]!);
    else k = n[MN + c] || n[MS]! + 1;
    n[MN + c] = k;
    n[MS] = Math.max(n[MS]!, k);
    n[RB + (c === EVID ? 1 : 0)] = 0;
    n[AGE + (c === EVID ? 1 : 0)] = 0;
  };
  /** The root applies an ack (a POST or its pull), through AA5's transaction: a fast ack meeting `refined = reset` records the evidence loss. */
  const rootAck = (n: State, l: number, fast: number) => {
    if (conservative && fast && n[REF] === 2 && n[MN + RESET] !== 0 && n[MN + RESET]! <= l && !recorded(n, EVID)) rootLoss(n, EVID);
    n[MA] = Math.max(n[MA]!, l);
    n[MS] = Math.max(n[MS]!, l);
  };
  /** The CLI adopts the root's rows the registry lacks and raises its counters; null on two allocators' collision (refused). */
  const adopt = (n: State): boolean => {
    for (let c = 0; c < 4; c++) {
      const m = n[MN + c]!;
      if (!m) continue;
      if (n[RN + c] && n[RN + c] !== m) return false;
      for (let d = 0; d < 4; d++) if (d !== c && n[RN + d] === m) return false;
      n[RN + c] = m;
    }
    n[RS] = Math.max(n[RS]!, n[MS]!, maxRows(n, RN));
    n[RA] = Math.max(n[RA]!, n[MA]!);
    return true;
  };

  /** Whether loss `c` is recovered now (§4.4), and whether acknowledging it skips the 2W wait. */
  const recovered = (s: State, c: number): { ok: boolean; fast: boolean } => {
    if (s[VER] === 1 && !bug(3)) return { ok: false, fast: false };
    if (c === FLIP) return { ok: s[LG] === 2, fast: false };
    if (c === BUMP) return { ok: s[HP] === 2 && s[BD] === 0 && (bug(21) || s[REC] === 3 || s[REC] === 4), fast: false };
    const i = c === EVID ? 1 : 0;
    if (s[RB + i] !== 2) return { ok: false, fast: false };
    const skip = c === RESET && conservative && s[REF] === 1;
    return { ok: s[AGE + i] === 2 || skip, fast: skip && s[AGE + i]! < 2 };
  };

  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    const add = (label: string, actor: string, kind: "progress" | "fault", f: (n: State) => void | false) => {
      const n = copy(s);
      if (f(n) === false) return;
      if (n.every((v, i) => v === s[i])) return; // a no-op is no step
      out.push({ label, actor, chans: ["*"], kind, next: n });
    };
    const fault = (bit: number) => (s[FAULTS]! & bit) === 0;

    // The script's allocation: the row, then the counter (4b2-6); a crash between them; the re-run.
    const c = allocating(s);
    const actor = c === FLIP ? "migrate" : "reregister";
    if (c !== null && (s[ALLOC] === 0 || s[ALLOC] === 2) && !(sc.script === "rootFirst" && s[SP] !== 3)) {
      add(`${actor}:insert ${CAUSES[c]}`, actor, "progress", (n) => {
        if (n[RN + c] !== 0) {
          // The cause is recorded: the statement inserts nothing (bug 5: it allocates a second number).
          if (bug(5)) n[GHOST] = n[GHOST]! | G_TWICE;
        } else {
          n[RN + c] = Math.max(n[RS]!, n[RA]!, sc.script === "rootFirst" ? n[SEED]! : 0, maxRows(n, RN)) + 1;
        }
        n[ALLOC] = 1;
      });
    }
    if (c !== null && s[ALLOC] === 1) {
      add(`${actor}:raise ${CAUSES[c]}`, actor, "progress", (n) => {
        n[RS] = Math.max(n[RS]!, n[RN + c]!);
        n[ALLOC] = 0;
        n[SP] = n[SP]! + 1;
        if (c === FLIP) n[LG] = 0;
      });
      if (fault(F_CRASH)) add(`${actor}:crash`, actor, "fault", (n) => {
        n[ALLOC] = 2;
        n[FAULTS] = n[FAULTS]! | F_CRASH;
      });
    }
    // The bump's deploy (reregister's last step): t0, every active shard's re-registration due, no shed row yet.
    if (bumpScript && s[SP] === final - 1 && s[RN + BUMP] !== 0 && s[ALLOC] === 0) {
      add("reregister:deploy", "reregister", "progress", (n) => {
        n[SP] = final;
        n[HP] = 0;
        n[REC] = 0;
        for (const i of [0, 1]) n[SH + i] = n[SH + i] === L ? ST : n[SH + i] === IDLE_OLD ? IDLE : n[SH + i]!;
      });
    }
    // rootFirst: the root allocates before a registry is bound, then the binding, then migrate reads the root (V9).
    if (sc.script === "rootFirst") {
      if (s[SP] === 0) add("root:allocate root-reset (no registry)", "root", "progress", (n) => {
        rootLoss(n, RESET);
        n[SP] = 1;
      });
      if (s[SP] === 1) add("registry:bind", "registry", "progress", (n) => {
        n[BOUND] = 1;
        n[SP] = 2;
      });
      if (s[SP] === 2) add("migrate:read root", "migrate", "progress", (n) => {
        n[SEED] = n[MS]!;
        if (!adopt(n)) return false;
        n[SP] = 3;
      });
      if (s[BOUND] && s[SP]! >= 2 && !recorded(s, EVID)) add("root:another loss", "root", "progress", (n) => rootLoss(n, EVID));
    }
    // The root's rebuilds, the refinement, the late re-assertion and its rule, the pull.
    for (const [cause, i] of [[RESET, 0], [EVID, 1]] as const) {
      if (recorded(s, cause) && s[RB + i]! < 2) add(`root:rebuild ${CAUSES[cause]}`, "root", "progress", (n) => void (n[RB + i] = n[RB + i]! + 1));
    }
    if (conservative) {
      if (s[REF] === 0 && s[LATE] !== 2) add("root:refine new", "root", "progress", (n) => void (n[REF] = 1));
      if (s[TRUTH] === 1 && s[LATE] === 0) add("bucket:late re-assertion", "bucket", "progress", (n) => void (n[LATE] = 1));
      if (s[LATE] === 1) {
        add("root:late re-assertion arrives", "root", "progress", (n) => {
          n[LATE] = 2;
          // Z3: an acknowledged conservative loss refined `new` gets a `root-reset-evidence:` loss (bug 31: left as is).
          if (n[REF] === 1 && n[MA]! >= n[MN + RESET]!) {
            if (bug(31)) return;
            rootLoss(n, EVID);
          }
          n[REF] = 2;
        });
      }
      // BB5: the root pulls a registry ack it has not applied while `refined = reset` (bug 36: never).
      if (!bug(36) && s[REF] === 2 && s[RA]! > s[MA]!) add("root:pull the registry's ack", "root", "progress", (n) => rootAck(n, n[RA]!, n[RFAST]!));
    }

    // ack-loss <L>: under the registry lock; the check adopts the root's rows, reads the scope bucket (starting its
    // watch when it has no row) and refuses unless every unacknowledged loss up to L is recovered.
    if (s[AK] === 0 && !locked(s)) {
      add("cli:ack-loss check", "cli", "progress", (n) => {
        if (!adopt(n)) return false;
        const l = n[RS]!;
        if (l <= n[RA]!) return false;
        let ok = true;
        let fast = false;
        for (let k = n[RA]! + 1; k <= l; k++) {
          const cause = [0, 1, 2, 3].find((x) => n[RN + x] === k);
          if (cause === undefined) return false; // a number without its row: refused
          // The progress read starts the watch of a scope bucket that has no row, and restarts one that stopped but
          // started before the read's t0 (§4.3, m10, EE9).
          if (cause === BUMP && n[HP] !== 3 && n[BD] === 0 && !bug(21) && (n[REC] === 0 || (n[REC] === 4 && n[STALE] && !bug(52)))) {
            n[REC] = 1;
            n[STALE] = 0;
          }
          const r = recovered(n, cause);
          ok &&= r.ok;
          fast ||= r.fast;
        }
        if (ok) {
          n[AK] = fast ? 2 : 1;
          n[AKL] = l;
        }
      });
    }
    if (s[AK] === 1 || s[AK] === 2) {
      add("cli:ack-loss compare-and-set", "cli", "progress", (n) => {
        const l = n[AKL]!;
        n[AKL] = 0;
        if (n[RS] !== l || n[RA]! >= l) {
          n[AK] = 0; // a newer loss: refused, nothing written
          return;
        }
        if (n[VER] === 1) n[GHOST] = n[GHOST]! | G_VERSION;
        for (const i of [0, 1]) {
          const x = n[SH + i]!;
          if (x === ST || x === ST1 || x === F0 || x === F1) n[GHOST] = n[GHOST]! | G_I1;
          if (x === U0 || x === U1) n[GHOST] = n[GHOST]! | G_WITNESS;
        }
        n[RFAST] = n[AK] === 2 ? 1 : 0;
        if (n[AK] === 2 && n[RN + RESET] !== 0 && n[RN + RESET]! <= l) n[GHOST] = n[GHOST]! | G_FASTACK;
        n[RA] = l;
        n[AK] = 3;
      });
    }
    if (s[AK] === 3) {
      add("cli:ack-loss root ack", "cli", "progress", (n) => {
        rootAck(n, n[RA]!, n[RFAST]!);
        n[AK] = 0;
      });
      if (fault(F_POST)) add("cli:ack-loss root POST lost", "cli", "fault", (n) => {
        n[AK] = 0;
        n[FAULTS] = n[FAULTS]! | F_POST;
      });
    }
    // A later registry writer (an ack-loss re-run, a deploy) re-sends the registry's rows and latest ack (BB5): not
    // guaranteed to happen, so a fault-kind step.
    if (s[AK] === 0 && !locked(s) && s[BOUND]) {
      add("writer:re-send to the root", "cli", "fault", (n) => {
        for (let k = 0; k < 4; k++) if (n[RN + k] && !n[MN + k]) {
          n[MN + k] = n[RN + k]!;
          n[MS] = Math.max(n[MS]!, n[RN + k]!);
        }
        if (n[RA]! > n[MA]!) rootAck(n, n[RA]!, n[RFAST]!);
      });
    }

    // Versions: a rollback (not while the registry lock is held: a new-CLI deploy refuses then, I10) and the forward
    // deploy, which restarts the holding period; the watch now started before t0, so the progress read (carrying t0)
    // restarts it once it stopped (EE9; bug 52: a read without t0 never does).
    const started = s[HP] !== 3 || s[LG] !== 3;
    if (started && s[VER] === 0 && s[AK] === 0 && !locked(s) && fault(F_ROLLBACK)) {
      add("deploy:rollback", "deploy", "fault", (n) => {
        n[VER] = 1;
        n[FAULTS] = n[FAULTS]! | F_ROLLBACK;
      });
    }
    if (s[VER] === 1) {
      add("deploy:forward", "deploy", "progress", (n) => {
        n[VER] = 0;
        if (n[HP] !== 3) n[HP] = 0;
        if (n[LG] !== 3) n[LG] = 0;
        if (n[REC] !== 0) n[STALE] = 1;
      });
    }

    // The scope bucket: an outage, its return, the watch's firing (the gap, then the stop check; bug 53: reversed),
    // the stop, and a call after the stop (it stays stopped; bug 41: restarted).
    if (s[HP] !== 3) {
      if (s[BD] === 0 && fault(F_DOWN)) add("bucket:down", "bucket", "fault", (n) => {
        n[BD] = 1;
        n[FAULTS] = n[FAULTS]! | F_DOWN;
      });
      if (s[BD] === 1) add("bucket:up", "bucket", "progress", (n) => void (n[BD] = 2));
      if (s[BD] === 2) {
        add("bucket:firing", "bucket", "progress", (n) => {
          if (n[REC]! >= 1 && n[REC]! <= 3) n[REC] = bug(53) && n[REC] === 3 ? 4 : 1;
          n[BD] = 0;
        });
      }
      if (s[BD] === 0 && s[REC] === 3) add("bucket:watch stops", "bucket", "progress", (n) => void (n[REC] = 4));
      if (s[REC] === 4 && bug(41)) add("bucket:call after the stop", "bucket", "progress", (n) => void (n[REC] = 1));
    }

    // The shards (after the bump's deploy). A call is the bucket's re-registration (recorded on failure and when late)
    // when its row exists or the shard says so (`rereg`); bug 63: a lost-row shard's call without the flag is a first
    // registration's, which the bucket never records (EE17).
    if (s[HP] !== 3) {
      for (const i of [0, 1]) {
        const x = s[SH + i]!;
        const me = `s${i + 1}`;
        const seenByBucket = !bug(38) && !(bug(63) && (s[LOST]! & (1 << i)) !== 0);
        if (x === IDLE && s[HP] === 0) add(`${me}:activity`, me, "progress", (n) => void (n[SH + i] = ST));
        const due = x === ST || x === ST1;
        if (due && s[BD] !== 1) add(`${me}:re-register`, me, "progress", (n) => {
          n[SH + i] = L;
          n[LOST] = n[LOST]! & ~(1 << i);
        });
        if (due && fault(F_FAIL)) {
          const running = s[REC]! >= 1 && s[REC]! <= 3 && s[BD] === 0;
          add(`${me}:re-registration fails`, me, "fault", (n) => {
            n[SH + i] = F0;
            if (running && seenByBucket) n[REC] = 1; // a failure the bucket saw (EE17)
            n[FAULTS] = n[FAULTS]! | F_FAIL;
          });
          if (sc.unseen && running) add(`${me}:re-registration fails unseen`, me, "fault", (n) => {
            n[SH + i] = U0; // DD12: a partition, an outage under 120 s, a crash mid-call
            n[FAULTS] = n[FAULTS]! | F_FAIL;
          });
        }
        if ((x === F0 || x === F1 || x === U0 || x === U1) && s[BD] !== 1) {
          add(`${me}:retry succeeds`, me, "progress", (n) => {
            n[SH + i] = L;
            n[LOST] = n[LOST]! & ~(1 << i);
            if (seenByBucket) n[REC] = 1; // a late re-registration (CR3)
          });
        }
      }
    }

    // Time.
    const shards = [s[SH]!, s[SH + 1]!];
    if (!shards.some((x) => x === F1 || x === U1 || x === ST1)) {
      add("clock:tick", "clock", "progress", (n) => {
        if (n[HP]! < 2) n[HP] = n[HP]! + 1;
        if (n[LG]! < 2) n[LG] = n[LG]! + 1;
        if (n[REC]! >= 1 && n[REC]! <= 2) n[REC] = n[REC]! + 1;
        for (const [cause, i] of [[RESET, 0], [EVID, 1]] as const) if (recorded(n, cause) && n[AGE + i]! < 2) n[AGE + i] = n[AGE + i]! + 1;
        for (const i of [0, 1]) {
          if (n[SH + i] === F0 || n[SH + i] === U0) n[SH + i] = n[SH + i]! + 1;
          else if (n[SH + i] === ST) n[SH + i] = ST1;
        }
      });
    }
    return out;
  };

  /** The scrub's rule over the merged view (I8, Y5): every recorded loss a conservative root reset refined `new` and acknowledged. */
  const scrubAllowed = (s: State) => {
    for (let c = 0; c < 4; c++) {
      if (!recorded(s, c)) continue;
      if (!(c === RESET && conservative && s[REF] === 1 && Math.max(s[RA]!, s[MA]!) >= number(s, c))) return false;
    }
    return true;
  };

  const invariant = (s: State): string | null => {
    const g = s[GHOST]!;
    if (o.witness && g & G_WITNESS) return "witness: an ack landed while a shard held a retry whose failure left the record unchanged (DD12)";
    if (g & G_VERSION) return "I7: a loss acknowledged while an active version does not carry it";
    if (g & G_TWICE) return "I7: two loss numbers for one cause";
    for (let c = 0; c < 4; c++) {
      if (s[RN + c] && s[MN + c] && s[RN + c] !== s[MN + c]) return `I7: ${CAUSES[c]} has two numbers (two allocators)`;
      for (let d = 0; d < 4; d++) {
        if (d === c) continue;
        const k = s[RN + c] || 0;
        if (k && (s[RN + d] === k || s[MN + d] === k)) return `I7: loss ${k} names two causes (two allocators)`;
        if (s[MN + c] && s[MN + d] === s[MN + c]) return `I7: loss ${s[MN + c]} names two causes (two allocators)`;
      }
    }
    if (s[RA]! > s[RS]! || s[MA]! > s[MS]!) return "I7: acked above since";
    if (g & G_I1) return "I1: a shard active in the holding period is missing after the ack";
    if (s[LATE] === 2 && scrubAllowed(s) && (s[RS]! > 0 || s[MS]! > 0)) return "Z3/I8: the scrub is allowed after the evidence of a reset";
    return null;
  };

  const goal = (s: State) => {
    if (s[ALLOC] !== 0 || s[SP] !== final || s[AK] !== 0 || s[VER] !== 0) return false;
    for (let c = 0; c < 4; c++) if (recorded(s, c) && (!s[RN + c] || s[RA]! < s[RN + c]!)) return false;
    if (s[RA]! < s[MS]!) return false;
    if (conservative && s[TRUTH] === 1 && s[LATE] !== 2) return false;
    if (conservative && s[TRUTH] === 1 && s[GHOST]! & G_FASTACK && !recorded(s, EVID)) return false;
    return true;
  };

  const initial = (): State[] => {
    const base = new Uint8Array(LEN);
    base[BOUND] = sc.script === "rootFirst" ? 0 : 1;
    base[HP] = 3;
    base[LG] = 3;
    const out: State[] = [];
    if (bumpScript) {
      // Each shard active (listed before the bump) or idle, symmetric: S1 ≤ S2; and S1 active with its row lost.
      for (const [a, b, lost] of [[L, L, 0], [L, IDLE_OLD, 0], [IDLE_OLD, IDLE_OLD, 0], [L, L, 1], [L, IDLE_OLD, 1]]) {
        const s = copy(base);
        s[SH] = a!;
        s[SH + 1] = b!;
        s[LOST] = lost!;
        out.push(s);
      }
    } else if (conservative) {
      for (const truth of [0, 1]) {
        const s = copy(base);
        s[TRUTH] = truth;
        s[RN + RESET] = 1;
        s[RS] = 1;
        s[MN + RESET] = 1;
        s[MS] = 1;
        out.push(s);
      }
    } else out.push(base);
    return out;
  };

  const SHOW_SH = ["L", "St", "I", "F0", "F1", "U0", "U1", "I-old", "St1"];
  return {
    name: `B1b ${sc.script}${sc.unseen ? " unseen" : ""}${bugs.size ? ` bugs ${[...bugs].join(",")}` : ""}`,
    initial,
    steps,
    canonical: (s) => ({ bytes: s, rename: (l) => l }),
    decode: (b) => Uint8Array.from(b),
    show: (s) =>
      `reg{since ${s[RS]} acked ${s[RA]}${s[RFAST] ? " fast" : ""} rows ${[0, 1, 2, 3].map((c) => s[RN + c]).join("/")}${s[BOUND] ? "" : " unbound"}} root{since ${s[MS]} acked ${s[MA]} rows ${[0, 1, 2, 3].map((c) => s[MN + c]).join("/")}} sp ${s[SP]} alloc ${s[ALLOC]} ver ${s[VER]} hp ${s[HP]} lg ${s[LG]} rec ${s[REC]} bd ${s[BD]} shards ${SHOW_SH[s[SH]!]},${SHOW_SH[s[SH + 1]!]} ak ${s[AK]}/${s[AKL]} rb ${s[RB]},${s[RB + 1]} age ${s[AGE]},${s[AGE + 1]} ref ${s[REF]} truth ${s[TRUTH]} late ${s[LATE]} faults ${s[FAULTS]} ghost ${s[GHOST]}${s[STALE] ? " stale" : ""}${s[LOST] ? ` lost ${s[LOST]}` : ""}`,
    invariant,
    outside(s) {
      for (const [i, [name, size]] of VECTOR.entries()) if (s[i]! >= size) return `${name} = ${s[i]}`;
      return null;
    },
    goal,
    vector: VECTOR,
  };
}

/** Each byte's domain, in layout order (their product bounds a job's reachable states). */
const VECTOR: ReadonlyArray<readonly [string, number]> = [
  ["registry bound", 2], ["registry since", 4], ["registry acked", 4],
  ["row flip", 4], ["row bump", 4], ["row root-reset", 4], ["row evidence", 4], ["ack_fast", 2],
  ["root since", 4], ["root acked", 4], ["root row flip", 4], ["root row bump", 4], ["root row root-reset", 4], ["root row evidence", 4],
  ["allocation", 3], ["script", 5], ["versions", 2], ["holding period", 4], ["legacy window", 4], ["shed record", 5], ["bucket", 3],
  ["S1", 9], ["S2", 9], ["ack-loss", 4], ["ack-loss L", 4], ["rebuild", 3], ["evidence rebuild", 3], ["reset age", 3], ["evidence age", 3],
  ["refined", 3], ["truth", 2], ["late re-assertion", 3], ["faults", 32], ["ghosts", 32], ["seed", 4], ["stale watch", 2], ["lost rows", 4],
];

/** The S jobs (§12.1): every loss script, and the two bump scripts again as unseen-failure jobs (DD12). */
export function b1bSJobs(): B1bScenario[] {
  return [
    ...(["none", "legacy", "bump", "legacyBump", "rootFirst", "conservative"] as const).map((script) => ({ script })),
    { script: "bump", unseen: true },
    { script: "legacyBump", unseen: true },
  ];
}
