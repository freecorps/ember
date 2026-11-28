/**
 * String and byte-order helpers with no import at all, shared by the crypto core (`crypto/bytes.ts`, `crypto/aad.ts`)
 * and the light `/envelope` entry point (which must not pull `errors.ts`, `@freecorps/ember-server` or `@noble/*`).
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

let encoder: TextEncoder | undefined;

/**
 * Whether `files` is in the canonical form the AAD requires (docs/design/e2ee.md §3.2): each id a non-empty,
 * well-formed string of at most `maxLength` code units with no `,` nor U+0000, in strictly ascending order of UTF-8
 * bytes (so no duplicates).
 */
export function isCanonicalFileList(files: readonly unknown[], maxLength: number): boolean {
  encoder ??= new TextEncoder();
  let prev: Uint8Array | undefined;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (typeof f !== "string" || f.length === 0 || f.length > maxLength || f.includes(",") || f.includes("\u0000") || !isWellFormed(f)) return false;
    const b = encoder.encode(f);
    if (prev !== undefined && compareBytes(prev, b) >= 0) return false;
    prev = b;
  }
  return true;
}
