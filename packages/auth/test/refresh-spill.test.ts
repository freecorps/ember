/**
 * #217 slice b3, the spill in workerd on a real Auth DO (docs/design/auth-refresh.md §3.3, §9 row b3): folding, the
 * filter's bits and pinning, the prune by folded page under sustained load (the row count stays at its bound), the fold
 * trigger's cap during a burst with no prune (an older release that never prunes), the per-call prune limit and its
 * worst-case time against the 100 ms budget, and step 3's gate (the prune probe's grant stays `invalidated`, then
 * `feed-floor` once the spill drains).
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { FEED_TABLE, FOLDED_TABLE, PAGE_SIZE, PRUNE_FOLDED_PER_CALL, pageMacInput, SPILL_CAP_PAGES, SPILL_TABLE, WINDOW_PAGES, type AuthFeedPage, type AuthFeedSpill } from "../src/refresh/feed.ts";
import { grantSubkeys } from "../src/refresh/mint.ts";
import { FILTER_BYTES, filterHas, filterIndex, spillMacInput } from "../src/refresh/spill.ts";
import type { AuthRpc } from "../src/worker.ts";
import { rnd } from "./helpers.ts";
import { feedDefaults, feedSwitch } from "./worker.ts";

type FeedStub = DurableObjectStub & AuthRpc;
const fresh = () => env.AUTH_FEED.get(env.AUTH_FEED.idFromName(`spill-${rnd()}`)) as unknown as FeedStub;
const sql = <T = Record<string, unknown>>(stub: DurableObjectStub, q: string, ...p: unknown[]) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...p).toArray() as T[]);
const count = async (stub: DurableObjectStub, table: string) => Number((await sql<{ n: number }>(stub, `SELECT count(*) AS n FROM "${table}"`))[0]!.n);
const floorOf = async (stub: DurableObjectStub) => Number((await sql<{ value: string }>(stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_floor'`))[0]!.value);
const pages = async (stub: FeedStub, from: number) => (await stub.invalidations({ from })) as AuthFeedPage[];
const filter = async (stub: FeedStub, to: number) => (await stub.invalidations({ spill: to })) as AuthFeedSpill | null;
/** `n` feed rows as the triggers write them, keys `<prefix><x>` (distinct unless `mod`), `at` given (default now). */
const addRows = (stub: DurableObjectStub, n: number, o: { prefix?: string; at?: number; mod?: number } = {}) =>
  sql(
    stub,
    `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) INSERT INTO "${FEED_TABLE}" (k, at) SELECT ? || (x % CAST(? AS INTEGER)), ? FROM c`,
    n,
    o.prefix ?? `s:${rnd()}-`,
    o.mod ?? 2 ** 40,
    o.at ?? Date.now(),
  );

const fromB64url = (s: string) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
async function kfOf(stub: FeedStub) {
  const kf = (await grantSubkeys((await stub.signingKey()).grant.key, "acme")).feed;
  return {
    index: async (k: string) => filterIndex(new Uint8Array(await crypto.subtle.sign("HMAC", kf, new TextEncoder().encode(k)), 0, 12)),
    page: (p: AuthFeedPage) => {
      const { mac, ...rest } = p;
      return crypto.subtle.verify("HMAC", kf, fromB64url(mac), pageMacInput(rest));
    },
    spill: (f: AuthFeedSpill) => {
      const { mac, ...rest } = f;
      return crypto.subtle.verify("HMAC", kf, fromB64url(mac), spillMacInput(rest));
    },
  };
}
const setBits = (bits: Uint8Array) => bits.reduce((n, b) => n + popcount(b), 0);
function popcount(b: number) {
  let n = 0;
  for (; b; b &= b - 1) n++;
  return n;
}

afterEach(() => Object.assign(feedSwitch, feedDefaults));

describe("folding (§3.3)", () => {
  it("the first row past the 16-page window folds the oldest page: keys keep their newest seq, the floor moves, pages name the spill", async () => {
    const stub = fresh();
    const keys = await kfOf(stub);
    // Page 0 holds seqs 1..4095: 4,095 rows over 7 keys, so each key's newest write is near the page's end.
    await addRows(stub, PAGE_SIZE - 1, { prefix: "u:fold-", mod: 7 });
    await addRows(stub, (WINDOW_PAGES - 1) * PAGE_SIZE);
    expect(await count(stub, FOLDED_TABLE)).toBe(0);
    expect(await floorOf(stub)).toBe(0);
    // seq 65,536, the first of page 16: page 0 leaves the window.
    await addRows(stub, 1);
    expect(await floorOf(stub)).toBe(PAGE_SIZE);
    expect(await sql(stub, `SELECT n FROM "${FOLDED_TABLE}"`)).toEqual([{ n: 0 }]);
    const spilled = await sql<{ k: string; seq: number; b: number | null }>(stub, `SELECT k, seq, b FROM "${SPILL_TABLE}" ORDER BY seq`);
    expect(spilled.map((r) => r.k).sort()).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => `u:fold-${i}`).sort());
    expect(spilled.map((r) => r.seq)).toEqual([4089, 4090, 4091, 4092, 4093, 4094, 4095]);
    expect(spilled.every((r) => r.b === null)).toBe(true);
    expect(Number((await sql<{ s: number }>(stub, `SELECT min(seq) AS s FROM "${FEED_TABLE}"`))[0]!.s)).toBe(PAGE_SIZE);
    expect(await count(stub, FEED_TABLE)).toBe(WINDOW_PAGES * PAGE_SIZE - PAGE_SIZE + 1);

    const [p] = await pages(stub, 0);
    expect(p).toMatchObject({ n: 1, floor: PAGE_SIZE, spill: { from: 0, to: PAGE_SIZE }, closed: true });
    expect(await keys.page(p!)).toBe(true);
  });

  it("the filter: one bit per folded key at its index, MAC-valid, pinned to (from, to); b filled at the read", async () => {
    const stub = fresh();
    const keys = await kfOf(stub);
    expect(await filter(stub, 0)).toBeNull();
    await addRows(stub, PAGE_SIZE - 1, { prefix: "s:pin-" });
    await addRows(stub, (WINDOW_PAGES - 1) * PAGE_SIZE + 1);
    const f = (await filter(stub, PAGE_SIZE))!;
    expect(f).toMatchObject({ from: 0, to: PAGE_SIZE });
    expect(await keys.spill(f)).toBe(true);
    const bits = fromB64url(f.bits);
    expect(bits.length).toBe(FILTER_BYTES);
    const idx = await Promise.all(Array.from({ length: PAGE_SIZE - 1 }, (_, i) => keys.index(`s:pin-${i + 1}`)));
    expect(idx.every((i) => filterHas(bits, i))).toBe(true);
    expect(setBits(bits)).toBe(new Set(idx).size);
    expect(await keys.index("s:never-written")).toBeTypeOf("number");
    const b = await sql<{ b: number }>(stub, `SELECT b FROM "${SPILL_TABLE}"`);
    expect(new Set(b.map((r) => r.b))).toEqual(new Set(idx));
    // A tampered filter fails its MAC.
    expect(await keys.spill({ ...f, to: f.to + 1 })).toBe(false);

    // One more fold: the pages name a new range, and only the new filter matches it.
    await addRows(stub, PAGE_SIZE, { prefix: "s:pin2-" });
    const [p] = await pages(stub, 0);
    expect(p!.spill).toEqual({ from: 0, to: 2 * PAGE_SIZE });
    const g = (await filter(stub, 2 * PAGE_SIZE))!;
    expect([g.from, g.to]).toEqual([0, 2 * PAGE_SIZE]);
    expect([f.from, f.to]).not.toEqual([p!.spill!.from, p!.spill!.to]);
    // Asked with an older `to`, the DO answers its current filter: the Worker pins by (from, to), never by the question.
    expect((await filter(stub, PAGE_SIZE))!.to).toBe(2 * PAGE_SIZE);
    expect(setBits(fromB64url(g.bits))).toBeGreaterThan(setBits(bits));
  });
});

describe("the bounded prune (§3.3)", () => {
  it("sustained load of 2 × 65,536 rows per feedRetention: exact rows, spill rows and folded pages stay at their bounds", { timeout: 120_000 }, async () => {
    const stub = fresh();
    const R = 3600_000;
    const ticks = 48;
    const perTick = (2 * WINDOW_PAGES * PAGE_SIZE) / 16; // 16 ticks per retention
    const step = R / 16;
    let maxExact = 0;
    let maxSpill = 0;
    let maxFolded = 0;
    for (let t = 1; t <= ticks; t++) {
      feedSwitch.offset = t * step;
      await addRows(stub, perTick, { at: Date.now() + feedSwitch.offset });
      await pages(stub, 0); // the prune runs here, at most once a minute (every tick is 225 s)
      if (t <= 16) continue;
      maxExact = Math.max(maxExact, await count(stub, FEED_TABLE));
      maxSpill = Math.max(maxSpill, await count(stub, SPILL_TABLE));
      maxFolded = Math.max(maxFolded, await count(stub, FOLDED_TABLE));
    }
    console.log(`sustained load: exact ≤ ${maxExact}, spill ≤ ${maxSpill} keys, folded ≤ ${maxFolded} pages`);
    // The window: 16 pages, page(head) partly filled.
    expect(maxExact).toBeLessThanOrEqual(WINDOW_PAGES * PAGE_SIZE);
    // rows written in the last feedRetention − 65,536 = 65,536 keys, plus the pages whose newest row sits on the
    // retention boundary (one tick's two pages) until the next call.
    expect(maxSpill).toBeLessThanOrEqual(WINDOW_PAGES * PAGE_SIZE + 2 * PAGE_SIZE);
    expect(maxFolded).toBeLessThanOrEqual(WINDOW_PAGES + 2);
    expect(maxSpill).toBeGreaterThan(0);
  });

  it(`the fold trigger's cap during a burst with no prune (an older release that never prunes): ${SPILL_CAP_PAGES} folded pages, ≤ 2²⁰ keys`, { timeout: 300_000 }, async () => {
    const stub = fresh();
    const total = (SPILL_CAP_PAGES + WINDOW_PAGES + 4) * PAGE_SIZE;
    // No `invalidations()` call at all: only the trigger runs, in the writes' own transactions.
    for (let done = 0; done < total; done += 16 * PAGE_SIZE) await addRows(stub, Math.min(16 * PAGE_SIZE, total - done));
    expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES);
    const spill = await count(stub, SPILL_TABLE);
    expect(spill).toBeLessThanOrEqual(2 ** 20);
    expect(spill).toBe(SPILL_CAP_PAGES * PAGE_SIZE);
    const floor = await floorOf(stub);
    const from = Number((await sql<{ n: number }>(stub, `SELECT min(n) AS n FROM "${FOLDED_TABLE}"`))[0]!.n) * PAGE_SIZE;
    expect(floor - from).toBe(SPILL_CAP_PAGES * PAGE_SIZE);
    expect(Number((await sql<{ s: number }>(stub, `SELECT min(seq) AS s FROM "${SPILL_TABLE}"`))[0]!.s)).toBeGreaterThanOrEqual(from);
    const [p] = await pages(stub, 0);
    expect(p!.spill).toEqual({ from, to: floor });
  });

  it(`the worst case of one prune call: ${PRUNE_FOLDED_PER_CALL} folded pages out of ${SPILL_CAP_PAGES}, then the filter rebuilt, each within 100 ms`, { timeout: 300_000 }, async () => {
    const stub = fresh();
    const total = (SPILL_CAP_PAGES + WINDOW_PAGES) * PAGE_SIZE;
    const old = Date.now() - 2 * 3600_000;
    for (let done = 0; done < total; done += 16 * PAGE_SIZE) await addRows(stub, Math.min(16 * PAGE_SIZE, total - done), { at: old });
    expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES);
    // The first read fills every filter index (2²⁰ HMACs, once per fold in steady state) and the prune drops 16 pages.
    await filter(stub, 0);
    expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES - PRUNE_FOLDED_PER_CALL);
    const timed = async (fn: () => Promise<unknown>) => {
      const t0 = Date.now();
      await fn();
      return Date.now() - t0;
    };
    let base = Infinity;
    const prune: number[] = [];
    const rebuild: number[] = [];
    for (let i = 0; i < 3; i++) {
      base = Math.min(base, await timed(() => sql(stub, "SELECT 1")));
      feedSwitch.offset += 61_000;
      // One page read: the prune (16 folded pages, ≤ 65,536 spill rows by the seq index), no filter.
      prune.push(await timed(() => pages(stub, 0)));
      // The filter of the new range: a scan of ≤ 2²⁰ integers, no HMAC.
      rebuild.push(await timed(() => filter(stub, 0)));
    }
    expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES - 4 * PRUNE_FOLDED_PER_CALL);
    const med = (xs: number[]) => Math.max(0, [...xs].sort((a, b) => a - b)[1]! - base);
    console.log(`prune call: ${prune.join(", ")} ms; filter rebuild: ${rebuild.join(", ")} ms; round trip ${base} ms`);
    // The work is what is bounded (asserted above: 16 folded pages per call). The time is measured against the 100 ms
    // budget and reported (laptop medians in the PR); the assertion keeps 50 ms for a loaded shared runner (#314).
    expect(med(prune)).toBeLessThanOrEqual(100 + 50);
    expect(med(rebuild)).toBeLessThanOrEqual(100 + 50);
  });

  it("step 3's gate (the prune probe): a grant revoked in an aged exact page stays invalidated while folded pages remain, then feed-floor", async () => {
    const stub = fresh();
    const R = 3600_000;
    const old = Date.now() - 2 * R;
    // A burst whose fold leaves 17 folded pages (more than one call removes); the grant is established at its head and
    // its session revoked in the next page (`s:victim`), which stays exact but ages with the burst.
    const lastOld = PRUNE_FOLDED_PER_CALL + WINDOW_PAGES - 1;
    await addRows(stub, lastOld * PAGE_SIZE - 1, { at: old });
    const grantSeq = lastOld * PAGE_SIZE - 1;
    await sql(stub, `INSERT INTO "${FEED_TABLE}" (k, at) VALUES ('s:victim', ?)`, old);
    await addRows(stub, PAGE_SIZE - 1, { at: old });
    // One recent row, the first of the next page: it folds the 17th page.
    await addRows(stub, 1);
    expect(await count(stub, FOLDED_TABLE)).toBe(PRUNE_FOLDED_PER_CALL + 1);
    const before = await pages(stub, 0); // a prune call: 16 folded pages out, one left
    expect(await count(stub, FOLDED_TABLE)).toBe(1);
    const floor = before[0]!.floor;
    // The victim's row is still in an exact page at or above the floor: a grant below it finds it (`invalidated`).
    expect(floor).toBeLessThanOrEqual(grantSeq);
    expect((await sql(stub, `SELECT seq FROM "${FEED_TABLE}" WHERE k = 's:victim'`)).length).toBe(1);
    // Next call (a minute later): the last folded page leaves, and step 3 runs: the victim's aged page is deleted, the floor
    // passes the grant, and there is no spill range to cover it: `feed-floor`.
    feedSwitch.offset = 61_000;
    const after = await pages(stub, 0);
    expect(await count(stub, FOLDED_TABLE)).toBe(0);
    expect(after[0]!.spill).toBeNull();
    expect(after[0]!.floor).toBeGreaterThan(grantSeq);
  });
});
