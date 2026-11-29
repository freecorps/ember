// The `_e2ee` contract has one definition, in the core (`@freecorps/ember-server/e2ee-envelope`, which the engine
// checks every stored envelope with); `/envelope` re-exports it. These tests keep the two (and the AAD encoder, which
// applies the same canonical `files` rule) from ever disagreeing. Run in Node and workerd.
import { describe, expect, it } from "vitest";
import * as core from "@freecorps/ember-server/e2ee-envelope";
import * as server from "@freecorps/ember-server";
import * as envelope from "@freecorps/ember-e2ee/envelope";
import { assertCanonicalFiles, encodeAad } from "../src/crypto/aad.ts";
import { randomBytes, sealEnvelope } from "../src/index.ts";

describe("one envelope contract", () => {
  it("/envelope is the core's definition (same objects), and the server's index exports it too", () => {
    for (const k of Object.keys(envelope)) expect((envelope as Record<string, unknown>)[k], k).toBe((core as Record<string, unknown>)[k]);
    expect(Object.keys(envelope).sort()).toEqual(Object.keys(core).sort());
    expect(server.isE2eeEnvelope).toBe(envelope.isE2eeEnvelope);
    expect(server.e2eeEnvelopeValidator).toBe(envelope.e2eeEnvelopeValidator);
    expect(server.E2EE_LIMITS).toBe(envelope.E2EE_LIMITS);
  });

  it("the structural guard accepts a `files` list exactly when the AAD encoder does", async () => {
    const scopeKey = randomBytes(32);
    const base = await sealEnvelope({ doc: { shard: "org:a", table: "t", docId: "t_1" }, scope: "org:a", epoch: 0, key: { wkm: "scope-aes-gcm", scopeKey }, fields: { x: 1 } });
    const lists: string[][] = [
      [],
      ["a"],
      ["a", "b"],
      ["b", "a"],
      ["a", "a"],
      ["a,b"],
      ["a\u0000"],
      [""],
      ["\ud800"],
      ["\udc00x"],
      ["x".repeat(128)],
      ["x".repeat(129)],
      // UTF-16 order differs from UTF-8 order here: U+FF5E < U+1F600 in UTF-8 bytes, > in UTF-16 code units.
      ["～", "😀"],
      ["😀", "～"],
      ["Z", "a"],
      ["a", "Z"],
      ["é", "e"],
      ["e", "é"],
      // The count limit: the AAD encoder takes any number of ids, the guard at most E2EE_LIMITS.files.
      Array.from({ length: core.E2EE_LIMITS.files }, (_, i) => `f${String(i).padStart(4, "0")}`),
      Array.from({ length: core.E2EE_LIMITS.files + 1 }, (_, i) => `f${String(i).padStart(4, "0")}`),
    ];
    const rnd = (n: number) => Math.floor(Math.random() * n);
    const alphabet = ["a", "b", "Z", "_", "é", ",", "\u0000", "\ud800", "😀", "～"];
    for (let i = 0; i < 300; i++) lists.push(Array.from({ length: rnd(4) }, () => Array.from({ length: 1 + rnd(3) }, () => alphabet[rnd(alphabet.length)]).join("")));
    for (const files of lists) {
      let aad = true;
      try {
        assertCanonicalFiles(files);
      } catch {
        aad = false;
      }
      const limitsOk = files.length <= core.E2EE_LIMITS.files && files.every((f) => f.length <= core.E2EE_LIMITS.fileId);
      expect(envelope.isE2eeEnvelope({ ...base, files }), JSON.stringify(files)).toBe(aad && limitsOk);
    }
    // Pinned agreement, not only disagreement: sorted unique lists pass both, unsorted or repeated ones fail both.
    for (const files of [["a"], ["a", "b"], ["Z", "a"], ["～", "😀"]]) expect(envelope.isE2eeEnvelope({ ...base, files }), JSON.stringify(files)).toBe(true);
    for (const files of [["b", "a"], ["a", "a"], ["😀", "～"]]) expect(envelope.isE2eeEnvelope({ ...base, files }), JSON.stringify(files)).toBe(false);
  });

  it("the structural guard accepts a `scope` exactly when the AAD encoder does", async () => {
    const scopeKey = randomBytes(32);
    const base = await sealEnvelope({ doc: { shard: "org:a", table: "t", docId: "t_1" }, scope: "org:a", epoch: 0, key: { wkm: "scope-aes-gcm", scopeKey }, fields: { x: 1 } });
    const scopes = ["box:b1", "org:acme", "", "box:b\u0000x", "\u0000", "box:\ud800", "box:\udc00x", "box:\ud83d\ude00", "box:～", "x".repeat(core.E2EE_LIMITS.scope), "x".repeat(core.E2EE_LIMITS.scope + 1)];
    const rnd = (n: number) => Math.floor(Math.random() * n);
    const alphabet = ["a", ":", "Z", "é", ",", "\u0000", "\ud800", "\udc00", "😀", "～"];
    for (let i = 0; i < 300; i++) scopes.push(Array.from({ length: rnd(5) }, () => alphabet[rnd(alphabet.length)]).join(""));
    for (const scope of scopes) {
      let aad = true;
      try {
        encodeAad({ shard: "org:a", table: "t", docId: "t_1", scope, epoch: 0, wkm: "scope-aes-gcm" });
      } catch {
        aad = false;
      }
      expect(envelope.isE2eeEnvelope({ ...base, scope }), JSON.stringify(scope)).toBe(aad && scope.length <= core.E2EE_LIMITS.scope);
    }
    expect(envelope.isE2eeEnvelope({ ...base, scope: "box:b1" })).toBe(true);
    for (const scope of ["box:b\u0000x", "box:\ud800"]) expect(envelope.isE2eeEnvelope({ ...base, scope }), JSON.stringify(scope)).toBe(false);
  });

  it("refuses epoch -0 (the AAD encoder does), accepts 0", async () => {
    const scopeKey = randomBytes(32);
    const base = await sealEnvelope({ doc: { shard: "org:a", table: "t", docId: "t_1" }, scope: "org:a", epoch: 0, key: { wkm: "scope-aes-gcm", scopeKey }, fields: { x: 1 } });
    expect(envelope.isE2eeEnvelope({ ...base, epoch: 0 })).toBe(true);
    expect(envelope.isE2eeEnvelope({ ...base, epoch: -0 })).toBe(false);
    expect(envelope.isE2eeEnvelope({ ...base, epoch: -1 })).toBe(false);
  });
});
