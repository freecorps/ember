// #203, PR 7 follow-ups of `ember e2ee migrate`, over the real engine (`emberTest`, node:sqlite):
// - the server-side runner deletes the sealed objects it stored for a document whose write was not committed (a
//   conflict, a step that failed): no orphan in R2 until the GC;
// - the runners write `EMBERF2` (`sealFileBytes`, the File DEK in the payload's `E2eeFileRef`) wherever the schema
//   holds a reference, rotate a reference's File DEK on every re-seal, upgrade an `EMBERF1` bare id where a reference
//   fits, decrypt a reference only where a bare id fits, and fail closed on a blob whose format does not fit its field;
// - N3: a proofless scope grant whose wrap cannot unwrap under any key, or that names an epoch no older generation
//   published, no longer halts the run; `grants.drop` drops one grant by gid without `--all-documents`.
import { makeFunctionReference, makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { sign } from "../../src/crypto/ed25519.ts";
import { envelopeContext, openEnvelope, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { fileRef, openFileBytes, sealedFileFormat, sealFileBytes, type E2eeFileRef } from "../../src/files.ts";
import { createGrant, parseGrant, type SignedGrant } from "../../src/grants.ts";
import { E2eeKeyring, newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { e2eeMigrationsTab } from "../../src/dashboard.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { fieldsVersion, openFileBlob, runClientMigration, sealFileBlob, type ClientMigrationOptions, type E2eeMigrationStatus, type TrustedOrgChain } from "../../src/migrations.ts";
import { collectSigchainPages, linkRef, signingKeyId, verifyOrgSigchain, type SigchainPage, type SignedLink } from "../../src/sigchain.ts";
import { append, memberKey, pub, signer } from "../chains.ts";
import { migrationWorld, ORG, type MigrationWorld } from "./migration-app.ts";

// Compact storage keeps one document per µs: a random µs within the same ms collides about once in 1,000 draws
// (`DocumentExists { slot: true }`), so ids made in this file take distinct µs from a counter.
let microSeq = 0;
const nextMicro = () => microSeq++ % 1000;

const enc = new TextEncoder();
type Vault = { _id: string; title?: string; doc?: E2eeFileRef; either?: string | E2eeFileRef; plain?: string; _e2ee?: E2eeEnvelope };
type Note = { _id: string; _e2ee?: E2eeEnvelope };

const status = (w: MigrationWorld, direction: string, table = "vault") => w.as("ana").query(w.api.mig("status"), { table, direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;
const all = (w: MigrationWorld) => w.as("ana").query(w.api.vault.all!, {} as never, ORG as never) as Promise<Vault[]>;
const get = (w: MigrationWorld, id: string) => w.as("ana").query(w.api.vault.get!, { id } as never, ORG as never) as Promise<Vault | null>;
const insert = (w: MigrationWorld, doc: Record<string, unknown>, id?: string) => w.as("ana").mutation(w.api.vault.insert!, { doc, ...(id ? { id } : {}) } as never, ORG as never) as Promise<string>;
const putFile = (w: MigrationWorld, bytes: Uint8Array, sealed = false) => w.transport().action("mig:writeFile", { bytes, sealed }) as Promise<string>;
const readFile = async (w: MigrationWorld, id: string) => new Uint8Array(((await w.transport().action("mig:readFile", { id })) as Uint8Array | null)!);
/** An `EMBERF2` object uploaded as a client would (`sealFileBytes`), and its reference. */
async function upload(w: MigrationWorld, bytes: Uint8Array, meta: { name?: string; type?: string } = {}): Promise<E2eeFileRef> {
  const s = await sealFileBytes(bytes);
  return fileRef(s.file, { storageId: await putFile(w, s.sealed, true), sha256: s.sha256 }, meta);
}
/** The shard's `_files` rows (id, refcount): what is stored in R2 and who references it. */
const fileRows = (w: MigrationWorld) =>
  (w.t.engine("org:acme") as unknown as { driver: { exec(sql: string): { rows: Array<{ id: string; refcount: number }> } } }).driver.exec(`SELECT "id", "refcount" FROM "_files"`).rows;
/** Objects stored since `before` that nothing references (what a runner left behind). */
const orphansSince = (w: MigrationWorld, before: Set<string>) => fileRows(w).filter((r) => !before.has(r.id) && Number(r.refcount) < 1);
const ids = (w: MigrationWorld) => new Set(fileRows(w).map((r) => r.id));
const kt = (gen = 1): (() => Promise<KtResult>) => async () => ({ ktStatus: "verified", entry: { chainGen: gen, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;
const headOf = (o: TrustedOrgChain) => ({ chainGen: o.state.chainGen, seq: o.state.seq });

async function runner(w: MigrationWorld, direction: ClientMigrationOptions["direction"], extra: Partial<ClientMigrationOptions> = {}) {
  const org = await w.serverOrg();
  return runClientMigration({
    transport: w.transport(),
    module: "mig",
    manifest: w.manifest,
    table: "vault",
    direction,
    keyring: w.keyring(),
    org,
    refreshOrg: () => w.serverOrg(),
    minHead: headOf(org),
    shard: "org:acme",
    legacy: { signer: signer(w.ana.master), verifyKt: kt(), timeoutMs: 2000, intervalMs: 5 },
    ...extra,
  });
}

/** Runs the shard's scheduled jobs one at a time until `until()` holds (bounded). */
async function stepUntil(w: MigrationWorld, until: () => Promise<boolean>) {
  for (let i = 0; i < 200 && !(await until()); i++) {
    const next = w.t.scheduled()[0];
    if (!next) break;
    await w.t.runScheduled(next.id);
  }
}

const openHpke = async (w: MigrationWorld, d: Vault) =>
  (await openEnvelope({ doc: { shard: "org:acme", table: "vault", docId: d._id }, envelope: d._e2ee, key: { wkm: "hpke-x25519", secretKey: w.hpkeSecret() }, expect: { scope: "org:acme", wkm: "hpke-x25519" } })).fields as Omit<Vault, "_id" | "_e2ee">;
const openScope = async (w: MigrationWorld, d: Vault, epoch: number) =>
  (await openEnvelope({ doc: { shard: "org:acme", table: "vault", docId: d._id }, envelope: d._e2ee, key: { wkm: "scope-aes-gcm", scopeKey: w.keyring().scopeKey(w.ref(epoch))! }, expect: { scope: "org:acme", wkm: ["scope-aes-gcm"] } })).fields as Omit<Vault, "_id" | "_e2ee">;
const sealKey = (w: MigrationWorld, epoch: number) => ({ wkm: "scope-aes-gcm" as const, scopeKey: w.keyring().scopeKey(w.ref(epoch))! });

/** A vault document a member sealed (scope-aes-gcm, `epoch`): `fields` as given, `files` its file ids. */
async function sealedVault(w: MigrationWorld, epoch: number, make: (seal: (d: { shard: string; table: string; docId: string }, f: Record<string, unknown>) => Promise<E2eeEnvelope>, docId: string) => Promise<{ fields: Record<string, unknown>; files: string[] }>) {
  const id = makeIdMicros("vault", Date.now() * 1000 + nextMicro(), Math.random);
  const doc = { shard: "org:acme", table: "vault", docId: id };
  const seal = (d: typeof doc, fields: Record<string, unknown>) => sealEnvelope({ doc: d, scope: "org:acme", epoch, key: sealKey(w, epoch), fields });
  const { fields, files } = await make(seal, id);
  const env = await sealEnvelope({ doc, scope: "org:acme", epoch, key: sealKey(w, epoch), fields, files });
  await insert(w, { _e2ee: env }, id);
  return id;
}

describe("#203: EMBERF2 in the server-side encrypt (zero-access, path A)", () => {
  it("a reference in clear gets a NEW File DEK and object; a bare id where a reference fits becomes one; a bare v.file() stays EMBERF1", async () => {
    const w = await migrationWorld();
    const report = enc.encode("%PDF-1.7 the quarterly report");
    const refIn = await upload(w, report, { name: "q3.pdf", type: "application/pdf" });
    const a = await insert(w, { title: "a", doc: refIn });
    const b = await insert(w, { title: "b", either: await putFile(w, enc.encode("either in clear")) });
    const c = await insert(w, { title: "c", plain: await putFile(w, enc.encode("bare in clear")) });
    const before = ids(w);
    await w.as("ana").mutation(w.api.mig("start"), { table: "vault", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    expect(await status(w, "encrypt")).toMatchObject({ state: "done", changed: 3 });

    const fa = await openHpke(w, (await get(w, a))!);
    const ref = fa.doc!;
    // Rotated: a new object under a new key and file id (the old key was in clear on the server); its name and type kept.
    expect(ref).toMatchObject({ v: 1, name: "q3.pdf", type: "application/pdf", size: report.length });
    expect(ref.id).not.toBe(refIn.id);
    expect(ref.key).not.toEqual(refIn.key);
    expect(ref.fid).not.toEqual(refIn.fid);
    const blobA = await readFile(w, ref.id);
    expect(sealedFileFormat(blobA)).toBe("EMBERF2");
    expect(await openFileBytes(blobA, ref)).toEqual(report);
    await expect(openFileBytes(blobA, { ...refIn, id: ref.id, sha256: ref.sha256 })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    expect((await get(w, a))!._e2ee!.files).toEqual([ref.id]);

    const fb = await openHpke(w, (await get(w, b))!);
    expect(typeof fb.either).toBe("object");
    const rb = fb.either as E2eeFileRef;
    expect(sealedFileFormat(await readFile(w, rb.id))).toBe("EMBERF2");
    expect(new TextDecoder().decode(await openFileBytes(await readFile(w, rb.id), rb))).toBe("either in clear");

    const fc = await openHpke(w, (await get(w, c))!);
    expect(typeof fc.plain).toBe("string");
    const blobC = await readFile(w, fc.plain!);
    expect(sealedFileFormat(blobC)).toBe("EMBERF1");
    const opened = await openFileBlob(blobC, { doc: { shard: "org:acme", table: "vault", docId: c }, field: "plain", ordinal: 0 }, async (doc, envelope) => (await openEnvelope({ doc, envelope, key: { wkm: "hpke-x25519", secretKey: w.hpkeSecret() }, expect: { scope: "org:acme", wkm: "hpke-x25519" } })).fields);
    expect(new TextDecoder().decode(opened)).toBe("bare in clear");
    // Every object stored is referenced (the originals in clear lost theirs: the GC's).
    expect(orphansSince(w, before)).toEqual([]);
  });

  it("an EMBERF2 object behind a bare v.file() fails closed; what the step had stored for the batch is deleted", async () => {
    const w = await migrationWorld();
    await insert(w, { title: "ok", plain: await putFile(w, enc.encode("fine")) });
    const sealed = await sealFileBytes(enc.encode("a sealed object whose key is nowhere"));
    const bad = await insert(w, { title: "bad", plain: await putFile(w, sealed.sealed, true) });
    const before = ids(w);
    await w.as("ana").mutation(w.api.mig("start"), { table: "vault", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    const st = await status(w, "encrypt");
    expect(st).toMatchObject({ state: "failed", changed: 0 });
    // The server step names the file and the document, as the client runner does (CodeRabbit, #207).
    const fileId = (await get(w, bad))!.plain!;
    expect(st.lastError).toMatch(/^E2eeMigrationFailed: files: /);
    expect(st.lastError).toContain(`file ${fileId} of document ${bad}`);
    expect((await get(w, bad))!._e2ee).toBeUndefined();
    // The first document's sealed object was stored, then deleted with the failed step: nothing new is left.
    expect(fileRows(w).filter((r) => !before.has(r.id))).toEqual([]);
  });

  it("an E2eeFileRef whose object does not open (another key) fails as files, naming the file and the document (#207)", async () => {
    const w = await migrationWorld();
    const good = await upload(w, enc.encode("the real object"));
    const other = await sealFileBytes(enc.encode("an object under another File DEK"));
    // The reference names an object its key does not open: `openFileBytes` refuses it (E2eeDecryptFailed).
    const wrong = { ...good, id: await putFile(w, other.sealed, true), sha256: other.sha256 };
    const doc = await insert(w, { title: "wrong", doc: wrong });
    await w.as("ana").mutation(w.api.mig("start"), { table: "vault", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    const st = await status(w, "encrypt");
    expect(st).toMatchObject({ state: "failed", changed: 0 });
    expect(st.lastError).toMatch(/^E2eeMigrationFailed: files: /);
    expect(st.lastError).toContain(`file ${wrong.id} of document ${doc}`);
    expect((await get(w, doc))!._e2ee).toBeUndefined();
  });
});

describe("#203: the server-side step leaves no orphan sealed object", () => {
  it("a write that loses its CAS: its object is deleted at once; the written ones keep theirs; the next pass seals it again", async () => {
    let edit: string | null = null;
    const w = await migrationWorld({
      commitHook: (ctx, a) => {
        if (edit === null && a.items.length) {
          edit = a.items[0].id as string;
          ctx.db.patch(edit, { title: "edited between the step's read and its commit" });
        }
      },
    });
    for (let i = 0; i < 3; i++) await insert(w, { title: `t${i}`, plain: await putFile(w, enc.encode(`file ${i}`)) });
    const before = ids(w);
    await w.as("ana").mutation(w.api.mig("start"), { table: "vault", direction: "encrypt", batchSize: 10 } as never, ORG as never);
    await stepUntil(w, async () => (await status(w, "encrypt")).batches >= 1);
    expect(edit).not.toBeNull();
    // After the first step: two written (their objects referenced), one conflict (its object gone).
    expect((await all(w)).filter((d) => d._e2ee).length).toBe(2);
    expect(orphansSince(w, before)).toEqual([]);
    expect(fileRows(w).filter((r) => !before.has(r.id)).length).toBe(2);
    await w.t.finishScheduled();
    expect(await status(w, "encrypt")).toMatchObject({ state: "done", changed: 3 });
    expect(orphansSince(w, before)).toEqual([]);
    const fields = await openHpke(w, (await get(w, edit!))!);
    expect(fields.title).toBe("edited between the step's read and its commit");
  });

  it("a commit that throws: every object of the step is deleted, the job fails resumable", async () => {
    let boom = true;
    const w = await migrationWorld({
      commitHook: () => {
        if (boom) throw new Error("lost the shard");
      },
    });
    for (let i = 0; i < 2; i++) await insert(w, { title: `t${i}`, plain: await putFile(w, enc.encode(`file ${i}`)) });
    const before = ids(w);
    await w.as("ana").mutation(w.api.mig("start"), { table: "vault", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    expect((await status(w, "encrypt")).state).toBe("failed");
    expect(fileRows(w).filter((r) => !before.has(r.id))).toEqual([]);
    boom = false;
    await w.as("ana").mutation(w.api.mig("resume"), { table: "vault", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    expect(await status(w, "encrypt")).toMatchObject({ state: "done", changed: 2 });
    expect(orphansSince(w, before)).toEqual([]);
  });
});

describe("#203: EMBERF2 in the client runner (path B)", () => {
  it("rekey: every reference gets a new File DEK and object; an EMBERF1 bare id where a reference fits is upgraded; a bare v.file() stays EMBERF1", async () => {
    const w = await migrationWorld();
    const pdf = enc.encode("%PDF-1.7 contract");
    const ref1 = await upload(w, pdf, { name: "c.pdf" });
    const id = await sealedVault(w, 1, async (seal, docId) => {
      const doc = { shard: "org:acme", table: "vault", docId };
      const either = await putFile(w, await sealFileBlob(enc.encode("legacy either"), { doc, field: "either", ordinal: 0 }, seal), true);
      const plain = await putFile(w, await sealFileBlob(enc.encode("legacy plain"), { doc, field: "plain", ordinal: 0 }, seal), true);
      return { fields: { title: "t", doc: ref1, either, plain }, files: [ref1.id, either, plain] };
    });
    await w.rotate();
    const before = ids(w);
    expect(await runner(w, "rekey")).toMatchObject({ state: "done", changed: 1 });
    const d = (await get(w, id))!;
    expect(d._e2ee!.epoch).toBe(2);
    const f = await openScope(w, d, 2);
    expect(f.doc!.id).not.toBe(ref1.id);
    expect(f.doc!.key).not.toEqual(ref1.key);
    expect(f.doc!.name).toBe("c.pdf");
    expect(await openFileBytes(await readFile(w, f.doc!.id), f.doc!)).toEqual(pdf);
    const either = f.either as E2eeFileRef;
    expect(typeof either).toBe("object");
    expect(new TextDecoder().decode(await openFileBytes(await readFile(w, either.id), either))).toBe("legacy either");
    expect(typeof f.plain).toBe("string");
    const plainBlob = await readFile(w, f.plain!);
    expect(sealedFileFormat(plainBlob)).toBe("EMBERF1");
    const opened = await openFileBlob(plainBlob, { doc: { shard: "org:acme", table: "vault", docId: id }, field: "plain", ordinal: 0 }, async (doc, envelope) => (await openEnvelope({ doc, envelope, key: sealKey(w, 2), expect: { scope: "org:acme", wkm: ["scope-aes-gcm"] } })).fields);
    expect(new TextDecoder().decode(opened)).toBe("legacy plain");
    expect(new Set(d._e2ee!.files)).toEqual(new Set([f.doc!.id, either.id, f.plain!]));
    expect(orphansSince(w, before)).toEqual([]);
  });

  it("an EMBERF2 object behind a bare v.file() of an encrypted document stops the run, naming it", async () => {
    const w = await migrationWorld();
    const stray = await sealFileBytes(enc.encode("someone's EMBERF2 object"));
    const strayId = await putFile(w, stray.sealed, true);
    const id = await sealedVault(w, 1, async () => ({ fields: { title: "t", plain: strayId }, files: [strayId] }));
    await w.rotate();
    await expect(runner(w, "rekey")).rejects.toMatchObject({ data: { reason: "files" } });
    const st = await status(w, "rekey");
    expect(st.state).toBe("failed");
    expect(st.lastError).toContain(`file ${strayId} of document ${id}`);
    expect((await get(w, id))!._e2ee!.epoch).toBe(1);
  });

  it("decrypt: a reference becomes plaintext where a bare id fits; one where only a reference fits is refused (no File DEK left in clear)", async () => {
    const w = await migrationWorld();
    await w.appendOrg({ type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never);
    const r1 = await upload(w, enc.encode("either sealed"));
    const ok = await sealedVault(w, 1, async () => ({ fields: { title: "t", either: r1 }, files: [r1.id] }));
    expect(await runner(w, "decrypt")).toMatchObject({ state: "done", changed: 1 });
    const d = (await get(w, ok))!;
    expect(d._e2ee).toBeUndefined();
    expect(typeof d.either).toBe("string");
    expect(new TextDecoder().decode(await readFile(w, d.either as string))).toBe("either sealed");

    const r2 = await upload(w, enc.encode("a reference-only field"));
    const refused = await sealedVault(w, 1, async () => ({ fields: { title: "t", doc: r2 }, files: [r2.id] }));
    await expect(runner(w, "decrypt")).rejects.toMatchObject({ data: { reason: "files" } });
    const st = await status(w, "decrypt");
    expect(st.state).toBe("failed");
    expect(st.lastError).toContain(`file ${r2.id} of document ${refused}`);
    expect((await get(w, refused))!._e2ee).toBeDefined();
  });

  it("decrypt: a bare EMBERF1 id in a reference-only field is refused (never writes plaintext into a ref-only slot)", async () => {
    const w = await migrationWorld();
    await w.appendOrg({ type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never);
    let bareId = "";
    const refused = await sealedVault(w, 1, async (seal, docId) => {
      bareId = await putFile(w, await sealFileBlob(enc.encode("bare in ref-only"), { doc: { shard: "org:acme", table: "vault", docId }, field: "doc", ordinal: 0 }, seal), true);
      return { fields: { title: "t", doc: bareId }, files: [bareId] };
    });
    const before = ids(w);
    await expect(runner(w, "decrypt")).rejects.toMatchObject({ data: { reason: "files" } });
    const st = await status(w, "decrypt");
    expect(st.state).toBe("failed");
    expect(st.lastError).toContain(`file ${bareId} of document ${refused}`);
    expect((await get(w, refused))!._e2ee).toBeDefined();
    expect(fileRows(w).filter((r) => !before.has(r.id))).toEqual([]);
  });

  it("reshape-fields: a bare EMBERF1 id whose field becomes an E2eeFileRef is upgraded to EMBERF2", async () => {
    const w = await migrationWorld();
    const id = await sealedVault(w, 1, async (seal, docId) => {
      const plain = await putFile(w, await sealFileBlob(enc.encode("reshaped"), { doc: { shard: "org:acme", table: "vault", docId }, field: "plain", ordinal: 0 }, seal), true);
      return { fields: { title: "t", plain }, files: [plain] };
    });
    const vt = w.manifest.tables.vault!;
    // The new schema: `plain` holds an E2eeFileRef (and the payload has a new field: another fields version).
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, fields: [...vt.fields, "note"], files: { ...vt.files, plain: vt.files!.doc! } } } };
    expect(await runner(w, "reshape-fields", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 1 });
    const f = await openScope(w, (await get(w, id))!, 1);
    const ref = f.plain as unknown as E2eeFileRef;
    expect(typeof ref).toBe("object");
    expect(new TextDecoder().decode(await openFileBytes(await readFile(w, ref.id), ref))).toBe("reshaped");
  });

  it("reshape-fields: an E2eeFileRef whose field becomes a bare v.file() fails closed (never drops its id from _e2ee.files)", async () => {
    const w = await migrationWorld();
    const refIn = await upload(w, enc.encode("keep me indexed"));
    const id = await sealedVault(w, 1, async () => ({ fields: { title: "t", doc: refIn }, files: [refIn.id] }));
    const vt = w.manifest.tables.vault!;
    // The new schema narrows `doc` from E2eeFileRef to bare `v.file()`.
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, fields: [...vt.fields, "note"], files: { ...vt.files, doc: vt.files!.plain! } } } };
    await expect(runner(w, "reshape-fields", { manifest: manifest as never })).rejects.toMatchObject({ data: { reason: "files" } });
    const st = await status(w, "reshape-fields");
    expect(st.state).toBe("failed");
    expect(st.lastError).toContain(`file ${refIn.id} of document ${id}`);
    // The original document and its file inventory stay intact.
    expect((await get(w, id))!._e2ee!.files).toEqual([refIn.id]);
  });

  it("reshape-fields: a reference it keeps is checked first: one whose object is truncated stops the run, naming it (#207)", async () => {
    const w = await migrationWorld();
    const s = await sealFileBytes(enc.encode("a file whose object lost its tail"));
    const truncated = fileRef(s.file, { storageId: await putFile(w, s.sealed.slice(0, s.sealed.length - 16), true), sha256: s.sha256 });
    const id = await sealedVault(w, 1, async () => ({ fields: { title: "t", doc: truncated }, files: [truncated.id] }));
    const vt = w.manifest.tables.vault!;
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, fields: [...vt.fields, "note"] } } };
    await expect(runner(w, "reshape-fields", { manifest: manifest as never })).rejects.toMatchObject({ data: { reason: "files" } });
    const st = await status(w, "reshape-fields");
    expect(st.state).toBe("failed");
    expect(st.lastError).toContain(`file ${truncated.id} of document ${id}`);
    expect((await get(w, id))!._e2ee!.fv).toBeUndefined();
  });

  it("reshape-fields: a v.file() field that becomes an E2eeFileRef under the same field names is still converted (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const fv = fieldsVersion(vt.fields);
    // Documents already sealed under this field list (`fv`), one with a bare EMBERF1 id, one with no file.
    const sealedFv = async (make: (seal: (d: { shard: string; table: string; docId: string }, f: Record<string, unknown>) => Promise<E2eeEnvelope>, docId: string) => Promise<{ fields: Record<string, unknown>; files: string[] }>) => {
      const id = makeIdMicros("vault", Date.now() * 1000 + nextMicro(), Math.random);
      const doc = { shard: "org:acme", table: "vault", docId: id };
      const { fields, files } = await make((d, f) => sealEnvelope({ doc: d, scope: "org:acme", epoch: 1, key: sealKey(w, 1), fields: f }), id);
      await insert(w, { _e2ee: await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: sealKey(w, 1), fields, ...(files.length ? { files } : {}), fv }) }, id);
      return id;
    };
    const id = await sealedFv(async (seal, docId) => {
      const plain = await putFile(w, await sealFileBlob(enc.encode("same names"), { doc: { shard: "org:acme", table: "vault", docId }, field: "plain", ordinal: 0 }, seal), true);
      return { fields: { title: "t", plain }, files: [plain] };
    });
    const untouched = await sealedFv(async () => ({ fields: { title: "no file" }, files: [] }));
    const kc = (await get(w, untouched))!._e2ee!.kc;
    // The new schema: only `plain`'s shape changes (an E2eeFileRef); the field names, so `fv`, stay.
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, plain: vt.files!.doc! } } } };
    expect(await runner(w, "reshape-fields", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 1 });
    const f = await openScope(w, (await get(w, id))!, 1);
    const ref = f.plain as unknown as E2eeFileRef;
    expect(typeof ref).toBe("object");
    expect(new TextDecoder().decode(await openFileBytes(await readFile(w, ref.id), ref))).toBe("same names");
    expect((await get(w, id))!._e2ee!.files).toEqual([ref.id]);
    // A document whose files already fit is left alone (same envelope).
    expect((await get(w, untouched))!._e2ee!.kc).toEqual(kc);
  });

  it("a string a non-file member of a reference union takes (a sentinel) stays that member's, never read as a file (#207)", async () => {
    const w = await migrationWorld();
    const sentinel = "a".repeat(32);
    const vt = w.manifest.tables.vault!;
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, either: { kind: "union", members: [vt.files!.doc!, { kind: "literal", value: sentinel }] } } } } };
    const id = await sealedVault(w, 1, async () => ({ fields: { title: "t", either: sentinel }, files: [] }));
    await w.rotate();
    expect(await runner(w, "rekey", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 1 });
    const d = (await get(w, id))!;
    expect(d._e2ee!.epoch).toBe(2);
    expect((await openScope(w, d, 2)).either).toBe(sentinel);
    expect(d._e2ee!.files ?? []).toEqual([]);
  });

  it("an object with the reference's fields plus others: its reference is rotated, its other fields kept and walked (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const refShape = vt.files!.doc! as { kind: "object"; fields: Record<string, unknown> };
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, doc: { kind: "object", fields: { ...refShape.fields, caption: { shape: { kind: "string" }, optional: true }, attachment: { shape: { kind: "file" }, optional: true } } } } } } };
    const ref1 = await upload(w, enc.encode("the main file"), { name: "main.pdf" });
    const attachment = await putFile(w, enc.encode("the app's own attachment"));
    const id = await sealedVault(w, 1, async () => ({ fields: { title: "t", doc: { ...ref1, caption: "Q3", attachment } }, files: [ref1.id, attachment] }));
    await w.rotate();
    expect(await runner(w, "rekey", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 1 });
    const d = (await get(w, id))!;
    expect(d._e2ee!.epoch).toBe(2);
    const f = (await openScope(w, d, 2)).doc as unknown as E2eeFileRef & { caption: string; attachment: string };
    // The reference rotated (a new object and File DEK), its own extra fields kept, the app's attachment as it was.
    expect(f.id).not.toBe(ref1.id);
    expect(f.key).not.toEqual(ref1.key);
    expect(f).toMatchObject({ name: "main.pdf", caption: "Q3", attachment });
    expect(new TextDecoder().decode(await openFileBytes(await readFile(w, f.id), f))).toBe("the main file");
    expect(new Set(d._e2ee!.files)).toEqual(new Set([f.id, attachment]));
  });

  it("a union of two extended references: the member whose own fields the stored reference has is the one walked (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const ref = vt.files!.doc! as { kind: "object"; fields: Record<string, unknown> };
    const ext = (k: string) => ({ kind: "object", fields: { ...ref.fields, [k]: { shape: { kind: "string" }, optional: false } } });
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, either: { kind: "union", members: [ext("a"), ext("b")] } } } } };
    const r1 = await upload(w, enc.encode("second member's"));
    const id = await sealedVault(w, 1, async () => ({ fields: { title: "t", either: { ...r1, b: "B" } }, files: [r1.id] }));
    await w.rotate();
    expect(await runner(w, "rekey", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 1 });
    const d = (await get(w, id))!;
    const f = (await openScope(w, d, 2)).either as unknown as E2eeFileRef & { b: string };
    expect(f.id).not.toBe(r1.id);
    expect(f.b).toBe("B");
    expect(d._e2ee!.files).toEqual([f.id]);
  });

  it("reshape-fields: a nested v.file() of a union member that becomes an E2eeFileRef (same field names) is converted, not skipped (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const fv = fieldsVersion(vt.fields);
    const member = (attachment: unknown) => ({ kind: "object", fields: { kind: { shape: { kind: "literal", value: "file" }, optional: false }, attachment: { shape: attachment, optional: false } } });
    const text = { kind: "object", fields: { kind: { shape: { kind: "literal", value: "text" }, optional: false }, text: { shape: { kind: "string" }, optional: false } } };
    // The field names stay (same `fv`); only the member's nested `attachment` changes from v.file() to an E2eeFileRef.
    const after = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, either: { kind: "union", members: [member(vt.files!.doc!), text] } } } } };
    const docId = makeIdMicros("vault", Date.now() * 1000 + 7, Math.random);
    const doc = { shard: "org:acme", table: "vault", docId };
    const seal = (d: typeof doc, f: Record<string, unknown>) => sealEnvelope({ doc: d, scope: "org:acme", epoch: 1, key: sealKey(w, 1), fields: f });
    const att = await putFile(w, await sealFileBlob(enc.encode("nested"), { doc, field: "either", ordinal: 0 }, seal), true);
    await insert(w, { _e2ee: await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: sealKey(w, 1), fields: { title: "t", either: { kind: "file", attachment: att } }, files: [att], fv }) }, docId);
    expect(await runner(w, "reshape-fields", { manifest: after as never })).toMatchObject({ state: "done", changed: 1 });
    const d = (await get(w, docId))!;
    const got = (await openScope(w, d, 1)).either as unknown as { kind: string; attachment: E2eeFileRef };
    expect(got.kind).toBe("file");
    expect(typeof got.attachment).toBe("object");
    expect(new TextDecoder().decode(await openFileBytes(await readFile(w, got.attachment.id), got.attachment))).toBe("nested");
    expect(d._e2ee!.files).toEqual([got.attachment.id]);
  });

  it("a value no union member takes, holding a file: refused (never sealed with the file out of the inventory) (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const only = { kind: "object", fields: { kind: { shape: { kind: "literal", value: "text" }, optional: false }, text: { shape: { kind: "string" }, optional: false } } };
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, either: { kind: "union", members: [only, { kind: "file" }] } } } } };
    const r1 = await upload(w, enc.encode("unreachable layout"));
    const id = await sealedVault(w, 1, async () => ({ fields: { title: "t", either: { kind: "gone", ref: r1 } }, files: [r1.id] }));
    await w.rotate();
    await expect(runner(w, "rekey", { manifest: manifest as never })).rejects.toMatchObject({ data: { reason: "files" } });
    expect((await status(w, "rekey")).lastError).toContain(`file ${r1.id} of document ${id}`);
    expect((await get(w, id))!._e2ee!.epoch).toBe(1);
  });

  it("an extended reference declaring a field before `id`: its EMBERF1 file keeps the slot it was sealed at (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const ref = vt.files!.doc! as { kind: "object"; fields: Record<string, unknown> };
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, doc: { kind: "object", fields: { attachment: { shape: { kind: "file" }, optional: true }, ...ref.fields } } } } } };
    const r1 = await upload(w, enc.encode("main"));
    let att = "";
    const id = await sealedVault(w, 1, async (seal, docId) => {
      // Sealed where a plain object walk puts it: `attachment` comes first, ordinal 0.
      att = await putFile(w, await sealFileBlob(enc.encode("first field"), { doc: { shard: "org:acme", table: "vault", docId }, field: "doc", ordinal: 0 }, seal), true);
      return { fields: { title: "t", doc: { ...r1, attachment: att } }, files: [att, r1.id] };
    });
    await w.rotate();
    expect(await runner(w, "rekey", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 1 });
    const d = (await get(w, id))!;
    const f = (await openScope(w, d, 2)).doc as unknown as E2eeFileRef & { attachment: string };
    expect(f.id).not.toBe(r1.id);
    const blob = await readFile(w, f.attachment);
    const opened = await openFileBlob(blob, { doc: { shard: "org:acme", table: "vault", docId: id }, field: "doc", ordinal: 0 }, async (doc, envelope) => (await openEnvelope({ doc, envelope, key: sealKey(w, 2), expect: { scope: "org:acme", wkm: ["scope-aes-gcm"] } })).fields);
    expect(new TextDecoder().decode(opened)).toBe("first field");
    expect(new Set(d._e2ee!.files)).toEqual(new Set([f.id, f.attachment]));
  });

  it("reshape-fields: a v.file() that becomes a reference the runner cannot complete (a required field of its own) is refused (#207)", async () => {
    const w = await migrationWorld();
    let bare = "";
    const id = await sealedVault(w, 1, async (seal, docId) => {
      bare = await putFile(w, await sealFileBlob(enc.encode("needs a caption"), { doc: { shard: "org:acme", table: "vault", docId }, field: "plain", ordinal: 0 }, seal), true);
      return { fields: { title: "t", plain: bare }, files: [bare] };
    });
    const vt = w.manifest.tables.vault!;
    const ref = vt.files!.doc! as { kind: "object"; fields: Record<string, unknown> };
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, fields: [...vt.fields, "note"], files: { ...vt.files, plain: { kind: "object", fields: { ...ref.fields, caption: { shape: { kind: "string" }, optional: false } } } } } } };
    await expect(runner(w, "reshape-fields", { manifest: manifest as never })).rejects.toMatchObject({ data: { reason: "files" } });
    expect((await status(w, "reshape-fields")).lastError).toContain(`file ${bare} of document ${id}`);
    expect((await get(w, id))!._e2ee!.files).toEqual([bare]);
  });

  it("a union member that takes an inventoried file id as text never hides it: refused; a string the inventory does not list stays text (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const fv = fieldsVersion(vt.fields);
    const asText = { kind: "object", fields: { attachment: { shape: { kind: "string" }, optional: false } } };
    const asRef = { kind: "object", fields: { attachment: { shape: vt.files!.doc!, optional: false } } };
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, either: { kind: "union", members: [asText, asRef] } } } } };
    const sealedFv = async (make: (seal: (d: { shard: string; table: string; docId: string }, f: Record<string, unknown>) => Promise<E2eeEnvelope>, docId: string) => Promise<{ fields: Record<string, unknown>; files: string[] }>) => {
      const docId = makeIdMicros("vault", Date.now() * 1000 + nextMicro(), Math.random);
      const doc = { shard: "org:acme", table: "vault", docId };
      const { fields, files } = await make((d, f) => sealEnvelope({ doc: d, scope: "org:acme", epoch: 1, key: sealKey(w, 1), fields: f }), docId);
      await insert(w, { _e2ee: await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: sealKey(w, 1), fields, ...(files.length ? { files } : {}), fv }) }, docId);
      return docId;
    };
    // Text the inventory does not list: left alone (same fields version, nothing to do).
    await sealedFv(async () => ({ fields: { title: "t", either: { attachment: "just text" } }, files: [] }));
    expect(await runner(w, "reshape-fields", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 0 });
    let att = "";
    const id = await sealedFv(async (seal, docId) => {
      att = await putFile(w, await sealFileBlob(enc.encode("hidden as text"), { doc: { shard: "org:acme", table: "vault", docId }, field: "either", ordinal: 0 }, seal), true);
      return { fields: { title: "t", either: { attachment: att } }, files: [att] };
    });
    await expect(runner(w, "reshape-fields", { manifest: manifest as never, restart: true })).rejects.toMatchObject({ data: { reason: "files" } });
    expect((await status(w, "reshape-fields")).lastError).toContain(`file ${att} of document ${id}`);
  });

  it("the same inventoried id in a visited v.file() and in a position a member takes as text: counted per position, refused (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const fv = fieldsVersion(vt.fields);
    const asText = { kind: "object", fields: { attachment: { shape: { kind: "string" }, optional: false } } };
    const asRef = { kind: "object", fields: { attachment: { shape: vt.files!.doc!, optional: false } } };
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, either: { kind: "object", fields: { first: { shape: { kind: "file" }, optional: false }, second: { shape: { kind: "union", members: [asText, asRef] }, optional: false } } } } } } };
    const docId = makeIdMicros("vault", Date.now() * 1000 + 11, Math.random);
    const doc = { shard: "org:acme", table: "vault", docId };
    const seal = (d: typeof doc, f: Record<string, unknown>) => sealEnvelope({ doc: d, scope: "org:acme", epoch: 1, key: sealKey(w, 1), fields: f });
    const att = await putFile(w, await sealFileBlob(enc.encode("twice"), { doc, field: "either", ordinal: 0 }, seal), true);
    await insert(w, { _e2ee: await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: sealKey(w, 1), fields: { title: "t", either: { first: att, second: { attachment: att } } }, files: [att], fv }) }, docId);
    // Same field names (same `fv`): only a file out of place makes the reshape touch it, and the second one is.
    await expect(runner(w, "reshape-fields", { manifest: manifest as never })).rejects.toMatchObject({ data: { reason: "files" } });
    expect((await status(w, "reshape-fields")).lastError).toContain(`file ${att} of document ${docId}`);
  });

  it("a reference whose schema fixes its chunk size keeps it when rotated; one that does not fit the position is refused (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const ref = vt.files!.doc! as { kind: "object"; fields: Record<string, { shape: unknown; optional: boolean }> };
    const fixed = { kind: "object", fields: { ...ref.fields, chunk: { shape: { kind: "literal", value: 65536 }, optional: false } } };
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, files: { ...vt.files, doc: fixed } } } };
    const bytes = enc.encode("x".repeat(200_000));
    const s = await sealFileBytes(bytes, { chunkSize: 65536 });
    const small = fileRef(s.file, { storageId: await putFile(w, s.sealed, true), sha256: s.sha256 });
    const id = await sealedVault(w, 1, async () => ({ fields: { title: "t", doc: small }, files: [small.id] }));
    await w.rotate();
    expect(await runner(w, "rekey", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 1 });
    const f = (await openScope(w, (await get(w, id))!, 2)).doc as unknown as E2eeFileRef;
    expect(f.id).not.toBe(small.id);
    expect(f.chunk).toBe(65536);
    expect(await openFileBytes(await readFile(w, f.id), f)).toEqual(bytes);

    // A stored reference of another chunk size than the position fixes cannot be made to fit: refused, named.
    const w2 = await migrationWorld();
    const big = await upload(w2, enc.encode("default chunk"));
    const id2 = await sealedVault(w2, 1, async () => ({ fields: { title: "t", doc: big }, files: [big.id] }));
    await w2.rotate();
    await expect(runner(w2, "rekey", { manifest: manifest as never })).rejects.toMatchObject({ data: { reason: "files" } });
    expect((await status(w2, "rekey")).lastError).toContain(`file ${big.id} of document ${id2}`);
    expect((await get(w2, id2))!._e2ee!.epoch).toBe(1);
  });

  it("reshape-fields keeps an extended reference (its own fields checked, its other fields kept) (#207)", async () => {
    const w = await migrationWorld();
    const vt = w.manifest.tables.vault!;
    const ref = vt.files!.doc! as { kind: "object"; fields: Record<string, unknown> };
    const extended = { kind: "object", fields: { ...ref.fields, caption: { shape: { kind: "string" }, optional: false } } };
    const r1 = await upload(w, enc.encode("kept as it is"));
    const id = await sealedVault(w, 1, async () => ({ fields: { title: "t", doc: { ...r1, caption: "text" } }, files: [r1.id] }));
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, fields: [...vt.fields, "note"], files: { ...vt.files, doc: extended } } } };
    expect(await runner(w, "reshape-fields", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 1 });
    const d = (await get(w, id))!;
    const f = (await openScope(w, d, 1)).doc as unknown as E2eeFileRef & { caption: string };
    expect(f).toMatchObject({ id: r1.id, caption: "text" });
    expect(d._e2ee!.files).toEqual([r1.id]);
  });

  it("reshape-fields: a v.file() that becomes v.union(E2eeFileRef, v.string()) keeps its file in the inventory; a string the envelope never listed stays a string (#207)", async () => {
    const w = await migrationWorld();
    const sentinel = "b".repeat(32);
    let bare = "";
    const id = await sealedVault(w, 1, async (seal, docId) => {
      bare = await putFile(w, await sealFileBlob(enc.encode("tracked"), { doc: { shard: "org:acme", table: "vault", docId }, field: "plain", ordinal: 0 }, seal), true);
      return { fields: { title: "t", plain: bare }, files: [bare] };
    });
    const other = await sealedVault(w, 1, async () => ({ fields: { title: "u", plain: sentinel }, files: [] }));
    const vt = w.manifest.tables.vault!;
    const manifest = { ...w.manifest, tables: { ...w.manifest.tables, vault: { ...vt, fields: [...vt.fields, "note"], files: { ...vt.files, plain: { kind: "union", members: [vt.files!.doc!, { kind: "string" }] } } } } };
    expect(await runner(w, "reshape-fields", { manifest: manifest as never })).toMatchObject({ state: "done", changed: 2 });
    const d = (await get(w, id))!;
    const ref = (await openScope(w, d, 1)).plain as unknown as E2eeFileRef;
    expect(typeof ref).toBe("object");
    expect(new TextDecoder().decode(await openFileBytes(await readFile(w, ref.id), ref))).toBe("tracked");
    expect(d._e2ee!.files).toEqual([ref.id]);
    const o = (await get(w, other))!;
    expect((await openScope(w, o, 1)).plain).toBe(sentinel);
    expect(o._e2ee!.files ?? []).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ N3

const ORG_LINKS = makeFunctionReference("mig:orgLinks") as never;
const servedLinks = async (w: MigrationWorld) => (await collectSigchainPages("org", async (fromSeq) => (await w.as("ana").query(ORG_LINKS, { fromSeq } as never, ORG as never)) as SigchainPage | null))!.links;
const item = (w: MigrationWorld, docId: string) => w.as("ana").query(w.api.notes.item!, { docId } as never, ORG as never) as Promise<{ envelope: E2eeEnvelope; grants: Array<SignedGrant & { gid: string }> }>;
const noteStatus = (w: MigrationWorld) => status(w, "rekey", "notes");

/** A grant body re-signed by ana without its DEK proof (a release before PR 7), its wrap changed by `tamper`. */
function proofless(w: MigrationWorld, grant: SignedGrant, tamper: "flip" | "short" | "none"): SignedGrant {
  let body = grant.body.slice(0, -36);
  const wrap = parseGrant(grant).wrap;
  const at = (() => {
    for (let i = 4; i + wrap.length <= body.length; i++) if (wrap.every((b, j) => body[i + j] === b)) return i;
    throw new Error("wrap not found");
  })();
  if (tamper === "flip") {
    body = new Uint8Array(body);
    body[at + 40]! ^= 0xff;
  } else if (tamper === "short") {
    // Length prefix (u32, big endian) one less and the last byte of the wrap gone: well framed, never unwraps.
    const shorter = new Uint8Array(body.length - 1);
    shorter.set(body.subarray(0, at + wrap.length - 1));
    shorter.set(body.subarray(at + wrap.length), at + wrap.length - 1);
    new DataView(shorter.buffer).setUint32(at - 4, wrap.length - 1);
    body = shorter;
  }
  const out = { body, sig: sign(w.ana.master.suite, w.ana.master.secretKey, "ember-e2ee:v1:grant", body) };
  expect(parseGrant(out).proof).toBeUndefined();
  return out;
}

/**
 * Generation 1 published `org:acme` epoch 1 only; the reset to generation 2 publishes epochs 1 and 2, then 3. A
 * document of generation 2 (epoch 2), and the operator's keyring holds generation 2's keys only (generation 1's are
 * gone). `grants` are scope grants of generation 2 for that document (epoch `epoch`, wrap tampered as asked).
 */
async function resetWorld(grants: Array<{ epoch: number; tamper: "flip" | "short" | "none" }>) {
  const w = await migrationWorld();
  const last = (await servedLinks(w)).at(-1) as SignedLink;
  const root2 = generateSigningKeyPair("classic");
  const gen2: SignedLink[] = [];
  append(gen2, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ana", creatorMasterKey: pub(w.ana.master), replaces: linkRef(last, "org"), approvers: [] }, [signer(root2), signer(w.ana.master)], { chainGen: 2, seq: 1, prevHash: null });
  append(gen2, "org", "acme", memberKey(w.bob), [signer(w.ana.master)]);
  const keyring = new E2eeKeyring();
  const secrets = new Map<number, Uint8Array>();
  const ref2 = (epoch: number) => ({ orgId: "acme", chainGen: 2, scope: "org:acme", epoch });
  const rotate2 = (list: SignedLink[], epoch: number) => {
    const s = newScopeSecret();
    secrets.set(epoch, s);
    keyring.addScope(ref2(epoch), s, "x25519");
    append(list, "org", "acme", { type: "rotate_org_epoch", epoch, publicKey: scopePublicKey(s, "x25519", ref2(epoch)) }, [signer(w.ana.master)]);
  };
  rotate2(gen2, 1);
  rotate2(gen2, 2);
  for (const l of gen2) await w.as("ana").mutation(makeFunctionReference("chain:appendOrg") as never, { link: l } as never, ORG as never);
  const view = async () => ({ ...verifyOrgSigchain(await servedLinks(w), { orgId: "acme", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "out-of-band" } }), ktStatus: "verified", pendingLinks: 0 }) as TrustedOrgChain;
  const g2 = await view();
  expect(g2.state.chainGen).toBe(2);
  // The document, sealed under generation 2's epoch 2.
  const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
  const doc = { shard: "org:acme", table: "notes", docId: id };
  const key = { wkm: "scope-aes-gcm" as const, scopeKey: keyring.scopeKey(ref2(2))! };
  const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 2, key, fields: { title: "t", body: "b" } });
  await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
  const dek = await unwrapDek(envelopeContext(doc, env), env, key);
  const gids: string[] = [];
  for (const g of grants) {
    const made = await createGrant({ org: "acme", item: doc, kc: env.kc, dek, to: { kind: "scope", scope: "org:acme", epoch: g.epoch, scopeKey: keyring.scopeKey(ref2(g.epoch))! }, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: g2 });
    await w.as("ana").mutation(w.api.notes.share!, { docId: id, grant: proofless(w, made.grant, g.tamper) } as never, ORG as never);
    gids.push(made.gid);
  }
  // Generation 2 moves on to epoch 3: the document needs a rekey.
  const more: SignedLink[] = [];
  const head = g2.state;
  {
    const s = newScopeSecret();
    keyring.addScope(ref2(3), s, "x25519");
    const { signLink } = await import("../../src/sigchain.ts");
    more.push(signLink({ chain: "org", entity: "acme", chainGen: 2, seq: head.seq + 1, prevHash: head.head, time: Date.now(), event: { type: "rotate_org_epoch", epoch: 3, publicKey: scopePublicKey(s, "x25519", ref2(3)) }, signers: [signer(w.ana.master)] }));
  }
  for (const l of more) await w.as("ana").mutation(makeFunctionReference("chain:appendOrg") as never, { link: l } as never, ORG as never);
  const org = await view();
  const run = (o: { transport?: ClientMigrationOptions["transport"]; drop?: string[]; extra?: Partial<ClientMigrationOptions> } = {}) =>
    runClientMigration({
      transport: o.transport ?? w.transport(),
      module: "mig",
      manifest: w.manifest,
      table: "notes",
      direction: "rekey",
      shard: "org:acme",
      keyring,
      org,
      refreshOrg: view,
      minHead: headOf(org),
      legacy: { signer: signer(w.ana.master), verifyKt: kt(2), timeoutMs: 2000, intervalMs: 5 },
      grants: { grantor: { userId: "ana", signer: signer(w.ana.master) }, ...(o.drop ? { drop: o.drop } : {}) },
      ...o.extra,
    });
  return { w, id, gids, run };
}

describe("#203 N3: liveness after a reset with an unproved scope grant", () => {
  it("a wrap that can never unwrap (wrong length) is dropped, even where a generation's key is missing", async () => {
    const { w, id, run } = await resetWorld([{ epoch: 1, tamper: "short" }]);
    expect(await run()).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, id)).grants).toEqual([]);
  });

  it("an epoch no older generation published (generation 1 never had epoch 2) never halts the run: dropped", async () => {
    const { w, id, run } = await resetWorld([{ epoch: 2, tamper: "flip" }]);
    expect(await run()).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, id)).grants).toEqual([]);
  });

  it("when the older generation cannot be read (or does not chain to the reset), the conservative rule holds: the run stops", async () => {
    const { w, id, run } = await resetWorld([{ epoch: 2, tamper: "flip" }]);
    const base = w.transport();
    const transport = { ...base, query: (fn: string, a: Record<string, unknown>) => (fn === "mig:orgLinks" && a.chainGen === 1 ? Promise.resolve(null) : base.query(fn, a)) };
    await expect(run({ transport })).rejects.toMatchObject({ data: { reason: "grants" } });
    expect((await noteStatus(w)).lastError).toContain("is not in the keyring");
    expect((await item(w, id)).grants).toHaveLength(1);
  });

  it("a key the keyring holds opens the wrap: the older generation's links are never read (#207)", async () => {
    const { w, id, gids, run } = await resetWorld([{ epoch: 2, tamper: "none" }]);
    const base = w.transport();
    let older = 0;
    // A query for generation 1's links that never settles: the run must not wait on it.
    const transport = { ...base, query: (fn: string, a: Record<string, unknown>) => (fn === "mig:orgLinks" && a.chainGen === 1 ? (older++, new Promise<never>(() => {})) : base.query(fn, a)) };
    expect(await run({ transport })).toMatchObject({ state: "done", changed: 1 });
    expect(older).toBe(0);
    expect((await item(w, id)).grants.map((g) => g.gid)).toEqual(gids);
  });

  it("an older generation's links that never arrive count as unreadable after historyTimeoutMs: the conservative rule, not a hang (#207)", async () => {
    const { w, id, run } = await resetWorld([{ epoch: 2, tamper: "flip" }]);
    const base = w.transport();
    const transport = { ...base, query: (fn: string, a: Record<string, unknown>) => (fn === "mig:orgLinks" && a.chainGen === 1 ? new Promise<never>(() => {}) : base.query(fn, a)) };
    await expect(run({ transport, extra: { historyTimeoutMs: 50 } })).rejects.toMatchObject({ data: { reason: "grants" } });
    expect((await noteStatus(w)).lastError).toContain("is not in the keyring");
    expect((await item(w, id)).grants).toHaveLength(1);
  });

  it("an epoch generation 1 DID publish, its key gone: the run stops (the grant may be real); --drop-grant <gid> drops that one, other grants kept", async () => {
    const { w, id, gids, run } = await resetWorld([
      { epoch: 1, tamper: "flip" },
      { epoch: 2, tamper: "none" },
    ]);
    await expect(run()).rejects.toMatchObject({ data: { reason: "grants" } });
    const st = await noteStatus(w);
    expect(st.lastError).toContain(`grant ${gids[0]} of document ${id}`);
    expect(st.lastError).toContain(`--drop-grant ${gids[0]}`);
    // Without --all-documents: only that grant goes; the one that proves the old DEK follows the document.
    expect(await run({ drop: [gids[0]!] })).toMatchObject({ state: "done", changed: 1 });
    const left = (await item(w, id)).grants;
    expect(left.map((g) => g.gid)).toEqual([gids[1]]);
    expect(parseGrant(left[0]!).target).toEqual({ kind: "scope", scope: "org:acme", epoch: 3 });
  });
});

describe("#207: the app's migrations tab over E2eeMigrations.functions()", () => {
  it("its columns are fields the list returns, and its row actions call start / pause / resume / cancel with the row's { table, direction }", async () => {
    const w = await migrationWorld();
    await insert(w, { title: "t" });
    const fns = { list: w.api.mig("list"), start: w.api.mig("start"), resume: w.api.mig("resume"), pause: w.api.mig("pause"), cancel: w.api.mig("cancel") };
    const tab = e2eeMigrationsTab(fns as never);
    const block = tab.blocks[0] as unknown as { columns: Array<{ path: string }>; rowActions: Array<{ id: string; fn: unknown; fromRow: Record<string, string> }> };
    await w.as("ana").mutation(w.api.mig("start"), { table: "vault", direction: "encrypt" } as never, ORG as never);
    const list = async () => (await w.as("ana").query(w.api.mig("list"), {} as never, ORG as never)) as Array<Record<string, unknown>>;
    const row = (await list()).find((r) => r.name === "vault:encrypt")!;
    // Every column but the optional `lastError` is a field of the row (`direction` and `updatedAt` included).
    for (const c of block.columns) if (c.path !== "lastError") expect(Object.hasOwn(row, c.path)).toBe(true);
    const act = async (id: string) => {
      const a = block.rowActions.find((x) => x.id === id)!;
      const args = Object.fromEntries(Object.entries(a.fromRow).map(([k, path]) => [k, row[path]]));
      expect(args).toEqual({ table: "vault", direction: "encrypt" });
      await w.as("ana").mutation(a.fn as never, args as never, ORG as never);
      return (await list()).find((r) => r.name === "vault:encrypt")!.state;
    };
    expect(await act("pause")).toBe("paused");
    expect(await act("resume")).toBe("running");
    expect(await act("cancel")).toBe("canceled");
    expect(await act("start")).toBe("running");
  });
});

describe("#203 (S6): purgeAudit, the table's plaintext history out of the app's audit log", () => {
  const purge = (w: MigrationWorld, a: Record<string, unknown>) => w.as("ana").action(makeFunctionReference("pubfiles:purgeAudit") as never, { a } as never, ORG as never);
  it("only once the table's encrypt is done; the table's encrypted fields are what it redacts; rows, then archives", async () => {
    const w = await migrationWorld({ audit: true });
    await insert(w, { title: "t" });
    await expect(purge(w, { table: "vault", mode: "redact" })).rejects.toMatchObject({ data: { reason: "state" } });
    await w.as("ana").mutation(w.api.mig("start"), { table: "vault", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    expect(await purge(w, { table: "vault", mode: "redact", cursor: null })).toMatchObject({ done: false, cursor: "next" });
    expect(await purge(w, { table: "vault", mode: "redact", cursor: "next" })).toMatchObject({ done: true });
    expect(await purge(w, { table: "vault", mode: "delete", archives: true })).toMatchObject({ done: true, rows: 1 });
    expect(w.auditCalls).toEqual([
      { fn: "redactTable", args: { table: "vault", mode: "redact", fields: ["title", "doc", "either", "plain"], cursor: null } },
      { fn: "redactTable", args: { table: "vault", mode: "redact", fields: ["title", "doc", "either", "plain"], cursor: "next" } },
      // The shard's rows are purged (the last page): its pending archive batch is settled before any archive scrub (#207).
      { fn: "settlePending", args: {} },
      { fn: "scrubArchives", args: { table: "vault", mode: "delete", fields: ["title", "doc", "either", "plain"], cursor: null } },
    ]);
  });

  it("without the app's audit log: E2eeMigrationFailed { audit }", async () => {
    const w = await migrationWorld();
    await expect(purge(w, { table: "vault", mode: "redact" })).rejects.toMatchObject({ data: { reason: "audit" } });
  });

  it("an audit log that cannot settle its pending archive batch (no settlePending) is refused before anything is purged (#207)", async () => {
    const w = await migrationWorld({ audit: "no-settle" });
    await insert(w, { title: "t" });
    await w.as("ana").mutation(w.api.mig("start"), { table: "vault", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    for (const archives of [false, true]) await expect(purge(w, { table: "vault", mode: "redact", archives })).rejects.toMatchObject({ data: { reason: "audit" } });
    expect(w.auditCalls).toEqual([]);
  });
});

// Unused in some branches: keeps the type import honest.
export type { Note };
