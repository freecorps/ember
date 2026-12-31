/**
 * The Auth DO's side of the key handoff (docs/design/auth-refresh.md §2.1, §4.1, §4.3): the grant key `Kr`, the newest
 * live JWT key, their wrapping at rest under the auth secret's generations, and the re-wrap that keeps both readable
 * across `ember keys rotate --auth-secret` (D-b12).
 *
 * No Cloudflare API: the DO hands its `ctx.storage.sql` (tests: `node:sqlite`), so the differential test runs it in
 * Node next to a real `betterAuth`. Wrapping is Better Auth's own `symmetricEncrypt`/`symmetricDecrypt` (the `$ba$<v>$`
 * envelope, or bare hex under the legacy secret alone), so Ember never re-implements it.
 */
import { env as betterAuthEnv } from "@better-auth/core/env";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import type { BetterAuthOptions } from "better-auth";
import type { JSONWebKeySet } from "jose";
import type { SavedHalfway } from "@freecorps/ember-server/turn-guard";
import { tableSpecs, type SqlLike } from "../ddl.ts";
import type { EncryptedStatus } from "../reencrypt.ts";
import { jwtTtlSeconds } from "../settings.ts";
import type { AuthFeedPage, ClaimsVersionRecord } from "./feed.ts";

/** What `Auth.signingKey()` answers (§4.1; `page`, the open feed page, from slice b2). Internal. */
export interface AuthSigningKey {
  /**
   * The open feed page (§4.1), whose safe point `(head, at)` was read before the key and is the key's `(seq, at)`: a
   * snapshot by itself (R9). Read anew for every answer. Absent from a pre-feed Auth DO, when the feed cannot be read,
   * and after three safe points a prune overtook: then the key carries no `(seq, at)`, and the Worker treats the answer
   * like a pre-feed DO's (the DO path) and adopts no snapshot from it.
   */
  page?: AuthFeedPage;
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
  /**
   * `absent`: no grant key yet (it is generated at the first `signingKey()`). `unreadable`: no bound generation unwraps
   * it (a secret deleted or overwritten by hand): no confirmation counts it, and the CLI deletes no generation.
   */
  grantKey: "ok" | "unreadable" | "absent";
  /**
   * The oldest secret generation the DO's live key material (the grant key, the newest live JWT key) is wrapped under,
   * counting only material a bound generation unwraps; 0 for generation 0 and for bare hex (the legacy secret). Null
   * when there is no such material.
   */
  wrappedUnder: number | null;
  /** What else Better Auth encrypted, by generation (#299, `reencrypt.ts`). Absent while only `EMBER_AUTH_SECRET` is bound. */
  encrypted?: EncryptedStatus;
  /** Transactions of the Auth object found saved halfway (docs/design/partial-writes.md §4): its data may be inconsistent. Absent: none. */
  savedHalfway?: SavedHalfway;
  /**
   * From b5, while the DO serves `ember.refresh` mode `"worker"` (§11 row 10): the claims version record with whether
   * its rollout (`open`) and the one before it (`previousOpen`: a bump now drops `cv2`'s unturned grants) are open.
   */
  claimsVersion?: ClaimsVersionRecord & { open: boolean; previousOpen: boolean };
  /** Live sessions, at most `150 · reconfirmAfter` (the count `"auto"` reads, D-b21). */
  sessions?: number;
  /** Reconfirmation renewals per second over the last 10 minutes, and whether that is above 240/s (D-b22). */
  reconfirmRate?: number;
  beyondSupportedScale?: boolean;
  /**
   * #217 Q12: whether this Auth DO issues grant bodies (`/get-session` served in the Worker), and why not when its boot
   * turned it off although the static settings ask for it (Better Auth's resolved options: a plugin's `init`). `ember
   * deploy` compares against this, not the config's `~b` suffix (get-session-worker.md, Q12 as built, q12-16).
   */
  getSession?: { on: boolean; why?: string };
}

/**
 * `rotateJwks`' answer: the Auth DO's public JWKS, plus the generation the readable key material is now wrapped under.
 * `replayed`: the rotation id was already applied (§4.3), so this is the recorded answer of the call that minted.
 * `order: "newest-first"`: the keys come newest first (#298), so the CLI keeps the newest that fit in EMBER_AUTH_JWKS.
 * Absent from an older Auth DO, whose keys come in table order: oldest first in a table no version with #298 touched,
 * the signing key first in one it did (`moveFirst`), so the CLI keeps both ends of such a set.
 */
export type RotatedJwks = JSONWebKeySet & {
  wrappedUnder?: number;
  replayed?: true;
  order?: "newest-first";
  /**
   * `rotateJwks({ emergency: true })` (§4.3): the confirmation that the emergency rotation ran (an answer without it, from
   * an older Auth DO or a lazy entry point that dropped the argument, is a failure), the kids it deleted and the new
   * grant key's `kid` (absent when there was no grant key to replace).
   */
  emergency?: true;
  deletedKids?: string[];
  grantKid?: string;
};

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

/** Better Auth's placeholder secret (`utils/constants.mjs`): never a legacy secret. */
const DEFAULT_SECRET = "better-auth-secret-12345678901234567890";

/** Better Auth's `parseSecretsEnv` (`BETTER_AUTH_SECRETS`: `"<version>:<secret>,..."`, newest first). */
function secretsOfEnv(v: string | undefined): Array<{ version: number; value: string }> | null {
  if (!v) return null;
  return v.split(",").map((entry) => {
    const e = entry.trim();
    const i = e.indexOf(":");
    if (i === -1) throw new Error("auth: invalid BETTER_AUTH_SECRETS entry");
    return { version: parseInt(e.slice(0, i), 10), value: e.slice(i + 1).trim() };
  });
}

/**
 * The secret config Better Auth's `createAuthContext` builds (`buildSecretConfig`), rule for rule: `options.secrets`,
 * else `BETTER_AUTH_SECRETS`; the legacy secret from `options.secret`, `BETTER_AUTH_SECRET` or `AUTH_SECRET`, never
 * the placeholder; without versioned secrets, the legacy one (or the placeholder). For the boot, which must not
 * initialize Better Auth; everywhere else the DO reads `(await auth.$context).secretConfig` itself.
 */
export function secretConfigOf(options: Pick<BetterAuthOptions, "secret" | "secrets">, env: Record<string, string | undefined> = betterAuthEnv): SecretConfig {
  const secrets = options.secrets ?? secretsOfEnv(env.BETTER_AUTH_SECRETS);
  const legacy = options.secret || env.BETTER_AUTH_SECRET || env.AUTH_SECRET || "";
  if (!secrets?.length) return legacy || DEFAULT_SECRET;
  const keys = new Map<number, string>();
  for (const s of secrets) keys.set(parseInt(String(s.version), 10), s.value);
  return { keys, currentVersion: parseInt(String(secrets[0]!.version), 10), ...(legacy && legacy !== DEFAULT_SECRET ? { legacySecret: legacy } : {}) };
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

/**
 * `_ember_auth_meta` key of the grant key (§2.1): `{ kid, key, prev? }`, `key` wrapped under the newest generation the
 * last re-wrap knew, `prev` the envelope that re-wrap read it from (D-b12). `prev` is what keeps `Kr` when the value of
 * `EMBER_AUTH_SECRET_R<n>` changes after a re-wrap under it (two rotations at once, or a secret overwritten by hand):
 * `key` no longer unwraps, `prev` (under the generation before, which the CLI keeps) does, and the next re-wrap reads it.
 */
export const GRANT_KEYS_META = "grant_keys";
const META = `"_ember_auth_meta"`;

type GrantRow = { kid: string; key: string; prev?: string; raw: string };

export function readGrantKey(sql: SqlLike): GrantRow | null {
  const row = sql.exec(`SELECT "value" FROM ${META} WHERE "key" = ?`, GRANT_KEYS_META).toArray()[0];
  if (!row || typeof row.value !== "string") return null;
  try {
    const v = JSON.parse(row.value) as { kid?: unknown; key?: unknown; prev?: unknown };
    if (typeof v.kid !== "string" || typeof v.key !== "string") return null;
    return { kid: v.kid, key: v.key, ...(typeof v.prev === "string" ? { prev: v.prev } : {}), raw: row.value };
  } catch {
    return null;
  }
}

/** The grant key, from `key`, else from `prev`; null when no bound generation unwraps either. */
async function unwrapGrant(c: SecretConfig, g: GrantRow): Promise<{ key: string; from: string } | null> {
  for (const from of g.prev === undefined ? [g.key] : [g.key, g.prev]) {
    const key = await unwrap(c, from).catch(() => null);
    if (key !== null) return { key, from };
  }
  return null;
}

/** The grant key, unwrapped (`key`, else `prev`); null when none is stored; `GrantKeyUnreadable` when no bound generation unwraps it. */
export async function readableGrantKey(sql: SqlLike, c: SecretConfig): Promise<{ kid: string; key: string; raw: string } | null> {
  const g = readGrantKey(sql);
  if (!g) return null;
  const read = await unwrapGrant(c, g);
  if (!read) throw new GrantKeyUnreadable();
  return { kid: g.kid, key: read.key, raw: g.raw };
}

/** The private JWK inside a `jwks.privateKey` value when a bound generation unwraps it, else null. */
async function readableJwk(c: SecretConfig, inner: string): Promise<string | null> {
  return unwrap(c, inner).catch(() => null);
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

/**
 * `_ember_auth_meta` key of the last rotation that carried an id (`ember keys rotate` sends one per run, §4.3):
 * `{ id, before }`, every kid before it minted, written before it mints. One row: rotations must not run concurrently,
 * so only the latest id can come back.
 */
const LAST_ROTATION_META = "last_rotation";

type RotationRecord = { id: string; before: string[] };

function readRotation(sql: SqlLike): RotationRecord | null {
  const row = sql.exec(`SELECT "value" FROM ${META} WHERE "key" = ?`, LAST_ROTATION_META).toArray()[0];
  if (!row || typeof row.value !== "string") return null;
  try {
    const v = JSON.parse(row.value) as { id?: unknown; before?: unknown };
    if (typeof v.id !== "string" || !Array.isArray(v.before) || !v.before.every((k) => typeof k === "string")) return null;
    return { id: v.id, before: v.before as string[] };
  } catch {
    return null;
  }
}

/**
 * A key rotation, idempotent per `rotationId` (§4.3): the first call with an id records every kid before it mints; a
 * call with that id that finds a kid the record lacks (the rotation committed, whether or not its answer got out, the
 * object restarted or not) mints nothing and answers `replayed`; one that finds none (it stopped before its mint)
 * mints. The answer is always computed now, never a stored copy: a rotation without an id that ran in between (the
 * dashboard's) is in its `keys`. Ember deletes only `jwks` rows past their grace period and, at a boot that finds
 * them, the rows no version before #298 published (`maintainJwks`, `rotateJwkRows`), which never adds a kid, so a kid that appeared after the
 * record is this rotation's or a later one's (Better Auth mints on its own only when no key is live, and every rotation
 * retires the live keys first), and no old key is left signing. Without an id, a rotation as before. The caller runs
 * one call at a time.
 */
export async function rotateOnce(o: {
  sql: SqlLike;
  rotationId: string | undefined;
  /** Every kid the `jwks` table holds. */
  kids(): string[];
  /** Retires the live keys and mints one. */
  rotate(): Promise<void>;
  /** The answer once the new key exists. */
  answer(): Promise<RotatedJwks>;
  /**
   * Puts the table in order before every answer (`settleJwks`: the signing key first, the mark), the replayed one
   * included: a call that minted but failed before its own ordering step is retried with the same id, and the retry
   * replays (#298).
   */
  settle?(): void;
}): Promise<RotatedJwks> {
  const id = o.rotationId;
  if (id !== undefined) {
    const seen = readRotation(o.sql);
    if (seen?.id === id) {
      const before = new Set(seen.before);
      if (o.kids().some((k) => !before.has(k))) {
        o.settle?.();
        return { ...(await o.answer()), replayed: true };
      }
    } else {
      o.sql.exec(`INSERT OR REPLACE INTO ${META} ("key", "value") VALUES (?, ?)`, LAST_ROTATION_META, JSON.stringify({ id, before: o.kids() } satisfies RotationRecord));
    }
  }
  await o.rotate();
  o.settle?.();
  return o.answer();
}

/** Every kid the `jwks` table holds (SQL, not the adapter: no row limit). */
export function allKids(sql: SqlLike, n: JwksNames): string[] {
  return sql.exec(`SELECT ${qi(n.id)} AS "id" FROM ${qi(n.table)}`).toArray().map((r) => String(r.id));
}

/** Physical names of the `jwks` model's columns the key reads use, or null when the model is missing. */
export type JwksNames = {
  table: string;
  id: string;
  privateKey: string;
  alg: string | undefined;
  createdAt: string;
  expiresAt: string | undefined;
  /** `id` is an `INTEGER PRIMARY KEY` (`generateId: "serial"`), so it is the rowid itself. */
  idIsRowid: boolean;
};

export function jwksNames(options: BetterAuthOptions): JwksNames | null {
  const t = tableSpecs(options).find((x) => x.key === "jwks");
  if (!t) return null;
  const col = (f: string) => t.columns.find((c) => c.field === f)?.name;
  const id = col("id");
  const privateKey = col("privateKey");
  const createdAt = col("createdAt");
  if (!id || !privateKey || !createdAt) return null;
  const idCol = t.columns.find((c) => c.field === "id");
  return { table: t.name, id, privateKey, alg: col("alg"), createdAt, expiresAt: col("expiresAt"), idIsRowid: idCol?.sqlType === "INTEGER" && idCol.primaryKey === true };
}

const qi = (s: string) => `"${s.replaceAll('"', '""')}"`;

export type JwkRow = { id: string; alg: string; privateKey: string };

/**
 * How long `/jwks` keeps publishing a key past its `expiresAt` (ms): the `jwks.gracePeriod` of the jwt plugin in
 * `options`, computed with Better Auth's own expression (`plugins/jwt/index.mjs`: `(gracePeriod ?? 2592e3) * 1e3`, 30
 * days by default; Ember's `jwt()` sets none), so a value Better Auth reads oddly is read the same way here.
 */
export function jwksGraceMs(options: BetterAuthOptions): number {
  const jwt = (options.plugins ?? []).find((p) => p.id === "jwt") as { options?: { jwks?: { gracePeriod?: unknown } } } | undefined;
  return ((jwt?.options?.jwks?.gracePeriod ?? 2592e3) as number) * 1e3;
}

/**
 * The lifetime of a JWT the jwt plugin in `options` signs (ms): its `jwt.expirationTime` (Ember always sets one,
 * `ember.jwtTtl`, default `"5m"`; Better Auth's default `"15m"` otherwise), read as Better Auth reads a duration
 * (`jwtTtlSeconds`). Null when it is not a duration (a number is an absolute `exp`): no lifetime bounds its tokens.
 */
export function jwksTokenTtlMs(options: BetterAuthOptions): number | null {
  const jwt = (options.plugins ?? []).find((p) => p.id === "jwt") as { options?: { jwt?: { expirationTime?: unknown } } } | undefined;
  const s = jwtTtlSeconds(jwt?.options?.jwt?.expirationTime ?? "15m");
  return s === null ? null : s * 1000;
}

type KeyTimes = { id: string; createdAt: number; expiresAt: number | null; pos: number };

/** Every row's id, times and position (SQL, rowid order). Only on the bounded table: after the boot's recovery (#298). */
function keyTimes(sql: SqlLike, n: JwksNames): KeyTimes[] {
  return sql
    .exec(`SELECT ${qi(n.id)} AS id, ${qi(n.createdAt)} AS createdAt, ${n.expiresAt ? qi(n.expiresAt) : "NULL"} AS expiresAt FROM ${qi(n.table)} ORDER BY rowid`)
    .toArray()
    .map((r, pos) => ({
      pos,
      id: String(r.id),
      createdAt: new Date(r.createdAt as string).getTime(),
      expiresAt: r.expiresAt === null || r.expiresAt === undefined ? null : new Date(r.expiresAt as string).getTime(),
    }));
}

/** A key `/jwks` publishes at `now`: `getJwks`' own filter (`!expiresAt || expiresAt + grace > now`). */
const isPublished = (k: KeyTimes, graceMs: number, now: number) => k.expiresAt === null || k.expiresAt + graceMs > now;

/** The kids `/jwks` publishes at `now`, read with SQL (no row limit). */
export function publishedKids(sql: SqlLike, n: JwksNames, graceMs: number, now = Date.now()): string[] {
  return keyTimes(sql, n)
    .filter((k) => isPublished(k, graceMs, now))
    .map((k) => k.id);
}

/**
 * The kids the table publishes at `now` that a JWKS answer lacks (#298): `rotateJwks` refuses to answer an incomplete
 * set. Read after the answer: the set only shrinks with time, and Better Auth mints nothing while a key is live, so a
 * complete answer never lacks one.
 */
export function missingKids(answer: JSONWebKeySet, sql: SqlLike, n: JwksNames, graceMs: number, now = Date.now()): string[] {
  const have = new Set(answer.keys.map((k) => k.kid));
  return publishedKids(sql, n, graceMs, now).filter((kid) => !have.has(kid));
}

/**
 * A JWKS that says its keys come newest first (#298), in the set itself: whoever relays it (the Worker's `/jwks`, the
 * runtime's rotation endpoint) carries the order with the keys, and a set without it is in an unknown order.
 */
export type OrderedJwks = JSONWebKeySet & { order?: "newest-first" };

/**
 * The JWKS with its keys newest first, marked `order: "newest-first"` (live keys ahead, then `createdAt` descending; a tie goes to the lower rowid,
 * as in Better Auth's stable sort over the table order, so the signing key leads; unknown kids last, in their order):
 * what the Auth DO answers, so `ember keys rotate` and `ember deploy` can keep the newest keys that fit in
 * `EMBER_AUTH_JWKS` (5 KB, contracts.md "Key rotation").
 */
export function newestFirst(set: JSONWebKeySet, sql: SqlLike, n: JwksNames, now = Date.now()): OrderedJwks {
  const times = new Map(keyTimes(sql, n).map((k) => [k.id, k]));
  const rank = (kid: string | undefined) => {
    const k = kid === undefined ? undefined : times.get(kid);
    if (!k) return { live: 0, at: -Infinity, pos: Infinity };
    return { live: k.expiresAt === null || k.expiresAt > now ? 1 : 0, at: Number.isNaN(k.createdAt) ? -Infinity : k.createdAt, pos: k.pos };
  };
  const keys = set.keys.map((k, i) => ({ k, i, r: rank(k.kid) }));
  const cmp = (x: number, y: number) => (x === y ? 0 : x < y ? -1 : 1);
  keys.sort((a, b) => b.r.live - a.r.live || cmp(b.r.at, a.r.at) || cmp(a.r.pos, b.r.pos) || a.i - b.i);
  return { ...set, keys: keys.map((x) => x.k), order: "newest-first" };
}

/**
 * Rows a boot, a rotation or a drain batch deletes at most per table (past-grace keys, the unpublished keys of the
 * recovery): every statement of the pass stays bounded, so a table of any size never holds the object past its CPU or
 * memory limits; what is left goes at the next boot, rotation or drain batch.
 */
export const JWKS_BATCH = 10_000;

/**
 * Rows a whole-table read returned before #298, in rowid order: the only keys any version before it published or
 * verified with (`jwksReadLimit`).
 */
const PUBLISHED_BEFORE_298 = 100;

/**
 * How many `jwks` rows a version before #298 read (#298), for the recovery's boundary and the `serial` rollback rule:
 * Better Auth's adapter factory gave a whole-table read `advanced.database.defaultFindManyLimit ?? 100`, and Ember has
 * passed `advanced` through since 0.1.0. A larger configured limit published that many rows; a smaller one (or one that
 * is not a number) published fewer, so 100 stays safe (more rows kept). Null: every row was read (a negative limit is
 * no `LIMIT` in SQLite; an infinite one), so no row went unpublished.
 */
export function jwksReadLimit(options: BetterAuthOptions): number | null {
  const v = (options.advanced?.database as { defaultFindManyLimit?: unknown } | undefined)?.defaultFindManyLimit;
  if (typeof v !== "number" || Number.isNaN(v)) return PUBLISHED_BEFORE_298;
  if (v < 0 || v === Number.POSITIVE_INFINITY) return null;
  return Math.max(PUBLISHED_BEFORE_298, Math.floor(v));
}
/**
 * `_ember_auth_meta` key: the highest `jwks` rowid this version has accounted for (#298). A row above it was appended
 * by another version (a version before #298, or one rolled back to; absent: every row is). Raised only where every
 * row up to the new value is known: by a boot pass that completed (its recovery moved out every row another version
 * appended past the rows it read), and by `noteJwksRowid` under `generateId: "serial"` when the key just minted is the
 * one row above it (Ember's adapter gives every other key it inserts the table's lowest rowid). Everywhere else it is
 * only lowered to the table's highest rowid (a rotation's prune, `settleJwks`), so a row appended later is above it.
 */
export const JWKS_ROWID_META = "jwks_rowid";
/**
 * `_ember_auth_meta` key, under `generateId: "serial"` only: the highest `jwks` rowid (the kid) there was when rows were
 * last deleted: by a prune, a recovery or an emergency rotation (#217 b4). SQLite hands an emptied table's next row rowid
 * 1 again, so Ember's adapter inserts a `jwks` key above it (`jwksRowidFloor`, the `rowidFloor` hook): a deleted kid never
 * names a new key.
 */
export const JWKS_ID_FLOOR_META = "jwks_id_floor";
/**
 * `_ember_auth_meta` key: the lowest `jwks` rowid every version that may run next has seen (#298). A key Ember's adapter
 * inserts below it (at the table's lowest rowid) lowers it when no row is above the mark (no other version has run
 * since every row was accounted for, so any that runs next sees the key; a Durable Object runs one version at a time),
 * and so does `settleJwks`; a completed boot pass sets it to the table's lowest rowid. Otherwise (a boot pass failed,
 * and a rolled-back version's rows wait above the mark) it stays: the recovery does not count the rows below it among
 * the ones such a version read, which keeps a few more rows, never fewer than it published. Absent: 1, below which a
 * version before #298 never wrote.
 */
export const JWKS_FRONT_META = "jwks_front";
/**
 * `_ember_auth_meta` key: the kids this version signed with or minted while rows no completed boot pass has accounted
 * for were in the table (#298; a JSON array): a boot pass failed (or none has completed yet), and a rolled-back
 * version's rows may wait above the mark. Such a key can be one of those rows (the rolled-back version's newest key,
 * which this version then signs with) or, under `generateId: "serial"`, a key this version appended after them; it
 * signed tokens that are still valid, so the recovery keeps it with its grace period like any published key. Written
 * by a rotation (the keys it is about to retire) and by `noteJwksRowid`; cleared by the next completed boot pass.
 */
export const JWKS_SIGNED_META = "jwks_signed";
/**
 * Name prefix of the tables a recovery moves the old `jwks` to: each recovery renames it to a fresh
 * `<prefix>_<n>` (one may still be draining when the next runs), drained oldest first, `JWKS_BATCH` rows per boot,
 * rotation and drain batch (`unpublishedJwksTables`).
 */
export const UNPUBLISHED_JWKS_PREFIX = "_ember_jwks_unpublished";
/**
 * Clock-skew leeway of Ember's JWT verifiers, added to a token's lifetime when deciding that every token a key signed
 * has expired: they allow none (jose's `jwtVerify` without `clockTolerance`, `verify-core.ts`), so 60 s of margin.
 */
export const JWT_LEEWAY_MS = 60_000;

/** What a `jwks` pass did (`maintainJwks` at boot, `rotateJwkRows`). */
export type JwksMaintenance = {
  /**
   * The recovery (#298), when it moved rows: the rows kept in `jwks`, the rows moved out to be deleted. Under
   * `generateId: "serial"`, `dropped`: the kid of the one expired key deleted so the signing key stays within the rows a
   * rollback reads (`jwksReadLimit`); `overLimit`: none could be (no retired key whose every token has expired), so the
   * signing key is the row just past them.
   */
  recovered?: { kept: number; unpublished: number; dropped?: string; overLimit?: true };
  /** Live keys retired. */
  retired: number;
  /** Rows deleted past `expiresAt` + the grace period. */
  pruned: number;
  /** Rows of the recovery's unpublished table deleted by this pass. */
  drained: number;
  /** The unpublished table still holds rows (`drainJwks` takes the next batch). */
  undrained?: true;
  /**
   * `generateId: "serial"` and the table holds as many rows as a rollback reads (`jwksReadLimit`, this number) or more:
   * the id is the rowid, so the signing key cannot be moved first, and a version before #298 (a rollback) would miss it
   * or lose it at its first rotation.
   */
  serialRollbackUnsafe?: number;
  error?: string;
};

const one = (sql: SqlLike, q: string, ...params: unknown[]) => sql.exec(q, ...params).toArray()[0];
const count = (sql: SqlLike, q: string, ...params: unknown[]) => Number(one(sql, q, ...params)?.n ?? 0);
/** `expiresAt` stored as ISO text (what Ember's adapter writes for a Date), so SQL compares it as text. */
const iso = (ms: number) => new Date(ms).toISOString();
/** Live (`!expiresAt || expiresAt > now`, `getLatestKeyByAlg`'s filter), one `?` for now's ISO text. */
const liveWhere = (n: JwksNames & { expiresAt: string }) => `(${qi(n.expiresAt)} IS NULL OR ${qi(n.expiresAt)} > ?)`;

/** The recoveries' tables still to drain (`UNPUBLISHED_JWKS_PREFIX`), oldest first. */
export function unpublishedJwksTables(sql: SqlLike): string[] {
  const p = `${UNPUBLISHED_JWKS_PREFIX}_`;
  return sql
    .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, ?) = ?`, p.length, p)
    .toArray()
    .map((r) => String(r.name))
    .filter((name) => /^\d+$/.test(name.slice(p.length)))
    .sort((a, b) => Number(a.slice(p.length)) - Number(b.slice(p.length)));
}

/**
 * The newest live key of each algorithm (a row without `alg` counts as `EdDSA`, Ember's only one), the default's first:
 * `createdAt` descending, ties to the lower rowid, as Better Auth sorts its read (`newestLiveJwk` picks the same row).
 * One `ORDER BY … LIMIT 1` per algorithm: SQLite keeps one row in its sorter, so memory stays bounded on a table of any
 * size (a window function would sort every live row).
 */
function newestLivePerAlg(sql: SqlLike, n: JwksNames & { expiresAt: string }, nowIso: string): string[] {
  const t = qi(n.table);
  const alg = n.alg ? `COALESCE(${qi(n.alg)}, 'EdDSA')` : `'EdDSA'`;
  const algs = sql
    .exec(`SELECT DISTINCT ${alg} AS alg FROM ${t} WHERE ${liveWhere(n)}`, nowIso)
    .toArray()
    .map((r) => String(r.alg))
    .sort((a, b) => (a === "EdDSA" ? -1 : b === "EdDSA" ? 1 : a < b ? -1 : a > b ? 1 : 0));
  const ids: string[] = [];
  for (const a of algs) {
    const r = one(sql, `SELECT ${qi(n.id)} AS id FROM ${t} WHERE ${liveWhere(n)} AND ${alg} = ? ORDER BY ${qi(n.createdAt)} DESC, rowid ASC LIMIT 1`, nowIso, a);
    if (r) ids.push(String(r.id));
  }
  return ids;
}

/**
 * Gives the key with this id the table's lowest rowid (#298), so a version before #298, whose whole-table reads return
 * the first `jwksReadLimit` rows (100 by default) in rowid order, still finds the key it must sign with and publish
 * (a rollback). Not when `id` is the rowid (`generateId: "serial"`): changing it would change the kid. Writes nothing
 * when it is already first.
 */
function moveFirst(sql: SqlLike, n: JwksNames, id: string): void {
  if (n.idIsRowid) return;
  const t = qi(n.table);
  if (count(sql, `SELECT COUNT(*) AS n FROM ${t} WHERE ${qi(n.id)} = ? AND rowid > (SELECT MIN(rowid) FROM ${t})`, id) === 0) return;
  sql.exec(`UPDATE ${t} SET rowid = (SELECT MIN(rowid) FROM ${t}) - 1 WHERE ${qi(n.id)} = ?`, id);
}

/**
 * A list of ids bound as one parameter (a JSON array), for `id IN (SELECT value FROM json_each(?))`: Durable Object SQL
 * allows at most 100 parameters per statement, and a list (`JWKS_SIGNED_META`, the keepers) has no fixed length.
 * SQLite applies the column's affinity to the values, so a serial id given as text matches its integer.
 */
const IDS = `(SELECT value FROM json_each(?))`;
const idsParam = (ids: readonly string[]) => JSON.stringify(ids);

/** Retires (`expiresAt = now`) the live keys, all of them or all but `keep`; set-based. */
function retire(sql: SqlLike, n: JwksNames & { expiresAt: string }, nowIso: string, keep: string[]): number {
  const where = `${liveWhere(n)} AND ${qi(n.id)} NOT IN ${IDS}`;
  const c = count(sql, `SELECT COUNT(*) AS n FROM ${qi(n.table)} WHERE ${where}`, nowIso, idsParam(keep));
  if (c) sql.exec(`UPDATE ${qi(n.table)} SET ${qi(n.expiresAt)} = ? WHERE ${where}`, nowIso, nowIso, idsParam(keep));
  return c;
}

/**
 * Deletes up to `JWKS_BATCH` rows `/jwks` no longer publishes (`expiresAt + grace <= now`): such a key signs nothing and
 * no verifier fed by `/jwks` accepts it. A grace period Better Auth would never end (not finite) deletes nothing.
 */
function prune(sql: SqlLike, n: JwksNames & { expiresAt: string }, graceMs: number, now: number): number {
  const cutoff = now - graceMs;
  if (!Number.isFinite(cutoff)) return 0;
  const sel = `SELECT rowid FROM ${qi(n.table)} WHERE ${qi(n.expiresAt)} IS NOT NULL AND ${qi(n.expiresAt)} <= ? LIMIT ${JWKS_BATCH}`;
  const c = count(sql, `SELECT COUNT(*) AS n FROM (${sel})`, iso(cutoff));
  if (c) {
    keepKid(sql, n);
    sql.exec(`DELETE FROM ${qi(n.table)} WHERE rowid IN (${sel})`, iso(cutoff));
  }
  return c;
}

/**
 * Deletes up to `JWKS_BATCH` rows of the oldest recovery's unpublished table, and drops it once empty. The table has no
 * trigger, index or view (`recover` moves them to the new `jwks`), so nothing fires. `left`: rows remain to drain.
 */
function drain(sql: SqlLike): { drained: number; left: boolean } {
  const tables = unpublishedJwksTables(sql);
  const name = tables[0];
  if (name === undefined) return { drained: 0, left: false };
  const t = qi(name);
  const sel = `SELECT rowid FROM ${t} LIMIT ${JWKS_BATCH}`;
  const c = count(sql, `SELECT COUNT(*) AS n FROM (${sel})`);
  if (c) sql.exec(`DELETE FROM ${t} WHERE rowid IN (${sel})`);
  if (one(sql, `SELECT 1 AS x FROM ${t} LIMIT 1`)) return { drained: c, left: true };
  sql.exec(`DROP TABLE ${t}`);
  return { drained: c, left: tables.length > 1 };
}

/**
 * One drain batch outside a boot or rotation (#298): the Auth DO runs it on its own traffic, at most once a minute,
 * while the unpublished table holds rows, so it is deleted in ⌈rows / JWKS_BATCH⌉ minutes of traffic (an idle object is
 * evicted, and its next boot drains). Never throws: a failure is answered for the caller to log, and rolled back.
 */
export function drainJwks(o: { sql: SqlLike; transaction: (fn: () => void) => void }): { drained: number; left: boolean; error?: string } {
  let r = { drained: 0, left: false };
  try {
    o.transaction(() => {
      r = drain(o.sql);
    });
    return r;
  } catch (e) {
    return { drained: 0, left: true, error: e instanceof Error ? e.message : String(e) };
  }
}

const readMeta = (sql: SqlLike, key: string): number | null => {
  const r = one(sql, `SELECT "value" FROM ${META} WHERE "key" = ?`, key);
  return r ? Number(r.value) : null;
};
const setMeta = (sql: SqlLike, key: string, v: number) => {
  if (readMeta(sql, key) !== v) sql.exec(`INSERT OR REPLACE INTO ${META} ("key", "value") VALUES (?, ?)`, key, String(v));
};
const maxRowid = (sql: SqlLike, n: JwksNames) => Number(one(sql, `SELECT MAX(rowid) AS r FROM ${qi(n.table)}`)?.r ?? 0);
/** Before `jwks` rows go: their kids are kept (`JWKS_ID_FLOOR_META`), under serial ids only. */
function keepKid(sql: SqlLike, n: JwksNames): void {
  if (!n.idIsRowid) return;
  const max = maxRowid(sql, n);
  if (max > (readMeta(sql, JWKS_ID_FLOOR_META) ?? 0)) setMeta(sql, JWKS_ID_FLOOR_META, max);
}
/** The rowid a new serial `jwks` key must go above (`JWKS_ID_FLOOR_META`); `null` for text ids or before any row was deleted. */
export const jwksRowidFloor = (sql: SqlLike, n: JwksNames | null): number | null => (n?.idIsRowid ? readMeta(sql, JWKS_ID_FLOOR_META) : null);
/**
 * At the end of a boot pass that completed (recovery included): every row is accounted for, so the mark is the table's
 * highest rowid (0 when empty) and the front its lowest (1 when empty). Each written only when it changes.
 */
function markAll(sql: SqlLike, n: JwksNames): void {
  setMeta(sql, JWKS_ROWID_META, maxRowid(sql, n));
  setFront(sql, minRowid(sql, n));
  if (readSigners(sql).length) sql.exec(`DELETE FROM ${META} WHERE "key" = ?`, JWKS_SIGNED_META);
}
/** The kids recorded in `JWKS_SIGNED_META`. */
function readSigners(sql: SqlLike): string[] {
  const r = one(sql, `SELECT "value" FROM ${META} WHERE "key" = ?`, JWKS_SIGNED_META);
  if (!r) return [];
  try {
    const v: unknown = JSON.parse(String(r.value));
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
/** Rows no completed boot pass has accounted for may be in the table: no mark yet, or a row above it. */
const unaccounted = (sql: SqlLike, n: JwksNames) => {
  const mark = readMeta(sql, JWKS_ROWID_META);
  return mark === null || !!one(sql, `SELECT 1 AS x FROM ${qi(n.table)} WHERE rowid > ? LIMIT 1`, mark);
};
/** Records `ids` in `JWKS_SIGNED_META` while the table is `unaccounted` (only then can a recovery move them out). */
function noteSigners(sql: SqlLike, n: JwksNames, ids: string[]): void {
  if (!ids.length || !unaccounted(sql, n)) return;
  const known = readSigners(sql);
  const next = [...known, ...ids.filter((id) => !known.includes(id))];
  if (next.length !== known.length) sql.exec(`INSERT OR REPLACE INTO ${META} ("key", "value") VALUES (?, ?)`, JWKS_SIGNED_META, JSON.stringify(next));
}
const minRowid = (sql: SqlLike, n: JwksNames) => Number(one(sql, `SELECT COALESCE(MIN(rowid), 1) AS r FROM ${qi(n.table)}`)?.r ?? 1);
/** The front (`JWKS_FRONT_META`, absent: 1), written only when it changes. */
const setFront = (sql: SqlLike, v: number) => {
  if ((readMeta(sql, JWKS_FRONT_META) ?? 1) !== v) sql.exec(`INSERT OR REPLACE INTO ${META} ("key", "value") VALUES (?, ?)`, JWKS_FRONT_META, String(v));
};
/**
 * The front lowered to the table's lowest rowid when no row is above the mark: every row is accounted for, so a version
 * that runs next sees every key this one inserted first. Not before the first completed boot pass (no mark).
 */
function lowerFront(sql: SqlLike, n: JwksNames): void {
  const mark = readMeta(sql, JWKS_ROWID_META);
  if (mark === null || one(sql, `SELECT 1 AS x FROM ${qi(n.table)} WHERE rowid > ? LIMIT 1`, mark)) return;
  const min = minRowid(sql, n);
  if (min < (readMeta(sql, JWKS_FRONT_META) ?? 1)) setFront(sql, min);
}
/**
 * The mark lowered to the table's highest rowid when rows above it are gone (a prune deletes the highest rowids, since
 * Ember inserts at the lowest): SQLite gives the next appended row `MAX(rowid) + 1`, which must stay above the mark.
 * Never raised, never created: rows above it may be another version's that no boot has checked yet.
 */
function lowerMark(sql: SqlLike, n: JwksNames): void {
  const mark = readMeta(sql, JWKS_ROWID_META);
  if (mark === null) return;
  const max = maxRowid(sql, n);
  if (mark > max) setMeta(sql, JWKS_ROWID_META, max);
}

/**
 * Ember's adapter inserted the `jwks` key `id` (the Auth DO's `onCreate`, in the insert's transaction). At the
 * table's lowest rowid (a text id): the front is lowered to it (`lowerFront`). Appended (`generateId: "serial"`: the id
 * is the rowid): the mark is raised to it when it is the one row above the mark, so the next boot does not take the key
 * for another version's; not when other rows are above it (another version's, which only a boot may judge), nor before
 * the first completed boot pass (no mark): then the key is recorded instead (`JWKS_SIGNED_META`), and the recovery
 * keeps it.
 */
export function noteJwksRowid(sql: SqlLike, n: JwksNames, id: unknown): void {
  if (typeof id !== "string" && typeof id !== "number") return;
  const at = one(sql, `SELECT rowid AS r FROM ${qi(n.table)} WHERE ${qi(n.id)} = ?`, id);
  if (!at) return;
  const rowid = Number(at.r);
  const mark = readMeta(sql, JWKS_ROWID_META);
  if (mark !== null && rowid <= mark) return lowerFront(sql, n);
  if (mark !== null && count(sql, `SELECT COUNT(*) AS n FROM ${qi(n.table)} WHERE rowid > ?`, mark) === 1) return setMeta(sql, JWKS_ROWID_META, rowid);
  // Appended while rows no completed pass has accounted for are there (or before the first): a key this version
  // signs with, which the next recovery keeps (`JWKS_SIGNED_META`).
  noteSigners(sql, n, [String(id)]);
}

type Dependent = { type: string; name: string; sql: string; at: number };
/** Objects SQLite or the Durable Object runtime own: never dropped or created again. */
const RESERVED_OBJECT = /^(?:sqlite_|_cf_)/i;
const reEscape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Whether `text` (an object's SQL) names the identifier `name`: quoted (`"name"`, `[name]`, `` `name` ``) or bare on
 * identifier boundaries, case-insensitively, outside string literals. A name inside another identifier (`v` in
 * `overview`) or in a string (`'v'`) is not a reference.
 */
function namesIdentifier(text: string, name: string): boolean {
  const t = text.replace(/'(?:[^']|'')*'/g, "''").toLowerCase();
  const id = name.toLowerCase();
  const quoted = new RegExp(`"${reEscape(id.replace(/"/g, '""'))}"|\\[${reEscape(id)}\\]|\`${reEscape(id.replace(/`/g, "``"))}\``);
  if (quoted.test(t)) return true;
  return new RegExp(`(?:^|[^a-z0-9_$\\u0080-\\uffff"\\[\`])${reEscape(id)}(?:$|[^a-z0-9_$\\u0080-\\uffff"\\]\`])`).test(t);
}
/**
 * The schema objects that depend on `table`, other than the table itself: its indexes and triggers, the triggers and
 * views whose SQL names it, then, transitively, the triggers and views whose SQL names one of those views (with
 * `legacy_alter_table` off, `ALTER TABLE … RENAME` checks every view and trigger, so one left behind on a dropped view
 * would fail the rename). Matched as an identifier (`namesIdentifier`), never as a substring; `sqlite_*` and `_cf_*`
 * objects are never touched. `at`: its place in `sqlite_master`, the order it was created in, so creating them again in that order
 * never names an object not yet there.
 */
function dependents(sql: SqlLike, table: string): Dependent[] {
  const found = new Map<string, Dependent>();
  let names = [table];
  while (names.length) {
    const next: string[] = [];
    for (const name of names) {
      const rows = sql
        .exec(
          `SELECT rowid AS at, type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('index', 'trigger', 'view') AND (tbl_name = ? OR instr(lower(sql), lower(?)) > 0)`,
          name,
          name,
        )
        .toArray();
      for (const r of rows) {
        const d = { type: String(r.type), name: String(r.name), sql: String(r.sql), at: Number(r.at) };
        if (d.name === table || found.has(d.name) || RESERVED_OBJECT.test(d.name)) continue;
        // `instr` only narrows the scan: an object depends on `name` when it is on it or names it as an identifier.
        if (String(r.tbl_name) !== name && !namesIdentifier(d.sql, name)) continue;
        found.set(d.name, d);
        if (d.type === "view") next.push(d.name);
      }
    }
    names = next;
  }
  return [...found.values()].sort((a, b) => a.at - b.at);
}

/**
 * #298's recovery, at every boot whose table calls for it: a version before #298 read `jwks` as its first `limit` rows
 * by rowid (`jwksReadLimit`: 100 unless `defaultFindManyLimit` says more; `/jwks`, JWT verification, signing,
 * `EMBER_AUTH_JWKS`), and never deleted or moved a row, so a row it appended past them was never published by it, nor
 * by this version (above the mark: written after this version last accounted for the table), and no token it signed
 * ever verified: the keys the truncated reads minted, one per signature. Runs when such a row exists (past the first
 * `limit` rows counted from the front, `JWKS_FRONT_META`, and above the mark; absent mark: the first boot of a version
 * with #298, every row): two lookups on the rowid. Whatever failed or rotated since the last completed boot pass, the
 * mark has not been raised over such rows (`JWKS_ROWID_META`), so the next pass that completes moves them out. Those
 * rows are moved out in O(1) (the table renamed to a fresh `UNPUBLISHED_JWKS_PREFIX` name, so an earlier recovery's
 * table still draining is no obstacle, and `jwks` recreated with its own DDL), and `jwks` gets back the newest live key
 * of each algorithm, first, then every other row (the keys those versions published, which keep their grace period,
 * and this version's). Every read of `jwks` is then bounded at once, whatever the outage left; the moved table is
 * deleted in batches (`drain`). The indexes, triggers and views that depend on `jwks`, transitively (`dependents`), are
 * dropped before the rename and created again after the copy: they stay on `jwks` and none fires for the copy or the
 * drain.
 *
 * Under `generateId: "serial"` the rows keep their ids, so the signing key keeps its place: when it would be the row
 * just past the first `limit`, a rollback would miss it, so the oldest retired key below it whose every token has
 * expired (`expiresAt` + `tokenTtlMs` + `JWT_LEEWAY_MS` ≤ now) is deleted, and only that one; none such: `overLimit`.
 * Answers null when there was nothing to move.
 */
function recover(sql: SqlLike, n: JwksNames & { expiresAt: string }, now: number, tokenTtlMs: number | null, limit: number | null) {
  if (limit === null) return null;
  const t = qi(n.table);
  const nowIso = iso(now);
  // The rows a version that ran before this boot read: its first `limit` from the front this version last saw at a
  // completed boot (the keys Ember inserted since, below it, are not counted: such a version may not have seen them).
  const front = readMeta(sql, JWKS_FRONT_META) ?? 1;
  const atLimit = one(sql, `SELECT rowid AS r FROM ${t} WHERE rowid >= ? ORDER BY rowid LIMIT 1 OFFSET ?`, front, limit - 1);
  if (!atLimit) return null;
  const mark = readMeta(sql, JWKS_ROWID_META);
  const cut = mark === null ? Number(atLimit.r) : Math.max(mark, Number(atLimit.r));
  if (!one(sql, `SELECT 1 AS x FROM ${t} WHERE rowid > ? LIMIT 1`, cut)) return null;
  keepKid(sql, n);
  const keep = newestLivePerAlg(sql, n, nowIso);
  const ddl = one(sql, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, n.table)?.sql;
  if (typeof ddl !== "string") throw new Error("auth: no DDL for the jwks table");
  const deps = dependents(sql, n.table);
  for (const d of [...deps].reverse()) sql.exec(`DROP ${d.type.toUpperCase()} IF EXISTS ${qi(d.name)}`);
  // A fresh name: an earlier recovery's table may still be draining.
  const p = UNPUBLISHED_JWKS_PREFIX.length + 2;
  const seq = Number(one(sql, `SELECT MAX(CAST(substr(name, ?) AS INTEGER)) AS k FROM sqlite_master WHERE type = 'table' AND substr(name, 1, ?) = ?`, p, p - 1, `${UNPUBLISHED_JWKS_PREFIX}_`)?.k ?? 0);
  const old = qi(`${UNPUBLISHED_JWKS_PREFIX}_${seq + 1}`);
  sql.exec(`ALTER TABLE ${t} RENAME TO ${old}`);
  sql.exec(ddl);
  // The signing keys first: the lowest rowids (`moveFirst`; under serial they keep their ids).
  for (const id of keep) sql.exec(`INSERT INTO ${t} SELECT * FROM ${old} WHERE ${qi(n.id)} = ?`, id);
  const not = ` AND ${qi(n.id)} NOT IN ${IDS}`;
  // Then the rows up to the cut, and the keys this version signed with since the last completed pass
  // (`JWKS_SIGNED_META`: tokens they signed may still be valid), in rowid order; each list one parameter (`IDS`).
  const signers = readSigners(sql).filter((id) => !keep.includes(id));
  sql.exec(`INSERT INTO ${t} SELECT * FROM ${old} WHERE (rowid <= ? OR ${qi(n.id)} IN ${IDS})${not} ORDER BY rowid`, cut, idsParam(signers), idsParam(keep));
  let dropped: string | undefined;
  let overLimit: true | undefined;
  if (n.idIsRowid && keep[0] !== undefined) {
    const k = one(sql, `SELECT rowid AS r FROM ${t} WHERE ${qi(n.id)} = ?`, keep[0])!.r;
    if (count(sql, `SELECT COUNT(*) AS n FROM ${t} WHERE rowid < ?`, k) === limit) {
      const expired = tokenTtlMs === null || !Number.isFinite(tokenTtlMs) ? null : iso(now - Math.max(0, tokenTtlMs) - JWT_LEEWAY_MS);
      const victim =
        expired === null
          ? undefined
          : one(
              sql,
              `SELECT ${qi(n.id)} AS id FROM ${t} WHERE rowid < ? AND ${qi(n.expiresAt)} IS NOT NULL AND ${qi(n.expiresAt)} <= ?${not} ORDER BY ${qi(n.expiresAt)}, rowid LIMIT 1`,
              k,
              expired,
              idsParam(keep),
            );
      if (victim) {
        dropped = String(victim.id);
        sql.exec(`DELETE FROM ${t} WHERE ${qi(n.id)} = ?`, victim.id);
      } else overLimit = true;
    }
  }
  // Created again in the order they were created (`dependents`), so `sqlite_master` keeps it.
  for (const d of deps) sql.exec(d.sql);
  const kept = count(sql, `SELECT COUNT(*) AS n FROM ${t}`);
  return {
    kept,
    unpublished: count(sql, `SELECT COUNT(*) AS n FROM ${old}`) - kept - (dropped === undefined ? 0 : 1),
    ...(dropped === undefined ? {} : { dropped }),
    ...(overLimit ? { overLimit } : {}),
  };
}

/** What the Auth DO's boot logs (`console.warn`) about its `jwks` pass (#298). */
export function jwksBootWarnings(r: JwksMaintenance): string[] {
  const out: string[] = [];
  if (r.recovered) {
    out.push(
      `ember: auth jwks recovered (#298): kept ${r.recovered.kept} keys (the signing key and the ones /jwks published); ` +
        `${r.recovered.unpublished} keys no verifier ever had are deleted in batches of ${JWKS_BATCH}`,
    );
    if (r.recovered.dropped !== undefined) {
      out.push(
        `ember: auth jwks recovery (#298, generateId "serial") deleted the expired key ${r.recovered.dropped} before its grace period ended, ` +
          "so the signing key stays within the rows a rollback to a version before #298 reads; every token it signed has expired",
      );
    }
    if (r.recovered.overLimit) {
      out.push(
        'ember: auth jwks recovery (#298, generateId "serial") deleted no published key: none has outlived every token it signed, ' +
          "so the signing key is the row just past the ones a rollback to a version before #298 reads",
      );
    }
  }
  if (r.serialRollbackUnsafe !== undefined) {
    const l = r.serialRollbackUnsafe;
    out.push(
      `ember: auth jwks holds ${l} keys or more under generateId "serial" (#298): the id is the rowid, so the signing key cannot be moved first; ` +
        `a rollback to a version before #298 (which reads ${l} rows) misses it, or loses it at its first rotation, until the table holds fewer than ${l} keys`,
    );
  }
  return out;
}

const withExpiry = (n: JwksNames): (JwksNames & { expiresAt: string }) | null => (n.expiresAt ? (n as JwksNames & { expiresAt: string }) : null);

/**
 * The boot's pass over `jwks`, in one transaction (`transaction`, the DO's `transactionSync`), every statement set-based
 * and bounded: the recovery when the table calls for it (#298, `recover`); surplus live keys retired (all but the
 * newest of each algorithm: a table normally holds one, two mints racing can leave two) and the signing key moved
 * first; up to `JWKS_BATCH` rows past the grace period deleted; the mark and the front (`JWKS_ROWID_META`,
 * `JWKS_FRONT_META`) set, every row now accounted for; then,
 * in its own transaction, up to `JWKS_BATCH` rows of the recovery's unpublished table. Writes nothing when there is
 * nothing to do (after the first boot's one meta row). `readLimit`: the rows a version before #298 read
 * (`jwksReadLimit`, default 100); `tokenTtlMs`: the JWT lifetime (`jwksTokenTtlMs`), for the serial case. Never throws: a failure is answered for the caller to log, and that transaction's writes are rolled
 * back.
 */
export function maintainJwks(o: {
  sql: SqlLike;
  n: JwksNames | null;
  graceMs: number;
  readLimit?: number | null;
  tokenTtlMs?: number | null;
  transaction: (fn: () => void) => void;
  now?: number;
}): JwksMaintenance {
  const r: JwksMaintenance = { retired: 0, pruned: 0, drained: 0 };
  const n = o.n && withExpiry(o.n);
  if (!n) return r;
  const now = o.now ?? Date.now();
  const nowIso = iso(now);
  try {
    o.transaction(() => {
      const limit = o.readLimit === undefined ? PUBLISHED_BEFORE_298 : o.readLimit;
      const moved = recover(o.sql, n, now, o.tokenTtlMs ?? null, limit);
      if (moved) r.recovered = moved;
      const keep = newestLivePerAlg(o.sql, n, nowIso);
      r.retired = retire(o.sql, n, nowIso, keep);
      if (keep[0] !== undefined) moveFirst(o.sql, n, keep[0]);
      r.pruned = prune(o.sql, n, o.graceMs, now);
      markAll(o.sql, n);
      if (n.idIsRowid && limit !== null && one(o.sql, `SELECT 1 AS x FROM ${qi(n.table)} ORDER BY rowid LIMIT 1 OFFSET ?`, limit - 1)) r.serialRollbackUnsafe = limit;
    });
    o.transaction(() => {
      const d = drain(o.sql);
      r.drained = d.drained;
      if (d.left) r.undrained = true;
    });
    return r;
  } catch (e) {
    return { ...r, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * A JWT key rotation's writes (§4.3, `Auth.rotateJwks`): every live key retired (Better Auth stops signing with it and
 * `/jwks` publishes it for the grace period, so tokens already issued keep verifying), up to `JWKS_BATCH` rows past the
 * grace period deleted and as many of the recovery's unpublished table, in one transaction; then one JWT signed through
 * Better Auth (`mint`), which mints the new key under the newest secret generation; then the new key moved first (Ember's
 * adapter already inserts it there). The mark is only ever lowered here (after the prune, and in `settleJwks`): rows
 * above it may be another version's, which only a completed boot pass may account for.
 */
export async function rotateJwkRows(o: { sql: SqlLike; n: JwksNames; graceMs: number; transaction: (fn: () => void) => void; mint: () => Promise<unknown>; now?: number }): Promise<JwksMaintenance> {
  const n = withExpiry(o.n);
  if (!n) throw new Error("auth: the jwks table has no expiresAt column");
  const now = o.now ?? Date.now();
  const r: JwksMaintenance = { retired: 0, pruned: 0, drained: 0 };
  o.transaction(() => {
    // The keys Better Auth signs with until now, recorded while the table holds rows no completed pass accounted for.
    noteSigners(o.sql, n, newestLivePerAlg(o.sql, n, iso(now)));
    r.retired = retire(o.sql, n, iso(now), []);
    r.pruned = prune(o.sql, n, o.graceMs, now);
    // The prune may delete the highest rowids: the next row another version appends must stay above the mark.
    lowerMark(o.sql, n);
    const d = drain(o.sql);
    r.drained = d.drained;
    if (d.left) r.undrained = true;
  });
  await o.mint();
  settleJwks({ sql: o.sql, n, transaction: o.transaction });
  return r;
}

/**
 * §4.3's emergency rotation: in one transaction, every live key retired (`k:` rows) and then every key row deleted
 * (`kx:` rows: `/jwks` stops publishing them, isolates drop them at once), the grant key replaced by `grant` when one
 * is stored (written without `prev`, so neither the retired `Kr` nor its envelope stays at rest; b1-13), and `extra`
 * (the Auth DO empties the spill there: its rows and its folded pages together, or neither; b3-12); then one JWT signed
 * through Better Auth (`mint`), which mints the new key since none is live, and the table settled. Answers the kids it
 * deleted and the new grant `kid` when it replaced one.
 */
export async function emergencyJwkRows(o: {
  sql: SqlLike;
  n: JwksNames;
  grant: { row: string; kid: string };
  transaction: (fn: () => void) => void;
  mint: () => Promise<unknown>;
  extra?: () => void;
  now?: number;
}): Promise<{ deletedKids: string[]; grantKid?: string }> {
  const n = withExpiry(o.n);
  if (!n) throw new Error("auth: the jwks table has no expiresAt column");
  let deletedKids: string[] = [];
  let replaced = false;
  o.transaction(() => {
    retire(o.sql, n, iso(o.now ?? Date.now()), []);
    deletedKids = allKids(o.sql, n);
    // Serial ids: the table emptied would hand the mint rowid 1 again, a deleted kid; the adapter inserts above this.
    keepKid(o.sql, n);
    o.sql.exec(`DELETE FROM ${qi(n.table)}`);
    lowerMark(o.sql, n);
    // Any stored row, an unreadable one included (D-b12: the emergency rotation is its recovery).
    replaced = one(o.sql, `SELECT 1 AS x FROM ${META} WHERE "key" = ?`, GRANT_KEYS_META) !== undefined;
    if (replaced) o.sql.exec(`INSERT OR REPLACE INTO ${META} ("key", "value") VALUES (?, ?)`, GRANT_KEYS_META, o.grant.row);
    o.extra?.();
  });
  await o.mint();
  settleJwks({ sql: o.sql, n, transaction: o.transaction });
  // Never confirmed with a deleted kid in the table (a `generateId` that repeats one, an adapter without the floor):
  // isolates would take the new key for the deleted one, and the CLI would see the kid still listed.
  const deleted = new Set(deletedKids);
  const reused = allKids(o.sql, n).filter((k) => deleted.has(k));
  // Committed: the old keys are gone. The caller must not read "nothing changed" into the failure (review N2).
  if (reused.length) {
    throw new Error(
      `auth: the emergency rotation committed (every old key deleted), but its new key took a deleted kid (${reused.join(", ")}): an id generator that repeats ids (auth generateId); not confirmed. Make ids unique, redeploy, then run the emergency rotation again`,
    );
  }
  return replaced ? { deletedKids, grantKid: o.grant.kid } : { deletedKids };
}

/**
 * The step after a mint (#298): the newest live key moved first (Ember's adapter already inserts it there, but a key
 * minted otherwise, or a table a rollback wrote, may need it) and the mark lowered if rows above it are gone, in one
 * transaction. It never raises or creates the mark: after a boot pass that failed, the rows a rolled-back version
 * appended stay above it, and the next boot moves them out.
 * `rotateJwkRows` runs it after its mint, and the Auth DO before every rotation answer (`rotateOnce`'s `settle`): a
 * rotation that minted but failed before this step is retried with the same id and replays, so the replay settles.
 */
export function settleJwks(o: { sql: SqlLike; n: JwksNames | null; transaction: (fn: () => void) => void; now?: number }): void {
  const n = o.n && withExpiry(o.n);
  if (!n) return;
  o.transaction(() => {
    const keep = newestLivePerAlg(o.sql, n, iso(o.now ?? Date.now()));
    if (keep[0] !== undefined) moveFirst(o.sql, n, keep[0]);
    lowerMark(o.sql, n);
    lowerFront(o.sql, n);
  });
}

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
 * generation than the newest bound one (or none while a versioned one is bound); the grant key also whenever `key`
 * does not unwrap and `prev` does. The new grant row keeps the envelope it was read from as `prev`. A value that
 * cannot be unwrapped is left as it is (the grant key's case is reported).
 */
export async function planRewrap(sql: SqlLike, n: JwksNames | null, c: SecretConfig, now = Date.now()): Promise<RewrapPlan> {
  const plan: RewrapPlan = { grantUnreadable: false };
  const grant = readGrantKey(sql);
  if (grant) {
    const read = await unwrapGrant(c, grant);
    if (!read) plan.grantUnreadable = true;
    else if (read.from !== grant.key || needsRewrap(grant.key, c)) {
      plan.grant = { from: grant.raw, to: JSON.stringify({ kid: grant.kid, key: await wrap(c, read.key), prev: read.from }) };
    }
  }
  const jwk = n ? newestLiveJwk(sql, n, now) : null;
  const inner = jwk && wrappedJwk(jwk.privateKey);
  if (jwk && inner && needsRewrap(inner, c)) {
    // Unreadable: Better Auth fails on it as it does today; nothing to re-wrap.
    const plain = await readableJwk(c, inner);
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

/**
 * The outcome of a re-wrap pass (`rewrapKeys`): whether the grant key was unreadable, and the error that stopped the
 * pass (logged by the caller; the keys are then as they were).
 */
export type RewrapResult = { grantUnreadable: boolean; error?: string };

/**
 * D-b12 step 1 as the DO runs it at boot and in `rotateJwks`: plan, then write in one transaction (`transaction`, the
 * DO's `transactionSync`). Never throws: a failure, computing the secret config (`c`, a function at boot: a malformed
 * `BETTER_AUTH_SECRETS` throws there) and the write included, is answered for the caller to log, and Better Auth reads
 * the keys as before.
 */
export async function rewrapKeys(o: { sql: SqlLike; n: JwksNames | null; c: SecretConfig | (() => SecretConfig); transaction: (fn: () => void) => void; now?: number }): Promise<RewrapResult> {
  let grantUnreadable = false;
  try {
    const c = typeof o.c === "function" ? o.c() : o.c;
    const plan = await planRewrap(o.sql, o.n, c, o.now);
    grantUnreadable = plan.grantUnreadable;
    if (plan.grant || plan.jwk) o.transaction(() => applyRewrap(o.sql, o.n, plan));
    return { grantUnreadable };
  } catch (e) {
    return { grantUnreadable, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * `wrappedUnder` (§4.3 step 2) and the grant key's state, as stored now. Only material a bound generation unwraps
 * counts: an unreadable grant key (or JWT key) adds no generation, so it never confirms a rotation.
 */
export async function keyStatus(sql: SqlLike, n: JwksNames | null, c: SecretConfig, now = Date.now()): Promise<AuthKeyStatus> {
  const gens: number[] = [];
  const grant = readGrantKey(sql);
  let grantKey: AuthKeyStatus["grantKey"] = "absent";
  if (grant) {
    const read = await unwrapGrant(c, grant);
    grantKey = read ? "ok" : "unreadable";
    if (read) gens.push(generationOf(read.from));
  }
  const jwk = n ? newestLiveJwk(sql, n, now) : null;
  const inner = jwk && wrappedJwk(jwk.privateKey);
  if (inner && (await readableJwk(c, inner)) !== null) gens.push(generationOf(inner));
  return { grantKey, wrappedUnder: gens.length ? Math.min(...gens) : null };
}

/** The grant key exists and none of the bound generations unwraps it (D-b12): a real gap (no grant, every refresh on the DO path) until that generation is bound again with its old value. */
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
  const read = await unwrapGrant(c, grant);
  if (!read) throw new GrantKeyUnreadable();
  const key = read.key;
  return { jwk: jwk.privateKey, grant: grant.raw, answer: { kid: jwk.id, alg: jwk.alg, jwk: privateJwk, grant: { kid: grant.kid, key } } };
}
