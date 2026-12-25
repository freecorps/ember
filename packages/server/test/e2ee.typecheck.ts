// Types of `.e2ee()` (docs/design/e2ee.md §4.3): the stored `Doc` of a "required" table has `_e2ee` and no encrypted
// field; an "optional" one is a union narrowed by `if (!doc._e2ee)`; `.index()` takes the `_bi_*` columns;
// `ctx.db.insert(t, doc, { id })`; `mutation({ e2ee: { table } })` types its args as the union. Checked by `tsc -b`.
import { defineSchema, defineTable, v, type BlobRef, type DataModelFromSchema, type E2eeEnvelope, type GenericId, type MutationBuilder, type QueryBuilder } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const fields = { mailboxId: v.string(), folder: v.string(), subject: v.string(), body: v.string(), readAt: v.optional(v.number()) };
const schema = defineSchema({
  tables: {
    sealed: defineTable(fields)
      .e2ee({ mode: "required", scope: { kind: "mailbox", field: "mailboxId" }, fields: ["subject", "body"], blindIndexes: { subject: { field: "subject" } } })
      .index("by_folder", ["folder"])
      .index("by_subject_bi", ["_bi_subject"]),
    mixed: defineTable(fields).e2ee({ mode: "optional", scope: "org", exclude: ["mailboxId", "folder", "readAt"] }),
    plain: defineTable({ x: v.number() }),
  },
});
type DM = DataModelFromSchema<typeof schema>;

// "required": the fields in clear, `_e2ee`, optional `_bi_*`; the encrypted fields are not there at all.
assert<
  Equal<
    DM["sealed"]["document"],
    { _id: GenericId<"sealed">; _creationTime: number; mailboxId: string; folder: string; readAt?: number; _e2ee: E2eeEnvelope; _bi_subject?: string }
  >
>();
// "optional": the document in clear | the encrypted one (exclude: everything else is encrypted).
type Mixed = DM["mixed"]["document"];
assert<Equal<Extract<Mixed, { _e2ee: E2eeEnvelope }>["subject"], undefined>>();
assert<Equal<Exclude<Mixed, { _e2ee: E2eeEnvelope }>["subject"], string>>();
// Without `.e2ee()`, the same type as before.
assert<Equal<DM["plain"]["document"], { _id: GenericId<"plain">; _creationTime: number; x: number }>>();
assert<Equal<"_bi_subject" extends DM["sealed"]["fieldPaths"] ? true : false, true>>();

// The rule pinned on both sides: with `blindIndexes: { body }`, `_bi_body` is an indexable field...
defineTable(fields).e2ee({ mode: "required", scope: "org", fields: ["body"], blindIndexes: { body: { field: "body" } } }).index("by_bi", ["_bi_body"]);
// ...the same `.index()` without it is the only error of the statement (no `_bi_` without blindIndexes)...
const noBlind = defineTable(fields).e2ee({ mode: "required", scope: "org", fields: ["body"] });
// @ts-expect-error `_bi_body` is not a field of a table without that blind index
noBlind.index("by_bi", ["_bi_body"]);
// ...and indexing a field in clear of the same table is fine.
noBlind.index("by_folder", ["folder"]);
// An index over the encrypted field itself is refused by `defineSchema` (runtime, e2ee.test.ts "required: no index of
// any kind over an encrypted field"), not by the types: `.index()` takes the declared document's paths (plus the `_bi_*` ones).
// @ts-expect-error fields name the table's top-level fields
defineTable(fields).e2ee({ mode: "required", scope: "org", fields: ["nope"] });
// @ts-expect-error the scope field is a field of the table
defineTable(fields).e2ee({ mode: "required", scope: { kind: "x", field: "nope" }, fields: ["body"] });

declare const query: QueryBuilder<DM, "public">;
declare const mutation: MutationBuilder<DM, "public">;
declare const id: GenericId<"sealed">;

export const read = query({
  handler: (ctx) => {
    const m = ctx.db.query("mixed").first();
    if (m && !m._e2ee) {
      assert<Equal<typeof m.subject, string>>();
      return m.subject;
    }
    const s = ctx.db.query("sealed").first();
    // @ts-expect-error the server never sees an encrypted field of a "required" table
    void s?.subject;
    return s?._e2ee.scope ?? null;
  },
});

export const write = mutation({
  handler: (ctx, _: {}) => {
    ctx.db.insert("sealed", { mailboxId: "m", folder: "in", _e2ee: {} as E2eeEnvelope }, { id });
    // @ts-expect-error a "required" table takes no field in clear
    ctx.db.insert("sealed", { mailboxId: "m", folder: "in", subject: "s", body: "b" });
    ctx.db.insert("mixed", { mailboxId: "m", folder: "in", subject: "s", body: "b" });
    ctx.db.insert("mixed", { mailboxId: "m", folder: "in", _e2ee: {} as E2eeEnvelope });
    // @ts-expect-error no field in clear beside `_e2ee`
    ctx.db.insert("mixed", { mailboxId: "m", folder: "in", subject: "s", _e2ee: {} as E2eeEnvelope });
    ctx.db.patch(id, { folder: "archive" });
    // @ts-expect-error `{ id }` is an id of the table
    ctx.db.insert("plain", { x: 1 }, { id });
    return null;
  },
});

export const send = mutation({
  e2ee: { table: "sealed", id: "id" },
  args: { id: v.id("sealed"), mailboxId: v.string(), folder: v.string(), subject: v.string(), body: v.string() },
  handler: (ctx, args) => {
    assert<Equal<typeof args, { id: GenericId<"sealed">; mailboxId: string; folder: string; _e2ee: E2eeEnvelope; _bi_subject?: string }>>();
    const { id: docId, ...doc } = args;
    return ctx.db.insert("sealed", doc, { id: docId });
  },
});

export const note = mutation({
  e2ee: { table: "mixed" },
  args: { mailboxId: v.string(), folder: v.string(), subject: v.string(), body: v.string() },
  handler: (ctx, args) => {
    if (!args._e2ee) assert<Equal<typeof args.subject, string>>();
    else assert<Equal<typeof args.subject, undefined>>();
    return ctx.db.insert("mixed", args);
  },
});

// @ts-expect-error `e2ee.table` is a table declared with .e2ee()
export const badTable = mutation({ e2ee: { table: "plain" }, handler: () => null });

// A `v.blob()` among the encrypted fields (docs/design/blob-fields.md §10): an encrypted document still has it, as the reference to
// the sealed body, and a sealed call has bytes, `null` (remove it) or nothing (keep it).
const bodies = defineSchema({
  tables: {
    pages: defineTable({ title: v.string(), html: v.blob(), more: v.optional(v.blob()), any: v.unsafeAny() }).e2ee({ mode: "required", scope: "org", fields: ["title", "html", "more", "any"] }),
    both: defineTable({ title: v.string(), html: v.nullable(v.blob()) }).e2ee({ mode: "optional", scope: "org", fields: ["title", "html"] }),
  },
  unfinishedSealedBlobs: true,
});
type BDM = DataModelFromSchema<typeof bodies>;
assert<Equal<BDM["pages"]["document"], { _id: GenericId<"pages">; _creationTime: number; html?: BlobRef; more?: BlobRef; _e2ee: E2eeEnvelope }>>();
assert<Equal<Extract<BDM["both"]["document"], { _e2ee: E2eeEnvelope }>["html"], BlobRef | undefined>>();
assert<Equal<Exclude<BDM["both"]["document"], { _e2ee: E2eeEnvelope }>["html"], BlobRef | null>>();
declare const bmutation: MutationBuilder<BDM, "public">;
export const savePage = bmutation({
  e2ee: { table: "pages" },
  args: { id: v.id("pages"), title: v.string(), html: v.optional(v.blob()) },
  handler: (ctx, { id, ...rest }) => {
    assert<Equal<typeof rest, { _e2ee: E2eeEnvelope; html?: Uint8Array | null }>>();
    ctx.db.patch(id, rest);
    ctx.db.replace(id, rest);
    ctx.db.patch(id, { _e2ee: rest._e2ee, html: ctx.db.get(id)!.html });
    ctx.db.insert("pages", { _e2ee: rest._e2ee, html: new Uint8Array(1) });
    // @ts-expect-error an encrypted field in clear
    ctx.db.patch(id, { title: "x" });
  },
});
