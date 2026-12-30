import { createEmberWorker } from "@freecorps/ember-runtime";
import { defineApp, paginationOptsValidator, query, v, type QueryCtx } from "@freecorps/ember-server";
import { functionsV1, schemaV1 } from "../../../runtime/test/app.ts";

export { Shard } from "@freecorps/ember-runtime";

/** While true no token can be checked, as when the Auth object cannot be reached or `ember.claims` throws (#651). */
export const auth = {
  down: false,
  /** Session tokens (`sess:<name>`): whose, and how long (seconds) an answer about one holds (#651). */
  sessions: new Map<string, { subject: string; ttl: number }>(),
  asked: 0,
  /** How long a check takes (ms). */
  takes: 0,
};

/** Rooms that `admitShard` keeps from everyone. */
export const shutRooms = new Set<string>();
/** Organizations that the stand-in for the Auth object has, and whether `organizationExists` may ask it. */
export const orgsThere = new Set<string>();
export const orgLimit = { open: true };

/** What `lists:page` reads by: a deploy that changes the code of a paginated query (cursors.workerd.test.ts). */
export const lists = { by: "by_a" as "by_a" | "by_b", order: "asc" as "asc" | "desc" };

export default createEmberWorker({
  schema: schemaV1,
  functions: {
    ...functionsV1,
    /** Whose page it is; one whose name (and org) is listed as closed needs a note in the room of that name. */
    whose: {
      page: query({
        args: { closed: v.array(v.string()) },
        handler: (ctx: QueryCtx, { closed }: { closed: string[] }) => {
          const id = ctx.auth.getUserIdentity() as { subject: string; claims?: { org?: string } } | null;
          const who = id ? `${id.subject}${id.claims?.org ? ` in ${id.claims.org}` : ""}` : "nobody";
          const open = ctx.db.query("notes").withIndex("by_room", (q: any) => q.eq("room", who)).first();
          if (closed.includes(who) && !open) throw new Error("not now");
          return `${who}'s page`;
        },
      }),
    },
    lists: {
      page: query({
        args: { paginationOpts: paginationOptsValidator },
        handler: (ctx: QueryCtx, { paginationOpts }: { paginationOpts: any }) => ctx.db.query("wide").withIndex(lists.by).order(lists.order).paginate(paginationOpts),
      }),
      /** The rows of the room that the `config` note names. */
      room: query({
        args: { paginationOpts: paginationOptsValidator },
        handler: (ctx: QueryCtx, { paginationOpts }: { paginationOpts: any }) => {
          const room = (ctx.db.query("notes").withIndex("by_room", (q: any) => q.eq("room", "config")).order("desc").first() as { body: string } | null)?.body ?? "none";
          return ctx.db.query("notes").withIndex("by_room", (q: any) => q.eq("room", room)).paginate(paginationOpts);
        },
      }),
    },
  },
  auth: {
    commands: { apply: async () => [], read: async (_env, _target, _source, q) => ({ ok: true, value: orgsThere.has(String(q.where[0]!.value)) ? { id: q.where[0]!.value } : null }) },
    renews: () => true,
    verify: async (token) => {
      auth.asked++;
      if (auth.takes) await new Promise((r) => setTimeout(r, auth.takes));
      if (auth.down) throw new Error("injected: ember.claims failed");
      // JWT-shaped, so the client can tell whose it is (it caches nothing for an opaque token): `x.<payload>.good`.
      const jwt = /^x\.(.+)\.good$/.exec(token);
      if (jwt) {
        const { sub, iat, org } = JSON.parse(atob(jwt[1]!)) as { sub: string; iat?: number; org?: string };
        // (`iat`: what a revocation looks at.)
        return { subject: sub, ...(org ? { claims: { org } } : {}), ...(iat !== undefined ? { iat } : {}) };
      }
      const [kind, subject] = token.split(":");
      if (kind === "sess") {
        const s = auth.sessions.get(token);
        return s ? { subject: s.subject, claims: {}, exp: Date.now() / 1000 + s.ttl } : null;
      }
      // `large:<subject>:<n>`: claims that do not fit in a socket's attachment (#541).
      if (kind === "large") return { subject: subject!, claims: { pad: "x".repeat(17_000) } };
      return kind === "good" ? { subject: token.slice(5) } : null;
    },
  },
  groupCommit: { windowMs: 5, maxBatch: 100 },
  // Ephemeral channels (channels.workerd.test.ts): signed-in rooms, and one only alice may join.
  app: defineApp({
    // admit-shard.workerd.test.ts: a room `of-<user>` is that user's alone, and a `shop-…` its owner's, and everyone's once it is known.
    admitShard: async (identity, { key, organizationExists }) =>
      !shutRooms.has(key) && (!key.startsWith("of-") || key === `of-${identity?.subject}`) && (!key.startsWith("shop-") || key === identity?.subject || (await organizationExists(key, { limit: () => orgLimit.open }))),
    channels: {
      "room:*": { authorize: (identity) => identity !== null },
      vip: { authorize: (identity) => identity?.subject === "alice" },
    },
  }),
});
