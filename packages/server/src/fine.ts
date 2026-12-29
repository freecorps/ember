// Tables that hold imported documents in compact storage (docs/design/compact-import.md, #216): their `_rowid` counts 1/4096 ms
// (`TableStorage.perMs`), Convex's own step of time, so a document keeps its exact `_creationTime` and its place in the order.
//
// - `toFine` makes such a table of one that is there, for an import (importer.ts) and for the upgrade of a small classic table (upgrade.ts).
// - `placesFor` says where the documents of a batch go. Two of the same time cannot share a `_rowid`: one of them, and those right behind
//   it, move on by a step.
// - `_import_moved` has the times that moved documents came with, for `ember import verify` and for a document that is sent again.

import { AGGREGATE_KIND, aggregatesOf } from "./aggregate.ts";
import { createTableSql, fineStorage, ownedObjects } from "./ddl.ts";
import { q, type SqlDriver } from "./driver.ts";
import type { IndexKind } from "./indexKinds.ts";
import { tableLayout } from "./layout.ts";
import { COMPACT_MAX_ROWS, conversionTables, fits, introspect, NO_ROOM, rowsUpTo, unpinClassic } from "./migrate.ts";
import { jsonChunks, restageIndex, stageIndex } from "./rebuild.ts";
import { keptOut, newKeys, rows } from "./rekey.ts";
import type { TableManifest } from "./schema.ts";
import { IMPORT_TIME_END, isKeyColumn, legacyIdIndexSql, rowidOf, rowidSql, STORAGE_FORMAT_V4, timeOf, timeSql, type TableStorage, type Unit } from "./storage.ts";
import { stopUpgrade } from "./upgrade-state.ts";

// ------------------------------------------------------------------------------------------------ times that moved

/** A row says: this document came with `time`, and stands at `at`. One at another time is not that document any more, but one that the app wrote under its id later. */
const MOVED_TABLE = "_import_moved";
const MOVED_DDL = `CREATE TABLE IF NOT EXISTS "${MOVED_TABLE}" ("tbl" TEXT NOT NULL, "id" TEXT NOT NULL, "time" REAL NOT NULL, "at" REAL NOT NULL, PRIMARY KEY ("tbl", "id")) STRICT, WITHOUT ROWID`;
const hasMoved = (driver: SqlDriver): boolean => rows(driver, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, MOVED_TABLE).length > 0;
const idChunks = (ids: Iterable<string>): Iterable<string> => jsonChunks([...ids].map((x) => JSON.stringify(x)));

/** Of these documents, each by its id with the time it is stored with, those that came with another time, and that time. In any storage. */
export function movedTimes(driver: SqlDriver, table: string, stored: ReadonlyMap<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  if (!stored.size || !hasMoved(driver)) return out;
  for (const chunk of idChunks(stored.keys()))
    for (const r of rows(driver, `SELECT "id", "time", "at" FROM "${MOVED_TABLE}" WHERE "tbl" = ? AND "id" IN (SELECT value FROM json_each(?))`, table, chunk)) if (Number(r.at) === stored.get(String(r.id))) out.set(String(r.id), Number(r.time));
  return out;
}

/** These documents are at the time they came with, or gone. */
export function forgetMoved(driver: SqlDriver, table: string, ids: Iterable<string>): void {
  if (hasMoved(driver)) for (const chunk of idChunks(ids)) driver.exec(`DELETE FROM "${MOVED_TABLE}" WHERE "tbl" = ? AND "id" IN (SELECT value FROM json_each(?))`, table, chunk);
}

/** `moved`: the time that each document came with, and the one it is stored with. */
export function rememberMoved(driver: SqlDriver, table: string, moved: ReadonlyMap<string, { time: number; at: number }>): void {
  if (!moved.size) return;
  driver.exec(MOVED_DDL);
  for (const [id, { time, at }] of moved) driver.exec(`INSERT OR REPLACE INTO "${MOVED_TABLE}" ("tbl", "id", "time", "at") VALUES (?, ?, ?, ?)`, table, id, time, at);
}

/** One that comes back from the archive (`was`: the time that it had there) to another place, `at`. The time it came with stays the first one. */
export function movedAgain(driver: SqlDriver, table: string, id: string, was: number, at: number): void {
  const time = movedTimes(driver, table, new Map([[id, was]])).get(id) ?? was;
  if (time === at) forgetMoved(driver, table, [id]);
  else rememberMoved(driver, table, new Map([[id, { time, at }]]));
}

type Moved = [id: string, time: number, at: number];
/** What is remembered of these documents, for `putMoved` to put back. */
export function movedOf(driver: SqlDriver, table: string, ids: readonly string[]): Moved[] {
  if (!hasMoved(driver)) return [];
  return [...idChunks(ids)].flatMap((chunk) => rows(driver, `SELECT "id", "time", "at" FROM "${MOVED_TABLE}" WHERE "tbl" = ? AND "id" IN (SELECT value FROM json_each(?))`, table, chunk).map((r): Moved => [String(r.id), Number(r.time), Number(r.at)]));
}
export function putMoved(driver: SqlDriver, table: string, ids: readonly string[], was: readonly Moved[]): void {
  forgetMoved(driver, table, ids);
  rememberMoved(driver, table, new Map(was.map(([id, time, at]) => [id, { time, at }])));
}

/** How many documents of the shard are remembered. An entry of one that the app deleted since goes, but not of a table that has rows in the archive (`archived`): it may be one of those. `storage`: of a table, or undefined when the schema has none of that name. */
export function countMoved(driver: SqlDriver, storage: (table: string) => TableStorage | undefined, archived: (table: string) => boolean = () => false): number {
  if (!hasMoved(driver)) return 0;
  const m = `"${MOVED_TABLE}"`;
  let n = 0;
  for (const name of rows(driver, `SELECT DISTINCT "tbl" AS t FROM ${m}`).map((r) => String(r.t))) {
    const s = storage(name);
    if (!s) continue;
    const place = s.compact ? `d."_rowid" = ${rowidSql(s, `${m}."at"`)} AND d."_id" = ${m}."id"` : `d."_id" = ${m}."id" AND d."_creationTime" = ${m}."at"`;
    if (!archived(name)) driver.exec(`DELETE FROM ${m} WHERE "tbl" = ? AND NOT EXISTS (SELECT 1 FROM ${q(name)} AS d WHERE ${place})`, name);
    n += Number(rows(driver, `SELECT count(*) AS n FROM ${m} WHERE "tbl" = ?`, name)[0]!.n);
  }
  return n;
}

// ------------------------------------------------------------------------------------------------ places

/** Places one after another that are all taken: many documents of one time would each look through the ones before. By table. */
export type TakenRuns = Map<string, { from: number; to: number }>;

/**
 * The `_rowid`s of new documents in a table, which come sorted by `(_creationTime, _id)`: that of its time, or the next one that no document
 * has. What it reads does not grow with the table.
 */
export function placesFor(driver: SqlDriver, table: string, unit: Unit, docs: ReadonlyArray<{ _id: string; _creationTime: number }>, runs: TakenRuns): Map<string, number> {
  const out = new Map<string, number>();
  const wanted = docs.map((d) => rowidOf(unit, d._creationTime) + 0);
  const taken = new Set<number>();
  for (const chunk of jsonChunks(wanted.map(String))) for (const r of rows(driver, `SELECT "_rowid" AS r FROM ${q(table)} WHERE "_rowid" IN (SELECT value FROM json_each(?))`, chunk)) taken.add(Number(r.r));
  const next = (from: number): number => {
    const run = runs.get(table);
    let at = run && from >= run.from && from < run.to ? run.to : from;
    for (let look = 16; ; look = Math.min(1000, look * 4)) {
      const end = at + look;
      for (const r of rows(driver, `SELECT "_rowid" AS r FROM ${q(table)} WHERE "_rowid" >= ? AND "_rowid" < ?`, at, end)) taken.add(Number(r.r));
      while (at < end && taken.has(at)) at++;
      if (at < end) break;
    }
    runs.set(table, run && from >= run.from && from <= run.to ? { from: run.from, to: at + 1 } : { from, to: at + 1 });
    return at;
  };
  for (const [i, d] of docs.entries()) {
    const at = taken.has(wanted[i]!) ? next(wanted[i]!) : wanted[i]!;
    taken.add(at);
    out.set(d._id, at);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ the table

export type Fined = {
  /** An index has to be filled again. */
  staged: boolean;
  /** Documents have another `_creationTime` than before. */
  moved: boolean;
};

/**
 * Makes `table` one for imported documents, or says why it stays as it is. Its rows are written again, with their new `_rowid`s: what holds
 * those is made again too (a search index), or starts again (an index that is being filled: its cursor is a `_rowid`). In the caller's
 * transaction, in a shard whose storage may have tables of format 4.
 */
export function toFine(driver: SqlDriver, table: string, t: TableManifest, kinds: ReadonlyMap<string, IndexKind>, shard: string | null | undefined): Fined | { why: string } {
  const have = introspect(driver).tables.get(table);
  if (!have) return { why: "the shard has no such table" };
  const from = have.storage;
  if (!from.compact && rowsUpTo(driver, table, COMPACT_MAX_ROWS + 1) > COMPACT_MAX_ROWS) return { why: `classic storage with more than ${COMPACT_MAX_ROWS} documents, too many to write again in one transaction` };
  const layout = tableLayout(table, t);
  const staged = rows(driver, `SELECT "name", "kind" FROM "_ember_indexes" WHERE "tbl" = ?`, table).map((r) => ({ name: String(r.name), kind: String(r.kind) }));
  // (Of an index that is not filled yet nobody can say that every row holds the shard's key.)
  const own = staged.some((s) => s.kind === "db") ? undefined : keptOut(driver, table, t, from, shard, true).own;
  const to = fineStorage(own);
  if (!fits(table, t, to)) return { why: NO_ROOM };
  const keys = newKeys(t, from, to);
  const data = ["_id", ...layout.columns.map((c) => c.field), "_json"];
  const missing = [...data, ...keys.map((k) => k.by)].filter((c) => !have.columns.has(c));
  const extra = [...have.columns.keys()].filter((c) => !data.includes(c) && !["_rowid", "_creationTime", "_legacy"].includes(c) && !isKeyColumn(c));
  if (missing.length || extra.length) return { why: `columns differ from the schema (${[...missing, ...extra].join(", ")})` };
  const ends = rows(driver, `SELECT min("_creationTime") AS a, max("_creationTime") AS z FROM ${q(table)}`)[0]!;
  if (have.hasData && !(Number(ends.a) >= 0 && Number(ends.z) < IMPORT_TIME_END)) return { why: "a document is dated before 1970, or after 2039-09-06" };

  // First of all: an older runtime would look for the rows at other places, also in what a transaction saved halfway leaves (#493).
  driver.exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES ('storage', ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, STORAGE_FORMAT_V4);
  stopUpgrade(driver, table, false);
  const [tmp] = conversionTables(table);
  driver.exec(`DROP TABLE IF EXISTS ${q(tmp)}`);
  driver.exec(createTableSql(tmp, layout, t, to));
  const columns = ["_rowid", "_creationTime", "_legacy", ...data, ...keys.map((k) => k.column)].map(q).join(", ");
  const values = [...data.map((c) => `s.${q(c)}`), ...keys.map((k) => k.sql("s."))].join(", ");
  const moved = new Map<string, { time: number; at: number }>();
  if (have.hasData && from.compact) {
    // One document for each µs, in order: each has a place of its own.
    const at = rowidSql(to, `s."_creationTime"`);
    driver.exec(`INSERT INTO ${q(tmp)} (${columns}) SELECT ${at}, ${timeSql(to, at)}, ${from.legacy ? `s."_legacy"` : "NULL"}, ${values} FROM ${q(table)} AS s ORDER BY s."_rowid"`);
  } else if (have.hasData) {
    // (In JS: an index of the creation order may not be filled yet.)
    const all = rows(driver, `SELECT "_rowid" AS r, "_id" AS id, "_creationTime" AS ct FROM ${q(table)}`).map((x) => ({ r: Number(x.r), id: String(x.id), ct: Number(x.ct) }));
    all.sort((a, b) => a.ct - b.ct || (a.id < b.id ? -1 : 1));
    const pairs: string[] = [];
    let last = -1;
    for (const x of all) {
      last = Math.max(last + 1, rowidOf(to, x.ct));
      if (timeOf(to, last) !== x.ct) moved.set(x.id, { time: x.ct, at: timeOf(to, last) });
      pairs.push(`[${x.r},${last}]`);
    }
    // (One that an import moved before keeps the time it came with.)
    const came = movedTimes(driver, table, new Map([...moved].map(([id, x]) => [id, x.time])));
    for (const [id, x] of moved) x.time = came.get(id) ?? x.time;
    rememberMoved(driver, table, moved);
    // Every id is found by the index of ids: one that Ember made in classic storage has other digits in the place of its µs.
    for (const chunk of jsonChunks(pairs)) {
      driver.exec(`INSERT INTO ${q(tmp)} (${columns}) SELECT p.at, ${timeSql(to, "p.at")}, 1, ${values} FROM (SELECT json_extract(value, '$[0]') AS r, json_extract(value, '$[1]') AS at FROM json_each(?)) AS p CROSS JOIN ${q(table)} AS s ON s."_rowid" = p.r`, chunk);
    }
  }
  // (Aggregates stay: they hold no `_rowid`.)
  const aggregates = new Set(t.indexes.filter((i) => i.kind === AGGREGATE_KIND).map((i) => i.name));
  const owner = (name: string) => name.slice(table.length + 2).split("__")[0]!;
  const order = { trigger: 0, index: 1, table: 2 } as const;
  for (const o of [...have.objects.values()].sort((a, b) => order[a.type] - order[b.type])) if (!aggregates.has(owner(o.name)) && o.name !== tmp) driver.exec(`DROP ${o.type.toUpperCase()} IF EXISTS ${q(o.name)}`);
  driver.exec(`DROP TABLE ${q(table)}`);
  driver.exec(`ALTER TABLE ${q(tmp)} RENAME TO ${q(table)}`);
  // One that reads the creation time does not know that some moved.
  const again = new Set([...staged.map((s) => s.name), ...(moved.size ? aggregatesOf(t).filter((a) => [...a.fields, ...a.config.sum, ...a.config.min, ...a.config.max].includes("_creationTime")).map((a) => a.name) : [])]);
  for (const { index, objects } of ownedObjects(table, t, kinds, layout, to)) {
    if (index.kind === AGGREGATE_KIND) {
      if (again.has(index.name)) restageIndex(driver, table, index.name, index.kind, objects);
      continue;
    }
    for (const o of objects) driver.exec(o.sql);
    const fill = index.kind === "db" || !objects.length ? undefined : kinds.get(index.kind)?.backfill?.(layout, index);
    if (fill) {
      if (have.hasData) driver.exec(fill, -1, Number.MAX_SAFE_INTEGER);
      // Every row is in it now.
      driver.exec(`DELETE FROM "_ember_indexes" WHERE "tbl" = ? AND "name" = ?`, table, index.name);
    } else if (again.has(index.name)) stageIndex(driver, table, index.name, index.kind);
  }
  driver.exec(legacyIdIndexSql(table));
  unpinClassic(driver, table);
  return { staged: rows(driver, `SELECT 1 AS x FROM "_ember_indexes" WHERE "tbl" = ? LIMIT 1`, table).length > 0, moved: moved.size > 0 };
}
