import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    // The mailboxes that an organization connected, in its own shard. Microsoft made `subscriptionId`, and a notification
    // carries it and nothing of ours: `global: true` is what finds the shard again (docs/design/routing.md §3).
    subscriptions: defineTable({
      org: v.string(),
      subscriptionId: v.string(),
      // Of the `clientState` we gave Microsoft. Whoever reads this table can forge no notification with it.
      secretHash: v.string(),
      resource: v.string(),
      expiresAt: v.number(),
      changedAt: v.nullable(v.number()),
    })
      .shard("org", "org")
      .index("by_subscription", ["subscriptionId"], { global: true }),
  },
});
