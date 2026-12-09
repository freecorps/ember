// The protocol core of docs/design/replicated-snapshots.md (#220), model-checked: publish, pull, the push fast path,
// the snapshot switch and restores. Pure state machines over plain JSON states, explored breadth first; not the code.
//
//   node --experimental-transform-types --no-warnings packages/runtime/test/replicated-model/model.ts [facet|bugN|maskedN] [facetMs]
//
// Every facet must be explored completely with no violation; every seeded bug must produce a counterexample of one of
// the invariants it names; every masked seed (one layer of a defence in depth removed) must find nothing. Exits non-zero
// otherwise. CI runs it in jobs under 2 minutes each (job.ts, `bun run --cwd packages/runtime test:model:replicated
// <job>`); this file's own runner is for one case at a time.
//
// Since slice 1 (#220), which moved it here from docs/spikes/replicated-snapshots/: a snapshot's version is the
// group's last row only when the publisher knows it (its entry in a head of its own lineage and set, and no log gap);
// otherwise it is the publish cut, which is what replicated-publish.ts does (the code has no ghost log to find the last
// row of a group whose log was collected). See the note's appendix "Slice 1 as built".
//
// Actors: the source S (`global:main`: its table, its log, its publisher's meta and at most one push row, for the one
// target), R2 (the head and the immutable objects; with `zombie`, a head PUT that is still on the network when S is
// restored), one colo's Cache API entry for the head, and one target T. Keys `a` and `b` belong to T's set group; key
// `c` (with `groups`) to another group T does not receive. Time is not modelled: the freshness bound (note §6.7) is
// argued and measured, not checked here. What is checked:
//   I1 (no divergence): whatever T applies leaves it holding exactly a state the source's lineage had at that seq, in
//       T's own set version (checked at every apply against the object's ghost `after`, or S's history for a push).
//   I2 (convergence): from every reachable state, a fault-free schedule (publisher turns, cache expiry, target checks,
//       announcements, deliveries, in-flight PUTs landing, the end of a gradual deploy) brings T to S's rows at its
//       group's version.
//   I3 (no regression): T's (gen, seq) never moves back, except by its own restore or deploy, or by an uncached read
//       of the head (R2 is authoritative).
//   I4 (push liveness, push mode): from the settled state, one more write reaches T by push alone (no pull), so a
//       target push stopped serving re-announces (note §7.1).

// ------------------------------------------------------------------------------------------------ state

type Mode = "push" | "pull";
/** [seq, key, value]; value null = delete. Values are the write's seq, so two lineages never write the same value. */
type Entry = [number, string, number | null];
/** Sorted [key, stored value]; stored value = value * 10 + set version (another set version stores other bytes). */
type Rows = Array<[string, number]>;
/** A lineage: gen orders lineages, nonce makes two lineages with one gen differ (a random id in the code). */
type Tl = [number, number];
type DeltaRef = [number, number, string];
/** T's group in the head: `seq` is the group's version (the last seq of a row of the group, note §4.1). */
interface Group { seq: number; base: number; snap: string; deltas: DeltaRef[] }
/** `e`: the head's unique stamp (boot id + counter; R2's etag is the body's MD5, so a CAS needs unique bytes). */
interface Head { tl: Tl; seq: number; set: number; mode: Mode; g: Group; e?: number }
/** A fuzzy snapshot: chunks read across (c0, c1] plus its closing delta; `atC0`/`after`: ghosts for the checks. */
type Snap = { k: "s"; tl: Tl; seq: number; set: number; rows: Rows; fuzzy?: { c0seq: number; closing: Entry[]; atC0: Rows; after: Rows } };
type Delta = { k: "d"; tl: Tl; from: number; to: number; set: number; ents: Entry[]; after: Rows };
type Obj = Snap | Delta;
/** The source's durable state (what a restore rolls back). `glog` is the ghost full log; the physical log is `seq > logMin`. */
/** `fresh`: a lineage allocated and not yet published. `fz`: a fuzzy snapshot's walk in progress since `c0`. */
interface Src { tl: Tl; seq: number; glog: Entry[]; logMin: number; intent: number; mode: Mode; row: { last: number | null } | null; needSnap: boolean; fresh: boolean; fz: { c0: number } | null }
interface Tgt { tl: Tl; seq: number; set: number; rows: Rows; ann: string }
interface Counters { w: number; ck: number; r: number; b: number; l: number; ds: number; dt: number; x: number; tck: number; tr: number; oc: number }
/** A pull in progress: the head it read, then the objects it fetched (`plan`), applied in a later step (note §6.4). */
interface Pend { h: Head; fresh: boolean; plan: { snap: Snap | null; deltas: Delta[] } | null }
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
  /** With `zombie`: a head PUT sent and not yet applied by R2 (it survives a restore of S), `base` its CAS etag, `r` S's restore count when sent. */
  inflight: { h: Head; base: Head | null; r: number } | null;
  /** With `zombie`: the head S last read or wrote (its CAS etag); volatile. */
  sView: Head | null;
  puts: number;
  t: Tgt;
  tSet: number;
  tPend: Pend | null;
  tAnn: boolean;
  tCkpt: Tgt | null;
  nonce: number;
  n: Counters;
}

export type Inv = "I1" | "I2" | "I3" | "I4";
export class Violation extends Error {
  constructor(readonly inv: Inv, msg: string) {
    super(msg);
  }
}

export interface Config {
  name: string;
  bugs: ReadonlySet<number>;
  writes: number;
  /** Source checkpoints and restores (the restore's own signal, restoreFinish, may be lost). */
  restores: number;
  evictions: number;
  losses: number;
  srcDeploy: boolean;
  tgtDeploy: boolean;
  /** Crossings up (push → pull). There is no crossing down (note D-r12). */
  crossings: number;
  tgtRestores: number;
  startMode: Mode;
  /** Deltas in T's group before the publisher compacts into a new snapshot. */
  k: number;
  logGc: boolean;
  deletes?: boolean;
  /** Writes to key `a` only (a smaller space for facets that need more writes). */
  oneKey?: boolean;
  /** The n-th write goes to `a` or `b` alternately (two keys, no choice: a smaller space for deep traces). */
  altKeys?: boolean;
  /** A second group (key `c`) that T does not receive. */
  groups?: boolean;
  /** Concurrent cache fills: an older head can land in the cache after a newer one (and GC keeps one head of grace). */
  cacheRace?: boolean;
  /** Head PUTs are not atomic with the publish turn: one can be in flight across a restore of S (note §5.1). */
  zombie?: boolean;
  /** Snapshots are fuzzy: the walk spans turns while writes continue, closed by the delta of the walk's window. */
  fuzzy?: boolean;
  /** A rollback to pre-#220 code for one alarm: its GC, which sees no push row, empties the log (note §11.2). */
  oldCode?: number;
}

const NO_TL: Tl = [0, 0];
const sameTl = (a: Tl, b: Tl) => a[0] === b[0] && a[1] === b[1];

function cloneSrc(s: Src): Src {
  return {
    tl: [s.tl[0], s.tl[1]],
    seq: s.seq,
    glog: s.glog.map((e): Entry => [e[0], e[1], e[2]]),
    logMin: s.logMin,
    intent: s.intent,
    mode: s.mode,
    row: s.row ? { last: s.row.last } : null,
    needSnap: s.needSnap,
    fresh: s.fresh,
    fz: s.fz ? { c0: s.fz.c0 } : null,
  };
}
function cloneTgt(t: Tgt): Tgt {
  return {
    tl: [t.tl[0], t.tl[1]],
    seq: t.seq,
    set: t.set,
    rows: t.rows.map((r): [string, number] => [r[0], r[1]]),
    ann: t.ann,
  };
}
function cloneSt(st: St): St {
  const p = st.tPend;
  const n = st.n;
  return {
    s: cloneSrc(st.s),
    sBooted: st.sBooted,
    sSet: st.sSet,
    ckpt: st.ckpt,
    head: st.head,
    objs: st.objs,
    cache: st.cache,
    oldHead: st.oldHead,
    inflight: st.inflight,
    sView: st.sView,
    puts: st.puts,
    t: cloneTgt(st.t),
    tSet: st.tSet,
    tPend: p ? { h: p.h, fresh: p.fresh, plan: p.plan } : null,
    tAnn: st.tAnn,
    tCkpt: st.tCkpt,
    nonce: st.nonce,
    n: { w: n.w, ck: n.ck, r: n.r, b: n.b, l: n.l, ds: n.ds, dt: n.dt, x: n.x, tck: n.tck, tr: n.tr, oc: n.oc },
  };
}
function sameHead(a: Head | null, b: Head | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.seq !== b.seq || a.set !== b.set || a.mode !== b.mode || a.e !== b.e || !sameTl(a.tl, b.tl)) return false;
  const ag = a.g;
  const bg = b.g;
  if (ag === bg) return true;
  if (ag.seq !== bg.seq || ag.base !== bg.base || ag.snap !== bg.snap || ag.deltas.length !== bg.deltas.length) return false;
  for (let i = 0; i < ag.deltas.length; i++) {
    const ad = ag.deltas[i]!;
    const bd = bg.deltas[i]!;
    if (ad[0] !== bd[0] || ad[1] !== bd[1] || ad[2] !== bd[2]) return false;
  }
  return true;
}
/** T's group holds `a` and `b`; `c` is another group's. */
const inG = (k: string) => k !== "c";

function rowsOf(raw: Map<string, number>, set: number): Rows {
  return [...raw.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v * 10 + set]);
}
function rawAt(glog: Entry[], upTo: number): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < glog.length; i++) {
    const [seq, k, v] = glog[i]!;
    if (seq > upTo) break;
    if (!inG(k)) continue;
    if (v === null) m.delete(k);
    else m.set(k, v);
  }
  return m;
}
function truth(s: Src, upTo: number, set: number): Rows {
  let a = -1;
  let b = -1;
  const glog = s.glog;
  for (let i = 0; i < glog.length; i++) {
    const e = glog[i]!;
    if (e[0] > upTo) break;
    const k = e[1];
    if (k === "a") a = e[2] === null ? -1 : e[2];
    else if (k === "b") b = e[2] === null ? -1 : e[2];
  }
  if (a === -1 && b === -1) return [];
  if (b === -1) return [["a", a * 10 + set]];
  if (a === -1) return [["b", b * 10 + set]];
  return [["a", a * 10 + set], ["b", b * 10 + set]];
}
/** The group's version at `upTo`: the seq of its last row at or below it (note §4.1), 0 when it has none. */
function gLast(glog: Entry[], upTo: number): number {
  let v = 0;
  for (let i = 0; i < glog.length; i++) {
    const e = glog[i]!;
    if (e[0] > upTo) break;
    if (e[1] !== "c") v = e[0];
  }
  return v;
}
function applyEntries(rows: Rows, ents: Entry[], set: number): Rows {
  let a = -1;
  let b = -1;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r[0] === "a") a = r[1];
    else if (r[0] === "b") b = r[1];
  }
  for (let i = 0; i < ents.length; i++) {
    const e = ents[i]!;
    const k = e[1];
    const v = e[2];
    if (k === "a") a = v === null ? -1 : v * 10 + set;
    else if (k === "b") b = v === null ? -1 : v * 10 + set;
  }
  if (a === -1 && b === -1) return [];
  if (b === -1) return [["a", a]];
  if (a === -1) return [["b", b]];
  return [["a", a], ["b", b]];
}
function eqRows(a: Rows, b: Rows): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false;
  }
  return true;
}
function getObj(st: St, key: string): Obj | undefined {
  const objs = st.objs;
  for (let i = 0; i < objs.length; i++) if (objs[i]![0] === key) return objs[i]![1];
  return undefined;
}
function putObj(st: St, key: string, o: Obj) {
  const next = st.objs.filter(([k]) => k !== key);
  next.push([key, o]);
  next.sort(([a], [b]) => (a < b ? -1 : 1));
  st.objs = next;
}
const referenced = (h: Head | null) => (h ? [h.g.snap, ...h.g.deltas.map((d) => d[2])] : []);

export function initial(cfg: Config): St {
  return {
    s: { tl: NO_TL, seq: 0, glog: [], logMin: 0, intent: 0, mode: cfg.startMode, row: null, needSnap: true, fresh: false, fz: null },
    sBooted: false,
    sSet: 0,
    ckpt: null,
    head: null,
    objs: [],
    cache: null,
    oldHead: null,
    inflight: null,
    sView: null,
    puts: 0,
    t: { tl: NO_TL, seq: 0, set: 0, rows: [], ann: "" },
    tSet: 0,
    tPend: null,
    tAnn: false,
    tCkpt: null,
    nonce: 1,
    n: { w: 0, ck: 0, r: 0, b: 0, l: 0, ds: 0, dt: 0, x: 0, tck: 0, tr: 0, oc: 0 },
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
  s.fz = null;
  if (!cfg.bugs.has(17)) s.row = null;
}

/** The boot's lineage check (note §5.1): one uncached read of the head, then (with `zombie`) the fence that rewrites it. */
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
  if (cfg.zombie) {
    // The fence (B2): rewrite the head just read under CAS with a fresh stamp, so an older writer's in-flight CAS fails.
    // Bug 20: the boot check only reads.
    if (!cfg.bugs.has(20) && st.head) st.head = { ...st.head, e: ++st.puts };
    st.sView = st.head;
  }
  st.sBooted = true;
}

/** One publish turn's effects on S and on R2's objects; returns the new head (not yet written) or null. */
function publish(cfg: Config, st: St): Head | null {
  const s = st.s;
  const h = st.head;
  const own = !!h && sameTl(h.tl, s.tl);
  if (!own) {
    // Absent while booted (an R2 loss): a new lineage, as at boot, unless this one never left (bug 5: never).
    if (!h && !s.fresh && !cfg.bugs.has(5)) newLineage(cfg, st);
    s.needSnap = true;
  }
  // The publisher's repair (§5.3): an object the head names is gone → a new snapshot. Bug 13 skips it.
  if (own && !cfg.bugs.has(13) && referenced(h).some((k) => !getObj(st, k))) s.needSnap = true;
  // The log gap check (§4.3, B1): the log must still hold every seq above the head's. Bug 19 trusts it.
  const gap = own && s.logMin > h!.seq;
  if (gap && !cfg.bugs.has(19)) s.needSnap = true;
  const setChange = !!h && h.set !== st.sSet;
  // Bug 25: the group's version is the publish cut, not its last row's seq (today's applier moves the mark only with rows).
  const v = cfg.bugs.has(25) ? s.seq : gLast(s.glog, s.seq);
  const grow = own && (cfg.bugs.has(25) ? s.seq > h!.seq && gLast(s.glog, s.seq) > gLast(s.glog, h!.seq) : v > h!.g.seq);
  const snap = s.needSnap || (setChange && !cfg.bugs.has(12)) || (grow && h!.g.deltas.length >= cfg.k);
  if (snap && !cfg.fuzzy) {
    s.intent = s.seq;
    // The code knows the group's last row only from its own head entry plus the log above it (slice 1, as built).
    const sv = own && !gap && !setChange ? v : s.seq;
    const key = `s${s.tl.join("-")}.${s.seq}.${st.sSet}`;
    putObj(st, key, { k: "s", tl: s.tl, seq: sv, set: st.sSet, rows: truth(s, s.seq, st.sSet) });
    s.needSnap = false;
    s.fresh = false;
    return { tl: s.tl, seq: s.seq, set: st.sSet, mode: s.mode, g: { seq: sv, base: sv, snap: key, deltas: [] } };
  }
  // A fuzzy snapshot starts its walk at c0; its group's deltas keep publishing on the old entry meanwhile (M2).
  if (snap && !s.fz) s.fz = { c0: s.seq };
  if (!own || (gap && !cfg.bugs.has(19))) return null;
  if (grow) {
    s.intent = s.seq;
    const from = h!.g.seq;
    const ents = s.glog.filter(([q, k]) => q > Math.max(h!.seq, s.logMin) && q <= s.seq && inG(k));
    const key = `d${s.tl.join("-")}.${from}.${v}.${st.sSet}`;
    putObj(st, key, { k: "d", tl: s.tl, from, to: v, set: st.sSet, ents, after: truth(s, s.seq, st.sSet) });
    return { ...h!, seq: s.seq, set: st.sSet, mode: s.mode, g: { ...h!.g, seq: v, deltas: [...h!.g.deltas, [from, v, key]] } };
  }
  if (s.seq > h!.seq || h!.mode !== s.mode || setChange) {
    if (s.seq > h!.seq) s.intent = s.seq;
    return { ...h!, seq: s.seq, mode: s.mode, set: st.sSet };
  }
  return null;
}

/** The fuzzy snapshot closes at c1 (§4.4): rows read anywhere in (c0, c1] (here: `a` at c1, `b` at c0) + the closing delta. */
function fuzzyClose(cfg: Config, st: St): Head {
  const s = st.s;
  const c0 = s.fz!.c0;
  const c1 = s.seq;
  const at0 = rawAt(s.glog, c0);
  const at1 = rawAt(s.glog, c1);
  const mixed = new Map<string, number>();
  for (const k of ["a", "b"]) {
    const v = k === "a" ? at1.get(k) : at0.get(k);
    if (v !== undefined) mixed.set(k, v);
  }
  s.intent = c1;
  const v = gLast(s.glog, c1);
  const key = `s${s.tl.join("-")}.${c1}.${st.sSet}`;
  const closing = s.glog.filter(([q, k]) => q > c0 && q <= c1 && inG(k));
  const fuzzy = { c0seq: gLast(s.glog, c0), closing, atC0: truth(s, c0, st.sSet), after: truth(s, c1, st.sSet) };
  putObj(st, key, { k: "s", tl: s.tl, seq: v, set: st.sSet, rows: rowsOf(mixed, st.sSet), fuzzy });
  s.fz = null;
  s.needSnap = false;
  s.fresh = false;
  return { tl: s.tl, seq: c1, set: st.sSet, mode: s.mode, g: { seq: v, base: v, snap: key, deltas: [] } };
}

/** Writes a head: at once (no `zombie`), or as a CAS that lands now, fails, or stays in flight. */
function putHead(cfg: Config, st: St, h: Head, mode: "now" | "inflight"): boolean {
  if (!cfg.zombie) {
    st.head = h;
    return true;
  }
  const stamped = cfg.bugs.has(21) ? h : { ...h, e: ++st.puts };
  if (!sameHead(st.head, st.sView)) {
    if (mode === "inflight") return false;
    st.sBooted = false; // CAS failed: another writer; re-run the boot check (and its fence)
    return true;
  }
  if (mode === "now") {
    st.head = stamped;
    st.sView = stamped;
  } else st.inflight = { h: stamped, base: st.head, r: st.n.r };
  return true;
}

function landInflight(st: St) {
  const f = st.inflight!;
  st.inflight = null;
  const mine = f.r === st.n.r;
  if (sameHead(st.head, f.base)) {
    st.head = f.h;
    if (mine) st.sView = f.h;
  } else if (mine) st.sBooted = false;
}

/** One push delivery (deltas only, note D-r6), `ack`: the source records it. */
function drain(cfg: Config, st: St, ack: boolean): boolean {
  const s = st.s;
  const row = s.row;
  if ((!st.sBooted && !cfg.bugs.has(8)) || s.mode !== "push" || !row || row.last === null) return false;
  const h = st.head;
  // Never past what the head names (note I-r2). Bug 4 pushes up to the log's end.
  const limit = cfg.bugs.has(4) ? s.seq : h && sameTl(h.tl, s.tl) ? h.seq : row.last;
  const ents = s.glog.filter(([q, k]) => q > row.last! && q <= limit && inG(k));
  if (!ents.length) return false;
  if (ents[0]![0] <= s.logMin && !cfg.bugs.has(16)) {
    row.last = null; // the rows it needs are collected: the pull floor catches it up
    return true;
  }
  const sent = ents.filter(([q]) => q > s.logMin);
  if (!sent.length) return false;
  const t = st.t;
  if (t.set !== st.sSet) return false; // the applier refuses rows of another set version (the call fails)
  // The push carries the lineage (m1): a target holding another one answers resync. Bug 27 drops it.
  // The applier (server replica.ts): a gap answers resync, rows at or below the mark are skipped. Bug 14 drops the gap.
  if ((!sameTl(t.tl, s.tl) && !cfg.bugs.has(27)) || (t.seq < row.last && !cfg.bugs.has(14))) {
    row.last = null;
    return true;
  }
  const fresh = sent.filter(([q]) => q > t.seq);
  if (fresh.length) {
    t.rows = applyEntries(t.rows, fresh, t.set);
    t.seq = fresh[fresh.length - 1]![0];
    if (!eqRows(t.rows, truth(s, t.seq, t.set))) throw new Violation("I1", `push to seq ${t.seq} left ${JSON.stringify(t.rows)}, the source had ${JSON.stringify(truth(s, t.seq, t.set))}`);
  }
  if (ack) row.last = sent[sent.length - 1]![0];
  return true;
}

/** The log's GC (note §4.3): only after the boot's lineage check, and never inside an open fuzzy walk. */
function gcLog(st: St): boolean {
  const s = st.s;
  const h = st.head;
  if (!st.sBooted || !h || !sameTl(h.tl, s.tl)) return false;
  let to = h.seq;
  if (s.mode === "push" && s.row && s.row.last !== null) to = Math.min(to, s.row.last);
  if (s.fz) to = Math.min(to, s.fz.c0);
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
  st.tPend = { h, fresh, plan: null };
  const t = st.t;
  // Push mode: announce once per (lineage, set) after holding that lineage's copy, and again whenever a check finds
  // a lag push should have closed (M4; the code waits a grace after the delta's `at`). Bug 23: only once per key.
  const key = `${h.tl.join("-")}.${h.set}`;
  const lag = !cfg.bugs.has(23) && t.seq < h.g.seq;
  if (h.mode === "push" && sameTl(t.tl, h.tl) && t.set === h.set && (t.ann !== key || lag)) st.tAnn = true;
}

function tAnnounce(cfg: Config, st: St): boolean {
  if (!st.tAnn || !st.sBooted) return false; // a source that has not checked its lineage refuses (note §5.1)
  const s = st.s;
  const t = st.t;
  st.tAnn = false;
  if (s.mode !== "push") return true;
  // Bug 22: the source trusts the announced mark without comparing its lineage.
  const ok = (cfg.bugs.has(22) || sameTl(t.tl, s.tl)) && t.set === st.sSet;
  // Bug 9: the row starts at the source's head instead of the target's own mark.
  s.row = { last: ok ? (cfg.bugs.has(9) ? (st.head?.g.seq ?? 0) : t.seq) : null };
  t.ann = `${s.tl.join("-")}.${st.sSet}`;
  return true;
}

/** I3: never back within a lineage; to a lower gen only on an uncached read (R2 is authoritative after a head loss). */
function regress(st: St, before: { tl: Tl; seq: number }, fresh: boolean) {
  const t = st.t;
  if ((sameTl(t.tl, before.tl) && t.seq < before.seq) || (!fresh && t.tl[0] < before.tl[0])) {
    throw new Violation("I3", `T went from ${before.tl}/${before.seq} back to ${t.tl}/${t.seq}${fresh ? "" : " on a cached head"}`);
  }
}

function applyDelta(st: St, o: Delta) {
  const t = st.t;
  const fresh = o.ents.filter(([q]) => q > t.seq);
  t.rows = applyEntries(t.rows, fresh, t.set);
  if (fresh.length) t.seq = fresh[fresh.length - 1]![0];
  if (o.set !== t.set || !eqRows(t.rows, o.after)) throw new Violation("I1", `delta ${o.from}..${o.to} of ${o.tl}/set ${o.set} left ${JSON.stringify(t.rows)}, its lineage had ${JSON.stringify(o.after)}`);
}

/** The pull's decision and fetch (note §6.2): deltas from the mark in this lineage and set, else the snapshot. */
function tFetch(cfg: Config, st: St) {
  const p = st.tPend!;
  const h = p.h;
  const g = h.g;
  const t = st.t;
  const drop = () => void (st.tPend = null);
  if (h.set !== t.set) return drop(); // the other side of a gradual deploy: wait
  const own = sameTl(h.tl, t.tl);
  // A cached head older than what T holds is stale, not a reason to act (bug 18 acts on it).
  if (!p.fresh && !cfg.bugs.has(18) && (h.tl[0] < t.tl[0] || (own && g.seq < t.seq))) return drop();
  let snapshot: boolean;
  if (cfg.bugs.has(6)) {
    // Bug 6: the seq alone decides (the issue's "rv ahead → resync" without a lineage); ahead: nothing to do.
    if (t.seq >= g.seq) return drop();
    snapshot = t.seq < g.base;
  } else if (own && t.seq >= g.seq) {
    // Current, or ahead of a head of its own lineage: a push moved T past a head it read earlier (heads never move
    // back within a lineage, I-r3). Nothing to do. Bug 15 resyncs when ahead, as the issue's "rv ahead" rule.
    if (t.seq === g.seq || !cfg.bugs.has(15)) return drop();
    snapshot = true;
  } else snapshot = !own || t.seq < g.base;
  let snap: Snap | null = null;
  let from = t.seq;
  if (snapshot) {
    const o = getObj(st, g.snap);
    if (!o || o.k !== "s") return drop(); // gone: retry later (the head moved, or a loss the publisher repairs)
    snap = o;
    from = o.seq;
  }
  const deltas: Delta[] = [];
  for (const [f, to, key] of g.deltas) {
    if (to <= from) continue;
    if (f > from && !deltas.length) throw new Violation("I2", `a hole: T's group chain jumps from ${from} to a delta from ${f}; T can never be current`);
    const o = getObj(st, key);
    if (!o || o.k !== "d") break;
    deltas.push(o);
  }
  p.plan = { snap, deltas };
}

/** The apply, a later step than the fetch (pushes can land between them): re-validated first (M3). */
function tApply(cfg: Config, st: St) {
  const p = st.tPend!;
  st.tPend = null;
  const t = st.t;
  const before = { tl: t.tl, seq: t.seq };
  const { snap, deltas } = p.plan!;
  // Re-validation (M3): a snapshot of T's own lineage at or below its mark is dropped. Bug 24 applies it anyway.
  if (snap && !(!cfg.bugs.has(24) && sameTl(snap.tl, t.tl) && t.seq >= snap.seq)) {
    if (snap.set !== t.set) throw new Violation("I1", `snapshot of set ${snap.set} applied to a set-${t.set} target`);
    t.tl = snap.tl;
    if (snap.fuzzy && cfg.bugs.has(26)) {
      // Bug 26: the fuzzy chunks are applied as `ready` at c0, the closing delta later.
      t.rows = snap.rows;
      t.seq = snap.fuzzy.c0seq;
      if (!eqRows(t.rows, snap.fuzzy.atC0)) throw new Violation("I1", `fuzzy chunks applied as ready at ${t.seq}: ${JSON.stringify(t.rows)}, the source had ${JSON.stringify(snap.fuzzy.atC0)} (a torn state)`);
      t.rows = applyEntries(t.rows, snap.fuzzy.closing, t.set);
      t.seq = snap.seq;
    } else {
      t.rows = snap.fuzzy ? applyEntries(snap.rows, snap.fuzzy.closing, t.set) : snap.rows;
      t.seq = snap.seq;
      if (snap.fuzzy && !eqRows(t.rows, snap.fuzzy.after)) throw new Violation("I1", `fuzzy snapshot + closing delta left ${JSON.stringify(t.rows)}, the source had ${JSON.stringify(snap.fuzzy.after)}`);
    }
  }
  for (const o of deltas) {
    if (o.to <= t.seq) continue;
    if (o.from > t.seq || !sameTl(o.tl, t.tl)) break; // a stale plan: the next check starts over
    applyDelta(st, o);
  }
  regress(st, before, p.fresh);
}

function tRebuild(st: St) {
  st.t = { tl: NO_TL, seq: 0, set: st.tSet, rows: [], ann: "" };
}

// ------------------------------------------------------------------------------------------------ successors

/** R2 GC, as eagerly as possible: an object no head names is gone at the next step (with `cacheRace`, one head of grace). */
function collect(st: St) {
  const live = [...referenced(st.head), ...referenced(st.oldHead), ...referenced(st.inflight?.h ?? null)];
  st.objs = st.objs.filter(([k]) => live.includes(k));
}

export function successors(cfg: Config, st: St): Array<[string, St]> {
  const out: Array<[string, St]> = [];
  const step = (label: string, f: (n: St) => boolean | void) => {
    const n = cloneSt(st);
    if (f(n) === false) return;
    out.push([label, n]);
  };
  const s = st.s;
  if (st.n.w < cfg.writes) {
    const keys: Array<readonly [string, boolean]> = cfg.oneKey ? [["a", false]] : cfg.altKeys ? [[st.n.w % 2 ? "b" : "a", false]] : [["a", false], ["b", false]];
    if (cfg.deletes) keys.push(["a", true]);
    if (cfg.groups) keys.push(["c", false]);
    for (const [k, del] of keys) {
      step(`write ${k}${del ? " del" : ""}`, (n) => {
        n.n.w++;
        n.s.seq++;
        n.s.glog.push([n.s.seq, k, del ? null : n.s.seq]);
      });
    }
  }
  if (st.n.ck < cfg.restores && !st.ckpt) step("S checkpoint", (n) => void ((n.ckpt = cloneSrc(n.s)), n.n.ck++));
  if (st.ckpt && st.n.r < cfg.restores) {
    for (const sig of [false, true]) {
      step(`S restore${sig ? " +signal" : ""}`, (n) => {
        n.s = cloneSrc(n.ckpt!);
        n.ckpt = null;
        n.n.r++;
        n.sBooted = false;
        n.sView = null;
        if (sig && n.s.row) n.s.row.last = null; // today's resyncAllTargets: the pull floor resyncs instead
      });
    }
  }
  if (st.sBooted && st.n.b < cfg.evictions) step("S evicted", (n) => void ((n.sBooted = false), n.n.b++));
  if (!st.sBooted) step("S boot check", (n) => boot(cfg, n));
  if (st.sBooted && !(st.inflight && st.inflight.r === st.n.r)) {
    for (const mode of cfg.zombie ? (["now", "inflight"] as const) : (["now"] as const)) {
      step(`S publish${cfg.zombie ? ` (head PUT ${mode})` : ""}`, (n) => {
        const before = n.head;
        const h = publish(cfg, n);
        if (!h) return; // a no-op is dropped below; starting a fuzzy walk is a change
        if (!putHead(cfg, n, h, mode)) return false;
        if (cfg.cacheRace && n.head !== before) n.oldHead = before;
        collect(n);
      });
    }
    if (st.s.fz) {
      step("S fuzzy snapshot closes", (n) => {
        const h = fuzzyClose(cfg, n);
        putHead(cfg, n, h, "now");
        collect(n);
      });
    }
  }
  if (st.inflight) step("R2 applies the in-flight head PUT", (n) => void (landInflight(n), collect(n)));
  if (cfg.cacheRace && st.oldHead && st.cache !== null && !sameHead(st.cache, st.oldHead)) {
    step("cache: a late fill puts an older head", (n) => void (n.cache = n.oldHead));
  }
  if ((st.sBooted || cfg.bugs.has(8)) && s.mode === "push" && s.row && s.row.last !== null) {
    step("S drain", (n) => drain(cfg, n, true));
    step("S drain, ack lost", (n) => drain(cfg, n, false));
  }
  if (cfg.logGc && st.sBooted && st.head && sameTl(st.head.tl, s.tl)) step("S log GC", (n) => gcLog(n));
  if (cfg.oldCode && st.n.oc < cfg.oldCode && s.mode === "pull") {
    step("S runs pre-#220 code once (its GC empties the log)", (n) => void ((n.s.logMin = n.s.seq), (n.sBooted = false), n.n.oc++));
  }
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
  if (cfg.tgtDeploy && st.n.dt === 0) step("T deploys set 1", (n) => void ((n.tSet = 1), n.n.dt++, tRebuild(n), (n.tPend = null)));
  if (st.n.x < cfg.crossings && s.mode === "push") {
    step("S crosses up (pull)", (n) => {
      n.n.x++;
      n.s.mode = "pull";
      n.s.row = null;
    });
  }
  if (!st.tPend) {
    step("T check (cache)", (n) => tCheck(cfg, n, false));
    step("T check (uncached)", (n) => tCheck(cfg, n, true));
  } else if (!st.tPend.plan) step("T fetch", (n) => tFetch(cfg, n));
  else step("T apply", (n) => tApply(cfg, n));
  if (st.tAnn && st.sBooted) step("T announce", (n) => tAnnounce(cfg, n));
  if (st.n.tck < cfg.tgtRestores && !st.tCkpt) step("T checkpoint", (n) => void ((n.tCkpt = cloneTgt(n.t)), n.n.tck++));
  if (st.tCkpt && st.n.tr < cfg.tgtRestores) {
    step("T restore", (n) => {
      n.t = cloneTgt(n.tCkpt!);
      n.tCkpt = null;
      n.n.tr++;
      n.tPend = null;
      if (n.t.set !== n.tSet) tRebuild(n); // the post-restore migration rebuilds an incompatible copy empty
    });
  }
  // Drop no-op successors (a step that changed nothing).
  hashSt(st);
  const s1 = _h1;
  const s2 = _h2;
  return out.filter(([, n]) => {
    hashSt(n);
    return _h1 !== s1 || _h2 !== s2;
  });
}

/** One fault-free round of everything but the target's pull. */
function sourceRound(cfg: Config, st: St) {
  if (st.inflight) landInflight(st);
  if (!st.sBooted) boot(cfg, st);
  const h = cfg.fuzzy && st.s.fz ? fuzzyClose(cfg, st) : publish(cfg, st);
  if (h) putHead(cfg, st, h, "now");
  if (!st.sBooted) {
    boot(cfg, st);
    const h2 = publish(cfg, st);
    if (h2) putHead(cfg, st, h2, "now");
  }
  collect(st);
  while (drain(cfg, st, true));
}

/** I2 (and I4 in push mode): a fault-free schedule from `st` must reach the source's rows at its group's version. */
export function settle(cfg: Config, st0: St): void {
  const st = cloneSt(st0);
  st.oldHead = null;
  let p1 = 0;
  let p2 = 0;
  let hasPrev = false;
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
    sourceRound(cfg, st);
    st.cache = null;
    st.tPend = null;
    tCheck(cfg, st, true);
    if (st.tAnn) tAnnounce(cfg, st);
    if (st.tPend) tFetch(cfg, st);
    if (st.tPend) tApply(cfg, st);
    hashSt(st);
    if (hasPrev && _h1 === p1 && _h2 === p2) break;
    p1 = _h1;
    p2 = _h2;
    hasPrev = true;
  }
  const want = truth(st.s, st.s.seq, st.sSet);
  const v = st.head?.g.seq ?? -1;
  if (!eqRows(st.t.rows, want) || st.t.seq !== v) {
    throw new Violation("I2", `settled at T ${st.t.tl}/${st.t.seq} ${JSON.stringify(st.t.rows)}, S ${st.s.tl}/${st.s.seq} (group ${v}) ${JSON.stringify(want)}`);
  }
  if (st.s.mode === "push" && sameTl(st.t.tl, st.s.tl)) {
    // I4: one more write, published and delivered by push alone (checks and announcements, no pull).
    st.s.seq++;
    st.s.glog.push([st.s.seq, "a", st.s.seq]);
    for (let i = 0; i < 3; i++) {
      sourceRound(cfg, st);
      st.cache = null;
      tCheck(cfg, st, true);
      st.tPend = null;
      if (st.tAnn) tAnnounce(cfg, st);
    }
    if (st.t.seq !== st.s.seq) throw new Violation("I4", `push mode: a write at ${st.s.seq} never reaches T by push (T at ${st.t.seq}, push row ${JSON.stringify(st.s.row)})`);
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
export function hash64(str: string): string {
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

/** Streaming 64-bit cyrb53 hash of `St` without allocating JSON strings. Results land in `_h1`/`_h2`. */
let _h1 = 0;
let _h2 = 0;
function mix(x: number) {
  _h1 = Math.imul(_h1 ^ x, 2654435761);
  _h2 = Math.imul(_h2 ^ x, 1597334677);
}
function mixStr(s: string) {
  mix(s.length);
  for (let i = 0; i < s.length; i++) mix(s.charCodeAt(i));
}
function mixEntries(ents: Entry[]) {
  mix(ents.length);
  for (let i = 0; i < ents.length; i++) {
    const e = ents[i]!;
    mix(e[0]);
    mix(e[1].charCodeAt(0));
    mix(e[2] === null ? -1 : e[2]);
  }
}
function mixRows(rows: Rows) {
  mix(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    mix(r[0].charCodeAt(0));
    mix(r[1]);
  }
}
function mixSrc(s: Src) {
  mix(s.tl[0]);
  mix(s.tl[1]);
  mix(s.seq);
  mixEntries(s.glog);
  mix(s.logMin);
  mix(s.intent);
  mix(s.mode === "push" ? 1 : 2);
  mix(s.row ? (s.row.last === null ? -2 : s.row.last) : -3);
  mix((s.needSnap ? 1 : 0) | (s.fresh ? 2 : 0));
  mix(s.fz ? s.fz.c0 : -1);
}
function mixTgt(t: Tgt) {
  mix(t.tl[0]);
  mix(t.tl[1]);
  mix(t.seq);
  mix(t.set);
  mixRows(t.rows);
  mixStr(t.ann);
}
function mixHead(h: Head | null) {
  if (!h) {
    mix(-1);
    return;
  }
  mix(1);
  mix(h.tl[0]);
  mix(h.tl[1]);
  mix(h.seq);
  mix(h.set);
  mix(h.mode === "push" ? 1 : 2);
  mix(h.e ?? -1);
  const g = h.g;
  mix(g.seq);
  mix(g.base);
  mixStr(g.snap);
  mix(g.deltas.length);
  for (let i = 0; i < g.deltas.length; i++) {
    const d = g.deltas[i]!;
    mix(d[0]);
    mix(d[1]);
    mixStr(d[2]);
  }
}
function mixObj(o: Obj) {
  if (o.k === "s") {
    mix(11);
    mix(o.tl[0]);
    mix(o.tl[1]);
    mix(o.seq);
    mix(o.set);
    mixRows(o.rows);
    if (o.fuzzy) {
      mix(1);
      mix(o.fuzzy.c0seq);
      mixEntries(o.fuzzy.closing);
      mixRows(o.fuzzy.atC0);
      mixRows(o.fuzzy.after);
    } else mix(0);
  } else {
    mix(22);
    mix(o.tl[0]);
    mix(o.tl[1]);
    mix(o.from);
    mix(o.to);
    mix(o.set);
    mixEntries(o.ents);
    mixRows(o.after);
  }
}
function hashSt(st: St) {
  _h1 = 0xdeadbeef;
  _h2 = 0x41c6ce57;
  mixSrc(st.s);
  mix((st.sBooted ? 1 : 0) | (st.tAnn ? 2 : 0) | (st.sSet << 2) | (st.tSet << 6));
  if (st.ckpt) {
    mix(1);
    mixSrc(st.ckpt);
  } else mix(0);
  mixHead(st.head);
  mix(st.objs.length);
  for (let i = 0; i < st.objs.length; i++) {
    const pair = st.objs[i]!;
    mixStr(pair[0]);
    mixObj(pair[1]);
  }
  mixHead(st.cache);
  mixHead(st.oldHead);
  if (st.inflight) {
    mix(1);
    mixHead(st.inflight.h);
    mixHead(st.inflight.base);
    mix(st.inflight.r);
  } else mix(0);
  mixHead(st.sView);
  mix(st.puts);
  mixTgt(st.t);
  if (st.tPend) {
    mix(1);
    mixHead(st.tPend.h);
    mix(st.tPend.fresh ? 1 : 0);
    const pl = st.tPend.plan;
    if (pl) {
      mix(1);
      if (pl.snap) {
        mix(1);
        mixObj(pl.snap);
      } else mix(0);
      mix(pl.deltas.length);
      for (let i = 0; i < pl.deltas.length; i++) mixObj(pl.deltas[i]!);
    } else mix(0);
  } else mix(0);
  if (st.tCkpt) {
    mix(1);
    mixTgt(st.tCkpt);
  } else mix(0);
  mix(st.nonce);
  const n = st.n;
  mix(n.w);
  mix(n.ck);
  mix(n.r);
  mix(n.b);
  mix(n.l);
  mix(n.ds);
  mix(n.dt);
  mix(n.x);
  mix(n.tck);
  mix(n.tr);
  mix(n.oc);
  const a = _h1;
  const b = _h2;
  _h1 = (Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)) >>> 0;
  _h2 = (Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)) >>> 0;
}

/** Open-addressing 64-bit visited set with parent pointers for counterexample trace reconstruction. */
export class Visited64 {
  size = 0;
  private cap: number;
  private mask: number;
  private slots: Int32Array;
  private k1: Uint32Array;
  private k2: Uint32Array;
  private parent: Int32Array;
  private labels: string[];

  constructor(initialCap = 4096) {
    this.cap = initialCap;
    this.mask = initialCap - 1;
    this.slots = new Int32Array(initialCap).fill(-1);
    const maxItems = Math.ceil(initialCap * 0.65);
    this.k1 = new Uint32Array(maxItems);
    this.k2 = new Uint32Array(maxItems);
    this.parent = new Int32Array(maxItems);
    this.labels = new Array(maxItems);
  }

  private grow() {
    const newCap = this.cap * 2;
    const newMask = newCap - 1;
    const newSlots = new Int32Array(newCap).fill(-1);
    const oldK1 = this.k1;
    const oldK2 = this.k2;
    for (let id = 0; id < this.size; id++) {
      let idx = oldK1[id]! & newMask;
      while (newSlots[idx]! !== -1) idx = (idx + 1) & newMask;
      newSlots[idx] = id;
    }
    this.cap = newCap;
    this.mask = newMask;
    this.slots = newSlots;
    const newMax = Math.ceil(newCap * 0.65);
    const nk1 = new Uint32Array(newMax);
    const nk2 = new Uint32Array(newMax);
    const np = new Int32Array(newMax);
    nk1.set(oldK1.subarray(0, this.size));
    nk2.set(oldK2.subarray(0, this.size));
    np.set(this.parent.subarray(0, this.size));
    this.k1 = nk1;
    this.k2 = nk2;
    this.parent = np;
  }

  /** Inserts `(h1, h2)` if absent and returns its dense id; returns `-1` if already present. */
  add(h1: number, h2: number, parentId: number, label: string): number {
    if (this.size >= this.k1.length) this.grow();
    let idx = h1 & this.mask;
    const slots = this.slots;
    const k1 = this.k1;
    const k2 = this.k2;
    while (true) {
      const existing = slots[idx]!;
      if (existing === -1) {
        const id = this.size++;
        slots[idx] = id;
        k1[id] = h1;
        k2[id] = h2;
        this.parent[id] = parentId;
        this.labels[id] = label;
        return id;
      }
      if (k1[existing] === h1 && k2[existing] === h2) return -1;
      idx = (idx + 1) & this.mask;
    }
  }

  trace(id: number, tail?: string[]): string[] {
    const out: string[] = [];
    for (let x = id; x >= 0 && this.parent[x]! >= 0; x = this.parent[x]!) out.push(this.labels[x]!);
    out.reverse();
    if (tail) for (const t of tail) out.push(t);
    return out;
  }
}

export function explore(cfg: Config, maxMs: number): Result {
  const t0 = Date.now();
  const visited = new Visited64();
  const s0 = initial(cfg);
  hashSt(s0);
  const id0 = visited.add(_h1, _h2, -1, "init");
  let frontier: Array<[number, St]> = [[id0, s0]];
  let checks = 0;
  while (frontier.length) {
    const next: Array<[number, St]> = [];
    for (let i = 0; i < frontier.length; i++) {
      const [id, st] = frontier[i]!;
      if ((++checks & 1023) === 0 && Date.now() - t0 > maxMs) {
        return { states: visited.size, ms: Date.now() - t0, complete: false, violation: null };
      }
      let succ: Array<[string, St]>;
      let label = "(settle)";
      try {
        settle(cfg, st);
        succ = successors(cfg, st);
      } catch (e) {
        if (!(e instanceof Violation)) throw new Error(`${(e as Error).message}\n    ${visited.trace(id, ["?"]).join("\n    ")}`);
        if (e.inv !== "I2" && e.inv !== "I4") label = "?";
        return { states: visited.size, ms: Date.now() - t0, complete: false, violation: { inv: e.inv, msg: e.message, trace: visited.trace(id, [label]) } };
      }
      for (let j = 0; j < succ.length; j++) {
        const [l, n] = succ[j]!;
        hashSt(n);
        const nid = visited.add(_h1, _h2, id, l);
        if (nid === -1) continue;
        next.push([nid, n]);
      }
    }
    frontier = next;
    if ((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.MODEL_DEPTHS) console.log(`  depth: ${next.length} new, ${visited.size} total`);
  }
  return { states: visited.size, ms: Date.now() - t0, complete: true, violation: null };
}

// ------------------------------------------------------------------------------------------------ facets and seeds

const base: Omit<Config, "name" | "bugs"> = { writes: 3, restores: 0, evictions: 0, losses: 0, srcDeploy: false, tgtDeploy: false, crossings: 0, tgtRestores: 0, startMode: "pull", k: 2, logGc: false };
export const FACETS: Record<string, Omit<Config, "name" | "bugs">> = {
  /** Publish and pull, compaction, a restore of `global:main` (its signal kept or lost), late cache fills. */
  restore: { ...base, writes: 2, restores: 1, cacheRace: true },
  /** Writes with deletes and to another group, an eviction (compaction past K, cached heads), no restore. */
  steady: { ...base, writes: 3, evictions: 1, deletes: true, groups: true },
  /** R2 loses the head or an object, combined with a restore. */
  loss: { ...base, writes: 2, restores: 1, losses: 1 },
  /** The push fast path: deltas, lost acks, re-announcements and a restore (log GC is the crossing facet's). */
  push: { ...base, writes: 3, startMode: "push", restores: 1 },
  /** Push with restores of both sides: a target restored into an older lineage while push serves the new one. */
  pushRestore: { ...base, writes: 3, altKeys: true, startMode: "push", restores: 1, tgtRestores: 1 },
  /** A push lands between a pull's fetch and its apply, across a compaction (M3). */
  switch: { ...base, writes: 4, oneKey: true, startMode: "push", k: 1 },
  /** Crossing up (push → pull), with deltas, lost acks, log GC and one alarm of pre-#220 code after the crossing. */
  crossing: { ...base, writes: 2, startMode: "push", crossings: 1, logGc: true, oldCode: 1 },
  /** Deploys that change the replicated set, on either side first (a gradual deploy), and a target restore. */
  deploy: { ...base, writes: 2, srcDeploy: true, tgtDeploy: true, tgtRestores: 1, startMode: "push" },
  /** A head PUT still in flight across a restore of `global:main` (B2): the fence and unique stamps. */
  zombie: { ...base, writes: 2, restores: 1, zombie: true },
  /** Fuzzy snapshots: the walk spans turns, writes continue, deltas keep publishing on the old entry (M1, M2). */
  fuzzy: { ...base, writes: 3, k: 1, fuzzy: true, deletes: true },
};

export const BUGS: Array<{ n: number; facet: string; breaks: Inv[]; what: string; faults?: number[] }> = [
  { n: 1, facet: "restore", breaks: ["I1", "I2"], what: "the version is the seq alone: a restored global:main never starts a new lineage" },
  { n: 2, facet: "restore", breaks: ["I1", "I2"], what: "the boot check compares the head with the log's seq instead of the intent (restored, then written past the head)" },
  { n: 4, facet: "push", breaks: ["I1", "I2"], what: "push delivers past the head, so a restore cannot see what left" },
  { n: 5, facet: "loss", breaks: ["I1", "I2"], what: "a lost head is republished under the same lineage (with a restore: two histories under one name)" },
  { n: 6, facet: "restore", breaks: ["I1", "I2", "I3"], what: "the target compares seqs only, as the issue's 'rv ahead → resync' rule alone" },
  { n: 8, facet: "push", breaks: ["I1", "I2"], what: "the push drain runs before the boot's lineage check (a restored log differs below the head's seq)" },
  { n: 12, facet: "deploy", breaks: ["I1", "I2"], what: "a changed replicated set reuses the old snapshot and keeps appending deltas" },
  { n: 13, facet: "loss", breaks: ["I2"], what: "the publisher never repairs a head whose object R2 lost" },
  { n: 16, facet: "crossing", breaks: ["I1", "I2"], what: "push sends across a collected log gap with the stale prev" },
  { n: 18, facet: "restore", breaks: ["I3"], what: "the target acts on a cached head older than its own copy" },
  { n: 19, facet: "crossing", breaks: ["I1", "I2"], what: "B1: no log gap check (pre-#220 code emptied the log, the next delta misses rows)" },
  { n: 20, facet: "zombie", breaks: ["I1", "I2"], what: "B2: the boot check only reads the head, so an in-flight PUT lands after it" },
  { n: 21, facet: "zombie", breaks: ["I1", "I2"], what: "B2: the fence stamps, publishes don't (R2's etag is the body's MD5: an identical head lets a zombie CAS pass)" },
  { n: 23, facet: "push", breaks: ["I4"], what: "M4: a push-mode target announces once per (lineage, set), never after push stopped serving it" },
  { n: 24, facet: "switch", breaks: ["I3"], what: "M3: the switch is not re-validated after the fetch (a push moved the mark past the snapshot)" },
  { n: 25, facet: "steady", breaks: ["I2"], what: "M7: a group's version is the publish cut, so its deltas leave holes under today's applier" },
  { n: 26, facet: "fuzzy", breaks: ["I1"], what: "M1: a fuzzy snapshot is applied as ready at c0, its closing delta later (a torn state)" },
  { n: 27, facet: "pushRestore", breaks: ["I1", "I2"], what: "m1: push carries no lineage (a target restored into an older lineage applies the new one's rows)" },
  { n: 9, facet: "push", breaks: ["I4"], what: "the announced row starts at the head: the applier answers resync, the target re-announces, push never serves it" },
  { n: 1727, facet: "push", breaks: ["I1", "I2"], what: "bug 17 (a new lineage keeps the push rows of the old one) with bug 27 (push carries no lineage)", faults: [17, 27] },
  { n: 2227, facet: "push", breaks: ["I1", "I2"], what: "review seed 201 (a mark announced without its lineage compared) with bug 27 (push carries no lineage)", faults: [22, 27] },
  { n: 1524, facet: "switch", breaks: ["I3"], what: "bug 15 (the issue's 'rv ahead → resync') with bug 24 (no re-validation at apply)", faults: [15, 24] },
];
/** One layer of a defence in depth removed: must still hold. */
export const MASKED: Array<{ faults: number[]; facet: string; what: string }> = [
  { faults: [17], facet: "push", what: "a new lineage keeps the old push rows: the lineage the push carries turns them into resyncs" },
  { faults: [22], facet: "push", what: "review seed 201 alone: the lineage the push carries refuses the mismatched row" },
  { faults: [14], facet: "push", what: "the applier's gap check alone removed: push rows always start at the target's own mark" },
  { faults: [15], facet: "switch", what: "the issue's 'rv ahead → resync' decision alone: the apply's re-validation drops the older snapshot" },
];

export const configOf = (facet: string, bugs: number[] = []): Config => ({ name: facet, bugs: new Set(bugs), ...FACETS[facet]! });

// ------------------------------------------------------------------------------------------------ runner

const isMain = (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1]?.endsWith("model.ts");
if (isMain) {
  const proc = (globalThis as unknown as { process: { argv: string[]; exitCode?: number } }).process;
  const only = proc.argv[2];
  const facetMs = Number(proc.argv[3] ?? "600000");
  let failed = 0;
  let ran = 0;
  const line = (ok: boolean, text: string) => {
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${text}`);
  };
  for (const f of Object.keys(FACETS)) {
    if (only && only !== f) continue;
    ran++;
    const r = explore(configOf(f), facetMs);
    line(r.complete && !r.violation, `facet ${f}: ${r.states} states, ${r.ms} ms${r.complete ? "" : ", incomplete"}${r.violation ? `\n  ${r.violation.inv} ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}` : ""}`);
  }
  for (const b of BUGS) {
    if (only && only !== `bug${b.n}`) continue;
    ran++;
    const r = explore(configOf(b.facet, b.faults ?? [b.n]), Number(proc.argv[3] ?? "180000"));
    const ok = !!r.violation && b.breaks.includes(r.violation.inv);
    line(ok, `bug ${b.n} [${b.facet}] ${b.what}: ${r.violation ? `${r.violation.inv} after ${r.violation.trace.length} steps, ${r.states} states, ${r.ms} ms` : `not found (${r.states} states, ${r.complete ? "complete" : "timed out"})`}`);
    if (r.violation && (only || !ok)) console.log(`  ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}`);
  }
  for (const m of MASKED) {
    if (only && only !== `masked${m.faults.join("+")}`) continue;
    ran++;
    const r = explore(configOf(m.facet, m.faults), facetMs);
    line(r.complete && !r.violation, `masked ${m.faults.join(" + ")} [${m.facet}] ${m.what}: ${r.states} states, ${r.ms} ms${r.violation ? ` — ${r.violation.inv} ${r.violation.msg}\n    ${r.violation.trace.join("\n    ")}` : ""}`);
  }
  if (only && ran === 0) line(false, `no facet, bug or masked seed is named ${only}`);
  if (failed) proc.exitCode = 1;
}
