/**
 * `@freecorps/ember-e2ee/offline` (docs/design/e2ee.md §8.2 item 4, §2.2.3, PR 6): offline storage with E2EE.
 *
 *   const storage = e2eeOfflineStorage(indexedDbStorage({ schema, queries }), { e2ee, search: [{ indexer, fn: "messages:list" }] });
 *   const client = new EmberClient({ url, storage, plugins: [e2ee.plugin],
 *     onRestoredMutationResult: e2eeRestoredMutations({ e2ee, client: () => client }) });
 *
 * ## Zero plaintext at rest (Web, by default)
 * The client already hands the storage only WIRE values (envelopes; the plugin decodes in RAM: PR 5) and sealed
 * mutation args. This wrapper makes that an enforced boundary: a value or a pending mutation that carries a decrypted
 * document (one the plugin handed out with `e2eeMeta(doc).encrypted`), or an encrypted field in clear of a
 * `"required"` table, is REFUSED before the inner storage sees it (`E2eeInvalidInput { offline }`): IndexedDB / OPFS
 * hold ciphertext and the documents the server stores in clear, nothing else. The local search index is in RAM
 * (`search/`); its opt-in persistence is encrypted (`persistentEncryptedIndex`).
 *
 * ## Search
 * Every confirmed value (`snap`, `patch`, `rowdiff`, at its shard version) of a query listed in `search` goes to its
 * indexer (`trackUpdate`), still as the wire value: the indexer decrypts it under its own `unlockGeneration` checks.
 *
 * ## Mutations sealed offline and epoch rotation (requirement deferred by PR 5)
 * A mutation sealed (and queued) while offline, or restored from storage after a restart (only its ciphertext was
 * kept), may reach the server after its scope rotated (a member removed). Three layers:
 * 1. Restore: `persistPending.load()` revalidates every restored sealed mutation against the scope's CURRENT epoch
 *    when the client is unlocked by then (`waitForUnlockMs`, default 0: not waited for). Stale → sealed again
 *    (`E2eeClient.reseal`: opened with the old epoch's key, same fields and document id) and stored back under the
 *    SAME `mid` (the server's dedup still holds: if the old one had run, its answer stands; if not, the new one runs).
 *    Not sealable again (the old or the new key is missing: a removed member) → removed from the queue and handed
 *    to `onRefused(record, E2eePolicyRefused { epoch })`: never sent under the old epoch.
 * 2. Server: `E2ee.epochTriggers([...])` refuses, in the write's transaction, an envelope older than the scope's
 *    current epoch (`E2eeStaleEpoch { scope, epoch, current }`, 409; nothing written). This covers what the restore
 *    could not check (the client was locked at boot) and a mutation that passed its turn offline in this session.
 * 3. A restored mutation the server refused that way reaches `onRestoredMutationResult`: `e2eeRestoredMutations`
 *    seals it again and sends it as a NEW mutation (a refused one never ran, so a new `mid` cannot run it twice), or,
 *    not sealable again, drops it and calls `onRefused`. A mutation called in this session and refused that way
 *    rejects its own call with `E2eeStaleEpoch`: the app (which has the plaintext) calls again.
 * What a dropped mutation means for the app: the write did not happen; `onRefused` is the place to tell the user.
 *
 * ## React Native
 * `sqlcipherOpen(openDatabaseSync, key)` opens every expo-sqlite database with SQLCipher (`PRAGMA key`, checked with
 * `cipher_version`: a build without SQLCipher is refused, never used in clear). Pass it to `expoSqliteStorage({
 * openDatabaseSync })` and use one of its databases for the local index (`expoSqliteSql`); keep the key in the
 * SecureStore (`@freecorps/ember-react-native`), never in AsyncStorage.
 */
import { unsafeRef, type LocalQueryRequest, type LocalQueryResult, type PendingMutationRecord, type PendingStorage, type QueryUpdate, type StorageAdapter, type SyncSpec } from "@freecorps/ember-client";
import { e2eeMeta, type E2eeClient } from "./client-plugin.ts";
import { hex } from "./crypto/bytes.ts";
import { isE2eeEnvelope } from "./envelope.ts";
import { assertBytes, invalidInput, isOwnErrorCode, policyRefused } from "./errors.ts";
import type { SearchIndexer } from "./search/indexer.ts";

export type E2eeOfflineOptions = {
  e2ee: E2eeClient;
  /** Indexers fed with every confirmed value of their queries (`complete`: the query returns the scope's every document). */
  search?: readonly { indexer: SearchIndexer; fn: string | readonly string[]; complete?: boolean }[];
  /** How long `persistPending.load()` waits for an unlock when it restores sealed mutations (ms, default 0). */
  waitForUnlockMs?: number;
  /** A restored mutation dropped: sealed under a superseded epoch and not sealable again (the write did not happen). */
  onRefused?: (record: PendingMutationRecord, error: unknown) => void;
  /** An indexer that failed on an update (default: ignored; the next update or a backfill indexes it again). */
  onSearchError?: (error: unknown) => void;
};

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !(x instanceof Uint8Array);

/** The encrypted fields of the manifest's "required" tables, by id prefix (once per manifest). */
const required = new WeakMap<object, Map<string, readonly string[]>>();
function requiredByPrefix(e2ee: E2eeClient): Map<string, readonly string[]> {
  let m = required.get(e2ee.manifest);
  if (!m) {
    m = new Map();
    for (const t of Object.values(e2ee.manifest.tables)) if (t.mode === "required") m.set(t.prefix, t.fields);
    required.set(e2ee.manifest, m);
  }
  return m;
}

/**
 * Throws `E2eeInvalidInput { offline }` when `value` holds plaintext the storage must never see: a document the
 * plugin decrypted (`e2eeMeta(doc).encrypted`), or an object whose `_id` names a `"required"` table of the manifest
 * that carries one of its encrypted fields in clear.
 */
export function assertNoPlaintext(e2ee: E2eeClient, value: unknown, depth = 0): void {
  if (depth > 1024) throw invalidInput("offline", "range");
  if (Array.isArray(value)) {
    for (const v of value) assertNoPlaintext(e2ee, v, depth + 1);
    return;
  }
  if (!isObj(value)) return;
  if (e2eeMeta(value)?.encrypted === true) throw invalidInput("offline", "mismatch");
  const id = value._id;
  if (typeof id === "string") {
    const at = id.lastIndexOf("_");
    const t = at > 0 ? requiredByPrefix(e2ee).get(id.slice(0, at)) : undefined;
    if (t && t.some((f) => value[f] !== undefined)) throw invalidInput("offline", "mismatch");
  }
  for (const [k, v] of Object.entries(value)) if (k !== "_e2ee") assertNoPlaintext(e2ee, v, depth + 1);
}

/** A pending mutation the storage may keep: sealed args (or args in clear the plugin let go in clear). */
function assertSealedRecord(e2ee: E2eeClient, r: PendingMutationRecord): void {
  const f = e2ee.manifest.functions[r.fn];
  const t = f && e2ee.manifest.tables[f.table];
  if (t?.mode === "required" && !isE2eeEnvelope(r.args?._e2ee)) throw invalidInput("offline", "mismatch");
  if (f && isE2eeEnvelope(r.args?._e2ee) && f.fields.some((k) => r.args[k] !== undefined)) throw invalidInput("offline", "mismatch");
  assertNoPlaintext(e2ee, r.args);
}

const nextUnlock = (e2ee: E2eeClient): Promise<void> =>
  new Promise((resolve) => {
    const off = e2ee.subscribe(() => {
      if (!e2ee.locked) {
        off();
        resolve();
      }
    });
  });

const waitForUnlock = (e2ee: E2eeClient, ms: number): Promise<void> =>
  new Promise((resolve) => {
    if (!e2ee.locked || ms <= 0) return resolve();
    const off = e2ee.subscribe(() => {
      if (!e2ee.locked) done();
    });
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      off();
      resolve();
    }
  });

/**
 * Revalidates restored sealed mutations against the scopes' current epochs (see the module comment, layer 1):
 * the records to hand to the client, in order.
 */
async function revalidate(e2ee: E2eeClient, inner: PendingStorage, records: PendingMutationRecord[], o: E2eeOfflineOptions): Promise<PendingMutationRecord[]> {
  const sealed = (r: PendingMutationRecord) => !!e2ee.manifest.functions[r.fn] && isE2eeEnvelope(r.args?._e2ee);
  if (!records.some(sealed)) return records;
  await waitForUnlock(e2ee, o.waitForUnlockMs ?? 0);
  if (e2ee.locked) return records;
  const out: PendingMutationRecord[] = [];
  for (const r of records) {
    const st = sealed(r) ? e2ee.sealedEpoch(r.fn, r.args) : undefined;
    if (!st || st.current === undefined || st.epoch >= st.current) {
      out.push(r);
      continue;
    }
    try {
      const args = await e2ee.reseal({ fn: r.fn, shard: r.shard }, r.args);
      const next = { ...r, args };
      await inner.put(next);
      out.push(next);
    } catch (e) {
      // Locked meanwhile: kept as it is (the server's guard refuses it if it is still stale).
      if (isOwnErrorCode(e, "E2eeLocked")) {
        out.push(r);
        continue;
      }
      try {
        await inner.remove(r.mid);
      } finally {
        o.onRefused?.(r, isOwnErrorCode(e, "E2eeKeyMissing") ? policyRefused("epoch") : e);
      }
    }
  }
  return out;
}

/** The offline `StorageAdapter` `inner` with the E2EE boundary, search feed and epoch revalidation (module comment). */
export function e2eeOfflineStorage<S extends StorageAdapter>(inner: S, o: E2eeOfflineOptions): StorageAdapter {
  const e2ee = o.e2ee;
  if (!e2ee || !inner) throw invalidInput("offline", "type");
  const feeds = (o.search ?? []).map((s) => ({ ...s, fns: new Set(typeof s.fn === "string" ? [s.fn] : s.fn) }));
  const pending = inner.persistPending;
  const persistPending: PendingStorage = {
    getClientId: () => pending.getClientId(),
    setClientId: (id) => pending.setClientId(id),
    load: async () => revalidate(e2ee, pending, [...(await pending.load())], o),
    put: (r) => {
      assertSealedRecord(e2ee, r);
      return pending.put(r);
    },
    remove: (mid) => pending.remove(mid),
  };
  const adapter: StorageAdapter = {
    load: () => inner.load(),
    persistPending,
    applyPatch(update: QueryUpdate) {
      assertNoPlaintext(e2ee, update.value);
      const r = inner.applyPatch(update);
      for (const f of feeds) {
        if (!f.fns.has(update.fn)) continue;
        f.indexer.trackUpdate(update, f.complete ? { complete: true } : {}).catch((e: unknown) => o.onSearchError?.(e));
      }
      return r;
    },
    runQueryLocally: (req: LocalQueryRequest) => inner.runQueryLocally(req),
  };
  if (inner.sync) Object.defineProperty(adapter, "sync", { get: (): readonly SyncSpec[] | undefined => inner.sync, enumerable: true });
  if (inner.watchQueryLocally) adapter.watchQueryLocally = (req: LocalQueryRequest, cb: (r: LocalQueryResult | undefined) => void, onError?: (e: Error) => void) => inner.watchQueryLocally!(req, cb, onError);
  if (inner.setIdentity) adapter.setIdentity = (id) => inner.setIdentity!(id);
  if (inner.flush) adapter.flush = () => inner.flush!();
  if (inner.close) adapter.close = () => inner.close!();
  return adapter;
}

/** The part of `EmberClient` `e2eeRestoredMutations` uses. */
export interface MutatingClient {
  mutation(ref: never, args: never, opts?: never): Promise<unknown>;
}

/**
 * `EmberClientOptions.onRestoredMutationResult` for E2EE (layer 3 of the module comment): a restored mutation the
 * server refused with `E2eeStaleEpoch` is sealed again under the current epoch (once unlocked, when it was refused
 * while locked) and sent as a new mutation (its result to `onResult`); not sealable again, it is dropped
 * (`onRefused`). Every other result goes to `onResult`.
 */
export function e2eeRestoredMutations(o: {
  e2ee: E2eeClient;
  client: () => MutatingClient;
  onRefused?: (record: PendingMutationRecord, error: unknown) => void;
  onResult?: (record: PendingMutationRecord, result: { ok: true; value: unknown } | { ok: false; error: unknown }) => void;
}): (record: PendingMutationRecord, result: { ok: true; value: unknown } | { ok: false; error: unknown }) => void {
  return (record, result) => {
    const err = result.ok ? undefined : (result.error as { code?: unknown } | undefined);
    if (!err || err.code !== "E2eeStaleEpoch") return void o.onResult?.(record, result);
    void (async () => {
      let args: Record<string, unknown>;
      try {
        // Refused while locked (the boot's usual case): sealed again once the user unlocks.
        if (o.e2ee.locked) await nextUnlock(o.e2ee);
        args = await o.e2ee.reseal({ fn: record.fn, shard: record.shard }, record.args);
      } catch (e) {
        o.onRefused?.(record, isOwnErrorCode(e, "E2eeKeyMissing") ? policyRefused("epoch") : e);
        return;
      }
      try {
        const value = await o.client().mutation(unsafeRef<"mutation">(record.fn) as never, args as never, { shard: record.shard } as never);
        o.onResult?.(record, { ok: true, value });
      } catch (e) {
        o.onResult?.(record, { ok: false, error: e });
      }
    })();
  };
}

// ------------------------------------------------------------------------------------------------ React Native

/** The part of an expo-sqlite database `sqlcipherOpen` uses. */
export interface SqlcipherDatabase {
  execSync(sql: string): void;
  getAllSync(sql: string, params: never[]): unknown[];
  closeSync?(): void;
}

/**
 * expo-sqlite's `openDatabaseSync` with SQLCipher (expo-sqlite's config plugin `useSQLCipher: true`): every database
 * keyed with `key` (32 bytes; copied) before any other statement, then checked: no `cipher_version` (a build without
 * SQLCipher) or a wrong key (the file does not read) closes it and throws `E2eeInvalidInput { offline }`. Never a
 * database in clear.
 */
export function sqlcipherOpen<D extends SqlcipherDatabase>(openDatabaseSync: (name: string) => D, key: Uint8Array): (name: string) => D {
  assertBytes(key, 32, "key");
  const k = new Uint8Array(key);
  return (name: string) => {
    const db = openDatabaseSync(name);
    try {
      db.execSync(`PRAGMA key = "x'${hex(k)}'"`);
      const v = db.getAllSync("PRAGMA cipher_version", []) as Record<string, unknown>[];
      if (!v.length || !Object.values(v[0] ?? {}).some((x) => typeof x === "string" && x.length > 0)) throw invalidInput("offline", "suite");
      // A wrong key fails here ("file is not a database").
      db.getAllSync("SELECT count(*) FROM sqlite_master", []);
      return db;
    } catch (e) {
      try {
        db.closeSync?.();
      } catch {
        // ignore
      }
      throw isOwnErrorCode(e, "E2eeInvalidInput") ? e : invalidInput("offline", "mismatch");
    }
  };
}
