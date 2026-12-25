// Every limit is held before the first row (docs/design/xlsx.md §5), and a loop that stops frees what it held (§5, "Memory").
import { describe, expect, it } from "vitest";
import type { XlsxLimits } from "../src/limits.ts";
import { read, type Held } from "../src/read.ts";
import { all, book, changed, parts, zip, type Book } from "./make.ts";

const one = `<row><c><v>1</v></c></row>`;
/** What is thrown, and that no sheet was given before it. */
async function refused(file: Uint8Array, limits: Partial<XlsxLimits> = {}) {
  let sheets = 0;
  try {
    for await (const _ of read(file, { limits })) sheets++;
  } catch (e) {
    const { code, status, data } = e as { code: string; status: number; data: unknown };
    return { code, status, data, sheets };
  }
  return { sheets };
}
const tooLarge = (limit: string, max: number, sheet?: string) => ({ code: "XlsxTooLarge", status: 413, data: { limit, max, ...(sheet ? { sheet } : {}) }, sheets: 0 });

describe("a limit: at it, and one past it", () => {
  // The second sheet is the one that passes it.
  const cases: Array<[keyof XlsxLimits, Book, number, string?]> = [
    ["parts", { sheets: [one, one] }, 6],
    ["rowsPerSheet", { sheets: [one, `<row/>${one.repeat(3)}<row/>`] }, 3, "S2"],
    ["columns", { sheets: [one, `<row r="1"><c r="C1"><v>1</v></c><c r="XFD1" s="1"/></row>`] }, 3, "S2"],
    // 8 for each cell, the empty one too, and é is 2.
    ["rowBytes", { sheets: [one, `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="str"><v>é</v></c><c r="D1" t="inlineStr"><is><t>ab</t></is></c><c r="E1" t="e"><v>#N/A</v></c></row>`], strings: ["<t>héllo</t>"] }, 5 * 8 + 6 + 2 + 2 + 4, "S2"],
    // Of both sheets: 8 and 5 * 8 + 7.
    ["totalRowBytes", { sheets: [one, `<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="D2" t="s"><v>0</v></c></row>`], strings: ["<t>é</t>"] }, 8 + 8 + 2 + 3 * 8 + 8 + 2],
    ["numberFormats", { sheets: [one], formats: ["0", "0.0", "dd"] }, 3],
    ["sharedStringsBytes", { sheets: [one], strings: ["<t>é</t>", "<r><t>abc</t></r>", "<t/>"] }, 2 + 3 + 3 * 4],
  ];
  it.each(cases)("%s", async (limit, b, max, sheet) => {
    const file = book(b);
    expect(await refused(file, { [limit]: max })).toEqual({ sheets: b.sheets.length });
    expect(await refused(file, { [limit]: max - 1 })).toEqual(tooLarge(limit, max - 1, sheet));
  });

  it("unpackedBytes: of the parts that are read, together", async () => {
    const b = { sheets: [one, one], strings: ["<t>a</t>"], formats: [0] };
    const files = changed(b, {});
    const read = files.filter((e) => e.name !== "[Content_Types].xml").reduce((n, e) => n + e.data.length, 0);
    const file = zip([...files, { name: "xl/media/image1.png", data: new Uint8Array(100_000) }]);
    expect(await refused(file, { unpackedBytes: read })).toEqual({ sheets: 2 });
    expect(await refused(file, { unpackedBytes: read - 1 })).toEqual(tooLarge("unpackedBytes", read - 1));
  });

  it("tags: with the comments, the entities, and the texts that go through a scan of their own, over all the parts, however they are read", async () => {
    // The workbook's own: 2 for the root's relationships; 3 for the workbook, and the declaration; 4 for its relationships; 3 of styles that are asked for by none.
    const own = parts({ sheets: [""], strings: [], formats: [] }).filter((e) => e.name !== "[Content_Types].xml").reduce((n, e) => n + (e.data as string).split(/<(?!\/)/).length - 1, 0);
    const cases: Array<[string, string, number]> = [
      [`<row r="1"><c r="A1" t="s"><v>0</v></c></row>`, "<si><t>a</t></si>", 3 + 2],
      [`<row r="1"><c  r="A1" t="s"><v>0</v></c></row>`, "<si ><t>a</t></si>", 3 + 2],
      [`<row r="1"><c r="A1"><v>1</v></c><!-- c --><?p i?></row><![CDATA[x]]>`, "<si><t>a&amp;&#65;</t></si>", 6 + 4],
      [`<row r="&#49;"><c/><c><f>&lt;</f></c></row>`, "<si><r><t>a</t></r><t/></si><si/>", 6 + 5],
      // One for each text or value with a carriage return, however many it has; one for each text with half of a pair.
      [`<row r="\r1">\r\r\n<c t="str"><v>\r_xD800__xD800_</v></c><c t="str"><v><![CDATA[\r]]></v></c></row>`, "<si><t>\r</t></si><si><t>_xD800_</t></si><si ><t>\r_xDC00_</t></si>", 11 + 10],
    ];
    for (const [rows, si, n] of cases) {
      const file = zip(changed({ sheets: [rows], stringsXml: `<sst>${si}</sst>`, formats: [] }, {}));
      // (Of an attribute, the entities count each time that it is asked for: ours are asked for once.)
      for (const piece of [undefined, 1]) {
        await expect(all(file, { limits: { tags: own + n } }, piece ? { piece } : {})).resolves.toHaveLength(1);
        await expect(all(file, { limits: { tags: own + n - 1 } }, piece ? { piece } : {})).rejects.toMatchObject({ code: "XlsxTooLarge", data: { limit: "tags", max: own + n - 1 } });
      }
    }
  });

  it("the error says which option raises it, where one does", async () => {
    await expect(all(book({ sheets: [one] }), { limits: { tags: 3 } })).rejects.toThrow("The spreadsheet passes the limit tags (3). The option limits.tags of readXlsx raises it.");
    await expect(all(book({ sheets: [one] }), { limits: { rowsPerSheet: 0 } })).rejects.toThrow('The spreadsheet passes the limit rowsPerSheet (0) in the sheet "S1". The option limits.rowsPerSheet of readXlsx raises it.');
    await expect(all(book({ sheets: [`<row><c t="str"><v>${"x".repeat(40_000)}</v></c></row>`] }))).rejects.toThrow(/\(32767\)\.$/);
  });

  it("one text in every cell, and rows that are all empty but for their last cell: refused by their sum, before any is made", async () => {
    const text = Array.from({ length: 5_000 }, () => `<row>${`<c t="s"><v>0</v></c>`.repeat(30)}</row>`).join("");
    const shared = book({ sheets: [text], strings: [`<t>${"x".repeat(32_767)}</t>`] });
    expect(shared.length).toBeLessThan(20_000);
    expect(await refused(shared)).toEqual(tooLarge("totalRowBytes", 1 << 30));
    const wide = book({ sheets: [Array.from({ length: 140_000 }, (_, i) => `<row><c r="ALL${i + 1}"><v>1</v></c></row>`).join("")] });
    expect(await refused(wide)).toEqual(tooLarge("totalRowBytes", 1 << 30));
  });

  it("a sheet that is left out counts for no sum", async () => {
    const file = book({ sheets: [one, one, one] });
    expect(await all(file, { sheets: (s) => s.index !== 1, limits: { totalRowBytes: 16 } })).toHaveLength(2);
    await expect(all(file, { limits: { totalRowBytes: 16 } })).rejects.toMatchObject({ data: { limit: "totalRowBytes" } });
  });

  it("the rows of the largest sheet Excel can have, all formatted and one with a value, pass", async () => {
    const sheet = `<row r="1"><c r="A1"><v>1</v></c></row>${Array.from({ length: 300_000 }, (_, i) => `<row r="${i + 2}"><c r="A${i + 2}" s="1"/></row>`).join("")}`;
    expect(await refused(book({ sheets: [sheet] }))).toEqual({ sheets: 1 });
  });
});

describe("the ones that cannot be changed", () => {
  const text = (n: number) => "x".repeat(n);
  it("a text", async () => {
    const at = (s: string) => [{ sheets: [one], strings: [`<t>${s}</t>`] }, { sheets: [`<row><c t="inlineStr"><is><t>${s}</t></is></c></row>`] }, { sheets: [`<row><c t="str"><v>${s}</v></c></row>`] }];
    for (const b of at(text(32_767))) expect(await refused(book(b))).toEqual({ sheets: 1 });
    for (const b of at(text(32_768))) expect(await refused(book(b))).toEqual(tooLarge("text", 32_767));
    // As written it may be longer, up to what it can be.
    for (const b of at("_x000D_".repeat(32_767))) expect(await refused(book(b))).toEqual({ sheets: 1 });
    for (const b of at(`<![CDATA[${text(60_000)}]]>`.repeat(4))) expect(await refused(book(b))).toEqual(tooLarge("text", 32_767));
  });

  it("a row of many cells with one long text, before any is made", async () => {
    // 1,000 cells of 32,767: 32 MB in one row, and 40 KB in the file.
    const shared = { sheets: [`<row>${`<c t="s"><v>0</v></c>`.repeat(1_000)}</row>`], strings: [`<t>${text(32_767)}</t>`] };
    expect(await refused(book(shared))).toEqual(tooLarge("rowBytes", 2 << 20, "S1"));
    const inline = { sheets: [`<row>${`<c t="inlineStr"><is><t>${text(32_767)}</t></is></c>`.repeat(1_000)}</row>`] };
    expect(await refused(book(inline))).toEqual(tooLarge("rowBytes", 2 << 20, "S1"));
  });

  it("the formats of cells and of numbers", async () => {
    const styles = (formats: number, cells: number) => ({ sheets: [one], stylesXml: `<styleSheet><numFmts>${Array.from({ length: formats }, (_, i) => `<numFmt numFmtId="${i}" formatCode="0"/>`).join("")}</numFmts><cellXfs>${`<xf numFmtId="0"/>`.repeat(cells)}</cellXfs></styleSheet>` });
    expect(await refused(book(styles(4_096, 65_536)))).toEqual({ sheets: 1 });
    expect(await refused(book(styles(4_097, 1)))).toEqual(tooLarge("numberFormats", 4_096));
    expect(await refused(book(styles(1, 65_537)))).toEqual(tooLarge("cellFormats", 65_536));
    expect(await refused(book({ sheets: [one], formats: ["[".repeat(500_000)] }))).toMatchObject({ code: "XlsxInvalid", sheets: 0 });
  });

  it("the list of sheets and their names", async () => {
    const list = (n: number, name: string) => zip(changed({ sheets: [one] }, { "xl/workbook.xml": { data: `<workbook><sheets>${`<sheet name="${name}" r:id="s1"/>`.repeat(n)}</sheets></workbook>` } }));
    expect(await refused(list(1, text(255)))).toEqual({ sheets: 1 });
    // Two that are read have a part each.
    for (const file of [list(2, "a"), list(1, text(256))]) expect(await refused(file)).toMatchObject({ code: "XlsxInvalid", sheets: 0 });
  });

  it("a tag, its name, and how deep they go", async () => {
    const named = (n: number) => ({ sheets: [`<${text(n)}/>${one}`] });
    expect(await refused(book(named(255)))).toEqual({ sheets: 1 });
    expect(await refused(book(named(256)))).toMatchObject({ code: "XlsxInvalid", sheets: 0 });
    const tag = (n: number) => ({ sheets: [`<row a="${text(n)}"/>`] });
    expect(await refused(book(tag(1_000_000)))).toEqual({ sheets: 1 });
    expect(await refused(book(tag(1_200_000)))).toMatchObject({ code: "XlsxInvalid", sheets: 0 });
    expect(await refused(book({ sheets: [{ xml: "<a>".repeat(300) + "</a>".repeat(300) }] }))).toMatchObject({ code: "XlsxInvalid", sheets: 0 });
  });
});

it("an option that does not exist, or is not a number, is refused", async () => {
  for (const limits of [{ rows: 1 }, { columns: -1 }, { columns: Number.NaN }, { parts: 1.5 }]) await expect(all(book({ sheets: [one] }), { limits: limits as never })).rejects.toThrow(TypeError);
  expect(await all(book({ sheets: [one] }), { limits: { columns: undefined } as never })).toHaveLength(1);
});

describe("a loop that stops in the middle frees the inflater and the strings", () => {
  const n = 20_000;
  const file = book({ sheets: [Array.from({ length: n }, (_, i) => `<row><c t="s"><v>${i}</v></c></row>`).join(""), one], strings: Array.from({ length: n }, (_, i) => `<t>text ${i}</t>`) });
  let held!: Held;
  const open = () => read(file, {}, { held: (h) => (held = h) });
  const now = () => ({ reading: held.zip.reading, strings: held.strings.count, bytes: held.strings.bytes });
  const free = { reading: 0, strings: 0, bytes: 0 };

  it("while it goes on it holds them", async () => {
    for await (const s of open()) {
      for await (const _ of s.batches(10)) {
        expect(now()).toMatchObject({ reading: s.index === 0 ? 1 : 0, strings: n });
        break;
      }
      // The sheet's own is freed with its loop, the strings are the next sheet's too.
      expect(now()).toMatchObject({ reading: 0, strings: n });
    }
    expect(now()).toEqual(free);
  });

  it("a sheet that is left in the middle is freed when the loop goes on", async () => {
    const two = zip(changed({ sheets: [Array.from({ length: n }, () => `<row><c><v>1</v></c></row>`).join(""), one] }, {}));
    let left!: AsyncIterator<unknown>;
    for await (const s of read(two, {}, { held: (h) => (held = h) })) {
      if (s.index === 0) {
        left = s.batches(10)[Symbol.asyncIterator]();
        await left.next();
        expect(now().reading).toBe(1);
        continue;
      }
      expect(now().reading).toBe(0);
      await expect(left.next()).rejects.toThrow("until its loop goes on");
      let rows = 0;
      for await (const b of s.batches()) rows += b.length;
      expect(rows).toBe(1);
    }
  });

  it("and so is one that is waited for", async () => {
    const two = book({ sheets: [Array.from({ length: n }, () => `<row><c><v>1</v></c></row>`).join(""), one] });
    let next!: Promise<unknown>;
    let slow = false;
    const source = { size: two.length, read: async (at: number, k: number) => (slow && (await new Promise((r) => setTimeout(r, 5))), two.subarray(at, at + k)) };
    for await (const s of read(source, {}, { held: (h) => (held = h) })) {
      if (s.index) {
        // While the loop goes on.
        await expect(next).rejects.toThrow("until its loop goes on");
        continue;
      }
      slow = true;
      next = s.batches(10)[Symbol.asyncIterator]().next();
      next.catch(() => undefined);
    }
    expect.assertions(1);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["`break` in both loops", async () => {
      outer: for await (const s of open()) for await (const _ of s.batches(10)) break outer;
    }],
    ["a throw", async () => {
      await expect((async () => {
        for await (const s of open()) for await (const _ of s.batches(10)) throw new Error("the app's own");
      })()).rejects.toThrow("the app's own");
    }],
    ["`return`", async () => {
      await (async () => {
        for await (const s of open()) for await (const b of s.batches(10)) return b;
        return undefined;
      })();
    }],
    ["the outer loop alone, with the inner one left open", async () => {
      let rows!: AsyncIterator<unknown>;
      for await (const s of open()) {
        rows = s.batches(10)[Symbol.asyncIterator]();
        await rows.next();
        expect(now().reading).toBe(1);
        break;
      }
      expect(now()).toEqual(free);
      await expect(rows.next()).rejects.toThrow("until its loop goes on");
    }],
    // Not packed: there is no inflater that ends with the loop.
    ...[0, 8].map((method): [string, () => Promise<unknown>] => [`the outer loop, while the inner one waits for the file (method ${method})`, async () => {
      const slow = zip(changed({ sheets: [`<row><c t="s"><v>0</v></c></row>`], strings: ["<t>a</t>"] }, { "xl/worksheets/sheet1.xml": { method } }));
      const source = { size: slow.length, read: async (at: number, n: number) => (await new Promise((r) => setTimeout(r, 5)), slow.subarray(at, at + n)) };
      let next!: Promise<unknown>;
      for await (const s of read(source, {}, { held: (h) => (held = h) })) {
        next = s.batches(10)[Symbol.asyncIterator]().next();
        next.catch(() => undefined);
        break;
      }
      await expect(next).rejects.toThrow("until its loop goes on");
    }]),
    ["an error of the file", async () => {
      const bad = book({ sheets: [`${one}<row><c><v>x</v></c></row>`], strings: ["<t>a</t>"] });
      await expect(all(bad, {}, { held: (h) => (held = h) })).rejects.toMatchObject({ code: "XlsxInvalid" });
    }],
  ])("%s", async (_, stop) => {
    await stop();
    expect(now()).toEqual(free);
  });

  it("while the app works on a batch, nothing more of the file is read", async () => {
    let reads = 0;
    const size = 40 << 20;
    // Not packed, so that each read is seen: 40 MiB, in parts of 4.
    const filler = `<row a="${"x".repeat(1_000)}"><c><v>1</v></c></row>`;
    const file = zip(changed({ sheets: [filler.repeat(Math.ceil(size / filler.length))] }, { "xl/worksheets/sheet1.xml": { method: 0 } }));
    const source = { size: file.length, read: async (at: number, n: number) => (reads++, file.subarray(at, at + n)) };
    for await (const s of read(source)) {
      const checked = reads;
      let batches = 0;
      for await (const _ of s.batches(100)) {
        const before = reads;
        await new Promise((r) => setTimeout(r, 5));
        expect(reads).toBe(before);
        if (++batches === 20) break;
      }
      expect(checked).toBeGreaterThan(10);
      expect(reads - checked).toBe(1);
    }
  });
});
