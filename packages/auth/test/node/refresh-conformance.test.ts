/**
 * b5's conformance replay (docs/design/auth-refresh.md §8): seeded random walks over the model
 * (`test/refresh-model/model.ts`, its fault-free actions: sign-out and sign-in, user writes, noise, planned key
 * rotations, claims-version bumps, prunes and folds into the spill, DO-path grants, time), each Worker refresh of the
 * walk decided twice from the same snapshot: by the model (`refreshStep`, with its invariant checks at a mint, I13
 * included) and by the implementation (`RefreshPath`, `src/refresh/worker-path.ts`) against a fake Auth DO that serves
 * the model's DO state in the real wire format (pages, spill filter, keys, grants, all MACed). Before each refresh the
 * model's isolate takes the implementation's snapshot, key and pinned filter (what its own background refreshes left),
 * so the two decide from the same inputs; they must agree on minting, on the fallback reason, and on the effective
 * point the new grant carries.
 *
 * Time: one model unit is 500 ms, so the model's A (4) and S (2) are the implementation's 2 s and 1 s.
 */
import { decodeJwt } from "jose";
import { describe, expect, it } from "vitest";
import type { AuthFeedPage, AuthFeedSpill } from "../../src/refresh/feed.ts";
import { hash16, openGrant, signGrant, type GrantPayload } from "../../src/refresh/grant.ts";
import { initial, PS, R, refreshStep, successors, type Config, type Grant, type St } from "../refresh-model/model.ts";
import { FakeAuth, ISSUER, makePath, T0, tokenRequest } from "./refresh-fake-do.ts";

const UNIT = 500;
const ms = (u: number) => T0 + u * UNIT;
const units = (t: number) => (t - T0) / UNIT;
const page = (seq: number) => Math.floor(seq / PS);

/** The model's DO, as far as the fake serves it. */
type ModelDO = {
  rows: Array<{ s: number; k: string; c: number }>;
  head: number;
  floor: number;
  sp: { from: number; keys: Array<[string, number]> } | null;
  ep: number;
  kr: number;
  keys: Array<[number, number]>;
  cv: { v: number; at: number; w: number | null; v1: number | null; at1: number; w1: number | null; v2: number | null };
};
type ModelIso = {
  P: { ep: number; kr: number; head: number; at: number; floor: number; sp: [number, number] | null; cv: ModelDO["cv"] } | null;
  pages: Array<{ n: number; closed: number; rows: Array<[number, string]>; at: number }>;
  filt: { from: number; to: number; keys: string[] } | null;
  key: { kid: number; ep: number; seq: number; at: number; p0: number; seen: number } | null;
  q: unknown[];
};
const doOf = (s: St) => s.d as unknown as ModelDO;
const logOf = (s: St) => (s.g as unknown as { log: Array<[number, string, number]> }).log;

/** Session ids, tokens and row keys of the model, in the implementation's terms. */
const sidOf = (sid: string) => `s${sid.replace(".", "_")}`;
const tokenOf = (sid: string) => `tok${sid.replace(".", "x")}abcdefghijklmnopqrstuvwxyz`;
const keyOf = (k: string) => (k.startsWith("s:") ? `s:${sidOf(k.slice(2))}` : k.startsWith("k:") ? `k:j${k.slice(2)}` : k);
const TURN = [0.25, 0.75];

const BASE: Config = {
  name: "conformance",
  bugs: [],
  sessions: 2,
  isolates: 1,
  skews: [0],
  maxWrites: 10,
  horizon: 80,
  deltas: [1, 2, 3, 5, 9],
  actions: ["signOut", "signIn", "userUpdate", "noise", "rotate", "token", "refresh"],
  maxGrants: 3,
};
/**
 * I13 (stability) is checked where it is promised: not across a claims-version bump, and not with prunes, which at the
 * instant of a snapshot change its spill under the same `(head, at)` (no newer page to adopt until the clock moves).
 */
const CONFIGS: Config[] = [
  { ...BASE, name: "conformance-i13", i13: true },
  { ...BASE, name: "conformance-spill-claims", actions: [...BASE.actions, "prune", "bump"] },
];

/** A seeded PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The fake DO, mirroring the model's DO state now (one key pair per model kid, one grant key: no emergency). */
class Mirror {
  readonly clock = { t: T0 };
  readonly fake = new FakeAuth(this.clock);
  readonly #jwts = new Map<number, FakeAuth["jwt"]>();
  /** The spill keys of every filter served, by its range: what an isolate pinned. */
  readonly served = new Map<string, string[]>();

  async init() {
    await this.fake.init();
    return this;
  }

  async sync(s: St) {
    const d = doOf(s);
    const f = this.fake;
    this.clock.t = ms(s.t);
    f.rows = d.rows.filter((r) => r.c).map((r): [number, string] => [r.s, keyOf(r.k)]);
    f.head = d.head;
    f.floor = d.floor;
    f.spill = d.sp ? { from: d.sp.from, keys: d.sp.keys.map((k) => keyOf(k[0])) } : null;
    if (d.sp) this.served.set(`${d.sp.from}-${d.floor}`, d.sp.keys.map((k) => k[0]).sort());
    f.ep = `e${d.ep}`;
    const c = d.cv;
    f.cv = { cv: String(c.v), cvAt: ms(c.at), cvW: c.w === null ? null : c.w * UNIT, cv1: c.v1 === null ? null : String(c.v1), cvAt1: ms(c.at1), cvW1: c.w1 === null ? null : c.w1 * UNIT, cv2: c.v2 === null ? null : String(c.v2) };
    const live = Math.max(...d.keys.filter((k) => k[1] < 0).map((k) => k[0]));
    let jwt = this.#jwts.get(live);
    if (!jwt) {
      await f.newJwt(`j${live}`);
      this.#jwts.set(live, (jwt = f.jwt));
    }
    f.jwt = jwt;
  }

  /** The model's grant, signed as the DO signs grants. */
  async grant(g: Grant): Promise<string> {
    const at = ms(g.at);
    const payload: GrantPayload = {
      v: 1,
      sid: sidOf(g.sid),
      sub: "u",
      th: await hash16(tokenOf(g.sid)),
      cv: String(g.cv),
      ep: `e${g.ep}`,
      seq: g.seq,
      at,
      iat: Math.floor((at - 1000) / 1000),
      exp: ms(g.exp),
      slide: 0,
      conf: ms(g.conf),
      p: {},
    };
    return signGrant(this.fake.subkeys.grant, this.fake.grantKey.kid, payload);
  }
}

/** The model's isolate, set to the implementation's snapshot, key and pinned filter (the pages from the log). */
function adoptImplState(s: St, path: ReturnType<typeof makePath>, served: Map<string, string[]>) {
  const iso = s.iso[0] as unknown as ModelIso;
  const P = path.P;
  if (!P) {
    iso.P = null;
    iso.pages = [];
    iso.filt = null;
  } else {
    const head = P.head;
    iso.P = {
      ep: Number(P.ep.slice(1)),
      kr: 1,
      head,
      at: units(P.at),
      floor: P.floor,
      sp: P.spill ? [P.spill.from, P.spill.to] : null,
      cv: { v: Number(P.cv), at: units(P.cvAt), w: P.cvW === null ? null : P.cvW / UNIT, v1: P.cv1 === null ? null : Number(P.cv1), at1: units(P.cvAt1 ?? T0), w1: P.cvW1 === null ? null : P.cvW1 / UNIT, v2: P.cv2 === null ? null : Number(P.cv2) },
    };
    const rows = logOf(s).filter(([seq]) => seq <= head);
    iso.pages = [];
    for (let n = page(P.floor); n <= page(head); n++) {
      iso.pages.push({ n, closed: head >= (n + 1) * PS - 1 ? 1 : 0, rows: rows.filter(([seq]) => page(seq) === n).map(([seq, k]): [number, string] => [seq, k]), at: iso.P.at });
    }
    const f = path.filter;
    iso.filt = f && served.has(`${f.from}-${f.to}`) ? { from: f.from, to: f.to, keys: served.get(`${f.from}-${f.to}`)! } : null;
  }
  const k = path.key;
  iso.key = k ? { kid: Number(k.imp.kid.slice(1)), ep: Number(k.ep.slice(1)), seq: k.seq, at: units(k.at), p0: units(k.p0), seen: 0 } : null;
}

/** Walks per configuration (`CONFORMANCE_SEEDS` for a longer local sweep). */
const SEEDS = Number(process.env.CONFORMANCE_SEEDS ?? 60);

type Kind = "tick" | "write" | "token" | "refresh";
const kindOf = (label: string): Kind => (label.startsWith("tick") ? "tick" : label.startsWith("token") ? "token" : label.startsWith("refresh") ? "refresh" : "write");
const WEIGHTS: Record<Kind, number> = { tick: 0.3, write: 0.2, token: 0.1, refresh: 0.4 };

async function walk(CFG: Config, seed: number, steps: number) {
  const random = rng(seed);
  const m = await new Mirror().init();
  const handed: Promise<unknown>[] = [];
  const path = makePath(m.fake, m.clock, {
    settings: { mode: "worker", feedMaxAgeMs: 4 * UNIT, reconfirmAfterMs: R * UNIT, jwtTtlS: 300, requireSignature: false, apiKeyHeaders: [], apiKeyCustomGetter: false, feedRetentionMs: 3_600_000 },
    turnFraction: (sid) => TURN[Number(sid.slice(1).split("_")[0])]!,
    hold: { ms: 0, jitterMs: 0 },
  });
  let s = initial(CFG)[0]!;
  const trace: string[] = [];
  let refreshes = 0;
  let minted = 0;
  const reasons = new Set<string>();
  let cv2 = 0;
  for (let step = 0; step < steps; step++) {
    let all: ReturnType<typeof successors>;
    try {
      all = successors(CFG, s);
    } catch (e) {
      // A violation in a branch the walk did not take yet: the model's own refresh of the same state.
      throw new Error(`${CFG.name}, seed ${seed}, after\n  ${trace.join("\n  ")}\n${(e as Error).message}`);
    }
    // No bump that would drop a version still live: the record keeps three (v, v1, v2), and a bump forgets v2, valid
    // until its turn in the rollout after it (§2.6). The model's `claims` facet (facets.ts: two writes, horizon 10,
    // ROLLOUT 8) reaches a second bump inside the first rollout, three live versions, and never a third bump.
    const cv = s.d.cv;
    const v2Live = cv.v2 !== null && (cv.w1 === null || s.t < cv.at1 + cv.w1) && (cv.w === null || s.t < cv.at + cv.w);
    const next = all.filter(([label]) => (!label.startsWith("token") || !label.includes("fresh")) && !(v2Live && label === "bump"));
    const kinds = [...new Set(next.map(([label]) => kindOf(label)))];
    let r = random() * kinds.reduce((a, k) => a + WEIGHTS[k], 0);
    const kind = kinds.find((k) => (r -= WEIGHTS[k]) < 0) ?? kinds[kinds.length - 1]!;
    if (kind !== "refresh") {
      const pick = next.filter(([label]) => kindOf(label) === kind);
      const [label, s1] = pick[Math.floor(random() * pick.length)]!;
      trace.push(label);
      s = s1;
      continue;
    }
    // A refresh, decided by both from the implementation's snapshot.
    const gi = Math.floor(random() * s.gs.length);
    const g = s.gs[gi]!;
    await m.sync(s);
    const s1 = structuredClone(s);
    adoptImplState(s1, path, m.served);
    const label = `refresh(${g.sid}@${g.seq}/${g.at}) at ${s.t}`;
    // A grant on the version two bumps back while it is still in the record (§2.6's `cv2` branch of check 7).
    if (s.d.cv.v2 !== null && g.cv === s.d.cv.v2) cv2++;
    trace.push(label);
    const where = () => `${CFG.name}, seed ${seed}, ${label}\n  ${trace.join("\n  ")}`;
    const o = refreshStep(CFG, structuredClone(s1), s1, 0, gi);
    const before = structuredClone(path.stats);
    const res = await path.send(tokenRequest({ token: tokenOf(g.sid), grant: await m.grant(g) }), {}, { waitUntil: (p) => void handed.push(p) }, undefined);
    const body = (await res.json()) as { token: string };
    await Promise.all(handed.splice(0));
    const implMinted = path.stats.refreshes > before.refreshes;
    const reason = (Object.keys(path.stats.refreshFallbacks) as Array<keyof typeof before.refreshFallbacks>).find((k) => path.stats.refreshFallbacks[k] > before.refreshFallbacks[k]) ?? null;
    const dbg = () => `\nIMPL ${JSON.stringify({ P: path.P, filter: path.filter && { from: path.filter.from, to: path.filter.to }, pages: [...path.pages.entries()].map(([n, c]) => ({ n, closed: c.closed, at: c.at, rows: c.rows.length / 14 })), fake: { head: m.fake.head, floor: m.fake.floor, spill: m.fake.spill, rows: m.fake.rows } })}\nMODEL ${JSON.stringify({ iso: s1.iso, g })}`;
    expect({ minted: implMinted, reason }, where() + dbg()).toEqual({ minted: o.minted, reason: o.minted ? null : o.why });
    refreshes++;
    if (o.minted) {
      minted++;
      // The effective point: the new grant carries E, the JWT `iat'` = floor((E.at − S) / 1 s).
      const next = (await openGrant(res.headers.get("set-auth-grant")!, () => m.fake.subkeys.grant))?.payload;
      expect({ seq: next?.seq, at: next?.at }, where()).toEqual({ seq: o.grant.seq, at: ms(o.grant.at) });
      expect(decodeJwt(body.token), where()).toMatchObject({ iat: Math.floor((ms(o.grant.at) - 1000) / 1000), sub: "u", iss: ISSUER });
    } else reasons.add(o.why);
    s = s1;
  }
  return { refreshes, minted, reasons, cv2 };
}

describe("conformance: the model's traces replayed against the Worker module (§8)", () => {
  it("2 × 60 seeded walks of 60 steps (CONFORMANCE_SEEDS): the same decision, reason and effective point at every refresh", async () => {
    let refreshes = 0;
    let minted = 0;
    let cv2 = 0;
    const reasons = new Set<string>();
    for (const cfg of CONFIGS) {
      for (let seed = Number(process.env.CONFORMANCE_FROM ?? 1); seed <= SEEDS; seed++) {
        const r = await walk(cfg, seed, 60);
        refreshes += r.refreshes;
        minted += r.minted;
        cv2 += r.cv2;
        for (const x of r.reasons) reasons.add(x);
      }
    }
    // The walks reach both sides of every check the subset can trigger (a coverage floor, not a tuning target).
    expect(minted).toBeGreaterThan(refreshes / 4);
    expect([...reasons].sort()).toEqual(expect.arrayContaining(["claims-version", "invalidated", "reconfirm"]));
    // Two bumps close together are in the domain: grants on `cv2` are refreshed and compared.
    expect(cv2).toBeGreaterThan(0);
  }, 600_000);
});
