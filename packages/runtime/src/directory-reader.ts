// The shard catalog's reader (#218 slice 3, docs/design/catalog.md §6.1): one page of `ctx.shards.list` or of
// `GET /api/_ember/shards`, from whichever layout the reader knows.
//
// - A reader that does not know `buckets` (no layout secret: every `global` environment, and every deployed Worker
//   until the bucket-support marker of slice 6b) reads `global:main`'s legacy table as today, with today's RPC and
//   answer (K1); the call is retried inside the invocation's subrequest budget and fails with `Unavailable`.
// - A reader that knows `buckets` starts every page with the root's occupancy read, then merges the occupied buckets
//   and, while the root's `legacy` is below `retired`, the legacy table (directory-merge.ts). A root without the
//   method, or one that answers without `p` (a split with code that predates the root), sends the page to the legacy
//   table alone while it has not seen `retired`, and fails loudly after.

import { DIR_PROTOCOL, type DirLayout } from "@freecorps/ember-server";
import type { EmberEnv } from "./config.ts";
import { legacyRank, type DirAnswer, type DirOccupancyAnswer, type DirPageArgs, type DirShardRow, type LegacyDirectoryPage } from "./directory.ts";
import { attempt, LEGACY_ATTEMPT_MS, LEGACY_PAGE_MS, MERGE_BACKOFF_MS, mergePage, SourceRefused, unavailable, type CatalogRow, type MergeSource, type MergeTiming, type SourcePage, type SubrequestBudget } from "./directory-merge.ts";
import { dirStub, rootStub } from "./stubs.ts";

/** What the reader asks `global:main` (its counted stub, or the Shard itself). */
export interface LegacyReader {
  shardDirectory(kind: string, opts?: { cursor?: string | null; limit?: number; p?: number }): Promise<LegacyDirectoryPage>;
  legacyPage(o?: { after?: string | null; limit?: number; p?: number }): Promise<LegacyDirectoryPage>;
}

/**
 * @internal The reader's limits: the invocation's subrequest cap (the Paid default; the platform reports no budget, so
 * this is what the reader assumes, catalog §6.1, §14) and the legacy timings. Tests lower them.
 */
export const readerLimits: { subrequests: number; legacyAttemptMs: number; legacyPageMs: number; backoffMs: readonly number[] } = {
  subrequests: 10_000,
  legacyAttemptMs: LEGACY_ATTEMPT_MS,
  legacyPageMs: LEGACY_PAGE_MS,
  backoffMs: MERGE_BACKOFF_MS,
};

/**
 * The invocation's subrequest cap the reader budgets against (catalog §6.1, X-m6): the `EMBER_SUBREQUESTS` var when it
 * is a positive integer (set it to the Worker's `limits.subrequests` on a Paid plan that raised it, or to 50 on Free),
 * else {@link readerLimits}' default (10,000, the Paid default). The platform reports no budget, so this is declared.
 */
export function subrequestCap(env: object): number {
  const raw = (env as { EMBER_SUBREQUESTS?: unknown }).EMBER_SUBREQUESTS;
  const n = typeof raw === "string" && /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : null;
  return n ?? readerLimits.subrequests;
}

/** One kind (`ctx.shards.list`, one kind of the admin listing), or every kind by full shard name (`kinds=all`). */
export type CatalogRange = { kind: string } | { all: true };

export interface CatalogPage {
  shards: CatalogRow[];
  next: string | null;
}

const timing = (deadline: number | null): MergeTiming => ({
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  backoffMs: readerLimits.backoffMs,
  legacyAttemptMs: readerLimits.legacyAttemptMs,
  deadline,
});

const plain = (r: CatalogRow): CatalogRow => ({ shard: r.shard, kind: r.kind, key: r.key, registeredAt: r.registeredAt });
const message = (e: unknown) => String((e as Error)?.message ?? e);
/** An RPC to a method the callee's code does not have (a version split with older code). */
const missingMethod = (e: unknown) => /does not (implement|have)|is not a function|no such method|not implemented/i.test(message(e));

/** `global:main`'s legacy pages; a refusal of a retired catalog is final (`catalog-moved`), never retried. */
function legacyFetch(gm: LegacyReader, range: CatalogRange, p: number | undefined): (after: string | null, limit: number) => Promise<SourcePage<CatalogRow> & { next: string | null; legacy?: string }> {
  return async (after, limit) => {
    try {
      const page = "all" in range ? await gm.legacyPage({ after, limit, p: p ?? DIR_PROTOCOL }) : await gm.shardDirectory(range.kind, { cursor: after, limit, ...(p !== undefined ? { p } : {}) });
      return { rows: page.shards, more: page.next !== null, next: page.next, ...(page.legacy ? { legacy: page.legacy } : {}) };
    } catch (e) {
      if (/shard catalog was retired/.test(message(e))) throw new SourceRefused("catalog-moved", message(e).replace(/^ember: /, ""));
      throw e;
    }
  };
}

/**
 * One catalog page (catalog §6.1): at most `limit` rows after `after` (a key for one kind, a shard name under
 * `kinds=all`) and `next` iff a distinct row follows. `layout`: the `buckets` layout the reader knows (null: today's
 * path). Every call spends `budget`. Throws `Unavailable` (`directory`, `subrequests`, `protocol` or `catalog-moved`).
 */
export async function readCatalogPage(env: EmberEnv, layout: DirLayout | null, gm: LegacyReader, range: CatalogRange, o: { after: string | null; limit: number; budget: SubrequestBudget }): Promise<CatalogPage> {
  if (!layout) return legacyOnly(gm, range, o, undefined);
  // The deadline counts from right before the occupancy read is sent, not from its answer (DD11).
  const t0 = Date.now();
  const occ = await attempt(
    "the directory root",
    async (): Promise<DirOccupancyAnswer | null> => {
      try {
        return await (rootStub(env) as unknown as { dirOccupancy(a: unknown): Promise<DirOccupancyAnswer> }).dirOccupancy({ p: DIR_PROTOCOL, record: { layout: "buckets", n: layout.n, incarnation: layout.incarnation }, ns: "shards", ...("kind" in range ? { grp: range.kind } : {}) });
      } catch (e) {
        // A root whose code predates the read (K1): the legacy table alone, below.
        if (missingMethod(e)) return null;
        throw e;
      }
    },
    o.budget,
    timing(null),
  );
  if (occ === null || (occ.ok && typeof occ.p !== "number")) return legacyOnly(gm, range, o, DIR_PROTOCOL);
  if (!occ.ok) throw unavailable("protocol", `the directory root refused the reader (${occ.code}, ${occ.reason}): ${occ.message}`);
  const buckets = [...new Set(occ.buckets.map((x) => x[2]))].sort((a, b) => a - b);
  const withLegacy = legacyRank(occ.legacy) < legacyRank("retired");
  const sources: MergeSource<CatalogRow>[] = buckets.map((b) => ({
    name: `bucket ${b}`,
    legacy: false,
    fetch: async (after, limit) => {
      const a: DirPageArgs = { b, p: DIR_PROTOCOL, n: layout.n, incarnation: layout.incarnation, ns: "shards", range: "kind" in range ? range.kind : "", ...("all" in range ? { all: true } : {}), after, limit };
      const r = await (dirStub(env, b) as unknown as { dirPage(a: DirPageArgs): Promise<DirAnswer<{ rows: DirShardRow[]; more: boolean }>> }).dirPage(a);
      if (!r.ok) throw new SourceRefused("protocol", `bucket ${b} refused the page (${r.code}, ${r.reason}): ${r.message}`);
      return { rows: r.rows, more: r.more };
    },
  }));
  // A page whose occupancy read predates the root's `retired` keeps the legacy source for the whole page (§6.1).
  if (withLegacy) sources.push({ name: "global:main", legacy: true, fetch: legacyFetch(gm, range, DIR_PROTOCOL) });
  const page = await mergePage(sources, { limit: o.limit, after: o.after, all: "all" in range, budget: o.budget, timing: timing(withLegacy ? t0 + readerLimits.legacyPageMs : null) });
  return { shards: page.rows.map(plain), next: page.next };
}

/** The legacy table alone: today's path (no `p`), or a bucket-aware reader's fallback (with `p`, refusing `retired`). */
async function legacyOnly(gm: LegacyReader, range: CatalogRange, o: { after: string | null; limit: number; budget: SubrequestBudget }, p: number | undefined): Promise<CatalogPage> {
  // The 30 s attempt timeout only for a bucket-aware reader (§13 slice 3a, always-on item 7): today's path is unchanged.
  const page = await attempt("global:main", () => legacyFetch(gm, range, p)(o.after, o.limit), o.budget, timing(null), p !== undefined);
  // Any answer that names its phase (a reader with `p`, and every `kinds=all` page, which always sends one): a retired
  // catalog is refused, never returned as a complete page (CodeRabbit r4834972398).
  if (legacyRank(page.legacy) >= legacyRank("retired")) {
    throw unavailable("directory", "the shard catalog was retired into the buckets, and the directory root cannot serve this reader (a version split with older code); retry once every version reads the buckets");
  }
  // `global:main`'s own `next`, as is (K1): the admin listing's forward-progress check reads it.
  return { shards: page.rows.map(plain), next: page.next };
}
