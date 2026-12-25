// The parts that say what a workbook has: its relationships, its sheets, and which of its cell formats are dates.
import { builtIn, Shows, showsOf } from "./dates.ts";
import { invalid, tooLarge, unsupported } from "./errors.ts";
import { Xml, type Handler, type Budget } from "./xml.ts";
import type { Part, Zip } from "./zip.ts";

/** About as many as Excel takes (65,490 formats of cells). */
const MAX_FORMATS = 65_536;
/** Of a sheet's name (Excel: 31) and of a relationship's id. */
const MAX_NAME = 255;
/** Of a number format's code (Excel: 255). */
const MAX_CODE = 1_024;

export interface SheetPart {
  readonly name: string;
  readonly index: number;
  readonly hidden: boolean;
  /** Undefined: the file has none for it, or gave it to a sheet before. It is refused if it is asked for. */
  readonly part: Part | undefined;
}

/** Reads a whole part. */
export async function parse(zip: Zip, part: Part, on: Handler, tags: Budget, xml = new Xml(part.name, on, tags)): Promise<void> {
  for await (const bytes of zip.content(part)) {
    xml.write(bytes);
    xml.run();
  }
  xml.end();
}

interface Relation {
  /** The end of its type's address, which the strict variant shares. */
  readonly kind: string;
  /** The part, unless it is outside of the file. */
  readonly target?: string;
}

/** The relationships of the part `of` (`""`: the file's) that lead to one of `kinds`. */
async function relations(zip: Zip, of: string, kinds: readonly string[], take: (p: Part) => Part, tags: Budget, max: number): Promise<Map<string, Relation>> {
  const slash = of.lastIndexOf("/") + 1;
  const found = new Map<string, Relation>();
  const part = zip.parts.get(`${of.slice(0, slash)}_rels/${of.slice(slash)}.rels`.toLowerCase());
  if (!part) return found;
  await parse(zip, take(part), {
    open(name, attr) {
      if (name !== "Relationship") return;
      const type = attr("Type") ?? "";
      // (Ours, and not the end of its text.)
      const kind = kinds.find((k) => type.endsWith(`/${k}`));
      const id = attr("Id") ?? "";
      if (!kind || !id || id.length > MAX_NAME) return;
      const target = attr("Target") ?? "";
      if (target.length > 1024) throw invalid("a relationship leads nowhere", part.name);
      found.set(id, { kind, ...(attr("TargetMode") === "External" ? {} : { target: resolve(of.slice(0, slash), target) }) });
      if (found.size > max) throw tooLarge("parts", max);
    },
    close() {},
    text() {},
  }, tags);
  return found;
}

function resolve(dir: string, target: string): string {
  const out: string[] = [];
  for (const s of (target.startsWith("/") ? target : dir + target).split("/")) {
    if (s === "..") out.pop();
    else if (s && s !== ".") out.push(s);
  }
  return out.join("/");
}
function partOf(zip: Zip, target: string | undefined): Part | undefined {
  if (target === undefined) return undefined;
  const there = zip.parts.get(target.toLowerCase());
  if (there || !target.includes("%")) return there;
  try {
    return zip.parts.get(decodeURIComponent(target).toLowerCase());
  } catch {
    return undefined;
  }
}

const SHEET = "worksheet";
/** Tabs without cells, or with those of a macro. */
const OTHER = new Set(["chartsheet", "dialogsheet", "xlMacrosheet", "xlIntlMacrosheet"]);
const KINDS = [SHEET, ...OTHER, "sharedStrings", "styles"];
const yes = (x: string | undefined) => x === "1" || x === "true";

export interface Workbook {
  /** Its own part's name. */
  readonly name: string;
  readonly sheets: SheetPart[];
  readonly from1904: boolean;
  readonly strings: Part | undefined;
  readonly styles: Part | undefined;
}

export async function readWorkbook(zip: Zip, take: (p: Part) => Part, tags: Budget, max: number): Promise<Workbook> {
  const [root] = (await relations(zip, "", ["officeDocument"], take, tags, max)).values();
  const target = root?.target ?? "xl/workbook.xml";
  if (/\.bin$/i.test(target)) throw unsupported("xlsb");
  const part = partOf(zip, target);
  if (!part) throw zip.parts.has("mimetype") && zip.parts.has("content.xml") ? unsupported("ods") : invalid("it has no workbook");
  const rels = await relations(zip, part.name, KINDS, take, tags, max);

  const sheets: SheetPart[] = [];
  const parts = new Set<Part>();
  let [from1904, index, seen] = [false, 0, false];
  await parse(zip, take(part), {
    open(name, attr) {
      if (!seen && name !== "workbook") throw invalid("it is not a workbook", part.name);
      seen = true;
      if (name === "workbookPr") from1904 = yes(attr("date1904"));
      if (name !== "sheet") return;
      const title = attr("name") ?? "";
      if (title.length > MAX_NAME) throw invalid("a sheet's name is too long", part.name);
      const rel = rels.get(attr("id", true) ?? "");
      const at = index++;
      // (Not the parts that are there: some tabs have none, such as those of macros.)
      if (index > max) throw tooLarge("parts", max);
      if (rel && OTHER.has(rel.kind)) return;
      const there = rel?.kind === SHEET ? partOf(zip, rel.target) : undefined;
      const its = there && !parts.has(there) ? there : undefined;
      if (its) parts.add(its);
      sheets.push({ name: title, index: at, hidden: (attr("state") ?? "visible") !== "visible", part: its });
    },
    close() {},
    text() {},
  }, tags);
  const only = (kind: string) => partOf(zip, [...rels.values()].find((r) => r.kind === kind)?.target);
  return { name: part.name, sheets, from1904, strings: only("sharedStrings"), styles: only("styles") };
}

/**
 * What each cell format (`s="3"`) shows. Only the formats in `<numFmts>` are the cells': those of a `<dxf>` (conditional
 * formatting, tables) have numbers of their own, which some programs start at 164 too.
 */
export async function readStyles(zip: Zip, part: Part, tags: Budget, max: number): Promise<Shows[]> {
  const formats = new Map<number, Shows>();
  const cells: number[] = [];
  let [declared, inside] = [0, ""];
  await parse(zip, part, {
    open(name, attr) {
      if (name === "cellXfs" || name === "numFmts") inside = name;
      else if (name === "numFmt" && inside === "numFmts") {
        if (++declared > max) throw tooLarge("numberFormats", max);
        const code = attr("formatCode") ?? "";
        if (code.length > MAX_CODE) throw invalid("a number format is too long", part.name);
        formats.set(Number(attr("numFmtId") ?? 0), showsOf(code));
      } else if (name === "xf" && inside === "cellXfs" && cells.push(Number(attr("numFmtId") ?? 0)) > MAX_FORMATS) throw tooLarge("cellFormats", MAX_FORMATS);
    },
    close(name) {
      if (name === inside) inside = "";
    },
    text() {},
  }, tags);
  return cells.map((id) => formats.get(id) ?? builtIn(id));
}
