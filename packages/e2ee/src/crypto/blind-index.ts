/**
 * Blind indexes (docs/design/e2ee.md §3.1, §4.1 `blindIndexes`): equality on an encrypted field without the server
 * seeing the value. Opt-in, because it leaks equality and frequency.
 *
 *   key   = HKDF-SHA256(ikm = scopeKey, salt = empty, info = "blind-index:" || table || ":" || field, 32)
 *   index = HMAC-SHA256(key, UTF-8(normalize(value)))[0..16]   (128 bits; base64url, 22 characters)
 *
 * `table` and `field` may not contain `:` or U+0000, so `info` is unambiguous (`"a:b" + "c"` cannot pose as
 * `"a" + "b:c"`). The other HKDF labels of this package all start with `"ember-e2ee:"`, so a blind-index key never
 * equals another key derived from the same scope key.
 *
 * Normalizations: `exact` (the string as is), `lowercase` (NFC, `toLowerCase()`, NFC again), `email` (trimmed, then
 * as `lowercase`; no provider-specific rules such as Gmail dots). NFC first, so a precomposed and a decomposed
 * "é" index the same; NFC again after lowercasing, because lowercasing can produce a non-NFC sequence.
 *
 * Portability: `lowercase` and `email` use the engine's `String.prototype.normalize` and `toLowerCase`, whose tables
 * follow the Unicode version the engine ships. Strings made only of characters assigned in old Unicode versions (all
 * of ASCII, Latin, Greek, Cyrillic, CJK…) map identically on every current engine (test/primitives.test.ts pins
 * fixed values, run in Node and workerd); a character added in a newer Unicode version may lowercase differently on
 * an older engine (an old Hermes, an old Safari), and then its index will not match. `exact` has no such dependency.
 *
 * Representations: `blindIndexBytes` (16 bytes) and `blindIndex` (its canonical base64url, as stored in `_bi_*`)
 * are the same index; `blindIndexEquals` compares any mix of the two.
 */
import { base64ToBytes, bytesToBase64 } from "@freecorps/ember-values";
import { assertBytes, guard, invalidAad, invalidInput, unsupported } from "../errors.ts";
import { constantTimeEqual, isWellFormed, utf8, zeroize, type Bytes } from "./bytes.ts";
import { hkdf, hmacSha256 } from "./hkdf.ts";

export type BlindIndexNormalization = "exact" | "lowercase" | "email";
export const BLIND_INDEX_LENGTH = 16;
const SCOPE_KEY_LENGTH = 32;

function name(component: "table" | "field", value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw invalidAad(component, "empty");
  if (value.includes("\u0000")) throw invalidAad(component, "nul");
  if (value.includes(":")) throw invalidAad(component, "colon");
  if (!isWellFormed(value)) throw invalidAad(component, "malformed");
  return value;
}

/** The dedicated HMAC key of one `(table, field)` under a scope key (32 bytes). Zeroize it when done. */
export function blindIndexKey(scopeKey: Uint8Array, table: string, field: string): Bytes {
  assertBytes(scopeKey, SCOPE_KEY_LENGTH, "scopeKey");
  const info = utf8(`blind-index:${name("table", table)}:${name("field", field)}`);
  return hkdf(scopeKey, undefined, info, 32);
}

/** Applies a normalization. */
export function normalizeBlindIndexValue(value: string, normalize: BlindIndexNormalization = "exact"): string {
  if (typeof value !== "string" || !isWellFormed(value)) throw invalidInput("blindIndex", "type");
  switch (normalize) {
    case "exact":
      return value;
    case "lowercase":
      return value.normalize("NFC").toLowerCase().normalize("NFC");
    case "email":
      return value.trim().normalize("NFC").toLowerCase().normalize("NFC");
    default:
      throw unsupported("normalization");
  }
}

/** The 16-byte blind index of `value`. */
export function blindIndexBytes(scopeKey: Uint8Array, table: string, field: string, value: string, normalize: BlindIndexNormalization = "exact"): Bytes {
  const key = blindIndexKey(scopeKey, table, field);
  let data: Bytes | undefined;
  let mac: Bytes | undefined;
  try {
    data = utf8(normalizeBlindIndexValue(value, normalize));
    mac = hmacSha256(key, data);
    return mac.slice(0, BLIND_INDEX_LENGTH);
  } finally {
    zeroize(key, data, mac);
  }
}

/** The blind index of `value` as stored in a `_bi_<name>` column: base64url without padding (22 characters). */
export function blindIndex(scopeKey: Uint8Array, table: string, field: string, value: string, normalize: BlindIndexNormalization = "exact"): string {
  return bytesToBase64(blindIndexBytes(scopeKey, table, field, value, normalize), true);
}

/** The 16 bytes of a blind index given in either form (canonical base64url string or bytes). */
function indexBytes(x: string | Uint8Array): Uint8Array {
  if (x instanceof Uint8Array) {
    if (x.length !== BLIND_INDEX_LENGTH) throw invalidInput("blindIndex", "length", { expected: BLIND_INDEX_LENGTH, got: x.length });
    return x;
  }
  if (typeof x !== "string") throw invalidInput("blindIndex", "type");
  if (!/^[A-Za-z0-9_-]{22}$/.test(x)) throw invalidInput("blindIndex", "format");
  const b = guard(() => base64ToBytes(x), () => invalidInput("blindIndex", "format"));
  // Canonical only (the 2 spare bits of the last character are zero): one index, one string, as the server compares.
  if (b.length !== BLIND_INDEX_LENGTH || bytesToBase64(b, true) !== x) throw invalidInput("blindIndex", "format");
  return b;
}

/**
 * Constant-time comparison of two blind indexes, each as bytes or as its base64url string (any mix:
 * `blindIndexEquals(blindIndex(...), blindIndexBytes(...))` is true for the same inputs). A malformed index (wrong
 * length, not canonical base64url) is `E2eeInvalidInput` (`blindIndex`).
 */
export function blindIndexEquals(a: string | Uint8Array, b: string | Uint8Array): boolean {
  return constantTimeEqual(indexBytes(a), indexBytes(b));
}

/**
 * The HMAC key of ONE declared blind index (PR 6, `.e2ee({ blindIndexes })`): bound to its table, its index name, its
 * field and its normalization, so two indexes of one field (another name or normalization) never share a key or
 * values, and an index renamed or renormalized starts fresh.
 *
 *   info = "blind-index/2:" || table || ":" || name || ":" || field || ":" || normalize
 *
 * (no component may hold `:` or U+0000; the prefix is not `"blind-index:"`, so no `blindIndexKey` info equals one).
 * Zeroize it when done.
 */
export function namedBlindIndexKey(scopeKey: Uint8Array, ix: { table: string; name: string; field: string; normalize: BlindIndexNormalization }): Bytes {
  assertBytes(scopeKey, SCOPE_KEY_LENGTH, "scopeKey");
  if (ix.normalize !== "exact" && ix.normalize !== "lowercase" && ix.normalize !== "email") throw unsupported("normalization");
  const info = utf8(`blind-index/2:${name("table", ix.table)}:${name("field", ix.name)}:${name("field", ix.field)}:${ix.normalize}`);
  return hkdf(scopeKey, undefined, info, 32);
}

/** The blind index (base64url, 22 characters) of `value` under a key of `namedBlindIndexKey` (left intact). */
export function blindIndexWithKey(key: Uint8Array, value: string, normalize: BlindIndexNormalization): string {
  assertBytes(key, 32, "key");
  let data: Bytes | undefined;
  let mac: Bytes | undefined;
  try {
    data = utf8(normalizeBlindIndexValue(value, normalize));
    mac = hmacSha256(key, data);
    return bytesToBase64(mac.slice(0, BLIND_INDEX_LENGTH), true);
  } finally {
    zeroize(data, mac);
  }
}
