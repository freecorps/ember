import type { FunctionReference } from "./functions.ts";

/**
 * Where unconfirmed mutations live until the server answers. The default keeps them in memory; a persistent
 * implementation (localStorage, AsyncStorage, expo-sqlite) lets them survive a reload and be retried.
 * The server dedups by (identity, clientId, mid), so a retried mutation runs at most once — which is why the
 * clientId is stored next to the queue.
 */
export interface PendingMutationRecord {
  mid: string;
  shard: string;
  fn: string;
  args: Record<string, unknown>;
  /** ms since epoch. */
  createdAt: number;
  /**
   * Who issued it (the token's subject when it was queued). It only ever goes out as that identity: it waits while
   * signed out, and is dropped when another identity signs in. Absent with neither of the next two (issued signed out,
   * or stored by a client before 0.12): sent as who is signed in then.
   */
  identity?: LocalIdentity | null;
  /**
   * Called under a token that does not say whose it is (a session token, an API key): a hash of it, `""` until there is
   * one. After a restart it goes out only under that token.
   */
  tokenHash?: string;
  /**
   * Called before its token source had answered: who was signed in last with this storage. After a restart it is that
   * user's; null: nobody knows whose it is, and it is not sent.
   */
  lastUser?: LocalIdentity | null;
  /** It went out signed out: it may have run, so it never goes as someone who signed in since. */
  sentSignedOut?: boolean;
}

export interface PendingStorage {
  /** The stable clientId, or null on first run. */
  getClientId(): string | null | Promise<string | null>;
  setClientId(clientId: string): void | Promise<void>;
  /** Unconfirmed mutations in send order: that of their first `put`. One that is stored again keeps its place. */
  load(): PendingMutationRecord[] | Promise<PendingMutationRecord[]>;
  put(record: PendingMutationRecord): void | Promise<void>;
  remove(mid: string): void | Promise<void>;
  /**
   * Optional: who was signed in last (from their JWT; null after a sign-out). A mutation called before the token source
   * answers (a start with no network) is that user's if the app is closed before it does. Without these two it is
   * dropped then. (An offline `StorageAdapter` has `setIdentity` for it.)
   */
  getLastUser?(): LocalIdentity | null | Promise<LocalIdentity | null>;
  setLastUser?(user: LocalIdentity | null): void | Promise<void>;
}

export class MemoryPendingStorage implements PendingStorage {
  private clientId: string | null = null;
  private lastUser: LocalIdentity | null = null;
  private readonly records = new Map<string, PendingMutationRecord>();
  getClientId() {
    return this.clientId;
  }
  setClientId(id: string) {
    this.clientId = id;
  }
  getLastUser() {
    return this.lastUser;
  }
  setLastUser(user: LocalIdentity | null) {
    this.lastUser = user;
  }
  load() {
    return [...this.records.values()];
  }
  put(r: PendingMutationRecord) {
    this.records.set(r.mid, r);
  }
  remove(mid: string) {
    this.records.delete(mid);
  }
}

/** Minimal sync/async key-value API: `window.localStorage`, or an adapter over AsyncStorage. */
export interface KeyValueStore {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  /** Optional (localStorage and AsyncStorage have it): without it, removed keys are overwritten with `""`. */
  removeItem?(key: string): void | Promise<void>;
  /** Optional, how the keys are listed: `length` and `key` as `localStorage` has them, or AsyncStorage's `getAllKeys`. */
  readonly length?: number;
  key?(index: number): string | null;
  getAllKeys?(): Promise<readonly string[]> | readonly string[];
}

/** A stored mutation: its place in the queue, and the record. */
type Entry = [at: number, record: PendingMutationRecord];

/**
 * PendingStorage over a key-value store. Args must be JSON/tagged-JSON serializable.
 *
 * Each mutation has a key of its own (`<prefix>:pending:<mid>`), so tabs over one `localStorage` never write over each
 * other's. A store that cannot list its keys (`KeyValueStore`) holds them all under `<prefix>:pending`, read again before
 * each write: enough for tabs of a synchronous store, and for an asynchronous one that a single client uses. That one key
 * is also what clients before 0.12 wrote: what it holds is moved when the queue is loaded.
 *
 * Writes are serialized, so an async store never sees them out of order. Every `put`/`remove` made while the previous
 * write runs (or in the same microtask) goes with the next one, only the last of each mutation. Each call resolves when
 * its mutation is written, and rejects if that fails.
 */
export class KeyValuePendingStorage implements PendingStorage {
  private chain: Promise<unknown> = Promise.resolve();
  /** Changes waiting for the next write (null: none queued): the record, or null for one that goes. */
  private batch: Map<string, PendingMutationRecord | null> | null = null;
  private written: Promise<Map<string, unknown>> | null = null;
  /** The place of each mutation seen here, and the last one given. */
  private readonly places = new Map<string, number>();
  private last = 0;
  private readonly lists: boolean;
  constructor(
    private readonly kv: KeyValueStore,
    private readonly prefix = "ember",
    private readonly codec: { stringify(v: unknown): string; parse(s: string): unknown } = JSON,
  ) {
    this.lists = typeof kv.getAllKeys === "function" || (typeof kv.key === "function" && typeof kv.length === "number");
  }
  async getClientId() {
    return await this.kv.getItem(`${this.prefix}:clientId`);
  }
  async setClientId(id: string) {
    await this.kv.setItem(`${this.prefix}:clientId`, id);
  }
  async getLastUser() {
    return (this.parse(await this.kv.getItem(`${this.prefix}:lastUser`)) as LocalIdentity | undefined) ?? null;
  }
  async setLastUser(user: LocalIdentity | null) {
    const key = `${this.prefix}:lastUser`;
    await (user ? this.kv.setItem(key, this.codec.stringify(user)) : this.drop(key));
  }
  /**
   * In line with the writes: a `put` made before `load()` (a mutation issued while the client starts) is never
   * overwritten by a read that started before its write landed.
   */
  load(): Promise<PendingMutationRecord[]> {
    // Changes made after this call go to a write behind the read (it returns what was put before it).
    this.batch = null;
    const r = this.chain.then(() => (this.lists ? this.read() : this.blob()));
    this.chain = r.catch(() => undefined);
    return r;
  }
  put(r: PendingMutationRecord) {
    return this.write(r.mid, r);
  }
  remove(mid: string) {
    return this.write(mid, null);
  }

  private parse(raw: string | null): unknown {
    try {
      return raw ? this.codec.parse(raw) : undefined;
    } catch {
      return undefined;
    }
  }
  private drop(key: string): void | Promise<void> {
    return this.kv.removeItem ? this.kv.removeItem(key) : this.kv.setItem(key, "");
  }
  private at(mid: string): string {
    return `${this.prefix}:pending:${mid}`;
  }
  /** Stored again (a call queued before the user was known, for one), it keeps its place: the order is the one the calls are sent in after a restart. */
  private place(mid: string): number {
    let at = this.places.get(mid);
    if (at === undefined) this.places.set(mid, (at = this.last = Math.max(Date.now(), this.last + 1)));
    return at;
  }
  private async blob(): Promise<PendingMutationRecord[]> {
    return this.list(await this.kv.getItem(`${this.prefix}:pending`));
  }
  private list(raw: string | null): PendingMutationRecord[] {
    const list = this.parse(raw);
    return Array.isArray(list) ? (list as PendingMutationRecord[]) : [];
  }

  private async read(): Promise<PendingMutationRecord[]> {
    const { kv } = this;
    const start = this.at("");
    const keys = kv.getAllKeys ? await kv.getAllKeys() : Array.from({ length: kv.length! }, (_, i) => kv.key!(i) ?? "");
    const all: Entry[] = [];
    for (const key of keys) {
      if (!key.startsWith(start)) continue;
      const e = this.parse(await kv.getItem(key)) as Entry | undefined;
      if (e?.[1]) all.push(e);
    }
    all.sort((a, b) => a[0] - b[0]);
    for (const [at, { mid }] of all) {
      this.places.set(mid, at);
      this.last = Math.max(this.last, at);
    }
    const old = (await this.blob()).filter((r) => !this.places.has(r.mid));
    // (Older than all of them, unless a client before 0.12 is still open in another tab.)
    const first = Math.min(Date.now(), all[0]?.[0] ?? Infinity) - old.length;
    old.forEach((r, i) => this.places.set(r.mid, first + i));
    try {
      for (const r of old) await kv.setItem(this.at(r.mid), this.codec.stringify([this.place(r.mid), r]));
      if (await kv.getItem(`${this.prefix}:pending`)) await this.drop(`${this.prefix}:pending`);
    } catch {
      // No room for them twice: they stay where they are, and the next load tries again.
    }
    return [...old, ...all.map((e) => e[1])];
  }

  private async flush(batch: Map<string, PendingMutationRecord | null>): Promise<Map<string, unknown>> {
    const failed = new Map<string, unknown>();
    if (!this.lists) {
      // (Read and written in one go when the store is synchronous: no other writer comes in between.)
      const raw = this.kv.getItem(`${this.prefix}:pending`);
      let list = this.list(typeof raw === "string" || !raw ? raw : await raw);
      for (const [mid, r] of batch) {
        const i = list.findIndex((x) => x.mid === mid);
        if (!r) list = list.filter((x) => x.mid !== mid);
        else if (i < 0) list.push(r);
        else list[i] = r;
      }
      await this.kv.setItem(`${this.prefix}:pending`, this.codec.stringify(list));
      return failed;
    }
    for (const [mid, r] of batch) {
      try {
        await (r ? this.kv.setItem(this.at(mid), this.codec.stringify([this.place(mid), r])) : this.drop(this.at(mid)));
        if (!r) this.places.delete(mid);
      } catch (e) {
        failed.set(mid, e);
      }
    }
    return failed;
  }

  private write(mid: string, r: PendingMutationRecord | null): Promise<void> {
    if (!this.batch) {
      const batch = (this.batch = new Map());
      this.written = this.chain
        .then(() => undefined)
        .then(() => {
          // From here on, changes go to the next write.
          if (this.batch === batch) this.batch = null;
          return this.flush(batch);
        });
      this.chain = this.written.catch(() => undefined);
    }
    this.batch.set(mid, r);
    // (Its place is the first call's, also when another one is written before it.)
    if (r && this.lists) this.place(mid);
    return this.written!.then((failed) => {
      if (failed.has(mid)) throw failed.get(mid);
    });
  }
}

// ------------------------------------------------------------------------------------------------ offline storage

/** Who local queries run as: decoded from the last JWT the client saw (`sub`, `iss`), never verified locally. */
export interface LocalIdentity {
  subject: string;
  issuer?: string;
}

/** A server-confirmed value of a subscribed query (`snap` or `patch`). */
export interface QueryUpdate {
  shard: string;
  fn: string;
  args: Record<string, unknown>;
  /** `stableStringify(args)`: the client's identity for `(fn, args)`. */
  argsJson: string;
  value: unknown;
  /** The shard's version this value is current as of (only comparable within one `epoch`). */
  version: number;
  /**
   * The shard's epoch (`ready.epoch`) the value was computed under. A restore (PITR) starts a new epoch and may
   * reuse versions, so stores compare versions only within an epoch. Absent: unknown.
   */
  epoch?: string;
  /** The identity tag the shard gave the value (feature "ident"): with `version` and `epoch`, what `resume` needs. */
  ik?: string;
  /**
   * Who the value was computed for (the socket's identity; null: signed out). Absent: a caller that does not say (an
   * older client): stored as before, shown under any identity, never resumed.
   */
  identity?: LocalIdentity | null;
  /**
   * The client cannot tell whose value it is (an opaque, non-JWT token): it must not be shown or resumed under any
   * identity.
   */
  ownerUnknown?: true;
}

export interface LocalQueryRequest {
  shard: string;
  fn: string;
  args: Record<string, unknown>;
  argsJson: string;
  identity: LocalIdentity | null;
}

/**
 * `local`: computed now from replicated rows; `cache`: the last server value stored for these args. A `cache` result
 * stored for the request's identity may carry the `version`, `epoch` and `ik` it came with: the client then subscribes
 * with `resume` from it, and the shard answers `unchanged` (no download) when nothing the query read has changed. A
 * `local` result carries them only when it is exactly that stored server value (the replica has not moved on): it is
 * then the server's value at `version`, and resumes the same way.
 */
export interface LocalQueryResult {
  value: unknown;
  source: "local" | "cache";
  version?: number;
  epoch?: string;
  ik?: string;
}

/** A query the client keeps subscribed while it lives, so its rows stay replicated (e.g. "the last 90 days"). */
export interface SyncSpec {
  query: string | FunctionReference<"query">;
  args?: Record<string, unknown>;
  /** Default: the client's `defaultShard`. */
  shard?: string;
}

/**
 * Optional offline-first storage (PLAN §10, docs/design/contracts.md "Offline"). Implemented by
 * `@freecorps/ember-offline` (IndexedDB, expo-sqlite / SQLite, memory). The client:
 * - calls `load()` once before anything else (open, migrate, read the last identity);
 * - keeps the clientId and the pending mutation queue in `persistPending` (survives restarts, replayed on connect);
 * - shows `watchQueryLocally()` / `runQueryLocally()` for a subscription until the server's first value arrives
 *   (cold start, offline), re-rendering when the replica changes underneath;
 * - hands every confirmed value to `applyPatch()` (persist the result, reconcile the replicated rows);
 * - subscribes to `sync` for its whole life.
 */
export interface StorageAdapter {
  load(): Promise<{ identity?: LocalIdentity | null } | void>;
  readonly persistPending: PendingStorage;
  /** Called in server order; the adapter serializes its writes. */
  applyPatch(update: QueryUpdate): Promise<void> | void;
  /** A local value for a subscription, or undefined (not registered offline and nothing cached). */
  runQueryLocally(request: LocalQueryRequest): Promise<LocalQueryResult | undefined> | LocalQueryResult | undefined;
  /**
   * Optional, preferred over `runQueryLocally`: the local value now and again whenever the replica changes in a way
   * that may affect it (rows this query read, the cached value of these args, another tab's writes). The client
   * watches until the server's first value arrives, then unwatches (the server value wins).
   */
  watchQueryLocally?(request: LocalQueryRequest, onResult: (result: LocalQueryResult | undefined) => void, onError?: (e: Error) => void): () => void;
  /** Remember who local queries run as (null on sign-out). */
  setIdentity?(identity: LocalIdentity | null): Promise<void> | void;
  readonly sync?: readonly SyncSpec[];
  /** Wait for queued writes. */
  flush?(): Promise<void>;
  close?(): Promise<void> | void;
}

export const isStorageAdapter = (s: unknown): s is StorageAdapter =>
  typeof s === "object" && s !== null && typeof (s as StorageAdapter).applyPatch === "function" && typeof (s as StorageAdapter).runQueryLocally === "function" &&
  typeof (s as StorageAdapter).persistPending?.load === "function";
