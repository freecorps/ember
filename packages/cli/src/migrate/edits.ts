// Text edits over one source file. Every rewrite of the codemod is expressed as small, non-overlapping edits on the
// gaps around the nodes it keeps (`await ` removed, `Promise.all(` and `)` removed...), so rewrites of nested
// expressions compose without re-printing code: comments and formatting of everything else stay as they were.
// A rewrite that reorders code (`x.then(f)` → `f(x)`) is a `rearrange`: its output is literal text and source ranges,
// each range rendered with the edits made inside it (so the rewrites of `x` and `f` still compose); edits inside its
// range but outside every part are dropped with the text they edit. `renderWith` renders a range of the file with a
// second set of edits merged in (a function's synchronous copy: the file's rewrites plus the copy's own).

import ts from "typescript";

export interface Edit {
  start: number;
  end: number;
  text: string;
  /** Insertion order, to keep several insertions at one position in the order they were made. */
  seq: number;
  /** A rearrange: literal text and source ranges `[start, end)` (inside this edit's range), in output order. */
  parts?: ReadonlyArray<string | readonly [number, number]>;
  /** One of the two of a `wrap`: the piece they go around. */
  around?: readonly [number, number];
}

/** Insertion order across every `Edits` (edits of two sets merged by `renderWith` keep the order they were made in). */
let seq = 0;

export class Edits {
  readonly list: Edit[] = [];
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }

  replace(start: number, end: number, text: string): void {
    if (start > end || start < 0 || end > this.text.length) throw new Error(`bad edit range ${start}..${end}`);
    if (start === end && text === "") return;
    // The same edit twice (two passes reaching one node) is a no-op.
    if (this.list.some((e) => !e.parts && e.start === start && e.end === end && e.text === text && start !== end)) return;
    this.list.push({ start, end, text, seq: seq++ });
  }
  /** Takes away the edits of exactly `[start, end)`. */
  drop(start: number, end: number): void {
    for (let i = this.list.length; i--; ) if (this.list[i]!.start === start && this.list[i]!.end === end) this.list.splice(i, 1);
  }
  /** Puts `text` before whatever is written at `at`, where `[at, end)` starts. */
  prepend(at: number, text: string, all: readonly Edit[] = this.list): void {
    // (What a rearrange writes there is its own: it goes before the outermost.)
    const [outer] = all.filter((e) => e.parts && e.start === at).sort((x, y) => y.end - x.end || x.seq - y.seq);
    // (So does one that ends there: what it took out reached up to `at`.)
    const [before] = all.filter((e) => e.parts && e.start < at && e.end === at).sort((x, y) => x.start - y.start || x.seq - y.seq);
    if (outer) outer.parts = [text, ...outer.parts!];
    else if (before) before.parts = [...before.parts!, text];
    else this.list.push({ start: at, end: at, text, seq: -1 });
  }
  delete(start: number, end: number): void {
    this.replace(start, end, "");
  }
  insert(at: number, text: string): void {
    this.replace(at, at, text);
  }
  /** Puts `open` and `close` around `[start, end)`. Where another edit, made before or after, writes something else for a piece with all of it, there is nothing to go around: they go too. */
  wrap(start: number, end: number, open: string, close: string): void {
    const around = [start, end] as const;
    this.list.push({ start, end: start, text: open, seq: seq++, around }, { start: end, end, text: close, seq: seq++, around });
  }
  /** Replaces `[start, end)` with `parts`: literal text, or source ranges inside it rendered with their own edits. */
  rearrange(start: number, end: number, parts: ReadonlyArray<string | readonly [number, number]>): void {
    if (start >= end || start < 0 || end > this.text.length) throw new Error(`bad rearrange range ${start}..${end}`);
    for (const p of parts) if (typeof p !== "string" && (p[0] < start || p[1] > end || p[0] > p[1])) throw new Error(`rearrange part ${p[0]}..${p[1]} outside ${start}..${end}`);
    this.list.push({ start, end, text: "", seq: seq++, parts });
  }
  /** Whether [start, end) lies inside a range some edit replaces, or outside the parts a rearrange keeps (the code there is gone). */
  consumed(start: number, end: number): boolean {
    return this.list.some((e) => e.end > e.start && e.start <= start && end <= e.end && !e.parts?.some((p) => typeof p !== "string" && p[0] <= start && end <= p[1]));
  }
  /** Whether [start, end) is taken out, with nothing in its place. */
  deleted(start: number, end: number): boolean {
    return this.list.some((e) => !e.parts && e.text === "" && e.end > e.start && e.start <= start && end <= e.end);
  }
  get size(): number {
    return this.list.length;
  }

  apply(): string {
    return this.render(0, this.text.length, this.list);
  }
  /** `[start, end)` of the text with these edits and `extra` (edits made over the same text) applied. */
  renderWith(start: number, end: number, extra: readonly Edit[]): string {
    return this.render(start, end, [...this.list, ...extra]);
  }

  /** `[start, end)` with the edits of `pool` inside it (a rearrange owns the edits inside its range). */
  private render(start: number, end: number, pool: readonly Edit[]): string {
    const within = pool.filter((e) => e.start >= start && e.end <= end);
    const inside = within.filter(({ around }) => !around || !within.some((r) => !r.parts && r.end > r.start && r.start <= around[0] && around[1] <= r.end));
    const owner = (e: Edit) => inside.some((r) => r !== e && r.parts && r.start <= e.start && e.end <= r.end && (r.start < e.start || e.end < r.end || r.seq < e.seq || !e.parts));
    const top = inside.filter((e) => !owner(e)).sort((a, b) => a.start - b.start || a.end - b.end || a.seq - b.seq);
    for (let i = 1; i < top.length; i++) {
      const p = top[i - 1]!;
      const c = top[i]!;
      if (c.start < p.end) throw new Error(`overlapping edits at ${p.start}..${p.end} and ${c.start}..${c.end}`);
    }
    let out = "";
    let at = start;
    for (const e of top) {
      out += this.text.slice(at, e.start);
      if (e.parts) {
        const own = inside.filter((x) => x !== e && e.start <= x.start && x.end <= e.end);
        out += e.parts.map((p) => (typeof p === "string" ? p : this.render(p[0], p[1], own))).join("");
      } else out += e.text;
      at = e.end;
    }
    return out + this.text.slice(at, end);
  }
}

/** End of the whitespace run starting at `i` (spaces and tabs only, or newlines too with `lines`). */
export function skipSpace(text: string, i: number, lines = false): number {
  const re = lines ? /[ \t\r\n]/ : /[ \t]/;
  while (i < text.length && re.test(text[i]!)) i++;
  return i;
}

/**
 * `code` (statements, or an object literal) with every line but the first moved `by` columns to the right, or to the left
 * when negative. A line that starts inside a template literal or a string (`\\` at the end of a line) is part of its
 * value and stays as it is; the code in a template's `${…}` moves.
 */
export function reindent(code: string, by: number): string {
  if (!by || !code.includes("\n")) return code;
  // An object literal is an expression: a statement that starts with `{` is a block.
  const lead = code.startsWith("{") ? "(" : "";
  const sf = ts.createSourceFile("code.ts", lead + code, ts.ScriptTarget.ES2022, false);
  const values: Array<readonly [number, number]> = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) values.push([n.getStart(sf) - lead.length, n.end - lead.length]);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const inValue = (at: number) => values.some(([start, end]) => start < at && at < end);
  return by > 0
    ? code.replace(/\n(?=[^\n])/g, (nl, at: number) => (inValue(at) ? nl : nl + " ".repeat(by)))
    : code.replace(new RegExp(`\\n[ \\t]{0,${-by}}`, "g"), (nl, at: number) => (inValue(at) ? nl : "\n"));
}
