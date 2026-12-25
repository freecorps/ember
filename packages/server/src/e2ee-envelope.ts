/**
 * `@freecorps/ember-server/e2ee-envelope`: the structural contract of the `_e2ee` field (docs/design/e2ee.md §3.2):
 * the `E2eeEnvelope` v1 type, its `v.*` validator, the `isE2eeEnvelope` guard and its size constants.
 *
 * This is the one definition. The engine checks every `_e2ee` it stores with it, and `@freecorps/ember-e2ee/envelope`
 * re-exports it (so the two can never disagree). No cryptography and nothing imported but `@freecorps/ember-values` and one check: the
 * core stays crypto-agnostic, and this entry point stays light for clients, the Dashboard and any component.
 */
import { v, type BlobRef, type FileId, type Infer } from "@freecorps/ember-values";
import { areBodyNames } from "./e2ee-names.ts";

/** Key-wrapping modes of `wk`. */
export const E2EE_WKMS = ["scope-aes-gcm", "hpke-x25519", "hpke-x25519-mlkem768"] as const;
export type E2eeWkm = (typeof E2EE_WKMS)[number];

/** The only payload algorithm of v1. */
export const E2EE_ALG = "aes-256-gcm" as const;
export const E2EE_VERSION = 1 as const;

/** Payload IV length (bytes). */
export const E2EE_IV_LENGTH = 12;
/** GCM tag length (bytes); `ct` is at least this long. */
export const E2EE_TAG_LENGTH = 16;
/** Key commitment length (bytes): `kc` is an HMAC-SHA256 (see `E2eeEnvelope.kc`). */
export const E2EE_KC_LENGTH = 32;

/**
 * Upper bounds of an envelope's fields, checked before any work (a stored envelope comes from the server, so it is
 * bounded like any untrusted input). String lengths are in UTF-16 code units.
 * - `scope` 256, `gid` 128, `fv` 64: identifiers, far above real ones;
 * - `ct` 2 MiB: the engine's document size limit (`packages/server/src/limits.ts`), so a bigger one cannot be real;
 * - `files` 256 ids of at most 128 each (FileIds are short opaque ids).
 */
export const E2EE_LIMITS = Object.freeze({ scope: 256, gid: 128, fv: 64, ct: 2 * 1024 * 1024, files: 256, fileId: 128 });

/**
 * Exact `wk` length per mode:
 * - `scope-aes-gcm`: salt (32) || AES-256-GCM(DEK) (32 + 16 tag) = 80;
 * - `hpke-x25519`: enc (32) || HPKE ciphertext (32 + 16) = 80;
 * - `hpke-x25519-mlkem768`: X-Wing enc (1120) || HPKE ciphertext (32 + 16) = 1168.
 */
export const E2EE_WK_LENGTH: Readonly<Record<E2eeWkm, number>> = Object.freeze({
  "scope-aes-gcm": 80,
  "hpke-x25519": 80,
  "hpke-x25519-mlkem768": 1168,
});

export type E2eeEnvelope = {
  /** Versioned structural marker (detection by clients, the Dashboard and audit). */
  __e2ee: 1;
  /** Payload algorithm. */
  alg: "aes-256-gcm";
  /** Scope that owns the key (`"org:acme"`, `"mailbox:mbx_01..."`, `"user:u_01..."`). */
  scope: string;
  /** Epoch of the scope key that wrapped `wk` (an integer ≥ 0). */
  epoch: number;
  /** The item's 256-bit DEK, wrapped as `wkm` says (sizes in `E2EE_WK_LENGTH`). */
  wk: Uint8Array;
  /** How `wk` is wrapped: by the symmetric Scope Key, or HPKE to the scope's public key (zero-access). */
  wkm: E2eeWkm;
  /** Grant item id (only when the item has extra grants in `e2ee_grants`). Not authenticated: see §3.2. */
  gid?: string;
  /** IV (12 bytes) of the payload. */
  iv: Uint8Array;
  /** AES-256-GCM ciphertext + 16-byte tag of the canonical JSON of the covered fields. */
  ct: Uint8Array;
  /**
   * Key commitment (32 bytes): `HMAC-SHA256(commitKey, "ember-e2ee:v1:commit" || 0x00 || AAD)`, where `commitKey`
   * and the payload's AES key are both derived from the DEK by HKDF with distinct labels. AES-GCM alone is not
   * key-committing (the same `ct` can be valid under two keys); `kc` makes an envelope open to one plaintext only.
   */
  kc: Uint8Array;
  /**
   * Opaque ids of the files (`v.file()`) referenced inside the payload, kept outside the ciphertext for R2 refcounts
   * and bound in the AAD. Canonical: sorted by UTF-8 bytes, no duplicates; absent when there are none (absent and
   * `[]` are the same AAD).
   */
  files?: FileId[];
  /** Version of the encrypted field list (a short hash of the field names, for `reshape-fields`). Not authenticated. */
  fv?: string;
  /**
   * The sealed bodies (`v.blob()`) of the document: by covered field, the id in the body's header (16 bytes, base64url).
   * The engine holds it against the bodies the row refers to, so an envelope never lands beside another body than the one it
   * has the key of (docs/design/blob-fields.md §10). Not authenticated: a client opens a body by what is in `ct` alone.
   */
  bodies?: Record<string, string>;
};

/** `v.*` validator of the envelope's shape (sizes are checked by `isE2eeEnvelope`). Pure: a bundle that never reads it leaves it out. */
export const e2eeEnvelopeValidator = /* @__PURE__ */ (() =>
  v.object({
    __e2ee: v.literal(1),
    alg: v.literal("aes-256-gcm"),
    scope: v.string().nonempty().max(E2EE_LIMITS.scope),
    epoch: v.number().int().nonnegative(),
    wk: v.bytes(),
    wkm: v.union(v.literal("scope-aes-gcm"), v.literal("hpke-x25519"), v.literal("hpke-x25519-mlkem768")),
    gid: v.optional(v.string().max(E2EE_LIMITS.gid)),
    iv: v.bytes(),
    ct: v.bytes(),
    kc: v.bytes(),
    files: v.optional(v.array(v.file()).max(E2EE_LIMITS.files)),
    fv: v.optional(v.string().max(E2EE_LIMITS.fv)),
    bodies: v.optional(v.record(v.string())),
  }))();

// Compile-time check that the validator and the type agree.
type _Check = [Infer<typeof e2eeEnvelopeValidator>] extends [E2eeEnvelope] ? ([E2eeEnvelope] extends [Infer<typeof e2eeEnvelopeValidator>] ? true : never) : never;
const _check: _Check = true;
void _check;

/**
 * Whether `x` is a structurally valid `E2eeEnvelope` v1: the validator's shape, an integer epoch within
 * `Number.MAX_SAFE_INTEGER` (never -0), a `scope` the AAD can encode (well formed, no U+0000: the separator), a
 * 12-byte IV, a `ct` holding at least the tag, a 32-byte `kc`, the exact `wk` size of its `wkm`, every `E2EE_LIMITS`
 * bound, and `files` in canonical form (non-empty ids without `,` or U+0000, well
 * formed, strictly ascending by UTF-8 bytes: what the AAD accepts). Says nothing about authenticity: only opening it
 * does.
 */
export function isE2eeEnvelope(x: unknown): x is E2eeEnvelope {
  if (!e2eeEnvelopeValidator.validate(x).ok) return false;
  const e = x as E2eeEnvelope;
  return (
    Number.isSafeInteger(e.epoch) &&
    // -0 passes `.int().nonnegative()` and `isSafeInteger`, but the AAD encoder refuses it: such an envelope never opens.
    !Object.is(e.epoch, -0) &&
    // The AAD refuses U+0000 and lone surrogates in every component (§3.2): such a scope never opens.
    !e.scope.includes("\u0000") &&
    isWellFormed(e.scope) &&
    e.iv.length === E2EE_IV_LENGTH &&
    e.ct.length >= E2EE_TAG_LENGTH &&
    e.ct.length <= E2EE_LIMITS.ct &&
    e.kc.length === E2EE_KC_LENGTH &&
    e.wk.length === E2EE_WK_LENGTH[e.wkm] &&
    (e.files === undefined || isCanonicalFileList(e.files, E2EE_LIMITS.fileId)) &&
    areBodyNames(e.bodies ?? {})
  );
}

/**
 * A document whose fields `K` of `T` are either in clear (no `_e2ee`) or sealed in `_e2ee` (and then absent; a `v.blob()` field
 * then holds the reference to the sealed body). `if (!doc._e2ee)` narrows to the plaintext side.
 */
export type PlainOrEncrypted<T extends object, K extends keyof T = keyof T> =
  | (T & { _e2ee?: undefined })
  | (Omit<T, K> & { [P in K]?: T[P] extends BlobRef | null | undefined ? BlobRef : undefined } & { _e2ee: E2eeEnvelope });

// ------------------------------------------------------------------------------------------------ canonical files

/** Whether `s` has no lone surrogate (TextEncoder would turn two different ones into the same U+FFFD). */
function isWellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

let encoder: TextEncoder | undefined;

/**
 * The canonical form the AAD requires (docs/design/e2ee.md §3.2): each id a non-empty, well-formed string of at most
 * `maxLength` code units with no `,` nor U+0000, in strictly ascending order of UTF-8 bytes (so no duplicates). The
 * same rule as `@freecorps/ember-e2ee`'s AAD encoder (its tests check that the two agree).
 */
function isCanonicalFileList(files: readonly unknown[], maxLength: number): boolean {
  encoder ??= new TextEncoder();
  let prev: Uint8Array | undefined;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (typeof f !== "string" || f.length === 0 || f.length > maxLength || f.includes(",") || f.includes("\u0000") || !isWellFormed(f)) return false;
    const b = encoder.encode(f);
    if (prev !== undefined && compareBytes(prev, b) >= 0) return false;
    prev = b;
  }
  return true;
}
