// Stable 32-bit hash for routing: queue partitions (#219) and catalog buckets (#218) both place a shard with it, so
// it must give the same number in every runtime (workerd, browsers, React Native, Node) and in every version.
//
// `stableHash(s)` = MurmurHash3 x86_32 (SMHasher's `MurmurHash3_x86_32`) of the UTF-8 bytes of `s.toWellFormed()`
// (a lone surrogate becomes U+FFFD, exactly as `TextEncoder` encodes it), seed 0, as an unsigned 32-bit integer.
// Pure JS with `Math.imul`: no `TextEncoder` and no byte array (the UTF-8 bytes are fed to the hash as they are
// made), and no ES2024 `String.prototype.toWellFormed` (Hermes lacks it). Pinned by SMHasher's reference vectors
// (test/hash.test.ts). Never change it: every partition and bucket already assigned depends on it.

const C1 = 0xcc9e2d51;
const C2 = 0x1b873593;

/** A 4-byte block (or the tail) scrambled before it is mixed into the state. */
function mixK(k: number): number {
  k = Math.imul(k, C1);
  k = (k << 15) | (k >>> 17);
  return Math.imul(k, C2);
}

function mixH(h: number, k: number): number {
  h ^= mixK(k);
  h = (h << 13) | (h >>> 19);
  return (Math.imul(h, 5) + 0xe6546b64) | 0;
}

function finish(h: number, k: number, tail: number, len: number): number {
  if (tail) h ^= mixK(k);
  h ^= len;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** MurmurHash3 x86_32 of raw bytes (SMHasher's `MurmurHash3_x86_32`), unsigned. */
export function murmur3x86_32(bytes: Uint8Array, seed = 0): number {
  let h = seed | 0;
  let k = 0;
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    k |= bytes[i]! << (8 * n);
    if (++n === 4) {
      h = mixH(h, k);
      k = 0;
      n = 0;
    }
  }
  return finish(h, k, n, bytes.length);
}

/**
 * MurmurHash3 x86_32 of `utf8(s.toWellFormed())`, seed 0, unsigned: the one hash queue partitions (#219) and catalog
 * buckets (#218) use. Same result as `murmur3x86_32(new TextEncoder().encode(s))`, without the encoder.
 */
export function stableHash(s: string): number {
  let h = 0;
  let k = 0;
  let n = 0;
  let len = 0;
  const push = (b: number) => {
    k |= b << (8 * n);
    if (++n === 4) {
      h = mixH(h, k);
      k = 0;
      n = 0;
    }
    len++;
  };
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) {
      push(c);
      continue;
    }
    if (c < 0x800) {
      push(0xc0 | (c >> 6));
      push(0x80 | (c & 0x3f));
      continue;
    }
    if (c >= 0xd800 && c <= 0xdfff) {
      const d = c <= 0xdbff && i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
        push(0xf0 | (c >> 18));
        push(0x80 | ((c >> 12) & 0x3f));
        push(0x80 | ((c >> 6) & 0x3f));
        push(0x80 | (c & 0x3f));
        continue;
      }
      c = 0xfffd; // a lone surrogate: what `toWellFormed()` makes of it
    }
    push(0xe0 | (c >> 12));
    push(0x80 | ((c >> 6) & 0x3f));
    push(0x80 | (c & 0x3f));
  }
  return finish(h, k, n, len);
}

/**
 * The partition (0..p-1) a shard's queue messages go to: `stableHash(shard) mod p` (0 for `p` = 1, without hashing).
 * Throws a `RangeError` when `p` is not an integer ≥ 1: callers sanitize P first (the runtime reads anything else in
 * `EMBER_QUEUE_PARTITIONS` as 1), so a bad P never silently becomes one partition.
 */
export function partitionOf(shard: string, p: number): number {
  if (!Number.isInteger(p) || p < 1) throw new RangeError(`partitionOf: p must be an integer >= 1, got ${String(p)}`);
  return p === 1 ? 0 : stableHash(shard) % p;
}
