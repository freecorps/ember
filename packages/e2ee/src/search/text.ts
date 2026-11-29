/**
 * The query and its highlighting, ONE implementation for every side of a hybrid search (docs/design/e2ee.md §8.1):
 * the terms and the FTS5 MATCH expression are the server's own (`searchTerms` / `searchMatch` of
 * `@freecorps/ember-server`, what `.withSearchIndex()` compiles), and `snippet` / `highlight` are computed here in JS
 * from a hit's text, whichever index found it. So a document found by the local FTS5 index and by the server's comes
 * out with the SAME snippet and highlight, and an encrypted document's look exactly like a document in clear's.
 *
 * Output is a list of parts (`{ text, match }`), never HTML: the app renders `match` parts as it likes (escaping is
 * the renderer's), so a hit's text can never inject markup.
 */
import { searchMatch, searchTerms, type SearchTokenizer } from "@freecorps/ember-server";

export type { SearchTokenizer };

/** One piece of a highlighted text. */
export type HighlightPart = { readonly text: string; readonly match: boolean };
/** A window of a text around its matches: `before` / `after` say whether text was cut there (render an ellipsis). */
export type Snippet = { readonly parts: readonly HighlightPart[]; readonly before: boolean; readonly after: boolean };

/** The compiled query: the server's terms and MATCH expression for `text`. Empty `terms`: nothing to search. */
export type CompiledQuery = { readonly tokenizer: SearchTokenizer; readonly terms: readonly string[]; readonly match: string };

export function compileQuery(text: string, tokenizer: SearchTokenizer = "unicode61"): CompiledQuery {
  const terms = typeof text === "string" ? searchTerms(text, tokenizer) : [];
  return { tokenizer, terms, match: terms.length ? searchMatch(terms, tokenizer) : "" };
}

// ---- FTS5's tokenizers in JS (SQLite's `fts5_unicode2.c`), so a hit is re-checked, and highlighted, token for token
// as FTS5 matched it. Measured against sqlite-wasm over every code point (test/search-text.test.ts): exact for every
// character SQLite's Unicode tables assign; a character assigned since (recent scripts, symbols, emoji) is a token
// character to SQLite (unassigned there) and may differ here.

/** The combining marks `remove_diacritics 2` drops (token characters folded to nothing); every other mark separates. */
const DIACRITIC: readonly (readonly [number, number])[] = [[0x300, 0x304], [0x306, 0x30c], [0x30f, 0x30f], [0x311, 0x311], [0x31b, 0x31b], [0x323, 0x328], [0x32d, 0x32e], [0x330, 0x331]];
/** Case pairs SQLite's tables predate (newer Unicode): not folded by FTS5. */
const NO_CASE: readonly (readonly [number, number])[] = [
  [0x37f, 0x37f], [0x528, 0x52f], [0x13a0, 0x13ff], [0x1c89, 0x1c8a], [0x1c90, 0x1cbf], [0x2c2f, 0x2c2f], [0xa698, 0xa69b], [0xa796, 0xa79f], [0xa7ab, 0xa7ff],
  [0x104b0, 0x104ff], [0x10570, 0x105bf], [0x10c80, 0x10cff], [0x10d50, 0x10d8f], [0x118a0, 0x118ff], [0x16e40, 0x16eff], [0x1e900, 0x1e95f],
];
/** Letters SQLite's tables still class as marks (separators). */
const NOT_LETTER: readonly (readonly [number, number])[] = [[0x19b0, 0x19c0], [0x19c8, 0x19c9], [0x1cf2, 0x1cf3]];
/** Simple case folding where it is not `toLowerCase` (µ, ſ, final sigma, Greek symbol forms...). */
const CASE: Readonly<Record<number, number>> = { 0xb5: 0x3bc, 0x17f: 0x73, 0x345: 0x3b9, 0x3c2: 0x3c3, 0x3d0: 0x3b2, 0x3d1: 0x3b8, 0x3d5: 0x3c6, 0x3d6: 0x3c0, 0x3f0: 0x3ba, 0x3f1: 0x3c1, 0x3f5: 0x3b5, 0x1e9b: 0x1e61, 0x1fbe: 0x3b9 };
const TOKEN = /[\p{L}\p{N}\p{Co}\p{Cn}]/u;
const inRanges = (cp: number, rs: readonly (readonly [number, number])[]) => rs.some(([a, b]) => cp >= a && cp <= b);
const isDiacritic = (cp: number) => inRanges(cp, DIACRITIC);

/** FTS5's case folding of one code point (`sqlite3Fts5UnicodeFold(c, 0)`, what `trigram` uses). */
function caseFold(cp: number): string {
  const s = CASE[cp];
  if (s !== undefined) return String.fromCodePoint(s);
  const ch = String.fromCodePoint(cp);
  if (inRanges(cp, NO_CASE)) return ch;
  const l = ch.toLowerCase();
  // One code point to one (FTS5 never expands: İ stays İ, ß stays ß).
  return [...l].length === 1 ? l : ch;
}

/** `unicode61 remove_diacritics 2`'s fold: case, then an ASCII letter with diacritics to its letter (ǡ is SQLite's exception). */
function unicode61Fold(cp: number): string {
  if (isDiacritic(cp)) return "";
  const f = caseFold(cp);
  if (cp === 0x1e0 || cp === 0x1e1) return f;
  const d = f.normalize("NFD");
  const base = d.codePointAt(0)!;
  if (base < 0x80 && d.length > 1) {
    let only = true;
    for (const c of d.slice(1)) if (!isDiacritic(c.codePointAt(0)!)) only = false;
    if (only) return String.fromCharCode(base).toLowerCase();
  }
  return f;
}

const isTokenChar = (cp: number) => isDiacritic(cp) || (TOKEN.test(String.fromCodePoint(cp)) && !inRanges(cp, NOT_LETTER));

type Token = { start: number; end: number; t: string };

/** The tokens of `text` as FTS5's `unicode61 remove_diacritics 2` makes them, with their UTF-16 spans. */
function unicode61(text: string): Token[] {
  const out: Token[] = [];
  let cur: Token | null = null;
  let i = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isTokenChar(cp)) {
      if (!cur) cur = { start: i, end: i, t: "" };
      cur.t += unicode61Fold(cp);
      cur.end = i + ch.length;
    } else if (cur) {
      if (cur.t) out.push(cur);
      cur = null;
    }
    i += ch.length;
  }
  if (cur?.t) out.push(cur);
  return out;
}

/** @internal (tests) The tokens FTS5 makes of `text` (`unicode61 remove_diacritics 2`), or the trigram fold of it. */
export function fts5Tokens(text: string, tokenizer: SearchTokenizer = "unicode61"): string[] {
  return tokenizer === "trigram" ? [[...text].map((c) => caseFold(c.codePointAt(0)!)).join("")] : unicode61(text).map((t) => t.t);
}

type Span = { start: number; end: number; match: boolean };

/** Token spans of `text` (unicode61) or the trigram matches, each with whether it matches the query. */
function spans(text: string, q: CompiledQuery): Span[] {
  if (q.tokenizer === "trigram") {
    const out: Span[] = [];
    const term = q.terms[0];
    if (!term) return out;
    // FTS5's trigram: a substring of the case-folded text (code point by code point), at least 3 code points.
    const needle = [...term].map((c) => caseFold(c.codePointAt(0)!));
    if (needle.length < 3) return out;
    const hay: string[] = [];
    const at: number[] = [];
    let i = 0;
    for (const ch of text) {
      hay.push(caseFold(ch.codePointAt(0)!));
      at.push(i);
      i += ch.length;
    }
    at.push(text.length);
    // Knuth-Morris-Pratt over the folded code points: O(text + needle) whatever both are (a long pasted query against
    // long candidates, every one a hybrid search re-checks), the leftmost non-overlapping matches, mapped back to the
    // text's UTF-16 offsets (`at`).
    const fail = new Array<number>(needle.length).fill(0);
    for (let q2 = 1, k = 0; q2 < needle.length; q2++) {
      while (k > 0 && needle[q2] !== needle[k]) k = fail[k - 1]!;
      if (needle[q2] === needle[k]) k++;
      fail[q2] = k;
    }
    let from = 0;
    for (let p = 0, j = 0; p < hay.length; p++) {
      while (j > 0 && hay[p] !== needle[j]) j = fail[j - 1]!;
      if (hay[p] === needle[j]) j++;
      if (j < needle.length) continue;
      const k = p + 1 - needle.length;
      if (at[k]! > from) out.push({ start: from, end: at[k]!, match: false });
      out.push({ start: at[k]!, end: at[p + 1]!, match: true });
      from = at[p + 1]!;
      // Non-overlapping: the next match starts after this one.
      j = 0;
    }
    if (from < text.length) out.push({ start: from, end: text.length, match: false });
    return out;
  }
  const toks = unicode61(text);
  const hit = new Array<boolean>(toks.length).fill(false);
  // Each term is a phrase of FTS5 tokens (usually one); the last term's last token also as a prefix (type-ahead),
  // as the MATCH expression `"a" OR "b"*` does.
  q.terms.forEach((term, ti) => {
    const ph = unicode61(term).map((x) => x.t);
    if (!ph.length) return;
    const prefix = ti === q.terms.length - 1;
    for (let k = 0; k + ph.length <= toks.length; k++) {
      let ok = true;
      for (let j = 0; j < ph.length && ok; j++) {
        const t = toks[k + j]!.t;
        ok = j === ph.length - 1 && prefix ? t.startsWith(ph[j]!) : t === ph[j];
      }
      if (ok) for (let j = 0; j < ph.length; j++) hit[k + j] = true;
    }
  });
  return toks.map((x, k) => ({ start: x.start, end: x.end, match: hit[k]! }));
}

/** Whether `text` matches the query (some token matches a term): how a hit from another index is re-checked. */
export function matchesQuery(text: unknown, q: CompiledQuery): boolean {
  return typeof text === "string" && q.terms.length > 0 && spans(text, q).some((s) => s.match);
}

/** `text` cut into parts, matches marked. */
export function highlight(text: string, q: CompiledQuery): HighlightPart[] {
  if (typeof text !== "string") return [];
  return partsOf(text, 0, text.length, spans(text, q));
}

function partsOf(text: string, from: number, to: number, ss: readonly Span[]): HighlightPart[] {
  const out: HighlightPart[] = [];
  let at = from;
  const push = (end: number, match: boolean) => {
    if (end <= at) return;
    const prev = out[out.length - 1];
    if (prev && prev.match === match) out[out.length - 1] = { text: prev.text + text.slice(at, end), match };
    else out.push({ text: text.slice(at, end), match });
    at = end;
  };
  for (const s of ss) {
    if (s.end <= from || s.start >= to) continue;
    if (!s.match) continue;
    push(Math.max(from, s.start), false);
    push(Math.min(to, s.end), true);
  }
  push(to, false);
  return out;
}

/**
 * A window of at most `tokens` words (default 16) around the densest run of matches (the first one on a tie), with
 * its matches marked. The whole text when it is that short; a text without a match starts at its beginning.
 */
export function snippet(text: string, q: CompiledQuery, o: { tokens?: number } = {}): Snippet {
  if (typeof text !== "string") return { parts: [], before: false, after: false };
  const n = Math.max(1, Math.floor(o.tokens ?? 16));
  const all = spans(text, q);
  const words = q.tokenizer === "trigram" ? wordSpans(text) : all;
  if (words.length <= n) return { parts: partsOf(text, 0, text.length, all), before: false, after: false };
  const hits = words.map((w) => (q.tokenizer === "trigram" ? all.some((s) => s.match && s.start < w.end && s.end > w.start) : w.match));
  let best = 0;
  let bestCount = -1;
  let count = 0;
  for (let i = 0; i < words.length; i++) {
    if (hits[i]) count++;
    if (i >= n && hits[i - n]) count--;
    const start = i - n + 1;
    if (start >= 0 && count > bestCount) {
      bestCount = count;
      best = start;
    }
  }
  const from = best === 0 ? 0 : words[best]!.start;
  const endWord = best + n - 1;
  const to = endWord >= words.length - 1 ? text.length : words[endWord]!.end;
  return { parts: partsOf(text, from, to, all), before: from > 0, after: to < text.length };
}

const wordSpans = (text: string): Span[] => unicode61(text).map((t) => ({ start: t.start, end: t.end, match: false }));

/** Parts as a string with the matches wrapped (`open`/`close`, default `<mark>`), every text part escaped by `escape`. */
export function renderParts(parts: readonly HighlightPart[], o: { open?: string; close?: string; escape?: (s: string) => string } = {}): string {
  const esc = o.escape ?? escapeHtml;
  const open = o.open ?? "<mark>";
  const close = o.close ?? "</mark>";
  return parts.map((p) => (p.match ? open + esc(p.text) + close : esc(p.text))).join("");
}

export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The value at a dotted path of `doc` (`meta.folder`), as the server's `.searchIndex({ filterFields })` reads it. */
export function fieldAt(doc: unknown, path: string): unknown {
  let x: unknown = doc;
  for (const k of path.split(".")) {
    if (typeof x !== "object" || x === null || Array.isArray(x) || !Object.hasOwn(x, k)) return undefined;
    x = (x as Record<string, unknown>)[k];
  }
  return x;
}
