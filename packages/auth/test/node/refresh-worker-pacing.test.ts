/**
 * #217 b5, what the Worker refresh path asks of the Auth DO when it cannot serve (docs/design/auth-refresh.md §3.4,
 * §3.6, b5-9): the review's probes (PR #324, review A: B1, M1, M2), kept as regression tests over the Node fake DO.
 * - B1: a grant no snapshot can ever cover (an older epoch, below the spill range, below the floor with no spill)
 *   takes the DO path at once, with no feed read: after a gap, the old-epoch herd costs the DO one call each.
 * - M1: the mint re-checks P's and E's age after the key wait.
 * - M2: every key fetch is paced (one per A/2 after one that left no usable key), and a K refetch that fails leaves
 *   the pages to refresh on the key the isolate holds.
 * Fake clocks for every protocol time; no wall-clock bound is asserted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_SIZE } from "../../src/refresh/wire.ts";
import { A, FakeAuth, gate, makePath, refresh, T0, TOKEN, tokenRequest, turnsUntil, waitUntil, type Clock } from "./refresh-fake-do.ts";

let clock: Clock;
let fake: FakeAuth;
beforeEach(async () => {
  clock = { t: T0 };
  fake = await new FakeAuth(clock).init();
});

/** The DO calls `run()` makes. */
async function callsOf<T>(run: () => Promise<T>) {
  const before = { ...fake.calls };
  const value = await run();
  const after = fake.calls;
  return { value, calls: { signingKey: after.signingKey - before.signingKey, invalidations: after.invalidations - before.invalidations, spill: after.spill - before.spill, handle: after.handle - before.handle } };
}

/** 20 refreshes of `grant` 10 ms apart (DO time): their reasons and the DO calls they made. */
const herd = (path: ReturnType<typeof makePath>, grant: string) =>
  callsOf(async () => {
    const reasons = new Set<string | null>();
    for (let i = 0; i < 20; i++) {
      clock.t += 10;
      reasons.add((await refresh(path, tokenRequest({ grant }), waitUntil())).reason);
    }
    return [...reasons];
  });

describe("B1: a grant no snapshot can cover costs the DO one call, no feed read", () => {
  it("a grant from an older epoch (after a gap): feed-epoch at once; a grant issued after P waits for one key fetch", async () => {
    const path = makePath(fake, clock);
    const old = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant: old }))).minted).toBe(true);
    // The feed re-created (a gap): a new epoch. A grant from it, issued after the isolate's P: one key fetch (the key
    // answer is a snapshot of the new epoch, and the key re-bound to it) serves it.
    fake.ep = "ep2";
    clock.t += 10;
    const fresh = await fake.grant(TOKEN);
    const first = await callsOf(() => refresh(path, tokenRequest({ grant: fresh })));
    expect(first.value.minted).toBe(true);
    expect(first.calls).toEqual({ signingKey: 1, invalidations: 0, spill: 0, handle: 0 });
    // Every client still holding a grant of the old epoch: issued before P, so no refresh can serve it.
    const r = await herd(path, old);
    expect(r.value).toEqual(["feed-epoch"]);
    expect(r.calls).toEqual({ signingKey: 0, invalidations: 0, spill: 0, handle: 20 });
  });

  it("grants from a feed re-created after P: one key fetch per A/2 per isolate, the others decide at once", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    // The DO answers the new epoch to grants but, for this probe, never to the feed: P stays on ep1.
    fake.ep = "ep2";
    clock.t += 10;
    const newer = await fake.grant(TOKEN);
    fake.ep = "ep1";
    const r = await herd(path, newer);
    expect(r.value).toEqual(["feed-epoch"]);
    expect(r.calls).toEqual({ signingKey: 1, invalidations: 0, spill: 0, handle: 20 });
  });

  it("a grant below the floor with no spill (idle longer than feedRetention): feed-floor at once", async () => {
    const path = makePath(fake, clock);
    const old = await fake.grant(TOKEN);
    fake.advance(3 * PAGE_SIZE);
    fake.floor = 2 * PAGE_SIZE;
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    const r = await herd(path, old);
    expect(r.value).toEqual(["feed-floor"]);
    expect(r.calls).toEqual({ signingKey: 0, invalidations: 0, spill: 0, handle: 20 });
  });

  it("a grant below the spill range: feed-floor at once; one in it reads the page and the filter once", async () => {
    const path = makePath(fake, clock);
    const below = await fake.grant(TOKEN);
    fake.advance(PAGE_SIZE);
    const inSpill = await fake.grant(TOKEN);
    fake.advance(2 * PAGE_SIZE);
    fake.spill = { from: PAGE_SIZE, keys: ["s:other"] };
    fake.floor = 2 * PAGE_SIZE;
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    const r = await herd(path, below);
    expect(r.value).toEqual(["feed-floor"]);
    expect(r.calls).toEqual({ signingKey: 0, invalidations: 0, spill: 0, handle: 20 });
    const s = await herd(path, inSpill);
    expect(s.value).toEqual([null]);
    // Its first request reads what P lacks, once: page 2 (a cold isolate holds page(head) only) and the filter.
    expect(s.calls).toEqual({ signingKey: 0, invalidations: 1, spill: 1, handle: 0 });
  });

  it("a fill that finds the DO has pruned what P lacks: one feed read, then feed-floor at once on the DO's snapshot", async () => {
    const path = makePath(fake, clock);
    const old = await fake.grant(TOKEN);
    fake.advance(2 * PAGE_SIZE);
    // A cold isolate: P from the key answer (page(head) only), floor 0.
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    // The DO prunes below 2 pages (feedRetention, no spill) after P: page 0, which the old grant needs, is gone.
    fake.floor = 2 * PAGE_SIZE;
    const r = await herd(path, old);
    expect(r.value).toEqual(["feed-floor"]);
    // The first request's fill gets the DO's pages from its floor on (a newer snapshot, floor 2 pages): the old grant
    // is not coverable under it, and no later request reads the feed for it.
    expect(r.calls).toEqual({ signingKey: 0, invalidations: 1, spill: 0, handle: 20 });
    expect(path.P!.floor).toBe(2 * PAGE_SIZE);
  });
});

describe("M1: the mint re-checks the snapshot's age after the key wait", () => {
  it("a request that waited for its key while P aged past A takes the DO path (feed-stale)", async () => {
    // Timers and Date are faked: the test moves on once the request is parked on its key wait (that wait's one timer),
    // never after a real-time sleep a loaded machine could outrun.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: T0 });
    try {
      const path = makePath(fake, clock);
      const grant = await fake.grant(TOKEN);
      expect((await refresh(path, tokenRequest({ grant }))).minted).toBe(true);
      // A planned rotation (k:j1) adopted into P1; the key refetch hangs.
      clock.t = T0 + 1_000;
      fake.write("k:j1");
      await fake.newJwt("j2");
      clock.t = T0 + 6_000;
      const kg = gate<void>();
      fake.keyGate = kg.p;
      const wu = waitUntil();
      await refresh(path, tokenRequest({ grant }), wu);
      await wu.settle(); // the background refresh of P
      const P1at = path.P!.at;
      expect(P1at).toBeGreaterThan(T0 + 1_000);
      // P1 within A, P₀'s grace over: the request waits for the key; 400 ms pass meanwhile, then it answers.
      clock.t = P1at + A - 100;
      const pending = refresh(path, tokenRequest({ grant }), wu);
      await turnsUntil(() => vi.getTimerCount() >= 1, "the request parked on its key wait");
      clock.t = P1at + A + 300;
      kg.resolve();
      let out: Awaited<typeof pending> | undefined;
      void pending.then((r) => (out = r));
      // The key wait looks at its fetch every 10 ms (timer time): run those looks until the request answers.
      await turnsUntil(() => out !== undefined, "the request's answer", () => vi.advanceTimersByTimeAsync(10));
      expect(out).toMatchObject({ minted: false, reason: "feed-stale" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("M2: every key fetch is paced", () => {
  it("signingKey failing after a planned rotation: at most one key fetch per A/2, whatever the requests", async () => {
    const path = makePath(fake, clock);
    const grant = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant }))).minted).toBe(true);
    clock.t += 1_000;
    fake.write("k:j1");
    fake.signingKey = async () => {
      fake.calls.signingKey++;
      throw new Error("overloaded");
    };
    const wu = waitUntil();
    clock.t += A / 2 + 1;
    await refresh(path, tokenRequest({ grant }), wu);
    await wu.settle();
    const start = clock.t;
    const r = await callsOf(async () => {
      const reasons: Array<string | null> = [];
      for (let i = 0; i < 20; i++) {
        clock.t += 400;
        reasons.push((await refresh(path, tokenRequest({ grant }), wu)).reason);
        await wu.settle();
      }
      return reasons;
    });
    // 8 s of requests: a fetch at most every A/2 (5 s), from the one the first refresh above started.
    expect(r.calls.signingKey).toBeLessThanOrEqual(Math.floor((clock.t - start) / (A / 2)) + 1);
    // Served on P₀'s grace, then the DO path (no-key): never a wait for a fetch that is not allowed to start.
    expect(new Set(r.value)).toEqual(new Set([null, "no-key"]));
  });

  it("a K refetch that fails leaves the pages to refresh: the snapshot stays within A and the Worker serves", async () => {
    const path = makePath(fake, clock);
    const grant = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant }))).minted).toBe(true);
    // K (10 min) elapsed since the key was fetched; the DO fails every key fetch from now on.
    path.key!.fetchedAt = clock.t - 10 * 60_000 - 1;
    fake.signingKey = async () => {
      fake.calls.signingKey++;
      throw new Error("overloaded");
    };
    const wu = waitUntil();
    for (let i = 0; i < 6; i++) {
      clock.t += A / 2 + 1;
      fake.advance(1);
      const r = await refresh(path, tokenRequest({ grant }), wu);
      await wu.settle();
      expect(r, `refresh ${i}`).toMatchObject({ minted: true, reason: null });
      expect(clock.t - path.P!.at).toBeLessThanOrEqual(A);
    }
    // One key fetch per A/2 at most (each refresh above is A/2 + 1 apart).
    expect(fake.calls.signingKey).toBeLessThanOrEqual(1 + 6);
  });
});

describe("§9's b5 row: a key above the snapshot's head", () => {
  it("signs while within A of its own point, then refetches; the effective point stays P's", async () => {
    const path = makePath(fake, clock);
    const grant = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant }))).minted).toBe(true);
    // The key's page newer than P (as a key answer adopted after the snapshot the request decides on).
    const k = path.key!;
    k.seq = path.P!.head + 5;
    k.at = clock.t;
    clock.t += A - 1;
    // P is still within A (no refresh: the fake's feed is unchanged), the key's own point too.
    const inside = await callsOf(() => refresh(path, tokenRequest({ grant })));
    expect(inside.value.minted).toBe(true);
    expect(inside.calls.signingKey).toBe(0);
    // Past A of its own point: not usable, fetched again within the request (one call), then it signs.
    clock.t += 2;
    const past = await callsOf(() => refresh(path, tokenRequest({ grant })));
    expect(past.value.minted).toBe(true);
    expect(past.calls.signingKey).toBe(1);
  });
});

describe("§9's b5 row: an emergency rotation's bad-grant herd, real grants", () => {
  // Date is faked and frozen: a hold and the class-1 window (both real time in production) run out only when the test
  // moves Date, never under the machine's load.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: T0 }));
  afterEach(() => void vi.useRealTimers());
  /** Resolves once `cond()` holds (the test's own timeout bounds it). */
  const waitFor = async (cond: () => boolean) => {
    while (!cond()) await new Promise((r) => setTimeout(r, 2));
  };

  it("grants under the deleted grant kid: bad-grant through admission, one key fetch per A/2 for the strange kid", async () => {
    const path = makePath(fake, clock, { hold: { ms: 60_000, jitterMs: 0 } });
    const old = await Promise.all([0, 1, 2, 3, 4].map((i) => fake.grant(TOKEN, { sid: `h${i}` })));
    expect((await refresh(path, tokenRequest({ grant: old[0]! }))).minted).toBe(true);
    // A new Kr (g1 deleted): one client already holds a g2 grant, and its kid makes the isolate fetch the key.
    await fake.newGrantKey("g2");
    clock.t += 10;
    const learn = await callsOf(async () => refresh(path, tokenRequest({ grant: await fake.grant(TOKEN, { sid: "n" }) })));
    expect(learn.calls.signingKey).toBe(1);
    expect(path.feed!.kid).toBe("g2");
    // DO-path slots busy (4 slow requests): the g1 herd is held, not forwarded, and fetches no key within A/2.
    const release = gate<void>();
    fake.handleGate = release.p;
    clock.t += 10;
    const before = { calls: { ...fake.calls }, held: path.stats.admissionHeld };
    const blockers = [0, 1, 2, 3].map(() => refresh(path, tokenRequest({ grant: "junk" })));
    await waitFor(() => fake.calls.handle - before.calls.handle === 4);
    const herdP = old.map((g) => refresh(path, tokenRequest({ grant: g })));
    await waitFor(() => path.stats.admissionHeld - before.held === 5);
    expect(path.admission()).toEqual({ inFlight: 4, held: 5 });
    expect(fake.calls.handle - before.calls.handle).toBe(4);
    fake.handleGate = null;
    release.resolve();
    const rs = await Promise.all([...blockers, ...herdP]);
    expect(rs.map((r) => r.reason)).toEqual(Array(9).fill("bad-grant"));
    expect(fake.calls.signingKey - before.calls.signingKey).toBe(0);
    expect(fake.calls.handle - before.calls.handle).toBe(9);
    expect(path.admission()).toEqual({ inFlight: 0, held: 0 });
    // A/2 later the strange kid may ask once more (the key is still g2): one fetch, still bad-grant.
    clock.t += A / 2;
    const again = await herd(path, old[1]!);
    expect(again.value).toEqual(["bad-grant"]);
    expect(again.calls).toEqual({ signingKey: 1, invalidations: 0, spill: 0, handle: 20 });
  });
});

describe("a request that ended in the middle holds nobody (its fetch never settles, its timers never fire)", () => {
  const NEVER = new Promise<never>(() => undefined);
  const FOREVER = 2 ** 31 - 1;

  it("a key fetch that was lost: the next request fetches the key itself", async () => {
    const path = makePath(fake, clock, { waits: { tierMs: FOREVER, coldMs: FOREVER, stuckMs: 50 } });
    fake.keyGate = NEVER;
    void refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }));
    await turnsUntil(() => fake.calls.signingKey === 1, "the key fetch");
    fake.keyGate = null;
    await new Promise((r) => setTimeout(r, 60));
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    expect(fake.calls).toMatchObject({ signingKey: 2, handle: 0 });
  });

  it("a lost key fetch is made again once: a caller whose timer fires after the whole of it takes its key too", async () => {
    const path = makePath(fake, clock, { waits: { tierMs: FOREVER, coldMs: FOREVER, stuckMs: 50 } });
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    // K is due and P too old: the feed refresh fetches the key, and its request ends there.
    clock.t += 11 * 60_000;
    fake.keyGate = NEVER;
    void refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }));
    await turnsUntil(() => fake.calls.signingKey === 2, "the key fetch of the feed refresh");
    fake.keyGate = null;
    // A grant under a strange kid asks for the key on the other flight: it waits, and its look fires only below.
    const looks: Array<() => void> = [];
    const real = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms?: number) => (ms === 10 ? looks.push(f) : real(f, ms))) as unknown as typeof setTimeout);
    const late = refresh(path, tokenRequest({ grant: "eg1.strange.cGF5bG9hZA.bWFj" }));
    await turnsUntil(() => looks.length === 1, "the one that waits for it");
    timers.mockRestore();
    await new Promise((r) => setTimeout(r, 60));
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    expect(fake.calls.signingKey).toBe(3);
    looks.forEach((f) => f());
    expect((await late).reason).toBe("bad-grant");
    expect(fake.calls.signingKey).toBe(3);
  });

  it("admission: slots that were never given back count for the longest hold, no more", async () => {
    const path = makePath(fake, clock, { hold: { ms: 100, jitterMs: 0 } });
    fake.handleGate = NEVER;
    for (let i = 0; i < 4; i++) void refresh(path, tokenRequest({ grant: "junk" }));
    await turnsUntil(() => fake.calls.handle === 4, "four requests at the DO");
    fake.handleGate = null;
    expect(path.admission()).toEqual({ inFlight: 4, held: 0 });
    await new Promise((r) => setTimeout(r, 120));
    // It takes a slot at once.
    expect((await refresh(path, tokenRequest({ grant: "junk" }))).reason).toBe("bad-grant");
    expect(path.stats.admissionHeld).toBe(0);
    expect(path.admission()).toEqual({ inFlight: 0, held: 0 });
  });

  it("admission: a held request that is gone leaves the line, and the one behind it takes the next slot", async () => {
    const path = makePath(fake, clock, { hold: { ms: FOREVER, jitterMs: 0 } });
    const release = gate<void>();
    fake.handleGate = release.p;
    const blockers = [0, 1, 2, 3].map(() => refresh(path, tokenRequest({ grant: "junk" })));
    await turnsUntil(() => fake.calls.handle === 4, "four requests at the DO");
    // Its first look for a turn is its last: its timer never fires.
    const real = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms?: number) => (ms === 10 ? 0 : real(f, ms))) as unknown as typeof setTimeout);
    void refresh(path, tokenRequest({ grant: "junk" }));
    await turnsUntil(() => path.admission().held === 1, "the first in line");
    timers.mockRestore();
    const behind = refresh(path, tokenRequest({ grant: "junk" }));
    await turnsUntil(() => path.admission().held === 2, "the one behind it");
    fake.handleGate = null;
    release.resolve();
    expect((await behind).reason).toBe("bad-grant");
    await Promise.all(blockers);
    expect(fake.calls.handle).toBe(5);
    expect(path.admission()).toEqual({ inFlight: 0, held: 0 });
  });

  it("admission: a held request taken for gone while the isolate was busy is in line again", async () => {
    const path = makePath(fake, clock, { hold: { ms: FOREVER, jitterMs: 0 } });
    const release = gate<void>();
    fake.handleGate = release.p;
    const all = [0, 1, 2, 3].map(() => refresh(path, tokenRequest({ grant: "junk" })));
    await turnsUntil(() => fake.calls.handle === 4, "four requests at the DO");
    all.push(refresh(path, tokenRequest({ grant: "junk" })));
    await turnsUntil(() => path.admission().held === 1, "the first in line");
    // Two seconds pass in which its timer could not run; the next request finds it silent, and takes its place.
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now() + 2_000);
    try {
      all.push(refresh(path, tokenRequest({ grant: "junk" })));
      await turnsUntil(() => path.admission().held === 2, "both in line");
      fake.handleGate = null;
      release.resolve();
      expect((await Promise.all(all)).map((r) => r.reason)).toEqual(all.map(() => "bad-grant"));
      expect(path.admission()).toEqual({ inFlight: 0, held: 0 });
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });
});

describe("a header that is not a grant names no kid (review thread 4839952877)", () => {
  it("x-ember-grant: garbage is bad-grant with no key fetch, however often", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    const r = await herd(path, "garbage");
    expect(r.value).toEqual(["bad-grant"]);
    expect(r.calls).toEqual({ signingKey: 0, invalidations: 0, spill: 0, handle: 20 });
  });
});

describe("re-check round 1 (N1, N2): a fill that brings nothing is paced", () => {
  /** The DO's feed reads fail (an overloaded DO answers fast with an error). */
  const failingFeed = () => {
    fake.invalidations = async (q) => {
      if ("from" in q) fake.calls.invalidations++;
      else fake.calls.spill++;
      throw new Error("overloaded");
    };
  };

  it("N1: a grant two pages behind a fresh P, the feed failing: one feed read, then feed-floor at once for A/2", async () => {
    const path = makePath(fake, clock);
    const old = await fake.grant(TOKEN);
    fake.advance(2 * PAGE_SIZE);
    // A cold isolate: P from the key answer, page(head) only.
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    failingFeed();
    const r = await herd(path, old);
    expect(r.value).toEqual(["feed-floor"]);
    expect(r.calls).toEqual({ signingKey: 0, invalidations: 1, spill: 0, handle: 20 });
    // A/2 later: P is past its refresh threshold too. One background refresh and one fill, both failing, each then
    // paced again for A/2: 2 reads for 20 requests.
    clock.t += A / 2;
    const again = await herd(path, old);
    expect(again.value).toEqual(["feed-floor"]);
    expect(again.calls).toEqual({ signingKey: 0, invalidations: 2, spill: 0, handle: 20 });
  });

  it("N1: the same with P past A (the stale wait paced): feed-stale at once, the stale wait's one read and no fill", async () => {
    const path = makePath(fake, clock);
    const old = await fake.grant(TOKEN);
    fake.advance(2 * PAGE_SIZE);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    failingFeed();
    fake.signingKey = async () => {
      fake.calls.signingKey++;
      throw new Error("overloaded");
    };
    clock.t += A + 1;
    const r = await herd(path, old);
    expect(r.value).toEqual(["feed-stale"]);
    expect(r.calls).toEqual({ signingKey: 0, invalidations: 1, spill: 0, handle: 20 });
  });

  it("N2: an emergency rotation while P is within A: the fill's unverifiable page makes the isolate fetch the key, old-kid grants are then bad-grant", async () => {
    const path = makePath(fake, clock);
    const old = await fake.grant(TOKEN);
    fake.advance(2 * PAGE_SIZE);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    await fake.newGrantKey("g2");
    const r = await herd(path, old);
    // The first request: one page read (under g2: unverifiable), then the key (g2), and the grant's kid is not P's.
    expect(r.value).toEqual(["feed-epoch", "bad-grant"]);
    expect(r.calls).toEqual({ signingKey: 1, invalidations: 1, spill: 0, handle: 20 });
    expect(path.feed!.kid).toBe("g2");
  });

  it("a grant of an epoch the DO has already left (ep2 against a DO on ep3), 40 requests over 12 s: one key fetch per A/2", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    fake.ep = "ep2";
    clock.t += 10;
    const g2 = await fake.grant(TOKEN);
    fake.ep = "ep3";
    const calls = await callsOf(async () => {
      const reasons = new Set<string | null>();
      for (let i = 0; i < 40; i++) {
        clock.t += 300;
        reasons.add((await refresh(path, tokenRequest({ grant: g2 }), waitUntil())).reason);
      }
      return [...reasons];
    });
    expect(calls.value).toEqual(["feed-epoch"]);
    expect(calls.calls).toEqual({ signingKey: 1, invalidations: 1, spill: 0, handle: 40 });
    expect(path.P!.ep).toBe("ep3");
  });

  it("a newer-epoch grant below the key answer's open page, its session revoked after it: invalidated", async () => {
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    fake.ep = "ep2";
    fake.rows = [];
    fake.head = 0;
    fake.floor = 0;
    clock.t += 10;
    const g2 = await fake.grant(TOKEN);
    fake.advance(PAGE_SIZE + 5);
    fake.write("s:s1");
    const r = await callsOf(async () => {
      const reasons = new Set<string | null>();
      for (let i = 0; i < 3; i++) {
        clock.t += 10;
        reasons.add((await refresh(path, tokenRequest({ grant: g2 }), waitUntil())).reason);
      }
      return [...reasons];
    });
    expect(r.value).toEqual(["invalidated"]);
    expect(r.calls).toEqual({ signingKey: 1, invalidations: 1, spill: 0, handle: 3 });
  });
});

describe("#331: the threshold refresh, the stale wait and the fills are paced apart", () => {
  /** The latest threshold (3A/4). */
  const LATEST = { random: () => 1 - Number.EPSILON };
  const reads = () => fake.calls.signingKey + fake.calls.invalidations + fake.calls.spill;
  /** The DO's feed reads and key answers throw while `down()`. */
  const failing = (down: () => boolean) => {
    const { invalidations, signingKey } = fake;
    fake.invalidations = async (q) => {
      if (!down()) return invalidations.call(fake, q);
      if ("from" in q) fake.calls.invalidations++;
      else fake.calls.spill++;
      throw new Error("overloaded");
    };
    fake.signingKey = async () => {
      if (!down()) return signingKey.call(fake);
      fake.calls.signingKey++;
      throw new Error("overloaded");
    };
  };
  /** A request every 100 ms from `from` to `to` (after P): the times at which the DO was read, and the DO path's calls. */
  const traffic = async (path: ReturnType<typeof makePath>, grant: string, from: number, to: number) => {
    const wu = waitUntil();
    const readAt: number[] = [];
    const handledAt: number[] = [];
    for (let t = from; t <= to; t += 100) {
      clock.t = T0 + t;
      const before = { reads: reads(), handle: fake.calls.handle };
      await refresh(path, tokenRequest({ grant }), wu);
      await wu.settle();
      for (let i = before.reads; i < reads(); i++) readAt.push(t);
      if (fake.calls.handle > before.handle) handledAt.push(t);
    }
    return { readAt, handledAt };
  };

  it("F1: one refresh failed at the latest threshold: the first request past A waits for one that serves it, and none takes the DO path", async () => {
    const path = makePath(fake, clock, LATEST);
    const grant = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant }))).minted).toBe(true);
    failing(() => clock.t < T0 + A);
    const r = await traffic(path, grant, 100, 14_000);
    expect(r).toEqual({ readAt: [7_600, 10_100], handledAt: [] });
  });

  it("F1: a DO that goes on failing is read once per A/2, no more than from the earliest threshold on; a refresh that failed late holds the wait back for A/4", async () => {
    const early = makePath(fake, clock);
    const grant = await fake.grant(TOKEN);
    expect((await refresh(early, tokenRequest({ grant }))).minted).toBe(true);
    const late = makePath(fake, clock, LATEST);
    expect((await refresh(late, tokenRequest({ grant }))).minted).toBe(true);
    const idle = makePath(fake, clock);
    expect((await refresh(idle, tokenRequest({ grant }))).minted).toBe(true);
    failing(() => true);
    expect((await traffic(early, grant, 100, 30_000)).readAt).toEqual([5_100, 10_100, 15_100, 20_100, 25_100]);
    const r = await traffic(late, grant, 100, 30_000);
    expect(r.readAt).toEqual([7_600, 10_100, 15_100, 20_100, 25_100]);
    // Each request past A costs its own call, as without the Worker path.
    expect(r.handledAt).toHaveLength(200);
    expect((await traffic(idle, grant, 9_900, 20_000)).readAt).toEqual([9_900, 12_400, 17_400]);
  });

  const turns = async () => {
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  };
  /** `n` requests at the same time, `t` ms after P. */
  const together = async (path: ReturnType<typeof makePath>, grant: string, n: number, t: number, wu?: ReturnType<typeof waitUntil>) => {
    clock.t = T0 + t;
    const before = reads();
    await Promise.all(Array.from({ length: n }, () => refresh(path, tokenRequest({ grant }), wu)));
    await wu?.settle();
    return reads() - before;
  };

  it.each([true, false])("F1: requests at the same time share the read that fails: none starts another after it (`waitUntil`: %s)", async (background) => {
    const path = makePath(fake, clock, LATEST);
    const grant = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant }))).minted).toBe(true);
    // (A read that is out long enough for the others to join it.)
    fake.invalidations = async () => {
      fake.calls.invalidations++;
      await turns();
      throw new Error("overloaded");
    };
    const wu = background ? waitUntil() : undefined;
    const made: Array<[number, number]> = [];
    for (const t of [7_600, 7_700, 10_000, 10_100, 10_200, 15_000, 15_100, 15_200]) {
      const n = await together(path, grant, 3, t, wu);
      if (n) made.push([t, n]);
    }
    expect(made).toEqual([[7_600, 1], [10_100, 1], [15_100, 1]]);
    // Nor after one that succeeds.
    fake = await new FakeAuth(clock).init();
    clock.t = T0;
    const well = makePath(fake, clock, LATEST);
    const next = await fake.grant(TOKEN);
    expect((await refresh(well, tokenRequest({ grant: next }))).minted).toBe(true);
    const { invalidations } = fake;
    fake.invalidations = async (q) => (await turns(), invalidations.call(fake, q));
    expect(await together(well, next, 3, 7_600, wu)).toBe(1);
  });

  it("F1: past A, requests that find the background refresh still running, which then fails: no read of their own", async () => {
    const path = makePath(fake, clock, LATEST);
    const grant = await fake.grant(TOKEN);
    expect((await refresh(path, tokenRequest({ grant }))).minted).toBe(true);
    const held = gate<never>();
    fake.invalidations = async () => (fake.calls.invalidations++, held.p);
    const wu = waitUntil();
    const before = reads();
    clock.t = T0 + 9_900;
    expect((await refresh(path, tokenRequest({ grant }), wu)).minted).toBe(true);
    clock.t = T0 + 10_100;
    const late = Promise.all([1, 2, 3].map(() => refresh(path, tokenRequest({ grant }), wu)));
    await turns();
    held.reject(new Error("overloaded"));
    expect((await late).map((r) => r.reason)).toEqual(["feed-stale", "feed-stale", "feed-stale"]);
    await wu.settle();
    expect(reads() - before).toBe(1);
  });

  /** A cold isolate on page 5 (its open page only), and a grant on each of the pages 0 to 4. */
  const onFivePages = async () => {
    const grants: string[] = [];
    for (let n = 0; n < 5; n++) {
      grants.push(await fake.grant(TOKEN));
      fake.advance(PAGE_SIZE);
    }
    const path = makePath(fake, clock);
    expect((await refresh(path, tokenRequest({ grant: await fake.grant(TOKEN) }))).minted).toBe(true);
    return { path, grants };
  };

  it("F2: a page the DO keeps back holds up the grants that need it, for one fill; one above it is filled and served", async () => {
    const { path, grants } = await onFivePages();
    fake.withhold.add(1);
    const first = await herd(path, grants[0]!);
    expect(first.value).toEqual(["feed-floor"]);
    // Page 0, then none from 1 on; the head page (a newer snapshot), and page 1 once more under it.
    expect(first.calls).toEqual({ signingKey: 0, invalidations: 4, spill: 0, handle: 20 });
    // Page 1 itself: needs the same page, no read.
    const same = await herd(path, grants[1]!);
    expect(same.value).toEqual(["feed-floor"]);
    expect(same.calls).toEqual({ signingKey: 0, invalidations: 0, spill: 0, handle: 20 });
    // Above it: one read for all of them.
    const above = await herd(path, grants[2]!);
    expect(above.value).toEqual([null]);
    expect(above.calls).toEqual({ signingKey: 0, invalidations: 1, spill: 0, handle: 0 });
  });

  it("F2: a second page kept back within A/2 holds up every grant: a DO that keeps back page after page is a failing one", async () => {
    const { path, grants } = await onFivePages();
    for (const n of [0, 1, 2, 3, 4]) fake.withhold.add(n);
    const made: number[] = [];
    for (const g of grants) {
      const r = await herd(path, g);
      expect(r.value).toEqual(["feed-floor"]);
      expect(r.calls.handle).toBe(20);
      made.push(r.calls.invalidations);
    }
    // Two fills (none from the page on, the head page, none again), then nothing for A/2, whatever the page.
    expect(made).toEqual([3, 3, 0, 0, 0]);
  });

  it("F2: a DO that fails is read for one grant, whatever page the others need, as before", async () => {
    const { path, grants } = await onFivePages();
    failing(() => true);
    const made: number[] = [];
    for (const g of grants) made.push((await herd(path, g)).calls.invalidations);
    expect(made).toEqual([1, 0, 0, 0, 0]);
  });
});
