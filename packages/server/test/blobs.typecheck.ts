// Types of `v.blob()` (#244, docs/design/blob-fields.md §2): a document has the reference, which only a document gives; a write also takes
// content; arguments are content alone. Checked by `tsc -b`.
import { defineSchema, defineTable, v, type BlobRef, type DataModelFromSchema, type MutationBuilder, type QueryBuilder } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const schema = defineSchema({
  tables: {
    pages: defineTable({ title: v.string(), html: v.blob(), drafts: v.optional(v.array(v.blob())), old: v.optional(v.nullable(v.blob())) }).index("by_title", ["title"]),
    plain: defineTable({ body: v.string() }),
  },
});
type DM = DataModelFromSchema<typeof schema>;
declare const mutation: MutationBuilder<DM, "public">;
declare const query: QueryBuilder<DM, "public">;

type Page = DM["pages"]["document"];
assert<Equal<Page["html"], BlobRef>>();
assert<Equal<Page["drafts"], BlobRef[] | undefined>>();
assert<Equal<Page["old"], BlobRef | null | undefined>>();
assert<Equal<DM["plain"]["document"]["body"], string>>();

export const save = mutation({
  args: { id: v.id("pages"), html: v.blob(), old: v.optional(v.nullable(v.blob())) },
  handler: (ctx, { id, html, old }) => {
    assert<Equal<typeof html, string | Uint8Array>>();
    const page = ctx.db.get(id)!;
    ctx.db.insert("pages", { title: "text", html });
    ctx.db.insert("pages", { title: "bytes", html: new Uint8Array(1), drafts: [html, page.html, "x"], old: old ?? null });
    ctx.db.insert("pages", { title: "a reference that was read", html: page.html });
    ctx.db.patch(id, { html: "new", drafts: undefined });
    ctx.db.replace(id, { title: "x", html: page.html });
    // @ts-expect-error a reference made up
    ctx.db.insert("pages", { title: "x", html: { id: "b", size: 1 } });
    // @ts-expect-error a number is no content
    ctx.db.patch(id, { html: 1 });
    // @ts-expect-error a table without a blob takes what it took
    ctx.db.insert("plain", { body: page.html });
    // @ts-expect-error bytes are no text
    ctx.db.insert("plain", { body: new Uint8Array(1) });
    return page.html;
  },
});

export const read = query({
  args: { id: v.id("pages") },
  returns: v.object({ html: v.blob(), size: v.number() }),
  handler: (ctx, { id }) => {
    const { html } = ctx.db.get(id)!;
    // @ts-expect-error the document does not have the text
    html.length;
    return { html, size: html.size };
  },
});
