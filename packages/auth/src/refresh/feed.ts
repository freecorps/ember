/**
 * The invalidation feed on the Auth DO (docs/design/auth-refresh.md §3, slice b2): the table and the triggers that write
 * it in the same transaction as every change a grant depends on (§3.1), the safe point (§3.2), the epoch and its real
 * gaps, who serves the mode (D-b8), the claims version record (§2.6, D-b10, D-b19, D-b21), pages and their MACs, the
 * in-memory index of hashed rows, and the exact-page prune that never deletes `page(head)` (§3.3, D-b16). Slice b3:
 * the spill (§3.3): its tables, the fold trigger with its cap, folded pages, and the bounded prune (step 1 before b2's
 * step 3); the filter is in `spill.ts`.
 *
 * No Cloudflare API: the DO hands its `ctx.storage.sql` (Node tests: `node:sqlite`).
 */
import type { BetterAuthOptions } from "better-auth";
import { tableSpecs, type SqlLike, type TableSpec } from "../ddl.ts";
import { hasBodyVersion, withoutBodyVersion } from "./body.ts";
import { hiddenSince, type VisibleNames } from "./body-version.ts";
import { b64url, hashRowKey, MAX_PAGES, PAGE_SIZE, pageMacInput, pageOf, ROW_BYTES } from "./wire.ts";

// The wire format lives in `wire.ts` (the Worker reads it without the DDL); re-exported for the DO side and its tests.
export { hashRowKey, MAX_PAGES, PAGE_SIZE, pageMacInput, pageOf, ROW_BYTES };

/** The feed table (§3.1). */
export const FEED_TABLE = "_ember_auth_invalidations";
/**
 * The coverage version of the triggers this code writes (§3.2). A boot that finds another one, in either direction, is
 * a real gap (new epoch). Raise it only with a fix to what the triggers cover (release-noted: every grant renews once).
 */
export const FEED_COVERAGE = 1;
/** At most one prune per this many ms, inside `invalidations()` (§3.3: not in an alarm, which the outbox owns). */
export const PRUNE_EVERY_MS = 60_000;

const META = `"_ember_auth_meta"`;
export const EPOCH_META = "feed_epoch";
export const COVERAGE_META = "feed_cov";
export const FLOOR_META = "feed_floor";
export const CLAIMS_VERSION_META = "claims_version";
/** The names `/get-session` shows, per output, as of the recorded claims version (get-session-worker.md §1.2, G11). */
const BODY_VISIBLE_META = "body_visible";
const BODY_EPOCH_META = "body_epoch";
/** Feed triggers share this prefix; the boot drops any of them it does not create (a column list changed, a model gone). */
const TRIGGER_PREFIX = "_ember_feed_";
/** `session(expiresAt)`, for the bounded live count of `claimsRollout: "auto"` (§2.6, D-b21). Created with the feed. */
export const SESSION_EXPIRY_INDEX = "_ember_feed_session_expiresAt_idx";
/**
 * The spill (§3.3): per folded page, one row per key written in it, `seq` (the primary key: the table is its own index
 * on `seq`) that key's newest write in the page. No index on `k`: the prune and the cap delete a range of `seq`, which
 * costs a range of one B-tree, never a seek per random key; a key folded from several pages has a row in each.
 */
export const SPILL_TABLE = "_ember_auth_feed_spill";
/**
 * Folded pages still in the spill: page number, its newest row's `at`, and `ix`, the filter indexes of its keys (3 bytes
 * each, big-endian), filled at the first filter read after the fold, with `kid`, the grant key whose `Kf` computed them:
 * the filter is the OR of every page's `ix` under the current `kid` (a page filled under another is filled again).
 */
export const FOLDED_TABLE = "_ember_auth_feed_folded";
const SPILL_TABLES = [SPILL_TABLE, FOLDED_TABLE];
/** Exact pages the table keeps (§3.3): 16, 65,536 rows. */
export const WINDOW_PAGES = 16;
/** Folded pages the spill keeps at most (§3.3, the fold trigger's cap): 256, so never more than 2²⁰ keys. */
export const SPILL_CAP_PAGES = 256;
/**
 * A feed's window in pages (docs/design/auth-sharding.md §7.2, D-c15, #217 c4b): (b)'s 16 at N = 1 and on shard 0 at
 * every N; P = min(16, 256 / N) on shard k > 0, so 16 up to N = 16, 8 at N = 32, 4 at N = 64. The spill cap
 * (16·P folded pages, 2¹⁶·P keys) and the filter (2¹⁹·P bits) scale with it, (b)'s ratio. N is sticky, so a shard's
 * sizes never change; a size other than 16 is part of the coverage version, so a change of P is a real gap (new epoch).
 */
export const feedPagesOf = (n: number, shard: number | null | undefined): number => (n > 1 && typeof shard === "number" && shard > 0 ? Math.min(WINDOW_PAGES, 256 / n) : WINDOW_PAGES);
/** The coverage version a feed of `pages` writes: `FEED_COVERAGE` at (b)'s 16 (unchanged), else with its window. */
export const coverageOf = (pages: number): string => (pages === WINDOW_PAGES ? String(FEED_COVERAGE) : `${FEED_COVERAGE}/p${pages}`);
/** The spill filter's bytes for a window of `pages` (2¹⁹·P bits): 1 MiB at 16. */
export const filterBytesOf = (pages: number): number => 2 ** 16 * pages;

/** Folded pages one prune call removes at most (§3.3 step 1): ≤ 65,536 spill rows. */
export const PRUNE_FOLDED_PER_CALL = 16;

const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
const one = (sql: SqlLike, query: string, ...p: unknown[]) => sql.exec(query, ...p).toArray()[0];
/** DO time in ms, as the user journal's triggers compute it. */
const SQL_NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

/** What the feed needs from the refresh settings (b2: the internal test flag; b5: `ember.refresh`). */
export interface FeedSettings {
  /** `claimsVersion` as the pages carry it (D-b10). */
  claimsVersion: string;
  /** `claimsRollout` in ms, or `"auto"` (D-b19). */
  claimsRollout: number | "auto";
  reconfirmAfterMs: number;
  feedRetentionMs: number;
  /** Columns no claim reads (§2.6), by field or column name: they leave the triggers' column lists. */
  ignoreColumns: { user?: readonly string[]; session?: readonly string[] };
}

/** `_ember_auth_meta('claims_version')` (§2.6): the current version, the two before it, and their rollouts. */
export interface ClaimsVersionRecord {
  cv: string;
  cvAt: number;
  /** The current rollout's window in ms; null: unbounded, no turns (the live count reached its limit). */
  cvW: number | null;
  cv1: string | null;
  cvAt1: number | null;
  cvW1: number | null;
  cv2: string | null;
}

/** One page answer (§3.3, §11 row 7). Internal. */
export interface AuthFeedPage {
  /** Feed epoch, base64url of 16 random bytes. */
  ep: string;
  /** The grant key's `kid`: `rows` and `mac` are under its `Kf`. */
  kid: string;
  /** Page number: `seq ∈ [PAGE_SIZE·n, PAGE_SIZE·(n+1))`. */
  n: number;
  /** The safe head has passed the page's end: no row can still land in it. */
  closed: boolean;
  /** The safe point of the whole answer: no row at or below `head` can still commit, every row above it commits at or after `at` (DO ms). */
  head: number;
  at: number;
  /** First `seq` of the oldest exact page. */
  floor: number;
  /** The spill's range `[from, to)` (`to` = `floor`), or null when nothing is folded: the filter this page pins (§3.3). */
  spill: { from: number; to: number } | null;
  cv: string;
  cvAt: number;
  cvW: number | null;
  cv1: string | null;
  cvAt1: number | null;
  cvW1: number | null;
  cv2: string | null;
  /** base64url of the page's rows at or below `head`, `ROW_BYTES` each, in `seq` order. */
  rows: string;
  /** base64url HMAC-SHA256(`Kf`, `pageMacInput`). */
  mac: string;
}

/** The spill filter's answer (§11 row 7; slice b3). Internal. */
export interface AuthFeedSpill {
  ep: string;
  kid: string;
  from: number;
  to: number;
  bits: string;
  mac: string;
}


// ---------------------------------------------------------------------------------------------------------------------
// DDL (§3.1)

/** The feed's DDL for these options: the statements that create it, and each trigger's exact SQL by name. */
export interface FeedDDL {
  create: string[];
  triggers: Map<string, string>;
  /** The coverage version this feed writes (`coverageOf` its window, #217 c4b). */
  coverage: string;
}

/**
 * Fields `ignoreColumns` refuses (§2.6, §11 row 1): what binds a grant to its row (`id`, `token`, `userId`), the expiry
 * (check 5), and every column Ember's own claims read (`definePayload` in `options.ts`: `sid`, `email`, `name`,
 * `emailVerified`, `org`), which an ignored write would leave stale up to `reconfirmAfter`.
 */
const NEVER_IGNORED: Record<string, readonly string[]> = {
  session: ["id", "token", "userId", "expiresAt", "activeOrganizationId"],
  user: ["id", "email", "name", "emailVerified"],
};

function names(t: TableSpec, wanted: readonly string[], what: "session" | "user"): Set<string> {
  const out = new Set<string>();
  for (const w of wanted) {
    const c = t.columns.find((x) => x.field === w || x.name === w);
    if (!c) throw new Error(`auth: refresh ignoreColumns.${what}: ${JSON.stringify(w)} is not a column of ${t.name}`);
    if (NEVER_IGNORED[what]!.includes(c.field)) throw new Error(`auth: refresh ignoreColumns.${what}: ${c.field} cannot be ignored (a grant or Ember's own claims depend on it)`);
    out.add(c.name);
  }
  return out;
}

/**
 * Tables, index and triggers of §3.1, column lists generated from `tableSpecs` minus `ignoreColumns`:
 * - `session` DELETE → `s:<OLD.id>`; UPDATE of any column other than `expiresAt`, `updatedAt` and the ignored ones, or a
 *   shortened `expiresAt` (`julianday`, so the text format does not matter) → `s:<NEW.id>`. INSERT writes nothing.
 * - `user` UPDATE of any column other than `updatedAt` and the ignored ones; DELETE → `u:<id>`.
 * - `jwks` UPDATE of `expiresAt` (a retirement; a re-wrap of `privateKey` writes nothing, D-b12) → `k:<id>`; DELETE → `kx:<id>`.
 */
export function feedDDL(options: BetterAuthOptions, ignore: FeedSettings["ignoreColumns"], pages: number = WINDOW_PAGES): FeedDDL {
  if (![4, 8, 16].includes(pages)) throw new Error(`auth: a feed window of ${pages} pages (4, 8 or 16)`);
  const specs = tableSpecs(options);
  const t = (key: string) => specs.find((s) => s.key === key);
  const col = (s: TableSpec, field: string) => s.columns.find((c) => c.field === field)?.name;
  const insert = (key: string) => `INSERT INTO ${q(FEED_TABLE)} (k, at) VALUES (${key}, ${SQL_NOW})`;
  // An UPDATE writes the row's new id and, if the id itself changed (Better Auth never does), the old one too.
  const both = (prefix: string, id: string) =>
    `${insert(`'${prefix}' || NEW.${id}`)}; INSERT INTO ${q(FEED_TABLE)} (k, at) SELECT '${prefix}' || OLD.${id}, ${SQL_NOW} WHERE OLD.${id} IS NOT NEW.${id}`;
  const triggers = new Map<string, string>();
  const trigger = (name: string, when: string, table: string, cond: string | null, body: string) =>
    triggers.set(TRIGGER_PREFIX + name, `CREATE TRIGGER ${q(TRIGGER_PREFIX + name)} ${when} ON ${q(table)}${cond ? ` WHEN ${cond}` : ""} BEGIN ${body}; END`);
  const changed = (s: TableSpec, skip: Set<string>) => s.columns.filter((c) => !skip.has(c.name)).map((c) => `OLD.${q(c.name)} IS NOT NEW.${q(c.name)}`);
  const create = [`CREATE TABLE IF NOT EXISTS ${q(FEED_TABLE)} (seq INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT NOT NULL, at INTEGER NOT NULL)`];

  const session = t("session");
  if (!session) throw new Error("auth: no session table");
  const sid = q(col(session, "id")!);
  const exp = col(session, "expiresAt");
  if (!exp) throw new Error("auth: the session table has no expiresAt column");
  const sSkip = names(session, ignore.session ?? [], "session");
  sSkip.add(exp);
  const sUpdated = col(session, "updatedAt");
  if (sUpdated) sSkip.add(sUpdated);
  const shortened = `julianday(NEW.${q(exp)}) < julianday(OLD.${q(exp)})`;
  trigger("session_del", "AFTER DELETE", session.name, null, insert(`'s:' || OLD.${sid}`));
  trigger("session_upd", "AFTER UPDATE", session.name, [...changed(session, sSkip), shortened].join(" OR "), both("s:", sid));
  create.push(`CREATE INDEX IF NOT EXISTS ${q(SESSION_EXPIRY_INDEX)} ON ${q(session.name)} (${q(exp)})`);

  const user = t("user");
  if (!user) throw new Error("auth: no user table");
  const uSkip = names(user, ignore.user ?? [], "user");
  const uUpdated = col(user, "updatedAt");
  if (uUpdated) uSkip.add(uUpdated);
  const uid = q(col(user, "id")!);
  const uChanged = changed(user, uSkip);
  if (uChanged.length) trigger("user_upd", "AFTER UPDATE", user.name, uChanged.join(" OR "), both("u:", uid));
  trigger("user_del", "AFTER DELETE", user.name, null, insert(`'u:' || OLD.${uid}`));

  // The spill (§3.3): the fold trigger on the first row of a page past the window folds every older page into the spill
  // (each key once per page, at its newest `seq` there), records the folded pages, deletes them and moves the floor;
  // then the cap keeps the newest `SPILL_CAP_PAGES` folded pages and drops the spill rows below the oldest one (a `seq`
  // range). In the same transaction as the write, so it runs in every release that has the table, whether it prunes or
  // not. No CTE: SQLite allows none in a trigger.
  create.push(
    `CREATE TABLE IF NOT EXISTS ${q(SPILL_TABLE)} (seq INTEGER PRIMARY KEY, k TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${q(FOLDED_TABLE)} (n INTEGER PRIMARY KEY, max_at INTEGER NOT NULL, ix BLOB, kid TEXT)`,
  );
  const keep = `(NEW.seq / ${PAGE_SIZE} - ${pages - 1}) * ${PAGE_SIZE}`;
  const floorNow = `(SELECT CAST("value" AS INTEGER) FROM ${META} WHERE "key" = '${FLOOR_META}')`;
  trigger(
    "fold",
    "AFTER INSERT",
    FEED_TABLE,
    `NEW.seq / ${PAGE_SIZE} - ${pages - 1} > ${floorNow} / ${PAGE_SIZE}`,
    [
      `INSERT OR REPLACE INTO ${q(FOLDED_TABLE)} (n, max_at) SELECT seq / ${PAGE_SIZE}, max(at) FROM ${q(FEED_TABLE)} WHERE seq < ${keep} GROUP BY seq / ${PAGE_SIZE}`,
      `INSERT INTO ${q(SPILL_TABLE)} (seq, k) SELECT max(seq), k FROM ${q(FEED_TABLE)} WHERE seq < ${keep} GROUP BY seq / ${PAGE_SIZE}, k`,
      `DELETE FROM ${q(FEED_TABLE)} WHERE seq < ${keep}`,
      `UPDATE ${META} SET "value" = CAST(${keep} AS TEXT) WHERE "key" = '${FLOOR_META}'`,
      `DELETE FROM ${q(FOLDED_TABLE)} WHERE n < (SELECT min(n) FROM (SELECT n FROM ${q(FOLDED_TABLE)} ORDER BY n DESC LIMIT ${(SPILL_CAP_PAGES / WINDOW_PAGES) * pages}))`,
      `DELETE FROM ${q(SPILL_TABLE)} WHERE seq < (SELECT min(n) FROM ${q(FOLDED_TABLE)}) * ${PAGE_SIZE}`,
    ].join("; "),
  );

  const jwks = t("jwks");
  if (jwks) {
    const kid = q(col(jwks, "id")!);
    const jExp = col(jwks, "expiresAt");
    if (jExp) trigger("jwks_upd", "AFTER UPDATE", jwks.name, `OLD.${q(jExp)} IS NOT NEW.${q(jExp)}`, insert(`'k:' || NEW.${kid}`));
    trigger("jwks_del", "AFTER DELETE", jwks.name, null, insert(`'kx:' || OLD.${kid}`));
  }
  return { create, triggers, coverage: coverageOf(pages) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Boot: real gaps, install, mode off (§3.2, D-b8)

const metaExists = (sql: SqlLike) => !!one(sql, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_auth_meta'`);
const readMeta = (sql: SqlLike, key: string): string | null => {
  const r = one(sql, `SELECT "value" FROM ${META} WHERE "key" = ?`, key);
  return r ? String(r.value) : null;
};
const writeMeta = (sql: SqlLike, key: string, value: string) => sql.exec(`INSERT OR REPLACE INTO ${META} ("key", "value") VALUES (?, ?)`, key, value);
/** The feed triggers in the database, by name: their SQL. */
const feedTriggers = (sql: SqlLike) =>
  new Map(
    sql
      .exec(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, ?) = ?`, TRIGGER_PREFIX.length, TRIGGER_PREFIX)
      .toArray()
      .map((r) => [String(r.name), String(r.sql)] as const),
  );
const tableExists = (sql: SqlLike, name: string) => !!one(sql, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, name);

/**
 * A real gap (§3.2), read at the start of boot, before `migrate()`: the epoch missing, the table or a feed trigger
 * missing, or a coverage version different from `FEED_COVERAGE` (in either direction). A table `migrate()` rebuilds
 * later in the same boot drops its triggers without a gap: they are re-created before any event.
 */
const spillShaped = (sql: SqlLike) =>
  Number(one(sql, `SELECT count(*) AS n FROM pragma_table_info(?) WHERE name IN ('ix', 'kid')`, FOLDED_TABLE)?.n) === 2 &&
  !one(sql, `SELECT 1 AS x FROM pragma_table_info(?) WHERE name = 'b'`, SPILL_TABLE);

export function feedGap(sql: SqlLike, ddl: FeedDDL): boolean {
  if (!metaExists(sql) || readMeta(sql, EPOCH_META) === null || readMeta(sql, COVERAGE_META) !== ddl.coverage) return true;
  if (!tableExists(sql, FEED_TABLE)) return true;
  // A spill table missing next to the feed (a partial restore, tampering, the b2 era), or of another shape (an earlier
  // build under the test flag): pages would name a range its filter no longer covers.
  if (!tableExists(sql, SPILL_TABLE) || !tableExists(sql, FOLDED_TABLE) || !spillShaped(sql)) return true;
  const have = feedTriggers(sql);
  return [...ddl.triggers.keys()].some((name) => !have.has(name));
}

/** Whether the feed in the database is exactly what `ddl` creates (same trigger SQL, no other feed trigger, the index there). */
export function feedCurrent(sql: SqlLike, ddl: FeedDDL): boolean {
  const have = feedTriggers(sql);
  if (have.size !== ddl.triggers.size) return false;
  for (const [name, stmt] of ddl.triggers) if (have.get(name) !== stmt) return false;
  // The fold trigger writes both spill tables: one missing would fail every feed write.
  return sql.exec(`SELECT name FROM sqlite_master WHERE name IN (?, ?, ?)`, SESSION_EXPIRY_INDEX, SPILL_TABLE, FOLDED_TABLE).toArray().length === 3 && spillShaped(sql);
}


/**
 * Creates (or re-creates) the feed; the caller runs it in one `transactionSync`, so no write escapes between a trigger's
 * DROP and its CREATE. On a real gap (`gap`), a fresh table (a new `seq` space), a new epoch and floor 0; otherwise the
 * epoch is kept, whatever changed in the trigger bodies (D-b9). Every (re)create writes this code's `FEED_COVERAGE`.
 * Answers the epoch.
 */
export function installFeed(sql: SqlLike, ddl: FeedDDL, gap: boolean): { epoch: string; created: boolean } {
  for (const name of feedTriggers(sql).keys()) sql.exec(`DROP TRIGGER IF EXISTS ${q(name)}`);
  // A new `seq` space: the spill of the old one goes with it.
  if (gap) for (const t of [FEED_TABLE, ...SPILL_TABLES]) sql.exec(`DROP TABLE IF EXISTS ${q(t)}`);
  for (const stmt of ddl.create) sql.exec(stmt);
  for (const stmt of ddl.triggers.values()) sql.exec(stmt);
  let epoch = gap ? null : readMeta(sql, EPOCH_META);
  if (epoch === null) {
    epoch = b64url(crypto.getRandomValues(new Uint8Array(16)));
    writeMeta(sql, EPOCH_META, epoch);
    writeMeta(sql, FLOOR_META, "0");
  }
  if (readMeta(sql, COVERAGE_META) !== ddl.coverage) writeMeta(sql, COVERAGE_META, ddl.coverage);
  return { epoch, created: gap };
}

/**
 * A boot with the mode off (D-b8): one read; when it finds any part of the feed, the triggers, the table, the spill,
 * the index and the epoch go in one transaction (`transaction`). The grant key and the claims version record stay.
 * Answers whether it dropped anything.
 */
export function dropFeed(sql: SqlLike, transaction: (fn: () => void) => void): boolean {
  const meta = metaExists(sql);
  const found = sql
    .exec(
      `SELECT type, name FROM sqlite_master WHERE (type = 'trigger' AND substr(name, 1, ?) = ?) OR name IN (SELECT value FROM json_each(?))` +
        (meta ? ` UNION ALL SELECT 'meta', "key" FROM ${META} WHERE "key" IN (?, ?, ?)` : ""),
      TRIGGER_PREFIX.length,
      TRIGGER_PREFIX,
      JSON.stringify([FEED_TABLE, SESSION_EXPIRY_INDEX, ...SPILL_TABLES]),
      ...(meta ? [EPOCH_META, COVERAGE_META, FLOOR_META] : []),
    )
    .toArray();
  if (!found.length) return false;
  transaction(() => {
    for (const r of found) if (r.type === "trigger") sql.exec(`DROP TRIGGER IF EXISTS ${q(String(r.name))}`);
    for (const t of [FEED_TABLE, ...SPILL_TABLES]) sql.exec(`DROP TABLE IF EXISTS ${q(t)}`);
    sql.exec(`DROP INDEX IF EXISTS ${q(SESSION_EXPIRY_INDEX)}`);
    if (meta) sql.exec(`DELETE FROM ${META} WHERE "key" IN (?, ?, ?)`, EPOCH_META, COVERAGE_META, FLOOR_META);
  });
  return true;
}

/**
 * §4.3's emergency rotation empties the spill as a whole: its rows and its folded pages (whose `ix` are under the
 * retired `Kf`), in the caller's transaction, so neither is ever emptied without the other. A spill left as folded
 * pages without rows would announce `spill: { from, to }` over an empty filter. No-op when the feed is not installed.
 */
export function emptySpill(sql: SqlLike): void {
  const tables = sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)`, SPILL_TABLE, FOLDED_TABLE).toArray();
  for (const r of tables) sql.exec(`DELETE FROM ${q(String(r.name))}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Safe point (§3.2, D-b7)

/** The last allocated `seq` (`sqlite_sequence`, which AUTOINCREMENT keeps across deletes). */
export function feedHead(sql: SqlLike): number {
  return Number(one(sql, `SELECT seq FROM sqlite_sequence WHERE name = ?`, FEED_TABLE)?.seq ?? 0);
}

/**
 * The safe point: `(head, now)` with no transaction open, else `(h_open, t_open)` of the oldest open one. Every row
 * above the head commits at or after the time. Today workerd runs no other event during a transaction (D-b7), so the
 * second case never arises; the rule is already right if that changes.
 */
export class SafePoint {
  readonly #open: Array<{ h: number; t: number }> = [];

  /** The adapter's outermost transaction opened (its first statement has not run yet). */
  open(h: number, t: number): { h: number; t: number } {
    const e = { h, t };
    this.#open.push(e);
    return e;
  }

  /** That transaction committed or rolled back. */
  close(e: { h: number; t: number }): void {
    const i = this.#open.indexOf(e);
    if (i !== -1) this.#open.splice(i, 1);
  }

  read(head: number, now: number): { head: number; at: number } {
    const o = this.#open[0];
    return o ? { head: o.h, at: o.t } : { head, at: now };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The claims version record (§2.6)

/** Renewals per second a `claimsVersion` bump may add with `claimsRollout: "auto"` (D-b19). */
export const ROLLOUT_RATE = 150;

/**
 * Live sessions, at most `limit`: unexpired rows over `session(expiresAt)` (ISO text, so index order is time order),
 * never more than `limit` index entries read (D-b21).
 */
export function liveSessions(sql: SqlLike, options: BetterAuthOptions, now: number, limit: number): number {
  const s = tableSpecs(options).find((x) => x.key === "session");
  const exp = s?.columns.find((c) => c.field === "expiresAt")?.name;
  if (!s || !exp) return 0;
  return Number(one(sql, `SELECT count(*) AS n FROM (SELECT 1 FROM ${q(s.name)} WHERE ${q(exp)} > ? LIMIT ?)`, new Date(now).toISOString(), limit)?.n ?? 0);
}

/**
 * The live count `"auto"` and the status endpoint read (D-b21): at most `150 · reconfirmAfter` (seconds) index
 * entries, at least 1 (a sub-second window still counts). The one formula both use: what the status reports is what
 * a bump's W was computed from.
 */
export function boundedLiveSessions(sql: SqlLike, options: BetterAuthOptions, now: number, reconfirmAfterMs: number): { n: number; limit: number } {
  const limit = Math.max(1, Math.floor((ROLLOUT_RATE * reconfirmAfterMs) / 1000));
  return { n: liveSessions(sql, options, now, limit), limit };
}

export function readClaimsVersion(sql: SqlLike): ClaimsVersionRecord | null {
  const v = readMeta(sql, CLAIMS_VERSION_META);
  if (v === null) return null;
  try {
    const r = JSON.parse(v) as ClaimsVersionRecord;
    return typeof r.cv === "string" && typeof r.cvAt === "number" ? r : null;
  } catch {
    return null;
  }
}

/** The visible names recorded beside the claims version (`recordClaimsVersion`), or null. */
function readVisible(sql: SqlLike): VisibleNames | null {
  try {
    const v = JSON.parse(readMeta(sql, BODY_VISIBLE_META) ?? "null") as unknown;
    return Array.isArray(v) && v.length === 3 && v.every((l) => Array.isArray(l) && l.every((n) => typeof n === "string")) ? (v as VisibleNames) : null;
  } catch {
    return null;
  }
}

/** A rollout is open for `min(W, reconfirmAfter)` after its start (§2.6). */
export const openUntil = (at: number | null, w: number | null, reconfirmAfterMs: number) => (at === null ? -Infinity : at + Math.min(w ?? Infinity, reconfirmAfterMs));


/**
 * Records the configured claims version at boot (§2.6): unchanged, nothing; absent, the first record; otherwise a bump,
 * with W from the bounded live count for `"auto"` (`n / 150 s⁻¹`; null when the count reaches `150 · reconfirmAfter`).
 * The caller runs it in one transaction. Answers the record (its `cv` is the one grants carry) and what to log.
 *
 * `visible` (get-session-worker.md §1.2, G11): the names `/get-session` shows per output when the Worker serves it, kept
 * beside the record, and kept while Q12 is off. No body issued under one effective Q12 state is served after it changes
 * (D-70; review A of #364, B1 and B2): off drops the `~b<bv>` suffix, under which no Worker serves a body; back on while
 * grants with a body from before can still pass check 7 (the last suffixed version's: `cv1` of the off record until its
 * window closes) folds a new epoch into the suffix (`~b<bv>.<epoch>`, `body_epoch`), so their version is no longer the
 * current one, and takes W = 0. A bump that makes a name visible before invisible now (a field hidden or removed) takes
 * W = 0 too, checked first: a privacy change is not spread. Otherwise a bump that only adds or drops the suffix takes no
 * turns (W null): no body exists to retire. `bv` hashes the hidden lists, so a hide always changes `cv`.
 */
export function recordClaimsVersion(sql: SqlLike, options: BetterAuthOptions, s: FeedSettings, now: number, visible: VisibleNames | null = null): { record: ClaimsVersionRecord; warnings: string[] } {
  const old = readClaimsVersion(sql);
  const before = readVisible(sql);
  const epoch = Number(readMeta(sql, BODY_EPOCH_META) ?? "0") || 0;
  const on = hasBodyVersion(s.claimsVersion);
  // Q12 back on while grants with a body from its last on-era can still pass check 7 once the old version is `cv2`.
  const priorBodies = !!old && on && !hasBodyVersion(old.cv) && old.cv1 !== null && hasBodyVersion(old.cv1) && now < openUntil(old.cvAt, old.cvW, s.reconfirmAfterMs);
  const e = priorBodies ? epoch + 1 : epoch;
  const cv = on && e > 0 ? `${s.claimsVersion}.${e}` : s.claimsVersion;
  if (old?.cv === cv) {
    // The same cv, so the same schema (`bv` hashes it): only a missing record of its names is written.
    if (visible && !before) writeMeta(sql, BODY_VISIBLE_META, JSON.stringify(visible));
    return { record: old, warnings: [] };
  }
  const warnings: string[] = [];
  let record: ClaimsVersionRecord;
  if (!old) {
    record = { cv, cvAt: now, cvW: 0, cv1: null, cvAt1: null, cvW1: null, cv2: null };
  } else {
    const { n, limit } = boundedLiveSessions(sql, options, now, s.reconfirmAfterMs);
    const auto = n >= limit ? null : Math.ceil((n * 1000) / ROLLOUT_RATE);
    const live = `up to ${n}${n >= limit ? "+" : ""} live sessions`;
    const hidden = before && visible && (hasBodyVersion(old.cv) || priorBodies) ? hiddenSince(before, visible) : [];
    const toggled = withoutBodyVersion(old.cv) === withoutBodyVersion(cv) && hasBodyVersion(old.cv) !== on;
    let w = auto;
    if (hidden.length) {
      w = 0;
      warnings.push(
        `ember: auth /get-session's output no longer shows ${hidden.join(", ")}: every grant on claims version ${priorBodies ? `${old.cv} or ${old.cv1}` : old.cv} (${live}) ` +
          "renews at the Auth DO on its next request, at once, not spread (docs/design/get-session-worker.md G11); ship such a change off-peak",
      );
    } else if (priorBodies) {
      w = 0;
      warnings.push(
        `ember: auth /get-session served in the Worker again within reconfirmAfter of turning it off: every grant on claims version ${old.cv} or ${old.cv1} (${live}) ` +
          "renews at the Auth DO on its next request, at once, so no body from before is served (docs/design/get-session-worker.md, Q12 as built, q12-2); ship such a change off-peak",
      );
    } else if (toggled) w = null;
    else if (s.claimsRollout !== "auto") {
      w = s.claimsRollout;
      if (auto === null || w < auto) {
        warnings.push(
          `ember: auth claimsRollout ${w} ms is shorter than ${n} live sessions / ${ROLLOUT_RATE} per second: ` +
            "this claimsVersion bump can send more renewals to the Auth DO than it serves (docs/design/auth-refresh.md §6.3)",
        );
      }
    }
    // §2.6: this bump drops `old.cv2`; its grants whose turn in the rollout that replaced it (`cvAt1`, `cvW1`) has not
    // come renew at the Auth DO at once. A bump during the open rollout of `old.cv` alone keeps every deadline (`old.cv1`
    // becomes `cv2`, valid until the earlier of its turns): logged without that claim.
    if (old.cv2 !== null && now < openUntil(old.cvAt1, old.cvW1, s.reconfirmAfterMs)) {
      warnings.push(
        `ember: auth claimsVersion ${cv} while the rollout that replaced ${old.cv2} is still open: grants still on ` +
          `${old.cv2} whose turn has not come renew at the Auth DO at once`,
      );
    } else if (old.cv1 !== null && now < openUntil(old.cvAt, old.cvW, s.reconfirmAfterMs)) {
      warnings.push(
        `ember: auth claimsVersion ${cv} while the rollout of ${old.cv} is still open: grants on ${old.cv1} keep ` +
          "their deadlines (the earlier of their turns in both rollouts)",
      );
    }
    record = { cv, cvAt: now, cvW: w, cv1: old.cv, cvAt1: old.cvAt, cvW1: old.cvW, cv2: old.cv1 };
  }
  writeMeta(sql, CLAIMS_VERSION_META, JSON.stringify(record));
  if (visible) writeMeta(sql, BODY_VISIBLE_META, JSON.stringify(visible));
  if (e !== epoch) writeMeta(sql, BODY_EPOCH_META, String(e));
  return { record, warnings };
}

/** D-b22: the reconfirmation rate the supported scale leaves (≈ 390/s of ceiling minus 150/s for a rollout). */
export const SUPPORTED_RECONFIRM_RATE = 240;
const RECONFIRM_WINDOW_MS = 600_000;
const RECONFIRM_META = "reconfirm_rate";
const RECONFIRM_SAVE_MS = 10_000;

/**
 * D-b22: the DO's reconfirmation renewals over a rolling 10 minutes: the current window's count and the last one's,
 * weighted by how much of it still overlaps; in memory, persisted once per window (when it rolls).
 */
export class ReconfirmRate {
  #w: { start: number; count: number; last: number } | null = null;
  #savedAt = -Infinity;

  #load(sql: SqlLike, now: number): { start: number; count: number; last: number } {
    if (this.#w) return this.#w;
    try {
      const v = JSON.parse(readMeta(sql, RECONFIRM_META) ?? "null") as { start?: unknown; count?: unknown; last?: unknown } | null;
      if (v && typeof v.start === "number" && typeof v.count === "number" && typeof v.last === "number") return (this.#w = { start: v.start, count: v.count, last: v.last });
    } catch {
      // A missing or unreadable record: a new window.
    }
    return (this.#w = { start: now, count: 0, last: 0 });
  }

  #roll(sql: SqlLike | null, now: number) {
    const w = this.#w!;
    if (now - w.start < RECONFIRM_WINDOW_MS) return;
    const windows = Math.floor((now - w.start) / RECONFIRM_WINDOW_MS);
    this.#w = { start: w.start + windows * RECONFIRM_WINDOW_MS, count: 0, last: windows === 1 ? w.count : 0 };
    if (sql) writeMeta(sql, RECONFIRM_META, JSON.stringify(this.#w));
  }

  /** Counts one renewal at `now`; answers the rate per second. */
  note(sql: SqlLike, now: number): number {
    this.#load(sql, now);
    this.#roll(sql, now);
    this.#w!.count++;
    // The open window too, at most once per 10 s: a restart (every deploy) or an eviction loses at most 10 s of
    // counts, so the rate `ember deploy` reads right after a deploy still says when it is beyond the supported scale.
    if (now - this.#savedAt >= RECONFIRM_SAVE_MS) {
      writeMeta(sql, RECONFIRM_META, JSON.stringify(this.#w));
      this.#savedAt = now;
    }
    return this.rate(now, sql);
  }

  /** Renewals per second over the last 10 minutes. */
  rate(now: number, sql?: SqlLike): number {
    if (!this.#w && sql) this.#load(sql, now);
    if (!this.#w) return 0;
    this.#roll(null, now);
    const w = this.#w;
    const overlap = Math.max(0, 1 - (now - w.start) / RECONFIRM_WINDOW_MS);
    return (w.last * overlap + w.count) / (RECONFIRM_WINDOW_MS / 1000);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Pages (§3.3)

/** What every page of one answer shares, read in one synchronous step (the safe point first). */
export interface FeedPoint {
  ep: string;
  head: number;
  at: number;
  floor: number;
  /** The spill's range `[from, to)`, `to` = `floor`; null with no folded page (§3.3). */
  spill: { from: number; to: number } | null;
  record: ClaimsVersionRecord;
}

/**
 * The spill's range: from the first `seq` of the oldest folded page still kept to the floor (folded pages are always
 * contiguous below the floor: a fold adds the pages just below the new floor, the cap and the prune drop the oldest).
 * A folded page holds at least one row, so a page that had none (every row rolled back) leaves `from` above it: a grant
 * there is `feed-floor`, never covered by keys that were not folded.
 */
export function readSpillRange(sql: SqlLike, floor: number): { from: number; to: number } | null {
  const r = one(sql, `SELECT min(n) AS n FROM ${q(FOLDED_TABLE)}`);
  return r?.n === null || r?.n === undefined ? null : { from: Number(r.n) * PAGE_SIZE, to: floor };
}

export function readFeedPoint(sql: SqlLike, safe: SafePoint, now: number): FeedPoint {
  const { head, at } = safe.read(feedHead(sql), now);
  const ep = readMeta(sql, EPOCH_META);
  const record = readClaimsVersion(sql);
  if (ep === null || record === null) throw new Error("auth: the feed is not installed");
  const floor = Number(readMeta(sql, FLOOR_META) ?? 0);
  return { ep, head, at, floor, spill: readSpillRange(sql, floor), record };
}

/** Whether the floor, the spill's start and the epoch are still the point's (a fold or a prune since makes it stale). */
export function pointCurrent(sql: SqlLike, p: FeedPoint): boolean {
  const floor = Number(readMeta(sql, FLOOR_META) ?? 0);
  const spill = readSpillRange(sql, floor);
  return floor === p.floor && readMeta(sql, EPOCH_META) === p.ep && spill?.from === p.spill?.from && spill?.to === p.spill?.to;
}


/** Integers or null only: `JSON.stringify` maps `NaN`/`±Infinity` to `null` and `-0` to `0`, which the MAC would not tell apart. */
function assertSignable(p: Omit<AuthFeedPage, "mac">): void {
  const nums: Array<[string, number | null]> = [["n", p.n], ["head", p.head], ["at", p.at], ["floor", p.floor], ["cvAt", p.cvAt], ["cvW", p.cvW], ["cvAt1", p.cvAt1], ["cvW1", p.cvW1]];
  if (p.spill) nums.push(["spill.from", p.spill.from], ["spill.to", p.spill.to]);
  for (const [k, v] of nums) if (v !== null && !(Number.isSafeInteger(v) && !Object.is(v, -0))) throw new Error(`auth: feed page ${k} is not a safe integer (${v})`);
}

/**
 * The page's MAC under `Kf`. `Kf` also hashes the row keys (`Kf(k)`); the two uses are separated by their inputs (row
 * keys start with `s:`, `u:`, `k:` or `kx:`, a MAC input with `["ember/feed-page/v1"`); b3's spill MAC takes its own tag.
 */
export async function signPage(kf: CryptoKey, p: Omit<AuthFeedPage, "mac">): Promise<AuthFeedPage> {
  assertSignable(p);
  return { ...p, mac: b64url(new Uint8Array(await crypto.subtle.sign("HMAC", kf, pageMacInput(p)))) };
}


/**
 * The hashed rows of recent pages, kept in memory (§3.3), so a page read costs no hashing: per page, its rows up to the
 * `seq` loaded so far. The caller serializes its calls; `reset` on a new epoch or grant key.
 */
export class FeedIndex {
  #id = "";
  readonly #pages = new Map<number, { upTo: number; recs: Uint8Array }>();

  /** The page's records with `seq ≤ head` (all rows at or below a safe head have committed). */
  async records(sql: SqlLike, kf: CryptoKey, id: string, n: number, head: number): Promise<Uint8Array> {
    if (id !== this.#id) {
      this.#id = id;
      this.#pages.clear();
    }
    const start = n * PAGE_SIZE;
    const until = Math.min(head, start + PAGE_SIZE - 1);
    let e = this.#pages.get(n) ?? { upTo: start - 1, recs: new Uint8Array(0) };
    if (e.upTo < until) {
      const rows = sql.exec(`SELECT seq, k FROM ${q(FEED_TABLE)} WHERE seq > ? AND seq <= ? ORDER BY seq`, Math.max(e.upTo, start - 1), until).toArray();
      const hashes = await Promise.all(rows.map((r) => hashRowKey(kf, String(r.k))));
      const add = new Uint8Array(rows.length * ROW_BYTES);
      rows.forEach((r, i) => {
        const off = Number(r.seq) - start;
        add[i * ROW_BYTES] = off >> 8;
        add[i * ROW_BYTES + 1] = off & 0xff;
        add.set(hashes[i]!, i * ROW_BYTES + 2);
      });
      const recs = new Uint8Array(e.recs.length + add.length);
      recs.set(e.recs);
      recs.set(add, e.recs.length);
      e = { upTo: until, recs };
      this.#pages.set(n, e);
    }
    // A later answer may have loaded the page past this one's head (a point read before an await, `signingKey()`): the
    // records above `head` are cut here, never served.
    let end = e.recs.length;
    while (end > 0 && start + ((e.recs[end - ROW_BYTES]! << 8) | e.recs[end - ROW_BYTES + 1]!) > head) end -= ROW_BYTES;
    return e.recs.subarray(0, end);
  }

  /** Forgets pages below `n` (pruned). */
  dropBelow(n: number): void {
    for (const k of this.#pages.keys()) if (k < n) this.#pages.delete(k);
  }
}

/**
 * The point an answer was built for is older than a prune: its floor is no longer the stored one, so a page it names may
 * have been deleted (and would come back empty and exact). The caller reads a new point and tries again.
 */
export class FeedPointStale extends Error {
  constructor() {
    super("auth: the feed was pruned after this answer's safe point");
    this.name = "FeedPointStale";
  }
}

/**
 * Pages `from` … up to `MAX_PAGES` or up to `page(head)` (§3.3), all under the same safe point `p`; `from` is clamped to
 * `[page(floor), page(head)]`, so every answer is exact and the last page of a short run contains the head. The caller
 * runs it on the feed queue, after any prune; a point whose floor or epoch is no longer the stored one throws
 * `FeedPointStale` (a page below the stored floor is gone, and would be signed empty).
 */
export async function buildPages(o: { sql: SqlLike; index: FeedIndex; kf: CryptoKey; kid: string; point: FeedPoint; from: number; max?: number }): Promise<AuthFeedPage[]> {
  const { point: p } = o;
  const last = pageOf(p.head);
  const first = Math.min(Math.max(o.from, pageOf(p.floor)), last);
  const out: AuthFeedPage[] = [];
  for (let n = first; n <= last && out.length < (o.max ?? MAX_PAGES); n++) {
    // Checked right before each page's rows are read (`records` reads them before its first await): a fold or a prune
    // between two pages (writes run during the hashing awaits) may have deleted this one, which would be signed empty.
    if (!pointCurrent(o.sql, p)) throw new FeedPointStale();
    const recs = await o.index.records(o.sql, o.kf, `${p.ep} ${o.kid}`, n, p.head);
    const r = p.record;
    out.push(
      await signPage(o.kf, {
        ep: p.ep,
        kid: o.kid,
        n,
        closed: p.head >= (n + 1) * PAGE_SIZE - 1,
        head: p.head,
        at: p.at,
        floor: p.floor,
        spill: p.spill,
        cv: r.cv,
        cvAt: r.cvAt,
        cvW: r.cvW,
        cv1: r.cv1,
        cvAt1: r.cvAt1,
        cvW1: r.cvW1,
        cv2: r.cv2,
        rows: b64url(recs),
      }),
    );
  }
  return out;
}

/**
 * Exact pages one prune call deletes at most (§3.3 step 3's per-call bound). Since b3 the fold keeps
 * `page(head) − page(floor) ≤ 15`, so this bound is implied by the window and never binds; kept for a window change.
 */
export const PRUNE_PAGES_PER_CALL = 16;

/** What one prune call did: the floor after it, and whether the spill changed (its filter must be rebuilt). */
export interface PruneResult {
  floor: number;
  spillChanged: boolean;
}

/**
 * The bounded prune (§3.3), in order; the caller runs it in one transaction:
 * 1. folded pages whose newest row is older than `retentionMs` leave the spill, oldest first, stopping at the first
 *    recent one and after `PRUNE_FOLDED_PER_CALL` pages: the spill rows below the oldest folded page left are deleted
 *    (a range of the `seq` primary key: ≤ 65,536 rows, no per-key index to update), all of them when none is left. A
 *    key also written in a newer page has a row there too, so `[spill.from, floor)` has no hole. Stopping at the first
 *    recent page is exact while `max_at` grows with `n` (rows commit in `seq` order, D-b7's safe point); a page out of
 *    order would only delay the older ones by at most `retentionMs`, never delete a recent one;
 * 2. (the cap of `SPILL_CAP_PAGES` folded pages is the fold trigger's);
 * 3. **only when no folded page remains**, exact pages below `page(head)` whose newest row is older than `retentionMs`
 *    are deleted whole, from the floor up, stopping at the first page with a recent row and after
 *    `PRUNE_PAGES_PER_CALL` pages. Step 3 moves the floor without folding: with folded pages left, it would stretch
 *    `[spill.from, floor)` over keys that were never folded (seeded bug 32).
 *
 * Each exact page is read by its `seq` range (the primary key). **`page(head)` is never deleted** (D-b16): the next row
 * lands in it again. `floor` only moves up.
 */
export function pruneFeed(sql: SqlLike, o: { head: number; retentionMs: number; now: number }): PruneResult {
  const cutoff = o.now - o.retentionMs;
  let spillChanged = false;
  const old = sql.exec(`SELECT n, max_at FROM ${q(FOLDED_TABLE)} ORDER BY n LIMIT ?`, PRUNE_FOLDED_PER_CALL + 1).toArray();
  let gone = 0;
  while (gone < Math.min(old.length, PRUNE_FOLDED_PER_CALL) && Number(old[gone]!.max_at) < cutoff) gone++;
  if (gone > 0) {
    spillChanged = true;
    sql.exec(`DELETE FROM ${q(FOLDED_TABLE)} WHERE n <= ?`, Number(old[gone - 1]!.n));
    const left = one(sql, `SELECT min(n) AS n FROM ${q(FOLDED_TABLE)}`)?.n;
    if (left === null || left === undefined) sql.exec(`DELETE FROM ${q(SPILL_TABLE)}`);
    else sql.exec(`DELETE FROM ${q(SPILL_TABLE)} WHERE seq < ?`, Number(left) * PAGE_SIZE);
  }
  const floor = Number(readMeta(sql, FLOOR_META) ?? 0);
  if (one(sql, `SELECT 1 AS x FROM ${q(FOLDED_TABLE)} LIMIT 1`)) return { floor, spillChanged };
  const stop = Math.min(pageOf(o.head), pageOf(floor) + PRUNE_PAGES_PER_CALL);
  let m = pageOf(floor);
  while (m < stop) {
    const newest = one(sql, `SELECT max(at) AS at FROM ${q(FEED_TABLE)} WHERE seq >= ? AND seq < ?`, m * PAGE_SIZE, (m + 1) * PAGE_SIZE);
    if (newest?.at !== null && newest?.at !== undefined && Number(newest.at) >= cutoff) break;
    m++;
  }
  if (m * PAGE_SIZE <= floor) return { floor, spillChanged };
  sql.exec(`DELETE FROM ${q(FEED_TABLE)} WHERE seq < ?`, m * PAGE_SIZE);
  writeMeta(sql, FLOOR_META, String(m * PAGE_SIZE));
  return { floor: m * PAGE_SIZE, spillChanged };
}
