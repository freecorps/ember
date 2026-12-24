# Webhooks of a provider

One URL that Microsoft Graph calls for the mailboxes of every organization. A notification names a subscription, not an organization, and each organization's data is in a shard of its own. This example finds the shard and makes sure that it is the right one.

If your app makes the value that comes back (an OAuth `state`, an invitation, a share link), you need none of this: `ctx.tokens` puts the shard into it. See the invitation links in [`examples/files-auth-jobs`](../files-auth-jobs).

## How a notification finds its organization

1. **`subscriptions.by_subscription` is a global index** (`{ global: true }` in [`ember/schema.ts`](ember/schema.ts)). When an organization writes a row, Ember tells an index bucket which shard has that `subscriptionId`. `global:main` is not involved.
2. **`ctx.directory.lookup`** in the route answers the shards that say they have it. They are candidates: any organization can write any `subscriptionId` into a row of its own.
3. **Each candidate's shard checks the `clientState`**, a secret that we gave Microsoft for this one subscription. Only then is the row marked as changed (`graph.changed` in [`ember/graph.ts`](ember/graph.ts)).

A new organization, a mailbox that is connected again or one that is removed needs no other step: the index follows the rows.

## What the route is careful about

| | |
|---|---|
| **The same answer for everybody** | `202` for an unknown subscription, for somebody else's and for a wrong secret |
| **`complete: false`** | A candidate may be missing: an index that is being built, a bucket or a shard that does not answer. If nobody confirmed, the answer is `503`, and Microsoft sends the notification again for up to 4 hours |
| **A subscription that hundreds of organizations claim** | A Worker may make 1,000 Durable Object calls per request. The route stops at 800 and leaves the rest of the pages to a scheduled action, which has more time and tries again by itself |
| **Nothing is known of the caller** | Graph does not sign these requests. So the size of the body and the number of subscriptions in it are limited, and what nobody confirmed is not stored. Where a provider signs, check that first: a request with a bad signature should cost no lookup |

**A notification can still be lost**: one that comes before the row of a new subscription does, or while a shard cannot be reached for hours. Read the mailbox once after `graph.connect`, and again from time to time. The notification makes that fast; it does not replace it.

What the example leaves out: signing in, checking that the caller of `graph.connect` belongs to the organization (it is internal for that reason), the renewal of a subscription before `expiresAt`, and reading the mailbox after a change.

## Run

```sh
bun install                  # from the repository root
cd examples/webhooks
bun run dev                  # http://localhost:8787
bun run test                 # ember codegen + tsc + vitest
```

[`test/webhooks.test.ts`](test/webhooks.test.ts) uses `emberTest`, which runs the engine and the index buckets' code in Node.

To see what a deployed environment answers for a subscription:

```sh
bunx ember index status --env prod
bunx ember index lookup subscriptions.by_subscription --stdin --env prod   # then ["<subscription id>"]
```
