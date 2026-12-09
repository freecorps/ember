// The shard catalog's reader (#218 slice 3, docs/design/catalog.md §6.1): one page of `ctx.shards.list` or of
// `GET /api/_ember/shards`, from whichever layout the reader knows.
//
// - A reader that does not know `buckets` (no layout secret: every `global` environment, and every deployed Worker
//   until the bucket-support marker of slice 6b) reads `global:main`'s legacy table as today, with today's RPC and
//   answer (K1); the call is retried inside the invocation's Durable Object RPC budget and fails with `Unavailable`.
// - A reader that knows `buckets` starts every page with the root's occupancy read, then merges the occupied buckets
//   (directory-merge.ts). The legacy table is never read in that layout: an environment moves to it only through the
//   CLI's migration, which copies and verifies the legacy rows before registrations reopen (D-53, D-56).

import { DIR_PROTOCOL, type DirLayout } from "@freecorps/ember-server";
import type { EmberEnv } from "./config.ts";
import type { DirAnswer, DirOccupancyAnswer, DirPageArgs, DirReportFields, DirShardRow, LegacyDirectoryPage } from "./directory.ts";
import { attempt, DO_RPC_CAP, MERGE_BACKOFF_MS, mergePage, SourceRefused, unavailable, type CatalogRow, type MergeSource, type MergeTiming, RpcBudget } from "./directory-merge.ts";
import { dirStub, rootStub } from "./stubs.ts";

/** What the reader asks `global:main` (its counted stub, or the Shard itself). */
export interface LegacyReader {
  shardDirectory(kind: string, opts?: { cursor?: string | null; limit?: number }): Promise<LegacyDirectoryPage>;
  legacyPage(o?: { after?: string | null; limit?: number; p?: number }): Promise<LegacyDirectoryPage>;
}

/**
 * @internal The reader's limits: the invocation's Durable Object RPC cap ({@link DO_RPC_CAP}, measured, catalog §6.1,
 * §14) and the retries' backoff. Tests lower them. `standIn`, tests only: the runtime refuses an action's RPC past
 * `rpcs` with the platform's own error, as Cloudflare does past its cap (Miniflare enforces none), so a test can
 * exhaust a small budget the way a real invocation exhausts the real one.
 */
export const readerLimits: { rpcs: number; standIn: boolean; backoffMs: readonly number[] } = {
  rpcs: DO_RPC_CAP,
  standIn: false,
  backoffMs: MERGE_BACKOFF_MS,
};

/**
 * A new invocation's RPC budget (catalog §6.1, X-m6): the platform's cap, not configurable. The platform reports no
 * remaining budget, so the runtime counts the calls it makes itself.
 */
export const invocationBudget = (): RpcBudget => new RpcBudget(readerLimits.rpcs);

/** One kind (`ctx.shards.list`, one kind of the admin listing), or every kind by full shard name (`kinds=all`). */
export type CatalogRange = { kind: string } | { all: true };

/** A row with its last applied report (`fields=report`, catalog §6.2; slice 7a′1). */
export type ReportRow = CatalogRow & DirReportFields;

export interface CatalogPage {
  shards: CatalogRow[] | ReportRow[];
  next: string | null;
  /** The root reported an unacknowledged loss (catalog §4.4): only when the read asked for `losses` (the admin listing). */
  lossy?: true;
}

/**
 * The Free CPU fallback (catalog §2, W18, D-41): R18 measured one page at N = 32 at 10.4 ms of CPU (p90 12.5 ms), above
 * Free's 10 ms, so on a Free or unknown plan a page is at most 200 rows and each source is asked for at most 16. The
 * output and cursors are the merge's (more refills, same rows). The plan cannot be read with the CLI's token (R18): a
 * Worker learns a Paid plan only from `EMBER_WORKERS_PLAN = "paid"`, the plain var `ember deploy` writes from ember.json's
 * `directory.paidPlan` on every deploy (absent or anything else: Free); `buckets` pages only (#351, 4b2-1).
 */
export const FREE_PAGE_MAX = 200;
export const FREE_SOURCE_MAX = 16;
export const WORKERS_PLAN_VAR = "EMBER_WORKERS_PLAN";

const timing = (): MergeTiming => ({ sleep: (ms) => new Promise((r) => setTimeout(r, ms)), backoffMs: readerLimits.backoffMs });

const plain = (r: CatalogRow): CatalogRow => ({ shard: r.shard, kind: r.kind, key: r.key, registeredAt: r.registeredAt });
/**
 * A row with its report fields (`fields=report`): the bucket's last applied report, null for each field it never got.
 * The `global` layout's legacy table holds no report: every field is null there (its reports are the registry's).
 */
const withReport = (r: CatalogRow & Partial<DirReportFields>): ReportRow => ({ ...plain(r), schemaVersion: r.schemaVersion ?? null, dbSize: r.dbSize ?? null, lastWrite: r.lastWrite ?? null, reportedAt: r.reportedAt ?? null });
const message = (e: unknown) => String((e as Error)?.message ?? e);

/**
 * One catalog page (catalog §6.1): at most `limit` rows after `after` (a key for one kind, a shard name under
 * `kinds=all`) and `next` iff a distinct row follows. `layout`: the `buckets` layout the reader knows (null: today's
 * path). Every call spends `budget`. Throws `Unavailable` (`directory`, `subrequests`, `protocol` or `catalog-moved`).
 */
export async function readCatalogPage(env: EmberEnv, layout: DirLayout | null, gm: LegacyReader, range: CatalogRange, o: { after: string | null; limit: number; budget: RpcBudget; losses?: boolean; report?: boolean }): Promise<CatalogPage> {
  if (!layout) {
    const page = await legacyOnly(gm, range, o);
    return o.report ? { ...page, shards: page.shards.map(withReport) } : page;
  }
  const occ = await attempt(
    "the directory root",
    () => (rootStub(env) as unknown as { dirOccupancy(a: unknown): Promise<DirOccupancyAnswer> }).dirOccupancy({ p: DIR_PROTOCOL, record: { layout: "buckets", n: layout.n, incarnation: layout.incarnation }, ns: "shards", ...("kind" in range ? { grp: range.kind } : {}), ...(o.losses ? { losses: true } : {}) }),
    o.budget,
    timing(),
  );
  if (!occ.ok) throw unavailable("protocol", `the directory root refused the reader (${occ.code}, ${occ.reason}): ${occ.message}`);
  const buckets = [...new Set(occ.buckets.map((x) => x[2]))].sort((a, b) => a - b);
  const sources: MergeSource<CatalogRow>[] = buckets.map((b) => ({
    name: `bucket ${b}`,
    fetch: async (after, limit) => {
      const a: DirPageArgs = { b, p: DIR_PROTOCOL, n: layout.n, incarnation: layout.incarnation, ns: "shards", range: "kind" in range ? range.kind : "", ...("all" in range ? { all: true } : {}), ...(o.report ? { report: true } : {}), after, limit };
      const r = await (dirStub(env, b) as unknown as { dirPage(a: DirPageArgs): Promise<DirAnswer<{ rows: DirShardRow[]; more: boolean }>> }).dirPage(a);
      if (!r.ok) throw new SourceRefused("protocol", `bucket ${b} refused the page (${r.code}, ${r.reason}): ${r.message}`);
      return { rows: r.rows, more: r.more };
    },
  }));
  const cap = (env as unknown as Record<string, unknown>)[WORKERS_PLAN_VAR] === "paid" ? { limit: o.limit } : { limit: Math.min(o.limit, FREE_PAGE_MAX), sourceMax: FREE_SOURCE_MAX };
  const page = await mergePage(sources, { ...cap, after: o.after, all: "all" in range, budget: o.budget, timing: timing() });
  return { shards: page.rows.map(o.report ? withReport : plain), next: page.next, ...(o.losses && occ.lossy ? { lossy: true as const } : {}) };
}

/**
 * The legacy table alone (today's path): one kind through `shardDirectory`, every kind through `legacyPage` (which
 * takes the caller's protocol). A refusal of a moved catalog (`catalog-moved`, W5, once 4b2′'s `open` writes the
 * marker) is final, never retried.
 */
async function legacyOnly(gm: LegacyReader, range: CatalogRange, o: { after: string | null; limit: number; budget: RpcBudget }): Promise<CatalogPage> {
  const page = await attempt(
    "global:main",
    async () => {
      try {
        return "all" in range ? await gm.legacyPage({ after: o.after, limit: o.limit, p: DIR_PROTOCOL }) : await gm.shardDirectory(range.kind, { cursor: o.after, limit: o.limit });
      } catch (e) {
        if (/shard catalog (moved into|was retired into) the bucketed directory/.test(message(e))) throw new SourceRefused("catalog-moved", message(e).replace(/^ember: /, ""));
        throw e;
      }
    },
    o.budget,
    timing(),
  );
  // `global:main`'s own `next`, as is (K1): the admin listing's forward-progress check reads it.
  return { shards: page.shards.map(plain), next: page.next };
}
