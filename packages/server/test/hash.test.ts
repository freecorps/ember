// `stableHash` / `partitionOf` (#219, shared with #218's catalog buckets): MurmurHash3 x86_32 over
// utf8(s.toWellFormed()), seed 0, unsigned. Pinned by SMHasher's own verification value and reference vectors checked
// against the C reference implementation (`MurmurHash3_x86_32` from SMHasher, compiled and run on these inputs).

import { describe, expect, test } from "vitest";
import { murmur3x86_32, partitionOf, stableHash } from "../src/hash.ts";
import * as server from "../src/index.ts";

const UTF8 = new TextEncoder();

describe("murmur3x86_32", () => {
  test("SMHasher VerificationTest: keys {0..i-1} hashed with seed 256-i, then their hashes with seed 0 → 0xB0F57EE3", () => {
    const key = new Uint8Array(256);
    const hashes = new Uint8Array(1024);
    const view = new DataView(hashes.buffer);
    for (let i = 0; i < 256; i++) {
      key[i] = i;
      view.setUint32(i * 4, murmur3x86_32(key.subarray(0, i), 256 - i), true);
    }
    expect(murmur3x86_32(hashes, 0)).toBe(0xb0f57ee3);
  });

  test("published seeded vectors", () => {
    expect(murmur3x86_32(new Uint8Array(0), 1)).toBe(0x514e28b7);
    expect(murmur3x86_32(new Uint8Array(0), 0xffffffff)).toBe(0x81f16f39);
    expect(murmur3x86_32(new Uint8Array(4), 0)).toBe(0x2362f9de);
    expect(murmur3x86_32(UTF8.encode("aaaa"), 0x9747b28c)).toBe(0x5a97808a);
    expect(murmur3x86_32(UTF8.encode("Hello, world!"), 0x9747b28c)).toBe(0x24884cba);
    expect(murmur3x86_32(UTF8.encode("The quick brown fox jumps over the lazy dog"), 0x9747b28c)).toBe(0x2fa826cd);
  });
});

describe("stableHash", () => {
  // Every value below is the C reference's output for the same UTF-8 bytes with seed 0.
  const VECTORS: Array<[string, number]> = [
    ["", 0x00000000],
    ["a", 0x3c2569b2], // 1-byte tail
    ["ab", 0x9bbfd75f], // 2-byte tail
    ["abc", 0xb3dd93fa], // 3-byte tail
    ["abcd", 0x43ed676a], // one block, no tail
    ["abcde", 0xe89b9af6],
    ["test", 0xba6bd213],
    ["foo", 0xf6a5c420],
    ["Hello, world!", 0xc0363e43],
    ["The quick brown fox jumps over the lazy dog", 0x2e4ff723],
    ["user:alice", 0x5975a766],
    ["global:main", 0x5cc58a4b],
    ["ação:joão", 0x811c4c6b], // 2-byte sequences
    ["org:日本", 0x6c31d832], // 3-byte sequences
    ["🔥", 0xd61799f8], // a surrogate pair: one 4-byte sequence
    ["x�y", 0xeb722798],
  ];

  test.each(VECTORS)("%j", (s, h) => {
    expect(stableHash(s)).toBe(h);
    expect(murmur3x86_32(UTF8.encode(s))).toBe(h);
  });

  test("a lone surrogate hashes as U+FFFD (what toWellFormed() makes of it)", () => {
    expect(stableHash("x\ud800y")).toBe(0xeb722798); // lone high surrogate
    expect(stableHash("x\udc00y")).toBe(0xeb722798); // lone low surrogate
    expect(stableHash("a\ud83d")).toBe(stableHash("a�")); // high surrogate at the end
    expect(stableHash("\udc00\ud800")).toBe(stableHash("��")); // reversed pair: two lone ones
    expect(stableHash("\ud83d🔥")).toBe(stableHash("�🔥"));
  });

  test("unsigned 32-bit integer", () => {
    for (const [s] of VECTORS) {
      const h = stableHash(s);
      expect(Number.isInteger(h) && h >= 0 && h <= 0xffffffff).toBe(true);
    }
  });

  test("property: equals murmur3 of TextEncoder's bytes, and of s.toWellFormed(), for random strings", () => {
    let seed = 0x1234567;
    const rnd = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 2 ** 32;
    };
    const units = [0x41, 0x7f, 0x80, 0x7ff, 0x800, 0xfffd, 0xffff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0x3a, 0x30];
    for (let n = 0; n < 2000; n++) {
      const len = Math.floor(rnd() * 24);
      let s = "";
      for (let i = 0; i < len; i++) s += String.fromCharCode(rnd() < 0.5 ? units[Math.floor(rnd() * units.length)]! : Math.floor(rnd() * 0x10000));
      const h = stableHash(s);
      expect(h).toBe(murmur3x86_32(UTF8.encode(s)));
      const wf = (s as unknown as { toWellFormed?: () => string }).toWellFormed?.();
      if (wf !== undefined) expect(stableHash(wf)).toBe(h);
    }
  });

  test("exported from @freecorps/ember-server", () => {
    expect(server.stableHash).toBe(stableHash);
    expect(server.partitionOf).toBe(partitionOf);
  });
});

describe("partitionOf", () => {
  test("stableHash(shard) mod p, pinned", () => {
    expect(partitionOf("user:alice", 4)).toBe(0x5975a766 % 4);
    expect(partitionOf("global:main", 4)).toBe(0x5cc58a4b % 4);
    expect(partitionOf("org:日本", 32)).toBe(0x6c31d832 % 32);
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((i) => partitionOf(`user:${i}`, 4))).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => stableHash(`user:${i}`) % 4));
  });

  test("p = 1: partition 0; p not an integer ≥ 1: RangeError (callers sanitize P, a bad one is never one partition)", () => {
    for (const s of ["user:alice", "global:main", ""]) expect(partitionOf(s, 1)).toBe(0);
    for (const p of [0, -3, 2.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) expect(() => partitionOf("user:alice", p), String(p)).toThrow(RangeError);
  });

  test("distribution: 100k shard names over 2..32 partitions, each count within 4.5 binomial σ of an even share", () => {
    const names = Array.from({ length: 100_000 }, (_, i) => `user:${i.toString(36)}`);
    const hashes = names.map(stableHash);
    for (const p of [2, 3, 4, 8, 16, 32]) {
      const counts = new Array<number>(p).fill(0);
      for (const h of hashes) counts[h % p]!++;
      const even = names.length / p;
      const sd = Math.sqrt(even * (1 - 1 / p));
      for (const c of counts) expect(Math.abs(c - even) / sd).toBeLessThan(4.5);
    }
  });
});
