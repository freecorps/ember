// Promise plumbing and ctx types the codemod follows (#238 items 3 and 4). Everything here becomes plain synchronous
// code; packages/cli/test/migrate-patterns.test.ts has the negative cases (what must stay async or be reported).
import { ConvexError, v } from "convex/values";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

// ------------------------------------------------------------------------------------- item 3: indexed-access ctx types

/** The db of a QueryCtx, by indexed access. */
type Db = QueryCtx["db"];

export async function countTeamNotes(db: Db, teamId: Id<"teams">): Promise<number> {
  const notes = await db.query("notes").withIndex("by_team", (q) => q.eq("teamId", teamId)).collect();
  return notes.length;
}

/** A helper that returns a query (not a Promise): callers end it with a terminal. */
export function notesByTeam(ctx: QueryCtx, teamId: Id<"teams">) {
  return ctx.db.query("notes").withIndex("by_team", (q) => q.eq("teamId", teamId));
}

/** The ctx of `notesByTeam`, through `Parameters<typeof fn>[0]`. */
type NotesCtx = Parameters<typeof notesByTeam>[0];

export async function firstNote(ctx: NotesCtx, teamId: Id<"teams">) {
  return await notesByTeam(ctx, teamId).first();
}

/** `Pick` of a MutationCtx and a `{ db }` literal of an indexed type. */
export async function resetViews(ctx: Pick<MutationCtx, "db">, id: Id<"notes">) {
  await ctx.db.patch(id, { views: 0n });
}
export async function authorOf({ db }: { db: QueryCtx["db"] }, note: Doc<"notes">) {
  return await db.get(note.authorId);
}

// ------------------------------------------------------------------- item 4: branches, query values, Promise plumbing

/** A conditional between a read and a constant, and between two reads. */
export async function maybeAuthor(ctx: QueryCtx, id: Id<"users"> | undefined, fallback: Id<"users">) {
  const direct = await (id ? ctx.db.get(id) : null);
  return direct ?? (await (id ? ctx.db.get(id) : ctx.db.get(fallback)));
}

/** A cached value or a read: `Promise.resolve(x)` is `x` once the read is synchronous. */
export function noteOrCached(ctx: QueryCtx, id: Id<"notes">, cached: { body: string } | null) {
  return cached ? Promise.resolve(cached) : ctx.db.get(id);
}

/** `Promise.reject(e)` returned: a `throw`. */
export async function requireNote(ctx: QueryCtx, id: Id<"notes">) {
  const note = await noteOrCached(ctx, id, null);
  if (!note) return Promise.reject(new ConvexError("NOTE_NOT_FOUND"));
  return note;
}

export const notesOf = query({
  args: { teamId: v.id("teams"), authorId: v.optional(v.id("users")), desc: v.optional(v.boolean()) },
  handler: async (ctx, { teamId, authorId, desc }) => {
    // A `let` query narrowed in an `if`, and a conditional between two queries.
    let q = notesByTeam(ctx, teamId);
    if (authorId) q = q.filter((f) => f.eq(f.field("authorId"), authorId));
    const ordered = desc ? ctx.db.query("notes").order("desc") : q;
    const out: string[] = [];
    for await (const n of ordered) if (n.teamId === teamId) out.push(n.body);
    const first = await notesByTeam(ctx, teamId).first();
    return { bodies: out, first: first?.body ?? null, total: await countTeamNotes(ctx.db, teamId) };
  },
});

export const authorsOf = query({
  args: { teamId: v.id("teams") },
  handler: async (ctx, { teamId }) => {
    const notes = await notesByTeam(ctx, teamId).collect();
    // `.flatMap` with arrays of reads, `.filter(...).map(...)`, and a callback passed by name.
    const pairs = await Promise.all(notes.flatMap((n) => [ctx.db.get(n.authorId), ctx.db.get(n.teamId)]));
    const withFiles = await Promise.all(notes.filter((n) => n.fileId !== undefined).map((n) => ctx.db.get(n.authorId)));
    const loadAuthor = async (n: Doc<"notes">) => (await authorOf(ctx, n))?.name ?? "?";
    const names = await Promise.all(notes.map(loadAuthor));
    const first = await (notes[0] ? requireNote(ctx, notes[0]._id) : Promise.resolve(null));
    return { pairs: pairs.length, withFiles: withFiles.length, names, first: first?.body ?? null };
  },
});

export const settle = mutation({
  args: { id: v.id("notes") },
  handler: async (ctx, { id }) => {
    // `.then`/`.catch`/`.finally` on reads and writes that become synchronous.
    const body = await ctx.db.get(id).then((n) => n?.body ?? "");
    const missing = await requireNote(ctx, "notes|none" as Id<"notes">).catch(() => null);
    let writes = 0;
    await resetViews(ctx, id).finally(() => {
      writes++;
    });
    await ctx.db.insert("audit", { table: "notes", op: "settle", at: 0 }).catch((e) => {
      throw new ConvexError({ code: "AUDIT_FAILED", message: String(e) });
    });
    return { body, missing, writes };
  },
});
