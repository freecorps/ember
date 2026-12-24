// `ctx.directory` (docs/design/routing.md §3.1, §3.5, #248), the part that the runtime and `emberTest` share: who may ask,
// which index a name means in the caller's scope, and the key's checks. How a bucket is asked is the caller's (`ask`).

import { shapeAtPath, validate, type Shape } from "@freecorps/ember-values";
import { EmberError } from "./errors.ts";
import { globalIndexesOf, gidxCursor, gidxKeyOf, type GidxIndex } from "./gidx.ts";
import type { DirectoryReader, GlobalIndexPage } from "./global-index.ts";
import type { ProjectionDefinition } from "./projection.ts";
import { projectionReader, type ProjectionReaderOptions } from "./projection-read.ts";
import type { AnyDataModel, SchemaManifest } from "./schema.ts";

export type DirectoryReaderOptions = {
  manifest: SchemaManifest;
  /** The caller's own tables: the name it knows → the physical one. An index of another table does not exist for it. */
  tables: ReadonlyMap<string, string>;
  /** The public action that runs, which may not ask: the answer crosses tenants (§3.5). Null: an internal or HTTP action. */
  forbidden: string | null;
  /** The digest that stands for the key (`gidxDigests`). */
  digest(index: GidxIndex, key: Uint8Array): Promise<Uint8Array>;
  /** One page of one bucket. Throws when it has no answer: never an empty page. */
  ask(index: GidxIndex, key: Uint8Array, dk: Uint8Array, cursor: string | null): Promise<GlobalIndexPage>;
  projections: Omit<ProjectionReaderOptions, "forbidden">;
};

type Known = GidxIndex & { shapes: Array<Shape | undefined> };
const known = new WeakMap<SchemaManifest, Map<string, Known>>();

function indexesOf(manifest: SchemaManifest): Map<string, Known> {
  let m = known.get(manifest);
  if (!m) known.set(manifest, (m = new Map(globalIndexesOf(manifest).map((i) => [i.name, { ...i, shapes: i.fields.map((f) => shapeAtPath(manifest.tables[i.table]!.document, f)?.shape) }]))));
  return m;
}

const invalid = (message: string) => new EmberError("ValidationError", `ctx.directory.lookup: ${message}`);

/** No message here holds a value of the key (§3.9). */
export function directoryReader(o: DirectoryReaderOptions): DirectoryReader<AnyDataModel> {
  const lookup = async (name: string, key: readonly unknown[], options: { cursor?: string | null } = {}): Promise<GlobalIndexPage> => {
    if (o.forbidden !== null) {
      throw new EmberError("DirectoryForbidden", `ctx.directory: ${o.forbidden} is a public action, and a lookup's answer names other tenants' shards: ask in an internal action or an HTTP action, and return only what this caller may know`);
    }
    const dot = typeof name === "string" ? name.indexOf(".") : -1;
    const table = dot < 0 ? undefined : o.tables.get(name.slice(0, dot));
    const index = table === undefined ? undefined : indexesOf(o.manifest).get(`${table}${name.slice(dot)}`);
    if (!index) throw invalid(`${JSON.stringify(name)} is not a global index here (expected "<table>.<index>", declared with { global: true })`);
    if (!Array.isArray(key) || key.length !== index.fields.length) throw invalid(`${name} takes a value for each of its fields: [${index.fields.join(", ")}]`);
    index.fields.forEach((f, i) => {
      if (key[i] === undefined) throw invalid(`${name}: no value for ${f} (a row without the field has no entry)`);
      const shape = index.shapes[i];
      if (shape && !validate(shape, key[i], { acceptId: () => true }).ok) throw invalid(`${name}: the value for ${f} is not one that the schema allows`);
    });
    const bytes = gidxKeyOf(key);
    const dk = await o.digest(index, bytes);
    const cursor = options.cursor ?? null;
    if (cursor !== null && (typeof cursor !== "string" || !gidxCursor(cursor, dk))) throw new EmberError("InvalidCursor", "ctx.directory.lookup: not a cursor of a lookup of this key");
    return o.ask(index, bytes, dk, cursor);
  };
  const projection = <Value, Order extends string>(p: ProjectionDefinition<string, Value, Order>) => projectionReader(p, { ...o.projections, forbidden: o.forbidden });
  return { lookup, projection } as unknown as DirectoryReader<AnyDataModel>;
}
