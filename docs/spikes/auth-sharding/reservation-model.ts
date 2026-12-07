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
// Run: `bun docs/spikes/auth-sharding/reservation-model.ts [--seeded | --job <label>]` (prints each job's statistics
// and each seeded bug's counterexample; exits non-zero if a correct job fails or a seeded bug is not caught). Run one
// job per heavy-lock acquisition (AGENTS.md): `--job` selects it.

import { check, formatStats, Violation, type Model, type Step } from "../../../packages/runtime/test/directory-model/checker.ts";

type Ph = 0 | 1 | 2 | 3; // idle, reserving, granted (transaction running), conflicted
type MsgT = "reserve" | "grant" | "conflict" | "confirm" | "cancel" | "release" | "query" | "held" | "free";
/** r: the request id; b: the binding id the row would hold (= r, except in the old-protocol seeded bugs). */
interface Msg { t: MsgT; h: number; r: number; b: number }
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
}
/** `seen`: D's tombstone set for K, every request id it has answered (kept when the entry is cleared). */
interface Dir { st: 0 | 1 | 2; home: number; req: number; ver: number; disputed: boolean; seen: number[] }
interface State { dir: Dir; homes: [Home, Home]; net: Msg[]; losses: number; dups: number; crashes: number }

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
  | "binding-bumped-by-update"; // review A9: an unrelated profile update bumps the row version the query compares

export interface Bounds { createsA: number; createsB: number; tries: number; losses: number; dups: number; crashes: number }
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
  { scenario: "remote", label: "remote 2/1/2 dup", bounds: { createsA: 2, createsB: 1, tries: 2, losses: 0, dups: 1, crashes: 0 } },
  // Symmetric bounds: A and B are interchangeable in "remote", and the canonical form orders them.
  { scenario: "remote", label: "remote 2/2/1 dup", bounds: { createsA: 2, createsB: 2, tries: 1, losses: 0, dups: 1, crashes: 0 } },
  // The same class with no competitor: A's re-create conflicts with its own old entry until the release lands, so it
  // retries, and a duplicate of any message can arrive late. Kept small so it fits when "remote 2/1/2 dup" does not.
  { scenario: "remote", label: "remote 2/0/2 dup", bounds: { createsA: 2, createsB: 0, tries: 2, losses: 0, dups: 1, crashes: 0 } },
  { scenario: "remote", label: "remote 2/0/2 all", bounds: { createsA: 2, createsB: 0, tries: 2, ...ALL } },
];

const A = 0;
const B = 1;
const name = (h: number) => (h === A ? "A" : "B");
const reqId = (h: number, n: number) => (h + 1) * 10 + n; // A: 11.., B: 21..
const swapId = (x: number) => (x >= 20 ? x - 10 : x >= 10 ? x + 10 : x);
const clone = (s: State): State => JSON.parse(JSON.stringify(s)) as State;
const grantOf = (h: Home, r: number) => h.grants.find(([x]) => x === r)?.[1];
const setGrant = (h: Home, r: number, g: "g" | "f" | "u") => {
  const i = h.grants.findIndex(([x]) => x === r);
  if (i >= 0) h.grants[i] = [r, g];
  else h.grants.push([r, g]);
};
const msgKey = (m: Msg) => `${m.t}:${m.h}:${m.r}:${m.b}`;
const inFlight = (s: State, p: (m: Msg) => boolean) => s.net.some(p);
const cleared = (d: Dir): Dir => ({ st: 0, home: 0, req: 0, ver: 0, disputed: false, seen: d.seen });
const addSeen = (d: Dir, r: number) => {
  if (!d.seen.includes(r)) d.seen = [...d.seen, r].sort((x, y) => x - y);
};

export function reservationModel(scenario: Scenario, bounds: Bounds = S_BOUNDS, bug?: Bug): Model<State> {
  const colo = scenario === "colo";
  const maxCreates = [bounds.createsA, bounds.createsB];
  const oldProtocol = bug === "reservation-in-transaction";
  // Symmetry reduction: only where A and B are interchangeable (remote, equal bounds) and for the correct protocol
  // (seeded runs keep their traces readable: a trace shows canonical states, which a swap would relabel).
  const symmetric = !colo && bounds.createsA === bounds.createsB && !bug;

  /** The binding id a new request of h would commit. */
  const bindingOf = (x: Home, r: number) => (oldProtocol ? x.creates : bug === "binding-restarts-per-row" ? 1 : r);

  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    const push = (label: string, actor: string, kind: "progress" | "fault", next: State) => out.push({ label, actor, chans: ["*"], kind, next });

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
          n.net.push({ t: "reserve", h, r: x.r, b: x.b });
          push(`${name(h)} reserves r${x.r} (create ${x.creates}, before its transaction)`, name(h), "progress", n);
        } else {
          // Co-located: the entry and the row in one local transaction.
          const r = fresh(x);
          const free = bug === "colo-checks-row-only" ? true : n.dir.st === 0;
          if (free) {
            n.dir = { st: 2, home: h, req: r, ver: r, disputed: false, seen: n.dir.seen };
            x.row = r;
            push(`${name(h)} creates b${r} locally (entry + row, one transaction)`, name(h), "progress", n);
          } else {
            // A conflict: the user sees "already exists"; mark an active entry disputed so D asks its holder.
            if (n.dir.home !== h && n.dir.st === 2) n.dir.disputed = true;
            push(`${name(h)} create refused locally (entry held by ${name(n.dir.home)})`, name(h), "progress", n);
          }
        }
      }
      // Resend a reserve whose exchange was lost.
      if (me.ph === 1 && !inFlight(s, (m) => m.r === me.r && (m.t === "reserve" || m.t === "grant" || m.t === "conflict"))) {
        const n = clone(s);
        n.net.push({ t: "reserve", h, r: me.r, b: me.b });
        push(`${name(h)} re-sends reserve r${me.r}`, name(h), "progress", n);
      }
      // After a conflict (or a stale answer): retry with a NEW request id, or give up.
      if (me.ph === 3) {
        const g = clone(s);
        g.homes[h]!.ph = 0;
        push(`${name(h)} gives up (already exists, or AUTH_BUSY after a stale answer)`, name(h), "progress", g);
        if (me.tries < bounds.tries) {
          const n = clone(s);
          const x = n.homes[h]!;
          x.tries++;
          x.ph = 1;
          x.r = fresh(x);
          x.b = bindingOf(x, x.r);
          n.net.push({ t: "reserve", h, r: x.r, b: x.b });
          push(`${name(h)} retries with reserve r${x.r}`, name(h), "progress", n);
        }
      }
      // The transaction: commit (needs grant r recorded and unfenced), or abort for any reason.
      if (me.ph === 2) {
        const ok = bug === "commit-without-grant" ? true : grantOf(me, me.r) === "g";
        if (ok && me.row === 0) {
          const n = clone(s);
          const x = n.homes[h]!;
          x.row = x.b;
          setGrant(x, x.r, "u");
          x.outbox.push({ t: "confirm", h, r: x.r, b: x.b });
          x.ph = 0;
          push(`${name(h)} commits b${x.b} (r${x.r})`, name(h), "progress", n);
        }
        // Abort: a hook throws, another key's reservation failed, the grant was fenced, ... The rollback leaves the
        // row unchanged; after it, outside the transaction, the home fences its grant and writes cancel(r).
        const a = clone(s);
        const y = a.homes[h]!;
        y.ph = 0;
        if (oldProtocol) {
          // Revision 1: the grant row and the id counter were written inside the transaction and roll back with it.
          y.grants = y.grants.filter(([x]) => x !== me.r);
          y.reuse = me.r;
          push(`${name(h)} transaction for r${me.r} aborts (grant and id counter roll back)`, name(h), "progress", a);
        } else {
          if (bug !== "abort-without-cancel") {
            if (grantOf(y, me.r) !== "u") setGrant(y, me.r, "f");
            y.outbox.push({ t: "cancel", h, r: me.r, b: me.b });
          }
          push(`${name(h)} transaction for r${me.r} aborts; fences r${me.r}, writes cancel`, name(h), "progress", a);
        }
      }
      // An unrelated profile update (name, image). The binding is separate from it; in seeded bug A9 the query compares
      // a row version that every update bumps.
      if (bug === "binding-bumped-by-update" && me.ph === 0 && me.row !== 0 && !me.bumped) {
        const n = clone(s);
        n.homes[h]!.bumped = true; // the binding is unchanged; the row version the bug's query compares is not
        push(`${name(h)} updates its profile (row version bumped)`, name(h), "progress", n);
      }
      // Delete the row (user deleted, or its email changed).
      if (me.ph === 0 && me.row !== 0) {
        const n = clone(s);
        const x = n.homes[h]!;
        const b = x.row;
        x.row = 0;
        if (remote) {
          if (bug !== "delete-without-release") x.outbox.push({ t: "release", h, r: 0, b });
          push(`${name(h)} deletes b${b}`, name(h), "progress", n);
        } else {
          if (bug !== "delete-without-release" && n.dir.home === h && n.dir.ver === b) n.dir = cleared(n.dir);
          push(`${name(h)} deletes b${b} and its entry locally`, name(h), "progress", n);
        }
      }
      // Deliver an outbox row (at-least-once: a lost message returns to the outbox).
      for (let i = 0; i < me.outbox.length; i++) {
        const n = clone(s);
        const [m] = n.homes[h]!.outbox.splice(i, 1);
        n.net.push(m!);
        push(`${name(h)} sends ${m!.t} r${m!.r} b${m!.b}`, name(h), "progress", n);
      }
      // Crash: the in-memory request is lost; SQLite (row, grants, outbox) is kept. A crash during the transaction
      // is an abort without the fence and the cancel: D's timeout check cleans up.
      if (s.crashes < bounds.crashes && me.ph !== 0) {
        const n = clone(s);
        n.homes[h]!.ph = 0;
        n.crashes++;
        push(`${name(h)} crashes`, name(h), "fault", n);
      }
    }

    // D's check of a pending entry (a timeout, at any time) or a disputed active one.
    if ((s.dir.st === 1 || (s.dir.st === 2 && s.dir.disputed)) && !inFlight(s, (m) => (m.t === "query" || m.t === "held" || m.t === "free") && m.h === s.dir.home)) {
      if (s.dir.st === 1 && bug === "gc-without-asking") {
        const n = clone(s);
        n.dir = cleared(n.dir);
        push(`D frees pending r${s.dir.req} on timeout`, "D", "progress", n);
      } else {
        const n = clone(s);
        n.net.push({ t: "query", h: s.dir.home, r: s.dir.req, b: s.dir.ver });
        push(`D asks ${name(s.dir.home)} about r${s.dir.req} b${s.dir.ver}`, "D", "progress", n);
      }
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
          } else if (bug !== "reserve-without-tombstone" && d.seen.includes(m.r)) {
            // Stale: D already answered this request (granted then cleared, or refused). The set is not changed.
            n.net.push({ t: "conflict", h: m.h, r: m.r, b: m.b });
            label = `D refuses stale reserve r${m.r} (${name(m.h)})`;
          } else {
            addSeen(d, m.r);
            if (d.st === 0 || bug === "takeover-without-asking") {
              n.dir = { st: 1, home: m.h, req: m.r, ver: m.b, disputed: false, seen: d.seen };
              n.net.push({ t: "grant", h: m.h, r: m.r, b: m.b });
            } else {
              if (d.st === 2) d.disputed = true; // a pending entry is asked only on its timeout
              n.net.push({ t: "conflict", h: m.h, r: m.r, b: m.b });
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
          if (home.ph === 1 && home.r === m.r) home.ph = 3;
          break;
        case "confirm":
          if (d.st === 1 && d.home === m.h && (bug === "confirm-without-request" || d.req === m.r)) n.dir = { ...d, st: 2 };
          else if (bug === "confirm-without-request" && d.st === 0) n.dir = { st: 2, home: m.h, req: m.r, ver: m.b, disputed: false, seen: d.seen };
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
          if (home.row !== 0 && home.row === m.b && !bumped) n.net.push({ t: "held", h: m.h, r: m.r, b: m.b });
          else {
            if (bug !== "free-without-fence" && grantOf(home, m.r) !== "u") setGrant(home, m.r, "f");
            n.net.push({ t: "free", h: m.h, r: m.r, b: m.b });
          }
          label = `${name(m.h)} answers query r${m.r} b${m.b}`;
          break;
        }
        case "held":
          if (d.st !== 0 && d.home === m.h && d.ver === m.b) n.dir = { ...d, st: 2, disputed: false };
          break;
        case "free":
          // The query names the entry's own (req, binding): a free for an older entry is ignored.
          if (d.st !== 0 && d.home === m.h && d.ver === m.b && d.req === m.r) n.dir = cleared(d);
          break;
      }
      push(label, "net", "progress", n);
      if (s.losses < bounds.losses) {
        const l = clone(s);
        l.net.splice(i, 1);
        l.losses++;
        // An outbox row that was lost goes back to its outbox (the sender retries until it is applied).
        if (m.t === "confirm" || m.t === "release" || m.t === "cancel") l.homes[m.h]!.outbox.push(m);
        push(`lose ${m.t} r${m.r} b${m.b}`, "net", "fault", l);
      }
      if (s.dups < bounds.dups) {
        const u = clone(s);
        u.net.push({ ...m });
        u.dups++;
        push(`duplicate ${m.t} r${m.r} b${m.b}`, "net", "fault", u);
      }
    }
    // A quiescent state stutters (so it is not a deadlock).
    if (out.every((x) => x.kind === "fault") && quiescent(s)) push("quiescent", "-", "progress", s);
    return out;
  };

  const quiescent = (s: State) =>
    s.net.length === 0 && s.homes.every((h) => h.outbox.length === 0 && h.ph === 0) && s.dir.st !== 1 && !s.dir.disputed;

  const norm = (s: State): State => ({
    ...s,
    net: [...s.net].sort((x, y) => msgKey(x).localeCompare(msgKey(y))),
    homes: s.homes.map((h) => ({
      ...h,
      grants: [...h.grants].sort((x, y) => x[0] - y[0] || x[1].localeCompare(y[1])),
      outbox: [...h.outbox].sort((x, y) => msgKey(x).localeCompare(msgKey(y))),
    })) as [Home, Home],
  });
  const swap = (s: State): State => {
    const sm = (m: Msg): Msg => ({ ...m, h: 1 - m.h, r: swapId(m.r), b: swapId(m.b) });
    const sh = (h: Home): Home => ({ ...h, row: swapId(h.row), r: swapId(h.r), b: swapId(h.b), grants: h.grants.map(([r, g]) => [swapId(r), g] as [number, "g" | "f" | "u"]), outbox: h.outbox.map(sm) });
    const d = s.dir;
    return {
      ...s,
      dir: { ...d, home: d.st === 0 ? 0 : 1 - d.home, req: swapId(d.req), ver: swapId(d.ver), seen: d.seen.map(swapId).sort((x, y) => x - y) },
      homes: [sh(s.homes[1]), sh(s.homes[0])],
      net: s.net.map(sm),
    };
  };
  const enc = new TextEncoder();
  const canonical = (s: State) => {
    const a = JSON.stringify(norm(s));
    if (!symmetric) return { bytes: enc.encode(a), rename: (l: string) => l };
    const b = JSON.stringify(norm(swap(s)));
    return { bytes: enc.encode(a <= b ? a : b), rename: (l: string) => l };
  };

  const home0 = (): Home => ({ row: 0, ph: 0, r: 0, b: 0, att: 0, tries: 0, creates: 0, reuse: 0, bumped: false, grants: [], outbox: [] });
  return {
    name: `reservation:${scenario}${bug ? `:${bug}` : ""}`,
    initial: () => [{ dir: { st: 0, home: 0, req: 0, ver: 0, disputed: false, seen: [] }, homes: [home0(), home0()], net: [], losses: 0, dups: 0, crashes: 0 }],
    steps,
    canonical,
    decode: (b) => JSON.parse(new TextDecoder().decode(b)) as State,
    show: (s) => {
      const d = s.dir.st === 0 ? "none" : `${s.dir.st === 1 ? "pending" : "active"}(${name(s.dir.home)} r${s.dir.req} b${s.dir.ver}${s.dir.disputed ? " disputed" : ""})`;
      const h = (x: Home, i: number) => `${name(i)}{row ${x.row ? `b${x.row}` : "-"} ph ${["idle", "reserving", "granted", "conflicted"][x.ph]} r${x.r} grants ${x.grants.map(([r, g]) => `r${r}:${g}`).join(",") || "-"} outbox ${x.outbox.map((m) => `${m.t}r${m.r}b${m.b}`).join(",") || "-"}}`;
      return `D:${d} seen[${s.dir.seen.join(",")}] ${s.homes.map(h).join(" ")} net[${s.net.map(msgKey).join(" ")}]`;
    },
    invariant: (s) => {
      const holders = s.homes.filter((h) => h.row !== 0).length;
      if (holders > 1) return "U1 violated: two homes hold K";
      for (const i of [A, B]) {
        const h = s.homes[i]!;
        if (h.row !== 0 && !(s.dir.st !== 0 && s.dir.home === i && s.dir.ver === h.row)) return `U2 violated: ${name(i)} holds K b${h.row} but the entry does not name it`;
      }
      return null;
    },
    goal: (s) => {
      if (!quiescent(s)) return false;
      // U3: a quiescent state is consistent (otherwise it is not a goal, and the liveness pass reports a deadlock).
      const holder = s.homes.findIndex((h) => h.row !== 0);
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
export const SEEDED: Array<{ bug: Bug; scenario: Scenario; bounds: Bounds; expect: "caught" | "passes" }> = [
  { bug: "gc-without-asking", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught" },
  { bug: "free-without-fence", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught" },
  { bug: "release-without-binding", scenario: "remote", bounds: { createsA: 2, createsB: 1, tries: 2, losses: 0, dups: 1, crashes: 0 }, expect: "caught" },
  { bug: "commit-without-grant", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught" },
  { bug: "confirm-without-request", scenario: "remote", bounds: { createsA: 2, createsB: 0, tries: 1, ...NO_FAULTS }, expect: "caught" },
  { bug: "takeover-without-asking", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught" },
  { bug: "delete-without-release", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, ...NO_FAULTS }, expect: "caught" },
  { bug: "colo-checks-row-only", scenario: "colo", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "caught" },
  { bug: "reserve-without-tombstone", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, losses: 0, dups: 1, crashes: 0 }, expect: "caught" },
  { bug: "reservation-in-transaction", scenario: "remote", bounds: { createsA: 1, createsB: 2, tries: 1, ...NO_FAULTS }, expect: "caught" },
  { bug: "binding-restarts-per-row", scenario: "remote", bounds: { createsA: 2, createsB: 0, tries: 2, ...NO_FAULTS }, expect: "caught" },
  { bug: "binding-bumped-by-update", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 2, ...NO_FAULTS }, expect: "caught" },
  // Not a bug: without the cancel, D's timeout query still clears the entry. The run must pass (the cancel only saves
  // the 30 s a same-home retry would otherwise wait, review A14).
  { bug: "abort-without-cancel", scenario: "remote", bounds: { createsA: 2, createsB: 1, tries: 1, ...NO_FAULTS }, expect: "passes" },
];

const main = () => {
  const g = globalThis as unknown as { process: { exitCode?: number; argv: string[]; env: Record<string, string | undefined> } };
  const proc = g.process;
  const argv = proc.argv;
  const BUDGET = 5_000_000;
  const seededOnly = argv.includes("--seeded");
  const jobArg = argv.indexOf("--job") >= 0 ? argv[argv.indexOf("--job") + 1] : undefined;
  if (!seededOnly) {
    for (const { scenario, label, bounds } of JOBS) {
      if (jobArg !== undefined && label !== jobArg) continue;
      try {
        console.log(`${label}: ${formatStats(check(reservationModel(scenario, bounds), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 900_000 }))}`);
      } catch (e) {
        // A violation fails the job; a budget or time-limit error leaves it unchecked at these bounds (not a pass).
        const what = e instanceof Violation ? "FAIL" : "UNCHECKED";
        console.log(`${what} ${label}: ${e instanceof Error ? e.message : String(e)}`);
        proc.exitCode = 1;
      }
    }
  }
  if (jobArg !== undefined) return;
  for (const { bug, scenario, bounds, expect } of SEEDED) {
    const t0 = performance.now();
    try {
      check(reservationModel(scenario, bounds, bug), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 60_000 });
      if (expect === "passes") console.log(`passes ${bug} (${scenario}) in ${Math.round(performance.now() - t0)} ms, as expected`);
      else {
        console.log(`NOT CAUGHT ${bug}`);
        proc.exitCode = 1;
      }
    } catch (e) {
      if (!(e instanceof Violation)) {
        // A budget or time-limit error is not a catch: report it as such, not as a found bug.
        console.log(`INCONCLUSIVE ${bug}: ${e instanceof Error ? e.message : String(e)}`);
        proc.exitCode = 1;
        continue;
      }
      if (expect === "passes") {
        console.log(`UNEXPECTED VIOLATION ${bug}: ${e.property.split("\n")[0]}`);
        proc.exitCode = 1;
        continue;
      }
      console.log(`caught ${bug} (${scenario}) in ${Math.round(performance.now() - t0)} ms: ${e.property.split("\n")[0]} [trace of ${e.trace.length - 1} steps]`);
      if (proc.env.SHOW_TRACES) console.log(e.trace.join("\n"));
    }
  }
};

if ((import.meta as unknown as { main?: boolean }).main) main();
