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
 * answers `retry` for that command and ends the batch. A crash drops the shard's appliers; its SQLite (`seen`,
 * effects) stays. The shards are never restored here (no Auth restore path exists: auth-sharding.md "Known open
 * points", H5).
 *
 * **Keyed commands** (§4.3): D answers from `seen` (its cached redirect) or, the first time, `redirect (holder, bid)`
 * from its entry, or `retry` while the entry is pending. The holder applies only under that binding (`bid`), else it
 * answers `notHeld`, and S moves the row back to D's pair, same id, marked with the failed `bid`. D re-resolves such
 * a row only when its cached redirect names that `bid` (a compare-and-set), and caches the new redirect; otherwise it
 * answers the cached one. So the cache moves forward only past a holder that can never apply the command (its
 * binding changed, and bids are never reused), and at most one holder ever applies it.
 *
 * Faults, each bounded per job: S crashes (memory lost), an Auth shard crashes (mid-batch, mid-command), an answer is
 * lost, a transient failure, a bookmark of S and a restore to it anywhere (the restored timeline re-runs its
 * script: new mutations, new ids; the erased timeline's calls still in flight may land), the key's binding released
 * (pending, then bound to the other home under a new `bid`).
 *
 * Invariants:
 * - **C-once** (every step): no command's effect is applied twice, over every Auth shard and every timeline of S;
 * - **C-result** (every step): in S's current timeline, a command's `onComplete` ran at most once, with the result
 *   the effect recorded;
 * - **C-order** (every step): on each Auth shard, the commands of one pair that S's current timeline still has (or
 *   had) are applied in `seq` order (commands erased by a restore are exempt: their late calls are the residual);
 * - **C-final** (from every state, completed with every fault off): S's table and jobs are empty, and every command of
 *   S's current timeline was applied exactly once and its `onComplete` ran exactly once.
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
  /** D does not cache its redirect: every send of a keyed command is resolved afresh. */
  noRedirectCache?: boolean;
  /** D answers its cached redirect even to a row sent back by `notHeld` (M2 on PR #468: the loop). */
  notHeldReusesCache?: boolean;
  /** D re-resolves every row sent back by `notHeld`, whatever bid its cache holds (no compare-and-set). */
  redirectNoCas?: boolean;
  /** The holder applies whenever it holds the key now, whatever binding the redirect named. */
  holderNoBid?: boolean;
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
  /** A bookmark of S and a restore to it, each once, anywhere. */
  restore?: boolean;
  /** Changes of the key's binding (release, then bind to the other home), at most. */
  moves?: number;
}

type Target = "A" | "D" | "H" | "G";
type Home = "H" | "G";
type Res = { k: "ok"; at: Target; n: number } | { k: "fail" } | { k: "redirect"; at: Home; bid: number } | { k: "notHeld" } | { k: "retry" };
/**
 * `origin`: the command's identity for the invariants alone (never sent); `id`: what is sent (0: not drawn yet);
 * `via`: the binding a redirect named; `failed`: the bid a holder answered `notHeld` for.
 */
type Row = { origin: number; id: number; seq: number; to: Target; byKey: boolean; via?: { at: Home; bid: number }; failed?: number };
type Job = { origin: number; res: Res };
type S = { rows: Row[]; seq: number; jobs: Job[]; done: Record<string, Res[]>; script: number; ins: number[] };
type Call = { call: number; to: Target; rows: Row[] };
type Applier = { call: number; rows: Row[]; i: number; prepared: boolean; results: Array<{ seq: number; id: number; res: Res }>; pendingSeen: Array<{ id: number; res: Res }> };
type Auth = { seen: Record<string, Res>; bySeq: Record<string, Res>; mark: number; n: number; appliers: Applier[]; made: Record<string, true> };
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
  budget: { crashS: number; crashAuth: number; lose: number; transient: number; moves: number };
  bookmark: S | null;
  restored: boolean;
  /** The key's binding: its home and bid, or pending (released, not yet bound). */
  bind: { at: Home; bid: number; pending: boolean };
}

const TARGETS: Target[] = ["A", "D", "H", "G"];
const emptyAuth = (): Auth => ({ seen: {}, bySeq: {}, mark: 0, n: 0, appliers: [], made: {} });

export function commandsModel(o: CommandsOptions, seed: CommandsSeed = {}): Model<State> {
  const inflight = o.inflight ?? 2;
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
    budget: { crashS: o.crashS ?? 0, crashAuth: o.crashAuth ?? 0, lose: o.lose ?? 0, transient: o.transient ?? 0, moves: o.moves ?? 0 },
    bookmark: null,
    restored: false,
    bind: { at: "H", bid: 1, pending: false },
  });

  const check = (st: State, out: Violation[]) => {
    for (const [origin, n] of Object.entries(st.eff)) if (n > 1) out.push(`C-once: command ${origin} applied ${n} times`);
    for (const [origin, runs] of Object.entries(st.s.done)) {
      if (runs.length > 1) out.push(`C-result: onComplete of command ${origin} ran ${runs.length} times`);
      const t = st.truth[origin];
      if (runs[0] && JSON.stringify(runs[0]) !== JSON.stringify(t)) out.push(`C-result: onComplete of command ${origin} got ${JSON.stringify(runs[0])}, the effect recorded ${JSON.stringify(t)}`);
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
        x.s.rows.push({ origin, id, seq: ++x.s.seq, to, byKey: to === "D" });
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
            for (const p of a.pendingSeen) x.auth[t].seen[p.id] = p.res;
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
            if (t === "D" && row.byKey && b.pending) {
              // The entry is pending: no holder to name yet. A `retry` (with the pair's backoff), not a redirect.
              res = { k: "retry" };
              c["pending"] = 1;
            } else if (t === "D" && row.byKey) {
              res = { k: "redirect", at: b.at, bid: b.bid };
              c["redirects"] = 1;
            } else if (row.byKey && (b.pending || b.at !== t || (!seed.holderNoBid && b.bid !== row.via?.bid))) {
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
            const cache = res.k === "ok" || (res.k === "redirect" && !seed.noRedirectCache);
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
            else au.seen[row.id] = res;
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
              const res: Res = { k: "fail" };
              au.seen[row.id] = res;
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
            a.results.push({ seq: row.seq, id: row.id, res: { k: "retry" } });
            a.prepared = false;
            if (seed.skipTransient) a.i++;
            else a.i = a.rows.length;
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
              ? { origin: row.origin, id: seed.redirectNewId ? x.nextId++ : row.id, seq: ++x.s.seq, to: r.res.at, byKey: true, via: { at: r.res.at, bid: r.res.bid } }
              : { origin: row.origin, id: row.id, seq: ++x.s.seq, to: "D", byKey: true, failed: row.via!.bid };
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
    // The key's binding changes: released (a fault: the app's own write elsewhere), then bound to the other home.
    if (st.budget.moves > 0 && !st.bind.pending) steps.push(step("release key", (x, c) => {
      x.bind.pending = true;
      x.budget.moves--;
      c["moves"] = 1;
    }, true));
    if (st.bind.pending) steps.push(step("bind key", (x) => {
      x.bind = { at: x.bind.at === "H" ? "G" : "H", bid: x.bind.bid + 1, pending: false };
    }));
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

  const ORDER = ["bind", "seen", "reply", "commit", "prepare", "deliver", "recv", "later", "job", "insert", "send", "timeout"];
  const finish = (st0: State): Violation[] => {
    const st = clone(st0);
    const out = complete({ enabled: (x: State) => enabled(x, true) }, st, ORDER);
    if (out.length) return out;
    if (st.s.rows.length || st.s.jobs.length) return [`C-final: S still holds ${st.s.rows.length} rows and ${st.s.jobs.length} jobs`];
    for (const origin of st.s.ins) {
      if ((st.eff[origin] ?? 0) !== 1) return [`C-final: command ${origin} applied ${st.eff[origin] ?? 0} times`];
      if ((st.s.done[origin]?.length ?? 0) !== 1) return [`C-final: onComplete of command ${origin} ran ${st.s.done[origin]?.length ?? 0} times`];
    }
    return [];
  };

  return { initial, enabled: (st) => enabled(st), finish };
}
