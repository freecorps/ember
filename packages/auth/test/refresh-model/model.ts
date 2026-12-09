/**
 * The model of docs/design/auth-refresh.md §8 (#217): the protocol, not the code. Pure state machines over plain JSON
 * states, explored breadth first by `check.ts`; `facets.ts` says which actors and steps each search enables.
 *
 * Time is in ticks of 250 ms: U = 4 (one `iat` second), A = 4, S = 2, B = A + S, reconfirmAfter = 24,
 * feedRetention = 8, claimsRollout = 8. Pages hold 2 seqs, the exact window is 2 pages, the spill keeps 2 folded pages,
 * one prune call removes 1 folded page, and a page response carries 1 page (so runs are truncated).
 *
 * Invariants (§7) are checked where they can fail: at every mint (I1–I9, I12), at the commit of a row a snapshot
 * already claimed (I8), at a fallback the design promises not to take (I13), at a retry after a revocation (I14), and on
 * every state (I15, I16). I1 and I2 are stated over values: a token's claims and liveness must be the DO's committed
 * ones at some DO time in [mint − B, mint].
 *
 * The `get-session` facet (docs/design/get-session-worker.md §7, #217 Q12) gives each grant the body `b` (the session
 * and user rows the DO answered with, its `expiresAt` and the visible names) and its slide time, slides the session on
 * a DO answer once due (no feed row, as Better Auth's `updateSession`), and adds `hide`, a boot whose output config
 * hides a name (a claims-version bump whose W is 0, G11), and `q12`, a boot that turns Q12's effective state at the DO
 * off or back on (a G5 condition, a plugin's `init`, a rollback) while the Worker's static settings stay on (D-70). The
 * claims version is the string `<base>~b<bv>[.<epoch>]`, so in these facets a version id names it: `sfx(vis, epoch)`
 * with a suffix, `BARE` without one. I17 is checked at every Worker `/get-session` 200, against the names in force and
 * the Q12 era they belong to (a ghost: one per off→on), none (−1) while Q12 is off at the DO (Better Auth answers 404,
 * or the DO alone answers): no body from before a change of Q12's effective state. Outside those facets none of these
 * fields exist, so the other facets' states are unchanged.
 */

export const U = 4;
export const A = 4;
export const S = 2;
export const B = A + S;
export const R = 24;
export const RET = 8;
export const ROLLOUT = 8;
export const PS = 2;
export const WIN = 2;
export const CAP = 2;
export const PRUNE_LIMIT = 1;
const BIG = 1000;
/** `frac(Kc("cv:" + sid))` per session slot. */
const TURN: readonly number[] = [0.25, 0.75];
const page = (s: number) => Math.floor(s / PS);
/** A shortened expiry (§3.1's trigger case): c + B + 1, so a mint at c + B still sees the session live. */
const shortenedExp = (t: number) => t + B + 1;
/** The `get-session` facet: Better Auth's `updateAge` (the facet's `updateAge`, else this) and `expiresIn`, in ticks. */
export const UPD = 4;
export const EXPIN = 40;
/** Bug 41's W: a rollout's, long enough that a turn passes B. */
const HIDE_BUG_W = 2 * R;
/** `get-session`: the claims version without the `~b<bv>` suffix (Q12 off at the DO); suffixed ones are even. */
export const BARE = 1;
/** `get-session`: the id of `<base>~b<bv of vis>[.<epoch>]` (`vis` < 10). */
const sfx = (vis: number, epoch: number) => 2 * (10 * epoch + vis);
const suffixed = (v: number | null) => v !== null && v % 2 === 0;

export type Inv = "I1" | "I2" | "I3" | "I4" | "I5" | "I6" | "I7" | "I8" | "I9" | "I12" | "I13" | "I14" | "I15" | "I16" | "I17";
export type Act =
  | "signOut"
  | "userUpdate"
  | "org"
  | "shorten"
  | "slide"
  | "signIn"
  | "noise"
  | "rotate"
  | "emergency"
  | "bump"
  | "boot"
  | "token"
  | "tokenSteps"
  | "fresh"
  | "refresh"
  | "fetch"
  | "colo"
  | "forge"
  | "poison"
  | "interleave"
  | "crash"
  | "rpcFail"
  | "async"
  | "prune"
  | "member"
  | "secrets"
  /** Worker `/get-session` answers (the same decision as `refresh`, answered from `b`). */
  | "gs"
  /** A boot whose output config hides a name (G11). */
  | "hide"
  /** A boot that turns Q12's effective state at the DO off, or back on (G11, review A of #364: B1, B2). */
  | "q12";

export interface Config {
  name: string;
  bugs: readonly number[];
  sessions: number;
  isolates: number;
  /** Each isolate's clock minus the DO's (±S at most). */
  skews: readonly number[];
  maxWrites: number;
  horizon: number;
  deltas: readonly number[];
  actions: readonly Act[];
  /** Boot kinds the `boot` action may take. */
  boots?: readonly Boot[];
  /** Grants the client keeps per session (oldest and newest first). */
  maxGrants?: number;
  /** Check I13 (stability) on fault-free traces. */
  i13?: boolean;
  /** No Worker refresh while a transaction is open (bug 3's seed: its grant is refreshed only after the crash). */
  quietTx?: boolean;
  /** `Kr` is created only after this many completed secret rotations (bug 26's seed). */
  krAfter?: number;
  /** `get-session`: `updateAge` in ticks (default `UPD`). */
  updateAge?: number;
}
export type Boot = "recreate" | "off" | "on" | "preKeep" | "preRebuild" | "cov";

interface Sess {
  id: string;
  ver: number;
  exp: number;
  org: number;
  /** `get-session`: the DO time a slide is due (`expiresAt − expiresIn + updateAge`). */
  sl?: number;
}
/** `get-session`: what `b` holds (the rows, the answer's `expiresAt`, the visible names' generation). */
interface Body {
  ver: number;
  uv: number;
  exp: number;
  vis: number;
  /** The ghost Q12 era it was sealed in. */
  era: number;
}
interface Row {
  s: number;
  k: string;
  at: number;
  c: number;
}
export interface Cv {
  v: number;
  at: number;
  w: number | null;
  v1: number | null;
  at1: number;
  w1: number | null;
  v2: number | null;
}
interface Spill {
  from: number;
  keys: Array<[string, number]>;
  folded: Array<[number, number]>;
}
type OpKind = "signOut" | "userUpdate" | "org" | "signIn";
interface Tx {
  h: number;
  t: number;
  op: OpKind;
  slot: number;
  seqs: number[];
}
interface Basis {
  ver: number;
  uv: number;
  org: number;
  exp: number;
  cv: number;
  jiat: number;
  sl?: number;
}
interface Tok {
  slot: number;
  sid: string;
  fresh: number;
  h0: number;
  at0: number;
  ph: number;
  b: Basis | null;
}
export interface Grant {
  sid: string;
  slot: number;
  th: string;
  ep: number;
  kr: number;
  seq: number;
  at: number;
  conf: number;
  iat: number;
  exp: number;
  cv: number;
  ver: number;
  uv: number;
  org: number;
  /** DO time of a `client-fresh` issue, or −1. */
  fr: number;
  /** Ghost: the regime (epoch of the correct design) it was issued in. */
  rg: number;
  /** 0 authentic, 1 forged, 2 from an answer whose commit was lost, 3 issued before its commit. */
  bad: number;
  /** `get-session`: the body and the slide time. */
  bd?: Body;
  sl?: number;
}
type PageResp = {
  kind: "p";
  ep: number;
  kr: number;
  n: number;
  closed: number;
  head: number;
  at: number;
  floor: number;
  sp: [number, number] | null;
  cv: Cv;
  rows: Array<[number, string]>;
  mac: number;
};
type FilterResp = { kind: "f"; ep: number; kr: number; from: number; to: number; keys: string[]; mac: number };
type KeyResp = { kind: "k"; kid: number; ep: number; kr: number; seq: number; at: number; page: PageResp };
/** `signingKey()` between its two steps (b2, B1): the safe point read, the page not yet built (the key load awaits). */
type KeyPoint = { kind: "kp"; kid: number; ep: number; kr: number; seq: number; at: number; floor: number };
type Resp = PageResp | FilterResp | KeyResp | KeyPoint | { kind: "off" };
interface Snap {
  ep: number;
  kr: number;
  head: number;
  at: number;
  floor: number;
  sp: [number, number] | null;
  cv: Cv;
}
interface Copy {
  n: number;
  closed: number;
  rows: Array<[number, string]>;
  at: number;
}
interface KeyC {
  kid: number;
  ep: number;
  seq: number;
  at: number;
  p0: number;
  seen: number;
}
interface Iso {
  P: Snap | null;
  pages: Copy[];
  filt: { from: number; to: number; keys: string[] } | null;
  key: KeyC | null;
  q: Resp[];
}
interface DOS {
  ss: Array<Sess | null>;
  gen: number[];
  uv: number;
  rows: Row[];
  head: number;
  floor: number;
  sp: Spill | null;
  ep: number;
  /** 0 off, 1 on, 2 a pre-feed release. */
  mode: number;
  trig: number;
  /** Bug 13: pages still served after a mode-off boot. */
  zombie: number;
  keys: Array<[number, number]>;
  nk: number;
  kr: number;
  cv: Cv;
  tx: Tx | null;
  tk: Tok | null;
  held: Grant[];
  /** `get-session`: the output config's visible names, by generation. */
  vis?: number;
  /** `get-session`: Q12 off at the DO (1): no body issued, the claims version `BARE`. */
  off?: number;
  /** `get-session`: the epoch folded into the suffix (`body_epoch`), bumped by an off→on while older bodies can pass. */
  bep?: number;
}
interface Sec {
  gens: number[];
  kr: { w: number; prev: number } | null;
  jw: number;
  ph: number;
  n: number;
  rot: number;
}
interface Ghost {
  reg: number;
  regEnds: Array<[number, number]>;
  sh: Record<string, Array<[number, number]>>;
  uh: Array<[number, number]>;
  log: Array<[number, string, number]>;
  floors: number;
  kEnds: Array<[number, number]>;
  fault: number;
  pend8: number[];
  /** Shard time of a `{ subject }` revocation, or −1. */
  rev: number;
  /** `get-session`: each session's `[t, expiresAt, slide time]`, and the visible names in force `[t, generation, era]`. */
  sx?: Record<string, Array<[number, number, number]>>;
  vh?: Array<[number, number, number]>;
  /** `get-session`: the Q12 era, one per off→on at the DO. */
  era?: number;
  /**
   * `get-session`: the claims-version records `hide` and `q12` superseded, oldest first. Their boots can follow one
   * another within B, past the three versions one record keeps, and I2 reads the record in force at each τ.
   */
  cvh?: Cv[];
}
export interface St {
  t: number;
  w: number;
  d: DOS;
  iso: Iso[];
  colo: Resp[];
  gs: Grant[];
  g: Ghost;
  sec: Sec | null;
}

export class Violation extends Error {
  constructor(
    readonly inv: Inv,
    msg: string,
  ) {
    super(`${inv}: ${msg}`);
  }
}

const tokOf = (sid: string) => `t${sid}`;
const turn = (at: number, w: number | null, slot: number) => (w === null ? Infinity : at + TURN[slot]! * w);
const has = (cfg: Config, n: number) => cfg.bugs.includes(n);
const on = (cfg: Config, a: Act) => cfg.actions.includes(a);
const gsOn = (cfg: Config) => on(cfg, "gs");

export function initial(cfg: Config): St[] {
  if (on(cfg, "secrets")) {
    return [{ t: 0, w: 0, d: null as unknown as DOS, iso: [], colo: [], gs: [], g: null as unknown as Ghost, sec: { gens: [0], kr: null, jw: 0, ph: 0, n: 0, rot: 0 } }];
  }
  const cv: Cv = { v: 0, at: 0, w: 0, v1: null, at1: 0, w1: null, v2: null };
  const ss: Sess[] = [];
  const sh: Record<string, Array<[number, number]>> = {};
  const gs: Grant[] = [];
  const sx: Record<string, Array<[number, number, number]>> = {};
  for (let slot = 0; slot < cfg.sessions; slot++) {
    const id = `${slot}.0`;
    const g: Grant = { sid: id, slot, th: tokOf(id), ep: 1, kr: 1, seq: 0, at: 0, conf: 0, iat: Math.floor(-S / U), exp: BIG, cv: 0, ver: 0, uv: 0, org: 0, fr: -1, rg: 0, bad: 0 };
    if (gsOn(cfg)) {
      const upd = cfg.updateAge ?? UPD;
      ss.push({ id, ver: 0, exp: EXPIN, org: 0, sl: upd });
      sx[id] = [[0, EXPIN, upd]];
      gs.push({ ...g, exp: EXPIN, bd: { ver: 0, uv: 0, exp: EXPIN, vis: 0, era: 0 }, sl: upd });
    } else {
      ss.push({ id, ver: 0, exp: BIG, org: 0 });
      gs.push(g);
    }
    sh[id] = [[0, 0]];
  }
  const d: DOS = { ss, gen: ss.map(() => 1), uv: 0, rows: [], head: 0, floor: 0, sp: null, ep: 1, mode: 1, trig: 1, zombie: 0, keys: [[1, -1]], nk: 2, kr: 1, cv, tx: null, tk: null, held: [] };
  const iso: Iso[] = [];
  for (let i = 0; i < cfg.isolates; i++) iso.push({ P: null, pages: [], filt: null, key: null, q: [] });
  const g: Ghost = { reg: 0, regEnds: [], sh, uh: [[0, 0]], log: [], floors: 0, kEnds: [], fault: 0, pend8: [], rev: -1 };
  if (gsOn(cfg)) {
    d.vis = 0;
    d.off = 0;
    d.bep = 0;
    g.sx = sx;
    g.vh = [[0, 0, 0]];
    g.era = 0;
    g.cvh = [];
  }
  return [{ t: 0, w: 0, d, iso, colo: [], gs, g, sec: null }];
}

/** The canonical form: isolates with equal skews are interchangeable, grants and the colo cache are sets. */
export function canon(cfg: Config, s: St): string {
  const sameSkew = cfg.skews.every((k) => k === cfg.skews[0]);
  const iso = sameSkew ? s.iso.map((i) => JSON.stringify(i)).sort() : s.iso;
  const gs = s.gs.map((g) => JSON.stringify(g)).sort();
  const colo = s.colo.map((c) => JSON.stringify(c)).sort();
  return JSON.stringify([s.t, s.w, s.d, iso, colo, gs, s.g, s.sec]);
}

// ———————————————————————————————————————— fast canonical 64-bit hash & typed clone

let _rh1 = 0;
let _rh2 = 0;
function rmix(x: number) {
  _rh1 = Math.imul(_rh1 ^ x, 2654435761);
  _rh2 = Math.imul(_rh2 ^ x, 1597334677);
}
function rmixStr(s: string) {
  rmix(s.length);
  for (let i = 0; i < s.length; i++) rmix(s.charCodeAt(i));
}
function rfinish(): [number, number] {
  const a = _rh1;
  const b = _rh2;
  const h1 = (Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)) >>> 0;
  const h2 = (Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)) >>> 0;
  return [h1, h2];
}
function rmixCv(cv: Cv) {
  rmix(cv.v);
  rmix(cv.at);
  rmix(cv.w === null ? -999 : cv.w);
  rmix(cv.v1 === null ? -999 : cv.v1);
  rmix(cv.at1);
  rmix(cv.w1 === null ? -999 : cv.w1);
  rmix(cv.v2 === null ? -999 : cv.v2);
}
function rmixGrant(g: Grant) {
  rmixStr(g.sid);
  rmix(g.slot);
  rmixStr(g.th);
  rmix(g.ep);
  rmix(g.kr);
  rmix(g.seq);
  rmix(g.at);
  rmix(g.conf);
  rmix(g.iat);
  rmix(g.exp);
  rmix(g.cv);
  rmix(g.ver);
  rmix(g.uv);
  rmix(g.org);
  rmix(g.fr);
  rmix(g.rg);
  rmix(g.bad);
  if (g.bd) {
    rmix(1);
    rmix(g.bd.ver);
    rmix(g.bd.uv);
    rmix(g.bd.exp);
    rmix(g.bd.vis);
    rmix(g.bd.era);
  } else rmix(0);
  rmix(g.sl === undefined ? -999 : g.sl);
}
function rmixPageResp(r: PageResp) {
  rmix(1);
  rmix(r.ep);
  rmix(r.kr);
  rmix(r.n);
  rmix(r.closed);
  rmix(r.head);
  rmix(r.at);
  rmix(r.floor);
  if (r.sp) {
    rmix(1);
    rmix(r.sp[0]);
    rmix(r.sp[1]);
  } else rmix(0);
  rmixCv(r.cv);
  rmix(r.rows.length);
  for (let i = 0; i < r.rows.length; i++) {
    rmix(r.rows[i]![0]);
    rmixStr(r.rows[i]![1]);
  }
  rmix(r.mac);
}
function rmixResp(r: Resp) {
  if (r.kind === "p") rmixPageResp(r);
  else if (r.kind === "f") {
    rmix(2);
    rmix(r.ep);
    rmix(r.kr);
    rmix(r.from);
    rmix(r.to);
    rmix(r.keys.length);
    for (let i = 0; i < r.keys.length; i++) rmixStr(r.keys[i]!);
    rmix(r.mac);
  } else if (r.kind === "k") {
    rmix(3);
    rmix(r.kid);
    rmix(r.ep);
    rmix(r.kr);
    rmix(r.seq);
    rmix(r.at);
    rmixPageResp(r.page);
  } else if (r.kind === "kp") {
    rmix(4);
    rmix(r.kid);
    rmix(r.ep);
    rmix(r.kr);
    rmix(r.seq);
    rmix(r.at);
    rmix(r.floor);
  } else rmix(5);
}
function rmixIso(iso: Iso) {
  if (iso.P) {
    rmix(1);
    const P = iso.P;
    rmix(P.ep);
    rmix(P.kr);
    rmix(P.head);
    rmix(P.at);
    rmix(P.floor);
    if (P.sp) {
      rmix(1);
      rmix(P.sp[0]);
      rmix(P.sp[1]);
    } else rmix(0);
    rmixCv(P.cv);
  } else rmix(0);
  rmix(iso.pages.length);
  for (let i = 0; i < iso.pages.length; i++) {
    const c = iso.pages[i]!;
    rmix(c.n);
    rmix(c.closed);
    rmix(c.at);
    rmix(c.rows.length);
    for (let j = 0; j < c.rows.length; j++) {
      rmix(c.rows[j]![0]);
      rmixStr(c.rows[j]![1]);
    }
  }
  if (iso.filt) {
    rmix(1);
    rmix(iso.filt.from);
    rmix(iso.filt.to);
    rmix(iso.filt.keys.length);
    for (let i = 0; i < iso.filt.keys.length; i++) rmixStr(iso.filt.keys[i]!);
  } else rmix(0);
  if (iso.key) {
    rmix(1);
    rmix(iso.key.kid);
    rmix(iso.key.ep);
    rmix(iso.key.seq);
    rmix(iso.key.at);
    rmix(iso.key.p0);
    rmix(iso.key.seen);
  } else rmix(0);
  rmix(iso.q.length);
  for (let i = 0; i < iso.q.length; i++) rmixResp(iso.q[i]!);
}
function hashSub<T>(fn: (x: T) => void, x: T): [number, number] {
  const prev1 = _rh1;
  const prev2 = _rh2;
  _rh1 = 0xdeadbeef;
  _rh2 = 0x41c6ce57;
  fn(x);
  const res = rfinish();
  _rh1 = prev1;
  _rh2 = prev2;
  return res;
}
function mixUnordered<T>(items: T[], fn: (x: T) => void) {
  const n = items.length;
  rmix(n);
  if (n === 0) return;
  if (n === 1) {
    const [a, b] = hashSub(fn, items[0]!);
    rmix(a);
    rmix(b);
    return;
  }
  const hs: Array<[number, number]> = new Array(n);
  for (let i = 0; i < n; i++) hs[i] = hashSub(fn, items[i]!);
  hs.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  for (let i = 0; i < n; i++) {
    rmix(hs[i]![0]);
    rmix(hs[i]![1]);
  }
}
const OP_ID: Record<OpKind, number> = { signOut: 1, userUpdate: 2, org: 3, signIn: 4 };

/** Streaming 64-bit canonical hash of `St`, matching `canon(cfg, s)` equivalence classes without JSON allocation. */
export function hashState(cfg: Config, s: St, sameSkew: boolean): [number, number] {
  _rh1 = 0xdeadbeef;
  _rh2 = 0x41c6ce57;
  rmix(s.t);
  rmix(s.w);
  const d = s.d;
  if (d) {
    rmix(1);
    rmix(d.ss.length);
  for (let i = 0; i < d.ss.length; i++) {
    const x = d.ss[i];
    if (x) {
      rmix(1);
      rmixStr(x.id);
      rmix(x.ver);
      rmix(x.exp);
      rmix(x.org);
      rmix(x.sl === undefined ? -999 : x.sl);
    } else rmix(0);
  }
  rmix(d.gen.length);
  for (let i = 0; i < d.gen.length; i++) rmix(d.gen[i]!);
  rmix(d.uv);
  rmix(d.rows.length);
  for (let i = 0; i < d.rows.length; i++) {
    const r = d.rows[i]!;
    rmix(r.s);
    rmixStr(r.k);
    rmix(r.at);
    rmix(r.c);
  }
  rmix(d.head);
  rmix(d.floor);
  if (d.sp) {
    rmix(1);
    rmix(d.sp.from);
    rmix(d.sp.keys.length);
    for (let i = 0; i < d.sp.keys.length; i++) {
      rmixStr(d.sp.keys[i]![0]);
      rmix(d.sp.keys[i]![1]);
    }
    rmix(d.sp.folded.length);
    for (let i = 0; i < d.sp.folded.length; i++) {
      rmix(d.sp.folded[i]![0]);
      rmix(d.sp.folded[i]![1]);
    }
  } else rmix(0);
  rmix(d.ep);
  rmix(d.mode);
  rmix(d.trig);
  rmix(d.zombie);
  rmix(d.keys.length);
  for (let i = 0; i < d.keys.length; i++) {
    rmix(d.keys[i]![0]);
    rmix(d.keys[i]![1]);
  }
  rmix(d.nk);
  rmix(d.kr);
  rmixCv(d.cv);
  if (d.tx) {
    rmix(1);
    rmix(d.tx.h);
    rmix(d.tx.t);
    rmix(OP_ID[d.tx.op]);
    rmix(d.tx.slot);
    rmix(d.tx.seqs.length);
    for (let i = 0; i < d.tx.seqs.length; i++) rmix(d.tx.seqs[i]!);
  } else rmix(0);
  if (d.tk) {
    rmix(1);
    rmix(d.tk.slot);
    rmixStr(d.tk.sid);
    rmix(d.tk.fresh);
    rmix(d.tk.h0);
    rmix(d.tk.at0);
    rmix(d.tk.ph);
    if (d.tk.b) {
      rmix(1);
      const b = d.tk.b;
      rmix(b.ver);
      rmix(b.uv);
      rmix(b.org);
      rmix(b.exp);
      rmix(b.cv);
      rmix(b.jiat);
      rmix(b.sl === undefined ? -999 : b.sl);
    } else rmix(0);
  } else rmix(0);
  rmix(d.held.length);
  for (let i = 0; i < d.held.length; i++) rmixGrant(d.held[i]!);
  rmix(d.vis === undefined ? -999 : d.vis);
  rmix(d.off === undefined ? -999 : d.off);
    rmix(d.bep === undefined ? -999 : d.bep);
  } else rmix(0);
  if (sameSkew) mixUnordered(s.iso, rmixIso);
  else {
    rmix(s.iso.length);
    for (let i = 0; i < s.iso.length; i++) rmixIso(s.iso[i]!);
  }
  mixUnordered(s.colo, rmixResp);
  mixUnordered(s.gs, rmixGrant);
  const g = s.g;
  if (g) {
    rmix(1);
    rmix(g.reg);
  rmix(g.regEnds.length);
  for (let i = 0; i < g.regEnds.length; i++) {
    rmix(g.regEnds[i]![0]);
    rmix(g.regEnds[i]![1]);
  }
  const shKeys = Object.keys(g.sh);
  rmix(shKeys.length);
  for (let i = 0; i < shKeys.length; i++) {
    const k = shKeys[i]!;
    rmixStr(k);
    const arr = g.sh[k]!;
    rmix(arr.length);
    for (let j = 0; j < arr.length; j++) {
      rmix(arr[j]![0]);
      rmix(arr[j]![1]);
    }
  }
  rmix(g.uh.length);
  for (let i = 0; i < g.uh.length; i++) {
    rmix(g.uh[i]![0]);
    rmix(g.uh[i]![1]);
  }
  rmix(g.log.length);
  for (let i = 0; i < g.log.length; i++) {
    rmix(g.log[i]![0]);
    rmixStr(g.log[i]![1]);
    rmix(g.log[i]![2]);
  }
  rmix(g.floors);
  rmix(g.kEnds.length);
  for (let i = 0; i < g.kEnds.length; i++) {
    rmix(g.kEnds[i]![0]);
    rmix(g.kEnds[i]![1]);
  }
  rmix(g.fault);
  rmix(g.pend8.length);
  for (let i = 0; i < g.pend8.length; i++) rmix(g.pend8[i]!);
  rmix(g.rev);
  if (g.sx) {
    rmix(1);
    const sxKeys = Object.keys(g.sx);
    rmix(sxKeys.length);
    for (let i = 0; i < sxKeys.length; i++) {
      const k = sxKeys[i]!;
      rmixStr(k);
      const arr = g.sx[k]!;
      rmix(arr.length);
      for (let j = 0; j < arr.length; j++) {
        rmix(arr[j]![0]);
        rmix(arr[j]![1]);
        rmix(arr[j]![2]);
      }
    }
  } else rmix(0);
  if (g.vh) {
    rmix(1);
    rmix(g.vh.length);
    for (let i = 0; i < g.vh.length; i++) {
      rmix(g.vh[i]![0]);
      rmix(g.vh[i]![1]);
      rmix(g.vh[i]![2]);
    }
  } else rmix(0);
  rmix(g.era === undefined ? -999 : g.era);
    if (g.cvh) {
      rmix(1);
      rmix(g.cvh.length);
      for (let i = 0; i < g.cvh.length; i++) rmixCv(g.cvh[i]!);
    } else rmix(0);
  } else rmix(0);
  const sec = s.sec;
  if (sec) {
    rmix(1);
    rmix(sec.gens.length);
    for (let i = 0; i < sec.gens.length; i++) rmix(sec.gens[i]!);
    if (sec.kr) {
      rmix(1);
      rmix(sec.kr.w);
      rmix(sec.kr.prev);
    } else rmix(0);
    rmix(sec.jw);
    rmix(sec.ph);
    rmix(sec.n);
    rmix(sec.rot);
  } else rmix(0);
  void cfg;
  return rfinish();
}

// ———————————————————————————————————————— the DO

function safePoint(cfg: Config, d: DOS, t: number): { h: number; at: number } {
  if (d.tx) {
    if (has(cfg, 7)) return { h: d.head, at: t };
    if (has(cfg, 17)) return { h: d.tx.h, at: t };
    return { h: d.tx.h, at: d.tx.t };
  }
  return { h: d.head, at: t };
}
const serving = (d: DOS) => d.mode === 1 || d.zombie === 1;

function pageResp(cfg: Config, d: DOS, t: number, want: number): PageResp {
  const sp = safePoint(cfg, d, t);
  const n = Math.max(page(d.floor), Math.min(want, page(sp.h)));
  const rows = d.rows.filter((r) => r.c && page(r.s) === n && r.s <= sp.h).map((r): [number, string] => [r.s, r.k]);
  return { kind: "p", ep: d.ep, kr: d.kr, n, closed: sp.h >= (n + 1) * PS - 1 ? 1 : 0, head: sp.h, at: sp.at, floor: d.floor, sp: d.sp ? [d.sp.from, d.floor] : null, cv: d.cv, rows, mac: 1 };
}
function filterResp(d: DOS): FilterResp | null {
  if (!d.sp) return null;
  return { kind: "f", ep: d.ep, kr: d.kr, from: d.sp.from, to: d.floor, keys: d.sp.keys.map((k) => k[0]).sort(), mac: 1 };
}
const liveKid = (d: DOS) => Math.max(...d.keys.filter((k) => k[1] < 0).map((k) => k[0]));
function keyResp(cfg: Config, d: DOS, t: number): KeyResp {
  const sp = safePoint(cfg, d, t);
  return { kind: "k", kid: liveKid(d), ep: d.ep, kr: d.kr, seq: sp.h, at: sp.at, page: pageResp(cfg, d, t, page(sp.h)) };
}
/** `signingKey()`'s first step: the safe point (with the floor it was read under), then the key. */
function keyPoint(cfg: Config, d: DOS, t: number): KeyPoint {
  const sp = safePoint(cfg, d, t);
  return { kind: "kp", kid: liveKid(d), ep: d.ep, kr: d.kr, seq: sp.h, at: sp.at, floor: d.floor };
}
/**
 * Its second step, on the feed queue after whatever ran meanwhile (a prune): a point whose floor or epoch moved is
 * stale and the call starts over, reading a new point (b2, B1). Bug 36: the page built from the stale point, as the
 * first b2 code did: `page(head)` below the new floor, its rows pruned, signed closed and empty.
 */
function keyFinish(cfg: Config, d: DOS, t: number, kp: KeyPoint): Resp {
  if (!serving(d)) return { kind: "off" };
  if (has(cfg, 36)) {
    const n = Math.max(page(kp.floor), page(kp.seq));
    const rows = d.rows.filter((r) => r.c && page(r.s) === n && r.s <= kp.seq).map((r): [number, string] => [r.s, r.k]);
    const pg: PageResp = { kind: "p", ep: kp.ep, kr: kp.kr, n, closed: kp.seq >= (n + 1) * PS - 1 ? 1 : 0, head: kp.seq, at: kp.at, floor: kp.floor, sp: d.sp ? [d.sp.from, kp.floor] : null, cv: d.cv, rows, mac: 1 };
    return { kind: "k", kid: kp.kid, ep: kp.ep, kr: kp.kr, seq: kp.seq, at: kp.at, page: pg };
  }
  if (d.floor !== kp.floor || d.ep !== kp.ep) return keyResp(cfg, d, t);
  const pg = pageResp(cfg, d, t, page(kp.seq));
  return { kind: "k", kid: kp.kid, ep: kp.ep, kr: kp.kr, seq: kp.seq, at: kp.at, page: { ...pg, head: kp.seq, at: kp.at, n: page(kp.seq), closed: kp.seq >= (page(kp.seq) + 1) * PS - 1 ? 1 : 0, rows: pg.rows.filter((r) => r[0] <= kp.seq) } };
}

/** A feed row through the triggers (none when they are gone), with the fold trigger on a page's first row. */
function addRow(cfg: Config, s: St, k: string, committed: boolean): number | null {
  const d = s.d;
  if (!d.trig) return null;
  const seq = ++d.head;
  d.rows.push({ s: seq, k, at: s.t, c: committed ? 1 : 0 });
  if (committed) commitRow(s, seq, k);
  if (seq % PS === 0) fold(cfg, s, page(seq));
  return seq;
}
function commitRow(s: St, seq: number, k: string) {
  s.g.log.push([seq, k, s.t]);
  const i = s.g.pend8.indexOf(seq);
  if (i >= 0) throw new Violation("I8", `row ${k} (seq ${seq}) committed below the head of a snapshot already used without it`);
}
function fold(cfg: Config, s: St, n: number) {
  const d = s.d;
  const keepFrom = n - WIN + 1;
  if (page(d.floor) >= keepFrom) return;
  const oldFloor = d.floor;
  const out = d.rows.filter((r) => page(r.s) < keepFrom);
  d.rows = d.rows.filter((r) => page(r.s) >= keepFrom);
  d.floor = keepFrom * PS;
  if (has(cfg, 16)) {
    if (!d.sp) d.sp = { from: oldFloor, keys: [], folded: [] };
    return;
  }
  const sp = d.sp ?? { from: oldFloor, keys: [], folded: [] };
  for (let p = page(oldFloor); p < keepFrom; p++) {
    const rows = out.filter((r) => page(r.s) === p);
    if (!rows.length) continue;
    for (const r of rows) {
      const i = sp.keys.findIndex((x) => x[0] === r.k);
      if (i >= 0) sp.keys[i] = [r.k, Math.max(sp.keys[i]![1], r.s)];
      else sp.keys.push([r.k, r.s]);
    }
    sp.folded.push([p, Math.max(...rows.map((r) => r.at))]);
  }
  while (sp.folded.length > CAP) sp.folded.shift();
  if (sp.folded.length) sp.from = Math.max(sp.from, sp.folded[0]![0] * PS);
  sp.keys = sp.keys.filter((x) => x[1] >= sp.from).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  d.sp = sp;
}

function prune(cfg: Config, s: St) {
  const d = s.d;
  const cutoff = s.t - RET;
  if (d.sp) {
    let removed = 0;
    while (d.sp.folded.length && removed < PRUNE_LIMIT && d.sp.folded[0]![1] < cutoff) {
      d.sp.folded.shift();
      removed++;
    }
    if (!d.sp.folded.length) d.sp = null;
    else {
      const from = d.sp.folded[0]![0] * PS;
      d.sp.from = from;
      d.sp.keys = d.sp.keys.filter((x) => x[1] >= from);
    }
  }
  if (d.sp && !has(cfg, 32)) return;
  const committed = d.rows.filter((r) => r.c).sort((a, b) => a.s - b.s);
  if (has(cfg, 8)) {
    d.rows = d.rows.filter((r) => !r.c || r.at >= cutoff);
    const first = d.rows.filter((r) => r.c).sort((a, b) => a.s - b.s)[0];
    d.floor = Math.max(d.floor, first ? first.s : d.floor);
    return;
  }
  const recent = committed.find((r) => r.at >= cutoff);
  const hp = page(d.head);
  let m = recent ? Math.min(page(recent.s), hp) : hp;
  if (has(cfg, 28) && !recent) m = hp + 1;
  if (m * PS <= d.floor) return;
  d.rows = d.rows.filter((r) => r.s >= m * PS);
  d.floor = Math.min(m, hp) * PS;
}

function changeSess(s: St, slot: number, f: (x: Sess) => Sess | null) {
  const cur = s.d.ss[slot]!;
  const next = f(cur);
  s.d.ss[slot] = next;
  (s.g.sh[cur.id] ??= []).push([s.t, next ? next.ver : -1]);
}

/** A serialized write, or the commit of an interleaved one (its rows already allocated). */
function applyOp(cfg: Config, s: St, op: OpKind | "shorten" | "slide" | "noise" | "rotate" | "emergency", slot: number, seqs?: number[]) {
  const d = s.d;
  const row = (k: string) => {
    if (seqs) return;
    addRow(cfg, s, k, true);
  };
  switch (op) {
    case "signOut": {
      const id = d.ss[slot]!.id;
      row(`s:${id}`);
      changeSess(s, slot, () => null);
      break;
    }
    case "org":
      row(`s:${d.ss[slot]!.id}`);
      changeSess(s, slot, (x) => ({ ...x, org: x.org + 1, ver: x.ver + 1 }));
      break;
    case "shorten":
      if (!has(cfg, 11)) row(`s:${d.ss[slot]!.id}`);
      changeSess(s, slot, (x) => ({ ...x, exp: shortenedExp(s.t), ver: x.ver + 1 }));
      break;
    case "slide":
      d.ss[slot] = { ...d.ss[slot]!, exp: BIG + s.t };
      break;
    case "userUpdate":
      row("u:u");
      d.uv++;
      s.g.uh.push([s.t, d.uv]);
      break;
    case "noise":
      row("u:x");
      break;
    case "signIn": {
      const id = `${slot}.${d.gen[slot]!++}`;
      d.ss[slot] = { id, ver: 0, exp: BIG, org: 0 };
      s.g.sh[id] = [[s.t, 0]];
      break;
    }
    case "rotate":
    case "emergency": {
      // Seeded fault 35: an emergency deletion with no retirement before it (no `k:` row in its commit).
      for (const k of d.keys) {
        if (k[1] < 0 && !(op === "emergency" && has(cfg, 35))) {
          row(`k:${k[0]}`);
          k[1] = s.t;
          s.g.kEnds.push([k[0], s.t]);
        }
      }
      if (op === "emergency") {
        for (const k of d.keys) {
          row(`kx:${k[0]}`);
          // A key retired earlier (or just above) already has its end; one the faulty emergency did not retire ends here.
          if (!s.g.kEnds.some((e) => e[0] === k[0])) s.g.kEnds.push([k[0], s.t]);
        }
        d.keys = [];
        // Seeded fault 34: the emergency rotation keeps the grant key (and so the spill, whose bits are under its `Kf`).
        if (!has(cfg, 34)) {
          d.kr++;
          d.sp = null;
        }
      }
      d.keys.push([d.nk++, -1]);
      break;
    }
  }
}

function crash(s: St) {
  const d = s.d;
  if (d.tx) {
    const lost = new Set(d.tx.seqs);
    d.rows = d.rows.filter((r) => !lost.has(r.s));
    const committedMax = Math.max(0, ...d.rows.filter((r) => r.c).map((r) => r.s));
    d.head = Math.max(d.tx.h, committedMax);
    s.g.pend8 = s.g.pend8.filter((x) => !lost.has(x));
    d.tx = null;
  }
  d.tk = null;
  d.held = [];
  for (const g of s.gs) if (g.bad === 3) g.bad = 2;
  s.g.fault = 1;
}

function boot(cfg: Config, s: St, kind: Boot) {
  const d = s.d;
  crash(s);
  /** `ended`: the old regime already ended (a mode-off boot dropped its epoch): one new epoch, no second end. */
  const gap = (newEp: boolean, ended = false) => {
    if (newEp) {
      if (!ended) {
        s.g.regEnds.push([d.ep, s.t]);
        s.g.reg++;
      }
      d.ep++;
      d.rows = [];
      d.head = 0;
      d.floor = 0;
      d.sp = null;
      s.g.log = [];
      s.g.pend8 = [];
      s.g.floors = 0;
    }
    d.mode = 1;
    d.trig = 1;
    d.zombie = 0;
  };
  switch (kind) {
    case "recreate":
      if (d.mode === 1 && has(cfg, 15)) d.ep++;
      break;
    case "off":
      if (d.mode === 0) return;
      if (has(cfg, 13)) {
        // Triggers dropped, the feed still served under the old epoch.
        d.trig = 0;
        d.zombie = 1;
        d.mode = 0;
        s.g.regEnds.push([d.ep, s.t]);
        s.g.reg++;
        return;
      }
      s.g.regEnds.push([d.ep, s.t]);
      s.g.reg++;
      d.mode = 0;
      d.trig = 0;
      d.rows = [];
      d.sp = null;
      d.ep = -d.ep;
      break;
    case "preKeep":
      if (d.mode !== 1) return;
      d.mode = 2;
      break;
    case "preRebuild":
      if (d.mode !== 1) return;
      d.mode = 2;
      d.trig = 0;
      break;
    case "on":
      if (d.mode === 1) return;
      // A real gap: the epoch gone (mode off) or a trigger missing (a rebuild by a pre-feed release).
      // After a mode-off boot (D-b8: the epoch dropped, its regime ended there) the boot finds no epoch: one new one.
      if (d.ep < 0) {
        d.ep = -d.ep;
        gap(true, true);
      } else gap(!d.trig && !has(cfg, 12));
      break;
    case "cov":
      if (d.mode !== 1) return;
      gap(true);
      break;
  }
}

/** `get-session`: a new claims-version record, the one it replaces kept for I2 (`cvh`). */
function record(s: St, next: Cv) {
  s.g.cvh?.push(s.d.cv);
  s.d.cv = next;
}

function bump(s: St) {
  const d = s.d;
  const c = d.cv;
  d.cv = { v: c.v + 1, at: s.t, w: ROLLOUT, v1: c.v, at1: c.at, w1: c.w, v2: c.v1 };
}

/**
 * `get-session`: a boot whose output config hides a name. Q12 on: `bv` changes, so the claims version, with W = 0
 * (G11). Q12 off at the DO: the version has no suffix, so it is unchanged and nothing is recorded (`q12` on decides).
 */
function hide(cfg: Config, s: St) {
  const d = s.d;
  const c = d.cv;
  d.vis = d.vis! + 1;
  if (d.off) return;
  record(s, { v: sfx(d.vis, d.bep!), at: s.t, w: has(cfg, 41) ? HIDE_BUG_W : 0, v1: c.v, at1: c.at, w1: c.w, v2: c.v1 });
  s.g.vh!.push([s.t, d.vis, s.g.era!]);
}

/**
 * `get-session`: a boot that turns Q12's effective state at the DO off or back on (D-70). Off: the version loses its
 * suffix (bug 44 keeps it: B2), W null, and no body is served under a `BARE` snapshot (the Worker's rule). On, while
 * grants with a body from before it was off can still pass check 7 (the last suffixed record's: `cv1` of the off
 * record until its window closes): a new epoch in the suffix, so their version is no longer current, and W = 0 (bug 42
 * does neither: the toggle rule first, B1). Otherwise W null: no older body exists.
 */
function q12(cfg: Config, s: St) {
  const d = s.d;
  const c = d.cv;
  if (!d.off) {
    d.off = 1;
    s.g.vh!.push([s.t, -1, s.g.era!]);
    if (has(cfg, 44)) return;
    record(s, { v: BARE, at: s.t, w: null, v1: c.v, at1: c.at, w1: c.w, v2: c.v1 });
    return;
  }
  d.off = 0;
  s.g.era! += 1;
  const priorBodies = suffixed(c.v1) && s.t < c.at + Math.min(c.w ?? Infinity, R) && !has(cfg, 42);
  if (priorBodies) d.bep! += 1;
  const v = sfx(d.vis!, d.bep!);
  if (c.v !== v) record(s, { v, at: s.t, w: priorBodies ? 0 : null, v1: c.v, at1: c.at, w1: c.w, v2: c.v1 });
  s.g.vh!.push([s.t, d.vis!, s.g.era!]);
}

/**
 * The entries of a history (`[t, value, ...]`, by time) that hold at DO time `tau`: each from its time to the next one's,
 * both ends included, as `ivOf` reads them (a change and the value it replaced both hold at its tick).
 */
function holding<T extends [number, ...number[]]>(h: T[] | undefined, tau: number): T[] {
  const out: T[] = [];
  const xs = h ?? [];
  for (let k = 0; k < xs.length; k++) if (xs[k]![0] <= tau && (k + 1 === xs.length || xs[k + 1]![0] >= tau)) out.push(xs[k]!);
  return out;
}

/**
 * I17 (body bound): a Worker `/get-session` 200 at DO time `t` carries rows equal to the DO's answer at some DO time
 * τ ≥ t − B (the session's and user's versions, and the `expiresAt` the DO would answer then: slid once due), and no
 * name outside the visible names in force at some τ ≥ t − B.
 */
function checkBody(s: St, g: Grant, t: number) {
  const b = g.bd!;
  let rows = false;
  let names = false;
  for (let tau = Math.max(0, t - B); tau <= t; tau++) {
    const ver = holding(s.g.sh[g.sid], tau).some((e) => e[1] === b.ver);
    const uv = holding(s.g.uh, tau).some((e) => e[1] === b.uv);
    const exp = holding(s.g.sx![g.sid], tau).some((e) => (tau >= e[2] ? tau + EXPIN : e[1]) === b.exp);
    if (ver && uv && exp) rows = true;
    if (holding(s.g.vh, tau).some((e) => e[1] === b.vis && e[2] === b.era)) names = true;
  }
  if (!rows) throw new Violation("I17", `Worker /get-session at ${t} for ${g.sid} answered rows (ver ${b.ver}, uv ${b.uv}, expiresAt ${b.exp}) the DO did not hold after ${t - B}`);
  if (!names) throw new Violation("I17", `Worker /get-session at ${t} for ${g.sid} answered visible names ${b.vis} of Q12 era ${b.era}, not in force after ${t - B}`);
}

// ———————————————————————————————————————— invariants at a mint

const ivOf = (h: Array<[number, number]> | undefined, v: number): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  if (!h) return out;
  for (let i = 0; i < h.length; i++) if (h[i]![1] === v) out.push([h[i]![0], i + 1 < h.length ? h[i + 1]![0] : Infinity]);
  return out;
};
/** `versionOk` against the record in force at `tau`: the current one, or one `hide`/`q12` superseded at or after `tau`. */
function cvOk(s: St, gcv: number, tau: number, slot: number): boolean {
  const recs = s.g.cvh ? [...s.g.cvh, s.d.cv] : [s.d.cv];
  for (let k = 0; k < recs.length; k++) if ((k + 1 === recs.length || recs[k + 1]!.at >= tau) && versionOk(recs[k]!, gcv, tau, slot)) return true;
  return false;
}
function versionOk(cv: Cv, gcv: number, tau: number, slot: number): boolean {
  if (gcv === cv.v && tau >= cv.at) return true;
  if (cv.v1 !== null && gcv === cv.v1 && tau <= cv.at) return true;
  // An older version is valid only before its turn (§2.3 check 7: `now < turn`).
  if (cv.v1 !== null && gcv === cv.v1) return tau < turn(cv.at, cv.w, slot);
  if (cv.v2 !== null && gcv === cv.v2) return tau <= cv.at1 || (tau < turn(cv.at1, cv.w1, slot) && (tau < cv.at || tau < turn(cv.at, cv.w, slot)));
  return false;
}
/** I1, I2, I3, I4 for a token minted at DO time `t` from `b` (the session and user state it was established from). */
function checkToken(s: St, sid: string, slot: number, b: { ver: number; uv: number; cv: number }, iat: number, t: number, who: string) {
  const sess = s.d.ss.find((x) => x?.id === sid) ?? null;
  if (sess && sess.exp <= t) throw new Violation("I4", `${who} minted at ${t} for ${sid}, expired at ${sess.exp}`);
  const lo = t - B;
  let found = false;
  let valuesFound = false;
  for (const [a1, e1] of ivOf(s.g.sh[sid], b.ver)) {
    for (const [a2, e2] of ivOf(s.g.uh, b.uv)) {
      const from = Math.max(lo, a1, a2);
      const to = Math.min(t, e1, e2);
      if (from > to) continue;
      valuesFound = true;
      for (let tau = from; tau <= to; tau++) if (cvOk(s, b.cv, tau, slot)) found = true;
    }
  }
  if (!valuesFound) throw new Violation("I1", `${who} minted at ${t} for ${sid} from a state superseded more than B earlier (ver ${b.ver}, uv ${b.uv})`);
  if (!found) throw new Violation("I2", `${who} minted at ${t} for ${sid} with claims version ${b.cv} past its turn`);
  const h = s.g.sh[sid];
  const end = h?.find((e) => e[1] === -1);
  if (end && !sess && iat * U > end[0] - S) throw new Violation("I3", `${who} minted at ${t} for ${sid} with iat ${iat} after its end at ${end[0]}`);
}

// ———————————————————————————————————————— the Worker

function adopt(cfg: Config, s: St, i: number, r: Resp, now: number) {
  const iso = s.iso[i]!;
  if (r.kind === "off") {
    if (has(cfg, 14) && iso.P) iso.P.at = now;
    return;
  }
  if (r.kind === "kp") return;
  if ("mac" in r && !r.mac && !has(cfg, 37)) return;
  if (r.kind === "f") {
    if (iso.P && r.ep === iso.P.ep && r.kr === iso.P.kr) iso.filt = { from: r.from, to: r.to, keys: r.keys };
    return;
  }
  if (r.kind === "k") {
    iso.key = { kid: r.kid, ep: r.ep, seq: r.seq, at: r.at, p0: r.at, seen: 0 };
    adopt(cfg, s, i, r.page, now);
    return;
  }
  const containsHead = r.n === page(r.head);
  const other = iso.P && (r.ep !== iso.P.ep || r.kr !== iso.P.kr);
  if (other && !containsHead) return;
  if (!iso.P || other) {
    if (!containsHead && !has(cfg, 23)) return;
    iso.pages = [];
    iso.filt = null;
  }
  const ex = iso.pages.findIndex((c) => c.n === r.n);
  const copy: Copy = { n: r.n, closed: r.closed, rows: r.rows, at: r.at };
  if (ex < 0) iso.pages.push(copy);
  else if (!iso.pages[ex]!.closed && (r.closed || r.at >= iso.pages[ex]!.at)) iso.pages[ex] = copy;
  iso.pages.sort((a, b) => a.n - b.n);
  if ((containsHead || has(cfg, 23)) && (!iso.P || other || r.at > iso.P.at || (r.at === iso.P.at && r.head > iso.P.head))) {
    iso.P = { ep: r.ep, kr: r.kr, head: r.head, at: r.at, floor: r.floor, sp: r.sp, cv: r.cv };
    const k = iso.key;
    if (k && k.ep === r.ep && !s.g.log.some((x) => x[1] === `k:${k.kid}` && x[0] <= r.head)) k.p0 = Math.max(k.p0, r.at);
    iso.pages = iso.pages.filter((c) => c.n <= page(r.head));
  }
}

type Cover = { ok: true; rows: Array<[number, string]>; spill: string[] | null; inline: boolean } | { ok: false; why: string };
/** Rows of P in (from, P.head], fetching what is missing (a waiting request, D-b11/D-b20). */
function cover(cfg: Config, s: St, i: number, from: number, now: number, keyCheck: boolean): Cover {
  const iso = s.iso[i]!;
  const P = iso.P!;
  const rows: Array<[number, string]> = [];
  const lo = Math.max(from, P.floor);
  for (let n = page(lo); n <= page(P.head); n++) {
    let c = iso.pages.find((x) => x.n === n);
    const need = n < page(P.head) ? (x: Copy | undefined) => !!x && (!!x.closed || has(cfg, 18)) : (x: Copy | undefined) => !!x || has(cfg, 23);
    if (!need(c) && !(n < page(P.head) && has(cfg, 24))) {
      if (!serving(s.d)) return { ok: false, why: "feed-floor" };
      adopt(cfg, s, i, pageResp(cfg, s.d, s.t, n), now);
      c = iso.pages.find((x) => x.n === n);
      if (!need(c) || s.iso[i]!.P !== P) return { ok: false, why: "feed-floor" };
    }
    for (const r of c?.rows ?? []) if (r[0] > from && r[0] <= P.head) rows.push(r);
  }
  let spill: string[] | null = null;
  if (from < P.floor) {
    if (!P.sp || from < P.sp[0]) return { ok: false, why: "feed-floor" };
    if (keyCheck && has(cfg, 19)) return { ok: true, rows, spill: [], inline: false };
    const match = (f: Iso["filt"]) => !!f && (has(cfg, 22) || (f.from === P.sp![0] && f.to === P.sp![1]));
    if (!match(iso.filt)) {
      const f = filterResp(s.d);
      if (f && serving(s.d)) adopt(cfg, s, i, f, now);
      if (!match(iso.filt)) return { ok: false, why: "feed-floor" };
    }
    spill = iso.filt!.keys;
  }
  return { ok: true, rows, spill, inline: false };
}

function keyUsable(cfg: Config, s: St, i: number, now: number): boolean {
  const iso = s.iso[i]!;
  const k = iso.key;
  const P = iso.P!;
  if (!k || k.ep !== P.ep) return false;
  let keys: string[];
  if (k.seq > P.head) {
    if (now - k.at > A) return false;
    keys = [];
  } else {
    const c = cover(cfg, s, i, k.seq, now, true);
    if (!c.ok) return false;
    keys = [...c.rows.map((r) => r[1]), ...(c.spill ?? [])];
  }
  if (!has(cfg, 5) && keys.includes(`kx:${k.kid}`)) return false;
  if (keys.includes(`k:${k.kid}`)) {
    if (has(cfg, 30) && !k.seen) {
      k.seen = 1;
      k.p0 = now;
    }
    return now - k.p0 <= A;
  }
  return true;
}

/** A waiting request's snapshot fetch: `signingKey()` for an isolate without a key (§4.1), else the open page (§3.4). */
function snapshotResp(cfg: Config, s: St, i: number): Resp {
  const iso = s.iso[i]!;
  return iso.key && iso.P && iso.P.kr === s.d.kr ? pageResp(cfg, s.d, s.t, page(safePoint(cfg, s.d, s.t).h)) : keyResp(cfg, s.d, s.t);
}

export type Outcome = { minted: false; why: string } | { minted: true; iat: number; grant: Grant };

/** A Worker refresh of grant `gi` in isolate `i` (all checks of §2.3 in one step). */
export function workerRefresh(cfg: Config, s: St, i: number, g: Grant, fresh: boolean, gs = false): Outcome {
  const now = s.t + cfg.skews[i]!;
  const iso = s.iso[i]!;
  const fb = (why: string): Outcome => ({ minted: false, why });
  if (fresh && !has(cfg, 20)) return fb("client-fresh");
  if (g.bad === 1 && !has(cfg, 9)) return fb("bad-grant");
  if (!(g.exp > now + S)) return fb("expired");
  // Check 5's slide (`get-session`): due once `slide ≤ now + S`; bug 40 serves it.
  if (g.sl !== undefined && !(g.sl > now + S) && !has(cfg, 40)) return fb("slide-due");
  if (gs && !g.bd) return fb("no-body");
  if (now - g.conf > R) return fb("reconfirm");
  // A cold or stale snapshot, or a grant under a kid the isolate does not know: wait for the refresh.
  if (!iso.P || (now - iso.P.at > A && !has(cfg, 4)) || g.kr !== iso.P.kr || g.ep !== iso.P.ep) {
    if (!serving(s.d)) {
      adopt(cfg, s, i, { kind: "off" }, now);
      if (!has(cfg, 14)) return fb("do-disabled");
    } else adopt(cfg, s, i, snapshotResp(cfg, s, i), now);
  }
  let P = iso.P;
  if (!P || P.ep !== g.ep || P.kr !== g.kr) return fb("feed-epoch");
  if (now - P.at < -S || (now - P.at > A && !has(cfg, 4))) return fb("feed-stale");
  let E: { h: number; at: number };
  let rows: Array<[number, string]> = [];
  let spill: string[] | null = null;
  if (g.seq > P.head) E = { h: g.seq, at: g.at };
  else {
    let c = cover(cfg, s, i, g.seq, now, false);
    // A page the snapshot needs is gone from the DO (folded or pruned since): the request waits for a new snapshot.
    if (!c.ok && serving(s.d)) {
      adopt(cfg, s, i, snapshotResp(cfg, s, i), now);
      const f = filterResp(s.d);
      if (f) adopt(cfg, s, i, f, now);
      P = iso.P!;
      if (P.ep !== g.ep || P.kr !== g.kr) return fb("feed-epoch");
      c = g.seq > P.head ? { ok: true, rows: [], spill: null, inline: true } : cover(cfg, s, i, g.seq, now, false);
    }
    if (!c.ok) return fb(c.why);
    rows = c.rows;
    spill = c.spill;
    E = g.seq > P.head ? { h: g.seq, at: g.at } : { h: P.head, at: Math.max(g.at, P.at) };
  }
  if (now - E.at > A && !has(cfg, 4)) return fb("feed-stale");
  if (!has(cfg, 27)) {
    const cv = P.cv;
    const pass =
      g.cv === cv.v ||
      (g.cv === cv.v1 && now < turn(cv.at, cv.w, g.slot)) ||
      (g.cv === cv.v2 && (has(cfg, 33) || now < turn(cv.at1, cv.w1, g.slot)) && now < turn(cv.at, cv.w, g.slot));
    if (!pass) return fb("claims-version");
  }
  // `get-session`: no body is served under a snapshot whose claims version has no suffix (Q12 off at the DO); bug 43
  // serves it.
  if (gs && P.cv.v === BARE && !has(cfg, 43)) return fb("no-body");
  const watch = has(cfg, 1) ? [`s:${g.sid}`] : [`s:${g.sid}`, "u:u"];
  // Check 8; bug 38 skips it on `/get-session`.
  if (!(gs && has(cfg, 38))) {
    if (rows.some((r) => watch.includes(r[1]))) return fb("invalidated");
    if (spill && spill.some((k) => watch.includes(k))) return fb("spilled");
  }
  const iat = has(cfg, 2) ? Math.floor(now / U) : has(cfg, 25) ? Math.ceil((E.at - S) / U) : Math.floor((E.at - S) / U);
  if (iat < g.iat && !has(cfg, 10)) return fb("iat-behind");
  if (!keyUsable(cfg, s, i, now)) {
    if (serving(s.d)) adopt(cfg, s, i, keyResp(cfg, s.d, s.t), now);
    if (!iso.P || iso.P.ep !== P.ep || !keyUsable(cfg, s, i, now)) return fb("no-key");
  }
  // The mint.
  const t = s.t;
  if (g.th !== tokOf(g.sid)) throw new Violation("I5", `Worker minted for ${g.sid} with the token of another session`);
  if (g.bad === 1 || g.bad === 2) throw new Violation("I6", `Worker accepted a grant ${g.bad === 1 ? "the DO never built" : "from an answer whose commit was lost"}`);
  for (const [ep, toff] of s.g.regEnds) if ((ep === P.ep || ep === g.ep) && t > toff + B) throw new Violation("I12", `Worker minted at ${t} under epoch ${ep}, which ended at ${toff}`);
  const kid = iso.key!.kid;
  for (const [k, c] of s.g.kEnds) if (k === kid && t > c + B) throw new Violation("I7", `Worker signed at ${t} with key ${kid}, retired or deleted at ${c}`);
  if (gs) checkBody(s, g, t);
  checkToken(s, g.sid, g.slot, g, iat, t, "Worker");
  const used = new Set([...rows.map((r) => r[0])]);
  const usedKeys = new Set(spill ?? []);
  if (E.h !== g.seq) {
    for (const [seq, k] of s.g.log) {
      if (seq <= g.seq || seq > E.h || used.has(seq)) continue;
      if (seq < P.floor && usedKeys.has(k)) continue;
      throw new Violation("I8", `snapshot used for ${g.sid} (seq ${g.seq} → ${E.h}) lacks committed row ${k} (seq ${seq})`);
    }
    for (const r of s.d.rows) if (!r.c && r.s > g.seq && r.s <= E.h && !used.has(r.s) && !s.g.pend8.includes(r.s)) s.g.pend8.push(r.s);
  }
  if (iat < g.iat) throw new Violation("I9", `Worker iat ${iat} below the grant's ${g.iat}`);
  return { minted: true, iat, grant: { ...g, seq: E.h, at: has(cfg, 29) ? now : E.at, iat } };
}

/**
 * One `refresh` step: isolate `i` refreshes grant `gi` of `s` (a clone of `s0`), keeps the grant it mints, and checks
 * I13 against `s0`. Also what b5's conformance replay runs (test/node/refresh-conformance.test.ts).
 */
export function refreshStep(cfg: Config, s0: St, s: St, i: number, gi: number, gs = false): Outcome {
  const g = s.gs[gi]!;
  const o = workerRefresh(cfg, s, i, g, false, gs);
  if (o.minted) keepGrant(cfg, s, o.grant);
  else if (!gs && mustServe(cfg, s0, i, g)) throw new Violation("I13", `refresh of ${grantLabel(g)} fell back (${o.why}) although nothing changed`);
  return o;
}

/** I13: the conditions under which a refresh must be served by the Worker (fault-free traces). */
function mustServe(cfg: Config, s: St, i: number, g: Grant): boolean {
  if (!cfg.i13 || s.g.fault || cfg.skews.some((k) => k !== 0)) return false;
  const d = s.d;
  const now = s.t;
  if (g.bad || d.mode !== 1 || d.zombie || d.tx || g.rg !== s.g.reg || g.kr !== d.kr) return false;
  if (!d.ss.some((x) => x?.id === g.sid)) return false;
  if (s.g.log.some(([seq, k]) => seq > g.seq && (k === `s:${g.sid}` || k === "u:u"))) return false;
  if (now - g.conf > R || !(g.exp > now + S) || g.cv !== d.cv.v) return false;
  if (g.fr >= 0 && now - g.fr <= A + S) return false;
  if (d.sp ? g.seq < d.sp.from : g.seq < d.floor) return false;
  if (g.seq < d.floor && d.sp?.keys.some((k) => k[0] === `s:${g.sid}` || k[0] === "u:u")) return false;
  void i;
  return true;
}

// ———————————————————————————————————————— steps

type Next = [string, St];
function cloneRecord<T extends readonly number[]>(rec: Record<string, T[]>): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const k in rec) out[k] = rec[k]!.map((t) => [...t] as unknown as T);
  return out;
}
function cloneResp(r: Resp): Resp {
  if (r.kind === "p") {
    return {
      kind: "p",
      ep: r.ep,
      kr: r.kr,
      n: r.n,
      closed: r.closed,
      head: r.head,
      at: r.at,
      floor: r.floor,
      sp: r.sp ? [r.sp[0], r.sp[1]] : null,
      cv: { ...r.cv },
      rows: r.rows.map((x): [number, string] => [x[0], x[1]]),
      mac: r.mac,
    };
  }
  if (r.kind === "f") {
    return { kind: "f", ep: r.ep, kr: r.kr, from: r.from, to: r.to, keys: r.keys.slice(), mac: r.mac };
  }
  if (r.kind === "k") {
    return {
      kind: "k",
      kid: r.kid,
      ep: r.ep,
      kr: r.kr,
      seq: r.seq,
      at: r.at,
      page: cloneResp(r.page) as PageResp,
    };
  }
  if (r.kind === "kp") {
    return { kind: "kp", kid: r.kid, ep: r.ep, kr: r.kr, seq: r.seq, at: r.at, floor: r.floor };
  }
  return { kind: "off" };
}
function clone(s: St): St {
  const d = s.d;
  const g = s.g;
  let d2: DOS;
  if (d) {
    d2 = {
      ss: d.ss.map((x) => (x ? { ...x } : null)),
      gen: d.gen.slice(),
      uv: d.uv,
      rows: d.rows.map((r) => ({ s: r.s, k: r.k, at: r.at, c: r.c })),
      head: d.head,
      floor: d.floor,
      sp: d.sp
        ? {
            from: d.sp.from,
            keys: d.sp.keys.map((k): [string, number] => [k[0], k[1]]),
            folded: d.sp.folded.map((f): [number, number] => [f[0], f[1]]),
          }
        : null,
      ep: d.ep,
      mode: d.mode,
      trig: d.trig,
      zombie: d.zombie,
      keys: d.keys.map((k): [number, number] => [k[0], k[1]]),
      nk: d.nk,
      kr: d.kr,
      cv: { ...d.cv },
      tx: d.tx ? { h: d.tx.h, t: d.tx.t, op: d.tx.op, slot: d.tx.slot, seqs: d.tx.seqs.slice() } : null,
      tk: d.tk ? { slot: d.tk.slot, sid: d.tk.sid, fresh: d.tk.fresh, h0: d.tk.h0, at0: d.tk.at0, ph: d.tk.ph, b: d.tk.b ? { ...d.tk.b } : null } : null,
      held: d.held.map((x) => (x.bd ? { ...x, bd: { ...x.bd } } : { ...x })),
    };
    if (d.vis !== undefined) d2.vis = d.vis;
    if (d.off !== undefined) d2.off = d.off;
    if (d.bep !== undefined) d2.bep = d.bep;
  } else {
    d2 = null as unknown as DOS;
  }
  const iso2: Iso[] = new Array(s.iso.length);
  for (let i = 0; i < s.iso.length; i++) {
    const x = s.iso[i]!;
    iso2[i] = {
      P: x.P
        ? {
            ep: x.P.ep,
            kr: x.P.kr,
            head: x.P.head,
            at: x.P.at,
            floor: x.P.floor,
            sp: x.P.sp ? [x.P.sp[0], x.P.sp[1]] : null,
            cv: { ...x.P.cv },
          }
        : null,
      pages: x.pages.map((c) => ({
        n: c.n,
        closed: c.closed,
        at: c.at,
        rows: c.rows.map((r): [number, string] => [r[0], r[1]]),
      })),
      filt: x.filt ? { from: x.filt.from, to: x.filt.to, keys: x.filt.keys.slice() } : null,
      key: x.key ? { kid: x.key.kid, ep: x.key.ep, seq: x.key.seq, at: x.key.at, p0: x.key.p0, seen: x.key.seen } : null,
      q: x.q.map(cloneResp),
    };
  }
  const gs2: Grant[] = new Array(s.gs.length);
  for (let i = 0; i < s.gs.length; i++) {
    const gr = s.gs[i]!;
    gs2[i] = gr.bd ? { ...gr, bd: { ...gr.bd } } : { ...gr };
  }
  let g2: Ghost;
  if (g) {
    g2 = {
      reg: g.reg,
      regEnds: g.regEnds.map((e): [number, number] => [e[0], e[1]]),
      sh: cloneRecord(g.sh),
      uh: g.uh.map((e): [number, number] => [e[0], e[1]]),
      log: g.log.map((e): [number, string, number] => [e[0], e[1], e[2]]),
      floors: g.floors,
      kEnds: g.kEnds.map((e): [number, number] => [e[0], e[1]]),
      fault: g.fault,
      pend8: g.pend8.slice(),
      rev: g.rev,
    };
    if (g.sx) g2.sx = cloneRecord(g.sx);
    if (g.vh) g2.vh = g.vh.map((e): [number, number, number] => [e[0], e[1], e[2]]);
    if (g.era !== undefined) g2.era = g.era;
    if (g.cvh) g2.cvh = g.cvh.map((c) => ({ ...c }));
  } else {
    g2 = null as unknown as Ghost;
  }
  const sec2: Sec | null = s.sec
    ? {
        gens: s.sec.gens.slice(),
        kr: s.sec.kr ? { w: s.sec.kr.w, prev: s.sec.kr.prev } : null,
        jw: s.sec.jw,
        ph: s.sec.ph,
        n: s.sec.n,
        rot: s.sec.rot,
      }
    : null;
  return { t: s.t, w: s.w, d: d2, iso: iso2, colo: s.colo.map(cloneResp), gs: gs2, g: g2, sec: sec2 };
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function eqGrant(a: Grant, b: Grant): boolean {
  if (
    a.at !== b.at ||
    a.seq !== b.seq ||
    a.conf !== b.conf ||
    a.iat !== b.iat ||
    a.exp !== b.exp ||
    a.ep !== b.ep ||
    a.kr !== b.kr ||
    a.cv !== b.cv ||
    a.ver !== b.ver ||
    a.uv !== b.uv ||
    a.org !== b.org ||
    a.fr !== b.fr ||
    a.rg !== b.rg ||
    a.bad !== b.bad ||
    a.slot !== b.slot ||
    a.sl !== b.sl ||
    a.sid !== b.sid ||
    a.th !== b.th
  )
    return false;
  const ab = a.bd;
  const bb = b.bd;
  if (ab === bb) return true;
  if (!ab || !bb) return false;
  return ab.ver === bb.ver && ab.uv === bb.uv && ab.exp === bb.exp && ab.vis === bb.vis && ab.era === bb.era;
}
/**
 * By `at` (the DO time the grant's snapshot was established at), then `seq`, then the rest (a total order). Not issue
 * order: a Worker-derived grant carries its snapshot's `at`, which can be older than a grant the DO issued earlier.
 */
function byAge(a: Grant, b: Grant): number {
  let c =
    a.at - b.at ||
    a.seq - b.seq ||
    cmpStr(a.sid, b.sid) ||
    a.slot - b.slot ||
    cmpStr(a.th, b.th) ||
    a.ep - b.ep ||
    a.kr - b.kr ||
    a.conf - b.conf ||
    a.iat - b.iat ||
    a.exp - b.exp ||
    a.cv - b.cv ||
    a.ver - b.ver ||
    a.uv - b.uv ||
    a.org - b.org ||
    a.fr - b.fr ||
    a.rg - b.rg ||
    a.bad - b.bad ||
    (a.sl ?? -999) - (b.sl ?? -999);
  if (c !== 0) return c;
  const ab = a.bd;
  const bb = b.bd;
  if (ab === bb) return 0;
  if (!ab) return -1;
  if (!bb) return 1;
  return ab.ver - bb.ver || ab.uv - bb.uv || ab.exp - bb.exp || ab.vis - bb.vis || ab.era - bb.era;
}
/**
 * Adds `g` to `list` (a set: no duplicate), then caps `g`'s session at `maxGrants` (≥ 2): over it, the second oldest
 * goes, so the oldest and the newest stay. The order is the grants' own (`byAge`), never the array's, so the canonical
 * form (grants sorted) loses nothing the cap reads.
 */
function capGrants(cfg: Config, list: Grant[], g: Grant) {
  for (let i = 0; i < list.length; i++) if (eqGrant(list[i]!, g)) return;
  list.push(g);
  const max = cfg.maxGrants ?? 3;
  if (max < 2) throw new Error("maxGrants keeps the oldest and the newest grant: at least 2");
  const mine = list.filter((x) => x.sid === g.sid).sort(byAge);
  if (mine.length > max) list.splice(list.indexOf(mine[1]!), 1);
}
const keepGrant = (cfg: Config, s: St, g: Grant) => capGrants(cfg, s.gs, g);
/** An answer held by the output gate until the open transaction commits: the same rule. */
const holdGrant = (cfg: Config, s: St, g: Grant) => capGrants(cfg, s.d.held, g);

function doGrant(s: St, slot: number, sid: string, h0: number, at0: number, b: Basis, fresh: boolean): Grant {
  const d = s.d;
  return {
    sid,
    slot,
    th: tokOf(sid),
    ep: d.ep,
    kr: d.kr,
    seq: h0,
    at: at0,
    conf: at0,
    iat: fresh ? b.jiat : Math.floor((at0 - S) / U),
    exp: b.exp,
    cv: b.cv,
    ver: b.ver,
    uv: b.uv,
    org: b.org,
    fr: fresh ? s.t : -1,
    rg: s.g.reg,
    bad: 0,
  };
}

/** The DO path's answer: the final check, the DO's own token, and (while it serves the mode) the grant. */
function tokenEnd(cfg: Config, s: St, tk: Tok) {
  const d = s.d;
  const sess = d.ss[tk.slot];
  const alive = !!sess && sess.id === tk.sid;
  if (!alive && !has(cfg, 31)) return;
  const b = tk.b!;
  checkToken(s, tk.sid, tk.slot, b, b.jiat, s.t, "DO");
  if (!serving(d) || d.zombie) return;
  const g = doGrant(s, tk.slot, tk.sid, tk.h0, tk.at0, b, !!tk.fresh);
  if (gsOn(cfg)) {
    // `b` from the rows this answer read; bug 39 keeps the one of the grant the request carried (the newest).
    const prev = s.gs.filter((x) => x.sid === tk.sid).sort(byAge).at(-1);
    // Q12 off at the DO: no body.
    if (!d.off) g.bd = has(cfg, 39) && prev?.bd ? prev.bd : { ver: b.ver, uv: b.uv, exp: b.exp, vis: d.vis!, era: s.g.era! };
    g.sl = b.sl!;
  }
  if (d.tx) holdGrant(cfg, s, g);
  else keepGrant(cfg, s, g);
}
function sessionRead(cfg: Config, s: St, tk: Tok): boolean {
  let sess = s.d.ss[tk.slot];
  if (!sess || sess.id !== tk.sid || sess.exp <= s.t) return false;
  // `get-session`: Better Auth slides a session whose slide is due (`updateSession`: no feed row, `expiresAt` only).
  if (sess.sl !== undefined && s.t >= sess.sl) {
    sess = s.d.ss[tk.slot] = { ...sess, exp: s.t + EXPIN, sl: s.t + (cfg.updateAge ?? UPD) };
    s.g.sx![sess.id]!.push([s.t, sess.exp, sess.sl!]);
  }
  tk.b = { ver: sess.ver, uv: s.d.uv, org: sess.org, exp: sess.exp, cv: s.d.cv.v, jiat: Math.floor(s.t / U), ...(sess.sl !== undefined ? { sl: sess.sl } : {}) };
  return true;
}

function i16(s: St) {
  const d = s.d;
  if (!d.trig && !d.zombie) return;
  if (d.floor < s.g.floors) throw new Violation("I16", `floor moved back from ${s.g.floors} to ${d.floor}`);
  s.g.floors = d.floor;
  const present = new Set(d.rows.map((r) => r.s));
  // Every committed row of the exact pages, from the start of `page(floor)` (a floor inside a page is itself the fault).
  const lo = page(d.floor) * PS;
  for (const [seq, k] of s.g.log) if (seq >= lo && seq <= d.head && !present.has(seq)) throw new Violation("I16", `row ${k} (seq ${seq}) gone from the exact pages [${lo}, ${d.head}]`);
}

export function successors(cfg: Config, s0: St): Next[] {
  if (s0.sec) return secretSteps(cfg, s0);
  const out: Next[] = [];
  const d0 = s0.d;
  const step = (label: string, f: (s: St) => void | false) => {
    const s = clone(s0);
    try {
      if (f(s) === false) return;
      i16(s);
    } catch (e) {
      if (e instanceof Violation) {
        (e as Violation & { label?: string }).label = label;
        throw e;
      }
      throw e;
    }
    out.push([label, s]);
  };
  const canWrite = s0.w < cfg.maxWrites;
  const slots = d0.ss.map((_, i) => i);
  const write = (label: string, f: (s: St) => void) =>
    canWrite &&
    step(label, (s) => {
      s.w++;
      f(s);
    });

  // Time.
  if (!d0.tk) {
    for (const dt of cfg.deltas) {
      if (s0.t + dt > cfg.horizon) continue;
      if (d0.tx && !on(cfg, "crash")) continue;
      step(`tick+${dt}`, (s) => {
        s.t += dt;
        if (s.d.tx) s.g.fault = 1;
      });
    }
  }

  // Writes.
  for (const slot of slots) {
    const sess = d0.ss[slot];
    if (d0.tx?.slot === slot) continue;
    if (sess) {
      if (on(cfg, "signOut")) write(`signOut(${slot})`, (s) => applyOp(cfg, s, "signOut", slot));
      if (on(cfg, "org")) write(`org(${slot})`, (s) => applyOp(cfg, s, "org", slot));
      if (on(cfg, "shorten") && sess.exp > shortenedExp(s0.t)) write(`shorten(${slot})`, (s) => applyOp(cfg, s, "shorten", slot));
      if (on(cfg, "slide")) write(`slide(${slot})`, (s) => applyOp(cfg, s, "slide", slot));
    } else if (on(cfg, "signIn")) write(`signIn(${slot})`, (s) => applyOp(cfg, s, "signIn", slot));
  }
  if (on(cfg, "userUpdate")) write("userUpdate", (s) => applyOp(cfg, s, "userUpdate", 0));
  if (on(cfg, "noise")) write("noise", (s) => applyOp(cfg, s, "noise", 0));
  if (on(cfg, "rotate") && d0.mode === 1) write("rotate", (s) => applyOp(cfg, s, "rotate", 0));
  if (on(cfg, "emergency") && d0.mode === 1) write("emergency", (s) => applyOp(cfg, s, "emergency", 0));
  if (on(cfg, "bump")) write("bump", (s) => (crash(s), (s.g.fault = s0.g.fault), bump(s)));
  // With `q12`: one hide and one off→on per trace (each order of the three), within the facet's bounds.
  const q = on(cfg, "q12");
  if (on(cfg, "hide") && (!q || d0.vis === 0)) write("hide", (s) => (crash(s), (s.g.fault = s0.g.fault), hide(cfg, s)));
  if (q && (d0.off || !s0.g.vh!.some((e) => e[1] === -1))) write(d0.off ? "q12:on" : "q12:off", (s) => (crash(s), (s.g.fault = s0.g.fault), q12(cfg, s)));
  if (on(cfg, "boot")) for (const k of cfg.boots ?? []) write(`boot:${k}`, (s) => (boot(cfg, s, k), (s.g.fault = s0.g.fault)));
  if (on(cfg, "member") && s0.g.rev < 0) step("memberRemoved", (s) => void (s.g.rev = s.t + S));

  // Interleaved transactions: open, other writes meanwhile, commit or crash.
  if (on(cfg, "interleave")) {
    if (!d0.tx && canWrite) {
      for (const slot of slots) {
        const ops: OpKind[] = d0.ss[slot] ? ["signOut", "org"] : ["signIn"];
        for (const op of ops) {
          if (op !== "signIn" && !on(cfg, op)) continue;
          if (op === "signIn" && !on(cfg, "signIn")) continue;
          step(`open:${op}(${slot})`, (s) => {
            s.w++;
            const sp = safePoint(cfg, s.d, s.t);
            const tx: Tx = { h: s.d.head, t: s.t, op, slot, seqs: [] };
            s.d.tx = tx;
            const id = op === "signIn" ? `${slot}.${s.d.gen[slot]}` : s.d.ss[slot]!.id;
            if (op !== "signIn") {
              const seq = addRow(cfg, s, `s:${id}`, false);
              if (seq !== null) tx.seqs.push(seq);
            }
            // The sign-in's own answer carries a grant for the new session: held until the commit (bug 3: not).
            if (op === "signIn") {
              const b: Basis = { ver: 0, uv: s.d.uv, org: 0, exp: BIG, cv: s.d.cv.v, jiat: Math.floor(s.t / U) };
              const g = doGrant(s, slot, id, sp.h, sp.at, b, false);
              if (has(cfg, 3)) keepGrant(cfg, s, { ...g, bad: 3 });
              else holdGrant(cfg, s, g);
            }
          });
        }
      }
    }
    if (d0.tx) {
      step(`commit:${d0.tx.op}(${d0.tx.slot})`, (s) => {
        const tx = s.d.tx!;
        s.d.tx = null;
        for (const r of s.d.rows) if (tx.seqs.includes(r.s)) r.c = 1;
        for (const seq of tx.seqs) commitRow(s, seq, s.d.rows.find((r) => r.s === seq)!.k);
        applyOp(cfg, s, tx.op, tx.slot, tx.seqs);
        for (const g of s.gs) if (g.bad === 3) g.bad = 0;
        for (const g of s.d.held) keepGrant(cfg, s, g);
        s.d.held = [];
      });
    }
  }
  if (on(cfg, "crash") && (d0.tx || d0.tk)) step("crash", (s) => crash(s));

  // The DO path (/token): one step, or the safe point, the session read and the final check as separate steps.
  if (on(cfg, "token") || on(cfg, "tokenSteps")) {
    for (const slot of slots) {
      const sess = d0.ss[slot];
      if (!sess || d0.tk) continue;
      for (const fresh of on(cfg, "fresh") ? [0, 1] : [0]) {
        const tk = (s: St): Tok => {
          const sp = safePoint(cfg, s.d, s.t);
          return { slot, sid: sess.id, fresh, h0: sp.h, at0: sp.at, ph: 1, b: null };
        };
        if (on(cfg, "tokenSteps")) step(`token:begin(${slot}${fresh ? ",fresh" : ""})`, (s) => void (s.d.tk = tk(s)));
        else
          step(`token(${slot}${fresh ? ",fresh" : ""})`, (s) => {
            const t = tk(s);
            if (!sessionRead(cfg, s, t)) return false;
            tokenEnd(cfg, s, t);
          });
      }
    }
    if (d0.tk) {
      const ph = d0.tk.ph;
      if (ph === 1)
        step("token:read", (s) => {
          const t = s.d.tk!;
          if (!sessionRead(cfg, s, t)) s.d.tk = null;
          else {
            t.ph = 2;
          }
        });
      if (ph === 2)
        step("token:end", (s) => {
          const t = s.d.tk!;
          s.d.tk = null;
          if (has(cfg, 6)) {
            const sp = safePoint(cfg, s.d, s.t);
            t.h0 = sp.h;
            t.at0 = sp.at;
          }
          tokenEnd(cfg, s, t);
        });
    }
  }

  // Worker refreshes.
  if (on(cfg, "refresh") && !(cfg.quietTx && d0.tx)) {
    for (let i = 0; i < s0.iso.length; i++) {
      for (let gi = 0; gi < s0.gs.length; gi++) {
        step(`refresh(iso${i}, ${grantLabel(s0.gs[gi]!)})`, (s) => void refreshStep(cfg, s0, s, i, gi));
      }
    }
  }
  if (on(cfg, "gs") && !(cfg.quietTx && d0.tx)) {
    for (let i = 0; i < s0.iso.length; i++) {
      for (let gi = 0; gi < s0.gs.length; gi++) {
        step(`getSession(iso${i}, ${grantLabel(s0.gs[gi]!)})`, (s) => void refreshStep(cfg, s0, s, i, gi, true));
      }
    }
  }
  if (on(cfg, "member") && s0.g.rev >= 0 && s0.t >= s0.g.rev + U) {
    for (let i = 0; i < s0.iso.length; i++) {
      for (let gi = 0; gi < s0.gs.length; gi++) {
        const g0 = s0.gs[gi]!;
        if (!d0.ss.some((x) => x?.id === g0.sid)) continue;
        step(`retry(iso${i}, ${grantLabel(g0)})`, (s) => {
          // A `revoked` refusal retried: with `fresh` (bug 21: without), to the Worker path first.
          const fresh = !has(cfg, 21);
          const g = s.gs[gi]!;
          const o = workerRefresh(cfg, s, i, g, fresh);
          let iat: number;
          if (o.minted) {
            iat = o.iat;
            keepGrant(cfg, s, o.grant);
          } else {
            // The fallback is the modeled DO path itself (its safe point, session read and final check), never a stand-in.
            const sp = safePoint(cfg, s.d, s.t);
            const tk: Tok = { slot: g.slot, sid: g.sid, fresh: fresh ? 1 : 0, h0: sp.h, at0: sp.at, ph: 1, b: null };
            if (!sessionRead(cfg, s, tk)) throw new Violation("I14", `the retry of a live session's revoked token got no token from the DO path`);
            tokenEnd(cfg, s, tk);
            iat = tk.b!.jiat;
          }
          if (iat * U <= s.g.rev) throw new Violation("I14", `the retry's token (iat ${iat}) is refused again by the revocation at ${s.g.rev}`);
        });
      }
    }
  }

  // Isolates fetching in the background, the colo cache, deliveries, RPC failures.
  if (on(cfg, "fetch")) {
    for (let i = 0; i < s0.iso.length; i++) {
      const iso = s0.iso[i]!;
      const now = s0.t + cfg.skews[i]!;
      // A request computes its answer now; with `async` it is delivered by a later step (or lost), else at once.
      if (iso.q.length < 1) {
        const sp = safePoint(cfg, d0, s0.t);
        const req = (label: string, r: () => Resp | null) =>
          step(label, (s) => {
            const x = serving(s.d) ? r() : { kind: "off" as const };
            if (!x) return false;
            if (on(cfg, "async")) s.iso[i]!.q.push(x);
            else {
              adopt(cfg, s, i, x, now);
              if (on(cfg, "colo") && x.kind !== "off" && x.kind !== "k" && x.kind !== "kp") putColo(s, x);
            }
          });
        // With `async`, `signingKey()` runs as its two steps (`keyPage` below builds the page later); else in one.
        req(`fetchKey(iso${i})`, () => (on(cfg, "async") ? keyPoint(cfg, d0, s0.t) : keyResp(cfg, d0, s0.t)));
        for (let n = page(d0.floor); n < page(sp.h); n++) req(`fetchPage(iso${i}, ${n})`, () => pageResp(cfg, d0, s0.t, n));
        if (d0.sp) req(`fetchFilter(iso${i})`, () => filterResp(d0));
      }
      for (let j = 0; j < iso.q.length; j++) {
        if (iso.q[j]!.kind === "kp")
          step(`keyPage(iso${i}, ${j})`, (s) => {
            const q = s.iso[i]!.q;
            q[j] = keyFinish(cfg, s.d, s.t, q[j] as KeyPoint);
          });
        else
          step(`deliver(iso${i}, ${j})`, (s) => {
            const r = s.iso[i]!.q.splice(j, 1)[0]!;
            adopt(cfg, s, i, r, now);
            if (on(cfg, "colo") && r.kind !== "off" && r.kind !== "k" && r.kind !== "kp") putColo(s, r);
          });
        if (on(cfg, "rpcFail"))
          step(`rpcFail(iso${i}, ${j})`, (s) => {
            s.iso[i]!.q.splice(j, 1);
            s.g.fault = 1;
          });
      }
      if (on(cfg, "colo")) for (let j = 0; j < s0.colo.length; j++) step(`coloGet(iso${i}, ${j})`, (s) => adopt(cfg, s, i, s.colo[j]!, now));
    }
  }
  if (on(cfg, "poison") && serving(d0) && !s0.colo.some((c) => "mac" in c && !c.mac))
    step("poison", (s) => putColo(s, { ...pageResp(cfg, s.d, s.t, page(s.d.head)), rows: [], mac: 0 }));
  if (on(cfg, "forge") && slots.length > 1 && !s0.gs.some((g) => g.bad === 1)) {
    const victim = d0.ss[0];
    const thief = d0.ss[1];
    if (victim && thief)
      step("forgeGrant", (s) => {
        const real = s.gs.find((g) => g.sid === victim.id);
        if (!real) return false;
        s.gs.push({ ...real, th: tokOf(thief.id), seq: s.d.head, at: s.t, conf: s.t, bad: 1 });
      });
  }
  if (on(cfg, "prune") && d0.mode === 1) step("prune", (s) => prune(cfg, s));
  return out;
}

function eqCv(a: Cv, b: Cv): boolean {
  return a === b || (a.v === b.v && a.at === b.at && a.w === b.w && a.v1 === b.v1 && a.at1 === b.at1 && a.w1 === b.w1 && a.v2 === b.v2);
}
function eqPageResp(a: PageResp, b: PageResp): boolean {
  if (a === b) return true;
  if (a.ep !== b.ep || a.kr !== b.kr || a.n !== b.n || a.closed !== b.closed || a.head !== b.head || a.at !== b.at || a.floor !== b.floor || a.mac !== b.mac) return false;
  if ((a.sp === null) !== (b.sp === null) || (a.sp && b.sp && (a.sp[0] !== b.sp[0] || a.sp[1] !== b.sp[1]))) return false;
  if (!eqCv(a.cv, b.cv) || a.rows.length !== b.rows.length) return false;
  for (let i = 0; i < a.rows.length; i++) if (a.rows[i]![0] !== b.rows[i]![0] || a.rows[i]![1] !== b.rows[i]![1]) return false;
  return true;
}
function eqResp(a: Resp, b: Resp): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "p") return eqPageResp(a, b as PageResp);
  if (a.kind === "f") {
    const bf = b as FilterResp;
    if (a.ep !== bf.ep || a.kr !== bf.kr || a.from !== bf.from || a.to !== bf.to || a.mac !== bf.mac || a.keys.length !== bf.keys.length) return false;
    for (let i = 0; i < a.keys.length; i++) if (a.keys[i] !== bf.keys[i]) return false;
    return true;
  }
  if (a.kind === "k") {
    const bk = b as KeyResp;
    return a.kid === bk.kid && a.ep === bk.ep && a.kr === bk.kr && a.seq === bk.seq && a.at === bk.at && eqPageResp(a.page, bk.page);
  }
  if (a.kind === "kp") {
    const bkp = b as KeyPoint;
    return a.kid === bkp.kid && a.ep === bkp.ep && a.kr === bkp.kr && a.seq === bkp.seq && a.at === bkp.at && a.floor === bkp.floor;
  }
  return true;
}
function putColo(s: St, r: Resp) {
  for (let i = 0; i < s.colo.length; i++) if (eqResp(s.colo[i]!, r)) return;
  s.colo.push(r);
  if (s.colo.length > 3) s.colo.shift();
}
const grantLabel = (g: Grant) => `${g.sid}@${g.seq}/${g.at}${g.bad ? ` bad${g.bad}` : ""}${g.fr >= 0 ? " fresh" : ""}`;

// ———————————————————————————————————————— secret rotations (I15)

const MAX_ROTATIONS = 3;
function wrappedUnder(x: Sec): number | null {
  const gens: number[] = [];
  if (x.kr) {
    if (x.gens.includes(x.kr.w)) gens.push(x.kr.w);
    else if (x.gens.includes(x.kr.prev)) gens.push(x.kr.prev);
  }
  if (x.gens.includes(x.jw)) gens.push(x.jw);
  return gens.length ? Math.min(...gens) : null;
}
function rewrap(x: Sec) {
  const n = Math.max(...x.gens);
  if (x.kr && x.kr.w < n) x.kr = { w: n, prev: x.kr.w };
}
function secretSteps(cfg: Config, s0: St): Next[] {
  const out: Next[] = [];
  const x0 = s0.sec!;
  const step = (label: string, f: (x: Sec) => void) => {
    const sec: Sec = { gens: x0.gens.slice(), kr: x0.kr ? { w: x0.kr.w, prev: x0.kr.prev } : null, jw: x0.jw, ph: x0.ph, n: x0.n, rot: x0.rot };
    const s: St = { t: s0.t, w: s0.w, d: s0.d, iso: s0.iso, colo: s0.colo, gs: s0.gs, g: s0.g, sec };
    f(sec);
    const x = sec;
    if (x.kr && !x.gens.includes(x.kr.w) && !x.gens.includes(x.kr.prev)) throw Object.assign(new Violation("I15", `Kr wrapped under ${x.kr.w} (prev ${x.kr.prev}), bound ${x.gens.join(",")}`), { label });
    out.push([label, s]);
  };
  if (!x0.kr && x0.rot >= (cfg.krAfter ?? 0)) step("createKr", (x) => void (x.kr = { w: Math.max(...x.gens), prev: Math.max(...x.gens) }));
  if (x0.ph === 0 && x0.rot < MAX_ROTATIONS)
    step("cli:add", (x) => {
      x.n = Math.max(...x.gens) + 1;
      x.gens.push(x.n);
      // The DO boots with the new generation bound: the boot re-wrap (D-b12).
      if (!has(cfg, 26)) rewrap(x);
      x.jw = x.n;
      x.ph = 1;
    });
  if (x0.ph === 1)
    step("cli:rotate", (x) => {
      if (!has(cfg, 26)) rewrap(x);
      x.jw = x.n;
      x.ph = 2;
    });
  if (x0.ph === 2)
    step("cli:confirm", (x) => {
      const w = wrappedUnder(x);
      if (w !== null && w < x.n) throw Object.assign(new Violation("I15", `the CLI cannot confirm generation ${x.n}: wrappedUnder ${w}`), { label: "cli:confirm" });
      x.gens = x.gens.filter((gen) => gen === 0 || gen === x.n || gen === x.n - 1);
      x.ph = 0;
      x.rot++;
    });
  step("boot", (x) => {
    if (!has(cfg, 26)) rewrap(x);
  });
  return out.filter(([, s]) => canonSec(s) !== canonSec(s0));
}
const canonSec = (s: St) => JSON.stringify(s.sec);
