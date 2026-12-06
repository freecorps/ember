// Order flows: create with lines and a stock reservation (one transaction in the org's shard), lists and boards.
import { paginationOptsValidator, v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

const status = v.union(v.literal("open"), v.literal("reserved"), v.literal("invoiced"), v.literal("shipped"), v.literal("cancelled"));

/** Creates an order with its lines, reserves the stock of each line (product counter + movement) and audits it. */
export const create = mutation({
  shard: "org",
  args: {
    customerId: v.id("customers"),
    board: v.string(),
    lines: v.array(v.object({ productId: v.id("products"), qty: v.number().int().min(1) })),
    actor: v.string(),
  },
  handler: (ctx, { customerId, board, lines, actor }) => {
    const customer = ctx.db.get(customerId);
    if (!customer) throw new Error("unknown customer");
    const orgId = customer.orgId;
    const now = Date.now();
    const priced = lines.map((l) => {
      const p = ctx.db.get(l.productId);
      if (!p) throw new Error("unknown product");
      return { ...l, unitPrice: p.price, amount: Math.round(p.price * l.qty * 100) / 100 };
    });
    const total = Math.round(priced.reduce((s, l) => s + l.amount, 0) * 100) / 100;
    const orderId = ctx.db.insert("orders", { orgId, customerId, status: "reserved", board, total, lineCount: priced.length, placedAt: now });
    for (const l of priced) {
      ctx.db.insert("orderLines", { orgId, orderId, productId: l.productId, qty: l.qty, unitPrice: l.unitPrice, amount: l.amount });
      ctx.db.increment(l.productId, "reserved", l.qty);
      ctx.db.insert("stockMovements", { orgId, productId: l.productId, orderId, kind: "reserve", qty: -l.qty, at: now });
    }
    ctx.db.insert("audit", { orgId, entity: "order", entityId: orderId, action: "create", actor, at: now });
    return orderId;
  },
});

/** Orders in one status, newest first, one page at a time. */
export const byStatus = query({
  shard: "org",
  args: { status, paginationOpts: paginationOptsValidator },
  handler: (ctx, { status, paginationOpts }) =>
    ctx.db.query("orders").withIndex("by_status", (q) => q.eq("status", status)).order("desc").paginate(paginationOpts),
});

/** A customer's orders, newest first, one page at a time. */
export const byCustomer = query({
  shard: "org",
  args: { customerId: v.id("customers"), paginationOpts: paginationOptsValidator },
  handler: (ctx, { customerId, paginationOpts }) =>
    ctx.db.query("orders").withIndex("by_customer", (q) => q.eq("customerId", customerId)).order("desc").paginate(paginationOpts),
});

/** A shared board: its 20 newest orders (what the reactive subscribers watch). */
export const board = query({
  shard: "org",
  args: { board: v.string() },
  handler: (ctx, { board }) =>
    ctx.db
      .query("orders")
      .withIndex("by_board", (q) => q.eq("board", board))
      .order("desc")
      .take(20)
      .map((o) => ({ _id: o._id, status: o.status, total: o.total, lineCount: o.lineCount })),
});

/** An order and its lines (one index range in the same shard). */
export const get = query({
  shard: "org",
  args: { orderId: v.id("orders") },
  handler: (ctx, { orderId }) => {
    const order = ctx.db.get(orderId);
    return order && { order, lines: ctx.db.query("orderLines").withIndex("by_order", (q) => q.eq("orderId", orderId)).collect() };
  },
});
