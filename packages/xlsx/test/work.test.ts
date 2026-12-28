// What a hostile file costs: CPU that follows its size, and memory that does not (docs/design/xlsx.md §6, "Scans").
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { DEFAULTS } from "../src/limits.ts";
import { all, changed, zip, type Entry } from "./make.ts";

const one = `<row><c><v>1</v></c></row>`;
const part = (name: string, data: string) => zip(changed({ sheets: [one], strings: ["<t>a</t>"], formats: [0] }, { [name]: { data } }));
const SHEET = "xl/worksheets/sheet1.xml";
const BOOK = "xl/workbook.xml";
const RELS = "xl/_rels/workbook.xml.rels";
const cell = (value: string, type = "") => part(SHEET, `<worksheet><sheetData><row><c${type}><v>${value}</v></c></row></sheetData></worksheet>`);
const sheetXml = (inside: string) => part(SHEET, `<worksheet>${inside}<sheetData>${one}</sheetData></worksheet>`);
const strings = (inside: string) => part("xl/sharedStrings.xml", `<sst>${inside}</sst>`);
const styles = (formats: string) => part("xl/styles.xml", `<styleSheet><numFmts>${formats}</numFmts><cellXfs><xf numFmtId="200"/></cellXfs></styleSheet>`);
const workbook = (attrs: string) => part(BOOK, `<workbook><sheets><sheet name="S1" ${attrs} r:id="s1"/></sheets></workbook>`);

/** The CPU of one read, in ms. */
async function once(file: Uint8Array): Promise<number> {
  const from = process.cpuUsage();
  await all(file).catch((e: { code?: string }) => (e.code?.startsWith("Xlsx") ? undefined : Promise.reject(e)));
  const { user, system } = process.cpuUsage(from);
  return (user + system) / 1000;
}
/** Of the fastest of three. */
async function cost(file: Uint8Array): Promise<number> {
  let least = Infinity;
  for (let i = 0; i < 3; i++) least = Math.min(least, await once(file));
  return least;
}

/** Eight times as large: linear is 8 times the work at most, a scan inside of a scan 64. `n`: where such a scan is most of the work. */
describe("CPU follows the size", () => {
  it.each<[string, number, (n: number) => Uint8Array]>([
    ["a number of many digits that is none", 8_000, (n) => cell(`${"1".repeat(n)}x`)],
    ["after its point", 8_000, (n) => cell(`1.${"1".repeat(n)}x`)],
    ["in its exponent", 8_000, (n) => cell(`1e${"1".repeat(n)}x`)],
    ["with many spaces", 8_000, (n) => cell(`${" ".repeat(n)}1${" ".repeat(n)}x`)],
    ["a date of many digits", 8_000, (n) => cell(`${"1".repeat(n)}`, ' t="d"')],
    ["a text of many escapes that are none", 8_000, (n) => cell("_x000".repeat(n), ' t="str"')],
    ["a text in many pieces", 8_000, (n) => cell("a<!---->".repeat(n), ' t="str"')],
    ["entities", 8_000, (n) => cell("&amp;".repeat(n), ' t="str"')],
    ["a tag of many attributes", 8_000, (n) => workbook('a="" '.repeat(n))],
    ["of many with a prefix", 8_000, (n) => workbook('a:a="" '.repeat(n))],
    ["of one long name", 16_000, (n) => workbook(`a:${"a".repeat(n)}=""`)],
    ["of a name of many colons", 16_000, (n) => workbook(`${":".repeat(n)}=""`)],
    ["of many spaces", 16_000, (n) => workbook(`a${" ".repeat(n)}=${" ".repeat(n)}""`)],
    ["of many signs", 16_000, (n) => workbook("=".repeat(n))],
    ["of quotes that do not close it", 16_000, (n) => sheetXml(`<a ${`">'`.repeat(n)}`)],
    // (A code has 1,024 characters at most: its length grows, and there are many.)
    ...["[", "a", "aaax", "'", "_", "a/p", "am/", "y", "0a", "E+", "mx", "G/", "[h"].map((x): [string, number, (n: number) => Uint8Array] => [`number formats of many ${x}`, 128, (n) => styles(`<numFmt numFmtId="200" formatCode="${x.repeat(n).slice(0, n)}"/>`.repeat(500).replaceAll("'", "&quot;"))]),
    ["number formats of a long word that is no code", 128, (n) => styles(`<numFmt numFmtId="200" formatCode="${"a".repeat(n - 1)}x"/>`.repeat(500))],
    ["one number format, many times", 1_000, (n) => styles(`<numFmt numFmtId="200" formatCode="yyyy"/>`.repeat(n))],
    ["comments", 8_000, (n) => sheetXml("<!---->".repeat(n))],
    ["a comment of many ends that are none", 32_000, (n) => sheetXml(`<!--${"-- ".repeat(n)}-->`)],
    ["a CDATA of many", 32_000, (n) => sheetXml(`<![CDATA[${"]] ".repeat(n)}]]>`)],
    ["tags that open", 8_000, (n) => sheetXml("<a></a>".repeat(n))],
    ["strings that start and do not end", 4_000, (n) => strings(`<si><t>${"a".repeat(20)}`.repeat(n))],
    ["cells that do", 4_000, (n) => part(SHEET, `<worksheet><sheetData><row>${`<c r="A1"><v>1111111111`.repeat(n)}`)],
    ["relationships of long types", 8_000, (n) => part(RELS, `<Relationships><Relationship Id="s1" Type="${"/".repeat(n)}worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)],
    ["relationships of one id", 2_000, (n) => part(RELS, `<Relationships>${`<Relationship Id="s1" Type="x/worksheet" Target="${"a/../".repeat(200)}/xl/worksheets/sheet1.xml"/>`.repeat(n)}</Relationships>`)],
    ["the tabs of charts", 4_000, (n) => zip(changed({ sheets: [one] }, { [RELS]: { data: `<Relationships><Relationship Id="s1" Type="x/chartsheet" Target="a"/></Relationships>` }, [BOOK]: { data: `<workbook><sheets>${`<sheet name="c" r:id="s1"/>`.repeat(n)}</sheets></workbook>` } }))],
    ["marks of an end in the zip's comment", 2_000, (n) => zip([{ name: "a", data: "" }], { comment: "PK\x05\x06\xff\xff".repeat(n) })],
  ])("%s", async (_, n, make) => {
    const [small, large] = [make(n), make(n * 8)];
    // (The first run is the engine's.)
    await cost(small);
    const [a, b] = [await cost(small), await cost(large)];
    expect(b / a).toBeLessThan(20);
  }, 60_000);
});

/**
 * All kinds: `bun run bench:cells`. These are the dearest, read tag by tag, and the ones that were dearer still before what they
 * go through was counted. What is compared is the CPU of as many as the limits let through: `tags` of them for each cell, or its bytes.
 */
describe("no kind of cell costs many times a number, for what it takes of the limits", () => {
  const CELLS = 50_000;
  const of = (xml: string) => zip(changed({ sheets: [`<row>${xml.repeat(1_000)}</row>`.repeat(CELLS / 1_000)], formats: [0, 22] }, {}));
  const share = (xml: string, tags: number) => Math.max(tags / DEFAULTS.tags, Buffer.byteLength(xml) / DEFAULTS.unpackedBytes);
  it.each<[string, string, number]>([
    ["an ISO date", "<c s='1' t='d'><v>2026-12-25</v></c>", 2],
    ["with text between its tags", "<c s='1' t='d'>a<v>2026-12-25</v>a</c>a", 2],
    ["an ISO time", "<c t='d'><v>10:30</v></c>", 2],
    ["a date with its time", "<c s='1'><v>46381.4375</v></c>", 2],
    ["an escape", "<c t='str'><v>_x0041_</v></c>", 2],
    ["carriage returns and half of a pair", "<c s='\r1' t='str'>\r<v>\r_xD800_</v>\r</c>\r", 8],
  ])("%s", async (_, xml, tags) => {
    const [number, other] = ["<c><v>1</v></c>", xml];
    await expect(all(of(other), { limits: { tags: CELLS * tags } })).rejects.toMatchObject({ data: { limit: "tags" } });
    const files = [of(other), of(number)] as const;
    await cost(files[0]);
    // The middle one of fifteen ratios is under 3.5: eight of them are. (Each of two reads in a row: a machine that is slower for a
    // while is so for both.)
    const ratios: number[] = [];
    const under = () => ratios.filter((r) => r < 3.5).length;
    while (under() < 8 && ratios.length - under() < 8) {
      const [most, least] = [await once(files[0]), await once(files[1])];
      ratios.push(most / share(other, tags) / (least / share(number, 2)));
    }
    expect(under(), `times a number: ${ratios.map((r) => r.toFixed(2)).join(", ")}`).toBe(8);
  }, 60_000);
});

describe("memory does not follow the file", () => {
  /** A heap that holds a token or two, and not a hundred. */
  const HEAP = 48;
  const pad = "x".repeat(1_000_000);
  it.each<[string, () => Uint8Array]>([
    ["names of tags", () => part(SHEET, `<worksheet>${Array.from({ length: 100 }, (_, i) => `<${`a${i}`.padEnd(200, "a")} b="${pad}">`).join("")}`)],
    ["a value in pieces", () => cell(`aaaaaaaaaaaaaaaa<!--${pad}-->`.repeat(100), ' t="str"')],
    ["a value in pieces of CDATA", () => cell(`<![CDATA[aaaaaaaaaaaaaaaa]]><!--${pad}-->`.repeat(100), ' t="str"')],
    ["a string in pieces", () => strings(`<si><t>${`aaaaaaaaaaaaaaaa<!--${pad}-->`.repeat(100)}</t></si>`)],
    ["the names of sheets", () => zip(changed({ sheets: Array.from({ length: 100 }, () => one) }, { [BOOK]: { data: `<workbook><sheets>${Array.from({ length: 100 }, (_, i) => `<sheet name="a sheet of a long name ${i}" a="${pad}" r:id="s${i + 1}"/>`).join("")}</sheets></workbook>` } }))],
    ["relationships", () => zip(changed({ sheets: Array.from({ length: 100 }, () => one) }, { [RELS]: { data: `<Relationships>${Array.from({ length: 100 }, (_, i) => `<Relationship Id="s${i + 1}" Type="${pad}/xlIntlMacrosheet" Target="a/target/of/a/long/name/${i}"/><Relationship Id="a long identifier ${i}" a="${pad}" Type="x/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>` } }))],
    // Each in the form that is read whole.
    ...["str", "e"].map((t): [string, () => Uint8Array] => [`the cells of a batch (${t})`, () => part(SHEET, `<worksheet><sheetData>${Array.from({ length: 100 }, (_, i) => `<row a="${pad}"><c r="A${i + 1}" t="${t}"><v>a text of a cell</v></c></row>`).join("")}</sheetData></worksheet>`)]),
  ])("%s", async (_, make) => {
    const { outputFiles } = await build({
      stdin: { contents: `import { workerData, parentPort } from "node:worker_threads"; import { read } from "./src/read.ts"; (async () => { try { for await (const s of read(workerData)) { const kept = []; for await (const b of s.batches(500)) kept.push(b); if (kept.length > 5) throw new Error("not one batch"); } parentPort.postMessage("read"); } catch (e) { parentPort.postMessage(e.code ?? String(e)); } })();`, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
      bundle: true, write: false, format: "cjs", platform: "node", conditions: ["@freecorps/ember-source"],
    });
    const file = make();
    expect(file.length).toBeLessThan(400_000);
    const got = await new Promise((resolve) => {
      const w = new Worker(outputFiles[0]!.text, { eval: true, workerData: file, resourceLimits: { maxOldGenerationSizeMb: HEAP } });
      w.once("message", resolve).once("error", (e: { code?: string }) => resolve(e.code));
    });
    // Each is a file that is read, or refused for what it is.
    expect(["read", "XlsxInvalid", "XlsxUnsupported"]).toContain(got);
  }, 60_000);
});
