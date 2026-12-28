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
   * Called under a token that does not say whose it is (a session token, an API key): a hash of it. After a restart it
   * goes out only under that token.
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
   * Optional, for a storage that more than one client writes to (tabs of one browser): which of these mutations are
   * still stored. It only reads. Asked right before mutations of an earlier session are sent: one that is gone was
   * settled by another client, and is not sent again. A storage without it is never asked.
   */
  has?(mids: readonly string[]): readonly string[] | Promise<readonly string[]>;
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
 * is also what clients before 0.12 wrote: what it holds is moved when the queue is loaded, and stays there too until all of it is.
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
  private loaded = false;
  /** What the one key still holds after a load that found no room to move it: also taken out there when it goes. */
  private left = new Set<string>();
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
  async has(mids: readonly string[]): Promise<string[]> {
    // (The one key first: another tab that moves it writes the others before it removes that one.)
    const old = new Set((await this.blob()).map((r) => r.mid));
    const there = await Promise.all(mids.map(async (mid) => old.has(mid) || (this.lists && !!(await this.kv.getItem(this.at(mid))))));
    return mids.filter((_, i) => there[i]);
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
    // What was called here before the first load comes after all that it finds, whatever the clock says.
    const ours = new Set(this.loaded ? [] : this.places.keys());
    this.loaded = true;
    let last = 0;
    for (const [at, { mid }] of all) {
      if (ours.has(mid)) continue;
      this.places.set(mid, at);
      last = Math.max(last, at);
    }
    for (const mid of ours) this.places.set(mid, (last = Math.max(this.places.get(mid)!, last + 1)));
    this.last = Math.max(this.last, last);
    const late = all.filter((e) => e[0] !== this.places.get(e[1].mid));
    for (const e of late) e[0] = this.places.get(e[1].mid)!;
    const blob = await this.blob();
    const moved = new Set(all.map((e) => e[1].mid));
    const old = blob.filter((r) => !moved.has(r.mid));
    // (Older than all of them, unless a client before 0.12 is still open in another tab; and behind the ones that a move
    // cut short did take.)
    let at = Math.min(Date.now(), ...all.map((e) => e[0])) - old.length - 1;
    for (const { mid } of blob) {
      if (!this.places.has(mid)) this.places.set(mid, at + 1);
      at = this.places.get(mid)!;
    }
    try {
      for (const e of late) await kv.setItem(this.at(e[1].mid), this.codec.stringify(e));
      for (const r of old) await kv.setItem(this.at(r.mid), this.codec.stringify([this.place(r.mid), r]));
      if (await kv.getItem(`${this.prefix}:pending`)) await this.drop(`${this.prefix}:pending`);
      this.left.clear();
    } catch {
      // No room for them twice: they stay where they are, and the next load tries again.
      this.left = new Set(blob.map((r) => r.mid));
    }
    return [...all, ...old.map((r): Entry => [this.place(r.mid), r])].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
  }

  /** (Read and written in one go when the store is synchronous: no other writer comes in between.) */
  private async rewrite(f: (list: PendingMutationRecord[]) => PendingMutationRecord[]): Promise<void> {
    const key = `${this.prefix}:pending`;
    const raw = this.kv.getItem(key);
    const list = f(this.list(typeof raw === "string" || !raw ? raw : await raw));
    await (list.length || !this.lists ? this.kv.setItem(key, this.codec.stringify(list)) : this.drop(key));
  }

  private async flush(batch: Map<string, PendingMutationRecord | null>): Promise<Map<string, unknown>> {
    const failed = new Map<string, unknown>();
    if (!this.lists) {
      await this.rewrite((list) => {
        for (const [mid, r] of batch) {
          const i = list.findIndex((x) => x.mid === mid);
          if (!r) list = list.filter((x) => x.mid !== mid);
          else if (i < 0) list.push(r);
          else list[i] = r;
        }
        return list;
      });
      return failed;
    }
    const gone = [...batch.keys()].filter((mid) => batch.get(mid) === null && this.left.has(mid));
    if (gone.length) {
      try {
        await this.rewrite((list) => list.filter((x) => !gone.includes(x.mid)));
        for (const mid of gone) this.left.delete(mid);
      } catch (e) {
        for (const mid of gone) {
          failed.set(mid, e);
          batch.delete(mid);
        }
      }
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
  /** Who asks (null: signed out, or a token that does not say). What was stored for another user is not for this one. */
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
  /**
   * Remember who local queries run as (null on sign-out, told at every `setAuth(undefined)`: with nobody remembered, what
   * was stored without an owner is to go).
   */
  setIdentity?(identity: LocalIdentity | null): Promise<void> | void;
  readonly sync?: readonly SyncSpec[];
  /** Wait for queued writes. */
  flush?(): Promise<void>;
  close?(): Promise<void> | void;
}

export const isStorageAdapter = (s: unknown): s is StorageAdapter =>
  typeof s === "object" && s !== null && typeof (s as StorageAdapter).applyPatch === "function" && typeof (s as StorageAdapter).runQueryLocally === "function" &&
  typeof (s as StorageAdapter).persistPending?.load === "function";
