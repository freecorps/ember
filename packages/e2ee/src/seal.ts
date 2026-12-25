/**
 * `@freecorps/ember-e2ee/seal`: zero-access sealing (docs/design/e2ee.md §1.1, §9.1). Encrypts to a scope's PUBLIC key
 * with HPKE (`classic`: X25519; `pq-hybrid`: X-Wing = X25519 + ML-KEM-768) and never handles a private key, so a
 * server-side component (email inbound, the agent's saved history, a backfill) can import it: once sealed, the
 * server cannot read the data back.
 *
 * What it does NOT give: sender authentication. Anyone holding the scope's public key (the server included) can seal
 * an envelope that opens; it proves only that its writer knew the public key. So `openEnvelope` refuses `hpke-*`
 * envelopes unless the caller opts in with `expect: { wkm }`, and a table or flow that uses this mode must enforce
 * it at open time (and authenticate the writer some other way when that matters: docs/design/e2ee.md §3.2).
 */
import { sealEnvelope, type E2eeDocContext } from "./envelope-crypto.ts";
import type { E2eeEnvelope } from "./envelope.ts";
import { assertBytes, guardRead, invalidInput } from "./errors.ts";
import type { CryptoProvider } from "./crypto/provider.ts";

export type { E2eeEnvelope, E2eeWkm } from "./envelope.ts";
export type { E2eeDocContext } from "./envelope-crypto.ts";

/** The HPKE key-wrapping modes (zero-access). */
export type E2eePublicWkm = "hpke-x25519" | "hpke-x25519-mlkem768";

export type SealToPublicKeyOptions = {
  doc: E2eeDocContext;
  scope: string;
  epoch: number;
  /** `hpke-x25519` (32-byte X25519 key) or `hpke-x25519-mlkem768` (1216-byte X-Wing key). */
  wkm: E2eePublicWkm;
  publicKey: Uint8Array;
  fields: Record<string, unknown>;
  files?: readonly string[];
  /** The sealed bodies whose descriptors are in `fields` (`sealEnvelope`). */
  bodies?: Readonly<Record<string, string>>;
  gid?: string;
  fv?: string;
  provider?: CryptoProvider;
};

/**
 * Seals `fields` for `doc` to the scope's public key. The result opens only with the scope's private key
 * (`openEnvelope({ ..., expect: { wkm } })` on a client holding it).
 */
export async function sealToPublicKey(options: SealToPublicKeyOptions): Promise<E2eeEnvelope> {
  if (typeof options !== "object" || options === null) throw invalidInput("envelope", "type");
  // Read once, inside the error boundary: a getter that throws (whatever it throws) is `E2eeInvalidInput`, and
  // `sealEnvelope` then reads this plain copy, never the caller's object again.
  // Each declared option by name (not a spread: an inherited or non-enumerable accessor is still read).
  const o = guardRead(
    () => ({ doc: options.doc, scope: options.scope, epoch: options.epoch, wkm: options.wkm, publicKey: options.publicKey, fields: options.fields, files: options.files, bodies: options.bodies, gid: options.gid, fv: options.fv, provider: options.provider }),
    () => invalidInput("envelope", "type"),
  );
  const { wkm, publicKey } = o;
  if (wkm !== "hpke-x25519" && wkm !== "hpke-x25519-mlkem768") throw invalidInput("key", "mismatch");
  // At the entry point, with a clear error: a key of the other mode's size never reaches HPKE.
  assertBytes(publicKey, PUBLIC_KEY_LENGTH[wkm], "publicKey");
  return sealEnvelope({
    doc: o.doc,
    scope: o.scope,
    epoch: o.epoch,
    key: { wkm, publicKey },
    fields: o.fields,
    ...(o.files !== undefined ? { files: o.files } : {}),
    ...(o.bodies !== undefined ? { bodies: o.bodies } : {}),
    ...(o.gid !== undefined ? { gid: o.gid } : {}),
    ...(o.fv !== undefined ? { fv: o.fv } : {}),
    ...(o.provider !== undefined ? { provider: o.provider } : {}),
  });
}

/** Public key sizes per mode. */
export const PUBLIC_KEY_LENGTH: Readonly<Record<E2eePublicWkm, number>> = Object.freeze({ "hpke-x25519": 32, "hpke-x25519-mlkem768": 1216 });
