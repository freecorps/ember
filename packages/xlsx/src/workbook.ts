// The parts that say what a workbook has: its relationships, its sheets, and which of its cell formats are dates.
import { builtIn, Shows, showsOf } from "./dates.ts";
import { invalid, tooLarge, unsupported } from "./errors.ts";
import { attr, Xml, type Handler } from "./xml.ts";
import type { Part, Zip } from "./zip.ts";

/** About as many as Excel takes (65,490 formats of cells). */
const MAX_FORMATS = 65_536;
/** Of a sheet's name (Excel: 31) and of a relationship's id. */
const MAX_NAME = 255;
/** Of a number format (Excel: 255). */
const MAX_CODE = 1_024;

export interface SheetPart {
  readonly name: string;
  readonly index: number;
  readonly hidden: boolean;
  readonly part: Part;
}

/** Reads a whole part. */
export async function parse(zip: Zip, part: Part, on: Handler, xml = new Xml(part.name, on)): Promise<void> {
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
async function relations(zip: Zip, of: string, kinds: ReadonlySet<string>, take: (p: Part) => Part): Promise<Map<string, Relation>> {
  const slash = of.lastIndexOf("/") + 1;
  const found = new Map<string, Relation>();
  const part = zip.parts.get(`${of.slice(0, slash)}_rels/${of.slice(slash)}.rels`.toLowerCase());
  if (!part) return found;
  await parse(zip, take(part), {
    open(name, attrs) {
      if (name !== "Relationship") return;
      const type = attr(attrs, "Type") ?? "";
      const kind = type.slice(type.lastIndexOf("/") + 1);
      const id = attr(attrs, "Id") ?? "";
      if (!kinds.has(kind) || !id || id.length > MAX_NAME) return;
      const target = attr(attrs, "Target") ?? "";
      if (target.length > 1024) throw invalid("a relationship leads nowhere", part.name);
      found.set(id, { kind, ...(attr(attrs, "TargetMode") === "External" ? {} : { target: resolve(of.slice(0, slash), target) }) });
      if (found.size > zip.parts.size) throw invalid("it has more relationships than parts", part.name);
    },
    close() {},
    text() {},
  });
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
const KINDS = new Set([SHEET, ...OTHER, "sharedStrings", "styles"]);
const yes = (x: string | undefined) => x === "1" || x === "true";

export interface Workbook {
  readonly sheets: SheetPart[];
  readonly from1904: boolean;
  readonly strings: Part | undefined;
  readonly styles: Part | undefined;
}

export async function readWorkbook(zip: Zip, take: (p: Part) => Part): Promise<Workbook> {
  const [root] = (await relations(zip, "", new Set(["officeDocument"]), take)).values();
  const target = root?.target ?? "xl/workbook.xml";
  if (/\.bin$/i.test(target)) throw unsupported("xlsb");
  const part = partOf(zip, target);
  if (!part) throw zip.parts.has("mimetype") && zip.parts.has("content.xml") ? unsupported("ods") : invalid("it has no workbook");
  const rels = await relations(zip, part.name, KINDS, take);

  const sheets: SheetPart[] = [];
  const parts = new Set<Part>();
  let [from1904, index, seen] = [false, 0, false];
  await parse(zip, take(part), {
    open(name, attrs) {
      if (!seen && name !== "workbook") throw invalid("it is not a workbook", part.name);
      seen = true;
      if (name === "workbookPr") from1904 = yes(attr(attrs, "date1904"));
      if (name !== "sheet") return;
      const title = attr(attrs, "name") ?? "";
      if (title.length > MAX_NAME) throw invalid("a sheet's name is too long", part.name);
      const rel = rels.get(attr(attrs, "id", true) ?? "");
      const at = index++;
      if (rel && OTHER.has(rel.kind)) return;
      const its = rel?.kind === SHEET ? partOf(zip, rel.target) : undefined;
      if (!its || parts.has(its)) throw invalid("a sheet has no part of its own", part.name);
      parts.add(its);
      sheets.push({ name: title, index: at, hidden: (attr(attrs, "state") ?? "visible") !== "visible", part: its });
    },
    close() {},
    text() {},
  });
  const only = (kind: string) => partOf(zip, [...rels.values()].find((r) => r.kind === kind)?.target);
  return { sheets, from1904, strings: only("sharedStrings"), styles: only("styles") };
}

/**
 * What each cell format (`s="3"`) shows. Only the formats in `<numFmts>` are the cells': those of a `<dxf>` (conditional
 * formatting, tables) have numbers of their own, which some programs start at 164 too.
 */
export async function readStyles(zip: Zip, part: Part): Promise<Shows[]> {
  const formats = new Map<number, Shows>();
  const cells: number[] = [];
  let inside = "";
  await parse(zip, part, {
    open(name, attrs) {
      if (name === "cellXfs" || name === "numFmts") inside = name;
      else if (name === "numFmt" && inside === "numFmts") {
        const code = attr(attrs, "formatCode") ?? "";
        if (code.length > MAX_CODE) throw invalid("a number format is too long", part.name);
        formats.set(Number(attr(attrs, "numFmtId") ?? 0), showsOf(code));
        if (formats.size > MAX_FORMATS) throw tooLarge("numberFormats", MAX_FORMATS);
      } else if (name === "xf" && inside === "cellXfs" && cells.push(Number(attr(attrs, "numFmtId") ?? 0)) > MAX_FORMATS) throw tooLarge("cellFormats", MAX_FORMATS);
    },
    close(name) {
      if (name === inside) inside = "";
    },
    text() {},
  });
  return cells.map((id) => formats.get(id) ?? builtIn(id));
}
