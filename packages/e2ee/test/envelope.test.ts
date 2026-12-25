/**
 * sealEnvelope / openEnvelope: round trips for the 3 wrapping modes (classic and pq-hybrid), and the adversarial cases
 * of docs/design/e2ee.md §2.1.2: moving `_e2ee` or `wk` between documents, changing any AAD component, bit flips,
 * truncations. Runs in Node and in workerd.
 */
import { describe, expect, it } from "vitest";
import { e2eeEnvelopeValidator, isE2eeEnvelope, type E2eeEnvelope } from "../src/envelope.ts";
import { openEnvelope, sealEnvelope, unwrapDek, type E2eeDocContext, type E2eeOpenKey, type OpenEnvelopeOptions } from "../src/envelope-crypto.ts";
import { sealToPublicKey } from "../src/seal.ts";
import { generateHpkeKeyPair, HPKE_CLASSIC, HPKE_PQ_HYBRID, nobleProvider, randomBytes, webCryptoProvider } from "../src/crypto/index.ts";
import type { E2eeOpenKey as OpenKey, E2eeSealKey } from "../src/envelope-crypto.ts";
import type { E2eeWkm } from "../src/envelope.ts";
import { flip, rejectsWith } from "./helpers.ts";

const WKMS: readonly E2eeWkm[] = ["scope-aes-gcm", "hpke-x25519", "hpke-x25519-mlkem768"];

/** A seal key and its open key for each wrapping mode. */
function keysFor(wkm: E2eeWkm): { seal: E2eeSealKey; open: OpenKey } {
  if (wkm === "scope-aes-gcm") {
    const scopeKey = randomBytes(32);
    return { seal: { wkm, scopeKey }, open: { wkm, scopeKey } };
  }
  const kp = generateHpkeKeyPair(wkm === "hpke-x25519" ? HPKE_CLASSIC : HPKE_PQ_HYBRID);
  return { seal: { wkm, publicKey: kp.publicKey }, open: { wkm, secretKey: kp.secretKey } };
}

const docA: E2eeDocContext = { shard: "org:acme", table: "messages", docId: "msg_01JD0000000000000000000000" };
const docB: E2eeDocContext = { shard: "org:acme", table: "messages", docId: "msg_01JD0000000000000000000001" };
const fields = {
  subject: "Quarterly numbers",
  body: "Revenue is up 12%. Ünïcödé ✓ 😀",
  count: 42,
  big: 9007199254740993n,
  raw: new Uint8Array([0, 1, 2, 255]),
  nested: { list: [1, "two", null, { three: true }], nan: Number.NaN, negZero: -0 },
  attachments: ["file_b", "file_a"],
};
const base = { scope: "mailbox:mbx_01", epoch: 3 };

describe.each(WKMS)("wkm %s", (wkm) => {
  /** Opens expecting this block's mode (hpke-* must be asked for explicitly). */
  const open = (o: Omit<OpenEnvelopeOptions, "expect">) => openEnvelope({ ...o, expect: { wkm } });

  it("round-trips every Ember value type", async () => {
    const k = keysFor(wkm);
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields, files: ["file_b", "file_a", "file_b"] });
    expect(isE2eeEnvelope(env)).toBe(true);
    expect(e2eeEnvelopeValidator.validate(env).ok).toBe(true);
    expect(env).toMatchObject({ __e2ee: 1, alg: "aes-256-gcm", scope: base.scope, epoch: base.epoch, wkm, files: ["file_a", "file_b"] });
    expect(env.wk.length).toBe(wkm === "hpke-x25519-mlkem768" ? 1168 : 80);
    expect(env.iv.length).toBe(12);
    const out = await open({ doc: docA, envelope: env, key: k.open });
    expect(out.fields).toEqual(fields);
    expect(out).toMatchObject({ wkm, scope: base.scope, epoch: base.epoch, files: ["file_a", "file_b"] });
    expect(Object.is((out.fields.nested as { negZero: number }).negZero, -0)).toBe(true);
  });

  it("opens with the WebCrypto and the noble providers alike", async () => {
    const k = keysFor(wkm);
    const a = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields, provider: nobleProvider });
    expect((await open({ doc: docA, envelope: a, key: k.open, provider: webCryptoProvider })).fields).toEqual(fields);
    const b = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields, provider: webCryptoProvider });
    expect((await open({ doc: docA, envelope: b, key: k.open, provider: nobleProvider })).fields).toEqual(fields);
  });

  it("uses a fresh DEK and IV per seal (nothing repeats for identical input)", async () => {
    const k = keysFor(wkm);
    const a = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    const b = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    expect(a.iv).not.toEqual(b.iv);
    expect(a.ct).not.toEqual(b.ct);
    expect(a.wk).not.toEqual(b.wk);
  });

  it("no files: absent and [] are the same AAD; the envelope omits the field", async () => {
    const k = keysFor(wkm);
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields, files: [] });
    expect("files" in env).toBe(false);
    expect((await open({ doc: docA, envelope: { ...env, files: [] }, key: k.open })).fields).toEqual(fields);
  });

  it("refuses _e2ee moved to another document (same table, shard, scope and epoch)", async () => {
    const k = keysFor(wkm);
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    await rejectsWith(open({ doc: docB, envelope: env, key: k.open }), "E2eeDecryptFailed", { stage: "wk" });
  });

  it("refuses wk moved from another document's envelope", async () => {
    const k = keysFor(wkm);
    const a = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    const b = await sealEnvelope({ doc: docB, ...base, key: k.seal, fields: { subject: "other" } });
    await rejectsWith(open({ doc: docB, envelope: { ...b, wk: a.wk }, key: k.open }), "E2eeDecryptFailed");
    // And the payload of A under B's (valid) wk: B's wk is bound to B's payload, so it no longer unwraps.
    await rejectsWith(open({ doc: docB, envelope: { ...b, iv: a.iv, ct: a.ct }, key: k.open }), "E2eeDecryptFailed", { stage: "wk" });
  });

  it("refuses a change of shard, table or docId", async () => {
    const k = keysFor(wkm);
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    for (const doc of [
      { ...docA, shard: "org:evil" },
      { ...docA, table: "drafts" },
      { ...docA, docId: docA.docId + "x" },
      { ...docA, docId: docA.docId.slice(0, -1) },
    ]) {
      await rejectsWith(open({ doc, envelope: env, key: k.open }), "E2eeDecryptFailed");
    }
  });

  it("refuses a change of scope or epoch even when the client holds a key for the new one", async () => {
    const k = keysFor(wkm);
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    // The worst case: a resolver that answers with the right key whatever it is asked.
    const resolver = () => k.open;
    await rejectsWith(open({ doc: docA, envelope: { ...env, scope: "mailbox:mbx_02" }, key: resolver }), "E2eeDecryptFailed");
    await rejectsWith(open({ doc: docA, envelope: { ...env, epoch: 4 }, key: resolver }), "E2eeDecryptFailed");
    await rejectsWith(open({ doc: docA, envelope: { ...env, epoch: 2 }, key: resolver }), "E2eeDecryptFailed");
  });

  it("refuses files added, removed, reordered or duplicated", async () => {
    const k = keysFor(wkm);
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields, files: ["file_a", "file_b"] });
    await rejectsWith(open({ doc: docA, envelope: { ...env, files: ["file_a", "file_b", "file_c"] }, key: k.open }), "E2eeDecryptFailed");
    await rejectsWith(open({ doc: docA, envelope: { ...env, files: ["file_a"] }, key: k.open }), "E2eeDecryptFailed");
    const { files: _f, ...noFiles } = env;
    await rejectsWith(open({ doc: docA, envelope: noFiles, key: k.open }), "E2eeDecryptFailed");
    await rejectsWith(open({ doc: docA, envelope: { ...env, files: ["file_b", "file_a"] }, key: k.open }), "E2eeInvalidAad", { component: "files", reason: "order" });
    await rejectsWith(open({ doc: docA, envelope: { ...env, files: ["file_a", "file_a", "file_b"] }, key: k.open }), "E2eeInvalidAad", { component: "files", reason: "duplicate" });
    // A file added to an envelope sealed without any.
    const bare = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    await rejectsWith(open({ doc: docA, envelope: { ...bare, files: ["file_a"] }, key: k.open }), "E2eeDecryptFailed");
  });

  it("refuses every single-bit flip in ct (body and tag), iv, kc and wk (all fail wk: it authenticates the payload digest)", async () => {
    const k = keysFor(wkm);
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields: { s: "x" } });
    const positions = (n: number) => [...new Set([0, 1, Math.floor(n / 2), n - 17, n - 16, n - 1])].filter((i) => i >= 0 && i < n);
    for (const i of positions(env.ct.length)) await rejectsWith(open({ doc: docA, envelope: { ...env, ct: flip(env.ct, i) }, key: k.open }), "E2eeDecryptFailed", { stage: "wk" });
    for (const i of positions(env.iv.length)) await rejectsWith(open({ doc: docA, envelope: { ...env, iv: flip(env.iv, i, 0x80) }, key: k.open }), "E2eeDecryptFailed", { stage: "wk" });
    for (const i of [0, 31]) await rejectsWith(open({ doc: docA, envelope: { ...env, kc: flip(env.kc, i) }, key: k.open }), "E2eeDecryptFailed", { stage: "wk" });
    const wkPositions = [...new Set([0, 1, 16, 31, 32, 33, env.wk.length - 49, env.wk.length - 48, env.wk.length - 17, env.wk.length - 16, env.wk.length - 1])].filter((i) => i >= 0 && i < env.wk.length);
    for (const i of wkPositions) await rejectsWith(open({ doc: docA, envelope: { ...env, wk: flip(env.wk, i) }, key: k.open }), "E2eeDecryptFailed", { stage: "wk" });
  });

  it("refuses truncated or extended fields with a typed error before any decryption", async () => {
    const k = keysFor(wkm);
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields: {} });
    expect(env.ct.length).toBe(16 + 2); // "{}" + tag
    const bad: Array<Partial<E2eeEnvelope>> = [
      { ct: env.ct.slice(0, 15) },
      { ct: new Uint8Array(0) },
      { iv: env.iv.slice(0, 11) },
      { iv: new Uint8Array(16) },
      { wk: env.wk.slice(0, env.wk.length - 1) },
      { wk: new Uint8Array(env.wk.length + 1) },
      { wk: new Uint8Array(0) },
    ];
    for (const patch of bad) await rejectsWith(open({ doc: docA, envelope: { ...env, ...patch }, key: k.open }), "E2eeInvalidEnvelope");
    // A ct cut but still ≥ the tag length fails authentication.
    await rejectsWith(open({ doc: docA, envelope: { ...env, ct: env.ct.slice(0, 16) }, key: k.open }), "E2eeDecryptFailed");
  });

  it("refuses the wrong key", async () => {
    const k = keysFor(wkm);
    const other = keysFor(wkm);
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    await rejectsWith(open({ doc: docA, envelope: env, key: other.open }), "E2eeDecryptFailed", { stage: "wk", scope: base.scope, epoch: base.epoch, table: "messages", wkm });
  });
});

describe("wrapping modes cannot be swapped", () => {
  it("scope-aes-gcm and hpke-x25519 have the same wk size, but relabelling wkm fails", async () => {
    const scope = keysFor("scope-aes-gcm");
    const hpke = keysFor("hpke-x25519");
    const keyFor = (wkm: string): E2eeOpenKey => (wkm === "scope-aes-gcm" ? scope.open : hpke.open);
    const a = await sealEnvelope({ doc: docA, ...base, key: scope.seal, fields });
    // Even a caller that accepts both modes: the AAD binds wkm.
    const both = { wkm: ["scope-aes-gcm", "hpke-x25519"] } as const;
    await rejectsWith(openEnvelope({ doc: docA, envelope: { ...a, wkm: "hpke-x25519" }, key: (r) => keyFor(r.wkm), expect: both }), "E2eeDecryptFailed");
    const b = await sealEnvelope({ doc: docA, ...base, key: hpke.seal, fields });
    await rejectsWith(openEnvelope({ doc: docA, envelope: { ...b, wkm: "scope-aes-gcm" }, key: (r) => keyFor(r.wkm), expect: both }), "E2eeDecryptFailed");
  });

  it("a key of another mode is E2eeKeyMissing (given or resolved); unwrapDek calls it a mismatch", async () => {
    const scope = keysFor("scope-aes-gcm");
    const hpke = keysFor("hpke-x25519");
    const env = await sealEnvelope({ doc: docA, ...base, key: scope.seal, fields });
    const missing = { scope: base.scope, epoch: base.epoch, wkm: "scope-aes-gcm" };
    await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: hpke.open }), "E2eeKeyMissing", missing);
    await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: () => hpke.open }), "E2eeKeyMissing", missing);
    await rejectsWith(unwrapDek({ ...docA, ...base, wkm: "scope-aes-gcm" }, env, hpke.open), "E2eeInvalidInput", { what: "key", reason: "mismatch" });
  });
});

describe("opening", () => {
  it("asks the resolver for the envelope's (scope, epoch, wkm) and reports a missing key", async () => {
    const k = keysFor("scope-aes-gcm");
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    const asked: unknown[] = [];
    expect((await openEnvelope({ doc: docA, envelope: env, key: (ref) => (asked.push(ref), k.open) })).fields).toEqual(fields);
    expect(asked).toEqual([{ scope: base.scope, epoch: base.epoch, wkm: "scope-aes-gcm" }]);
    await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: async () => undefined }), "E2eeKeyMissing", { scope: base.scope, epoch: base.epoch, wkm: "scope-aes-gcm" });
  });

  it("checks the expected scope and epoch", async () => {
    const k = keysFor("scope-aes-gcm");
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    expect((await openEnvelope({ doc: docA, envelope: env, key: k.open, expect: base })).fields).toEqual(fields);
    await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: k.open, expect: { scope: "org:acme" } }), "E2eeInvalidEnvelope", { reason: "scope" });
    await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: k.open, expect: { epoch: 4 } }), "E2eeInvalidEnvelope", { reason: "epoch" });
  });

  it("refuses unknown versions, algorithms and modes, and malformed values", async () => {
    const k = keysFor("scope-aes-gcm");
    const env = await sealEnvelope({ doc: docA, ...base, key: k.seal, fields });
    await rejectsWith(openEnvelope({ doc: docA, envelope: { ...env, __e2ee: 2 }, key: k.open }), "E2eeUnsupported", { what: "version" });
    await rejectsWith(openEnvelope({ doc: docA, envelope: { ...env, alg: "xchacha20-poly1305" }, key: k.open }), "E2eeUnsupported", { what: "alg" });
    await rejectsWith(openEnvelope({ doc: docA, envelope: { ...env, wkm: "rsa" }, key: k.open }), "E2eeUnsupported", { what: "wkm" });
    for (const bad of [null, "x", 1, [], {}, { ...env, epoch: -1 }, { ...env, epoch: 1.5 }, { ...env, epoch: 2 ** 53 }, { ...env, scope: "" }, { ...env, extra: 1 }, { ...env, iv: "aa" }]) {
      await rejectsWith(openEnvelope({ doc: docA, envelope: bad, key: k.open }), "E2eeInvalidEnvelope");
    }
  });
});

describe("sealing", () => {
  it("refuses system (_-prefixed) keys and non-objects as fields", async () => {
    const k = keysFor("scope-aes-gcm");
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: k.seal, fields: { _id: "x" } }), "E2eeInvalidInput", { what: "fields", reason: "reserved" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: k.seal, fields: { _e2ee: 1 } }), "E2eeInvalidInput", { what: "fields", reason: "reserved" });
    for (const bad of [null, [], "x", new Uint8Array(1), new Map()]) {
      await rejectsWith(sealEnvelope({ doc: docA, ...base, key: k.seal, fields: bad as never }), "E2eeInvalidInput", { what: "fields" });
    }
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: k.seal, fields: { f: () => 1 } }), "E2eeInvalidInput", { what: "fields", reason: "format" });
  });

  it("refuses bad key sizes and an unknown mode", async () => {
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: { wkm: "scope-aes-gcm", scopeKey: new Uint8Array(31) }, fields }), "E2eeInvalidInput", { what: "scopeKey" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: { wkm: "hpke-x25519", publicKey: new Uint8Array(33) }, fields }), "E2eeInvalidInput", { what: "publicKey" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: { wkm: "hpke-x25519-mlkem768", publicKey: new Uint8Array(32) }, fields }), "E2eeInvalidInput", { what: "publicKey" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: { wkm: "plain" } as never, fields }), "E2eeUnsupported", { what: "wkm" });
  });

  it("refuses AAD components that would be ambiguous", async () => {
    const k = keysFor("scope-aes-gcm");
    await rejectsWith(sealEnvelope({ doc: { ...docA, table: "a\u0000b" }, ...base, key: k.seal, fields }), "E2eeInvalidAad", { component: "table", reason: "nul" });
    await rejectsWith(sealEnvelope({ doc: docA, ...base, key: k.seal, fields, files: ["a,b"] }), "E2eeInvalidAad", { component: "files", reason: "comma" });
    await rejectsWith(sealEnvelope({ doc: docA, scope: base.scope, epoch: 1.5, key: k.seal, fields }), "E2eeInvalidAad", { component: "epoch" });
  });
});

describe("the names of sealed bodies (`bodies`)", () => {
  it("go in clear, are copied, and only an id of 16 bytes is one", async () => {
    const doc = { shard: "org:a", table: "t", docId: "t_1" };
    const key = { wkm: "scope-aes-gcm", scopeKey: randomBytes(32) } as const;
    const bodies: Record<string, string> = { body: "A".repeat(22) };
    const envelope = await sealEnvelope({ ...base, doc, key, fields: { x: 1 }, bodies });
    bodies.body = "B";
    expect(envelope.bodies).toEqual({ body: "A".repeat(22) });
    expect(isE2eeEnvelope(envelope)).toBe(true);
    expect((await openEnvelope({ doc, envelope, key })).fields).toEqual({ x: 1 });
    for (const name of ["", "A".repeat(21), `${"A".repeat(21)}B`, "A".repeat(23), "+".repeat(22), 1, ["A".repeat(22)]]) {
      await expect(sealEnvelope({ ...base, doc, key, fields: { x: 1 }, bodies: { body: name as string } })).rejects.toMatchObject({ code: "E2eeInvalidInput" });
      await expect(openEnvelope({ doc, envelope: { ...envelope, bodies: { body: name as string } }, key })).rejects.toMatchObject({ code: "E2eeInvalidEnvelope" });
    }
  });
});

describe("@freecorps/ember-e2ee/seal (zero-access)", () => {
  it.each(["hpke-x25519", "hpke-x25519-mlkem768"] as const)("%s: seals with the public key only; opens with the secret key", async (wkm) => {
    const kp = generateHpkeKeyPair(wkm === "hpke-x25519" ? HPKE_CLASSIC : HPKE_PQ_HYBRID);
    const env = await sealToPublicKey({ doc: docA, ...base, wkm, publicKey: kp.publicKey, fields, files: ["file_z"] });
    expect(env.wkm).toBe(wkm);
    expect((await openEnvelope({ doc: docA, envelope: env, key: { wkm, secretKey: kp.secretKey }, expect: { wkm } })).fields).toEqual(fields);
    // Without the opt-in, an hpke-* envelope is refused.
    await rejectsWith(openEnvelope({ doc: docA, envelope: env, key: { wkm, secretKey: kp.secretKey } }), "E2eeInvalidEnvelope", { reason: "wkm" });
  });

  it("does not take a symmetric scope key", async () => {
    await rejectsWith(sealToPublicKey({ doc: docA, ...base, wkm: "scope-aes-gcm" as never, publicKey: randomBytes(32), fields }), "E2eeInvalidInput", { what: "key", reason: "mismatch" });
  });
});
