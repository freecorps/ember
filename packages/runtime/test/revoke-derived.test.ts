// "Sign out everywhere"'s derived targets (#218 slice 7a′2, docs/design/catalog.md §7.2, K19, W22), in the build that
// ships (the `global` layout; the `buckets` layout is directory-upsert-switch.test.ts): every `fromAuth` kind whose claim
// the Auth DO knows reaches its shards, each only once the catalog holds it; custom claims and `sid` are reported
// `underived`; a shard that cannot be reached is reported `failed`, a lookup that cannot answer `unresolved`; nothing
// comes from the request but the user id and the caller's own shards (cut as before).
import { evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { bucketOf, type DirLayout } from "@freecorps/ember-server";
import { ADMIN_API_LEVEL, ADMIN_FEATURES, handleAdminApi, type AdminDeps } from "../src/admin-api.ts";
import { RpcBudget } from "../src/directory-merge.ts";
import { deriveRevokeTargets, fromAuthKinds, knownClaims, LEGACY_HAS_MAX, LegacyMoved, type RevokeCatalog } from "../src/revoke-targets.ts";
import type { Shard } from "../src/shard.ts";
import { connect, hello, is, shardStub, sleep, type Client } from "./helpers.ts";
import { config } from "./worker.ts";

const call = (body: unknown) =>
  SELF.fetch("http://ember/api/_ember/auth/revoke", { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, body: JSON.stringify(body) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as { ok: boolean; value: Record<string, unknown> } });

/** The Auth DO stand-in: what `revoke` answers per user, and what it was asked. */
type Admin = NonNullable<NonNullable<typeof config.auth>["admin"]>;
function withAdmin(claims: Record<string, Record<string, string[]> | undefined>, revoked = 2): string[] {
  const asked: string[] = [];
  const admin: Admin = {
    users: async () => ({ users: [], total: 0, next: null }),
    sessions: async () => [],
    revoke: async (_env, o) => {
      asked.push(o.userId);
      const c = claims[o.userId];
      return { revoked, ...(c ? { claims: c } : {}) };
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
/** Waits until `global:main`'s legacy table lists `shard` (its boot registers it in the `global` layout). */
async function registered(shard: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if ((await (shardStub("global:main") as unknown as Shard).legacyHas([shard])).includes(shard)) return;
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
    lossy: async () => Promise.reject(new Error("no root in the global layout")),
  });

  it("global layout: one shard per known value and kind, only those the legacy table holds; unknown claims underived", async () => {
    const calls: string[][] = [];
    const out = await deriveRevokeTargets({
      kinds,
      claims: { org: ["o1", "o2", "o3"], email: ["ana@x.test", "has space"], name: ["Ana"] },
      valid,
      catalog: legacyOf(["org:o1", "team:o2", "inbox:ana@x.test", "org:zzz"], calls),
      budget: new RpcBudget(100),
    });
    expect(out).toEqual({ shards: ["inbox:ana@x.test", "org:o1", "team:o2"], derived: { org: 1, team: 1, inbox: 1 }, underived: ["plan"], unresolved: [] });
    // One lookup for every candidate (an invalid name is never asked: it cannot exist).
    expect(calls).toEqual([["inbox:ana@x.test", "org:o1", "org:o2", "org:o3", "team:o1", "team:o2", "team:o3"]]);
  });

  it("no claims (an older auth package, a user row not found): every kind underived, no catalog call", async () => {
    const calls: string[][] = [];
    expect(await deriveRevokeTargets({ kinds, claims: undefined, valid, catalog: legacyOf([], calls), budget: new RpcBudget(100) })).toEqual({ shards: [], derived: {}, underived: ["inbox", "org", "plan", "team"], unresolved: [] });
    expect(calls).toEqual([]);
  });

  it("a lookup that cannot answer, or a budget that runs out, leaves its shards unresolved (never cut, never dropped)", async () => {
    const failing: RevokeCatalog = { ...legacyOf([]), legacy: async () => Promise.reject(new Error("global:main down")) };
    expect(await deriveRevokeTargets({ kinds, claims: { email: ["a@x.test"] }, valid, catalog: failing, budget: new RpcBudget(100) })).toEqual({ shards: [], derived: { inbox: 0 }, underived: ["org", "plan", "team"], unresolved: ["inbox:a@x.test"] });
    // A moved legacy table in the global layout is not "none": the lookup did not answer.
    const moved: RevokeCatalog = { ...legacyOf([]), legacy: async () => Promise.reject(new LegacyMoved()) };
    expect((await deriveRevokeTargets({ kinds, claims: { email: ["a@x.test"] }, valid, catalog: moved, budget: new RpcBudget(100) })).unresolved).toEqual(["inbox:a@x.test"]);
    // 2 RPCs is the reserve: nothing left to spend.
    expect((await deriveRevokeTargets({ kinds, claims: { email: ["a@x.test"] }, valid, catalog: legacyOf(["inbox:a@x.test"]), budget: new RpcBudget(2) })).unresolved).toEqual(["inbox:a@x.test"]);
  });

  it("the legacy lookup goes in chunks of LEGACY_HAS_MAX", async () => {
    const calls: string[][] = [];
    const orgs = Array.from({ length: LEGACY_HAS_MAX + 1 }, (_, i) => `o${String(i).padStart(4, "0")}`);
    const out = await deriveRevokeTargets({ kinds: new Map([["org", ["org"]]]), claims: { org: orgs }, valid, catalog: legacyOf(["org:o0500"], calls), budget: new RpcBudget(100) });
    expect(calls.map((c) => c.length)).toEqual([LEGACY_HAS_MAX, 1]);
    expect(out.shards).toEqual(["org:o0500"]);
  });

  it("buckets layout: dirGet on each shard's own bucket; the legacy table only for the ones not found (before open); lossy", async () => {
    const layout: DirLayout = { layout: "buckets", n: 16, incarnation: "inc-r", born: false };
    const asked: Array<[number, string]> = [];
    const legacyCalls: string[][] = [];
    const catalog = (o: { held: string[]; legacy: string[] | "moved" | "down"; lossy: boolean | "down" }): RevokeCatalog => ({
      layout,
      bucket: async (b, s) => (asked.push([b, s]), s === "inbox:broken" ? Promise.reject(new Error("bucket down")) : o.held.includes(s)),
      legacy: async (s) => {
        legacyCalls.push(s);
        if (o.legacy === "moved") throw new LegacyMoved();
        if (o.legacy === "down") throw new Error("global:main down");
        return s.filter((x) => (o.legacy as string[]).includes(x));
      },
      lossy: async () => (o.lossy === "down" ? Promise.reject(new Error("root down")) : o.lossy),
    });
    const claims = { org: ["o1", "o2"], email: ["broken"] };
    const one = new Map([["org", ["org"]], ["email", ["inbox"]]]);
    // After `open`: global:main refuses (moved), so a shard no bucket holds is simply absent.
    expect(await deriveRevokeTargets({ kinds: one, claims, valid, catalog: catalog({ held: ["org:o1"], legacy: "moved", lossy: false }), budget: new RpcBudget(100) })).toEqual({ shards: ["org:o1"], derived: { org: 1, inbox: 0 }, underived: [], unresolved: ["inbox:broken"] });
    expect(asked.sort()).toEqual([[bucketOf("inbox:broken", 16), "inbox:broken"], [bucketOf("org:o1", 16), "org:o1"], [bucketOf("org:o2", 16), "org:o2"]].sort());
    expect(legacyCalls).toEqual([["org:o2"]]);
    // During migrate's pause (before open): a row still only in the legacy table is found there.
    expect((await deriveRevokeTargets({ kinds: one, claims, valid, catalog: catalog({ held: ["org:o1"], legacy: ["org:o2"], lossy: false }), budget: new RpcBudget(100) })).shards).toEqual(["org:o1", "org:o2"]);
    // global:main down: the ones no bucket holds are unresolved, not taken as absent.
    expect((await deriveRevokeTargets({ kinds: one, claims, valid, catalog: catalog({ held: ["org:o1"], legacy: "down", lossy: false }), budget: new RpcBudget(100) })).unresolved).toEqual(["inbox:broken", "org:o2"]);
    // The root's loss flag, and a root that cannot say: lossy either way.
    expect((await deriveRevokeTargets({ kinds: one, claims, valid, catalog: catalog({ held: [], legacy: "moved", lossy: true }), budget: new RpcBudget(100) })).lossy).toBe(true);
    expect((await deriveRevokeTargets({ kinds: one, claims, valid, catalog: catalog({ held: [], legacy: "moved", lossy: "down" }), budget: new RpcBudget(100) })).lossy).toBe(true);
    expect(await deriveRevokeTargets({ kinds: one, claims, valid, catalog: catalog({ held: [], legacy: "moved", lossy: false }), budget: new RpcBudget(100) })).not.toHaveProperty("lossy");
  });

  it("fromAuthKinds reads the functions' specs; knownClaims keeps only lists of strings within the cap", () => {
    expect(fromAuthKinds([{ shard: { kind: "org", fromClaim: "org" } }, { shard: { kind: "team", fromClaim: "org" } }, { shard: { kind: "room", fromArg: "roomId" } }, { shard: null }, { shard: { kind: "org", fromClaim: "org" } }])).toEqual(new Map([["org", ["org", "team"]]]));
    expect(knownClaims({ email: ["a"], org: [1], name: "x", big: Array.from({ length: 1001 }, () => "v") })).toEqual({ email: ["a"] });
    expect(knownClaims(null)).toBeUndefined();
    expect(knownClaims([["a"]])).toBeUndefined();
  });
});

describe("POST /api/_ember/auth/revoke, level 34 (`auth-revoke-derived`)", () => {
  it("is advertised", () => {
    expect(ADMIN_API_LEVEL).toBe(34);
    expect(ADMIN_FEATURES).toContain("auth-revoke-derived");
  });

  it("an unreachable shard is reported `failed` (caller's or derived), the others are cut; nothing from the request but the user", async () => {
    const cut: string[] = [];
    const deps = {
      config: { ...config, auth: { verify: () => null, admin: { users: async () => ({}), sessions: async () => [], revoke: async () => ({ revoked: 1, claims: { org: ["o1", "o2"] } }) } } },
      env: {},
      json: (b: unknown, status = 200) => Response.json(b, { status }),
      error: (status: number, code: string, message: string) => Response.json({ ok: false, error: { code, message } }, { status }),
      validShard: (s: string) => /^[a-z]+:\S+$/.test(s),
      stub: () => ({ legacyHas: async (s: string[]) => s }),
      revokeSockets: async (s: string) => {
        if (s === "org:o2" || s === "room:gone") throw new Error("unreachable");
        cut.push(s);
        return { sockets: 1 };
      },
    } as unknown as AdminDeps;
    const url = new URL("http://ember/api/_ember/auth/revoke");
    const res = (await handleAdminApi(new Request(url, { method: "POST", body: JSON.stringify({ userId: "ana", shards: ["room:a", "room:gone"] }) }), url, deps))!;
    expect(await res.json()).toEqual({ ok: true, value: { revoked: 1, sockets: 2, shards: 4, derived: { org: 2 }, underived: ["inbox", "persona", "plan", "sess"], failed: ["org:o2", "room:gone"] } });
    expect(cut.sort()).toEqual(["org:o1", "room:a"]);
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
    // The caller sends nothing: the derived targets alone reach every one of ana's shards.
    const r = await json(await call({ userId: ana }));
    expect(r).toEqual({ status: 200, body: { ok: true, value: { revoked: 2, sockets: 4, shards: 4, derived: { org: 2, inbox: 1, persona: 1 }, underived: ["plan", "sess"] } } });
    expect(asked).toEqual([ana]);
    for (const c of mine) await c.waitFor(is("authExpired"));
    await sleep(50);
    for (const c of [plan, bia]) expect(c.frames.some((f) => f.t === "authExpired")).toBe(false);
    // `org:o3` never existed: revoking did not create it (no registration).
    await sleep(50);
    expect(await (shardStub("global:main") as unknown as Shard).legacyHas([`org:o3-${id}`])).toEqual([]);
    for (const c of [...mine, plan, bia]) c.close();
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
