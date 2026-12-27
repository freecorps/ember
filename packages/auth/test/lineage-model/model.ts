/**
 * #396's model (docs/design/auth-sharding.md §5.2, "The outbox lineage"): one Auth shard S delivering profile rows to
 * one app shard T, explored exhaustively (breadth first, every state once). It models the rules, not the code: the
 * workerd tests (`packages/runtime/test/auth-outbox-lineage.test.ts`) run the code on the same cases.
 *
 * **S** holds its users (live or deleted, a value, `uver`), its outbox (rows numbered by `seq`, each the user's state as
 * written, with `prev`: the `seq` of S's previous row to T, `_ember_auth_user_sev`), its `seq` counter, its last row to
 * T (`tip`) and, per user, that user's last row to T (the audit's selection), and its stored lineage: the epoch, the
 * platform's bookmark generation it was minted under (null: unreadable then) and why, or "rebuilt". Epochs are ORDERED:
 * minted as the later of the clock (which never goes back here) and the stored or refused epoch + 1. An instance checks
 * the lineage once, at its first pass (`outboxEpoch`): it keeps the stored epoch only when the generation reads and is
 * the stored one, else mints (`first`, `rebuilt`, `unreadable`, `generation`). Every mint owes an announcement: a
 * delivery without rows carrying the epoch and `tip`. A send carries the epoch; only the instance's latest send is
 * answered (an earlier one timed out: its answer is not waited for). An answer deletes the rows at or below the mark
 * unless it proves the lineage over: a refusal, or a mark at or above the send's first row that is not one of its rows
 * (the self-check); then S mints past it and sends again.
 *
 * **T** holds, for S, its mark, the epoch it belongs to, the switch count `gen` and the key of the row at the mark; its
 * inbox; per user the applied `uver`, whether a delete, the source it came from (null: applied before #396 recorded
 * sources) and the `gen` it was applied under; the app's copy. Recording a delivery: without an epoch while one is held,
 * or with an older one, refused; a newer one switches (the mark restarts, the rows waiting from S become one marker per
 * user, those users' `uver` reset; then the sweep, a user per step, does the same for every user applied from S under
 * an older `gen`, then for every user applied with no source whose home is S), except a `first` epoch where none was
 * held (adopted, the mark kept); a row at the mark that is not the row recorded there (another key, or no key to tell: a
 * mark from before #396), a row above it whose `prev` is below it, or an announcement whose `tip` is, is refused
 * (`rewound`). The sweep is paged by user (one per step here, after a cursor), as `inboxSweep` is. A marker is reconciled through its home (read at one step, applied at a later one, only to the marker it
 * was read for). The apply takes a user's newest row (`uver`, then `pseq`) above the applied one.
 *
 * Faults, each in its own jobs: a bookmark of S and a restore to it (the platform's generation moves, or misses it
 * (`stuck`), or Ember's own restore mints in its finish step (`c7`)); the rebuild of the empty outbox; S starting before
 * #396 (sends without an epoch, rows without `prev`) and its upgrade (a rolling deploy: its old instance's deliveries
 * still in flight); T holding users applied before sources were recorded (its mark for S with no epoch and no key), one of them (X) homed on another Auth shard O
 * whose state never changes here; the generation moving without a restore; the bookmark unreadable for one instance; a
 * bookmark of T and a restore to it, then the audit (D-90) of the restored mark and its epoch: S re-sends every user
 * past the mark, or every user it sent to T when that epoch is not S's own (or the mark has none). Messages are never
 * lost, only delayed: every announcement is delivered eventually (S retries a failed one until T answers).
 *
 * Invariants:
 * - **I-drop**, at each deletion on S: a row an answer deletes was recorded by T (as itself);
 * - **I-mono**, after every step but T's restore: T's epoch for S never goes back, nor its mark within one epoch and
 *   switch count;
 * - **I-final**, from every state: completed deterministically after a later write of a probe user W (every message
 *   delivered, every answer heard, every row sent, every marker reconciled, every user applied, the sweep and the audit
 *   done), T converges and its copy of every user is its home's;
 * - **I-quiescent**, from every state: the same with no write (S's instance runs a pass, as its alarm, or the finish step
 *   of a restore, would).
 */

export type Seed = {
  /** #396 seed 1: the mark ignores the epoch (today's rule: one mark per source, no epoch sent). */
  noEpochInMark?: boolean;
  /** #396 seed 2: a new epoch restarts the mark, but nothing is reconciled (`uver` order trusted across epochs). */
  noReconcile?: boolean;
  /** Markers, but the applied `uver` is not reset: an answer at or below it is dropped. */
  noUverReset?: boolean;
  /** An answer applied to the user's marker waiting now, not only to the marker it was read for. */
  noCas?: boolean;
  /** The review's B1: any epoch other than the held one switches (an older one too). */
  anyEpoch?: boolean;
  /** No chain: T checks no `prev` or `tip`, S no key (a restore the generation misses goes unseen). */
  noChain?: boolean;
  /** The sweep passes over users applied before sources were recorded. */
  noNullSweep?: boolean;
  /** The audit starts at the bookmark's mark, whatever lineage that mark belongs to. */
  noAuditEpoch?: boolean;
  /** No announcement: T learns a new epoch only with S's next row. */
  noAnnounce?: boolean;
  /** 0710a0f1's rule (the #396 re-check): a mark with no key (recorded before #396) vouches for any row at it. */
  nullKeyTrusted?: boolean;
  /** 0710a0f1's audit (the #396 re-check): a mark with no epoch is audited from it while S's lineage is `first`. */
  auditTrustsFirst?: boolean;
  /** T's restore keeps a mark with no epoch as it was: the next `first` epoch is adopted (the #396 re-check's find). */
  noUnknownLineage?: boolean;
};

export interface ModelOptions {
  /** S's writes, in order: `<user><op>`, op `+` create, `~` update, `-` delete. */
  script: string[];
  /** A bookmark of S and a restore to it, each once, anywhere: the generation moves, or not, or the finish mints. */
  restore?: "moves" | "stuck" | "c7";
  /** One rebuild of the empty outbox, anywhere. */
  rebuild?: boolean;
  /** S starts before #396 (no epoch, no `prev`), and is upgraded once, anywhere (a restore only after it). */
  legacy?: boolean;
  /**
   * S from before #396 (as `legacy`) whose U and O's X are applied on T with no source; the script goes on from there,
   * and S's bookmark is from before U's create (a restore to it erases U, which T holds with no source).
   */
  preSources?: boolean;
  /** The generation moves once without a restore (seen by the next instance). */
  genMove?: boolean;
  /** The bookmark unreadable for one instance, readable again for a later one. */
  unreadable?: boolean;
  /** A bookmark of T and a restore to it, each once, anywhere; then T's audit. */
  appRestore?: boolean;
  /** Sends at most (bounds the state space). */
  sends: number;
  /** Deliveries of one instance in flight at most (default 2: a timed-out send and the next). */
  inflight?: number;
  /** Rows per delivery. */
  batch: number;
  /** Check I-final (default true). */
  final?: boolean;
  /** Check I-quiescent (default true). */
  quiescent?: boolean;
  /** Check I-mono (default true). */
  mono?: boolean;
}

export type Why = "first" | "rebuilt" | "generation" | "unreadable" | "self-check" | "refused";
type Row = { id: number; seq: number; user: string; del: boolean; val: number; uver: number; prev: number | null };
type User = { live: boolean; val: number; uver: number };
type Meta = { epoch: number; gen: number | null; why: Why } | { rebuilt: true; after: number | null };
/** `announce`: the epoch owed an announcement, and whether to every app shard (Ember's own restore) or those `sev` names. */
type Source = { users: Record<string, User>; outbox: Row[]; seq: number; tip: number; sev: Record<string, number>; meta: Meta | null; announce: { epoch: number; all: boolean } | null };
type Lin = { epoch: number; why: Why };
type Msg = { inst: number; lin: Lin | null; tip: number | null; rows: Row[]; announce: boolean; old: boolean };
type Answer = { mark: number; key: number | null } | { refused: "stale" | "rewound"; epoch: number | null } | { legacy: number } | { threw: true };
type Ack = { inst: number; epoch: number | null; rows: Row[]; answer: Answer; announce: boolean; old: boolean };
type Src = "S" | "O" | null;
type InboxRow = { pseq: number; user: string; uver: number; del: boolean; val: number; marker: number | null; mgen: number };
type Synced = { uver: number; del: boolean; src: Src; lgen: number };
type Read = { live: true; val: number; uver: number } | { live: false; uver: number | null };
type Hw = { epoch: number | null; mark: number; key: number | null; gen: number };
/** The sweep in progress: the switch it is for, its phase, and the last user it passed (`inboxSweep`'s cursor). */
type Sweep = { gen: number; nulls: boolean; after: string };
type AppState = { hw: Hw | null; inbox: InboxRow[]; sync: Record<string, Synced>; app: Record<string, number>; sweep: Sweep | null };

export interface State {
  s: Source;
  inst: number;
  /** The platform's bookmark generation, and whether it reads now. */
  gen: number;
  genNull: boolean;
  /** The instance's checked lineage (null: not checked yet, or S is from before #396). */
  lin: Lin | null;
  upgraded: boolean;
  clock: number;
  nextRow: number;
  nextMarker: number;
  script: number;
  sends: number;
  bookmark: Source | null;
  /** The faults that happened (each once). */
  done: string[];
  msgs: Msg[];
  acks: Ack[];
  t: AppState;
  tBookmark: AppState | null;
  audit: { mark: number; epoch: number | null } | null;
  reads: Array<{ user: string; marker: number; answer: Read }>;
  /** Ids of every row T recorded as itself: I-drop's witness (never rewound). */
  recorded: number[];
}

// State is a tree of plain records, dense arrays and JSON scalars. Copy each occurrence
// independently, as a JSON round trip would, without serializing every transition.
function clone<T>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(clone) as T;
  const copy = { ...v };
  for (const key in copy) copy[key] = clone(copy[key]);
  return copy;
}
/** T's held epoch for a mark its own restore brought back without one (`UNKNOWN_LINEAGE`): below every epoch and the clock. */
const UNKNOWN = -1;
/** A marker's `uver` until its answer: above every real one and exactly representable in a JSON key. */
const PENDING = Number.MAX_SAFE_INTEGER;
/** O's users: homed on another Auth shard, applied on T before sources were recorded, never changed here. */
const OTHER: Record<string, User> = { X: { live: true, val: 1, uver: 1 } };
const homeOf = (user: string): "S" | "O" => (user in OTHER ? "O" : "S");

export function initial(o: ModelOptions): State {
  const st: State = {
    s: { users: {}, outbox: [], seq: 0, tip: 0, sev: {}, meta: null, announce: null },
    inst: 0,
    gen: 0,
    genNull: false,
    lin: null,
    upgraded: !o.legacy && !o.preSources,
    clock: 0,
    nextRow: 1,
    nextMarker: 1,
    script: 0,
    sends: 0,
    bookmark: null,
    done: [],
    msgs: [],
    acks: [],
    t: { hw: null, inbox: [], sync: {}, app: {}, sweep: null },
    tBookmark: null,
    audit: null,
    reads: [],
    recorded: [],
  };
  if (o.preSources) {
    // Before #396: U created on S, delivered without an epoch (row 1), applied with no source; X the same from O.
    if (o.restore) {
      st.bookmark = clone(st.s);
      st.done.push("bookmark");
    }
    write(st, "U+");
    st.s.outbox = [];
    st.recorded = [1];
    // A mark from before #396: the upgrade added the key column empty (and the epoch's).
    st.t.hw = { epoch: null, mark: 1, key: null, gen: 0 };
    st.t.sync = { U: { uver: 1, del: false, src: null, lgen: 0 }, X: { uver: 1, del: false, src: null, lgen: 0 } };
    st.t.app = { U: 1, X: 1 };
  }
  return st;
}

/** A write on S and its outbox row, in one transaction (the hook's consistent read). */
function write(st: State, op: string): void {
  const user = op.slice(0, -1);
  const kind = op.at(-1)!;
  const prev = st.s.users[user];
  // As on S: a create only of an id never seen (ids are random), an update or delete only of a live user; another
  // write fails there (no row, no change), as one the restore made impossible does.
  if (kind === "+" ? prev !== undefined : !prev?.live) return;
  const uver = (prev?.uver ?? 0) + 1;
  const u: User = kind === "-" ? { live: false, val: prev?.val ?? 0, uver } : { live: true, val: kind === "+" ? 1 : (prev?.val ?? 0) + 1, uver };
  st.s.users[user] = u;
  queue(st, user, u);
}

/** An outbox row of `user`'s state, its `prev` S's last row to T (none before #396). */
function queue(st: State, user: string, u: User): void {
  const seq = ++st.s.seq;
  st.s.outbox.push({ id: st.nextRow++, seq, user, del: !u.live, val: u.val, uver: u.uver, prev: st.upgraded ? st.s.tip : null });
  st.s.tip = Math.max(st.s.tip, seq);
  st.s.sev[user] = seq;
}

/** The home's current state of a user, as `userForSync` answers it (a delete keeps its `uver` while the tombstone lasts). */
function read(st: State, user: string): Read {
  const u = homeOf(user) === "O" ? OTHER[user] : st.s.users[user];
  if (!u) return { live: false, uver: null };
  return u.live ? { live: true, val: u.val, uver: u.uver } : { live: false, uver: u.uver };
}

export type Counts = Record<string, number>;
const count = (c: Counts, k: string) => void (c[k] = (c[k] ?? 0) + 1);

/** A new epoch, past the stored one and `floor` (the clock never goes back here: past every epoch minted before). */
function mint(st: State, why: Why, gen: number | null, c: Counts, floor = 0): Lin {
  const m = st.s.meta;
  const before = m ? ("epoch" in m ? m.epoch : (m.after ?? 0)) : 0;
  st.clock = Math.max(st.clock + 1, before + 1, floor + 1);
  st.s.meta = { epoch: st.clock, gen, why };
  st.s.announce = { epoch: st.clock, all: false };
  st.lin = { epoch: st.clock, why };
  count(c, `mint:${why}`);
  return st.lin;
}

/** `outboxEpoch`: the instance's lineage, checked once (null: S from before #396, or seed 1). */
function lineage(st: State, seed: Seed, c: Counts): Lin | null {
  if (!st.upgraded || seed.noEpochInMark) return null;
  if (st.lin) return st.lin;
  const g = st.genNull ? null : st.gen;
  const m = st.s.meta;
  if (m && "epoch" in m && g !== null && m.gen === g) return (st.lin = { epoch: m.epoch, why: m.why });
  return mint(st, !m ? "first" : "rebuilt" in m ? "rebuilt" : g === null || m.gen === null ? "unreadable" : "generation", g, c);
}

function send(st: State, o: ModelOptions, seed: Seed, c: Counts): void {
  const lin = lineage(st, seed, c);
  // Only the instance's latest send is answered: an earlier one timed out (its answer is not waited for).
  for (const m of st.msgs) if (m.inst === st.inst && !m.announce) m.old = true;
  st.acks = st.acks.filter((a) => a.announce);
  st.msgs.push({ inst: st.inst, lin, tip: null, rows: clone(st.s.outbox.slice(0, o.batch)), announce: false, old: false });
  st.sends++;
}

/** One pass of S without rows to send: the lineage checked (a mint, maybe), and an owed announcement sent. */
function pass(st: State, seed: Seed, c: Counts): void {
  const lin = lineage(st, seed, c);
  if (st.s.announce === null || !lin) return;
  if (st.s.announce.epoch === lin.epoch && (st.s.tip > 0 || st.s.announce.all) && !seed.noAnnounce) st.msgs.push({ inst: st.inst, lin, tip: st.s.tip, rows: [], announce: true, old: false });
  st.s.announce = null;
}

type Violation = string;

/** A user's marker (reconciled through its home), its applied `uver` reset. */
function marker(st: State, user: string, gen: number, seed: Seed): void {
  const t = st.t;
  if (t.sync[user] && !seed.noUverReset) t.sync[user]!.uver = 0;
  t.inbox.push({ pseq: -st.nextMarker, user, uver: PENDING, del: false, val: 0, marker: st.nextMarker++, mgen: gen });
}

/** T switches to a newer epoch of S: the mark restarts, the waiting rows become markers, the sweep starts. */
function switchEpoch(st: State, epoch: number, seed: Seed): void {
  const t = st.t;
  const gen = (t.hw?.gen ?? 0) + 1;
  t.hw = { epoch, mark: 0, key: null, gen };
  if (seed.noReconcile) return;
  const users = [...new Set(t.inbox.map((x) => x.user))].sort();
  t.inbox = [];
  for (const u of users) marker(st, u, gen, seed);
  t.sweep = { gen, nulls: false, after: "" };
}

/** T records a delivery (`inboxRecord`) and answers. */
function record(st: State, m: Msg, seed: Seed, c: Counts): Answer {
  const t = st.t;
  const unknown = t.hw?.epoch === UNKNOWN;
  const held = unknown ? null : (t.hw?.epoch ?? null);
  if (!m.lin) {
    if (held !== null) return (count(c, "refused:none"), { threw: true });
  } else if (held !== null && m.lin.epoch < held && !seed.anyEpoch) {
    return (count(c, "refused:stale"), { refused: "stale", epoch: held });
  } else if (m.lin.epoch !== held && t.hw && !(held === null && !unknown && m.lin.why === "first")) {
    switchEpoch(st, m.lin.epoch, seed);
    count(c, "switches");
  }
  const mark = t.hw?.mark ?? 0;
  if (m.lin && !seed.noChain) {
    // The chain, checked before anything is written (after a switch the mark is 0: never refused).
    let at = mark;
    for (const r of m.rows) {
      // A row at the mark that is not the one recorded there, or with no key there to tell (a mark from before #396).
      if (r.seq === mark && mark > 0 && (t.hw?.key == null ? !seed.nullKeyTrusted : r.id !== t.hw.key)) return (count(c, t.hw?.key == null ? "refused:nullKey" : "refused:key"), { refused: "rewound", epoch: held });
      if (r.seq <= at) continue;
      if (r.prev !== null && r.prev < at) return (count(c, "refused:rewound"), { refused: "rewound", epoch: held });
      at = r.seq;
    }
    if (m.tip !== null && m.tip < mark) return (count(c, "refused:tip"), { refused: "rewound", epoch: held });
  }
  t.hw ??= { epoch: null, mark: 0, key: null, gen: 0 };
  if (m.lin) t.hw.epoch = m.lin.epoch;
  for (const r of m.rows) {
    if (r.seq <= t.hw.mark) {
      count(c, "duplicates");
      continue;
    }
    t.hw.mark = r.seq;
    t.hw.key = r.id;
    if (!st.recorded.includes(r.id)) st.recorded = [...st.recorded, r.id].sort((a, b) => a - b);
    t.inbox.push({ pseq: r.seq, user: r.user, uver: r.uver, del: r.del, val: r.val, marker: null, mgen: t.hw.gen });
  }
  return m.lin ? { mark: t.hw.mark, key: t.hw.key } : { legacy: t.hw.mark };
}

/** S hears an answer: deletes what it acknowledges (I-drop), or mints past a lineage the answer proves over. */
function heard(st: State, a: Ack, seed: Seed, c: Counts, out: Violation[]): void {
  if (a.inst !== st.inst || a.old || a.epoch !== (st.lin?.epoch ?? null)) return;
  const ans = a.answer;
  const end = (why: "self-check" | "refused", floor = 0) => {
    count(c, `end:${why}`);
    mint(st, why, st.genNull ? null : st.gen, c, floor);
  };
  if ("threw" in ans) return;
  if ("refused" in ans) return ans.refused === "rewound" ? end("self-check") : end("refused", ans.epoch ?? 0);
  if (a.announce) return;
  let ack: number;
  if ("legacy" in ans) ack = ans.legacy;
  else {
    const first = a.rows[0]?.seq ?? Infinity;
    const at = a.rows.find((r) => r.seq === ans.mark);
    if (!seed.noChain && ans.mark >= first && (!at || (ans.key !== null && at.id !== ans.key))) return end("self-check");
    ack = ans.mark;
  }
  for (const r of st.s.outbox) if (r.seq <= ack && !st.recorded.includes(r.id)) out.push(`I-drop: row ${r.id} (${r.user}, seq ${r.seq}, uver ${r.uver}) deleted at ${ack}, never recorded`);
  st.s.outbox = st.s.outbox.filter((r) => r.seq > ack);
}

/** A user's newest row above the applied `uver` (`inboxPick`), and whether rows at or below it are left to drop. */
function newest(t: AppState, user: string): { row: InboxRow | null; stale: boolean } {
  const applied = t.sync[user]?.uver ?? -1;
  let row: InboxRow | null = null;
  let stale = false;
  for (const x of t.inbox) {
    if (x.user !== user) continue;
    if (x.uver <= applied) stale = true;
    else if (!row || x.uver > row.uver || (x.uver === row.uver && x.pseq > row.pseq)) row = x;
  }
  return { row, stale };
}
/** `inboxPick`: the rows at or below the applied `uver` dropped, then the newest. */
function pick(t: AppState, user: string): InboxRow | null {
  const applied = t.sync[user]?.uver ?? -1;
  t.inbox = t.inbox.filter((x) => x.user !== user || x.uver > applied);
  return newest(t, user).row;
}

function apply(t: AppState, row: InboxRow): void {
  if (row.del) delete t.app[row.user];
  else t.app[row.user] = row.val;
  const prev = t.sync[row.user];
  // A row sets its source; a marker keeps the one the sweep set (S for one the switch made).
  t.sync[row.user] = { uver: row.uver, del: row.del, src: row.marker === null ? "S" : (prev?.src ?? "S"), lgen: row.mgen };
  t.inbox = t.inbox.filter((x) => x.user !== row.user || x.uver > row.uver);
}

/** The home's answer replaces the marker it was read for (`inboxReconciled`), only if that marker is still there. */
function reconciled(t: AppState, rd: { user: string; marker: number; answer: Read }, seed: Seed): void {
  const x = t.inbox.find((y) => (seed.noCas ? y.user === rd.user && y.marker !== null : y.marker === rd.marker) && y.uver === PENDING);
  if (!x) return;
  const own = 1 + Math.max(t.sync[rd.user]?.uver ?? 0, ...t.inbox.filter((y) => y.user === rd.user && y.uver !== PENDING).map((y) => y.uver));
  const a = rd.answer;
  x.uver = a.uver ?? own;
  x.del = !a.live;
  x.val = a.live ? a.val : 0;
}

/**
 * One page of the sweep (`inboxSweep`), one user per page here (its cursor, `after`, ordered by user): every user applied
 * from S under an older `gen`, then those with no source (each given its home; one homed on S reconciled).
 */
function sweepOne(st: State, seed: Seed): void {
  const t = st.t;
  const sw = t.sweep!;
  const has = (u: string) => t.inbox.some((x) => x.user === u && x.marker !== null && x.mgen === sw.gen);
  const u = sw.nulls && seed.noNullSweep ? undefined : Object.keys(t.sync).sort().find((k) => k > sw.after && t.sync[k]!.src === (sw.nulls ? null : "S"));
  if (u === undefined) {
    t.sweep = sw.nulls ? null : { ...sw, nulls: true, after: "" };
    return;
  }
  sw.after = u;
  if (sw.nulls) t.sync[u]!.src = homeOf(u);
  // O never switches here: its user is only given its source.
  if (t.sync[u]!.src === "S" && t.sync[u]!.lgen < sw.gen && !has(u)) marker(st, u, sw.gen, seed);
}

/** S answers T's audit (`appSyncAudit`): every user past the mark, or every user sent to T when the epoch is not S's. */
function audited(st: State, seed: Seed, c: Counts): void {
  const a = st.audit!;
  st.audit = null;
  const cur = lineage(st, seed, c);
  // A mark with no epoch (recorded before #396) cannot tell which numbering it counts in: from 0 (#396 re-check).
  const all = !seed.noAuditEpoch && cur !== null && a.epoch !== cur.epoch && !(seed.auditTrustsFirst && a.epoch === null && cur.why === "first");
  count(c, all ? "audit:all" : "audit:mark");
  const from = all ? 0 : a.mark;
  for (const user of Object.keys(st.s.sev).sort()) if (st.s.sev[user]! > from) queue(st, user, st.s.users[user]!);
}

export type Step = { name: string; fault?: boolean; run: (st: State, out: Violation[], c: Counts) => void };

const USERS = (t: AppState) => [...new Set(t.inbox.map((x) => x.user))].sort();
const newInstance = (x: State) => {
  x.inst++;
  x.lin = null;
  x.acks = [];
};

export function enabled(st: State, o: ModelOptions, seed: Seed): Step[] {
  const steps: Step[] = [];
  const fault = (name: string, when: boolean, run: (x: State, c: Counts) => void) => {
    if (when && !st.done.includes(name))
      steps.push({
        name,
        fault: true,
        run: (x, _out, c) => {
          x.done.push(name);
          count(c, name);
          run(x, c);
        },
      });
  };
  if (st.script < o.script.length) steps.push({ name: `w ${o.script[st.script]}`, run: (x) => write(x, o.script[x.script++]!) });
  fault("bookmark", !!o.restore, (x) => void (x.bookmark = clone(x.s)));
  fault("restore", !!o.restore && !!st.bookmark && st.upgraded, (x, c) => {
    x.s = clone(x.bookmark!);
    newInstance(x);
    if (o.restore === "moves") x.gen++;
    // Ember's own restore (#217 c7) mints in its finish step, before the object sends, and announces the epoch to every
    // app shard (the directory's), not only those its restored `sev` names.
    if (o.restore === "c7") {
      mint(x, "generation", x.genNull ? null : x.gen, c);
      x.s.announce!.all = true;
    }
  });
  fault("rebuild", !!o.rebuild && !st.s.outbox.length && st.upgraded, (x) => {
    const m = x.s.meta;
    x.s.seq = 0;
    x.s.meta = { rebuilt: true, after: m ? ("epoch" in m ? m.epoch : m.after) : null };
    newInstance(x);
  });
  fault("upgrade", !st.upgraded, (x) => {
    x.upgraded = true;
    newInstance(x);
  });
  fault("generation moves", !!o.genMove, (x) => {
    x.gen++;
    newInstance(x);
  });
  fault("unreadable", !!o.unreadable, (x) => {
    x.genNull = true;
    newInstance(x);
  });
  fault("readable", !!o.unreadable && st.done.includes("unreadable"), (x) => {
    x.genNull = false;
    newInstance(x);
  });
  fault("T bookmark", !!o.appRestore, (x) => void (x.tBookmark = clone(x.t)));
  fault("T restore", !!o.appRestore && !!st.tBookmark, (x) => {
    x.t = clone(x.tBookmark!);
    x.reads = [];
    x.audit = { mark: x.t.hw?.mark ?? 0, epoch: x.t.hw?.epoch ?? null };
    // A mark restored with no epoch: its lineage is no longer known here (its source may have been restored since).
    if (x.t.hw && x.t.hw.epoch === null && !seed.noUnknownLineage) x.t.hw.epoch = UNKNOWN;
  });
  const mine = st.msgs.filter((m) => m.inst === st.inst).length;
  const cap = o.inflight ?? 2;
  if (st.s.outbox.length && st.sends < o.sends && mine < cap) steps.push({ name: "send", run: (x, _o, c) => send(x, o, seed, c) });
  if (st.upgraded && !seed.noEpochInMark && (st.lin === null || st.s.announce !== null) && mine < cap) steps.push({ name: "pass", run: (x, _o, c) => pass(x, seed, c) });
  st.msgs.forEach((m, i) =>
    steps.push({
      name: `deliver ${m.inst}/${m.lin?.epoch ?? "-"}/${m.announce ? `announce@${m.tip}` : `[${m.rows.map((r) => r.seq).join(",")}]`}`,
      run: (x, _out, c) => {
        const msg = x.msgs.splice(i, 1)[0]!;
        if (msg.inst !== x.inst) count(c, "staleDeliveries");
        const answer = record(x, msg, seed, c);
        // An answer no one waits for (a gone instance's, or a send that timed out) is not kept.
        if (msg.inst === x.inst && !msg.old) x.acks.push({ inst: msg.inst, epoch: msg.lin?.epoch ?? null, rows: msg.rows, answer, announce: msg.announce, old: msg.old });
      },
    }),
  );
  st.acks.forEach((a, i) =>
    steps.push({
      name: `ack ${a.inst}/${JSON.stringify(a.answer)}`,
      run: (x, out, c) => {
        x.acks.splice(i, 1);
        heard(x, a, seed, c, out);
      },
    }),
  );
  // A page of the sweep: one user (`SWEEP_PAGE` is 500, one transaction; one here interleaves it with everything else).
  if (st.t.sweep) steps.push({ name: "sweep", run: (x, _o, c) => (count(c, "sweeps"), sweepOne(x, seed)) });
  if (st.audit) steps.push({ name: "audit", run: (x, _o, c) => audited(x, seed, c) });
  for (const user of USERS(st.t)) {
    const { row, stale } = newest(st.t, user);
    if (!row) {
      if (!stale) continue;
      // Only rows at or below the applied `uver`: the pick drops them (the inbox turn's first statement).
      steps.push({ name: `drop ${user}`, run: (x) => void pick(x.t, user) });
      continue;
    }
    if (row.uver === PENDING) {
      if (!st.reads.some((r) => r.marker === row.marker)) steps.push({ name: `read ${user}`, run: (x) => void x.reads.push({ user, marker: row.marker!, answer: read(x, user) }) });
    } else steps.push({ name: `apply ${user}`, run: (x) => apply(x.t, pick(x.t, user)!) });
  }
  st.reads.forEach((rd, i) =>
    steps.push({
      name: `reconciled ${rd.user}`,
      run: (x) => {
        x.reads.splice(i, 1);
        reconciled(x.t, rd, seed);
      },
    }),
  );
  return steps;
}

const ORDER = ["deliver", "ack", "pass", "sweep", "audit", "reconciled", "read", "apply", "drop", "send"];

/** Completed deterministically, with a probe write of W first (I-final) or none (I-quiescent): T holds the homes' state. */
export function finish(st0: State, o: ModelOptions, seed: Seed, probe: boolean): Violation[] {
  const st = clone(st0);
  const out: Violation[] = [];
  const c: Counts = {};
  const name = probe ? "I-final" : "I-quiescent";
  if (probe) write(st, "W+");
  const done: ModelOptions = { ...o, script: [], sends: Infinity };
  for (let round = 0; round < 200; round++) {
    const steps = enabled(st, done, seed).filter((s) => !s.fault);
    if (!steps.length) break;
    let next: Step | undefined;
    for (const prefix of ORDER) {
      next = steps.find((s) => s.name.startsWith(prefix));
      if (next) break;
    }
    (next ?? steps[0]!).run(st, out, c);
    if (out.length) return out.map((v) => `${v} (${name}'s completion)`);
  }
  if (st.s.outbox.length || st.msgs.length || st.t.inbox.length || st.reads.length || st.t.sweep || st.audit) return [`${name}: no convergence within 200 steps (outbox ${st.s.outbox.length}, in flight ${st.msgs.length}, inbox ${st.t.inbox.length})`];
  const want: Record<string, number> = {};
  for (const [u, v] of Object.entries(st.s.users)) if (v.live) want[u] = v.val;
  if (o.preSources) for (const [u, v] of Object.entries(OTHER)) if (v.live) want[u] = v.val;
  const got = JSON.stringify(Object.fromEntries(Object.entries(st.t.app).sort()));
  const exp = JSON.stringify(Object.fromEntries(Object.entries(want).sort()));
  // The residual (auth-sharding.md §5.2): a restore to a point before S's first row to T, outside Ember, leaves S nothing
  // that names T; T learns the epoch with S's next row to it (I-final), not before.
  if (got !== exp && !(probe === false && st.s.tip === 0)) return [`${name}: T holds ${got}, the homes have ${exp}`];
  return [];
}

/** I-mono: T's epoch for S never goes back, nor its mark within one epoch and switch count. */
function mono(before: Hw | null, after: Hw | null): Violation | null {
  if (!before) return null;
  if (before.epoch !== null && (after?.epoch == null || after.epoch < before.epoch)) return `I-mono: T's epoch went back from ${before.epoch} to ${after?.epoch ?? "none"}`;
  if (after && after.epoch === before.epoch && after.gen === before.gen && after.mark < before.mark) return `I-mono: T's mark went back from ${before.mark} to ${after.mark} in epoch ${before.epoch}`;
  return null;
}

/**
 * A state's key, up to what no rule can tell apart: epochs only compare (and a mint takes the clock + 1, past all), and
 * markers are only told apart by identity (one per user at most; any marker's `pseq` is below every row's). Both are
 * renamed to their rank among the values present, so two states that differ only in those numbers are one.
 */
function keyOf(st0: State): string {
  const st = clone(st0);
  const epochs = new Set<number>([st.clock]);
  const markers = new Set<number>([st.nextMarker]);
  const metas = [st.s, ...(st.bookmark ? [st.bookmark] : [])];
  const hws = [st.t.hw, st.tBookmark?.hw ?? null];
  const inboxes = [st.t.inbox, ...(st.tBookmark ? [st.tBookmark.inbox] : [])];
  const visit = (f: (v: number | null) => number | null) => {
    for (const s of metas) {
      if (s.meta) s.meta = "epoch" in s.meta ? { ...s.meta, epoch: f(s.meta.epoch)! } : { ...s.meta, after: f(s.meta.after) };
      if (s.announce) s.announce.epoch = f(s.announce.epoch)!;
    }
    if (st.lin) st.lin.epoch = f(st.lin.epoch)!;
    for (const m of st.msgs) if (m.lin) m.lin.epoch = f(m.lin.epoch)!;
    for (const a of st.acks) {
      a.epoch = f(a.epoch);
      if ("refused" in a.answer) a.answer.epoch = f(a.answer.epoch);
    }
    for (const h of hws) if (h) h.epoch = f(h.epoch);
    if (st.audit) st.audit.epoch = f(st.audit.epoch);
    st.clock = f(st.clock)!;
  };
  // `UNKNOWN` (-1) is no epoch: kept as is, below every rank.
  visit((v) => (v !== null && v !== UNKNOWN && epochs.add(v), v));
  const er = new Map([...epochs].sort((a, b) => a - b).map((v, i) => [v, i + 1]));
  visit((v) => (v === null || v === UNKNOWN ? v : er.get(v)!));
  for (const ib of inboxes) for (const x of ib) if (x.marker !== null) markers.add(x.marker);
  for (const r of st.reads) markers.add(r.marker);
  const mr = new Map([...markers].sort((a, b) => a - b).map((v, i) => [v, i + 1]));
  for (const ib of inboxes)
    for (const x of ib)
      if (x.marker !== null) {
        x.marker = mr.get(x.marker)!;
        x.pseq = -x.marker;
      }
  for (const r of st.reads) r.marker = mr.get(r.marker)!;
  st.nextMarker = mr.get(st.nextMarker)!;
  return JSON.stringify(st);
}
const sorted = (c: Counts): Counts => Object.fromEntries(Object.entries(c).sort(([a], [b]) => a.localeCompare(b)));

export interface Result {
  states: number;
  failing: { path: string[]; violations: Violation[] } | null;
  /** How often each mechanism ran on the transitions into new states (shown to run). */
  counts: Counts;
}

/** Breadth first over every reachable state; stops at the first violation (its path is the shortest). */
export function explore(o: ModelOptions, seed: Seed = {}, limit = 2_000_000): Result {
  const start = initial(o);
  const seen = new Set<string>([keyOf(start)]);
  let frontier: Array<{ st: State; path: string[] }> = [{ st: start, path: [] }];
  const counts: Counts = {};
  const check = (st: State) => [...(o.final === false ? [] : finish(st, o, seed, true)), ...(o.quiescent === false ? [] : finish(st, o, seed, false))];
  while (frontier.length) {
    const next: typeof frontier = [];
    for (const { st, path } of frontier) {
      const fin = check(st);
      if (fin.length) return { states: seen.size, failing: { path, violations: fin }, counts: sorted(counts) };
      for (const step of enabled(st, o, seed)) {
        const x = clone(st);
        const out: Violation[] = [];
        const c: Counts = {};
        step.run(x, out, c);
        const m = o.mono === false || step.name === "T restore" ? null : mono(st.t.hw, x.t.hw);
        if (m) out.push(m);
        if (out.length) return { states: seen.size, failing: { path: [...path, step.name], violations: out }, counts: sorted(counts) };
        const k = keyOf(x);
        if (seen.has(k)) continue;
        seen.add(k);
        if (seen.size > limit) throw new Error(`state space over ${limit}`);
        for (const [n, v] of Object.entries(c)) counts[n] = (counts[n] ?? 0) + v;
        next.push({ st: x, path: [...path, step.name] });
      }
    }
    frontier = next;
  }
  return { states: seen.size, failing: null, counts: sorted(counts) };
}

/** Runs one trace by its steps' names (each must be enabled), then the end checks: what a hand-written counterexample does. */
export function replay(o: ModelOptions, seed: Seed, path: string[]): Violation[] {
  const st = initial(o);
  const out: Violation[] = [];
  for (const name of path) {
    const step = enabled(st, o, seed).find((s) => s.name === name);
    if (!step) throw new Error(`replay: "${name}" is not enabled (enabled: ${enabled(st, o, seed).map((s) => s.name).join(" | ")})`);
    const before = clone(st.t.hw);
    step.run(st, out, {});
    const m = o.mono === false || name === "T restore" ? null : mono(before, st.t.hw);
    if (m) out.push(m);
    if (out.length) return out;
  }
  return [...(o.final === false ? [] : finish(st, o, seed, true)), ...(o.quiescent === false ? [] : finish(st, o, seed, false))];
}
