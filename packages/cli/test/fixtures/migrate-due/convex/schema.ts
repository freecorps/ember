import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

const tasks = defineTable({
  state: v.union(v.literal("queued"), v.literal("leased"), v.literal("done")),
  leaseExpiresAt: v.optional(v.number()),
}).index("by_state_lease", ["state", "leaseExpiresAt"]);

export default defineSchema({
  orgs: defineTable({ name: v.string(), lastSweepAt: v.optional(v.number()) }),
  users: defineTable({ orgId: v.id("orgs"), email: v.string() }).index("by_org", ["orgId"]),
  sessions: defineTable({ userId: v.id("users"), expiresAt: v.number() }).index("by_expiresAt", ["expiresAt"]),
  tasks,
  invites: defineTable({ orgId: v.id("orgs"), status: v.string(), expiresAt: v.number() }).index("by_org_status_expires", ["orgId", "status", "expiresAt"]),
  messages: defineTable({ body: v.string() }),
  reminders: defineTable({ userId: v.id("users"), sent: v.boolean(), dueAt: v.number() }).index("by_sent_due", ["sent", "dueAt"]),
  trash: defineTable({ deletedAt: v.number() }).index("by_deleted", ["deletedAt"]),
  drafts: defineTable({ touchedAt: v.number() }).index("by_touched", ["touchedAt"]),
  holds: defineTable({ orgId: v.id("orgs"), until: v.number() }).index("by_org_until", ["orgId", "until"]).index("holds_until", ["until"]),
  polls: defineTable({ open: v.boolean(), closesAt: v.number() }),
  events: defineTable({ startsAt: v.number(), notified: v.boolean() }).index("by_start", ["startsAt"]),
  jobs: defineTable({ status: v.string(), runAt: v.number() }).index("by_status", ["status"]),
  uploads: defineTable({ state: v.string(), leaseUntil: v.number() }).index("by_state_lease", ["state", "leaseUntil"]),
  links: defineTable({ kind: v.string(), expiresAt: v.number() }).index("by_kind_expiresAt", ["kind", "expiresAt"]),
  quotes: defineTable({ orgId: v.id("orgs"), status: v.string(), expiresAt: v.number() })
    .index("by_org_status_expiresAt", ["orgId", "status", "expiresAt"])
    .index("by_status_expiresAt", ["status", "expiresAt"]),
  companySettings: defineTable({ companyId: v.string(), briefing: v.boolean(), timeZone: v.string(), retentionDays: v.number() }).index("by_company", ["companyId"]),
  invoices: defineTable({ companyId: v.string(), total: v.number(), at: v.number() }).index("by_company_at", ["companyId", "at"]),
  briefings: defineTable({ companyId: v.string(), total: v.number() }),
  exports: defineTable({ expiresAt: v.number() }).index("by_expiresAt", ["expiresAt"]),
  mailboxes: defineTable({ address: v.string() }).index("by_address", ["address"]),
  letters: defineTable({ address: v.string() }).index("by_address", ["address"]),
  counters: defineTable({ name: v.string(), value: v.number() }),
  usage: defineTable({ orgs: v.number(), users: v.number() }),
});
