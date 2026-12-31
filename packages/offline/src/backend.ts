// The storage seam under the generic offline store (store.ts). A backend persists five things — metadata, the
// pending mutation queue, query records, their diff logs, and replicated rows per shard — and serves synchronous
// reads of one shard's rows to `runLocalQuery`. Backends: memory (memory.ts), SQLite (sqlite.ts, expo-sqlite.ts,
// sqlite-wasm.ts / opfs), IndexedDB (indexeddb.ts), TinyBase (tinybase.ts).

import type { LocalIdentity, PendingMutationRecord, QueryUpdate } from "@freecorps/ember-client";
import type { Doc, LocalReader } from "@freecorps/ember-server";
import { encodeJson, type RowDiff, type ValueDiff } from "@freecorps/ember-values";

/** The last server value of one subscribed query, and the replicated rows it owns. */
export interface QueryRecord {
  /** `${shard}\u0000${fn}\u0000${argsJson}` */
  key: string;
  shard: string;
  fn: string;
  args: Record<string, unknown>;
  argsJson: string;
  /**
   * The value (the base of the log when entries follow). With `refs`, the replicated documents in it are stored
   * as row references `{ _id, $row: 1 }` and read back from the replicated rows.
   */
  value: unknown;
  version: number;
  /** The shard epoch of `version` (absent in records written before it, or when the client did not know it). */
  epoch?: string;
  /** The identity tag the shard gave the value (`resume.ik`). */
  ik?: string;
  /**
   * Whose value it is (`ownerKey`: `"anon"` signed out; `"?"` when the client could not tell, never shown). A cached
   * value is only shown, and resumed, under its owner. Absent in records written before it (shown as before, never
   * resumed).
   */
  owner?: string;
  /** ms; refreshed on every server value (retention / eviction). */
  updatedAt: number;
  /** `_id`s of the complete documents in `value` (rows owned by this record). */
  ids: string[];
  /** `value` holds row references (format 2). Absent in records written before it. */
  refs?: true;
  /** Encoded size of `value` (bounds the log: entries never outgrow the base). */
  size?: number;
  /**
   * `valueFingerprint` of the full value (not of the stored skeleton). Absent in records written before it: unknown,
   * so the next value is written whatever it is.
   */
  fp?: string;
  /**
   * Who says whose the value is. 1: a version that keeps the rules of contracts.md "One user at a time". 0: an older one,
   * and `sweep` has looked at it and kept it: shown, not resumed from. Absent: an older one (it drops the field when it
   * writes the record again), not looked at yet.
   */
  rules?: 0 | 1;
}

/**
 * One appended change of a record: the row (or value) diff from the previous stored value (references stay references), the
 * new version, and the owned ids that came and went. Replayed over `QueryRecord.value` on open, in `seq` order;
 * a `put` of the record (compaction) removes its entries.
 */
export interface QueryLogEntry {
  key: string;
  seq: number;
  /** A row diff (a doc array) or a value diff (an object holding doc arrays, e.g. `{page}`). */
  diff: RowDiff | ValueDiff;
  version: number;
  epoch?: string;
  ik?: string;
  owner?: string;
  updatedAt: number;
  add: string[];
  remove: string[];
  /**
   * `encodeJson(diff).length`, stored so opening does not encode every entry again to bound the log. Absent in
   * entries written before it (computed on open, as before).
   */
  bytes?: number;
  /** `valueFingerprint` of the full value after this entry (absent in entries written before it: unknown). */
  fp?: string;
  /** As `QueryRecord.rules`, of the value after this entry. */
  rules?: 0 | 1;
}

/** One atomic write to a shard: query records, their log, and the rows they own. */
export interface Commit {
  /** Records written whole (their log entries are removed). */
  put?: QueryRecord[];
  /** Record keys to remove (with their log). */
  drop?: string[];
  append?: QueryLogEntry[];
  upsert?: Array<{ table: string; doc: Doc }>;
  delete?: Array<{ table: string; id: string }>;
  /** Everything of the shard goes, whoever wrote it: records, log and rows, also what is not in `drop` and `delete`. */
  all?: true;
  /**
   * For a backend with `holder`: only if the tag of the shard's entry is still this one (null: it has no entry). Else nothing
   * is written, and `commit` answers `false`: another tab has the shard now.
   */
  was?: string | null;
  /** With `was`: and only if nobody has committed since the entry had this `n`. */
  at?: number;
  /** With `was` and `append`: the `n` that this store saw last. With another one on the disk, `onto` is looked at. */
  seen?: number;
  /** The records that `append` changes, by key: see `follows`. */
  onto?: Map<string, Onto>;
  /** The tag of the shard's entry from now on. */
  now?: string;
  /** With the rest, last: the rows that no stored record holds go (`OfflineBackend.prune`). */
  prune?: true;
}

/**
 * Reads of one shard. Async stores serve what they have fetched and record the rest as misses (throwing
 * `NeedData` so the query stops early); the store then calls `fetch()` and runs the query again.
 */
export interface BackendReader extends LocalReader {
  readonly misses?: number;
  fetch?(): Promise<void>;
}

/**
 * What a shard says of whose rows it holds. `tag`: opaque to the backend; another one when they are somebody else's. `n`: one
 * more with every commit that has `was` or `now`.
 */
export type HolderEntry = { tag: string; n: number };

/** Which value a record has: after its log, as its last entry says. */
export type Stamp = { version: number } & { [K in "epoch" | "ik" | "owner" | "fp"]?: string | undefined };

/** `from`: the value that a commit's first entry of a record is a diff of. `whole`: the record with its last one's. */
export type Onto = { from: Stamp; whole(): QueryRecord };

/** What a shard has on the disk, all of one moment. */
export type StoredShard = { queries: QueryRecord[]; log?: QueryLogEntry[]; holder?: HolderEntry | null };

/** Rows a backend saw change outside `commit` (another writer of a shared store): tables per shard. */
export type ExternalChange = { shard: string; tables: string[] };

export interface OfflineBackend {
  /**
   * Open / migrate (a schema change the planner refuses resets the replica; pending survives). `lazy`: shards whose
   * records were left out (read with `openShard` when the store first needs one of them), so opening — what the
   * client's `hello` waits for — does not read every shard.
   */
  open(): Promise<{ meta: Record<string, string>; queries: QueryRecord[]; log?: QueryLogEntry[]; lazy?: string[]; holders?: Record<string, HolderEntry> }>;
  /** With `lazy` from `open()`, or `holder`: the records and log of one shard, as they are on the disk by now, and its entry. */
  openShard?(shard: string): Promise<StoredShard> | StoredShard;
  /**
   * Optional, for a storage that several tabs may open without `coordinateTabs`: a shard's entry, as it is on the disk by
   * now. Needs `openShard`, and a `commit` that compares (`Commit.was`, `onto`), writes it (`now`) and prunes, all in its transaction.
   */
  holder?(shard: string): Promise<HolderEntry | null> | HolderEntry | null;
  setMeta(key: string, value: string | null): Promise<void> | void;
  loadPending(): Promise<PendingMutationRecord[]> | PendingMutationRecord[];
  putPending(record: PendingMutationRecord): Promise<void> | void;
  removePending(mid: string): Promise<void> | void;
  /**
   * Optional, for a store that several tabs may write to: which of these are still in the queue (it only reads). The
   * client asks before it sends mutations of an earlier session (`PendingStorage.has`).
   */
  hasPending?(mids: readonly string[]): Promise<string[]> | string[];
  /**
   * Optional: the writes of one batch of the pending queue (`record`: put; none: remove), one per mid, in order, in
   * one transaction — all of them or none. Without it the store calls `putPending`/`removePending` one by one.
   */
  batchPending?(ops: ReadonlyArray<PendingOp>): Promise<void> | void;
  /** With `holder`: the shard's entry after it, or `false` if it was not as the commit says (`Commit.was`). (Nothing: `holder` is asked.) */
  commit(shard: string, c: Commit): Promise<HolderEntry | null | false | void> | HolderEntry | null | false | void;
  /** Optional: at least every shard with something on the disk by now, whoever wrote it (another tab, too). */
  storedShards?(): Promise<string[]> | string[];
  /**
   * Optional, for `clear()` alone, when the commit that empties the shard failed with `why`: deletes all that is stored of
   * it, readable or not. `false`: it did not, and the shard is as it was.
   */
  discard?(shard: string, why: unknown): Promise<boolean> | boolean;
  /** Optional, at the end of a `clear()`: what is left on the disk of values deleted earlier goes, as far as it can. It does not throw. */
  cleared?(): Promise<void> | void;
  /**
   * Optional: deletes the rows of a shard that no stored record holds, by what the disk says and not the caller, in one
   * transaction. Not for a backend whose tables the app writes to as well (TinyBase): such a row may be the app's.
   */
  prune?(shard: string): Promise<void> | void;
  reader(shard: string): BackendReader;
  /** Optional: report row changes made by someone else (e.g. the app writing to a shared TinyBase store). */
  onExternalChange?(listener: (c: ExternalChange) => void): () => void;
  close(): Promise<void> | void;
}

/** One write of the pending queue (`OfflineBackend.batchPending`): a put with `record`, a remove without. */
export type PendingOp = { mid: string; record?: PendingMutationRecord };

/** Thrown by async readers on a miss (see `BackendReader`). */
export class NeedData extends Error {
  constructor() {
    super("offline store: data not loaded yet");
    this.name = "NeedData";
  }
}

export const recordKey = (shard: string, fn: string, argsJson: string): string => `${shard}\u0000${fn}\u0000${argsJson}`;

/** The ids of the rows that stored records hold. `log`: their entries, each record's in order. */
export function heldIds(queries: readonly QueryRecord[], log: readonly QueryLogEntry[]): Set<string> {
  const by = new Map(queries.map((r) => [r.key, new Set(r.ids)]));
  for (const e of log) {
    const ids = by.get(e.key);
    for (const id of e.add) ids?.add(id);
    for (const id of e.remove) ids?.delete(id);
  }
  return new Set([...by.values()].flatMap((ids) => [...ids]));
}

/** Whether a commit may be written over the entry that the shard has. */
export const inStep = (entry: HolderEntry | null, c: Commit): boolean =>
  c.was === undefined || ((entry?.tag ?? null) === c.was && (c.at === undefined || c.at === (entry?.n ?? 0)));

/**
 * What to do with the entries that a commit appends to a record, where another tab has committed since this store saw the
 * shard. `now`: what the record has on the disk by now (null: it is not there), and `seq` of its last entry. The entries are
 * diffs: they are only right after the very value they were made from (`append`). Else the record is written whole, and not
 * at all where the other tab has stored the same value.
 */
export function follows(entries: readonly QueryLogEntry[], from: Stamp, now: Stamp | null, seq: number): "append" | "whole" | "there" {
  const last = entries.at(-1)!;
  const same = (a: Stamp, b: Stamp) => a.fp !== undefined && a.fp === b.fp && a.version === b.version && a.epoch === b.epoch;
  if (now && same(now, last) && now.owner === last.owner && now.ik === last.ik) return "there";
  return now && same(now, from) && entries[0]!.seq > seq ? "append" : "whole";
}

/** The entries of a commit by record. */
export function entriesByKey(c: Commit): Map<string, QueryLogEntry[]> {
  const by = new Map<string, QueryLogEntry[]>();
  for (const e of c.append ?? []) {
    const list = by.get(e.key);
    if (list) list.push(e);
    else by.set(e.key, [e]);
  }
  return by;
}

/** Whether `Commit.onto` has to be looked at: somebody else has committed since. */
export const isBehind = (entry: HolderEntry | null, c: Commit): boolean => c.onto !== undefined && c.seen !== (entry?.n ?? 0);

/** The entry of a shard after a commit. */
export const entryAfter = (entry: HolderEntry | null, c: Commit): HolderEntry | null =>
  c.now !== undefined || (entry && c.was !== undefined) ? { tag: c.now ?? entry!.tag, n: (entry?.n ?? 0) + 1 } : entry;

export const randomId = (): string =>
  typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

/** The owner of a value whose identity the client could not tell: matches no request. */
export const UNKNOWN_OWNER = "?";

/** Who a stored value belongs to (the client's key for it: `"anon"` signed out). */
export const ownerKey = (id: LocalIdentity | null): string => (id ? `u\u0000${id.issuer ?? ""}\u0000${id.subject}` : "anon");

/** An update as a server (`remote.ts`) hands it over. `older`: from a tab of 0.12.2 or before, whose word on whose it is may be wrong. */
export type ServedUpdate = QueryUpdate & { older?: true };

/** The owner `OfflineStore.applyPatch` records for an update (undefined: none, as an older client wrote it). */
export const updateOwner = (u: { identity?: LocalIdentity | null; ownerUnknown?: true }): string | undefined =>
  u.ownerUnknown ? UNKNOWN_OWNER : u.identity !== undefined ? ownerKey(u.identity) : undefined;

/**
 * A cheap fingerprint of a query value: a 53-bit structural hash (cyrb53's mixing over 32-bit words), memoized per
 * object (`WeakMap`), so a value that reuses the objects of an earlier one (the client keeps every unchanged row by
 * identity) is hashed in O(changed rows). Values are immutable: an object is never changed after it was handed over.
 * It follows the wire encoding (`encodeJson`): equal encodings hash alike (object keys in order, `undefined` fields
 * left out, `-0`, `NaN`, bigint and bytes apart from numbers and strings). Two values with the same fingerprint are
 * the same value but for a collision (about 2^-53); where that would skip a write (`OfflineStore.applyPatch`), the
 * values are compared in full first (`sameValue`). Prefixed `s`: never equal to the encoding-hash fingerprints older
 * versions stored (`<length>.<hash>`), which then just do not match once.
 */
export function valueFingerprint(value: unknown): string {
  return `s${hashValue(value).toString(36)}`;
}

/** `valueFingerprint` of an already encoded value (the format older versions stored; kept for callers of it). */
export function fingerprintOfJson(json: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  const n = json.length;
  let i = 0;
  // Two UTF-16 units per step (one 32-bit word): half the multiplications of cyrb53's per-unit loop.
  for (; i + 1 < n; i += 2) {
    const c = json.charCodeAt(i) | (json.charCodeAt(i + 1) << 16);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  if (i < n) {
    const c = json.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${n.toString(36)}.${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
}

/** Whether `value` has fingerprint `fp`, in either format (a record or notice of an older version: `<length>.<hash>`). */
export function hasFingerprint(value: unknown, fp: string): boolean {
  // By the dot, not the `s` prefix: an older one starts with its length in base 36, which can be `s` too (28).
  return fp.includes(".") ? fingerprintOfJson(encodeJson(value)) === fp : valueFingerprint(value) === fp;
}

/** Hash of each object (array, plain object, bytes) already seen: its value never changes. */
const hashes = new WeakMap<object, number>();
/** Field names repeat across rows: their hashes, computed once. */
const keyHashes = new Map<string, number>();
const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);
const TWO32 = 4294967296;

/** cyrb53's finalization of two lanes into a 53-bit number. */
function finish(h1: number, h2: number): number {
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return TWO32 * (2097151 & h2) + (h1 >>> 0);
}

function hashString(s: string, tag: number): number {
  let h1 = 0xdeadbeef ^ tag;
  let h2 = 0x41c6ce57 ^ Math.imul(tag, 0x9e3779b1);
  const n = s.length;
  let i = 0;
  for (; i + 1 < n; i += 2) {
    const c = s.charCodeAt(i) | (s.charCodeAt(i + 1) << 16);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  if (i < n) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ n, 2654435761);
  h2 = Math.imul(h2 ^ n, 1597334677);
  return finish(h1, h2);
}

/** The structural hash under `valueFingerprint` (a non-negative integer below 2^53). */
export function hashValue(x: unknown): number {
  switch (typeof x) {
    case "string":
      return hashString(x, 1);
    case "number": {
      // Object.is semantics, as the encoding: -0 is not 0, every NaN is one value.
      if (x !== x) return 0x2f1a3;
      // The two words read right after the write, before anything else could use the shared buffer.
      f64[0] = x;
      const lo = u32[0]!;
      const hi = u32[1]!;
      return finish(Math.imul(0x51ed27 ^ lo, 2654435761), Math.imul(0x2b3d ^ hi, 1597334677));
    }
    case "boolean":
      return x ? 0x3a11 : 0x3a12;
    case "bigint":
      return hashString(x.toString(), 4);
    case "undefined":
      return 0x3a13;
    case "object": {
      if (x === null) return 0x3a14;
      const known = hashes.get(x);
      if (known !== undefined) return known;
      let h1: number;
      let h2: number;
      if (x instanceof Uint8Array) {
        h1 = 0x6a09e667;
        h2 = 0xbb67ae85;
        for (let i = 0; i < x.length; i++) {
          h1 = Math.imul(h1 ^ x[i]!, 2654435761);
          h2 = Math.imul(h2 ^ x[i]!, 1597334677);
        }
        h1 = Math.imul(h1 ^ x.length, 2654435761);
        h2 = Math.imul(h2 ^ x.length, 1597334677);
      } else if (Array.isArray(x)) {
        h1 = 0x3c6ef372;
        h2 = 0xa54ff53a;
        for (let i = 0; i < x.length; i++) {
          // `undefined` in an array encodes as null.
          const c = x[i] === undefined ? 0x3a14 : hashValue(x[i]);
          h1 = Math.imul(h1 ^ (c >>> 0), 2654435761);
          h2 = Math.imul(h2 ^ ((c / TWO32) | 0), 1597334677);
        }
        h1 = Math.imul(h1 ^ x.length, 2654435761);
      } else {
        h1 = 0x510e527f;
        h2 = 0x9b05688c;
        const o = x as Record<string, unknown>;
        let n = 0;
        for (const k of Object.keys(o)) {
          const v = o[k];
          // Left out of the encoding.
          if (v === undefined) continue;
          let kh = keyHashes.get(k);
          if (kh === undefined) {
            if (keyHashes.size >= 4096) keyHashes.clear();
            keyHashes.set(k, (kh = hashString(k, 2)));
          }
          const c = hashValue(v);
          h1 = Math.imul(h1 ^ (kh >>> 0), 2654435761);
          h2 = Math.imul(h2 ^ ((kh / TWO32) | 0), 1597334677);
          h1 = Math.imul(h1 ^ (c >>> 0), 2654435761);
          h2 = Math.imul(h2 ^ ((c / TWO32) | 0), 1597334677);
          n++;
        }
        h1 = Math.imul(h1 ^ n, 2654435761);
      }
      const h = finish(h1, h2);
      hashes.set(x, h);
      return h;
    }
    default:
      return 0x3a15;
  }
}

/**
 * Whether two values encode alike (`encodeJson`), compared in full: the check behind a fingerprint that matches. Shared
 * objects compare by identity first. Conservative where the encoding is lenient (`undefined` against `null` in an
 * array): "different" only costs a write.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return typeof a !== "number" || Object.is(a, b);
  if (typeof a !== typeof b) return false;
  if (typeof a === "number") return Object.is(a, b);
  if (typeof a !== "object" || a === null || b === null) return false;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  const arr = Array.isArray(a);
  if (arr !== Array.isArray(b)) return false;
  if (arr) {
    const x = a as unknown[];
    const y = b as unknown[];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (!sameValue(x[i], y[i])) return false;
    return true;
  }
  // Own enumerable keys with a value, in order (the encoding's order).
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  let kx = Object.keys(x);
  let ky = Object.keys(y);
  if (kx.length !== ky.length || kx.some((k) => x[k] === undefined) || ky.some((k) => y[k] === undefined)) {
    kx = kx.filter((k) => x[k] !== undefined);
    ky = ky.filter((k) => y[k] !== undefined);
    if (kx.length !== ky.length) return false;
  }
  for (let i = 0; i < kx.length; i++) {
    const k = kx[i]!;
    if (ky[i] !== k || !sameValue(x[k], y[k])) return false;
  }
  return true;
}

/**
 * What a store just made durable (`OfflineStore.onSaved`): records written, as `[key, version, epoch, owner, fp,
 * freshUntil]`, and records dropped. The leader tab broadcasts it, so the other tabs skip handing it a value it
 * already stored. `fp` is the stored value's `valueFingerprint`; `freshUntil` (ms) is when the store stops skipping
 * that value again (it rewrites it then, so the record does not expire). Both are absent in notices of an older
 * leader: an equal version is then always handed over.
 */
export interface SavedNotice {
  put: Array<[key: string, version: number, epoch: string | null, owner: string | null, fp?: string | null, freshUntil?: number | null]>;
  drop: string[];
}
