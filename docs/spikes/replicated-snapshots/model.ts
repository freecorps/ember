// The protocol core of docs/design/replicated-snapshots.md (#220), model-checked: publish, pull, the push fast path,
// the snapshot switch and restores. Pure state machines over plain JSON states, explored breadth first; not the code.
//
//   node --experimental-transform-types --no-warnings docs/spikes/replicated-snapshots/model.ts [facet|bug]
//
// Every facet must be explored completely with no violation; every seeded bug must produce a counterexample of one of
// the invariants it names; every masked seed (one layer of a defence in depth removed) must find nothing. Exits non-zero
// otherwise. Slice 1 moves this file to packages/runtime/test/replicated-model/ with a CI row (note §13).
//
// Actors: the source S (`global:main`: its table, its log, its publisher's meta and at most one push row, for the one
// target), R2 (the head and the immutable objects), one colo's Cache API entry for the head, and one target T. Time is
// not modelled: the freshness bound (note §6) is argued and measured, not checked here. What is checked:
//   I1 (no divergence): whatever T applies leaves it holding exactly a state the source's lineage had at that seq, in
//       T's own set version (checked at every apply against the object's ghost `after`, or S's history for a push).
//   I2 (convergence): from every reachable state, a fault-free schedule (publisher turns, cache expiry, target checks,
//       announcements, deliveries, the end of a gradual deploy) brings T to S's rows at S's seq.
//   I3 (no regression): T's (gen, seq) never moves back, except by its own restore or deploy, or by an uncached read
//       of the head (R2 is authoritative).

// ------------------------------------------------------------------------------------------------ state

type Mode = "push" | "pull";
/** [seq, key, value]; value null = delete. Values are the write's seq, so two lineages never write the same value. */
type Entry = [number, string, number | null];
/** Sorted [key, stored value]; stored value = value * 10 + set version (another set version stores other bytes). */
type Rows = Array<[string, number]>;
/** A lineage: gen orders lineages, nonce makes two lineages with one gen differ (a random id in the code). */
type Tl = [number, number];
type DeltaRef = [number, number, string];
interface Head { tl: Tl; seq: number; set: number; base: number; snap: string; deltas: DeltaRef[]; mode: Mode; pe: number }
type Obj = { k: "s"; tl: Tl; seq: number; set: number; rows: Rows } | { k: "d"; tl: Tl; from: number; to: number; set: number; ents: Entry[]; after: Rows };
/** The source's durable state (what a restore rolls back). `glog` is the ghost full log; the physical log is `seq > logMin`. */
/** `fresh`: a lineage allocated and not yet published (its name has never left `global:main`). */
interface Src { tl: Tl; seq: number; glog: Entry[]; logMin: number; intent: number; mode: Mode; pe: number; row: { last: number | null } | null; needSnap: boolean; fresh: boolean }
interface Tgt { tl: Tl; seq: number; set: number; rows: Rows; ann: string }
interface Counters { w: number; ck: number; r: number; b: number; l: number; ds: number; dt: number; x: number; tck: number; tr: number; gc: number }
export interface St {
  s: Src;
  sBooted: boolean;
  sSet: number;
  ckpt: Src | null;
  head: Head | null;
  objs: Array<[string, Obj]>;
  cache: Head | null;
  /** With `cacheRace`: the head before the last publish, which a late cache fill from another isolate can put back. */
  oldHead: Head | null;
  t: Tgt;
  tSet: number;
  tPend: { h: Head; fresh: boolean } | null;
  tAnn: boolean;
  tCkpt: Tgt | null;
  nonce: number;
  n: Counters;
}

export type Inv = "I1" | "I2" | "I3";
export class Violation extends Error {
  constructor(readonly inv: Inv, msg: string) {
    super(msg);
  }
}

export interface Config {
  name: string;
  bugs: ReadonlySet<number>;
  writes: number;
  /** Source checkpoints and restores (`sig`: the restore's own signal, restoreFinish, may be lost). */
  restores: number;
  evictions: number;
  losses: number;
  srcDeploy: boolean;
  tgtDeploy: boolean;
  crossings: number;
  tgtRestores: number;
  startMode: Mode;
  /** Deltas in the head before the publisher compacts into a new snapshot. */
  k: number;
  logGc: boolean;
  deletes?: boolean;
  /** Concurrent cache fills: an older head can land in the cache after a newer one (and GC keeps one head of grace). */
  cacheRace?: boolean;
}

const NO_TL: Tl = [0, 0];
const sameTl = (a: Tl, b: Tl) => a[0] === b[0] && a[1] === b[1];
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

function rowsOf(raw: Map<string, number>, set: number): Rows {
  return [...raw.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v * 10 + set]);
}
function rawAt(glog: Entry[], upTo: number): Map<string, number> {
  const m = new Map<string, number>();
  for (const [seq, k, v] of glog) {
    if (seq > upTo) break;
    if (v === null) m.delete(k);
    else m.set(k, v);
  }
  return m;
}
const truth = (s: Src, upTo: number, set: number): Rows => rowsOf(rawAt(s.glog, upTo), set);
function applyEntries(rows: Rows, ents: Entry[], set: number): Rows {
  const m = new Map(rows.map(([k, v]) => [k, v] as [string, number]));
  for (const [, k, v] of ents) {
    if (v === null) m.delete(k);
    else m.set(k, v * 10 + set);
  }
  return [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
}
const eqRows = (a: Rows, b: Rows) => JSON.stringify(a) === JSON.stringify(b);
const getObj = (st: St, key: string) => st.objs.find(([k]) => k === key)?.[1];
function putObj(st: St, key: string, o: Obj) {
  st.objs = st.objs.filter(([k]) => k !== key);
  st.objs.push([key, o]);
  st.objs.sort(([a], [b]) => (a < b ? -1 : 1));
}
const referenced = (h: Head | null) => (h ? [h.snap, ...h.deltas.map((d) => d[2])] : []);

export function initial(cfg: Config): St {
  return {
    s: { tl: NO_TL, seq: 0, glog: [], logMin: 0, intent: 0, mode: cfg.startMode, pe: 0, row: null, needSnap: true, fresh: false },
    sBooted: false,
    sSet: 0,
    ckpt: null,
    head: null,
    objs: [],
    cache: null,
    oldHead: null,
    t: { tl: NO_TL, seq: 0, set: 0, rows: [], ann: "" },
    tSet: 0,
    tPend: null,
    tAnn: false,
    tCkpt: null,
    nonce: 1,
    n: { w: 0, ck: 0, r: 0, b: 0, l: 0, ds: 0, dt: 0, x: 0, tck: 0, tr: 0, gc: 0 },
  };
}

// ------------------------------------------------------------------------------------------------ the source

/** A new lineage: gen above both the head's and the local one, a fresh nonce; push rows dropped (targets re-announce). */
function newLineage(cfg: Config, st: St) {
  const s = st.s;
  s.tl = [Math.max(st.head?.tl[0] ?? 0, s.tl[0]) + 1, st.nonce++];
  s.needSnap = true;
  s.fresh = true;
  s.intent = 0;
  s.pe++;
  if (!cfg.bugs.has(17)) s.row = null;
}

/** The boot's lineage check (note §5.1): one uncached read of the head before anything leaves `global:main`. */
function boot(cfg: Config, st: St) {
  const s = st.s;
  const h = st.head;
  if (cfg.bugs.has(1)) {
    // Bug 1: the version is the seq alone; the lineage never changes once set.
    if (s.tl[0] === 0) newLineage(cfg, st);
  } else if (!h) {
    // Bug 5: a lost head is republished under the same lineage.
    if (cfg.bugs.has(5) && s.tl[0] !== 0) s.needSnap = true;
    else newLineage(cfg, st);
  } else if (!sameTl(h.tl, s.tl)) newLineage(cfg, st);
  // Bug 2: compares the head with the log's seq, not with the intent recorded before every publish.
  else if (h.seq > (cfg.bugs.has(2) ? s.seq : s.intent)) newLineage(cfg, st);
  st.sBooted = true;
}

function publish(cfg: Config, st: St): boolean {
  const s = st.s;
  let h = st.head;
  if (!h || !sameTl(h.tl, s.tl)) {
    // Absent while booted (an R2 loss): a new lineage, as at boot, unless this one never left (bug 5: never).
    if (!h && !s.fresh && !cfg.bugs.has(5)) newLineage(cfg, st);
    s.needSnap = true;
  }
  // The publisher's repair (§5.4): an object the head names is gone → a new snapshot. Bug 13 skips it.
  if (h && sameTl(h.tl, s.tl) && !cfg.bugs.has(13) && referenced(h).some((k) => !getObj(st, k))) s.needSnap = true;
  const setChange = !!h && h.set !== st.sSet;
  const grow = !!h && s.seq > h.seq;
  const snap = s.needSnap || (setChange && !cfg.bugs.has(12)) || (grow && h!.deltas.length >= cfg.k);
  if (snap) {
    s.intent = s.seq;
    const key = `s${s.tl.join("-")}.${s.seq}.${st.sSet}`;
    putObj(st, key, { k: "s", tl: s.tl, seq: s.seq, set: st.sSet, rows: truth(s, s.seq, st.sSet) });
    st.head = { tl: s.tl, seq: s.seq, set: st.sSet, base: s.seq, snap: key, deltas: [], mode: s.mode, pe: s.pe };
    s.needSnap = false;
    s.fresh = false;
    return true;
  }
  h = h!;
  if (grow) {
    s.intent = s.seq;
    if (s.logMin > h.seq) throw new Error("model: the log was collected above the head");
    const ents = s.glog.filter(([q]) => q > h!.seq && q <= s.seq);
    const key = `d${s.tl.join("-")}.${h.seq}.${s.seq}.${st.sSet}`;
    putObj(st, key, { k: "d", tl: s.tl, from: h.seq, to: s.seq, set: st.sSet, ents, after: truth(s, s.seq, st.sSet) });
    st.head = { ...h, seq: s.seq, set: st.sSet, deltas: [...h.deltas, [h.seq, s.seq, key]], mode: s.mode, pe: s.pe };
    return true;
  }
  if (h.mode !== s.mode || h.pe !== s.pe || setChange) {
    st.head = { ...h, mode: s.mode, pe: s.pe, set: st.sSet };
    return true;
  }
  return false;
}

/** One push delivery (deltas only: no push snapshot once R2 is bound, note D-r6), `ack`: the source records it. */
function drain(cfg: Config, st: St, ack: boolean): boolean {
  const s = st.s;
  const row = s.row;
  if ((!st.sBooted && !cfg.bugs.has(8)) || s.mode !== "push" || !row || row.last === null) return false;
  const h = st.head;
  // Never past what the head names (note I-r2). Bug 4 pushes up to the log's end.
  const limit = cfg.bugs.has(4) ? s.seq : h && sameTl(h.tl, s.tl) ? h.seq : row.last;
  if (limit <= row.last) return false;
  if (row.last < s.logMin && !cfg.bugs.has(16)) {
    row.last = null; // the rows it needs are collected: the pull floor catches it up
    return true;
  }
  const ents = s.glog.filter(([q]) => q > Math.max(row.last!, s.logMin) && q <= limit);
  const t = st.t;
  if (t.set !== st.sSet) return false; // the applier refuses rows of another set version (the call fails)
  // The applier (server replica.ts): a gap answers resync, rows at or below the mark are skipped. Bug 14 drops the gap.
  if (t.seq < row.last && !cfg.bugs.has(14)) {
    row.last = null;
    return true;
  }
  const fresh = ents.filter(([q]) => q > t.seq);
  if (fresh.length) {
    t.rows = applyEntries(t.rows, fresh, t.set);
    t.seq = fresh[fresh.length - 1]![0];
    if (!eqRows(t.rows, truth(s, t.seq, t.set))) throw new Violation("I1", `push to seq ${t.seq} left ${JSON.stringify(t.rows)}, the source had ${JSON.stringify(truth(s, t.seq, t.set))}`);
  }
  if (ack) row.last = limit;
  return true;
}

/** The log's GC (note §5.5): only after the boot's lineage check (a restored source must not trust the head's seq). */
function gcLog(st: St): boolean {
  const s = st.s;
  const h = st.head;
  if (!st.sBooted || !h || !sameTl(h.tl, s.tl)) return false;
  let to = h.seq;
  if (s.mode === "push" && s.row && s.row.last !== null) to = Math.min(to, s.row.last);
  if (to <= s.logMin) return false;
  s.logMin = to;
  return true;
}

// ------------------------------------------------------------------------------------------------ the target

function tCheck(cfg: Config, st: St, fresh: boolean) {
  let h: Head | null;
  if (fresh || !st.cache) {
    h = st.head;
    st.cache = h;
    fresh = true;
  } else h = st.cache;
  if (!h) return;
  st.tPend = { h, fresh };
  const t = st.t;
  // Announce for the push fast path once per (push epoch, lineage, set), after holding that lineage's copy.
  const key = `${h.pe}.${h.tl.join("-")}.${h.set}`;
  if (h.mode === "push" && sameTl(t.tl, h.tl) && t.set === h.set && t.ann !== key) st.tAnn = true;
}

function tAnnounce(cfg: Config, st: St): boolean {
  if (!st.tAnn || !st.sBooted) return false; // a source that has not checked its lineage refuses (note §5.1)
  const s = st.s;
  const t = st.t;
  st.tAnn = false;
  if (s.mode !== "push") return true;
  const ok = sameTl(t.tl, s.tl) && t.set === st.sSet;
  // Bug 9: the row starts at the source's head instead of the target's own mark.
  s.row = { last: ok ? (cfg.bugs.has(9) ? (st.head?.seq ?? 0) : t.seq) : null };
  t.ann = `${s.pe}.${s.tl.join("-")}.${st.sSet}`;
  return true;
}

/** I3: never back within a lineage; to a lower gen only on an uncached read (R2 is authoritative after a head loss). */
function regress(st: St, before: { tl: Tl; seq: number }, fresh: boolean) {
  const t = st.t;
  if ((sameTl(t.tl, before.tl) && t.seq < before.seq) || (!fresh && t.tl[0] < before.tl[0])) {
    throw new Violation("I3", `T went from ${before.tl}/${before.seq} back to ${t.tl}/${t.seq}${fresh ? "" : " on a cached head"}`);
  }
}

function applyDelta(st: St, o: Extract<Obj, { k: "d" }>) {
  const t = st.t;
  if (o.from > t.seq) throw new Error("model: a delta past the mark");
  t.rows = applyEntries(t.rows, o.ents.filter(([q]) => q > t.seq), t.set);
  t.seq = o.to;
  if (o.set !== t.set || !eqRows(t.rows, o.after)) throw new Violation("I1", `delta ${o.from}..${o.to} of ${o.tl}/set ${o.set} left ${JSON.stringify(t.rows)}, its lineage had ${JSON.stringify(o.after)}`);
}

/** The pull (note §6.2): deltas when the target holds this lineage and set at or after the head's base, else the snapshot. */
function tPull(cfg: Config, st: St) {
  const p = st.tPend!;
  st.tPend = null;
  const h = p.h;
  const t = st.t;
  const before = { tl: t.tl, seq: t.seq };
  if (h.set !== t.set) return; // the other side of a gradual deploy: wait
  const same = sameTl(h.tl, t.tl);
  // A cached head older than what T holds is stale, not a reason to act (bug 18 acts on it).
  if (!p.fresh && !cfg.bugs.has(18) && (h.tl[0] < t.tl[0] || (same && h.seq < t.seq))) return;
  let snapshot: boolean;
  if (cfg.bugs.has(6)) {
    // Bug 6: the seq alone decides (the issue's "rv ahead → resync" without a lineage); ahead: nothing to do.
    if (t.seq > h.seq) return;
    snapshot = t.seq < h.base;
  } else if (same && t.seq > h.seq) {
    // Ahead of a head of its own lineage, cached or not: a push moved T past a head it read earlier (heads never
    // move back within a lineage, I-r3). Stale: nothing to do. Bug 15 resyncs, as the issue's "rv ahead" rule.
    if (!cfg.bugs.has(15)) return;
    snapshot = true;
  } else snapshot = !same || t.seq < h.base;
  if (snapshot) {
    const o = getObj(st, h.snap);
    if (!o || o.k !== "s") return; // gone: retry later (the head moved, or a loss the publisher repairs)
    t.rows = o.rows;
    t.tl = o.tl;
    t.seq = o.seq;
    if (o.set !== t.set) throw new Violation("I1", `snapshot of set ${o.set} applied to a set-${t.set} target`);
  }
  for (const [, to, key] of h.deltas) {
    if (to <= t.seq) continue;
    const o = getObj(st, key);
    if (!o || o.k !== "d") break;
    applyDelta(st, o);
  }
  regress(st, before, p.fresh);
}

function tRebuild(st: St) {
  st.t = { tl: NO_TL, seq: 0, set: st.tSet, rows: [], ann: "" };
}

// ------------------------------------------------------------------------------------------------ successors

/** R2 GC, as eagerly as possible: an object the head no longer names is gone at the next step (with `cacheRace`, one head of grace). */
function collect(st: St) {
  const live = [...referenced(st.head), ...referenced(st.oldHead)];
  st.objs = st.objs.filter(([k]) => live.includes(k));
}

export function successors(cfg: Config, st: St): Array<[string, St]> {
  const out: Array<[string, St]> = [];
  const step = (label: string, f: (n: St) => boolean | void) => {
    const n = clone(st);
    if (f(n) === false) return;
    out.push([label, n]);
  };
  const s = st.s;
  if (st.n.w < cfg.writes) {
    // Two keys; a delete is one more op through the same paths, so the facets write upserts and `deletes` adds them.
    for (const [k, del] of cfg.deletes ? ([["a", false], ["a", true], ["b", false]] as const) : ([["a", false], ["b", false]] as const)) {
      step(`write ${k}${del ? " del" : ""}`, (n) => {
        n.n.w++;
        n.s.seq++;
        n.s.glog.push([n.s.seq, k, del ? null : n.s.seq]);
      });
    }
  }
  if (st.n.ck < cfg.restores && !st.ckpt) step("S checkpoint", (n) => void ((n.ckpt = clone(n.s)), n.n.ck++));
  if (st.ckpt && st.n.r < cfg.restores) {
    for (const sig of [false, true]) {
      step(`S restore${sig ? " +signal" : ""}`, (n) => {
        n.s = clone(n.ckpt!);
        n.ckpt = null;
        n.n.r++;
        n.sBooted = false;
        if (sig && n.s.row) n.s.row.last = null; // today's resyncAllTargets: the pull floor resyncs instead
      });
    }
  }
  if (st.sBooted && st.n.b < cfg.evictions) step("S evicted", (n) => void ((n.sBooted = false), n.n.b++));
  if (!st.sBooted) step("S boot check", (n) => boot(cfg, n));
  if (st.sBooted) {
    step("S publish", (n) => {
      const before = n.head;
      if (!publish(cfg, n)) return false;
      if (cfg.cacheRace) n.oldHead = before;
      collect(n);
    });
  }
  if (cfg.cacheRace && st.oldHead && st.cache !== null && JSON.stringify(st.cache) !== JSON.stringify(st.oldHead)) {
    step("cache: a late fill puts an older head", (n) => void (n.cache = n.oldHead));
  }
  step("S drain", (n) => drain(cfg, n, true));
  step("S drain, ack lost", (n) => drain(cfg, n, false));
  if (cfg.logGc) step("S log GC", (n) => gcLog(n));
  if (st.n.l < cfg.losses) {
    if (st.head) step("R2 loses the head", (n) => void ((n.head = null), n.n.l++));
    for (const k of referenced(st.head)) if (getObj(st, k)) step(`R2 loses ${k}`, (n) => void ((n.objs = n.objs.filter(([x]) => x !== k)), n.n.l++));
  }
  if (cfg.srcDeploy && st.n.ds === 0) {
    step("S deploys set 1", (n) => {
      n.sSet = 1;
      n.n.ds++;
      if (n.s.row) n.s.row = null; // today's syncBroadcastTargets, bounded by T: targets re-announce after their copy
    });
  }
  if (cfg.tgtDeploy && st.n.dt === 0) step("T deploys set 1", (n) => void ((n.tSet = 1), n.n.dt++, tRebuild(n)));
  if (st.n.x < cfg.crossings) {
    step(s.mode === "push" ? "S crosses up (pull)" : "S crosses down (push)", (n) => {
      n.n.x++;
      if (n.s.mode === "push") {
        n.s.mode = "pull";
        n.s.row = null;
      } else {
        n.s.mode = "push";
        n.s.pe++;
      }
    });
  }
  step("T check (cache)", (n) => tCheck(cfg, n, false));
  step("T check (uncached)", (n) => tCheck(cfg, n, true));
  if (st.tAnn) step("T announce", (n) => tAnnounce(cfg, n));
  if (st.tPend) step("T pull", (n) => tPull(cfg, n));
  if (st.n.tck < cfg.tgtRestores && !st.tCkpt) step("T checkpoint", (n) => void ((n.tCkpt = clone(n.t)), n.n.tck++));
  if (st.tCkpt && st.n.tr < cfg.tgtRestores) {
    step("T restore", (n) => {
      n.t = clone(n.tCkpt!);
      n.tCkpt = null;
      n.n.tr++;
      n.tPend = null;
      if (n.t.set !== n.tSet) tRebuild(n); // the post-restore migration rebuilds an incompatible copy empty
    });
  }
  // Drop no-op successors (a step that changed nothing).
  const self = canon(st);
  return out.filter(([, n]) => canon(n) !== self);
}

/** I2: a fault-free schedule from `st` must reach the source's rows at its seq. */
export function settle(cfg: Config, st0: St): void {
  const st = clone(st0);
  let prev = "";
  for (let i = 0; i < 40; i++) {
    if (st.sSet !== st.tSet) {
      const v = Math.max(st.sSet, st.tSet);
      if (st.tSet !== v) {
        st.tSet = v;
        tRebuild(st);
      }
      st.sSet = v;
      if (st.s.row) st.s.row = null;
    }
    if (!st.sBooted) boot(cfg, st);
    if (publish(cfg, st)) collect(st);
    while (drain(cfg, st, true));
    st.cache = null;
    tCheck(cfg, st, true);
    if (st.tAnn) tAnnounce(cfg, st);
    if (st.tPend) tPull(cfg, st);
    const c = canon(st);
    if (c === prev) break;
    prev = c;
  }
  const want = truth(st.s, st.s.seq, st.sSet);
  if (!eqRows(st.t.rows, want) || st.t.seq !== st.s.seq) {
    throw new Violation("I2", `settled at T ${st.t.tl}/${st.t.seq} ${JSON.stringify(st.t.rows)}, S ${st.s.tl}/${st.s.seq} ${JSON.stringify(want)}`);
  }
}

export function canon(st: St): string {
  return JSON.stringify(st);
}

// ------------------------------------------------------------------------------------------------ search

export interface Result {
  states: number;
  ms: number;
  complete: boolean;
  violation: { inv: Inv; msg: string; trace: string[] } | null;
}

/** cyrb53's two lanes: a 64-bit key per canonical state (hash compaction, as packages/auth/test/refresh-model). */
function hash64(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(36)}.${(h1 >>> 0).toString(36)}`;
}

export function explore(cfg: Config, maxMs: number): Result {
  const t0 = Date.now();
  const parent = new Map<string, [string, string]>();
  const s0 = initial(cfg);
  const h0 = hash64(canon(s0));
  parent.set(h0, ["", "init"]);
  let frontier: Array<[string, St]> = [[h0, s0]];
  const trace = (h: string, last: string) => {
    const out = [last];
    for (let x = parent.get(h); x && x[0] !== ""; x = parent.get(x[0])) out.push(x[1]);
    return out.reverse();
  };
  while (frontier.length) {
    const next: Array<[string, St]> = [];
    for (const [h, st] of frontier) {
      if (Date.now() - t0 > maxMs) return { states: parent.size, ms: Date.now() - t0, complete: false, violation: null };
      let succ: Array<[string, St]>;
      try {
        settle(cfg, st);
        succ = [];
        for (const [label, n] of successors(cfg, st)) succ.push([label, n]);
      } catch (e) {
        if (!(e instanceof Violation)) throw new Error(`${(e as Error).message}\n    ${trace(h, "?").join("\n    ")}`);
        return { states: parent.size, ms: Date.now() - t0, complete: false, violation: { inv: e.inv, msg: e.message, trace: trace(h, e.inv === "I2" ? "(settle)" : "?") } };
      }
      for (const [label, n] of succ) {
        const hn = hash64(canon(n));
        if (parent.has(hn)) continue;
        parent.set(hn, [h, label]);
        next.push([hn, n]);
      }
    }
    frontier = next;
    if ((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.MODEL_DEPTHS) console.log(`  depth: ${next.length} new, ${parent.size} total`);
  }
  return { states: parent.size, ms: Date.now() - t0, complete: true, violation: null };
}

// ------------------------------------------------------------------------------------------------ facets and seeds

const base: Omit<Config, "name" | "bugs"> = { writes: 3, restores: 0, evictions: 0, losses: 0, srcDeploy: false, tgtDeploy: false, crossings: 0, tgtRestores: 0, startMode: "pull", k: 2, logGc: false };
export const FACETS: Record<string, Omit<Config, "name" | "bugs">> = {
  /** Publish and pull, compaction, a restore of `global:main` (its signal kept or lost), late cache fills. */
  restore: { ...base, writes: 2, restores: 1, cacheRace: true },
  /** Three writes and an eviction (compaction past K, cached heads), no restore. */
  steady: { ...base, writes: 3, evictions: 1, deletes: true },
  /** R2 loses the head or an object, combined with a restore. */
  loss: { ...base, writes: 2, restores: 1, losses: 1 },
  /** The push fast path: deltas, lost acks and a restore (log GC is the crossing facet's). */
  push: { ...base, writes: 3, startMode: "push", restores: 1 },
  /** Both crossings (push → pull → push), with deltas, lost acks and log GC. */
  crossing: { ...base, writes: 2, startMode: "push", crossings: 2, logGc: true },
  /** Deploys that change the replicated set, on either side first (a gradual deploy), and a target restore. */
  deploy: { ...base, writes: 2, srcDeploy: true, tgtDeploy: true, tgtRestores: 1, startMode: "push" },
};

export const BUGS: Array<{ n: number; facet: string; breaks: Inv[]; what: string; faults?: number[] }> = [
  { n: 1, facet: "restore", breaks: ["I1", "I2"], what: "the version is the seq alone: a restored global:main never starts a new lineage" },
  { n: 2, facet: "restore", breaks: ["I1", "I2"], what: "the boot check compares the head with the log's seq instead of the intent (restored, then written past the head)" },
  { n: 4, facet: "push", breaks: ["I1", "I2"], what: "push delivers past the head, so a restore cannot see what left" },
  { n: 5, facet: "loss", breaks: ["I1", "I2"], what: "a lost head is republished under the same lineage (with a restore: two histories under one name)" },
  { n: 6, facet: "restore", breaks: ["I1", "I2", "I3"], what: "the target compares seqs only, as the issue's 'rv ahead → resync' rule alone" },
  { n: 8, facet: "push", breaks: ["I1", "I2"], what: "the push drain runs before the boot's lineage check (a restored log differs below the head's seq)" },
  { n: 15, facet: "push", breaks: ["I3", "I1", "I2"], what: "a target ahead of a head of its own lineage resyncs (the issue's 'rv ahead' rule): a push moved it past a head read earlier" },
  { n: 12, facet: "deploy", breaks: ["I1", "I2"], what: "a changed replicated set reuses the old snapshot and keeps appending deltas" },
  { n: 13, facet: "loss", breaks: ["I2"], what: "the publisher never repairs a head whose object R2 lost" },
  { n: 16, facet: "crossing", breaks: ["I1", "I2"], what: "push sends across a collected log gap with the stale prev" },
  { n: 17, facet: "push", breaks: ["I1", "I2"], what: "a new lineage keeps the push rows of the old one" },
  { n: 18, facet: "restore", breaks: ["I3"], what: "the target acts on a cached head older than its own copy" },
  { n: 109, facet: "push", breaks: ["I1", "I2"], what: "bug 9 (the announced row starts at the head) with bug 14 (the applier drops its gap check)", faults: [9, 14] },
];
/** One layer of a defence in depth removed: must still hold. */
export const MASKED: Array<{ faults: number[]; facet: string; what: string }> = [
  { faults: [9], facet: "push", what: "the announced row starts at the head: the applier's prev check turns it into a pull" },
  { faults: [14], facet: "push", what: "the applier's gap check alone removed: push rows always start at the target's own mark" },
];

export const configOf = (facet: string, bugs: number[] = []): Config => ({ name: facet, bugs: new Set(bugs), ...FACETS[facet]! });

// ------------------------------------------------------------------------------------------------ runner

const isMain = (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1]?.endsWith("model.ts");
if (isMain) {
  const proc = (globalThis as unknown as { process: { argv: string[]; exitCode?: number } }).process;
  const only = proc.argv[2];
  const facetMs = Number(proc.argv[3] ?? "600000");
  let failed = 0;
  const line = (ok: boolean, text: string) => {
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${text}`);
  };
  for (const f of Object.keys(FACETS)) {
    if (only && only !== f) continue;
    const r = explore(configOf(f), facetMs);
    line(r.complete && !r.violation, `facet ${f}: ${r.states} states, ${r.ms} ms${r.complete ? "" : ", incomplete"}${r.violation ? `\n  ${r.violation.inv} ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}` : ""}`);
  }
  for (const b of BUGS) {
    if (only && only !== `bug${b.n}`) continue;
    const r = explore(configOf(b.facet, b.faults ?? [b.n]), 120_000);
    const ok = !!r.violation && b.breaks.includes(r.violation.inv);
    line(ok, `bug ${b.n} [${b.facet}] ${b.what}: ${r.violation ? `${r.violation.inv} after ${r.violation.trace.length} steps, ${r.states} states, ${r.ms} ms` : `not found (${r.states} states, ${r.complete ? "complete" : "timed out"})`}`);
    if (r.violation && (only || !ok)) console.log(`  ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}`);
  }
  for (const m of MASKED) {
    if (only && only !== `masked${m.faults.join("+")}`) continue;
    const r = explore(configOf(m.facet, m.faults), 600_000);
    line(r.complete && !r.violation, `masked ${m.faults.join(" + ")} [${m.facet}] ${m.what}: ${r.states} states, ${r.ms} ms${r.violation ? ` — ${r.violation.inv} ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}` : ""}`);
  }
  if (failed) proc.exitCode = 1;
}
