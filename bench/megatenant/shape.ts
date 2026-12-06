// The megatenant shape config (#233) for `@freecorps/ember-testing/synthetic`. Sizes are the issue's at full scale
// (one org: customers 1M, products 200k, orders 50M with ~15 lines each, invoices 40M, stock movements 150M, audit
// 50M: about 1B rows), multiplied by SCALE (default 1/1000: about 1M rows). Synthetic data only.

import type { SyntheticConfig } from "@freecorps/ember-testing/synthetic";
import type schema from "./ember/schema.ts";

export const FULL = {
  customers: 1_000_000,
  products: 200_000,
  orders: 50_000_000,
  invoices: 40_000_000,
  stockMovements: 150_000_000,
  audit: 50_000_000,
} as const;

/** Lines per order: uniform in [10, 20] (mean 15). */
export const LINES = { min: 10, max: 20 } as const;
/** Shared boards the reactive subscribers watch (orders spread over them). */
export const BOARDS = 10;
export const boardName = (i: number) => `board-${i}`;

export type Mode = "mega" | "spread";

export interface ShapeOptions {
  scale: number;
  /** `mega`: one tenant in one shard (`org:mega`, today's architecture). `spread`: the same rows over `tenants` shards. */
  mode: Mode;
  tenants?: number;
  /** The load time (ms): ids must be within the engine's window for `insert(t, doc, { id })`. */
  idsEnd: number;
  seed?: number;
}


const range = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));

export function megatenantShape(o: ShapeOptions): SyntheticConfig<typeof schema> {
  const s = o.scale;
  const count = o.mode === "mega" ? 1 : (o.tenants ?? 16);
  // At least one row per tenant, so every tenant has customers and products to reference.
  const rows = (full: number, scale: number) => Math.max(count, Math.round(full * scale));
  const tenants = o.mode === "mega" ? { count: 1, shard: "org", key: "mega" } : { count, shard: "org", key: "t{i:2}" };
  return {
    seed: o.seed ?? 233,
    tenants,
    ids: { end: o.idsEnd },
    tables: {
      customers: {
        rows: { total: rows(FULL.customers, s) },
        fields: {
          name: { min: 6, max: 28 },
          segment: { weights: { smb: 70, mid: 25, enterprise: 5 } },
          creditLimit: { min: 1_000, max: 100_000, int: true },
        },
      },
      products: {
        rows: { total: rows(FULL.products, s) },
        fields: {
          name: { min: 8, max: 40 },
          category: { weights: { raw: 30, part: 40, finished: 25, service: 5 } },
          price: { min: 1, max: 500 },
          onHand: { min: 0, max: 10_000, int: true },
          reserved: { values: [0] },
        },
        overrides: { sku: (ctx) => `SKU-${ctx.tenant.index}-${String(ctx.row).padStart(7, "0")}` },
      },
      orders: {
        rows: { total: rows(FULL.orders, s) },
        fields: {
          customerId: { ref: { zipf: 1.1 } },
          status: { weights: { open: 5, reserved: 10, invoiced: 70, shipped: 10, cancelled: 5 } },
          board: { values: range(BOARDS, boardName) },
          total: { min: 50, max: 20_000 },
          lineCount: { min: LINES.min, max: LINES.max, int: true },
          placedAt: { time: true },
          note: { presence: 0.1, min: 10, max: 120 },
        },
      },
      orderLines: {
        children: { of: "orders", field: "orderId", count: LINES },
        fields: { productId: { ref: { zipf: 1 } }, qty: { min: 1, max: 20, int: true }, unitPrice: { min: 1, max: 500 } },
        overrides: { amount: (ctx) => Math.round((ctx.doc.qty as number) * (ctx.doc.unitPrice as number) * 100) / 100 },
      },
      invoices: {
        rows: { total: rows(FULL.invoices, s) },
        fields: {
          // Invoice i bills order i: 4 in 5 orders are invoiced, each once.
          orderId: { ref: "sequential" },
          customerId: { ref: { zipf: 1.1 } },
          status: { weights: { draft: 5, posted: 30, paid: 60, void: 5 } },
          amount: { min: 50, max: 20_000 },
          issuedAt: { time: true },
          dueAt: { time: true },
        },
      },
      stockMovements: {
        rows: { total: rows(FULL.stockMovements, s) },
        fields: {
          productId: { ref: { zipf: 1 } },
          orderId: { presence: 0.6 },
          kind: { weights: { receipt: 20, reserve: 40, release: 5, ship: 30, adjust: 5 } },
          qty: { min: -50, max: 50, int: true },
          at: { time: true },
        },
      },
      audit: {
        rows: { total: rows(FULL.audit, s) },
        fields: {
          entity: { weights: { order: 60, invoice: 30, product: 5, customer: 5 } },
          entityId: { min: 26, max: 32 },
          action: { values: ["create", "update", "post", "ship", "cancel"] },
          actor: { values: range(50, (i) => `user-${i}`) },
          at: { time: true },
        },
      },
    },
  };
}
