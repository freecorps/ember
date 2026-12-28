/**
 * Per-shard refresh in the Worker (#217 c4b, docs/design/auth-sharding.md §7.2, D-84), over fake Auth shards (one
 * `FakeAuth` per shard, each with its own keys and feed): `shardedRefresh` gives every shard its own path (snapshot,
 * pages, filter, keys, admission, colo keys), a grant is refreshed from its own shard's snapshot and keys only, a reset
 * from a remote write is read by the caller's session's shard's path (a forged tag reaches only the forger's own entry),
 * windows of P = 4 and P = 16 pages serve the same grants, a filter of 2¹⁹·P bits is read at its own width, and the
 * isolate holds 268 pages and ≈ 32.9 MB at N = 64 with every window full (shard 0 its 16 at every N).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { randomBucketOf, requestCredential, shardOf, tag, taggedRandom, TAGGED_LENGTH } from "../../src/routing.ts";
import { feedPagesOf, filterBytesOf } from "../../src/refresh/feed.ts";
import { b64url, FILTER_BYTES, filterIndex, hashRowKey, PAGE_SIZE, ROW_BYTES } from "../../src/refresh/wire.ts";
import { RefreshPath, shardedRefresh, type ShardedRefresh } from "../../src/refresh/worker-path.ts";
import { authCookiesOf } from "../../src/refresh/cookie.ts";
import { keyOfOp, type RemoteOp } from "../../src/shards/router.ts";
import { serializeSignedCookie } from "better-call";
import { FakeAuth, FakeCache, gate, ISSUER, PROJECT, A, SECRET, SETTLED, T0, pathOptions, refresh, tokenRequest, type Clock } from "./refresh-fake-do.ts";

let worlds = 0;
const tokenOn = (k: number, n: number) => taggedRandom(randomBucketOf(k, n));
const kcUnder = async (fake: FakeAuth, token: string) => b64url(new Uint8Array(await crypto.subtle.sign("HMAC", fake.subkeys.cache, new TextEncoder().encode(token))));

/** `n` fake shards, a colo cache, and isolates (`shardedRefresh` over them); every world has its own binding name. */
async function world(n: number, settings: Record<string, unknown> = {}) {
  const clock: Clock = { t: T0 };
  const fakes = await Promise.all(Array.from({ length: n }, () => new FakeAuth(clock).init()));
  const cache = new FakeCache(clock);
  const binding = `AUTH_SHARDED_${++worlds}`;
  const isolate = (): ShardedRefresh => {
    // `sharedRefreshPath` keeps one path per module and key: another isolate is one more (unread) settings field, so it
    // gets its own paths over the same colo keys.
    const { stub: _stub, ...o } = pathOptions(fakes[0]!, clock, { cache: () => cache, waits: SETTLED });
    return shardedRefresh({ binding, instance: "auth" }, n, { ...o, settings: { ...o.settings, ...settings, isolate: ++worlds } as typeof o.settings, stub: (_env, k) => fakes[k]! });
  };
  return { clock, fakes, cache, isolate };
}

const send = async (s: ShardedRefresh, k: number, req: Request) => {
  const path = s.pathOf(k);
  const before = structuredClone(path.stats);
  const r = await s.send(req, k, {}, undefined, undefined);
  const body = r.headers.get("content-type")?.includes("json") ? ((await r.json()) as { token?: string }) : {};
  const reason = (Object.keys(path.stats.refreshFallbacks) as Array<keyof typeof before.refreshFallbacks>).find((x) => path.stats.refreshFallbacks[x] > before.refreshFallbacks[x]) ?? null;
  return { minted: path.stats.refreshes > before.refreshes, reason, jwt: body.token, grant: r.headers.get("set-auth-grant"), status: r.status };
};
const calls = (fakes: FakeAuth[]) => fakes.map((f) => f.calls.signingKey + f.calls.invalidations + f.calls.spill + f.calls.handle);

describe("per-shard paths (§7.2, D-c7)", () => {
  it("a grant issued on shard k is refreshed from shard k's snapshot and keys only", async () => {
    const N = 4;
    const { fakes, isolate } = await world(N);
    const s = isolate();
    for (let k = 0; k < N; k++) {
      const token = tokenOn(k, N);
      const before = calls(fakes);
      const r = await send(s, k, tokenRequest({ token, grant: await fakes[k]!.grant(token) }));
      expect(r.minted, `shard ${k}`).toBe(true);
      // Signed by shard k's JWT key; only shard k's DO was read.
      expect((await fakes[k]!.verify(r.jwt!)).payload.sub).toBe("u1");
      expect(calls(fakes).map((c, j) => c - before[j]!).map((d, j) => (j === k ? d > 0 : d === 0))).toEqual([true, true, true, true]);
      expect(s.pathOf(k).stats.refreshes).toBe(1);
    }
    expect(s.stats().refreshes).toBe(N);
    // Each path holds its own snapshot and keys: four epochs' worth of objects, none shared.
    expect(new Set([0, 1, 2, 3].map((k) => s.pathOf(k)))).toHaveProperty("size", 4);
    expect([0, 1, 2, 3].map((k) => s.pathOf(k).feed!.kid)).toEqual(["g1", "g1", "g1", "g1"]);
  });

  it("another shard's grant (same kid, another key) is refused, and a revocation on one shard leaves the others' grants alone", async () => {
    const N = 4;
    const { clock, fakes, isolate } = await world(N);
    const s = isolate();
    const t1 = tokenOn(1, N);
    const t2 = tokenOn(2, N);
    // Shard 1's grant presented to shard 2's path: its MAC is not under shard 2's grant key.
    expect(await send(s, 2, tokenRequest({ token: t1, grant: await fakes[1]!.grant(t1) }))).toMatchObject({ minted: false, reason: "bad-grant" });
    const g1 = await fakes[1]!.grant(t1);
    const g2 = await fakes[2]!.grant(t2);
    expect((await send(s, 1, tokenRequest({ token: t1, grant: g1 }))).minted).toBe(true);
    expect((await send(s, 2, tokenRequest({ token: t2, grant: g2 }))).minted).toBe(true);
    // Both grants name session s1 of user u1 (each shard's own ids); shard 2 revokes its own.
    fakes[2]!.write("s:s1");
    clock.t += A;
    expect((await send(s, 2, tokenRequest({ token: t2, grant: g2 }))).minted).toBe(false);
    expect((await send(s, 1, tokenRequest({ token: t1, grant: g1 }))).minted).toBe(true);
  });

  it("colo keys name each shard's Auth DO: shard 0's are N = 1's", async () => {
    const N = 4;
    const { fakes, cache, isolate } = await world(N);
    const s = isolate();
    for (let k = 0; k < N; k++) {
      const token = tokenOn(k, N);
      await send(s, k, tokenRequest({ token, grant: await fakes[k]!.grant(token) }));
    }
    const instances = new Set(cache.keys("feed").map((key) => decodeURIComponent(key.split("/__ember/auth/feed/")[1]!.split("/")[0]!)));
    const binding = [...instances].find((i) => !i.includes(":"))!.split("/")[1]!;
    expect([...instances].sort()).toEqual([`${PROJECT}/${binding}/auth`, `${PROJECT}/${binding}/auth:1`, `${PROJECT}/${binding}/auth:2`, `${PROJECT}/${binding}/auth:3`]);
  });

  it("a legacy (untagged) token is shard 0's", async () => {
    const { fakes, isolate } = await world(4);
    const s = isolate();
    const legacy = "legacytoken0123456789abcdefghijklmnop";
    expect(shardOf(legacy, 4)).toBe(0);
    expect((await send(s, 0, tokenRequest({ token: legacy, grant: await fakes[0]!.grant(legacy) }))).minted).toBe(true);
  });
});

describe("a remote write's reset (§7.2, D-77, D-84)", () => {
  const N = 4;
  const H = 1;
  const X = 2;
  let w: Awaited<ReturnType<typeof world>>;
  let token: string;
  const grantKeyIn = async (k: number, t: string) => cacheKeyOf(w.cache, k, await kcUnder(w.fakes[k]!, t));
  const write = (k: number, t: string, path = "/organization/accept-invitation") =>
    new Request(`${ISSUER}/api/auth${path}`, { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: "{}" });

  beforeEach(async () => {
    w = await world(N);
    token = tokenOn(H, N);
    // Shard H answers a grant on a /token without one, which the path puts in H's colo entries.
    for (const f of w.fakes) f.answerHeaders = async (req) => (new URL(req.url).pathname.endsWith("/token") ? { "x-ember-refresh": await f.grant(new Headers(req.headers).get("authorization")!.slice(7), {}, req) } : {});
  });

  it("the executing shard's answer carries H's Kc(token): H's colo grant is deleted, by a warm and by a cold isolate", async () => {
    for (const warm of [true, false]) {
      const a = w.isolate();
      // The first round's DO answer puts the grant; the second round's /token is served from it.
      expect(await send(a, H, tokenRequest({ token }))).toMatchObject(warm ? { minted: false, reason: "no-grant" } : { minted: true });
      const key = await grantKeyIn(H, token);
      expect(w.cache.entries.has(key)).toBe(true);
      // The executing shard X answers what H's remote write answered it: `Kc(token)` under H's grant key.
      w.fakes[X]!.answerHeaders = async () => ({ "x-ember-grant-reset": await kcUnder(w.fakes[H]!, token) });
      const b = warm ? a : w.isolate();
      const keys = w.fakes.map((f) => f.calls.signingKey);
      const r = await send(b, X, write(X, token));
      expect(r.grant).toBe("");
      expect(w.cache.entries.has(key), warm ? "warm" : "cold").toBe(false);
      // No key fetched for it, on any shard: the value names the entry.
      expect(w.fakes.map((f, k) => f.calls.signingKey - keys[k]!)).toEqual([0, 0, 0, 0]);
      w.fakes[X]!.answerHeaders = null;
      // The next /token takes the DO path on H (read-your-writes), never a stale colo grant.
      expect(await send(w.isolate(), H, tokenRequest({ token }))).toMatchObject({ minted: false, reason: "no-grant" });
    }
  });

  it("an older answer's \"1\" is read by H's path, whose key computes Kc(token); X's path would compute another", async () => {
    const a = w.isolate();
    await send(a, H, tokenRequest({ token }));
    // X's path holds a key too (its own session's refresh), so a wrong path would delete X's entry name, not H's.
    const other = tokenOn(X, N);
    await send(a, X, tokenRequest({ token: other, grant: await w.fakes[X]!.grant(other) }));
    const key = await grantKeyIn(H, token);
    expect(w.cache.entries.has(key)).toBe(true);
    w.fakes[X]!.answerHeaders = async () => ({ "x-ember-grant-reset": "1" });
    await send(a, X, write(X, token));
    expect(w.cache.entries.has(key)).toBe(false);
  });

  it("a forged tag reaches only the forger's own entry, never another user's", async () => {
    const a = w.isolate();
    // The victim, homed on H, holds a colo grant.
    await send(a, H, tokenRequest({ token }));
    const victimKey = await grantKeyIn(H, token);
    // The forger's token is homed on shard 3; they rewrite its tag to name H, and send a write there and elsewhere.
    const own = tokenOn(3, N);
    const forged = tag(randomBucketOf(H, N)) + own.slice(TAGGED_LENGTH - 29);
    expect(shardOf(forged, N)).toBe(H);
    for (const k of [H, X, 3]) {
      // Worst case: the shard answers a reset (`"1"`, then a value) whatever the request.
      for (const reset of ["1", await kcUnder(w.fakes[H]!, forged)]) {
        w.fakes[k]!.answerHeaders = async () => ({ "x-ember-grant-reset": reset });
        await send(a, k, write(k, forged, "/update-user"));
        w.fakes[k]!.answerHeaders = null;
      }
    }
    expect(w.cache.entries.has(victimKey)).toBe(true);
    // The victim's next /token is still served in the Worker from its colo grant: no DO call.
    const handles = w.fakes[H]!.calls.handle;
    expect((await send(w.isolate(), H, tokenRequest({ token }))).minted).toBe(true);
    expect(w.fakes[H]!.calls.handle).toBe(handles);
  });

  it("a bad bearer that routes to X beside a valid session cookie of H: the reset lands on H's entry (review A m1)", async () => {
    const c = await world(N, { cookie: {} });
    for (const f of c.fakes) f.answerHeaders = async (req) => (new URL(req.url).pathname.endsWith("/token") ? { "x-ember-refresh": await f.grant(token, {}, req) } : {});
    w = c;
    const a = c.isolate();
    // The session's colo grant on H, as a /token without a grant leaves it.
    await send(a, H, tokenRequest({ token }));
    const key = await grantKeyIn(H, token);
    expect(c.cache.entries.has(key)).toBe(true);
    // The bearer is tagged for X and does not verify; the DO and the refresh path read the cookie's token instead.
    const bad = `${tokenOn(X, N)}.${"A".repeat(43)}=`;
    const name = authCookiesOf({}, { prefix: PROJECT, issuer: ISSUER, basePath: "/api/auth", cookieCacheMaxAge: undefined }).sessionToken.name;
    const cookie = (await serializeSignedCookie(name, token, SECRET)).split(";")[0]!;
    const headers = { authorization: `Bearer ${bad}`, cookie };
    expect(shardOf(requestCredential(new Headers(headers), PROJECT).session!, N)).toBe(X);
    // X's DO answers what O's would after the remote write to H: H's Kc(token).
    c.fakes[X]!.answerHeaders = async () => ({ "x-ember-grant-reset": await kcUnder(c.fakes[H]!, token) });
    for (const route of ["/token", "/get-session"]) {
      await send(a, H, tokenRequest({ token }));
      expect(c.cache.entries.has(key), route).toBe(true);
      const r = await send(a, X, new Request(`${ISSUER}/api/auth${route}`, { headers }));
      expect(r.grant, route).toBe("");
      expect(c.cache.entries.has(key), route).toBe(false);
    }
  });

  it("the refused colo grants are an isolate's 10,000: 10,000 / N per shard's path, one shard's never another's (review A m4)", async () => {
    const n = 64;
    const cap = Math.floor(10_000 / n);
    const c = await world(n);
    const granting = (f: FakeAuth) => (f.answerHeaders = async (req) => (new URL(req.url).pathname.endsWith("/token") ? { "x-ember-refresh": await f.grant(new Headers(req.headers).get("authorization")!.slice(7), {}, req) } : {}));
    c.fakes.forEach(granting);
    const a = c.isolate();
    const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
    /** A session on shard `k` with a colo grant, whose reset's delete fails: refused by `k`'s path after `more` others, or not. */
    const refusedOn = async (k: number, more: number) => {
      const t = tokenOn(k, n);
      expect((await send(a, k, tokenRequest({ token: t }))).grant).toMatch(/^eg1\./);
      c.fakes[k]!.answerHeaders = async () => ({ "x-ember-grant-reset": await kcUnder(c.fakes[k]!, t) });
      c.cache.failing = true;
      await send(a, k, write(k, t));
      c.cache.failing = false;
      await fill(k, more);
      return (await send(a, k, tokenRequest({ token: t }))).minted === false;
    };
    /** `count` failed deletes on shard `k`'s path of entries no session holds. */
    const fill = async (k: number, count: number) => {
      const t = tokenOn(k, n);
      c.cache.failing = true;
      for (let i = 0; i < count; i++) {
        const kc = random();
        c.fakes[k]!.answerHeaders = async () => ({ "x-ember-grant-reset": kc });
        await send(a, k, write(k, t));
      }
      c.cache.failing = false;
      granting(c.fakes[k]!);
    };
    expect(cap).toBe(156);
    await fill(1, cap - 1);
    // The path's last slot: refused, and so is the next one, for which the first goes.
    expect(await refusedOn(1, 0)).toBe(true);
    expect(await refusedOn(1, 0)).toBe(true);
    // With as many after it as there are slots, the colo grant serves until the snapshot covers the write (b6-22's bound).
    expect(await refusedOn(1, cap - 1)).toBe(true);
    expect(await refusedOn(1, cap)).toBe(false);
    // Shard 2's path has its own slots.
    expect(await refusedOn(2, 0)).toBe(true);
    await fill(1, cap);
    expect(await refusedOn(2, 0)).toBe(true);
  }, 60_000);
});

describe("a cold read's waits (RefreshPathOptions.waits, the tests' seam)", () => {
  it("production's waits: a key read held past them takes the DO path; the tests' waits: it mints once the read answers", async () => {
    for (const waits of ["production", SETTLED] as const) {
      const clock: Clock = { t: T0 };
      const fake = await new FakeAuth(clock).init();
      const path = new RefreshPath({ ...pathOptions(fake, clock, { waits }), compact: true });
      const held = gate<void>();
      fake.keyGate = held.p;
      const pending = refresh(path, tokenRequest({ grant: await fake.grant("tok0123456789abcdefghijklmnopqrstu") }));
      if (waits !== "production") {
        // Released while the request waits: it decides by what the shard serves.
        held.resolve();
        expect(await pending).toMatchObject({ minted: true });
      } else {
        // Released only after the answer: the 500 ms cold wait has run out with the read still held.
        expect(await pending).toMatchObject({ minted: false, reason: "no-key" });
        held.resolve();
      }
    }
  });
});

describe("one isolate's paths (review A m3)", () => {
  it("emberAuthLazy and the emberAuth it loads share one ShardedRefresh: its counters are every shard's", async () => {
    const N = 4;
    const clock: Clock = { t: T0 };
    const fakes = await Promise.all(Array.from({ length: N }, () => new FakeAuth(clock).init()));
    const { stub: _stub, ...o } = pathOptions(fakes[0]!, clock, { waits: SETTLED });
    const key = { binding: `AUTH_SHARED_${++worlds}`, instance: "auth" };
    const lazy = shardedRefresh(key, N, { ...o, stub: (_env, k) => fakes[k]! });
    const full = shardedRefresh(key, N, { ...o, stub: (_env, k) => fakes[k]! });
    expect(full).toBe(lazy);
    // The lazy Worker serves shard 0, the full one shards 1 … 3: the lazy Worker's counters hold all four.
    for (let k = 0; k < N; k++) {
      const token = tokenOn(k, N);
      expect((await send(k === 0 ? lazy : full, k, tokenRequest({ token, grant: await fakes[k]!.grant(token) }))).minted).toBe(true);
    }
    expect(lazy.stats().refreshes).toBe(N);
    // Another key (an N, settings) is another isolate's set of paths.
    expect(shardedRefresh(key, 8, { ...o, stub: (_env, k) => fakes[k % N]! })).not.toBe(lazy);
  });
});

describe("the caller's token on RemoteOp (Mira 4862857205)", () => {
  it("a read's cache key never holds it", () => {
    const op: RemoteOp = { op: "findOne", args: { model: "session", modelKey: "session", where: [{ field: "id", value: "s1", operator: "eq", connector: "AND" }] } };
    const secret = tokenOn(1, 4);
    expect(keyOfOp({ ...op, reset: secret })).toBe(keyOfOp(op));
    expect(keyOfOp({ ...op, reset: secret })).not.toContain(secret);
    // A `reset` field inside the arguments is data, kept.
    expect(keyOfOp({ ...op, args: { ...op.args, update: { reset: "x" } } })).toContain("reset");
  });
});

/** The colo grant key of `kc` in shard `k`'s entries (the instance `<project>/<binding>/auth[:k]` any world uses). */
function cacheKeyOf(cache: FakeCache, k: number, kc: string): string {
  const found = [...cache.entries.keys()].find((key) => key.includes("/__ember/auth/grant/") && key.endsWith(`/${kc}`) && decodeURIComponent(key).includes(k === 0 ? "/auth/" : `/auth:${k}/`));
  return found ?? `${ISSUER}/__ember/auth/grant/missing/${k}/${kc}`;
}

describe("window sizes (§7.2, D-c15)", () => {
  /** Fills `fake` to `pages` full pages above a folded page 0: pages 1 … `pages`, the floor at 4,096. */
  function fill(fake: FakeAuth, pages: number, revocations = new Map<number, string>()) {
    const head = (pages + 1) * PAGE_SIZE - 1;
    while (fake.head < head) fake.write(revocations.get(fake.head + 1) ?? "s:other");
  }

  it("P = 4 and P = 16 serve the same grants, revoked ones refused by the exact pages or the filter", async () => {
    const N = 64;
    const { fakes, isolate } = await world(2);
    const [big, small] = fakes as [FakeAuth, FakeAuth];
    // One history of 20 pages, written to both: 40 users, half revoked after their grant.
    const users = Array.from({ length: 40 }, (_, u) => {
      const g = 100 + Math.floor(((u * 7919) % 997) / 997 * (19 * PAGE_SIZE));
      return { u, g, r: u % 2 ? g + 1 + ((u * 104_729) % (20 * PAGE_SIZE - 2 - g)) : null };
    });
    const rev = new Map(users.filter((x) => x.r !== null).map((x) => [x.r!, `u:u${x.u}`] as const));
    for (const f of fakes) while (f.head < 20 * PAGE_SIZE - 1) f.write(rev.get(f.head + 1) ?? "s:other");
    const setWindow = (f: FakeAuth, pages: number) => {
      f.floor = (20 - pages) * PAGE_SIZE;
      f.spill = { from: 0, keys: [...new Set(f.rows.filter(([q]) => q < f.floor).map(([, k]) => k))] };
      f.filterBytes = filterBytesOf(pages);
    };
    setWindow(big, feedPagesOf(N, 0));
    setWindow(small, feedPagesOf(N, 1));
    expect([feedPagesOf(N, 0), feedPagesOf(N, 1), small.filterBytes]).toEqual([16, 4, FILTER_BYTES / 4]);
    const s = isolate();
    const served: boolean[][] = [[], []];
    const tiers = { spill: 0, exact: 0 };
    for (const x of users) {
      for (const k of [0, 1]) {
        const token = tokenOn(k, 2);
        const r = await send(s, k, tokenRequest({ token, grant: await fakes[k]!.grant(token, { sid: `s${x.u}`, sub: `u${x.u}`, seq: x.g }) }));
        served[k]!.push(r.minted);
      }
      if (x.g < small.floor) tiers.spill++;
      else tiers.exact++;
    }
    expect(served[0]).toEqual(users.map((x) => x.r === null));
    expect(served[1]).toEqual(served[0]);
    // Both tiers are exercised on the small window.
    expect(tiers.spill).toBeGreaterThan(10);
    expect(tiers.exact).toBeGreaterThan(0);
  });

  it("a filter of 2¹⁹·P bits is read at its own width; (b)'s path at N = 1 and any other width refuse it", async () => {
    for (const [bytes, compact, ok] of [
      [FILTER_BYTES / 4, true, true],
      [FILTER_BYTES / 2, true, true],
      [FILTER_BYTES, true, true],
      [FILTER_BYTES / 8, true, false],
      [FILTER_BYTES / 4, false, false],
    ] as const) {
      const clock: Clock = { t: T0 };
      const fake = await new FakeAuth(clock).init();
      fill(fake, 4);
      fake.write("s:other");
      fake.floor = PAGE_SIZE;
      // The revoked user's key has its unmasked 23-bit index past this width (Mira 4862857071): found only masked.
      let revoked = "revoked";
      for (let x = 0; bytes < FILTER_BYTES && filterIndex(await hashRowKey(fake.subkeys.feed, `u:${revoked}`)) < bytes * 8; x++) revoked = `revoked-${x}`;
      fake.spill = { from: 0, keys: ["s:other", `u:${revoked}`] };
      fake.filterBytes = bytes;
      const path = new RefreshPath({ ...pathOptions(fake, clock, { waits: SETTLED }), ...(compact ? { compact: true } : {}) });
      const clean = await refresh(path, tokenRequest({ grant: await fake.grant("tok0123456789abcdefghijklmnopqrstu", { seq: 100 }) }));
      expect(clean.minted, `${bytes} ${compact}`).toBe(ok);
      if (!ok) continue;
      // The revoked user's key, folded into the spill, is found at that width.
      const refused = await refresh(path, tokenRequest({ grant: await fake.grant("tok0123456789abcdefghijklmnopqrstu", { seq: 100, sub: revoked }) }));
      expect(refused).toMatchObject({ minted: false, reason: "spilled" });
    }
  });
});

describe("isolate memory (§7.2, D-47)", () => {
  /** Every shard's window full (pages 1 … P above a folded page 0), each path holding it after one refresh from below it. */
  async function full(n: number) {
    const { fakes, isolate } = await world(n);
    const s = isolate();
    for (let k = 0; k < n; k++) {
      const f = fakes[k]!;
      const pages = feedPagesOf(n, k);
      while (f.head < (pages + 1) * PAGE_SIZE - 1) f.write("s:other");
      f.floor = PAGE_SIZE;
      f.spill = { from: 0, keys: ["s:other"] };
      f.filterBytes = filterBytesOf(pages);
      // Shard 0 serves legacy (untagged) sessions, which every N routes there.
      const token = k === 0 ? `legacy-${k}-0123456789abcdefghijklmnopqrstuvwxyz` : tokenOn(k, n);
      expect(shardOf(token, n)).toBe(k);
      // The path's first refresh reads its whole window and filter cold, and mints from them.
      expect(await send(s, k, tokenRequest({ token, grant: await f.grant(token, { seq: 100 }) })), `N = ${n}, shard ${k}`).toMatchObject({ minted: true });
    }
    const paths = Array.from({ length: n }, (_, k) => s.pathOf(k));
    return {
      pages: paths.map((p) => p.pages.size),
      rows: paths.reduce((t, p) => t + [...p.pages.values()].reduce((u, c) => u + c.rows.byteLength, 0), 0),
      filters: paths.reduce((t, p) => t + (p.filter?.bits.byteLength ?? 0), 0),
      compact: paths.every((p) => [...p.pages.values()].every((c) => c.compact?.rows === c.rows)),
    };
  }

  it("N = 64 with every window full: 268 pages, 32,931,840 bytes of rows and filters (≈ 32.9 MB)", async () => {
    const m = await full(64);
    expect(m.pages[0]).toBe(16);
    expect(m.pages.slice(1).every((p) => p === 4)).toBe(true);
    expect(m.pages.reduce((a, b) => a + b, 0)).toBe(268);
    expect(m.compact).toBe(true);
    expect(m.rows).toBe(268 * PAGE_SIZE * ROW_BYTES);
    expect(m.filters).toBe(FILTER_BYTES + 63 * (FILTER_BYTES / 4));
    expect(m.rows + m.filters).toBe(32_931_840);
  }, 120_000);

  it("shard 0 keeps its 16 pages at N = 16 with legacy traffic, beside 15 shards of 16", async () => {
    const m = await full(16);
    expect(m.pages).toEqual(Array(16).fill(16));
    expect(m.filters).toBe(16 * FILTER_BYTES);
  }, 120_000);
});
