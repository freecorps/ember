import type { Shows } from "./dates.ts";
import { invalid, tooLarge } from "./errors.ts";
import { DEFAULTS, type XlsxLimits } from "./limits.ts";
import { SheetXml, type Book, type XlsxRow } from "./sheet.ts";
import { Strings, stringsHandler } from "./strings.ts";
import { parse, readStyles, readWorkbook, type SheetPart } from "./workbook.ts";
import { Budget } from "./xml.ts";
import { ended, Zip, type Part, type XlsxSource } from "./zip.ts";

export interface XlsxOptions {
  limits?: Partial<XlsxLimits>;
  /** Which sheets are read. The others are not checked, and count for no limit. */
  sheets?: (sheet: XlsxSheetInfo) => boolean;
  /** `text` (default): `"2026-12-25"`, `"2026-12-25T10:30:00"`, `"10:30:00"`. `number`: as the file has them. */
  dates?: "text" | "number";
}

export interface XlsxSheetInfo {
  readonly name: string;
  /** Its place among the workbook's tabs, from 0. */
  readonly index: number;
  readonly hidden: boolean;
}

export interface XlsxBatchOptions {
  /** The most rows of a batch: 500. */
  rows?: number;
  /** The most bytes (as `rowBytes` counts them): 1 MiB. A row that is larger alone is a batch of its own. */
  bytes?: number;
  /** Only the rows after the one of this number, to go on where an earlier run ended. */
  after?: number;
}

export interface XlsxSheet extends XlsxSheetInfo {
  /** The rows with a value, all of them, whatever `after` says. */
  readonly rowCount: number;
  /** Its rows in order, without the empty ones, until the loop over the sheets goes on. */
  batches(options?: number | XlsxBatchOptions): AsyncIterable<XlsxRow[]>;
}

function whole(name: string, value: number, least: number): number {
  if (!Number.isInteger(value) || value < least) throw new TypeError(`readXlsx: ${name} is a whole number from ${least}`);
  return value;
}

/** What one loop holds. */
export interface Held {
  readonly zip: Zip;
  readonly strings: Strings;
}

/** `test`: the bytes go through in pieces of this size, and what the loop holds. */
export async function* read(source: XlsxSource | Uint8Array | Blob, options: XlsxOptions = {}, test: { piece?: number; held?: (h: Held) => void } = {}): AsyncGenerator<XlsxSheet, void, void> {
  const limits = { ...DEFAULTS };
  for (const [k, value] of Object.entries(options.limits ?? {})) {
    if (!Object.hasOwn(DEFAULTS, k)) throw new TypeError(`readXlsx: there is no limit ${k}`);
    if (value !== undefined) limits[k as keyof XlsxLimits] = whole(`limits.${k}`, value, 0);
  }
  const zip = await Zip.read(source, limits.parts, test.piece);
  const strings = new Strings(limits.sharedStringsBytes);
  test.held?.({ zip, strings });
  /** The sheet that the loop is at. */
  let turn = -1;
  try {
    let unpacked = 0;
    const take = (part: Part) => {
      unpacked += part.size;
      if (unpacked > limits.unpackedBytes) throw tooLarge("unpackedBytes", limits.unpackedBytes);
      return part;
    };
    const tags = new Budget("tags", limits.tags);
    const workbook = await readWorkbook(zip, take, tags, limits.parts);
    const info = ({ name, index, hidden }: SheetPart): XlsxSheetInfo => ({ name, index, hidden });
    const chosen = workbook.sheets.flatMap((s) => {
      if (!(options.sheets?.(info(s)) ?? true)) return [];
      if (!s.part) throw invalid(`its sheet ${JSON.stringify(s.name)} has no part of its own`, workbook.name);
      return [{ ...s, part: s.part }];
    });
    if (!chosen.length) return;
    for (const p of [...chosen.map((s) => s.part), workbook.strings, workbook.styles]) if (p) take(p);
    if (workbook.strings) await parse(zip, workbook.strings, stringsHandler(strings, workbook.strings.name, tags), tags);
    const formats: readonly Shows[] = workbook.styles ? await readStyles(zip, workbook.styles, tags, limits.numberFormats) : [];
    const book: Book = { strings, formats, from1904: workbook.from1904, dates: options.dates ?? "text", limits };

    // All of them, before the first row of any.
    const counts: number[] = [];
    const total = new Budget("totalRowBytes", limits.totalRowBytes);
    for (const s of chosen) {
      const check = new SheetXml(s, book, { tags, total });
      await parse(zip, s.part, check, tags, check.xml);
      counts.push(check.count);
    }

    for (const [i, s] of chosen.entries()) {
      turn = i;
      const open = () => {
        if (turn !== i) throw ended();
      };
      yield {
        ...info(s),
        rowCount: counts[i]!,
        async *batches(o = {}) {
          const { rows = 500, bytes = 1 << 20, after = 0 } = typeof o === "number" ? { rows: o } : o;
          const xml = new SheetXml(s, book, undefined, { rows: whole("rows", rows, 1), bytes: whole("bytes", bytes, 1), after: whole("after", after, 0) });
          open();
          for await (const b of zip.content(s.part)) {
            // The loop may have ended while these were read, and its strings with it.
            open();
            xml.xml.write(b);
            while (!xml.xml.run()) {
              yield xml.take();
              open();
            }
          }
          xml.xml.end();
          const rest = xml.rest();
          if (rest.length) yield rest;
        },
      };
      // Of one that its reader left in the middle.
      zip.release();
    }
  } finally {
    turn = -1;
    zip.close();
    strings.free();
  }
}
