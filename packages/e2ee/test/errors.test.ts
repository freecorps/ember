/**
 * Invariant §2.2.2 (docs/design/e2ee.md): no error of this package carries plaintext, a passphrase, a DEK, a private
 * key or a `#k=` token, in `message`, `data`, `cause`, `stack`, `JSON.stringify(err)` nor the wire form — in clear,
 * hex, base64 or base64url. Every error code is provoked with known secrets in its inputs.
 */
import { AppError, errorInfo } from "@freecorps/ember-server";
import { bytesToBase64 } from "@freecorps/ember-values";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  assertSignature,
  blindIndex,
  decodeScryptParams,
  deriveScryptKey,
  E2EE_ERROR_CODES,
  e2eeErrors,
  encodeAad,
  generateHpkeKeyPair,
  generateSigningKeyPair,
  hex,
  hpkeOpen,
  hpkeSeal,
  HPKE_CLASSIC,
  HPKE_PQ_HYBRID,
  isE2eeError,
  openEnvelope,
  randomBytes,
  sealEnvelope,
  sign,
  unwrapDek,
  wrapDek,
  type CryptoProvider,
  type E2eeEnvelope,
} from "../src/index.ts";
import { createLinkGrant, openLink, parseGrant } from "../src/grants.ts";
import { createBackup } from "../src/backup.ts";
import { joinPairing } from "../src/pairing.ts";
import { linkRef, verifyUserSigchain } from "../src/sigchain.ts";
import { append, makeUser, pub, signer } from "./chains.ts";
import { signSth, verifyIdpAssertion } from "../src/kt/sth.ts";
import { assertWitnessForMode, verifyUserWithKt } from "../src/kt/verify.ts";
import { compareGossip, sqlWitnessStorage } from "../src/kt/witness.ts";
import { newLog } from "./kt-world.ts";
import { e2eeClient } from "../src/client-plugin.ts";
import { manifest, world } from "./client-world.ts";

const PLAINTEXT = "TOP-SECRET plaintext: the merger closes on Friday";
const PASSPHRASE = "correct horse battery staple 42";
const LINK_TOKEN = "#k=Zx81kQpL0vYw4mN7sR2tU9bC3dE6fG1h";
const DEK = randomBytes(32);
const SCOPE_KEY = randomBytes(32);
const WRONG_SCOPE_KEY = randomBytes(32);
const X25519 = generateHpkeKeyPair(HPKE_CLASSIC);
const XWING = generateHpkeKeyPair(HPKE_PQ_HYBRID);
const SIGNER = generateSigningKeyPair("pq-hybrid");
const RECOVERY_KEY = randomBytes(32);
/** A wrong `#k=` fragment key exactly as `openLink` takes it (32 bytes): the input itself must not surface. */
const WRONG_FRAGMENT_KEY = randomBytes(32);

const secretBytes = [DEK, SCOPE_KEY, WRONG_SCOPE_KEY, X25519.secretKey, XWING.secretKey, SIGNER.secretKey, RECOVERY_KEY, WRONG_FRAGMENT_KEY];
const secretStrings = [PLAINTEXT, PASSPHRASE, LINK_TOKEN, "merger closes", "battery staple", "Zx81kQpL0vYw4mN7sR2tU9bC3dE6fG1h"];
const enc = new TextEncoder();
/** Every form a secret could take in a log line. Byte secrets: hex and base64 of their first 12 bytes too. */
const needles: string[] = [
  ...secretStrings,
  ...secretStrings.map((s) => bytesToBase64(enc.encode(s))),
  ...secretStrings.map((s) => hex(enc.encode(s))),
  ...secretBytes.flatMap((b) => [hex(b), hex(b.subarray(0, 12)), bytesToBase64(b), bytesToBase64(b, true), bytesToBase64(b.subarray(0, 12)).slice(0, 16), bytesToBase64(b.subarray(0, 12), true).slice(0, 16), Array.from(b.subarray(0, 8)).join(",")]),
];

const doc = { shard: "org:acme", table: "messages", docId: "msg_01" };
const provoked = new Set<string>();

function surfaces(e: unknown): string[] {
  const err = e as Error & { data?: unknown; cause?: unknown };
  return [
    String(err.message),
    String(err),
    String(err.stack ?? ""),
    JSON.stringify(err),
    JSON.stringify(err.data ?? null),
    JSON.stringify(errorInfo(err)),
    String(err.cause ?? ""),
    JSON.stringify(Object.getOwnPropertyNames(err).map((k) => [k, String((err as unknown as Record<string, unknown>)[k])])),
  ];
}

/** Runs `fn`, expects one of our errors, and checks that none of its surfaces contains a secret. */
async function check(code: string, fn: () => unknown): Promise<unknown> {
  let caught: unknown;
  try {
    await fn();
  } catch (e) {
    caught = e;
  }
  expect(caught, `expected ${code}`).toBeDefined();
  expect(isE2eeError(caught)).toBe(true);
  expect((caught as { code: string }).code).toBe(code);
  expect((caught as { cause?: unknown }).cause).toBeUndefined();
  for (const s of surfaces(caught)) for (const n of needles) expect(s.includes(n), `${code} leaks a secret`).toBe(false);
  provoked.add(code);
  return caught;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("errors never carry secrets", () => {
  it("E2eeInvalidInput", async () => {
    await check("E2eeInvalidInput", () => aesGcmEncrypt(SCOPE_KEY.subarray(0, 31), randomBytes(12), enc.encode(PLAINTEXT)));
    await check("E2eeInvalidInput", () => sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }, fields: { [`_${PLAINTEXT}`]: PASSPHRASE } }));
    await check("E2eeInvalidInput", () => sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }, fields: { note: PLAINTEXT, fn: () => PASSPHRASE } }));
    await check("E2eeInvalidInput", () => wrapDek({ ...doc, scope: "s", epoch: 1, wkm: "scope-aes-gcm" }, { iv: new Uint8Array(12), ct: new Uint8Array(16), kc: new Uint8Array(32) }, DEK.subarray(1), { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }));
    await check("E2eeInvalidInput", () => decodeScryptParams(`scrypt$1$N=1,r=8,p=1,l=32$${PASSPHRASE}`));
    await check("E2eeInvalidInput", () => sign("pq-hybrid", SIGNER.secretKey, PLAINTEXT.repeat(10), enc.encode(PLAINTEXT)));
    // A key that is not a point: X25519 small-order public key.
    await check("E2eeInvalidInput", () => hpkeSeal(HPKE_CLASSIC, new Uint8Array(32), DEK));
  });

  it("E2eeInvalidAad", async () => {
    await check("E2eeInvalidAad", () => encodeAad({ ...doc, docId: `${PLAINTEXT}\u0000${LINK_TOKEN}`, scope: "s", epoch: 1, wkm: "scope-aes-gcm" }));
    await check("E2eeInvalidAad", () => sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }, fields: { b: PLAINTEXT }, files: [`${PASSPHRASE},x`] }));
    await check("E2eeInvalidAad", () => blindIndex(SCOPE_KEY, `t:${PLAINTEXT}`, "f", PASSPHRASE));
  });

  it("E2eeInvalidEnvelope", async () => {
    await check("E2eeInvalidEnvelope", () => openEnvelope({ doc, envelope: { secret: PLAINTEXT, key: hex(SCOPE_KEY), token: LINK_TOKEN }, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY } }));
  });

  it("E2eeDecryptFailed (WebCrypto OperationError and noble errors are not kept)", async () => {
    const env = await sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }, fields: { body: PLAINTEXT, pass: PASSPHRASE, token: LINK_TOKEN } });
    await check("E2eeDecryptFailed", () => openEnvelope({ doc, envelope: env, key: { wkm: "scope-aes-gcm", scopeKey: WRONG_SCOPE_KEY } }));
    await check("E2eeDecryptFailed", () => openEnvelope({ doc: { ...doc, docId: "msg_02" }, envelope: env, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY } }));
    await check("E2eeDecryptFailed", () => unwrapDek({ ...doc, scope: "s", epoch: 1, wkm: "scope-aes-gcm" }, env, { wkm: "scope-aes-gcm", scopeKey: WRONG_SCOPE_KEY }));
    await check("E2eeDecryptFailed", () => aesGcmDecrypt(DEK, env.iv, env.ct, enc.encode(PLAINTEXT)));
    const sealed = await hpkeSeal(HPKE_PQ_HYBRID, XWING.publicKey, enc.encode(PLAINTEXT));
    await check("E2eeDecryptFailed", () => hpkeOpen(HPKE_PQ_HYBRID, XWING.secretKey, sealed.enc, sealed.ct, { aad: enc.encode(PASSPHRASE) }));
    const x = await hpkeSeal(HPKE_CLASSIC, X25519.publicKey, enc.encode(PLAINTEXT));
    await check("E2eeDecryptFailed", () => hpkeOpen(HPKE_CLASSIC, X25519.secretKey, x.enc, x.ct, { info: enc.encode(LINK_TOKEN) }));
    for (const wkm of ["hpke-x25519", "hpke-x25519-mlkem768"] as const) {
      const kp = wkm === "hpke-x25519" ? X25519 : XWING;
      const e = await sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm, publicKey: kp.publicKey }, fields: { body: PLAINTEXT } });
      const wrong = generateHpkeKeyPair(wkm === "hpke-x25519" ? HPKE_CLASSIC : HPKE_PQ_HYBRID);
      await check("E2eeDecryptFailed", () => openEnvelope({ doc, envelope: e, key: { wkm, secretKey: wrong.secretKey }, expect: { wkm } }));
      await check("E2eeDecryptFailed", () => openEnvelope({ doc, envelope: { ...e, ct: e.ct.map((b, i) => (i === 0 ? b ^ 1 : b)) }, key: { wkm, secretKey: kp.secretKey }, expect: { wkm } }));
    }
  });

  it("E2eeUnsupported", async () => {
    const env = await sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }, fields: { body: PLAINTEXT } });
    await check("E2eeUnsupported", () => openEnvelope({ doc, envelope: { ...env, __e2ee: 2, note: PLAINTEXT }, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY } }));
    await check("E2eeUnsupported", () => sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: PLAINTEXT, scopeKey: SCOPE_KEY } as never, fields: { body: PLAINTEXT } }));
  });

  it("E2eeKeyMissing (and a key resolver's own errors, replaced)", async () => {
    const env: E2eeEnvelope = await sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }, fields: { body: PLAINTEXT } });
    await check("E2eeKeyMissing", () => openEnvelope({ doc, envelope: env, key: () => undefined }));
    await check("E2eeKeyMissing", () =>
      openEnvelope({
        doc,
        envelope: env,
        key: () => {
          throw Object.assign(new Error(`vault: ${PASSPHRASE} ${hex(SCOPE_KEY)}`), { data: { token: LINK_TOKEN }, cause: new Error(PLAINTEXT) });
        },
      }),
    );
    await check("E2eeKeyMissing", () => openEnvelope({ doc, envelope: env, key: async () => Promise.reject(new AppError("E2eeKeyMissing", PLAINTEXT, { scope: hex(SCOPE_KEY) })) }));
  });

  it("E2eeSignatureInvalid", async () => {
    const sig = sign("pq-hybrid", SIGNER.secretKey, "ctx", enc.encode(PLAINTEXT));
    await check("E2eeSignatureInvalid", () => assertSignature("pq-hybrid", SIGNER.publicKey, "ctx", enc.encode(PASSPHRASE), sig));
  });

  it("E2eeCryptoUnavailable (no CSPRNG: refuse, never fall back)", async () => {
    // Only getRandomValues goes: crypto.subtle stays, so what fails is the CSPRNG, nothing else.
    const subtle = globalThis.crypto.subtle;
    vi.stubGlobal("crypto", { subtle });
    const a = await check("E2eeCryptoUnavailable", () => randomBytes(32));
    expect((a as { data: unknown }).data).toEqual({ what: "random" });
    const b = await check("E2eeCryptoUnavailable", () => sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }, fields: { body: PLAINTEXT } }));
    expect((b as { data: unknown }).data).toEqual({ what: "random" });
    const c = await check("E2eeCryptoUnavailable", () => hpkeSeal(HPKE_PQ_HYBRID, XWING.publicKey, enc.encode(PLAINTEXT)));
    expect((c as { data: unknown }).data).toEqual({ what: "random" });
  });

  it("E2eeCryptoFailed (a provider error quoting secrets is replaced)", async () => {
    const leaky: CryptoProvider = {
      name: "leaky",
      aesGcmEncrypt: async () => {
        throw new Error(`boom ${PLAINTEXT} ${hex(DEK)} ${PASSPHRASE} ${LINK_TOKEN}`);
      },
      aesGcmDecrypt: async () => {
        throw new Error(`boom ${hex(SCOPE_KEY)}`);
      },
    };
    await check("E2eeCryptoFailed", () => aesGcmEncrypt(DEK, randomBytes(12), enc.encode(PLAINTEXT), undefined, { provider: leaky }));
    await check("E2eeCryptoFailed", () => sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }, fields: { body: PLAINTEXT }, provider: leaky }));
    // An error forged to look like ours (same code and kind) is not trusted either.
    const forger: CryptoProvider = {
      name: "forger",
      aesGcmEncrypt: async () => {
        throw Object.assign(new Error(`leak ${PLAINTEXT}`), { code: "E2eeDecryptFailed", kind: "app", data: { stage: hex(DEK) } });
      },
      aesGcmDecrypt: async () => {
        // Even an AppError with our exact code and message: its data could carry anything.
        throw new AppError("E2eeDecryptFailed", "e2ee: decryption failed", { stage: hex(SCOPE_KEY), note: PASSPHRASE });
      },
    };
    await check("E2eeCryptoFailed", () => aesGcmEncrypt(DEK, randomBytes(12), enc.encode(PLAINTEXT), undefined, { provider: forger }));
    await check("E2eeDecryptFailed", () => aesGcmDecrypt(DEK, randomBytes(12), randomBytes(32), undefined, { provider: forger }));
    // And on decryption the same provider error becomes E2eeDecryptFailed.
    await check("E2eeDecryptFailed", () => aesGcmDecrypt(DEK, randomBytes(12), randomBytes(32), undefined, { provider: leaky }));
  });

  it("scrypt failures do not echo the passphrase", async () => {
    await check("E2eeInvalidInput", () => deriveScryptKey(PASSPHRASE, { kdf: "scrypt", N: 3, r: 8, p: 1, dkLen: 32, salt: randomBytes(16) }));
  });

  it("E2eeSigchainInvalid / E2eeSigchainReset / E2eeGrantInvalid (and link failures) carry labels only", async () => {
    // A user id holding a secret: the error says "entity", never the id.
    const u = makeUser(PLAINTEXT);
    await check("E2eeSigchainInvalid", () => verifyUserSigchain(u.chain, { verificationMode: "tofu-alert", userId: "ana" }));
    const forged = [...u.chain];
    append(forged, "user", PLAINTEXT, { type: "revoke_device", deviceId: PASSPHRASE }, [signer(SIGNER)]);
    await check("E2eeSigchainInvalid", () => verifyUserSigchain(forged, { verificationMode: "tofu-alert", userId: PLAINTEXT }));
    const pin = verifyUserSigchain(u.chain, { verificationMode: "tofu-alert", userId: PLAINTEXT }).pin;
    const gen2: Parameters<typeof verifyUserSigchain>[0] = [];
    append(gen2 as never, "user", PLAINTEXT, { type: "recovery_reset", masterKey: pub(SIGNER), userKey: { kem: "x-wing", publicKey: XWING.publicKey }, replaces: linkRef(u.chain[1]!, "user") }, [signer(SIGNER)], { chainGen: 2, seq: 1, prevHash: null });
    await check("E2eeSigchainReset", () => verifyUserSigchain(gen2, { verificationMode: "tofu-alert", userId: PLAINTEXT, pin, acceptReset: { chainGen: 2, rootKeyId: randomBytes(32), verifiedBy: "user-confirmation" } }));
    await check("E2eeGrantInvalid", () => parseGrant({ body: enc.encode(PASSPHRASE + LINK_TOKEN), sig: DEK }));
    // A link opened with the wrong key and a passphrase: neither surfaces. The link wraps THIS envelope's DEK, so the
    // right key opens it (the failure below is the wrong key, not an unrelated DEK). The password-protected variant
    // (real wrong password) is in test/node/links-oracle.test.ts, off workerd's slow scrypt.
    const envelope = await sealEnvelope({ doc, scope: "s", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY }, fields: { body: PLAINTEXT } });
    const dek = await unwrapDek({ ...doc, scope: "s", epoch: 1, wkm: "scope-aes-gcm" }, envelope, { wkm: "scope-aes-gcm", scopeKey: SCOPE_KEY });
    const org = { state: { orgId: "acme", members: new Map([["ana", {}]]), admins: new Map(), removed: new Set() }, effectivePolicy: { suite: "pq-hybrid" } } as never;
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, grantor: { userId: "ana", signer: signer(SIGNER) }, now: 1, verifiedOrg: org });
    expect((await openLink({ grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, now: 2 })).fields.body).toBe(PLAINTEXT);
    await check("E2eeDecryptFailed", () => openLink({ grant: l.grant, doc, envelope, fragmentKey: WRONG_FRAGMENT_KEY, password: PASSPHRASE, now: 2 }));
    // Key Transparency: ids, issuers and jtis holding secrets never surface.
    await check("KtUnauthenticatedHeadError", () =>
      verifyIdpAssertion({ issuer: PASSPHRASE, jti: LINK_TOKEN, exp: 1, token: DEK }, { chain: "user", entity: PLAINTEXT, chainGen: 1, rootKey: pub(SIGNER) }, { [PASSPHRASE]: pub(SIGNER) }),
    );
    await check("KtWitnessRequired", () => assertWitnessForMode("strict", undefined));
    const half = { exec: () => ({ toArray: () => [{ open: PLAINTEXT }] }) };
    await check("KtWitnessStorageRefused", () => sqlWitnessStorage(half, (fn) => fn()));
    const sthA = signSth({ logId: PLAINTEXT, treeSize: 1, logRoot: DEK, mapRoot: DEK, timestamp: 1 }, signer(SIGNER));
    const sthB = signSth({ logId: PLAINTEXT, treeSize: 1, logRoot: DEK, mapRoot: SCOPE_KEY, timestamp: 1 }, signer(SIGNER));
    await check("KtSplitViewDetected", () => compareGossip(sthA, sthB));
    // A log whose only entity has a secret id; "ana" is not in it: the bundle is the log's (never null once it has an
    // STH) with ana's NON-inclusion proof, so the refusal is `pending`, and nothing of the other entity surfaces.
    const ktLog = newLog("users");
    ktLog.setLinks("user", PLAINTEXT, 1, u.chain);
    ktLog.publish([{ chain: "user", entity: PLAINTEXT }], 1, { admission: {} });
    const bundle = ktLog.bundle("user", "ana");
    expect(bundle?.entry).toBe(null);
    await check("KtSupersededKeyError", () => verifyUserWithKt(u.chain, { userId: "ana", verificationMode: "tofu-alert" }, { bundle: bundle!, logId: "users", verificationMode: "tofu-alert" }));
  });

  it("E2eePairingFailed / E2eeBackupInvalid (PR 4) carry a reason only", async () => {
    // A QR naming another user: refused before anything is sent; the QR (its secret) never surfaces.
    const qr = `ember-pair:1:${"A".repeat(22)}:9999999999999:c:${bytesToBase64(RECOVERY_KEY, true)}:${bytesToBase64(DEK, true)}:${encodeURIComponent(PASSPHRASE)}`;
    const umk = randomBytes(32);
    const state = verifyUserSigchain(makeUser("ana").chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    await check("E2eePairingFailed", () => joinPairing({ transport: { channel: () => { throw new Error(PLAINTEXT); } }, userId: "ana", qr, umk, state, append: () => { throw new Error(PASSPHRASE); } }));
    // A plaintext backup without the opt-in.
    await check("E2eeBackupInvalid", () => createBackup({ sink: () => {}, mode: "plaintext", signer: { suite: SIGNER.suite, secretKey: SIGNER.secretKey }, userId: PLAINTEXT, schemaVersion: PASSPHRASE, now: 1 }));
  });

  it("E2eeLocked / E2eePolicyRefused (PR 5, the client plugin) carry a reason only", async () => {
    const w = world();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const call = { kind: "mutation" as const, fn: "messages:send", shard: "org:acme" };
    // A seal cancelled by a lock: its plaintext never surfaces.
    const sealing = e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: PLAINTEXT, body: PASSPHRASE }, call).wireArgs;
    e2ee.lock();
    await check("E2eeLocked", () => sealing);
    await check("E2eeLocked", () => e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: PLAINTEXT, body: LINK_TOKEN }, call));
    // Another org (named after a secret) than the unlocked one.
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const other = w.verify();
    await check("E2eePolicyRefused", () => e2ee.setOrg({ ...other, state: { ...other.state, orgId: PLAINTEXT } }));
  });

  it("E2eeMigrationFailed (PR 7, the migration runners) carries a reason only", async () => {
    const { openFileBlob, runClientMigration } = await import("../src/migrations.ts");
    // A malformed sealed blob that holds a secret: refused without quoting it.
    const blob = new TextEncoder().encode(`EMBERF1\u0000${PLAINTEXT}${PASSPHRASE}`);
    await check("E2eeMigrationFailed", () => openFileBlob(blob, { doc: { shard: "org:acme", table: "messages", docId: "m_1" }, field: "attachments", ordinal: 0 }, async () => ({})));
    await check("E2eeMigrationFailed", () => runClientMigration({ direction: LINK_TOKEN } as never));
  });

  it("every error code was provoked", () => {
    expect([...provoked].sort()).toEqual([...E2EE_ERROR_CODES].sort());
  });
});

describe("error shape", () => {
  it("fixed messages, app errors, codes on the wire", () => {
    const e = e2eeErrors.E2eeDecryptFailed({ stage: "payload", scope: "s", epoch: 1 });
    expect(e.message).toBe("e2ee: decryption failed");
    expect(errorInfo(e)).toEqual({ code: "E2eeDecryptFailed", message: "e2ee: decryption failed", kind: "app", data: { stage: "payload", scope: "s", epoch: 1 } });
    // Built by the caller through the public factory (with data the caller chose, and its own stack): the code
    // matches, but it is not one this package vouches for.
    expect(e2eeErrors.E2eeDecryptFailed.is(e)).toBe(true);
    expect(isE2eeError(e)).toBe(false);
    expect(isE2eeError(JSON.parse(JSON.stringify(errorInfo(e))))).toBe(true);
    expect(isE2eeError(new Error("E2eeDecryptFailed"))).toBe(false);
  });
});
