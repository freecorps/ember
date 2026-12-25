// Files that are not what they say (docs/design/xlsx.md §6, §7): refused with a name, before the first row.
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { read } from "../src/read.ts";
import { all, book, bytes, changed, join, parts, zip, type Book, type Entry } from "./make.ts";

const one = `<row><c t="s"><v>0</v></c></row>`;
const plain: Book = { sheets: [one], strings: ["<t>secret</t>"] };
const refused = async (file: Uint8Array | Blob, options = {}) => {
  let sheets = 0;
  try {
    for await (const _ of read(file, options)) sheets++;
  } catch (e) {
    const x = e as { code: string; data: { reason?: string; format?: string; part?: string }; message: string };
    expect(sheets).toBe(0);
    // Nothing of a cell is in an error.
    expect(`${x.message} ${JSON.stringify(x.data)}`).not.toContain("secret");
    return `${x.code}: ${x.data?.format ?? x.data?.reason ?? JSON.stringify(x.data)}`;
  }
  return "read";
};
const sheet = (xml: string | Uint8Array) => zip(changed(plain, { "xl/worksheets/sheet1.xml": { data: xml } }));
const SHEET = "xl/worksheets/sheet1.xml";

describe("another kind of file", () => {
  /** An old Office container whose directory names these streams. */
  const ole = (...streams: string[]) => {
    const file = new Uint8Array(4096);
    const d = new DataView(file.buffer);
    d.setUint32(0, 0xd0cf11e0);
    d.setUint32(4, 0xa1b11ae1);
    d.setUint16(30, 9, true);
    d.setUint32(48, 1, true);
    streams.forEach((s, i) => [...s].forEach((c, j) => d.setUint16(1024 + i * 128 + j * 2, c.charCodeAt(0), true)));
    return file;
  };
  it.each<[string, Uint8Array, string]>([
    ["a CSV", bytes("a,b\n1,2\n3,4,5,6,7,8,9,10,11"), "XlsxInvalid: it is not a zip"],
    ["HTML", bytes("<html><table><tr><td>1</td></tr></table></html>"), "XlsxInvalid: it is not a zip"],
    ["nothing", new Uint8Array(0), "XlsxInvalid: it is not a zip"],
    [".xls", ole("Root Entry", "Workbook"), "XlsxUnsupported: xls"],
    ["one with a password", ole("Root Entry", "EncryptionInfo", "EncryptedPackage"), "XlsxUnsupported: xlsx with a password"],
    ["an old container that is cut", ole().subarray(0, 100), "XlsxUnsupported: xls"],
    [".xlsb", zip(changed(plain, { "_rels/.rels": { data: `<Relationships><Relationship Id="a" Type="x/officeDocument" Target="xl/workbook.bin"/></Relationships>` } })), "XlsxUnsupported: xlsb"],
    [".ods", zip([{ name: "mimetype", data: "application/vnd.oasis.opendocument.spreadsheet", method: 0 }, { name: "content.xml", data: "<x/>" }]), "XlsxUnsupported: ods"],
    [".docx", zip([{ name: "_rels/.rels", data: `<Relationships><Relationship Id="a" Type="x/officeDocument" Target="word/document.xml"/></Relationships>` }, { name: "word/document.xml", data: "<w:document/>" }]), "XlsxInvalid: it is not a workbook"],
    ["any zip", zip([{ name: "a.txt", data: "a" }]), "XlsxInvalid: it has no workbook"],
    ["an empty zip", zip([]), "XlsxInvalid: it has no workbook"],
  ])("%s", async (_, file, is) => {
    expect(await refused(file)).toBe(is);
  });
});

describe("a damaged zip", () => {
  const good = book(plain);
  it("cut anywhere", async () => {
    for (let n = 0; n < good.length; n += 7) expect([n, await refused(good.subarray(0, n))]).toEqual([n, expect.stringMatching(/^XlsxInvalid/)]);
  });
  it("one byte changed anywhere: an error with a name, or the same rows", async () => {
    const same = JSON.stringify(await all(good));
    for (let i = 0; i < good.length; i++) {
      const bad = good.slice();
      bad[i]! ^= 0xff;
      const got = await all(bad).then(JSON.stringify, (e: { code?: string }) => String(e.code));
      if (got !== same && !/^Xlsx(?:Invalid|Unsupported|TooLarge)$/.test(got)) throw new Error(`byte ${i}: ${got}`);
    }
  });
  const says = (name: string, s: Entry["says"], more: Partial<Entry> = {}) => zip(changed(plain, { [name]: { says: s!, ...more } }));
  const real = bytes(parts(plain).find((e) => e.name === SHEET)!.data);
  it.each<[string, Uint8Array, string]>([
    ["a part larger than it says", says(SHEET, { size: 20 }), "XlsxInvalid: a part is larger than it says"],
    ["shorter than it says", says(SHEET, { size: real.length + 1 }), "XlsxInvalid: a part is damaged"],
    ["with another checksum", says(SHEET, { crc: 1 }), "XlsxInvalid: a part is damaged"],
    ["with more bytes than there are", says(SHEET, { packed: 5_000 }), "XlsxInvalid: two of its parts overlap"],
    ["with fewer", says(SHEET, { packed: 10 }), "XlsxInvalid: a part is damaged"],
    ["that is not packed at all", says(SHEET, {}, { raw: real }), "XlsxInvalid: a part is damaged"],
    ["in a method that is not read", says(SHEET, {}, { method: 12 }), "XlsxUnsupported: a zip packed by method 12"],
    ["with a password", says(SHEET, { flags: 1 }), "XlsxUnsupported: a zip with a password"],
    ["many over the same bytes", says("xl/sharedStrings.xml", { at: 0 }), "XlsxInvalid: two of its parts overlap"],
    ["before the file", says("xl/sharedStrings.xml", { at: 0xfffffff0 }), "XlsxInvalid: two of its parts overlap"],
    ["two of one name", zip([...parts(plain), { name: SHEET.toUpperCase(), data: "<x/>" }]), "XlsxInvalid: two of its parts have one name"],
    ["more parts than it says", zip(parts(plain), { count: 3 }), "XlsxInvalid: its index is damaged"],
    ["fewer", zip(parts(plain), { count: 60 }), "XlsxInvalid: its index is damaged"],
    ["in several disks", zip(parts(plain), { disk: 1 }), "XlsxUnsupported: a zip in several disks"],
  ])("%s", async (_, file, is) => {
    expect(await refused(file)).toBe(is);
  });

  it("a part whose own header leads past it", async () => {
    const file = zip(changed(plain, { "xl/sharedStrings.xml": { method: 0, data: `<sst><si><t>${"a".repeat(30_000)}</t></si></sst>` } }));
    expect(await refused(file)).toBe("read");
    // The length of the extra field in the last header.
    const at = Buffer.from(file).lastIndexOf(Buffer.from([0x50, 0x4b, 3, 4]));
    new DataView(file.buffer).setUint16(at + 28, 0xffff, true);
    expect(await refused(file)).toBe("XlsxInvalid: a part is damaged");
  });

  it("read: a comment at the end, zip64, parts that are not packed, bytes in a `Blob`", async () => {
    const same = await all(good);
    for (const file of [zip(parts(plain), { comment: "a comment PK\x05\x06 with a mark" }), zip(parts(plain), { zip64: true }), zip(parts(plain).map((e) => ({ ...e, method: 0 }))), new Blob([good as never])]) expect(await all(file)).toEqual(same);
  });
});

describe("a bomb", () => {
  it("that says its size: refused before it is unpacked", async () => {
    const zeros = deflateRawSync(new Uint8Array(1 << 20));
    expect(await refused(zip(changed(plain, { [SHEET]: { raw: zeros, says: { size: 0xfffffffe } } })))).toBe(`XlsxTooLarge: {"limit":"unpackedBytes","max":${300 << 20}}`);
  });
  it("that does not: at the first byte too many", async () => {
    const bomb = `<worksheet>${" ".repeat(64 << 20)}</worksheet>`;
    expect(await refused(zip(changed(plain, { [SHEET]: { data: bomb, says: { size: 100 } } })))).toBe("XlsxInvalid: a part is larger than it says");
  });
});

describe("XML", () => {
  const utf16 = (s: string, mark = true) => join([new Uint8Array(mark ? [0xff, 0xfe] : []), new Uint8Array(new Uint16Array([...s].map((c) => c.charCodeAt(0))).buffer)]);
  it.each<[string, Uint8Array, string]>([
    ["a DOCTYPE", sheet(`<!DOCTYPE a [<!ENTITY b "c">]><worksheet/>`), "XlsxInvalid: its XML has a DOCTYPE or another declaration"],
    ["an entity of its own", sheet(`<worksheet><sheetData><row><c t="str"><v>&b;</v></c></row></sheetData></worksheet>`), "XlsxInvalid: its XML has an entity that is not XML's own"],
    ["a character that is none", sheet(`<worksheet><sheetData><row><c t="str"><v>&#xD800;</v></c></row></sheetData></worksheet>`), "XlsxInvalid: its XML has an entity that is not XML's own"],
    ["UTF-16", sheet(utf16("<worksheet/>")), "XlsxUnsupported: XML that is not UTF-8"],
    ["UTF-16 without a mark", sheet(utf16("<worksheet/>", false)), "XlsxInvalid: its XML is damaged"],
    ["that says another encoding", sheet(`<?xml version='1.0' encoding='ISO-8859-1'?><worksheet/>`), "XlsxUnsupported: XML that is not UTF-8"],
    ["bytes that are not UTF-8", sheet(join([bytes(`<worksheet><sheetData>${"<row/>".repeat(50_000)}`), new Uint8Array([0xc3, 0x28]), bytes("</sheetData></worksheet>")])), "XlsxUnsupported: XML that is not UTF-8"],
    ["cut", sheet(`<worksheet><sheetData>`), "XlsxInvalid: its XML ends too early"],
    ["nothing", sheet(""), "XlsxInvalid: its XML ends too early"],
    ["tags that cross", sheet(`<worksheet><sheetData></worksheet></sheetData>`), "XlsxInvalid: its XML is damaged"],
    ["two roots", sheet(`<worksheet/><worksheet/>`), "XlsxInvalid: its XML is damaged"],
    ["text around the root", sheet(`<worksheet/>x`), "XlsxInvalid: its XML ends too early"],
  ])("%s", async (_, file, is) => {
    expect(await refused(file)).toBe(is);
  });
});

it("an entity in an attribute is refused in its part's name", async () => {
  await expect(all(sheet(`<worksheet><sheetData><row r="&no;"/></sheetData></worksheet>`))).rejects.toMatchObject({ data: { part: SHEET, reason: "its XML has an entity that is not XML's own" } });
});

describe("the source", () => {
  const file = book(plain);
  it("its own error is what the app gets", async () => {
    // The second: one that looks like the inflater's.
    for (const code of ["FileChanged", "Z_DATA_ERROR"]) for (const from of [0, 1, 3, 6]) {
      const gone = Object.assign(new Error("changed"), { code });
      let reads = 0;
      const source = { size: file.length, read: async (at: number, n: number) => (reads++ < from ? file.subarray(at, at + n) : Promise.reject(gone)) };
      await expect(all(source)).rejects.toBe(gone);
    }
  });
  it("one that answers less than it was asked is told so", async () => {
    await expect(all({ size: file.length, read: async (at, n) => file.subarray(at, at + n - 1) })).rejects.toThrow(/the source answered 7 bytes for read\(0, 8\)/);
  });
});
