/**
 * Blind indexes on the client (docs/design/e2ee.md §8.2 item 5, contracts.md "Client-side blind indexes"): the
 * `_bi_<name>` columns a table declares with `.e2ee({ blindIndexes })` are computed when the client plugin seals and
 * CHECKED when it decodes. Automatic: `e2eeClient` installs these hooks for every table of the manifest that has
 * blind indexes (`blindIndexHooks`); `blindIndexQuery` runs an equality query and keeps only true matches.
 *
 *   const hits = await blindIndexQuery(e2ee, { table: "contacts", name: "email", value: "Ana@Example.com" },
 *     (bi) => client.query(api.contacts.byEmail, { bi }));   // .withIndex("by_bi_email", ...) per value
 *
 * Key: the HMAC key of ONE declared index, `(table, name, field, normalize)` (`namedBlindIndexKey`), derived from the
 * Scope Key of the epoch the document is sealed under. So an epoch rotation (a member removed) also rotates the blind
 * indexes: the removed member can compute none for new documents, and a query asks one value per epoch the client
 * holds (`blindIndexValues`: every held epoch, newest first). The derived keys are cached per unlocked session and
 * zeroized on every lock (and identity change).
 *
 * What is guaranteed (and what is not):
 * - decode (every result): a document whose `_bi_<name>` is PRESENT and whose field is present must carry the index
 *   of that field (decrypted, or in clear in an "optional" table) under its epoch's key (in clear: under one of the
 *   scope's epochs the client holds); otherwise it is DROPPED. So `_bi_` never disagrees with the content shown. A
 *   document without `_bi_<name>`, or without the field (a patch removed it and the old index stayed: the server
 *   cannot be told to clear it), is kept: no index of its own to check. While locked (no epoch to check against),
 *   documents in clear are kept as they are.
 * - decode does NOT tie a result to the value queried: a server answering a query for "alpha" with other documents
 *   (each consistent with itself) passes it. `blindIndexQuery` does: it keeps only the documents of the table and
 *   scope queried (`e2eeMeta(doc)`: its table, its envelope's scope; in clear, a `{ kind, field }` table's scope field)
 *   whose field, normalized, IS the value queried. Use it on every equality query. `blindIndexMatches` alone checks
 *   the value only: a caller using it checks `e2eeMeta(doc).table` and `.scope` itself (another table's document, or
 *   another mailbox's, with the same value would pass).
 * Leaks equality and frequency to the server, by design (opt-in, §1.1).
 */
import type { E2eeClientManifest, E2eeClientTable } from "@freecorps/ember-server";
import { blindIndexEquals, blindIndexWithKey, namedBlindIndexKey, normalizeBlindIndexValue, type BlindIndexNormalization } from "./crypto/blind-index.ts";
import { constantTimeEqual, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { invalidInput, isOwnErrorCode } from "./errors.ts";
import type { E2eeClient, E2eeDecodedDoc, E2eeSealContext } from "./client-plugin.ts";

/** Most epochs looked at for one value (the keyring's held epochs, newest first): a bound on a pathological keyring. */
const MAX_EPOCHS = 1024;

type Index = { name: string; column: string; field: string; normalize: BlindIndexNormalization };

const indexesOf = (t: E2eeClientTable | undefined): Index[] =>
  Object.entries(t?.blindIndexes ?? {}).map(([name, b]) => ({ name, column: `_bi_${name}`, field: b.field, normalize: b.normalize }));

/**
 * The derived keys of one client's unlocked session, by `(org, generation, scope, epoch, table, index)`: each derived
 * once (not per document), all zeroized on every lock. One per `E2eeClient`.
 */
class KeyCache {
  private readonly keys = new Map<string, Bytes | null>();
  constructor(private readonly e2ee: E2eeClient) {
    e2ee.onLock(() => this.clear());
  }
  clear(): void {
    for (const k of this.keys.values()) if (k) zeroize(k);
    this.keys.clear();
  }
  /**
   * The index's key under `(scope, epoch)` of the unlocked session (undefined while locked or not held), in generation
   * `chainGen` (default: the session's; an older one for a document opened with `historicalGenerations`).
   */
  key(scope: string, epoch: number, table: string, ix: Index, chainGen?: number): Bytes | undefined {
    const st = this.e2ee.getState();
    if (st.locked || st.orgId === null || st.chainGen === null) return undefined;
    const gen = chainGen ?? st.chainGen;
    const at = JSON.stringify([st.orgId, gen, scope, epoch, table, ix.name, ix.field, ix.normalize]);
    const hit = this.keys.get(at);
    if (hit !== undefined) return hit ?? undefined;
    const sk = this.e2ee.keyring.scopeKey({ orgId: st.orgId, chainGen: gen, scope, epoch });
    let k: Bytes | null = null;
    try {
      if (sk) k = namedBlindIndexKey(sk, { table, name: ix.name, field: ix.field, normalize: ix.normalize });
    } finally {
      if (sk) zeroize(sk);
    }
    // A key not held now may be added later (a keybox): only derived keys are remembered.
    if (k) this.keys.set(at, k);
    return k ?? undefined;
  }
  /** The epochs of `scope` held, newest first, at most `MAX_EPOCHS`. */
  epochs(scope: string): number[] {
    const st = this.e2ee.getState();
    if (st.locked || st.orgId === null || st.chainGen === null) return [];
    return this.e2ee.keyring.scopeEpochs({ orgId: st.orgId, chainGen: st.chainGen, scope }).slice(0, MAX_EPOCHS);
  }
}
const CACHES = new WeakMap<E2eeClient, KeyCache>();
const cacheOf = (e2ee: E2eeClient): KeyCache => {
  let c = CACHES.get(e2ee);
  if (!c) CACHES.set(e2ee, (c = new KeyCache(e2ee)));
  return c;
};

/** The index of `value` under `key`; undefined when there is no key or the value is not indexable. */
function indexUnder(key: Uint8Array | undefined, ix: Index, value: unknown): string | undefined {
  if (!key || typeof value !== "string") return undefined;
  try {
    return blindIndexWithKey(key, value, ix.normalize);
  } catch (e) {
    // A value the normalization refuses (a lone surrogate): no index, so a present `_bi_` never matches it.
    if (isOwnErrorCode(e, "E2eeInvalidInput")) return undefined;
    throw e;
  }
}

/** Constant-time equality of a stored `_bi_*` value (anything the server sent) with the expected index. */
const same = (stored: unknown, expected: string | undefined): boolean => {
  if (expected === undefined || typeof stored !== "string") return false;
  try {
    return blindIndexEquals(stored, expected);
  } catch {
    // Malformed (not 22 canonical base64url characters): no match.
    return false;
  }
};

/**
 * The plugin hooks for the manifest's blind indexes (null when no table declares one): `sealExtras` computes every
 * `_bi_<name>` of the sealed fields under the attempt's epoch, `verifyDecoded` drops a document whose present
 * `_bi_<name>` does not match its own present field (see the module comment).
 */
export function blindIndexHooks(manifest: E2eeClientManifest, e2ee: E2eeClient): { sealExtras: (d: E2eeSealContext) => Record<string, unknown>; verifyDecoded: (d: E2eeDecodedDoc) => boolean } | null {
  const tables = new Map<string, Index[]>();
  for (const [name, t] of Object.entries(manifest.tables ?? {})) {
    const xs = indexesOf(t);
    if (xs.length) tables.set(name, xs);
  }
  if (!tables.size) return null;
  const cache = cacheOf(e2ee);
  return {
    sealExtras: (d) => {
      const out: Record<string, unknown> = {};
      for (const ix of tables.get(d.table) ?? []) {
        const v = d.fields[ix.field];
        if (v === undefined || v === null) continue;
        const bi = indexUnder(cache.key(d.scope, d.epoch, d.table, ix), ix, v);
        // A sealed write never goes out without the index its table declares for a present value.
        if (bi === undefined) throw invalidInput("blindIndex", "type");
        out[ix.column] = bi;
      }
      return out;
    },
    verifyDecoded: (d) => {
      const xs = tables.get(d.table);
      if (!xs) return true;
      for (const ix of xs) {
        const stored = d.doc[ix.column];
        if (stored === undefined || stored === null) continue;
        const v = d.fields[ix.field];
        // No field (removed by a patch; its old index stayed): nothing of its own to check, and no value it can match.
        if (v === undefined || v === null) continue;
        if (d.encrypted) {
          if (d.scope === undefined || d.epoch === undefined || !same(stored, indexUnder(cache.key(d.scope, d.epoch, d.table, ix, d.chainGen), ix, v))) return false;
          continue;
        }
        // In clear: under one of the scope's epochs this client holds (the writer's epoch is not in the document).
        // Locked (no epoch to check against): kept as it is, a document in clear shown as such.
        const cur = d.scope === undefined ? undefined : d.currentEpoch(d.scope);
        if (cur === undefined) continue;
        let ok = false;
        for (const e of cache.epochs(d.scope!)) {
          if (e > cur) continue;
          if ((ok = same(stored, indexUnder(cache.key(d.scope!, e, d.table, ix), ix, v)))) break;
        }
        if (!ok) return false;
      }
      return true;
    },
  };
}

/** The scope the documents of `q.table` are searched in (the table's, when it is `"org"` or `"user"`). */
function scopeOf(e2ee: E2eeClient, t: E2eeClientTable, scope: string | undefined): string | undefined {
  const st = e2ee.getState();
  return scope ?? (t.scope === "org" ? e2ee.orgScope() : t.scope === "user" && st.userId !== null ? `user:${st.userId}` : undefined);
}

function indexOf(e2ee: E2eeClient, table: string, name: string): { t: E2eeClientTable; ix: Index } {
  const t = e2ee.manifest.tables[table];
  const b = t?.blindIndexes?.[name];
  if (!t || !b) throw invalidInput("blindIndex", "mismatch");
  return { t, ix: { name, column: `_bi_${name}`, field: b.field, normalize: b.normalize } };
}

/**
 * The `_bi_<name>` values of `value` to query `table`'s blind index `name` with: one per epoch of the scope the client
 * holds (every held epoch up to the current one), newest first, without repeats. `scope`: the scope of the documents
 * searched (default: the table's, when it is `"org"` or `"user"`; a `{ kind, field }` table needs it, as
 * `<kind>:<key>`). Empty while locked. Prefer `blindIndexQuery`, which also checks what comes back.
 */
export function blindIndexValues(e2ee: E2eeClient, q: { table: string; name: string; value: string; scope?: string }): string[] {
  const { t, ix } = indexOf(e2ee, q.table, q.name);
  const st = e2ee.getState();
  if (st.locked || st.orgId === null || st.chainGen === null || st.userId === null) return [];
  const scope = scopeOf(e2ee, t, q.scope);
  if (scope === undefined) throw invalidInput("scope", "type");
  const cur = e2ee.scopeEpoch(scope);
  if (cur === undefined) return [];
  const cache = cacheOf(e2ee);
  const out = new Set<string>();
  for (const e of cache.epochs(scope)) {
    if (e > cur) continue;
    const v = indexUnder(cache.key(scope, e, q.table, ix), ix, q.value);
    if (v !== undefined) out.add(v);
  }
  return [...out];
}

/**
 * Whether a document the plugin handed out (decrypted, or in clear) IS a match of `value` on the blind index `name`:
 * its field, normalized as the index normalizes, equals `value` normalized (constant time). What ties a result of an
 * equality query to the value asked (the decode check alone does not). The value only: not the document's table nor
 * scope (`blindIndexQuery` checks both; a caller of this one checks `e2eeMeta(doc)` itself).
 */
export function blindIndexMatches(e2ee: E2eeClient, doc: unknown, q: { table: string; name: string; value: string }): boolean {
  const { ix } = indexOf(e2ee, q.table, q.name);
  const v = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>)[ix.field] : undefined;
  if (typeof v !== "string") return false;
  let a: Bytes | undefined;
  let b: Bytes | undefined;
  try {
    a = utf8(normalizeBlindIndexValue(v, ix.normalize));
    b = utf8(normalizeBlindIndexValue(q.value, ix.normalize));
    return a.length === b.length && constantTimeEqual(a, b);
  } catch (e) {
    if (isOwnErrorCode(e, "E2eeInvalidInput")) return false;
    throw e;
  } finally {
    zeroize(a, b);
  }
}

/**
 * An equality query over a blind index, checked: `run` gets the values to query with (`blindIndexValues`) and returns
 * the documents (as the plugin hands them out); only those of `table` and the scope queried that ARE a match of
 * `value` (`blindIndexMatches`) come back, so a server cannot answer with other documents (another table's, another
 * scope's with the same value). Empty (and `run` not called) while locked.
 */
export async function blindIndexQuery<D = Record<string, unknown>>(e2ee: E2eeClient, q: { table: string; name: string; value: string; scope?: string }, run: (values: string[]) => Promise<readonly unknown[]>): Promise<D[]> {
  const values = blindIndexValues(e2ee, q);
  if (!values.length) return [];
  const { t } = indexOf(e2ee, q.table, q.name);
  const scope = scopeOf(e2ee, t, q.scope);
  const gen = e2ee.generation;
  const docs = await run(values);
  if (gen !== e2ee.generation || e2ee.locked || !Array.isArray(docs)) return [];
  return docs.filter((d) => inQuery(e2ee, d, q.table, t, scope) && blindIndexMatches(e2ee, d, q)) as D[];
}

/**
 * Whether `d`, as the plugin handed it out, is a document of `table` in `scope`: its meta's table, and its envelope's
 * scope (in clear: a `{ kind, field }` table's scope field; an `"org"` / `"user"` table's documents in clear name none).
 */
function inQuery(e2ee: E2eeClient, d: unknown, table: string, t: E2eeClientTable, scope: string | undefined): boolean {
  const m = e2ee.meta(d);
  if (!m || m.table !== table) return false;
  if (m.scope !== undefined) return m.scope === scope;
  if (typeof t.scope !== "object") return true;
  const k = (d as Record<string, unknown>)[t.scope.field];
  const key = typeof k === "string" || typeof k === "bigint" ? String(k) : typeof k === "number" && Number.isFinite(k) && !Object.is(k, -0) ? String(k) : undefined;
  return key !== undefined && `${t.scope.kind}:${key}` === scope;
}

// (`blindIndex` of `/crypto` is the `(table, field)` primitive; the plugin's `_bi_*` are per declared index: `blindIndexValues`.)
export { blindIndexEquals, normalizeBlindIndexValue, type BlindIndexNormalization } from "./crypto/blind-index.ts";
