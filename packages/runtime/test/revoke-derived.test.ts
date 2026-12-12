// "Sign out everywhere"'s derived targets (#218 slice 7a′2, docs/design/catalog.md §7.2, K19, W22), in the build that
// ships (the `global` layout; the `buckets` layout is directory-upsert-switch.test.ts): every `fromAuth` kind whose claim
// the Auth DO knows reaches its shards, each only once the catalog holds it; a claim it does not know is reported
// `underived`, one it knows in part `partial`; a candidate the catalog does not hold is counted `uncataloged` (review A's
// A-M2: a live shard not registered yet), a shard that cannot be reached `failed`, a lookup that cannot answer
// `unresolved`; nothing comes from the request but the user id and the caller's own shards (cut first, as before).
import { evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { bucketOf, type DirLayout } from "@freecorps/ember-server";
import { ADMIN_API_LEVEL, ADMIN_FEATURES, handleAdminApi, type AdminDeps } from "../src/admin-api.ts";
import { RpcBudget } from "../src/directory-merge.ts";
import { readerLimits } from "../src/directory-reader.ts";
import { deriveRevokeTargets, fromAuthKinds, knownClaims, LEGACY_HAS_MAX, type RevokeCatalog } from "../src/revoke-targets.ts";
import type { Shard } from "../src/shard.ts";
import { connect, hello, is, shardStub, sleep, type Client } from "./helpers.ts";
import { config } from "./worker.ts";

const call = (body: unknown) =>
  SELF.fetch("http://ember/api/_ember/auth/revoke", { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, body: JSON.stringify(body) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as { ok: boolean; value: Record<string, unknown> } });

/** The Auth DO stand-in: what `revoke` answers per user, and what it was asked. */
type Admin = NonNullable<NonNullable<typeof config.auth>["admin"]>;
function withAdmin(claims: Record<string, Record<string, string[]> | undefined>, revoked = 2, partial?: string[]): string[] {
  const asked: string[] = [];
  const admin: Admin = {
    users: async () => ({ users: [], total: 0, next: null }),
    sessions: async () => [],
    revoke: async (_env, o) => {
      asked.push(o.userId);
      const c = claims[o.userId];
      return { revoked, ...(c ? { claims: c, ...(partial ? { partial } : {}) } : {}) };
    },
  };
  (config.auth as { admin?: Admin }).admin = admin;
  return asked;
}
afterEach(() => {
  delete (config.auth as { admin?: Admin }).admin;
});

/** A socket of `subject` on `shard`, subscribed (so a cut is observable as `authExpired`). */
async function socket(shard: string, subject: string): Promise<Client> {
  const c = await connect(shard);
  await hello(c, crypto.randomUUID(), `good:${subject}`);
  c.send({ t: "sub", qid: 1, fn: "messages:list", args: { channel: "c" } });
  await c.waitFor(is("snap"));
  return c;
}
/** Whether `global:main`'s legacy table lists `shard` now. */
const held = async (shard: string) => {
  const r = await (shardStub("global:main") as unknown as Shard).legacyHas([shard]);
  return "shards" in r && r.shards.includes(shard);
};
/**
 * A query round trip on `c`: frames on one socket are ordered, so once its answer is in, any `authExpired` a cut sent
 * before it is in `c.frames` too (no wall-clock wait behind a negative check).
 */
async function barrier(c: Client): Promise<void> {
  c.send({ t: "q", qid: 999, fn: "messages:list", args: { channel: "c" } });
  await c.waitFor((f) => f.t === "qres" && f.qid === 999);
}
/** Waits until `global:main`'s legacy table lists `shard` (its boot registers it in the `global` layout). */
async function registered(shard: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await held(shard)) return;
    await sleep(10);
  }
  throw new Error(`${shard} never registered`);
}

describe("deriveRevokeTargets (fakes)", () => {
  const kinds = new Map([
    ["org", ["org", "team"]],
    ["email", ["inbox"]],
    ["plan", ["plan"]],
  ]);
  const valid = (s: string) => /^[A-Za-z][A-Za-z0-9_]{0,63}:[^\s]{1,190}$/.test(s);
  const legacyOf = (held: string[], calls: string[][] = []): RevokeCatalog => ({
    layout: null,
    legacy: async (s) => (calls.push(s), s.filter((x) => held.includes(x))),
    bucket: async () => Promise.reject(new Error("no bucket in the global layout")),
    occupancy: async () => Promise.reject(new Error("no root in the global layout")),
  });
  /** `cut` that records what it is handed. */
  const cutter = () => {
    const cut: string[] = [];
    return { cut, f: async (s: string) => void cut.push(s) };
  };
  const derive = (o: Omit<Parameters<typeof deriveRevokeTargets>[0], "cut" | "valid" | "budget"> & { budget?: RpcBudget }, cut = cutter()) =>
    deriveRevokeTargets({ valid, budget: new RpcBudget(100), ...o, cut: cut.f });

  it("global layout: one shard per known value and kind, each cut once the legacy table holds it; the rest uncataloged; unknown claims underived", async () => {
    const calls: string[][] = [];
    const c = cutter();
    const out = await derive({ kinds, claims: { org: ["o1", "o2", "o3"], email: ["ana@x.test", "has space"], name: ["Ana"] }, catalog: legacyOf(["org:o1", "team:o2", "inbox:ana@x.test", "org:zzz"], calls) }, c);
    expect(out).toEqual({ shards: ["inbox:ana@x.test", "org:o1", "team:o2"], derived: { org: 1, team: 1, inbox: 1 }, underived: ["plan"], partial: [], uncataloged: { org: 2, team: 2 }, unresolved: [] });
    expect(c.cut.sort()).toEqual(out.shards);
    // One lookup for every candidate (an invalid name is never asked: it cannot exist).
    expect(calls).toEqual([["inbox:ana@x.test", "org:o1", "org:o2", "org:o3", "team:o1", "team:o2", "team:o3"]]);
  });

  it("no claims (an older auth package, a user row not found): every kind underived, no catalog call; a partial claim is reported", async () => {
    const calls: string[][] = [];
    expect(await derive({ kinds, claims: undefined, catalog: legacyOf([], calls) })).toEqual({ shards: [], derived: {}, underived: ["inbox", "org", "plan", "team"], partial: [], uncataloged: {}, unresolved: [] });
    expect(calls).toEqual([]);
    expect((await derive({ kinds, claims: { org: ["o1"] }, partial: ["org"], catalog: legacyOf(["org:o1"]) })).partial).toEqual(["org", "team"]);
  });

  it("a lookup that cannot answer, or a budget that runs out, leaves exactly its shards unresolved (never cut, never dropped)", async () => {
    const failing: RevokeCatalog = { ...legacyOf([]), legacy: async () => Promise.reject(new Error("global:main down")) };
    expect(await derive({ kinds, claims: { email: ["a@x.test"] }, catalog: failing })).toEqual({ shards: [], derived: { inbox: 0 }, underived: ["org", "plan", "team"], partial: [], uncataloged: {}, unresolved: ["inbox:a@x.test"] });
    // A moved legacy table in the global layout is not "none": the lookup did not answer.
    const moved: RevokeCatalog = { ...legacyOf([]), legacy: async () => "moved" };
    expect((await derive({ kinds, claims: { email: ["a@x.test"] }, catalog: moved })).unresolved).toEqual(["inbox:a@x.test"]);
    // 2 RPCs is the reserve: nothing left to spend.
    expect((await derive({ kinds, claims: { email: ["a@x.test"] }, catalog: legacyOf(["inbox:a@x.test"]), budget: new RpcBudget(2) })).unresolved).toEqual(["inbox:a@x.test"]);
  });

  it("the legacy lookup goes in chunks of LEGACY_HAS_MAX; a failed chunk leaves only its own names unresolved", async () => {
    const calls: string[][] = [];
    const orgs = Array.from({ length: LEGACY_HAS_MAX + 1 }, (_, i) => `o${String(i).padStart(4, "0")}`);
    const out = await derive({ kinds: new Map([["org", ["org"]]]), claims: { org: orgs }, catalog: legacyOf(["org:o0500"], calls) });
    expect(calls.map((c) => c.length)).toEqual([LEGACY_HAS_MAX, 1]);
    expect(out.shards).toEqual(["org:o0500"]);
    const second: RevokeCatalog = { ...legacyOf(["org:o0001"]), legacy: async (s) => (s.length === 1 ? Promise.reject(new Error("down")) : s.filter((x) => x === "org:o0001")) };
    const r = await derive({ kinds: new Map([["org", ["org"]]]), claims: { org: orgs }, catalog: second });
    expect([r.shards, r.unresolved, r.uncataloged]).toEqual([["org:o0001"], ["org:o0500"], { org: LEGACY_HAS_MAX - 1 }]);
  });

  describe("buckets layout", () => {
    const layout: DirLayout = { layout: "buckets", n: 16, incarnation: "inc-r", born: false };
    const all = new Set(Array.from({ length: 16 }, (_, b) => b));
    type Occ = { lossy: boolean; buckets: ReadonlySet<number> } | "down";
    const catalog = (o: { held: string[]; legacy: string[] | "moved" | "down"; occ?: Record<string, Occ> }, log: { asked: Array<[number, string]>; legacyCalls: string[][]; occ: string[] }): RevokeCatalog => ({
      layout,
      bucket: async (b, s) => (log.asked.push([b, s]), s === "inbox:broken" ? Promise.reject(new Error("bucket down")) : o.held.includes(s)),
      legacy: async (s) => {
        log.legacyCalls.push(s);
        if (o.legacy === "down") throw new Error("global:main down");
        return o.legacy === "moved" ? "moved" : s.filter((x) => (o.legacy as string[]).includes(x));
      },
      occupancy: async (grp) => {
        log.occ.push(grp);
        const a = o.occ?.[grp] ?? { lossy: false, buckets: all };
        return a === "down" ? Promise.reject(new Error("root down")) : a;
      },
    });
    const newLog = () => ({ asked: [] as Array<[number, string]>, legacyCalls: [] as string[][], occ: [] as string[] });
    const claims = { org: ["o1", "o2"], email: ["broken"] };
    const one = new Map([["org", ["org"]], ["email", ["inbox"]]]);

    it("dirGet on each shard's own bucket; the legacy table only for the ones not found (before open); a moved table holds none", async () => {
      const log = newLog();
      expect(await derive({ kinds: one, claims, catalog: catalog({ held: ["org:o1"], legacy: "moved" }, log) })).toEqual({ shards: ["org:o1"], derived: { org: 1, inbox: 0 }, underived: [], partial: [], uncataloged: { org: 1 }, unresolved: ["inbox:broken"] });
      expect(log.asked.sort()).toEqual([[bucketOf("inbox:broken", 16), "inbox:broken"], [bucketOf("org:o1", 16), "org:o1"], [bucketOf("org:o2", 16), "org:o2"]].sort());
      expect(log.legacyCalls).toEqual([["org:o2"]]);
      expect(log.occ.sort()).toEqual(["inbox", "org"]);
      // During migrate's pause (before open): a row still only in the legacy table is found there.
      expect((await derive({ kinds: one, claims, catalog: catalog({ held: ["org:o1"], legacy: ["org:o2"] }, newLog()) })).shards).toEqual(["org:o1", "org:o2"]);
      // global:main down: the ones no bucket holds are unresolved, not taken as absent; the found one is not listed.
      expect((await derive({ kinds: one, claims, catalog: catalog({ held: ["org:o1"], legacy: "down" }, newLog()) })).unresolved).toEqual(["inbox:broken", "org:o2"]);
    });

    it("a loss in any derived kind (the second one included), or an occupancy call that fails or is not budgeted, is lossy", async () => {
      const lossyOf = async (occ: Record<string, Occ>, budget = new RpcBudget(100)) => (await derive({ kinds: one, claims, catalog: catalog({ held: [], legacy: "moved", occ }, newLog()), budget })).lossy;
      expect(await lossyOf({})).toBeUndefined();
      expect(await lossyOf({ org: { lossy: true, buckets: all } })).toBe(true);
      // `inbox` sorts before `org`, `org` is the first candidate's kind: a loss in either kind is seen.
      expect(await lossyOf({ inbox: { lossy: true, buckets: all } })).toBe(true);
      expect(await lossyOf({ inbox: "down" })).toBe(true);
      expect(await lossyOf({}, new RpcBudget(3))).toBe(true);
    });

    it("a bucket the root does not list for the kind is not asked (§4.5), unless the kind is lossy", async () => {
      const log = newLog();
      const empty = { lossy: false, buckets: new Set<number>() };
      const r = await derive({ kinds: one, claims, catalog: catalog({ held: ["org:o1"], legacy: "moved", occ: { org: empty } }, log) });
      expect(log.asked.map(([, s]) => s)).toEqual(["inbox:broken"]);
      expect([r.shards, r.uncataloged]).toEqual([[], { org: 2 }]);
      const lossy = newLog();
      await derive({ kinds: one, claims, catalog: catalog({ held: ["org:o1"], legacy: "moved", occ: { org: { ...empty, lossy: true } } }, lossy) });
      expect(lossy.asked.map(([, s]) => s).sort()).toEqual(["inbox:broken", "org:o1", "org:o2"]);
    });
  });

  it("fromAuthKinds reads the functions' specs; knownClaims keeps only lists of strings within the cap", () => {
    expect(fromAuthKinds([{ shard: { kind: "org", fromClaim: "org" } }, { shard: { kind: "team", fromClaim: "org" } }, { shard: { kind: "room", fromArg: "roomId" } }, { shard: null }, { shard: { kind: "org", fromClaim: "org" } }])).toEqual(new Map([["org", ["org", "team"]]]));
    expect(knownClaims({ email: ["a"], org: [1], name: "x", big: Array.from({ length: 1001 }, () => "v") })).toEqual({ email: ["a"] });
    expect(knownClaims(null)).toBeUndefined();
    expect(knownClaims([["a"]])).toBeUndefined();
  });
});

describe("POST /api/_ember/auth/revoke, level 34 (`auth-revoke-derived`)", () => {
  it("is advertised (since level 34)", () => {
    expect(ADMIN_API_LEVEL).toBeGreaterThanOrEqual(34);
    expect(ADMIN_FEATURES).toContain("auth-revoke-derived");
  });

  /** The endpoint over fake deps: the Auth DO answers `answer`, `global:main`'s legacy table holds `held`. */
  async function fake(answer: Record<string, unknown>, held: (s: string[]) => string[], unreachable: string[], body: Record<string, unknown>, validShard = (s: string) => /^[a-z]+:\S+$/.test(s)) {
    const cut: string[] = [];
    const deps = {
      config: { ...config, auth: { verify: () => null, admin: { users: async () => ({}), sessions: async () => [], revoke: async () => answer } } },
      env: {},
      json: (b: unknown, status = 200) => Response.json(b, { status }),
      error: (status: number, code: string, message: string) => Response.json({ ok: false, error: { code, message } }, { status }),
      validShard,
      stub: () => ({ legacyHas: async (s: string[]) => ({ shards: held(s) }) }),
      revokeSockets: async (s: string) => {
        if (unreachable.includes(s)) throw new Error("unreachable");
        cut.push(s);
        return { sockets: 1 };
      },
    } as unknown as AdminDeps;
    const url = new URL("http://ember/api/_ember/auth/revoke");
    const res = (await handleAdminApi(new Request(url, { method: "POST", body: JSON.stringify({ userId: "ana", ...body }) }), url, deps))!;
    return { value: ((await res.json()) as { value: Record<string, unknown> }).value, cut };
  }

  it("an unreachable shard is reported `failed` (caller's or derived), the others are cut; nothing from the request but the user", async () => {
    const r = await fake({ revoked: 1, claims: { org: ["o1", "o2", "o3"] }, partial: ["org"] }, (s) => s.filter((x) => x !== "org:o3"), ["org:o2", "room:gone"], { shards: ["room:a", "room:gone"] });
    expect(r.value).toEqual({ revoked: 1, sockets: 2, shards: 4, derived: { org: 2 }, underived: ["inbox", "persona", "plan", "sess"], partial: ["org"], uncataloged: { org: 1 }, failed: ["org:o2", "room:gone"] });
    expect(r.cut.sort()).toEqual(["org:o1", "room:a"]);
  });

  it("the caller's shards are cut first: a derivation that spends the whole budget never starves them (review A, A-m3)", async () => {
    const orgs = Array.from({ length: 1000 }, (_, i) => `o${i}`);
    const r = await fake({ revoked: 1, claims: { org: orgs } }, (s) => s, [], { shards: ["room:mine"] });
    expect(r.cut[0]).toBe("room:mine");
    // The invocation's RPCs less the reserve: the caller's cut, 2 legacy chunks, then cuts until it runs out, the rest failed.
    const usable = readerLimits.rpcs - 2;
    expect(r.value).toMatchObject({ sockets: usable - 2, shards: 1001, derived: { org: 1000 } });
    expect((r.value.failed as string[]).length).toBe(1000 - (usable - 3));
  });

  it("a derivation that throws still answers: what was cut stays cut, and every kind is underived (review A, A-m4)", async () => {
    // Every catalog call is caught inside the derivation; a throw from anything else (here the name check) is not.
    const valid = (s: string) => {
      if (s.startsWith("org:")) throw new Error("unexpected");
      return true;
    };
    const r = await fake({ revoked: 1, claims: { org: ["o1"] } }, (s) => s, [], { shards: ["room:a"] }, valid);
    expect(r.value).toEqual({ revoked: 1, sockets: 1, shards: 1, derived: {}, underived: ["inbox", "org", "persona", "plan", "sess"] });
    expect(r.cut).toEqual(["room:a"]);
  });

  it("global layout: exact targets per fromAuth kind, only shards that exist; others' sockets, custom claims and sid untouched", async () => {
    const id = crypto.randomUUID().slice(0, 8);
    const ana = `ana-${id}`;
    const email = `${ana}@x.test`;
    const asked = withAdmin({ [ana]: { org: [`o1-${id}`, `o2-${id}`, `o3-${id}`], email: [email], name: [`Ana-${id}`], emailVerified: [] } });
    // ana's sockets on her two orgs, her inbox and her persona; a `plan` shard (custom claim) and another user's socket.
    const mine = await Promise.all([`org:o1-${id}`, `org:o2-${id}`, `inbox:${email}`, `persona:Ana-${id}`].map((s) => socket(s, ana)));
    const plan = await socket(`plan:pro-${id}`, ana);
    const bia = await socket(`org:o1-${id}`, `bia-${id}`);
    for (const s of [`org:o1-${id}`, `org:o2-${id}`, `inbox:${email}`, `persona:Ana-${id}`, `plan:pro-${id}`]) await registered(s);
    // The caller sends nothing: the derived targets alone reach every one of ana's shards. `org:o3` never existed:
    // looked up, absent, counted, not cut (cutting would create it).
    const r = await json(await call({ userId: ana }));
    expect(r).toEqual({ status: 200, body: { ok: true, value: { revoked: 2, sockets: 4, shards: 4, derived: { org: 2, inbox: 1, persona: 1 }, underived: ["plan", "sess"], uncataloged: { org: 1 } } } });
    expect(asked).toEqual([ana]);
    for (const c of mine) await c.waitFor(is("authExpired"));
    for (const c of [plan, bia]) {
      await barrier(c);
      expect(c.frames.some((f) => f.t === "authExpired")).toBe(false);
    }
    expect(await held(`org:o3-${id}`)).toBe(false);
    for (const c of [...mine, plan, bia]) c.close();
  });

  it("review A's A-M2: a live derived shard the catalog does not list yet is not cut (that would create it) but reported `uncataloged`", async () => {
    const id = crypto.randomUUID().slice(0, 8);
    const ana = `ana-${id}`;
    const shard = `org:o1-${id}`;
    withAdmin({ [ana]: { org: [`o1-${id}`] } });
    const c = await socket(shard, ana);
    await registered(shard);
    // Its legacy row gone (a restore of global:main to before the registration, or one not committed yet): the shard
    // keeps serving ana's socket meanwhile.
    await runInDurableObject(shardStub("global:main"), (_i: Shard, state) => void state.storage.sql.exec("DELETE FROM _ember_shard_directory WHERE shard = ?", shard));
    const r = await json(await call({ userId: ana }));
    expect(r.body.value).toEqual({ revoked: 2, sockets: 0, shards: 0, derived: { org: 0 }, underived: ["inbox", "persona", "plan", "sess"], uncataloged: { org: 1 } });
    await barrier(c);
    expect(c.frames.some((f) => f.t === "authExpired")).toBe(false);
    c.close();
  });

  it("a derived shard refused by a newer runtime is reported failed; the rest are cut; a user the Auth DO does not find derives nothing", async () => {
    const id = crypto.randomUUID().slice(0, 8);
    const ana = `ana-${id}`;
    withAdmin({ [ana]: { org: [`ok-${id}`, `ahead-${id}`] } });
    const ok = await socket(`org:ok-${id}`, ana);
    const ahead = await socket(`org:ahead-${id}`, ana);
    for (const s of [`org:ok-${id}`, `org:ahead-${id}`]) await registered(s);
    ahead.close();
    await runInDurableObject(shardStub(`org:ahead-${id}`), (_i: Shard, state) => void state.storage.sql.exec("UPDATE _ember_rt_meta SET v = '999' WHERE k = 'rt_schema'"));
    await evictDurableObject(shardStub(`org:ahead-${id}`));
    const r = await json(await call({ userId: ana }));
    expect(r.body.value).toEqual({ revoked: 2, sockets: 1, shards: 2, derived: { org: 2 }, underived: ["inbox", "persona", "plan", "sess"], failed: [`org:ahead-${id}`] });
    await ok.waitFor(is("authExpired"));
    ok.close();
    // Not found by the Auth DO: no claims, every kind underived, the caller's shards still cut as before.
    const who = await json(await call({ userId: `ghost-${id}`, shards: [`org:ok-${id}`] }));
    expect(who.body.value).toEqual({ revoked: 2, sockets: 0, shards: 1, derived: {}, underived: ["inbox", "org", "persona", "plan", "sess"] });
  });

  it("one session not found: nothing is cut or derived (today's answer)", async () => {
    withAdmin({ ana: { org: ["o1"] } }, 0);
    expect((await json(await call({ userId: "ana", sessionId: "s1", shards: ["org:o1"] }))).body.value).toEqual({ revoked: 0, sockets: 0, shards: 1 });
  });
});
