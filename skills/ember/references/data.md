# Data: schema, reads, writes, limits

## Validators

`v.string()`, `v.number()`, `v.boolean()`, `v.null()`, `v.id("table")`, `v.literal("x")`, `v.union(a, b)`, `v.array(x)`,
`v.object({})`, `v.record(key, value)`, `v.optional(x)`, `v.nullable(x)`, `v.int64()` (a bigint), `v.bytes()`, `v.file()`,
`v.blob()` and `v.any()` (typed `unknown`).

- They refine: `v.string().min(1).max(200)`, `.email()`, `.url()`, `.regex(/x/)`; `v.number().int().min(0)`; `v.array(x).max(50)`;
  `v.object({}).pick("a").omit("b").partial().extend({})`.
- `.default(value)` works on function arguments only, not in a table.
- A field's name may not begin with `_` or `$`. `_id` and `_creationTime` are added to every document.
- An enum is `v.union(v.literal("open"), v.literal("done"))`. A date is a `v.number()` of milliseconds.
- Types: `Doc<"tasks">` and `Id<"tasks">` from `./_generated/dataModel`; `Infer<typeof validator>` from `@freecorps/ember-server`.

## Which index

- A query is fast when an index has the fields that you compare with `eq`, in order, then the one that you range or sort on.
- Every index ends with `_creationTime`, so `["done"]` already gives "not done, newest first" with `.order("desc")`.
- `["done", "dueAt"]` also serves a query by `done` alone. Do not add `["done"]` beside it.
- In a table with `.shard("org", "orgId")`, leave `orgId` out: every row of the shard has the same one.

<!-- app: ember-data -->

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    projects: defineTable({ name: v.string(), slug: v.string() }).index("by_slug", ["slug"]),
    notes: defineTable({
      projectId: v.id("projects"),
      title: v.string().min(1).max(200),
      body: v.string(),
      status: v.union(v.literal("open"), v.literal("done")),
      dueAt: v.optional(v.number()),
      hours: v.number(),
    })
      // Deleting a project deletes its notes, in the same transaction.
      .within("projects", "projectId", { onDelete: "cascade" })
      .index("by_project", ["projectId", "status", "dueAt"])
      // A search index has one field. To find words in two, two indexes.
      .searchIndex("search_title", { searchField: "title", filterFields: ["projectId"] })
      .searchIndex("search_body", { searchField: "body", filterFields: ["projectId"] })
      // Kept in each write's transaction: a count and a sum without reading the notes.
      .aggregate("per_project", { by: ["projectId", "status"], count: true, sum: ["hours"] })
      .aggregate("all", { by: [] }), // one total for the table
  },
});
```

```ts
// ember/errors.ts
import { defineErrors, v } from "@freecorps/ember-server";

export const errors = defineErrors({
  SlugTaken: { data: v.object({ slug: v.string() }), message: "Another project has this name" },
});
```

```ts
// ember/notes.ts
import { paginationOptsValidator, v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";
import { errors } from "./errors";

/** Unique: look it up through an index first. Nothing else runs in this shard between the look and the insert. */
export const createProject = mutation({
  args: { name: v.string(), slug: v.string() },
  handler: (ctx, project) => {
    if (ctx.db.query("projects").withIndex("by_slug", (q) => q.eq("slug", project.slug)).first()) throw errors.SlugTaken({ slug: project.slug });
    return ctx.db.insert("projects", project);
  },
});

/** A range: open notes due before now + 7 days. A note without `dueAt` sorts first, so ask for a lower bound too. */
export const dueSoon = query({
  args: { projectId: v.id("projects"), before: v.number() },
  handler: (ctx, { projectId, before }) =>
    ctx.db
      .query("notes")
      .withIndex("by_project", (q) => q.eq("projectId", projectId).eq("status", "open").gt("dueAt", 0).lt("dueAt", before))
      .take(100),
});

export const page = query({
  args: { projectId: v.id("projects"), paginationOpts: paginationOptsValidator },
  handler: (ctx, { projectId, paginationOpts }) =>
    ctx.db
      .query("notes")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .order("desc")
      .paginate(paginationOpts),
});

/**
 * Full text: notes with any of the words, the last word also as a beginning. Each index gives its best match first; two indexes
 * have no common order, so here the notes found by their title come before those found only by their body.
 */
export const search = query({
  args: { projectId: v.id("projects"), text: v.string(), limit: v.number().int().min(1).max(500).default(20) },
  handler: (ctx, { projectId, text, limit }) => {
    const inTitle = ctx.db.query("notes").withSearchIndex("search_title", (q) => q.search("title", text).eq("projectId", projectId)).take(limit);
    const inBody = ctx.db.query("notes").withSearchIndex("search_body", (q) => q.search("body", text).eq("projectId", projectId)).take(limit);
    const seen = new Set(inTitle.map((note) => note._id));
    return [...inTitle, ...inBody.filter((note) => !seen.has(note._id))].slice(0, limit);
  },
});

export const count = query({ handler: (ctx) => ctx.db.aggregate("notes", "all").get([]).count });

export const totals = query({
  args: { projectId: v.id("projects") },
  handler: (ctx, { projectId }) => {
    const open = ctx.db.aggregate("notes", "per_project").get([projectId, "open"]);
    return { open: open.count, hours: open.sum.hours };
  },
});

export const add = mutation({
  args: { projectId: v.id("projects"), title: v.string(), body: v.string(), hours: v.number().min(0).default(1) },
  handler: (ctx, note) => ctx.db.insert("notes", { ...note, status: "open" }),
});

export const edit = mutation({
  args: { id: v.id("notes"), title: v.optional(v.string()), dueAt: v.optional(v.nullable(v.number())) },
  handler: (ctx, { id, title, dueAt }) => {
    // patch merges: a field that is not there stays, one that is `undefined` is removed.
    ctx.db.patch(id, { ...(title !== undefined && { title }), ...(dueAt !== undefined && { dueAt: dueAt ?? undefined }) });
  },
});

export const removeProject = mutation({
  args: { id: v.id("projects") },
  handler: (ctx, { id }) => ctx.db.delete(id),
});
```

```ts
// test/notes.test.ts
import { emberTest, expectError } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { api } from "../ember/_generated/api";
import * as notes from "../ember/notes";
import schema from "../ember/schema";

test("notes", async () => {
  using t = emberTest({ schema, modules: { notes } });
  const projectId = await t.mutation(api.notes.createProject, { name: "A", slug: "a" });
  const e = await expectError(t.mutation(api.notes.createProject, { name: "B", slug: "a" }), api.notes.createProject, "SlugTaken");
  expect(e.data).toEqual({ slug: "a" });

  const id = await t.mutation(api.notes.add, { projectId, title: "One", body: "write the report" });
  await t.mutation(api.notes.add, { projectId, title: "Two", body: "call them", hours: 2 });
  expect(await t.query(api.notes.totals, { projectId })).toEqual({ open: 2, hours: 3 });
  expect(await t.query(api.notes.search, { projectId, text: "report" })).toHaveLength(1);
  expect(await t.query(api.notes.search, { projectId, text: "one them" })).toMatchObject([{ title: "One" }, { title: "Two" }]);
  expect(await t.query(api.notes.count)).toBe(2);

  await t.mutation(api.notes.edit, { id, dueAt: 10 });
  expect(await t.query(api.notes.dueSoon, { projectId, before: 20 })).toHaveLength(1);
  await t.mutation(api.notes.edit, { id, dueAt: null });
  expect(await t.query(api.notes.dueSoon, { projectId, before: 20 })).toEqual([]);

  const page = await t.query(api.notes.page, { projectId, paginationOpts: { numItems: 1, cursor: null } });
  expect(page).toMatchObject({ page: [{ title: "Two" }], isDone: false });
  await t.mutation(api.notes.removeProject, { id: projectId });
  expect(await t.query(api.notes.totals, { projectId })).toEqual({ open: 0, hours: 0 });
});
```

## Reads

| Want | Write |
|---|---|
| One by id, or `null` | `ctx.db.get(id)` |
| The first, or `null` | `.first()` |
| One that must be alone; two throw | `.unique()` |
| At most n | `.take(n)` |
| All, when you know that they are few | `.collect()` |
| A page | `.paginate(paginationOpts)` gives `{ page, isDone, continueCursor }` |
| More results of a search | **Not `.paginate()`: on a search it gives one page and `isDone: true`.** The page asks again with a larger `limit`, up to 1,024 |
| Join a parent of each row | `rows.map((r) => ({ ...r, project: ctx.db.get(r.projectId) }))`: a local read, no round trip |

A query object runs once: build it again for a second read. `.filter()` runs after the index, on rows that are read already.

**Who may read.** Put the check in `authorize: (ctx, args) => {}`, which throws to refuse. The handler then has no `ctx.auth`
and runs once for all its subscribers. A check on `ctx.now` (a trial that ends) does not run again by itself when that time comes:
schedule a mutation for then that changes a row the check reads. A list that differs by user reads `ctx.auth` in its handler, and runs once per user. For
shared data with a small personal part, one query has the shared rows, and a second calls it with `ctx.runQuery` and adds the part.

## Writes

`insert(table, doc)` returns the id. `patch(id, fields)` merges, `replace(id, doc)` does not, `delete(id)`,
`increment(id, "field", n)`. All in one transaction: a throw undoes everything, and the jobs that it scheduled too.

To share code, write a plain function that takes `ctx: MutationCtx` or `ctx: QueryCtx` (types from `./_generated/server`) and
call it. It costs less than `ctx.runMutation`.

## Limits of one query or mutation

| | Default | Error |
|---|---|---|
| Documents read | 16,384 | `TooManyDocumentsRead` |
| SQLite rows read, index entries too | 65,536 | `TooManyReads` |
| SQLite rows written, index entries too | 8,192 | `TooManyWrites` |
| Bytes read, bytes written | 16 MiB each | `TooManyBytesRead`, `TooManyBytesWritten` |
| One document | 2 MiB | `DocumentTooLarge` |

Raising them (`limits` on a function or in `defineApp`) is rarely the answer. Read less through an index, or split the work: an
internal mutation handles a few hundred rows and schedules itself for the rest.

Large text belongs in `v.blob()` (up to 2 MiB, written by the mutation), files in `v.file()` (see [backend.md](backend.md)). Both
need `"resources": { "files": true }` in `ember.json`.
