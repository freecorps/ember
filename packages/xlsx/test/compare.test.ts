// The same rows as ExcelJS gives, for workbooks that it writes and for files of real programs, whatever the pieces the bytes come in.
import { readdirSync, readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import type { XlsxCell } from "../src/sheet.ts";
import { all, book, zip, parts } from "./make.ts";

/** A value of ExcelJS as one of ours. Its dates are in UTC; ours have no zone. */
function cellOf(c: ExcelJS.Cell): XlsxCell {
  let value: unknown = c.type === ExcelJS.ValueType.Merge ? null : c.value;
  if (value && typeof value === "object" && ("formula" in value || "sharedFormula" in value)) value = (value as { result?: unknown }).result ?? { error: "NoValue" };
  if (value && typeof value === "object" && "hyperlink" in value) value = (value as unknown as { text: unknown }).text;
  if (value && typeof value === "object" && "richText" in value) value = (value as ExcelJS.CellRichTextValue).richText.map((r) => r.text).join("");
  if (value instanceof Date) {
    const iso = new Date(Math.round(value.getTime() / 1000) * 1000).toISOString();
    return /[hs]/i.test(c.numFmt.replace(/\[[^\]]*\]/g, "")) || !iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 19) : iso.slice(0, 10);
  }
  return (value ?? null) as XlsxCell;
}
async function theirs(file: Uint8Array) {
  const w = new ExcelJS.Workbook();
  await w.xlsx.load(file as never);
  return w.worksheets.map((s) => {
    const rows: Array<{ row: number; cells: XlsxCell[] }> = [];
    s.eachRow((r, row) => {
      const cells: XlsxCell[] = [];
      r.eachCell((c, col) => {
        const value = cellOf(c);
        if (value === null) return;
        while (cells.length < col - 1) cells.push(null);
        cells.push(value);
      });
      if (cells.length) rows.push({ row, cells });
    });
    return { name: s.name, hidden: s.state !== "visible", rows };
  });
}
/** ExcelJS has no result for a formula whose own is `0`, `false` or an empty text: there ours is taken (test/cells.test.ts holds it). */
function withResults(theirs: Array<{ rows: Array<{ cells: XlsxCell[] }> }>, ours: typeof theirs) {
  theirs.forEach((s, i) => s.rows.forEach((r, j) => r.cells.forEach((c, k) => {
    const own = ours[i]?.rows[j]?.cells[k];
    if (c && typeof c === "object" && c.error === "NoValue" && (own === 0 || own === false || own === "")) r.cells[k] = own;
  })));
  return theirs;
}
const short = (sheets: Awaited<ReturnType<typeof all>>) => sheets.map(({ name, hidden, rows }) => ({ name, hidden, rows }));

let seed = 41;
const random = (n: number) => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) >> 8) % n;
const pick = <T>(xs: readonly T[]): T => xs[random(xs.length)]!;
const TEXTS = ["Synthetic", " both ", "a\nb", "<&>\"'", "é課😀", "x".repeat(300), "0012", "TRUE", "2026-12-25", "#N/A"];
const value = (): ExcelJS.CellValue =>
  pick<() => ExcelJS.CellValue>([
    () => null,
    () => pick(TEXTS),
    () => random(1_000_000) / 100,
    () => -random(1_000) * 1e-7,
    () => random(2) === 1,
    () => new Date(Date.UTC(1950 + random(120), random(12), 1 + random(28))),
    () => new Date(Date.UTC(1950 + random(120), random(12), 1 + random(28), random(24), random(60), random(60))),
    () => ({ error: pick(["#N/A", "#DIV/0!", "#REF!"]) }) as ExcelJS.CellErrorValue,
    () => ({ formula: "1+1", result: pick<number | string | boolean>([2, "text", true]) }) as ExcelJS.CellFormulaValue,
    () => ({ richText: [{ text: "ri" }, { font: { bold: true }, text: pick(TEXTS) }] }),
  ])();

async function workbook(): Promise<Uint8Array> {
  const w = new ExcelJS.Workbook();
  w.properties.date1904 = random(3) === 0;
  for (let i = 0; i <= random(3); i++) {
    const s = w.addWorksheet(`Sheet ${i}`, { state: pick(["visible", "visible", "hidden", "veryHidden"]) });
    for (let r = 0; r < random(40); r++) {
      const row = s.getRow(1 + r * (1 + random(3)));
      for (let c = 1; c <= random(12); c++) {
        const v = value();
        row.getCell(c).value = v;
        if (v instanceof Date) row.getCell(c).numFmt = v.getTime() % 86_400_000 ? pick(["yyyy-mm-dd hh:mm:ss", "d mmm yy h:mm AM/PM"]) : pick(["dd/mm/yyyy", "mmmm yyyy"]);
        else if (random(4) === 0) row.getCell(c).numFmt = pick(["0.00", '#,##0 "days"', "[Red]0"]);
      }
    }
  }
  return new Uint8Array(await w.xlsx.writeBuffer({ useSharedStrings: random(2) === 0 } as never));
}

it("random workbooks", async () => {
  for (let i = 0; i < 60; i++) {
    const file = await workbook();
    expect(short(await all(file)), `workbook ${i}`).toEqual(await theirs(file));
  }
});

const dir = new URL("./files/", import.meta.url);
const files = readdirSync(dir).filter((f) => /\.xls[xm]$/.test(f));
const file = (name: string) => new Uint8Array(readFileSync(new URL(name, dir)));

describe("files of real programs", () => {
  it.each(files)("%s", async (name) => {
    const ours = await all(file(name));
    expect(short(ours)).toEqual(withResults(await theirs(file(name)), ours));
    expect(ours).toMatchSnapshot();
  });
});

it("in pieces of 1 byte, of 7 and of all: the same rows", async () => {
  const wide = book({ sheets: [`<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t='inlineStr' ><is><t>é課😀&amp;&#x0A;</t></is></c><c r="C1" s="1"><v>46381.4375</v></c><!-- c --><c r="D1" t="str"><f>a&gt;b</f><v><![CDATA[<x>]]></v></c></row>`], strings: ["<t>é課😀 &lt;</t>"], formats: [0, 22] });
  for (const f of [wide, zip(parts({ sheets: ["<row><c><v>12345</v></c></row>"] }), { zip64: true }), await workbook(), ...files.filter((n) => file(n).length < 11_000).map(file)]) {
    const whole = await all(f);
    for (const piece of [1, 7, 4 << 20]) expect(await all(f, {}, { piece }, 3)).toEqual(whole);
  }
});
