// `mergeStreams([q1, q2], ["createdAt"])` (#240, contracts.md "Merged streams"): several index ranges read as one ordered
// list. The ranges share what comes after their `eq` fields (`orderBy`, `_creationTime`, `_id`), so the rest of each
// row's encoded key compares across them, and that rest of the last row is the whole cursor.

import { compareBytes, concatBytes, keySuccessor } from "@freecorps/ember-values";
import { EmberError } from "./errors.ts";
import { passes } from "./filter.ts";
import { readBytes } from "./limits.ts";
import { checkPage, pageBudget, Places, type PageBudget } from "./page.ts";
import { END_CURSOR, QueryImpl, type OrderedQuery, type PaginationOptions, type PaginationResult, type QueryStream, type ScannedRow } from "./query.ts";
import type { TableInfo } from "./schema.ts";
import type { Doc } from "./types.ts";

/** Several ordered queries read as one. As a query, it runs once. */
export interface MergedStream<D> {
  take(n: number): D[];
  collect(): D[];
  first(): D | null;
  /** The only document, or null; throws if there is more than one. */
  unique(): D | null;
  paginate(opts: PaginationOptions): PaginationResult<D>;
}

type DocsOf<Qs> = Qs extends ReadonlyArray<infer Q> ? (Q extends OrderedQuery<infer TI extends TableInfo> ? TI["document"] : never) : never;

/**
 * Reads ordered queries as one, in the order of `orderBy`:
 *
 *   mergeStreams([
 *     ctx.db.query("loans").withIndex("by_reader", (q) => q.eq("reader", id)).order("desc"),   // ["reader", "at"]
 *     ctx.db.query("fines").withIndex("by_reader", (q) => q.eq("reader", id)).order("desc"),
 *   ], ["at"]).paginate(paginationOpts)
 *
 * Each query is an index range, all in one direction. The fields of its index end with `orderBy`, and those before it have
 * an `eq`. `_creationTime` and `_id` break ties. A document that two of them have is returned once.
 */
export function mergeStreams<const Qs extends ReadonlyArray<Pick<OrderedQuery<TableInfo>, "collect">>>(streams: Qs, orderBy: readonly string[]): MergedStream<DocsOf<Qs>> {
  return new Merged(streams, orderBy) as unknown as MergedStream<DocsOf<Qs>>;
}

const SYSTEM = ["_creationTime", "_id"];
const min = (a: Uint8Array, b: Uint8Array) => (compareBytes(a, b) <= 0 ? a : b);
const max = (a: Uint8Array, b: Uint8Array) => (compareBytes(a, b) >= 0 ? a : b);

/** One range being read: what is left of it, and the rows read ahead. */
class Source {
  rows: ScannedRow[] = [];
  /** The next row in `rows`. */
  at = 0;
  lo: Uint8Array;
  hi: Uint8Array;
  /** Whether the range has nothing past `rows`. */
  ended = false;
  constructor(
    readonly s: QueryStream,
    after: Uint8Array | undefined,
    until: Uint8Array | undefined,
  ) {
    let { lo, hi } = s;
    if (after) s.asc ? (lo = max(lo, keySuccessor(concatBytes(s.prefix, after)))) : (hi = min(hi, concatBytes(s.prefix, after)));
    if (until) s.asc ? (hi = min(hi, keySuccessor(concatBytes(s.prefix, until)))) : (lo = max(lo, concatBytes(s.prefix, until)));
    this.lo = lo;
    this.hi = hi;
  }
  /** Reads up to `n` more rows, once those read are used. */
  fill(n: number): number {
    const { env, t, index, asc, filter } = this.s;
    const range = this.rest();
    this.rows = compareBytes(range.lo, range.hi) < 0 ? env.scan(t, index, range.lo, range.hi, asc, n, filter) : [];
    this.at = 0;
    this.ended = this.rows.length < n;
    if (env.profile) env.profile.scanned += this.rows.length;
    return this.rows.length;
  }
  private rest(): { lo: Uint8Array; hi: Uint8Array } {
    const last = this.rows.at(-1)?.key;
    return !last ? this : this.s.asc ? { lo: keySuccessor(last), hi: this.hi } : { lo: this.lo, hi: last };
  }
  /** The next row's place in the order. */
  place(): Uint8Array | undefined {
    const row = this.rows[this.at];
    return row && row.key.subarray(this.s.prefix.length);
  }
}

class Merged {
  private readonly streams: QueryStream[];
  /** (Not the streams: which ones there are may come from data, and a place is one in the order of them all.) */
  private readonly places: Places;
  private consumed = false;
  constructor(streams: ReadonlyArray<unknown>, orderBy: readonly string[]) {
    if (!Array.isArray(streams) || !streams.length || !Array.isArray(orderBy)) throw new EmberError("QueryError", 'mergeStreams takes a list of queries and the fields that order them: mergeStreams([q1, q2], ["createdAt"])');
    const fields = [...orderBy];
    while (fields.length && fields.at(-1) === SYSTEM[1]) fields.pop();
    while (fields.length && fields.at(-1) === SYSTEM[0]) fields.pop();
    const want = [...fields, ...SYSTEM];
    this.streams = streams.map((q, i) => {
      if (!(q instanceof QueryImpl)) throw new EmberError("QueryError", `mergeStreams: stream ${i} is not a query (ctx.db.query(...), before collect(), take() or paginate())`);
      const s = q.stream(want);
      if ("fields" in s) throw new EmberError("QueryError", `mergeStreams: stream ${i} (${q.name}) is ordered by [${s.fields.filter((f) => !SYSTEM.includes(f)).join(", ") || SYSTEM[0]}] after its eq() fields, not by [${fields.join(", ") || SYSTEM[0]}]`);
      return s;
    });
    const asc = this.streams[0]!.asc;
    const other = this.streams.findIndex((s) => s.asc !== asc);
    if (other > 0) throw new EmberError("QueryError", `mergeStreams: stream ${other} (${this.streams[other]!.t.name}.${this.streams[other]!.index}) is ordered ${asc ? "desc" : "asc"}, and stream 0 ${asc ? "asc" : "desc"}: give all the same .order()`);
    this.places = new Places("M", [want, asc ? "asc" : "desc"]);
  }

  take(n: number): Doc[] {
    if (!Number.isInteger(n) || n < 0) throw new EmberError("QueryError", "take(n) needs a non-negative integer");
    return this.run(n).docs;
  }
  collect(): Doc[] {
    const { docs } = this.run(Infinity);
    const p = this.streams[0]!.env.profile;
    if (p && docs.length > p.collectRows) p.collectRows = docs.length;
    return docs;
  }
  first(): Doc | null {
    return this.run(1).docs[0] ?? null;
  }
  unique(): Doc | null {
    const { docs } = this.run(2);
    if (docs.length > 1) throw new EmberError("QueryError", "unique() found more than one document in the merged streams");
    return docs[0] ?? null;
  }
  paginate(opts: PaginationOptions): PaginationResult<Doc> {
    checkPage(opts);
    if (opts.cursor === END_CURSOR) {
      this.consume();
      return { page: [], isDone: true, continueCursor: END_CURSOR };
    }
    const after = opts.cursor ? this.places.key(opts.cursor) : undefined;
    const end = opts.endCursor && opts.endCursor !== END_CURSOR ? this.places.key(opts.endCursor) : undefined;
    const budget = pageBudget(this.streams[0]!.env.usage, opts);
    const { docs, places, cut } = this.run(opts.endCursor ? Infinity : opts.numItems + 1, after, end, budget);
    const go = (page: Doc[], place: Uint8Array) => ({ page, isDone: false, continueCursor: this.places.cursor(place) });
    // (One past the page says whether there is more. An empty page cannot tell where it is: it starts over from its cursor.)
    if (!opts.endCursor && docs.length > opts.numItems) return opts.numItems ? go(docs.slice(0, opts.numItems), places[opts.numItems - 1]!) : { page: [], isDone: false, continueCursor: opts.cursor ?? "" };
    if (cut) return go(docs, cut);
    return { page: docs, isDone: !opts.endCursor || opts.endCursor === END_CURSOR, continueCursor: opts.endCursor ?? END_CURSOR };
  }

  private consume(): void {
    if (this.consumed) throw new EmberError("QueryError", "A query can only be run once");
    this.consumed = true;
  }

  /**
   * The next `want` documents of all the ranges, in order. Each range is recorded as read up to one place, that of the
   * last row the merge looked at: a row read ahead of it decided nothing.
   */
  private run(want: number, after?: Uint8Array, until?: Uint8Array, budget?: PageBudget): { docs: Doc[]; places: Uint8Array[]; cut?: Uint8Array } {
    this.consume();
    const sources = this.streams.map((s) => new Source(s, after, until));
    const { asc } = this.streams[0]!;
    const docs: Doc[] = [];
    const places: Uint8Array[] = [];
    /** The place of the last row looked at. */
    let last: Uint8Array | undefined;
    /**
     * The last place that no range has more of. (Where a filter dropped a row, another range may have the same document
     * and keep it: that place is not done before the next one is reached, and a page may not end there.)
     */
    let settled: Uint8Array | undefined;
    let cut: Uint8Array | undefined;
    let stopped = want === 0;
    let scanned = 0;
    const first = Math.min(want, 1024, Math.max(8, Math.ceil((2 * want) / sources.length)), Math.max(1, Math.floor((budget?.rows ?? Infinity) / sources.length)));
    while (!stopped) {
      let next: Source | undefined;
      for (const s of sources) {
        if (s.at >= s.rows.length && !s.ended) {
          // As many as a filter-less merge may still need, at most; a first batch shares them among the ranges.
          let n = s.rows.length ? Math.min(s.s.filter ? 128 : 1024, Math.max(8, want - docs.length)) : first;
          if (budget && budget.rows - scanned < n) {
            n = budget.rows - scanned;
            // `maximumRowsRead` reached: the page ends here. (Not before it has passed one place: it would never go on.)
            if (n < 1 && settled) {
              cut = settled;
              break;
            }
            n = Math.max(1, Math.floor(n));
          }
          scanned += s.fill(n);
        }
        const place = s.place();
        if (place && (!next || (asc ? compareBytes(place, next.place()!) < 0 : compareBytes(place, next.place()!) > 0))) next = s;
      }
      if (cut || !next) break;
      const row = next.rows[next.at]!;
      const place = next.place()!;
      const { env, filter } = next.s;
      next.at++;
      if (last && compareBytes(last, place) !== 0) settled = last;
      last = place;
      if (!(row.match ?? passes(filter, row.doc))) {
        if (env.profile) env.profile.filteredOut++;
        continue;
      }
      // (The place ends with the `_id`: this is the same document, from another range.)
      if (places.length && compareBytes(places.at(-1)!, place) === 0) continue;
      const bytes = row.bytes?.() ?? 0;
      if (budget) {
        // (It ends after the last document it has, as a page of one query does.)
        if (bytes > budget.bytes && docs.length) {
          cut = places.at(-1)!;
          break;
        }
        budget.bytes -= bytes;
      }
      if (env.usage) readBytes(env.usage, bytes);
      docs.push(row.doc);
      places.push(place);
      settled = place;
      stopped = docs.length >= want;
    }
    const upTo = stopped || cut ? (cut ?? last) : undefined;
    for (const { s, lo, hi } of sources) {
      if (!s.env.readSet) continue;
      const key = upTo && concatBytes(s.prefix, upTo);
      const range = !key ? (want === 0 ? { lo, hi: lo } : { lo, hi }) : asc ? { lo, hi: min(hi, keySuccessor(key)) } : { lo: max(lo, key), hi };
      s.env.readSet.push({ table: s.t.name, index: s.index, ...range, kind: "db", ...(s.filter ? { filter: s.filter } : {}), ...(s.archive ? { archive: s.archive } : {}) });
    }
    return cut ? { docs, places, cut } : { docs, places };
  }
}
