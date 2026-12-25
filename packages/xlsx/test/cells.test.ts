// What each kind of cell becomes, and which sheets, rows and batches there are (docs/design/xlsx.md §4).
import { describe, expect, it } from "vitest";
import { read } from "../src/read.ts";
import { all, book, changed, parts, row, rows, zip, type Entry } from "./make.ts";

describe("a cell", () => {
  it.each<[string, string, unknown[]]>([
    ["a number", `<c r="A1"><v>1.5</v></c><c r="B1" t="n"><v>-2E+3</v></c><c r="C1"><v> 7 </v></c>`, [1.5, -2000, 7]],
    ["a boolean", `<c r="A1" t="b"><v>1</v></c><c r="B1" t="b"><v>0</v></c><c r="C1" t="b"><v>true</v></c>`, [true, false, true]],
    ["an error", `<c r="A1" t="e"><v>#N/A</v></c><c r="B1" t="e"><f>1/0</f><v>#DIV/0!</v></c>`, [{ error: "#N/A" }, { error: "#DIV/0!" }]],
    ["a formula: its saved result", `<c r="A1"><f>1+1</f><v>2</v></c><c r="B1" t="str"><f>"a"&amp;"b"</f><v>ab</v></c><c r="C1" t="b"><f>TRUE</f><v>1</v></c><c r="D1" t="str"><f>""</f><v></v></c><c r="E1"><f>1-1</f><v>0</v></c>`, [2, "ab", true, "", 0]],
    ["a formula without one", `<c r="A1"><f>1+1</f></c><c r="B1"><f>1+1</f><v></v></c><c r="C1" t="str"><f t="shared" si="0"/></c><c r="D1"><f>1</f><v/></c>`, [{ error: "NoValue" }, { error: "NoValue" }, { error: "NoValue" }, { error: "NoValue" }]],
    ["an inline text", `<c r="A1" t="inlineStr"><is><t>a &amp; b</t></is></c><c r="B1" t="inlineStr"><is><r><t>ri</t></r><r><t>ch</t></r><rPh sb="0" eb="1"><t>no</t></rPh></is></c><c r="C1" t="inlineStr"><is><t/></is></c>`, ["a & b", "rich", ""]],
    ["the empty ones between, and none after the last", `<c r="B1" s="3"/><c r="D1"><v>4</v></c><c r="E1" s="3"/><c r="F1"><v></v></c>`, [null, null, null, 4]],
    ["one that does not say where it is", `<c><v>1</v></c><c r="C1"><v>3</v></c><c><v>4</v></c>`, [1, null, 3, 4]],
    ["past column Z", `<c r="AB1"><v>1</v></c>`, [...Array<null>(27).fill(null), 1]],
  ])("%s", async (_, cells, is) => {
    expect(await row(cells)).toEqual(is);
  });

  it("a shared text: plain, rich, with escapes, without the phonetic part, with its spaces", async () => {
    const strings = [`<t>plain</t>`, `<r><rPr><b/></rPr><t>ri</t></r><r><t xml:space="preserve"> ch</t></r>`, `<t>a_x000D_\nb_x005F_x000D_</t>`, `<t>課</t><rPh sb="0" eb="1"><t>カ</t></rPh><phoneticPr fontId="1"/>`, `<t> both </t>`, `<t/>`, ``, `<t>&#x1F600;&#10;&lt;</t>`, `<t><![CDATA[<&>]]>!</t>`, `<t>_xD83D__xDE00_ _xD83D_</t>`];
    const cells = strings.map((_, i) => `<c r="${String.fromCharCode(65 + i)}1" t="s"><v>${i}</v></c>`).join("");
    expect(await row(cells, { strings })).toEqual(["plain", "ri ch", "a\r\nb_x000D_", "課", " both ", "", "", "😀\n<", "<&>!", "😀 \uFFFD"]);
  });

  it.each([
    ["a number that is not one", `<c r="A1"><v>0x10</v></c>`],
    ["one too large", `<c r="A1"><v>1e999</v></c>`],
    ["a text that is not there", `<c r="A1" t="s"><v>1</v></c>`],
    ["a text of no number", `<c r="A1" t="s"><v>-1</v></c>`],
    ["a type that does not exist", `<c r="A1" t="x"><v>1</v></c>`],
    ["neither true nor false", `<c r="A1" t="b"><v>2</v></c>`],
    ["two values", `<c r="A1"><v>1</v><v>2</v></c>`],
    ["a place of another row", `<c r="A2"><v>1</v></c>`],
    ["a place that is none", `<c r="1A"><v>1</v></c>`],
    ["out of order", `<c r="B1"><v>1</v></c><c r="A1"><v>1</v></c>`],
    ["twice", `<c r="A1"><v>1</v></c><c r="A1"><v>1</v></c>`],
  ])("refused: %s", async (_, cells) => {
    await expect(row(cells, { strings: ["<t>a</t>"] })).rejects.toMatchObject({ code: "XlsxInvalid", status: 422, data: { part: "xl/worksheets/sheet1.xml" } });
  });

  it("in the order and the quotes of another program, and with a prefix", async () => {
    const xml = `<x:worksheet xmlns:x="m"><x:sheetData><x:row spans='1:2' r = '3'><x:c t='s' s="0" r='A3'><x:v>0</x:v></x:c><!-- a comment --><x:c r="B3"  ><x:f>1</x:f><x:v>4</x:v></x:c></x:row></x:sheetData></x:worksheet>`;
    expect(await rows({ sheets: [{ xml }], strings: ["<t>a</t>"] })).toEqual([{ row: 3, cells: ["a", 4] }]);
  });
});

describe("rows and batches", () => {
  const many = (n: number, cell = (i: number) => `<c r="A${i}"><v>${i}</v></c>`) => Array.from({ length: n }, (_, i) => `<row r="${i + 1}">${cell(i + 1)}</row>`).join("");
  const batches = async (sheet: string, o?: Parameters<Awaited<ReturnType<typeof first>>["batches"]>[0]) => {
    const out: number[][] = [];
    for await (const s of read(book({ sheets: [sheet] }))) for await (const b of s.batches(o)) out.push(b.map((r) => r.row));
    return out;
  };
  const first = async (b: Uint8Array) => {
    for await (const s of read(b)) return s;
    throw new Error("no sheet");
  };

  it("the empty ones are not there, and the others keep their numbers", async () => {
    const [s] = await all(book({ sheets: [`<row r="2"><c r="A2"><v>1</v></c></row><row r="3"/><row r="4" ht="20"><c r="A4" s="1"/></row><row><c><v>5</v></c></row><row r="1048576"><c r="A1048576"><v>9</v></c></row>`] }));
    expect([s!.rowCount, s!.rows]).toEqual([3, [{ row: 2, cells: [1] }, { row: 5, cells: [5] }, { row: 1_048_576, cells: [9] }]]);
  });

  it.each([["out of order", `<row r="2"/><row r="1"/>`], ["twice", `<row r="1"/><row r="1"/>`], ["past the last", `<row r="1048577"/>`], ["no number", `<row r="x"/>`]])("rows refused: %s", async (_, sheet) => {
    await expect(rows({ sheets: [sheet] })).rejects.toMatchObject({ code: "XlsxInvalid" });
  });

  it("a cell that is in no row is none, and there is one set of rows", async () => {
    expect(await rows({ sheets: [`<row r="1"><c r="A1"><v>1</v></c></row><c r="B1"><v>9</v></c><row r="2"><c r="A2"><v>2</v></c></row>`] })).toEqual([{ row: 1, cells: [1] }, { row: 2, cells: [2] }]);
    const xml = `<worksheet><c r="A1"><v>9</v></c><sheetData><row r="1"/></sheetData><row r="2"><c r="A2"><v>9</v></c></row></worksheet>`;
    expect(await rows({ sheets: [{ xml }] })).toEqual([]);
    await expect(rows({ sheets: [`</sheetData><sheetData>`] })).rejects.toMatchObject({ code: "XlsxInvalid", data: { reason: "it has two sets of rows" } });
  });

  it("texts of more than a block, some in two", async () => {
    const texts = Array.from({ length: 100 }, (_, i) => `${i} ${"é課x"[i % 3]!.repeat(32_000)}`);
    const got = await rows({ sheets: [texts.map((_, i) => `<row><c t="s"><v>${i}</v></c></row>`).join("")], strings: texts.map((t) => `<t>${t}</t>`) });
    expect(got.every((r, i) => r.cells[0] === texts[i]) && got.length).toBe(100);
  });

  it("a batch ends at its rows", async () => {
    expect(await batches(many(5), 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(await batches(many(4), { rows: 2 })).toEqual([[1, 2], [3, 4]]);
    expect(await batches(many(3), 1)).toEqual([[1], [2], [3]]);
    expect((await batches(many(501))).map((b) => b.length)).toEqual([500, 1]);
    expect(await batches("")).toEqual([]);
  });

  it("or at its bytes; a row that is larger alone is one of its own", async () => {
    const text = (n: number) => (i: number) => `<c r="A${i}" t="str"><v>${"x".repeat(i === 3 ? 300 : n)}</v></c>`;
    // 8 and the text.
    expect(await batches(many(6, text(12)), { bytes: 40 })).toEqual([[1, 2], [3], [4, 5], [6]]);
    expect(await batches(many(6, text(12)), { bytes: 40, rows: 1 })).toEqual([[1], [2], [3], [4], [5], [6]]);
  });

  it("only those after a row", async () => {
    expect(await batches(many(5), { rows: 2, after: 2 })).toEqual([[3, 4], [5]]);
    expect(await batches(many(5), { after: 5 })).toEqual([]);
  });

  it("what is not a number of rows is refused", async () => {
    for (const o of [0, 1.5, { rows: -1 }, { bytes: 0 }, { after: -1 }]) await expect(batches(many(1), o)).rejects.toThrow(/readXlsx: (?:rows|bytes|after) is a whole number/);
  });

  it("a sheet can be read twice, and not after its turn", async () => {
    let old: Awaited<ReturnType<typeof first>> | undefined;
    for await (const s of read(book({ sheets: [many(3), many(2)] }))) {
      for (let i = 0; i < 2; i++) {
        const got = [];
        for await (const b of s.batches(2)) got.push(...b);
        expect(got).toHaveLength(s.rowCount);
      }
      if (old) await expect(old.batches(1)[Symbol.asyncIterator]().next()).rejects.toThrow("until its loop goes on");
      old = s;
    }
    await expect(old!.batches(1)[Symbol.asyncIterator]().next()).rejects.toThrow("until its loop goes on");
  });
});

describe("the sheets", () => {
  const A = `<row><c><v>1</v></c></row>`;
  it("in order, hidden ones marked, those of charts left out", async () => {
    const b = { sheets: [{ name: "One & 1", rows: A }, { name: "Chart", xml: "<chartsheet/>" }, { rows: A, state: "hidden" }, { rows: A, state: "veryHidden" }] };
    const rels = parts(b).find((e) => e.name.endsWith("workbook.xml.rels"))!.data as string;
    const file = zip(changed(b, { "xl/_rels/workbook.xml.rels": { data: rels.replace(/(Id="s2" Type="[^"]*)worksheet/, "$1chartsheet") } }));
    expect((await all(file)).map(({ name, index, hidden }) => [name, index, hidden])).toEqual([["One & 1", 0, false], ["S3", 2, true], ["S4", 3, true]]);
  });

  it("one that is left out is not read, nor counted", async () => {
    const file = book({ sheets: [`<row r="1"><c r="A1" t="x"/>${"<c><v>1</v></c>".repeat(50)}</row>`, A] });
    const asked: unknown[] = [];
    const got = await all(file, { sheets: (s) => (asked.push(s), s.index === 1), limits: { columns: 1, unpackedBytes: 1_400 } });
    expect([got.map((s) => s.name), asked]).toEqual([["S2"], [{ name: "S1", index: 0, hidden: false }, { name: "S2", index: 1, hidden: false }]]);
    await expect(all(file, { limits: { unpackedBytes: 1_400 } })).rejects.toMatchObject({ code: "XlsxTooLarge" });
    expect(await all(file, { sheets: () => false })).toEqual([]);
  });

  it("wherever the relationships lead: from the root, by `..`, with an escape, in other letters", async () => {
    const b = { sheets: [A, A, A] };
    const moved: Record<string, string> = { "xl/worksheets/sheet1.xml": "other/a b.xml", "xl/worksheets/sheet3.xml": "XL/Worksheets/Sheet3.xml" };
    const rels = (parts(b).find((e) => e.name.endsWith("workbook.xml.rels"))!.data as string).replace("worksheets/sheet1.xml", "../other/a%20b.xml").replace('"worksheets/sheet2.xml', '"/xl/worksheets/sheet2.xml');
    const file = parts(b).map((e): Entry => ({ ...e, name: moved[e.name] ?? e.name, data: e.name.endsWith("workbook.xml.rels") ? rels : e.data }));
    expect((await all(zip(file))).map((s) => s.rows.length)).toEqual([1, 1, 1]);
  });

  const rels = (...targets: string[]) => ({ "xl/_rels/workbook.xml.rels": { data: `<Relationships>${targets.join("")}</Relationships>` } });
  const S1 = `<Relationship Id="s1" Type="x/worksheet" Target="worksheets/sheet1.xml"/>`;
  it.each<[string, Record<string, Partial<Entry> | null>, string[]]>([
    ["leads outside", rels(S1, `<Relationship Id="s2" Type="x/worksheet" Target="file:///etc/passwd" TargetMode="External"/>`), ["S2"]],
    ["leads nowhere", { "xl/worksheets/sheet1.xml": null }, ["S1"]],
    ["has no relationship", { "xl/_rels/workbook.xml.rels": null }, ["S1", "S2"]],
    ["is another's part", rels(S1, S1.replace("s1", "s2")), ["S2"]],
    ["names no relationship", { "xl/workbook.xml": { data: `<workbook><sheets><sheet name="S1" r:id=""/><sheet name="S2" r:id="s2"/></sheets></workbook>` } }, ["S1"]],
  ])("refused, if it is asked for: one that %s", async (_, change, bad) => {
    const file = zip(changed({ sheets: [A, A] }, change));
    await expect(all(file)).rejects.toMatchObject({ code: "XlsxInvalid" });
    for (const name of ["S1", "S2"]) {
      const got = all(file, { sheets: (s) => s.name === name });
      if (bad.includes(name)) await expect(got).rejects.toMatchObject({ code: "XlsxInvalid", data: { part: "xl/workbook.xml", reason: `its sheet "${name}" has no part of its own` } });
      else expect((await got).map((s) => [s.name, s.rows.length])).toEqual([[name, 1]]);
    }
  });

  it("tabs that have no part, such as those of macros: read without them, up to the limit `parts`", async () => {
    // One sheet and more of them than the file has parts.
    const list = (n: number) => zip(changed({ sheets: [A] }, { "xl/workbook.xml": { data: `<workbook><sheets><sheet name="S1" r:id="s1"/>${`<sheet name="Module" r:id=""/>`.repeat(n)}</sheets></workbook>` } }));
    const only = (n: number) => all(list(n), { sheets: (s) => s.name === "S1", limits: { parts: 20 } });
    for (const n of [5, 19]) expect((await only(n)).map((s) => [s.name, s.rows.length])).toEqual([["S1", 1]]);
    await expect(only(20)).rejects.toMatchObject({ code: "XlsxTooLarge", data: { limit: "parts", max: 20 } });
    const rels = (n: number) => zip(changed({ sheets: [A] }, { "xl/_rels/workbook.xml.rels": { data: `<Relationships>${Array.from({ length: n }, (_, i) => `<Relationship Id="s${i + 1}" Type="x/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>` } }));
    expect(await all(rels(20), { limits: { parts: 20 } })).toHaveLength(1);
    await expect(all(rels(21), { limits: { parts: 20 } })).rejects.toMatchObject({ code: "XlsxTooLarge", data: { limit: "parts", max: 20 } });
  });
});
