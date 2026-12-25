/** The Ember app on the other side: who `ctx.auth` says is calling, and the profile copy the outbox keeps in sync. */
import { action, authCommandResult, defineSchema, defineTable, internalMutation, mutation, query, unsafeRef, v, type AuthAdminModel, type AuthCommandModel, type AuthCommandOptions, type AuthCommandValue, type AuthCommandWhere } from "@freecorps/ember-server";

export const schema = defineSchema({
  tables: {
    // What `internal.users.sync` received, as is (the tests check no hidden field ever arrives), and the outbox row's
    // key (`<event>:<id>:recovered:<seq>` for a change the alarm recovered from the journal instead of a hook).
    profiles: defineTable({ userId: v.string(), event: v.string(), key: v.string(), fields: v.array(v.string()), user: v.any() }).index("by_user", ["userId"]),
    // What the trigger on `auth:subscription` saw (#235, `subscriptions.test.ts`).
    subscriptionLog: defineTable({ reference: v.string(), change: v.any() }),
    // What the trigger on `auth:member` saw (#765, `serial-ids.test.ts`).
    memberLog: defineTable({ change: v.any() }),
    // Auth commands (#235, `commands.test.ts`): one row per run of `commandDone`, a command's `onComplete`.
    // Session events (#235, `session-events.test.ts`), as the subscriber got them.
    sessionEvents: defineTable({ userId: v.string(), event: v.any() }).index("by_user", ["userId"]),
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

export { onSession } from "./session-events-world.ts";
export const sessionEvents = query({
  args: { userId: v.string() },
  handler: (ctx, { userId }) => ctx.db.query("sessionEvents").withIndex("by_user", (q) => q.eq("userId", userId)).collect().map((r) => r.event),
});

/** What an organization's shard holds of its subscriptions, and what the trigger on them saw (#235, `subscriptions.test.ts`). */
export const subscriptions = query({
  args: {},
  handler: (ctx) => ({ rows: ctx.db.query("auth:subscription" as never).collect() as unknown[], log: ctx.db.query("subscriptionLog").collect().map((r) => r.change as unknown) }),
});

/** What an organization's shard holds of its organization's rows, and what the trigger on its members saw (#765, `serial-ids.test.ts`). */
export const organizationCopies = query({
  args: {},
  handler: (ctx) => ({
    ...Object.fromEntries(["organization", "member", "invitation", "team", "teamMember", "user"].map((m) => [m, ctx.db.query(`auth:${m}` as never).collect() as unknown[]])),
    log: ctx.db.query("memberLog").collect().map((r) => r.change as unknown),
  }),
});
/** The organization's members as an app looks them up: by the id of another copy. */
export const membersOf = query({
  args: { organizationId: v.string(), userId: v.string() },
  handler: (ctx, { organizationId, userId }) => {
    type Rows = { withIndex(name: string, of: (q: { eq(f: string, v: string): unknown }) => unknown): { collect(): unknown[] } };
    const rows = (table: string) => ctx.db.query(table as never) as unknown as Rows;
    return { members: rows("auth:member").withIndex("by_organizationId", (q) => q.eq("organizationId", organizationId)).collect(), users: rows("auth:user").withIndex("by_source_id", (q) => q.eq("id", userId)).collect() };
  },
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

type AdminCall = { model: string; op: "create" | "update" | "delete" | "deleteMany"; where?: AuthCommandWhere[]; data?: Record<string, AuthCommandValue>; key?: string };
/** Makes the writes through `ctx.authAdmin`, one after the other, and records what each answered (`commandResults`, under `mark`). */
export const adminWrites = action({
  args: { calls: v.array(v.any()), mark: v.string() },
  handler: async (ctx, { calls, mark }): Promise<void> => {
    const results: unknown[] = [];
    for (const { model, op, where = [], data = {}, key } of calls as AdminCall[]) {
      const m = (ctx.authAdmin as unknown as Record<string, AuthAdminModel>)[model]!;
      const opts = key === undefined ? {} : { key };
      results.push((await (op === "create" ? m.create(data, opts) : op === "update" ? m.update(where, data, opts) : op === "delete" ? m.delete(where, opts) : m.deleteMany(where, opts))) ?? null);
    }
    await ctx.runMutation(unsafeRef<"mutation">("app:recorded"), { mark, results });
  },
});
export const recorded = internalMutation({
  args: { mark: v.string(), results: v.array(v.any()) },
  handler: (ctx, { mark, results }) => {
    ctx.db.insert("commandResults", { commandId: mark, result: results });
  },
});
/** Runs `adminWrites` as a job of this shard. */
export const scheduleAdminWrites = mutation({
  args: { calls: v.array(v.any()), mark: v.string() },
  handler: (ctx, args) => ctx.scheduler.runAfter(0, unsafeRef<"action">("app:adminWrites"), args),
});
