// What a page is, for one query (query.ts) and for several read as one (merge.ts): cursors, options, read budget.

import { base64ToBytes, bytesToBase64, inKeyRange, type KeyRange } from "@freecorps/ember-values";
import { EmberError } from "./errors.ts";
import { stableHash } from "./hash.ts";
import type { Usage } from "./limits.ts";
import type { PaginationOptions } from "./query.ts";

/** A cursor of something else, or none: `usePaginatedQuery` starts its list over when it gets this. */
export const invalidCursor = (): EmberError =>
  new EmberError("InvalidCursor", "Invalid pagination cursor: it is not of this query, or the query reads another index, order or range since. Start again from the first page (`cursor: null`)");

const DIGEST = 6;
/**
 * The places of one ordered read. A cursor is a tag, a digest of what orders the read, and the place. `K` is a query's: the
 * digest has its table, its index's fields and its direction. `M` is `mergeStreams`': the fields that order it and the direction.
 * `k` and `m` are the same without a digest, from a runtime before #682: they are still taken.
 */
export class Places {
  private digest: string | undefined;
  constructor(
    private readonly tag: "K" | "M",
    private readonly by: readonly unknown[],
    /** Where every key of the read is (its `eq` values). A place outside of it is another range's. */
    private readonly within?: () => KeyRange,
  ) {}
  private mine(): string {
    if (this.digest !== undefined) return this.digest;
    const h = stableHash(JSON.stringify(this.by));
    return (this.digest = bytesToBase64(Uint8Array.of(h >>> 24, h >>> 16, h >>> 8, h), true));
  }
  cursor(key: Uint8Array): string {
    return this.tag + this.mine() + bytesToBase64(key, true);
  }
  key(c: string): Uint8Array {
    if (typeof c !== "string") throw invalidCursor();
    const old = c[0] === this.tag.toLowerCase();
    if (!old && (c[0] !== this.tag || c.slice(1, 1 + DIGEST) !== this.mine())) throw invalidCursor();
    let key: Uint8Array;
    try {
      key = base64ToBytes(c.slice(old ? 1 : 1 + DIGEST));
    } catch {
      throw invalidCursor();
    }
    // (No place is empty: one that were would mean the start in one direction, and the end in the other.)
    const r = this.within?.();
    if (!key.length || (r && !inKeyRange(key, r.lo, r.hi))) throw invalidCursor();
    return key;
  }
}

/** What a page may still read (`paginate`): bytes of the documents it keeps, index entries it examines. */
export type PageBudget = { bytes: number; rows: number };
/** Checks `paginate`'s options. */
export function checkPage(opts: PaginationOptions): void {
  if (!opts || !Number.isInteger(opts.numItems) || opts.numItems < 0) throw new EmberError("QueryError", "paginate() needs numItems >= 0");
  for (const k of ["maximumRowsRead", "maximumBytesRead"] as const) {
    const x = opts[k];
    if (x !== undefined && !(typeof x === "number" && x > 0)) throw new EmberError("QueryError", `paginate() needs ${k} > 0`);
  }
}
/** `paginate`'s budget; undefined when nothing bounds it (offline without the options). */
export function pageBudget(u: Usage | undefined, opts: PaginationOptions): PageBudget | undefined {
  const bytes = Math.min(opts.maximumBytesRead ?? Infinity, u ? u.limits.bytesRead - u.bytesRead : Infinity);
  const rows = opts.maximumRowsRead ?? Infinity;
  return bytes === Infinity && rows === Infinity ? undefined : { bytes, rows };
}
