// The archive cron's resumable fan-out (#218 slice 3b, docs/design/catalog.md §9.6, W8, CR7, DD3, EE16): the page
// size each continuation lists, learned per install because the component cannot read the invocation's subrequest
// budget. Pure: component.ts keeps the state in its `fanout` row and applies these steps in its mutations.

/** The first page and the ceiling: `ctx.shards.list`'s largest `limit`. */
export const FANOUT_MAX_PAGE = 1000;
/** `bad` when nothing ran out: one above the largest page. */
export const FANOUT_NO_BAD = FANOUT_MAX_PAGE + 1;
/** The watchdog continuation each page schedules before it lists (far longer than a page takes). */
export const FANOUT_WATCHDOG_MS = 5 * 60_000;
/** How often a run doubles `bad` to probe for more room (EE16). */
export const FANOUT_PROBE_MS = 7 * 86_400_000;

/** `page`: the next page's size; `good`: the largest that fitted (0: none known); `bad`: the smallest that ran out. */
export interface PageSize {
  page: number;
  good: number;
  bad: number;
}

const mid = (s: { good: number; bad: number }) => s.good + Math.floor((s.bad - s.good) / 2);

/**
 * A page that ran out of subrequests (the reader's `reason: "subrequests"`, the platform's error, or an attempt found
 * open, §9.6 step 3): `bad = min(bad, page)`, a stale `good ≥ page` is dropped, and the next page is the midpoint when a
 * fitting size is known, else half.
 */
export function afterBudgetFailure(s: PageSize): PageSize {
  const bad = Math.min(s.bad, s.page);
  const good = s.good >= s.page ? 0 : s.good;
  return { good, bad, page: good > 0 ? mid({ good, bad }) : Math.max(1, Math.floor(s.page / 2)) };
}

/** A page that fitted (step 4): `good = max(good, page)`, and the next page grows to the midpoint while a gap is left. */
export function afterSuccess(s: PageSize): PageSize {
  const good = Math.max(s.good, s.page);
  const bad = Math.max(s.bad, good + 1);
  return { good, bad, page: bad - good > 1 ? mid({ good, bad }) : good };
}

/** The weekly probe (EE16): `bad` doubles, capped at {@link FANOUT_NO_BAD}. */
export const probed = (s: PageSize): PageSize => ({ ...s, bad: Math.min(FANOUT_NO_BAD, Math.max(s.bad * 2, s.good + 1)) });

/**
 * Whether `e` is a budget failure: the reader's `Unavailable` with `reason: "subrequests"`, or one of the platform's
 * per-invocation caps. Measured on Cloudflare (docs/spikes/remote/catalog-r18.md): the fetch limit throws "Too many
 * subrequests by single Worker invocation", and the separate Durable Object RPC cap (1,000 on Paid) throws "Too many API
 * requests by single Worker invocation".
 */
export function isBudgetError(e: unknown): boolean {
  const x = e as { code?: unknown; data?: { reason?: unknown } | null; message?: unknown } | null;
  if (x?.code === "Unavailable" && x.data?.reason === "subrequests") return true;
  return /too many (subrequests|api requests)/i.test(String(x?.message ?? e));
}
