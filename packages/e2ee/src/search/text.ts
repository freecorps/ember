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

/** unicode61 with remove_diacritics 2, as the server's `tokenize` (NFKD, marks stripped, lowercase). */
const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const WORD = /[\p{L}\p{N}\p{Co}\p{M}]+/gu;
const SPLIT = /[^\p{L}\p{N}\p{Co}]+/u;

type Span = { start: number; end: number; match: boolean };

/** Word spans of `text` (unicode61) or the trigram matches, each with whether it matches the query. */
function spans(text: string, q: CompiledQuery): Span[] {
  if (q.tokenizer === "trigram") {
    const out: Span[] = [];
    const term = q.terms[0];
    if (!term) return out;
    // FTS5's trigram tokenizer folds case only: a substring match, case-insensitively (when lowercasing keeps lengths).
    const hay = text.toLowerCase();
    const needle = term.toLowerCase();
    if (hay.length !== text.length || !needle.length) return out;
    let at = 0;
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
      if (i > at) out.push({ start: at, end: i, match: false });
      out.push({ start: i, end: i + needle.length, match: true });
      at = i + needle.length;
    }
    if (at < text.length) out.push({ start: at, end: text.length, match: false });
    return out;
  }
  const last = q.terms.length - 1;
  const out: Span[] = [];
  for (const m of text.matchAll(WORD)) {
    const tokens = fold(m[0]).split(SPLIT).filter(Boolean);
    if (!tokens.length) continue;
    // A term matches a token exactly; the last term also as a prefix (type-ahead), as the MATCH expression does.
    const match = tokens.some((t) => q.terms.some((term, i) => t === term || (i === last && t.startsWith(term))));
    out.push({ start: m.index!, end: m.index! + m[0].length, match });
  }
  return out;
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

const wordSpans = (text: string): Span[] => [...text.matchAll(WORD)].map((m) => ({ start: m.index!, end: m.index! + m[0].length, match: false }));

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
