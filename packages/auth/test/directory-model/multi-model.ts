// Model check of the uniqueness directory's multi-key creates (docs/design/auth-sharding.md §5.4, #217 c2): the third
// scenario next to `reservation-model.ts`'s `colo` and `remote`. One row holds two keys, K0 and K1 (a sign-up's email
// and username), whose directory shards D0 and D1 are two other shards. Home A creates a row holding both; home B
// competes for the keys in `bWants` (K1 alone, K0 alone, or both). The per-key protocol is §5.2's, as in
// `reservation-model.ts`; what this model adds is the request that holds several keys at once:
//
//   - the request reserves every key before its transaction, each with its own request id, and each key's exchange
//     retries on its own (`tries` reserve attempts per key);
//   - the transaction commits only when every key's grant is recorded and unfenced; the commit binds every key with its
//     own id, uses every grant, and writes one confirm per key, all in one step;
//   - a request that ends without committing (a conflict on one key, an abort, a fenced grant) fences every grant it
//     holds and cancels each at its directory shard;
//   - a delete releases every key the row holds.
//
// Properties, in every reachable state: per key, U1 (at most one home holds it) and U2 (its holder is named by the
// entry, an active entry's owner is the holder's row); and U4: a row holds every key its create asked for, or none.
// Liveness (the checker's F12 pass): every quiescent state is consistent per key (U3).
//
// Fairness assumed (review A-3): D's check of a due entry (a pending one past its timeout, or a disputed one) may fire
// at any time, whatever other entries are due. The code provides it in `reservations.ts`'s alarm (`CHECK_PAGE`,
// `CHECK_PAGES`, `CHECK_HOMES`): due entries oldest first, the homes asked in parallel, and a home that fails skipped
// for the rest of the round, so a down shard's entries never hide a reachable home's. No home stays down here (a
// crash loses its memory and it answers again at once): the entries of a home that does are checked when it is back.
//
// Run: `bun packages/auth/test/directory-model/multi-model.ts [--seeded | --job <label>]`, one job per heavy-lock
// acquisition (AGENTS.md); CI runs the jobs through `job.ts`.

import { check, formatStats, Violation, type Model, type Step } from "../../../runtime/test/directory-model/checker.ts";

type MsgT = "reserve" | "grant" | "conflict" | "confirm" | "cancel" | "release" | "query" | "held" | "free";
interface Msg { t: MsgT; k: number; h: number; r: number; o?: number }
/** One key's exchange in the current request: reserving, granted, conflicted (may retry), or given up. */
interface Ex { k: number; st: 1 | 2 | 3 | 4; r: number; tries: number }
interface Home {
  /** The binding (request id) per key the committed row holds, 0 for none. */
  row: [number, number];
  rowOwn: number;
  /** 0 idle, 1 reserving, 2 in its transaction. */
  ph: 0 | 1 | 2;
  ex: Ex[];
  own: number;
  att: number;
  creates: number;
  grants: Array<[number, "g" | "f" | "u"]>;
  outbox: Msg[];
}
interface Dir { st: 0 | 1 | 2; home: number; req: number; disputed: boolean; seen: number[]; owner: number }
interface State { dirs: [Dir, Dir]; homes: [Home, Home]; net: Msg[]; losses: number; dups: number; crashes: number }

export type MultiBug =
  | "commit-checks-first-grant" // the commit checks only the first key's grant (U2 or U1)
  | "release-first-key-only" // a delete releases only the first key (liveness: an orphaned entry)
  | "confirm-first-key-only"; // the commit confirms only the first key: D's check activates the other (passes)

export interface MultiBounds { createsA: number; createsB: number; tries: number; losses: number; dups: number; crashes: number; bWants: number[]; por?: boolean }

// Measured with bun on a laptop (c2): 1/1/1 K1 loss 292,478 states (25 s), crash 144,425 (11 s), 1/0/1 all 69,205
// (6 s); 1/1/1 K1 dup 1,682,158 (160 s), 1/1/2 K1 2,262,331 (178 s), 1/1/1 K0K1 1,397,323 (138 s). Two creates per home
// (a delete and a re-create: 2/1/1 K1, 2/0/1 dup, 2/0/2) are over the 3M-state probe budget: unchecked at those bounds.
const NF = { losses: 0, dups: 0, crashes: 0 };
export const MULTI_JOBS: Array<{ label: string; bounds: MultiBounds }> = [
  { label: "multi 1/1/1 K1 loss", bounds: { createsA: 1, createsB: 1, tries: 1, ...NF, losses: 1, bWants: [1] } },
  { label: "multi 1/1/1 K1 crash", bounds: { createsA: 1, createsB: 1, tries: 1, ...NF, crashes: 1, bWants: [1] } },
  { label: "multi 1/0/1 all", bounds: { createsA: 1, createsB: 0, tries: 1, losses: 1, dups: 1, crashes: 1, bWants: [] } },
  { label: "multi 1/1/1 K1 dup", bounds: { createsA: 1, createsB: 1, tries: 1, ...NF, dups: 1, bWants: [1] } },
  { label: "multi 1/1/2 K1", bounds: { createsA: 1, createsB: 1, tries: 2, ...NF, bWants: [1] } },
  { label: "multi 1/1/1 K0K1", bounds: { createsA: 1, createsB: 1, tries: 1, ...NF, bWants: [0, 1] } },
];

const NO_FAULTS = { losses: 0, dups: 0, crashes: 0 };
export const MULTI_SEEDED: Array<{ bug: MultiBug; bounds: MultiBounds; expect: "caught" | "passes"; why?: string }> = [
  { bug: "commit-checks-first-grant", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS, bWants: [1] }, expect: "caught", why: "U" },
  { bug: "release-first-key-only", bounds: { createsA: 1, createsB: 0, tries: 1, ...NO_FAULTS, bWants: [] }, expect: "caught", why: "liveness" },
  { bug: "confirm-first-key-only", bounds: { createsA: 1, createsB: 1, tries: 1, ...NO_FAULTS, bWants: [1] }, expect: "passes" },
];

const A = 0;
const name = (h: number) => (h === A ? "A" : "B");
const reqId = (h: number, n: number) => (h + 1) * 10 + n;
const MSG_TYPES: readonly MsgT[] = ["reserve", "grant", "conflict", "confirm", "cancel", "release", "query", "held", "free"];
const MSG_ID: Record<MsgT, number> = { reserve: 0, grant: 1, conflict: 2, confirm: 3, cancel: 4, release: 5, query: 6, held: 7, free: 8 };
const GRANT_CHARS: readonly ("g" | "f" | "u")[] = ["g", "f", "u"];
const GRANT_ID: Record<"g" | "f" | "u", number> = { g: 0, f: 1, u: 2 };
const UNDEF16 = 0xffff;
const idRename = (l: string) => l;

function cloneDir(d: Dir): Dir {
  return { st: d.st, home: d.home, req: d.req, disputed: d.disputed, seen: d.seen.slice(), owner: d.owner };
}
function cloneHome(h: Home): Home {
  const ex: Ex[] = new Array(h.ex.length);
  for (let i = 0; i < h.ex.length; i++) {
    const e = h.ex[i]!;
    ex[i] = { k: e.k, st: e.st, r: e.r, tries: e.tries };
  }
  return {
    row: [h.row[0], h.row[1]],
    rowOwn: h.rowOwn,
    ph: h.ph,
    ex,
    own: h.own,
    att: h.att,
    creates: h.creates,
    grants: h.grants.slice(),
    outbox: h.outbox.slice(),
  };
}
function clone(s: State): State {
  return {
    dirs: [cloneDir(s.dirs[0]), cloneDir(s.dirs[1])],
    homes: [cloneHome(s.homes[0]), cloneHome(s.homes[1])],
    net: s.net.slice(),
    losses: s.losses,
    dups: s.dups,
    crashes: s.crashes,
  };
}
function cmpMsg(a: Msg, b: Msg): number {
  return MSG_ID[a.t] - MSG_ID[b.t] || a.k - b.k || a.h - b.h || a.r - b.r || (a.o ?? -1) - (b.o ?? -1);
}
function cmpGrant(a: [number, "g" | "f" | "u"], b: [number, "g" | "f" | "u"]): number {
  return a[0] - b[0] || GRANT_ID[a[1]] - GRANT_ID[b[1]];
}
const _encBuf = new Uint8Array(2048);
function encodeState(s: State): Uint8Array {
  let p = 0;
  const u8 = (v: number) => {
    _encBuf[p++] = v & 0xff;
  };
  const u16 = (v: number) => {
    _encBuf[p++] = (v >>> 8) & 0xff;
    _encBuf[p++] = v & 0xff;
  };
  const writeMsgs = (msgs: Msg[]) => {
    const n = msgs.length;
    u8(n);
    if (n === 0) return;
    const arr = n === 1 ? msgs : msgs.slice().sort(cmpMsg);
    for (let i = 0; i < n; i++) {
      const m = arr[i]!;
      u8((MSG_ID[m.t] << 2) | ((m.k & 1) << 1) | (m.h & 1));
      u16(m.r);
      u16(m.o === undefined ? UNDEF16 : m.o);
    }
  };
  for (let di = 0; di < 2; di++) {
    const d = s.dirs[di]!;
    u8((d.st << 2) | (d.home << 1) | (d.disputed ? 1 : 0));
    u16(d.req);
    u16(d.owner);
    u8(d.seen.length);
    for (let i = 0; i < d.seen.length; i++) u16(d.seen[i]!);
  }
  for (let hi = 0; hi < 2; hi++) {
    const h = s.homes[hi]!;
    u16(h.row[0]);
    u16(h.row[1]);
    u16(h.rowOwn);
    u8(h.ph);
    u8(h.ex.length);
    for (let i = 0; i < h.ex.length; i++) {
      const e = h.ex[i]!;
      u8(((e.k & 1) << 3) | (e.st & 7));
      u16(e.r);
      u8(e.tries);
    }
    u16(h.own);
    u8(h.att);
    u8(h.creates);
    const gl = h.grants.length;
    u8(gl);
    if (gl > 0) {
      const gs = gl === 1 ? h.grants : h.grants.slice().sort(cmpGrant);
      for (let i = 0; i < gl; i++) {
        u16(gs[i]![0]);
        u8(GRANT_ID[gs[i]![1]]);
      }
    }
    writeMsgs(h.outbox);
  }
  writeMsgs(s.net);
  u8(s.losses);
  u8(s.dups);
  u8(s.crashes);
  return _encBuf.slice(0, p);
}
function decodeState(b: Uint8Array): State {
  let p = 0;
  const r8 = () => b[p++]!;
  const r16 = () => (b[p++]! << 8) | b[p++]!;
  const readMsgs = (): Msg[] => {
    const n = r8();
    const out: Msg[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const tkh = r8();
      const t = MSG_TYPES[tkh >>> 2]!;
      const k = (tkh >>> 1) & 1;
      const h = tkh & 1;
      const r = r16();
      const ov = r16();
      const m: Msg = { t, k, h, r };
      if (ov !== UNDEF16) m.o = ov;
      out[i] = m;
    }
    return out;
  };
  const readDir = (): Dir => {
    const df = r8();
    const st = (df >>> 2) as 0 | 1 | 2;
    const home = (df >>> 1) & 1;
    const disputed = (df & 1) !== 0;
    const req = r16();
    const owner = r16();
    const sl = r8();
    const seen: number[] = new Array(sl);
    for (let i = 0; i < sl; i++) seen[i] = r16();
    return { st, home, req, disputed, seen, owner };
  };
  const readHome = (): Home => {
    const row0 = r16();
    const row1 = r16();
    const rowOwn = r16();
    const ph = r8() as 0 | 1 | 2;
    const el = r8();
    const ex: Ex[] = new Array(el);
    for (let i = 0; i < el; i++) {
      const ks = r8();
      ex[i] = { k: ks >>> 3, st: (ks & 7) as 1 | 2 | 3 | 4, r: r16(), tries: r8() };
    }
    const own = r16();
    const att = r8();
    const creates = r8();
    const gl = r8();
    const grants: Array<[number, "g" | "f" | "u"]> = new Array(gl);
    for (let i = 0; i < gl; i++) grants[i] = [r16(), GRANT_CHARS[r8()]!];
    const outbox = readMsgs();
    return { row: [row0, row1], rowOwn, ph, ex, own, att, creates, grants, outbox };
  };
  const d0 = readDir();
  const d1 = readDir();
  const h0 = readHome();
  const h1 = readHome();
  const net = readMsgs();
  const losses = r8();
  const dups = r8();
  const crashes = r8();
  return { dirs: [d0, d1], homes: [h0, h1], net, losses, dups, crashes };
}
const grantOf = (h: Home, r: number) => h.grants.find(([x]) => x === r)?.[1];
const setGrant = (h: Home, r: number, g: "g" | "f" | "u") => {
  const i = h.grants.findIndex(([x]) => x === r);
  if (i >= 0) h.grants[i] = [r, g];
  else h.grants.push([r, g]);
};
const msgKey = (m: Msg) => `${m.t}:${m.k}:${m.h}:${m.r}${m.o !== undefined ? `:o${m.o}` : ""}`;
const cleared = (d: Dir): Dir => ({ st: 0, home: 0, req: 0, disputed: false, seen: d.seen, owner: 0 });

export function multiModel(bounds: MultiBounds, bug?: MultiBug): Model<State> {
  const wants = [[0, 1], bounds.bWants];
  const maxCreates = [bounds.createsA, bounds.createsB];

  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    const push = (label: string, actor: string, kind: "progress" | "fault", next: State, chans: readonly string[] = ["*"]) => out.push({ label, actor, chans, kind, next });
    const toH = (h: number) => `to${name(h)}`;

    for (const h of [0, 1]) {
      const me = s.homes[h]!;
      const held = me.row.some((b) => b !== 0);
      const draw = (x: Home) => reqId(h, ++x.att);
      // Start a create: every key reserved before the transaction, each with its own id.
      if (me.ph === 0 && !held && me.creates < maxCreates[h]!) {
        const n = clone(s);
        const x = n.homes[h]!;
        x.creates++;
        x.own = (h + 1) * 100 + x.creates;
        x.ph = 1;
        x.ex = wants[h]!.map((k) => ({ k, st: 1, r: draw(x), tries: 1 }));
        for (const e of x.ex) n.net.push({ t: "reserve", k: e.k, h, r: e.r, o: x.own });
        push(`${name(h)} reserves ${x.ex.map((e) => `K${e.k} r${e.r}`).join(", ")} (create ${x.creates})`, name(h), "progress", n, [...x.ex.map((e) => `toD${e.k}`), `home:${h}`]);
      }
      if (me.ph === 1) {
        me.ex.forEach((e, i) => {
          // Re-send a reserve whose exchange was lost (same id).
          if (e.st === 1 && !s.net.some((m) => m.k === e.k && m.r === e.r && (m.t === "reserve" || m.t === "grant" || m.t === "conflict"))) {
            const n = clone(s);
            n.net.push({ t: "reserve", k: e.k, h, r: e.r, o: me.own });
            push(`${name(h)} re-sends reserve K${e.k} r${e.r}`, name(h), "progress", n, [`toD${e.k}`, toH(h), `home:${h}`]);
          }
          // After a conflict (or a fenced grant): retry this key with a new id, or give up on it.
          if (e.st === 3) {
            const g = clone(s);
            g.homes[h]!.ex[i]!.st = 4;
            push(`${name(h)} gives up K${e.k}`, name(h), "progress", g, [`home:${h}`]);
            if (e.tries < bounds.tries) {
              const n = clone(s);
              const x = n.homes[h]!;
              const y = x.ex[i]!;
              y.tries++;
              y.st = 1;
              y.r = draw(x);
              n.net.push({ t: "reserve", k: y.k, h, r: y.r, o: x.own });
              push(`${name(h)} retries K${y.k} with r${y.r}`, name(h), "progress", n, [`toD${y.k}`, `home:${h}`]);
            }
          }
        });
        // Every exchange is over: the transaction runs when every key is granted; otherwise the request ends.
        if (me.ex.every((e) => e.st === 2 || e.st === 4)) {
          const n = clone(s);
          const x = n.homes[h]!;
          if (x.ex.every((e) => e.st === 2) || (bug === "commit-checks-first-grant" && x.ex[0]!.st === 2)) {
            x.ph = 2;
            push(`${name(h)} opens its transaction`, name(h), "progress", n, [`home:${h}`]);
          } else {
            endRequest(x, h);
            push(`${name(h)} ends its request (a key was refused): fences and cancels its grants`, name(h), "progress", n, [`home:${h}`]);
          }
        }
      }
      if (me.ph === 2) {
        const checked = bug === "commit-checks-first-grant" ? me.ex.slice(0, 1) : me.ex;
        if (checked.every((e) => grantOf(me, e.r) === "g")) {
          const n = clone(s);
          const x = n.homes[h]!;
          for (const e of x.ex) {
            x.row[e.k] = e.r;
            if (grantOf(x, e.r) === "g") setGrant(x, e.r, "u");
          }
          x.rowOwn = x.own;
          for (const e of bug === "confirm-first-key-only" ? x.ex.slice(0, 1) : x.ex) x.outbox.push({ t: "confirm", k: e.k, h, r: e.r, o: x.own });
          x.ph = 0;
          x.ex = [];
          push(`${name(h)} commits ${me.ex.map((e) => `K${e.k} b${e.r}`).join(", ")} (owner ${me.own})`, name(h), "progress", n, [`home:${h}`]);
        }
        const a = clone(s);
        endRequest(a.homes[h]!, h);
        push(`${name(h)} transaction aborts; fences and cancels its grants`, name(h), "progress", a, [`home:${h}`]);
      }
      // Delete the row: every key it holds is released.
      if (me.ph === 0 && held) {
        const n = clone(s);
        const x = n.homes[h]!;
        const keys = [0, 1].filter((k) => x.row[k] !== 0);
        for (const k of bug === "release-first-key-only" ? keys.slice(0, 1) : keys) x.outbox.push({ t: "release", k, h, r: x.row[k]! });
        x.row = [0, 0];
        x.rowOwn = 0;
        push(`${name(h)} deletes its row`, name(h), "progress", n, [`home:${h}`]);
      }
      for (let i = 0; i < me.outbox.length; i++) {
        const n = clone(s);
        const [m] = n.homes[h]!.outbox.splice(i, 1);
        n.net.push(m!);
        push(`${name(h)} sends ${m!.t} K${m!.k} r${m!.r}`, name(h), "progress", n, [`toD${m!.k}`, `home:${h}`]);
      }
      if (s.crashes < bounds.crashes && me.ph !== 0) {
        const n = clone(s);
        n.homes[h]!.ph = 0;
        n.homes[h]!.ex = [];
        n.crashes++;
        push(`${name(h)} crashes`, name(h), "fault", n, ["crashes", `home:${h}`]);
      }
    }

    // Each D's check of a pending entry (a timeout, at any time) or a disputed one.
    for (const k of [0, 1]) {
      const d = s.dirs[k]!;
      if (((d.st === 1) || (d.st === 2 && d.disputed)) && !s.net.some((m) => m.k === k && (m.t === "query" || m.t === "held" || m.t === "free"))) {
        const n = clone(s);
        n.net.push({ t: "query", k, h: d.home, r: d.req });
        push(`D${k} asks ${name(d.home)} about r${d.req}`, `D${k}`, "progress", n, [`dir${k}`, `toD${k}`, toH(d.home)]);
      }
    }

    const done = new Set<string>();
    for (let i = 0; i < s.net.length; i++) {
      const m = s.net[i]!;
      const key = msgKey(m);
      if (done.has(key)) continue;
      done.add(key);
      const n = clone(s);
      n.net.splice(i, 1);
      const d = n.dirs[m.k]!;
      const home = n.homes[m.h]!;
      const ex = home.ph === 1 ? home.ex.find((e) => e.k === m.k && e.r === m.r && e.st === 1) : undefined;
      switch (m.t) {
        case "reserve":
          if (d.st !== 0 && d.home === m.h && d.req === m.r) n.net.push({ t: "grant", k: m.k, h: m.h, r: m.r });
          else if (d.seen.includes(m.r)) n.net.push({ t: "conflict", k: m.k, h: m.h, r: m.r });
          else {
            d.seen = [...d.seen, m.r].sort((x, y) => x - y);
            if (d.st === 0) {
              n.dirs[m.k] = { st: 1, home: m.h, req: m.r, disputed: false, seen: d.seen, owner: m.o ?? 0 };
              n.net.push({ t: "grant", k: m.k, h: m.h, r: m.r });
            } else {
              if (d.st === 2) d.disputed = true;
              n.net.push({ t: "conflict", k: m.k, h: m.h, r: m.r });
            }
          }
          break;
        case "grant":
          if (ex) {
            if (grantOf(home, m.r) === "f") ex.st = 3;
            else {
              setGrant(home, m.r, "g");
              ex.st = 2;
            }
          }
          break;
        case "conflict":
          if (ex) ex.st = 3;
          break;
        case "confirm":
          if (d.st === 1 && d.home === m.h && d.req === m.r) n.dirs[m.k] = { ...d, st: 2, owner: m.o ?? d.owner };
          break;
        case "cancel":
          if (d.st === 1 && d.home === m.h && d.req === m.r) n.dirs[m.k] = cleared(d);
          break;
        case "release":
          if (d.st !== 0 && d.req === m.r) n.dirs[m.k] = cleared(d);
          break;
        case "query":
          if (home.row[m.k] === m.r) n.net.push({ t: "held", k: m.k, h: m.h, r: m.r, o: home.rowOwn });
          else {
            if (grantOf(home, m.r) !== "u") setGrant(home, m.r, "f");
            n.net.push({ t: "free", k: m.k, h: m.h, r: m.r });
          }
          break;
        case "held":
          if (d.st !== 0 && d.home === m.h && d.req === m.r) n.dirs[m.k] = { ...d, st: 2, disputed: false, owner: m.o ?? d.owner };
          break;
        case "free":
          if (d.st !== 0 && d.home === m.h && d.req === m.r) n.dirs[m.k] = cleared(d);
          break;
      }
      const toD = m.t !== "grant" && m.t !== "conflict" && m.t !== "query";
      const dest = toD ? `toD${m.k}` : toH(m.h);
      push(`deliver ${m.t} K${m.k} r${m.r} (${name(m.h)})`, toD ? `D${m.k}` : name(m.h), "progress", n, toD ? [`dir${m.k}`, `toD${m.k}`, toH(m.h)] : [toH(m.h), `toD${m.k}`, `home:${m.h}`]);
      if (s.losses < bounds.losses) {
        const l = clone(s);
        l.net.splice(i, 1);
        l.losses++;
        if (m.t === "confirm" || m.t === "release" || m.t === "cancel") l.homes[m.h]!.outbox.push(m);
        push(`lose ${m.t} K${m.k} r${m.r}`, "net", "fault", l, [dest, "losses", `home:${m.h}`]);
      }
      if (s.dups < bounds.dups) {
        const u = clone(s);
        u.net.push({ ...m });
        u.dups++;
        push(`duplicate ${m.t} K${m.k} r${m.r}`, "net", "fault", u, [dest, "dups"]);
      }
    }
    if (out.every((x) => x.kind === "fault") && quiescent(s)) push("quiescent", "-", "progress", s);
    return out;
  };

  /** The end of a request that did not commit: every grant it holds is fenced and cancelled at its D. */
  function endRequest(x: Home, h: number): void {
    for (const e of x.ex) {
      if (e.st !== 2) continue;
      if (grantOf(x, e.r) !== "u") setGrant(x, e.r, "f");
      x.outbox.push({ t: "cancel", k: e.k, h, r: e.r });
    }
    x.ph = 0;
    x.ex = [];
  }

  const quiescent = (s: State) => s.net.length === 0 && s.homes.every((h) => h.outbox.length === 0 && h.ph === 0) && s.dirs.every((d) => d.st !== 1 && !d.disputed);

  const home0 = (): Home => ({ row: [0, 0], rowOwn: 0, ph: 0, ex: [], own: 0, att: 0, creates: 0, grants: [], outbox: [] });
  const dir0 = (): Dir => ({ st: 0, home: 0, req: 0, disputed: false, seen: [], owner: 0 });
  return {
    name: `reservation:multi${bug ? `:${bug}` : ""}`,
    initial: () => [{ dirs: [dir0(), dir0()], homes: [home0(), home0()], net: [], losses: 0, dups: 0, crashes: 0 }],
    steps,
    canonical: (s) => ({ bytes: encodeState(s), rename: idRename }),
    decode: decodeState,
    show: (s) => {
      const d = (x: Dir, k: number) => `D${k}:${x.st === 0 ? "none" : `${x.st === 1 ? "pending" : "active"}(${name(x.home)} r${x.req} owner ${x.owner}${x.disputed ? " disputed" : ""})`}`;
      const h = (x: Home, i: number) => `${name(i)}{row ${x.row.map((b, k) => (b ? `K${k}:b${b}` : "")).filter(Boolean).join(",") || "-"} ph ${x.ph} ex ${x.ex.map((e) => `K${e.k}r${e.r}:${e.st}`).join(",") || "-"} grants ${x.grants.map(([r, g]) => `r${r}:${g}`).join(",") || "-"} outbox ${x.outbox.map(msgKey).join(",") || "-"}}`;
      return `${s.dirs.map(d).join(" ")} ${s.homes.map(h).join(" ")} net[${s.net.map(msgKey).join(" ")}]`;
    },
    invariant: (s) => {
      for (const [i, h] of s.homes.entries()) {
        const bound = wants[i]!.filter((k) => h.row[k] !== 0).length;
        if (bound !== 0 && bound !== wants[i]!.length) return `U4 violated: ${name(i)}'s row holds ${bound} of its ${wants[i]!.length} keys`;
      }
      for (const k of [0, 1]) {
        const holders = [0, 1].filter((i) => s.homes[i]!.row[k] !== 0);
        if (holders.length > 1) return `U1 violated: two homes hold K${k}`;
        for (const i of holders) {
          const d = s.dirs[k]!;
          const b = s.homes[i]!.row[k];
          if (!(d.st !== 0 && d.home === i && d.req === b)) return `U2 violated: ${name(i)} holds K${k} b${b} but the entry does not name it`;
          if (d.st === 2 && d.owner !== s.homes[i]!.rowOwn) return `U2 violated: the active entry of K${k} names owner ${d.owner}, ${name(i)}'s row is ${s.homes[i]!.rowOwn}`;
        }
      }
      return null;
    },
    goal: (s) => {
      if (!quiescent(s)) return false;
      return [0, 1].every((k) => {
        const d = s.dirs[k]!;
        const holder = [0, 1].find((i) => s.homes[i]!.row[k] !== 0);
        return d.st === 2 ? holder === d.home && s.homes[holder]!.row[k] === d.req : holder === undefined;
      });
    },
    vector: [
      ["dirs", (3 * 2 * 32 * 2 ** 8 * 32) ** 2],
      ["homeA", 32 * 32 * 3 * 4 ** 2 * 32 * 3 * 2 ** 12],
      ["homeB", 32 * 32 * 3 * 4 ** 2 * 32 * 3 * 2 ** 12],
      ["net", 2 ** 16],
      ["faults", 8],
    ],
  };
}

const main = () => {
  const proc = (globalThis as unknown as { process: { exitCode?: number; argv: string[] } }).process;
  const args = proc.argv.slice(2);
  const seeded = args.includes("--seeded");
  const j = args.indexOf("--job");
  const only = j >= 0 ? args[j + 1] : undefined;
  const known = seeded ? MULTI_SEEDED.map((b) => b.bug as string) : MULTI_JOBS.map((x) => x.label);
  // Every argument is `--seeded`, the one `--job`, or the value right after it (which must be a known label).
  const stray = args.some((a, i) => (a === "--job" ? i !== j : a !== "--seeded" && !(j >= 0 && i === j + 1)));
  if (stray || args.filter((a) => a === "--seeded").length > 1 || (j >= 0 && (only === undefined || !known.includes(only)))) {
    console.error(`usage: bun multi-model.ts [--job <label>] | --seeded [--job <bug>]; known: ${known.join(", ")}`);
    proc.exitCode = 2;
    return;
  }
  const r = seeded ? runMultiSeeded(only) : runMultiJobs(only);
  for (const line of r.lines) console.log(line);
  if (!r.ok) proc.exitCode = 1;
};

const BUDGET = 5_000_000;
/** Runs one job: it must pass safety and liveness within the budget. */
export function runMultiJob(label: string): { ok: boolean; line: string } {
  const job = MULTI_JOBS.find((j) => j.label === label);
  if (!job) throw new Error(`no multi-key job ${JSON.stringify(label)}`);
  try {
    return { ok: true, line: `${label}: ${formatStats(check(multiModel(job.bounds), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 900_000 }))}` };
  } catch (e) {
    return { ok: false, line: `${e instanceof Violation ? "FAIL" : "UNCHECKED"} ${label}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}` };
  }
}

/** Runs the jobs (or one). */
export function runMultiJobs(only?: string): { ok: boolean; lines: string[] } {
  const rs = MULTI_JOBS.filter((j) => only === undefined || j.label === only).map((j) => runMultiJob(j.label));
  return { ok: rs.every((r) => r.ok), lines: rs.map((r) => r.line) };
}

/** Runs the seeded bugs (or one): the correct model passes at the seed's bounds, the seed is caught for its reason. */
export function runMultiSeeded(only?: string): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  for (const { bug, bounds, expect, why = "" } of MULTI_SEEDED) {
    if (only !== undefined && bug !== only) continue;
    try {
      check(multiModel(bounds), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 900_000 });
    } catch (e) {
      ok = false;
      lines.push(`BASELINE FAILS for ${bug}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      continue;
    }
    try {
      check(multiModel(bounds, bug), { budget: BUDGET, por: false, liveness: true, timeLimitMs: 60_000 });
      if (expect === "passes") lines.push(`passes ${bug}, as expected`);
      else {
        ok = false;
        lines.push(`NOT CAUGHT ${bug}`);
      }
    } catch (e) {
      if (!(e instanceof Violation)) {
        ok = false;
        lines.push(`INCONCLUSIVE ${bug}: ${e instanceof Error ? e.message : String(e)}`);
      } else if (expect === "passes" || !e.property.startsWith(why)) {
        ok = false;
        lines.push(`${expect === "passes" ? "UNEXPECTED VIOLATION" : "WRONG REASON"} ${bug}: ${e.property.split("\n")[0]}`);
      } else lines.push(`caught ${bug}: ${e.property.split("\n")[0]} [trace of ${e.trace.length - 1} steps]`);
    }
  }
  return { ok, lines };
}

if ((import.meta as unknown as { main?: boolean }).main) main();
