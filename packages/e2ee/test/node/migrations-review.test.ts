// The security review of `ember e2ee migrate` (PR 7, round 2): each finding of the review (B1–B5, S1–S8) and of
// the PR's review threads as a regression test over the real engine (`emberTest`, node:sqlite). Each failed on the
// code before the fix (the review's probes).
import { anyApi, makeIdMicros, v } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { blindIndexWithKey, namedBlindIndexKey } from "../../src/crypto/blind-index.ts";
import { envelopeContext, openEnvelope, sealEnvelope, unwrapDek, type E2eeDocContext } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { createGrant, grantProof, openSharedItem, parseGrant, type SignedGrant } from "../../src/grants.ts";
import { checkLegacyImport, legacyImportDigest, legacyImportProof, legacyImportTree } from "../../src/legacy-import.ts";
import { E2EE_MIGRATION_LEASE_MS, mapFiles, openFileBlob, runClientMigration, sealFileBlob, type ClientMigrationOptions, type E2eeMigrationStatus } from "../../src/migrations.ts";
import { sealToPublicKey } from "../../src/seal.ts";
import { scopePublicKey } from "../../src/keys.ts";
import { verifyOrgSigchain, verifyUserSigchain } from "../../src/sigchain.ts";
import { sign } from "../../src/crypto/ed25519.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { append, makeOrg, makeUser, memberKey, signer } from "../chains.ts";
import { migrationWorld, nextMicro, ORG, type MigrationWorld } from "./migration-app.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
type Note = { _id: string; title?: string; body?: string; attachments?: string[]; cover?: string; tag?: string; _e2ee?: E2eeEnvelope; _bi_title?: string };
const kt = (): (() => Promise<KtResult>) => async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;
const all = (w: MigrationWorld) => w.as("ana").query(w.api.notes.all!, {} as never, ORG as never) as Promise<Note[]>;
const get = (w: MigrationWorld, id: string) => w.as("ana").query(w.api.notes.get!, { id } as never, ORG as never) as Promise<Note | null>;
const insert = (w: MigrationWorld, doc: Record<string, unknown>, id?: string) => w.as("ana").mutation(w.api.notes.insert!, { doc, ...(id ? { id } : {}) } as never, ORG as never) as Promise<string>;
const status = (w: MigrationWorld, direction: string) => w.as("ana").query(w.api.mig("status"), { table: "notes", direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;
const item = (w: MigrationWorld, docId: string) => w.as("ana").query(w.api.notes.item!, { docId } as never, ORG as never) as Promise<{ envelope: E2eeEnvelope; grantsVersion: number; grants: Array<SignedGrant & { gid: string; target: string }> }>;
const share = (w: MigrationWorld, docId: string, grant: SignedGrant, who = "ana") => w.as(who).mutation(w.api.notes.share!, { docId, grant } as never, ORG as never);
const grantor = (w: MigrationWorld) => ({ userId: "ana", signer: signer(w.ana.master) });
const member = (u: MigrationWorld["bob"]) => ({ kind: "user" as const, userId: u.id, keyVersion: 1, userKey: { kem: u.userKey.kem, publicKey: u.userKey.publicKey } });

const headOf = async (w: MigrationWorld) => {
  const s = (await w.serverOrg()).state;
  return { chainGen: s.chainGen, seq: s.seq };
};

async function runner(w: MigrationWorld, direction: ClientMigrationOptions["direction"], extra: Partial<ClientMigrationOptions> = {}) {
  return runClientMigration({
    transport: w.transport(),
    module: "mig",
    manifest: w.manifest,
    table: "notes",
    direction,
    shard: "org:acme",
    keyring: w.keyring(),
    org: await w.serverOrg(),
    refreshOrg: () => w.serverOrg(),
    // The head the operator knows (the honest server's): what a pin-only run acting on revocations needs.
    minHead: await headOf(w),
    legacy: { signer: signer(w.ana.master), verifyKt: kt(), timeoutMs: 2000, intervalMs: 5 },
    grants: { grantor: grantor(w) },
    ...extra,
  });
}

/** A member document sealed under the org scope's epoch 1 (member provenance), and its DEK. */
async function memberDoc(w: MigrationWorld, fields: Record<string, unknown> = { title: "ana's secret", body: "plan" }, extra: Record<string, unknown> = {}) {
  const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
  const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
  const doc = { shard: "org:acme", table: "notes", docId: id };
  const files = (fields.attachments as string[] | undefined) ?? [];
  const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields, ...(files.length ? { files } : {}) });
  await insert(w, { _e2ee: env, ...extra }, id);
  const dek = await unwrapDek(envelopeContext(doc, env), env, k1.key as never);
  return { id, doc, env, dek, scopeKey: (k1.key as { scopeKey: Uint8Array }).scopeKey };
}

const openAs = async (w: MigrationWorld, doc: { shard: string; table: string; docId: string }, g: SignedGrant, envelope: unknown, who: MigrationWorld["bob"], grantorChain: MigrationWorld["ana"]["chain"]) =>
  openSharedItem({
    item: doc,
    fetch: async () => ({ doc, envelope, grant: g }),
    grantor: verifyUserSigchain(grantorChain, { verificationMode: "tofu-alert", userId: parseGrant(g).grantor.userId }).state,
    key: { kind: "user", userId: who.id, keyVersion: 1, kem: "x25519", secretKey: who.userKey.secretKey },
    verifiedOrg: await w.serverOrg(),
    now: Date.now(),
  } as never);

describe("B1: a rekey never launders a planted grant into a real one", () => {
  it("bob's self-grant over a random DEK is dropped (not re-signed by the admin); ana's real grant to bob is kept", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const org1 = w.verify();
    // bob does NOT know the DEK: he signs a grant to himself over a random one (`kc` is public).
    const forged = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: crypto.getRandomValues(new Uint8Array(32)), to: member(w.bob), grantor: { userId: "bob", signer: signer(w.bob.master) }, now: Date.now(), verifiedOrg: org1 });
    await share(w, d.id, forged.grant, "bob");
    expect(grantProof(forged.grant, d.dek)).toBe(false);
    await w.rotate();
    const st = await runner(w, "rekey");
    expect(st.state).toBe("done");
    const it1 = await item(w, d.id);
    expect(it1.grants.map((g) => g.gid)).not.toContain(forged.gid);
    expect(it1.grants).toEqual([]);

    // The legitimate case: ana shares with bob (she holds the DEK), the rekey keeps it and bob opens the new envelope.
    const e = await memberDoc(w, { title: "shared", body: "with bob" });
    const real = await createGrant({ org: "acme", item: e.doc, kc: e.env.kc, dek: e.dek, to: member(w.bob), grantor: grantor(w), now: Date.now(), verifiedOrg: await w.serverOrg() });
    expect(grantProof(real.grant, e.dek)).toBe(true);
    await share(w, e.id, real.grant);
    await w.rotate();
    expect(await runner(w, "rekey", { restart: true })).toMatchObject({ state: "done" });
    const it2 = await item(w, e.id);
    expect(it2.grants.map((g) => g.gid)).toEqual([real.gid]);
    expect((await openAs(w, e.doc, it2.grants[0]!, it2.envelope, w.bob, w.ana.chain)).fields).toEqual({ title: "shared", body: "with bob" });
  });

  it("a grant whose signature is not the grantor's chain-signed key is dropped (the server cannot reattribute one)", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const real = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.bob), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    // The same body (ana's key id, a valid DEK proof) signed by bob instead.
    const resigned = { body: real.grant.body, sig: sign(w.bob.master.suite, w.bob.master.secretKey, "ember-e2ee:v1:grant", real.grant.body) };
    await share(w, d.id, resigned);
    await w.rotate();
    expect(await runner(w, "rekey")).toMatchObject({ state: "done" });
    expect((await item(w, d.id)).grants).toEqual([]);
  });

  it("a removed grantor's grants are dropped: a rekey never revives what the recipients already refuse", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    // bob (a member then) shares with cy with the real DEK; then bob is removed.
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.cy), grantor: { userId: "bob", signer: signer(w.bob.master) }, now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, g.grant, "bob");
    await w.appendOrg({ type: "remove_member", userId: "bob" });
    await w.rotate();
    expect(await runner(w, "rekey")).toMatchObject({ state: "done" });
    expect((await item(w, d.id)).grants).toEqual([]);
  });
});

describe("B2: the client runner acts only on a pinned (or Key Transparency verified) org chain", () => {
  it("an org verified on first contact is refused, at start and on refresh; a forged chain fails against the pin", async () => {
    const w = await migrationWorld();
    await memberDoc(w);
    await w.rotate();
    await expect(runner(w, "rekey", { org: await w.serverOrg({ pin: null }) })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "pin" } });
    await expect(runner(w, "rekey", { refreshOrg: () => w.serverOrg({ pin: null }) })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "pin" } });
    // The probe's forgery: a new root, ana and the scope keys copied in, a fake bob. Without a pin it verifies...
    const mallory = makeUser("mallory");
    const forged = makeOrg("acme", mallory);
    append(forged.chain, "org", "acme", memberKey(w.ana), [signer(mallory.master)]);
    append(forged.chain, "org", "acme", memberKey(makeUser("bob")), [signer(mallory.master)]);
    for (const [epoch, s] of w.secrets) append(forged.chain, "org", "acme", { type: "rotate_org_epoch", epoch, publicKey: scopePublicKey(s, "x25519", w.ref(epoch)) }, [signer(mallory.master)]);
    const tofu = verifyOrgSigchain(forged.chain, { orgId: "acme" });
    await expect(runner(w, "rekey", { org: tofu, refreshOrg: async () => tofu })).rejects.toMatchObject({ data: { reason: "pin" } });
    // ... and against the operator's pin it does not.
    expect(() => verifyOrgSigchain(forged.chain, { orgId: "acme", pin: w.pin })).toThrow();
    // A Key Transparency verified result (every link served witnessed) is accepted without a pin.
    const ktOrg = { ...(await w.serverOrg({ pin: null })), ktStatus: "verified" as const, pendingLinks: 0 };
    expect(await runner(w, "rekey", { org: ktOrg, refreshOrg: async () => ({ ...(await w.serverOrg({ pin: null })), ktStatus: "verified" as const, pendingLinks: 0 }) })).toMatchObject({ state: "done" });
  });
});

describe("B3: file chunks open as the document says; an hpke-* chunk makes the content the server's", () => {
  it("a server-forged hpke chunk in a member document is published as legacy_import, never kept as member content", async () => {
    const w = await migrationWorld();
    const org = await w.serverOrg();
    const k = w.keyring().sealKey(org, "org:acme")!;
    const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
    const doc = { shard: "org:acme", table: "notes", docId: id };
    const sealM = (dd: E2eeDocContext, f: Record<string, unknown>) => sealEnvelope({ doc: dd, scope: "org:acme", epoch: 1, key: k.key, fields: f });
    const fid = (await w.transport().action("mig:writeFile", { bytes: await sealFileBlob(enc.encode("genuine"), { doc, field: "attachments", ordinal: 0 }, sealM), sealed: true })) as string;
    const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k.key, fields: { title: "t", body: "b", attachments: [fid] }, files: [fid] });
    await insert(w, { _e2ee: env }, id);
    // The server answers readFile with a blob it sealed itself, with the scope's PUBLIC key only.
    const s = org.state.scopes.get("org:acme")!;
    const forged = await sealFileBlob(enc.encode("SERVER FORGED"), { doc, field: "attachments", ordinal: 0 }, (dd, f) => sealToPublicKey({ doc: dd, scope: "org:acme", epoch: s.epoch, wkm: "hpke-x25519", publicKey: s.publicKey.publicKey, fields: f }));
    const base = w.transport();
    await w.rotate();
    const st = await runner(w, "rekey", { transport: { ...base, action: async (fn, a) => (fn === "mig:readFile" && a.id === fid ? forged : base.action(fn, a)) } });
    expect(st.state).toBe("done");
    const after = (await get(w, id))!;
    const imports = (await w.serverOrg()).state.legacyImports.filter((i) => i.table === "notes");
    expect(imports.length).toBe(1);
    const pair = { docId: id, digest: legacyImportDigest(after._e2ee!) };
    const proofs = (await w.as("ana").query(w.api.mig("legacyProofs"), { ...pair, seqs: imports.map((i) => i.seq) } as never, ORG as never)) as unknown[];
    expect(checkLegacyImport(imports[0]!.root, pair, proofs[0])).toBe("included");
  });

  it("a scope-aes-gcm chunk at another slot does not open (a chunk is bound to its field and ordinal)", async () => {
    const w = await migrationWorld();
    const k = w.keyring().sealKey(w.verify(), "org:acme")!;
    const doc = { shard: "org:acme", table: "notes", docId: makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random) };
    const seal = (dd: E2eeDocContext, f: Record<string, unknown>) => sealEnvelope({ doc: dd, scope: "org:acme", epoch: 1, key: k.key, fields: f });
    const blob = await sealFileBlob(enc.encode("x"), { doc, field: "attachments", ordinal: 1 }, seal);
    const open = async (dd: E2eeDocContext, e: E2eeEnvelope) => (await openEnvelope({ doc: dd, envelope: e, key: k.key as never })).fields;
    expect(dec.decode(await openFileBlob(blob, { doc, field: "attachments", ordinal: 1 }, open))).toBe("x");
    await expect(openFileBlob(blob, { doc, field: "attachments", ordinal: 0 }, open)).rejects.toBeTruthy();
    await expect(openFileBlob(blob, { doc, field: "cover", ordinal: 1 }, open)).rejects.toBeTruthy();
  });
});

describe("B4: decrypt follows the org's signed policy", () => {
  it("refused while the policy encrypts the module; allowed after a signed set_policy leaves it in clear", async () => {
    const w = await migrationWorld();
    for (let i = 0; i < 3; i++) await insert(w, { title: `t${i}`, body: "b" });
    await runner(w, "encrypt");
    await w.appendOrg({ type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never);
    await expect(runner(w, "decrypt")).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "policy" } });
    expect((await all(w)).every((n) => n._e2ee)).toBe(true);
    // `policyModule`: the module the plugin checks (another name than the table's).
    await w.appendOrg({ type: "set_policy", enabled: true, modules: ["notes"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never);
    await expect(runner(w, "decrypt")).rejects.toMatchObject({ data: { reason: "policy" } });
    expect(await runner(w, "decrypt", { policyModule: "docs" })).toMatchObject({ state: "done", changed: 3 });
  });
});

describe("B5: a scope grant follows its scope's epoch", () => {
  it("after an epoch rotation the rekey re-wraps a scope grant to the current epoch (and the row's target moves with it)", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: d.scopeKey }, grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, g.grant);
    await w.rotate();
    expect(await runner(w, "rekey")).toMatchObject({ state: "done", changed: 1 });
    const it1 = await item(w, d.id);
    expect(it1.grants.map((x) => [x.gid, x.target])).toEqual([[g.gid, "scope:org:acme:2"]]);
    expect(parseGrant(it1.grants[0]!).target).toEqual({ kind: "scope", scope: "org:acme", epoch: 2 });
  });
});

describe("S2: a custom reshape's output is never member content", () => {
  it("reshape copying a server-held field into the payload publishes a legacy_import covering it", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w, { title: "mine", body: "mine" }, { tag: "SERVER-CONTROLLED" });
    const manifest = { ...w.manifest, tables: { notes: { ...w.manifest.tables.notes!, fields: ["title", "body"], files: {} } } };
    expect(await runner(w, "reshape-fields", { manifest, reshape: (f, doc) => ({ ...f, body: String(doc.tag) }) })).toMatchObject({ state: "done" });
    const after = (await get(w, d.id))!;
    const imports = (await w.serverOrg()).state.legacyImports.filter((i) => i.table === "notes");
    expect(imports).toHaveLength(1);
    const pair = { docId: d.id, digest: legacyImportDigest(after._e2ee!) };
    const proofs = (await w.as("ana").query(w.api.mig("legacyProofs"), { ...pair, seqs: imports.map((i) => i.seq) } as never, ORG as never)) as unknown[];
    expect(checkLegacyImport(imports[0]!.root, pair, proofs[0])).toBe("included");
  });

  it("reshape-fields opens each kept file at the slot it was sealed at (dropping a file field moves no other)", async () => {
    const w = await migrationWorld();
    const a = (await w.transport().action("mig:writeFile", { bytes: enc.encode("attachment"), sealed: false })) as string;
    const c = (await w.transport().action("mig:writeFile", { bytes: enc.encode("cover"), sealed: false })) as string;
    await insert(w, { title: "t", body: "b", attachments: [a], cover: c });
    await runner(w, "encrypt");
    const manifest = { ...w.manifest, tables: { notes: { ...w.manifest.tables.notes!, fields: ["title", "body", "cover"], files: { cover: w.manifest.tables.notes!.files!.cover! } } } };
    expect(await runner(w, "reshape-fields", { manifest })).toMatchObject({ state: "done", changed: 1 });
    const n = (await all(w))[0]!;
    const key = w.keyring().resolver({ orgId: "acme", chainGen: 1 });
    const o = await openEnvelope({ doc: { shard: "org:acme", table: "notes", docId: n._id }, envelope: n._e2ee, key });
    expect(Object.keys(o.fields).sort()).toEqual(["body", "cover", "title"]);
    const blob = (await w.transport().action("mig:readFile", { id: o.fields.cover })) as Uint8Array;
    const bytes = await openFileBlob(blob, { doc: { shard: "org:acme", table: "notes", docId: n._id }, field: "cover", ordinal: 0 }, async (dd, e) => (await openEnvelope({ doc: dd, envelope: e, key })).fields);
    expect(dec.decode(bytes)).toBe("cover");
  });
});

describe("S8: done means a full pass found nothing to do", () => {
  it("a backdated id written behind the cursor of a server-side encrypt is sealed before the job is done", async () => {
    const w = await migrationWorld();
    for (let i = 0; i < 20; i++) await insert(w, { title: `t${i}`, body: "b" });
    await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt", batchSize: 5 } as never, ORG as never);
    for (let i = 0; i < 2; i++) {
      const n = w.t.scheduled()[0];
      if (n) await w.t.runScheduled(n.id);
    }
    const id = makeIdMicros("notes", (Date.now() - 3_600_000) * 1000, Math.random);
    await insert(w, { title: "offline", body: "written an hour ago" }, id);
    await w.t.finishScheduled();
    expect(await status(w, "encrypt")).toMatchObject({ state: "done" });
    const n = (await get(w, id))!;
    expect(n.title).toBeUndefined();
    expect(n._e2ee?.wkm).toBe("hpke-x25519");
  });
});

describe("S1: no Key Transparency wait only without a log", () => {
  it("`kt: false` is refused when the org serves a KT bundle; accepted when it serves none", async () => {
    const w = await migrationWorld();
    await insert(w, { title: "a", body: "b" });
    const base = w.transport();
    const withLog = { ...base, query: async (fn: string, a: Record<string, unknown>) => (fn === "mig:ktProof" ? { sth: {} } : base.query(fn, a)) };
    await expect(runner(w, "encrypt", { transport: withLog, legacy: { signer: signer(w.ana.master), kt: false } })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "kt" } });
    expect((await all(w))[0]!._e2ee).toBeUndefined();
    expect(await runner(w, "encrypt", { legacy: { signer: signer(w.ana.master), kt: false } })).toMatchObject({ state: "done", changed: 1 });
  });
});

describe("S5: blind indexes follow the envelope", () => {
  it("recomputed under the new epoch's key (PR 6's per-index key; the manifest's by default), cleared when none is declared", async () => {
    const w = await migrationWorld();
    await insert(w, { title: "Hello", body: "b" });
    const blindIndexes = { title: { field: "title", normalize: "lowercase" as const } };
    await runner(w, "encrypt", { blindIndexes });
    const bi = (epoch: number) => blindIndexWithKey(namedBlindIndexKey(w.keyring().scopeKey(w.ref(epoch))!, { table: "notes", name: "title", field: "title", normalize: "lowercase" }), "Hello", "lowercase");
    const first = (await all(w))[0]!;
    expect(first._bi_title).toBe(bi(1));
    await w.rotate();
    expect(await runner(w, "rekey", { blindIndexes })).toMatchObject({ state: "done", changed: 1 });
    expect((await all(w))[0]!._bi_title).toBe(bi(2));
    // No option: the manifest's (`.e2ee({ blindIndexes })` of the schema, the same one).
    await w.rotate();
    expect(await runner(w, "rekey", { restart: true })).toMatchObject({ state: "done", changed: 1 });
    expect((await all(w))[0]!._bi_title).toBe(bi(3));
    // None declared: cleared, never left from the old envelope.
    await w.rotate();
    expect(await runner(w, "rekey", { restart: true, blindIndexes: {} })).toMatchObject({ state: "done", changed: 1 });
    expect((await all(w))[0]!._bi_title).toBeUndefined();
  });
});

describe("S6: the AAD binds the shard the transport reaches, never the server's word", () => {
  it("a batch that names another shard (or org) stops the run before anything is sealed", async () => {
    const w = await migrationWorld();
    await insert(w, { title: "a", body: "b" });
    const base = w.transport();
    const lying = { ...base, query: async (fn: string, a: Record<string, unknown>) => (fn === "mig:batch" ? { ...((await base.query(fn, a)) as object), shard: "org:evil" } : base.query(fn, a)) };
    await expect(runner(w, "encrypt", { transport: lying })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "binding" } });
    await expect(runner(w, "encrypt", { shard: "nope" })).rejects.toMatchObject({ data: { reason: "binding" } });
  });
});

describe("S7: a server-side job is never stuck", () => {
  it("a running job with no step chain (lost to an eviction) is resumed once its lease ran out", async () => {
    const w = await migrationWorld();
    for (let i = 0; i < 3; i++) await insert(w, { title: `t${i}`, body: "b" });
    // The job row as a step lost mid-flight leaves it: running, no step scheduled.
    await w.as("ana").mutation(anyApi.dbg.begin as never, { a: { orgId: "acme", name: "notes:encrypt", direction: "encrypt", table: "notes", side: "server" } } as never, ORG as never);
    expect(w.t.scheduled()).toHaveLength(0);
    expect(await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "encrypt" } as never, ORG as never)).toBeNull();
    await w.t.advance(E2EE_MIGRATION_LEASE_MS + 1);
    const st = (await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "encrypt" } as never, ORG as never)) as E2eeMigrationStatus;
    expect(st).toMatchObject({ state: "running", run: 2 });
    await w.t.finishScheduled();
    expect(await status(w, "encrypt")).toMatchObject({ state: "done", changed: 3 });
  });

  it("the mode of a server-side seal follows the scope's key (an X25519 epoch in a table that also accepts X-Wing)", async () => {
    const w = await migrationWorld({ wkms: ["scope-aes-gcm", "hpke-x25519", "hpke-x25519-mlkem768"] });
    await insert(w, { title: "a", body: "b" });
    await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    expect(await status(w, "encrypt")).toMatchObject({ state: "done", changed: 1 });
    expect((await all(w))[0]!._e2ee).toMatchObject({ wkm: "hpke-x25519", fv: expect.any(String) });
  });
});

describe("the review threads", () => {
  it("a client runner never joins a server-side job; a newer runner takes a client job over (the old one stops)", async () => {
    const w = await migrationWorld();
    for (let i = 0; i < 6; i++) await insert(w, { title: `t${i}`, body: "b" });
    await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt" } as never, ORG as never);
    await expect(runner(w, "encrypt")).rejects.toMatchObject({ code: "E2eeConflict", data: { what: "side" } });
    await w.t.finishScheduled();
    // Client job taken over: the first runner's next status belongs to another run, and it stops there.
    await w.rotate();
    let takenOver = false;
    const first = await runner(w, "rekey", {
      batchSize: 2,
      onBatch: () => {
        if (takenOver) return;
        takenOver = true;
        void w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "rekey", side: "client" } as never, ORG as never);
      },
    });
    expect(first.run).toBeGreaterThan(1);
    expect(first.state).toBe("running");
    expect(first.changed).toBeLessThan(6);
  });

  it("concurrency must be a positive integer", async () => {
    const w = await migrationWorld();
    for (const concurrency of [Number.NaN, 0, -1, 1.5, 1000]) await expect(runner(w, "encrypt", { concurrency })).rejects.toMatchObject({ data: { reason: "batch" } });
  });

  it("an authorized grant whose recipient the runner cannot reach stops the run (never silently revoked)", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const dan = makeUser("dan");
    const ext = verifyUserSigchain(dan.chain, { verificationMode: "tofu-alert", userId: "dan" });
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: { kind: "user", userId: "dan", keyVersion: 1, userKey: { kem: dan.userKey.kem, publicKey: dan.userKey.publicKey }, external: ext, acceptFirstContact: true }, grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, g.grant);
    await w.rotate();
    await expect(runner(w, "rekey")).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "recipient" } });
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
    expect((await item(w, d.id)).grants.map((x) => x.gid)).toEqual([g.gid]);
    // With the hook: the external recipient gets the new DEK.
    const recipient = () => ({ kind: "user" as const, userId: "dan", keyVersion: 1, userKey: { kem: dan.userKey.kem, publicKey: dan.userKey.publicKey }, external: ext, acceptFirstContact: true });
    expect(await runner(w, "rekey", { grants: { grantor: grantor(w), recipient } })).toMatchObject({ state: "done" });
    expect((await item(w, d.id)).grants.map((x) => x.gid)).toEqual([g.gid]);
  });

  it("a proof lookup that fails stops the run (fail closed: nothing written, nothing promoted)", async () => {
    const w = await migrationWorld();
    await insert(w, { title: "a", body: "b" });
    await runner(w, "encrypt");
    await w.rotate();
    const base = w.transport();
    const failing = { ...base, query: async (fn: string, a: Record<string, unknown>) => (fn === "mig:legacyProofs" ? Promise.reject(new Error("down")) : base.query(fn, a)) };
    const before = (await all(w))[0]!._e2ee!;
    // The legacy document is a `scope-aes-gcm` one already in an import: its provenance needs the proofs.
    await expect(runner(w, "rekey", { transport: failing })).rejects.toThrow("down");
    expect((await all(w))[0]!._e2ee!.kc).toEqual(before.kc);
  });

  it("the org view is verified again after each batch is read (before provenance is judged)", async () => {
    const w = await migrationWorld();
    for (let i = 0; i < 4; i++) await insert(w, { title: `t${i}`, body: "b" });
    const log: string[] = [];
    await runner(w, "encrypt", { batchSize: 2, transport: w.transport("ana", log), refreshOrg: async () => (log.push("refresh"), w.serverOrg()) });
    const seq = log.filter((l) => l === "q mig:batch" || l === "refresh" || l === "m mig:apply");
    for (let i = 0; i < seq.length; i += 3) expect(seq.slice(i, i + 3)).toEqual(["q mig:batch", "refresh", "m mig:apply"]);
  });

  it("rekey leaves current-epoch zero-access documents alone; decrypt drops the item's grants; a malformed envelope is refused", async () => {
    const w = await migrationWorld();
    await insert(w, { title: "a", body: "b" });
    await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    expect(await runner(w, "rekey")).toMatchObject({ state: "done", changed: 0 });

    const d = await memberDoc(w);
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.bob), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, g.grant);
    await w.appendOrg({ type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never);
    expect(await runner(w, "decrypt")).toMatchObject({ state: "done" });
    expect((await get(w, d.id))!._e2ee).toBeUndefined();
    expect(((await w.as("ana").query(w.api.notes.grantList!, { docId: d.id } as never, ORG as never)) as { grants: unknown[] }).grants).toEqual([]);

    const s = (await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt", side: "client", restart: true } as never, ORG as never)) as E2eeMigrationStatus;
    const p = (await w.as("ana").query(w.api.mig("batch"), { table: "notes", cursor: null, batchSize: 1 } as never, ORG as never)) as { page: Array<{ id: string; hash: Uint8Array }>; continueCursor: string };
    const r = (await w.as("ana").mutation(w.api.mig("apply"), { name: "notes:encrypt", run: s.run, direction: "encrypt", items: [{ id: p.page[0]!.id, hash: p.page[0]!.hash, envelope: { not: "an envelope" } }], cursor: p.continueCursor, isDone: false, processed: 1, head: (({ chainGen, seq, head }) => ({ chainGen, seq, hash: head }))((await w.serverOrg()).state) } as never, ORG as never)) as { results: string[] };
    expect(r.results).toEqual(["refused"]);
  });

  it("mapFiles walks the union member the value matches (a file in the second object variant)", async () => {
    const shape = v.union(v.object({ text: v.string() }), v.object({ attachment: v.file() })).shape;
    const seen: string[] = [];
    const out = await mapFiles(shape, { attachment: "_storage_01HF7YAT0000GAVSPD1Y0Y1FZE" }, async (id) => (seen.push(id), "new"));
    expect(seen).toEqual(["_storage_01HF7YAT0000GAVSPD1Y0Y1FZE"]);
    expect(out).toEqual({ attachment: "new" });
    expect(await mapFiles(shape, { text: "x" }, async () => "never")).toEqual({ text: "x" });
  });
});

describe("review round 3", () => {
  it("a device-signed grant is renewed only against the grantor's verified user chain (a revoked device's never)", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.cy), grantor: { userId: "bob", signer: signer(w.bob.device) }, now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, g.grant, "bob");
    await w.rotate();
    // Without the grantor's chain the org chain cannot tell whether that device may sign: the run stops before the
    // item is written (a grant that may be valid is never dropped silently).
    await expect(runner(w, "rekey")).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "grants" } });
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
    // With it: renewed.
    const bobChain = verifyUserSigchain(w.bob.chain, { verificationMode: "tofu-alert", userId: "bob" }).state;
    expect(await runner(w, "rekey", { grants: { grantor: grantor(w), grantorChain: async () => bobChain } })).toMatchObject({ state: "done" });
    expect((await item(w, d.id)).grants.map((x) => x.gid)).toEqual([g.gid]);

    // The device revoked in bob's chain: the grant is dropped, never renewed on its proof.
    const e = await memberDoc(w, { title: "again", body: "x" });
    const h = await createGrant({ org: "acme", item: e.doc, kc: e.env.kc, dek: e.dek, to: member(w.cy), grantor: { userId: "bob", signer: signer(w.bob.device) }, now: Date.now(), verifiedOrg: await w.serverOrg() });
    await share(w, e.id, h.grant, "bob");
    await w.rotate();
    const revoked = [...w.bob.chain];
    append(revoked, "user", "bob", { type: "revoke_device", deviceId: "bob-phone" }, [signer(w.bob.master)]);
    const revokedChain = verifyUserSigchain(revoked, { verificationMode: "tofu-alert", userId: "bob" }).state;
    expect(await runner(w, "rekey", { restart: true, grants: { grantor: grantor(w), grantorChain: async () => revokedChain } })).toMatchObject({ state: "done" });
    expect((await item(w, e.id)).grants).toEqual([]);
  });

  it("rekey --all retries on a later pass what it could not write (pending), even under the current epoch", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const base = w.transport();
    let raced = false;
    const racing = {
      ...base,
      mutation: async (fn: string, a: Record<string, unknown>) => {
        if (fn === "mig:apply" && !raced) {
          raced = true;
          // A share lands between the runner's read and its write: the grants' CAS refuses the forced re-seal.
          const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.bob), grantor: grantor(w), now: Date.now(), verifiedOrg: await w.serverOrg() });
          await share(w, d.id, g.grant);
        }
        return base.mutation(fn, a);
      },
    };
    const st = await runner(w, "rekey", { all: true, transport: racing });
    expect(st).toMatchObject({ state: "done", forced: true });
    expect(st.pending).toBeUndefined();
    expect((await get(w, d.id))!._e2ee!.kc).not.toEqual(d.env.kc);
    expect((await item(w, d.id)).grants).toHaveLength(1);
  });

  it("a forced rekey stays forced when resumed without `all`; a pending overflow makes the next run scan again", async () => {
    const w = await migrationWorld();
    for (let i = 0; i < 4; i++) await memberDoc(w, { title: `t${i}`, body: "b" });
    const stop = new AbortController();
    const first = await runner(w, "rekey", { all: true, batchSize: 2, signal: stop.signal, onBatch: () => stop.abort() });
    expect(first).toMatchObject({ state: "paused", forced: true, changed: 2 });
    await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "rekey" } as never, ORG as never);
    // The next invocation forgets `all`: the job is still forced, so the two current-epoch documents left are re-sealed.
    expect(await runner(w, "rekey", { batchSize: 2 })).toMatchObject({ state: "done", changed: 4, forced: true });

    // Overflow: never truncated; the job fails and its next run scans from the start (pending cleared).
    const s = (await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "rekey", side: "client", restart: true, forced: true } as never, ORG as never)) as E2eeMigrationStatus;
    const ids = Array.from({ length: 1001 }, (_, i) => `notes_${i}`);
    const cp = (await w.as("ana").mutation(anyApi.dbg.checkpoint as never, { a: { name: "notes:rekey", run: s.run, cursor: "c", processed: 0, changed: 0, conflicts: 1001, dirty: true, pendingAdd: ids } } as never, ORG as never)) as { state: string };
    expect(cp.state).toBe("failed");
    expect((await status(w, "rekey")).lastError).toMatch(/resume scans the table again/);
    const resumed = (await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "rekey" } as never, ORG as never)) as E2eeMigrationStatus;
    expect(resumed).toMatchObject({ state: "running", cursor: null, pass: 1, forced: true });
    expect(resumed.pending).toBeUndefined();
  });

  it("a job that failed at the pass limit resumes with a fresh scan", async () => {
    const w = await migrationWorld();
    await insert(w, { title: "a", body: "b" });
    await runner(w, "encrypt");
    await w.rotate();
    const base = w.transport();
    const refusing = { ...base, mutation: async (fn: string, args: Record<string, unknown>) => base.mutation(fn, fn === "mig:apply" ? { ...args, items: (args.items as Record<string, unknown>[]).map((i) => ({ ...i, bi: { _bi_x: "not an index" } })) } : args) };
    expect(await runner(w, "rekey", { transport: refusing })).toMatchObject({ state: "failed", pass: 5 });
    // The cause fixed: the resumed run scans from the start and finishes.
    await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "rekey" } as never, ORG as never);
    expect(await runner(w, "rekey")).toMatchObject({ state: "done", changed: 1 });
  });

  it("legacy proofs are asked in pages of 256, and every page counts (an inclusion on the second makes it legacy)", async () => {
    for (const includedAt of [null, 299]) {
      const w = await migrationWorld();
      const d = await memberDoc(w);
      await w.rotate();
      const pair = { docId: d.id, digest: legacyImportDigest(d.env) };
      // 300 imports of the scope, each a real tree; one of them (on the second page) holds the document's pair.
      const trees = Array.from({ length: 300 }, (_, i) => legacyImportTree(i === includedAt ? [pair] : [{ docId: `notes_other${i}`, digest: new Uint8Array(32).fill(i % 256) }]));
      const many = async () => {
        const org = await w.serverOrg();
        const fake = trees.map((t, i) => ({ table: "notes", scope: "org:acme", epoch: 1, root: t.root, seq: 10_000 + i }));
        return { ...org, state: { ...org.state, legacyImports: [...org.state.legacyImports, ...fake] } } as typeof org;
      };
      const base = w.transport();
      const sizes: number[] = [];
      const paging = {
        ...base,
        query: async (fn: string, a: Record<string, unknown>) => {
          if (fn !== "mig:legacyProofs") return base.query(fn, a);
          const seqs = a.seqs as number[];
          sizes.push(seqs.length);
          return seqs.map((seq) => legacyImportProof(trees[seq - 10_000]!, { docId: a.docId as string, digest: a.digest as Uint8Array }));
        },
      };
      expect(await runner(w, "rekey", { transport: paging, org: await many(), refreshOrg: many })).toMatchObject({ state: "done" });
      expect(sizes).toEqual([256, 44]);
      // Member when every root proves absence; legacy (an import published for the new pair) when one includes it.
      const published = (await w.serverOrg()).state.legacyImports.filter((i) => i.table === "notes").length;
      expect(published).toBe(includedAt === null ? 0 : 1);
    }
  });

  it("a custom reshape that reorders the files in place still opens each at its old slot", async () => {
    const w = await migrationWorld();
    const a = (await w.transport().action("mig:writeFile", { bytes: enc.encode("first"), sealed: false })) as string;
    const b = (await w.transport().action("mig:writeFile", { bytes: enc.encode("second"), sealed: false })) as string;
    await insert(w, { title: "t", body: "b", attachments: [a, b] });
    await runner(w, "encrypt");
    const manifest = { ...w.manifest, tables: { notes: { ...w.manifest.tables.notes!, fields: ["title", "body", "attachments"], files: { attachments: w.manifest.tables.notes!.files!.attachments! } } } };
    expect(await runner(w, "reshape-fields", { manifest, reshape: (f) => ((f.attachments as string[]).reverse(), f) })).toMatchObject({ state: "done", changed: 1 });
    const n = (await all(w))[0]!;
    const key = w.keyring().resolver({ orgId: "acme", chainGen: 1 });
    const o = await openEnvelope({ doc: { shard: "org:acme", table: "notes", docId: n._id }, envelope: n._e2ee, key });
    const ids = o.fields.attachments as string[];
    const texts: string[] = [];
    for (const [ordinal, id] of ids.entries()) {
      const blob = (await w.transport().action("mig:readFile", { id })) as Uint8Array;
      texts.push(dec.decode(await openFileBlob(blob, { doc: { shard: "org:acme", table: "notes", docId: n._id }, field: "attachments", ordinal }, async (dd, e) => (await openEnvelope({ doc: dd, envelope: e, key })).fields)));
    }
    expect(texts).toEqual(["second", "first"]);
  });

  it("a runner pausing on its way out pauses only its own run; a failed document stops the batch's other workers first", async () => {
    const w = await migrationWorld();
    const st = (await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "rekey", side: "client" } as never, ORG as never)) as E2eeMigrationStatus;
    expect(await w.as("ana").mutation(w.api.mig("pause"), { table: "notes", direction: "rekey", run: st.run - 1 } as never, ORG as never)).toBe(false);
    expect(await status(w, "rekey")).toMatchObject({ state: "running" });
    expect(await w.as("ana").mutation(w.api.mig("pause"), { table: "notes", direction: "rekey", run: st.run } as never, ORG as never)).toBe(true);

    const files: string[] = [];
    for (let i = 0; i < 3; i++) files.push((await w.transport().action("mig:writeFile", { bytes: enc.encode(`f${i}`), sealed: false })) as string);
    for (const [i, f] of files.entries()) await insert(w, { title: `t${i}`, body: "b", attachments: [f] });
    const base = w.transport();
    let failedAt = 0;
    const late: string[] = [];
    const slow = {
      ...base,
      action: async (fn: string, a: Record<string, unknown>) => {
        if (fn === "mig:readFile" && a.id === files[0]) throw new Error("R2 down");
        if (fn === "mig:readFile") await new Promise((r) => setTimeout(r, 30));
        if (fn === "mig:writeFile" && failedAt) late.push(fn);
        return base.action(fn, a);
      },
    };
    await expect(runner(w, "encrypt", { transport: slow, concurrency: 3 }).catch((e) => ((failedAt = Date.now()), Promise.reject(e)))).rejects.toThrow("R2 down");
    await new Promise((r) => setTimeout(r, 100));
    expect(late).toEqual([]);
  });
});
