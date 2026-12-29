// The upgrade of tables that exist to key format 4 (docs/design/key-format-4.md §6), asked for by an operator and done in small steps while
// the table is read and written:
//
//   queued -> copy -> verify -> (the switch) -> clean
//
// - The copy is a table of the new format, empty at first, beside the old one. Triggers on the old one write to it whatever is written there,
//   whoever writes, so nothing else knows of the upgrade.
// - A row's new keys are cut out of the bytes that its old ones store, never computed again from the document: a string with half a
//   surrogate pair does not read back as it was written.
// - The switch is one transaction that changes names. Until then the old table is the only one that is read, and stopping loses nothing.
// - What changes the table in another way (a migration, an import) stops the upgrade, which starts again (`stopUpgrade`).

import { compareBytes } from "@freecorps/ember-values";
import { createTableSql, dbIndexObject, dbIndexesOf, docKey, storedKeys, type StoredKey } from "./ddl.ts";
import { q, type SqlDriver, type SqlRow } from "./driver.ts";
import { tableLayout, type Layout } from "./layout.ts";
import { introspect, ownOf, rowsUpTo } from "./migrate.ts";
import type { SchemaManifest, TableManifest } from "./schema.ts";
import { keyColumn, leftOut, legacyIdIndexSql, ownKeySql, readStorage, storageConverted, STORAGE_FORMAT_V4, type OwnKey, type TableStorage } from "./storage.ts";
import { hasUpgrades, mirrorPrefix, stopUpgrade, UPGRADE_DDL, UPGRADE_TABLE, upgradeTables } from "./upgrade-state.ts";

export type UpgradePhase = "queued" | "copy" | "verify" | "clean" | "failed";
export type UpgradeOptions = {
  /** The shard's name, by which a `.shard()` table leaves its key out. */
  shard: string | null | undefined;
  /** Rows of a step (default 1,000). */
  limit?: number;
  /** Bytes that the database may still grow by. */
  room?: () => number;
};
export type UpgradeProgress = {
  /** Nothing is left to do. */
  done: boolean;
  table?: string;
  /** What the step did, or found to do. */
  phase?: UpgradePhase;
  processed: number;
  /** The table has the new format from this step on: what is kept of how it is stored is out of date. */
  switched?: boolean;
};
export type UpgradeEstimate = {
  table: string;
  /** `classic`, or the compact format of its keys. */
  format: "classic" | 2 | 3 | 4;
  /** The shard key that its keys leave out. */
  without?: string;
  /** `ready`: an upgrade would change it. `current`: it has nothing to gain. `skipped`: it cannot be, by `note`. Else what its upgrade is doing. */
  state: "ready" | "current" | "skipped" | UpgradePhase;
  note?: string;
  rows?: number;
  /** Bytes of the table with its indexes, now and after, from a sample of its rows. */
  bytes?: number;
  after?: number;
  /** Rows that Cloudflare bills as written for it. */
  writes?: number;
};

const rows = (driver: SqlDriver, sql: string, ...p: Array<string | number | null | Uint8Array>): SqlRow[] => driver.exec(sql, ...p).rows;
const TIE = ["_creationTime", "_id"];
/** Bytes of `encodeKey([_creationTime, _id])` that are not of the id: a number, and the tag and the end of a string. */
const TIE_BYTES = 11;
/** Bytes of documents that one step copies, but for the last of them. */
const STEP_BYTES = 2_000_000;
/** Bytes that an upgrade leaves for what the app writes meanwhile. */
const SPARE = 100_000_000;
/** An old table of at most so many rows is dropped by one statement, which reads all of it. */
const DROP_ROWS = 20_000;

const formatOf = (s: TableStorage): "classic" | 2 | 3 | 4 => (!s.compact ? "classic" : s.v4 ? 4 : s.v3 ? 3 : 2);
const sameOwn = (a: OwnKey | undefined, b: OwnKey | undefined): boolean => a?.field === b?.field && a?.value === b?.value;

/** What the table is to be, or why it stays as it is. */
function targetOf(driver: SqlDriver, table: string, t: TableManifest, from: TableStorage, shard: string | null | undefined): { to: TableStorage; whole?: string } | { state: "current" | "skipped"; note: string } {
  if (!from.compact) return { state: "skipped", note: "classic storage (imported ids, a copy of another shard's rows, or a table never converted)" };
  let own = ownOf(table, t, shard);
  let whole: string | undefined;
  if (own && !sameOwn(own, from.own)) {
    const led = dbIndexesOf(t).some((i) => i.fields[0] === own!.field && !i.sparse);
    if (!led) own = undefined;
    else {
      const other = misplacedRows(driver, table, t, from, own);
      if (other.length) {
        whole = `its keys keep ${own.field}: ${other.length > 4 ? "more than 4 rows hold" : `${other.length} row(s) hold`} another value than this shard's key (${other.slice(0, 4).join(", ")})`;
        own = undefined;
      }
    }
  }
  if (from.v4 && sameOwn(own, from.own)) return { state: "current", note: whole ?? "" };
  return { to: { compact: true, legacy: from.legacy, v3: true, v4: true, ...(own ? { own } : {}), ...(from.alt ? {} : { alt: true }) }, ...(whole ? { whole } : {}) };
}

/** Ids of rows whose key does not start with `own`, at most 5: by the ends of an index that the shard key leads, so the size of the table does not matter. */
function misplacedRows(driver: SqlDriver, table: string, t: TableManifest, from: TableStorage, own: OwnKey): string[] {
  const led = dbIndexesOf(t).find((i) => i.fields[0] === own.field && !i.sparse)!;
  // (Its keys leave out another value: every row holds that one.)
  if (from.own?.field === own.field) return rows(driver, `SELECT "_id" FROM ${q(table)} LIMIT 5`).map((r) => String(r._id));
  const column = q(keyColumn(led, from)!);
  // After a value comes the next one's type, or the end: 0xFF only where the text goes on with a NUL.
  const past = new Uint8Array(own.key.length + 1).fill(0xff);
  past.set(own.key);
  const by = `FROM ${q(table)} INDEXED BY ${q(dbIndexObject(table, led, from)!.name)} WHERE ${column}`;
  return [...rows(driver, `SELECT "_id" ${by} < ? LIMIT 5`, own.key), ...rows(driver, `SELECT "_id" ${by} >= ? LIMIT 5`, past)].slice(0, 5).map((r) => String(r._id));
}

/** The columns of a row, but for the keys, and each new key by the old row's columns (`of`: what they are called, `NEW.` or an alias). */
type Shape = { copy: string; old: string; layout: Layout; to: TableStorage; from: TableStorage; data: string[]; keys: Array<{ column: string; by: string; sql: (of: string) => string }>; ddl: string };

function shapeOf(table: string, t: TableManifest, from: TableStorage, to: TableStorage): Shape {
  const [copy, old] = upgradeTables(table);
  const layout = tableLayout(table, t);
  const keys = dbIndexesOf(t).flatMap((i) => {
    const column = keyColumn(i, to);
    if (column === undefined) return [];
    const [stored, own, cut] = [keyColumn(i, from), leftOut(i, from), leftOut(i, to)];
    const sql = (of: string): string => {
      const c = stored === undefined ? undefined : `${of}${q(stored)}`;
      const fields = c === undefined ? "x''" : from.v4 ? c : `substr(${c}, 1, length(${c}) - ${tieLength(of)})`;
      if (own && cut) return fields;
      if (own) return `CAST(${ownKeySql(own)} || ${fields} AS BLOB)`;
      return cut ? `substr(${fields}, ${cut.key.length + 1})` : fields;
    };
    return [{ column, by: stored ?? "_id", sql }];
  });
  const data = ["_rowid", "_id", "_creationTime", ...layout.columns.map((c) => c.field), "_json", ...(from.legacy ? ["_legacy"] : [])];
  return { copy, old, layout, from, to, data, keys, ddl: createTableSql(copy, layout, t, 4, from.legacy, to.own, to.alt) };
}

/** How long the row's `encodeKey([_creationTime, _id])` is. */
const tieLength = (of: string): string => `(length(CAST(${of}"_id" AS BLOB)) + ${TIE_BYTES})`;

/** Asks for the upgrade of these tables. Steps do it. In the caller's transaction. */
export function queueUpgrade(driver: SqlDriver, tables: readonly string[]): void {
  driver.exec(UPGRADE_DDL);
  for (const table of tables) driver.exec(`INSERT INTO "${UPGRADE_TABLE}" ("tbl", "phase") VALUES (?, 'queued') ON CONFLICT ("tbl") DO UPDATE SET "again" = 1, "phase" = CASE "phase" WHEN 'failed' THEN 'clean' ELSE "phase" END, "note" = NULL`, table);
}

/** A step threw `note`: its upgrade ends there, or each next turn would throw it too. What it leaves is deleted when it is asked for again, or stopped. */
export function failUpgrade(driver: SqlDriver, note: string): void {
  driver.transaction(() => {
    const table = hasUpgrades(driver) ? nextJob(driver)?.tbl : undefined;
    if (table === undefined) return;
    stopUpgrade(driver, String(table), true, true);
    driver.exec(`UPDATE "${UPGRADE_TABLE}" SET "phase" = 'failed', "again" = 0, "note" = ? WHERE "tbl" = ?`, note, table);
  });
}

/**
 * The upgrade that a step works on. A table whose indexes are being filled waits for them: its new keys are made of the old ones. While tables
 * wait for that to leave classic storage, all do: the marker that an upgrade writes says that no table is left to convert.
 */
function nextJob(driver: SqlDriver): SqlRow | undefined {
  const marker = rows(driver, `SELECT "value" FROM "_ember_meta" WHERE "key" = 'storage'`)[0]?.value;
  const waiting = storageConverted(marker == null ? undefined : String(marker)) ? "" : `OR EXISTS (SELECT 1 FROM "_ember_indexes")`;
  return rows(driver, `SELECT * FROM "${UPGRADE_TABLE}" WHERE "phase" <> 'failed' AND NOT ("phase" = 'queued' AND ("tbl" IN (SELECT "tbl" FROM "_ember_indexes") ${waiting})) ORDER BY "phase" = 'queued', "tbl" LIMIT 1`)[0];
}

/** `again`: once what is left is deleted, it starts from the beginning. */
export type UpgradeState = { table: string; phase: UpgradePhase; cursor: number; until: number; again: boolean; note: string | null };
export const upgradeStates = (driver: SqlDriver): UpgradeState[] =>
  hasUpgrades(driver) ? rows(driver, `SELECT * FROM "${UPGRADE_TABLE}" ORDER BY "tbl"`).map((r) => ({ table: String(r.tbl), phase: String(r.phase) as UpgradePhase, cursor: Number(r.cursor), until: Number(r.until), again: Number(r.again) === 1, note: r.note === null ? null : String(r.note) })) : [];

/** The next piece of the upgrades that were asked for, in one transaction. */
export function upgradeStep(driver: SqlDriver, m: SchemaManifest, o: UpgradeOptions): UpgradeProgress {
  return driver.transaction(() => {
    if (!hasUpgrades(driver)) return { done: true, processed: 0 };
    const job = nextJob(driver);
    if (!job) {
      const waits = rows(driver, `SELECT "tbl" FROM "${UPGRADE_TABLE}" WHERE "phase" <> 'failed' LIMIT 1`)[0];
      return waits ? { done: false, processed: 0, phase: "queued", table: String(waits.tbl) } : { done: true, processed: 0 };
    }
    const table = String(job.tbl);
    const phase = String(job.phase) as UpgradePhase;
    const set = (to: UpgradePhase, cursor = 0, until = 0) => driver.exec(`UPDATE "${UPGRADE_TABLE}" SET "phase" = ?, "cursor" = ?, "until" = ? WHERE "tbl" = ?`, to, cursor, until, table);
    const progress = (processed = 0, more: Partial<UpgradeProgress> = {}): UpgradeProgress => ({ done: !rows(driver, `SELECT 1 AS x FROM "${UPGRADE_TABLE}" WHERE "phase" <> 'failed' LIMIT 1`).length, table, phase, processed, ...more });
    const finish = () => driver.exec(`DELETE FROM "${UPGRADE_TABLE}" WHERE "tbl" = ?`, table);
    const fail = (note: string) => {
      stopUpgrade(driver, table, false, true);
      driver.exec(`INSERT INTO "${UPGRADE_TABLE}" ("tbl", "phase", "note") VALUES (?, 'clean', ?) ON CONFLICT ("tbl") DO UPDATE SET "note" = excluded."note"`, table, note);
      return progress();
    };

    if (phase === "clean") {
      const processed = clean(driver, table);
      if (processed !== undefined) return progress(processed);
      // What was asked for, again or for good; or why it could not be.
      if (job.note !== null) set("failed");
      else if (Number(job.again)) driver.exec(`UPDATE "${UPGRADE_TABLE}" SET "phase" = 'queued', "again" = 0 WHERE "tbl" = ?`, table);
      else finish();
      return progress();
    }
    const t = m.tables[table];
    if (!t || !rows(driver, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, table).length) {
      stopUpgrade(driver, table, false, true);
      return progress();
    }
    const from = readStorage((sql, ...p) => rows(driver, sql, ...p), table);
    if (phase === "queued") {
      const target = targetOf(driver, table, t, from, o.shard);
      if ("state" in target) {
        if (target.state === "skipped") driver.exec(`UPDATE "${UPGRADE_TABLE}" SET "phase" = 'failed', "note" = ? WHERE "tbl" = ?`, target.note, table);
        else finish();
        return progress();
      }
      const room = o.room?.();
      if (room !== undefined) {
        const need = sizes(driver, table, t, from, target.to, Number(rows(driver, `SELECT count(*) AS n FROM ${q(table)}`)[0]!.n)).after;
        if (need + SPARE > room) {
          driver.exec(`UPDATE "${UPGRADE_TABLE}" SET "phase" = 'failed', "note" = ? WHERE "tbl" = ?`, `the copy needs about ${mb(need)} and the shard has ${mb(Math.max(0, room))} left (${mb(SPARE)} of them are for what is written meanwhile)`, table);
          return progress();
        }
      }
      const ends = rows(driver, `SELECT min("_rowid") AS a, max("_rowid") AS z FROM ${q(table)}`)[0]!;
      driver.exec(`UPDATE "${UPGRADE_TABLE}" SET "phase" = 'copy', "cursor" = ?, "until" = ?, "whole" = ?, "again" = 0 WHERE "tbl" = ?`, ends.a === null ? 0 : Number(ends.a) - 1, ends.z === null ? 0 : Number(ends.z), target.to.own ? 0 : 1, table);
      // After it: were the transaction saved halfway (#493), what is there is known to be of an upgrade.
      begin(driver, table, t, shapeOf(table, t, from, target.to));
      return progress();
    }

    const own = Number(job.whole) ? undefined : ownOf(table, t, o.shard ?? undefined);
    const s = shapeOf(table, t, from, { compact: true, legacy: from.legacy, v3: true, v4: true, ...(own ? { own } : {}), ...(from.alt ? {} : { alt: true }) });
    // The schema, or the shard's name, is not that of the copy any more. (An index that is being filled is no matter: the triggers see its keys too.)
    if (rows(driver, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, s.copy)[0]?.sql !== s.ddl) {
      stopUpgrade(driver, table, true, true);
      return progress();
    }
    if (phase === "copy" && (o.room?.() ?? SPARE) < SPARE / 2) return fail(`the shard grew while it was copied, and has less than ${mb(SPARE / 2)} left`);
    const [cursor, until] = [Number(job.cursor), Number(job.until)];
    const [n, end] = window(driver, table, s, cursor, until, o.limit ?? 1000);
    if (n) {
      const range = `"_rowid" > ? AND "_rowid" <= ?`;
      if (phase === "copy") {
        // A row that was written since the copy began is there already.
        driver.exec(`INSERT OR IGNORE INTO ${q(s.copy)} (${[...s.data, ...s.keys.map((k) => k.column)].map(q).join(", ")}) SELECT ${[...s.data.map(q), ...s.keys.map((k) => k.sql(""))].join(", ")} FROM ${q(table)} WHERE ${range}`, cursor, end);
      } else {
        const why = differs(driver, table, t, s, cursor, end);
        if (why) return fail(why);
      }
      set(phase, end, until);
    }
    if (n && end < until) return progress(n);
    if (phase === "copy") {
      // Also of what was written since: by the triggers, which this looks at too.
      const ends = rows(driver, `SELECT min("_rowid") AS a, max("_rowid") AS z FROM ${q(table)}`)[0]!;
      set("verify", ends.a === null ? 0 : Number(ends.a) - 1, ends.z === null ? 0 : Number(ends.z));
      return progress(n);
    }
    if (s.to.own && !sameOwn(s.to.own, from.own) && misplacedRows(driver, table, t, from, s.to.own).length) {
      // Written while it was copied (`schemaValidation: false` lets a number of the same text in): the next start keeps the key.
      stopUpgrade(driver, table, true, true);
      return progress(n);
    }
    driver.exec(`UPDATE "${UPGRADE_TABLE}" SET "phase" = 'clean', "cursor" = 0, "until" = 0 WHERE "tbl" = ?`, table);
    change(driver, table, s);
    return progress(n, { switched: true });
  });
}

const mb = (bytes: number): string => `${(bytes / 1e6).toFixed(bytes < 1e8 ? 1 : 0)} MB`;
/** `a + b + c...` without the depth of a chain, which Durable Objects limit to 100. */
const sum = (xs: string[]): string => (xs.length < 2 ? (xs[0] ?? "0") : `(${sum(xs.slice(0, xs.length >> 1))} + ${sum(xs.slice(xs.length >> 1))})`);

/** How many of the next rows make a step, and the last one's `_rowid`: by number, and by what their documents take. */
function window(driver: SqlDriver, table: string, s: Shape, cursor: number, until: number, limit: number): [n: number, end: number] {
  const long = ["_json", ...s.layout.columns.filter((c) => c.spec.sqlType === "TEXT" || c.spec.sqlType === "BLOB").map((c) => c.field)];
  const next = rows(driver, `SELECT "_rowid" AS r, ${sum(long.map((c) => `coalesce(octet_length(${q(c)}), 0)`))} AS n FROM ${q(table)} WHERE "_rowid" > ? AND "_rowid" <= ? ORDER BY "_rowid" LIMIT ?`, cursor, until, limit);
  let [n, bytes] = [0, 0];
  while (n < next.length && bytes < STEP_BYTES) bytes += Number(next[n++]!.n);
  return [n, n ? Number(next[n - 1]!.r) : until];
}

/** The copy, its indexes and the triggers that keep it. */
function begin(driver: SqlDriver, table: string, t: TableManifest, s: Shape): void {
  driver.exec(s.ddl);
  for (const i of dbIndexesOf(t)) {
    const o = dbIndexObject(table, i, s.to, s.copy);
    if (o) driver.exec(o.sql);
  }
  if (s.from.legacy) driver.exec(legacyIdIndexSql(table, s.to.alt, s.copy));
  const [copy, on] = [q(s.copy), q(table)];
  const trigger = (what: string, when: string, body: string) => driver.exec(`CREATE TRIGGER ${q(`${mirrorPrefix(table)}${what}`)} AFTER ${when} ON ${on} BEGIN ${body}; END`);
  const all = [...s.data.map((c) => [c, `NEW.${q(c)}`] as const), ...s.keys.map((k) => [k.column, k.sql("NEW.")] as const)];
  trigger("insert", "INSERT", `INSERT OR REPLACE INTO ${copy} (${all.map(([c]) => q(c)).join(", ")}) VALUES (${all.map(([, x]) => x).join(", ")})`);
  trigger("delete", "DELETE", `DELETE FROM ${copy} WHERE "_rowid" = OLD."_rowid"`);
  // An update sets the columns that change, and SQLite writes an index for each column that is set: so a trigger for each key.
  const data = s.data.filter((c) => c !== "_rowid");
  trigger("update", `UPDATE OF ${data.map(q).join(", ")}`, `UPDATE ${copy} SET ${data.map((c) => `${q(c)} = NEW.${q(c)}`).join(", ")} WHERE "_rowid" = NEW."_rowid"`);
  for (const k of s.keys) if (k.by !== "_id") trigger(`key_${k.column}`, `UPDATE OF ${q(k.by)}`, `UPDATE ${copy} SET ${q(k.column)} = ${k.sql("NEW.")} WHERE "_rowid" = NEW."_rowid"`);
  driver.exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES ('storage', ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, STORAGE_FORMAT_V4);
}

/**
 * Why these rows of the copy would not be read as the table's are, or undefined. Three things: each row of one is in the other with the same
 * columns; each old key ends in the row's `[_creationTime, _id]`, which is what was cut off; and the rows are in the order of those two, which
 * is the one that equal keys now have (storage.ts, format 4).
 */
function differs(driver: SqlDriver, table: string, t: TableManifest, s: Shape, cursor: number, end: number): string | undefined {
  const [a, b] = [q(table), q(s.copy)];
  const range = `"_rowid" > ?1 AND "_rowid" <= ?2`;
  const pairs = [...s.data.slice(1).map((c) => [`n.${q(c)}`, `o.${q(c)}`]), ...s.keys.map((k) => [`n.${q(k.column)}`, k.sql("o.")])];
  const other = rows(driver, `SELECT o."_id" AS id FROM ${a} o LEFT JOIN ${b} n ON n."_rowid" = o."_rowid" WHERE o."_rowid" > ?1 AND o."_rowid" <= ?2 AND (${pairs.map((p) => p[0]).join(", ")}) IS NOT (${pairs.map((p) => p[1]).join(", ")}) LIMIT 1`, cursor, end)[0];
  if (other) return `the copy has another row for ${String(other.id)}`;
  const [had, has] = [a, b].map((x) => Number(rows(driver, `SELECT count(*) AS n FROM ${x} WHERE ${range}`, cursor, end)[0]!.n));
  if (had !== has) return `the copy has ${has} rows where the table has ${had}`;
  const whole: StoredKey[] = s.from.v4 ? [] : storedKeys(t, s.from).filter((k) => k.name !== "by_creation_time");
  const tie = (r: SqlRow) => docKey({ _id: String(r._id), _creationTime: Number(r._creationTime) }, TIE);
  const before = rows(driver, `SELECT "_id", "_creationTime" FROM ${a} WHERE "_rowid" <= ? ORDER BY "_rowid" DESC LIMIT 1`, cursor)[0];
  let last = before && tie(before);
  for (const r of rows(driver, `SELECT "_id", "_creationTime"${whole.map((k, i) => `, substr(${q(k.column)}, -${tieLength("")}) AS "k${i}"`).join("")} FROM ${a} WHERE ${range} ORDER BY "_rowid"`, cursor, end)) {
    const x = tie(r);
    if (last && compareBytes(last, x) >= 0) return `${String(r._id)} is not in the order of creation`;
    for (const [i, k] of whole.entries()) {
      const end = r[`k${i}`];
      if (end !== null && compareBytes(end as Uint8Array, x) !== 0) return `the key of ${String(r._id)} in ${k.name} does not end in its creation time and id`;
    }
    last = x;
  }
  return undefined;
}

/** The copy takes the table's name. What hangs on the table by its name (the triggers of a search index) is made again on the new one, whose rows have the same `_rowid`s. */
function change(driver: SqlDriver, table: string, s: Shape): void {
  const triggers = rows(driver, `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`, table);
  for (const x of triggers) driver.exec(`DROP TRIGGER ${q(String(x.name))}`);
  driver.exec(`ALTER TABLE ${q(table)} RENAME TO ${q(s.old)}`);
  driver.exec(`ALTER TABLE ${q(s.copy)} RENAME TO ${q(table)}`);
  for (const x of triggers) if (!String(x.name).startsWith(mirrorPrefix(table))) driver.exec(String(x.sql));
}

/** Deletes a piece of what upgrades of `table` left. The rows it deleted; undefined: there is nothing. */
function clean(driver: SqlDriver, table: string): number | undefined {
  for (const left of upgradeTables(table)) {
    if (!rows(driver, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, left).length) continue;
    const index = rows(driver, `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL LIMIT 1`, left)[0];
    if (index) return driver.exec(`DROP INDEX ${q(String(index.name))}`), 0;
    if (rowsUpTo(driver, left, DROP_ROWS + 1) <= DROP_ROWS) return driver.exec(`DROP TABLE ${q(left)}`), 0;
    const end = Number(rows(driver, `SELECT max("_rowid") AS z FROM (SELECT "_rowid" FROM ${q(left)} ORDER BY "_rowid" LIMIT 5000)`)[0]!.z);
    return driver.exec(`DELETE FROM ${q(left)} WHERE "_rowid" <= ?`, end), 5000;
  }
  return undefined;
}

// ------------------------------------------------------------------------------------------------ a dry run

const SAMPLE = 200;
/** How full SQLite leaves the pages of a table, whose rows come in order, and of an index, whose keys do not (`bench:storage`). */
const [TABLE_FILL, INDEX_FILL] = [0.95, 0.72];

/** Bytes of a table with its `db` indexes, now and in the new format, by its first and last rows. */
function sizes(driver: SqlDriver, table: string, t: TableManifest, from: TableStorage, to: TableStorage, n: number): { bytes: number; after: number } {
  if (!n) return { bytes: 0, after: 0 };
  const s = shapeOf(table, t, from, to);
  const len = (x: string) => `coalesce(octet_length(${x}), 0)`;
  const [was, will] = [storedKeys(t, from).map((k) => q(k.column)), s.keys.map((k) => k.sql(""))];
  const part = (xs: string[], as: string) => `avg(${sum(xs.map(len))}) AS ${as}, avg(${sum(xs.map((x) => `(${x} IS NOT NULL)`))}) AS ${as}n`;
  const sample = `(SELECT * FROM (SELECT * FROM ${q(table)} ORDER BY "_rowid" LIMIT ${SAMPLE}) UNION ALL SELECT * FROM (SELECT * FROM ${q(table)} ORDER BY "_rowid" DESC LIMIT ${SAMPLE}))`;
  const r = rows(driver, `SELECT avg(${sum(s.data.slice(1).map((c) => len(q(c))))}) AS d, ${part(was, "a")}, ${part(will, "b")} FROM ${sample}`)[0]!;
  const row = Number(r.d) + s.data.length + 10;
  const size = (keys: number, entries: number, indexed: number, columns: number) => n * ((row + keys + 2 * columns) / TABLE_FILL + (indexed ? (keys + entries * 11) / INDEX_FILL : 0));
  return { bytes: size(Number(r.a), Number(r.an), was.length, was.length), after: size(Number(r.b), Number(r.bn), will.length, will.length) };
}

/** What an upgrade would do, and what it is doing, table by table (`tables`: these). It counts the rows of the ones that would change. */
export function planUpgrade(driver: SqlDriver, m: SchemaManifest, o: Pick<UpgradeOptions, "shard">, tables?: readonly string[]): UpgradeEstimate[] {
  const doing = new Map(upgradeStates(driver).map((s) => [s.table, s]));
  const cur = introspect(driver);
  return Object.entries(m.tables).flatMap(([table, t]): UpgradeEstimate[] => {
    if (tables && !tables.includes(table)) return [];
    const from = cur.tables.get(table)?.storage;
    if (!from) return [];
    const base = { table, format: formatOf(from), ...(from.own ? { without: from.own.field } : {}) };
    const job = doing.get(table);
    if (job && job.phase !== "failed") return [{ ...base, state: job.phase, ...(job.note ? { note: job.note } : {}) }];
    const target = targetOf(driver, table, t, from, o.shard);
    if ("state" in target) return [{ ...base, state: target.state, ...(target.note ? { note: target.note } : {}) }];
    const n = Number(rows(driver, `SELECT count(*) AS n FROM ${q(table)}`)[0]!.n);
    const indexed = dbIndexesOf(t).filter((i) => dbIndexObject(table, i, target.to)).length;
    const note = target.whole ?? job?.note;
    return [{ ...base, state: job ? "failed" : "ready", ...(note ? { note } : {}), rows: n, ...round(sizes(driver, table, t, from, target.to, n)), writes: n * (1 + indexed) + (n > DROP_ROWS ? n : 0) }];
  });
}
const round = (x: { bytes: number; after: number }) => ({ bytes: Math.round(x.bytes), after: Math.round(x.after) });
