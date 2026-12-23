import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: {
    digests: defineTable({ app: v.string(), at: v.number() }),
    // What tenants.ts walks: the tenant's id in an object, in one variant of a union, and nested.
    tenants: defineTable({ name: v.string() }),
    tickets: defineTable({ tenantId: v.id("tenants"), title: v.string().min(1) }).index("by_tenant", ["tenantId"]),
    activity: defineTable(
      v.union(v.object({ kind: v.literal("signup"), tenantId: v.id("tenants") }), v.object({ kind: v.literal("deploy"), version: v.string() })),
    ),
    // One field name, another type in each variant: only one of them names a tenant.
    settings: defineTable(
      v.union(v.object({ kind: v.literal("theme"), value: v.string() }), v.object({ kind: v.literal("limit"), value: v.number() }), v.object({ kind: v.literal("owner"), value: v.id("tenants") })),
    ).index("by_value", ["value"]),
    boards: defineTable({ name: v.string(), sharedWith: v.optional(v.array(v.object({ tenant: v.nullable(v.id("tenants")), role: v.string() }))) }),
  },
});
