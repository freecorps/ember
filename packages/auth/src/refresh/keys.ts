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
}

/**
 * `rotateJwks`' answer: the Auth DO's public JWKS, plus the generation the readable key material is now wrapped under.
 * `replayed`: the rotation id was already applied (§4.3), so this is the recorded answer of the call that minted.
 * `order: "newest-first"`: the keys come newest first (#298; absent from an older Auth DO, whose keys come in table
 * order, oldest first), so the CLI keeps the newest that fit in EMBER_AUTH_JWKS.
 */
export type RotatedJwks = JSONWebKeySet & { wrappedUnder?: number; replayed?: true; order?: "newest-first" };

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
 * dashboard's) is in its `keys`. Ember deletes only `jwks` rows past their grace period and, once, the rows no version
 * before #298 published (`maintainJwks`, `rotateJwkRows`), which never adds a kid, so a kid that appeared after the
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
}): Promise<RotatedJwks> {
  const id = o.rotationId;
  if (id !== undefined) {
    const seen = readRotation(o.sql);
    if (seen?.id === id) {
      const before = new Set(seen.before);
      if (o.kids().some((k) => !before.has(k))) return { ...(await o.answer()), replayed: true };
    } else {
      o.sql.exec(`INSERT OR REPLACE INTO ${META} ("key", "value") VALUES (?, ?)`, LAST_ROTATION_META, JSON.stringify({ id, before: o.kids() } satisfies RotationRecord));
    }
  }
  await o.rotate();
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
 * The JWKS with its keys newest first (live keys ahead, then `createdAt` descending; a tie goes to the lower rowid,
 * as in Better Auth's stable sort over the table order, so the signing key leads; unknown kids last, in their order):
 * what the Auth DO answers, so `ember keys rotate` and `ember deploy` can keep the newest keys that fit in
 * `EMBER_AUTH_JWKS` (5 KB, contracts.md "Key rotation").
 */
export function newestFirst(set: JSONWebKeySet, sql: SqlLike, n: JwksNames, now = Date.now()): JSONWebKeySet {
  const times = new Map(keyTimes(sql, n).map((k) => [k.id, k]));
  const rank = (kid: string | undefined) => {
    const k = kid === undefined ? undefined : times.get(kid);
    if (!k) return { live: 0, at: -Infinity, pos: Infinity };
    return { live: k.expiresAt === null || k.expiresAt > now ? 1 : 0, at: Number.isNaN(k.createdAt) ? -Infinity : k.createdAt, pos: k.pos };
  };
  const keys = set.keys.map((k, i) => ({ k, i, r: rank(k.kid) }));
  const cmp = (x: number, y: number) => (x === y ? 0 : x < y ? -1 : 1);
  keys.sort((a, b) => b.r.live - a.r.live || cmp(b.r.at, a.r.at) || cmp(a.r.pos, b.r.pos) || a.i - b.i);
  return { ...set, keys: keys.map((x) => x.k) };
}

/**
 * Rows a boot or a rotation deletes at most per table (past-grace keys, the unpublished keys of the recovery): every
 * statement of the pass stays bounded, so a table of any size never holds the object past its CPU or memory limits;
 * what is left goes at the next boot or rotation.
 */
export const JWKS_BATCH = 10_000;

/**
 * Rows a whole-table read returned before #298 (Better Auth's `defaultFindManyLimit`, 100, in rowid order): the only
 * keys any version before it published or verified with.
 */
const PUBLISHED_BEFORE_298 = 100;
/** `_ember_auth_meta` key written by the first boot of a version with #298's recovery (one row, once). */
export const JWKS_RECOVERY_META = "jwks_recovery";
/** Where the recovery moves the old `jwks` table; drained `JWKS_BATCH` rows per boot and rotation, then dropped. */
export const UNPUBLISHED_JWKS_TABLE = "_ember_jwks_unpublished";

/** What a `jwks` pass did (`maintainJwks` at boot, `rotateJwkRows`). */
export type JwksMaintenance = {
  /** The first boot's recovery (#298), when it moved rows: the rows kept in `jwks`, the rows moved out to be deleted. */
  recovered?: { kept: number; unpublished: number };
  /** Live keys retired. */
  retired: number;
  /** Rows deleted past `expiresAt` + the grace period. */
  pruned: number;
  /** Rows of the recovery's unpublished table deleted by this pass. */
  drained: number;
  error?: string;
};

const one = (sql: SqlLike, q: string, ...params: unknown[]) => sql.exec(q, ...params).toArray()[0];
const count = (sql: SqlLike, q: string, ...params: unknown[]) => Number(one(sql, q, ...params)?.n ?? 0);
/** `expiresAt` stored as ISO text (what Ember's adapter writes for a Date), so SQL compares it as text. */
const iso = (ms: number) => new Date(ms).toISOString();
/** Live (`!expiresAt || expiresAt > now`, `getLatestKeyByAlg`'s filter), one `?` for now's ISO text. */
const liveWhere = (n: JwksNames & { expiresAt: string }) => `(${qi(n.expiresAt)} IS NULL OR ${qi(n.expiresAt)} > ?)`;

/**
 * The newest live key of each algorithm (a row without `alg` counts as `EdDSA`, Ember's only one), the default's first:
 * `createdAt` descending, ties in table order, as Better Auth sorts its read (`newestLiveJwk` picks the same row). One
 * SQL scan; at most one id per algorithm comes back.
 */
function newestLivePerAlg(sql: SqlLike, n: JwksNames & { expiresAt: string }, nowIso: string): string[] {
  const alg = n.alg ? `COALESCE(${qi(n.alg)}, 'EdDSA')` : `'EdDSA'`;
  return sql
    .exec(
      `SELECT id FROM (SELECT ${qi(n.id)} AS id, ${alg} AS alg, ROW_NUMBER() OVER (PARTITION BY ${alg} ORDER BY ${qi(n.createdAt)} DESC, rowid ASC) AS rn ` +
        `FROM ${qi(n.table)} WHERE ${liveWhere(n)}) WHERE rn = 1 ORDER BY alg = 'EdDSA' DESC, alg`,
      nowIso,
    )
    .toArray()
    .map((r) => String(r.id));
}

/**
 * Gives the key with this id the table's lowest rowid (#298), so a version before #298, whose whole-table reads return
 * the first 100 rows in rowid order, still finds the key it must sign with and publish (a rollback). Not when `id` is
 * the rowid (`generateId: "serial"`): changing it would change the kid. Writes nothing when it is already first.
 */
function moveFirst(sql: SqlLike, n: JwksNames, id: string): void {
  if (n.idIsRowid) return;
  const t = qi(n.table);
  if (count(sql, `SELECT COUNT(*) AS n FROM ${t} WHERE ${qi(n.id)} = ? AND rowid > (SELECT MIN(rowid) FROM ${t})`, id) === 0) return;
  sql.exec(`UPDATE ${t} SET rowid = (SELECT MIN(rowid) FROM ${t}) - 1 WHERE ${qi(n.id)} = ?`, id);
}

/** Retires (`expiresAt = now`) the live keys, all of them or all but `keep`; set-based. */
function retire(sql: SqlLike, n: JwksNames & { expiresAt: string }, nowIso: string, keep: string[]): number {
  const not = keep.length ? ` AND ${qi(n.id)} NOT IN (${keep.map(() => "?").join(", ")})` : "";
  const where = `${liveWhere(n)}${not}`;
  const c = count(sql, `SELECT COUNT(*) AS n FROM ${qi(n.table)} WHERE ${where}`, nowIso, ...keep);
  if (c) sql.exec(`UPDATE ${qi(n.table)} SET ${qi(n.expiresAt)} = ? WHERE ${where}`, nowIso, nowIso, ...keep);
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
  if (c) sql.exec(`DELETE FROM ${qi(n.table)} WHERE rowid IN (${sel})`, iso(cutoff));
  return c;
}

/** Deletes up to `JWKS_BATCH` rows of the recovery's unpublished table, and drops it once empty. */
function drain(sql: SqlLike): number {
  const t = qi(UNPUBLISHED_JWKS_TABLE);
  if (!one(sql, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, UNPUBLISHED_JWKS_TABLE)) return 0;
  const sel = `SELECT rowid FROM ${t} LIMIT ${JWKS_BATCH}`;
  const c = count(sql, `SELECT COUNT(*) AS n FROM (${sel})`);
  if (c) sql.exec(`DELETE FROM ${t} WHERE rowid IN (${sel})`);
  if (!one(sql, `SELECT 1 AS x FROM ${t} LIMIT 1`)) sql.exec(`DROP TABLE ${t}`);
  return c;
}

/**
 * The first boot of a version with #298's fix: a table of more than 100 rows was read as its first 100 by rowid by
 * every version before (`/jwks`, JWT verification, signing, `EMBER_AUTH_JWKS`), so no verifier ever had a key past
 * them, and no token they signed ever verified (the keys the truncated reads minted, one per signature, and any
 * other row past the 100th). They are moved out in O(1) (the table renamed, `jwks` recreated with its own DDL), and
 * `jwks` gets back the newest live key of each algorithm, first, then the first 100 rows (the keys those versions
 * published, which keep their grace period). Every read of `jwks` is then bounded at once (≤ 100 + one per algorithm
 * rows), whatever the outage left; the moved table is deleted in batches (`drain`). Answers null when there was
 * nothing to move. Records itself in `_ember_auth_meta` (`JWKS_RECOVERY_META`), so it runs once: later tables past 100
 * rows are this version's, and every key it holds is published.
 */
function recover(sql: SqlLike, n: JwksNames & { expiresAt: string }, nowIso: string): { kept: number; unpublished: number } | null {
  sql.exec(`INSERT OR REPLACE INTO ${META} ("key", "value") VALUES (?, ?)`, JWKS_RECOVERY_META, JSON.stringify({ at: nowIso }));
  const t = qi(n.table);
  const last = one(sql, `SELECT rowid AS r FROM ${t} ORDER BY rowid LIMIT 1 OFFSET ${PUBLISHED_BEFORE_298 - 1}`);
  if (!last || !one(sql, `SELECT 1 AS x FROM ${t} WHERE rowid > ? LIMIT 1`, last.r)) return null;
  if (one(sql, `SELECT 1 AS x FROM sqlite_master WHERE name = ?`, UNPUBLISHED_JWKS_TABLE)) throw new Error(`auth: ${UNPUBLISHED_JWKS_TABLE} exists already`);
  const keep = newestLivePerAlg(sql, n, nowIso);
  const ddl = one(sql, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, n.table)?.sql;
  if (typeof ddl !== "string") throw new Error("auth: no DDL for the jwks table");
  // Explicit indexes (none in Better Auth 1.7.28's schema) would move with the table under their own names.
  const indexes = sql.exec(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`, n.table).toArray();
  for (const i of indexes) sql.exec(`DROP INDEX ${qi(String(i.name))}`);
  const old = qi(UNPUBLISHED_JWKS_TABLE);
  sql.exec(`ALTER TABLE ${t} RENAME TO ${old}`);
  sql.exec(ddl);
  for (const i of indexes) sql.exec(String(i.sql));
  // The signing keys first: the lowest rowids (`moveFirst`).
  for (const id of keep) sql.exec(`INSERT INTO ${t} SELECT * FROM ${old} WHERE ${qi(n.id)} = ?`, id);
  const not = keep.length ? ` AND ${qi(n.id)} NOT IN (${keep.map(() => "?").join(", ")})` : "";
  sql.exec(`INSERT INTO ${t} SELECT * FROM ${old} WHERE rowid <= ?${not} ORDER BY rowid`, last.r, ...keep);
  const kept = count(sql, `SELECT COUNT(*) AS n FROM ${t}`);
  return { kept, unpublished: count(sql, `SELECT COUNT(*) AS n FROM ${old}`) - kept };
}

const withExpiry = (n: JwksNames): (JwksNames & { expiresAt: string }) | null => (n.expiresAt ? (n as JwksNames & { expiresAt: string }) : null);

/**
 * The boot's pass over `jwks`, in one transaction (`transaction`, the DO's `transactionSync`), every statement set-based
 * and bounded: the first boot's recovery (#298, `recover`); surplus live keys retired (all but the newest of each
 * algorithm: a table normally holds one, two mints racing can leave two) and the signing key moved first; up to
 * `JWKS_BATCH` rows past the grace period deleted; then, in its own transaction, up to `JWKS_BATCH` rows of the
 * recovery's unpublished table. Writes nothing when there is nothing to do (after the first boot's one meta row).
 * Never throws: a failure is answered for the caller to log, and that transaction's writes are rolled back.
 */
export function maintainJwks(o: { sql: SqlLike; n: JwksNames | null; graceMs: number; transaction: (fn: () => void) => void; now?: number }): JwksMaintenance {
  const r: JwksMaintenance = { retired: 0, pruned: 0, drained: 0 };
  const n = o.n && withExpiry(o.n);
  if (!n) return r;
  const now = o.now ?? Date.now();
  const nowIso = iso(now);
  try {
    o.transaction(() => {
      if (!one(o.sql, `SELECT 1 AS x FROM ${META} WHERE "key" = ?`, JWKS_RECOVERY_META)) {
        const moved = recover(o.sql, n, nowIso);
        if (moved) r.recovered = moved;
      }
      const keep = newestLivePerAlg(o.sql, n, nowIso);
      r.retired = retire(o.sql, n, nowIso, keep);
      if (keep[0] !== undefined) moveFirst(o.sql, n, keep[0]);
      r.pruned = prune(o.sql, n, o.graceMs, now);
    });
    o.transaction(() => {
      r.drained = drain(o.sql);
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
 * Better Auth (`mint`), which mints the new key under the newest secret generation; then the new key moved first.
 */
export async function rotateJwkRows(o: { sql: SqlLike; n: JwksNames; graceMs: number; transaction: (fn: () => void) => void; mint: () => Promise<unknown>; now?: number }): Promise<JwksMaintenance> {
  const n = withExpiry(o.n);
  if (!n) throw new Error("auth: the jwks table has no expiresAt column");
  const now = o.now ?? Date.now();
  const r: JwksMaintenance = { retired: 0, pruned: 0, drained: 0 };
  o.transaction(() => {
    r.retired = retire(o.sql, n, iso(now), []);
    r.pruned = prune(o.sql, n, o.graceMs, now);
    r.drained = drain(o.sql);
  });
  await o.mint();
  o.transaction(() => {
    const keep = newestLivePerAlg(o.sql, n, iso(Date.now()));
    if (keep[0] !== undefined) moveFirst(o.sql, n, keep[0]);
  });
  return r;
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
