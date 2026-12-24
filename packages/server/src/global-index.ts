// Global indexes, the schema side (docs/design/routing.md §3, #248): `.index(name, fields, { global: true })` keeps the
// ordinary index in each shard and adds one entry in the directory per row, so an action can ask which shards hold a key.
// Here: the checks `defineSchema` runs, the manifest entry (`TableManifest.global`, outside `IndexSpec`, so the option
// never rebuilds the index or emits DDL), the index's id, a component's rewrite by `composeApp`, and the types of a
// lookup. What a shard and an index bucket keep is `gidx.ts`; calls, alarms and admission are the runtime's.

import type { GenericId } from "@freecorps/ember-values";
import { BLIND_INDEX_PREFIX, type E2eeManifest } from "./e2ee.ts";
import type { FieldTypeFromPath } from "./query.ts";
import { sha256 } from "./sha256.ts";
import type { ProjectionDefinition } from "./projection.ts";
import type { ProjectionReader } from "./projection-read.ts";
import type { GenericDataModel, SchemaManifest } from "./schema.ts";
import type { IndexSpec } from "./types.ts";

/** One global index of a table in the manifest (`TableManifest.global`). */
export type GlobalIndexSpec = {
  /** The db index (`.index()`) it extends. */
  index: string;
  /** `globalIndexId`: names the index in the shards' tables and in the index buckets. */
  id: string;
};

/** The most global indexes an app may declare, its components' included. */
export const GLOBAL_INDEXES_MAX = 64;

/** How the directory stores a key: an HMAC of it. #228 adds other modes; the mode is part of the index's id. */
const KEY_MODE = "hmac";
/** The format of `encodeKey`'s bytes. A change of the encoding is a new number, so a new index. */
const KEY_FORMAT = "1";

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * The index's id: the first 8 bytes of SHA-256 over (component path, table, index name, fields, key mode, format of the
 * key encoding), each preceded by its length, as 16 hex digits. Any isolate computes it; a rename or a change of fields
 * is another index. `table` is the component's own name for the table, `path` its install ("" for the app).
 */
export function globalIndexId(path: string, table: string, index: string, fields: readonly string[]): string {
  const parts = [path, table, index, ...fields, KEY_MODE, KEY_FORMAT].map(utf8);
  const bytes = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (const p of parts) {
    view.setUint32(at, p.length);
    bytes.set(p, at + 4);
    at += 4 + p.length;
  }
  return [...sha256(bytes).subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Checks a table's `{ global: true }` indexes (§3.1) and returns its manifest entries. */
export function resolveGlobal(table: string, names: readonly string[], indexes: readonly IndexSpec[], e2ee: E2eeManifest | undefined, replicated: boolean): GlobalIndexSpec[] {
  return names.map((name) => {
    const where = `Table ${table}: index ${name}: { global: true }`;
    if (replicated) throw new Error(`${where}: a .replicated() table is already in every shard, so there is no shard to look up`);
    const spec = indexes.find((i) => i.kind === "db" && i.name === name)!;
    for (const f of spec.fields) {
      const top = f.split(".")[0]!;
      if (f.startsWith(BLIND_INDEX_PREFIX)) throw new Error(`${where}: ${f} is a blind index, keyed per organization, so its values never match across shards`);
      if (e2ee?.fields.includes(top)) throw new Error(`${where}: ${f} is encrypted by .e2ee(), and the server computes an entry's key from the value in clear`);
      if (f === "_creationTime") throw new Error(`${where}: a lookup gives every field by equality, and no caller knows a row's exact _creationTime`);
    }
    return { index: name, id: globalIndexId("", table, name, spec.fields) };
  });
}

/**
 * A component table's global indexes under its install `path`. An install that omits one (`omitIndexes`) is refused: the
 * component's lookups on it would fail.
 */
export function rewriteComponentGlobal(global: readonly GlobalIndexSpec[], path: string, table: string, indexes: readonly IndexSpec[], where: string): GlobalIndexSpec[] {
  return global.map((g) => {
    const spec = indexes.find((i) => i.kind === "db" && i.name === g.index);
    if (!spec) throw new Error(`${where}: index ${g.index} is { global: true }, so the install cannot omit it (omitIndexes)`);
    return { index: g.index, id: globalIndexId(path, table, g.index, spec.fields) };
  });
}

/** Refuses a manifest with more than `GLOBAL_INDEXES_MAX` global indexes, or two with one id. */
export function checkGlobalIndexes(tables: SchemaManifest["tables"]): void {
  const byId = new Map<string, string>();
  for (const [table, t] of Object.entries(tables)) {
    for (const g of t.global ?? []) {
      const name = `${table}.${g.index}`;
      const other = byId.get(g.id);
      if (other !== undefined) throw new Error(`Global indexes ${other} and ${name} have the same id ${g.id}: rename one`);
      byId.set(g.id, name);
    }
  }
  if (byId.size > GLOBAL_INDEXES_MAX) throw new Error(`${byId.size} global indexes: at most ${GLOBAL_INDEXES_MAX} in an app, its components' included`);
}

// ------------------------------------------------------------------------------------------------ types

/** `Ext` of a table after `.index(name, fields, { global: G })`. */
export type WithGlobal<Ext, N extends string, F, G> = [G] extends [true] ? Ext & { global: Record<N, F> } : Ext;
type GlobalOf<T> = T extends { ext: { global: infer G } } ? G : never;

/**
 * The global indexes of a data model, as a lookup names them: `"<table>.<index>"`. Any string without a data model (a helper
 * typed with the plain `ActionCtx`): the lookup itself checks the name.
 */
export type GlobalIndexName<DM extends GenericDataModel> = string extends keyof DM
  ? string
  : {
      [T in keyof DM & string]: [GlobalOf<DM[T]>] extends [never] ? never : `${T}.${keyof GlobalOf<DM[T]> & string}`;
    }[keyof DM & string];

/** A tuple only while `F` is a type parameter. */
type ValuesOf<Doc, F> = { readonly [K in keyof F]: Exclude<FieldTypeFromPath<Doc, F[K] & string>, undefined> };

/** The key of a lookup: a value for every field of the index, in order (a missing field has no entry). */
export type GlobalIndexKey<DM extends GenericDataModel, Name extends string> = string extends keyof DM
  ? readonly unknown[]
  : Name extends `${infer T}.${infer I}`
  ? T extends keyof DM
    ? GlobalOf<DM[T]> extends infer G
      ? I extends keyof G
        ? ValuesOf<DM[T]["document"], G[I]>
        : never
      : never
    : never
  : never;

/** One shard that says it holds the key. A claimant is a candidate, never proof (§3.4). */
export type GlobalIndexClaimant<Table extends string = string> = {
  shard: string;
  /** Up to 5 of the shard's rows with the key; the shard's own index has the rest. */
  ids: GenericId<Table>[];
  /** Whether the shard holds more rows with the key than `ids`. */
  more: boolean;
};

/** A page of a lookup (§3.4, §3.5). */
export type GlobalIndexPage<Table extends string = string> = {
  claimants: GlobalIndexClaimant<Table>[];
  /** Where the next page starts; null when this one is the last. A page can be empty and still have one. */
  cursor: string | null;
  /**
   * False: a claimant may be missing (a build or a resend is running). It has to be true on every page read. True covers what the
   * index has heard of: not a commit of the last seconds, nor a shard that was restored just now or cannot
   * send (contracts.md "`ctx.directory`" has the list). So no claimant means "not now", never "no such tenant".
   */
  complete: boolean;
};

/** `ctx.directory` (§3.1): the global indexes of the app, or of the component whose function it is. */
export interface DirectoryReader<DM extends GenericDataModel> {
  /**
   * The rows of a projection of the app (contracts.md "Projections"): one per shard of its kind, of every tenant, so the
   * action has to check its caller. In internal and HTTP actions only, as `lookup`.
   */
  projection<Value, Order extends string>(projection: ProjectionDefinition<string, Value, Order>): ProjectionReader<Value, Order>;
  lookup<Name extends GlobalIndexName<DM>>(index: Name, key: GlobalIndexKey<DM, Name>, options?: { cursor?: string | null }): Promise<GlobalIndexPage<Name extends `${infer T}.${string}` ? T : string>>;
}
