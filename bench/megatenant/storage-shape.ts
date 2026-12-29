// The index-heavy table of the storage benchmark (#251; `storage.ts`): one table with 14 indexes in one tenant's shard,
// for `@freecorps/ember-testing/synthetic`. Synthetic data only.
//
// Assumptions (picked, not measured from an app; docs/PERFORMANCE.md repeats them):
// - 12 of the 14 indexes start with the shard field, as in an app that came from Convex, where every table is scoped by
//   its organization; the key is 32 characters, the length of the ids that Better Auth and Convex give one;
// - the document is small (about 0.4 KiB), so its indexes weigh more than it does;
// - the indexed fields cover each way a value is stored: text, id, number, boolean and int64 columns, an optional and a
//   sparse one, one that is null or absent (kept in `_json`), and a nested path.

import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { synthetic } from "@freecorps/ember-testing/synthetic";

export const TABLE = "entries";
export const STORAGE_ROWS = 50_000;
export const STORAGE_SEED = 251;
/** 32 characters. */
export const ORG = "org0000000000000000000000000t001";

export const storageSchema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    customers: defineTable({ orgId: v.string(), name: v.string() }).shard("org", "orgId"),
    sellers: defineTable({ orgId: v.string(), name: v.string() }).shard("org", "orgId"),
    entries: defineTable({
      orgId: v.string(),
      customerId: v.id("customers"),
      sellerId: v.optional(v.id("sellers")),
      number: v.int64(),
      status: v.union(v.literal("draft"), v.literal("open"), v.literal("paid"), v.literal("void")),
      payment: v.union(v.literal("card"), v.literal("transfer"), v.literal("invoice")),
      total: v.number(),
      issuedAt: v.number(),
      dueAt: v.number(),
      archived: v.boolean(),
      externalId: v.optional(v.string()),
      priority: v.optional(v.union(v.number(), v.null())),
      shipTo: v.object({ region: v.string(), city: v.string() }),
      note: v.string(),
    })
      .shard("org", "orgId")
      .index("by_org", ["orgId"])
      .index("by_org_status", ["orgId", "status"])
      .index("by_org_status_issued", ["orgId", "status", "issuedAt"])
      .index("by_org_customer", ["orgId", "customerId"])
      .index("by_org_customer_issued", ["orgId", "customerId", "issuedAt"])
      .index("by_org_seller", ["orgId", "sellerId"])
      .index("by_org_due", ["orgId", "dueAt"])
      .index("by_org_payment_due", ["orgId", "payment", "dueAt"])
      .index("by_org_number", ["orgId", "number"])
      .index("by_org_archived_issued", ["orgId", "archived", "issuedAt"])
      .index("by_org_priority", ["orgId", "priority"])
      .index("by_org_region", ["orgId", "shipTo.region"])
      .index("by_customer", ["customerId"])
      .index("by_external", ["externalId"], { sparse: true }),
  },
});

/** The fixture: `rows` entries of one tenant. The same seed and rows give the same documents, byte for byte. */
export const storageData = (rows = STORAGE_ROWS, seed: number = STORAGE_SEED) =>
  synthetic(storageSchema, {
    seed,
    tenants: { count: 1, shard: "org", key: () => ORG },
    tables: {
      customers: { rows: Math.max(1, Math.round(rows / 50)) },
      sellers: { rows: 40 },
      entries: {
        rows,
        fields: {
          customerId: { ref: { zipf: 1.1, scatter: true } },
          sellerId: { presence: 0.7 },
          status: { weights: { draft: 5, open: 20, paid: 70, void: 5 } },
          total: { min: 10, max: 20_000 },
          issuedAt: { time: true },
          dueAt: { time: true },
          archived: { probability: 0.2 },
          externalId: { presence: 0.3, min: 20, max: 20 },
          priority: { presence: 0.6, min: 1, max: 5, int: true },
          "shipTo.region": { values: ["north", "south", "east", "west"] },
          note: { min: 40, max: 160 },
        },
        // Numbered in order, as invoices are: `by_org_number` finds one row.
        overrides: { number: (ctx) => BigInt(ctx.row + 1) },
      },
    },
  });
