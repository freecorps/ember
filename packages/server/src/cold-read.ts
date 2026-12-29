// How a query reads the old rows of its shard (`.retain()`, #222, docs/design/cold-tier.md §7.4). A query is synchronous, and a file of
// the archive is in R2: it is read from memory, and when it is not there the run ends with `ColdMiss`. Who runs the query (the runtime)
// gets the file and runs it again.
//
// Two rules keep an answer from being less than there is without a word: a miss cannot be caught (`ColdRun.miss`), and a line counts only
// if the shard says that its row is there (`_ember_cold_ids`), which is asked in the run's own transaction.

import { compareBytes, encodeKey, rangeFor } from "@freecorps/ember-values";
import { readLine, type ColdFile, type ColdStore } from "./cold.ts";
import { dbIndex, indexFields, indexKey } from "./ddl.ts";
import type { SqlRow, SqlValue } from "./driver.ts";
import { EmberError } from "./errors.ts";
import type { QueryEnv, ScannedRow, TableRuntime } from "./query.ts";
import type { Doc, FilterExpr } from "./types.ts";

export const COLD_READ = {
  /** Files that one run of a query opens, and their size in memory. One is opened whatever its size. */
  files: 8,
  bytes: 16_000_000,
  /** Files, when they all have rows at the place where a page starts: it cannot go on without them. Most are small then, of rows that were finished late. */
  tied: 64,
};

/** The run needs these files, which are not in memory: it is run again with them. Nothing that a handler does with it counts. */
export class ColdMiss extends EmberError {
  constructor(readonly files: readonly ColdFile[]) {
    super("Unavailable", "Old rows of this shard are being fetched from its archive (.retain()): try again");
  }
}

/** The lines of a file, in memory. Its documents are decoded where they are used: a handler gets its own. */
export class ColdContent {
  private readonly lines: string[] = [];
  private readonly rows: Array<{ table: string; id: string }> = [];
  private readonly at = new Map<string, number>();
  private readonly orders = new Map<string, Array<{ key: Uint8Array; at: number }>>();

  /** The next lines of the file: whoever has many gives them bit by bit. */
  add(lines: readonly string[]): this {
    for (const line of lines) {
      const { table, doc } = readLine(line);
      this.at.set(doc._id, this.lines.length);
      this.rows.push({ table, id: doc._id });
      this.lines.push(line);
    }
    return this;
  }
  /** Where the line of a document is; undefined: it has none. */
  find(id: string): number | undefined {
    return this.at.get(id);
  }
  id(at: number): string {
    return this.rows[at]!.id;
  }
  /** A new copy each time. */
  doc(at: number): Doc {
    return readLine(this.lines[at]!).doc;
  }
  size(at: number): number {
    return this.lines[at]!.length;
  }
  /** The rows of a table in the order of an index, as its keys are now. Made by the first read that needs it. */
  private order(t: TableRuntime, index: string): Array<{ key: Uint8Array; at: number }> {
    const fields = indexFields(t.manifest, index)!;
    const sparse = dbIndex(t.manifest, index).sparse === true;
    const name = JSON.stringify([t.name, sparse, fields]);
    let order = this.orders.get(name);
    if (!order) {
      order = [];
      for (let at = 0; at < this.lines.length; at++) {
        const key = this.rows[at]!.table === t.name ? indexKey(this.doc(at), fields, sparse) : null;
        if (key) order.push({ key, at });
      }
      order.sort((a, b) => compareBytes(a.key, b.key));
      this.orders.set(name, order);
    }
    return order;
  }
  /** The rows whose key is in `[lo, hi)`, in that order. */
  range(t: TableRuntime, index: string, lo: Uint8Array, hi: Uint8Array): Array<{ key: Uint8Array; at: number }> {
    const order = this.order(t, index);
    const from = (key: Uint8Array): number => {
      let [a, b] = [0, order.length];
      while (a < b) {
        const mid = (a + b) >>> 1;
        if (compareBytes(order[mid]!.key, key) < 0) a = mid + 1;
        else b = mid;
      }
      return a;
    };
    return order.slice(from(lo), from(hi));
  }
}

/** Where a query finds the files that are in memory. */
export type ColdReader = { file(file: ColdFile): ColdContent | undefined };

/** `cut`: the rows end at this key, for a page to go on after, though the range goes on. */
export type ColdRows = { rows: ScannedRow[]; cut?: Uint8Array };
export type ColdScan = (lo: Uint8Array, hi: Uint8Array, limit: number, filter?: FilterExpr) => ColdRows;

type Deps = {
  store: ColdStore;
  exec(sql: string, ...params: SqlValue[]): SqlRow[];
  /** Counts rows of the archive as documents read. */
  docs(n: number): void;
  scan: QueryEnv["scan"];
};
/** A file, and in the order of the read the key that no row of it in `[lo, hi)` is before; undefined: it has none there. */
type Segment = { file: ColdFile; first(lo: Uint8Array, hi: Uint8Array): Uint8Array | undefined };

const tooWide = (): EmberError =>
  new EmberError("ArchiveTooWide", `The query needs more than ${COLD_READ.files} files of old rows (.retain()), or of ${COLD_READ.tied} that have rows where the page starts, or more than ${COLD_READ.bytes} bytes of them: read less in one query`, { files: COLD_READ.files, bytes: COLD_READ.bytes });

/** The first of these values that is `past`, as all after it are. */
function nth(values: Float64Array, past: (x: number) => boolean): number | undefined {
  let [a, b] = [0, values.length];
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (past(values[mid]!)) b = mid;
    else a = mid + 1;
  }
  return values[a];
}
/** The last of them that is `before`, as all in front of it are. */
function last(values: Float64Array, before: (x: number) => boolean): number | undefined {
  let [a, b] = [0, values.length];
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (before(values[mid]!)) a = mid + 1;
    else b = mid;
  }
  return values[a - 1];
}

/** The row that a read is within: the value of the field of `.within()` among those that `eqs` gives. */
export function withinValue(t: TableRuntime, index: string, eqs: readonly unknown[]): string | undefined {
  const { within } = t.manifest;
  const value = within && eqs[indexFields(t.manifest, index)!.indexOf(within.field)];
  return typeof value === "string" ? value : undefined;
}

/** The archive as one run of a query sees it. */
export class ColdRun {
  /** Set when the run needs a file that is not in memory: its answer is none. */
  miss: ColdMiss | undefined;
  private readonly open = new Map<number, ColdContent>();
  private bytes = 0;

  constructor(private readonly reader: ColdReader) {}

  private fits(f: ColdFile, most: number): boolean {
    return this.open.has(f.id) || !this.open.size || (this.open.size < most && this.bytes + f.size <= COLD_READ.bytes);
  }
  /** The content of `files[0]`. The others are asked for with it when it has to be fetched. */
  private content(files: readonly ColdFile[], most = COLD_READ.files): ColdContent {
    const [f] = files as [ColdFile];
    if (!this.fits(f, most)) throw tooWide();
    let c = this.open.get(f.id);
    if (!c) {
      c = this.reader.file(f);
      if (!c) throw (this.miss = new ColdMiss(this.together(files, most).filter((x) => x === f || !this.reader.file(x))));
      this.open.set(f.id, c);
      this.bytes += f.size;
    }
    return c;
  }
  /** As many of these files, from the first on, as the run may open. */
  private together(files: readonly ColdFile[], most: number): readonly ColdFile[] {
    let [n, bytes] = [this.open.size, this.bytes];
    const end = files.findIndex((f, i) => i > 0 && (n + i >= most || bytes + files.slice(0, i + 1).reduce((s, x) => s + x.size, 0) > COLD_READ.bytes));
    return end < 0 ? files : files.slice(0, end);
  }

  /** The document of an archived id, and the size of its line; undefined: no line that counts has it. */
  document(d: Deps, id: string): { doc: Doc; size: number } | undefined {
    for (const f of d.store.filesOf(id, d.exec)) {
      const c = this.content([f]);
      const at = c.find(id);
      if (at !== undefined) return { doc: c.doc(at), size: c.size(at) };
    }
    return undefined;
  }

  /** A scan of the shard's rows with those of the files. `start`: `source`'s. */
  private merged(d: Deps, t: TableRuntime, index: string, asc: boolean, segments: readonly Segment[], start?: Uint8Array): ColdScan {
    return (lo, hi, limit, filter) => {
      const hot = d.scan(t, index, lo, hi, asc, limit, filter);
      const all = segments.flatMap(({ file, first }) => {
        const key = first(lo, hi);
        return key ? [{ file, first: key }] : [];
      });
      if (!all.length) return { rows: hot };
      all.sort((a, b) => (asc ? compareBytes(a.first, b.first) : compareBytes(b.first, a.first)));
      const order = (a: ScannedRow, b: ScannedRow) => (asc ? compareBytes(a.key, b.key) : compareBytes(b.key, a.key));
      const atStart = (first: Uint8Array) => start !== undefined && (asc ? compareBytes(first, start) <= 0 : compareBytes(first, start) >= 0);
      let rows = hot;
      let cut: Uint8Array | undefined;
      for (let i = 0; i < all.length; i++) {
        // Every row before the first one that this file can have is known.
        const { first } = all[i]!;
        const before = (r: ScannedRow) => (asc ? compareBytes(r.key, first) < 0 : compareBytes(r.key, first) >= 0);
        if (rows.length >= limit && before(rows[limit - 1]!)) break;
        const most = atStart(first) ? COLD_READ.tied : COLD_READ.files;
        if (!this.fits(all[i]!.file, most)) {
          // (A page that ended where it starts would never go on.)
          if (!start || atStart(first)) throw tooWide();
          rows = rows.filter(before);
          cut = first;
          break;
        }
        // (Twice as many each time, so that rows that are far apart do not take a run for each file.)
        const next = all.slice(i, i + Math.max(1, i)).filter((s) => atStart(s.first) === atStart(first)).map((s) => s.file);
        const found = this.rowsOf(d, next, most, t, index, lo, hi, asc, limit);
        if (found.length) rows = [...rows, ...found].sort(order).slice(0, limit);
      }
      d.docs(rows.reduce((n, r) => n + (r instanceof ColdRow ? 1 : 0), 0));
      return cut ? { rows, cut } : { rows };
    };
  }

  /** The first `limit` rows of `files[0]` in the range that count. */
  private rowsOf(d: Deps, files: readonly ColdFile[], most: number, t: TableRuntime, index: string, lo: Uint8Array, hi: Uint8Array, asc: boolean, limit: number): ColdRow[] {
    const [f] = files as [ColdFile];
    const c = this.content(files, most);
    const range = c.range(t, index, lo, hi);
    if (!asc) range.reverse();
    const out: ColdRow[] = [];
    for (let i = 0; i < range.length && out.length < limit; ) {
      const some = range.slice(i, (i += Math.min(limit - out.length, 1000))).map((r) => new ColdRow(r.key, c, r.at));
      const there = d.store.counted(f, some.map((r) => r.id), d.exec);
      out.push(...some.filter((r) => there(r.id)));
    }
    return out;
  }

  /**
   * How a query reads this range when the archive has a part in it; undefined: it has none. `start`: where the page starts, for a read of
   * `paginate`, which goes on into the files. Any read of the rows within an archived row does, by the field of `.within()`.
   */
  source(d: Deps, t: TableRuntime, index: string, eqs: readonly unknown[], asc: boolean, start?: Uint8Array): ColdScan | undefined {
    const fields = indexFields(t.manifest, index)!;
    const parent = withinValue(t, index, eqs);
    if (parent !== undefined) {
      const files = d.store.filesOf(parent, d.exec);
      if (!files.length) return undefined;
      return this.merged(d, t, index, asc, files.map((file) => ({ file, first: (lo, hi) => (asc ? lo : hi) })));
    }
    if (!start) return undefined;
    // (`by` may also be the last field with an `eq`.)
    const by = fields.slice(Math.max(0, eqs.length - 1), eqs.length + 1);
    const files = d.store.readable().filter((f) => f.table === t.name && by.includes(f.by) && Object.entries(f.where ?? {}).every(([k, x]) => {
      const at = fields.indexOf(k);
      return at < 0 || at >= eqs.length || compareBytes(encodeKey([eqs[at]]), encodeKey([x])) === 0;
    }));
    if (!files.length) return undefined;
    // The keys of a value of `by`. (SQLite gives no -0, whose key is before that of 0.)
    const below = (at: number) => rangeFor(eqs, { op: "gte", value: at || -0 }).lo;
    const above = (at: number) => rangeFor(eqs, undefined, { op: "lte", value: at || 0 }).hi;
    const segments = files.map((file): Segment => {
      const [from, to] = [file.lo!, file.hi!];
      const times = () => d.store.times(file, d.exec);
      if (file.by !== fields[eqs.length]) {
        const x = Number(eqs.at(-1));
        return { file, first: (lo, hi) => (from <= x && x <= to && times().some((at) => at === x) ? (asc ? lo : hi) : undefined) };
      }
      return {
        file,
        first: (lo, hi) => {
          // What it has at the end where the read begins, or else the first value past that.
          if (asc) {
            if (compareBytes(above(to), lo) <= 0) return undefined;
            const at = compareBytes(below(from), lo) >= 0 ? from : nth(times(), (x) => compareBytes(above(x), lo) > 0) ?? from;
            return compareBytes(below(at), hi) < 0 ? below(at) : undefined;
          }
          if (compareBytes(below(from), hi) >= 0) return undefined;
          const at = compareBytes(above(to), hi) <= 0 ? to : last(times(), (x) => compareBytes(below(x), hi) < 0) ?? to;
          return compareBytes(above(at), lo) > 0 ? above(at) : undefined;
        },
      };
    });
    return this.merged(d, t, index, asc, segments, start);
  }
}

/** A line as a row of a scan. */
class ColdRow implements ScannedRow {
  private decoded: Doc | undefined;
  constructor(readonly key: Uint8Array, private readonly content: ColdContent, private readonly at: number) {}
  get doc(): Doc {
    return (this.decoded ??= this.content.doc(this.at));
  }
  get id(): string {
    return this.content.id(this.at);
  }
  bytes(): number {
    return this.content.size(this.at);
  }
}
