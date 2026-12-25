// The element that is read whole and the same one read tag by tag give the same rows or the same error, whatever the pieces the
// bytes come in. In pieces of one byte nothing is ever whole.
import { expect, it } from "vitest";
import { all, changed, zip, type Book, type Entry } from "./make.ts";

const outcome = (file: Uint8Array, piece?: number) => all(file, {}, piece ? { piece } : {}).then((s) => JSON.stringify(s), (e: { code?: string; data?: unknown }) => (e.code ? JSON.stringify([e.code, e.data]) : Promise.reject(e)));
const SHEET = "xl/worksheets/sheet1.xml";
const STRINGS = "xl/sharedStrings.xml";
const SST = "<sst><si><t>a</t></si><si><t>b &amp; c</t></si></sst>";
const file = (sheet: string, strings = SST, method = 8, more: Record<string, Partial<Entry>> = {}) => zip(changed({ sheets: [{ xml: sheet }], stringsXml: strings, formats: [14, 20] }, { [SHEET]: { method }, [STRINGS]: { method }, ...more }));
const sheet = (rows: string) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
const one = `<row><c r="A1" t="s"><v>0</v></c></row>`;

let seed = 7;
const random = (n: number) => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) >> 8) % n;
const pick = <T>(xs: readonly T[]): T => xs[random(xs.length)]!;

it("random documents, right and wrong", async () => {
  // What a program writes, the same said in another way, and what is wrong.
  const CELLS = [`<c r="A1"><v>1</v></c>`, `<c r="B1" s="0"><v>46381</v></c>`, `<c r="C1" t="s"><v>1</v></c>`, `<c r="D1" s="1" t="str"><v>a long text of a cell</v></c>`, `<c r="E1" t="e"><v>#DIV/0!</v></c>`, `<c r="F1" t="d"><v>2026-12-25</v></c>`,
    `<c  r='G1' ><v>7</v></c >`, `<c r="H1"><v>1</v ></c>`, `<c r="I1" t="str"><v>a&amp;b</v></c>`, `<c r="J1" t="str"><v>a<!-- - -->b</v></c>`, `<c r="K1"><v></v></c>`, `<c r="L1"/>`, `<c r="M1" t="inlineStr"><is><t>in</t></is></c>`,
    `<c r="A1"><v>x</v></c>`, `<c r="B1"><v>1</c></v>`, `<c r="C1"><v>1</v>`, `</c>`, `<c r="D2"><v>1</v></c>`, `<c r="E1" t="s"><v>9</v></c>`, `<c r="F1" t="q"><v>9</v></c>`, `<c r="G1"><v>1</v><v>1</v></c>`, `<row>`, `</row>`, `</sheetData>`, `<c r="H1"><c r="I1"><v>1</v></c></c>`];
  const ITEMS = ["<si><t>a</t></si>", `<si><t xml:space="preserve"> a longer text, with spaces </t></si>`, "<si><t>&lt;</t></si>", "<si ><t>b</t></si>", "<si><r><t>r</t></r></si>", "<si/>", "<si><t>\r\n</t></si>",
    "<si><t>&no;</t></si>", "<si><t>c</si></t>", "<si><si><t>d</t></si>", "</sst>", "<si><t>e</t>", "<a>", "</a>", "text"];
  const near = (xs: readonly string[], good: number, wrong: boolean) => Array.from({ length: 1 + random(9) }, () => (wrong && !random(6) ? pick(xs) : pick(xs.slice(0, good)))).join("");
  /** Tags around, up to one past the deepest. */
  const deep = (xml: string) => {
    const n = pick([0, 0, 0, 240 + random(17)]);
    return "<a>".repeat(n) + xml + "</a>".repeat(n);
  };
  const seen = { rows: 0, refused: 0 };
  for (let i = 0; i < 150; i++) {
    const wrong = !random(2);
    const cells = Array.from({ length: 13 }, (_, k) => (random(3) ? "" : CELLS[k]!)).join("") + (wrong && random(2) ? pick(CELLS) : "");
    const s = `<worksheet>${deep(`<sheetData><row r="1">${cells}</row></sheetData>`)}</worksheet>${wrong ? pick(["", "", one, "<!-- -->", "x<!-- -->"]) : ""}`;
    const t = `<sst>${deep(near(ITEMS, 7, wrong))}<si><t>f</t></si><si><t>g</t></si></sst>${wrong ? pick(["", "", "<si><t>late</t></si>"]) : ""}`;
    const f = file(s, t, pick([0, 8]));
    const is = await outcome(f);
    is.startsWith('["Xlsx') ? seen.refused++ : seen.rows++;
    for (const piece of [1, 60]) expect([s, t, piece, await outcome(f, piece)]).toEqual([s, t, piece, is]);
  }
  expect(Math.min(seen.rows, seen.refused)).toBeGreaterThan(40);
}, 60_000);

it.each<[string, Uint8Array, RegExp]>([
  ["a string after the table's end", file(sheet(one), "<sst><si><t>a</t></si></sst><si><t>late</t></si>"), /^\["XlsxInvalid"/],
  ["a cell in the deepest place", file(`<a>`.repeat(252) + `<sheetData>${one}</sheetData>` + `</a>`.repeat(252)), /^\[\{/],
  ["and one tag deeper", file(`<a>`.repeat(253) + `<sheetData>${one}</sheetData>` + `</a>`.repeat(253)), /nested too deep/],
  ["a string in the deepest place", file(sheet(one), `<sst>${`<a>`.repeat(253)}<si><t>a</t></si>${`</a>`.repeat(253)}</sst>`), /^\[\{/],
  ["and one tag deeper", file(sheet(one), `<sst>${`<a>`.repeat(254)}<si><t>a</t></si>${`</a>`.repeat(254)}</sst>`), /nested too deep/],
])("%s", async (_, f, is) => {
  for (const piece of [undefined, 1, 7]) expect(await outcome(f, piece)).toMatch(is);
});

it("the longest token, packed or not", async () => {
  const MAX = 1 << 20;
  const x = (n: number) => "x".repeat(n);
  const at: Array<[string, (n: number) => Uint8Array]> = [0, 8].flatMap((method): Array<[string, (n: number) => Uint8Array]> => [
    [`a tag (method ${method})`, (n) => file(sheet(`<row a="${x(n - 11)}"/>${one.replace("<row", '<row r="2"').replace("A1", "A2")}`), SST, method)],
    [`a comment (method ${method})`, (n) => file(sheet(`<!--${x(n - 7)}-->${one}`), SST, method)],
    [`a text that is no cell's (method ${method})`, (n) => file(sheet(`${x(n)}${one}`), SST, method)],
    [`a CDATA (method ${method})`, (n) => file(sheet(`<![CDATA[${x(n - 12)}]]>${one}`), SST, method)],
  ]);
  for (const [name, make] of at) for (const piece of [undefined, 100_000]) {
    expect([name, await outcome(make(MAX), piece)]).toEqual([name, expect.stringMatching(/^\[\{/)]);
    expect([name, await outcome(make(MAX + 1), piece)]).toEqual([name, expect.stringContaining("too long")]);
  }
  // A string's own maximum is looked at after its token's.
  for (const method of [0, 8]) for (const piece of [undefined, 100_000]) {
    const text = async (t: string) => outcome(file(sheet(one), `<sst><si><t>${t}</t></si></sst>`, method), piece);
    expect(await text(x(32_768))).toContain('{"limit":"text","max":32767}');
    expect(await text(x(300_000))).toContain('{"limit":"text","max":32767}');
    expect(await text("&#x0041;".repeat(32_767))).toMatch(/^\[\{/);
    expect(await text(x(MAX + 1))).toContain("too long");
  }
});

it("bytes that are not UTF-8, at the start and far from it", async () => {
  for (const n of [0, 50_000]) for (const method of [0, 8]) {
    const bad = new TextEncoder().encode(sheet("<row/>".repeat(n) + "<row a='\u00e9'/>"));
    bad[bad.indexOf(0xc3) + 1] = 0x28;
    const f = zip(changed({ sheets: [one] } satisfies Book, { [SHEET]: { data: bad, method } }));
    for (const piece of [undefined, 7]) expect(await outcome(f, piece)).toBe('["XlsxUnsupported",{"format":"XML that is not UTF-8"}]');
  }
});
