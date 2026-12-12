// #217 c5a2: a copy of model R (docs/spikes/auth-sharding/move-model.ts, revision 6), moved here so that its no-move
// part runs in CI's `auth model` row (docs/design/auth-sharding.md §17 c5a, §18, D-52): `move-model.test.ts` runs
// jobs R2 and R3 with `moves: 0` and the seeds they rely on at `moves: 0`, each after its baseline. The move jobs and
// their seeds stay in the spike for #327; this copy keeps them, unchanged, so c5c (R17–R19) and #327 share it. Two
// points align it with the code of c5a2 (`packages/auth/src/shards/refs.ts`), recorded in the design's "c5a2 as built":
//   1. O answers a `userRow` for a user it no longer references with a `refDel` (the spike dropped it). Changed here.
//   2. O keeps a `userRow` from the moment its registration is sent (`rq = 1`) to its commit, and the newer of it and
//      the answer is what commits. Unchanged: the code now has that state (`_ember_auth_ref_inflight`). One difference
//      is left: after a crash the model's request is gone at once (`rq = 0`), while the code keeps its in-flight row
//      for up to 60 s, keeping (rather than answering) a `userRow` meanwhile; the home then lists O until the next
//      update or the user's delete, a superset (c5a1-4).
// Besides those, one type annotation (`parseArgs`'s `only`) so that the copy compiles under the package's strict
// options; no behaviour changes.
// What the model says of the app shard (APP: profile sync, session events, the inbox, restores) is checked here only as
// the model's own logic: no app-side code exists before c5c, and c5c must check that part against its code (gotcha
// #379 B1), as c5a2 did for O's side.
//
// Model R: the move protocol of the sharded Auth DO (docs/design/auth-sharding.md §11.3, revision 4). It moves one
// user U, with its sessions, its org-tier references, its versions, its API key and its directory binding, from its
// home S to a target T, while U signs in, refreshes, is revoked, changes its password and its profile, is added to and
// removed from an org, and is deleted, and while a rival user V signs up with U's key K (revision 4: the directory side
// of the move, re-check findings RC1 and RB3-1).
//
// Shards: A, B and C are Auth shards. A is G, the shard U's id names (its tag; shard 0 for a legacy id); U starts on A.
// O is an org shard holding (or adding) a member row for U, APP is the app shard that receives U's profile sync, DIR
// is D(K), the directory shard of U's key K (the email, or any other key U holds).
//
// The directory side (§5 and §11.3.3 steps 2, 3, 6 and 7). D's entry for K is (home, binding, epoch of the last
// rehome, disputed). U's binding b = 1 lives on U's home as a row of `_ember_auth_bindings`; the move copies it, and the
// handoff leaves a moved marker on S. V's sign-up with K is an environment step at D: a free entry is granted to V
// (binding 2); an entry held by U is disputed and D sends `query(b)` to its home. A copy that serves U answers `held`;
// a moved marker answers `moved(successor)`, and D asks the successor; an INCOMING copy makes the query wait; a shard
// with no binding for b (U deleted there, or never there) fences b and answers `free`, and D grants K to V. `rehome`
// travels in T's control queue and `release` in its user queue, so a release can overtake the rehome. The protocol of
// §5 itself (reservations, grants, fencing, crashes) is §5's model; this one checks what a move adds to it.
//
// A copy of U on an Auth shard is one of: ACTIVE (serves reads and writes), FROZEN (the source of a move in progress:
// serves reads, refuses writes with AUTH_BUSY), INCOMING (the target's copy before activation: serves nothing), GONE
// (a former home: keeps forwarding rows and forwards), DELETED (U was deleted here).
//
// The move of U from S to T (each step one SQLite transaction plus the messages it writes to its per-target queue):
//   freeze (S)            S: FROZEN, epoch e := e + 1; moveIn(e, snapshot) → T. While FROZEN, S serves reads and
//                         issues refresh grants (no slide); a sign-in or any write answers AUTH_BUSY (re-check RB3-2).
//   moveIn (T)            T: INCOMING copy of the snapshot (sessions re-keyed, the old tokens kept as aliases, U's
//                         bindings and API keys), journal, replica and uniqueness triggers suppressed; prepared(e) → S
//   prepared (S)          handoff: S: GONE (U's rows deleted with triggers suppressed, forwarding rows written for U's id,
//                         every live session's old token and every API key's id and hash, U's bindings kept as moved
//                         markers, one `u:` feed row that invalidates every grant S issued);
//                         if S is G, G's row := T locally and activate(e) → T; else fwdSet(e, T) → G
//   fwdSet (G)            G's row := T if e is newer; fwdAck(e) → S
//   fwdAck (S)            activate(e) → T
//   activate (T)          T: ACTIVE; rehome(e, b) → DIR (control queue)
//   abandon (S)           only while FROZEN (before the handoff): S: ACTIVE again; abort(e) → T
//   abort (T)             an INCOMING copy of epoch e is dropped (T returns to its prior state)
//
// Queues are per (source, target) pair: FIFO, and exactly once at the receiver (its per-source sequence check), so the
// model delivers each pair's messages in order and reorders across pairs. The move's control messages use a queue of
// their own per pair, apart from the user messages a shard forwards. Every step is one transaction, so a crash
// between steps is a delay, which the interleavings cover; what a crash loses is a request in progress (O's add-member,
// modeled). `refAdd` is a request-time RPC: unordered, possibly late.
//
// Routing (the Worker): a request by U's id starts at G; by a session token or an API key's id, at the shard its tag
// names; by email, at the entry's home. A shard that serves U answers; INCOMING answers AUTH_BUSY; a GONE shard forwards: G by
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
//   U1  no key bound to two users: V never holds K while U lives;
//   U2  the entry names the holder: while U lives, D's entry for K is U's binding; while V holds K, it is V's;
//   W1  one writer: at most one copy serves (ACTIVE or FROZEN);
//   W2  no lost committed write: a serving copy holds the latest committed password, sessions, version and references;
//   W3  revocation reaches every live session: no grant the Worker would honour names a revoked session;
//   W4  routing resolves: while U lives, every entry point (U's id, the email's entry, every token a client still holds
//       for a live session, U's API key) reaches the serving copy within 2 redirects when a copy is ACTIVE, and otherwise reaches a
//       serving copy or AUTH_BUSY within 3, never a dead end or a loop;
//   W5  per-user order at APP: an older version is never applied over a newer one, and a deleted user is never
//       re-created;
//   W7  a command applies at most once (CodeRabbit r4830965208): a client command carries an id, the home that applies
//       it keeps a dedup row for U, and the move copies those rows, so a re-send that reaches T after the move (the ack
//       from S was lost) is answered from the row instead of applied again;
//   W8  no head-of-line wait (revision 5, RB4-3, RB4-4, A4-4, A4-5): a message for another user (V) never waits in a
//       queue behind one of U's that cannot be delivered yet. Messages for U that must wait (at a FROZEN or INCOMING
//       copy, or a session event ahead of its `sev`) are taken off the queue into a per-user table at the receiver.
//       In the correct model no delivery is refused at a queue head, so W8 can fail only in a seed (A5-9): the seeds
//       `wait-at-queue-head` and `sev-refuse-at-head` show it is not vacuous.
// Liveness (the checker's F12 pass, client and operator actions are environment steps): the protocol's own steps
// always reach a quiescent state (no message, no move, no org request in flight), and a quiescent state is consistent:
//   W6  no INCOMING copy is left, no dispute is open, and: while U lives, one ACTIVE copy, APP holds U's latest
//       version, the entry for K names the home, and O's member row (if any) has U's latest version and is in the home's
//       references (org refs complete), APP's session ids are the current ones (every `sessionRekeyed` applied after
//       the session events queued before it, CodeRabbit r4830965226), and a sent command is acknowledged and applied
//       once; once U is deleted: APP holds the deletion, and O holds no member row and no copy of U.
//
// Revision 5 (re-checks A and B of revision 4):
//   - Two users (bounds `vmoves`, `third`, `vmsgs`). V, the rival, is homed on C once it holds K and may move once
//     (atomically: V's own move is the one this model checks for U), leaving a moved marker for its binding; a third
//     user W may then sign up with K. D's last-rehome epoch belongs to the entry's binding: it is reset whenever the
//     binding changes, and `markerCheck` also requires the entry not to name the asking shard (A4-2). `vmsgs` sends
//     messages for V on the pairs where U's messages can wait (D → shard, G → shard, O → G, shard → APP) for W8.
//   - Per-user waiting tables (`wt`) at FROZEN and INCOMING copies, replayed at the handoff, the abandon, the
//     activation or the abort (RB4-4); a per-user reorder buffer (`ap.bf`) at APP for session events (A4-4, RB4-3).
//   - API key deletion (bound `keyDels`, RB4-8): `keyGone` goes to every former home that holds a forwarding row for
//     the key (`kh`, carried in the snapshot), not only to the shard the key's id names.
//
// Revision 6 (re-checks A and B of revision 5):
//   - Session-event gap recovery (A5-1, RB5-2). A gap at APP (a buffered event ahead of `ap.q`) arms a timer; when it
//     fires (any time: the bound is a delay, which the interleavings cover) APP sends `resync` by U's id, routed like
//     any message about U, and the serving copy answers `snap { q: its sq, sv: the live sessions' ids, u, dl }` on its
//     own pair to APP, behind the events it sent. APP applies a snap only if its `q` is newer than `ap.q` (sessions)
//     and its `u` newer than `ap.u` (profile), drops buffered events up to `q`, applies the rest in order, and records
//     the resync. Two faults: `losses` drops an acknowledged session event at APP that has a later one behind it (a
//     loss with nothing behind it is invisible until U's next event, which then opens the gap), and `restores`
//     rewinds APP to a bookmark (a point-in-time restore: session ids, `sev`, buffered events and profile together).
//     A restore sends `audit` to every Auth shard; a shard that holds U's rows answers it as a `resync` (a FROZEN or
//     INCOMING copy holds it in U's waiting table, a former home forwards it, a shard that never had U ignores it).
//   - Profile sync applies the newest `uver` on arrival (last writer by `uver`), never in strict order (A5-5).
//   - Probe `one-fifo-per-pair` (RB5-12): control and user messages share one FIFO per pair, with the waiting tables.
//
// Revision 4, CodeRabbit on revision 4 (review 6228315064):
//   - Commands (bound `cmds`): the client sends one command by U's id, and re-sends it (at most `cmds` sends in all)
//     while it has no ack, which is the lost ack; the dedup row (`dd`) is part of the snapshot.
//   - Session events (bound `events`): the home emits `created` at a sign-in and `revoked` at a revocation, and T emits
//     one `sessionRekeyed(old → new)` per live session when it activates. Each carries U's event sequence `sq`, which
//     is part of the snapshot; APP applies only the next one and refuses any other, which the queue retries, so T's
//     events wait for S's (`ap.q`).
//   - Moved markers (bound `markers`): a former home's marker is dropped only when D answers `markerCheck` with
//     `markerOk`: no dispute is open and the entry's last rehome is the move's own or newer (`de >= mk`), so D never
//     again asks this shard, and no `moved(S)` answer is in flight. At most `markers` checks are sent.
//
// Run: `bun packages/auth/test/move-model/model.ts [--seeded | --probes] [--job <label>]`, one job per heavy-lock
// acquisition. CI runs only the no-move part (`move-model.test.ts`).

import { check, formatStats, Violation, type Model, type Step } from "../../../runtime/test/directory-model/checker.ts";

const NONE = 0, ACTIVE = 1, FROZEN = 2, INCOMING = 3, GONE = 4, DELETED = 5;
const ST = ["none", "ACTIVE", "FROZEN", "INCOMING", "GONE", "DELETED"];
const G = 0; // U's id names shard A
const O = 3, APP = 4, DIR = 5, V = 6, CL = 7, W = 8;
const NAME = ["A", "B", "C", "O", "APP", "DIR", "V", "CL", "W"];
/** V's home once it holds K, in the two-user jobs (bound `vmoves`). */
const VHOME = 2;
/** The sequence a deleted user's resync answers with: no later session event can follow (revision 6). */
const DELETED_SEV = 99;
const SHARDS = [0, 1, 2];
/** Per-shard journal sequence base (seeded bug "per-shard-version"): shard A is old, so its sequence is high. */
const BASE = [10, 0, 0];

/** What a copy holds: password, sessions, uver, org ref and its version, U's binding for K (bd), U's API key row (kr),
 *  and the session tokens it accepts (ac: bit 3·(x − 1) + t for session x's token tagged with shard t, its own or an
 *  alias of a re-keyed one; CodeRabbit r4830239382). */
interface Snap { pw: number; ss: number; u: number; rf: number; rv: number; bd: number; kr: number; ac: number; dd: number; sq: number; kh: number }
/** ft: per-session token forwarding rows; fk: the API key's forwarding row (by id and hash), on a former home; mk: the
 *  moved marker's move epoch (0: none), with the bound `markers` only. Snap's dd: the dedup row of command 1; sq: U's
 *  session event sequence; kh: the former homes holding a forwarding row for U's API key. wt: U's messages waiting at
 *  this copy (the per-user waiting table, revision 5). */
interface Copy extends Snap { st: number; ep: number; sc: number; pr: number; ft: number; fk: number; mk: number; wt: Msg[] }
/** q: a session event's sequence; k: its kind (1 created, 2 revoked, 3 rekeyed, from tag u to tag h); sv: a resync
 *  snapshot's session ids (revision 6). */
interface Msg { t: string; f: number; d: number; e?: number; x?: number; u?: number; h?: number; v?: number; dl?: number; r?: number; g?: number; q?: number; k?: number; s?: Snap; sv?: number[] }
/** APP's state at a bookmark: what a point-in-time restore rewinds (revision 6). */
interface Bookmark { u: number; dl: number; mx: number; sd: number; q: number; sv: number[]; bf: Msg[] }
interface State {
  c: Copy[];
  gh: number; ge: number; gd: number; // G's forwarding row: home (-1: none), its epoch, U deleted
  ky: { h: number; b: number; de: number; q: number }; // D's entry for K: home (-1 none, V), binding (0 free, 1 U, 2 V), last rehome's epoch, disputed
  vh: number; // V holds K
  ak: number; // the shard U's API key id is tagged with (-1: no key)
  gr: number[]; // per shard: sessions with a grant the Worker honours (bit x-1), issued by that shard
  tk: number[]; // per session: the shards whose tagged token for it some client still holds
  mv: { st: number; f: number; to: number; e: number }; // 0 none, 1 frozen, 2 waiting for G, 3 activating, 4 (bug) T active, S not yet handed off
  net: Msg[];
  o: { m: number; cu: number; cs: number; tb: number; rq: number; rv: number; ru: number; rs: number; sq: number };
  ap: { u: number; dl: number; mx: number; sd: number; q: number; sv: number[]; bf: Msg[]; rs: number; nr: number; bk: Bookmark | null }; // q: last session event applied; sv: per session, the tag of the id APP knows (-1 none); bf: U's buffered events; rs: a resync is outstanding; nr: resyncs recorded; bk: a bookmark (revision 6)
  gs: { live: number; pw: number; ss: number; u: number; rf: number; rv: number; bd: number; kr: number; om: number; sid: number[] }; // the committed truth (om: U is a member on O; sid: per session, its current id's tag)
  cm: { st: number; sn: number; ca: number }; // the client's command: 0 not sent, 1 sent, 2 acknowledged; sends; times applied
  vs: { h: number; e: number; mk: number; me: number; n: number }; // V: home (-1: none), its move epoch, its marker's shard (-1) and epoch, moves
  wh: number; // W holds K
  lg: number; // legacy key: 0 none, 1 the backfill's adopt is in flight, 2 adopted
  n: { mv: number; si: number; rk: number; pw: number; up: number; dl: number; ad: number; rm: number; cr: number; ab: number; ep: number; rv: number; ak: number; mc: number; w: number; vm: number; kd: number; pk: number; bm: number; rr: number; ls: number };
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
  | "free-after-handoff" // the handoff deletes U's bindings without a moved marker: D's query to S answers free
  // Revision 4, the directory side of the move (RC1, RB3-1):
  | "movein-without-bindings" // the snapshot omits `_ember_auth_bindings`: T answers D's query free
  | "guard-skips-commit-triggers" // the moving guard covers journal and replica triggers only: §5.1's commit trigger refuses moveIn
  | "query-incoming-free" // an INCOMING copy answers D's query from its serving copies (none): free
  | "rehome-without-req-guard" // D applies a rehome whatever its entry's binding: a late rehome re-binds a released key
  // Revision 4, sign-in while frozen (RB3-2) and API keys (RC3):
  | "signin-while-frozen" // S serves a sign-in on its FROZEN copy: the session is not in the snapshot
  | "apikey-fwd-by-hash-only" // the handoff forwards API keys by hash only, not by id (the JWT `sid` of a key)
  // Revision 4, regressions for the gaps model R found and RB1 case 5's fixes (RC15):
  | "incoming-hides-g" // gap 1: an INCOMING copy on G answers AUTH_BUSY although G's row names an active home
  | "pending-add-drops-row" // gap 2: O drops a userRow while its add-member is pending
  | "movein-without-epoch-check" // gap 3: T takes any moveIn where it serves no copy, whatever its epoch
  // gap 4's seed `shared-fifo` (revision 3's queues: one FIFO per pair and waits at its head) is retired in revision 6
  // (RB5-12): with the waiting tables a shared FIFO passes (probe `one-fifo-per-pair`), and a wait at a queue head is
  // `wait-at-queue-head`'s bug, which W8 catches.
  | "one-fifo-per-pair" // probe, not a seed (RB5-12): one FIFO per pair, with revision 5's waiting tables; expected to pass
  | "abort-unordered" // RB1 case 5: abort does not travel behind its moveIn
  | "gone-drops-user-msg" // RB1 case 4: a former home drops a user message instead of forwarding it
  // Revision 4, CodeRabbit on revision 3:
  | "movein-without-aliases" // r4830239382: T re-keys sessions but keeps no alias for the old tokens
  | "move-deletes-member" // r4830239424: the handoff sends userDeleted to O, which drops a live member
  | "adopt-checks-home-only" // r4830239313: D adopts a legacy key over an entry with the same home and another binding
  | "rebalance-before-backfill" // RB3-12: a move starts while the backfill's adopt is in flight
  // Revision 4, CodeRabbit on revision 4 (review 6228315064):
  | "movein-without-dedup" // r4830965208: the snapshot omits U's command dedup rows: a re-send after the move applies again
  | "rekey-unordered" // r4830965226: APP applies session events in arrival order: T's rekey overtakes S's queued event
  | "marker-drop-fixed" // r4830965246: a moved marker expires at a fixed age, whatever D's entry names
  // Revision 5:
  | "rehome-epoch-across-binding" // A4-2: the entry keeps the last rehome's epoch across a change of binding, and markerCheck tests the epoch only
  | "wait-at-queue-head" // RB4-4, A4-5: a message for U waits at the head of its queue while U is FROZEN or INCOMING
  | "sev-refuse-at-head" // A4-4, RB4-3: APP refuses an early session event at the head of the pair's queue
  | "session-event-parks" // A4-4: a session event delivery parks after its retries
  | "keygone-to-origin-only" // RB4-8: keyGone goes only to the shard the key's id names
  // Revision 6:
  | "gap-waits-for-operator" // A5-1, RB5-2: revision 5: a gap at APP waits for an operator's skip (no resync timer)
  | "restore-without-audit" // A5-1, RB5-2: a restore of APP sends no audit: events in the rewound window are lost silently
  | "resync-overwrites-newer" // A5-1: APP applies a resync snapshot whatever its sequence: an older snapshot overwrites a newer one
  | "handoff-drops-waiting" // RB5-14: the handoff drops S's waiting table instead of forwarding it
  | "abort-drops-waiting" // RB5-14: the abort drops T's waiting table instead of replaying it
  | "rehome-epoch-kept" // RB5-13: A4-2's first half only: the entry keeps the last rehome's epoch across a change of binding
  | "marker-check-ignores-home"; // RB5-13: A4-2's second half only: markerCheck does not test that the entry names another shard

export interface Bounds {
  moves: number; sessions: number; revokes: number; pws: number; updates: number; deletes: number; adds: number; removes: number; crashes: number; abandons: number; member0: number;
  /** Client steps against a FROZEN copy: refresh grants (served) and sign-ins (AUTH_BUSY). */
  frozen: number;
  /** V's sign-up attempts with U's key K. */
  rivals: number;
  /** U creates an API key (at most this many times). */
  keys: number;
  /** K is a legacy key: D has no entry until the backfill's adopt (queued on G) lands; V's sign-up meanwhile asks the
   *  legacy probe on shard 0 (= G), and V's row lives on shard 0 too (CodeRabbit r4830239313). */
  legacy: number;
  /** Sends of one client command (0: none; 2: a send and one re-send after a lost ack). */
  cmds: number;
  /** 1: session events reach APP (created, revoked, sessionRekeyed). */
  events: number;
  /** Moved-marker checks a former home may send to D (0: markers never expire). */
  markers: number;
  /** Revision 5: V's moves once it holds K (0 or 1; V is then homed on C). */
  vmoves: number;
  /** Revision 5: sign-ups with K by a third user W, once V holds K. */
  third: number;
  /** Revision 5: messages for V on the pairs where U's messages can wait. */
  vmsgs: number;
  /** Revision 5: deletions of U's API key. */
  keyDels: number;
  /** Revision 6: point-in-time restores of APP to a bookmark (A5-1, RB5-2). */
  restores: number;
  /** Revision 6: acknowledged session events lost at APP, each with a later event behind it (A5-1, RB5-2). */
  losses: number;
}

const clone = (s: State): State => JSON.parse(JSON.stringify(s)) as State;
const bit = (x: number) => 1 << (x - 1);
/** The alias bit of session x's token tagged with shard t. */
const tok = (x: number, t: number) => 1 << (3 * (x - 1) + t);
const toks = (x: number) => 7 << (3 * (x - 1));
/** The move's control messages have their own channel per pair. Revision 3 needed it against a head-of-line deadlock;
 *  since revision 5 the waiting tables prevent that deadlock, and the probe `one-fifo-per-pair` passes without the
 *  split, so it is defence in depth (A5-8, RB5-12). */
const CONTROL = new Set(["moveIn", "prepared", "abort", "activate", "fwdSet", "fwdAck", "rehome"]);

export function moveModel(b: Bounds, bug?: Bug): Model<State> {
  // Two sessions at most: `tk` has two entries and the alias bits `tok` give each session three (CodeRabbit r4830965274).
  if (b.sessions > 2) throw new Error(`model R tracks at most 2 sessions, got ${b.sessions}`);
  // V has one marker slot.
  if (b.vmoves > 1) throw new Error(`model R moves V at most once, got ${b.vmoves}`);
  const oldEpochs = bug === "rehome-epoch-across-binding" || bug === "rehome-epoch-kept";
  /** RB5-13: markerCheck's second half (the entry must not name the asking shard) can be seeded on its own. */
  const noHomeTest = bug === "rehome-epoch-across-binding" || bug === "marker-check-ignores-home";
  /** The last-rehome epoch an entry keeps when its binding changes (A4-2: reset; revision 4 kept it). */
  const keepDe = (de: number) => (oldEpochs ? de : 0);
  /** Hands K to the disputing or signing-up user: 2 (V) or 3 (W). */
  const grantTo = (n: State, who: number, de: number) => {
    if (who === 2) {
      n.vh = 1;
      if (b.vmoves) n.vs.h = VHOME;
      n.ky = { h: b.vmoves ? VHOME : b.legacy ? G : V, b: 2, de: keepDe(de), q: 0 };
    } else {
      n.wh = 1;
      n.ky = { h: W, b: 3, de: keepDe(de), q: 0 };
    }
  };
  /** Messages for another user than U (V or W): W8's subjects. */
  const otherUser = (m: Msg) => m.t === "vmsg" || ((m.t === "query" || m.t === "held" || m.t === "free" || m.t === "moved") && m.v! >= 2);
  const pairKey = (m: Msg) => (m.r ? "~" : `${CONTROL.has(m.t) && bug !== "one-fifo-per-pair" ? "c" : "u"}${m.f}>${m.d}`);
  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    const env = (label: string, next: State) => out.push({ label, actor: "env", chans: ["*"], kind: "fault", next });
    const prog = (label: string, actor: string, next: State) => out.push({ label, actor, chans: ["*"], kind: "progress", next });
    const home = s.c.findIndex((c) => c.st === ACTIVE);
    const send = (n: State, m: Msg) => n.net.push(m);

    // ---------------------------------------------------------------- environment: the operator and the clients
    if (home >= 0 && s.mv.st === 0 && s.n.mv < b.moves && (s.lg !== 1 || bug === "rebalance-before-backfill")) {
      for (const to of SHARDS) {
        if (to === home || s.c[to]!.st === DELETED) continue;
        const n = clone(s);
        const c = n.c[home]!;
        c.st = FROZEN;
        n.n.mv++;
        n.n.ep++;
        n.mv = { st: 1, f: home, to, e: n.n.ep };
        send(n, { t: "moveIn", f: home, d: to, e: n.n.ep, s: { pw: c.pw, ss: c.ss, u: c.u, rf: bug === "movein-without-refs" ? 0 : c.rf, rv: bug === "movein-without-refs" ? 0 : c.rv, bd: bug === "movein-without-bindings" ? 0 : c.bd, kr: c.kr, ac: c.ac, dd: bug === "movein-without-dedup" ? 0 : c.dd, sq: c.sq, kh: c.kh } });
        env(`move ${NAME[home]} → ${NAME[to]}: freeze, moveIn e${n.n.ep}`, n);
      }
    }
    if (s.n.ab < b.abandons && (s.mv.st === 1 || (bug === "abandon-after-handoff" && s.mv.st >= 2))) {
      const n = clone(s);
      const S = s.mv.f;
      n.c[S]!.st = ACTIVE;
      n.n.ab++;
      replay(n, S);
      send(n, { t: "abort", f: S, d: s.mv.to, e: s.mv.e, ...(bug === "abort-unordered" ? { r: 1 } : {}) });
      n.mv = { st: 0, f: 0, to: 0, e: 0 };
      env(`${NAME[S]} abandons move e${s.mv.e}`, n);
    }
    // A frozen user (RB3-2): reads are served and refresh grants are issued (the slide is skipped, it is a write); a
    // sign-in answers AUTH_BUSY and changes nothing, so the model offers it only in the seeded bug that serves it.
    const frozen = s.c.findIndex((c) => c.st === FROZEN);
    if (b.frozen && frozen >= 0) {
      const f = frozen;
      if (bug === "signin-while-frozen" && s.n.si < b.sessions) {
        const n = clone(s);
        const x = ++n.n.si;
        n.gs.ss |= bit(x);
        n.c[f]!.ss |= bit(x);
        n.tk[x - 1] = 1 << f;
        n.c[f]!.ac |= tok(x, f);
        n.gr[f]! |= bit(x);
        env(`sign-in on FROZEN ${NAME[f]}: session ${x}`, n);
      }
      for (let x = 1; x <= s.n.si; x++) {
        if (!(s.gs.ss & bit(x)) || s.gr[f]! & bit(x)) continue;
        const n = clone(s);
        n.gr[f]! |= bit(x);
        env(`refresh of session ${x} on FROZEN ${NAME[f]} (grant, no slide)`, n);
      }
    }
    // V signs up with K at D(K).
    if (!s.vh && s.ky.q === 0 && s.n.rv < b.rivals) {
      const n = clone(s);
      n.n.rv++;
      if (s.ky.b === 0) {
        // While the backfill runs, D asks shard 0's legacy probe about a key it has no entry for (§11.2).
        const g = s.c[G]!;
        if (s.lg === 1 && (g.st === ACTIVE || g.st === FROZEN) && g.bd) {
          env(`V signs up with K: no entry, the legacy probe finds U's row on ${NAME[G]}: conflict`, n);
        } else {
          grantTo(n, 2, s.ky.de);
          env(`V signs up with K: the entry is free${s.lg === 1 ? " and the legacy probe finds no row" : ""}, granted`, n);
        }
      } else {
        n.ky.q = 2;
        send(n, { t: "query", f: DIR, d: s.ky.h, v: 1 });
        env(`V signs up with K: conflict, DIR queries ${NAME[s.ky.h]} about binding 1`, n);
      }
    }
    // Revision 5. W signs up with K while V holds it: D disputes V's binding and queries V's home.
    if (b.third && s.vh && !s.wh && s.ky.b === 2 && s.ky.q === 0 && s.n.w < b.third) {
      const n = clone(s);
      n.n.w++;
      n.ky.q = 3;
      send(n, { t: "query", f: DIR, d: s.ky.h, v: 2 });
      env(`W signs up with K: conflict, DIR queries ${NAME[s.ky.h]} about binding 2`, n);
    }
    // Revision 5. V moves once (atomically), leaving a moved marker for binding 2; its new home sends rehome.
    if (b.vmoves && s.vh && s.vs.h >= 0 && s.vs.n < b.vmoves) {
      for (const y of SHARDS) {
        if (y === s.vs.h) continue;
        const n = clone(s);
        const e = s.vs.e + 1;
        n.vs = { h: y, e, mk: s.vs.h, me: e, n: s.vs.n + 1 };
        send(n, { t: "rehome", f: y, d: DIR, e, v: 2 });
        env(`V moves ${NAME[s.vs.h]} → ${NAME[y]} (V's epoch ${e}), marker on ${NAME[s.vs.h]}`, n);
      }
    }
    if (b.markers && s.vs.mk >= 0 && s.n.mc < b.markers) {
      const n = clone(s);
      n.n.mc++;
      send(n, { t: "markerCheck", f: s.vs.mk, d: DIR, e: s.vs.me, v: 2 });
      env(`${NAME[s.vs.mk]} asks DIR whether V's moved marker (e${s.vs.me}) is still needed`, n);
    }
    // Revision 5. A message for V on a pair where one of U's messages can wait (W8).
    if (s.n.vm < b.vmsgs) {
      const pairs: Array<[number, number]> = [[DIR, 0], [DIR, 1], [DIR, 2], [G, 1], [G, 2], [O, G], [0, APP], [1, APP], [2, APP]];
      for (const [f, d] of pairs) {
        const n = clone(s);
        n.n.vm++;
        send(n, { t: "vmsg", f, d });
        env(`a message for V: ${NAME[f]} → ${NAME[d]}`, n);
      }
    }
    // The seeded bug that parks a session event delivery after its retries.
    if (bug === "session-event-parks" && s.n.pk < 1) {
      const i = s.net.findIndex((m) => m.t === "sev");
      if (i >= 0) {
        const n = clone(s);
        n.n.pk++;
        n.net.splice(i, 1);
        env(`the delivery of session event q${s.net[i]!.q} parks`, n);
      }
    }
    // Revision 6 (A5-1, RB5-2): a bookmark of APP, and a point-in-time restore to it.
    if (s.n.bm < b.restores && !s.ap.bk) {
      const n = clone(s);
      n.n.bm++;
      const a = s.ap;
      n.ap.bk = { u: a.u, dl: a.dl, mx: a.mx, sd: a.sd, q: a.q, sv: [...a.sv], bf: a.bf.map((m) => ({ ...m })) };
      env(`APP's bookmark (q${a.q}, uver ${a.u})`, n);
    }
    if (s.n.rr < b.restores && s.ap.bk) {
      const n = clone(s);
      n.n.rr++;
      const k = s.ap.bk;
      Object.assign(n.ap, { u: k.u, dl: k.dl, mx: k.mx, sd: k.sd, q: k.q, sv: [...k.sv], bf: k.bf.map((m) => ({ ...m })), bk: null });
      // The runtime knows a restore was applied: it asks every Auth shard to resync the users it sent events to.
      if (bug !== "restore-without-audit") for (const t of SHARDS) send(n, { t: "audit", f: APP, d: t, v: 1 });
      env(`APP is restored to its bookmark (q${k.q}, uver ${k.u})${bug === "restore-without-audit" ? "" : ": audit to A, B, C"}`, n);
    }
    // An acknowledged session event lost at APP, with a later event behind it (in flight or buffered).
    if (s.n.ls < b.losses) {
      const later = (q: number) => s.net.some((m) => m.t === "sev" && m.q! > q) || s.ap.bf.some((m) => m.q! > q);
      s.net.forEach((m, i) => {
        if (m.t !== "sev" || !later(m.q!)) return;
        const n = clone(s);
        n.n.ls++;
        n.net.splice(i, 1);
        env(`session event q${m.q} is lost at APP after its acknowledgement`, n);
      });
    }
    if (home >= 0) {
      const h = home;
      if (s.n.ak < b.keys && !s.c[h]!.kr) {
        const n = clone(s);
        n.n.ak++;
        n.c[h]!.kr = 1;
        n.gs.kr = 1;
        n.ak = h;
        env(`U creates an API key on ${NAME[h]} (id tagged ${NAME[h]})`, n);
      }
      if (s.n.kd < b.keyDels && s.c[h]!.kr) {
        const n = clone(s);
        n.n.kd++;
        n.c[h]!.kr = 0;
        n.gs.kr = 0;
        keyGone(n, h, s.c[h]!.kh);
        env(`U deletes its API key on ${NAME[h]}: keyGone to its former homes`, n);
      }
      if (s.n.si < b.sessions) {
        const n = clone(s);
        const x = ++n.n.si;
        n.gs.ss |= bit(x);
        n.c[h]!.ss |= bit(x);
        const tg = bug === "fwd-only-legacy" ? G : h;
        n.tk[x - 1] = 1 << tg;
        n.c[h]!.ac |= tok(x, tg);
        n.gr[h]! |= bit(x);
        if (b.events) {
          n.gs.sid[x - 1] = tg;
          send(n, { t: "sev", f: h, d: APP, x, k: 1, h: tg, q: ++n.c[h]!.sq });
        }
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
          n.c[h]!.ac &= ~toks(x);
          n.gr[h]! &= ~bit(x);
          for (const t of SHARDS) if (t !== h && s.tk[x - 1]! & (1 << t)) send(n, { t: "fwdDrop", f: h, d: t, x });
          if (b.events) {
            n.gs.sid[x - 1] = -1;
            send(n, { t: "sev", f: h, d: APP, x, k: 2, q: ++n.c[h]!.sq });
          }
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
        c.ac = 0;
        n.gr[h] = 0;
        c.bd = 0;
        n.gs.bd = 0;
        if (c.kr) keyGone(n, h, c.kh);
        c.kr = 0;
        n.gs.kr = 0;
        send(n, { t: "sync", f: h, d: APP, u: c.u, dl: 1 });
        if (c.rf) send(n, { t: "userDeleted", f: h, d: O });
        send(n, { t: "release", f: h, d: DIR, v: 1 });
        if (h !== G) send(n, { t: "fwdDel", f: h, d: G });
        env(`delete U on ${NAME[h]}`, n);
      }
    }
    // The client's command (CodeRabbit r4830965208): sent by U's id, so it enters at G; re-sent while unacknowledged.
    if (s.cm.sn < b.cmds && s.cm.st !== 2) {
      const n = clone(s);
      n.cm.sn++;
      n.cm.st = 1;
      send(n, { t: "cmd", f: CL, d: G, v: 1 });
      env(`the client ${s.cm.sn ? "re-sends" : "sends"} command 1 by U's id`, n);
    }
    // Moved markers (CodeRabbit r4830965246): a former home asks D before it drops one; the seeded bug drops it at a
    // fixed age.
    if (b.markers) {
      for (const t of SHARDS) {
        const c = s.c[t]!;
        if (c.st !== GONE || !c.mk) continue;
        const n = clone(s);
        if (bug === "marker-drop-fixed") {
          n.c[t]!.mk = 0;
          env(`${NAME[t]}'s moved marker (e${c.mk}) expires at its fixed age`, n);
        } else if (s.n.mc < b.markers) {
          n.n.mc++;
          send(n, { t: "markerCheck", f: t, d: DIR, e: c.mk, v: 1 });
          env(`${NAME[t]} asks DIR whether its moved marker (e${c.mk}) is still needed`, n);
        }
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
          n.gs.om = 1;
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
      n.gs.om = 0;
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
        n.gs.om = 1;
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
    // Revision 6 (A5-1, RB5-2): a gap at APP that outlives the bound asks U's home for a resync, by U's id.
    if (s.ap.bf.length && !s.ap.rs && bug !== "gap-waits-for-operator") {
      const n = clone(s);
      n.ap.rs = 1;
      send(n, { t: "resync", f: APP, d: G, v: 1 });
      prog(`APP's gap timer fires (expects q${s.ap.q + 1}, holds q${s.ap.bf[0]!.q}): resync by U's id`, "APP", n);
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

  /** keyGone from home h to every former home holding a forwarding row for U's API key (RB4-8). */
  const keyGone = (n: State, h: number, kh: number) => {
    n.c[h]!.fk = 0;
    if (bug === "keygone-to-origin-only") {
      if (n.ak >= 0 && n.ak !== h) n.net.push({ t: "keyGone", f: h, d: n.ak });
      return;
    }
    for (const t of SHARDS) if (t !== h && kh & (1 << t)) n.net.push({ t: "keyGone", f: h, d: t });
  };
  /** Replays U's waiting table at shard s, in arrival order, once U's copy there is no longer FROZEN or INCOMING. */
  const replay = (n: State, s: number) => {
    const w = n.c[s]!.wt;
    n.c[s]!.wt = [];
    for (const m of w) {
      if (deliver(n, m) === null) throw new Error(`replayed ${m.t} at ${NAME[s]} cannot be delivered`);
    }
  };
  /** The handoff on S: S stops serving U, then replays U's waiting messages (they are forwarded). */
  const handoff = (n: State, S: number, T: number, e: number, sendActivate: boolean) => {
    handoff0(n, S, T, e, sendActivate);
    if (bug === "handoff-drops-waiting") n.c[S]!.wt = [];
    replay(n, S);
  };
  const handoff0 = (n: State, S: number, T: number, e: number, sendActivate: boolean) => {
    const c = n.c[S]!;
    c.st = GONE;
    c.sc = T;
    if (b.markers) c.mk = e;
    if (bug !== "handoff-without-feed-row") n.gr[S] = 0;
    if (bug !== "fwd-only-legacy") c.ft |= n.gs.ss;
    if (c.kr && bug !== "apikey-fwd-by-hash-only") c.fk = 1;
    c.kr = 0;
    if (bug === "move-fires-triggers") n.net.push({ t: "sync", f: S, d: APP, u: c.u, dl: 1 });
    if (bug === "move-deletes-member" && c.rf) n.net.push({ t: "userDeleted", f: S, d: O });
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
        const stale = c.st === ACTIVE || c.st === FROZEN || c.st === DELETED || (bug !== "movein-without-epoch-check" && c.ep >= m.e!);
        if (bug !== "serve-at-movein" && stale) return `${at(m.d)} refuses stale moveIn e${m.e}`;
        // §5.1's commit trigger refuses a key column insert without a grant on this home; the moving guard exempts the copy.
        if (bug === "guard-skips-commit-triggers" && m.s!.bd) return `${at(m.d)}'s commit trigger aborts moveIn e${m.e} (no grant for K)`;
        const prior = c.st === INCOMING ? c.pr : c.st;
        Object.assign(c, m.s!, { st: bug === "serve-at-movein" ? ACTIVE : INCOMING, ep: m.e!, pr: prior });
        // The key's former homes: the snapshot's, plus S, which writes a forwarding row for it at the handoff.
        if (c.kr) c.kh |= 1 << m.f;
        // Sessions are re-keyed with tokens tagged with T; the old tokens stay as aliases (§11.3.8).
        if (bug === "movein-without-aliases") c.ac = 0;
        for (let x = 1; x <= b.sessions; x++) if (c.ss & bit(x)) c.ac |= tok(x, m.d);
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
          if (c.bd) n.net.push({ t: "rehome", f: m.d, d: DIR, e: m.e!, v: 1 });
          if (b.events) {
            // One sessionRekeyed per live session, in T's journal, after the events S queued (U's sequence moved).
            for (let x = 1; x <= b.sessions; x++) {
              if (!(c.ss & bit(x))) continue;
              n.net.push({ t: "sev", f: m.d, d: APP, x, k: 3, u: n.gs.sid[x - 1]!, h: m.d, q: ++c.sq });
              n.gs.sid[x - 1] = m.d;
            }
          }
          replay(n, m.d);
          return `${at(m.d)} activates e${m.e}`;
        }
        return `${at(m.d)} ignores activate e${m.e}`;
      }
      case "abort": {
        const c = n.c[m.d]!;
        if (c.st === INCOMING && c.ep === m.e) {
          c.st = c.pr;
          if (bug === "abort-drops-waiting") c.wt = [];
          replay(n, m.d);
        }
        return `${at(m.d)} applies abort e${m.e}`;
      }
      case "rehome": {
        const k = n.ky;
        if (bug === "rehome-without-req-guard" ? m.e! > k.de : k.b === m.v && m.e! > k.de) {
          if (bug === "rehome-without-req-guard" && k.b !== 1) {
            k.b = 1;
          }
          k.h = m.f;
          k.de = m.e!;
          return `DIR rehomes K's entry to ${at(m.f)} (e${m.e})`;
        }
        return `DIR ignores rehome e${m.e} (the entry is no longer binding 1, or is newer)`;
      }
      case "release": {
        const k = n.ky;
        if (k.b !== m.v) return `DIR ignores release of binding ${m.v}`;
        if (k.q) {
          // A dispute is open: the disputing user's sign-up is waiting, and the released key goes to it.
          grantTo(n, k.q, k.de);
          return `DIR releases binding ${m.v} and grants K to ${k.q === 2 ? "V" : "W"}`;
        }
        n.ky = { h: -1, b: 0, de: keepDe(k.de), q: 0 };
        return `DIR releases binding 1`;
      }
      case "query":
        return query(n, m);
      case "adopt": {
        // The backfill's adopt of a legacy key (§11.2): it creates the entry only where D has none. An entry with another
        // binding wins, whatever its home: its reservation passed the legacy probe, so the adopted row no longer holds K.
        const k = n.ky;
        n.lg = 2;
        if (k.b === 0 || (bug === "adopt-checks-home-only" && k.h === m.f)) {
          n.ky = { h: m.f, b: m.v!, de: keepDe(k.de), q: 0 };
          return `DIR adopts K for binding ${m.v} at ${at(m.f)}`;
        }
        return `DIR drops the adopt of binding ${m.v}: the entry holds binding ${k.b}`;
      }
      case "held":
      case "free":
      case "moved": {
        const k = n.ky;
        if (!k.q || k.b !== m.v) return `DIR ignores ${m.t} from ${at(m.f)} (no dispute on binding ${m.v})`;
        if (m.t === "held") {
          k.q = 0;
          return `DIR gets held from ${at(m.f)}: V's sign-up is refused (conflict)`;
        }
        if (m.t === "free") {
          const who = k.q;
          grantTo(n, who, k.de);
          return `DIR gets free from ${at(m.f)}: clears binding ${m.v} and grants K to ${who === 2 ? "V" : "W"}`;
        }
        n.net.push({ t: "query", f: DIR, d: m.h!, v: m.v! });
        return `DIR gets moved(${at(m.h!)}) from ${at(m.f)}: queries ${at(m.h!)}`;
      }
      case "sev": {
        const a = n.ap;
        const apply = (e: Msg): string => {
          const x = e.x! - 1;
          if (e.k === 1) a.sv[x] = e.h!;
          else if (e.k === 2) a.sv[x] = -1;
          else if (a.sv[x] === e.u) a.sv[x] = e.h!;
          else return `APP finds no session ${e.x} with id tagged ${NAME[e.u!]}: sessionRekeyed q${e.q ?? 0} is dropped`;
          return `APP applies session ${e.x}'s ${["", "created", "revoked", "sessionRekeyed"][e.k!]} q${e.q}`;
        };
        if (bug === "rekey-unordered") return apply(m);
        if (m.q! <= a.q) return `APP drops a duplicate session event q${m.q}`;
        if (m.q! !== a.q + 1) {
          // Revision 4 refused it at the head of the pair's queue; revision 5 buffers it per user (RB4-3, A4-4).
          if (bug === "sev-refuse-at-head") return null;
          a.bf.push(m);
          a.bf.sort((p, q) => p.q! - q.q!);
          return `APP buffers U's session event q${m.q} (expects q${a.q + 1})`;
        }
        a.q = m.q!;
        let label = apply(m);
        while (a.bf.length && a.bf[0]!.q === a.q + 1) {
          const e = a.bf.shift()!;
          a.q = e.q!;
          label += `; ${apply(e)} from the buffer`;
        }
        return label;
      }
      case "cmdAck":
        n.cm.st = 2;
        return `the client gets command 1's answer from ${at(m.f)}`;
      case "cmd":
      case "resync":
        return userMsg(n, m);
      case "audit": {
        // A shard that never held U has no row for U: nothing to resync. Otherwise U's rows answer as a resync.
        if (n.c[m.d]!.st === NONE) return `${at(m.d)} has no row for U: the audit sends nothing`;
        return userMsg(n, { ...m, t: "resync" });
      }
      case "snap": {
        const a = n.ap;
        a.rs = 0;
        let label = "";
        if (m.u! > a.u) {
          a.u = m.u!;
          a.dl = m.dl!;
          if (m.dl) a.sd = 1;
          a.mx = Math.max(a.mx, m.u!);
          label += ` profile uver ${m.u}${m.dl ? " (delete)" : ""};`;
        }
        if (m.q! > a.q || bug === "resync-overwrites-newer") {
          a.sv = [...m.sv!];
          a.q = m.q!;
          a.bf = a.bf.filter((e) => e.q! > a.q);
          a.nr++;
          label += ` sessions to q${m.q} (resync recorded)`;
          while (a.bf.length && a.bf[0]!.q === a.q + 1) {
            const e = a.bf.shift()!;
            a.q = e.q!;
            const x = e.x! - 1;
            if (e.k === 1) a.sv[x] = e.h!;
            else if (e.k === 2) a.sv[x] = -1;
            else if (a.sv[x] === e.u) a.sv[x] = e.h!;
            label += `; q${e.q} from the buffer`;
          }
        } else label += ` sessions: stale snapshot q${m.q} (APP at q${a.q})`;
        return `APP applies a resync from ${at(m.f)}:${label}`;
      }
      case "markerCheck": {
        const k = n.ky;
        // D's entry no longer names this former home, nor can it again: its last rehome is this move's or newer, no
        // dispute is open (no query or moved answer in flight), and no legacy adopt is pending.
        // Revision 5 (A4-2): the epoch is the entry's binding's own, and the entry must not name the asking shard.
        const ok = !k.q && n.lg !== 1 && (k.b !== m.v || (k.de >= m.e! && (noHomeTest || k.h !== m.f)));
        n.net.push({ t: ok ? "markerOk" : "markerKeep", f: DIR, d: m.f, e: m.e!, v: m.v! });
        return `DIR answers markerCheck e${m.e} from ${at(m.f)}: ${ok ? "ok" : "keep"}`;
      }
      case "markerOk": {
        if (m.v === 2) {
          if (n.vs.mk === m.d && n.vs.me === m.e) n.vs.mk = -1;
          return `${at(m.d)} drops V's moved marker (e${m.e})`;
        }
        const c = n.c[m.d]!;
        if (c.st === GONE && c.mk === m.e) c.mk = 0;
        return `${at(m.d)} drops its moved marker (e${m.e})`;
      }
      case "vmsg":
        return `${at(m.d)} applies a message for V from ${at(m.f)}`;
      case "keyGone":
        n.c[m.d]!.fk = 0;
        return `${at(m.d)} drops U's API key forwarding rows (keyGone)`;
      case "markerKeep":
        return `${at(m.d)} keeps its moved marker (e${m.e})`;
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
        } else return `APP skips stale sync uver ${m.u} from ${at(m.f)}`;
        if (m.dl) a.sd = 1;
        // mx: the newest version APP ever applied, profile or delete (CodeRabbit r4830239408).
        a.mx = Math.max(a.mx, m.u!);
        if (m.dl && bug === "delete-without-tombstone") {
          // The bug forgets the deleted user, version included.
          a.u = -1;
          a.mx = -1;
        }
        return `APP applies sync uver ${m.u}${m.dl ? " (delete)" : ""} from ${at(m.f)}`;
      }
      case "userRow": {
        const o = n.o;
        if (!o.m && o.rq !== 0 && bug !== "pending-add-drops-row") {
          // An add-member for U is pending: its registration is at the home, so this row is newer than its snapshot
          // or a duplicate. O keeps the newest with the request (revision 3's fix for the race the model found).
          if (m.u! > o.ru) {
            o.ru = m.u!;
            o.rs = m.h!;
          }
          return `O keeps userRow uver ${m.u} with its pending add-member`;
        }
        if (!o.m) {
          // #217 c5a2 (alignment 1): O no longer references U, so it answers with a `refDel` and U's home stops
          // listing it (the spike dropped the row and left the home's reference live).
          o.sq++;
          n.net.push({ t: "refDel", f: O, d: G, v: o.sq });
          return `O answers userRow uver ${m.u} with refDel v${o.sq} (not referenced)`;
        }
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
      if (m.t === "cmd") n.net.push({ t: "cmdAck", f: s, d: CL });
      // A deleted user has no sessions and no further event (DELETED_SEV: every later one is a duplicate). The copy
      // that deleted U also re-sends the deletion's profile row; G's row knows only that U is gone.
      if (m.t === "resync") n.net.push({ t: "snap", f: s, d: APP, q: DELETED_SEV, sv: [-1, -1], u: c.st === DELETED ? c.u : -1, dl: 1 });
      if (m.t === "refAdd") {
        if (bug === "refadd-async") return `${at} ignores refAdd v${m.v}: no such user`;
        reply("refGone");
      }
      return `${at} answers ${m.t} v${m.v}: U deleted`;
    };
    if (c.st === ACTIVE && m.t === "resync") {
      const sv = [0, 1].map((x) => (c.ss & bit(x + 1) ? n.gs.sid[x]! : -1));
      n.net.push({ t: "snap", f: s, d: APP, q: c.sq, sv, u: c.u, dl: 0 });
      return `${at} answers U's resync: q${c.sq}, uver ${c.u}`;
    }
    if (c.st === ACTIVE && m.t === "cmd") {
      n.net.push({ t: "cmdAck", f: s, d: CL });
      if (c.dd) return `${at} answers command 1 from its dedup row`;
      c.dd = 1;
      n.cm.ca++;
      return `${at} applies command 1 (dedup row written)`;
    }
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
    const busy = c.st === FROZEN || (c.st === INCOMING && (bug === "incoming-hides-g" || m.g || (s === G && (n.gh < 0 || n.gh === G))));
    if (busy) {
      if (m.t === "refDel" || !m.r) {
        // Revision 5: it waits in U's waiting table at this shard, not at the head of the queue (RB4-4).
        if (bug === "wait-at-queue-head") return null;
        c.wt.push(m);
        return `${at} holds ${m.t} in U's waiting table (${ST[c.st]})`;
      }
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
    if (bug === "gone-drops-user-msg" && was === GONE) return `${at} drops ${m.t} v${m.v} (former home)`;
    if (was === GONE && m.g) return fwd(c.sc, true);
    return fwd(G, false);
  };

  /** D's query about binding b at an Auth shard (§5.2 step 7, §11.3.3 steps 1–3). Null: it waits in the queue. */
  const query = (n: State, m: Msg): string | null => {
    const s = m.d;
    const c = n.c[s]!;
    const answer = (t: string, extra: Partial<Msg> = {}) => n.net.push({ t, f: s, d: DIR, v: m.v!, ...extra });
    if (m.v! >= 2) {
      // Revision 5: a query about V's binding, answered from V's home or V's marker.
      if (n.vs.h === s) answer("held");
      else if (n.vs.mk === s) answer("moved", { h: n.vs.h });
      else answer("free");
      return `${NAME[s]} answers D's query about binding ${m.v}`;
    }
    if (c.st === ACTIVE || c.st === FROZEN) {
      answer(c.bd ? "held" : "free");
      return `${NAME[s]} answers ${c.bd ? "held" : "free (no binding: fences b)"}`;
    }
    if (c.st === INCOMING) {
      if (bug === "query-incoming-free") {
        answer("free");
        return `${NAME[s]} (INCOMING) answers free from its serving copies`;
      }
      // It waits until the activation or the abort, in U's waiting table (RB4-4, A4-15).
      if (bug === "wait-at-queue-head") return null;
      c.wt.push(m);
      return `${NAME[s]} holds D's query in U's waiting table (INCOMING)`;
    }
    const was = c.st;
    if (was === GONE) {
      if (bug === "free-after-handoff" || (b.markers && !c.mk)) {
        answer("free");
        return `${NAME[s]} (former home, no marker) answers free`;
      }
      answer("moved", { h: c.sc });
      return `${NAME[s]} answers moved(${NAME[c.sc]}) from its marker`;
    }
    answer("free");
    return `${NAME[s]} has no binding 1 (${ST[c.st]}): fences b, answers free`;
  };

  /** Where a request entering at `start` ends: serve (with the serving shard), busy, deleted, dead or loop. x: a
   *  session (> 0), U's id (0), the email entry (-1) or the API key's id (-2). */
  const route = (s: State, start: number, x: number): { r: string; at: number; hops: number } => {
    let at = start;
    let viaG = false;
    for (let hops = 0; hops <= 4; hops++) {
      const c = s.c[at]!;
      if (c.st === ACTIVE || c.st === FROZEN) {
        const known = x > 0 ? (c.ss & bit(x)) !== 0 && (c.ac & tok(x, start)) !== 0 : x === -2 ? c.kr === 1 : true;
        return { r: known ? "serve" : "dead", at, hops };
      }
      // An INCOMING copy serves nothing and hides nothing: it answers AUTH_BUSY only where G's row or a former home's
      // successor names it; otherwise the shard routes as it did before the copy arrived.
      if (c.st === INCOMING && (bug === "incoming-hides-g" || viaG || (at === G && (s.gh < 0 || s.gh === G)))) return { r: "busy", at, hops };
      if (c.st === DELETED) return { r: "deleted", at, hops };
      const was = c.st === INCOMING ? c.pr : c.st;
      if (x > 0 && at === start && was === GONE && !(c.ft & bit(x))) return { r: "dead", at, hops };
      if (x === -2 && at === start && was === GONE && !c.fk) return { r: "dead", at, hops };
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
    if (s.gs.live && s.vh) return `U1 violated: U and V both hold K`;
    if (s.gs.live && s.wh) return `U1 violated: U and W both hold K`;
    if (s.vh && s.wh) return `U1 violated: V and W both hold K`;
    if (s.gs.live && s.ky.b !== 1 && !(s.lg === 1 && s.ky.b === 0)) return `U2 violated: U holds K but the entry is ${s.ky.b === 0 ? "free" : "another user's"}`;
    if (s.vh && s.ky.b !== 2) return `U2 violated: V holds K but the entry is ${s.ky.b === 0 ? "free" : "another user's"}`;
    if (s.wh && s.ky.b !== 3) return `U2 violated: W holds K but the entry is ${s.ky.b === 0 ? "free" : "another user's"}`;
    // W8: a message for another user never waits behind one of U's that cannot be delivered.
    if (s.net.some(otherUser)) {
      const heads = new Map<string, number>();
      s.net.forEach((m, i) => {
        if (!m.r && !heads.has(pairKey(m))) heads.set(pairKey(m), i);
      });
      for (const [pk, i] of heads) {
        const m = s.net[i]!;
        if (otherUser(m)) continue;
        if (!s.net.some((o, j) => j > i && !o.r && pairKey(o) === pk && otherUser(o))) continue;
        const t = clone(s);
        t.net.splice(i, 1);
        if (deliver(t, m) === null) return `W8 violated: a message for another user waits behind U's ${m.t} on ${NAME[m.f]} → ${NAME[m.d]}`;
      }
    }
    const serving = SHARDS.filter((i) => s.c[i]!.st === ACTIVE || s.c[i]!.st === FROZEN);
    if (serving.length > 1) return `W1 violated: two copies serve (${serving.map((i) => `${NAME[i]} ${ST[s.c[i]!.st]}`).join(", ")})`;
    for (const i of serving) {
      const c = s.c[i]!;
      const g = s.gs;
      if (c.pw !== g.pw || c.ss !== g.ss || c.u !== g.u || c.rf !== g.rf || c.rv !== g.rv || c.bd !== g.bd || c.kr !== g.kr) {
        return `W2 violated: ${NAME[i]} serves pw ${c.pw} sessions ${c.ss} uver ${c.u} ref ${c.rf}/v${c.rv} binding ${c.bd} key ${c.kr}, committed pw ${g.pw} sessions ${g.ss} uver ${g.u} ref ${g.rf}/v${g.rv} binding ${g.bd} key ${g.kr}`;
      }
    }
    if (s.gs.live && s.o.m !== s.gs.om) return `W2 violated: O's member row is ${s.o.m}, but U ${s.gs.om ? "is" : "is not"} a member`;
    for (const i of SHARDS) if (s.gr[i]! & ~s.gs.ss) return `W3 violated: a grant issued by ${NAME[i]} still honours a revoked session (${s.gr[i]! & ~s.gs.ss})`;
    if (s.gs.live) {
      const active = SHARDS.find((i) => s.c[i]!.st === ACTIVE);
      const entries: Array<[string, number, number]> = [["U's id", G, 0]];
      if (s.ky.b === 1 && s.ky.h >= 0 && s.ky.h < 3) entries.push(["the entry for K", s.ky.h, -1]);
      if (s.gs.kr && s.ak >= 0) entries.push(["U's API key id", s.ak, -2]);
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
    if (s.ap.u < s.ap.mx) return `W5 violated: APP's current version ${s.ap.u} is older than ${s.ap.mx}, which it applied`;
    if (s.ap.sd && !s.ap.dl) return `W5 violated: APP re-created a deleted user (uver ${s.ap.u})`;
    if (s.cm.ca > 1) return `W7 violated: command 1 applied ${s.cm.ca} times`;
    return null;
  };

  const quiescent = (s: State) => s.net.length === 0 && s.mv.st === 0 && s.o.rq === 0;
  const goal = (s: State) => {
    if (!quiescent(s)) return false;
    if (s.ky.q || SHARDS.some((i) => s.c[i]!.st === INCOMING || s.c[i]!.wt.length > 0) || s.ap.bf.length) return false;
    // Revision 5: V's entry names V's home (its rehome was not ignored), and no API key forwarding row outlives the key.
    if (s.vh && b.vmoves && (s.ky.b !== 2 || s.ky.h !== s.vs.h)) return false;
    if (!s.gs.kr && SHARDS.some((i) => s.c[i]!.fk)) return false;
    const active = SHARDS.filter((i) => s.c[i]!.st === ACTIVE);
    if (s.gs.live) {
      if (active.length !== 1) return false;
      const h = active[0]!;
      if (s.ap.dl || s.ap.u !== s.gs.u) return false;
      if (s.ky.b !== 1 || s.ky.h !== h) return false;
      if (s.o.m && (s.o.cu !== s.gs.u || !s.c[h]!.rf)) return false;
      for (let x = 0; x < 2; x++) if (s.ap.sv[x] !== s.gs.sid[x]) return false;
      if (s.cm.st !== 0 && (s.cm.st !== 2 || s.cm.ca !== 1)) return false;
      return true;
    }
    return active.length === 0 && s.ap.dl === 1 && s.o.m === 0 && s.o.cu === -1 && s.ky.b !== 1;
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
  const copy0 = (st: number): Copy => ({ st, pw: 0, ss: 0, u: 0, rf: 0, rv: 0, bd: st === ACTIVE ? 1 : 0, kr: 0, ac: 0, dd: 0, sq: 0, kh: 0, ep: 0, sc: -1, pr: 0, ft: 0, fk: 0, mk: 0, wt: [] });
  return {
    name: `move${bug ? `:${bug}` : ""}`,
    initial: () => {
      const s: State = {
        c: [copy0(ACTIVE), copy0(NONE), copy0(NONE)],
        gh: -1, ge: 0, gd: 0,
        ky: { h: G, b: 1, de: 0, q: 0 },
        vh: 0,
        ak: -1,
        gr: [0, 0, 0],
        tk: [0, 0],
        mv: { st: 0, f: 0, to: 0, e: 0 },
        net: [],
        o: { m: 0, cu: -1, cs: -1, tb: 0, rq: 0, rv: 0, ru: 0, rs: 0, sq: 0 },
        ap: { u: 0, dl: 0, mx: 0, sd: 0, q: 0, sv: [-1, -1], bf: [], rs: 0, nr: 0, bk: null },
        gs: { live: 1, pw: 0, ss: 0, u: 0, rf: 0, rv: 0, bd: 1, kr: 0, om: 0, sid: [-1, -1] },
        cm: { st: 0, sn: 0, ca: 0 },
        vs: { h: -1, e: 0, mk: -1, me: 0, n: 0 },
        wh: 0,
        lg: 0,
        n: { mv: 0, si: 0, rk: 0, pw: 0, up: 0, dl: 0, ad: 0, rm: 0, cr: 0, ab: 0, ep: 0, rv: 0, ak: 0, mc: 0, w: 0, vm: 0, kd: 0, pk: 0, bm: 0, rr: 0, ls: 0 },
      };
      if (b.member0) {
        // U is already a member of an org on O: the reference and O's copy exist (version 1 of O's counter).
        s.c[0]!.rf = 1;
        s.c[0]!.rv = 1;
        s.gs.rf = 1;
        s.gs.rv = 1;
        s.o = { ...s.o, m: 1, cu: 0, cs: BASE[0]!, sq: 1 };
        s.gs.om = 1;
      }
      if (b.legacy) {
        // A legacy key: U's row on shard 0 has its binding (the backfill wrote it), and its adopt is queued for D.
        s.ky = { h: -1, b: 0, de: 0, q: 0 };
        s.lg = 1;
        s.net.push({ t: "adopt", f: G, d: DIR, v: 1 });
      }
      return [s];
    },
    steps,
    canonical: (s) => ({ bytes: enc.encode(JSON.stringify(norm(s))), rename: (l: string) => l }),
    decode: (bytes) => JSON.parse(new TextDecoder().decode(bytes)) as State,
    show: (s) => {
      const c = s.c.map((x, i) => `${NAME[i]}:${ST[x.st]}${x.st === GONE ? `→${NAME[x.sc]}` : ""}(pw${x.pw} s${x.ss} u${x.u} ref${x.rf}/v${x.rv} b${x.bd} k${x.kr} e${x.ep}${x.ft ? ` ft${x.ft}` : ""}${x.fk ? " fk" : ""})`).join(" ");
      const net = s.net.map((m) => `${m.t}${m.e ? `e${m.e}` : ""}${m.v ? `v${m.v}` : ""}${m.u !== undefined ? `u${m.u}` : ""} ${NAME[m.f]}→${NAME[m.d]}`).join(", ");
      return `${c} | G→${s.gh < 0 ? "-" : NAME[s.gh]}${s.gd ? " deleted" : ""} K→${s.ky.h < 0 ? "-" : NAME[s.ky.h]}/b${s.ky.b}${s.ky.q ? " disputed" : ""}${s.vh ? " (V holds K)" : ""} grants[${s.gr.join(",")}] tokens[${s.tk.join(",")}] | O{member ${s.o.m} copy u${s.o.cu} tomb ${s.o.tb} req ${s.o.rq}} APP{u${s.ap.u}${s.ap.dl ? " deleted" : ""}} | truth{live ${s.gs.live} pw${s.gs.pw} s${s.gs.ss} u${s.gs.u}} | net[${net}]`;
    },
    invariant,
    goal,
    vector: [
      ["copies", 6 ** 3 * 4 ** 3 * 4 ** 3 * 8 ** 3 * 4 ** 3 * 4 ** 3 * 2 ** 3],
      ["routing", 4 * 4 * 2 * 7 * 3 * 4 * 2 * 2 * 4],
      ["sessions", 8 ** 3 * 8 ** 2],
      ["move", 5 * 3 * 3 * 4],
      ["org", 2 * 8 * 2 * 3 * 8],
      ["app", 8 * 2 * 8 * 2],
      ["net", 2 ** 20],
    ],
  };
}

const NOTHING: Bounds = { moves: 1, sessions: 0, revokes: 0, pws: 0, updates: 0, deletes: 0, adds: 0, removes: 0, crashes: 0, abandons: 0, member0: 0, frozen: 0, rivals: 0, keys: 0, legacy: 0, cmds: 0, events: 0, markers: 0, vmoves: 0, third: 0, vmsgs: 0, keyDels: 0, restores: 0, losses: 0 };
export const JOBS: Array<{ label: string; bounds: Bounds }> = [
  // One move against the user's own actions: sign-ins, refresh grants, a revocation, a password change, a profile
  // update, a delete, and an abandon.
  { label: "R1 one move, user actions", bounds: { ...NOTHING, moves: 2, sessions: 2, revokes: 1, pws: 1, updates: 1, deletes: 1, abandons: 1 } },
  // R1 exceeds the 5M-state budget in revision 4 (the directory side adds the entry for K). R1b is R1 without the
  // abandon, which R5 and R8 cover; R1 stays unchecked at its own bounds.
  { label: "R1b one move, user actions, no abandon", bounds: { ...NOTHING, moves: 2, sessions: 2, revokes: 1, pws: 1, updates: 1, deletes: 1 } },
  // One move with U a member of an org on O from the start: refs, O's copy and APP follow the move.
  { label: "R2 one move, org member", bounds: { ...NOTHING, moves: 1, sessions: 1, updates: 2, deletes: 1, removes: 1, member0: 1 } },
  // Add-member racing the move and the delete (RA7), with O crashing mid-request.
  { label: "R3 one move, add-member", bounds: { ...NOTHING, moves: 1, updates: 1, deletes: 1, adds: 2, removes: 1, crashes: 1 } },
  // Two moves (A → B → C, or back to A): forwarding is rewritten, tokens of every former home resolve.
  { label: "R4 two moves, sessions", bounds: { ...NOTHING, moves: 2, sessions: 2, revokes: 1, updates: 1, deletes: 1 } },
  // Two moves with an org member and an abandon.
  { label: "R5 two moves, org member, abandon", bounds: { ...NOTHING, moves: 3, updates: 1, deletes: 1, removes: 1, abandons: 1, member0: 1 } },
  // Revision 4. A frozen user (RB3-2): refresh grants on the FROZEN copy, sign-ins refused, revocation after the move.
  { label: "R6 frozen user, grants and sign-ins", bounds: { ...NOTHING, moves: 2, sessions: 2, revokes: 1, frozen: 1, abandons: 1 } },
  // Revision 4. The directory side (RC1, RB3-1): a rival signs up with U's key across two moves and U's delete; the
  // release from the new home can overtake its rehome; D's query follows moved markers.
  { label: "R7 directory, two moves, rival, delete", bounds: { ...NOTHING, moves: 2, deletes: 1, rivals: 2 } },
  // Revision 4. The directory with an abandon (the query meets an INCOMING copy that is dropped) and three moves.
  { label: "R8 directory, three moves, abandon, rival", bounds: { ...NOTHING, moves: 3, abandons: 1, deletes: 1, rivals: 1 } },
  // Revision 4. An API key across two moves (RC3): its id, the JWT `sid` of a key, keeps routing to the home.
  { label: "R9 API key, two moves", bounds: { ...NOTHING, moves: 2, sessions: 1, keys: 1, deletes: 1, rivals: 1 } },
  // Revision 5 (RB4-8): U's API key deleted after up to two moves; keyGone must reach every former home.
  { label: "R9b API key deleted after two moves", bounds: { ...NOTHING, moves: 2, keys: 1, keyDels: 1, deletes: 1 } },
  // Revision 4. A legacy key during the backfill (CodeRabbit r4830239313): the adopt is queued on shard 0, U is deleted
  // (its release queued behind the adopt), and a rival on shard 0 reserves K by RPC before the adopt lands. The move
  // waits for the backfill (RB3-12).
  { label: "R10 legacy adopt, delete, rival, move", bounds: { ...NOTHING, moves: 1, deletes: 1, rivals: 2, legacy: 1 } },
  // Revision 4, CodeRabbit on revision 4. A command re-sent across two moves (r4830965208), with an abandon and U's
  // delete. Commands and session events together exceed the 5M-state budget at these bounds, so R13 checks the events.
  { label: "R11 command re-sent across two moves", bounds: { ...NOTHING, moves: 2, cmds: 2, abandons: 1, deletes: 1 } },
  // Revision 4, CodeRabbit on revision 4. Moved markers dropped after D's check (r4830965246), against a rival across
  // two moves, an abandon and U's delete.
  { label: "R12 moved markers expire, rival, two moves", bounds: { ...NOTHING, moves: 2, abandons: 1, deletes: 1, rivals: 2, markers: 2 } },
  // Revision 4, CodeRabbit on revision 4. Session events and their sessionRekeyed across two moves (r4830965226),
  // against two sign-ins and a revocation.
  { label: "R13 session events across two moves", bounds: { ...NOTHING, moves: 2, sessions: 2, revokes: 1, events: 1 } },
  // Revision 5, two users (A4-2, RB4-4): U moves and is deleted; V takes K, moves once and asks D about its marker; W
  // then signs up with K; and a message for V travels on a pair where one of U's waits.
  { label: "R14 two users: moving rival, markers, waiting messages", bounds: { ...NOTHING, moves: 1, deletes: 1, rivals: 1, third: 1, vmoves: 1, markers: 2, vmsgs: 1 } },
  // Revision 5, two users (A4-4, RB4-3, RB4-4): U's session events across two moves, with a message for V on the
  // same pairs (T → APP included).
  { label: "R15 two users: session events and waiting messages", bounds: { ...NOTHING, moves: 2, sessions: 1, revokes: 1, events: 1, vmsgs: 1 } },
  // Revision 5, two users (RB4-4): D's query about U waits at INCOMING copies across two moves and an abandon, while a
  // message for V shares its pairs.
  { label: "R16 two users: waiting queries across moves and an abandon", bounds: { ...NOTHING, moves: 2, abandons: 1, rivals: 1, vmsgs: 1 } },
  // Revision 6 (A5-10): R1's classes within the budget: two sessions, a revocation, a password change, a delete and an
  // abandon across two moves; R1 without its profile update, which R1b, R2 and R4 cover.
  { label: "R1c abandon, password change, delete across two moves", bounds: { ...NOTHING, moves: 2, sessions: 2, revokes: 1, pws: 1, deletes: 1, abandons: 1 } },
  // Revision 6 (A5-1, RB5-2): session-event gaps recovered with no operator. A loss and a restore together across a move
  // exceed the 5M-state budget, so three jobs split them: a lost event across two moves; a restore of APP across a move,
  // with profile sync and a delete; and a loss and a restore together, with two sessions and no move.
  { label: "R17 session-event gap: a lost event across two moves", bounds: { ...NOTHING, moves: 2, sessions: 1, revokes: 1, events: 1, losses: 1 } },
  { label: "R18 restore of APP: profile sync, session events, delete", bounds: { ...NOTHING, moves: 1, sessions: 1, events: 1, updates: 1, deletes: 1, restores: 1 } },
  { label: "R19 a lost event and a restore of APP, two sessions", bounds: { ...NOTHING, moves: 0, sessions: 2, revokes: 1, events: 1, restores: 1, losses: 1 } },
];

/** Each seeded bug, the finding it reproduces, its bounds, and the property it must violate (a prefix of the
 *  checker's message: an invariant's name, or "liveness"). CodeRabbit r4830239443: a seed counts only when it fails
 *  for that reason, and only when the correct model passes at the same bounds. */
export const SEEDED: Array<{ bug: Bug; finding: string; bounds: Bounds; expect: string }> = [
  { bug: "fwd-only-legacy", finding: "RA1", bounds: { ...NOTHING, sessions: 1 } , expect: "W4" },
  { bug: "activate-before-handoff", finding: "RA3", bounds: { ...NOTHING } , expect: "W1" },
  { bug: "handoff-without-feed-row", finding: "RA3", bounds: { ...NOTHING, sessions: 1, revokes: 1 } , expect: "W3" },
  { bug: "abandon-after-handoff", finding: "RA3", bounds: { ...NOTHING, abandons: 1 } , expect: "W1" },
  { bug: "token-fwd-expires", finding: "RA4", bounds: { ...NOTHING, sessions: 1 } , expect: "W4" },
  { bug: "movein-without-refs", finding: "RA5", bounds: { ...NOTHING, member0: 1 } , expect: "W2" },
  { bug: "delete-without-tombstone", finding: "RA6", bounds: { ...NOTHING, updates: 1, deletes: 1 } , expect: "W5" },
  { bug: "refadd-async", finding: "RA7", bounds: { ...NOTHING, moves: 0, deletes: 1, adds: 1 } , expect: "liveness" },
  { bug: "move-fires-triggers", finding: "RB1 (1)", bounds: { ...NOTHING } , expect: "W5" },
  { bug: "sync-without-version", finding: "RB1 (2)", bounds: { ...NOTHING, updates: 2 } , expect: "W5" },
  { bug: "per-shard-version", finding: "RB1 (3)", bounds: { ...NOTHING, updates: 1, member0: 1 } , expect: "liveness" },
  { bug: "serve-at-movein", finding: "RB1 (4)", bounds: { ...NOTHING, abandons: 1 } , expect: "W1" },
  { bug: "fwd-not-rewritten", finding: "RB3", bounds: { ...NOTHING, moves: 2, sessions: 1 } , expect: "W4" },
  { bug: "activate-before-g-ack", finding: "RB3 (hop bound)", bounds: { ...NOTHING, moves: 2, sessions: 1 } , expect: "W4" },
  { bug: "free-after-handoff", finding: "RB1 (4), the binding", bounds: { ...NOTHING, rivals: 1 } , expect: "U1" },
  { bug: "movein-without-bindings", finding: "RC1, RB3-1", bounds: { ...NOTHING, rivals: 1 } , expect: "W2" },
  { bug: "guard-skips-commit-triggers", finding: "RC1, RB3-1", bounds: { ...NOTHING } , expect: "liveness" },
  { bug: "query-incoming-free", finding: "RC1 (T while INCOMING)", bounds: { ...NOTHING, rivals: 1 } , expect: "U1" },
  { bug: "rehome-without-req-guard", finding: "RC1 (release before rehome)", bounds: { ...NOTHING, deletes: 1, rivals: 1 } , expect: "U2" },
  { bug: "signin-while-frozen", finding: "RB3-2, RC8", bounds: { ...NOTHING, sessions: 1, frozen: 1 } , expect: "W2" },
  { bug: "apikey-fwd-by-hash-only", finding: "RC3", bounds: { ...NOTHING, keys: 1 } , expect: "W4" },
  { bug: "incoming-hides-g", finding: "RC15, gap 1", bounds: { ...NOTHING, moves: 2, abandons: 1 } , expect: "W4" },
  { bug: "pending-add-drops-row", finding: "RC15, gap 2", bounds: { ...NOTHING, moves: 0, updates: 1, adds: 1 } , expect: "liveness" },
  { bug: "movein-without-epoch-check", finding: "RC15, gap 3", bounds: { ...NOTHING, moves: 3, abandons: 1 } , expect: "W4" },
  { bug: "abort-unordered", finding: "RC15, RB1 case 5", bounds: { ...NOTHING, abandons: 1 } , expect: "liveness" },
  { bug: "gone-drops-user-msg", finding: "RC15, RB1 case 4", bounds: { ...NOTHING, moves: 2, adds: 1 } , expect: "liveness" },
  { bug: "movein-without-aliases", finding: "CodeRabbit r4830239382", bounds: { ...NOTHING, sessions: 1 }, expect: "W4" },
  { bug: "move-deletes-member", finding: "CodeRabbit r4830239424", bounds: { ...NOTHING, member0: 1 }, expect: "W2" },
  { bug: "adopt-checks-home-only", finding: "CodeRabbit r4830239313", bounds: { ...NOTHING, moves: 0, deletes: 1, rivals: 1, legacy: 1 }, expect: "U2" },
  { bug: "rebalance-before-backfill", finding: "RB3-12", bounds: { ...NOTHING, rivals: 1, legacy: 1 }, expect: "U1" },
  { bug: "movein-without-dedup", finding: "CodeRabbit r4830965208", bounds: { ...NOTHING, cmds: 2 }, expect: "W7" },
  { bug: "rekey-unordered", finding: "CodeRabbit r4830965226", bounds: { ...NOTHING, sessions: 1, events: 1 }, expect: "liveness" },
  { bug: "marker-drop-fixed", finding: "CodeRabbit r4830965246", bounds: { ...NOTHING, rivals: 1, markers: 1 }, expect: "U1" },
  { bug: "rehome-epoch-across-binding", finding: "A4-2", bounds: { ...NOTHING, deletes: 1, rivals: 1, third: 1, vmoves: 1, markers: 1 }, expect: "U1" },
  { bug: "wait-at-queue-head", finding: "RB4-4, A4-5", bounds: { ...NOTHING, rivals: 1, vmsgs: 1 }, expect: "W8" },
  { bug: "sev-refuse-at-head", finding: "A4-4, RB4-3", bounds: { ...NOTHING, sessions: 1, events: 1, vmsgs: 1 }, expect: "W8" },
  { bug: "session-event-parks", finding: "A4-4", bounds: { ...NOTHING, sessions: 1, events: 1 }, expect: "liveness" },
  { bug: "keygone-to-origin-only", finding: "RB4-8", bounds: { ...NOTHING, moves: 2, keys: 1, keyDels: 1 }, expect: "liveness" },
  // Revision 6.
  { bug: "gap-waits-for-operator", finding: "A5-1, RB5-2", bounds: { ...NOTHING, moves: 0, sessions: 1, revokes: 1, events: 1, losses: 1 }, expect: "liveness" },
  { bug: "restore-without-audit", finding: "A5-1, RB5-2", bounds: { ...NOTHING, moves: 0, sessions: 1, events: 1, restores: 1 }, expect: "liveness" },
  { bug: "resync-overwrites-newer", finding: "A5-1", bounds: { ...NOTHING, moves: 1, sessions: 1, events: 1, restores: 1 }, expect: "liveness" },
  { bug: "handoff-drops-waiting", finding: "RB5-14", bounds: { ...NOTHING, cmds: 1 }, expect: "liveness" },
  // D's query waits at an INCOMING copy only on a move back to a former home whose marker D still follows (R16).
  { bug: "abort-drops-waiting", finding: "RB5-14", bounds: { ...NOTHING, moves: 2, abandons: 1, rivals: 1 }, expect: "liveness" },
  // A4-2's first half alone: the kept epoch makes D ignore the new binding's rehome (the entry never names V's home);
  // with the second half also removed, U1 (`rehome-epoch-across-binding`). The second half alone is a probe (passes).
  { bug: "rehome-epoch-kept", finding: "RB5-13", bounds: { ...NOTHING, deletes: 1, rivals: 1, third: 1, vmoves: 1, markers: 1 }, expect: "liveness" },
];

/** Probes (revision 6, RB5-12, RB5-13): variants expected to pass, each at a job's bounds. `one-fifo-per-pair` shows
 *  that the control queue is defence in depth: with the waiting tables, one FIFO per pair passes. */
export const PROBES: Array<{ name: string; bug: Bug; bounds: Bounds }> = [
  // RB5-13: A4-2's second half (markerCheck's home test) alone; the epoch reset covers it, so it is defence in depth.
  { name: "marker-check-ignores-home @ A4-2", bug: "marker-check-ignores-home", bounds: { ...NOTHING, deletes: 1, rivals: 1, third: 1, vmoves: 1, markers: 1 } },
  { name: "marker-check-ignores-home @ R14", bug: "marker-check-ignores-home", bounds: { ...NOTHING, moves: 1, deletes: 1, rivals: 1, third: 1, vmoves: 1, markers: 2, vmsgs: 1 } },
  { name: "one-fifo-per-pair @ gap 4", bug: "one-fifo-per-pair", bounds: { ...NOTHING, moves: 2, removes: 1, member0: 1 } },
  ...["R5 two moves, org member, abandon", "R11 command re-sent across two moves", "R13 session events across two moves", "R16 two users: waiting queries across moves and an abandon", "R17 session-event gap: a lost event across two moves"].map((label) => ({
    name: `one-fifo-per-pair @ ${label.split(" ")[0]}`,
    bug: "one-fifo-per-pair" as Bug,
    bounds: JOBS.find((j) => j.label === label)!.bounds,
  })),
];

/**
 * The command line: no arguments runs every job, then every seeded bug; `--job <label>` runs one job; `--seeded` runs
 * every seeded bug; `--seeded --job <bug>` runs one seeded bug; `--probes [--job <name>]` runs the probes (expected to
 * pass). Anything else (an unknown flag or label, a missing or repeated `--job`) is refused with exit code 2, so a
 * script never reads "nothing ran" as a pass.
 */
const parseArgs = (args: string[], jobs: string[], bugs: string[], probes: string[]): { seeded: boolean; probes: boolean; only?: string | undefined } | string => {
  let seeded = false;
  let probing = false;
  let only: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--seeded") {
      if (seeded || probing) return "--seeded given twice or with --probes";
      seeded = true;
    } else if (a === "--probes") {
      if (seeded || probing) return "--probes given twice or with --seeded";
      probing = true;
    } else if (a === "--job") {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) return "--job needs a label";
      if (only !== undefined) return "--job given twice";
      only = v;
      i++;
    } else return `unknown argument ${JSON.stringify(a)}`;
  }
  const names = seeded ? bugs : probing ? probes : jobs;
  if (only !== undefined && !names.includes(only)) {
    return `no ${seeded ? "seeded bug" : probing ? "probe" : "job"} named ${JSON.stringify(only)}; known: ${names.join(", ")}`;
  }
  return { seeded, probes: probing, only };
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
  const parsed = parseArgs(argv.slice(2), JOBS.map((j) => j.label), SEEDED.map((b) => b.bug), PROBES.map((p) => p.name));
  if (typeof parsed === "string") {
    console.error(`${parsed}\nusage: bun <model>.ts [--job <label>] | --seeded [--job <bug>] | --probes [--job <name>]`);
    proc.exitCode = 2;
    return;
  }
  const { seeded: seededOnly, only } = parsed;
  // Counts the checks that ran: a run that checked nothing must not exit 0, whatever the arguments were.
  let ran = 0;
  if (parsed.probes) {
    for (const { name, bug, bounds } of PROBES) {
      if (only !== undefined && name !== only) continue;
      ran++;
      try {
        console.log(`probe ${name}: ${formatStats(check(moveModel(bounds, bug), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 900_000 }))}`);
      } catch (e) {
        console.log(`${e instanceof Violation ? "PROBE FAILS" : "UNCHECKED"} ${name}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
        proc.exitCode = 1;
      }
    }
    return end(ran);
  }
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
  for (const { bug, finding, bounds, expect } of SEEDED) {
    if (only !== undefined && bug !== only) continue;
    ran++;
    // The baseline: the correct model passes at the seed's bounds, so the seed's violation is the bug's.
    try {
      check(moveModel(bounds), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 60_000 });
    } catch (e) {
      console.log(`BASELINE FAILS for ${bug}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      proc.exitCode = 1;
      continue;
    }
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
      if (!e.property.startsWith(expect)) {
        console.log(`WRONG REASON ${bug}: expected ${expect}, got ${e.property.split("\n")[0]}`);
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
