// `.replicated()` tables pulled by their targets (#220 slice 2, docs/design/replicated-snapshots.md §6): the target's
// side of the pull layout. The Shard builds a `Puller` with the `EMBER_REPLICAS` binding and `EMBER_REPLICAS_LAYOUT`
// (#220 slice 3, D-73), in a shard whose kind receives a replicated table (never `global:main`); it acts only on a head
// that carries the layout marker, so during `ember replicas migrate` (before its commit) targets keep today's push.
//
// - **When** (§6.1, D-r7, D-55): the first request after the object starts, then at most once per `staleness`, on a
//   request (RPC, WebSocket message, app alarm); and from an alarm while a live subscription reads a replicated table.
//   One check at a time (single-flight); a request waits for it up to `waitMs` after it began, then runs on its copy.
// - **The head** (D-r8): per isolate, a memo by the time of its R2 read with a single-flight, in front of the Cache API
//   (`cacheApiLayer`, per colo, by read time too, `Expires` rounded up: R-r1); failing R2 reads are paced per isolate
//   (gotcha 10). Immutable objects go through the same cache by key.
// - **The decision** (§6.2, `decide`), then the fetch with SHA-256 checks, then one applier call per catch-up (the
//   switch and the deltas past it, coalesced, D-r9/D-r10), re-validated inside its transaction (`ReplicaPull`).
// - **Failures** (§6.5): the copy is kept; the next check comes after `min(staleness, backoff)`, backoff 1 s → 60 s. A switch that the applier
//   refused, or in which the object was killed, is not tried again by every check, and an operator sees the shard (`pull-failures.ts`, #812).

import { coalesceReplicaRows, EmberError, readReplicaPull, REPLICATED_SOURCE, sha256Hex, type ReplicaApplyResult, type ReplicaPull, type ReplicaRow, type ReplicaSnapshotRow, type ReplicatedGroup, type SqlDriver } from "@freecorps/ember-server";
import type { PullContext, PullFailures } from "./pull-failures.ts";
import { chainFrom, decodeObjectSized, HEAD_KEY, parseHead, type DeltaRef, type Head, type HeadGroup, type Lineage, type ObjectLine, type ObjectRef, type ReplicaBucket } from "./replicated-publish.ts";

/** A check at most once per this, on a request or the live-subscription alarm (§6.1; 25 s keeps §6.7's 2 s of slack). */
export const STALENESS_MS = 25_000;
/** A head is never older than this plus its read's latency, whichever layer served it (D-r8). */
export const HEAD_TTL_MS = 3_000;
/** How long a request waits for the check it triggered or joined, from the check's start (D-r7). */
export const WAIT_MS = 250;
export const PULL_BACKOFF_MIN_MS = 1_000;
export const PULL_BACKOFF_MAX_MS = 60_000;
/** One applier call holds at most this many decoded bytes of deltas (plus the snapshot, which the cap bounds, §6.3). */
export const ATOMIC_BYTES = 32 * 1024 * 1024;

const backoff = (failures: number) => Math.min(PULL_BACKOFF_MAX_MS, PULL_BACKOFF_MIN_MS * 2 ** Math.max(0, failures - 1));
const sameTl = (a: Lineage, b: Lineage) => a[0] === b[0] && a[1] === b[1];

// ------------------------------------------------------------------------------------------------ the head

/**
 * The Cache API layer (D-r8): per colo, the head by the time of its R2 read and the immutable objects by key. An
 * optimisation, never needed for correctness (I-r4).
 */
export interface HeadCacheLayer {
  /** The cached head (`text` null: R2 had none) and the time of the R2 read behind it; null: no entry. */
  getHead(): Promise<{ text: string | null; readAt: number } | null>;
  /** Stores the head read from R2 at `readAt`, expiring at `readAt + ttlMs`. */
  putHead(text: string | null, readAt: number, ttlMs: number): Promise<void>;
  getObject(key: string): Promise<ArrayBuffer | null>;
  putObject(key: string, body: ArrayBuffer): Promise<void>;
  /** Drops an object entry that failed its SHA-256 (never served again). */
  deleteObject(key: string): Promise<void>;
}

/**
 * The host of every cache key (never fetched): the one place to change it. The scope in the path keeps deployments
 * apart (`replicasCacheKeys`).
 */
export const REPLICAS_CACHE_ORIGIN = "https://ember-replicas.invalid";

/**
 * The Cache API keys of a deployment's replicated tables: `<origin>/<scope>/head.json` for the head and
 * `<origin>/<scope>/o/<object key>` for an immutable object, the scope and the object key URI-encoded.
 */
export function replicasCacheKeys(scope: string): { head: string; object: (key: string) => string } {
  const base = `${REPLICAS_CACHE_ORIGIN}/${encodeURIComponent(scope)}`;
  return { head: `${base}/head.json`, object: (key) => `${base}/o/${encodeURIComponent(key)}` };
}
const READ_AT = "x-ember-read-at";
const NO_HEAD = "x-ember-no-head";
/** Immutable objects (a boot id in every key, §4.2) stay in the colo's cache this long. */
const OBJECT_MAX_AGE_S = 86_400;

/**
 * D-r8 over `caches.default` (R-r1, docs/spikes/remote/replicated-rr1.md: shared by a namespace's Durable Objects in one
 * colo, never across colos). The head's entry carries the exact time of the R2 read behind it, and `Expires` is that
 * time + `headTtl` **rounded up** to the next second (HTTP dates have no milliseconds; truncating made entries live
 * 2–3 s and cost R-r1 an extra GET in 3 of 30 colo-rounds), so the reader's check of the read time, not `Expires`,
 * bounds the head's age. `scope` is unique to this deployment's Shard namespace (`replicasCacheScope`), so no other app
 * in the colo shares an entry.
 */
export function cacheApiLayer(cache: Cache, scope: string): HeadCacheLayer {
  const keys = replicasCacheKeys(scope);
  const headKey = new Request(keys.head);
  const objectKey = (key: string) => new Request(keys.object(key));
  return {
    async getHead() {
      const hit = await cache.match(headKey);
      const readAt = Number(hit?.headers.get(READ_AT));
      if (!hit || !Number.isFinite(readAt)) return null;
      return { text: hit.headers.get(NO_HEAD) ? null : await hit.text(), readAt };
    },
    async putHead(text, readAt, ttlMs) {
      const expires = new Date(Math.ceil((readAt + ttlMs) / 1000) * 1000).toUTCString();
      const headers: Record<string, string> = { "content-type": "application/json", expires, [READ_AT]: String(readAt) };
      if (text === null) headers[NO_HEAD] = "1";
      await cache.put(headKey, new Response(text ?? "", { headers }));
    },
    async getObject(key) {
      const hit = await cache.match(objectKey(key));
      return hit ? hit.arrayBuffer() : null;
    },
    async putObject(key, body) {
      await cache.put(objectKey(key), new Response(body, { headers: { "cache-control": `public, max-age=${OBJECT_MAX_AGE_S}, immutable` } }));
    },
    async deleteObject(key) {
      await cache.delete(objectKey(key));
    },
  };
}

export interface HeadRead {
  head: Head | null;
  /** When the R2 read behind it started: the head is no older than that. */
  readAt: number;
  /** Read from R2 by this isolate during the asking check (begun at or after its start), never a memo or cache hit. */
  uncached: boolean;
}

/** A head GET slower than this fails (§6.5 "fails or times out"), and frees the isolate's shared read (review A2). */
export const HEAD_GET_TIMEOUT_MS = 5_000;
/** An object GET (a delta, a snapshot chunk) slower than this fails the check. */
export const OBJECT_GET_TIMEOUT_MS = 30_000;

/** `p`, or a rejection after `ms` (the timer cleared either way). */
export async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`replicated tables: ${what} timed out after ${ms} ms`)), ms)))]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type Flight = { head: Head | null; readAt: number; r2: boolean };
type Decoded = { lines: ObjectLine[]; bytes: number };

/**
 * A read that one Durable Object began and others of its isolate wait for. An object that is reset (`ctx.abort()`, as
 * `ember restore` does) runs no continuation, no timer and no `finally` any more, so `p` may never settle and nobody
 * clears its place: whoever joins waits by a timer of its own (`joined`), until `lostAt` (real time). A reader that is
 * alive has always settled `p` by then, as each of its steps has its own timeout. `next`: once this one was lost, the
 * read made instead, for those whose timers fire later than all of it.
 */
type Shared<T> = { p: Promise<T>; lostAt: number; next?: Shared<T> };
const LOST = Symbol("lost");
/** What a shared read may take past the timeouts of its steps (parsing, inflating, hashing) before it counts as lost. */
export const LOST_SLACK_MS = 1_000;

/** Another object's read: its outcome, or `LOST` once it can only be of an object that is gone. */
async function joined<T>(s: Shared<T>): Promise<T | typeof LOST> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([s.p, new Promise<typeof LOST>((r) => (timer = setTimeout(() => r(LOST), Math.max(0, s.lostAt - Date.now()))))]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The switches to one snapshot that run now: `at`, the last step of any of them (real time). */
type Window = { key: string; n: number; share: Map<string, Decoded>; at: number; done: Promise<void>; release: () => void };

/**
 * The head and the objects as one isolate sees them: the memo, one shared read (the cache lookup and the R2 GET behind
 * it), the pacing of a failing R2 (gotcha 10), objects shared per key while in flight, and one switch at a time. No
 * object waits for another without a bound of its own (`Shared`, `exclusive`).
 */
export class HeadSource {
  private memo: Flight | null = null;
  private inflight: Shared<Flight> | null = null;
  private failures = 0;
  private retryAt = 0;
  private lastError: unknown = null;
  private readonly objects = new Map<string, Shared<Decoded | null>>();
  private window: Window | null = null;
  /** R2 GETs of the head this isolate made (C4's counter). */
  gets = 0;
  /** Heads the cache layer served this isolate. */
  cacheHits = 0;
  /** R2 GETs of objects this isolate made, by key. */
  readonly objectGets = new Map<string, number>();
  /** The most switches this isolate ran at once (all to one snapshot, review A3). */
  maxSwitching = 0;

  constructor(
    readonly bucket: ReplicaBucket,
    readonly cache: HeadCacheLayer | null = null,
    readonly timeouts: { head: number; object: number } = { head: HEAD_GET_TIMEOUT_MS, object: OBJECT_GET_TIMEOUT_MS },
  ) {}

  /**
   * The head for a check that began at `t0`: one no older than `ttl` (the memo, then the cache layer, then R2), or with
   * `fresh` one read from R2 at or after `t0`. **`uncached` only for an R2 read begun at or after `t0`** (review A1): a
   * memo hit from an earlier read (another check's, up to `ttl` old) and a Cache API hit are cached reads, so a lower
   * gen they show is re-read before it is adopted, and a head below the copy counts no split (§6.2). One call makes at
   * most one head GET: the read it waited for is taken whatever its age (a slow GET lands older than `ttl`, its age
   * counted from before the GET), except a joined read begun before `t0` when `fresh` asks for one of this check.
   */
  async read(now: () => number, ttl: number, t0: number, fresh = false): Promise<HeadRead> {
    const usable = (f: Flight) => (fresh ? f.r2 && f.readAt >= t0 : now() - f.readAt < ttl);
    const out = (f: Flight): HeadRead => ({ head: f.head, readAt: f.readAt, uncached: f.r2 && f.readAt >= t0 });
    // A switch of an object that is gone keeps no decoded snapshot in the isolate.
    this.dropLostWindow();
    for (;;) {
      if (this.memo && usable(this.memo)) return out(this.memo);
      const running = this.inflight;
      if (running) {
        const f = await joined(running);
        if (f !== LOST) {
          if (!fresh || usable(f)) return out(f);
          // The first to notice reads; the others join its read, or find it in the memo.
        } else if (this.inflight === running) this.inflight = null;
        continue;
      }
      const viaCache = !fresh && !!this.cache;
      // A failing R2 is read again at most once per backoff, by one of this isolate's targets.
      if (!viaCache && now() < this.retryAt) throw this.lastError;
      const p: Promise<Flight> = (viaCache ? this.fromCacheOrR2(now, ttl) : this.fromR2(now, ttl)).finally(() => {
        if (this.inflight?.p === p) this.inflight = null;
      });
      this.inflight = { p, lostAt: Date.now() + 2 * this.timeouts.head + LOST_SLACK_MS };
      // This call's own read (begun at or after `t0`): taken as it is, never read again in this call.
      return out(await p);
    }
  }

  /** The colo's entry when fresh and not older than the memo (D-r8, R-r1), else R2: one shared read either way (N3). */
  private async fromCacheOrR2(now: () => number, ttl: number): Promise<Flight> {
    const c = await withTimeout(this.cache!.getHead(), this.timeouts.head, "the head's cache lookup").catch(() => null);
    // The entry's own read time decides, never `Expires`; an entry older than what this isolate holds never replaces it.
    if (c && now() - c.readAt < ttl && (!this.memo || c.readAt >= this.memo.readAt)) {
      let head: Head | null = null;
      try {
        head = c.text === null ? null : parseHead(c.text);
      } catch {
        return this.fromR2(now, ttl); // a corrupt entry: R2
      }
      this.memo = { head, readAt: c.readAt, r2: false };
      this.cacheHits++;
      return this.memo;
    }
    if (now() < this.retryAt) throw this.lastError;
    return this.fromR2(now, ttl);
  }

  private async fromR2(now: () => number, ttl: number): Promise<Flight> {
    const readAt = now();
    this.gets++;
    let text: string | null;
    let head: Head | null;
    try {
      text = await withTimeout(
        (async () => {
          const o = await this.bucket.get(HEAD_KEY);
          return o ? await o.text() : null;
        })(),
        this.timeouts.head,
        "the head's GET",
      );
      // Parsed inside: a corrupt head is a failed read, paced like one (review A10).
      head = text === null ? null : parseHead(text);
    } catch (e) {
      this.failures++;
      this.lastError = e;
      this.retryAt = readAt + backoff(this.failures);
      throw e;
    }
    this.failures = 0;
    const f: Flight = { head, readAt, r2: true };
    if (!this.memo || this.memo.readAt <= readAt) this.memo = f;
    // Off the single-flight: the readers waiting on this read do not wait for the cache's put too.
    if (this.cache) void this.cache.putHead(text, readAt, ttl).catch(() => undefined);
    return f;
  }

  /**
   * An immutable object, decoded and checked against its SHA-256 (null: missing from R2), shared by the isolate's
   * targets while in flight: one GET and one decoded copy per key (review A3; the lines are read-only). The cache
   * layer first; a cached copy that fails the check is deleted and read again from R2 in the same call, never served
   * again (A9); only a copy that passed it is put in the cache. `fresh`: R2 only (the check after a missing object).
   * `step`, in a switch: called as each read it waits for begins, one of its own after another object's was lost too.
   */
  async object(ref: ObjectRef, fresh = false, step?: () => void): Promise<Decoded | null> {
    const k = objectSlot(ref, fresh);
    let lost: Shared<Decoded | null> | undefined;
    for (let running = this.objects.get(k); running; running = running.next) {
      step?.();
      const o = await joined(running);
      if (o !== LOST) return o;
      lost = running;
    }
    step?.();
    const p: Promise<Decoded | null> = this.loadObject(ref, fresh).finally(() => {
      if (this.objects.get(k)?.p === p) this.objects.delete(k);
    });
    const mine: Shared<Decoded | null> = { p, lostAt: Date.now() + this.objectBound };
    if (lost) lost.next = mine;
    this.objects.set(k, mine);
    return await p;
  }

  /** The longest a live object takes for one object of R2: the cache's lookup, its delete, the GET, the decoding. */
  private get objectBound(): number {
    return 2 * this.timeouts.head + this.timeouts.object + LOST_SLACK_MS;
  }

  /** How long a window lasts with no step: past the bound of a read, so a switch that waited for a lost one keeps it. */
  private get windowBound(): number {
    return this.objectBound + LOST_SLACK_MS;
  }

  private async loadObject(ref: ObjectRef, fresh: boolean): Promise<Decoded | null> {
    const hit = this.cache && !fresh ? await withTimeout(this.cache.getObject(ref.key), this.timeouts.head, `the cache lookup of ${ref.key}`).catch(() => null) : null;
    if (hit) {
      try {
        return await decodeObjectSized(hit, ref.sha256);
      } catch {
        await withTimeout(this.cache!.deleteObject(ref.key), this.timeouts.head, `the cache delete of ${ref.key}`).catch(() => undefined);
      }
    }
    this.objectGets.set(ref.key, (this.objectGets.get(ref.key) ?? 0) + 1);
    const body = await withTimeout(
      (async () => {
        const o = await this.bucket.get(ref.key);
        return o ? await o.arrayBuffer() : null;
      })(),
      this.timeouts.object,
      `the GET of ${ref.key}`,
    );
    if (!body) return null;
    let decoded: Decoded;
    try {
      decoded = await decodeObjectSized(body, ref.sha256);
    } catch (e) {
      throw new MissingObject(`replicated tables: ${ref.key} is unreadable (${e instanceof Error ? e.message : String(e)})`);
    }
    if (this.cache) void this.cache.putObject(ref.key, body).catch(() => undefined);
    return decoded;
  }

  /**
   * Runs a switch (a catch-up carrying the snapshot `key`) while no switch to another snapshot runs in this isolate
   * (review A3). Switches to the same snapshot run together and share its decoded chunks (`share`, kept until the last
   * of them ends), so an isolate holds at most one decoded snapshot (≤ the cap, D-r11) whatever the number of its
   * targets switching, and fetches each chunk once per window.
   *
   * A switch whose object was reset never leaves the window. So `fn` says when it moves on (`step`), and a window in
   * which nobody did for longer than one object's read can take is given to whoever waits. A switch that was only slow
   * goes on and ends as it would: two decoded snapshots for that while, and the applier re-validates each plan.
   */
  async exclusive<T>(key: string, fn: (share: Map<string, Decoded>, step: () => void) => Promise<T>): Promise<T> {
    for (;;) {
      this.dropLostWindow();
      const other = this.window;
      if (!other || other.key === key) break;
      await joined({ p: other.done, lostAt: other.at + this.windowBound });
    }
    if (!this.window) {
      let release!: () => void;
      const done = new Promise<void>((r) => (release = r));
      this.window = { key, n: 0, share: new Map(), at: Date.now(), done, release };
    }
    const w = this.window;
    const step = () => void (w.at = Date.now());
    step();
    w.n++;
    this.maxSwitching = Math.max(this.maxSwitching, w.n);
    try {
      return await fn(w.share, step);
    } finally {
      if (--w.n === 0) {
        if (this.window === w) this.window = null;
        w.release();
      }
    }
  }

  private dropLostWindow(): void {
    const w = this.window;
    if (!w || Date.now() < w.at + this.windowBound) return;
    this.window = null;
    w.release();
  }
}

/** Where a read of an object is shared: apart for `fresh`, which takes no cached copy. */
const objectSlot = (ref: ObjectRef, fresh: boolean): string => `${fresh ? "r2" : "any"}\0${ref.key}`;

class MissingObject extends Error {}

let isolateHeads: { binding: object; source: HeadSource } | null = null;

/** The isolate's head source for its `EMBER_REPLICAS` binding (one per Worker, so one per isolate). */
export function headSourceFor(binding: ReplicaBucket, wrap?: (b: ReplicaBucket) => ReplicaBucket, cache: () => HeadCacheLayer | null = () => null, timeouts?: { head: number; object: number }): HeadSource {
  if (isolateHeads?.binding !== binding) isolateHeads = { binding, source: new HeadSource(wrap ? wrap(binding) : binding, cache(), timeouts) };
  return isolateHeads.source;
}

/** @internal Tests: forget the isolate's head source (its memo, counters and wrapped bucket). */
export function resetPullHeads(): void {
  isolateHeads = null;
}

// ------------------------------------------------------------------------------------------------ the decision

/** What a target holds: the lineage and group of its copy and its mark (`readReplicaPull`), or null (no copy). */
export type Held = { tl: Lineage; g: string; seq: number };

export type PullPlan =
  /** Nothing to do: no head, an unmarked head (D-73), no entry for this group (another version, §8.1), current. */
  | { kind: "wait" | "current" }
  /** A head of this lineage below the mark: stale (`split`: read uncached, which only a split history explains, §5.1). */
  | { kind: "stale"; split: boolean }
  /** A cached head of a lower `gen`: re-read the head uncached once, then act on what R2 says. */
  | { kind: "reread" }
  | { kind: "apply"; tl: Lineage; g: string; snapshot: HeadGroup["snap"] | null; deltas: DeltaRef[]; from: number; to: number };


/** The decision table of §6.2 for the group `g` this target's manifest computes. */
export function decide(read: HeadRead, held: Held | null, g: string): PullPlan {
  const h = read.head;
  const e = h?.groups[g];
  // D-73: a head without the layout marker is a migration's, not committed yet (push still serves this target).
  if (!h || !e || h.layout !== "pull") return { kind: "wait" };
  const own = !!held && sameTl(held.tl, h.tl);
  // R2 is authoritative for lineages; a cache is not: a cached head of a lower gen is stale, an uncached one is adopted.
  if (held && !own && !read.uncached && h.tl[0] < held.tl[0]) return { kind: "reread" };
  if (own && held.g === g) {
    if (held.seq === e.seq) return { kind: "current" };
    // Heads never move back within a lineage (I-r3): ahead means a later delivery, not a reason to act.
    if (held.seq > e.seq) return { kind: "stale", split: read.uncached };
    const deltas = chainFrom(e, held.seq);
    if (deltas) return { kind: "apply", tl: h.tl, g, snapshot: null, deltas, from: held.seq, to: e.seq };
    // A hole above the mark (a head the publisher never writes, I2): only a snapshot above the mark could move the copy
    // forward; one at or below it would move it back, whatever the head's source. Nothing to apply.
    if (e.snap.seq <= held.seq) return { kind: "wait" };
  }
  const deltas = chainFrom(e, e.snap.seq);
  return { kind: "apply", tl: h.tl, g, snapshot: e.snap, deltas: deltas ?? [], from: e.snap.seq, to: deltas ? e.seq : e.snap.seq };
}

// ------------------------------------------------------------------------------------------------ the puller

export type PullApplyOutcome = { ok: true; value?: unknown } | { ok: false; error: { code: string; message?: string; kind?: "app" } };

export interface PullerOptions {
  /** The isolate's head source, looked up at each check (tests replace it). */
  heads: () => HeadSource;
  db: Pick<SqlDriver, "exec">;
  /** The group this shard's manifest computes for its kind. */
  group: ReplicatedGroup;
  /** One `_ember:replicaApply` call through the shard's commit queue (in-process). */
  apply: (pull: ReplicaPull) => Promise<PullApplyOutcome>;
  /** Keeps a check the request no longer waits for alive (`ctx.waitUntil`). */
  keepAlive: (p: Promise<unknown>) => void;
  /** A check ended: the shard re-arms its alarm (D-55's follows the last check). */
  settled?: (() => void) | undefined;
  /** A failure, once per object instance (§6.5: "log once per boot"). */
  report: (e: unknown, applier: boolean) => void;
  /** What the shard keeps and tells of its failures, asked at each check (null: nothing now). */
  failures?: (() => PullFailures | null) | undefined;
  now?: (() => number) | undefined;
  staleness?: number | undefined;
  headTtl?: number | undefined;
  waitMs?: number | undefined;
  beforeApply?: (() => Promise<void>) | undefined;
}

/** What the checks of this object instance did (tests count them). */
export interface PullStats {
  checks: number;
  current: number;
  applied: number;
  switches: number;
  failures: number;
  /** Uncached heads of this target's lineage below its mark (§5.1's split detector). */
  splits: number;
}

/** A target's puller (one per object instance). */
export class Puller {
  private readonly o: PullerOptions;
  private readonly now: () => number;
  private readonly staleness: number;
  private readonly headTtl: number;
  private readonly waitMs: number;
  /** When the last check completed (null: none since the object started, so the next request begins one). */
  checkedAt: number | null = null;
  /** Refusals of the applier in a row, and checks in a row that ended without a verdict of it (a read failed, or the shard could not commit): each backs off by its own number. */
  private refusals = 0;
  private unread = 0;
  private retryAt = 0;
  /** The next check reads the head from R2 (after a missing or corrupt object, §6.5). */
  private uncachedNext = false;
  private running: { p: Promise<void>; startedReal: number } | null = null;
  private brokenLogged = false;
  /** Which kinds of failure were reported (true: the applier's, false: a read's). */
  private readonly reported = new Set<boolean>();
  readonly stats: PullStats = { checks: 0, current: 0, applied: 0, switches: 0, failures: 0, splits: 0 };

  constructor(o: PullerOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.staleness = o.staleness ?? STALENESS_MS;
    this.headTtl = o.headTtl ?? HEAD_TTL_MS;
    this.waitMs = o.waitMs ?? WAIT_MS;
  }

  /** The tables of this shard's group (a live subscription reading one keeps the alarm, D-55). */
  get tables(): readonly string[] {
    return this.o.group.tables;
  }

  /** When the next check is due: at once before the first, after `staleness`, or after a failure's backoff. */
  dueAt(): number {
    if (this.refusals || this.unread) return this.retryAt;
    return this.checkedAt === null ? Number.NEGATIVE_INFINITY : this.checkedAt + this.staleness;
  }

  /** A check runs: when the next one is due is not known before its end, which re-arms (`settled`). */
  get checking(): boolean {
    return this.running !== null;
  }

  /** The live-subscription alarm's time (D-55), with at least one such subscription; null without one. */
  alarmAt(live: boolean): number | null {
    // While a check runs, its end re-arms (`settled`).
    if (!live || this.running) return null;
    const at = this.dueAt();
    return Number.isFinite(at) ? at : this.now();
  }

  /**
   * A request's entry (§6.1): begins a check when one is due, and returns what the request waits for (the check, up to
   * `waitMs` after it began), or null when there is nothing to wait for.
   */
  enter(): Promise<void> | null {
    if (!this.running && this.now() < this.dueAt()) return null;
    const run = this.running ?? this.start();
    const left = this.waitMs - (Date.now() - run.startedReal);
    if (left <= 0) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([run.p, new Promise<void>((r) => (timer = setTimeout(r, left)))]).finally(() => timer !== undefined && clearTimeout(timer));
  }

  /** Runs a check now, or joins the one running (an alarm's: no wait bound). */
  check(): Promise<void> {
    return (this.running ?? this.start()).p;
  }

  /** A whole check begun now, whatever is due (`import/hash?pull=1`). False: it failed, so the copy may be behind. */
  async checkNow(): Promise<boolean> {
    // (One that runs may have read the head before this call.)
    while (this.running) await this.running.p;
    const { failures } = this.stats;
    await this.start().p;
    return this.stats.failures === failures && this.checkedAt !== null;
  }

  private start(): { p: Promise<void>; startedReal: number } {
    const run = {
      p: this.runCheck().finally(() => {
        if (this.running === run) this.running = null;
        // A failing re-arm never fails the requests waiting on this check (nor leaves the waitUntil rejected).
        try {
          this.o.settled?.();
        } catch (e) {
          this.o.report(e, false);
        }
      }),
      startedReal: Date.now(),
    };
    this.running = run;
    this.o.keepAlive(run.p);
    return run;
  }

  /** The copy this target holds (lineage, group, mark), or null: no pull copy (D-73: a restored target asks push then). */
  held(): Held | null {
    return readReplicaPull((sql, ...p) => this.o.db.exec(sql, ...p).rows as Array<Record<string, unknown>>, REPLICATED_SOURCE);
  }

  private async runCheck(): Promise<void> {
    const t0 = this.now();
    this.stats.checks++;
    const kept = this.o.failures?.() ?? null;
    const { switches } = this.stats;
    let wants: PullContext["wants"] = null;
    const context = (): PullContext => {
      const h = this.held();
      return { held: h && { tl: h.tl, seq: h.seq }, wants };
    };
    try {
      const killed = kept?.interrupted(t0);
      // Told apart from what the applier says: it hides no later failure of this instance.
      if (killed) this.o.report(killed, true);
      const heads = this.o.heads();
      // After a missing or corrupt object, this check reads the head and the objects from R2 (§6.5).
      const fresh = this.uncachedNext;
      let read = await heads.read(this.now, this.headTtl, t0, fresh);
      let plan = decide(read, this.held(), this.o.group.g);
      if (plan.kind === "reread") {
        read = await heads.read(this.now, this.headTtl, t0, true);
        plan = decide(read, this.held(), this.o.group.g);
      }
      this.uncachedNext = false;
      if (plan.kind === "stale" && plan.split) {
        this.stats.splits++;
        console.error("ember: replicated tables: R2's head of this shard's lineage is below its copy (a split history of global:main?)");
      }
      if (plan.kind === "current") this.stats.current++;
      // A head whose deltas do not chain from its own snapshot (never written, I2): every check would load the snapshot
      // and make no progress; said once per object instance.
      if (plan.kind === "apply" && plan.snapshot && plan.to < read.head!.groups[plan.g]!.seq && !this.brokenLogged) {
        this.brokenLogged = true;
        console.error(`ember: replicated tables: R2's head of this shard's group has no delta chain from its snapshot at ${plan.snapshot.seq}`);
      }
      const sw = plan.kind === "apply" && plan.snapshot ? { key: switchKey(plan), to: plan.to } : null;
      if (kept && plan.kind === "apply") {
        wants = { tl: plan.tl, seq: plan.to };
        // Before the apply: this one may end with the object killed too.
        await kept.still(this.now(), context());
        const until = sw && kept.waits(sw, this.now());
        if (until !== null) {
          // The head is read as often as before: something new does not wait.
          this.unread = 0;
          this.checkedAt = null;
          this.refusals = Math.max(1, this.refusals);
          this.retryAt = Math.min(this.now() + this.staleness, until);
          return;
        }
      }
      // A plan the copy changed under (§6.4's re-validation) is not a failure: the next request checks again.
      // A switch waits for the isolate's other switches (review A3); the applier re-validates the plan when it runs.
      const caught =
        plan.kind !== "apply" ||
        (await (!sw
          ? this.catchUp(heads, plan, fresh)
          : heads.exclusive(snapshotKey(plan), async (share, step) => {
              await kept?.begin(sw, this.now());
              return this.catchUp(heads, plan, fresh, { share, step });
            })));
      this.checkedAt = caught ? t0 : null;
      this.refusals = this.unread = 0;
      if (!caught) kept?.undone();
      else if (plan.kind !== "wait") await kept?.applied();
    } catch (e) {
      const applier = e instanceof ApplierError;
      if (applier) (this.refusals++, (this.unread = 0));
      else this.unread++;
      this.stats.failures++;
      this.retryAt = this.now() + Math.min(this.staleness, backoff(applier ? this.refusals : this.unread));
      if (e instanceof MissingObject) this.uncachedNext = true;
      // Each kind once per object instance: an R2 failure (logged) never hides a later applier failure (reported).
      if (!this.reported.has(applier)) {
        this.reported.add(applier);
        this.o.report(e, applier);
      }
      if (applier) await kept?.refused(e.error, this.now(), context(), this.stats.switches > switches);
      else {
        kept?.undone();
        await kept?.unread(e, this.unread, this.now(), context());
      }
    }
  }

  /**
   * Fetches and applies a plan: one applier call per `ATOMIC_BYTES` of deltas, the snapshot in the first (§6.3, §6.4).
   * False: the applier found the plan stale (nothing more applied).
   */
  private async catchUp(heads: HeadSource, plan: Extract<PullPlan, { kind: "apply" }>, fresh: boolean, window?: { share: Map<string, Decoded>; step: () => void }): Promise<boolean> {
    // In a switch, what one of the window's shards decoded is kept for the others; a read in flight is shared by
    // `object`, and one that failed or found nothing by nobody.
    const load = async (ref: ObjectRef): Promise<Decoded | null> => {
      const k = objectSlot(ref, fresh);
      const o = window?.share.get(k) ?? (await heads.object(ref, fresh, window?.step));
      if (o) window?.share.set(k, o);
      window?.step();
      return o;
    };
    const fetch = async (ref: ObjectRef): Promise<Decoded> => {
      const o = await load(ref);
      if (!o) throw new MissingObject(`replicated tables: ${ref.key} is missing from R2`);
      return o;
    };
    let snapshot: ReplicaPull["snapshot"];
    let bytes = 0;
    if (plan.snapshot) {
      const rows: ReplicaSnapshotRow[] = [];
      for (const c of plan.snapshot.chunks) {
        const o = await fetch(c);
        bytes += o.bytes;
        for (const l of o.lines) rows.push({ table: l.t, id: l.id, doc: l.doc ?? {} });
      }
      snapshot = { seq: plan.snapshot.seq, rows };
    }
    let prev = plan.from;
    let buf: ReplicaRow[] = [];
    let last = prev;
    const flush = async () => {
      if (!snapshot && !buf.length) return;
      await this.o.beforeApply?.();
      window?.step();
      const pull: ReplicaPull = { tl: plan.tl, g: plan.g, ...(snapshot ? { snapshot } : {}), prev, rows: coalesceReplicaRows(buf, prev) };
      const out = await this.o.apply(pull);
      // The shard could not commit anything yet (the catalog's gate): no verdict on what was sent.
      if (!out.ok && out.error.code === "Unavailable" && out.error.kind !== "app") throw new EmberError("Unavailable", `replicated tables: the shard could not commit: ${out.error.message ?? "Unavailable"}`);
      if (!out.ok) throw new ApplierError(out.error);
      const r = out.value as ReplicaApplyResult;
      if (r.stale) throw new StalePlan();
      if (snapshot) this.stats.switches++;
      this.stats.applied += r.applied;
      snapshot = undefined;
      buf = [];
      bytes = 0;
      prev = last;
    };
    try {
      for (const d of plan.deltas) {
        const o = await fetch(d);
        if ((buf.length || snapshot) && bytes + o.bytes > ATOMIC_BYTES) await flush();
        bytes += o.bytes;
        for (const l of o.lines) {
          // Every delta line carries its seq (`deltaLine`); without it rows would share one and all but the first be lost.
          if (typeof l.s !== "number") throw new MissingObject(`replicated tables: ${d.key} has a line without its seq`);
          buf.push({ seq: l.s, table: l.t, id: l.id, op: l.op, ...(l.doc ? { doc: l.doc } : {}) });
        }
        last = d.to;
      }
      await flush();
      return true;
    } catch (e) {
      if (e instanceof StalePlan) return false;
      throw e;
    }
  }
}

class StalePlan extends Error {}

/** A snapshot's identity in an isolate's switch window: its lineage, group and seq. */
const snapshotKey = (p: Extract<PullPlan, { kind: "apply" }>): string => `${p.tl[0]}/${p.tl[1]}/${p.g}/${p.snapshot!.seq}`;

/**
 * What a switch that failed waits by: the snapshot itself, so also its objects. A repair or an admin's resync writes a new snapshot at the seq of the
 * one before when nothing was written since.
 */
const switchKey = (p: Extract<PullPlan, { kind: "apply" }>): string => `${snapshotKey(p)}/${sha256Hex(p.snapshot!.chunks.map((c) => c.key).join("\n")).slice(0, 16)}`;

/** The applier refused the call (a malformed row, a document the schema refuses): it rolled back entirely (§6.5). */
export class ApplierError extends Error {
  constructor(readonly error: { code: string; message?: string; kind?: "app" }) {
    super(`replicated tables: the pull's apply failed: ${error.code}: ${error.message ?? ""}`);
  }
}
