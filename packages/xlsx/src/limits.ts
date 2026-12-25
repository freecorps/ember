// The limits that an app may change, each checked before the first row (docs/design/xlsx.md §5).

export interface XlsxLimits {
  /** The parts that are read, unpacked, together: 300 MiB. */
  unpackedBytes: number;
  /** Their tags, comments and entities (`&amp;`), together, and each text with a carriage return or half of an escaped pair: 18,000,000. */
  tags: number;
  /** The number formats that the file declares: 4,096 (Excel has about 250). */
  numberFormats: number;
  /** The files in the zip: 5,000. */
  parts: number;
  /** The rows with a value: 250,000. */
  rowsPerSheet: number;
  /** The place of the last cell with a value: 1,000. */
  columns: number;
  /** A row's texts in UTF-8, and 8 bytes for each cell: 2 MiB, as much as a document takes. */
  rowBytes: number;
  /** The bytes of all rows that are given, counted as `rowBytes` does: 1 GiB. One text can be the value of every cell. */
  totalRowBytes: number;
  /** The table of texts that the cells share, as it is held in memory: 64 MiB. */
  sharedStringsBytes: number;
}

export const DEFAULTS: XlsxLimits = { unpackedBytes: 300 << 20, tags: 18_000_000, numberFormats: 4_096, parts: 5_000, rowsPerSheet: 250_000, columns: 1_000, rowBytes: 2 << 20, totalRowBytes: 1 << 30, sharedStringsBytes: 64 << 20 };
