// Sub-model A1b (docs/design/catalog.md §12.1, slice 4a1): one client's call order across the shard's holds and its
// 1013 closes (§5 steps 2 to 4, I12–I14, D-17, AA1, AA2, BB1, BB6). A1a keeps the server side with one mutation; A1b
// keeps the client side, two ordered mutations m1, m2 to one shard, with the shard's gate as an abstract actor.
//
// Actors. The client (and, on the hub path, the `multiTab` hub in front of it): m1 and m2, each not called yet (m2
// only) / queued / sent / committed / rejected, the app's outcome of each an initial choice (success, or an app error
// named `Unavailable`, M5), its socket (open / closed, reconnecting / connected, awaiting `ready`), and the reconnection
// `attempt` with the 4c client's "slowed" flag. It sends in call order, one frame at a time, and resends whatever is not
// final, in queue order, after `ready` (every release). The shard: the gate (registered / in-shard attempts in flight /
// period running / the period's attempt in flight / period running and evicted: memory cleared, `hold` set and the
// alarm armed, AA2; the wake its own step, its boot scan cutting every socket that carries `hold`), its FIFO `pending`,
// its dedup rows, and per socket (the current one and the one before it) whether it is open, cut, or carries `hold`;
// on the `sensitive` path, m2's frames awaiting their session checks, one per socket, each completing as its own step
// (during which a period can end, the socket close, or the attempt register the shard; a check on the current socket
// never replaces one still pending on the old socket, CodeRabbit review 6238166411). Channels: client → shard frames per socket in order, shard →
// client frames (`mres`, the 1013 close), and the client-side close of the old socket (`webSocketClose` in flight,
// ordered after that socket's frames).
//
// Steps of the shard: one socket's frames are handled one at a time; a frame of a **cut** socket is dropped when it
// reaches `enqueue`, whatever the gate state (BB1); the gate's attempt may succeed at any period end, from any trigger
// (BB2): every held entry commits in `pending` order, a lost holder (cut by the boot scan) is closed; a failed period
// closes every socket holding a mutation with 1013, removes its entries and cuts it; at that close the client → shard
// frames still in flight on it are discarded (sound: the cut drops them whenever they arrive, BB1). The gate's failures
// are fault steps (unbounded, F12), its successes progress. Faults (one per job): a client reload (pending storage
// kept: the client closes its socket, so the shard later sees `webSocketClose`, and the new instance resends) or a
// hibernation eviction (only inside a period, with no session check in flight).
//
// Paths (a scenario dimension): direct; `sensitive` m2 (app outcomes fixed to success); a reloaded `multiTab` tab (the
// left member's attempts out on the leader's shared socket an initial choice; the hub's per-mid slot none / out by the
// left member / out by this tab / out by the left member with this tab's attempt queued / out by this tab with another
// attempt queued; app outcomes fixed to success; no client-side close: the reload is the initial state; faults none or
// an eviction). Client version (a scenario dimension): v0.10.0 (`ready` resets `attempt`) or slice 4c (it keeps it
// after a 1013 close until a final `mres` or a socket open 60 s, the `steady` step).
//
// Checks. I12 (a held mutation is answered within one period: no entry survives a failed period), I13 (every `mres` is
// final: a mutation with a final answer is never pending again, and settles once), **I14 (call order: m2 never runs
// before m1)**, BB1 (no frame of a cut socket commits, whatever the gate state), the hub sending an attempt only once
// the one out for that mid was answered (a ghost per mid) and keeping no slot across the shared socket's close, the 4c
// client's `attempt` unchanged by every `ready` while it is slowed (the exact value, not only "not reset"), and
// liveness (every mutation final). Every check reads a ghost the protocol's own steps set; the seeded bugs (15, 25, 27,
// 28, 29, 30, 34, "4c-reset", "4c-dec", "4c-noslow", "hub-early") show each is wired.
//
// Bounds (S, §12.1 Z8): ≤ 1 frame in flight per direction, `pending` ≤ 1 entry (the two-held-entries job: ≤ 2 entries
// and ≤ 2 shard → client frames, BB6); F (`A1B_F_JOBS`, weekly): ≤ 2 frames per direction, ≤ 2 entries. Both: one
// fault. Under-approximations beyond §12.1's bounds, each sound given the F rows (2 entries, 2 frames):
// 1. ≤ 2 sockets: a reconnect waits until the socket before the current one has drained (`drained`: no frame, close
//    or entry of it left).
// 2. Silent pruning: a step whose successor leaves a bound is not taken, progress steps and the period's failure
//    included (`add`). So at S a failed period never closes a socket while an `mres` is in flight to the client, and
//    m2 never reaches `enqueue` while m1 is held (`pending` ≤ 1 blocks the shard's receive and the session check),
//    except in the two-held-entries job.
// 3. The 1013 close discards the client → shard frames in flight on that socket (`close1013`, as §12.1 allows): on the
//    direct path the cut's drop is exercised only after a boot-scan cut, never after a 1013 close (the `sensitive`
//    chain covers that one).
// Two over-approximations add behaviors the runtime lacks, so they hide nothing: the hub's initial states where the
// left member already ran m1 keep the gate failing (`initial`), though a `buckets` gate never closes again once
// registered; and `enqueue` answers a dedup hit whatever the gate, where the runtime queues it while gated and reads
// dedup at commit.
//
// The shard takes the first frame of either socket: in order per socket, in any order across the two (two connections;
// the runtime serializes messages per socket).
//
// Measured (slice 4a1; Apple M3, Node 24): the 7 S jobs reach 766 to 4,724 states (≤ 0.07 s each, safety and
// liveness), each seeded bug is found in ≤ 90 ms; the 6 F rows reach 1,131 to 7,864 states (≈ 0.1 s each). §12.1's
// state-vector product (≈ 10⁷ per F job) counts every component independently; with one client sending in call order,
// the dedup rows, `pending`, the frame contents and `first` are functions of the two mutations' states, so most
// combinations are unreachable. The F rows double the channels and `pending` and still reach < 10⁴ states: the
// reachable set is small, not cut off.

import type { Model, Step } from "./checker.ts";

export type A1bPath = "direct" | "sensitive" | "hub";
export interface A1bScenario {
  client: "v0.10.0" | "4c";
  path: A1bPath;
  /** The two-held-entries job (BB6): `pending` ≤ 2 entries, so a failed period meets two held entries of one socket. */
  twoHeld?: boolean;
}
/** Frames in flight per direction and `pending` entries: S ≤ 1 each (§12.1 Z8), F ≤ 2 each. */
export interface A1bBounds {
  up: number;
  down: number;
  pend: number;
}
export const A1B_S: A1bBounds = { up: 1, down: 1, pend: 1 };
export const A1B_F: A1bBounds = { up: 2, down: 2, pend: 2 };

/**
 * Seeded bugs (catalog §12.1) A1b must catch: 15 (a client that keeps a final `mres` pending and resends it, an app
 * error named `Unavailable`: I13); 25 (a failed period that drops only the first of a socket's held mutations: I12,
 * I14) and "25-noclose" (one that drops them without closing the socket: liveness); 27 (a `multiTab` hub that keeps a
 * slot across the shared socket's close: I14, liveness); 28 (a frame of a socket the shard already closed enqueued after
 * its session check: I14, BB1); 29 (a boot that cuts only the socket whose frame woke it, so after an alarm wake a later
 * mutation on a socket that held before the eviction runs first: I14); 30 (held mutations in memory only, no `hold`:
 * after an eviction the socket is never closed: liveness); 34 (the drop of a cut socket's frames keyed on the gate state
 * instead of its cut marker: BB1, I14); "4c-reset" (a 4c client that resets its reconnection attempt at `ready` after a
 * 1013 close: the 4c check) and "4c-dec" (one that lowers it from 2 to 1 there: the exact-attempt check, CodeRabbit
 * r4838031066, r4839136984); "4c-noslow" (one that ignores the 1013 close code, so the next `ready` resets the attempt with no
 * slowed flag to check: the across-closes check, `att` against the ghost count of 1013 closes); "hub-early" (a hub that forwards this tab's attempt while the left member's is still unanswered and
 * records it queued: the outstanding-attempt check, CodeRabbit r4838031050).
 */
export type A1bBug = 15 | 25 | "25-noclose" | 27 | 28 | 29 | 30 | 34 | "4c-reset" | "4c-dec" | "4c-noslow" | "hub-early";

// Client mutation states.
const N = 0; // not called yet
const Q = 1; // queued: to be sent on the current socket
const SENT = 2; // sent (or, on the hub path, handed to the hub), awaiting its answer
const C = 3; // committed (final)
const X = 4; // rejected (final)
const CM = ["N", "Q", "S", "C", "X"] as const;
// Client socket.
const OPEN = 0;
const DOWN = 1; // closed, reconnecting
const READY_WAIT = 2; // connected, awaiting `ready`
const SOCK = ["open", "down", "wait-ready"] as const;
// Gate.
const REG = 0;
const FAIL = 1; // the in-shard attempts in flight (no failure state yet)
const BACK = 2; // a period running
const ATT = 3; // the period's attempt in flight
const EVIC = 4; // a period running, the shard evicted (memory cleared; `hold` and the alarm persist)
const GATE = ["registered", "in-shard", "period", "period attempt", "evicted"] as const;
// Hub slots (per mid).
const SL_NONE = 0;
const SL_L = 1; // out by the left member
const SL_T = 2; // out by this tab
const SL_LQ = 3; // out by the left member, this tab's attempt queued
const SL_TQ = 4; // out by this tab, another attempt queued
const SLOT = ["-", "L", "T", "LQ", "TQ"] as const;
// Shard → client frames: kind 1..4 an `mres` (mid 1 ok, mid 1 error, mid 2 ok, mid 2 error), 5 the 1013 close.
const D_CLOSE = 5;
const mresKind = (mid: number, err: boolean) => (mid === 1 ? 1 : 3) + (err ? 1 : 0);

interface State {
  // The client (and the hub).
  c: number[]; // per mutation (index 0: m1, 1: m2)
  o: number[]; // app outcome: 0 success, 1 an app error named Unavailable
  sock: number;
  att: number; // reconnection attempts since the last reset, capped at 2
  sl: number; // 4c: slowed by a 1013 close
  k: number; // ghost: 1013 closes since the last final `mres` or reset, capped at 2
  slot: number[]; // the hub's per-mid slots
  fin: number[]; // ghost: the mutation got its final answer
  // Channels: client → shard (socket << 2 | mid; socket 0 the current one, 1 the one before), shard → client
  // (socket << 3 | kind), and the client-side close in flight (0 none, 1 + socket).
  up: number[];
  down: number[];
  wc: number;
  // The shard.
  g: number;
  wk: number; // woken after the eviction
  pend: number[]; // socket << 2 | mid, FIFO
  d: number[]; // dedup row per mutation: 0 none, 1 success, 2 app error
  open: number[]; // per socket: open on the shard's side
  cut: number[];
  hold: number[];
  chk: number; // m2's frames awaiting their session check, a bit per socket (1 the current, 2 the one before it)
  f: number; // the job's one fault used
  // Ghosts.
  first: number; // the mutation that ran first (0 none yet)
  ho: number[]; // ghost, hub path: per mid, an attempt the hub sent (or the left member's) still unanswered
  v: number; // sticky violations: 1 I12, 2 BB1, 4 hub slot kept, 8 settled twice, 16 4c attempt changed at a slowed ready, 32 hub sent over an unanswered attempt
}

const clone = (s: State): State => ({
  c: [...s.c], o: [...s.o], sock: s.sock, att: s.att, sl: s.sl, k: s.k, slot: [...s.slot], fin: [...s.fin],
  up: [...s.up], down: [...s.down], wc: s.wc, g: s.g, wk: s.wk, pend: [...s.pend], d: [...s.d], open: [...s.open],
  cut: [...s.cut], hold: [...s.hold], chk: s.chk, f: s.f, first: s.first, ho: [...s.ho], v: s.v,
});
const V_I12 = 1;
const V_BB1 = 2;
const V_HUB = 4;
const V_TWICE = 8;
const V_4C = 16;
const V_HUB_EARLY = 32;

export function a1bModel(sc: A1bScenario, bugs: ReadonlySet<A1bBug> = new Set(), bounds: A1bBounds = A1B_S): Model<State> {
  const hub = sc.path === "hub";
  const MAX_PEND = Math.max(bounds.pend, sc.twoHeld ? 2 : 1);
  const MAX_DOWN = Math.max(bounds.down, sc.twoHeld ? 2 : 1);
  const MAX_UP = bounds.up;
  const v4c = sc.client === "4c";

  /** The shard runs mutation `mid` (index 0/1) from socket `s`: once (dedup), its answer on `s` if it is open. */
  function run(st: State, mid: number, s: number): void {
    if (st.cut[s]) st.v |= V_BB1;
    if (st.d[mid - 1] === 0) {
      st.d[mid - 1] = st.o[mid - 1] ? 2 : 1;
      if (st.first === 0) st.first = mid;
    }
    if (st.open[s]) st.down.push((s << 3) | mresKind(mid, st.d[mid - 1] === 2));
  }
  /** `enqueue` (shard.ts): the cut check, dedup, the gate. `checked`: after a session check (where bug 28 lives). */
  function enqueue(st: State, mid: number, s: number, checked: boolean): void {
    // Seeded bug 34 drops a cut socket's frames only while the shard is gated; bug 28 skips the check after a session check.
    const drop = bugs.has(34) ? st.cut[s] === 1 && st.g !== REG : bugs.has(28) && checked ? false : st.cut[s] === 1;
    // Nothing else stops it: a frame whose socket the client closed meanwhile still runs (its answer reaches no one).
    if (drop) return;
    // A dedup hit is answered whatever the gate, where the runtime queues it while gated and reads dedup at commit: an
    // over-approximation (the header).
    if (st.d[mid - 1] !== 0 || st.g === REG) return run(st, mid, s);
    st.pend.push((s << 2) | mid);
    // Inside a period the socket carries `hold` (bug 30: in memory only, never in the attachment).
    if (st.g !== FAIL && !bugs.has(30)) st.hold[s] = 1;
  }
  /** The 1013 close of socket `s` (§5 step 3): its entries leave `pending`, it is cut, its frames in flight are discarded. */
  function close1013(st: State, s: number): void {
    st.pend = st.pend.filter((p) => p >>> 2 !== s);
    st.cut[s] = 1;
    st.hold[s] = 0;
    st.open[s] = 0;
    st.up = st.up.filter((u) => u >>> 2 !== s);
    st.down.push((s << 3) | D_CLOSE);
  }
  /** The boot scan after the eviction (AA2): every socket carrying `hold` is cut (bug 29: only the waking frame's). */
  function bootScan(st: State, frameSocket: number | null): void {
    st.wk = 1;
    for (const s of [0, 1]) if (st.open[s] && st.hold[s] && (!bugs.has(29) || s === frameSocket)) st.cut[s] = 1;
  }
  const holderSockets = (st: State) => [0, 1].filter((s) => st.open[s] && (st.pend.some((p) => p >>> 2 === s) || (st.hold[s] && st.cut[s])));
  /** The gate registered: every held entry runs in `pending` order; a lost holder is closed, the rest drop `hold`. */
  function registered(st: State): void {
    st.g = REG;
    st.wk = 0;
    const lost = [0, 1].filter((s) => st.open[s] && st.hold[s] && st.cut[s] && !st.pend.some((p) => p >>> 2 === s));
    for (const p of st.pend.splice(0)) run(st, p & 3, p >>> 2);
    for (const s of [0, 1]) if (st.open[s] && st.hold[s] && !st.cut[s]) st.hold[s] = 0;
    for (const s of lost) close1013(st, s);
  }
  /** A failed period (§5 step 3): every socket holding a mutation is closed with 1013. */
  function periodFailed(st: State): void {
    st.g = BACK;
    for (const s of holderSockets(st)) {
      if (bugs.has("25-noclose")) {
        st.pend = st.pend.filter((p) => p >>> 2 !== s);
        st.hold[s] = 0;
      } else if (bugs.has(25)) {
        const j = st.pend.findIndex((p) => p >>> 2 === s);
        const rest = st.pend.filter((_, i) => i !== j);
        close1013(st, s);
        st.pend = rest;
      } else close1013(st, s);
    }
    if (st.pend.length) st.v |= V_I12;
  }
  /** The hub puts an attempt of `mid` on the shared socket: never while one of that mid is still unanswered. */
  function hubSend(st: State, mid: number): void {
    if (st.ho[mid - 1]) st.v |= V_HUB_EARLY;
    st.ho[mid - 1] = 1;
    st.up.push(mid);
  }
  /** The client's final answer for `mid` (index 1/2). */
  function settle(st: State, mid: number, err: boolean): void {
    const i = mid - 1;
    if (st.fin[i]) st.v |= V_TWICE;
    st.fin[i] = 1;
    // Seeded bug 15: an app error named Unavailable kept pending and resent.
    st.c[i] = err && bugs.has(15) ? Q : err ? X : C;
    if (v4c) {
      st.sl = 0;
      st.att = 0;
    }
    st.k = 0;
  }
  /** The client's socket closed (any code): what was sent is queued again for the next socket. */
  function clientDown(st: State, code1013: boolean): void {
    st.sock = DOWN;
    for (const i of [0, 1]) if (st.c[i] === SENT) st.c[i] = Q;
    if (code1013) {
      // Seeded bug "4c-noslow": the client ignores the close code (every close is a plain one).
      if (v4c && !bugs.has("4c-noslow")) st.sl = 1;
      st.k = Math.min(st.k + 1, 2);
    }
    if (hub) {
      // The hub drops every member (each slot's queue empties) and clears its slots (multitab.ts `end`).
      // The shared socket's attempts are gone with it: nothing is outstanding on the next one.
      st.ho = [0, 0];
      if (!bugs.has(27)) st.slot = [SL_NONE, SL_NONE];
      else
        for (const i of [0, 1]) {
          if (st.slot[i] === SL_LQ) st.slot[i] = SL_L;
          else if (st.slot[i] === SL_TQ) st.slot[i] = SL_T;
        }
      if (st.slot.some((x) => x !== SL_NONE)) st.v |= V_HUB;
    }
  }

  function steps(s0: State): Step<State>[] {
    const out: Step<State>[] = [];
    const add = (label: string, actor: string, kind: "progress" | "fault", f: (st: State) => void) => {
      const st = clone(s0);
      f(st);
      if (st.up.length > MAX_UP || st.down.length > MAX_DOWN || st.pend.length > MAX_PEND) return;
      out.push({ label, actor, chans: ["*"], kind, next: st });
    };

    // ---- the client (and the hub)
    if (s0.c[1] === N) add("client:call m2", "client", "progress", (st) => (st.c[1] = Q));
    if (s0.sock === OPEN) {
      // The next queued mutation, in call order (m2 only once m1 is no longer queued).
      const i = s0.c[0] === Q ? 0 : s0.c[1] === Q && s0.c[0] !== N ? 1 : -1;
      if (i >= 0) {
        const mid = i + 1;
        add(`client:send m${mid}`, "client", "progress", (st) => {
          st.c[i] = SENT;
          if (!hub) st.up.push(mid);
          else if (st.slot[i] === SL_NONE) {
            hubSend(st, mid);
            st.slot[i] = SL_T;
          } else {
            // Seeded bug "hub-early": the left member's attempt still out, this tab's goes out anyway.
            if (bugs.has("hub-early") && st.slot[i] === SL_L) hubSend(st, mid);
            st.slot[i] = st.slot[i] === SL_L ? SL_LQ : SL_TQ;
          }
        });
      }
      if (v4c && s0.sl) add("client:steady (open 60 s)", "client", "progress", (st) => ((st.sl = 0), (st.att = 0), (st.k = 0)));
    }
    if (s0.sock === DOWN) {
      // A new socket: the one before the current one must have drained (≤ 2 sockets).
      const drained = !s0.up.some((u) => u >>> 2 === 1) && !s0.down.some((x) => x >>> 3 === 1) && !s0.pend.some((p) => p >>> 2 === 1) && s0.wc !== 2 && !(s0.chk & 2) && !s0.open[1];
      if (drained) {
        add("client:connect", "client", "progress", (st) => {
          const shift = (x: number, bit: number) => (x >>> bit === 0 ? x | (1 << bit) : x);
          st.up = st.up.map((u) => shift(u, 2));
          st.down = st.down.map((x) => shift(x, 3));
          st.pend = st.pend.map((p) => shift(p, 2));
          if (st.wc === 1) st.wc = 2;
          st.chk = (st.chk & 1) << 1; // the old socket's check (drained: none was pending on it)
          st.open = [1, st.open[0]!];
          st.cut = [0, st.cut[0]!];
          st.hold = [0, st.hold[0]!];
          st.sock = READY_WAIT;
          st.att = Math.min(st.att + 1, 2);
        });
      }
    }
    if (s0.sock === READY_WAIT) {
      add("client:ready", "client", "progress", (st) => {
        st.sock = OPEN;
        const before = st.att;
        // v0.10.0 resets the backoff at every `ready`; 4c keeps it after a 1013 close (slice 4c).
        // Seeded bug "4c-reset": the 4c client resets it anyway (v0.10.0's rule); "4c-dec" lowers it from 2 to 1 only
        // (from 1 it would reach 0, a reset "4c-reset" already seeds: CodeRabbit r4839136984).
        if (!v4c || !st.sl || bugs.has("4c-reset")) st.att = 0;
        else if (bugs.has("4c-dec") && st.att === 2) st.att = 1;
        // The exact attempt: a slowed 4c client's `ready` leaves it as it was.
        if (v4c && st.sl && st.att !== before) st.v |= V_4C;
      });
    }
    // A shard → client frame (the first in order).
    if (s0.down.length) {
      const x = s0.down[0]!;
      const s = x >>> 3;
      const kind = x & 7;
      add(`client:recv ${kind === D_CLOSE ? "close 1013" : `mres m${kind <= 2 ? 1 : 2} ${kind % 2 ? "ok" : "err"}`}@${s ? "old" : "cur"}`, "client", "progress", (st) => {
        st.down.shift();
        // A closed socket's frame never reaches the client: the old socket's (its handlers are detached at the close,
        // client.ts `detachSocket`) and the current one's once it closed. The frame only leaves the channel.
        if (s !== 0 || st.sock === DOWN) return;
        if (kind === D_CLOSE) return clientDown(st, true);
        const mid = kind <= 2 ? 1 : 2;
        const err = kind % 2 === 0;
        const i = mid - 1;
        if (hub) st.ho[i] = 0; // the answer to the attempt out on the shared socket
        if (!hub) {
          if (st.c[i] === SENT) settle(st, mid, err);
          return;
        }
        // The hub: the answer to the attempt out; a queued attempt is settled from a success or goes out after an error.
        const sl = st.slot[i]!;
        if (sl === SL_T || sl === SL_TQ) {
          if (st.c[i] === SENT) settle(st, mid, err);
          st.slot[i] = SL_NONE;
        } else if (sl === SL_L) st.slot[i] = SL_NONE;
        else if (sl === SL_LQ) {
          if (!err) {
            if (st.c[i] === SENT) settle(st, mid, false);
            st.slot[i] = SL_NONE;
          } else {
            st.slot[i] = SL_T;
            hubSend(st, mid);
          }
        }
      });
    }
    // The reload (direct and `sensitive` paths): pending storage kept, the socket closed by the client.
    if (!hub && s0.f === 0 && (s0.sock === OPEN || s0.sock === READY_WAIT)) {
      add("client:reload", "client", "fault", (st) => {
        st.f = 1;
        st.down = st.down.filter((x) => x >>> 3 !== 0);
        st.wc = 1;
        clientDown(st, false);
        st.att = 0;
        st.sl = 0;
        st.k = 0;
      });
    }

    // ---- the shard
    const busy = (s: number) => (s0.chk & (1 << s)) !== 0; // the socket's chain waits on its session check
    // The first frame of each socket: in order per socket, in any order across sockets (two connections; the runtime
    // serializes messages per socket, shard.ts), CodeRabbit r4838031059.
    for (const s of [0, 1]) {
      const j = s0.up.findIndex((u) => u >>> 2 === s);
      if (j < 0) continue;
      const mid = s0.up[j]! & 3;
      if (!busy(s)) {
        add(`shard:recv m${mid}@${s ? "old" : "cur"}`, "shard", "progress", (st) => {
          st.up.splice(j, 1);
          if (!st.open[s]) return;
          if (st.g === EVIC && !st.wk) bootScan(st, s); // the frame wakes the shard: the boot scan runs first
          if (sc.path === "sensitive" && mid === 2) st.chk |= 1 << s;
          else enqueue(st, mid, s, false);
        });
      }
    }
    // Each socket's pending check completes on its own (CodeRabbit review 6238166411: one socket's check never
    // replaces another's).
    for (const s of [0, 1]) {
      if (!(s0.chk & (1 << s))) continue;
      add(`shard:session check done@${s ? "old" : "cur"}`, "shard", "progress", (st) => {
        st.chk &= ~(1 << s);
        enqueue(st, 2, s, true);
      });
    }
    // `webSocketClose` of the socket the client closed: after that socket's frames; its held entries leave `pending`
    // and it is cut when it lost one.
    if (s0.wc && !s0.up.some((u) => u >>> 2 === s0.wc - 1)) {
      add("shard:webSocketClose", "shard", "progress", (st) => {
        const s = st.wc - 1;
        st.wc = 0;
        const before = st.pend.length;
        st.pend = st.pend.filter((p) => p >>> 2 !== s);
        if (st.pend.length < before) st.cut[s] = 1;
        st.open[s] = 0;
        st.hold[s] = 0;
      });
    }
    // The gate, an abstract actor.
    if (s0.g === FAIL) {
      add("gate:registered", "gate", "progress", registered);
      add("gate:in-shard attempts failed", "gate", "fault", (st) => {
        st.g = BACK;
        if (!bugs.has(30)) for (const p of st.pend) st.hold[p >>> 2] = 1;
      });
    }
    if (s0.g === BACK || (s0.g === EVIC && s0.wk)) add("gate:period ends", "gate", "progress", (st) => (st.g = ATT));
    if (s0.g === ATT) {
      add("gate:registered", "gate", "progress", registered);
      add("gate:period's attempt failed", "gate", "fault", periodFailed);
    }
    if (s0.g === EVIC && !s0.wk) add("shard:wake (alarm)", "shard", "progress", (st) => bootScan(st, null));
    if (s0.g === BACK && s0.f === 0 && s0.chk === 0) {
      add("shard:evicted", "shard", "fault", (st) => {
        st.f = 1;
        st.g = EVIC;
        st.wk = 0;
        st.pend = [];
      });
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------------ the encoding

  function encode(s: State): Uint8Array {
    const out = new Uint8Array(7 + 3 + s.up.length + s.down.length + s.pend.length);
    out[0] = s.c[0]! | (s.c[1]! << 3) | (s.f << 6) | (s.wk << 7);
    out[1] = s.o[0]! | (s.o[1]! << 1) | (s.sock << 2) | (s.att << 4) | (s.sl << 6);
    out[2] = s.k | (s.slot[0]! << 2) | (s.slot[1]! << 5);
    out[3] = s.g | (s.chk << 3) | (s.wc << 5);
    out[4] = s.d[0]! | (s.d[1]! << 2) | (s.cut[0]! << 4) | (s.cut[1]! << 5) | (s.hold[0]! << 6) | (s.hold[1]! << 7);
    out[5] = s.open[0]! | (s.open[1]! << 1) | (s.first << 2) | (s.fin[0]! << 4) | (s.fin[1]! << 5) | (s.ho[0]! << 6) | (s.ho[1]! << 7);
    out[6] = s.v;
    let at = 7;
    for (const list of [s.up, s.down, s.pend]) {
      out[at++] = list.length;
      for (const x of list) out[at++] = x;
    }
    return out;
  }
  function decode(b: Uint8Array): State {
    let at = 7;
    const list = () => {
      const n = b[at++]!;
      const r = Array.from(b.subarray(at, at + n));
      at += n;
      return r;
    };
    const up = list();
    const down = list();
    const pend = list();
    return {
      c: [b[0]! & 7, (b[0]! >>> 3) & 7], f: (b[0]! >>> 6) & 1, wk: b[0]! >>> 7,
      o: [b[1]! & 1, (b[1]! >>> 1) & 1], sock: (b[1]! >>> 2) & 3, att: (b[1]! >>> 4) & 3, sl: (b[1]! >>> 6) & 1,
      k: b[2]! & 3, slot: [(b[2]! >>> 2) & 7, b[2]! >>> 5],
      g: b[3]! & 7, chk: (b[3]! >>> 3) & 3, wc: (b[3]! >>> 5) & 3,
      d: [b[4]! & 3, (b[4]! >>> 2) & 3], cut: [(b[4]! >>> 4) & 1, (b[4]! >>> 5) & 1], hold: [(b[4]! >>> 6) & 1, b[4]! >>> 7],
      open: [b[5]! & 1, (b[5]! >>> 1) & 1], first: (b[5]! >>> 2) & 3, fin: [(b[5]! >>> 4) & 1, (b[5]! >>> 5) & 1], ho: [(b[5]! >>> 6) & 1, b[5]! >>> 7],
      v: b[6]!, up, down, pend,
    };
  }

  const fixedOk = sc.path !== "direct" || sc.twoHeld === true;
  const showFrame = (x: number, shift: number) => `${x >>> shift ? "old" : "cur"}:${shift === 3 ? ((x & 7) === D_CLOSE ? "1013" : `m${(x & 7) <= 2 ? 1 : 2}${(x & 7) % 2 ? "ok" : "err"}`) : `m${x & 3}`}`;

  return {
    name: `A1b(client ${sc.client}, path ${sc.path}${sc.twoHeld ? ", two held entries" : ""}; frames ≤ ${MAX_UP}/${MAX_DOWN}, pending ≤ ${MAX_PEND})`,
    initial() {
      const out: State[] = [];
      const outcomes = fixedOk ? [[0, 0]] : [[0, 0], [0, 1], [1, 0], [1, 1]];
      for (const o of outcomes)
        for (const g of [FAIL, BACK])
          for (const m2 of [N, Q]) {
            const base: State = {
              c: [Q, m2], o: [...o], sock: OPEN, att: 0, sl: 0, k: 0, slot: [SL_NONE, SL_NONE], fin: [0, 0],
              up: [], down: [], wc: 0, g, wk: 0, pend: [], d: [0, 0], open: [1, 0], cut: [0, 0], hold: [0, 0], chk: 0, f: 0,
              first: 0, ho: [0, 0], v: 0,
            };
            if (!hub) {
              out.push(base);
              continue;
            }
            // The reloaded tab: the left member's attempts out on the shared socket (m1 held, m2's frame on the way),
            // each an initial choice; the tab resends both (its answers, if any, were lost with the left member).
            for (const l1 of [0, 1])
              for (const l2 of [0, 1]) {
                const st = clone(base);
                st.c = [Q, Q];
                if (l1) {
                  st.slot[0] = SL_L;
                  st.ho[0] = 1;
                  st.pend.push(1);
                  if (g !== FAIL) st.hold[0] = 1;
                }
                if (l2) {
                  st.slot[1] = SL_L;
                  st.ho[1] = 1;
                  st.up.push(2);
                  // The left member sent m1 first: with m1 not out, it already ran, its answer lost with the member.
                  // With the gate still failing this state is unreachable (a `buckets` gate never closes again once
                  // registered): a deliberate over-approximation, which only adds behaviors (the header).
                  if (!l1) {
                    st.d[0] = 1;
                    st.first = 1;
                  }
                }
                if (st.pend.length <= MAX_PEND && m2 === Q) out.push(st);
              }
          }
      return out;
    },
    steps,
    canonical: (s) => ({ bytes: encode(s), rename: (l) => l }),
    decode,
    show: (s) =>
      `client{m1:${CM[s.c[0]!]}${s.o[0] ? "!" : ""} m2:${CM[s.c[1]!]}${s.o[1] ? "!" : ""} ${SOCK[s.sock]} att${s.att}${s.sl ? " slowed" : ""} k${s.k}${hub ? ` slots[${s.slot.map((x) => SLOT[x]).join(",")}]` : ""}} ` +
      `up[${s.up.map((x) => showFrame(x, 2))}] down[${s.down.map((x) => showFrame(x, 3))}]${s.wc ? ` wsClose@${s.wc === 1 ? "cur" : "old"}` : ""} ` +
      `shard{${GATE[s.g]}${s.g === EVIC ? (s.wk ? " woken" : " asleep") : ""} pend[${s.pend.map((x) => showFrame(x, 2))}] dedup[${s.d}] open[${s.open}] cut[${s.cut}] hold[${s.hold}]${s.chk ? ` check@${[s.chk & 1 ? "cur" : "", s.chk & 2 ? "old" : ""].filter(Boolean).join("+")}` : ""}} first:${s.first || "-"}`,
    invariant(s) {
      if (s.first === 2) return "I14: m2 ran before m1 (call order)";
      if (s.v & V_I12) return "I12: a held mutation was not answered within one period";
      if (s.v & V_BB1) return "BB1: a frame of a cut socket ran";
      if (s.v & V_HUB) return "AA1: the hub kept a slot or a queued attempt across the shared socket's close";
      if (s.v & V_TWICE) return "I13: a mutation settled twice";
      if (s.v & V_4C) return "4c: a slowed client's ready changed its reconnection attempt";
      if (s.v & V_HUB_EARLY) return "AA1: the hub sent an attempt while one of the same mid was unanswered";
      for (const i of [0, 1]) if (s.fin[i] && (s.c[i] === Q || s.c[i] === SENT)) return `I13: m${i + 1} is pending again after its final mres`;
      if (v4c && s.sock === DOWN && s.att < s.k - 1) return "4c: the reconnection attempt was reset across ready after a 1013 close";
      return null;
    },
    outside(s) {
      if (s.up.length > MAX_UP || s.down.length > MAX_DOWN || s.pend.length > MAX_PEND) return "a channel or pending past its bound";
      return null;
    },
    goal: (s) => (s.c[0] === C || s.c[0] === X) && (s.c[1] === C || s.c[1] === X),
    vector: [
      ["client: 2 mutations (5 states each; m1 called) × outcomes 4 × socket 3 × attempt 3 × slowed 2 × 1013 count 3", 5 * 5 * 4 * 3 * 3 * 2 * 3],
      ["hub slots (5 per mid)", hub ? 25 : 1],
      ["final-answer ghosts", 4],
      ["hub outstanding-attempt ghosts", hub ? 4 : 1],
      ["frames client → shard (sequences over 4)", Array.from({ length: MAX_UP + 1 }, (_, k) => 4 ** k).reduce((a, b) => a + b, 0)],
      ["frames shard → client (sequences over 12)", Array.from({ length: MAX_DOWN + 1 }, (_, k) => 12 ** k).reduce((a, b) => a + b, 0)],
      ["webSocketClose in flight (none / cur / old)", 3],
      ["gate 5 × woken 2", 10],
      ["pending (sequences over 4 entries)", Array.from({ length: MAX_PEND + 1 }, (_, k) => 4 ** k).reduce((a, b) => a + b, 0)],
      ["dedup rows (3 per mutation)", 9],
      ["sockets: open × cut × hold, 2 sockets", 64],
      ["session checks (a bit per socket)", sc.path === "sensitive" ? 4 : 1],
      ["fault used", 2],
      ["first runner (ghost)", 3],
    ],
  };
}

/** The S jobs (catalog §12.1): client version × path (6), and the two-held-entries job (BB6, S only): 7. */
export function a1bSJobs(): A1bScenario[] {
  const out: A1bScenario[] = [];
  for (const client of ["v0.10.0", "4c"] as const) for (const path of ["direct", "sensitive", "hub"] as const) out.push({ client, path });
  out.push({ client: "v0.10.0", path: "direct", twoHeld: true });
  return out;
}

/** The F jobs (weekly, safety only, with partial-order reduction): client version × path at F bounds (6). */
export const A1B_F_JOBS: ReadonlyArray<{ scenario: A1bScenario; bounds: A1bBounds }> = (["v0.10.0", "4c"] as const).flatMap((client) =>
  (["direct", "sensitive", "hub"] as const).map((path) => ({ scenario: { client, path }, bounds: A1B_F })),
);
