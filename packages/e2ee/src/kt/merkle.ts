/**
 * The append-only Merkle log of Key Transparency (docs/design/e2ee.md §10, item 1): an RFC 6962 / RFC 9162 Merkle
 * tree over SHA-256, leaf hash `H(0x00 ‖ leaf)`, node hash `H(0x01 ‖ left ‖ right)`, the empty tree `H()`.
 *
 * - Proof GENERATION follows the definitions of RFC 6962 §2.1 (`MTH`, `PATH`, `SUBPROOF`) over a node accessor:
 *   `node(level, index)` is the hash of the perfect, aligned subtree of `2^level` leaves starting at
 *   `index · 2^level` (level 0: the leaf hashes). Every subtree the RFC's recursion asks for on its left side is
 *   such a perfect, aligned one, so a log that stores them (two rows per leaf, amortized: `appendLeaf`) builds any
 *   root or proof in O(log n) reads, without the leaves.
 * - Proof VERIFICATION follows the algorithms of RFC 9162 §2.1.3.2 (inclusion) and §2.1.4.2 (consistency), coded
 *   independently of the generation (the tests cross-check both on every pair of sizes).
 * - A compact range (`frontier`: the perfect subtrees of the right edge, one per set bit of the size) lets a witness
 *   append leaves and compute the new root itself, holding O(log n) hashes per log.
 *
 * Pure and synchronous: client-side (verification) and server-side (the log in `e2eeComponent`).
 */
import { concat, constantTimeEqual, type Bytes } from "../crypto/bytes.ts";
import { sha256 } from "../crypto/hkdf.ts";
import { invalidInput } from "../errors.ts";

export const MERKLE_HASH_LENGTH = 32;
/** The largest tree size the encoding of a proof position supports (a safe integer). */
const MAX_SIZE = Number.MAX_SAFE_INTEGER;

/** `H(0x00 ‖ data)`: an RFC 6962 leaf hash. */
export const merkleLeafHash = (data: Uint8Array): Bytes => sha256(concat(Uint8Array.of(0), data));
/** `H(0x01 ‖ left ‖ right)`: an RFC 6962 interior node hash. */
export const merkleNodeHash = (left: Uint8Array, right: Uint8Array): Bytes => sha256(concat(Uint8Array.of(1), left, right));
/** The root of the empty tree: `H()` (the SHA-256 of the empty string). */
export const merkleEmptyRoot = (): Bytes => sha256(new Uint8Array(0));

/** Hash of the perfect, aligned subtree of `2^level` leaves starting at leaf `index · 2^level`. */
export type MerkleNodeAccessor = (level: number, index: number) => Uint8Array;

const isSize = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= MAX_SIZE;

/** The largest power of two strictly smaller than `n` (n ≥ 2). */
function splitPoint(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

/**
 * Whether `n` is a power of two, for any safe integer (no 32-bit bitwise operator: `2 ** 32 + 1` is not one, though
 * `(n & (n - 1)) === 0` says so).
 */
function isPowerOfTwo(n: number): boolean {
  if (!Number.isSafeInteger(n) || n < 1) return false;
  let p = 1;
  while (p < n) p *= 2;
  return p === n;
}
/** Whether `[start, start + size)` is one perfect, aligned subtree. */
const perfect = (start: number, size: number): boolean => isPowerOfTwo(size) && start % size === 0;
const log2 = (size: number): number => Math.round(Math.log2(size));

/** `MTH(D[start : end])` from the node accessor (RFC 6962 §2.1). */
function mth(node: MerkleNodeAccessor, start: number, end: number): Bytes {
  const size = end - start;
  if (size === 0) return merkleEmptyRoot();
  if (perfect(start, size)) return new Uint8Array(node(log2(size), start / size));
  const k = splitPoint(size);
  return merkleNodeHash(mth(node, start, start + k), mth(node, start + k, end));
}

/** The root of a tree of `size` leaves. */
export function merkleRoot(size: number, node: MerkleNodeAccessor): Bytes {
  if (!isSize(size)) throw invalidInput("proof", "range");
  return mth(node, 0, size);
}

/** `PATH(m, D[start : end])` (RFC 6962 §2.1.1): the audit path of leaf `m` (relative to `start`), leaf to root. */
function path(node: MerkleNodeAccessor, m: number, start: number, end: number): Bytes[] {
  const size = end - start;
  if (size <= 1) return [];
  const k = splitPoint(size);
  if (m < k) return [...path(node, m, start, start + k), mth(node, start + k, end)];
  return [...path(node, m - k, start + k, end), mth(node, start, start + k)];
}

/** The inclusion proof of leaf `index` in the tree of `size` leaves (RFC 6962 `PATH`). */
export function merkleInclusionProof(index: number, size: number, node: MerkleNodeAccessor): Bytes[] {
  if (!isSize(size) || !isSize(index) || index >= size) throw invalidInput("proof", "range");
  return path(node, index, 0, size);
}

/** `SUBPROOF(m, D[start : end], b)` (RFC 6962 §2.1.2). */
function subproof(node: MerkleNodeAccessor, m: number, start: number, end: number, b: boolean): Bytes[] {
  const size = end - start;
  if (m === size) return b ? [] : [mth(node, start, end)];
  const k = splitPoint(size);
  if (m <= k) return [...subproof(node, m, start, start + k, b), mth(node, start + k, end)];
  return [...subproof(node, m - k, start + k, end, false), mth(node, start, start + k)];
}

/** The consistency proof from the tree of `from` leaves to the tree of `to` leaves (RFC 6962 `PROOF(m, D[n])`). */
export function merkleConsistencyProof(from: number, to: number, node: MerkleNodeAccessor): Bytes[] {
  if (!isSize(from) || !isSize(to) || from > to) throw invalidInput("proof", "range");
  if (from === 0 || from === to) return [];
  return subproof(node, from, 0, to, true);
}

const isHash = (h: unknown): h is Uint8Array => h instanceof Uint8Array && h.length === MERKLE_HASH_LENGTH;
/** A dense array of hashes (`every` skips the holes of a sparse array: this does not). */
function isHashList(xs: unknown): xs is Uint8Array[] {
  if (!Array.isArray(xs)) return false;
  for (let i = 0; i < xs.length; i++) if (!Object.prototype.hasOwnProperty.call(xs, i) || !isHash(xs[i])) return false;
  return true;
}

/**
 * RFC 9162 §2.1.3.2: whether `proof` proves the leaf hash `leaf` at `index` in the tree of `size` leaves with root
 * `root`. Never throws (a malformed input is `false`).
 */
export function verifyMerkleInclusion(leaf: Uint8Array, index: number, size: number, proof: readonly Uint8Array[], root: Uint8Array): boolean {
  if (!isHash(leaf) || !isHash(root) || !isSize(index) || !isSize(size) || index >= size || !isHashList(proof)) return false;
  let fn = index;
  let sn = size - 1;
  let r: Uint8Array = leaf;
  for (const p of proof) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = merkleNodeHash(p, r);
      if (fn % 2 === 0) {
        // Right-shift until fn is odd (or zero).
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else r = merkleNodeHash(r, p);
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && constantTimeEqual(r, root);
}

/**
 * RFC 9162 §2.1.4.2: whether `proof` proves that the tree of `to` leaves with root `toRoot` extends the tree of
 * `from` leaves with root `fromRoot`. `from = 0` is consistent with anything (the empty tree); `from = to` needs equal
 * roots and an empty proof. Never throws.
 */
export function verifyMerkleConsistency(from: number, to: number, fromRoot: Uint8Array, toRoot: Uint8Array, proof: readonly Uint8Array[]): boolean {
  if (!isSize(from) || !isSize(to) || from > to || !isHash(toRoot) || !isHashList(proof)) return false;
  if (from === 0) return proof.length === 0;
  if (!isHash(fromRoot)) return false;
  if (from === to) return proof.length === 0 && constantTimeEqual(fromRoot, toRoot);
  // `from < to`: a proof is never empty, whether or not `from` is a power of two (RFC 9162 §2.1.4.2).
  if (proof.length === 0) return false;
  // If `from` is an exact power of two, `fromRoot` is the first node of the path.
  const nodes: Uint8Array[] = isPowerOfTwo(from) ? [fromRoot, ...proof] : [...proof];
  let fn = from - 1;
  let sn = to - 1;
  while (fn % 2 === 1) {
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  let fr: Uint8Array = nodes[0]!;
  let sr: Uint8Array = nodes[0]!;
  for (const c of nodes.slice(1)) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      fr = merkleNodeHash(c, fr);
      sr = merkleNodeHash(c, sr);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else sr = merkleNodeHash(sr, c);
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && constantTimeEqual(fr, fromRoot) && constantTimeEqual(sr, toRoot);
}

// ------------------------------------------------------------------------------------------- appending

/**
 * The perfect subtrees completed by appending leaf hash `leaf` at index `size` (level 0 is the leaf itself): what a
 * log stores so `node(level, index)` is one read. `node` reads the subtrees already stored (the left siblings).
 */
export function merkleAppend(size: number, leaf: Uint8Array, node: MerkleNodeAccessor): { level: number; index: number; hash: Bytes }[] {
  if (!isSize(size) || size === MAX_SIZE || !isHash(leaf)) throw invalidInput("proof", "range");
  const out = [{ level: 0, index: size, hash: new Uint8Array(leaf) as Bytes }];
  let h: Bytes = new Uint8Array(leaf) as Bytes;
  let index = size;
  let level = 0;
  while (index % 2 === 1) {
    h = merkleNodeHash(node(level, index - 1), h);
    index = Math.floor(index / 2);
    level++;
    out.push({ level, index, hash: h });
  }
  return out;
}

/**
 * A compact range of the whole tree: the perfect subtrees of its right edge, largest first (one per set bit of
 * `size`). Enough to append and to compute the root, nothing else.
 */
export type MerkleFrontier = { size: number; nodes: Uint8Array[] };

export const emptyFrontier = (): MerkleFrontier => ({ size: 0, nodes: [] });

/** The frontier after appending leaf hash `leaf`. */
export function frontierAppend(f: MerkleFrontier, leaf: Uint8Array): MerkleFrontier {
  if (!isHash(leaf) || f.size >= MAX_SIZE) throw invalidInput("proof", "range");
  const nodes = [...f.nodes];
  let h: Uint8Array = leaf;
  let size = f.size;
  // Merge while the lowest subtree has the same size as the new one (the low bits of `size` that are set).
  while (size % 2 === 1) {
    h = merkleNodeHash(nodes.pop()!, h);
    size = Math.floor(size / 2);
  }
  nodes.push(h);
  return { size: f.size + 1, nodes };
}

/** The root of the tree a frontier describes. */
export function frontierRoot(f: MerkleFrontier): Bytes {
  if (f.size === 0) return merkleEmptyRoot();
  let r: Uint8Array = f.nodes[f.nodes.length - 1]!;
  for (let i = f.nodes.length - 2; i >= 0; i--) r = merkleNodeHash(f.nodes[i]!, r);
  return new Uint8Array(r) as Bytes;
}

/** Whether `f` is well-formed: as many 32-byte nodes as set bits in `size`. */
export function isFrontier(f: unknown): f is MerkleFrontier {
  if (typeof f !== "object" || f === null) return false;
  const x = f as { size?: unknown; nodes?: unknown };
  if (!isSize(x.size) || !isHashList(x.nodes)) return false;
  let bits = 0;
  for (let s = x.size; s > 0; s = Math.floor(s / 2)) bits += s % 2;
  return bits === x.nodes.length;
}

// ------------------------------------------------------------------------------------------- in memory

/**
 * An in-memory tree over leaf hashes (tests, benchmarks, small logs): stores every perfect subtree as it appends,
 * like the component's log does in its rows.
 */
export class MemoryMerkleTree {
  private readonly levels: Bytes[][] = [];
  get size(): number {
    return this.levels[0]?.length ?? 0;
  }
  readonly node: MerkleNodeAccessor = (level, index) => {
    const h = this.levels[level]?.[index];
    if (!h) throw invalidInput("proof", "range");
    return h;
  };
  append(leafHash: Uint8Array): void {
    for (const n of merkleAppend(this.size, leafHash, this.node)) (this.levels[n.level] ??= [])[n.index] = n.hash;
  }
  root(size = this.size): Bytes {
    return merkleRoot(size, this.node);
  }
  inclusion(index: number, size = this.size): Bytes[] {
    return merkleInclusionProof(index, size, this.node);
  }
  consistency(from: number, to = this.size): Bytes[] {
    return merkleConsistencyProof(from, to, this.node);
  }
}
