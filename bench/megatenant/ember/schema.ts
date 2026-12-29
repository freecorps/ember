// The megatenant workload (#233): one B2B org with customers, products, orders and their lines (co-located in the
// org's shard), invoices, stock movements and audit rows. Synthetic data only (`../shape.ts`).
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

const orgId = v.string();

export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    customers: defineTable({
      orgId,
      name: v.string(),
      email: v.string().email(),
      segment: v.union(v.literal("smb"), v.literal("mid"), v.literal("enterprise")),
      region: v.union(v.literal("north"), v.literal("south"), v.literal("east"), v.literal("west")),
      creditLimit: v.number(),
    })
      .shard("org", "orgId")
      .index("by_segment", ["segment"]),

    products: defineTable({
      orgId,
      sku: v.string(),
      name: v.string(),
      category: v.union(v.literal("raw"), v.literal("part"), v.literal("finished"), v.literal("service")),
      price: v.number(),
      onHand: v.number(),
      reserved: v.number(),
    })
      .shard("org", "orgId")
      .index("by_sku", ["sku"])
      .index("by_category", ["category"]),

    orders: defineTable({
      orgId,
      customerId: v.id("customers"),
      status: v.union(v.literal("open"), v.literal("reserved"), v.literal("invoiced"), v.literal("shipped"), v.literal("cancelled")),
      // A shared board (e.g. a warehouse wave): what the reactive subscribers watch.
      board: v.string(),
      total: v.number(),
      lineCount: v.number(),
      placedAt: v.number(),
      note: v.optional(v.string()),
    })
      .shard("org", "orgId")
      .index("by_customer", ["customerId"])
      .index("by_status", ["status", "placedAt"])
      .index("by_board", ["board"])
      .aggregate("by_status_total", { by: ["status"], count: true, sum: ["total"] }),

    orderLines: defineTable({
      orgId,
      orderId: v.id("orders"),
      productId: v.id("products"),
      qty: v.number().int().min(1),
      unitPrice: v.number(),
      amount: v.number(),
    })
      .shard("org", "orgId")
      .within("orders", "orderId")
      .index("by_order", ["orderId"]),

    invoices: defineTable({
      orgId,
      orderId: v.id("orders"),
      customerId: v.id("customers"),
      status: v.union(v.literal("draft"), v.literal("posted"), v.literal("paid"), v.literal("void")),
      amount: v.number(),
      issuedAt: v.number(),
      dueAt: v.number(),
    })
      .shard("org", "orgId")
      .index("by_customer", ["customerId", "issuedAt"])
      .index("by_status", ["status", "issuedAt"])
      .aggregate("by_status_amount", { by: ["status"], count: true, sum: ["amount"] }),

    stockMovements: defineTable({
      orgId,
      productId: v.id("products"),
      orderId: v.optional(v.id("orders")),
      kind: v.union(v.literal("receipt"), v.literal("reserve"), v.literal("release"), v.literal("ship"), v.literal("adjust")),
      qty: v.number(),
      at: v.number(),
    })
      .shard("org", "orgId")
      .index("by_product", ["productId", "at"])
      .aggregate("by_kind", { by: ["kind"], count: true, sum: ["qty"] }),

    audit: defineTable({
      orgId,
      entity: v.union(v.literal("order"), v.literal("invoice"), v.literal("product"), v.literal("customer")),
      entityId: v.string(),
      action: v.string(),
      actor: v.string(),
      at: v.number(),
    })
      .shard("org", "orgId")
      .index("by_entity", ["entity", "entityId"]),
  },
});
