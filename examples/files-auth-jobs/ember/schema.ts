import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { metadata } from "./_metadata";

/** How long an upload may stay `processing` before its shard hands it to a new job. */
export const STUCK_AFTER_MS = 5 * 60_000;

export default defineSchema({
  // One shard per Better Auth organization (`org:<organizationId>`): its members, invitations and teams are replicated
  // there (`ember.replicate` in auth.config.ts) as the read-only tables `auth:organization`, `auth:member`, ...
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    // Reference data (PLAN §22 L5): written in global:main only, copied to every org shard as a read-only table with
    // the same `_id`s and indexes, so `ctx.db.get(rateId)` and `withIndex("by_pair")` work inside any org's mutations.
    fxRates: defineTable({ base: v.string(), quote: v.string(), rate: v.number() }).index("by_pair", ["base", "quote"]).replicated(),
    // An org's prices, in its shard, pointing at the rate they used.
    quotes: defineTable({ org: v.string(), rateId: v.id("fxRates"), amount: v.number(), converted: v.number() }).shard("org", "org"),
    // Links to join an organization (invites.ts), in its shard. The row, not the link, says who may still join. The token
    // itself is never stored: whoever reads this table can open no link.
    inviteLinks: defineTable({
      org: v.string(),
      tokenHash: v.string(),
      createdBy: v.string(),
      expiresAt: v.nullable(v.number()),
      usedBy: v.nullable(v.string()),
      usedAt: v.nullable(v.number()),
    })
      .shard("org", "org")
      .index("by_token_hash", ["tokenHash"])
      .index("by_used_by", ["usedBy", "usedAt"]),
    uploads: defineTable({
      userId: v.string(), // the Better Auth user id (`ctx.auth.getUserIdentity().subject`)
      name: v.string(),
      // A reference to a file in R2. The engine counts references: the object is garbage-collected after the last
      // document pointing at it is deleted.
      file: v.file(),
      contentType: v.string(),
      size: v.number(),
      // `processing` until the scheduled job has looked at the file; then `ready` (with `meta`) or `failed`.
      status: v.union(v.literal("processing"), v.literal("ready"), v.literal("failed")),
      meta: v.optional(metadata),
      error: v.optional(v.string()),
    })
      .index("by_user", ["userId"])
      // A due index: an upload still `processing` 5 minutes after it was created wakes its shard, which hands it to
      // `files.retry`. One that finished in time is outside `where`, so it wakes nothing. `batch: 1`: each upload gets a
      // job and a lease of its own, so a file whose job keeps failing is charged alone.
      .index("by_status", ["status"])
      .due("_creationTime", internal.files.retry, { where: { status: "processing" }, after: STUCK_AFTER_MS, batch: 1 })
      // The number of uploads in each status, for the daily cron.
      .aggregate("count_by_status", { by: ["status"], count: true }),
    // One row per day, written by a cron (crons.ts).
    uploadTotals: defineTable({ day: v.string(), processing: v.number(), ready: v.number(), failed: v.number() }).index("by_day", ["day"]),
  },
});
