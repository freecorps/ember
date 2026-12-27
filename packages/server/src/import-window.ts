// While an import is open, the counts of `_files` are not what the documents say: a batch writes documents and counts nothing, and
// `finish()` counts everything (importer.ts). This says so in the shard's own data, from the first such write until the next count
// (`recountFiles`), and everything that would delete a file or a body for want of a reference looks here first (contracts.md "Files",
// "While an import is open").
//
// An import that nobody finishes ends by itself: `IMPORT_IDLE_MS` after its last call the shard counts again (`Importer.settle`), so
// it holds nothing for good. Only a shard with too many rows for that waits for a `finish`, and says so.

import type { SqlRow, SqlValue } from "./driver.ts";

type Exec = (sql: string, ...params: SqlValue[]) => SqlRow[];

/** `_ember_meta` key: tables written by import batches since the last `finish()` (JSON array), and `KNOWS_BODIES`. */
export const TOUCHED_META = "import_touched";
/**
 * In that list whenever this runtime writes it, and in every shard that ever had a body: whoever counted last knew bodies. 0.11 keeps what it
 * finds there when it adds a table, and its `finish` deletes the key, so the next list has no such mark (`leftByOlder`). It is no table's
 * name (they begin with a letter): that `finish` passes over it.
 */
const KNOWS_BODIES = "*";
/** Tables whose derived indexes a `finish()` still has to fill, once the files of a stopped import were counted without it (JSON array). */
export const RESTAGE_META = "import_restage";
/** The last count found documents that name files which the shard does not have: the next `finish()` counts and says it again. */
export const MISSING_META = "import_missing";
const OPEN_META = "import_open";
/** How long after an import's last call the shard counts by itself. */
export const IMPORT_IDLE_MS = 3_600_000;

export type OpenImport = {
  /** The first call since the last count, and the last one. */
  since: number;
  last: number;
  /** An older runtime wrote or ended this import, and it did not know everything that has a count: bodies wait, too. */
  older?: true;
  /** The shard has more rows than it counts by itself, or did not live through the count: only a `finish` ends this. */
  tooLarge?: true;
  /** The shard began to count by itself, and that has not ended. */
  counting?: true;
};

/** (SQL) Whether an import is open. */
export const IMPORT_IS_OPEN = `EXISTS (SELECT 1 FROM "_ember_meta" WHERE "key" = '${OPEN_META}')`;

/** The import that is open, or null: there is none, or no such table (a store that no shard keeps). */
export function openImport(exec: Exec): OpenImport | null {
  let text: unknown;
  try {
    text = exec(`SELECT "value" FROM "_ember_meta" WHERE "key" = '${OPEN_META}'`)[0]?.value;
  } catch (e) {
    if (/no such table/i.test(String((e as Error | null)?.message ?? e))) return null;
    throw e;
  }
  return typeof text === "string" ? parsed(text) : null;
}
function parsed(text: string): OpenImport {
  try {
    const o = JSON.parse(text) as Partial<OpenImport>;
    return { since: Number(o.since) || 0, last: Number(o.last) || 0, ...(o.older ? { older: true } : {}), ...(o.tooLarge ? { tooLarge: true } : {}), ...(o.counting ? { counting: true } : {}) };
  } catch {
    // (It is there: whatever it says, nothing was counted since.)
    return { since: 0, last: 0 };
  }
}

/** When the shard counts by itself; null: never (`tooLarge`). */
export const settlesAt = (o: OpenImport): number | null => (o.tooLarge ? null : o.last + IMPORT_IDLE_MS);

const put = (exec: Exec, key: string, value: string) => void exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, key, value);
const drop = (exec: Exec, key: string) => void exec(`DELETE FROM "_ember_meta" WHERE "key" = ?`, key);

/** An import's call wrote what is not counted. In its transaction. */
export function importWrote(exec: Exec, now: number): void {
  const was = openImport(exec);
  put(exec, OPEN_META, JSON.stringify({ since: was?.since ?? now, last: now, ...(was?.older ? { older: true } : {}) } satisfies OpenImport));
}
/** `settle()` begins to count. */
export const importCounting = (exec: Exec, o: OpenImport): void => put(exec, OPEN_META, JSON.stringify({ ...o, counting: true } satisfies OpenImport));
/** `settle()` cannot count this shard. */
export const importTooLarge = (exec: Exec, { since, last, older }: OpenImport): void => put(exec, OPEN_META, JSON.stringify({ since, last, ...(older ? { older } : {}), tooLarge: true } satisfies OpenImport));
/** Writes down what `leftByOlder` found. An import that is over has no call to wait for: the shard counts at its next turn. */
export function importOfOlder(exec: Exec, now: number, left: "ended" | "open"): void {
  put(exec, OPEN_META, JSON.stringify({ since: openImport(exec)?.since ?? now, last: left === "ended" ? 0 : now, older: true } satisfies OpenImport));
  bodiesKnown(exec);
}

const names = (text: unknown): string[] => {
  try {
    const x = JSON.parse(typeof text === "string" ? text : "[]") as unknown;
    return Array.isArray(x) ? x.filter((s): s is string => typeof s === "string" && s !== KNOWS_BODIES) : [];
  } catch {
    return [];
  }
};
const listed = (exec: Exec, key: string): string[] => names(exec(`SELECT "value" FROM "_ember_meta" WHERE "key" = ?`, key)[0]?.value);

const putTouched = (exec: Exec, tables: readonly string[]): void => put(exec, TOUCHED_META, JSON.stringify([KNOWS_BODIES, ...tables]));
/** From now on the end of an import by an older runtime shows. */
export const bodiesKnown = (exec: Exec): void => putTouched(exec, listed(exec, TOUCHED_META));

/** The tables written since the last `finish`. */
export const touchedTables = (exec: Exec): Set<string> => new Set([...listed(exec, TOUCHED_META), ...listed(exec, RESTAGE_META)]);
export function touchTable(exec: Exec, table: string): void {
  const all = listed(exec, TOUCHED_META);
  if (!all.includes(table)) putTouched(exec, [...all, table].sort());
}

/** Every reference was counted. What a `finish` has to do besides stays written down. In the caller's transaction. */
export function counted(exec: Exec): void {
  drop(exec, OPEN_META);
  if (listed(exec, TOUCHED_META).length) put(exec, RESTAGE_META, JSON.stringify([...touchedTables(exec)].sort()));
  putTouched(exec, []);
}
/** A `finish` did all of it. */
export function finished(exec: Exec, missing: boolean): void {
  drop(exec, RESTAGE_META);
  putTouched(exec, []);
  if (missing) put(exec, MISSING_META, "1");
  else drop(exec, MISSING_META);
}
/** Whether the last count found files that are not here. */
export const wasMissing = (exec: Exec): boolean => exec(`SELECT 1 AS x FROM "_ember_meta" WHERE "key" = ?`, MISSING_META).length > 0;

/**
 * What an older runtime left in a shard, by its `_ember_meta`. 0.11 knows neither bodies nor the tables that its schema does
 * not have any more, so a `finish` of it takes their references for none. It says so without knowing: the list it leaves, or the next one it
 * begins, has no `KNOWS_BODIES`; whatever `import_open` says, which it does not know either. And an import that it began and did not end is
 * one that is open, with no `import_open`. null: neither.
 */
export function leftByOlder(meta: ReadonlyMap<string, string>, o: { hadBodies: boolean; hasRefs: (table: string) => boolean }): "ended" | "open" | null {
  const touched = meta.get(TOUCHED_META);
  const open = names(touched).some(o.hasRefs);
  if (o.hadBodies && !knowsBodies(touched)) return open ? "open" : "ended";
  return open && !meta.has(OPEN_META) ? "open" : null;
}
function knowsBodies(text: string | undefined): boolean {
  try {
    const x = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(x) && x.includes(KNOWS_BODIES);
  } catch {
    return false;
  }
}
export const WINDOW_METAS = [TOUCHED_META, OPEN_META];
/** `openImport`, by the shard's `WINDOW_METAS`. */
export const openIn = (meta: ReadonlyMap<string, string>): OpenImport | null => (meta.has(OPEN_META) ? parsed(meta.get(OPEN_META)!) : null);
