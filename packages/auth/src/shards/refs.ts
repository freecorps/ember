/**
 * The organization tier's references to users across Auth shards (docs/design/auth-sharding.md §6.2–§6.3, D-c8, #217
 * c5a1): a user lives on its home H, and the rows that name it (a member, a team member, an invitation by it, an SSO
 * provider it registered) on their organization's shard O, so the foreign keys and their `ON DELETE CASCADE` are gone
 * at N > 1 (`ddl.ts` `ORG_USER_REFS`) and this module replaces them:
 *
 * - **`refAdd`** (§6.2, RA7, RB7, RC2). Before O commits the first row naming user U, O registers with U's home by a
 *   synchronous RPC, outside any transaction, with O's counter `v`. H records O in `_ember_auth_refs` and answers U's
 *   row, or `deleted` when U is gone (an id is never reused, RC22). O keeps the answer in `_ember_auth_ref_pending`
 *   for 60 s on its own clock: a commit must follow its registration within that window, or O registers again.
 * - **The cascade.** H's user delete queues `userDeleted` to every shard in its refs, in the delete's transaction. O
 *   applies it in one transaction: the four tables' rows naming U, the copy, and a 10-minute tombstone that refuses a
 *   later commit for U (it outlives the 60 s window by 9 minutes). The local half, for the rows on H itself, is one
 *   `<table>__ember_user_cascade` trigger per table (the foreign key's cascade, §6.2).
 * - **`refDel`.** When the last row naming U leaves O, O deletes the copy and queues `refDel(U, O, v)` to H in the same
 *   transaction. H keeps the newest `v` per (U, O), the removed entry as a 10-minute tombstone: a late `refAdd` with an
 *   older `v` cannot undo a `refDel`. A re-add after the tombstone is gone would only list O again, a harmless superset:
 *   at worst H sends O a `userDeleted` that changes nothing (D-85).
 * - **The member-user copy** (§6.3). O writes U's row from the `refAdd` answer in the transaction of the first row that
 *   names U (unless a copy exists), and serves `user where id IN (…)` and member → user joins from it (`router.ts`).
 * - **`uver` and the feed** (§6.3, D-c18, #217 c5a2). H keeps `_ember_auth_user_meta(userId, uver, deleted, deletedAt)`:
 *   every write of the user row bumps `uver` (a trigger: every path, the plugins' columns included), and a delete keeps
 *   the row as a 30-day tombstone, which `refAdd` answers `deleted` from. Every update queues `userRow(U, uver, row)` (the
 *   copy's columns only) to each shard H lists live, in the update's transaction. O applies a row only when it still
 *   references U (a copy, a registration, or one in flight) and the row is newer by `uver`; otherwise it answers with
 *   `refDel`, so H stops listing it. A registration in flight (`_ember_auth_ref_inflight`, from the `v` it draws to its
 *   answer) keeps the newest row it receives, so an update H sent between its answer and O's commit is not lost.
 *
 * Commit triggers enforce the rule whatever path writes a row: a row naming a tombstoned user, or one with neither a
 * copy nor a registration of the last 60 s (on the database's clock), is refused (fail closed). Installed only on Auth
 * shards (the `testShards` flag with N > 1).
 *
 * **An answer older than O's own `refDel`** (review A F1). H may answer `refAdd(v1)` before O's `refDel(v3)` for the
 * same user reaches it: H then drops O, so a row committed on that answer would miss the user's delete. O keeps the
 * `v` of its last `refDel` per user (its own row in `_ember_auth_refs`, dead, pruned after 10 minutes), and
 * `register()` takes an answer older than it as `stale`, like H's own `stale`: one more registration with a fresh `v`.
 * A `refDel` after the registration deletes it (`_d`), so the commit is refused. Every order of these messages is
 * enumerated in `test/node/shard-refs-orders.test.ts`.
 */
import { APIError } from "better-auth/api";
import { inList } from "../adapter.ts";
import { ORG_USER_REFS, USER_JOURNAL_TABLE, type SqlLike, type TableSpec } from "../ddl.ts";
import { notRoutable, shardOf } from "../routing.ts";
import { enqueue, QUEUE_TABLE, SQL_NOW_MS, type QueueMsg } from "./queues.ts";
import { authBusy, within } from "./reservations.ts";
import { USER_SEV_DDL, USER_SEV_TABLE } from "./app-sync.ts";

const REFS = "_ember_auth_refs";
const COPY = "_ember_auth_member_users";
const PENDING = "_ember_auth_ref_pending";
const TOMBS = "_ember_auth_ref_tombs";
const COUNTER = "_ember_auth_ref_v";
const INFLIGHT = "_ember_auth_ref_inflight";
const META = "_ember_auth_user_meta";
/** The copy and the registrations, by name: the membership mirror's triggers read a user's home there (#217 c5b1). */
export const REF_TABLES = { copy: COPY, pending: PENDING, tombs: TOMBS } as const;

/** §6.2: a row naming U commits within this long of O's registration with U's home, on O's clock. */
export const REGISTRATION_MS = 60_000;
/** §6.2: O refuses a commit for a user its `userDeleted` named, this long (the window plus 9 minutes). */
export const USER_TOMBSTONE_MS = 600_000;
/** D-85: H keeps a removed reference (`refDel`) and its `v` this long. */
export const REF_TOMBSTONE_MS = 600_000;
/** D-c18: H keeps a deleted user's meta row (its last `uver`) this long. */
export const META_TOMBSTONE_MS = 30 * 86_400_000;
/** §4.2: a remote call's deadline. */
const DEADLINE_MS = 2000;
/** D-94's backfill (#217 c5b2): users per alarm batch, and the pause between batches. */
const REP_BATCH = 200;
const REP_PACE_MS = 100;
const REP_VERSION = "rep_version";
const REP_CURSOR = "rep_backfill";
/** The prefix of the commit triggers' refusals (`refusalOf`). */
const REFUSAL = "AuthRefs";
/**
 * The member-user copy's fields (§6.3): what Better Auth's organization reads take from a user (`id`, `name`, `email`,
 * `image`: `listMembers`, `findFullOrganization`, the member → user joins) and the user schema's other required fields,
 * so a row served from the copy parses as a user (`emailVerified`, `createdAt`, `updatedAt`). Nothing else leaves H: not
 * the `refAdd` answer, not the feed (`userRow`).
 */
export const COPY_FIELDS = ["id", "name", "email", "image", "emailVerified", "createdAt", "updatedAt"] as const;
/** What a trigger refuses a change of a row's user reference with (`refusalOf`). */
export const REF_CHANGED = `${REFUSAL}: changed`;
/** A trigger's refusal, as SQLite reports it with or without a prefix and a result code after it. */
const REFUSAL_RE = new RegExp(`(?:^|: )${REFUSAL}: (deleted|unregistered|changed)(?=$|:)`);

export const REFS_TABLES_DDL = [
  // D-94's version and backfill cursor (#217 c5b2): the Auth DO's own meta table, as its boot creates it.
  `CREATE TABLE IF NOT EXISTS "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`,
  // H: the shards that hold a row naming one of its users; `live` 0 is a `refDel` tombstone keeping its `v` (D-85).
  `CREATE TABLE IF NOT EXISTS "${REFS}" ("userId" TEXT NOT NULL, "shard" INTEGER NOT NULL, "v" INTEGER NOT NULL, "live" INTEGER NOT NULL, "at" INTEGER NOT NULL, PRIMARY KEY ("userId", "shard")) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${REFS}_dead" ON "${REFS}" ("at") WHERE "live" = 0`,
  // H: a user's queued `userRow`s, for the delete's strip (`_d`): O(rows of U), not a scan of the queue (review A on #392).
  `CREATE INDEX IF NOT EXISTS "${REFS}_queued_rows" ON "${QUEUE_TABLE}" (json_extract("msg", '$.u')) WHERE json_extract("msg", '$.t') = 'userRow'`,
  // O: the member-user copy (§6.3): the user row as its home stored it (JSON), the home, and the row's `uver`.
  // `rep` (D-94, #217 c5b2): with `user` replication on, the replica spec's user fields (physical columns), else NULL.
  `CREATE TABLE IF NOT EXISTS "${COPY}" ("id" TEXT PRIMARY KEY, "home" INTEGER NOT NULL, "row" TEXT NOT NULL, "uver" INTEGER NOT NULL, "rep" TEXT) WITHOUT ROWID`,
  // O: the registrations of the requests in progress, with the home's answer (or a newer row), until 60 s after them.
  `CREATE TABLE IF NOT EXISTS "${PENDING}" ("userId" TEXT PRIMARY KEY, "home" INTEGER NOT NULL, "row" TEXT NOT NULL, "uver" INTEGER NOT NULL, "at" INTEGER NOT NULL, "rep" TEXT) WITHOUT ROWID`,
  // O: the registrations sent and not answered yet (by their `v`), with the newest row the feed brought meanwhile
  // (none yet: NULL). Cleared at the answer, by `userDeleted`, or after 60 s (a request that never got one).
  `CREATE TABLE IF NOT EXISTS "${INFLIGHT}" ("userId" TEXT NOT NULL, "v" INTEGER NOT NULL, "row" TEXT, "uver" INTEGER NOT NULL, "at" INTEGER NOT NULL, "rep" TEXT, PRIMARY KEY ("userId", "v")) WITHOUT ROWID`,
  // H: per user, its version and the delete tombstone (D-c18). `deletedAt` is stamped from the Auth DO's clock by the
  // delete's own path (`stampDeleted`), or by the next prune when a delete took another path (NULL until then).
  `CREATE TABLE IF NOT EXISTS "${META}" ("userId" TEXT PRIMARY KEY, "uver" INTEGER NOT NULL, "deleted" INTEGER NOT NULL, "deletedAt" INTEGER) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS "${META}_deleted" ON "${META}" ("deletedAt") WHERE "deleted" = 1`,
  // O: the users a `userDeleted` named (or a `refAdd` answered gone), 10 minutes.
  `CREATE TABLE IF NOT EXISTS "${TOMBS}" ("userId" TEXT PRIMARY KEY, "at" INTEGER NOT NULL) WITHOUT ROWID`,
  // O: its reference counter `v` (§6.2), one row.
  `CREATE TABLE IF NOT EXISTS "${COUNTER}" ("k" INTEGER PRIMARY KEY CHECK ("k" = 0), "v" INTEGER NOT NULL)`,
  `INSERT OR IGNORE INTO "${COUNTER}" ("k", "v") VALUES (0, 0)`,
];

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
const ident = (s: string) => s.replace(/[^A-Za-z0-9]/g, "_");
const columnOf = (t: TableSpec, field: string) => t.columns.find((c) => c.field === field)?.name;
/** D-94: `rep`'s JSON, the user row's `cols` (the replica spec's user fields) as stored, in chunks of 63 pairs. */
function repSql(cols: readonly string[], alias: string): string {
  const pairs = cols.map((c) => `'${c.replaceAll("'", "''")}', ${alias}.${q(c)}`);
  const chunks: string[] = [];
  for (let i = 0; i < pairs.length; i += 63) chunks.push(`json_object(${pairs.slice(i, i + 63).join(", ")})`);
  return chunks.length ? chunks.reduce((a, b) => `json_patch(${a}, ${b})`) : "json_object()";
}

/** The tables of §6.2 present in this schema, with their user column (physical names). */
export function refTablesOf(specs: readonly TableSpec[]): Array<{ key: string; table: string; col: string }> {
  return Object.entries(ORG_USER_REFS).flatMap(([key, field]) => {
    const t = specs.find((s) => s.key === key);
    const col = t && columnOf(t, field);
    return t && col ? [{ key, table: t.name, col }] : [];
  });
}

/**
 * The tables and triggers of this module (every statement idempotent: triggers are dropped and created again):
 * - on each of §6.2's tables: the commit check (`_i`, a tombstoned or unregistered user refused), the copy written from
 *   the registration (`_c`), a user reference that never changes (`_u`), and the last row's `refDel` (`_d`);
 * - on the user table: the local cascade (`<table>__ember_user_cascade`, §6.2's name, which c7 creates too); `uver`
 *   bumped by every write (`_i`, `_u`, `_d`: D-c18); the feed of each update to the shards H lists live, and to the
 *   local copy (`_u`); the `userDeleted` fan-out with the local tombstone and the meta tombstone (`_d`), which also
 *   strips the user's fields from every `userRow` still queued (the delete reaches those shards right behind them).
 */
export function refsDDL(specs: readonly TableSpec[], self: number, rep: readonly string[] | null = null): string[] {
  const out = [...REFS_TABLES_DDL, ...USER_SEV_DDL];
  const user = specs.find((t) => t.key === "user");
  const uid = user && columnOf(user, "id");
  if (!user || !uid) return out;
  const refs = refTablesOf(specs);
  const noneLeft = (v: string) => refs.map((r) => `NOT EXISTS (SELECT 1 FROM ${q(r.table)} WHERE ${q(r.col)} = ${v})`).join(" AND ");
  const v = `(SELECT "v" FROM "${COUNTER}" WHERE "k" = 0)`;
  const trigger = (name: string, body: string) => out.push(`DROP TRIGGER IF EXISTS "${name}"`, `CREATE TRIGGER "${name}" ${body}`);
  for (const r of refs) {
    const t = q(r.table);
    const c = q(r.col);
    const name = `_ember_auth_refs_${ident(r.table)}`;
    // The deletes' `NOT EXISTS` and the cascade read by the user column.
    out.push(`CREATE INDEX IF NOT EXISTS "${name}_user" ON ${t} (${c})`);
    trigger(
      `${name}_i`,
      `BEFORE INSERT ON ${t} WHEN NEW.${c} IS NOT NULL BEGIN ` +
        `SELECT RAISE(ABORT, '${REFUSAL}: deleted') WHERE EXISTS (SELECT 1 FROM "${TOMBS}" WHERE "userId" = NEW.${c}); ` +
        `SELECT RAISE(ABORT, '${REFUSAL}: unregistered') WHERE NOT EXISTS (SELECT 1 FROM "${COPY}" WHERE "id" = NEW.${c}) AND NOT EXISTS (SELECT 1 FROM "${PENDING}" WHERE "userId" = NEW.${c} AND "at" >= ${SQL_NOW_MS} - ${REGISTRATION_MS}); END`,
    );
    // The registration is used up by the row it let in: from here the copy says O references U. A copy already there
    // (another request's row) takes the registration's row only when it is newer by `uver` (#217 c5a2).
    trigger(
      `${name}_c`,
      `AFTER INSERT ON ${t} WHEN NEW.${c} IS NOT NULL BEGIN INSERT INTO "${COPY}" ("id", "home", "row", "uver", "rep") SELECT "userId", "home", "row", "uver", "rep" FROM "${PENDING}" WHERE "userId" = NEW.${c} ON CONFLICT ("id") DO UPDATE SET "row" = excluded."row", "uver" = excluded."uver", "rep" = excluded."rep" WHERE excluded."uver" > "${COPY}"."uver"; DELETE FROM "${PENDING}" WHERE "userId" = NEW.${c}; END`,
    );
    trigger(`${name}_u`, `BEFORE UPDATE OF ${c} ON ${t} WHEN NEW.${c} IS NOT OLD.${c} BEGIN SELECT RAISE(ABORT, '${REF_CHANGED}'); END`);
    trigger(
      `${name}_d`,
      `AFTER DELETE ON ${t} WHEN OLD.${c} IS NOT NULL AND ${noneLeft(`OLD.${c}`)} BEGIN ` +
        `UPDATE "${COUNTER}" SET "v" = "v" + 1 WHERE "k" = 0; ` +
        `INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") SELECT "home", json_object('t', 'refDel', 'u', "id", 'o', ${self}, 'v', ${v}), ${SQL_NOW_MS} FROM "${COPY}" WHERE "id" = OLD.${c} AND "home" <> ${self}; ` +
        // O's own row in its refs: dead, with this `refDel`'s `v`. For a user homed here it is H's entry for O; for one
        // homed elsewhere, the mark `register()` checks an answer against (an answer older than it is stale, F1).
        // Only while U is referenced here (a copy, or H's live entry for a user homed here): not after U's delete (n2).
        `INSERT INTO "${REFS}" ("userId", "shard", "v", "live", "at") SELECT OLD.${c}, ${self}, ${v}, 0, ${SQL_NOW_MS} WHERE EXISTS (SELECT 1 FROM "${COPY}" WHERE "id" = OLD.${c}) OR EXISTS (SELECT 1 FROM "${REFS}" WHERE "userId" = OLD.${c} AND "shard" = ${self}) ON CONFLICT ("userId", "shard") DO UPDATE SET "v" = excluded."v", "live" = 0, "at" = excluded."at"; ` +
        // A registration still pending predates this `refDel`: H no longer lists O for it (c5a1-3).
        `DELETE FROM "${PENDING}" WHERE "userId" = OLD.${c}; ` +
        `DELETE FROM "${COPY}" WHERE "id" = OLD.${c}; END`,
    );
    trigger(`${r.table}__ember_user_cascade`, `AFTER DELETE ON ${q(user.name)} BEGIN DELETE FROM ${t} WHERE ${c} = OLD.${q(uid)}; END`);
  }
  const id = (row: string) => `${row}.${q(uid)}`;
  // §6.3: the copy's columns only (c5a1-6), as the `refAdd` answer reads them.
  const fields = COPY_FIELDS.map((f) => columnOf(user, f)).filter((x): x is string => x !== undefined);
  const row = `json_object(${fields.map((f) => `'${f.replaceAll("'", "''")}', NEW.${q(f)}`).join(", ")})`;
  // D-94: the replica spec's user fields travel with the row only while `user` replication is on.
  const repOf = rep ? repSql(rep, "NEW") : null;
  const sent = repOf ? `, 'rep', json(${repOf})` : "";
  const kept = `, "rep" = ${repOf ?? "NULL"}`;
  const uver = `(SELECT "uver" FROM "${META}" WHERE "userId" = NEW.${q(uid)})`;
  const bump = (r: string, deleted: 0 | 1) =>
    `INSERT INTO "${META}" ("userId", "uver", "deleted", "deletedAt") VALUES (${id(r)}, 1, ${deleted}, NULL) ON CONFLICT ("userId") DO UPDATE SET "uver" = "uver" + 1, "deleted" = ${deleted}, "deletedAt" = NULL; `;
  trigger("_ember_auth_refs_user_i", `AFTER INSERT ON ${q(user.name)} BEGIN ${bump("NEW", 0)}END`);
  // An id is never changed (nor reused): `uver`, the refs and the copies are keyed by it.
  trigger("_ember_auth_refs_user_id", `BEFORE UPDATE OF ${q(uid)} ON ${q(user.name)} WHEN NEW.${q(uid)} IS NOT OLD.${q(uid)} BEGIN SELECT RAISE(ABORT, '${REF_CHANGED}'); END`);
  trigger(
    "_ember_auth_refs_user_u",
    `AFTER UPDATE ON ${q(user.name)} BEGIN ${bump("NEW", 0)}` +
      `INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") SELECT "shard", json_object('t', 'userRow', 'u', NEW.${q(uid)}, 'uver', ${uver}, 'row', ${row}${sent}), ${SQL_NOW_MS} FROM "${REFS}" WHERE "userId" = NEW.${q(uid)} AND "live" = 1 AND "shard" <> ${self}; ` +
      // A user homed here and referenced here: its copy (or registration) follows in the same transaction, newer only,
      // the rule `apply(userRow)` and the registration follow (Mira r4898984234; the bump above makes it newer today).
      `UPDATE "${COPY}" SET "row" = ${row}${kept}, "uver" = ${uver} WHERE "id" = NEW.${q(uid)} AND "uver" < ${uver}; ` +
      `UPDATE "${PENDING}" SET "row" = ${row}${kept}, "uver" = ${uver} WHERE "userId" = NEW.${q(uid)} AND "uver" < ${uver}; END`,
  );
  trigger(
    "_ember_auth_refs_user_d",
    `AFTER DELETE ON ${q(user.name)} BEGIN ${bump("OLD", 1)}` +
      // The rows still queued lose the user's fields (the `userDeleted` below follows them on each pair).
      `UPDATE "${QUEUE_TABLE}" SET "msg" = json_object('t', 'userRow', 'u', OLD.${q(uid)}, 'uver', json_extract("msg", '$.uver')) WHERE json_extract("msg", '$.t') = 'userRow' AND json_extract("msg", '$.u') = OLD.${q(uid)}; ` +
      `INSERT INTO "${QUEUE_TABLE}" ("target", "msg", "at") SELECT "shard", json_object('t', 'userDeleted', 'u', OLD.${q(uid)}), ${SQL_NOW_MS} FROM "${REFS}" WHERE "userId" = OLD.${q(uid)} AND "live" = 1 AND "shard" <> ${self}; ` +
      `DELETE FROM "${REFS}" WHERE "userId" = OLD.${q(uid)}; ` +
      `INSERT OR REPLACE INTO "${TOMBS}" ("userId", "at") VALUES (OLD.${q(uid)}, ${SQL_NOW_MS}); ` +
      `DELETE FROM "${PENDING}" WHERE "userId" = OLD.${q(uid)}; ` +
      `DELETE FROM "${COPY}" WHERE "id" = OLD.${q(uid)}; END`,
  );
  return out;
}

/** O's registration with a user's home (§6.2). */
export interface RefAddMsg {
  userId: string;
  /** The registering shard. */
  o: number;
  /** O's counter: H keeps the newest per (U, O). */
  v: number;
}
/**
 * H's answer: the user's row as stored (the copy's physical columns) with its `uver`; the user is gone (its meta
 * tombstone, or no row at all once that is gone: an id is never reused, RC22), `unknown` when H has no trace of the id
 * (#235: a command may name the row another command has yet to create, so O keeps no tombstone of it); or `stale`: H
 * holds a newer `refDel` from O than this `v` (O's own removal overtook a registration still in flight), so nothing was
 * recorded and O registers again with a fresh `v`, which is newer than any `refDel` it has sent.
 */
export type RefAddAnswer = { user: Record<string, unknown>; uver: number; rep?: Record<string, unknown> } | { deleted: true; gone?: true; unknown?: true } | { stale: true };

/** The RPC one Auth shard serves to the others for this module (§12: counted per operation, like every Auth RPC). */
export interface RefsRpc {
  refAdd(m: RefAddMsg): Promise<RefAddAnswer>;
  /** D-94 (#217 c5b2, re-check B): the home's replica fingerprint and whether its backfill is still running. */
  repState(): Promise<RepState>;
}

/** A home's answer to `repState`: its recorded fingerprint (`repSpecOf`'s `version`) and a backfill still to run. */
export type RepState = { version: string | null; backfill: boolean };

/** What the Auth DO (or a test harness) gives this module. */
export interface RefsHost {
  n: number;
  self: number;
  sql: SqlLike;
  /** A transaction over synchronous SQL (`transactionSync` in the DO). */
  tx<R>(fn: () => R): R | Promise<R>;
  now(): number;
  stub(shard: number): RefsRpc;
  specs: readonly TableSpec[];
  /** D-94 (#217 c5b2): the replica spec's user columns while `user` replication is on; null (or absent) when off. */
  rep?: readonly string[] | null;
  /** Tests only (the `testShards` flag's `deadline`): a promise that ends a `refAdd`'s wait instead of its 2 s. */
  deadline?(of: "refAdd"): Promise<unknown> | undefined;
}

/** The answer to a row naming a user who is gone: Better Auth's own code for a missing user. */
export const userGone = (): APIError => new APIError("BAD_REQUEST", { code: "USER_NOT_FOUND", message: "User not found" });
const unknown = new WeakMap<object, string>();
/** `userGone()` for a user its home has no trace of: never created, or not yet (`unknownUserOf`). */
export const userUnknown = (userId: string): APIError => {
  const e = userGone();
  unknown.set(e, userId);
  return e;
};
/** #235 (auth-commands.md §4.2): the user of that answer, which a command naming a user another command creates waits out. */
export const unknownUserOf = (e: unknown): string | undefined => (typeof e === "object" && e !== null ? unknown.get(e) : undefined);

/**
 * A commit trigger's refusal as the request answers it (null: not one): a tombstoned user is gone; a row with no
 * registration is `AUTH_BUSY` (a registration that a concurrent `refDel` overtook: the retry registers again); a
 * user reference changed in place is refused.
 */
export function refusalOf(e: unknown): Error | null {
  const kind = REFUSAL_RE.exec(e instanceof Error ? e.message : "")?.[1];
  if (kind === undefined) return null;
  if (kind === "deleted") return userGone();
  if (kind === "unregistered") return authBusy("a row naming a user commits only after its home registered this shard (§6.2): retry");
  return notRoutable("a row's user reference never changes on Auth shards (§6.2)");
}

/**
 * D-94: what `rep` depends on in the replica spec: the user's columns (null without `user` replication) and their
 * fingerprint, the backfill's trigger (a change to another model's fields re-sends nothing).
 */
export function repSpecOf(spec: { tables: ReadonlyArray<{ model: string; columns: Record<string, { column: string }> }> } | null): { columns: string[] | null; version: string } {
  const user = spec?.tables.find((t) => t.model === "user");
  const columns = user ? Object.values(user.columns).map((c) => c.column) : null;
  return { columns, version: columns ? `user:${[...columns].sort().join(",")}` : "off" };
}

export type Refs = ReturnType<typeof createRefs>;

export function createRefs(h: RefsHost) {
  const { sql, self, n } = h;
  const user = h.specs.find((t) => t.key === "user");
  const uid = (user && columnOf(user, "id")) ?? "id";
  const refTables = refTablesOf(h.specs);
  const nextV = (): number => Number(sql.exec(`UPDATE "${COUNTER}" SET "v" = "v" + 1 WHERE "k" = 0 RETURNING "v"`).toArray()[0]?.v ?? 0);
  // §6.3: the columns Better Auth's reads of the copy use, nothing else (no role, ban, or app field leaves H, F5).
  const copyColumns = user ? COPY_FIELDS.map((f) => columnOf(user, f)).filter((c): c is string => c !== undefined) : [];
  const userRow = (id: string) => (user ? sql.exec(`SELECT ${copyColumns.map(q).join(", ")} FROM ${q(user.name)} WHERE ${q(uid)} = ?`, id).toArray()[0] : undefined);
  const repCols = h.rep ?? null;
  const repRow = (id: string): string | null => (user && repCols ? String(sql.exec(`SELECT ${repSql(repCols, "u")} AS "rep" FROM ${q(user.name)} u WHERE u.${q(uid)} = ?`, id).toArray()[0]?.rep ?? "") || null : null);
  const tombstone = (userId: string, at: number) => sql.exec(`INSERT OR REPLACE INTO "${TOMBS}" ("userId", "at") VALUES (?, ?)`, userId, at);
  // A registration renews the window; its row and `rep` replace the ones there only when newer (two answers race).
  const pending = (userId: string, home: number, row: string, uver: number, at: number, rep: string | null) =>
    sql.exec(
      `INSERT INTO "${PENDING}" ("userId", "home", "row", "uver", "at", "rep") VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT ("userId") DO UPDATE SET "home" = excluded."home", "at" = excluded."at", "row" = CASE WHEN excluded."uver" > "${PENDING}"."uver" THEN excluded."row" ELSE "${PENDING}"."row" END, "rep" = CASE WHEN excluded."uver" > "${PENDING}"."uver" THEN excluded."rep" ELSE "${PENDING}"."rep" END, "uver" = MAX(excluded."uver", "${PENDING}"."uver")`,
      userId, home, row, uver, at, rep,
    );
  const repText = (r: unknown): string | null => (typeof r === "object" && r !== null ? JSON.stringify(r) : null);
  // D-94 (re-check B): what this shard's readers take from a copy's `rep`, its spec's user columns, or null while `rep`
  // lacks one of them (`stale`: its home's spec or backfill is behind). O stores whatever its home sends, by `uver`
  // alone; only the readers judge it, by this shard's spec.
  const served = (r: unknown): Record<string, unknown> | null => {
    if (typeof r !== "string" || !repCols) return null;
    const all = JSON.parse(r) as Record<string, unknown>;
    return repCols.every((c) => Object.hasOwn(all, c)) ? Object.fromEntries(repCols.map((c) => [c, all[c]])) : null;
  };
  const meta = (k: string): string | undefined => sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, k).toArray()[0]?.value as string | undefined;
  const setMeta = (k: string, v: string) => sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES (?, ?)`, k, v);
  /** The backfill's cursor: the last user done and when its batch ran; none once done. */
  const cursor = (): { u: string; at: number } | null => {
    const c = meta(REP_CURSOR);
    return c === undefined ? null : (JSON.parse(c) as { u: string; at: number });
  };
  const clearInflight = (userId: string, v: number) => sql.exec(`DELETE FROM "${INFLIGHT}" WHERE "userId" = ? AND "v" = ?`, userId, v);
  const tombstoned = (userId: string) => sql.exec(`SELECT 1 AS "gone" FROM "${TOMBS}" WHERE "userId" = ?`, userId).toArray().length > 0;
  /** O's own row in its refs, dead with this `v` (the mark `register()` checks answers against, F1). */
  const mark = (userId: string, v: number, at: number) =>
    sql.exec(`INSERT INTO "${REFS}" ("userId", "shard", "v", "live", "at") VALUES (?, ?, ?, 0, ?) ON CONFLICT ("userId", "shard") DO UPDATE SET "v" = excluded."v", "live" = 0, "at" = excluded."at"`, userId, self, v, at);

  /** H's side of `refAdd`, synchronous (one transaction): O recorded with `v` unless H holds a newer one. */
  function answer(m: RefAddMsg): RefAddAnswer {
    const meta = sql.exec(`SELECT "uver", "deleted" FROM "${META}" WHERE "userId" = ?`, m.userId).toArray()[0];
    if (Number(meta?.deleted) === 1) return { deleted: true, gone: true };
    const row = userRow(m.userId);
    if (!row) return { deleted: true, ...(meta ? { gone: true } : { unknown: true }) };
    sql.exec(
      `INSERT INTO "${REFS}" ("userId", "shard", "v", "live", "at") VALUES (?, ?, ?, 1, ?) ON CONFLICT ("userId", "shard") DO UPDATE SET "v" = excluded."v", "live" = 1, "at" = excluded."at" WHERE excluded."v" > "${REFS}"."v"`,
      m.userId, m.o, m.v, h.now(),
    );
    // A late `refAdd` never undoes a newer `refDel` (§6.2), and is never answered as if it registered (c5a1-2).
    const live = sql.exec(`SELECT "live" FROM "${REFS}" WHERE "userId" = ? AND "shard" = ?`, m.userId, m.o).toArray()[0]?.live;
    const rep = repRow(m.userId);
    return Number(live) === 1 ? { user: row, uver: Number(meta?.uver ?? 0), ...(rep ? { rep: JSON.parse(rep) as Record<string, unknown> } : {}) } : { stale: true };
  }

  /**
   * The registration of a user homed here (H = O): no RPC, in the caller's transaction. A user gone writes no
   * tombstone: the throw rolls the caller's transaction back, and the user's delete here already wrote one.
   */
  function registerHere(userId: string): void {
    const now = h.now();
    const a = answer({ userId, o: self, v: nextV() });
    if ("deleted" in a) throw a.unknown ? userUnknown(userId) : userGone();
    // A fresh `v` is newer than every `refDel` this shard wrote: never stale here.
    if (!("user" in a)) throw new Error("auth: a local refAdd was answered stale");
    pending(userId, self, JSON.stringify(a.user), a.uver, now, repText(a.rep));
  }

  return {
    /** `Auth.refAdd` on U's home (§6.2): refused unless U is homed here. */
    async refAdd(m: RefAddMsg): Promise<RefAddAnswer> {
      if (shardOf(m.userId, n) !== self) throw notRoutable(`refAdd of user ${m.userId} reached Auth shard ${self}: its home is shard ${shardOf(m.userId, n)}`);
      return h.tx(() => answer(m));
    },
    /**
     * O registers with U's home before the first row naming U commits (§6.2), outside any transaction: the answer kept
     * for 60 s. A user gone answers `USER_NOT_FOUND` (and O keeps a tombstone of one its home deleted); a home that does not answer, `AUTH_BUSY`.
     * `command` (#235): for an Auth command, a home that says neither `gone` nor `unknown` (an Auth shard of the version
     * before them) has not said the user was deleted: another command may still be creating it.
     */
    async register(userId: string, command = false): Promise<void> {
      // A user this shard knows is gone answers at once (§6.2: an id is never reused).
      if (sql.exec(`SELECT 1 FROM "${TOMBS}" WHERE "userId" = ?`, userId).toArray().length) throw userGone();
      const home = shardOf(userId, n);
      if (home === self) return void (await h.tx(() => registerHere(userId)));
      // A `stale` answer (H's, or one older than this shard's last `refDel` for the user, F1) is asked again once with
      // a fresh `v`, newer than the `refDel` that overtook the first; a second one fails closed.
      for (let attempt = 0; attempt < 2; attempt++) {
        // The registration is in flight from its `v` to its answer (§6.3 step 2): a `userRow` meanwhile is kept there.
        const v = await h.tx(() => {
          const v = nextV();
          sql.exec(`INSERT INTO "${INFLIGHT}" ("userId", "v", "row", "uver", "at") VALUES (?, ?, NULL, 0, ?)`, userId, v, h.now());
          return v;
        });
        let a: RefAddAnswer;
        try {
          a = await within(h.stub(home).refAdd({ userId, o: self, v }), h.deadline?.("refAdd") ?? DEADLINE_MS);
        } catch (e) {
          console.error(`ember: auth refAdd of a user homed on Auth shard ${home} failed on shard ${self}: ${e instanceof Error ? e.message : String(e)}`);
          await h.tx(() => clearInflight(userId, v));
          throw authBusy(`the home of user ${userId} (Auth shard ${home}) did not register this shard (§6.2)`);
        }
        const now = h.now();
        if ("stale" in a) {
          await h.tx(() => clearInflight(userId, v));
          continue;
        }
        if ("deleted" in a) {
          const unknown = a.unknown === true || (command && !a.gone);
          await h.tx(() => {
            clearInflight(userId, v);
            if (!unknown) tombstone(userId, now);
          });
          throw unknown ? userUnknown(userId) : userGone();
        }
        // The check and the registration in one transaction: a `refDel` after it deletes the registration (`_d`). A
        // `userDeleted` applied since the answer leaves no registration holding the user's fields (review B n1), and it
        // cleared this one's row in flight. The registration takes the newer of the answer and the row kept in flight.
        const outcome = await h.tx(() => {
          const kept = sql.exec(`SELECT "row", "uver", "rep" FROM "${INFLIGHT}" WHERE "userId" = ? AND "v" = ?`, userId, v).toArray()[0];
          clearInflight(userId, v);
          if (tombstoned(userId)) return "gone";
          if (sql.exec(`SELECT 1 FROM "${REFS}" WHERE "userId" = ? AND "shard" = ? AND "live" = 0 AND "v" > ?`, userId, self, v).toArray().length) return "dropped";
          // By `uver` alone, `rep` with its row: a spec change reaches O as a newer `uver` (the backfill's bump).
          const newer = kept?.row !== null && kept?.row !== undefined && Number(kept.uver) > a.uver;
          if (newer) pending(userId, home, String(kept.row), Number(kept.uver), now, (kept.rep as string | null) ?? null);
          else pending(userId, home, JSON.stringify(a.user), a.uver, now, repText(a.rep));
          return "kept";
        });
        if (outcome === "gone") throw userGone();
        if (outcome === "kept") return;
      }
      throw authBusy(`the home of user ${userId} (Auth shard ${home}) answered a registration stale twice (§6.2)`);
    },
    registerHere,
    /** Whether a row naming `userId` may commit here without registering: a copy (O references U), or a fresh registration. */
    registered(userId: string): boolean {
      if (sql.exec(`SELECT 1 FROM "${COPY}" WHERE "id" = ?`, userId).toArray().length) return true;
      return sql.exec(`SELECT 1 FROM "${PENDING}" WHERE "userId" = ? AND "at" >= ?`, userId, h.now() - REGISTRATION_MS).toArray().length > 0;
    },
    /** The member-user copy's rows of `ids` (§6.3), by id: the user rows as their homes stored them. */
    copied(ids: readonly string[]): Map<string, Record<string, unknown>> {
      const out = new Map<string, Record<string, unknown>>();
      if (!ids.length) return out;
      // The ids as one bound parameter where JSON carries them exactly (`inList`, #307: Durable Object SQL binds at most 100).
      const list = inList(ids);
      for (const r of sql.exec(`SELECT "id", "row" FROM "${COPY}" WHERE "id" IN ${list.sql}`, ...list.params).toArray()) {
        out.set(String(r.id), JSON.parse(String(r.row)) as Record<string, unknown>);
      }
      return out;
    },
    /**
     * D-94: the replica fields of a user this shard references (this spec's physical columns), null (none, or off), or
     * `stale`: the copy's `rep` lacks one of them (its home's backfill, or its home's deploy, brings it: `askHome`). A
     * user homed here is read from its own row (D-95's fallback, whatever the copy holds).
     */
    replicaUser(userId: string): Record<string, unknown> | null | "stale" {
      if (!repCols) return null;
      if (shardOf(userId, n) === self) {
        const r = repRow(userId);
        return r === null ? null : (JSON.parse(r) as Record<string, unknown>);
      }
      const c = sql.exec(`SELECT "rep" FROM "${COPY}" WHERE "id" = ?`, userId).toArray()[0];
      if (!c) return null;
      return served(c.rep) ?? "stale";
    },
    /** The shards that may hold rows naming `userId`, homed here: its live entries (registered before any commit). */
    referencing(userId: string): number[] {
      return sql.exec(`SELECT "shard" FROM "${REFS}" WHERE "userId" = ? AND "live" = 1`, userId).toArray().map((r) => Number(r.shard));
    },
    /** A queue message of this module, in the delivery's transaction; false for a kind it does not know. */
    apply(msg: QueueMsg): boolean {
      if (msg.t === "userRow") {
        const u = String(msg.u);
        const uver = Number(msg.uver);
        // A row its home's delete stripped (`_d`): its `userDeleted` follows on this pair.
        if (typeof msg.row !== "object" || msg.row === null || tombstoned(u)) return true;
        const row = JSON.stringify(msg.row);
        // D-94: `rep` travels with its row (none: replication off), by `uver` alone, whatever this shard's spec: the
        // backfill bumps `uver` (re-check B M-1).
        const rep = repText(msg.rep);
        const now = h.now();
        // §6.3 step 4: only while this shard references U (a copy, a registration under 60 s, one in flight), newer by `uver`.
        if (sql.exec(`SELECT 1 FROM "${COPY}" WHERE "id" = ?`, u).toArray().length) {
          sql.exec(`UPDATE "${COPY}" SET "row" = ?, "rep" = ?, "uver" = ? WHERE "id" = ? AND "uver" < ?`, row, rep, uver, u, uver);
          return true;
        }
        const registered = sql.exec(`SELECT 1 FROM "${PENDING}" WHERE "userId" = ? AND "at" >= ?`, u, now - REGISTRATION_MS).toArray().length > 0;
        const inflight = sql.exec(`SELECT 1 FROM "${INFLIGHT}" WHERE "userId" = ?`, u).toArray().length > 0;
        if (registered || inflight) {
          for (const [t, k] of [[PENDING, "userId"], [INFLIGHT, "userId"]] as const) {
            sql.exec(`UPDATE "${t}" SET "row" = ?, "rep" = ?, "uver" = ? WHERE "${k}" = ? AND "uver" < ?`, row, rep, uver, u, uver);
          }
          return true;
        }
        // Not referenced here (a registration that never committed, c5a1-4): `refDel` with a fresh `v`, newer than any
        // answer H gave this shard, and the mark that makes such an answer stale. A registration past its 60 s goes too.
        const v = nextV();
        sql.exec(`DELETE FROM "${PENDING}" WHERE "userId" = ?`, u);
        enqueue(sql, shardOf(u, n), { t: "refDel", u, o: self, v }, now);
        mark(u, v, now);
        return true;
      }
      if (msg.t === "userDeleted") {
        const u = String(msg.u);
        // The tombstone first, then the copy (so the rows' delete triggers send no `refDel` to a home that deleted U).
        tombstone(u, h.now());
        sql.exec(`DELETE FROM "${PENDING}" WHERE "userId" = ?`, u);
        sql.exec(`DELETE FROM "${INFLIGHT}" WHERE "userId" = ?`, u);
        sql.exec(`DELETE FROM "${COPY}" WHERE "id" = ?`, u);
        for (const r of refTables) sql.exec(`DELETE FROM ${q(r.table)} WHERE ${q(r.col)} = ?`, u);
        return true;
      }
      if (msg.t === "refDel") {
        sql.exec(
          `INSERT INTO "${REFS}" ("userId", "shard", "v", "live", "at") VALUES (?, ?, ?, 0, ?) ON CONFLICT ("userId", "shard") DO UPDATE SET "v" = excluded."v", "live" = 0, "at" = excluded."at" WHERE excluded."v" > "${REFS}"."v"`,
          String(msg.u), Number(msg.o), Number(msg.v), h.now(),
        );
        return true;
      }
      return false;
    },
    /**
     * The statement that stamps the meta tombstones a delete just wrote with this shard's clock, run by the delete's
     * own path in its transaction (the adapter's `afterDelete`, for the user table): a trigger knows only SQLite's clock.
     */
    afterDelete(table: string): { sql: string; params: number[] } | null {
      if (!user || table !== user.name) return null;
      return { sql: `UPDATE "${META}" SET "deletedAt" = ? WHERE "deleted" = 1 AND "deletedAt" IS NULL`, params: [h.now()] };
    },
    /**
     * The retention (the alarm's): tombstones after 10 minutes, registrations after their 60 s (sent or answered), the
     * meta tombstones after 30 days (one a delete left unstamped is stamped now: kept 30 days from here); and a batch of
     * D-94's backfill when one is due.
     */
    prune(now: number): void {
      sql.exec(`DELETE FROM "${TOMBS}" WHERE "at" < ?`, now - USER_TOMBSTONE_MS);
      sql.exec(`DELETE FROM "${PENDING}" WHERE "at" < ?`, now - REGISTRATION_MS);
      sql.exec(`DELETE FROM "${INFLIGHT}" WHERE "at" < ?`, now - REGISTRATION_MS);
      sql.exec(`DELETE FROM "${REFS}" WHERE "live" = 0 AND "at" < ?`, now - REF_TOMBSTONE_MS);
      sql.exec(`UPDATE "${META}" SET "deletedAt" = ? WHERE "deleted" = 1 AND "deletedAt" IS NULL`, now);
      // #396: the latest row to each app shard anchors its chain (the next row's `prev` is read from it; a lower one would
      // tell that app shard this shard's numbering went backwards). A deleted user whose row it is keeps its marks and its
      // meta tombstone, stamped again (looked at once more 30 days on), until a later row to that shard supersedes it.
      const sev = `"${USER_SEV_TABLE}"`;
      sql.exec(
        `UPDATE "${META}" SET "deletedAt" = ?1 WHERE "deleted" = 1 AND "deletedAt" < ?2 AND EXISTS (SELECT 1 FROM ${sev} s WHERE s."userId" = "${META}"."userId" AND s."pseq" = (SELECT MAX(s2."pseq") FROM ${sev} s2 WHERE s2."target" = s."target" AND s2."source" = s."source" AND s2."kind" = s."kind"))`,
        now, now - META_TOMBSTONE_MS,
      );
      // #217 c5c: a deleted user's profile-sync marks go with its meta tombstone (an audit then finds nothing to re-send).
      sql.exec(`DELETE FROM "${USER_SEV_TABLE}" WHERE "userId" IN (SELECT "userId" FROM "${META}" WHERE "deleted" = 1 AND "deletedAt" < ?)`, now - META_TOMBSTONE_MS);
      sql.exec(`DELETE FROM "${META}" WHERE "deleted" = 1 AND "deletedAt" < ?`, now - META_TOMBSTONE_MS);
      this.backfill(now);
    },
    /**
     * D-94 (#217 c5b2), at boot in a transaction: the replica spec's fingerprint (`off` without `user` replication). A
     * change records the backfill (`backfill`, the alarm's): it never runs here.
     */
    repVersion(version: string): void {
      const have = meta(REP_VERSION);
      if (have === version) return;
      setMeta(REP_VERSION, version);
      // Never recorded and off: no copy ever got a `rep`.
      if (have !== undefined || version !== "off") setMeta(REP_CURSOR, JSON.stringify({ u: "", s: -1, at: 0 }));
    },
    /**
     * One batch of the backfill, in the alarm's transaction with its cursor (re-check B M-1): each user homed here with
     * a live reference is written again (`SET id = id`), so its triggers do what a profile update does: `uver` bumped,
     * a `userRow` with the new `rep` to every shard listed live, this shard's own copy and registration updated. A spec
     * change is a change of the replicated row: every receiver orders it by `uver` alone, whatever its own spec. The
     * profile sync's journal rows the rewrite left go in the same transaction, as an import's do (re-check C M-1): the
     * profile did not change, so `users.sync` never hears of it; an app shard sees a `uver` gap, which c5c allows.
     */
    backfill(now: number): void {
      const c = cursor();
      if (!c || now < c.at + REP_PACE_MS) return;
      if (!user) return void sql.exec(`DELETE FROM "_ember_auth_meta" WHERE "key" = ?`, REP_CURSOR);
      const batch = `SELECT DISTINCT "userId" FROM "${REFS}" WHERE "live" = 1 AND "userId" > ? ORDER BY "userId" LIMIT ${REP_BATCH}`;
      const r = sql.exec(`SELECT COUNT(*) AS "n", MAX("userId") AS "last" FROM (${batch})`, c.u).toArray()[0];
      const journal = sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, USER_JOURNAL_TABLE).toArray().length > 0;
      const before = journal ? Number(sql.exec(`SELECT COALESCE(MAX(seq), 0) AS s FROM "${USER_JOURNAL_TABLE}"`).toArray()[0]?.s ?? 0) : 0;
      sql.exec(`UPDATE ${q(user.name)} SET ${q(uid)} = ${q(uid)} WHERE ${q(uid)} IN (${batch})`, c.u);
      if (journal) sql.exec(`DELETE FROM "${USER_JOURNAL_TABLE}" WHERE seq > ? AND event = 'update'`, before);
      if (Number(r?.n ?? 0) < REP_BATCH) sql.exec(`DELETE FROM "_ember_auth_meta" WHERE "key" = ?`, REP_CURSOR);
      else setMeta(REP_CURSOR, JSON.stringify({ u: String(r!.last), at: now }));
    },
    /** `RefsRpc.repState`, H's side: its recorded fingerprint and a backfill still to run (the call itself boots H). */
    repState(): RepState {
      return { version: meta(REP_VERSION) ?? null, backfill: cursor() !== null };
    },
    /**
     * O's side: asks home `k` for its state, bounded, never throwing, for a waiting snapshot's report; the drain asks
     * each home once per turn (re-check C m-1). The call boots an idle home, whose boot records a new fingerprint and
     * arms its backfill. Answers its backfill still running, another spec than this shard's (the wait ends when the two
     * run one spec), done, or no answer.
     */
    async askHome(k: number): Promise<string> {
      const mine = meta(REP_VERSION) ?? null;
      try {
        const st = await within(h.stub(k).repState(), DEADLINE_MS);
        return `Auth shard ${k}: ${st.version !== mine ? `runs another replica spec (${st.version ?? "none"}; this shard ${mine ?? "none"})` : st.backfill ? "backfill running" : "on this spec, backfill done"}`;
      } catch (e) {
        return `Auth shard ${k}: no answer (${e instanceof Error ? e.message : String(e)})`;
      }
    },
    /** Whether `prune` has something to write now: asked first, so an alarm with nothing to prune writes nothing. */
    pruneDue(now: number): boolean {
      const t = this.nextPrune();
      return (t !== null && t <= now) || sql.exec(`SELECT 1 FROM "${META}" WHERE "deleted" = 1 AND "deletedAt" IS NULL LIMIT 1`).toArray().length > 0;
    },
    /** When the next `prune` has something to remove, or null. */
    nextPrune(): number | null {
      const r = sql
        .exec(
          `SELECT MIN("t") AS t FROM (SELECT MIN("at") + ${USER_TOMBSTONE_MS} AS t FROM "${TOMBS}" UNION ALL SELECT MIN("at") + ${REGISTRATION_MS} FROM "${PENDING}" UNION ALL SELECT MIN("at") + ${REGISTRATION_MS} FROM "${INFLIGHT}" UNION ALL SELECT MIN("at") + ${REF_TOMBSTONE_MS} FROM "${REFS}" WHERE "live" = 0 UNION ALL SELECT MIN("deletedAt") + ${META_TOMBSTONE_MS} FROM "${META}" WHERE "deleted" = 1)`,
        )
        .toArray()[0];
      const c = cursor();
      const t = r?.t === null || r?.t === undefined ? null : Number(r.t);
      return c ? Math.min(t ?? Infinity, c.at + REP_PACE_MS) : t;
    },
  };
}
