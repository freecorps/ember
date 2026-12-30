# A small app after the port

One app, as it is when the port is done: a reading club with books, notes, a limiter, an action and a due index. Copy
the shapes. Above each file is what stood in Convex and what had to be decided.

## Errors

`throw new ConvexError({ code: "NOT_A_MEMBER", clubId })` became `errors.NotAMember(...)`. The codemod writes
`data: v.any()`, so that clients which read `error.data.code` go on working. This is the file after the data got types;
the clients then use `isError(e, api.books.add, "NotAMember")`.

```ts
// ember/errors.ts
import { defineErrors, v } from "@freecorps/ember-server";

export const errors = defineErrors({
  NotAMember: { data: v.object({ clubId: v.string() }), message: "You are not a member of this club" },
  NoSuchBook: { data: v.object({ bookId: v.string() }) },
  EmptyTitle: { message: "A book needs a title" },
});
```

## Schema

`v.id("_storage")` is `v.file()`. The daily cron that archived books which nobody touched for 90 days is the `.due()` of
an index: `where` fixes the first field, `touchedAt` says when, and each row wakes its own shard.

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

export const ARCHIVE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

export default defineSchema({
  tables: {
    clubs: defineTable({ name: v.string(), bookCount: v.number() }),
    members: defineTable({ clubId: v.id("clubs"), userId: v.string() }).index("by_club_and_user", ["clubId", "userId"]),
    books: defineTable({
      clubId: v.id("clubs"),
      title: v.string(),
      status: v.union(v.literal("reading"), v.literal("archived")),
      pages: v.optional(v.number()),
      cover: v.optional(v.file()),
      touchedAt: v.number(),
    })
      .index("by_club_and_status", ["clubId", "status"])
      .index("by_status_and_touched", ["status", "touchedAt"])
      .due("touchedAt", internal.books.archive, { where: { status: "reading" }, after: ARCHIVE_AFTER_MS }),
    notes: defineTable({ bookId: v.id("books"), authorId: v.string(), body: v.string() })
      .index("by_book", ["bookId"])
      .aggregate("per_book", { by: ["bookId"] }),
  },
});
```

## Helpers

`async function requireMember(ctx, clubId)` with three `await`s became a plain function. Nothing waits in it.

```ts
// ember/access.ts
import type { Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { errors } from "./errors";

export function requireMember(ctx: QueryCtx | MutationCtx, clubId: Id<"clubs">) {
  const { subject } = ctx.auth.require();
  const member = ctx.db
    .query("members")
    .withIndex("by_club_and_user", (q) => q.eq("clubId", clubId).eq("userId", subject))
    .unique();
  if (!member) throw errors.NotAMember({ clubId });
  return member;
}
```

## Queries and mutations

- The mutation awaited `crypto.subtle.digest`: `sha256` of `@freecorps/ember-server` gives the value.
- A `new Set()` at the top of the module kept titles between calls: gone. A module may serve several shards.
- `Promise.all(page.map(async ...))` is a `map`. `(await ...collect()).length` is an aggregate.
- `Date.now()` is `ctx.now`.
- `archive` is the handler of the due index. Each row that it is given must stop being due: here its status changes.

```ts
// ember/books.ts
import { MINUTE, RateLimiter } from "@freecorps/ember-rate-limit/convex";
import { paginationOptsValidator, sha256, v } from "@freecorps/ember-server";
import { requireMember } from "./access";
import { internal } from "./_generated/api";
import { components, dueArgs, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { errors } from "./errors";

const limiter = new RateLimiter(components.rateLimiter, {
  addBook: { kind: "token bucket", rate: 10, period: MINUTE },
});

export const list = query({
  args: { clubId: v.id("clubs"), paginationOpts: paginationOptsValidator },
  handler: (ctx, { clubId, paginationOpts }) => {
    requireMember(ctx, clubId);
    const result = ctx.db
      .query("books")
      .withIndex("by_club_and_status", (q) => q.eq("clubId", clubId).eq("status", "reading"))
      .order("desc")
      .paginate(paginationOpts);
    return {
      ...result,
      page: result.page.map((book) => ({
        ...book,
        coverUrl: book.cover ? ctx.storage.getUrl(book.cover) : null,
        noteCount: ctx.db.aggregate("notes", "per_book").get([book._id]).count,
      })),
    };
  },
});

export const add = mutation({
  args: { clubId: v.id("clubs"), title: v.string() },
  handler: (ctx, { clubId, title }) => {
    const member = requireMember(ctx, clubId);
    limiter.limit(ctx, "addBook", { key: member.userId, throws: true });
    if (title.trim() === "") throw errors.EmptyTitle();
    const bookId = ctx.db.insert("books", { clubId, title, status: "reading", touchedAt: ctx.now });
    ctx.db.increment(clubId, "bookCount", 1);
    ctx.scheduler.runAfter(0, internal.lookup.announce, { bookId, digest: checksum(title) });
    return bookId;
  },
});

export const get = internalQuery({
  args: { bookId: v.id("books") },
  handler: (ctx, { bookId }) => ctx.db.get(bookId),
});

export const archive = internalMutation({
  args: dueArgs("books"),
  handler: (ctx, { ids }) => {
    for (const id of ids) ctx.db.patch(id, { status: "archived" });
  },
});

function checksum(text: string) {
  return [...sha256(new TextEncoder().encode(text))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
```

## Actions

The scheduler runs this one. In Convex it ran at most once. In Ember it runs again when it throws, unless it says
`atMostOnce: true`. Secrets are declared in `ember.config.ts` and read from `ctx.env`.

```ts
// ember/lookup.ts
import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";

export const announce = internalAction({
  atMostOnce: true,
  args: { bookId: v.id("books"), digest: v.string() },
  handler: async (ctx, { bookId, digest }) => {
    const book = await ctx.runQuery(internal.books.get, { bookId });
    if (!book) return;
    const res = await fetch(ctx.env.ANNOUNCE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: book.title, digest }),
    });
    if (!res.ok) throw new Error(`announce failed: ${res.status}`);
  },
});
```

`convex.config.ts` became this. The codemod adds `limits` and `storage` to it, which hold what Convex has: keep them
until you know that the app does not need them.

```ts
// ember/ember.config.ts
import { rateLimiter } from "@freecorps/ember-rate-limit/convex";
import { defineApp, v } from "@freecorps/ember-server";

export default defineApp({
  env: { ANNOUNCE_URL: v.string() },
  limits: { documentsRead: 32_000, rowsRead: 128_000, rowsWritten: 65_536, triggerRuns: 80_000 },
  storage: { fileIds: "unique", unreferenced: "keep", deleteInUse: "allow" },
}).use(rateLimiter);
```

## A test

Write one for each function that was changed by hand. It runs in Node, on Ember's engine, with no server.

```ts
// test/books.test.ts
import { emberTest, expectError } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { api } from "../ember/_generated/api";
import * as books from "../ember/books";
import app from "../ember/ember.config";
import * as lookup from "../ember/lookup";
import schema, { ARCHIVE_AFTER_MS } from "../ember/schema";

test("only a member sees and adds the books of a club", async () => {
  const t = emberTest({ schema, app, modules: { books, lookup } });
  const clubId = await t.run((ctx) => {
    const id = ctx.db.insert("clubs", { name: "Night readers", bookCount: 0 });
    ctx.db.insert("members", { clubId: id, userId: "ana" });
    return id;
  });
  const ana = t.withIdentity({ subject: "ana" });
  const paginationOpts = { numItems: 10, cursor: null };

  await ana.mutation(api.books.add, { clubId, title: "Emma" });
  const { page } = await ana.query(api.books.list, { clubId, paginationOpts });
  expect(page).toMatchObject([{ title: "Emma", noteCount: 0, coverUrl: null }]);
  await expectError(ana.mutation(api.books.add, { clubId, title: " " }), api.books.add, "EmptyTitle");
  await expectError(t.withIdentity({ subject: "bo" }).query(api.books.list, { clubId, paginationOpts }), api.books.list, "NotAMember");
});

test("a book that nobody touches is archived", async () => {
  const t = emberTest({ schema, app, modules: { books, lookup } });
  const id = await t.run((ctx) => {
    const clubId = ctx.db.insert("clubs", { name: "Night readers", bookCount: 1 });
    return ctx.db.insert("books", { clubId, title: "Emma", status: "reading", touchedAt: ctx.now });
  });
  await t.advance(ARCHIVE_AFTER_MS + 1000);
  expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ status: "archived" });
});
```
