// The loader: one batch of synthetic documents (`loaderBatches` of @freecorps/ember-testing/synthetic) inserted
// with their own ids, so references between tables stay valid without an id map.
import { v } from "@freecorps/ember-server";
import { mutation } from "./_generated/server";

const TABLES = ["customers", "products", "orders", "orderLines", "invoices", "stockMovements", "audit"] as const;
type Table = (typeof TABLES)[number];

export const batch = mutation({
  shard: "org",
  args: { table: v.string(), docs: v.array(v.any()) },
  handler: (ctx, { table, docs }) => {
    if (!(TABLES as readonly string[]).includes(table)) throw new Error(`load:batch: unknown table ${table}`);
    for (const d of docs as Array<{ _id: string } & Record<string, unknown>>) {
      const { _id, ...fields } = d;
      // The documents were generated from this schema (and the engine validates each one).
      ctx.db.insert(table as Table, fields as never, { id: _id as never });
    }
    return docs.length;
  },
});
