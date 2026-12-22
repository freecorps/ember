import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { dueArgs, internalAction, internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { describe, metadata } from "./_metadata";
import { errors } from "./errors";
import { STUCK_AFTER_MS } from "./schema";

const MAX_SIZE = 5 * 1024 * 1024;

function requireUser(ctx: Pick<MutationCtx, "auth">) {
  const identity = ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Sign in first");
  return identity.subject;
}

// ------------------------------------------------------------------------------------------------ upload

/**
 * Step 1 of an upload. The browser asks for a ticket (`client.files.upload(file, { mutation: api.files.generateUploadUrl })`);
 * this mutation is where the app decides who may upload and how much. The ticket holds a presigned R2 URL (in
 * `ember dev`, a URL on the Worker itself).
 */
export const generateUploadUrl = mutation({
  args: { contentType: v.string(), size: v.number(), sha256: v.optional(v.string()), multipart: v.optional(v.boolean()) },
  handler: (ctx, args) => {
    requireUser(ctx);
    if (!Number.isFinite(args.size) || args.size < 0) throw errors.InvalidFileSize();
    if (args.size > MAX_SIZE) throw errors.FileTooLarge({ max: MAX_SIZE });
    return ctx.storage.generateUploadUrl(args);
  },
});

/** Step 2, once the bytes are in R2: record the upload and schedule the job that processes it. */
export const save = mutation({
  args: { storageId: v.file(), name: v.string() },
  handler: (ctx, { storageId, name }) => {
    const userId = requireUser(ctx);
    const file = ctx.storage.getMetadata(storageId);
    if (!file || file.state !== "ready") throw errors.NotUploaded();
    const id = ctx.db.insert("uploads", {
      userId,
      name: name.trim() || "untitled",
      file: storageId,
      contentType: file.contentType ?? "application/octet-stream",
      size: file.size ?? 0,
      status: "processing",
    });
    // Runs after this transaction commits; retried with backoff if it fails.
    ctx.scheduler.runAfter(0, internal.files.process, { id });
    return id;
  },
});

// ------------------------------------------------------------------------------------------------ reading

/** The caller's uploads, newest first, each with a short-lived download URL. Live: `status` flips when the job ends. */
export const list = query({
  handler: (ctx) => {
    const identity = ctx.auth.getUserIdentity();
    if (!identity) return [];
    return ctx.db
      .query("uploads")
      .withIndex("by_user", (q) => q.eq("userId", identity.subject))
      .order("desc")
      .collect()
      .map((u) => ({ ...u, url: ctx.storage.getUrl(u.file) }));
  },
});

export const remove = mutation({
  args: { id: v.id("uploads") },
  handler: (ctx, { id }) => {
    const userId = requireUser(ctx);
    const upload = ctx.db.get(id);
    if (!upload || upload.userId !== userId) throw errors.UploadNotFound();
    ctx.db.delete(id); // the file's reference count drops; R2 is cleaned up by the garbage collector
  },
});

// ------------------------------------------------------------------------------------------------ the job

/**
 * The scheduled job (an action: it runs in the Worker and may do I/O). It reads the file from R2, works out its
 * metadata and writes the result back with a mutation, which pushes it to every subscribed client.
 * Safe to run twice (`retry` may start it again): it only acts on uploads still `processing`.
 *
 * A bad file is an answer (`failed`). An error of R2 is not: it is thrown, so the scheduler retries the job, and when
 * the job gives up the upload stays `processing` until its due index takes it up.
 */
export const process = internalAction({
  args: { id: v.id("uploads") },
  handler: async (ctx, { id }) => {
    const upload = await ctx.runQuery(internal.files.get, { id });
    if (!upload || upload.status !== "processing") return;
    const stored = await ctx.storage.get(upload.file);
    const bytes = stored && new Uint8Array(await stored.arrayBuffer());
    let meta;
    try {
      if (!bytes) throw new Error("The file is missing from storage");
      meta = { ...describe(bytes, upload.contentType), ...(stored.sha256 ? { sha256: stored.sha256 } : {}) };
    } catch (e) {
      await ctx.runMutation(internal.files.finish, { id, status: "failed", error: (e as Error).message });
      return;
    }
    await ctx.runMutation(internal.files.finish, { id, status: "ready", meta });
  },
});

export const get = internalQuery({
  args: { id: v.id("uploads") },
  handler: (ctx, { id }) => ctx.db.get(id),
});

export const finish = internalMutation({
  args: {
    id: v.id("uploads"),
    status: v.union(v.literal("ready"), v.literal("failed")),
    meta: v.optional(metadata),
    error: v.optional(v.string()),
  },
  handler: (ctx, { id, status, meta, error }) => {
    if (ctx.db.get(id)?.status !== "processing") return;
    ctx.db.patch(id, { status, ...(meta ? { meta } : {}), ...(error ? { error } : {}) });
  },
});

/**
 * The due handler of `uploads.by_status` (schema.ts): an upload still `processing` 5 minutes after it was created. It
 * reads R2, which a mutation cannot, so it starts a job and leases the row to it: the shard does not deliver the upload
 * again while the job runs or waits for a retry. If the job ends and the upload is still `processing`, that is one
 * attempt: the shard tries again later, and parks the row after the last one (`ember due parked`, `ember due retry`).
 */
export const retry = internalMutation({
  args: dueArgs("uploads"),
  handler: (ctx, { ids }) => ({ leaseJob: ctx.scheduler.runAfter(0, internal.files.process, { id: ids[0]! }) }), // batch: 1
});

/** The operator's button (ember.config.ts): a job now for every upload past its time, the parked ones included. */
export const sweep = internalMutation({
  handler: (ctx) => {
    const stuck = ctx.db
      .query("uploads")
      .withIndex("by_status", (q) => q.eq("status", "processing").lt("_creationTime", ctx.now - STUCK_AFTER_MS))
      .collect();
    for (const u of stuck) ctx.scheduler.runAfter(0, internal.files.process, { id: u._id });
    return stuck.length;
  },
});

/**
 * Run by the daily cron: the uploads by status, one row per day. State of the whole app and of no row in particular, so
 * no row can be due for it: this is what stays a cron.
 */
export const countUploads = internalMutation({
  handler: (ctx) => {
    const uploads = ctx.db.aggregate("uploads", "count_by_status"); // kept by the engine: no scan of the table
    const count = (status: "processing" | "ready" | "failed") => uploads.get([status]).count;
    const totals = { processing: count("processing"), ready: count("ready"), failed: count("failed") };
    const day = new Date(ctx.now).toISOString().slice(0, 10);
    const row = ctx.db.query("uploadTotals").withIndex("by_day", (q) => q.eq("day", day)).unique();
    if (row) ctx.db.patch(row._id, totals);
    else ctx.db.insert("uploadTotals", { day, ...totals });
  },
});
