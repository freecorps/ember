/**
 * String and byte-order helpers with no import at all, for the crypto core (`crypto/bytes.ts`, `crypto/aad.ts`). The
 * structural guard of `/envelope` (`isE2eeEnvelope`, from `@freecorps/ember-server/e2ee-envelope`) applies the same
 * canonical `files` rule; test/envelope-core.test.ts checks that the two agree.
 */

/**
 * Whether `s` has no lone surrogate. TextEncoder turns each lone surrogate into U+FFFD, so two different strings
 * would encode to the same bytes: every string bound into an AAD or a KDF label must pass this.
 */
export function isWellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

/** Byte-wise lexicographic order (memcmp), for canonical sorting. */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}
