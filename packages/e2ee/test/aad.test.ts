/** The canonical AAD (docs/design/e2ee.md §3.2): exact bytes, and every input that could make it ambiguous. */
import { describe, expect, it } from "vitest";
import { AAD_LABEL_PAYLOAD, AAD_LABEL_WK, canonicalFiles, encodeAad, encodeEpoch, hex, type AadContext } from "../src/crypto/index.ts";
import { rejectsWith } from "./helpers.ts";

const ctx: AadContext = { shard: "org:acme", table: "messages", docId: "msg_01", scope: "mailbox:m1", epoch: 7, wkm: "scope-aes-gcm", files: ["f_a", "f_b"] };
const text = (b: Uint8Array) => Array.from(b, (c) => (c === 0 ? "|" : String.fromCharCode(c))).join("");

describe("encodeAad", () => {
  it("is exactly label 0x00 shard 0x00 table 0x00 docId 0x00 scope 0x00 epoch 0x00 wkm 0x00 files", () => {
    expect(text(encodeAad(ctx))).toBe("ember-e2ee:v1|org:acme|messages|msg_01|mailbox:m1|7|scope-aes-gcm|f_a,f_b");
    // AAD_wk ends with 0x00 and the 32-byte payload digest.
    const digest = new Uint8Array(32).fill(0x41);
    expect(text(encodeAad(ctx, AAD_LABEL_WK, digest))).toBe(`ember-e2ee:v1:wk|org:acme|messages|msg_01|mailbox:m1|7|scope-aes-gcm|f_a,f_b|${"A".repeat(32)}`);
    expect(text(encodeAad({ ...ctx, files: undefined }))).toBe("ember-e2ee:v1|org:acme|messages|msg_01|mailbox:m1|7|scope-aes-gcm|");
    expect(AAD_LABEL_PAYLOAD).toBe("ember-e2ee:v1");
  });

  it("absent files and [] encode identically", () => {
    const { files: _f, ...rest } = ctx;
    expect(hex(encodeAad(rest))).toBe(hex(encodeAad({ ...ctx, files: [] })));
  });

  it("the payload and wk labels never produce the same bytes", () => {
    expect(hex(encodeAad(ctx, AAD_LABEL_PAYLOAD))).not.toBe(hex(encodeAad(ctx, AAD_LABEL_WK, new Uint8Array(32))));
  });

  it("AAD_wk requires a 32-byte payload digest; the payload AAD refuses one", async () => {
    await rejectsWith(() => encodeAad(ctx, AAD_LABEL_WK), "E2eeInvalidAad", { component: "payload", reason: "type" });
    await rejectsWith(() => encodeAad(ctx, AAD_LABEL_WK, new Uint8Array(31)), "E2eeInvalidAad", { component: "payload", reason: "malformed" });
    await rejectsWith(() => encodeAad(ctx, AAD_LABEL_PAYLOAD, new Uint8Array(32)), "E2eeInvalidAad", { component: "payload", reason: "malformed" });
  });

  it("encodes UTF-8", () => {
    expect(hex(encodeAad({ ...ctx, scope: "é" })).includes("c3a9")).toBe(true);
  });

  it.each(["shard", "table", "docId", "scope"] as const)("refuses an empty, NUL-carrying, non-string or ill-formed %s", async (k) => {
    await rejectsWith(() => encodeAad({ ...ctx, [k]: "" }), "E2eeInvalidAad", { component: k, reason: "empty" });
    await rejectsWith(() => encodeAad({ ...ctx, [k]: "a\u0000b" }), "E2eeInvalidAad", { component: k, reason: "nul" });
    await rejectsWith(() => encodeAad({ ...ctx, [k]: "\u0000" }), "E2eeInvalidAad", { component: k, reason: "nul" });
    await rejectsWith(() => encodeAad({ ...ctx, [k]: 5 as never }), "E2eeInvalidAad", { component: k, reason: "type" });
    // Lone surrogates: TextEncoder maps both to U+FFFD, so they would collide.
    await rejectsWith(() => encodeAad({ ...ctx, [k]: "a\ud800" }), "E2eeInvalidAad", { component: k, reason: "malformed" });
    await rejectsWith(() => encodeAad({ ...ctx, [k]: "\udc00b" }), "E2eeInvalidAad", { component: k, reason: "malformed" });
  });

  it("an attempt to shift a component across the separator is refused, not re-parsed", async () => {
    // Without the NUL check, ("org", "acme\0messages") would encode like ("org\0acme", "messages").
    await rejectsWith(() => encodeAad({ ...ctx, shard: "org", table: "acme\u0000messages" }), "E2eeInvalidAad");
    await rejectsWith(() => encodeAad({ ...ctx, docId: "msg_01\u0000mailbox:m1\u00007\u0000scope-aes-gcm\u0000" }), "E2eeInvalidAad");
  });

  it("epoch: canonical decimal of a safe integer ≥ 0", async () => {
    expect(encodeEpoch(0)).toBe("0");
    expect(encodeEpoch(10)).toBe("10");
    expect(encodeEpoch(Number.MAX_SAFE_INTEGER)).toBe("9007199254740991");
    for (const bad of [-1, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "1", "01", 1n, null]) {
      await rejectsWith(() => encodeEpoch(bad), "E2eeInvalidAad", { component: "epoch", reason: "range" });
    }
  });

  it("wkm must be a known mode", async () => {
    await rejectsWith(() => encodeAad({ ...ctx, wkm: "aes" as never }), "E2eeInvalidAad", { component: "wkm" });
  });

  it("files: non-empty, no ',' nor NUL, strictly ascending UTF-8 bytes", async () => {
    await rejectsWith(() => encodeAad({ ...ctx, files: ["a,b"] }), "E2eeInvalidAad", { component: "files", reason: "comma" });
    await rejectsWith(() => encodeAad({ ...ctx, files: [""] }), "E2eeInvalidAad", { component: "files", reason: "empty" });
    await rejectsWith(() => encodeAad({ ...ctx, files: ["a\u0000"] }), "E2eeInvalidAad", { component: "files", reason: "nul" });
    await rejectsWith(() => encodeAad({ ...ctx, files: ["b", "a"] }), "E2eeInvalidAad", { component: "files", reason: "order" });
    await rejectsWith(() => encodeAad({ ...ctx, files: ["a", "a"] }), "E2eeInvalidAad", { component: "files", reason: "duplicate" });
    await rejectsWith(() => encodeAad({ ...ctx, files: "a" as never }), "E2eeInvalidAad", { component: "files", reason: "type" });
    // ["a,b"] (refused) vs ["a", "b"]: only the latter exists.
    expect(text(encodeAad({ ...ctx, files: ["a", "b"] })).endsWith("|a,b")).toBe(true);
  });

  it("canonicalFiles sorts by UTF-8 bytes (not UTF-16 code units) and drops duplicates", () => {
    // U+FF61 is EF BD A1 in UTF-8; U+1F600 is F0 9F 98 80, but its UTF-16 lead surrogate (D83D) sorts before FF61.
    const a = "｡";
    const b = "\u{1f600}";
    expect([a, b].sort()).toEqual([b, a]);
    expect(canonicalFiles([b, a, b])).toEqual([a, b]);
    expect(() => encodeAad({ ...ctx, files: [a, b] })).not.toThrow();
    expect(() => encodeAad({ ...ctx, files: [b, a] })).toThrow();
    expect(canonicalFiles(undefined)).toEqual([]);
  });

  it("distinct contexts never share an encoding (sample)", () => {
    const values = ["a", "b", "ab", "a:b", "é"];
    const seen = new Map<string, string>();
    for (const shard of values)
      for (const table of values)
        for (const docId of values.slice(0, 3))
          for (const files of [[], ["a"], ["a", "b"], ["ab"]]) {
            const c = { ...ctx, shard, table, docId, files };
            const key = hex(encodeAad(c));
            const id = JSON.stringify(c);
            expect(seen.get(key) ?? id).toBe(id);
            seen.set(key, id);
          }
  });
});
