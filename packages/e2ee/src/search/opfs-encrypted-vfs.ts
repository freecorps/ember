/**
 * Opt-in persistent search index (`persistentEncryptedIndex`, docs/design/e2ee.md §8.2 item 4, for >100k documents):
 * the in-memory FTS5 database (`fts.ts`) checkpointed to OPFS as AES-256-GCM pages, so a reload restores the index
 * instead of decrypting the whole corpus again. Not one plaintext byte is written: every page is sealed before it
 * leaves RAM.
 *
 * Layout (names in a `BlobStore`, by default an OPFS directory):
 *   <name>.m               the manifest: { size, pageSize, pages: [{ ver, id, h }] } sealed under the manifest key
 *   <name>.p<i>.<ver>.<id> page i of the database image, version ver, an id per write: IV (12) ‖ AES-GCM(page); the
 *                          id is `<12 hex: the writer's clock, ms>-<16 hex: random>` (before: 16 hex, still read)
 *   <name>.legacy.<tail>   an authenticated cleanup marker for an untimed page, removed after that page is deleted
 * Each page's AAD binds `(name, i, ver, id)`, and the manifest (itself authenticated) binds every page's version, id
 * and the SHA-256 of its blob: a page moved, replayed from another version or swapped with another file fails. A
 * checkpoint rewrites only the pages whose plaintext changed (their digests are kept in RAM, never on disk), each to a
 * NEW blob (never one a committed manifest names), then the manifest, then removes the blobs it superseded: a crash,
 * or a failure, in between leaves the previous checkpoint whole. A cleanup that fails after the manifest is published
 * does not fail the save (the checkpoint IS published): `save` resolves `{ cleanup: "failed" }` and the next save
 * removes them. Writers:
 * - with a lock per index (`navigator.locks`, every browser with OPFS; or `lock`), `load` and `save` are exclusive: a
 *   save that finds another writer's manifest (another tab checkpointed since) rewrites every page instead of reusing
 *   its own, and the cleanup removes every blob of the index the manifest does not name (a failed save's, a crashed
 *   writer's, another tab's superseded ones);
 * - without one (`lock: null`, or no `navigator.locks`), saves are last-writer-wins and the cleanup never removes a
 *   blob another writer's manifest may name: every save writes ALL its pages to new blobs (it reuses none, not even
 *   its own: a reused page would be as old as its first write, and another writer's age sweep could remove it before
 *   this save's manifest names it), and removes right away only the blobs it wrote itself (and the replaced manifest's
 *   pages with an id from before ids had a time, which no age sweep can judge) that are superseded and not named by
 *   the manifest it reads back right after publishing; every other page blob no manifest names (another
 *   writer's superseded ones, a crashed writer's, a failed cleanup's after `forget()`) is swept once it is
 *   `orphanGraceMs` old by the time in its id (default 10 minutes). A page another writer is writing right now is
 *   fresh, so it stays until its manifest names it, PROVIDED every save publishes within `orphanGraceMs` of starting
 *   (a slower one may find a page of its own removed: use a lock where that bound cannot be guaranteed). Nothing is
 *   removed when the manifest read back does not open (or is gone): nothing tells what it names. A load that meets a
 *   blob removed under it fails (`E2eeDecryptFailed`): `destroy()` and backfill, never a wrong index.
 *
 * Not detected: a manifest replayed as a whole with its own pages (the disk rolled back to an older checkpoint). The
 * index comes back older: edits revert until the incremental updates or a backfill write the newer versions, and
 * DOCUMENTS DELETED SINCE COME BACK in local search until a delete reaches the index: an incremental `removed`, or a
 * `complete` feed that no longer lists them AFTER one that did in the same session (a complete feed removes the ids of
 * the last snapshot it applied, its baseline; after a restart it has none, so its first snapshot removes nothing). A
 * backfill never removes them. Where that matters, `destroy()` the persisted index and backfill again instead of
 * restoring.
 *
 * Deviation from §8.2 ("VFS cifrado por página"): this is a checkpointed image, not a live SQLite VFS. SQLite still
 * runs on `:memory:` (the default path, unchanged); the persistence is a periodic, page-granular, encrypted snapshot
 * of it (`FtsPort.checkpoint()`), which needs no VFS plumbing in the Worker and keeps the zero-plaintext-at-rest
 * property the same way.
 *
 * Key: 32 bytes the app keeps as safely as its other device secrets (`deriveSearchIndexKey` from a secret of the
 * custody: never the Scope Keys, never stored next to the index). Locking forgets it (`forget()`); the encrypted
 * files stay (ciphertext) unless the app removes them (`destroy()`).
 */
import { aesGcmDecrypt, aesGcmEncrypt, GCM_IV_LENGTH } from "../crypto/aes.ts";
import { concat, constantTimeEqual, fromUtf8, hex, utf8, zeroize, type Bytes } from "../crypto/bytes.ts";
import { hkdf, sha256 } from "../crypto/hkdf.ts";
import { randomBytes, type CryptoProvider } from "../crypto/provider.ts";
import { assertBytes, decryptFailed, invalidInput, locked } from "../errors.ts";

/** Where the sealed pages live: an OPFS directory (`opfsBlobStore`), memory (tests), or anything with these calls. */
export interface BlobStore {
  get(name: string): Promise<Uint8Array | null>;
  put(name: string, bytes: Uint8Array): Promise<void>;
  delete(name: string): Promise<void>;
  list(): Promise<string[]>;
}

/** The persistence of one index database (what `serveMemoryFts({ persistence })` / `inlineFts` take per key). */
export interface EncryptedIndexStore {
  /** The image of the last checkpoint (decrypted, in RAM: the caller imports then zeroizes it), or null. */
  load(): Promise<Uint8Array | null>;
  /**
   * Seals and writes the pages of `image` that changed since the last load / save, then publishes the manifest.
   * Resolved: published. `cleanup: "failed"`: the superseded blobs could not all be removed (retried by the next save).
   */
  save(image: Uint8Array): Promise<{ pages: number; written: number; cleanup: "done" | "failed" }>;
  /** Zeroizes the key (a lock): every later call fails. */
  forget(): void;
  /** Removes every blob of this index. */
  destroy(): Promise<void>;
}

const LABEL = "ember-e2ee:v1:search-index";
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const SEARCH_INDEX_PAGE_SIZE = 64 * 1024;

/**
 * A 32-byte index key from a device / custody secret, BOUND to whose index it is: the user, the org and the chain
 * generation (HKDF, its own label and those three in the info: another user, org or generation on the device derives
 * another key, so an index written for one never opens for another).
 */
export function deriveSearchIndexKey(secret: Uint8Array, bind: { userId: string; orgId: string; chainGen: number }): Bytes {
  if (!(secret instanceof Uint8Array) || secret.length < 32) throw invalidInput("key", "length", { expected: 32, got: secret instanceof Uint8Array ? secret.length : 0 });
  if (typeof bind?.userId !== "string" || !bind.userId || typeof bind.orgId !== "string" || !bind.orgId || !Number.isSafeInteger(bind.chainGen) || bind.chainGen < 0) throw invalidInput("key", "type");
  return hkdf(secret, undefined, framed(utf8(LABEL), utf8(bind.userId), utf8(bind.orgId), utf8(String(bind.chainGen))), 32);
}

/** Length-prefixed parts (4-byte big-endian length each). */
function framed(...parts: Uint8Array[]): Bytes {
  const out: Uint8Array[] = [];
  for (const p of parts) {
    const n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, p.length);
    out.push(n, p);
  }
  return concat(...out);
}

type Manifest = { v: 1; size: number; pageSize: number; pages: { ver: number; id: string; h: string }[] };

/** A lock per index name (exclusive writers): `navigator.locks` when the platform has one, else none. */
type Lock = <T>(name: string, f: () => Promise<T>) => Promise<T>;
const platformLock = (): Lock | null => {
  const locks = (globalThis as { navigator?: { locks?: { request(n: string, f: () => Promise<unknown>): Promise<unknown> } } }).navigator?.locks;
  return locks ? (n, f) => locks.request(`ember-e2ee-search:${n}`, f) as Promise<Awaited<ReturnType<typeof f>>> : null;
};
/** A page blob's id: `<12 hex: ms>-<16 hex>`, or the earlier 16 hex (no time: never swept by age). */
const ID = /^(?:[0-9a-f]{12}-)?[0-9a-f]{16}$/;
/** The tail of a page blob's name after `<name>.p`: index, version, and the id's time when it has one. */
const PAGE_TAIL = /^(\d+)\.(\d+)\.(?:([0-9a-f]{12})-)?[0-9a-f]{16}$/;
/** `orphanGraceMs`' default: a page blob no manifest names is swept (without a lock) once this old. */
const ORPHAN_GRACE_MS = 10 * 60_000;

/**
 * The encrypted persistence of the index `name` in `blobs` under `key` (32 bytes, copied; zeroize yours). Pass it to
 * `serveMemoryFts(self, open, { persistence: (key) => persistentEncryptedIndex({ blobs, key, name }) })`.
 */
export function persistentEncryptedIndex(o: {
  blobs: BlobStore;
  key: Uint8Array;
  name: string;
  pageSize?: number;
  provider?: CryptoProvider;
  /** The exclusive lock per index (default `navigator.locks`); null: none (the cleanup of the module comment). */
  lock?: Lock | null;
  /**
   * Without a lock: how old (by the time in its id) a page blob no manifest names must be before a save sweeps it
   * (default 10 minutes). Above the longest a save may take from its start to publishing its manifest: a slower save
   * may find a page of its own removed (use a lock where that bound cannot be guaranteed).
   */
  orphanGraceMs?: number;
  /** The clock page ids carry and the sweep compares against (ms; default `Date.now`). */
  now?: () => number;
}): EncryptedIndexStore {
  assertBytes(o.key, 32, "key");
  if (typeof o.name !== "string" || !NAME.test(o.name)) throw invalidInput("search", "format");
  const grace = o.orphanGraceMs ?? ORPHAN_GRACE_MS;
  if (!Number.isSafeInteger(grace) || grace < 0) throw invalidInput("search", "range");
  const now = o.now ?? Date.now;
  const pageSize = o.pageSize ?? SEARCH_INDEX_PAGE_SIZE;
  if (!Number.isSafeInteger(pageSize) || pageSize < 512 || pageSize > 1 << 24) throw invalidInput("length", "range");
  const name = o.name;
  const base = new Uint8Array(o.key);
  const pageKey: Bytes = hkdf(base, undefined, utf8(`${LABEL}:page:${name}`), 32);
  const manifestKey: Bytes = hkdf(base, undefined, utf8(`${LABEL}:manifest:${name}`), 32);
  zeroize(base);
  const opts = o.provider ? { provider: o.provider } : {};
  let gone = false;
  /** Per page of the last image loaded or saved: its version, blob id, the digest of its PLAINTEXT (RAM only), blob hash. */
  let state: { ver: number; id: string; plain: Bytes; h: string }[] = [];
  /** The hash of the manifest blob `state` belongs to (null: none yet): another writer's means `state` is not reusable. */
  let known: string | null = null;
  const lock = o.lock === undefined ? platformLock() : o.lock;
  const exclusive = lock !== null;
  // Without a shared lock, this instance's own calls still run one at a time (a save never interleaves with its own
  // other save, load or destroy: they share `owned` and `state`).
  let queue: Promise<unknown> = Promise.resolve();
  const locked_ = <T>(f: () => Promise<T>): Promise<T> => {
    if (lock) return lock(name, f);
    const r = queue.then(f);
    queue = r.catch(() => undefined);
    return r;
  };
  /** Without a lock: the blobs this store wrote (it alone removes them before the age sweep). */
  const owned = new Set<string>();
  const drop = (xs: typeof state) => {
    for (const p of xs) if (!state.includes(p)) zeroize(p.plain);
  };
  const live = () => {
    if (gone) throw locked("cancelled");
  };
  const pageAad = (i: number, ver: number, id: string) => framed(utf8(`${LABEL}:page`), utf8(name), utf8(String(i)), utf8(String(ver)), utf8(id));
  const manifestAad = framed(utf8(`${LABEL}:manifest`), utf8(name));
  const legacyPrefix = `${name}.legacy.`;
  const legacyMarker = (f: string) => legacyPrefix + f.slice(name.length + 2);
  const legacyAad = (f: string) => framed(utf8(`${LABEL}:legacy`), utf8(f));
  const blob = (i: number, ver: number, id: string) => `${name}.p${i}.${ver}.${id}`;
  /** A new page id: the writer's clock (12 hex digits of ms) and 64 random bits. */
  const newId = () => `${Math.max(0, Math.floor(now())).toString(16).padStart(12, "0").slice(-12)}-${hex(randomBytes(8))}`;
  /** The time in a page blob's id (ms), or null: not a page blob of this index, or an id from before ids had one. */
  const bornAt = (f: string): number | null => {
    if (!f.startsWith(`${name}.p`)) return null;
    const m = PAGE_TAIL.exec(f.slice(name.length + 2));
    return m && m[3] !== undefined ? parseInt(m[3], 16) : null;
  };
  /** A page blob of this index with an id from before ids had a time (never swept by age). */
  const legacyPage = (f: string): boolean => {
    if (!f.startsWith(`${name}.p`)) return false;
    const m = PAGE_TAIL.exec(f.slice(name.length + 2));
    return m !== null && m[3] === undefined;
  };

  const seal = async (key: Uint8Array, plain: Uint8Array, aad: Uint8Array): Promise<Bytes> => {
    const iv = randomBytes(GCM_IV_LENGTH);
    return concat(iv, await aesGcmEncrypt(key, iv, plain, aad, opts));
  };
  const open = async (key: Uint8Array, b: Uint8Array, aad: Uint8Array): Promise<Bytes> => {
    if (b.length < GCM_IV_LENGTH + 16) throw decryptFailed({ stage: "search" });
    return aesGcmDecrypt(key, b.subarray(0, GCM_IV_LENGTH), b.subarray(GCM_IV_LENGTH), aad, opts);
  };

  /**
   * The blobs the manifest on disk names (another writer's, published since). Unreadable, or gone (a `destroy()`
   * meanwhile): refused, so the cleanup removes nothing (fail-closed: what the live manifest names is unknown).
   */
  const namedOnDisk = async (m?: Uint8Array): Promise<Set<string>> => {
    const bytes = m ?? (await o.blobs.get(`${name}.m`));
    if (!bytes) throw decryptFailed({ stage: "search" });
    const manifest = JSON.parse(fromUtf8(await open(manifestKey, bytes, manifestAad))) as Manifest;
    if (!Array.isArray(manifest.pages)) throw decryptFailed({ stage: "search" });
    return new Set(manifest.pages.map((p, i) => blob(i, p.ver, p.id)));
  };

  return {
    load: () =>
      locked_(async () => {
        live();
        const m = await o.blobs.get(`${name}.m`);
        if (!m) return null;
        const manifest = JSON.parse(fromUtf8(await open(manifestKey, m, manifestAad))) as Manifest;
        live();
        if (manifest.v !== 1 || manifest.pageSize !== pageSize || !Array.isArray(manifest.pages) || !Number.isSafeInteger(manifest.size) || manifest.size > manifest.pages.length * pageSize) throw decryptFailed({ stage: "search" });
        const image = new Uint8Array(manifest.size);
        const next: typeof state = [];
        try {
          for (let i = 0; i < manifest.pages.length; i++) {
            const p = manifest.pages[i]!;
            if (typeof p.id !== "string" || !ID.test(p.id)) throw decryptFailed({ stage: "search" });
            const b = await o.blobs.get(blob(i, p.ver, p.id));
            // The blob the manifest names, byte for byte (its hash is authenticated by the manifest).
            if (!b || !constantTimeEqual(utf8(hex(sha256(b))), utf8(p.h))) throw decryptFailed({ stage: "search" });
            const plain = await open(pageKey, b, pageAad(i, p.ver, p.id));
            image.set(plain.subarray(0, Math.max(0, Math.min(plain.length, manifest.size - i * pageSize))), i * pageSize);
            next.push({ ver: p.ver, id: p.id, plain: sha256(plain), h: p.h });
            zeroize(plain);
            live();
          }
        } catch (e) {
          image.fill(0);
          drop(next);
          throw e;
        }
        for (const p of state) zeroize(p.plain);
        // Without a lock, no page is reused (see the module comment): only the versions are kept.
        state = exclusive ? next : (drop(next), []);
        known = hex(sha256(m));
        return image;
      }),

    save: (image) =>
      locked_(async () => {
        live();
        // Another writer (another tab) published since `state` was read: none of its pages is reused.
        const cur = await o.blobs.get(`${name}.m`);
        if ((cur ? hex(sha256(cur)) : null) !== known) {
          for (const p of state) zeroize(p.plain);
          state = [];
        }
        // Without a lock: the pages with an id from before ids had a time that the manifest this save replaces names
        // (no age to sweep them by). No save of this build writes one and, without a lock, none reuses one: removed
        // once superseded. Best effort: a manifest that does not open leaves them.
        const legacy = new Set<string>();
        if (!exclusive && cur) {
          try {
            for (const f of await namedOnDisk(cur)) if (legacyPage(f)) legacy.add(f);
          } catch {
            // nothing known of it: nothing removed for it
          }
        }
        live();
        const n = Math.ceil(image.length / pageSize);
        const next: typeof state = [];
        let written = 0;
        try {
          for (let i = 0; i < n; i++) {
            const page = image.subarray(i * pageSize, Math.min(image.length, (i + 1) * pageSize));
            const d = sha256(page);
            const prev = state[i];
            // Without a lock nothing is reused: every page this save's manifest names is as fresh as the save.
            if (exclusive && prev && constantTimeEqual(prev.plain, d)) {
              zeroize(d);
              next.push(prev);
              continue;
            }
            const ver = (prev?.ver ?? 0) + 1;
            const id = newId();
            const entry = { ver, id, plain: d, h: "" };
            next.push(entry);
            const b = await seal(pageKey, page, pageAad(i, ver, id));
            live();
            // A new blob: never one the committed manifest names (an interrupted save leaves it whole).
            // (With a lock the cleanup lists the directory: nothing to track.)
            if (!exclusive) owned.add(blob(i, ver, id));
            await o.blobs.put(blob(i, ver, id), b);
            entry.h = hex(sha256(b));
            written++;
          }
          const manifest: Manifest = { v: 1, size: image.length, pageSize, pages: next.map((p) => ({ ver: p.ver, id: p.id, h: p.h })) };
          live();
          const sealed = await seal(manifestKey, utf8(JSON.stringify(manifest)), manifestAad);
          live();
          // Persist each cleanup candidate before replacing the manifest that vouches for it. Per-page markers let
          // unlocked writers record candidates independently; a failed publish still leaves live pages protected.
          for (const f of legacy) {
            const marker = await seal(manifestKey, new Uint8Array(0), legacyAad(f));
            live();
            await o.blobs.put(legacyMarker(f), marker);
          }
          live();
          await o.blobs.put(`${name}.m`, sealed);
          // Locked meanwhile (`forget`): the new digests are not kept.
          live();
          const old = state;
          state = next;
          known = hex(sha256(sealed));
          for (const p of old) if (!next.includes(p)) zeroize(p.plain);
        } catch (e) {
          drop(next);
          throw e;
        }
        // Published. What follows is cleanup: its failure is reported, never the save's (the next save retries it).
        const keep = new Set(next.map((p, i) => blob(i, p.ver, p.id)));
        let cleanup: "done" | "failed" = "done";
        try {
          if (exclusive) {
            // Every blob of this index the manifest does not name: the superseded pages, a failed save's, another tab's.
            const files = await o.blobs.list();
            for (const f of files) if (f.startsWith(`${name}.p`) && !keep.has(f)) await o.blobs.delete(f);
            for (const f of files) {
              if (f.startsWith(legacyPrefix) && !keep.has(`${name}.p${f.slice(legacyPrefix.length)}`)) await o.blobs.delete(f);
            }
          } else {
            // Fix the age cutoff before reading the live manifest. An unreadable or missing manifest stops cleanup.
            const t = now();
            const named = await namedOnDisk();
            // Blobs this store wrote, superseded and not in the manifest on disk: no other writer names them.
            for (const f of owned) {
              if (keep.has(f) || named.has(f)) continue;
              await o.blobs.delete(f);
              owned.delete(f);
            }
            // Then every page blob no manifest names once it is `orphanGraceMs` old (another writer's superseded
            // ones, a crashed writer's, a failed cleanup's): a page another writer is writing now is fresh and stays
            // until its manifest names it (every page of a save without a lock is written by that save).
            for (const f of await o.blobs.list()) {
              if (f.startsWith(legacyPrefix)) {
                const page = `${name}.p${f.slice(legacyPrefix.length)}`;
                if (!legacyPage(page) || keep.has(page) || named.has(page)) continue;
                try {
                  const marker = await o.blobs.get(f);
                  if (!marker) continue;
                  await open(manifestKey, marker, legacyAad(page));
                  await o.blobs.delete(page);
                  await o.blobs.delete(f);
                } catch {
                  cleanup = "failed";
                }
                continue;
              }
              const born = bornAt(f);
              if (born === null || keep.has(f) || named.has(f) || t - born < grace) continue;
              await o.blobs.delete(f);
              owned.delete(f);
            }
          }
        } catch {
          cleanup = "failed";
        }
        return { pages: n, written, cleanup };
      }),

    forget() {
      gone = true;
      zeroize(pageKey, manifestKey);
      for (const p of state) zeroize(p.plain);
      state = [];
      known = null;
    },

    destroy: () =>
      locked_(async () => {
        const files = await o.blobs.list();
        for (const f of files) if (f === `${name}.m` || f.startsWith(`${name}.p`)) await o.blobs.delete(f);
        for (const f of files) if (f.startsWith(legacyPrefix)) await o.blobs.delete(f);
        for (const p of state) zeroize(p.plain);
        state = [];
        known = null;
        owned.clear();
      }),
  };
}

/** The part of an OPFS directory handle used here (`await navigator.storage.getDirectory()`, or a subdirectory). */
export interface OpfsDirectory {
  getFileHandle(name: string, o?: { create?: boolean }): Promise<{ getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>; createWritable(): Promise<{ write(b: Uint8Array): Promise<void>; close(): Promise<void> }> }>;
  removeEntry(name: string): Promise<void>;
  keys(): AsyncIterable<string>;
}

/** A `BlobStore` over an OPFS directory (main thread or Worker). */
export function opfsBlobStore(dir: OpfsDirectory): BlobStore {
  const missing = (e: unknown) => (e as { name?: string } | null)?.name === "NotFoundError";
  return {
    async get(n) {
      try {
        return new Uint8Array(await (await (await dir.getFileHandle(n)).getFile()).arrayBuffer());
      } catch (e) {
        if (missing(e)) return null;
        throw e;
      }
    },
    async put(n, b) {
      const w = await (await dir.getFileHandle(n, { create: true })).createWritable();
      await w.write(b);
      await w.close();
    },
    async delete(n) {
      try {
        await dir.removeEntry(n);
      } catch (e) {
        if (!missing(e)) throw e;
      }
    },
    async list() {
      const out: string[] = [];
      for await (const k of dir.keys()) out.push(k);
      return out;
    },
  };
}

/** A `BlobStore` in memory (tests; `files` shows what would be on disk). */
export function memoryBlobStore(): BlobStore & { readonly files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    get: async (n) => (files.has(n) ? new Uint8Array(files.get(n)!) : null),
    put: async (n, b) => void files.set(n, new Uint8Array(b)),
    delete: async (n) => void files.delete(n),
    list: async () => [...files.keys()],
  };
}
