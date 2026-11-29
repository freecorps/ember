/**
 * The Search Indexer (docs/design/e2ee.md §8.2): feeds the local FTS5 index (`FtsPort`) with the documents of one
 * table, decrypted by the E2EE client, from a paginated BACKFILL (newest first, page by page, the main thread yielding
 * between pages) and from INCREMENTAL updates (every `snap` / `patch` / `rowdiff` an offline adapter receives:
 * `e2eeOfflineStorage({ search })`, or `ingest` by hand). Documents in clear of an "optional" table are indexed too.
 *
 *   const indexer = searchIndexer({ e2ee, fts, table: "messages", searchField: "body", filterFields: ["mailboxId"] });
 *   await indexer.backfill(queryPages(client, api.messages.page, { mailboxId }));   // fetchForHydration: wire + version
 *   indexer.status();   // { state, indexedCount, totalCount, oldestIndexedAt, partial }
 *
 * Atomic with `lock()`: a batch captures `unlockGeneration` and the index's generation before decrypting; after the
 * decryption, the check of both and the hand-over of the batch to the index are ONE synchronous section (no `await`),
 * and the index applies it in one synchronous section too (`fts.ts`). Every lock (sign-out, `authExpired`, another
 * tab's) purges the index synchronously (`onLock`), so a batch is either applied before the purge (then purged) or
 * dropped: no plaintext of a batch that crossed a lock ever stays in FTS5.
 *
 * Ordering: each document is written with the shard version it was read at (the page's `fetchForHydration().version`,
 * the update's `version`); the index's watermarks skip a stale write and keep deletes as tombstones (`fts.ts`).
 */
import { encodeJsonStable, type JSONValue } from "@freecorps/ember-values";
import { e2eeMeta, type E2eeClient } from "../client-plugin.ts";
import { hex, utf8 } from "../crypto/bytes.ts";
import { sha256 } from "../crypto/hkdf.ts";
import { invalidInput, isOwnErrorCode } from "../errors.ts";
import type { FtsApplied, FtsHit, FtsOp } from "./fts.ts";
import type { FtsPort } from "./memory-fts-worker.ts";
import { compileQuery, type SearchTokenizer } from "./text.ts";

/** §8.2 item 3: what is indexed, and whether the history is covered yet (search works on what is indexed already). */
export type SearchStatus = {
  readonly state: "idle" | "indexing" | "ready";
  readonly indexedCount: number;
  /** As the backfill source says (`total` of a page), or null when it does not. */
  readonly totalCount: number | null;
  /** The oldest `_creationTime` indexed (null: none). */
  readonly oldestIndexedAt: number | null;
  /** The backfill has not covered the history yet. */
  readonly partial: boolean;
};

/** Documents read at one shard version: wire values (envelopes or documents in clear), as the server sent them. */
export type IndexBatch = {
  readonly docs: readonly unknown[];
  readonly version: number;
  readonly shard: string;
  /** The query they came from (the plugin's forged-document checks for that query apply). */
  readonly fn: string;
  /** Ids deleted at `version`. */
  readonly removed?: readonly string[];
};

export type BackfillPage = IndexBatch & { readonly cursor: string | null; readonly total?: number };

export type SearchIndexerOptions = {
  e2ee: E2eeClient;
  fts: FtsPort;
  table: string;
  /** The text field searched (an encrypted field, or one in clear). */
  searchField: string;
  /** Equality filters a search can apply locally (as `.searchIndex({ filterFields })`). */
  filterFields?: readonly string[];
  /** The server index's tokenizer (default `unicode61`): the same one locally. */
  tokenizer?: SearchTokenizer;
  /** The local index's name (default `<table>_<searchField>`). */
  name?: string;
};

/** Subscriptions whose last update is kept for the next unlock. */
const MAX_TRACKED = 256;
const IDLE: SearchStatus = Object.freeze({ state: "idle", indexedCount: 0, totalCount: null, oldestIndexedAt: null, partial: true });
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x) && !(x instanceof Uint8Array);

export class SearchIndexer {
  readonly name: string;
  readonly table: string;
  readonly searchField: string;
  readonly filterFields: readonly string[];
  readonly tokenizer: SearchTokenizer;
  private readonly e2ee: E2eeClient;
  private readonly fts: FtsPort;
  private readonly prefix: string | undefined;
  private st: SearchStatus = IDLE;
  private readonly listeners = new Set<(s: SearchStatus) => void>();
  /** Bumped on every purge: a backfill (or a stats refresh) of an older epoch stops. */
  private epoch = 0;
  private running: Promise<SearchStatus> | null = null;
  /** `trackUpdate({ complete })`: the ids each subscription showed last. */
  private readonly shown = new Map<string, Set<string>>();
  /**
   * The last update of each subscription (the WIRE value: envelopes and the server's documents in clear, never a
   * decrypted one), indexed again on every unlock: an update received while locked, or the window a lock purged.
   */
  private readonly latest = new Map<string, { u: { shard: string; fn: string; argsJson?: string; value: unknown; version: number }; complete: boolean }>();
  private readonly offLock: () => void;
  private readonly offUnlock: () => void;

  constructor(o: SearchIndexerOptions) {
    if (!o?.e2ee || !o.fts || typeof o.table !== "string" || typeof o.searchField !== "string") throw invalidInput("search", "type");
    this.e2ee = o.e2ee;
    this.fts = o.fts;
    this.table = o.table;
    this.searchField = o.searchField;
    this.filterFields = [...(o.filterFields ?? [])];
    this.tokenizer = o.tokenizer ?? "unicode61";
    this.name = o.name ?? `${o.table}_${o.searchField}`.replace(/[^A-Za-z0-9_]/g, "_");
    if (!NAME.test(this.name)) throw invalidInput("search", "format");
    this.prefix = o.e2ee.manifest.tables[o.table]?.prefix;
    this.fts.define({ name: this.name, tokenizer: this.tokenizer });
    // Synchronous with the lock: the purge is posted before anything decoded after it could be.
    this.offLock = o.e2ee.onLock(() => this.purge());
    this.offUnlock = o.e2ee.onUnlock(() => {
      for (const { u, complete } of [...this.latest.values()]) this.trackUpdate(u, complete ? { complete: true } : {}).catch(() => {});
    });
  }

  status(): SearchStatus {
    return this.st;
  }

  /** Called on every status change. Returns the unsubscribe function. */
  subscribe(cb: (s: SearchStatus) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private set(s: Partial<SearchStatus>): void {
    this.st = Object.freeze({ ...this.st, ...s });
    for (const cb of [...this.listeners]) {
      try {
        cb(this.st);
      } catch {
        // A listener's failure never stops the others.
      }
    }
  }

  /** Drops the index and its watermarks (every lock does it). */
  purge(): void {
    this.epoch++;
    this.running = null;
    this.shown.clear();
    this.fts.purge();
    this.set(IDLE);
  }

  /**
   * Decrypts a batch and hands it to the index (see the module comment): `dropped` when a lock (or a purge) came
   * while it was decrypted, or while locked. A document the plugin refuses (forged) fails the batch, as on read.
   */
  async ingest(b: IndexBatch): Promise<FtsApplied> {
    if (!b || !Array.isArray(b.docs) || typeof b.version !== "number" || !Number.isFinite(b.version) || typeof b.shard !== "string" || typeof b.fn !== "string") throw invalidInput("search", "type");
    const eg = this.e2ee.generation;
    const fg = this.fts.generation;
    const epoch = this.epoch;
    const none: FtsApplied = { applied: 0, skipped: b.docs.length + (b.removed?.length ?? 0), dropped: true };
    if (this.e2ee.locked) return none;
    const mine = b.docs.filter((d) => this.ofTable(d));
    let decoded: unknown;
    try {
      decoded = await this.e2ee.decode(mine, { kind: "query", fn: b.fn, shard: b.shard });
    } catch (e) {
      if (isOwnErrorCode(e, "E2eeLocked")) return none;
      throw e;
    }
    // ---- synchronous section: the generation checks and the hand-over to the index, no await in between.
    if (eg !== this.e2ee.generation || this.e2ee.locked || fg !== this.fts.generation || epoch !== this.epoch) return none;
    const ops: FtsOp[] = [];
    for (const d of Array.isArray(decoded) ? decoded : []) if (isObj(d) && typeof d._id === "string") ops.push(this.put(d, b.version));
    for (const id of b.removed ?? []) if (typeof id === "string") ops.push({ op: "delete", id, version: b.version });
    const applied = this.fts.apply(this.name, fg, ops);
    // ---- end of the section.
    const r = await applied;
    if (!r.dropped) void this.refresh(epoch);
    return r;
  }

  private ofTable(d: unknown): boolean {
    if (!isObj(d) || typeof d._id !== "string") return false;
    if (this.prefix === undefined) return true;
    const at = d._id.lastIndexOf("_");
    return at > 0 && d._id.slice(0, at) === this.prefix;
  }

  private put(d: Record<string, unknown>, version: number): FtsOp {
    const text = typeof d[this.searchField] === "string" ? (d[this.searchField] as string) : "";
    const filters: Record<string, unknown> = {};
    for (const f of this.filterFields) if (d[f] !== undefined) filters[f] = d[f];
    const digest = hex(sha256(utf8(encodeJsonStable(d as JSONValue))));
    return { op: "put", id: d._id as string, version, digest, text, filters, doc: d, encrypted: e2eeMeta(d)?.encrypted === true, ...(typeof d._creationTime === "number" ? { createdAt: d._creationTime } : {}) };
  }

  private async refresh(epoch: number): Promise<void> {
    try {
      const s = await this.fts.stats(this.name);
      if (epoch === this.epoch) this.set({ indexedCount: s.count, oldestIndexedAt: s.oldestIndexedAt });
    } catch {
      // A stats read that failed changes nothing (the next batch reads again).
    }
  }

  /**
   * An update an offline adapter received (`QueryUpdate`: the wire value at a shard version): every document of the
   * table in it is (re)indexed. `complete`: the query returns EVERY document of its scope (not a window), so one it
   * showed before and no longer shows was deleted (a tombstone at this version). The last update of each
   * subscription (the wire value) is kept and indexed again on every unlock: what arrived while locked, or what a lock
   * purged, is back in the index without waiting for the next change.
   */
  trackUpdate(u: { shard: string; fn: string; argsJson?: string; value: unknown; version: number }, o: { complete?: boolean } = {}): Promise<FtsApplied> {
    const key = `${u.shard}\u0000${u.fn}\u0000${u.argsJson ?? ""}`;
    const prev = this.latest.get(key);
    if (!prev || prev.u.version <= u.version) {
      this.latest.delete(key);
      this.latest.set(key, { u: { shard: u.shard, fn: u.fn, ...(u.argsJson !== undefined ? { argsJson: u.argsJson } : {}), value: u.value, version: u.version }, complete: o.complete === true });
      // Bounded: the subscriptions seen last.
      if (this.latest.size > MAX_TRACKED) this.latest.delete(this.latest.keys().next().value!);
    }
    const docs: unknown[] = [];
    collect(u.value, (d) => this.ofTable(d), docs);
    let removed: string[] | undefined;
    if (o.complete) {
      const now = new Set(docs.map((d) => (d as { _id: string })._id));
      const before = this.shown.get(key);
      if (before) removed = [...before].filter((id) => !now.has(id));
      this.shown.set(key, now);
    }
    return this.ingest({ docs, version: u.version, shard: u.shard, fn: u.fn, ...(removed?.length ? { removed } : {}) });
  }

  /**
   * Pages of `fetchPage` (newest first), each indexed at its own shard version, until its cursor is null; `ready`
   * once every page is in. A lock stops it (`partial` stays). One backfill at a time (a second call joins it).
   */
  backfill(fetchPage: (cursor: string | null) => Promise<BackfillPage>, o: { signal?: AbortSignal; cursor?: string | null; yieldMs?: number } = {}): Promise<SearchStatus> {
    if (this.running) return this.running;
    const epoch = this.epoch;
    const run = (async (): Promise<SearchStatus> => {
      this.set({ state: "indexing", partial: true });
      let cursor = o.cursor ?? null;
      for (;;) {
        if (epoch !== this.epoch || o.signal?.aborted || this.e2ee.locked) return this.st;
        const page = await fetchPage(cursor);
        if (epoch !== this.epoch) return this.st;
        if (typeof page.total === "number") this.set({ totalCount: page.total });
        await this.ingest(page);
        cursor = page.cursor;
        if (cursor === null) break;
        // The main thread breathes between pages.
        await new Promise((r) => setTimeout(r, o.yieldMs ?? 0));
      }
      if (epoch !== this.epoch) return this.st;
      await this.refresh(epoch);
      if (epoch === this.epoch) this.set({ state: "ready", partial: false });
      return this.st;
    })();
    this.running = run;
    const clear = () => {
      if (this.running === run) this.running = null;
    };
    run.then(clear, clear);
    return run;
  }

  /** The local hits of `text` (bm25 order), with `filters` met. Empty while locked. */
  async search(text: string, o: { filters?: Readonly<Record<string, unknown>>; limit?: number } = {}): Promise<FtsHit[]> {
    if (this.e2ee.locked) return [];
    for (const f of Object.keys(o.filters ?? {})) if (!this.filterFields.includes(f)) throw invalidInput("search", "mismatch");
    const q = compileQuery(text, this.tokenizer);
    if (!q.terms.length) return [];
    const eg = this.e2ee.generation;
    const hits = await this.fts.search(this.name, q.match, o);
    // Hits read before a lock are not handed out after it.
    return eg === this.e2ee.generation && !this.e2ee.locked ? hits : [];
  }

  /** The watermark of a document (tests, diagnostics). */
  mark(id: string): Promise<{ version: number; digest: string | null; deleted: boolean } | null> {
    return this.fts.mark(this.name, id);
  }

  dispose(): void {
    this.offLock();
    this.offUnlock();
    this.latest.clear();
    this.listeners.clear();
  }
}

/** Every object of `x` (at any depth) that `keep` takes. */
function collect(x: unknown, keep: (d: unknown) => boolean, out: unknown[], depth = 0): void {
  if (depth > 64) return;
  if (Array.isArray(x)) for (const v of x) collect(v, keep, out, depth + 1);
  else if (isObj(x)) {
    if (keep(x)) out.push(x);
    else for (const v of Object.values(x)) collect(v, keep, out, depth + 1);
  }
}

export const searchIndexer = (o: SearchIndexerOptions): SearchIndexer => new SearchIndexer(o);

/** The part of `EmberClient` `queryPages` uses. */
export interface HydratingClient {
  fetchForHydration(ref: never, args: never, opts?: never): Promise<{ fn: string; shard: string; value: unknown; version: number }>;
}

/**
 * A backfill source over a paginated query (`paginate()` / `{ page, isDone, continueCursor }`): each page fetched with
 * `client.fetchForHydration` (the WIRE value, envelopes, and the shard version it was read at), `numItems` per page.
 */
export function queryPages(client: HydratingClient, ref: unknown, args: Record<string, unknown> = {}, o: { numItems?: number; shard?: string; total?: () => number | undefined } = {}): (cursor: string | null) => Promise<BackfillPage> {
  const numItems = o.numItems ?? 100;
  return async (cursor) => {
    const h = await client.fetchForHydration(ref as never, { ...args, paginationOpts: { numItems, cursor } } as never, (o.shard ? { shard: o.shard } : undefined) as never);
    const v = h.value as { page?: unknown[]; isDone?: boolean; continueCursor?: string } | null;
    const total = o.total?.();
    return { docs: Array.isArray(v?.page) ? v!.page : [], version: h.version, shard: h.shard, fn: h.fn, cursor: v?.isDone || typeof v?.continueCursor !== "string" ? null : v.continueCursor, ...(total !== undefined ? { total } : {}) };
  };
}
