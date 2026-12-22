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

- **Type**: when every variant that declares it gives it the same type, that type (`storageShape`: refinements such as
  `.min()` do not count, since storage ignores them; the variants keep theirs for validation). When every declaration
  is a literal or a union of literals, the union of the distinct literals: a discriminator (`kind: v.literal("a")` /
  `v.literal("b")`). Otherwise **the union of the types** ("Fields with several types" below): the distinct members of
  the declarations, unions flattened, in order of first appearance.
- **Optional** when a variant does not declare it, or declares it optional.
- **Order**: first appearance, variant by variant (this is the column order of a new table).

### Fields with several types

A Convex union table may give one name another type in each variant (`value: v.string()` in one, `value: v.number()` in
another). The merged field is what `value: v.union(v.string(), v.number())` is on an object table, and it is stored as
that field is: a column when every member has the same column class (two `v.id()`s, a string and a string literal), else
`_json`, where each value carries its own type (an int64 is `{ "$int64": "7" }`, never the string `"7"`). So a stored
value always decodes to the value that was written, whichever variant wrote it. What each document may hold is still
the variants' business: `writeShapeOf` is unchanged.

| The field | With several types |
| --- | --- |
| A write | Checked per variant, as any field: `{ kind: "text", value: 1 }` is refused when only `kind: "number"` takes a number. |
| `v.id()` of several tables | Each variant checks its own table, foreign ids of an import included. The column is text, as for one table. |
| `.index()` | Allowed. The index key orders every value Ember stores, whatever its type (missing < null < int64 < number < boolean < string < bytes < array < object, as on Convex) and reads back exactly. Property test: `union-fields.property.test.ts`. |
| Search, vector, AI Search, aggregates, `.due()` | The index kind's own rule for a field of that union: refused by name where it needs a string, a number or a vector. A search filter on a field stored in `_json` does not find bytes, `NaN`, `-0` or an infinity, on any table (a limit of `search.ts`, not of union tables). |
| `.shard(kind, field)` | **Refused by name.** The shard key names the Durable Object, and one key has one type. Literal sets stay allowed, as before. |
| `v.file()` beside text | **Refused by name**, below. |

**`v.file()` where another variant has text.** Ember counts a document's file references from the merged document: a
string at a `v.file()` position, inside a union, is a reference when it is shaped like a storage id. If another variant
keeps text at that position (`v.string()`, `v.id()`, `v.any()`, or a literal shaped like a storage id), its text would be
counted too: a write whose text looks like a storage id would fail with `FileNotFound`, or keep a file alive that the
document does not reference. `defineSchema` refuses it and names the path (`cover`, `blocks[].src`, `meta.*`). The way
around is another field name in one of the variants, or the same `v.union(v.file(), v.string())` in both, which says
that text shaped like a storage id is a reference, as on an object table. A `v.file()` beside anything that is not text
(a number, `v.null()`, an object without text at the same path), or beside a type that already counts the same text
(`v.union(v.file(), v.any())`, when no variant has a file deeper in the value), is allowed and counted exactly, with the rule every
`v.file()` inside a union has: a string that is not shaped like a storage id references nothing.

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
- `.shard(kind, field)`: the field must be required in every variant (it is required in the merged document), with one
  type in all of them.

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
union that does not cover all its documents), or when a merged field **narrows in place**. Narrowing in place means the
same storage, and either both types are literal sets (the discriminator losing the removed variant's literal, say) or
the old type accepts every value of the new one (`v.id("users") | v.id("teams")` losing the removed variant's
`v.id("teams")`). If the table has data, the planner then decodes every row
with the stored layout and validates it against the new write shape, ids resolved as the engine resolves them under
the new schema (`idPrefix`, then the shard's foreign-id map):

- none fails: a noop ("every document matches one of the new ones"). A merged field that narrowed in place is accepted
  then, since a document matching a variant fits every merged field and its stored form does not change. On an object
  table the same narrowing is still refused outright, as before;
- some fail: a refusal with their count. The two-step flow is to keep the variant, migrate the data, then remove the
  variant;
- a replica table (`.replicated()` copy, `auth:*`): a rebuild and resync, as for its other changes.

**Any other type change is planned as on an object table**: refused while the table has data. That includes a string
becoming `v.id()` or `v.file()`, an id of another table, and any change inside a `_json` field that neither widens nor
narrows it (an id of another table in an array, say). The row check validates shapes; it is not a type migration, so it
never stands in for one.

**A field that gains or loses a type** is never read back as something else:

- *Same storage* (two ids, a string and an id, anything in `_json` before and after): a widening is a noop, since the old
  values' stored form is what the new type decodes. A narrowing is the row check above.
- *Another storage* (a `v.string()` column that becomes `string | number`, so `_json`, or the reverse): refused while the
  table has data, with the count of documents holding the field. The way around when a variant is added: give its
  field another name. When one is removed: keep the other type in one of the remaining variants (`v.optional()`).
- *File references*: the counts were made with the old type. When a changed field could count other references with the
  new one, each document's references are computed with both types, and the change is refused with the count of
  documents where they differ (a count, never a value). `fileRefsMayDiffer` (`files.ts`) decides from the types alone
  whether documents need reading: it compares the file positions each type reads, where the old type can hold text, so
  a "no" is exact and a "yes" only costs the comparison. The check has the bound of the row check: past
  `VARIANT_CHECK_MAX_ROWS` documents it refuses without reading any. It runs whatever else is refused, since
  `--allow-e2ee-*` may lift the other refusals. It applies to object tables too:

  | Change of a field with data | Before | Now |
  | --- | --- | --- |
  | Text gains `v.file()`: `v.string()` to `v.union(v.string(), v.file())` | A noop. Text shaped like a storage id then counted as a reference it had never added: deleting that document released another document's reference, and the file could be collected while still in use. | A noop when no document holds such text, else refused with the count. |
  | A reference stops counting: `v.array(v.file())` to `v.any()` | A noop. The reference was never released, so the file stayed forever. | A noop when no document holds a reference, else refused with the count. |
  | A reference counts more often: `v.union(A, B)` gains an object `C` with the file fields of both. A union counts the most any one member does, so a document could go from 1 to 2 with no new file position. | A noop, with the wrong count. | A noop when no document counts more, else refused with the count. |
  | `v.file()` leaves a union: `v.union(v.string(), v.file())` to `v.string()` | Refused as a type change. | An object table: the same. A union table: the row check, then this one, so refused while a document holds a reference. |

  *A table removed from the schema* keeps its data and its counts. Its last manifest entry is kept too
  (`_ember_meta`, key `dropped_tables`), so when the table comes back its documents are compared with the types they
  were counted with. **The exception:** a table removed by a deploy from before this change has no such entry. If it
  comes back with a type that reads other references, nothing is compared and the change is applied.

  An offline SQLite replica (`prepareLocalDatabase`) counts no references, so this check never resets it.

  A replica table is emptied and resynced instead, as for its other changes.

  A schema that does not change such a field is planned as before, and no existing manifest or hash changes.

**The check is bounded: `VARIANT_CHECK_MAX_ROWS` = 100,000 documents** (`migrate.ts`). It runs in the deploy's
preflight and again in the migration's transaction when each shard boots on the new schema, where it shares the
Durable Object's CPU budget with the rest of the boot. Decoding and validating a document costs from about 2 µs (a small one)
to 26 µs (one with 10 KB of JSON) on Node's SQLite, so 100,000 documents take from a fraction of a second to a few
seconds, while 10M could fail the boot on every wake until a rollback. The file references check reads only the changed
fields: a document's `_json` is decoded when one of them is stored there. Past the bound (found with one `LIMIT 1 OFFSET 100000` probe, no scan), the change is refused in
preflight, and at boot the same plan refuses before reading a document. The way forward is to keep the old variant,
or to move the documents to a new table with an explicit data migration. A widening (adding a variant) runs no row
check, so it is applied at any size.

The storage rules stay those of every table. A field past the 64-column cap is in `_json` whatever its type, so gaining
or losing a type moves nothing there. A merged field that moves between `_json` and a column is refused while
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
  with data, so the old planner refuses the rollback instead of accepting documents it would misread. The same holds
  for a bundle from before fields with several types: the stored merged union is a type it does not have, so it sees a
  type change on a table with data.
- **Dashboard, MCP, AI guidelines**: the schema summary (`GET /api/_ember/schema`) and the MCP `schema` tool return
  `variants` beside `document`. `ember codegen`'s AI guidelines print a union table as the union of its variants.
- **`ember import convex --dry-run`** checks each document against the variants, as the shard's import does. A snapshot
  writes an int64 as a string and bytes as base64, so a document is converted with the first variant it then matches
  (never with the merged field, where `"7"` could be either). Without a discriminator that is a guess: a row that
  matches several variants which read it as different types (`"7"` as an int64 or as text) takes the first, and the
  import warns with the table, the field and the number of documents, never a value (`--dry-run` and
  `--from-deployment` too). A `transform` in the import config sets the type. A document that matches none is converted with the merged
  document, handed to `transform`, and checked after it. `via` accepts a field whose variants have ids of several
  tables: each of them is a parent.

## Out of scope (refused for now)

- `.e2ee()` on a union table (`defineSchema` refuses it): the envelope's field split per variant needs its own design.
- Variants that are not objects, and `v.optional` around the union.
- `@freecorps/ember-testing/synthetic` refuses a union table: its generator fills a table's fields, and a union
  table's rows must each match one variant, which needs a variant chosen per row.

- `v.file()` where another variant has text, and `.shard()` on a field with several types ("Fields with several types").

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
- `packages/server/test/union-fields.test.ts` and `union-fields.property.test.ts`: fields with several types. Over
  random types per variant, every document reads back as written, an index on such a field returns the documents in the
  order of `compareValues` for any range, file refcounts equal the references a per-variant oracle counts, and a change
  of types is refused or keeps every document with every refcount equal to the references counted under the new types
  (compared before anything is deleted). `fileRefsMayDiffer` saying no is checked against `collectFiles` over random
  pairs of types.
- `packages/server/test/union-tables.typecheck.ts` (`tsc -b`): `DataModel` narrowing, typed inserts, and a mixed
  document as a type error.
- `packages/cli/test/codegen-union.test.ts`: the generated `Doc<"t">` is the union and narrowing type-checks in a
  module (a type error would be a codegen warning). Return types print as `Doc<"t">[]` and `Doc<"t"> | null`, and
  `manifest.json` carries the variants.
