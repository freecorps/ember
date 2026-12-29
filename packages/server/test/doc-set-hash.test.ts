// `DocSetHash`: the sum, mod 2^128, of the first 16 bytes of each document's digest, in any order and in any parts.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { encodeJsonStable } from "@freecorps/ember-values";
import { DocSetHash, seededRandom } from "../src/index.ts";

const r = seededRandom(3);
const docs = Array.from({ length: 2000 }, (_, i) => ({ _id: `d${i}`, n: r(), big: BigInt(i) << 40n, text: i % 5 ? `é${i}` : `half \ud800 a pair`, nested: { b: [i], a: null } }));
const digest = (doc: object) => createHash("sha256").update(encodeJsonStable(doc)).digest();
const sum = (all: object[]) => (all.reduce((n, d) => n + BigInt(`0x${digest(d).toString("hex").slice(0, 32)}`), 0n) % (1n << 128n)).toString(16).padStart(32, "0");

it("is the sum of the digests, whoever computes them", () => {
  const [a, b] = [new DocSetHash(), new DocSetHash()];
  for (const [i, d] of docs.entries()) {
    a.add(d);
    b.addDigest(digest(d));
    if (i % 100 === 0) expect(a.sum).toBe(sum(docs.slice(0, i + 1)));
  }
  expect([a.sum, b.sum, a.count, b.count]).toEqual([sum(docs), sum(docs), 2000, 2000]);
});

it("is the same in parts and in another order, and two copies of a document do not cancel out", () => {
  const whole = new DocSetHash();
  for (let from = 0; from < docs.length; from += 300) {
    const part = new DocSetHash();
    for (const d of docs.slice(from, from + 300).reverse()) part.add(d);
    whole.merge(part);
  }
  expect([whole.sum, whole.count]).toEqual([sum(docs), 2000]);
  whole.merge({ count: 0, sum: "0" });
  expect(whole.sum).toBe(sum(docs));
  whole.add(docs[0]!);
  whole.add(docs[0]!);
  expect(whole.sum).toBe(sum([...docs, docs[0]!, docs[0]!]));
  expect(() => whole.merge({ count: 1, sum: "no" })).toThrow(/not the sum/);
});

it("carries over every 32 bits, and leaves out what goes past 128", () => {
  const h = new DocSetHash();
  h.merge({ count: 1, sum: "f".repeat(32) });
  h.addDigest(new Uint8Array(32).fill(0, 0, 15).fill(1, 15, 16));
  expect(h.sum).toBe("0".repeat(32));
});
