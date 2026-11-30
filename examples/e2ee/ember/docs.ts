// Encrypted documents ("required"). The app calls `client.mutation(api.docs.add, { title, body, file })` in clear;
// the client plugin generates the id, seals { title, body, file } into `_e2ee` bound to that id, and the handler
// receives `{ id, _e2ee }` only. The server never sees a title, a body or a File DEK.
import { v } from "@freecorps/ember-server";
import { e2eeFileRefValidator } from "@freecorps/ember-e2ee/files";
import { e2ee } from "./e2ee";
import { mutation, query, type QueryCtx } from "./_generated/server";

/** Members only: anyone can name a shard, so every function checks the caller's Better Auth membership. */
const member = (ctx: QueryCtx) => void e2ee.actor(ctx as never);

export const add = mutation({
  shard: "org",
  e2ee: { table: "docs", id: "id" },
  args: { id: v.id("docs"), title: v.string(), body: v.string(), file: v.optional(e2eeFileRefValidator) },
  handler: (ctx, { id, ...doc }) => {
    member(ctx);
    return ctx.db.insert("docs", doc, { id });
  },
});

export const edit = mutation({
  shard: "org",
  e2ee: { table: "docs", id: "id" },
  args: { id: v.id("docs"), title: v.string(), body: v.string(), file: v.optional(e2eeFileRefValidator) },
  handler: (ctx, { id, ...doc }) => {
    member(ctx);
    ctx.db.replace(id, doc);
  },
});

export const remove = mutation({
  shard: "org",
  args: { id: v.id("docs") },
  handler: (ctx, { id }) => {
    member(ctx);
    ctx.db.delete(id);
  },
});

/** The newest documents (decrypted by the client plugin; the server returns envelopes). */
export const list = query({
  shard: "org",
  args: {},
  handler: (ctx) => {
    member(ctx);
    return ctx.db.query("docs").order("desc").take(50);
  },
});

export const get = query({
  shard: "org",
  args: { id: v.id("docs") },
  handler: (ctx, { id }) => {
    member(ctx);
    return ctx.db.get(id);
  },
});

/** An upload URL for an encrypted file (opaque bytes, `application/vnd.ember.e2ee-file`). */
export const generateUploadUrl = mutation({
  shard: "org",
  args: { contentType: v.string(), size: v.number(), sha256: v.optional(v.string()), multipart: v.optional(v.boolean()) },
  handler: (ctx, a) => {
    member(ctx);
    return ctx.storage.generateUploadUrl(a);
  },
});

export const fileUrl = query({
  shard: "org",
  args: { id: v.file() },
  handler: (ctx, { id }) => {
    member(ctx);
    return ctx.storage.getUrl(id);
  },
});
