// Pure helpers of R-r2 (replicated-rr2.ts), kept apart so `replicated-rr2-lib.test.ts` checks them without an account
// or a Miniflare: the latency pairs and their bounds, the percentiles, the paginated account listings and the rows
// envelope's projection.

/** Nearest-rank percentile, null for no sample. */
export function pct(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

/** One successful read of a target: the value it held, and when the poll action that read it began and ended. */
export type Read = { n: number; start: number; end: number };

/**
 * A target's reads, kept compactly: the first read holding each value, with the start of the successful read before it
 * (the latest read known not to hold it, since values only grow).
 */
export class TargetReads {
  private readonly first = new Map<number, { start: number; end: number; prevStart: number | null }>();
  private lastStart: number | null = null;

  add(r: Read): void {
    if (!this.first.has(r.n)) this.first.set(r.n, { start: r.start, end: r.end, prevStart: this.lastStart });
    this.lastStart = r.start;
  }

  /**
   * The first read holding `n` or a later value: its end (the upper bound of the visibility time) and the start of the
   * read before it (the lower bound: that read did not hold it), or null when no read held it.
   */
  firstHolding(n: number): { end: number; prevStart: number | null } | null {
    let best: { start: number; end: number; prevStart: number | null } | null = null;
    for (const [v, at] of this.first) if (v >= n && (best === null || at.start < best.start)) best = at;
    return best ? { end: best.end, prevStart: best.prevStart } : null;
  }
}

export type Ack = { n: number; at: number };

/**
 * Every (target, write) pair: `upper` is the end of the first read holding the write less its acknowledgement (C2 is
 * judged on it), `lower` the start of the read before it less the acknowledgement (clamped at 0), `poll` the gap
 * between the two (what the poll period and the action's own duration add). A pair no read held is a miss.
 */
export function pairLatencies(acks: Ack[], targets: TargetReads[]): { upper: number[]; lower: number[]; poll: number[]; missed: number } {
  const upper: number[] = [];
  const lower: number[] = [];
  const poll: number[] = [];
  let missed = 0;
  for (const a of acks) {
    for (const t of targets) {
      const r = t.firstHolding(a.n);
      if (!r) {
        missed++;
        continue;
      }
      upper.push(Math.max(0, r.end - a.at));
      const lo = r.prevStart === null ? 0 : Math.max(0, r.prevStart - a.at);
      lower.push(lo);
      poll.push(Math.max(0, r.end - a.at) - lo);
    }
  }
  return { upper, lower, poll, missed };
}

/** A subscriber's latencies: the arrival of the first result holding each write (or a later one), less its ack. */
export function subscriberLatencies(acks: Ack[], subs: Array<Map<number, number>>): { lat: number[]; missed: number } {
  const lat: number[] = [];
  let missed = 0;
  for (const a of acks) {
    for (const m of subs) {
      let best: number | null = null;
      for (const [v, at] of m) if (v >= a.n && (best === null || at < best)) best = at;
      if (best === null) missed++;
      else lat.push(Math.max(0, best - a.at));
    }
  }
  return { lat, missed };
}

export const summary = (xs: number[]) => ({ p50: pct(xs, 50), p99: pct(xs, 99), max: xs.length ? Math.max(...xs) : null });

/** The subset of `CfClient.request` the listings need. */
export type CfRequest = <T>(method: string, path: string) => Promise<{ success: boolean; result?: T; resultInfo?: { page?: number; total_pages?: number; cursor?: string } & Record<string, unknown> }>;

/**
 * Every R2 bucket name of the account, following the API's cursor (gotcha 1: the first page alone would let a teardown
 * check miss a bucket on a later page and report a clean account). Throws on a failed page rather than under-count.
 */
export async function listBuckets(request: CfRequest): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 1_000; page++) {
    const r = await request<{ buckets?: Array<{ name: string }> }>("GET", `/r2/buckets?per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!r.success) throw new Error("listing the account's R2 buckets failed");
    names.push(...(r.result?.buckets ?? []).map((b) => b.name));
    const next = r.resultInfo?.cursor;
    if (!next || next === cursor || !(r.result?.buckets ?? []).length) return names;
    cursor = next;
  }
  throw new Error("listing the account's R2 buckets did not end");
}

/** Every Worker script name of the account (one unpaginated list); throws on a failure. */
export async function listWorkers(request: CfRequest): Promise<string[]> {
  const r = await request<Array<{ id: string }>>("GET", "/workers/scripts");
  if (!r.success) throw new Error("listing the account's Workers failed");
  return (r.result ?? []).map((w) => w.id);
}

/** Every Durable Object namespace of the account (`page`/`total_pages`); throws on a failed page. */
export async function listNamespaces(request: CfRequest): Promise<Array<{ id: string; name?: string; script?: string }>> {
  const out: Array<{ id: string; name?: string; script?: string }> = [];
  for (let page = 1; page < 1_000; page++) {
    const r = await request<Array<{ id: string; name?: string; script?: string }>>("GET", `/workers/durable_objects/namespaces?per_page=1000&page=${page}`);
    if (!r.success) throw new Error("listing the account's Durable Object namespaces failed");
    out.push(...(r.result ?? []));
    if (!(r.result ?? []).length || page >= (r.resultInfo?.total_pages ?? 1)) return out;
  }
  throw new Error("listing the account's Durable Object namespaces did not end");
}

/**
 * The rows envelope's projection (the bench envelope, ≤ ≈ 1M rows written): the rows written so far by every target
 * (the sampled mean times their number) plus `global:main`'s, and the same extrapolated to the drive's planned end at
 * the rate since the drive began. The drive stops once the projection passes the envelope.
 */
export function projectRows(o: { sample: number[]; targets: number; source: number; atDriveStart: number; elapsedMs: number; plannedMs: number }): { now: number; projected: number } {
  const mean = o.sample.length ? o.sample.reduce((a, b) => a + b, 0) / o.sample.length : 0;
  const now = Math.round(mean * o.targets + o.source);
  const rate = o.elapsedMs > 0 ? Math.max(0, now - o.atDriveStart) / o.elapsedMs : 0;
  return { now, projected: Math.round(now + rate * Math.max(0, o.plannedMs - o.elapsedMs)) };
}

/** Evenly spaced sample of `k` indices in [0, n). */
export function sampleIndices(n: number, k: number): number[] {
  if (k >= n) return Array.from({ length: n }, (_, i) => i);
  return Array.from({ length: k }, (_, i) => Math.floor((i * n) / k));
}

/**
 * One C1 sample: `global:main`'s rows written by a single `rates` write and its publish turn, measured between two
 * quiescent reads, and the group's delta count before and after it. A turn that merged (§4.3 step 5: past MAX_DELTAS
 * the oldest deltas become one) or wrote a snapshot leaves fewer deltas than one more: its rows are the merge's too.
 */
export type C1Sample = { rows: number; deltasBefore: number; deltasAfter: number };
export const merged = (s: C1Sample) => s.deltasAfter <= s.deltasBefore;

/**
 * C1's second half and E1 (rows written per write do not depend on the number of targets): the plain turns (no merge)
 * at 0 targets and at the full count must all write the same rows; turns that merged are reported apart (their extra
 * is the merge's, bounded by MAX_DELTAS, and lands on a turn decided by the delta count, not by the targets). With no
 * plain turn on either side the comparison is undecided (null), never a pass.
 */
export function c1Rows(before: C1Sample[], after: C1Sample[]): { plainBefore: number[]; plainAfter: number[]; mergeBefore: number[]; mergeAfter: number[]; equal: boolean | null } {
  const plainBefore = before.filter((s) => !merged(s)).map((s) => s.rows);
  const plainAfter = after.filter((s) => !merged(s)).map((s) => s.rows);
  const mergeBefore = before.filter(merged).map((s) => s.rows);
  const mergeAfter = after.filter(merged).map((s) => s.rows);
  const all = [...plainBefore, ...plainAfter];
  const equal = !plainBefore.length || !plainAfter.length ? null : all.every((x) => x === all[0]);
  return { plainBefore, plainAfter, mergeBefore, mergeAfter, equal };
}

/** The subset of `CfClient.request` that sends no body (DELETE). */
export type CfDelete = (method: string, path: string) => Promise<{ success: boolean; status: number }>;

/**
 * Empties an R2 bucket through the REST API so it can be deleted (R2 refuses to delete a bucket that holds objects,
 * and `ember destroy` sends only the bucket's DELETE: the pull layout's bucket always holds the head and its objects).
 * Deletes one object at a time at `perSecond` (the API's 1,200 requests per 5 min), re-listing after each page and
 * after failures, until the listing is empty or `deadlineMs` passes; `left` is what the last listing still held.
 */
export async function emptyBucket(
  list: CfRequest,
  del: CfDelete,
  bucket: string,
  o: { perSecond: number; deadlineMs: number; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<{ deleted: number; left: number }> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const end = now() + o.deadlineMs;
  let deleted = 0;
  for (;;) {
    const r = await list<Array<{ key: string }> | { objects?: Array<{ key: string }> }>("GET", `/r2/buckets/${bucket}/objects?per_page=1000`);
    if (!r.success) throw new Error("listing the bucket's objects failed");
    const keys = (Array.isArray(r.result) ? r.result : (r.result?.objects ?? [])).map((x) => x.key);
    if (!keys.length) return { deleted, left: 0 };
    if (now() > end) return { deleted, left: keys.length };
    for (const key of keys) {
      if (now() > end) break;
      const d = await del("DELETE", `/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`);
      if (d.success || d.status === 404) deleted++;
      await sleep(1_000 / o.perSecond);
    }
  }
}

/** Every queue name of the account (`page`/`total_pages`); throws on a failed page. */
export async function listQueues(request: CfRequest): Promise<string[]> {
  const out: string[] = [];
  for (let page = 1; page < 1_000; page++) {
    const r = await request<Array<{ queue_name: string }>>("GET", `/queues?per_page=100&page=${page}`);
    if (!r.success) throw new Error("listing the account's queues failed");
    out.push(...(r.result ?? []).map((q) => q.queue_name));
    if (!(r.result ?? []).length || page >= (r.resultInfo?.total_pages ?? 1)) return out;
  }
  throw new Error("listing the account's queues did not end");
}

/**
 * Rows written by sampled objects since a base reading, across instance restarts: `inspect`'s counter belongs to the
 * object's instance, and an object idle for a minute or two is evicted on Cloudflare, so a counter below its last
 * reading is a new instance, every row of which is new. Reading the same values twice adds nothing.
 */
export class RowsGrowth {
  private last: number[] | null = null;
  private acc: number[] = [];

  start(base: number[]): void {
    this.last = [...base];
    this.acc = base.map(() => 0);
  }

  /** The growth of each object since `start` (all 0 before it). */
  read(now: number[]): number[] {
    const last = this.last;
    if (!last) return now.map(() => 0);
    now.forEach((x, i) => {
      this.acc[i]! += x >= last[i]! ? x - last[i]! : x;
      last[i] = x;
    });
    return [...this.acc];
  }
}

/**
 * One target's read inside a poll action, placed on the client's clock without trusting the server's: the action
 * reports its own duration `d` and the read's start and end offsets `s`, `e` from its own start. The action began no
 * earlier than the client sent it and ended no later than its answer arrived, so the read started at or after
 * `sent + s` and ended at or before `received − (d − e)`, whatever the clocks' skew. A bound per read, not per action
 * (R-r2's first run used the action's end for all 500 reads, so up to ≈ 30 s of the action counted as latency).
 */
export function readWindow(sent: number, received: number, d: number, s: number, e: number): { start: number; end: number } {
  const start = sent + Math.max(0, s);
  const end = Math.max(start, received - Math.max(0, d - e));
  return { start, end };
}

/**
 * Runs `fn` with `token`; when it throws, once more with a freshly resolved token. The cached wrangler OAuth token
 * lives an hour: R-r2's first run resolved one with ≈ 19 min left, and every API call of its teardown failed.
 */
export async function withFreshToken<T>(token: string, resolve: () => string, fn: (token: string) => Promise<T>): Promise<T> {
  try {
    return await fn(token);
  } catch {
    return await fn(resolve());
  }
}

/** Evidence scrub: every given secret, home paths, and any 32-hex identifier (account, namespace ids; digests are 64). */
export function scrub(s: string, secrets: string[]): string {
  return secrets
    .reduce((out, x) => (x ? out.split(x).join("<redacted>") : out), s)
    .replace(/\/Users\/[^\s"']+/g, "<path>")
    .replace(/(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/g, "<id>");
}
