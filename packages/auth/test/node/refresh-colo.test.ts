/**
 * The colo tier of the Worker refresh (#217 b6; docs/design/auth-refresh.md §2.4, §3.4, §12 row b6): feed pages, the
 * spill filter and grants in a fake `caches.default` shared by several isolates (`RefreshPath`s) over one fake Auth DO.
 * Read-before-fetch, the issuer-host keys two hostnames share, closed pages and the filter from the colo, filter
 * adoption on a fold, the colo grant (put, get, re-put in the older half of retention, delete on reset), poisoning, and
 * pacing against a failing DO. Fake clocks; no wall-clock bound.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ColoTier } from "../../src/refresh/colo.ts";
import { openGrant } from "../../src/refresh/grant.ts";
import { b64url, PAGE_SIZE } from "../../src/refresh/wire.ts";
import { type RefreshPath, sharedRefreshPath } from "../../src/refresh/worker-path.ts";
import { A, FakeAuth, FakeCache, gate, ISSUER, makePath, pathOptions, PROJECT, refresh, T0, TOKEN, tokenRequest, turnsUntil, type Clock } from "./refresh-fake-do.ts";

let clock: Clock;
let fake: FakeAuth;
let cache: FakeCache;
beforeEach(async () => {
  clock = { t: T0 };
  fake = await new FakeAuth(clock).init();
  cache = new FakeCache(clock);
});

const isolate = () => makePath(fake, clock, { cache: () => cache, instance: "auth" });
const PAGE_KEY = (n: number) => `${ISSUER}/__ember/auth/feed/${encodeURIComponent(`${PROJECT}/auth`)}/ep1/${n}`;
const kc = async (token: string) => b64url(new Uint8Array(await crypto.subtle.sign("HMAC", fake.subkeys.cache, new TextEncoder().encode(token))));
const GRANT_KEY = async (token: string) => `${ISSUER}/__ember/auth/grant/${encodeURIComponent(`${PROJECT}/auth`)}/${await kc(token)}`;
const doReads = () => fake.calls.invalidations + fake.calls.spill;

describe("colo feed tier (§3.4)", () => {
  it("reads the colo entry first: a copy newer than the snapshot and within its threshold saves the DO read; otherwise the DO, whose answer is put", async () => {
    const [a, b] = [isolate(), isolate()];
    const g = await fake.grant(TOKEN);
    expect((await refresh(a, tokenRequest({ grant: g }))).minted).toBe(true);
    expect((await refresh(b, tokenRequest({ grant: g }))).minted).toBe(true);
    // Keys never come from the colo: each cold isolate fetched its own (whose open page it put).
    expect(fake.calls.signingKey).toBe(2);
    expect(cache.keys("feed")).toEqual([PAGE_KEY(0)]);
    // Past A/2 (j = 0): `a` finds only a copy as old as its own snapshot, so it asks the DO and puts the answer.
    clock.t += A / 2 + 1_000;
    fake.advance(2);
    expect((await refresh(a, tokenRequest({ grant: g }))).minted).toBe(true);
    expect({ do: fake.calls.invalidations, aStats: a.stats.feedReads }).toEqual({ do: 1, aStats: { do: 1, colo: 0 } });
    // `b` crosses its threshold 1 s later and finds `a`'s copy: newer than its snapshot and 1 s old. No DO read.
    clock.t += 1_000;
    expect((await refresh(b, tokenRequest({ grant: g }))).minted).toBe(true);
    expect({ do: fake.calls.invalidations, bStats: b.stats.feedReads }).toEqual({ do: 1, bStats: { do: 0, colo: 1 } });
    expect(b.P!.head).toBe(fake.head);
    // Once that copy is past `b`'s threshold (its own snapshot's at + A/2), `b` reads the DO again.
    clock.t += A / 2 + 1;
    await refresh(b, tokenRequest({ grant: g }));
    expect({ do: fake.calls.invalidations, bStats: b.stats.feedReads }).toEqual({ do: 2, bStats: { do: 1, colo: 1 } });
  });

  it("keys use the static issuer's host, never the request's: two hostnames of the app share one entry", async () => {
    const [a, b] = [isolate(), isolate()];
    const g = await fake.grant(TOKEN);
    const on = (host: string) => new Request(`https://${host}/api/auth/token`, { headers: { authorization: `Bearer ${TOKEN}`, "x-ember-grant": g } });
    await refresh(a, on("one.example"));
    await refresh(b, on("two.example"));
    clock.t += A / 2 + 1_000;
    await refresh(a, on("one.example"));
    clock.t += 500;
    expect((await refresh(b, on("two.example"))).minted).toBe(true);
    expect(b.stats.feedReads).toEqual({ do: 0, colo: 1 });
    expect([...cache.entries.keys()].every((k) => k.startsWith(`${ISSUER}/__ember/auth/`))).toBe(true);
  });

  it("a planted or stale page entry is ignored: the DO is read, and a revocation it would hide still invalidates", async () => {
    const a = isolate();
    const g = await fake.grant(TOKEN);
    await refresh(a, tokenRequest({ grant: g }));
    const before = await fake.page(0);
    fake.write("s:s1"); // the session ends
    clock.t += A / 2 + 1_000;
    // A copy from before the revocation with a fresh `at` (its MAC no longer holds), garbage, another grant key's page.
    const other = await new FakeAuth(clock).init();
    other.grantKey = { ...other.grantKey, kid: fake.grantKey.kid };
    for (const planted of [JSON.stringify({ ...before, at: clock.t }), "not json", JSON.stringify(await other.page(0))]) {
      cache.plant(PAGE_KEY(0), planted);
      const reads = fake.calls.invalidations;
      a.P = { ...a.P!, at: clock.t - A / 2 - 1_000 }; // the snapshot is due again
      const r = await refresh(a, tokenRequest({ grant: g }));
      expect(r.reason).toBe("invalidated");
      expect(fake.calls.invalidations).toBe(reads + 1);
    }
  });

  it("closed pages a grant below the open page needs come from the colo: the second isolate reads no page from the DO", async () => {
    const g = await fake.grant(TOKEN); // seq 0, page 0
    fake.advance(PAGE_SIZE + 10); // the head is in page 1
    const [a, b] = [isolate(), isolate()];
    expect((await refresh(a, tokenRequest({ grant: g }))).minted).toBe(true);
    expect(fake.calls.invalidations).toBe(1);
    expect((await refresh(b, tokenRequest({ grant: g }))).minted).toBe(true);
    expect(fake.calls.invalidations).toBe(1);
    expect(b.stats.feedReads).toEqual({ do: 0, colo: 1 });
  });

  it("a fold: the matching filter is fetched before the new snapshot is adopted, from the colo when another isolate put it", async () => {
    // Three sessions with grants from `seq` 3, below the floor once page 0 folds, so only the filter decides them:
    // s1 never written, s2 revoked in page 0 (folded at once), s3 revoked in page 1 (folded by the second fold).
    const [T2, T3] = ["tok2-0123456789abcdefghijklmnopqrst", "tok3-0123456789abcdefghijklmnopqrst"];
    const g = await fake.grant(TOKEN, { seq: 3 });
    const g2 = await fake.grant(T2, { seq: 3, sid: "s2", sub: "u2" });
    const g3 = await fake.grant(T3, { seq: 3, sid: "s3", sub: "u3" });
    fake.advance(PAGE_SIZE + 5);
    fake.floor = PAGE_SIZE;
    fake.spill = { from: 0, keys: ["s:s2"] };
    const [a, b] = [isolate(), isolate()];
    const reasons = async (p: ReturnType<typeof isolate>) => [
      (await refresh(p, tokenRequest({ grant: g }))).reason,
      (await refresh(p, tokenRequest({ token: T2, grant: g2 }))).reason,
      (await refresh(p, tokenRequest({ token: T3, grant: g3 }))).reason,
    ];
    // The filter holds s2: its grant is refused, the others minted; `b` reads the filter `a` put.
    expect(await reasons(a)).toEqual([null, "spilled", null]);
    expect(await reasons(b)).toEqual([null, "spilled", null]);
    expect({ spill: fake.calls.spill, b: b.stats.feedReads }).toEqual({ spill: 1, b: { do: 0, colo: 1 } });
    // Page 1 folds with s3's revocation in it: the floor and the spill move, and the new filter holds s3.
    fake.advance(PAGE_SIZE);
    fake.floor = 2 * PAGE_SIZE;
    fake.spill = { from: 0, keys: ["s:s2", "s:s3"] };
    clock.t += A / 2 + 1_000;
    expect(await reasons(a)).toEqual([null, "spilled", "spilled"]);
    expect(a.filter).toMatchObject({ from: 0, to: 2 * PAGE_SIZE });
    expect(fake.calls.spill).toBe(2);
    // `b` adopts `a`'s copy with the new spill and the filter `a` put, with no DO read of either: s3's grant is
    // refused, which only the new filter can tell (`b`'s old filter does not hold s3).
    clock.t += 500;
    const reads = doReads();
    expect(await reasons(b)).toEqual([null, "spilled", "spilled"]);
    expect(doReads()).toBe(reads);
    expect(b.filter).toMatchObject({ from: 0, to: 2 * PAGE_SIZE });
  });

  it.each([[undefined, 250], [40, 40]])("a cache call that does not answer is skipped after 250 ms, or what a test sets (%s)", async (coloMs, ms) => {
    vi.useFakeTimers();
    try {
      const never = () => new Promise<never>(() => {});
      const tier = new ColoTier({ match: never, put: never, delete: never }, { issuer: ISSUER, instance: "acme/auth", ...(coloMs !== undefined ? { coloMs } : {}) });
      const ended: string[] = [];
      for (const [name, call] of Object.entries({ get: tier.get("k"), text: tier.text("k"), put: tier.put("k", "v", 1_000), delete: tier.delete("k") })) void call.then((v) => ended.push(`${name} ${v}`));
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(ended).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(ended).toEqual(["get null", "text null", "put undefined", "delete false"]);
    } finally {
      vi.useRealTimers();
    }
  });

  for (const mode of ["throws", "times out"] as const) {
    it(`a cache that ${mode} is a miss: against a failing DO, page reads and key fetches stay paced (b6-9)`, async () => {
      // A cache that times out answers after colo.ts's own 250 ms bound (`bounded`), whatever the path's waits: its 300 ms
      // timer and the bound's are set in one synchronous step, and timers fire in order of expiry even after a stall.
      const a = isolate();
      const g = await fake.grant(TOKEN);
      await refresh(a, tokenRequest({ grant: g }));
      if (mode === "throws") cache.failing = true;
      else cache.delayMs = 300; // past the 250 ms bound
      fake.invalidations = async () => {
        fake.calls.invalidations++;
        throw new Error("overloaded");
      };
      const k0 = fake.calls.signingKey;
      const steps = mode === "throws" ? 40 : 12;
      for (let i = 0; i < steps; i++) {
        clock.t += 500;
        await refresh(a, tokenRequest({ grant: g }));
        await refresh(a, tokenRequest());
      }
      const bound = 1 + Math.ceil((steps * 500) / (A / 2));
      expect(fake.calls.invalidations).toBeLessThanOrEqual(bound);
      expect(fake.calls.signingKey - k0).toBeLessThanOrEqual(bound);
    }, 60_000);
  }

  it("against a failing DO and an empty colo, no unpaced DO read: one page read per A/2, then the snapshot's age decides", async () => {
    const a = isolate();
    const g = await fake.grant(TOKEN);
    await refresh(a, tokenRequest({ grant: g }));
    fake.invalidations = async () => {
      fake.calls.invalidations++;
      throw new Error("overloaded");
    };
    const reads: number[] = [];
    for (let i = 0; i < 40; i++) {
      clock.t += 500;
      await refresh(a, tokenRequest({ grant: g }));
      reads.push(fake.calls.invalidations);
    }
    // 20 s: the threshold is crossed at 5.5 s; one read then, one per A/2 after.
    expect(fake.calls.invalidations).toBeLessThanOrEqual(1 + Math.ceil(20_000 / (A / 2)));
  });
});

describe("colo grant (§2.4)", () => {
  beforeEach(() => {
    fake.answerHeaders = async (req) => (new URL(req.url).pathname.endsWith("/token") ? { "x-ember-refresh": await fake.grant(TOKEN, {}, req) } : {});
  });

  it("a DO answer to a request that sent no grant is put under Kc(token); another isolate serves the next one from it", async () => {
    const [a, b] = [isolate(), isolate()];
    const first = await refresh(a, tokenRequest());
    expect(first).toMatchObject({ minted: false, reason: "no-grant" });
    expect(cache.keys("grant")).toEqual([await GRANT_KEY(TOKEN)]);
    const r = await refresh(b, tokenRequest());
    expect(r).toMatchObject({ minted: true, reason: null });
    // `b` minted from the colo grant itself (a JWT under the DO's key, not the DO's answer): the one DO call is `a`'s.
    expect(r.jwt).not.toBe("from-the-do");
    expect((await fake.verify(r.jwt)).payload.sub).toBe("u1");
    expect(fake.calls.handle).toBe(1);
    // A fresh colo grant is not put again on every refresh.
    expect(cache.puts.filter((k) => k.includes("/grant/"))).toHaveLength(1);
    // A client that sends its grant never puts one.
    await refresh(a, tokenRequest({ grant: r.grant }));
    expect(cache.puts.filter((k) => k.includes("/grant/"))).toHaveLength(1);
  });

  it("re-put only once the colo grant's point is in the older half of feedRetention", async () => {
    const a = isolate();
    await refresh(a, tokenRequest());
    const key = await GRANT_KEY(TOKEN);
    clock.t += 30 * 60_000; // exactly half of the 1 h retention: not yet
    expect((await refresh(a, tokenRequest())).minted).toBe(true);
    expect(cache.puts.filter((k) => k === key)).toHaveLength(1);
    clock.t += 1_000;
    expect((await refresh(a, tokenRequest())).minted).toBe(true);
    expect(cache.puts.filter((k) => k === key)).toHaveLength(2);
    const stored = (await openGrant(cache.entries.get(key)!.body, () => fake.subkeys.grant))!.payload;
    expect(stored.at).toBe(clock.t - 1_000); // E.at: the snapshot the 30-minute refresh took
  });

  it("a reset deletes the caller's colo grant, on any route", async () => {
    const [a, b] = [isolate(), isolate()];
    await refresh(a, tokenRequest());
    fake.answerHeaders = async () => ({ "x-ember-grant-reset": "1" });
    const r = await a.send(new Request(`${ISSUER}/api/auth/update-user`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }), {}, undefined, undefined);
    expect(r.headers.get("set-auth-grant")).toBe("");
    expect(cache.keys("grant")).toEqual([]);
    fake.answerHeaders = null;
    expect((await refresh(b, tokenRequest())).reason).toBe("no-grant");
  });

  it("a reset answered by a cold isolate (no grant key) deletes the colo grant the DO names; the next /token takes no-grant (§5.1, b6-22)", async () => {
    const [a, b] = [isolate(), isolate()];
    expect((await refresh(a, tokenRequest())).reason).toBe("no-grant");
    expect(cache.keys("grant")).toHaveLength(1);
    // The client's own write (/organization/set-active) commits; `b`, which never fetched a key, answers its reset.
    fake.write("u:u1");
    fake.answerHeaders = async () => ({ "x-ember-grant-reset": await kc(TOKEN) });
    const keys = fake.calls.signingKey;
    const r = await b.send(new Request(`${ISSUER}/api/auth/organization/set-active`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }), {}, undefined, undefined);
    expect({ grant: r.headers.get("set-auth-grant"), reset: r.headers.has("x-ember-grant-reset"), keys: fake.calls.signingKey - keys }).toEqual({ grant: "", reset: false, keys: 0 });
    expect(cache.keys("grant")).toEqual([]);
    fake.answerHeaders = null;
    expect((await refresh(a, tokenRequest())).reason).toBe("no-grant");
  });

  it("a reset whose delete fails: this isolate refuses the colo grant until the snapshot must cover the write; another stays within B", async () => {
    const [a, b] = [isolate(), isolate()];
    expect((await refresh(a, tokenRequest())).reason).toBe("no-grant");
    // `b` holds a snapshot from before the write.
    expect((await refresh(b, tokenRequest())).minted).toBe(true);
    fake.write("u:u1");
    fake.answerHeaders = async () => ({ "x-ember-grant-reset": await kc(TOKEN) });
    cache.failing = true;
    const r = await a.send(new Request(`${ISSUER}/api/auth/organization/set-active`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }), {}, undefined, undefined);
    cache.failing = false;
    fake.answerHeaders = null;
    expect(r.headers.get("set-auth-grant")).toBe("");
    expect(cache.keys("grant")).toHaveLength(1);
    // `a` refuses the entry it could not delete; `b`, whose snapshot predates the write, still mints from it (the
    // residual: B, as for any other client of the write, b6-22).
    expect((await refresh(a, tokenRequest())).reason).toBe("no-grant");
    expect((await refresh(b, tokenRequest())).minted).toBe(true);
    // Once each snapshot must hold the write (A + S), the colo grant, older than its row, is invalidated everywhere.
    clock.t += A + 1_000 + 1;
    expect((await refresh(a, tokenRequest())).reason).toBe("invalidated");
    expect((await refresh(b, tokenRequest())).reason).toBe("invalidated");
  });

  describe("an answer from before the caller's own write (its /token was on its way) is put after the reset (b6-22)", () => {
    const token = (id: string) => refresh(isolates[id]!, tokenRequest());
    let isolates: Record<string, RefreshPath>;
    /** What `/token` answers next is made now and arrives when `arrive` is called. */
    let arrive: (() => void) | null;
    let hold: boolean;
    beforeEach(async () => {
      isolates = { a: isolate(), b: isolate() };
      [arrive, hold] = [null, false];
      fake.answerHeaders = async (req) => {
        if (!new URL(req.url).pathname.endsWith("/token")) return { "x-ember-grant-reset": await kc(TOKEN) };
        const g = await fake.grant(TOKEN, {}, req);
        if (hold) {
          hold = false;
          const g2 = gate<void>();
          arrive = () => g2.resolve();
          await g2.p;
        }
        return { "x-ember-refresh": g };
      };
      // Both isolates serve others: they hold a snapshot from just before the write.
      for (const p of Object.values(isolates)) expect((await refresh(p, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    });
    const write = async (id: string, row = "u:u1") => {
      fake.write(row);
      const r = await isolates[id]!.send(new Request(`${ISSUER}/api/auth/update-user`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }), {}, undefined, undefined);
      expect(r.headers.get("set-auth-grant")).toBe("");
    };
    const stored = async () => (await openGrant(cache.entries.get(await GRANT_KEY(TOKEN))!.body, () => fake.subkeys.grant))!.payload.seq;
    /** Plants the grant as a put that was on its way does. */
    const land = async (g: string) => cache.put(await GRANT_KEY(TOKEN), new Response(g, { headers: { "cache-control": "max-age=86400" } }));

    it("an answer that comes back after the reset is not put, by the isolate that answered the write", async () => {
      hold = true;
      const first = token("a");
      await turnsUntil(() => arrive !== null, "the DO's answer");
      await write("a");
      arrive!();
      expect((await first).reason).toBe("no-grant");
      expect(cache.keys("grant")).toEqual([]);
      // The next one is the DO's, and what it brings is put, and served: one DO call after a write, as before.
      const asked = fake.calls.handle;
      expect([(await token("a")).reason, (await token("a")).minted, (await token("a")).minted]).toEqual(["no-grant", true, true]);
      expect(fake.calls.handle - asked).toBe(1);
      expect(await stored()).toBe(fake.head);
    });

    it("a put that lands after the delete, and again over the new grant, is refused there; another isolate is within B", async () => {
      const old = await fake.grant(TOKEN);
      await write("a");
      await land(old);
      expect((await token("a")).reason).toBe("no-grant");
      expect(await stored()).toBe(fake.head);
      expect((await token("a")).minted).toBe(true);
      await land(old); // over the new one
      expect((await token("a")).reason).toBe("no-grant");
      await land(old);
      // The bound that remains: `b` knows nothing of the reset. Its snapshot is from before the write, and it mints from
      // the old grant while that serves, which is A at most; a client that sends `none` gets the DO's.
      expect((await token("b")).minted).toBe(true);
      expect((await refresh(isolates.b!, tokenRequest({ headers: { "x-ember-grant": "none" } }))).reason).toBe("client-fresh");
      clock.t += A + 1_000 + 1;
      await land(old);
      expect((await token("b")).reason).toBe("invalidated");
      await land(old);
      expect((await token("a")).reason).toBe("invalidated");
      expect((await refresh(isolate(), tokenRequest())).minted).toBe(true); // (what `a` was answered then was put)
    });

    // The grant of an answer to `none` has the `iat` of its JWT, so a Worker mints from it only on a snapshot from after that
    // (check 9). Within about A + S of the write the DO is asked once more by the client, and once by a launch without a
    // grant, whose answer replaces the one in the colo; then no more.
    for (const [who, next, soon] of [
      ["the client's next /token, with that grant", (grant: string) => refresh(isolates.b!, tokenRequest({ grant })), [1, 1, 0]],
      ["a launch without one, in an isolate with a snapshot", () => token("b"), [1, 0, 0]],
      ["a launch without one, in a new isolate", () => refresh(isolate(), tokenRequest()), [1, 0, 0]],
    ] as const) {
      it(`what the DO answers to \`none\` is put too: calls of the DO after a write (${who})`, async () => {
        for (const [later, expected] of [[0, soon], [A + 1_000, [0, 0, 0]]] as const) {
          await write("a");
          const fresh = await refresh(isolates.b!, tokenRequest({ headers: { "x-ember-grant": "none" } }));
          expect(fresh.reason).toBe("client-fresh");
          expect(await stored()).toBe(fake.head);
          clock.t += later;
          const calls: number[] = [];
          for (const ask of [() => next(fresh.grant!), () => token("b"), () => refresh(isolate(), tokenRequest())]) {
            const before = fake.calls.handle;
            const r = await ask();
            calls.push(fake.calls.handle - before);
            expect(r.reason).toBe(calls.at(-1) ? "iat-behind" : null);
          }
          expect(calls, `${later} ms later`).toEqual(expected);
          clock.t += 60_000;
        }
      });
    }

    it("past the cap, the reset that came first is forgotten, never the last one", async () => {
      const p = makePath(fake, clock, { cache: () => cache, instance: "auth", refusedColoCap: 1 });
      isolates = { a: p };
      const old = await fake.grant(TOKEN);
      expect((await refresh(p, tokenRequest({ grant: old }))).minted).toBe(true);
      fake.answerHeaders = async () => ({ "x-ember-grant-reset": "A".repeat(43) }); // another session's
      await write("a");
      fake.answerHeaders = async () => ({ "x-ember-grant-reset": await kc(TOKEN) });
      await write("a");
      await land(old);
      expect((await token("a")).reason).toBe("no-grant");
      fake.answerHeaders = async () => ({ "x-ember-grant-reset": "A".repeat(43) });
      await write("a");
      await land(old);
      expect((await token("a")).minted).toBe(true); // (within B, as in an isolate that knows of no reset)
    });

    it("a colo grant that is put again by a refresh from before the reset is not", async () => {
      expect((await token("a")).reason).toBe("no-grant");
      clock.t += 31 * 60_000; // the older half of the feed's retention
      const [asked, go] = [gate<void>(), gate<void>()];
      // The refresh of the snapshot, from the feed or with the key: read before the write, there after it.
      const held = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A) => {
        const r = await call(...args);
        asked.resolve();
        await go.p;
        return r;
      };
      fake.invalidations = held(fake.invalidations.bind(fake));
      fake.signingKey = held(fake.signingKey.bind(fake));
      const minting = token("a");
      await asked.p;
      const puts = cache.puts.filter((k) => k.includes("/grant/")).length;
      await write("a");
      go.resolve();
      expect((await minting).minted).toBe(true); // in flight: within B
      expect(cache.puts.filter((k) => k.includes("/grant/"))).toHaveLength(puts);
      expect(cache.keys("grant")).toEqual([]);
    });

    for (const [name, row, own] of [["a sign-out", "s:s1", true], ["another session's revocation of this one", "s:s1", false], ["the user's deletion", "u:u1", false]] as const) {
      it(`${name}: a put that lands after it mints nothing past B, for as long as the grant could live`, async () => {
        const old = await fake.grant(TOKEN);
        // Its own sign-out is a reset (b3-14). A revocation by somebody else names no colo grant.
        if (own) await write("a", row);
        else fake.write(row);
        const minted: Array<[string, number]> = [];
        const at = clock.t;
        const steps = [0, A / 2, A, A + 1_000, A + 1_001, 2 * A, 60_000, 30 * 60_000, 59 * 60_000, 2 * 3_600_000, 23 * 3_600_000];
        for (const ms of steps) {
          clock.t = at + ms;
          if (ms > 3_600_000) [fake.floor, fake.rows] = [fake.head, []]; // the feed keeps its rows for an hour
          for (const id of ["a", "b", "new"]) {
            if (id === "new") isolates.new = isolate();
            await land(old);
            if ((await token(id)).minted) minted.push([id, ms]);
          }
        }
        // `b` (and `a`, without a reset) before their snapshots are refreshed, as with a grant that the client sends.
        expect(minted.filter(([, ms]) => ms > A)).toEqual([]);
        expect(minted.filter(([id]) => id === "new" || (own && id === "a"))).toEqual([]);
        expect(minted).toContainEqual(["b", 0]);
      });
    }
  });

  it("the colo keys name the binding: two Auth namespaces with one instance name never share an entry (sharedRefreshPath)", async () => {
    const one = sharedRefreshPath({ binding: "AUTH", instance: "main" }, pathOptions(fake, clock, { cache: () => cache }));
    const two = sharedRefreshPath({ binding: "AUTH_EU", instance: "main" }, pathOptions(fake, clock, { cache: () => cache }));
    await refresh(one, tokenRequest());
    await refresh(two, tokenRequest());
    expect(cache.keys("grant").map((k) => decodeURIComponent(k.split("/grant/")[1]!.split("/")[0]!))).toEqual([`${PROJECT}/AUTH/main`, `${PROJECT}/AUTH_EU/main`]);
  });

  it("served on *.workers.dev (a Cache API that stores nothing): no colo tier, so no key wait for a request without a grant", async () => {
    const a = isolate();
    const r = await refresh(a, new Request("https://app.acme.workers.dev/api/auth/token", { headers: { authorization: `Bearer ${TOKEN}` } }));
    expect({ reason: r.reason, keys: fake.calls.signingKey, gets: cache.calls.match, puts: cache.puts.length }).toEqual({ reason: "no-grant", keys: 0, gets: 0, puts: 0 });
  });

  it("poisoning: a forged entry is ignored (no-grant), another session's authentic grant under my key is token-mismatch", async () => {
    const a = isolate();
    fake.answerHeaders = null;
    await refresh(a, tokenRequest({ grant: await fake.grant(TOKEN) })); // the isolate's key
    const other = await new FakeAuth(clock).init();
    cache.plant(await GRANT_KEY(TOKEN), await other.grant(TOKEN));
    expect((await refresh(a, tokenRequest())).reason).toBe("no-grant");
    cache.plant(await GRANT_KEY(TOKEN), await fake.grant("someone-else"));
    expect((await refresh(a, tokenRequest())).reason).toBe("token-mismatch");
  });

  it("without a colo cache a request that sends no grant is no-grant at once, with no key fetch", async () => {
    const a = makePath(fake, clock, { cache: () => null });
    expect((await refresh(a, tokenRequest())).reason).toBe("no-grant");
    expect(fake.calls.signingKey).toBe(0);
  });
});
