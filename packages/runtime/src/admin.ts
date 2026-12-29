// Read-only data browser for `GET /api/_ember/data` (admin token; PLAN §11 `ember data`, §21 dashboard).
// Pages by `_rowid` (every Ember table has it); schema tables are decoded to documents, internal tables (`_jobs`,
// `_files`, ...) come back as raw rows. Index key BLOB columns are never returned.

import { BLOBS_NEW, decodeRow, indexOfKeyColumn, IS_BLOB, tableLayout } from "@freecorps/ember-server";
import type { SchemaManifest, SqlDriver, SqlValue } from "./engine-types.ts";

export const BROWSE_MAX_LIMIT = 200;
export const BROWSE_DEFAULT_LIMIT = 50;

/** Internal tables the browser may show (raw rows). */
export const BROWSABLE_INTERNAL = ["_jobs", "_files", "_ember_migrations", "_ember_bookmarks"] as const;

export interface TableInfo {
  name: string;
  rows: number;
  /** "schema" (decoded documents) or "internal" (raw rows). */
  kind: "schema" | "internal";
}

export type BrowseResult =
  | { ok: true; tables: TableInfo[] }
  | { ok: true; table: string; kind: "schema" | "internal"; rows: unknown[]; cursor: string | null; done: boolean }
  | { ok: false; error: { code: string; message: string } };

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

function existing(driver: SqlDriver): Set<string> {
  return new Set(driver.exec("SELECT name FROM sqlite_master WHERE type = 'table'").rows.map((r) => String(r.name)));
}

/**
 * `opts.jobs`: for `_jobs` only, `"open"` pages the jobs that have not ended (pending, dispatched, claimed, running)
 * plus the failed ones, `"done"` the finished ones (success, failed, canceled): finished jobs stay for
 * `scheduler.retainMs` (7 days) and would push the open ones off the first page. `opts.elsewhere`: the tables whose
 * rows are in another shard, which are left out here.
 */
export function browse(driver: SqlDriver, manifest: SchemaManifest, table: string | null, cursor: string | null, limit = BROWSE_DEFAULT_LIMIT, opts: { jobs?: "open" | "done"; elsewhere?: (table: string) => boolean } = {}): BrowseResult {
  const have = existing(driver);
  // The body of a `v.blob()` field has a row in `_files` and is no file (docs/design/blob-fields.md). Only a shard with bodies pays for the filter.
  const files = have.has(BLOBS_NEW) ? ` AND NOT (${IS_BLOB})` : "";
  if (table === null) {
    const tables: TableInfo[] = [];
    for (const name of Object.keys(manifest.tables).sort()) {
      if (!have.has(name) || opts.elsewhere?.(name)) continue;
      tables.push({ name, kind: "schema", rows: Number(driver.exec(`SELECT COUNT(*) AS n FROM ${q(name)}`).rows[0]?.n ?? 0) });
    }
    for (const name of BROWSABLE_INTERNAL) {
      if (have.has(name)) tables.push({ name, kind: "internal", rows: Number(driver.exec(`SELECT COUNT(*) AS n FROM ${q(name)} WHERE 1${name === "_files" ? files : ""}`).rows[0]?.n ?? 0) });
    }
    return { ok: true, tables };
  }
  const t = manifest.tables[table];
  const internal = (BROWSABLE_INTERNAL as readonly string[]).includes(table);
  if ((!t && !internal) || !have.has(table) || opts.elsewhere?.(table)) return { ok: false, error: { code: "not_found", message: `unknown table ${JSON.stringify(table)}` } };
  const n = Math.max(1, Math.min(BROWSE_MAX_LIMIT, Math.floor(limit) || BROWSE_DEFAULT_LIMIT));
  const after = cursor === null || cursor === "" ? 0 : Number(cursor);
  if (!Number.isSafeInteger(after) || after < 0) return { ok: false, error: { code: "bad_cursor", message: "invalid cursor" } };
  // `_rowid` on schema tables; SQLite's implicit rowid on the internal ones.
  const key = t ? "_rowid" : "rowid";
  const filter = table === "_jobs" && opts.jobs ? ` AND state ${opts.jobs === "open" ? "NOT IN ('success', 'canceled')" : "IN ('success', 'failed', 'canceled')"}` : table === "_files" ? files : "";
  // The first page has no lower bound: a compact row can sit at `_rowid` 0 (an `insert(t, doc, { id })` id at µs 0).
  const first = cursor === null || cursor === "";
  const res = first
    ? driver.exec(`SELECT ${key} AS __cursor, * FROM ${q(table)} WHERE 1${filter} ORDER BY ${key} LIMIT ?`, n + 1)
    : driver.exec(`SELECT ${key} AS __cursor, * FROM ${q(table)} WHERE ${key} > ?${filter} ORDER BY ${key} LIMIT ?`, after, n + 1);
  const page = res.rows.slice(0, n);
  const done = res.rows.length <= n;
  const layout = t ? tableLayout(table, t) : null;
  const rows = page.map((r) => {
    const { __cursor: _c, ...row } = r;
    if (layout) return decodeRow(layout, row as Record<string, SqlValue>);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) if (indexOfKeyColumn(k) === undefined) out[k] = v instanceof Uint8Array ? `<${v.byteLength} bytes>` : v;
    return out;
  });
  const last = page[page.length - 1];
  return { ok: true, table, kind: t ? "schema" : "internal", rows, cursor: done || !last ? null : String(last.__cursor), done };
}
