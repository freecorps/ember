// Regression gate of docs/design/e2ee.md §11.2 PR 2: without `.e2ee()`, exactly the same schema hash and DDL as
// before `.e2ee()` existed. The expected values (schema-fingerprints.json) were computed on `main` (ec94618e).
// PR 8 of e2ee re-recorded two manifest hashes on purpose: `email` and `components/agent` got `messages.sealed`
// (`v.optional(v.any())`, in `_json`); their DDL (classic, compact 2 and 3) is unchanged. Its second fix round
// re-recorded `components/agent` (hash and DDL) on purpose: `messages.sealedAt` (`v.optional(v.number())`) and the
// index `by_thread_seal`; the migration from the previous schema is additive (addColumn + createIndex). Its fourth
// fix round re-recorded it again: `messages.unsealable` (`v.optional(v.literal("too-large"))`, a TEXT column); the
// migration from the previous schema is one `addColumn unsealable`. Its fifth fix round re-recorded only the hash:
// `messages.unsealable` widened to `"too-large" | "files"` (same column, DDL unchanged; the plan is one `noop`).
// The #203 follow-ups re-recorded only its hash again: `threads.sealResume` (`v.optional(v.object({ order }))`, in
// `_json`: DDL unchanged, the plan is one `noop`).
// PR #207 re-recorded `components/audit` (hash and DDL) on purpose: `purges` and `scrubLocks` tables (with `by_key`
// index) for archive purge-generation fencing and per-archive scrub leases; the migration is additive (createTable).
// #218 (slice 3) re-recorded `components/audit` (hash and DDL) on purpose: the `fanout` table (one row, no index)
// keeps the resumable cron fan-out's position and learned page size; the migration is additive (createTable).
// #247 (slice 5) re-recorded `examples/files-auth-jobs` (hash and DDL) on purpose: `uploads.by_status` is a due index
// (no DDL), `uploads` has the aggregate `count_by_status`, and the table `uploadTotals` is new.
// #248 (slice 1b) re-recorded it (hash and DDL) on purpose: the table `inviteLinks` and its two indexes are new; the
// other tables' manifests and DDL are byte-identical, in the same order.
// #239 (slice 1) re-recorded only the hash of `components/workpool`: `work.convex` and `work.delayed`, optional objects in
// `_json` that only items of the `/convex` entry have (DDL unchanged, the plan is `noop`s; the way back too, while no row
// has them: packages/workpool/test/rollback.test.ts).
// #239 (slice 2) re-recorded `components/migrations` (hash and DDL) on purpose: the optional fields `chain` (in `_json`)
// and `paused` (a column), which only migrations of `/convex` have; the migration from the previous schema is one
// `addColumn paused`, and every other field and both indexes are as they were (`packages/migrations/test/rollback.test.ts`).
// #637 re-recorded `components/agent` (hash and DDL) on purpose: the table `toolSteps` (no index) is new, one `createTable`,
// and `messages` is as it was in 0.11.2, so that a shard opens there again (`component-rollback.test.ts`).
// #1079 re-recorded `email` (hash and DDL) on purpose: the table `sensitive` and its three indexes are new, one `createTable`,
// and every other table is as it was, so that a shard opens in a release before it (`component-rollback.test.ts`).
// #261 re-recorded `components/audit` (hash and DDL) on purpose: the table `held` (one row, no index) is new, one `createTable`,
// and every other table is as it was, so that a shard opens in a release before it (`component-rollback.test.ts`).
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fingerprint, schemas, type Fingerprint } from "./schema-fingerprints.ts";

const FILE = new URL("./schema-fingerprints.json", import.meta.url);

describe("schemas without .e2ee()", () => {
  it("keep their manifest hash and DDL (classic, compact 2 and 3)", async () => {
    const all = await schemas();
    const now: Record<string, Fingerprint> = {};
    for (const [name, s] of Object.entries(all)) {
      expect(s.manifest.tables).toSatisfy((t: Record<string, { e2ee?: unknown }>) => Object.values(t).every((x) => x.e2ee === undefined));
      now[name] = fingerprint(s);
    }
    if (process.env.EMBER_UPDATE_FINGERPRINTS === "1") writeFileSync(FILE, JSON.stringify(now, null, 2) + "\n");
    const expected = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, Fingerprint>;
    expect(Object.keys(now).sort()).toEqual(Object.keys(expected).sort());
    expect(now).toEqual(expected);
  }, 60_000);
});
