// The app's client side of E2EE, with no DOM and no React: the page (App.tsx), the workerd tests and the Chromium test
// all drive this module. Everything a key touches happens here, on the client; the server only ever receives signed
// public links, keyboxes sealed to public keys, vault slots sealed under keys it never sees, and envelopes.
//
//   const e2ee = createE2ee();                                   // the EmberClient plugin (seal / open)
//   const client = new EmberClient({ url, auth, plugins: [e2ee.plugin] });
//   const me = new SecureSession(client, e2ee, userId);
//   await me.onboard({ passphrase });                            // first device: Master Key, Recovery Key, vault
//   await me.unlock({ passphrase });                             // any later session: the vault, checked against the chain
//   await me.createOrg(orgId);                                   // org sigchain + epoch 1 + policy + keyboxes
//   await me.openOrg(orgId);                                     // verified org, keys from keyboxes, plugin unlocked
//   await client.mutation(api.docs.add, { title, body }, { shard: me.shard }); // sealed by the plugin
import type { EmberClient, FunctionReference } from "@freecorps/ember-client";
import { ClientFiles } from "@freecorps/ember-client/files";
import { e2eeClient, e2eeMeta, type E2eeClient } from "@freecorps/ember-e2ee/client";
import { constantTimeEqual, generateSigningKeyPair, type SignatureSuite } from "@freecorps/ember-e2ee/crypto";
import {
  acceptKeyboxes,
  identityFor,
  inlineScryptRunner,
  loadIdentity,
  memberKeyEvent,
  setupEncryptedAccount,
  unlockVault,
  zeroizeDevice,
  zeroizeIdentity,
  type DeviceSecrets,
  type RecoveryKit,
  type ScryptRunner,
  type ServedKeybox,
  type UnlockedIdentity,
  type VaultSlotRow,
} from "@freecorps/ember-e2ee/custody";
import { fetchFileRange, openFileBytes, uploadEncryptedFile, type E2eeFileRef } from "@freecorps/ember-e2ee/files";
import { openSharedItem, type SignedGrant } from "@freecorps/ember-e2ee/grants";
import { kemForSuite, newScopeSecret, scopePublicKey, sealForMembers, type KeyboxRow } from "@freecorps/ember-e2ee/keys";
import { joinPairing, startPairing } from "@freecorps/ember-e2ee/pairing";
import { hybridSearch, queryPages, searchIndexer, type FtsPort } from "@freecorps/ember-e2ee/search";
import {
  collectSigchainPages,
  linkRef,
  nextPosition,
  signLink,
  verifyOrgSigchain,
  verifyUserSigchain,
  type LinkSigner,
  type OrgEvent,
  type SigchainPage,
  type SigchainPin,
  type SignedLink,
  type UserChainState,
  type VerifiedOrgChain,
} from "@freecorps/ember-e2ee/sigchain";
import { openInboundMessage, type OpenedInbound } from "@freecorps/ember-email/e2ee";
import { api } from "../../ember/_generated/api";
import { e2eeManifest } from "../../ember/_generated/e2ee";
import type { Id, PlainDoc } from "../../ember/_generated/dataModel";

/** The plugin for this app's schema (`ember/_generated/e2ee`): one per page, passed to `new EmberClient({ plugins })`. */
export const createE2ee = (o: { now?: () => number } = {}): E2eeClient => e2eeClient({ manifest: e2eeManifest, ...o });

/** `userChain` of a user who never set up encryption (the directory has no chain): the one case "set up" is offered for. */
export class NoEncryptedAccount extends Error {
  readonly code = "NoEncryptedAccount";
}

/** Verified org chains whose weakening policy change the user confirmed (`verifyOrg`'s `confirm` returned true). */
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && constantTimeEqual(a, b);
const confirmedChange = new WeakSet<VerifiedOrgChain>();

type PlainArgs<F> = F extends { readonly _e2ee?: { readonly args: infer A } } ? A : never;
/**
 * A `mutation({ e2ee })` reference typed with its arguments IN CLEAR (what the app passes; the plugin seals them and
 * generates the bound `id` when it is absent). The generated `api` types the wire arguments (`_e2ee`).
 */
export const plain = <F extends { readonly _e2ee?: unknown; readonly _returnType: unknown }>(ref: F) =>
  ref as unknown as FunctionReference<"mutation", "public", Omit<PlainArgs<F>, "id"> & { id?: PlainArgs<F> extends { id: infer I } ? I : never }, F["_returnType"]>;

/**
 * Drops a Recovery Kit that will never be shown (an onboarding locked or failed midway). Its forms are strings, which
 * JavaScript cannot overwrite: the best a page can do is let go of every reference to them.
 */
const dropRecoveryKit = (kit: RecoveryKit): void => {
  kit.words.fill("");
  kit.words.length = 0;
  kit.code = "";
  kit.qr = "";
  kit.fingerprint = "";
};

/** The modules the org's signed policy names (`set_policy`): a table's module is its name. */
export type PolicyModules = "all" | string[];

/** The documents as the app sees them (decrypted by the plugin; `ember/_generated/dataModel`). */
export type Doc = PlainDoc<"docs">;
export type Note = PlainDoc<"notes">;
/** An encrypted file's reference (its File DEK included): a field of a `docs` document. */
export type FileRef = NonNullable<Doc["file"]>;

/** Pins are public (a head and a key id): kept wherever the app likes (the page: localStorage). */
export type PinStore = { get(key: string): SigchainPin | undefined; set(key: string, pin: SigchainPin): void };
export const memoryPins = (): PinStore => {
  const m = new Map<string, SigchainPin>();
  return { get: (k) => m.get(k), set: (k, p) => void m.set(k, p) };
};

/**
 * One signed-in user's E2EE session on one device. Holds the unlocked identity in memory only (`lock()` zeroizes it
 * and the plugin's keys); every chain it trusts is verified here, against its pins.
 */
export class SecureSession {
  identity: UnlockedIdentity | null = null;
  device: DeviceSecrets | null = null;
  /** The User Master Key (pairing hands it to a new device). */
  umk: Uint8Array | null = null;
  org: VerifiedOrgChain | null = null;
  orgId: string | null = null;

  constructor(
    readonly client: EmberClient,
    readonly e2ee: E2eeClient,
    readonly userId: string,
    readonly o: { runner?: ScryptRunner; pins?: PinStore; scrypt?: { N?: number } } = {},
  ) {
    this.pins = o.pins ?? memoryPins();
  }
  private readonly pins: PinStore;
  /** How many times `lock()` ran: an `openOrg`/`createOrg` that spans one installs nothing and fails. */
  private locks = 0;

  /** Throws once a `lock()` ran since `gen` was read (`this.locks` then). */
  private live(gen: number): void {
    if (gen !== this.locks) throw new Error("locked");
  }

  private get runner(): ScryptRunner {
    return this.o.runner ?? inlineScryptRunner;
  }

  /** The org's shard (`org:<organizationId>`), where its documents, chain and keyboxes live. */
  get shard(): `org:${string}` {
    if (!this.orgId) throw new Error("no org open");
    return `org:${this.orgId}` as const;
  }

  /** The Master Identity Key as a link signer (org links, grants). */
  get signer(): LinkSigner {
    const id = this.need();
    return { suite: id.master.suite, secretKey: id.master.secretKey };
  }

  private need(): UnlockedIdentity {
    if (!this.identity) throw new Error("locked");
    return this.identity;
  }

  /** The org opened on this session (`openOrg`), or a clear error: none opened yet, or locked since. */
  private needOrg(): VerifiedOrgChain {
    if (!this.org) throw new Error(this.identity ? "no org open" : "locked");
    return this.org;
  }

  // ---------------------------------------------------------------------------------------------- user and custody

  /** A user's chain as the directory serves it, verified (tofu-alert) against this device's pin for it. */
  async userChain(userId: string): Promise<{ state: UserChainState; firstContact: boolean }> {
    const page = await collectSigchainPages("user", (fromSeq) => this.client.query(api.e2ee.userLinks, { userId, fromSeq }) as Promise<SigchainPage | null>);
    if (!page) throw new NoEncryptedAccount(`no encrypted account for ${userId}`);
    const pin = this.pins.get(`user:${userId}`);
    const v = verifyUserSigchain(page.links, { userId, verificationMode: "tofu-alert", ...(pin ? { pin } : {}) });
    this.pins.set(`user:${userId}`, v.pin);
    return { state: v.state, firstContact: v.firstContact };
  }

  /**
   * First device: the User Master Key, a mandatory Recovery Key (shown once, as a kit) and a passphrase slot; the
   * chain's `init` and this device's `add_device`. Nothing secret leaves the device in clear.
   */
  async onboard(o: { passphrase: string; suite?: SignatureSuite; deviceName?: string }): Promise<{ recoveryKit: RecoveryKit; recoveryKey: Uint8Array }> {
    // A `lock()` while this runs: nothing is adopted, and every secret made here is zeroized (the Master Key, the
    // identity, the device's keys, the Recovery Key and its kit), as on any failure. Once the chain's links start
    // going out, the vault slots go too, locked or not (as `createOrg` finishes publishing the creator's keybox): a
    // chain without its slots would be an account no passphrase nor Recovery Key could ever unlock.
    const gen = this.locks;
    const a = await setupEncryptedAccount({
      userId: this.userId,
      now: Date.now(),
      passphrase: o.passphrase,
      runner: this.runner,
      ...(this.o.scrypt ? { scrypt: this.o.scrypt } : {}),
      ...(o.suite ? { suite: o.suite } : {}),
      device: { name: o.deviceName ?? "This device" },
    });
    const discard = () => {
      a.umk.fill(0);
      a.recoveryKey.fill(0);
      dropRecoveryKit(a.recoveryKit);
      zeroizeIdentity(a.identity);
      zeroizeDevice(a.device);
    };
    try {
      // Locked while the account was made (scrypt takes a while): nothing went out yet.
      this.live(gen);
      for (const link of a.links) await this.client.mutation(api.e2ee.appendUserLink, { link });
      await this.client.mutation(api.e2ee.putVaultSlots, { slots: a.slots });
      this.live(gen);
      // The pin of our own chain, from what the directory serves (it must be what we just appended).
      await this.userChain(this.userId);
      this.live(gen);
    } catch (e) {
      discard();
      throw e;
    }
    this.adopt(a.umk, a.identity, a.device);
    return { recoveryKit: a.recoveryKit, recoveryKey: a.recoveryKey };
  }

  /** Any later session: a vault slot opened with the passphrase or the Recovery Key, checked against the VERIFIED chain. */
  async unlock(o: { passphrase: string } | { recoveryKey: Uint8Array }): Promise<void> {
    const gen = this.locks;
    const chain = await this.userChain(this.userId);
    this.live(gen);
    const rows = (await this.client.query(api.e2ee.vaultSlots, {})) as VaultSlotRow[];
    this.live(gen);
    const { umk } = await unlockVault({ userId: this.userId, rows, unlock: o, expect: chain.state, runner: this.runner });
    try {
      // Locked while the vault was opened (scrypt takes a while): the Master Key never lands in this session.
      this.live(gen);
      this.adoptUmk(umk, chain.state);
    } catch (e) {
      umk.fill(0);
      throw e;
    }
  }

  /** A Master Key from pairing (or a local slot): adopted only if it derives the chain's current keys. */
  adoptUmk(umk: Uint8Array, state: UserChainState, device?: DeviceSecrets): void {
    const id = identityFor(umk, state);
    if (!id) throw new Error("this Master Key is not the one the chain signed");
    this.adopt(umk, id, device ?? null);
  }

  /** Installs an identity; the one it replaces (another unlock, a pairing) is zeroized first, never left in memory. */
  private adopt(umk: Uint8Array, id: UnlockedIdentity, device: DeviceSecrets | null): void {
    if (this.umk && this.umk !== umk) this.umk.fill(0);
    if (this.identity && this.identity !== id) zeroizeIdentity(this.identity);
    if (this.device && this.device !== device) zeroizeDevice(this.device);
    this.umk = umk;
    this.identity = id;
    this.device = device;
    loadIdentity(this.e2ee.keyring, id);
  }

  /** Locks everything: the plugin's keys and decrypted cache, the identity, the device's secret keys, the Master Key. */
  lock(): void {
    this.locks++;
    this.e2ee.lock();
    zeroizeIdentity(this.identity);
    zeroizeDevice(this.device);
    this.umk?.fill(0);
    this.identity = null;
    this.device = null;
    this.umk = null;
    this.org = null;
    // No org open any more: `shard` throws instead of naming one the session cannot read.
    this.orgId = null;
  }

  // ---------------------------------------------------------------------------------------------- the org

  private async orgLinks(orgId: string): Promise<SignedLink[]> {
    const shard = `org:${orgId}` as const;
    const page = await collectSigchainPages("org", (fromSeq) => this.client.query(api.e2ee.orgLinks, { fromSeq }, { shard }) as Promise<SigchainPage | null>);
    return page?.links ?? [];
  }

  /**
   * The org's chain verified against this device's pin. First contact (no pin) needs an anchor: the org root key id
   * learned out of band (`expectRootKeyId`: an invite link, a QR code), which the org's server cannot pick, or the
   * creator (`creatorUserId`), whose Master Identity Key from their verified user chain must be the one `org_init`
   * names. The creator is only as good as where its id came from: the page takes it from the server's Better Auth
   * owner, so that path is trust on first use (a server that names a user it controls, with a chain of its own, gets
   * its chain pinned); only the invite link is an anchor the server cannot pick. Without either it throws. A signed
   * WEAKENING policy change is accepted only when `confirm` says so (a UI asks the user); without it the pinned,
   * stricter policy stays in force.
   */
  async verifyOrg(orgId: string, o: { creatorUserId?: string; expectRootKeyId?: Uint8Array; confirm?: (c: NonNullable<VerifiedOrgChain["policyChange"]>) => boolean | Promise<boolean> } = {}): Promise<VerifiedOrgChain> {
    const links = await this.orgLinks(orgId);
    const pin = this.pins.get(`org:${orgId}`);
    if (!pin && !o.creatorUserId && !o.expectRootKeyId) throw new Error(`first contact with org ${orgId}: pass expectRootKeyId (the invite link's root key id) or creatorUserId`);
    const creator = !pin && o.creatorUserId ? (await this.userChain(o.creatorUserId)).state.masterKey : undefined;
    let v = verifyOrgSigchain(links, {
      orgId,
      ...(pin ? { pin } : {}),
      ...(creator ? { creatorMasterKey: { suite: creator.suite, publicKey: creator.publicKey } } : {}),
      ...(!pin && o.expectRootKeyId ? { expectRootKeyId: o.expectRootKeyId } : {}),
    });
    let confirmed = false;
    if (v.status === "policyChanged" && v.policyChange && (await o.confirm?.(v.policyChange)) === true) {
      const c = v.policyChange;
      v = verifyOrgSigchain(links, { orgId, pin: v.pin, acceptPolicyChange: { chainGen: c.chainGen, seq: c.seq, hash: c.hash } });
      confirmed = true;
    }
    this.pins.set(`org:${orgId}`, v.pin);
    if (confirmed) confirmedChange.add(v);
    return v;
  }

  /** Signs and appends one org link at the verified head (an admin's Master Identity Key). */
  async appendOrg(orgId: string, event: OrgEvent, extra: LinkSigner[] = []): Promise<void> {
    const gen = this.locks;
    const head = this.org?.state.orgId === orgId ? this.org.state : (await this.verifyOrg(orgId)).state;
    this.live(gen);
    const at = nextPosition({ chainGen: head.chainGen, seq: head.seq, hash: head.head });
    const link = signLink({ chain: "org", entity: orgId, chainGen: at.chainGen, seq: at.seq, prevHash: at.prevHash, time: Date.now(), event, signers: [...extra, this.signer] });
    await this.client.mutation(api.e2ee.appendOrgLink, { link }, { shard: `org:${orgId}` as const });
    this.live(gen);
    const v = await this.verifyOrg(orgId);
    // Locked meanwhile: the verified org is not re-installed on a locked session.
    this.live(gen);
    this.org = v;
  }

  /**
   * Creates the org's chain (the Better Auth organization must exist, with this user as its owner): `org_init`
   * co-signed by a fresh org root key and the creator, the creator's member key, the org scope's epoch 1 and the
   * signed policy, all built and VERIFIED here, and the epoch's keybox for the creator sealed here against that
   * verified chain; then ONE call (`e2ee.bootstrapOrg`) stores the four links and the keybox in one transaction of the
   * org's shard: either all of it is there or none of it. If the bootstrap was not stored, retry `createOrg`. If
   * it committed but the response was lost, unlock and call `openOrg(orgId, { creatorUserId })` with the creator's
   * user ID. Retrying `createOrg` in that case fails with `E2eeConflict`. The chain is then read back and verified against the creator before anything is installed. Returns the org's root key
   * id (share it out of band: members verify the org on first contact with it, `openOrg(orgId, { expectRootKeyId })`).
   * A `lock()` while this runs installs nothing on this device and fails with "locked" (once stored, the org exists:
   * `openOrg` after an unlock opens its keybox). The epoch's secret and the root's secret key are zeroized whatever
   * happens.
   */
  async createOrg(orgId: string, o: { suite?: SignatureSuite; modules?: PolicyModules } = {}): Promise<Uint8Array> {
    const suite = o.suite ?? "classic";
    const gen = this.locks;
    const me = await this.userChain(this.userId);
    this.live(gen);
    const id = this.need();
    const root = generateSigningKeyPair(suite);
    const secret = newScopeSecret();
    try {
      const links: SignedLink[] = [];
      const sign = (event: OrgEvent, signers: LinkSigner[]) => {
        const prev = links.at(-1);
        const at = nextPosition(prev ? linkRef(prev, "org") : null);
        links.push(signLink({ chain: "org", entity: orgId, chainGen: at.chainGen, seq: at.seq, prevHash: at.prevHash, time: Date.now(), event, signers }));
      };
      sign({ type: "org_init", orgId, orgRootKey: { suite, publicKey: root.publicKey }, creatorUserId: this.userId, creatorMasterKey: { suite: id.master.suite, publicKey: id.master.publicKey } }, [{ suite, secretKey: root.secretKey }, this.signer]);
      sign(memberKeyEvent(me, 1), [this.signer]);
      const scope = `org:${orgId}` as const;
      const kem = kemForSuite(suite);
      sign({ type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, kem, { orgId, chainGen: 1, scope, epoch: 1 }) }, [this.signer]);
      sign({ type: "set_policy", enabled: true, modules: o.modules ?? "all", suite, verificationMode: "tofu-alert", adminRecovery: false }, [this.signer]);
      root.secretKey.fill(0);
      // Verified here first (what the server will be asked to store), and the keybox sealed against THAT chain.
      const local = verifyOrgSigchain(links, { orgId, creatorMasterKey: { suite: id.master.suite, publicKey: id.master.publicKey } });
      const boxes: KeyboxRow[] = await sealForMembers(local, { scope, epoch: 1, secret });
      this.live(gen);
      await this.client.mutation(api.e2ee.bootstrapOrg, { links, boxes }, { shard: scope });
      // Stored (atomically). Read back and verified against the creator; the same head as what was built here.
      const v = await this.verifyOrg(orgId, { creatorUserId: this.userId });
      if (v.state.seq !== local.state.seq || !sameBytes(v.state.head, local.state.head)) throw new Error(`org ${orgId}: the server's chain is not the one created here`);
      // Locked meanwhile: nothing is installed on this device (the org exists; `openOrg` after an unlock opens it).
      this.live(gen);
      this.org = v;
      this.e2ee.keyring.addScope({ orgId, chainGen: 1, scope, epoch: 1 }, secret, kem);
      return new Uint8Array(v.pin.rootKeyId);
    } finally {
      secret.fill(0);
      root.secretKey.fill(0);
    }
  }

  /**
   * Seals a scope secret for the members of the VERIFIED org (all, or `userIds`) and publishes the keyboxes: `org`
   * when given (a chain the caller just verified), else the open org or a fresh verification.
   */
  async publish(orgId: string, o: { scope: string; epoch: number; secret: Uint8Array; userIds?: string[]; org?: VerifiedOrgChain }): Promise<number> {
    const org = o.org ?? (this.org?.state.orgId === orgId ? this.org : await this.verifyOrg(orgId));
    const boxes: KeyboxRow[] = await sealForMembers(org, { scope: o.scope, epoch: o.epoch, secret: o.secret, ...(o.userIds ? { userIds: o.userIds } : {}) });
    return (await this.client.mutation(api.e2ee.publishKeyboxes, { boxes }, { shard: `org:${orgId}` as const })) as number;
  }

  /**
   * Adds a Better Auth member's keys to the org's chain (`add_member_key`, from THEIR verified user chain) and, unless
   * `keys: false`, seals the org scope's current epoch for them. With `keys: false` they are a "guest": in the chain
   * (grants can target them) but holding no scope key, so they read only what is shared with them.
   */
  async addMember(orgId: string, userId: string, o: { keys?: boolean } = {}): Promise<void> {
    const gen = this.locks;
    const them = await this.userChain(userId);
    this.live(gen);
    const org = this.org?.state.orgId === orgId ? this.org : await this.verifyOrg(orgId);
    this.live(gen);
    await this.appendOrg(orgId, memberKeyEvent(them, (org.state.members.get(userId)?.keyVersion ?? 0) + 1));
    this.live(gen);
    if (o.keys === false) return;
    const scope = `org:${orgId}` as const;
    const verified = this.needOrg();
    const epoch = verified.state.scopes.get(scope)?.epoch;
    if (epoch === undefined) throw new Error("the verified org has no key of the org scope");
    const secret = this.e2ee.keyring.scopeSecret({ orgId, chainGen: verified.state.chainGen, scope, epoch });
    if (!secret) throw new Error("this device holds no key of the org scope");
    try {
      await this.publish(orgId, { scope, epoch, secret, userIds: [userId] });
      this.live(gen);
    } finally {
      // `scopeSecret` hands out a copy (the keyring keeps its own): this one is never left in memory.
      secret.fill(0);
    }
  }

  /** The signed policy (`set_policy`): which modules are encrypted. Strengthening needs no confirmation by members. */
  async setPolicy(orgId: string, modules: PolicyModules): Promise<void> {
    const org = this.org?.state.orgId === orgId ? this.org : await this.verifyOrg(orgId);
    await this.appendOrg(orgId, { type: "set_policy", enabled: true, modules, suite: org.effectivePolicy.suite, verificationMode: "tofu-alert", adminRecovery: false });
  }

  /**
   * Opens an org on this device: the chain verified (pin, or first contact cross-checked with the creator), this
   * user's keyboxes opened against the keys the chain signed, and the plugin unlocked for it.
   */
  async openOrg(orgId: string, o: { creatorUserId?: string; expectRootKeyId?: Uint8Array; confirm?: (c: NonNullable<VerifiedOrgChain["policyChange"]>) => boolean | Promise<boolean> } = {}): Promise<VerifiedOrgChain> {
    const id = this.need();
    // A `lock()` while this runs: checked after every await, nothing is installed nor unlocked.
    const gen = this.locks;
    const org = await this.verifyOrg(orgId, o);
    this.live(gen);
    const boxes: ServedKeybox[] = [];
    let after: unknown;
    do {
      const page = (await this.client.query(api.e2ee.myKeyboxes, after ? { after } : {}, { shard: `org:${orgId}` as const })) as { boxes: ServedKeybox[]; next: unknown };
      this.live(gen);
      boxes.push(...page.boxes);
      after = page.next;
    } while (after);
    try {
      await acceptKeyboxes(org, { userId: this.userId, userKey: id.userKey, boxes, keyring: this.e2ee.keyring });
      this.live(gen);
    } catch (e) {
      // Locked during the last keybox open: the scope keys it put in the keyring (after the lock cleared it) go again.
      if (gen !== this.locks) this.e2ee.lock();
      throw e;
    }
    this.org = org;
    this.orgId = orgId;
    this.e2ee.unlock({ userId: this.userId, org });
    return org;
  }

  /**
   * The verified org again (after a policy change, a rotation): the plugin enforces the new view. A weakening reaches
   * the plugin as confirmed only when `confirm` returned true for it (a refusal keeps the pinned, stricter policy).
   */
  async refreshOrg(o: { confirm?: (c: NonNullable<VerifiedOrgChain["policyChange"]>) => boolean | Promise<boolean> } = {}): Promise<VerifiedOrgChain> {
    const gen = this.locks;
    const orgId = this.needOrg().state.orgId;
    const org = await this.verifyOrg(orgId, o);
    // Locked meanwhile: the plugin stays locked, no org re-installed.
    this.live(gen);
    this.org = org;
    this.e2ee.setOrg(org, { confirmed: confirmedChange.has(org) });
    return org;
  }

  /**
   * Waits until the org's Better Auth rows reached its shard (replicated from the Auth DO, a few ms to seconds after
   * the organization is created or the member joins): until then the shard does not know the caller is a member.
   */
  async waitForOrg(orgId: string, timeoutMs = 20_000): Promise<void> {
    for (const end = Date.now() + timeoutMs; ; ) {
      try {
        await this.client.query(api.e2ee.orgLinks, {}, { shard: `org:${orgId}` as const });
        return;
      } catch (e) {
        if ((e as { code?: string }).code !== "E2eeForbidden" || Date.now() > end) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  // ---------------------------------------------------------------------------------------------- search

  /**
   * Complete search over the MIXED notes of a folder: the server's FTS5 finds the notes in clear, the local index
   * (`fts`: sqlite-wasm `:memory:` in a Worker, `memoryFtsWorker`) every note this device can read, encrypted ones
   * included; `hybridSearch` merges them (dedup by id, RRF), re-checks every server hit against the query and builds
   * the snippets locally. `lock()` purges the local index.
   */
  notesSearch(fts: FtsPort, folder: string) {
    const indexer = searchIndexer({ e2ee: this.e2ee, fts, table: "notes", searchField: "text", filterFields: ["folder"] });
    const shard = this.shard;
    const search = hybridSearch({ indexer, server: (q) => this.client.query(api.notes.search, { text: q.text, folder, limit: q.limit }, { shard }) as Promise<readonly unknown[]> });
    return {
      indexer,
      /** Stops indexing (the lock listener goes) and closes the port (its Worker terminated). */
      close: () => {
        indexer.dispose();
        fts.close?.();
      },
      /** The whole folder, newest first, decrypted page by page into the local index. */
      backfill: () => indexer.backfill(queryPages(this.client as never, api.notes.page, { folder }, { shard })),
      search: (text: string) => search.search(text, { filters: { folder } }),
    };
  }

  // ---------------------------------------------------------------------------------------------- files

  /** Seals a file on this device (fresh File DEK, 1 MiB chunks) and uploads the opaque bytes; returns its reference. */
  async uploadFile(data: Blob | Uint8Array | ReadableStream<Uint8Array>, o: { name?: string; type?: string; size?: number; fetch?: typeof fetch } = {}): Promise<FileRef> {
    const files = new ClientFiles(this.client);
    const target = { mutation: this.client.mutation.bind(this.client) as never, files: { url: (p: string) => files.url(p), upload: (d: Uint8Array | Blob, opts?: Record<string, unknown>) => files.upload(d, opts as never) as never } };
    return (await uploadEncryptedFile(target, data as never, { mutation: api.docs.generateUploadUrl, shard: this.shard, ...o })) as FileRef;
  }

  /** The whole file (every chunk and the object's SHA-256 checked). */
  async readFile(ref: FileRef, o: { fetch?: typeof fetch } = {}): Promise<Uint8Array> {
    const url = new ClientFiles(this.client).url((await this.client.query(api.docs.fileUrl, { id: ref.id }, { shard: this.shard })) as string);
    const res = await (o.fetch ?? fetch)(url);
    return openFileBytes(new Uint8Array(await res.arrayBuffer()), ref as E2eeFileRef);
  }

  /** A byte range: only the chunks it covers are fetched and opened. */
  async readRange(ref: FileRef, start: number, end: number, o: { fetch?: typeof fetch } = {}): Promise<Uint8Array> {
    const url = new ClientFiles(this.client).url((await this.client.query(api.docs.fileUrl, { id: ref.id }, { shard: this.shard })) as string);
    return fetchFileRange(url, ref as E2eeFileRef, start, end, o.fetch ? { fetch: o.fetch } : {});
  }

  // ---------------------------------------------------------------------------------------------- sharing

  /**
   * O(1) sharing: the document's DEK unwrapped here from its `wk`, wrapped for one member and signed; ONE grant row on
   * the server. Nothing is re-encrypted, no file re-uploaded (the file's key is inside the document).
   */
  async share(doc: Doc, toUserId: string): Promise<string> {
    const m = this.needOrg().state.members.get(toUserId);
    if (!m) throw new Error(`${toUserId} is not a member of the verified org`);
    const g = await this.e2ee.share(doc, { to: { kind: "user", userId: toUserId, keyVersion: m.keyVersion, userKey: m.userKey }, signer: this.signer });
    await this.client.mutation(api.e2ee.share, { docId: doc._id, grant: g.grant }, { shard: this.shard });
    return g.gid;
  }

  /** The grantee's side: the document through the grant made for them (`provenance: "grant"`). */
  async openShared(docId: Id<"docs">, grantorUserId: string): Promise<Doc> {
    const id = this.need();
    const org = this.needOrg();
    const mine = org.state.members.get(this.userId);
    if (!mine) throw new Error("you are not a member of the verified org");
    const item = { shard: this.shard, table: "docs", docId };
    const grantor = (await this.userChain(grantorUserId)).state;
    const fetchItem = async () => {
      const r = (await this.client.query(api.e2ee.sharedDoc, { docId, target: `user:${this.userId}` }, { shard: this.shard })) as { envelope: unknown; grants: SignedGrant[] } | null;
      if (!r || !r.grants[0]) throw new Error("not shared with you");
      return { doc: item, envelope: r.envelope as never, grant: r.grants[0] };
    };
    const opened = await openSharedItem<Pick<Doc, "title" | "body" | "file">>({
      item,
      fetch: fetchItem,
      grantor,
      key: { kind: "user", userId: this.userId, keyVersion: mine.keyVersion, kem: id.userKey.kem, secretKey: id.userKey.secretKey },
      now: Date.now(),
      verifiedOrg: org,
    });
    return { _id: docId, _creationTime: 0, ...opened.fields };
  }

  // ---------------------------------------------------------------------------------------------- zero-access email

  /**
   * Starts proving the org owns `domain` (admins): returns the DNS TXT record to publish, then `verifyDomain`. Only an
   * address on a domain verified for the org can be connected as a zero-access mailbox.
   */
  async claimDomain(domain: string): Promise<{ name: string; value: string }> {
    const org = this.needOrg();
    return (await this.client.action(api.mail.claimDomain, { orgId: org.state.orgId, domain })) as { name: string; value: string };
  }

  /** Checks the TXT record `claimDomain` asked for (the server resolves it): the domain is the org's from then on. */
  async verifyDomain(domain: string): Promise<void> {
    const org = this.needOrg();
    await this.client.action(api.mail.verifyDomain, { orgId: org.state.orgId, domain });
  }

  /**
   * Connects a mailbox: inbound mail is sealed to the org scope's CURRENT public key, as the VERIFIED chain signed it.
   * The server also checks that key against the org's own chain state, that the address's domain is verified for the
   * org (`claimDomain` / `verifyDomain`), and that the mailbox name is not another org's.
   */
  async connectMailbox(name: string, address: string): Promise<void> {
    const org = this.needOrg();
    const scope = `org:${org.state.orgId}`;
    const s = org.state.scopes.get(scope);
    const k = s?.epochs.get(s.epoch);
    if (!s || !k) throw new Error("the verified org has no public key of the org scope");
    await this.client.action(api.mail.connect, { orgId: org.state.orgId, name, address, epoch: s.epoch, wkm: k.kem === "x-wing" ? "hpke-x25519-mlkem768" : "hpke-x25519", publicKey: k.publicKey });
  }

  /** The mailbox's messages, opened here with the org scope's private key (`provenance: "zero-access"`). */
  async inbox(mailbox: string): Promise<Array<OpenedInbound & { _id: string; from: string; provenance: "zero-access" }>> {
    // Every page of threads (30 per page), newest first.
    type Thread = { messages: Array<{ _id: string; from?: string; sealed?: unknown; raw?: string; attachments?: { file: string }[] }> };
    const threads: Thread[] = [];
    for (let cursor: string | null = null; ; ) {
      const page = (await this.client.action(api.mail.inbox, { mailbox, cursor })) as { threads: Thread[]; isDone: boolean; cursor: string };
      threads.push(...page.threads);
      if (page.isDone) break;
      cursor = page.cursor;
    }
    const org = this.needOrg();
    const key = this.e2ee.keyring.resolver({ orgId: org.state.orgId, chainGen: org.state.chainGen });
    const out = [];
    for (const t of threads) for (const m of t.messages) if (m.sealed) out.push({ _id: m._id, from: m.from ?? "", ...(await openInboundMessage(m, { key, scope: `org:${org.state.orgId}` })) });
    return out;
  }

  // ---------------------------------------------------------------------------------------------- pairing

  /** The NEW device: shows `qr`, compares `sas`, and gets the Master Key once both sides confirmed. */
  startPairing(o: { deviceName: string; suite?: SignatureSuite }) {
    return startPairing({ transport: this.client, userId: this.userId, suite: o.suite ?? "classic", device: { name: o.deviceName }, verifiedUser: async () => (await this.userChain(this.userId)).state });
  }

  /** The UNLOCKED device: scans the new device's QR, compares the SAS, co-signs its `add_device` and appends it. */
  async joinPairing(qr: string, o: { askIntervalMs?: number } = {}) {
    // Only an unlocked device hands its Master Key over.
    const gen = this.locks;
    if (!this.umk) throw new Error("locked");
    const state = (await this.userChain(this.userId)).state;
    // Locked while the chain was read: the Master Key (zeroized by the lock) is not handed to a pairing.
    this.live(gen);
    const umk = this.umk;
    if (!umk) throw new Error("locked");
    return joinPairing({
      transport: this.client,
      userId: this.userId,
      qr: qr as never,
      umk,
      state,
      append: async (link) => {
        await this.client.mutation(api.e2ee.appendUserLink, { link });
        return linkRef(link, "user");
      },
      ...(o.askIntervalMs ? { askIntervalMs: o.askIntervalMs } : {}),
    });
  }
}

/** What a UI shows next to a document: encrypted or not, and how it got here. */
export const badge = (doc: unknown): string => {
  const m = e2eeMeta(doc);
  if (!m?.encrypted) return "in clear";
  return m.mode === "zero-access" ? "zero-access" : `encrypted (${m.provenance})`;
};
