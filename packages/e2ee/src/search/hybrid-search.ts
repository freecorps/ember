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
import { e2eeMeta } from "../client-plugin.ts";
import { invalidInput } from "../errors.ts";
import type { FtsProvenance } from "./fts.ts";
import type { SearchIndexer, SearchStatus } from "./indexer.ts";
import { compileQuery, fieldAt, highlight, matchesQuery, snippet, type CompiledQuery, type HighlightPart, type Snippet } from "./text.ts";

export type SearchSource = "local" | "server";

export type SearchHit<D = Record<string, unknown>> = {
  readonly id: string;
  readonly doc: D;
  /** The RRF score (higher first). */
  readonly score: number;
  /** Which sides found it, and its rank (1-based) on each. */
  readonly sources: readonly SearchSource[];
  readonly ranks: Readonly<Partial<Record<SearchSource, number>>>;
  /** Whether the document is encrypted on the server (`e2eeMeta(doc).encrypted`, whichever side found it). */
  readonly encrypted: boolean;
  /**
   * How it was written (`e2eeMeta(doc)`): `mode` (`e2ee`, `zero-access`, `plaintext`), `wkm`, `provenance`
   * (`member`, `legacy-import`, `zero-access`, `grant`) and `verified`. Show a document that is not `verified` as such:
   * zero-access and legacy imports are not member-written.
   */
  readonly meta: FtsProvenance;
  readonly snippet: Snippet;
  readonly highlight: readonly HighlightPart[];
};

export type HybridSearchResult<D = Record<string, unknown>> = {
  readonly hits: readonly SearchHit<D>[];
  /** The local index's status when the search ran (`partial`: the backfill has not covered the history yet). */
  readonly status: SearchStatus;
  /**
   * Server hits DROPPED because they did not match the query (a server injecting results). A server hit that does not
   * match but whose document the local index found (an older copy of it) is not counted: the local hit stays.
   */
  readonly refused: number;
  /**
   * Set when the server side failed (offline, an error): the hits are the local index's only, and documents in clear
   * not downloaded are missing. Undefined when the server answered (or there is no `server`).
   */
  readonly serverError?: unknown;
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

type Acc = { id: string; doc: Record<string, unknown>; text: string; encrypted: boolean; meta: FtsProvenance; ranks: Partial<Record<SearchSource, number>>; score: number };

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
    const gen = ix.unlockGeneration;
    // The server failing (offline) does not take the local hits with it: they come back, the failure said.
    let serverError: { e: unknown } | undefined;
    const [local, server] = await Promise.all([
      ix.search(text, { filters, limit }),
      this.o.server
        ? // In a continuation: a callback that throws synchronously fails the server side only, as a rejection does.
          Promise.resolve({ text, filters, limit })
            .then((x) => this.o.server!(x))
            .then(
            (x) => (Array.isArray(x) ? x : []),
            (e: unknown) => ((serverError = { e }), [] as unknown[]),
          )
        : Promise.resolve([] as unknown[]),
    ]);
    // A lock (or another identity) while either side was awaited: nothing decrypted is handed out after it.
    if (gen === null || ix.unlockGeneration !== gen) return { hits: [], status: ix.status(), refused: 0 };
    const k = this.o.k ?? 60;
    const byId = new Map<string, Acc>();
    for (const h of local) {
      if (!isObj(h.doc)) continue;
      byId.set(h.id, { id: h.id, doc: h.doc, text: h.text, encrypted: h.encrypted, meta: h.meta, ranks: { local: h.rank }, score: 1 / (k + h.rank) });
    }
    let refused = 0;
    let rank = 0;
    const seen = new Set<string>();
    for (const d of server) {
      if (!isObj(d) || typeof d._id !== "string" || seen.has(d._id)) continue;
      seen.add(d._id);
      const t = d[ix.searchField];
      // Checked here, never taken on the server's word: a query term in its text, every filter met (paths too).
      if (!matchesQuery(t, q) || !Object.entries(filters).every(([f, v]) => same(fieldAt(d, f), v))) {
        // Dropped; not counted when the local index holds that document (its hit stays, from the local copy).
        if (!byId.has(d._id)) refused++;
        continue;
      }
      rank++;
      const prev = byId.get(d._id);
      if (prev) {
        prev.ranks.server = rank;
        prev.score += 1 / (k + rank);
      } else {
        // What the client plugin says of it (a server returning an encrypted row: decrypted, and marked so).
        const m = e2eeMeta(d);
        const meta: FtsProvenance = m ? { mode: m.mode, ...(m.wkm ? { wkm: m.wkm } : {}), ...(m.provenance ? { provenance: m.provenance } : {}), verified: m.verified } : { mode: "plaintext", verified: false };
        byId.set(d._id, { id: d._id, doc: d, text: t as string, encrypted: m?.encrypted === true, meta, ranks: { server: rank }, score: 1 / (k + rank) });
      }
    }
    const best = (a: Acc) => Math.min(a.ranks.local ?? Infinity, a.ranks.server ?? Infinity);
    const all = [...byId.values()].sort((a, b) => b.score - a.score || best(a) - best(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, limit);
    const hits = all.map((a) => this.hit<D>(a, q));
    return { hits, status, refused, ...(serverError ? { serverError: serverError.e } : {}) };
  }

  private hit<D>(a: Acc, q: CompiledQuery): SearchHit<D> {
    const sources = (["local", "server"] as const).filter((s) => a.ranks[s] !== undefined);
    return Object.freeze({
      id: a.id,
      doc: a.doc as D,
      score: a.score,
      sources,
      ranks: Object.freeze({ ...a.ranks }),
      encrypted: a.encrypted,
      meta: a.meta,
      snippet: snippet(a.text, q, this.o.snippetTokens !== undefined ? { tokens: this.o.snippetTokens } : {}),
      highlight: highlight(a.text, q),
    });
  }
}

export const hybridSearch = (o: HybridSearchOptions): HybridSearch => new HybridSearch(o);
