/** The Ember app on the other side: who `ctx.auth` says is calling, and the profile copy the outbox keeps in sync. */
import { authCommandResult, defineSchema, defineTable, internalMutation, mutation, query, v, type AuthCommandModel, type AuthCommandOptions, type AuthCommandValue, type AuthCommandWhere } from "@freecorps/ember-server";

export const schema = defineSchema({
  tables: {
    // What `internal.users.sync` received, as is (the tests check no hidden field ever arrives), and the outbox row's
    // key (`<event>:<id>:recovered:<seq>` for a change the alarm recovered from the journal instead of a hook).
    profiles: defineTable({ userId: v.string(), event: v.string(), key: v.string(), fields: v.array(v.string()), user: v.any() }).index("by_user", ["userId"]),
    // Auth commands (#235, `commands.test.ts`): one row per run of `commandDone`, a command's `onComplete`.
    commandResults: defineTable({ commandId: v.string(), result: v.any() }).index("by_command", ["commandId"]),
  },
});

export const whoami = query({
  args: {},
  handler: (ctx) => {
    const identity = ctx.auth.getUserIdentity();
    return identity ? { subject: identity.subject, claims: identity.claims ?? {} } : null;
  },
});

export const profiles = query({
  args: { userId: v.string() },
  handler: (ctx, { userId }) => ctx.db.query("profiles").withIndex("by_user", (q) => q.eq("userId", userId)).collect(),
});

/** `authOutbox()`'s default target (`internal.users.sync`). */
export const sync = internalMutation({
  args: { event: v.string(), user: v.any(), key: v.string() },
  handler: (ctx, { event, user, key }) => {
    const u = user as Record<string, unknown>;
    ctx.db.insert("profiles", { userId: String(u.id), event, key, fields: Object.keys(u).sort(), user: u });
  },
});

/** `onComplete` of the commands below (#235): records each run, so a second one would show. */
export const commandDone = internalMutation({
  args: authCommandResult,
  handler: (ctx, result) => {
    ctx.db.insert("commandResults", { commandId: result.id, result });
  },
});

type Command = { model: string; op: "create" | "update" | "delete" | "deleteMany"; where?: AuthCommandWhere[]; data?: Record<string, AuthCommandValue>; key?: string; silent?: boolean };

/** Issues Auth commands from one mutation; answers their ids (and a create's `rowId`). */
export const issue = mutation({
  args: { commands: v.array(v.any()), fail: v.optional(v.boolean()) },
  handler: (ctx, { commands, fail }) => {
    const ids = (commands as Command[]).map(({ model, op, where = [], data = {}, key, silent }) => {
      const m = (ctx.authCommands as unknown as Record<string, AuthCommandModel>)[model]!;
      const opts: AuthCommandOptions = { ...(silent ? {} : { onComplete: "app:commandDone" }), ...(key === undefined ? {} : { key }) };
      if (op === "create") return m.create(data, opts);
      if (op === "update") return m.update(where, data, opts);
      return op === "delete" ? m.delete(where, opts) : m.deleteMany(where, opts);
    });
    if (fail) throw new Error("the mutation fails after issuing");
    return ids;
  },
});

export const commandResults = query({
  args: { ids: v.array(v.string()) },
  handler: (ctx, { ids }) => ids.map((id) => ctx.db.query("commandResults").withIndex("by_command", (q) => q.eq("commandId", id)).collect().map((r) => r.result as unknown)),
});
