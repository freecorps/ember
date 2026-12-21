/**
 * #396's model (docs/design/auth-sharding.md §5.2, "The outbox lineage"): one Auth shard S delivering profile rows to
 * one app shard T, explored exhaustively (breadth first, every state once). It models the rules, not the code: the
 * workerd tests (`packages/runtime/test/auth-outbox-lineage.test.ts`) run the code on the same cases.
 *
 * **S** holds its users (live or deleted, a value, `uver`), its outbox (rows numbered by `seq`, each the user's state
 * as written: the consistent read), its `seq` counter, and the outbox's epoch with the platform's bookmark generation
 * it was minted under. A send stamps the epoch on its rows; it first mints a new epoch when there is none or the
 * generation moved (the boot check, `ensureEpoch`). Events: a write (the script's next one), a bookmark (S's whole
 * state saved, once), a **restore** to it (everything rewinds, `seq` and `uver` included; a new instance; the platform's
 * generation moves), a **rebuild** of the outbox while it is empty (`seq` restarts; the epoch cleared; a new instance).
 *
 * **Deliveries** are messages in flight, delivered in any order, each at most once: a send while another is in flight
 * duplicates its rows (the queue's re-send), and a message of an instance that is gone (restored or rebuilt) can still
 * arrive after the new instance's (a stale delivery). An acknowledgement deletes the rows at or below it only on the
 * instance that sent (a gone instance never hears it).
 *
 * **T** holds, for S, its mark and the epoch it belongs to; its inbox; per user the applied `uver`, whether it is a
 * delete, and whether it came from S; and the app's copy. Recording: a row at or below the mark is a duplicate; a row of
 * an epoch other than the mark's switches the epoch: the mark restarts at 0, and every user T holds from S (applied, or
 * with rows waiting) gets a marker in place of its rows and its applied `uver` reset to 0. A marker is reconciled through S (its current state, read at one
 * step, applied at a later one, only to the marker it was read for). The apply takes a user's newest row (`uver`, then
 * `pseq`) above the applied one.
 *
 * Invariants: **I-drop**, after every recording: a row passed over as a duplicate was recorded before (no row is
 * acknowledged without being recorded). **I-final**, from every state: completed deterministically (a later write of a
 * probe user W, then every message delivered, every acknowledgement heard, every row sent, every marker reconciled,
 * every user applied), T converges and its copy of every user is S's.
 */

export type Seed = {
  /** #396 seed 1: the mark ignores the epoch (today's rule: one mark per source). */
  noEpochInMark?: boolean;
  /** #396 seed 2: a new epoch restarts the mark, but nothing is reconciled (`uver` order trusted across epochs). */
  noReconcile?: boolean;
  /** Markers, but the applied `uver` is not reset: an answer at or below it is dropped. */
  noUverReset?: boolean;
  /** An answer applied to the user's marker waiting now, not only to the marker it was read for. */
  noCas?: boolean;
};

export interface ModelOptions {
  /** S's writes, in order: `<user><op>`, op `+` create, `~` update, `-` delete (users U and V). */
  script: string[];
  /** A bookmark and a restore to it, each once, anywhere. */
  restore?: boolean;
  /** One rebuild of the empty outbox, anywhere. */
  rebuild?: boolean;
  /** Sends at most (bounds the state space). */
  sends: number;
  /** Rows per delivery. */
  batch: number;
}

type Row = { id: number; seq: number; user: string; del: boolean; val: number; uver: number };
type User = { live: boolean; val: number; uver: number };
type Source = { users: Record<string, User>; outbox: Row[]; seq: number; meta: { epoch: number; gen: number } | null };
type Msg = { inst: number; epoch: number; rows: Row[] };
type InboxRow = { pseq: number; user: string; uver: number; del: boolean; val: number; marker: number | null; fromS: boolean };
type Answer = { live: true; val: number; uver: number } | { live: false; uver: number | null };

export interface State {
  s: Source;
  inst: number;
  gen: number;
  nextEpoch: number;
  nextRow: number;
  nextMarker: number;
  script: number;
  sends: number;
  bookmark: Source | null;
  restored: boolean;
  rebuilt: boolean;
  msgs: Msg[];
  acks: Array<{ inst: number; ack: number }>;
  hw: { epoch: number | null; mark: number } | null;
  inbox: InboxRow[];
  sync: Record<string, { uver: number; del: boolean; fromS: boolean }>;
  app: Record<string, number>;
  reads: Array<{ user: string; marker: number; answer: Answer }>;
  /** Ids of every row T recorded (as itself or as a marker): I-drop's witness. */
  recorded: number[];
}

const clone = <T>(v: T): T => structuredClone(v);

export function initial(): State {
  return {
    s: { users: {}, outbox: [], seq: 0, meta: null },
    inst: 0,
    gen: 0,
    nextEpoch: 1,
    nextRow: 1,
    nextMarker: 1,
    script: 0,
    sends: 0,
    bookmark: null,
    restored: false,
    rebuilt: false,
    msgs: [],
    acks: [],
    hw: null,
    inbox: [],
    sync: {},
    app: {},
    reads: [],
    recorded: [],
  };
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
  st.s.outbox.push({ id: st.nextRow++, seq: ++st.s.seq, user, del: !u.live, val: u.val, uver });
}

/** S's current state of a user, as `userForSync` answers it (a delete keeps its `uver` while the tombstone lasts). */
function read(st: State, user: string): Answer {
  const u = st.s.users[user];
  if (!u) return { live: false, uver: null };
  return u.live ? { live: true, val: u.val, uver: u.uver } : { live: false, uver: u.uver };
}

function send(st: State, batch: number): void {
  // The boot check (`ensureEpoch`), before the instance's first send: no epoch, or the platform's generation moved.
  if (!st.s.meta || st.s.meta.gen !== st.gen) st.s.meta = { epoch: st.nextEpoch++, gen: st.gen };
  st.msgs.push({ inst: st.inst, epoch: st.s.meta.epoch, rows: clone(st.s.outbox.slice(0, batch)) });
  st.sends++;
}

type Violation = string;

/** T records a delivery (`inboxRecord`) and answers its mark. */
function record(st: State, m: Msg, seed: Seed, out: Violation[]): number {
  for (const r of m.rows) {
    if (!seed.noEpochInMark && st.hw !== null && st.hw.epoch !== m.epoch) {
      // A new epoch for S: the mark restarts; every user T holds from S is reconciled through S.
      st.hw = { epoch: m.epoch, mark: 0 };
      if (!seed.noReconcile) {
        const users = [...new Set([...st.inbox.map((x) => x.user), ...Object.entries(st.sync).filter(([, v]) => v.fromS).map(([k]) => k)])].sort();
        st.inbox = [];
        for (const u of users) {
          if (st.sync[u] && !seed.noUverReset) st.sync[u]!.uver = 0;
          st.inbox.push({ pseq: -st.nextMarker, user: u, uver: Infinity, del: false, val: 0, marker: st.nextMarker++, fromS: true });
        }
      }
    }
    st.hw ??= { epoch: seed.noEpochInMark ? null : m.epoch, mark: 0 };
    if (r.seq <= st.hw.mark) {
      if (!st.recorded.includes(r.id)) out.push(`I-drop: row ${r.id} (${r.user}, seq ${r.seq}, uver ${r.uver}) passed over at mark ${st.hw.mark} (epoch ${st.hw.epoch}), never recorded`);
      continue;
    }
    st.hw.mark = r.seq;
    st.recorded = [...st.recorded, r.id].sort((a, b) => a - b);
    st.inbox.push({ pseq: r.seq, user: r.user, uver: r.uver, del: r.del, val: r.val, marker: null, fromS: true });
  }
  return st.hw?.mark ?? 0;
}

/** A user's newest row above the applied `uver` (`inboxPick`), and whether rows at or below it are left to drop. */
function newest(st: State, user: string): { row: InboxRow | null; stale: boolean } {
  const applied = st.sync[user]?.uver ?? -1;
  let row: InboxRow | null = null;
  let stale = false;
  for (const x of st.inbox) {
    if (x.user !== user) continue;
    if (x.uver <= applied) stale = true;
    else if (!row || x.uver > row.uver || (x.uver === row.uver && x.pseq > row.pseq)) row = x;
  }
  return { row, stale };
}
/** `inboxPick`: the rows at or below the applied `uver` dropped, then the newest. */
function pick(st: State, user: string): InboxRow | null {
  const applied = st.sync[user]?.uver ?? -1;
  st.inbox = st.inbox.filter((x) => x.user !== user || x.uver > applied);
  return newest(st, user).row;
}

function apply(st: State, row: InboxRow): void {
  if (row.del) delete st.app[row.user];
  else st.app[row.user] = row.val;
  const prev = st.sync[row.user];
  st.sync[row.user] = { uver: row.uver, del: row.del, fromS: row.fromS || (prev?.fromS ?? false) };
  st.inbox = st.inbox.filter((x) => x.user !== row.user || x.uver > row.uver);
}

/** The home's answer replaces the marker it was read for (`inboxReconciled`), only if that marker is still there. */
function reconciled(st: State, rd: { user: string; marker: number; answer: Answer }, seed: Seed): void {
  const x = st.inbox.find((y) => (seed.noCas ? y.user === rd.user && y.marker !== null : y.marker === rd.marker) && y.uver === Infinity);
  if (!x) return;
  const own = 1 + Math.max(st.sync[rd.user]?.uver ?? 0, ...st.inbox.filter((y) => y.user === rd.user && y.uver !== Infinity).map((y) => y.uver));
  const a = rd.answer;
  x.uver = a.uver ?? own;
  x.del = !a.live;
  x.val = a.live ? a.val : 0;
}

export type Step = { name: string; run: (st: State, out: Violation[]) => void };

const USERS = (st: State) => [...new Set([...st.inbox.map((x) => x.user)])].sort();

export function enabled(st: State, o: ModelOptions, seed: Seed): Step[] {
  const steps: Step[] = [];
  if (st.script < o.script.length) steps.push({ name: `w ${o.script[st.script]}`, run: (x) => write(x, o.script[x.script++]!) });
  if (o.restore && !st.bookmark && !st.restored) steps.push({ name: "bookmark", run: (x) => void (x.bookmark = clone(x.s)) });
  if (o.restore && st.bookmark && !st.restored)
    steps.push({
      name: "restore",
      run: (x) => {
        x.s = clone(x.bookmark!);
        x.restored = true;
        x.inst++;
        x.gen++;
      },
    });
  if (o.rebuild && !st.rebuilt && !st.s.outbox.length)
    steps.push({
      name: "rebuild",
      run: (x) => {
        x.s.seq = 0;
        x.s.meta = null;
        x.rebuilt = true;
        x.inst++;
      },
    });
  if (st.s.outbox.length && st.sends < o.sends && st.msgs.filter((m) => m.inst === st.inst).length < 2)
    steps.push({
      name: "send",
      run: (x) => send(x, o.batch),
    });
  st.msgs.forEach((m, i) =>
    steps.push({
      name: `deliver ${m.inst}/${m.epoch}/[${m.rows.map((r) => r.seq).join(",")}]`,
      run: (x, out) => {
        const msg = x.msgs.splice(i, 1)[0]!;
        x.acks.push({ inst: msg.inst, ack: record(x, msg, seed, out) });
      },
    }),
  );
  st.acks.forEach((a, i) =>
    steps.push({
      name: `ack ${a.inst}@${a.ack}`,
      run: (x) => {
        x.acks.splice(i, 1);
        if (a.inst === x.inst) x.s.outbox = x.s.outbox.filter((r) => r.seq > a.ack);
      },
    }),
  );
  for (const user of USERS(st)) {
    const { row, stale } = newest(st, user);
    if (!row) {
      if (!stale) continue;
      // Only rows at or below the applied `uver`: the pick drops them (the inbox turn's first statement).
      steps.push({ name: `drop ${user}`, run: (x) => void pick(x, user) });
      continue;
    }
    if (row.uver === Infinity) {
      if (!st.reads.some((r) => r.marker === row.marker)) steps.push({ name: `read ${user}`, run: (x) => void x.reads.push({ user, marker: row.marker!, answer: read(x, user) }) });
    } else
      steps.push({
        name: `apply ${user}`,
        run: (x) => {
          const r = pick(x, user)!;
          apply(x, r);
        },
      });
  }
  st.reads.forEach((rd, i) =>
    steps.push({
      name: `reconciled ${rd.user}`,
      run: (x) => {
        x.reads.splice(i, 1);
        reconciled(x, rd, seed);
      },
    }),
  );
  return steps;
}

/** I-final: completed deterministically (a later write of W, then everything delivered, reconciled and applied). */
export function finish(st0: State, seed: Seed): Violation[] {
  const st = clone(st0);
  const out: Violation[] = [];
  write(st, "W+");
  const o: ModelOptions = { script: [], sends: Infinity, batch: 2 ** 30 };
  for (let round = 0; round < 60; round++) {
    const steps = enabled(st, o, seed).filter((s) => s.name !== "bookmark" && s.name !== "restore" && s.name !== "rebuild");
    if (!steps.length) break;
    // Deliveries first, oldest first; then acknowledgements; then the app; a send only when nothing else is left.
    const next = steps.find((s) => s.name.startsWith("deliver")) ?? steps.find((s) => s.name.startsWith("ack")) ?? steps.find((s) => s.name.startsWith("reconciled")) ?? steps.find((s) => s.name.startsWith("read")) ?? steps.find((s) => s.name.startsWith("apply") || s.name.startsWith("drop")) ?? steps[0]!;
    next.run(st, out);
    if (out.length) return out.map((v) => `${v} (while finishing)`);
  }
  if (st.s.outbox.length || st.msgs.length || st.inbox.length || st.reads.length) return [`I-final: no convergence within 60 rounds (outbox ${st.s.outbox.length}, in flight ${st.msgs.length}, inbox ${st.inbox.length})`];
  const want: Record<string, number> = {};
  for (const [u, v] of Object.entries(st.s.users)) if (v.live) want[u] = v.val;
  const got = Object.fromEntries(Object.entries(st.app).sort());
  const exp = Object.fromEntries(Object.entries(want).sort());
  if (JSON.stringify(got) !== JSON.stringify(exp)) return [`I-final: T holds ${JSON.stringify(got)}, S has ${JSON.stringify(exp)}`];
  return [];
}

const keyOf = (st: State) => JSON.stringify(st, (_k, v: unknown) => (v === Infinity ? "inf" : v));

export interface Result {
  states: number;
  failing: { path: string[]; violations: Violation[] } | null;
  /** How often each mechanism ran across the states explored (shown to run). */
  counts: { restores: number; rebuilds: number; switches: number; staleDeliveries: number; duplicates: number };
}

/** Breadth first over every reachable state; stops at the first violation (its path is the shortest). */
export function explore(o: ModelOptions, seed: Seed = {}, limit = 2_000_000): Result {
  const start = initial();
  const seen = new Set<string>([keyOf(start)]);
  let frontier: Array<{ st: State; path: string[] }> = [{ st: start, path: [] }];
  const counts = { restores: 0, rebuilds: 0, switches: 0, staleDeliveries: 0, duplicates: 0 };
  while (frontier.length) {
    const next: typeof frontier = [];
    for (const { st, path } of frontier) {
      const fin = finish(st, seed);
      if (fin.length) return { states: seen.size, failing: { path, violations: fin }, counts };
      for (const step of enabled(st, o, seed)) {
        const x = clone(st);
        const out: Violation[] = [];
        const hwBefore = x.hw?.epoch;
        const stale = step.name.startsWith("deliver") && Number(step.name.split(" ")[1]!.split("/")[0]) !== x.inst;
        const recordedBefore = x.recorded.length;
        step.run(x, out);
        if (out.length) return { states: seen.size, failing: { path: [...path, step.name], violations: out }, counts };
        const k = keyOf(x);
        if (seen.has(k)) continue;
        seen.add(k);
        if (seen.size > limit) throw new Error(`state space over ${limit}`);
        if (step.name === "restore") counts.restores++;
        if (step.name === "rebuild") counts.rebuilds++;
        if (step.name.startsWith("deliver")) {
          if (hwBefore !== undefined && x.hw?.epoch !== hwBefore) counts.switches++;
          if (stale) counts.staleDeliveries++;
          if (x.recorded.length === recordedBefore) counts.duplicates++;
        }
        next.push({ st: x, path: [...path, step.name] });
      }
    }
    frontier = next;
  }
  return { states: seen.size, failing: null, counts };
}
