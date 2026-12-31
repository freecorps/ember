// The scrub marks of an install (#261, contracts.md "Audit"): which tables' archives were scrubbed (`scrubArchives`), and
// of what. One small JSON object in the archives' bucket, written before a scrub reads its first archive, and read by every
// shard's archiver. So a shard that no scrub knew of (its name lost by the directory) puts back in R2 nothing of what was
// taken out: it holds those rows in its log until it is purged itself.

import { EmberError } from "@freecorps/ember-server";
import type { R2BucketLike } from "./archive.ts";

/** One table's mark: when its archives were last scrubbed, and when last of each of its fields (`fields`: name → time). */
export type ScrubMark = { at: number; fields: Record<string, number> };
/** The marks as read, and the object's etag (null: there is none, so no table of this install was ever scrubbed). */
export type ScrubMarks = { etag: string | null; tables: Record<string, ScrubMark> };

/**
 * How long after a scrub began a row of its table is still held to it. A row recorded later is no history of before it: an
 * `.e2ee()` table records none of its fields in clear, and one that does so again (decrypted since) is archived as any other.
 * Wide, since the two times are of two machines.
 */
export const MARK_REACH_MS = 60 * 60_000;
const MARK_TRIES = 5;

/** Not under the archives' prefix: a bucket rule that expires old archives (`audit/`) must not expire the marks. */
export const marksKey = (prefix: string): string => `audit-scrubbed/${prefix}.json`;

const isTimes = (x: unknown): x is Record<string, number> => typeof x === "object" && x !== null && !Array.isArray(x) && Object.values(x).every((t) => typeof t === "number");
const isMark = (x: unknown): x is ScrubMark => typeof x === "object" && x !== null && typeof (x as ScrubMark).at === "number" && isTimes((x as ScrubMark).fields);

/** The marks. Throws when they cannot be read, or are not what this version writes: a caller then archives nothing. */
export async function readMarks(bucket: R2BucketLike, key: string): Promise<ScrubMarks> {
  const obj = await bucket.get(key);
  if (!obj) return { etag: null, tables: {} };
  let x: unknown;
  try {
    x = JSON.parse(new TextDecoder().decode(await obj.arrayBuffer()));
  } catch {
    x = null;
  }
  const { v, tables } = (x ?? {}) as { v?: unknown; tables?: unknown };
  if (v !== 1 || typeof tables !== "object" || tables === null || !Object.values(tables).every(isMark) || obj.etag === undefined) {
    throw new EmberError("StorageError", `audit: ${key} (which tables' archives were scrubbed) is not readable by this version: nothing is archived or scrubbed until it is`);
  }
  return { etag: obj.etag, tables: tables as Record<string, ScrubMark> };
}

/** The etag of the marks now, to compare with {@link readMarks}'. */
export const marksEtag = async (bucket: R2BucketLike, key: string): Promise<string | null> => (await bucket.head(key))?.etag ?? null;

/** Marks `table` scrubbed of `fields` from `now` on. Scrubs of two tables at once keep each other's mark. */
export async function writeMark(bucket: R2BucketLike, key: string, table: string, fields: Iterable<string>, now: number): Promise<void> {
  for (let i = 0; i < MARK_TRIES; i++) {
    const { etag, tables } = await readMarks(bucket, key);
    const old = Object.hasOwn(tables, table) ? tables[table]! : { at: 0, fields: {} };
    const times = new Map(Object.entries(old.fields));
    for (const f of fields) times.set(f, Math.max(now, times.get(f) ?? 0));
    const next = new Map(Object.entries(tables)).set(table, { at: Math.max(now, old.at), fields: Object.fromEntries(times) });
    const put = await bucket.put(key, JSON.stringify({ v: 1, tables: Object.fromEntries(next) }), {
      httpMetadata: { contentType: "application/json" },
      onlyIf: etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: etag },
    });
    if (put !== null) return;
  }
  throw new EmberError("StorageError", `audit: ${key} kept changing while ${table} was marked as scrubbed; run the purge again`);
}

/**
 * Whether a row still has what the scrub of its table took out of the archives. Its content says so, no record of the
 * shard's purges: a purge (`redactTable`) is what makes `redact` find nothing more, so a shard that was purged, or was
 * created after it, holds back nothing.
 */
export function heldBack(row: { table: string; at: number; diff?: unknown }, marks: ScrubMarks, redact: (diff: unknown, fields: ReadonlySet<string>) => unknown): boolean {
  if (!row.table || !Object.hasOwn(marks.tables, row.table)) return false;
  const m = marks.tables[row.table]!;
  const from = row.at - MARK_REACH_MS;
  if (m.at < from) return false;
  return redact(row.diff, new Set(Object.keys(m.fields).filter((f) => m.fields[f]! >= from))) !== null;
}
