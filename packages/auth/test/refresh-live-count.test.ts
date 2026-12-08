/**
 * #217 slice b2: the cost of `"auto"`'s bounded live count (docs/design/auth-refresh.md §2.6, D-b21), in workerd over
 * the Auth DO's own SQLite: `count(*)` over `session(expiresAt)` with `LIMIT 150 · reconfirmAfter`, every row live.
 *
 * What it protects is that the count stays bounded, asserted on the work done, never on the clock (#314: a wall-clock
 * budget over a median failed under parallel load): the query plan is a covering scan of the index, and the count
 * reads at most its limit of rows, whatever the table holds beyond it (the workerd cursor's `rowsRead`, what Cloudflare
 * bills). The time is logged: measured on the dev laptop, 12.96M entries (150 · 24 h) in 271–288 ms, 1.296M in 27 ms
 * (≈ 45M entries/s; the note's first estimate, ≈ 0.2 s, came from `node:sqlite`), each run timed outside the object
 * (time does not advance inside a synchronous DO step) less the fastest empty round trip. It also logs the index
 * build over the same table.
 *
 * The suite runs it at 1/10 of the limit (1.296M rows); the full limit runs with `EMBER_FEED_COUNT_ROWS=12960000`
 * (about 1.5 GB of SQLite, ≈ 100 s to load: once, by hand, under the heavy lock), where the time is also asserted
 * against 350 ms per 12.96M entries plus 50 ms (a run with nothing else on the machine).
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tableSpecs } from "../src/ddl.ts";
import { liveSessions, SESSION_EXPIRY_INDEX } from "../src/refresh/feed.ts";
import { rnd } from "./helpers.ts";

const FULL = 150 * 86_400;
const BY_HAND = Number(env.EMBER_FEED_COUNT_ROWS) > 0;
const ROWS = BY_HAND ? Number(env.EMBER_FEED_COUNT_ROWS) : FULL / 10;
const BUDGET_MS = (350 * ROWS) / FULL + 50;
const CHUNK = 500_000;

type Options = Parameters<typeof liveSessions>[1];
const optionsOf = (o: unknown) => (o as { inner: { options: Options } }).inner.options;

describe("the bounded live count (D-b21)", () => {
  it(`reads at most its limit of index entries (${ROWS} rows), through the covering index`, { timeout: 30 * 60_000 }, async () => {
    const stub = env.AUTH_FEED.get(env.AUTH_FEED.idFromName(`count-${rnd()}`));
    const now = Date.now();
    const live = new Date(now + 7 * 86_400_000).toISOString();
    await runInDurableObject(stub, (o, state) => {
      const spec = tableSpecs(optionsOf(o)).find((t) => t.key === "user")!;
      state.storage.sql.exec(`INSERT INTO "${spec.name}" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('u', 'U', 'u@x', 0, ?, ?)`, live, live);
    });
    for (let from = 0; from < ROWS; from += CHUNK) {
      await runInDurableObject(stub, (o, state) => {
        const s = tableSpecs(optionsOf(o)).find((t) => t.key === "session")!.name;
        // Distinct expiries, all live, as sessions slid at different times.
        state.storage.sql.exec(
          `WITH RECURSIVE c(x) AS (SELECT ? UNION ALL SELECT x + 1 FROM c WHERE x < ?)
           INSERT INTO "${s}" ("id", "token", "userId", "expiresAt", "createdAt", "updatedAt")
           SELECT 's' || x, 't' || x, 'u', strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || (x % 86400) || ' seconds'), ?, ? FROM c`,
          from + 1,
          Math.min(from + CHUNK, ROWS),
          live,
          live,
          live,
        );
      });
    }
    const plan = await runInDurableObject(stub, (o, state) => {
      const s = tableSpecs(optionsOf(o)).find((t) => t.key === "session")!.name;
      return state.storage.sql.exec(`EXPLAIN QUERY PLAN SELECT 1 FROM "${s}" WHERE "expiresAt" > ? LIMIT ?`, new Date(now).toISOString(), ROWS).toArray();
    });
    expect(JSON.stringify(plan)).toContain(`COVERING INDEX ${SESSION_EXPIRY_INDEX}`);

    // The count's own cursor (`liveSessions` runs one statement): its `rowsRead` is the work done.
    const counted = (sql: SqlStorage, o: unknown, limit: number) => {
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const spy = { exec: (q: string, ...p: unknown[]) => (cursors.push(sql.exec(q, ...p)), cursors.at(-1)!) } as unknown as SqlStorage;
      const n = liveSessions(spy, optionsOf(o), now, limit);
      expect(cursors).toHaveLength(1);
      return { n, rowsRead: cursors[0]!.rowsRead };
    };
    // Bounded by its limit, not by the table: half the rows, then all of them, then a limit past them.
    for (const limit of [Math.floor(ROWS / 2), ROWS, ROWS + 1000]) {
      const r = await runInDurableObject(stub, (o, state) => counted(state.storage.sql, o, limit));
      expect(r.n).toBe(Math.min(limit, ROWS));
      // One entry per counted row, and the row of the count itself: never a row more.
      expect(r.rowsRead, `rows read with LIMIT ${limit}`).toBeLessThanOrEqual(Math.min(limit, ROWS) + 1);
    }

    const timed = async (fn: (o: unknown, state: DurableObjectState) => number) => {
      const t0 = Date.now();
      const n = await runInDurableObject(stub, fn);
      return { n, ms: Date.now() - t0 };
    };
    const raw: number[] = [];
    let base = Infinity;
    for (let i = 0; i < 3; i++) {
      base = Math.min(base, (await timed(() => 0)).ms);
      const r = await timed((o, state) => liveSessions(state.storage.sql, optionsOf(o), now, ROWS));
      expect(r.n).toBe(ROWS);
      raw.push(r.ms);
    }
    const runs = raw.map((ms) => Math.max(0, ms - base));
    const median = [...runs].sort((a, b) => a - b)[1]!;
    console.log(`live count: ${ROWS} entries, runs ${runs.join(", ")} ms (median ${median}), round trip ${base} ms, budget ${Math.round(BUDGET_MS)} ms`);
    // Wall clock only in the by-hand run at full size: the suite's bound is the work above (#314).
    if (BY_HAND) expect(median).toBeLessThanOrEqual(BUDGET_MS);

    // The index build an install pays over an existing table (the first install, every off → on), logged (review n4).
    const build = await timed((_o, state) => {
      const ddl = String(state.storage.sql.exec(`SELECT sql FROM sqlite_master WHERE name = ?`, SESSION_EXPIRY_INDEX).one().sql);
      state.storage.sql.exec(`DROP INDEX "${SESSION_EXPIRY_INDEX}"`);
      state.storage.sql.exec(ddl);
      return 0;
    });
    console.log(`index build: ${ROWS} sessions in ${Math.max(0, build.ms - base)} ms`);
  });
});
