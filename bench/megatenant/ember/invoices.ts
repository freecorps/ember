// Invoice posting (reads the order and its lines, writes the invoice, moves the order) and invoice lists.
import { paginationOptsValidator, v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

/** Posts an invoice for an order (idempotent per order: an invoiced order returns null). */
export const post = mutation({
  shard: "org",
  args: { orderId: v.id("orders"), actor: v.string() },
  handler: (ctx, { orderId, actor }) => {
    const order = ctx.db.get(orderId);
    if (!order || order.status === "invoiced" || order.status === "cancelled") return null;
    const lines = ctx.db.query("orderLines").withIndex("by_order", (q) => q.eq("orderId", orderId)).collect();
    const amount = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
    const now = Date.now();
    const invoiceId = ctx.db.insert("invoices", { orgId: order.orgId, orderId, customerId: order.customerId, status: "posted", amount, issuedAt: now, dueAt: now + 30 * 86_400_000 });
    ctx.db.patch(orderId, { status: "invoiced" });
    ctx.db.insert("audit", { orgId: order.orgId, entity: "invoice", entityId: invoiceId, action: "post", actor, at: now });
    return invoiceId;
  },
});

/** A customer's invoices, newest first, one page at a time. */
export const byCustomer = query({
  shard: "org",
  args: { customerId: v.id("customers"), paginationOpts: paginationOptsValidator },
  handler: (ctx, { customerId, paginationOpts }) =>
    ctx.db.query("invoices").withIndex("by_customer", (q) => q.eq("customerId", customerId)).order("desc").paginate(paginationOpts),
});
