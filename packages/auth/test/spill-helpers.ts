/**
 * The spill's workerd helpers (#217 slice b3), shared by `refresh-spill.test.ts` and the prune bench
 * (`bench/refresh-prune.ts`, #330): a fresh feed object, SQL and feed reads on it, rows written as the triggers write
 * them, the prune's worst case, and the work counters one call is checked against.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import { FEED_TABLE, FOLDED_TABLE, PAGE_SIZE, PRUNE_FOLDED_PER_CALL, SPILL_CAP_PAGES, SPILL_TABLE, WINDOW_PAGES, type AuthFeedPage, type AuthFeedSpill } from "../src/refresh/feed.ts";
import type { AuthRpc } from "../src/worker.ts";
import { rnd } from "./helpers.ts";

export type FeedStub = DurableObjectStub & AuthRpc;
export const fresh = () => env.AUTH_FEED.get(env.AUTH_FEED.idFromName(`spill-${rnd()}`)) as unknown as FeedStub;
export const sql = <T = Record<string, unknown>>(stub: DurableObjectStub, q: string, ...p: unknown[]) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...p).toArray() as T[]);
export const count = async (stub: DurableObjectStub, table: string) => Number((await sql<{ n: number }>(stub, `SELECT count(*) AS n FROM "${table}"`))[0]!.n);
export const pages = async (stub: FeedStub, from: number) => (await stub.invalidations({ from })) as AuthFeedPage[];
export const filter = async (stub: FeedStub, to: number) => (await stub.invalidations({ spill: to })) as AuthFeedSpill | null;
/**
 * `n` feed rows as the triggers write them, keys `<prefix><x>` (distinct unless `mod`), `at` given (default now);
 * `random`: keys `s:<32 random hex>`, as session ids are (no locality between neighbouring rows).
 */
export const addRows = (stub: DurableObjectStub, n: number, o: { prefix?: string; at?: number; mod?: number; random?: boolean } = {}) =>
  sql(
    stub,
    `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) INSERT INTO "${FEED_TABLE}" (k, at) SELECT ${o.random ? "'s:' || lower(hex(randomblob(16)))" : "? || (x % CAST(? AS INTEGER))"}, ? FROM c`,
    ...(o.random ? [n] : [n, o.prefix ?? `s:${rnd()}-`, o.mod ?? 2 ** 40]),
    o.at ?? Date.now(),
  );

/**
 * The prune's worst case (§3.3): a burst of random keys two retentions old fills the cap (256 folded pages, 2²⁰ spill
 * keys) and the window; the first filter read hashes every folded page's indexes (2²⁰ HMACs, once per fold in steady
 * state) and its prune drops 16 pages; a page read in the same minute warms the exact pages' row hashes (cached per
 * wake) and prunes nothing. Every later page read a minute apart is one worst-case prune call.
 */
export async function pruneWorstCase(stub: FeedStub): Promise<void> {
  const total = (SPILL_CAP_PAGES + WINDOW_PAGES) * PAGE_SIZE;
  const old = Date.now() - 2 * 3600_000;
  for (let done = 0; done < total; done += 16 * PAGE_SIZE) await addRows(stub, Math.min(16 * PAGE_SIZE, total - done), { at: old, random: true });
  expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES);
  expect(await count(stub, SPILL_TABLE)).toBe(2 ** 20);
  await filter(stub, 0);
  expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES - PRUNE_FOLDED_PER_CALL);
  await pages(stub, 0);
  expect(await count(stub, FOLDED_TABLE)).toBe(SPILL_CAP_PAGES - PRUNE_FOLDED_PER_CALL);
}

/** One statement the DO ran: its text and the rows its cursor read and wrote (`SqlStorageCursor.rowsRead`/`rowsWritten`). */
export interface Statement {
  sql: string;
  read: number;
  written: number;
}

type Exec = (this: SqlStorage, q: string, ...p: unknown[]) => SqlStorageCursor<Record<string, SqlStorageValue>>;
type Sign = SubtleCrypto["sign"];

/**
 * Test-only work counters around one call into the DO (#330): every statement its SQLite ran, with the rows read and
 * written, and every HMAC signed. The DO runs in this test's isolate (what `runInDurableObject` needs), so wrapping
 * `SqlStorage.prototype.exec` and `SubtleCrypto.prototype.sign` here sees its work; both are restored when the call
 * settles. Nothing on the production path. The call must be the only work in flight (the test's own SQL waits): the
 * wrappers are isolate-wide, so a `counted` entered while another is active throws instead of counting both calls' work.
 */
let countedActive = false;
export async function counted<T>(stub: DurableObjectStub, fn: () => Promise<T>): Promise<{ value: T; statements: Statement[]; hmacs: number }> {
  if (countedActive) throw new Error("counted: already active (the SQL and HMAC wrappers are isolate-wide; overlapping calls would count each other's work)");
  countedActive = true;
  let restore = () => {};
  try {
    const proto = await runInDurableObject(stub, (_i, state) => Object.getPrototypeOf(state.storage.sql) as { exec: Exec });
    const subtle = Object.getPrototypeOf(crypto.subtle) as { sign: Sign };
    const exec = proto.exec;
    const sign = subtle.sign;
    restore = () => {
      proto.exec = exec;
      subtle.sign = sign;
    };
    const cursors: [string, SqlStorageCursor<Record<string, SqlStorageValue>>][] = [];
    let hmacs = 0;
    proto.exec = function (q, ...p) {
      const c = exec.call(this, q, ...p);
      cursors.push([q, c]);
      return c;
    };
    subtle.sign = function (this: SubtleCrypto, alg, ...rest) {
      if ((typeof alg === "string" ? alg : alg.name).toUpperCase() === "HMAC") hmacs++;
      return sign.call(this, alg, ...rest);
    } as Sign;
    const value = await fn();
    // Read once the call settled: every cursor it consumed is final.
    return { value, hmacs, statements: cursors.map(([q, c]) => ({ sql: q, read: c.rowsRead, written: c.rowsWritten })) };
  } finally {
    restore();
    countedActive = false;
  }
}

/** The statements that name `table` (quoted, as the feed's SQL writes it). */
export const touching = (s: Statement[], table: string) => s.filter((x) => x.sql.includes(`"${table}"`));
export const sum = (s: Statement[], k: "read" | "written") => s.reduce((n, x) => n + x[k], 0);
