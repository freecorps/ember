// What a cell costs, by its kind and by the way it is read (docs/design/xlsx.md §5, "CPU"): `bun run bench:cells`, or
// `bun run bench:cells 32 date` for some. Each file has one kind of cell and nothing else, a 32nd part of what the limits let
// through: the cost is linear, so the table gives it for all of them. CPU of this process in Node, both passes, the fastest of
// three (about three minutes).
import { deflateRawSync } from "node:zlib";
import { DEFAULTS } from "../src/limits.ts";
import { read } from "../src/read.ts";
import { changed, zip } from "../test/make.ts";

const MIB = 1 << 20;
/** `s`: 0 a number, 1 a date, 2 with its time, 3 a time, 4 either, 5 elapsed. */
const formats: Array<string | number> = [0, 14, 22, 21, 34, 46];
const LONG = "a".repeat(32_767);
const strings = ["<t>a</t>", "<t>\u00e9</t>", `<t>${LONG}</t>`, `<t>${"\u00e9".repeat(32_767)}</t>`, "<t>a text of a cell</t>", "<t></t>", `<t>${"a".repeat(77)}</t>`];

/** A kind: the cell as programs write it (`r` is put in), which is read whole where it can be; and in the fewest bytes, tag by tag. */
interface Kind {
  name: string;
  whole?: string;
  tags?: string;
  /** The cells of a row, if not 1,000. */
  columns?: number;
  /** Its bytes as `rowBytes` counts them, where `totalRowBytes` ends it before `tags` and `unpackedBytes` do. */
  given?: number;
  /** Instead of cells: the XML of one row, or of one text of the table that the cells share. */
  row?: string;
  text?: string;
}
const v = (name: string, value: string, type = "", s = ""): Kind => ({
  name,
  whole: `<c r="@"${s && ` s="${s}"`}${type && ` t="${type}"`}><v>${value}</v></c>`,
  tags: `<c${s && ` s='${s}'`}${type && ` t='${type}'`}><v>${value}</v></c>`,
});
export const KINDS: Kind[] = [
  v("a number", "1"),
  v("a number of 17 digits", "0.12345678901234568"),
  v("a number of 46 digits", "9007199254740993.00000000000000000000000000001"),
  v("a number shown as a date", "46381", "", "1"),
  v("a number shown as a date and a time", "46381.4375", "", "2"),
  v("a number shown as a time", "0.4375", "", "3"),
  v("a number shown as either (format 34)", "46381", "", "4"),
  v("a number shown as an elapsed time", "1.5", "", "5"),
  v("an ISO date", "2026-12-25", "d"),
  v("an ISO date with a format", "2026-12-25", "d", "1"),
  v("an ISO time", "10:30", "d"),
  v("an ISO date with time, zone and format", "2026-12-25T10:30:00.123Z", "d", "2"),
  v("true or false", "1", "b"),
  v("an error", "#N/A", "e"),
  v("a shared text, short", "0", "s"),
  v("a shared text of two bytes", "1", "s"),
  v("a shared text, empty", "5", "s"),
  { ...v("a shared text of 32,767", "2", "s"), columns: 60, given: 32_775 },
  { ...v("a shared text of 32,767, two bytes each", "3", "s"), columns: 30, given: 65_542 },
  // As many as `tags` lets through, and as long as `totalRowBytes` then does.
  { ...v("a shared text of 77", "6", "s"), given: 85 },
  v("a formula's text", "a", "str"),
  v("a formula's text of 16", "aaaaaaaaaaaaaaaa", "str"),
  v("a formula's text of two bytes", "\u00e9", "str"),
  v("a formula's text, an escape", "_x0041_", "str"),
  v("an error, an escape", "_x0041_", "e"),
  { name: "a formula's text, an entity", tags: "<c t='str'><v>&lt;</v></c>" },
  { name: "a formula's text of 1,000 entities", tags: `<c t='str'><v>${"&lt;".repeat(1000)}</v></c>`, columns: 10 },
  { name: "a formula's text of 1,000 escapes", tags: `<c t='str'><v>${"_x0041_".repeat(1000)}</v></c>`, columns: 10 },
  { name: "a formula with its value", whole: `<c r="@"><f>A1</f><v>1</v></c>`, tags: "<c><f/><v>1</v></c>" },
  { name: "a formula without one", tags: "<c><f/></c>" },
  { name: "an inline text", whole: `<c r="@" t="inlineStr"><is><t>a</t></is></c>`, tags: "<c><is><t>a</t></is></c>" },
  { name: "an inline text, an escape", tags: "<c><is><t>_x0041_</t></is></c>" },
  { name: "an inline text with `xml:space`", tags: "<c><is><t xml:space='preserve'> a </t></is></c>" },
  { name: "an inline text, rich", tags: "<c><is><r><rPr><b/></rPr><t>a</t></r><r><t>b</t></r></is></c>" },
  { name: "an inline text of nothing", tags: "<c><is/></c>" },
  { name: "a formula's text in `CDATA`", tags: "<c t='str'><v><![CDATA[a]]></v></c>" },
  { name: "a formula's text and a comment", tags: "<c t='str'><v>a<!----></v></c>" },
  // (Text between the tags is nobody's, and a space there costs what a letter does: neither counts toward `tags`.)
  { name: "an ISO date with a format, and text between its tags", tags: "<c s='1' t='d'>a<v>2026-12-25</v>a</c>a" },
  { name: "a formula's text, half of a pair", tags: "<c t='str'><v>_xD800_</v></c>" },
  { name: "a formula's text of 1,000 halves", tags: `<c t='str'><v>${"_xD800_".repeat(1000)}</v></c>`, columns: 10 },
  { name: "a formula's text, a carriage return", tags: "<c t='str'><v>\r</v></c>" },
  { name: "a formula's text of 1,000 carriage returns", tags: `<c t='str'><v>${"\r".repeat(1000)}</v></c>`, columns: 10 },
  { name: "a formula's text in `CDATA`, a carriage return", tags: "<c t='str'><v><![CDATA[\r]]></v></c>" },
  { name: "carriage returns wherever they go, and half of a pair", tags: "<c s='\r1' t='str'>\r<v>\r_xD800_</v>\r</c>\r" },
  { name: "a text of the table, a carriage return and half of a pair", text: "<si><t>\r_xD800_</t></si>" },
  { name: "a number, tags with a prefix", tags: "<x:c><x:v>1</x:v></x:c>" },
  { name: "an empty cell", whole: `<c r="@" s="1"/>`, tags: "<c/>" },
  { name: "an empty cell of two attributes", tags: "<c a='' b=''/>" },
  { name: "a number, a row for each", tags: "<c><v>1</v></c>", columns: 1 },
  { name: "a number in column 1,000, a row for each", row: "<row><c r='ALL#'><v>1</v></c></row>", given: 8_000 },
  { name: "a row with nothing", row: "<row/>" },
  { name: "a text of the table, empty", text: "<si/>" },
  { name: "a text of the table", text: "<si><t>a</t></si>" },
  { name: "a text of the table, an escape", text: "<si><t>_x0041_</t></si>" },
  { name: "a text of the table, an entity", text: "<si><t>&lt;</t></si>" },
  { name: "a text of the table, rich", text: "<si><r><t>a</t></r></si>" },
];

const letters = (n: number): string => (n ? letters(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)) : "");
const encoder = new TextEncoder();
/** `n` of one kind, or as many as whole rows make of them. */
function fill(kind: Kind, xml: string, n: number): { file: Uint8Array; cells: number } {
  const { row, text, columns = 1_000 } = kind;
  const alone = row ?? text;
  const one = (r: number) => (alone ? alone.replace("#", String(r)) : `<row>${Array.from({ length: columns }, (_, c) => xml.replace("@", letters(c + 1) + r)).join("")}</row>`);
  const same = /[@#]/.test(xml) ? undefined : one(1);
  const rows = Math.max(1, Math.floor(n / (alone ? 1 : columns)));
  const inside = same ? same.repeat(rows) : Array.from({ length: rows }, (_, r) => one(r + 1)).join("");
  const data = encoder.encode(text ? `<sst>${inside}</sst>` : `<x:worksheet xmlns:x="x"><sheetData>${inside}</sheetData></x:worksheet>`);
  const part = { data, raw: deflateRawSync(data, { level: 1 }) };
  return { file: zip(changed({ sheets: [""], strings, formats }, { [text ? "xl/sharedStrings.xml" : "xl/worksheets/sheet1.xml"]: part })), cells: rows * (alone ? 1 : columns) };
}

/** How many the limits let through, with this one of `unpackedBytes`. */
function most({ row, text, given }: Kind, xml: string, unpacked: number): number {
  xml = xml.replace("@", "AAA10");
  // As the reader counts them: its tags, comments and entities, each text or value with a carriage return, each text with a half.
  const tags = [/<(?!\/)|&/g, /['>[][^'<>[\]]*\r/g, /_xD8[^<]*/g].reduce((n, x) => n + (xml.match(x)?.length ?? 0), 0);
  // (Each text of the table is 4 bytes and its own.)
  return Math.min(unpacked / encoder.encode(xml).length, DEFAULTS.tags / tags, given ? DEFAULTS.totalRowBytes / given : Infinity, text ? DEFAULTS.sharedStringsBytes / (text === "<si/>" ? 4 : 5) : Infinity, row ? DEFAULTS.tags : Infinity);
}

/** The CPU of the fastest of three, in ms. */
async function cost(file: Uint8Array): Promise<number> {
  let least = Infinity;
  for (let i = 0; i < 3; i++) {
    const from = process.cpuUsage();
    // (More rows than one sheet has are the same work in several.)
    for await (const s of read(file, { limits: { rowsPerSheet: DEFAULTS.tags } })) for await (const b of s.batches()) void b;
    const { user, system } = process.cpuUsage(from);
    least = Math.min(least, (user + system) / 1000);
  }
  return least;
}

const part = 1 / Number(process.argv[2] ?? 32);
const only = process.argv[3];
await cost(fill(KINDS[0]!, KINDS[0]!.tags!, 200_000).file);
const lines: Array<{ at: number; line: string }> = [];
for (const kind of KINDS) {
  if (only && !kind.name.includes(only)) continue;
  let [worst, line] = [0, `| ${kind.name} |`];
  for (const xml of [kind.whole, kind.tags ?? kind.row ?? kind.text]) {
    if (!xml) {
      line += " | | |";
      continue;
    }
    const [all, fewer] = [most(kind, xml, DEFAULTS.unpackedBytes), most(kind, xml, 50 * MIB)];
    // (Few and large: all of them.)
    const { file, cells } = fill(kind, xml, kind.given && all < 200_000 ? all : all * part);
    const each = (await cost(file)) / cells;
    worst = Math.max(worst, each * all);
    line += ` ${(each * 1e6).toFixed(0)} | ${((each * all) / 1000).toFixed(1)} s | ${((each * fewer) / 1000).toFixed(1)} s |`;
  }
  lines.push({ at: worst, line });
}
console.log("| Cell | Read whole: ns | At the defaults | At 50 MiB | By tags: ns | At the defaults | At 50 MiB |\n|---|---|---|---|---|---|---|");
for (const { line } of lines.sort((a, b) => b.at - a.at)) console.log(line);
