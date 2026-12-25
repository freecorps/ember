/**
 * `@freecorps/ember-e2ee/client`: the E2EE middleware of an `EmberClient` (docs/design/e2ee.md §8.3, PR 5). The app
 * reads and writes plaintext; the wire, the pending queue, the offline storage and the snapshot cache hold ciphertext.
 *
 *   const e2ee = e2eeClient({ manifest: e2eeManifest });             // _generated/e2ee.js
 *   const client = new EmberClient({ url, plugins: [e2ee.plugin] });
 *   e2ee.unlock({ userId, org: await verifyOrgWithKt(...) });        // keys in e2ee.keyring (custody, keyboxes)
 *   e2ee.lock();                                                     // keys and plaintext gone, in every tab (multiTab)
 *
 * ## Reading (`result`)
 * Every value the server hands over (snapshots, `patch`/`rowdiff`/`vdiff` applied to the wire value, pages of
 * `paginate()`, one-shot answers) is walked; a document with `_e2ee` whose `_id` names an `.e2ee()` table of the
 * manifest is opened and handed out as `{ ...doc without _e2ee, ...fields }` (safe: the open refuses `_*`,
 * `constructor` and `prototype` keys). Its clear fields are walked like the rest of the value (a sealed document
 * nested in one is opened; the checks below apply to them). What the open EXPECTS comes from the manifest and the session, never from the
 * envelope: the scope from the table's `.e2ee({ scope })` (`org:<the unlocked org>`, `user:<the unlocked user>`,
 * `<kind>:<doc[field]>`), the wrapping modes from `wkms` (default `["scope-aes-gcm"]`). An envelope the server moved,
 * re-scoped or re-wrapped is refused, never shown. A sealed document that also carries an encrypted field in clear
 * is refused (the envelope does not authenticate it; the server never stores one, §2.2.1).
 *
 * Documents in clear: in a `"required"` table one with an encrypted field in clear is the server's forgery and is
 * refused. That check finds the table by the `_id`'s prefix, so for a query the manifest lists in `queries` (codegen:
 * its return type names the table, `Doc<"t">` or a `returns:` validator with `_id: v.id("t")`) every object of the
 * result (at any depth, inside a sealed document's clear fields too) that carries in clear one of those tables'
 * encrypted field names is refused too, whatever its `_id` (none, unknown, or of another table: an `_id` changed or
 * removed). The one exemption: an object whose `_id` names an `"optional"` table THE QUERY LISTS may carry ITS OWN
 * encrypted fields in clear (that table's legitimate plaintext; the client cannot tell it from a forged one, so in
 * such a query a document in clear under that table's `_id` comes out with `mode: "plaintext"`). A query codegen
 * could not tie to its tables is not covered that way: a forged object with another (or no) `_id` comes out as it is,
 * with `e2eeMeta(doc) === undefined` (or `mode: "plaintext"` under an optional table's `_id`). In an `"optional"`
 * table a document in clear is legitimate (`mode: "plaintext"`).
 * So the UI shows the lock badge from `e2eeMeta(doc)?.encrypted === true` only, and treats `undefined` and
 * `"plaintext"` as NOT encrypted (never "encrypted unless said otherwise").
 *
 * ## The decryption cache
 * Keyed by SHA-256 over EVERYTHING the open authenticates and every byte of the envelope: shard, table, docId, scope,
 * epoch, wkm, files, gid, fv, wk, iv, ct, kc (length-prefixed, unambiguous). A changed `ct`, `files`, `wk` or AAD
 * component is a miss, so it goes through the GCM check (which fails for a tampered envelope): no hit ever stands in
 * for a verification. Purged (and the `Uint8Array`s of the plaintext zeroized) on `lock()`, sign-out and
 * `authExpired`; bounded (LRU, `cacheMaxEntries`).
 *
 * ## `unlockGeneration`
 * A counter that every `lock()` (sign-out, `authExpired`, the keyring cleared, another tab's lock) increments. Every
 * decryption captures it when it starts; when it completes, the check of the counter and the write to the cache (or
 * the hand-over of the plaintext) are ONE synchronous section, no `await` in between: a decryption that started
 * before a `lock()` and completes after it is dropped (`E2eeLocked { reason: "cancelled" }`), never returned nor
 * cached. While locked, nothing is served from the cache (it is empty, and checked anyway).
 *
 * ## Writing (`mutationArgs`)
 * A `mutation({ e2ee: { table, id } })` of the manifest: its arguments named like encrypted fields are sealed into
 * `_e2ee` for the document `args[id]` (generated, `<prefix>_<ULID>`, when absent: the optimistic update sees it
 * too), under the CURRENT epoch of the scope in the verified org (`keyring.sealKey`). Anti-downgrade: an "optional"
 * table is written in clear only when the policy the client ENFORCES (`effectivePolicy`, the pinned one until a
 * weakening change is confirmed) lets that module be in clear (`plaintextAllowed`); a "required" table always seals.
 * Locked, nothing is written (`E2eeLocked`). The optimistic update runs on the plaintext args, in memory; the sealed
 * envelope is put in the cache as the writer's own (so the server's echo decodes at once, no flicker). Args the app
 * sealed itself go as they are only when `_e2ee` is a valid envelope and no encrypted field is also there in clear
 * (`E2eeInvalidInput` otherwise: never plaintext on the wire). The plugin seals with the scope key only: a table whose
 * `wkms` lacks `scope-aes-gcm` (zero-access only) is written by the app (`sealToPublicKey`), never sealed here.
 *
 * A mutation's (or action's) RESULT decoded after a `lock()` is `E2eeLocked { reason: "result" }`: the write
 * happened (it was confirmed); only its returned value could not be shown.
 *
 * ## Provenance (`e2eeMeta(doc).provenance`, §3.2 and §10.5 item 9)
 * - `"zero-access"`: opened through an `hpke-*` wrap: anyone holding the scope's PUBLIC key (the server too) could
 *   have written it;
 * - `"grant"`: opened with a DEK from a grant (`openShared`, `source: "dek"`): the grant's signature says how the DEK
 *   was obtained, nothing about who wrote the payload;
 * - `"member"`: a `scope-aes-gcm` envelope, ONLY when (1) the org's head was verified with Key Transparency AND
 *   confirmed by the witness (`ktStatus: "verified"`) in a verification STARTED after the envelope was first seen
 *   (`verifyOrg`: the point of completeness; a result handed to `unlock` never is one), (2) within `maxKtAgeMs` of
 *   the STH's time (default 24 h; checked on every decode, and every shown value is decoded again when it lapses), (3) every
 *   `legacy_import` of the document's `(table, scope)` is covered by that head (`ktCovers`), and (4) the server
 *   proved the pair `(docId, SHA-256(iv ‖ ct ‖ kc))` ABSENT from each of their roots (`legacyProofs`; none needed
 *   when there is no import);
 * - `"legacy-import"` otherwise (fail-closed: content from before a migration, or not proven).
 * `verified` is `provenance === "member"`.
 *
 * ## Blind indexes (PR 6, `blind-index.ts`)
 * A table of the manifest with `blindIndexes` gets them computed on every seal (`_bi_<name>` = the HMAC of the
 * normalized field under the Scope Key of the epoch sealed with) and checked on every decode: a document whose
 * `_bi_*` is present and does not match its own (decrypted, or in clear) field is DROPPED from the result (left out of
 * its array; `null` elsewhere), so neither the server nor a writer can inject a match into an equality query.
 * `verifyDecoded` / `sealExtras` are the hooks underneath (an app's own run after the built-in ones).
 *
 * ## Offline and epochs (PR 6)
 * `reseal` seals a mutation's sealed wire args again under the scope's CURRENT epoch (the envelope opened with the
 * old epoch's key, the same snapshot and document id): what `@freecorps/ember-e2ee/offline` does with a mutation
 * restored after a restart (only ciphertext was kept) or refused by the server's epoch guard (`E2eeStaleEpoch`).
 */
import { decodeJson, encodeJsonStable, type Shape } from "@freecorps/ember-values";
import { isStorageId, type E2eeClientManifest, type E2eeClientTable } from "@freecorps/ember-server";
import type { ClientPlugin, ClientPluginCall, ClientPluginHost, ClientPluginMutation, ClientSessionEvent } from "@freecorps/ember-client";
import { concat, copy, hex, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { sha256 } from "./crypto/hkdf.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";
import { openEnvelope, parseEnvelope, sealEnvelope, unwrapDek, type E2eeDocContext, type E2eeOpenKey, type E2eeSealKey } from "./envelope-crypto.ts";
import { isE2eeEnvelope, type E2eeEnvelope, type E2eeWkm } from "./envelope.ts";
import { fail, invalidEnvelope, invalidInput, isOwnErrorCode, locked, policyRefused } from "./errors.ts";
import { createGrant, openSharedItem, type CreatedGrant, type GrantRecipient, type OpenSharedItemInput } from "./grants.ts";
import { E2eeKeyring } from "./keys.ts";
import { checkLegacyImport, collectLegacyProofs, legacyImportDigest, type LegacyImportProof } from "./legacy-import.ts";
import { plaintextAllowed, type LegacyImport, type LinkSigner, type OrgPolicy, type PolicyChange, type VerifiedOrgChain } from "./sigchain.ts";
import { ktCovers, type KtResult } from "./kt/verify.ts";
import { blindIndexHooks } from "./blind-index.ts";
import type { E2eeBlobs } from "./blobs.ts";

/** The org the client enforces: a verified chain (`verifyOrgSigchain`), with Key Transparency when verified with it. */
export type E2eeVerifiedOrg = Pick<VerifiedOrgChain, "state" | "effectivePolicy" | "status"> & Partial<Pick<VerifiedOrgChain, "policyChange">> & Partial<Pick<KtResult, "ktStatus" | "entry" | "timestamp">>;

/** Who is unlocked: the user and the org the keys are for (from the app's session, never from the server). */
export type E2eeUnlock = { userId: string; org: E2eeVerifiedOrg };

/** The E2EE identity a generated document id was sealed under (`E2eeClient.generatedOrigin`). */
export type E2eeIdOrigin = { userId: string; orgId: string; chainGen: number };

export type E2eeProvenance = "member" | "legacy-import" | "zero-access" | "grant";

/** What the UI shows of a document (`e2eeMeta`): the lock badge and its verification. Routing metadata only. */
export type E2eeMeta = {
  readonly encrypted: boolean;
  /** `e2ee` (a Scope Key holder wrote it), `zero-access` (sealed to the public key), `plaintext`. */
  readonly mode: "e2ee" | "zero-access" | "plaintext";
  readonly table: string;
  readonly scope?: string;
  readonly epoch?: number;
  readonly wkm?: E2eeWkm;
  readonly provenance?: E2eeProvenance;
  /** `provenance === "member"`. */
  readonly verified: boolean;
};

/** The server's proofs for one document against the `legacy_import` roots of its `(table, scope)` (in order). */
export type E2eeLegacyProofsRequest = { orgId: string; table: string; scope: string; docId: string; digest: Bytes; imports: readonly LegacyImport[] };

export type E2eeClientOptions = {
  /** `_generated/e2ee.js` (`e2eeManifest`). */
  manifest: E2eeClientManifest;
  /** Where the keys are (filled by custody / keyboxes). Default: a new one. `lock()` clears it. */
  keyring?: E2eeKeyring;
  provider?: CryptoProvider;
  /** The encrypted `v.blob()` fields (`e2eeBlobs()` of `@freecorps/ember-e2ee/blobs`): required when the manifest has some. */
  blobs?: E2eeBlobs;
  /** Decrypted documents kept (LRU): an integer >= 0 (0: none kept between two results). Default 10 000. */
  cacheMaxEntries?: number;
  /**
   * What a document that cannot be opened does to its result: `"error"` (default: the whole result is the error),
   * or `"omit"` (the document is handed out without its encrypted fields, `e2eeMeta(doc)` says why it is not
   * verified). A document that FAILS authentication is always an error.
   */
  onKeyMissing?: "error" | "omit";
  /** The policy module of a table (`plaintextAllowed`). Default: the table name. */
  moduleOf?: (table: string) => string;
  /**
   * No `"member"` when the Key Transparency head is older than this (ms, against `KtResult.timestamp`). Default 24 h
   * (`DEFAULT_MAX_KT_AGE_MS`); `Infinity` turns the bound off (a head verified once then counts forever: not advised).
   */
  maxKtAgeMs?: number;
  /**
   * Opt-in: read history after an org reset. A document the verified generation's keys do not open (no key, or a
   * failed authentication: epochs restart at 1 in each generation) is tried with each OLDER generation's secrets the
   * keyring holds (`loadHistoricalKeyboxes`), newest first; what opens that way is marked `provenance: "legacy-import"`
   * (never `"member"`: an older generation's keys may be exactly what the reset meant to retire) until it is migrated
   * (`ember e2ee migrate rekey`). Sealing never uses an older generation. Default false.
   */
  historicalGenerations?: boolean;
  /** The server's non-inclusion proofs for a document (§3.2): one per import, in order; null when unavailable. */
  legacyProofs?: (q: E2eeLegacyProofsRequest) => Promise<readonly unknown[] | null>;
  /**
   * Called with each decoded document of an `.e2ee()` table (an encrypted one after its open, one in clear as it is):
   * return `false` to drop it from the result (left out of its array, `null` elsewhere), throw to refuse the whole
   * result. The built-in blind-index check (`blindIndexes` in the manifest) runs first.
   */
  verifyDecoded?: (d: E2eeDecodedDoc) => boolean | void;
  /** Extra wire args when sealing (called on every seal attempt, with the epoch sealed under). The blind indexes' run first. */
  sealExtras?: (d: E2eeSealContext) => Record<string, unknown> | undefined;
  /** Injected for tests. */
  now?: () => number;
};

/** A copy of the Scope Key of `(scope, epoch)` in the unlocked org (zeroize it), or undefined. */
export type E2eeScopeKeyOf = (scope: string, epoch: number) => Bytes | undefined;

/** What `verifyDecoded` sees of one decoded document. */
export type E2eeDecodedDoc = {
  readonly table: string;
  /** Its fields in clear (`_id`, metadata, `_bi_*`), without `_e2ee`. */
  readonly doc: Readonly<Record<string, unknown>>;
  /** The decrypted fields (a document in clear: the document itself). */
  readonly fields: Readonly<Record<string, unknown>>;
  /** False for a document in clear (an "optional" table). */
  readonly encrypted: boolean;
  /** Its envelope's scope and epoch (encrypted); a document in clear: the scope it would be sealed under, if known. */
  readonly scope?: string;
  readonly epoch?: number;
  /**
   * Encrypted: the generation whose keys opened it (the session's, or an older one with `historicalGenerations`).
   * `scopeKey` answers under that generation.
   */
  readonly chainGen?: number;
  /** The scope's current epoch in the verified org. */
  readonly currentEpoch: (scope: string) => number | undefined;
  readonly scopeKey: E2eeScopeKeyOf;
};

/** What `sealExtras` sees of one seal attempt. */
export type E2eeSealContext = {
  readonly table: string;
  /** A copy of its own of the fields being sealed. */
  readonly fields: Readonly<Record<string, unknown>>;
  readonly scope: string;
  /** The epoch this attempt seals under. */
  readonly epoch: number;
  readonly scopeKey: E2eeScopeKeyOf;
  readonly keyring: E2eeKeyring;
  readonly org: E2eeVerifiedOrg;
};

export type E2eeClientState = {
  readonly locked: boolean;
  readonly userId: string | null;
  readonly orgId: string | null;
  /** The generation of the org's chain the keys are for (null while locked). */
  readonly chainGen: number | null;
  /** The policy the client enforces (null while locked). */
  readonly policy: OrgPolicy | null;
  readonly status: VerifiedOrgChain["status"] | null;
  readonly policyChange: PolicyChange | null;
  /** Key Transparency of the org head the client holds (`null`: not verified with KT). */
  readonly ktStatus: KtResult["ktStatus"] | null;
  /** `unlockGeneration` (increments on every lock). */
  readonly generation: number;
};

export type E2eeLockReason = "lock" | "signOut" | "authExpired" | "identityChanged" | "keyring" | "tab";

/** A decrypted envelope in the cache. `seen` is the sequence number at which it was first seen (provenance). */
type Entry = {
  fields: Readonly<Record<string, unknown>>;
  wkm: E2eeWkm;
  scope: string;
  epoch: number;
  table: string;
  docId: string;
  digest: Bytes;
  seen: number;
  gen: number;
  /** Result of the legacy proofs under the KT verification of sequence `ktSeq`. */
  legacy?: { ktSeq: number; value: "member" | "legacy-import" | "pending" };
  /** `onKeyMissing: "omit"`: no key for this envelope (never cached). */
  missing?: true;
  /** Opened with an OLDER generation's secrets (`historicalGenerations`): never `"member"`. */
  historical?: number;
};

/** Internal per-output record (`share` needs the envelope; `e2eeMeta` the badge). */
type Internal = { meta: E2eeMeta; ctx?: E2eeDocContext; envelope?: E2eeEnvelope };
const INTERNAL = new WeakMap<object, Internal>();

/** The E2EE badge of a document handed out by an `e2eeClient` (undefined for one of a table without `.e2ee()`). */
export const e2eeMeta = (doc: unknown): E2eeMeta | undefined => (typeof doc === "object" && doc !== null ? INTERNAL.get(doc)?.meta : undefined);

const CACHE_LABEL = "ember-e2ee:v1:client-cache";
/** `walk`'s answer for a document `verifyDecoded` dropped. */
const OMIT: unique symbol = Symbol("omit");
/** Deeper than any stored value (a cycle, or a hostile result built to overflow the stack). */
const MAX_WALK_DEPTH = 1024;
/** A document whose envelope (or whose "required" table) says that `fields` are encrypted never has one of them in clear (§2.2.1): nothing authenticates it. */
const noneInClear = (x: Record<string, unknown>, fields: readonly string[], bodies?: object): void => {
  // (`bodies`, beside an envelope: the reference to a sealed body, which `E2eeBlobs.merge` checks once it is open.)
  if (fields.some((f) => x[f] !== undefined && !has(bodies, f))) throw invalidEnvelope("shape");
};
const has = (o: object | undefined, k: string): boolean => !!o && Object.hasOwn(o, k);

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !(x instanceof Uint8Array) && !Array.isArray(x);

/** The scope key of `<kind>:<doc[field]>` (the server's `scopeKeyOf`): a string, a finite number (not -0) or a bigint. */
const scopeKeyOf = (x: unknown): string | undefined =>
  typeof x === "string" || typeof x === "bigint" ? String(x) : typeof x === "number" && Number.isFinite(x) && !Object.is(x, -0) ? String(x) : undefined;

/** Length-prefixed parts (4-byte big-endian length each): one encoding per tuple. */
function framed(parts: readonly Uint8Array[]): Bytes {
  const out: Uint8Array[] = [];
  for (const p of parts) {
    const n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, p.length);
    out.push(n, p);
  }
  return concat(...out);
}

/** The cache key: SHA-256 over the whole authenticated envelope and every AAD component. */
function cacheKey(doc: E2eeDocContext, e: E2eeEnvelope): string {
  const s = (x: string | undefined) => utf8(x ?? "");
  const files = (e.files ?? []).join("\u0000");
  return hex(sha256(framed([utf8(CACHE_LABEL), s(doc.shard), s(doc.table), s(doc.docId), s(e.scope), s(String(e.epoch)), s(e.wkm), s(files), s(e.gid === undefined ? "" : `+${e.gid}`), s(e.fv === undefined ? "" : `+${e.fv}`), e.wk, e.iv, e.ct, e.kc])));
}

/** Deep-freezes a decoded value (typed arrays are left as they are: they cannot be frozen). */
function freeze<T>(x: T): T {
  if (typeof x !== "object" || x === null || ArrayBuffer.isView(x)) return x;
  for (const v of Object.values(x)) freeze(v);
  return Object.freeze(x);
}
/** Zeroizes every `Uint8Array` of a decoded value (what can be cleared of a plaintext). */
function zeroBytes(x: unknown): void {
  if (x instanceof Uint8Array) x.fill(0);
  else if (typeof x === "object" && x !== null) for (const v of Object.values(x)) zeroBytes(v);
}

/**
 * FileIds in `value` at the positions `shape` gives (`v.file()`), for `_e2ee.files` (which stays in clear): the
 * server's `collectFiles` rules, with its `isStorageId` (an Ember `_storage_<ULID>` or a Convex id an import kept).
 * Only a storage id ever goes in clear: at a plain `v.file()` position anything else is refused (`E2eeInvalidInput
 * { id, format }`: `v.file()` only checks for a string, so text there would leak); inside a union a value that is
 * not a storage id belongs to another member and is skipped (a `v.union(v.file(), v.string())` holding text never
 * puts that text in clear). An id matched by several members counts once.
 */
function filesIn(shape: Shape, value: unknown, out: string[], inUnion = false): void {
  if (value === undefined || value === null) return;
  switch (shape.kind) {
    case "file":
      if (isStorageId(value)) out.push(value);
      else if (!inUnion) throw invalidInput("id", "format");
      return;
    case "object":
      if (isObj(value)) for (const [k, f] of Object.entries(shape.fields)) filesIn(f.shape, value[k], out, inUnion);
      return;
    case "array":
      if (Array.isArray(value)) for (const x of value) filesIn(shape.item, x, out, inUnion);
      return;
    case "record":
      if (isObj(value)) for (const x of Object.values(value)) filesIn(shape.value, x, out, inUnion);
      return;
    case "union": {
      const seen = new Map<string, number>();
      for (const m of shape.members) {
        const local: string[] = [];
        filesIn(m, value, local, true);
        const n = new Map<string, number>();
        for (const id of local) n.set(id, (n.get(id) ?? 0) + 1);
        for (const [id, k] of n) seen.set(id, Math.max(seen.get(id) ?? 0, k));
      }
      for (const [id, k] of seen) for (let i = 0; i < k; i++) out.push(id);
      return;
    }
    default:
      return;
  }
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/**
 * The last `(ms, µs)` slot handed out per clock (`E2eeClientOptions.now`; `Date.now` is shared by every client of the
 * page or process, an injected clock is its own): the ids of one clock strictly increase. The engine keys a row by
 * its creation microsecond (`_rowid`), so two ids of one table with the same ms and µs collide (`DocumentExists`),
 * whatever their random characters.
 */
const SLOTS = new WeakMap<object, { ms: number; us: number }>();
/** Times one call is sealed again under a fresh id after `DocumentExists` on an id this client generated (`retry`). */
const MAX_ID_RETRIES = 3;
/** Wire args sealed under an id this client generated → how many times that call was retried (`retry`); app args a `retry` built → the same count + 1. */
const TRIES = new WeakMap<object, number>();
/** App args a `retry` opened from a SEALED call: sealed again whatever the policy allows now (`seal` with `force`). */
const RESEAL = new WeakSet<object>();
/**
 * Wire args this client made, and app args opened from a sealed call (`unseal`) or built by a
 * `retry` → the session they were sealed (or opened) under. `seal` refuses such args under another identity (user,
 * org or chain generation: `E2eeLocked { cancelled }`): one org's fields are never sealed under another org's scope.
 * The same identity unlocked again after a `lock()` is not another one (the same org's keys, scope and shard).
 */
const ORIGIN = new WeakMap<object, Session>();
/**
 * What `reseal` and `resealFreshId` gave: the client queues these very objects (`ClientPlugin.ownsArgs`), not copies.
 * The marks above, and the replacement `@freecorps/ember-e2ee/offline` finds by its envelope, are of the object.
 */
const RESEALED = new WeakSet<object>();
const resealed = <T extends object>(args: T): T => (RESEALED.add(args), args);
const sameIdentity = (a: Session, b: Session) => a.userId === b.userId && a.orgId === b.orgId && a.chainGen === b.chainGen;

/**
 * `<prefix>_<ULID>` in the engine's id format (`makeIdMicros`), from a CSPRNG: the 48-bit millisecond, then the
 * microsecond within it (0–999: the engine refuses `insert(t, doc, { id })` with any other value there) in the first
 * two characters, then 14 random characters. A new millisecond starts at a random µs in 1–999 (µs 0 is where the
 * server's own ids of a new millisecond go): two clients writing to one table in the same millisecond collide ~1 in
 * 1,000 per pair, and the plugin retries such a refusal under a fresh id (`retry`). The same millisecond as the last
 * id (or one up to 1 s earlier: the clock stepped back) takes the next µs, and past 999 the next millisecond at a
 * random µs (a burst of more than ~1,000 writes in 1 ms runs a little ahead of the clock, within the engine's allowed
 * skew). A clock more than 1 s behind the last id (an NTP correction of a clock that ran ahead) starts again from the
 * clock: the ids never stay ahead of it (the engine refuses one more than 60 s in the future).
 */
function newDocId(prefix: string, clock: () => number): string {
  const r = randomBytes(16);
  let last = SLOTS.get(clock);
  if (!last) SLOTS.set(clock, (last = { ms: -1, us: -1 }));
  let ms = Math.max(0, Math.floor(clock()));
  const fresh = 1 + (((r[0]! << 8) | r[1]!) % 999);
  let us = fresh;
  if (ms <= last.ms && ms > last.ms - 1000) {
    ms = last.ms;
    us = last.us + 1;
    if (us > 999) {
      ms += 1;
      us = fresh;
    }
  }
  last.ms = ms;
  last.us = us;
  let t = ms;
  let ts = "";
  for (let i = 0; i < 10; i++) {
    ts = CROCKFORD[t % 32]! + ts;
    t = Math.floor(t / 32);
  }
  let rnd = CROCKFORD[us >> 5]! + CROCKFORD[us & 31]!;
  for (let i = 2; i < 16; i++) rnd += CROCKFORD[r[i]! & 31]!;
  return `${prefix}_${ts}${rnd}`;
}

/**
 * Who is unlocked. One object per identity `(userId, orgId, chainGen)`: a newer verification of the same org
 * (`setOrg`, `verifyOrg`) replaces `org` IN it, so in-flight decryptions and seals (which compare the session object)
 * survive it; only a lock or another identity makes a new one.
 */
type Session = { readonly userId: string; org: E2eeVerifiedOrg; readonly orgId: string; readonly chainGen: number };
type Kt = { org: E2eeVerifiedOrg; seq: number };
/** Per query of `manifest.queries`: the encrypted field names of its "required" tables, and every table it lists. */
type QueryTables = { req: ReadonlySet<string>; listed: ReadonlySet<string> };
/** One `decode`: its call, generation, the misses it started and the entries it used (hits and opened misses). */
type Walk = { call: ClientPluginCall; gen: number; misses: Map<string, Promise<Entry>> | null; got: Map<string, Entry>; q: QueryTables | null };

/** `maxKtAgeMs`' default: a Key Transparency head older than a day no longer makes `"member"`. */
export const DEFAULT_MAX_KT_AGE_MS = 24 * 3_600_000;

/**
 * One E2EE client per signed-in user (several `EmberClient`s may share it: `plugin` attaches to each). See the module
 * comment.
 */
export class E2eeClient {
  readonly keyring: E2eeKeyring;
  readonly plugin: ClientPlugin;
  /** The manifest it was built with (`_generated/e2ee.js`). */
  readonly manifest: E2eeClientManifest;
  /** `E2eeClientOptions.blobs`. */
  readonly blobs: E2eeBlobs | undefined;
  private readonly o: E2eeClientOptions;
  private readonly byPrefix = new Map<string, string>();
  private readonly hosts = new Set<ClientPluginHost>();
  private readonly listeners = new Set<() => void>();
  private readonly lockListeners = new Set<(reason: E2eeLockReason) => void>();
  private readonly unlockListeners = new Set<(u: E2eeUnlock) => void>();
  private session: Session | null = null;
  private gen = 0;
  private seq = 0;
  private kt: Kt | null = null;
  /** The sequence number of the verification (or `setOrg`) that installed `session.org`: an older one never replaces it. */
  private orgSeq = 0;
  /** Decodes everything again when the KT head ages past `maxKtAgeMs`. */
  private ktTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly maxCache: number;
  private readonly maxKtAge: number;
  /** Per query (`manifest.queries`): see `QueryTables`. */
  private readonly queries = new Map<string, QueryTables>();
  private readonly cache = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Entry>>();
  /** Output documents by wire document: the same object while nothing it shows changed (React re-renders less). */
  private memo = new WeakMap<object, { key: string; out: Record<string, unknown>; rev: number; clear: unknown[] }>();
  /** Bumped when provenance inputs change (a KT verification, a proof): memoized outputs are rebuilt. */
  private rev = 0;
  private clearing = false;
  private state: E2eeClientState;
  private readonly verify: ((d: E2eeDecodedDoc) => boolean | void) | undefined;
  private readonly extras: ((d: E2eeSealContext) => Record<string, unknown> | undefined) | undefined;

  constructor(options: E2eeClientOptions) {
    if (typeof options !== "object" || options === null || typeof options.manifest !== "object" || options.manifest === null) throw invalidInput("manifest", "type");
    this.o = options;
    this.manifest = options.manifest;
    const blobs = (this.blobs = options.blobs);
    const max = options.cacheMaxEntries ?? 10_000;
    if (!Number.isSafeInteger(max) || max < 0) throw invalidInput("length", "range");
    this.maxCache = max;
    const age = options.maxKtAgeMs ?? DEFAULT_MAX_KT_AGE_MS;
    if (typeof age !== "number" || Number.isNaN(age) || age < 0) throw invalidInput("length", "range");
    this.maxKtAge = age;
    this.keyring = options.keyring ?? new E2eeKeyring();
    const tables = options.manifest.tables ?? {};
    for (const [name, t] of Object.entries(tables)) {
      if (typeof t?.prefix !== "string" || !Array.isArray(t.wkms) || t.wkms.length === 0 || !Array.isArray(t.fields)) throw invalidInput("manifest", "format");
      if (t.bodies && !blobs) throw invalidInput("manifest", "mismatch");
      this.byPrefix.set(t.prefix, name);
    }
    for (const [fn, names] of Object.entries(options.manifest.queries ?? {})) {
      if (!Array.isArray(names)) throw invalidInput("manifest", "format");
      const req = new Set<string>();
      for (const n of names) if (tables[n]?.mode === "required") for (const f of tables[n]!.fields) req.add(f);
      if (req.size) this.queries.set(fn, { req, listed: new Set(names) });
    }
    // Blind indexes of the manifest: computed on seal, checked on decode, before the app's own hooks.
    const bi = blindIndexHooks(options.manifest, this);
    const appVerify = options.verifyDecoded;
    const appExtras = options.sealExtras;
    this.verify = bi && appVerify ? (d) => bi.verifyDecoded(d) !== false && appVerify(d) !== false : (bi?.verifyDecoded ?? appVerify);
    this.extras = bi && appExtras ? (d) => ({ ...bi.sealExtras(d), ...appExtras(d) }) : (bi?.sealExtras ?? appExtras);
    this.state = this.buildState();
    // Whoever clears the keyring (the app, `clearKeysOnIdentityChange`, another tab) locks this client too.
    this.keyring.onClear(() => {
      if (!this.clearing) this.lock("keyring");
    });
    const self = this;
    this.plugin = {
      name: "e2ee",
      attach: (host) => void this.hosts.add(host),
      // The key of a body leaves in no call's clear args.
      ...(blobs && { queryArgs: blobs.outgoing, actionArgs: blobs.outgoing }),
      mutationArgs: (args, call) => self.seal(args, call),
      ownsArgs: (args) => RESEALED.has(args),
      restoredArgs: (wire, call) => self.restored(wire, call),
      refused: (m) => void self.refused.add(Object(m.args._e2ee)),
      retry: (m, e) => self.retry(m, e),
      result: (value, call) => self.decode(value, call),
      session: (e: ClientSessionEvent, host?: ClientPluginHost) => {
        // A closed client is not refreshed again (nor kept alive by this client).
        if (e === "close") {
          if (host) this.hosts.delete(host);
        } else self.lock(e);
      },
    };
  }

  // ------------------------------------------------------------------------------------------ state

  get locked(): boolean {
    return this.session === null;
  }

  /** `unlockGeneration`. */
  get generation(): number {
    return this.gen;
  }

  getState = (): E2eeClientState => this.state;

  /** Called on every change of `getState()` (lock, unlock, org). Returns the unsubscribe function. */
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  /** @internal The envelopes of this session's calls that the server refused: they were not written (`/offline`). */
  readonly refused = new WeakSet<object>();
  /** @internal By the envelope of args given back by `reseal` (another plugin may have copied the args): throws when they are not to be sent after all, in the turn in which they would be. */
  readonly gates = new WeakMap<object, () => undefined>();

  /** Called on every lock, with why (`multiTab` broadcasts it). */
  onLock(cb: (reason: E2eeLockReason) => void): () => void {
    this.lockListeners.add(cb);
    return () => this.lockListeners.delete(cb);
  }

  /** Called on every unlock (`multiTab` tells the other tabs). */
  onUnlock(cb: (u: E2eeUnlock) => void): () => void {
    this.unlockListeners.add(cb);
    return () => this.unlockListeners.delete(cb);
  }

  private buildState(): E2eeClientState {
    const s = this.session;
    return Object.freeze({
      locked: !s,
      userId: s?.userId ?? null,
      orgId: s?.orgId ?? null,
      chainGen: s?.chainGen ?? null,
      policy: s ? s.org.effectivePolicy : null,
      status: s ? s.org.status : null,
      policyChange: s?.org.policyChange ?? null,
      ktStatus: s?.org.ktStatus ?? null,
      generation: this.gen,
    });
  }

  private emit(): void {
    this.state = this.buildState();
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch {
        // A listener's failure never stops the others.
      }
    }
  }

  private refresh(lock: boolean): void {
    for (const h of [...this.hosts]) h.refresh(lock);
  }

  /**
   * Unlocks with the keys now in `keyring` for `userId` in the verified `org`. Every value shown is decoded again.
   * Another identity (user, org or generation) than an unlocked one purges first (`unlockGeneration` + 1, cache
   * gone, `onLock` listeners told with `"identityChanged"`, so `syncE2eeQueryCache` purges TanStack; the keyring is
   * the caller's). A Key Transparency result passed here is NOT a point of completeness for
   * provenance (when it was fetched is unknown here): only `verifyOrg` makes one.
   */
  unlock(u: E2eeUnlock): void {
    const org = u?.org;
    if (typeof u?.userId !== "string" || !u.userId || typeof org?.state?.orgId !== "string") throw invalidInput("session", "type");
    const was = this.session;
    if (was && was.userId === u.userId && was.orgId === org.state.orgId && was.chainGen === org.state.chainGen) was.org = org;
    else {
      if (was) {
        this.purge();
        // What holds the old identity's plaintext outside this client (the TanStack cache) is purged too.
        this.session = null;
        this.notifyLock("identityChanged");
      }
      this.session = { userId: u.userId, org, orgId: org.state.orgId, chainGen: org.state.chainGen };
    }
    this.orgSeq = ++this.seq;
    this.setKt(null);
    this.rev++;
    this.emit();
    this.refresh(false);
    for (const cb of [...this.unlockListeners]) {
      try {
        cb({ userId: u.userId, org });
      } catch {
        // ignore
      }
    }
  }

  /**
   * The org's newer verification (a new head, a confirmed policy change, a Key Transparency result). The same org and
   * generation as the unlocked one (`E2eePolicyRefused { org }` otherwise: lock first). Anti-downgrade: a verification
   * whose enforced policy lets a module be written in clear that the current one encrypts is refused (`downgrade`)
   * unless `confirmed` (the user confirmed that change: `acceptPolicyChange`).
   */
  setOrg(org: E2eeVerifiedOrg, o: { confirmed?: boolean } = {}): void {
    this.installOrg(org, o, ++this.seq);
  }

  /** `setOrg` of a verification numbered `seq`: refused like `setOrg`; false (nothing changed) when a later one is in. */
  private installOrg(org: E2eeVerifiedOrg, o: { confirmed?: boolean }, seq: number): boolean {
    const s = this.session;
    if (!s) throw locked("locked");
    if (org?.state?.orgId !== s.orgId || org.state.chainGen !== s.chainGen) throw policyRefused("org");
    // Obsolete (a later verification, or `setOrg`, is in): nothing to compare it against, it changes nothing.
    if (seq < this.orgSeq) return false;
    if (!o.confirmed && weakens(s.org.effectivePolicy, org.effectivePolicy)) throw policyRefused("downgrade");
    this.orgSeq = seq;
    // In place: what is in flight for this session goes on (see `Session`).
    s.org = org;
    this.emit();
    return true;
  }

  /**
   * Re-verifies the org with Key Transparency: `verify` fetches the chain and the proof bundle AFTER this call starts
   * (the point of completeness: documents seen before it can be classified `"member"` with its result, never those
   * seen after). Then `setOrg` and every shown document is decoded again (its provenance computed again).
   * Verifications are ordered by when they STARTED: one that completes after a later one (or a `setOrg`) was installed
   * changes nothing and resolves with the org the client enforces.
   */
  async verifyOrg(verify: () => Promise<E2eeVerifiedOrg>, o: { confirmed?: boolean } = {}): Promise<E2eeVerifiedOrg> {
    const seq = ++this.seq;
    const gen = this.gen;
    const org = await verify();
    // ---- synchronous section: the checks and the install.
    if (gen !== this.gen || !this.session) throw locked("cancelled");
    if (!this.installOrg(org, o, seq)) return this.session.org;
    if (org.ktStatus !== undefined) this.setKt({ org, seq });
    this.rev++;
    this.refresh(false);
    return org;
  }

  /** The KT verification provenance uses, and the timer that decodes again when it ages past `maxKtAgeMs`. */
  private setKt(kt: Kt | null): void {
    this.kt = kt;
    clearTimeout(this.ktTimer);
    this.ktTimer = undefined;
    const ts = kt?.org.timestamp;
    if (!kt || kt.org.ktStatus !== "verified" || typeof ts !== "number" || !Number.isFinite(this.maxKtAge)) return;
    const left = ts + this.maxKtAge - (this.o.now ?? Date.now)();
    if (left < 0) return;
    const t = setTimeout(
      () => {
        if (this.kt !== kt) return;
        // Ended early (a delay capped at 2^31-1 ms): armed again for the rest.
        if ((this.o.now ?? Date.now)() <= ts + this.maxKtAge) return this.setKt(kt);
        this.ktTimer = undefined;
        this.rev++;
        this.refresh(false);
      },
      Math.min(left + 1, 2 ** 31 - 1),
    );
    (t as { unref?: () => void }).unref?.();
    this.ktTimer = t;
  }

  /**
   * Locks: `unlockGeneration` + 1, every key zeroized (`keyring.clear()`), the decryption cache purged (its plaintext
   * bytes zeroized), in-flight decryptions dropped, every shown value decoded again (now an `E2eeLocked` error), and
   * the plaintext args of pending mutations' optimistic updates dropped. Idempotent.
   */
  lock(reason: E2eeLockReason = "lock"): void {
    const was = this.session !== null;
    this.purge();
    this.session = null;
    this.setKt(null);
    this.clearing = true;
    try {
      this.keyring.clear();
    } finally {
      this.clearing = false;
    }
    this.emit();
    this.refresh(true);
    if (!was && reason !== "lock") return;
    this.notifyLock(reason);
  }

  private notifyLock(reason: E2eeLockReason): void {
    for (const cb of [...this.lockListeners]) {
      try {
        cb(reason);
      } catch {
        // ignore
      }
    }
  }

  /** `unlockGeneration` + 1, the cache purged (its plaintext bytes zeroized), in-flight decryptions dropped. */
  private purge(): void {
    this.gen++;
    for (const e of this.cache.values()) zeroBytes(e.fields);
    this.cache.clear();
    this.blobs?.lock();
    this.inflight.clear();
    this.memo = new WeakMap();
  }

  // ------------------------------------------------------------------------------------------ reading

  private table(doc: Record<string, unknown>): { name: string; t: E2eeClientTable } | undefined {
    const id = doc._id;
    if (typeof id !== "string") return undefined;
    const at = id.lastIndexOf("_");
    if (at <= 0) return undefined;
    const name = this.byPrefix.get(id.slice(0, at));
    const t = name === undefined ? undefined : this.o.manifest.tables[name];
    return t && name !== undefined ? { name, t } : undefined;
  }

  /** The scope a document of `t` must be sealed under, from the session and the document (never the envelope). */
  private expectedScope(t: E2eeClientTable, doc: Record<string, unknown>, s: Session): string | undefined {
    const sc = t.scope;
    if (sc === "org") return s.org.state.orgScope;
    if (sc === "user") return `user:${s.userId}`;
    const k = scopeKeyOf(doc[sc.field]);
    return k === undefined ? undefined : `${sc.kind}:${k}`;
  }

  /**
   * The plugin's `result`: the value with every encrypted document opened (synchronously when every one is a cache
   * hit, else a promise). Values without encrypted documents come back as they are. For a mutation's or an action's
   * result, a lock is `E2eeLocked { reason: "result" }` (the write happened; its value cannot be shown).
   */
  decode(value: unknown, call: ClientPluginCall): unknown {
    const w: Walk = { call, gen: this.gen, misses: new Map(), got: new Map(), q: this.queries.get(call.fn) ?? null };
    const misses = w.misses!;
    let first: unknown;
    try {
      first = this.walk(value, w);
    } catch (e) {
      // Opens already started have no consumer now: theirs is this error.
      for (const p of misses.values()) p.catch(() => {});
      throw this.lockedFor(call, e);
    }
    if (!misses.size) return first === OMIT ? null : first;
    const keys = [...misses.keys()];
    return Promise.all(misses.values()).then(
      (entries) => {
        // Synchronous from here: the generation check and the hand-over of plaintext, no await in between.
        if (w.gen !== this.gen || !this.session) throw this.lockedFor(call, locked("cancelled"));
        // The second pass uses the entries the first one found (a hit evicted since by these misses included).
        keys.forEach((k, i) => w.got.set(k, entries[i]!));
        w.misses = null;
        try {
          const out = this.walk(value, w);
          return out === OMIT ? null : out;
        } catch (e) {
          throw this.lockedFor(call, e);
        }
      },
      (e: unknown) => {
        throw this.lockedFor(call, e);
      },
    );
  }

  /** A lock while decoding the result of a write: `E2eeLocked { reason: "result" }` (the write itself happened). */
  private lockedFor(call: ClientPluginCall, e: unknown): unknown {
    return call.kind !== "query" && isOwnErrorCode(e, "E2eeLocked") ? locked("result") : e;
  }

  private walk(x: unknown, w: Walk, d = 0): unknown {
    // A cycle or a nesting no stored value reaches: a typed refusal, not a stack overflow.
    if (d > MAX_WALK_DEPTH) throw invalidEnvelope("shape");
    if (Array.isArray(x)) {
      let out: unknown[] | null = null;
      for (let i = 0; i < x.length; i++) {
        const v = this.walk(x[i], w, d + 1);
        // A dropped document leaves its array.
        if (v === OMIT) out ??= x.slice(0, i);
        else if (out) out.push(v);
        else if (v !== x[i]) (out = x.slice(0, i)).push(v);
      }
      return out ?? x;
    }
    if (!isObj(x)) return x;
    const t = this.table(x);
    const sealed = x._e2ee !== undefined && x._e2ee !== null;
    // Its own checks first (and, sealed, its lookup: a hit or a miss to open).
    const hit = sealed && t ? this.doc(x, t.name, t.t, w) : undefined;
    if (!sealed && t) {
      // A "required" table never holds an encrypted field in clear: such a document is the server's forgery.
      if (t.t.mode === "required") noneInClear(x, t.t.fields);
      if (!INTERNAL.has(x)) INTERNAL.set(x, { meta: Object.freeze({ encrypted: false, mode: "plaintext", table: t.name, verified: false }) });
      if (this.verify && this.verifyPlain(x, t.name, t.t) === false) return OMIT;
    }
    // A query that returns documents of a "required" table: ANY object of its result (a sealed document's clear
    // fields too) carrying one of their encrypted field names in clear is a forgery too (an `_id` changed, removed or
    // borrowed from another `.e2ee()` table). The one exemption: a document in clear of an "optional" table that this
    // query lists may carry its own encrypted fields in clear.
    // `_e2ee` is skipped only as an envelope: opened above (a table of the manifest) or valid (another table's, shown
    // as it is). Anything else under that key is clear data like the rest.
    const env = hit !== undefined || (sealed && isE2eeEnvelope(x._e2ee));
    const bodies = hit && t?.t.bodies;
    const q = w.q;
    if (q) {
      const own = !sealed && t?.t.mode === "optional" && q.listed.has(t.name) ? t.t.fields : undefined;
      if (Object.keys(x).some((k) => q.req.has(k) && x[k] !== undefined && !own?.includes(k) && !has(bodies, k))) throw invalidEnvelope("shape");
    }
    // Every clear field, walked the same way (a sealed document nested in one is opened, a forged one refused).
    const clear: unknown[] = [];
    let changed = false;
    for (const k of Object.keys(x)) {
      if (env && k === "_e2ee") continue;
      const v = has(bodies, k) ? x[k] : this.walk(x[k], w, d + 1);
      if (v !== x[k]) changed = true;
      clear.push(k, v === OMIT ? null : v);
    }
    if (hit) {
      // A miss anywhere in this pass: its value is never handed out (the second pass builds it).
      if (!hit.e || w.misses?.size) return x;
      return this.output(x, hit.e, hit.key, hit.ctx, hit.env, clear, bodies);
    }
    if (!changed) return x;
    const out = ownObject(clear);
    if (env) out._e2ee = x._e2ee;
    // A document in clear keeps its badge in the copy.
    const meta = INTERNAL.get(x);
    if (meta) INTERNAL.set(out, meta);
    return out;
  }

  /**
   * One encrypted document's checks and lookup: from the cache or this decode (after the same expectations), else a
   * miss to open (`e` undefined).
   */
  private doc(x: Record<string, unknown>, table: string, t: E2eeClientTable, w: Walk): { e?: Entry; key: string; ctx: E2eeDocContext; env: E2eeEnvelope } {
    const s = this.session;
    const gen = w.gen;
    if (!s || gen !== this.gen) throw locked(gen !== this.gen ? "cancelled" : "locked");
    const env = parseEnvelope(x._e2ee);
    noneInClear(x, t.fields, t.bodies);
    const docId = x._id as string;
    const ctx: E2eeDocContext = { shard: w.call.shard, table, docId };
    const scope = this.expectedScope(t, x, s);
    // The expectations, checked BEFORE any lookup: a hit is never a way around them.
    if (scope === undefined || env.scope !== scope) throw invalidEnvelope("scope");
    if (!t.wkms.includes(env.wkm)) throw invalidEnvelope("wkm");
    const key = cacheKey(ctx, env);
    let e = w.got.get(key) ?? this.cache.get(key);
    if (e && e.gen !== gen) e = undefined;
    if (!e) {
      if (!w.misses) throw locked("cancelled");
      if (!w.misses.has(key)) {
        let p = this.open(key, ctx, env, scope, t.wkms, gen, s);
        if (this.o.onKeyMissing === "omit") {
          p = p.catch((err: unknown) => {
            if (!isOwnErrorCode(err, "E2eeKeyMissing")) throw err;
            return { fields: {}, wkm: env.wkm, scope: env.scope, epoch: env.epoch, table, docId, digest: new Uint8Array(32), seen: 0, gen, missing: true } satisfies Entry;
          });
        }
        w.misses.set(key, p);
      }
      return { key, ctx, env };
    }
    // Kept for this decode's second pass (a miss opened meanwhile may evict it from the LRU).
    if (w.misses) w.got.set(key, e);
    // LRU: a hit moves to the end.
    if (this.cache.get(key) === e) {
      this.cache.delete(key);
      this.cache.set(key, e);
    }
    return { e, key, ctx, env };
  }

  /** Opens a missed envelope; the generation check and the cache write are one synchronous section. */
  private open(key: string, ctx: E2eeDocContext, env: E2eeEnvelope, scope: string, wkms: readonly E2eeWkm[], gen: number, s: Session): Promise<Entry> {
    const running = this.inflight.get(key);
    if (running) return running;
    const seen = ++this.seq;
    const p = this.openAnyGeneration(ctx, env, scope, wkms, s).then(
      ({ opened, historical }) => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
        // ---- synchronous section: no await from the check to the write.
        if (gen !== this.gen || this.session !== s) {
          zeroBytes(opened.fields);
          throw locked("cancelled");
        }
        const fields = freeze(opened.fields);
        const e: Entry = { fields, wkm: opened.wkm, scope: opened.scope, epoch: opened.epoch, table: ctx.table, docId: ctx.docId, digest: legacyImportDigest(env), seen, gen, ...(historical !== undefined ? { historical } : {}) };
        this.put(key, e);
        return e;
      },
      (err: unknown) => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
        if (gen !== this.gen) throw locked("cancelled");
        throw err;
      },
    );
    this.inflight.set(key, p);
    return p;
  }

  /**
   * Opens with the verified generation's keys; with `historicalGenerations`, a missing key or a failed authentication
   * is tried again with each older generation held (newest first). If none opens, the first authentication failure
   * takes precedence over a missing key.
   */
  private async openAnyGeneration(ctx: E2eeDocContext, env: E2eeEnvelope, scope: string, wkms: readonly E2eeWkm[], s: Session): Promise<{ opened: Awaited<ReturnType<typeof openEnvelope>>; historical?: number }> {
    const at = (chainGen: number) => openEnvelope({ doc: ctx, envelope: env, key: this.keyring.resolver({ orgId: s.orgId, chainGen }), expect: { scope, wkm: wkms }, ...(this.o.provider ? { provider: this.o.provider } : {}) });
    try {
      return { opened: await at(s.chainGen) };
    } catch (first) {
      if (this.o.historicalGenerations !== true || !(isOwnErrorCode(first, "E2eeKeyMissing") || isOwnErrorCode(first, "E2eeDecryptFailed"))) throw first;
      let authenticationFailure = isOwnErrorCode(first, "E2eeDecryptFailed") ? first : undefined;
      for (const g of this.keyring.generations(s.orgId)) {
        if (g >= s.chainGen) continue;
        try {
          return { opened: await at(g), historical: g };
        } catch (x) {
          if (isOwnErrorCode(x, "E2eeDecryptFailed")) authenticationFailure ??= x;
          else if (!isOwnErrorCode(x, "E2eeKeyMissing")) throw x;
        }
      }
      throw authenticationFailure ?? first;
    }
  }

  private put(key: string, e: Entry): void {
    this.cache.delete(key);
    this.cache.set(key, e);
    const max = this.maxCache;
    while (this.cache.size > max) {
      const oldest = this.cache.keys().next().value!;
      this.cache.delete(oldest);
    }
  }

  /**
   * `{ ...doc without _e2ee, ...fields }` with its meta (the same object while nothing it shows changed). `clear`:
   * the document's clear fields as walked (key, value, key, value…).
   */
  private output(x: Record<string, unknown>, e: Entry, key: string, ctx: E2eeDocContext, env: E2eeEnvelope, clear: unknown[], bodies: E2eeClientTable["bodies"]): Record<string, unknown> | typeof OMIT {
    const m = this.memo.get(x);
    // A memoized "member" is reused only while its KT head is still fresh.
    if (m && m.key === key && m.rev === this.rev && m.clear.length === clear.length && m.clear.every((v, i) => v === clear[i]) && (!INTERNAL.get(m.out)?.meta.verified || this.ktFresh())) return m.out;
    const rest = ownObject(clear);
    if (e.missing) {
      for (const k in bodies) delete rest[k];
      // `onKeyMissing: "omit"`: the document without its encrypted fields, not verified.
      INTERNAL.set(rest, { meta: Object.freeze({ encrypted: true, mode: env.wkm === "scope-aes-gcm" ? "e2ee" : "zero-access", table: e.table, scope: env.scope, epoch: env.epoch, wkm: env.wkm, verified: false }) });
      return rest;
    }
    // Checked under the generation that opened it: a historical document's `_bi_*` were derived from that generation's keys.
    const chainGen = e.historical ?? this.session?.chainGen;
    if (this.verify && this.verify({ table: e.table, doc: rest, fields: e.fields, encrypted: true, scope: e.scope, epoch: e.epoch, ...(chainGen !== undefined ? { chainGen } : {}), currentEpoch: (sc) => this.scopeEpoch(sc), scopeKey: this.scopeKeyOf(chainGen) }) === false) return OMIT;
    const out = { ...rest, ...e.fields };
    if (bodies) this.blobs!.merge(out, x, e.fields, env.bodies, bodies, { ...e, chainGen: chainGen! });
    const provenance = this.provenance(e);
    INTERNAL.set(out, {
      meta: Object.freeze({ encrypted: true, mode: e.wkm === "scope-aes-gcm" ? "e2ee" : "zero-access", table: e.table, scope: e.scope, epoch: e.epoch, wkm: e.wkm, provenance, verified: provenance === "member" }),
      ctx,
      envelope: env,
    });
    this.memo.set(x, { key, out, rev: this.rev, clear });
    return out;
  }

  /** `verifyDecoded` of a document in clear of an `.e2ee()` table (its scope from the session and the document). */
  private verifyPlain(x: Record<string, unknown>, table: string, t: E2eeClientTable): boolean | void {
    const s = this.session;
    const scope = s ? this.expectedScope(t, x, s) : undefined;
    return this.verify!({ table, doc: x, fields: x, encrypted: false, ...(scope !== undefined ? { scope } : {}), currentEpoch: (sc) => this.scopeEpoch(sc), scopeKey: this.scopeKeyOf() });
  }

  /** `e2eeMeta(doc)` (for the entries that do not import this module: `/blind-index`). */
  meta(doc: unknown): E2eeMeta | undefined {
    return e2eeMeta(doc);
  }

  /** The unlocked org's scope (`org:<orgId>` as its chain names it), or undefined while locked. */
  orgScope(): string | undefined {
    return this.session?.org.state.orgScope;
  }

  /** The current epoch of `scope` in the verified org (undefined while locked, or for a scope the chain does not hold). */
  scopeEpoch(scope: string): number | undefined {
    return this.session?.org.state.scopes.get(scope)?.epoch;
  }

  /** Copies of the unlocked session's Scope Keys (none while locked), of generation `chainGen` (default: the session's). */
  private scopeKeyOf(chainGen?: number): E2eeScopeKeyOf {
    const s = this.session;
    return (scope, epoch) => (s && s === this.session ? this.keyring.scopeKey({ orgId: s.orgId, chainGen: chainGen ?? s.chainGen, scope, epoch }) : undefined);
  }

  /** §3.2: `"member"` only with every proof (see the module comment); fail-closed otherwise. */
  private provenance(e: Entry): E2eeProvenance {
    if (e.wkm !== "scope-aes-gcm") return "zero-access";
    // An older generation's key (read history after a reset): never "member".
    if (e.historical !== undefined) return "legacy-import";
    const kt = this.kt;
    const s = this.session;
    if (!kt || !s || kt.seq <= e.seen || kt.org.ktStatus !== "verified" || !kt.org.entry) return "legacy-import";
    const org = kt.org;
    if (org.state.orgId !== s.orgId || org.state.chainGen !== s.chainGen) return "legacy-import";
    if (!this.ktFresh()) return "legacy-import";
    const imports = org.state.legacyImports.filter((i) => i.table === e.table && i.scope === e.scope);
    if (imports.some((i) => !ktCovers({ ktStatus: org.ktStatus!, entry: org.entry! }, { chainGen: org.state.chainGen, seq: i.seq }))) return "legacy-import";
    if (!imports.length) return "member";
    const done = e.legacy;
    if (done && done.ktSeq === kt.seq) return done.value === "member" ? "member" : "legacy-import";
    this.checkProofs(e, kt, imports);
    return "legacy-import";
  }

  /** The KT head provenance uses is within `maxKtAgeMs` (of its STH's time). */
  private ktFresh(): boolean {
    const ts = this.kt?.org.timestamp;
    if (!Number.isFinite(this.maxKtAge)) return true;
    return typeof ts === "number" && (this.o.now ?? Date.now)() - ts <= this.maxKtAge;
  }

  /** Asks the server's proofs for `e` against `imports` (once per KT verification), then re-renders. */
  private checkProofs(e: Entry, kt: Kt, imports: readonly LegacyImport[]): void {
    const ask = this.o.legacyProofs;
    e.legacy = { ktSeq: kt.seq, value: ask ? "pending" : "legacy-import" };
    if (!ask) return;
    const gen = this.gen;
    // The imports the server deferred (its per-call budget, `LEGACY_PROOF_LATER`) are asked for again.
    void collectLegacyProofs(imports, (sub) => ask({ orgId: kt.org.state.orgId, table: e.table, scope: e.scope, docId: e.docId, digest: copy(e.digest), imports: sub }))
      .then((proofs) => {
        if (gen !== this.gen || this.kt !== kt) return;
        const pair = { docId: e.docId, digest: e.digest };
        const absent = !!proofs && proofs.length === imports.length && imports.every((imp, i) => checkLegacyImport(imp.root, pair, proofs[i] as LegacyImportProof) === "absent");
        e.legacy = { ktSeq: kt.seq, value: absent ? "member" : "legacy-import" };
        if (absent) {
          this.rev++;
          this.refresh(false);
        }
      })
      .catch(() => {
        if (gen === this.gen && this.kt === kt) e.legacy = { ktSeq: kt.seq, value: "legacy-import" };
      });
  }

  // ------------------------------------------------------------------------------------------ writing

  private restored(wire: Record<string, unknown>, call: ClientPluginCall): Record<string, unknown> | undefined {
    // A restored E2EE mutation has only its sealed args: its optimistic update does not run (it would see ciphertext).
    return this.o.manifest.functions[call.fn] && wire._e2ee !== undefined ? undefined : wire;
  }

  /** The plugin's `mutationArgs` (see the module comment). */
  seal(args: Record<string, unknown>, call: ClientPluginCall, force = false): ClientPluginMutation {
    const f = this.o.manifest.functions[call.fn];
    // In clear only what has no body's key in it (without `blobs` there are none).
    const inClear = (x: Record<string, unknown>) => (this.blobs?.outgoing(x), x);
    // Not an E2EE mutation.
    if (!f) return { wireArgs: inClear(args) };
    const t = this.o.manifest.tables[f.table];
    if (!t) throw invalidInput("manifest", "mismatch");
    if (Object.hasOwn(args, "_e2ee")) {
      // Sealed by the app itself: only a valid envelope with nothing of it in clear beside it (never plaintext out).
      if (!isE2eeEnvelope(args._e2ee) || !this.sealedOnly(args, f.fields, t)) throw invalidInput("envelope", "format");
      return { wireArgs: inClear(args), confirm: this.gates.get(args._e2ee)! };
    }
    const s = this.session;
    if (!s) throw locked("locked");
    const from = ORIGIN.get(args);
    if (from && !sameIdentity(from, s)) throw locked("cancelled");
    // The document id the envelope binds: the app's, or a new one (the optimistic update sees it too).
    const plain = { ...args };
    let docId = f.id === undefined ? undefined : args[f.id];
    // Generated here (none given): `retry` may seal the call again under a fresh id (`tries`: how many times so far).
    let tries: number | undefined;
    if (f.id !== undefined && docId === undefined) {
      plain[f.id] = docId = newDocId(t.prefix, this.o.now ?? Date.now);
      tries = TRIES.get(args) ?? 0;
    }
    const mine = (w: Record<string, unknown>) => (ORIGIN.set(w, s), tries === undefined || TRIES.set(w, tries), w);
    // (`force`: `reseal`, or a `retry` of a sealed call, never turns a sealed call into one in clear, whatever the
    // policy allows now.)
    if (!force && !RESEAL.has(args) && t.mode === "optional" && plaintextAllowed(s.org, (this.o.moduleOf ?? ((x: string) => x))(f.table))) return { wireArgs: mine(inClear(plain)), optimisticArgs: plain };
    if (f.id === undefined) throw invalidInput("id", "type");
    // This plugin seals with the scope key: a zero-access-only table is written by the app (`sealToPublicKey`).
    if (!t.wkms.includes("scope-aes-gcm")) throw invalidInput("mode", "mismatch");
    if (typeof docId !== "string" || this.table({ _id: docId })?.name !== f.table) throw invalidInput("id", "format");
    const scope = this.expectedScope(t, plain, s);
    if (scope === undefined) throw invalidInput("scope", "type");
    const epochNow = () => s.org.state.scopes.get(scope)?.epoch ?? 0;
    const taken = t.bodies && this.blobs!.take(plain, f.fields, t.bodies, { chainGen: s.chainGen, scope, epoch: epochNow(), wkm: "scope-aes-gcm" }, this.o.provider);
    const fields: Record<string, unknown> = {};
    const wire: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(taken?.rest ?? plain)) {
      if (f.fields.includes(k)) {
        if (v !== undefined) fields[k] = v;
      } else wire[k] = v;
    }
    inClear(wire);
    // ONE snapshot, the canonical copy of what an open returns: its files go in `_e2ee.files`, every attempt seals it
    // and it is the cache entry of the writer's own envelope (the app changing its args meanwhile changes none).
    const canonical = encodeJsonStable(fields);
    const opened = freeze(decodeJson(canonical) as Record<string, unknown>);
    const files: string[] = [];
    for (const [k, shape] of Object.entries(t.files ?? {})) filesIn(shape, opened[k], files);
    const ctx: E2eeDocContext = { shard: call.shard, table: f.table, docId };
    const gen = this.gen;
    const missing = () => fail("E2eeKeyMissing", { scope, epoch: epochNow(), wkm: "scope-aes-gcm" });
    // Last: between taking the seal key and the attempt that zeroizes it only the first extras run (zeroized on a throw).
    const first = this.keyring.sealKey(s.org, scope);
    if (!first) throw missing();
    // Per attempt (a re-seal under a new epoch computes them again), with a copy of its own of the fields (its bytes
    // are not frozen): the snapshot stays private to the seal and the cache. The first attempt's now, so a throw
    // rejects the call before anything is queued (the seal key zeroized first).
    const extrasFor = (epoch: number) => this.extras?.({ table: f.table, fields: decodeJson(canonical) as Record<string, unknown>, scope, epoch, scopeKey: this.scopeKeyOf(), keyring: this.keyring, org: s.org });
    let firstExtras: Record<string, unknown> | undefined;
    try {
      firstExtras = extrasFor(first.epoch);
    } catch (e) {
      zeroize((first.key as { scopeKey: Uint8Array }).scopeKey);
      throw e;
    }
    const seen = ++this.seq;
    const id = docId;
    const sealOnce = async (sk: { epoch: number; key: E2eeSealKey }): Promise<Record<string, unknown> | null> => {
      try {
        const extras = sk === first ? firstExtras : extrasFor(sk.epoch);
        const b = await taken?.ready;
        const all = b ? freeze({ ...opened, ...b.fields }) : opened;
        const env = await sealEnvelope({ doc: ctx, scope, epoch: sk.epoch, key: sk.key, fields: all, files, ...(b?.ids && { bodies: b.ids }), ...(this.o.provider ? { provider: this.o.provider } : {}) });
        // ---- synchronous section: a lock while sealing drops the call (nothing is sent nor cached); a verification
        // that rotated the scope meanwhile (a member removed) sends nothing under the old epoch: sealed again.
        if (gen !== this.gen || this.session !== s) throw locked("cancelled");
        if (s.org.state.scopes.get(scope)?.epoch !== sk.epoch) return null;
        this.put(cacheKey(ctx, env), { fields: all, wkm: env.wkm, scope, epoch: sk.epoch, table: f.table, docId: id, digest: legacyImportDigest(env), seen, gen });
        return mine({ ...wire, ...extras, ...b?.wire, _e2ee: env });
      } finally {
        zeroize((sk.key as { scopeKey: Uint8Array }).scopeKey);
      }
    };
    let sk: { epoch: number; key: E2eeSealKey } | undefined = first;
    // Bounded (every attempt, `confirm`'s included): a scope rotating on every attempt fails instead of sealing forever.
    let budget = 5;
    const sealNow = async (): Promise<Record<string, unknown>> => {
      for (;;) {
        const k = sk ?? this.keyring.sealKey(s.org, scope);
        sk = undefined;
        if (!k) throw missing();
        if (budget-- <= 0) {
          zeroize((k.key as { scopeKey: Uint8Array }).scopeKey);
          throw missing();
        }
        const out = await sealOnce(k);
        if (out) return out;
      }
    };
    // When its turn comes in the client's queue (after the mutations called before it): a scope rotated since it was
    // sealed (a member removed while it waited) seals it again, from the same snapshot; never sent under the old epoch.
    // A lock (or another session) since it was sealed drops it: the epoch it would be checked against is stale.
    const confirm = (w: Record<string, unknown>): Promise<Record<string, unknown>> | undefined =>
      gen !== this.gen || this.session !== s
        ? Promise.reject(locked("cancelled"))
        : s.org.state.scopes.get(scope)?.epoch === (w._e2ee as E2eeEnvelope).epoch
          ? undefined
          : sealNow();
    return { wireArgs: sealNow(), optimisticArgs: taken?.shown ?? plain, confirm };
  }

  /** Whether sealed args have none of `fields` in clear (`bodies`: the sealed bytes of one that the envelope names). @internal */
  sealedOnly(args: Record<string, unknown>, fields: readonly string[], t: E2eeClientTable): boolean {
    return this.blobs ? this.blobs.isSealed(args, fields, t.bodies) : fields.every((k) => args[k] === undefined);
  }

  /**
   * The scope, epoch and the scope's current epoch of a mutation's SEALED wire args (`_e2ee`), or undefined (not an
   * E2EE mutation of the manifest, not sealed, or locked).
   */
  sealedEpoch(fn: string, wireArgs: Record<string, unknown>): { scope: string; epoch: number; current: number | undefined } | undefined {
    const env = wireArgs?._e2ee;
    if (!this.o.manifest.functions[fn] || !isE2eeEnvelope(env) || !this.session) return undefined;
    return { scope: env.scope, epoch: env.epoch, current: this.scopeEpoch(env.scope) };
  }

  /**
   * Seals a mutation's SEALED wire args again under the scope's CURRENT epoch: the envelope opened with its own
   * epoch's key (what the open expects comes from the manifest and the session, as on read), the same fields and
   * document id, `_bi_*` computed again. The same args when already current. `E2eeLocked` while locked;
   * `E2eeKeyMissing` when the old or the current epoch's key is not held (a member removed: drop the call);
   * `E2eeInvalidInput { envelope }` for args that are not a sealed call of an E2EE mutation of the manifest.
   * `client.mutation` sends the object given back, not a copy of it: do not change it after the call.
   */
  async reseal(call: { fn: string; shard: string }, wireArgs: Record<string, unknown>): Promise<Record<string, unknown>> {
    const u = await this.unseal(call, wireArgs, true);
    if (!u) return resealed(wireArgs);
    try {
      return resealed(await this.seal(u.plain, { kind: "mutation", fn: call.fn, shard: call.shard }, true).wireArgs);
    } finally {
      zeroBytes(u.fields);
    }
  }

  /**
   * The args a sealed call was made of: its envelope opened with its own epoch's key (what the open expects comes from
   * the manifest and the session, as on read) and the wire's other args (no `_bi_*`). `current`: undefined when the
   * envelope is already under the scope's current epoch. A body is its descriptor. @internal
   */
  async unseal(call: { fn: string; shard: string }, wireArgs: Record<string, unknown>, current = false): Promise<{ plain: Record<string, unknown>; fields: Record<string, unknown> } | undefined> {
    const f = this.o.manifest.functions[call.fn];
    const t = f && this.o.manifest.tables[f.table];
    const env = wireArgs?._e2ee;
    if (!f || !t || f.id === undefined || !isE2eeEnvelope(env)) throw invalidInput("envelope", "type");
    const s = this.session;
    if (!s) throw locked("locked");
    if (current && this.scopeEpoch(env.scope) === env.epoch) return undefined;
    const docId = wireArgs[f.id];
    if (typeof docId !== "string" || this.table({ _id: docId })?.name !== f.table) throw invalidInput("id", "format");
    const scope = this.expectedScope(t, wireArgs, s);
    if (scope === undefined || env.scope !== scope) throw invalidEnvelope("scope");
    const gen = this.gen;
    const opened = await openEnvelope({ doc: { shard: call.shard, table: f.table, docId }, envelope: env, key: this.keyring.resolver({ orgId: s.orgId, chainGen: s.chainGen }), expect: { scope, wkm: t.wkms }, ...(this.o.provider ? { provider: this.o.provider } : {}) });
    // ---- synchronous section: a lock while opening drops it (no plaintext kept).
    if (gen !== this.gen || this.session !== s) {
      zeroBytes(opened.fields);
      throw locked("cancelled");
    }
    const plain: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(wireArgs)) if (k !== "_e2ee" && !k.startsWith("_bi_")) plain[k] = v;
    ORIGIN.set(plain, s);
    if (t.bodies) this.blobs!.carry(wireArgs, opened.fields, t.bodies);
    return { plain: Object.assign(plain, opened.fields), fields: opened.fields };
  }

  /**
   * Who sealed `wireArgs` under a document id this client GENERATED (the app gave none): the E2EE identity, or
   * undefined (an app's id, args sealed by the app, or not a call of this client). What `@freecorps/ember-e2ee/offline`
   * keeps with a pending mutation (`e2eeGenId`), so a restored one refused for its µs slot may take a fresh id.
   */
  generatedOrigin(wireArgs: unknown): E2eeIdOrigin | undefined {
    if (typeof wireArgs !== "object" || wireArgs === null || !TRIES.has(wireArgs)) return undefined;
    const s = ORIGIN.get(wireArgs);
    return s ? { userId: s.userId, orgId: s.orgId, chainGen: s.chainGen } : undefined;
  }

  /** The org whose keys `wireArgs` were made under; undefined for args the app sealed, or not of this session. @internal */
  orgOf(wireArgs: object): string | undefined {
    return ORIGIN.get(wireArgs)?.orgId;
  }

  /**
   * Seals a call refused for its µs SLOT (`DocumentExists { slot: true }`: another document of the table holds that
   * microsecond, the call's own id was never written) again under a FRESH generated id: its sealed args opened with
   * the current keys, the old id dropped, sealed again (a sealed call stays sealed, whatever the policy allows now)
   * and the refused envelope's cache entry dropped. Only under the identity `origin` names (`generatedOrigin`, kept
   * with the pending record): another user, org or chain generation is `E2eePolicyRefused { identity }`, nothing
   * sealed; locked, `E2eeLocked`. Never for an id the app gave nor for an exact id that exists (`slot` absent): the
   * caller (`e2eeRestoredMutations`) checks both. The result is never retried by the plugin's own `retry`: a slot
   * refusal of it goes back to the caller, whose parked copy owns every retry. Sent as it is, like `reseal`'s.
   */
  async resealFreshId(call: { fn: string; shard: string }, wireArgs: Record<string, unknown>, origin: E2eeIdOrigin): Promise<Record<string, unknown>> {
    const f = this.o.manifest.functions[call.fn];
    if (!f || f.id === undefined || typeof wireArgs !== "object" || wireArgs === null) throw invalidInput("envelope", "type");
    const s = this.session;
    if (!s) throw locked("locked");
    if (typeof origin !== "object" || origin === null || !sameIdentity(origin as Session, s)) throw policyRefused("identity");
    const env = wireArgs._e2ee;
    const docId = wireArgs[f.id];
    if (isE2eeEnvelope(env) && typeof docId === "string") this.cache.delete(cacheKey({ shard: call.shard, table: f.table, docId }, env));
    let opened: { plain: Record<string, unknown>; fields: Record<string, unknown> } | undefined;
    let plain: Record<string, unknown>;
    if (env === undefined) {
      plain = { ...wireArgs };
      ORIGIN.set(plain, s);
    } else {
      opened = await this.unseal(call, wireArgs);
      plain = opened!.plain;
      // A sealed call stays sealed (anti-downgrade: a relaxation confirmed meanwhile never puts it in clear).
      RESEAL.add(plain);
    }
    delete plain[f.id];
    // Generated (its origin kept, `generatedOrigin`) but never retried by this plugin's own `retry`: the caller's parked
    // copy owns every retry of a restored call, so a crash never leaves a retry it does not link (a second document).
    TRIES.set(plain, MAX_ID_RETRIES);
    try {
      return resealed(await this.seal(plain, { kind: "mutation", fn: call.fn, shard: call.shard }, env !== undefined).wireArgs);
    } finally {
      if (opened) zeroBytes(opened.fields);
    }
  }

  /**
   * The plugin's `retry`: a call refused with `DocumentExists` for an id this client GENERATED (the app gave none:
   * another device's id in the same µs slot, or one placed there on purpose) is sealed again from the same fields
   * under a fresh id, at most `MAX_ID_RETRIES` times; anything else is not retried. Its sealed args are opened again
   * for it (the plaintext is not kept meanwhile): locked by then, the call rejects with `E2eeLocked`; the refused
   * envelope's decrypt cache entry is dropped (N3). A mutation restored from storage after a restart is not retried
   * (its args were sealed in an earlier session): it fails as before. A sealed call stays sealed: its retry is sealed
   * again whatever the policy allows by then (a relaxation confirmed meanwhile never puts it in clear). It stays the
   * E2EE identity's it was sealed as (`ORIGIN`): another user, org or chain generation unlocked by the time it is opened
   * or sealed again (a `lock()` then `unlock()` of another org, which the Ember token does not see) rejects it with
   * `E2eeLocked { cancelled }`, nothing sent; the same identity unlocked again goes on. The client asks only about the
   * refusal of a call's only send, and queues the new call only as the identity it was made as, on the shard the
   * refused call went to (plugins.ts `retry`).
   */
  private retry(m: { fn: string; shard: string; args: Record<string, unknown> }, e: Error): Promise<Record<string, unknown>> | undefined {
    const n = TRIES.get(m.args);
    const env = m.args._e2ee;
    const id = this.o.manifest.functions[m.fn]?.id;
    const other = (e as { data?: { id?: unknown } }).data?.id;
    if (n === undefined || n >= MAX_ID_RETRIES || id === undefined || (e as { code?: unknown }).code !== "DocumentExists" || (typeof other === "string" && other !== m.args[id])) return undefined;
    const docId = m.args[id];
    // The refused envelope's opened fields (cached when it was sealed) are of a document that never existed: out.
    if (isE2eeEnvelope(env) && typeof docId === "string") this.cache.delete(cacheKey({ shard: m.shard, table: this.o.manifest.functions[m.fn]!.table, docId }, env));
    const from = ORIGIN.get(m.args);
    return (async () => {
      if (from && this.session && !sameIdentity(from, this.session)) throw locked("cancelled");
      const plain = env === undefined ? { ...m.args } : (await this.unseal(m, m.args))!.plain;
      if (from) ORIGIN.set(plain, from);
      delete plain[id];
      TRIES.set(plain, n + 1);
      if (env !== undefined) RESEAL.add(plain);
      return plain;
    })();
  }

  // ------------------------------------------------------------------------------------------ sharing

  /**
   * A grant of `doc` (a document this client handed out, still encrypted on the server) to `to`: its DEK unwrapped
   * locally from `wk` (nothing re-encrypted), wrapped for the target and signed by `signer`. Store it with the app's
   * share mutation (`E2ee.share(ctx, { table, docId, grant })`; `useE2eeShare` does both).
   */
  async share(doc: unknown, o: { to: GrantRecipient; signer: LinkSigner; expiresAt?: number; maxAccesses?: number; gid?: string }): Promise<CreatedGrant & { shard: string; table: string; docId: string }> {
    const at = typeof doc === "object" && doc !== null ? INTERNAL.get(doc) : undefined;
    const s = this.session;
    if (!s) throw locked("locked");
    if (!at?.ctx || !at.envelope || at.envelope.wkm !== "scope-aes-gcm") throw invalidInput("envelope", "type");
    const { ctx, envelope } = at;
    const gen = this.gen;
    // The keyring's resolver is synchronous.
    const key = this.keyring.resolver({ orgId: s.orgId, chainGen: s.chainGen })({ scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm }) as E2eeOpenKey | undefined;
    if (!key) throw fail("E2eeKeyMissing", { scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm });
    let dek: Bytes | undefined;
    try {
      dek = await unwrapDek({ ...ctx, scope: envelope.scope, epoch: envelope.epoch, wkm: envelope.wkm, files: envelope.files }, envelope, key);
      if (gen !== this.gen) throw locked("cancelled");
      const created = await createGrant({
        org: s.orgId,
        item: ctx,
        kc: envelope.kc,
        dek,
        to: o.to,
        grantor: { userId: s.userId, signer: o.signer },
        now: (this.o.now ?? Date.now)(),
        verifiedOrg: s.org,
        ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}),
        ...(o.maxAccesses !== undefined ? { maxAccesses: o.maxAccesses } : {}),
        ...(o.gid !== undefined ? { gid: o.gid } : {}),
      });
      if (gen !== this.gen) throw locked("cancelled");
      return { ...created, shard: ctx.shard, table: ctx.table, docId: ctx.docId };
    } finally {
      zeroize(dek, (key as { scopeKey?: Uint8Array }).scopeKey, (key as { secretKey?: Uint8Array }).secretKey);
    }
  }

  /**
   * Opens a document shared with this user through a grant (`openSharedItem`): handed out like a decoded document,
   * with `provenance: "grant"` (never `"member"`: a DEK holder can write a payload that opens this way). `doc` is the
   * row as the server sent it, not a document that was decoded: an encrypted field of the table in clear is refused, and
   * so are an `_id` that is not `input.item`'s, a scope field that does not give the envelope's scope, and the reference to a
   * body whose key is not in the envelope. Every other
   * clear field is the server's word. The table (`input.item.table`) has to be one of the manifest.
   */
  async openShared<T extends Record<string, unknown> = Record<string, unknown>>(doc: Record<string, unknown>, input: OpenSharedItemInput): Promise<T> {
    const gen = this.gen;
    if (!this.session) throw locked("locked");
    const { tables } = this.o.manifest;
    if (!Object.hasOwn(tables, input.item?.table)) throw invalidInput("manifest", "mismatch");
    const t = tables[input.item.table]!;
    // (A copy, taken before the wait: what was checked is what is handed out.)
    const { _e2ee, ...rest } = doc;
    noneInClear(rest, t.fields, t.bodies);
    if (rest._id !== undefined && rest._id !== input.item.docId) throw invalidEnvelope("shape");
    const opened = await openSharedItem<T>(input);
    // ---- synchronous section.
    if (gen !== this.gen || !this.session) {
      zeroBytes(opened.fields);
      throw locked("cancelled");
    }
    if (typeof t.scope === "object" && rest[t.scope.field] !== undefined && this.expectedScope(t, rest, this.session) !== opened.scope) {
      zeroBytes(opened.fields);
      throw invalidEnvelope("scope");
    }
    const out = { ...rest, ...opened.fields } as T;
    if (t.bodies) this.blobs!.merge(out, rest, opened.fields, (_e2ee as Partial<E2eeEnvelope> | undefined)?.bodies, t.bodies, { ...opened, chainGen: this.session.chainGen, wkm: "scope-aes-gcm" });
    INTERNAL.set(out, { meta: Object.freeze({ encrypted: true, mode: "e2ee", table: input.item.table, scope: opened.scope, epoch: opened.epoch, provenance: "grant", verified: false }) });
    return out;
  }
}

/** An object of own data properties from `[key, value, key, value…]` (a `__proto__` key stays a key). */
function ownObject(kv: readonly unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < kv.length; i += 2) Object.defineProperty(out, kv[i] as string, { value: kv[i + 1], writable: true, enumerable: true, configurable: true });
  return out;
}

/** Whether `next` lets some module be written in clear that `cur` encrypts (a weakening of coverage). */
function weakens(cur: OrgPolicy, next: OrgPolicy): boolean {
  if (!cur.enabled) return false;
  if (!next.enabled) return true;
  if (next.modules === "all") return false;
  if (cur.modules === "all") return true;
  return cur.modules.some((m) => !(next.modules as string[]).includes(m));
}

/** `new E2eeClient(options)`. */
export const e2eeClient = (options: E2eeClientOptions): E2eeClient => new E2eeClient(options);

export { legacyImportDigest, legacyImportKey, legacyImportProof, legacyImportTree, checkLegacyImport, type LegacyImportPair, type LegacyImportProof, type LegacyImportTree, type LegacyImportLeaf } from "./legacy-import.ts";
export { monitorOwnLink, waitForKtCoverage, type KtCoverage, type KtCoverageOptions, type OwnLinkMonitor } from "./kt/monitor.ts";
