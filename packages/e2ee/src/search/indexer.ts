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
import type { FtsApplied, FtsHit, FtsOp, FtsProvenance } from "./fts.ts";
import type { FtsPort } from "./memory-fts-worker.ts";
import { compileQuery, fieldAt, type SearchTokenizer } from "./text.ts";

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
  private running: { run: Promise<SearchStatus>; epoch: number } | null = null;
  /**
   * `trackUpdate({ complete })`: the ids each subscription showed in the last snapshot the index APPLIED, and its
   * version (the baseline deletions are computed from; an older snapshot never replaces it).
   */
  private readonly shown = new Map<string, { version: number; ids: Set<string> }>();
  /**
   * The complete snapshot of each subscription in progress: the next one waits for it (its diff against `shown` and
   * the baseline it publishes are one step, never interleaved with another snapshot of the same subscription).
   */
  private readonly completing = new Map<string, Promise<unknown>>();
  /**
   * The last update of each subscription (the WIRE value: envelopes and the server's documents in clear; a decrypted
   * one is refused), indexed again on the next unlock of the SAME identity: an update received while locked, or the
   * window a lock purged. Cleared on every lock but a plain `lock()` (sign-out, `authExpired`, an identity change,
   * another tab's) and on an unlock of another identity: one user's updates are never indexed for another.
   */
  private readonly latest = new Map<string, { u: { shard: string; fn: string; argsJson?: string; value: unknown; version: number }; complete: boolean }>();
  /**
   * Whose `latest` is (`userId`, org, generation of the last unlock); null before the first unlock (the session's at
   * boot); `CLOSED` after a lock that ended the identity's session: nothing is kept until the next unlock (an update
   * then may be the previous identity's, in flight).
   */
  private owner: string | null = null;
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
    this.offLock = o.e2ee.onLock((reason) => {
      this.purge();
      // Only a plain lock keeps the wire updates for the same user's next unlock.
      if (reason !== "lock") {
        this.latest.clear();
        this.owner = CLOSED;
      }
    });
    const st = o.e2ee.getState();
    if (!st.locked) this.owner = ownerOf(st.userId, st.orgId, st.chainGen);
    this.offUnlock = o.e2ee.onUnlock((u) => {
      const who = ownerOf(u.userId, u.org.state.orgId, u.org.state.chainGen);
      if (this.owner !== null && this.owner !== who) this.latest.clear();
      this.owner = who;
      for (const { u: x, complete } of [...this.latest.values()]) this.trackUpdate(x, complete ? { complete: true } : {}).catch(() => {});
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

  /**
   * The `unlockGeneration` a search can hand its results out under (null while locked): `HybridSearch` compares it
   * before and after its awaits, as `search` does.
   */
  get unlockGeneration(): number | null {
    return this.e2ee.locked ? null : this.e2ee.generation;
  }

  /** Drops the index and its watermarks (every lock does it). A running backfill stops at its next page. */
  purge(): void {
    this.epoch++;
    this.shown.clear();
    this.fts.purge();
    this.set(IDLE);
  }

  /**
   * The index was purged under this indexer (a COMMIT that failed, a refused image, a Worker's own purge, another
   * indexer of the same database): what it held is gone, so is what this indexer knew of it (the deletion baselines,
   * the backfill: `idle`, `partial`; backfill again from the start).
   */
  private lost(): void {
    this.epoch++;
    this.shown.clear();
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
    // Wire values only: a document this client decrypted never reaches the index's input (nor `latest`).
    assertWire(b.docs);
    if (this.e2ee.locked) return none;
    const mine = b.docs.filter((d) => this.ofTable(d));
    // Documents of another table (another prefix) are not this index's: counted as skipped, never indexed.
    const others = b.docs.length - mine.length;
    let decoded: unknown;
    try {
      decoded = await this.e2ee.decode(mine, { kind: "query", fn: b.fn, shard: b.shard });
    } catch (e) {
      if (isOwnErrorCode(e, "E2eeLocked")) return none;
      throw e;
    }
    // ---- synchronous section: the generation checks and the hand-over to the index, no await in between.
    if (eg !== this.e2ee.generation || this.e2ee.locked || fg !== this.fts.generation || epoch !== this.epoch) return this.stale(eg, fg, epoch, none);
    const ops: FtsOp[] = [];
    for (const d of Array.isArray(decoded) ? decoded : []) if (isObj(d) && typeof d._id === "string") ops.push(this.put(d, b.version));
    for (const id of b.removed ?? []) if (typeof id === "string") ops.push({ op: "delete", id, version: b.version });
    const applied = this.fts.apply(this.name, fg, ops);
    // ---- end of the section.
    const r = await applied;
    // A lock while the index applied it (a Worker port answers later): purged after it, so it is not in the index.
    if (eg !== this.e2ee.generation || this.e2ee.locked || fg !== this.fts.generation || epoch !== this.epoch) return this.stale(eg, fg, epoch, none);
    if (!r.dropped) void this.refresh(epoch);
    return others ? { ...r, skipped: r.skipped + others } : r;
  }

  /** A batch the checks dropped: when only the index's generation moved (no lock, no purge of ours), it was lost. */
  private stale(eg: number, fg: number, epoch: number, none: FtsApplied): FtsApplied {
    if (epoch === this.epoch && eg === this.e2ee.generation && !this.e2ee.locked && fg !== this.fts.generation) this.lost();
    return none;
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
    for (const f of this.filterFields) {
      // A path (`meta.folder`), as the server's `.searchIndex({ filterFields })` reads it.
      const v = fieldAt(d, f);
      if (v !== undefined) filters[f] = v;
    }
    const digest = hex(sha256(utf8(encodeJsonStable(d as JSONValue))));
    const m = e2eeMeta(d);
    // Its provenance travels with it: a zero-access or legacy-import document never looks member-written in a hit.
    const meta: FtsProvenance = m ? { mode: m.mode, ...(m.wkm ? { wkm: m.wkm } : {}), ...(m.provenance ? { provenance: m.provenance } : {}), verified: m.verified } : { mode: "plaintext", verified: false };
    return { op: "put", id: d._id as string, version, digest, text, filters, doc: d, encrypted: m?.encrypted === true, meta, ...(typeof d._creationTime === "number" ? { createdAt: d._creationTime } : {}) };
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
    // Before anything is kept: a decoded value (plaintext) is refused, never held past a lock.
    try {
      assertWire(u?.value);
    } catch (e) {
      return Promise.reject(e);
    }
    const key = `${u.shard}\u0000${u.fn}\u0000${u.argsJson ?? ""}`;
    const prev = this.latest.get(key);
    if (this.owner !== CLOSED && (!prev || prev.u.version <= u.version)) {
      this.latest.delete(key);
      this.latest.set(key, { u: { shard: u.shard, fn: u.fn, ...(u.argsJson !== undefined ? { argsJson: u.argsJson } : {}), value: u.value, version: u.version }, complete: o.complete === true });
      // Bounded: the subscriptions seen last.
      if (this.latest.size > MAX_TRACKED) this.latest.delete(this.latest.keys().next().value!);
    }
    const docs: unknown[] = [];
    collect(u.value, (d) => this.ofTable(d), docs);
    const epoch = this.epoch;
    if (!o.complete) return this.ingest({ docs, version: u.version, shard: u.shard, fn: u.fn });
    // A complete snapshot runs after the previous one of its subscription (diff, apply, baseline): one that overlapped
    // it would diff against a baseline that one has not published yet, and miss its deletions.
    const run = (this.completing.get(key) ?? Promise.resolve()).then(() => this.complete(key, u, docs, epoch));
    const tail = run.then(noop, noop);
    this.completing.set(key, tail);
    void tail.then(() => {
      if (this.completing.get(key) === tail) this.completing.delete(key);
    });
    return run;
  }

  private async complete(key: string, u: { shard: string; fn: string; version: number }, docs: unknown[], epoch: number): Promise<FtsApplied> {
    // A lock (or a purge) while it waited: dropped, as a batch decrypted across one.
    if (epoch !== this.epoch) return { applied: 0, skipped: docs.length, dropped: true };
    const now = new Set(docs.map((d) => (d as { _id: string })._id));
    const before = this.shown.get(key);
    // Older than the snapshot already applied: ignored (it deletes nothing, writes nothing, and the newer baseline stands).
    if (before && u.version < before.version) return { applied: 0, skipped: docs.length, dropped: false };
    const removed = before ? [...before.ids].filter((id) => !now.has(id)) : [];
    const r = await this.ingest({ docs, version: u.version, shard: u.shard, fn: u.fn, ...(removed.length ? { removed } : {}) });
    // The baseline moves only once the index APPLIED this snapshot (dropped or failed: the next one diffs against the
    // last applied one again, so its deletions are retried).
    if (!r.dropped && epoch === this.epoch) this.shown.set(key, { version: u.version, ids: now });
    return r;
  }

  /**
   * Pages of `fetchPage` (newest first), each indexed at its own shard version, until its cursor is null; `ready`
   * once every page is in. A lock stops it (`partial` stays). One backfill at a time (a second call joins it).
   */
  backfill(fetchPage: (cursor: string | null) => Promise<BackfillPage>, o: { signal?: AbortSignal; cursor?: string | null; yieldMs?: number } = {}): Promise<SearchStatus> {
    if (this.running) {
      // Of this epoch: joined. Of an epoch a lock ended: it stops at its next page; this one starts after it (never two
      // runs ingesting at once).
      if (this.running.epoch === this.epoch) return this.running.run;
      return this.running.run.then(
        () => this.backfill(fetchPage, o),
        () => this.backfill(fetchPage, o),
      );
    }
    const epoch = this.epoch;
    const run = (async (): Promise<SearchStatus> => {
      this.set({ state: "indexing", partial: true });
      // The index's generation for the WHOLE run: a purge of the shared index between two pages (another indexer of
      // the same database) took the pages before it, even though the next page applies under the new generation.
      const fg = this.fts.generation;
      const gone = (): boolean => {
        if (epoch !== this.epoch) return true;
        if (fg === this.fts.generation) return false;
        this.lost();
        return true;
      };
      let cursor = o.cursor ?? null;
      for (;;) {
        if (epoch !== this.epoch || o.signal?.aborted || this.e2ee.locked) return this.st;
        const page = await fetchPage(cursor);
        if (epoch !== this.epoch) return this.st;
        if (typeof page.total === "number") this.set({ totalCount: page.total });
        const r = await this.ingest(page);
        // A page the index did not take (a lock, or the index purged under it: `lost`): never `ready` over it. The
        // status stays partial; a new backfill starts from the beginning (what was purged is indexed again).
        if (r.dropped || gone()) {
          if (epoch === this.epoch) this.set({ state: "idle", partial: true });
          return this.st;
        }
        cursor = page.cursor;
        if (cursor === null) break;
        // The main thread breathes between pages.
        await new Promise((r) => setTimeout(r, o.yieldMs ?? 0));
      }
      if (gone()) return this.st;
      await this.refresh(epoch);
      if (!gone()) this.set({ state: "ready", partial: false });
      return this.st;
    })();
    this.running = { run, epoch };
    const clear = () => {
      if (this.running?.run === run) this.running = null;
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
    this.shown.clear();
    this.listeners.clear();
  }
}

const CLOSED = "\u0000closed";
const noop = (): void => undefined;
const ownerOf = (userId: string | null, orgId: string | null, chainGen: number | null): string => `${userId ?? ""}\u0000${orgId ?? ""}\u0000${chainGen ?? ""}`;

/** Refuses (`E2eeInvalidInput { search }`) a value holding a document this client decrypted (`e2eeMeta(d).encrypted`). */
function assertWire(x: unknown, depth = 0): void {
  if (depth > 64) return;
  if (Array.isArray(x)) for (const v of x) assertWire(v, depth + 1);
  else if (isObj(x)) {
    if (e2eeMeta(x)?.encrypted === true) throw invalidInput("search", "mismatch");
    for (const [k, v] of Object.entries(x)) if (k !== "_e2ee") assertWire(v, depth + 1);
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
