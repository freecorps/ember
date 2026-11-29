/**
 * The Verifiable Map of Key Transparency (docs/design/e2ee.md §10, item 1): a 256-bit Sparse Merkle Tree holding ONE
 * authoritative entry per entity, indexed by `mapKey(chain, entity) = SHA-256(encode("ember-e2ee:v1:kt:map-key",
 * chain ‖ entity))` (a canonical encoding with its own label: a user id and an org id that are equal never share a
 * leaf), mapping to the head of that entity's sigchain:
 * `MapEntry = (chainGen, latestSeq, latestSigchainHash, entryTimestamp, genTimestamp)`.
 *
 * ## Hashing
 * - empty subtree: 32 zero bytes (`SMT_EMPTY`), at every depth (`node(EMPTY, EMPTY) = EMPTY`: the default node);
 * - value: `SHA-256(encode("ember-e2ee:v1:kt:map-entry", entry))`;
 * - leaf: `SHA-256(0x00 ‖ "ember-e2ee:v1:kt:smt" ‖ key ‖ valueHash)`;
 * - node: `SHA-256(0x01 ‖ "ember-e2ee:v1:kt:smt" ‖ left ‖ right)`.
 * A subtree holding exactly one leaf is that leaf's hash, placed where its prefix becomes unique (a "shortcut" leaf,
 * as in Diem's sparse Merkle tree): a path is `log2(n)` nodes deep on average, not 256, so proofs, updates and the
 * rows a log writes stay small. The bit of depth `j` of a key is bit `7 - j % 8` of byte `j / 8` (MSB first); `0`
 * goes left.
 *
 * ## Proofs
 * A proof for `key` is the siblings along its path, top-down (`siblings[j]`: the other child of the path's node at
 * depth `j`), and what the path ends on at depth `siblings.length`: nothing (`leaf: null`, the empty subtree) or a
 * leaf `(key', valueHash)`. It proves inclusion when `key' = key`, and non-inclusion when the path ends empty or on
 * another key sharing the same `siblings.length` first bits. Only the CANONICAL proof is accepted: a path ends where
 * the tree's shape puts its terminal, so the sibling just above a terminal (`siblings[d - 1]`) is never empty (an
 * empty one would mean a "padded" path: an extra empty level whose update would compute a non-canonical root, one no
 * honest store builds). Soundness needs only that leaf and node hashes are
 * domain-separated and that no hash output is all-zero: two proofs for one key under one root that disagree on its
 * value would collide at the depth where they part. On the wire a proof is compact: a bitmap of the non-empty
 * siblings and only those (`encodeSmtProof`, canonical: one encoding per proof).
 *
 * An UPDATE proof is the proof of the key's previous state under the old root: from it and the new value, the new
 * root follows (`smtRootAfter`), so a witness checks a transition `mapRoot[i-1] → mapRoot[i]` without the tree.
 * Entries are never deleted (an entity's head only moves forward).
 *
 * Pure and synchronous. `SmtStore` is the storage seam: in memory here, rows in `e2eeComponent` (`kt/log.ts`).
 */
import { decodeLabeled, encodeLabeled, idFits, type Kind } from "../codec.ts";
import { concat, constantTimeEqual, utf8, type Bytes } from "../crypto/bytes.ts";
import { sha256 } from "../crypto/hkdf.ts";
import { invalidInput } from "../errors.ts";
import type { SigchainName } from "../sigchain.ts";

export const SMT_DEPTH = 256;
export const SMT_HASH_LENGTH = 32;
/** The hash of an empty subtree (any depth). */
export const SMT_EMPTY: Bytes = new Uint8Array(SMT_HASH_LENGTH);

const MAP_KEY_LABEL = "ember-e2ee:v1:kt:map-key";
const ENTRY_LABEL = "ember-e2ee:v1:kt:map-entry";
const PROOF_LABEL = "ember-e2ee:v1:kt:smt-proof";
const TREE_LABEL = utf8("ember-e2ee:v1:kt:smt");

const MAP_KEY: Kind = { struct: [["chain", { enum: ["user", "org"] }], ["entity", "id"]] };
const ENTRY: Kind = {
  struct: [
    ["chainGen", "u64"],
    ["latestSeq", "u64"],
    ["latestSigchainHash", "hash"],
    ["entryTimestamp", "u64"],
    ["genTimestamp", "u64"],
  ],
};
const PROOF: Kind = {
  struct: [
    ["depth", "u64"],
    ["bitmap", "bytes"],
    ["siblings", { list: "hash" }],
    ["leaf", { opt: { struct: [["key", "hash"], ["valueHash", "hash"]] } }],
  ],
};

/**
 * The map's entry for one entity: the head of its sigchain as the log last published it. `entryTimestamp`: when this
 * entry entered the map (the epoch's timestamp); `genTimestamp`: when the entry of this generation's first link did
 * (what an IdP assertion's `exp` is checked against in historical reads, docs/design/e2ee.md §10).
 */
export type MapEntry = { chainGen: number; latestSeq: number; latestSigchainHash: Bytes; entryTimestamp: number; genTimestamp: number };

const isHash = (h: unknown): h is Uint8Array => h instanceof Uint8Array && h.length === SMT_HASH_LENGTH;
/** A dense array of at most `max` hashes (`every` skips the holes of a sparse array: this does not). */
function isHashList(xs: unknown, max: number): xs is Uint8Array[] {
  if (!Array.isArray(xs) || xs.length > max) return false;
  for (let i = 0; i < xs.length; i++) if (!Object.prototype.hasOwnProperty.call(xs, i) || !isHash(xs[i])) return false;
  return true;
}

/** The map key of an entity: `SHA-256(encode(label, chain ‖ entity))`. */
export function mapKey(chain: SigchainName, entity: string): Bytes {
  if ((chain !== "user" && chain !== "org") || !idFits(entity)) throw invalidInput("id", "format");
  return sha256(encodeLabeled(MAP_KEY_LABEL, MAP_KEY, { chain, entity }));
}

/** Whether `e` is a well-formed entry. */
export function isMapEntry(e: unknown): e is MapEntry {
  if (typeof e !== "object" || e === null) return false;
  const x = e as Record<string, unknown>;
  const n = (v: unknown, min: number) => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
  return n(x.chainGen, 1) && n(x.latestSeq, 1) && isHash(x.latestSigchainHash) && n(x.entryTimestamp, 0) && n(x.genTimestamp, 0);
}

/** The canonical bytes of an entry. */
export function encodeMapEntry(e: MapEntry): Bytes {
  if (!isMapEntry(e)) throw invalidInput("proof", "format");
  return encodeLabeled(ENTRY_LABEL, ENTRY, e);
}

/** The value hash of an entry. */
export const mapEntryHash = (e: MapEntry): Bytes => sha256(encodeMapEntry(e));

export const smtLeafHash = (key: Uint8Array, valueHash: Uint8Array): Bytes => sha256(concat(Uint8Array.of(0), TREE_LABEL, key, valueHash));
export function smtNodeHash(left: Uint8Array, right: Uint8Array): Bytes {
  if (constantTimeEqual(left, SMT_EMPTY) && constantTimeEqual(right, SMT_EMPTY)) return new Uint8Array(SMT_EMPTY) as Bytes;
  return sha256(concat(Uint8Array.of(1), TREE_LABEL, left, right));
}

/** Bit `depth` of a key (MSB first). */
export const keyBit = (key: Uint8Array, depth: number): 0 | 1 => ((key[depth >> 3]! >> (7 - (depth & 7))) & 1) as 0 | 1;

/** The bits of a key as a string of `0`/`1` (a node's path is a prefix of it). */
function keyBits(key: Uint8Array): string {
  let s = "";
  for (const b of key) s += b.toString(2).padStart(8, "0");
  return s;
}

/** The first depth where two keys differ (`SMT_DEPTH` when equal). */
function firstDiff(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < SMT_DEPTH; i++) if (keyBit(a, i) !== keyBit(b, i)) return i;
  return SMT_DEPTH;
}

// ------------------------------------------------------------------------------------------------ proofs

export type SmtProofLeaf = { key: Bytes; valueHash: Bytes };
export type SmtProof = { siblings: Bytes[]; leaf: SmtProofLeaf | null };

/** What a proof says about its key: its value hash, or that it is absent. */
export type SmtLookup = { present: true; valueHash: Bytes } | { present: false };

/** Folds a terminal hash at depth `siblings.length` up to the root along `key`. */
function fold(key: Uint8Array, siblings: readonly Uint8Array[], terminal: Uint8Array): Bytes {
  let h: Uint8Array = terminal;
  for (let j = siblings.length - 1; j >= 0; j--) h = keyBit(key, j) === 1 ? smtNodeHash(siblings[j]!, h) : smtNodeHash(h, siblings[j]!);
  return new Uint8Array(h) as Bytes;
}

/** The proof's terminal and what it says about `key`, if well-formed (no root check). */
function terminalOf(key: Uint8Array, proof: SmtProof): { hash: Uint8Array; lookup: SmtLookup } | null {
  if (typeof proof !== "object" || proof === null || !isHashList(proof.siblings, SMT_DEPTH)) return null;
  const d = proof.siblings.length;
  // Canonical: the terminal's sibling is never empty (else the subtree above holds one leaf or none, and the path
  // would end higher).
  if (d > 0 && constantTimeEqual(proof.siblings[d - 1]!, SMT_EMPTY)) return null;
  const leaf = proof.leaf;
  if (leaf === null) return { hash: SMT_EMPTY, lookup: { present: false } };
  if (typeof leaf !== "object" || !isHash(leaf.key) || !isHash(leaf.valueHash)) return null;
  const hash = smtLeafHash(leaf.key, leaf.valueHash);
  if (constantTimeEqual(leaf.key, key)) return { hash, lookup: { present: true, valueHash: new Uint8Array(leaf.valueHash) as Bytes } };
  // Another key: it must share the path's prefix (and so differ below it).
  if (firstDiff(leaf.key, key) < d) return null;
  return { hash, lookup: { present: false } };
}

/**
 * What `proof` proves about `key` under `root`: its value hash, or its absence. `null` when the proof is malformed or
 * does not lead to `root`.
 */
export function verifySmtProof(root: Uint8Array, key: Uint8Array, proof: SmtProof): SmtLookup | null {
  if (!isHash(root) || !isHash(key)) return null;
  const t = terminalOf(key, proof);
  if (!t) return null;
  return constantTimeEqual(fold(key, proof.siblings, t.hash), root) ? t.lookup : null;
}

/** Whether `proof` proves `entry` (or, with `null`, the absence of `key`) under `root`. */
export function verifySmtEntry(root: Uint8Array, key: Uint8Array, proof: SmtProof, entry: MapEntry | null): boolean {
  const r = verifySmtProof(root, key, proof);
  if (!r) return false;
  if (entry === null) return !r.present;
  return r.present && isMapEntry(entry) && constantTimeEqual(r.valueHash, mapEntryHash(entry));
}

/**
 * The root after setting `key` to `valueHash`, from the update proof of its previous state under `root` (which it
 * checks): `null` when the proof does not verify. The tree's shape is the canonical one (`MemorySmt` builds the same).
 */
export function smtRootAfter(root: Uint8Array, key: Uint8Array, proof: SmtProof, valueHash: Uint8Array): Bytes | null {
  if (!isHash(valueHash) || verifySmtProof(root, key, proof) === null) return null;
  const d = proof.siblings.length;
  const leaf = smtLeafHash(key, valueHash);
  const other = proof.leaf;
  if (other === null || constantTimeEqual(other.key, key)) return fold(key, proof.siblings, leaf);
  // Split under the other leaf: both leaves where their keys part, one-child nodes from there up to depth `d`.
  // s >= d: terminalOf refused a proof whose other leaf differs from `key` before depth d.
  const s = firstDiff(key, other.key);
  const otherHash = smtLeafHash(other.key, other.valueHash);
  let h = keyBit(key, s) === 1 ? smtNodeHash(otherHash, leaf) : smtNodeHash(leaf, otherHash);
  for (let j = s - 1; j >= d; j--) h = keyBit(key, j) === 1 ? smtNodeHash(SMT_EMPTY, h) : smtNodeHash(h, SMT_EMPTY);
  return fold(key, proof.siblings, h);
}

/** A proof's compact, canonical bytes (bitmap of the non-empty siblings, then those siblings). */
export function encodeSmtProof(proof: SmtProof): Bytes {
  if (typeof proof !== "object" || proof === null || !isHashList(proof.siblings, SMT_DEPTH)) throw invalidInput("proof", "format");
  const d = proof.siblings.length;
  const bitmap = new Uint8Array(Math.ceil(d / 8));
  const nonEmpty: Uint8Array[] = [];
  proof.siblings.forEach((s, j) => {
    if (constantTimeEqual(s, SMT_EMPTY)) return;
    bitmap[j >> 3]! |= 1 << (7 - (j & 7));
    nonEmpty.push(s);
  });
  const leaf = proof.leaf;
  if (leaf !== null && (typeof leaf !== "object" || !isHash(leaf.key) || !isHash(leaf.valueHash))) throw invalidInput("proof", "format");
  return encodeLabeled(PROOF_LABEL, PROOF, { depth: d, bitmap, siblings: nonEmpty, leaf: leaf ?? undefined });
}

/** Decodes `encodeSmtProof` strictly (one encoding per proof: padding bits zero, no empty sibling listed). */
export function decodeSmtProof(bytes: Uint8Array): SmtProof {
  const bad = () => invalidInput("proof", "format");
  if (!(bytes instanceof Uint8Array)) throw bad();
  let x: { depth: number; bitmap: Uint8Array; siblings: Bytes[]; leaf?: SmtProofLeaf };
  try {
    x = decodeLabeled(PROOF_LABEL, PROOF, bytes) as typeof x;
  } catch {
    throw bad();
  }
  if (x.depth > SMT_DEPTH || x.bitmap.length !== Math.ceil(x.depth / 8)) throw bad();
  const siblings: Bytes[] = [];
  let next = 0;
  for (let j = 0; j < x.bitmap.length * 8; j++) {
    const set = ((x.bitmap[j >> 3]! >> (7 - (j & 7))) & 1) === 1;
    if (j >= x.depth) {
      if (set) throw bad();
      continue;
    }
    if (!set) siblings.push(new Uint8Array(SMT_EMPTY) as Bytes);
    else {
      const s = x.siblings[next++];
      if (!s || constantTimeEqual(s, SMT_EMPTY)) throw bad();
      siblings.push(s);
    }
  }
  if (next !== x.siblings.length) throw bad();
  return { siblings, leaf: x.leaf ?? null };
}

// ------------------------------------------------------------------------------------------------ storage

/** A stored node: an interior node, or a (shortcut) leaf with its key and value hash. */
export type SmtNode = { kind: "node"; hash: Uint8Array } | { kind: "leaf"; hash: Uint8Array; key: Uint8Array; valueHash: Uint8Array };

/**
 * Where a tree keeps its non-empty nodes, by path (the `0`/`1` prefix of the keys below it; `""` is the root). A
 * missing path is an empty subtree. Synchronous (a mutation's reads and writes, D6).
 */
export interface SmtStore {
  get(path: string): SmtNode | null;
  put(path: string, node: SmtNode): void;
}

/** The root hash of a stored tree. */
export const smtStoredRoot = (store: SmtStore): Bytes => new Uint8Array(store.get("")?.hash ?? SMT_EMPTY) as Bytes;

/** The proof for `key` in a stored tree (O(depth) reads). */
export function smtProve(store: SmtStore, key: Uint8Array): SmtProof {
  if (!isHash(key)) throw invalidInput("key", "length");
  const bits = keyBits(key);
  const siblings: Bytes[] = [];
  for (let d = 0; d <= SMT_DEPTH; d++) {
    const node = store.get(bits.slice(0, d));
    if (!node) return { siblings, leaf: null };
    if (node.kind === "leaf") return { siblings, leaf: { key: new Uint8Array(node.key) as Bytes, valueHash: new Uint8Array(node.valueHash) as Bytes } };
    if (d === SMT_DEPTH) break;
    const sib = store.get(bits.slice(0, d) + (bits[d] === "0" ? "1" : "0"));
    siblings.push(new Uint8Array(sib?.hash ?? SMT_EMPTY) as Bytes);
  }
  throw invalidInput("proof", "format");
}

/**
 * Sets `key` to `valueHash` in a stored tree: returns the update proof (the key's previous state under the previous
 * root) and the new root. Writes the leaf and the nodes on its path: `depth + 1` rows (`+ 1` when it splits another
 * leaf), nothing recomputed elsewhere.
 */
export function smtPut(store: SmtStore, key: Uint8Array, valueHash: Uint8Array): { proof: SmtProof; root: Bytes } {
  if (!isHash(valueHash)) throw invalidInput("key", "length");
  const proof = smtProve(store, key);
  const bits = keyBits(key);
  const d = proof.siblings.length;
  const leaf = smtLeafHash(key, valueHash);
  const other = proof.leaf;
  let depth = d;
  let h: Bytes = leaf;
  // Sibling of the path's node at depth j+1 for j ≥ d (the nodes this update creates under the other leaf).
  let below: (j: number) => Uint8Array = () => SMT_EMPTY;
  if (other !== null && !constantTimeEqual(other.key, key)) {
    const s = firstDiff(key, other.key);
    depth = s + 1;
    const otherHash = smtLeafHash(other.key, other.valueHash);
    store.put(keyBits(other.key).slice(0, depth), { kind: "leaf", hash: otherHash, key: new Uint8Array(other.key), valueHash: new Uint8Array(other.valueHash) });
    below = (j) => (j === s ? otherHash : SMT_EMPTY);
  }
  store.put(bits.slice(0, depth), { kind: "leaf", hash: leaf, key: new Uint8Array(key), valueHash: new Uint8Array(valueHash) });
  for (let j = depth - 1; j >= 0; j--) {
    const sib = j >= d ? below(j) : proof.siblings[j]!;
    h = bits[j] === "1" ? smtNodeHash(sib, h) : smtNodeHash(h, sib);
    store.put(bits.slice(0, j), { kind: "node", hash: h });
  }
  // Detached from what the store holds (the caller may keep or change them).
  return { proof, root: new Uint8Array(h) as Bytes };
}

/** An in-memory stored tree (tests, the reference log of the unit tests, benchmarks). */
export class MemorySmt implements SmtStore {
  private readonly nodes = new Map<string, SmtNode>();
  get(path: string): SmtNode | null {
    return this.nodes.get(path) ?? null;
  }
  put(path: string, node: SmtNode): void {
    this.nodes.set(path, node);
  }
  get root(): Bytes {
    return smtStoredRoot(this);
  }
  prove(key: Uint8Array): SmtProof {
    return smtProve(this, key);
  }
  set(key: Uint8Array, valueHash: Uint8Array): { proof: SmtProof; root: Bytes } {
    return smtPut(this, key, valueHash);
  }
  /** Stored nodes (a measure of storage). */
  get size(): number {
    return this.nodes.size;
  }
}
