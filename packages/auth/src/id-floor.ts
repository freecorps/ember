/**
 * An integer id (`generateId: "serial"`) is never given twice. The id is the table's rowid, and SQLite gives the highest
 * one plus one: once the newest row is deleted, its id again. Text ids never come twice, and these do not either.
 *
 * So the Auth object keeps a floor per table, above which `create` numbers a row (`rowidFloor` of `./adapter.ts`). A trigger
 * raises it with each delete of a table's newest row, whatever deletes it. It costs a delete one row read, and one row
 * written when the row was the newest. (`AUTOINCREMENT` would write one more row with every insert, and the tables that
 * exist would have to be made again.)
 *
 * - The first boot takes the highest id that the rows, the references to them and what waits to be sent still show. An id
 *   that was deleted before that, and that nothing names, cannot be known.
 * - A restore to an earlier time takes the floor back too. The platform then moves the first field of the object's
 *   bookmark, so a boot that finds another one than the last skips a number of ids (`GAP`). It moves now and then without a
 *   restore too, which costs that gap and nothing else.
 */
import type { BetterAuthOptions } from "better-auth";
import { REPLICA_JOURNAL_TABLE, tableSpecs, USER_JOURNAL_TABLE, usesNumericIds, type SqlLike, type TableSpec } from "./ddl.ts";
import { FEED_TABLE } from "./refresh/feed.ts";
import { SESSION_JOURNAL_TABLE } from "./session-journal.ts";

export const ID_FLOOR_TABLE = "_ember_auth_id_floor";
/** `_ember_auth_meta` key: the first field of the object's bookmark at the last boot, or `UNREADABLE`. */
export const ID_FLOOR_GENERATION_META = "id_floor_generation";
const UNREADABLE = "unreadable";

/**
 * What a restore may have taken back: the rows of the 30 days that one can reach. 16.7 million, 6.5 a second all along, and
 * small enough for an app that mirrors its ids in a 32-bit column (up to 2.1 billion).
 */
export const GAP = 2 ** 24;
/** Of `session` and `verification`, whose rows can be that many, and which nobody mirrors. */
export const GAP_MANY = 2 ** 32;
const MANY = new Set(["session", "verification"]);

/** The fields that hold another row's id, whether or not the plugin declares the reference. */
const NAMES: Record<string, readonly string[]> = {
  userId: ["user"],
  inviterId: ["user"],
  impersonatedBy: ["user"],
  organizationId: ["organization"],
  activeOrganizationId: ["organization"],
  teamId: ["team"],
  activeTeamId: ["team"],
  // A user or an organization: the row does not say which.
  referenceId: ["user", "organization"],
};

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
/** `x` as an integer id, `NULL` when it is not written as one. */
const idOf = (x: string) => `CASE WHEN CAST(${x} AS TEXT) GLOB '[0-9]*' AND CAST(${x} AS TEXT) NOT GLOB '*[^0-9]*' AND length(${x}) < 16 THEN CAST(${x} AS INTEGER) END`;
const only = (when: string, x: string) => `CASE WHEN ${when} THEN ${idOf(x)} END`;

/** The table and its triggers; none with text ids. `jwks` has none: its recovery renames it, and it keeps the ids it deletes (`JWKS_ID_FLOOR_META`). */
export function idFloorDDL(options: BetterAuthOptions): string[] {
  if (!usesNumericIds(options)) return [];
  return [
    `CREATE TABLE IF NOT EXISTS "${ID_FLOOR_TABLE}" ("tbl" TEXT PRIMARY KEY, "id" INTEGER NOT NULL) WITHOUT ROWID`,
    ...tableSpecs(options).filter((t) => t.key !== "jwks").flatMap((t) => {
      const name = q(`${ID_FLOOR_TABLE}_${t.name}`);
      return [
        `DROP TRIGGER IF EXISTS ${name}`,
        `CREATE TRIGGER ${name} AFTER DELETE ON ${q(t.name)} WHEN OLD."id" > COALESCE((SELECT MAX("id") FROM ${q(t.name)}), 0) BEGIN ${raise(lit(t.name), 'OLD."id"')}; END`,
      ];
    }),
  ];
}
const raise = (table: string, id: string) => `INSERT INTO "${ID_FLOOR_TABLE}" ("tbl", "id") VALUES (${table}, ${id}) ON CONFLICT ("tbl") DO UPDATE SET "id" = excluded."id" WHERE excluded."id" > "id"`;

/** The id that a new row of `table` goes above. */
export const idFloor = (sql: SqlLike, table: string): number | null => {
  const [r] = sql.exec(`SELECT "id" FROM "${ID_FLOOR_TABLE}" WHERE "tbl" = ?`, table).toArray();
  return r ? Number(r.id) : null;
};

/** The highest id of each table that anything in the object still shows. */
function shown(sql: SqlLike, specs: TableSpec[]): Map<string, number> {
  const byKey = new Map(specs.map((t) => [t.key, t.name]));
  const high = new Map(specs.map((t) => [t.name, 0]));
  const there = new Set(sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => String(r.name)));
  /** One pass over `from`, for all that it shows: the model, and the id or `NULL`. */
  const look = (from: string, ids: Array<readonly [model: string, id: string]>) => {
    const known = ids.flatMap(([model, id]) => (byKey.has(model) ? [[byKey.get(model)!, id] as const] : []));
    if (!there.has(from) || !known.length) return;
    const [r] = sql.exec(`SELECT ${known.map(([, id], i) => `MAX(${id}) AS c${i}`).join(", ")} FROM ${q(from)}`).toArray();
    known.forEach(([table], i) => high.set(table, Math.max(high.get(table)!, Number(r?.[`c${i}`] ?? 0))));
  };
  for (const t of specs) {
    look(t.name, [
      [t.key, `"id"`],
      ...t.columns.flatMap((c) => {
        const declared = c.references?.column === "id" ? specs.filter((s) => s.name === c.references!.table).map((s) => s.key) : [];
        return [...new Set([...declared, ...(NAMES[c.field] ?? [])])].map((model) => [model, idOf(q(c.name))] as const);
      }),
    ]);
  }
  look(USER_JOURNAL_TABLE, [["user", idOf("user_id")]]);
  look(SESSION_JOURNAL_TABLE, [["user", idOf(`"user_id"`)]]);
  look(REPLICA_JOURNAL_TABLE, [["organization", idOf("org")], ["user", idOf("user_id")], ...specs.map((t) => [t.key, only(`model = ${lit(t.key)}`, "row_id")] as const)]);
  look(FEED_TABLE, [["session", only("k LIKE 's:%'", "substr(k, 3)")], ["user", only("k LIKE 'u:%'", "substr(k, 3)")]]);
  // The runtime's: what waits to be sent, and every shard that was ever sent an organization (`<kind>:<id>`).
  look("_ember_outbox", [["user", idOf("json_extract(args, '$.user.id')")]]);
  look("_ember_replication", specs.map((t) => [t.key, only(`tbl = ${lit(`auth:${t.key}`)}`, "sid")] as const));
  look("_ember_replication_targets", [["organization", idOf("substr(target, instr(target, ':') + 1)")]]);
  return high;
}

/**
 * At boot, before the object numbers a row, in one transaction of the caller's. `current`: the triggers of `idFloorDDL` are
 * those in the database. `generation`: the first field of the object's bookmark, `null` when it cannot be read. Answers
 * whether ids were skipped.
 */
export function bootIdFloors(sql: SqlLike, options: BetterAuthOptions, current: boolean, generation: string | null): boolean {
  const specs = tableSpecs(options);
  const set = (table: string, id: number) => sql.exec(raise("?", "?"), table, id);
  if (!current) {
    for (const stmt of idFloorDDL(options)) sql.exec(stmt);
    for (const [table, id] of shown(sql, specs)) set(table, id);
  }
  const [kept] = sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, ID_FLOOR_GENERATION_META).toArray();
  const now = generation ?? UNREADABLE;
  if (kept?.value === now) return false;
  // The first boot of an object that was never restored finds 0. Kept with the floors: never the one without the other.
  const skip = kept !== undefined || (generation !== null && /[^0]/.test(generation));
  if (skip) {
    for (const t of specs) {
      const top = Number(sql.exec(`SELECT MAX("id") AS id FROM ${q(t.name)}`).toArray()[0]?.id ?? 0);
      set(t.name, Math.max(top, idFloor(sql, t.name) ?? 0) + (MANY.has(t.key) ? GAP_MANY : GAP));
    }
  }
  sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES (?, ?)`, ID_FLOOR_GENERATION_META, now);
  return skip;
}
