// The two requests of an invitation link (invites.ts). They run in the Worker and reach no Durable Object until the token has
// led them to its organization's shard; a made-up token stops here.
import { httpRouter, v, type ActionCtx } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { errors } from "./errors";

const http = httpRouter();
const body = v.object({ token: v.string() });

async function linkOf(ctx: ActionCtx, token: string) {
  const link = await ctx.tokens.verify(token, { purpose: "join-organization", kind: "org" });
  if (!link.ok) throw errors.InviteGone();
  return link;
}

/** Which organization is this link for? */
http.route({
  path: "/invites/look",
  method: "POST",
  body,
  errors: [errors.InviteGone],
  handler: async (ctx, { body }) => {
    const { shard, hash } = await linkOf(ctx, body.token);
    return ctx.onShard(shard).runQuery(internal.invites.look, { tokenHash: hash });
  },
});

/** Join it, as the user of the bearer token. */
http.route({
  path: "/invites/accept",
  method: "POST",
  body,
  errors: [errors.InviteGone, errors.StillJoining],
  handler: async (ctx, { body }) => {
    await ctx.auth.require();
    const { shard, hash } = await linkOf(ctx, body.token);
    return ctx.onShard(shard).runMutation(internal.invites.accept, { tokenHash: hash });
  },
});

export default http;
