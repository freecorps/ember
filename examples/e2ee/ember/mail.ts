// Zero-access email intake. Mail from the internet arrives in clear (SMTP); the email component's `email()` hook asks
// `zeroKey` for the mailbox's public key and seals the message (subject, text, HTML, attachments as encrypted files)
// to it BEFORE anything is stored: the server can never read it back. Members open it with the org's scope key.
import { v } from "@freecorps/ember-server";
import { e2ee } from "./e2ee";
import { internal } from "./_generated/api";
import { action, components, internalMutation, internalQuery } from "./_generated/server";

const wkm = v.union(v.literal("hpke-x25519"), v.literal("hpke-x25519-mlkem768"));

/** The email component's key hook (`config.zeroAccess.key`): runs on the component's shard (global:main). */
export const zeroKey = internalQuery({
  args: { mailbox: v.string() },
  handler: (ctx, { mailbox }) => {
    const k = ctx.db.query("mailboxKeys").withIndex("by_mailbox", (q) => q.eq("mailbox", mailbox)).unique();
    return k ? { scope: k.scope, epoch: k.epoch, wkm: k.wkm, publicKey: k.publicKey } : null;
  },
});

/** Run in the org's shard: the caller's Better Auth role there (admins connect mailboxes, members read them). */
export const roleIn = internalQuery({ args: {}, handler: (ctx) => ({ orgId: e2ee.orgId(ctx as never), admin: e2ee.isAdmin(ctx as never) }) });

export const register = internalMutation({
  args: { name: v.string(), address: v.string(), orgId: v.string(), scope: v.string(), epoch: v.number(), wkm, publicKey: v.bytes() },
  handler: (ctx, { name, address, ...key }): void => {
    ctx.runMutation(components.email.lib.upsertMailbox, { name, address });
    const old = ctx.db.query("mailboxKeys").withIndex("by_mailbox", (q) => q.eq("mailbox", name)).unique();
    if (old && old.orgId !== key.orgId) throw new Error("mailbox belongs to another org");
    if (old) ctx.db.replace(old._id, { mailbox: name, ...key });
    else ctx.db.insert("mailboxKeys", { mailbox: name, ...key });
  },
});

/**
 * An org admin connects a mailbox: from now on its inbound mail is sealed to the org scope's PUBLIC key of `epoch`
 * (the client takes it from the org's VERIFIED chain, never from the server).
 */
export const connect = action({
  args: { orgId: v.string(), name: v.string(), address: v.string(), epoch: v.number(), wkm, publicKey: v.bytes() },
  handler: async (ctx, a) => {
    const role = await ctx.onShard(`org:${a.orgId}`).runQuery(internal.mail.roleIn, {});
    if (!role.admin) throw new Error("only an org admin connects a mailbox");
    await ctx.runMutation(internal.mail.register, { name: a.name, address: a.address, orgId: a.orgId, scope: `org:${a.orgId}`, epoch: a.epoch, wkm: a.wkm, publicKey: a.publicKey });
  },
});

export const mailboxOf = internalQuery({ args: { mailbox: v.string() }, handler: (ctx, { mailbox }) => ctx.db.query("mailboxKeys").withIndex("by_mailbox", (q) => q.eq("mailbox", mailbox)).unique()?.orgId ?? null });
/** The component's thread list and one thread (its messages), read where the component lives. */
export const threadsOf = internalQuery({ args: { mailbox: v.string() }, handler: (ctx, { mailbox }): { page: Array<{ _id: string }> } => ctx.runQuery(components.email.lib.threads, { mailbox }) as never });
export const threadOf = internalQuery({ args: { threadId: v.string() }, handler: (ctx, { threadId }): unknown => ctx.runQuery(components.email.lib.thread, { threadId: threadId as never }) });

/** A member's inbox: the threads with their messages (sealed: `sealed` holds the envelope, the content fields are empty). */
export const inbox = action({
  args: { mailbox: v.string() },
  handler: async (ctx, { mailbox }) => {
    const orgId = await ctx.runQuery(internal.mail.mailboxOf, { mailbox });
    if (!orgId) return [];
    await ctx.onShard(`org:${orgId}`).runQuery(internal.mail.roleIn, {}); // E2eeForbidden unless a member
    const threads = await ctx.runQuery(internal.mail.threadsOf, { mailbox });
    const out: unknown[] = [];
    for (const t of threads.page) out.push(await ctx.runQuery(internal.mail.threadOf, { threadId: t._id }));
    return out;
  },
});
