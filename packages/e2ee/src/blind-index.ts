/**
 * Blind indexes on the client (docs/design/e2ee.md §8.2 item 5, contracts.md "Blind indexes no cliente"): the
 * `_bi_<name>` columns a table declares with `.e2ee({ blindIndexes })` are computed when the client plugin seals and
 * CHECKED when it decodes. Automatic: `e2eeClient` installs these hooks for every table of the manifest that has
 * blind indexes (`blindIndexHooks`); `blindIndexValues` gives the values to query with.
 *
 *   const values = blindIndexValues(e2ee, { table: "contacts", name: "email", value: "Ana@Example.com" });
 *   const hits = await client.query(api.contacts.byEmail, { bi: values });   // .withIndex("by_bi_email", ...) per value
 *
 * Key: the HMAC key of `(table, field)` derived from the Scope Key of the epoch the document is sealed under
 * (`crypto/blind-index.ts`). So an epoch rotation (a member removed) also rotates the blind indexes: the removed member
 * can compute none for new documents, and a query asks one value per epoch the client holds (`blindIndexValues`).
 *
 * Check on decode (the server, or a writer, must not inject matches): a document whose `_bi_<name>` is PRESENT must
 * carry the index of its own field (decrypted, or in clear in an "optional" table) under its epoch's key (a document in
 * clear: under one of the scope's epochs the client holds); otherwise it is DROPPED from the result, never shown as a
 * match. A document without `_bi_<name>` is kept (it is simply not found by that index: written before the index was
 * declared, or with the field absent). Leaks equality and frequency to the server, by design (opt-in, §1.1).
 */
import type { E2eeClientManifest, E2eeClientTable } from "@freecorps/ember-server";
import { blindIndex, blindIndexEquals, type BlindIndexNormalization } from "./crypto/blind-index.ts";
import { zeroize } from "./crypto/bytes.ts";
import { invalidInput, isOwnErrorCode } from "./errors.ts";
import type { E2eeClient, E2eeDecodedDoc, E2eeSealContext } from "./client-plugin.ts";

/** Epochs looked at for a document in clear (its `_bi_*` under any epoch held). */
const MAX_EPOCHS = 64;

type Index = { column: string; field: string; normalize: BlindIndexNormalization };

const indexesOf = (t: E2eeClientTable | undefined): Index[] =>
  Object.entries(t?.blindIndexes ?? {}).map(([name, b]) => ({ column: `_bi_${name}`, field: b.field, normalize: b.normalize }));

/** `blindIndex` with a Scope Key copy that is zeroized; undefined when there is no key or the value is not indexable. */
function indexUnder(key: Uint8Array | undefined, table: string, ix: Index, value: unknown): string | undefined {
  if (!key) return undefined;
  try {
    if (typeof value !== "string") return undefined;
    return blindIndex(key, table, ix.field, value, ix.normalize);
  } catch (e) {
    // A value the normalization refuses (a lone surrogate): no index, so a present `_bi_` never matches it.
    if (isOwnErrorCode(e, "E2eeInvalidInput")) return undefined;
    throw e;
  } finally {
    zeroize(key);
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
 * `_bi_<name>` does not match its own field.
 */
export function blindIndexHooks(manifest: E2eeClientManifest): { sealExtras: (d: E2eeSealContext) => Record<string, unknown>; verifyDecoded: (d: E2eeDecodedDoc) => boolean } | null {
  const tables = new Map<string, Index[]>();
  for (const [name, t] of Object.entries(manifest.tables ?? {})) {
    const xs = indexesOf(t);
    if (xs.length) tables.set(name, xs);
  }
  if (!tables.size) return null;
  return {
    sealExtras: (d) => {
      const out: Record<string, unknown> = {};
      for (const ix of tables.get(d.table) ?? []) {
        const v = d.fields[ix.field];
        if (v === undefined || v === null) continue;
        const bi = indexUnder(d.scopeKey(d.scope, d.epoch), d.table, ix, v);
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
        if (d.encrypted) {
          if (d.scope === undefined || d.epoch === undefined || !same(stored, indexUnder(d.scopeKey(d.scope, d.epoch), d.table, ix, v))) return false;
          continue;
        }
        // In clear: under one of the scope's epochs this client holds (the writer's epoch is not in the document).
        const cur = d.scope === undefined ? undefined : d.currentEpoch(d.scope);
        if (cur === undefined) return false;
        let ok = false;
        for (let e = cur; e >= 1 && e > cur - MAX_EPOCHS && !ok; e--) ok = same(stored, indexUnder(d.scopeKey(d.scope!, e), d.table, ix, v));
        if (!ok) return false;
      }
      return true;
    },
  };
}

/**
 * The `_bi_<name>` values of `value` to query `table`'s blind index `name` with: one per epoch of the scope the client
 * holds, newest first, without repeats. `scope`: the scope of the documents searched (default: the table's, when it is
 * `"org"` or `"user"`; a `{ kind, field }` table needs it, as `<kind>:<key>`). Empty while locked.
 */
export function blindIndexValues(e2ee: E2eeClient, q: { table: string; name: string; value: string; scope?: string }): string[] {
  const t = e2ee.manifest.tables[q.table];
  const b = t?.blindIndexes?.[q.name];
  if (!t || !b) throw invalidInput("blindIndex", "mismatch");
  const st = e2ee.getState();
  if (st.locked || st.orgId === null || st.chainGen === null || st.userId === null) return [];
  const scope = q.scope ?? (t.scope === "org" ? e2ee.orgScope() : t.scope === "user" ? `user:${st.userId}` : undefined);
  if (scope === undefined) throw invalidInput("scope", "type");
  const cur = e2ee.scopeEpoch(scope);
  if (cur === undefined) return [];
  const ix: Index = { column: `_bi_${q.name}`, field: b.field, normalize: b.normalize };
  const out = new Set<string>();
  for (let e = cur; e >= 1 && e > cur - MAX_EPOCHS; e--) {
    const v = indexUnder(e2ee.keyring.scopeKey({ orgId: st.orgId, chainGen: st.chainGen, scope, epoch: e }), q.table, ix, q.value);
    if (v !== undefined) out.add(v);
  }
  return [...out];
}

export { blindIndex, blindIndexEquals, normalizeBlindIndexValue, type BlindIndexNormalization } from "./crypto/blind-index.ts";
