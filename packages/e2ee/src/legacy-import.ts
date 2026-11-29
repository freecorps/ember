/**
 * The set a `legacy_import` event signs (docs/design/e2ee.md §3.2, "Proveniência do conteúdo migrado"): the pairs
 * `(docId, SHA-256(iv ‖ ct ‖ kc))` a migration runner sealed from content the server held (plaintext or `hpke-*`), as
 * an RFC 6962 Merkle tree whose leaves are the pairs' KEYS, `SHA-256(utf8(docId) ‖ 0x00 ‖ digest)`, sorted by their
 * bytes and distinct. `root` is what the event carries.
 *
 * Sorted leaves give both answers a reader needs, each bound to positions by the RFC 6962 audit path (it fixes the
 * leaf's index; the size only as far as the path's shape goes, which is all the checks below need: a leaf passed off
 * as the last one, with a size ending at it, does not rebuild the root):
 * - inclusion: the pair's key at some index (`"legacy-import"`: content from before the migration);
 * - absence: two ADJACENT leaves (`index`, `index + 1`) with `left < key < right`, or the first leaf with `key <
 *   first`, or the last with `last < key`. Versions of one `docId` are different keys (the digest is in it), so a
 *   member's later edit is absent from every set.
 *
 * The runner (PR 7) builds the tree with `legacyImportTree`, appends the signed event, waits for `ktCovers` (the
 * witness admitted it) with `waitForKtCoverage`, and only then writes the batch; the server keeps the keys of each
 * batch and serves `legacyImportProof` for a document. Pure: no I/O.
 */
import { concat, constantTimeEqual, utf8, type Bytes } from "./crypto/bytes.ts";
import { sha256 } from "./crypto/hkdf.ts";
import { invalidInput } from "./errors.ts";
import { MemoryMerkleTree, merkleLeafHash, verifyMerkleInclusion } from "./kt/merkle.ts";

/** One sealed document of a migration batch: its id and its payload digest (`legacyImportDigest`). */
export type LegacyImportPair = { docId: string; digest: Uint8Array };

/** One leaf, with the audit path that places it at `index` in the tree of `size` leaves. */
export type LegacyImportLeaf = { index: number; key: Uint8Array; path: Uint8Array[] };

/**
 * A proof about one pair against one root: `inclusion` (the pair's own leaf), or `absence` (the neighbours around
 * where its key would be: `left` and/or `right`, adjacent).
 */
export type LegacyImportProof =
  | { kind: "inclusion"; size: number; leaf: LegacyImportLeaf }
  | { kind: "absence"; size: number; left?: LegacyImportLeaf; right?: LegacyImportLeaf };

const DIGEST_LENGTH = 32;

/** `SHA-256(iv ‖ ct ‖ kc)` of an envelope: the payload digest its `wk` authenticates (and the pair's second half). */
export const legacyImportDigest = (e: { iv: Uint8Array; ct: Uint8Array; kc: Uint8Array }): Bytes => sha256(concat(e.iv, e.ct, e.kc));

/** The leaf key of a pair: `SHA-256(utf8(docId) ‖ 0x00 ‖ digest)`. */
export function legacyImportKey(p: LegacyImportPair): Bytes {
  if (typeof p?.docId !== "string" || p.docId.length === 0 || p.docId.includes("\u0000")) throw invalidInput("id", "format");
  if (!(p.digest instanceof Uint8Array) || p.digest.length !== DIGEST_LENGTH) throw invalidInput("proof", "length");
  return sha256(concat(utf8(p.docId), Uint8Array.of(0), p.digest));
}

/** Byte order of two keys (unsigned, lexicographic). */
function cmp(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

/** A batch's tree: its sorted, distinct keys and root. At least one pair. */
export type LegacyImportTree = { root: Bytes; keys: readonly Bytes[]; tree: MemoryMerkleTree };

export function legacyImportTree(pairs: readonly LegacyImportPair[]): LegacyImportTree {
  if (!Array.isArray(pairs) || pairs.length === 0) throw invalidInput("proof", "length");
  const keys = pairs.map(legacyImportKey).sort(cmp);
  const distinct = keys.filter((k, i) => i === 0 || cmp(keys[i - 1]!, k) !== 0);
  const tree = new MemoryMerkleTree();
  for (const k of distinct) tree.append(merkleLeafHash(k));
  return { root: tree.root(), keys: distinct, tree };
}

/**
 * A batch's tree from its leaf keys as the server stores them (PR 7, `legacy.proofs`): sorted and distinct, at least
 * one (`E2eeInvalidInput` otherwise: the server rebuilds the root it checks against the signed event).
 */
export function legacyImportTreeFromKeys(keys: readonly Uint8Array[]): LegacyImportTree {
  if (!Array.isArray(keys) || keys.length === 0) throw invalidInput("proof", "length");
  const tree = new MemoryMerkleTree();
  const out: Bytes[] = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (!(k instanceof Uint8Array) || k.length !== DIGEST_LENGTH) throw invalidInput("proof", "length");
    if (i > 0 && cmp(keys[i - 1]!, k) >= 0) throw invalidInput("proof", "format");
    out.push(new Uint8Array(k) as Bytes);
    tree.append(merkleLeafHash(k));
  }
  return { root: tree.root(), keys: out, tree };
}

/** The proof the server serves for `pair` against a batch it holds (`legacyImportTree`). */
export function legacyImportProof(t: LegacyImportTree, pair: LegacyImportPair): LegacyImportProof {
  const key = legacyImportKey(pair);
  const size = t.keys.length;
  const leaf = (index: number): LegacyImportLeaf => ({ index, key: t.keys[index]!, path: t.tree.inclusion(index) });
  // First leaf >= key.
  let lo = 0;
  let hi = size;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmp(t.keys[mid]!, key) < 0) lo = mid + 1;
    else hi = mid;
  }
  if (lo < size && cmp(t.keys[lo]!, key) === 0) return { kind: "inclusion", size, leaf: leaf(lo) };
  return { kind: "absence", size, ...(lo > 0 ? { left: leaf(lo - 1) } : {}), ...(lo < size ? { right: leaf(lo) } : {}) };
}

const isLeaf = (l: unknown, size: number): l is LegacyImportLeaf => {
  if (typeof l !== "object" || l === null) return false;
  const x = l as LegacyImportLeaf;
  // Every element of the path a 32-byte hash, before anything reaches the Merkle verifier.
  return Number.isSafeInteger(x.index) && x.index >= 0 && x.index < size && x.key instanceof Uint8Array && x.key.length === DIGEST_LENGTH && Array.isArray(x.path) && x.path.length <= 64 && x.path.every((h) => h instanceof Uint8Array && h.length === DIGEST_LENGTH);
};
const placed = (root: Uint8Array, size: number, l: LegacyImportLeaf): boolean => verifyMerkleInclusion(merkleLeafHash(l.key), l.index, size, l.path, root);

/**
 * What `proof` shows about `pair` under `root`: `"included"`, `"absent"`, or `null` when it proves nothing (malformed,
 * another tree, neighbours that are not adjacent or do not surround the key). Never throws on a bad proof: a reader
 * treats `null` as "not proven" (fail-closed: `"legacy-import"`).
 */
export function checkLegacyImport(root: Uint8Array, pair: LegacyImportPair, proof: unknown): "included" | "absent" | null {
  let key: Bytes;
  try {
    key = legacyImportKey(pair);
  } catch {
    return null;
  }
  if (!(root instanceof Uint8Array) || root.length !== DIGEST_LENGTH || typeof proof !== "object" || proof === null) return null;
  const p = proof as LegacyImportProof;
  const size = p.size;
  if (!Number.isSafeInteger(size) || size < 1) return null;
  if (p.kind === "inclusion") return isLeaf(p.leaf, size) && constantTimeEqual(p.leaf.key, key) && placed(root, size, p.leaf) ? "included" : null;
  if (p.kind !== "absence") return null;
  const { left, right } = p;
  if (left === undefined && right === undefined) return null;
  if (left !== undefined && !(isLeaf(left, size) && cmp(left.key, key) < 0 && placed(root, size, left))) return null;
  if (right !== undefined && !(isLeaf(right, size) && cmp(key, right.key) < 0 && placed(root, size, right))) return null;
  // Adjacent, or at an end of the tree.
  if (left && right) return right.index === left.index + 1 ? "absent" : null;
  if (left) return left.index === size - 1 ? "absent" : null;
  return right!.index === 0 ? "absent" : null;
}
