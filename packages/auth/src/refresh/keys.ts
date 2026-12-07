/**
 * The Auth DO's side of the key handoff (docs/design/auth-refresh.md §2.1, §4.1, §4.3): the grant key `Kr`, the newest
 * live JWT key, their wrapping at rest under the auth secret's generations, and the re-wrap that keeps both readable
 * across `ember keys rotate --auth-secret` (D-b12).
 *
 * No Cloudflare API: the DO hands its `ctx.storage.sql` (tests: `node:sqlite`), so the differential test runs it in
 * Node next to a real `betterAuth`. Wrapping is Better Auth's own `symmetricEncrypt`/`symmetricDecrypt` (the `$ba$<v>$`
 * envelope, or bare hex under the legacy secret alone), so Ember never re-implements it.
 */
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import type { BetterAuthOptions } from "better-auth";
import { tableSpecs, type SqlLike } from "../ddl.ts";

/** What `Auth.signingKey()` answers (§4.1; `page`, the open feed page, from slice b2). Internal. */
export interface AuthSigningKey {
  /** The JWT key's id (`kid` of the tokens it signs). */
  kid: string;
  alg: string;
  /** The private JWK, decrypted. */
  jwk: JsonWebKey;
  /** The grant key `Kr`: its id and 32 bytes, base64url. */
  grant: { kid: string; key: string };
}

/** `GET /api/_ember/auth/status`'s key part (§11 row 10). */
export interface AuthKeyStatus {
  /** `absent`: no grant key yet (it is generated at the first `signingKey()`). */
  grantKey: "ok" | "unreadable" | "absent";
  /**
   * The oldest secret generation the DO's live key material (the grant key, the newest live JWT key) is wrapped under;
   * 0 for generation 0 and for bare hex (the legacy secret). Null when there is no such material yet.
   */
  wrappedUnder: number | null;
}

/**
 * The Auth DO does not serve the Worker-side refresh (§3.2, D-b8): the Worker falls back to the DO path. The message
 * starts with the name, which survives the RPC boundary.
 */
export class RefreshDisabled extends Error {
  constructor() {
    super("RefreshDisabled: the Auth DO does not serve Worker-side refresh");
    this.name = "RefreshDisabled";
  }
}

/** Better Auth's `ctx.context.secretConfig` (`context/secret-utils.mjs`, `buildSecretConfig`). */
export type SecretConfig = string | { keys: Map<number, string>; currentVersion: number; legacySecret?: string };

/** The secret config Better Auth builds from the options Ember resolves (`secret`, versioned `secrets`). */
export function secretConfigOf(options: Pick<BetterAuthOptions, "secret" | "secrets">): SecretConfig {
  const secrets = options.secrets;
  if (!secrets?.length) return options.secret ?? "";
  const keys = new Map<number, string>();
  for (const s of secrets) keys.set(Number(s.version), s.value);
  const legacy = options.secret;
  return { keys, currentVersion: Number(secrets[0]!.version), ...(legacy ? { legacySecret: legacy } : {}) };
}

/** The generation a wrapped value names: `$ba$<v>$…` → v; bare hex (the legacy secret) → 0. */
export function generationOf(wrapped: string): number {
  const m = /^\$ba\$(\d+)\$/.exec(wrapped);
  return m ? Number(m[1]) : 0;
}

/**
 * Whether a wrapped value must be re-wrapped (§4.3 step 1): its envelope names an older generation than the newest
 * bound one, or it has none (bare hex) while a versioned generation is bound.
 */
export function needsRewrap(wrapped: string, c: SecretConfig): boolean {
  if (typeof c === "string") return false;
  const m = /^\$ba\$(\d+)\$/.exec(wrapped);
  return m ? Number(m[1]) < c.currentVersion : true;
}

export const wrap = (c: SecretConfig, data: string): Promise<string> => symmetricEncrypt({ key: c, data });
export const unwrap = (c: SecretConfig, data: string): Promise<string> => symmetricDecrypt({ key: c, data });

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** `_ember_auth_meta` key of the grant key (§2.1): `{ kid, key }`, `key` wrapped. */
export const GRANT_KEYS_META = "grant_keys";
const META = `"_ember_auth_meta"`;

type GrantRow = { kid: string; key: string; raw: string };

export function readGrantKey(sql: SqlLike): GrantRow | null {
  const row = sql.exec(`SELECT "value" FROM ${META} WHERE "key" = ?`, GRANT_KEYS_META).toArray()[0];
  if (!row || typeof row.value !== "string") return null;
  try {
    const v = JSON.parse(row.value) as { kid?: unknown; key?: unknown };
    return typeof v.kid === "string" && typeof v.key === "string" ? { kid: v.kid, key: v.key, raw: row.value } : null;
  } catch {
    return null;
  }
}

/** A new grant key (32 random bytes, an 8-hex-character `kid`), wrapped under the newest generation. */
export async function newGrantKey(c: SecretConfig): Promise<{ row: string; kid: string; key: string }> {
  const kid = hex(crypto.getRandomValues(new Uint8Array(4)));
  const key = b64url(crypto.getRandomValues(new Uint8Array(32)));
  return { row: JSON.stringify({ kid, key: await wrap(c, key) }), kid, key };
}

/** Stores `row` as the grant key unless one exists already (the stored one wins). */
export function storeGrantKey(sql: SqlLike, row: string): void {
  sql.exec(`INSERT OR IGNORE INTO ${META} ("key", "value") VALUES (?, ?)`, GRANT_KEYS_META, row);
}

/** Physical names of the `jwks` model's columns the key reads use, or null when the model is missing. */
export type JwksNames = { table: string; id: string; privateKey: string; alg: string | undefined; createdAt: string; expiresAt: string | undefined };

export function jwksNames(options: BetterAuthOptions): JwksNames | null {
  const t = tableSpecs(options).find((x) => x.key === "jwks");
  if (!t) return null;
  const col = (f: string) => t.columns.find((c) => c.field === f)?.name;
  const id = col("id");
  const privateKey = col("privateKey");
  const createdAt = col("createdAt");
  if (!id || !privateKey || !createdAt) return null;
  return { table: t.name, id, privateKey, alg: col("alg"), createdAt, expiresAt: col("expiresAt") };
}

const qi = (s: string) => `"${s.replaceAll('"', '""')}"`;

export type JwkRow = { id: string; alg: string; privateKey: string };

/**
 * The key Better Auth's `resolveSigningKey` signs with when no override is given (`sign.mjs`): the newest live key of
 * the default algorithm (`EdDSA`; a row without `alg` counts as it), else the newest live key. Null: none is live, and
 * Better Auth would mint one.
 */
export function newestLiveJwk(sql: SqlLike, n: JwksNames, now = Date.now()): JwkRow | null {
  const rows = sql
    .exec(
      `SELECT ${qi(n.id)} AS id, ${qi(n.privateKey)} AS privateKey, ${n.alg ? qi(n.alg) : "NULL"} AS alg, ${qi(n.createdAt)} AS createdAt, ` +
        `${n.expiresAt ? qi(n.expiresAt) : "NULL"} AS expiresAt FROM ${qi(n.table)}`,
    )
    .toArray()
    .filter((r) => r.expiresAt === null || r.expiresAt === undefined || new Date(r.expiresAt as string).getTime() > now)
    .sort((a, b) => new Date(b.createdAt as string).getTime() - new Date(a.createdAt as string).getTime());
  const pick = rows.find((r) => r.alg === null || r.alg === undefined || r.alg === "EdDSA") ?? rows[0];
  if (!pick || typeof pick.privateKey !== "string") return null;
  return { id: String(pick.id), alg: typeof pick.alg === "string" ? pick.alg : "EdDSA", privateKey: pick.privateKey };
}

/** The wrapped private key inside a `jwks.privateKey` value (Better Auth stores the envelope as a JSON string). */
export function wrappedJwk(privateKey: string): string | null {
  try {
    const v: unknown = JSON.parse(privateKey);
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

/** The re-wraps a call found due, computed asynchronously and written at once by `applyRewrap`. */
export type RewrapPlan = {
  grant?: { from: string; to: string };
  jwk?: { id: string; from: string; to: string };
  /** The grant key exists and could not be unwrapped (a generation deleted by hand, D-b12). */
  grantUnreadable: boolean;
};

/**
 * What to re-wrap (§4.3 step 1): the grant key and the newest live JWT key, when their envelope names an older
 * generation than the newest bound one (or none while a versioned one is bound). A value that cannot be unwrapped is
 * left as it is (the grant key's case is reported).
 */
export async function planRewrap(sql: SqlLike, n: JwksNames | null, c: SecretConfig, now = Date.now()): Promise<RewrapPlan> {
  const plan: RewrapPlan = { grantUnreadable: false };
  const grant = readGrantKey(sql);
  if (grant) {
    try {
      const key = await unwrap(c, grant.key);
      if (needsRewrap(grant.key, c)) plan.grant = { from: grant.raw, to: JSON.stringify({ kid: grant.kid, key: await wrap(c, key) }) };
    } catch {
      plan.grantUnreadable = true;
    }
  }
  const jwk = n ? newestLiveJwk(sql, n, now) : null;
  const inner = jwk && wrappedJwk(jwk.privateKey);
  if (jwk && inner && needsRewrap(inner, c)) {
    // Unreadable: Better Auth fails on it as it does today; nothing to re-wrap.
    const plain = await unwrap(c, inner).catch(() => null);
    if (plain !== null) plan.jwk = { id: jwk.id, from: jwk.privateKey, to: JSON.stringify(await wrap(c, plain)) };
  }
  return plan;
}

/**
 * Writes a plan's re-wraps (the caller runs it in one transaction). Each write applies only to the value it was planned
 * from, so a key changed in between is left alone. The JWT key's `expiresAt` is untouched: a re-wrap is no retirement.
 */
export function applyRewrap(sql: SqlLike, n: JwksNames | null, plan: RewrapPlan): void {
  if (plan.grant) sql.exec(`UPDATE ${META} SET "value" = ? WHERE "key" = ? AND "value" = ?`, plan.grant.to, GRANT_KEYS_META, plan.grant.from);
  if (plan.jwk && n) sql.exec(`UPDATE ${qi(n.table)} SET ${qi(n.privateKey)} = ? WHERE ${qi(n.id)} = ? AND ${qi(n.privateKey)} = ?`, plan.jwk.to, plan.jwk.id, plan.jwk.from);
}

/** `wrappedUnder` (§4.3 step 2) and the grant key's state, as stored now. */
export async function keyStatus(sql: SqlLike, n: JwksNames | null, c: SecretConfig, now = Date.now()): Promise<AuthKeyStatus> {
  const gens: number[] = [];
  const grant = readGrantKey(sql);
  let grantKey: AuthKeyStatus["grantKey"] = "absent";
  if (grant) {
    gens.push(generationOf(grant.key));
    grantKey = (await unwrap(c, grant.key).then(() => true, () => false)) ? "ok" : "unreadable";
  }
  const jwk = n ? newestLiveJwk(sql, n, now) : null;
  const inner = jwk && wrappedJwk(jwk.privateKey);
  if (inner) gens.push(generationOf(inner));
  return { grantKey, wrappedUnder: gens.length ? Math.min(...gens) : null };
}

/** The grant key exists and none of the bound generations unwraps it (D-b12): a real gap until an emergency rotation. */
export class GrantKeyUnreadable extends Error {
  constructor() {
    super("GrantKeyUnreadable: the auth grant key cannot be unwrapped with any bound secret generation");
    this.name = "GrantKeyUnreadable";
  }
}

/** Decrypted material of the last answer, by the stored values it came from (a key or grant key change misses it). */
export type SigningKeyMemo = { jwk: string; grant: string; answer: AuthSigningKey };

/**
 * `Auth.signingKey()` (§4.1): the newest live JWT key, minted first through Better Auth (`mint`, which runs its own
 * `resolveSigningKey`) when none is live, decrypted with Better Auth's `symmetricDecrypt`; and the grant key, generated
 * at the first call and wrapped at rest. Returns the memo to keep for the next call.
 */
export async function loadSigningKey(o: {
  sql: SqlLike;
  n: JwksNames | null;
  c: SecretConfig;
  mint: () => Promise<unknown>;
  memo?: SigningKeyMemo | null;
}): Promise<SigningKeyMemo> {
  const { sql, n, c } = o;
  if (!n) throw new Error("auth: no jwks table");
  let jwk = newestLiveJwk(sql, n);
  if (!jwk) {
    await o.mint();
    jwk = newestLiveJwk(sql, n);
    if (!jwk) throw new Error("auth: no live JWT key after minting one");
  }
  let grant = readGrantKey(sql);
  if (!grant) {
    storeGrantKey(sql, (await newGrantKey(c)).row);
    grant = readGrantKey(sql);
    if (!grant) throw new Error("auth: grant key not stored");
  }
  if (o.memo && o.memo.jwk === jwk.privateKey && o.memo.grant === grant.raw) return o.memo;
  const inner = wrappedJwk(jwk.privateKey);
  // `inner` null: a key stored without encryption (`jwks.disablePrivateKeyEncryption`, which Ember never sets).
  const privateJwk = JSON.parse(inner === null ? jwk.privateKey : await unwrap(c, inner)) as JsonWebKey;
  const key = await unwrap(c, grant.key).catch(() => {
    throw new GrantKeyUnreadable();
  });
  return { jwk: jwk.privateKey, grant: grant.raw, answer: { kid: jwk.id, alg: jwk.alg, jwk: privateJwk, grant: { kid: grant.kid, key } } };
}
