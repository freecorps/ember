// Model R: the move protocol of the sharded Auth DO (docs/design/auth-sharding.md §11.3, revision 3). It moves one
// user U, with its sessions, its org-tier references and its versions, from its home S to a target T, while U signs in,
// refreshes, is revoked, changes its password and its profile, is added to and removed from an org, and is deleted.
//
// Shards: A, B and C are Auth shards. A is G, the shard U's id names (its tag; shard 0 for a legacy id); U starts on A.
// O is an org shard holding (or adding) a member row for U, APP is the app shard that receives U's profile sync, DIR
// is the directory shard of U's email (its entry's `home` is a routing hint here: uniqueness is §5's model).
//
// A copy of U on an Auth shard is one of: ACTIVE (serves reads and writes), FROZEN (the source of a move in progress:
// serves reads, refuses writes with AUTH_BUSY), INCOMING (the target's copy before activation: serves nothing), GONE
// (a former home: keeps forwarding rows and forwards), DELETED (U was deleted here).
//
// The move of U from S to T (each step one SQLite transaction plus the messages it writes to its per-target queue):
//   freeze (S)            S: FROZEN, epoch e := e + 1; moveIn(e, snapshot) → T
//   moveIn (T)            T: INCOMING copy of the snapshot (sessions re-keyed, the old tokens kept as aliases), triggers
//                         suppressed; prepared(e) → S
//   prepared (S)          handoff: S: GONE (U's rows deleted with triggers suppressed, forwarding rows written for U's id
//                         and every live session's old token, one `u:` feed row that invalidates every grant S issued);
//                         if S is G, G's row := T locally and activate(e) → T; else fwdSet(e, T) → G
//   fwdSet (G)            G's row := T if e is newer; fwdAck(e) → S
//   fwdAck (S)            activate(e) → T
//   activate (T)          T: ACTIVE; rehome(e) → DIR
//   abandon (S)           only while FROZEN (before the handoff): S: ACTIVE again; abort(e) → T
//   abort (T)             an INCOMING copy of epoch e is dropped (T returns to its prior state)
//
// Queues are per (source, target) pair: FIFO, and exactly once at the receiver (its per-source sequence check), so the
// model delivers each pair's messages in order and reorders across pairs. The move's control messages use a queue of
// their own per pair, apart from the user messages a shard forwards. Every step is one transaction, so a crash
// between steps is a delay, which the interleavings cover; what a crash loses is a request in progress (O's add-member,
// modeled). `refAdd` is a request-time RPC: unordered, possibly late.
//
// Routing (the Worker): a request by U's id starts at G; by a session token, at the shard the token's tag names; by
// email, at the entry's home. A shard that serves U answers; INCOMING answers AUTH_BUSY; a GONE shard forwards: G by
// its row, any other former home to G (or, reached from G, to its own successor). A forwarded message follows the same
// rule. G's row is current whenever a copy is ACTIVE (activation waits for G's acknowledgement).
//
// Org tier: O registers its reference with U's home before it commits a member row (`refAdd`, answered with U's row
// and version, or `userDeleted`); a removal sends `refDel` through O's queue. Ref operations carry O's counter, and the
// home keeps the newest. U's home sends profile updates (`userRow`) to O and `sync` rows to APP with U's per-user
// version `uver`, which moves with U; O and APP keep the newest, and APP keeps a tombstone for a deletion. A
// `userDeleted` leaves a tombstone on O, and O refuses a member commit for a tombstoned user.
//
// Properties, in every reachable state:
//   W1  one writer: at most one copy serves (ACTIVE or FROZEN);
//   W2  no lost committed write: a serving copy holds the latest committed password, sessions, version and references;
//   W3  revocation reaches every live session: no grant the Worker would honour names a revoked session;
//   W4  routing resolves: while U lives, every entry point (U's id, the email's entry, every token a client still holds
//       for a live session) reaches the serving copy within 2 redirects when a copy is ACTIVE, and otherwise reaches a
//       serving copy or AUTH_BUSY within 3, never a dead end or a loop;
//   W5  per-user order at APP: an older version is never applied over a newer one, and a deleted user is never
//       re-created.
// Liveness (the checker's F12 pass, client and operator actions are environment steps): the protocol's own steps
// always reach a quiescent state (no message, no move, no org request in flight), and a quiescent state is consistent:
//   W6  while U lives: one ACTIVE copy, APP holds U's latest version, the email's entry names the home, and O's member
//       row (if any) has U's latest version and is in the home's references (org refs complete); once U is deleted:
//       APP holds the deletion, and O holds no member row and no copy of U.
//
// Run: `bun docs/spikes/auth-sharding/move-model.ts [--seeded | --job <label>]`, one job per heavy-lock acquisition.

import { check, formatStats, Violation, type Model, type Step } from "../../../packages/runtime/test/directory-model/checker.ts";

const NONE = 0, ACTIVE = 1, FROZEN = 2, INCOMING = 3, GONE = 4, DELETED = 5;
const ST = ["none", "ACTIVE", "FROZEN", "INCOMING", "GONE", "DELETED"];
const G = 0; // U's id names shard A
const O = 3, APP = 4, DIR = 5;
const NAME = ["A", "B", "C", "O", "APP", "DIR"];
const SHARDS = [0, 1, 2];
/** Per-shard journal sequence base (seeded bug "per-shard-version"): shard A is old, so its sequence is high. */
const BASE = [10, 0, 0];

interface Snap { pw: number; ss: number; u: number; rf: number; rv: number }
interface Copy extends Snap { st: number; ep: number; sc: number; pr: number; ft: number }
interface Msg { t: string; f: number; d: number; e?: number; x?: number; u?: number; h?: number; v?: number; dl?: number; r?: number; g?: number; s?: Snap }
interface State {
  c: Copy[];
  gh: number; ge: number; gd: number; // G's forwarding row: home (-1: none), its epoch, U deleted
  dh: number; de: number; // the email entry's home (-1: released) and the epoch of its last rehome
  gr: number[]; // per shard: sessions with a grant the Worker honours (bit x-1), issued by that shard
  tk: number[]; // per session: the shards whose tagged token for it some client still holds
  mv: { st: number; f: number; to: number; e: number }; // 0 none, 1 frozen, 2 waiting for G, 3 activating, 4 (bug) T active, S not yet handed off
  net: Msg[];
  o: { m: number; cu: number; cs: number; tb: number; rq: number; rv: number; ru: number; rs: number; sq: number };
  ap: { u: number; dl: number; mx: number; sd: number };
  gs: { live: number; pw: number; ss: number; u: number; rf: number; rv: number }; // the committed truth
  n: { mv: number; si: number; rk: number; pw: number; up: number; dl: number; ad: number; rm: number; cr: number; ab: number; ep: number };
}

export type Bug =
  | "fwd-only-legacy" // RA1: only legacy ids are forwarded; G (a tagged origin) keeps no row, and sessions are tagged with the id's bucket
  | "activate-before-handoff" // RA3: T starts serving while S still serves its frozen copy (revision 2's steps 3-5)
  | "handoff-without-feed-row" // RA3: the handoff does not invalidate the grants S issued, so a revocation on T misses them
  | "abandon-after-handoff" // RA3: an abandon is allowed after the handoff (revision 2's abandon after a partial flip)
  | "token-fwd-expires" // RA4: an old token's forwarding row expires with the old session, while the session lives on
  | "movein-without-refs" // RA5: the org references stay behind on S
  | "delete-without-tombstone" // RA6: APP drops a deleted user's version, so a late older update re-creates it
  | "refadd-async" // RA7: O commits the member first and sends refAdd later; a home that no longer has U ignores it
  | "move-fires-triggers" // RB1 (1): the copy and the delete fire the journal triggers: APP sees a create and a delete
  | "sync-without-version" // RB1 (2): APP applies profile rows in arrival order, with no per-user version
  | "per-shard-version" // RB1 (3): O compares a per-shard sequence, which restarts low on T
  | "serve-at-movein" // RB1 (4): T serves as soon as moveIn commits, so S (frozen, then unfrozen by an abandon) and T both serve
  | "fwd-not-rewritten" // RB3: G's row is written on the first move only ("a user moves only once")
  | "activate-before-g-ack" // T activates before G's row names it: a token on a former home needs 3 redirects
  | "free-after-handoff"; // the handoff deletes U's bindings without a forwarding marker: D's query to S answers free

export interface Bounds { moves: number; sessions: number; revokes: number; pws: number; updates: number; deletes: number; adds: number; removes: number; crashes: number; abandons: number; member0: number }

const clone = (s: State): State => JSON.parse(JSON.stringify(s)) as State;
const bit = (x: number) => 1 << (x - 1);
/** The move's control messages have their own channel per pair, so a user message waiting for an activation never
 *  blocks the activation behind it (the head-of-line deadlock the model found). */
const CONTROL = new Set(["moveIn", "prepared", "abort", "activate", "fwdSet", "fwdAck"]);
const pairKey = (m: Msg) => (m.r ? "~" : `${CONTROL.has(m.t) ? "c" : "u"}${m.f}>${m.d}`);

export function moveModel(b: Bounds, bug?: Bug): Model<State> {
  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    const env = (label: string, next: State) => out.push({ label, actor: "env", chans: ["*"], kind: "fault", next });
    const prog = (label: string, actor: string, next: State) => out.push({ label, actor, chans: ["*"], kind: "progress", next });
    const home = s.c.findIndex((c) => c.st === ACTIVE);
    const send = (n: State, m: Msg) => n.net.push(m);

    // ---------------------------------------------------------------- environment: the operator and the clients
    if (home >= 0 && s.mv.st === 0 && s.n.mv < b.moves) {
      for (const to of SHARDS) {
        if (to === home || s.c[to]!.st === DELETED) continue;
        const n = clone(s);
        const c = n.c[home]!;
        c.st = FROZEN;
        n.n.mv++;
        n.n.ep++;
        n.mv = { st: 1, f: home, to, e: n.n.ep };
        send(n, { t: "moveIn", f: home, d: to, e: n.n.ep, s: { pw: c.pw, ss: c.ss, u: c.u, rf: bug === "movein-without-refs" ? 0 : c.rf, rv: bug === "movein-without-refs" ? 0 : c.rv } });
        env(`move ${NAME[home]} → ${NAME[to]}: freeze, moveIn e${n.n.ep}`, n);
      }
    }
    if (s.n.ab < b.abandons && (s.mv.st === 1 || (bug === "abandon-after-handoff" && s.mv.st >= 2))) {
      const n = clone(s);
      const S = s.mv.f;
      n.c[S]!.st = ACTIVE;
      n.n.ab++;
      send(n, { t: "abort", f: S, d: s.mv.to, e: s.mv.e });
      n.mv = { st: 0, f: 0, to: 0, e: 0 };
      env(`${NAME[S]} abandons move e${s.mv.e}`, n);
    }
    if (home >= 0) {
      const h = home;
      if (s.n.si < b.sessions) {
        const n = clone(s);
        const x = ++n.n.si;
        n.gs.ss |= bit(x);
        n.c[h]!.ss |= bit(x);
        n.tk[x - 1] = 1 << (bug === "fwd-only-legacy" ? G : h);
        n.gr[h]! |= bit(x);
        env(`sign-in on ${NAME[h]}: session ${x}`, n);
      }
      for (let x = 1; x <= s.n.si; x++) {
        if (!(s.gs.ss & bit(x))) continue;
        if (!(s.gr[h]! & bit(x))) {
          const n = clone(s);
          n.gr[h]! |= bit(x);
          env(`refresh of session ${x} on ${NAME[h]}'s DO path (grant)`, n);
        }
        if (s.n.rk < b.revokes) {
          const n = clone(s);
          n.n.rk++;
          n.gs.ss &= ~bit(x);
          n.c[h]!.ss &= ~bit(x);
          n.gr[h]! &= ~bit(x);
          for (const t of SHARDS) if (t !== h && s.tk[x - 1]! & (1 << t)) send(n, { t: "fwdDrop", f: h, d: t, x });
          env(`revoke session ${x} on ${NAME[h]}`, n);
        }
        if (!(s.tk[x - 1]! & (1 << h))) {
          const n = clone(s);
          n.tk[x - 1]! |= 1 << h;
          env(`session ${x}'s client gets its re-issued token (${NAME[h]})`, n);
        }
        if (s.tk[x - 1] !== 1 << h && s.tk[x - 1]! & (1 << h)) {
          const n = clone(s);
          n.tk[x - 1] = 1 << h;
          env(`session ${x}'s client drops its old token`, n);
        }
      }
      if (s.n.pw < b.pws) {
        const n = clone(s);
        n.n.pw++;
        n.c[h]!.pw++;
        n.gs.pw++;
        env(`password change on ${NAME[h]}`, n);
      }
      if (s.n.up < b.updates) {
        const n = clone(s);
        n.n.up++;
        const c = n.c[h]!;
        c.u++;
        n.gs.u++;
        send(n, { t: "sync", f: h, d: APP, u: c.u, dl: 0 });
        if (c.rf) send(n, { t: "userRow", f: h, d: O, u: c.u, h: BASE[h]! + c.u });
        env(`profile update on ${NAME[h]} (uver ${c.u})`, n);
      }
      if (s.n.dl < b.deletes) {
        const n = clone(s);
        n.n.dl++;
        const c = n.c[h]!;
        c.st = DELETED;
        c.u++;
        n.gs.u++;
        n.gs.live = 0;
        for (let x = 1; x <= s.n.si; x++) {
          if (!(s.gs.ss & bit(x))) continue;
          for (const t of SHARDS) if (t !== h && s.tk[x - 1]! & (1 << t)) send(n, { t: "fwdDrop", f: h, d: t, x });
        }
        n.gs.ss = 0;
        c.ss = 0;
        n.gr[h] = 0;
        send(n, { t: "sync", f: h, d: APP, u: c.u, dl: 1 });
        if (c.rf) send(n, { t: "userDeleted", f: h, d: O });
        send(n, { t: "release", f: h, d: DIR });
        if (h !== G) send(n, { t: "fwdDel", f: h, d: G });
        env(`delete U on ${NAME[h]}`, n);
      }
    }
    // O's add-member: register the reference with U's home first (an RPC routed by U's id), commit after the answer.
    if (s.o.rq === 0 && s.o.m === 0 && s.n.ad < b.adds) {
      if (bug === "refadd-async") {
        const srv = s.c.findIndex((c) => c.st === ACTIVE || c.st === FROZEN);
        if (srv >= 0) {
          const n = clone(s);
          n.n.ad++;
          n.o.m = 1;
          n.o.cu = s.c[srv]!.u;
          n.o.cs = BASE[srv]! + s.c[srv]!.u;
          n.o.sq++;
          send(n, { t: "refAdd", f: O, d: G, v: n.o.sq });
          env(`O adds U as a member (snapshot from ${NAME[srv]}), refAdd queued`, n);
        }
      } else {
        const n = clone(s);
        n.n.ad++;
        n.o.sq++;
        n.o.rq = 1;
        n.o.rv = n.o.sq;
        n.o.ru = -1;
        n.o.rs = -1;
        send(n, { t: "refAdd", f: O, d: G, v: n.o.sq, r: 1 });
        env(`O starts add-member: refAdd v${n.o.sq} to U's home`, n);
      }
    }
    if (s.o.m === 1 && s.o.rq === 0 && s.n.rm < b.removes) {
      const n = clone(s);
      n.n.rm++;
      n.o.m = 0;
      n.o.cu = -1;
      n.o.cs = -1;
      n.o.sq++;
      send(n, { t: "refDel", f: O, d: G, v: n.o.sq });
      env(`O removes U's member row: refDel v${n.o.sq}`, n);
    }
    if (s.o.rq !== 0 && s.n.cr < b.crashes) {
      const n = clone(s);
      n.n.cr++;
      n.o.rq = 0;
      env(`O crashes (its add-member request is lost)`, n);
    }
    if (bug === "token-fwd-expires") {
      for (const t of SHARDS) {
        if (s.c[t]!.st === GONE && s.c[t]!.ft) {
          const n = clone(s);
          n.c[t]!.ft = 0;
          env(`${NAME[t]}'s token forwarding rows expire with the old sessions`, n);
        }
      }
    }

    // ---------------------------------------------------------------- protocol steps
    if (s.o.rq === 2) {
      const n = clone(s);
      n.o.rq = 0;
      if (!s.o.tb) {
        n.o.m = 1;
        n.o.cu = s.o.ru;
        n.o.cs = s.o.rs;
        prog(`O commits the member row (uver ${s.o.ru})`, "O", n);
      } else prog(`O refuses the member row: U is tombstoned (USER_NOT_FOUND)`, "O", n);
    }
    if (bug === "activate-before-handoff" && s.mv.st === 4) {
      const n = clone(s);
      handoff(n, s.mv.f, s.mv.to, s.mv.e, false);
      n.mv = { st: 0, f: 0, to: 0, e: 0 };
      prog(`${NAME[s.mv.f]} hands off (after T activated)`, NAME[s.mv.f]!, n);
    }
    const seenPair = new Set<string>();
    for (let i = 0; i < s.net.length; i++) {
      const m = s.net[i]!;
      const pk = pairKey(m);
      if (!m.r) {
        if (seenPair.has(pk)) continue; // FIFO per pair: only the head is deliverable
        seenPair.add(pk);
      }
      const n = clone(s);
      n.net.splice(i, 1);
      const label = deliver(n, m);
      if (label !== null) prog(label, NAME[m.d]!, n);
    }
    return out;
  };

  /** The handoff on S: S stops serving U. */
  const handoff = (n: State, S: number, T: number, e: number, sendActivate: boolean) => {
    const c = n.c[S]!;
    c.st = GONE;
    c.sc = T;
    if (bug !== "handoff-without-feed-row") n.gr[S] = 0;
    if (bug !== "fwd-only-legacy") c.ft |= n.gs.ss;
    if (bug === "move-fires-triggers") n.net.push({ t: "sync", f: S, d: APP, u: c.u, dl: 1 });
    if (!sendActivate) {
      if (S === G) {
        n.gh = T;
        n.ge = e;
      }
      return;
    }
    if (S === G) {
      if (bug !== "fwd-only-legacy" && (bug !== "fwd-not-rewritten" || n.ge === 0)) {
        n.gh = T;
        n.ge = e;
      }
      n.net.push({ t: "activate", f: S, d: T, e });
      n.mv.st = 3;
    } else {
      n.net.push({ t: "fwdSet", f: S, d: G, e, h: T });
      n.mv.st = 2;
      if (bug === "activate-before-g-ack") {
        n.net.push({ t: "activate", f: S, d: T, e });
        n.mv.st = 3;
      }
    }
  };

  /** Applies a delivered message to n (already removed from the network). Null: not deliverable in this state. */
  const deliver = (n: State, m: Msg): string | null => {
    const at = (x: number) => NAME[x];
    switch (m.t) {
      case "moveIn": {
        const c = n.c[m.d]!;
        // T takes a moveIn only where U is not served, and only one newer than its copy (a late moveIn of an abandoned
        // move must not overwrite a copy that a later move activated: the third gap the model found).
        if (bug !== "serve-at-movein" && (c.st === ACTIVE || c.st === FROZEN || c.st === DELETED || c.ep >= m.e!)) return `${at(m.d)} refuses stale moveIn e${m.e}`;
        const prior = c.st === INCOMING ? c.pr : c.st;
        Object.assign(c, m.s!, { st: bug === "serve-at-movein" ? ACTIVE : INCOMING, ep: m.e!, pr: prior });
        if (bug === "move-fires-triggers") n.net.push({ t: "sync", f: m.d, d: APP, u: c.u, dl: 0 });
        n.net.push({ t: "prepared", f: m.d, d: m.f, e: m.e! });
        return `${at(m.d)} applies moveIn e${m.e} (INCOMING)`;
      }
      case "prepared": {
        if (!(n.mv.e === m.e && n.mv.st === 1 && n.c[m.f]!.st !== DELETED && n.c[m.d]!.st === FROZEN)) return `${at(m.d)} ignores prepared e${m.e}`;
        if (bug === "activate-before-handoff") {
          n.net.push({ t: "activate", f: m.d, d: m.f, e: m.e! });
          n.mv.st = 4;
          return `${at(m.d)} sends activate e${m.e} (still serving its frozen copy)`;
        }
        handoff(n, m.d, m.f, m.e!, true);
        return `${at(m.d)} hands off e${m.e} to ${at(m.f)}`;
      }
      case "fwdSet": {
        if (m.e! > n.ge && (bug !== "fwd-not-rewritten" || n.ge === 0)) {
          n.gh = m.h!;
          n.ge = m.e!;
        }
        n.net.push({ t: "fwdAck", f: G, d: m.f, e: m.e! });
        return `G's row → ${at(m.h!)} (e${m.e})`;
      }
      case "fwdAck": {
        if (n.mv.st !== 2 || n.mv.e !== m.e) return `${at(m.d)} ignores fwdAck e${m.e}`;
        n.net.push({ t: "activate", f: m.d, d: n.mv.to, e: m.e! });
        n.mv.st = 3;
        return `${at(m.d)} sends activate e${m.e}`;
      }
      case "activate": {
        const c = n.c[m.d]!;
        if ((c.st === INCOMING || (bug === "serve-at-movein" && c.st === ACTIVE)) && c.ep === m.e) {
          c.st = ACTIVE;
          if (n.mv.e === m.e && n.mv.st >= 3 && bug !== "activate-before-handoff") n.mv = { st: 0, f: 0, to: 0, e: 0 };
          n.net.push({ t: "rehome", f: m.d, d: DIR, e: m.e! });
          return `${at(m.d)} activates e${m.e}`;
        }
        return `${at(m.d)} ignores activate e${m.e}`;
      }
      case "abort": {
        const c = n.c[m.d]!;
        if (c.st === INCOMING && c.ep === m.e) c.st = c.pr;
        return `${at(m.d)} applies abort e${m.e}`;
      }
      case "rehome":
        if (n.dh !== -1 && m.e! > n.de) {
          n.dh = m.f;
          n.de = m.e!;
        }
        return `DIR rehomes the email entry to ${at(m.f)} (e${m.e})`;
      case "release":
        n.dh = -1;
        return `DIR releases the email entry`;
      case "fwdDel":
        n.gd = 1;
        return `G's row: U deleted`;
      case "fwdDrop":
        n.c[m.d]!.ft &= ~bit(m.x!);
        return `${at(m.d)} drops session ${m.x}'s token forwarding row`;
      case "sync": {
        const a = n.ap;
        if (bug === "sync-without-version" || bug === "move-fires-triggers") {
          a.u = m.u!;
          a.dl = m.dl!;
        } else if (m.u! > a.u) {
          a.u = m.u!;
          a.dl = m.dl!;
          if (m.dl && bug === "delete-without-tombstone") a.u = -1;
        } else return `APP skips stale sync uver ${m.u} from ${at(m.f)}`;
        if (m.dl) a.sd = 1;
        if (!m.dl) a.mx = Math.max(a.mx, m.u!);
        return `APP applies sync uver ${m.u}${m.dl ? " (delete)" : ""} from ${at(m.f)}`;
      }
      case "userRow": {
        const o = n.o;
        if (!o.m && o.rq !== 0) {
          // An add-member for U is pending: its registration is at the home, so this row is newer than its snapshot
          // or a duplicate. O keeps the newest with the request (revision 3's fix for the race the model found).
          if (m.u! > o.ru) {
            o.ru = m.u!;
            o.rs = m.h!;
          }
          return `O keeps userRow uver ${m.u} with its pending add-member`;
        }
        if (!o.m) return `O drops userRow uver ${m.u} (not referenced)`;
        if (bug === "per-shard-version" ? m.h! > o.cs : m.u! > o.cu) {
          o.cu = m.u!;
          o.cs = m.h!;
          return `O applies userRow uver ${m.u} from ${at(m.f)}`;
        }
        return `O skips stale userRow uver ${m.u} (seq ${m.h}) from ${at(m.f)}`;
      }
      case "userDeleted":
        n.o.m = 0;
        n.o.cu = -1;
        n.o.cs = -1;
        n.o.tb = 1;
        return `O applies userDeleted: member and copy deleted, U tombstoned`;
      case "refOk":
        if (n.o.rq === 1 && n.o.rv === m.v) {
          n.o.rq = 2;
          if (m.u! > n.o.ru) {
            n.o.ru = m.u!;
            n.o.rs = m.h!;
          }
        }
        return `O gets refOk v${m.v} (uver ${m.u})`;
      case "refBusy":
      case "refGone":
        if (n.o.rq === 1 && n.o.rv === m.v) n.o.rq = 0;
        return `O gets ${m.t} v${m.v}: add-member fails`;
      case "refAdd":
      case "refDel":
        return userMsg(n, m);
    }
    throw new Error(`unknown message ${m.t}`);
  };

  /** A message about U (refAdd, refDel) at an Auth shard: applied by the serving copy, forwarded by a former home. */
  const userMsg = (n: State, m: Msg): string | null => {
    const s = m.d;
    const c = n.c[s]!;
    const at = NAME[s];
    const fwd = (to: number, viaG: boolean) => {
      n.net.push({ ...m, f: s, d: to, g: viaG ? 1 : 0 });
      return `${at} forwards ${m.t} v${m.v} to ${NAME[to]}`;
    };
    const reply = (t: string, extra: Partial<Msg> = {}) => {
      if (m.r) n.net.push({ t, f: s, d: O, v: m.v!, r: 1, ...extra });
    };
    const deleted = () => {
      if (m.t === "refAdd") {
        if (bug === "refadd-async") return `${at} ignores refAdd v${m.v}: no such user`;
        reply("refGone");
      }
      return `${at} answers ${m.t} v${m.v}: U deleted`;
    };
    if (c.st === ACTIVE) {
      if (m.v! > c.rv) {
        c.rf = m.t === "refAdd" ? 1 : 0;
        c.rv = m.v!;
        n.gs.rf = c.rf;
        n.gs.rv = c.rv;
      }
      reply("refOk", { u: c.u, h: BASE[s]! + c.u });
      return `${at} applies ${m.t} v${m.v}`;
    }
    const busy = c.st === FROZEN || (c.st === INCOMING && (m.g || (s === G && (n.gh < 0 || n.gh === G))));
    if (busy) {
      if (m.t === "refDel" || !m.r) return null; // waits in the queue until the move ends
      reply("refBusy");
      return `${at} answers refAdd v${m.v}: AUTH_BUSY (moving)`;
    }
    if (c.st === DELETED) return deleted();
    const was = c.st === INCOMING ? c.pr : c.st;
    if (s === G) {
      if (n.gd) return deleted();
      if (n.gh < 0) return `${at} drops ${m.t} v${m.v}: no forwarding row`;
      return fwd(n.gh, true);
    }
    if (was === GONE && m.g) return fwd(c.sc, true);
    return fwd(G, false);
  };

  /** Where a request entering at `start` ends: serve (with the serving shard), busy, deleted, dead or loop. */
  const route = (s: State, start: number, x: number): { r: string; at: number; hops: number } => {
    let at = start;
    let viaG = false;
    for (let hops = 0; hops <= 4; hops++) {
      const c = s.c[at]!;
      if (c.st === ACTIVE || c.st === FROZEN) return { r: x > 0 && !(c.ss & bit(x)) ? "dead" : "serve", at, hops };
      // An INCOMING copy serves nothing and hides nothing: it answers AUTH_BUSY only where G's row or a former home's
      // successor names it; otherwise the shard routes as it did before the copy arrived.
      if (c.st === INCOMING && (viaG || (at === G && (s.gh < 0 || s.gh === G)))) return { r: "busy", at, hops };
      if (c.st === DELETED) return { r: "deleted", at, hops };
      const was = c.st === INCOMING ? c.pr : c.st;
      if (was === GONE && bug === "free-after-handoff" && x === -1) return { r: "free", at, hops };
      if (x > 0 && at === start && was === GONE && !(c.ft & bit(x))) return { r: "dead", at, hops };
      if (at === G) {
        if (s.gd) return { r: "deleted", at, hops };
        if (s.gh < 0 || s.gh === G) return { r: "dead", at, hops };
        at = s.gh;
        viaG = true;
      } else if (was === GONE && viaG) at = c.sc;
      else {
        at = G;
        viaG = false;
      }
    }
    return { r: "loop", at, hops: 5 };
  };

  const invariant = (s: State): string | null => {
    const serving = SHARDS.filter((i) => s.c[i]!.st === ACTIVE || s.c[i]!.st === FROZEN);
    if (serving.length > 1) return `W1 violated: two copies serve (${serving.map((i) => `${NAME[i]} ${ST[s.c[i]!.st]}`).join(", ")})`;
    for (const i of serving) {
      const c = s.c[i]!;
      const g = s.gs;
      if (c.pw !== g.pw || c.ss !== g.ss || c.u !== g.u || c.rf !== g.rf || c.rv !== g.rv) {
        return `W2 violated: ${NAME[i]} serves pw ${c.pw} sessions ${c.ss} uver ${c.u} ref ${c.rf}/v${c.rv}, committed pw ${g.pw} sessions ${g.ss} uver ${g.u} ref ${g.rf}/v${g.rv}`;
      }
    }
    for (const i of SHARDS) if (s.gr[i]! & ~s.gs.ss) return `W3 violated: a grant issued by ${NAME[i]} still honours a revoked session (${s.gr[i]! & ~s.gs.ss})`;
    if (s.gs.live) {
      const active = SHARDS.find((i) => s.c[i]!.st === ACTIVE);
      const entries: Array<[string, number, number]> = [["U's id", G, 0]];
      if (s.dh >= 0) entries.push(["the email entry", s.dh, -1]);
      for (let x = 1; x <= s.n.si; x++) {
        if (!(s.gs.ss & bit(x))) continue;
        for (const t of SHARDS) if (s.tk[x - 1]! & (1 << t)) entries.push([`session ${x}'s token tagged ${NAME[t]}`, t, x]);
      }
      for (const [what, start, x] of entries) {
        const r = route(s, start, x);
        if (active !== undefined) {
          if (r.r !== "serve" || r.at !== active || r.hops > 2) return `W4 violated: ${what} routes to ${r.r} at ${NAME[r.at]} in ${r.hops} redirects; U is ACTIVE on ${NAME[active]}`;
        } else if ((r.r !== "serve" && r.r !== "busy") || r.hops > 3) return `W4 violated: ${what} routes to ${r.r} at ${NAME[r.at]} in ${r.hops} redirects during a move`;
      }
    }
    if (!s.ap.dl && s.ap.u < s.ap.mx) return `W5 violated: APP applied uver ${s.ap.u} after uver ${s.ap.mx}`;
    if (s.ap.sd && !s.ap.dl) return `W5 violated: APP re-created a deleted user (uver ${s.ap.u})`;
    return null;
  };

  const quiescent = (s: State) => s.net.length === 0 && s.mv.st === 0 && s.o.rq === 0;
  const goal = (s: State) => {
    if (!quiescent(s)) return false;
    const active = SHARDS.filter((i) => s.c[i]!.st === ACTIVE);
    if (s.gs.live) {
      if (active.length !== 1) return false;
      const h = active[0]!;
      if (s.ap.dl || s.ap.u !== s.gs.u) return false;
      if (s.dh !== h) return false;
      if (s.o.m && (s.o.cu !== s.gs.u || !s.c[h]!.rf)) return false;
      return true;
    }
    return active.length === 0 && s.ap.dl === 1 && s.o.m === 0 && s.o.cu === -1;
  };

  const norm = (s: State): State => {
    // Messages of one pair keep their order; pairs (and RPCs) are sorted.
    const idx = s.net.map((m, i) => [m, i] as const);
    idx.sort((p, q) => {
      const a = pairKey(p[0]);
      const c = pairKey(q[0]);
      if (a !== c) return a < c ? -1 : 1;
      if (p[0].r) return JSON.stringify(p[0]) < JSON.stringify(q[0]) ? -1 : 1;
      return p[1] - q[1];
    });
    return { ...s, net: idx.map((p) => p[0]) };
  };
  const enc = new TextEncoder();
  const copy0 = (st: number): Copy => ({ st, pw: 0, ss: 0, u: 0, rf: 0, rv: 0, ep: 0, sc: -1, pr: 0, ft: 0 });
  return {
    name: `move${bug ? `:${bug}` : ""}`,
    initial: () => {
      const s: State = {
        c: [copy0(ACTIVE), copy0(NONE), copy0(NONE)],
        gh: -1, ge: 0, gd: 0,
        dh: G, de: 0,
        gr: [0, 0, 0],
        tk: [0, 0],
        mv: { st: 0, f: 0, to: 0, e: 0 },
        net: [],
        o: { m: 0, cu: -1, cs: -1, tb: 0, rq: 0, rv: 0, ru: 0, rs: 0, sq: 0 },
        ap: { u: 0, dl: 0, mx: 0, sd: 0 },
        gs: { live: 1, pw: 0, ss: 0, u: 0, rf: 0, rv: 0 },
        n: { mv: 0, si: 0, rk: 0, pw: 0, up: 0, dl: 0, ad: 0, rm: 0, cr: 0, ab: 0, ep: 0 },
      };
      if (b.member0) {
        // U is already a member of an org on O: the reference and O's copy exist (version 1 of O's counter).
        s.c[0]!.rf = 1;
        s.c[0]!.rv = 1;
        s.gs.rf = 1;
        s.gs.rv = 1;
        s.o = { ...s.o, m: 1, cu: 0, cs: BASE[0]!, sq: 1 };
      }
      return [s];
    },
    steps,
    canonical: (s) => ({ bytes: enc.encode(JSON.stringify(norm(s))), rename: (l: string) => l }),
    decode: (bytes) => JSON.parse(new TextDecoder().decode(bytes)) as State,
    show: (s) => {
      const c = s.c.map((x, i) => `${NAME[i]}:${ST[x.st]}${x.st === GONE ? `→${NAME[x.sc]}` : ""}(pw${x.pw} s${x.ss} u${x.u} ref${x.rf}/v${x.rv} e${x.ep}${x.ft ? ` ft${x.ft}` : ""})`).join(" ");
      const net = s.net.map((m) => `${m.t}${m.e ? `e${m.e}` : ""}${m.v ? `v${m.v}` : ""}${m.u !== undefined ? `u${m.u}` : ""} ${NAME[m.f]}→${NAME[m.d]}`).join(", ");
      return `${c} | G→${s.gh < 0 ? "-" : NAME[s.gh]}${s.gd ? " deleted" : ""} dir→${s.dh < 0 ? "-" : NAME[s.dh]} grants[${s.gr.join(",")}] tokens[${s.tk.join(",")}] | O{member ${s.o.m} copy u${s.o.cu} tomb ${s.o.tb} req ${s.o.rq}} APP{u${s.ap.u}${s.ap.dl ? " deleted" : ""}} | truth{live ${s.gs.live} pw${s.gs.pw} s${s.gs.ss} u${s.gs.u}} | net[${net}]`;
    },
    invariant,
    goal,
    vector: [
      ["copies", 6 ** 3 * 4 ** 3 * 4 ** 3 * 8 ** 3 * 4 ** 3],
      ["routing", 4 * 4 * 2 * 4 * 4],
      ["sessions", 8 ** 3 * 8 ** 2],
      ["move", 5 * 3 * 3 * 4],
      ["org", 2 * 8 * 2 * 3 * 8],
      ["app", 8 * 2 * 8 * 2],
      ["net", 2 ** 20],
    ],
  };
}

const NOTHING: Bounds = { moves: 1, sessions: 0, revokes: 0, pws: 0, updates: 0, deletes: 0, adds: 0, removes: 0, crashes: 0, abandons: 0, member0: 0 };
export const JOBS: Array<{ label: string; bounds: Bounds }> = [
  // One move against the user's own actions: sign-ins, refresh grants, a revocation, a password change, a profile
  // update, a delete, and an abandon.
  { label: "R1 one move, user actions", bounds: { ...NOTHING, moves: 2, sessions: 2, revokes: 1, pws: 1, updates: 1, deletes: 1, abandons: 1 } },
  // One move with U a member of an org on O from the start: refs, O's copy and APP follow the move.
  { label: "R2 one move, org member", bounds: { ...NOTHING, moves: 1, sessions: 1, updates: 2, deletes: 1, removes: 1, member0: 1 } },
  // Add-member racing the move and the delete (RA7), with O crashing mid-request.
  { label: "R3 one move, add-member", bounds: { ...NOTHING, moves: 1, updates: 1, deletes: 1, adds: 2, removes: 1, crashes: 1 } },
  // Two moves (A → B → C, or back to A): forwarding is rewritten, tokens of every former home resolve.
  { label: "R4 two moves, sessions", bounds: { ...NOTHING, moves: 2, sessions: 2, revokes: 1, updates: 1, deletes: 1 } },
  // Two moves with an org member and an abandon.
  { label: "R5 two moves, org member, abandon", bounds: { ...NOTHING, moves: 3, updates: 1, deletes: 1, removes: 1, abandons: 1, member0: 1 } },
];

export const SEEDED: Array<{ bug: Bug; finding: string; bounds: Bounds }> = [
  { bug: "fwd-only-legacy", finding: "RA1", bounds: { ...NOTHING, sessions: 1 } },
  { bug: "activate-before-handoff", finding: "RA3", bounds: { ...NOTHING } },
  { bug: "handoff-without-feed-row", finding: "RA3", bounds: { ...NOTHING, sessions: 1, revokes: 1 } },
  { bug: "abandon-after-handoff", finding: "RA3", bounds: { ...NOTHING, abandons: 1 } },
  { bug: "token-fwd-expires", finding: "RA4", bounds: { ...NOTHING, sessions: 1 } },
  { bug: "movein-without-refs", finding: "RA5", bounds: { ...NOTHING, member0: 1 } },
  { bug: "delete-without-tombstone", finding: "RA6", bounds: { ...NOTHING, updates: 1, deletes: 1 } },
  { bug: "refadd-async", finding: "RA7", bounds: { ...NOTHING, moves: 0, deletes: 1, adds: 1 } },
  { bug: "move-fires-triggers", finding: "RB1 (1)", bounds: { ...NOTHING } },
  { bug: "sync-without-version", finding: "RB1 (2)", bounds: { ...NOTHING, updates: 2 } },
  { bug: "per-shard-version", finding: "RB1 (3)", bounds: { ...NOTHING, updates: 1, member0: 1 } },
  { bug: "serve-at-movein", finding: "RB1 (4)", bounds: { ...NOTHING, abandons: 1 } },
  { bug: "fwd-not-rewritten", finding: "RB3", bounds: { ...NOTHING, moves: 2, sessions: 1 } },
  { bug: "activate-before-g-ack", finding: "RB3 (hop bound)", bounds: { ...NOTHING, moves: 2, sessions: 1 } },
  { bug: "free-after-handoff", finding: "RB1 (4), the binding", bounds: { ...NOTHING } },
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
  return { seeded, only };
};

const main = () => {
  const g = globalThis as unknown as { process: { exitCode?: number; argv: string[]; env: Record<string, string | undefined> } };
  const proc = g.process;
  const argv = proc.argv;
  const BUDGET = 5_000_000;
  const end = (ran: number) => {
    if (ran === 0) {
      console.error("nothing ran");
      proc.exitCode = 1;
    }
  };
  const parsed = parseArgs(argv.slice(2), JOBS.map((j) => j.label), SEEDED.map((b) => b.bug));
  if (typeof parsed === "string") {
    console.error(`${parsed}\nusage: bun <model>.ts [--job <label>] | --seeded [--job <bug>]`);
    proc.exitCode = 2;
    return;
  }
  const { seeded: seededOnly, only } = parsed;
  // Counts the checks that ran: a run that checked nothing must not exit 0, whatever the arguments were.
  let ran = 0;
  if (!seededOnly) {
    for (const { label, bounds } of JOBS) {
      if (only !== undefined && label !== only) continue;
      ran++;
      try {
        console.log(`${label}: ${formatStats(check(moveModel(bounds), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 900_000 }))}`);
      } catch (e) {
        const what = e instanceof Violation ? "FAIL" : "UNCHECKED";
        console.log(`${what} ${label}: ${e instanceof Error ? e.message.split("\n").slice(0, proc.env.SHOW_TRACES ? 200 : 1).join("\n") : String(e)}`);
        proc.exitCode = 1;
      }
    }
  }
  if (only !== undefined && !seededOnly) return end(ran);
  for (const { bug, finding, bounds } of SEEDED) {
    if (only !== undefined && bug !== only) continue;
    ran++;
    const t0 = performance.now();
    try {
      check(moveModel(bounds, bug), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 60_000 });
      console.log(`NOT CAUGHT ${bug} (${finding})`);
      proc.exitCode = 1;
    } catch (e) {
      if (!(e instanceof Violation)) {
        console.log(`INCONCLUSIVE ${bug}: ${e instanceof Error ? e.message : String(e)}`);
        proc.exitCode = 1;
        continue;
      }
      console.log(`caught ${bug} (${finding}) in ${Math.round(performance.now() - t0)} ms: ${e.property.split("\n")[0]} [trace of ${e.trace.length - 1} steps]`);
      if (proc.env.SHOW_TRACES) console.log(e.trace.join("\n"));
    }
  }
  end(ran);
};

if ((import.meta as unknown as { main?: boolean }).main) main();
