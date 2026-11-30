// Zero-access email intake. Mail from the internet arrives in clear (SMTP); the email component's `email()` hook asks
// `zeroKey` for the mailbox's public key and seals the message (subject, text, HTML, attachments as encrypted files)
// to it BEFORE anything is stored: the server can never read it back. Members open it with the org's scope key.
// Who may point a mailbox at an org's key: an admin of that org, for an address on a domain the org proved it owns
// (a DNS TXT record), with the org scope's current key as the org's chain holds it; never another org's mailbox.
import { v } from "@freecorps/ember-server";
import { e2ee } from "./e2ee";
import { errors } from "./errors";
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

/**
 * Run in the org's shard: the org scope's CURRENT public key as the server's own reading of the org's chain holds it
 * (`org.scopePublicKey`). What a mailbox may be sealed to: never a key a caller made up (a key of no epoch, an old
 * epoch, another org's), even though the client already took it from its VERIFIED chain.
 */
export const orgScopeKey = internalQuery({
  args: {},
  handler: (ctx) => {
    const orgId = e2ee.orgId(ctx as never);
    return ctx.runQuery(components.e2ee.org.scopePublicKey, { orgId, scope: `org:${orgId}` }) as { scope: string; epoch: number; kem: string; publicKey: Uint8Array } | null;
  },
});

/** A domain name as claimed and compared: lowercase, labels of letters, digits and hyphens, at least one dot. */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const domainOf = (s: string): string => {
  const d = s.trim().toLowerCase().replace(/\.$/, "");
  if (!DOMAIN.test(d)) throw new Error(`not a domain: ${JSON.stringify(s)}`);
  return d;
};
/** The TXT record a claim asks for, and its value. */
const TXT_PREFIX = "_ember-mail.";
const txtValue = (token: string) => `ember-mail-verify=${token}`;

export const claimOf = internalQuery({
  args: { domain: v.string(), orgId: v.string() },
  handler: (ctx, a) => ctx.db.query("orgDomains").withIndex("by_domain", (q) => q.eq("domain", a.domain).eq("orgId", a.orgId)).unique(),
});
/** The org that VERIFIED `domain`, or null (at most one: a verified domain is never verified for a second org). */
export const verifiedOwner = internalQuery({
  args: { domain: v.string() },
  handler: (ctx, a) => ctx.db.query("orgDomains").withIndex("by_domain", (q) => q.eq("domain", a.domain)).collect().find((d) => d.verifiedAt !== undefined)?.orgId ?? null,
});

export const putClaim = internalMutation({
  args: { domain: v.string(), orgId: v.string(), token: v.string() },
  handler: (ctx, a): string => {
    const rows = ctx.db.query("orgDomains").withIndex("by_domain", (q) => q.eq("domain", a.domain)).collect();
    if (rows.some((d) => d.verifiedAt !== undefined && d.orgId !== a.orgId)) throw errors.DomainTaken();
    const mine = rows.find((d) => d.orgId === a.orgId);
    if (mine?.verifiedAt !== undefined) return mine.token;
    if (mine) ctx.db.patch(mine._id, { token: a.token });
    else ctx.db.insert("orgDomains", { domain: a.domain, orgId: a.orgId, token: a.token });
    return a.token;
  },
});

export const markVerified = internalMutation({
  args: { domain: v.string(), orgId: v.string(), token: v.string() },
  handler: (ctx, a): void => {
    const rows = ctx.db.query("orgDomains").withIndex("by_domain", (q) => q.eq("domain", a.domain)).collect();
    if (rows.some((d) => d.verifiedAt !== undefined && d.orgId !== a.orgId)) throw errors.DomainTaken();
    const mine = rows.find((d) => d.orgId === a.orgId);
    // The token read from DNS must be this claim's current one (a claim renewed meanwhile asks for the new one).
    if (!mine || mine.token !== a.token) throw errors.DomainUnverified();
    ctx.db.patch(mine._id, { verifiedAt: ctx.now });
  },
});

/**
 * An org admin claims a domain for its mailboxes: returns the DNS TXT record to publish (`_ember-mail.<domain>`,
 * `ember-mail-verify=<token>`). A domain another org verified is `DomainTaken`.
 */
export const claimDomain = action({
  errors: [errors.NotOrgAdmin, errors.DomainTaken],
  args: { orgId: v.string(), domain: v.string() },
  handler: async (ctx, a): Promise<{ name: string; value: string }> => {
    const role = await ctx.onShard(`org:${a.orgId}`).runQuery(internal.mail.roleIn, {});
    if (!role.admin || role.orgId !== a.orgId) throw errors.NotOrgAdmin();
    const domain = domainOf(a.domain);
    const token = await ctx.runMutation(internal.mail.putClaim, { domain, orgId: a.orgId, token: crypto.randomUUID().replaceAll("-", "") });
    return { name: `${TXT_PREFIX}${domain}`, value: txtValue(token) };
  },
});

/**
 * Checks the claim's TXT record over DNS-over-HTTPS (`MAIL_DNS_URL`, default Cloudflare's resolver): found, the domain
 * is verified for the org; else `DomainUnverified`.
 */
export const verifyDomain = action({
  errors: [errors.NotOrgAdmin, errors.DomainUnverified, errors.DomainTaken],
  args: { orgId: v.string(), domain: v.string() },
  handler: async (ctx, a): Promise<void> => {
    const role = await ctx.onShard(`org:${a.orgId}`).runQuery(internal.mail.roleIn, {});
    if (!role.admin || role.orgId !== a.orgId) throw errors.NotOrgAdmin();
    const domain = domainOf(a.domain);
    const claim = await ctx.runQuery(internal.mail.claimOf, { domain, orgId: a.orgId });
    if (!claim) throw errors.DomainUnverified();
    if (claim.verifiedAt !== undefined) return;
    const env = ctx.env as Record<string, unknown>;
    const base = typeof env.MAIL_DNS_URL === "string" && env.MAIL_DNS_URL ? env.MAIL_DNS_URL : "https://cloudflare-dns.com/dns-query";
    const url = `${base}?name=${encodeURIComponent(`${TXT_PREFIX}${domain}`)}&type=TXT`;
    const res = await fetch(url, { headers: { accept: "application/dns-json" } }).catch(() => null);
    const body = res?.ok ? ((await res.json().catch(() => null)) as { Answer?: { type?: number; data?: string }[] } | null) : null;
    // TXT answers come quoted, a long one split into quoted chunks: joined back before comparing.
    const values = (body?.Answer ?? []).filter((r) => r.type === 16 && typeof r.data === "string").map((r) => r.data!.replace(/"\s*"/g, "").replace(/^"|"$/g, ""));
    if (!values.includes(txtValue(claim.token))) throw errors.DomainUnverified();
    await ctx.runMutation(internal.mail.markVerified, { domain, orgId: a.orgId, token: claim.token });
  },
});

export const register = internalMutation({
  args: { name: v.string(), address: v.string(), orgId: v.string(), scope: v.string(), epoch: v.number(), wkm, publicKey: v.bytes() },
  handler: (ctx, { name, address, ...key }): void => {
    // Ownership FIRST: another org's mailbox is never touched (its address, its routing), not even rewritten as it was.
    const old = ctx.db.query("mailboxKeys").withIndex("by_mailbox", (q) => q.eq("mailbox", name)).unique();
    if (old && old.orgId !== key.orgId) throw errors.MailboxTaken();
    // Synchronous component mutation inside an internalMutation (PLAN D6; returns synchronously, never a Promise).
    ctx.runMutation(components.email.lib.upsertMailbox, { name, address });
    if (old) ctx.db.replace(old._id, { mailbox: name, ...key });
    else ctx.db.insert("mailboxKeys", { mailbox: name, ...key });
  },
});

/**
 * An org admin connects a mailbox: from now on its inbound mail is sealed to the org scope's PUBLIC key of `epoch`
 * (the client takes it from the org's VERIFIED chain, never from the server). The server checks, before anything is
 * written: the caller is an admin of `orgId`; the address's domain is verified for that org (`claimDomain`,
 * `verifyDomain`); `(epoch, wkm, publicKey)` is the org scope's CURRENT key as the org's chain state holds it; and
 * the mailbox name is not another org's.
 */
export const connect = action({
  errors: [errors.NotOrgAdmin, errors.DomainUnverified, errors.KeyMismatch, errors.MailboxTaken],
  args: { orgId: v.string(), name: v.string(), address: v.string(), epoch: v.number(), wkm, publicKey: v.bytes() },
  handler: async (ctx, a) => {
    const org = ctx.onShard(`org:${a.orgId}`);
    const role = await org.runQuery(internal.mail.roleIn, {});
    if (!role.admin || role.orgId !== a.orgId) throw errors.NotOrgAdmin();
    const at = a.address.lastIndexOf("@");
    let domain: string;
    try {
      if (at < 1) throw new Error("no domain");
      domain = domainOf(a.address.slice(at + 1));
    } catch {
      throw errors.DomainUnverified();
    }
    // `orgDomains` lives in global:main (this action's shard, as for `claimDomain`/`verifyDomain`): one place for every
    // org's claims, so a domain verified by one org is never verified by another (`DomainTaken`).
    if ((await ctx.runQuery(internal.mail.verifiedOwner, { domain })) !== a.orgId) throw errors.DomainUnverified();
    const cur = await org.runQuery(internal.mail.orgScopeKey, {});
    const kem = a.wkm === "hpke-x25519-mlkem768" ? "x-wing" : "x25519";
    const same = !!cur && cur.epoch === a.epoch && cur.kem === kem && cur.publicKey.length === a.publicKey.length && cur.publicKey.every((b, i) => b === a.publicKey[i]);
    if (!same) throw errors.KeyMismatch();
    await ctx.runMutation(internal.mail.register, { name: a.name, address: a.address, orgId: a.orgId, scope: `org:${a.orgId}`, epoch: a.epoch, wkm: a.wkm, publicKey: a.publicKey });
  },
});

export const mailboxOf = internalQuery({ args: { mailbox: v.string() }, handler: (ctx, { mailbox }) => ctx.db.query("mailboxKeys").withIndex("by_mailbox", (q) => q.eq("mailbox", mailbox)).unique()?.orgId ?? null });
/** A page of the component's threads of a mailbox (newest first) with their messages, read where the component lives. */
export const threadsOf = internalQuery({
  args: { mailbox: v.string(), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: (ctx, { mailbox, cursor }): { threads: unknown[]; isDone: boolean; cursor: string } => {
    const r = ctx.runQuery(components.email.lib.threads, { mailbox, paginationOpts: { numItems: 30, cursor: cursor ?? null } }) as { page: Array<{ _id: string }>; isDone: boolean; continueCursor: string };
    return { threads: r.page.map((t) => ctx.runQuery(components.email.lib.thread, { threadId: t._id as never })), isDone: r.isDone, cursor: r.continueCursor };
  },
});

/**
 * A member's inbox, one page of threads at a time (pass the previous page's `cursor` until `isDone`), with their
 * messages (sealed: `sealed` holds the envelope, the content fields are empty).
 */
export const inbox = action({
  args: { mailbox: v.string(), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { mailbox, cursor }) => {
    const orgId = await ctx.runQuery(internal.mail.mailboxOf, { mailbox });
    if (!orgId) return { threads: [], isDone: true, cursor: "" };
    await ctx.onShard(`org:${orgId}`).runQuery(internal.mail.roleIn, {}); // E2eeForbidden unless a member
    return ctx.runQuery(internal.mail.threadsOf, { mailbox, cursor: cursor ?? null });
  },
});
