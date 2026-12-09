// Sub-model G (docs/design/catalog.md §12.1, slice 7a′1): report order across an app-shard restore (CR8, DD13, EE6,
// EE7, EE13, EE14, FF1, FF2). One shard S and its bucket's row. The shard is an instance:
//   0 live; 1 reserved by `restorePrepare`, its fence not sent; 2 reserved, the fence in flight; 3 reserved, the fence
//   settled (committed, or failed after its 3 attempts: the restore proceeds unfenced and logged, EE13) and the restore
//   not applied yet (the window a still-running instance could learn the new epoch in, DD13); 4 restored (the next
//   session after the restore), its post-restore fence not sent; 5 that fence in flight; 6 its answer in flight; 7 done
//   (FF2; `restoreFinish` folded into 4, since the fence's send can be scheduled arbitrarily late anyway).
// Its meta: `dir_report_epoch` 0..3, `dir_report_seq` 0..3, `dir_report_due` with `dir_report_due_from` (a pair). The
// bookmark (the restored meta) is fixed by the job: before the shard's first applied report (seq 0, the flag set from
// (0, 0)) or after it (seq 1, the flag clear); the restore is enabled only once the live instance has been in that
// state. The restored instance may also set the flag at boot (a migration across the restore). The row:
// `(report_epoch, report_seq)` and whether its stored report was produced after the restore. ≤ 2 RPCs in flight, each a
// report request (a `dirReport`, or a registration carrying one: one answer rule since EE6) with its pair, the
// incarnation that sent it and its schema, or its answer (applied echoing the report's pair, FF1, or refused with the
// row's); an answer returns to the incarnation that sent the request, and a crashed or replaced incarnation's answers
// are lost. A fence request left by a crashed instance may still commit later (a stray fence). Faults: one crash, the
// pre-restore fence's failure, and (the migration job) one version change. One restore per job.
//
// Steps follow `ShardReports` (src/directory-report.ts) and `DirBucket.applyReport`/`fence` (src/directory.ts): S sends
// only while the flag is set (rule 1: the seq persisted before the send); the bucket applies only a lexicographically
// higher pair and refuses anything else with the row's; S adopts a refusal, or the post-restore fence's answer, only
// when it is above its own pair (EE7), which sets the flag with `due_from` = that pair (FF1); only an applied answer
// above `due_from` clears the flag (EE6, FF1), reserved or not; the reserved instance sends, adopts and re-sends nothing
// (rule 2, EE14) and ignores its fence's answer; every restored instance fences again until a call succeeds (rule 2a).
//
// Checks. I16: no report produced before the restore (by the instance the restore replaced) is applied after the
// restore's fence committed or after the post-restore fence committed, once that restore applies. EE7: within one
// incarnation's lineage (meta survives a crash, not a restore) no pair is sent that is not above every pair sent
// before. FF1: the flag is cleared only by an applied answer above `due_from`. Liveness: every run settles with nothing
// in flight and the flag clear; a restored shard's stored report ends post-restore, fenced or not (FF2); in the
// migration job, the stored report reaches the current schema (FF1). A run that reaches the seq or epoch bound is cut
// (its state counted a goal), never extended.
//
// Seeded bugs: 43 (the bucket orders reports by seq alone), 44 (the reserved instance sends and adopts), 48 (a refused
// answer clears the flag), 49 (every refusal adopted, the counter restarted), 50 (no post-restore fence), 55 (any
// applied answer clears the flag), "seq-after-send" (the counter persisted only when the answer arrives, rule 1) and
// "fence-no-adopt" (the post-restore fence's answer clears the debt without adopting its pair, rule 2a), and one per
// guard 7a′1 added that the list leaves uncovered (gotcha 11): "fence-no-raise" (a fence commits without raising the
// row's epoch, rule 2), "no-pre-fence" (the restore proceeds without its fence and without the unfenced log, rule 2 /
// EE13: the shape of a layout read that throws and falls back silently), "refence-no-retry" (a failed post-restore
// fence clears the debt, rule 2a). The unfenced log is state (UNF): a restore that applies with neither its fence
// committed nor the log is a violation. An adoption keeping the flag's older `due_from` is no bug G can find, and none:
// an applied answer above the older `due_from` is a report produced after the event that set the flag, stored, which is
// all FF1 asks; the adopted pair as `due_from` is stricter (at most one report more), as `ShardReports.adopt` keeps it.
// Nor are "reserved-adopts" and "reserved-sends" (each half of 44 alone: the reserved instance adopts a refusal but
// sends nothing, or sends but adopts nothing) violations: g-bugs.test.ts checks that G finds none. Each of the two
// guards alone keeps I16 (an adoption under a reservation is replaced by the restore, or is the bucket's own epoch when
// the prepare fails; a report sent at the old epoch after the fence is refused); 44 removes both and is caught. The
// adoption guard is still pinned exactly, by directory-reports.test.ts's "a refusal answered during a reservation".

import type { Model, Step } from "./checker.ts";

export type GJob = { kind: "restore"; bookmark: "before" | "after" } | { kind: "migration" };
export type GBug = 43 | 44 | 48 | 49 | 50 | 55 | "seq-after-send" | "fence-no-adopt" | "fence-no-raise" | "no-pre-fence" | "refence-no-retry" | "reserved-adopts" | "reserved-sends";

const MAX = 3; // epoch and seq bound (0..3)

const I = 0; // instance phase 0..7
const E = 1; // meta epoch
const Q = 2; // meta seq
const DF = 3; // the flag: 0 clear, else 1 + due_from (e * 4 + s)
const INC = 4; // the incarnation: generation (0 before the restore, 1 after) * 2 + crashes
const R = 5; // the restore was taken (scheduled or aborted)
const BK = 6; // the live instance has been in the bookmark's state
const PF = 7; // the restore's pre-restore fence committed
const POSTF = 8; // the post-restore fence committed
const FA = 9; // the post-restore fence's answer epoch (phase 6)
const SF = 10; // a stray fence request (left by a crashed instance) in flight
const RE = 11; // row epoch
const RQ = 12; // row seq
const RG = 13; // the stored report was produced after the restore
const RS = 14; // row schema
const CUR = 15; // the shard's current schema
const MF = 16; // the version change happened
const MS = 17; // max pair sent in this lineage: 0 none, else 1 + (e * 4 + s)
const GHOST = 18;
const CUT = 19;
const AFTER = 20; // a pre-restore report was applied after the restore's fence (I16 once the restore applies)
const M0 = 21; // two RPC slots
const M1 = 22;
const UNF = 23; // the pre-restore fence failed and the restore said so (EE13's log)
const LEN = 24;

const G_I16 = 1;
const G_EE7 = 2;
const G_FF1 = 4;

type State = Uint8Array;
const pairCode = (e: number, s: number) => e * 4 + s;
const above = (e: number, s: number, e2: number, s2: number) => e > e2 || (e === e2 && s > s2);

// A message: 0 none; 1..128 a request (pair, incarnation, schema); 129..160 an answer (applied or refused, pair).
const req = (e: number, s: number, inc: number, schema: number) => 1 + ((pairCode(e, s) * 4 + inc) * 2 + schema);
const ans = (applied: boolean, e: number, s: number) => 129 + (applied ? 0 : 16) + pairCode(e, s);
function readMsg(m: number): { t: "req"; e: number; s: number; inc: number; schema: number } | { t: "ans"; applied: boolean; e: number; s: number } | null {
  if (m === 0) return null;
  if (m <= 128) {
    const x = m - 1;
    const schema = x % 2;
    const inc = (x >> 1) % 4;
    const p = x >> 3;
    return { t: "req", e: p >> 2, s: p % 4, inc, schema };
  }
  const x = m - 129;
  return { t: "ans", applied: x < 16, e: (x % 16) >> 2, s: x % 4 };
}

/** `ff1Check: false` leaves the direct FF1 check out, so a seeded bug must be found by liveness alone (as §12.1 lists 48, 55). */
export function gModel(job: GJob, bugs: ReadonlySet<GBug> = new Set(), o: { ff1Check?: boolean } = {}): Model<State> {
  const ff1Check = o.ff1Check !== false;
  const bug = (b: GBug) => bugs.has(b);
  const restoreJob = job.kind === "restore";
  // The bookmark (the restored meta): seq and flag (the flag set from (0, 0) before the first applied report).
  const bookmark = job.kind === "restore" && job.bookmark === "after" ? { q: 1, df: 0 } : { q: 0, df: 1 + pairCode(0, 0) };
  const reserved = (s: State) => s[I]! >= 1 && s[I]! <= 3;
  const restored = (s: State) => s[I]! >= 4;
  const slots = (s: State) => [M0, M1].filter((k) => s[k] === 0);
  const free = (s: State) => slots(s)[0];

  /** Marks the bookmark's state reached by the live instance. */
  const touch = (n: State) => {
    if (n[I] === 0 && n[R] === 0 && n[INC]! < 2 && n[E] === 0 && n[Q] === bookmark.q && n[DF] === bookmark.df) n[BK] = 1;
  };
  /** Sets the flag from the current pair (every event that sets it, FF1). */
  const markDue = (n: State) => void (n[DF] = 1 + pairCode(n[E]!, n[Q]!));
  /** Adopts `(e, s)` (rule 3 / rule 2a): the pair, and the flag from it. */
  const adopt = (n: State, e: number, s: number) => {
    n[E] = e;
    n[Q] = s;
    n[DF] = 1 + pairCode(e, s);
  };
  const dropAnswers = (n: State) => {
    for (const k of [M0, M1]) if (n[k]! > 128) n[k] = 0;
  };
  const commitFence = (n: State): boolean => {
    if (n[RE]! + 1 > MAX) {
      n[CUT] = 1;
      return false;
    }
    // Bug fence-no-raise: committed, the row's pair unchanged.
    if (bug("fence-no-raise")) return true;
    n[RE] = n[RE]! + 1;
    n[RQ] = 0;
    return true;
  };

  let clearAllowed = false;
  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    if (s[CUT]) return out;
    const add = (label: string, actor: string, kind: "progress" | "fault", f: (n: State) => void | false) => {
      const n = Uint8Array.from(s);
      clearAllowed = false;
      if (f(n) === false) return;
      // FF1, checked on every step: the flag goes from set to clear only through an applied answer above `due_from`.
      if (ff1Check && s[DF] !== 0 && n[DF] === 0 && !clearAllowed) n[GHOST] = n[GHOST]! | G_FF1;
      touch(n);
      if (n.every((v, i) => v === s[i])) return;
      out.push({ label, actor, chans: ["*"], kind, next: n });
    };

    // ---- the shard
    // Rule 1: a report only while the flag is set, its seq persisted first; none while reserved (rule 2, bug 44 sends).
    if (s[DF] !== 0 && (!reserved(s) || bug(44) || bug("reserved-sends")) && free(s) !== undefined) {
      add("s:send a report", "s", "progress", (n) => {
        const seq = n[Q]! + 1;
        if (seq > MAX) {
          n[CUT] = 1;
          return;
        }
        // Bug seq-after-send: the counter is persisted when the answer arrives, not before the send.
        if (!bug("seq-after-send")) n[Q] = seq;
        const code = 1 + pairCode(n[E]!, seq);
        if (n[MS] !== 0 && code <= n[MS]!) n[GHOST] = n[GHOST]! | G_EE7;
        n[MS] = Math.max(n[MS]!, code);
        n[free(n)!] = req(n[E]!, seq, n[INC]!, n[CUR]!);
      });
    }
    for (const k of [M0, M1]) {
      const m = readMsg(s[k]!);
      if (!m) continue;
      if (m.t === "ans") {
        add(`s:answer ${m.applied ? "applied" : "refused"} ${m.e}.${m.s}`, "s", "progress", (n) => {
          n[k] = 0;
          if (bug("seq-after-send") && m.e === n[E] && m.s > n[Q]!) n[Q] = m.s;
          if (m.applied) {
            const from = n[DF]! - 1;
            // FF1: only an answer above due_from clears the flag (bug 55: any applied answer); reserved or not.
            if (n[DF] !== 0 && (bug(55) || above(m.e, m.s, from >> 2, from % 4))) {
              clearAllowed = n[DF] !== 0 && above(m.e, m.s, from >> 2, from % 4);
              n[DF] = 0;
            }
            return;
          }
          // A refusal: nothing while reserved (EE14; bug 44 adopts); adopted only above the shard's pair (EE7; bug 49:
          // every refusal, the counter restarted at the refusal's).
          if (reserved(n) && !bug(44) && !bug("reserved-adopts")) return;
          if (bug(49) || above(m.e, m.s, n[E]!, n[Q]!)) adopt(n, m.e, m.s);
          else if (bug(48)) n[DF] = 0;
        });
      }
    }
    if (restoreJob) {
      if (s[I] === 0 && s[R] === 0 && s[BK] === 1) add("s:restorePrepare reserves", "s", "progress", (n) => void ((n[I] = 1), (n[R] = 1)));
      // Bug no-pre-fence: the restore goes on with no fence sent and nothing logged.
      if (s[I] === 1) add("s:send the pre-restore fence", "s", "progress", (n) => void (n[I] = bug("no-pre-fence") ? 3 : 2));
      // EE13: the bucket unreachable after 3 attempts, the restore proceeds unfenced and logged.
      if (s[I] === 2) add("s:the pre-restore fence fails", "s", "fault", (n) => void ((n[I] = 3), (n[UNF] = 1)));
      // The restore applies: the next session, on the bookmark's meta (its epoch 0), maybe with a migration at boot.
      if (s[I] === 3) {
        for (const boot of [false, true]) {
          add(`s:the restore applies${boot ? " (a migration at boot)" : ""}`, "s", "progress", (n) => {
            n[I] = 4;
            // The restored meta is the bookmark's: a replaced database, not a clear (FF1 is about the shard's steps).
            clearAllowed = true;
            n[INC] = 2 + (n[INC]! % 2);
            n[E] = 0;
            n[Q] = bookmark.q;
            n[DF] = bookmark.df;
            if (boot) markDue(n);
            n[MS] = 0;
            dropAnswers(n);
          });
        }
      }
      // Rule 2a: every restored instance fences again (bug 50: none).
      if (s[I] === 4) add("s:send the post-restore fence", "s", "progress", (n) => void (n[I] = bug(50) ? 7 : 5));
      // Bug refence-no-retry: the failure clears the debt.
      if (s[I] === 5) add("s:the post-restore fence fails (retried)", "s", "fault", (n) => void (n[I] = bug("refence-no-retry") ? 7 : 4));
      if (s[I] === 6) {
        add("s:the post-restore fence's answer", "s", "progress", (n) => {
          n[I] = 7;
          // Adopted when above the shard's pair (bug fence-no-adopt: the debt cleared, nothing adopted).
          if (!bug("fence-no-adopt") && above(n[FA]!, 0, n[E]!, n[Q]!)) adopt(n, n[FA]!, 0);
          n[FA] = 0;
        });
      }
    }
    // One crash: answers in flight are lost; a reservation ends (the restore not applied); a fence in flight may still
    // commit (stray); the post-restore fence's debt is persisted, so it is sent again.
    if (s[INC]! % 2 === 0) {
      add("s:crash", "s", "fault", (n) => {
        dropAnswers(n);
        n[INC] = n[INC]! + 1;
        if (n[I] === 2 || n[I] === 5) n[SF] = 1;
        if (n[I]! >= 1 && n[I]! <= 3) {
          n[I] = 0;
          n[PF] = 0;
          n[UNF] = 0;
          n[AFTER] = 0;
        } else if (n[I]! >= 5 && n[I]! <= 6) {
          n[I] = 4;
          n[FA] = 0;
        }
      });
    }
    // The migration job's version change: the flag set again (with due_from) while a report may be in flight.
    if (job.kind === "migration" && s[MF] === 0) {
      add("s:a schema migration", "s", "fault", (n) => {
        n[MF] = 1;
        n[CUR] = 1;
        markDue(n);
      });
    }

    // ---- the bucket
    for (const k of [M0, M1]) {
      const m = readMsg(s[k]!);
      if (!m || m.t !== "req") continue;
      add(`b:report ${m.e}.${m.s} from ${m.inc} (v${m.schema + 1})`, "b", "progress", (n) => {
        n[k] = 0;
        // The rule (bug 43: seq alone).
        const ok = bug(43) ? m.s > n[RQ]! : above(m.e, m.s, n[RE]!, n[RQ]!);
        const live = m.inc === n[INC];
        if (ok) {
          const pre = m.inc < 2;
          if (restoreJob && pre && (n[PF] === 1 || n[POSTF] === 1)) n[AFTER] = 1;
          n[RE] = m.e;
          n[RQ] = m.s;
          n[RG] = pre ? 0 : 1;
          n[RS] = m.schema;
          if (live) n[k] = ans(true, m.e, m.s);
        } else if (live) n[k] = ans(false, n[RE]!, n[RQ]!);
      });
    }
    if (s[I] === 2) add("b:commit the pre-restore fence", "b", "progress", (n) => (commitFence(n) ? void ((n[I] = 3), (n[PF] = 1)) : undefined));
    if (s[I] === 5) {
      add("b:commit the post-restore fence", "b", "progress", (n) => {
        if (!commitFence(n)) return;
        n[I] = 6;
        n[POSTF] = 1;
        n[FA] = n[RE]!;
      });
    }
    if (s[SF] === 1) add("b:commit a stray fence", "b", "progress", (n) => void (commitFence(n) && (n[SF] = 0)));
    return out;
  };

  const initial = (): State[] => {
    const s = new Uint8Array(LEN);
    // A shard after its first migration: the flag set from (0, 0); its row registered without a report (EE18: (0, 0)).
    s[DF] = 1 + pairCode(0, 0);
    touch(s);
    return [s];
  };

  return {
    name: `G ${JSON.stringify(job)}${bugs.size ? ` bugs ${[...bugs].join(",")}` : ""}`,
    initial,
    steps,
    canonical: (s) => {
      if (s[M0]! < s[M1]!) return { bytes: s, rename: (l) => l };
      const c = Uint8Array.from(s);
      c[M0] = s[M1]!;
      c[M1] = s[M0]!;
      return { bytes: c, rename: (l) => l };
    },
    decode: (b) => Uint8Array.from(b),
    show: (s) => {
      const pair = (v: number) => (v === 0 ? "-" : `${(v - 1) >> 2}.${(v - 1) % 4}`);
      const msg = (v: number) => {
        const m = readMsg(v);
        if (!m) return "_";
        return m.t === "req" ? `req ${m.e}.${m.s}@${m.inc}v${m.schema + 1}` : `${m.applied ? "applied" : "refused"} ${m.e}.${m.s}`;
      };
      return `phase ${s[I]} inc ${s[INC]} meta ${s[E]}.${s[Q]} due ${pair(s[DF]!)} row ${s[RE]}.${s[RQ]}${s[RG] ? " post" : " pre"} v${s[RS]! + 1} cur v${s[CUR]! + 1} pf ${s[PF]} postf ${s[POSTF]} fa ${s[FA]} stray ${s[SF]} bk ${s[BK]} sent ${pair(s[MS]!)} rpc [${msg(s[M0]!)}, ${msg(s[M1]!)}] ghost ${s[GHOST]} after ${s[AFTER]} unf ${s[UNF]}${s[CUT] ? " CUT" : ""}`;
    },
    invariant(s) {
      const g = s[GHOST]!;
      if (g & G_EE7) return "EE7: a pair sent that is not above every pair sent before";
      if (g & G_FF1) return "FF1: dir_report_due cleared by something other than an applied answer above dir_report_due_from";
      if (s[AFTER] && restored(s)) return "I16: a report produced before the restore was applied after its fence committed";
      if (restored(s) && s[PF] === 0 && s[UNF] === 0) return "rule 2: a restore applied neither fenced nor logged unfenced";
      return null;
    },
    outside(s) {
      for (const [i, [name, size]] of VECTOR.entries()) if (s[i]! >= size) return `${name} = ${s[i]}`;
      return null;
    },
    goal: (s) => {
      if (s[CUT]) return true;
      if (s[M0] !== 0 || s[M1] !== 0 || s[DF] !== 0 || s[SF] !== 0) return false;
      if (s[I] !== 0 && s[I] !== 7) return false;
      // FF2: a restored shard's stored report ends post-restore; FF1: the stored report reaches the current schema.
      if (s[I] === 7 && s[RG] !== 1) return false;
      return job.kind !== "migration" || s[RS] === s[CUR];
    },
    vector: VECTOR,
  };
}

const VECTOR: ReadonlyArray<readonly [string, number]> = [
  ["instance", 8], ["meta epoch", MAX + 1], ["meta seq", MAX + 1], ["due flag + due_from", 17], ["incarnation", 4], ["restore taken", 2],
  ["bookmark reached", 2], ["pre-restore fence committed", 2], ["post-restore fence committed", 2], ["fence answer", MAX + 1], ["stray fence", 2],
  ["row epoch", MAX + 1], ["row seq", MAX + 1], ["row post-restore", 2], ["row schema", 2], ["current schema", 2], ["version change", 2],
  ["max sent", 17], ["ghosts", 8], ["cut", 2], ["after-fence apply", 2], ["rpc 0", 161], ["rpc 1", 161], ["unfenced log", 2],
];

/** The S jobs (§12.1): the bookmark before / after the shard's first applied report, and the migration job. */
export function gSJobs(): GJob[] {
  return [{ kind: "restore", bookmark: "before" }, { kind: "restore", bookmark: "after" }, { kind: "migration" }];
}
