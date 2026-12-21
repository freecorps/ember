# Union document tables (#245)

`defineTable(v.union(v.object(A), v.object(B), ...))`, as on Convex: one table whose documents are any one of
several object shapes (*variants*), usually told apart by a literal field (`kind: v.literal("a")`).

## Summary

A union table is stored exactly like an object table whose fields are the **merged** fields of its variants. Every
layer that reads `TableManifest.document` (layout, DDL, compact storage, index encoding, the migration planner's
field rules, replicas, `runLocalQuery`, the importer's copy of fields) keeps reading one object shape and does not
change. Only the places that **validate a write**, and the planner's check of **existing rows**, see the variants.

## Manifest

- `TableManifest.document`: the merged object shape (below).
- `TableManifest.variants?: ObjectShape[]`: the variants' shapes, in declaration order. It is present only on a union
  table, so no existing schema's hash or version changes.
- `writeShapeOf(t)` (server `variants.ts`, re-exported by `schema.ts`) is the shape a write must match:
  `{ kind: "union", members: variants }` for a union table, else `document`. It returns one union object per
  `variants` array (a `WeakMap`), so the validator compiles its predicate once per table, not once per write.

## Column derivation (the merged document)

For each field name in any variant:

- **Type**: every variant that declares it gives it the same type (`storageShape`: refinements such as `.min()` do not
  count, since storage ignores them; the variants keep theirs for validation). The one exception is literals: when
  every declaration is a literal or a union of literals, the merged type is the union of the distinct literals. This
  is what makes a discriminator (`kind: v.literal("a")` / `v.literal("b")`) possible. Any other conflict is an error
  from `defineSchema` (so `ember codegen` fails with it), naming the table, the field and the two variants.
- **Optional** when a variant does not declare it, or declares it optional.
- **Order**: first appearance, variant by variant (this is the column order of a new table).

Variants must be objects. A nested union is flattened. `v.optional(v.union(...))` is refused, and so is a union with a
non-object member.

## Writes

`insert`, `patch` and `replace` validate the whole resulting document against the union, as today against
`document`: one variant must accept it, and a document mixing two variants' fields is refused (`ValidationError`, with
the path of the member that got furthest). This applies in the engine, in local optimistic mutations
(`local-mutation.ts`) and in `ember import`. `schemaValidation: false` turns it off, as it does today.

The import's one check, `checkImportDoc(table, t, raw, o)`, takes the table's whole manifest entry (document,
`variants`, `.e2ee()`) rather than its parts, so no caller can check a document against part of the table. The shard's
import, `ember import convex` (each document, dry run included) and `ember import verify` run it. The sample check
`ember import convex` makes before uploading (`sampleCheck`: the first 500 documents of each table, converted but
not yet transformed or routed) is a separate, earlier warning: it validates them directly against the variants (an
`.e2ee()` table's stored document) and lists fields missing from the schema. It is not `checkImportDoc`.

## Indexes

- `.index()` on any field of any variant, as on an object table, where a field some variants lack is an optional
  field. A full index holds every document, and the variants without the field sort first under its absent key. That
  is Convex's behaviour, so `.withIndex("by_x").collect()` keeps returning every variant after a migration.
- `{ sparse: true }` (an Ember index option) leaves out the documents without the field. It is the natural choice
  for an index on one variant's field, but it is never required: requiring it would change what an unbounded scan
  returns.
- Index encoding does not change. A missing field encodes as it does today in a full index, or the document is left
  out of a sparse one.
- Plugin indexes (search, vector, AI Search, aggregates) parse against the merged document: a document of a variant
  without the indexed field is treated as one where the field is absent.
- `.shard(kind, field)`: the field must be required in every variant (it is required in the merged document).

## Types

- `Doc<"t">` (server `DataModelFromSchema` and codegen's `dataModel.d.ts`) is the union of the variants, each with
  `_id` and `_creationTime`. Narrowing works as on Convex: `if (doc.kind === "a") doc.a`.
- Inferred return types in `api.d.ts` print such a document as `Doc<"t">` (`Doc<"t">[]`, `Doc<"t"> | null`): the
  printer folds the union members that together are exactly the table's document back into the name.
- `ctx.db.insert` / `replace` take the union without system fields (`WithoutSystemFields` distributes over it).
  `patch` takes a partial of the union.
- `.index()` paths: any variant's paths (`fieldPaths` of a union validator).

## Migration planner

The merged document is diffed field by field as today, so **adding a variant** usually reads as new optional fields
(a noop in `_json`, or `addColumn`), fields that become optional, and a discriminator widened by a new literal (a
widening, a noop). **Removing a variant** reads as removed fields (refused while documents still hold them) and fields
that become required (refused with the count of documents missing them), as for any object table.

One more rule covers what the merged document does not show. It applies when the old write shape accepts a value the
new one does not (`shapeAccepts(old, new)` is false: a variant removed or tightened, or an object table becoming a
union that does not cover all its documents), or when a merged **literal set** narrows in place. Narrowing in place
means the same storage, old and new types both literal sets (a literal or a union of literals), the new one smaller:
the discriminator losing the removed variant's literal, say. If the table has data, the planner then decodes every row
with the stored layout and validates it against the new write shape, ids resolved as the engine resolves them under
the new schema (`idPrefix`, then the shard's foreign-id map):

- none fails: a noop ("every document matches one of the new ones"). A merged literal set that narrowed in place is
  accepted then, since a document matching a variant fits every merged field. On an object table the same narrowing
  is still refused outright, as before;
- some fail: a refusal with their count. The two-step flow is to keep the variant, migrate the data, then remove the
  variant;
- a replica table (`.replicated()` copy, `auth:*`): a rebuild and resync, as for its other changes.

**Any other type change is planned as on an object table**: refused while the table has data. That includes a string
becoming `v.id()` or `v.file()`, an id of another table, a union of ids narrowed, and any change inside a `_json` field
(an id in an array, say). The row check validates shapes; it is not a type migration (a `v.file()` field's values must
be refcounted, an id must point at its table), so it never stands in for one.

**The check is bounded: `VARIANT_CHECK_MAX_ROWS` = 100,000 documents** (`migrate.ts`). It runs in the deploy's
preflight and again in the migration's transaction when each shard boots on the new schema, where it shares the
Durable Object's CPU budget with the rest of the boot. Decoding and validating a document costs about 1.7 µs on SQLite,
so 100,000 documents is well under a second, while 10M would be about 17 s and could fail the boot on every wake
until a rollback. Past the bound (found with one `LIMIT 1 OFFSET 100000` probe, no scan), the change is refused in
preflight, and at boot the same plan refuses before reading a document. The way forward is to keep the old variant,
or to move the documents to a new table with an explicit data migration. A widening (adding a variant) runs no row
check, so it is applied at any size.

The storage rules stay those of every table. A merged field that moves between `_json` and a column is refused while
the table has data, whatever the documents hold, and no data migration lifts that while the table has any document.
On a union table such a move comes from a change of optionality, and the refusal names the way around it:

- **Adding a variant without a nullable field** the others require makes the merged field optional and nullable,
  which only `_json` stores (a column cannot tell `null` from absent). The hint: declare the field with the same
  validator in the new variant.
- **Removing the last variant without it** (or that declared it optional) makes it required and nullable, a column.
  The hint: keep it optional in one of the remaining variants.

The property test models both rules (storage moves, and type changes other than widenings and literal sets).

## Existing rows, old clients, old shards

- **Existing rows** are never rewritten. Turning an object table into a union, or adding a variant, needs no data
  migration, except that a variant that leaves out a nullable field the others require is refused while the table
  has data (a storage move, above: declare the field in the new variant). Narrowing is checked as above, up to
  100,000 documents.
- **DDL**: the merged fields get columns by the usual layout rules. A union table and the object table with the same
  merged fields have the same DDL.
- **Wire, `runLocalQuery`, offline caches**: documents are plain objects, so nothing changes on the wire or in stored
  caches. Local queries read with the merged document. `documentsIn` (what an offline store replicates from a result)
  takes an object for a stored document only when it matches a variant, so a computed object mixing two is skipped. Local optimistic writes validate against the union like the
  server's, so an optimistic write the server would refuse is refused locally too.
- **Replicas**: a `.replicated()` union table copies its rows as any table does. The copy's manifest carries `variants`.
- **Old clients**: they only see documents, and a document of a union table is one valid object, so an old client is
  unaffected.
- **Old shards**: schema and runtime ship in one bundle, and a shard migrates to the bundle's manifest on its first
  contact, so a shard never validates against a manifest it does not understand. A runtime older than this change
  could not have defined a union table (`defineTable` threw). The manifest's `variants` is optional: preflight checks
  that it is an array of object shapes.
- **Rollback** to a bundle from before this change: its schema has no union table, and its planner diffs the stored
  merged document against its own document. A document of a variant the old object table lacks holds a field the old
  document does not have, or a discriminator literal outside the old type. That is a removed field or a narrowed type
  with data, so the old planner refuses the rollback instead of accepting documents it would misread.
- **Dashboard, MCP, AI guidelines**: the schema summary (`GET /api/_ember/schema`) and the MCP `schema` tool return
  `variants` beside `document`. `ember codegen`'s AI guidelines print a union table as the union of its variants.
- **`ember import convex --dry-run`** checks each document against the variants, as the shard's import does.

## Out of scope (refused for now)

- `.e2ee()` on a union table (`defineSchema` refuses it): the envelope's field split per variant needs its own design.
- Variants that are not objects, and `v.optional` around the union.
- `@freecorps/ember-testing/synthetic` refuses a union table: its generator fills a table's fields, and a union
  table's rows must each match one variant, which needs a variant chosen per row.

## Acceptance tests

- `packages/server/test/union-tables.test.ts`, the public fixture. It covers a 2-variant table with inserts of both
  variants, a mixed document refused by insert, patch and replace (and by a local optimistic mutation and by
  `checkImportDoc`), an index on a shared field, and a sparse index on a variant field. It also covers migrations:
  adding a variant, removing one with and without matching data, narrowing a variant, and turning an object table into
  a union.
- `packages/server/test/union-tables.property.test.ts`, two properties over random variant sets and documents,
  checked against an oracle written from the variants' definitions, not the validator. First, the engine and a local
  optimistic mutation accept a document exactly when some variant accepts it. Second, a change of variants migrates
  exactly when every stored document matches a new variant, and no merged field moves storage.
- `packages/server/test/union-tables.typecheck.ts` (`tsc -b`): `DataModel` narrowing, typed inserts, and a mixed
  document as a type error.
- `packages/cli/test/codegen-union.test.ts`: the generated `Doc<"t">` is the union and narrowing type-checks in a
  module (a type error would be a codegen warning). Return types print as `Doc<"t">[]` and `Doc<"t"> | null`, and
  `manifest.json` carries the variants.
