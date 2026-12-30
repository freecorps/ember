// Test-only functions (not part of the app).
import { EmberError, v } from "@freecorps/ember-server";
import { action, fromAuth, internalMutation, internalQuery, mutation, query } from "../ember/_generated/server";

/** Uploads as the app would have left them after losing their jobs: `processing`, and no job scheduled. In one transaction. */
export const insertStuck = mutation({
  args: { storageId: v.file(), names: v.array(v.string()) },
  handler: (ctx, { storageId, names }) => {
    const file = ctx.storage.getMetadata(storageId)!;
    return names.map((name) =>
      ctx.db.insert("uploads", {
        userId: ctx.auth.getUserIdentity()!.subject,
        name,
        file: storageId,
        contentType: file.contentType ?? "application/octet-stream",
        size: file.size ?? 0,
        status: "processing",
      }),
    );
  },
});

/** Deletes every upload: `_creationTime` never goes below a table's newest document, so a test that fakes an old one starts empty. */
export const clearUploads = mutation({
  args: {},
  handler: (ctx) => {
    for (const u of ctx.db.query("uploads").collect()) ctx.db.delete(u._id);
  },
});

/** What the daily cron wrote. */
export const totals = query({ args: {}, handler: (ctx) => ctx.db.query("uploadTotals").collect() });

/** Issues one Auth command (#235): the shard's alarm sends it to the Auth DO (singletons.test.ts). */
export const renameUser = mutation({
  args: { userId: v.string(), name: v.string() },
  handler: (ctx, { userId, name }) => void ctx.authCommands.user.update([{ field: "id", value: userId }], { name }),
});

/** One read, one write or none of `ctx.authAdmin` (#235), with the authority of the shard it runs on (singletons.test.ts). */
export const authAdmin = action({
  args: { op: v.string(), userId: v.string() },
  handler: async (ctx, { op, userId }) => {
    const where = [{ field: "id", value: userId }];
    if (op === "read") return ctx.authAdmin.user.findOne(where, { select: ["id", "name"] });
    return op === "write" ? ctx.authAdmin.user.update(where, { name: "Renamed" }) : null;
  },
});

/** Organization data written by Auth commands (#235): what a server-side admin task of `global:main` does (orgs.test.ts). */
export const orgCommands = mutation({
  args: { orgId: v.string(), name: v.optional(v.string()), removeMember: v.optional(v.string()) },
  handler: (ctx, { orgId, name, removeMember }) => {
    if (name !== undefined) ctx.authCommands.organization.update([{ field: "id", value: orgId }], { name });
    if (removeMember !== undefined) ctx.authCommands.member.delete([{ field: "id", value: removeMember }]);
  },
});

/** Tries to write a replica table from app code (refused: `ReadOnlyTable`). */
export const writeMember = mutation({
  shard: "org",
  args: {},
  handler: (ctx) => ctx.db.insert("auth:member", { id: "forged", organizationId: "x", userId: "me", role: "owner", createdAt: 0 }),
});

/** Checks the session at each call; who ran it (operator.test.ts). */
export const sensitiveWho = mutation({
  shard: { org: fromAuth("org", { operator: { claim: "platformRole", in: ["support"] } }) },
  sensitive: true,
  handler: (ctx) => ({ operator: ctx.auth.operator?.value ?? null, org: ctx.auth.getUserIdentity()?.claims?.org ?? null }),
});

/** What a `sendResetPassword` calls (worker.ts, auth-callbacks.test.ts): in place of a table of mails, a row that has room for one. */
export const queueReset = internalMutation({
  shard: "org",
  args: { org: v.string(), to: v.string(), token: v.string() },
  handler: (ctx, { org, to, token }) => {
    if (ctx.auth.getUserIdentity()) throw new Error("a callback of Better Auth has no identity");
    ctx.db.insert("inviteLinks", { org, createdBy: to, tokenHash: token, expiresAt: null, usedBy: null, usedAt: null });
    return { queued: ctx.db.query("inviteLinks").collect().length };
  },
});
export const resets = internalQuery({
  shard: "org",
  args: { org: v.string() },
  handler: (ctx) => ctx.db.query("inviteLinks").collect().map((r) => ({ to: r.createdBy, token: r.tokenHash })),
});
const refused = new Map<string, number>();
/** Throws the first `times` it runs, then answers how many times it ran. */
export const refuse = mutation({
  shard: "org",
  args: { org: v.string(), times: v.number() },
  handler: (_ctx, { org, times }) => {
    const n = (refused.get(org) ?? 0) + 1;
    refused.set(org, n);
    if (n <= times) throw new EmberError("Busy", "not now", { n });
    return n;
  },
});
