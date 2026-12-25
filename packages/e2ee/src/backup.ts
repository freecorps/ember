/**
 * Portable backups, `.ember-backup` (docs/design/e2ee.md §6.2): a client (or a local CLI) streams selected tables and
 * the files they reference into one file, encrypted by default, with a signed manifest; the import verifies the WHOLE
 * file (signature, every hash, counts) before handing anything over, then re-seals each row for its destination.
 *
 * ## Container (v1)
 * `"EMBERBK1"` ‖ `u32 len ‖ header` ‖ chunks. The header is the canonical encoding (label
 * `"ember-e2ee:v1:backup-header"`) of `(mode, backupId, kdf, chunkSize, createdAt, kc?)`. A chunk is
 * `u8 flags (1 = last) ‖ u32 len ‖ bytes`; every chunk but the last carries exactly `chunkSize` plaintext bytes
 * (1 MiB by default).
 * - `encrypted` (default): the key comes from the Recovery Key (`kdf = hkdf$1$<salt>`: `HKDF(recoveryKey, salt,
 *   "ember-e2ee:v1:backup:recovery-kek")`) or a passphrase chosen at export (`kdf = scrypt$1$…`, never below the
 *   floor). `HKDF-Extract(salt = backupId, kek)` gives `encKey` and `commitKey` (the shared key-committing construction,
 *   `commit.ts`); the header carries `kc = HMAC(commitKey, "ember-e2ee:v1:backup:commit" ‖ 0x00 ‖ header without kc)`,
 *   checked in constant time before any chunk is decrypted. Chunk `i` is AES-256-GCM under `encKey` with the nonce
 *   `0x000000 ‖ u64 i ‖ u8 last` and AAD `encode("ember-e2ee:v1:backup-chunk", SHA-256(header), i, last)`: a chunk
 *   moved (reordered), dropped (truncated: the last flag is authenticated), taken from another backup (another
 *   `backupId`, so another key) or altered does not authenticate. A wrong key or passphrase fails at `kc`. All of
 *   these are `E2eeDecryptFailed { stage: "backup" }`.
 * - `plaintext` (opt-in, for portability / LGPD-GDPR exports): chunks in clear, integrity from the signed manifest.
 *   Exporting needs `allowPlaintext: true` AND an `onPlaintextExport` hook, awaited before the first byte is written
 *   (an error there aborts the export): that is where the app records the event (`audit.log` of
 *   `@freecorps/ember-audit`; the built-in wiring comes with PR 8). Importing one needs `allowPlaintext: true` too.
 *
 * ## Inside (the plaintext stream, cut into chunks)
 * Records `u8 type ‖ u32 len ‖ payload`: `ENTRY` (canonical JSON: index, kind, name, contentType?), `DATA` (≤ 64 KiB
 * each), `END`, then one `MANIFEST` and one `SIGNATURE`, and nothing after. Entries are `rows` (a table: NDJSON lines
 * `{ id, fields, files?, bodies? }` in Ember's tagged JSON) or `file` (a `FileId`'s bytes: the R2 object; streaming encrypted R2
 * files is PR 8, this is the entry interface). The content of a row's `v.blob()` fields is in the row, in their place, and
 * `bodies` names them: `addRows` gets it through `openBody`, or refuses the row. The manifest (canonical JSON, signed) holds the format version, the
 * backup id, the header's SHA-256, the timestamp, the app's schema version, the counts and, per entry, its kind, name,
 * size, row count and SHA-256. The signature is the exporter's Ed25519 key (Ed25519 + ML-DSA-65 with `pq-hybrid`):
 * their Master Identity Key or an active device key, context `"ember-e2ee:v1:backup-manifest"`.
 *
 * ## Import
 * `verifyBackup` reads it all once: header, `kc`, every chunk, every entry's hash, the signature by a key the caller
 * trusts (`trust.keys`, or `trust.user`: the Master Identity Key or an active device of a verified sigchain), counts,
 * order, and that every `FileId` a row names is a file entry (integrity of `FileId`s). `restoreBackup` does that, then
 * reads the source AGAIN and hands each entry to the sink, committing it only after its hash matched the verified
 * manifest (a source that changed between the passes fails before the changed entry is committed). `resealRow` seals
 * a restored row for its destination `(shard, table, scope, epoch)` with the row's `files` bound in the AAD, and each of its
 * bodies under a new key.
 */
import { EmberError } from "@freecorps/ember-server";
import { encodeJsonStable, parseValue } from "@freecorps/ember-values";
import { codecGuard, decodeLabeled, encodeLabeled, type Kind } from "./codec.ts";
import { commitLabels, commitment, committingKeys, type CommitKeys } from "./commit.ts";
import { aesGcmDecrypt, aesGcmEncrypt } from "./crypto/aes.ts";
import { concat, constantTimeEqual, fromUtf8, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { sign, signingPublicKey, verify, type SignatureSuite } from "./crypto/ed25519.ts";
import { hkdf, sha256 } from "./crypto/hkdf.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";
import { checkScryptLimits, decodeScryptParams, encodeScryptParams, newScryptParams, SCRYPT_DEFAULTS, type ScryptLimitOverrides } from "./crypto/scrypt.ts";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { bodyBytes, bodyId, isBodyRef, isContent, sealBody } from "./body-core.ts";
import { sealEnvelope, type E2eeSealKey } from "./envelope-crypto.ts";
import type { E2eeEnvelope } from "./envelope.ts";
import { assertBytes, backupInvalid, cryptoFailed, decryptFailed, guardAsync, invalidInput, isOwnErrorCode } from "./errors.ts";
import { base64url, fromBase64url } from "./grants.ts";
import { activeSigningKey, signingKeyId, type SignatureKey, type UserChainState } from "./sigchain.ts";
import { derivePassphraseKey, type ScryptRunner } from "./custody/passphrase.ts";
import { RECOVERY_KEY_LENGTH } from "./custody/recovery-key.ts";

export const BACKUP_MAGIC = "EMBERBK1";
export const BACKUP_CHUNK_SIZE = 1 << 20;
/** Bounds the reader enforces (server-independent, but a file can come from anywhere). */
export const BACKUP_LIMITS = Object.freeze({ minChunkSize: 1024, maxChunkSize: 1 << 20, dataRecord: 64 * 1024, entryRecord: 4096, manifest: 32 << 20, signature: 8192, header: 4096, entries: 1 << 20, rowLine: 16 << 20 });

const MAGIC = utf8(BACKUP_MAGIC);
const HEADER: Kind = { struct: [["mode", { enum: ["encrypted", "plaintext"] }], ["backupId", "hash"], ["kdf", "str"], ["chunkSize", "u64"], ["createdAt", "u64"], ["kc", { opt: "hash" }]] };
const CHUNK_AAD: Kind = { struct: [["header", "hash"], ["index", "u64"], ["last", "bool"]] };
const BACKUP_COMMIT = commitLabels("ember-e2ee:v1:backup");
const RECOVERY_KEK_INFO = utf8("ember-e2ee:v1:backup:recovery-kek");
const SIG_CONTEXT = "ember-e2ee:v1:backup-manifest";
const REC = { entry: 1, data: 2, end: 3, manifest: 4, signature: 5 } as const;
const TAG = 16;

export type BackupMode = "encrypted" | "plaintext";
/** What keys an encrypted backup: the Recovery Key, or a passphrase chosen at export. */
export type BackupKey = { recoveryKey: Uint8Array } | { passphrase: string; scrypt?: { N?: number; r?: number; p?: number }; scryptLimits?: ScryptLimitOverrides; runner?: ScryptRunner };
/**
 * One row of a `rows` entry: a document's id, its fields in clear, and the `FileId`s they reference. `bodies`: which of its
 * fields are a `v.blob()`; `fields` has their content (a string or bytes).
 */
export type BackupRow = { id: string; fields: Record<string, unknown>; files?: string[]; bodies?: string[] };
/**
 * The content of a document's `v.blob()` field, for `addRows`. `body`: what the document has there, an `E2eeBody` (open it with
 * `openBody` of `/blobs`) or, in clear, `{ id, size }`.
 */
export type BackupOpenBody = (body: { readonly id: string; readonly size: number }, of: { id: string; field: string }) => string | Uint8Array | Promise<string | Uint8Array>;
export type BackupEntryKind = "rows" | "file";
export type BackupManifestEntry = { kind: BackupEntryKind; name: string; size: number; sha256: string; rows?: number; contentType?: string };
export type BackupManifest = {
  v: 1;
  backupId: string;
  header: string;
  createdAt: number;
  schemaVersion: string;
  mode: BackupMode;
  userId: string;
  signer: { suite: SignatureSuite; publicKey: string };
  counts: { entries: number; rows: number; files: number; bytes: number };
  entries: BackupManifestEntry[];
};
/** The event a plaintext export records (the app writes it to `audit.log` in `onPlaintextExport`). */
export type PlaintextExportEvent = { type: "e2ee.backup.plaintext_export"; backupId: string; userId: string; createdAt: number; schemaVersion: string };

/** `bodies` of a row, undefined when it has none, null when it is not what a backup has. */
const namesIn = ({ bodies, fields }: Partial<BackupRow>): string[] | undefined | null =>
  bodies === undefined || (Array.isArray(bodies) && new Set(bodies).size === bodies.length && bodies.every((f) => typeof f === "string" && Object.hasOwn(Object(fields), f) && isContent(fields![f]))) ? bodies : null;
const STORAGE_ID = /^_storage_[0-9A-HJKMNP-TV-Z]{26}$/;
/** Whether a document's field is a `v.blob()`: a sealed body, one that is not sent yet, or the reference of one in clear. */
const blobIn = (x: unknown): "sealed" | "pending" | "clear" | undefined => {
  if (typeof x !== "object" || x === null) return undefined;
  const { sealed, fid, pending, size, text } = x as Record<string, unknown>;
  if (typeof sealed === "object" && sealed !== null && fid instanceof Uint8Array && fid.length === 16) return "sealed";
  if (typeof pending === "string" && typeof size === "number" && typeof text === "boolean") return "pending";
  return isBodyRef(x) && STORAGE_ID.test(x.id) ? "clear" : undefined;
};

/** The path of a `v.blob()` anywhere in `x`: an array, an object or a record may have one in clear. `files`: ids that are a `v.file()`. */
const blobBelow = (x: unknown, path: string, files: readonly string[]): string | undefined => {
  if (typeof x !== "object" || x === null || ArrayBuffer.isView(x)) return undefined;
  const what = blobIn(x);
  if (what) return what === "clear" && files.includes((x as { id: string }).id) ? undefined : path;
  for (const [k, y] of Object.entries(x)) {
    const at = blobBelow(y, Array.isArray(x) ? `${path}[${k}]` : `${path}.${k}`, files);
    if (at) return at;
  }
  return undefined;
};

type Header = { mode: BackupMode; backupId: Bytes; kdf: string; chunkSize: number; createdAt: number; kc?: Bytes };

const u32 = (n: number): Bytes => Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const readU32 = (b: Uint8Array, at: number): number => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function chunkNonce(index: number, last: boolean): Bytes {
  const n = new Uint8Array(12);
  let x = BigInt(index);
  for (let i = 10; i >= 3; i--) {
    n[i] = Number(x & 255n);
    x >>= 8n;
  }
  n[11] = last ? 1 : 0;
  return n;
}

const chunkAad = (headerHash: Uint8Array, index: number, last: boolean): Bytes =>
  codecGuard(
    () => encodeLabeled("ember-e2ee:v1:backup-chunk", CHUNK_AAD, { header: headerHash, index, last }),
    () => backupInvalid("format"),
  );
const encodeHeader = (h: Header): Bytes =>
  codecGuard(
    () => encodeLabeled("ember-e2ee:v1:backup-header", HEADER, h),
    () => backupInvalid("format"),
  );

/** The KEK of a backup: scrypt of the passphrase, or HKDF of the Recovery Key. */
async function kekOf(key: BackupKey, kdf: string, valid: boolean, limits: ScryptLimitOverrides | undefined, runner: ScryptRunner | undefined): Promise<Bytes> {
  if ("recoveryKey" in key) {
    const m = /^hkdf\$1\$([A-Za-z0-9_-]{43})$/.exec(kdf);
    let salt: Bytes = new Uint8Array(32);
    if (m && valid) {
      try {
        salt = fromBase64url(m[1]!);
      } catch {
        // stays zero: the commitment then fails
      }
    }
    return hkdf(key.recoveryKey, salt, RECOVERY_KEK_INFO, 32);
  }
  let params = null;
  if (valid && kdf.startsWith("scrypt$")) {
    try {
      params = decodeScryptParams(kdf, limits);
    } catch {
      params = null; // below the floor or malformed: refused, never derived
    }
  }
  return derivePassphraseKey(key.passphrase, params ?? newScryptParams({ N: SCRYPT_DEFAULTS.N, r: SCRYPT_DEFAULTS.r, p: SCRYPT_DEFAULTS.p }, limits), { ...(runner ? { runner } : {}), ...(limits ? { limits } : {}) });
}

function checkKey(key: BackupKey | undefined): asserts key is BackupKey {
  if (typeof key !== "object" || key === null) throw invalidInput("backup", "type");
  if ("recoveryKey" in key) assertBytes(key.recoveryKey, RECOVERY_KEY_LENGTH, "recoveryKey");
  else if (typeof (key as { passphrase?: unknown }).passphrase !== "string") throw invalidInput("passphrase", "type");
  if ("scryptLimits" in key && key.scryptLimits !== undefined) checkScryptLimits(key.scryptLimits);
}

// ------------------------------------------------------------------------------------------------ writer

export type BackupSignerInput = { suite: SignatureSuite; secretKey: Uint8Array };

export type CreateBackupInput = {
  /** Where the bytes go, in order (a file, a `WritableStream` writer, a download). */
  sink: (bytes: Uint8Array) => void | Promise<void>;
  mode?: BackupMode;
  /** Required for `encrypted`. */
  key?: BackupKey;
  /** `plaintext` needs both: the opt-in and the hook that records the event. */
  allowPlaintext?: boolean;
  onPlaintextExport?: (event: PlaintextExportEvent) => void | Promise<void>;
  /** Signs the manifest: the user's Master Identity Key or one of their devices' keys. */
  signer: BackupSignerInput;
  userId: string;
  /** The app's schema version the rows follow (e.g. its schema hash). */
  schemaVersion: string;
  now: number;
  /** Plaintext bytes per chunk (default and maximum 1 MiB; at least 1 KiB). */
  chunkSize?: number;
  provider?: CryptoProvider;
};

export interface BackupWriter {
  readonly backupId: string;
  /**
   * A table's rows (each `{ id, fields, files? }`; `files`: the `FileId`s the fields reference). A `v.blob()` field is written with
   * its content, which `openBody` gives. Without it, or when what it gives is not as long as the document says, the row is refused
   * (`ValidationError` with its id and field): a backup never leaves a body out in silence. A `v.blob()` inside an array, an object or
   * a record is refused with its path: a backup has no place for its content. (`{ id, size }` with the id of a `v.file()` that is in
   * the row's `files` is none.)
   */
  addRows(table: string, rows: Iterable<BackupRow> | AsyncIterable<BackupRow>, o?: { openBody?: BackupOpenBody }): Promise<void>;
  /** A file's bytes under its `FileId`. */
  addFile(fileId: string, data: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>, o?: { contentType?: string }): Promise<void>;
  /**
   * Writes the manifest and its signature, and the last chunk. Refused (`ValidationError` with the file and its row) while a row's
   * `files` name one that `addFile` was not given: add it and call this again, or say `externalFiles` for files that are kept
   * elsewhere (the reader then has to say it too).
   */
  finish(o?: { externalFiles?: boolean }): Promise<BackupManifest>;
  /**
   * Gives up: wipes the signing key and the backup keys this writer holds, right away, and makes it unusable. What
   * was already handed to `sink` is an unfinished backup (no manifest, no signature: an import refuses it); discard
   * it. With an operation in flight (`addRows`/`addFile` reading its iterable, `finish`), that operation stops at its
   * next step: nothing more reaches `sink` (no chunk, no signature), and it rejects (`E2eeInvalidInput { what:
   * "backup", reason: "mismatch" }`). One exception: an `abort()` while `finish` is already handing the last chunk to
   * `sink` makes `finish` reject, but that `sink` call has received a complete, signed backup an import accepts;
   * discard what `sink` received whenever `finish` did not resolve.
   */
  abort(): void;
}

const NAME = /^[^\u0000-\u001f]{1,512}$/;

/**
 * Starts a backup. For `plaintext`, `onPlaintextExport` is awaited before anything is written (a hook that fails stops
 * the export: `E2eeBackupInvalid { reason: "plaintext" }`, nothing written). A writer whose operation failed after it
 * changed the output (an iterable that threw mid-entry, a `sink` that failed) is unusable from then on (its keys
 * wiped): start again with a fresh writer and destination. A refusal before anything changed (a bad name) leaves it
 * usable. A foreign failure (a `sink`, an iterable or a scrypt runner that throws its own error) surfaces as
 * `E2eeCryptoFailed { stage: "internal" }`, never as is; the package's own errors pass unchanged.
 */
export async function createBackup(o: CreateBackupInput): Promise<BackupWriter> {
  const mode = o.mode ?? "encrypted";
  if (mode !== "encrypted" && mode !== "plaintext") throw invalidInput("backup", "format");
  const chunkSize = o.chunkSize ?? BACKUP_CHUNK_SIZE;
  if (!Number.isSafeInteger(chunkSize) || chunkSize < BACKUP_LIMITS.minChunkSize || chunkSize > BACKUP_LIMITS.maxChunkSize) throw invalidInput("backup", "range");
  if (typeof o.sink !== "function") throw invalidInput("backup", "type");
  if (typeof o.schemaVersion !== "string" || typeof o.userId !== "string" || o.userId.length === 0) throw invalidInput("backup", "type");
  if (mode === "plaintext" && (o.allowPlaintext !== true || typeof o.onPlaintextExport !== "function")) throw backupInvalid("plaintext");
  if (typeof o.signer !== "object" || o.signer === null) throw invalidInput("backup", "type");
  const signerPublic = signingPublicKey(o.signer.suite, o.signer.secretKey);
  const signerSecret = new Uint8Array(o.signer.secretKey);
  const backupId = randomBytes(32);
  const createdAt = o.now;
  let keys: CommitKeys | undefined;
  let header!: Bytes;
  // A foreign failure here (a scrypt runner, the caller's `sink`) never surfaces as is: `E2eeCryptoFailed { stage: "internal" }`.
  try {
    await guardAsync(async () => {
  if (mode === "plaintext") {
    const hook = o.onPlaintextExport!;
    await guardAsync(() => hook({ type: "e2ee.backup.plaintext_export", backupId: base64url(backupId), userId: o.userId, createdAt, schemaVersion: o.schemaVersion }), () => backupInvalid("plaintext"));
    header = encodeHeader({ mode, backupId, kdf: "", chunkSize, createdAt });
  } else {
    checkKey(o.key);
    const key = o.key;
    let kdf: string;
    if ("recoveryKey" in key) kdf = `hkdf$1$${base64url(randomBytes(32))}`;
    else {
      if ([...key.passphrase.normalize("NFKC")].length < 8) throw invalidInput("passphrase", "length");
      kdf = encodeScryptParams(newScryptParams(key.scrypt ?? {}, key.scryptLimits), key.scryptLimits);
    }
    const kek = await kekOf(key, kdf, true, "scryptLimits" in key ? key.scryptLimits : undefined, "runner" in key ? key.runner : undefined);
    try {
      keys = committingKeys(kek, backupId, BACKUP_COMMIT);
    } finally {
      zeroize(kek);
    }
    const core = encodeHeader({ mode, backupId, kdf, chunkSize, createdAt });
    header = encodeHeader({ mode, backupId, kdf, chunkSize, createdAt, kc: commitment(keys, BACKUP_COMMIT, core) });
  }
      await o.sink(concat(MAGIC, u32(header.length), header));
    }, () => cryptoFailed("internal"));
  } catch (e) {
    zeroize(signerSecret, keys?.encKey, keys?.commitKey);
    throw e;
  }
  const headerHash = sha256(header);

  // Pending plaintext as parts (one copy per emitted chunk, not per record).
  let parts: Uint8Array[] = [];
  let pendingLen = 0;
  let index = 0;
  const entries: BackupManifestEntry[] = [];
  let rows = 0;
  let files = 0;
  let bytes = 0;
  let done = false;
  let busy = false;
  /** Set once an operation failed after changing the output: the writer refuses everything from then on. */
  let failed = false;
  /** Set by `abort()`: an operation it interrupted rejects with the documented cancellation, whatever else failed. */
  let aborted = false;
  /** Whether the current operation changed the output (buffered or emitted bytes). */
  let touched = false;
  /** The files that rows name, each with the first row that does. */
  const referenced = new Map<string, string>();
  const wipe = () => {
    zeroize(signerSecret, keys?.encKey, keys?.commitKey);
    for (const p of parts) zeroize(p);
    parts = [];
    pendingLen = 0;
  };

  /**
   * Throws once the writer is aborted (or failed): checked before every output and after every suspension point, so
   * an operation that `abort()` interrupted never hands another byte to `sink` (nor signs, nor encrypts).
   */
  const alive = () => {
    if (failed || done) throw invalidInput("backup", "mismatch");
  };
  const emit = async (plain: Uint8Array, last: boolean) => {
    alive();
    touched = true;
    let out: Bytes;
    if (keys) out = await aesGcmEncrypt(keys.encKey, chunkNonce(index, last), plain, chunkAad(headerHash, index, last), o.provider ? { provider: o.provider } : {});
    else out = new Uint8Array(plain);
    alive(); // an abort() during the encryption: the chunk is dropped, never written
    index++;
    await o.sink(concat(Uint8Array.of(last ? 1 : 0), u32(out.length), out));
  };
  const push = async (b: Uint8Array) => {
    alive();
    touched = true;
    parts.push(b);
    pendingLen += b.length;
    // Emit full chunks only while more than one chunk is buffered: the last chunk is always the one `finish` emits.
    if (pendingLen <= chunkSize) return;
    let buf = concat(...parts);
    let at = 0;
    while (buf.length - at > chunkSize) {
      await emit(buf.subarray(at, at + chunkSize), false);
      at += chunkSize;
    }
    buf = buf.slice(at);
    parts = [buf];
    pendingLen = buf.length;
  };
  const record = async (type: number, payload: Uint8Array) => push(concat(Uint8Array.of(type), u32(payload.length), payload));
  const guardBusy = async <T>(f: () => Promise<T>): Promise<T> => {
    if (done || busy || failed) throw invalidInput("backup", "mismatch");
    busy = true;
    touched = false;
    try {
      // The caller's iterables and `sink` may throw anything: their failures surface as the package's error.
      return await guardAsync(f, () => cryptoFailed("internal"));
    } catch (e) {
      // Records of an unfinished entry are already out (or buffered): no retry can make this archive valid.
      if (touched) {
        failed = true;
        wipe();
      }
      // An accepted abort() wins over a callback (an iterable, `sink`) that rejected after it.
      if (aborted) throw invalidInput("backup", "mismatch");
      throw e;
    } finally {
      busy = false;
      // An abort() that arrived while this ran: the keys are wiped now that nothing uses them any more.
      if (failed) wipe();
    }
  };
  const entry = async (kind: BackupEntryKind, name: string, contentType: string | undefined, body: (data: (b: Uint8Array) => Promise<void>) => Promise<number | undefined>) => {
    if (typeof name !== "string" || !NAME.test(name)) throw invalidInput("entry", "format");
    if (contentType !== undefined && (typeof contentType !== "string" || contentType.length > 255)) throw invalidInput("entry", "format");
    if (entries.length >= BACKUP_LIMITS.entries) throw invalidInput("entry", "range");
    alive();
    const at = entries.length;
    await record(REC.entry, utf8(encodeJsonStable({ index: at, kind, name, ...(contentType !== undefined ? { contentType } : {}) })));
    const h = nobleSha256.create();
    let size = 0;
    const rowCount = await body(async (b) => {
      for (let i = 0; i < b.length; i += BACKUP_LIMITS.dataRecord) {
        const piece = b.subarray(i, i + BACKUP_LIMITS.dataRecord);
        h.update(piece);
        size += piece.length;
        await record(REC.data, piece);
      }
    });
    await record(REC.end, new Uint8Array(0));
    alive();
    entries.push({ kind, name, size, sha256: hexOf(h.digest()), ...(rowCount !== undefined ? { rows: rowCount } : {}), ...(contentType !== undefined ? { contentType } : {}) });
    bytes += size;
  };

  return {
    backupId: base64url(backupId),
    addRows: async (table, it, opts = {}) => {
      // (Said by name, and what `openBody` threw as it was: `guardBusy` would replace both.)
      let refused: { e: unknown } | undefined;
      await guardBusy(() =>
        entry("rows", table, undefined, async (data) => {
          let n = 0;
          let batch: Uint8Array[] = [];
          let batchLen = 0;
          const flush = async () => {
            if (batchLen === 0) return;
            const b = concat(...batch);
            batch = [];
            batchLen = 0;
            await data(b);
          };
          alive();
          for await (const r of it as AsyncIterable<BackupRow>) {
            alive();
            if (typeof r !== "object" || r === null || typeof r.id !== "string" || typeof r.fields !== "object" || r.fields === null) throw invalidInput("entry", "format");
            const fields = { ...r.fields };
            const names = namesIn(r);
            if (names === null) throw invalidInput("entry", "format");
            const bodies = new Set(names);
            const no = (field: string, why: string): never => {
              throw (refused = { e: new EmberError("ValidationError", `e2ee: ${field} of ${r.id} ${why}`) }).e;
            };
            if (r.files !== undefined && (!Array.isArray(r.files) || r.files.some((f) => typeof f !== "string"))) throw invalidInput("entry", "format");
            const files = r.files ?? [];
            for (const [f, x] of Object.entries(r.fields)) {
              if (bodies.has(f)) continue;
              const at = blobBelow(x, f, files);
              if (at && at !== f) no(at, "is a v.blob() inside another value, whose content a backup does not take: leave it out of the row, or move it to a field of the document");
              const what = at && blobIn(x);
              // (Its key, or its id, without its bytes would be a backup that cannot give it back.)
              if (what === "pending") no(f, "is a v.blob() that is not sent yet: back the document up once it is");
              if (!what) continue;
              if (!opts.openBody) no(f, "is a v.blob(): pass addRows an openBody, which gives its content");
              const { id, size, text } = x as { id: string; size: number; text?: boolean };
              const content = await (async () => opts.openBody!(x as never, { id: r.id, field: f }))().catch((e: unknown) => {
                throw (refused = { e }).e;
              });
              alive();
              if (!isContent(content) || bodyBytes(content).length !== size || (text !== undefined && text !== (typeof content === "string"))) no(f, `is not what openBody gave for it (${id})`);
              fields[f] = content;
              bodies.add(f);
            }
            const line = encodeJsonStable({ id: r.id, fields, ...(files.length ? { files: [...new Set(files)].sort() } : {}), ...(bodies.size ? { bodies: [...bodies].sort() } : {}) });
            const b = utf8(line + "\n");
            // What the importer accepts (a row's bytes, newline excluded): never a backup it would refuse.
            if (b.length - 1 > BACKUP_LIMITS.rowLine) {
              if (bodies.size) no([...bodies].join(", "), "is more than one row of a backup takes (16 MiB as JSON)");
              throw invalidInput("entry", "length");
            }
            for (const f of files) if (!referenced.has(f)) referenced.set(f, `${r.id} of ${table}`);
            batch.push(b);
            batchLen += b.length;
            if (batchLen >= BACKUP_LIMITS.dataRecord) await flush();
            alive(); // abort() during a batch flush: request no further row
            n++;
          }
          await flush();
          rows += n;
          return n;
        }),
      ).catch((e: unknown) => {
        throw refused ? refused.e : e;
      });
    },
    addFile: (fileId, src, opts = {}) =>
      guardBusy(() =>
        entry("file", fileId, opts.contentType, async (data) => {
          alive();
          if (src instanceof Uint8Array) await data(src);
          else for await (const b of src as AsyncIterable<Uint8Array>) {
            alive();
            if (!(b instanceof Uint8Array)) throw invalidInput("entry", "type");
            await data(b);
            alive(); // abort() during the sink write: request no further input
          }
          files++;
          return undefined;
        }),
      ),
    finish: async (f = {}) => {
      // (Before anything is written: the file can still be added.)
      if (!done && !busy && !failed && f.externalFiles !== true) {
        const added = new Set(entries.flatMap((e) => (e.kind === "file" ? [e.name] : [])));
        for (const [file, row] of referenced) if (!added.has(file)) throw new EmberError("ValidationError", `e2ee: file ${file}, which ${row} names, is not in the backup: add it with addFile, or say externalFiles when it is kept elsewhere`);
      }
      return guardBusy(async () => {
        const manifest: BackupManifest = {
          v: 1,
          backupId: base64url(backupId),
          header: hexOf(headerHash),
          createdAt,
          schemaVersion: o.schemaVersion,
          mode,
          userId: o.userId,
          signer: { suite: o.signer.suite, publicKey: base64url(signerPublic) },
          counts: { entries: entries.length, rows, files, bytes },
          entries,
        };
        const mbytes = utf8(encodeJsonStable(manifest));
        if (mbytes.length > BACKUP_LIMITS.manifest) throw invalidInput("backup", "length");
        await record(REC.manifest, mbytes);
        alive(); // never sign with a wiped (or about to be wiped) key
        await record(REC.signature, sign(o.signer.suite, signerSecret, SIG_CONTEXT, mbytes));
        await emit(concat(...parts), true);
        alive(); // abort() while the last chunk was being written: the backup is not reported finished
        parts = [];
        pendingLen = 0;
        done = true;
        zeroize(signerSecret, keys?.encKey, keys?.commitKey);
        return manifest;
      });
    },
    abort: () => {
      if (done || failed) return;
      failed = true;
      aborted = true;
      // Wiped now, even with an operation in flight (an iterable or a `sink` that never settles must not keep the
      // keys alive): that operation checks `failed` after every suspension point and before every output, so what
      // it may still compute under the wiped keys (a chunk being encrypted) is dropped, never handed to `sink`, and
      // `sign` (synchronous, right after such a check) never runs with the wiped seed. Its `finally` wipes again.
      wipe();
      if (!busy) done = true;
    },
  };
}

// ------------------------------------------------------------------------------------------------ reader

/** Something the import can read from the start as many times as it needs (a file: open it again). */
export type BackupSource = () => AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

/** Whom the manifest's signature may come from. */
export type BackupTrust = { keys?: readonly SignatureKey[]; user?: UserChainState };

export type ReadBackupInput = {
  source: BackupSource;
  /** Required for an encrypted backup. */
  key?: BackupKey;
  trust: BackupTrust;
  /** A plaintext backup is refused without it (`E2eeBackupInvalid { reason: "plaintext" }`). */
  allowPlaintext?: boolean;
  /** Rows may name `FileId`s that are not in the backup (they live elsewhere). Default false: refused (`files`). */
  externalFiles?: boolean;
  provider?: CryptoProvider;
};

export type VerifiedBackup = { manifest: BackupManifest; signer: SignatureKey };

/**
 * Pulls exact byte counts out of an async iterable of chunks: each `take` fills an exact-size buffer from the source's
 * fragments (each byte copied once), keeping only the unused tail of the latest fragment.
 */
class Reader {
  private tail: Uint8Array = new Uint8Array(0);
  private eof = false;
  private readonly it: AsyncIterator<Uint8Array> | Iterator<Uint8Array>;
  constructor(src: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
    this.it = Symbol.asyncIterator in src ? (src as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]() : (src as Iterable<Uint8Array>)[Symbol.iterator]();
  }
  /** `n` bytes, or null at a clean end of input before any of them. Throws `truncated` mid-way. */
  async take(n: number): Promise<Bytes | null> {
    if (this.tail.length >= n) {
      const out = this.tail.slice(0, n);
      this.tail = this.tail.subarray(n);
      return out;
    }
    const out = new Uint8Array(n);
    let got = 0;
    for (;;) {
      const k = Math.min(this.tail.length, n - got);
      out.set(this.tail.subarray(0, k), got);
      got += k;
      this.tail = this.tail.subarray(k);
      if (got === n) return out;
      const r = await this.it.next();
      if (r.done) {
        this.eof = true;
        if (got === 0) return null;
        throw backupInvalid("truncated");
      }
      if (!(r.value instanceof Uint8Array)) throw backupInvalid("format");
      this.tail = r.value;
    }
  }
  /** Closes the source when a pass stops before its end (a file handle released in a generator's `finally`). */
  async close(): Promise<void> {
    if (this.eof) return;
    this.eof = true;
    try {
      await this.it.return?.();
    } catch {
      // the pass's own outcome wins
    }
  }
}

type EntryState = { index: number; kind: BackupEntryKind; name: string; contentType?: string; hash: ReturnType<typeof nobleSha256.create>; size: number; rows: number; line: Uint8Array; files: Set<string> };

type Pass = {
  manifest: BackupManifest;
  manifestBytes: Bytes;
  signer: SignatureKey;
  computed: BackupManifestEntry[];
  referenced: Set<string>;
};

type SinkHooks = { begin(e: EntryState): Promise<void>; data(b: Bytes): Promise<void>; end(e: BackupManifestEntry): Promise<void> };

const isTrusted = (key: SignatureKey, trust: BackupTrust, userId: string): boolean => {
  let ok = false;
  for (const k of trust.keys ?? []) if (k.suite === key.suite && k.publicKey.length === key.publicKey.length && constantTimeEqual(k.publicKey, key.publicKey)) ok = true;
  if (trust.user && trust.user.userId === userId && activeSigningKey(trust.user, signingKeyId(key)) !== null) ok = true;
  return ok;
};

function parseManifest(b: Uint8Array): BackupManifest {
  let m: unknown;
  try {
    m = parseValue(fromUtf8(b));
  } catch {
    throw backupInvalid("manifest");
  }
  const x = m as BackupManifest;
  const okEntry = (e: BackupManifestEntry) =>
    typeof e === "object" && e !== null && (e.kind === "rows" || e.kind === "file") && typeof e.name === "string" && Number.isSafeInteger(e.size) && typeof e.sha256 === "string" && /^[0-9a-f]{64}$/.test(e.sha256) && (e.rows === undefined || Number.isSafeInteger(e.rows)) && (e.contentType === undefined || typeof e.contentType === "string");
  if (
    typeof x !== "object" ||
    x === null ||
    x.v !== 1 ||
    typeof x.backupId !== "string" ||
    typeof x.header !== "string" ||
    !Number.isSafeInteger(x.createdAt) ||
    typeof x.schemaVersion !== "string" ||
    (x.mode !== "encrypted" && x.mode !== "plaintext") ||
    typeof x.userId !== "string" ||
    typeof x.signer !== "object" ||
    x.signer === null ||
    (x.signer.suite !== "classic" && x.signer.suite !== "pq-hybrid") ||
    typeof x.signer.publicKey !== "string" ||
    typeof x.counts !== "object" ||
    x.counts === null ||
    !Array.isArray(x.entries) ||
    x.entries.length > BACKUP_LIMITS.entries ||
    !x.entries.every(okEntry)
  )
    throw backupInvalid("manifest");
  // Canonical: the signed bytes are the one encoding of this manifest.
  if (encodeJsonStable(x) !== fromUtf8(b)) throw backupInvalid("manifest");
  return x;
}

/** One full read of the backup (see the module comment). `hooks`: the restore pass. The source is closed however it ends. */
async function pass(o: ReadBackupInput, hooks: SinkHooks | null, expectManifest: Bytes | null): Promise<Pass> {
  const src = o.source();
  if (typeof src !== "object" || src === null || !(Symbol.asyncIterator in src || Symbol.iterator in src)) throw backupInvalid("format");
  const r = new Reader(src);
  try {
    return await readPass(o, r, hooks, expectManifest);
  } finally {
    await r.close();
  }
}

async function readPass(o: ReadBackupInput, r: Reader, hooks: SinkHooks | null, expectManifest: Bytes | null): Promise<Pass> {
  const magic = await r.take(MAGIC.length);
  if (!magic || !constantTimeEqual(magic, MAGIC)) throw backupInvalid("format");
  const hl = await r.take(4);
  if (!hl) throw backupInvalid("truncated");
  const headerLen = readU32(hl, 0);
  if (headerLen > BACKUP_LIMITS.header) throw backupInvalid("format");
  const headerBytes = await r.take(headerLen);
  if (!headerBytes) throw backupInvalid("truncated");
  const h = codecGuard(
    () => decodeLabeled("ember-e2ee:v1:backup-header", HEADER, headerBytes) as Header,
    () => backupInvalid("format"),
  );
  if (!Number.isSafeInteger(h.chunkSize) || h.chunkSize < BACKUP_LIMITS.minChunkSize || h.chunkSize > BACKUP_LIMITS.maxChunkSize) throw backupInvalid("format");
  const headerHash = sha256(headerBytes);
  let keys: CommitKeys | undefined;
  if (h.mode === "plaintext") {
    if (o.allowPlaintext !== true) throw backupInvalid("plaintext");
    if (h.kc !== undefined || h.kdf !== "") throw backupInvalid("format");
  } else {
    checkKey(o.key);
    const key = o.key;
    const limits = "scryptLimits" in key ? key.scryptLimits : undefined;
    const runner = "runner" in key ? key.runner : undefined;
    // One derivation whatever the header says (refused parameters derive at the defaults, then fail at `kc`).
    const kek = await guardAsync(() => kekOf(key, h.kdf, h.kc !== undefined, limits, runner), () => decryptFailed({ stage: "backup" }));
    try {
      keys = committingKeys(kek, h.backupId, BACKUP_COMMIT);
    } finally {
      zeroize(kek);
    }
    const core = encodeHeader({ mode: h.mode, backupId: h.backupId, kdf: h.kdf, chunkSize: h.chunkSize, createdAt: h.createdAt });
    const expected = commitment(keys, BACKUP_COMMIT, core);
    if (!h.kc || !constantTimeEqual(expected, h.kc)) {
      zeroize(keys.encKey, keys.commitKey);
      throw decryptFailed({ stage: "backup" });
    }
  }

  // The record parser over the plaintext stream.
  let pending: Uint8Array = new Uint8Array(0);
  let pos = 0;
  let cur: EntryState | null = null;
  const computed: BackupManifestEntry[] = [];
  const referenced = new Set<string>();
  const fileNames = new Set<string>();
  let manifestBytes: Bytes | null = null;
  let signature: Bytes | null = null;
  let ended = false;

  const onRowsLine = (e: EntryState, line: Uint8Array) => {
    if (line.length === 0) return;
    let row: unknown;
    try {
      row = parseValue(fromUtf8(line));
    } catch {
      throw backupInvalid("format");
    }
    const x = row as BackupRow;
    if (typeof x !== "object" || x === null || typeof x.id !== "string" || typeof x.fields !== "object" || x.fields === null) throw backupInvalid("format");
    if (x.files !== undefined) {
      if (!Array.isArray(x.files) || x.files.some((f) => typeof f !== "string")) throw backupInvalid("format");
      for (const f of x.files) referenced.add(f);
    }
    if (namesIn(x) === null) throw backupInvalid("format");
    e.rows++;
  };
  const feedRows = (e: EntryState, b: Uint8Array) => {
    let start = 0;
    for (let i = 0; i < b.length; i++) {
      if (b[i] !== 0x0a) continue;
      // The row's bytes (newline excluded) against the limit BEFORE they are joined and parsed: exactly at it passes.
      if (e.line.length + (i - start) > BACKUP_LIMITS.rowLine) throw backupInvalid("format");
      const line = concat(e.line, b.subarray(start, i));
      e.line = new Uint8Array(0);
      onRowsLine(e, line);
      start = i + 1;
    }
    if (start < b.length) {
      if (e.line.length + (b.length - start) > BACKUP_LIMITS.rowLine) throw backupInvalid("format");
      e.line = concat(e.line, b.subarray(start));
    }
  };
  const records = async (): Promise<void> => {
    for (;;) {
      if (pending.length - pos < 5) return;
      const type = pending[pos]!;
      const len = readU32(pending, pos + 1);
      const max = type === REC.data ? BACKUP_LIMITS.dataRecord : type === REC.entry ? BACKUP_LIMITS.entryRecord : type === REC.manifest ? BACKUP_LIMITS.manifest : type === REC.signature ? BACKUP_LIMITS.signature : 0;
      if (type < REC.entry || type > REC.signature || len > max) throw backupInvalid("format");
      if (pending.length - pos < 5 + len) return;
      const payload = pending.slice(pos + 5, pos + 5 + len);
      pos += 5 + len;
      if (signature) throw backupInvalid("format"); // nothing after the signature
      switch (type) {
        case REC.entry: {
          if (cur || manifestBytes) throw backupInvalid("format");
          let j: { index?: unknown; kind?: unknown; name?: unknown; contentType?: unknown };
          try {
            j = parseValue(fromUtf8(payload)) as typeof j;
          } catch {
            throw backupInvalid("format");
          }
          if (typeof j !== "object" || j === null || Array.isArray(j)) throw backupInvalid("format");
          if (j.index !== computed.length || (j.kind !== "rows" && j.kind !== "file") || typeof j.name !== "string" || !NAME.test(j.name) || (j.contentType !== undefined && typeof j.contentType !== "string")) throw backupInvalid("format");
          if (computed.length >= BACKUP_LIMITS.entries) throw backupInvalid("format");
          cur = { index: j.index as number, kind: j.kind, name: j.name, ...(j.contentType !== undefined ? { contentType: j.contentType as string } : {}), hash: nobleSha256.create(), size: 0, rows: 0, line: new Uint8Array(0), files: new Set() };
          if (hooks) await hooks.begin(cur);
          break;
        }
        case REC.data: {
          if (!cur) throw backupInvalid("format");
          cur.hash.update(payload);
          cur.size += payload.length;
          if (cur.kind === "rows") feedRows(cur, payload);
          if (hooks) await hooks.data(payload);
          break;
        }
        case REC.end: {
          if (!cur || len !== 0) throw backupInvalid("format");
          if (cur.kind === "rows" && cur.line.length > 0) throw backupInvalid("format"); // a row without its newline
          if (cur.kind === "file") fileNames.add(cur.name);
          const done: BackupManifestEntry = { kind: cur.kind, name: cur.name, size: cur.size, sha256: hexOf(cur.hash.digest()), ...(cur.kind === "rows" ? { rows: cur.rows } : {}), ...(cur.contentType !== undefined ? { contentType: cur.contentType } : {}) };
          computed.push(done);
          cur = null;
          if (hooks) await hooks.end(done);
          break;
        }
        case REC.manifest:
          if (cur || manifestBytes) throw backupInvalid("format");
          manifestBytes = payload;
          break;
        case REC.signature:
          if (!manifestBytes) throw backupInvalid("signature");
          signature = payload;
          break;
      }
    }
  };

  try {
    for (let index = 0; ; index++) {
      const fl = await r.take(5);
      if (!fl) throw backupInvalid("truncated");
      const flags = fl[0]!;
      const len = readU32(fl, 1);
      if (flags > 1 || len > h.chunkSize + TAG) throw backupInvalid("format");
      const body = await r.take(len);
      if (!body && len > 0) throw backupInvalid("truncated");
      const last = flags === 1;
      let plain: Bytes;
      if (keys) {
        try {
          plain = await aesGcmDecrypt(keys.encKey, chunkNonce(index, last), body ?? new Uint8Array(0), chunkAad(headerHash, index, last), o.provider ? { provider: o.provider } : {});
        } catch {
          throw decryptFailed({ stage: "backup" });
        }
      } else plain = body ?? new Uint8Array(0);
      if (!last && plain.length !== h.chunkSize) throw backupInvalid("format");
      pending = concat(pending.subarray(pos), plain);
      pos = 0;
      await records();
      if (last) {
        ended = true;
        break;
      }
    }
    if ((await r.take(1)) !== null) throw backupInvalid("format"); // bytes after the last chunk
  } finally {
    zeroize(keys?.encKey, keys?.commitKey);
  }
  if (!ended || pending.length - pos !== 0 || cur) throw backupInvalid("truncated");
  if (!manifestBytes) throw backupInvalid("truncated");
  if (!signature) throw backupInvalid("signature");
  const manifest = parseManifest(manifestBytes);
  let signer: SignatureKey;
  try {
    signer = { suite: manifest.signer.suite, publicKey: fromBase64url(manifest.signer.publicKey) };
  } catch {
    throw backupInvalid("signature");
  }
  let sigOk = false;
  try {
    sigOk = verify(signer.suite, signer.publicKey, SIG_CONTEXT, manifestBytes, signature);
  } catch {
    sigOk = false;
  }
  if (!sigOk) throw backupInvalid("signature");
  if (!isTrusted(signer, o.trust, manifest.userId)) throw backupInvalid("signer");
  // The manifest describes THIS file: its header, its mode, and exactly the entries read, in order.
  if (manifest.header !== hexOf(headerHash) || manifest.backupId !== base64url(h.backupId) || manifest.mode !== h.mode || manifest.createdAt !== h.createdAt) throw backupInvalid("manifest");
  if (manifest.entries.length !== computed.length) throw backupInvalid("manifest");
  let rowsTotal = 0;
  let filesTotal = 0;
  let bytesTotal = 0;
  for (let i = 0; i < computed.length; i++) {
    const a = manifest.entries[i]!;
    const b = computed[i]!;
    if (a.kind !== b.kind || a.name !== b.name || a.size !== b.size || a.rows !== b.rows || a.contentType !== b.contentType) throw backupInvalid("manifest");
    if (a.sha256 !== b.sha256) throw backupInvalid("hash");
    rowsTotal += b.rows ?? 0;
    filesTotal += b.kind === "file" ? 1 : 0;
    bytesTotal += b.size;
  }
  const c = manifest.counts;
  if (c.entries !== computed.length || c.rows !== rowsTotal || c.files !== filesTotal || c.bytes !== bytesTotal) throw backupInvalid("manifest");
  if (o.externalFiles !== true) for (const f of referenced) if (!fileNames.has(f)) throw backupInvalid("files");
  if (expectManifest && !constantTimeEqual(sha256(manifestBytes), expectManifest)) throw backupInvalid("manifest");
  return { manifest, manifestBytes, signer, computed, referenced };
}

function checkRead(o: ReadBackupInput): void {
  if (typeof o.source !== "function") throw invalidInput("backup", "type");
  if (typeof o.trust !== "object" || o.trust === null || (o.trust.keys === undefined && o.trust.user === undefined)) throw invalidInput("backup", "type");
}

/** Reads the whole backup and checks everything (see the module comment); nothing is handed over. */
export async function verifyBackup(o: ReadBackupInput): Promise<VerifiedBackup> {
  checkRead(o);
  const p = await pass(o, null, null);
  return { manifest: p.manifest, signer: p.signer };
}

/** One entry being restored: write its bytes to staging; `commit` comes only after its hash matched. */
export interface BackupEntryWriter {
  write(bytes: Uint8Array): void | Promise<void>;
  commit(): void | Promise<void>;
  abort(): void | Promise<void>;
}
export interface BackupSink {
  begin(entry: { index: number; kind: BackupEntryKind; name: string; contentType?: string }): BackupEntryWriter | Promise<BackupEntryWriter>;
}

/**
 * Verifies the backup (a full pass), then reads it again and restores it through `sink`: each entry's bytes go to its
 * writer as they are read (`write`, BEFORE its hash is known) and `commit()` runs only once the entry's SHA-256 matched
 * the verified manifest; on any mismatch the entry is `abort()`ed and the restore throws. So a sink must keep what
 * `write` gets STAGED (a temporary file, a buffer) and make it visible only in `commit()`. An entry whose kind, name or
 * content type differs from the verified manifest is refused before `begin`. Returns the verified manifest.
 */
export async function restoreBackup(o: ReadBackupInput & { sink: BackupSink }): Promise<VerifiedBackup> {
  checkRead(o);
  if (typeof o.sink?.begin !== "function") throw invalidInput("backup", "type");
  const first = await pass(o, null, null);
  const expected = first.manifest.entries;
  let w: BackupEntryWriter | null = null;
  let wi = -1;
  try {
    const second = await pass(
      o,
      {
        begin: async (e) => {
          const m = expected[e.index];
          // Everything the sink is told comes from the VERIFIED manifest's view of this entry (a source that changed
          // between the passes cannot slip in another content type for the same bytes).
          if (!m || m.kind !== e.kind || m.name !== e.name || m.contentType !== e.contentType) throw backupInvalid("manifest");
          wi = e.index;
          w = await o.sink.begin({ index: e.index, kind: e.kind, name: e.name, ...(e.contentType !== undefined ? { contentType: e.contentType } : {}) });
        },
        data: async (b) => {
          await w!.write(b);
        },
        end: async (done) => {
          const m = expected[wi]!;
          if (done.sha256 !== m.sha256 || done.size !== m.size) throw backupInvalid("hash");
          // `w` stays set until the commit succeeded: a commit that fails (a rename) is still aborted below.
          await w!.commit();
          w = null;
        },
      },
      sha256(first.manifestBytes),
    );
    return { manifest: second.manifest, signer: second.signer };
  } catch (e) {
    const cur = w as BackupEntryWriter | null;
    if (cur) {
      try {
        await cur.abort();
      } catch {
        // the restore's own error wins
      }
    }
    if (isOwnErrorCode(e, "E2eeBackupInvalid") || isOwnErrorCode(e, "E2eeDecryptFailed") || isOwnErrorCode(e, "E2eeInvalidInput")) throw e;
    throw backupInvalid("format");
  }
}

/**
 * A sink that keeps restored entries in memory (small backups, tests): rows parsed per table (several entries of one
 * table add up, in order), files as bytes. Only committed entries appear.
 */
export function memoryBackupSink(): BackupSink & { rows: Map<string, BackupRow[]>; files: Map<string, { data: Bytes; contentType?: string }> } {
  const rows = new Map<string, BackupRow[]>();
  const files = new Map<string, { data: Bytes; contentType?: string }>();
  return {
    rows,
    files,
    begin(e) {
      let staged = new Uint8Array(0);
      return {
        write: (b) => {
          staged = concat(staged, b);
        },
        commit: () => {
          if (e.kind === "file") files.set(e.name, { data: staged, ...(e.contentType !== undefined ? { contentType: e.contentType } : {}) });
          else rows.set(e.name, [...(rows.get(e.name) ?? []), ...parseRows(staged)]);
        },
        abort: () => {
          zeroize(staged);
        },
      };
    },
  };
}

/** The rows of a `rows` entry's bytes (NDJSON of `{ id, fields, files? }`). */
export function parseRows(bytes: Uint8Array): BackupRow[] {
  const out: BackupRow[] = [];
  for (const line of fromUtf8(bytes).split("\n")) {
    if (line.length === 0) continue;
    out.push(parseValue(line) as BackupRow);
  }
  return out;
}

/**
 * Seals a restored row for its destination: the same id (or `docId`), the fields encrypted for `(shard, table,
 * scope, epoch)` under `key`, and its `files` bound in the AAD (the `FileId`s stay what they were). A row with `bodies` needs
 * `chainGen` (the generation of the org's chain that `key` is of): each body is sealed under a new key, and comes in `bodies`, by
 * field, to be written beside `_e2ee` in the same call.
 */
export async function resealRow(
  row: BackupRow,
  dest: { shard: string; table: string; scope: string; epoch: number; key: E2eeSealKey; chainGen?: number; docId?: string; provider?: CryptoProvider },
): Promise<{ id: string; _e2ee: E2eeEnvelope; bodies?: Record<string, Uint8Array> }> {
  const { shard, table, scope, epoch, key, chainGen } = dest;
  const docId = dest.docId ?? row.id;
  const provider = dest.provider ? { provider: dest.provider } : {};
  const names = namesIn(row);
  if (names === null) throw invalidInput("entry", "format");
  if (names?.length && !Number.isSafeInteger(chainGen)) throw new EmberError("ValidationError", "e2ee: resealRow needs `chainGen` for a row with a v.blob()");
  const fields = { ...row.fields };
  const bodies: Record<string, Uint8Array> = {};
  const ids: Record<string, string> = {};
  for (const f of names ?? []) {
    const x = fields[f] as string | Uint8Array;
    const { d, bytes } = await sealBody(bodyBytes(x), typeof x === "string", { chainGen: chainGen!, scope, epoch, wkm: key.wkm }, dest.provider);
    fields[f] = d;
    bodies[f] = bytes;
    ids[f] = bodyId(d.fid);
  }
  const env = await sealEnvelope({ doc: { shard, table, docId }, scope, epoch, key, fields, ...(row.files ? { files: row.files } : {}), ...(names?.length ? { bodies: ids } : {}), ...provider });
  return { id: docId, _e2ee: env, ...(names?.length ? { bodies } : {}) };
}
