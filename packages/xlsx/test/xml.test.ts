// The XML against a parser that others wrote (saxes), whatever the pieces it comes in.
import { SaxesParser } from "saxes";
import { expect, it } from "vitest";
import { attr, Xml } from "../src/xml.ts";
import { bytes } from "./make.ts";

type Event = [string, string, string?];
/** Text that comes in pieces (around a comment, a `CDATA`) is one. */
const joined = (events: Event[]) => events.reduce<Event[]>((out, e) => {
  const last = out.at(-1);
  if (e[0] === "text" && last?.[0] === "text") last[1] += e[1];
  else if (e[0] !== "text" || e[1]) out.push([...e]);
  return out;
}, []);
const NAMES = ["a", "id", "t", "s"];
const listed = (get: (name: string) => string | undefined) => JSON.stringify(NAMES.map((n) => get(n) ?? null));

function theirs(xml: string): Event[] {
  const out: Event[] = [];
  const p = new SaxesParser();
  let depth = 0;
  p.on("opentag", (t) => ++depth && out.push(["open", t.name.slice(t.name.indexOf(":") + 1), listed((n) => t.attributes[n] as string | undefined)]));
  p.on("closetag", (t) => depth-- && out.push(["close", t.name.slice(t.name.indexOf(":") + 1)]));
  p.on("text", (t) => void (depth && out.push(["text", t])));
  p.on("cdata", (t) => out.push(["text", t]));
  p.on("error", (e) => { throw e; });
  p.write(xml).close();
  return joined(out);
}
function ours(xml: string, piece: number): Event[] {
  const out: Event[] = [];
  const p = new Xml("x", { open: (n, a) => out.push(["open", n, listed((k) => attr(a, k))]), close: (n) => out.push(["close", n]), text: (t) => out.push(["text", t]) });
  const all = bytes(xml);
  for (let i = 0; i < all.length; i += piece) {
    p.write(all.subarray(i, i + piece));
    p.run();
  }
  p.end();
  return joined(out);
}

let seed = 237;
const random = (n: number) => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) >> 8) % n;
const pick = <T>(xs: readonly T[]): T => xs[random(xs.length)]!;
const TEXT = ["a", " ", "\n", "\r\n", "\r", "é", "課", "😀", "&amp;", "&lt;", "&gt;", "&quot;", "&apos;", "&#x0A;", "&#13;", "&#x1F600;", "&#233;", "_x000D_", ">", "'", '"', "x=y"];
const text = (n: number, not = "") => Array.from({ length: random(n) }, () => pick(TEXT)).filter((c) => c !== not).join("");
function element(depth: number): string {
  const name = pick(["c", "x:row", "v", "is"]);
  const space = () => pick([" ", "\n", "  "]);
  const attrs = NAMES.filter(() => random(2)).sort(() => random(3) - 1).map((n) => {
    const q = pick(['"', "'"]);
    // (A line break as it is in an attribute is a space to XML: our values have none.)
    return `${space()}${n}${pick(["", " "])}=${pick(["", " "])}${q}${text(5, q).replace(/[\r\n]/g, "")}${q}`;
  }).join("");
  if (!random(4)) return `<${name}${attrs}${pick(["", " "])}/>`;
  const inside = Array.from({ length: random(5) }, () => pick([() => text(6), () => (depth < 5 ? element(depth + 1) : ""), () => `<!-- a <b> ${pick(["", "- ", "é"])}-->`, () => `<![CDATA[<&;>${pick(["", "]]", "é]", "]"])} ]]>`, () => `<?x a > b ?>`])()).join("");
  return `<${name}${attrs}>${inside}</${name}${pick(["", " "])}>`;
}

it("the same tags, attributes and text, for any document and any piece", () => {
  for (let i = 0; i < 400; i++) {
    const xml = `${pick(["", '<?xml version="1.0" encoding="UTF-8"?>\n', "\uFEFF<?xml version='1.0'?>", "<!---->"])}${element(0)}${pick(["", "\n", "<!---->", "<!-- end -->\n"])}`;
    const is = theirs(xml);
    for (const piece of [1, 7, xml.length * 4]) expect([xml, ours(xml, piece)]).toEqual([xml, is]);
  }
});
