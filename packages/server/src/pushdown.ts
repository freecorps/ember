// `.filter()` decided by SQLite (PR 3b): the comparisons of a filter that SQLite can answer exactly as `passes` does
// (filter.ts, the index value order) become one SQL expression evaluated on each scanned row. It gives 1 (the row
// passes), 0 (it does not) or NULL (not decided: the engine decodes the row and runs `passes`, as before).
//
// The scan itself does not change: the same statement over the same index range, the same LIMIT, the same rows read
// (and so the same `rowsRead`, `documentsRead`, read set and pagination). What changes is that a row SQLite rejects is
// never decoded nor evaluated in JS, and (in a query) its `_json` and text columns are not even handed to JS.
//
// What SQLite decides: `eq`/`neq`/`lt`/`lte`/`gt`/`gte` between a field and a literal, combined with `and`/`or`/`not`
// (three-valued: SQLite's AND/OR/NOT on 0/1/NULL is Kleene logic, so a definite answer is the one every evaluation
// of the undecided parts would give). The field must be `_id`, `_creationTime` or a top-level typed column of class
// text, real or boolean (layout.ts); the literal a primitive. Per row:
//   - `_json` may hold the field (its quoted name is in the text): NULL, whatever the column holds. The decoder reads
//     the field from `_json` first, and a row can have it there beside a column: a value the column cannot hold (NaN,
//     -0, ±Infinity: layout.ts `encodeJson`, column NULL), or a column added to a table whose old rows kept the field
//     in `_json` (migrate.ts `addColumn` moves nothing; a row written by an older `patchValues` may even have a
//     value in both);
//   - else the column is not NULL: it holds the value;
//   - else the field is `null` (nullable) or absent, compared in JS once, at build time;
//   - the literal has another type than the column: the type order decides, also once, in JS;
//   - same type: SQLite compares. Text with BINARY collation is UTF-8 byte order, which is the code point order of
//     `compareStrings`; literals with a lone surrogate or a NUL, and stored texts that may hold one (WTF8), are left
//     to JS. Numbers: only finite literals other
//     than -0 (columns never hold NaN, -0 or ±Infinity: those go to `_json`). Booleans: 0 / 1.
// Anything else in the expression is NULL (left to JS). An expression with no decided part, a malformed one, one
// with a non-primitive literal or a non-string field path (whose JS evaluation could throw), or one over the size
// budget (`MAX_PUSHED_NODES`, `MAX_PUSHED_SQL`) is not pushed at all.
//
// Cost: the expression runs in C on rows SQLite reads anyway, a fraction of decoding them in JS (scripts/bench-hot-path.ts).

import { compareValues } from "@freecorps/ember-values";
import { lit, q, type SqlValue } from "./driver.ts";
import type { Layout } from "./layout.ts";
import type { FilterExpr } from "./types.ts";

/** The SQL of a pushed filter (1 / 0 / NULL per row) and its bound values, in the order of their `?`. */
export type PushedFilter = {
  sql: string;
  params: SqlValue[];
  /** The rows it rejects come without their large columns in a scan with `_rowid` too, and not only in a query's (`_id` stays). */
  hide?: true;
};

type Cmp = "eq" | "neq" | "lt" | "lte" | "gt" | "gte";
const CMP = new Set<string>(["eq", "neq", "lt", "lte", "gt", "gte"]);
const SQL_OP: Record<Cmp, string> = { eq: "=", neq: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" };
/** `l op r` is `r flip(op) l` (compareValues is antisymmetric). */
const FLIP: Record<Cmp, Cmp> = { eq: "eq", neq: "neq", lt: "gt", lte: "gte", gt: "lt", gte: "lte" };
const TEST: Record<Cmp, (c: number) => boolean> = {
  eq: (c) => c === 0,
  neq: (c) => c !== 0,
  lt: (c) => c < 0,
  lte: (c) => c <= 0,
  gt: (c) => c > 0,
  gte: (c) => c >= 0,
};

/** A field SQLite can read: its column, the JS type of a non-NULL value (and one such value), what NULL means. */
type FieldInfo = { column: string; type: "string" | "number" | "boolean"; sample: unknown; nullValue: unknown; notNull: boolean };

/** Field names that need no escaping in an SQL identifier, a string literal or a JSON key (`"name"`). */
const PLAIN_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

function fieldInfo(layout: Layout, path: string): FieldInfo | undefined {
  if (path === "_id") return { column: "_id", type: "string", sample: "", nullValue: undefined, notNull: true };
  if (path === "_creationTime") return { column: "_creationTime", type: "number", sample: 0, nullValue: undefined, notNull: true };
  if (!PLAIN_NAME.test(path)) return undefined;
  const c = layout.column(path);
  if (!c) return undefined;
  const nullValue = c.spec.nullable ? null : undefined;
  switch (c.spec.cls) {
    case "text":
      return { column: path, type: "string", sample: "", nullValue, notNull: false };
    case "real":
      return { column: path, type: "number", sample: 0, nullValue, notNull: false };
    case "boolean":
      return { column: path, type: "boolean", sample: false, nullValue, notNull: false };
    default:
      return undefined;
  }
}

/**
 * A stored text that may not be the UTF-8 of the string read back: DO SQLite stores a lone surrogate as its WTF-8
 * bytes (ED A0..BF xx) and reads them back as U+FFFD each, so SQLite would compare other bytes than the document's
 * string. Such a row is left to JS: any ED byte (valid UTF-8 has it only for U+D000..U+D7FF, which just fall back).
 */
const WTF8 = (col: string): string => `instr(CAST(${col} AS BLOB), X'ED') > 0`;

/** A string SQLite binds and compares as JS does: no lone surrogate (bound as other bytes), no NUL. */
function plainString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

const isPrimitive = (x: unknown): boolean => x === null || x === undefined || typeof x === "string" || typeof x === "number" || typeof x === "boolean" || typeof x === "bigint";

/**
 * Whether JS evaluates `e` without throwing and without touching anything but plain data: every node well formed (as
 * `compileExpr` reads it), every field path a string, every literal a primitive or bytes. Only then may SQLite answer
 * for some rows without JS running the expression.
 */
function safe(e: FilterExpr, budget: { nodes: number }, depth = 0): boolean {
  if (depth > 64 || typeof e !== "object" || e === null) return false;
  if ("field" in e) return typeof e.field === "string";
  if ("literal" in e) return isPrimitive(e.literal) || e.literal instanceof Uint8Array;
  if (--budget.nodes < 0) return false;
  const { op, args } = e as { op?: unknown; args?: unknown };
  if (!Array.isArray(args) || !args.every((a) => typeof a === "object" && a !== null)) return false;
  if (op === "and" || op === "or") return args.every((a) => safe(a as FilterExpr, budget, depth + 1));
  if (op === "not") return args.length >= 1 && safe(args[0] as FilterExpr, budget, depth + 1);
  if (typeof op === "string" && CMP.has(op)) return args.length >= 2 && safe(args[0] as FilterExpr, budget, depth + 1) && safe(args[1] as FilterExpr, budget, depth + 1);
  return false;
}

/**
 * The largest filter pushed: operator nodes (`and`/`or`/`not`/comparisons) and characters of its SQL. A flat `or` of
 * n terms is an SQLite expression tree n deep (SQLite refuses more than 1000), and DO SQLite refuses a statement over
 * 100 KB: a bigger filter is evaluated in JS, as before, whatever its number of bound values.
 */
export const MAX_PUSHED_NODES = 256;
export const MAX_PUSHED_SQL = 32 * 1024;

class Builder {
  readonly params: SqlValue[] = [];
  decided = false;
  constructor(
    private readonly layout: Layout,
    private readonly text: boolean,
  ) {}

  expr(e: FilterExpr): string {
    if ("field" in e || "literal" in e) return "NULL";
    const args = e.args;
    switch (e.op) {
      case "and":
        return args.length ? `(${args.map((a) => this.expr(a)).join(" AND ")})` : this.constant(true);
      case "or":
        return args.length ? `(${args.map((a) => this.expr(a)).join(" OR ")})` : this.constant(false);
      case "not":
        return `(NOT ${this.expr(args[0]!)})`;
    }
    const op = e.op as Cmp;
    const [l, r] = args as [FilterExpr, FilterExpr];
    if ("field" in l && "literal" in r) return this.compare(l.field, op, r.literal);
    if ("literal" in l && "field" in r) return this.compare(r.field, FLIP[op], l.literal);
    return "NULL";
  }

  private constant(b: boolean): string {
    this.decided = true;
    return b ? "1" : "0";
  }

  /** `compareValues(doc[path], x) op 0`, per row. */
  private compare(path: string, op: Cmp, x: unknown): string {
    const f = fieldInfo(this.layout, path);
    if (!f) return "NULL";
    const test = TEST[op];
    const col = q(f.column);
    let present: string;
    // A stored text SQLite compares as JS compares the document's string (see WTF8).
    let text = false;
    if (typeof x !== f.type) present = test(compareValues(f.sample, x)) ? "1" : "0";
    else if (f.type === "string" && (!this.text || !plainString(x as string))) return "NULL";
    else if (f.type === "number" && !(Number.isFinite(x) && !Object.is(x, -0))) return "NULL";
    else {
      present = `${col} ${SQL_OP[op]} ?`;
      this.params.push(f.type === "boolean" ? (x ? 1 : 0) : (x as SqlValue));
      text = f.type === "string";
    }
    this.decided = true;
    // Equality with a literal without U+FFFD cannot be turned by WTF-8 bytes: neither side matches such a row.
    const wtf = text && ((op !== "eq" && op !== "neq") || (x as string).includes("\ufffd"));
    const exact = wtf ? `WHEN ${WTF8(col)} THEN NULL ` : "";
    if (f.notNull) return wtf ? `(CASE ${exact}ELSE ${present} END)` : `(${present})`;
    const absent = test(compareValues(f.nullValue, x)) ? "1" : "0";
    // `_json` first, as the decoder: a row that may hold the field there (its quoted name is in the text) is left to
    // JS, whatever its column holds. Else a non-NULL column is the value and a NULL one is `null` / absent.
    return `(CASE WHEN instr("_json", ${lit(`"${f.column}"`)}) > 0 THEN NULL WHEN ${col} IS NULL THEN ${absent} ${exact}ELSE ${present} END)`;
  }
}

/**
 * The SQL expression deciding `e` on a row of a table with `layout`, or undefined when nothing of it can be decided
 * there (the scan then runs as before, every row evaluated in JS). `text`: string comparisons may be pushed (not when
 * the driver reads TEXT back cut at a NUL: the document would differ from what SQLite compares; the type order and NULL
 * are still decided).
 */
export function pushFilter(layout: Layout, e: FilterExpr, text: boolean): PushedFilter | undefined {
  if (!safe(e, { nodes: MAX_PUSHED_NODES })) return undefined;
  if ("field" in e || "literal" in e) return undefined;
  const b = new Builder(layout, text);
  const sql = b.expr(e);
  return b.decided && sql.length <= MAX_PUSHED_SQL ? { sql, params: b.params } : undefined;
}
