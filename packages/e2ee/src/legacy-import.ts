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
import { MemoryMerkleTree, merkleInclusionProof, merkleLeafHash, merkleNodeHash, merkleRoot, verifyMerkleInclusion, type MerkleNodeAccessor } from "./kt/merkle.ts";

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
  return proofOver(t.keys.length, (i) => t.keys[i]!, (i) => t.tree.inclusion(i), pair);
}

function proofOver(size: number, keyAt: (i: number) => Uint8Array, pathOf: (i: number) => Uint8Array[], pair: LegacyImportPair): LegacyImportProof {
  const key = legacyImportKey(pair);
  const leaf = (index: number): LegacyImportLeaf => ({ index, key: new Uint8Array(keyAt(index)), path: pathOf(index).map((h) => new Uint8Array(h)) });
  // First leaf >= key.
  let lo = 0;
  let hi = size;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmp(keyAt(mid), key) < 0) lo = mid + 1;
    else hi = mid;
  }
  if (lo < size && cmp(keyAt(lo), key) === 0) return { kind: "inclusion", size, leaf: leaf(lo) };
  return { kind: "absence", size, ...(lo > 0 ? { left: leaf(lo - 1) } : {}), ...(lo < size ? { right: leaf(lo) } : {}) };
}

/**
 * A recorded import's tree as the server answers proofs from (PR 7, `legacy.proofs`): the packed keys as stored and
 * every level of complete-subtree hashes in one flat array per level (about 3 × 32 bytes per leaf, no object per
 * node), so the component can keep it built across calls.
 */
export type LegacyProofTree = { root: Bytes; size: number; keys: Uint8Array; node: MerkleNodeAccessor };

/** The `LegacyProofTree` of packed leaf keys (sorted, distinct, at least one: `E2eeInvalidInput` otherwise). */
export function legacyProofTree(packed: Uint8Array): LegacyProofTree {
  if (!(packed instanceof Uint8Array) || packed.length === 0 || packed.length % DIGEST_LENGTH !== 0) throw invalidInput("proof", "length");
  const keys = new Uint8Array(packed);
  const size = keys.length / DIGEST_LENGTH;
  const at = (b: Uint8Array, i: number) => b.subarray(i * DIGEST_LENGTH, (i + 1) * DIGEST_LENGTH);
  let level = new Uint8Array(keys.length);
  for (let i = 0; i < size; i++) {
    if (i > 0 && cmp(at(keys, i - 1), at(keys, i)) >= 0) throw invalidInput("proof", "format");
    level.set(merkleLeafHash(at(keys, i)), i * DIGEST_LENGTH);
  }
  const levels: Uint8Array[] = [level];
  while (level.length >= 2 * DIGEST_LENGTH) {
    const m = Math.floor(level.length / (2 * DIGEST_LENGTH));
    const up = new Uint8Array(m * DIGEST_LENGTH);
    for (let i = 0; i < m; i++) up.set(merkleNodeHash(at(level, 2 * i), at(level, 2 * i + 1)), i * DIGEST_LENGTH);
    levels.push(up);
    level = up;
  }
  const node: MerkleNodeAccessor = (l, i) => {
    const b = levels[l];
    if (!b || !Number.isSafeInteger(i) || i < 0 || (i + 1) * DIGEST_LENGTH > b.length) throw invalidInput("proof", "range");
    return at(b, i);
  };
  return { root: new Uint8Array(merkleRoot(size, node)) as Bytes, size, keys, node };
}

/** The proof for `pair` against a `LegacyProofTree` (the same as `legacyImportProof` against the same keys). */
export function legacyProofFrom(t: LegacyProofTree, pair: LegacyImportPair): LegacyImportProof {
  return proofOver(t.size, (i) => t.keys.subarray(i * DIGEST_LENGTH, (i + 1) * DIGEST_LENGTH), (i) => merkleInclusionProof(i, t.size, t.node), pair);
}

/**
 * What `legacy.proofs` answers for an import it did not get to in this call (its per-call budget of trees to build,
 * `E2EE_COMPONENT_LIMITS.legacyProofLeaves`): ask for that import again.
 */
export const LEGACY_PROOF_LATER = "later";

/** Imports asked about in one `legacy.proofs` call: the component refuses more (`linksPerPage`). */
export const LEGACY_PROOFS_PAGE = 256;

/**
 * One proof per import (in order), asking again for those the server answered `LEGACY_PROOF_LATER`, until each is
 * answered; null when an answer is malformed or a round answers none of what it was asked (no progress). Every call
 * (the first ones and the retries) asks about at most `LEGACY_PROOFS_PAGE` imports, in order. `stop`: called on each
 * proof as its page arrives; true ends the collection there (null, nothing more asked): a caller for whom one answer
 * is conclusive (a proof that is not of absence) never waits on, nor fails with, the pages after it.
 */
export async function collectLegacyProofs<I>(imports: readonly I[], ask: (subset: readonly I[]) => Promise<readonly unknown[] | null>, stop?: (imp: I, proof: unknown) => boolean): Promise<unknown[] | null> {
  const out: unknown[] = new Array<unknown>(imports.length).fill(null);
  let todo = imports.map((_, i) => i);
  while (todo.length) {
    const next: number[] = [];
    for (let at = 0; at < todo.length; at += LEGACY_PROOFS_PAGE) {
      const page = todo.slice(at, at + LEGACY_PROOFS_PAGE);
      const got = await ask(page.map((i) => imports[i]!));
      if (!Array.isArray(got) || got.length !== page.length) return null;
      for (let j = 0; j < page.length; j++) {
        const i = page[j]!;
        if (got[j] === LEGACY_PROOF_LATER) next.push(i);
        else if (stop?.(imports[i]!, got[j])) return null;
        else out[i] = got[j];
      }
    }
    if (next.length === todo.length) return null;
    todo = next;
  }
  return out;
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
