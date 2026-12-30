---
name: ember-testing
description: >-
  Test the functions of an app built on Ember (`ember.json`, an `ember/` folder, `@freecorps/ember-*` packages) with
  `@freecorps/ember-testing` and Vitest, in Node, with the real engine and no server or Cloudflare account. Use when the user asks
  for tests of a query, mutation, action, cron, scheduled job, due index, trigger, HTTP route, file upload, permission or
  organization, to reproduce a backend bug, to check what a query reads, or to port a `convex-test` suite; and yourself, to check
  a function that you just wrote without deploying it. Not for browser tests, nor for apps without Ember.
---

# Testing an Ember app

`emberTest` runs the app's own functions on Ember's real engine over SQLite in memory: schema, validation, indexes, shards,
transactions, limits, triggers and jobs are the ones of production. A test takes milliseconds. Prefer it to calling a running
`ember dev`, and to mocking `ctx`.

```sh
npm install -D @freecorps/ember-testing vitest   # Node 24
npx ember codegen && npx vitest run
```

`api` comes from `ember/_generated`, so run codegen after each new function and before the tests.

## What to pass

`emberTest({ schema, modules })` is enough for queries, mutations and actions. The rest only when the test needs it:

| Option | Needed when |
|---|---|
| `modules: { tasks, "admin/users": users }` | Always. The key is the path in `ember/` without `.ts`. Include every module that a function under test calls or schedules |
| `app` (default export of `ember/ember.config.ts`) | The app uses components, `limits` or `env` |
| `env: { NAME: "value" }` | An action reads `ctx.env` |
| `http` (default export of `ember/http.ts`) | `t.fetch` |
| `triggers` (default export of `ember/triggers.ts`) | The test expects what a trigger writes. Without it triggers do not run |
| `replicas: authReplicaTables(authConfig)`, from `@freecorps/ember-auth` | A function reads `auth:member`, `auth:user` or another `auth:*` table |

## What to call

| Call | Does |
|---|---|
| `t.query(ref, args, { shard })`, `t.mutation`, `t.action` | Calls as a client does, and routes as a client does. Internal functions too. `shard` has the type `` `org:${string}` ``, so a helper that takes a shard declares its parameter with that type, not `string` |
| `t.withIdentity({ subject: "ana", claims: { org: "acme" } })` | The same data, as this signed-in user. `fromAuth("org")` reads `claims.org` |
| `t.run((ctx) => ctx.db.insert("rooms", { name: "a" }), { shard })` | Sets up or looks at data directly, past every check |
| `t.seedReplica("auth:member", [{ id: "m1", organizationId: "acme", userId: "ana", role: "owner", createdAt: 0 }], { shard: "org:acme" })` | Rows that Better Auth would have copied there. It adds or changes by `id`; `{ id: "m1", delete: true }` removes |
| `t.syncReplicas()` | Brings what `global:main` wrote to `.replicated()` tables to the other shards |
| `t.finishScheduled()` | Runs all scheduled jobs, and those that they schedule, however far in the future: also a component's own cleanup. Throws what a job throws |
| `t.advance(60_000)` | Moves the clock, and runs jobs and due indexes on the way |
| `t.now()` | The test's clock. It does not move by itself |
| `t.fetch("/path", { method: "POST", body })` | A route of `ember/http.ts`, or a file's URL |
| `t.measure(() => t.query(ref, args))` | `{ value, stats }`: `rowsRead`, `documentsRead`, `rowsWritten` |
| `expectError(promise, ref, "Code")` | Resolves to the typed error, or fails. For the app's own errors |

For an error of Ember itself: `await expect(promise).rejects.toMatchObject({ code: "WrongShard" })`.

## A whole example

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    rooms: defineTable({ name: v.string(), owner: v.string() }).index("by_name", ["name"]),
    messages: defineTable({ roomId: v.id("rooms"), author: v.string(), body: v.string() }).index("by_room", ["roomId"]),
  },
});
```

```ts
// ember/errors.ts
import { defineErrors } from "@freecorps/ember-server";

export const errors = defineErrors({
  NotTheOwner: { message: "Only the owner may close a room" },
});
```

```ts
// ember/rooms.ts
import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, mutation, query } from "./_generated/server";
import { errors } from "./errors";

export const create = mutation({
  args: { name: v.string().min(1) },
  handler: (ctx, { name }) => ctx.db.insert("rooms", { name, owner: ctx.auth.require().subject }),
});

export const post = mutation({
  args: { roomId: v.id("rooms"), body: v.string() },
  handler: (ctx, { roomId, body }) => {
    ctx.db.insert("messages", { roomId, author: ctx.auth.require().subject, body });
    ctx.scheduler.runAfter(60_000, internal.rooms.translate, { roomId, body });
  },
});

export const messages = query({
  args: { roomId: v.id("rooms") },
  handler: (ctx, { roomId }) => ctx.db.query("messages").withIndex("by_room", (q) => q.eq("roomId", roomId)).take(50),
});

export const close = mutation({
  args: { roomId: v.id("rooms") },
  handler: (ctx, { roomId }) => {
    if (ctx.db.get(roomId)?.owner !== ctx.auth.require().subject) throw errors.NotTheOwner();
    ctx.db.delete(roomId);
  },
});

export const translate = internalAction({
  args: { roomId: v.id("rooms"), body: v.string() },
  handler: async (ctx, { roomId, body }) => {
    const answer = await fetch("https://translate.example", { method: "POST", body });
    await ctx.runMutation(internal.rooms.addTranslation, { roomId, body: await answer.text() });
  },
});

export const addTranslation = internalMutation({
  args: { roomId: v.id("rooms"), body: v.string() },
  handler: (ctx, { roomId, body }) => {
    ctx.db.insert("messages", { roomId, author: "translator", body });
  },
});
```

```ts
// test/rooms.test.ts
import { emberTest, expectError } from "@freecorps/ember-testing";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../ember/_generated/api";
import * as rooms from "../ember/rooms";
import schema from "../ember/schema";

// A new, empty app for each test. `using` closes it at the end of the test.
const open = () => emberTest({ schema, modules: { rooms } });
afterEach(() => vi.unstubAllGlobals());

test("only the owner closes a room", async () => {
  using t = open();
  const ana = t.withIdentity({ subject: "ana" });
  const roomId = await ana.mutation(api.rooms.create, { name: "general" });

  await expectError(t.withIdentity({ subject: "bob" }).mutation(api.rooms.close, { roomId }), api.rooms.close, "NotTheOwner");
  await expect(t.mutation(api.rooms.close, { roomId })).rejects.toMatchObject({ code: "Unauthenticated" });
  await expect(ana.mutation(api.rooms.create, { name: "" })).rejects.toMatchObject({ code: "ValidationError" });

  await ana.mutation(api.rooms.close, { roomId });
  expect(await t.run((ctx) => ctx.db.get(roomId))).toBeNull();
});

test("a message is translated a minute later", async () => {
  vi.stubGlobal("fetch", async () => new Response("olá")); // actions call the global fetch
  using t = open();
  const ana = t.withIdentity({ subject: "ana" });
  const roomId = await ana.mutation(api.rooms.create, { name: "general" });
  await ana.mutation(api.rooms.post, { roomId, body: "hello" });

  await t.advance(59_000);
  expect(await t.query(api.rooms.messages, { roomId })).toHaveLength(1);
  await t.advance(1_000);
  expect((await t.query(api.rooms.messages, { roomId })).map((m) => m.body)).toEqual(["hello", "olá"]);
});

test("a room's messages are read through their index", async () => {
  using t = open();
  const ana = t.withIdentity({ subject: "ana" });
  const [a, b] = [await ana.mutation(api.rooms.create, { name: "a" }), await ana.mutation(api.rooms.create, { name: "b" })];
  for (let i = 0; i < 20; i++) await ana.mutation(api.rooms.post, { roomId: a, body: String(i) });
  const { stats } = await t.measure(() => t.query(api.rooms.messages, { roomId: b }));
  expect(stats.documentsRead).toBe(0);
});
```

## What to test

For each function that has a rule: the good case, and each refusal. In an app with organizations add these two, which find
the worst mistakes: a user of organization A sees nothing of B, and a user whose token names A but who is no member is refused.
See the test fail once before you trust it: change the rule, run, change it back.

## What goes wrong

| What you see | Why |
|---|---|
| `FunctionNotFound`, or `api.x` is `undefined` in types | The module is not in `modules`, or codegen has not run |
| A query gives `[]` though rows were inserted | Another shard. Give `t.run` and `t.seedReplica` the same `{ shard }` that the function runs in |
| `Unauthenticated` in a test with `fromAuth` | Call on `t.withIdentity(...)`, with the claim in `claims` |
| `Unknown table "auth:member"` | `replicas: authReplicaTables(authConfig)` is missing |
| A job did not run | Nothing runs by itself: `t.finishScheduled()` or `t.advance(ms)` |
| A stored time is in 2023 | The test's clock starts at a fixed time. Compare with `t.now()`, not `Date.now()` |
| It waits with `setTimeout` | Never needed: `t.advance(ms)` |

## What it does not do

It runs no Better Auth sign-in, no WebSocket, no React, no Vectorize, AI Search, image or browser binding, and no retry of a failed job.
For those start `npx ember dev`. A page's logic is tested like any React code, with the hooks replaced.

A suite written for `convex-test` works nearly as it is with `convexTest` from `@freecorps/ember-testing/convex-test`:
`convexTest(schema, import.meta.glob("../ember/**/*.ts"))`. It keeps Convex's rules (fake timers drive its jobs). For new tests
use `emberTest`. More: `node_modules/@freecorps/ember-testing/README.md`.
