// The bucketed shard catalog's readers, slice 3 (#218, docs/design/catalog.md §6.1, §6.2, §13 rows 3a/3b), under the
// test flag (the `catalog` project): the merge of the root's occupied buckets with global:main's legacy table, refills,
// full-identity dedup keeping the earliest `registeredAt`, the full-name order of `kinds=all` (CR4), the legacy
// source's 30 s attempt timeout and the 5-minute page deadline (CR5, DD11), retries inside the invocation's Durable
// Object RPC budget with 2 in reserve and `Unavailable` (`directory`, `subrequests`), the budget exhausted the way the
// platform exhausts it (R18), `GET /api/_ember/shards?kinds=all`, `capabilities.directory`, and `ctx.shards` over the
// merge. The flag-off build is test/directory-inert.test.ts.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { action, bucketOf, compareCodePoints, DIR_PROTOCOL, parseDirLayout, query, unsafeRef, v, type ActionCtx, type DirLayout, type DirLayoutRecord } from "@freecorps/ember-server";
import { dirTest } from "../src/directory.ts";
import { DO_RPC_CAP, LEGACY_ATTEMPT_MS, LEGACY_PAGE_MS, MERGE_BACKOFF_MS, RpcBudget, type CatalogRow } from "../src/directory-merge.ts";
import { invocationBudget, readCatalogPage, readerLimits, type CatalogRange, type LegacyReader } from "../src/directory-reader.ts";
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

const read = (range: CatalogRange, after: string | null, limit: number, budget = new RpcBudget(10_000), layout: DirLayout | null = LAYOUT) =>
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

describe("timeouts, retries and the Durable Object RPC budget (catalog §6.1)", () => {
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
    const budget = new RpcBudget(100);
    const t0 = Date.now();
    expect(await reason(read({ kind }, null, 10, budget))).toMatchObject({ code: "Unavailable", reason: "directory", message: expect.stringMatching(/global:main could not be read after 3 attempts \(global:main did not answer within 40 ms\)/) });
    // Three attempts with the 50 and 200 ms backoff between them.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3 * 40 + 250);
    expect(budget.spent).toBe(1 + 3 + 3);
    // A reader without the layout reads today's way: the slow answer is waited for.
    expect((await read({ kind }, null, 10, new RpcBudget(100), null)).shards).toHaveLength(3);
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
    const budget = new RpcBudget(100);
    expect((await read({ kind }, null, 10, budget)).shards).toHaveLength(3);
    expect(budget.spent).toBe(1 + 3 + 3);
    dirTest.failLegacy = 3;
    expect(await reason(read({ kind }, null, 10))).toMatchObject({ code: "Unavailable", reason: "directory", message: expect.stringMatching(/after 3 attempts \(injected legacy read failure/) });
    // Today's path (no layout) retries the same way inside the budget: one call per attempt.
    dirTest.failLegacy = 2;
    const today = new RpcBudget(100);
    expect((await read({ kind }, null, 10, today, null)).shards).toHaveLength(3);
    expect(today.spent).toBe(3);
    dirTest.failLegacy = 3;
    expect(await reason(read({ kind }, null, 10, new RpcBudget(100), null))).toMatchObject({ code: "Unavailable", reason: "directory" });
  });

  it("a reader without the layout refuses a retired catalog under kinds=all instead of returning its partial legacy rows", async () => {
    // A version split: this runtime has no layout while global:main has retired its table into the buckets. Every
    // `kinds=all` page sends `p`, so the answer names its phase (rows flagged `retired`, the rest only in buckets).
    const sent: unknown[] = [];
    const retired: LegacyReader = {
      shardDirectory: async () => ({ shards: [], next: null }),
      legacyPage: async (o) => (sent.push(o), { shards: [{ shard: "org:a", kind: "org", key: "a", registeredAt: 1, retired: true }], next: null, legacy: "retired" }),
    };
    const page = readCatalogPage(env as never, null, retired, { all: true }, { after: null, limit: 10, budget: new RpcBudget(10_000) });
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

  it("the cap is the platform's Durable Object RPC cap, 1,000 per invocation (R18), and no var moves it", () => {
    expect(DO_RPC_CAP).toBe(1_000);
    expect(readerLimits.rpcs).toBe(DO_RPC_CAP);
    expect(invocationBudget()).toMatchObject({ cap: 1_000, spent: 0 });
    expect(readerLimits.standIn).toBe(false);
  });

  it("spends one RPC per call and keeps 2 unspent: the call that would take them fails the page with reason subrequests", async () => {
    const kind = await three();
    // 5 calls fit a cap of 7 (2 kept).
    const fits = new RpcBudget(7);
    expect((await read({ kind }, null, 10, fits)).shards).toHaveLength(3);
    expect(fits.spent).toBe(5);
    // A cap of 6: the fifth call would leave 1.
    const short = new RpcBudget(6);
    expect(await reason(read({ kind }, null, 10, short))).toMatchObject({ code: "Unavailable", reason: "subrequests" });
    expect(short.spent).toBe(4);
    expect(short.cap - short.spent).toBe(2);
    // A retry is a call too: one failure at a cap of 7 needs a sixth call, which would leave 1.
    dirTest.failLegacy = 1;
    const retry = new RpcBudget(7);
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

  /**
   * 8 rows of a fresh kind with fixed keys (`keys[i]` is row i's), the first 5 in buckets and the last 5 in the legacy
   * table (rows 3 and 4 in both): the keys pin the merge's order, so the legacy calls a page makes are exact (#318).
   */
  async function legacyAndBuckets(keys: string[]): Promise<{ kind: string; rows: Row[] }> {
    dirTest.layout = SECRET;
    const kind = freshKind("ax");
    const rows = keys.map((key, i) => ({ shard: `${kind}:${key}`, registeredAt: i }));
    await inBuckets(rows.slice(0, 5));
    await inLegacy(rows.slice(3));
    return { kind, rows };
  }
  const fanAction = action({ args: { kind: v.string(), limit: v.number() }, handler: async (ctx: ActionCtx, a: { kind: string; limit: number }) => (await ctx.shards.fanOut(a.kind, unsafeRef<"query">("rd:noop"), {}, { limit: a.limit })).map((r) => r.shard) });
  const noopQuery = query({ args: {}, handler: () => null });

  it("list pages the merge; list(\"global\") answers locally; fanOut passes the remaining limit; a failed page reaches the action as Unavailable", async () => {
    // Key order a(bucket) b(both) c(bucket) d(both) e(bucket) f g h(legacy): fanOut(limit 3) reads a, b, c and stops on
    // d, the legacy source's second row, so its first page (L + 1 = 4 rows) is the only legacy call.
    const { kind, rows } = await legacyAndBuckets(["a", "c", "e", "b", "d", "f", "g", "h"]);
    const calls: Array<{ shard: string; method: string; args: unknown[] }> = [];
    const page = action({ args: { kind: v.string(), cursor: v.optional(v.union(v.string(), v.null())), limit: v.optional(v.number()) }, handler: async (ctx: ActionCtx, a: { kind: string; cursor?: string | null; limit?: number }) => ctx.shards.list(a.kind, { cursor: a.cursor ?? null, ...(a.limit ? { limit: a.limit } : {}) }) });
    const runner = runnerWith({ page, fan: fanAction, noop: noopQuery }, (shard, method, args) => calls.push({ shard, method, args }));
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
    expect(calls.filter((c) => c.method === "shardDirectory").map((c) => c.args)).toEqual([[kind, { cursor: null, limit: 4, p: DIR_PROTOCOL }]]);
    dirTest.failLegacy = 3;
    expect(await runner.run("rd:page", { kind }, "rd:x", null, { internal: true })).toMatchObject({ ok: false, error: { code: "Unavailable", data: { reason: "directory" } } });
  });

  it("fanOut does not refill a source that drains on the row that ends the page (#318)", async () => {
    // Key order a b(both) c d(legacy) e f g(bucket) h(legacy): the legacy source's first page (L + 1 = 4 rows) is a, b,
    // c, d, and d, its last, is the distinct row after a full page of 3. It decides `next`, so the source, drained but
    // with more to give (h), is not asked again (the merge used to refill it first: a second call, cursor d).
    const { kind, rows } = await legacyAndBuckets(["e", "f", "g", "a", "b", "c", "d", "h"]);
    const calls: Array<{ shard: string; method: string; args: unknown[] }> = [];
    const runner = runnerWith({ fan: fanAction, noop: noopQuery }, (shard, method, args) => calls.push({ shard, method, args }));
    const want = expected(rows, false);
    expect(want.map((r) => r.key)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
    const out = await runner.run("rd:fan", { kind, limit: 3 }, "rd:x", null, { internal: true });
    expect(out).toMatchObject({ ok: true, value: want.slice(0, 3).map((r) => r.shard) });
    expect(calls.filter((c) => c.method === "shardDirectory").map((c) => c.args)).toEqual([[kind, { cursor: null, limit: 4, p: DIR_PROTOCOL }]]);
  });

  it("an exhausted budget behaves as the platform's (R18): every RPC counts, the cap's next call and every later one fail with the platform's error, the reader keeps 2", async () => {
    // Under the tests' stand-in for Cloudflare's per-invocation cap (Miniflare enforces none). A page over one kind in
    // all 32 buckets and the legacy table costs 1 (root) + 32 + 1 (legacy) = 34 calls; the action makes its write-ahead
    // stand-in, the page, one call per listed shard and its end call, all RPCs (it runs in the Worker, as the queue
    // consumer runs it).
    dirTest.layout = SECRET;
    readerLimits.standIn = true;
    const kind = freshKind("bx");
    const rows = Array.from({ length: N }, (_, b) => names(kind, 2, b)).flat().map((shard, i) => ({ shard, registeredAt: i }));
    await inBuckets(rows);
    await inLegacy(rows.slice(0, 8));
    const page = action({
      args: { kind: v.string() },
      handler: async (ctx: ActionCtx, a: { kind: string }) => {
        const call = async (h: { runQuery: ActionCtx["runQuery"] }) => {
          try {
            // A query every shard of the test Worker knows (the test's own functions exist only in this runner).
            await h.runQuery(unsafeRef<"query">("messages:list"), { channel: "budget" });
            return "ok";
          } catch (e) {
            return String((e as Error).message);
          }
        };
        const start = await call(ctx);
        let shards: string[] = [];
        let list = "ok";
        try {
          shards = (await ctx.shards.list(a.kind, { limit: 1000 })).shards.map((x) => x.shard);
        } catch (e) {
          list = String((e as { data?: { reason?: string } }).data?.reason ?? (e as Error).message);
        }
        const per: string[] = [];
        for (const s of shards) per.push(await call(ctx.onShard(s)));
        const end = await call(ctx);
        return { start, list, listed: shards.length, ok: per.filter((x) => x === "ok").length, refused: per.find((x) => x !== "ok") ?? null, end, after: [await call(ctx), await call(ctx)] };
      },
    });
    const cfg: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), rd: { page } } };
    const raw = (s: string) => runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi;
    const run = async (rpcs: number, o: { local?: string; budget?: RpcBudget } = {}, e: object = env) => {
      readerLimits.rpcs = rpcs;
      const out = await new ActionRunner(cfg, e as never, raw, o).run("rd:page", { kind }, "rd:x", null, { internal: true });
      expect(out.ok).toBe(true);
      return (out as { value: { start: string; list: string; listed: number; ok: number; refused: string | null; end: string; after: string[] } }).value;
    };
    const REFUSED = /^Too many API requests by single Worker invocation\./;
    // 1 + 34 + 64 + 1 = 100 calls fit a cap of 100 exactly; the 101st and every later one are refused.
    let r = await run(100);
    expect(r).toMatchObject({ start: "ok", list: "ok", listed: 64, ok: 64, refused: null, end: "ok" });
    expect(r.after).toEqual([expect.stringMatching(REFUSED), expect.stringMatching(REFUSED)]);
    // One fewer: only the end call runs past the cap, so the page records nothing (§9.6: the watchdog finds it open).
    r = await run(99);
    expect(r).toMatchObject({ list: "ok", ok: 64, refused: null, end: expect.stringMatching(REFUSED) });
    // The shard calls run out mid-page: 80 − 35 = 45 succeed, the 46th and the end call are refused.
    r = await run(80);
    expect(r).toMatchObject({ list: "ok", listed: 64, ok: 45, refused: expect.stringMatching(REFUSED), end: expect.stringMatching(REFUSED) });
    // The reader stops itself first: with 36, after the write-ahead and 33 listing calls the next would leave 1, so the
    // page throws `subrequests` with 2 left, and the caller can still record it and schedule a continuation.
    r = await run(36);
    expect(r).toMatchObject({ start: "ok", list: "subrequests", listed: 0, end: "ok" });
    expect(r.after).toEqual(["ok", expect.stringMatching(REFUSED)]);
    // The cap is the platform's, whatever the env says.
    r = await run(1_000, {}, { ...(env as object), EMBER_SUBREQUESTS: "50" });
    expect(r).toMatchObject({ list: "ok", ok: 64, end: "ok", after: ["ok", "ok"] });
    // A shard-run action reaches its own shard without an RPC: those calls are not counted (99 is then enough).
    r = await run(99, { local: "rd:x" });
    expect(r).toMatchObject({ start: "ok", list: "ok", ok: 64, end: "ok", after: ["ok", "ok"] });
    // One invocation's runners share its budget (an alarm turn running several jobs).
    const shared = new RpcBudget(130);
    expect((await run(1_000, { budget: shared })).end).toBe("ok");
    expect(shared.spent).toBe(102);
    expect(await run(1_000, { budget: shared })).toMatchObject({ start: "ok", list: "subrequests" });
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
