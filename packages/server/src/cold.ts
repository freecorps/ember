// The archive of a shard's old rows (`.retain()`, #222, docs/design/cold-tier.md §7), the part that is SQL: which groups are old enough,
// what a file holds, and the transactions that take rows out of the shard. The files, R2 and when it all runs are the runtime's (runtime
// `cold.ts`), which calls this in turns; nothing here waits.
//
// The rule that keeps a row from being lost or doubled: its lines leave the shard only in the transaction that also writes their place in
// the archive, and that transaction compares the rows as they are now with the lines of a file that R2 is known to have.

import { decodeJson, encodeJson, encodeJsonStable, fromJSONValue, keySuccessor, rangeFor, type FieldShape, type ObjectShape, type Shape } from "@freecorps/ember-values";
import { refsOf } from "./blobs.ts";
import { q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import { EmberError } from "./errors.ts";
import { childrenOf, groupRoot, type WithinManifest } from "./groups.ts";
import { stableHash } from "./hash.ts";
import { DocSetHash } from "./importer.ts";
import { fieldOf } from "./layout.ts";
import type { PushedFilter } from "./pushdown.ts";
import { sqlScan, type TableRuntime } from "./query.ts";
import type { RetainRule } from "./retain.ts";
import { blindIndexField, storedDocument, type E2eeManifest } from "./e2ee.ts";
import { shapeHasFiles } from "./files.ts";
import { movedOf, putMoved } from "./fine.ts";
import { shapeAccepts, type E2eeRefusal } from "./migrate.ts";
import type { SchemaManifest, TableManifest } from "./schema.ts";
import type { Doc, RowChange } from "./types.ts";
import { sum } from "./upgrade.ts";
import { writeShapeOf } from "./variants.ts";

export const COLD_FILES = "_ember_cold";
export const COLD_IDS = "_ember_cold_ids";
export const COLD_HELD = "_ember_cold_held";
export const COLD_REFS = "_ember_cold_refs";
export const COLD_SHAPES = "_ember_cold_shapes";
export const COLD_TIMES = "_ember_cold_times";
const NAMED_SHAPES = `FROM ${COLD_FILES} AS f JOIN ${COLD_SHAPES} AS s ON s.id = f.shape WHERE f.upto > 0 AND f.state != 'gone'`;

/** Made by the first file of a shard: one without old rows has none of them. */
export const COLD_DDL: readonly string[] = [
  // (Hashes, not ids: 8 bytes in place of about 33.)
  `CREATE TABLE IF NOT EXISTS ${COLD_IDS} (h INTEGER NOT NULL, file INTEGER NOT NULL, PRIMARY KEY (h, file)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS ${COLD_HELD} (id TEXT PRIMARY KEY, until REAL NOT NULL, why TEXT NOT NULL) WITHOUT ROWID`,
  // (`at`: the lines of the file that counted before the rows left that name it.)
  `CREATE TABLE IF NOT EXISTS ${COLD_REFS} (id TEXT NOT NULL, file INTEGER NOT NULL, at INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (id, file, at)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS ${COLD_SHAPES} (id INTEGER PRIMARY KEY, shape TEXT NOT NULL)`,
  // (The values of `by` in a file, each once and in order, as 64-bit floats: `ColdStore.times`.)
  `CREATE TABLE IF NOT EXISTS ${COLD_TIMES} (file INTEGER PRIMARY KEY, times BLOB NOT NULL)`,
  // Last: where it is, the others are (`hasTables`), also when an operator accepted a transaction that was saved halfway.
  `CREATE TABLE IF NOT EXISTS ${COLD_FILES} (
    id INTEGER PRIMARY KEY,
    tbl TEXT NOT NULL,
    spec TEXT NOT NULL,
    key TEXT NOT NULL,
    state TEXT NOT NULL,
    shape INTEGER NOT NULL,
    lo REAL,
    hi REAL,
    rows INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    size INTEGER NOT NULL DEFAULT 0,
    upto INTEGER NOT NULL DEFAULT 0,
    sum TEXT NOT NULL DEFAULT '0',
    at REAL NOT NULL,
    taking TEXT,
    back INTEGER NOT NULL DEFAULT 0
  )`,
];

export const COLD_LIMITS = {
  /** Documents in a file, and characters of their lines. A group that does not fit stays in the shard. */
  rows: 2000,
  chars: 8_000_000,
  /** Of one group, which leaves in one transaction: its rows are in memory, their lines, and what subscribers and the change log hear. */
  group: 4_000_000,
};
/** Values of `by` in memory: 4 MB. */
const KNOWN_TIMES = 500_000;
/** Rows read at a time, and bytes of one above which it is read by itself: how much one statement gives is then known. */
const SCAN = { rows: 50, bytes: 20_000 };

/**
 * - `writing`: its name is taken. R2 may have it or not, and no row has left.
 * - `moving`: R2 has it. The rows of its first `upto` lines have left.
 * - `done`: they all have, or the file ended at `upto`.
 * - `gone`: nothing is read from it. R2 may still have it, until it is deleted.
 */
export type ColdState = "writing" | "moving" | "done" | "gone";
export type ColdFile = {
  id: number;
  /** The table at the top of its groups. */
  table: string;
  /** `.retain()` as it was: what the file is ordered by, and what its rows have in common. */
  by: string;
  where?: Record<string, unknown>;
  key: string;
  state: ColdState;
  /** The first and last value of `by` that it holds. Null: none yet. */
  lo: number | null;
  hi: number | null;
  /** Lines of the file. Only the first `upto` count. */
  rows: number;
  /** Of the object in R2, and of its text in memory. */
  bytes: number;
  size: number;
  upto: number;
  /** `DocSetHash` of the first `upto` lines. */
  sum: string;
  /** Of those, the ones that count no more: their rows are in the shard again. */
  back: number;
  /** Since when it has its state. */
  at: number;
};
/** `from`, `to`: the first and last value of `by` in the files. */
export type ColdTableStatus = { table: string; files: number; documents: number; bytes: number; by: string; from: number | null; to: number | null };
/** `held`: groups that stay in the shard for now, since an operator restored them, or as they are too large for a file. `deleting`: files that nothing is read from. */
export type ColdStatus = { tables: ColdTableStatus[]; held: { restored: number; tooLarge: number }; deleting: { files: number; bytes: number } };
/** A top row with every row below it, parents first. `lines`: as the file has them. */
export type ColdGroup = { id: string; by: number; lines: string[] };
/** `cursor`: where to read on from, null at the end. */
export type ColdPage = { groups: ColdGroup[]; cursor: Uint8Array | null };

/** `[table, document]` in one line. */
const lineOf = (table: string, doc: Doc): string => encodeJson([table, doc]);
export const readLine = (line: string): ColdLine => {
  const [table, doc] = decodeJson(line) as [string, Doc];
  return { table, doc };
};
/** 53 bits, so that a JS number holds it. */
export const idHash = (id: string): number => stableHash(id) * 2 ** 21 + (stableHash(`~${id}`) >>> 11);

/**
 * The groups of a file from its lines, added to `out`, whose last one the first lines may go on: a caller with much to parse gives them
 * bit by bit. `top`: the file's table, whose rows begin each group.
 */
export function groupsOfLines(lines: readonly string[], top: string, by: string, out: ColdGroup[] = []): ColdGroup[] {
  for (const line of lines) {
    if (!line) continue;
    const { table, doc } = readLine(line);
    if (table === top) out.push({ id: doc._id, by: fieldOf(doc, by) as number, lines: [line] });
    else if (out.length) out.at(-1)!.lines.push(line);
    else throw new Error(`a file of ${top} begins with a row of ${table}`);
  }
  return out;
}
/** For `_ember_cold_times`. */
const timesOf = (groups: readonly ColdGroup[]): Uint8Array => new Uint8Array(Float64Array.from(new Set(groups.map((g) => g.by))).buffer);
export const fileText = (groups: readonly ColdGroup[]): string => groups.map((g) => `${g.lines.join("\n")}\n`).join("");

/**
 * An operator accepts what a transaction left that was saved halfway (rebuild.ts), which may have been a move (`ColdStore.move`). Its file
 * says so: the rows whose lines count by now leave the shard as well, and what was written of rows whose lines do not count goes, so that
 * the mover does it again.
 */
export function finishMove(driver: SqlDriver, tables: ReadonlySet<string>): void {
  const rows = (sql: string, ...p: SqlValue[]) => driver.exec(sql, ...p).rows;
  if (!rows(`SELECT 1 AS x FROM pragma_table_info('${COLD_FILES}') LIMIT 1`).length) return;
  for (const f of rows(`SELECT id, upto, taking FROM ${COLD_FILES} WHERE taking IS NOT NULL`)) {
    const note = JSON.parse(String(f.taking)) as Taking | Returning | Dropping;
    if ("drop" in note) {
      dropFile(rows, Number(f.id), note.drop);
      continue;
    }
    if ("back" in note) {
      undoReturn(driver, tables, Number(f.id), note);
      continue;
    }
    const { from, out } = note;
    const left = Number(f.upto) > from;
    for (const [table, rowids] of Object.entries(out)) {
      if (!tables.has(table)) continue;
      const those = `FROM ${q(table)} WHERE "_rowid" IN (SELECT value FROM json_each(?))`;
      if (left) rows(`DELETE ${those}`, JSON.stringify(rowids));
      else for (const r of rows(`SELECT "_id" ${those}`, JSON.stringify(rowids))) rows(`DELETE FROM ${COLD_IDS} WHERE h = ? AND file = ?`, idHash(String(r._id)), f.id!);
    }
    if (!left) rows(`DELETE FROM ${COLD_REFS} WHERE file = ? AND at >= ?`, f.id!, from);
    rows(`UPDATE ${COLD_FILES} SET taking = NULL WHERE id = ?`, f.id!);
  }
}
/** While rows leave: how many lines of their file counted before, and the `_rowid`s of the rows by table. */
type Taking = { from: number; out: Record<string, number[]> };
/**
 * While rows come back (`ColdStore.restore`), or are erased (`ColdStore.rewritten`): `ColdFile.back` before, the ids of the documents by
 * table, and where in `_ember_cold_refs` is what the file has less of now: below zero, which no move is. `came`: by table, what was remembered of
 * the times that they were imported with.
 */
type Returning = { back: number; at: number; in: Record<string, string[]>; came?: Record<string, ReturnType<typeof movedOf>> };

/** While a file goes that nobody can read (`ColdStore.drop`): since when. Saved halfway, it goes all the same: nothing is known of its rows but what goes. */
type Dropping = { drop: number };
const dropFile = (rows: (sql: string, ...p: SqlValue[]) => SqlRow[], file: number, now: number): void => {
  for (const t of [COLD_IDS, COLD_REFS]) rows(`DELETE FROM ${t} WHERE file = ?`, file);
  rows(`UPDATE ${COLD_FILES} SET state = 'gone', back = upto, at = ?, taking = NULL WHERE id = ?`, now, file);
};

/** One that was saved halfway did not happen: its rows go, and their lines count as before. The operator asks for it again. */
function undoReturn(driver: SqlDriver, tables: ReadonlySet<string>, file: number, note: Returning): void {
  const rows = (sql: string, ...p: SqlValue[]) => driver.exec(sql, ...p).rows;
  for (const [table, ids] of Object.entries(note.in)) {
    putMoved(driver, table, ids, note.came?.[table] ?? []);
    if (tables.has(table)) rows(`DELETE FROM ${q(table)} WHERE "_id" IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
    rows(`DELETE FROM ${COLD_HELD} WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
    rows(`INSERT OR IGNORE INTO ${COLD_IDS} (h, file) SELECT value, ? FROM json_each(?)`, file, JSON.stringify(ids.map(idHash)));
  }
  rows(`DELETE FROM ${COLD_REFS} WHERE file = ? AND at = ?`, file, note.at);
  rows(`UPDATE ${COLD_FILES} SET back = ?, taking = NULL WHERE id = ?`, note.back, file);
}

export type ColdDeps = {
  driver: SqlDriver;
  manifest: SchemaManifest;
  /** The rules of the tables with `.retain()`, by table. */
  rules: ReadonlyMap<string, RetainRule>;
  table(name: string): TableRuntime;
  isStaged(table: string, index: string): boolean;
  /** What a shard that woke knows of its tables is read by the first call that needs it. */
  ensureMigrated(): void;
  /** Whether the shard has the row: not of a table that the schema has no more. */
  has(table: string, id: string): boolean;
  tableOfId(id: string): string | undefined;
  /** A row by its id, as a scan of a mutation gives it. */
  row(table: string, id: string): GroupRow | undefined;
  /** Deletes these rows as a commit does, but for triggers and the references to files. */
  takeOut(rows: readonly GroupRow[], now: number): RowChange[];
  /** Tells subscribers that these documents of the archive are gone for good, and lets go of the files that they named (`refs`: how often). */
  erase(rows: readonly ColdLine[], refs: ReadonlyMap<string, number>, now: number): RowChange[];
  /** Writes these documents as they are, parents first, with the exceptions of `takeOut`. `moved`: those whose time had to change. */
  putBack(rows: readonly ColdLine[], now: number): { changes: RowChange[]; moved: number };
};
/** `ColdStore.mark`. */
export type ColdMark = { mark: string; files: number; documents: number };
export type ColdLine = { table: string; doc: Doc };
export type GroupRow = { table: string; row: SqlRow; doc: Doc };

/** What a table's documents are as they leave: as they are stored, where they are found by their parent, and what an encrypted one was sealed with. */
type ArchivedShape = { document: Shape; within?: [table: string, field: string]; e2ee?: Sealed };
/** `fields`: those of the payload, as they are in it. `files`: whether an envelope may name files. */
type Sealed = Pick<E2eeManifest, "mode" | "scope" | "wkms" | "blindIndexes"> & { fields: Record<string, FieldShape>; files: boolean };
const sealedBy = (t: TableManifest): Sealed | undefined => {
  if (!t.e2ee) return undefined;
  const { mode, scope, wkms, blindIndexes, fields } = t.e2ee;
  return { mode, scope, wkms, ...(blindIndexes ? { blindIndexes } : {}), fields: Object.fromEntries(fields.map((f) => [f, t.document.fields[f]!])), files: shapeHasFiles(t.document) };
};
const archivedShape = (t: TableManifest): ArchivedShape => {
  const e2ee = sealedBy(t);
  return { document: storedShape(t), ...(t.within ? { within: [t.within.table, t.within.field] } : {}), ...(e2ee ? { e2ee } : {}) };
};
const storedShape = (t: TableManifest): Shape => (t.e2ee ? storedDocument(t.document, t.e2ee) : writeShapeOf(t));

/** Whether rows may come back to this shard's tables. (The last of the tables to be made: a shard that was stopped among them has nothing in the archive.) */
export function mayComeBack(driver: SqlDriver): boolean {
  const has = (sql: string) => driver.exec(sql).rows.length > 0;
  return has(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '${COLD_FILES}'`) && has(`SELECT 1 AS x FROM ${COLD_FILES} WHERE state != 'gone' LIMIT 1`);
}

/**
 * Why `next` cannot be the schema of a shard with an archive, whose documents are given as they were when they left: what they may be has to be
 * something that `next` allows. Compared with the shape of each file and not with the schema before, since a field or a table may have gone and
 * come back as something else. A field that `next` does not have is no reason: a document may still have it, as a query's answer may.
 */
export function archiveRefusals(driver: SqlDriver, next: SchemaManifest): ArchiveRefusal[] {
  if (!mayComeBack(driver)) return [];
  const out = new Map<string, ArchiveRefusal>();
  const refuse = (table: string, field: string | undefined, reason: string, e2ee?: ArchiveRefusal["e2ee"]) =>
    // (One of encrypted documents for each thing it says, of any file: an operator may have allowed one and not the other.)
    out.set(`${table}.${field ?? ""}.${e2ee ? `${e2ee}.${reason}` : ""}`, { archive: true, table, ...(field === undefined ? {} : { field }), ...(e2ee ? { e2ee } : {}), reason });
  const until = "as long as the archive of .retain() has documents of this table";
  for (const r of driver.exec(`SELECT DISTINCT s.id AS id, s.shape AS shape ${NAMED_SHAPES}`).rows) {
    const namesFiles = () => driver.exec(`SELECT 1 AS x FROM ${COLD_REFS} AS r JOIN ${COLD_FILES} AS f ON f.id = r.file WHERE f.shape = ? AND f.state != 'gone' LIMIT 1`, Number(r.id)).rows.length > 0;
    for (const [table, was] of Object.entries(JSON.parse(String(r.shape)) as Record<string, ArchivedShape>)) {
      const t = Object.hasOwn(next.tables, table) ? next.tables[table]! : undefined;
      if (!t) continue;
      const [from, to] = [was.document, storedShape(t)];
      const { within } = archivedShape(t);
      if (encodeJson(within ?? null) !== encodeJson(was.within ?? null)) refuse(table, undefined, `${was.within ? `it was .within("${was.within.join('", "')}")` : "it was .within() no table"}, by which its archived documents are found: that cannot change ${until}`);
      if (from.kind !== "object" || to.kind !== "object") {
        if (!shapeAccepts(from, to)) refuse(table, undefined, `archived documents may match none of its variants: each that they had has to stay ${until}`);
        continue;
      }
      if (was.e2ee) {
        const now = sealedBy(t);
        if (!now) refuse(table, "_e2ee", `archived documents may be encrypted: .e2ee() has to stay ${until}`, "remove");
        else sealedRefusals(was.e2ee, now, from, to, namesFiles, (field, why, e2ee) => refuse(table, field, `${why} ${until}`, e2ee));
      }
      for (const [field, f] of Object.entries(to.fields)) {
        const had = Object.hasOwn(from.fields, field) ? from.fields[field]! : undefined;
        if (!had ? !f.optional : had.optional && !f.optional) refuse(table, field, `archived documents may not have ${field}: it has to be v.optional(...) ${until}`, field === "_e2ee" ? "encrypt" : undefined);
        else if (had && !shapeAccepts(had.shape, f.shape)) refuse(table, field, `archived documents may have a value in ${field} that its new type does not allow: it has to allow those of before ${until} (or add another field)`);
      }
    }
  }
  return [...out.values()];
}

/** `archive`, `e2ee`: as of a step of the plan (migrate.ts `MigrationStep`). */
export type ArchiveRefusal = { archive: true; table: string; field?: string; e2ee?: E2eeRefusal; reason: string };

/**
 * What planTable (migrate.ts) refuses of encrypted rows, for those of the archive. Whether one is encrypted nobody looks up: with "optional", it
 * may be. A sealed field that the schema has no more is no reason, as one in clear is none: it may only come back as something that it was.
 */
function sealedRefusals(was: Sealed, now: Sealed, from: ObjectShape, to: ObjectShape, namesFiles: () => boolean, refuse: (field: string, why: string, e2ee: E2eeRefusal) => void): void {
  for (const field of Object.keys(was.fields))
    if (!Object.hasOwn(now.fields, field) && Object.hasOwn(to.fields, field)) refuse(field, `encrypted documents of the archive have ${field} sealed in _e2ee: it has to stay an encrypted field`, "downgrade");
  if (encodeJsonStable(was.scope) !== encodeJsonStable(now.scope)) refuse("_e2ee", "encrypted documents of the archive are sealed under the scope of before: .e2ee({ scope }) cannot change", "scope");
  for (const w of was.wkms) if (!now.wkms.includes(w)) refuse("_e2ee", `encrypted documents of the archive may be sealed with ${w}: .e2ee({ wkms }) has to list it`, "wkm");
  if (was.mode === "required" && now.mode === "optional") refuse("_e2ee", `the archive has encrypted documents: .e2ee({ mode }) has to stay "required"`, "downgrade");
  if (was.files && !now.files && namesFiles()) refuse("_e2ee", "documents of the archive name files, which encrypted ones do in _e2ee: a file field has to stay", "files");
  for (const [field, f] of Object.entries(now.fields)) {
    const had = Object.hasOwn(was.fields, field) ? was.fields[field]! : undefined;
    if (!had && Object.hasOwn(from.fields, field)) refuse(field, `encrypted documents of the archive may have ${field} in clear beside _e2ee: it cannot become encrypted`, "field");
    else if (!f.optional && (!had || had.optional)) refuse(field, `encrypted documents of the archive may not hold ${field}: it has to be v.optional(...)`, "field");
    else if (had && !shapeAccepts(had.shape, f.shape)) refuse(field, `encrypted documents of the archive may hold a value in ${field} that its new type does not allow: it has to allow those of before`, "field");
  }
  // (No sealed bodies: a table with a v.blob() has no .retain().)
  for (const [name, b] of Object.entries(was.blindIndexes ?? {})) {
    const other = now.blindIndexes?.[name];
    if (other && (other.field !== b.field || other.normalize !== b.normalize)) refuse(blindIndexField(name), `encrypted documents of the archive have the blind index ${name} as it was computed before: it cannot change`, "blindIndex");
  }
}

export class ColdStore {
  private exists: boolean | undefined;
  /** Of `readable`; undefined: read it again. */
  private list: readonly ColdFile[] | undefined;
  /** Of `times`, by file, and how many numbers they are. */
  private readonly known = new Map<number, Float64Array>();
  private knownTimes = 0;
  /** By table, every table within it. */
  private readonly below: ReadonlyMap<string, Array<WithinManifest & { child: string }>>;

  constructor(private readonly d: ColdDeps) {
    this.below = childrenOf(d.manifest);
  }

  private readonly rows = (sql: string, ...p: SqlValue[]): SqlRow[] => this.d.driver.exec(sql, ...p).rows;

  /** What the engine read at boot says it, or else the first who asks. */
  opened(objects: ReadonlySet<string> | ReadonlyMap<string, unknown>): void {
    this.exists = objects.has(COLD_FILES);
  }
  /** Whether the shard has ever had a file (probed once). */
  hasTables(): boolean {
    this.exists ??= this.rows(`SELECT 1 AS x FROM pragma_table_info('${COLD_FILES}') LIMIT 1`).length > 0;
    return this.exists;
  }
  private ensure(): void {
    if (this.hasTables()) return;
    for (const s of COLD_DDL) this.d.driver.exec(s);
    this.exists = true;
    this.d.driver.ifRolledBack?.(() => (this.exists = undefined));
  }

  // ---------------------------------------------------------------------------------------------- what is there

  private fileOf(r: SqlRow): ColdFile {
    const { by, where } = decodeJson(String(r.spec)) as { by: string; where?: Record<string, unknown> };
    const num = (x: SqlValue | undefined) => (x === null || x === undefined ? null : Number(x));
    return { id: Number(r.id), table: String(r.tbl), by, ...(where ? { where } : {}), key: String(r.key), state: String(r.state) as ColdState, lo: num(r.lo), hi: num(r.hi), rows: Number(r.rows), bytes: Number(r.bytes), size: Number(r.size), upto: Number(r.upto), sum: String(r.sum), back: Number(r.back), at: Number(r.at) };
  }
  /** The files in these states, oldest first. */
  files(...states: ColdState[]): ColdFile[] {
    if (!this.hasTables()) return [];
    return this.rows(`SELECT * FROM ${COLD_FILES} WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY id`, ...states).map((r) => this.fileOf(r));
  }
  /** The files that a query reads, whose list a shard with years of old rows does not read from its tables each time. */
  readable(): readonly ColdFile[] {
    return (this.list ??= this.files("moving", "done").filter((f) => f.upto > 0));
  }
  /**
   * The values of `by` that the file has, in order: a file with one late row reaches over years that it has nothing of. In memory while they
   * are few, since each run of a query asks again.
   */
  times(f: ColdFile, exec: (sql: string, ...p: SqlValue[]) => SqlRow[]): Float64Array {
    let known = this.known.get(f.id);
    if (!known) {
      const blob = exec(`SELECT times FROM ${COLD_TIMES} WHERE file = ?`, f.id)[0]?.times as Uint8Array | ArrayBuffer | undefined;
      // (A copy: a view of 64-bit floats has to begin at a multiple of 8.)
      known = new Float64Array(blob instanceof Uint8Array ? blob.slice().buffer : (blob ?? new ArrayBuffer(0)));
      if ((this.knownTimes += known.length) > KNOWN_TIMES) {
        this.known.clear();
        this.knownTimes = known.length;
      }
      this.known.set(f.id, known);
    }
    return known;
  }
  /** Those that may have the document: by a hash of its id. */
  filesOf(id: string, exec: (sql: string, ...p: SqlValue[]) => SqlRow[]): ColdFile[] {
    if (!this.hasTables()) return [];
    const ids = new Set(exec(`SELECT file FROM ${COLD_IDS} WHERE h = ?`, idHash(id)).map((r) => Number(r.file)));
    return ids.size ? this.readable().filter((f) => ids.has(f.id)) : [];
  }
  /** `filesOf`, of the shard as it is. */
  filesNow(id: string): ColdFile[] {
    return this.filesOf(id, this.rows);
  }
  /** Which of these documents count, of those that the file has a line of: one may be back in the shard, or erased. */
  counted(file: ColdFile, ids: readonly string[], exec: (sql: string, ...p: SqlValue[]) => SqlRow[]): (id: string) => boolean {
    if (!ids.length) return () => false;
    const there = new Set(exec(`SELECT h FROM ${COLD_IDS} WHERE h IN (SELECT value FROM json_each(?)) AND file = ?`, JSON.stringify(ids.map(idHash)), file.id).map((r) => Number(r.h)));
    return (id) => there.has(idHash(id));
  }
  /** Of these lines of `file`, those that count now. */
  countedNow(file: ColdFile, lines: readonly ColdLine[]): ColdLine[] {
    const there = this.counted(file, lines.map((l) => l.doc._id), this.rows);
    return lines.filter((l) => there(l.doc._id));
  }
  /** What the archive has, in a name of its own: another one once a row leaves, comes back or is erased, or a file is written again. */
  mark(): ColdMark {
    const files = this.readable();
    return { mark: `a${idHash(files.map((f) => `${f.id} ${f.key} ${f.upto} ${f.back}`).join("\n"))}`, files: files.length, documents: files.reduce((n, f) => n + f.upto - f.back, 0) };
  }
  /** Whether rows of `table`, or of its group, are in the archive: of the group as it is now, or as it was when they left. */
  holds(table: string): boolean {
    if (!this.hasTables()) return false;
    const top = this.d.rules.get(table)?.table ?? table;
    return this.rows(`SELECT 1 AS x ${NAMED_SHAPES} AND (f.tbl = ? OR EXISTS (SELECT 1 FROM json_each(s.shape) AS t WHERE t.key = ?)) LIMIT 1`, top, table).length > 0;
  }
  /** Whether a document with this id was archived. (One in 10^9 that never was may be taken for one: the file says.) */
  archived(id: string, exec: (sql: string, ...p: SqlValue[]) => SqlRow[] = this.rows): boolean {
    return this.hasTables() && exec(`SELECT 1 AS x FROM ${COLD_IDS} WHERE h = ? LIMIT 1`, idHash(id)).length > 0;
  }
  /** How often archived documents name the file `id`. */
  refs(id: string): number {
    return this.hasTables() ? Number(this.rows(`SELECT sum(n) AS n FROM ${COLD_REFS} WHERE id = ?`, id)[0]?.n ?? 0) : 0;
  }

  /** The file with this number, unless nothing is read from it any more. */
  file(id: number): ColdFile | undefined {
    return this.readable().find((f) => f.id === id);
  }
  /** What the archive has, by the table at the top of its groups, and the groups that are held in the shard. */
  status(now: number): ColdStatus {
    const tables = new Map<string, ColdTableStatus>();
    for (const f of this.readable()) {
      const t = tables.get(f.table) ?? { table: f.table, files: 0, documents: 0, bytes: 0, by: f.by, from: null, to: null };
      tables.set(f.table, t);
      t.files++;
      t.documents += f.upto - f.back;
      t.bytes += f.bytes;
      t.from = t.from === null ? f.lo : Math.min(t.from, f.lo!);
      t.to = t.to === null ? f.hi : Math.max(t.to, f.hi!);
    }
    const gone = this.files("gone");
    const held = { restored: 0, tooLarge: 0 };
    if (this.hasTables()) for (const r of this.rows(`SELECT why, count(*) AS n FROM ${COLD_HELD} WHERE until > ? GROUP BY why`, now)) held[r.why === "size" ? "tooLarge" : "restored"] = Number(r.n);
    return { tables: [...tables.values()], held, deleting: { files: gone.length, bytes: gone.reduce((n, f) => n + f.bytes, 0) } };
  }
  /**
   * What is wrong with a file whose lines R2 gave back, `ids` in their order; undefined: nothing. The lines that count have to be as many as
   * the shard says, and no row may be in the shard too.
   */
  wrong(file: ColdFile, lines: ReadonlyArray<{ table: string; id: string }>): string | undefined {
    if (lines.length !== file.rows) return `it has ${lines.length} documents, not ${file.rows}`;
    const mine = lines.slice(0, file.upto);
    const there = this.counted(file, mine.map((x) => x.id), this.rows);
    const those = mine.filter((x) => there(x.id));
    if (those.length !== file.upto - file.back) return `${those.length} of its documents count, not ${file.upto - file.back}`;
    const twice = those.find((x) => this.d.has(x.table, x.id));
    return twice && `${twice.id} is in the shard too`;
  }

  // ---------------------------------------------------------------------------------------------- what is old

  private held(now: number): Map<string, number> {
    if (!this.hasTables()) return new Map();
    return new Map(this.rows(`SELECT id, until FROM ${COLD_HELD} WHERE until > ?`, now).map((r) => [String(r.id), Number(r.until)]));
  }

  /** Whether the groups of `top` can be read whole: each index that finds them is built. */
  ready(top: string): boolean {
    this.d.ensureMigrated();
    const staged = (table: string): boolean => (this.below.get(table) ?? []).some((c) => this.d.isStaged(c.child, c.index) || staged(c.child));
    const index = this.d.rules.get(top)?.spec.index;
    return (index === undefined || !this.d.isStaged(top, index)) && !staged(top);
  }

  /** When the first row of the table is old enough, and which one it is; null: none will be, as things are. */
  next(rule: RetainRule, now: number): { at: number; id: string } | null {
    if (!this.ready(rule.table)) return null;
    const { lo, hiAll } = rule.keys(now);
    const held = this.held(now);
    let first: { at: number; id: string } | null = null;
    for (const [id, until] of held) if (!first || until < first.at) first = { at: until, id };
    for (const { id, load } of this.scan(rule.table, rule.spec.index, lo, hiAll, held.size ? SCAN.rows : 1)) {
      if (held.has(id)) continue;
      const at = rule.at(load().doc)!;
      return !first || at < first.at ? { at, id } : first;
    }
    return first;
  }

  /** The rows of a range, one after the other. No statement gives more than `SCAN` allows, but for one large row by itself, on `load`. */
  private *scan(table: string, index: string, lo: Uint8Array, hi: Uint8Array, limit = SCAN.rows): Generator<{ id: string; key: Uint8Array; load: () => GroupRow }> {
    const t = this.d.table(table);
    const large = t.layout.dataColumns.filter((c) => c === "_json" || ["text", "bytes", "json"].includes(t.layout.column(c)?.spec.cls ?? ""));
    const filter: PushedFilter | undefined = large.length ? { sql: `${sum(large.map((c) => `coalesce(octet_length(${q(c)}), 0)`))} <= ?`, params: [SCAN.bytes], hide: true } : undefined;
    for (let from = lo; ; ) {
      const page = sqlScan(this.rows, t, index, from, hi, true, limit, "row", { filter });
      for (const r of page) {
        const id = String(r.row!._id);
        yield { id, key: r.key, load: () => (r.match === false ? this.d.row(table, id)! : { table, row: r.row!, doc: r.doc }) };
      }
      if (page.length < limit) return;
      from = keySuccessor(page.at(-1)!.key);
    }
  }

  /** The row `top` and every row below it, parents first, with their lines; null: too much for one group, found without reading on. */
  private group(top: GroupRow): { rows: GroupRow[]; lines: string[]; chars: number } | null {
    const out: GroupRow[] = [];
    const lines: string[] = [];
    let chars = 0;
    /** Whether there was room for it. */
    const add = (r: GroupRow): boolean => {
      const line = lineOf(r.table, r.doc);
      if (out.length === COLD_LIMITS.rows || (chars += line.length + 1) > COLD_LIMITS.group) return false;
      out.push(r);
      lines.push(line);
      return true;
    };
    if (!add(top)) return null;
    // (`out` grows as it is walked, so a row's children come after all rows of its level: parents first all the same.)
    for (let i = 0; i < out.length; i++) {
      for (const c of this.below.get(out[i]!.table) ?? []) {
        const { lo, hi } = rangeFor([out[i]!.doc._id]);
        for (const r of this.scan(c.child, c.index, lo, hi)) if (!add(r.load())) return null;
      }
    }
    return { rows: out, lines, chars };
  }

  /**
   * The next groups that are old enough at `until`, in the order of `by`: until they have `rows` documents, or `chars` characters. One
   * that is too large is passed over and said to `tooBig`. Reads only, so the caller may stop between two pages: such rows cannot change.
   */
  read(rule: RetainRule, until: number, cursor: Uint8Array | null, most: { rows: number; chars: number }, tooBig: (id: string) => void): ColdPage {
    this.d.ensureMigrated();
    const { lo, hiNow } = rule.keys(until);
    const held = this.held(until);
    const groups: ColdGroup[] = [];
    let rows = 0;
    let chars = 0;
    for (const r of this.scan(rule.table, rule.spec.index, cursor ?? lo, hiNow)) {
      if (held.has(r.id)) continue;
      const top = r.load();
      const all = this.group(top);
      if (all) {
        groups.push({ id: r.id, by: fieldOf(top.doc, rule.spec.by) as number, lines: all.lines });
        rows += all.lines.length;
        chars += all.chars;
      } else tooBig(r.id);
      if (!all || rows >= most.rows || chars >= most.chars) return { groups, cursor: keySuccessor(r.key) };
    }
    return { groups, cursor: null };
  }

  // ---------------------------------------------------------------------------------------------- moving, each in the caller's transaction

  /** Takes a name for a file, before R2 hears of it. */
  claim(rule: RetainRule, key: string, now: number): ColdFile {
    this.ensure();
    const { by, where } = rule.spec;
    // (`where` as the documents have it: what the file is compared with later, whatever the schema says then.)
    const spec = encodeJson({ by, ...(where ? { where: fromJSONValue(where) } : {}) });
    this.rows(`INSERT INTO ${COLD_FILES} (tbl, spec, key, state, shape, at) VALUES (?, ?, ?, 'writing', ?, ?)`, rule.table, spec, key, this.shapeId(rule.table), now);
    return this.files("writing").at(-1)!;
  }

  /** What the documents of the group of `top` are now, each written once: what a later schema is compared with (`archiveRefusals`). */
  private shapeId(top: string): number {
    const shape = encodeJsonStable(Object.fromEntries([...this.d.rules].filter(([, r]) => r.table === top).map(([table]) => [table, archivedShape(this.d.manifest.tables[table]!)])));
    const known = this.rows(`SELECT id FROM ${COLD_SHAPES} WHERE shape = ?`, shape)[0] ?? this.rows(`INSERT INTO ${COLD_SHAPES} (shape) VALUES (?) RETURNING id`, shape)[0]!;
    return Number(known.id);
  }

  /** R2 has the file, and gave it back as it was written. */
  written(file: ColdFile, groups: readonly ColdGroup[], { bytes, size }: { bytes: number; size: number }, now: number): void {
    this.known.delete(file.id);
    this.rows(`INSERT OR REPLACE INTO ${COLD_TIMES} (file, times) VALUES (?, ?)`, file.id, timesOf(groups));
    this.rows(`UPDATE ${COLD_FILES} SET state = 'moving', lo = ?, rows = ?, bytes = ?, size = ?, at = ? WHERE id = ? AND state = 'writing'`, groups[0]!.by, groups.reduce((n, g) => n + g.lines.length, 0), bytes, size, now, file.id);
  }

  /**
   * Takes the next groups of the file out of the shard. `digests`: of each document (`docDigest`), in the order of the lines. Stops at a
   * group that is not as its lines say, or not old enough any more: `ended`.
   */
  move(file: ColdFile, groups: readonly ColdGroup[], digests: readonly Uint8Array[], now: number): { changes: RowChange[]; moved: number; ended: boolean } {
    this.d.ensureMigrated();
    const rule = this.d.rules.get(file.table);
    const held = this.held(now);
    const out: GroupRow[] = [];
    const hash = new DocSetHash();
    let hi: number | null = null;
    let ended = false;
    // Two documents of two groups whose hashes are the same (1 in 10^10 files) go to two files: a group is restored without the other.
    const known = new Set<number>();
    const taken = (hs: readonly number[]) => hs.some((h) => known.has(h)) || this.rows(`SELECT 1 AS x FROM ${COLD_IDS} WHERE h IN (SELECT value FROM json_each(?)) AND file = ? LIMIT 1`, JSON.stringify(hs), file.id).length > 0;
    for (const g of groups) {
      const top = rule?.table === file.table && !held.has(g.id) ? this.d.row(file.table, g.id) : undefined;
      const all = top && rule!.old(top.doc, now) ? this.group(top) : null;
      const hashes = all?.rows.map((x) => idHash(x.doc._id)) ?? [];
      if (!all || all.lines.length !== g.lines.length || all.lines.some((l, i) => l !== g.lines[i]) || taken(hashes)) {
        ended = true;
        break;
      }
      for (const h of hashes) known.add(h);
      for (const x of all.rows) hash.addDigest(digests[out.push(x) - 1]!);
      hi = g.by;
    }
    if (!out.length) return { changes: [], moved: 0, ended };
    this.list = undefined;
    const refs = new Map<string, number>();
    for (const x of out) for (const id of refsOf(this.d.table(x.table).layout.document)(x.doc)) refs.set(id, (refs.get(id) ?? 0) + 1);
    const taking: Taking = { from: file.upto, out: {} };
    for (const x of out) (taking.out[x.table] ??= []).push(Number(x.row._rowid));
    // In this order, so that no row is in neither place if the transaction is saved halfway (`finishMove`): what leaves, what the file
    // gets for it, that its lines count, and only then the rows.
    this.rows(`UPDATE ${COLD_FILES} SET taking = ? WHERE id = ?`, JSON.stringify(taking), file.id);
    this.rows(`INSERT OR IGNORE INTO ${COLD_IDS} (h, file) SELECT value, ? FROM json_each(?)`, file.id, JSON.stringify(out.map((x) => idHash(x.doc._id))));
    for (const [id, n] of refs) this.rows(`INSERT INTO ${COLD_REFS} (id, file, at, n) VALUES (?, ?, ?, ?)`, id, file.id, file.upto, n);
    hash.merge({ count: 0, sum: file.sum });
    this.rows(`UPDATE ${COLD_FILES} SET upto = upto + ?, hi = ?, sum = ? WHERE id = ? AND upto = ?`, out.length, hi, hash.sum, file.id, file.upto);
    const changes = this.d.takeOut(out, now);
    this.rows(`UPDATE ${COLD_FILES} SET taking = NULL WHERE id = ?`, file.id);
    file.upto += out.length;
    file.hi = hi;
    file.sum = hash.sum;
    return { changes, moved: out.length, ended };
  }

  /**
   * Puts these groups of the file back into the shard, those that count, where they are held until `until`. Triggers do not run, and files
   * keep their references.
   */
  restore(file: ColdFile, groups: readonly ColdGroup[], until: number, now: number): { changes: RowChange[]; groups: number; rows: number; moved: number } {
    this.d.ensureMigrated();
    const lines = groups.map((g) => ({ id: g.id, lines: g.lines.map(readLine) }));
    const there = this.counted(file, groups.map((g) => g.id), this.rows);
    const back = lines.filter((g) => there(g.id));
    const rows = back.flatMap((g) => g.lines);
    if (!rows.length) return { changes: [], groups: 0, rows: 0, moved: 0 };
    // (A shape allows it: `archiveRefusals`.)
    const dropped = rows.find((x) => !Object.hasOwn(this.d.manifest.tables, x.table))?.table;
    if (dropped !== undefined) throw new EmberError("ValidationError", `the schema has no table ${dropped} any more: its old rows cannot be rows of the shard`);
    // (The note first, and gone last: saved halfway, all of it is undone, `undoReturn`.)
    this.uncount(file, rows);
    for (const g of back) this.hold(g.id, until, "restored");
    this.rows(`UPDATE ${COLD_FILES} SET back = back + ? WHERE id = ?`, rows.length, file.id);
    const { changes, moved } = this.d.putBack(rows, now);
    // Of a file that nothing counts in any more, nothing is read, and R2 loses it later. Another one is written again without them (`dirty`).
    this.rows(`UPDATE ${COLD_FILES} SET taking = NULL, at = iif(state = 'done', ?, at), state = iif(state = 'done' AND back = upto, 'gone', state) WHERE id = ?`, now, file.id);
    file.back += rows.length;
    return { changes, groups: back.length, rows: rows.length, moved };
  }

  /** The lines of these documents count no more, once the caller ends the note that this begins. Gives how often they named each stored file. */
  private uncount(file: ColdFile, rows: readonly ColdLine[]): Map<string, number> {
    this.list = undefined;
    const at = Math.min(0, Number(this.rows(`SELECT min(at) AS at FROM ${COLD_REFS} WHERE file = ?`, file.id)[0]?.at ?? 0)) - 1;
    const note: Returning = { back: file.back, at, in: {} };
    for (const { table, doc } of rows) (note.in[table] ??= []).push(doc._id);
    for (const [table, ids] of Object.entries(note.in)) {
      const came = movedOf(this.d.driver, table, ids);
      if (came.length) (note.came ??= {})[table] = came;
    }
    // (By the shape they left with: the schema may not have their table any more.)
    const shapes = JSON.parse(String(this.rows(`SELECT s.shape AS shape FROM ${COLD_FILES} AS f JOIN ${COLD_SHAPES} AS s ON s.id = f.shape WHERE f.id = ?`, file.id)[0]!.shape)) as Record<string, ArchivedShape>;
    const named = new Map(Object.keys(note.in).map((table) => [table, refsOf(shapes[table]!.document as ObjectShape)]));
    const refs = new Map<string, number>();
    for (const x of rows) for (const id of named.get(x.table)!(x.doc)) refs.set(id, (refs.get(id) ?? 0) + 1);
    this.rows(`UPDATE ${COLD_FILES} SET taking = ? WHERE id = ?`, JSON.stringify(note), file.id);
    for (const [id, n] of refs) this.rows(`INSERT INTO ${COLD_REFS} (id, file, at, n) VALUES (?, ?, ?, ?)`, id, file.id, at, -n);
    this.rows(`DELETE FROM ${COLD_IDS} WHERE h IN (SELECT value FROM json_each(?)) AND file = ?`, JSON.stringify(rows.map((x) => idHash(x.doc._id))), file.id);
    return refs;
  }

  // ---------------------------------------------------------------------------------------------- a file written again with fewer lines

  /** The files that have lines which count no more, since `before` or longer: of rows that came back, or that stayed when the file ended. */
  dirty(before: number): ColdFile[] {
    return this.readable().filter((f) => f.state === "done" && f.rows > f.upto - f.back && f.at <= before);
  }
  /** Of the groups of a file, in their order, those that count. */
  counting(file: ColdFile, groups: readonly ColdGroup[]): ColdGroup[] {
    const there = this.counted(file, groups.map((g) => g.id), this.rows);
    return groups.filter((g) => there(g.id));
  }
  /** Takes a name for what `file` is to be written as (`claim`). */
  claimAgain(file: ColdFile, key: string, now: number): ColdFile {
    const { id } = this.rows(`INSERT INTO ${COLD_FILES} (tbl, spec, key, state, shape, at) SELECT tbl, spec, ?, 'writing', shape, ? FROM ${COLD_FILES} WHERE id = ? RETURNING id`, key, now, file.id)[0]!;
    return this.files("writing").find((f) => f.id === Number(id))!;
  }
  /**
   * `file` is from now on what R2 has under the name of `to`: the groups `kept`, all that count but for those of `erased`, which are gone for
   * good. No document that stays has anything written for it. The name of before goes with `to`, and R2 loses it later. `to` null: nothing is kept.
   */
  rewritten(file: ColdFile, to: ColdFile | null, kept: readonly ColdGroup[], erased: readonly ColdGroup[], { bytes, size, sum }: { bytes: number; size: number; sum: string }, now: number): { changes: RowChange[]; rows: number } {
    this.d.ensureMigrated();
    const gone = erased.flatMap((g) => g.lines.map(readLine));
    const refs = gone.length ? this.uncount(file, gone) : new Map<string, number>();
    this.list = undefined;
    this.known.delete(file.id);
    const changes = gone.length ? this.d.erase(gone, refs, now) : [];
    if (!to) {
      this.rows(`UPDATE ${COLD_FILES} SET state = 'gone', back = upto, at = ?, taking = NULL WHERE id = ?`, now, file.id);
      return { changes, rows: gone.length };
    }
    const rows = kept.reduce((n, g) => n + g.lines.length, 0);
    const by = kept.map((g) => g.by);
    // In this order: saved halfway, each file that is read has its name, whose object nothing deletes (`forgotten`), and every value of `by` it has.
    this.rows(`UPDATE ${COLD_FILES} SET state = 'gone', key = ?, bytes = ?, at = ? WHERE id = ?`, file.key, file.bytes, now, to.id);
    this.rows(`UPDATE ${COLD_FILES} SET key = ?, lo = ?, hi = ?, rows = ?, upto = ?, back = 0, bytes = ?, size = ?, sum = ?, at = ?, taking = NULL WHERE id = ?`, to.key, by[0]!, by.at(-1)!, rows, rows, bytes, size, sum, now, file.id);
    this.rows(`UPDATE ${COLD_TIMES} SET times = ? WHERE file = ?`, timesOf(kept), file.id);
    return { changes, rows: gone.length };
  }

  /**
   * All that counts in a file is erased, though R2 does not have the file any more, or not as it was: the shard forgets the ids of its
   * documents, and what they named. Which documents they were is not known, so the caller has every subscriber start over.
   */
  drop(file: ColdFile, now: number): void {
    this.list = undefined;
    this.known.delete(file.id);
    this.rows(`UPDATE ${COLD_FILES} SET taking = ? WHERE id = ?`, JSON.stringify({ drop: now } satisfies Dropping), file.id);
    const refs = new Map(this.rows(`SELECT id, sum(n) AS n FROM ${COLD_REFS} WHERE file = ? GROUP BY id HAVING sum(n) > 0`, file.id).map((r) => [String(r.id), Number(r.n)]));
    dropFile(this.rows, file.id, now);
    this.d.erase([], refs, now);
  }

  /** Nothing more leaves by this file. */
  end(file: ColdFile, now: number): void {
    this.list = undefined;
    this.rows(`UPDATE ${COLD_FILES} SET state = CASE WHEN upto > back THEN 'done' ELSE 'gone' END, at = ? WHERE id = ?`, now, file.id);
  }
  /** The files that nothing is read from since `before` or longer. `keys`: the objects that may go. */
  forgotten(before: number, most: number): { ids: number[]; keys: string[] } {
    const files = this.files("gone").filter((f) => f.at <= before).slice(0, most);
    // (A file that is read has the name of one that is not only when half of `rewritten` was saved.)
    const read = new Set(files.length ? this.files("writing", "moving", "done").map((f) => f.key) : []);
    return { ids: files.map((f) => f.id), keys: files.map((f) => f.key).filter((key) => !read.has(key)) };
  }
  /** Of these objects in R2, those that the shard has no name of, as after a restore to a time before they were made. */
  nameless(keys: readonly string[]): string[] {
    const mine = new Set(this.files("writing", "moving", "done", "gone").map((f) => f.key));
    return keys.filter((key) => !mine.has(key));
  }
  /** The row goes too: its object was deleted. */
  forget(ids: readonly number[]): void {
    // (Its number may be another file's later. What it had of `_ember_cold_refs` adds up to nothing.)
    for (const id of ids) if (this.rows(`DELETE FROM ${COLD_FILES} WHERE state = 'gone' AND id = ? RETURNING id`, id).length) for (const t of [COLD_TIMES, COLD_REFS]) this.rows(`DELETE FROM ${t} WHERE file = ?`, id);
  }
  /** Whether an operator put the group back, or held it: it may be written until then. */
  free(root: string, now: number, exec: (sql: string, ...p: SqlValue[]) => SqlRow[]): boolean {
    return this.hasTables() && exec(`SELECT 1 AS x FROM ${COLD_HELD} WHERE id = ? AND why = 'restored' AND until > ?`, root, now).length > 0;
  }
  /** The group of a row that is old and still in the shard, or there again (and open for a correction, maybe): held until `until`, as one that comes back is. Gives its root; null: no such row. */
  holdHere(id: string, until: number, now: number): string | null {
    this.d.ensureMigrated();
    const table = this.d.tableOfId(id);
    const rule = table === undefined ? undefined : this.d.rules.get(table);
    const own = rule && this.d.row(table!, id)?.doc;
    if (!own) return null;
    let root: Doc | undefined = own;
    if (rule.table !== table) groupRoot(this.d.manifest, table!, own, (above, parent) => (root = typeof parent === "string" ? this.d.row(above, parent)?.doc : undefined));
    // (One that was held may be edited, and is not old while it is open. It is again when it closes.)
    if (!root || !(rule.old(root, now) || this.free(root._id, now, this.rows))) return null;
    this.hold(root._id, until, "restored");
    return root._id;
  }
  /** Until then the group stays in the shard. */
  hold(id: string, until: number, why: "size" | "restored"): void {
    this.ensure();
    this.rows(`INSERT INTO ${COLD_HELD} (id, until, why) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET until = excluded.until, why = excluded.why`, id, until, why);
  }
}
