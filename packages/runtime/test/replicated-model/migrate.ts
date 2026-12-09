// `ember replicas migrate` (docs/design/replicated-snapshots.md §11.3, D-73, #220 slice 3), model-checked: an
// environment on push moved to the pull layout while writes, crashes, an abort and a point-in-time restore of
// `global:main` interleave with the CLI's steps. Pure state machine over plain JSON states, explored breadth first
// with model.ts's search; not the code. Slice 1–2's facets (model.ts) check publish, pull and push themselves; this
// one keeps them small (one head object carrying its rows, no deltas, no cache) and checks what the migration adds:
// the durable pause, the marked head, the commit, the log's GC and the abort.
//
//   node --experimental-transform-types --no-warnings packages/runtime/test/replicated-model/migrate.ts [facet|bugN]
//
// Actors: the source S (`global:main`: its tables as a log of writes, the log's GC mark, one push row for the one
// target, `pub_layout` and `rep_paused`, its lineage), the Worker's deployed layout var (absent = push, `migrating`
// = step 4, `pull` = a deploy after the migration), the CLI (its steps and the abort, each one an RPC or a deploy),
// R2's head (lineage, seq, the `layout: "pull"` marker and the rows; R2 may lose it once, before or after the commit),
// and one target T (a copy from push or pull).
// A point-in-time restore of S rolls back S's storage only: the deployed var, R2, T and the CLI's record stay.
// What is checked:
//   I1 (no divergence): whatever T applies by push leaves it holding exactly S's rows at that seq.
//   I2 (convergence): from every reachable state, a fault-free schedule (the publisher, push, T's checks, and the CLI
//       finishing what it started, or its abort; after an abort, the operator's `--abort` again; after a Worker without
//       the bucket was deployed past the migration, the next `ember deploy`, which sends `pull`; after R2 lost a marked
//       head and a restore brought the pause back, that deploy and the resume its warning names) ends with S's
//       replicated writes not paused and T holding S's rows: by pull from a marked head of S's lineage once the layout
//       is committed, by push otherwise.
//   I5 (abort safety, §11.3): before `pub_layout` was ever written, T's copy stays push's: an abort or a crash before
//       step 6 leaves every target as it was.
//   I6 (verified resume, Gitar on #370): resume commits a lineage, and once committed the pause is cleared on a marked
//       head, only when a verify checked that lineage against S's rows as they are then (same seq, same rows). The boot clears it on a marked head
//       of `rep_verified` only, the lineage S recorded; a fresh pause and the abort drop that record (a verify belongs to
//       its run: writes may follow an abort). Resume acts on that record only: the CLI's lineage (its record, `vtl`)
//       asserts it and never stands in for it, so a CLI record behind S's (a crash between its steps, the operator's
//       pause by hand) is refused `not_verified` and verified again (Gitar on #370).
// Push after the commit (review A-M3): a Worker deployed without the bucket after the migration (an older CLI, a
// dashboard rollback, §11.2) runs no publisher, so push drains again from the push row if the alarm has not deleted it
// yet (`drop`); I1 then needs the log to still hold every entry above that row, which the GC's gate on push rows gives.
import { type Result, Visited64 } from "./model.ts";

export type MInv = "I1" | "I2" | "I5" | "I6";
class MViolation extends Error {
  /** The steps from the explored state to the violation: the successor that threw, or `settle`'s schedule. */
  tail: string[] = [];
  constructor(
    readonly inv: MInv,
    msg: string,
  ) {
    super(msg);
  }
}

/** [seq, key, value]; values are the write counter, so a write after a restore never repeats one before it. */
type Entry = [number, string, number];
type Rows = Array<[string, number]>;
type Tl = [number, number];
/** S's storage: what a point-in-time restore rolls back, as a whole. */
interface Store {
  seq: number;
  hist: Entry[];
  /** The log holds the entries above it (push's and the publisher's GC). */
  logMin: number;
  /** `pub_intent`: the seq of the last head this lineage was about to PUT (written before the PUT, slice 1's §5.1). */
  intent: number;
  tl: Tl;
  row: { last: number } | null;
  committed: boolean;
  paused: boolean;
  /** `rep_verified`: the lineage the last matching verify recorded; the boot and resume unpause on it only. */
  rv: Tl | null;
}
type Cli = "start" | "paused" | "deployed" | "verified" | "resuming" | "done" | "aborting" | "aborted";
export interface MSt {
  s: Store;
  booted: boolean;
  cp: Store | null;
  restores: number;
  /** Restarts of S left: bounded, since the boot here does not PUT a head (the code's does), so a restart before the
   * next publish starts one more lineage (a fresh nonce) each time. */
  restarts: number;
  writes: number;
  w: number;
  nonce: number;
  deploy: "push" | "migrating" | "pull";
  cli: Cli;
  head: { tl: Tl; seq: number; marked: boolean; rows: Rows } | null;
  t: { src: "push" | "pull"; tl: Tl | null; seq: number; rows: Rows };
  /** Ghost: `pub_layout` was written at least once (a restore does not undo that it happened). */
  ever: boolean;
  /** A deploy without the bucket after the migration happened (bounded to one). */
  pushedBack: boolean;
  /** The CLI's record: the lineage its last verify was of (resume sends it; `lineage_changed` when the head's is another). */
  vtl: Tl | null;
  /** R2 losing `head.json` left (bounded): the publisher's next CAS fails and its boot check starts a new lineage. */
  headLosses: number;
  /** Ghost: R2 lost a marked head (the boot check's evidence that the layout was committed). */
  markLost: boolean;
  /** Ghost: what each matching verify checked, `[lineage, seq, rows]` as JSON (the CLI's or the operator's): that lineage
   * in R2 held exactly S's rows at that seq. Never undone: a restore to a state a verify checked is still that state. */
  checked: string[];
  /** New `ember replicas migrate` runs left after an abort (bounded). */
  reruns: number;
  /** The operator's `POST …/migration { resume: true }` without a lineage, left (bounded). */
  manual: number;
  /** The CLI in memory (not its record): after `not_paused` it saved `deployed` and is about to pause again. A crash
   * of the CLI here loses it; the next run continues from the record (Gitar on #370). */
  repause: boolean;
  /** The operator's `POST …/migration { pause: true }` by hand during a run, left (bounded). */
  mpause: number;
}
export interface MConfig {
  name: string;
  bugs: Set<number>;
  writes: number;
  restores: number;
  restarts: number;
  /** The CLI may abort (before the commit). */
  abort: boolean;
  /** After the migration, a Worker without the bucket may be deployed once (an older CLI, a rollback; §11.2). */
  pushBack: boolean;
  /** Times R2 may lose `head.json` (a new lineage at the next boot check, also after the commit: Mira on #370). */
  headLosses: number;
  /** New runs after an abort, and the operator's resumes without a lineage (the manager's review on #370). */
  reruns: number;
  manualResumes: number;
  /** The operator's pauses by hand during a run (a fresh one drops `rep_verified` behind the CLI's record). */
  manualPauses: number;
  /** The CLI may crash between its steps where it writes the runtime after its record (bounded by the steps). */
  cliCrashes: boolean;
}

const tlEq = (a: Tl | null, b: Tl | null) => !!a && !!b && a[0] === b[0] && a[1] === b[1];
function rowsAt(hist: Entry[], seq: number): Rows {
  let a = -1;
  let b = -1;
  for (let i = 0; i < hist.length; i++) {
    const e = hist[i]!;
    if (e[0] > seq) break;
    if (e[1] === "a") a = e[2];
    else if (e[1] === "b") b = e[2];
  }
  if (a === -1 && b === -1) return [];
  if (b === -1) return [["a", a]];
  if (a === -1) return [["b", b]];
  return [["a", a], ["b", b]];
}
function rowsEq(a: Rows, b: Rows): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false;
  return true;
}
function cloneStore(s: Store): Store {
  return {
    seq: s.seq,
    hist: s.hist.map((e): Entry => [e[0], e[1], e[2]]),
    logMin: s.logMin,
    intent: s.intent,
    tl: [s.tl[0], s.tl[1]],
    row: s.row ? { last: s.row.last } : null,
    committed: s.committed,
    paused: s.paused,
    rv: s.rv ? [s.rv[0], s.rv[1]] : null,
  };
}
function cloneMSt(st: MSt): MSt {
  return {
    s: cloneStore(st.s),
    booted: st.booted,
    cp: st.cp ? cloneStore(st.cp) : null,
    restores: st.restores,
    restarts: st.restarts,
    writes: st.writes,
    w: st.w,
    nonce: st.nonce,
    deploy: st.deploy,
    cli: st.cli,
    head: st.head,
    t: st.t,
    ever: st.ever,
    pushedBack: st.pushedBack,
    vtl: st.vtl,
    headLosses: st.headLosses,
    markLost: st.markLost,
    checked: st.checked.slice(),
    reruns: st.reruns,
    manual: st.manual,
    repause: st.repause,
    mpause: st.mpause,
  };
}
function checkedKey(tl: Tl, seq: number, rows: Rows): string {
  if (rows.length === 0) return `${tl[0]},${tl[1]}:${seq}:`;
  if (rows.length === 1) return `${tl[0]},${tl[1]}:${seq}:${rows[0]![0]}=${rows[0]![1]}`;
  return `${tl[0]},${tl[1]}:${seq}:${rows[0]![0]}=${rows[0]![1]},${rows[1]![0]}=${rows[1]![1]}`;
}

function initial(cfg: MConfig): MSt {
  return {
    s: { seq: 0, hist: [], logMin: 0, intent: 0, tl: [1, 0], row: { last: 0 }, committed: false, paused: false, rv: null },
    booted: false,
    cp: null,
    restores: cfg.restores,
    restarts: cfg.restarts,
    writes: cfg.writes,
    w: 0,
    nonce: 0,
    deploy: "push",
    cli: "start",
    head: null,
    t: { src: "push", tl: null, seq: 0, rows: [] },
    ever: false,
    pushedBack: false,
    vtl: null,
    headLosses: cfg.headLosses,
    markLost: false,
    checked: [],
    reruns: cfg.reruns,
    manual: cfg.manualResumes,
    repause: false,
    mpause: cfg.manualPauses,
  };
}

// ------------------------------------------------------------------------------------------------ steps

const publisherRuns = (st: MSt) => st.deploy !== "push";
/** The pull layout is in force: a publisher runs and `pub_layout` is committed (the code's `pullLayout`). */
const pullOn = (st: MSt) => publisherRuns(st) && st.s.committed;

/** A verify that matched: recorded in S (`rep_verified`, rolled back by a restore) and in the ghost. */
function verified(st: MSt, tl: Tl): void {
  st.s.rv = [...tl];
  const k = checkedKey(tl, st.s.seq, rowsAt(st.s.hist, st.s.seq));
  if (!st.checked.includes(k)) st.checked.push(k);
}

/**
 * I6: the pause is cleared after the commit only on a marked head whose lineage a verify checked against S's rows as they
 * are now (Gitar on #370: a lineage moved since; the manager's review: a verify from an aborted run, writes since).
 */
function unpause(st: MSt, where: string): void {
  const was = st.s.paused; // a resume after the boot already cleared it writes nothing: no writes resume by it
  st.s.paused = false;
  const h = st.head;
  if (was && st.s.committed && h?.marked && !st.checked.includes(checkedKey(h.tl, st.s.seq, rowsAt(st.s.hist, st.s.seq)))) {
    throw new MViolation("I6", `${where} cleared the pause on the marked head of lineage ${JSON.stringify(h.tl)} with S at seq ${st.s.seq}: no verify checked that lineage against these rows (checked: ${st.checked.join(" ")})`);
  }
}

/** I6 at the commit: resume commits `tl` only when a verify checked it against S's rows as they are now. */
function commitChecked(st: MSt, tl: Tl, where: string): void {
  if (!st.checked.includes(checkedKey(tl, st.s.seq, rowsAt(st.s.hist, st.s.seq)))) {
    throw new MViolation("I6", `${where} committed lineage ${JSON.stringify(tl)} with S at seq ${st.s.seq}: no verify checked it against these rows (checked: ${st.checked.join(" ")})`);
  }
}

/** The publisher's boot check (replicated-publish.ts `bootCheck`, shard.ts's commit for the `pull` var). */
function boot(cfg: MConfig, st: MSt): boolean {
  if (!publisherRuns(st) || st.booted) return false;
  // `ever` with each write of `pub_layout` (both reach here only after the resume committed, which set it already).
  if (st.deploy === "pull" && !st.s.committed) st.s.committed = st.ever = true;
  // D-73: a marked head means the layout was committed; a restore to before the commit re-commits. The pause is dropped
  // only when that head is of the recorded verified lineage (Gitar on #370; bug 34: on any marked head).
  if (st.head?.marked && !cfg.bugs.has(30)) {
    const clear = st.s.paused && (cfg.bugs.has(34) || tlEq(st.head.tl, st.s.rv));
    if (!st.s.committed || clear) st.s.committed = st.ever = true;
    if (clear) unpause(st, "the boot check");
  }
  // The lineage (slice 1's boot check, reduced): no head (R2 lost it), a head of another lineage, or one past what S's
  // `pub_intent` covers (a restore rolled the intent back with the log), starts a new one.
  if (!st.head || !tlEq(st.head.tl, st.s.tl) || st.head.seq > st.s.intent) st.s.tl = [Math.max(st.head?.tl[0] ?? 0, st.s.tl[0]) + 1, ++st.nonce];
  st.booted = true;
  return true;
}

/** One publish: the head is S's state, marked iff `pub_layout` is committed. */
function publish(st: MSt): boolean {
  if (!publisherRuns(st) || !st.booted) return false;
  const h = st.head;
  if (h && tlEq(h.tl, st.s.tl) && h.seq === st.s.seq && h.marked === st.s.committed) return false;
  st.s.intent = st.s.seq; // the intent first, then the PUT
  st.head = { tl: [...st.s.tl], seq: st.s.seq, marked: st.s.committed, rows: rowsAt(st.s.hist, st.s.seq) };
  return true;
}

/**
 * The publisher's log GC: up to the head of its lineage, only once committed (D-73; bug 29: before it too) and no push
 * row is left (review A-M3; bug 32: while one is).
 */
function gc(cfg: MConfig, st: MSt): boolean {
  if (!publisherRuns(st) || !st.booted || !st.head || !tlEq(st.head.tl, st.s.tl)) return false;
  if (!st.s.committed && !cfg.bugs.has(29)) return false;
  if (st.s.committed && st.s.row && !cfg.bugs.has(32)) return false;
  if (st.s.logMin >= st.head.seq) return false;
  st.s.logMin = st.head.seq;
  return true;
}

/**
 * Push's drain (replicated.ts `drainBroadcast`): off in the pull layout, and under a publisher only after its boot
 * check; with no publisher (push, or a Worker deployed without the bucket after the commit) it runs.
 */
function drain(st: MSt): boolean {
  const s = st.s;
  if (publisherRuns(st) && (s.committed || !st.booted)) return false;
  if (!s.row) {
    st.t = { src: "push", tl: null, seq: s.seq, rows: rowsAt(s.hist, s.seq) };
    s.row = { last: s.seq };
    s.logMin = Math.max(s.logMin, s.seq);
    return true;
  }
  const prev = s.row.last;
  // The log page past the push row: what the log still holds (an entry collected under it is simply not there).
  const ents = s.hist.filter(([q]) => q > prev && q > s.logMin && q <= s.seq);
  if (!ents.length) return false;
  if (st.t.src !== "push" || st.t.seq !== prev) {
    s.row = null; // the applier answers resync: a full copy next
    return true;
  }
  const m = new Map(st.t.rows);
  for (const [, k, v] of ents) m.set(k, v);
  const seq = ents[ents.length - 1]![0];
  st.t = { src: "push", tl: null, seq, rows: [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)) };
  if (!rowsEq(st.t.rows, rowsAt(s.hist, seq))) throw new MViolation("I1", `push left T at seq ${seq} with ${JSON.stringify(st.t.rows)}, S had ${JSON.stringify(rowsAt(s.hist, seq))}`);
  s.row = { last: seq };
  s.logMin = Math.max(s.logMin, seq); // push's own GC: what its one target has read
  return true;
}

/** The pull layout's paged deletion of the push row (shard.ts `dropPushRows`, in the alarm). */
function drop(st: MSt): boolean {
  if (!pullOn(st) || !st.booted || !st.s.row) return false;
  st.s.row = null; // a push that comes back finds no target: the shard registers again and gets a full copy
  return true;
}

/** T's check (replicated-pull.ts `decide`): it acts on a marked head only (D-73; bug 28: on any head). */
function pull(cfg: MConfig, st: MSt): boolean {
  const h = st.head;
  if (!publisherRuns(st) || !h || (!h.marked && !cfg.bugs.has(28))) return false;
  const t = st.t;
  if (t.src === "pull" && tlEq(t.tl, h.tl) && t.seq >= h.seq) return false;
  st.t = { src: "pull", tl: [...h.tl], seq: h.seq, rows: h.rows };
  if (!st.ever) throw new MViolation("I5", `T switched to pull from an unmarked head (seq ${h.seq}) before the layout was ever committed`);
  return true;
}

/** The CLI's next step forward, each an RPC or a deploy (packages/cli/src/replicas-migrate.ts). */
function cliForward(cfg: MConfig, st: MSt): string | null {
  const s = st.s;
  switch (st.cli) {
    case "start":
      // A fresh pause starts the run: the verified lineage of an earlier, aborted one is dropped (bug 35: kept).
      if (!s.paused && !cfg.bugs.has(35)) s.rv = null;
      s.paused = true;
      st.cli = "paused";
      return "cli pause";
    case "paused":
      st.deploy = "migrating";
      st.booted = false;
      st.cli = "deployed";
      return "cli deploy migrating";
    case "deployed": {
      // The pause again after `not_paused`, once the step went back to `deployed` (its record first: a crash before this
      // pause verifies again from the record; bug 37's hole needs a record still at `verified` here).
      if (st.repause) {
        if (!s.paused && !cfg.bugs.has(35)) s.rv = null; // a fresh pause
        s.paused = true;
        st.repause = false;
        return "cli pause again";
      }
      // Verify: the head names S's last seq, in S's lineage, with S's rows.
      const h = st.head;
      if (!st.booted || !h || !tlEq(h.tl, s.tl) || h.seq !== s.seq || !rowsEq(h.rows, rowsAt(s.hist, s.seq))) return null;
      // Bug 33: verify refused once the layout is committed (`layout_committed`, as pause and abort): a lineage that
      // moved after the commit can never be verified again, and the pause, which only a verified resume clears, stays.
      if (cfg.bugs.has(33) && s.committed) return null;
      st.vtl = [...h.tl];
      verified(st, h.tl);
      st.cli = "verified";
      return "cli verify";
    }
    case "verified":
    case "resuming":
      if (!st.booted) return null; // the RPC's own turn boots first
      if (cfg.bugs.has(31)) {
        // Bug 31: the pause cleared with the commit, before a marked head is in R2.
        s.committed = true;
        st.ever = true;
        s.paused = false;
        st.cli = "done";
        return "cli resume (unpause at once)";
      }
      // Resume's first check (shard.ts), before the commit and after it: S's record is the verified lineage, the CLI's
      // only asserts it; none or another one: `not_verified`, verify again (bug 37: the CLI's lineage stands in for it).
      if (!cfg.bugs.has(37) && !tlEq(s.rv, st.vtl)) {
        st.cli = "deployed";
        return "cli resume: not_verified (verify again)";
      }
      if (!s.committed) {
        // A restore of S to before the pause dropped it: writes since are in no verify. Resume refuses (`not_paused`),
        // the CLI steps back to `deployed`, then pauses again and verifies again (bug 36: no check, the commit on rows
        // no verify checked).
        if (!s.paused && !cfg.bugs.has(36)) {
          st.cli = "deployed";
          st.repause = true;
          return "cli resume: not_paused (step back, then pause again)";
        }
        // Resume's first check (shard.ts): the head's lineage is not the verified one: verify again, nothing committed.
        // The code's boot PUTs a head of its lineage at once (the model's waits for the publish): S's lineage counts too.
        if (!tlEq(s.tl, st.vtl) || (st.head && !tlEq(st.head.tl, st.vtl))) {
          st.cli = "deployed";
          return "cli resume: lineage_changed (verify again)";
        }
        if (cfg.bugs.has(37)) s.rv = [...st.vtl!]; // bug 37: the CLI's lineage recorded as the verified one
        commitChecked(st, st.vtl!, "resume");
        s.committed = true;
        st.ever = true;
        st.cli = "resuming";
        return "cli resume: commit";
      }
      if (!st.head?.marked || !tlEq(st.head.tl, s.tl)) return null;
      // After the wait (review A-m3): a marked head of another lineage than the verified one: committed, the pause kept,
      // verify again (the verify is answered after the commit too), then resume with that lineage.
      if (!tlEq(st.head.tl, st.vtl)) {
        st.cli = "deployed";
        return "cli resume: committed, lineage_changed (verify again)";
      }
      if (cfg.bugs.has(37)) s.rv = [...st.vtl!];
      unpause(st, "resume");
      st.cli = "done";
      return "cli resume: marked head, unpause";
    case "aborting":
      s.paused = false;
      if (!cfg.bugs.has(35)) s.rv = null; // the run ended (bug 35: its verify kept)
      st.cli = "aborted";
      return "cli abort: unpause";
    default:
      return null;
  }
}

function successors(cfg: MConfig, st: MSt): Array<[string, MSt]> {
  const out: Array<[string, MSt]> = [];
  const tryStep = (label: string, f: (n: MSt) => boolean | string | null) => {
    const n = cloneMSt(st);
    let r: boolean | string | null;
    try {
      r = f(n);
    } catch (e) {
      if (e instanceof MViolation) e.tail = [label];
      throw e;
    }
    if (r) out.push([typeof r === "string" ? r : label, n]);
  };
  if (st.writes > 0 && !st.s.paused) {
    for (const k of ["a", "b"]) {
      tryStep(`write ${k}`, (n) => {
        n.writes--;
        n.w++;
        n.s.seq++;
        n.s.hist.push([n.s.seq, k, n.w]);
        return true;
      });
    }
  }
  tryStep("boot", (n) => boot(cfg, n));
  tryStep("publish", (n) => publish(n));
  tryStep("gc", (n) => gc(cfg, n));
  tryStep("push drain", (n) => drain(n));
  tryStep("drop push rows", (n) => drop(n));
  tryStep("T check", (n) => pull(cfg, n));
  tryStep("cli", (n) => cliForward(cfg, n));
  // The abort (before the commit only): the status read and the RPC run the boot check first (shard.ts), so a marked
  // head re-commits and the abort is refused; then the previous version deployed, then the pause cleared.
  if (cfg.abort && ["paused", "deployed", "verified", "resuming"].includes(st.cli) && !st.s.committed && (!publisherRuns(st) || st.booted)) {
    tryStep("cli abort: deploy the previous version", (n) => {
      n.repause = false; // the abort is its own run of the CLI
      n.deploy = "push";
      n.booted = false;
      n.cli = "aborting";
      return true;
    });
  }
  // A new run after an abort (the operator runs `ember replicas migrate` again): its pause, deploy and verify anew.
  if (st.reruns > 0 && st.cli === "aborted" && !st.s.paused) {
    tryStep("cli: a new run after the abort", (n) => ((n.cli = "start"), (n.vtl = null), n.reruns--, true));
  }
  // The operator's `POST …/migration { resume: true }` without a lineage, during a run, before the commit: the runtime
  // resumes on `rep_verified` (refused without one, or when the head's lineage is another); the wait and the unpause
  // then follow as for the CLI's resume.
  if (st.manual > 0 && (st.cli === "deployed" || st.cli === "verified") && st.s.paused && !st.s.committed && publisherRuns(st) && st.booted && st.s.rv && tlEq(st.s.tl, st.s.rv) && st.head && tlEq(st.head.tl, st.s.rv)) {
    tryStep("operator: POST …/migration { resume: true } (no lineage: the recorded one)", (n) => {
      commitChecked(n, n.s.rv!, "the operator's resume");
      n.s.committed = n.ever = true;
      n.vtl = [...n.s.rv!];
      n.cli = "resuming";
      n.manual--;
      return true;
    });
  }
  // The CLI dies between stepping back to `deployed` and pausing again: the next run continues from its record.
  if (cfg.cliCrashes && st.repause) tryStep("cli crash (before the pause again)", (n) => ((n.repause = false), true));
  // The operator pauses by hand during a run, before the commit (the admin RPC; a fresh pause drops `rep_verified`
  // while the CLI's record still says `verified`): the CLI's resume of its lineage must not stand on the dropped verify.
  if (st.mpause > 0 && ["paused", "deployed", "verified"].includes(st.cli) && !st.s.paused && !st.s.committed && (!publisherRuns(st) || st.booted)) {
    tryStep("operator: POST …/migration { pause: true } by hand", (n) => {
      if (!cfg.bugs.has(35)) n.s.rv = null;
      n.s.paused = true;
      n.mpause--;
      return true;
    });
  }
  // The next `ember deploy` after the migration writes the `pull` var (also after a push came back).
  if (st.cli === "done" && st.deploy !== "pull") {
    tryStep("deploy pull", (n) => {
      n.deploy = "pull";
      n.booted = false;
      return true;
    });
  }
  // A Worker without the bucket deployed after the migration (an older CLI, a dashboard rollback; §11.2): push again.
  if (cfg.pushBack && st.cli === "done" && st.deploy !== "push" && !st.pushedBack) {
    tryStep("deploy push (no bucket) after the migration", (n) => {
      n.deploy = "push";
      n.booted = false;
      n.pushedBack = true;
      return true;
    });
  }
  if (st.restores > 0 && !st.cp) tryStep("bookmark S", (n) => ((n.cp = cloneStore(n.s)), true));
  if (st.restores > 0 && st.cp) {
    tryStep("restore S to the bookmark", (n) => {
      n.s = cloneStore(n.cp!);
      n.cp = null;
      n.restores--;
      n.booted = false;
      // The restore's end (shard.ts `replicatedAfterRestore`): outside the committed layout, every push target resyncs
      // (the log went back in time). The restored storage decides, as in the code.
      if (!pullOn(n)) n.s.row = null;
      return true;
    });
  }
  // R2 loses `head.json` (an operator's delete, a bucket restore): the publisher's next CAS fails, its boot check again.
  if (st.headLosses > 0 && st.head && publisherRuns(st)) tryStep("R2 loses the head", (n) => ((n.markLost ||= !!n.head?.marked), (n.head = null), (n.booted = false), n.headLosses--, true));
  // A restart of global:main (eviction, a crash): the boot check again.
  if (publisherRuns(st) && st.booted && st.restarts > 0) tryStep("restart S", (n) => ((n.booted = false), n.restarts--, true));
  return out;
}

/**
 * I2: the fault-free schedule from `st0`; throws when it ends paused or with T off S's state. Each pass offers every
 * step once, in order (no step waits on another's having moved); passes repeat until none moves. A violation carries
 * the steps it ran (`tail`), so a trace names the step that broke the invariant.
 */
function settle(cfg: MConfig, st0: MSt): void {
  const st = cloneMSt(st0);
  const ran: string[] = [];
  const offer = (label: string, f: () => boolean | string | null) => {
    const r = f();
    if (r) ran.push(typeof r === "string" ? `(settle) cli ${r}` : `(settle) ${label}`);
    return !!r;
  };
  try {
    for (let n = 0; n < 200; n++) {
      let moved = false;
      moved = offer("boot", () => boot(cfg, st)) || moved;
      moved = offer("publish", () => publish(st)) || moved;
      moved = offer("gc", () => gc(cfg, st)) || moved;
      moved = offer("push drain", () => drain(st)) || moved;
      moved = offer("drop push rows", () => drop(st)) || moved;
      moved = offer("T check", () => pull(cfg, st)) || moved;
      moved = offer("cli", () => cliForward(cfg, st)) || moved;
      // The operator's `--abort` again after a restore brought the pause back (replicas-migrate.ts; the runtime cannot
      // tell it from step 3's pause).
      if (!moved && st.cli === "aborted" && st.s.paused) moved = offer("operator: --abort --yes again", () => ((st.s.paused = false), true));
      // A Worker without the bucket deployed after the migration runs no publisher, so no boot check clears a pause a
      // restore brought back; the next `ember deploy` sends `pull` (the layout floor) and its boot does (ember deploy
      // warns about the pause meanwhile, review A-m6).
      if (!moved && st.cli === "done" && st.deploy === "push") moved = offer("operator: ember deploy (the floor sends pull)", () => ((st.deploy = "pull"), (st.booted = false), true));
      // Two faults after the migration: R2 lost the marked head, and a restore of S into the pause (before or after the
      // commit) brought it back. The boot check's evidence is gone, so nothing clears it on its own (clearing it on the
      // boot's own new head would also clear it under a resume whose lineage moved, before a verify of that lineage:
      // Mira on #370). The operator's next `ember deploy` sends `pull` and warns about the pause (A-m6), naming the
      // resume RPC, which clears it once a marked head is in R2. Only after a marked head was lost: bug 30 stays found.
      if (!moved && st.cli === "done" && st.markLost && st.s.paused && st.deploy !== "pull") moved = offer("operator: ember deploy (warns about the pause)", () => ((st.deploy = "pull"), (st.booted = false), true));
      // After the migration, a pause the boot keeps (a restore to before the verify rolled `rep_verified` back, or R2
      // lost the marked head): `ember deploy` warns and names the verify, then the resume of the lineage it recorded.
      if (!moved && st.cli === "done" && st.s.paused && st.booted && st.s.committed && st.head?.marked && tlEq(st.head.tl, st.s.tl) && st.head.seq === st.s.seq && rowsEq(st.head.rows, rowsAt(st.s.hist, st.s.seq))) {
        moved = offer("operator: verify, then resume (the deploy's warning)", () => (verified(st, st.head!.tl), unpause(st, "the operator's resume"), true));
      }
      if (!moved) break;
    }
    settleCheck(st);
  } catch (e) {
    if (e instanceof MViolation) e.tail = ran.length ? ran : ["(settle)"];
    throw e;
  }
}

function settleCheck(st: MSt): void {
  const s = st.s;
  if (s.paused) throw new MViolation("I2", `replicated writes stay paused (cli ${st.cli}, committed ${s.committed}, head ${JSON.stringify(st.head && { ...st.head, rows: undefined })})`);
  const want = rowsAt(s.hist, s.seq);
  const t = st.t;
  // Push (never migrated, aborted, or deployed again without the bucket): T holds S's rows, by push, or by the pull copy
  // it switched to before a push came back when no write happened since (push resyncs it at the next one).
  const ok = pullOn(st) ? t.src === "pull" && tlEq(t.tl, s.tl) && t.seq === s.seq && rowsEq(t.rows, want) : (t.src === "push" || st.pushedBack) && t.seq === s.seq && rowsEq(t.rows, want);
  if (!ok) throw new MViolation("I2", `T does not converge: ${JSON.stringify(t)}, S at ${s.seq} (${pullOn(st) ? "pull" : "push"}) with ${JSON.stringify(want)}`);
}

const CLI_ID: Record<Cli, number> = { start: 1, paused: 2, deployed: 3, verified: 4, resuming: 5, done: 6, aborting: 7, aborted: 8 };
const DEPLOY_ID: Record<MSt["deploy"], number> = { push: 1, migrating: 2, pull: 3 };

let _mh1 = 0;
let _mh2 = 0;
function mmix(x: number) {
  _mh1 = Math.imul(_mh1 ^ x, 2654435761);
  _mh2 = Math.imul(_mh2 ^ x, 1597334677);
}
function mmixStr(s: string) {
  mmix(s.length);
  for (let i = 0; i < s.length; i++) mmix(s.charCodeAt(i));
}
function mmixRows(rows: Rows) {
  mmix(rows.length);
  for (let i = 0; i < rows.length; i++) {
    mmix(rows[i]![0].charCodeAt(0));
    mmix(rows[i]![1]);
  }
}
function mmixStore(s: Store) {
  mmix(s.seq);
  mmix(s.hist.length);
  for (let i = 0; i < s.hist.length; i++) {
    const e = s.hist[i]!;
    mmix(e[0]);
    mmix(e[1].charCodeAt(0));
    mmix(e[2]);
  }
  mmix(s.logMin);
  mmix(s.intent);
  mmix(s.tl[0]);
  mmix(s.tl[1]);
  mmix(s.row ? s.row.last : -1);
  mmix((s.committed ? 1 : 0) | (s.paused ? 2 : 0));
  if (s.rv) {
    mmix(1);
    mmix(s.rv[0]);
    mmix(s.rv[1]);
  } else mmix(0);
}
function hashMSt(st: MSt) {
  _mh1 = 0xdeadbeef;
  _mh2 = 0x41c6ce57;
  mmixStore(st.s);
  mmix((st.booted ? 1 : 0) | (st.ever ? 2 : 0) | (st.pushedBack ? 4 : 0) | (st.markLost ? 8 : 0) | (st.repause ? 16 : 0));
  if (st.cp) {
    mmix(1);
    mmixStore(st.cp);
  } else mmix(0);
  mmix(st.restores);
  mmix(st.restarts);
  mmix(st.writes);
  mmix(st.w);
  mmix(st.nonce);
  mmix(DEPLOY_ID[st.deploy]);
  mmix(CLI_ID[st.cli]);
  if (st.head) {
    mmix(1);
    mmix(st.head.tl[0]);
    mmix(st.head.tl[1]);
    mmix(st.head.seq);
    mmix(st.head.marked ? 1 : 0);
    mmixRows(st.head.rows);
  } else mmix(0);
  mmix(st.t.src === "pull" ? 1 : 2);
  if (st.t.tl) {
    mmix(1);
    mmix(st.t.tl[0]);
    mmix(st.t.tl[1]);
  } else mmix(0);
  mmix(st.t.seq);
  mmixRows(st.t.rows);
  if (st.vtl) {
    mmix(1);
    mmix(st.vtl[0]);
    mmix(st.vtl[1]);
  } else mmix(0);
  mmix(st.headLosses);
  mmix(st.checked.length);
  for (let i = 0; i < st.checked.length; i++) mmixStr(st.checked[i]!);
  mmix(st.reruns);
  mmix(st.manual);
  mmix(st.mpause);
  const a = _mh1;
  const b = _mh2;
  _mh1 = (Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)) >>> 0;
  _mh2 = (Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)) >>> 0;
}

export function exploreMigrate(cfg: MConfig, maxMs: number): Omit<Result, "violation"> & { violation: { inv: MInv; msg: string; trace: string[] } | null } {
  const t0 = Date.now();
  const visited = new Visited64();
  const s0 = initial(cfg);
  hashMSt(s0);
  const id0 = visited.add(_mh1, _mh2, -1, "init");
  let frontier: Array<[number, MSt]> = [[id0, s0]];
  let checks = 0;
  while (frontier.length) {
    const next: Array<[number, MSt]> = [];
    for (let i = 0; i < frontier.length; i++) {
      const [id, st] = frontier[i]!;
      if ((++checks & 1023) === 0 && Date.now() - t0 > maxMs) {
        return { states: visited.size, ms: Date.now() - t0, complete: false, violation: null };
      }
      let succ: Array<[string, MSt]>;
      try {
        settle(cfg, st);
        succ = successors(cfg, st);
      } catch (e) {
        if (!(e instanceof MViolation)) throw e;
        return { states: visited.size, ms: Date.now() - t0, complete: false, violation: { inv: e.inv, msg: e.message, trace: visited.trace(id, e.tail) } };
      }
      for (let j = 0; j < succ.length; j++) {
        const [l, n] = succ[j]!;
        hashMSt(n);
        const nid = visited.add(_mh1, _mh2, id, l);
        if (nid === -1) continue;
        next.push([nid, n]);
      }
    }
    frontier = next;
  }
  return { states: visited.size, ms: Date.now() - t0, complete: true, violation: null };
}

// ------------------------------------------------------------------------------------------------ facets and seeds

export const MIGRATE_FACETS: Record<string, Omit<MConfig, "name" | "bugs">> = {
  /**
   * The whole migration with writes around the pause, two crashes of S at any step, the abort, one restore of S, and a
   * Worker without the bucket deployed once after the migration (review A-M3).
   */
  migrate: { writes: 2, restores: 1, restarts: 2, abort: true, pushBack: true, headLosses: 0, reruns: 0, manualResumes: 0, manualPauses: 0, cliCrashes: false },
  /**
   * R2 losing the head once, before or after the commit (Mira on #370: a new lineage during resume's wait, which the CLI
   * verifies again), with a write, a crash, the abort and one restore of S; its own facet, since with every fault of
   * `migrate` the search grows thirtyfold.
   */
  "migrate-lineage": { writes: 1, restores: 1, restarts: 1, abort: true, pushBack: false, headLosses: 1, reruns: 0, manualResumes: 0, manualPauses: 0, cliCrashes: false },
  /**
   * A second run after an abort, with writes in between, and the operator's resume without a lineage (the manager's
   * review on #370): a verify belongs to its run, so the second run's resume never stands on the first run's verify.
   * Also the CLI's record behind S's (Gitar on #370): a crash of the CLI between stepping back and pausing again, and
   * the operator's pause by hand while the record says `verified`.
   */
  "migrate-rerun": { writes: 1, restores: 1, restarts: 0, abort: true, pushBack: false, headLosses: 0, reruns: 1, manualResumes: 1, manualPauses: 1, cliCrashes: true },
};
export const MIGRATE_BUGS: Array<{ n: number; facet: string; breaks: MInv[]; what: string }> = [
  { n: 28, facet: "migrate", breaks: ["I5"], what: "D-73: a target acts on an unmarked head (it leaves push before the commit; an abort would not leave it as it was)" },
  { n: 29, facet: "migrate", breaks: ["I1", "I2"], what: "D-73: the publisher collects the log before the commit (push sends past the hole, or never delivers it)" },
  { n: 30, facet: "migrate", breaks: ["I2"], what: "D-73: the boot does not re-commit on a marked head (a restore to before step 6 leaves the pause on for good)" },
  { n: 31, facet: "migrate", breaks: ["I2"], what: "D-73: resume clears the pause before a marked head is in R2 (a restore then finds no marker: paused for good)" },
  { n: 32, facet: "migrate", breaks: ["I1"], what: "review A-M3: the publisher collects the log while a push row is left (a push deployed again after the commit sends past the hole)" },
  { n: 33, facet: "migrate-lineage", breaks: ["I2"], what: "Mira on #370: verify refused once committed (a lineage that moves after the commit is never verified again: paused for good)" },
  { n: 34, facet: "migrate-lineage", breaks: ["I6"], what: "Gitar on #370: the boot unpauses on any marked head (a lineage that moved after the commit, then a restart: writes resume on a lineage nobody verified)" },
  { n: 35, facet: "migrate-rerun", breaks: ["I6"], what: "manager's review on #370: a fresh pause and the abort keep rep_verified (a resume stands on a verify of rows that changed since: an aborted run's, or one before a pause by hand)" },
  { n: 36, facet: "migrate", breaks: ["I6"], what: "model I6 on #370: resume commits without the pause held (a restore to before the pause dropped it; writes since are in no verify)" },
  { n: 37, facet: "migrate-rerun", breaks: ["I6"], what: "Gitar on #370: resume trusts the CLI's lineage without S's record (a fresh pause dropped the verify, writes before it are in none: the commit stands on the old one)" },
];
export const migrateConfigOf = (facet: string, bugs: number[] = []): MConfig => ({ name: facet, bugs: new Set(bugs), ...MIGRATE_FACETS[facet]! });

const isMain = (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1]?.endsWith("migrate.ts");
if (isMain) {
  const proc = (globalThis as unknown as { process: { argv: string[]; exitCode?: number } }).process;
  const only = proc.argv[2];
  let failed = 0;
  for (const f of Object.keys(MIGRATE_FACETS)) {
    if (only && only !== f) continue;
    const r = exploreMigrate(migrateConfigOf(f), 600_000);
    const ok = r.complete && !r.violation;
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} facet ${f}: ${r.states} states, ${r.ms} ms${r.violation ? `\n  ${r.violation.inv} ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}` : ""}`);
  }
  for (const b of MIGRATE_BUGS) {
    if (only && only !== `bug${b.n}`) continue;
    const r = exploreMigrate(migrateConfigOf(b.facet, [b.n]), 600_000);
    const ok = !!r.violation && b.breaks.includes(r.violation.inv);
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} bug ${b.n} [${b.facet}] ${b.what}: ${r.violation ? `${r.violation.inv} after ${r.violation.trace.length} steps, ${r.states} states` : "not found"}`);
    if (r.violation && only) console.log(`  ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}`);
  }
  if (failed) proc.exitCode = 1;
}
