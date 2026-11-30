/**
 * Local slots: what lets a device unlock again without asking for a passphrase (docs/design/e2ee.md §6.1), and
 * where its own device keys live. One item per user: the User Master Key and the device's secrets.
 *
 * On the Web (`webLocalSlot`), invariant §2.2.3 holds: nothing in clear reaches IndexedDB. The item is AES-256-GCM
 * under a NON-EXTRACTABLE `CryptoKey` generated for it (`extractable: false`), with AAD `"ember-e2ee:v1:local-slot" ‖
 * 0x00 ‖ userId`. What that protects against: casual inspection of the storage (devtools, a dump of the database
 * shows ciphertext) and exporting the key through JavaScript (`exportKey` refuses). What it does NOT protect against:
 * - a copy of the browser profile or a backup of its storage: the browser serializes the `CryptoKey`'s material next
 *   to the IndexedDB data, so a copied profile opened by the same browser decrypts the item (this is NOT protection at
 *   rest against someone who gets the disk);
 * - script running in the app's origin (XSS, a malicious extension): it can ask the browser to decrypt with the stored
 *   key.
 * An app that needs protection at rest keeps no plain local slot: it unlocks from the vault each session, or wraps
 * the local item under a key the user must produce (a passkey PRF slot, `sealPasskeySlot`, or a passphrase) instead.
 *
 * `load` checks the item's format and user; it checks the Master Key against the user's sigchain only when given
 * `expect` (the VERIFIED state): without it, that check is the caller's (`umkMatchesChain`) before any use.
 *
 * A store failure (IndexedDB, SecureStore, a cancelled biometric prompt) is `E2eeCryptoFailed { stage: "internal" }`,
 * never the store's own error; a `SubtleCrypto` failure while sealing (`generateKey`, `encrypt`) is
 * `E2eeCryptoFailed { stage: "aead" }`, never the platform's `DOMException`.
 *
 * React Native / Expo: `secureStoreLocalSlot` in `@freecorps/ember-e2ee/rn` (the platform keychain / keystore).
 */
import { codecGuard, decodeLabeled, encodeLabeled, KEM_NAMES, SUITES, type Kind } from "../codec.ts";
import { concat, utf8, zeroize, type Bytes } from "../crypto/bytes.ts";
import { signingPublicKey, type SignatureSuite } from "../crypto/ed25519.ts";
import { randomBytes } from "../crypto/provider.ts";
import { cryptoFailed, cryptoUnavailable, decryptFailed, invalidInput } from "../errors.ts";
import { hpkeSuiteOf, type KemName } from "../keys.ts";
import type { UserChainState } from "../sigchain.ts";
import { umkMatchesChain, type DeviceSecrets } from "./identity.ts";

/** What a device keeps: the Master Key, and its own device keys once it has some. */
export type LocalSecrets = { userId: string; umk: Bytes; device?: DeviceSecrets };

const LOCAL: Kind = {
  struct: [
    ["userId", "id"],
    ["umk", "hash"],
    [
      "device",
      {
        opt: {
          struct: [
            ["deviceId", "id"],
            ["name", { opt: "str" }],
            ["suite", { enum: SUITES }],
            ["signing", "bytes"],
            ["kem", { enum: KEM_NAMES }],
            ["enc", "bytes"],
          ],
        },
      },
    ],
  ],
};
const LOCAL_LABEL = "ember-e2ee:v1:local-secrets";
const AAD_LABEL = utf8("ember-e2ee:v1:local-slot");

/** The canonical bytes of `LocalSecrets` (zeroize them when done). Internal to custody and `rn.ts`. */
export function encodeLocalSecrets(s: LocalSecrets): Bytes {
  const d = s.device;
  return codecGuard(
    () =>
      encodeLabeled(LOCAL_LABEL, LOCAL, {
        userId: s.userId,
        umk: s.umk,
        device: d ? { deviceId: d.deviceId, name: d.name, suite: d.signing.suite, signing: d.signing.secretKey, kem: d.enc.kem, enc: d.enc.secretKey } : undefined,
      }),
    () => invalidInput("device", "format"),
  );
}

/** Inverse of `encodeLocalSecrets` (the bytes are copied out: wiping `bytes` leaves the result intact); public keys are re-derived from the secrets (nothing else is trusted). */
export function decodeLocalSecrets(bytes: Uint8Array): LocalSecrets {
  const x = codecGuard(
    () => decodeLabeled(LOCAL_LABEL, LOCAL, bytes) as { userId: string; umk: Bytes; device?: { deviceId: string; name?: string; suite: SignatureSuite; signing: Bytes; kem: KemName; enc: Bytes } },
    () => decryptFailed({ stage: "vault" }),
  );
  if (!x.device) return { userId: x.userId, umk: x.umk };
  const d = x.device;
  const device: DeviceSecrets = {
    deviceId: d.deviceId,
    ...(d.name !== undefined ? { name: d.name } : {}),
    signing: { suite: d.suite, secretKey: d.signing, publicKey: signingPublicKey(d.suite, d.signing) },
    enc: { kem: d.kem, secretKey: d.enc, publicKey: hpkeSuiteOf(d.kem).kem.publicKeyOf(d.enc) },
  };
  return { userId: x.userId, umk: x.umk, device };
}

export const zeroizeLocalSecrets = (s: LocalSecrets | null | undefined): void => {
  if (!s) return;
  zeroize(s.umk, s.device?.signing.secretKey, s.device?.enc.secretKey);
};

/** What `LocalSlot.load` may check. */
export type LocalLoadOptions = {
  /**
   * The user's VERIFIED sigchain state: the Master Key must derive its keys (`umkMatchesChain`), else the item is
   * refused like a tampered one. Without it, checking is the caller's.
   */
  expect?: UserChainState;
};

/** Where a device keeps its local slots. */
export interface LocalSlot {
  save(secrets: LocalSecrets): Promise<void>;
  /**
   * The secrets, or null when this device has none for `userId`. A tampered item (or, with `expect`, a Master Key that
   * is not the chain's) throws `E2eeDecryptFailed { stage: "vault" }`.
   */
  load(userId: string, o?: LocalLoadOptions): Promise<LocalSecrets | null>;
  remove(userId: string): Promise<void>;
}

/** Internal: `load`'s last step, shared with `rn.ts`. */
export function checkLoaded(s: LocalSecrets, userId: string, o: LocalLoadOptions | undefined): LocalSecrets {
  if (s.userId !== userId || (o?.expect !== undefined && !umkMatchesChain(s.umk, o.expect))) {
    zeroizeLocalSecrets(s);
    throw decryptFailed({ stage: "vault" });
  }
  return s;
}

/**
 * Internal: a store call. EVERY rejection of the store's operation (its own error, or one of ours thrown by a store
 * built on them, like `indexedDbStore`) becomes `E2eeCryptoFailed { stage: "internal" }`. Only the store operation
 * runs inside: the caller's input is checked (and its key computed) before.
 */
export async function storeCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    throw cryptoFailed("internal");
  }
}

/** An async key-value store that keeps structured-clonable values (IndexedDB: `indexedDbStore`). */
export interface KeyValueStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

type StoredItem = { v: 1; key: CryptoKey; iv: Uint8Array; ct: Uint8Array };

const aadFor = (userId: string): Bytes => concat(AAD_LABEL, Uint8Array.of(0), utf8(userId));

function subtleOf(subtle: SubtleCrypto | undefined): SubtleCrypto {
  const s = subtle ?? globalThis.crypto?.subtle;
  if (!s) throw cryptoUnavailable("subtle");
  return s;
}

/**
 * A Web local slot over `store` (default: an IndexedDB database, see `indexedDbStore`): the item is sealed under a
 * fresh non-extractable AES-GCM key on every `save` (see the module comment).
 */
export function webLocalSlot(o: { store?: KeyValueStore; subtle?: SubtleCrypto; prefix?: string } = {}): LocalSlot {
  const store = o.store ?? indexedDbStore();
  const prefix = o.prefix ?? "ember-e2ee:local:";
  return {
    async save(secrets) {
      const subtle = subtleOf(o.subtle);
      const plain = encodeLocalSecrets(secrets);
      try {
        const iv = randomBytes(12);
        // The platform's own errors (a DOMException, a TypeError of a polyfill) never leave: `E2eeCryptoFailed { aead }`.
        let key: CryptoKey;
        let ct: Uint8Array;
        try {
          key = (await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])) as CryptoKey;
          ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadFor(secrets.userId) }, key, plain));
        } catch {
          throw cryptoFailed("aead");
        }
        const id = prefix + secrets.userId;
        await storeCall(() => store.set(id, { v: 1, key, iv, ct } satisfies StoredItem));
      } finally {
        zeroize(plain);
      }
    },
    async load(userId, lo) {
      const id = prefix + userId;
      const item = (await storeCall(() => store.get(id))) as Partial<StoredItem> | undefined | null;
      if (item === undefined || item === null) return null;
      const subtle = subtleOf(o.subtle);
      const k = item.key;
      if (item.v !== 1 || typeof k !== "object" || k === null || k.extractable !== false || !(item.iv instanceof Uint8Array) || !(item.ct instanceof Uint8Array)) throw decryptFailed({ stage: "vault" });
      let plain: Bytes | undefined;
      try {
        plain = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(item.iv), additionalData: aadFor(userId) }, k, new Uint8Array(item.ct)));
      } catch {
        throw decryptFailed({ stage: "vault" });
      }
      try {
        return checkLoaded(decodeLocalSecrets(plain), userId, lo);
      } finally {
        zeroize(plain);
      }
    },
    async remove(userId) {
      const id = prefix + userId;
      await storeCall(() => store.delete(id));
    },
  };
}

/** A `KeyValueStore` over one IndexedDB object store (`ember-e2ee` / `local` by default). */
export function indexedDbStore(o: { name?: string; storeName?: string; indexedDB?: IDBFactory } = {}): KeyValueStore {
  const name = o.name ?? "ember-e2ee";
  const storeName = o.storeName ?? "local";
  let db: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const idb = o.indexedDB ?? globalThis.indexedDB;
      if (!idb) return reject(cryptoFailed("internal"));
      const req = idb.open(name, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(storeName)) req.result.createObjectStore(storeName);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(cryptoFailed("internal"));
    }));
  const run = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest): Promise<T> => {
    const d = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = d.transaction(storeName, mode);
      const r = f(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(r.result as T);
      tx.onerror = () => reject(cryptoFailed("internal"));
      tx.onabort = () => reject(cryptoFailed("internal"));
    });
  };
  return {
    get: (key) => run<unknown>("readonly", (s) => s.get(key)),
    set: async (key, value) => {
      await run("readwrite", (s) => s.put(value, key));
    },
    delete: async (key) => {
      await run("readwrite", (s) => s.delete(key));
    },
  };
}
