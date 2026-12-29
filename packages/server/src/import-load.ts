// The requests of an import's plan (`import/load`, docs/design/import-at-scale.md §3). Each has a number in its shard, and the shard
// writes it once: it keeps, for each plan, the last number and what it answered. So a request whose answer was lost can be sent again,
// or closed, and a copy that comes late writes nothing over what the app changed since. `Importer.load` does the writing.

import type { SqlDriver, SqlRow, SqlValue } from "./driver.ts";
import { EmberError } from "./errors.ts";
import type { ForeignIds } from "./foreignIds.ts";

/** `id` and `message` are cut to a length that the shard can keep (`cutInvalid`). */
export type ImportInvalid = { index: number; id: string | null; message: string };
/** A request of a plan. Its number is higher than that of every one before it in this shard. */
export type LoadTicket = { plan: string; number: number };
export type ImportLoad = LoadTicket & {
  foreignIds?: ForeignIds;
  /** Plans whose place this one takes: the shard refuses their requests from here on (`ImportReplaced`). */
  replaces?: readonly string[];
  tables: ReadonlyArray<{ table: string; docs: unknown[] }>;
  /** One invalid document refuses the whole request. */
  strict?: boolean;
};
export type ImportLoadTable = { table: string; written: number; invalid: ImportInvalid[] };
/**
 * `applied`: it was written, now or when it came first, with this answer. `closed`: it was not, and never will be. `late`: a request
 * with a higher number came before it, so this one is a copy; nothing was written, and its answer is not known any more.
 */
export type ImportLoadAnswer = { state: "applied"; tables: ImportLoadTable[] } | { state: "closed" } | { state: "late" };

/** Documents of one request: what is invalid among them has to fit in the row that keeps the answer. */
export const LOAD_MAX_DOCS = 1000;
const LOADS = `"_import_loads"`;
const LOADS_DDL = `CREATE TABLE IF NOT EXISTS ${LOADS} ("plan" TEXT NOT NULL PRIMARY KEY, "number" INTEGER NOT NULL, "answer" TEXT, "prepared" TEXT NOT NULL, "replaced" INTEGER NOT NULL, "at" INTEGER NOT NULL) STRICT, WITHOUT ROWID`;
/** Of a plan that sent nothing for so long no request is on its way. */
const KEPT_MS = 30 * 86_400_000;

const rows = (driver: SqlDriver, sql: string, ...p: SqlValue[]): SqlRow[] => driver.exec(sql, ...p).rows;

function checkTicket(t: LoadTicket): void {
  const plan = (x: unknown): boolean => typeof x === "string" && /^[\w-]{1,64}$/.test(x);
  const { replaces } = t as Partial<ImportLoad>;
  if (!plan(t.plan) || !Number.isSafeInteger(t.number) || t.number < 1) throw new EmberError("ValidationError", "import load: needs the id of a plan (letters, digits, - and _) and the request's number, from 1");
  if (replaces !== undefined && (!Array.isArray(replaces) || !replaces.every((x) => plan(x) && x !== t.plan))) throw new EmberError("ValidationError", "import load: `replaces` must be the ids of other plans");
}

export function checkLoad(o: ImportLoad): void {
  checkTicket(o);
  if (!Array.isArray(o.tables) || !o.tables.every((t) => t && typeof t.table === "string" && Array.isArray(t.docs))) throw new EmberError("ValidationError", "import load: `tables` must be [{ table, docs }]");
  const n = o.tables.reduce((sum, t) => sum + t.docs.length, 0);
  if (n > LOAD_MAX_DOCS) throw new EmberError("ValidationError", `import load: ${n} documents in one request (at most ${LOAD_MAX_DOCS})`);
}

const rowOf = (driver: SqlDriver, plan: string): SqlRow | undefined =>
  rows(driver, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_import_loads'`).length ? rows(driver, `SELECT * FROM ${LOADS} WHERE "plan" = ?`, plan)[0] : undefined;

const answerOf = (row: SqlRow, number: number): ImportLoadAnswer =>
  Number(row.number) > number ? { state: "late" } : row.answer === null ? { state: "closed" } : { state: "applied", tables: JSON.parse(String(row.answer)) as ImportLoadTable[] };

/** What the shard says to a request that it has had, or that it has closed; null: it is new, and has to be written. */
export function answeredLoad(driver: SqlDriver, t: LoadTicket): ImportLoadAnswer | null {
  checkTicket(t);
  const row = rowOf(driver, t.plan);
  if (row && Number(row.replaced)) throw new EmberError("ImportReplaced", `Another plan of this import has taken the place of ${t.plan} in this shard: nothing was written`, { plan: t.plan });
  return row && Number(row.number) >= t.number ? answerOf(row, t.number) : null;
}

/** The tables that this plan's requests have prepared. */
export function preparedBy(driver: SqlDriver, plan: string): string[] {
  const row = rowOf(driver, plan);
  return row ? (JSON.parse(String(row.prepared)) as string[]) : [];
}

function write(driver: SqlDriver, r: LoadTicket & { answer: string | null; prepared: readonly string[]; replaced: boolean }, now: number): void {
  driver.exec(LOADS_DDL);
  driver.exec(`DELETE FROM ${LOADS} WHERE "at" < ? AND "plan" <> ?`, now - KEPT_MS, r.plan);
  driver.exec(
    `INSERT INTO ${LOADS} ("plan", "number", "answer", "prepared", "replaced", "at") VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT ("plan") DO UPDATE SET "number" = excluded."number", "answer" = excluded."answer", "prepared" = excluded."prepared", "replaced" = excluded."replaced", "at" = excluded."at"`,
    r.plan, r.number, r.answer, JSON.stringify(r.prepared), r.replaced ? 1 : 0, now,
  );
}

/** In the transaction that wrote the request. */
export function loadApplied(driver: SqlDriver, o: ImportLoad, tables: ImportLoadTable[], prepared: readonly string[], now: number): ImportLoadAnswer {
  write(driver, { plan: o.plan, number: o.number, answer: JSON.stringify(tables), prepared, replaced: false }, now);
  for (const plan of o.replaces ?? []) {
    const row = rowOf(driver, plan);
    // (One that is not here may still have its first request on the way.)
    if (!row || !Number(row.replaced)) write(driver, { plan, number: Number(row?.number ?? 0), answer: (row?.answer as string | null | undefined) ?? null, prepared: [], replaced: true }, now);
  }
  return { state: "applied", tables };
}

/** Of a request without an answer: the answer, if the shard wrote it; if not, it never will from here on. */
export function closeLoad(driver: SqlDriver, t: LoadTicket, now: number): ImportLoadAnswer {
  checkTicket(t);
  const row = rowOf(driver, t.plan);
  if (row && Number(row.number) >= t.number) return answerOf(row, t.number);
  driver.transaction(() => write(driver, { plan: t.plan, number: t.number, answer: null, prepared: preparedBy(driver, t.plan), replaced: row !== undefined && Number(row.replaced) === 1 }, now));
  return { state: "closed" };
}

/** What the shard keeps of an invalid document: with `LOAD_MAX_DOCS` of them the answer stays below SQLite's 2 MB for a value. */
export const cutInvalid = (x: ImportInvalid): ImportInvalid => ({ index: x.index, id: x.id === null ? null : cut(x.id, 100), message: cut(x.message, 400) });
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
