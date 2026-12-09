// The bucketed shard catalog's readers, slice 3 (#218, docs/design/catalog.md §6.1, §6.2, §13 rows 3a/3b), under the
// test flag (the `catalog` project): the merge of the root's occupied buckets (the legacy table is not read in that
// layout, #218 R), refills, the full-name order of `kinds=all` (CR4), today's path (no layout) with its retries,
// retries inside the invocation's Durable Object RPC budget with 2 in reserve and `Unavailable` (`directory`,
// `subrequests`, `catalog-moved`), the budget exhausted the way the platform exhausts it (R18),
// `GET /api/_ember/shards?kinds=all`, `capabilities.directory`, and `ctx.shards` over the merge. Duplicate rows and
// transient failures of the merge are model E's (test/directory-model/e.test.ts). The build that ships is
// test/directory-shipped.test.ts.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { action, bucketOf, compareCodePoints, DIR_PROTOCOL, parseDirLayout, query, unsafeRef, v, type ActionCtx, type DirLayout, type DirLayoutRecord } from "@freecorps/ember-server";
import { dirTest } from "../src/directory.ts";
import { DO_RPC_CAP, MERGE_BACKOFF_MS, RpcBudget, type CatalogRow } from "../src/directory-merge.ts";
import { invocationBudget, readCatalogPage, readerLimits, type CatalogRange, type LegacyReader } from "../src/directory-reader.ts";
import { ActionRunner, type EmberConfig, type Shard, type ShardApi } from "../src/index.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import { shardStub as runtimeShardStub } from "../src/stubs.ts";
import { config } from "./worker.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-reader" };
const SECRET = `buckets:${N}:${REC.incarnation}`;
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
/** Rows into global:main's legacy table, as the `global` layout writes them. */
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
  expect(await root().adopt({ record: REC })).toMatchObject({ ok: true, record: REC });
});
afterEach(() => {
  Object.assign(readerLimits, limits);
  delete dirTest.layout;
});

/** A `global:main` stand-in for today's path: its first `fail` calls throw, then it answers `rows` (or refuses as retired). */
function fakeLegacy(rows: CatalogRow[], o: { fail?: number; retired?: boolean } = {}): LegacyReader & { calls: unknown[] } {
  const calls: unknown[] = [];
  let fail = o.fail ?? 0;
  const answer = async (a: unknown) => {
    calls.push(a);
    if (o.retired) throw new Error("ember: global:main's shard catalog moved into the bucketed directory (migrate's open); this runtime cannot read it");
    if (fail > 0 && fail--) throw new Error("injected legacy read failure");
    return { shards: rows, next: null };
  };
  return { calls, shardDirectory: (kind, opts) => answer([kind, opts]), legacyPage: (opts) => answer(opts) };
}

describe("the merge with the root (catalog §6.1)", () => {
  it("one kind: the occupied buckets, every row once, in key order, with refills; the legacy table is not read", async () => {
    const kind = freshKind("rd");
    // 12 rows in bucket 5 (more than any page's `m`: refills), 20 elsewhere, 2 keys past the BMP's private use area.
    const rows = [...names(kind, 12, 5), ...names(kind, 20), `${kind}:\u{1F600}x`, `${kind}:～y`].map((shard, i) => ({ shard, registeredAt: 1000 + i }));
    await inBuckets(rows);
    // A row only in the legacy table: nothing reads it in the `buckets` layout (the migration copied the table first).
    const legacyOnly = names(kind, 2).map((shard) => ({ shard, registeredAt: 7 }));
    await inLegacy(legacyOnly);
    const occ = await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards", grp: kind });
    expect(occ.ok && occ.buckets.map((x) => x[2])).toContain(5);
    expect(occ).not.toHaveProperty("legacy");
    const want = expected(rows, false);
    for (const limit of [1, 7, 1000]) {
      const { rows: got, pages } = await readAll({ kind }, limit);
      expect(got).toEqual(want);
      expect(pages).toBe(Math.ceil(want.length / limit));
    }
    // Code-point order: U+FF5E sorts before U+1F600 (UTF-16 code units would put it after).
    const keys = want.map((r) => r.key);
    expect(keys.indexOf("～y")).toBeLessThan(keys.indexOf("\u{1F600}x"));
    // Without the layout (today's path) the legacy table is the catalog.
    expect((await read({ kind }, null, 100, new RpcBudget(100), null)).shards.map((r) => r.shard).sort()).toEqual(legacyOnly.map((r) => r.shard).sort());
  });

  it("a page after a cursor between rows, and a kind with no rows anywhere", async () => {
    const kind = freshKind("rc");
    const rows = names(kind, 9).map((shard, i) => ({ shard, registeredAt: i }));
    await inBuckets(rows);
    const want = expected(rows, false);
    const mid = want[3]!.key;
    const p = await read({ kind }, `${mid}\u0000`, 100);
    expect(p).toEqual({ shards: want.slice(4), next: null });
    expect(await read({ kind: freshKind("none") }, null, 100)).toEqual({ shards: [], next: null });
  });

  it("kinds=all: by full shard name across buckets (CR4), the same key in two kinds kept apart", async () => {
    const base = freshKind("kp");
    const k2 = `${base}2`;
    // By full name `kp…2:z` < `kp…:a` ('2' < ':'), the reverse of the (kind, key) tuple order.
    const rows: Row[] = [`${base}:a`, `${base}:m`, `${base}:c`, `${k2}:z`, `${k2}:b`, `${k2}:a`].map((shard, i) => ({ shard, registeredAt: 100 + i }));
    await inBuckets(rows);
    expect(new Set(rows.map((r) => bucketOf(r.shard, N))).size).toBeGreaterThan(1);
    const mine = (rs: CatalogRow[]) => rs.filter((r) => r.kind === base || r.kind === k2);
    const want = expected(rows, true);
    expect(want.map((r) => r.shard)).toEqual([`${k2}:a`, `${k2}:b`, `${k2}:z`, `${base}:a`, `${base}:c`, `${base}:m`]);
    for (const limit of [1, 2, 1000]) {
      const { rows: got } = await readAll({ all: true }, limit);
      // The whole stream (other tests' kinds too) is in full-name order without duplicates.
      for (let i = 1; i < got.length; i++) expect(compareCodePoints(got[i - 1]!.shard, got[i]!.shard)).toBeLessThan(0);
      expect(mine(got)).toEqual(want);
    }
    // The admin listing streams the same, page by page.
    dirTest.layout = SECRET;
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

  it("a page that ends on a source's last fetched row does not refill it (#318)", async () => {
    // One kind in one bucket: its `m` is L + 1, so a page of 3 fetches 4 rows, and the 4th, a distinct row after a full
    // page, decides `next`: one root call and one bucket call, no refill.
    const kind = freshKind("rf");
    const rows = names(kind, 8, 7).map((shard, i) => ({ shard, registeredAt: i }));
    await inBuckets(rows);
    const want = expected(rows, false);
    const budget = new RpcBudget(100);
    expect(await read({ kind }, null, 3, budget)).toEqual({ shards: want.slice(0, 3), next: want[2]!.key });
    expect(budget.spent).toBe(2);
  });
  it("the Free CPU fallback: ≤ 200 rows a page and ≤ 16 per source; EMBER_WORKERS_PLAN=paid lifts both (#351, 4b2-1)", async () => {
    const kind = freshKind("plan");
    const rows = names(kind, 230, 5).map((shard, i) => ({ shard, registeredAt: 1000 + i })); // one bucket: refills of 16 on Free
    try {
      await inBuckets(rows);
      const page = async (e: object, budget: RpcBudget) => readCatalogPage(e as never, LAYOUT, gm() as unknown as LegacyReader, { kind }, { after: null, limit: 1000, budget });
      const free = new RpcBudget(10_000);
      expect((await page(env, free)).shards).toHaveLength(200);
      for (const other of [{ ...env, EMBER_WORKERS_PLAN: "free" }, { ...env, EMBER_WORKERS_PLAN: "Paid" }]) expect((await page(other, new RpcBudget(10_000))).shards).toHaveLength(200);
      const paid = new RpcBudget(10_000);
      expect((await page({ ...env, EMBER_WORKERS_PLAN: "paid" }, paid)).shards).toEqual(expected(rows, false));
      // Fewer source calls without the 16-row cap (no refills).
      expect(paid.spent).toBeLessThan(free.spent);
    } finally {
      // The file's later kinds=all reads would page through these rows: out again, even when an assertion failed.
      await runInDurableObject(bucket(5), (_i: Shard, state) => state.storage.sql.exec("DELETE FROM _ember_dir_shards WHERE kind = ?", kind));
    }
  });

});

describe("retries and the Durable Object RPC budget (catalog §6.1)", () => {
  /** A kind of 3 shards in 3 buckets: a page costs 1 (root) + 3 (buckets) calls. */
  async function three(): Promise<string> {
    const kind = freshKind("rb");
    const rows: Row[] = [];
    for (const b of [1, 2, 3]) rows.push({ shard: names(kind, 1, b)[0]!, registeredAt: b });
    await inBuckets(rows);
    return kind;
  }
  const reason = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string; data?: { reason?: string }; message?: string }) => ({ code: e.code, reason: e.data?.reason, message: e.message }));
  const ROWS: CatalogRow[] = [{ shard: "org:a", kind: "org", key: "a", registeredAt: 1 }];
  const today = (gm: LegacyReader, range: CatalogRange, budget = new RpcBudget(100)) => readCatalogPage(env as never, null, gm, range, { after: null, limit: 10, budget });

  it("today's path (no layout) retries a failed call (3 attempts, one RPC each), then fails with reason directory", async () => {
    expect(MERGE_BACKOFF_MS).toEqual([50, 200]);
    const twice = fakeLegacy(ROWS, { fail: 2 });
    const budget = new RpcBudget(100);
    expect(await today(twice, { kind: "org" }, budget)).toEqual({ shards: ROWS, next: null });
    expect(budget.spent).toBe(3);
    // Today's arguments: no `p` for one kind; `kinds=all` (legacyPage) always sends it.
    expect(twice.calls).toEqual([["org", { cursor: null, limit: 10 }], ["org", { cursor: null, limit: 10 }], ["org", { cursor: null, limit: 10 }]]);
    const thrice = fakeLegacy(ROWS, { fail: 3 });
    expect(await reason(today(thrice, { all: true }))).toMatchObject({ code: "Unavailable", reason: "directory", message: expect.stringMatching(/global:main could not be read after 3 attempts \(injected legacy read failure/) });
    expect(thrice.calls).toEqual([{ after: null, limit: 10, p: DIR_PROTOCOL }, { after: null, limit: 10, p: DIR_PROTOCOL }, { after: null, limit: 10, p: DIR_PROTOCOL }]);
  });

  it("a retired catalog (W5) is refused with catalog-moved at once, never retried nor returned as a page", async () => {
    for (const range of [{ kind: "org" }, { all: true }] as const) {
      const retired = fakeLegacy(ROWS, { retired: true });
      expect(await reason(today(retired, range))).toMatchObject({ code: "Unavailable", reason: "catalog-moved" });
      expect(retired.calls).toHaveLength(1);
    }
    // global:main itself refuses both reads once its marker says the catalog moved.
    const kind = freshKind("rt");
    await inLegacy([{ shard: `${kind}:a`, registeredAt: 1 }]);
    await runInDurableObject(gm(), (g: Shard) => void ((g as unknown as { catalogMoved: boolean }).catalogMoved = true));
    try {
      expect(await reason(gm().shardDirectory(kind, { limit: 10 }))).toMatchObject({ message: expect.stringMatching(/shard catalog moved into the bucketed directory/) });
      expect(await reason(gm().legacyPage({ limit: 10, p: DIR_PROTOCOL }))).toMatchObject({ message: expect.stringMatching(/shard catalog moved into the bucketed directory/) });
      expect(await reason(read({ kind }, null, 10, new RpcBudget(100), null))).toMatchObject({ code: "Unavailable", reason: "catalog-moved" });
    } finally {
      await runInDurableObject(gm(), (g: Shard) => void ((g as unknown as { catalogMoved: boolean }).catalogMoved = false));
    }
  });

  it("global:main's pages carry no phase; legacyPage refuses a caller without `p`", async () => {
    const kind = freshKind("rp");
    await inLegacy(["a", "b", "c"].map((k, i) => ({ shard: `${kind}:${k}`, registeredAt: i })));
    const page = await gm().shardDirectory(kind, { limit: 10 });
    expect(page.shards).toHaveLength(3);
    expect(page).toEqual({ shards: expect.any(Array), next: null });
    expect(await reason(gm().legacyPage({ limit: 1 }))).toMatchObject({ message: expect.stringMatching(/needs the caller's directory protocol/) });
    const all = await gm().legacyPage({ limit: 1, p: DIR_PROTOCOL });
    expect(all.shards).toHaveLength(1);
    expect(all).toEqual({ shards: [expect.not.objectContaining({ retired: expect.anything() })], next: all.shards[0]!.shard });
  });

  it("the cap is the platform's Durable Object RPC cap, 1,000 per invocation (R18), and no var moves it", () => {
    expect(DO_RPC_CAP).toBe(1_000);
    expect(readerLimits.rpcs).toBe(DO_RPC_CAP);
    expect(invocationBudget()).toMatchObject({ cap: 1_000, spent: 0 });
    expect(readerLimits.standIn).toBe(false);
  });

  it("spends one RPC per call and keeps 2 unspent: the call that would take them fails the page with reason subrequests", async () => {
    const kind = await three();
    // 4 calls fit a cap of 6 (2 kept).
    const fits = new RpcBudget(6);
    expect((await read({ kind }, null, 10, fits)).shards).toHaveLength(3);
    expect(fits.spent).toBe(4);
    // A cap of 5: the fourth call would leave 1.
    const short = new RpcBudget(5);
    expect(await reason(read({ kind }, null, 10, short))).toMatchObject({ code: "Unavailable", reason: "subrequests" });
    expect(short.spent).toBe(3);
    expect(short.cap - short.spent).toBe(2);
    // A retry is a call too: one failure at a cap of 3 needs a second call, which would leave 1.
    const retry = new RpcBudget(3);
    expect(await reason(today(fakeLegacy(ROWS, { fail: 1 }), { kind: "org" }, retry))).toMatchObject({ code: "Unavailable", reason: "subrequests" });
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

  const fanAction = action({ args: { kind: v.string(), limit: v.number() }, handler: async (ctx: ActionCtx, a: { kind: string; limit: number }) => (await ctx.shards.fanOut(a.kind, unsafeRef<"query">("rd:noop"), {}, { limit: a.limit })).map((r) => r.shard) });
  const noopQuery = query({ args: {}, handler: () => null });

  it("list pages the merge; list(\"global\") answers locally; fanOut passes the remaining limit; a failed page reaches the action as Unavailable", async () => {
    dirTest.layout = SECRET;
    const kind = freshKind("ax");
    const rows = names(kind, 8).map((shard, i) => ({ shard, registeredAt: i }));
    await inBuckets(rows);
    const calls: Array<{ shard: string; method: string; args: unknown[] }> = [];
    const page = action({ args: { kind: v.string(), cursor: v.optional(v.union(v.string(), v.null())), limit: v.optional(v.number()) }, handler: async (ctx: ActionCtx, a: { kind: string; cursor?: string | null; limit?: number }) => ctx.shards.list(a.kind, { cursor: a.cursor ?? null, ...(a.limit ? { limit: a.limit } : {}) }) });
    const runner = runnerWith({ page, fan: fanAction, noop: noopQuery }, (shard, method, args) => calls.push({ shard, method, args }));
    const want = expected(rows, false);
    const p1 = await runner.run("rd:page", { kind, limit: 5 }, "rd:x", null, { internal: true });
    expect(p1).toMatchObject({ ok: true, value: { shards: want.slice(0, 5), next: want[4]!.key } });
    const p2 = await runner.run("rd:page", { kind, limit: 5, cursor: want[4]!.key }, "rd:x", null, { internal: true });
    expect(p2).toMatchObject({ ok: true, value: { shards: want.slice(5), next: null } });
    // The legacy table is not read in the `buckets` layout.
    expect(calls.filter((c) => c.method === "shardDirectory" || c.method === "legacyPage")).toEqual([]);
    calls.length = 0;
    expect(await runner.run("rd:page", { kind: "global" }, "rd:x", null, { internal: true })).toMatchObject({ ok: true, value: { shards: [{ shard: "global:main", registeredAt: 0 }], next: null } });
    expect(calls).toEqual([]);
    calls.length = 0;
    const out = await runner.run("rd:fan", { kind, limit: 3 }, "rd:x", null, { internal: true });
    expect(out).toMatchObject({ ok: true, value: want.slice(0, 3).map((r) => r.shard) });
    expect(calls.map((c) => c.shard)).toEqual(want.slice(0, 3).map((r) => r.shard));
    // A layout the root does not hold: the root refuses the reader, and the action gets Unavailable.
    dirTest.layout = `buckets:${N}:not-the-root's`;
    expect(await runner.run("rd:page", { kind }, "rd:x", null, { internal: true })).toMatchObject({ ok: false, error: { code: "Unavailable", data: { reason: "protocol" } } });
  });

  it("an exhausted budget behaves as the platform's (R18): every RPC counts, the cap's next call and every later one fail with the platform's error, the reader keeps 2", async () => {
    // Under the tests' stand-in for Cloudflare's per-invocation cap (Miniflare enforces none). A page over one kind in
    // all 32 buckets costs 1 (root) + 32 = 33 calls; the action makes its write-ahead
    // stand-in, the page, one call per listed shard and its end call, all RPCs (it runs in the Worker, as the queue
    // consumer runs it).
    dirTest.layout = SECRET;
    readerLimits.standIn = true;
    const kind = freshKind("bx");
    const rows = Array.from({ length: N }, (_, b) => names(kind, 2, b)).flat().map((shard, i) => ({ shard, registeredAt: i }));
    await inBuckets(rows);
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
    // 1 + 33 + 64 + 1 = 99 calls fit a cap of 99 exactly; the 100th and every later one are refused.
    let r = await run(99);
    expect(r).toMatchObject({ start: "ok", list: "ok", listed: 64, ok: 64, refused: null, end: "ok" });
    expect(r.after).toEqual([expect.stringMatching(REFUSED), expect.stringMatching(REFUSED)]);
    // One fewer: only the end call runs past the cap, so the page records nothing (§9.6: the watchdog finds it open).
    r = await run(98);
    expect(r).toMatchObject({ list: "ok", ok: 64, refused: null, end: expect.stringMatching(REFUSED) });
    // The shard calls run out mid-page: 80 − 34 = 46 succeed, the 47th and the end call are refused.
    r = await run(80);
    expect(r).toMatchObject({ list: "ok", listed: 64, ok: 46, refused: expect.stringMatching(REFUSED), end: expect.stringMatching(REFUSED) });
    // The reader stops itself first: with 35, after the write-ahead and 32 listing calls the next would leave 1, so the
    // page throws `subrequests` with 2 left, and the caller can still record it and schedule a continuation.
    r = await run(35);
    expect(r).toMatchObject({ start: "ok", list: "subrequests", listed: 0, end: "ok" });
    expect(r.after).toEqual(["ok", expect.stringMatching(REFUSED)]);
    // The cap is the platform's, whatever the env says.
    r = await run(1_000, {}, { ...(env as object), EMBER_SUBREQUESTS: "50" });
    expect(r).toMatchObject({ list: "ok", ok: 64, end: "ok", after: ["ok", "ok"] });
    // A shard-run action reaches its own shard without an RPC: those calls are not counted (98 is then enough).
    r = await run(98, { local: "rd:x" });
    expect(r).toMatchObject({ start: "ok", list: "ok", ok: 64, end: "ok", after: ["ok", "ok"] });
    // One invocation's runners share its budget (an alarm turn running several jobs).
    const shared = new RpcBudget(130);
    expect((await run(1_000, { budget: shared })).end).toBe("ok");
    expect(shared.spent).toBe(101);
    expect(await run(1_000, { budget: shared })).toMatchObject({ start: "ok", list: "subrequests" });
  });

  it("GET /api/_ember/shards?kinds=all: a page that cannot be read answers 503 directory_unavailable", async () => {
    // (The test app declares no shard kind: the per-kind listing is the same reader, covered through ctx.shards above.)
    dirTest.layout = SECRET;
    const kind = freshKind("ad");
    const rows = names(kind, 4).map((shard, i) => ({ shard, registeredAt: i }));
    await inBuckets(rows);
    expect((await call(`/api/_ember/shards?kind=${kind}`)).status).toBe(400);
    // A layout the root does not hold: the root refuses the page.
    dirTest.layout = `buckets:${N}:not-the-root's`;
    const res = await call("/api/_ember/shards?kinds=all");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: "directory_unavailable" } });
  });

  it("capabilities name the layout and the protocol this runtime reads, with no RPC", async () => {
    dirTest.layout = SECRET;
    const caps = (await (await call("/api/_ember/capabilities")).json()) as { features: string[]; directory: Record<string, unknown> };
    expect(caps.features).toEqual(expect.arrayContaining(["shards-kinds-all", "capabilities-directory"]));
    expect(caps.directory).toMatchObject({ layout: "buckets", n: N, protocol: DIR_PROTOCOL, born: false });
    delete dirTest.layout;
    expect(((await (await call("/api/_ember/capabilities")).json()) as { directory: Record<string, unknown> }).directory).toMatchObject({ layout: "global", n: null, protocol: DIR_PROTOCOL, gen: 0 });
  });
});
