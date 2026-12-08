// The bucketed shard catalog's readers, slice 3 (#218, docs/design/catalog.md §6.1, §6.2, §13 rows 3a/3b), under the
// test flag (the `catalog` project): the merge of the root's occupied buckets with global:main's legacy table, refills,
// full-identity dedup keeping the earliest `registeredAt`, the full-name order of `kinds=all` (CR4), the legacy
// source's 30 s attempt timeout and the 5-minute page deadline (CR5, DD11), retries inside the subrequest budget with
// 2 in reserve and `Unavailable` (`directory`, `subrequests`), `GET /api/_ember/shards?kinds=all`,
// `capabilities.directory`, and `ctx.shards` over the merge. The flag-off build is test/directory-inert.test.ts.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { action, bucketOf, compareCodePoints, DIR_PROTOCOL, parseDirLayout, query, unsafeRef, v, type ActionCtx, type DirLayout, type DirLayoutRecord } from "@freecorps/ember-server";
import { dirTest } from "../src/directory.ts";
import { LEGACY_ATTEMPT_MS, LEGACY_PAGE_MS, MERGE_BACKOFF_MS, SubrequestBudget, type CatalogRow } from "../src/directory-merge.ts";
import { readCatalogPage, readerLimits, subrequestCap, type CatalogRange, type LegacyReader } from "../src/directory-reader.ts";
import { ActionRunner, type EmberConfig, type Shard, type ShardApi } from "../src/index.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import { shardStub as runtimeShardStub } from "../src/stubs.ts";
import { config } from "./worker.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-reader" };
const SECRET = `buckets:${N}:${REC.incarnation}:60`;
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation };
const LAYOUT = (parseDirLayout(SECRET) as { layout: DirLayout }).layout;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const bucket = (b: number) => byName(`_dir:${b}`);
const root = () => byName("_dir:root");
const gm = () => byName("global:main");
const call = (path: string) => SELF.fetch(`http://ember${path}`, { headers: { authorization: "Bearer admin-secret" } });

type Row = { shard: string; registeredAt: number };
const kindOf = (s: string) => s.slice(0, s.indexOf(":"));
const keyOf = (s: string) => s.slice(s.indexOf(":") + 1);
/** A fresh kind per test (storage is shared across the file's tests). */
const freshKind = (p: string) => `${p}${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;

/** Rows into their buckets (`dirImport`: the bucket asserts its pairs with the root). */
async function inBuckets(rows: Row[]): Promise<void> {
  const by = new Map<number, Row[]>();
  for (const r of rows) by.set(bucketOf(r.shard, N), [...(by.get(bucketOf(r.shard, N)) ?? []), r]);
  for (const [b, rs] of by) expect(await bucket(b).dirImport({ ...L, b, rows: rs })).toMatchObject({ ok: true });
}
/** Rows into global:main's legacy table, as old code (or the dual write's second half) wrote them. */
async function inLegacy(rows: Row[]): Promise<void> {
  await runInDurableObject(gm(), (_i: Shard, state) => {
    for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
    for (const r of rows) state.storage.sql.exec("INSERT OR REPLACE INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, ?, ?, ?)", r.shard, kindOf(r.shard), keyOf(r.shard), r.registeredAt);
  });
}
/** What the merge must return: the union by full name, the earliest time, in the order of `range`. */
function expected(rows: Row[], all: boolean): CatalogRow[] {
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.shard, Math.min(by.get(r.shard) ?? Infinity, r.registeredAt));
  const out = [...by].map(([shard, registeredAt]) => ({ shard, kind: kindOf(shard), key: keyOf(shard), registeredAt }));
  return out.sort(all ? (a, b) => compareCodePoints(a.shard, b.shard) : (a, b) => compareCodePoints(a.key, b.key));
}

const read = (range: CatalogRange, after: string | null, limit: number, budget = new SubrequestBudget(10_000), layout: DirLayout | null = LAYOUT) =>
  readCatalogPage(env as never, layout, gm() as unknown as LegacyReader, range, { after, limit, budget });

/** Every page of `range` at `limit`, checking the page rule (≤ limit rows, `next` = the last row's cursor iff more). */
async function readAll(range: CatalogRange, limit: number): Promise<{ rows: CatalogRow[]; pages: number }> {
  const rows: CatalogRow[] = [];
  let pages = 0;
  for (let after: string | null = null; ; ) {
    const p = await read(range, after, limit);
    pages++;
    expect(p.shards.length).toBeLessThanOrEqual(limit);
    rows.push(...p.shards);
    if (p.next === null) return { rows, pages };
    expect(p.shards.length).toBe(limit);
    expect(p.next).toBe("all" in range ? p.shards.at(-1)!.shard : p.shards.at(-1)!.key);
    after = p.next;
  }
}

/** `count` names of `kind` in bucket `b` (any bucket for b < 0). */
function names(kind: string, count: number, b = -1, prefix = ""): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < count; i++) {
    const name = `${kind}:${prefix}${crypto.randomUUID().slice(0, 6)}${i}`;
    if (b < 0 || bucketOf(name, N) === b) out.push(name);
  }
  return out;
}

const limits = { ...readerLimits };
beforeAll(async () => {
  expect(await root().adopt({ record: REC, fence: 1 })).toMatchObject({ ok: true, record: REC });
});
afterEach(() => {
  Object.assign(readerLimits, limits);
  delete dirTest.layout;
  delete dirTest.legacyDelayMs;
  delete dirTest.failLegacy;
});

describe("the merge with the root (catalog §6.1)", () => {
  it("one kind: the occupied buckets and the legacy table, every row once with its earliest time, in key order, with refills", async () => {
    const kind = freshKind("rd");
    // 12 rows in bucket 5 (more than any page's `m`: refills), 20 elsewhere, 2 keys past the BMP's private use area.
    const dual = [...names(kind, 12, 5), ...names(kind, 20), `${kind}:\u{1F600}x`, `${kind}:～y`].map((shard, i) => ({ shard, registeredAt: 1000 + i }));
    const bucketOnly = names(kind, 3).map((shard) => ({ shard, registeredAt: 5000 }));
    const legacyOnly = names(kind, 5).map((shard) => ({ shard, registeredAt: 7 }));
    // Three dual rows carry an earlier time in the legacy table: the merge keeps it.
    const earlier = dual.slice(10, 13).map((r) => ({ ...r, registeredAt: 3 }));
    await inBuckets([...dual, ...bucketOnly]);
    await inLegacy([...dual.filter((r) => !earlier.some((e) => e.shard === r.shard)), ...earlier, ...legacyOnly]);
    const occ = await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards", grp: kind });
    expect(occ.ok && occ.buckets.map((x) => x[2])).toContain(5);
    const want = expected([...dual, ...bucketOnly, ...legacyOnly, ...earlier], false);
    expect(want).toHaveLength(dual.length + bucketOnly.length + legacyOnly.length);
    for (const limit of [1, 7, 1000]) {
      const { rows, pages } = await readAll({ kind }, limit);
      expect(rows).toEqual(want);
      expect(pages).toBe(Math.ceil(want.length / limit));
    }
    // Code-point order: U+FF5E sorts before U+1F600 (UTF-16 code units would put it after).
    const keys = want.map((r) => r.key);
    expect(keys.indexOf("～y")).toBeLessThan(keys.indexOf("\u{1F600}x"));
  });

  it("a page after a cursor between rows, and a kind with no rows anywhere", async () => {
    const kind = freshKind("rc");
    const rows = names(kind, 9).map((shard, i) => ({ shard, registeredAt: i }));
    await inBuckets(rows);
    await inLegacy(rows);
    const want = expected(rows, false);
    const mid = want[3]!.key;
    const p = await read({ kind }, `${mid}\u0000`, 100);
    expect(p).toEqual({ shards: want.slice(4), next: null });
    expect(await read({ kind: freshKind("none") }, null, 100)).toEqual({ shards: [], next: null });
  });

  it("kinds=all: by full shard name across buckets (CR4), the same key in two kinds kept apart, dedup on (kind, key)", async () => {
    const base = freshKind("kp");
    const k2 = `${base}2`;
    // By full name `kp…2:z` < `kp…:a` ('2' < ':'), the reverse of the (kind, key) tuple order.
    const rows: Row[] = [`${base}:a`, `${base}:m`, `${k2}:z`, `${k2}:b`, `${k2}:a`].map((shard, i) => ({ shard, registeredAt: 100 + i }));
    await inBuckets(rows);
    const legacy = [...rows.filter((r) => r.shard !== `${k2}:z`), { shard: `${k2}:z`, registeredAt: 1 }, { shard: `${base}:c`, registeredAt: 9 }];
    await inLegacy(legacy);
    expect(new Set(rows.map((r) => bucketOf(r.shard, N))).size).toBeGreaterThan(1);
    const mine = (rs: CatalogRow[]) => rs.filter((r) => r.kind === base || r.kind === k2);
    const want = expected([...rows, ...legacy], true);
    expect(want.map((r) => r.shard)).toEqual([`${k2}:a`, `${k2}:b`, `${k2}:z`, `${base}:a`, `${base}:c`, `${base}:m`]);
    expect(want.find((r) => r.shard === `${k2}:z`)!.registeredAt).toBe(1);
    for (const limit of [1, 2, 1000]) {
      const { rows: got } = await readAll({ all: true }, limit);
      // The whole stream (other tests' kinds too) is in full-name order without duplicates.
      for (let i = 1; i < got.length; i++) expect(compareCodePoints(got[i - 1]!.shard, got[i]!.shard)).toBeLessThan(0);
      expect(mine(got)).toEqual(want);
    }
    // The admin listing streams the same, page by page.
    const admin: CatalogRow[] = [];
    for (let cursor: string | null = null; ; ) {
      const body = (await (await call(`/api/_ember/shards?kinds=all&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)).json()) as { shards: CatalogRow[]; next: string | null };
      admin.push(...body.shards);
      if (!body.next) break;
      cursor = body.next;
    }
    expect(mine(admin)).toEqual(want);
    expect((await call(`/api/_ember/shards?kinds=all&kind=${base}`)).status).toBe(400);
  });
});

describe("timeouts, retries and the subrequest budget (catalog §6.1)", () => {
  /** A kind of 3 shards in 3 buckets, in both sources: a page costs 1 (root) + 3 (buckets) + 1 (legacy) calls. */
  async function three(): Promise<string> {
    const kind = freshKind("rb");
    const rows: Row[] = [];
    for (const b of [1, 2, 3]) rows.push({ shard: names(kind, 1, b)[0]!, registeredAt: b });
    await inBuckets(rows);
    await inLegacy(rows);
    return kind;
  }
  const reason = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string; data?: { reason?: string }; message?: string }) => ({ code: e.code, reason: e.data?.reason, message: e.message }));

  it("the legacy source's attempt timeout fails the page after 3 attempts; today's path (no layout) has none", async () => {
    expect(LEGACY_ATTEMPT_MS).toBe(30_000);
    expect(LEGACY_PAGE_MS).toBe(300_000);
    expect(MERGE_BACKOFF_MS).toEqual([50, 200]);
    const kind = await three();
    readerLimits.legacyAttemptMs = 40;
    dirTest.legacyDelayMs = 150;
    const budget = new SubrequestBudget(100);
    const t0 = Date.now();
    expect(await reason(read({ kind }, null, 10, budget))).toMatchObject({ code: "Unavailable", reason: "directory", message: expect.stringMatching(/global:main could not be read after 3 attempts \(global:main did not answer within 40 ms\)/) });
    // Three attempts with the 50 and 200 ms backoff between them.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3 * 40 + 250);
    expect(budget.spent).toBe(1 + 3 + 3);
    // A reader without the layout reads today's way: the slow answer is waited for.
    expect((await read({ kind }, null, 10, new SubrequestBudget(100), null)).shards).toHaveLength(3);
  });

  it("a page that merges the legacy source fails once its deadline (from the occupancy read's send) passed; a late reply is discarded", async () => {
    const kind = await three();
    readerLimits.legacyPageMs = 100;
    dirTest.legacyDelayMs = 200;
    expect(await reason(read({ kind }, null, 10))).toMatchObject({ code: "Unavailable", reason: "directory", message: expect.stringMatching(/global:main answered after the shard catalog page's deadline/) });
    // Within the deadline the same page succeeds.
    readerLimits.legacyPageMs = 5_000;
    expect((await read({ kind }, null, 10)).shards).toHaveLength(3);
  });

  it("retries a failed call within the page (3 attempts), then fails with reason directory", async () => {
    const kind = await three();
    dirTest.failLegacy = 2;
    const budget = new SubrequestBudget(100);
    expect((await read({ kind }, null, 10, budget)).shards).toHaveLength(3);
    expect(budget.spent).toBe(1 + 3 + 3);
    dirTest.failLegacy = 3;
    expect(await reason(read({ kind }, null, 10))).toMatchObject({ code: "Unavailable", reason: "directory", message: expect.stringMatching(/after 3 attempts \(injected legacy read failure/) });
    // Today's path (no layout) retries the same way inside the budget: one call per attempt.
    dirTest.failLegacy = 2;
    const today = new SubrequestBudget(100);
    expect((await read({ kind }, null, 10, today, null)).shards).toHaveLength(3);
    expect(today.spent).toBe(3);
    dirTest.failLegacy = 3;
    expect(await reason(read({ kind }, null, 10, new SubrequestBudget(100), null))).toMatchObject({ code: "Unavailable", reason: "directory" });
  });

  it("a reader without the layout refuses a retired catalog under kinds=all instead of returning its partial legacy rows", async () => {
    // A version split: this runtime has no layout while global:main has retired its table into the buckets. Every
    // `kinds=all` page sends `p`, so the answer names its phase (rows flagged `retired`, the rest only in buckets).
    const sent: unknown[] = [];
    const retired: LegacyReader = {
      shardDirectory: async () => ({ shards: [], next: null }),
      legacyPage: async (o) => (sent.push(o), { shards: [{ shard: "org:a", kind: "org", key: "a", registeredAt: 1, retired: true }], next: null, legacy: "retired" }),
    };
    const page = readCatalogPage(env as never, null, retired, { all: true }, { after: null, limit: 10, budget: new SubrequestBudget(10_000) });
    await expect(page).rejects.toMatchObject({ code: "Unavailable", data: { reason: "directory" } });
    expect(sent).toEqual([{ after: null, limit: 10, p: DIR_PROTOCOL }]);
  });

  it("global:main answers by caller: `legacy` only with `p`; legacyPage refuses a caller without it", async () => {
    const kind = await three();
    const today = await gm().shardDirectory(kind, { limit: 10 });
    expect(today.shards).toHaveLength(3);
    expect(today).not.toHaveProperty("legacy");
    expect(await gm().shardDirectory(kind, { limit: 10, p: DIR_PROTOCOL })).toMatchObject({ legacy: "global", next: null });
    expect(await reason(gm().legacyPage({ limit: 1 }))).toMatchObject({ message: expect.stringMatching(/needs the caller's directory protocol/) });
    const page = await gm().legacyPage({ limit: 1, p: DIR_PROTOCOL });
    expect(page.shards).toHaveLength(1);
    expect(page).toMatchObject({ legacy: "global", next: page.shards[0]!.shard });
  });

  it("the cap is the EMBER_SUBREQUESTS var when it is a positive integer, else the Paid default", () => {
    expect(subrequestCap({})).toBe(10_000);
    expect(subrequestCap({ EMBER_SUBREQUESTS: "50" })).toBe(50);
    expect(subrequestCap({ EMBER_SUBREQUESTS: 100_000 })).toBe(100_000);
    for (const bad of ["0", "-5", "1e3", "12x", "", 1.5, 0]) expect(subrequestCap({ EMBER_SUBREQUESTS: bad })).toBe(10_000);
  });

  it("spends one subrequest per call and keeps 2 unspent: the call that would take them fails the page with reason subrequests", async () => {
    const kind = await three();
    // 5 calls fit a cap of 7 (2 kept).
    const fits = new SubrequestBudget(7);
    expect((await read({ kind }, null, 10, fits)).shards).toHaveLength(3);
    expect(fits.spent).toBe(5);
    // A cap of 6: the fifth call would leave 1.
    const short = new SubrequestBudget(6);
    expect(await reason(read({ kind }, null, 10, short))).toMatchObject({ code: "Unavailable", reason: "subrequests" });
    expect(short.spent).toBe(4);
    expect(short.cap - short.spent).toBe(2);
    // A retry is a call too: one failure at a cap of 7 needs a sixth call, which would leave 1.
    dirTest.failLegacy = 1;
    const retry = new SubrequestBudget(7);
    expect(await reason(read({ kind }, null, 10, retry))).toMatchObject({ code: "Unavailable", reason: "subrequests" });
    expect(retry.cap - retry.spent).toBe(2);
  });
});

describe("ctx.shards, the admin listing and capabilities over the reader", () => {
  const runnerWith = (fns: Record<string, unknown>, onCall?: (shard: string, method: string, args: unknown[]) => void) => {
    const cfg: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), rd: fns } };
    return new ActionRunner(cfg, env as never, (s) => {
      const stub = runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi;
      if (!onCall) return stub;
      return new Proxy(stub, {
        get(t, prop) {
          const v = Reflect.get(t, prop) as unknown;
          return typeof v === "function" ? (...a: unknown[]) => (onCall(s, String(prop), a), Reflect.apply(v as (...x: unknown[]) => unknown, t, a)) : v;
        },
      });
    });
  };

  it("list pages the merge; list(\"global\") answers locally; fanOut passes the remaining limit; a failed page reaches the action as Unavailable", async () => {
    dirTest.layout = SECRET;
    const kind = freshKind("ax");
    const rows = names(kind, 8).map((shard, i) => ({ shard, registeredAt: i }));
    await inBuckets(rows.slice(0, 5));
    await inLegacy(rows.slice(3));
    const calls: Array<{ shard: string; method: string; args: unknown[] }> = [];
    const page = action({ args: { kind: v.string(), cursor: v.optional(v.union(v.string(), v.null())), limit: v.optional(v.number()) }, handler: async (ctx: ActionCtx, a: { kind: string; cursor?: string | null; limit?: number }) => ctx.shards.list(a.kind, { cursor: a.cursor ?? null, ...(a.limit ? { limit: a.limit } : {}) }) });
    const fan = action({ args: { kind: v.string(), limit: v.number() }, handler: async (ctx: ActionCtx, a: { kind: string; limit: number }) => (await ctx.shards.fanOut(a.kind, unsafeRef<"query">("rd:noop"), {}, { limit: a.limit })).map((r) => r.shard) });
    const noop = query({ args: {}, handler: () => null });
    const runner = runnerWith({ page, fan, noop }, (shard, method, args) => calls.push({ shard, method, args }));
    const want = expected(rows, false);
    const p1 = await runner.run("rd:page", { kind, limit: 5 }, "rd:x", null, { internal: true });
    expect(p1).toMatchObject({ ok: true, value: { shards: want.slice(0, 5), next: want[4]!.key } });
    const p2 = await runner.run("rd:page", { kind, limit: 5, cursor: want[4]!.key }, "rd:x", null, { internal: true });
    expect(p2).toMatchObject({ ok: true, value: { shards: want.slice(5), next: null } });
    calls.length = 0;
    expect(await runner.run("rd:page", { kind: "global" }, "rd:x", null, { internal: true })).toMatchObject({ ok: true, value: { shards: [{ shard: "global:main", registeredAt: 0 }], next: null } });
    expect(calls).toEqual([]);
    // fanOut with limit 3: the legacy source is asked for L + 1 = 4 rows, not 1001.
    calls.length = 0;
    const out = await runner.run("rd:fan", { kind, limit: 3 }, "rd:x", null, { internal: true });
    expect(out).toMatchObject({ ok: true, value: want.slice(0, 3).map((r) => r.shard) });
    const legacyCalls = calls.filter((c) => c.method === "shardDirectory");
    expect(legacyCalls.map((c) => (c.args[1] as { limit: number }).limit)).toEqual([4]);
    dirTest.failLegacy = 3;
    expect(await runner.run("rd:page", { kind }, "rd:x", null, { internal: true })).toMatchObject({ ok: false, error: { code: "Unavailable", data: { reason: "directory" } } });
  });

  it("GET /api/_ember/shards?kinds=all: a page that cannot be read answers 503 directory_unavailable", async () => {
    // (The test app declares no shard kind: the per-kind listing is the same reader, covered through ctx.shards above.)
    dirTest.layout = SECRET;
    const kind = freshKind("ad");
    const rows = names(kind, 4).map((shard, i) => ({ shard, registeredAt: i }));
    await inBuckets(rows);
    await inLegacy(rows.slice(1));
    expect((await call(`/api/_ember/shards?kind=${kind}`)).status).toBe(400);
    dirTest.failLegacy = 3;
    const res = await call("/api/_ember/shards?kinds=all");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: "directory_unavailable" } });
  });

  it("capabilities name the layout and the protocol this runtime reads, with no RPC", async () => {
    dirTest.layout = SECRET;
    const caps = (await (await call("/api/_ember/capabilities")).json()) as { features: string[]; directory: Record<string, unknown> };
    expect(caps.features).toEqual(expect.arrayContaining(["shards-kinds-all", "capabilities-directory"]));
    expect(caps.directory).toMatchObject({ layout: "buckets", n: N, protocol: DIR_PROTOCOL, spread_s: 60, born: false });
    delete dirTest.layout;
    expect(((await (await call("/api/_ember/capabilities")).json()) as { directory: Record<string, unknown> }).directory).toMatchObject({ layout: "global", n: null, protocol: DIR_PROTOCOL, gen: 0 });
  });
});
