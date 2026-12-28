// CodeRabbit's third round on PR 7 of `ember e2ee migrate`: each finding fixed here as a regression test over the real
// engine (`emberTest`, node:sqlite). Each failed on the code before the fix.
import { makeFunctionReference, makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { envelopeContext, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { createGrant, grantProof, parseGrant, type SignedGrant } from "../../src/grants.ts";
import { E2eeKeyring, newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { collectLegacyProofs, LEGACY_PROOF_LATER } from "../../src/legacy-import.ts";
import { runClientMigration, type ClientMigrationOptions, type E2eeMigrationStatus, type MigrationMinHead, type TrustedOrgChain } from "../../src/migrations.ts";
import { collectSigchainPages, linkRef, signingKeyId, verifyOrgSigchain, verifyUserSigchain, type SigchainPage, type SignedLink } from "../../src/sigchain.ts";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { sign } from "../../src/crypto/ed25519.ts";
import { append, pub, signer } from "../chains.ts";
import { migrationWorld, nextMicro, ORG, type MigrationWorld } from "./migration-app.ts";

type Note = { _id: string; _e2ee?: E2eeEnvelope };
const kt = (): (() => Promise<KtResult>) => async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;
const get = (w: MigrationWorld, id: string) => w.as("ana").query(w.api.notes.get!, { id } as never, ORG as never) as Promise<Note | null>;
const item = (w: MigrationWorld, docId: string) => w.as("ana").query(w.api.notes.item!, { docId } as never, ORG as never) as Promise<{ envelope: E2eeEnvelope; grants: Array<SignedGrant & { gid: string; target: string }> }>;
const share = (w: MigrationWorld, docId: string, grant: SignedGrant, who = "ana") => w.as(who).mutation(w.api.notes.share!, { docId, grant } as never, ORG as never);
const status = (w: MigrationWorld, direction: string) => w.as("ana").query(w.api.mig("status"), { table: "notes", direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;
const grantor = (w: MigrationWorld) => ({ userId: "ana", signer: signer(w.ana.master) });
const member = (u: MigrationWorld["bob"]) => ({ kind: "user" as const, userId: u.id, keyVersion: 1, userKey: { kem: u.userKey.kem, publicKey: u.userKey.publicKey } });
const headOf = (o: TrustedOrgChain) => ({ chainGen: o.state.chainGen, seq: o.state.seq });
const ORG_LINKS = makeFunctionReference("mig:orgLinks") as never;

async function runner(w: MigrationWorld, direction: ClientMigrationOptions["direction"], extra: Partial<Omit<ClientMigrationOptions, "minHead">> & { minHead?: MigrationMinHead | undefined } = {}) {
  const org = await w.serverOrg();
  const { minHead, ...rest } = extra;
  const head = "minHead" in extra ? minHead : headOf(org);
  return runClientMigration({
    transport: w.transport(),
    module: "mig",
    manifest: w.manifest,
    table: "notes",
    direction,
    shard: "org:acme",
    keyring: w.keyring(),
    org,
    refreshOrg: () => w.serverOrg(),
    ...(head ? { minHead: head } : {}),
    legacy: { signer: signer(w.ana.master), verifyKt: kt(), timeoutMs: 2000, intervalMs: 5 },
    grants: { grantor: grantor(w) },
    ...rest,
  });
}

async function memberDoc(w: MigrationWorld, fields: Record<string, unknown> = { title: "t", body: "b" }) {
  const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
  const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
  const doc = { shard: "org:acme", table: "notes", docId: id };
  const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields });
  await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
  const dek = await unwrapDek(envelopeContext(doc, env), env, k1.key as never);
  return { id, doc, env, dek };
}

/** The org chain's links as the server serves them (the latest generation). */
const servedLinks = async (w: MigrationWorld) => (await collectSigchainPages("org", async (fromSeq) => (await w.as("ana").query(ORG_LINKS, { fromSeq } as never, ORG as never)) as SigchainPage | null))!.links;

describe("CodeRabbit r4733422641: a scope grant follows its scope across an org reset", () => {
  it("grants.rekey moves a scope grant to the scope's current epoch of the new generation; never backward to another epoch", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    await w.rotate();
    await w.rotate();
    // A scope grant at epoch 3 of generation 1.
    const g1 = await w.serverOrg();
    const k3 = w.keyring().scopeKey(w.ref(3))!;
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: { kind: "scope", scope: "org:acme", epoch: 3, scopeKey: k3 }, grantor: grantor(w), now: Date.now(), verifiedOrg: g1 });
    await share(w, d.id, g.grant);
    const rows = async () => (await w.as("ana").query(w.api.notes.grantList!, { docId: d.id } as never, ORG as never)) as { grantsVersion: number; grants: Array<{ gid: string; target: string }> };
    /** One applyOne of a re-seal under `(chainGen, epoch)` whose grant targets `scope:org:acme:<to>`. */
    const reseal = async (keyring: E2eeKeyring, view: TrustedOrgChain, to: number) => {
      const cur = (await get(w, d.id))!._e2ee!;
      const k = keyring.sealKey(view, "org:acme")!;
      const envelope = await sealEnvelope({ doc: d.doc, scope: "org:acme", epoch: k.epoch, key: k.key, fields: { title: "t", body: "b" } });
      const dek = await unwrapDek(envelopeContext(d.doc, envelope), envelope, k.key as never);
      const scopeKey = keyring.scopeKey({ orgId: "acme", chainGen: view.state.chainGen, scope: "org:acme", epoch: to })!;
      const made = await createGrant({ gid: g.gid, org: "acme", item: d.doc, kc: envelope.kc, dek, to: { kind: "scope", scope: "org:acme", epoch: to, scopeKey }, grantor: grantor(w), now: Date.now(), verifiedOrg: view });
      const item = { id: d.id, readKc: cur.kc, envelope, grants: { readGrantsVersion: (await rows()).grantsVersion, replace: [made.grant] } };
      return ((await w.as("ana").mutation(w.api.mig("applyOne"), { table: "notes", direction: "rekey", item } as never, ORG as never)) as { result: string }).result;
    };
    // Within generation 1: back from epoch 3 to epoch 2 (not the current one) is refused.
    await expect(reseal(w.keyring(), g1, 2)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "target" } });
    // The reset: generation 2 restarts org:acme at epoch 1.
    const last = (await servedLinks(w)).at(-1) as SignedLink;
    const root2 = generateSigningKeyPair("classic");
    const gen2: SignedLink[] = [];
    append(gen2, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ana", creatorMasterKey: pub(w.ana.master), replaces: linkRef(last, "org"), approvers: [] }, [signer(root2), signer(w.ana.master)], { chainGen: 2, seq: 1, prevHash: null });
    const s2 = newScopeSecret();
    const ref2 = { orgId: "acme", chainGen: 2, scope: "org:acme", epoch: 1 };
    append(gen2, "org", "acme", { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(s2, "x25519", ref2) }, [signer(w.ana.master)]);
    for (const l of gen2) await w.as("ana").mutation(makeFunctionReference("chain:appendOrg") as never, { link: l } as never, ORG as never);
    const view2 = verifyOrgSigchain(await servedLinks(w), { orgId: "acme", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "out-of-band" } }) as TrustedOrgChain;
    expect(view2.state.chainGen).toBe(2);
    const kr2 = w.keyring();
    kr2.addScope(ref2, s2, "x25519");
    // 3 -> 1 across the reset: the scope's current epoch of the new generation, accepted (the row's target moves).
    expect(await reseal(kr2, view2, 1)).toBe("ok");
    expect((await rows()).grants.map((r) => [r.gid, r.target])).toEqual([[g.gid, "scope:org:acme:1"]]);
    expect(parseGrant((await item(w, d.id)).grants[0]!).target).toEqual({ kind: "scope", scope: "org:acme", epoch: 1 });
  });
});

const insert = (w: MigrationWorld, doc: Record<string, unknown>) => w.as("ana").mutation(w.api.notes.insert!, { doc } as never, ORG as never) as Promise<string>;
const CLEAR_NOTES = { type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never;
const ENCRYPT_ALL = { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never;

describe("CodeRabbit r4733422618: --revoke acts on every document, current-epoch ones included", () => {
  it("a revocation without `all` is refused before anything is written; with it, a current-epoch document drops the grant", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const toCy = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.cy), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, toCy.grant);
    // No rotation: the document is already under the current epoch, so a plain rekey would skip it (and keep cy's grant).
    await expect(runner(w, "rekey", { grants: { grantor: grantor(w), revoke: ["user:cy"] } })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "direction" } });
    expect(await status(w, "rekey")).toBeNull();
    for (const direction of ["upgrade-pq", "reshape-fields", "reseal-scope"] as const) await expect(runner(w, direction, { grants: { grantor: grantor(w), revoke: [toCy.gid] } })).rejects.toMatchObject({ data: { reason: "direction" } });
    expect((await item(w, d.id)).grants.map((g) => g.gid)).toEqual([toCy.gid]);
    expect(await runner(w, "rekey", { all: true, grants: { grantor: grantor(w), revoke: ["user:cy"] } })).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, d.id)).grants).toEqual([]);
  });
});

describe("CodeRabbit r4733422637: legacy proofs are asked in pages of 256, the first call too", () => {
  it("257 imports: no call asks about more than 256 (the component refuses more), in order, retries paged as well", async () => {
    const imports = Array.from({ length: 600 }, (_, i) => i);
    const asked: number[][] = [];
    let round = 0;
    const ask = async (sub: readonly number[]) => {
      if (sub.length > 256) throw new Error("seqs");
      asked.push([...sub]);
      // The first round defers every odd import: the retries are paged too.
      return sub.map((x) => (round === 0 && x % 2 ? LEGACY_PROOF_LATER : `p${x}`));
    };
    const first = await collectLegacyProofs(imports.slice(0, 257), async (sub) => {
      if (sub.length > 256) throw new Error("seqs");
      return sub.map((x) => `p${x}`);
    });
    expect(first).toEqual(imports.slice(0, 257).map((x) => `p${x}`));
    const out = await collectLegacyProofs(imports, async (sub) => {
      const r = await ask(sub);
      if (asked.flat().length >= imports.length) round = 1;
      return r;
    });
    expect(out).toEqual(imports.map((x) => `p${x}`));
    expect(asked.every((p) => p.length <= 256)).toBe(true);
    expect(asked.slice(0, 3).flat()).toEqual(imports);
    expect(asked.slice(3).flat()).toEqual(imports.filter((x) => x % 2));
  });
});

describe("CodeRabbit r4733422643: the org head is checked again when the batch is written", () => {
  it("a set_policy appended between the runner's verification and its write: nothing in clear, the run stops on the policy", async () => {
    const w = await migrationWorld();
    for (let i = 0; i < 2; i++) await insert(w, { title: `t${i}`, body: "b" });
    await runner(w, "encrypt");
    await w.appendOrg(CLEAR_NOTES);
    const base = w.transport();
    let raced = false;
    const racing = {
      ...base,
      mutation: async (fn: string, a: Record<string, unknown>) => {
        // The admin encrypts `notes` again right after the runner judged the batch (its policy allowed clear).
        if (fn === "mig:apply" && (a.items as unknown[]).length && !raced) {
          raced = true;
          await w.appendOrg(ENCRYPT_ALL);
        }
        return base.mutation(fn, a);
      },
    };
    await expect(runner(w, "decrypt", { transport: racing })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "policy" } });
    expect(raced).toBe(true);
    const docs = (await w.as("ana").query(w.api.notes.all!, {} as never, ORG as never)) as Note[];
    expect(docs.length).toBe(2);
    expect(docs.every((n) => n._e2ee)).toBe(true);
    // The batch was read again (a conflict), never written; the job names the policy.
    expect(await status(w, "decrypt")).toMatchObject({ changed: 0, state: "failed", lastError: "E2eeMigrationFailed: policy" });
  });

  it("an `apply` with another head (or none) writes nothing of the batch", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    await w.rotate();
    const base = w.transport();
    const shifted = { ...base, mutation: (fn: string, a: Record<string, unknown>) => base.mutation(fn, fn === "mig:apply" && (a.items as unknown[]).length ? { ...a, head: { ...(a.head as object), seq: (a.head as { seq: number }).seq - 1 } } : a) };
    const st = await runner(w, "rekey", { transport: shifted });
    expect(st).toMatchObject({ state: "failed", changed: 0 });
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
    const headless = { ...base, mutation: (fn: string, a: Record<string, unknown>) => base.mutation(fn, fn === "mig:apply" ? (({ head: _h, ...rest }) => rest)(a) : a) };
    expect(await runner(w, "rekey", { transport: headless, restart: true })).toMatchObject({ changed: 0 });
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
    // The honest runner writes it.
    expect(await runner(w, "rekey", { restart: true })).toMatchObject({ state: "done", changed: 1 });
  });
});

describe("CodeRabbit r4733422646: the Key Transparency deadline bounds every refresh", () => {
  it("a refresh that never settles, or settles past the deadline, fails the wait (kt); a complete view goes at once", async () => {
    const w = await migrationWorld();
    await memberDoc(w);
    await w.rotate();
    const org = await w.serverOrg();
    const pending: TrustedOrgChain = { ...org, ktStatus: "verified", pendingLinks: 1 };
    const legacy = { signer: signer(w.ana.master), verifyKt: kt(), timeoutMs: 100, intervalMs: 5 };
    const at = Date.now();
    await expect(runner(w, "rekey", { org: pending, refreshOrg: () => new Promise<TrustedOrgChain>(() => {}), legacy })).rejects.toMatchObject({ data: { reason: "kt" } });
    const late = () => new Promise<TrustedOrgChain>((r) => setTimeout(() => r({ ...org, ktStatus: "verified", pendingLinks: 0 }), 300));
    await expect(runner(w, "rekey", { org: pending, refreshOrg: late, legacy })).rejects.toMatchObject({ data: { reason: "kt" } });
    expect(Date.now() - at).toBeLessThan(2000);
    expect(await status(w, "rekey")).toBeNull();
    const complete: TrustedOrgChain = { ...org, ktStatus: "verified", pendingLinks: 0 };
    expect(await runner(w, "rekey", { org: complete, refreshOrg: async () => complete, legacy })).toMatchObject({ state: "done", changed: 1 });
  });
});

describe("CodeRabbit r4733422652: a device-signed scope grant made before PR 7 (no DEK proof) is checked against the scope key", () => {
  it("kept when the grantor's verified chain holds the device and the scope key unwraps the old DEK", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const k1 = w.keyring().scopeKey(w.ref(1))!;
    /** A grant as a release before PR 7 wrote it: the body without `proof` (its last field: u32 length + 32 bytes), signed again. */
    const v0 = async (dek: Uint8Array) => {
      const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek, to: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: k1 }, grantor: { userId: "bob", signer: signer(w.bob.device) }, now: Date.now(), verifiedOrg: w.verify() });
      const body = g.grant.body.slice(0, -36);
      const out = { gid: g.gid, grant: { body, sig: sign(w.bob.device.suite, w.bob.device.secretKey, "ember-e2ee:v1:grant", body) } };
      expect(parseGrant(out.grant).proof).toBeUndefined();
      expect(grantProof(out.grant, d.dek)).toBeNull();
      return out;
    };
    const real = await v0(d.dek);
    await share(w, d.id, real.grant, "bob");
    await w.rotate();
    const bobChain = verifyUserSigchain(w.bob.chain, { verificationMode: "tofu-alert", userId: "bob" }).state;
    expect(await runner(w, "rekey", { grants: { grantor: grantor(w), grantorChain: async () => bobChain } })).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, d.id)).grants.map((g) => [g.gid, parseGrant(g).target])).toEqual([[real.gid, { kind: "scope", scope: "org:acme", epoch: 2 }]]);
  });

  /** A device-signed scope grant without a proof (as before PR 7), bob's phone, to epoch 1, over `dek`. */
  const v0Grant = async (w: MigrationWorld, d: Awaited<ReturnType<typeof memberDoc>>, dek: Uint8Array) => {
    const k1 = w.keyring().scopeKey(w.ref(1))!;
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek, to: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: k1 }, grantor: { userId: "bob", signer: signer(w.bob.device) }, now: Date.now(), verifiedOrg: w.verify() });
    const body = g.grant.body.slice(0, -36);
    await share(w, d.id, { body, sig: sign(w.bob.device.suite, w.bob.device.secretKey, "ember-e2ee:v1:grant", body) }, "bob");
    return g.gid;
  };

  it("a device-signed scope grant without a proof over another DEK is dropped, its signer active (the DEK comparison drops it)", async () => {
    const w = await migrationWorld();
    const forged = await memberDoc(w);
    await v0Grant(w, forged, crypto.getRandomValues(new Uint8Array(32)));
    // Control in the same run: the same signer over the item's DEK is kept, so only the comparison tells them apart.
    const real = await memberDoc(w);
    const realGid = await v0Grant(w, real, real.dek);
    await w.rotate();
    // bob's verified chain holds the phone, never revoked: `verifyGrant` passes both.
    const activeChain = verifyUserSigchain(w.bob.chain, { verificationMode: "tofu-alert", userId: "bob" }).state;
    expect(await runner(w, "rekey", { grants: { grantor: grantor(w), grantorChain: async () => activeChain } })).toMatchObject({ state: "done", changed: 2 });
    expect((await item(w, forged.id)).grants).toEqual([]);
    expect((await item(w, real.id)).grants.map((g) => g.gid)).toEqual([realGid]);
  });

  it("a device-signed scope grant without a proof by a revoked device is dropped, its DEK right", async () => {
    const w = await migrationWorld();
    const byRevoked = await memberDoc(w);
    await v0Grant(w, byRevoked, byRevoked.dek);
    await w.rotate();
    const revoked = [...w.bob.chain];
    append(revoked, "user", "bob", { type: "revoke_device", deviceId: "bob-phone" }, [signer(w.bob.master)]);
    // The verified chain revokes the device (the first case above keeps the same grant under the chain that does not).
    const revokedChain = verifyUserSigchain(revoked, { verificationMode: "tofu-alert", userId: "bob" }).state;
    expect(await runner(w, "rekey", { grants: { grantor: grantor(w), grantorChain: async () => revokedChain } })).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, byRevoked.id)).grants).toEqual([]);
  });
});

describe("CodeRabbit r4733422655: a client batch that stops before its write is recorded in the job", () => {
  it("a witness that never covers the legacy_import: the job fails with the reason, cursor kept, nothing written", async () => {
    const w = await migrationWorld({ wkms: ["scope-aes-gcm"] });
    for (let i = 0; i < 2; i++) await insert(w, { title: `t${i}`, body: "b" });
    const never = async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 }, timestamp: Date.now() }) as unknown as KtResult;
    await expect(runner(w, "encrypt", { legacy: { signer: signer(w.ana.master), verifyKt: never, timeoutMs: 50, intervalMs: 5 } })).rejects.toMatchObject({ data: { reason: "kt" } });
    expect(await status(w, "encrypt")).toMatchObject({ state: "failed", lastError: "E2eeMigrationFailed: kt", cursor: null, changed: 0 });
    const docs = (await w.as("ana").query(w.api.notes.all!, {} as never, ORG as never)) as Note[];
    expect(docs.every((n) => !n._e2ee)).toBe(true);
    // Run again with a witness that covers: resumes and finishes.
    expect(await runner(w, "encrypt")).toMatchObject({ state: "done", changed: 2 });
  });

  it("the failure never overwrites a run that took the job over", async () => {
    const w = await migrationWorld({ wkms: ["scope-aes-gcm"] });
    await insert(w, { title: "t", body: "b" });
    const base = w.transport();
    let taken = false;
    const verifyKt = async () => {
      if (!taken) {
        taken = true;
        // Another runner starts the job meanwhile (a new run).
        await base.mutation("mig:start", { table: "notes", direction: "encrypt", side: "client" });
      }
      return { ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 }, timestamp: Date.now() } as unknown as KtResult;
    };
    // The deadline also bounds each `refreshOrg` (round 4): long enough that only the coverage wait runs out, under load.
    await expect(runner(w, "encrypt", { legacy: { signer: signer(w.ana.master), verifyKt, timeoutMs: 1500, intervalMs: 5 } })).rejects.toMatchObject({ data: { reason: "kt" } });
    expect(taken).toBe(true);
    const st = await status(w, "encrypt");
    expect(st.state).toBe("running");
    expect(st.lastError).toBeUndefined();
  });
});

describe("CodeRabbit r4733422649: attachments the app's clients uploaded (not the runners' EMBERF1)", () => {
  /** A document as the PR 5 plugin writes it: the file id in the payload and in `_e2ee.files`, the blob the app's upload. */
  async function appDoc(w: MigrationWorld, bytes: Uint8Array) {
    const fileId = (await w.transport().action("mig:writeFile", { bytes, sealed: false })) as string;
    const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
    const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
    const doc = { shard: "org:acme", table: "notes", docId: id };
    const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields: { title: "t", body: "b", cover: fileId }, files: [fileId] });
    await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
    return { id, fileId };
  }
  const PDF = new TextEncoder().encode("%PDF-1.7 an ordinary upload");

  it("rekey and decrypt keep the app's blob as it is (same id, never opened nor re-sealed)", async () => {
    const w = await migrationWorld();
    const d = await appDoc(w, PDF);
    await w.rotate();
    expect(await runner(w, "rekey")).toMatchObject({ state: "done", changed: 1 });
    const env = (await get(w, d.id))!._e2ee!;
    expect(env.epoch).toBe(2);
    expect(env.files).toEqual([d.fileId]);
    expect(new Uint8Array((await w.transport().action("mig:readFile", { id: d.fileId })) as Uint8Array)).toEqual(PDF);
    await w.appendOrg(CLEAR_NOTES);
    expect(await runner(w, "decrypt")).toMatchObject({ state: "done", changed: 1 });
    expect((await get(w, d.id)) as unknown).toMatchObject({ cover: d.fileId });
  });

  it("a blob with the EMBERF1 header that does not authenticate stops the run (never read as the app's, never as plaintext)", async () => {
    const w = await migrationWorld();
    const forged = new Uint8Array([...new TextEncoder().encode("EMBERF1\u0000"), 0, 0, 0, 1, ...new Uint8Array(120).fill(7)]);
    const d = await appDoc(w, forged);
    await w.rotate();
    await expect(runner(w, "rekey")).rejects.toMatchObject({ data: { reason: "files" } });
    expect((await get(w, d.id))!._e2ee!.epoch).toBe(1);
  });
});
