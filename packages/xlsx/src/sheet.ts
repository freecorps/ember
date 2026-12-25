// A sheet's rows out of its XML. The same code makes the checking pass, which makes no value, and the one that delivers.
import { Buffer } from "node:buffer";
import { dateOf, isoDate, parseIso, Shows } from "./dates.ts";
import { invalid, tooLarge } from "./errors.ts";
import { append, Text, unescape, type Strings } from "./strings.ts";
import { own, Xml, type Attr, type Handler, type Budget } from "./xml.ts";
import type { SheetPart } from "./workbook.ts";
import type { Part } from "./zip.ts";

/** `null`: empty. An error is the one the cell shows (`#N/A`), or `NoValue`: a formula whose result the file does not have. */
export type XlsxCell = string | number | boolean | null | { error: string };
export interface XlsxRow {
  /** Its number, as the spreadsheet shows it. */
  row: number;
  /** From column A to the last one with a value. */
  cells: XlsxCell[];
}

export interface Book {
  readonly strings: Strings;
  readonly formats: readonly Shows[];
  readonly from1904: boolean;
  readonly dates: "text" | "number";
  readonly limits: { readonly rowsPerSheet: number; readonly columns: number; readonly rowBytes: number };
}

const MAX_ROW = 1_048_576;
/** One way to match each text: with `\d+\.?\d*` a run of digits has as many as it is long, and each is tried. */
const NUMBER = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/;

/** A cell as most programs write it: its attributes in this order, one value and no entity in it. */
const WHOLE = /<c r="([A-Z]{1,3}[0-9]{1,7})"(?: s="([0-9]{1,6})")?(?: t="([a-z]{1,3})")?><v>([^<&\r]{0,64})<\/v><\/c>/y;

export class SheetXml implements Handler {
  /** The rows with a value so far. */
  count = 0;
  /** A batch that is whole: the XML waits until it is taken. */
  ready: XlsxRow[] | undefined;
  readonly xml: Xml;
  private rows: XlsxRow[] = [];
  private bytes = 0;

  private data = false;
  private done = false;
  private row = 0;
  private inRow = false;
  /** Its cells are made: not in the checking pass, nor in a row that nobody asked for. */
  private make = false;
  private cells: XlsxCell[] = [];
  /** How many it has so far, made or not. */
  private filled = 0;
  private rowBytes = 0;

  private column = 0;
  /** The cell that is open: its type, what its format shows, and what it holds. */
  private type: string | undefined;
  private shows: Shows = Shows.Number;
  private inCell = false;
  private inValue = false;
  private value: string | undefined;
  private formula = false;
  private inline: Text | undefined;

  /** One of the two: `check` in the checking pass, `batch` in the one that delivers. */
  constructor(private readonly sheet: SheetPart & { readonly part: Part }, private readonly book: Book, private readonly check: { tags: Budget; total: Budget } | undefined, private readonly batch?: { rows: number; bytes: number; after: number }) {
    this.xml = new Xml(sheet.part.name, this, check?.tags);
  }

  take(): XlsxRow[] {
    const out = this.ready!;
    this.ready = undefined;
    return out;
  }
  /** What is left at the end. */
  rest(): XlsxRow[] {
    return this.rows;
  }

  open(name: string, attr: Attr): void {
    if (this.inCell) {
      if (this.inline) this.inline.open(name);
      else if (name === "v") {
        if (this.value !== undefined) throw this.bad("a cell has two values");
        this.value = "";
        this.inValue = true;
      } else if (name === "f") this.formula = true;
      else if (name === "is") this.inline = new Text();
    } else if (this.inRow) {
      if (name === "c") this.cell(attr("r"), attr("s"), attr("t"));
    } else if (this.data) {
      if (name === "row") this.start(attr);
    } else if (name === "sheetData") {
      if (this.done) throw this.bad("it has two sets of rows");
      this.data = this.done = true;
    }
  }

  close(name: string): void {
    if (this.inCell) {
      if (name === "v") this.inValue = false;
      else if (name === "c") this.finish();
      else this.inline?.close(name);
    } else if (this.inRow) {
      if (name === "row") this.end();
    } else if (name === "sheetData") this.data = false;
  }

  text(more: string): void {
    if (this.inValue) this.value = append(this.value!, more);
    else this.inline?.text(more);
  }

  private bad(reason: string) {
    return invalid(reason, this.sheet.part.name);
  }

  private start(attr: Attr): void {
    const r = attr("r");
    const row = r === undefined ? this.row + 1 : Number(r);
    if (!Number.isInteger(row) || row <= this.row || row > MAX_ROW) throw this.bad("its rows are not in order");
    this.row = row;
    this.inRow = true;
    this.cells = [];
    this.make = this.batch !== undefined && row > this.batch.after;
    this.column = this.rowBytes = this.filled = 0;
  }

  /** `BC17`: the column 55, in the row that is open. */
  private at(ref: string): number {
    let [i, column, row] = [0, 0, 0];
    for (let c: number; (c = ref.charCodeAt(i) & ~32) >= 65 && c <= 90 && i < 3; i++) column = column * 26 + c - 64;
    const digits = i;
    for (let c: number; (c = ref.charCodeAt(i)) >= 48 && c <= 57 && i < 11; i++) row = row * 10 + c - 48;
    return i === ref.length && digits && row === this.row ? column : 0;
  }

  whole(buf: string, at: number): number {
    if (!this.inRow || this.inCell) return 0;
    WHOLE.lastIndex = at;
    const m = WHOLE.exec(buf);
    if (!m) return 0;
    // (In the order of the calls above, so that a file with two faults gets the same error.)
    this.check?.tags.spend(1);
    this.cell(m[1], m[2], m[3]);
    this.check?.tags.spend(1);
    // Only these two are kept as they are.
    this.value = m[3] === "str" || m[3] === "e" ? own(m[4]!) : m[4];
    this.finish();
    this.value = undefined;
    return WHOLE.lastIndex;
  }

  private cell(ref: string | undefined, s: string | undefined, type: string | undefined): void {
    const column = ref === undefined ? this.column + 1 : this.at(ref);
    if (column <= this.column) throw this.bad("the cells of a row are not in order");
    this.column = column;
    this.type = type;
    this.shows = s === undefined ? Shows.Number : (this.book.formats[Number(s)] ?? Shows.Number);
    this.value = this.inline = undefined;
    this.formula = false;
    this.inCell = true;
  }

  private finish(): void {
    this.inCell = false;
    const { type, value } = this;
    if (value === undefined && !this.inline && !this.formula) return;
    const { strings } = this.book;
    let cell: XlsxCell;
    // As UTF-8, and 8 for what is not a text and for each cell that is empty.
    let size = 8;
    if (type === "inlineStr" || (this.inline && value === undefined)) {
      cell = unescape(this.inline?.value ?? value ?? "", this.check?.tags);
      size += Buffer.byteLength(cell);
    } else if (value === undefined || (value === "" && type !== "str")) {
      if (!this.formula) return;
      cell = { error: "NoValue" };
    } else if (type === undefined || type === "n") {
      cell = Number(value);
      if (!NUMBER.test(value) || !Number.isFinite(cell)) throw this.bad("a number is not one");
      if (this.shows !== Shows.Number && this.book.dates === "text" && this.make) cell = dateOf(cell, this.shows, this.book.from1904);
    } else if (type === "s") {
      const i = Number(value);
      if (!Number.isInteger(i) || i < 0 || i >= strings.count) throw this.bad("a cell names a text that is not there");
      size += strings.size(i);
      // Its size alone counts in the checking pass, which refuses too much of it before any of the texts is made.
      cell = this.make ? strings.get(i) : "";
    } else if (type === "str") {
      cell = unescape(value, this.check?.tags);
      size += Buffer.byteLength(cell);
    } else if (type === "b") {
      if (!/^(?:0|1|true|false)$/.test(value)) throw this.bad("a cell's true or false is neither");
      cell = value === "1" || value === "true";
    } else if (type === "e") {
      cell = { error: unescape(value, this.check?.tags) };
      size += Buffer.byteLength(cell.error);
    } else if (type === "d") {
      const date = parseIso(value);
      if (!date) throw this.bad("a date is not one");
      cell = this.make ? isoDate(date, this.shows, this.book.from1904, this.book.dates) : null;
    } else throw this.bad("a cell's type is unknown");

    const { limits } = this.book;
    if (this.column > limits.columns) throw tooLarge("columns", limits.columns, this.sheet.name);
    size += (this.column - 1 - this.filled) * 8;
    this.filled = this.column;
    this.rowBytes += size;
    if (this.rowBytes > limits.rowBytes) throw tooLarge("rowBytes", limits.rowBytes, this.sheet.name);
    this.check?.total.spend(size);
    if (!this.make) return;
    while (this.cells.length < this.column - 1) this.cells.push(null);
    this.cells.push(cell);
  }

  private end(): void {
    this.inRow = false;
    if (!this.filled) return;
    if (++this.count > this.book.limits.rowsPerSheet) throw tooLarge("rowsPerSheet", this.book.limits.rowsPerSheet, this.sheet.name);
    if (!this.batch || !this.make) return;
    if (this.rows.length && (this.rows.length >= this.batch.rows || this.bytes + this.rowBytes > this.batch.bytes)) {
      this.ready = this.rows;
      this.rows = [];
      this.bytes = 0;
      this.xml.paused = true;
    }
    this.rows.push({ row: this.row, cells: this.cells });
    this.bytes += this.rowBytes;
  }
}
