/**
 * The Worker minter (docs/design/auth-refresh.md §4.1, §4.4): imports what `Auth.signingKey()` answers as
 * non-extractable keys, and signs exactly what Better Auth's `getJwtToken` signs (`jwt/sign.mjs`): protected header
 * `{ alg, kid }`; payload `{ iat, ...p, sub }`, then `exp`, `iss`, `aud`. Light: `jose` (already in the verifier) and
 * WebCrypto, never Better Auth, so the lazy Worker can mint.
 */
import { importJWK, SignJWT } from "jose";
import { withoutRegisteredClaims } from "./claims.ts";
import type { AuthSigningKey } from "./keys.ts";

/**
 * The grant key's subkeys (§2.1): HKDF-SHA256(`Kr`, salt `"ember"`, info `"ember/refresh-<use>/v1/" + project`). `body`
 * is `Kb` (get-session-worker.md §1.2), an HKDF key from which each grant body derives its own AES-GCM key (`body.ts`).
 */
export type GrantSubkeys = { grant: CryptoKey; cache: CryptoKey; feed: CryptoKey; body: CryptoKey };

/** A `signingKey()` answer as the isolate keeps it: no key material left as JSON, nothing extractable. */
export interface ImportedSigningKey {
  kid: string;
  alg: string;
  key: CryptoKey;
  grant: { kid: string; keys: GrantSubkeys };
}

const utf8 = new TextEncoder();

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The HMAC-SHA256 subkeys of a grant key and its body key, derived once per isolate per `kid`. */
export async function grantSubkeys(key: string, project: string): Promise<GrantSubkeys> {
  const raw = fromB64url(key);
  let ikm: CryptoKey;
  try {
    if (raw.length !== 32) throw new Error("auth: a grant key is 32 bytes");
    ikm = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey", "deriveBits"]);
  } finally {
    raw.fill(0);
  }
  const params = (use: string) => ({ name: "HKDF", hash: "SHA-256", salt: utf8.encode("ember"), info: utf8.encode(`ember/refresh-${use}/v1/${project}`) });
  const derive = (use: string) => crypto.subtle.deriveKey(params(use), ikm, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
  // `Kb` is itself an HKDF key (each body derives `Kb'` from it with its own salt): its bits, imported non-extractable.
  const bodyKey = async () => {
    const bits = new Uint8Array(await crypto.subtle.deriveBits(params("body"), ikm, 256));
    try {
      return await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
    } finally {
      bits.fill(0);
    }
  };
  const [grant, cache, feed, body] = await Promise.all([derive("grant"), derive("cache"), derive("feed"), bodyKey()]);
  return { grant, cache, feed, body };
}

/** Imports a `signingKey()` answer: the JWT key for signing only, non-extractable; the grant key as its subkeys. */
export async function importSigningKey(a: AuthSigningKey, project: string): Promise<ImportedSigningKey> {
  const key = await importJWK(a.jwk as Parameters<typeof importJWK>[0], a.alg, { extractable: false });
  if (!(key instanceof CryptoKey)) throw new Error(`auth: signing key ${a.kid} did not import as a CryptoKey`);
  return { kid: a.kid, alg: a.alg, key, grant: { kid: a.grant.kid, keys: await grantSubkeys(a.grant.key, project) } };
}

/**
 * The isolate's imported key, reused while `signingKey()` answers the same JWT and grant key ids (a refetch every K
 * re-imports nothing). Validity against the feed is the caller's (§4.2, slice b5).
 */
export class SigningKeyImports {
  #current: { id: string; key: Promise<ImportedSigningKey> } | null = null;
  constructor(private readonly project: string) {}

  get(a: AuthSigningKey): Promise<ImportedSigningKey> {
    const id = `${a.kid} ${a.grant.kid}`;
    if (this.#current?.id === id) return this.#current.key;
    const key = importSigningKey(a, this.project);
    const entry = { id, key };
    this.#current = entry;
    // A failed import is not kept: the next answer imports again.
    key.catch(() => {
      if (this.#current === entry) this.#current = null;
    });
    return key;
  }
}

export interface MintInput {
  /** The JWT payload the Auth DO signed, minus registered claims (`grant.p`, §2.1); registered names are dropped again. */
  p: Record<string, unknown>;
  /** The user id (`grant.sub`). */
  sub: string;
  /** Seconds (R5: `floor((E.at − S) / 1000)`, §5). */
  iat: number;
  /** `jwtTtl` in seconds (`jwtTtlSeconds`). */
  ttl: number;
  /** The static issuer, also the audience (`staticIssuer`). */
  issuer: string;
}

/** The claims `getJwtToken` signs, in its order: `{ iat, ...p, sub, exp, iss, aud }`. */
export function mintPayload(o: MintInput): Record<string, unknown> {
  return { iat: o.iat, ...withoutRegisteredClaims(o.p).claims, sub: o.sub, exp: o.iat + o.ttl, iss: o.issuer, aud: o.issuer };
}

/** Signs a token as Better Auth's `signJWT` does with the same key and payload. */
export function mintJwt(key: ImportedSigningKey, o: MintInput): Promise<string> {
  return new SignJWT(mintPayload(o)).setProtectedHeader({ alg: key.alg, kid: key.kid }).sign(key.key);
}
