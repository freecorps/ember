/**
 * #235's command delivery (docs/design/auth-commands.md §4–§6), model C: one app shard S sending the commands its
 * mutations wrote to Auth shards, explored exhaustively (`checker.ts`). It models the rules, not the code.
 *
 * **S** (the app shard) holds, in its SQLite: its command rows (`_ember_auth_commands`: the id drawn at insert, the
 * row's sequence `seq` from one AUTOINCREMENT, its target pair), the `onComplete` jobs its answers scheduled, the
 * `onComplete` runs so far (the app's own writes, so a restore rewinds them) and its script position (the app's
 * mutations). In memory: the call it waits on per pair. Per pair it sends the first `batch` rows, in `seq` order; a
 * call it stops waiting on (a timeout) may be sent again, so two calls for the same rows can be in flight. An answer
 * from the call it waits on is recorded in one transaction: each result deletes its row and schedules `onComplete`
 * (a `redirect` moves the row, same id, to the holder's pair, behind that pair's rows); a `retry` stops the batch
 * there. An answer from a call it no longer waits on is dropped.
 *
 * **The Auth shards**: A (a direct target), D (the directory shard of the key a `D` command is addressed by), and H
 * and G (the homes that may hold the key: the binding `(holder, bid)`, H's at first). A delivered call becomes an
 * applier on its target: per command, a prepare step (outside any transaction: the `seen` lookup, then the awaits a
 * command has, reservations or remote reads) and a commit step (one transaction: `seen` checked again, the effect,
 * `seen` with the result). Two appliers on one shard interleave at their awaits (a re-sent call while the first still
 * runs). After its await a command may instead fail for good (`fail`): a reservation answered `conflict`, an
 * authority read answered no. It is enabled here exactly when the command's own effect already committed on that
 * shard (another applier of the same command won the race): the one way a permanent failure can contradict the
 * command's own result. Its transaction checks `seen` again and answers the stored result. A transient failure
 * answers `retry` for that command and ends the batch. With `throws`, a commit's transaction may also roll back because
 * the app's own hook threw or hung (`hook`), only where it had found nothing in `seen`; a later transaction (`count`) checks
 * `seen` again, counts the throw on that shard, and answers `retry`, or `HookFailed` for good from the HOOKS-th on
 * (§4.4 step 3; the 10 minutes it must also last are not modeled: they only delay it; the count is never cleared here,
 * so nothing rests on the code clearing it with the result). A crash drops the shard's appliers; its SQLite (`seen`,
 * effects) stays. The shards are never restored here (no Auth restore path exists: auth-sharding.md "Known open
 * points", H5).
 *
 * **Keyed commands** (§4.3): D answers from `seen` (its cached redirect) or, the first time, `redirect (holder, bid)`
 * from its entry, or `retry` while the entry is pending. The holder applies only under its own binding of that `bid`,
 * else it answers `notHeld`, and S moves the row back to D's pair, same id, marked with the failed `bid`. D re-resolves
 * such a row only when its cached redirect names that `bid` (a compare-and-set); otherwise it answers the cached one.
 * Re-resolving, it answers `retry` while the failed binding is still its entry (a holder's release travels to D as a
 * step of its own) or while the entry is pending, else caches a redirect to the new binding, counted; past N
 * (`unstable`) it caches the terminal `KeyUnstable` instead. So the cache moves forward only past a holder that can
 * never apply the command (its binding changed, and bids are never reused), at most one holder ever applies it, and
 * a command visits at most N + 1 holders.
 *
 * **Time** (`ticks`): each `seen` entry is swept RETENTION ticks after it was written, and every target answers the
 * terminal `CommandExpired` to a command CUTOFF ticks old that it has no entry for (the row's issuance time).
 *
 * Faults, each bounded per job: S crashes (memory lost), an Auth shard crashes (mid-batch, mid-command), an answer is
 * lost, a transient failure, a hook that throws, a bookmark of S and a restore to it anywhere (the restored timeline re-runs its
 * script: new mutations, new ids; the erased timeline's calls still in flight may land), the key's binding released
 * by its holder (the release then reaches D as the system's own step; D's entry is then pending, then bound to the
 * other home under a new `bid`), and time passing (`ticks`). There is no Auth restore: "at most one effect" holds only
 * without independent Auth-shard restores (§5.5).
 *
 * Invariants:
 * - **C-once** (every step): no command's effect is applied twice, over every Auth shard and every timeline of S;
 * - **C-result** (every step): in S's current timeline, a command's `onComplete` ran at most once, with the result
 *   the effect recorded;
 * - **C-order** (every step): on each Auth shard, the commands of one pair that S's current timeline still has (or
 *   had) are applied in `seq` order (commands erased by a restore are exempt: their late calls are the residual);
 * - **C-final** (from every state, completed with every fault off): S's table and jobs are empty, and every command of
 *   S's current timeline was applied exactly once (none after `KeyUnstable` or `HookFailed`, at most once after `CommandExpired`) and
 *   its `onComplete` ran exactly once;
 * - **C-term** (every step): D redirects a command to at most N + 1 bindings;
 * - **C-unstable** (every step): D caches `KeyUnstable` only after redirecting the command to N + 1 bindings;
 * - **C-hook** (every step): `HookFailed` is written only after the command's own hook threw HOOKS times, over every
 *   timeline of S: no other failure counts, and an app shard's restore does not start the count over.
 * `CommandExpired` is exempt from C-result: it claims only that this delivery applied nothing.
 */
import { clone, complete, type Counts, type Model, type Step, type Violation } from "./checker.ts";

export type CommandsSeed = {
  /** The seen entry (with the result) is written in its own transaction after the effect's. */
  seenOutsideTx?: boolean;
  /** The commit does not look at `seen` again inside its transaction: only the prepare step, before the await, did. */
  noRecheck?: boolean;
  /** S deletes the answered rows in one transaction and writes their `onComplete` jobs in a later one. */
  resultApart?: boolean;
  /** The target forgets an id once it has answered it (no retention). */
  pruneOnAnswer?: boolean;
  /** The target dedups by the source's sequence (one mark per source), not by id: #396's hazard in this direction. */
  seqDedup?: boolean;
  /** The id is drawn when a call is sent, not at insert: a re-send carries a new id. */
  idAtSend?: boolean;
  /** A transient failure answers `retry` for its command and the batch goes on. */
  skipTransient?: boolean;
  /** A redirect re-enqueues the command under a new id. */
  redirectNewId?: boolean;
  /** A redirect deletes the row in one transaction and inserts it on the holder's pair in a later one. */
  redirectDeleteFirst?: boolean;
  /** A permanent failure's transaction writes its result without checking `seen` again (M1 on PR #468). */
  failNoRecheck?: boolean;
  /** `HookFailed`'s transaction counts and writes without checking `seen` again. */
  hookNoRecheck?: boolean;
  /** Every transient failure counts towards `HookFailed`, not only what a hook threw. */
  transientCounts?: boolean;
  /** D does not cache its redirect: every send of a keyed command is resolved afresh. */
  noRedirectCache?: boolean;
  /** D answers its cached redirect even to a row sent back by `notHeld` (M2 on PR #468: the loop). */
  notHeldReusesCache?: boolean;
  /** D re-resolves every row sent back by `notHeld`, whatever bid its cache holds (no compare-and-set). */
  redirectNoCas?: boolean;
  /** The holder applies whenever it holds the key now, whatever binding the redirect named. */
  holderNoBid?: boolean;
  /** D answers a `notHeld` whose binding is still its active entry (the release not arrived) with that redirect again. */
  notHeldRedirectsSameBid?: boolean;
  /** D keeps re-resolving past N, never caching the terminal `KeyUnstable`. */
  noTerminalAfterN?: boolean;
  /** Targets apply a command whatever its issuance time (no refusal past the retention's cutoff). */
  noAgeCheck?: boolean;
};

export interface CommandsOptions {
  /** S's mutations, in order, each inserting one command for `A`, or for `D` (addressed by a key held on H). */
  script: Array<"A" | "D">;
  batch: number;
  /** Calls S sends at most. */
  sends: number;
  /** Calls for one pair in flight at most (default 2: a timed-out one and its re-send). */
  inflight?: number;
  crashS?: number;
  crashAuth?: number;
  lose?: number;
  transient?: number;
  /** How many times the app's hook may throw. */
  throws?: number;
  /** A bookmark of S and a restore to it, each once, anywhere. */
  restore?: boolean;
  /** Changes of the key's binding (release, then bind to the other home), at most. */
  moves?: number;
  /** D's re-resolutions per command before the terminal `KeyUnstable` (N; default 1 here, 8 in the design). */
  unstable?: number;
  /** Clock ticks at most (time passing: `seen` entries expire after RETENTION ticks, commands are refused at CUTOFF). */
  ticks?: number;
}

/** `seen`'s retention, and the age past which every target refuses a command (the retention minus a margin). */
const RETENTION = 2;
const CUTOFF = 1;
/** A command whose hook threw this often fails for good (10 in the design). */
const HOOKS = 2;

type Target = "A" | "D" | "H" | "G";
type Home = "H" | "G";
type Res =
  | { k: "ok"; at: Target; n: number }
  | { k: "fail" }
  | { k: "redirect"; at: Home; bid: number; rr: number }
  | { k: "notHeld" }
  | { k: "retry" }
  | { k: "unstable" }
  | { k: "hookFailed" }
  | { k: "expired" };
/**
 * `origin`: the command's identity for the invariants alone (never sent); `id`: what is sent (0: not drawn yet);
 * `via`: the binding a redirect named; `failed`: the bid a holder answered `notHeld` for; `born`: the issuance time,
 * set at insert and never changed (with `ticks` only).
 */
type Row = { origin: number; id: number; seq: number; to: Target; byKey: boolean; via?: { at: Home; bid: number }; failed?: number; born?: number };
type Job = { origin: number; res: Res };
type S = { rows: Row[]; seq: number; jobs: Job[]; done: Record<string, Res[]>; script: number; ins: number[] };
type Call = { call: number; to: Target; rows: Row[] };
type Applier = { call: number; rows: Row[]; i: number; prepared: boolean; threw?: true; results: Array<{ seq: number; id: number; res: Res }>; pendingSeen: Array<{ id: number; res: Res }> };
type Auth = { seen: Record<string, Res>; at: Record<string, number>; bySeq: Record<string, Res>; mark: number; n: number; appliers: Applier[]; made: Record<string, true>; fails: Record<string, number> };
type Answer = { call: number; to: Target; results: Applier["results"] };

export interface State {
  s: S;
  /** S's memory: the call it waits on per pair; work a seed leaves for a later transaction. */
  live: Partial<Record<Target, number>>;
  later: Array<{ t: "job"; job: Job } | { t: "insert"; row: Row }>;
  calls: Call[];
  answers: Answer[];
  auth: Record<Target, Auth>;
  /** Effects per command identity, never rewound (no Auth restore). */
  eff: Record<string, number>;
  /** The first result recorded for each command identity (what every `onComplete` must see). */
  truth: Record<string, Res>;
  /** Apply order per Auth shard, by identity, with the pair it came from. */
  log: Record<Target, Array<[number, Target]>>;
  /** Every identity ever inserted, in order (S's timelines together). */
  all: number[];
  nextOrigin: number;
  nextId: number;
  nextCall: number;
  sends: number;
  budget: { crashS: number; crashAuth: number; lose: number; transient: number; throws: number; moves: number; ticks: number };
  bookmark: S | null;
  restored: boolean;
  /** D's entry for the key: its home and bid, or pending (released, not yet bound again). */
  bind: { at: Home; bid: number; pending: boolean };
  /** Each home's own binding of the key (the bid it holds it under), and a release on its way to D. */
  held: Record<Home, number | null>;
  releasing: boolean;
  /** The bids D redirected each command to (for the invariants alone). */
  redirected: Record<string, number[]>;
  /** The number of bindings D had redirected a command to when it cached `KeyUnstable` for it. */
  unstableAfter: Record<string, number>;
  /** How often each command's hook threw, and how often it had when `HookFailed` was written (for the invariants alone). */
  threw: Record<string, number>;
  hookFailedAfter: Record<string, number>;
  clock: number;
}

const TARGETS: Target[] = ["A", "D", "H", "G"];
const emptyAuth = (): Auth => ({ seen: {}, at: {}, bySeq: {}, mark: 0, n: 0, appliers: [], made: {}, fails: {} });

export function commandsModel(o: CommandsOptions, seed: CommandsSeed = {}): Model<State> {
  const inflight = o.inflight ?? 2;
  const N = o.unstable ?? 1;
  const initial = (): State => ({
    s: { rows: [], seq: 0, jobs: [], done: {}, script: 0, ins: [] },
    live: {},
    later: [],
    calls: [],
    answers: [],
    auth: { A: emptyAuth(), D: emptyAuth(), H: emptyAuth(), G: emptyAuth() },
    eff: {},
    truth: {},
    log: { A: [], D: [], H: [], G: [] },
    all: [],
    nextOrigin: 1,
    nextId: 1,
    nextCall: 1,
    sends: 0,
    budget: { crashS: o.crashS ?? 0, crashAuth: o.crashAuth ?? 0, lose: o.lose ?? 0, transient: o.transient ?? 0, throws: o.throws ?? 0, moves: o.moves ?? 0, ticks: o.ticks ?? 0 },
    bookmark: null,
    restored: false,
    bind: { at: "H", bid: 1, pending: false },
    held: { H: 1, G: null },
    releasing: false,
    redirected: {},
    unstableAfter: {},
    threw: {},
    hookFailedAfter: {},
    clock: 0,
  });
  const terminal = (r: Res | undefined) => r?.k === "unstable" || r?.k === "expired" || r?.k === "hookFailed";

  const check = (st: State, out: Violation[]) => {
    for (const [origin, n] of Object.entries(st.eff)) if (n > 1) out.push(`C-once: command ${origin} applied ${n} times`);
    for (const [origin, runs] of Object.entries(st.s.done)) {
      if (runs.length > 1) out.push(`C-result: onComplete of command ${origin} ran ${runs.length} times`);
      const t = st.truth[origin];
      // `expired` claims nothing (an earlier delivery may have applied the command): any effect is consistent with it.
      if (runs[0] && runs[0].k !== "expired" && JSON.stringify(runs[0]) !== JSON.stringify(t)) out.push(`C-result: onComplete of command ${origin} got ${JSON.stringify(runs[0])}, the effect recorded ${JSON.stringify(t)}`);
    }
    for (const [origin, bids] of Object.entries(st.redirected)) {
      if (new Set(bids).size > N + 1) out.push(`C-term: D redirected command ${origin} to ${new Set(bids).size} bindings, past N + 1 = ${N + 1}`);
    }
    for (const [origin, n] of Object.entries(st.unstableAfter)) {
      if (n < N + 1) out.push(`C-unstable: command ${origin} failed KeyUnstable after ${n} binding(s) of its key, fewer than N + 1 = ${N + 1}`);
    }
    for (const [origin, n] of Object.entries(st.hookFailedAfter)) {
      if (n < HOOKS) out.push(`C-hook: command ${origin} failed HookFailed after its hook threw ${n} time(s), fewer than ${HOOKS}`);
    }
    const erased = new Set(st.restored ? st.all.filter((x) => !st.s.ins.includes(x) && !(st.bookmark?.ins.includes(x) ?? false)) : []);
    for (const t of TARGETS) {
      const last: Partial<Record<Target, number>> = {};
      for (const [origin, from] of st.log[t]) {
        if (erased.has(origin)) continue;
        if ((last[from] ?? 0) > origin) out.push(`C-order: on ${t}, command ${origin} (pair ${from}) applied after command ${last[from]}`);
        last[from] = Math.max(last[from] ?? 0, origin);
      }
    }
  };

  const step = (name: string, run: (x: State, c: Counts) => void, fault = false): Step<State> => ({
    name,
    fault,
    run: (x, out, c) => {
      run(x, c);
      check(x, out);
    },
  });

  /** `completing`: the end check's completion, which sends past the bound (the bound only limits the exploration). */
  const enabled = (st: State, completing = false): Step<State>[] => {
    const steps: Step<State>[] = [];
    const s = st.s;
    // S's mutations (its script position is part of its SQLite: a restore re-runs the rest, with new ids).
    if (s.script < o.script.length) {
      steps.push(step(`insert ${o.script[s.script]}`, (x) => {
        const to = o.script[x.s.script]!;
        const origin = x.nextOrigin++;
        const id = seed.idAtSend ? 0 : x.nextId++;
        x.s.rows.push({ origin, id, seq: ++x.s.seq, to, byKey: to === "D", ...(o.ticks ? { born: x.clock } : {}) });
        x.s.script++;
        x.s.ins.push(origin);
        x.all.push(origin);
      }));
    }
    // S's alarm: per pair, the first `batch` rows, unless it waits on a call for that pair.
    for (const t of TARGETS) {
      const rows = s.rows.filter((r) => r.to === t).sort((a, b) => a.seq - b.seq).slice(0, o.batch);
      if (!rows.length) continue;
      const busy = st.calls.filter((c) => c.to === t).length + st.auth[t].appliers.length + st.answers.filter((a) => a.to === t).length;
      if (st.live[t] === undefined && (completing || (st.sends < o.sends && busy < inflight))) {
        steps.push(step(`send ${t}`, (x, c) => {
          const call = x.nextCall++;
          const sent = clone(rows).map((r) => (seed.idAtSend ? { ...r, id: x.nextId++ } : r));
          x.calls.push({ call, to: t, rows: sent });
          x.live[t] = call;
          x.sends++;
          c["sends"] = 1;
        }));
      }
      if (st.live[t] !== undefined) steps.push(step(`timeout ${t}`, (x, c) => {
        delete x.live[t];
        c["timeouts"] = 1;
      }));
    }
    // Calls reach their Auth shard.
    st.calls.forEach((call, i) => steps.push(step(`deliver ${call.call}`, (x) => {
      const [cl] = x.calls.splice(i, 1);
      x.auth[cl!.to].appliers.push({ call: cl!.call, rows: cl!.rows, i: 0, prepared: false, results: [], pendingSeen: [] });
    })));
    for (const t of TARGETS) {
      st.auth[t].appliers.forEach((ap, k) => {
        const tag = `${t}#${ap.call}`;
        if (ap.pendingSeen.length) {
          steps.push(step(`seen ${tag}`, (x) => {
            const a = x.auth[t].appliers[k]!;
            for (const p of a.pendingSeen) {
              x.auth[t].seen[p.id] = p.res;
              if (o.ticks) x.auth[t].at[p.id] = x.clock;
            }
            a.pendingSeen = [];
          }));
        }
        if (ap.i >= ap.rows.length) {
          if (!ap.pendingSeen.length) steps.push(step(`reply ${tag}`, (x) => {
            const [a] = x.auth[t].appliers.splice(k, 1);
            x.answers.push({ call: a!.call, to: t, results: a!.results });
            if (seed.pruneOnAnswer) for (const r of a!.results) delete x.auth[t].seen[r.id];
          }));
          return;
        }
        const row = ap.rows[ap.i]!;
        const cached = (au: Auth): Res | undefined => {
          if (seed.seqDedup) return row.seq <= au.mark ? au.bySeq[row.seq] ?? { k: "retry" } : undefined;
          const hit = au.seen[row.id];
          // D's re-resolve: a row sent back by `notHeld` passes the cached redirect only if that redirect named the
          // binding that failed (the compare-and-set); else the cache already moved on, and answers.
          if (t === "D" && hit?.k === "redirect" && row.failed !== undefined && !seed.notHeldReusesCache && (seed.redirectNoCas || hit.bid === row.failed)) return undefined;
          return hit;
        };
        if (!ap.prepared) {
          steps.push(step(`prepare ${tag}`, (x, c) => {
            const a = x.auth[t].appliers[k]!;
            const hit = cached(x.auth[t]);
            if (hit) {
              a.results.push({ seq: row.seq, id: row.id, res: hit });
              a.i++;
              c["duplicates"] = 1;
            } else a.prepared = true;
          }));
          return;
        }
        /** In a transaction that found nothing in `seen`: the failure counted, then `retry` or `HookFailed` for good. */
        const count = (x: State, a: Applier, c: Counts): void => {
          const au = x.auth[t];
          const n = (au.fails[row.id] = (au.fails[row.id] ?? 0) + 1);
          if (n < HOOKS) {
            a.results.push({ seq: row.seq, id: row.id, res: { k: "retry" } });
            a.i = a.rows.length;
            return;
          }
          const res: Res = { k: "hookFailed" };
          au.seen[row.id] = res;
          x.truth[row.origin] ??= res;
          x.hookFailedAfter[row.origin] = x.threw[row.origin] ?? 0;
          a.results.push({ seq: row.seq, id: row.id, res });
          a.i++;
          c["hookFailed"] = 1;
        };
        if (ap.threw) {
          steps.push(step(`count ${tag}`, (x, c) => {
            const a = x.auth[t].appliers[k]!;
            const hit = seed.hookNoRecheck ? undefined : cached(x.auth[t]);
            if (hit) {
              a.results.push({ seq: row.seq, id: row.id, res: hit });
              a.i++;
              c["duplicates:hook"] = 1;
            } else count(x, a, c);
            a.prepared = false;
            delete a.threw;
          }));
          return;
        }
        if (st.budget.throws > 0 && cached(st.auth[t]) === undefined) {
          steps.push(step(`hook ${tag}`, (x, c) => {
            x.auth[t].appliers[k]!.threw = true;
            x.threw[row.origin] = (x.threw[row.origin] ?? 0) + 1;
            x.budget.throws--;
            c["hookThrows"] = 1;
          }, true));
        }
        steps.push(step(`commit ${tag}`, (x, c) => {
          const au = x.auth[t];
          const a = au.appliers[k]!;
          const hit = seed.noRecheck ? undefined : cached(au);
          if (hit) {
            a.results.push({ seq: row.seq, id: row.id, res: hit });
            c["duplicates:commit"] = 1;
          } else {
            let res: Res;
            const b = x.bind;
            const prev = au.seen[row.id];
            if (o.ticks && !seed.noAgeCheck && x.clock - row.born! >= CUTOFF) {
              // Older than the retention's cutoff, and not in `seen`: refused for good, never applied.
              res = { k: "expired" };
              c["expired"] = 1;
            } else if (t === "D" && row.byKey && b.pending) {
              // The entry is pending: no holder to name yet. A `retry` (with the command's backoff), not a redirect.
              res = { k: "retry" };
              c["pending"] = 1;
            } else if (t === "D" && row.byKey && row.failed !== undefined && b.bid === row.failed && !seed.notHeldRedirectsSameBid) {
              // The holder released, its release has not reached D: the binding that failed is still the entry.
              res = { k: "retry" };
              c["releasePending"] = 1;
            } else if (t === "D" && row.byKey) {
              const rr = prev?.k === "redirect" ? prev.rr + 1 : 0;
              if (rr > N && !seed.noTerminalAfterN) {
                res = { k: "unstable" };
                x.unstableAfter[row.origin] = new Set(x.redirected[row.origin] ?? []).size;
                x.truth[row.origin] ??= res;
                c["unstable"] = 1;
              } else {
                res = { k: "redirect", at: b.at, bid: b.bid, rr };
                (x.redirected[row.origin] ??= []).push(b.bid);
                c["redirects"] = 1;
              }
            } else if (row.byKey && (seed.holderNoBid ? x.held[t as Home] === null : x.held[t as Home] !== row.via?.bid)) {
              // Not under the binding the redirect named: never applied here (bids are never reused).
              res = { k: "notHeld" };
              c["notHeld"] = 1;
            } else {
              res = { k: "ok", at: t, n: ++au.n };
              x.eff[row.origin] = (x.eff[row.origin] ?? 0) + 1;
              x.truth[row.origin] ??= res;
              x.log[t].push([row.origin, row.byKey ? "D" : t]);
              au.made[row.id] = true;
              c["applied"] = 1;
            }
            const cache = res.k === "ok" || res.k === "unstable" || res.k === "expired" || (res.k === "redirect" && !seed.noRedirectCache);
            if (res.k === "retry" || res.k === "notHeld" || !cache) a.results.push({ seq: row.seq, id: row.id, res });
            if (res.k === "retry") {
              // Like a transient failure: the batch ends here.
              a.i = a.rows.length;
              a.prepared = false;
              return;
            }
            if (!cache) {
              a.i++;
              a.prepared = false;
              return;
            }
            if (seed.seenOutsideTx) a.pendingSeen.push({ id: row.id, res });
            else {
              au.seen[row.id] = res;
              if (o.ticks) au.at[row.id] = x.clock;
            }
            if (seed.seqDedup) {
              au.mark = Math.max(au.mark, row.seq);
              au.bySeq[row.seq] = res;
            }
            a.results.push({ seq: row.seq, id: row.id, res });
          }
          a.i++;
          a.prepared = false;
        }));
        if (st.auth[t].made[row.id]) {
          // A permanent failure after the await (a conflict on the key its own effect now holds, an authority read
          // made before the removal it raced): its transaction checks `seen` again and answers the stored result.
          steps.push(step(`fail ${tag}`, (x, c) => {
            const au = x.auth[t];
            const a = au.appliers[k]!;
            const hit = seed.failNoRecheck ? undefined : cached(au);
            if (hit) {
              a.results.push({ seq: row.seq, id: row.id, res: hit });
              c["duplicates:fail"] = 1;
            } else {
              // Past the cutoff with no `seen` entry, the failure may contradict an effect whose result expired.
              const old = o.ticks && !seed.noAgeCheck && x.clock - row.born! >= CUTOFF;
              const res: Res = old ? { k: "expired" } : { k: "fail" };
              au.seen[row.id] = res;
              if (o.ticks) au.at[row.id] = x.clock;
              a.results.push({ seq: row.seq, id: row.id, res });
              c["failures"] = 1;
            }
            a.i++;
            a.prepared = false;
          }));
        }
        if (st.budget.transient > 0) {
          steps.push(step(`transient ${tag}`, (x, c) => {
            const a = x.auth[t].appliers[k]!;
            a.prepared = false;
            if (seed.transientCounts) count(x, a, c);
            else {
              a.results.push({ seq: row.seq, id: row.id, res: { k: "retry" } });
              if (seed.skipTransient) a.i++;
              else a.i = a.rows.length;
            }
            x.budget.transient--;
            c["transient"] = 1;
          }, true));
        }
      });
      if (st.budget.crashAuth > 0 && st.auth[t].appliers.length) {
        steps.push(step(`crash ${t}`, (x, c) => {
          x.auth[t].appliers = [];
          x.budget.crashAuth--;
          c[`crash:${t}`] = 1;
        }, true));
      }
    }
    // Answers reach S.
    st.answers.forEach((ans, i) => {
      steps.push(step(`recv ${ans.call}`, (x, c) => {
        const [a] = x.answers.splice(i, 1);
        if (x.live[a!.to] !== a!.call) {
          c["staleAnswers"] = 1;
          return;
        }
        delete x.live[a!.to];
        for (const r of a!.results) {
          if (r.res.k === "retry") break;
          const at = x.s.rows.findIndex((row) => row.to === a!.to && (seed.idAtSend ? row.seq === r.seq : row.id === r.id));
          if (at < 0) continue;
          const row = x.s.rows[at]!;
          x.s.rows.splice(at, 1);
          if (r.res.k === "redirect" || r.res.k === "notHeld") {
            const moved: Row = r.res.k === "redirect"
              ? { origin: row.origin, id: seed.redirectNewId ? x.nextId++ : row.id, seq: ++x.s.seq, to: r.res.at, byKey: true, via: { at: r.res.at, bid: r.res.bid }, ...(row.born !== undefined ? { born: row.born } : {}) }
              : { origin: row.origin, id: row.id, seq: ++x.s.seq, to: "D", byKey: true, failed: row.via!.bid, ...(row.born !== undefined ? { born: row.born } : {}) };
            if (seed.redirectDeleteFirst) x.later.push({ t: "insert", row: moved });
            else x.s.rows.push(moved);
            continue;
          }
          const job = { origin: row.origin, res: r.res };
          if (seed.resultApart) x.later.push({ t: "job", job });
          else x.s.jobs.push(job);
        }
        c["answers"] = 1;
      }));
      if (st.budget.lose > 0) steps.push(step(`lose ${ans.call}`, (x, c) => {
        x.answers.splice(i, 1);
        x.budget.lose--;
        c["lost"] = 1;
      }, true));
    });
    // The key's binding changes: the holder releases it (a fault: the app's own write there), dropping its binding and
    // queueing `release` to D; D's entry stays active until that arrives, then pending; then bound to the other home.
    if (st.budget.moves > 0 && !st.bind.pending && !st.releasing) steps.push(step("release key", (x, c) => {
      x.held[x.bind.at] = null;
      x.releasing = true;
      x.budget.moves--;
      c["moves"] = 1;
    }, true));
    if (st.releasing) steps.push(step("released at D", (x) => {
      x.bind.pending = true;
      x.releasing = false;
    }));
    if (st.bind.pending) steps.push(step("bind key", (x) => {
      const at: Home = x.bind.at === "H" ? "G" : "H";
      x.bind = { at, bid: x.bind.bid + 1, pending: false };
      x.held[at] = x.bind.bid;
    }));
    // Time: a tick (an environment step), and each shard's retention sweep of `seen` entries RETENTION ticks old.
    if (st.budget.ticks > 0) steps.push(step("tick", (x) => {
      x.clock++;
      x.budget.ticks--;
    }, true));
    if (o.ticks) for (const t of TARGETS) {
      if (Object.values(st.auth[t].at).some((w) => st.clock - w >= RETENTION)) steps.push(step(`expire ${t}`, (x, c) => {
        const au = x.auth[t];
        for (const [id, w] of Object.entries(au.at)) if (x.clock - w >= RETENTION) {
          delete au.seen[id];
          delete au.at[id];
        }
        c["swept"] = 1;
      }));
    }
    if (st.later.length) steps.push(step("later", (x) => {
      const w = x.later.shift()!;
      if (w.t === "job") x.s.jobs.push(w.job);
      else {
        w.row.seq = ++x.s.seq;
        x.s.rows.push(w.row);
      }
    }));
    if (s.jobs.length) steps.push(step("job", (x) => {
      const j = x.s.jobs.shift()!;
      (x.s.done[j.origin] ??= []).push(j.res);
    }));
    if (st.budget.crashS > 0) steps.push(step("crash S", (x, c) => {
      x.live = {};
      x.later = [];
      x.budget.crashS--;
      c["crash:S"] = 1;
    }, true));
    if (o.restore && !st.bookmark && !st.restored) steps.push(step("bookmark S", (x) => void (x.bookmark = clone(x.s)), true));
    if (o.restore && st.bookmark && !st.restored) {
      steps.push(step("restore S", (x, c) => {
        x.s = clone(x.bookmark!);
        x.live = {};
        x.later = [];
        x.restored = true;
        c["restore"] = 1;
      }, true));
    }
    return steps;
  };

  const ORDER = ["bind", "released", "expire", "seen", "reply", "count", "commit", "prepare", "deliver", "recv", "later", "job", "insert", "send", "timeout"];
  const finish = (st0: State): Violation[] => {
    const st = clone(st0);
    const out = complete({ enabled: (x: State) => enabled(x, true) }, st, ORDER);
    if (out.length) return out;
    if (st.s.rows.length || st.s.jobs.length) return [`C-final: S still holds ${st.s.rows.length} rows and ${st.s.jobs.length} jobs`];
    for (const origin of st.s.ins) {
      const r = st.s.done[origin]?.[0];
      // A terminal failure: `unstable` and `hookFailed` applied nothing, `expired` at most once (an earlier delivery's effect).
      const want = r?.k === "unstable" || r?.k === "hookFailed" ? [0] : r?.k === "expired" ? [0, 1] : [1];
      if (!want.includes(st.eff[origin] ?? 0)) return [`C-final: command ${origin} applied ${st.eff[origin] ?? 0} times${terminal(r) ? ` (result ${r!.k})` : ""}`];
      if ((st.s.done[origin]?.length ?? 0) !== 1) return [`C-final: onComplete of command ${origin} ran ${st.s.done[origin]?.length ?? 0} times`];
    }
    return [];
  };

  return { initial, enabled: (st) => enabled(st), finish };
}
