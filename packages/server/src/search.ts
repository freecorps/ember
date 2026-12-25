// `.searchIndex()`: full-text search on FTS5, written as an ordinary index-kind plugin.
//
// - FTS5 external content over the table (`content=<table>, content_rowid=_rowid`), so the text is stored once.
// - AFTER INSERT / DELETE / UPDATE OF <field> triggers keep it in sync, guarded so rows in a staged backfill
//   window are left to the backfill.
// - Tokenizer `unicode61 remove_diacritics 2` (default) or `trigram` (substring search).
// - Query: the query is tokenised like FTS5 does, every term quoted (no FTS5 syntax from users), OR semantics,
//   last term as a prefix (type-ahead); ordered by bm25 (`rank`). `.eq()` on filter fields.
// - Reactivity: a change matches when its row was in the results, or its before/after text contains a query
//   term (prefix) and it passes the filters. Rank can still drift (bm25 depends on the whole corpus); the
//   runtime debounces a re-run of search subscriptions (PLAN §4).

import { columnSpecFor, compareValues, shapeAtPath, stringifyValue, toSqlValue, ESCAPE, type JSONValue, type ObjectShape } from "@freecorps/ember-values";
import { defineIndexKind, indexedGuard, lit, q } from "./indexKinds.ts";
import { dataColumnsOf, jsonPath } from "./layout.ts";
import { readsEncrypted } from "./e2ee.ts";
import type { SqlRow, SqlValue } from "./driver.ts";
import type { Doc, IndexSpec, TableLayout } from "./types.ts";
import type { FieldPathsOf, GenericExt, GenericIndexes, TableDefinition, TableInfo } from "./schema.ts";
import type { FieldTypeFromPath, OrderedQuery } from "./query.ts";
import type { GenericValidator } from "@freecorps/ember-values";

// ------------------------------------------------------------------------------------------------ typing

export type SearchIndexTypeInfo<S extends string, F extends string> = { searchField: S; filterFields: F };

declare module "./schema.ts" {
  interface IndexKindMethods<V extends GenericValidator, Indexes extends GenericIndexes, Ext extends GenericExt> {
    searchIndex<N extends string, S extends FieldPathsOf<V>, F extends FieldPathsOf<V> = never>(
      name: N,
      config: { searchField: S; filterFields?: F[]; tokenizer?: SearchTokenizer },
    ): TableDefinition<V, Indexes, Ext & { search: Record<N, SearchIndexTypeInfo<S, F>> }>;
  }
}

export interface SearchFilter {
  readonly __searchFilter?: true;
}
export interface SearchFilterFinal<D, F extends string> extends SearchFilter {
  eq<P extends F>(field: P, value: FieldTypeFromPath<D, P>): SearchFilterFinal<D, F>;
}
export interface SearchFilterBuilder<D, C extends SearchIndexTypeInfo<string, string>> {
  search(field: C["searchField"], query: string): SearchFilterFinal<D, C["filterFields"]>;
}
type SearchIndexesOf<TI extends TableInfo> = TI["ext"] extends { search: infer S } ? S : {};

declare module "./query.ts" {
  interface IndexKindQueryMethods<TI extends TableInfo> {
    withSearchIndex<N extends keyof SearchIndexesOf<TI> & string>(
      name: N,
      filter: (q: SearchFilterBuilder<TI["document"], SearchIndexesOf<TI>[N] & SearchIndexTypeInfo<string, string>>) => SearchFilter,
    ): OrderedQuery<TI>;
  }
}

export type SearchTokenizer = "unicode61" | "trigram";
export type SearchIndexConfig = { searchField: string; filterFields?: string[]; tokenizer?: SearchTokenizer };
type StoredConfig = { searchField: string; filterFields: string[]; tokenizer: SearchTokenizer };

export const SEARCH_MAX_RESULTS = 1024;
const MAX_TERMS = 16;

/** Mirrors FTS5's unicode61 tokenizer with remove_diacritics 2 (lowercase, strip marks, split on non-alnum). */
export function tokenize(text: unknown): string[] {
  if (typeof text !== "string") return [];
  return normalize(text)
    .split(/[^\p{L}\p{N}\p{Co}]+/u)
    .filter(Boolean);
}
const normalize = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * The terms of a search query, as `withSearchIndex` compiles it: the tokens (unique, at most 16) with `unicode61`, the
 * trimmed text (3 characters or more) with `trigram`. Exported so a client-side FTS5 index (`@freecorps/ember-e2ee`'s
 * local search) runs the same query as the server.
 */
export function searchTerms(text: string, tokenizer: SearchTokenizer = "unicode61"): string[] {
  if (tokenizer === "trigram") return text.trim().length >= 3 ? [text.trim()] : [];
  return [...new Set(tokenize(text))].slice(0, MAX_TERMS);
}

/** The FTS5 MATCH expression of `searchTerms`: every term quoted (no FTS5 syntax from users), OR, last term a prefix. */
export function searchMatch(terms: readonly string[], tokenizer: SearchTokenizer = "unicode61"): string {
  if (tokenizer === "trigram") return `"${terms[0]!.replace(/"/g, '""')}"`;
  return terms.map((t, i) => `"${t}"${i === terms.length - 1 ? "*" : ""}`).join(" OR ");
}

type SearchData = {
  searchField: string;
  tokenizer: SearchTokenizer;
  terms: string[];
  filters: { field: string; value: unknown }[];
  resultIds: string[];
};

type Builder = { search(field: string, text: string): Builder; eq(field: string, value: unknown): Builder };

/** Whether `x` has an object in it, at any depth. */
const hasObject = (x: unknown): boolean => typeof x === "object" && x !== null && !(x instanceof Uint8Array) && (!Array.isArray(x) || x.some(hasObject));

const config = (spec: IndexSpec) => spec.config as unknown as StoredConfig;
const ftsName = (layout: TableLayout, spec: IndexSpec) => `${layout.table}__${spec.name}`;

export const searchIndexKind = defineIndexKind<SearchIndexConfig, (q: Builder) => unknown>({
  kind: "search",
  method: "searchIndex",
  queryMethod: "withSearchIndex",

  parse(name, cfg, document: ObjectShape) {
    const f = document.fields[cfg.searchField];
    const col = f && columnSpecFor(f);
    if (!f || !col || col.cls !== "text" || cfg.searchField.includes(".")) {
      throw new Error(`searchIndex ${name}: searchField ${cfg.searchField} must be a top-level string field`);
    }
    const filterFields = cfg.filterFields ?? [];
    if (filterFields.length > 16) throw new Error(`searchIndex ${name}: at most 16 filter fields`);
    for (const ff of filterFields) if (!shapeAtPath(document, ff)) throw new Error(`searchIndex ${name}: unknown filter field ${ff}`);
    const tokenizer = cfg.tokenizer ?? "unicode61";
    if (tokenizer !== "unicode61" && tokenizer !== "trigram") throw new Error(`searchIndex ${name}: unknown tokenizer ${tokenizer}`);
    const stored: StoredConfig = { searchField: cfg.searchField, filterFields, tokenizer };
    return { kind: "search", name, fields: [cfg.searchField, ...filterFields], config: stored as unknown as JSONValue };
  },

  ddl(layout, spec) {
    const { searchField, tokenizer } = config(spec);
    const fts = ftsName(layout, spec);
    const t = q(layout.table);
    const col = q(searchField);
    const tok = tokenizer === "trigram" ? "trigram" : "unicode61 remove_diacritics 2";
    const table = {
      type: "table" as const,
      name: fts,
      sql: `CREATE VIRTUAL TABLE ${q(fts)} USING fts5(${col}, content=${lit(layout.table)}, content_rowid='_rowid', tokenize=${lit(tok)})`,
    };
    if (readsEncrypted(layout.e2ee, spec)) {
      // `.e2ee({ mode: "optional" })` over an encrypted field (docs/design/e2ee.md §4.1): only documents in clear are
      // in the FTS5 index (an encrypted one costs no FTS row), so every statement is guarded by its row's `_e2ee`. A
      // 'delete' must match an earlier insert exactly (external content): it runs only for an old row in clear.
      const insSel = `INSERT INTO ${q(fts)} (rowid, ${col}) SELECT new."_rowid", new.${col} WHERE new."_e2ee" IS NULL;`;
      const delSel = `INSERT INTO ${q(fts)} (${q(fts)}, rowid, ${col}) SELECT 'delete', old."_rowid", old.${col} WHERE old."_e2ee" IS NULL;`;
      return [
        table,
        {
          type: "trigger",
          name: `${fts}__ai`,
          sql: `CREATE TRIGGER ${q(fts + "__ai")} AFTER INSERT ON ${t} WHEN new."_e2ee" IS NULL AND ${indexedGuard(layout.table, spec.name, "new")} BEGIN ${insSel} END`,
        },
        {
          type: "trigger",
          name: `${fts}__ad`,
          sql: `CREATE TRIGGER ${q(fts + "__ad")} AFTER DELETE ON ${t} WHEN old."_e2ee" IS NULL AND ${indexedGuard(layout.table, spec.name, "old")} BEGIN ${delSel} END`,
        },
        {
          type: "trigger",
          name: `${fts}__au`,
          sql: `CREATE TRIGGER ${q(fts + "__au")} AFTER UPDATE OF ${col}, "_e2ee" ON ${t} WHEN ${indexedGuard(layout.table, spec.name, "old")} BEGIN ${delSel} ${insSel} END`,
        },
      ];
    }
    const ins = `INSERT INTO ${q(fts)} (rowid, ${col}) VALUES (new."_rowid", new.${col});`;
    const del = `INSERT INTO ${q(fts)} (${q(fts)}, rowid, ${col}) VALUES ('delete', old."_rowid", old.${col});`;
    return [
      table,
      {
        type: "trigger",
        name: `${fts}__ai`,
        sql: `CREATE TRIGGER ${q(fts + "__ai")} AFTER INSERT ON ${t} WHEN ${indexedGuard(layout.table, spec.name, "new")} BEGIN ${ins} END`,
      },
      {
        type: "trigger",
        name: `${fts}__ad`,
        sql: `CREATE TRIGGER ${q(fts + "__ad")} AFTER DELETE ON ${t} WHEN ${indexedGuard(layout.table, spec.name, "old")} BEGIN ${del} END`,
      },
      {
        type: "trigger",
        name: `${fts}__au`,
        sql: `CREATE TRIGGER ${q(fts + "__au")} AFTER UPDATE OF ${col} ON ${t} WHEN ${indexedGuard(layout.table, spec.name, "old")} BEGIN ${del} ${ins} END`,
      },
    ];
  },

  // Measured on DO SQLite (docs/spikes/local-bench/index-build.ts): FTS5 tokenises some 10 MB/s, 1 MB/s as trigrams.
  buildWeight: (spec) => ({ rows: 1, bytes: config(spec).tokenizer === "trigram" ? 50 : 5 }),

  backfill(layout, spec) {
    const col = q(config(spec).searchField);
    const clear = readsEncrypted(layout.e2ee, spec) ? ` AND "_e2ee" IS NULL` : "";
    return `INSERT INTO ${q(ftsName(layout, spec))} (rowid, ${col}) SELECT "_rowid", ${col} FROM ${q(layout.table)} WHERE "_rowid" > ?1 AND "_rowid" <= ?2${clear}`;
  },

  query(env, build) {
    const { searchField, filterFields, tokenizer } = config(env.spec);
    let text: string | undefined;
    const filters: { field: string; value: unknown }[] = [];
    const b: Builder = {
      search(field, t) {
        if (field !== searchField) throw new Error(`search() must use ${searchField}`);
        if (typeof t !== "string") throw new Error("search() needs a string");
        text = t;
        return b;
      },
      eq(field, value) {
        if (!filterFields.includes(field)) throw new Error(`${field} is not a filter field of ${env.spec.name}`);
        filters.push({ field, value });
        return b;
      },
    };
    build(b);
    if (text === undefined) throw new Error(`withSearchIndex(${env.spec.name}): call q.search(...)`);
    const terms = searchTerms(text, tokenizer);
    const data: SearchData = { searchField, tokenizer, terms, filters, resultIds: [] };
    if (!terms.length) return { docs: [], data };
    const match = searchMatch(terms, tokenizer);
    const params: SqlValue[] = [match];
    const where: string[] = [];
    // An object is compared only in JS, since its keys are stored in any order: SQL then gives every row that may have it.
    let jsOnly = false;
    for (const { field: f, value } of filters) {
      const c = env.layout.column(f);
      if (value === null || value === undefined) {
        // (A NULL column is one or the other, by its type: JS says it below.)
        where.push(c ? `${env.layout.expr(f, "t")} IS NULL` : `json_type(t."_json", ${jsonPath(f)}) IS ${value === null ? "'null'" : "NULL"}`);
        continue;
      }
      const list = typeof value === "object" && !(value instanceof Uint8Array);
      const either: string[] = [];
      const sv = c && !list ? toSqlValue(c.spec.cls, value) : ESCAPE;
      if (sv !== ESCAPE) {
        either.push(`${env.layout.expr(f, "t")} = ?`);
        params.push(sv);
      }
      // The value as `_json` has it, for a field without a column, and for what a column cannot hold (NaN, -0, ±Infinity) or
      // an old row has there still. Not only beside a NULL column: a patch by a version before 0.10 set the column of such a row
      // and left `_json`, which the decoder reads first (pushdown.ts does the same). `->` gives the JSON text: bytes are
      // `{"$bytes":…}`, and "1" is not 1.
      const held = c ? `instr(t."_json", ${lit(JSON.stringify(f))}) > 0 AND ` : "";
      if (hasObject(value)) {
        jsOnly = true;
        either.push(`(${held}json_type(t."_json", ${jsonPath(f)}) IN ('object', 'array'))`);
      } else {
        either.push(`(${held}t."_json" -> ${jsonPath(f)} = ?)`);
        params.push(stringifyValue(value));
      }
      where.push(`(${either.join(" OR ")})`);
    }
    const fts = q(ftsName(env.layout, env.spec));
    // Only what the documents need: not `_rowid` nor the `_k_*` index BLOBs.
    const cols = dataColumnsOf(env.layout.columns)
      .map((c) => `t.${q(c)}`)
      .join(", ");
    const select = (limit: number | undefined) =>
      env.exec(
        `SELECT ${cols} FROM ${fts} f JOIN ${q(env.layout.table)} t ON t."_rowid" = f.rowid WHERE f.${fts} MATCH ?${where.map((w) => ` AND ${w}`).join("")} ORDER BY f.rank, t."_rowid"${limit === undefined ? "" : ` LIMIT ${limit}`}`,
        ...params,
      );
    const field = (d: Doc, path: string) => fieldPath(d, path);
    const keep = (rows: SqlRow[]) => rows.map(env.decode).filter((d) => filters.every((f) => compareValues(field(d, f.field), f.value) === 0)).slice(0, SEARCH_MAX_RESULTS);
    // The caller takes at most `env.limit` and filters none out: ask FTS5 for just those (bm25 order, so the first
    // n are the top n of the max). The JS re-check above can still drop rows SQL let through (`null` is not absent, a
    // value of another type than the column's): fewer than asked while SQL had more, then the full max once more.
    // Reactivity does not need the rest: `matchesChange` matches any change whose text has a query term, and any
    // other write to the table re-runs it debounced (`debounceTableWrites`). Fewer rows than `wanted` from SQL means
    // the match set is exhausted, so the re-run at the max would return the same documents: only re-run when full.
    const wanted = env.limit === undefined ? SEARCH_MAX_RESULTS : Math.min(Math.max(0, env.limit), SEARCH_MAX_RESULTS);
    const rows = select(jsOnly ? undefined : wanted);
    let docs = keep(rows);
    if (!jsOnly && wanted < SEARCH_MAX_RESULTS && docs.length < wanted && rows.length === wanted) docs = keep(select(SEARCH_MAX_RESULTS));
    data.resultIds = docs.map((d) => d._id);
    return { docs, data };
  },

  // bm25 depends on the whole corpus: any other write to the table may reorder results (debounced re-run).
  debounceTableWrites: true,

  matchesChange(entry, change, helpers) {
    const data = entry.data as SearchData;
    if (inResults(data, change.id)) return true;
    if (!data.terms.length) return false;
    const hit = (doc: Doc | null) => {
      if (!doc) return false;
      if (!data.filters.every((f) => compareValues(helpers.field(doc, f.field), f.value) === 0)) return false;
      const text = helpers.field(doc, data.searchField);
      if (typeof text !== "string") return false;
      // One commit is matched against every search subscription of the table: the text's forms are worked out once
      // per document version and field (`textForms`), not once per subscription.
      const forms = textForms(doc, data.searchField, text);
      if (data.tokenizer === "trigram") {
        const needle = data.terms[0]!.toLowerCase();
        return (forms.lower ??= text.toLowerCase()).includes(needle) || (forms.normalized ??= normalize(text)).includes(normalize(needle));
      }
      // Conservative: any token starting with any term (a superset of FTS5's "term, or prefix for the last").
      return (forms.tokens ??= tokenize(text)).some((tok) => data.terms.some((t) => tok.startsWith(t)));
    };
    return hit(change.before) || hit(change.after);
  },
});

/**
 * Whether `id` is in `data.resultIds`, through a Set made once per read-set entry for more than a few ids (the array
 * stays the entry's data, and is never changed after the query: the Set is rebuilt if it was replaced or resized).
 */
const resultSets = new WeakMap<SearchData, { ids: string[]; length: number; set: ReadonlySet<string> }>();
function inResults(data: SearchData, id: string): boolean {
  const ids = data.resultIds;
  if (ids.length <= 8) return ids.includes(id);
  let r = resultSets.get(data);
  if (!r || r.ids !== ids || r.length !== ids.length) resultSets.set(data, (r = { ids, length: ids.length, set: new Set(ids) }));
  return r.set.has(id);
}

/** The forms of a document's search text, per document object and field (kept while the document is). */
type TextForms = { text: string; tokens?: string[]; lower?: string; normalized?: string };
const textFormsOf = new WeakMap<object, Map<string, TextForms>>();
function textForms(doc: Doc, field: string, text: string): TextForms {
  let byField = textFormsOf.get(doc);
  if (!byField) textFormsOf.set(doc, (byField = new Map()));
  let f = byField.get(field);
  // A document changed in place since (its text differs): forms of the new text.
  if (!f || f.text !== text) byField.set(field, (f = { text }));
  return f;
}

function fieldPath(doc: Record<string, unknown>, path: string): unknown {
  let cur: unknown = doc;
  for (const p of path.split(".")) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}
