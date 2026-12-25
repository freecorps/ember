// The XML of a spreadsheet's parts, in pieces cut anywhere. Not all of XML: no `DOCTYPE`, so no entities of the file's own,
// and UTF-8 alone. Names come without their prefix.
import { invalid, unsupported } from "./errors.ts";

export interface Handler {
  /** `attrs`: the tag after its name (`attr`). A tag that closes itself is followed by its `close`. */
  open(name: string, attrs: string): void;
  close(name: string): void;
  /** Text between two tags, whole and decoded. */
  text(text: string): void;
  /**
   * At a `<`, before anything else: takes an element that is whole in `buf`, in the form that programs write it, and answers
   * where it ends; 0: not one. What it does is what the calls above would have done, for less than half of the time.
   */
  whole?(buf: string, at: number): number;
}

/** A tag, a comment or a text longer than this is refused (a cell's text has 32,767 characters at most). */
const MAX_TOKEN = 1 << 20;
const MAX_DEPTH = 256;
const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** The five entities and the numbers; what a `&` of anything else means, the file cannot say. */
export function decode(s: string, part: string): string {
  if (s.includes("\r")) s = s.replace(/\r\n?/g, "\n");
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|([a-z]{2,4}));|&/gi, (_, hex?: string, dec?: string, name?: string) => {
    const code = hex !== undefined ? Number.parseInt(hex, 16) : dec !== undefined ? Number(dec) : -1;
    const c = code >= 0 ? (code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : undefined) : name !== undefined ? NAMED[name] : undefined;
    if (c === undefined) throw invalid("its XML has an entity that is not XML's own", part);
    return c;
  });
}

/** The attribute `name` of a tag, whatever its place and quotes; `prefixed`: with a namespace's prefix, whichever (`r:id`). */
export function attr(attrs: string, name: string, prefixed = false): string | undefined {
  for (let i = 0; i < attrs.length; ) {
    const eq = attrs.indexOf("=", i);
    if (eq < 0) return undefined;
    let q = eq + 1;
    while (attrs.charCodeAt(q) <= 32) q++;
    const quote = attrs.charCodeAt(q);
    const end = quote === 34 ? attrs.indexOf('"', q + 1) : quote === 39 ? attrs.indexOf("'", q + 1) : -1;
    if (end < 0) return undefined;
    let [a, b] = [i, eq];
    while (attrs.charCodeAt(a) <= 32) a++;
    while (b > a && attrs.charCodeAt(b - 1) <= 32) b--;
    if (prefixed) {
      const colon = attrs.lastIndexOf(":", b - 1);
      if (colon > a && b - colon - 1 === name.length && attrs.startsWith(name, colon + 1)) return decode(attrs.slice(q + 1, end), "");
    } else if (b - a === name.length && attrs.startsWith(name, a)) return decode(attrs.slice(q + 1, end), "");
    i = end + 1;
  }
  return undefined;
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
  private first = true;
  private readonly names: string[] = [];
  private seen = false;

  constructor(private readonly part: string, private readonly on: Handler) {}

  write(bytes: Uint8Array): void {
    let more: string;
    try {
      more = this.utf8.decode(bytes, { stream: true });
    } catch {
      throw this.first ? unsupported("XML that is not UTF-8") : invalid("its XML is not UTF-8", this.part);
    }
    // What was read before goes: it is never longer than a token.
    this.buf = this.buf.slice(this.at) + more;
    this.seek -= this.at;
    this.at = 0;
    this.first &&= this.buf.length === 0;
  }

  /** Every token that is whole. False: a handler stopped it. */
  run(): boolean {
    this.paused = false;
    while (this.token()) if (this.paused) return false;
    if (this.buf.length - this.at > MAX_TOKEN) throw invalid("its XML has a tag or a text that is too long", this.part);
    return true;
  }

  /** After the last piece. */
  end(): void {
    try {
      this.utf8.decode();
    } catch {
      throw invalid("its XML is not UTF-8", this.part);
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
      if (this.names.length) this.on.text(decode(buf.slice(at, lt), this.part));
      else if (/\S/.test(buf.slice(at, lt))) throw invalid("its XML has text outside of its root", this.part);
      return true;
    }
    const whole = this.on.whole?.(buf, at);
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
    if (c === 47) this.shut(buf.slice(at + 2, i).trimEnd());
    else {
      const empty = buf.charCodeAt(i - 1) === 47;
      const stop = empty ? i - 1 : i;
      let n = at + 1;
      while (n < stop && buf.charCodeAt(n) > 32) n++;
      const name = buf.slice(at + 1, n);
      if (!name || (!this.names.length && this.seen)) throw invalid("its XML is damaged", this.part);
      this.seen = true;
      if (this.names.push(name) > MAX_DEPTH) throw invalid("its XML is nested too deep", this.part);
      this.on.open(local(name), buf.slice(n, stop));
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
    if (instruction) {
      const encoding = /^<\?xml\s/.test(buf.slice(at, at + 6)) ? attr(buf.slice(at + 5, end), "encoding") : undefined;
      if (encoding !== undefined && !/^(?:utf-?8|us-ascii)$/i.test(encoding)) throw unsupported("XML that is not UTF-8");
    } else if (cdata) {
      if (!this.names.length) throw invalid("its XML has text outside of its root", this.part);
      this.on.text(buf.slice(at + 9, end).replace(/\r\n?/g, "\n"));
    }
    return true;
  }

  private next(at: number): void {
    this.at = at;
    this.seek = at;
    this.quote = 0;
  }
}
