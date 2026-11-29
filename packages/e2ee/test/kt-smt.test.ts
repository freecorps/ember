/**
 * The Verifiable Map (`kt/smt.ts`): roots against an independent reference (the recursive definition over the set of
 * leaves), the same root for any insertion order, inclusion and non-inclusion proofs, update proofs that give the new
 * root without the tree, the compact encoding (canonical, strict), and pinned vectors of the format (map key, entry
 * hash, root) so the encoding never moves silently.
 */
import { describe, expect, it } from "vitest";
import { concat, hex, utf8 } from "../src/crypto/bytes.ts";
import { sha256 } from "../src/crypto/hkdf.ts";
import {
  decodeSmtProof,
  encodeSmtProof,
  keyBit,
  mapEntryHash,
  mapKey,
  MemorySmt,
  SMT_EMPTY,
  smtLeafHash,
  smtNodeHash,
  smtPut,
  smtRootAfter,
  verifySmtEntry,
  verifySmtProof,
  type MapEntry,
  type SmtNode,
} from "../src/kt/smt.ts";

/** Deterministic pseudo-random keys and values. */
const h = (s: string) => sha256(utf8(s));
const entry = (seq: number, at = 1000): MapEntry => ({ chainGen: 1, latestSeq: seq, latestSigchainHash: h(`link-${seq}`), entryTimestamp: at, genTimestamp: at });

/** The root by the definition, from the set of leaves only: an independent implementation. */
function referenceRoot(leaves: { key: Uint8Array; valueHash: Uint8Array }[], depth = 0): Uint8Array {
  if (leaves.length === 0) return SMT_EMPTY;
  if (leaves.length === 1) return smtLeafHash(leaves[0]!.key, leaves[0]!.valueHash);
  const left = leaves.filter((l) => keyBit(l.key, depth) === 0);
  const right = leaves.filter((l) => keyBit(l.key, depth) === 1);
  return smtNodeHash(referenceRoot(left, depth + 1), referenceRoot(right, depth + 1));
}

const shuffle = <T>(xs: T[], seed: number): T[] => {
  const a = [...xs];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
};

describe("Verifiable Map (SMT)", () => {
  it("pinned vectors: map key, entry hash, a small tree's root", () => {
    expect(hex(mapKey("user", "ana"))).toMatchInlineSnapshot(`"980de2adf1b3d3f5cd7b68c486ecf77e82d3329783dc9adaf87b8c3402f5f92e"`);
    expect(hex(mapKey("org", "ana"))).not.toBe(hex(mapKey("user", "ana")));
    expect(hex(mapEntryHash(entry(1)))).toMatchInlineSnapshot(`"46abb9d3683b8e6afc3fe666075c2a79a73eff12266d55f9abecc93381845316"`);
    const t = new MemorySmt();
    for (const id of ["ana", "bob", "eve"]) t.set(mapKey("user", id), mapEntryHash(entry(1)));
    t.set(mapKey("org", "acme"), mapEntryHash(entry(2)));
    expect(hex(t.root)).toMatchInlineSnapshot(`"5ec4032b4063f836cc678b0e0d2f22666bd0098ecc43341c8f98c6d9fe2ee7d2"`);
  });

  it("the user and the org of the same id never share a leaf", () => {
    const t = new MemorySmt();
    t.set(mapKey("user", "acme"), mapEntryHash(entry(1)));
    const orgKey = mapKey("org", "acme");
    expect(verifySmtEntry(t.root, orgKey, t.prove(orgKey), null)).toBe(true);
  });

  it("roots match the definition and do not depend on insertion order", () => {
    const leaves = Array.from({ length: 300 }, (_, i) => ({ key: h(`k${i}`), valueHash: h(`v${i}`) }));
    const ref = hex(referenceRoot(leaves));
    for (const seed of [1, 2, 3]) {
      const t = new MemorySmt();
      for (const l of shuffle(leaves, seed)) t.set(l.key, l.valueHash);
      expect(hex(t.root)).toBe(ref);
    }
    // Updating values in place: the same as building with the new values.
    const t = new MemorySmt();
    for (const l of leaves) t.set(l.key, l.valueHash);
    const updated = leaves.map((l, i) => (i % 7 === 0 ? { key: l.key, valueHash: h(`w${i}`) } : l));
    for (const l of updated) if (l.valueHash !== leaves[updated.indexOf(l)]!.valueHash) t.set(l.key, l.valueHash);
    expect(hex(t.root)).toBe(hex(referenceRoot(updated)));
  });

  it("inclusion and non-inclusion proofs, and nothing else, verify", () => {
    const t = new MemorySmt();
    const keys = Array.from({ length: 200 }, (_, i) => h(`m${i}`));
    keys.forEach((k, i) => t.set(k, mapEntryHash(entry(i + 1))));
    const root = t.root;
    keys.forEach((k, i) => {
      const p = t.prove(k);
      expect(verifySmtEntry(root, k, p, entry(i + 1))).toBe(true);
      expect(verifySmtEntry(root, k, p, entry(i + 2))).toBe(false);
      expect(verifySmtEntry(root, k, p, null)).toBe(false);
      // The proof of one key says nothing about another.
      expect(verifySmtProof(root, keys[(i + 1) % keys.length]!, p)).toBe(null);
    });
    for (let i = 0; i < 100; i++) {
      const k = h(`absent${i}`);
      const p = t.prove(k);
      expect(verifySmtEntry(root, k, p, null)).toBe(true);
      expect(verifySmtEntry(root, k, p, entry(1))).toBe(false);
      // Claiming absence with a member's leaf removed does not verify.
      if (p.leaf) expect(verifySmtProof(root, k, { ...p, leaf: null })).toBe(null);
    }
    // A sibling flipped anywhere breaks the proof.
    const p = t.prove(keys[3]!);
    for (let j = 0; j < p.siblings.length; j++) {
      const s = p.siblings.map((x, i) => (i === j ? concat(Uint8Array.of(x[0]! ^ 1), x.subarray(1)) : x));
      expect(verifySmtProof(root, keys[3]!, { ...p, siblings: s })).toBe(null);
    }
    // Truncated or extended paths do not verify.
    expect(verifySmtProof(root, keys[3]!, { ...p, siblings: p.siblings.slice(1) })).toBe(null);
    expect(verifySmtProof(root, keys[3]!, { ...p, siblings: [...p.siblings, SMT_EMPTY] })).toBe(null);
  });

  it("update proofs give the new root without the tree", () => {
    const t = new MemorySmt();
    for (let i = 0; i < 400; i++) {
      // New keys and updates of old ones, interleaved.
      const k = i % 3 === 2 ? h(`u${i - 2}`) : h(`u${i}`);
      const before = t.root;
      const vh = h(`val${i}`);
      const { proof, root } = t.set(k, vh);
      expect(hex(root)).toBe(hex(t.root));
      expect(hex(smtRootAfter(before, k, proof, vh)!)).toBe(hex(root));
      // The same proof against another root, or with another value, does not give this root.
      expect(smtRootAfter(h("other"), k, proof, vh)).toBe(null);
      expect(hex(smtRootAfter(before, k, proof, h("x"))!)).not.toBe(hex(root));
    }
  });

  it("the compact encoding is canonical and strict", () => {
    const t = new MemorySmt();
    for (let i = 0; i < 50; i++) t.set(h(`c${i}`), h(`cv${i}`));
    for (const k of [h("c7"), h("absent")]) {
      const p = t.prove(k);
      const enc = encodeSmtProof(p);
      const back = decodeSmtProof(enc);
      expect(back.siblings.map(hex)).toEqual(p.siblings.map(hex));
      expect(back.leaf && hex(back.leaf.key)).toBe(p.leaf && hex(p.leaf.key));
      expect(hex(encodeSmtProof(back))).toBe(hex(enc));
      // Shorter than the depth's own: a few hashes for 50 leaves, not 256.
      expect(enc.length).toBeLessThan(600);
      // Trailing bytes are refused.
      expect(() => decodeSmtProof(concat(enc, Uint8Array.of(0)))).toThrow();
    }
    // An empty sibling is never on the wire (the bitmap says it); a round trip keeps it (the explicit-empty wire form
    // is refused: test/kt-liveness.test.ts).
    const p = { siblings: [SMT_EMPTY, h("a")], leaf: null };
    const enc = encodeSmtProof(p);
    expect(decodeSmtProof(enc).siblings.length).toBe(2);
    expect(() => encodeSmtProof({ siblings: Array(257).fill(SMT_EMPTY), leaf: null })).toThrow();
  });

  it("the empty map and a single leaf", () => {
    const t = new MemorySmt();
    const k = h("only");
    expect(hex(t.root)).toBe(hex(SMT_EMPTY));
    expect(verifySmtEntry(t.root, k, t.prove(k), null)).toBe(true);
    t.set(k, mapEntryHash(entry(1)));
    expect(hex(t.root)).toBe(hex(smtLeafHash(k, mapEntryHash(entry(1)))));
    expect(verifySmtEntry(t.root, k, t.prove(k), entry(1))).toBe(true);
  });

  it("an update writes O(depth) rows", () => {
    const t = new MemorySmt();
    for (let i = 0; i < 2000; i++) t.set(h(`r${i}`), h(`rv${i}`));
    const before = t.size;
    // Count the writes themselves (rewriting an existing path does not change `size`).
    let puts = 0;
    const counting = { get: (p: string) => t.get(p), put: (p: string, n: SmtNode) => (puts++, t.put(p, n)) };
    const { proof } = smtPut(counting, h("r-new"), h("x"));
    // The path (depth + 1) plus the split's leaf: about log2(2000) ≈ 11 writes, new rows at most 2.
    expect(puts).toBeLessThanOrEqual(proof.siblings.length + 3);
    expect(t.size - before).toBeLessThanOrEqual(2);
    expect(proof.siblings.length).toBeLessThan(30);
  });
});
