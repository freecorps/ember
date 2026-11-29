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
 *     legacyProofs, orgLinks, ktProof, keyboxes, scopeKey, readFile, writeFile } = m.functions();
 *
 * Two paths, because the server never holds a private key:
 * - **Path A, `encrypt`, zero-access on the server** (`side: "server"`): only the scope's PUBLIC key is needed, so
 *   only `hpke-*` envelopes come out (the table's `wkms` must list one; a `scope-aes-gcm`-only table takes the
 *   client path, or this one then `reseal-scope`). Each step is a workpool action job: it reads a batch
 *   (`batch`, `_creationTime` order), seals every document in clear in the Worker (and its `v.file()` blobs: read
 *   from R2, sealed in 1 MiB chunks, stored as new objects; the plaintext blobs lose their refcount and go to the GC),
 *   then one mutation (`commit`) writes the batch with a CAS per document on the SHA-256 of its canonical stored form
 *   (`docHash`): a document edited since the read is not overwritten (it is read again on the next step). The same
 *   mutation records the checkpoint and enqueues the next step, so `pause` / `cancel` take effect between batches
 *   (a step of an older `run` writes nothing).
 * - **Path B, on a client / the operator** (`side: "client"`, `runClientMigration`): `decrypt`, `rekey`,
 *   `upgrade-pq`, `reshape-fields`, `reseal-scope`, and `encrypt` into `scope-aes-gcm`. The runner holds the keys
 *   (an `E2eeKeyring` + the VERIFIED org chain), transforms each batch with bounded concurrency and a pause between
 *   batches (throttling), and `apply` writes it with a CAS per document on the `kc` it read (the `kc` changes with
 *   every new DEK), checkpointing in the component (`migration_jobs`) so a dropped connection resumes from there.
 *   A new DEK on every re-seal (`sealEnvelope`); `wrapDek` (rewrap without decrypting) is never used here.
 *   - `rekey`: in the SAME mutation as the new envelope, the item's still-authorized grants take the new DEK, the
 *     others are deleted (one tombstone at the new `grantsVersion`), the `#k=` links are revoked (`grants.rekey`), CAS
 *     on the `kc` read AND the `grantsVersion` read;
 *   - content from the server (plaintext, `hpke-*`, or a pair a `legacy_import` already covers) is published in a
 *     signed `legacy_import` BEFORE the batch is written, and the runner waits for the Key Transparency witness to
 *     cover it (`waitForKtCoverage`) first: provenance is inherited, never promoted to `"member"`.
 *   - a write refused because the epoch moved (PR 6's server check, or ours) is read again and sealed under the
 *     scope's current epoch (`refreshOrg`).
 *
 * Mutations stay synchronous (D6): every crypto runs in actions or on the client; mutations only compare and write.
 */
import {
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  v,
  type E2eeClientManifest,
  type E2eeClientTable,
} from "@freecorps/ember-server";
import { encodeJsonStable, type Shape } from "@freecorps/ember-values";
import { concat, fromUtf8, utf8, type Bytes } from "./crypto/bytes.ts";
import { sha256 } from "./crypto/hkdf.ts";
import { E2EE_WKMS, isE2eeEnvelope, type E2eeEnvelope, type E2eeWkm } from "./envelope.ts";
import { envelopeContext, openEnvelope, sealEnvelope, unwrapDek, type E2eeDocContext, type E2eeKeyResolver, type E2eeSealKey } from "./envelope-crypto.ts";
import { migrationFailed } from "./errors.ts";
import { sealToPublicKey, type E2eePublicWkm } from "./seal.ts";
import { checkLegacyImport, legacyImportDigest, legacyImportTree, type LegacyImportPair } from "./legacy-import.ts";
import { base64url, createGrant, parseGrant, type GrantRecipient, type SignedGrant } from "./grants.ts";
import type { E2eeKeyring } from "./keys.ts";
import { linkRef, signLink, type LinkSigner, type SignedLink, type VerifiedOrgChain } from "./sigchain.ts";
import { waitForKtCoverage } from "./kt/monitor.ts";
import type { KtResult } from "./kt/verify.ts";
import type { CryptoProvider } from "./crypto/provider.ts";
import type { E2ee, E2eeComponentApi, E2eeGrantRow } from "./component.ts";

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
  /** Documents read, documents written, writes skipped by the CAS (read again), batches. */
  processed: number;
  changed: number;
  conflicts: number;
  batches: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
};

/** Documents per batch: default 50 (§7.2), at most `MAX_MIGRATION_BATCH`. */
export const DEFAULT_MIGRATION_BATCH = 50;
export const MAX_MIGRATION_BATCH = 256;
/** Bytes of plaintext per sealed chunk of a file (`sealFileBlob`). */
export const FILE_CHUNK_BYTES = 1 << 20;
/** The content type of a sealed blob in R2. */
export const SEALED_FILE_CONTENT_TYPE = "application/vnd.ember.e2ee-file";

/** The job's name in the shard: one per table and direction. */
export const migrationJobName = (table: string, direction: E2eeMigrationDirection): string => `${table}:${direction}`;

const isDirection = (x: unknown): x is E2eeMigrationDirection => typeof x === "string" && (E2EE_MIGRATION_DIRECTIONS as readonly string[]).includes(x);
const isPublicWkm = (w: E2eeWkm): w is E2eePublicWkm => w === "hpke-x25519" || w === "hpke-x25519-mlkem768";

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

/** The scope a document is sealed under, from the schema and the document (never from an envelope). */
export function scopeOfDoc(t: Pick<E2eeClientTable, "scope">, doc: Readonly<Record<string, unknown>>, orgId: string, userScope?: (doc: Readonly<Record<string, unknown>>) => string): string {
  const s = t.scope;
  if (s === "org") return `org:${orgId}`;
  if (s === "user") {
    if (!userScope) throw migrationFailed("scope");
    return userScope(doc);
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
 * union only strings shaped like storage ids), in traversal order. `fn` gets the id and its ordinal.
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
      // The first member that holds a file at this position rewrites it (a string matches one `v.file()` member).
      const fileMember = shape.members.find((m) => m.kind === "file");
      if (fileMember && typeof value === "string") return mapFiles(fileMember, value, fn, counter, true);
      const other = shape.members.find((m) => m.kind !== "file" && m.kind === (Array.isArray(value) ? "array" : typeof value === "object" ? "object" : ""));
      return other ? mapFiles(other, value, fn, counter, true) : value;
    }
    default:
      return value;
  }
}

/** The fields' file ids, rewritten by `fn`, and the new ids (what `_e2ee.files` lists). */
async function rewriteFiles(t: E2eeClientTable, fields: Record<string, unknown>, fn: (id: string, ordinal: number) => Promise<string>): Promise<{ fields: Record<string, unknown>; files: string[] }> {
  if (!t.files) return { fields, files: [] };
  const files: string[] = [];
  const counter = { n: 0 };
  const out: Record<string, unknown> = { ...fields };
  for (const f of t.fields) {
    const shape = t.files[f];
    if (!shape || !Object.hasOwn(out, f)) continue;
    out[f] = await mapFiles(shape, out[f], async (id, ordinal) => {
      const next = await fn(id, ordinal);
      files.push(next);
      return next;
    }, counter);
  }
  return { fields: out, files };
}

const MAGIC = utf8("EMBERF1\u0000");

/** The document an R2 blob belongs to, and its position among the document's files (bound in each chunk's AAD). */
export type FileContext = { doc: E2eeDocContext; ordinal: number };
const chunkDoc = (f: FileContext, i: number, n: number): E2eeDocContext => ({ shard: f.doc.shard, table: f.doc.table, docId: `${f.doc.docId}#file:${f.ordinal}:${i}/${n}` });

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
 * Seals a file's bytes for a document (R2 re-encryption, §7.2): `"EMBERF1\0" ‖ u32 n ‖ n × chunk`, each chunk an
 * `E2eeEnvelope` of at most `FILE_CHUNK_BYTES` of plaintext (`{ b: bytes }`) under its own new DEK, sealed for the
 * document's `(shard, table)` and the docId `<docId>#file:<ordinal>:<i>/<n>`: a chunk moved to another index, file,
 * ordinal or document, a dropped chunk or a truncated blob all fail to open. Same key as the document's envelope.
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
  if (n < 1 || n > Math.ceil(blob.length / 16)) throw bad();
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
};

type Ctx = { db: unknown; auth: { getUserIdentity(): { subject: string } | null }; runQuery(fn: unknown, args?: unknown): unknown; runMutation(fn: unknown, args?: unknown): unknown; scheduler?: { runAfter(ms: number, fn: unknown, args: unknown): unknown } };
type ActionCtxLike = {
  shard: string;
  runQuery(fn: unknown, args?: unknown): Promise<unknown>;
  runMutation(fn: unknown, args?: unknown): Promise<unknown>;
  storage: { get(id: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>; store(data: Uint8Array, opts?: { contentType?: string }): Promise<string> };
};
type Db = {
  get(id: string): Record<string, unknown> | null;
  normalizeId(table: string, id: string): string | null;
  patch(id: string, doc: Record<string, unknown>): void;
  replace(id: string, doc: Record<string, unknown>): void;
  query(table: string): { paginate(o: { cursor: string | null; numItems: number }): { page: Record<string, unknown>[]; continueCursor: string; isDone: boolean } };
};

/** One document of a batch, as `batch` serves it: the stored document and its CAS digest (+ its grants for `rekey`). */
export type MigrationBatchDoc = { id: string; doc: Record<string, unknown>; hash: Bytes; grants?: { grantsVersion: number; rows: E2eeGrantRow[] } };
export type MigrationBatch = { page: MigrationBatchDoc[]; continueCursor: string; isDone: boolean; shard: string; orgId: string };

/**
 * One write of a batch (`applyOne`): `envelope` (re-sealed) with the CAS on the `kc` read (`readKc`) or, for a document
 * in clear, its digest (`hash`); or `plain` (decrypt) with the `kc` read. `grants`: the rekey's grant half.
 */
export type MigrationItem = {
  id: string;
  readKc?: Uint8Array;
  hash?: Uint8Array;
  envelope?: E2eeEnvelope;
  plain?: Record<string, unknown>;
  grants?: { readGrantsVersion: number; replace: SignedGrant[] };
};
export type MigrationItemResult = "ok" | "conflict" | "gone" | "refused";

const vItem = v.object({
  id: v.string(),
  readKc: v.optional(v.bytes()),
  hash: v.optional(v.bytes()),
  envelope: v.optional(v.any()),
  plain: v.optional(v.any()),
  grants: v.optional(v.object({ readGrantsVersion: v.number(), replace: v.array(v.object({ body: v.bytes(), sig: v.bytes() })) })),
});
const vDirection = v.union(...E2EE_MIGRATION_DIRECTIONS.map((d) => v.literal(d)));

const same = (a: Uint8Array | undefined, b: unknown): boolean => b instanceof Uint8Array && !!a && a.length === b.length && a.every((x, i) => x === b[i]);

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
    const t = this.options.manifest.tables[name];
    if (!t) throw migrationFailed("table");
    return t;
  }

  /** The server-side `encrypt`'s mode: X-Wing when the table accepts it, else X25519 (none: the client path). */
  publicWkm(table: string): E2eePublicWkm | null {
    const w = this.table(table).wkms;
    return w.includes("hpke-x25519-mlkem768") ? "hpke-x25519-mlkem768" : w.includes("hpke-x25519") ? "hpke-x25519" : null;
  }

  /** The step of batch `seq` of `run`: only the step its predecessor's commit enqueued writes (one chain per job). */
  private enqueue(ctx: Ctx, name: string, run: number, seq: number): void {
    const fn = this.ref("step");
    const pool = this.options.pool as unknown as { enqueueAction(c: unknown, f: unknown, a: unknown, o?: unknown): unknown } | undefined;
    if (pool) pool.enqueueAction(ctx, fn, { name, run, seq }, { retry: false });
    else if (ctx.scheduler) ctx.scheduler.runAfter(0, fn, { name, run, seq });
    else throw migrationFailed("state");
  }

  functions() {
    const c = this.component;
    const self = this;
    const statusOf = (ctx: Ctx, name: string) => ctx.runQuery(c.migrations.status, { name }) as E2eeMigrationStatus | null;
    return {
      /**
       * Starts (or resumes from its checkpoint) the migration of `table` in this shard. `side: "server"` (only
       * `encrypt`) enqueues the first step; `"client"` records the job a `runClientMigration` drives.
       */
      start: internalMutationGeneric({
        args: { table: v.string(), direction: vDirection, side: v.optional(v.union(v.literal("server"), v.literal("client"))), batchSize: v.optional(v.number()), restart: v.optional(v.boolean()) },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          const t = self.table(a.table);
          const side = a.side ?? (a.direction === "encrypt" && self.publicWkm(a.table) ? "server" : "client");
          if (side === "server" && (a.direction !== "encrypt" || !self.publicWkm(a.table))) throw migrationFailed("direction");
          if (a.direction === "decrypt" && t.mode === "required") throw migrationFailed("direction");
          if (a.batchSize !== undefined && (!Number.isSafeInteger(a.batchSize) || a.batchSize < 1 || a.batchSize > MAX_MIGRATION_BATCH)) throw migrationFailed("batch");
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
      pause: internalMutationGeneric({
        args: { table: v.string(), direction: vDirection },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return ctx.runMutation(c.migrations.pause, { name: migrationJobName(a.table, a.direction) });
        },
      }),
      /** Paused / failed / canceled → running; a server-side job gets its next step. */
      resume: internalMutationGeneric({
        args: { table: v.string(), direction: vDirection },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          const st = ctx.runMutation(c.migrations.resume, { name: migrationJobName(a.table, a.direction) }) as E2eeMigrationStatus | null;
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
          return self.commitBatch(ctx, a, "encrypt", true);
        },
      }),

      /** A page of the table (stored documents), with their CAS digests and, for `rekey`, their grants. */
      batch: internalQueryGeneric({
        args: { table: v.string(), cursor: v.union(v.string(), v.null()), batchSize: v.number(), grants: v.optional(v.boolean()) },
        handler: (c0: unknown, a): MigrationBatch => {
          const ctx = c0 as Ctx;
          self.table(a.table);
          const orgId = self.options.e2ee.orgId(ctx);
          const shard = self.options.e2ee.shardOf(orgId);
          const n = Math.min(Math.max(1, a.batchSize), MAX_MIGRATION_BATCH);
          const p = (ctx.db as Db).query(a.table).paginate({ cursor: a.cursor, numItems: n });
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
        args: { name: v.string(), run: v.number(), direction: vDirection, items: v.array(vItem), cursor: v.string(), isDone: v.boolean(), processed: v.number() },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
          return self.commitBatch(ctx, a, a.direction, false);
        },
      }),
      /** One document's write, in its own savepoint (a refused write leaves nothing of it). */
      applyOne: internalMutationGeneric({
        args: { table: v.string(), direction: vDirection, item: vItem },
        handler: (c0: unknown, a): MigrationItemResult => {
          const ctx = c0 as Ctx;
          return self.writeOne(ctx, a.table, a.direction, a.item as MigrationItem);
        },
      }),

      /**
       * Appends a signed `legacy_import` to the org's chain (the caller: an admin of the chain, as the signed-in
       * identity) and records its leaf keys for the proofs, in one transaction. Returns the new head.
       */
      appendLegacy: internalMutationGeneric({
        args: { link: v.object({ body: v.bytes(), sigs: v.array(v.bytes()) }), keys: v.bytes() },
        handler: (c0: unknown, a) => {
          const ctx = c0 as Ctx;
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
      /** The org log's Key Transparency bundle (`verifyOrgWithKt`: what the runner's `verifyKt` checks against a witness). */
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
      writeFile: internalActionGeneric({
        args: { bytes: v.bytes(), sealed: v.boolean() },
        handler: async (c0: unknown, a) => {
          const ctx = c0 as ActionCtxLike;
          return ctx.storage.store(a.bytes, a.sealed ? { contentType: SEALED_FILE_CONTENT_TYPE } : {});
        },
      }),
    };
  }

  /** Path A's step (see the module comment). Any error fails the job (resumable: `ember e2ee resume`). */
  private async serverStep(ctx: ActionCtxLike, name: string, run: number, seq: number): Promise<void> {
    const st = (await ctx.runQuery(this.component.migrations.status, { name })) as E2eeMigrationStatus | null;
    if (!st || st.state !== "running" || st.run !== run || st.batches !== seq) return;
    try {
      const t = this.table(st.table);
      const wkm = this.publicWkm(st.table);
      if (!wkm) throw migrationFailed("direction");
      const page = (await ctx.runQuery(this.ref("batch"), { table: st.table, cursor: st.cursor, batchSize: st.batchSize })) as MigrationBatch;
      const keys = new Map<string, { epoch: number; publicKey: Uint8Array }>();
      const keyOf = async (scope: string) => {
        let k = keys.get(scope);
        if (!k) {
          const r = (await ctx.runQuery(this.ref("scopeKey"), { scope })) as { epoch: number; kem: string; publicKey: Uint8Array } | null;
          // The table's mode must match the epoch's KEM: an X25519 epoch cannot take an X-Wing seal, nor the reverse.
          const fits = r && (wkm === "hpke-x25519-mlkem768" ? r.kem === "x-wing" : r.kem === "x25519");
          if (!r || !fits) throw migrationFailed("key");
          k = { epoch: r.epoch, publicKey: r.publicKey };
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
        const seal = (doc: E2eeDocContext, fields: Record<string, unknown>, files?: string[]) => sealToPublicKey({ doc, scope, epoch: k.epoch, wkm, publicKey: k.publicKey, fields, ...(files?.length ? { files } : {}) });
        const covered: Record<string, unknown> = {};
        for (const f of t.fields) if (d.doc[f] !== undefined) covered[f] = d.doc[f];
        const { fields, files } = await rewriteFiles(t, covered, async (id, ordinal) => {
          const blob = await ctx.storage.get(id);
          if (!blob) throw migrationFailed("files");
          const sealed = await sealFileBlob(new Uint8Array(await blob.arrayBuffer()), { doc: docCtx, ordinal }, seal);
          return ctx.storage.store(sealed, { contentType: SEALED_FILE_CONTENT_TYPE });
        });
        const envelope = await seal(docCtx, fields, files);
        items.push({ id: d.id, hash: d.hash, envelope });
      }
      await ctx.runMutation(this.ref("commit"), { name, run, seq, items, cursor: page.continueCursor, isDone: page.isDone, processed: page.page.length });
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      await ctx.runMutation(this.component.migrations.checkpoint, { name, run, processed: 0, changed: 0, conflicts: 0, error: typeof code === "string" ? code : "StepFailed" });
    }
  }

  /** A batch's writes, checkpoint and (path A) next step: the cursor stays when a write lost its CAS. */
  private commitBatch(ctx: Ctx, a: { name: string; run: number; seq?: number; items: readonly unknown[]; cursor: string; isDone: boolean; processed: number }, direction: E2eeMigrationDirection, server: boolean) {
    const st = ctx.runQuery(this.component.migrations.status, { name: a.name }) as E2eeMigrationStatus | null;
    // A step of another run, or not the batch the job is at (a duplicate step): nothing is written.
    if (!st || st.state !== "running" || st.run !== a.run || st.direction !== direction || (a.seq !== undefined && st.batches !== a.seq)) return { ok: false, state: st?.state ?? "missing", results: [] as MigrationItemResult[] };
    const results = (a.items as readonly MigrationItem[]).map((item) => {
      try {
        return ctx.runMutation(this.ref("applyOne"), { table: st.table, direction, item }) as MigrationItemResult;
      } catch (e) {
        // The write itself was refused (a stale epoch, PR 6; a document the engine no longer accepts): read again.
        if ((e as { code?: unknown }).code === "E2eeConflict") return "conflict";
        return "refused";
      }
    });
    const changed = results.filter((r) => r === "ok").length;
    const retry = results.some((r) => r === "conflict" || r === "refused");
    // A write the engine refuses again and again (not a CAS lost to a writer) would loop: the job fails instead
    // (resumable once the cause is fixed, e.g. after a deploy).
    const stuck = changed === 0 && results.includes("refused");
    const cp = ctx.runMutation(this.component.migrations.checkpoint, {
      name: a.name,
      run: a.run,
      ...(retry ? {} : { cursor: a.cursor }),
      processed: retry ? 0 : a.processed,
      changed,
      conflicts: results.length - changed - results.filter((r) => r === "gone").length,
      ...(a.isDone && !retry ? { done: true } : {}),
      ...(stuck && server ? { error: "E2eeMigrationFailed: a write was refused (read the shard's logs)" } : {}),
    }) as { ok: boolean; state: string };
    if (server && cp.ok && cp.state === "running") this.enqueue(ctx, a.name, a.run, st.batches + 1);
    return { ok: cp.ok, state: cp.state, results };
  }

  /** One document: compare what the runner read with what is stored now, then write (see `MigrationItem`). */
  private writeOne(ctx: Ctx, table: string, direction: E2eeMigrationDirection, item: MigrationItem): MigrationItemResult {
    const t = this.table(table);
    const db = ctx.db as Db;
    const id = db.normalizeId(table, item.id);
    const cur = id ? db.get(id) : null;
    if (!id || !cur) return "gone";
    const env = cur._e2ee as E2eeEnvelope | undefined;
    const cleared: Record<string, unknown> = {};
    for (const f of t.fields) cleared[f] = undefined;
    if (item.hash) {
      // A document in clear (encrypt): untouched since the read, still in clear.
      if (env !== undefined || !same(docHash(cur), item.hash) || !item.envelope || !isE2eeEnvelope(item.envelope)) return "conflict";
      db.patch(id, { ...cleared, _e2ee: item.envelope });
      return "ok";
    }
    if (!env || !same(item.readKc, env.kc)) return "conflict";
    if (direction === "decrypt") {
      if (!item.plain || typeof item.plain !== "object") return "refused";
      // Decrypting is a `replace` with the whole document in clear (contracts.md ".e2ee()"); blind indexes go with
      // the envelope (they were computed for it).
      const doc: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(cur)) if (k !== "_id" && k !== "_creationTime" && k !== "_e2ee" && !k.startsWith("_bi_")) doc[k] = x;
      for (const f of t.fields) if (Object.hasOwn(item.plain, f) && item.plain[f] !== undefined) doc[f] = item.plain[f];
      db.replace(id, doc);
      return "ok";
    }
    if (!item.envelope || !isE2eeEnvelope(item.envelope)) return "refused";
    if (item.grants) {
      // Every re-seal changes the DEK (rekey, upgrade-pq, reshape-fields, reseal-scope): the grants' half first (CAS on the `kc` and `grantsVersion` read): a conflict throws before the envelope is written.
      const { orgId, actor } = this.options.e2ee.actor(ctx as never);
      ctx.runMutation(this.component.grants.rekey, {
        orgId,
        actor,
        item: { shard: this.options.e2ee.shardOf(orgId), table, docId: item.id },
        readKc: item.readKc,
        currentKc: env.kc,
        readGrantsVersion: item.grants.readGrantsVersion,
        newKc: item.envelope.kc,
        replace: item.grants.replace.map((g) => ({ body: g.body, sig: g.sig })),
      });
    }
    db.patch(id, { _e2ee: item.envelope });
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

export type ClientMigrationOptions = {
  transport: E2eeMigrationTransport;
  /** The app's module exporting `E2eeMigrations.functions()`. */
  module: string;
  manifest: E2eeClientManifest;
  table: string;
  direction: E2eeMigrationDirection;
  /** The operator's keys (scope secrets of every epoch to read, the current ones to seal). */
  keyring: E2eeKeyring;
  /** The org's VERIFIED chain (`verifyOrgSigchain`): epochs, members (grants), the head `legacy_import` extends. */
  org: VerifiedOrgChain;
  /** Verifies the chain again (an epoch moved, another admin appended): called before re-sealing a refused batch. */
  refreshOrg?: () => Promise<VerifiedOrgChain>;
  batchSize?: number;
  /** Start over (cursor and counters cleared), also after `done`. */
  restart?: boolean;
  /** Documents transformed at once (default 4). */
  concurrency?: number;
  /** A pause between two batches (ms, default 0): throttling, so the shard is never saturated. */
  delayMs?: number;
  /** Stops after the current batch (the job is paused: `ember e2ee resume`, or run again, continues it). */
  signal?: AbortSignal;
  /** `rekey`: every document, also those already under the current epoch (retroactive revocation). */
  all?: boolean;
  /** `reshape-fields`: the new payload from the old one (default: only the fields the schema still encrypts). */
  reshape?: (fields: Record<string, unknown>, doc: Readonly<Record<string, unknown>>) => Record<string, unknown>;
  /**
   * Who signs the re-encapsulated grants (an admin of the chain), and recipients outside the org: every re-seal
   * (`rekey`, `upgrade-pq`, `reshape-fields`, `reseal-scope`) gives the item a new DEK, so a shared item needs it.
   */
  grants?: { grantor: { userId: string; signer: LinkSigner }; recipient?: (target: ReturnType<typeof parseGrant>["target"]) => GrantRecipient | null };
  /**
   * Content from the server (plaintext, `hpke-*`, or already covered by a `legacy_import`) is published in a signed
   * `legacy_import` before it is written: `signer` (an admin's Master Identity Key, the signed-in operator) and
   * `verifyKt` (the caller's `verifyOrgWithKt` of a fresh bundle), whose result must cover the link within
   * `timeoutMs` (default 60 s) before the batch is written. `kt: false` skips the wait: only for an install without a
   * witness, where no reader ever classifies content as `"member"` anyway.
   */
  legacy?: { signer: LinkSigner; verifyKt: () => Promise<KtResult>; timeoutMs?: number; intervalMs?: number } | { signer: LinkSigner; kt: false };
  /** The scope of a document of a `scope: "user"` table. */
  userScope?: (doc: Readonly<Record<string, unknown>>) => string;
  onBatch?: (s: E2eeMigrationStatus & { written: number; retried: number }) => void;
  provider?: CryptoProvider;
  now?: () => number;
};

type Work = { item: MigrationItem; legacy?: { scope: string; epoch: number; pair: LegacyImportPair } } | null;

async function mapLimit<T, R>(items: readonly T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Path B (see the module comment): runs the job `(table, direction)` of the shard the transport reaches until it is
 * done, paused, canceled or failed, or `signal` stops it (then it is paused). Returns the last status.
 */
export async function runClientMigration(o: ClientMigrationOptions): Promise<E2eeMigrationStatus> {
  if (!isDirection(o.direction)) throw migrationFailed("direction");
  const t = o.manifest.tables[o.table];
  if (!t) throw migrationFailed("table");
  if (o.direction === "decrypt" && t.mode === "required") throw migrationFailed("direction");
  if (o.direction === "encrypt" && !t.wkms.includes("scope-aes-gcm")) throw migrationFailed("direction");
  const fn = (name: string) => `${o.module}:${name}`;
  const now = o.now ?? Date.now;
  let org = o.org;
  /** The org chain's head the next `legacy_import` extends (moved by each one this runner appends). */
  let head = { chainGen: org.state.chainGen, seq: org.state.seq, hash: org.state.head as Uint8Array };
  const fv = fieldsVersion(t.fields);
  const legacyNeeded = o.direction === "encrypt" || o.direction === "reseal-scope" || o.direction === "rekey" || o.direction === "upgrade-pq" || o.direction === "reshape-fields";
  let st = (await o.transport.mutation(fn("start"), { table: o.table, direction: o.direction, side: "client", ...(o.batchSize !== undefined ? { batchSize: o.batchSize } : {}), ...(o.restart ? { restart: true } : {}) })) as E2eeMigrationStatus;

  const resolver = (): E2eeKeyResolver => o.keyring.resolver({ orgId: org.state.orgId, chainGen: org.state.chainGen });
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

  /** Whether a `scope-aes-gcm` document's content came from the server: included in a `legacy_import` (fail-closed). */
  const isLegacy = async (scope: string, docId: string, env: E2eeEnvelope): Promise<boolean> => {
    const imports = org.state.legacyImports.filter((i) => i.table === o.table && i.scope === scope);
    if (!imports.length) return false;
    const digest = legacyImportDigest(env);
    const proofs = (await o.transport.query(fn("legacyProofs"), { docId, digest, seqs: imports.map((i) => i.seq) }).catch(() => null)) as unknown[] | null;
    if (!Array.isArray(proofs) || proofs.length !== imports.length) return true;
    return !imports.every((imp, i) => checkLegacyImport(imp.root, { docId, digest }, proofs[i]) === "absent");
  };

  const openFiles = (scope: string) => (doc: E2eeDocContext, envelope: E2eeEnvelope) =>
    openEnvelope({ doc, envelope, key: resolver(), expect: { scope, wkm: [...E2EE_WKMS] }, ...(o.provider ? { provider: o.provider } : {}) }).then((r) => r.fields);

  const work = async (batchShard: string, orgId: string, d: MigrationBatchDoc): Promise<Work> => {
    const env = d.doc._e2ee as E2eeEnvelope | undefined;
    const docCtx = { shard: batchShard, table: o.table, docId: d.id };
    const scope = scopeOfDoc(t, d.doc, orgId, o.userScope);
    if (o.direction === "encrypt") {
      if (env !== undefined) return null;
      const k = currentKey(scope);
      const covered: Record<string, unknown> = {};
      for (const f of t.fields) if (d.doc[f] !== undefined) covered[f] = d.doc[f];
      const seal = (doc: E2eeDocContext, fields: Record<string, unknown>, files?: string[]) => sealEnvelope({ doc, scope, epoch: k.epoch, key: k.key, fields, ...(files?.length ? { files } : {}), fv, ...(o.provider ? { provider: o.provider } : {}) });
      const r = await rewriteFiles(t, covered, async (id, ordinal) => reupload(id, (b) => sealFileBlob(b, { doc: docCtx, ordinal }, seal)));
      const envelope = await seal(docCtx, r.fields, r.files);
      return { item: { id: d.id, hash: d.hash, envelope }, legacy: { scope, epoch: k.epoch, pair: { docId: d.id, digest: legacyImportDigest(envelope) } } };
    }
    if (env === undefined) return null;
    const curWkm = env.wkm;
    const open = openFiles(scope);
    if (o.direction === "decrypt") {
      const opened = await openEnvelope({ doc: docCtx, envelope: env, key: resolver(), expect: { scope, wkm: [...t.wkms] }, ...(o.provider ? { provider: o.provider } : {}) });
      const r = await rewriteFiles(t, opened.fields, async (id, ordinal) => reupload(id, (b) => openFileBlob(b, { doc: docCtx, ordinal }, open), false));
      return { item: { id: d.id, readKc: env.kc, plain: r.fields } };
    }
    const cur = currentKey(scope);
    // What needs work.
    if (o.direction === "reseal-scope" && !isPublicWkm(curWkm)) return null;
    if (o.direction === "rekey" && !o.all && !isPublicWkm(curWkm) && env.epoch === cur.epoch) return null;
    if (o.direction === "upgrade-pq" && !(curWkm === "hpke-x25519" || (curWkm === "scope-aes-gcm" && epochKem(env.scope, env.epoch) === "x25519"))) return null;
    if (o.direction === "reshape-fields" && env.fv === fv) return null;
    // Opened as the schema says (scope from the document, the table's accepted modes), never as the envelope says.
    const opened = await openEnvelope({ doc: docCtx, envelope: env, key: resolver(), expect: { scope, wkm: [...t.wkms] }, ...(o.provider ? { provider: o.provider } : {}) });
    // The new envelope: a NEW DEK every time (sealEnvelope / sealToPublicKey), under the scope's current epoch.
    let fields = opened.fields;
    if (o.direction === "reshape-fields") {
      fields = o.reshape ? o.reshape(fields, d.doc) : Object.fromEntries(Object.entries(fields).filter(([k]) => t.fields.includes(k)));
    }
    let seal: (doc: E2eeDocContext, f: Record<string, unknown>, files?: string[]) => Promise<E2eeEnvelope>;
    let target: E2eeWkm = "scope-aes-gcm";
    if (isPublicWkm(curWkm) && o.direction !== "reseal-scope") {
      // Zero-access stays zero-access (`upgrade-pq`: to the X-Wing key; others: the current key of the same mode).
      target = o.direction === "upgrade-pq" ? "hpke-x25519-mlkem768" : curWkm;
      if (!t.wkms.includes(target)) target = "scope-aes-gcm";
    }
    if (o.direction === "upgrade-pq" && cur.kem !== "x-wing") throw migrationFailed("key");
    if (target !== "scope-aes-gcm") {
      const pk = publicKeyOf(scope);
      const want = target === "hpke-x25519-mlkem768" ? "x-wing" : "x25519";
      if (!pk || pk.kem !== want) throw migrationFailed("key");
      const w = target as E2eePublicWkm;
      seal = (doc, f, files) => sealToPublicKey({ doc, scope, epoch: pk.epoch, wkm: w, publicKey: pk.publicKey, fields: f, ...(files?.length ? { files } : {}), fv, ...(o.provider ? { provider: o.provider } : {}) });
    } else {
      seal = (doc, f, files) => sealEnvelope({ doc, scope, epoch: cur.epoch, key: cur.key, fields: f, ...(files?.length ? { files } : {}), fv, ...(o.provider ? { provider: o.provider } : {}) });
    }
    const r = await rewriteFiles(t, fields, async (id, ordinal) => reupload(id, async (b) => sealFileBlob(await openFileBlob(b, { doc: docCtx, ordinal }, open), { doc: docCtx, ordinal }, seal)));
    const envelope = await seal(docCtx, r.fields, r.files);
    const item: MigrationItem = { id: d.id, readKc: env.kc, envelope };
    if (d.grants) item.grants = { readGrantsVersion: d.grants.grantsVersion, replace: await reencapsulate(docCtx, envelope, d.grants.rows) };
    // Provenance (§3.2): content the server held is inherited, never promoted.
    const legacy = target === "scope-aes-gcm" && (isPublicWkm(curWkm) || (await isLegacy(scope, d.id, env)));
    return legacy ? { item, legacy: { scope, epoch: envelope.epoch, pair: { docId: d.id, digest: legacyImportDigest(envelope) } } } : { item };
  };

  /** Downloads a file, transforms it, uploads the result (a sealed or a plaintext object). */
  const reupload = async (id: string, f: (bytes: Bytes) => Promise<Bytes>, sealed = true): Promise<string> => {
    const bytes = (await o.transport.action(fn("readFile"), { id })) as Uint8Array | null;
    if (!(bytes instanceof Uint8Array)) throw migrationFailed("files");
    return (await o.transport.action(fn("writeFile"), { bytes: await f(new Uint8Array(bytes) as Bytes), sealed })) as string;
  };

  /** The rekey's grants: each still-authorized target gets the new DEK under the same `gid`; the rest are dropped. */
  const reencapsulate = async (docCtx: E2eeDocContext, envelope: E2eeEnvelope, rows: readonly E2eeGrantRow[]): Promise<SignedGrant[]> => {
    if (!rows.length) return [];
    if (!o.grants) throw migrationFailed("grants");
    // The new DEK, unwrapped from the new envelope with the key the runner sealed it for.
    const key = await resolver()({ scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm });
    if (!key) throw migrationFailed("key");
    const dek = await unwrapDek(envelopeContext(docCtx, envelope), envelope, key);
    try {
      const out: SignedGrant[] = [];
      for (const row of rows) {
        const g = parseGrant({ body: row.body, sig: row.sig });
        if (g.expiresAt !== undefined && now() >= g.expiresAt) continue;
        const to = recipientOf(g.target);
        if (!to) continue;
        const made = await createGrant({
          gid: g.gid,
          org: org.state.orgId,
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
        out.push(made.grant);
      }
      return out;
    } finally {
      dek.fill(0);
    }
  };

  /** Who still has access: an active member (their current User Key), a scope of the chain, or the caller's hook. */
  const recipientOf = (target: ReturnType<typeof parseGrant>["target"]): GrantRecipient | null => {
    if (target.kind === "user") {
      const m = org.state.members.get(target.userId);
      if (m && !org.state.removed.has(target.userId)) return { kind: "user", userId: m.userId, keyVersion: m.keyVersion, userKey: m.userKey };
      return o.grants?.recipient?.(target) ?? null;
    }
    if (target.kind === "scope") {
      const k = o.keyring.sealKey(org, target.scope);
      return k && k.key.wkm === "scope-aes-gcm" ? { kind: "scope", scope: target.scope, epoch: k.epoch, scopeKey: k.key.scopeKey } : null;
    }
    if (target.kind === "link") return null;
    return o.grants?.recipient?.(target) ?? null;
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
      for (let attempt = 0; ; attempt++) {
        link = signLink({
          chain: "org",
          entity: org.state.orgId,
          chainGen: head.chainGen,
          seq: head.seq + 1,
          prevHash: head.hash,
          time: now(),
          event: { type: "legacy_import", table: o.table, scope: g.scope, epoch: g.epoch, root: tree.root },
          signers: [o.legacy.signer],
        });
        try {
          head = (await o.transport.mutation(fn("appendLegacy"), { link, keys: concat(...tree.keys) })) as typeof head;
          break;
        } catch (e) {
          // Another admin appended in between (the head moved): verify again and sign at the new head.
          if (attempt >= 2 || !o.refreshOrg || (e as { data?: { what?: unknown } }).data?.what !== "head") throw e;
          org = await o.refreshOrg();
          head = { chainGen: org.state.chainGen, seq: org.state.seq, hash: org.state.head };
        }
      }
      if ("verifyKt" in o.legacy) {
        const covered = await waitForKtCoverage(linkRef(link, "org"), o.legacy.verifyKt, { timeoutMs: o.legacy.timeoutMs ?? 60_000, ...(o.legacy.intervalMs !== undefined ? { intervalMs: o.legacy.intervalMs } : {}) });
        // Nothing of the batch is written before the import is witnessed (§3.2 completeness point, rule 1).
        if (!covered.covered) throw migrationFailed("kt");
      }
    }
  };

  let stuck = 0;
  while (st.state === "running") {
    if (o.signal?.aborted) {
      await o.transport.mutation(fn("pause"), { table: o.table, direction: o.direction });
      return ((await o.transport.query(fn("status"), { table: o.table, direction: o.direction })) as E2eeMigrationStatus | null) ?? st;
    }
    // Every re-seal gives the item a new DEK, so its grants follow it (decrypt leaves no envelope to grant).
    const page = (await o.transport.query(fn("batch"), { table: o.table, cursor: st.cursor, batchSize: st.batchSize, grants: o.direction !== "decrypt" && o.direction !== "encrypt" })) as MigrationBatch;
    const done = await mapLimit(page.page, o.concurrency ?? 4, (d) => work(page.shard, page.orgId, d));
    const todo = done.filter((w): w is NonNullable<Work> => w !== null);
    const legacy = todo.flatMap((w) => (w.legacy ? [w.legacy] : []));
    if (legacy.length && legacyNeeded) await publishLegacy(legacy);
    const r = (await o.transport.mutation(fn("apply"), { name: st.name, run: st.run, direction: o.direction, items: todo.map((w) => w.item), cursor: page.continueCursor, isDone: page.isDone, processed: page.page.length })) as {
      ok: boolean;
      state: string;
      results: MigrationItemResult[];
    };
    const retried = r.results.filter((x) => x === "conflict" || x === "refused").length;
    const written = r.results.filter((x) => x === "ok").length;
    // Refused again after verifying the chain again (the epoch moved, PR 6): a few rounds, then stop.
    stuck = written === 0 && r.results.includes("refused") ? stuck + 1 : 0;
    if (stuck >= 3) throw migrationFailed("retries");
    // A write refused for its epoch (or a CAS lost): the chain may have moved; the same batch is read again.
    if (r.results.includes("refused") && o.refreshOrg) {
      org = await o.refreshOrg();
      head = { chainGen: org.state.chainGen, seq: org.state.seq, hash: org.state.head };
    }
    st = ((await o.transport.query(fn("status"), { table: o.table, direction: o.direction })) as E2eeMigrationStatus | null) ?? st;
    o.onBatch?.({ ...st, written, retried });
    if (!r.ok) break;
    if (o.delayMs && st.state === "running") await sleep(o.delayMs);
  }
  return st;
}
