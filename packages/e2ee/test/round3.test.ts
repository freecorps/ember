/**
 * Third review round of PR 1 (docs/design/e2ee.md §3.2): rewrapping only for the same `(scope, epoch, wkm)`, the
 * `HpkeContext` constructor token, strict `isE2eeError`, every caller read (options, keys, `files`, `expect`) inside
 * the error boundary, scrypt's callback errors and the `wk` copy of `unwrapDek`. Node and workerd.
 */
import { describe, expect, it, vi } from "vitest";
import { AppError } from "@freecorps/ember-server";
import { e2eeErrors, isE2eeError } from "../src/index.ts";
import { envelopeContext, openEnvelope, openEnvelopeWithDek, sealEnvelope, unwrapDek, wrapDek, type E2eeDocContext } from "../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../src/envelope.ts";
import { sealToPublicKey } from "../src/seal.ts";
import { deriveScryptKey, generateHpkeKeyPair, HPKE_CLASSIC, HpkeContext, keySchedule, randomBytes, setupBaseS, type ScryptParams } from "../src/crypto/index.ts";
import { rejectsWith } from "./helpers.ts";

const doc: E2eeDocContext = { shard: "org:acme", table: "messages", docId: "msg_01" };
const scopeKey = randomBytes(32);
const key = { wkm: "scope-aes-gcm" as const, scopeKey };
const seal = (fields: Record<string, unknown> = { body: "hello" }) => sealEnvelope({ doc, scope: "team:a", epoch: 3, key, fields });
const throwing = (what: () => unknown) => ({
  get(): never {
    what();
    throw new Error("SECRET-getter");
  },
});
/** A getter that throws one of this package's own errors (`randomBytes(-1)` is `E2eeInvalidInput length`). */
const ownThrow = () => randomBytes(-1);
const foreignThrow = () => {
  throw new Error("SECRET-getter");
};

describe("wrapDek rewraps only for the same (scope, epoch, wkm)", () => {
  it("same epoch, new wrapping key: opens", async () => {
    const env = await seal();
    const dek = await unwrapDek(envelopeContext(doc, env), env, key);
    const next = { wkm: "scope-aes-gcm" as const, scopeKey: randomBytes(32) };
    const wk = await wrapDek(envelopeContext(doc, env), env, dek, next);
    const opened = await openEnvelope({ doc, envelope: { ...env, wk }, key: next });
    expect(opened.fields).toEqual({ body: "hello" });
  });

  it("a wk made for a new epoch unwraps, then fails the payload (rotation needs a new DEK)", async () => {
    const env = await seal();
    const dek = await unwrapDek(envelopeContext(doc, env), env, key);
    const ctx4 = { ...envelopeContext(doc, env), epoch: 4 };
    const wk = await wrapDek(ctx4, env, dek, key);
    const moved: E2eeEnvelope = { ...env, epoch: 4, wk };
    // The new wk itself is valid for epoch 4: the DEK comes out.
    expect(await unwrapDek(ctx4, moved, key)).toEqual(dek);
    await rejectsWith(openEnvelope({ doc, envelope: moved, key }), "E2eeDecryptFailed", { stage: "payload", epoch: 4 });
  });

  it("a wk made for another mode (upgrade to HPKE) fails the payload too", async () => {
    const env = await seal();
    const dek = await unwrapDek(envelopeContext(doc, env), env, key);
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const ctx = { ...envelopeContext(doc, env), wkm: "hpke-x25519" as const };
    const wk = await wrapDek(ctx, env, dek, { wkm: "hpke-x25519", publicKey: kp.publicKey });
    const moved: E2eeEnvelope = { ...env, wkm: "hpke-x25519", wk };
    await rejectsWith(openEnvelope({ doc, envelope: moved, key: { wkm: "hpke-x25519", secretKey: kp.secretKey }, expect: { wkm: "hpke-x25519" } }), "E2eeDecryptFailed", { stage: "payload" });
  });
});

describe("HpkeContext: only setupBaseS / setupBaseR build one", () => {
  it("decap + keySchedule + new HpkeContext('S', …) on the recipient side is refused", () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const info = new Uint8Array([1, 2, 3]);
    const { enc } = setupBaseS(HPKE_CLASSIC, kp.publicKey, { info });
    const shared = HPKE_CLASSIC.kem.decap(enc, kp.secretKey);
    const ks = keySchedule(HPKE_CLASSIC, shared, info);
    const suiteId = new Uint8Array(10);
    for (const args of [
      ["S", HPKE_CLASSIC, suiteId, ks.key, ks.baseNonce, ks.exporterSecret, undefined],
      [Symbol("HpkeContext"), "S", HPKE_CLASSIC, suiteId, ks.key, ks.baseNonce, ks.exporterSecret, undefined],
      [undefined, "S", HPKE_CLASSIC, suiteId, ks.key, ks.baseNonce, ks.exporterSecret, undefined],
    ]) {
      let err: unknown;
      try {
        Reflect.construct(HpkeContext, args);
      } catch (e) {
        err = e;
      }
      expect(isE2eeError(err)).toBe(true);
      expect((err as { data?: unknown }).data).toEqual({ what: "context", reason: "mismatch" });
    }
    // The real constructor path still works.
    expect(setupBaseS(HPKE_CLASSIC, kp.publicKey, { info }).context).toBeInstanceOf(HpkeContext);
  });
});

describe("isE2eeError: only what this package would have put there", () => {
  const wire = { kind: "app", code: "E2eeKeyMissing", message: "e2ee: no key for this scope and epoch", data: { scope: "s", epoch: 1, wkm: "scope-aes-gcm" } };

  it("a complete wire error is; extra own keys, cause, stack, symbols or an odd name are not", () => {
    expect(isE2eeError({ ...wire })).toBe(true);
    expect(isE2eeError({ ...wire, name: "AppError" })).toBe(true);
    expect(isE2eeError({ ...wire, cause: "SECRET" })).toBe(false);
    expect(isE2eeError(Object.assign(Object.create({ cause: "SECRET" }) as object, wire))).toBe(false);
    expect(isE2eeError({ ...wire, stack: "Error: SECRET" })).toBe(false);
    expect(isE2eeError({ ...wire, secret: "SECRET" })).toBe(false);
    expect(isE2eeError({ ...wire, status: 400 })).toBe(false);
    expect(isE2eeError({ ...wire, [Symbol("x")]: "SECRET" })).toBe(false);
    expect(isE2eeError({ ...wire, name: "SECRET" })).toBe(false);
    // A foreign Error instance carries its own stack: never vouched for (branch with `.is()` instead).
    const foreign = new AppError("E2eeKeyMissing", wire.message, wire.data);
    expect(isE2eeError(foreign)).toBe(false);
    expect(e2eeErrors.E2eeKeyMissing.is(foreign)).toBe(true);
    // A proxy whose traps throw: not ours, and nothing escapes.
    const trap = new Proxy({ ...wire }, { ownKeys: () => { throw new Error("SECRET"); } });
    expect(isE2eeError(trap)).toBe(false);
  });

  it("data must hold every required field, as plain data", () => {
    expect(isE2eeError({ ...wire, data: {} })).toBe(false);
    expect(isE2eeError({ ...wire, data: { scope: "s", epoch: 1 } })).toBe(false);
    expect(isE2eeError({ ...wire, data: { scope: "s", epoch: 1, wkm: undefined } })).toBe(false);
    expect(isE2eeError({ ...wire, data: Object.assign(Object.create({ leak: "SECRET" }) as object, wire.data) })).toBe(false);
    expect(isE2eeError({ kind: "app", code: "E2eeInvalidInput", message: "e2ee: invalid input", data: { what: "iv" } })).toBe(false);
    expect(isE2eeError({ kind: "app", code: "E2eeInvalidInput", message: "e2ee: invalid input", data: { what: "iv", reason: "length" } })).toBe(true);
    expect(isE2eeError({ kind: "app", code: "E2eeDecryptFailed", message: "e2ee: decryption failed", data: {} })).toBe(false);
  });

  it("meta strings are bounded in code points, like the validators; wkm is one of the modes in both", () => {
    const emoji = "😀".repeat(512); // 512 code points, 1024 UTF-16 units
    expect(isE2eeError({ ...wire, data: { ...wire.data, scope: emoji } })).toBe(true);
    expect(() => e2eeErrors.E2eeKeyMissing({ scope: emoji, epoch: 1, wkm: "scope-aes-gcm" })).not.toThrow();
    expect(isE2eeError({ ...wire, data: { ...wire.data, scope: emoji + "😀" } })).toBe(false);
    expect(() => e2eeErrors.E2eeKeyMissing({ scope: "s", epoch: 1, wkm: "SECRET" as never })).toThrow();
    expect(() => e2eeErrors.E2eeDecryptFailed({ stage: "payload", wkm: "SECRET" as never })).toThrow();
  });
});

describe("every caller read is inside the error boundary", () => {
  it("sealToPublicKey: a throwing options getter is E2eeInvalidInput, whatever it throws", async () => {
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    for (const t of [foreignThrow, ownThrow]) {
      const options = { doc, scope: "s", epoch: 1, wkm: "hpke-x25519" as const, publicKey: kp.publicKey };
      Object.defineProperty(options, "fields", { enumerable: true, ...throwing(t) });
      const err = await rejectsWith(sealToPublicKey(options as never), "E2eeInvalidInput", { what: "envelope", reason: "type" });
      expect(JSON.stringify(err)).not.toContain("SECRET");
    }
    await rejectsWith(sealToPublicKey(null as never), "E2eeInvalidInput", { what: "envelope" });
  });

  it("openEnvelope: throwing getters on options, doc, envelope and expect are typed", async () => {
    const env = await seal();
    for (const t of [foreignThrow, ownThrow]) {
      for (const k of ["doc", "envelope", "expect", "key", "provider"]) {
        const options: Record<string, unknown> = { doc, envelope: env, key };
        Object.defineProperty(options, k, { enumerable: true, ...throwing(t) });
        await rejectsWith(openEnvelope(options as never), "E2eeInvalidInput", { what: "envelope", reason: "type" });
      }
      for (const k of ["scope", "epoch", "wkm"]) {
        const expectation: Record<string, unknown> = {};
        Object.defineProperty(expectation, k, { enumerable: true, ...throwing(t) });
        await rejectsWith(openEnvelope({ doc, envelope: env, key, expect: expectation as never }), "E2eeInvalidInput", { what: "expect", reason: "type" });
      }
      const docGetter = { ...doc };
      Object.defineProperty(docGetter, "docId", throwing(t));
      await rejectsWith(openEnvelope({ doc: docGetter, envelope: env, key }), "E2eeInvalidInput", { what: "envelope", reason: "type" });
      const envGetter = { ...env };
      Object.defineProperty(envGetter, "ct", { enumerable: true, ...throwing(t) });
      await rejectsWith(openEnvelope({ doc, envelope: envGetter, key }), "E2eeInvalidEnvelope", { reason: "shape" });
    }
    // A wkm list whose item getter throws.
    const list: unknown[] = ["scope-aes-gcm"];
    Object.defineProperty(list, 0, throwing(foreignThrow));
    await rejectsWith(openEnvelope({ doc, envelope: env, key, expect: { wkm: list as never } }), "E2eeInvalidInput", { what: "expect", reason: "type" });
    // And the checks still apply to what was read.
    await rejectsWith(openEnvelope({ doc, envelope: env, key, expect: { epoch: 4 } }), "E2eeInvalidEnvelope", { reason: "epoch" });
    expect((await openEnvelope({ doc, envelope: env, key, expect: { scope: "team:a", epoch: 3, wkm: ["scope-aes-gcm"] } })).fields).toEqual({ body: "hello" });
  });

  it("openEnvelopeWithDek: a throwing options or expect getter is typed", async () => {
    const env = await seal();
    const dek = await unwrapDek(envelopeContext(doc, env), env, key);
    const options = {};
    Object.defineProperty(options, "expect", throwing(foreignThrow));
    await rejectsWith(openEnvelopeWithDek(doc, env, dek, options), "E2eeInvalidInput", { what: "expect", reason: "type" });
    const expectation = {};
    Object.defineProperty(expectation, "epoch", { enumerable: true, ...throwing(ownThrow) });
    await rejectsWith(openEnvelopeWithDek(doc, env, dek, { expect: expectation }), "E2eeInvalidInput", { what: "expect", reason: "type" });
    expect((await openEnvelopeWithDek(doc, env, dek, { expect: { epoch: 3 } })).source).toBe("dek");
  });

  it("a key whose getter throws one of our own errors is still the key-read fallback", async () => {
    const env = await seal();
    const bad = { wkm: "scope-aes-gcm" };
    Object.defineProperty(bad, "scopeKey", throwing(ownThrow));
    const missing = { scope: "team:a", epoch: 3, wkm: "scope-aes-gcm" };
    await rejectsWith(openEnvelope({ doc, envelope: env, key: bad as never }), "E2eeKeyMissing", missing);
    await rejectsWith(openEnvelope({ doc, envelope: env, key: () => bad as never }), "E2eeKeyMissing", missing);
    const badWkm = { scopeKey };
    Object.defineProperty(badWkm, "wkm", throwing(ownThrow));
    await rejectsWith(openEnvelope({ doc, envelope: env, key: badWkm as never }), "E2eeKeyMissing", missing);
    await rejectsWith(sealEnvelope({ doc, scope: "s", epoch: 1, key: bad as never, fields: { a: 1 } }), "E2eeInvalidInput", { what: "key", reason: "type" });
    // The resolver itself keeps its own rule: our errors pass, foreign ones are E2eeKeyMissing.
    await rejectsWith(openEnvelope({ doc, envelope: env, key: () => ownThrow() as never }), "E2eeInvalidInput", { what: "length" });
    // A key read fine but of the wrong size is still a caller bug.
    await rejectsWith(openEnvelope({ doc, envelope: env, key: { wkm: "scope-aes-gcm", scopeKey: new Uint8Array(31) } }), "E2eeInvalidInput", { what: "scopeKey" });
  });

  it("sealEnvelope: a files entry or length that throws is E2eeInvalidAad; malformed and over-limit ids keep their errors", async () => {
    const base = { doc, scope: "s", epoch: 1, key, fields: { a: 1 } };
    for (const t of [foreignThrow, ownThrow]) {
      const files: string[] = ["f_a"];
      Object.defineProperty(files, 0, throwing(t));
      await rejectsWith(sealEnvelope({ ...base, files }), "E2eeInvalidAad", { component: "files", reason: "type" });
    }
    const proxy = new Proxy(["f_a"], { get: (target, p) => (p === "length" ? foreignThrow() : Reflect.get(target, p)) });
    await rejectsWith(sealEnvelope({ ...base, files: proxy }), "E2eeInvalidAad", { component: "files", reason: "type" });
    const revoked = Proxy.revocable(["f_a"], {});
    revoked.revoke();
    await rejectsWith(sealEnvelope({ ...base, files: revoked.proxy }), "E2eeInvalidAad", { component: "files", reason: "type" });
    await rejectsWith(sealEnvelope({ ...base, files: ["f".repeat(129)] }), "E2eeInvalidInput", { what: "envelope", reason: "range" });
    await rejectsWith(sealEnvelope({ ...base, files: ["a,b"] }), "E2eeInvalidAad", { component: "files", reason: "comma" });
    expect((await sealEnvelope({ ...base, files: ["f_b", "f_a", "f_b"] })).files).toEqual(["f_a", "f_b"]);
  });
});

describe("scrypt: one KDF error for every callback failure", () => {
  const params: ScryptParams = { kdf: "scrypt", N: 2 ** 16, r: 8, p: 1, dkLen: 32, salt: new Uint8Array(16) };

  it("sync and async callbacks that throw one of our errors, or a thenable whose then getter throws", async () => {
    // Each aborts on the first ticks: no full derivation runs here.
    await rejectsWith(deriveScryptKey("pw", params, { onProgress: () => void ownThrow() }), "E2eeCryptoFailed", { stage: "kdf" });
    await rejectsWith(deriveScryptKey("pw", params, { onProgress: async () => void ownThrow() }), "E2eeCryptoFailed", { stage: "kdf" });
    const badThen = {};
    Object.defineProperty(badThen, "then", throwing(foreignThrow));
    await rejectsWith(deriveScryptKey("pw", params, { onProgress: () => badThen as never }), "E2eeCryptoFailed", { stage: "kdf" });
  });
});

describe("unwrapDek clears its copy of wk", () => {
  it("the copy handed to the unwrap is zeroized; the caller's wk is untouched", async () => {
    const env = await seal();
    const original = Array.from(env.wk);
    const cleared: Uint8Array[] = [];
    const fill = Uint8Array.prototype.fill;
    const spy = vi.spyOn(Uint8Array.prototype, "fill").mockImplementation(function (this: Uint8Array, ...args: Parameters<Uint8Array["fill"]>) {
      if (args[0] === 0 && args.length === 1 && this.length === env.wk.length) cleared.push(this);
      return fill.apply(this, args);
    });
    try {
      await unwrapDek(envelopeContext(doc, env), env, key);
    } finally {
      spy.mockRestore();
    }
    expect(cleared.some((b) => b !== env.wk && b.every((x) => x === 0))).toBe(true);
    expect(Array.from(env.wk)).toEqual(original);
  });
});
