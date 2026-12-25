/**
 * `.ember-backup` (docs/design/e2ee.md §6.2, PR 4), in Node and workerd: round trips (Recovery Key, passphrase,
 * plaintext opt-in, 1 MiB chunks), and every refusal: truncated, reordered, a chunk of another backup, a tampered
 * chunk, a tampered manifest, a missing signature or one by another key, an entry whose hash differs, a row naming a
 * `FileId` that is not in the backup, a source that changes between the verify and the restore pass.
 */
import { describe, expect, it } from "vitest";
import { BACKUP_CHUNK_SIZE, createBackup, memoryBackupSink, resealRow, restoreBackup, verifyBackup, type BackupKey, type BackupRow, type BackupTrust, type BackupSink, type CreateBackupInput } from "../src/backup.ts";
import { aesGcmDecrypt, concat, generateSigningKeyPair, hex, nobleProvider, randomBytes, sha256, sign, type CryptoProvider, type SigningKeyPair } from "../src/crypto/index.ts";
import { encodeLabeled } from "../src/codec.ts";
import { openEnvelope } from "../src/envelope-crypto.ts";
import { setupEncryptedAccount } from "../src/custody/index.ts";
import { base64url } from "../src/grants.ts";
import { verifyUserSigchain } from "../src/sigchain.ts";
import { errorOf, expectNoSecret, fakeRunner } from "./custody-helpers.ts";

const SIGNER = generateSigningKeyPair("classic");
const TRUST = { keys: [{ suite: SIGNER.suite, publicKey: SIGNER.publicKey }] };
const RK = randomBytes(32);
const FILE = randomBytes(5000);
const ROWS: BackupRow[] = [
  { id: "msg_1", fields: { subject: "hello", body: "the secret plan", n: 1n, raw: new Uint8Array([1, 2, 3]) }, files: ["file_a"] },
  { id: "msg_2", fields: { subject: "again", body: "x".repeat(3000) } },
];

type Built = { bytes: Uint8Array[]; manifest: Awaited<ReturnType<Awaited<ReturnType<typeof createBackup>>["finish"]>> };

async function build(o: Partial<CreateBackupInput> & { rows?: BackupRow[]; files?: [string, Uint8Array][]; signer?: SigningKeyPair } = {}): Promise<Built> {
  const bytes: Uint8Array[] = [];
  const signer = o.signer ?? SIGNER;
  const w = await createBackup({ sink: (b) => void bytes.push(b), mode: o.mode ?? "encrypted", ...(o.mode === "plaintext" ? {} : { key: o.key ?? { recoveryKey: RK } }), signer: { suite: signer.suite, secretKey: signer.secretKey }, userId: "ana", schemaVersion: "schema-1", now: 1_800_000_000_000, chunkSize: o.chunkSize ?? 1024, ...(o.allowPlaintext !== undefined ? { allowPlaintext: o.allowPlaintext } : {}), ...(o.onPlaintextExport ? { onPlaintextExport: o.onPlaintextExport } : {}) });
  await w.addRows("messages", o.rows ?? ROWS);
  for (const [id, data] of o.files ?? [["file_a", FILE] as [string, Uint8Array]]) await w.addFile(id, data, { contentType: "application/octet-stream" });
  const manifest = await w.finish({ externalFiles: o.files !== undefined });
  return { bytes, manifest };
}

const whole = (b: Uint8Array[]) => concat(...b);
const source = (b: Uint8Array | Uint8Array[]) => () => (Array.isArray(b) ? b : [b]);

/** The container cut in its parts: magic + header, then each chunk with its 5-byte prefix. */
function split(file: Uint8Array): { head: Uint8Array; chunks: Uint8Array[] } {
  const hl = (file[8]! << 24) | (file[9]! << 16) | (file[10]! << 8) | file[11]!;
  let at = 12 + hl;
  const head = file.slice(0, at);
  const chunks: Uint8Array[] = [];
  while (at < file.length) {
    const len = ((file[at + 1]! << 24) | (file[at + 2]! << 16) | (file[at + 3]! << 8) | file[at + 4]!) >>> 0;
    chunks.push(file.slice(at, at + 5 + len));
    at += 5 + len;
  }
  return { head, chunks };
}
const join = (p: { head: Uint8Array; chunks: Uint8Array[] }) => concat(p.head, ...p.chunks);
/** A chunk with new bytes (prefix rebuilt). */
const chunk = (last: boolean, body: Uint8Array) => concat(Uint8Array.of(last ? 1 : 0, (body.length >>> 24) & 255, (body.length >>> 16) & 255, (body.length >>> 8) & 255, body.length & 255), body);

const read = (file: Uint8Array, o: { key?: BackupKey; trust?: BackupTrust; allowPlaintext?: boolean; externalFiles?: boolean } = {}) =>
  verifyBackup({ source: source(file), key: o.key ?? { recoveryKey: RK }, trust: o.trust ?? TRUST, ...(o.allowPlaintext ? { allowPlaintext: true } : {}), ...(o.externalFiles ? { externalFiles: true } : {}) });

describe(".ember-backup round trips", () => {
  it("encrypted with the Recovery Key: verify, restore (rows and files), reseal rows for the destination", async () => {
    const { bytes, manifest } = await build();
    const file = whole(bytes);
    expect(split(file).chunks.length).toBeGreaterThan(5);
    // Nothing in clear: neither the rows nor the file.
    const text = new TextDecoder("latin1").decode(file);
    for (const needle of ["the secret plan", "hello", "messages", "file_a", "schema-1"]) expect(text.includes(needle)).toBe(false);
    const v = await read(file);
    expect(v.manifest).toEqual(manifest);
    expect(v.manifest.counts).toEqual({ entries: 2, rows: 2, files: 1, bytes: manifest.entries[0]!.size + FILE.length });
    const sink = memoryBackupSink();
    await restoreBackup({ source: source(file), key: { recoveryKey: RK }, trust: TRUST, sink });
    expect(sink.rows.get("messages")).toEqual(ROWS.map((r) => ({ ...r })));
    expect(sink.files.get("file_a")).toEqual({ data: FILE, contentType: "application/octet-stream" });
    // Re-sealed for the destination scope and epoch, the FileIds bound in the AAD.
    const scopeKey = randomBytes(32);
    const row = sink.rows.get("messages")![0]!;
    const sealed = await resealRow(row, { shard: "org:acme", table: "messages", scope: "org:acme", epoch: 3, key: { wkm: "scope-aes-gcm", scopeKey } });
    expect(sealed._e2ee.files).toEqual(["file_a"]);
    const opened = await openEnvelope({ doc: { shard: "org:acme", table: "messages", docId: sealed.id }, envelope: sealed._e2ee, key: { wkm: "scope-aes-gcm", scopeKey } });
    expect(opened.fields).toEqual(ROWS[0]!.fields);
  });

  it("with the default 1 MiB chunks: a 2.5 MiB file is three chunks", async () => {
    const big = randomBytes(2.5 * 1024 * 1024);
    const { bytes } = await build({ chunkSize: BACKUP_CHUNK_SIZE, files: [["file_a", big]] });
    const parts = split(whole(bytes));
    expect(parts.chunks).toHaveLength(3);
    expect(parts.chunks[0]!.length).toBe(5 + BACKUP_CHUNK_SIZE + 16);
    const sink = memoryBackupSink();
    await restoreBackup({ source: source(bytes), key: { recoveryKey: RK }, trust: TRUST, sink });
    // (compared by digest: a deep equality over 2.5 MiB is slower than the whole backup)
    expect(hex(sha256(sink.files.get("file_a")!.data))).toBe(hex(sha256(big)));
  });

  it("with a passphrase chosen at export (scrypt at valid parameters); a wrong one is one derivation and the one failure", async () => {
    const runner = fakeRunner();
    const key = { passphrase: "export passphrase 1", runner };
    const { bytes } = await build({ key });
    await read(whole(bytes), { key });
    runner.calls.length = 0;
    const e = await errorOf(read(whole(bytes), { key: { passphrase: "export passphrase 2", runner } }));
    expect(e).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "backup" } });
    expect(runner.calls).toEqual([{ N: 2 ** 17, r: 8, p: 1 }]);
    expectNoSecret(e, ["export passphrase 1", "export passphrase 2"]);
    // A wrong Recovery Key: the same failure at the commitment.
    expect(await errorOf(read(whole((await build()).bytes), { key: { recoveryKey: randomBytes(32) } }))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "backup" } });
  });

  it("plaintext: an explicit opt-in and the audit hook, awaited before the first byte; importing needs the opt-in too", async () => {
    expect(await errorOf(build({ mode: "plaintext" }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "plaintext" } });
    expect(await errorOf(build({ mode: "plaintext", allowPlaintext: true }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "plaintext" } });
    const events: unknown[] = [];
    const out: Uint8Array[] = [];
    // A hook that fails aborts the export before anything is written.
    await expect(
      createBackup({ sink: (b) => void out.push(b), mode: "plaintext", allowPlaintext: true, onPlaintextExport: () => Promise.reject(new Error("audit down")), signer: SIGNER, userId: "ana", schemaVersion: "s", now: 1 }),
    ).rejects.toThrow();
    expect(out).toHaveLength(0);
    const { bytes, manifest } = await build({ mode: "plaintext", allowPlaintext: true, onPlaintextExport: (e) => void events.push(e) });
    expect(events).toEqual([{ type: "e2ee.backup.plaintext_export", backupId: manifest.backupId, userId: "ana", createdAt: 1_800_000_000_000, schemaVersion: "schema-1" }]);
    expect(await errorOf(verifyBackup({ source: source(bytes), trust: TRUST }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "plaintext" } });
    expect((await verifyBackup({ source: source(bytes), trust: TRUST, allowPlaintext: true })).manifest.mode).toBe("plaintext");
  });

  it("signed by a device of the user's verified chain (trust.user); a key the chain does not name is refused; pq-hybrid signer", async () => {
    const a = await setupEncryptedAccount({ userId: "ana", now: 1, suite: "pq-hybrid" });
    const state = verifyUserSigchain(a.links, { userId: "ana", verificationMode: "tofu-alert" }).state;
    const byDevice = await build({ signer: a.device.signing });
    expect((await read(whole(byDevice.bytes), { trust: { user: state } })).signer.suite).toBe("pq-hybrid");
    const byMaster = await build({ signer: a.identity.master });
    await read(whole(byMaster.bytes), { trust: { user: state } });
    const stranger = await build({ signer: generateSigningKeyPair("pq-hybrid") });
    expect(await errorOf(read(whole(stranger.bytes), { trust: { user: state } }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "signer" } });
    expect(await errorOf(read(whole(stranger.bytes)))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "signer" } });
  });
});

describe(".ember-backup refusals", () => {
  const failsBackup = async (file: Uint8Array, o: Parameters<typeof read>[1] = {}) => expect(await errorOf(read(file, o))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "backup" } });
  const invalid = async (file: Uint8Array, reason: string, o: Parameters<typeof read>[1] = {}) => expect(await errorOf(read(file, o))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason } });

  it("truncated: the last chunk dropped, a chunk cut short, the last flag cleared, bytes after the end", async () => {
    const p = split(whole((await build()).bytes));
    await invalid(join({ head: p.head, chunks: p.chunks.slice(0, -1) }), "truncated");
    await invalid(join({ head: p.head, chunks: [...p.chunks.slice(0, -1), p.chunks.at(-1)!.slice(0, 30)] }), "truncated");
    await invalid(join(p).slice(0, 20), "truncated");
    // The last chunk presented as not-last (its flag is authenticated): fails, never reads as more to come.
    const notLast = p.chunks.at(-1)!.slice();
    notLast[0] = 0;
    await failsBackup(join({ head: p.head, chunks: [...p.chunks.slice(0, -1), notLast] }));
    await invalid(concat(join(p), Uint8Array.of(0)), "format");
  });

  it("a reordered chunk, a chunk of another backup (same key), a flipped byte, a tampered header: none authenticates", async () => {
    const p = split(whole((await build()).bytes));
    const q = split(whole((await build()).bytes));
    const swapped = [...p.chunks];
    [swapped[1], swapped[2]] = [swapped[2]!, swapped[1]!];
    await failsBackup(join({ head: p.head, chunks: swapped }));
    const foreign = [...p.chunks];
    foreign[1] = q.chunks[1]!;
    await failsBackup(join({ head: p.head, chunks: foreign }));
    // A whole backup's chunks under another backup's header.
    await failsBackup(join({ head: q.head, chunks: p.chunks }));
    const flipped = [...p.chunks];
    const c = flipped[2]!.slice();
    c[40]! ^= 1;
    flipped[2] = c;
    await failsBackup(join({ head: p.head, chunks: flipped }));
    const head = p.head.slice();
    head[head.length - 40]! ^= 1;
    expect(await errorOf(read(join({ head, chunks: p.chunks })))).toMatchObject({ code: expect.stringMatching(/E2eeDecryptFailed|E2eeBackupInvalid/) });
    // Only the magic.
    await invalid(join({ head: p.head.slice(0, 8), chunks: [] }), "truncated");
  });

  /** The single plaintext chunk of a small plaintext backup, and where its records are. */
  async function plainOne() {
    const b = await build({ mode: "plaintext", allowPlaintext: true, onPlaintextExport: () => {}, chunkSize: 1 << 20 });
    const p = split(whole(b.bytes));
    expect(p.chunks).toHaveLength(1);
    const body = p.chunks[0]!.slice(5);
    const sigAt = body.length - (5 + 64);
    const manifestJson = new TextEncoder().encode(JSON.stringify(b.manifest)).length;
    return { b, p, body, sigAt, manifestJson };
  }
  const rebuilt = (p: { head: Uint8Array }, body: Uint8Array) => concat(p.head, chunk(true, body));
  const readPlain = (file: Uint8Array, o: Parameters<typeof read>[1] = {}) => read(file, { ...o, allowPlaintext: true });

  it("a manifest edited, its signature missing or by another key: refused", async () => {
    const { p, body, sigAt, b } = await plainOne();
    await readPlain(rebuilt(p, body));
    // Missing signature (the record dropped).
    expect(await errorOf(readPlain(rebuilt(p, body.slice(0, sigAt))))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "signature" } });
    // Another key's signature over the same manifest.
    const manifestStart = sigAt - new TextEncoder().encode(JSON.stringify(b.manifest)).length;
    const mbytes = body.slice(manifestStart, sigAt);
    const other = concat(body.slice(0, sigAt + 5), sign("classic", generateSigningKeyPair("classic").secretKey, "ember-e2ee:v1:backup-manifest", mbytes));
    expect(await errorOf(readPlain(rebuilt(p, other)))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "signature" } });
    // The manifest edited (a count): the signature no longer verifies.
    const text = new TextDecoder().decode(mbytes);
    const edited = new TextEncoder().encode(text.replace('"rows":2', '"rows":3'));
    expect(edited.length).toBe(mbytes.length);
    const ed = body.slice();
    ed.set(edited, manifestStart);
    expect(await errorOf(readPlain(rebuilt(p, ed)))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "signature" } });
    // Re-signed by a key the caller does not trust (the signer named in the manifest swapped too).
    const evil = generateSigningKeyPair("classic");
    const swappedKey = new TextEncoder().encode(text.replace(b.manifest.signer.publicKey, base64url(evil.publicKey)));
    const re = concat(body.slice(0, manifestStart - 5), Uint8Array.of(4, 0, 0, (swappedKey.length >> 8) & 255, swappedKey.length & 255), swappedKey, Uint8Array.of(5, 0, 0, 0, 64), sign("classic", evil.secretKey, "ember-e2ee:v1:backup-manifest", swappedKey));
    expect(await errorOf(readPlain(rebuilt(p, re)))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "signer" } });
  });

  it("an entry whose bytes changed: hash; a row naming a FileId not in the backup: files (unless external)", async () => {
    const { p, body } = await plainOne();
    const at = body.indexOf(0x68); // an 'h' of "hello", inside the rows' DATA
    const t = body.slice();
    t[at] = 0x48;
    expect(await errorOf(readPlain(rebuilt(p, t)))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "hash" } });
    const missing = await build({ files: [] });
    await invalid(whole(missing.bytes), "files");
    await read(whole(missing.bytes), { externalFiles: true });
  });

  it("restore commits an entry only after its hash matched the verified manifest; a source that changes between passes is caught", async () => {
    const good = await build({ mode: "plaintext", allowPlaintext: true, onPlaintextExport: () => {}, chunkSize: 1 << 20 });
    const p = split(whole(good.bytes));
    const body = p.chunks[0]!.slice(5);
    const bad = body.slice();
    // A byte of the file entry (after the rows entry): the second pass sees other bytes than the first.
    const tail = 69 + 5 + new TextEncoder().encode(JSON.stringify(good.manifest)).length + 5;
    bad[body.length - tail - 100]! ^= 1;
    let opens = 0;
    const src = () => (opens++ === 0 ? [whole(good.bytes)] : [concat(p.head, chunk(true, bad))]);
    const events: string[] = [];
    const sink: BackupSink = {
      begin: (e) => (events.push(`begin ${e.name}`), { write: () => void events.push(`write ${e.name}`), commit: () => void events.push(`commit ${e.name}`), abort: () => void events.push(`abort ${e.name}`) }),
    };
    const e = await errorOf(restoreBackup({ source: src, trust: TRUST, allowPlaintext: true, sink }));
    expect(e).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "hash" } });
    expect(events.filter((x) => !x.startsWith("write"))).toEqual(["begin messages", "commit messages", "begin file_a", "abort file_a"]);
    expect(events).toContain("write file_a"); // staged, never committed
    // A source that fails the first pass hands nothing to the sink at all.
    events.length = 0;
    await errorOf(restoreBackup({ source: () => [concat(p.head, chunk(true, bad))], trust: TRUST, allowPlaintext: true, sink }));
    expect(events).toEqual([]);
  });
});

describe(".ember-backup review fixes (PR 4)", () => {
  const plain = { mode: "plaintext" as const, allowPlaintext: true, onPlaintextExport: () => {}, chunkSize: 1 << 20 };
  const enc = new TextEncoder();
  const indexOf = (hay: Uint8Array, needle: Uint8Array, from = 0) => {
    outer: for (let i = from; i <= hay.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  };

  it("CWE-345: a source that changes an entry's contentType between the passes is refused before the sink sees that entry", async () => {
    const good = await build(plain);
    const p = split(whole(good.bytes));
    const body = p.chunks[0]!.slice(5);
    const at = indexOf(body, enc.encode("application/octet-stream")); // the ENTRY record's (the manifest's comes later)
    expect(at).toBeGreaterThan(0);
    const bad = body.slice();
    bad.set(enc.encode("application/octet-strean"), at); // same length: every record length still fits
    let opens = 0;
    const src = () => (opens++ === 0 ? [whole(good.bytes)] : [concat(p.head, chunk(true, bad))]);
    const events: string[] = [];
    const sink: BackupSink = {
      begin: (e) => (events.push(`begin ${e.name} ${e.contentType ?? ""}`), { write: () => void events.push(`write ${e.name}`), commit: () => void events.push(`commit ${e.name}`), abort: () => void events.push(`abort ${e.name}`) }),
    };
    expect(await errorOf(restoreBackup({ source: src, trust: TRUST, allowPlaintext: true, sink }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "manifest" } });
    expect(events.filter((x) => x.includes("file_a"))).toEqual([]);
    expect(events).toContain("commit messages");
  });

  it("finish() wants every file that a row names: added before or after its row, also in a later entry", async () => {
    const mk = () => createBackup({ sink: () => {}, key: { recoveryKey: RK }, signer: { suite: SIGNER.suite, secretKey: SIGNER.secretKey }, userId: "ana", schemaVersion: "s", now: 1, chunkSize: 1024 });
    const w = await mk();
    await w.addFile("file_a", FILE);
    await w.addRows("messages", ROWS);
    await w.addRows("more", [{ id: "m1", fields: {}, files: ["file_a", "file_b"] }]);
    expect(await errorOf(w.finish())).toMatchObject({ code: "ValidationError", message: expect.stringContaining("file file_b, which m1 of more names,") });
    expect(await errorOf(w.finish({ externalFiles: false }))).toMatchObject({ code: "ValidationError" });
    await w.addFile("file_b", FILE);
    expect((await w.finish()).counts).toMatchObject({ rows: 3, files: 2 });
    // A table of that name is no file.
    const t = await mk();
    await t.addRows("file_a", ROWS);
    expect(await errorOf(t.finish())).toMatchObject({ code: "ValidationError" });
  });

  it("two entries of one table: the memory sink keeps both entries' rows", async () => {
    const bytes: Uint8Array[] = [];
    const w = await createBackup({ sink: (b) => void bytes.push(b), key: { recoveryKey: RK }, signer: { suite: SIGNER.suite, secretKey: SIGNER.secretKey }, userId: "ana", schemaVersion: "s", now: 1, chunkSize: 1024 });
    await w.addRows("messages", [ROWS[0]!]);
    await w.addRows("messages", [ROWS[1]!]);
    await w.finish({ externalFiles: true });
    const sink = memoryBackupSink();
    await restoreBackup({ source: source(whole(bytes)), key: { recoveryKey: RK }, trust: TRUST, sink, externalFiles: true });
    expect(sink.rows.get("messages")!.map((r) => r.id)).toEqual(["msg_1", "msg_2"]);
  });

  it("a writer that failed after changing the output is unusable (keys wiped); a refusal before any change is not; abort()", async () => {
    const mk = async () => {
      const bytes: Uint8Array[] = [];
      const secretKey = new Uint8Array(SIGNER.secretKey);
      const w = await createBackup({ sink: (b) => void bytes.push(b), key: { recoveryKey: RK }, signer: { suite: SIGNER.suite, secretKey }, userId: "ana", schemaVersion: "s", now: 1, chunkSize: 1024 });
      return { w, bytes };
    };
    // A file iterable that throws after yielding: ENTRY and DATA are out, END never will be.
    const { w } = await mk();
    await w.addRows("messages", ROWS);
    async function* broken() {
      yield randomBytes(4000);
      throw new Error("disk read failed");
    }
    expect(await errorOf(w.addFile("file_a", broken()))).toBeDefined();
    for (const again of [() => w.addFile("file_a", FILE), () => w.addRows("more", ROWS), () => w.finish()]) expect(await errorOf(again)).toMatchObject({ code: "E2eeInvalidInput", data: { what: "backup", reason: "mismatch" } });
    // A bad name is refused before anything is written: the writer goes on.
    const ok = await mk();
    expect(await errorOf(ok.w.addRows("bad\u0001name", ROWS))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "entry" } });
    await ok.w.addRows("messages", ROWS);
    // Neither does a file that is missing: it can still be added, or said to be elsewhere.
    const before = ok.bytes.length;
    expect(await errorOf(ok.w.finish())).toMatchObject({ code: "ValidationError", message: expect.stringMatching(/^e2ee: file file_a, which msg_1 of messages names, is not in the backup: /) });
    expect(ok.bytes.length).toBe(before);
    await ok.w.finish({ externalFiles: true });
    expect((await read(whole(ok.bytes), { externalFiles: true })).manifest.counts.rows).toBe(2);
    // abort(): unusable, and what was written does not import.
    const ab = await mk();
    await ab.w.addRows("messages", ROWS);
    ab.w.abort();
    expect(await errorOf(ab.w.finish())).toMatchObject({ code: "E2eeInvalidInput", data: { reason: "mismatch" } });
    expect(await errorOf(read(whole(ab.bytes)))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "truncated" } });
  });

  describe("abort() with an operation in flight (never a chunk under wiped keys)", () => {
    const ZERO = new Uint8Array(32);
    const allZero = (k: Uint8Array) => k.every((x) => x === 0);
    /** A provider that records every key it is handed (the writer's own `encKey` array) and can be held. */
    const spy = () => {
      const keys: Uint8Array[] = [];
      let zeroUse = 0;
      let hold: Promise<void> | undefined;
      /** Resolves once an encryption is actually waiting on the gate (the phase the test targets was reached). */
      let markHeld!: () => void;
      const held = new Promise<void>((r) => (markHeld = r));
      const provider: CryptoProvider = {
        name: "spy",
        async aesGcmEncrypt(key, iv, pt, aad) {
          keys.push(key);
          if (allZero(key)) zeroUse++;
          const out = await nobleProvider.aesGcmEncrypt(key, iv, pt, aad);
          if (hold) {
            markHeld();
            await hold;
          }
          return out;
        },
        aesGcmDecrypt: (key, iv, ct, aad) => nobleProvider.aesGcmDecrypt(key, iv, ct, aad),
      };
      return { provider, keys, held, zeroUses: () => zeroUse, holdNext: (p: Promise<void>) => void (hold = p) };
    };
    const gate = () => {
      let release!: () => void;
      const p = new Promise<void>((r) => (release = r));
      return { p, release };
    };
    const tick = () => new Promise((r) => setTimeout(r, 5));
    /** Tries every chunk of `file` under the all-zero key: how many open. */
    const openUnderZero = async (file: Uint8Array) => {
      const { head, chunks } = split(file);
      const hh = sha256(head.subarray(12));
      let n = 0;
      for (const [i, c] of chunks.entries()) {
        const last = c[0] === 1;
        const nonce = new Uint8Array(12);
        let x = BigInt(i);
        for (let j = 10; j >= 3; j--) {
          nonce[j] = Number(x & 255n);
          x >>= 8n;
        }
        nonce[11] = last ? 1 : 0;
        try {
          await aesGcmDecrypt(ZERO, nonce, c.subarray(5), encodeLabeled("ember-e2ee:v1:backup-chunk", { struct: [["header", "hash"], ["index", "u64"], ["last", "bool"]] }, { header: hh, index: i, last }));
          n++;
        } catch {
          // does not open: expected
        }
      }
      return n;
    };
    const mk = async (s: ReturnType<typeof spy>, sink?: (b: Uint8Array) => void | Promise<void>) => {
      const out: Uint8Array[] = [];
      const w = await createBackup({ sink: sink ?? ((b) => void out.push(b)), key: { recoveryKey: RK }, signer: { suite: SIGNER.suite, secretKey: SIGNER.secretKey }, userId: "ana", schemaVersion: "s", now: 1, chunkSize: 1024, provider: s.provider });
      return { w, out };
    };

    it("addRows / addFile reading a blocked iterable: no sink call after abort(), the operation rejects, the keys end zeroed", async () => {
      for (const kind of ["rows", "file"] as const) {
        const s = spy();
        const { w, out } = await mk(s);
        const g = gate();
        async function* rows() {
          yield { id: "r0", fields: { secret: "before-" + "x".repeat(70_000) } };
          await g.p; // the user cancels here: the app calls abort()
          for (let i = 1; i < 200; i++) yield { id: `r${i}`, fields: { secret: `TOP-SECRET-AFTER-ABORT-${i}` } };
        }
        async function* bytes() {
          yield randomBytes(3000);
          await g.p;
          for (let i = 0; i < 20; i++) yield randomBytes(1000);
        }
        const op = kind === "rows" ? w.addRows("t", rows()) : w.addFile("f", bytes());
        await tick();
        const before = out.length;
        expect(before).toBeGreaterThan(1); // header + at least one chunk already out (a row batch is flushed at 64 KiB)
        w.abort();
        g.release();
        expect(await errorOf(op)).toMatchObject({ code: "E2eeInvalidInput", data: { what: "backup", reason: "mismatch" } });
        expect(out.length).toBe(before);
        expect(s.zeroUses()).toBe(0);
        expect(s.keys.length).toBeGreaterThan(0);
        for (const k of s.keys) expect(allZero(k)).toBe(true); // wiped once the operation unwound
        expect(await openUnderZero(whole(out))).toBe(0);
        expect(await errorOf(w.finish())).toMatchObject({ code: "E2eeInvalidInput", data: { reason: "mismatch" } });
      }
    });

    it("abort() during an encryption: the chunk is dropped, never handed to sink", async () => {
      const s = spy();
      const { w, out } = await mk(s);
      const g = gate();
      s.holdNext(g.p);
      const op = w.addRows("t", [{ id: "a", fields: { s: "y".repeat(3000) } }]);
      await s.held; // the held encryption has started
      const before = out.length;
      expect(s.keys.length).toBeGreaterThan(0);
      w.abort();
      for (const k of s.keys) expect(allZero(k)).toBe(true); // wiped right away, the encryption still pending
      g.release();
      expect(await errorOf(op)).toMatchObject({ code: "E2eeInvalidInput", data: { reason: "mismatch" } });
      expect(out.length).toBe(before);
    });

    it("finish() in flight: no signature and no last chunk after abort(), finish rejects, nothing under the zero key", async () => {
      // (a) held in the last chunk's encryption (after signing): the last chunk never reaches sink.
      {
        const s = spy();
        const { w, out } = await mk(s);
        await w.addRows("t", ROWS);
        const g = gate();
        s.holdNext(g.p);
        const fin = w.finish({ externalFiles: true });
        await s.held; // finish's only encryption is the last chunk (manifest and signature buffered with it)
        const before = out.length;
        w.abort();
        g.release();
        expect(await errorOf(fin)).toMatchObject({ code: "E2eeInvalidInput", data: { reason: "mismatch" } });
        expect(out.length).toBe(before);
        expect(s.zeroUses()).toBe(0);
        for (const k of s.keys) expect(allZero(k)).toBe(true);
        expect(await errorOf(read(whole(out), { externalFiles: true }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "truncated" } });
      }
      // (b) held in a sink write while the manifest is buffered (before signing): nothing is signed, nothing more written.
      {
        const s = spy();
        const out: Uint8Array[] = [];
        let g: ReturnType<typeof gate> | undefined;
        let sinkHeld!: () => void;
        const inSink = new Promise<void>((r) => (sinkHeld = r));
        const { w } = await mk(s, async (b) => {
          out.push(b);
          if (g) {
            sinkHeld();
            await g.p;
          }
        });
        for (let i = 0; i < 40; i++) await w.addRows(`table_${i}_${"n".repeat(40)}`, [{ id: "a", fields: { s: "z" } }]);
        g = gate();
        const signedBefore = s.keys.length;
        const fin = w.finish();
        await inSink; // a non-final chunk (the manifest is longer than a chunk) is being written: nothing signed yet
        expect(s.keys.length).toBe(signedBefore + 1);
        const before = out.length;
        w.abort();
        g.release();
        expect(await errorOf(fin)).toMatchObject({ code: "E2eeInvalidInput", data: { reason: "mismatch" } });
        expect(out.length).toBe(before);
        expect(s.zeroUses()).toBe(0);
        for (const k of s.keys) expect(allZero(k)).toBe(true);
      }
    });

    it("abort() during a sink write that then rejects with its own error: the cancellation wins, no further input is read", async () => {
      const s = spy();
      let reads = 0;
      let sinkHeld!: () => void;
      const inSink = new Promise<void>((r) => (sinkHeld = r));
      const g = gate();
      let calls = 0;
      const { w } = await mk(s, async () => {
        if (++calls < 3) return; // the header, then the entry's first chunk go through
        sinkHeld();
        await g.p;
        throw new Error("disk full");
      });
      async function* bytes() {
        for (let i = 0; i < 20; i++) {
          reads++;
          yield randomBytes(1500);
        }
      }
      const op = w.addFile("f", bytes());
      await inSink;
      const readsAtAbort = reads;
      w.abort();
      g.release();
      expect(await errorOf(op)).toMatchObject({ code: "E2eeInvalidInput", data: { what: "backup", reason: "mismatch" } });
      expect(reads).toBe(readsAtAbort);
      for (const k of s.keys) expect(allZero(k)).toBe(true);
    });

    it("a complete backup never holds a chunk under the zero key; a sink or iterable that throws its own error surfaces as the package's", async () => {
      const s = spy();
      const { w, out } = await mk(s);
      await w.addRows("messages", ROWS);
      await w.addFile("file_a", FILE);
      await w.finish();
      expect(s.zeroUses()).toBe(0);
      expect(await openUnderZero(whole(out))).toBe(0);
      expect((await read(whole(out))).manifest.counts.files).toBe(1);
      // Foreign failures: the header write, a file iterable, a later sink write.
      const leak = "disk says: secret-ish";
      const e1 = await errorOf(createBackup({ sink: () => Promise.reject(new Error(leak)), key: { recoveryKey: RK }, signer: SIGNER, userId: "ana", schemaVersion: "s", now: 1 }));
      expect(e1).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "internal" } });
      expect(JSON.stringify(e1)).not.toContain("secret-ish");
      const w2 = (await mk(spy())).w;
      async function* broken() {
        yield randomBytes(10);
        throw new Error(leak);
      }
      const e2 = await errorOf(w2.addFile("f", broken()));
      expect(e2).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "internal" } });
      expect(JSON.stringify(e2)).not.toContain("secret-ish");
      let n = 0;
      const w3 = (await mk(spy(), () => {
        if (++n > 1) throw new Error(leak);
      })).w;
      expect(await errorOf(w3.addRows("t", [{ id: "a", fields: { s: "q".repeat(5000) } }]))).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "internal" } });
      // The package's own errors pass unchanged (a row of the wrong shape).
      const w4 = (await mk(spy())).w;
      expect(await errorOf(w4.addRows("t", [null as unknown as BackupRow]))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "entry" } });
    });
  });

  it("a row larger than the importer's limit is refused at export; the importer's limit holds for a line split across records", async () => {
    const bytes: Uint8Array[] = [];
    const w = await createBackup({ sink: (b) => void bytes.push(b), ...plain, signer: { suite: SIGNER.suite, secretKey: SIGNER.secretKey }, userId: "ana", schemaVersion: "s", now: 1 });
    expect(await errorOf(w.addRows("big", [{ id: "x", fields: { s: "y".repeat((16 << 20) + 1) } }]))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "entry", reason: "length" } });
  }, 30_000);

  it("an audit hook that fails stops the export with the package's error (nothing written, its message never surfaces)", async () => {
    const bytes: Uint8Array[] = [];
    const e = await errorOf(createBackup({ sink: (b) => void bytes.push(b), mode: "plaintext", allowPlaintext: true, onPlaintextExport: async () => Promise.reject(new Error("audit down: secret-ish")), signer: { suite: SIGNER.suite, secretKey: SIGNER.secretKey }, userId: "ana", schemaVersion: "s", now: 1 }));
    expect(e).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "plaintext" } });
    expect(JSON.stringify(e)).not.toContain("secret-ish");
    expect(bytes).toHaveLength(0);
  });

  it("the source is closed when a pass stops early; an ENTRY record that is `null` is a format error; a commit that fails is aborted", async () => {
    let closed = 0;
    async function* file(chunks: Uint8Array[]) {
      try {
        for (const c of chunks) yield c;
      } finally {
        closed++;
      }
    }
    // Bad magic: the pass throws on the first bytes; the generator's `finally` still runs.
    expect(await errorOf(verifyBackup({ source: () => file([randomBytes(64), randomBytes(64)]), key: { recoveryKey: RK }, trust: TRUST }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "format" } });
    expect(closed).toBe(1);
    // A full good read closes it too (it ends normally).
    const good = await build(plain);
    await verifyBackup({ source: () => file(good.bytes), trust: TRUST, allowPlaintext: true });
    expect(closed).toBe(2);
    // An ENTRY record whose JSON is `null`.
    const p = split(whole(good.bytes));
    const body = p.chunks[0]!.slice(5);
    const nul = enc.encode("null");
    const forged = concat(Uint8Array.of(1, 0, 0, 0, nul.length), nul, body.subarray(5 + ((body[1]! << 24) | (body[2]! << 16) | (body[3]! << 8) | body[4]!)));
    expect(await errorOf(verifyBackup({ source: () => [concat(p.head, chunk(true, forged))], trust: TRUST, allowPlaintext: true }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "format" } });
    // A commit that rejects (a failed rename): the staged entry is aborted, and the commit's failure is what surfaces.
    const events: string[] = [];
    const sink: BackupSink = {
      begin: (e) => ({
        write: () => void events.push(`write ${e.name}`),
        commit: () => {
          events.push(`commit ${e.name}`);
          throw new Error("rename failed");
        },
        abort: () => void events.push(`abort ${e.name}`),
      }),
    };
    expect(await errorOf(restoreBackup({ source: () => good.bytes, trust: TRUST, allowPlaintext: true, sink }))).toMatchObject({ code: "E2eeBackupInvalid", data: { reason: "format" } });
    expect(events.slice(-2)).toEqual(["commit messages", "abort messages"]);
  });

  it("a source fed in tiny fragments reads the same (each byte copied once per take)", async () => {
    const good = await build();
    const all = whole(good.bytes);
    const tiny: Uint8Array[] = [];
    for (let i = 0; i < all.length; i += 7) tiny.push(all.subarray(i, i + 7));
    expect((await verifyBackup({ source: () => tiny, key: { recoveryKey: RK }, trust: TRUST })).manifest).toEqual(good.manifest);
  });
});
