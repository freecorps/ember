# Actions, jobs, crons, HTTP, files, secrets, triggers

## Which one

| You need | Use | Runs |
|---|---|---|
| Call an API because a user asked, and answer | public `action`, then `ctx.runMutation` | When called. A lost answer is not retried |
| Call an API because data changed | A mutation that ends with `ctx.scheduler.runAfter(0, internal.x.y, args)` to an `internalAction` | After the commit, never if the mutation throws. At least once: up to 5 attempts |
| Do something to one row at a time that the row names (expire, remind, publish, retry) | A due index, `.due()` | When the row is due, in its own shard. A shard with nothing due costs nothing |
| Do something at a time of day | `ember/crons.ts` | In one shard, `global:main` by default. To reach every shard: `ctx.shards.fanOut` in an internal action |
| React to every write of a table, whoever writes | `ember/triggers.ts` | In the same transaction, synchronous |
| Many jobs with a limit on how many run at once, long flows with steps, rate limits, email | A component | Skill `ember-components` |

A scheduled mutation has its effects exactly once. A scheduled **action** can run twice, for example when its answer is lost: send
the API an idempotency key, or declare `atMostOnce: true` and accept that it may then not finish. Jobs and crons have no
signed-in user: check access in the mutation that schedules, and pass what the job needs.

## The files

<!-- app: ember-backend -->

```ts
// ember/ember.config.ts
import { defineApp, v } from "@freecorps/ember-server";

export default defineApp({
  env: { PAYMENTS_KEY: v.string(), WEBHOOK_SECRET: v.string(), APP_NAME: v.optional(v.string()) },
  publicEnv: ["APP_NAME"], // only these can be read in queries and mutations
});
```

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

export default defineSchema({
  tables: {
    orders: defineTable({
      email: v.string(),
      cents: v.number(),
      status: v.union(v.literal("pending"), v.literal("paid"), v.literal("expired")),
      expiresAt: v.number(),
      receipt: v.optional(v.file()), // while a document names the file, it is kept
    })
      // A pending order whose expiresAt has passed is given to internal.orders.expire. `.due` belongs to the index before it. The field may be v.optional: unset is never due.
      .index("by_status", ["status", "expiresAt"])
      .due("expiresAt", internal.orders.expire, { where: { status: "pending" } }),
    events: defineTable({ orderId: v.id("orders"), what: v.string() }).index("by_order", ["orderId"]),
  },
});
```

```ts
// ember/orders.ts
import { v } from "@freecorps/ember-server";
import { api, internal } from "./_generated/api";
import { action, dueArgs, internalAction, internalMutation, mutation, query } from "./_generated/server";

export const get = query({ args: { id: v.id("orders") }, handler: (ctx, { id }) => ctx.db.get(id) });

export const place = mutation({
  args: { email: v.string().email(), cents: v.number().int().positive() },
  handler: (ctx, order) => {
    const id = ctx.db.insert("orders", { ...order, status: "pending", expiresAt: ctx.now + 30 * 60_000 });
    ctx.scheduler.runAfter(0, internal.orders.charge, { id });
    return id;
  },
});

/** May run twice for one order: the idempotency key makes the second one harmless. */
export const charge = internalAction({
  args: { id: v.id("orders") },
  handler: async (ctx, { id }) => {
    const order = await ctx.runQuery(api.orders.get, { id });
    if (order?.status !== "pending") return;
    const answer = await fetch("https://payments.example/charges", {
      method: "POST",
      headers: { authorization: `Bearer ${ctx.env.PAYMENTS_KEY}`, "idempotency-key": id, "content-type": "application/json" },
      body: JSON.stringify({ email: order.email, cents: order.cents }),
    });
    if (!answer.ok) throw new Error(`payments answered ${answer.status}`); // a throw is what makes the scheduler try again
    await ctx.runMutation(internal.orders.markPaid, { id });
  },
});

export const markPaid = internalMutation({
  args: { id: v.id("orders") },
  handler: (ctx, { id }) => {
    if (ctx.db.get(id)?.status === "pending") ctx.db.patch(id, { status: "paid" });
  },
});

/** Every row must be no longer due when this returns, or it comes again. Use `now`, not a clock. */
export const expire = internalMutation({
  args: dueArgs("orders"),
  handler: (ctx, { ids }) => {
    for (const id of ids) ctx.db.patch(id, { status: "expired" });
  },
});

export const forgetOld = internalMutation({
  handler: (ctx) => {
    const old = ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", "expired").lt("expiresAt", ctx.now - 30 * 86_400_000)).take(500);
    for (const order of old) ctx.db.delete(order._id);
    if (old.length === 500) ctx.scheduler.runAfter(0, internal.orders.forgetOld, {}); // the rest in another transaction
  },
});

/** An action stores what it made; a mutation puts the id in a document, or the file goes after 24 hours. */
export const makeReceipt = action({
  args: { id: v.id("orders") },
  handler: async (ctx, { id }) => {
    const receipt = await ctx.storage.store(`Receipt for ${id}`, { contentType: "text/plain" });
    await ctx.runMutation(internal.orders.attach, { id, receipt });
  },
});

export const attach = internalMutation({
  args: { id: v.id("orders"), receipt: v.file() },
  handler: (ctx, { id, receipt }) => ctx.db.patch(id, { receipt }),
});

export const receiptUrl = query({
  args: { id: v.id("orders") },
  handler: (ctx, { id }) => {
    const receipt = ctx.db.get(id)?.receipt;
    return receipt ? ctx.storage.getUrl(receipt) : null; // a signed link that ends; useQuery gets a new one in time
  },
});
```

```ts
// ember/crons.ts
import { cronJobs } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

const crons = cronJobs({ shard: "global:main" }); // UTC, unless you add tz: "Europe/Lisbon"
crons.daily("forget old orders", { hour: 3, minute: 0 }, internal.orders.forgetOld, {});
export default crons;
```

The file holds the schedule and no functions: `runs unknown function "crons:x"` means that one is there. **`ember dev` never
starts a cron by itself.** Test its function with `emberTest`, or start `ember dev` with a token of your choice
(`EMBER_ADMIN_TOKEN=local npx ember dev`) and ask for the run:

```sh
curl -X POST http://127.0.0.1:8787/api/_ember/crons/run -H "authorization: Bearer local" \
  -H "content-type: application/json" -d '{"name":"forget old orders"}'
npx ember shards inspect global:main --admin-token local   # rows of each table, open and finished jobs
```

```ts
// ember/triggers.ts
import { defineTriggers } from "./_generated/server";

export default defineTriggers({
  orders: (ctx, change) => {
    if (change.operation !== "update" || change.oldDoc.status === change.newDoc.status) return;
    ctx.db.insert("events", { orderId: change.id, what: change.newDoc.status });
  },
});
```

```ts
// ember/http.ts
import { httpRouter, v } from "@freecorps/ember-server";
import { api, internal } from "./_generated/api";
import { errors } from "./errors";

const http = httpRouter();

/** The body, the parameters and the result are checked and typed. The answer is the value as JSON. */
http.route({
  method: "POST",
  path: "/orders/:id/paid",
  params: { id: v.id("orders") },
  errors: [errors.BadSecret],
  handler: async (ctx, { params, request }) => {
    if (request.headers.get("x-webhook-secret") !== ctx.env.WEBHOOK_SECRET) throw errors.BadSecret();
    await ctx.runMutation(internal.orders.markPaid, { id: params.id });
    return { ok: true };
  },
});

http.route({
  method: "GET",
  path: "/orders/:id",
  params: { id: v.id("orders") },
  handler: async (ctx, { params }) => (await ctx.runQuery(api.orders.get, { id: params.id }))?.status ?? null,
});

export default http;
```

```ts
// ember/errors.ts
import { defineErrors } from "@freecorps/ember-server";

export const errors = defineErrors({
  BadSecret: { message: "Wrong webhook secret", status: 401 },
});
```

```ts
// test/orders.test.ts
import { emberTest } from "@freecorps/ember-testing";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../ember/_generated/api";
import app from "../ember/ember.config";
import http from "../ember/http";
import * as orders from "../ember/orders";
import schema from "../ember/schema";
import triggers from "../ember/triggers";

const open = () => emberTest({ schema, modules: { orders }, app, http, triggers, env: { PAYMENTS_KEY: "k", WEBHOOK_SECRET: "s" } });
afterEach(() => vi.unstubAllGlobals());

test("an order is charged by its job, and the trigger writes the event", async () => {
  vi.stubGlobal("fetch", async () => new Response("{}"));
  using t = open();
  const id = await t.mutation(api.orders.place, { email: "ana@example.com", cents: 500 });
  await t.finishScheduled();
  expect(await t.query(api.orders.get, { id })).toMatchObject({ status: "paid" });
  expect(await t.run((ctx) => ctx.db.query("events").collect())).toMatchObject([{ what: "paid" }]);
});

test("an order that nobody pays expires, and the webhook needs its secret", async () => {
  using t = open();
  const id = await t.run((ctx) => ctx.db.insert("orders", { email: "a@b.co", cents: 1, status: "pending", expiresAt: ctx.now + 60_000 }));
  expect((await t.fetch(`/orders/${id}/paid`, { method: "POST" })).status).toBe(401);
  await t.advance(60_000);
  expect(await (await t.fetch(`/orders/${id}`)).json()).toBe("expired");
});

test("a receipt is a file with a link", async () => {
  using t = open();
  const id = await t.run((ctx) => ctx.db.insert("orders", { email: "a@b.co", cents: 1, status: "paid", expiresAt: 0 }));
  await t.action(api.orders.makeReceipt, { id });
  const url = await t.query(api.orders.receiptUrl, { id });
  expect(await (await t.fetch(url!)).text()).toBe(`Receipt for ${id}`);
});
```

## Files from a browser

Needs `"resources": { "files": true }` in `ember.json`. The page asks a mutation for permission, sends the bytes past your
functions, and gives the id to a second mutation. A file that no `v.file()` field names is deleted after 24 hours; when its last
document goes, the file goes.

<!-- app: ember-photos -->

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: { recipes: defineTable({ title: v.string(), photo: v.optional(v.file()) }) },
});
```

```ts
// ember/photos.ts
import { v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

/** Who may upload, what, and how much, is decided here. An app with login begins with `ctx.auth.require()`. */
export const generateUploadUrl = mutation({
  args: { contentType: v.string(), size: v.number(), sha256: v.optional(v.string()), multipart: v.optional(v.boolean()) },
  handler: (ctx, file) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.contentType) || file.size > 10_000_000) throw new Error("Not a photo, or over 10 MB");
    return ctx.storage.generateUploadUrl(file);
  },
});

export const attach = mutation({
  args: { id: v.id("recipes"), photo: v.file() },
  handler: (ctx, { id, photo }) => ctx.db.patch(id, { photo }),
});

export const url = query({
  args: { id: v.id("recipes") },
  handler: (ctx, { id }) => {
    const photo = ctx.db.get(id)?.photo;
    return photo ? ctx.storage.getUrl(photo, { expiresIn: 86_400 }) : null; // seconds; one hour if you leave it out
  },
});
```

```tsx
// src/Photo.tsx
import { useEmberClient, useMutation, useQuery } from "@freecorps/ember-react";
import { useState } from "react";
import { api } from "../ember/_generated/api";
import type { FileId, Id } from "../ember/_generated/dataModel";

export function Photo({ id }: { id: Id<"recipes"> }) {
  const client = useEmberClient();
  const url = useQuery(api.photos.url, { id });
  const attach = useMutation(api.photos.attach);
  const [problem, setProblem] = useState("");

  async function upload(file: File) {
    try {
      const { storageId } = await client.files.upload(file, { mutation: api.photos.generateUploadUrl });
      await attach({ id, photo: storageId as FileId }); // `upload` gives a plain string
      setProblem("");
    } catch (e) {
      setProblem((e as Error).message);
    }
  }

  return (
    <div>
      {url && <img src={url} alt="" />}
      <input type="file" accept="image/*" onChange={(e) => e.target.files?.[0] && void upload(e.target.files[0])} />
      {problem && <p role="alert">{problem}</p>}
    </div>
  );
}
```

## Secrets and variables

- In development: a `.dev.vars` file beside `ember.json`, `NAME=value` a line. It is in `.gitignore`: keep it there.
- Deployed: the user runs `npx ember env set PAYMENTS_KEY --env prod`, which asks for the value. Never put one on a command line, and
  never in `ember.json`, which is for public values (`environments.<env>.vars`).
- A deploy stops when a declared variable has no value. A function that reads one gets `EnvMissing`.
- Names that begin with `EMBER_` are Ember's own.

## HTTP

Routes answer on Ember's own origin, at the path that you give. The body is limited to 1 MiB. Without a declared `body`,
read the raw text with `await request.text()`, which a webhook signature needs. `ctx.auth.require()` is async here and reads
`Authorization: Bearer`. A route has no shard: reach one with ``ctx.onShard(`org:${id}`)``, and see "Reading across shards" in
[shards.md](shards.md) when the request does not name it.

Every public function can also be called as `POST /api/query/tasks:list` with its arguments as the JSON body (`/api/mutation/`,
`/api/action/`), and `?shard=org:acme`. A page on another origin needs its origin in `defineApp({ origins: ["https://app.example.com"] })`.
