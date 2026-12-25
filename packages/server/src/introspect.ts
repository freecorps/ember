// What a schema tells code that walks it (#245): `schema.doc("t")`, `schema.id("t")` and `schema.tables.t.export()`
// answer as Convex's do. Code that erases one tenant's rows, exports a table or builds a test fixture reads them, so
// nothing here may be a silent `undefined`: what Convex has no word for is listed under a key of its own
// (`sparseIndexes`, `otherIndexes`), never dropped and never passed off as what it is not.
import {
  v,
  validatorFromShape,
  type Expand,
  type GenericId,
  type GenericValidator,
  type Infer,
  type ObjectShape,
  type PropertyValidators,
  type Shape,
  type VFloat64,
  type VId,
  type VObject,
  type VOptional,
  type VString,
  type VUnion,
} from "@freecorps/ember-values";
import type { e2eeEnvelopeValidator } from "./e2ee-envelope.ts";

/** The system fields of a document of table `Name`, as validators. */
export type SystemFieldValidators<Name extends string> = { _id: VId<GenericId<Name>>; _creationTime: VFloat64 };
type WithSystemFields<Name extends string, V> = V extends VObject<infer T, infer F, infer _O, infer _P, infer _D>
  ? VObject<Expand<{ _id: GenericId<Name>; _creationTime: number } & T>, Expand<F & SystemFieldValidators<Name>>>
  : V;
type DocUnion<M> = M extends GenericValidator[] ? VUnion<Infer<M[number]>, M> : never;
/** `schema.doc("t")`: the table's validator with `_id` and `_creationTime` in its fields (each variant's, in a union table). */
export type DocValidator<Name extends string, V extends GenericValidator> = V extends { readonly kind: "union"; readonly members: infer M extends GenericValidator[] }
  ? DocUnion<{ [I in keyof M]: WithSystemFields<Name, M[I]> }>
  : WithSystemFields<Name, V>;

/**
 * `schema.doc("t")` of an `.e2ee()` table: the validator of its stored document `D`. `C` are the encrypted fields (gone
 * in "required" mode, but for its bodies `S`; else optional) and `B` the blind indexes.
 */
export type StoredDocValidator<Name extends string, V, D, Mode, C extends string, B extends string, S extends string = never> = V extends { readonly fields: infer F extends PropertyValidators }
  ? VObject<
      D,
      Expand<
        Omit<F, C> &
          (Mode extends "required" ? { [K in S & keyof F]: VOptional<F[K]> } & { _e2ee: typeof e2eeEnvelopeValidator } : { [K in C & keyof F]: VOptional<F[K]> } & { _e2ee: VOptional<typeof e2eeEnvelopeValidator> }) &
          { [K in B as `_bi_${K}`]: VString<string, "optional"> } &
          SystemFieldValidators<Name>
      >
    >
  : never;

/** `validator` (a table's) with the system fields added, as Convex's `schema.doc()` does: in every variant of a union. */
export function withSystemFields(table: string, validator: GenericValidator): GenericValidator {
  if (validator.kind === "union") return v.union(...validator.members.map((m) => withSystemFields(table, m)));
  if (validator.kind === "object") return validator.extend({ _id: v.id(table), _creationTime: v.number() } satisfies PropertyValidators);
  throw new Error(`Table ${table}: its documents must be objects, or a union of objects (got ${validator.kind})`);
}

/** `withSystemFields` of a stored document (an `.e2ee()` table's, whose fields differ from its validator's). */
export function storedDocValidator(table: string, document: ObjectShape): GenericValidator {
  return withSystemFields(table, validatorFromShape(document));
}

/** Convex's JSON form of a validator (`documentType` of `export()`). `file` and `blob` are Ember's `v.file()` and `v.blob()`. */
export type ValidatorJSON =
  | { type: "null" | "number" | "bigint" | "boolean" | "string" | "bytes" | "any" | "file" | "blob" }
  | { type: "literal"; value: string | number | boolean | { $integer: string } }
  | { type: "id"; tableName: string }
  | { type: "array"; value: ValidatorJSON }
  | { type: "record"; keys: ValidatorJSON; values: { fieldType: ValidatorJSON; optional: false } }
  | { type: "object"; value: Record<string, { fieldType: ValidatorJSON; optional: boolean }> }
  | { type: "union"; value: ValidatorJSON[] };

/** A shape in Convex's JSON form. Refinements (`.min()`, ...) have none there: they say nothing about the type. */
export function validatorJson(shape: Shape): ValidatorJSON {
  switch (shape.kind) {
    case "int64":
      return { type: "bigint" };
    case "id":
      return { type: "id", tableName: shape.table };
    case "literal":
      return { type: "literal", value: typeof shape.value === "object" ? { $integer: int64Base64(BigInt(shape.value.$int64)) } : shape.value };
    case "array":
      return { type: "array", value: validatorJson(shape.item) };
    case "record":
      return { type: "record", keys: { type: "string" }, values: { fieldType: validatorJson(shape.value), optional: false } };
    case "object":
      return { type: "object", value: Object.fromEntries(Object.entries(shape.fields).map(([k, f]) => [k, { fieldType: validatorJson(f.shape), optional: f.optional }])) };
    case "union":
      return { type: "union", value: shape.members.map(validatorJson) };
    default:
      return { type: shape.kind };
  }
}

/** Convex's `{ $integer }`: the 8 bytes of an int64, little endian, in base64. */
function int64Base64(x: bigint): string {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigInt64(0, x, true);
  return btoa(String.fromCharCode(...bytes));
}

/** What `schema.tables.t.export()` returns: Convex's keys, then the two for what only Ember has. */
export type ExportedTable = {
  /** The indexes that hold **every** document. */
  indexes: Array<{ indexDescriptor: string; fields: string[] }>;
  searchIndexes: Array<{ indexDescriptor: string; searchField: string; filterFields: string[] }>;
  vectorIndexes: Array<{ indexDescriptor: string; vectorField: string; dimensions: number; filterFields: string[] }>;
  /** Ember has no staged indexes nor validators (it backfills by itself): always empty. */
  stagedDbIndexes: never[];
  stagedSearchIndexes: never[];
  stagedVectorIndexes: never[];
  documentType: ValidatorJSON;
  stagedDocumentType: undefined;
  /**
   * `{ sparse: true }` indexes. Apart from `indexes` on purpose: a sparse index leaves documents out, so code that
   * picks an index to visit every row of a tenant would skip those and report success.
   */
  sparseIndexes: Array<{ indexDescriptor: string; fields: string[] }>;
  /** Every other kind (`.aggregate()`, `.aiSearchIndex()`, a vector index that embeds text, a plugin's), as declared. */
  otherIndexes: Array<{ indexDescriptor: string; method: string; config: unknown }>;
};

/** `export()` of a table: its validator's shape and the indexes declared on it. */
export function exportTable(
  shape: Shape,
  dbIndexes: ReadonlyArray<{ name: string; fields: string[]; sparse?: boolean }>,
  pending: ReadonlyArray<{ method: string; name: string; config: unknown }>,
): ExportedTable {
  const out: ExportedTable = {
    indexes: [],
    searchIndexes: [],
    vectorIndexes: [],
    stagedDbIndexes: [],
    stagedSearchIndexes: [],
    stagedVectorIndexes: [],
    documentType: validatorJson(shape),
    stagedDocumentType: undefined,
    sparseIndexes: [],
    otherIndexes: [],
  };
  for (const i of dbIndexes) (i.sparse ? out.sparseIndexes : out.indexes).push({ indexDescriptor: i.name, fields: [...i.fields] });
  for (const { method, name, config } of pending) {
    const c = (config ?? {}) as { searchField?: unknown; vectorField?: unknown; dimensions?: unknown; filterFields?: string[] };
    const filterFields = [...(c.filterFields ?? [])];
    if (method === "searchIndex" && typeof c.searchField === "string") out.searchIndexes.push({ indexDescriptor: name, searchField: c.searchField, filterFields });
    else if (method === "vectorIndex" && typeof c.vectorField === "string" && typeof c.dimensions === "number") out.vectorIndexes.push({ indexDescriptor: name, vectorField: c.vectorField, dimensions: c.dimensions, filterFields });
    else out.otherIndexes.push({ indexDescriptor: name, method, config });
  }
  return out;
}
