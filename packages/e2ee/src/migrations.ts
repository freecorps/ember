/**
 * `@freecorps/ember-e2ee/migrations`: encryption data migrations (docs/design/e2ee.md §7.2, PR 7), driven by
 * `ember e2ee migrate --direction encrypt|decrypt|rekey|upgrade-pq|reshape-fields|reseal-scope`.
 *
 *   // ember/ember.config.ts
 *   export default defineApp().use(e2eeComponent).use(workpool, { name: "e2eeMigrations" });
 *   // ember/e2eeMigrate.ts (the module name is the `module` option: the CLI finds the functions by it)
 *   const e2ee = new E2ee(components.e2ee);
 *   export const m = new E2eeMigrations(components.e2ee, { e2ee, manifest: e2eeManifest, module: "e2eeMigrate",
 *     pool: new Workpool(components.e2eeMigrations, { maxParallelism: 1 }) });
 *   export const { start, status, list, pause, resume, cancel, step, commit, batch, apply, applyOne, appendLegacy,
 *     legacyProofs, orgLinks, userLinks, userKtProof, ktProof, keyboxes, scopeKey, readFile, writeFile, deleteFile, readBody } = m.functions();
 *
 * Two paths, because the server never holds a private key:
 * - **Path A, `encrypt`, zero-access on the server** (`side: "server"`): only the scope's PUBLIC key is needed, so
 *   only `hpke-*` envelopes come out (the table's `wkms` must list one; the mode follows each scope's current key:
 *   X-Wing for an X-Wing epoch, X25519 for an X25519 one; a `scope-aes-gcm`-only table takes the client path, or this
 *   one then `reseal-scope`). Each step is a workpool action job: it reads a batch (`batch`, `_creationTime` order),
 *   seals every document in clear in the Worker (and its `v.file()` blobs: read from R2, sealed in 1 MiB chunks,
 *   stored as new objects; the plaintext blobs lose their refcount and go to the GC), then one mutation (`commit`)
 *   writes the batch with a CAS per document on the SHA-256 of its canonical stored form (`docHash`): a document
 *   edited since the read is not overwritten. The same mutation records the checkpoint and enqueues the next step, so
 *   `pause` / `cancel` take effect between batches (a step of an older `run` writes nothing). A step lost to an
 *   eviction (no retry: a step is never run twice) leaves the job without a chain: after `E2EE_MIGRATION_LEASE_MS`
 *   without a checkpoint, `start` / `resume` start a new one.
 * - **Path B, on a client / the operator** (`side: "client"`, `runClientMigration`): `decrypt`, `rekey`,
 *   `upgrade-pq`, `reshape-fields`, `reseal-scope`, and `encrypt` into `scope-aes-gcm`. The runner holds the keys
 *   (an `E2eeKeyring` + the org chain verified against a PIN or by Key Transparency: a chain the server serves on
 *   first contact is refused, `E2eeMigrationFailed { pin }`; and a CURRENT one: a Key Transparency view only once the
 *   witness covers every link served, `pendingLinks === 0`, waited for; any view at or above the operator's
 *   `minHead`, required for `rekey` / `upgrade-pq` / `decrypt` in every mode (a witness only sees the links the server
 *   maps into its log); never older than a view seen before, nor behind a key the operator's keyring holds: `{ head }`),
 *   transforms each batch with bounded concurrency and a
 *   pause between batches (throttling), and `apply` writes it with a CAS per document on the `kc` it read (the `kc`
 *   changes with every new DEK), checkpointing in the component (`migration_jobs`) so a dropped connection resumes
 *   from there. A new DEK on every re-seal (`sealEnvelope`); `wrapDek` (rewrap without decrypting) is never used.
 *   - every re-seal gives the item a new DEK, so in the SAME mutation as the new envelope the item's grants follow it
 *     (`grants.rekey`, CAS on the `kc` read AND the `grantsVersion` read): a grant is kept only when its grantor is
 *     still in the org, its signature verifies under the key the org chain signed for them (or, made by a device, it
 *     carries its DEK proof), it proves it was made with the item's OLD DEK (its `proof`, or for a scope target the
 *     runner unwraps it and compares), and its target is still authorized; then the new DEK goes to the same target
 *     (a scope at its current epoch). A grant that proves nothing is dropped (never laundered into a real one); a
 *     still-authorized target the runner cannot reach (another org's user, without `grants.recipient`) stops the run
 *     rather than lose its access (the job fails naming the grant; `grants.dropUnreachable` drops it instead). A
 *     device-signed grant needs its grantor's verified user chain (`grants.grantorChain`: the CLI's verifies it with
 *     Key Transparency). The grant list is the server's: `grants.revoke` (the operator's revocations, matched against
 *     the signed body; only with a `rekey` with `all`, which gives every document a new DEK) is always dropped. The `#k=`
 *     links are revoked. `decrypt` drops every grant (no envelope is left).
 *   - content from the server (plaintext, `hpke-*` envelopes or file chunks, a pair a `legacy_import` already covers,
 *     or the output of a custom `reshape`, which may copy any server-held field in) is published in a signed
 *     `legacy_import` BEFORE the batch is written, and the runner waits for the Key Transparency witness to cover it
 *     (`waitForKtCoverage`) first: provenance is inherited, never promoted to `"member"`. The org view the provenance
 *     is judged with is verified again after each batch is read (an import appended before a document was written is
 *     in it).
 *   - `decrypt` requires the org's signed policy to allow the table's module in clear (`plaintextAllowed`, as the
 *     client plugin: a `set_policy` first).
 *   - blind indexes (`_bi_*`) are recomputed for the new envelope when the runner is given them (`blindIndexes`,
 *     from the schema; each under its own key, PR 6's `namedBlindIndexKey`, so the plugin's `verifyDecoded` and
 *     `blindIndexQuery` accept them) and cleared otherwise, never left computed for the old one.
 *   - a write refused because the epoch moved (PR 6's server check, or ours) is read again (on the next pass) and
 *     sealed under the scope's current epoch.
 *
 * Completion (both paths): the cursor always moves on; a batch that wrote, lost a CAS or was refused makes its pass
 * "dirty", and a dirty pass is followed by another from the start of the table (a document written behind the
 * cursor, e.g. an offline client's backdated id, or one that kept changing, is read again). `done` is a full pass that
 * found nothing to do; after `MIGRATION_MAX_PASSES` the job fails (resumable). A `start` on a `done` job starts a fresh
 * pass (what was done may not be any more). `done` is what the shard reports: the runner trusts the server for having
 * served every document (it cannot see a document the server withholds).
 *
 * Mutations stay synchronous (D6): every crypto runs in actions or on the client; mutations only compare and write.
 */
import {
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  readShardRows,
  v,
  writeRetained,
  type E2eeClientManifest,
  type E2eeClientTable,
} from "@freecorps/ember-server";
import { encodeJson, encodeJsonStable, validate, type Shape } from "@freecorps/ember-values";
import { concat, constantTimeEqual, fromUtf8, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { sha256 } from "./crypto/hkdf.ts";
import { blindIndexWithKey, namedBlindIndexKey, type BlindIndexNormalization } from "./crypto/blind-index.ts";
import { E2EE_WKMS, isE2eeEnvelope, type E2eeEnvelope, type E2eeWkm } from "./envelope.ts";
import { envelopeContext, openEnvelope, sealEnvelope, unwrapDek, type E2eeDocContext, type E2eeKeyResolver, type E2eeSealKey } from "./envelope-crypto.ts";
import { isOwnErrorCode, migrationFailed } from "./errors.ts";
import { sealToPublicKey, type E2eePublicWkm } from "./seal.ts";
import { checkLegacyImport, collectLegacyProofs, legacyImportDigest, legacyImportTree, type LegacyImportPair } from "./legacy-import.ts";
import { base64url, createGrant, grantProof, grantSignedBy, grantSignedByChain, grantTargetKey, parseGrant, unwrapScopeGrant, type GrantBody, type GrantRecipient, type SignedGrant } from "./grants.ts";
import type { E2eeKeyring } from "./keys.ts";
import { collectSigchainPages, linkRef, parseSigchainLink, plaintextAllowed, signLink, type ChainRef, type LinkSigner, type OrgEvent, type SignedLink, type SigchainPage, type UserChainState, type VerifiedOrgChain } from "./sigchain.ts";
import { symWrapLength } from "./sym-wrap.ts";
import { waitForKtCoverage } from "./kt/monitor.ts";
import type { KtResult } from "./kt/verify.ts";
import type { CryptoProvider } from "./crypto/provider.ts";
import type { E2ee, E2eeComponentApi, E2eeGrantRow } from "./component.ts";
import { bodyBytes, bodyDescriptor, bodyId, believed, fitsRef, isBodyRef, isContent, openSealedBody, sealBody, type E2eeBodyDescriptor, type E2eeBodySealed } from "./body-core.ts";
import { e2eeFileRefValidator, fileRef, openFileBytes, sealedFileFormat, sealFileBytes, type E2eeFileRef } from "./files.ts";

// ------------------------------------------------------------------------------------------------ the contract

export const E2EE_MIGRATION_DIRECTIONS = ["encrypt", "decrypt", "rekey", "upgrade-pq", "reshape-fields", "reseal-scope"] as const;
export type E2eeMigrationDirection = (typeof E2EE_MIGRATION_DIRECTIONS)[number];
export type E2eeMigrationSide = "server" | "client";
export type E2eeMigrationState = "running" | "paused" | "canceled" | "done" | "failed";

/** A job as `status` / `list` give it (one per `(table, direction)` and shard). */
export type E2eeMigrationStatus = {
  name: string;
  direction: E2eeMigrationDirection;
  table: string;
  side: E2eeMigrationSide;
  state: E2eeMigrationState;
  /** Bumped on every start / resume / pause / cancel: a step of an older run writes nothing. */
  run: number;
  cursor: string | null;
  batchSize: number;
  /** Documents read (every pass), documents written, writes that lost their CAS or were refused, batches. */
  processed: number;
  changed: number;
  conflicts: number;
  batches: number;
  /** The pass over the table (see the module comment: `done` is a pass that found nothing to do). */
  pass: number;
  /** Documents a forced re-seal (`rekey` with `all`) still has to write (read again on the next passes). */
  pending?: string[];
  /** The job re-seals every document (`rekey` with `all`), whatever a later invocation passes. */
  forced?: boolean;
  /**
   * The pass of a forced job that re-seals every document (absent: 1): the org's chain moved during the full re-seal
   * (a member removed, a rotation), so it started over from the start of the table as this pass.
   */
  forcedPass?: number;
  /** The old bodies (`v.blob()`) that no document uses any more since this job, or an earlier one of its name, wrote others: when they go, `ember e2ee status` says. */
  bodiesReplaced?: number;
  /** The old bodies that another document still refers to: they stay, and with them their key, until that one is migrated as well. */
  bodiesHeld?: number;
  /**
   * The files (`v.file()`, `E2eeFileRef`) that the documents held before and that the job replaced and deleted, in its passes. `done` says
   * that their bytes are gone from the shard's storage, but for `filesHeld`: bytes that a file which was not deleted has too (the
   * same file in another document, or another file with the same content). Some of their ids: `heldFiles`.
   */
  filesReplaced?: number;
  filesHeld?: number;
  heldFiles?: string[];
  /** Why it failed. Of a running job: what it waits for, or a document whose write was refused. */
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
};

/** Documents per batch: default 50 (§7.2), at most `MAX_MIGRATION_BATCH`. */
export const DEFAULT_MIGRATION_BATCH = 50;
export const MAX_MIGRATION_BATCH = 256;
/** Documents a client runner transforms at once: at most this many. */
export const MAX_MIGRATION_CONCURRENCY = 64;
/** A server-side job with no checkpoint for this long lost its step chain: `start` / `resume` start a new one. */
export const E2EE_MIGRATION_LEASE_MS = 15 * 60_000;
/** Bytes of plaintext per sealed chunk of a file (`sealFileBlob`). */
export const FILE_CHUNK_BYTES = 1 << 20;
/** The bodies of `v.blob()` fields that one mutation writes (the engine's own limit): a batch is cut to it. */
const BATCH_BODY_BYTES = 8 << 20;
/** How long a batch waits when too many bodies are not copied to R2 yet: the Worker's, which seals it again, and at most the client's. */
const BACKLOG_WAIT_MS = 30_000;
/** How long the last batch waits for the collector to delete the files that the job replaced: moments, unless R2 refuses. */
const FILES_WAIT_MS = 5_000;
/** The largest body that the engine takes (`BLOB_MAX_BYTES`), sealed or not. */
const MAX_BODY_BYTES = 2 << 20;
/**
 * What a runner sends in one `apply`, as JSON: a batch full of bodies in base64 and their envelopes. A shard takes 32 MiB in one call. An
 * app that drives the runner over `/api/mutation` or a WebSocket has 1 MiB (`APP_SEND_BYTES`), which the runner learns from the refusal.
 */
const SEND_BYTES = 16 << 20;
const APP_SEND_BYTES = (1 << 20) - 4096;
/** More than a body grows by when it is sealed: header and tags. */
const SEAL_OVERHEAD = 128;
/** The content type of a sealed blob in R2. */
export const SEALED_FILE_CONTENT_TYPE = "application/vnd.ember.e2ee-file";

/** The job's name in the shard: one per table and direction. */
export const migrationJobName = (table: string, direction: E2eeMigrationDirection): string => `${table}:${direction}`;

const isDirection = (x: unknown): x is E2eeMigrationDirection => typeof x === "string" && (E2EE_MIGRATION_DIRECTIONS as readonly string[]).includes(x);
const isPublicWkm = (w: E2eeWkm): w is E2eePublicWkm => w === "hpke-x25519" || w === "hpke-x25519-mlkem768";
/** The zero-access mode of a scope key's KEM. */
const wkmOfKem = (kem: string): E2eePublicWkm | null => (kem === "x-wing" ? "hpke-x25519-mlkem768" : kem === "x25519" ? "hpke-x25519" : null);

/**
 * The fields version `fv` of a table's encrypted field list (`reshape-fields`): base64url of the first 12 bytes of
 * SHA-256 over the sorted names. An envelope sealed with another field list carries another `fv`.
 */
export function fieldsVersion(fields: readonly string[]): string {
  return base64url(sha256(utf8([...fields].sort().join("\u0000"))).slice(0, 12));
}

/**
 * The CAS digest of a stored document (path A, and the client `encrypt`): SHA-256 of its canonical tagged JSON with
 * sorted keys, system fields included. Synchronous (noble), so the commit mutation recomputes it in place.
 */
export function docHash(doc: Readonly<Record<string, unknown>>): Bytes {
  return sha256(utf8(encodeJsonStable(doc)));
}

/**
 * The digest a forced job binds its revocation list with (`grants.revoke`): SHA-256 over the distinct selectors,
 * sorted (the order and repeats of the list do not count). base64url, 43 characters.
 */
export function revokeDigest(revoke: readonly string[]): string {
  return base64url(sha256(utf8(JSON.stringify([...new Set(revoke)].sort()))));
}

/** The scope a document is sealed under, from the schema and the document (never from an envelope). */
export function scopeOfDoc(t: Pick<E2eeClientTable, "scope">, doc: Readonly<Record<string, unknown>>, orgId: string, userScope?: (doc: Readonly<Record<string, unknown>>) => string): string {
  const s = t.scope;
  if (s === "org") return `org:${orgId}`;
  if (s === "user") {
    if (!userScope) throw migrationFailed("scope");
    const u = userScope(doc);
    if (typeof u !== "string" || !u.startsWith("user:") || u.length <= 5) throw migrationFailed("scope");
    return u;
  }
  const key = doc[s.field];
  if (typeof key !== "string" && typeof key !== "number" && typeof key !== "bigint") throw migrationFailed("scope");
  return `${s.kind}:${String(key)}`;
}

// ------------------------------------------------------------------------------------------------ files

const STORAGE_ID = /^_storage_[0-9A-HJKMNP-TV-Z]{26}$/;
const isFileRef = (x: unknown, inUnion: boolean): x is string => typeof x === "string" && x.length > 0 && (!inUnion || STORAGE_ID.test(x) || /^[a-z0-9]{31,37}$/.test(x));

/**
 * Rewrites every file id in `value` (its `v.file()` positions, as `collectFiles` of the server finds them: inside a
 * union only strings shaped like storage ids), in traversal order. `fn` gets the id and its ordinal. In a union the
 * member the value matches (`validate`, the validator's own rule) is walked; a value no member matches is left alone.
 */
export async function mapFiles(shape: Shape, value: unknown, fn: (id: string, ordinal: number) => Promise<string>, counter = { n: 0 }, inUnion = false): Promise<unknown> {
  if (value === undefined || value === null) return value;
  switch (shape.kind) {
    case "file":
      return isFileRef(value, inUnion) ? fn(value, counter.n++) : value;
    case "object": {
      if (typeof value !== "object" || Array.isArray(value)) return value;
      const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
      for (const [k, f] of Object.entries(shape.fields)) if (Object.hasOwn(out, k)) out[k] = await mapFiles(f.shape, out[k], fn, counter, inUnion);
      return out;
    }
    case "array": {
      if (!Array.isArray(value)) return value;
      const out: unknown[] = [];
      for (const x of value) out.push(await mapFiles(shape.item, x, fn, counter, inUnion));
      return out;
    }
    case "record": {
      if (typeof value !== "object" || Array.isArray(value)) return value;
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(value as Record<string, unknown>)) out[k] = await mapFiles(shape.value, x, fn, counter, inUnion);
      return out;
    }
    case "union": {
      // A file string matches the `v.file()` member; any other value, the first member it validates against.
      const fileMember = shape.members.find((m) => m.kind === "file");
      if (fileMember && typeof value === "string") return mapFiles(fileMember, value, fn, counter, true);
      const member = shape.members.find((m) => m.kind !== "file" && validate(m, value).ok);
      return member ? mapFiles(member, value, fn, counter, true) : value;
    }
    default:
      return value;
  }
}

/** Where a file sits in a document's payload: its field and its position among that field's files. */
export type FileSlot = { field: string; ordinal: number };

/** The slot of every file id of `fields` (no I/O): where each one was sealed (a file ref: its `id`). */
async function fileSlots(t: E2eeClientTable, fields: Record<string, unknown>, known?: ReadonlySet<string>): Promise<Map<string, FileSlot>> {
  const slots = new Map<string, FileSlot>();
  await rewriteFileValues(
    t,
    fields,
    async (x, slot) => {
      const id = typeof x === "string" ? x : x.id;
      if (!slots.has(id)) slots.set(id, slot);
      return x;
    },
    known,
  );
  return slots;
}

// ------------------------------------------------------------------------------------------------ files (EMBERF2)

/**
 * Whether a shape is an `E2eeFileRef` (`e2eeFileRefValidator`): an object with `v: 1`, a `v.file()` `id`, the File
 * DEK `key` and the header's `fid` (bytes), `chunk`, `size`, `sha256`. Its file is an `EMBERF2` object whose key
 * travels in the payload (PR 8), not a `sealFileBlob` (`EMBERF1`) bound to the document's slot. An object that adds
 * fields of its own (`{ ...refFields, attachment: v.file() }`) is one too: its reference is rotated as one, and its
 * other fields are kept and walked (`refPosition`, #207).
 */
const isFileRefShape = (s: Shape): boolean => {
  if (s.kind !== "object") return false;
  const f = s.fields;
  return f.v?.shape.kind === "literal" && f.v.shape.value === 1 && f.id?.shape.kind === "file" && f.key?.shape.kind === "bytes" && f.fid?.shape.kind === "bytes" && !!f.chunk && !!f.size && !!f.sha256;
};
const FILE_REF_FIELDS: ReadonlySet<string> = new Set(Object.keys((e2eeFileRefValidator.shape as Extract<Shape, { kind: "object" }>).fields));
/** A position no schema member fits: `migrateFile` refuses whatever it holds. */
const NO_FIT: FileAccepts = { file: false, ref: false };
const ANY: Shape = { kind: "any" };
const relaxedMemo = new WeakMap<Shape, Shape>();
/**
 * `s` with every file position (a `v.file()`, an `E2eeFileRef`) taking anything: what a value still in a schema's
 * previous file layout validates against. A reference shape keeps its own fields, only its extra ones relaxed.
 */
function relaxedFiles(s: Shape, top = true): Shape {
  const hit = relaxedMemo.get(s);
  if (hit && top) return hit;
  let out: Shape;
  if (s.kind === "file") out = ANY;
  else if (s.kind === "object" && isFileRefShape(s)) out = top ? { kind: "object", fields: Object.fromEntries(Object.entries(s.fields).map(([k, f]) => [k, FILE_REF_FIELDS.has(k) ? f : { ...f, shape: relaxedFiles(f.shape, false) }])) } : ANY;
  else if (s.kind === "object") out = { kind: "object", fields: Object.fromEntries(Object.entries(s.fields).map(([k, f]) => [k, { ...f, shape: relaxedFiles(f.shape, false) }])) };
  else if (s.kind === "array") out = { ...s, item: relaxedFiles(s.item, false) };
  else if (s.kind === "record") out = { ...s, value: relaxedFiles(s.value, false) };
  else if (s.kind === "union") out = { kind: "union", members: s.members.map((m) => relaxedFiles(m, false)) };
  else out = s;
  if (top) relaxedMemo.set(s, out);
  return out;
}
/**
 * A file a rewritten value holds more often than the walk handed it to `fn` (`visits`, per id): a reference object,
 * or a string the old envelope's inventory lists, at any depth. Counted per POSITION, not per id (CodeRabbit, #207): the
 * same id in a visited `v.file()` and in a position a member took as text is still caught. Undefined when every
 * occurrence went through the walk.
 */
function unaccountedFile(x: unknown, known: ReadonlySet<string> | undefined, visits: ReadonlyMap<string, number>): FileValue | undefined {
  const seen = new Map<string, { n: number; value: FileValue }>();
  const count = (id: string, value: FileValue) => {
    const c = seen.get(id);
    if (c) c.n++;
    else seen.set(id, { n: 1, value });
  };
  const walk = (y: unknown, depth: number): void => {
    if (depth > 32) return;
    if (typeof y === "string") {
      if (known?.has(y)) count(y, y);
      return;
    }
    if (typeof y !== "object" || y === null || y instanceof Uint8Array) return;
    const r = y as { v?: unknown; id?: unknown; key?: unknown };
    if (r.v === 1 && typeof r.id === "string" && r.key instanceof Uint8Array) {
      // One reference: its id once; only the fields it adds are walked (an extended reference's own files).
      count(r.id, y as E2eeFileRef);
      for (const [k, z] of Object.entries(y)) if (!FILE_REF_FIELDS.has(k)) walk(z, depth + 1);
      return;
    }
    for (const z of Array.isArray(y) ? y : Object.values(y)) walk(z, depth + 1);
  };
  walk(x, 0);
  for (const [id, c] of seen) if (c.n > (visits.get(id) ?? 0)) return c.value;
  return undefined;
}
/** The fields a reference shape adds to `e2eeFileRefValidator`'s (none for the validator itself). */
const refExtras = (s: Shape): Array<[string, Shape]> => (s.kind === "object" ? Object.entries(s.fields).filter(([k]) => !FILE_REF_FIELDS.has(k)).map(([k, f]): [string, Shape] => [k, f.shape]) : []);
/**
 * What a file position accepts: a bare `v.file()` id, an `E2eeFileRef`, or both (a union of the two). `ref`: the
 * reference fields the position's shape gives (`refCore`): a reference written there validates against them, and its
 * `chunk` follows them when they fix one (#207).
 */
type FileAccepts = { file: boolean; ref: boolean; refShape?: Shape };
const refCoreMemo = new WeakMap<Shape, Shape>();
/** The reference fields of a reference shape (an extended one's own fields left out): what a rotated reference must fit. */
function refCore(s: Shape): Shape {
  const hit = refCoreMemo.get(s);
  if (hit) return hit;
  const out: Shape = s.kind === "object" ? { kind: "object", fields: Object.fromEntries(Object.entries(s.fields).filter(([k]) => FILE_REF_FIELDS.has(k))) } : s;
  refCoreMemo.set(s, out);
  return out;
}
/** A reference value's own fields (those of `e2eeFileRefValidator`), its other fields left out. */
const refFieldsOf = (x: E2eeFileRef): Record<string, unknown> => Object.fromEntries(Object.entries(x).filter(([k]) => FILE_REF_FIELDS.has(k)));
/** The chunk size a reference shape fixes (`chunk: v.literal(n)`), if any. */
function fixedChunk(s: Shape | undefined): number | undefined {
  const c = s?.kind === "object" ? s.fields.chunk?.shape : undefined;
  return c?.kind === "literal" && typeof c.value === "number" ? c.value : undefined;
}
type FileValue = string | E2eeFileRef;
const fileIdOf = (x: FileValue): string => (typeof x === "string" ? x : x.id);
const isRefValue = (x: unknown): x is E2eeFileRef => typeof x === "object" && x !== null && !Array.isArray(x) && typeof (x as { id?: unknown }).id === "string";

/**
 * `mapFiles` that stops at an `E2eeFileRef` (the whole reference is one file position, its `id` the file) and tells
 * `fn` what the position accepts. A bare id where only a reference fits (a `reshape-fields` from `v.file()` to an
 * `E2eeFileRef`) is handed over too. Ordinals count positions in traversal order, as `mapFiles` counts ids.
 */
async function mapFileValues(shape: Shape, value: unknown, fn: (x: FileValue, ordinal: number, accepts: FileAccepts) => Promise<FileValue>, counter: { n: number }, inUnion = false, known?: ReadonlySet<string>): Promise<unknown> {
  if (value === undefined || value === null) return value;
  if (isFileRefShape(shape)) {
    if (isRefValue(value)) return refPosition(shape, value, fn, counter, inUnion, known, false);
    return isFileRef(value, inUnion) ? fn(value, counter.n++, { file: false, ref: true, refShape: refCore(shape) }) : value;
  }
  switch (shape.kind) {
    case "file":
      if (isRefValue(value)) return fn(value, counter.n++, { file: true, ref: false });
      return isFileRef(value, inUnion) ? fn(value, counter.n++, { file: true, ref: false }) : value;
    case "object": {
      if (typeof value !== "object" || Array.isArray(value)) return value;
      const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
      for (const [k, f] of Object.entries(shape.fields)) if (Object.hasOwn(out, k)) out[k] = await mapFileValues(f.shape, out[k], fn, counter, inUnion, known);
      return out;
    }
    case "array": {
      if (!Array.isArray(value)) return value;
      const out: unknown[] = [];
      for (const x of value) out.push(await mapFileValues(shape.item, x, fn, counter, inUnion, known));
      return out;
    }
    case "record": {
      if (typeof value !== "object" || Array.isArray(value)) return value;
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(value as Record<string, unknown>)) out[k] = await mapFileValues(shape.value, x, fn, counter, inUnion, known);
      return out;
    }
    case "union": {
      const fileMember = shape.members.some((m) => m.kind === "file");
      const refMembers = shape.members.filter(isFileRefShape);
      const refMember = refMembers[0];
      // A string that a non-file member takes (a literal sentinel, a `v.string()`, beside a reference with no bare
      // `v.file()`: CodeRabbit, #207) stays that member's, unless the payload's own (authenticated) inventory lists it
      // (`known`: the old envelope's `files`): then it is a file the document holds (a `v.file()` that became
      // `v.union(ref, v.string())`), kept in the new inventory. Any other id-like string is a file.
      const asOther = typeof value === "string" && !fileMember && !known?.has(value) && shape.members.some((m) => m.kind !== "file" && !isFileRefShape(m) && validate(m, value).ok);
      if (typeof value === "string" && !asOther && (fileMember || refMember) && isFileRef(value, true)) return fn(value, counter.n++, { file: fileMember, ref: !!refMember, ...(refMember ? { refShape: refCore(refMember) } : {}) });
      // A reference: the reference member that takes it (of several extended ones, the one whose own fields it has:
      // CodeRabbit, #207), else one that takes it with its own file positions as they were before a schema change.
      if (isRefValue(value)) {
        const rm = refMembers.find((m) => validate(m, value).ok) ?? refMembers.find((m) => validate(relaxedFiles(m), value).ok);
        if (rm) return refPosition(rm, value, fn, counter, true, known, fileMember);
      }
      const member = shape.members.find((m) => m.kind !== "file" && !isFileRefShape(m) && validate(m, value).ok);
      if (member) return mapFileValues(member, value, fn, counter, true, known);
      if (fileMember && !refMember && isRefValue(value) && validate(e2eeFileRefValidator.shape, value).ok) return fn(value, counter.n++, { file: true, ref: false });
      // No member takes it as stored: one may with its file positions in either form (a nested `v.file()` that became
      // an `E2eeFileRef`, or back, the payload still the old way: CodeRabbit, #207). Walked as that member, each such
      // position reaches `fn`, which converts it or refuses it (`filesOutOfShape` sees it).
      const loose = shape.members.find((m) => m.kind !== "file" && !isFileRefShape(m) && validate(relaxedFiles(m), value).ok);
      if (loose) return mapFileValues(loose, value, fn, counter, true, known);
      // Nothing takes it: kept as it is. A file in it is never handed to `fn`, which `rewriteFileValues` refuses.
      return value;
    }
    default:
      return value;
  }
}

/**
 * One reference position: the reference handed to `fn` (rotated, kept, opened) as one, and the fields its shape adds
 * to `e2eeFileRefValidator`'s kept and walked. Ordinals follow the shape's field order, the reference taking its `id`
 * field's place, as a plain object walk numbers them (an `EMBERF1` file in an extra field keeps the slot it was sealed
 * at: CodeRabbit, #207). A reference with such fields only fits a reference (`file: false`): a bare id would drop them.
 */
async function refPosition(shape: Shape, value: E2eeFileRef, fn: (x: FileValue, ordinal: number, accepts: FileAccepts) => Promise<FileValue>, counter: { n: number }, inUnion: boolean, known: ReadonlySet<string> | undefined, file: boolean): Promise<unknown> {
  const extras = refExtras(shape);
  if (!extras.length) return fn(value, counter.n++, { file, ref: true, refShape: refCore(shape) });
  if (shape.kind !== "object") throw migrationFailed("files");
  const src = value as unknown as Record<string, unknown>;
  const walked: Record<string, unknown> = {};
  let head: FileValue | undefined;
  for (const [k, f] of Object.entries(shape.fields)) {
    if (k === "id") head = await fn(value, counter.n++, { file: false, ref: true, refShape: refCore(shape) });
    else if (!FILE_REF_FIELDS.has(k) && Object.hasOwn(src, k)) walked[k] = await mapFileValues(f.shape, src[k], fn, counter, inUnion, known);
  }
  if (head === undefined || typeof head === "string") throw migrationFailed("files");
  return { ...Object.fromEntries(Object.entries(src).filter(([k]) => !FILE_REF_FIELDS.has(k))), ...head, ...walked };
}

/**
 * `rewriteFiles` over file positions (bare ids and `E2eeFileRef`s): the new fields and every file id they hold.
 *
 * Two rules close the layout cases a walk over the destination schema cannot tell apart (#207), whatever union member
 * or nesting led there; each refusal goes through `fn` with `NO_FIT` (`migrateFile` refuses it, naming the file):
 * - every file the rewritten field still holds (a reference object, or a string the old envelope's inventory lists)
 *   was handed to `fn`: none is sealed outside the new inventory (a member that took it as text, a value no member
 *   takes);
 * - a field where `fn` changed a file's form (a bare id into a reference, or back) validates against the field's
 *   shape: a reference the runner cannot complete (an extended one with required fields of its own) is refused.
 */
async function rewriteFileValues(t: E2eeClientTable, fields: Record<string, unknown>, fn: (x: FileValue, slot: FileSlot, accepts: FileAccepts) => Promise<FileValue>, known?: ReadonlySet<string>): Promise<{ fields: Record<string, unknown>; files: string[] }> {
  if (!t.files) return { fields, files: [] };
  const files: string[] = [];
  const out: Record<string, unknown> = { ...fields };
  for (const f of Object.keys(t.files).sort()) {
    const shape = t.files[f];
    if (!shape || !Object.hasOwn(out, f)) continue;
    const counter = { n: 0 };
    /** How many positions `fn` returned each id at (what the rewritten field must hold no more of). */
    const visits = new Map<string, number>();
    const converted: FileValue[] = [];
    out[f] = await mapFileValues(
      shape,
      out[f],
      async (x, ordinal, accepts) => {
        const next = await fn(x, { field: f, ordinal }, accepts);
        // Every reference written (rotated, converted, kept) fits its position's reference fields (CodeRabbit, #207: a
        // `chunk` the schema fixes, say); one that does not is refused, the original envelope kept.
        // Its own fields only (CodeRabbit, #207): an extended reference kept as it is still carries its other fields,
        // which `refPosition` walks and puts back.
        if (typeof next !== "string" && accepts.refShape && !validate(accepts.refShape, refFieldsOf(next)).ok) return fn(x, { field: f, ordinal }, NO_FIT);
        const id = typeof next === "string" ? next : next.id;
        files.push(id);
        visits.set(id, (visits.get(id) ?? 0) + 1);
        if (typeof next !== typeof x) converted.push(x);
        return next;
      },
      counter,
      false,
      known,
    );
    if (converted.length && !validate(shape, out[f]).ok) await fn(converted[0]!, { field: f, ordinal: counter.n++ }, NO_FIT);
    const left = unaccountedFile(out[f], known, visits);
    if (left !== undefined) await fn(left, { field: f, ordinal: counter.n++ }, NO_FIT);
  }
  return { fields: out, files };
}

/** What a file migration step reads, writes and seals with (the server's storage or the client's transport). */
type FileIo = {
  read(id: string): Promise<Bytes>;
  /** Stores bytes (a sealed object, or a decrypt's plaintext): recorded for the batch's cleanup. */
  store(bytes: Uint8Array, sealed: boolean): Promise<string>;
  /** `EMBERF1` at a slot of this document (a bare `v.file()` of an encrypted payload). */
  sealF1(plain: Bytes, slot: FileSlot): Promise<Bytes>;
  openF1(id: string, blob: Bytes, slot: FileSlot): Promise<Bytes>;
  /** The new File DEKs (zeroized once the envelope holding them is sealed). */
  keys: Uint8Array[];
  provider?: CryptoProvider;
};
/**
 * What happens to the files: `encrypt` (a payload in clear), `decrypt`, `reseal` (`rekey`, `upgrade-pq`,
 * `reseal-scope`: every File DEK rotates, the server or a past key holder may know the old one) and `reshape`
 * (`reshape-fields`: references kept, bare ids re-sealed at their new slot or upgraded to references).
 */
type FileMode = "encrypt" | "decrypt" | "reseal" | "reshape";

/**
 * One file position of a migrated payload (#203: the runners write `EMBERF2` wherever the schema holds an
 * `E2eeFileRef`). The blob's format is read from its header (`sealedFileFormat`) and has to fit the position: an
 * `EMBERF2` object only behind a reference (its key is in the payload: a bare id has none, fail closed), an `EMBERF1`
 * blob only behind a bare id of an encrypted payload (opened at its old slot), never a sealed object in a payload in
 * clear. A reference is opened with its own key and sealed again under a NEW File DEK and `fid` (a fresh object); a
 * bare `EMBERF1` id where a reference fits is upgraded to one. `decrypt` writes a reference's plaintext only where a
 * bare id fits (never a live File DEK in clear beside the sealed object). The app's own blob (no header) behind a bare
 * id of an encrypted payload keeps its id, as before.
 */
async function migrateFile(mode: FileMode, x: FileValue, accepts: FileAccepts, slot: FileSlot, was: FileSlot | undefined, io: FileIo): Promise<FileValue> {
  // A file in a position no member of the schema fits (`NO_FIT`): its layout cannot be told, never guessed.
  if (!accepts.file && !accepts.ref) throw migrationFailed("files");
  /** A reference to `plain` sealed anew, in `chunk`-byte chunks: the reference's own (a rotation keeps it), else the size the position fixes, else the default. */
  const toRef = async (plain: Bytes, meta: Parameters<typeof fileRef>[2], chunk = fixedChunk(accepts.refShape)): Promise<E2eeFileRef> => {
    try {
      const s = await sealFileBytes(plain, { ...(chunk !== undefined ? { chunkSize: chunk } : {}), ...(io.provider ? { provider: io.provider } : {}) });
      io.keys.push(s.file.key);
      const id = await io.store(s.sealed, true);
      return fileRef(s.file, { storageId: id, sha256: s.sha256 }, meta);
    } finally {
      zeroize(plain);
    }
  };
  if (typeof x === "string") {
    const blob = await io.read(x);
    const format = sealedFileFormat(blob);
    if (format === "EMBERF2") throw migrationFailed("files");
    if (mode === "encrypt") {
      if (format !== null) throw migrationFailed("files");
      return accepts.ref ? toRef(blob, {}) : io.store(await io.sealF1(blob, slot), true);
    }
    if (format === null) {
      // The app's own upload: kept as it is (never opened, never taken as plaintext); it cannot become a reference.
      if (!accepts.file) throw migrationFailed("files");
      return x;
    }
    if (!was) throw migrationFailed("files");
    if (mode === "decrypt" && !accepts.file) throw migrationFailed("files");
    const plain = await io.openF1(x, blob, was);
    if (mode === "decrypt") return io.store(plain, false);
    if (accepts.ref) return toRef(plain, {});
    return io.store(await io.sealF1(plain, slot), true);
  }
  // A reference: fits only where the schema holds one (except `decrypt`, which opens it into plaintext for a bare id).
  // A reshape keeps a valid reference unchanged (the payload is sealed again; the object and its key do not change),
  // once its object is checked (CodeRabbit, #207): a truncated or foreign object stops the run, as in every direction.
  if (mode === "reshape") {
    if (!accepts.ref) throw migrationFailed("files");
    const blob = await io.read(x.id);
    if (sealedFileFormat(blob) !== "EMBERF2") throw migrationFailed("files");
    zeroize(await openFileBytes(blob, x, io.provider ? { provider: io.provider } : {}));
    return x;
  }
  if (mode !== "decrypt" && !accepts.ref) throw migrationFailed("files");
  const blob = await io.read(x.id);
  if (sealedFileFormat(blob) !== "EMBERF2") throw migrationFailed("files");
  if (mode === "decrypt" && !accepts.file) throw migrationFailed("files");
  const plain = await openFileBytes(blob, x, io.provider ? { provider: io.provider } : {});
  if (mode === "decrypt") return io.store(plain, false);
  return toRef(plain, { ...(x.name !== undefined ? { name: x.name } : {}), ...(x.type !== undefined ? { type: x.type } : {}), ...(x.thumb !== undefined ? { thumb: x.thumb } : {}) }, x.chunk);
}

/**
 * Whether a payload holds a file the schema's positions no longer take as it is: a bare id where only a reference fits
 * (a `v.file()` field that became an `E2eeFileRef`), or a reference where only a bare id fits. A `reshape-fields` of
 * a document whose field names did not change (same `fv`) still has its files to convert then (CodeRabbit, #207).
 */
async function filesOutOfShape(t: E2eeClientTable, fields: Record<string, unknown>, known?: ReadonlySet<string>): Promise<boolean> {
  let out = false;
  await rewriteFileValues(
    t,
    fields,
    async (x, _slot, accepts) => {
      if (typeof x === "string" ? !accepts.file : !accepts.ref) out = true;
      return x;
    },
    known,
  );
  return out;
}

/** Best effort, bounded by `ms`: what is still in flight then is left to the file store's GC. */
async function deleteBounded(ids: readonly string[], del: (id: string) => Promise<unknown>, ms: number): Promise<void> {
  if (!ids.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((r) => (timer = setTimeout(r, ms)));
  try {
    await Promise.race([Promise.all(ids.map((id) => Promise.resolve().then(() => del(id)).catch(() => undefined))), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const MAGIC = utf8("EMBERF1\u0000");

/**
 * Whether a blob is in the runners' sealed format (`sealFileBlob`: it starts with `"EMBERF1\0"`). A blob that does
 * not is the app's own: what its clients uploaded (on main, the PR 5 plugin lists the file ids in `_e2ee.files` and
 * the blob is the app's upload, not sealed by `.e2ee()`). The re-seal runners keep such a file as it is (same id,
 * never opened, never re-sealed, never taken as plaintext); a blob WITH the header is always authenticated, never
 * read as the app's on a failure. PR 8 (`EMBERF2`, the file key in the payload's file ref) is told apart here too.
 * An app upload that itself starts with the header (an exported `EMBERF1` blob attached as is) is authenticated as
 * this document's and stops the run (`E2eeMigrationFailed { files }`, nothing written, the job's `lastError` naming
 * the file and the document): fail closed. Telling it apart needs provenance the
 * server cannot forge (the file key in the payload, PR 8), not server metadata: since #203 the runners write
 * `EMBERF2` (`sealFileBytes`, the key in the payload's `E2eeFileRef`) wherever the schema holds a reference, and read
 * each blob's format from its header (`sealedFileFormat`, `migrateFile`).
 */
export const isSealedFileBlob = (blob: Uint8Array): boolean => blob.length >= MAGIC.length && MAGIC.every((b, i) => blob[i] === b);

/** The document an R2 blob belongs to, and its slot among the document's files (bound in each chunk's AAD). */
export type FileContext = { doc: E2eeDocContext } & FileSlot;
const chunkDoc = (f: FileContext, i: number, n: number): E2eeDocContext => ({ shard: f.doc.shard, table: f.doc.table, docId: `${f.doc.docId}#file:${f.field}:${f.ordinal}:${i}/${n}` });

function u32(n: number): Bytes {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b as Bytes;
}

function encodeChunk(e: E2eeEnvelope): Bytes {
  const scope = utf8(e.scope);
  return concat(Uint8Array.of(E2EE_WKMS.indexOf(e.wkm)), u32(scope.length), scope, u32(e.epoch), u32(e.wk.length), e.wk, e.iv, e.kc, u32(e.ct.length), e.ct);
}

/**
 * The smallest encoded chunk (`u32` length, then the wkm byte, an empty scope's length, the epoch, the wk's length,
 * a 12-byte iv, a 32-byte kc, the ct's length and a 16-byte GCM tag): what bounds a blob's declared chunk count.
 */
const MIN_CHUNK_BYTES = 4 + 1 + 4 + 4 + 4 + 12 + 32 + 4 + 16;

/**
 * Seals a file's bytes for a document (R2 re-encryption, §7.2): `"EMBERF1\0" ‖ u32 n ‖ n × chunk`, each chunk an
 * `E2eeEnvelope` of at most `FILE_CHUNK_BYTES` of plaintext (`{ b: bytes }`) under its own new DEK, sealed for the
 * document's `(shard, table)` and the docId `<docId>#file:<field>:<ordinal>:<i>/<n>`: a chunk moved to another
 * index, file, slot or document, a dropped chunk or a truncated blob all fail to open. Same key as the document's.
 */
export async function sealFileBlob(bytes: Uint8Array, f: FileContext, seal: (doc: E2eeDocContext, fields: Record<string, unknown>) => Promise<E2eeEnvelope>): Promise<Bytes> {
  const n = Math.max(1, Math.ceil(bytes.length / FILE_CHUNK_BYTES));
  const parts: Uint8Array[] = [MAGIC, u32(n)];
  for (let i = 0; i < n; i++) {
    const env = await seal(chunkDoc(f, i, n), { b: bytes.slice(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES) });
    const c = encodeChunk(env);
    parts.push(u32(c.length), c);
  }
  return concat(...parts);
}

/** Opens a `sealFileBlob` (every chunk authenticated against its position). `E2eeMigrationFailed { files }` when malformed. */
export async function openFileBlob(blob: Uint8Array, f: FileContext, open: (doc: E2eeDocContext, envelope: E2eeEnvelope) => Promise<Record<string, unknown>>): Promise<Bytes> {
  const bad = () => migrationFailed("files");
  if (blob.length < MAGIC.length + 4 || MAGIC.some((b, i) => blob[i] !== b)) throw bad();
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  let at = MAGIC.length;
  const take = (k: number): Uint8Array => {
    if (at + k > blob.length) throw bad();
    const out = blob.subarray(at, at + k);
    at += k;
    return out;
  };
  const num = (): number => {
    if (at + 4 > blob.length) throw bad();
    const x = view.getUint32(at);
    at += 4;
    return x;
  };
  const n = num();
  if (n < 1 || n > Math.floor((blob.length - at) / MIN_CHUNK_BYTES)) throw bad();
  const out: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const len = num();
    const end = at + len;
    if (end > blob.length) throw bad();
    const wkm = E2EE_WKMS[take(1)[0]!];
    if (!wkm) throw bad();
    const scope = fromUtf8(take(num()));
    const epoch = num();
    const wk = new Uint8Array(take(num()));
    const iv = new Uint8Array(take(12));
    const kc = new Uint8Array(take(32));
    const ct = new Uint8Array(take(num()));
    if (at !== end) throw bad();
    const env = { __e2ee: 1, alg: "aes-256-gcm", scope, epoch, wk, wkm, iv, ct, kc } as E2eeEnvelope;
    const fields = await open(chunkDoc(f, i, n), env);
    const b = fields.b;
    if (!(b instanceof Uint8Array) || Object.keys(fields).length !== 1 || (i < n - 1 && b.length !== FILE_CHUNK_BYTES)) throw bad();
    out.push(b);
  }
  if (at !== blob.length) throw bad();
  return concat(...out);
}

/** The `_bi_*` values of a re-sealed payload: a blind index's name (as its column), its value or null (cleared). */
export type MigrationBlindIndexes = Record<string, string | null>;
const BI_COLUMN = /^_bi_[A-Za-z0-9_]{1,64}$/;
const BI_VALUE = /^[A-Za-z0-9_-]{22}$/;

// ------------------------------------------------------------------------------------------------ bodies (`v.blob()`, blob-fields.md §10.8)

/**
 * How many documents of a page a batch takes: those whose work (`sealed`: the encrypted ones, else the ones in clear) fits in one
 * mutation, with their bodies. At least one. A payload may become a body (a `reshape`), so the document counts as well.
 */
function pageFit(page: readonly { doc: Record<string, unknown>; json: number }[], fields: readonly string[], sealed: boolean): number {
  let bytes = 0;
  for (let i = 0; i < page.length; i++) {
    const { doc, json } = page[i]!;
    if ((doc._e2ee !== undefined) !== sealed) continue;
    bytes += json;
    for (const k of fields) if (isBodyRef(doc[k])) bytes += (doc[k] as { size: number }).size + SEAL_OVERHEAD;
    if (bytes > BATCH_BODY_BYTES && i > 0) return i;
  }
  return page.length;
}

/** The bytes of a body that is written (`null`: it goes), or -1 when `x` is none. */
const bytesOf = (x: unknown): number => (x === null ? 0 : typeof x === "string" ? utf8(x).length : x instanceof Uint8Array ? x.length : -1);
const bodyBytesOf = (item: Pick<MigrationItem, "bodies">): number => Object.values(item.bodies ?? {}).reduce((n, x) => n + bytesOf(x), 0);

/** The bodies of one document that a step writes: what the envelope names and holds of them, and what goes beside it. */
class BodyWork {
  /** `_e2ee.bodies` of the new envelope. */
  readonly ids: Record<string, string> = {};
  /** `MigrationItem.bodies`. */
  readonly wire: Record<string, Uint8Array | string | null> = {};
  private readonly keys: Uint8Array[] = [];
  private bytes = 0;

  /** `stop`: fails the run for a field, with what is wrong with its body. */
  constructor(
    private readonly read: (id: string) => Promise<string | Uint8Array | null>,
    private readonly stop: (field: string, why: string) => Error,
    private readonly provider?: CryptoProvider,
  ) {}

  /** The content of the clear body at `ref`, or the one that `d` opens. */
  async content(k: string, ref: { id: string; size: number }, d?: E2eeBodyDescriptor): Promise<string | Uint8Array> {
    const x = await this.read(ref.id);
    if (x === null) throw this.stop(k, "is missing");
    if (!d) {
      if (bytesOf(x) !== ref.size) throw this.stop(k, "is not what readBody gave: it has another length, or is neither text nor bytes");
      return x;
    }
    if (d.key.length) this.keys.push(d.key);
    try {
      return await openSealedBody(x as Uint8Array, d, this.provider);
    } catch (e) {
      if (!isOwnErrorCode(e, "E2eeDecryptFailed") && !isOwnErrorCode(e, "E2eeInvalidInput")) throw e;
      throw this.stop(k, "does not open with the key in the document");
    }
  }

  /** Seals a content under a new key: the descriptor for the envelope. */
  async seal(k: string, x: string | Uint8Array, as: E2eeBodySealed): Promise<E2eeBodyDescriptor> {
    const { d, bytes } = await sealBody(bodyBytes(x), typeof x === "string", as, this.provider);
    if (bytes.length > MAX_BODY_BYTES) throw this.stop(k, `has ${d.size} bytes, too many to be sealed (sealed, it would have ${bytes.length}, and a body has at most ${MAX_BODY_BYTES}): make it smaller, or move it to a file`);
    this.keys.push(d.key);
    this.put(k, bytes);
    this.ids[k] = bodyId(d.fid);
    return d;
  }

  /** The body stays as it is. */
  keep(k: string, d: E2eeBodyDescriptor): E2eeBodyDescriptor {
    this.keys.push(d.key);
    this.ids[k] = bodyId(d.fid);
    return d;
  }

  put(k: string, x: Uint8Array | string | null): void {
    this.bytes += bytesOf(x);
    if (this.bytes > BATCH_BODY_BYTES) throw this.stop(k, `and the document's other ones have more than the ${BATCH_BODY_BYTES} bytes that one mutation writes`);
    this.wire[k] = x;
  }

  /** For the envelope: nothing when there is no body. */
  named(): { bodies?: Record<string, string> } {
    return Object.keys(this.ids).length ? { bodies: this.ids } : {};
  }
  /** For the item. */
  item(): Pick<MigrationItem, "bodies"> {
    return Object.keys(this.wire).length ? { bodies: this.wire } : {};
  }
  clear(): void {
    zeroize(...this.keys);
  }
}
/** The bodies of a document in clear (`doc`), sealed: `fields` gets their descriptors. */
async function sealClearBodies(t: E2eeClientTable, doc: Record<string, unknown>, fields: Record<string, unknown>, bodies: BodyWork, as: E2eeBodySealed): Promise<void> {
  for (const k of Object.keys(t.bodies ?? {})) {
    const ref = doc[k];
    if (isBodyRef(ref)) fields[k] = await bodies.seal(k, await bodies.content(k, ref), as);
  }
}
/** `lastError` for a body that stops a run (its field and document, no content). */
const bodyError = (field: string, docId: string, why: string): string => `E2eeMigrationFailed: bodies: the body in ${field} of document ${docId} ${why}`;

// ------------------------------------------------------------------------------------------------ server side

/** A workpool (`new Workpool(components.x)`), structurally: what `start` / `commit` enqueue the step with. */
export interface MigrationPool {
  enqueueAction(ctx: never, fn: never, args: never, opts?: never): unknown;
}

export type E2eeMigrationsOptions = {
  /** `_generated/e2ee.js` (`e2eeManifest`): each table's fields, scope, accepted modes and file shapes. */
  manifest: E2eeClientManifest;
  /** The ember/ module that exports `functions()` (`"e2eeMigrate"` for ember/e2eeMigrate.ts): the steps call it by name. */
  module: string;
  /** The app's `E2ee` helper (the same options as the app's: the org of the shard, actors, the items' shard). */
  e2ee: E2ee;
  /** The workpool the server-side steps run in (leased action jobs). Without one: the shard scheduler. */
  pool?: MigrationPool;
  /** The scope of a document of a `scope: "user"` table (the server cannot tell which user it is for). */
  userScope?: (table: string, doc: Readonly<Record<string, unknown>>) => string;
  /**
   * The app's audit log (`components.audit.lib` of `@freecorps/ember-audit`, structurally: its `redactTable`,
   * `scrubArchives` and `settlePending`): `purgeAudit` (`ember e2ee migrate --purge-audit redact|delete`) removes a
   * table's plaintext history from it once the table is encrypted (S6 of the PR 8 review, #203). `settlePending` runs
   * once the shard's rows are purged: an archive run that read them before the purge cannot publish them after the
   * archives are scrubbed. Required (#207): an audit log without it (a release before #207) is refused, never purged
   * without that fence.
   */
  audit?: { redactTable: unknown; scrubArchives: unknown; settlePending: unknown };
};

type Ctx = { db: unknown; storage: { delete(id: string, opts?: { inUse?: "refuse" }): void; getMetadata(id: string): { sha256: string | null } | null }; blobs: { references(ref: unknown): number; backlog(): { bytes: number; limit: number } }; auth: { getUserIdentity(): { subject: string } | null }; runQuery(fn: unknown, args?: unknown): unknown; runMutation(fn: unknown, args?: unknown): unknown; scheduler?: { runAfter(ms: number, fn: unknown, args: unknown): unknown } };
type ActionCtxLike = {
  shard: string;
  runQuery(fn: unknown, args?: unknown): Promise<unknown>;
  runMutation(fn: unknown, args?: unknown): Promise<unknown>;
  blobs: { get(ref: { id: string }): Promise<string | Uint8Array | null> };
  storage: { get(id: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>; store(data: Uint8Array, opts?: { contentType?: string; collect?: "abandoned" }): Promise<string>; delete(id: string, opts: { only: "abandoned" }): Promise<void> };
};
type Db = {
  get(id: string): Record<string, unknown> | null;
  normalizeId(table: string, id: string): string | null;
  patch(id: string, doc: Record<string, unknown>): void;
  replace(id: string, doc: Record<string, unknown>): void;
  query(table: string): { paginate(o: { cursor: string | null; numItems: number }): { page: Record<string, unknown>[]; continueCursor: string; isDone: boolean } };
};

/** One document of a batch, as `batch` serves it: the stored document and its CAS digest (+ its grants when asked). */
export type MigrationBatchDoc = { id: string; doc: Record<string, unknown>; hash: Bytes; grants?: { grantsVersion: number; rows: E2eeGrantRow[] } };
export type MigrationBatch = { page: MigrationBatchDoc[]; continueCursor: string; isDone: boolean; shard: string; orgId: string };

/**
 * One write of a batch (`applyOne`): `envelope` (re-sealed) with the CAS on the `kc` read (`readKc`) or, for a document
 * in clear, its digest (`hash`); or `plain` (decrypt) with the `kc` read. `grants`: the item's grants half (re-sealed
 * for the new DEK, or none for a decrypt). `bi`: the new envelope's blind indexes (absent: every `_bi_*` is cleared).
 * `bodies`: what the encrypted `v.blob()` fields get: sealed bytes beside an envelope, the content of a decrypt, null to
 * remove one; a field that is not in it keeps its body (the engine checks that the envelope names it).
 */
export type MigrationItem = {
  id: string;
  readKc?: Uint8Array;
  hash?: Uint8Array;
  envelope?: E2eeEnvelope;
  plain?: Record<string, unknown>;
  grants?: { readGrantsVersion: number; replace: SignedGrant[] };
  bi?: MigrationBlindIndexes;
  bodies?: Record<string, Uint8Array | string | null>;
};
export type MigrationItemResult = "ok" | "conflict" | "gone" | "refused";
/** What `applyOne` answers: with an "ok", the old bodies it left without a document, those that another one holds, and the old files. */
type Applied = { result: MigrationItemResult; replaced: number; held: number; files: OldFile[] };
/** A file that a job replaced, by its content too: another file may have the same. */
type OldFile = { id: string; sha256: string };

const vItem = v.object({
  id: v.string(),
  readKc: v.optional(v.bytes()),
  hash: v.optional(v.bytes()),
  envelope: v.optional(v.any()),
  plain: v.optional(v.any()),
  grants: v.optional(v.object({ readGrantsVersion: v.number(), replace: v.array(v.object({ body: v.bytes(), sig: v.bytes() })) })),
  bi: v.optional(v.record(v.union(v.string(), v.null()))),
  bodies: v.optional(v.record(v.union(v.string(), v.bytes(), v.null()))),
});
/** The files that `value` names at the `v.file()` positions of `shape`: those that `collectFiles` of the server counts, each once. */
function filesIn(shape: Shape, value: unknown, out: Set<string>, inUnion = false): Set<string> {
  if (shape.kind === "union") for (const m of shape.members) filesIn(m, value, out, true);
  else if (shape.kind === "file") isFileRef(value, inUnion) && out.add(value);
  else if (typeof value === "object" && value && Array.isArray(value) === (shape.kind === "array"))
    for (const [k, x] of Object.entries(value)) {
      const s = shape.kind === "array" ? shape.item : shape.kind === "record" ? shape.value : shape.kind === "object" && Object.hasOwn(shape.fields, k) ? shape.fields[k]!.shape : null;
      if (s) filesIn(s, x, out, inUnion);
    }
  return out;
}
/** The files that the encrypted fields of a stored document name, in clear or in its envelope: what the shard counts as its references. */
function filesOf(t: E2eeClientTable, doc: Record<string, unknown> | null): Set<string> {
  const out = new Set((doc?._e2ee as E2eeEnvelope | undefined)?.files);
  for (const [f, shape] of Object.entries(t.files ?? {})) filesIn(shape, doc?.[f], out);
  return out;
}

const vDirection = v.union(...E2EE_MIGRATION_DIRECTIONS.map((d) => v.literal(d)));

const same = (a: Uint8Array | undefined, b: unknown): boolean => b instanceof Uint8Array && !!a && a.length === b.length && constantTimeEqual(a, b);

/**
 * The app side of `ember e2ee migrate` (see the module comment): every function is internal (the CLI calls them with
 * the admin token; an app that runs a migration from its admin UI wraps them in its own authorized functions).
 */
export class E2eeMigrations {
  constructor(
    readonly component: E2eeComponentApi,
    readonly options: E2eeMigrationsOptions,
  ) {
    if (!/^[A-Za-z0-9_/]+$/.test(options.module)) throw migrationFailed("module");
  }

  private ref(name: string): unknown {
    return makeFunctionReference(`${this.options.module}:${name}`);
  }

  private table(name: string): E2eeClientTable {
    return migratable(this.options.manifest, name);
  }

  /**
   * Whether the server-side `encrypt` (zero-access) is open to `table`: its `wkms` list an `hpke-*` mode. Which one a
   * document gets follows its scope's current key (`step`). Returns the preferred mode (X-Wing first), or null.
   */
  publicWkm(table: string): E2eePublicWkm | null {
    const w = this.table(table).wkms;
    return w.includes("hpke-x25519-mlkem768") ? "hpke-x25519-mlkem768" : w.includes("hpke-x25519") ? "hpke-x25519" : null;
  }

  /** The step of batch `seq` of `run`: only the step its predecessor's commit enqueued writes (one chain per job). */
  private enqueue(ctx: Ctx, name: string, run: number, seq: number, runAfter = 0): void {
    const fn = this.ref("step");
    const pool = this.options.pool as unknown as { enqueueAction(c: unknown, f: unknown, a: unknown, o?: unknown): unknown } | undefined;
    // (A pool runs what it gets as soon as it can: a step that is to wait is the scheduler's.)
    if (pool && !(runAfter > 0 && ctx.scheduler)) pool.enqueueAction(ctx, fn, { name, run, seq }, { retry: false });
    else if (ctx.scheduler) ctx.scheduler.runAfter(runAfter, fn, { name, run, seq });
    else throw migrationFailed("state");
  }

  functions() {
    const c = this.component;
    const self = this;
    const statusOf = (ctx: Ctx, name: string) => ctx.runQuery(c.migrations.status, { name }) as E2eeMigrationStatus | null;
    return {
      /**
       * Starts (or resumes from its checkpoint) the migration of `table` in this shard. `side: "server"` (only
       * `encrypt`) enqueues the first step; `"client"` records the job a `runClientMigration` drives (a new `run`:
       * a runner still holding the previous one is refused from then on). A job of the other side is not joined.
       */
      start: internalMutationGeneric({
        args: { table: v.string(), direction: vDirection, side: v.optional(v.union(v.literal("server"), v.literal("client"))), batchSize: v.optional(v.number()), restart: v.optional(v.boolean()), forced: v.optional(v.boolean()), revoke: v.optional(v.string()) },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          const t = self.table(a.table);
          const side = a.side ?? (a.direction === "encrypt" && self.publicWkm(a.table) ? "server" : "client");
          if (side === "server" && (a.direction !== "encrypt" || !self.publicWkm(a.table))) throw migrationFailed("direction");
          if (a.direction === "decrypt" && t.mode === "required") throw migrationFailed("direction");
          if (a.batchSize !== undefined && (!Number.isSafeInteger(a.batchSize) || a.batchSize < 1 || a.batchSize > MAX_MIGRATION_BATCH)) throw migrationFailed("batch");
          if ((a.forced || a.revoke !== undefined) && (a.direction !== "rekey" || side !== "client")) throw migrationFailed("direction");
          const name = migrationJobName(a.table, a.direction);
          const before = statusOf(ctx, name);
          const st = ctx.runMutation(c.migrations.begin, {
            orgId: self.options.e2ee.orgId(ctx),
            name,
            direction: a.direction,
            table: a.table,
            side,
            ...(a.batchSize !== undefined ? { batchSize: a.batchSize } : {}),
            ...(a.restart ? { restart: true } : {}),
            ...(side === "server" ? { leaseMs: E2EE_MIGRATION_LEASE_MS } : {}),
            ...(a.forced ? { forced: true } : {}),
            ...(a.revoke !== undefined ? { revoke: a.revoke } : {}),
          }) as E2eeMigrationStatus;
          if (st.side === "server" && st.state === "running" && st.run !== before?.run) self.enqueue(ctx, name, st.run, st.batches);
          return st;
        },
      }),
      status: internalQueryGeneric({
        args: { table: v.string(), direction: vDirection },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return statusOf(ctx, migrationJobName(a.table, a.direction));
        },
      }),
      list: internalQueryGeneric({ args: {}, handler: (ctx: unknown) => (ctx as Ctx).runQuery(c.migrations.list, {}) }),
      /** `run`: pause only that run (what a runner stopping on its own sends); without it, whatever runs now. */
      pause: internalMutationGeneric({
        args: { table: v.string(), direction: vDirection, run: v.optional(v.number()) },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return ctx.runMutation(c.migrations.pause, { name: migrationJobName(a.table, a.direction), ...(a.run !== undefined ? { run: a.run } : {}) });
        },
      }),
      /**
       * Paused / failed / canceled → running; a server-side job gets its next step. A server-side job still "running"
       * with no checkpoint for `E2EE_MIGRATION_LEASE_MS` (its step was lost) is resumed the same way.
       */
      resume: internalMutationGeneric({
        args: { table: v.string(), direction: vDirection },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          const name = migrationJobName(a.table, a.direction);
          const before = statusOf(ctx, name);
          const st = ctx.runMutation(c.migrations.resume, { name, ...(before?.side === "server" ? { leaseMs: E2EE_MIGRATION_LEASE_MS } : {}) }) as E2eeMigrationStatus | null;
          if (st && st.side === "server") self.enqueue(ctx, st.name, st.run, st.batches);
          return st;
        },
      }),
      cancel: internalMutationGeneric({
        args: { table: v.string(), direction: vDirection },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return ctx.runMutation(c.migrations.cancel, { name: migrationJobName(a.table, a.direction) });
        },
      }),

      /**
       * Purges the plaintext history `table` left in the app's audit log (`options.audit`), once its `encrypt` job is
       * `done` in this shard: one batch of this shard's rows (`redactTable`), or with `archives` one page of the
       * install's R2 archives (`scrubArchives`; run it once, after every shard). `"redact"`: the table's encrypted
       * fields, blind indexes and envelopes become `"[redacted]"` / summaries; `"delete"`: its rows go. Call again
       * with the returned `cursor` until `done`. `E2eeMigrationFailed { audit }` without `options.audit`, `{ state }`
       * before the job is done.
       */
      purgeAudit: internalActionGeneric({
        args: { table: v.string(), mode: v.union(v.literal("redact"), v.literal("delete")), archives: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())) },
        handler: async (c0: unknown, a) => {
          const ctx = c0 as ActionCtxLike & { runAction(fn: unknown, args?: unknown): Promise<unknown> };
          const audit = self.options.audit;
          // No audit log, or one that cannot settle its pending archive batch (#207): nothing is purged.
          if (!audit || !audit.settlePending) throw migrationFailed("audit");
          const t = self.table(a.table);
          const st = (await ctx.runQuery(c.migrations.status, { name: migrationJobName(a.table, "encrypt") })) as E2eeMigrationStatus | null;
          if (st?.state !== "done") throw migrationFailed("state");
          const args = { table: a.table, mode: a.mode, fields: [...t.fields], cursor: a.cursor ?? null };
          if (a.archives) return ctx.runAction(audit.scrubArchives, args);
          const r = (await ctx.runMutation(audit.redactTable, args)) as { done?: unknown };
          // The shard's rows are purged: its pending archive batch is written again from them (#207).
          if (r?.done === true) await ctx.runAction(audit.settlePending, {});
          return r;
        },
      }),

      /** Path A: one batch, sealed in the Worker (see the module comment). */
      step: internalActionGeneric({
        args: { name: v.string(), run: v.number(), seq: v.number() },
        handler: async (c0: unknown, a) => {
          const ctx = c0 as ActionCtxLike;
          return self.serverStep(ctx, a.name, a.run, a.seq);
        },
      }),
      /** Path A: the batch's writes (CAS on `docHash`), the checkpoint, the next step. */
      commit: internalMutationGeneric({
        args: { name: v.string(), run: v.number(), seq: v.number(), items: v.array(vItem), cursor: v.string(), isDone: v.boolean(), processed: v.number() },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return self.commitBatch(ctx, a, "encrypt", "server");
        },
      }),

      /** A page of the table (stored documents), with their CAS digests and, when asked, their grants. */
      batch: internalQueryGeneric({
        args: { table: v.string(), cursor: v.union(v.string(), v.null()), batchSize: v.number(), grants: v.optional(v.boolean()) },
        handler: (c0: unknown, a): MigrationBatch => {
          const ctx = c0 as Ctx;
          const t = self.table(a.table);
          const orgId = self.options.e2ee.orgId(ctx);
          const shard = self.options.e2ee.shardOf(orgId);
          const n = Math.min(Math.max(1, a.batchSize), MAX_MIGRATION_BATCH);
          // (No document of the archive of `.retain()`: none can be written.)
          const read = (numItems: number) => readShardRows(ctx, () => (ctx.db as Db).query(a.table).paginate({ cursor: a.cursor, numItems }));
          let p = read(n);
          const json = p.page.map((doc) => ({ doc, json: encodeJsonStable(doc).length }));
          const fit = pageFit(json, Object.keys(t.bodies ?? {}), a.grants === true);
          if (fit < p.page.length) p = read(fit);
          const page = p.page.map((doc): MigrationBatchDoc => {
            const id = doc._id as string;
            const out: MigrationBatchDoc = { id, doc, hash: docHash(doc) };
            if (a.grants && doc._e2ee !== undefined) {
              const g = ctx.runQuery(c.grants.forItem, { orgId, item: { shard, table: a.table, docId: id } }) as { grantsVersion: number; grants: E2eeGrantRow[] };
              out.grants = { grantsVersion: g.grantsVersion, rows: g.grants };
            }
            return out;
          });
          return { page, continueCursor: p.continueCursor, isDone: p.isDone, shard, orgId };
        },
      }),
      /** Path B: the runner's batch (CAS per document), the checkpoint. */
      apply: internalMutationGeneric({
        args: {
          name: v.string(),
          run: v.number(),
          seq: v.optional(v.number()),
          direction: vDirection,
          items: v.array(vItem),
          cursor: v.string(),
          isDone: v.boolean(),
          processed: v.number(),
          forced: v.optional(v.boolean()),
          error: v.optional(v.string()),
          head: v.optional(v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() })),
          judgedHead: v.optional(v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() })),
        },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return self.commitBatch(ctx, a, a.direction, "client");
        },
      }),
      /** One document's write, in its own savepoint (a refused write leaves nothing of it). */
      applyOne: internalMutationGeneric({
        args: { table: v.string(), direction: vDirection, item: vItem },
        handler: (c0: unknown, a): Applied => {
          const ctx = c0 as Ctx;
          // Rows that `.retain()` froze too: they would stay in clear, or under an old key, and the job could not end.
          return writeRetained(ctx, () => self.applied(ctx, a.table, a.direction, a.item as MigrationItem));
        },
      }),

      /**
       * Appends a signed `legacy_import` to the org's chain (the caller: an admin of the chain, as the signed-in
       * identity) and records its leaf keys for the proofs, in one transaction. Returns the new head. Only for the
       * client job `name` while `run` runs it (`E2eeMigrationFailed { state }` otherwise): a runner paused, canceled
       * or taken over appends nothing more.
       */
      appendLegacy: internalMutationGeneric({
        args: { name: v.string(), run: v.number(), link: v.object({ body: v.bytes(), sigs: v.array(v.bytes()) }), keys: v.bytes() },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          const st = ctx.runQuery(c.migrations.status, { name: a.name }) as E2eeMigrationStatus | null;
          if (!st || st.state !== "running" || st.run !== a.run || st.side !== "client") throw migrationFailed("state");
          const head = self.options.e2ee.appendOrgLink(ctx as never, a.link);
          const { orgId, actor } = self.options.e2ee.actor(ctx as never);
          ctx.runMutation(c.legacy.record, { orgId, actor, chainGen: head.chainGen, seq: head.seq, keys: a.keys });
          return head;
        },
      }),
      /** What the client plugin's `legacyProofs` asks (`e2eeClient({ legacyProofs })`). */
      legacyProofs: internalQueryGeneric({
        args: { docId: v.string(), digest: v.bytes(), seqs: v.array(v.number()) },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return ctx.runQuery(c.legacy.proofs, { orgId: self.options.e2ee.orgId(ctx), ...a });
        },
      }),
      /** One page of the org's chain (the runner verifies it). */
      orgLinks: internalQueryGeneric({
        args: { chainGen: v.optional(v.number()), fromSeq: v.optional(v.number()) },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return ctx.runQuery(c.org.links, { orgId: self.options.e2ee.orgId(ctx), ...a });
        },
      }),
      /**
       * One page of a user's chain from the directory (`E2ee.userLinks`): what the client runner verifies a
       * device-signed grant's grantor with (the org chain binds its root). A `replicated` directory is local to every
       * shard; a `sharded` one is read in `e2ee_dir:<userId>` (the CLI calls it there).
       */
      userLinks: internalQueryGeneric({
        args: { userId: v.string(), fromSeq: v.optional(v.number()) },
        handler: (c0: unknown, a) => self.options.e2ee.userLinks(c0 as never, a.userId, a.fromSeq !== undefined ? { fromSeq: a.fromSeq } : {}),
      }),
      /**
       * The directory log's Key Transparency bundle for a user (`E2ee.ktUserProof`, `verifyUserWithKt`): what the CLI
       * verifies a device-signed grant's grantor chain with against the witness; null without a log. Called where the
       * directory's log lives: `global:main` (`replicated`) or `e2ee_dir:<userId>` (`sharded`).
       */
      userKtProof: internalQueryGeneric({
        args: { userId: v.string(), fromSize: v.optional(v.number()) },
        handler: (c0: unknown, a) => self.options.e2ee.ktUserProof(c0 as never, a.userId, a.fromSize !== undefined ? { fromSize: a.fromSize } : {}),
      }),
      /** The org log's Key Transparency bundle (`verifyOrgWithKt`: what the runner's `verifyKt` checks against a witness); null without a log. */
      ktProof: internalQueryGeneric({
        args: { fromSize: v.optional(v.number()) },
        handler: (c0: unknown, a) => self.options.e2ee.ktOrgProof(c0 as never, a.fromSize !== undefined ? { fromSize: a.fromSize } : {}),
      }),
      /** The signed-in operator's keyboxes, of the current or an older generation (history after a reset, #195). */
      keyboxes: internalQueryGeneric({
        args: { chainGen: v.optional(v.number()), recipients: v.optional(v.array(v.string())), after: v.optional(v.any()) },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return self.options.e2ee.myKeyboxes(ctx as never, a as never);
        },
      }),
      /** The scope's current public key as the server holds it (zero-access sealing: the server is trusted here). */
      scopeKey: internalQueryGeneric({
        args: { scope: v.string() },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return ctx.runQuery(c.org.scopePublicKey, { orgId: self.options.e2ee.orgId(ctx), scope: a.scope });
        },
      }),
      /** A file's bytes (the client runner re-encrypts R2 objects through these two). */
      readFile: internalActionGeneric({
        args: { id: v.string() },
        handler: async (c0: unknown, a) => {
          const ctx = c0 as ActionCtxLike;
          const f = await ctx.storage.get(a.id);
          return f ? new Uint8Array(await f.arrayBuffer()) : null;
        },
      }),
      /** The content of a `v.blob()` body as it was written (the client runner seals or opens it), or null. */
      readBody: internalActionGeneric({
        args: { id: v.string() },
        handler: async (c0: unknown, a) => (c0 as ActionCtxLike).blobs.get({ id: a.id }),
      }),
      writeFile: internalActionGeneric({
        args: { bytes: v.bytes(), sealed: v.boolean() },
        handler: async (c0: unknown, a) => {
          const ctx = c0 as ActionCtxLike;
          return ctx.storage.store(a.bytes, { ...(a.sealed ? { contentType: SEALED_FILE_CONTENT_TYPE } : {}), collect: "abandoned" });
        },
      }),
      /**
       * Deletes a file the client runner wrote for a batch that was not committed (`E2eeMigrations`' cleanup: a
       * decrypt's plaintext copy is not left behind). Only one that `writeFile` made and nothing has named: with
       * `fileIds: "shared"` it may be a file that the app had already. The collector takes what stays.
       */
      deleteFile: internalActionGeneric({
        args: { id: v.string() },
        handler: async (c0: unknown, a) => {
          const ctx = c0 as ActionCtxLike;
          await ctx.storage.delete(a.id, { only: "abandoned" });
          return null;
        },
      }),
    };
  }

  /**
   * Path A's step (see the module comment). Any error fails the job (resumable: `ember e2ee resume`). The sealed
   * objects it stored for a document are deleted again (best effort, `CLEANUP_TIMEOUT_MS`) unless that document's
   * write was committed: a refused or conflicting item, a batch `commit` did not take (another run, not running) and a
   * step that failed leave no orphan in R2 (#203). Only a file that no document has ever named is deleted, so a
   * commit whose answer was lost keeps its files.
   */
  private async serverStep(ctx: ActionCtxLike, name: string, run: number, seq: number): Promise<void> {
    const st = (await ctx.runQuery(this.component.migrations.status, { name })) as E2eeMigrationStatus | null;
    if (!st || st.state !== "running" || st.run !== run || st.batches !== seq || st.side !== "server") return;
    /** The objects this step stored, per document. */
    const made = new Map<string, string[]>();
    /** What stopped the step on a file (its id and document, ids only): the job's `lastError`, as the client runner's. */
    let stopped: string | undefined;
    const discard = (docIds: Iterable<string>) =>
      deleteBounded(
        [...docIds].flatMap((id) => made.get(id) ?? []),
        (id) => ctx.storage.delete(id, { only: "abandoned" }),
        CLEANUP_TIMEOUT_MS,
      );
    try {
      const t = this.table(st.table);
      if (!this.publicWkm(st.table)) throw migrationFailed("direction");
      const fv = fieldsVersion(t.fields);
      const page = (await ctx.runQuery(this.ref("batch"), { table: st.table, cursor: st.cursor, batchSize: st.batchSize })) as MigrationBatch;
      const keys = new Map<string, { chainGen: number; epoch: number; wkm: E2eePublicWkm; publicKey: Uint8Array }>();
      const keyOf = async (scope: string) => {
        let k = keys.get(scope);
        if (!k) {
          const r = (await ctx.runQuery(this.ref("scopeKey"), { scope })) as { chainGen: number; epoch: number; kem: string; publicKey: Uint8Array } | null;
          // The mode follows the epoch's KEM (an X25519 epoch takes an X25519 seal, an X-Wing one an X-Wing seal),
          // when the table accepts it.
          const wkm = r ? wkmOfKem(r.kem) : null;
          if (!r || !wkm || !t.wkms.includes(wkm)) throw migrationFailed("key");
          k = { chainGen: r.chainGen, epoch: r.epoch, wkm, publicKey: r.publicKey };
          keys.set(scope, k);
        }
        return k;
      };
      const items: MigrationItem[] = [];
      for (const d of page.page) {
        if (d.doc._e2ee !== undefined) continue;
        const scope = scopeOfDoc(t, d.doc, page.orgId, this.options.userScope && ((doc) => this.options.userScope!(st.table, doc)));
        const k = await keyOf(scope);
        const docCtx = { shard: page.shard, table: st.table, docId: d.id };
        const seal = (doc: E2eeDocContext, fields: Record<string, unknown>, files?: string[], named?: { bodies?: Record<string, string> }) =>
          sealToPublicKey({ doc, scope, epoch: k.epoch, wkm: k.wkm, publicKey: k.publicKey, fields, ...(files?.length ? { files } : {}), ...named, fv });
        const covered: Record<string, unknown> = {};
        for (const f of t.fields) if (d.doc[f] !== undefined) covered[f] = d.doc[f];
        const bodies = new BodyWork(
          (id) => ctx.blobs.get({ id }),
          (field, why) => ((stopped ??= bodyError(field, d.id, why)), migrationFailed("bodies")),
        );
        // Bare `v.file()` ids become `EMBERF1` blobs bound to their slot; `E2eeFileRef` positions get an `EMBERF2`
        // object under a new File DEK (a reference already in clear: its key was the server's, so it is rotated).
        const io: FileIo = {
          read: async (id) => {
            const blob = await ctx.storage.get(id);
            if (!blob) throw migrationFailed("files");
            return new Uint8Array(await blob.arrayBuffer()) as Bytes;
          },
          store: async (bytes, sealed) => {
            const id = await ctx.storage.store(bytes, { ...(sealed ? { contentType: SEALED_FILE_CONTENT_TYPE } : {}), collect: "abandoned" });
            const list = made.get(d.id);
            if (list) list.push(id);
            else made.set(d.id, [id]);
            return id;
          },
          sealF1: (plain, slot) => sealFileBlob(plain, { doc: docCtx, ...slot }, seal),
          openF1: () => Promise.reject(migrationFailed("files")),
          keys: [],
        };
        try {
          // A file `migrateFile` refuses (a blob that does not open, a format that does not fit its field, a missing
          // object) stops the step as `E2eeMigrationFailed { files }` naming the file and the document (CodeRabbit, #207).
          const { fields, files } = await rewriteFileValues(t, covered, async (x, slot, accepts) => {
            try {
              return await migrateFile("encrypt", x, accepts, slot, undefined, io);
            } catch (e) {
              const code = (e as { code?: unknown }).code;
              if (code === "E2eeDecryptFailed" || code === "E2eeInvalidInput" || (code === "E2eeMigrationFailed" && (e as { data?: { reason?: unknown } }).data?.reason === "files")) {
                stopped ??= `E2eeMigrationFailed: files: file ${typeof x === "string" ? x : x.id} of document ${d.id} (its object is missing, does not open, or its format does not fit the field: an EMBERF2 object behind a bare v.file(), a sealed object in a document in clear)`;
                throw migrationFailed("files");
              }
              throw e;
            }
          });
          await sealClearBodies(t, d.doc, fields, bodies, { chainGen: k.chainGen, scope, epoch: k.epoch, wkm: k.wkm });
          const envelope = await seal(docCtx, fields, files, bodies.named());
          items.push({ id: d.id, hash: d.hash, envelope, ...bodies.item() });
        } finally {
          bodies.clear();
          zeroize(...io.keys);
        }
      }
      const res = (await ctx.runMutation(this.ref("commit"), { name, run, seq, items, cursor: page.continueCursor, isDone: page.isDone, processed: page.page.length })) as { ok: boolean; results: MigrationItemResult[] } | null;
      // Only the documents written keep the objects stored for them.
      await discard(items.flatMap((it, i) => (res?.ok && res.results[i] === "ok" ? [] : [it.id])));
    } catch (e) {
      await discard(made.keys());
      const code = (e as { code?: unknown }).code;
      const error = stopped !== undefined && code === "E2eeMigrationFailed" ? stopped.slice(0, 500) : typeof code === "string" ? code : "StepFailed";
      await ctx.runMutation(this.component.migrations.checkpoint, { name, run, processed: 0, changed: 0, conflicts: 0, error });
    }
  }

  /** A batch's writes, checkpoint and (path A) next step: the cursor moves on, a batch with work makes the pass dirty. */
  private commitBatch(ctx: Ctx, a: { name: string; run: number; seq?: number; items: readonly unknown[]; cursor: string; isDone: boolean; processed: number; forced?: boolean; error?: string; head?: { chainGen: number; seq: number; hash: Uint8Array }; judgedHead?: { chainGen: number; seq: number; hash: Uint8Array } }, direction: E2eeMigrationDirection, side: E2eeMigrationSide) {
    const st = ctx.runQuery(this.component.migrations.status, { name: a.name }) as E2eeMigrationStatus | null;
    // A step of another run, the other side's job, or not the batch the job is at (a duplicate step): nothing is written.
    if (!st || st.state !== "running" || st.run !== a.run || st.direction !== direction || st.side !== side || (a.seq !== undefined && st.batches !== a.seq)) return { ok: false, state: st?.state ?? "missing", results: [] as MigrationItemResult[] };
    if (a.error !== undefined) {
      // The runner stopped on this batch (nothing of it written): the job fails with its reason, cursor kept.
      if (a.items.length) throw migrationFailed("state");
      const cp = ctx.runMutation(this.component.migrations.checkpoint, { name: a.name, run: a.run, processed: 0, changed: 0, conflicts: 0, error: a.error.slice(0, 500) }) as { ok: boolean; state: string };
      return { ok: cp.ok, state: cp.state, results: [] as MigrationItemResult[] };
    }
    // A client batch was judged at the org head it names: compared with the shard's head in this transaction, on
    // EVERY batch (an empty one too: the documents it judged current may not be under the moved head). Another head (a
    // link appended since the runner verified: a policy, a removal, a rotation) writes nothing; every document is read
    // again (a conflict) under the view the runner verifies next, and the pass is dirty (the next one starts over from
    // the start of the table: what earlier batches judged current is judged again).
    const h = side === "client" ? (ctx.runQuery(this.component.org.head, { orgId: this.options.e2ee.orgId(ctx) }) as { chainGen: number; seq: number; hash: Uint8Array } | null) : null;
    const stale = side === "client" && (!a.head || !h || h.chainGen !== a.head.chainGen || h.seq !== a.head.seq || !same(a.head.hash, h.hash));
    // The runner (none: no `legacy_import` is taken as its own by the component's head check).
    const runner = side === "client" ? ctx.auth.getUserIdentity()?.subject : undefined;
    // The bodies wait in the shard for their copy to R2, and past a limit every write of one is refused, the app's too: half of it is the
    // app's. Nothing is written then, and the same batch comes again.
    const size = stale ? 0 : (a.items as readonly MigrationItem[]).reduce((n, x) => n + bodyBytesOf(x), 0);
    const { bytes, limit } = size ? ctx.blobs.backlog() : { bytes: 0, limit: 0 };
    if (bytes && bytes + size > limit / 2) {
      const waits = `${bytes} bytes of v.blob() bodies are not copied to R2 yet, and a migration adds none past ${limit / 2}, so that the app's own writes go on. It goes on by itself; if this stays, look for errors of the R2 bucket in the logs`;
      const cp = ctx.runMutation(this.component.migrations.checkpoint, { name: a.name, run: a.run, processed: 0, changed: 0, conflicts: 0, waits }) as { ok: boolean; state: string };
      if (side === "server") this.enqueue(ctx, a.name, a.run, st.batches, BACKLOG_WAIT_MS);
      return { ...cp, results: [] as MigrationItemResult[], waits };
    }
    const old = { replaced: 0, held: 0, files: [] as OldFile[] };
    let refused: string | undefined;
    const results = (a.items as readonly MigrationItem[]).map((item): MigrationItemResult => {
      if (stale) return "conflict";
      try {
        const r = ctx.runMutation(this.ref("applyOne"), { table: st.table, direction, item }) as Applied;
        old.replaced += r.replaced;
        old.held += r.held;
        old.files.push(...r.files);
        if (r.result === "refused") refused ??= `document ${item.id}`;
        return r.result;
      } catch (e) {
        // A CAS lost inside the grants' half; any other refusal (a stale epoch, PR 6; a document the engine no
        // longer accepts) is read again on the next pass.
        const code = (e as { code?: unknown }).code;
        if (code === "E2eeConflict") return "conflict";
        // It left for the archive since the page was read. (Another one is what a trigger of the app asked for: this one is still in clear.)
        if (code === "ArchivedDocument" && (e as { data?: { id?: unknown } }).data?.id === item.id) return "gone";
        refused ??= `document ${item.id}, ${typeof code === "string" ? code : "an error"}`;
        return "refused";
      }
    });
    const changed = results.filter((r) => r === "ok").length;
    const retried = results.filter((r) => r === "conflict" || r === "refused").length;
    // A forced re-seal remembers what it could not write yet (a later pass would otherwise see the current epoch and
    // skip it), and forgets what it wrote or what is gone.
    const ids = (a.items as readonly MigrationItem[]).map((i) => i.id);
    const pending = a.forced
      ? { pendingAdd: ids.filter((_, i) => results[i] === "conflict" || results[i] === "refused"), pendingRemove: ids.filter((_, i) => results[i] === "ok" || results[i] === "gone") }
      : {};
    const cp = ctx.runMutation(this.component.migrations.checkpoint, {
      name: a.name,
      run: a.run,
      cursor: a.cursor,
      processed: a.processed,
      changed,
      conflicts: retried,
      ...(refused ? { refused } : {}),
      ...(old.replaced ? { bodiesReplaced: old.replaced } : {}),
      ...(old.held ? { bodiesHeld: old.held } : {}),
      ...(old.files.length ? { files: old.files } : {}),
      dirty: changed + retried > 0 || stale,
      ...(a.isDone ? { end: true } : {}),
      ...pending,
      // The shard's head and the runner (a client job): the component compares it with the head the job's earlier
      // batches were judged under, across resumes and takeovers too (B1): a move other than this runner's own
      // `legacy_import`s dirties the pass (a forced job re-seals again from the start).
      // `judgedHead` (the head before this batch's own imports) is what it compares; `head` is stored.
      ...(h ? { head: h, ...(a.judgedHead ? { judgedHead: a.judgedHead } : {}), ...(runner ? { by: runner } : {}) } : {}),
      // A stale batch: the head its `apply` named (`null`: none) against the shard's is chain movement unless the gap is
      // this runner's own imports (r4734185127: a forced job restarts its full re-seal; else the pass is only dirty).
      ...(stale ? { staleHead: a.head ?? null } : {}),
    }) as { ok: boolean; state: string; waits?: string; more?: boolean };
    // (The end of a clean pass, before old files are gone: this batch, which wrote nothing, comes again.)
    if (side === "server" && cp.ok && cp.state === "running") this.enqueue(ctx, a.name, a.run, cp.waits ? st.batches : st.batches + 1, cp.waits && !cp.more ? FILES_WAIT_MS : 0);
    return { ok: cp.ok, state: cp.state, results, ...(cp.waits ? { waits: cp.waits } : {}), ...(cp.more ? { more: true } : {}) };
  }

  /** `writeOne`, and what it left of the document's old bodies and files. */
  private applied(ctx: Ctx, table: string, direction: E2eeMigrationDirection, item: MigrationItem): Applied {
    const t = this.table(table);
    const id = t.bodies || t.files ? (ctx.db as Db).normalizeId(table, item.id) : null;
    const read = () => (id ? (ctx.db as Db).get(id) : null);
    const cur = read();
    // Whatever the runner says: another release of it, or one that took the job over, may know nothing of old files.
    const had = filesOf(t, cur);
    const files = (now: Record<string, unknown> | null): OldFile[] => {
      const has = filesOf(t, now);
      return [...had].flatMap((x) => {
        const sha256 = has.has(x) ? undefined : ctx.storage.getMetadata(x)?.sha256;
        if (!sha256) return [];
        try {
          ctx.storage.delete(x, { inUse: "refuse" });
        } catch (e) {
          // Another document names it (the end of the job says so): it stays.
          if ((e as { code?: unknown }).code !== "FileInUse") throw e;
        }
        return [{ id: x, sha256 }];
      });
    };
    const refs = (doc: Record<string, unknown> | null) => Object.keys(t.bodies ?? {}).flatMap((k) => (isBodyRef(doc?.[k]) ? [doc![k] as { id: string }] : []));
    const before = refs(cur);
    const result = this.writeOne(ctx, table, direction, item);
    if (result !== "ok") return { result, replaced: 0, held: 0, files: [] };
    if (!before.length && !had.size) return { result, replaced: 0, held: 0, files: [] };
    const written = read();
    const now = new Set(refs(written).map((r) => r.id));
    const old = [...new Set(before.map((r) => r.id))].filter((x) => !now.has(x));
    const held = old.filter((x) => ctx.blobs.references({ id: x }) > 0).length;
    return { result, replaced: old.length - held, held, files: files(written) };
  }

  /** One document: compare what the runner read with what is stored now, then write (see `MigrationItem`). */
  private writeOne(ctx: Ctx, table: string, direction: E2eeMigrationDirection, item: MigrationItem): MigrationItemResult {
    const t = this.table(table);
    const db = ctx.db as Db;
    const id = db.normalizeId(table, item.id);
    const cur = id ? db.get(id) : null;
    if (!id || !cur) return "gone";
    const env = cur._e2ee as E2eeEnvelope | undefined;
    const bodies = item.bodies ?? {};
    if (Object.keys(bodies).some((k) => !t.bodies || !Object.hasOwn(t.bodies, k))) return "refused";
    // The `_bi_*` of the new envelope: the runner's values, every other one cleared (never left from the old one).
    const bi = (): Record<string, unknown> | null => {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(cur)) if (k.startsWith("_bi_")) out[k] = undefined;
      for (const [k, x] of Object.entries(item.bi ?? {})) {
        if (!BI_COLUMN.test(k) || (x !== null && (typeof x !== "string" || !BI_VALUE.test(x)))) return null;
        out[k] = x ?? undefined;
      }
      return out;
    };
    if (item.hash) {
      // A document in clear (encrypt): untouched since the read, still in clear.
      if (!item.envelope || !isE2eeEnvelope(item.envelope)) return "refused";
      if (env !== undefined || !same(docHash(cur), item.hash)) return "conflict";
      const b = bi();
      if (!b) return "refused";
      const cleared: Record<string, unknown> = {};
      for (const f of t.fields) cleared[f] = undefined;
      db.patch(id, { ...cleared, ...bodies, ...b, _e2ee: item.envelope });
      return "ok";
    }
    if (direction !== "decrypt" && (!item.envelope || !isE2eeEnvelope(item.envelope))) return "refused";
    if (direction === "decrypt" && (!item.plain || typeof item.plain !== "object")) return "refused";
    if (!env || !same(item.readKc, env.kc)) return "conflict";
    const b = bi();
    if (!b) return "refused";
    if (item.grants) {
      // Every DEK change takes the grants' half first (CAS on the `kc` and `grantsVersion` read): a conflict throws
      // before the document is written. A decrypt drops them all (no envelope is left to grant).
      const { orgId, actor } = this.options.e2ee.actor(ctx as never);
      ctx.runMutation(this.component.grants.rekey, {
        orgId,
        actor,
        item: { shard: this.options.e2ee.shardOf(orgId), table, docId: id },
        readKc: item.readKc,
        currentKc: env.kc,
        readGrantsVersion: item.grants.readGrantsVersion,
        newKc: direction === "decrypt" ? env.kc : item.envelope!.kc,
        replace: direction === "decrypt" ? [] : item.grants.replace.map((g) => ({ body: g.body, sig: g.sig })),
      });
    }
    if (direction === "decrypt") {
      // Decrypting is a `replace` with the whole document in clear (contracts.md ".e2ee()"); blind indexes go with
      // the envelope (they were computed for it).
      const doc: Record<string, unknown> = {};
      // (Beside an envelope an encrypted field is at most the reference to a sealed body: it goes too.)
      for (const [k, x] of Object.entries(cur)) if (k !== "_id" && k !== "_creationTime" && k !== "_e2ee" && !k.startsWith("_bi_") && !t.fields.includes(k)) doc[k] = x;
      const plain = { ...item.plain!, ...bodies };
      for (const f of t.fields) if (Object.hasOwn(plain, f) && plain[f] !== undefined) doc[f] = plain[f];
      db.replace(id, doc);
      return "ok";
    }
    db.patch(id, { ...b, ...bodies, _e2ee: item.envelope });
    return "ok";
  }
}

// ------------------------------------------------------------------------------------------------ client side

/** How the runner reaches the app's functions (`module:name`): the CLI's admin calls, or a test harness. */
export type E2eeMigrationTransport = {
  query(fn: string, args: Record<string, unknown>): Promise<unknown>;
  mutation(fn: string, args: Record<string, unknown>): Promise<unknown>;
  action(fn: string, args: Record<string, unknown>): Promise<unknown>;
};

/**
 * An org chain the runner may act on: verified against a pin (`firstContact: false`) or by Key Transparency
 * (`ktStatus: "verified"`, with its `pendingLinks`). A Key Transparency view is acted on only once the witness covers
 * every link served (`pendingLinks === 0`; the runner waits for it): links beyond the witnessed head may hold the
 * `remove_member` / `rotate_org_epoch` the run must honor. That says nothing of links the server never served:
 * `minHead` does (`FRESH_HEAD_DIRECTIONS`).
 */
export type TrustedOrgChain = VerifiedOrgChain & Partial<Pick<KtResult, "ktStatus" | "pendingLinks">>;

/** An org head (`{ chainGen, seq }`) the verified chain must reach (`ClientMigrationOptions.minHead`). */
export type MigrationMinHead = { chainGen: number; seq: number };

/**
 * The directions that act on the org's revocations (a removed member, a rotated epoch, the plaintext policy): they
 * need the operator's `minHead` in every mode (a server can serve exactly the pinned prefix, and stop mapping links
 * into its Key Transparency log at the same point: the witness then covers everything served).
 */
export const FRESH_HEAD_DIRECTIONS: readonly E2eeMigrationDirection[] = ["rekey", "upgrade-pq", "decrypt"];

export type ClientMigrationOptions = {
  transport: E2eeMigrationTransport;
  /** The app's module exporting `E2eeMigrations.functions()`. */
  module: string;
  manifest: E2eeClientManifest;
  table: string;
  direction: E2eeMigrationDirection;
  /**
   * The shard the transport reaches (`<kind>:<key>`): what every document's AAD binds, taken from here, never from
   * the server's answer (a batch that names another shard or org stops the run, `E2eeMigrationFailed { binding }`).
   */
  shard: string;
  /** The operator's keys (scope secrets of every epoch to read, the current ones to seal). */
  keyring: E2eeKeyring;
  /**
   * The org's chain, verified against the operator's PIN (`verifyOrgSigchain(links, { pin })`) or with Key
   * Transparency against a witness (`verifyOrgWithKt`, `ktStatus: "verified"`). A chain verified on first contact
   * (no pin, no witness) is refused (`E2eeMigrationFailed { pin }`): the server would choose the members the grants
   * and seals go to.
   */
  org: TrustedOrgChain;
  /**
   * Verifies the chain again, under the same rules (`org`): after each batch is read (the org view provenance is judged
   * with must cover the documents read), and before re-signing at a moved head. Also what the runner polls while a
   * Key Transparency view has `pendingLinks` (up to `legacy.timeoutMs`, default 60 s; then `E2eeMigrationFailed { kt }`).
   * Every call, the first one after a batch read included, is bounded by that deadline.
   * A view older than one verified before (a smaller generation or seq) is `E2eeMigrationFailed { head }`.
   */
  refreshOrg: () => Promise<TrustedOrgChain>;
  /**
   * The org head the operator knows the chain reached (e.g. the head the admin's own device saw after the
   * `remove_member` + `rotate_org_epoch` this run must honor). A verified view short of it is stale (a server serving
   * the pinned prefix, or one that stopped relaying links to the witness): `E2eeMigrationFailed { head }`. Required for
   * `FRESH_HEAD_DIRECTIONS` in every mode, Key Transparency included: a server that stops mapping new links into its
   * log AND stops serving them leaves the witness covering everything served (`pendingLinks === 0`) at the old head.
   * Checked whenever given. A view is also stale when the keyring holds a key of one of its scopes at a later epoch
   * (or of the next generation).
   */
  minHead?: MigrationMinHead;
  batchSize?: number;
  /** Start over (cursor and counters cleared), also after `done`. */
  restart?: boolean;
  /** Documents transformed at once (default 4, 1..`MAX_MIGRATION_CONCURRENCY`). */
  concurrency?: number;
  /** A pause between two batches (ms, default 0): throttling, so the shard is never saturated. */
  delayMs?: number;
  /**
   * How long the best-effort cleanup of a batch's uncommitted files (`deleteFile`) is waited for (ms, default
   * `CLEANUP_TIMEOUT_MS`): deletes still in flight then are left to the file store's GC, and a failed batch still
   * fails with its own error.
   */
  cleanupTimeoutMs?: number;
  /**
   * How long reading the older generations' links (a proofless scope grant after a reset) is waited for (ms, default
   * `HISTORY_TIMEOUT_MS`): past it the history counts as unreadable, the conservative rule (#207).
   */
  historyTimeoutMs?: number;
  /** Stops after the current batch (the job is paused: `ember e2ee resume`, or run again, continues it). */
  signal?: AbortSignal;
  /** `rekey`: every document on the first pass, also those already under the current epoch (retroactive revocation). */
  all?: boolean;
  /**
   * `reshape-fields`: the new payload from the old one (default: only the fields the schema still encrypts). Its
   * output gets `legacy_import` provenance (it may copy any field the server holds, `doc`, into the payload).
   */
  reshape?: (fields: Record<string, unknown>, doc: Readonly<Record<string, unknown>>) => Record<string, unknown>;
  /**
   * Who signs the re-encapsulated grants (an admin of the chain), and recipients outside the org (another org's user
   * or org: their verified key, see `GrantRecipient`): every re-seal gives the item a new DEK, so a shared item needs
   * them. A still-authorized target `recipient` does not resolve stops the run (`E2eeMigrationFailed { recipient }`).
   */
  grants?: {
    grantor: { userId: string; signer: LinkSigner };
    recipient?: (target: GrantBody["target"]) => GrantRecipient | null;
    /**
     * Grants the operator revoked, by `gid` or target key (`grantTargetKey`: `user:<id>`, `scope:<scope>:<epoch>`,
     * `org:<id>:<epoch>`), matched against the SIGNED body (never the server's row): always dropped, whatever the
     * server's list says. Without it, grant-level retroactive revocation trusts the server's list (a row it was told
     * to revoke and serves again gets the new DEK if it still proves itself). Only with `direction: "rekey"` and
     * `all` (else `E2eeMigrationFailed { direction }` before anything is written): every document gets a new DEK, so
     * a revoked grant the server withholds now and serves later unwraps nothing current either; a document serving a
     * revoked grant is re-sealed on every pass. Bound to the job (`revokeDigest`): the same list resumes from the
     * checkpoint; a run that omits the list of a job started with one, or brings another one, is refused
     * (`E2eeMigrationFailed { revoke }`; `restart` replaces or drops it: the new list alone holds for every document).
     * The server compares the digests (`begin`): one that ignores a change could equally serve other pages or claim
     * `isDone` early, which a malicious server can already do.
     */
    revoke?: readonly string[];
    /**
     * Drop (counted in `droppedGrants`) instead of stopping the run: a still-authorized grant whose recipient the
     * runner cannot reach, a device-signed grant whose grantor's chain it cannot verify, or a proofless scope grant
     * whose epoch's scope key the keyring lacks. The recipients lose their
     * access to the item (re-share). Off by default: the run stops, the job fails with the grant's `gid` and document
     * in `lastError`.
     */
    dropUnreachable?: boolean;
    /**
     * Grants to drop by `gid` (matched against the signed body), on any re-seal (not only `rekey` with `all`, unlike
     * `revoke`): the surgical way out when ONE grant stops the run (a pre-PR-7 scope grant whose epoch's key is gone
     * after a reset) without dropping every unreachable grant (`dropUnreachable`). Only the documents this run
     * re-seals lose it (they get a new DEK, so it unwraps nothing current); counted in `droppedGrants`. Its recipients
     * lose access to those items (re-share).
     */
    drop?: readonly string[];
    /**
     * The VERIFIED user chain of a grantor (`verifyUserSigchain`; `grantSignedByChain` then checks it is bound to the Master
     * Identity Key the org signed), for a grant one of their devices signed: the org chain holds only Master Identity
     * Keys. A device grant that the chain shows revoked is dropped; without the hook (or a null chain) the run stops
     * (`E2eeMigrationFailed { grants }`) rather than drop a grant that may be valid.
     */
    grantorChain?: (userId: string) => Promise<UserChainState | null>;
  };
  /**
   * Content from the server (plaintext, `hpke-*`, or already covered by a `legacy_import`) is published in a signed
   * `legacy_import` before it is written: `signer` (an admin's Master Identity Key, the signed-in operator) and
   * `verifyKt` (the caller's `verifyOrgWithKt` of a fresh bundle), whose result must cover the link within
   * `timeoutMs` (default 60 s) before the batch is written. `kt: false` skips the wait, and is refused when the org
   * HAS a Key Transparency log (`ktProof` serves a bundle) or its verified policy is `verificationMode: "strict"`
   * (`E2eeMigrationFailed { kt }`): only for an install without one.
   */
  legacy?: { signer: LinkSigner; verifyKt: () => Promise<KtResult>; timeoutMs?: number; intervalMs?: number } | { signer: LinkSigner; kt: false };
  /** The scope of a document of a `scope: "user"` table (`user:<id>`, from the document: an app-defined field). */
  userScope?: (doc: Readonly<Record<string, unknown>>) => string;
  /** The policy module of the table (`plaintextAllowed`, `decrypt`): default the table name, as the client plugin's. */
  policyModule?: string;
  /**
   * The table's blind indexes (the schema's `.e2ee({ blindIndexes })`): recomputed on every re-seal. Default: the
   * manifest's (`E2eeClientTable.blindIndexes`, PR 6); a table with none has every `_bi_*` cleared.
   */
  blindIndexes?: Readonly<Record<string, { field: string; normalize?: BlindIndexNormalization }>>;
  /** After each batch. `waits`: this one waits, and for what (then it comes again, without counting as a pass). */
  onBatch?: (s: E2eeMigrationStatus & { written: number; retried: number; droppedGrants: number; waits?: string }) => void;
  provider?: CryptoProvider;
  now?: () => number;
};

type Work = { item: MigrationItem; legacy?: { scope: string; epoch: number; pair: LegacyImportPair }; dropped: number } | null;

/** `fn` over `items`, `n` at a time. The first failure stops handing out work; it is thrown once the others settled. */
async function mapLimit<T, R>(items: readonly T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failure: { e: unknown } | null = null;
  await Promise.allSettled(
    Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
      while (!failure && next < items.length) {
        const i = next++;
        try {
          out[i] = await fn(items[i]!);
        } catch (e) {
          failure ??= { e };
        }
      }
    }),
  );
  if (failure) throw (failure as { e: unknown }).e;
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The default bound on a batch's file cleanup (`ClientMigrationOptions.cleanupTimeoutMs`). */
export const CLEANUP_TIMEOUT_MS = 15_000;
/** Default of `ClientMigrationOptions.historyTimeoutMs`. */
export const HISTORY_TIMEOUT_MS = 30_000;

/** `appendLegacy` lost its head check to another admin's link: the batch in hand is discarded and built again. */
class HeadMoved {
  constructor(readonly conflict: unknown) {}
}
/** Rebuilds of one batch (`HeadMoved`) before the job fails with the conflict. */
const MAX_BATCH_REBUILDS = 2;

/** A chain the runner may act on (`ClientMigrationOptions.org`), or `E2eeMigrationFailed { pin }`. */
function trusted(org: TrustedOrgChain, orgId?: string): TrustedOrgChain {
  if (typeof org !== "object" || org === null || typeof org.state !== "object") throw migrationFailed("pin");
  if (org.firstContact !== false && org.ktStatus !== "verified") throw migrationFailed("pin");
  if (orgId !== undefined && org.state.orgId !== orgId) throw migrationFailed("binding");
  return org;
}

/** The table's manifest entry. */
function migratable(manifest: E2eeClientManifest, name: string): E2eeClientTable {
  const t = Object.hasOwn(manifest.tables, name) ? manifest.tables[name] : undefined;
  if (!t) throw migrationFailed("table");
  return t;
}
/** A Key Transparency view with links the witness does not cover yet (an absent count counts as some). */
const ktPending = (org: TrustedOrgChain): boolean => org.ktStatus === "verified" && org.pendingLinks !== 0;
/** Whether head `a` is before head `b` (an older generation, or the same one at a smaller seq). */
const headBefore = (a: { chainGen: number; seq: number }, b: MigrationMinHead): boolean => a.chainGen < b.chainGen || (a.chainGen === b.chainGen && a.seq < b.seq);
const isHead = (h: unknown): h is MigrationMinHead =>
  typeof h === "object" && h !== null && Number.isSafeInteger((h as MigrationMinHead).chainGen) && (h as MigrationMinHead).chainGen >= 1 && Number.isSafeInteger((h as MigrationMinHead).seq) && (h as MigrationMinHead).seq >= 1;

/**
 * Path B (see the module comment): runs the job `(table, direction)` of the shard the transport reaches until it is
 * done, paused, canceled or failed, or `signal` stops it (then it is paused), or another runner takes the job over (a
 * newer `run`). Returns the last status.
 */
export async function runClientMigration(o: ClientMigrationOptions): Promise<E2eeMigrationStatus> {
  if (!isDirection(o.direction)) throw migrationFailed("direction");
  const t = migratable(o.manifest, o.table);
  if (o.direction === "decrypt" && t.mode === "required") throw migrationFailed("direction");
  if (o.direction === "encrypt" && !t.wkms.includes("scope-aes-gcm")) throw migrationFailed("direction");
  if (o.concurrency !== undefined && (!Number.isSafeInteger(o.concurrency) || o.concurrency < 1 || o.concurrency > MAX_MIGRATION_CONCURRENCY)) throw migrationFailed("batch");
  if (o.delayMs !== undefined && (!Number.isFinite(o.delayMs) || o.delayMs < 0)) throw migrationFailed("batch");
  if (typeof o.shard !== "string" || !/^[^:]+:.+$/.test(o.shard)) throw migrationFailed("binding");
  if (typeof o.refreshOrg !== "function") throw migrationFailed("pin");
  if (o.minHead !== undefined && !isHead(o.minHead)) throw migrationFailed("head");
  const orgId = trusted(o.org).state.orgId;
  const policyModule = o.policyModule ?? o.table;
  const ktWaitMs = o.legacy && "verifyKt" in o.legacy ? (o.legacy.timeoutMs ?? 60_000) : 60_000;
  const ktIntervalMs = o.legacy && "verifyKt" in o.legacy && o.legacy.intervalMs !== undefined ? o.legacy.intervalMs : 1000;
  /**
   * Whether the operator's keyring proves the view stale: a key of one of its scopes at an epoch above the view's
   * current one, or of the next chain generation (only a later link publishes either).
   */
  const keyringAhead = (v: TrustedOrgChain): boolean => {
    for (const sc of v.state.scopes.values()) {
      if ((o.keyring.scopeEpochs({ orgId, chainGen: v.state.chainGen, scope: sc.scope })[0] ?? 0) > sc.epoch) return true;
      if (o.keyring.scopeEpochs({ orgId, chainGen: v.state.chainGen + 1, scope: sc.scope }).length) return true;
    }
    return false;
  };
  /** The newest head verified so far: a later view must not be older (a server rolling back to the pinned prefix). */
  let seen: MigrationMinHead | undefined;
  /**
   * The view the run acts on (at the start and after every refresh): pinned or witness-verified, a Key Transparency
   * view only once the witness covers every link served (polled up to `ktWaitMs`), never short of the operator's
   * `minHead` nor older than a view seen before (nor behind the keyring), and `minHead` given for a direction acting on
   * revocations (every mode).
   */
  const settle = async (first?: TrustedOrgChain): Promise<TrustedOrgChain> => {
    const deadline = Date.now() + ktWaitMs;
    /** `refreshOrg` after `pause` ms, bounded by the time left (one that never settles, or settles late, fails). */
    const bounded = async (pause: number): Promise<TrustedOrgChain> => {
      const left = deadline - Date.now();
      if (left <= 0) throw migrationFailed("kt");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<null>((r) => (timer = setTimeout(() => r(null), left)));
      try {
        const next = await Promise.race([(pause > 0 ? sleep(Math.min(pause, left)) : Promise.resolve()).then(() => o.refreshOrg()), expired]);
        if (next === null || Date.now() > deadline) throw migrationFailed("kt");
        return trusted(next, orgId);
      } finally {
        clearTimeout(timer);
      }
    };
    // A view already complete (`first`) is taken at once; every refresh, the first one included, AND every sleep is
    // bounded by the time left.
    let v = first ? trusted(first, orgId) : await bounded(0);
    while (ktPending(v)) v = await bounded(ktIntervalMs);
    const at = { chainGen: v.state.chainGen, seq: v.state.seq };
    // In EVERY mode, witness included: a server that stops mapping new links into its log and stops serving them
    // leaves `pendingLinks === 0` on the old head, so only the operator's head proves the view is current (R1).
    if (FRESH_HEAD_DIRECTIONS.includes(o.direction) && o.minHead === undefined) throw migrationFailed("head");
    if ((o.minHead && headBefore(at, o.minHead)) || (seen && headBefore(at, seen))) throw migrationFailed("head");
    if (keyringAhead(v)) throw migrationFailed("head");
    seen = at;
    // `decrypt` writes the table in clear: only where the org's signed policy says this module may be (as the plugin).
    if (o.direction === "decrypt" && !plaintextAllowed(v, policyModule)) throw migrationFailed("policy");
    return v;
  };
  let org = await settle(o.org);
  const fn = (name: string) => `${o.module}:${name}`;
  // Without a witness to wait on: only when the org has no Key Transparency log (a reader with one would judge
  // provenance against a head that does not cover our imports yet), and never for an org whose verified, effective or
  // pinned policy is `strict` (its readers require the witness).
  if (o.legacy && !("verifyKt" in o.legacy)) {
    if (org.state.policy.verificationMode === "strict" || org.effectivePolicy?.verificationMode === "strict" || org.pin?.pinnedPolicy?.verificationMode === "strict") throw migrationFailed("kt");
    const bundle = await o.transport.query(fn("ktProof"), {});
    if (bundle !== null && bundle !== undefined) throw migrationFailed("kt");
  }
  const now = o.now ?? Date.now;
  /** The org chain's head the next `legacy_import` extends (moved by each one this runner appends). */
  let head = { chainGen: org.state.chainGen, seq: org.state.seq, hash: org.state.head as Uint8Array };
  const refresh = async () => {
    org = await settle();
    head = { chainGen: org.state.chainGen, seq: org.state.seq, hash: org.state.head };
  };
  const fv = fieldsVersion(t.fields);
  if (o.all && o.direction !== "rekey") throw migrationFailed("direction");
  // The operator's revocations act on every document: only a re-seal of each one (`rekey` with `all`) gives every
  // document a new DEK, so a revoked grant (served now, or withheld and served again later) unwraps nothing current.
  // The operator's revocations, read ONCE (a copy, frozen): what is validated here, bound to the job below and
  // filtered against for every grant is this snapshot, never the caller's array again (one edited while `start` is
  // pending would bind one list and filter with another).
  const revokeList: readonly string[] = Object.freeze(Array.from(o.grants?.revoke ?? []));
  if (revokeList.length && (o.direction !== "rekey" || !o.all)) throw migrationFailed("direction");
  // The revocation list is bound to the forced job (`revokeDigest`): the same list resumes from the checkpoint. A
  // forced job started with a list and started again without it, or with another one, is refused before anything
  // runs (`{ revoke }`): the documents left would renew the grants it revoked. `restart` replaces it (a fresh scan).
  const revokeTag = revokeList.length ? revokeDigest(revokeList) : undefined;
  let st = (await o.transport
    .mutation(fn("start"), {
      table: o.table,
      direction: o.direction,
      side: "client",
      ...(o.batchSize !== undefined ? { batchSize: o.batchSize } : {}),
      ...(o.restart ? { restart: true } : {}),
      ...(o.all ? { forced: true } : {}),
      ...(revokeTag !== undefined ? { revoke: revokeTag } : {}),
    })
    .catch((e: unknown) => {
      if ((e as { code?: unknown }).code === "E2eeConflict" && (e as { data?: { what?: unknown } }).data?.what === "revoke") throw migrationFailed("revoke");
      throw e;
    })) as E2eeMigrationStatus;
  // The run this invocation drives: a status of another run means another runner took the job over (or it restarted).
  const run = st.run;
  // Forced for the job's life: a resumed `rekey --all` job stays forced even when this invocation omits `all`.
  const all = !!o.all || st.forced === true;

  const resolver = (gen = org.state.chainGen): E2eeKeyResolver => o.keyring.resolver({ orgId, chainGen: gen });
  /**
   * The generations whose keys may open an envelope: the current one first, then the older ones (an envelope names
   * `(scope, epoch)` only, and a reset restarts the epochs). Each try authenticates (the `wk` and `kc` bind the key),
   * so a wrong generation fails and the next is tried; new seals use only the current generation.
   */
  const gens = () => Array.from({ length: org.state.chainGen }, (_, i) => org.state.chainGen - i);
  const keyError = (e: unknown) => {
    const code = (e as { code?: unknown }).code;
    return code === "E2eeKeyMissing" || code === "E2eeDecryptFailed";
  };
  async function anyGen<R>(fn: (gen: number) => Promise<R>): Promise<R> {
    let last: unknown;
    for (const gen of gens()) {
      try {
        return await fn(gen);
      } catch (e) {
        if (!keyError(e)) throw e;
        last = e;
      }
    }
    throw last;
  }
  const currentKey = (scope: string): { epoch: number; key: E2eeSealKey; kem: string } => {
    const k = o.keyring.sealKey(org, scope);
    if (!k) throw migrationFailed("key");
    return { ...k, kem: org.state.scopes.get(scope)?.publicKey.kem ?? "x25519" };
  };
  const epochKem = (scope: string, epoch: number): string | undefined => org.state.scopes.get(scope)?.epochs.get(epoch)?.kem;
  const publicKeyOf = (scope: string): { epoch: number; kem: string; publicKey: Uint8Array } | null => {
    const s = org.state.scopes.get(scope);
    return s ? { epoch: s.epoch, kem: s.publicKey.kem, publicKey: s.publicKey.publicKey } : null;
  };
  const scopeKeyAt = (scope: string, epoch: number, gen = org.state.chainGen) => o.keyring.scopeKey({ orgId, chainGen: gen, scope, epoch });

  /**
   * Whether a `scope-aes-gcm` document's content came from the server: included in a `legacy_import`. Fail closed: a
   * proof lookup that fails stops the run (nothing written); an answer that proves nothing is "legacy" (the server
   * can only downgrade a document that way, never promote one).
   */
  const isLegacy = async (scope: string, docId: string, env: E2eeEnvelope): Promise<boolean> => {
    const imports = org.state.legacyImports.filter((i) => i.table === o.table && i.scope === scope);
    if (!imports.length) return false;
    const digest = legacyImportDigest(env);
    // `collectLegacyProofs` asks in pages the component serves (`LEGACY_PROOFS_PAGE`), in order, again for what it
    // deferred, and stops at the first proof that is not of absence (legacy: the pages after it are never asked, so
    // one that fails does not fail the run). "Member" only when every root has a valid absence proof.
    const pair = { docId, digest };
    const proofs = await collectLegacyProofs(
      imports,
      async (sub) => (await o.transport.query(fn("legacyProofs"), { docId, digest, seqs: sub.map((i) => i.seq) })) as unknown[] | null,
      (imp, proof) => checkLegacyImport(imp.root, pair, proof) !== "absent",
    );
    if (!proofs) return true;
    if (!imports.every((imp, i) => checkLegacyImport(imp.root, pair, proofs[i]) === "absent")) return true;
    return false;
  };

  /**
   * One `_bi_<name>` exactly as the client plugin computes and checks it (`blind-index.ts`, PR 6): the key of THAT
   * index, `(table, name, field, normalize)`, under the envelope's epoch. A value the normalization refuses (a lone
   * surrogate) gets no index (null), as the plugin, which never matches it.
   */
  const namedIndex = (scopeKey: Uint8Array, name: string, b: { field: string; normalize?: BlindIndexNormalization }, x: string): string | null => {
    const normalize = b.normalize ?? "exact";
    const k = namedBlindIndexKey(scopeKey, { table: o.table, name, field: b.field, normalize });
    try {
      return blindIndexWithKey(k, x, normalize);
    } catch (e) {
      if (isOwnErrorCode(e, "E2eeInvalidInput")) return null;
      throw e;
    } finally {
      zeroize(k);
    }
  };

  /** The blind indexes of a payload sealed under `(scope, epoch)`; undefined (every `_bi_*` cleared) without them. */
  const blindIndexesOf = (scope: string, epoch: number, fields: Record<string, unknown>): MigrationBlindIndexes | undefined => {
    const ixs = o.blindIndexes ?? t.blindIndexes;
    if (!ixs || !Object.keys(ixs).length) return undefined;
    const key = scopeKeyAt(scope, epoch);
    if (!key) return undefined;
    try {
      const out: MigrationBlindIndexes = {};
      for (const [name, b] of Object.entries(ixs)) {
        const x = fields[b.field];
        out[`_bi_${name}`] = typeof x === "string" ? namedIndex(key, name, b, x) : null;
      }
      return out;
    } finally {
      zeroize(key);
    }
  };

  const work = async (pass: number, d: MigrationBatchDoc): Promise<Work> => {
    const env = d.doc._e2ee as E2eeEnvelope | undefined;
    // Bound to the shard the transport reaches and the verified org (S6), never to what the batch says.
    const docCtx = { shard: o.shard, table: o.table, docId: d.id };
    const scope = scopeOfDoc(t, d.doc, orgId, o.userScope);
    /** An envelope (or chunk) only an older generation's key opened: its provenance is that generation's. */
    let olderGen = false;
    /** The generation whose key opened the last one. */
    let openedAt = org.state.chainGen;
    const open = (doc: E2eeDocContext, envelope: unknown) =>
      anyGen(async (gen) => {
        const r = await openEnvelope({ doc, envelope, key: resolver(gen), expect: { scope, wkm: [...t.wkms] }, ...(o.provider ? { provider: o.provider } : {}) });
        if (gen !== org.state.chainGen) olderGen = true;
        openedAt = gen;
        return r;
      });
    /** A file chunk under `hpke-*` (anyone with the public key seals one): the document's content is the server's. */
    let serverChunk = false;
    const openChunk = async (doc: E2eeDocContext, envelope: E2eeEnvelope) => {
      const r = await open(doc, envelope);
      if (r.source !== "wk" || isPublicWkm(r.wkm)) serverChunk = true;
      return r.fields;
    };
    /**
     * A sealed file of this document, opened at its slot. One whose chunks do not open as this document's (an app
     * upload that is another document's `EMBERF1` blob, a damaged one) stops the run, nothing written, as
     * `E2eeMigrationFailed { files }` naming the file and the document (ids only) in the job's `lastError`.
     */
    const openFile = async (id: string, b: Bytes, slot: FileSlot): Promise<Bytes> => {
      try {
        return await openFileBlob(b, { doc: docCtx, ...slot }, openChunk);
      } catch (e) {
        const x = e as { code?: unknown; data?: { reason?: unknown } };
        // A chunk that does not decrypt, a blob that does not parse, or a chunk envelope that parses but is not a
        // valid envelope (a wrapped key of the wrong length for its `wkm`, another scope): the file's diagnostic. A
        // missing key (`E2eeKeyMissing`) is not: loading that epoch's key recovers the run.
        if (x.code !== "E2eeDecryptFailed" && x.code !== "E2eeInvalidEnvelope" && !(x.code === "E2eeMigrationFailed" && x.data?.reason === "files")) throw e;
        stopped ??= `E2eeMigrationFailed: files: file ${id} of document ${d.id} (a sealed file this document's key does not open: another document's blob, or damaged)`;
        throw migrationFailed("files");
      }
    };
    /** The document's file I/O for `migrateFile` (a file it cannot handle is named in the job's `lastError`). */
    const ioFor = (seal?: (doc: E2eeDocContext, fields: Record<string, unknown>) => Promise<E2eeEnvelope>): FileIo => ({
      read: (id) => readBlob(id),
      store: (bytes, sealed) => storeBlob(d.id, bytes, sealed),
      sealF1: (plain, slot) => (seal ? sealFileBlob(plain, { doc: docCtx, ...slot }, seal) : Promise.reject(migrationFailed("files"))),
      openF1: (id, b, slot) => openFile(id, b, slot),
      keys: [],
      ...(o.provider ? { provider: o.provider } : {}),
    });
    /**
     * The file ids the document's envelope lists (`files`, bound in its AAD: they count once the envelope opened): a
     * string a non-file member of a union also takes is a file when listed there (#207).
     */
    const known: ReadonlySet<string> | undefined = Array.isArray(env?.files) && env.files.length ? new Set(env.files) : undefined;
    /** `migrateFile` for each position; a file it refuses stops the run naming it and the document. */
    const files = (mode: FileMode, fields: Record<string, unknown>, io: FileIo, was?: Map<string, FileSlot>, check?: (x: FileValue) => void) =>
      rewriteFileValues(t, fields, async (x, slot, accepts) => {
        check?.(x);
        const id = fileIdOf(x);
        try {
          return await migrateFile(mode, x, accepts, slot, was?.get(id), io);
        } catch (e) {
          const code = (e as { code?: unknown }).code;
          if (code === "E2eeDecryptFailed" || code === "E2eeInvalidInput" || (code === "E2eeMigrationFailed" && (e as { data?: { reason?: unknown } }).data?.reason === "files")) {
            stopped ??= `E2eeMigrationFailed: files: file ${id} of document ${d.id} (its format does not fit the field: an EMBERF2 object behind a bare v.file(), a sealed object in a document in clear, a reference whose object does not open, or a reference decrypt would leave in clear)`;
            throw migrationFailed("files");
          }
          throw e;
        }
      }, known);
    const bodies = new BodyWork(
      (id) => o.transport.action(fn("readBody"), { id }) as Promise<string | Uint8Array | null>,
      (field, why) => ((stopped ??= bodyError(field, d.id, why)), migrationFailed("bodies")),
      o.provider,
    );
    /** The sealed bodies of an opened payload, by field, each with the row's reference to it. One without the other stops the run. */
    const sealedBodies = (fields: Record<string, unknown>): Map<string, { d: E2eeBodyDescriptor; ref: { id: string; size: number } }> => {
      const out = new Map<string, { d: E2eeBodyDescriptor; ref: { id: string; size: number } }>();
      for (const k of Object.keys(t.bodies ?? {})) {
        const [x, ref] = [fields[k], d.doc[k]];
        if ((x === undefined || x === null || isContent(x)) && ref === undefined) continue;
        const it = bodyDescriptor(x);
        if (!it || !fitsRef(it, ref)) throw ((stopped ??= bodyError(k, d.id, "is not the one that the document's envelope opens")), migrationFailed("bodies"));
        out.set(k, { d: { ...it, sealed: believed(it.sealed, { chainGen: openedAt, scope, epoch: env!.epoch, wkm: env!.wkm }) }, ref });
      }
      return out;
    };
    if (o.direction === "encrypt") {
      if (env !== undefined) return null;
      const k = currentKey(scope);
      const covered: Record<string, unknown> = {};
      for (const f of t.fields) if (d.doc[f] !== undefined) covered[f] = d.doc[f];
      const seal = (doc: E2eeDocContext, fields: Record<string, unknown>, files?: string[], named?: { bodies?: Record<string, string> }) => sealEnvelope({ doc, scope, epoch: k.epoch, key: k.key, fields, ...(files?.length ? { files } : {}), ...named, fv, ...(o.provider ? { provider: o.provider } : {}) });
      const io = ioFor(seal);
      try {
        const r = await files("encrypt", covered, io);
        await sealClearBodies(t, d.doc, r.fields, bodies, { chainGen: org.state.chainGen, scope, epoch: k.epoch, wkm: "scope-aes-gcm" });
        const envelope = await seal(docCtx, r.fields, r.files, bodies.named());
        const bi = blindIndexesOf(scope, envelope.epoch, covered);
        return { item: { id: d.id, hash: d.hash, envelope, ...(bi ? { bi } : {}), ...bodies.item() }, legacy: { scope, epoch: k.epoch, pair: { docId: d.id, digest: legacyImportDigest(envelope) } }, dropped: 0 };
      } finally {
        bodies.clear();
        zeroize(...io.keys);
      }
    }
    if (env === undefined) return null;
    if (!isE2eeEnvelope(env)) throw migrationFailed("state");
    const curWkm = env.wkm;
    if (o.direction === "decrypt") {
      const opened = await open(docCtx, env);
      const slots = await fileSlots(t, opened.fields, known);
      const sealed = sealedBodies(opened.fields);
      const r = await files("decrypt", opened.fields, ioFor(), slots);
      try {
        for (const [k, { d: x, ref }] of sealed) {
          delete r.fields[k];
          bodies.put(k, await bodies.content(k, ref, x));
        }
      } finally {
        bodies.clear();
      }
      return { item: { id: d.id, readKc: env.kc, plain: r.fields, ...bodies.item(), ...(d.grants ? { grants: { readGrantsVersion: d.grants.grantsVersion, replace: [] } } : {}) }, dropped: d.grants?.rows.length ?? 0 };
    }
    const cur = currentKey(scope);
    // What needs work. `all` re-seals everything on the first pass only (later passes look for what is left).
    const pk = publicKeyOf(scope);
    const currentEpoch = isPublicWkm(curWkm) ? pk?.epoch : cur.epoch;
    // A body keeps its key when only its envelope is sealed again (an edit after a rotation), so for a table that has some the
    // question is asked of each body as well: its descriptor says under what it was sealed.
    const old = async (is: (s: E2eeBodySealed) => boolean): Promise<boolean> => !!t.bodies && [...sealedBodies((await open(docCtx, env)).fields).values()].some(({ d: x }) => x.sealed.chainGen !== org.state.chainGen || x.sealed.scope !== scope || is(x.sealed));
    if (o.direction === "reseal-scope" && !isPublicWkm(curWkm) && !(await old((s) => isPublicWkm(s.wkm)))) return null;
    // A forced pass re-seals everything (pass 1, or `forcedPass` after the chain moved during it) and what it could not write yet (`pending`). Otherwise a document is
    // left alone only when it is bound to the CURRENT key (its `wk` unwraps with the current generation's key), not
    // when its epoch number merely matches (a reset restarts the epochs).
    const forced = all && (pass === (st.forcedPass ?? 1) || (st.pending ?? []).includes(d.id));
    if (o.direction === "rekey" && !forced && !servesRevoked(d) && env.epoch === currentEpoch && (await boundToCurrent(docCtx, env)) && !(await old((s) => s.epoch !== currentEpoch || (isPublicWkm(s.wkm) && !isPublicWkm(curWkm))))) return null;
    // The KEM of the key that sealed it: the current generation's only when that key is the one it is bound to (after
    // a reset an older generation's X25519 epoch can share its number with the current X-Wing one).
    if (o.direction === "upgrade-pq" && !(curWkm === "hpke-x25519" || (curWkm === "scope-aes-gcm" && (epochKem(env.scope, env.epoch) === "x25519" || !(await boundToCurrent(docCtx, env))))) && !(await old((s) => s.wkm === "hpke-x25519" || (s.wkm === "scope-aes-gcm" && epochKem(s.scope, s.epoch) !== "x-wing")))) return null;
    // Already under this field list: done, unless a file in it no longer fits its position (same names, a `v.file()`
    // that became an `E2eeFileRef`): then only the files are converted (the app's `reshape` already ran on it).
    const sameFields = o.direction === "reshape-fields" && env.fv === fv;
    if (sameFields && !t.files && !t.bodies) return null;
    // Opened as the schema says (scope from the document, the table's accepted modes), never as the envelope says.
    const opened = await open(docCtx, env);
    const sealed = sealedBodies(opened.fields);
    // (A text field that became a `v.blob()`: the old payload has the text itself.)
    const inPayload = Object.keys(t.bodies ?? {}).some((k) => isContent(opened.fields[k]));
    if (sameFields && !inPayload && !(await filesOutOfShape(t, opened.fields, known))) return null;
    // The new envelope: a NEW DEK every time (sealEnvelope / sealToPublicKey), under the scope's current epoch.
    let fields = opened.fields;
    const custom = o.direction === "reshape-fields" && !!o.reshape && !sameFields;
    // The slot each file was sealed at, taken from the OLD payload before any reshape (which gets its own copy).
    const slots = await fileSlots(t, opened.fields, known);
    if (o.direction === "reshape-fields") {
      fields = custom ? o.reshape!(structuredClone(fields), structuredClone(d.doc)) : Object.fromEntries(Object.entries(fields).filter(([k]) => t.fields.includes(k)));
    }
    let seal: (doc: E2eeDocContext, f: Record<string, unknown>, files?: string[], named?: { bodies?: Record<string, string> }) => Promise<E2eeEnvelope>;
    let target: E2eeWkm = "scope-aes-gcm";
    if (isPublicWkm(curWkm) && o.direction !== "reseal-scope") {
      // Zero-access stays zero-access (`upgrade-pq`: to the X-Wing key; others: the current key of the same mode).
      target = o.direction === "upgrade-pq" ? "hpke-x25519-mlkem768" : curWkm;
      if (!t.wkms.includes(target)) target = "scope-aes-gcm";
    }
    if (o.direction === "upgrade-pq" && cur.kem !== "x-wing") throw migrationFailed("key");
    if (target !== "scope-aes-gcm") {
      const want = target === "hpke-x25519-mlkem768" ? "x-wing" : "x25519";
      if (!pk || pk.kem !== want) throw migrationFailed("key");
      const w = target as E2eePublicWkm;
      seal = (doc, f, files, named) => sealToPublicKey({ doc, scope, epoch: pk.epoch, wkm: w, publicKey: pk.publicKey, fields: f, ...(files?.length ? { files } : {}), ...named, fv, ...(o.provider ? { provider: o.provider } : {}) });
    } else {
      seal = (doc, f, files, named) => sealEnvelope({ doc, scope, epoch: cur.epoch, key: cur.key, fields: f, ...(files?.length ? { files } : {}), ...named, fv, ...(o.provider ? { provider: o.provider } : {}) });
    }
    // Each file is opened at the slot it was sealed at (the OLD payload's layout) and sealed at its new one (a
    // reference: under a new File DEK, except in a reshape); a file id the old payload does not hold (a custom reshape
    // made it up) is refused.
    const io = ioFor(seal);
    let r: { fields: Record<string, unknown>; files: string[] };
    let envelope: E2eeEnvelope;
    let bi: MigrationBlindIndexes | undefined;
    try {
      r = await files(o.direction === "reshape-fields" ? "reshape" : "reseal", fields, io, slots, (x) => {
        if (!slots.has(typeof x === "string" ? x : x.id)) throw migrationFailed("files");
      });
      const as: E2eeBodySealed = { chainGen: org.state.chainGen, scope, epoch: target === "scope-aes-gcm" ? cur.epoch : pk!.epoch, wkm: target };
      for (const [k, kind] of Object.entries(t.bodies ?? {})) {
        const x = r.fields[k];
        const was = sealed.get(k);
        if (x === undefined || x === null) {
          // (Only a `reshape` leaves one out: `sealedBodies` has checked the document as it was.)
          if (was) bodies.put(k, null);
          if (kind !== "nullable") delete r.fields[k];
        } else if (isContent(x)) r.fields[k] = await bodies.seal(k, x, as);
        else {
          const given = bodyDescriptor(x);
          if (!was || !given || !same(given.fid, was.d.fid)) throw ((stopped ??= bodyError(k, d.id, "is not its own: a reshape gives back what the field had, new content, or nothing")), migrationFailed("bodies"));
          r.fields[k] = o.direction === "reshape-fields" ? bodies.keep(k, was.d) : await bodies.seal(k, await bodies.content(k, was.ref, was.d), as);
        }
      }
      envelope = await seal(docCtx, r.fields, r.files, bodies.named());
      bi = blindIndexesOf(scope, envelope.epoch, r.fields);
    } finally {
      bodies.clear();
      zeroize(...io.keys);
    }
    const item: MigrationItem = { id: d.id, readKc: env.kc, envelope, ...(bi ? { bi } : {}), ...bodies.item() };
    let dropped = 0;
    if (d.grants) {
      const g = await reencapsulate(docCtx, env, envelope, d.grants.rows);
      item.grants = { readGrantsVersion: d.grants.grantsVersion, replace: g.keep };
      dropped = g.dropped;
    }
    // Provenance (§3.2): content the server held is inherited, never promoted.
    // An envelope of an older generation: the current chain holds none of that generation's `legacy_import`s, so its
    // provenance cannot be shown "member": inherited as legacy (never promoted).
    const serverBody = [...sealed.values()].some(({ d: x }) => isPublicWkm(x.sealed.wkm) || x.sealed.chainGen !== org.state.chainGen);
    const legacy = target === "scope-aes-gcm" && (isPublicWkm(curWkm) || serverBody || serverChunk || custom || olderGen || (await isLegacy(scope, d.id, env)));
    return legacy ? { item, legacy: { scope, epoch: envelope.epoch, pair: { docId: d.id, digest: legacyImportDigest(envelope) } }, dropped } : { item, dropped };
  };

  /** The files the current batch wrote, per document: deleted again unless that document's write was committed. */
  const made = new Map<string, string[]>();
  /** A file's bytes through the app's `readFile`. */
  const readBlob = async (id: string): Promise<Bytes> => {
    const bytes = (await o.transport.action(fn("readFile"), { id })) as Uint8Array | null;
    if (!(bytes instanceof Uint8Array)) throw migrationFailed("files");
    return new Uint8Array(bytes) as Bytes;
  };
  /** Uploads a sealed object or a decrypt's plaintext for `docId` (recorded for the batch's cleanup). */
  const storeBlob = async (docId: string, bytes: Uint8Array, sealed: boolean): Promise<string> => {
    const out = (await o.transport.action(fn("writeFile"), { bytes, sealed })) as string;
    const list = made.get(docId);
    if (list) list.push(out);
    else made.set(docId, [out]);
    return out;
  };
  /**
   * Deletes, best effort, what the batch wrote for documents not committed (a refused, lost or stale write, a batch
   * that failed or was rebuilt): a decrypt's plaintext copies are never left behind. Only files that no
   * document has ever named are deleted, so a write committed after all (an answer lost) keeps its files, and so does an app
   * that had the same bytes; the store's GC removes whatever this misses after its grace period.
   */
  const discard = async (docIds: Iterable<string>) => {
    const ids = [...docIds].flatMap((id) => made.get(id) ?? []);
    made.clear();
    // Bounded (`cleanupTimeoutMs`): a delete that never settles must not hold the failure checkpoint (the job would
    // stay `running`) nor the next batch. What is still in flight at the deadline is left to the GC; the batch's own
    // error, if any, is what the caller throws (a cleanup never replaces it).
    await deleteBounded(ids, (id) => o.transport.action(fn("deleteFile"), { id }), o.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS);
  };

  /** The DEK a `wk` wraps, with the key the runner holds for its `(scope, epoch, wkm)`. Zeroize it when done. */
  /** The DEK a `wk` wraps with generation `gen`'s key of its `(scope, epoch, wkm)`; undefined without that key. */
  const dekAt = async (gen: number, docCtx: E2eeDocContext, envelope: E2eeEnvelope): Promise<Bytes | undefined> => {
    const key = await resolver(gen)({ scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm });
    return key ? unwrapDek(envelopeContext(docCtx, envelope), envelope, key, o.provider ? { provider: o.provider } : {}) : undefined;
  };
  /** The DEK of an envelope (old: the first generation whose key opens it; new: the current one). Zeroize it. */
  const dekOf = async (docCtx: E2eeDocContext, envelope: E2eeEnvelope): Promise<Bytes> => {
    for (const gen of gens()) {
      try {
        const dek = await dekAt(gen, docCtx, envelope);
        if (dek) return dek;
      } catch (e) {
        if (!keyError(e)) throw e;
      }
    }
    throw migrationFailed("key");
  };
  /** Whether the envelope's `wk` unwraps with the current generation's key of its `(scope, epoch)`. */
  const boundToCurrent = async (docCtx: E2eeDocContext, envelope: E2eeEnvelope): Promise<boolean> => {
    try {
      const dek = await dekAt(org.state.chainGen, docCtx, envelope);
      zeroize(dek);
      return !!dek;
    } catch {
      return false;
    }
  };

  /**
   * The `(scope, epoch)` pairs (`scope\0epoch`) each older generation published, from its links as the app serves
   * them (`orgLinks({ chainGen })`) and authenticated by their hash chain alone: generation `g`'s links must end at the
   * head the next generation's verified `recovery_reset` replaces (`state.replaces`, then each older generation's own
   * first link). No signature is needed: the hash is the verified chain's. Null when a generation cannot be read or
   * does not chain to it (the caller then keeps the conservative rule). Read once per run.
   */
  let history: { gen: number; epochs: Promise<Map<number, Set<string>> | null> } | undefined;
  const olderEpochs = () => {
    // Read again when the view moved to another generation (a reset during the run).
    if (history?.gen !== org.state.chainGen) history = { gen: org.state.chainGen, epochs: bounded(readOlderEpochs(), o.historyTimeoutMs ?? HISTORY_TIMEOUT_MS) };
    return history.epochs;
  };
  /** `p`, or null once `ms` passed (a query that never settles reads as unreadable history: CodeRabbit, #207). */
  const bounded = <T>(p: Promise<T | null>, ms: number): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([p, new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)))]).finally(() => clearTimeout(timer));
  };
  const readOlderEpochs = () =>
    (async (): Promise<Map<number, Set<string>> | null> => {
      const out = new Map<number, Set<string>>();
      let ref: ChainRef | undefined = org.state.replaces;
      while (ref) {
        const r: ChainRef = ref;
        if (r.chainGen >= org.state.chainGen || out.has(r.chainGen)) return null;
        const page = await collectSigchainPages("org", async (fromSeq) => (await o.transport.query(fn("orgLinks"), { chainGen: r.chainGen, fromSeq })) as SigchainPage | null);
        if (!page || page.chainGen !== r.chainGen || page.links.length < r.seq) return null;
        const set = new Set<string>();
        let prev: Uint8Array | null = null;
        let next: ChainRef | undefined;
        for (let i = 0; i < r.seq; i++) {
          const p = parseSigchainLink(page.links[i]!, "org");
          const linked = i === 0 ? p.prevHash === null : !!p.prevHash && !!prev && constantTimeEqual(p.prevHash, prev);
          if (p.chainGen !== r.chainGen || p.seq !== i + 1 || p.entity !== orgId || !linked) return null;
          const e = p.event as OrgEvent;
          if (e.type === "create_scope" || e.type === "rotate_scope_epoch") set.add(`${e.scope}\u0000${e.epoch}`);
          else if (e.type === "rotate_org_epoch") set.add(`org:${orgId}\u0000${e.epoch}`);
          else if (e.type === "recovery_reset" && i === 0) next = e.replaces;
          prev = p.hash;
        }
        if (!prev || prev.length !== r.hash.length || !constantTimeEqual(prev, r.hash)) return null;
        out.set(r.chainGen, set);
        ref = next;
      }
      return out;
    })().catch(() => null);

  /**
   * Whether a stored grant was made by someone who held the item's OLD DEK (see the module comment): its grantor is
   * in the org and its signature verifies under the key the chain signed for them (a device key: under the
   * grantor's verified user chain, `grants.grantorChain`), it is for this item and this envelope version, and its DEK
   * proof holds (a body without one: a scope target the runner unwraps and compares; anything else proves nothing).
   */
  const grantKnewDek = async (docCtx: E2eeDocContext, oldEnv: E2eeEnvelope, oldDek: Uint8Array, row: SignedGrant, g: GrantBody): Promise<boolean> => {
    const s = org.state;
    const who = g.grantor.userId;
    if (s.removed.has(who)) return false;
    const m = s.members.get(who);
    const a = s.admins.get(who);
    if (!m && !a) return false;
    const signed = [m && { id: m.masterKeyId, key: m.masterKey }, a && { id: a.keyId, key: a.masterKey }].filter((x): x is { id: Bytes; key: { suite: GrantBody["grantor"]["suite"]; publicKey: Uint8Array } } => !!x);
    const byChain = signed.find((x) => x.id.length === g.grantor.keyId.length && constantTimeEqual(x.id, g.grantor.keyId));
    if (byChain && !grantSignedBy(row, byChain.key)) return false;
    if (!byChain) {
      // Signed by a device: only the grantor's verified user chain says whether that device may sign (and was not
      // revoked); without it the grant is dropped, never renewed on its proof alone.
      const chain = o.grants?.grantorChain ? await o.grants.grantorChain(who) : null;
      if (!chain) {
        if (o.grants?.dropUnreachable) return false;
        throw migrationFailed("grants");
      }
      // The device's authority only (active in the verified chain, a valid signature, the chain bound to the org):
      // the target is judged below under the generation the grant was made in (its DEK proof, or the historical
      // scope key), never against the current generation's scopes (after a reset, a generation-1 epoch is not one).
      if (!grantSignedByChain(row, chain, org)) return false;
    }
    if (g.org !== orgId || g.item.shard !== docCtx.shard || g.item.table !== docCtx.table || g.item.docId !== docCtx.docId) return false;
    if (g.kc.length !== oldEnv.kc.length || !constantTimeEqual(g.kc, oldEnv.kc)) return false;
    const proof = grantProof(row, oldDek);
    if (proof !== null) return proof;
    // A body without a proof (made before PR 7), its signer verified either way (the chain's key, or a device the
    // grantor's verified user chain holds and never revoked): only a scope target the runner unwraps proves the old DEK.
    if (g.target.kind !== "scope") return false;
    // A wrap of any other length never unwraps under any key: it proves nothing, whatever the keyring holds (N3).
    if (!(g.wrap instanceof Uint8Array) || g.wrap.length !== symWrapLength(32)) return false;
    // A generation whose key of `(scope, epoch)` the keyring lacks, only when that generation published that epoch:
    // the current one by its verified state, an older one by its links (`olderEpochs`; when they cannot be read, any
    // older generation may have, the conservative rule). A post-reset grant naming an epoch no generation had never
    // halts the run (N3).
    // The keys the keyring holds are tried first: the older generations' links (`olderEpochs`, a query) are read only
    // when no key opened the wrap and an older generation's key is missing (CodeRabbit, #207): the same decision.
    const missing: number[] = [];
    for (const gen of gens()) {
      const k = scopeKeyAt(g.target.scope, g.target.epoch, gen);
      if (!k) {
        missing.push(gen);
        continue;
      }
      let dek: Bytes | undefined;
      try {
        dek = await unwrapScopeGrant(row, k, o.provider);
        // Unwrapped: a DEK other than the item's proves nothing (dropped).
        return constantTimeEqual(dek, oldDek);
      } catch {
        // Another generation's key: try the next.
      } finally {
        zeroize(k, dek);
      }
    }
    const history = missing.some((gen) => gen !== org.state.chainGen) ? await olderEpochs() : null;
    let lacking = false;
    for (const gen of missing) {
      const published =
        gen === org.state.chainGen ? !!org.state.scopes.get(g.target.scope)?.epochs.has(g.target.epoch) : !history || !!history.get(gen)?.has(`${g.target.scope}\u0000${g.target.epoch}`);
      if (published) lacking = true;
    }
    // No key unwrapped it, and one the grant may be under is not in the keyring: the grant may be valid (a verified
    // signer), so it is never dropped silently. The run stops before anything is written, unless the operator opted in.
    if (lacking) {
      if (o.grants?.dropUnreachable) return false;
      stopped ??= `E2eeMigrationFailed: grants: grant ${g.gid} of document ${docCtx.docId} (its scope key scope:${g.target.scope}:${g.target.epoch} is not in the keyring: add that epoch's keybox, or drop it with --drop-grant ${g.gid}, or every such grant with --drop-unreachable-grants)`;
      throw migrationFailed("grants");
    }
    return false;
  };

  /**
   * The re-seal's grants: each grant that proves itself (`grantKnewDek`) and whose target is still authorized gets the
   * new DEK under the same `gid`; the rest are dropped (counted). An authorized target the runner cannot reach stops
   * the run before anything of the item is written.
   */
  const revoked = new Set(revokeList);
  /** The operator's surgical drops (`grants.drop`, gids): on any re-seal. */
  const dropList = new Set(Array.from(o.grants?.drop ?? []));
  /** Whether the server serves the document a grant the operator revoked (signed body): re-sealed on any pass. */
  const isRevoked = (g: GrantBody) => revoked.has(g.gid) || revoked.has(grantTargetKey(g.target));
  const servesRevoked = (d: MigrationBatchDoc): boolean =>
    revoked.size > 0 &&
    !!d.grants?.rows.some((row) => {
      try {
        return isRevoked(parseGrant({ body: row.body, sig: row.sig }));
      } catch {
        return false;
      }
    });
  /** What stopped the run on a grant (its `gid` and document): the job's `lastError`. */
  let stopped: string | undefined;
  const reencapsulate = async (docCtx: E2eeDocContext, oldEnv: E2eeEnvelope, envelope: E2eeEnvelope, rows: readonly E2eeGrantRow[]): Promise<{ keep: SignedGrant[]; dropped: number }> => {
    if (!rows.length) return { keep: [], dropped: 0 };
    if (!o.grants) throw migrationFailed("grants");
    const oldDek = await dekOf(docCtx, oldEnv);
    let dek: Bytes | undefined;
    try {
      dek = await dekOf(docCtx, envelope);
      const keep: SignedGrant[] = [];
      let dropped = 0;
      for (const row of rows) {
        let g: GrantBody;
        try {
          g = parseGrant({ body: row.body, sig: row.sig });
        } catch {
          dropped++;
          continue;
        }
        // The operator's own revocations and drops, against the signed body (the server's `gid` / `target` columns
        // are its own).
        if (isRevoked(g) || dropList.has(g.gid)) {
          dropped++;
          continue;
        }
        let to: GrantRecipient | "revoked";
        try {
          if ((g.expiresAt !== undefined && now() >= g.expiresAt) || g.target.kind === "link" || !(await grantKnewDek(docCtx, oldEnv, oldDek, row, g))) {
            dropped++;
            continue;
          }
          to = recipientOf(g.target);
        } catch (e) {
          // A grant the run cannot carry over: dropped when the operator opted in, else the job fails naming it.
          const reason = (e as { data?: { reason?: unknown } }).data?.reason;
          if ((e as { code?: unknown }).code === "E2eeMigrationFailed" && (reason === "recipient" || reason === "grants")) {
            if (o.grants.dropUnreachable) {
              dropped++;
              continue;
            }
            stopped ??= `E2eeMigrationFailed: ${reason}: grant ${g.gid} of document ${docCtx.docId} (${reason === "recipient" ? "its recipient cannot be reached: grants.recipient, or drop it with --drop-unreachable-grants" : "its device signer's chain cannot be verified: a witness with the directory's log, or drop it with --drop-unreachable-grants"})`;
          }
          throw e;
        }
        if (to === "revoked") {
          dropped++;
          continue;
        }
        const made = await createGrant({
          gid: g.gid,
          org: orgId,
          item: g.item,
          kc: envelope.kc,
          dek,
          to,
          grantor: o.grants.grantor,
          now: now(),
          ...(g.expiresAt !== undefined ? { expiresAt: g.expiresAt } : {}),
          ...(g.maxAccesses !== undefined ? { maxAccesses: g.maxAccesses } : {}),
          verifiedOrg: org,
          ...(o.provider ? { provider: o.provider } : {}),
        });
        keep.push(made.grant);
      }
      return { keep, dropped };
    } finally {
      zeroize(oldDek, dek);
    }
  };

  /**
   * Who still has access: an active member (their current User Key), a scope of the chain at its current epoch, or the
   * caller's hook (another org's user or org). `"revoked"`: the target lost access. A target still authorized that
   * cannot be reached (no key here, no hook) stops the run (`E2eeMigrationFailed { recipient }`).
   */
  const recipientOf = (target: GrantBody["target"]): GrantRecipient | "revoked" => {
    if (target.kind === "user") {
      if (org.state.removed.has(target.userId)) return "revoked";
      const m = org.state.members.get(target.userId);
      if (m) return { kind: "user", userId: m.userId, keyVersion: m.keyVersion, userKey: m.userKey };
    } else if (target.kind === "scope") {
      if (!org.state.scopes.has(target.scope)) return "revoked";
      const k = o.keyring.sealKey(org, target.scope);
      if (k && k.key.wkm === "scope-aes-gcm") return { kind: "scope", scope: target.scope, epoch: k.epoch, scopeKey: k.key.scopeKey };
      throw migrationFailed("recipient");
    } else if (target.kind === "link") return "revoked";
    const r = o.grants?.recipient?.(target);
    if (!r) throw migrationFailed("recipient");
    return r;
  };

  /** Publishes the batch's `legacy_import`s (one per scope and epoch) and waits for the witness to cover each. */
  const publishLegacy = async (pairs: NonNullable<NonNullable<Work>["legacy"]>[]) => {
    if (!o.legacy) throw migrationFailed("legacy");
    const groups = new Map<string, { scope: string; epoch: number; pairs: LegacyImportPair[] }>();
    for (const p of pairs) {
      const k = `${p.scope}\u0000${p.epoch}`;
      const g = groups.get(k) ?? { scope: p.scope, epoch: p.epoch, pairs: [] };
      g.pairs.push(p.pair);
      groups.set(k, g);
    }
    for (const g of groups.values()) {
      const tree = legacyImportTree(g.pairs);
      let link: SignedLink | undefined;
      for (;;) {
        link = signLink({
          chain: "org",
          entity: orgId,
          chainGen: head.chainGen,
          seq: head.seq + 1,
          prevHash: head.hash,
          time: now(),
          event: { type: "legacy_import", table: o.table, scope: g.scope, epoch: g.epoch, root: tree.root },
          signers: [o.legacy.signer],
        });
        try {
          // The head moves only through this runner's own imports (each one extends exactly the head the batch was
          // judged at, or the previous import of this batch).
          head = (await o.transport.mutation(fn("appendLegacy"), { name: st.name, run, link, keys: concat(...tree.keys) })) as typeof head;
          break;
        } catch (e) {
          // Another admin appended in between (the head moved: a removal, a rotation, a policy): the batch was judged
          // under a view that no longer holds, so it is discarded and built again from a fresh read (`HeadMoved`).
          if ((e as { data?: { what?: unknown } }).data?.what === "head") throw new HeadMoved(e);
          throw e;
        }
      }
      if ("verifyKt" in o.legacy) {
        const covered = await waitForKtCoverage(linkRef(link, "org"), o.legacy.verifyKt, { timeoutMs: o.legacy.timeoutMs ?? 60_000, ...(o.legacy.intervalMs !== undefined ? { intervalMs: o.legacy.intervalMs } : {}) });
        // Nothing of the batch is written before the import is witnessed (§3.2 completeness point, rule 1).
        if (!covered.covered) throw migrationFailed("kt");
      }
    }
  };

  /** The most this transport takes in one `apply`, and how many documents the next batch may have (cut to it, until one is written). */
  let sendMax = SEND_BYTES;
  let fewer: number | undefined;
  /** How many documents of the page go in one `apply`; the items' order is the page's. */
  const fits = (works: readonly Work[]): number => {
    let bytes = 0;
    let bodies = 0;
    for (let i = 0; i < works.length; i++) {
      const w = works[i];
      if (!w) continue;
      bytes += utf8(encodeJson(w.item)).length;
      bodies += bodyBytesOf(w.item);
      if (bytes <= sendMax && bodies <= BATCH_BODY_BYTES) continue;
      if (works.slice(0, i).some((x) => x)) return i;
      // One document alone.
      if (sendMax < SEND_BYTES) {
        stopped ??= `E2eeMigrationFailed: batch: document ${w.item.id} is ${bytes} bytes to send, and this connection takes 1 MiB (/api/mutation, or a WebSocket): run this migration with ember e2ee migrate, whose calls have no such limit`;
        throw migrationFailed("batch");
      }
    }
    return works.length;
  };

  /** Times the current batch was discarded and built again after another admin moved the head (`HeadMoved`). */
  let rebuilds = 0;
  const statusNow = async () => ((await o.transport.query(fn("status"), { table: o.table, direction: o.direction })) as E2eeMigrationStatus | null) ?? st;
  while (st.state === "running" && st.run === run) {
    if (o.signal?.aborted) {
      // Only this invocation's run: a runner that took the job over meanwhile keeps running.
      await o.transport.mutation(fn("pause"), { table: o.table, direction: o.direction, run });
      return statusNow();
    }
    const pass = st.pass ?? 1;
    let page: MigrationBatch;
    let todo: NonNullable<Work>[];
    /** The verified head this batch was judged at (before its own `legacy_import`s; `head` is after them). */
    let judged = head;
    made.clear();
    try {
      // Every DEK change takes the item's grants along (a decrypt drops them); a plaintext document has none. Read
      // inside the `try`: a failed read is recorded in the job too.
      page = (await o.transport.query(fn("batch"), { table: o.table, cursor: st.cursor, batchSize: Math.min(st.batchSize, fewer ?? st.batchSize), grants: o.direction !== "encrypt" })) as MigrationBatch;
      if (page.shard !== o.shard || page.orgId !== orgId) throw migrationFailed("binding");
      // The org view provenance and recipients are judged with, verified AFTER the batch was read (§3.2 rule 2): every
      // `legacy_import` that preceded a document read is in it.
      await refresh();
      judged = head;
      const works = await mapLimit(page.page, o.concurrency ?? 4, (d) => work(pass, d));
      // Before anything is published for it: read again with fewer documents.
      const fit = fits(works);
      if (fit < works.length) {
        await discard(made.keys());
        fewer = fit;
        continue;
      }
      todo = works.filter((w): w is NonNullable<Work> => w !== null);
      const legacy = todo.flatMap((w) => (w.legacy ? [w.legacy] : []));
      if (legacy.length) await publishLegacy(legacy);
    } catch (e0) {
      // Nothing of the batch is committed: the files it wrote go too.
      await discard(made.keys());
      // Another admin's link between the judgment and our `legacy_import`: nothing of the batch is written; it is read
      // and judged again under a fresh view (a few times; then the job fails as below, with the conflict).
      if (e0 instanceof HeadMoved && rebuilds < MAX_BATCH_REBUILDS) {
        rebuilds++;
        continue;
      }
      const e = e0 instanceof HeadMoved ? e0.conflict : e0;
      // Nothing of the batch is written (blobs or imports already written are inert without it): the job fails with
      // the reason (a grant that stopped it is named), cursor kept, resumable once fixed. Only this run's job, and
      // only while it runs (`apply` leaves a paused job or a replacement run alone).
      const code = (e as { code?: unknown }).code;
      const reason = (e as { data?: { reason?: unknown } }).data?.reason;
      const error = stopped ?? (typeof code === "string" ? `${code}${typeof reason === "string" ? `: ${reason}` : ""}` : "ClientFailed");
      await o.transport.mutation(fn("apply"), { name: st.name, run, seq: st.batches, direction: o.direction, items: [], cursor: st.cursor ?? "", isDone: false, processed: 0, error }).catch(() => undefined);
      throw e;
    }
    // The org head after the batch's own `legacy_import`s (`head`): `apply` compares it with the shard's head in the
    // write's transaction, so a link appended since (a `set_policy`, a `remove_member`, a rotation) writes nothing of
    // the batch and its documents are read again under a refreshed view. `judgedHead`, the head before them, is what
    // the component compares with the head earlier batches were judged under: this batch's own imports (each one
    // extended the runner's head, so no other link sits among them) never count as the chain moving. `seq`: the batch
    // the job is at (a duplicate or delayed submission of this run writes nothing, `commitBatch`).
    let r: { ok: boolean; state: string; results: MigrationItemResult[]; waits?: string; more?: boolean };
    try {
      for (let ms = 250; ; ms = Math.min(ms * 2, BACKLOG_WAIT_MS)) {
        r = (await o.transport.mutation(fn("apply"), { name: st.name, run, seq: st.batches, direction: o.direction, items: todo.map((w) => w.item), cursor: page.continueCursor, isDone: page.isDone, processed: page.page.length, head, judgedHead: judged, ...(all && o.direction === "rekey" ? { forced: true } : {}) })) as typeof r;
        // Too many bodies wait for their copy to R2, or (at the end) old files for the collector: the same batch again (its
        // `legacy_import`s are in the chain already).
        if (!r.waits || o.signal?.aborted) break;
        if (r.more) {
          ms = 125;
          continue;
        }
        if (ms === 250) o.onBatch?.({ ...(await statusNow()), written: 0, retried: 0, droppedGrants: 0, waits: r.waits });
        await sleep(ms);
      }
    } catch (e) {
      // No answer: what was committed keeps its files (the store refuses to delete a referenced one).
      await discard(made.keys());
      // Too long for this transport, so nothing ran: the same documents in smaller batches (or one that names itself, `fits`).
      const code = (e as { code?: unknown }).code;
      if ((code === "too_large" || code === "frame_too_large") && sendMax > APP_SEND_BYTES) {
        sendMax = APP_SEND_BYTES;
        continue;
      }
      throw e;
    }
    if (r.waits) {
      // (Aborted.)
      await discard(made.keys());
      continue;
    }
    // Only the documents written keep the files written for them.
    await discard(todo.flatMap((w, i) => (r.results[i] === "ok" ? [] : [w.item.id])));
    rebuilds = 0;
    fewer = undefined;
    const retried = r.results.filter((x) => x === "conflict" || x === "refused").length;
    const written = r.results.filter((x) => x === "ok").length;
    const droppedGrants = todo.reduce((n, w, i) => n + (r.results[i] === "ok" ? w.dropped : 0), 0);
    const before = st;
    st = await statusNow();
    // A checkpoint always counts a batch: a shard that says `ok` and keeps the job where it was would loop forever.
    if (r.ok && st.state === "running" && st.run === run && st.batches === before.batches && st.pass === before.pass) throw migrationFailed("state");
    o.onBatch?.({ ...st, written, retried, droppedGrants });
    if (!r.ok) break;
    if (o.delayMs && st.state === "running" && st.run === run) await sleep(o.delayMs);
  }
  return st;
}
