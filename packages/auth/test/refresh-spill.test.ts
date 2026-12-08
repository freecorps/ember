/**
 * #217 slice b3, the spill in workerd on a real Auth DO (docs/design/auth-refresh.md §3.3, §9 row b3): folding, the
 * filter's bits and pinning, the prune by folded page under sustained load (the row count stays at its bound), the fold
 * trigger's cap during a burst with no prune (an older release that never prunes), the per-call prune limit and its
 * worst-case time against the 100 ms budget, and step 3's gate (the prune probe's grant stays `invalidated`, then
 * `feed-floor` once the spill drains).
 */
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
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
const reboot = async (stub: DurableObjectStub) => {
  await evictDurableObject(stub);
  await sql(stub, "SELECT 1");
};
const floorOf = async (stub: DurableObjectStub) => Number((await sql<{ value: string }>(stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_floor'`))[0]!.value);
const pages = async (stub: FeedStub, from: number) => (await stub.invalidations({ from })) as AuthFeedPage[];
const filter = async (stub: FeedStub, to: number) => (await stub.invalidations({ spill: to })) as AuthFeedSpill | null;
/**
 * `n` feed rows as the triggers write them, keys `<prefix><x>` (distinct unless `mod`), `at` given (default now);
 * `random`: keys `s:<32 random hex>`, as session ids are (no locality between neighbouring rows).
 */
const addRows = (stub: DurableObjectStub, n: number, o: { prefix?: string; at?: number; mod?: number; random?: boolean } = {}) =>
  sql(
    stub,
    `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) INSERT INTO "${FEED_TABLE}" (k, at) SELECT ${o.random ? "'s:' || lower(hex(randomblob(16)))" : "? || (x % CAST(? AS INTEGER))"}, ? FROM c`,
    ...(o.random ? [n] : [n, o.prefix ?? `s:${rnd()}-`, o.mod ?? 2 ** 40]),
    o.at ?? Date.now(),
  );
/** The filter indexes a folded page recorded (`ix`, 3 bytes each). */
const ixOf = async (stub: DurableObjectStub) =>
  (await sql<{ ix: ArrayBuffer | null }>(stub, `SELECT ix FROM "${FOLDED_TABLE}" ORDER BY n`)).flatMap((r) => {
    if (r.ix === null) return [null];
    const u = new Uint8Array(r.ix);
    return Array.from({ length: u.length / 3 }, (_, j) => (u[3 * j]! << 16) | (u[3 * j + 1]! << 8) | u[3 * j + 2]!);
  });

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
    const spilled = await sql<{ k: string; seq: number }>(stub, `SELECT k, seq FROM "${SPILL_TABLE}" ORDER BY seq`);
    expect(spilled.map((r) => r.k).sort()).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => `u:fold-${i}`).sort());
    expect(spilled.map((r) => r.seq)).toEqual([4089, 4090, 4091, 4092, 4093, 4094, 4095]);
    // The page's filter indexes are hashed at the next filter read, not in the writer's transaction.
    expect(await ixOf(stub)).toEqual([null]);
    expect(Number((await sql<{ s: number }>(stub, `SELECT min(seq) AS s FROM "${FEED_TABLE}"`))[0]!.s)).toBe(PAGE_SIZE);
    expect(await count(stub, FEED_TABLE)).toBe(WINDOW_PAGES * PAGE_SIZE - PAGE_SIZE + 1);

    const [p] = await pages(stub, 0);
    expect(p).toMatchObject({ n: 1, floor: PAGE_SIZE, spill: { from: 0, to: PAGE_SIZE }, closed: true });
    expect(await keys.page(p!)).toBe(true);
  });

  it("the filter: one bit per folded key at its index, MAC-valid, pinned to (from, to); the page's ix filled at the read", async () => {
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
    expect(new Set(await ixOf(stub))).toEqual(new Set(idx));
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

describe("the filter after successive folds", () => {
  it("is exactly the indexes of every key in the spill, keys folded again in later pages included (a row per page)", async () => {
    const stub = fresh();
    const keys = await kfOf(stub);
    const expectExact = async () => {
      const f = (await filter(stub, 0))!;
      expect(await keys.spill(f)).toBe(true);
      const spilled = await sql<{ k: string }>(stub, `SELECT DISTINCT k FROM "${SPILL_TABLE}"`);
      const want = new Set(await Promise.all(spilled.map((r) => keys.index(r.k))));
      const bits = fromB64url(f.bits);
      expect([...want].every((i) => filterHas(bits, i))).toBe(true);
      expect(setBits(bits)).toBe(want.size);
      return f;
    };
    // Page 0: keys u:re-0..99 (and filler); the window fills, page 0 folds.
    await addRows(stub, 100, { prefix: "u:re-" });
    await addRows(stub, WINDOW_PAGES * PAGE_SIZE - 100);
    const f1 = await expectExact();
    expect(f1).toMatchObject({ from: 0, to: PAGE_SIZE });
    // The same keys again in page 16, new keys after them, then enough rows to fold pages 1–16; a filter is cached between.
    await addRows(stub, 100, { prefix: "u:re-" });
    await addRows(stub, PAGE_SIZE, { prefix: "u:new-" });
    await addRows(stub, 15 * PAGE_SIZE);
    const f2 = await expectExact();
    expect(f2.to).toBeGreaterThan(f1.to);
    // A key folded from two pages has a row in each: deleting the older page (cap, prune) leaves the newer one's.
    expect(Number((await sql<{ n: number }>(stub, `SELECT count(*) AS n FROM "${SPILL_TABLE}" WHERE k = 'u:re-1'`))[0]!.n)).toBe(2);
    await addRows(stub, 3 * PAGE_SIZE);
    const f3 = await expectExact();
    // A fresh wake (no cache) ORs the same stored `ix` again: it agrees with the cached filter, bit for bit. The
    // independent check is `expectExact()` above, which hashes every spill key with the test's own HMAC.
    await reboot(stub);
    const again = (await filter(stub, 0))!;
    expect([again.from, again.to, again.bits]).toEqual([f3.from, f3.to, f3.bits]);
  });

  it("a grant key replaced with the epoch kept (a regenerated grant-key row): every folded page is hashed again under the new Kf", async () => {
    const stub = fresh();
    const k1 = await kfOf(stub);
    const kid1 = (await stub.signingKey()).grant.kid;
    // Page 0: `u:victim` and `u:only-before`; the window fills, page 0 folds, a filter read hashes it under Kf₁.
    await addRows(stub, 1, { prefix: "u:victim", mod: 1 });
    await addRows(stub, 1, { prefix: "u:only-before", mod: 1 });
    await addRows(stub, WINDOW_PAGES * PAGE_SIZE - 2);
    const f1 = (await filter(stub, 0))!;
    expect(f1.kid).toBe(kid1);
    expect(filterHas(fromB64url(f1.bits), await k1.index("u:victim0"))).toBe(true);
    const epoch = await sql<{ value: string }>(stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_epoch'`);
    // The grant-key row gone: the next boot generates a new `Kr`, and the feed keeps its epoch.
    await sql(stub, `DELETE FROM "_ember_auth_meta" WHERE "key" = 'grant_keys'`);
    await reboot(stub);
    const k2 = await kfOf(stub);
    const kid2 = (await stub.signingKey()).grant.kid;
    expect(kid2).not.toBe(kid1);
    expect(await sql(stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_epoch'`)).toEqual(epoch);
    // `u:victim` written again (its user updated, banned) and folded.
    await addRows(stub, 1, { prefix: "u:victim", mod: 1 });
    await addRows(stub, PAGE_SIZE);
    const f2 = (await filter(stub, 0))!;
    expect(f2.kid).toBe(kid2);
    expect(await k2.spill(f2)).toBe(true);
    const bits = fromB64url(f2.bits);
    // Both keys' bits under Kf₂, the key the filter's MAC names, including the one only the page hashed under Kf₁ held.
    expect(filterHas(bits, await k2.index("u:victim0"))).toBe(true);
    expect(filterHas(bits, await k2.index("u:only-before0"))).toBe(true);
    expect(new Set((await sql<{ kid: string }>(stub, `SELECT kid FROM "${FOLDED_TABLE}"`)).map((r) => r.kid))).toEqual(new Set([kid2]));
  });

  it("a spill table missing next to the feed (a partial restore) is a gap: a new epoch, the spill empty", async () => {
    const stub = fresh();
    await addRows(stub, (WINDOW_PAGES + 1) * PAGE_SIZE);
    expect(await count(stub, FOLDED_TABLE)).toBe(2);
    const epoch = (await sql<{ value: string }>(stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_epoch'`))[0]!.value;
    await sql(stub, `DROP TABLE "${SPILL_TABLE}"`);
    await reboot(stub);
    expect((await sql<{ value: string }>(stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_epoch'`))[0]!.value).not.toBe(epoch);
    expect(await count(stub, FOLDED_TABLE)).toBe(0);
    expect(await count(stub, SPILL_TABLE)).toBe(0);
    expect((await pages(stub, 0))[0]!.spill).toBeNull();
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

  it(`the worst case of one prune call: ${PRUNE_FOLDED_PER_CALL} folded pages out of ${SPILL_CAP_PAGES} (random keys), then the filter rebuilt, each within 100 ms`, { timeout: 300_000 }, async () => {
    const stub = fresh();
    const total = (SPILL_CAP_PAGES + WINDOW_PAGES) * PAGE_SIZE;
    const old = Date.now() - 2 * 3600_000;
    for (let done = 0; done < total; done += 16 * PAGE_SIZE) await addRows(stub, Math.min(16 * PAGE_SIZE, total - done), { at: old, random: true });
    expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES);
    expect(await count(stub, SPILL_TABLE)).toBe(2 ** 20);
    // The first read fills every page's indexes (2²⁰ HMACs, once per fold in steady state) and the prune drops 16 pages.
    await filter(stub, 0);
    expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES - PRUNE_FOLDED_PER_CALL);
    // The exact pages' row hashes (cached per wake) warmed by one read within the same minute: no prune runs.
    await pages(stub, 0);
    expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES - PRUNE_FOLDED_PER_CALL);
    const timed = async (fn: () => Promise<unknown>) => {
      const t0 = Date.now();
      await fn();
      return Date.now() - t0;
    };
    const SAMPLES = 5;
    const prune: number[] = [];
    const rebuild: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const base = await timed(() => sql(stub, "SELECT 1"));
      const [folded, rows] = [await count(stub, FOLDED_TABLE), await count(stub, SPILL_TABLE)];
      feedSwitch.offset += 61_000;
      // One page read: the prune (16 folded pages, ≤ 65,536 spill rows, one `seq` range), no filter.
      prune.push(Math.max(0, (await timed(() => pages(stub, 0))) - base));
      // The deterministic bounds: exactly 16 folded pages and their rows (≤ 65,536) per call.
      expect(await count(stub, FOLDED_TABLE)).toBe(folded - PRUNE_FOLDED_PER_CALL);
      expect(rows - (await count(stub, SPILL_TABLE))).toBe(PRUNE_FOLDED_PER_CALL * PAGE_SIZE);
      // The filter of the new range: the OR of ≤ 256 pages' indexes (≤ 2²⁰ keys), no HMAC but its MAC.
      let f: AuthFeedSpill | null = null;
      rebuild.push(Math.max(0, (await timed(async () => (f = await filter(stub, 0)))) - base));
      expect(fromB64url(f!.bits).length).toBe(FILTER_BYTES);
    }
    const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[SAMPLES >> 1]!;
    console.log(`prune call: ${prune.join(", ")} ms (median ${med(prune)}); filter rebuild: ${rebuild.join(", ")} ms (median ${med(rebuild)})`);
    expect(med(prune)).toBeLessThanOrEqual(100);
    expect(med(rebuild)).toBeLessThanOrEqual(100);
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
    feedSwitch.offset += 61_000;
    const after = await pages(stub, 0);
    expect(await count(stub, FOLDED_TABLE)).toBe(0);
    expect(after[0]!.spill).toBeNull();
    expect(after[0]!.floor).toBeGreaterThan(grantSeq);
  });
});
