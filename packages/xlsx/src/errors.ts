// The errors of a file that is not read. Their text and data say what is wrong and where, never what a cell holds.
import { defineErrors, v, type AppError } from "@freecorps/ember-server";
import { DEFAULTS } from "./limits.ts";

export const xlsxErrors = defineErrors({
  /** The file passes a limit (`XlsxLimits`, or one of the format's own). Nothing of it was delivered. */
  XlsxTooLarge: {
    data: v.object({ limit: v.string(), max: v.number(), sheet: v.optional(v.string()) }),
    status: 413,
    message: (d: { limit: string; max: number; sheet?: string }) => `The spreadsheet passes the limit ${d.limit} (${d.max})${d.sheet === undefined ? "" : ` in the sheet ${JSON.stringify(d.sheet)}`}.${Object.hasOwn(DEFAULTS, d.limit) ? ` The option limits.${d.limit} of readXlsx raises it.` : ""}`,
  },
  /** A file of another kind, or a feature of the format that is not read. */
  XlsxUnsupported: {
    data: v.object({ format: v.string() }),
    status: 415,
    message: (d: { format: string }) => `This spreadsheet cannot be read: ${d.format}. Save it as .xlsx, without a password.`,
  },
  /** Not a spreadsheet, or a damaged one. */
  XlsxInvalid: {
    data: v.object({ part: v.optional(v.string()), reason: v.string() }),
    status: 422,
    message: (d: { part?: string; reason: string }) => `The spreadsheet is damaged or is not one${d.part === undefined ? "" : ` (${d.part})`}: ${d.reason}.`,
  },
});

/** `max` of the limit `limit` is passed. */
export const tooLarge = (limit: string, max: number, sheet?: string): AppError => xlsxErrors.XlsxTooLarge({ limit, max, ...(sheet === undefined ? {} : { sheet }) });
export const unsupported = (format: string): AppError => xlsxErrors.XlsxUnsupported({ format });
/** `part`: a name out of the file, cut short. */
export const invalid = (reason: string, part?: string): AppError => xlsxErrors.XlsxInvalid({ reason, ...(part === undefined ? {} : { part: part.slice(0, 200) }) });
