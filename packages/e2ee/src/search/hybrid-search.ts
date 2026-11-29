/**
 * Hybrid search (docs/design/e2ee.md §8.1): complete over a table whose documents are all in clear, all encrypted or
 * MIXED.
 *
 *   const search = hybridSearch({ indexer, server: ({ text, filters, limit }) => client.query(api.messages.search, { text, ...filters, limit }) });
 *   const { hits, status } = await search.search("fatura outubro", { filters: { mailboxId } });
 *   hits[0].snippet.parts   // [{ text: "…a ", match: false }, { text: "fatura", match: true }, …]
 *
 * In parallel:
 * - the LOCAL FTS5 index (`indexer`): every encrypted document of the scope (decrypted; the backfill covers the whole
 *   history) and the documents in clear already in the local replica;
 * - the SERVER's `.searchIndex()` (`server`, an app query over `withSearchIndex`): documents in clear, also those never
 *   downloaded (its FTS5 triggers skip encrypted rows: `_e2ee IS NULL`, so it never returns one).
 * Then, deterministically: dedup by `_id`, Reciprocal Rank Fusion (`score = Σ 1 / (k + rank)`, k = 60; ties by best
 * rank, then `_id`), equality `filters` checked on every hit, and `snippet` / `highlight` computed by ONE function
 * (`text.ts`) from each hit's text: identical whichever side found it, encrypted or not.
 *
 * The server is not trusted to say what matches: each server hit is checked against the query locally (its text must
 * contain a query term, its filters must hold) and dropped otherwise, so a server cannot inject results. A document
 * both sides return keeps the local copy (the one the indexer's watermarks hold at the newest version seen).
 * `server` omitted: local only (a 100% encrypted scope). With no local hit possible (a 100% plaintext scope) the local
 * side costs one empty FTS5 query.
 */
import { encodeJsonStable, type JSONValue } from "@freecorps/ember-values";
import { invalidInput } from "../errors.ts";
import type { SearchIndexer, SearchStatus } from "./indexer.ts";
import { compileQuery, highlight, matchesQuery, snippet, type CompiledQuery, type HighlightPart, type Snippet } from "./text.ts";

export type SearchSource = "local" | "server";

export type SearchHit<D = Record<string, unknown>> = {
  readonly id: string;
  readonly doc: D;
  /** The RRF score (higher first). */
  readonly score: number;
  /** Which sides found it, and its rank (1-based) on each. */
  readonly sources: readonly SearchSource[];
  readonly ranks: Readonly<Partial<Record<SearchSource, number>>>;
  /** Whether the document is encrypted on the server (it can only come from the local index). */
  readonly encrypted: boolean;
  readonly snippet: Snippet;
  readonly highlight: readonly HighlightPart[];
};

export type HybridSearchResult<D = Record<string, unknown>> = {
  readonly hits: readonly SearchHit<D>[];
  /** The local index's status when the search ran (`partial`: the backfill has not covered the history yet). */
  readonly status: SearchStatus;
  /** Server hits dropped because they did not match the query (a server injecting results). */
  readonly refused: number;
};

export type HybridSearchOptions = {
  indexer: SearchIndexer;
  /** The server's `.searchIndex()` hits for the same query (documents as the client plugin hands them out). */
  server?: (q: { text: string; filters: Readonly<Record<string, unknown>>; limit: number }) => Promise<readonly unknown[]>;
  /** RRF's k (default 60). */
  k?: number;
  /** Words per snippet (default 16). */
  snippetTokens?: number;
};

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const same = (a: unknown, b: unknown): boolean => {
  try {
    return encodeJsonStable(a as JSONValue) === encodeJsonStable(b as JSONValue);
  } catch {
    return false;
  }
};

export class HybridSearch {
  constructor(private readonly o: HybridSearchOptions) {
    if (!o?.indexer) throw invalidInput("search", "type");
  }

  async search<D = Record<string, unknown>>(text: string, o: { filters?: Readonly<Record<string, unknown>>; limit?: number } = {}): Promise<HybridSearchResult<D>> {
    const ix = this.o.indexer;
    const filters = o.filters ?? {};
    for (const f of Object.keys(filters)) if (!ix.filterFields.includes(f)) throw invalidInput("search", "mismatch");
    const limit = Math.max(1, Math.min(Math.floor(o.limit ?? 20), 1024));
    const q = compileQuery(text, ix.tokenizer);
    const status = ix.status();
    if (!q.terms.length) return { hits: [], status, refused: 0 };
    const [local, server] = await Promise.all([ix.search(text, { filters, limit }), this.o.server ? this.o.server({ text, filters, limit }) : Promise.resolve([])]);
    const k = this.o.k ?? 60;
    type Acc = { id: string; doc: Record<string, unknown>; text: string; encrypted: boolean; ranks: Partial<Record<SearchSource, number>>; score: number };
    const byId = new Map<string, Acc>();
    for (const h of local) {
      if (!isObj(h.doc)) continue;
      byId.set(h.id, { id: h.id, doc: h.doc, text: h.text, encrypted: h.encrypted, ranks: { local: h.rank }, score: 1 / (k + h.rank) });
    }
    let refused = 0;
    let rank = 0;
    const seen = new Set<string>();
    for (const d of server) {
      if (!isObj(d) || typeof d._id !== "string" || seen.has(d._id)) continue;
      seen.add(d._id);
      const t = d[ix.searchField];
      // Checked here, never taken on the server's word: a query term in its text, every filter met.
      if (!matchesQuery(t, q) || !Object.entries(filters).every(([f, v]) => same(d[f], v))) {
        refused++;
        continue;
      }
      rank++;
      const prev = byId.get(d._id);
      if (prev) {
        prev.ranks.server = rank;
        prev.score += 1 / (k + rank);
      } else byId.set(d._id, { id: d._id, doc: d, text: t as string, encrypted: false, ranks: { server: rank }, score: 1 / (k + rank) });
    }
    const best = (a: Acc) => Math.min(a.ranks.local ?? Infinity, a.ranks.server ?? Infinity);
    const all = [...byId.values()].sort((a, b) => b.score - a.score || best(a) - best(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, limit);
    const hits = all.map((a) => this.hit<D>(a, q));
    return { hits, status, refused };
  }

  private hit<D>(a: { id: string; doc: Record<string, unknown>; text: string; encrypted: boolean; ranks: Partial<Record<SearchSource, number>>; score: number }, q: CompiledQuery): SearchHit<D> {
    const sources = (["local", "server"] as const).filter((s) => a.ranks[s] !== undefined);
    return Object.freeze({
      id: a.id,
      doc: a.doc as D,
      score: a.score,
      sources,
      ranks: Object.freeze({ ...a.ranks }),
      encrypted: a.encrypted,
      snippet: snippet(a.text, q, this.o.snippetTokens !== undefined ? { tokens: this.o.snippetTokens } : {}),
      highlight: highlight(a.text, q),
    });
  }
}

export const hybridSearch = (o: HybridSearchOptions): HybridSearch => new HybridSearch(o);
