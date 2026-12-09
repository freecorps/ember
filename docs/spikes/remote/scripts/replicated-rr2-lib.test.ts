// `bun test docs/spikes/remote/scripts/replicated-rr2-lib.test.ts`: R-r2's pure helpers (replicated-rr2-lib.ts).
import { describe, expect, test } from "bun:test";
import { caughtUp, driveFits, endDrive, markInterrupted, type MinuteRows, outcomeOf, runLifecycle, analyticsRowsWritten, analyticsSeesWarm, c1Rows, emptyBucket, gqlAccount, minuteWindow, r2Classes, readWindow, RowsGrowth, RowsWatch, scrub, TokenSource, tokenFetch, toMinute, listBuckets, listNamespaces, listWorkers, pairLatencies, pct, projectRows, sampleIndices, subscriberLatencies, TargetReads, type CfRequest } from "./replicated-rr2-lib.ts";

describe("latencies", () => {
  test("nearest-rank percentiles", () => {
    expect(pct([], 50)).toBeNull();
    expect(pct([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(pct(Array.from({ length: 100 }, (_, i) => i + 1), 99)).toBe(99);
    expect(pct([7], 99)).toBe(7);
  });

  test("a polled pair: upper = end of the first read holding it, lower = start of the read before it", () => {
    const t = new TargetReads();
    t.add({ n: 2, start: 1_000, end: 1_200 });
    t.add({ n: 2, start: 6_000, end: 6_300 });
    t.add({ n: 1000, start: 11_000, end: 11_400 });
    t.add({ n: 1001, start: 16_000, end: 16_100 });
    const r = pairLatencies([{ n: 1000, at: 5_000 }, { n: 1001, at: 12_000 }], [t]);
    expect(r).toEqual({ upper: [6_400, 4_100], lower: [1_000, 0], poll: [5_400, 4_100], missed: 0 });
  });

  test("a later value holds an earlier write; a value never read is a miss", () => {
    const t = new TargetReads();
    t.add({ n: 2, start: 0, end: 100 });
    t.add({ n: 1002, start: 20_000, end: 20_500 });
    const r = pairLatencies([{ n: 1000, at: 1_000 }, { n: 1003, at: 2_000 }], [t]);
    expect(r).toEqual({ upper: [19_500], lower: [0], poll: [19_500], missed: 1 });
  });

  test("a failed read in between is not a read: the lower bound is the last successful read before", () => {
    const t = new TargetReads();
    t.add({ n: 2, start: 10_000, end: 10_200 });
    // (the read at 15_000 failed and was not added)
    t.add({ n: 1000, start: 20_000, end: 20_300 });
    expect(pairLatencies([{ n: 1000, at: 9_000 }], [t])).toEqual({ upper: [11_300], lower: [1_000], poll: [10_300], missed: 0 });
  });

  test("subscribers: the first arrival at or after the write's value", () => {
    const m = new Map([[2, 0], [1000, 7_000], [1002, 30_000]]);
    expect(subscriberLatencies([{ n: 1000, at: 5_000 }, { n: 1001, at: 6_000 }, { n: 1003, at: 7_000 }], [m])).toEqual({ lat: [2_000, 24_000], missed: 1 });
  });
});

describe("account listings", () => {
  const pages = (all: string[], size: number): CfRequest =>
    (async (_m: string, path: string) => {
      const cursor = new URL(`https://x${path}`).searchParams.get("cursor");
      const from = cursor ? Number(cursor) : 0;
      const next = from + size < all.length ? String(from + size) : undefined;
      return { success: true, result: { buckets: all.slice(from, from + size).map((name) => ({ name })) }, resultInfo: next ? { cursor: next } : {} };
    }) as CfRequest;

  test("buckets: every page is followed (a bench bucket on page 2 is seen)", async () => {
    const all = Array.from({ length: 25 }, (_, i) => `b${i}`);
    all.push("ember-bench-rr2-rabcd-replicas");
    expect(await listBuckets(pages(all, 10))).toEqual(all);
  });

  test("buckets: a failed page throws instead of under-counting", async () => {
    let calls = 0;
    const flaky = (async () => (++calls === 2 ? { success: false } : { success: true, result: { buckets: [{ name: "a" }] }, resultInfo: { cursor: "c" } })) as unknown as CfRequest;
    await expect(listBuckets(flaky)).rejects.toThrow(/failed/);
  });

  test("workers and namespaces: a failure throws; namespaces follow total_pages", async () => {
    await expect(listWorkers((async () => ({ success: false })) as unknown as CfRequest)).rejects.toThrow(/failed/);
    const ns = (async (_m: string, path: string) => {
      const page = Number(new URL(`https://x${path}`).searchParams.get("page"));
      return { success: true, result: [{ id: `n${page}` }], resultInfo: { page, total_pages: 3 } };
    }) as CfRequest;
    expect((await listNamespaces(ns)).map((n) => n.id)).toEqual(["n1", "n2", "n3"]);
  });
});

describe("the rows envelope", () => {
  test("projection: sampled mean × targets + the source, extrapolated at the drive's rate", () => {
    // 10 rows per target now (40 at drive start → 4 per target then), 1,000 targets, 500 source rows.
    const p = projectRows({ sample: [10, 10, 10, 10], targets: 1_000, source: 500, atDriveStart: 4_500, elapsedMs: 60_000, plannedMs: 600_000 });
    expect(p.now).toBe(10_500);
    expect(p.projected).toBe(10_500 + Math.round(((10_500 - 4_500) / 60_000) * 540_000));
  });

  test("an empty sample projects only the source; no elapsed time projects no growth", () => {
    expect(projectRows({ sample: [], targets: 10_000, source: 9, atDriveStart: 0, elapsedMs: 0, plannedMs: 900_000 })).toEqual({ now: 9, projected: 9 });
  });

  test("evenly spaced samples", () => {
    expect(sampleIndices(10_000, 4)).toEqual([0, 2_500, 5_000, 7_500]);
    expect(sampleIndices(3, 5)).toEqual([0, 1, 2]);
  });
});

describe("C1: rows written per write", () => {
  const s = (rows: number, deltasBefore: number, deltasAfter: number) => ({ rows, deltasBefore, deltasAfter });

  test("plain turns equal at both counts: equal, whatever a merge turn wrote (the dry run's 9 then 13)", () => {
    const r = c1Rows([s(9, 1, 2), s(9, 2, 3)], [s(13, 64, 33), s(9, 33, 34), s(9, 34, 35)]);
    expect(r).toEqual({ plainBefore: [9, 9], plainAfter: [9, 9], mergeBefore: [], mergeAfter: [13], equal: true });
  });

  test("a plain turn writing more at the full count is not equal", () => {
    expect(c1Rows([s(9, 1, 2)], [s(9, 5, 6), s(10, 6, 7)]).equal).toBe(false);
  });

  test("no plain turn on a side is undecided, never a pass", () => {
    expect(c1Rows([s(9, 1, 2)], [s(13, 64, 33)]).equal).toBeNull();
    expect(c1Rows([], [s(9, 1, 2)]).equal).toBeNull();
  });
});

describe("emptying the replicas bucket", () => {
  const fakeBucket = (n: number, failEvery = 0) => {
    const objects = new Set(Array.from({ length: n }, (_, i) => `o/${i}`));
    let calls = 0;
    const listings: number[] = [];
    // Each listing is the bucket's first page as it stands (no cursor: deleted objects are gone from it).
    const list = (async () => {
      const page = [...objects].slice(0, 1000).map((key) => ({ key }));
      listings.push(page.length);
      return { success: true, result: page };
    }) as unknown as CfRequest;
    const del = async (_m: string, path: string) => {
      calls++;
      if (failEvery && calls % failEvery === 0) return { success: false, status: 429 };
      objects.delete(decodeURIComponent(path.split("/objects/")[1]!));
      return { success: true, status: 200 };
    };
    return { objects, list, del, listings };
  };
  const clock = () => {
    let t = 0;
    return { sleep: async (ms: number) => void (t += ms), now: () => t };
  };

  test("2,500 objects (three 1,000-object pages), every 7th delete refused: the first page is listed again until empty", async () => {
    const b = fakeBucket(2_500, 7);
    const c = clock();
    const r = await emptyBucket(b.list, b.del, "ember-bench-rr2-x-replicas", { perSecond: 4, deadlineMs: 3_600_000, ...c });
    expect(r).toEqual({ deleted: 2_500, left: 0 });
    expect(b.objects.size).toBe(0);
    // full pages while more than 1,000 remain, the refused deletes' leftovers after, then the empty listing
    expect(b.listings.slice(0, 2)).toEqual([1_000, 1_000]);
    expect(b.listings.at(-1)).toBe(0);
    expect(b.listings.length).toBeGreaterThan(4);
  });

  test("Gitar: a bucket that is not an R-r2 run's replicas bucket is refused before any request", async () => {
    let requests = 0;
    const list = (async () => (requests++, { success: true, result: [] })) as unknown as CfRequest;
    const del = async () => (requests++, { success: true, status: 200 });
    for (const name of ["ember-myapp-prod-replicas", "ember-bench-rr2-x-replicas-old", "ember-bench-rr2--replicas", "Ember-bench-rr2-x-replicas", "ember-bench-rr2-x/y-replicas"]) {
      await expect(emptyBucket(list, del, name, { perSecond: 4, deadlineMs: 1_000 })).rejects.toThrow(/refusing/);
    }
    expect(requests).toBe(0);
  });

  test("the deadline is checked before the first listing: a spent deadline sends nothing", async () => {
    const b = fakeBucket(10);
    let t = 0;
    const r = await emptyBucket(b.list, b.del, "ember-bench-rr2-x-replicas", { perSecond: 4, deadlineMs: -1, sleep: async () => {}, now: () => t++ });
    expect(r).toEqual({ deleted: 0, left: null });
    expect(b.listings).toEqual([]);
  });

  test("the deadline stops it and says what is left", async () => {
    const b = fakeBucket(100);
    const c = clock();
    const r = await emptyBucket(b.list, b.del, "ember-bench-rr2-x-replicas", { perSecond: 4, deadlineMs: 10_000, ...c });
    expect(r.left).toBe(100 - r.deleted);
    expect(r.deleted).toBeGreaterThan(0);
    expect(r.left).toBeGreaterThan(0);
  });

  test("a failed listing throws", async () => {
    await expect(emptyBucket((async () => ({ success: false })) as unknown as CfRequest, async () => ({ success: true, status: 200 }), "ember-bench-rr2-x-replicas", { perSecond: 4, deadlineMs: 1_000 })).rejects.toThrow(/failed/);
  });
});

describe("rows growth across evictions", () => {
  test("before start: 0; then increments; a restart (counter below its last reading) counts its new rows", () => {
    const g = new RowsGrowth();
    expect(g.read([59, 59])).toEqual([0, 0]);
    g.start([59, 59]);
    expect(g.read([63, 59])).toEqual([4, 0]);
    expect(g.read([63, 59])).toEqual([4, 0]); // the same reading again adds nothing
    expect(g.read([2, 63])).toEqual([6, 4]); // object 0 restarted and wrote 2 rows since
    expect(g.read([6, 67])).toEqual([10, 8]);
  });
});

describe("the first run's harness findings", () => {
  test("a read's window: inside the action, on the client's clock, whatever the skew", () => {
    // sent at 1,000, answered at 31,000; the action ran 29,000 ms; the read ran 2,000–2,300 ms into it.
    expect(readWindow(1_000, 31_000, 29_000, 2_000, 2_300)).toEqual({ start: 3_000, end: 4_300 });
    // a read at the very end of the action ends at the answer
    expect(readWindow(1_000, 31_000, 29_000, 28_700, 29_000)).toEqual({ start: 29_700, end: 31_000 });
    // offsets past the duration (a skewed report) never place the end before the start
    expect(readWindow(0, 100, 50, 80, 90)).toEqual({ start: 80, end: 100 });
  });

  test("scrub: secrets, paths, 32-hex ids; 64-hex digests kept", () => {
    const id = "ceccd0000000000000000000000000ff";
    const digest = "a".repeat(64);
    expect(scrub(`account ${id} tok sekret at /Users/x/y digest ${digest}`, ["sekret"])).toBe(`account <id> tok <redacted> at <path> digest ${digest}`);
  });
});

describe("the rows watch (D-81: the drive's own minutes, the lag measured)", () => {
  const cap = 1_000_000;
  const at = (hhmmss: string) => Date.parse(`2026-12-09T${hhmmss}Z`);
  // Run 2's warm-up, as the per-minute read after the run shows it: 15:35-15:48, ≈ 747k rows.
  const warm: MinuteRows = [141, 11_621, 65_754, 66_883, 66_813, 63_017, 67_064, 66_806, 65_060, 65_155, 65_769, 66_238, 66_048, 10_420].map((rows, i) => ({ minute: `2026-12-09T15:${String(35 + i).padStart(2, "0")}:00Z`, rows }));

  test("run 2's backlog: the warm-up's minutes landing late never read as the drive's rate, so no stop", () => {
    const driveStart = at("15:54:19");
    const w = new RowsWatch({ cap, initial: 925_000, driveStart, maxMisses: 2 });
    // check 1 (+62 s): only 15:35-15:40 visible (336,503 rows in run 2's read: here what those minutes hold)
    const c1 = w.check({ minutes: warm.slice(0, 6), now: at("15:55:21"), remainingMs: 83_000 });
    expect(c1.stop).toBeNull();
    expect(c1.driveMinutes).toBe(0);
    expect(c1.projected).toBe(925_000); // held: no drive minute yet
    expect(c1.lagMs).toBe(at("15:55:21") - at("15:41:00"));
    // check 2 (+126 s): the backlog lands (+ ≈ 340k), plus a partial drive minute 15:55 as the latest present
    const c2 = w.check({ minutes: [...warm.slice(0, 13), { minute: "2026-12-09T15:55:00Z", rows: 40_000 }], now: at("15:56:24"), remainingMs: 19_000 });
    expect(c2.stop).toBeNull();
    expect(c2.driveMinutes).toBe(0); // 15:54 starts before the drive; 15:55 is the latest present: both left out
    expect(c2.projected).toBe(925_000);
    // run 2's own watch projected 2,234,127 here
  });

  test("a real over-rate in the drive's own minutes stops it", () => {
    const driveStart = at("16:00:00");
    const w = new RowsWatch({ cap, initial: 925_000, driveStart, maxMisses: 2 });
    const r = w.check({
      minutes: [...warm, { minute: "2026-12-09T16:00:00Z", rows: 300_000 }, { minute: "2026-12-09T16:01:00Z", rows: 120_000 }],
      now: at("16:02:30"),
      remainingMs: 30_000,
    });
    // 747k + 300k + 120k shown, then 300k a minute over 30 s left + 30 s of lag (16:02:30 less the end of 16:01)
    expect(r.driveMinutes).toBe(1);
    expect(r.lagMs).toBe(30_000);
    expect(r.projected).toBe(746_789 + 420_000 + 300_000);
    expect(r.stop).toMatch(/pass 1000000/);
  });

  test("a drive minute at a normal rate keeps it under the cap; the estimate follows the data once there is some", () => {
    const driveStart = at("16:00:00");
    const w = new RowsWatch({ cap, initial: 925_000, driveStart, maxMisses: 2 });
    const r = w.check({ minutes: [...warm, { minute: "2026-12-09T16:00:00Z", rows: 41_000 }, { minute: "2026-12-09T16:01:00Z", rows: 500 }], now: at("16:02:00"), remainingMs: 25_000 });
    expect(r.projected).toBe(746_789 + 41_500 + Math.round((41_000 / 60_000) * (25_000 + 0)));
    expect(r.stop).toBeNull();
  });

  test("fails closed: two checks in a row without analytics stop it; one does not", () => {
    const w = new RowsWatch({ cap, initial: 900_000, driveStart: 0, maxMisses: 2 });
    expect(w.check({ minutes: null, now: 0, remainingMs: 1 }).stop).toBeNull();
    expect(w.check({ minutes: warm, now: 1, remainingMs: 1 }).stop).toBeNull();
    expect(w.check({ minutes: null, now: 2, remainingMs: 1 }).stop).toBeNull();
    expect(w.check({ minutes: null, now: 3, remainingMs: 1 }).stop).toMatch(/no analytics for 2 checks/);
  });

  test("caught up: a minute after the warm-up's last one is present", () => {
    const end = at("15:48:02");
    expect(caughtUp(null, end)).toBe(false);
    expect(caughtUp(warm.slice(0, 6), end)).toBe(false); // run 2's gate: 256,809 of ≈ 747k shown
    expect(caughtUp(warm, end)).toBe(false); // 15:48 itself may still be filling
    expect(caughtUp([...warm, { minute: "2026-12-09T15:49:00Z", rows: 0 }], end)).toBe(true);
  });

  test("the fit before the drive: run 2's warm-up and 2 writes fit; a warm-up 30k higher is refused", () => {
    // run 2: 746,789 measured after the lag settled; the floor 73 × 10,100 = 737,300; writes 2 × 80,885 × 1.1
    expect(driveFits({ measuredWarm: 746_789, bootFloor: 73, targets: 10_100, writes: 2, margin: 0.1, limit: 950_000 })).toEqual({ warmRows: 746_789, perWrite: 80_885, planned: 924_736, fits: true });
    expect(driveFits({ measuredWarm: 776_789, bootFloor: 73, targets: 10_100, writes: 2, margin: 0.1, limit: 950_000 })).toEqual({ warmRows: 776_789, perWrite: 80_885, planned: 954_736, fits: false });
    // a measured warm-up below the floor (the analytics still short) counts as the floor
    expect(driveFits({ measuredWarm: 500_000, bootFloor: 73, targets: 10_100, writes: 2, margin: 0.1, limit: 950_000 })).toEqual({ warmRows: 737_300, perWrite: 80_885, planned: 915_247, fits: true });
    // more targets: 8 per target passes run 2's write
    expect(driveFits({ measuredWarm: 0, bootFloor: 73, targets: 12_000, writes: 2, margin: 0.1, limit: 950_000 }).perWrite).toBe(96_000);
  });

  test("a stop still records the latencies of the writes already made, then throws", () => {
    const saved: Array<{ c2: { upper: number[] }; partial: boolean }> = [];
    const latencies = () => ({ upper: [15_700, 21_000] });
    expect(() => endDrive({ stopped: "projected rows written 1200000 pass 1000000", latencies, record: (c2, partial) => saved.push({ c2, partial }) })).toThrow(/^budget stop: projected/);
    expect(saved).toEqual([{ c2: { upper: [15_700, 21_000] }, partial: true }]);
    expect(endDrive({ stopped: null, latencies, record: (c2, partial) => saved.push({ c2, partial }) })).toEqual({ upper: [15_700, 21_000] });
    expect(saved[1]!.partial).toBe(false);
  });

  test("the gate's floor (D-79), still a necessary condition next to `caughtUp`: a quarter of the warm-up's known rows", () => {
    expect(analyticsSeesWarm(null, 10_000, 73)).toBe(false);
    expect(analyticsSeesWarm(0, 10_000, 73)).toBe(false); // the first run's sampled counters: blind
    expect(analyticsSeesWarm(182_499, 10_000, 73)).toBe(false);
    expect(analyticsSeesWarm(182_500, 10_000, 73)).toBe(true);
  });
});

describe("the analytics read", () => {
  test("sums the namespaces' rows over whole minutes around the window; no dataset throws", async () => {
    let body: { variables: Record<string, unknown> } | null = null;
    const ok = (async (_u: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init!.body));
      return new Response(JSON.stringify({ data: { viewer: { accounts: [{ durableObjectsPeriodicGroups: [{ sum: { rowsWritten: 700_000 }, dimensions: { datetimeMinute: "2026-12-09T13:42:00Z" } }, { sum: { rowsWritten: 37_000 }, dimensions: { datetimeMinute: "2026-12-09T13:43:00Z" } }] }] } } }));
    }) as typeof fetch;
    const from = Date.parse("2026-12-09T13:41:55Z");
    const now = Date.parse("2026-12-09T13:55:10Z");
    expect(await analyticsRowsWritten({ fetch: ok, token: "t", account: "a", namespaceIds: ["n1", "n2"], from, now })).toBe(737_000);
    expect(body!.variables).toEqual({ a: "a", s: "2026-12-09T13:40:00Z", e: "2026-12-09T13:56:00Z", n: ["n1", "n2"] });
    const none = (async () => new Response(JSON.stringify({ data: { viewer: { accounts: [{}] } } }))) as unknown as typeof fetch;
    await expect(analyticsRowsWritten({ fetch: none, token: "t", account: "a", namespaceIds: ["n1"], from, now })).rejects.toThrow(/no dataset/);
    const partial = (async () => new Response(JSON.stringify({ data: { viewer: { accounts: [{ durableObjectsPeriodicGroups: [] }] } }, errors: [{ message: "not authorized" }] }))) as unknown as typeof fetch;
    await expect(analyticsRowsWritten({ fetch: partial, token: "t", account: "a", namespaceIds: ["n1"], from, now })).rejects.toThrow(/errors/);
  });
});

describe("Mira's review: tokens, R2 classes, minutes, GraphQL errors", () => {
  test("a token that expires mid-teardown: every request after the expiry succeeds with the fresh one", async () => {
    // wrangler's behaviour: `auth token` hands out t1 until it expires at 30 min, then refreshes to t2.
    let now = 0;
    const EXPIRY = 30 * 60_000;
    let resolves = 0;
    const tokens = new TokenSource({ resolve: () => (resolves++, now < EXPIRY ? "t1" : "t2"), maxAgeMs: 60 * 60_000, now: () => now });
    const log: Array<{ at: number; token: string; status: number }> = [];
    const api = (async (_u: unknown, init?: RequestInit) => {
      const token = new Headers(init?.headers).get("authorization")!.slice(7);
      const status = token === "t2" || (token === "t1" && now < EXPIRY) ? 200 : 401;
      log.push({ at: now, token, status });
      return new Response(JSON.stringify({ success: status === 200 }), { status });
    }) as typeof fetch;
    const f = tokenFetch(tokens, api);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await f("https://api.cloudflare.com/client/v4/x", { headers: { authorization: "Bearer stale" } })).status);
      now += 5 * 60_000; // the requests span the expiry
    }
    expect(statuses.every((s) => s === 200)).toBe(true);
    // one refused request at the expiry, every later one with t2; the caller's own header never reaches the API
    expect(log.filter((l) => l.status === 401)).toHaveLength(1);
    expect(log.filter((l) => l.at >= EXPIRY && l.status === 200).every((l) => l.token === "t2")).toBe(true);
    expect(log.some((l) => l.token === "stale")).toBe(false);
    expect(resolves).toBe(2);
    // a request elsewhere (the Worker's own URL, with its admin token) is sent untouched
    await f("https://w.example.workers.dev/api/_ember/status", { headers: { authorization: "Bearer admin" } });
    expect(log.at(-1)!.token).toBe("admin");
  });

  test("the token is resolved again once it is maxAgeMs old, without waiting for a refusal", () => {
    let now = 0;
    let n = 0;
    const tokens = new TokenSource({ resolve: () => `t${++n}`, maxAgeMs: 60_000, now: () => now });
    expect(tokens.get()).toBe("t1");
    now = 59_999;
    expect(tokens.get()).toBe("t1");
    now = 60_000;
    expect(tokens.get()).toBe("t2");
    tokens.invalidate("t1"); // an older token's refusal does not drop the current one
    expect(tokens.get()).toBe("t2");
  });

  test("R2 classes per the pricing page: deletes are free, reads B, writes and listings A, anything else unknown", () => {
    expect(r2Classes({ PutObject: 525, ListObjects: 3, GetObject: 10_000, HeadObject: 370, DeleteObject: 253, DeleteBucket: 1, AbortMultipartUpload: 2, ListBuckets: 4, SomethingNew: 9 })).toEqual({ A: 532, B: 10_370, free: 256, unknown: 9 });
  });

  test("one minute window: floored minutes, one before the start, two after the end; the start's own minute", () => {
    const w = minuteWindow("2026-12-09T13:41:55.300Z", Date.parse("2026-12-09T14:02:10Z"));
    expect(w).toEqual({ s: "2026-12-09T13:40:00Z", e: "2026-12-09T14:04:00Z", fromMinute: "2026-12-09T13:41:00Z" });
    // a dataset minute compares through toMinute, whatever its format
    expect(toMinute("2026-12-09T13:41:00Z") >= w.fromMinute).toBe(true);
    expect(toMinute("2026-12-09T13:40:59.999Z") >= w.fromMinute).toBe(false);
  });

  test("GraphQL: errors fail the read even next to data; an answer without the account fails", () => {
    expect(gqlAccount({ data: { viewer: { accounts: [{ x: 1 }] } } })).toEqual({ x: 1 });
    expect(() => gqlAccount({ data: { viewer: { accounts: [{ x: 1 }] } }, errors: [{ message: "limit exceeded" }] })).toThrow(/errors/);
    expect(() => gqlAccount({ data: { viewer: { accounts: [] } } })).toThrow(/no account/);
  });
});

describe("the run's lifecycle: teardown and usage on every way out (Mira on #377)", () => {
  const harness = (o: { run: () => Promise<void>; clean?: boolean[]; usage?: () => Promise<unknown> }) => {
    const steps: string[] = [];
    const clean = [...(o.clean ?? [true])];
    return {
      steps,
      go: () =>
        runLifecycle({
          run: async () => {
            steps.push("run");
            await o.run();
          },
          teardown: async () => (steps.push("teardown"), clean.shift() ?? false),
          retryDelay: async () => void steps.push("wait"),
          usage: async () => (steps.push("usage"), o.usage ? o.usage() : { rowsWritten: 812_000 }),
          log: () => undefined,
        }),
    };
  };

  test("measure throws: the teardown runs, then the usage read, and the exit stays non-zero", async () => {
    const h = harness({ run: async () => Promise.reject(new Error("rr2:poll: 500")) });
    const r = await h.go();
    expect(h.steps).toEqual(["run", "teardown", "usage"]);
    expect(r).toEqual({ outcome: "failed", error: "rr2:poll: 500", teardownClean: true, usage: { rowsWritten: 812_000 }, exitCode: 1 });
  });

  test("a budget or rows stop is `stopped`, still torn down and read, still non-zero", async () => {
    const h = harness({ run: async () => Promise.reject(new Error("budget stop: rows projected 1,040,000 > 1,000,000")) });
    const r = await h.go();
    expect(h.steps).toEqual(["run", "teardown", "usage"]);
    expect(r.outcome).toBe("stopped");
    expect(r.exitCode).toBe(1);
    expect(outcomeOf(new Error("refusing to empty a bucket that is not an R-r2 run's replicas bucket: x"))).toBe("failed");
  });

  test("a failed usage read never masks the run's error nor its exit code; a failed run's usage read failing is recorded", async () => {
    const h = harness({ run: async () => Promise.reject(new Error("deploy failed")), usage: async () => Promise.reject(new Error("analytics: the answer carried errors")) });
    const r = await h.go();
    expect(r.error).toBe("deploy failed");
    expect(r.usage).toEqual({ error: "analytics: the answer carried errors" });
    expect(r.exitCode).toBe(1);
  });

  test("success, with a teardown clean only on its retry: ok and 0; never clean: 1", async () => {
    const a = harness({ run: async () => undefined, clean: [false, true] });
    const ra = await a.go();
    expect(a.steps).toEqual(["run", "teardown", "wait", "teardown", "usage"]);
    expect([ra.outcome, ra.teardownClean, ra.exitCode]).toEqual(["ok", true, 0]);
    const b = harness({ run: async () => undefined, clean: [false, false] });
    const rb = await b.go();
    expect([rb.outcome, rb.teardownClean, rb.exitCode]).toEqual(["ok", false, 1]);
  });
});

describe("SIGINT on the evidence (Mira on #377)", () => {
  test("an outcome already recorded stands; the interrupt is recorded apart", () => {
    const stopped: { outcome?: unknown; error?: unknown; interrupted?: boolean } = { outcome: "stopped", error: "budget stop: projected rows written 1200000 pass 1000000" };
    markInterrupted(stopped);
    expect(stopped).toEqual({ outcome: "stopped", error: "budget stop: projected rows written 1200000 pass 1000000", interrupted: true });
    const failed: { outcome?: unknown; error?: unknown; interrupted?: boolean } = { outcome: "failed", error: "rr2:poll: 500" };
    markInterrupted(failed);
    expect(failed).toEqual({ outcome: "failed", error: "rr2:poll: 500", interrupted: true });
  });

  test("no outcome yet: the interrupt is the outcome", () => {
    const ev: { outcome?: unknown; error?: unknown; interrupted?: boolean } = {};
    markInterrupted(ev);
    expect(ev).toEqual({ outcome: "stopped", error: "SIGINT", interrupted: true });
  });
});
