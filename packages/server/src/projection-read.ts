// `ctx.directory.projection(...)` (docs/design/projections.md §2, #249), the part that the runtime and `emberTest` share: the
// checks of a call, the bucket of each shard, and one ordered page out of all buckets. How a bucket is asked is the
// caller's (`ask`).

import { fromJSONValue } from "@freecorps/ember-values";
import { compareCodePoints } from "./directory.ts";
import { EmberError } from "./errors.ts";
import { partitionOf } from "./hash.ts";
import { isProjection, type ProjectionDefinition } from "./projection.ts";
import type { ProjectionAsk, ProjectionBucket, ProjectionListed, ProjectionPlace, ProjectionRead } from "./projection-state.ts";
import { shardKindOf } from "./replica.ts";
import { hex, hexToBytes } from "./sigv4.ts";

/** A source shard's row. `at`: when the bucket took it, in ms. */
export type ProjectionRow<Value> = { shard: string; value: Value; at: number };

/**
 * The rows of one projection. `complete: false`: a row may be missing or left over (a build is running, a bucket lost its
 * data), or is of another `version`. True does not say that a row is of this moment: a shard's last changes are there after
 * its window (`debounceMs`) and one call, or later while `map` fails. A shard whose tables of `from` are all empty has no
 * row, and that is no reason for `complete: false`.
 *
 * `failing`: shards whose `map` throws. One that had a row before keeps it, as old as it is; one that never had makes
 * `complete` false.
 */
export interface ProjectionReader<Value, Order extends string = string> {
  /** `failing`: whether this shard's `map` throws. */
  get(shard: string): Promise<{ row: ProjectionRow<Value> | null; complete: boolean; failing: boolean }>;
  /** Up to 1,000 shards, in no order. One call to each bucket that they are in. `failing`: how many of them. */
  getMany(shards: readonly string[]): Promise<{ rows: ProjectionRow<Value>[]; complete: boolean; failing: number }>;
  /**
   * A page of every shard's row, by a field of `orderBy` (without one: by the shard's name). It asks every bucket. A page can
   * be short, or empty, and still have a `cursor`; a row that changes between two pages can be on both, or on none.
   * `failing`: of all shards, not of the page, and counted up to 1,000 in each bucket.
   */
  list(options?: ProjectionListOptions<Order>): Promise<{ rows: ProjectionRow<Value>[]; cursor: string | null; complete: boolean; failing: number }>;
}
export type ProjectionListOptions<Order extends string = string> = { orderBy?: Order; order?: "asc" | "desc"; /** 1 to 100, by default 50. */ limit?: number; cursor?: string | null };

/** What one bucket is asked. */
export type ProjectionQuery = ProjectionAsk & ({ shards: string[] } | { order: string | null; desc: boolean; after: ProjectionPlace | null; limit: number });
export type ProjectionPage = { rows: ProjectionListed[]; more: boolean; complete: boolean; failing: number };

/** What a bucket says to `q`. */
export function askProjectionBucket(bucket: ProjectionBucket, q: ProjectionQuery, at: number): ProjectionPage {
  if (!("shards" in q)) return bucket.list(q, at);
  const { rows, ...of } = bucket.get(q, at);
  return { rows: rows.map((r) => ({ ...r, key: null })), more: false, ...of };
}

export type ProjectionReaderOptions = {
  /** The projections that the caller may read: the app's, and none in a component. */
  projections: readonly ProjectionDefinition[];
  /** The public action that runs, which may not ask: the rows are of every tenant. Null: an internal or HTTP action. */
  forbidden: string | null;
  /** How many buckets there are. Throws when there are none. */
  buckets(): number;
  /** The build of a projection that the caller's version knows (0: none). */
  buildOf(id: string): number;
  /** Throws when the bucket has no answer: never an empty page. */
  ask(b: number, q: ProjectionQuery): Promise<ProjectionPage>;
};

export const PROJECTION_GET_MAX = 1_000;
const LIST_DEFAULT = 50;
const LIST_MAX = 100;

const invalid = (message: string) => new EmberError("ValidationError", `ctx.directory.projection: ${message}`);

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}
/** The order of a bucket's page (`ProjectionBucket.list`), ascending. */
const comparePlaces = (a: ProjectionPlace, b: ProjectionPlace): number => (a.key && b.key ? compareBytes(a.key, b.key) : 0) || compareCodePoints(a.shard, b.shard);

/** `<projection>.<a or d>.<field>.<key in hex>.<shard>`: the place of the last row given. Only a shard's name can have a dot. */
const cursorOf = (list: string, p: ProjectionPlace): string => `${list}.${p.key ? hex(p.key) : ""}.${p.shard}`;
function placeOf(cursor: unknown, list: string): ProjectionPlace | null {
  if (cursor === null || cursor === undefined) return null;
  const m = typeof cursor === "string" && cursor.startsWith(`${list}.`) ? /^((?:[0-9a-f]{2})*)\.(.+)$/s.exec(cursor.slice(list.length + 1)) : null;
  // By a field every place has a key, and by name none has.
  if (!m || !m[1] !== list.endsWith(".")) throw new EmberError("InvalidCursor", "ctx.directory.projection: not a cursor of this list");
  return { key: m[1] ? hexToBytes(m[1]) : null, shard: m[2]! };
}

const together = (pages: readonly ProjectionPage[]) => ({ complete: pages.every((x) => x.complete), failing: pages.reduce((n, x) => n + x.failing, 0) });

export function projectionReader<Value, Order extends string>(p: ProjectionDefinition<string, Value, Order>, o: ProjectionReaderOptions): ProjectionReader<Value, Order> {
  if (o.forbidden !== null) {
    throw new EmberError("DirectoryForbidden", `ctx.directory: ${o.forbidden} is a public action, and a projection has the rows of every tenant: ask in an internal action or an HTTP action, after it checked its caller`);
  }
  if (!isProjection(p)) throw invalid("expected what defineProjection(name, options) returned");
  const { id, name, version, shard: kind, orderBy } = p.manifest;
  if (!o.projections.some((x) => x.manifest.id === id && x.manifest.version === version && x.manifest.digest === p.manifest.digest)) throw invalid(`${name} is not a projection of this app: name it in defineApp({ projections: [...] }). A component's functions have none`);
  const asked = (): ProjectionAsk => ({ proj: id, build: o.buildOf(id), version });
  const row = ({ shard, value, at }: ProjectionRead): ProjectionRow<Value> => ({ shard, value: fromJSONValue(value) as Value, at });

  const getMany = async (shards: readonly string[]) => {
    if (!Array.isArray(shards) || shards.length > PROJECTION_GET_MAX) throw invalid(`${name}.getMany takes an array of up to ${PROJECTION_GET_MAX} shards`);
    const n = o.buckets();
    const by = new Map<number, string[]>();
    for (const s of new Set(shards)) {
      if (typeof s !== "string" || shardKindOf(s) !== kind) throw invalid(`${name} has rows of the shards ${kind}:<key>, not of ${JSON.stringify(s)}`);
      const b = partitionOf(s, n);
      const there = by.get(b);
      if (there) there.push(s);
      else by.set(b, [s]);
    }
    const pages = await Promise.all([...by].map(([b, of]) => o.ask(b, { ...asked(), shards: of })));
    return { rows: pages.flatMap((x) => x.rows.map(row)), ...together(pages) };
  };

  return {
    getMany,
    async get(shard) {
      const { rows, complete, failing } = await getMany([shard]);
      return { row: rows[0] ?? null, complete, failing: failing > 0 };
    },
    async list(options = {}) {
      const { orderBy: field, order = "asc", limit = LIST_DEFAULT, cursor } = options;
      if (field !== undefined && !orderBy.includes(field)) throw invalid(`${name} has no order by ${JSON.stringify(field)} (its orderBy: ${orderBy.join(", ") || "none"})`);
      if (order !== "asc" && order !== "desc") throw invalid('order is "asc" or "desc"');
      if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX) throw invalid(`limit is an integer from 1 to ${LIST_MAX}`);
      const desc = order === "desc";
      const list = `${id}.${desc ? "d" : "a"}.${field ?? ""}`;
      const after = placeOf(cursor, list);
      const n = o.buckets();
      // The rows of a page are spread over the buckets as a Poisson variable: each is asked for what it rarely exceeds. When one
      // has more, the page ends where that one's answer does.
      const mean = limit / n;
      const each = Math.min(limit, Math.ceil(mean + 3 * Math.sqrt(mean)));
      const pages = await Promise.all(Array.from({ length: n }, (_, b) => o.ask(b, { ...asked(), order: field ?? null, desc, after, limit: each })));
      const compare = desc ? (a: ProjectionPlace, b: ProjectionPlace) => comparePlaces(b, a) : comparePlaces;
      const ends = pages.flatMap((x) => (x.more ? [x.rows.at(-1)!] : [])).sort(compare);
      const known = pages.flatMap((x) => x.rows).sort(compare).filter((r) => !ends[0] || compare(r, ends[0]) <= 0);
      const rows = known.slice(0, limit);
      return { rows: rows.map(row), cursor: rows.length && (ends.length || known.length > limit) ? cursorOf(list, rows.at(-1)!) : null, ...together(pages) };
    },
  };
}
