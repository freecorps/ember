// The `_e2ee` contract has one definition, in the core (`@freecorps/ember-server/e2ee-envelope`, which the engine
// checks every stored envelope with); `/envelope` re-exports it. These tests keep the two (and the AAD encoder, which
// applies the same canonical `files` rule) from ever disagreeing. Run in Node and workerd.
import { describe, expect, it } from "vitest";
import * as core from "@freecorps/ember-server/e2ee-envelope";
import * as server from "@freecorps/ember-server";
import * as envelope from "@freecorps/ember-e2ee/envelope";
import { assertCanonicalFiles } from "../src/crypto/aad.ts";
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
      const lengthOk = files.every((f) => f.length <= core.E2EE_LIMITS.fileId);
      expect(envelope.isE2eeEnvelope({ ...base, files }), JSON.stringify(files)).toBe(aad && lengthOk);
    }
  });
});
