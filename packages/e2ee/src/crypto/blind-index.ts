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
 * Normalizations: `exact` (the string as is), `lowercase` (NFC, then `toLowerCase()`), `email` (trimmed, NFC,
 * lowercased; no provider-specific rules such as Gmail dots).
 */
import { bytesToBase64 } from "@freecorps/ember-values";
import { assertBytes, fail, invalidAad, invalidInput } from "../errors.ts";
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
      return value.normalize("NFC").toLowerCase();
    case "email":
      return value.trim().normalize("NFC").toLowerCase();
    default:
      throw fail("E2eeUnsupported", { what: "normalization" });
  }
}

/** The 16-byte blind index of `value`. */
export function blindIndexBytes(scopeKey: Uint8Array, table: string, field: string, value: string, normalize: BlindIndexNormalization = "exact"): Bytes {
  const key = blindIndexKey(scopeKey, table, field);
  const data = utf8(normalizeBlindIndexValue(value, normalize));
  try {
    const mac = hmacSha256(key, data);
    const out = mac.slice(0, BLIND_INDEX_LENGTH);
    zeroize(mac);
    return out;
  } finally {
    zeroize(key, data);
  }
}

/** The blind index of `value` as stored in a `_bi_<name>` column: base64url without padding (22 characters). */
export function blindIndex(scopeKey: Uint8Array, table: string, field: string, value: string, normalize: BlindIndexNormalization = "exact"): string {
  return bytesToBase64(blindIndexBytes(scopeKey, table, field, value, normalize), true);
}

/** Constant-time comparison of two blind indexes (strings or bytes). */
export function blindIndexEquals(a: string | Uint8Array, b: string | Uint8Array): boolean {
  const x = typeof a === "string" ? utf8(a) : a;
  const y = typeof b === "string" ? utf8(b) : b;
  return constantTimeEqual(x, y);
}
