// What a shard computes from its documents, rebuilt from them: the end of an import (importer.ts) and an operator who
// accepts the data a half-saved transaction left (docs/design/partial-writes.md §5, #493).

import { AGGREGATE_KIND } from "./aggregate.ts";
import { ownedObjects, SYSTEM_DDL } from "./ddl.ts";
import { q, type SqlDriver, type SqlRow } from "./driver.ts";
import { EmberError } from "./errors.ts";
import { collectFiles, FILES_TABLE, shapeHasFiles } from "./files.ts";
import type { IndexKind } from "./indexKinds.ts";
import { decodeRow, tableLayout } from "./layout.ts";
import { BACKFILL_START, introspect } from "./migrate.ts";
import type { SchemaManifest } from "./schema.ts";
import { storageAhead, storageTooNew } from "./storage.ts";
import type { OwnedObject } from "./types.ts";

/** Largest JSON parameter of one bulk statement (DO SQLite caps a value at 2 MB). */
const BULK_JSON_MAX = 900_000;

export type RebuildReport = {
  /** Indexes the backfill fills again; until it does, a query that uses one throws `IndexNotReady`. */
  staged: Array<{ table: string; index: string; kind: string }>;
  /** Files with a reference, when some table has file fields and they were counted again. */
  refcounts: number | null;
};

/** Empties an index (its objects dropped and created again) and stages it: the backfill adds every row once. */
export function restageIndex(driver: SqlDriver, table: string, index: string, kind: string, objects: readonly OwnedObject[]): void {
  const until = Number(driver.exec(`SELECT coalesce(max("_rowid"), 0) AS m FROM ${q(table)}`).rows[0]!.m);
  for (const o of [...objects].reverse()) driver.exec(`DROP ${o.type.toUpperCase()} IF EXISTS ${q(o.name)}`);
  for (const o of objects) driver.exec(o.sql);
  driver.exec(
    `INSERT INTO "_ember_indexes" ("tbl", "name", "kind", "cursor", "until") VALUES (?, ?, ?, ?, ?) ON CONFLICT ("tbl", "name") DO UPDATE SET "kind" = excluded."kind", "cursor" = excluded."cursor", "until" = excluded."until"`,
    table, index, kind, BACKFILL_START, until,
  );
}

/**
 * Everything derived from the documents, for a shard whose last transaction was saved halfway: aggregates, search and
 * external indexes are staged, `_files` refcounts are counted again (one too low would have the GC delete a file that is
 * referenced), and the next `migrate()` checks every table's objects against the schema. The documents stay as they are.
 *
 * It works from the schema stored in the shard, not from the deployed one, which the shard may not have migrated to yet.
 * Refuses (`PartialWrite`) when a table of that schema is gone: the transaction was replacing it, and what is left would
 * be taken for an empty one. In the caller's transaction.
 */
export function rebuildDerived(driver: SqlDriver, kinds: ReadonlyMap<string, IndexKind>): RebuildReport {
  const cur = introspect(driver);
  if (storageAhead(cur.storageMarker)) throw storageTooNew(cur.storageMarker!);
  const out: RebuildReport = { staged: [], refcounts: null };
  const m = cur.stored;
  // Never migrated: no document.
  if (!m) return out;
  const gone = Object.keys(m.tables).filter((t) => !cur.tables.has(t));
  if (gone.length) {
    throw new EmberError("PartialWrite", `The transaction saved halfway was replacing ${gone.map((t) => JSON.stringify(t)).join(", ")}, which is gone: accepting the data would lose every document of it. Only a restore brings the shard back.`, { tables: gone });
  }
  for (const s of SYSTEM_DDL) driver.exec(s);
  for (const [table, t] of Object.entries(m.tables)) {
    // A kind this deployment does not have: its migration drops the index, or refuses.
    const known = { ...t, indexes: t.indexes.filter((i) => i.kind === "db" || kinds.has(i.kind)) };
    for (const { index, objects } of ownedObjects(table, known, kinds, tableLayout(table, t), cur.tables.get(table)!.storage.compact)) {
      // A document's own index keys are columns of its row, written with it.
      if (index.kind === "db" || (index.kind !== AGGREGATE_KIND && !kinds.get(index.kind)?.backfill)) continue;
      restageIndex(driver, table, index.name, index.kind, objects);
      out.staged.push({ table, index: index.name, kind: index.kind });
    }
  }
  if (Object.values(m.tables).some((t) => shapeHasFiles(t.document))) out.refcounts = recountFiles(driver, m);
  driver.exec(`DELETE FROM "_ember_meta" WHERE "key" = 'version'`);
  return out;
}

/** Every `_files` refcount from the documents of every table with file fields (the whole truth of the shard). */
export function recountFiles(driver: SqlDriver, m: SchemaManifest): number {
  const rows = (sql: string, ...p: Array<string | number>): SqlRow[] => driver.exec(sql, ...p).rows;
  const counts = new Map<string, number>();
  for (const [table, t] of Object.entries(m.tables)) {
    if (!shapeHasFiles(t.document)) continue;
    const exists = rows(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, table).length > 0;
    if (!exists) continue;
    const layout = tableLayout(table, t);
    let after = -Number.MAX_SAFE_INTEGER;
    for (;;) {
      const rs = rows(`SELECT * FROM ${q(table)} WHERE "_rowid" > ? ORDER BY "_rowid" LIMIT 1000`, after);
      for (const r of rs) for (const id of collectFiles(layout.document, decodeRow(layout, r))) counts.set(id, (counts.get(id) ?? 0) + 1);
      if (rs.length < 1000) break;
      after = Number(rs[rs.length - 1]!._rowid);
    }
  }
  const now = Date.now();
  // Rows that lose every reference here start the GC grace period; rows never referenced stay kept.
  driver.exec(
    `UPDATE ${q(FILES_TABLE)} SET "zero_since" = CASE WHEN "refcount" > 0 THEN ? ELSE "zero_since" END, "refcount" = 0 WHERE "refcount" != 0`,
    now,
  );
  // One join per chunk (`UPDATE … FROM`): each `_files` row is found by its key, no correlated scan of the chunk
  // per row (quadratic in the chunk's size). The ids are unique (`counts` is a map).
  for (const chunk of jsonChunks([...counts].map(([id, n]) => JSON.stringify([id, n])))) {
    driver.exec(
      `UPDATE ${q(FILES_TABLE)} SET "refcount" = "c"."n", "zero_since" = NULL ` +
        `FROM (SELECT json_extract(value, '$[0]') AS "fid", json_extract(value, '$[1]') AS "n" FROM json_each(?1)) AS "c" ` +
        `WHERE ${q(FILES_TABLE)}."id" = "c"."fid"`,
      chunk,
    );
  }
  return counts.size;
}

/** JSON array texts of at most ~BULK_JSON_MAX characters from already-encoded items. */
export function* jsonChunks(items: string[]): Generator<string> {
  let cur: string[] = [];
  let size = 2;
  for (const x of items) {
    if (cur.length && size + x.length + 1 > BULK_JSON_MAX) {
      yield `[${cur.join(",")}]`;
      cur = [];
      size = 2;
    }
    cur.push(x);
    size += x.length + 1;
  }
  if (cur.length) yield `[${cur.join(",")}]`;
}
