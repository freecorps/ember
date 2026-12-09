/**
 * Per-shard feed windows (#217 c4b, docs/design/auth-sharding.md §7.2, D-c15, D-84) over `node:sqlite`: every shard at
 * N ≤ 16, and shard 0 at every N, keeps (b)'s DDL byte for byte (a digest of main's `feedDDL` output, taken before c4b);
 * a shard k > 0 at N = 32 or 64 folds past P = 8 or 4 pages, caps its spill at 16·P folded pages, builds a filter of
 * 2¹⁹·P bits over the low bits of (b)'s index, and writes a coverage version of its own, so a change of P is a real gap.
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { COVERAGE_META, coverageOf, FEED_COVERAGE, FEED_TABLE, feedDDL, feedGap, feedPagesOf, filterBytesOf, FOLDED_TABLE, installFeed, PAGE_SIZE, recordClaimsVersion, SafePoint, SPILL_CAP_PAGES, WINDOW_PAGES } from "../../src/refresh/feed.ts";
import { buildSpillFilter } from "../../src/refresh/spill.ts";
import { grantSubkeys } from "../../src/refresh/mint.ts";
import { FILTER_BYTES, filterIndex, hashRowKey } from "../../src/refresh/wire.ts";

/** sha-256 of `feedDDL(options, {})` on origin/main at 27c32569 (before c4b), for the options below. */
const MAIN_DDL = "38ac0da88431439a0150c0770b1739cfb017615043ad99f46ec88ce76531503a";

function db() {
  const d = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec(q, ...raw) {
      // DO SQLite binds an ArrayBuffer as a BLOB (the folded pages' `ix`); node:sqlite wants a view.
      const params = raw.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v));
      const st = d.prepare(q);
      const rows = st.columns().length ? (st.all(...(params as never[])) as Record<string, unknown>[]) : (st.run(...(params as never[])), []);
      return { toArray: () => rows };
    },
  };
  migrate(sql, options);
  sql.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  const tx = (fn: () => void) => {
    d.exec("SAVEPOINT t");
    try {
      fn();
      d.exec("RELEASE t");
    } catch (e) {
      d.exec("ROLLBACK TO t");
      d.exec("RELEASE t");
      throw e;
    }
  };
  return { sql, tx };
}
const options = resolveAuthOptions(defineAuth({ emailAndPassword: { enabled: true }, user: { additionalFields: { lastSeenAt: { type: "date", required: false } } } }), {
  project: "acme",
  secret: "s".repeat(40),
  baseURL: "https://app.example",
  local: true,
});
const digest = (d: { create: string[]; triggers: Map<string, string> }) => createHash("sha256").update(JSON.stringify([d.create, [...d.triggers]])).digest("hex");
const rows = (sql: SqlLike, from: number, count: number) =>
  sql.exec(`WITH RECURSIVE c(x) AS (SELECT ? UNION ALL SELECT x + 1 FROM c WHERE x < ?) INSERT INTO "${FEED_TABLE}" (k, at) SELECT 's:' || (CAST(x AS INTEGER) % 997), 0 FROM c`, from, from + count - 1);
const readMeta = (sql: SqlLike, key: string) => (sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, key).toArray()[0]?.value as string | undefined) ?? null;
const count = (sql: SqlLike, t: string) => Number(sql.exec(`SELECT count(*) AS n FROM "${t}"`).toArray()[0]!.n);

describe("feed windows per shard (§7.2)", () => {
  it("every shard at N ≤ 16, and shard 0 at every N, keeps (b)'s DDL and coverage byte for byte", () => {
    expect(digest(feedDDL(options, {}))).toBe(MAIN_DDL);
    for (const n of [1, 2, 4, 8, 16, 32, 64]) {
      for (let k = 0; k < n; k++) {
        if (n > 16 && k > 0) continue;
        const pages = feedPagesOf(n, k);
        expect(pages, `N = ${n}, shard ${k}`).toBe(WINDOW_PAGES);
        const ddl = feedDDL(options, {}, pages);
        expect(digest(ddl)).toBe(MAIN_DDL);
        expect(ddl.coverage).toBe(String(FEED_COVERAGE));
      }
    }
    // The layout absent (N = 1, the flag off) and a shard index not known yet both mean (b)'s window.
    expect([feedPagesOf(1, 0), feedPagesOf(64, null), feedPagesOf(64, undefined)]).toEqual([16, 16, 16]);
  });

  it("shards k > 0 past N = 16: P = 256 / N, a DDL and a coverage version of their own", () => {
    expect([32, 64].map((n) => feedPagesOf(n, 1))).toEqual([8, 4]);
    expect([feedPagesOf(32, 31), feedPagesOf(64, 63), feedPagesOf(64, 0)]).toEqual([8, 4, 16]);
    expect([coverageOf(16), coverageOf(8), coverageOf(4)]).toEqual(["1", "1/p8", "1/p4"]);
    expect([filterBytesOf(16), filterBytesOf(8), filterBytesOf(4)]).toEqual([FILTER_BYTES, FILTER_BYTES / 2, FILTER_BYTES / 4]);
    for (const p of [8, 4]) expect(digest(feedDDL(options, {}, p))).not.toBe(MAIN_DDL);
    expect(() => feedDDL(options, {}, 12)).toThrow(/4, 8 or 16/);
  });

  for (const P of [4, 8]) {
    it(`P = ${P}: the fold keeps ${P} exact pages, the cap ${(SPILL_CAP_PAGES / WINDOW_PAGES) * P} folded pages`, () => {
      const { sql, tx } = db();
      tx(() => installFeed(sql, feedDDL(options, {}, P), true));
      // Pages 0 … P + 2: the newest P (page(head) among them) stay exact, pages 0 … 2 are folded.
      rows(sql, 1, (P + 2) * PAGE_SIZE);
      expect(sql.exec(`SELECT min(seq) AS s FROM "${FEED_TABLE}"`).toArray()[0]!.s).toBe(3 * PAGE_SIZE);
      expect(count(sql, FOLDED_TABLE)).toBe(3);
      // Past the cap: the newest 16·P folded pages are kept.
      const cap = (SPILL_CAP_PAGES / WINDOW_PAGES) * P;
      rows(sql, (P + 2) * PAGE_SIZE + 1, (cap + 3) * PAGE_SIZE);
      expect(count(sql, FOLDED_TABLE)).toBe(cap);
    });
  }

  it("the coverage version: P = 4 writes its own, and a feed installed at another P is a real gap (new epoch)", () => {
    const { sql, tx } = db();
    const p16 = feedDDL(options, {});
    const p4 = feedDDL(options, {}, 4);
    let first = { epoch: "", created: false };
    tx(() => (first = installFeed(sql, p4, feedGap(sql, p4))));
    expect(first.created).toBe(true);
    expect(readMeta(sql, COVERAGE_META)).toBe("1/p4");
    expect(feedGap(sql, p4)).toBe(false);
    expect(feedGap(sql, p16)).toBe(true);
    let second = { epoch: "", created: false };
    tx(() => (second = installFeed(sql, p16, feedGap(sql, p16))));
    expect(second.created).toBe(true);
    expect(second.epoch).not.toBe(first.epoch);
    expect(readMeta(sql, COVERAGE_META)).toBe(String(FEED_COVERAGE));
  });

  it("the filter of 2¹⁹·P bits sets the low 19 + log₂ P bits of (b)'s 23-bit index, and only the folded keys' bits", async () => {
    for (const P of [4, 8, 16]) {
      const { sql, tx } = db();
      tx(() => installFeed(sql, feedDDL(options, {}, P), true));
      recordClaimsVersion(sql, options, { claimsVersion: "0", claimsRollout: "auto", reconfirmAfterMs: 86_400_000, feedRetentionMs: 3_600_000, ignoreColumns: {} }, Date.now());
      rows(sql, 1, (P + 3) * PAGE_SIZE);
      const kf = (await grantSubkeys("k".repeat(43), "acme")).feed;
      const safe = new SafePoint();
      const f = await buildSpillFilter({ sql, kf, kid: "g1", safe, now: Date.now(), transaction: tx, ...(P === WINDOW_PAGES ? {} : { bytes: filterBytesOf(P) }) });
      expect(f).not.toBeNull();
      const bits = Uint8Array.from(atob(f!.bits.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
      expect(bits.length).toBe(filterBytesOf(P));
      const mask = filterBytesOf(P) * 8 - 1;
      const set = (i: number) => (bits[i >> 3]! & (0x80 >> (i & 7))) !== 0;
      // Every folded key's bit is set at its masked index (pages 0 … 2 fold every key `s:0` … `s:996`), among them
      // keys whose unmasked index is past the filter's width (Mira 4862857071: the Worker masks the same way).
      let past = 0;
      for (let x = 0; x < 997; x++) {
        const i = filterIndex(await hashRowKey(kf, `s:${x}`));
        if (i > mask) past++;
        expect(set(i & mask), `P = ${P}, s:${x}`).toBe(true);
      }
      if (P < WINDOW_PAGES) expect(past).toBeGreaterThan(100);
      // And nothing else (Mira 4862857302): at most one bit per folded key, and keys never written read clear.
      let ones = 0;
      for (const b of bits) for (let j = 0; j < 8; j++) ones += (b >> j) & 1;
      expect(ones).toBeGreaterThan(0);
      expect(ones).toBeLessThanOrEqual(997);
      let clear = 0;
      for (let x = 0; x < 200; x++) if (!set(filterIndex(await hashRowKey(kf, `u:never-${x}`)) & mask)) clear++;
      expect(clear).toBeGreaterThan(190);
    }
  });
});
