/**
 * Key custody (docs/design/e2ee.md §6.1, PR 4), in Node and workerd: the Recovery Key and its kit, the identity a
 * Master Key derives, vault slots (and the adversarial matrix: wrong passphrase vs tampered slot, moved slots,
 * downgraded scrypt, a stale Master Key), local slots (nothing in clear in the Web store), and the user's side of Org
 * Admin Recovery. scrypt is the fast test runner here (the floor still applies to the parameters); the real one runs
 * in test/node/passphrase.test.ts.
 */
import { describe, expect, it } from "vitest";
import { encodeLabeled } from "../src/codec.ts";
import { decryptFailed, invalidInput } from "../src/errors.ts";
import { generateHpkeKeyPair, HPKE_CLASSIC, hex, randomBytes, sha256 } from "../src/crypto/index.ts";
import { BIP39_ENGLISH } from "../src/custody/bip39-english.ts";
import {
  acceptKeyboxes,
  changePassphrase,
  createRecoveryKit,
  deriveMasterIdentityKey,
  deriveUserKey,
  identityFor,
  loadIdentity,
  memberKeyEvent,
  newUserMasterKey,
  openVaultSlot,
  parseRecoveryKey,
  parseVaultSlot,
  recoveryKeyFingerprint,
  recoveryKeyFromCode,
  recoveryKeyFromWords,
  recoveryKeyToCode,
  recoveryKeyToWords,
  sealPassphraseSlot,
  sealRecoveryKeySlot,
  setupEncryptedAccount,
  umkMatchesChain,
  unlockVault,
  webLocalSlot,
  type KeyValueStore,
  type VaultSlotRow,
} from "../src/custody/index.ts";
import { E2eeKeyring, newScopeSecret, reissueAccess, scopePublicKey, sealForMembers } from "../src/keys.ts";
import { secureStoreLocalSlot } from "../src/rn.ts";
import { linkRef, signingKeyId, signLink, verifyOrgSigchain, verifyUserSigchain, type SignedLink } from "../src/sigchain.ts";
import { makeOrg, makeUser, memberKey, orgEvent } from "./chains.ts";
import { errorOf, expectNoSecret, fakeRunner, sameError } from "./custody-helpers.ts";

const PASSPHRASE = "correct horse battery staple 42";
const NOW = 1_800_000_000_000;

const verify = (userId: string, links: SignedLink[]) => verifyUserSigchain(links, { userId, verificationMode: "tofu-alert" });

async function account(userId = "ana", suite: "classic" | "pq-hybrid" = "classic") {
  const runner = fakeRunner();
  const a = await setupEncryptedAccount({ userId, suite, now: NOW, passphrase: PASSPHRASE, runner });
  const state = verify(userId, a.links).state;
  return { ...a, state, runner };
}

/** Re-encodes a slot body with some fields changed (what a server that edits its rows can do). */
function editSlot(row: VaultSlotRow, edit: Partial<{ userId: string; slot: string; kind: string; params: string; wrap: Uint8Array }>): VaultSlotRow {
  const p = parseVaultSlot(row.data);
  const KIND = { enum: ["passphrase", "recovery-key", "passkey-prf"] };
  const data = encodeLabeled("ember-e2ee:v1:vault-slot", { struct: [["userId", "id"], ["slot", "str"], ["kind", KIND], ["params", "str"], ["wrap", "bytes"], ["createdAt", "u64"]] }, { ...p, ...edit });
  return { slot: edit.slot ?? row.slot, kind: (edit.kind ?? row.kind) as VaultSlotRow["kind"], data };
}

describe("Recovery Key", () => {
  it("the vendored BIP-39 English list is the published one", () => {
    expect(BIP39_ENGLISH).toHaveLength(2048);
    expect(hex(sha256(new TextEncoder().encode(BIP39_ENGLISH.join("\n") + "\n")))).toBe("2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda");
  });

  it("BIP-39 vectors (256-bit entropy) and round trips", () => {
    const v = (b: number) => new Uint8Array(32).fill(b);
    expect(recoveryKeyToWords(v(0)).join(" ")).toBe(`${"abandon ".repeat(23)}art`);
    expect(recoveryKeyToWords(v(0x7f)).join(" ")).toBe("legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title");
    expect(recoveryKeyToWords(v(0x80)).join(" ")).toBe("letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless");
    expect(recoveryKeyToWords(v(0xff)).join(" ")).toBe(`${"zoo ".repeat(23)}vote`);
    for (let i = 0; i < 20; i++) {
      const k = randomBytes(32);
      expect(recoveryKeyFromWords(recoveryKeyToWords(k))).toEqual(k);
      expect(recoveryKeyFromCode(recoveryKeyToCode(k))).toEqual(k);
    }
  });

  it("words: case and 4-letter prefixes are read; a typo or a wrong checksum is refused without echoing the input", async () => {
    const k = randomBytes(32);
    const words = recoveryKeyToWords(k);
    expect(recoveryKeyFromWords(words.map((w) => w.slice(0, 4).toUpperCase()).join("  "))).toEqual(k);
    const typo = [...words];
    typo[3] = "zzzzq";
    const e1 = await errorOf(() => recoveryKeyFromWords(typo));
    expect(e1).toMatchObject({ code: "E2eeInvalidInput", data: { what: "recoveryKey", reason: "format" } });
    // The lowest bit of the last word is the checksum's last bit: flipping it always breaks the checksum.
    const flipped = [...words];
    flipped[23] = BIP39_ENGLISH[BIP39_ENGLISH.indexOf(words[23]!) ^ 1]!;
    const e2 = await errorOf(() => recoveryKeyFromWords(flipped));
    expect(e2).toMatchObject({ code: "E2eeInvalidInput", data: { what: "recoveryKey", reason: "mismatch" } });
    // Multi-word fragments (a single word, say "code", would match the error's own property names).
    expectNoSecret(e2, [words.join(" "), words.slice(0, 2).join(" "), words.slice(20).join(" "), k]);
    expectNoSecret(e1, [words.join(" "), k]);
    expect(await errorOf(() => recoveryKeyFromWords(words.slice(0, 23)))).toMatchObject({ code: "E2eeInvalidInput" });
    // A sparse array (a hole where a word should be) is a format error, not a TypeError.
    const holed = [...words] as (string | undefined)[];
    delete holed[5];
    expect(await errorOf(() => recoveryKeyFromWords(holed as string[]))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "recoveryKey", reason: "format" } });
    const sparse = new Array<string>(24);
    sparse[0] = words[0]!;
    expect(await errorOf(() => recoveryKeyFromWords(sparse))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "recoveryKey", reason: "format" } });
  });

  it("base32 code: groups of 4, Crockford's lenient reading, checksum", async () => {
    const k = randomBytes(32);
    const code = recoveryKeyToCode(k);
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(recoveryKeyFromCode(code.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l"))).toEqual(k);
    const bad = (code[0] === "A" ? "B" : "A") + code.slice(1);
    const e = await errorOf(() => recoveryKeyFromCode(bad));
    expect(e).toMatchObject({ code: "E2eeInvalidInput", data: { what: "recoveryKey", reason: "mismatch" } });
    expectNoSecret(e, [code, bad, k]);
    expect(await errorOf(() => recoveryKeyFromCode(code.slice(5)))).toMatchObject({ data: { reason: "format" } });
  });

  it("the kit: words, code, QR payload and fingerprint; parseRecoveryKey reads every form back", () => {
    const k = randomBytes(32);
    const kit = createRecoveryKit({ userId: "ana", recoveryKey: k, createdAt: NOW });
    expect(kit).toMatchObject({ version: 1, userId: "ana", createdAt: NOW, primary: "bip39" });
    expect(kit.words).toHaveLength(24);
    expect(kit.qr.startsWith("ember-rk:1:")).toBe(true);
    expect(kit.fingerprint).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(kit.fingerprint).toBe(recoveryKeyFingerprint(k));
    for (const form of [kit.words.join(" "), kit.code, kit.qr]) expect(parseRecoveryKey(form)).toEqual(k);
    // The code typed with spaces instead of dashes (groups that are all letters included) is still a code.
    for (let i = 0; i < 30; i++) {
      const k2 = randomBytes(32);
      expect(parseRecoveryKey(recoveryKeyToCode(k2).replace(/-/g, " ").toLowerCase())).toEqual(k2);
    }
    const lettersOnly = new Uint8Array(32); // a key whose code starts with letter-only groups
    for (let i = 0; i < 1000; i++) {
      const c = recoveryKeyToCode(lettersOnly);
      if (/^[A-Z]{4}-[A-Z]{4}/.test(c)) break;
      lettersOnly.set(randomBytes(32));
    }
    expect(recoveryKeyToCode(lettersOnly)).toMatch(/^[A-Z]{4}-[A-Z]{4}/); // the search found one (never a vacuous pass)
    expect(parseRecoveryKey(recoveryKeyToCode(lettersOnly).replace(/-/g, " "))).toEqual(lettersOnly);
  });
});

describe("identity from the User Master Key", () => {
  it("deterministic per (userId, chainGen, suite) and per (kem, keyVersion); distinct otherwise", () => {
    const umk = newUserMasterKey();
    const a = deriveMasterIdentityKey(umk, { userId: "ana", chainGen: 1, suite: "classic" });
    expect(deriveMasterIdentityKey(umk, { userId: "ana", chainGen: 1, suite: "classic" }).publicKey).toEqual(a.publicKey);
    for (const other of [
      deriveMasterIdentityKey(umk, { userId: "bob", chainGen: 1, suite: "classic" }),
      deriveMasterIdentityKey(umk, { userId: "ana", chainGen: 2, suite: "classic" }),
      deriveMasterIdentityKey(newUserMasterKey(), { userId: "ana", chainGen: 1, suite: "classic" }),
    ])
      expect(hex(other.publicKey)).not.toBe(hex(a.publicKey));
    expect(deriveMasterIdentityKey(umk, { userId: "ana", chainGen: 1, suite: "pq-hybrid" }).publicKey).toHaveLength(32 + 1952);
    const k1 = deriveUserKey(umk, { userId: "ana", chainGen: 1, kem: "x25519", keyVersion: 1 });
    expect(hex(deriveUserKey(umk, { userId: "ana", chainGen: 1, kem: "x25519", keyVersion: 2 }).publicKey)).not.toBe(hex(k1.publicKey));
    expect(deriveUserKey(umk, { userId: "ana", chainGen: 1, kem: "x-wing", keyVersion: 1 }).publicKey).toHaveLength(1216);
  });

  it.each(["classic", "pq-hybrid"] as const)("setupEncryptedAccount (%s): a chain that verifies, a vault that opens, a kit; only this Master Key matches", async (suite) => {
    const a = await account("ana", suite);
    expect(a.slots.map((s) => s.kind)).toEqual(["recovery-key", "passphrase"]);
    expect(a.state.devices.get(a.device.deviceId)?.revoked).toBe(false);
    expect(a.state.masterKey.suite).toBe(suite);
    expect(umkMatchesChain(a.umk, a.state)).toBe(true);
    expect(umkMatchesChain(newUserMasterKey(), a.state)).toBe(false);
    expect(parseRecoveryKey(a.recoveryKit.code)).toEqual(a.recoveryKey);
    const id = identityFor(a.umk, a.state)!;
    const ring = new E2eeKeyring();
    loadIdentity(ring, id);
    expect(ring.userKey(1)?.secretKey).toEqual(a.identity.userKey.secretKey);
    expect(ring.signer("master")?.secretKey).toEqual(a.identity.master.secretKey);
  });
});

describe("vault slots", () => {
  it("passphrase and Recovery Key slots open to the Master Key, checked against the verified chain", async () => {
    const a = await account();
    const [rk, pw] = a.slots as [VaultSlotRow, VaultSlotRow];
    expect(await openVaultSlot({ userId: "ana", row: pw, unlock: { passphrase: PASSPHRASE }, expect: a.state, runner: a.runner })).toEqual(a.umk);
    expect(await openVaultSlot({ userId: "ana", row: rk, unlock: { recoveryKey: a.recoveryKey }, expect: a.state })).toEqual(a.umk);
    // NFKC: the same text typed differently derives the same key.
    const nfkc = await sealPassphraseSlot({ userId: "ana", umk: a.umk, passphrase: "ﬁve fish ＡＢＣ", now: NOW, runner: a.runner });
    expect(await openVaultSlot({ userId: "ana", row: nfkc, unlock: { passphrase: "five fish ABC" }, expect: a.state, runner: a.runner })).toEqual(a.umk);
    const u = await unlockVault({ userId: "ana", rows: a.slots, unlock: { recoveryKey: a.recoveryKey }, expect: a.state });
    expect(u.slot).toBe(rk.slot);
  });

  it("wrong passphrase and tampered slot fail the same way, after the same work (one derivation each)", async () => {
    const a = await account();
    const pw = a.slots[1]!;
    const p = parseVaultSlot(pw.data);
    const cases: [string, VaultSlotRow, string][] = [
      ["wrong passphrase", pw, "correct horse battery staple 43"],
      ["iv flipped", editSlot(pw, { wrap: (() => { const w = new Uint8Array(p.wrap); w[0]! ^= 1; return w; })() }), PASSPHRASE],
      ["commit flipped", editSlot(pw, { wrap: (() => { const w = new Uint8Array(p.wrap); w[20]! ^= 1; return w; })() }), PASSPHRASE],
      ["ct flipped", editSlot(pw, { wrap: (() => { const w = new Uint8Array(p.wrap); w[w.length - 1]! ^= 1; return w; })() }), PASSPHRASE],
      ["salt changed", editSlot(pw, { params: p.params.replace(/\$([A-Za-z0-9_-])/, (_m, c: string) => "$" + (c === "A" ? "B" : "A")) }), PASSPHRASE],
      ["truncated wrap", editSlot(pw, { wrap: p.wrap.subarray(0, 40) }), PASSPHRASE],
      ["garbage body", { ...pw, data: randomBytes(90) }, PASSPHRASE],
    ];
    const errors = [];
    for (const [name, row, pass] of cases) {
      const before = a.runner.calls.length;
      const e = await errorOf(openVaultSlot({ userId: "ana", row, unlock: { passphrase: pass }, expect: a.state, runner: a.runner }));
      expect(a.runner.calls.length - before, name).toBe(1);
      expect(e, name).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
      expectNoSecret(e, [PASSPHRASE, pass, a.umk, a.recoveryKey]);
      errors.push(e);
    }
    for (const e of errors) sameError(e, errors[0]!);
  });

  it("a slot moved to another user, another slot id or another kind fails", async () => {
    const a = await account();
    const pw = a.slots[1]!;
    const rk = a.slots[0]!;
    const fails = async (p: Promise<unknown>) => expect(await errorOf(p)).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    // Served to bob (as is, and with the body rewritten to name bob).
    await fails(openVaultSlot({ userId: "bob", row: pw, unlock: { passphrase: PASSPHRASE }, runner: a.runner }));
    await fails(openVaultSlot({ userId: "bob", row: editSlot(pw, { userId: "bob" }), unlock: { passphrase: PASSPHRASE }, runner: a.runner }));
    // Under another slot id (row only, and row + body).
    await fails(openVaultSlot({ userId: "ana", row: { ...pw, slot: "other" }, unlock: { passphrase: PASSPHRASE }, runner: a.runner }));
    await fails(openVaultSlot({ userId: "ana", row: editSlot(pw, { slot: "other" }), unlock: { passphrase: PASSPHRASE }, runner: a.runner }));
    // The Recovery Key slot relabeled: its params and its kind are both in the AAD.
    await fails(openVaultSlot({ userId: "ana", row: editSlot(rk, { kind: "passkey-prf", params: `prf$1$AAAA$${parseVaultSlot(rk.data).params.slice(7)}` }), unlock: { prfOutput: randomBytes(32) } }));
    await fails(openVaultSlot({ userId: "ana", row: { ...rk, kind: "passphrase" }, unlock: { recoveryKey: a.recoveryKey } }));
    // Without `expect`, the untouched slot still opens: the failures above are the binding, not the chain check.
    expect(await openVaultSlot({ userId: "ana", row: pw, unlock: { passphrase: PASSPHRASE }, runner: a.runner })).toEqual(a.umk);
  });

  it("downgraded scrypt parameters are refused and never derived (a derivation at the defaults happens instead)", async () => {
    const a = await account();
    const pw = a.slots[1]!;
    const p = parseVaultSlot(pw.data);
    const salt = p.params.slice(p.params.lastIndexOf("$") + 1);
    for (const weak of [`scrypt$1$N=16384,r=8,p=1,l=32$${salt}`, `scrypt$1$N=65536,r=1,p=1,l=32$${salt}`, `scrypt$1$N=131072,r=8,p=1,l=16$${salt}`, "scrypt$1$N=131072,r=8,p=1,l=32$short"]) {
      a.runner.calls.length = 0;
      const e = await errorOf(openVaultSlot({ userId: "ana", row: editSlot(pw, { params: weak }), unlock: { passphrase: PASSPHRASE }, expect: a.state, runner: a.runner }));
      expect(e).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
      expect(a.runner.calls).toEqual([{ N: 2 ** 17, r: 8, p: 1 }]);
    }
    // Under a ceiling below the defaults' 128 MiB, the stand-in derivation fits the ceiling (still exactly one).
    a.runner.calls.length = 0;
    const low = { maxMemory: 64 * 1024 * 1024 };
    const e64 = await errorOf(openVaultSlot({ userId: "ana", row: editSlot(pw, { params: `scrypt$1$N=16384,r=8,p=1,l=32$${salt}` }), unlock: { passphrase: PASSPHRASE }, expect: a.state, runner: a.runner, scryptLimits: low }));
    expect(e64).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    expect(a.runner.calls).toEqual([{ N: 2 ** 16, r: 8, p: 1 }]);
    // And a new slot can never be made below the floor either.
    expect(await errorOf(sealPassphraseSlot({ userId: "ana", umk: a.umk, passphrase: PASSPHRASE, now: NOW, scrypt: { N: 2 ** 14 }, runner: a.runner }))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "scryptParams" } });
  });

  it("a slot that opens to another Master Key (stale after a reset, or the server's) fails like any other", async () => {
    const a = await account();
    const stale = await sealPassphraseSlot({ userId: "ana", umk: newUserMasterKey(), passphrase: PASSPHRASE, now: NOW, slot: a.slots[1]!.slot, runner: a.runner });
    const e = await errorOf(openVaultSlot({ userId: "ana", row: stale, unlock: { passphrase: PASSPHRASE }, expect: a.state, runner: a.runner }));
    sameError(e, await errorOf(openVaultSlot({ userId: "ana", row: a.slots[1]!, unlock: { passphrase: "wrong passphrase!" }, expect: a.state, runner: a.runner })));
  });

  it("caller mistakes are told apart (before any work); errors never carry a secret", async () => {
    const a = await account();
    const runner = fakeRunner();
    expect(await errorOf(openVaultSlot({ userId: "ana", row: a.slots[1]!, unlock: { passphrase: 42 as unknown as string }, runner }))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "passphrase" } });
    expect(await errorOf(openVaultSlot({ userId: "ana", row: a.slots[0]!, unlock: { recoveryKey: new Uint8Array(31) } }))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "recoveryKey" } });
    expect(runner.calls).toHaveLength(0);
    const short = await errorOf(sealPassphraseSlot({ userId: "ana", umk: a.umk, passphrase: "abc", now: NOW, runner }));
    expect(short).toMatchObject({ code: "E2eeInvalidInput", data: { what: "passphrase", reason: "length" } });
    expect(JSON.stringify((short as { data?: unknown }).data)).not.toMatch(/expected|got/);
    const wrongRk = randomBytes(32);
    const e = await errorOf(unlockVault({ userId: "ana", rows: a.slots, unlock: { recoveryKey: wrongRk }, expect: a.state }));
    expect(e).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    expectNoSecret(e, [wrongRk, a.recoveryKey, a.umk, recoveryKeyToWords(a.recoveryKey).slice(0, 3).join(" ")]);
  });

  it("unlockVault tries every passphrase slot (one derivation each), and returns the id it opened", async () => {
    const a = await account();
    const other = await sealPassphraseSlot({ userId: "ana", umk: a.umk, passphrase: "the second passphrase", now: NOW, runner: a.runner });
    a.runner.calls.length = 0;
    const u = await unlockVault({ userId: "ana", rows: [...a.slots, other], unlock: { passphrase: "the second passphrase" }, expect: a.state, runner: a.runner });
    expect(u.slot).toBe(other.slot);
    expect(u.umk).toEqual(a.umk);
    expect(a.runner.calls).toHaveLength(2);
    a.runner.calls.length = 0;
    expect(await errorOf(unlockVault({ userId: "ana", rows: [...a.slots, other], unlock: { passphrase: "neither of them!" }, expect: a.state, runner: a.runner }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    expect(a.runner.calls).toHaveLength(2);
  });

  it("changing the passphrase re-seals in place; the old one stops opening that row", async () => {
    const a = await account();
    const next = await changePassphrase({ userId: "ana", row: a.slots[1]!, old: PASSPHRASE, next: "a whole new passphrase", now: NOW + 1, expect: a.state, runner: a.runner });
    expect(next.slot).toBe(a.slots[1]!.slot);
    expect(await openVaultSlot({ userId: "ana", row: next, unlock: { passphrase: "a whole new passphrase" }, expect: a.state, runner: a.runner })).toEqual(a.umk);
    expect(await errorOf(openVaultSlot({ userId: "ana", row: next, unlock: { passphrase: PASSPHRASE }, expect: a.state, runner: a.runner }))).toMatchObject({ code: "E2eeDecryptFailed" });
    const rk2 = await sealRecoveryKeySlot({ userId: "ana", umk: a.umk, recoveryKey: randomBytes(32), now: NOW });
    expect(rk2.kind).toBe("recovery-key");
  });
});

describe("local slots", () => {
  /** A store that keeps values as objects (what IndexedDB does, CryptoKey included), and lets the test look at them. */
  const memoryStore = (): KeyValueStore & { m: Map<string, unknown> } => {
    const m = new Map<string, unknown>();
    return { m, get: async (k) => m.get(k), set: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k) };
  };

  it("Web: nothing in clear in the store (AES-GCM under a non-extractable CryptoKey); tampering and moving fail", async () => {
    const a = await account();
    const store = memoryStore();
    const slot = webLocalSlot({ store });
    await slot.save({ userId: "ana", umk: a.umk, device: a.device });
    const item = store.m.get("ember-e2ee:local:ana") as { key: CryptoKey; iv: Uint8Array; ct: Uint8Array };
    expect(item.key.extractable).toBe(false);
    expect(item.key.algorithm).toMatchObject({ name: "AES-GCM" });
    const raw = hex(item.ct) + hex(item.iv);
    for (const secret of [a.umk, a.device.signing.secretKey, a.device.enc.secretKey]) expect(raw.includes(hex(secret).slice(0, 16))).toBe(false);
    const back = (await slot.load("ana"))!;
    expect(back.umk).toEqual(a.umk);
    expect(back.device?.deviceId).toBe(a.device.deviceId);
    expect(back.device?.signing.publicKey).toEqual(a.device.signing.publicKey);
    expect(back.device?.enc.publicKey).toEqual(a.device.enc.publicKey);
    expect(await slot.load("bob")).toBeNull();
    // Ana's item under bob's name: the AAD names the user.
    store.m.set("ember-e2ee:local:bob", item);
    expect(await errorOf(slot.load("bob"))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    store.m.set("ember-e2ee:local:ana", { ...item, ct: (() => { const c = new Uint8Array(item.ct); c[3]! ^= 1; return c; })() });
    expect(await errorOf(slot.load("ana"))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    await slot.remove("ana");
    expect(await slot.load("ana")).toBeNull();
  });

  it("Web: `load(userId, { expect })` refuses a Master Key that is not the chain's; store failures never surface as is", async () => {
    const a = await account();
    const other = await account();
    const store = memoryStore();
    const slot = webLocalSlot({ store });
    await slot.save({ userId: "ana", umk: a.umk, device: a.device });
    expect((await slot.load("ana", { expect: a.state }))!.umk).toEqual(a.umk);
    expect(await errorOf(slot.load("ana", { expect: other.state }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    const broken: KeyValueStore = {
      get: async () => Promise.reject(new Error("disk says: secret-ish detail")),
      set: async () => Promise.reject(new Error("quota")),
      delete: async () => Promise.reject(new Error("nope")),
    };
    const b = webLocalSlot({ store: broken });
    for (const p of [() => b.load("ana"), () => b.save({ userId: "ana", umk: a.umk }), () => b.remove("ana")]) {
      const e = await errorOf(p);
      expect(e).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "internal" } });
      expect(JSON.stringify(e)).not.toContain("secret-ish");
    }
    // A store that rejects with one of the package's own errors (as `indexedDbStore` could): still `internal`.
    const own: KeyValueStore = {
      get: async () => Promise.reject(invalidInput("vault", "type")),
      set: async () => Promise.reject(invalidInput("vault", "type")),
      delete: async () => Promise.reject(decryptFailed({ stage: "vault" })),
    };
    const ob = webLocalSlot({ store: own });
    for (const p of [() => ob.load("ana"), () => ob.save({ userId: "ana", umk: a.umk }), () => ob.remove("ana")]) expect(await errorOf(p)).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "internal" } });
  });

  it("Web: a SubtleCrypto failure while saving (generateKey or encrypt) is E2eeCryptoFailed { aead }, never the platform's error; nothing is stored", async () => {
    const a = await account();
    const real = globalThis.crypto.subtle;
    const failing = (which: "generateKey" | "encrypt"): SubtleCrypto =>
      new Proxy(real, {
        get(target, prop) {
          if (prop === which) return async () => Promise.reject(Object.assign(new Error("OperationError: key material ana-secret-ish"), { name: "OperationError" }));
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
        },
      });
    for (const which of ["generateKey", "encrypt"] as const) {
      const store = memoryStore();
      const slot = webLocalSlot({ store, subtle: failing(which) });
      const e = await errorOf(slot.save({ userId: "ana", umk: a.umk, device: a.device }));
      expect(e, which).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "aead" } });
      expect(JSON.stringify(e)).not.toContain("secret-ish");
      expect((e as { message?: string }).message ?? "").not.toContain("secret-ish");
      expect((e as { cause?: unknown }).cause).toBeUndefined();
      expect(store.m.size).toBe(0);
    }
    // A synchronous throw of the platform (some polyfills) is mapped the same way.
    const sync = new Proxy(real, { get: (t, p) => (p === "generateKey" ? () => { throw new TypeError("raw"); } : (Reflect.get(t, p) as (...x: unknown[]) => unknown).bind?.(t) ?? Reflect.get(t, p)) });
    expect(await errorOf(webLocalSlot({ store: memoryStore(), subtle: sync as SubtleCrypto }).save({ userId: "ana", umk: a.umk }))).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "aead" } });
  });

  it("React Native: SecureStore keys in its alphabet; round trip; another user's value is refused", async () => {
    const a = await account();
    const m = new Map<string, string>();
    const opts: unknown[] = [];
    const ss = {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
      getItemAsync: async (k: string, o?: Record<string, unknown>) => (opts.push(o), m.get(k) ?? null),
      setItemAsync: async (k: string, v: string, o?: Record<string, unknown>) => void (opts.push(o), m.set(k, v)),
      deleteItemAsync: async (k: string) => void m.delete(k),
    };
    const slot = secureStoreLocalSlot(ss, { options: { requireAuthentication: true } });
    await slot.save({ userId: "user with spaces / slashes", umk: a.umk, device: a.device });
    const [key] = [...m.keys()];
    expect(key).toMatch(/^ember-e2ee\.[0-9a-f]{40}$/);
    expect(opts.every((o) => (o as { requireAuthentication?: boolean }).requireAuthentication === true)).toBe(true);
    expect((await slot.load("user with spaces / slashes"))!.umk).toEqual(a.umk);
    expect(await slot.load("nobody")).toBeNull();
    // Ana's value under bob's key: the decoded user is checked.
    await slot.save({ userId: "bob", umk: newUserMasterKey() });
    const bobKey = [...m.keys()].find((k) => k !== key)!;
    m.set(bobKey, m.get(key!)!);
    expect(await errorOf(slot.load("bob"))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
  });

  it("React Native: ThisDeviceOnly keychain accessibility by default (never in an iOS backup), overridable; load checks `expect`; SecureStore errors normalized", async () => {
    const a = await account();
    const other = await account();
    const m = new Map<string, string>();
    const seen: Record<string, unknown>[] = [];
    const module = (constant: unknown) => ({
      ...(constant !== undefined ? { WHEN_UNLOCKED_THIS_DEVICE_ONLY: constant } : {}),
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 7,
      WHEN_UNLOCKED: 0,
      getItemAsync: async (k: string, o?: Record<string, unknown>) => (seen.push(o!), m.get(k) ?? null),
      setItemAsync: async (k: string, v: string, o?: Record<string, unknown>) => void (seen.push(o!), m.set(k, v)),
      deleteItemAsync: async (k: string, o?: Record<string, unknown>) => void (seen.push(o!), m.delete(k)),
    });
    const ss = module(6);
    const slot = secureStoreLocalSlot(ss, { options: { requireAuthentication: true } });
    await slot.save({ userId: "ana", umk: a.umk, device: a.device });
    expect((await slot.load("ana", { expect: a.state }))!.umk).toEqual(a.umk);
    await slot.remove("bob");
    expect(seen.length).toBe(3);
    for (const o of seen) expect(o).toEqual({ requireAuthentication: true, keychainAccessible: 6 });
    // The caller's choice wins (e.g. background access, as ember-expo-push does).
    seen.length = 0;
    await secureStoreLocalSlot(ss, { options: { keychainAccessible: ss.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY } }).save({ userId: "ana", umk: a.umk });
    expect(seen).toEqual([{ keychainAccessible: 7 }]);
    // A module without the constant: refused unless the accessibility is given explicitly (never expo's backed-up default).
    expect(await errorOf(() => secureStoreLocalSlot(module(undefined)))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "vault" } });
    expect(() => secureStoreLocalSlot(module(undefined), { options: { keychainAccessible: 7 } })).not.toThrow();
    // `expect`: another chain's Master Key is refused like a tampered item.
    await slot.save({ userId: "ana", umk: a.umk, device: a.device });
    expect(await errorOf(slot.load("ana", { expect: other.state }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    // A cancelled biometric prompt / keychain error: the package's error, never the platform's message.
    const failing = { ...module(6), getItemAsync: async () => Promise.reject(new Error("User canceled the operation: ana's key")) };
    const e = await errorOf(secureStoreLocalSlot(failing).load("ana"));
    expect(e).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "internal" } });
    expect(JSON.stringify(e)).not.toContain("canceled");
    // The caller's input is checked outside the store boundary: a bad user id stays an input error.
    expect(await errorOf(secureStoreLocalSlot(failing).load(""))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "id" } });
  });
});

describe("Org Admin Recovery, the user's side", () => {
  it("an employee with a new User Key gets the corporate scopes back: memberKeyEvent from the verified chain, reissueAccess, acceptKeyboxes", async () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    const bobAcc = await account("bob");
    const recovery = generateHpkeKeyPair(HPKE_CLASSIC);
    orgEvent(org, ana, memberKey(ana));
    orgEvent(org, ana, memberKeyEvent(verify("bob", bobAcc.links), 1));
    const secret = newScopeSecret();
    const ref = { orgId: "acme", chainGen: 1, scope: "team:fin", epoch: 1 };
    orgEvent(org, ana, { type: "create_scope", scope: "team:fin", epoch: 1, publicKey: scopePublicKey(secret, "x25519", ref), corporate: true });
    let v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: true, recoveryKey: { kem: "x25519", publicKey: recovery.publicKey } });
    const pending = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin });
    v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin, acceptPolicyChange: pending.policyChange! });
    const boxes = await sealForMembers(v, { scope: "team:fin", epoch: 1, secret });
    const rbox = boxes.find((b) => b.recipient.kind === "recovery")!;

    // Bob lost his devices and his Recovery Key... but keeps his Master Key here only to rotate: User Key v2.
    const links = [...bobAcc.links];
    const s = verify("bob", links).state;
    const k2 = deriveUserKey(bobAcc.umk, { userId: "bob", chainGen: 1, kem: "x25519", keyVersion: 2 });
    links.push(signLink({ chain: "user", entity: "bob", chainGen: 1, seq: s.seq + 1, prevHash: linkRef(links[links.length - 1]!, "user").hash, time: NOW, event: { type: "rotate_user_key", userKey: { kem: "x25519", publicKey: k2.publicKey }, keyVersion: 2 }, signers: [{ suite: "classic", secretKey: bobAcc.identity.master.secretKey }] }));
    const bobNow = verify("bob", links);
    orgEvent(org, ana, memberKeyEvent(bobNow, 2));
    v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin });
    const reissued = await reissueAccess(v, { userId: "bob", recovery: { kem: "x25519", secretKey: recovery.secretKey }, boxes: [{ scope: "team:fin", epoch: 1, wrapped: rbox.wrapped }] });
    const served = reissued.map((r) => ({ chainGen: r.chainGen, scope: r.scope, epoch: r.epoch, recipient: r.recipientKey, wrapped: r.wrapped }));
    const ring = new E2eeKeyring();
    const id = identityFor(bobAcc.umk, bobNow.state)!;
    expect(await acceptKeyboxes(v, { userId: "bob", userKey: id.userKey, boxes: served, keyring: ring })).toBe(1);
    expect(ring.scopeSecret(ref)).toEqual(secret);
    // Handed out as a copy: the caller zeroizing it (examples/e2ee `addMember`) leaves the keyring's own whole.
    ring.scopeSecret(ref)!.fill(0);
    expect(ring.scopeSecret(ref)).toEqual(secret);
    // The old User Key is not the signed one any more.
    expect(await errorOf(acceptKeyboxes(v, { userId: "bob", userKey: bobAcc.identity.userKey, boxes: served, keyring: ring }))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "key" } });
    // A box the server forged fails, and leaves the keyring as it was (no box of the batch is added).
    const fake = { ...served[0]!, wrapped: randomBytes(served[0]!.wrapped.length) };
    expect(await errorOf(acceptKeyboxes(v, { userId: "bob", userKey: id.userKey, boxes: [fake], keyring: new E2eeKeyring() }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "keybox" } });
    const clean = new E2eeKeyring();
    expect(await errorOf(acceptKeyboxes(v, { userId: "bob", userKey: id.userKey, boxes: [...served, fake], keyring: clean }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "keybox" } });
    expect(clean.scopeSecret(ref)).toBeUndefined();
  });

  it("after a recovery_reset (user key version back to 1), the org's membership version 2 still opens: versions are independent, the key is compared", async () => {
    const ana = makeUser("ana");
    const org = makeOrg("acme", ana);
    const bobAcc = await account("bob");
    const recovery = generateHpkeKeyPair(HPKE_CLASSIC);
    orgEvent(org, ana, memberKey(ana));
    orgEvent(org, ana, memberKeyEvent(verify("bob", bobAcc.links), 1));
    const secret = newScopeSecret();
    const ref = { orgId: "acme", chainGen: 1, scope: "team:fin", epoch: 1 };
    orgEvent(org, ana, { type: "create_scope", scope: "team:fin", epoch: 1, publicKey: scopePublicKey(secret, "x25519", ref), corporate: true });
    let v = verifyOrgSigchain(org.chain, { orgId: "acme" });
    orgEvent(org, ana, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: true, recoveryKey: { kem: "x25519", publicKey: recovery.publicKey } });
    const pending = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin });
    v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin, acceptPolicyChange: pending.policyChange! });
    const rbox = (await sealForMembers(v, { scope: "team:fin", epoch: 1, secret })).find((b) => b.recipient.kind === "recovery")!;

    // Bob lost everything: a new generation with a new Master Key; its User Key is version 1 again.
    const umk2 = newUserMasterKey();
    const master2 = deriveMasterIdentityKey(umk2, { userId: "bob", chainGen: 2, suite: "classic" });
    const uk2 = deriveUserKey(umk2, { userId: "bob", chainGen: 2, kem: "x25519", keyVersion: 1 });
    const reset = signLink({ chain: "user", entity: "bob", chainGen: 2, seq: 1, prevHash: null, time: NOW, event: { type: "recovery_reset", masterKey: { suite: "classic", publicKey: master2.publicKey }, userKey: { kem: "x25519", publicKey: uk2.publicKey }, replaces: linkRef(bobAcc.links[bobAcc.links.length - 1]!, "user") }, signers: [{ suite: "classic", secretKey: master2.secretKey }] });
    const masterPub = { suite: "classic" as const, publicKey: master2.publicKey };
    const bobReset = verifyUserSigchain([reset], { userId: "bob", verificationMode: "tofu-alert", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(masterPub), verifiedBy: "user-confirmation" } });
    expect(bobReset.state.userKeyVersion).toBe(1);
    // The org's rules want a HIGHER membership version than before (1): the admin signs 2.
    orgEvent(org, ana, memberKeyEvent(bobReset, 2));
    v = verifyOrgSigchain(org.chain, { orgId: "acme", pin: v.pin });
    expect(v.state.members.get("bob")!.keyVersion).toBe(2);
    const reissued = await reissueAccess(v, { userId: "bob", recovery: { kem: "x25519", secretKey: recovery.secretKey }, boxes: [{ scope: "team:fin", epoch: 1, wrapped: rbox.wrapped }] });
    const served = reissued.map((r) => ({ chainGen: r.chainGen, scope: r.scope, epoch: r.epoch, recipient: r.recipientKey, wrapped: r.wrapped }));
    const id = identityFor(umk2, bobReset.state)!;
    expect(id.userKey.keyVersion).toBe(1);
    const ring = new E2eeKeyring();
    expect(await acceptKeyboxes(v, { userId: "bob", userKey: id.userKey, boxes: served, keyring: ring })).toBe(1);
    expect(ring.scopeSecret(ref)).toEqual(secret);
    // The old generation's key (same version number 1) is not the signed key: refused.
    expect(await errorOf(acceptKeyboxes(v, { userId: "bob", userKey: bobAcc.identity.userKey, boxes: served, keyring: new E2eeKeyring() }))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "key", reason: "mismatch" } });
  });
});
