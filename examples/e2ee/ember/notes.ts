// Notes: a MIXED table ("optional"). Whether `text` is sealed is the org's signed policy (module `notes`), enforced by
// the client: while the policy leaves notes in clear the plugin sends them in clear, once it encrypts them it seals
// them. Old notes in clear move to encrypted with a data migration (`ember e2ee migrate --direction encrypt`).
import { v } from "@freecorps/ember-server";
import { e2ee } from "./e2ee";
import { mutation, query, type QueryCtx } from "./_generated/server";

const member = (ctx: QueryCtx) => void e2ee.actor(ctx as never);

export const add = mutation({
  shard: "org",
  e2ee: { table: "notes", id: "id" },
  args: { id: v.id("notes"), folder: v.string(), text: v.string() },
  handler: (ctx, { id, ...doc }) => {
    member(ctx);
    return ctx.db.insert("notes", doc, { id });
  },
});

export const list = query({
  shard: "org",
  args: { folder: v.string() },
  handler: (ctx, { folder }) => {
    member(ctx);
    return ctx.db.query("notes").withIndex("by_folder", (q) => q.eq("folder", folder)).order("desc").take(100);
  },
});

/** Every note of a folder, newest first, in pages: the client's Search Indexer backfills its local index from it. */
export const page = query({
  shard: "org",
  args: { folder: v.string(), paginationOpts: v.object({ numItems: v.number(), cursor: v.union(v.string(), v.null()) }) },
  handler: (ctx, { folder, paginationOpts }) => {
    member(ctx);
    return ctx.db.query("notes").withIndex("by_folder", (q) => q.eq("folder", folder)).order("desc").paginate(paginationOpts);
  },
});

/** The server's half of the mixed search: FTS5 over the notes in CLEAR (an encrypted note has no text here). */
export const search = query({
  shard: "org",
  args: { text: v.string(), folder: v.string(), limit: v.optional(v.number()) },
  handler: (ctx, { text, folder, limit }) => {
    member(ctx);
    return ctx.db.query("notes").withSearchIndex("search_text", (q) => q.search("text", text).eq("folder", folder)).take(limit ?? 20);
  },
});
