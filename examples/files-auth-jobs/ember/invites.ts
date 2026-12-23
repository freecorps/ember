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
/** How long a member takes, at most, to appear in `auth:member` after joining. */
const JOINING_MS = 60_000;

const memberOf = (ctx: QueryCtx, userId: string) => ctx.db.query("auth:member").withIndex("by_userId", (q) => q.eq("userId", userId)).first();

function requireAdmin(ctx: MutationCtx): string {
  const me = ctx.auth.require().subject;
  const role = memberOf(ctx, me)?.role;
  if (role !== "owner" && role !== "admin") throw errors.NotAnAdmin();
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

/** The row of a link that still works, or `InviteGone`. The expiry again: a request may arrive long after `verify`. */
function openLink(ctx: QueryCtx, tokenHash: string, usedBy: string | null = null): Doc<"inviteLinks"> {
  const link = ctx.db.query("inviteLinks").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).unique();
  if (!link || (link.usedBy !== null && link.usedBy !== usedBy) || (link.expiresAt !== null && link.expiresAt <= ctx.now)) throw errors.InviteGone();
  return link;
}

/** What the page shows before the button: the organization's name. Uses nothing up. */
export const look = internalQuery({
  shard: "org",
  args: { tokenHash: v.string() },
  handler: (ctx, { tokenHash }) => {
    const { org } = openLink(ctx, tokenHash);
    return { org, name: ctx.db.query("auth:organization").first()?.name ?? null };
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
    const link = openLink(ctx, tokenHash, me);
    // The caller's own earlier request, whose answer was lost: the same answer. A member already, or joining through
    // another link right now: the link stays good for somebody else.
    const joining = ctx.db.query("inviteLinks").withIndex("by_used_by", (q) => q.eq("usedBy", me).gt("usedAt", ctx.now - JOINING_MS)).first();
    if (link.usedBy === null && !joining && !memberOf(ctx, me)) {
      ctx.db.patch(link._id, { usedBy: me, usedAt: ctx.now });
      ctx.authCommands.member.create({ organizationId: link.org, userId: me, role: "member", createdAt: ctx.now });
    }
    return { org: link.org };
  },
});
