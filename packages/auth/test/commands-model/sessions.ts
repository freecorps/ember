/**
 * #235's session events (docs/design/auth-commands.md §9; auth-sharding.md §10.1 and §15 row 21), model E: one Auth
 * shard H, home of users U and V, delivering their session events to one app shard T, explored exhaustively
 * (`checker.ts`). It covers what D-89 moved to #235 from #217 c5c (model R's R17–R19 at `moves: 0` and their seeds)
 * on top of the delivery c5c built (the per-target drain, the per-user inbox, `_ember_auth_inbox_hw`) and #396's
 * lineage. It models the rules, not the code.
 *
 * **H** holds, per user, its live sessions (U and V exist from the start with none; `U!` deletes U, and a deleted
 * user writes nothing more, since ids are never reused), the per-(user, T) counter `sev`, and the `pseq` of
 * its last row to T (`_ember_auth_user_sev`); its queue to T (rows numbered by `pseq`: an event with its `sev`, the
 * user's sessions after it, and the change; a `sessionsResync` with the current `sev` and the live sessions;
 * `userGone`, a deleted user's last event); its lineage epoch. One delivery is in flight at a time (a per-pair FIFO);
 * its answer (T's mark) deletes the rows up to it, and may be lost. A resync request is answered by a resync row
 * behind every row already queued; a restore audit `(mark, epoch)` by one resync row per user with a row to T above the
 * mark, or per user it ever sent to T when the epoch is not H's own. A bookmark of H and a restore to it (the
 * platform's generation moves) mints a newer epoch; H then announces it to T when its restored state names T.
 *
 * **T** records a delivery in its inbox, in a transaction that runs no app code (never refused for a user's state);
 * an older epoch is refused; a newer one switches (the mark restarts, every user from H waits for a resync: `last`
 * set below every `sev`, its inbox entries dropped, a resync requested). Per user it applies the inbox entry
 * `last + 1`, or a resync above `last`, in the subscriber's transaction (the subscriber may throw: retried, never
 * parked); the apply deletes its own entry (a resync, every entry at or below it), and a separate drop deletes the
 * entries at or below `last`. A user whose inbox has entries none of which can apply asks H for a resync after the gap
 * bound (the 10-minute timer: any time here; `timers` requests outstanding at most, the timer re-arming while one is
 * slow). A restore of T to its bookmark rewinds the inbox, `last`, the subscriber's state and the mark (recorded with
 * the bookmark, D-90), and owes the audit. Faults: an acknowledged inbox entry lost, the subscriber throwing, a lost
 * delivery or answer, the two restores (each once, anywhere; `authBookmarkAtStart` and `appRestoreAfterAuth` bound
 * the job that has both).
 *
 * Invariants:
 * - **E-hist** (every apply): the subscriber's view of the user after the apply is H's at that `sev` (the row's), and
 *   `sev` only moves forward per user within one epoch and one timeline of T (a resync may repeat the current `sev`:
 *   it holds the same state);
 * - **E-final** (from every state, completed with every fault off and no new script write, then one more event per
 *   live user, completed again): T's view of every user is H's (the residual: H restored, outside Ember, to a point
 *   before its first row to T, leaves nothing naming T);
 * - **E-quiescent** (the same, without the extra event): the same, except after a lost inbox entry (the residual
 *   auth-commands.md §9.6 names: seen at the user's next event, which E-final writes);
 * - **E-head** (from every state, completed with U's subscriber failing for ever): V's view is H's. One user's
 *   failing subscriber, gap or resync holds up no other user's events.
 */
import { clone, completion, type Counts, type Model, type Step, type Violation } from "./checker.ts";

export type SessionsSeed = {
  /** No gap timer: a gap waits for an operator (`gap-waits-for-operator`). */
  noTimer?: boolean;
  /** T's restore owes no audit (`restore-without-audit`). */
  noAudit?: boolean;
  /** A failing subscriber's entry is dropped after its failure (`session-event-parks`). */
  parks?: boolean;
  /** T refuses a delivery whose row leaves a gap for its user (`sev-refuse-at-head`). */
  refuseAtHead?: boolean;
  /** A resync is applied whatever its `sev` (`resync-overwrites-newer`). */
  resyncAny?: boolean;
  /** The lowest entry is applied without waiting for `last + 1`. */
  noWait?: boolean;
  /** A switch keeps each user's `last` (the lineage's reset left out). */
  switchKeepsSev?: boolean;
  /** T ignores the epoch (one mark per source, #396's hazard). */
  noEpoch?: boolean;
  /** The audit starts at the bookmark's mark whatever its epoch. */
  auditIgnoresEpoch?: boolean;
};

export interface SessionsOptions {
  /** H's writes in order: `U+a` (U signs in, session a), `U-a` (a revoked), `U!` (U deleted: `userGone`). */
  script: string[];
  batch: number;
  lose?: number;
  /** An acknowledged inbox entry lost, once. */
  loseEntry?: boolean;
  /** U's subscriber throws this many times. */
  throws?: number;
  appRestore?: boolean;
  authRestore?: boolean;
  /** H's bookmark only before its first write (a restore to before every row: the bound that keeps `both` small). */
  authBookmarkAtStart?: boolean;
  /** T's restore comes only after H's (so the audit is answered in H's restored timeline: no double-restore residual). */
  appRestoreAfterAuth?: boolean;
  /** Resync requests one user may have outstanding (the gap timer re-arms after its bound while one is slow). Default 1. */
  timers?: number;
}

type User = "U" | "V";
type View = string[] | "gone";
type Row = { pseq: number; user: User; k: "ev" | "resync" | "gone"; sev: number; view: View; ch?: { op: "+" | "-"; s: string } };
type Entry = Omit<Row, "pseq">;
type H = { live: Record<string, string[]>; sev: Record<string, number>; userPseq: Record<string, number>; queue: Row[]; pseq: number; epoch: number; announce: boolean };
type T = { hw: { epoch: number; mark: number } | null; inbox: Record<string, Entry[]>; last: Record<string, number>; view: Record<string, View>; asked: Record<string, number> };
type Delivery = { epoch: number; rows: Row[] };
type Rpc = { t: "resync"; user: User } | { t: "audit"; mark: number; epoch: number | null };

export interface State {
  h: H;
  t: T;
  script: number;
  delivery: Delivery | null;
  answer: { epoch: number; mark: number } | null;
  rpc: Rpc[];
  epochs: number;
  hBookmark: H | null;
  hRestored: boolean;
  tBookmark: T | null;
  tRestored: boolean;
  audit: { mark: number; epoch: number | null } | null;
  budget: { lose: number; loseEntry: number; throws: number };
}

const USERS: User[] = ["U", "V"];
/** `last` while a user waits for the resync a switch asked for: below every `sev`, so any resync applies. */
const AWAIT = -1;

export function sessionsModel(o: SessionsOptions, seed: SessionsSeed = {}): Model<State> {
  const initial = (): State => ({
    h: { live: { U: [], V: [] }, sev: {}, userPseq: {}, queue: [], pseq: 0, epoch: 1, announce: false },
    t: { hw: null, inbox: {}, last: {}, view: {}, asked: {} },
    script: 0,
    delivery: null,
    answer: null,
    rpc: [],
    epochs: 1,
    hBookmark: null,
    hRestored: false,
    tBookmark: null,
    tRestored: false,
    audit: null,
    budget: { lose: o.lose ?? 0, loseEntry: o.loseEntry ? 1 : 0, throws: o.throws ?? 0 },
  });

  const viewOf = (h: H, u: User): View => h.live[u] ?? "gone";
  const push = (h: H, row: Omit<Row, "pseq">) => {
    const pseq = ++h.pseq;
    h.queue.push({ ...row, pseq });
    h.userPseq[row.user] = pseq;
  };
  const last = (t: T, u: User) => t.last[u] ?? 0;
  const applyRow = (x: State, u: User, e: Entry, out: Violation[], c: Counts) => {
    const before = last(x.t, u);
    // An event moves `sev` forward by one; a resync to any later `sev` (one at the same `sev` holds the same state).
    if (before !== AWAIT && (e.k === "resync" ? e.sev < before : e.sev <= before)) out.push(`E-hist: ${u}'s sev went back from ${before} to ${e.sev}`);
    let v: View = x.t.view[u] ?? [];
    if (e.k === "resync" || e.k === "gone") v = e.view;
    else if (v !== "gone" && e.ch) v = e.ch.op === "+" ? [...v, e.ch.s].sort() : v.filter((s) => s !== e.ch!.s);
    x.t.view[u] = v;
    x.t.last[u] = e.sev;
    // The apply deletes its own entry; a resync also passes every entry at or below it. Other stale entries go by
    // the drop step, as in the runtime (an event's apply leaves them: the drop deletes them in a later transaction).
    x.t.inbox[u] = (x.t.inbox[u] ?? []).filter((y) => y !== e && !(e.k === "resync" && y.sev <= e.sev));
    if (JSON.stringify(v) !== JSON.stringify(e.view)) out.push(`E-hist: after ${u}'s ${e.k} ${e.sev}, the subscriber holds ${JSON.stringify(v)}, H had ${JSON.stringify(e.view)}`);
    c[e.k === "resync" ? "resyncs" : "applied"] = 1;
  };

  const enabled = (st: State, skipUser?: User): Step<State>[] => {
    const steps: Step<State>[] = [];
    const step = (name: string, run: (x: State, out: Violation[], c: Counts) => void, fault = false) => steps.push({ name, fault, run });
    const { h, t } = st;
    // H's writes.
    if (st.script < o.script.length) {
      const w = o.script[st.script]!;
      step(`write ${w}`, (x) => {
        const u = w[0] as User;
        const hh = x.h;
        const cur = hh.live[u];
        x.script++;
        // A deleted user writes nothing more (the ids are never reused).
        if (cur === undefined) return;
        if (w[1] === "!") {
          delete hh.live[u];
          hh.sev[u] = (hh.sev[u] ?? 0) + 1;
          push(hh, { user: u, k: "gone", sev: hh.sev[u]!, view: "gone" });
          return;
        }
        const s = w.slice(2);
        const next = w[1] === "+" ? [...cur, s].sort() : cur.filter((y) => y !== s);
        hh.live[u] = next;
        hh.sev[u] = (hh.sev[u] ?? 0) + 1;
        push(hh, { user: u, k: "ev", sev: hh.sev[u]!, view: next, ch: { op: w[1] as "+" | "-", s } });
      });
    }
    // H's drain: one delivery in flight; an announcement owed after a mint goes even with no row.
    if (!st.delivery && !st.answer && (h.queue.length || h.announce)) {
      step("send", (x) => void (x.delivery = { epoch: x.h.epoch, rows: clone(x.h.queue.slice(0, o.batch)) }));
    }
    if (st.delivery) {
      step("deliver", (x, _out, c) => {
        const d = x.delivery!;
        x.delivery = null;
        const tt = x.t;
        const held = tt.hw;
        if (!seed.noEpoch && held && d.epoch < held.epoch) {
          x.answer = { epoch: d.epoch, mark: -1 };
          c["refused:stale"] = 1;
          return;
        }
        if (seed.noEpoch && !held) tt.hw = { epoch: d.epoch, mark: 0 };
        if (!seed.noEpoch && (!held || d.epoch > held.epoch)) {
          if (held) {
            for (const u of USERS) {
              // Every user from H: applied, or with rows waiting (c5c's switch converts those too).
              if (tt.view[u] === undefined && tt.last[u] === undefined && !(tt.inbox[u] ?? []).length) continue;
              if (!seed.switchKeepsSev) tt.last[u] = AWAIT;
              tt.inbox[u] = [];
              tt.asked[u] = 0;
            }
            c["switches"] = 1;
          }
          tt.hw = { epoch: d.epoch, mark: 0 };
        }
        const hw = tt.hw!;
        const fresh = d.rows.filter((r) => r.pseq > hw.mark);
        if (seed.refuseAtHead) {
          for (const r of fresh) {
            const l = last(tt, r.user);
            const box = tt.inbox[r.user] ?? [];
            if (r.k !== "resync" && l !== AWAIT && r.sev > l + 1 && !box.some((e) => e.sev === l + 1) && !fresh.some((y) => y.user === r.user && y.sev === l + 1)) {
              x.answer = { epoch: d.epoch, mark: -1 };
              c["refused:gap"] = 1;
              return;
            }
          }
        }
        for (const r of fresh) {
          const box = (tt.inbox[r.user] ??= []);
          const l = last(tt, r.user);
          const dup = r.k !== "resync" && ((l !== AWAIT && r.sev <= l) || box.some((e) => e.k === r.k && e.sev === r.sev));
          if (dup) c["duplicates"] = 1;
          else {
            const { pseq: _p, ...e } = r;
            box.push(e);
            // A resync answer is in: the request is no longer outstanding (a later gap may ask again).
            if (r.k === "resync") tt.asked[r.user] = Math.max(0, (tt.asked[r.user] ?? 0) - 1);
          }
          hw.mark = Math.max(hw.mark, r.pseq);
        }
        x.answer = { epoch: d.epoch, mark: hw.mark };
      });
      if (st.budget.lose > 0) step("lose delivery", (x, _o, c) => ((x.delivery = null), x.budget.lose--, (c["lost"] = 1)), true);
    }
    if (st.answer) {
      step("ack", (x) => {
        const a = x.answer!;
        x.answer = null;
        if (a.epoch !== x.h.epoch) return;
        // An answer ends the announcement (#396: retried until the app shard answers, a refusal included).
        x.h.announce = false;
        if (a.mark >= 0) x.h.queue = x.h.queue.filter((r) => r.pseq > a.mark);
      });
      if (st.budget.lose > 0) step("lose answer", (x, _o, c) => ((x.answer = null), x.budget.lose--, (c["lost"] = 1)), true);
    }
    // H answers requests behind every row it queued.
    st.rpc.forEach((m, i) => {
      step(m.t === "resync" ? `sevResync ${m.user}` : `audit ${m.mark}`, (x, _o, c) => {
        x.rpc.splice(i, 1);
        const hh = x.h;
        if (m.t === "resync") {
          push(hh, { user: m.user, k: "resync", sev: hh.sev[m.user] ?? 0, view: viewOf(hh, m.user) });
          return;
        }
        const all = seed.auditIgnoresEpoch ? false : m.epoch !== hh.epoch;
        for (const u of USERS) {
          const p = hh.userPseq[u];
          if (p === undefined) continue;
          if (all || p > m.mark) push(hh, { user: u, k: "resync", sev: hh.sev[u] ?? 0, view: viewOf(hh, u) });
        }
        c["audits"] = 1;
      });
    });
    // T's per-user apply turn, the gap timer, the stale drop.
    for (const u of USERS) {
      if (u === skipUser) continue;
      const box = t.inbox[u] ?? [];
      const l = last(t, u);
      const next = seed.noWait ? [...box].filter((e) => e.k !== "resync").sort((a, b) => a.sev - b.sev)[0] : box.find((e) => e.k !== "resync" && e.sev === l + 1 && l !== AWAIT);
      const resyncs = box.filter((e) => e.k === "resync" && (seed.resyncAny || e.sev > l || l === AWAIT));
      const candidates = [...(next ? [next] : []), ...resyncs];
      // A step addresses its entry by value: entries with the same content are interchangeable (one step for them all),
      // and entries that differ but share a kind and `sev` (two epochs' resyncs, under `noEpoch`) get distinct names.
      const named = new Map<string, string>();
      for (const e of candidates) {
        const id = JSON.stringify(e);
        if (named.has(id)) continue;
        const base = `${u} ${e.k} ${e.sev}`;
        const same = [...named.values()].filter((n) => n === base || n.startsWith(`${base} #`)).length;
        named.set(id, same ? `${base} #${same + 1}` : base);
      }
      const at = (x: State, id: string, out: Violation[], name: string): number => {
        const j = (x.t.inbox[u] ?? []).findIndex((y) => JSON.stringify(y) === id);
        if (j < 0) out.push(`model: ${name}'s entry is not in ${u}'s inbox`);
        return j;
      };
      for (const [id, name] of named) {
        step(`apply ${name}`, (x, out, c) => {
          const j = at(x, id, out, `apply ${name}`);
          if (j >= 0) applyRow(x, u, x.t.inbox[u]![j]!, out, c);
        });
        if (st.budget.throws > 0 && u === "U") {
          step(`fail ${name}`, (x, out, c) => {
            const j = at(x, id, out, `fail ${name}`);
            if (j < 0) return;
            x.budget.throws--;
            c["failures"] = 1;
            if (seed.parks) x.t.inbox[u] = x.t.inbox[u]!.filter((_y, i) => i !== j);
          }, true);
        }
      }
      const stale = box.filter((e) => !candidates.includes(e) && l !== AWAIT && e.sev <= l);
      if (stale.length) step(`drop ${u}`, (x, _o, c) => ((x.t.inbox[u] = x.t.inbox[u]!.filter((e) => !(e.sev <= l))), (c["drops"] = 1)));
      const waits = box.length > 0 && !candidates.length && !stale.length;
      // The gap timer fires again while a slow request is outstanding (it re-arms after its bound): `timers` at most.
      const asked = t.asked[u] ?? 0;
      // A user awaiting a switch's resync asks once, and again only if none is answered or waiting.
      if ((waits && !seed.noTimer && asked < (o.timers ?? 1)) || (l === AWAIT && !asked && !box.some((e) => e.k === "resync"))) {
        step(`timer ${u}`, (x, _o, c) => {
          x.t.asked[u] = asked + 1;
          x.rpc.push({ t: "resync", user: u });
          c[l === AWAIT ? "resync:switch" : "resync:gap"] = 1;
        });
      }
      if (st.budget.loseEntry > 0 && box.length) step(`lose entry ${u}`, (x, _o, c) => ((x.t.inbox[u] = x.t.inbox[u]!.slice(1)), x.budget.loseEntry--, (c["lostEntries"] = 1)), true);
    }
    if (st.audit) step("ask audit", (x) => ((x.rpc.push({ t: "audit", ...x.audit! }), (x.audit = null))));
    // Faults: the restores.
    if (o.appRestore && !st.tBookmark && !st.tRestored) step("T bookmark", (x) => void (x.tBookmark = clone(x.t)), true);
    if (o.appRestore && st.tBookmark && !st.tRestored && (!o.appRestoreAfterAuth || st.hRestored)) {
      step("T restore", (x, _o, c) => {
        x.t = clone(x.tBookmark!);
        x.t.asked = {};
        x.tRestored = true;
        if (!seed.noAudit) x.audit = { mark: x.t.hw?.mark ?? 0, epoch: x.t.hw?.epoch ?? null };
        c["restore:T"] = 1;
      }, true);
    }
    if (o.authRestore && !st.hBookmark && !st.hRestored && (!o.authBookmarkAtStart || !st.h.pseq)) step("H bookmark", (x) => void (x.hBookmark = clone(x.h)), true);
    if (o.authRestore && st.hBookmark && !st.hRestored) {
      step("H restore", (x, _o, c) => {
        x.h = clone(x.hBookmark!);
        x.h.epoch = ++x.epochs;
        x.h.announce = Object.keys(x.h.userPseq).length > 0;
        x.hRestored = true;
        c["restore:H"] = 1;
      }, true);
    }
    return steps;
  };

  const ORDER = ["deliver", "ack", "send", "apply", "drop", "sevResync", "audit", "ask audit", "timer"];
  const converged = (st: State, users: User[]): Violation[] => {
    const out: Violation[] = [];
    for (const u of users) {
      const want = viewOf(st.h, u);
      const got = st.t.view[u];
      const norm = (v: View | undefined) => (v === undefined || (Array.isArray(v) && !v.length) || v === "gone" ? "none" : JSON.stringify(v));
      if (norm(want) !== norm(got)) out.push(`${u}: T holds ${JSON.stringify(got ?? null)}, H has ${JSON.stringify(want ?? null)}`);
    }
    return out;
  };
  /**
   * Completes a copy of a state (no fault, no script write), then, with `probe`, writes one more event for each live user
   * and completes again; then `end`.
   */
  const settled = (probe: boolean, end: (st: State) => Violation[], skipUser?: User): ((st0: State) => Violation[]) => {
    const model = { enabled: (x: State) => enabled(x, skipUser) };
    const last = completion(model, ORDER, end);
    const first = !probe ? last : completion(model, ORDER, (st) => {
      for (const u of USERS) {
        const cur = st.h.live[u];
        if (cur === undefined) continue;
        st.h.live[u] = [...cur, "p"].sort();
        st.h.sev[u] = (st.h.sev[u] ?? 0) + 1;
        push(st.h, { user: u, k: "ev", sev: st.h.sev[u]!, view: st.h.live[u]!, ch: { op: "+", s: "p" } });
      }
      return last(st);
    });
    return (st0) => {
      const st = clone(st0);
      st.script = o.script.length;
      return first(st);
    };
  };
  // The residual of #396 (1): H restored, outside Ember, to before its first row to T names T nowhere.
  const hResidual = (x: State) => x.hRestored && !Object.keys(x.h.userPseq).length;
  const final = settled(true, (st) => (hResidual(st) ? [] : converged(st, USERS)));
  // With no later write: the residual §9.6 names, a lost inbox row seen only at its user's next event, is exempt.
  const quiescent = settled(false, (st) => (!hResidual(st) && st.budget.loseEntry === (o.loseEntry ? 1 : 0) ? converged(st, USERS) : []));
  const head = settled(true, (st) => (hResidual(st) ? [] : converged(st, ["V"])), "U");
  const finish = (st: State): Violation[] => {
    for (const [name, check] of [["E-final", final], ["E-quiescent", quiescent], ["E-head", head]] as const) {
      const out = check(st);
      if (out.length) return out.map((v) => `${name}: ${v}`);
    }
    return [];
  };
  return { initial, enabled: (st) => enabled(st), finish, records: { h: {}, t: {} } };
}
