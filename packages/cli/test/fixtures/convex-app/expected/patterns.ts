// Promise plumbing and ctx types the codemod follows (#238 items 3 and 4). Everything here becomes plain synchronous
// code; packages/cli/test/migrate-patterns.test.ts has the negative cases (what must stay async or be reported).
import { syncValue, v } from "@freecorps/ember-server";
import { errors } from "./errors";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

// ------------------------------------------------------------------------------------- item 3: indexed-access ctx types

/** The db of a QueryCtx, by indexed access. */
type Db = QueryCtx["db"];

export function countTeamNotes(db: Db, teamId: Id<"teams">): number {
  const notes = db.query("notes").withIndex("by_team", (q) => q.eq("teamId", teamId)).collect();
  return notes.length;
}

/** A helper that returns a query (not a Promise): callers end it with a terminal. */
export function notesByTeam(ctx: QueryCtx, teamId: Id<"teams">) {
  return ctx.db.query("notes").withIndex("by_team", (q) => q.eq("teamId", teamId));
}

/** The ctx of `notesByTeam`, through `Parameters<typeof fn>[0]`. */
type NotesCtx = Parameters<typeof notesByTeam>[0];

export function firstNote(ctx: NotesCtx, teamId: Id<"teams">) {
  return notesByTeam(ctx, teamId).first();
}

/** `Pick` of a MutationCtx and a `{ db }` literal of an indexed type. */
export function resetViews(ctx: Pick<MutationCtx, "db">, id: Id<"notes">) {
  ctx.db.patch(id, { views: 0n });
}
export function authorOf({ db }: { db: QueryCtx["db"] }, note: Doc<"notes">) {
  return db.get(note.authorId);
}

// ------------------------------------------------------------------- item 4: branches, query values, Promise plumbing

/** A conditional between a read and a constant, and between two reads. */
export function maybeAuthor(ctx: QueryCtx, id: Id<"users"> | undefined, fallback: Id<"users">) {
  const direct = (id ? ctx.db.get(id) : null);
  return direct ?? ((id ? ctx.db.get(id) : ctx.db.get(fallback)));
}

/** A cached value or a read: `Promise.resolve(x)` is `x` once the read is synchronous. */
export function noteOrCached(ctx: QueryCtx, id: Id<"notes">, cached: { body: string } | null) {
  return cached ? cached : ctx.db.get(id);
}

/** `Promise.reject(e)` returned: a `throw`. */
export function requireNote(ctx: QueryCtx, id: Id<"notes">) {
  const note = syncValue(noteOrCached(ctx, id, null));
  if (!note) throw errors.NoteNotFound("NOTE_NOT_FOUND");
  return note;
}

export const notesOf = query({
  args: { teamId: v.id("teams"), authorId: v.optional(v.id("users")), desc: v.optional(v.boolean()) },
  handler: (ctx, { teamId, authorId, desc }) => {
    // A `let` query narrowed in an `if`, and a conditional between two queries.
    let q = notesByTeam(ctx, teamId);
    if (authorId) q = q.filter((f) => f.eq(f.field("authorId"), authorId));
    const ordered = desc ? ctx.db.query("notes").order("desc") : q;
    const out: string[] = [];
    for (const n of ordered.collect()) if (n.teamId === teamId) out.push(n.body);
    const first = notesByTeam(ctx, teamId).first();
    return { bodies: out, first: first?.body ?? null, total: countTeamNotes(ctx.db, teamId) };
  },
});

export const authorsOf = query({
  args: { teamId: v.id("teams") },
  handler: (ctx, { teamId }) => {
    const notes = notesByTeam(ctx, teamId).collect();
    // `.flatMap` with arrays of reads, `.filter(...).map(...)`, and a callback passed by name.
    const pairs = notes.flatMap((n) => [ctx.db.get(n.authorId), ctx.db.get(n.teamId)]);
    const withFiles = notes.filter((n) => n.fileId !== undefined).map((n) => ctx.db.get(n.authorId));
    const loadAuthor = (n: Doc<"notes">) => syncValue((authorOf(ctx, n))?.name ?? "?");
    const names = notes.map(loadAuthor);
    const first = (notes[0] ? requireNote(ctx, notes[0]._id) : null);
    return { pairs: pairs.length, withFiles: withFiles.length, names, first: first?.body ?? null };
  },
});

export const settle = mutation({
  args: { id: v.id("notes") },
  handler: (ctx, { id }) => {
    // `.then`/`.catch`/`.finally` on reads and writes that become synchronous.
    const body = syncValue(((n) => n?.body ?? "")(ctx.db.get(id)));
    const missing = (() => { try { return requireNote(ctx, "notes|none" as Id<"notes">); } catch { return (() => null)(); } })();
    let writes = 0;
    try { resetViews(ctx, id); } finally { (() => {
      writes++;
    })(); }
    try { ctx.db.insert("audit", { table: "notes", op: "settle", at: 0 }); } catch (error: any) { ((e) => {
      throw errors.AuditFailed({ code: "AUDIT_FAILED", message: String(e) });
    })(error); }
    return { body, missing, writes };
  },
});
