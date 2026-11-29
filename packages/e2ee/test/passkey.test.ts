/**
 * Passkey PRF slots (docs/design/e2ee.md §6.1.1) over a mock WebAuthn: an authenticator that holds a secret per
 * credential and answers the PRF extension as the spec computes it (`HMAC(secret, SHA-256("WebAuthn PRF" ‖ 0x00 ‖
 * input))`, the browser's salt hashing included), credentials named as Better Auth's passkey plugin lists them.
 */
import { bytesToBase64 } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import { concat, hmacSha256, randomBytes, sha256 } from "../src/crypto/index.ts";
import { betterAuthPasskeyIds, parseVaultSlot, sealPasskeySlot, setupEncryptedAccount, unlockWithPasskey, type PrfRequestOptions, type VaultSlotRow, type WebAuthnCredentials } from "../src/custody/index.ts";
import { base64url, fromBase64url } from "../src/grants.ts";
import { verifyUserSigchain } from "../src/sigchain.ts";
import { errorOf, expectNoSecret } from "./custody-helpers.ts";

/** A platform authenticator: credentials (id → PRF secret); `pick` chooses which allowed one the user taps. */
class MockAuthenticator implements WebAuthnCredentials {
  readonly creds = new Map<string, Uint8Array>();
  seen: PrfRequestOptions[] = [];
  pick: (allowed: string[]) => string | undefined = (a) => a.find((id) => this.creds.has(id));
  prf = true;
  cancel = false;
  add(): string {
    const id = base64url(randomBytes(16));
    this.creds.set(id, randomBytes(32));
    return id;
  }
  async get(o: { publicKey: PrfRequestOptions }): Promise<unknown> {
    this.seen.push(o.publicKey);
    if (this.cancel) throw Object.assign(new Error("NotAllowedError: the user cancelled (secret-ish detail)"), { name: "NotAllowedError" });
    const allowed = o.publicKey.allowCredentials.map((c) => base64url(c.id));
    const id = this.pick(allowed);
    if (!id) throw new Error("no credential");
    const input = o.publicKey.extensions.prf.evalByCredential[id]!.first;
    const salt = sha256(concat(new TextEncoder().encode("WebAuthn PRF"), Uint8Array.of(0), input));
    const first = hmacSha256(this.creds.get(id)!, salt);
    const rawId = fromBase64url(id).buffer;
    return { rawId, getClientExtensionResults: () => (this.prf ? { prf: { results: { first: first.buffer } } } : {}) };
  }
}

const idBytes = (id: string) => fromBase64url(id);

async function world() {
  const a = await setupEncryptedAccount({ userId: "ana", now: 1 });
  const state = verifyUserSigchain(a.links, { userId: "ana", verificationMode: "tofu-alert" }).state;
  const auth = new MockAuthenticator();
  const phone = auth.add();
  const laptop = auth.add();
  // As `authClient.passkey.listUserPasskeys()` returns them (base64url `credentialID`).
  const ids = betterAuthPasskeyIds([{ credentialID: phone }, { credentialID: laptop }]);
  return { ...a, state, auth, phone, laptop, ids };
}

describe("passkey PRF slots", () => {
  it("adds a slot over Better Auth's passkeys and unlocks with any of them, checked against the chain", async () => {
    const w = await world();
    w.auth.pick = () => w.phone;
    const s1 = await sealPasskeySlot({ userId: "ana", umk: w.umk, credentials: w.auth, credentialIds: w.ids, now: 2, rpId: "app.example" });
    w.auth.pick = () => w.laptop;
    const s2 = await sealPasskeySlot({ userId: "ana", umk: w.umk, credentials: w.auth, credentialIds: w.ids, now: 2 });
    expect(parseVaultSlot(s1.data).params.startsWith(`prf$1$${w.phone}$`)).toBe(true);
    const req = w.auth.seen[0]!;
    expect(req.rpId).toBe("app.example");
    expect(req.userVerification).toBe("required");
    expect(req.allowCredentials.map((c) => base64url(c.id)).sort()).toEqual([w.phone, w.laptop].sort());
    const rows = [...w.slots, s1, s2];
    w.auth.seen = [];
    for (const [tap, slot] of [[w.phone, s1.slot], [w.laptop, s2.slot]] as const) {
      w.auth.pick = () => tap;
      const u = await unlockWithPasskey({ userId: "ana", rows, credentials: w.auth, expect: w.state });
      expect(u.umk).toEqual(w.umk);
      expect(u.slot).toBe(slot);
    }
    // One ceremony per unlock, each credential with its own slot's PRF input.
    const ev = w.auth.seen[0]!.extensions.prf.evalByCredential;
    expect(Object.keys(ev).sort()).toEqual([w.phone, w.laptop].sort());
    expect(bytesToBase64(ev[w.phone]!.first)).not.toBe(bytesToBase64(ev[w.laptop]!.first));
  });

  it("another authenticator, a tampered or moved slot: the one vault failure; no PRF or a cancel are told apart", async () => {
    const w = await world();
    w.auth.pick = () => w.phone;
    const s1 = await sealPasskeySlot({ userId: "ana", umk: w.umk, credentials: w.auth, credentialIds: w.ids, now: 2 });
    // The same credential id, another secret (a cloned id on a device the attacker holds).
    const evil = new MockAuthenticator();
    evil.creds.set(w.phone, randomBytes(32));
    const e1 = await errorOf(unlockWithPasskey({ userId: "ana", rows: [s1], credentials: evil, expect: w.state }));
    expect(e1).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    expectNoSecret(e1, [w.umk, w.auth.creds.get(w.phone)!]);
    const tampered: VaultSlotRow = { ...s1, data: (() => { const d = new Uint8Array(s1.data); d[d.length - 12]! ^= 1; return d; })() };
    expect(await errorOf(unlockWithPasskey({ userId: "ana", rows: [tampered], credentials: w.auth, expect: w.state }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    expect(await errorOf(unlockWithPasskey({ userId: "bob", rows: [s1], credentials: w.auth, expect: w.state }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    expect(await errorOf(unlockWithPasskey({ userId: "ana", rows: w.slots, credentials: w.auth, expect: w.state }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    w.auth.prf = false;
    expect(await errorOf(unlockWithPasskey({ userId: "ana", rows: [s1], credentials: w.auth, expect: w.state }))).toMatchObject({ code: "E2eeUnsupported", data: { what: "prf" } });
    w.auth.prf = true;
    w.auth.cancel = true;
    const c = await errorOf(unlockWithPasskey({ userId: "ana", rows: [s1], credentials: w.auth, expect: w.state }));
    expect(c).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "webauthn" } });
    expect(JSON.stringify(c)).not.toContain("cancelled");
    // A credential the authenticator answered with that was not asked for.
    w.auth.cancel = false;
    const other = w.auth.add();
    w.auth.pick = () => other;
    expect(await errorOf(unlockWithPasskey({ userId: "ana", rows: [s1], credentials: { get: async (o) => w.auth.get({ publicKey: { ...o.publicKey, allowCredentials: [{ type: "public-key", id: idBytes(other) }], extensions: { prf: { evalByCredential: { [other]: { first: randomBytes(32) } } } } } }) }, expect: w.state }))).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "webauthn" } });
    expect(() => betterAuthPasskeyIds([{ credentialID: "" }])).toThrow();
  });

  it("two slots on one credential: sealing with `rows` skips a credential that has one; unlock opens the slot whose input it evaluated", async () => {
    const w = await world();
    w.auth.pick = () => w.phone;
    const s1 = await sealPasskeySlot({ userId: "ana", umk: w.umk, credentials: w.auth, credentialIds: w.ids, now: 2 });
    // With the existing rows, the phone (taken) is not offered again; only the laptop is.
    w.auth.seen = [];
    w.auth.pick = (allowed) => allowed[0];
    const s2 = await sealPasskeySlot({ userId: "ana", umk: w.umk, credentials: w.auth, credentialIds: w.ids, now: 3, rows: [...w.slots, s1] });
    expect(w.auth.seen[0]!.allowCredentials.map((c) => base64url(c.id))).toEqual([w.laptop]);
    expect(parseVaultSlot(s2.data).params.startsWith(`prf$1$${w.laptop}$`)).toBe(true);
    // Every credential taken: refused before any ceremony.
    w.auth.seen = [];
    expect(await errorOf(sealPasskeySlot({ userId: "ana", umk: w.umk, credentials: w.auth, credentialIds: w.ids, now: 4, rows: [s1, s2] }))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "passkey", reason: "mismatch" } });
    expect(w.auth.seen).toHaveLength(0);
    // Duplicates made anyway (no `rows`): whichever order the server serves them in, the unlock works.
    w.auth.pick = () => w.phone;
    const twin = await sealPasskeySlot({ userId: "ana", umk: w.umk, credentials: w.auth, credentialIds: [idBytes(w.phone)], now: 5 });
    for (const rows of [[s1, twin], [twin, s1]]) {
      const u = await unlockWithPasskey({ userId: "ana", rows, credentials: w.auth, expect: w.state });
      expect(u.umk).toEqual(w.umk);
      expect(u.slot).toBe(rows[0]!.slot);
    }
  });
});
