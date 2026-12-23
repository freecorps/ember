// Links that let whoever holds one join an organization, with `ctx.tokens` (docs/design/routing.md §2). Better Auth's own
// invitations go to one email address; these go to a chat, a QR code or a poster.
//
// Somebody opening a link has no session with the organization, and the link must not say which one it is for in a way
// that can be changed. The token leads the request (http.ts) to the organization's shard, and the row there decides.
//
// Put the token in the link's fragment (`https://app.example/#invite=<token>`) and send it in a POST, as http.ts expects:
// a fragment is in no server's log and in no Referer, and a mail scanner that opens the link uses nothing up.
import { v } from "@freecorps/ember-server";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { errors } from "./errors";

const DAY = 24 * 60 * 60_000;
/**
 * How long we give a new member to appear in `auth:member`. A guess, not a promise: it usually takes well under a second.
 * Somebody who joins with a second link while the replica is further behind than this uses that link up for nothing. They
 * never get a second member row: the command answers `Conflict` when the organization has them already.
 */
const JOINING_MS = 60_000;

const memberOf = (ctx: QueryCtx, userId: string) => ctx.db.query("auth:member").withIndex("by_userId", (q) => q.eq("userId", userId)).first();

const isAdmin = (ctx: QueryCtx, userId: string) => {
  const role = memberOf(ctx, userId)?.role;
  return role === "owner" || role === "admin";
};

function requireAdmin(ctx: MutationCtx): string {
  const me = ctx.auth.require().subject;
  if (!isAdmin(ctx, me)) throw errors.NotAnAdmin();
  return me;
}

/** A link's token, for one person and a week. It is shown once: the table keeps its hash. */
export const create = mutation({
  shard: { org: "org" },
  args: { org: v.string() },
  errors: [errors.NotAnAdmin],
  handler: (ctx, { org }) => {
    const createdBy = requireAdmin(ctx);
    const { token, hash, expiresAt } = ctx.tokens.mint({ purpose: "join-organization", ttlMs: 7 * DAY });
    const id = ctx.db.insert("inviteLinks", { org, tokenHash: hash, createdBy, expiresAt, usedBy: null, usedAt: null });
    return { id, token, expiresAt };
  },
});

/** Ends a link. Nothing else has to be told: without its row, the token opens nothing. */
export const revoke = mutation({
  shard: { org: "org" },
  args: { org: v.string(), id: v.id("inviteLinks") },
  errors: [errors.NotAnAdmin],
  handler: (ctx, { id }) => {
    requireAdmin(ctx);
    if (ctx.db.get(id)) ctx.db.delete(id);
  },
});

const linkOf = (ctx: QueryCtx, tokenHash: string) => ctx.db.query("inviteLinks").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).unique();

/**
 * The organization a link opens, or `InviteGone`. The expiry again: a request may arrive long after `verify`. A link
 * lasts no longer than its maker's role (somebody removed could come back with it) or than the organization.
 */
function openLink(ctx: QueryCtx, link: Doc<"inviteLinks"> | null) {
  const organization = ctx.db.query("auth:organization").first();
  if (!link || link.usedBy !== null || (link.expiresAt !== null && link.expiresAt <= ctx.now) || !organization || !isAdmin(ctx, link.createdBy)) throw errors.InviteGone();
  return { link, organization };
}

/** What the page shows before the button: the organization's name. Uses nothing up. */
export const look = internalQuery({
  shard: "org",
  args: { tokenHash: v.string() },
  handler: (ctx, { tokenHash }) => {
    const { link, organization } = openLink(ctx, linkOf(ctx, tokenHash));
    return { org: link.org, name: organization.name };
  },
});

/**
 * Uses the link up and makes the caller a member, in one transaction: of two requests at once, one finds it used. The
 * Auth command is sent once the mutation commits, and the new `auth:member` row comes back like any other.
 */
export const accept = internalMutation({
  shard: "org",
  args: { tokenHash: v.string() },
  handler: (ctx, { tokenHash }) => {
    const me = ctx.auth.require().subject;
    const mine = linkOf(ctx, tokenHash);
    const member = memberOf(ctx, me) !== null;
    // The caller's own earlier request, whose answer was lost: the same answer, if it did make them a member or is
    // still doing so. Somebody removed since then gets `InviteGone`.
    if (mine?.usedBy === me && (member || (mine.usedAt ?? 0) > ctx.now - JOINING_MS)) return { org: mine.org };
    const { link } = openLink(ctx, mine);
    // A member already: the link stays good for somebody else.
    if (member) return { org: link.org };
    // Joining through another link right now, or removed right after joining: the row that would tell is not here yet.
    if (ctx.db.query("inviteLinks").withIndex("by_used_by", (q) => q.eq("usedBy", me).gt("usedAt", ctx.now - JOINING_MS)).first()) throw errors.StillJoining();
    ctx.db.patch(link._id, { usedBy: me, usedAt: ctx.now });
    ctx.authCommands.member.create({ organizationId: link.org, userId: me, role: "member", createdAt: ctx.now });
    return { org: link.org };
  },
});
