// The XML of a spreadsheet's parts, in pieces cut anywhere. Not all of XML: no `DOCTYPE`, so no entities of the file's own,
// and UTF-8 alone. Names come without their prefix.
//
// What outlives its token is decided here, and nowhere else. A piece of a string of 13 characters or more is, to V8, a view of
// it that keeps all of it alive, and what a token is cut from is up to 5 MiB. So every string that leaves this file is a copy
// (`own`): a name, a text, an attribute's value. The one exception is `whole`, which gets the piece itself: what it takes out
// of it is used before it returns, or copied there.
import { invalid, tooLarge, unsupported } from "./errors.ts";

/** The value of a tag's attribute, whatever its place and quotes; `prefixed`: with a namespace's prefix, whichever (`r:id`). */
export type Attr = (name: string, prefixed?: boolean) => string | undefined;

export interface Handler {
  /** `attr`: of this tag, until `open` returns. A tag that closes itself is followed by its `close`. */
  open(name: string, attr: Attr): void;
  close(name: string): void;
  /** Text between two tags, whole and decoded. */
  text(text: string): void;
  /**
   * At a `<` inside of the root, before anything else: takes an element that is whole in `buf`, in the form that programs write
   * it, and answers where it ends; 0: not one. It has one level of tags in it, at most. What it does is what the calls above
   * would have done, for less than half of the time: it counts what it takes, too (`tags`).
   */
  whole?(buf: string, at: number): number;
}

/** A tag, a comment or a text longer than this is refused (a cell's text has 32,767 characters at most). */
const MAX_TOKEN = 1 << 20;
const MAX_DEPTH = 256;
/** Of a tag, with its prefix. */
const MAX_NAME = 255;
const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/**
 * The same text, as a string of its own. A view can only be of a string that is one piece, so V8 makes one of the two that are
 * joined here, and that copy is all that the result keeps. (Through UTF-8 and back it takes seven times as long. If V8 stops
 * doing this, "memory does not follow the file" in test/work.test.ts fails.)
 */
export const own = (text: string): string => (text.length < 13 ? text : ` ${text}`.slice(1));

/** What a file has left of a limit on a sum over its parts: `tags` (its tags, comments, entities, and what else takes as long), `totalRowBytes`. */
export class Budget {
  private left: number;
  constructor(private readonly limit: string, private readonly max: number) {
    this.left = max;
  }
  spend(n: number): void {
    if ((this.left -= n) < 0) throw tooLarge(this.limit, this.max);
  }
}

/** XML's one end of a line for the three there are. It takes as long as a tag, so it counts as one. */
function lines(s: string, tags?: Budget): string {
  if (!s.includes("\r")) return s;
  tags?.spend(1);
  return s.replace(/\r\n?/g, "\n");
}

/** The five entities and the numbers; what a `&` of anything else means, the file cannot say. */
export function decode(s: string, part: string, tags?: Budget): string {
  s = lines(s, tags);
  if (!s.includes("&")) return s;
  let n = 0;
  const text = s.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|([a-z]{2,4}));|&/gi, (_, hex?: string, dec?: string, name?: string) => {
    const code = hex !== undefined ? Number.parseInt(hex, 16) : dec !== undefined ? Number(dec) : -1;
    const c = code >= 0 ? (code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : undefined) : name !== undefined ? NAMED[name] : undefined;
    if (c === undefined) throw invalid("its XML has an entity that is not XML's own", part);
    n++;
    return c;
  });
  tags?.spend(n);
  return text;
}

/** The attributes of one tag at a time: gone over once, when the first is asked for, and never back. */
class Attrs {
  private text = "";
  /** Where the name and the value of each start and end, once they are looked for: one list for all tags. */
  private readonly found: number[] = [];
  /** How much of it is this tag's; -1: they were not looked for yet. */
  private n = -1;

  constructor(private readonly part: string, private readonly tags: Budget | undefined) {}

  /** `text`: the tag after its name. */
  of(text: string): Attr {
    this.text = text;
    this.n = -1;
    return this.get;
  }

  private readonly get: Attr = (name, prefixed = false) => {
    const { text, found } = this;
    if (this.n < 0) this.look();
    for (let i = 0; i < this.n; i += 4) {
      const [a, at] = [found[i]!, found[i + 1]! - name.length];
      if ((prefixed ? at - 1 > a && text.charCodeAt(at - 1) === 58 : at === a) && text.startsWith(name, at)) return own(decode(text.slice(found[i + 2], found[i + 3]), this.part, this.tags));
    }
    return undefined;
  };

  private look(): void {
    const { text, found } = this;
    this.n = 0;
    for (let i = 0; i < text.length; ) {
      // The name, from the first character to the last that is not a space.
      let [a, b] = [-1, 0];
      for (let c: number; (c = text.charCodeAt(i)) !== 61; i++) {
        if (Number.isNaN(c)) return;
        if (c <= 32) continue;
        if (a < 0) a = i;
        b = i + 1;
      }
      do i++; while (text.charCodeAt(i) <= 32);
      const quote = text.charCodeAt(i);
      if (quote !== 34 && quote !== 39) return;
      const from = ++i;
      while (i < text.length && text.charCodeAt(i) !== quote) i++;
      if (i === text.length) return;
      if (a >= 0) {
        found[this.n++] = a;
        found[this.n++] = b;
        found[this.n++] = from;
        found[this.n++] = i;
      }
      i++;
    }
  }
}

const local = (name: string) => name.slice(name.indexOf(":") + 1);

export class Xml {
  /** Set by a handler: `run` stops after the tag, and goes on when it is called again. */
  paused = false;
  private readonly utf8 = new TextDecoder("utf-8", { fatal: true });
  private buf = "";
  /** The token's start, and how far its end was looked for; the quote that is open there. */
  private at = 0;
  private seek = 0;
  private quote = 0;
  private readonly names: string[] = [];
  private seen = false;
  private readonly attrs: Attrs;

  /** `tags`: absent where they were counted before. */
  constructor(private readonly part: string, private readonly on: Handler, private readonly tags?: Budget) {
    this.attrs = new Attrs(part, tags);
  }

  write(bytes: Uint8Array): void {
    let more: string;
    try {
      more = this.utf8.decode(bytes, { stream: true });
    } catch {
      throw unsupported("XML that is not UTF-8");
    }
    // What was read before goes: it is never longer than a token.
    this.buf = this.buf.slice(this.at) + more;
    this.seek -= this.at;
    this.at = 0;
  }

  /** Every token that is whole. False: a handler stopped it. */
  run(): boolean {
    this.paused = false;
    while (this.token()) if (this.paused) return false;
    this.fits(this.buf.length);
    return true;
  }

  /** After the last piece. */
  end(): void {
    try {
      this.utf8.decode();
    } catch {
      throw unsupported("XML that is not UTF-8");
    }
    if (this.names.length || !this.seen || this.buf.slice(this.at).trim()) throw invalid("its XML ends too early", this.part);
  }

  private token(): boolean {
    const { buf, at } = this;
    if (at >= buf.length) return false;
    if (buf.charCodeAt(at) !== 60) {
      const lt = buf.indexOf("<", Math.max(at, this.seek));
      if (lt < 0) {
        this.seek = buf.length;
        return false;
      }
      this.next(lt);
      if (this.names.length) this.on.text(own(decode(buf.slice(at, lt), this.part, this.tags)));
      else if (/\S/.test(buf.slice(at, lt))) throw invalid("its XML has text outside of its root", this.part);
      return true;
    }
    // (Where it could not be read tag by tag, it is not read whole.)
    const whole = this.names.length > 0 && this.names.length + 2 <= MAX_DEPTH ? this.on.whole?.(buf, at) : 0;
    if (whole) {
      this.next(whole);
      return true;
    }
    const c = buf.charCodeAt(at + 1);
    if (Number.isNaN(c)) return false;
    if (c === 33 || c === 63) return this.special(c === 63);
    // To the `>` that no quote holds.
    let [i, quote] = [Math.max(at + 1, this.seek), this.quote];
    for (; i < buf.length; i++) {
      const k = buf.charCodeAt(i);
      if (quote) {
        if (k === quote) quote = 0;
      } else if (k === 62) break;
      else if (k === 34 || k === 39) quote = k;
    }
    if (i >= buf.length) {
      [this.seek, this.quote] = [i, quote];
      return false;
    }
    this.next(i + 1);
    if (c !== 47) this.tags?.spend(1);
    if (c === 47) this.shut(buf.slice(at + 2, i).trimEnd());
    else {
      const empty = buf.charCodeAt(i - 1) === 47;
      const stop = empty ? i - 1 : i;
      let n = at + 1;
      while (n < stop && buf.charCodeAt(n) > 32) n++;
      if (n - at - 1 > MAX_NAME) throw invalid("its XML has a tag whose name is too long", this.part);
      const name = own(buf.slice(at + 1, n));
      if (!name || (!this.names.length && this.seen)) throw invalid("its XML is damaged", this.part);
      this.seen = true;
      if (this.names.push(name) > MAX_DEPTH) throw invalid("its XML is nested too deep", this.part);
      this.on.open(local(name), this.attrs.of(buf.slice(n, stop)));
      if (empty) this.shut(name);
    }
    return true;
  }

  private shut(name: string): void {
    if (this.names.pop() !== name) throw invalid("its XML is damaged", this.part);
    this.on.close(local(name));
  }

  /** `<?…?>`, `<!--…-->` and `<![CDATA[…]]>`; a `DOCTYPE` is refused. */
  private special(instruction: boolean): boolean {
    const { buf, at } = this;
    if (!instruction && ((buf.length < at + 4 && "<!--".startsWith(buf.slice(at))) || (buf.length < at + 9 && "<![CDATA[".startsWith(buf.slice(at))))) return false;
    const cdata = buf.startsWith("<![CDATA[", at);
    if (!instruction && !cdata && !buf.startsWith("<!--", at)) throw invalid("its XML has a DOCTYPE or another declaration", this.part);
    const close = instruction ? "?>" : cdata ? "]]>" : "-->";
    const end = buf.indexOf(close, Math.max(at + (instruction ? 2 : cdata ? 9 : 4), this.seek - 2));
    if (end < 0) {
      this.seek = buf.length;
      return false;
    }
    this.next(end + close.length);
    this.tags?.spend(1);
    if (instruction) {
      const encoding = /^<\?xml\s/.test(buf.slice(at, at + 6)) ? this.attrs.of(buf.slice(at + 5, end))("encoding") : undefined;
      if (encoding !== undefined && !/^(?:utf-?8|us-ascii)$/i.test(encoding)) throw unsupported("XML that is not UTF-8");
    } else if (cdata) {
      if (!this.names.length) throw invalid("its XML has text outside of its root", this.part);
      this.on.text(own(lines(buf.slice(at + 9, end), this.tags)));
    }
    return true;
  }

  /** Of a token that is whole, and of one that is not yet: the same files pass, whatever the pieces they come in. */
  private fits(end: number): void {
    if (end - this.at > MAX_TOKEN) throw invalid("its XML has a tag or a text that is too long", this.part);
  }

  private next(at: number): void {
    this.fits(at);
    this.at = at;
    this.seek = at;
    this.quote = 0;
  }
}
