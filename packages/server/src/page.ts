// What a page is, for one query (query.ts) and for several read as one (merge.ts): cursors, options, read budget.

import { base64ToBytes, bytesToBase64 } from "@freecorps/ember-values";
import { EmberError } from "./errors.ts";
import type { Usage } from "./limits.ts";
import type { PaginationOptions } from "./query.ts";

/** `tag`: whose cursor it is ("k" a query's, "m" `mergeStreams`'): neither takes the other's. */
export const encodeCursor = (key: Uint8Array, tag = "k"): string => tag + bytesToBase64(key, true);
export function decodeCursor(c: string, tag = "k"): Uint8Array {
  // (No place is empty: one that were would mean the start in one direction, and the end in the other.)
  if (typeof c !== "string" || c[0] !== tag || c.length < 2) throw new EmberError("InvalidCursor", "Invalid pagination cursor");
  try {
    return base64ToBytes(c.slice(1));
  } catch {
    throw new EmberError("InvalidCursor", "Invalid pagination cursor");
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
