// Sub-model A1a (docs/design/catalog.md §12.1): registration, the gate and the server-side backoff (§4.2, §5), the
// server side with one client mutation per shard. Slice 1 checks it with the crash fault; slice 4a1 adds the
// hibernation-eviction jobs (the socket's `hold` field and the boot scan, Z7, AA2, BB3), so `hold` is not modeled here.
//
// Actors: shards S0..S(k-1) (same kind, bucket b0; symmetric, so states are canonical under their permutation), b0,
// b1 (it only receives misrouted calls, I3: a shard whose secret names another layout routes there and is refused),
// the root as an abstract `dirOccupy` answer (ok, not adopted, failed), and `global:main` (new code: forward to b0
// and write the legacy row before acking with the layout; old code: today's legacy write and a `global`-mode ack).
//
// Every registration trigger (the boot, a due job, an import batch, the idle alarm, a re-announce, a resend, the
// period's alarm) is one attempt step enabled in every state where it may call the bucket (BB2). An attempt is the
// §4.2 path: the bucket (b0, or b1 for another layout), then on a refusal the forward through `global:main`. Outside
// the failure state an attempt sequence has 3 in-shard attempts; their failure enters the failure state (`buckets`
// layout knowledge) or answers what was held with a final result (`global`, today's gate, K2). In the failure state
// the clock is a step ("period running" → "period ended"), and only the period's one attempt may run once it ended;
// its failure doubles the backoff (capped) and closes what was held (1013: the client resends), its success commits.
//
// Bounds. S: one shard, backoff levels 0..1, one crash. F: two symmetric shards, backoff levels 0..2, one crash.
// Messages are bounded by construction: one registration in flight per shard instance, plus at most one stale call
// per crash or version change. Faults: one crash of a shard, b0 or `global:main` per job; a failed RPC (b0, the root
// or `global:main` unavailable) is a fault step too (F12), unbounded in count; the version change (a rollback to a
// release without the secret: every actor restarts, persisted state stays) is the job's scenario dimension.
//
// Checks (safety): no rejection in the `buckets` layout (W1), no bucket call while a period runs and at most one per
// period (X-M1, BB2), a socket closed only at its period's end (BB3), a held mutation answered within one period
// (I12), every gated commit covered by a row in b0 or in the legacy table (F1, I3). Liveness (F12): every waiting gate
// opens, every shard registers, every mutation is final.

import type { Model, Step } from "./checker.ts";

export type Secret = "absent" | "ours" | "other";
export interface A1aScenario {
  secret: Secret;
  globalMain: "new" | "old";
  version: "none" | "rollback";
  fault: "crash";
}
export interface A1aBounds {
  shards: 1 | 2;
  maxBackoff: number;
}
export const A1A_S: A1aBounds = { shards: 1, maxBackoff: 1 };
export const A1A_F: A1aBounds = { shards: 2, maxBackoff: 2 };

/**
 * Seeded bugs (catalog §12.1) this sub-model must catch: 16 (a trigger that calls the bucket while the backoff is
 * active), and, as extra A1a variants of B2's two (slice 1 has no B2), 1 (the gate limited to `.e2ee()` schemas) and
 * 2 (a gate failure answered with a final result).
 */
export type A1aBug = 1 | 2 | 16;

/** A mutation: pending (its frame on the way), held, resent (closed with 1013, the resend on the way), committed, rejected. */
type Mut = "p" | "h" | "r" | "c" | "x";
type Target = "b0" | "b1" | "gm";

interface Shard {
  /** Persisted `dir_layout`. */
  L: 0 | 1;
  /** Persisted registration: bit 1 `dir_registered`, bit 2 `catalog_registered`. */
  R: number;
  /** Persisted failure state: 0 none, else the backoff level (1 s, 2 s, ... capped). */
  B: number;
  /** The clock: 1 once `now ≥ dir_reg_until`. */
  E: 0 | 1;
  /** The registration in flight: null, or [attempt 1..3 of the in-shard sequence (0: the period's attempt), target]. */
  g: [number, Target] | null;
  /** Instance epoch (a crash starts a new instance; answers to the old one are dropped). */
  e: 0 | 1;
  m: Mut;
  // Ghosts (the checks' bookkeeping).
  /** Attempts started in the current period since the last crash. */
  a: number;
  /** The commit needed a registration row (gated by the spec's table, §5). */
  n: 0 | 1;
  /** Period ends the mutation stayed held through. */
  h: number;
  /** Sticky violations: q a bucket call while a period runs, z a close before the period's end, X a rejection in `buckets`. */
  q: 0 | 1;
  z: 0 | 1;
  X: 0 | 1;
}

/** Messages, as tuples (the multiset is sorted in the canonical state). Shard indices are numbers. */
type Msg =
  | ["b0", number, number, 0 | 1] // dirRegister(shard, epoch, forward)
  | ["b1", number, number]
  | ["gm", number, number] // registerShard
  | ["rt"] // dirOccupy, b0 → root
  | ["b0r", "ok" | "na" | "f"] // the root's answer to b0
  | ["S", number, number, "ok" | "mm" | "f" | "B" | "G"] // an answer to a shard (B: buckets-mode ack, G: global-mode ack)
  | ["gmr", number, number, "ok" | "f"]; // b0's answer to a forward

interface State {
  sec: Secret;
  /** The version change happened. */
  v: 0 | 1;
  /** Crashes used. */
  f: 0 | 1;
  /** The schema has `.e2ee()` tables (initial choice). */
  e2: 0 | 1;
  /** The root adopted the layout (initial choice; `adopt` is a progress step). */
  ra: 0 | 1;
  S: Shard[];
  /** b0: rows (bit per shard), the (shards, kind) pair held, a `dirOccupy` in flight, the waiting calls. */
  b0: { rows: number; k: 0 | 1; o: 0 | 1; w: Array<[number, number, 0 | 1]> };
  /** `global:main`: legacy rows (bit per shard) and the forwards it awaits. */
  gm: { leg: number; q: Array<[number, number]> };
  M: Msg[];
}

const clone = (s: State): State => JSON.parse(JSON.stringify(s)) as State;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sortMsgs = (m: Msg[]) => m.map((x) => JSON.stringify(x)).sort(cmp).map((x) => JSON.parse(x) as Msg);

export function a1aModel(sc: A1aScenario, bounds: A1aBounds, bugs: ReadonlySet<A1aBug> = new Set()): Model<State> {
  const K = bounds.shards;
  /** `buckets` layout knowledge (§5): the secret, or a persisted `dir_layout`. */
  const buckets = (st: State, sh: Shard) => st.sec !== "absent" || sh.L === 1;
  const gated = (st: State, sh: Shard) => (buckets(st, sh) ? (bugs.has(1) ? st.e2 === 1 : true) : st.e2 === 1);
  /** The spec's gate (§5), independent of any bug: the commit needs a row. */
  const needsRow = (st: State, sh: Shard) => buckets(st, sh) || st.e2 === 1;
  const open = (st: State, sh: Shard) => (buckets(st, sh) ? sh.R !== 0 : (sh.R & 2) !== 0);
  /** §4.2: the secret's bucket (another layout routes to b1), the persisted layout's, or the forward. */
  const route = (st: State, sh: Shard): Target => (st.sec === "ours" ? "b0" : st.sec === "other" ? "b1" : sh.L ? "b0" : "gm");
  const send = (st: State, i: number, e: number, t: Target) => st.M.push(t === "b0" ? ["b0", i, e, 0] : t === "b1" ? ["b1", i, e] : ["gm", i, e]);
  /** The failure state applies (`buckets` only: `global` keeps today's gate). */
  const failing = (st: State, sh: Shard) => buckets(st, sh) && sh.B > 0;

  function crashShard(st: State, i: number): void {
    const sh = st.S[i]!;
    sh.e = (sh.e ^ 1) as 0 | 1;
    sh.g = null;
    sh.a = 0;
    if (sh.m === "h") sh.m = "r"; // a crash closes the socket: the client resends after reconnecting
  }
  function crashB0(st: State): void {
    for (const [s, e, fwd] of st.b0.w) st.M.push(fwd ? ["gmr", s, e, "f"] : ["S", s, e, "f"]);
    st.b0.w = [];
    st.b0.o = 0;
    st.M = st.M.filter((m) => m[0] !== "rt" && m[0] !== "b0r");
  }
  function crashGm(st: State): void {
    for (const [s, e] of st.gm.q) st.M.push(["S", s, e, "f"]);
    st.gm.q = [];
  }

  /** A shard's registration attempt failed (after any forward). */
  function failed(st: State, i: number): void {
    const sh = st.S[i]!;
    const k = sh.g![0];
    sh.g = null;
    if (k >= 1 && k < 3) {
      // The next in-shard attempt (backoff 50, 200 ms: a retry is progress, the failure was the fault).
      sh.g = [k + 1, route(st, sh)];
      send(st, i, sh.e, route(st, sh));
      return;
    }
    if (!buckets(st, sh)) {
      if (sh.m === "h") sh.m = "x"; // `global`: today's final `mres` `Unavailable` (K2)
      return;
    }
    if (k === 0 && sh.m === "h") {
      if (!sh.E) sh.z = 1;
      sh.m = "r"; // 1013 at the period's end; the client resends
    }
    if (k === 3 && sh.m === "h" && bugs.has(2)) {
      sh.m = "x";
      sh.X = 1;
    }
    sh.B = sh.B === 0 ? 1 : Math.min(sh.B + 1, bounds.maxBackoff);
    sh.E = 0;
    sh.a = 0;
  }
  function succeeded(st: State, i: number, bit: number, layout: boolean): void {
    const sh = st.S[i]!;
    sh.g = null;
    sh.R |= bit;
    if (layout) sh.L = 1;
    sh.B = 0;
    sh.E = 0;
    sh.a = 0;
    if (sh.m === "h") {
      sh.m = "c";
      sh.n = 1;
    }
  }

  function steps(s0: State): Step<State>[] {
    const out: Step<State>[] = [];
    const seen = new Set<string>();
    const add = (label: string, actor: string, chans: string[], kind: "progress" | "fault", f: (st: State) => void) => {
      if (seen.has(label)) return;
      seen.add(label);
      const st = clone(s0);
      f(st);
      out.push({ label, actor, chans, kind, next: st });
    };
    const takeMsg = (st: State, m: Msg) => {
      const j = st.M.findIndex((x) => JSON.stringify(x) === JSON.stringify(m));
      st.M.splice(j, 1);
    };

    s0.S.forEach((sh, i) => {
      const A = `S#${i}`;
      // The client's frame (first send or resend) reaches the shard.
      if (sh.m === "p" || sh.m === "r") {
        add(`${A}:mut`, A, [`c#${i}`], "progress", (st) => {
          const x = st.S[i]!;
          if (!gated(st, x) || open(st, x)) {
            x.m = "c";
            x.n = needsRow(st, x) ? 1 : 0;
          } else {
            x.m = "h";
            x.h = 0;
          }
        });
      }
      // The attempt step: any trigger, sharing the one registration in flight (BB2).
      const mayCall = !failing(s0, sh) || sh.E === 1 || bugs.has(16);
      if (sh.g === null && sh.R === 0 && mayCall) {
        const t = route(s0, sh);
        add(`${A}:attempt`, A, [A, t], "progress", (st) => {
          const x = st.S[i]!;
          if (failing(st, x)) {
            if (!x.E) x.q = 1;
            x.a++;
            x.g = [0, t];
          } else x.g = [1, t];
          send(st, i, x.e, t);
        });
      }
      // The clock: the period ends.
      if (failing(s0, sh) && sh.E === 0) {
        add(`${A}:clock`, A, [], "progress", (st) => {
          const x = st.S[i]!;
          x.E = 1;
          if (x.m === "h") x.h++;
        });
      }
      // A crash (the job's one fault).
      if (s0.f === 0) {
        add(`${A}:crash`, A, [A, "faults"], "fault", (st) => {
          st.f = 1;
          crashShard(st, i);
        });
      }
    });

    for (const m of s0.M) {
      const label = JSON.stringify(m).replace(/^\["([a-z0-9]+)",(\d)/i, (_, a: string, d: string) => `["${a}",#${d}`);
      switch (m[0]) {
        case "S": {
          const [, i, e, ans] = m;
          const A = `S#${i}`;
          add(`${A}:recv ${label}`, A, [A], "progress", (st) => {
            takeMsg(st, m);
            const x = st.S[i]!;
            if (x.e !== e || x.g === null) return; // an answer to an earlier instance
            if (ans === "ok" || ans === "B") succeeded(st, i, 1, true);
            else if (ans === "G") succeeded(st, i, 2, false);
            else if (ans === "mm") {
              x.g = [x.g[0], "gm"];
              send(st, i, x.e, "gm");
            } else failed(st, i);
          });
          break;
        }
        case "b0": {
          const [, i, e, fwd] = m;
          const reply = fwd ? "gm" : `S#${i}`;
          add(`b0:recv ${label}`, "b0", ["b0", reply, "rt"], "progress", (st) => {
            takeMsg(st, m);
            if (st.b0.k) {
              st.b0.rows |= 1 << i;
              st.M.push(fwd ? ["gmr", i, e, "ok"] : ["S", i, e, "ok"]);
              return;
            }
            st.b0.w.push([i, e, fwd]);
            if (!st.b0.o) {
              st.b0.o = 1;
              st.M.push(["rt"]);
            }
          });
          add(`b0:unavailable ${label}`, "b0", ["b0", reply], "fault", (st) => {
            takeMsg(st, m);
            st.M.push(fwd ? ["gmr", i, e, "f"] : ["S", i, e, "f"]);
          });
          break;
        }
        case "b0r": {
          const [, ans] = m;
          add(`b0:root answer ${ans}`, "b0", ["b0", ...s0.b0.w.map(([i, , fwd]) => (fwd ? "gm" : `S#${i}`))], "progress", (st) => {
            takeMsg(st, m);
            st.b0.o = 0;
            if (ans === "ok") st.b0.k = 1;
            for (const [i, e, fwd] of st.b0.w) {
              if (ans === "ok") st.b0.rows |= 1 << i;
              const r = ans === "ok" ? "ok" : "f";
              st.M.push(fwd ? ["gmr", i, e, r] : ["S", i, e, r]);
            }
            st.b0.w = [];
          });
          break;
        }
        case "rt": {
          if (s0.ra) add("root:answer ok", "root", ["rt", "b0"], "progress", (st) => (takeMsg(st, m), st.M.push(["b0r", "ok"])));
          else add("root:answer not adopted", "root", ["rt", "b0"], "fault", (st) => (takeMsg(st, m), st.M.push(["b0r", "na"])));
          add("root:unavailable", "root", ["rt", "b0"], "fault", (st) => (takeMsg(st, m), st.M.push(["b0r", "f"])));
          break;
        }
        case "b1": {
          const [, i, e] = m;
          add(`b1:recv ${label}`, "b1", ["b1", `S#${i}`], "progress", (st) => (takeMsg(st, m), st.M.push(["S", i, e, "mm"])));
          break;
        }
        case "gm": {
          const [, i, e] = m;
          add(`gm:recv ${label}`, "gm", ["gm", "b0", `S#${i}`], "progress", (st) => {
            takeMsg(st, m);
            if (sc.globalMain === "old") {
              st.gm.leg |= 1 << i;
              st.M.push(["S", i, e, "G"]);
            } else {
              st.gm.q.push([i, e]);
              st.M.push(["b0", i, e, 1]);
            }
          });
          add(`gm:unavailable ${label}`, "gm", ["gm", `S#${i}`], "fault", (st) => (takeMsg(st, m), st.M.push(["S", i, e, "f"])));
          break;
        }
        case "gmr": {
          const [, i, e, ans] = m;
          add(`gm:recv ${label}`, "gm", ["gm", `S#${i}`], "progress", (st) => {
            takeMsg(st, m);
            const j = st.gm.q.findIndex(([a, b]) => a === i && b === e);
            if (j < 0) return; // a forward of an earlier instance of global:main
            st.gm.q.splice(j, 1);
            if (ans === "ok") st.gm.leg |= 1 << i; // V12: the legacy row before the ack
            st.M.push(["S", i, e, ans === "ok" ? "B" : "f"]);
          });
          break;
        }
      }
    }

    if (!s0.ra) add("root:adopt", "root", ["rt"], "progress", (st) => (st.ra = 1));
    if (s0.f === 0) {
      add("b0:crash", "b0", ["b0", "rt", "gm", ...s0.S.map((_, i) => `S#${i}`), "faults"], "fault", (st) => ((st.f = 1), crashB0(st)));
      add("gm:crash", "gm", ["gm", ...s0.S.map((_, i) => `S#${i}`), "faults"], "fault", (st) => ((st.f = 1), crashGm(st)));
    }
    if (sc.version === "rollback" && s0.v === 0) {
      add("env:rollback", "env", ["*"], "fault", (st) => {
        st.v = 1;
        st.sec = "absent";
        st.S.forEach((_, i) => crashShard(st, i));
        crashB0(st);
        crashGm(st);
      });
    }
    return out;
  }

  /** Renames shard indices (messages, rows, waiting calls) by `perm` (old index → new index). */
  function permute(s: State, perm: number[]): State {
    const st = clone(s);
    const bits = (x: number) => perm.reduce((acc, to, from) => acc | (x & (1 << from) ? 1 << to : 0), 0);
    const S: Shard[] = new Array(K);
    st.S.forEach((sh, i) => (S[perm[i]!] = sh));
    st.S = S;
    st.b0.rows = bits(s.b0.rows);
    st.gm.leg = bits(s.gm.leg);
    st.b0.w = s.b0.w.map(([i, e, f]) => [perm[i]!, e, f] as [number, number, 0 | 1]).sort((a, b) => cmp(JSON.stringify(a), JSON.stringify(b)));
    st.gm.q = s.gm.q.map(([i, e]) => [perm[i]!, e] as [number, number]).sort((a, b) => cmp(JSON.stringify(a), JSON.stringify(b)));
    st.M = sortMsgs(s.M.map((m) => (typeof m[1] === "number" ? ([m[0], perm[m[1]]!, ...m.slice(2)] as unknown as Msg) : m)));
    return st;
  }
  const perms = K === 1 ? [[0]] : [
    [0, 1],
    [1, 0],
  ];

  return {
    name: `A1a(${sc.secret}, global:main ${sc.globalMain}, version ${sc.version}, ${sc.fault}; ${K} shard${K > 1 ? "s" : ""}, backoff ≤ ${bounds.maxBackoff})`,
    initial() {
      const out: State[] = [];
      for (const e2 of [0, 1] as const)
        for (const ra of [0, 1] as const) {
          const sh: Shard = { L: 0, R: 0, B: 0, E: 0, g: null, e: 0, m: "p", a: 0, n: 0, h: 0, q: 0, z: 0, X: 0 };
          out.push({ sec: sc.secret, v: 0, f: 0, e2, ra, S: Array.from({ length: K }, () => ({ ...sh })), b0: { rows: 0, k: 0, o: 0, w: [] }, gm: { leg: 0, q: [] }, M: [] });
        }
      return out;
    },
    steps,
    canonical(s) {
      let best: { key: string; perm: number[] } | null = null;
      for (const p of perms) {
        const key = JSON.stringify(permute(s, p));
        if (!best || key < best.key) best = { key, perm: p };
      }
      const perm = best!.perm;
      return { key: best!.key, rename: (label) => label.replace(/#(\d)/g, (_, d: string) => `#${perm[Number(d)]}`) };
    },
    parse: (key) => JSON.parse(key) as State,
    invariant(s) {
      for (const [i, sh] of s.S.entries()) {
        if (sh.X) return `W1: S${i}'s held mutation was rejected in the buckets layout (a gate failure answered with a final result)`;
        if (sh.q) return `X-M1/BB2: S${i} called its bucket while its backoff period was running`;
        if (sh.a > 1) return `X-M1/BB2: S${i} made more than one bucket call in one period`;
        if (sh.z) return `BB3: S${i}'s socket was closed before its period's end`;
        if (sh.h > 1) return `I12: S${i}'s held mutation was not answered within one period`;
        if (sh.m === "c" && sh.n && !(s.b0.rows & (1 << i)) && !(s.gm.leg & (1 << i))) return `F1/I3: S${i} committed a gated mutation with no row in b0 or in the legacy table`;
      }
      return null;
    },
    goal: (s) => s.S.every((sh) => sh.R !== 0 && (sh.m === "c" || sh.m === "x")),
    vector: [
      ...Array.from({ length: K }, (_, i) => [
        [`S${i}.dir_layout`, 2],
        [`S${i}.registered`, 4],
        [`S${i}.backoff`, bounds.maxBackoff + 1],
        [`S${i}.period_ended`, 2],
        [`S${i}.in_flight`, 1 + 4 * 3],
        [`S${i}.epoch`, 2],
        [`S${i}.mutation`, 5],
        [`S${i}.ghosts`, 3 * 2 * 3],
      ] as Array<[string, number]>).flat(),
      ["b0.rows", 2 ** K],
      ["b0.pair_held", 2],
      ["b0.occupy_in_flight", 2],
      ["b0.waiting", 3 ** (2 * K)],
      ["global_main.legacy", 2 ** K],
      ["global_main.forwards", 3 ** (2 * K)],
      ["root.adopted", 2],
      ["messages", 4 ** (3 * K)],
      ["env.secret×version×crashes×e2ee", 2 * 2 * 2],
    ],
  };
}

/** The S jobs (catalog §12.1): every scenario, crash fault; secret absent × rollback is not a scenario (10 jobs). */
export function a1aSJobs(): A1aScenario[] {
  const out: A1aScenario[] = [];
  for (const secret of ["absent", "ours", "other"] as const)
    for (const globalMain of ["new", "old"] as const)
      for (const version of ["none", "rollback"] as const) if (!(secret === "absent" && version === "rollback")) out.push({ secret, globalMain, version, fault: "crash" });
  return out;
}

/** The F jobs: the scenario dimensions covered pairwise (6 rows; slice 4a1 adds the eviction rows). */
export const A1A_F_JOBS: A1aScenario[] = [
  { secret: "absent", globalMain: "new", version: "none", fault: "crash" },
  { secret: "absent", globalMain: "old", version: "none", fault: "crash" },
  { secret: "ours", globalMain: "new", version: "rollback", fault: "crash" },
  { secret: "ours", globalMain: "old", version: "none", fault: "crash" },
  { secret: "other", globalMain: "new", version: "none", fault: "crash" },
  { secret: "other", globalMain: "old", version: "rollback", fault: "crash" },
];
