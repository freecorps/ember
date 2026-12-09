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
export async function listNamespaces(request: CfRequest): Promise<Array<{ id: string; name?: string; script?: string; class?: string }>> {
  const out: Array<{ id: string; name?: string; script?: string; class?: string }> = [];
  for (let page = 1; page < 1_000; page++) {
    const r = await request<Array<{ id: string; name?: string; script?: string; class?: string }>>("GET", `/workers/durable_objects/namespaces?per_page=1000&page=${page}`);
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

/** The only buckets `emptyBucket` may touch: an R-r2 run's own replicas bucket (Gitar on #377). */
export const RR2_BUCKET = /^ember-bench-rr2-[a-z0-9]+-replicas$/;

/**
 * Empties an R2 bucket through the REST API so it can be deleted (R2 refuses to delete a bucket that holds objects,
 * and `ember destroy` sends only the bucket's DELETE: #375). Refuses, before any request, a name that is not an R-r2
 * run's replicas bucket (`RR2_BUCKET`). Deletes one object at a time at `perSecond` (the API's 1,200 requests per
 * 5 min); after each listed page, lists again from the start (deleted objects are gone from it, so no cursor is
 * needed), until a listing is empty or `deadlineMs` passes, checked before each listing and each delete; `left` is
 * what the last listing still held (null when the deadline passed before a new listing).
 */
export async function emptyBucket(
  list: CfRequest,
  del: CfDelete,
  bucket: string,
  o: { perSecond: number; deadlineMs: number; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<{ deleted: number; left: number | null }> {
  if (!RR2_BUCKET.test(bucket)) throw new Error(`refusing to empty a bucket that is not an R-r2 run's replicas bucket: ${bucket}`);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const end = now() + o.deadlineMs;
  let deleted = 0;
  let left: number | null = null;
  for (;;) {
    if (now() > end) return { deleted, left };
    const r = await list<Array<{ key: string }> | { objects?: Array<{ key: string }> }>("GET", `/r2/buckets/${bucket}/objects?per_page=1000`);
    if (!r.success) throw new Error("listing the bucket's objects failed");
    const keys = (Array.isArray(r.result) ? r.result : (r.result?.objects ?? [])).map((x) => x.key);
    left = keys.length;
    if (!keys.length) return { deleted, left: 0 };
    for (const key of keys) {
      if (now() > end) return { deleted, left };
      const d = await del("DELETE", `/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`);
      if (d.success || d.status === 404) {
        deleted++;
        left--;
      }
      await sleep(1_000 / o.perSecond);
    }
  }
}

/**
 * The one place every Cloudflare call takes its token from, at the moment of the call (Mira on #377; R-r2 run 1's
 * teardown failed on a token resolved at the run's start). `get` resolves again once the cached token is `maxAgeMs` old
 * (the wrangler OAuth token lives an hour; `wrangler auth token` refreshes it when expired), and `invalidate` drops a
 * token the API refused, so the next `get` resolves a new one.
 */
export class TokenSource {
  private cur: { token: string; at: number } | null = null;
  constructor(private readonly o: { resolve: () => string; maxAgeMs: number; now?: () => number }) {}

  get(): string {
    const now = (this.o.now ?? Date.now)();
    if (!this.cur || now - this.cur.at >= this.o.maxAgeMs) this.cur = { token: this.o.resolve(), at: now };
    return this.cur.token;
  }

  invalidate(token: string): void {
    if (this.cur?.token === token) this.cur = null;
  }
}

/**
 * A `fetch` that sends every request to the Cloudflare API with the token `tokens` holds at that moment (it replaces any
 * authorization header; a request elsewhere, such as the Worker's own URL, goes as it is): the one way R-r2 reaches
 * Cloudflare after its deploy (CfClient's and `destroy`'s `fetch`, the analytics). A 401 or
 * 403 invalidates that token and the request is sent once more with the next one: an expiry between two requests
 * costs one refused request, never the rest of the teardown.
 */
const CF_API_ORIGIN = "https://api.cloudflare.com/";

export function tokenFetch(tokens: TokenSource, base: typeof fetch): typeof fetch {
  const f = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(CF_API_ORIGIN)) return base(input, init);
    const send = (t: string) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${t}`);
      return base(input, { ...init, headers });
    };
    const t = tokens.get();
    const r = await send(t);
    if (r.status !== 401 && r.status !== 403) return r;
    tokens.invalidate(t);
    return send(tokens.get());
  };
  return f as typeof fetch;
}

/**
 * R2's operation classes, as https://developers.cloudflare.com/r2/pricing/ lists them (read 2026-12-09): class A
 * (ListBuckets, PutBucket, ListObjects, PutObject, CopyObject, the multipart writes, ListParts, the bucket config
 * writes), class B (HeadBucket, HeadObject, GetObject, UsageSummary, the bucket config reads), and free
 * (DeleteObject, DeleteBucket, AbortMultipartUpload). An action the page does not list is "unknown", never dropped.
 */
export function r2Class(action: string): "A" | "B" | "free" | "unknown" {
  if (["DeleteObject", "DeleteBucket", "AbortMultipartUpload"].includes(action)) return "free";
  if (["HeadBucket", "HeadObject", "GetObject", "UsageSummary", "GetBucketEncryption", "GetBucketLocation", "GetBucketCors", "GetBucketLifecycleConfiguration"].includes(action)) return "B";
  if (["ListBuckets", "PutBucket", "ListObjects", "PutObject", "CopyObject", "CompleteMultipartUpload", "CreateMultipartUpload", "LifecycleStorageTierTransition", "ListMultipartUploads", "UploadPart", "UploadPartCopy", "ListParts", "PutBucketEncryption", "PutBucketCors", "PutBucketLifecycleConfiguration"].includes(action)) return "A";
  return "unknown";
}

export function r2Classes(ops: Record<string, number>): { A: number; B: number; free: number; unknown: number } {
  const out = { A: 0, B: 0, free: 0, unknown: 0 };
  for (const [k, v] of Object.entries(ops)) out[r2Class(k)] += v;
  return out;
}

/** A timestamp floored to its minute, as the analytics' minute stamps are written (`…T13:41:00Z`). */
export const toMinute = (x: string | number): string => new Date(Math.floor((typeof x === "number" ? x : Date.parse(x)) / 60_000) * 60_000).toISOString().replace(".000Z", "Z");

/**
 * One window for every analytics read of a run (Mira on #377): its minutes, floored, padded a minute before `from` and
 * two after `to`; `fromMinute` is the minute `from` falls in, compared against dataset minutes through `toMinute`.
 */
export function minuteWindow(from: string | number, to: string | number): { s: string; e: string; fromMinute: string } {
  const f = typeof from === "number" ? from : Date.parse(from);
  const t = typeof to === "number" ? to : Date.parse(to);
  return { s: toMinute(f - 60_000), e: toMinute(t + 120_000), fromMinute: toMinute(f) };
}

/**
 * A GraphQL answer's account: any `errors` fails the read, even next to `data` (a partial answer must not pass for
 * complete totals), and so does an answer without the account.
 */
export function gqlAccount<T>(j: { data?: { viewer?: { accounts?: T[] } } | null; errors?: unknown }): T {
  if (Array.isArray(j.errors) && j.errors.length) throw new Error(`analytics: the answer carried errors: ${JSON.stringify(j.errors).slice(0, 300)}`);
  const a = j.data?.viewer?.accounts?.[0];
  if (!a) throw new Error("analytics: no account in the answer");
  return a;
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

/** Evidence scrub: every given secret, home paths, and any 32-hex identifier (account, namespace ids; digests are 64). */
export function scrub(s: string, secrets: string[]): string {
  return secrets
    .reduce((out, x) => (x ? out.split(x).join("<redacted>") : out), s)
    .replace(/\/Users\/[^\s"']+/g, "<path>")
    .replace(/(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/g, "<id>");
}

/** Rows written per minute, as the analytics hold them: `minute` is the minute's start (`toMinute`). */
export type MinuteRows = Array<{ minute: string; rows: number }>;

/**
 * The rows envelope's watch (D-81, after run 2's false stop): fed by the analytics' rows per minute.
 * - The drive's rate comes only from minutes that start at or after the drive's start, without the latest minute
 *   present (it may still be filling): the warm-up's minutes arriving late can never read as the drive.
 * - The lag is measured: now, less the end of the latest minute present (run 2's was ≈ 8 min, not the 3 min assumed).
 * - The projection is every row the analytics show, plus the drive's rate over the time left and the lag.
 * - Until a whole drive minute is visible the watch holds its last estimate (at first `initial`, the drive's planned
 *   budget) and never extrapolates; it stops once the projection passes `cap`.
 * - It fails closed: `maxMisses` checks in a row without analytics stop it.
 */
export class RowsWatch {
  private held: number;
  private misses = 0;
  constructor(private readonly o: { cap: number; initial: number; driveStart: number; maxMisses: number }) {
    this.held = o.initial;
  }

  check(c: { minutes: MinuteRows | null; now: number; remainingMs: number }): { projected: number; total: number | null; lagMs: number | null; driveMinutes: number; stop: string | null } {
    if (c.minutes === null) {
      this.misses++;
      const stop = this.misses >= this.o.maxMisses ? `the rows watch had no analytics for ${this.misses} checks in a row` : this.held > this.o.cap ? `projected rows written ${this.held} pass ${this.o.cap}` : null;
      return { projected: this.held, total: null, lagMs: null, driveMinutes: 0, stop };
    }
    this.misses = 0;
    const total = c.minutes.reduce((n, m) => n + m.rows, 0);
    const starts = c.minutes.map((m) => Date.parse(m.minute));
    const latest = starts.length ? Math.max(...starts) : null;
    const lagMs = latest === null ? null : Math.max(0, c.now - (latest + 60_000));
    const drive = c.minutes.filter((m) => {
      const t = Date.parse(m.minute);
      return t >= this.o.driveStart && t !== latest;
    });
    if (drive.length && lagMs !== null) {
      const rate = drive.reduce((n, m) => n + m.rows, 0) / (drive.length * 60_000);
      this.held = Math.round(total + rate * (Math.max(0, c.remainingMs) + lagMs));
    }
    const projected = Math.max(this.held, total);
    return { projected, total, lagMs, driveMinutes: drive.length, stop: projected > this.o.cap ? `projected rows written ${projected} pass ${this.o.cap}` : null };
  }
}

/**
 * The analytics have caught up with the warm-up (D-81): a minute after the one the warm-up ended in is present, so
 * the warm-up's minutes are complete and their sum is the warm-up's rows (the subscribers' alarms keep a row per
 * minute in the dataset after it).
 */
export const caughtUp = (minutes: MinuteRows | null, warmEnd: number): boolean => !!minutes && minutes.some((m) => Date.parse(m.minute) > Date.parse(toMinute(warmEnd)));

/**
 * Does the drive fit (D-81)? The warm-up's rows, the larger of the lag-settled measured figure and `bootFloor` ×
 * `targets`, plus `writes` times the worse of run 2's first write (80,885 rows) and 8 per target, with the 10 %
 * `margin` on the writes only (the warm-up is measured; the writes' cost is the uncertain part), against `limit`
 * (0.95M; the 1M hard stop stays above it). Checked after the gate; the run tears down without driving when it does
 * not fit.
 */
export function driveFits(o: { measuredWarm: number; bootFloor: number; targets: number; writes: number; margin: number; limit: number }): { warmRows: number; perWrite: number; planned: number; fits: boolean } {
  const warmRows = Math.max(o.measuredWarm, o.bootFloor * o.targets);
  const perWrite = Math.max(80_885, 8 * o.targets);
  const planned = Math.round(warmRows + o.writes * perWrite * (1 + o.margin));
  return { warmRows, perWrite, planned, fits: planned <= o.limit };
}

/**
 * The drive's end (D-81): the latencies of the writes already acknowledged are recorded first, then a stop throws.
 * A stopped run keeps its partial C2.
 */
export function endDrive<T>(o: { stopped: string | null; latencies: () => T; record: (c2: T, partial: boolean) => void }): T {
  const c2 = o.latencies();
  o.record(c2, o.stopped !== null);
  if (o.stopped) throw new Error(`budget stop: ${o.stopped}`);
  return c2;
}

/**
 * The gate before the drive (D-79): the analytics must already show at least `fraction` of the rows the warm-up is
 * known to write (targets × boot rows), or the watch would be blind; the run then stops before driving.
 */
export const analyticsSeesWarm = (rows: number | null, targets: number, bootRows: number, fraction = 0.25): boolean => rows !== null && rows >= fraction * targets * bootRows;

/**
 * Rows written so far by the given DO namespaces, from the account's analytics (`durableObjectsPeriodicGroups`, an
 * account-level dataset: no zone), from a minute before `from` to a minute after `now`. Throws when the answer holds no
 * dataset (an error, or a token without analytics access): the watch then counts a miss.
 */
export async function analyticsRowsByMinute(o: { fetch: typeof fetch; token: string; account: string; namespaceIds: string[]; from: number; now: number }): Promise<MinuteRows> {
  const w = minuteWindow(o.from, o.now - 60_000);
  const r = await o.fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      query: `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:10000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{rowsWritten} dimensions{datetimeMinute}}}}}`,
      variables: { a: o.account, s: w.s, e: w.e, n: o.namespaceIds },
    }),
  });
  const a = gqlAccount<{ durableObjectsPeriodicGroups?: Array<{ sum: { rowsWritten: number }; dimensions: { datetimeMinute: string } }> }>((await r.json()) as never);
  const g = a.durableObjectsPeriodicGroups;
  if (!Array.isArray(g)) throw new Error("analytics: no dataset in the answer");
  const by = new Map<string, number>();
  for (const x of g) {
    const m = toMinute(x.dimensions.datetimeMinute);
    by.set(m, (by.get(m) ?? 0) + x.sum.rowsWritten);
  }
  return [...by.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([minute, rows]) => ({ minute, rows }));
}

export async function analyticsRowsWritten(o: { fetch: typeof fetch; token: string; account: string; namespaceIds: string[]; from: number; now: number }): Promise<number> {
  return (await analyticsRowsByMinute(o)).reduce((n, m) => n + m.rows, 0);
}

/** How a run ended: `stopped` by its own budget or rows stop (`budget stop: …`), `failed` on any other error. */
export type Outcome = "ok" | "failed" | "stopped";
export const outcomeOf = (e: unknown): Outcome => (/^budget stop\b/.test(e instanceof Error ? e.message : String(e)) ? "stopped" : "failed");

/**
 * A remote run's lifecycle (Mira on #377): `run`, then on every way out of it (success, a budget or rows stop, any
 * error) the teardown, tried once more after `retryDelay` when it did not verify clean, then the usage read. The
 * usage read runs whatever the run's outcome, since a run that stopped or failed is the one whose cost matters most,
 * and in its own try/catch, so a failed read never hides the run's own error or turns its exit code to 0. Neither a
 * throwing teardown nor a throwing usage read escapes: each is recorded.
 */
export async function runLifecycle<U>(o: {
  run: () => Promise<void>;
  teardown: () => Promise<boolean>;
  retryDelay: () => Promise<void>;
  usage: () => Promise<U>;
  log: (line: string) => void;
}): Promise<{ outcome: Outcome; error: string | null; teardownClean: boolean; usage: U | { error: string }; exitCode: 0 | 1 }> {
  let outcome: Outcome = "ok";
  let error: string | null = null;
  try {
    await o.run();
  } catch (e) {
    outcome = outcomeOf(e);
    error = e instanceof Error ? e.message : String(e);
    o.log(`run ${outcome}: ${error}`);
  }
  const down = () =>
    o.teardown().catch((e: unknown) => {
      o.log(`teardown failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    });
  let teardownClean = await down();
  if (!teardownClean) {
    o.log("teardown not verified clean: trying again");
    await o.retryDelay();
    teardownClean = await down();
    if (!teardownClean) o.log("teardown still not clean: run `teardown`");
  }
  let usage: U | { error: string };
  try {
    usage = await o.usage();
  } catch (e) {
    usage = { error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
    o.log(`usage read failed: ${usage.error}`);
  }
  return { outcome, error, teardownClean, usage, exitCode: outcome === "ok" && teardownClean ? 0 : 1 };
}

/**
 * A SIGINT's mark on the evidence (Mira on #377): the first outcome and error recorded stand (a budget stop or an
 * error before the interrupt is what ended the run); the interrupt is recorded apart, and becomes the outcome only when
 * none was recorded yet.
 */
export function markInterrupted(ev: { outcome?: unknown; error?: unknown; interrupted?: boolean }): void {
  ev.interrupted = true;
  if (ev.outcome === undefined) {
    ev.outcome = "stopped";
    ev.error = "SIGINT";
  }
}
