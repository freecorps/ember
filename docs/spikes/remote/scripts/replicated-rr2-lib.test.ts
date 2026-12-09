// `bun test docs/spikes/remote/scripts/replicated-rr2-lib.test.ts`: R-r2's pure helpers (replicated-rr2-lib.ts).
import { describe, expect, test } from "bun:test";
import { c1Rows, emptyBucket, readWindow, RowsGrowth, scrub, withFreshToken, listBuckets, listNamespaces, listWorkers, pairLatencies, pct, projectRows, sampleIndices, subscriberLatencies, TargetReads, type CfRequest } from "./replicated-rr2-lib.ts";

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
    const list = (async () => ({ success: true, result: [...objects].slice(0, 1000).map((key) => ({ key })) })) as unknown as CfRequest;
    const del = async (_m: string, path: string) => {
      calls++;
      if (failEvery && calls % failEvery === 0) return { success: false, status: 429 };
      objects.delete(decodeURIComponent(path.split("/objects/")[1]!));
      return { success: true, status: 200 };
    };
    return { objects, list, del };
  };
  const clock = () => {
    let t = 0;
    return { sleep: async (ms: number) => void (t += ms), now: () => t };
  };

  test("more than one page, with failed deletes re-listed: empty at the end", async () => {
    const b = fakeBucket(2_500, 7);
    const c = clock();
    const r = await emptyBucket(b.list, b.del, "ember-bench-rr2-x-replicas", { perSecond: 4, deadlineMs: 3_600_000, ...c });
    expect(r).toEqual({ deleted: 2_500, left: 0 });
    expect(b.objects.size).toBe(0);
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
    await expect(emptyBucket((async () => ({ success: false })) as unknown as CfRequest, async () => ({ success: true, status: 200 }), "b", { perSecond: 4, deadlineMs: 1_000 })).rejects.toThrow(/failed/);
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

  test("a failing call is retried once with a fresh token", async () => {
    const seen: string[] = [];
    const r = await withFreshToken("old", () => "new", async (t) => {
      seen.push(t);
      if (t === "old") throw new Error("401");
      return 7;
    });
    expect(r).toBe(7);
    expect(seen).toEqual(["old", "new"]);
    await expect(withFreshToken("a", () => "b", async () => Promise.reject(new Error("down")))).rejects.toThrow("down");
  });

  test("scrub: secrets, paths, 32-hex ids; 64-hex digests kept", () => {
    const id = "ceccd0000000000000000000000000ff";
    const digest = "a".repeat(64);
    expect(scrub(`account ${id} tok sekret at /Users/x/y digest ${digest}`, ["sekret"])).toBe(`account <id> tok <redacted> at <path> digest ${digest}`);
  });
});
