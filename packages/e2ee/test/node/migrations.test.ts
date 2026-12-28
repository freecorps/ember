// `ember e2ee migrate` over the real engine (`emberTest`, node:sqlite; docs/design/e2ee.md §7.2, PR 7): the
// zero-access server-side `encrypt` (workpool steps, CAS on the document's digest, pause / resume, R2 files), the
// client runners (`decrypt`, `encrypt` into scope-aes-gcm, `reseal-scope`, `rekey` with its grants, `upgrade-pq`,
// `reshape-fields`), the `legacy_import` published and witnessed before the writes, and the proofs the server serves.
import { anyApi, makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { openEnvelope, sealEnvelope } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { createGrant, createLinkGrant, openSharedItem, parseGrant } from "../../src/grants.ts";
import { checkLegacyImport, legacyImportDigest } from "../../src/legacy-import.ts";
import { fieldsVersion, openFileBlob, runClientMigration, type ClientMigrationOptions, type E2eeMigrationStatus } from "../../src/migrations.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { append, makeOrg, makeUser, memberKey, pub, signer } from "../chains.ts";
import { collectSigchainPages, signingKeyId, signLink, verifyOrgSigchain, verifyUserSigchain, type SigchainPage, type SignedLink } from "../../src/sigchain.ts";
import { migrationWorld, nextMicro, ORG, type MigrationWorld } from "./migration-app.ts";
import { E2EE_COMPONENT_LIMITS, MIGRATION_MAX_PASSES } from "../../src/component.ts";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { E2eeKeyring, newScopeSecret, scopePublicKey, sealForMembers, sealKeybox } from "../../src/keys.ts";
import { loadHistoricalKeyboxes } from "../../src/custody/org-recovery.ts";

const enc = new TextEncoder();
type Note = { _id: string; _creationTime: number; title?: string; body?: string; attachments?: string[]; tag?: string; _e2ee?: E2eeEnvelope };

const status = (w: MigrationWorld, direction: string) => w.as("ana").query(w.api.mig("status"), { table: "notes", direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;
const all = (w: MigrationWorld) => w.as("ana").query(w.api.notes.all!, {} as never, ORG as never) as Promise<Note[]>;
const get = (w: MigrationWorld, id: string) => w.as("ana").query(w.api.notes.get!, { id } as never, ORG as never) as Promise<Note | null>;
const insert = (w: MigrationWorld, doc: Record<string, unknown>, id?: string) => w.as("ana").mutation(w.api.notes.insert!, { doc, ...(id ? { id } : {}) } as never, ORG as never) as Promise<string>;
const patch = (w: MigrationWorld, id: string, doc: Record<string, unknown>) => w.as("ana").mutation(w.api.notes.patch!, { id, doc } as never, ORG as never);
const putFile = (w: MigrationWorld, bytes: Uint8Array) => w.transport().action("mig:writeFile", { bytes, sealed: false }) as Promise<string>;
const readFile = (w: MigrationWorld, id: string) => w.transport().action("mig:readFile", { id }) as Promise<Uint8Array | null>;

/** Opens what the server-side `encrypt` sealed (zero-access: the scope's private key). */
async function openHpke(w: MigrationWorld, n: Note) {
  const doc = { shard: "org:acme", table: "notes", docId: n._id };
  return (await openEnvelope({ doc, envelope: n._e2ee, key: { wkm: "hpke-x25519", secretKey: w.hpkeSecret() }, expect: { scope: "org:acme", wkm: "hpke-x25519" } })).fields as { title: string; body: string; attachments?: string[] };
}
async function openFile(w: MigrationWorld, docId: string, fileId: string, ordinal: number, key: Parameters<typeof openEnvelope>[0]["key"], wkm: "hpke-x25519" | "scope-aes-gcm") {
  const blob = await readFile(w, fileId);
  return openFileBlob(blob!, { doc: { shard: "org:acme", table: "notes", docId }, field: "attachments", ordinal }, async (doc, envelope) => (await openEnvelope({ doc, envelope, key, expect: { scope: "org:acme", wkm } })).fields);
}

/** A witness that has admitted everything (`ktCovers` true for any link of generation 1), or nothing. */
const kt = (latestSeq: number): (() => Promise<KtResult>) => async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq }, timestamp: Date.now() }) as unknown as KtResult;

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
    keyring: w.keyring(),
    org: await w.serverOrg(),
    refreshOrg: () => w.serverOrg(),
    // The head the operator knows (the honest server's): what a pin-only run acting on revocations needs.
    minHead: await headOf(w),
    shard: "org:acme",
    legacy: { signer: signer(w.ana.master), verifyKt: kt(1 << 20), timeoutMs: 2000, intervalMs: 5 },
    ...extra,
  });
}

/** A signed policy that keeps E2EE on but leaves the `notes` module in clear (what `decrypt` requires). */
const clearNotes = { type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never;

/** Runs the shard's scheduled jobs one at a time until `until()` holds (bounded). */
async function stepUntil(w: MigrationWorld, until: () => Promise<boolean>) {
  for (let i = 0; i < 500 && !(await until()); i++) {
    const next = w.t.scheduled()[0];
    if (!next) break;
    await w.t.runScheduled(next.id);
  }
}

describe("encrypt, server side (zero-access, path A)", () => {
  it("120 documents + files: batches over the workpool, pause / resume midway, CAS against concurrent writes, nothing lost", async () => {
    const w = await migrationWorld();
    const files = new Map<string, Uint8Array>();
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) {
      let attachments: string[] | undefined;
      if (i % 10 === 0) {
        // One file over a chunk (1 MiB) to cross the chunking.
        const bytes = enc.encode(`file ${i} `.repeat(i === 0 ? 120_000 : 50));
        const id = await putFile(w, bytes);
        files.set(id, bytes);
        attachments = [id];
      }
      ids.push(await insert(w, { title: `t${i}`, body: `b${i}`, tag: `k${i % 3}`, ...(attachments ? { attachments } : {}) }));
    }
    const st0 = (await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt", batchSize: 10 } as never, ORG as never)) as E2eeMigrationStatus;
    expect(st0).toMatchObject({ side: "server", state: "running", run: 1, batchSize: 10 });
    await stepUntil(w, async () => (await status(w, "encrypt")).batches >= 3);
    // Writers keep writing in clear during the backfill: a document ahead of the cursor, and one already passed.
    await patch(w, ids[100]!, { body: "edited during the backfill" });
    // A race between a step's read and its commit: read the next batch as the step would, write, then commit.
    const s = await status(w, "encrypt");
    const page = (await w.as("ana").query(w.api.mig("batch"), { table: "notes", cursor: s.cursor, batchSize: s.batchSize } as never, ORG as never)) as { page: { id: string; hash: Uint8Array }[]; continueCursor: string; isDone: boolean };
    const victim = page.page[0]!;
    await patch(w, victim.id, { body: "edited between read and commit" });
    const fake = { id: victim.id, hash: victim.hash, envelope: (await all(w)).find((n) => n._e2ee)!._e2ee };
    const r = (await w.as("ana").mutation(w.api.mig("commit"), { name: "notes:encrypt", run: s.run, seq: s.batches, items: [fake], cursor: page.continueCursor, isDone: false, processed: page.page.length } as never, ORG as never)) as { results: string[] };
    expect(r.results).toEqual(["conflict"]);
    // Not overwritten (the edit is there, still in clear); the cursor moves on, and the pass is dirty: the table is
    // read again from the start before the job is done.
    expect(await get(w, victim.id)).toMatchObject({ body: "edited between read and commit" });
    expect((await status(w, "encrypt")).cursor).toBe(page.continueCursor);

    // Pause: the step in flight (if any) writes nothing, no next step.
    expect(await w.as("ana").mutation(w.api.mig("pause"), { table: "notes", direction: "encrypt" } as never, ORG as never)).toBe(true);
    await w.t.finishScheduled();
    const paused = await status(w, "encrypt");
    expect(paused.state).toBe("paused");
    const sealedWhilePaused = (await all(w)).filter((n) => n._e2ee).length;
    expect(sealedWhilePaused).toBeGreaterThan(0);
    expect(sealedWhilePaused).toBeLessThan(120);
    await w.t.finishScheduled();
    expect((await all(w)).filter((n) => n._e2ee).length).toBe(sealedWhilePaused);

    // Resume: from the checkpoint to the end.
    const resumed = (await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "encrypt" } as never, ORG as never)) as E2eeMigrationStatus;
    expect(resumed).toMatchObject({ state: "running", run: paused.run + 1 });
    await w.t.finishScheduled();
    const done = await status(w, "encrypt");
    expect(done).toMatchObject({ state: "done", changed: 120 });
    expect(done.conflicts).toBeGreaterThanOrEqual(1);
    // A second pass found the documents the first one could not write; a last one found nothing to do.
    expect(done.pass).toBeGreaterThanOrEqual(2);

    // Every document sealed zero-access (hpke-x25519), none in clear, the latest content of each.
    const notes = await all(w);
    expect(notes).toHaveLength(120);
    for (const [i, n] of notes.entries()) {
      expect(n._e2ee?.wkm).toBe("hpke-x25519");
      expect(n.title).toBeUndefined();
      expect(n.tag).toBe(`k${i % 3}`);
      const f = await openHpke(w, n);
      expect(f.title).toBe(`t${i}`);
      expect(f.body).toBe(n._id === victim.id ? "edited between read and commit" : n._id === ids[100] ? "edited during the backfill" : `b${i}`);
      if (i % 10 === 0) {
        // The file: a new object, sealed for this document, listed in `_e2ee.files`; its plaintext is the original.
        expect(f.attachments).toHaveLength(1);
        expect(n._e2ee!.files).toEqual(f.attachments);
        const original = files.get([...files.keys()][i / 10]!)!;
        expect(f.attachments![0]).not.toBe([...files.keys()][i / 10]);
        expect(await openFile(w, n._id, f.attachments![0]!, 0, { wkm: "hpke-x25519", secretKey: w.hpkeSecret() }, "hpke-x25519")).toEqual(original);
        // Bound to its document: another document's id does not open it.
        await expect(openFile(w, notes[1]!._id, f.attachments![0]!, 0, { wkm: "hpke-x25519", secretKey: w.hpkeSecret() }, "hpke-x25519")).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
      } else expect(n._e2ee!.files).toBeUndefined();
    }
  });

  it("a table without an hpke-* mode cannot be encrypted on the server (the client path or reseal-scope); decrypt of a required table is refused", async () => {
    const w = await migrationWorld({ wkms: ["scope-aes-gcm"] });
    await expect(w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt", side: "server" } as never, ORG as never)).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "direction" } });
    // Without `side`, encrypt of such a table is a client job.
    expect(await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt" } as never, ORG as never)).toMatchObject({ side: "client", state: "running" });
  });
});

describe("client runners (path B)", () => {
  it("encrypt into scope-aes-gcm: the legacy_import is appended and witnessed BEFORE any write; the server serves its proofs", async () => {
    const w = await migrationWorld();
    for (let i = 0; i < 12; i++) await insert(w, { title: `t${i}`, body: `b${i}` });
    // A witness that never covers the import: nothing is written.
    await expect(runner(w, "encrypt", { batchSize: 5, legacy: { signer: signer(w.ana.master), verifyKt: kt(0), timeoutMs: 50, intervalMs: 5 } })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "kt" } });
    expect((await all(w)).filter((n) => n._e2ee)).toHaveLength(0);
    // The import that was appended before the timeout stays (harmless: it covers pairs that never appeared).
    const log: string[] = [];
    const st = await runner(w, "encrypt", { batchSize: 5, transport: w.transport("ana", log) });
    expect(st).toMatchObject({ state: "done", changed: 12 });
    // Per batch: the signed import first, then the writes; then a pass that finds nothing to do (no import).
    const calls = log.filter((l) => l.endsWith("appendLegacy") || l.endsWith("apply"));
    expect(calls).toEqual(["m mig:appendLegacy", "m mig:apply", "m mig:appendLegacy", "m mig:apply", "m mig:appendLegacy", "m mig:apply", "m mig:apply", "m mig:apply", "m mig:apply"]);
    const org = await w.serverOrg();
    const imports = org.state.legacyImports.filter((i) => i.table === "notes");
    expect(imports.length).toBeGreaterThanOrEqual(3);
    const notes = await all(w);
    for (const n of notes) expect(n._e2ee).toMatchObject({ wkm: "scope-aes-gcm", epoch: 1, fv: fieldsVersion(w.manifest.tables.notes!.fields) });
    // The proofs: a migrated pair is INCLUDED in one of the imports (legacy-import, never member) ...
    const n0 = notes[0]!;
    const pair = { docId: n0._id, digest: legacyImportDigest(n0._e2ee!) };
    const proofs = (await w.as("ana").query(w.api.mig("legacyProofs"), { ...pair, seqs: imports.map((i) => i.seq) } as never, ORG as never)) as unknown[];
    expect(imports.some((imp, i) => checkLegacyImport(imp.root, pair, proofs[i]) === "included")).toBe(true);
    // ... a member's own write after the migration is ABSENT from every one (member).
    const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
    const k = w.keyring().sealKey(org, "org:acme")!;
    const env = await sealEnvelope({ doc: { shard: "org:acme", table: "notes", docId: id }, scope: "org:acme", epoch: k.epoch, key: k.key, fields: { title: "mine", body: "mine" } });
    await insert(w, { _e2ee: env }, id);
    const mine = { docId: id, digest: legacyImportDigest(env) };
    const proofs2 = (await w.as("ana").query(w.api.mig("legacyProofs"), { ...mine, seqs: imports.map((i) => i.seq) } as never, ORG as never)) as unknown[];
    expect(imports.every((imp, i) => checkLegacyImport(imp.root, mine, proofs2[i]) === "absent")).toBe(true);
  });

  it("decrypt (optional table): documents and their R2 files back in clear; reseal-scope turns zero-access into scope-aes-gcm with an import", async () => {
    const w = await migrationWorld();
    const bytes = enc.encode("attachment bytes");
    const f = await putFile(w, bytes);
    await insert(w, { title: "a", body: "b", attachments: [f] });
    await insert(w, { title: "c", body: "d" });
    await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "encrypt" } as never, ORG as never);
    await w.t.finishScheduled();
    expect((await all(w)).every((n) => n._e2ee?.wkm === "hpke-x25519")).toBe(true);

    // reseal-scope: hpke-* → scope-aes-gcm under the current epoch, new DEK, files re-encrypted, legacy import first.
    const log: string[] = [];
    expect(await runner(w, "reseal-scope", { transport: w.transport("ana", log) })).toMatchObject({ state: "done", changed: 2 });
    expect(log.indexOf("m mig:appendLegacy")).toBeLessThan(log.indexOf("m mig:apply"));
    const resealed = await all(w);
    expect(resealed.every((n) => n._e2ee?.wkm === "scope-aes-gcm")).toBe(true);
    const k = w.keyring().resolver({ orgId: "acme", chainGen: 1 });
    const att = (await openEnvelope({ doc: { shard: "org:acme", table: "notes", docId: resealed[0]!._id }, envelope: resealed[0]!._e2ee, key: k })).fields.attachments as string[];
    expect(await openFile(w, resealed[0]!._id, att[0]!, 0, k, "scope-aes-gcm")).toEqual(bytes);

    // decrypt: refused while the signed policy encrypts the module; after a set_policy that leaves `notes` in clear,
    // back in clear, the file too (a new plaintext object).
    await expect(runner(w, "decrypt")).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "policy" } });
    await w.appendOrg(clearNotes);
    expect(await runner(w, "decrypt")).toMatchObject({ state: "done", changed: 2 });
    const plain = await all(w);
    expect(plain.map((n) => [n.title, n.body, n._e2ee])).toEqual([["a", "b", undefined], ["c", "d", undefined]]);
    expect(await readFile(w, plain[0]!.attachments![0]!)).toEqual(bytes);
  });

  it("pause between batches (signal), resume from the checkpoint; a CAS lost to a concurrent edit is read again", async () => {
    const w = await migrationWorld();
    for (let i = 0; i < 10; i++) await insert(w, { title: `t${i}`, body: `b${i}` });
    await runner(w, "encrypt", { batchSize: 10 });
    await w.appendOrg(clearNotes);
    const stop = new AbortController();
    let edited = false;
    const st = await runner(w, "decrypt", {
      batchSize: 3,
      onBatch: (s) => {
        if (s.batches === 1) stop.abort();
      },
      signal: stop.signal,
      transport: {
        ...w.transport(),
        // The first `apply` races an edit of one of its documents (a member re-seals it): that write loses its CAS.
        mutation: async (fn, args) => {
          if (fn === "mig:apply" && !edited) {
            edited = true;
            const id = (args.items as { id: string }[])[0]!.id;
            const org = await w.serverOrg();
            const k = w.keyring().sealKey(org, "org:acme")!;
            const env = await sealEnvelope({ doc: { shard: "org:acme", table: "notes", docId: id }, scope: "org:acme", epoch: k.epoch, key: k.key, fields: { title: "new", body: "edited" } });
            await patch(w, id, { _e2ee: env });
          }
          return w.transport().mutation(fn, args);
        },
      },
    });
    expect(st.state).toBe("paused");
    expect(st.conflicts).toBe(1);
    expect((await all(w)).filter((n) => !n._e2ee)).toHaveLength(2);
    // Resume: the same job continues from its cursor (the batch with the conflict is read again).
    await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "decrypt" } as never, ORG as never);
    expect(await runner(w, "decrypt", { batchSize: 3 })).toMatchObject({ state: "done" });
    const notes = await all(w);
    expect(notes.every((n) => !n._e2ee)).toBe(true);
    expect(notes.filter((n) => n.body === "edited")).toHaveLength(1);
  });

  it("rekey: a new epoch and a new DEK; authorized grants re-encapsulated (same gid), revoked ones deleted with a tombstone, #k= links removed", async () => {
    const w = await migrationWorld();
    const org1 = w.verify();
    const k1 = w.keyring().sealKey(org1, "org:acme")!;
    const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
    const doc = { shard: "org:acme", table: "notes", docId: id };
    const env1 = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields: { title: "secret", body: "plan" } });
    await insert(w, { _e2ee: env1 }, id);
    const dek1 = await (await import("../../src/envelope-crypto.ts")).unwrapDek((await import("../../src/envelope-crypto.ts")).envelopeContext(doc, env1), env1, { wkm: "scope-aes-gcm", scopeKey: (k1.key as { scopeKey: Uint8Array }).scopeKey });
    const grantor = { userId: "ana", signer: signer(w.ana.master) };
    const member = (u: typeof w.bob) => ({ kind: "user" as const, userId: u.id, keyVersion: 1, userKey: { kem: u.userKey.kem, publicKey: u.userKey.publicKey } });
    const toBob = await createGrant({ org: "acme", item: doc, kc: env1.kc, dek: dek1, to: member(w.bob), grantor, now: Date.now(), verifiedOrg: org1 });
    const toCy = await createGrant({ org: "acme", item: doc, kc: env1.kc, dek: dek1, to: member(w.cy), grantor, now: Date.now(), verifiedOrg: org1 });
    const link = await createLinkGrant({ org: "acme", item: doc, kc: env1.kc, dek: dek1, grantor, now: Date.now(), verifiedOrg: org1 });
    for (const g of [toBob, toCy, link]) await w.as("ana").mutation(w.api.notes.share!, { docId: id, grant: g.grant } as never, ORG as never);
    const v0 = (await w.as("ana").query(w.api.notes.grantRows!, { docId: id } as never, ORG as never)) as number;
    expect(v0).toBe(3);

    // cy leaves (signed remove_member), and the org rotates its epoch: the rekey is the retroactive revocation.
    await w.appendOrg({ type: "remove_member", userId: "cy" });
    await w.rotate();
    const st = await runner(w, "rekey", { grants: { grantor } });
    expect(st).toMatchObject({ state: "done", changed: 1 });
    const after = (await get(w, id))!;
    expect(after._e2ee).toMatchObject({ epoch: 2, wkm: "scope-aes-gcm" });
    expect(after._e2ee!.kc).not.toEqual(env1.kc);
    // The grants: bob's re-encapsulated (same gid) and opens the NEW envelope; cy's is gone; the link is revoked.
    const item = (await w.as("ana").query(w.api.notes.item!, { docId: id } as never, ORG as never)) as { envelope: unknown; grantsVersion: number; grants: { gid: string; target: string; body: Uint8Array; sig: Uint8Array }[] };
    expect(item.grants.map((g) => g.gid)).toEqual([toBob.gid]);
    expect(item.grantsVersion).toBe(v0 + 1);
    const org2 = await w.serverOrg();
    const opened = await openSharedItem({
      item: doc,
      fetch: async () => ({ doc, envelope: item.envelope, grant: item.grants[0]! }),
      grantor: verifyUserSigchain(w.ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state,
      key: { kind: "user", userId: "bob", keyVersion: 1, kem: "x25519", secretKey: w.bob.userKey.secretKey },
      verifiedOrg: org2,
      now: Date.now(),
    } as never);
    expect(opened.fields).toEqual({ title: "secret", body: "plan" });
    await expect(w.as("ana").mutation(anyApi.notes.share as never, { docId: id, grant: toBob.grant } as never, ORG as never)).rejects.toMatchObject({ code: "E2eeConflict" });
    // The #k= link: gone (its key never reached the runner: the owner issues a new one), and its row no longer
    // counts against the item's grants.
    await expect(w.as("ana").mutation(w.api.notes.link!, { gid: link.gid } as never, ORG as never)).rejects.toMatchObject({ code: "E2eeGrantUnavailable", data: { reason: "missing" } });
    // The old epoch's key opens nothing of the new envelope (new epoch, new DEK).
    await expect(openEnvelope({ doc, envelope: after._e2ee, key: k1.key as never })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });

    // CAS on grantsVersion: a share that landed after the runner's read makes the rekey's write lose.
    const page = (await w.as("ana").query(w.api.mig("batch"), { table: "notes", cursor: null, batchSize: 10, grants: true } as never, ORG as never)) as { page: { id: string; doc: Note; grants: { grantsVersion: number } }[]; continueCursor: string };
    const stale = page.page[0]!;
    const resumed = (await w.as("ana").mutation(w.api.mig("start"), { table: "notes", direction: "rekey", restart: true } as never, ORG as never)) as E2eeMigrationStatus;
    const k2 = w.keyring().sealKey(org2, "org:acme")!;
    const env3 = await sealEnvelope({ doc, scope: "org:acme", epoch: 2, key: k2.key, fields: { title: "secret", body: "plan" } });
    const r = (await w.as("ana").mutation(w.api.mig("apply"), {
      name: "notes:rekey",
      run: resumed.run,
      direction: "rekey",
      items: [{ id, readKc: stale.doc._e2ee!.kc, envelope: env3, grants: { readGrantsVersion: stale.grants.grantsVersion - 1, replace: [] } }],
      cursor: page.continueCursor,
      isDone: true,
      processed: 1,
    } as never, ORG as never)) as { results: string[] };
    expect(r.results).toEqual(["conflict"]);
    expect((await get(w, id))!._e2ee!.kc).toEqual(after._e2ee!.kc);
  });

  it("rekey with no authorized grant left: every row goes but one tombstone at the new grantsVersion (the max never goes back)", async () => {
    const w = await migrationWorld();
    const org1 = w.verify();
    const k1 = w.keyring().sealKey(org1, "org:acme")!;
    const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
    const doc = { shard: "org:acme", table: "notes", docId: id };
    const env1 = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields: { title: "x", body: "y" } });
    await insert(w, { _e2ee: env1 }, id);
    const ec = await import("../../src/envelope-crypto.ts");
    const dek = await ec.unwrapDek(ec.envelopeContext(doc, env1), env1, { wkm: "scope-aes-gcm", scopeKey: (k1.key as { scopeKey: Uint8Array }).scopeKey });
    const grantor = { userId: "ana", signer: signer(w.ana.master) };
    for (const u of [w.bob, w.cy]) {
      const g = await createGrant({ org: "acme", item: doc, kc: env1.kc, dek, to: { kind: "user", userId: u.id, keyVersion: 1, userKey: { kem: u.userKey.kem, publicKey: u.userKey.publicKey } }, grantor, now: Date.now(), verifiedOrg: org1 });
      await w.as("ana").mutation(w.api.notes.share!, { docId: id, grant: g.grant } as never, ORG as never);
    }
    await w.appendOrg({ type: "remove_member", userId: "bob" });
    await w.appendOrg({ type: "remove_member", userId: "cy" });
    await w.rotate();
    expect(await runner(w, "rekey", { grants: { grantor } })).toMatchObject({ state: "done", changed: 1 });
    const item = (await w.as("ana").query(w.api.notes.item!, { docId: id } as never, ORG as never)) as { grantsVersion: number; grants: unknown[] };
    expect(item.grants).toEqual([]);
    expect(item.grantsVersion).toBe(3);
    // A second rekey (everything, retroactive) keeps the version monotonic too.
    expect(await runner(w, "rekey", { grants: { grantor }, all: true, restart: true })).toMatchObject({ state: "done", changed: 1 });
    expect(((await w.as("ana").query(w.api.notes.item!, { docId: id } as never, ORG as never)) as { grantsVersion: number }).grantsVersion).toBe(4);
  });

  it("upgrade-pq: documents under an X25519 epoch re-sealed under the X-Wing epoch; reshape-fields drops a field from the payload", async () => {
    const w = await migrationWorld();
    const f = await putFile(w, enc.encode("x"));
    for (let i = 0; i < 3; i++) await insert(w, { title: `t${i}`, body: `b${i}`, ...(i === 0 ? { attachments: [f] } : {}) });
    await runner(w, "encrypt");
    // One of them is shared with bob: every re-seal gives a new DEK, so the grant must follow it.
    const shared = (await all(w))[1]!;
    const sdoc = { shard: "org:acme", table: "notes", docId: shared._id };
    const ec = await import("../../src/envelope-crypto.ts");
    const org1 = await w.serverOrg();
    const dek = await ec.unwrapDek(ec.envelopeContext(sdoc, shared._e2ee!), shared._e2ee!, (await w.keyring().resolver({ orgId: "acme", chainGen: 1 })({ scope: "org:acme", epoch: 1, wkm: "scope-aes-gcm" }))!);
    const grantor = { userId: "ana", signer: signer(w.ana.master) };
    const g = await createGrant({ org: "acme", item: sdoc, kc: shared._e2ee!.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: w.bob.userKey.kem, publicKey: w.bob.userKey.publicKey } }, grantor, now: Date.now(), verifiedOrg: org1 });
    await w.as("ana").mutation(w.api.notes.share!, { docId: shared._id, grant: g.grant } as never, ORG as never);
    // A new X-Wing epoch.
    await w.rotate("x-wing");
    const keyring = w.keyring();
    expect(await runner(w, "upgrade-pq", { keyring, grants: { grantor } })).toMatchObject({ state: "done", changed: 3 });
    expect((await all(w)).every((n) => n._e2ee?.epoch === 2)).toBe(true);
    const item = (await w.as("ana").query(w.api.notes.item!, { docId: shared._id } as never, ORG as never)) as { envelope: E2eeEnvelope; grants: { gid: string; body: Uint8Array; sig: Uint8Array }[] };
    expect(item.grants.map((x) => x.gid)).toEqual([g.gid]);
    expect(parseGrant(item.grants[0]!).kc).toEqual(item.envelope.kc);

    // reshape-fields: the schema stops encrypting `attachments` (a new manifest): the payload loses it, `files` too.
    const manifest = { ...w.manifest, tables: { notes: { ...w.manifest.tables.notes!, fields: ["title", "body"], files: {} } } };
    expect(await runner(w, "reshape-fields", { keyring, manifest, grants: { grantor } })).toMatchObject({ state: "done", changed: 3 });
    const notes = await all(w);
    for (const n of notes) {
      expect(n._e2ee!.fv).toBe(fieldsVersion(["title", "body"]));
      expect(n._e2ee!.files).toBeUndefined();
      const o = await openEnvelope({ doc: { shard: "org:acme", table: "notes", docId: n._id }, envelope: n._e2ee, key: keyring.resolver({ orgId: "acme", chainGen: 1 }) });
      expect(Object.keys(o.fields).sort()).toEqual(["body", "title"]);
    }
  });

  it("a write the engine keeps refusing (not a lost CAS) fails the job after MIGRATION_MAX_PASSES instead of looping", async () => {
    const w = await migrationWorld();
    await insert(w, { title: "a", body: "b" });
    await runner(w, "encrypt");
    await w.rotate();
    const base = w.transport();
    // Every write of the rekey is refused by the shard (a malformed blind index: the engine never accepts it).
    const refusing = { ...base, mutation: async (fn: string, args: Record<string, unknown>) => base.mutation(fn, fn === "mig:apply" ? { ...args, items: (args.items as Record<string, unknown>[]).map((i) => ({ ...i, bi: { _bi_x: "not an index" } })) } : args) };
    const st = await runner(w, "rekey", { transport: refusing });
    expect(st).toMatchObject({ state: "failed", pass: MIGRATION_MAX_PASSES, changed: 0 });
    expect(st.lastError).toMatch(/after 5 passes/);
    // A shard that answers `ok` but never moves the job (no checkpoint) stops the runner too.
    const stuck = { ...base, mutation: async (fn: string, args: Record<string, unknown>) => (fn === "mig:apply" ? { ok: true, state: "running", results: [] } : base.mutation(fn, args)) };
    await expect(runner(w, "rekey", { transport: stuck, restart: true })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "state" } });
  });

  it("an older generation's keyboxes are served on request (issue #195); a future generation is refused", async () => {
    const w = await migrationWorld();
    const cur = (await w.as("ana").query(w.api.mig("keyboxes"), { chainGen: 1 } as never, ORG as never)) as { boxes: { chainGen: number }[] };
    expect(cur.boxes.length).toBeGreaterThan(0);
    expect(cur.boxes.every((b) => b.chainGen === 1)).toBe(true);
    await expect(w.as("ana").query(w.api.mig("keyboxes"), { chainGen: 2 } as never, ORG as never)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "generation" } });
  });

  it("#195: after a reset to generation 2, generation 1's chain and keyboxes (paged across `after`) are served, anchored and opened for history", async () => {
    const w = await migrationWorld();
    // Generation 1 gets past one keybox page: epochs 2..N signed in a row from the server's head, ana's boxes only.
    const N = E2EE_COMPONENT_LIMITS.keyboxesPerPage + 40;
    const st1 = (await w.serverOrg()).state;
    let head = { seq: st1.seq, hash: st1.head as Uint8Array };
    const gen1 = new Map<number, Uint8Array>([[1, w.secrets.get(1)!]]);
    for (let epoch = 2; epoch <= N; epoch++) {
      const s = newScopeSecret();
      gen1.set(epoch, s);
      const link = signLink({ chain: "org", entity: "acme", chainGen: 1, seq: head.seq + 1, prevHash: head.hash, time: epoch, event: { type: "rotate_org_epoch", epoch, publicKey: scopePublicKey(s, "x25519", w.ref(epoch)) }, signers: [signer(w.ana.master)] });
      const h = (await w.as("ana").mutation(anyApi.chain.appendOrg as never, { link } as never, ORG as never)) as { seq: number; hash: Uint8Array };
      head = { seq: h.seq, hash: h.hash };
    }
    const v1 = await w.serverOrg();
    const anaBoxes: { chainGen: number; scope: string; epoch: number; recipient: string; wrapped: Uint8Array }[] = [];
    const anaKey = { kind: "user" as const, userId: "ana", keyVersion: 1, kem: "x25519" as const };
    for (let epoch = 2; epoch <= N; epoch++) {
      const ctx = { orgId: "acme", chainGen: 1, scope: "org:acme", epoch, kem: "x25519" as const, recipient: anaKey };
      anaBoxes.push({ chainGen: 1, scope: "org:acme", epoch, recipient: "user:ana", wrapped: await sealKeybox(ctx, gen1.get(epoch)!, { publicKey: { kem: "x25519", publicKey: w.ana.userKey.publicKey } }) });
    }
    for (let i = 0; i < anaBoxes.length; i += E2EE_COMPONENT_LIMITS.keyboxesPerPublish) await w.as("ana").mutation(anyApi.chain.publish as never, { boxes: anaBoxes.slice(i, i + E2EE_COMPONENT_LIMITS.keyboxesPerPublish) } as never, ORG as never);
    // A document sealed in generation 1 under its LAST epoch (one generation 2 never reaches) and one under epoch 1.
    const k1 = new E2eeKeyring();
    for (const [epoch, s] of gen1) k1.addScope(w.ref(epoch), s, "x25519");
    const sealIn = async (epoch: number, docId: string) => sealEnvelope({ doc: { shard: "org:acme", table: "notes", docId }, scope: "org:acme", epoch, key: { wkm: "scope-aes-gcm", scopeKey: k1.scopeKey(w.ref(epoch))! }, fields: { title: `t${epoch}`, body: "old" } });
    const lastOld = await sealIn(N, "note_old_last");
    const firstOld = await sealIn(1, "note_old_first");
    k1.clear();

    // ana (sole chain admin, same key) resets: generation 2 at seq 1, its own org scope epoch 1, a new keybox.
    const root2 = generateSigningKeyPair("classic");
    const reset = signLink({ chain: "org", entity: "acme", chainGen: 2, seq: 1, prevHash: null, time: 1, event: { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ana", creatorMasterKey: pub(w.ana.master), replaces: { chainGen: 1, seq: v1.state.seq, hash: v1.state.head }, approvers: [] }, signers: [signer(root2), signer(w.ana.master)] });
    const gen2: SignedLink[] = [reset];
    append(gen2, "org", "acme", memberKey(w.ana), [signer(w.ana.master)]);
    const s2 = newScopeSecret();
    const ref2 = { orgId: "acme", chainGen: 2, scope: "org:acme", epoch: 1 };
    append(gen2, "org", "acme", { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(s2, "x25519", ref2) }, [signer(w.ana.master)]);
    for (const l of gen2) await w.as("ana").mutation(anyApi.chain.appendOrg as never, { link: l } as never, ORG as never);
    const v2 = verifyOrgSigchain(gen2, { orgId: "acme", pin: v1.pin, acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "user-confirmation" }, previous: (await collectSigchainPages("org", async (fromSeq) => (await w.as("ana").query(anyApi.chain.linksOf as never, { chainGen: 1, fromSeq } as never, ORG as never)) as SigchainPage))!.links });
    expect(v2.chainGen).toBe(2);
    await w.as("ana").mutation(anyApi.chain.publish as never, { boxes: await sealForMembers(v2, { scope: "org:acme", epoch: 1, secret: s2 }) } as never, ORG as never);

    // The current generation's keyboxes by default; generation 1's on request, across `after` pages.
    const pageOf = async (chainGen: number | undefined, after?: unknown) => (await w.as("ana").query(anyApi.chain.myBoxes as never, { ...(chainGen ? { chainGen } : {}), ...(after ? { after } : {}) } as never, ORG as never)) as { boxes: { chainGen: number; epoch: number }[]; next: unknown };
    expect((await pageOf(undefined)).boxes.map((b) => `${b.chainGen}#${b.epoch}`)).toEqual(["2#1"]);
    const old: { chainGen: number; epoch: number }[] = [];
    let after: unknown;
    let pages = 0;
    do {
      const p = await pageOf(1, after);
      pages++;
      expect(p.boxes.length).toBeLessThanOrEqual(E2EE_COMPONENT_LIMITS.keyboxesPerPage);
      old.push(...p.boxes);
      after = p.next;
    } while (after !== null);
    expect(pages).toBe(2);
    expect(old.every((b) => b.chainGen === 1)).toBe(true);
    expect(new Set(old.map((b) => b.epoch)).size).toBe(N);

    // The client walks back from the verified generation 2: generation 1 anchored on `replaces`, its boxes opened.
    const keyring = new E2eeKeyring();
    keyring.addScope(ref2, s2, "x25519");
    const fetchLinks = async (chainGen: number, fromSeq: number) => (await w.as("ana").query(anyApi.chain.linksOf as never, { chainGen, fromSeq } as never, ORG as never)) as SigchainPage | null;
    const fetchKeyboxes = async (chainGen: number, a: unknown) => (await pageOf(chainGen, a)) as never;
    const userKeys = [{ kem: "x25519" as const, secretKey: w.ana.userKey.secretKey }];
    expect(await loadHistoricalKeyboxes({ current: v2, fetchLinks, fetchKeyboxes, userId: "ana", userKeys, keyring })).toEqual([{ chainGen: 1, added: N }]);
    expect(keyring.generations("acme")).toEqual([2, 1]);
    // An older generation's epoch the current one does not have: `fallbackOlder` opens it; without it, no key.
    const doc = (docId: string) => ({ shard: "org:acme", table: "notes", docId });
    expect((await openEnvelope({ doc: doc("note_old_last"), envelope: lastOld, key: keyring.resolver({ orgId: "acme", chainGen: 2, fallbackOlder: true }) })).fields.title).toBe(`t${N}`);
    await expect(openEnvelope({ doc: doc("note_old_last"), envelope: lastOld, key: keyring.resolver({ orgId: "acme", chainGen: 2 }) })).rejects.toMatchObject({ code: "E2eeKeyMissing" });
    // Epoch 1 exists in both generations: generation 2's key is tried (and fails); generation 1's opens it.
    await expect(openEnvelope({ doc: doc("note_old_first"), envelope: firstOld, key: keyring.resolver({ orgId: "acme", chainGen: 2, fallbackOlder: true }) })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    expect((await openEnvelope({ doc: doc("note_old_first"), envelope: firstOld, key: keyring.resolver({ orgId: "acme", chainGen: 1 }) })).fields.title).toBe("t1");
    // Sealing stays on the verified generation.
    expect(keyring.sealKey(v2, "org:acme")!.epoch).toBe(1);

    // A server that serves another history for generation 1 is refused (the anchor is generation 2's `replaces`).
    const truncated = async (chainGen: number, fromSeq: number) => {
      const p = await fetchLinks(chainGen, fromSeq);
      return p && p.next === null ? { ...p, links: p.links.slice(0, -1) } : p;
    };
    await expect(loadHistoricalKeyboxes({ current: v2, fetchLinks: truncated, fetchKeyboxes, userId: "ana", userKeys, keyring: new E2eeKeyring() })).rejects.toMatchObject({ code: "E2eeSigchainInvalid", data: { reason: "linkage" } });
    const other = makeOrg("acme", makeUser("ana"));
    await expect(loadHistoricalKeyboxes({ current: v2, fetchLinks: async () => ({ chainGen: 1, links: other.chain, next: null }), fetchKeyboxes, userId: "ana", userKeys, keyring: new E2eeKeyring() })).rejects.toMatchObject({ code: "E2eeSigchainInvalid", data: { reason: "linkage" } });
    // A forged box (the server's own secret, sealed to ana) is refused against the public key the chain signed.
    const forged = async (chainGen: number, a: unknown) => {
      const p = (await pageOf(chainGen, a)) as { boxes: { chainGen: number; scope: string; epoch: number; recipient: string; wrapped: Uint8Array }[]; next: unknown };
      if (a) return p as never;
      const ctx = { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 2, kem: "x25519" as const, recipient: anaKey };
      const fake = await sealKeybox(ctx, newScopeSecret(), { publicKey: { kem: "x25519", publicKey: w.ana.userKey.publicKey } });
      return { ...p, boxes: p.boxes.map((b) => (b.epoch === 2 ? { ...b, wrapped: fake } : b)) } as never;
    };
    const k3 = new E2eeKeyring();
    await expect(loadHistoricalKeyboxes({ current: v2, fetchLinks, fetchKeyboxes: forged, userId: "ana", userKeys, keyring: k3 })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    expect(k3.size).toBe(0);
    // A user whose key generation 1 never signed (bob's key handed as ana's) adds nothing.
    expect(await loadHistoricalKeyboxes({ current: v2, fetchLinks, fetchKeyboxes, userId: "ana", userKeys: [{ kem: "x25519", secretKey: w.bob.userKey.secretKey }], keyring: new E2eeKeyring() })).toEqual([{ chainGen: 1, added: 0 }]);
  }, 120_000);
});
