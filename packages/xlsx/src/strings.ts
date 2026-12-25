// The shared strings: the file's table of texts, which its cells name by number. Kept in UTF-8 outside of the heap of
// JavaScript, and each made a string only when a cell has it.
import { invalid, tooLarge } from "./errors.ts";
import { decode, type Handler, type Budget } from "./xml.ts";

/** Excel's own maximum for a cell. */
export const MAX_TEXT = 32_767;
/** As written, each character an escape (`_x000D_`). */
const MAX_RAW = MAX_TEXT * 7;
const BLOCK = 1 << 20;
const PER_BLOCK = 1 << 16;
const encoder = new TextEncoder();
const NOTHING = new Uint8Array(0);
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** The four digits of `_x000D_` from `i`; NaN: they are not. */
function hex(s: string, i: number): number {
  let n = 0;
  for (const end = i + 4; i < end; i++) {
    const c = s.charCodeAt(i);
    n = n * 16 + (c >= 48 && c <= 57 ? c - 48 : (c | 32) >= 97 && (c | 32) <= 102 ? (c | 32) - 87 : Number.NaN);
  }
  return n;
}
/** A text of a cell from what its XML holds: `_x000D_` is a character that XML cannot have, `_x005F_` the `_` of one that is text. */
export function unescape(raw: string, tags?: Budget): string {
  let text = raw;
  let i = raw.indexOf("_x");
  if (i >= 0) {
    let [from, half] = [0, false];
    text = "";
    while (i >= 0) {
      const c = raw.charCodeAt(i + 6) === 95 ? hex(raw, i + 2) : Number.NaN;
      if (c >= 0) {
        text += raw.slice(from, i) + String.fromCharCode(c);
        half ||= c >= 0xd800 && c <= 0xdfff;
        from = i + 7;
      }
      i = raw.indexOf("_x", c >= 0 ? from : i + 1);
    }
    text += raw.slice(from);
    // (A half of a pair alone, which no text has, is U+FFFD. It takes as long as a tag, so it counts as one.)
    if (half) {
      tags?.spend(1);
      text = decoder.decode(encoder.encode(text));
    }
  }
  if (text.length > MAX_TEXT) throw tooLarge("text", MAX_TEXT);
  return text;
}
export function append(text: string, more: string): string {
  if (text.length + more.length > MAX_RAW) throw tooLarge("text", MAX_TEXT);
  return text + more;
}

export class Strings {
  count = 0;
  private blocks: Uint8Array[] = [];
  /** Where each ends. */
  private ends: Uint32Array[] = [];
  private used = 0;

  constructor(private readonly max: number) {}

  /** What they hold: their bytes, and 4 for each. */
  get bytes(): number {
    return this.used + this.count * 4;
  }

  add(text: string): void {
    const b = text ? encoder.encode(text) : NOTHING;
    if (this.bytes + b.length + 4 > this.max) throw tooLarge("sharedStringsBytes", this.max);
    for (let i = 0; i < b.length; ) {
      const at = this.used % BLOCK;
      if (at === 0) this.blocks.push(new Uint8Array(BLOCK));
      const n = Math.min(BLOCK - at, b.length - i);
      this.blocks.at(-1)!.set(n === b.length ? b : b.subarray(i, i + n), at);
      this.used += n;
      i += n;
    }
    if (this.count % PER_BLOCK === 0) this.ends.push(new Uint32Array(PER_BLOCK));
    this.ends.at(-1)![this.count++ % PER_BLOCK] = this.used;
  }

  private end(i: number): number {
    return i < 0 ? 0 : this.ends[Math.floor(i / PER_BLOCK)]![i % PER_BLOCK]!;
  }

  /** The bytes of the text `i`. */
  size(i: number): number {
    return this.end(i) - this.end(i - 1);
  }

  get(i: number): string {
    const [from, to] = [this.end(i - 1), this.end(i)];
    const block = Math.floor(from / BLOCK);
    const at = from % BLOCK;
    if (at + to - from <= BLOCK) return from === to ? "" : decoder.decode(this.blocks[block]!.subarray(at, at + to - from));
    const b = new Uint8Array(to - from);
    b.set(this.blocks[block]!.subarray(at));
    b.set(this.blocks[block + 1]!.subarray(0, to - (block + 1) * BLOCK), BLOCK - at);
    return decoder.decode(b);
  }

  free(): void {
    this.blocks = [];
    this.ends = [];
    this.used = this.count = 0;
  }
}

/** The text of a `<si>` or an `<is>`: its `<t>`s, those of rich text too, without the phonetic ones (`<rPh>`). */
export class Text {
  value = "";
  private inside = false;
  private phonetic = false;
  open(name: string): void {
    if (name === "rPh") this.phonetic = true;
    else if (name === "t") this.inside = !this.phonetic;
  }
  close(name: string): void {
    if (name === "rPh") this.phonetic = false;
    else if (name === "t") this.inside = false;
  }
  text(more: string): void {
    if (this.inside) this.value = append(this.value, more);
  }
}

const WHOLE = /<si><t(?: xml:space="preserve")?>([^<]*)<\/t><\/si>/y;

export function stringsHandler(strings: Strings, part: string, tags?: Budget): Handler {
  let root = false;
  let si: Text | undefined;
  return {
    open(name) {
      if (!root) {
        if (name !== "sst") throw invalid("it is not a table of strings", part);
        root = true;
      } else if (si) si.open(name);
      else if (name === "si") si = new Text();
    },
    close(name) {
      if (name === "si" && si) {
        strings.add(unescape(si.value, tags));
        si = undefined;
      } else si?.close(name);
    },
    text: (more) => si?.text(more),
    whole(buf, at) {
      if (!root || si) return 0;
      WHOLE.lastIndex = at;
      const m = WHOLE.exec(buf);
      // (A longer one may be a token that is refused, or many escapes: that is for the calls above to say.)
      if (!m || m[1]!.length > MAX_RAW) return 0;
      tags?.spend(2);
      strings.add(unescape(decode(m[1]!, part, tags), tags));
      return WHOLE.lastIndex;
    },
  };
}
