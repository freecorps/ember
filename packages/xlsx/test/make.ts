// Makes the files that the tests read: a zip, and the parts of a workbook in it. Runs in workerd too.
import { crc32, deflateRawSync } from "node:zlib";
import { read, type Held, type XlsxOptions, type XlsxSheetInfo } from "../src/read.ts";
import type { XlsxRow } from "../src/sheet.ts";
import type { XlsxSource } from "../src/zip.ts";

export interface Entry {
  name: string;
  data: string | Uint8Array;
  method?: number;
  /** What the index says instead of the truth. */
  says?: { size?: number; crc?: number; packed?: number; at?: number; flags?: number };
  /** Packed already. */
  raw?: Uint8Array;
}

const encoder = new TextEncoder();
export const bytes = (x: string | Uint8Array) => (typeof x === "string" ? encoder.encode(x) : x);
export function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function zip(entries: Entry[], o: { zip64?: boolean; comment?: string; count?: number; disk?: number } = {}): Uint8Array {
  const out: Uint8Array[] = [];
  const index: Uint8Array[] = [];
  let at = 0;
  for (const e of entries) {
    const data = bytes(e.data);
    const method = e.method ?? 8;
    const packed = e.raw ?? (method === 8 ? deflateRawSync(data) : data);
    const name = encoder.encode(e.name);
    const is = { size: data.length, crc: crc32(data), packed: packed.length, at, flags: 0x800, ...e.says };
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(6, is.flags, true);
    head.setUint16(8, method, true);
    head.setUint32(14, is.crc, true);
    head.setUint32(18, is.packed, true);
    head.setUint32(22, is.size, true);
    head.setUint16(26, name.length, true);
    out.push(new Uint8Array(head.buffer), name, packed);

    const extra = new DataView(new ArrayBuffer(o.zip64 ? 28 : 0));
    if (o.zip64) {
      extra.setUint16(0, 1, true);
      extra.setUint16(2, 24, true);
      [is.size, is.packed, is.at].forEach((n, i) => extra.setBigUint64(4 + i * 8, BigInt(n), true));
    }
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(8, is.flags, true);
    c.setUint16(10, method, true);
    c.setUint32(16, is.crc, true);
    c.setUint32(20, o.zip64 ? 0xffffffff : is.packed, true);
    c.setUint32(24, o.zip64 ? 0xffffffff : is.size, true);
    c.setUint16(28, name.length, true);
    c.setUint16(30, extra.byteLength, true);
    c.setUint32(42, o.zip64 ? 0xffffffff : is.at, true);
    index.push(new Uint8Array(c.buffer), name, new Uint8Array(extra.buffer));
    at += 30 + name.length + packed.length;
  }
  const list = join(index);
  const comment = encoder.encode(o.comment ?? "");
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(4, o.disk ?? 0, true);
  end.setUint16(10, o.zip64 ? 0xffff : (o.count ?? entries.length), true);
  end.setUint32(12, o.zip64 ? 0xffffffff : list.length, true);
  end.setUint32(16, o.zip64 ? 0xffffffff : at, true);
  end.setUint16(20, comment.length, true);
  const more: Uint8Array[] = [];
  if (o.zip64) {
    const r = new DataView(new ArrayBuffer(56));
    r.setUint32(0, 0x06064b50, true);
    r.setBigUint64(4, 44n, true);
    r.setBigUint64(24, BigInt(entries.length), true);
    r.setBigUint64(32, BigInt(entries.length), true);
    r.setBigUint64(40, BigInt(list.length), true);
    r.setBigUint64(48, BigInt(at), true);
    const l = new DataView(new ArrayBuffer(20));
    l.setUint32(0, 0x07064b50, true);
    l.setBigUint64(8, BigInt(at + list.length), true);
    more.push(new Uint8Array(r.buffer), new Uint8Array(l.buffer));
  }
  return join([...out, list, ...more, new Uint8Array(end.buffer), comment]);
}

export interface Book {
  /** The XML inside of `<sheetData>`, or a whole part. */
  sheets: Array<string | { name?: string; state?: string; rows?: string; xml?: string }>;
  /** The XML of each `<si>`. */
  strings?: string[];
  stringsXml?: string;
  /** The number format of each cell format: `s="0"` is the first. */
  formats?: Array<string | number>;
  stylesXml?: string;
  date1904?: boolean;
}
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rel = (id: string, kind: string, target: string) => `<Relationship Id="${id}" Type="${REL}/${kind}" Target="${target}"/>`;
const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

/** The parts of a workbook, in the order that Excel writes them: the sheets before the strings. */
export function parts(b: Book): Entry[] {
  const sheets = b.sheets.map((s) => (typeof s === "string" ? { rows: s } : s));
  const strings = b.stringsXml ?? (b.strings ? `<sst xmlns="x">${b.strings.map((s) => `<si>${s}</si>`).join("")}</sst>` : undefined);
  const styles =
    b.stylesXml ??
    (b.formats
      ? `<styleSheet><numFmts>${b.formats.map((f, i) => (typeof f === "string" ? `<numFmt numFmtId="${200 + i}" formatCode="${esc(f)}"/>` : "")).join("")}</numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>${b.formats.map((f, i) => `<xf numFmtId="${typeof f === "string" ? 200 + i : f}"/>`).join("")}</cellXfs></styleSheet>`
      : undefined);
  return [
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "_rels/.rels", data: `<Relationships>${rel("rId1", "officeDocument", "xl/workbook.xml")}</Relationships>` },
    {
      name: "xl/workbook.xml",
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns:r="${REL}">${b.date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name ?? `S${i + 1}`)}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ""} r:id="s${i + 1}"/>`).join("")}</sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships>${sheets.map((_, i) => rel(`s${i + 1}`, "worksheet", `worksheets/sheet${i + 1}.xml`)).join("")}${strings === undefined ? "" : rel("strings", "sharedStrings", "sharedStrings.xml")}${styles === undefined ? "" : rel("styles", "styles", "styles.xml")}</Relationships>`,
    },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: s.xml ?? `<worksheet><sheetData>${s.rows}</sheetData></worksheet>` })),
    ...(styles === undefined ? [] : [{ name: "xl/styles.xml", data: styles }]),
    ...(strings === undefined ? [] : [{ name: "xl/sharedStrings.xml", data: strings }]),
  ];
}
export const book = (b: Book): Uint8Array => zip(parts(b));
/** `parts`, with some of them changed or (`null`) without them. */
export const changed = (b: Book, change: Record<string, Partial<Entry> | null>): Entry[] => parts(b).flatMap((e) => (e.name in change ? (change[e.name] ? [{ ...e, ...change[e.name] }] : []) : [e]));

/** Everything a file has. */
export async function all(source: XlsxSource | Uint8Array | Blob, options?: XlsxOptions, test?: { piece?: number; held?: (h: Held) => void }, batch = 500): Promise<Array<XlsxSheetInfo & { rowCount: number; rows: XlsxRow[] }>> {
  const out = [];
  for await (const s of read(source, options, test)) {
    const rows: XlsxRow[] = [];
    for await (const b of s.batches(batch)) rows.push(...b);
    out.push({ name: s.name, index: s.index, hidden: s.hidden, rowCount: s.rowCount, rows });
  }
  return out;
}
/** The rows of the first sheet. */
export const rows = async (b: Book, options?: XlsxOptions): Promise<XlsxRow[]> => (await all(book(b), options))[0]!.rows;
/** The cells of the one row `cells` (the XML of its `<c>`s). */
export const row = async (cells: string, b: Omit<Book, "sheets"> = {}, options?: XlsxOptions) => (await rows({ ...b, sheets: [`<row r="1">${cells}</row>`] }, options))[0]?.cells;
