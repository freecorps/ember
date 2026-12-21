// Model check of the sharded-Auth uniqueness directory (docs/design/auth-sharding.md §5): the reservation protocol
// that keeps a globally unique key (an email, a username, an OAuth account key...) held by at most one Auth shard.
// Revision 2: reservations happen before Better Auth's transaction, a binding is identified by the request id that
// acquired it, an aborted transaction fences its grant and cancels its entry, and D keeps a tombstone set of request
// ids instead of a per-home high-water mark.
//
// One key K. Its directory entry lives in the Auth shard D = bucketOf(K, N). Two homes, A and B, each an Auth shard
// that may commit a row holding K (a user with that email). In the "colo" scenario A is D itself (the common case:
// a user signs up on the shard that holds its email's entry, so the entry and the row commit in one transaction);
// in "remote" D is a third shard. B always goes through the remote protocol. Request ids are unique (128-bit random
// in the design; distinct small integers here) and never reused, even after an abort. The binding id of a row that
// holds K is the request id that acquired it (the co-located create draws one too).
//
//   reserve(h, r) → D        (sent before the transaction opens; no cross-shard call is made inside a transaction)
//                            D: the entry is (h, r) → grant again (a duplicate);
//                               r is in D's tombstone set → stale (answered as conflict here), nothing changes;
//                               else add r to the set; no entry → pending(h, r), grant; an entry → conflict, and mark
//                               an active entry disputed so D asks its holder whether it still holds it
//   grant(r) → h             h: records grant r outside any transaction (unless r is fenced)
//   commit (transaction)     h: only with grant r recorded and unfenced: row := r, grant used, outbox += confirm(r)
//   abort (transaction)      h: the transaction rolls back (row unchanged); then, outside it, h fences r and writes
//                            cancel(r) to its outbox
//   confirm(h, r) → D        D: pending(h, r) → active
//   cancel(h, r) → D         D: pending(h, r) → none
//   delete (transaction)     h: row := none, outbox += release(binding)
//   release(h, b) → D        D: entry (h, b) → none
//   query(r, b) → h          D asks the holder of a pending (timed out) or disputed entry; h answers in one atomic
//                            step: held when its row's binding is b; otherwise it FENCES r and answers free
//   held / free → D          D: held → active (undisputed); free → entry cleared if it is still (h, r, b)
//
// The Auth DO serializes RPCs with its own transactions (auth-refresh.md D-b7), so "answer and fence" and "commit"
// are atomic steps that cannot interleave. Every message can be lost (a fault: the sender's retry re-sends it) or
// duplicated (a fault); a home can crash (its in-memory request state is lost, its SQLite is kept).
//
// Properties, in every reachable state:
//   U1  at most one home holds K;
//   U2  a home that holds K with binding b is named by the entry: (home, binding) = (h, b), pending or active;
// and liveness (the checker's F12 pass): from every non-quiescent state the progress steps (faults excluded) reach a
// quiescent state without a cycle, and a quiescent state is consistent:
//   U3  no messages, no outbox rows, no request in flight, no pending or disputed entry, and the entry is active
//       exactly when its home holds K with that binding (no orphaned reservation, no unregistered row).
//
// Revision 3 adds three things, each off in the revision 2 jobs (whose numbers are unchanged):
//   owner     every create draws the id of the row it will commit (the entry's `owner`), and a re-run may draw another;
//             the reserve names the id known then, the confirm and `held` name the committed one, and D takes it.
//             U2 then also requires an active entry's owner to be its holder's row id (reviews RA9, RB6);
//   re-run    a rollback for a re-run (the adapter's prefetch-and-retry, §4.2) keeps its grant: no fence, no cancel,
//             and the next run commits with the same grant (RB4). With `timely` (a request ends within D's pending
//             timeout) and `mustCommit` (no competitor, no exogenous abort), every quiescent state has A's row
//             committed: the K-key re-run completes without AUTH_BUSY;
//   clock     abstract time: reserves carry the sender's `sentAt` (its clock may run ahead by up to `skew`), D refuses
//             one older than `age`, and drops a tombstone `tomb` ticks after its answer (CodeRabbit r4828402788). Safe
//             while age + skew < tomb, provided `sentAt` is fixed when the request id is drawn and every re-send of
//             that id carries it (the job "remote 2/0/1 clock all" failed with re-sends stamped at the current time).
//
// #235 slice 2 (docs/design/auth-commands.md §6.2) adds one thing, off in the jobs above (`state`): D's conflict names the
// state of the entry it met, and an Auth command takes an active one as its permanent result; a pending one, or a stale
// answer, it retries. So in every reachable state:
//   U4  a conflict answered as active names a binding its home committed: no command ends in a conflict with a request
//       that never commits, whatever is lost, duplicated or crashes after the answer.
//
// Fairness assumed (review A-3): D's check of a due entry (a pending one past its timeout, or a disputed one) may fire
// at any time, whatever other entries are due. The code provides it in `reservations.ts`'s alarm (`CHECK_PAGE`,
// `CHECK_PAGES`, `CHECK_HOMES`): due entries oldest first, the homes asked in parallel, and a home that fails skipped
// for the rest of the round, so a down shard's entries never hide a reachable home's. No home stays down here (a
// crash loses its memory and it answers again at once): the entries of a home that does are checked when it is back.
//
// Run: `bun packages/auth/test/directory-model/reservation-model.ts [--seeded | --job <label>]` (prints each job's
// statistics and each seeded bug's counterexample; exits non-zero if a correct job fails or a seeded bug is not caught).
// Run one job per heavy-lock acquisition (AGENTS.md): `--job` selects it. CI runs the jobs in rows (`job.ts`); the
// multi-key creates are the third scenario, in `multi-model.ts`. (Moved from docs/spikes/auth-sharding in #217 c2.)

import { check, formatStats, Violation, type Model, type Step } from "../../../runtime/test/directory-model/checker.ts";

type Ph = 0 | 1 | 2 | 3; // idle, reserving, granted (transaction running), conflicted
type MsgT = "reserve" | "grant" | "conflict" | "confirm" | "cancel" | "release" | "query" | "held" | "free";
/**
 * r: the request id; b: the binding id the row would hold (= r, except in the old-protocol seeded bugs). o: the row's
 * owner, or, on a conflict answered as active (`state`), the entry's request (times 10, as an owner's id is).
 */
interface Msg { t: MsgT; h: number; r: number; b: number; o?: number; s?: number }
interface Home {
  row: number; // 0 = holds nothing, else the binding id of the row holding K
  ph: Ph;
  r: number; // current request id (0 = none)
  b: number; // binding id the current request would commit
  att: number; // request ids drawn (each create and each retry draws a fresh one)
  tries: number; // reserve attempts of the current create
  creates: number; // creates started (bounded)
  reuse: number; // seeded bug "reservation-in-transaction" only: the id a rolled-back counter hands out again
  bumped: boolean; // seeded bug "binding-bumped-by-update" only: the one profile update has happened (and with it, the
  //                  row version the bug's query compares no longer matches)
  grants: Array<[number, "g" | "f" | "u"]>; // granted, fenced, used: written outside any transaction
  outbox: Msg[]; // confirm / release written with the row change; cancel written after an abort
  own: number; // revision 3: the id of the row the current run would commit (the entry's owner)
  rowOwn: number; // the id of the committed row that holds K
  runs: number; // re-runs of the current request
  s0: number; // the clock: the sentAt of the current request id, fixed when the id is drawn; every re-send carries it
}
/** `seen`: D's tombstone set for K, every request id it has answered (kept when the entry is cleared). */
interface Dir { st: 0 | 1 | 2; home: number; req: number; ver: number; disputed: boolean; seen: number[]; owner: number; seenAt: number[] }
interface State { dir: Dir; homes: [Home, Home]; net: Msg[]; losses: number; dups: number; crashes: number; now: number }

export type Scenario = "colo" | "remote";
export type Bug =
  | "gc-without-asking" // D frees a pending entry on timeout without asking its home
  | "free-without-fence" // the home answers free without fencing the request
  | "release-without-binding" // D clears the entry on any release from its home, whatever the binding
  | "commit-without-grant" // the home's transaction commits without checking the recorded grant
  | "confirm-without-request" // D activates the entry on a confirm whatever request it names
  | "takeover-without-asking" // D replaces a conflicting entry instead of asking its holder
  | "delete-without-release" // the home deletes its row without writing the release row
  | "colo-checks-row-only" // the co-located create checks the local user table, not the entry
  | "reserve-without-tombstone" // D grants any reserve that finds no entry, even one for a request it already answered
  | "abort-without-cancel" // an aborted transaction leaves its pending entry to D's timeout (liveness still holds) and
  //                          its grant unfenced: not a safety bug, kept to show the cancel is an optimisation (see SEEDED)
  | "reservation-in-transaction" // revision 1 (reviews A1, B1): the reserve runs inside Better Auth's transaction, so an
  //                               abort rolls back the grant and the id counter (the next request reuses the id), and
  //                               the binding is a per-home create counter instead of the request id
  | "binding-restarts-per-row" // review B3 ("VREUSE"): the binding is a row version that starts at 1 for every row
  | "binding-bumped-by-update" // review A9: an unrelated profile update bumps the row version the query compares
  | "stale-owner" // reviews RA9, RB6: the confirm and `held` do not name the committed row, so D keeps the reserve's owner
  | "rerun-fences" // review RB4: a rollback for a re-run fences and cancels its grant, as an abort does
  | "tomb-expiry-without-age" // CodeRabbit r4828402788: tombstones expire, and D does not check the reserve's age
  | "skew-beyond-margin" // the same, with the age check, but a sender clock ahead by more than tomb - age
  | "pending-as-active" // #235: D answers a conflict with a pending entry as it answers one with an active entry
  | "resend-refreshes-sentat"; // a re-send of a request id is stamped with the current time, not the id's own sentAt

export interface Bounds {
  createsA: number; createsB: number; tries: number; losses: number; dups: number; crashes: number;
  /** Revision 3: re-runs per request (0: the revision 2 jobs). */
  reruns?: number;
  /** Abstract time: `age` and `tomb` in ticks, `skew` the most a sender's clock runs ahead, `tmax` the last tick. */
  clock?: { age: number; tomb: number; skew: number; tmax: number };
  /** A request ends within D's pending timeout: D asks about a pending entry only once its request is over. */
  timely?: boolean;
  /** No exogenous abort (only a fenced grant aborts), and every quiescent state must have A's row committed. */
  mustCommit?: boolean;
  /** #235: D's conflict names the entry's state, and the home (a command) gives up on an active one only (U4). */
  state?: boolean;
  /** Safety only, with the checker's sleep-set partial-order reduction over the steps' channels (no liveness pass). */
  por?: boolean;
}
// The target bounds: two creates per home (a delete and a re-create), two reserve attempts per create, one loss, one
// duplicate and one crash per trace. They exceed the 5M-state budget, so the run checks the JOBS below (design note
// §5.4 lists each job's numbers and the bounds that stay unchecked).
export const S_BOUNDS: Bounds = { createsA: 2, createsB: 2, tries: 2, losses: 1, dups: 1, crashes: 1 };
const ALL = { losses: 1, dups: 1, crashes: 1 };
export const JOBS: Array<{ scenario: Scenario; label: string; bounds: Bounds }> = [
  { scenario: "colo", label: "colo 2/1/2 all", bounds: { createsA: 2, createsB: 1, tries: 2, ...ALL } },
  { scenario: "colo", label: "colo 2/2/1 all", bounds: { createsA: 2, createsB: 2, tries: 1, ...ALL } },
  { scenario: "colo", label: "colo 1/2/2 all", bounds: { createsA: 1, createsB: 2, tries: 2, ...ALL } },
  { scenario: "colo", label: "colo 2/2/2 loss+crash", bounds: { createsA: 2, createsB: 2, tries: 2, losses: 1, dups: 0, crashes: 1 } },
  { scenario: "remote", label: "remote 1/1/2 all", bounds: { createsA: 1, createsB: 1, tries: 2, ...ALL } },
  { scenario: "remote", label: "remote 2/1/1 all", bounds: { createsA: 2, createsB: 1, tries: 1, ...ALL } },
  // The class that found revision 1's bug and the reviews' ones: a duplicate, a delete and re-create, and a retry,
  // on one home, against a competitor. B makes one create; no loss or crash.
  // Over the 5M budget with liveness (§5.4): checked for safety with partial-order reduction (c2), weekly.
  { scenario: "remote", label: "remote 2/1/2 dup", bounds: { createsA: 2, createsB: 1, tries: 2, losses: 0, dups: 1, crashes: 0, por: true } },
  // Symmetric bounds: A and B are interchangeable in "remote", and the canonical form orders them.
  { scenario: "remote", label: "remote 2/2/1 dup", bounds: { createsA: 2, createsB: 2, tries: 1, losses: 0, dups: 1, crashes: 0, por: true } },
  // The same class with no competitor: A's re-create conflicts with its own old entry until the release lands, so it
  // retries, and a duplicate of any message can arrive late. Kept small so it fits when "remote 2/1/2 dup" does not.
  { scenario: "remote", label: "remote 2/0/2 dup", bounds: { createsA: 2, createsB: 0, tries: 2, losses: 0, dups: 1, crashes: 0 } },
  { scenario: "remote", label: "remote 2/0/2 all", bounds: { createsA: 2, createsB: 0, tries: 2, ...ALL } },
  // Revision 3. Owners and re-runs: every create may re-run twice (two keys discovered inside its transaction), each
  // re-run drawing a new row id, against a competitor and every fault.
  { scenario: "remote", label: "R3 remote 1/1/1 rerun2 all", bounds: { createsA: 1, createsB: 1, tries: 1, ...ALL, reruns: 2 } },
  { scenario: "colo", label: "R3 colo 1/1/2 rerun1 all", bounds: { createsA: 1, createsB: 1, tries: 2, ...ALL, reruns: 1 } },
  { scenario: "remote", label: "R3 remote 2/0/2 rerun1 dup", bounds: { createsA: 2, createsB: 0, tries: 2, losses: 0, dups: 1, crashes: 0, reruns: 1 } },
  // The K-key re-run with no contention: two re-runs, a duplicate and a loss, and A must commit (no AUTH_BUSY).
  { scenario: "remote", label: "R3 remote 1/0/1 rerun2 must-commit", bounds: { createsA: 1, createsB: 0, tries: 1, losses: 1, dups: 1, crashes: 0, reruns: 2, timely: true, mustCommit: true } },
  // Tombstone expiry with the age check and clock skew (age 1, tomb 3, skew 1: age + skew < tomb).
  { scenario: "remote", label: "R3 remote 1/0/2 clock dup", bounds: { createsA: 1, createsB: 0, tries: 2, losses: 0, dups: 1, crashes: 0, clock: { age: 1, tomb: 3, skew: 1, tmax: 5 } } },
  { scenario: "remote", label: "R3 remote 1/1/1 clock dup", bounds: { createsA: 1, createsB: 1, tries: 1, losses: 0, dups: 1, crashes: 0, clock: { age: 1, tomb: 3, skew: 1, tmax: 5 } } },
  { scenario: "remote", label: "R3 remote 2/0/1 clock all", bounds: { createsA: 2, createsB: 0, tries: 1, ...ALL, clock: { age: 1, tomb: 3, skew: 1, tmax: 4 } } },
  // The re-send rule's own jobs: the seeded bug "resend-refreshes-sentat" fails at these bounds' shape.
  { scenario: "remote", label: "R3 remote 1/0/1 clock loss dup", bounds: { createsA: 1, createsB: 0, tries: 1, losses: 1, dups: 1, crashes: 0, clock: { age: 1, tomb: 3, skew: 1, tmax: 4 } } },
  { scenario: "remote", label: "R3 remote 1/0/1 clock all", bounds: { createsA: 1, createsB: 0, tries: 1, ...ALL, clock: { age: 1, tomb: 3, skew: 1, tmax: 4 } } },
  // #235 slice 2: the entry's state in the conflict answer, against a competitor, a home's own old entry, and re-runs.
  { scenario: "remote", label: "S2 remote 1/1/2 state all", bounds: { createsA: 1, createsB: 1, tries: 2, ...ALL, state: true } },
  { scenario: "colo", label: "S2 colo 2/1/2 state all", bounds: { createsA: 2, createsB: 1, tries: 2, ...ALL, state: true } },
  { scenario: "remote", label: "S2 remote 2/0/2 state all", bounds: { createsA: 2, createsB: 0, tries: 2, ...ALL, state: true } },
  { scenario: "colo", label: "S2 colo 1/1/2 state rerun1 all", bounds: { createsA: 1, createsB: 1, tries: 2, ...ALL, reruns: 1, state: true } },
];

const A = 0;
const B = 1;
const name = (h: number) => (h === A ? "A" : "B");
const reqId = (h: number, n: number) => (h + 1) * 10 + n; // A: 11.., B: 21..
const swapId = (x: number) => (x >= 20 ? x - 10 : x >= 10 ? x + 10 : x);
const swapOwn = (o: number) => (o === 0 ? 0 : swapId(Math.floor(o / 10)) * 10 + (o % 10));
const MSG_TYPES: readonly MsgT[] = ["reserve", "grant", "conflict", "confirm", "cancel", "release", "query", "held", "free"];
const MSG_ID: Record<MsgT, number> = { reserve: 0, grant: 1, conflict: 2, confirm: 3, cancel: 4, release: 5, query: 6, held: 7, free: 8 };
const GRANT_CHARS: readonly ("g" | "f" | "u")[] = ["g", "f", "u"];
const GRANT_ID: Record<"g" | "f" | "u", number> = { g: 0, f: 1, u: 2 };
const UNDEF16 = 0xffff;
const idRename = (l: string) => l;

function cloneHome(h: Home): Home {
  return {
    row: h.row,
    ph: h.ph,
    r: h.r,
    b: h.b,
    att: h.att,
    tries: h.tries,
    creates: h.creates,
    reuse: h.reuse,
    bumped: h.bumped,
    grants: h.grants.slice(),
    outbox: h.outbox.slice(),
    own: h.own,
    rowOwn: h.rowOwn,
    runs: h.runs,
    s0: h.s0,
  };
}
function clone(s: State): State {
  const d = s.dir;
  return {
    dir: { st: d.st, home: d.home, req: d.req, ver: d.ver, disputed: d.disputed, seen: d.seen.slice(), owner: d.owner, seenAt: d.seenAt.slice() },
    homes: [cloneHome(s.homes[0]), cloneHome(s.homes[1])],
    net: s.net.slice(),
    losses: s.losses,
    dups: s.dups,
    crashes: s.crashes,
    now: s.now,
  };
}
function cmpMsg(a: Msg, b: Msg): number {
  return (
    MSG_ID[a.t] - MSG_ID[b.t] ||
    a.h - b.h ||
    a.r - b.r ||
    a.b - b.b ||
    (a.o ?? -1) - (b.o ?? -1) ||
    (a.s ?? -1) - (b.s ?? -1)
  );
}
function cmpGrant(a: [number, "g" | "f" | "u"], b: [number, "g" | "f" | "u"]): number {
  return a[0] - b[0] || GRANT_ID[a[1]] - GRANT_ID[b[1]];
}
function cmpBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  return a.length - b.length;
}
const _encBuf = new Uint8Array(2048);
function encodeState(s: State): Uint8Array {
  let p = 0;
  const u8 = (v: number) => {
    _encBuf[p++] = v & 0xff;
  };
  const u16 = (v: number) => {
    _encBuf[p++] = (v >>> 8) & 0xff;
    _encBuf[p++] = v & 0xff;
  };
  const writeMsgs = (msgs: Msg[]) => {
    const n = msgs.length;
    u8(n);
    if (n === 0) return;
    const arr = n === 1 ? msgs : msgs.slice().sort(cmpMsg);
    for (let i = 0; i < n; i++) {
      const m = arr[i]!;
      u8((MSG_ID[m.t] << 1) | (m.h & 1));
      u16(m.r);
      u16(m.b);
      u16(m.o === undefined ? UNDEF16 : m.o);
      u8(m.s === undefined ? 0xff : m.s);
    }
  };
  const d = s.dir;
  u8((d.st << 2) | (d.home << 1) | (d.disputed ? 1 : 0));
  u16(d.req);
  u16(d.ver);
  u16(d.owner);
  u8(d.seen.length);
  for (let i = 0; i < d.seen.length; i++) u16(d.seen[i]!);
  u8(d.seenAt.length);
  for (let i = 0; i < d.seenAt.length; i++) u8(d.seenAt[i]!);
  for (let hi = 0; hi < 2; hi++) {
    const h = s.homes[hi]!;
    u16(h.row);
    u8((h.ph << 1) | (h.bumped ? 1 : 0));
    u16(h.r);
    u16(h.b);
    u8(h.att);
    u8(h.tries);
    u8(h.creates);
    u8(h.reuse);
    u16(h.own);
    u16(h.rowOwn);
    u8(h.runs);
    u8(h.ph === 1 ? h.s0 : 0);
    const gl = h.grants.length;
    u8(gl);
    if (gl > 0) {
      const gs = gl === 1 ? h.grants : h.grants.slice().sort(cmpGrant);
      for (let i = 0; i < gl; i++) {
        u16(gs[i]![0]);
        u8(GRANT_ID[gs[i]![1]]);
      }
    }
    writeMsgs(h.outbox);
  }
  writeMsgs(s.net);
  u8(s.losses);
  u8(s.dups);
  u8(s.crashes);
  u8(s.now);
  return _encBuf.slice(0, p);
}
function decodeState(b: Uint8Array): State {
  let p = 0;
  const r8 = () => b[p++]!;
  const r16 = () => (b[p++]! << 8) | b[p++]!;
  const readMsgs = (): Msg[] => {
    const n = r8();
    const out: Msg[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const th = r8();
      const t = MSG_TYPES[th >>> 1]!;
      const h = th & 1;
      const r = r16();
      const bv = r16();
      const ov = r16();
      const sv = r8();
      const m: Msg = { t, h, r, b: bv };
      if (ov !== UNDEF16) m.o = ov;
      if (sv !== 0xff) m.s = sv;
      out[i] = m;
    }
    return out;
  };
  const df = r8();
  const st = (df >>> 2) as 0 | 1 | 2;
  const dHome = (df >>> 1) & 1;
  const disputed = (df & 1) !== 0;
  const req = r16();
  const ver = r16();
  const owner = r16();
  const sl = r8();
  const seen: number[] = new Array(sl);
  for (let i = 0; i < sl; i++) seen[i] = r16();
  const sal = r8();
  const seenAt: number[] = new Array(sal);
  for (let i = 0; i < sal; i++) seenAt[i] = r8();
  const readHome = (): Home => {
    const row = r16();
    const pb = r8();
    const ph = (pb >>> 1) as Ph;
    const bumped = (pb & 1) !== 0;
    const r = r16();
    const bv = r16();
    const att = r8();
    const tries = r8();
    const creates = r8();
    const reuse = r8();
    const own = r16();
    const rowOwn = r16();
    const runs = r8();
    const s0 = r8();
    const gl = r8();
    const grants: Array<[number, "g" | "f" | "u"]> = new Array(gl);
    for (let i = 0; i < gl; i++) grants[i] = [r16(), GRANT_CHARS[r8()]!];
    const outbox = readMsgs();
    return { row, ph, r, b: bv, att, tries, creates, reuse, bumped, grants, outbox, own, rowOwn, runs, s0 };
  };
  const h0 = readHome();
  const h1 = readHome();
  const net = readMsgs();
  const losses = r8();
  const dups = r8();
  const crashes = r8();
  const now = r8();
  return { dir: { st, home: dHome, req, ver, disputed, seen, owner, seenAt }, homes: [h0, h1], net, losses, dups, crashes, now };
}
const grantOf = (h: Home, r: number) => h.grants.find(([x]) => x === r)?.[1];
const setGrant = (h: Home, r: number, g: "g" | "f" | "u") => {
  const i = h.grants.findIndex(([x]) => x === r);
  if (i >= 0) h.grants[i] = [r, g];
  else h.grants.push([r, g]);
};
const msgKey = (m: Msg) => `${m.t}:${m.h}:${m.r}:${m.b}${m.o !== undefined ? `:o${m.o}` : ""}${m.s !== undefined ? `:s${m.s}` : ""}`;
const inFlight = (s: State, p: (m: Msg) => boolean) => s.net.some(p);
const cleared = (d: Dir): Dir => ({ st: 0, home: 0, req: 0, ver: 0, disputed: false, seen: d.seen, owner: 0, seenAt: d.seenAt });
const addSeen = (d: Dir, r: number, now: number, clocked: boolean) => {
  if (d.seen.includes(r)) return;
  const pairs = d.seen.map((x, i) => [x, d.seenAt[i] ?? 0] as [number, number]);
  pairs.push([r, clocked ? now : 0]);
  pairs.sort((x, y) => x[0] - y[0]);
  d.seen = pairs.map((p) => p[0]);
  d.seenAt = clocked ? pairs.map((p) => p[1]) : [];
};
/** The row id a request's run draws (revision 3): request r's run k. Ember pins it per request; the model lets every
 *  re-run draw a new one, the worst case. */
const ownerOf = (r: number, run: number) => r * 10 + run;

export function reservationModel(scenario: Scenario, bounds: Bounds = S_BOUNDS, bug?: Bug): Model<State> {
  const colo = scenario === "colo";
  const maxCreates = [bounds.createsA, bounds.createsB];
  const oldProtocol = bug === "reservation-in-transaction";
  // Symmetry reduction: only where A and B are interchangeable (remote, equal bounds) and for the correct protocol
  // (seeded runs keep their traces readable: a trace shows canonical states, which a swap would relabel).
  // Never with `por`: the canonical form does not rename step labels, which the sleep sets compare.
  const symmetric = !colo && bounds.createsA === bounds.createsB && !bug && !bounds.por;
  const reruns = bounds.reruns ?? 0;
  const clk = bounds.clock;
  /** The reserve(s) a home sends: one per clock skew the sender may have (only with the clock). */
  const reserves = (h: number, r: number, b: number, o: number, now: number): Msg[] =>
    !clk ? [{ t: "reserve", h, r, b, o }] : [...new Set([now, Math.min(now + clk.skew, clk.tmax + clk.skew)])].map((s) => ({ t: "reserve" as MsgT, h, r, b, o, s }));

  /** The binding id a new request of h would commit. */
  const bindingOf = (x: Home, r: number) => (oldProtocol ? x.creates : bug === "binding-restarts-per-row" ? 1 : r);

  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    // Channels (partial-order reduction, `por`): messages travel per destination (`toD`, `toA`, `toB`); `dir` is D's
    // entry (A writes it in "colo"); `home:<h>` a home's own state when another actor writes it (a lost outbox row);
    // the fault budgets are shared counters. Without `por` the checker ignores them.
    const push = (label: string, actor: string, kind: "progress" | "fault", next: State, chans: readonly string[] = ["*"]) => out.push({ label, actor, chans, kind, next });
    const to = (h: number) => (h === A ? "toA" : "toB");
    const D_CHANS = (h: number) => (bounds.timely ? ["*"] : ["dir", "toD", to(h)]);

    for (const h of [A, B]) {
      const me = s.homes[h]!;
      const remote = !(colo && h === A);
      const fresh = (x: Home) => {
        if (oldProtocol && x.reuse) {
          const r = x.reuse;
          x.reuse = 0;
          return r;
        }
        x.att++;
        return reqId(h, x.att);
      };
      // Start a create (the request that would insert a user with K).
      if (me.ph === 0 && me.row === 0 && me.creates < maxCreates[h]!) {
        const n = clone(s);
        const x = n.homes[h]!;
        x.creates++;
        x.tries = 0;
        if (remote) {
          x.ph = 1;
          x.tries = 1;
          x.r = fresh(x);
          x.b = bindingOf(x, x.r);
          x.runs = 0;
          x.own = ownerOf(x.r, 0);
          for (const m of reserves(h, x.r, x.b, x.own, s.now)) {
            const v = clone(n);
            v.net.push(m);
            v.homes[h]!.s0 = m.s ?? 0;
            push(`${name(h)} reserves r${x.r}${m.s !== undefined ? ` sentAt ${m.s}` : ""} (create ${x.creates}, before its transaction)`, name(h), "progress", v, ["toD", `home:${h}`]);
          }
        } else {
          // Co-located: the entry and the row in one local transaction.
          const r = fresh(x);
          const free = bug === "colo-checks-row-only" ? true : n.dir.st === 0;
          if (free) {
            n.dir = { st: 2, home: h, req: r, ver: r, disputed: false, seen: n.dir.seen, owner: ownerOf(r, 0), seenAt: n.dir.seenAt };
            x.row = r;
            x.rowOwn = ownerOf(r, 0);
            push(`${name(h)} creates b${r} locally (entry + row, one transaction)`, name(h), "progress", n, ["dir", `home:${h}`]);
          } else {
            // A conflict: the user sees "already exists"; mark an active entry disputed so D asks its holder.
            if (n.dir.home !== h && n.dir.st === 2) n.dir.disputed = true;
            push(`${name(h)} create refused locally (entry held by ${name(n.dir.home)})`, name(h), "progress", n, ["dir", `home:${h}`]);
          }
        }
      }
      // Resend a reserve whose exchange was lost.
      if (me.ph === 1 && !inFlight(s, (m) => m.r === me.r && (m.t === "reserve" || m.t === "grant" || m.t === "conflict"))) {
        // A re-send carries the sentAt drawn with the request id (revision 3: the clock job "remote 2/0/1 clock all"
        // found that a re-send stamped with the current time outlives the tombstone; seeded as "resend-refreshes-sentat").
        const again = !clk ? reserves(h, me.r, me.b, me.own, s.now) : bug === "resend-refreshes-sentat" ? reserves(h, me.r, me.b, me.own, s.now) : [{ t: "reserve" as MsgT, h, r: me.r, b: me.b, o: me.own, s: me.s0 }];
        for (const m of again) {
          const n = clone(s);
          n.net.push(m);
          push(`${name(h)} re-sends reserve r${me.r}${m.s !== undefined ? ` sentAt ${m.s}` : ""}`, name(h), "progress", n, ["toD", to(h), `home:${h}`]);
        }
      }
      // After a conflict (or a stale answer): retry with a NEW request id, or give up.
      if (me.ph === 3) {
        const g = clone(s);
        g.homes[h]!.ph = 0;
        push(`${name(h)} gives up (already exists, or AUTH_BUSY after a stale answer)`, name(h), "progress", g, [`home:${h}`]);
        if (me.tries < bounds.tries) {
          const n = clone(s);
          const x = n.homes[h]!;
          x.tries++;
          x.ph = 1;
          x.r = fresh(x);
          x.b = bindingOf(x, x.r);
          x.runs = 0;
          x.own = ownerOf(x.r, 0);
          for (const m of reserves(h, x.r, x.b, x.own, s.now)) {
            const v = clone(n);
            v.net.push(m);
            v.homes[h]!.s0 = m.s ?? 0;
            push(`${name(h)} retries with reserve r${x.r}${m.s !== undefined ? ` sentAt ${m.s}` : ""}`, name(h), "progress", v, ["toD", `home:${h}`]);
          }
        }
      }
      // The transaction: commit (needs grant r recorded and unfenced), or abort for any reason.
      if (me.ph === 2) {
        const ok = bug === "commit-without-grant" ? true : grantOf(me, me.r) === "g";
        if (ok && me.row === 0) {
          const n = clone(s);
          const x = n.homes[h]!;
          x.row = x.b;
          x.rowOwn = x.own;
          setGrant(x, x.r, "u");
          x.outbox.push(bug === "stale-owner" ? { t: "confirm", h, r: x.r, b: x.b } : { t: "confirm", h, r: x.r, b: x.b, o: x.own });
          x.ph = 0;
          push(`${name(h)} commits b${x.b} (r${x.r}, owner ${x.own})`, name(h), "progress", n, [`home:${h}`]);
        }
        // A rollback for a re-run (the transaction needed a remote read or another key's reservation): the grant is
        // kept, and the next run may draw a new row id. In seeded bug "rerun-fences" it is fenced and cancelled.
        if (me.runs < reruns) {
          const n = clone(s);
          const x = n.homes[h]!;
          x.runs++;
          x.own = ownerOf(x.r, x.runs);
          if (bug === "rerun-fences") {
            if (grantOf(x, x.r) !== "u") setGrant(x, x.r, "f");
            x.outbox.push({ t: "cancel", h, r: x.r, b: x.b });
          }
          push(`${name(h)} rolls back r${me.r} for re-run ${x.runs} (grant kept)`, name(h), "progress", n, [`home:${h}`]);
        }
        // Abort: a hook throws, another key's reservation failed, the grant was fenced, ... The rollback leaves the
        // row unchanged; after it, outside the transaction, the home fences its grant and writes cancel(r).
        // With `mustCommit`, only a fenced grant aborts (no exogenous abort).
        if (!bounds.mustCommit || grantOf(me, me.r) === "f") {
        const a = clone(s);
        const y = a.homes[h]!;
        y.ph = 0;
        if (oldProtocol) {
          // Revision 1: the grant row and the id counter were written inside the transaction and roll back with it.
          y.grants = y.grants.filter(([x]) => x !== me.r);
          y.reuse = me.r;
          push(`${name(h)} transaction for r${me.r} aborts (grant and id counter roll back)`, name(h), "progress", a, [`home:${h}`]);
        } else {
          if (bug !== "abort-without-cancel") {
            if (grantOf(y, me.r) !== "u") setGrant(y, me.r, "f");
            y.outbox.push({ t: "cancel", h, r: me.r, b: me.b });
          }
          push(`${name(h)} transaction for r${me.r} aborts; fences r${me.r}, writes cancel`, name(h), "progress", a, [`home:${h}`]);
        }
        }
      }
      // An unrelated profile update (name, image). The binding is separate from it; in seeded bug A9 the query compares
      // a row version that every update bumps.
      if (bug === "binding-bumped-by-update" && me.ph === 0 && me.row !== 0 && !me.bumped) {
        const n = clone(s);
        n.homes[h]!.bumped = true; // the binding is unchanged; the row version the bug's query compares is not
        push(`${name(h)} updates its profile (row version bumped)`, name(h), "progress", n, [`home:${h}`]);
      }
      // Delete the row (user deleted, or its email changed). Not in a `mustCommit` job, whose goal is the committed row.
      if (me.ph === 0 && me.row !== 0 && !bounds.mustCommit) {
        const n = clone(s);
        const x = n.homes[h]!;
        const b = x.row;
        x.row = 0;
        x.rowOwn = 0;
        if (remote) {
          if (bug !== "delete-without-release") x.outbox.push({ t: "release", h, r: 0, b });
          push(`${name(h)} deletes b${b}`, name(h), "progress", n, [`home:${h}`]);
        } else {
          if (bug !== "delete-without-release" && n.dir.home === h && n.dir.ver === b) n.dir = cleared(n.dir);
          push(`${name(h)} deletes b${b} and its entry locally`, name(h), "progress", n, ["dir", `home:${h}`]);
        }
      }
      // Deliver an outbox row (at-least-once: a lost message returns to the outbox).
      for (let i = 0; i < me.outbox.length; i++) {
        const n = clone(s);
        const [m] = n.homes[h]!.outbox.splice(i, 1);
        n.net.push(m!);
        push(`${name(h)} sends ${m!.t} r${m!.r} b${m!.b}`, name(h), "progress", n, ["toD", `home:${h}`]);
      }
      // Crash: the in-memory request is lost; SQLite (row, grants, outbox) is kept. A crash during the transaction
      // is an abort without the fence and the cancel: D's timeout check cleans up.
      if (s.crashes < bounds.crashes && me.ph !== 0) {
        const n = clone(s);
        n.homes[h]!.ph = 0;
        n.crashes++;
        push(`${name(h)} crashes`, name(h), "fault", n, ["crashes", `home:${h}`]);
      }
    }

    // D's check of a pending entry (a timeout, at any time) or a disputed active one.
    const pendingTimedOut = !bounds.timely || !(s.homes[s.dir.home]!.r === s.dir.req && s.homes[s.dir.home]!.ph !== 0);
    if (((s.dir.st === 1 && pendingTimedOut) || (s.dir.st === 2 && s.dir.disputed)) && !inFlight(s, (m) => (m.t === "query" || m.t === "held" || m.t === "free") && m.h === s.dir.home)) {
      if (s.dir.st === 1 && bug === "gc-without-asking") {
        const n = clone(s);
        n.dir = cleared(n.dir);
        push(`D frees pending r${s.dir.req} on timeout`, "D", "progress", n, ["dir"]);
      } else {
        const n = clone(s);
        n.net.push({ t: "query", h: s.dir.home, r: s.dir.req, b: s.dir.ver });
        push(`D asks ${name(s.dir.home)} about r${s.dir.req} b${s.dir.ver}`, "D", "progress", n, D_CHANS(s.dir.home));
      }
    }

    // Time passes (revision 3, with the clock): D drops the tombstones older than `tomb`.
    if (clk && s.now < clk.tmax) {
      const n = clone(s);
      n.now++;
      const d = n.dir;
      const keep = d.seen.map((r, i) => [r, d.seenAt[i]!] as [number, number]).filter(([, at]) => n.now - at < clk.tomb);
      d.seen = keep.map((p) => p[0]);
      d.seenAt = keep.map((p) => p[1]);
      push(`time passes (tick ${n.now})`, "clock", "fault", n);
    }

    // Deliveries (the network is a multiset: any order).
    const done = new Set<string>();
    for (let i = 0; i < s.net.length; i++) {
      const m = s.net[i]!;
      const k = msgKey(m);
      if (done.has(k)) continue;
      done.add(k);
      const n = clone(s);
      n.net.splice(i, 1);
      const d = n.dir;
      const home = n.homes[m.h]!;
      let label = `deliver ${m.t} r${m.r} b${m.b} (${name(m.h)})`;
      switch (m.t) {
        case "reserve": {
          if (d.st !== 0 && d.home === m.h && d.req === m.r) {
            // A duplicate of the entry's own request: its id is unique, so the binding it will commit is the
            // entry's. The tombstone set does not apply: the request is still the entry's.
            n.net.push({ t: "grant", h: m.h, r: m.r, b: m.b });
          } else if (
            (bug !== "reserve-without-tombstone" && d.seen.includes(m.r)) ||
            (clk && bug !== "tomb-expiry-without-age" && m.s !== undefined && s.now - m.s > clk.age)
          ) {
            // Stale: D already answered this request (granted then cleared, or refused), or the reserve is older than
            // `age` by its sentAt. The set is not changed.
            n.net.push({ t: "conflict", h: m.h, r: m.r, b: m.b });
            label = `D refuses stale reserve r${m.r} (${name(m.h)})`;
          } else {
            addSeen(d, m.r, s.now, !!clk);
            if (d.st === 0 || bug === "takeover-without-asking") {
              n.dir = { st: 1, home: m.h, req: m.r, ver: m.b, disputed: false, seen: d.seen, owner: m.o ?? 0, seenAt: d.seenAt };
              n.net.push({ t: "grant", h: m.h, r: m.r, b: m.b });
            } else {
              if (d.st === 2) d.disputed = true; // a pending entry is asked only on its timeout
              const active = bounds.state && (d.st === 2 || bug === "pending-as-active");
              n.net.push({ t: "conflict", h: m.h, r: m.r, b: m.b, ...(active ? { o: ownerOf(d.req, 0) } : {}) });
            }
          }
          break;
        }
        case "grant":
          if (home.ph === 1 && home.r === m.r) {
            if (grantOf(home, m.r) === "f") home.ph = 0;
            else {
              setGrant(home, m.r, "g");
              home.ph = 2;
            }
          }
          break;
        case "conflict":
          // A command ends on an active entry (its permanent conflict); anything else it may try again.
          if (home.ph === 1 && home.r === m.r) home.ph = m.o !== undefined ? 0 : 3;
          break;
        case "confirm":
          if (d.st === 1 && d.home === m.h && (bug === "confirm-without-request" || d.req === m.r)) n.dir = { ...d, st: 2, owner: m.o ?? d.owner };
          else if (bug === "confirm-without-request" && d.st === 0) n.dir = { st: 2, home: m.h, req: m.r, ver: m.b, disputed: false, seen: d.seen, owner: m.o ?? 0, seenAt: d.seenAt };
          break;
        case "cancel":
          if (d.st === 1 && d.home === m.h && d.req === m.r) n.dir = cleared(d);
          break;
        case "release":
          if (d.st !== 0 && d.home === m.h && (bug === "release-without-binding" || d.ver === m.b)) n.dir = cleared(d);
          break;
        case "query": {
          // The home's answer is one atomic step, serialized with its transactions (D-b7).
          const bumped = bug === "binding-bumped-by-update" && home.bumped;
          if (home.row !== 0 && home.row === m.b && !bumped) n.net.push(bug === "stale-owner" ? { t: "held", h: m.h, r: m.r, b: m.b } : { t: "held", h: m.h, r: m.r, b: m.b, o: home.rowOwn });
          else {
            if (bug !== "free-without-fence" && grantOf(home, m.r) !== "u") setGrant(home, m.r, "f");
            n.net.push({ t: "free", h: m.h, r: m.r, b: m.b });
          }
          label = `${name(m.h)} answers query r${m.r} b${m.b}`;
          break;
        }
        case "held":
          if (d.st !== 0 && d.home === m.h && d.ver === m.b) n.dir = { ...d, st: 2, disputed: false, owner: m.o ?? d.owner };
          break;
        case "free":
          // The query names the entry's own (req, binding): a free for an older entry is ignored.
          if (d.st !== 0 && d.home === m.h && d.ver === m.b && d.req === m.r) n.dir = cleared(d);
          break;
      }
      // The receiver takes the step: D for the messages to D, the home for the others.
      const toD = m.t !== "grant" && m.t !== "conflict" && m.t !== "query";
      const dest = toD ? "toD" : to(m.h);
      push(label, toD ? "D" : name(m.h), "progress", n, toD ? ["dir", "toD", to(m.h)] : [to(m.h), "toD", `home:${m.h}`]);
      if (s.losses < bounds.losses) {
        const l = clone(s);
        l.net.splice(i, 1);
        l.losses++;
        // An outbox row that was lost goes back to its outbox (the sender retries until it is applied).
        if (m.t === "confirm" || m.t === "release" || m.t === "cancel") l.homes[m.h]!.outbox.push(m);
        push(`lose ${m.t} r${m.r} b${m.b}`, "net", "fault", l, [dest, "losses", `home:${m.h}`]);
      }
      if (s.dups < bounds.dups) {
        const u = clone(s);
        u.net.push({ ...m });
        u.dups++;
        push(`duplicate ${m.t} r${m.r} b${m.b}`, "net", "fault", u, [dest, "dups"]);
      }
    }
    // A quiescent state stutters (so it is not a deadlock).
    if (out.every((x) => x.kind === "fault") && quiescent(s)) push("quiescent", "-", "progress", s);
    return out;
  };

  const quiescent = (s: State) =>
    s.net.length === 0 && s.homes.every((h) => h.outbox.length === 0 && h.ph === 0) && s.dir.st !== 1 && !s.dir.disputed;

  const swap = (s: State): State => {
    const sm = (m: Msg): Msg => ({ ...m, h: 1 - m.h, r: swapId(m.r), b: swapId(m.b), ...(m.o !== undefined ? { o: swapOwn(m.o) } : {}) });
    const sh = (h: Home): Home => ({ ...h, row: swapId(h.row), r: swapId(h.r), b: swapId(h.b), own: swapOwn(h.own), rowOwn: swapOwn(h.rowOwn), grants: h.grants.map(([r, g]) => [swapId(r), g] as [number, "g" | "f" | "u"]), outbox: h.outbox.map(sm) });
    const d = s.dir;
    return {
      ...s,
      dir: { ...d, home: d.st === 0 ? 0 : 1 - d.home, req: swapId(d.req), ver: swapId(d.ver), owner: swapOwn(d.owner), ...(() => {
        const p = d.seen.map((r, i) => [swapId(r), d.seenAt[i] ?? 0] as [number, number]).sort((x, y) => x[0] - y[0]);
        return { seen: p.map((q) => q[0]), seenAt: d.seenAt.length ? p.map((q) => q[1]) : [] };
      })() },
      homes: [sh(s.homes[1]), sh(s.homes[0])],
      net: s.net.map(sm),
    };
  };
  const canonical = (s: State) => {
    const a = encodeState(s);
    if (!symmetric) return { bytes: a, rename: idRename };
    const b = encodeState(swap(s));
    return { bytes: cmpBytes(a, b) <= 0 ? a : b, rename: idRename };
  };

  const home0 = (): Home => ({ row: 0, ph: 0, r: 0, b: 0, att: 0, tries: 0, creates: 0, reuse: 0, bumped: false, grants: [], outbox: [], own: 0, rowOwn: 0, runs: 0, s0: 0 });
  return {
    name: `reservation:${scenario}${bug ? `:${bug}` : ""}`,
    initial: () => [{ dir: { st: 0, home: 0, req: 0, ver: 0, disputed: false, seen: [], owner: 0, seenAt: [] }, homes: [home0(), home0()], net: [], losses: 0, dups: 0, crashes: 0, now: 0 }],
    steps,
    canonical,
    decode: decodeState,
    show: (s) => {
      const d = s.dir.st === 0 ? "none" : `${s.dir.st === 1 ? "pending" : "active"}(${name(s.dir.home)} r${s.dir.req} b${s.dir.ver} owner ${s.dir.owner}${s.dir.disputed ? " disputed" : ""})`;
      const h = (x: Home, i: number) => `${name(i)}{row ${x.row ? `b${x.row}` : "-"} ph ${["idle", "reserving", "granted", "conflicted"][x.ph]} r${x.r} grants ${x.grants.map(([r, g]) => `r${r}:${g}`).join(",") || "-"} outbox ${x.outbox.map((m) => `${m.t}r${m.r}b${m.b}`).join(",") || "-"}}`;
      return `${clk ? `t${s.now} ` : ""}D:${d} seen[${s.dir.seen.map((r, i) => (clk ? `${r}@${s.dir.seenAt[i]}` : `${r}`)).join(",")}] ${s.homes.map(h).join(" ")} net[${s.net.map(msgKey).join(" ")}]`;
    },
    invariant: (s) => {
      const holders = s.homes.filter((h) => h.row !== 0).length;
      if (holders > 1) return "U1 violated: two homes hold K";
      for (const i of [A, B]) {
        const h = s.homes[i]!;
        if (h.row !== 0 && !(s.dir.st !== 0 && s.dir.home === i && s.dir.ver === h.row)) return `U2 violated: ${name(i)} holds K b${h.row} but the entry does not name it`;
        if (h.row !== 0 && s.dir.st === 2 && s.dir.owner !== h.rowOwn) return `U2 violated: the active entry names owner ${s.dir.owner}, but ${name(i)}'s row holding K is ${h.rowOwn}`;
      }
      for (const m of s.net) {
        if (m.t !== "conflict" || m.o === undefined) continue;
        // A co-located create commits its entry and its row in one transaction, with no grant.
        const [r, i] = [Math.floor(m.o / 10), m.o >= 200 ? B : A];
        if (!(colo && i === A) && grantOf(s.homes[i]!, r) !== "u") return `U4 violated: a conflict was answered as active for r${r}, which ${name(i)} has not committed`;
      }
      return null;
    },
    goal: (s) => {
      if (!quiescent(s)) return false;
      // U3: a quiescent state is consistent (otherwise it is not a goal, and the liveness pass reports a deadlock).
      const holder = s.homes.findIndex((h) => h.row !== 0);
      if (bounds.mustCommit && s.homes[A]!.creates > 0 && s.homes[A]!.row === 0) return false;
      if (s.dir.st === 2) return holder === s.dir.home && s.homes[holder]!.row === s.dir.ver;
      return holder < 0;
    },
    // Reporting only (the checker prints the product): generous per-component domains.
    vector: [
      ["dir", 3 * 2 * 32 * 32 * 2 * 2 ** 8],
      ["homeA", 64 * 4 * 32 * 32 * 8 * 4 * 3 * 64 * 64],
      ["homeB", 64 * 4 * 32 * 32 * 8 * 4 * 3 * 64 * 64],
      ["net", 2 ** 16],
      ["faults", 8],
    ],
  };
}

// Each seeded bug runs at the smallest bounds that reach it (the checker's liveness pass runs only after the full
// safety pass, so a bug caught by U3 needs a state space small enough to finish within its time limit).
const NO_FAULTS = { losses: 0, dups: 0, crashes: 0 };
// `why` is the property a caught bug must violate (a prefix: U1, U2, U4 or "liveness"); a catch for another reason fails
// the run (CodeRabbit r4830239443). Each seeded run is preceded by the unmutated model at the same bounds, which must
// pass, so a catch cannot come from the bounds themselves. One seed is its bounds: `skew-beyond-margin` is the correct
// protocol with a sender clock outside the margin (tomb - age), so its baseline runs the same shape at the margin
// (`baseline`), and the seed shows the margin is needed.
export const SEEDED: Array<{ bug: Bug; scenario: Scenario; bounds: Bounds; expect: "caught" | "passes"; why?: string; baseline?: Bounds }> = [
  { bug: "gc-without-asking", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught", why: "U2" },
  { bug: "free-without-fence", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught", why: "U2" },
  // Revision 4: no competitor (2/0/2), since 2/1/2 with duplicates is over the budget for the baseline (§5.4).
  { bug: "release-without-binding", scenario: "remote", bounds: { createsA: 2, createsB: 0, tries: 2, losses: 0, dups: 1, crashes: 0 }, expect: "caught", why: "U2" },
  { bug: "commit-without-grant", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught", why: "U2" },
  { bug: "confirm-without-request", scenario: "remote", bounds: { createsA: 2, createsB: 0, tries: 1, ...NO_FAULTS }, expect: "caught", why: "U2" },
  { bug: "takeover-without-asking", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught", why: "U2" },
  { bug: "delete-without-release", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, ...NO_FAULTS }, expect: "caught", why: "liveness" },
  { bug: "colo-checks-row-only", scenario: "colo", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught", why: "U1" },
  { bug: "reserve-without-tombstone", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, losses: 0, dups: 1, crashes: 0 }, expect: "caught", why: "liveness" },
  { bug: "reservation-in-transaction", scenario: "remote", bounds: { createsA: 1, createsB: 2, tries: 1, ...NO_FAULTS }, expect: "caught", why: "U2" },
  { bug: "binding-restarts-per-row", scenario: "remote", bounds: { createsA: 2, createsB: 0, tries: 2, ...NO_FAULTS }, expect: "caught", why: "U2" },
  { bug: "binding-bumped-by-update", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 2, ...NO_FAULTS }, expect: "caught", why: "U2" },
  // Not a bug: without the cancel, D's timeout query still clears the entry. The run must pass (the cancel only saves
  // the 30 s a same-home retry would otherwise wait, review A14).
  { bug: "abort-without-cancel", scenario: "remote", bounds: { createsA: 2, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "passes" },
  // Revision 3.
  { bug: "stale-owner", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, ...NO_FAULTS, reruns: 1 }, expect: "caught", why: "U2" },
  { bug: "rerun-fences", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 2, ...NO_FAULTS, reruns: 1, timely: true, mustCommit: true }, expect: "caught", why: "liveness" },
  { bug: "tomb-expiry-without-age", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, losses: 0, dups: 1, crashes: 0, clock: { age: 1, tomb: 3, skew: 1, tmax: 5 } }, expect: "caught", why: "liveness" },
  { bug: "skew-beyond-margin", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, losses: 0, dups: 1, crashes: 0, clock: { age: 1, tomb: 3, skew: 2, tmax: 6 } }, expect: "caught", why: "liveness", baseline: { createsA: 1, createsB: 0, tries: 1, losses: 0, dups: 1, crashes: 0, clock: { age: 1, tomb: 3, skew: 1, tmax: 6 } } },
  // #235 slice 2.
  { bug: "pending-as-active", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS, state: true }, expect: "caught", why: "U4" },
  { bug: "resend-refreshes-sentat", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, losses: 1, dups: 1, crashes: 0, clock: { age: 1, tomb: 3, skew: 0, tmax: 3 } }, expect: "caught", why: "liveness" },
];

/**
 * The command line: no arguments runs every job, then every seeded bug; `--job <label>` runs one job; `--seeded` runs
 * every seeded bug; `--seeded --job <bug>` runs one seeded bug. Anything else (an unknown flag or label, a missing or
 * repeated `--job`) is refused with exit code 2, so a script never reads "nothing ran" as a pass.
 */
const parseArgs = (args: string[], jobs: string[], bugs: string[]): { seeded: boolean; only?: string } | string => {
  let seeded = false;
  let only: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--seeded") {
      if (seeded) return "--seeded given twice";
      seeded = true;
    } else if (a === "--job") {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) return "--job needs a label";
      if (only !== undefined) return "--job given twice";
      only = v;
      i++;
    } else return `unknown argument ${JSON.stringify(a)}`;
  }
  const names = seeded ? bugs : jobs;
  if (only !== undefined && !names.includes(only)) {
    return `no ${seeded ? "seeded bug" : "job"} named ${JSON.stringify(only)}; known: ${names.join(", ")}`;
  }
  return only === undefined ? { seeded } : { seeded, only };
};

const BUDGET = 5_000_000;
/** The F-sized jobs (safety only, with partial-order reduction): a larger budget, no liveness pass. */
const POR_BUDGET = 30_000_000;

/** Runs one job: safety and liveness within the budget, or, for a `por` job, safety alone with the reduction. */
export function runJob(label: string): { ok: boolean; line: string } {
  const job = JOBS.find((j) => j.label === label);
  if (!job) throw new Error(`no job ${JSON.stringify(label)}`);
  const por = job.bounds.por === true;
  try {
    return { ok: true, line: `${label}: ${formatStats(check(reservationModel(job.scenario, job.bounds), { budget: por ? POR_BUDGET : BUDGET, por, liveness: !por, timeLimitMs: 1_800_000 }))}` };
  } catch (e) {
    // A violation fails the job; a budget or time-limit error leaves it unchecked at these bounds (not a pass).
    return { ok: false, line: `${e instanceof Violation ? "FAIL" : "UNCHECKED"} ${label}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Runs one seeded bug: the unmutated model passes at its bounds, and the seed is caught for its reason (or passes). */
export function runSeeded(name: Bug): { ok: boolean; line: string; trace?: string[] } {
  const seed = SEEDED.find((x) => x.bug === name);
  if (!seed) throw new Error(`no seeded bug ${JSON.stringify(name)}`);
  const { bug, scenario, bounds, expect, why = "", baseline = bounds } = seed;
  try {
    // The correct model at the seed's bounds can be much larger than the seed's run, which stops at the first
    // violation, so the baseline gets a job's time limit.
    check(reservationModel(scenario, baseline), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 900_000 });
  } catch (e) {
    return { ok: false, line: `BASELINE FAILS for ${bug}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}` };
  }
  const t0 = performance.now();
  try {
    check(reservationModel(scenario, bounds, bug), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 60_000 });
    return expect === "passes" ? { ok: true, line: `passes ${bug} (${scenario}) in ${Math.round(performance.now() - t0)} ms, as expected` } : { ok: false, line: `NOT CAUGHT ${bug}` };
  } catch (e) {
    // A budget or time-limit error is not a catch: report it as such, not as a found bug.
    if (!(e instanceof Violation)) return { ok: false, line: `INCONCLUSIVE ${bug}: ${e instanceof Error ? e.message : String(e)}` };
    if (expect === "passes") return { ok: false, line: `UNEXPECTED VIOLATION ${bug}: ${e.property.split("\n")[0]}` };
    if (!e.property.startsWith(why)) return { ok: false, line: `WRONG REASON ${bug}: expected ${why}, got ${e.property.split("\n")[0]}` };
    return { ok: true, line: `caught ${bug} (${scenario}) in ${Math.round(performance.now() - t0)} ms: ${e.property.split("\n")[0]} [trace of ${e.trace.length - 1} steps]`, trace: e.trace };
  }
}

const main = () => {
  const g = globalThis as unknown as { process: { exitCode?: number; argv: string[]; env: Record<string, string | undefined> } };
  const proc = g.process;
  const parsed = parseArgs(proc.argv.slice(2), JOBS.map((j) => j.label), SEEDED.map((b) => b.bug));
  if (typeof parsed === "string") {
    console.error(`${parsed}\nusage: bun <model>.ts [--job <label>] | --seeded [--job <bug>]`);
    proc.exitCode = 2;
    return;
  }
  const { seeded: seededOnly, only } = parsed;
  // Counts the checks that ran: a run that checked nothing must not exit 0, whatever the arguments were.
  let ran = 0;
  const report = (r: { ok: boolean; line: string; trace?: string[] }) => {
    ran++;
    console.log(r.line);
    if (r.trace && proc.env.SHOW_TRACES) console.log(r.trace.join("\n"));
    if (!r.ok) proc.exitCode = 1;
  };
  if (!seededOnly) for (const { label } of JOBS) if (only === undefined || label === only) report(runJob(label));
  if (seededOnly || only === undefined) for (const { bug } of SEEDED) if (only === undefined || bug === only) report(runSeeded(bug));
  if (ran === 0) {
    console.error("nothing ran");
    proc.exitCode = 1;
  }
};

if ((import.meta as unknown as { main?: boolean }).main) main();
