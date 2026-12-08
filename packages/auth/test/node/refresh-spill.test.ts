/**
 * #217 slice b3, the spill filter's encoding (docs/design/auth-refresh.md §3.3, the note's b3-2): the filter index is
 * the first 23 bits, big-endian, of a row hash; bit `i` is `0x80 >> (i & 7)` of byte `i >> 3`; `bits` and `mac` are
 * base64url without padding. Fixed vectors, so the Worker (slice b5) and the DO cannot drift apart.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { b64urlBytes, FILTER_BYTES, filterHas, filterIndex, spillMacInput } from "../../src/refresh/spill.ts";

describe("filterIndex: the first 23 bits of the row hash, big-endian", () => {
  it.each([
    [[0x00, 0x00, 0x00], 0],
    [[0x00, 0x00, 0x01], 0], // the 24th bit is not part of the index
    [[0x00, 0x00, 0x02], 1],
    [[0x00, 0x01, 0x00], 0x80],
    [[0x01, 0x00, 0x00], 0x8000],
    [[0x80, 0x00, 0x00], 0x400000], // the first bit of the hash is the index's top bit (2²²)
    [[0xff, 0xff, 0xfe], 0x7fffff],
    [[0xff, 0xff, 0xff], 0x7fffff],
    [[0x12, 0x34, 0x56, 0x78], 0x091a2b], // bytes past the third play no part
  ])("%j → %i", (h, i) => {
    expect(filterIndex(Uint8Array.from(h))).toBe(i);
  });

  it("equals the hash's first 23 bits read as a bit string, for random hashes", () => {
    for (let n = 0; n < 1000; n++) {
      const h = crypto.getRandomValues(new Uint8Array(12));
      const bitString = [...h].map((b) => b.toString(2).padStart(8, "0")).join("");
      expect(filterIndex(h)).toBe(parseInt(bitString.slice(0, 23), 2));
    }
  });

  it("a row hash vector: HMAC-SHA256(key, k)[0..12] → index → bit", () => {
    const h = createHmac("sha256", Buffer.alloc(32, 7)).update("s:session-1").digest().subarray(0, 12);
    const i = filterIndex(h);
    expect(i).toBe(parseInt([...h.subarray(0, 3)].map((b) => b.toString(2).padStart(8, "0")).join("").slice(0, 23), 2));
    const bits = new Uint8Array(FILTER_BYTES);
    bits[i >> 3] = 0x80 >> (i & 7);
    expect(filterHas(bits, i)).toBe(true);
    expect(filterHas(bits, i ^ 1)).toBe(false);
  });
});

describe("b64urlBytes: base64url without padding", () => {
  it("matches Node's base64url for every length 0–64 and a full filter", () => {
    for (let n = 0; n <= 64; n++) {
      const u = crypto.getRandomValues(new Uint8Array(n));
      expect(b64urlBytes(u)).toBe(Buffer.from(u).toString("base64url"));
    }
    const filter = new Uint8Array(FILTER_BYTES);
    for (let i = 0; i < FILTER_BYTES; i += 65536) crypto.getRandomValues(filter.subarray(i, i + 65536));
    expect(b64urlBytes(filter)).toBe(Buffer.from(filter).toString("base64url"));
  });

  it("the spill MAC input: its tag, then ep, kid, from, to, bits", () => {
    expect(new TextDecoder().decode(spillMacInput({ ep: "e", kid: "k", from: 0, to: 4096, bits: "AA" }))).toBe('["ember/feed-spill/v1","e","k",0,4096,"AA"]');
  });
});
