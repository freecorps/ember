/**
 * `@freecorps/ember-xlsx`: reads an XLSX in an action, row by row, with every limit checked before the first one
 * (docs/design/xlsx.md).
 */
import { v } from "@freecorps/ember-server";
import { read, type XlsxOptions, type XlsxSheet } from "./read.ts";
import type { XlsxSource } from "./zip.ts";

export { xlsxErrors } from "./errors.ts";
export type { XlsxLimits } from "./limits.ts";
export type { XlsxBatchOptions, XlsxOptions, XlsxSheet, XlsxSheetInfo } from "./read.ts";
export type { XlsxCell, XlsxRow } from "./sheet.ts";
export type { XlsxSource } from "./zip.ts";

/** The validator of a row, for the mutation that takes them: `args: { rows: v.array(xlsxRow) }`. */
export const xlsxRow = v.object({
  row: v.number(),
  cells: v.array(v.union(v.string(), v.number(), v.boolean(), v.null(), v.object({ error: v.string() }))),
});

/**
 * The sheets of an XLSX, in order. `source`: what `ctx.storage.open(id)` answers, or the bytes.
 *
 * ```ts
 * for await (const sheet of readXlsx(source, { sheets: (s) => s.name === "Customers" })) {
 *   for await (const rows of sheet.batches(500)) await ctx.runMutation(internal.imports.apply, { rows });
 * }
 * ```
 */
export const readXlsx = (source: XlsxSource | Uint8Array | Blob, options?: XlsxOptions): AsyncIterable<XlsxSheet> => ({ [Symbol.asyncIterator]: () => read(source, options) });
