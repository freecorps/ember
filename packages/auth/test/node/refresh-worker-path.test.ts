/**
 * The Worker side of `/token` in `worker` mode (`src/refresh/worker-path.ts`; docs/design/auth-refresh.md §2.3–§2.4,
 * §3.3–§3.6, §4.2, §5), over a fake Auth DO that MACs pages, filters and grants as the real one does
 * (`refresh-fake-do.ts`). Fake clocks for every protocol time; no wall-clock bound is asserted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openGrant, type GrantPayload } from "../../src/refresh/grant.ts";
import { FILTER_BYTES, PAGE_SIZE, ROW_BYTES } from "../../src/refresh/wire.ts";
import { sharedRefreshPath, type RefreshPath } from "../../src/refresh/worker-path.ts";
import { A, FakeAuth, gate, makePath, pathOptions, refresh, S, SETTLED, T0, TOKEN, tokenRequest, turnsUntil, waitUntil, type Clock, type PathOver } from "./refresh-fake-do.ts";

let clock: Clock;
let fake: FakeAuth;
beforeEach(async () => {
  clock = { t: T0 };
  fake = await new FakeAuth(clock).init();
});

const payloadOf = async (grant: string): Promise<GrantPayload> => (await openGrant(grant, () => fake.subkeys.grant))!.payload;


/** One refresh of `grant` right after a fill that brought nothing: its reason and the feed reads it made. */
async function pacedFill(path: ReturnType<typeof makePath>, grant: string) {
  const before = fake.calls.invalidations + fake.calls.spill;
  const { reason } = await refresh(path, tokenRequest({ grant }));
  return { reason, reads: fake.calls.invalidations + fake.calls.spill - before };
}
describe("check 1: the token", () => {
  it("x-ember-grant: none is client-fresh, before anything else", async () => {
    const path = makePath(fake, clock, { issuer: () => null });
    expect((await refresh(path, tokenRequest({ grant: "none" }))).reason).toBe("client-fresh");
    expect(fake.handled.at(-1)).toEqual({ refresh: true });
  });

  it("no static issuer: no-issuer for every request", async () => {
    const path = makePath(fake, clock, { issuer: () => null });
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).reason).toBe("no-issuer");
  });

  it("an api-key plugin header, or a customAPIKeyGetter: api-key", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN), headers: { "x-api-key": "k" } }))).reason).toBe("api-key");
    const custom = makePath(fake, clock, { settings: { ...makePathSettings(), apiKeyCustomGetter: true } });
    expect((await refresh(custom, tokenRequest({ grant: await fake.grant(TOKEN) }))).reason).toBe("api-key");
  });

  it("no bearer, a session cookie alone, or a bearer the plugin leaves alone: no-token", async () => {
    const path = makePath(fake, clock);
    const grant = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ token: null, grant }))).reason).toBe("no-token");
    expect((await refresh(path, tokenRequest({ token: null, grant, headers: { cookie: `acme.session_token=${TOKEN}.sig` } }))).reason).toBe("no-token");
    // Two dot-parts whose signature does not verify: the plugin leaves the request alone (its cookies decide).
    expect((await refresh(path, tokenRequest({ token: `${TOKEN}.bad`, grant }))).reason).toBe("no-token");
    const strict = makePath(fake, clock, { settings: { ...makePathSettings(), requireSignature: true } });
    expect((await refresh(strict, tokenRequest({ grant }))).reason).toBe("no-token");
  });
});

function makePathSettings() {
  return { mode: "worker" as const, feedMaxAgeMs: A, reconfirmAfterMs: 86_400_000, jwtTtlS: 300, requireSignature: false, apiKeyHeaders: ["x-api-key"], apiKeyCustomGetter: false, feedRetentionMs: 3_600_000 };
}

describe("checks 2–6", () => {
  it("no x-ember-grant: no-grant, and no key fetch (checks 1–2 never wait)", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest())).reason).toBe("no-grant");
    expect(fake.calls.signingKey).toBe(0);
  });

  it("a grant changed in any field, its kid or its MAC: bad-grant", async () => {
    const path = makePath(fake, clock);
    const grant = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant }))).minted).toBe(true);
    const [prefix, kid, body, mac] = grant.split(".") as [string, string, string, string];
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as Record<string, unknown>;
    for (const field of Object.keys(p)) {
      const changed = { ...p, [field]: typeof p[field] === "number" ? (p[field] as number) + 1 : typeof p[field] === "string" ? `${p[field] as string}x` : { x: 1 } };
      const forged = [prefix, kid, Buffer.from(JSON.stringify(changed)).toString("base64url"), mac].join(".");
      expect((await refresh(path, tokenRequest({ grant: forged }))).reason, field).toBe("bad-grant");
    }
    // The MAC's first character: all 6 of its bits decode, so its bytes always change (replacing its last two characters
    // left them equal about 1 time in 1,024: CI run 48442920644 on #389).
    expect((await refresh(path, tokenRequest({ grant: [prefix, kid, body, (mac[0] === "A" ? "B" : "A") + mac.slice(1)].join(".") }))).reason).toBe("bad-grant");
    expect((await refresh(path, tokenRequest({ grant: [prefix, "g2", body, mac].join(".") }))).reason).toBe("bad-grant");
    expect((await refresh(path, tokenRequest({ grant: "garbage" }))).reason).toBe("bad-grant");
  });

  it("a grant bound to another token: token-mismatch", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant("another-token") }))).reason).toBe("token-mismatch");
  });

  it("session expiry and slide within S of now, and a confirmation older than reconfirmAfter", async () => {
    const path = makePath(fake, clock);
    const now = clock.t;
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { exp: now + S }) }))).reason).toBe("expired");
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { exp: now + S + 1 }) }))).minted).toBe(true);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { slide: now + S }) }))).reason).toBe("slide-due");
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { slide: now + S + 1 }) }))).minted).toBe(true);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { conf: now - 86_400_001 }) }))).reason).toBe("reconfirm");
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { conf: now - 86_400_000 }) }))).minted).toBe(true);
  });
});

describe("check 7: snapshot, coverage, effective point, claims version", () => {
  it("mints with E = (P.head, max(at, P.at)) and iat' = floor((E.at − S)/1000); the new grant slides seq and at only", async () => {
    const path = makePath(fake, clock);
    const g0 = await fake.grant(TOKEN);
    fake.advance(3);
    clock.t += 2_000;
    const r = await refresh(path, tokenRequest({ grant: g0 }));
    expect(r.minted).toBe(true);
    const { payload, protectedHeader } = await fake.verify(r.jwt);
    expect(protectedHeader).toEqual({ alg: "EdDSA", kid: "j1" });
    expect(Object.keys(payload)).toEqual(["iat", "email", "sub", "exp", "iss", "aud"]);
    expect(payload.iat).toBe(Math.floor((clock.t - S) / 1000));
    expect(payload.exp).toBe(payload.iat! + 300);
    const next = await payloadOf(r.grant!);
    const prev = await payloadOf(g0);
    expect(next).toEqual({ ...prev, seq: fake.head, at: clock.t, iat: payload.iat });
  });

  it("a grant newer than the snapshot (seq > P.head) keeps its own point; one whose own point is older than A is feed-stale", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    const own = await fake.grant(TOKEN, { seq: fake.head + 5, at: clock.t - 1_000, iat: Math.floor((clock.t - 1_000 - S) / 1000) });
    const r = await refresh(path, tokenRequest({ grant: own }));
    expect(r.minted).toBe(true);
    expect(await payloadOf(r.grant!)).toMatchObject({ seq: fake.head + 5, at: clock.t - 1_000 });
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { seq: fake.head + 5, at: clock.t - A - 1, iat: 0 }) }))).reason).toBe("feed-stale");
  });

  it("clock skew: a DO up to S ahead is fine, beyond S its snapshot is unusable (feed-stale)", async () => {
    fake.skew = S;
    expect((await refresh(makePath(fake, clock), tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    fake.skew = -S;
    expect((await refresh(makePath(fake, clock), tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    fake.skew = S + 1;
    expect((await refresh(makePath(fake, clock), tokenRequest({ grant: await fake.grant(TOKEN, { at: clock.t }) }))).reason).toBe("feed-stale");
  });

  it("another epoch: feed-epoch", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { ep: "ep0" }) }))).reason).toBe("feed-epoch");
  });

  it("a row of the session or the user after the grant: invalidated; another key: minted", async () => {
    const path = makePath(fake, clock);
    const g = await fake.grant(TOKEN);
    fake.write("s:other");
    clock.t += 1;
    expect((await refresh(path, tokenRequest({ grant: g }))).minted).toBe(true);
    fake.write("u:u1");
    clock.t += A; // past A/2 + j: the next request refreshes P (inline without ctx)
    expect((await refresh(path, tokenRequest({ grant: g }))).reason).toBe("invalidated");
    const s = await fake.grant(TOKEN);
    fake.write("s:s1");
    clock.t += A;
    expect((await refresh(path, tokenRequest({ grant: s }))).reason).toBe("invalidated");
  });

  it("a snapshot taken only from an answer that holds page(head); a truncated run adds closed copies only", async () => {
    const path = makePath(fake, clock);
    const g = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant: g }))).minted).toBe(true);
    // 20 pages later: answers of 8 pages each, P adopted from the third.
    fake.advance(20 * PAGE_SIZE);
    clock.t += A + 1;
    const r = await refresh(path, tokenRequest({ grant: g }));
    expect(r.minted).toBe(true);
    expect(path.P!.head).toBe(fake.head);
    expect(await payloadOf(r.grant!)).toMatchObject({ seq: fake.head });
    // A truncated run: the page holding the head is withheld, so P stays where it was (its age decides).
    const before = path.P!;
    fake.advance(10 * PAGE_SIZE);
    fake.withhold.add(Math.floor(fake.head / PAGE_SIZE));
    clock.t += A / 2 + 1;
    const r2 = await refresh(path, tokenRequest({ grant: r.grant! }));
    expect(path.P).toBe(before);
    expect(r2.minted).toBe(true); // P is still within A
    expect([...path.pages.values()].filter((c) => c.n > Math.floor(before.head / PAGE_SIZE)).every((c) => c.closed)).toBe(true);
  });

  it("a missing page below the grant: feed-floor, also for a grant in the spill range", async () => {
    const path = makePath(fake, clock);
    fake.advance(PAGE_SIZE + 10);
    const g = await fake.grant(TOKEN);
    fake.advance(2 * PAGE_SIZE);
    // A cold isolate gets page(head) from the key answer; page(g.seq) .. page(head) − 1 come from invalidations.
    fake.withhold.add(Math.floor(g.split(".").length && (await payloadOf(g)).seq / PAGE_SIZE) + 1);
    expect((await refresh(path, tokenRequest({ grant: g }))).reason).toBe("feed-floor");
    fake.withhold.clear();
    // A fill that left the grant missing is paced (N1): for A/2 the answer is feed-floor with no feed read; then served.
    expect(await pacedFill(path, g)).toEqual({ reason: "feed-floor", reads: 0 });
    clock.t += A / 2;
    expect((await refresh(path, tokenRequest({ grant: g }))).minted).toBe(true);
    // Below the floor, in the spill range, with the matching filter, but an exact page above the floor missing.
    const low = await fake.grant(TOKEN, { seq: 5 });
    fake.floor = PAGE_SIZE;
    fake.spill = { from: 0, keys: ["s:folded"] };
    fake.withhold.add(2);
    const fresh = makePath(fake, clock);
    expect((await refresh(fresh, tokenRequest({ grant: low }))).reason).toBe("feed-floor");
    fake.withhold.clear();
    expect(await pacedFill(fresh, low)).toEqual({ reason: "feed-floor", reads: 0 });
    clock.t += A / 2;
    expect((await refresh(fresh, tokenRequest({ grant: low }))).minted).toBe(true);
  });

  it("the spill: only the filter whose range the snapshot pins; a set bit is spilled; below spill.from is feed-floor", async () => {
    fake.advance(3 * PAGE_SIZE);
    fake.floor = 2 * PAGE_SIZE;
    fake.spill = { from: PAGE_SIZE, keys: ["s:other"] };
    const g = await fake.grant(TOKEN, { seq: PAGE_SIZE + 3 });
    fake.filterFrom = 0; // an older filter: another range
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: g }))).reason).toBe("feed-floor");
    fake.filterFrom = null;
    expect(await pacedFill(path, g)).toEqual({ reason: "feed-floor", reads: 0 });
    clock.t += A / 2;
    expect((await refresh(path, tokenRequest({ grant: g }))).minted).toBe(true);
    fake.spill.keys.push("u:u1");
    expect((await refresh(makePath(fake, clock), tokenRequest({ grant: g }))).reason).toBe("spilled");
    expect((await refresh(makePath(fake, clock), tokenRequest({ grant: await fake.grant(TOKEN, { seq: PAGE_SIZE - 1 }) }))).reason).toBe("feed-floor");
  });

  it("claims version: the current one; cv1 until its turn; cv2 until the earlier of both turns; anything else refused", async () => {
    const at = clock.t;
    // Turn fraction 0.5: cv1's turn in the current rollout at at + 5 s; cv2's in the rollout of cv1 at at + 2 s.
    fake.cv = { cv: "2", cvAt: at, cvW: 10_000, cv1: "1", cvAt1: at - 18_000, cvW1: 40_000, cv2: "0" };
    const path = makePath(fake, clock);
    const ok = async (cv: string) => (await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { cv }) }))).reason ?? "minted";
    expect(await ok("2")).toBe("minted");
    expect(await ok("1")).toBe("minted");
    expect(await ok("0")).toBe("minted");
    clock.t = at + 1_999;
    expect(await ok("0")).toBe("minted");
    clock.t = at + 2_000;
    expect(await ok("0")).toBe("claims-version");
    expect(await ok("1")).toBe("minted");
    clock.t = at + 4_999;
    expect(await ok("1")).toBe("minted");
    clock.t = at + 5_000;
    expect(await ok("1")).toBe("claims-version");
    expect(await ok("7")).toBe("claims-version");
    // An unbounded window (cvW null): no turn ever comes.
    fake.cv = { ...fake.cv, cvW: null };
    clock.t += A;
    expect(await ok("1")).toBe("minted");
  });
});

describe("check 9 and the DO path's own grants", () => {
  it("iat-behind only for a grant a client-fresh renewal issued (its iat is the JWT's own, not backdated)", async () => {
    const path = makePath(fake, clock);
    const fresh = await fake.grant(TOKEN, { iat: Math.floor(clock.t / 1000) });
    expect((await refresh(path, tokenRequest({ grant: fresh }))).reason).toBe("iat-behind");
    // A grant the DO issued normally never is, whatever the clock.
    for (let i = 0; i < 50; i++) {
      clock.t += 137;
      const r = await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }));
      expect(r.reason).toBeNull();
    }
  });

  it("refreshes every 300 ms for two minutes after a DO renewal: every one served by the Worker", async () => {
    const path = makePath(fake, clock);
    let grant = await fake.grant(TOKEN);
    let lastIat = 0;
    const ctx = waitUntil();
    for (let i = 0; i < 400; i++) {
      clock.t += 300;
      if (i % 50 === 0) fake.write(`s:other-${i}`);
      const r = await refresh(path, tokenRequest({ grant }), ctx);
      await ctx.settle();
      expect(r.minted, `request ${i}`).toBe(true);
      const { payload } = await fake.verify(r.jwt);
      expect(payload.iat!).toBeGreaterThanOrEqual(lastIat);
      lastIat = payload.iat!;
      grant = r.grant!;
    }
    expect(path.stats.refreshes).toBe(400);
    expect(fake.calls.handle).toBe(0);
    expect(fake.calls.signingKey).toBe(1);
    // One page refresh per A/2 + j at most (j = 0 here): 120 s / 5 s.
    expect(fake.calls.invalidations).toBeLessThanOrEqual(24);
    expect(path.stats.feedReads.do).toBe(fake.calls.invalidations);
  });
});

describe("check 10 and the isolate's key", () => {
  it("a key answer without a page: no-key (the DO path), no snapshot adopted", async () => {
    fake.noPage = true;
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).reason).toBe("no-key");
    expect(path.P).toBeNull();
  });

  it("a planned retirement (k:) keeps the old key only while P₀ is within A; kx: drops it at once", async () => {
    // Production's waits: the key refetches below never answer, and each request mints or falls back once its wait ends.
    // On fake timers and Date, a wait runs out only when `drive` runs its timers, once `ready()` says the request's
    // answering reads are done: a page read that is slow in real time is still read, a hung key read still given up.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: T0 });
    const drive = async <T,>(p: Promise<T>, ready: () => boolean): Promise<T> => {
      let out: { v: T } | { e: unknown } | undefined;
      p.then((v) => (out = { v }), (e: unknown) => (out = { e }));
      await turnsUntil(() => out !== undefined, "the request's answer", async () => {
        if (ready() && vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(10);
      });
      const done = out!;
      if ("e" in done) throw done.e;
      return done.v;
    };
    /** Ready once `of` holds a snapshot other than `before` and the hung key read has started. */
    const afterRefresh = (of: RefreshPath, before: RefreshPath["P"], keys: number) => () => of.P !== before && fake.calls.signingKey > keys;
    try {
      const path = makePath(fake, clock, { waits: "production" });
      let grant = (await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).grant!;
      const hung = gate<void>();
      fake.keyGate = hung.p; // the refetch never answers
      clock.t += 1_000;
      const p0 = fake.now();
      fake.write("k:j1");
      clock.t += A / 2 + 1; // the next request refreshes P, which now holds the row
      let r = await drive(refresh(path, tokenRequest({ grant })), afterRefresh(path, path.P, fake.calls.signingKey));
      expect(r.minted).toBe(true);
      grant = r.grant!;
      expect(path.key!.p0).toBeLessThanOrEqual(p0);
      clock.t = path.key!.p0 + A;
      r = await drive(refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) })), () => true);
      expect(r.minted).toBe(true);
      clock.t = path.key!.p0 + A + 1;
      fake.advance(1);
      r = await drive(refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) })), () => true);
      expect(r.reason).toBe("no-key");
      hung.resolve();
      // An emergency deletion: dropped at once, whatever P₀.
      fake.keyGate = null;
      const fresh = makePath(fake, clock, { waits: "production" });
      expect((await refresh(fresh, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
      fake.keyGate = gate<void>().p;
      fake.write("kx:j1");
      clock.t += A / 2 + 1;
      expect((await drive(refresh(fresh, tokenRequest({ grant: await fake.grant(TOKEN, { seq: 0 }) })), afterRefresh(fresh, fresh.P, fake.calls.signingKey))).reason).toBe("no-key");
      expect(fresh.key).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("K: the key is refetched in the background after 10 minutes, and signs meanwhile", async () => {
    const path = makePath(fake, clock);
    const ctx = waitUntil();
    let grant = (await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }), ctx)).grant!;
    for (let i = 0; i < 11; i++) {
      clock.t += 60_000;
      const r = await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }), ctx);
      await ctx.settle();
      expect(r.minted).toBe(true);
      grant = r.grant!;
    }
    expect(fake.calls.signingKey).toBe(2);
    expect(grant).toBeTruthy();
  });

  it("an emergency rotation (a new grant kid): old grants are bad-grant once the isolate learns the new key", async () => {
    const path = makePath(fake, clock);
    const old = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant: old }))).minted).toBe(true);
    await fake.newGrantKey("g2");
    await fake.newJwt("j2");
    // The next refresh of P finds pages under g2 and fetches the key in the same run: the old grant's snapshot is gone.
    clock.t += A / 2 + 1;
    expect((await refresh(path, tokenRequest({ grant: old }))).reason).toBe("feed-epoch");
    expect(path.feed!.kid).toBe("g2");
    expect((await refresh(path, tokenRequest({ grant: old }))).reason).toBe("bad-grant");
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
  });
});

describe("cold and stale waits (D-b11, D-b20)", () => {
  it("a cold isolate waits for its key fetch, single-flight across requests", async () => {
    const path = makePath(fake, clock);
    const slow = gate<void>();
    fake.keyGate = slow.p;
    const grant = await fake.grant(TOKEN);
    const both = Promise.all([refresh(path, tokenRequest({ grant })), refresh(path, tokenRequest({ grant }))]);
    setTimeout(() => slow.resolve(), 20);
    const [a, b] = await both;
    expect([a.minted, b.minted]).toEqual([true, true]);
    expect(fake.calls.signingKey).toBe(1);
  });

  it("a key fetch that never answers: the wait ends and the request takes the DO path (no-key)", async () => {
    fake.keyGate = gate<void>().p;
    // Production's waits: the fallback this asserts is the end of the cold wait on a fetch that never answers.
    const path = makePath(fake, clock, { waits: "production" });
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).reason).toBe("no-key");
  });

  it("a snapshot older than A waits for the refresh, then decides on it", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    clock.t += 60_000; // idle isolate
    const calls = fake.calls.invalidations;
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    expect(fake.calls.invalidations).toBe(calls + 1);
    // The refresh fails: the old snapshot is not used (feed-stale), the request goes to the DO.
    clock.t += 60_000;
    fake.withhold.add(0);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).reason).toBe("feed-stale");
  });

  // Timers and Date are faked, so nothing here depends on the machine's speed: a request parks on its fetch (one timer,
  // which the test never runs out), and the feed reads show whether it joined the running fetch or started its own.
  const stuck: Array<[string, NonNullable<PathOver["waits"]>, number, number]> = [
    ["production's waits: a feed read running for 9,999 ms is joined", "production", 9_999, 1],
    ["production's waits: a feed read running for 10 s is taken as lost, and a second starts", "production", 10_000, 2],
    ["the tests' waits: a feed read running for 10 s is still joined", SETTLED, 10_000, 1],
  ];
  for (const [name, waits, at, reads] of stuck) {
    it(name, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: T0 });
      try {
        const path = makePath(fake, clock, { waits });
        expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
        const held = gate<void>();
        const invalidations = fake.invalidations.bind(fake);
        let started = 0;
        fake.invalidations = async (q) => {
          started++;
          await held.p;
          return invalidations(q);
        };
        const parked = async (timers: number) => {
          await turnsUntil(() => vi.getTimerCount() >= timers, `${timers} request(s) parked on a wait`);
          await new Promise((r) => setImmediate(r));
        };
        clock.t += 60_000; // P older than A: each request waits for a feed refresh
        const first = refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }));
        await parked(1);
        expect(started).toBe(1);
        vi.setSystemTime(T0 + at);
        const second = refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }));
        await parked(2);
        expect(started).toBe(reads);
        // Released: the first read settles, and a request that joined it decides at its next look (10 ms).
        held.resolve();
        expect((await first).minted).toBe(true);
        await vi.advanceTimersByTimeAsync(10);
        expect((await second).minted).toBe(true);
        expect(started).toBe(reads);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("the Auth DO refusing the mode: do-disabled, and no feed call for A/2", async () => {
    fake.disabled = true;
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).reason).toBe("do-disabled");
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).reason).toBe("do-disabled");
    expect(fake.calls.signingKey).toBe(1);
  });

  it("any exception in the Worker path: error, the DO path", async () => {
    const path = makePath(fake, clock, {
      secret: () => {
        throw new Error("boom");
      },
    });
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).reason).toBe("error");
    expect(fake.calls.handle).toBe(1);
  });
});

describe("admission (D-b11, D-b13)", () => {
  // Date is faked and frozen: a hold and the class-1 window (both real time in production) run out only when the test
  // moves Date, never under the machine's load.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: T0 }));
  afterEach(() => void vi.useRealTimers());
  /** Resolves once `cond()` holds (the test's own timeout bounds it). */
  const waitFor = async (cond: () => boolean) => {
    while (!cond()) await new Promise((r) => setTimeout(r, 2));
  };

  it("4 slots per isolate: the 5th and 6th wait (admissionHeld), and every one gets the DO's answer", async () => {
    const path = makePath(fake, clock, { hold: { ms: 60_000, jitterMs: 0 } });
    const release = gate<void>();
    fake.handleGate = release.p;
    const all = [0, 1, 2, 3, 4, 5].map(() => refresh(path, tokenRequest()));
    await waitFor(() => path.stats.admissionHeld === 2);
    expect(fake.calls.handle).toBe(4);
    release.resolve();
    const rs = await Promise.all(all);
    expect(rs.every((r) => r.status === 200 && r.jwt === "from-the-do")).toBe(true);
    expect(fake.calls.handle).toBe(6);
  });

  it("class 1 (a MACed grant bound to its token, once per session per 10 s) before class 2, whatever the order", async () => {
    const path = makePath(fake, clock, { hold: { ms: 60_000, jitterMs: 0 } });
    const release = gate<void>();
    fake.handleGate = release.p;
    const expired = (sid: string) => fake.grant(TOKEN, { sid, exp: clock.t });
    const first = [0, 1, 2, 3].map(() => refresh(path, tokenRequest()));
    await waitFor(() => fake.calls.handle === 4);
    const order: string[] = [];
    const tagged = (tag: string, p: ReturnType<typeof refresh>) => p.then((r) => (order.push(tag), r));
    const c2 = tagged("class2", refresh(path, tokenRequest({ grant: "junk" })));
    await waitFor(() => path.stats.admissionHeld === 1);
    const c1 = tagged("class1", refresh(path, tokenRequest({ grant: await expired("a") })));
    await waitFor(() => path.stats.admissionHeld === 2);
    // The same session again within 10 s: class 2 now, behind the first class-2 request.
    const again = tagged("again", refresh(path, tokenRequest({ grant: await expired("a") })));
    await waitFor(() => path.stats.admissionHeld === 3);
    fake.handleGate = null;
    release.resolve();
    await Promise.all([...first, c2, c1, again]);
    expect(order).toEqual(["class1", "class2", "again"]);
  });

  it("a held request goes to the DO when its hold ends, slot or not (no new status); a bad-grant herd is held like any other", async () => {
    const path = makePath(fake, clock, { hold: { ms: 1_000, jitterMs: 0 } });
    const release = gate<void>();
    fake.handleGate = release.p;
    const blockers = [0, 1, 2, 3].map(() => refresh(path, tokenRequest()));
    await waitFor(() => fake.calls.handle === 4);
    const herd = [0, 1, 2, 3, 4].map(() => refresh(path, tokenRequest({ grant: "eg1.gone.e30.AA" })));
    await waitFor(() => path.stats.admissionHeld === 5);
    expect(fake.calls.handle).toBe(4);
    // No slot frees: each goes to the DO once its hold ends.
    vi.setSystemTime(Date.now() + 1_000);
    await waitFor(() => fake.calls.handle === 9);
    release.resolve();
    const rs = await Promise.all([...blockers, ...herd]);
    expect(rs.map((r) => r.status)).toEqual(Array(9).fill(200));
    expect(path.stats.refreshFallbacks["bad-grant"]).toBe(5);
  });
});

describe("admission's bookkeeping under load", () => {
  afterEach(() => void vi.useRealTimers());
  /** Resolves once `cond()` holds (the test's own timeout bounds it). */
  const waitFor = async (cond: () => boolean) => {
    while (!cond()) await new Promise((r) => setTimeout(r, 2));
  };

  it("many concurrent fallbacks, DO calls that take time or throw, holds that run out: every slot given back once, nothing held", async () => {
    // A seeded stream for the request mix and the holds (0 to 40 ms: the queue polls them).
    let x = 7;
    const rnd = () => (x = (x * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const path = makePath(fake, clock, { hold: { ms: 0, jitterMs: 40 }, random: rnd });
    // The DO path: every 7th call throws, each takes 0 to 12 ms (by its number: the same calls every run).
    let calls = 0;
    fake.handleHook = async () => {
      const k = ++calls;
      await new Promise((r) => setTimeout(r, k % 13));
      if (k % 7 === 0) throw new Error("the DO's overload");
    };
    // The first 4 calls hold their slots until some of the holds behind them have run out: those go to the DO without
    // one. Date is frozen until then (a slot counts for 40 ms at most, however long the machine takes), then real.
    const blocked = gate<void>();
    fake.handleGate = blocked.p;
    const grants = await Promise.all(Array.from({ length: 12 }, (_, i) => fake.grant(TOKEN, { sid: `s${i}`, exp: clock.t })));
    const N = 240;
    const all: Array<Promise<Response>> = [];
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    for (let i = 0; i < N; i++) {
      // Class 1 (a session's first expired grant; its repeats class 2), junk and grant-less requests.
      const k = i % 4;
      const req = k < 2 ? tokenRequest({ grant: grants[i % grants.length]! }) : k === 2 ? tokenRequest({ grant: "junk" }) : tokenRequest();
      const sent = path.send(req, {}, undefined, undefined);
      // Handled from the start (a rejection before `allSettled` below is not an unhandled one); checked there.
      sent.catch(() => undefined);
      all.push(sent);
      if (i % 3 === 0) await new Promise((r) => setTimeout(r, i % 5));
      // Never more slots in use than there are.
      expect(path.admission().inFlight).toBeLessThanOrEqual(4);
      if (i === 40) {
        await waitFor(() => path.stats.admissionHeld === 37);
        vi.setSystemTime(Date.now() + 20);
        await waitFor(() => fake.calls.handle > 8);
        expect(path.admission().inFlight).toBe(4);
        vi.useRealTimers();
        fake.handleGate = null;
        blocked.resolve();
      }
    }
    const settled = await Promise.allSettled(all);
    // Every request got the DO's answer or its error, once: none waits forever.
    expect(fake.calls.handle).toBe(N);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(N - Math.floor(N / 7));
    expect(settled.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.message)).toEqual(Array(Math.floor(N / 7)).fill("the DO's overload"));
    expect(path.stats.admissionHeld).toBeGreaterThan(0);
    // Back to where it started.
    expect(path.admission()).toEqual({ inFlight: 0, held: 0 });
  });
});

describe("transport and counters", () => {
  it("DO answers: x-ember-refresh becomes set-auth-grant, a reset empties it, the drift header is counted; all three stripped", async () => {
    const path = makePath(fake, clock);
    const r = (h: Record<string, string>) => path.answer(new Response("{}", { headers: h }));
    const a = await r({ "x-ember-refresh": "eg1.g", "x-ember-claims-drift": "1", "set-auth-grant": "planted" });
    expect(a.headers.get("set-auth-grant")).toBe("eg1.g");
    expect(a.headers.has("x-ember-refresh") || a.headers.has("x-ember-claims-drift")).toBe(false);
    const b = await r({ "x-ember-refresh": "eg1.g", "x-ember-grant-reset": "1" });
    expect(b.headers.get("set-auth-grant")).toBe("");
    expect(b.headers.has("x-ember-grant-reset")).toBe(false);
    expect((await r({ "set-auth-grant": "planted" })).headers.has("set-auth-grant")).toBe(false);
    expect(path.stats.claimsDrift).toBe(1);
  });

  it("forwards refresh: true and the carried grant on /token, refresh: false elsewhere", async () => {
    const path = makePath(fake, clock);
    const grant = await fake.grant("another-token");
    await refresh(path, tokenRequest({ grant }));
    expect(fake.handled.at(-1)).toEqual({ refresh: true, prev: grant });
    await path.send(new Request("https://app.test/api/auth/get-session", { headers: { authorization: `Bearer ${TOKEN}` } }), {}, undefined, undefined);
    expect(fake.handled.at(-1)).toEqual({ refresh: false });
    await path.send(new Request("https://app.test/api/auth/token", { method: "POST" }), {}, undefined, undefined);
    expect(fake.handled.at(-1)).toEqual({ refresh: false });
  });

  it("`?disableCookieCache=true` (remote auth, #651) is the session as it is now: one plain DO call, no grant, no place in the queue", async () => {
    const path = makePath(fake, clock);
    const now = (query: string, headers: Record<string, string> = {}) => path.send(new Request(`https://app.test/api/auth/token${query}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } }), {}, undefined, undefined);
    // A grant that the Worker mints from without the query.
    const grant = await fake.grant(TOKEN);
    const minted = await now("", { "x-ember-grant": grant });
    expect([minted.headers.get("cache-control"), fake.calls.handle]).toEqual(["no-store", 0]);
    await now("?disableCookieCache=true&n=1", { "x-ember-grant": grant });
    expect(fake.handled).toEqual([{ refresh: false }]);
    // Every place taken, and more in line: it does not wait.
    const open = gate<void>();
    fake.handleHook = () => open.p;
    const flood = Array.from({ length: 6 }, (_, i) => path.send(tokenRequest({ token: `made-up-${i}` }), {}, undefined, undefined));
    await vi.waitFor(() => expect(path.admission()).toEqual({ inFlight: 4, held: 2 }));
    const before = fake.calls.handle;
    const asked = now("?disableCookieCache=true", { "x-ember-grant": "none" });
    await vi.waitFor(() => expect(fake.calls.handle).toBe(before + 1));
    open.resolve();
    await Promise.all([...flood, asked]);
  });

  it("counts every reason once, refreshes, and DO feed reads (colo stays 0 in b5)", async () => {
    const path = makePath(fake, clock);
    await refresh(path, tokenRequest({ grant: "none" }));
    await refresh(path, tokenRequest());
    await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }));
    expect(path.stats.refreshes).toBe(1);
    expect(path.stats.refreshFallbacks).toMatchObject({ "client-fresh": 1, "no-grant": 1 });
    expect(Object.values(path.stats.refreshFallbacks).reduce((a, b) => a + b, 0)).toBe(2);
    expect(path.stats.feedReads).toEqual({ do: 0, colo: 0 });
  });
});

describe("N = 1 compact index (#384)", () => {
  it("N = 1's sharedRefreshPath indexes every page in the compact index and preserves claims, expiry, and revocation on untagged ids", async () => {
    // Untagged Better Auth-style ids and tokens (no shard tag at N = 1).
    const token = "untaggedSessionToken0123456789abcd";
    const otherToken = "otherUntaggedToken0123456789abcdef";
    const sid = "session_untagged_1";
    const sub = "user_untagged_1";
    const otherSid = "session_untagged_2";
    const otherSub = "user_untagged_2";
    const claims = { email: "n1@example.com", role: "member" };

    // Build an N = 1 path exactly as worker.ts / lazy.ts do (no `compact: true` option).
    const path = sharedRefreshPath({ binding: "AUTH_COMPACT_N1", instance: "auth" }, pathOptions(fake, clock, { cache: () => null }));

    // Grant issued on page 0; advance across two full closed pages into an open page 2.
    const g0 = await fake.grant(token, { sid, sub, p: claims });
    const gOther = await fake.grant(otherToken, { sid: otherSid, sub: otherSub, p: { email: "other@example.com" } });
    fake.advance(2 * PAGE_SIZE + 50);
    clock.t += 2_000;

    // Live grant mints with identical claims, iat, and exp, and every adopted page holds its compact index in place.
    const r1 = await refresh(path, tokenRequest({ token, grant: g0 }));
    expect(r1.minted).toBe(true);
    // The pages the grant's range needs (the fake's floor is 0 here); asserted by page, not by count (Mira 4933551516).
    for (const n of [0, 1, 2]) expect(path.pages.has(n), `page ${n}`).toBe(true);
    for (const c of path.pages.values()) {
      expect(c.compact).toBeDefined();
      expect(c.compact!.rows).toBe(c.rows);
      // Rows are sorted by their first 32-bit key prefix.
      for (let o = ROW_BYTES; o < c.rows.length; o += ROW_BYTES) {
        const pPrev = new DataView(c.rows.buffer, c.rows.byteOffset + o - ROW_BYTES + 2, 4).getUint32(0);
        const pCur = new DataView(c.rows.buffer, c.rows.byteOffset + o + 2, 4).getUint32(0);
        expect(pPrev).toBeLessThanOrEqual(pCur);
      }
    }
    const { payload, protectedHeader } = await fake.verify(r1.jwt);
    expect(protectedHeader).toEqual({ alg: "EdDSA", kid: "j1" });
    expect(payload.email).toBe("n1@example.com");
    expect(payload.role).toBe("member");
    expect(payload.sub).toBe(sub);
    expect(payload.iat).toBe(Math.floor((clock.t - S) / 1000));
    expect(payload.exp).toBe(payload.iat! + 300);
    expect(await payloadOf(r1.grant!)).toMatchObject({ sid, sub, seq: fake.head, at: clock.t, iat: payload.iat, p: claims });

    // Open-page suffix merge: append session revocation on open page 2, refresh snapshot, check exact invalidation.
    fake.write(`s:${sid}`);
    clock.t += A;
    expect((await refresh(path, tokenRequest({ token, grant: r1.grant! }))).reason).toBe("invalidated");
    expect(path.pages.get(2)!.compact!.rows).toBe(path.pages.get(2)!.rows);
    // Unaffected session still mints.
    expect((await refresh(path, tokenRequest({ token: otherToken, grant: gOther }))).minted).toBe(true);

    // User revocation on a closed page: grant issued before revocation is refused after closing the page.
    const gBeforeUserRev = await fake.grant(otherToken, { sid: otherSid, sub: otherSub, p: { email: "other@example.com" } });
    fake.write(`u:${otherSub}`);
    fake.advance(PAGE_SIZE);
    clock.t += A;
    expect((await refresh(path, tokenRequest({ token: otherToken, grant: gBeforeUserRev }))).reason).toBe("invalidated");

    // N = 1 still enforces the full 2²³-bit spill filter width (scaled P = 4 filters are N > 1 only).
    const cleanToken = "cleanUntaggedToken0123456789abcdef";
    fake.floor = PAGE_SIZE;
    fake.spill = { from: 0, keys: ["s:other"] };
    fake.filterBytes = FILTER_BYTES / 4;
    const scaled = makePath(fake, clock, { cache: () => null });
    expect((await refresh(scaled, tokenRequest({ token: cleanToken, grant: await fake.grant(cleanToken, { sid: "clean_s", sub: "clean_u", seq: 10 }) }))).minted).toBe(false);
    fake.filterBytes = FILTER_BYTES;
    const full = makePath(fake, clock, { cache: () => null });
    expect((await refresh(full, tokenRequest({ token: cleanToken, grant: await fake.grant(cleanToken, { sid: "clean_s", sub: "clean_u", seq: 10 }) }))).minted).toBe(true);
  });
});
