/**
 * PR 4's done criterion (docs/design/e2ee.md §11.2), over the real engine (`emberTest`: the e2ee component, the user
 * directory and `user_vaults`) and the client's fake server for the ephemeral channel:
 *   setup → Recovery Key → passphrase → Passkey PRF (mock WebAuthn) → pairing between two clients over the ephemeral
 *   channel → encrypted backup → restore with integrity checks,
 * plus the vault's server rules (`vault.*`) in both directory modes. scrypt is the fast test runner (the real one:
 * test/node/passphrase.test.ts).
 */
import { EmberClient } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";
import { anyApi, checkChannelValue, componentsOf, defineApp, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type ApiFromModules, type Identity } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { afterEach, describe, expect, it } from "vitest";
import { createBackup, memoryBackupSink, resealRow, restoreBackup } from "../../src/backup.ts";
import { E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import { concat, generateHpkeKeyPair, generateSigningKeyPair, hmacSha256, randomBytes, sha256 } from "../../src/crypto/index.ts";
import { hpkeSuiteOf } from "../../src/keys.ts";
import { addDeviceEvent, newDevice, sealPasskeySlot, sealPassphraseSlot, setupEncryptedAccount, unlockVault, unlockWithPasskey, webLocalSlot, type KeyValueStore, type VaultSlotRow, type WebAuthnCredentials } from "../../src/custody/index.ts";
import { openEnvelope, sealEnvelope } from "../../src/envelope-crypto.ts";
import { base64url, fromBase64url } from "../../src/grants.ts";
import { joinPairing, PAIRING_CHANNEL_PREFIX, pairingChannel, startPairing } from "../../src/pairing.ts";
import { collectSigchainPages, parseSigchainLink, signLink, verifyUserSigchain, type SignedLink } from "../../src/sigchain.ts";
import { errorOf, fakeRunner } from "../custody-helpers.ts";
import type { KtProofBundle, KtSubmission } from "../../src/kt/core.ts";
import { issueIdpAssertion } from "../../src/kt/sth.ts";
import { verifyUserWithKt } from "../../src/kt/verify.ts";
import { signer } from "../chains.ts";
import { idp, idpKeys, ISSUER, newWitness } from "../kt-world.ts";

const GLOBAL = { shard: "global:main" };
const PASSPHRASE = "correct horse battery staple 42";

function makeApp(directoryMode: "replicated" | "sharded", recentAuth: () => boolean = () => true, kt?: Record<string, unknown>) {
  const app = defineApp().use(e2eeComponent, { config: { directoryMode, ...(kt ? { kt } : {}) } });
  const components = componentsOf(app) as unknown as { e2ee: E2eeComponentApi };
  const e2ee = new E2ee(components.e2ee, { directoryMode, recentAuth });
  const schema = defineSchema({
    shards: { e2ee_dir: defineShard({ key: v.string() }), org: defineShard({ key: v.string() }) },
    tables: { messages: defineTable({ subject: v.string(), body: v.string() }).e2ee({ mode: "required", scope: "org", fields: ["subject", "body"] }) },
  });
  const sh = directoryMode === "sharded" ? { shard: { e2ee_dir: "userId" } } : {};
  const uid = directoryMode === "sharded" ? { userId: v.string() } : {};
  // The two modes differ in shard and args: the definitions are built loosely (a test app).
  const m = (def: Record<string, unknown>) => mutationGeneric(def as never);
  const q = (def: Record<string, unknown>) => queryGeneric(def as never);
  const modules = {
    dir: {
      append: m({ ...sh, args: { ...uid, link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
      links: q({ ...sh, args: { ...uid, who: v.string(), fromSeq: v.optional(v.number()) }, handler: (ctx: any, x: any) => e2ee.userLinks(ctx, x.who, x.fromSeq ? { fromSeq: x.fromSeq } : {}) }),
      slots: q({ ...sh, args: { ...uid }, handler: (ctx: any) => e2ee.vaultSlots(ctx) }),
      put: m({ ...sh, args: { ...uid, slots: v.any(), replace: v.optional(v.boolean()) }, handler: (ctx: any, x: any) => e2ee.putVaultSlots(ctx, x.slots, x.replace ? { replace: true } : {}) }),
      remove: m({ ...sh, args: { ...uid, slots: v.array(v.string()) }, handler: (ctx: any, x: any) => e2ee.removeVaultSlots(ctx, x.slots) }),
      raw: q({ ...sh, args: { ...uid, who: v.string() }, handler: (ctx: any, x: any) => ctx.runQuery(components.e2ee.vault.slots, { userId: x.who }) }),
    },
    kt: {
      userProof: q({ args: { userId: v.string() }, handler: (ctx: any, x: any) => e2ee.ktUserProof(ctx, x.userId) }),
      submission: q({ args: { logId: v.string(), fromSize: v.number() }, handler: (ctx: any, x: any) => e2ee.ktSubmission(ctx, x.logId, x.fromSize) }),
    },
  };
  return { app, schema, modules, api: anyApi as unknown as ApiFromModules<typeof modules> };
}

function world(directoryMode: "replicated" | "sharded" = "replicated", recentAuth?: () => boolean, kt?: Record<string, unknown>) {
  const w = makeApp(directoryMode, recentAuth, kt);
  const t = emberTest({ schema: w.schema, modules: w.modules, app: w.app, now: Date.now() });
  const where = (userId: string) => (directoryMode === "sharded" ? { shard: `e2ee_dir:${userId}` } : GLOBAL);
  const args = (userId: string, a: Record<string, unknown> = {}) => (directoryMode === "sharded" ? { userId, ...a } : a);
  const as = (userId: string) => t.withIdentity({ subject: userId });
  return {
    ...w,
    t,
    put: (userId: string, slots: VaultSlotRow[], replace = false) => as(userId).mutation(w.api.dir.put, args(userId, { slots, ...(replace ? { replace } : {}) }) as never, where(userId)),
    slots: (userId: string) => as(userId).query(w.api.dir.slots, args(userId) as never, where(userId)) as Promise<VaultSlotRow[]>,
    remove: (userId: string, ids: string[]) => as(userId).mutation(w.api.dir.remove, args(userId, { slots: ids }) as never, where(userId)),
    raw: (caller: string, who: string) => as(caller).query(w.api.dir.raw, args(caller, { who }) as never, where(caller)),
    append: (userId: string, link: SignedLink) => as(userId).mutation(w.api.dir.append, args(userId, { link }) as never, where(userId)) as Promise<{ chainGen: number; seq: number; hash: Uint8Array }>,
    /** The user's chain as the directory serves it, verified (what a client does before trusting anything). */
    verified: async (userId: string) => {
      const c = await collectSigchainPages("user", (fromSeq) => as(userId).query(w.api.dir.links, args(userId, { who: userId, fromSeq }) as never, where(userId)) as never);
      return verifyUserSigchain(c!.links, { userId, verificationMode: "tofu-alert" });
    },
  };
}

const code = async (p: Promise<unknown>) => {
  const e = await errorOf(p);
  return `${e.code}:${JSON.stringify(e.data ?? null)}`;
};

describe("vault.* in e2eeComponent", () => {
  it.each(["replicated", "sharded"] as const)("%s: only the user's own slots; recovery first and never the last one removed; format and bounds", async (mode) => {
    const w = world(mode);
    const runner = fakeRunner();
    const a = await setupEncryptedAccount({ userId: "ana", now: 1, passphrase: PASSPHRASE, runner });
    // A first write without a Recovery Key slot is refused.
    expect(await code(w.put("ana", [a.slots[1]!]))).toBe('E2eeBadRequest:{"what":"recovery"}');
    expect(await w.put("ana", a.slots)).toBe(2);
    expect((await w.slots("ana")).map((s) => s.kind).sort()).toEqual(["passphrase", "recovery-key"]);
    // Bob reads nothing of ana's, and cannot write as her.
    expect(await code(w.raw("bob", "ana"))).toBe('E2eeForbidden:{"reason":"identity"}');
    expect(await code(w.put("bob", a.slots))).toBe('E2eeBadRequest:{"what":"slot"}'); // the bodies name ana
    // An existing id is replaced only on purpose, with the same kind.
    expect(await code(w.put("ana", [a.slots[1]!]))).toBe('E2eeConflict:{"what":"slot"}');
    const rotated = await sealPassphraseSlot({ userId: "ana", umk: a.umk, passphrase: "a whole new passphrase", now: 2, slot: a.slots[1]!.slot, runner });
    expect(await w.put("ana", [rotated], true)).toBe(2);
    // Garbage or a body for another slot id is refused.
    expect(await code(w.put("ana", [{ ...rotated, data: randomBytes(100) }], true))).toBe('E2eeBadRequest:{"what":"slot"}');
    expect(await code(w.put("ana", [{ ...rotated, slot: "renamed" }]))).toBe('E2eeBadRequest:{"what":"slot"}');
    // The last Recovery Key slot stays.
    expect(await code(w.remove("ana", [a.slots[0]!.slot]))).toBe('E2eeBadRequest:{"what":"recovery"}');
    expect(await w.remove("ana", [a.slots[1]!.slot])).toBe(1);
    // At most VAULT_LIMITS.slotsPerUser.
    const many = await Promise.all(Array.from({ length: 15 }, () => sealPassphraseSlot({ userId: "ana", umk: a.umk, passphrase: PASSPHRASE, now: 3, runner })));
    expect(await w.put("ana", many)).toBe(16);
    expect(await code(w.put("ana", [await sealPassphraseSlot({ userId: "ana", umk: a.umk, passphrase: PASSPHRASE, now: 3, runner })]))).toBe('E2eeBadRequest:{"what":"slots"}');
  });

  it("every vault write (adding a slot too, not only replacing or removing) needs the app's recentAuth when it is set", async () => {
    let fresh = true;
    const w = world("replicated", () => fresh);
    const runner = fakeRunner();
    const a = await setupEncryptedAccount({ userId: "ana", now: 1, passphrase: PASSPHRASE, runner });
    await w.put("ana", a.slots);
    fresh = false;
    expect(await code(w.remove("ana", [a.slots[1]!.slot]))).toBe('E2eeForbidden:{"reason":"reauth"}');
    expect(await code(w.put("ana", [a.slots[1]!], true))).toBe('E2eeForbidden:{"reason":"reauth"}');
    // A stolen session cannot add slots of its own either.
    const extra = await sealPassphraseSlot({ userId: "ana", umk: a.umk, passphrase: PASSPHRASE, now: 2, runner });
    expect(await code(w.put("ana", [extra]))).toBe('E2eeForbidden:{"reason":"reauth"}');
    expect(await w.slots("ana")).toHaveLength(2);
    fresh = true;
    expect(await w.remove("ana", [a.slots[1]!.slot])).toBe(1);
  });

  it("a batch is checked whole before any row is written; the slot id's alphabet is enforced by the server", async () => {
    const w = world("replicated");
    const runner = fakeRunner();
    const a = await setupEncryptedAccount({ userId: "ana", now: 1, passphrase: PASSPHRASE, runner });
    await w.put("ana", a.slots);
    const fresh = await sealPassphraseSlot({ userId: "ana", umk: a.umk, passphrase: PASSPHRASE, now: 2, runner });
    // [new, existing] without `replace`: the conflict on the second leaves no trace of the first.
    expect(await code(w.put("ana", [fresh, a.slots[1]!]))).toBe('E2eeConflict:{"what":"slot"}');
    expect((await w.slots("ana")).map((s) => s.slot).sort()).toEqual(a.slots.map((s) => s.slot).sort());
    // Same with a kind change on the second.
    expect(await code(w.put("ana", [fresh, { ...a.slots[0]!, kind: "passphrase" }], true))).toMatch(/^E2eeBadRequest/);
    expect(await w.slots("ana")).toHaveLength(2);
    for (const slot of ["", "a b", "x".repeat(65), "../etc", "ü"]) expect(await code(w.put("ana", [{ ...fresh, slot }]))).toBe('E2eeBadRequest:{"what":"slot"}');
  });

  it.each(["replicated", "sharded"] as const)("%s: the directory refuses an add_device for a device id already in the generation (revoked too), and a revoke of an unknown device", async (mode) => {
    const w = world(mode);
    const a = await setupEncryptedAccount({ userId: "ana", now: 1 });
    for (const l of a.links) await w.append("ana", l);
    const master = { suite: a.identity.master.suite, secretKey: a.identity.master.secretKey };
    const next = async (event: Record<string, unknown>, extra: { suite: "classic" | "pq-hybrid"; secretKey: Uint8Array }[] = []) => {
      const s = (await w.verified("ana")).state;
      return signLink({ chain: "user", entity: "ana", chainGen: s.chainGen, seq: s.seq + 1, prevHash: s.head, time: 2, event: event as never, signers: [master, ...extra] });
    };
    // The same device id with fresh keys (signed by the master and by the new key: everything else is valid).
    const twin = newDevice("classic", { deviceId: a.device.deviceId });
    const dup = await next(addDeviceEvent(twin), [{ suite: "classic", secretKey: twin.signing.secretKey }]);
    expect(await code(w.append("ana", dup))).toBe('E2eeBadRequest:{"what":"event"}');
    // Revoke it, then try to bring the id back.
    await w.append("ana", await next({ type: "revoke_device", deviceId: a.device.deviceId }));
    const again = await next(addDeviceEvent(twin), [{ suite: "classic", secretKey: twin.signing.secretKey }]);
    expect(await code(w.append("ana", again))).toBe('E2eeBadRequest:{"what":"event"}');
    expect(await code(w.append("ana", await next({ type: "revoke_device", deviceId: a.device.deviceId })))).toBe('E2eeBadRequest:{"what":"event"}');
    expect(await code(w.append("ana", await next({ type: "revoke_device", deviceId: "dev_unknown" })))).toBe('E2eeBadRequest:{"what":"event"}');
    // The chain the directory holds still verifies.
    const v1 = await w.verified("ana");
    expect(v1.state.seq).toBe(3);
    expect(v1.state.devices.get(a.device.deviceId)!.revoked).toBe(true);
  });

  it("the directory mirrors the verifier's suite and key-version rules: what one refuses, the other refuses (and never more)", async () => {
    const kem = (k: "x25519" | "x-wing") => ({ kem: k, publicKey: generateHpkeKeyPair(hpkeSuiteOf(k)).publicKey });
    for (const suite of ["classic", "pq-hybrid"] as const) {
      const w = world();
      const a = await setupEncryptedAccount({ userId: "ana", suite, now: 1 });
      for (const l of a.links) await w.append("ana", l);
      const master = { suite, secretKey: a.identity.master.secretKey };
      const links = async () => (await collectSigchainPages("user", (fromSeq) => w.t.withIdentity({ subject: "ana" }).query(w.api.dir.links, { who: "ana", fromSeq } as never, GLOBAL) as never))!.links;
      const next = async (event: Record<string, unknown>, extra: { suite: "classic" | "pq-hybrid"; secretKey: Uint8Array }[] = [], signers = [master, ...extra]) => {
        const s = (await w.verified("ana")).state;
        return signLink({ chain: "user", entity: "ana", chainGen: s.chainGen, seq: s.seq + 1, prevHash: s.head, time: 2, event: event as never, signers });
      };
      const both = async (link: SignedLink, what: string | RegExp) => {
        const chain = await links();
        expect(() => verifyUserSigchain([...chain, link], { userId: "ana", verificationMode: "tofu-alert" })).toThrow();
        const got = await code(w.append("ana", link));
        if (typeof what === "string") expect(got).toBe(`E2eeBadRequest:{"what":"${what}"}`);
        else expect(got).toMatch(what);
      };
      const own = suite === "pq-hybrid" ? "x-wing" : "x25519";
      // rotate_user_key: the version moves by exactly one (2 skipped, 1 repeated); under pq-hybrid, an X-Wing key.
      await both(await next({ type: "rotate_user_key", userKey: kem(own), keyVersion: 3 }), "event");
      await both(await next({ type: "rotate_user_key", userKey: kem(own), keyVersion: 1 }), "event");
      if (suite === "pq-hybrid") {
        await both(await next({ type: "rotate_user_key", userKey: kem("x25519"), keyVersion: 2 }), "suite");
        // add_device under a hybrid Master Key: a classic device, or a hybrid one with a classic encryption key.
        const classicDev = newDevice("classic");
        await both(await next(addDeviceEvent(classicDev), [{ suite: "classic", secretKey: classicDev.signing.secretKey }]), "suite");
        const pqDev = newDevice("pq-hybrid");
        await both(await next({ ...addDeviceEvent(pqDev), encKey: kem("x25519") }, [{ suite: "pq-hybrid", secretKey: pqDev.signing.secretKey }]), "suite");
      } else {
        // upgrade_pq: to an X-Wing User Key, at the next version.
        const pqMaster = generateSigningKeyPair("pq-hybrid");
        const up = (userKey: ReturnType<typeof kem>, keyVersion: number) => next({ type: "upgrade_pq", masterKey: { suite: "pq-hybrid", publicKey: pqMaster.publicKey }, userKey, keyVersion }, [{ suite: "pq-hybrid", secretKey: pqMaster.secretKey }]);
        await both(await up(kem("x25519"), 2), "suite");
        await both(await up(kem("x-wing"), 5), "event");
      }
      // `init` only opens a generation (the link parser already refuses one after seq 1, on both sides).
      const fresh = await setupEncryptedAccount({ userId: "ana", suite, now: 1 });
      const init = await next(parseSigchainLink(fresh.links[0]!, "user").event as unknown as Record<string, unknown>, [], [{ suite, secretKey: fresh.identity.master.secretKey }]);
      await both(init, /^E2eeSigchainInvalid:.*"format"|^E2eeBadRequest:\{"what":"event"\}/);
      // What the verifier accepts goes through: the next version with the suite's own key.
      await w.append("ana", await next({ type: "rotate_user_key", userKey: kem(own), keyVersion: 2 }));
      expect((await w.verified("ana")).state.userKeyVersion).toBe(2);
    }
  });
});

// ------------------------------------------------------------------------------------------- round trip

class MockAuthenticator implements WebAuthnCredentials {
  readonly creds = new Map<string, Uint8Array>();
  add(): string {
    const id = base64url(randomBytes(16));
    this.creds.set(id, randomBytes(32));
    return id;
  }
  async get(o: { publicKey: { allowCredentials: { id: Uint8Array }[]; extensions: { prf: { evalByCredential: Record<string, { first: Uint8Array }> } } } }) {
    const id = o.publicKey.allowCredentials.map((c) => base64url(c.id)).find((x) => this.creds.has(x))!;
    const input = o.publicKey.extensions.prf.evalByCredential[id]!.first;
    const first = hmacSha256(this.creds.get(id)!, sha256(concat(new TextEncoder().encode("WebAuthn PRF"), Uint8Array.of(0), input)));
    return { rawId: fromBase64url(id).buffer, getClientExtensionResults: () => ({ prf: { results: { first: first.buffer } } }) };
  }
}

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const x of open.splice(0)) x.close();
});

/**
 * Pairs a new phone with the unlocked laptop over the ephemeral channel (the client's fake server relays it): both
 * sides confirm the same SAS, and the laptop appends the co-signed `add_device` through the app's `appendUserLink`.
 */
async function pairPhone(w: ReturnType<typeof world>, umk: Uint8Array, state: Awaited<ReturnType<ReturnType<typeof world>["verified"]>>["state"]) {
  const def = pairingChannel();
  const relay = new FakeEmberServer({
    ephemeral: {
      authorize: (identity, name) => name.startsWith(PAIRING_CHANNEL_PREFIX) && def.authorize(identity as Identity | null, { name, param: name.slice(PAIRING_CHANNEL_PREFIX.length), shard: "global:main" }),
      payload: (data) => (checkChannelValue(def, "payload", data) ? "invalid_payload" : undefined),
    },
  });
  const client = () => {
    const c = new EmberClient({ url: "https://ember.test", WebSocket: relay.WebSocket, fetch: relay.fetch, connectivity: null, heartbeat: false, defaultShard: "global:main", backoff: { initialMs: 5, maxMs: 10 }, auth: () => "user:ana" });
    open.push(c);
    return c;
  };
  const phone = startPairing({ transport: client(), userId: "ana", suite: "classic", device: { name: "Phone" }, verifiedUser: async () => (await w.verified("ana")).state });
  const laptop = joinPairing({ transport: client(), userId: "ana", qr: phone.qr, umk, state, append: (link) => w.append("ana", link), askIntervalMs: 20 });
  expect(await phone.sas).toEqual(await laptop.sas);
  phone.confirm(true);
  laptop.confirm(true);
  const paired = await phone.result;
  await laptop.result;
  return paired;
}

describe("PR 4 round trip: setup → recovery key → passphrase → passkey PRF → pairing → backup → restore", () => {
  it("one user, two devices, over the real component and the ephemeral channel", async () => {
    const w = world("replicated");
    const runner = fakeRunner();
    const store = new Map<string, unknown>();
    const kv: KeyValueStore = { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v), delete: async (k) => void store.delete(k) };

    // 1. Setup on the laptop: Master Key, Recovery Key (+ kit), passphrase slot, init + add_device, local slot.
    const a = await setupEncryptedAccount({ userId: "ana", now: 1, passphrase: PASSPHRASE, runner, device: { name: "Laptop" } });
    for (const l of a.links) await w.append("ana", l);
    await w.put("ana", a.slots);
    await webLocalSlot({ store: kv }).save({ userId: "ana", umk: a.umk, device: a.device });
    const kit = a.recoveryKit;
    expect(kit.words).toHaveLength(24);

    // 2. The Recovery Key and 3. the passphrase each unlock it from the server's vault, checked against the chain.
    let v = await w.verified("ana");
    const rows = await w.slots("ana");
    expect((await unlockVault({ userId: "ana", rows, unlock: { recoveryKey: a.recoveryKey }, expect: v.state })).umk).toEqual(a.umk);
    expect((await unlockVault({ userId: "ana", rows, unlock: { passphrase: PASSPHRASE }, expect: v.state, runner })).umk).toEqual(a.umk);

    // 4. A passkey (registered through Better Auth's plugin) gets a PRF slot and unlocks.
    const auth = new MockAuthenticator();
    const cred = auth.add();
    await w.put("ana", [await sealPasskeySlot({ userId: "ana", umk: a.umk, credentials: auth, credentialIds: [fromBase64url(cred)], now: 2 })]);
    expect((await unlockWithPasskey({ userId: "ana", rows: await w.slots("ana"), credentials: auth, expect: v.state })).umk).toEqual(a.umk);

    // 5. Pairing a phone over the ephemeral channel; the laptop appends the co-signed add_device to the directory.
    const paired = await pairPhone(w, a.umk, v.state);
    expect(paired.status).toBe("complete");
    expect(paired.umk).toEqual(a.umk);
    v = await w.verified("ana");
    expect([...v.state.devices.values()].map((d) => d.name).sort()).toEqual(["Laptop", "Phone"]);
    // The phone keeps its own local slot (nothing in clear).
    await webLocalSlot({ store: kv, prefix: "phone:" }).save({ userId: "ana", umk: paired.umk, device: paired.device });

    // 6. The phone exports an encrypted backup (Recovery Key), signed by its own device key.
    const doc = { shard: "org:acme", table: "messages", docId: "msg_1" };
    const scopeKey = randomBytes(32);
    const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey }, fields: { subject: "hi", body: "the plan" }, files: ["file_1"] });
    const opened = await openEnvelope({ doc, envelope: env, key: { wkm: "scope-aes-gcm", scopeKey } });
    const file = randomBytes(4000);
    const out: Uint8Array[] = [];
    const bw = await createBackup({ sink: (b) => void out.push(b), key: { recoveryKey: a.recoveryKey }, signer: paired.device.signing, userId: "ana", schemaVersion: "v1", now: 3 });
    await bw.addRows("messages", [{ id: doc.docId, fields: opened.fields, files: opened.files ? [...opened.files] : [] }]);
    await bw.addFile("file_1", file);
    await bw.finish();

    // 7. Restore elsewhere: verified (signature by an active device of the verified chain, hashes, FileIds), then re-sealed.
    const sink = memoryBackupSink();
    const r = await restoreBackup({ source: () => out, key: { recoveryKey: a.recoveryKey }, trust: { user: v.state }, sink });
    expect(r.manifest.counts).toMatchObject({ rows: 1, files: 1 });
    expect(sink.files.get("file_1")!.data).toEqual(file);
    const next = randomBytes(32);
    const sealed = await resealRow(sink.rows.get("messages")![0]!, { shard: "org:acme", table: "messages", scope: "org:acme", epoch: 2, key: { wkm: "scope-aes-gcm", scopeKey: next } });
    const back = await openEnvelope({ doc, envelope: sealed._e2ee, key: { wkm: "scope-aes-gcm", scopeKey: next } });
    expect(back.fields).toEqual({ subject: "hi", body: "the plan" });
    expect(back.files).toEqual(["file_1"]);
    // A backup signed by a revoked or unknown key would be refused: here the phone's key is trusted only via the chain.
    expect(await errorOf(restoreBackup({ source: () => out, key: { recoveryKey: a.recoveryKey }, trust: { keys: [] }, sink: memoryBackupSink() }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "signer" } });
  });
});

describe("PR 4 × PR 9: onboarding and pairing with Key Transparency on", () => {
  it("the IdP-asserted init and a full pairing's co-signed add_device pass the KT hook, are mapped, and the witness admits them", async () => {
    const w = world("replicated", undefined, { batchDelayMs: 1000, idpKeys });
    const { witness, clock } = newWitness({ directoryMode: "replicated" });
    // Onboarding: the IdP asserts the derived Master Identity Key (an app action does it with the env's key).
    const a = await setupEncryptedAccount({
      userId: "ana",
      now: w.t.now(),
      runner: fakeRunner(),
      device: { name: "Laptop" },
      assertion: ({ userId, chainGen, rootKey }) => issueIdpAssertion({ issuer: ISSUER, chain: "user", entity: userId, chainGen, rootKey, exp: w.t.now() + 5 * 60_000, key: signer(idp) }),
    });
    expect(parseSigchainLink(a.links[0]!, "user").event).toMatchObject({ type: "init", assertion: { issuer: ISSUER } });
    for (const l of a.links) await w.append("ana", l);
    // Without the assertion, KT with an IdP refuses the init on append (what the witness would refuse).
    const bare = await setupEncryptedAccount({ userId: "bob", now: w.t.now(), runner: fakeRunner() });
    expect(await code(w.append("bob", bare.links[0]!))).toBe('E2eeBadRequest:{"what":"assertion"}');

    // Pairing: the laptop's append of the co-signed add_device runs the same rules and marks ana pending.
    const v = await w.verified("ana");
    const paired = await pairPhone(w, a.umk, v.state);
    expect(paired.status).toBe("complete");
    await w.t.finishScheduled();
    clock.now = w.t.now();
    for (;;) {
      const sub = (await w.t.query(w.api.kt.submission, { logId: "users", fromSize: (await witness.highest("users"))?.treeSize ?? 0 }, GLOBAL)) as KtSubmission | null;
      if (!sub) break;
      await witness.submit(sub);
    }
    const bundle = (await w.t.query(w.api.kt.userProof, { userId: "ana" }, GLOBAL)) as KtProofBundle;
    const links = (await collectSigchainPages("user", (fromSeq) => w.t.withIdentity({ subject: "ana" }).query(w.api.dir.links, { who: "ana", fromSeq } as never, GLOBAL) as never))!.links;
    const r = await verifyUserWithKt(links, { userId: "ana", verificationMode: "strict" }, { bundle, logId: "users", witness, verificationMode: "strict", idpKeys });
    expect(r.ktStatus).toBe("verified");
    // The head the witness confirmed is the paired add_device (seq 3), and the phone is in the verified chain.
    expect(r.entry.latestSeq).toBe(3);
    expect([...r.state.devices.values()].map((d) => d.name).sort()).toEqual(["Laptop", "Phone"]);
  });
});
