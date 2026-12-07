// Model check of the sharded-Auth uniqueness directory (docs/design/auth-sharding.md §5): the reservation protocol
// that keeps a globally unique key (an email, a username, an OAuth account key...) held by at most one Auth shard.
//
// One key K. Its directory entry lives in the Auth shard D = bucketOf(K, N). Two homes, A and B, each an Auth shard
// that may commit a row holding K (a user with that email). In the "colo" scenario A is D itself (the common case:
// a user signs up on the shard that holds its email's entry, so the entry and the row commit in one transaction);
// in "remote" D is a third shard. B always goes through the remote protocol:
//
//   reserve(h, r, v) → D          D: entry none → pending(h, r, v), reply grant; else reply conflict (and mark the
//                                  entry disputed, so D asks its holder whether it still holds it)
//                                  A reserve older than D's high-water mark for (K, h), or equal to it once its entry
//                                  is gone, is stale: reply conflict, change nothing (request ids increase per home)
//   grant(r) → h                   h: records grant r (unless r is fenced), then its transaction may commit
//   commit (local transaction)     h: only with a recorded, unfenced grant: row := v, outbox += confirm(r, v)
//   confirm(h, r, v) → D           D: pending(h, r) → active
//   delete (local transaction)     h: row := none, outbox += release(v)
//   release(h, v) → D              D: entry of h with version v → none
//   query(r, v) → h  (D's check)   D asks the holder of a pending (timed out) or disputed entry; h answers in one atomic
//                                  step: held when its row has version v; otherwise it FENCES r (so a transaction that
//                                  has not committed yet can never commit with it) and answers free
//   held / free → D                D: held → active; free → entry cleared if it is still the one asked about
//
// The Auth DO serializes RPCs with its own transactions (auth-refresh.md D-b7), so "answer and fence" and "commit"
// are atomic steps that cannot interleave. Every message can be lost (a fault: the sender's retry re-sends it) or
// duplicated (a fault); a home can crash (its in-memory request state is lost, its SQLite is kept).
//
// Properties, in every reachable state:
//   U1  at most one home holds K;
//   U2  a home that holds K with version v is named by the entry: (home, ver) = (h, v), pending or active;
// and liveness (the checker's F12 pass): from every non-quiescent state the progress steps (faults excluded) reach a
// quiescent state without a cycle, and a quiescent state is consistent:
//   U3  no messages, no outbox rows, no request in flight, no pending or disputed entry, and the entry is active
//       exactly when its home holds K with that version (no orphaned reservation, no unregistered row).
//
// Run: `bun docs/spikes/auth-sharding/reservation-model.ts` (prints each job's statistics and each seeded bug's
// counterexample; exits non-zero if a correct job fails or a seeded bug is not caught).

import { check, formatStats, Violation, type Model, type Step } from "../../../packages/runtime/test/directory-model/checker.ts";

type Ph = 0 | 1 | 2 | 3; // idle, reserving, granted, conflicted
type MsgT = "reserve" | "grant" | "conflict" | "confirm" | "release" | "query" | "held" | "free";
interface Msg { t: MsgT; h: number; r: number; v: number }
interface Home {
  row: number; // 0 = holds nothing, else the version of the row holding K
  ph: Ph;
  r: number; // current request id (0 = none)
  v: number; // version the current request would commit
  tries: number; // reserve attempts of the current create
  creates: number; // creates started (bounded)
  grants: Array<[number, "g" | "f" | "u"]>; // durable: granted, fenced, used
  outbox: Msg[]; // durable: confirm / release rows written in the same transaction as the row change
}
// `seen` is D's per-key high-water mark of request ids per home, kept when the entry is cleared (a tombstone).
interface Dir { st: 0 | 1 | 2; home: number; req: number; ver: number; disputed: boolean; seen: [number, number] }
interface State { dir: Dir; homes: [Home, Home]; net: Msg[]; losses: number; dups: number; crashes: number }

export type Scenario = "colo" | "remote";
export type Bug =
  | "gc-without-asking" // D frees a pending entry on timeout without asking its home
  | "free-without-fence" // the home answers free without fencing the request
  | "release-without-version" // D clears the entry on any release from its home, whatever the version
  | "commit-without-grant" // the home's transaction commits without checking the recorded grant
  | "confirm-without-request" // D activates the entry on a confirm whatever request it names
  | "takeover-without-asking" // D replaces a conflicting entry instead of asking its holder
  | "delete-without-release" // the home deletes its row without writing the release row
  | "colo-checks-row-only" // the co-located create checks the local user table, not the entry
  | "reserve-without-high-water"; // D grants any reserve that finds no entry, even one older than a request it finished

export interface Bounds { createsA: number; createsB: number; tries: number; losses: number; dups: number; crashes: number }
// The target bounds. Both scenarios exceed the 5M-state budget at them, so the run checks the JOBS below instead: every
// job keeps two of the three dimensions at 2 with all three faults, or all dimensions at 2 with two of the faults
// (design note §5.4 lists which fit and their numbers).
export const S_BOUNDS: Bounds = { createsA: 2, createsB: 2, tries: 2, losses: 1, dups: 1, crashes: 1 };
const ALL = { losses: 1, dups: 1, crashes: 1 };
export const JOBS: Array<{ scenario: Scenario; label: string; bounds: Bounds }> = [
  { scenario: "colo", label: "2/2/2 loss+crash", bounds: { createsA: 2, createsB: 2, tries: 2, losses: 1, dups: 0, crashes: 1 } },
  { scenario: "colo", label: "2/2/2 dup+crash", bounds: { createsA: 2, createsB: 2, tries: 2, losses: 0, dups: 1, crashes: 1 } },
  { scenario: "colo", label: "2/2/2 loss+dup", bounds: { createsA: 2, createsB: 2, tries: 2, losses: 1, dups: 1, crashes: 0 } },
  { scenario: "colo", label: "2/1/2 all faults", bounds: { createsA: 2, createsB: 1, tries: 2, ...ALL } },
  { scenario: "colo", label: "1/2/2 all faults", bounds: { createsA: 1, createsB: 2, tries: 2, ...ALL } },
  { scenario: "colo", label: "2/2/1 all faults", bounds: { createsA: 2, createsB: 2, tries: 1, ...ALL } },
  { scenario: "remote", label: "1/1/2 all faults", bounds: { createsA: 1, createsB: 1, tries: 2, ...ALL } },
  // A and B are symmetric in "remote", so 2/1/1 also stands for 1/2/1 (measured: the same 3,599,466 states).
  { scenario: "remote", label: "2/1/1 all faults", bounds: { createsA: 2, createsB: 1, tries: 1, ...ALL } },
  { scenario: "remote", label: "2/1/2 loss+crash", bounds: { createsA: 2, createsB: 1, tries: 2, losses: 1, dups: 0, crashes: 1 } },
];

const A = 0;
const B = 1;
const name = (h: number) => (h === A ? "A" : "B");
const reqId = (h: number, n: number) => (h + 1) * 10 + n;
const clone = (s: State): State => JSON.parse(JSON.stringify(s)) as State;
const grantOf = (h: Home, r: number) => h.grants.find(([x]) => x === r)?.[1];
const setGrant = (h: Home, r: number, g: "g" | "f" | "u") => {
  const i = h.grants.findIndex(([x]) => x === r);
  if (i >= 0) h.grants[i] = [r, g];
  else h.grants.push([r, g]);
};
const msgKey = (m: Msg) => `${m.t}:${m.h}:${m.r}:${m.v}`;
const inFlight = (s: State, p: (m: Msg) => boolean) => s.net.some(p);
const cleared = (d: Dir): Dir => ({ st: 0, home: 0, req: 0, ver: 0, disputed: false, seen: d.seen });

export function reservationModel(scenario: Scenario, bounds: Bounds = S_BOUNDS, bug?: Bug): Model<State> {
  const colo = scenario === "colo";
  const maxCreates = [bounds.createsA, bounds.createsB];

  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    const push = (label: string, actor: string, kind: "progress" | "fault", next: State) => out.push({ label, actor, chans: ["*"], kind, next });

    for (const h of [A, B]) {
      const me = s.homes[h]!;
      const remote = !(colo && h === A);
      // Start a create (the request that would insert a user with K).
      if (me.ph === 0 && me.row === 0 && me.creates < maxCreates[h]!) {
        const n = clone(s);
        const x = n.homes[h]!;
        x.creates++;
        x.v = x.creates;
        x.tries = 0;
        if (remote) {
          x.ph = 1;
          x.tries = 1;
          x.r = reqId(h, x.creates * 2 - 1);
          n.net.push({ t: "reserve", h, r: x.r, v: x.v });
          push(`${name(h)} starts create v${x.v}`, name(h), "progress", n);
        } else {
          // Co-located: the entry and the row in one local transaction.
          const free = bug === "colo-checks-row-only" ? true : n.dir.st === 0;
          if (free) {
            n.dir = { st: 2, home: h, req: 0, ver: x.v, disputed: false, seen: n.dir.seen };
            x.row = x.v;
            push(`${name(h)} creates v${x.v} locally (entry + row, one transaction)`, name(h), "progress", n);
          } else {
            // A conflict: the user sees "already exists"; mark the entry disputed so D asks its holder.
            if (n.dir.home !== h) n.dir.disputed = true;
            push(`${name(h)} create v${x.v} refused locally (entry held by ${name(n.dir.home)})`, name(h), "progress", n);
          }
        }
      }
      // Resend a reserve whose exchange was lost.
      if (me.ph === 1 && !inFlight(s, (m) => m.r === me.r && (m.t === "reserve" || m.t === "grant" || m.t === "conflict"))) {
        const n = clone(s);
        n.net.push({ t: "reserve", h, r: me.r, v: me.v });
        push(`${name(h)} re-sends reserve r${me.r}`, name(h), "progress", n);
      }
      // After a conflict: retry with a new request, or give up (the user saw "already exists").
      if (me.ph === 3) {
        const g = clone(s);
        g.homes[h]!.ph = 0;
        push(`${name(h)} gives up (already exists)`, name(h), "progress", g);
        if (me.tries < bounds.tries) {
          const n = clone(s);
          const x = n.homes[h]!;
          x.tries++;
          x.ph = 1;
          x.r = reqId(h, x.creates * 2);
          n.net.push({ t: "reserve", h, r: x.r, v: x.v });
          push(`${name(h)} retries reserve r${x.r}`, name(h), "progress", n);
        }
      }
      // Commit the transaction that inserts the row (needs a recorded, unfenced grant), or abort it.
      if (me.ph === 2) {
        const n = clone(s);
        const x = n.homes[h]!;
        const ok = bug === "commit-without-grant" ? true : grantOf(x, x.r) === "g";
        if (ok && x.row === 0) {
          x.row = x.v;
          setGrant(x, x.r, "u");
          x.outbox.push({ t: "confirm", h, r: x.r, v: x.v });
          x.ph = 0;
          push(`${name(h)} commits row v${x.v} (r${x.r})`, name(h), "progress", n);
        } else {
          x.ph = 0;
          push(`${name(h)} transaction for r${x.r} aborts (grant fenced)`, name(h), "progress", n);
        }
        const a = clone(s);
        a.homes[h]!.ph = 0;
        push(`${name(h)} transaction for r${me.r} fails for another reason`, name(h), "progress", a);
      }
      // Delete the row (user deleted, or its email changed).
      if (me.ph === 0 && me.row !== 0) {
        const n = clone(s);
        const x = n.homes[h]!;
        const v = x.row;
        x.row = 0;
        if (remote) {
          if (bug !== "delete-without-release") x.outbox.push({ t: "release", h, r: 0, v });
          push(`${name(h)} deletes row v${v}`, name(h), "progress", n);
        } else {
          // Co-located: the entry goes in the same transaction.
          if (bug !== "delete-without-release" && n.dir.home === h && n.dir.ver === v) n.dir = cleared(n.dir);
          push(`${name(h)} deletes row v${v} and its entry locally`, name(h), "progress", n);
        }
      }
      // Deliver an outbox row (at-least-once: a lost message returns to the outbox).
      for (let i = 0; i < me.outbox.length; i++) {
        const n = clone(s);
        const [m] = n.homes[h]!.outbox.splice(i, 1);
        n.net.push(m!);
        push(`${name(h)} sends ${m!.t} v${m!.v}`, name(h), "progress", n);
      }
      // Crash: the in-memory request is lost; SQLite (row, grants, outbox) is kept.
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
        n.net.push({ t: "query", h: s.dir.home, r: s.dir.req, v: s.dir.ver });
        push(`D asks ${name(s.dir.home)} about r${s.dir.req} v${s.dir.ver}`, "D", "progress", n);
      }
    }

    // Deliveries (the network is a multiset: any order).
    const seen = new Set<string>();
    for (let i = 0; i < s.net.length; i++) {
      const m = s.net[i]!;
      const k = msgKey(m);
      if (seen.has(k)) continue;
      seen.add(k);
      const n = clone(s);
      n.net.splice(i, 1);
      const d = n.dir;
      const home = n.homes[m.h]!;
      let label = `deliver ${m.t} r${m.r} v${m.v} (${name(m.h)})`;
      switch (m.t) {
        case "reserve": {
          // A reserve from h older than the newest one D has seen from h for this key, or equal to it once its entry
          // is gone (released, or cleared by a "free" that fenced it), is stale: D answers conflict and changes
          // nothing, and a home still waiting on it starts a new request. Without the mark, a duplicated reserve that
          // arrives after its key was released re-creates a pending entry that a late confirm then activates.
          const hw = bug === "reserve-without-high-water" ? -1 : d.seen[m.h]!;
          if (d.st !== 0 && d.home === m.h && d.req === m.r) {
            n.net.push({ t: "grant", h: m.h, r: m.r, v: m.v }); // a duplicate reserve of the entry's own request
          } else if (m.r < hw || (m.r === hw && d.st === 0)) {
            n.net.push({ t: "conflict", h: m.h, r: m.r, v: m.v });
            label = `D refuses stale reserve r${m.r} (${name(m.h)})`;
          } else if (d.st === 0) {
            if (m.r > d.seen[m.h]!) d.seen[m.h] = m.r;
            n.dir = { st: 1, home: m.h, req: m.r, ver: m.v, disputed: false, seen: d.seen };
            n.net.push({ t: "grant", h: m.h, r: m.r, v: m.v });
          } else if (bug === "takeover-without-asking") {
            if (m.r > d.seen[m.h]!) d.seen[m.h] = m.r;
            n.dir = { st: 1, home: m.h, req: m.r, ver: m.v, disputed: false, seen: d.seen };
            n.net.push({ t: "grant", h: m.h, r: m.r, v: m.v });
          } else {
            if (m.r > d.seen[m.h]!) d.seen[m.h] = m.r;
            d.disputed = d.st === 2 ? true : d.disputed;
            n.net.push({ t: "conflict", h: m.h, r: m.r, v: m.v });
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
          else if (bug === "confirm-without-request" && d.st === 0) n.dir = { st: 2, home: m.h, req: m.r, ver: m.v, disputed: false, seen: d.seen };
          break;
        case "release":
          if (d.st !== 0 && d.home === m.h && (bug === "release-without-version" || d.ver === m.v)) n.dir = cleared(d);
          break;
        case "query": {
          // The home's answer is one atomic step, serialized with its transactions (D-b7).
          if (home.row !== 0 && home.row === m.v) n.net.push({ t: "held", h: m.h, r: m.r, v: m.v });
          else {
            if (m.r !== 0 && bug !== "free-without-fence" && grantOf(home, m.r) !== "u") setGrant(home, m.r, "f");
            n.net.push({ t: "free", h: m.h, r: m.r, v: m.v });
          }
          label = `${name(m.h)} answers query r${m.r} v${m.v}`;
          break;
        }
        case "held":
          if (d.home === m.h && d.ver === m.v && d.st !== 0) n.dir = { ...d, st: 2, disputed: false };
          break;
        case "free":
          if (d.st !== 0 && d.home === m.h && d.ver === m.v && d.req === m.r) n.dir = cleared(d);
          break;
      }
      push(label, "net", "progress", n);
      if (s.losses < bounds.losses) {
        const l = clone(s);
        l.net.splice(i, 1);
        l.losses++;
        // An outbox row that was lost goes back to its outbox (the sender retries until it is applied).
        if (m.t === "confirm" || m.t === "release") l.homes[m.h]!.outbox.push(m);
        push(`lose ${m.t} r${m.r} v${m.v}`, "net", "fault", l);
      }
      if (s.dups < bounds.dups) {
        const u = clone(s);
        u.net.push({ ...m });
        u.dups++;
        push(`duplicate ${m.t} r${m.r} v${m.v}`, "net", "fault", u);
      }
    }
    // A quiescent state stutters (so it is not a deadlock).
    if (out.every((x) => x.kind === "fault") && quiescent(s)) push("quiescent", "-", "progress", s);
    return out;
  };

  const quiescent = (s: State) =>
    s.net.length === 0 &&
    s.homes.every((h) => h.outbox.length === 0 && (h.ph === 0 || h.ph === undefined)) &&
    s.dir.st !== 1 &&
    !s.dir.disputed;

  const canonical = (s: State) => {
    const c: State = {
      ...s,
      net: [...s.net].sort((x, y) => msgKey(x).localeCompare(msgKey(y))),
      homes: s.homes.map((h) => ({
        ...h,
        grants: [...h.grants].sort((x, y) => x[0] - y[0]),
        outbox: [...h.outbox].sort((x, y) => msgKey(x).localeCompare(msgKey(y))),
      })) as [Home, Home],
    };
    return { bytes: new TextEncoder().encode(JSON.stringify(c)), rename: (l: string) => l };
  };

  const home0 = (): Home => ({ row: 0, ph: 0, r: 0, v: 0, tries: 0, creates: 0, grants: [], outbox: [] });
  return {
    name: `reservation:${scenario}${bug ? `:${bug}` : ""}`,
    initial: () => [{ dir: { st: 0, home: 0, req: 0, ver: 0, disputed: false, seen: [0, 0] }, homes: [home0(), home0()], net: [], losses: 0, dups: 0, crashes: 0 }],
    steps,
    canonical,
    decode: (b) => JSON.parse(new TextDecoder().decode(b)) as State,
    show: (s) => {
      const d = s.dir.st === 0 ? "none" : `${s.dir.st === 1 ? "pending" : "active"}(${name(s.dir.home)} r${s.dir.req} v${s.dir.ver}${s.dir.disputed ? " disputed" : ""})`;
      const h = (x: Home, i: number) => `${name(i)}{row ${x.row ? `v${x.row}` : "-"} ph ${["idle", "reserving", "granted", "conflicted"][x.ph]} r${x.r} grants ${x.grants.map(([r, g]) => `r${r}:${g}`).join(",") || "-"} outbox ${x.outbox.map((m) => `${m.t}v${m.v}`).join(",") || "-"}}`;
      return `D:${d} ${s.homes.map(h).join(" ")} net[${s.net.map(msgKey).join(" ")}]`;
    },
    invariant: (s) => {
      const holders = s.homes.filter((h) => h.row !== 0).length;
      if (holders > 1) return "U1 violated: two homes hold K";
      for (const i of [A, B]) {
        const h = s.homes[i]!;
        if (h.row !== 0 && !(s.dir.st !== 0 && s.dir.home === i && s.dir.ver === h.row)) return `U2 violated: ${name(i)} holds K v${h.row} but the entry does not name it`;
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
    vector: [
      ["dir", 3 * 2 * 8 * 3 * 2 * 64],
      ["homeA", 3 * 4 * 8 * 3 * 3 * 3 * 64 * 16],
      ["homeB", 3 * 4 * 8 * 3 * 3 * 3 * 64 * 16],
      ["net", 4096],
      ["faults", 8],
    ],
  };
}

// Each seeded bug runs at the smallest bounds that reach it (the checker's liveness pass runs only after the full
// safety pass, so a bug caught by U3 needs a state space small enough to finish within the 30 s limit).
const NO_FAULTS = { losses: 0, dups: 0, crashes: 0 };
export const SEEDED: Array<{ bug: Bug; scenario: Scenario; bounds: Bounds }> = [
  { bug: "gc-without-asking", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS } },
  { bug: "free-without-fence", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS } },
  { bug: "release-without-version", scenario: "remote", bounds: { createsA: 2, createsB: 1, tries: 2, losses: 0, dups: 1, crashes: 0 } },
  { bug: "commit-without-grant", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS } },
  { bug: "confirm-without-request", scenario: "remote", bounds: { createsA: 2, createsB: 0, tries: 1, ...NO_FAULTS } },
  { bug: "takeover-without-asking", scenario: "remote", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS } },
  { bug: "delete-without-release", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, ...NO_FAULTS } },
  { bug: "colo-checks-row-only", scenario: "colo", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS } },
  { bug: "reserve-without-high-water", scenario: "remote", bounds: { createsA: 1, createsB: 0, tries: 1, losses: 0, dups: 1, crashes: 0 } },
];

const main = () => {
  const proc = (globalThis as unknown as { process: { exitCode?: number } }).process;
  const BUDGET = 5_000_000;
  const seededOnly = (globalThis as unknown as { process: { argv: string[] } }).process.argv.includes("--seeded");
  for (const { scenario, label, bounds } of seededOnly ? [] : JOBS) {
    try {
      console.log(`${scenario} ${label}: ${formatStats(check(reservationModel(scenario, bounds), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 600_000 }))}`);
    } catch (e) {
      console.log(`FAIL ${scenario} ${label}: ${e instanceof Error ? e.message : String(e)}`);
      proc.exitCode = 1;
    }
  }
  for (const { bug, scenario, bounds } of SEEDED) {
    const t0 = performance.now();
    try {
      check(reservationModel(scenario, bounds, bug), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 30_000 });
      console.log(`NOT CAUGHT ${bug}`);
      proc.exitCode = 1;
    } catch (e) {
      if (!(e instanceof Violation)) {
        console.log(`ERROR ${bug}: ${e instanceof Error ? e.message : String(e)}`);
        proc.exitCode = 1;
        continue;
      }
      const lines = e.trace.length;
      console.log(`caught ${bug} (${scenario}) in ${Math.round(performance.now() - t0)} ms: ${e.property.split("\n")[0]} [trace of ${lines - 1} steps]`);
      if (process.env.SHOW_TRACES) console.log(e.trace.join("\n"));
    }
  }
};

declare const process: { env: Record<string, string | undefined> };
if ((import.meta as unknown as { main?: boolean }).main) main();
