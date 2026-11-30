// #203 (PR 8 follow-up): a device's push key (P-256, what `@freecorps/ember-push` seals notifications to) bound to the
// user's sigchain (`set_push_key`, signed by the Master Identity Key), so a sender seals only to keys VERIFIED chains
// bind to active devices (`pushKeyVerifier`), never to a key the server swapped into the push registry. Node and workerd.
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "../src/crypto/index.ts";
import { base64url } from "../src/grants.ts";
import { checkUserLink, extendSigchain, parseSigchainLink, pushKeyVerifier, sigchainCheckpoint, verifiedPushKeys, verifyUserSigchain, type SignedLink } from "../src/sigchain.ts";
import { append, makeUser, pub, signer, type TestUser } from "./chains.ts";

/** A device's push key as `@freecorps/ember-expo-push` makes one: an uncompressed P-256 point (65 bytes). */
async function pushKey(): Promise<Uint8Array> {
  const k = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  return new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey));
}
const verify = (u: TestUser, links: SignedLink[] = u.chain) => verifyUserSigchain(links, { userId: u.id, verificationMode: "tofu-alert" }).state;
const setPushKey = (u: TestUser, deviceId: string, key: Uint8Array, signers = [signer(u.master)]) => append(u.chain, "user", u.id, { type: "set_push_key", deviceId, pushKey: key }, signers);

describe("set_push_key: a device's push key in the user's sigchain", () => {
  it("bound by the Master Identity Key to an active device; the latest one holds; verifiedPushKeys / pushKeyVerifier read it", async () => {
    const ana = makeUser("ana");
    const k1 = await pushKey();
    setPushKey(ana, "ana-phone", k1);
    expect(verify(ana).devices.get("ana-phone")).toMatchObject({ pushKey: k1, pushKeySeq: 3 });
    // Rotation: the new key replaces the old one.
    const k2 = await pushKey();
    setPushKey(ana, "ana-phone", k2);
    const state = verify(ana);
    expect(verifiedPushKeys([state])).toEqual([{ userId: "ana", deviceId: "ana-phone", publicKey: k2 }]);
    const ok = pushKeyVerifier([state]);
    expect(ok(base64url(k2))).toBe(true);
    expect(ok(k2)).toBe(true);
    expect(ok(base64url(k1))).toBe(false);
  });

  it("a key the server swaps into the push registry is never accepted; a revoked device's key is left out", async () => {
    const ana = makeUser("ana");
    const tablet = generateSigningKeyPair("classic");
    append(ana.chain, "user", ana.id, { type: "add_device", deviceId: "ana-tablet", signingKey: pub(tablet) }, [signer(ana.master), signer(tablet)]);
    const phoneKey = await pushKey();
    const tabletKey = await pushKey();
    setPushKey(ana, "ana-phone", phoneKey);
    setPushKey(ana, "ana-tablet", tabletKey);
    const served = [base64url(phoneKey), base64url(await pushKey()) /* the server's own */, base64url(tabletKey)];
    expect(served.filter(pushKeyVerifier([verify(ana)]))).toEqual([base64url(phoneKey), base64url(tabletKey)]);
    // The tablet is revoked: its key goes with it.
    append(ana.chain, "user", ana.id, { type: "revoke_device", deviceId: "ana-tablet" }, [signer(ana.master)]);
    expect(served.filter(pushKeyVerifier([verify(ana)]))).toEqual([base64url(phoneKey)]);
    expect(verifiedPushKeys([verify(ana)]).map((k) => k.deviceId)).toEqual(["ana-phone"]);
    // Another user's chain never vouches for ana's devices (and an empty list vouches for nothing).
    expect(pushKeyVerifier([verify(makeUser("bob"))])(base64url(phoneKey))).toBe(false);
    expect(pushKeyVerifier([])(base64url(phoneKey))).toBe(false);
  });

  it("refused: signed by the device alone, for an unknown or revoked device, a key that is not an uncompressed P-256 point", async () => {
    const good = await pushKey();
    const refuse = async (mutate: (u: TestUser) => void) => {
      const u = makeUser("cy");
      mutate(u);
      expect(() => verify(u)).toThrow(expect.objectContaining({ code: "E2eeSigchainInvalid" }));
    };
    await refuse((u) => setPushKey(u, "cy-phone", good, [signer(u.device)]));
    await refuse((u) => setPushKey(u, "cy-laptop", good));
    await refuse((u) => {
      append(u.chain, "user", u.id, { type: "revoke_device", deviceId: "cy-phone" }, [signer(u.master)]);
      setPushKey(u, "cy-phone", good);
    });
    await refuse((u) => setPushKey(u, "cy-phone", good.slice(1)));
    await refuse((u) => setPushKey(u, "cy-phone", Uint8Array.of(0x02, ...good.slice(1, 33))));
    await refuse((u) => setPushKey(u, "cy-phone", Uint8Array.of(0x03, ...good.slice(1))));
    // 65 bytes with the 0x04 prefix but not a point of P-256: one bit of Y flipped, an all-zero point, X = p.
    const offCurve = good.slice();
    offCurve[64] = offCurve[64]! ^ 1;
    await refuse((u) => setPushKey(u, "cy-phone", offCurve));
    await refuse((u) => setPushKey(u, "cy-phone", Uint8Array.of(0x04, ...new Uint8Array(64))));
    const p = Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 1, ...new Uint8Array(12), 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    await refuse((u) => setPushKey(u, "cy-phone", Uint8Array.of(0x04, ...p, ...good.slice(33))));
  });

  it("pushKeyVerifier takes standard padded base64 as well as base64url", async () => {
    const ana = makeUser("ana");
    let key = await pushKey();
    // A key whose base64 has `+` or `/` (65 bytes: always one `=` of padding).
    while (!/[+/]/.test(btoa(String.fromCharCode(...key)))) key = await pushKey();
    setPushKey(ana, "ana-phone", key);
    const ok = pushKeyVerifier([verify(ana)]);
    const std = btoa(String.fromCharCode(...key));
    expect(std.endsWith("=")).toBe(true);
    expect(ok(std)).toBe(true);
    expect(ok(base64url(key))).toBe(true);
    expect(ok(`${base64url(key)}=`)).toBe(true);
  });

  it("the same rule on every side: checkUserLink over the Key Transparency checkpoint, and a checkpoint built across set_push_key", async () => {
    const ana = makeUser("ana");
    setPushKey(ana, "ana-phone", await pushKey());
    // KT checkpoints hold devices by id, suite and revoked only: a set_push_key extends them unchanged in form.
    const cp = extendSigchain(null, "user", "ana", ana.chain);
    expect(cp).toEqual(sigchainCheckpoint(verifyUserSigchain(ana.chain, { userId: "ana", verificationMode: "tofu-alert" })));
    const next = setPushKey(ana, "ana-phone", await pushKey());
    expect(extendSigchain(cp, "user", "ana", [next]).seq).toBe(4);
    const bad = append([...ana.chain], "user", "ana", { type: "set_push_key", deviceId: "nope", pushKey: await pushKey() }, [signer(ana.master)]);
    expect(() => checkUserLink({ masterKey: pub(ana.master), userKeyVersion: 1, device: () => undefined }, parseSigchainLink(bad, "user"))).toThrow(expect.objectContaining({ code: "E2eeSigchainInvalid" }));
  });
});
