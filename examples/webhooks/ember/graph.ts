// Change notifications of Microsoft Graph, for many organizations on one URL (http.ts).
//
// A row of `subscriptions` proves nothing: an organization writes its own rows, and could write somebody else's
// `subscriptionId`. So the index gives candidates, and each candidate's shard compares a secret that only Microsoft and the
// organization that made the subscription have.
import { EmberError, sha256Hex, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, type ActionCtx } from "./_generated/server";

const DAY = 24 * 60 * 60_000;
/**
 * Durable Object calls that one invocation spends here: a page of the lookup costs 1, and up to 100 for the shards it names.
 * Cloudflare allows 1,000, and the invocation has others to make.
 */
const CALLS = 800;
const PAGE = 101;
/** How often `followUp` starts again when it could not see every candidate: after 1, 2, 4... minutes, for about 8 hours. */
const ATTEMPTS = 9;

export type Notice = { subscriptionId: string; secretHash: string };
/** Where to go on, and whether the pages before it were complete. */
type From = { cursor: string | null; complete: boolean };
/** `later`: the calls ran out before the last page. */
type Outcome = { delivered: boolean; complete: boolean; later: From | null };

/**
 * Leads a notice to the organization that can prove it is theirs. `budget` is shared by the notices of one invocation.
 *
 * `complete: false` means that a candidate may be missing (an index that is being built, a shard that does not answer). It is
 * not a reason to stop: the candidates that are there are as good as ever.
 */
export async function deliver(ctx: ActionCtx, notice: Notice, budget: { calls: number }, from: From = { cursor: null, complete: true }): Promise<Outcome> {
  let { cursor, complete } = from;
  do {
    if (budget.calls < PAGE) return { delivered: false, complete, later: { cursor, complete } };
    let page;
    try {
      page = await ctx.directory.lookup("subscriptions.by_subscription", [notice.subscriptionId], { cursor });
    } catch (e) {
      if (!(e instanceof EmberError) || e.code !== "Unavailable") throw e;
      budget.calls -= 2;
      return { delivered: false, complete: false, later: null };
    }
    budget.calls -= 1 + page.claimants.length;
    // One shard that is down must not hide the others.
    const answers = await Promise.allSettled(page.claimants.map((c) => ctx.onShard(c.shard).runMutation(internal.graph.changed, notice)));
    if (answers.some((a) => a.status === "fulfilled" && a.value)) return { delivered: true, complete, later: null };
    complete = complete && page.complete && answers.every((a) => a.status === "fulfilled");
    cursor = page.cursor;
  } while (cursor !== null);
  return { delivered: false, complete, later: null };
}

/**
 * In the organization's shard: is the notification for this subscription, from who has its secret? A notification says that
 * something changed, not what, so taking the same one twice is harmless. What reads the mailbox goes from `changedAt`: a due
 * index on it, for example (examples/files-auth-jobs has one).
 */
export const changed = internalMutation({
  shard: "org",
  args: { subscriptionId: v.string(), secretHash: v.string() },
  returns: v.boolean(),
  handler: (ctx, { subscriptionId, secretHash }) => {
    const row = ctx.db.query("subscriptions").withIndex("by_subscription", (q) => q.eq("subscriptionId", subscriptionId)).collect().find((s) => s.secretHash === secretHash);
    if (!row) return false;
    ctx.db.patch(row._id, { changedAt: ctx.now });
    return true;
  },
});

/** What did not fit in the webhook's invocation: a subscription that hundreds of organizations claim. It has all the time it needs. */
export const followUp = internalAction({
  args: { notice: v.object({ subscriptionId: v.string(), secretHash: v.string() }), cursor: v.nullable(v.string()), complete: v.boolean(), attempt: v.number() },
  handler: async (ctx, { notice, cursor, complete, attempt }) => {
    const r = await deliver(ctx, notice, { calls: CALLS }, { cursor, complete });
    if (r.delivered) return;
    if (r.later) await ctx.scheduler.runAfter(0, internal.graph.followUp, { notice, ...r.later, attempt });
    else if (!r.complete && attempt < ATTEMPTS) await ctx.scheduler.runAfter(60_000 * 2 ** attempt, internal.graph.followUp, { notice, cursor: null, complete: true, attempt: attempt + 1 });
  },
});

/** All the notices of one request. `false`: somebody may be missing, and Microsoft should send it again. */
export async function deliverAll(ctx: ActionCtx, notices: Notice[]): Promise<boolean> {
  const budget = { calls: CALLS };
  let sure = true;
  for (const notice of notices) {
    const r = await deliver(ctx, notice, budget);
    // Sent again, it would stop at the same place. Only here does a request write to `global:main`, where an HTTP action's jobs are.
    if (r.later) await ctx.scheduler.runAfter(0, internal.graph.followUp, { notice, ...r.later, attempt: 0 });
    else sure = sure && (r.delivered || r.complete);
  }
  return sure;
}

/**
 * Subscribes to a mailbox. Internal: call it from an action of yours that has checked that the caller may connect this
 * organization's mailbox, and has their access token.
 *
 * Read the mailbox once after it, and again now and then: a change right after the subscription is made can come before our row
 * does, and nobody promises that every notification arrives. Microsoft ends the subscription at `expiresAt`: renew it before.
 */
export const connect = internalAction({
  shard: "org",
  args: { org: v.string(), accessToken: v.string(), resource: v.string(), notificationUrl: v.string() },
  handler: async (ctx, { org, accessToken, resource, notificationUrl }) => {
    const clientState = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    const r = await fetch("https://graph.microsoft.com/v1.0/subscriptions", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ changeType: "created,updated", notificationUrl, resource, clientState, expirationDateTime: new Date(Date.now() + 2 * DAY).toISOString() }),
    });
    if (!r.ok) throw new Error(`Microsoft Graph refused the subscription: ${r.status}`);
    const made = (await r.json()) as { id: string; expirationDateTime: string };
    await ctx.runMutation(internal.graph.connected, { org, subscriptionId: made.id, secretHash: sha256Hex(clientState), resource, expiresAt: Date.parse(made.expirationDateTime) });
    return made.id;
  },
});

export const connected = internalMutation({
  shard: { org: "org" },
  args: { org: v.string(), subscriptionId: v.string(), secretHash: v.string(), resource: v.string(), expiresAt: v.number() },
  handler: (ctx, a) => void ctx.db.insert("subscriptions", { ...a, changedAt: null }),
});
