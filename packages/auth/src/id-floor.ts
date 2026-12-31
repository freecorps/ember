/**
 * An integer id (`generateId: "serial"`) is never given twice. The id is the table's rowid, and SQLite gives the highest
 * one plus one: once the newest row is deleted, its id again. Text ids never come twice, and these do not either.
 *
 * So the Auth object keeps a floor per model, above which `create` numbers a row (`rowidFloor` of `./adapter.ts`). A trigger
 * raises it with each delete of a table's newest row, whatever deletes it. (`AUTOINCREMENT` would write one more row with
 * every insert, and the tables that exist would have to be made again.)
 *
 * - The first boot takes the highest id that the rows, the references to them and what waits to be sent still show. An id
 *   that was deleted before that, and that nothing names, cannot be known.
 * - A restore to an earlier time takes the floors back too. So a boot compares the first field of the object's bookmark
 *   with the one it kept, and skips a number of ids (`GAP`) for each step between them: two restores to one time go on from
 *   two places. **This rests on an assumption:** that a restore moves that field up, by one or more. Cloudflare documents
 *   only that bookmarks compare in the order of time. The field also moves by one at each start after the
 *   object was dropped from memory (contracts.md, #1011), and each step costs the gap: no shard is told of these ids, so
 *   none can say that there was no restore, and a row can be created before one could be asked.
 */
import type { BetterAuthOptions } from "better-auth";
import { REPLICA_JOURNAL_TABLE, tableSpecs, USER_JOURNAL_TABLE, usesNumericIds, type SqlLike, type TableSpec } from "./ddl.ts";
import { FEED_TABLE } from "./refresh/feed.ts";
import { SESSION_JOURNAL_TABLE } from "./session-journal.ts";

export const ID_FLOOR_TABLE = "_ember_auth_id_floor";
/** `_ember_auth_meta` key: `Kept`, as JSON. */
export const ID_FLOOR_META = "id_floor";
interface Kept {
  /** The first field of the object's bookmark (hexadecimal) at the last boot that could read it. */
  field?: string;
  /** The boots since then could not. */
  unread?: true;
  /** The steps of that field so far, each a gap of every model (`at` in the floors' table: those it has had). */
  steps: number;
}

/** Skipped for each step of the bookmark's field: more than the rows of the 30 days that a restore can reach (6.5 a second all along). */
export const GAP = 2 ** 24;
/** Of `session` and `verification`, whose rows can be that many. */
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

/** A list of ids written `7,8` (Better Auth's `invitation.teamId`): its highest. */
const highestOf = (x: string) => `(SELECT MAX(${idOf("value")}) FROM json_each(CASE WHEN json_valid('[' || ${x} || ']') THEN '[' || ${x} || ']' ELSE '[]' END))`;

/**
 * The table and its triggers; none with text ids. Keyed by the model, which keeps its floor when its table gets another name
 * (`tbl`: the last one). The recovery of `jwks`, which moves rows out and deletes none, keeps their ids itself
 * (`JWKS_ID_FLOOR_META`) and makes the table's triggers again.
 */
export function idFloorDDL(options: BetterAuthOptions): string[] {
  if (!usesNumericIds(options)) return [];
  return [
    `CREATE TABLE IF NOT EXISTS "${ID_FLOOR_TABLE}" ("model" TEXT PRIMARY KEY, "tbl" TEXT NOT NULL, "id" INTEGER NOT NULL, "at" INTEGER NOT NULL) WITHOUT ROWID`,
    ...tableSpecs(options).flatMap((t) => {
      const name = q(`${ID_FLOOR_TABLE}_${t.key}`);
      return [
        `DROP TRIGGER IF EXISTS ${name}`,
        `CREATE TRIGGER ${name} AFTER DELETE ON ${q(t.name)} WHEN OLD."id" > COALESCE((SELECT MAX("id") FROM ${q(t.name)}), 0) BEGIN UPDATE "${ID_FLOOR_TABLE}" SET "id" = OLD."id" WHERE "model" = ${lit(t.key)} AND "id" < OLD."id"; END`,
      ];
    }),
  ];
}

/** The id that a new row of the model goes above. */
export const idFloor = (sql: SqlLike, model: string): number | null => {
  const [r] = sql.exec(`SELECT "id" FROM "${ID_FLOOR_TABLE}" WHERE "model" = ?`, model).toArray();
  return r ? Number(r.id) : null;
};
const highest = (sql: SqlLike, table: string) => Number(sql.exec(`SELECT MAX("id") AS id FROM ${q(table)}`).toArray()[0]?.id ?? 0);
const tablesOf = (sql: SqlLike) => new Set(sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => String(r.name)));

/** The highest id of each model that anything in the object still shows. */
function shown(sql: SqlLike, specs: TableSpec[]): Map<string, number> {
  const high = new Map(specs.map((t) => [t.key, 0]));
  const there = tablesOf(sql);
  /** One pass over `from`, for all that it shows: the model, and the id or `NULL`. */
  const look = (from: string, ids: Array<readonly [model: string, id: string]>) => {
    const known = ids.filter(([model]) => high.has(model));
    if (!there.has(from) || !known.length) return;
    const [r] = sql.exec(`SELECT ${known.map(([, id], i) => `MAX(${id}) AS c${i}`).join(", ")} FROM ${q(from)}`).toArray();
    known.forEach(([model], i) => high.set(model, Math.max(high.get(model)!, Number(r?.[`c${i}`] ?? 0))));
  };
  for (const t of specs) {
    look(t.name, [
      [t.key, `"id"`],
      ...t.columns.flatMap((c) => {
        const declared = c.references?.column === "id" ? specs.filter((s) => s.name === c.references!.table).map((s) => s.key) : [];
        const named = t.key === "verification" && c.field === "value" ? ["user"] : (NAMES[c.field] ?? []);
        const id = t.key === "invitation" && c.field === "teamId" ? highestOf(q(c.name)) : idOf(q(c.name));
        return [...new Set([...declared, ...named])].map((model) => [model, id] as const);
      }),
    ]);
  }
  look(USER_JOURNAL_TABLE, [["user", idOf("user_id")]]);
  look(SESSION_JOURNAL_TABLE, [["user", idOf(`"user_id"`)]]);
  look(REPLICA_JOURNAL_TABLE, [["organization", idOf("org")], ["user", idOf("user_id")], ...specs.map((t) => [t.key, only(`model = ${lit(t.key)}`, "row_id")] as const)]);
  look(FEED_TABLE, [["session", only("k LIKE 's:%'", "substr(k, 3)")], ["user", only("k LIKE 'u:%'", "substr(k, 3)")], ["jwks", only("k LIKE 'k:%'", "substr(k, 3)")], ["jwks", only("k LIKE 'kx:%'", "substr(k, 4)")]]);
  // The runtime's: what waits to be sent, and every shard that was ever sent an organization (`<kind>:<id>`).
  look("_ember_outbox", [["user", only("json_valid(args)", "json_extract(args, '$.user.id')")]]);
  look("_ember_replication", specs.map((t) => [t.key, only(`tbl = ${lit(`auth:${t.key}`)}`, "sid")] as const));
  look("_ember_replication_targets", [["organization", idOf("substr(target, instr(target, ':') + 1)")]]);
  return high;
}

/** Counted for one boot at most: far past where the gap ends (`bootIdFloors`), so the sum stays an integer that JavaScript holds. */
const MOST_STEPS = 2 ** 40;
/** The steps from the field a boot kept (none: 0) to the one it reads now (`null`: it cannot), at least one when it is another. */
function stepsOf(kept: Kept, now: string | null): number {
  // Once, where it could be read before.
  if (now === null) return kept.field === undefined || kept.unread ? 0 : 1;
  const by = BigInt(`0x${now}`) - BigInt(`0x${kept.field ?? "0"}`);
  return by === 0n ? 0 : Math.min(Math.max(1, Number(by)), MOST_STEPS);
}

/**
 * At boot, before the object numbers a row, in one transaction of the caller's. `current`: the triggers of `idFloorDDL` are
 * those in the database. `field`: the first of the object's bookmark, `null` when it cannot be read. Answers whether ids
 * were skipped.
 */
export function bootIdFloors(sql: SqlLike, options: BetterAuthOptions, current: boolean, field: string | null): boolean {
  const specs = tableSpecs(options);
  if (!current) {
    for (const stmt of idFloorDDL(options)) sql.exec(stmt);
    const high = shown(sql, specs);
    const there = tablesOf(sql);
    for (const r of sql.exec(`SELECT "model", "tbl" FROM "${ID_FLOOR_TABLE}"`).toArray()) {
      const model = String(r.model);
      // The rows it left under the name it had.
      if (high.has(model) && there.has(String(r.tbl))) high.set(model, Math.max(high.get(model)!, highest(sql, String(r.tbl))));
    }
    // A new model has had no step yet, whenever it comes: it gets them all below.
    for (const t of specs) {
      sql.exec(`INSERT INTO "${ID_FLOOR_TABLE}" ("model", "tbl", "id", "at") VALUES (?, ?, ?, 0) ON CONFLICT ("model") DO UPDATE SET "tbl" = excluded."tbl", "id" = MAX("id", excluded."id")`, t.key, t.name, high.get(t.key)!);
    }
  }
  const [row] = sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, ID_FLOOR_META).toArray();
  const kept: Kept = row ? JSON.parse(String(row.value)) : { steps: 0 };
  const more = stepsOf(kept, field);
  const next: Kept = { ...(field !== null ? { field } : kept.field !== undefined ? { field: kept.field, unread: true } : {}), steps: kept.steps + more };
  // With the floors: never the one without the other.
  if (JSON.stringify(next) !== row?.value) sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES (?, ?)`, ID_FLOOR_META, JSON.stringify(next));
  if (!next.steps) return false;
  // A model whose plugin was not there at a step gets it when it is back: its floor waits, and so do its rows.
  const had = new Map(sql.exec(`SELECT "model", "id", "at" FROM "${ID_FLOOR_TABLE}"`).toArray().map((r) => [String(r.model), r] as const));
  for (const t of specs) {
    const r = had.get(t.key);
    if (!r || Number(r.at) >= next.steps) continue;
    const top = Math.max(Number(r.id), highest(sql, t.name));
    // Always an integer that JavaScript holds, with as much room again above it. (Two restores to one time from fields so
    // high, 2^28 steps and for `GAP_MANY` 2^20, would go on from one place.)
    const gap = Math.min((next.steps - Number(r.at)) * (MANY.has(t.key) ? GAP_MANY : GAP), Math.floor((Number.MAX_SAFE_INTEGER - top) / 2));
    sql.exec(`UPDATE "${ID_FLOOR_TABLE}" SET "id" = ?, "at" = ? WHERE "model" = ?`, top + gap, next.steps, t.key);
  }
  return more > 0;
}
