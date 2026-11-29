/**
 * Key custody (docs/design/e2ee.md §6.1, PR 4), in Node and workerd: the Recovery Key and its kit, the identity a
 * Master Key derives, vault slots (and the adversarial matrix: wrong passphrase vs tampered slot, moved slots,
 * downgraded scrypt, a stale Master Key), local slots (nothing in clear in the Web store), and the user's side of Org
 * Admin Recovery. scrypt is the fast test runner here (the floor still applies to the parameters); the real one runs
 * in test/node/passphrase.test.ts.
 */
import { describe, expect, it } from "vitest";
import { encodeLabeled } from "../src/codec.ts";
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
import { linkRef, signLink, verifyOrgSigchain, verifyUserSigchain, type SignedLink } from "../src/sigchain.ts";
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
    const swapped = [...words];
    [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
    if (swapped[0] !== words[0]) {
      const e2 = await errorOf(() => recoveryKeyFromWords(swapped));
      expect(e2).toMatchObject({ code: "E2eeInvalidInput", data: { what: "recoveryKey" } });
      expectNoSecret(e2, [words.join(" "), ...words.slice(0, 4), k]);
    }
    expectNoSecret(e1, [words.join(" "), k]);
    expect(await errorOf(() => recoveryKeyFromWords(words.slice(0, 23)))).toMatchObject({ code: "E2eeInvalidInput" });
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
    expectNoSecret(e, [wrongRk, a.recoveryKey, a.umk, ...recoveryKeyToWords(a.recoveryKey).slice(0, 3).map((w) => w + " ")]);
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

  it("React Native: SecureStore keys in its alphabet; round trip; another user's value is refused", async () => {
    const a = await account();
    const m = new Map<string, string>();
    const opts: unknown[] = [];
    const ss = {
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
    // The old User Key is not the signed one any more.
    expect(await errorOf(acceptKeyboxes(v, { userId: "bob", userKey: bobAcc.identity.userKey, boxes: served, keyring: ring }))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "key" } });
    // A box the server forged fails.
    const fake = { ...served[0]!, wrapped: randomBytes(served[0]!.wrapped.length) };
    expect(await errorOf(acceptKeyboxes(v, { userId: "bob", userKey: id.userKey, boxes: [fake], keyring: new E2eeKeyring() }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "keybox" } });
  });
});
