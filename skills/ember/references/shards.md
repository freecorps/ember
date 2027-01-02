# Shards: which key, and how to read across them

## Choose before the first table

A shard does one thing at a time. Measured by Ember's own benchmarks, one takes on the order of a thousand small mutations a
second, and Cloudflare gives it 10 GB of storage. Two shards share nothing and never wait for each other.

| The app | Shards | Function declares |
|---|---|---|
| Small or internal, one team, a prototype, a public site with little writing | None: all in `global:main` | nothing |
| Organizations, workspaces, clinics, shops: a user works in one at a time | `org`, key = organization id | `shard: { org: fromAuth("org") }` |
| Personal data that nobody else reads | `user`, key = user id | `shard: { user: "userId" }`, and check `ctx.auth.require().subject === userId` |
| Rooms, documents, games, boards, each opened by link | `room`, key = room id | `shard: { room: "roomId" }`, with a check in the function |
| Lists shared by everybody, catalogs, settings | `global:main`, copied by `.replicated()` when shards need them | nothing |

Take the unit whose rows are read and written **together**. Good signs: nearly every query names it, and its users never see
another one's rows. When in doubt between two, take the larger one: rows in one shard can always be read together.

What a wrong choice costs:

- **Too big** (everything in `global:main`): simple and correct, and it stops at one shard's speed and size.
- **Too small** (a shard for each task): no query lists them, and no mutation changes two.
- **Changing it later** moves data. The key decides in which database a row is, and no command moves rows of a running app from
  one kind of shard to another: you copy them with an action, or export and import. Ask the user when the choice is not clear.

`.shard("org", "orgId")` on a table makes the engine refuse a row in the wrong shard. Put it on every table of a tenant. It
does not route the function: the function still declares `shard`.

When planning for range splitting (preview work in progress), keep shards that need private SQL unsplit.
A split shard refuses `ctx.db.sql`, `ctx.sql.exec` and `ctx.sql.transaction` with `SplitSql` even with one range.
Use document APIs for point reads. The internal preview reports `RangeCoordinatorRequired` for a nonlocal id,
scan or aggregate. A retry on the same map cannot make the operation local. Keep workloads that need these
operations on ordinary shards until the corresponding coordinator is available.
For `mutateOverHttp`, a 400 system refusal with this code, `ok: false`, a string `error.message`
and a recognized `error.data.operation` means
`outcome: "rejected"`. The transaction rolled back. Older clients report `"unknown"`.
When the outcome is unknown, check the effect before sending another POST.

## The shard of a call

| Called from | Function with `shard: { org: "orgId" }` | `shard: { org: fromAuth("org") }` | `shard: "org"` |
|---|---|---|---|
| Client (`useQuery`, `client.query`) | From the argument | From the token | Pass `{ shard: "org:acme" }` |
| Action | ``ctx.onShard(`org:${id}`)`` | ``ctx.onShard(`org:${id}`)`` | ``ctx.onShard(`org:${id}`)`` |
| Query or mutation, `ctx.runQuery` / `ctx.runMutation` | Always the shard that is running | the same | the same |
| `ctx.scheduler` | The shard that schedules | the same | the same |
| Cron | `cronJobs({ shard })`, by default `global:main` | the same | the same |

`_generated/shards` has `shards.org("acme")`, which gives `"org:acme"`. In an action, `ctx.runQuery` without `onShard` stays in
the shard that the action was called on.

## Reading across shards

| You need | Use | Know |
|---|---|---|
| Rows that all shards read and few people write (plans, rates, feature lists) | `.replicated()` | Written in `global:main` only (`ReadOnlyTable` elsewhere). The copies have the same `_id` and arrive a little later |
| The shard of a row, from a value (a phone number, a webhook's account id) | A global index and `ctx.directory.lookup` | Only in HTTP actions and internal actions. An answer is a list of candidates: ask that shard again |
| A link or token that leads back to a shard, with no session | `ctx.tokens.mint` and `ctx.tokens.verify` | The row that holds the token's `hash` decides if it still counts |
| A number per tenant, listed and sorted for a console | `defineProjection` from `_generated/server` | Read in actions; one small row per shard, some seconds late |
| Something done in every shard (a report, a clean-up) | `ctx.shards.fanOut("org", ref, args)` in an internal action | About 1,000 shards per call. Each result says `ok` or has its error |
| A user's own list of organizations | Better Auth's client (`authClient.useListOrganizations()`) | Skill `ember-auth` |
| One live list over all organizations of the user ("my tasks") | A query with `shard: "org"` and `requireMember`, and in the page one component for each organization that calls `useQuery(ref, args, { shard: shards.org(id) })` | `fromAuth("org")` reaches only the active one. The page joins the lists. `ember dev` notes that such a query runs once for each user: expected here |
| One change in two shards | An action with two mutations, or a mutation that schedules an action | Not atomic: the second can fail alone. Make each safe to repeat |

<!-- app: ember-across -->

```ts
// ember/schema.ts
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    // Written in global:main, read in every org shard.
    plans: defineTable({ name: v.string(), maxPhones: v.number() }).index("by_name", ["name"]).replicated(),
    // An SMS provider sends one webhook for all: the global index finds the organization that owns the number.
    phones: defineTable({ orgId: v.string(), number: v.string() })
      .shard("org", "orgId")
      .index("by_number", ["number"], { global: true }),
    texts: defineTable({ orgId: v.string(), number: v.string(), body: v.string() }).shard("org", "orgId").index("by_number", ["number"]),
  },
});
```

```ts
// ember/texts.ts
import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";

/** In global:main: the only place that may write a replicated table. */
export const setPlan = internalMutation({
  args: { name: v.string(), maxPhones: v.number() },
  handler: (ctx, plan) => {
    const old = ctx.db.query("plans").withIndex("by_name", (q) => q.eq("name", plan.name)).unique();
    if (old) ctx.db.patch(old._id, plan);
    else ctx.db.insert("plans", plan);
  },
});

/** In the organization's shard: `plans` is a local copy there, read in the same transaction. */
export const phonesLeft = internalQuery({
  shard: "org",
  args: { plan: v.string() },
  handler: (ctx, { plan }) => {
    const limits = ctx.db.query("plans").withIndex("by_name", (q) => q.eq("name", plan)).unique();
    if (!limits) return 0;
    // One more than the plan allows is enough to know. (To count many rows, declare an aggregate: data.md.)
    return Math.max(0, limits.maxPhones - ctx.db.query("phones").take(limits.maxPhones + 1).length);
  },
});

/** False when this shard does not own the number: a lookup only names candidates. */
export const receive = internalMutation({
  shard: "org",
  args: { number: v.string(), body: v.string() },
  handler: (ctx, { number, body }) => {
    const phone = ctx.db.query("phones").withIndex("by_number", (q) => q.eq("number", number)).first();
    if (!phone) return false;
    ctx.db.insert("texts", { orgId: phone.orgId, number, body });
    return true;
  },
});

export const deliver = internalAction({
  args: { number: v.string(), body: v.string() },
  handler: async (ctx, { number, body }) => {
    const { claimants, complete } = await ctx.directory.lookup("phones.by_number", [number]);
    for (const { shard } of claimants) {
      if (await ctx.onShard(shard).runMutation(internal.texts.receive, { number, body })) return "delivered";
    }
    return complete ? "unknown number" : "try again"; // not complete: an owner may be missing from the answer
  },
});

/** A report over every organization. (Up to 1,000 phones in each: beyond that, an aggregate.) */
export const count = internalQuery({ shard: "org", handler: (ctx) => ctx.db.query("phones").take(1000).length });

export const report = internalAction({
  handler: async (ctx) => {
    const results = await ctx.shards.fanOut("org", internal.texts.count, {});
    return { phones: results.reduce((n, r) => n + (r.ok ? r.value : 0), 0), failed: results.filter((r) => !r.ok).length };
  },
});
```

```ts
// test/texts.test.ts
import { emberTest } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { internal } from "../ember/_generated/api";
import schema from "../ember/schema";
import * as texts from "../ember/texts";

test("a text reaches the organization that owns the number, and a plan reaches every shard", async () => {
  using t = emberTest({ schema, modules: { texts } });
  await t.run((ctx) => ctx.db.insert("phones", { orgId: "acme", number: "+351" }), { shard: "org:acme" });

  expect(await t.action(internal.texts.deliver, { number: "+351", body: "hi" })).toBe("delivered");
  expect(await t.run((ctx) => ctx.db.query("texts").collect(), { shard: "org:acme" })).toHaveLength(1);

  await t.mutation(internal.texts.setPlan, { name: "free", maxPhones: 3 });
  await t.syncReplicas();
  expect(await t.query(internal.texts.phonesLeft, { plan: "free" }, { shard: "org:acme" })).toBe(2);
  expect(await t.action(internal.texts.report)).toEqual({ phones: 1, failed: 0 });
});
```

## Anyone can name a shard

A client may call any public function on any shard name, and a new name makes a new, empty shard. So:

- Check the caller in every public function of a shard: `requireMember(ctx)` in [the main page](../SKILL.md). `fromAuth("org")`
  finds the shard from the token; it does not prove that the user is still a member.
- `defineApp({ admitShard })` in `ember/ember.config.ts` refuses invented names before a shard is made. It replaces no check.
