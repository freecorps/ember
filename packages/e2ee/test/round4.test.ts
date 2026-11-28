/**
 * Fourth review round (PR #192): `instanceof` / `Array.isArray` probes on a caller's envelope run inside the error
 * boundary (a proxy whose traps throw is `E2eeInvalidEnvelope shape`, never its own error), and `sealToPublicKey`
 * reads each option by name (inherited or non-enumerable accessors still count).
 */
import { describe, expect, it } from "vitest";
import { openEnvelope, openEnvelopeWithDek, parseEnvelope, sealEnvelope, type E2eeDocContext } from "../src/envelope-crypto.ts";
import { sealToPublicKey } from "../src/seal.ts";
import { generateHpkeKeyPair, HPKE_CLASSIC, randomBytes } from "../src/crypto/index.ts";
import { rejectsWith } from "./helpers.ts";

const doc: E2eeDocContext = { shard: "org:acme", table: "messages", docId: "msg_01" };
const key = { wkm: "scope-aes-gcm" as const, scopeKey: randomBytes(32) };
const trapping = <T extends object>(target: T): T =>
  new Proxy(target, {
    getPrototypeOf() {
      throw new Error("SECRET-trap");
    },
  });

describe("proxies on a caller's envelope are typed errors", () => {
  it("a proxy envelope whose getPrototypeOf trap throws", async () => {
    const env = await sealEnvelope({ doc, scope: "team:a", epoch: 1, key, fields: { body: "hi" } });
    const proxied = trapping({ ...env });
    expect(() => parseEnvelope(proxied)).toThrow(expect.objectContaining({ code: "E2eeInvalidEnvelope" }));
    for (const p of [openEnvelope({ doc, envelope: proxied, key }), openEnvelopeWithDek(doc, proxied, randomBytes(32))]) {
      const err = await rejectsWith(p, "E2eeInvalidEnvelope", { reason: "shape" });
      expect(JSON.stringify(err)).not.toContain("SECRET");
      expect(String((err as Error).message)).not.toContain("SECRET");
    }
  });

  it("a proxy as a field value (byte field or files)", async () => {
    const env = await sealEnvelope({ doc, scope: "team:a", epoch: 1, key, fields: { body: "hi" } });
    for (const k of ["ct", "iv", "wk", "kc", "files", "scope"]) {
      const tampered = { ...env, [k]: trapping(k === "files" ? [] : new Uint8Array(12)) };
      const err = await rejectsWith(openEnvelope({ doc, envelope: tampered, key }), "E2eeInvalidEnvelope", { reason: "shape" });
      expect(JSON.stringify(err)).not.toContain("SECRET");
    }
    // Non-string file ids (objects) are refused before any later check touches them.
    await rejectsWith(openEnvelope({ doc, envelope: { ...env, files: [trapping({})] }, key }), "E2eeInvalidEnvelope", { reason: "shape" });
  });

  it("files are copied by index up to the checked length, never through an overridden iterator", async () => {
    const env = await sealEnvelope({ doc, scope: "team:a", epoch: 1, key, fields: { body: "hi" } });
    let pulled = 0;
    const files: string[] = [];
    Object.defineProperty(files, Symbol.iterator, {
      value: function* () {
        for (;;) {
          pulled++;
          if (pulled > 10_000) throw new Error("iterator was used");
          yield "f_x";
        }
      },
    });
    // length 0 + an endless iterator: opens as an envelope without files, and the iterator is never pulled.
    expect((await openEnvelope({ doc, envelope: { ...env, files }, key })).fields).toEqual({ body: "hi" });
    expect(pulled).toBe(0);
  });

  it("a files array whose length is not a non-negative integer is a shape error", async () => {
    const env = await sealEnvelope({ doc, scope: "team:a", epoch: 1, key, fields: { body: "hi" } });
    for (const length of [-1, 1.5, Number.NaN, "2", 2 ** 53]) {
      const files = new Proxy<string[]>([], { get: (t, k) => (k === "length" ? length : Reflect.get(t, k)) });
      await rejectsWith(openEnvelope({ doc, envelope: { ...env, files }, key }), "E2eeInvalidEnvelope", { reason: "shape" });
    }
  });

  it("valid envelopes still open (the copy path is unchanged)", async () => {
    const env = await sealEnvelope({ doc, scope: "team:a", epoch: 1, key, fields: { body: "hi" }, files: ["f_1"] });
    expect((await openEnvelope({ doc, envelope: env, key })).fields).toEqual({ body: "hi" });
  });
});

describe("sealToPublicKey reads each option by name", () => {
  it("options as a class instance with prototype accessors, and a non-enumerable own option", async () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    class Opts {
      readonly doc = doc;
      readonly scope = "team:a";
      readonly epoch = 2;
      readonly fields = { body: "zero-access" };
      get wkm(): "hpke-x25519" {
        return "hpke-x25519";
      }
      get publicKey(): Uint8Array {
        return kp.publicKey;
      }
    }
    const options = new Opts();
    Object.defineProperty(options, "files", { value: ["f_1"], enumerable: false });
    const env = await sealToPublicKey(options);
    expect(env.wkm).toBe("hpke-x25519");
    expect(env.files).toEqual(["f_1"]);
    const opened = await openEnvelope({ doc, envelope: env, key: { wkm: "hpke-x25519", secretKey: kp.secretKey }, expect: { wkm: "hpke-x25519" } });
    expect(opened.fields).toEqual({ body: "zero-access" });
  });
});
