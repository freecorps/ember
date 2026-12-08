// The bucketed shard catalog's page merge (#218 slice 3, docs/design/catalog.md §6.1): a k-way merge of the occupied
// buckets (plus, until retirement, `global:main`'s legacy table) into one page with today's rows, order and `next`
// rule. Pure: the sources are functions, the clock and the sleep are passed in, so model E (a property test,
// test/directory-model/e.test.ts) runs it in Node and the runtime (directory-reader.ts) runs it over RPC.
//
// - Order: code points (SQLite `BINARY` over UTF-8, `compareCodePoints`). One kind, or kinds listed one at a time,
//   use the `(kind, key)` tuple; `kinds=all` uses the full name `kind + ":" + key` (CR4: the tuple disagrees with it
//   across buckets, `org2:z` < `org:a` by name).
// - Duplicates (the dual read: a row in a bucket and in the legacy table) are merged on the full identity (kind AND
//   key), keeping the earliest `registeredAt`, before `next` is decided.
// - Each call (first attempt, refill, retry) is a Durable Object RPC and spends one of the invocation's 1,000 (the
//   platform's cap, measured in docs/spikes/remote/catalog-r18.md), and none is made that would leave fewer than 2
//   unspent (DD3): the page then fails with `reason: "subrequests"` (the reason's name predates R18). Up to 3 attempts per
//   call (backoff 50, 200 ms), then the page fails with `reason: "directory"`: never a partial page.
// - A legacy call times out after 30 s per attempt, and a page that merges the legacy source fails once 5 minutes
//   passed since its occupancy read was sent (CR5, DD11); a late reply is discarded, never merged.

import { compareCodePoints, EmberError, type UnavailableData, type UnavailableReason } from "@freecorps/ember-server";

/** A catalog row as every source answers it. */
export interface CatalogRow {
  shard: string;
  kind: string;
  key: string;
  registeredAt: number;
}

/** One source page: rows in the merge's order after the cursor, and whether more follow. */
export interface SourcePage<R extends CatalogRow> {
  rows: R[];
  more: boolean;
}

export interface MergeSource<R extends CatalogRow> {
  /** For messages: `bucket 3`, `global:main`. */
  name: string;
  /** The legacy table: `m = L + 1`, the attempt timeout and the page deadline. */
  legacy: boolean;
  /** A page after `after` (exclusive; null: from the start), at most `limit` rows. Throws on failure. */
  fetch(after: string | null, limit: number): Promise<SourcePage<R>>;
}

/**
 * The platform's cap on Durable Object RPCs per invocation (catalog §6.1, §14; measured in
 * docs/spikes/remote/catalog-r18.md): the 1,001st fails with "Too many API requests by single Worker invocation", and so
 * does every later one. It is separate from the Worker's `limits.subrequests` (Free 50, Paid 10,000), which counts
 * `fetch` calls and does not move it. The catalog reader makes no `fetch`.
 */
export const DO_RPC_CAP = 1_000;

/** Durable Object RPCs kept unspent for the caller (DD3): enough to record a failure and schedule a continuation. */
export const RPC_RESERVE = 2;

/**
 * An invocation's Durable Object RPC budget against {@link DO_RPC_CAP} (catalog §6.1, X-m6): the cap and what was
 * spent. The runtime counts every shard RPC an action invocation makes through it (the queue consumer's claim and
 * settle included); the reader takes one per call and refuses a call that would leave fewer than {@link RPC_RESERVE}
 * unspent.
 */
export class RpcBudget {
  constructor(
    readonly cap: number,
    public spent = 0,
  ) {}
  /** Spends one RPC, or returns false (nothing spent) when that would leave fewer than the reserve. */
  take(): boolean {
    if (this.cap - this.spent - 1 < RPC_RESERVE) return false;
    this.spent++;
    return true;
  }
}

/** The reader's time limits (§6.1): retries' backoff, the legacy attempt timeout and the page deadline. */
export interface MergeTiming {
  now(): number;
  sleep(ms: number): Promise<void>;
  backoffMs: readonly number[];
  legacyAttemptMs: number;
  /** Absolute time the page fails at when it merges the legacy source (its occupancy read's send + 5 min); null: none. */
  deadline: number | null;
}

export const MERGE_ATTEMPTS = 3;
export const MERGE_BACKOFF_MS: readonly number[] = [50, 200];
export const LEGACY_ATTEMPT_MS = 30_000;
export const LEGACY_PAGE_MS = 5 * 60_000;
/** The most source calls in flight at once (§6.1). */
export const MERGE_IN_FLIGHT = 32;

/** The `Unavailable` a failed page throws (`ctx.shards`; the admin endpoint answers 503 `directory_unavailable`). */
export function unavailable(reason: UnavailableReason, message: string): EmberError {
  return new EmberError("Unavailable", `ember: ${message}`, { reason } satisfies UnavailableData);
}

/** A source's answer that retrying cannot change (a refusal): the page fails at once with `reason`. */
export class SourceRefused extends Error {
  override readonly name = "SourceRefused";
  constructor(
    readonly reason: UnavailableReason,
    message: string,
  ) {
    super(message);
  }
}

/**
 * An `Unavailable` thrown here, or by a source over Durable Object RPC (workerd rebuilds a plain Error named
 * `EmberError` with `code`, `data` and `remote: true`): a refusal, never retried. Returned as an `EmberError`.
 */
function unavailableOf(e: unknown): EmberError | null {
  if (e instanceof EmberError) return e.code === "Unavailable" ? e : null;
  const x = e as { name?: unknown; code?: unknown; remote?: unknown; data?: { reason?: unknown } | null; message?: unknown } | null;
  if (x?.name !== "EmberError" || x.remote !== true || x.code !== "Unavailable") return null;
  const reason = x.data?.reason;
  return new EmberError("Unavailable", String(x.message), { reason: (typeof reason === "string" ? reason : "directory") as UnavailableReason } satisfies UnavailableData);
}

/**
 * One call with its retries (§6.1): each attempt takes one RPC of the budget first (none taken: `subrequests`), a legacy attempt
 * races its 30 s timeout, and on a page with a deadline (it merges the legacy source) no call starts and no reply is
 * used after it. After the last attempt: `directory`.
 */
export async function attempt<T>(name: string, call: () => Promise<T>, budget: RpcBudget, t: MergeTiming, legacy = false): Promise<T> {
  let last: unknown;
  for (let i = 0; i < MERGE_ATTEMPTS; i++) {
    if (i > 0) await t.sleep(t.backoffMs[i - 1] ?? t.backoffMs.at(-1) ?? 0);
    if (t.deadline !== null && t.now() >= t.deadline) throw unavailable("directory", `the shard catalog page passed its deadline reading ${name}; retry`);
    if (!budget.take()) throw unavailable("subrequests", `the shard catalog page needs more Durable Object calls than this invocation has left (${budget.spent} of ${budget.cap} spent, ${RPC_RESERVE} kept); list a smaller page or continue in another invocation`);
    try {
      const out = await (legacy ? withTimeout(call(), t.legacyAttemptMs, name) : call());
      // A reply after the page's deadline is never merged (CR5, DD11): the page fails.
      if (t.deadline !== null && t.now() >= t.deadline) throw unavailable("directory", `${name} answered after the shard catalog page's deadline; retry`);
      return out;
    } catch (e) {
      if (e instanceof SourceRefused) throw unavailable(e.reason, e.message);
      const refused = unavailableOf(e);
      if (refused) throw refused;
      last = e;
    }
  }
  throw unavailable("directory", `${name} could not be read after ${MERGE_ATTEMPTS} attempts (${String((last as Error)?.message ?? last).slice(0, 300)}); retry`);
}

/** `p`, or a rejection naming `name` once `ms` passed (the timer cleared either way). */
export function withTimeout<T>(p: Promise<T>, ms: number, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} did not answer within ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** The merge's order: the full shard name under `kinds=all` (CR4), else the `(kind, key)` tuple. */
export function orderOf(all: boolean): (a: CatalogRow, b: CatalogRow) => number {
  return all ? (a, b) => compareCodePoints(`${a.kind}:${a.key}`, `${b.kind}:${b.key}`) : (a, b) => compareCodePoints(a.kind, b.kind) || compareCodePoints(a.key, b.key);
}

/** A bucket's `m` (§6.1): `min(L + 1, ⌈λ + 3√λ⌉ + 1)` with `λ = L / k`; the legacy source takes `L + 1`. */
export function sourceLimit(legacy: boolean, limit: number, k: number): number {
  if (legacy || k <= 0) return limit + 1;
  const lambda = limit / k;
  return Math.min(limit + 1, Math.ceil(lambda + 3 * Math.sqrt(lambda)) + 1);
}

export interface MergeOptions {
  /** L: the page size. */
  limit: number;
  /** The cursor (exclusive): a key for one kind, a full shard name under `kinds=all`. */
  after: string | null;
  /** `kinds=all`: the full-name order and full-name cursors. */
  all: boolean;
  budget: RpcBudget;
  timing: MergeTiming;
  /** @internal Tests: each source's `m` (model E forces refills with 1), and the heap's order (the seeded CR4 bug). */
  test?: { limit?: (s: number) => number; order?: (a: CatalogRow, b: CatalogRow) => number };
}

/**
 * One page of the merge (§6.1): every row of every source after `after`, in order, duplicates merged, at most
 * `limit` distinct rows, and `next` (the last row's cursor) iff a distinct row follows. A source refills from its own
 * last row before it is queued again, and only while the page is undecided. Throws `Unavailable` (`directory` or
 * `subrequests`) instead of a partial page.
 */
export async function mergePage<R extends CatalogRow>(sources: readonly MergeSource<R>[], o: MergeOptions): Promise<{ rows: R[]; next: string | null }> {
  const ord = o.test?.order ?? orderOf(o.all);
  const id = (a: CatalogRow, b: CatalogRow) => a.kind === b.kind && a.key === b.key;
  const cursorOf = (r: CatalogRow) => (o.all ? `${r.kind}:${r.key}` : r.key);
  const k = sources.filter((s) => !s.legacy).length;
  const m = (i: number) => o.test?.limit?.(i) ?? sourceLimit(sources[i]!.legacy, o.limit, k);
  const fetch = (i: number, after: string | null) => attempt(sources[i]!.name, () => sources[i]!.fetch(after, m(i)), o.budget, o.timing, sources[i]!.legacy);

  // First pages, at most 32 in flight; every slot takes its RPC from the budget before its call (attempt).
  const buf: R[][] = new Array(sources.length);
  const more: boolean[] = new Array(sources.length).fill(false);
  let next = 0;
  let failed: unknown = null;
  const lane = async () => {
    for (let i = next++; i < sources.length && failed === null; i = next++) {
      try {
        const p = await fetch(i, o.after);
        buf[i] = p.rows.slice();
        more[i] = p.more && p.rows.length > 0;
      } catch (e) {
        failed ??= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MERGE_IN_FLIGHT, sources.length) }, lane));
  if (failed !== null) throw failed;

  const heap = new SourceHeap((a, b) => ord(buf[a]![0]!, buf[b]![0]!));
  for (let i = 0; i < sources.length; i++) if (buf[i]!.length) heap.push(i);
  const out: R[] = [];
  for (;;) {
    const s = heap.pop();
    if (s === undefined) return { rows: out, next: null };
    const r = buf[s]!.shift()!;
    const last = out.at(-1);
    const dup = last !== undefined && id(r, last);
    // A distinct row after a full page decides `next`: the page ends here, before any refill, since no source's next
    // row can change it (#318: the legacy source, fetched at m = L + 1, can drain on exactly this row).
    if (!dup && out.length === o.limit) return { rows: out, next: cursorOf(last!) };
    if (!buf[s]!.length && more[s]) {
      // Refill from this source's own last row, never from the page's (§6.1).
      const p = await fetch(s, cursorOf(r));
      buf[s] = p.rows.slice();
      more[s] = p.more && p.rows.length > 0;
    }
    if (buf[s]!.length) heap.push(s);
    if (dup) {
      if (r.registeredAt < last.registeredAt) out[out.length - 1] = { ...last, registeredAt: r.registeredAt };
      continue;
    }
    out.push(r);
  }
}

/** A binary min-heap of source indexes, ordered by their buffers' heads (re-read on each comparison). */
class SourceHeap {
  private readonly a: number[] = [];
  constructor(private readonly less: (x: number, y: number) => number) {}
  push(x: number): void {
    const a = this.a;
    a.push(x);
    for (let i = a.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (this.less(a[i]!, a[p]!) >= 0) break;
      [a[i], a[p]] = [a[p]!, a[i]!];
      i = p;
    }
  }
  pop(): number | undefined {
    const a = this.a;
    if (!a.length) return undefined;
    const top = a[0]!;
    const end = a.pop()!;
    if (a.length) {
      a[0] = end;
      for (let i = 0; ; ) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.less(a[l]!, a[m]!) < 0) m = l;
        if (r < a.length && this.less(a[r]!, a[m]!) < 0) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m]!, a[i]!];
        i = m;
      }
    }
    return top;
  }
}
