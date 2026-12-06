// Dashboard aggregates: materialized `.aggregate()` reads (one primary-key lookup per group).
import { query } from "./_generated/server";

const ORDER_STATUSES = ["open", "reserved", "invoiced", "shipped", "cancelled"] as const;
const INVOICE_STATUSES = ["draft", "posted", "paid", "void"] as const;
const MOVEMENT_KINDS = ["receipt", "reserve", "release", "ship", "adjust"] as const;

export const summary = query({
  shard: "org",
  args: {},
  handler: (ctx) => {
    const orders = ctx.db.aggregate("orders", "by_status_total");
    const invoices = ctx.db.aggregate("invoices", "by_status_amount");
    const stock = ctx.db.aggregate("stockMovements", "by_kind");
    return {
      orders: Object.fromEntries(ORDER_STATUSES.map((s) => {
        const a = orders.get([s]);
        return [s, { count: a.count, total: a.sum.total }];
      })),
      invoices: Object.fromEntries(INVOICE_STATUSES.map((s) => {
        const a = invoices.get([s]);
        return [s, { count: a.count, amount: a.sum.amount }];
      })),
      stock: Object.fromEntries(MOVEMENT_KINDS.map((k) => {
        const a = stock.get([k]);
        return [k, { count: a.count, qty: a.sum.qty }];
      })),
    };
  },
});
