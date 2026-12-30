---
name: ember
description: >-
  Write and change backend and client code of an app built on Ember, the realtime database and functions framework on
  Cloudflare Workers and Durable Objects. Use in any project with an `ember.json`, an `ember/` folder with `schema.ts` or
  `_generated/`, or imports of `@freecorps/ember-*`: add a table, field or index, write a query, mutation, action, cron,
  scheduled job, HTTP route or file upload, show live data with `useQuery`, choose a shard, split data by tenant, fix an
  error such as WrongShard, AsyncHandler, Unauthenticated, ValidationError, TooManyReads or MigrationRefused, run
  `ember dev`, `ember codegen` or `ember deploy`. Read it also when you know Convex: Ember looks alike and differs where it
  hurts. Not for Ember.js, and not for a Convex app that is not ported yet (`ember-migrate-convex`) or a project with no
  Ember in it (`ember-setup`).
---

# Ember

Ember is a TypeScript backend: a schema, functions, and clients that stay live. Your training data has little of it. Do not
guess an API from Convex or from its name: look here, then in the sources listed at the end.

## The model

- **A shard is one small SQLite database with its own single thread** (a Cloudflare Durable Object), named `kind:key`, for
  example `org:acme`. An app has as many as it wants. Without more, everything is in one shard, `global:main`.
- **Every query and mutation runs inside one shard, and sees only the rows of that shard.** A transaction never covers two.
- **Queries and mutations are synchronous.** `ctx.db` returns values, not Promises. A mutation is one transaction: it commits
  whole, or throws and changes nothing.
- **I/O only in actions.** `fetch`, an SDK, email, AI: an `action` is async, runs outside the shard, has no `ctx.db`, and
  reaches data with `await ctx.runQuery(ref, args)` and `await ctx.runMutation(ref, args)`, each a transaction of its own.
- **A query is live.** Ember records what it read and sends the new result to every subscribed client after a mutation that
  changes it. Nobody refetches, invalidates or polls.
- **The caller names the shard,** in one of three ways that the function declares: from an argument (`shard: { org: "orgId" }`),
  from the signed-in user's token (`shard: { org: fromAuth("org") }`), or by hand (`shard: "org"`, called with
  `{ shard: "org:acme" }`). A function that declares none runs in the client's `defaultShard`, `global:main`.
- **Naming a shard proves nothing.** Any client can name any shard, so the function itself checks who is calling.

## What you would write by reflex

| Reflex | Why it fails | Write |
|---|---|---|
| `handler: async (ctx) => { await ctx.db.get(id) }` | Type error, and `AsyncHandler` when it runs | `handler: (ctx) => ctx.db.get(id)` |
| `fetch`, Stripe, Resend, OpenAI in a mutation | A transaction cannot wait | An action that calls a mutation with the result. Or the mutation schedules an `internalAction`: `ctx.scheduler.runAfter(0, internal.x.y, args)` |
| `Date.now()`, `new Date()`, `Math.random()`, `crypto.randomUUID()` in a query or mutation | It may run again and must give the same result | `ctx.now`; `ctx.random()` (mutations only); `insert` makes the `_id` |
| A table `.shard("org", "orgId")` and a function without `shard:` | A write throws `WrongShard`. **A read returns `[]` with no error**, since it looks in `global:main` | `shard:` on every function that touches the table, internal ones too |
| Taking `orgId` or `userId` from the arguments and trusting it | Any client can send any value | `ctx.auth.require().subject` for the user, and a membership check in the shard (`requireMember` below) |
| `ctx.runQuery(api.tasks.byOrg, { orgId })` in an action, for a function routed by argument | An action's calls stay in the action's own shard: `WrongShard` | ``ctx.onShard(`org:${orgId}`).runQuery(api.tasks.byOrg, { orgId })`` |
| Reading two tenants, or a tenant and a global table, in one query | They are two databases | See [shards.md](references/shards.md): a replicated table, a global index, or an action |
| `.filter((q) => q.eq(q.field("done"), true))` to find rows | It reads the whole table | An index: `.withIndex("by_done", (q) => q.eq("done", true))` |
| `query.collect().length` | It reads every document | `.aggregate()` in the schema, or a counter field moved with `ctx.db.increment(id, "comments", 1)` |
| `throw new Error("not found")` | The client gets an untyped error it cannot match | `defineErrors` and `throw errors.TaskNotFound({ taskId })` |
| `data: { taskId: v.string() }` in `defineErrors` | `data` is one validator | `data: v.object({ taskId: v.string() })` |
| `useQuery("tasks:list")` | Names are not checked | `useQuery(api.tasks.list, { done: false })`, from `ember/_generated/api` |
| `useEffect` + fetch, `invalidateQueries`, `router.refresh()` after a mutation | The query is live already | Nothing |
| `tasks.sort(...)` on a result | Results are shared and frozen: it throws in development | `[...tasks].sort(...)` |
| `process.env.KEY` in a function | Not typed, and nothing checks at a deploy that it is set | Declare it in `defineApp({ env })`, read `ctx.env.KEY` in an action ([backend.md](references/backend.md)) |
| A users table with passwords, or your own JWT | Ember has Better Auth built in | Skill `ember-auth` |
| A new required field on a table that has rows | Every shard with such rows refuses the deploy: `MigrationRefused` | `v.optional` first, fill the rows, then require it ([deploy.md](references/deploy.md)) |
| Counting on a scheduled action to run once | Actions run **at least** once | Make it idempotent, or `atMostOnce: true` |

## Which function

| You need to | Use |
|---|---|
| Read, live or once | `query` |
| Write, or read and write in one step | `mutation` |
| Call something outside, or work over many shards | `action` |
| The same, callable only by your own functions, crons and jobs | `internalQuery`, `internalMutation`, `internalAction` (refs in `internal`) |
| Answer a webhook or serve a public API | a typed route in `ember/http.ts` |
| Do it later, or on a schedule | `ctx.scheduler`, `ember/crons.ts`, or a due index |

## A whole app: a task board for many organizations

Each organization has its own shard. An app without organizations is the same with less: no `shards`, no `.shard()`, no
`shard:`, and everything lives in `global:main`.

```ts
// ember/schema.ts
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    tasks: defineTable({
      orgId: v.string(),
      title: v.string(),
      done: v.boolean(),
      createdBy: v.string(), // a Better Auth user id: a string, not v.id()
      comments: v.number(),
    })
      .shard("org", "orgId") // a row lives in the shard org:<its orgId>; indexes do not need orgId
      .index("by_done", ["done"]),
    comments: defineTable({ orgId: v.string(), taskId: v.id("tasks"), author: v.string(), body: v.string() })
      .shard("org", "orgId")
      .index("by_task", ["taskId"]),
  },
});
```

```ts
// ember/auth.config.ts
import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "@freecorps/ember-auth/plugins";

export default defineAuth({
  emailAndPassword: { enabled: true },
  trustedOrigins: ["http://localhost:5173"],
  plugins: [organization()],
  // Copies each organization's members into its shard as the read-only tables auth:member, auth:user, auth:organization.
  ember: { replicate: { organization: true } },
});
```

```ts
// ember/errors.ts
import { defineErrors, v } from "@freecorps/ember-server";

export const errors = defineErrors({
  NotAMember: { message: "You are not a member of this organization", status: 403 },
  EmptyTitle: { message: "Write a title" },
  TaskNotFound: { data: v.object({ taskId: v.id("tasks") }), message: "This task does not exist" },
});
```

```ts
// ember/access.ts
import type { QueryCtx } from "./_generated/server";
import { errors } from "./errors";

/** The caller's member row in this organization's shard. Throws when they are signed out, or no member. */
export function requireMember(ctx: QueryCtx) {
  const { subject } = ctx.auth.require();
  const member = ctx.db.query("auth:member").withIndex("by_userId", (q) => q.eq("userId", subject)).first();
  if (!member) throw errors.NotAMember();
  return member;
}
```

```ts
// ember/tasks.ts
import { v } from "@freecorps/ember-server";
import { requireMember } from "./access";
import { fromAuth, mutation, query } from "./_generated/server";
import { errors } from "./errors";

export const list = query({
  shard: { org: fromAuth("org") },
  args: { done: v.boolean() },
  // Runs for each caller. The handler then runs once for all of them, so it has no ctx.auth.
  authorize: (ctx) => {
    requireMember(ctx);
  },
  handler: (ctx, { done }) =>
    ctx.db
      .query("tasks")
      .withIndex("by_done", (q) => q.eq("done", done))
      .order("desc")
      .take(100),
});

export const create = mutation({
  shard: { org: fromAuth("org") },
  args: { title: v.string() },
  handler: (ctx, { title }) => {
    const { organizationId: orgId, userId } = requireMember(ctx);
    if (title.trim() === "") throw errors.EmptyTitle();
    return ctx.db.insert("tasks", { orgId, title: title.trim(), done: false, createdBy: userId, comments: 0 });
  },
});

export const setDone = mutation({
  shard: { org: fromAuth("org") },
  args: { taskId: v.id("tasks"), done: v.boolean() },
  handler: (ctx, { taskId, done }) => {
    requireMember(ctx);
    if (!ctx.db.get(taskId)) throw errors.TaskNotFound({ taskId });
    ctx.db.patch(taskId, { done });
  },
});

export const comment = mutation({
  shard: { org: fromAuth("org") },
  args: { taskId: v.id("tasks"), body: v.string() },
  handler: (ctx, { taskId, body }) => {
    const { organizationId: orgId, userId } = requireMember(ctx);
    if (!ctx.db.get(taskId)) throw errors.TaskNotFound({ taskId });
    ctx.db.insert("comments", { orgId, taskId, author: userId, body });
    ctx.db.increment(taskId, "comments", 1); // same transaction: the counter is never wrong
  },
});
```

```tsx
// src/Tasks.tsx
import { isError } from "@freecorps/ember-client";
import { useMutationState, useQueryState } from "@freecorps/ember-react";
import { useState } from "react";
import { api } from "../ember/_generated/api";

export function Tasks() {
  const tasks = useQueryState(api.tasks.list, { done: false });
  const create = useMutationState(api.tasks.create);
  const [title, setTitle] = useState("");
  if (tasks.status === "loading") return <p>Loading</p>;
  if (tasks.status === "error") return <p>{tasks.error.message}</p>;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate({ title });
        setTitle("");
      }}
    >
      <input value={title} onChange={(e) => setTitle(e.target.value)} />
      <button disabled={create.isPending}>Add</button>
      {isError(create.error, api.tasks.create, "EmptyTitle") && <p>{create.error.message}</p>}
      <ul>
        {tasks.data.map((task) => (
          <li key={task._id}>
            {task.title} ({task.comments})
          </li>
        ))}
      </ul>
    </form>
  );
}
```

```ts
// test/tasks.test.ts
import { authReplicaTables } from "@freecorps/ember-auth";
import { emberTest, expectError } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { api } from "../ember/_generated/api";
import authConfig from "../ember/auth.config";
import schema from "../ember/schema";
import * as tasks from "../ember/tasks";

test("a member creates a task and comments on it; another organization sees nothing", async () => {
  using t = emberTest({ schema, modules: { tasks }, replicas: authReplicaTables(authConfig) });
  for (const [org, user] of [["acme", "ana"], ["other", "bob"]] as const) {
    await t.seedReplica("auth:member", [{ id: `m-${user}`, organizationId: org, userId: user, role: "owner", createdAt: 0 }], { shard: `org:${org}` });
  }
  const ana = t.withIdentity({ subject: "ana", claims: { org: "acme" } });
  const bob = t.withIdentity({ subject: "bob", claims: { org: "other" } });

  const taskId = await ana.mutation(api.tasks.create, { title: "Ship it" });
  await ana.mutation(api.tasks.comment, { taskId, body: "On it" });
  expect(await ana.query(api.tasks.list, { done: false })).toMatchObject([{ title: "Ship it", comments: 1 }]);
  expect(await bob.query(api.tasks.list, { done: false })).toEqual([]);

  const mallory = t.withIdentity({ subject: "mallory", claims: { org: "acme" } });
  await expectError(mallory.mutation(api.tasks.create, { title: "x" }), api.tasks.create, "NotAMember");
});
```

## After each change

Run these from the folder that has `ember.json`, and go on only when each is clean:

1. `npx ember codegen` writes `ember/_generated`. Good: `codegen: 7 functions, 2 tables → …`, with no `warning:` line. A new
   function is not in `api` before this runs. Never edit `_generated`. (`ember dev` does it at every save.)
2. `npx tsc --noEmit -p ember`, and `npx tsc --noEmit` for the page. No output is good.
3. `npx vitest run`: the test above needs no server and no account (skill `ember-testing`).
4. To call a function by hand: `npx ember dev` in one terminal (local, free, state in `.ember/state`), and in another
   `npx ember run <module>:<function> '<json arguments>'`, which prints the result as JSON. Add `--shard org:acme` for a function of a shard, and
   `--token <JWT>` for one that needs a signed-in user (skill `ember-auth` says where to get one; a test is easier).

When one fails: read the message to the end, look it up in [errors.md](references/errors.md), and fix the cause. Never silence
it with a cast, `any`, or `schemaValidation: false`.

## Ask the user before

`ember deploy`, `ember destroy`, `ember restore`, `ember import`, `ember env set` and `ember dev --remote` act on the user's
real Cloudflare account, its data and its bill. None is part of trying something out. What each one does and what cannot be
undone: [deploy.md](references/deploy.md).

## What Ember does not have

No transaction, join or live query over two shards. No SQL console for the app's tables from the client. No `ctx.db` in
actions. No unique constraint: look the value up through an index in the same mutation before the insert, which is safe
because a shard runs one mutation at a time. No `v.date()`: store `ctx.now`, a number of milliseconds. No offset pagination:
cursors only. No middleware file: `mutation.use(...)` makes a builder. If you cannot find something here or in the sources
below, say so to the user, and do not invent it.

## Open when you need it

| Question | File |
|---|---|
| Which shard key? One shard or many? How do I read across shards? | [references/shards.md](references/shards.md) |
| How do I write this query, index, validator, page, search, aggregate? What are the limits? | [references/data.md](references/data.md) |
| How do I call an API, schedule, run a cron, take a webhook, store a file, read a secret, react to a write? | [references/backend.md](references/backend.md) |
| Pagination, optimistic updates, typed errors, connection state in React | [references/react.md](references/react.md) |
| What does this error mean? | [references/errors.md](references/errors.md) |
| How do I change a schema that has data? What does a deploy do? What costs money? | [references/deploy.md](references/deploy.md) |

Other skills of this set: `ember-auth` (login, organizations), `ember-testing`, `ember-components` (email, rate limits, jobs,
AI agents, push), `ember-setup`, `ember-migrate-convex`. If one is missing: `npx skills add freecorps/ember --skill <name>`.

For anything else, in this order:

1. `ember/_generated/ai/guidelines.md`: this app's own tables, indexes, functions, errors and routes, always up to date.
2. `node_modules/@freecorps/ember-*/README.md`, and the types in `dist/*.d.ts`: the installed version.
3. `npx ember types tasks:create` prints the contract of one function; `npx ember help` lists the commands.
