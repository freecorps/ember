// The megatenant shape config (#233) for `@freecorps/ember-testing/synthetic`. Sizes are the issue's at full scale
// (one org: customers 1M, products 200k, orders 50M with ~15 lines each, invoices 40M, stock movements 150M, audit
// 50M: about 1B rows), multiplied by SCALE (default 1/1000: about 1M rows). Synthetic data only.
//
// Assumptions (not from measured customer data; docs/PERFORMANCE.md repeats them):
// - audit 50M rows: picked so the total lands near the issue's ~1B rows;
// - Zipf exponents: customers 1.1 (orders and invoices), products 1.0 (lines and stock movements), each with
//   `scatter: true` so the hot rows are spread over the table instead of being its oldest rows;
// - the workload (harness.ts) picks tenants, customers and products uniformly;
// - simplifications: an order's `lineCount` and `total` are independent draws (not derived from its lines), and so
//   are an invoice's `amount` and dates. An invoice's `customerId` is its order's, and an order has an invoice
//   exactly when its status is `invoiced` or `shipped`.

import { synthetic, type SyntheticConfig, type SyntheticData } from "@freecorps/ember-testing/synthetic";
import schema from "./ember/schema.ts";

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
/** Shared boards per tenant (orders spread over them; subscribers watch some). */
export const BOARDS = 10;
export const boardName = (i: number) => `board-${i}`;

export type Mode = "mega" | "spread";

export interface ShapeOptions {
  scale: number;
  /** `mega`: one tenant in one shard (`org:mega`, today's architecture). `spread`: the same rows over `tenants` shards. */
  mode: Mode;
  tenants?: number;
  /**
   * The ids' window end (ms). Loading through `insert(t, doc, { id })` needs ids within the engine's window
   * (`[now - 30 days, now + 60 s]`), so it cannot be a fixed epoch: the harness uses the start of the current UTC day
   * and records it in the evidence. The oldest id is `idsEnd - 7 days` (the generator's default span), so `IDS_END`
   * replays a run for about 23 days after it, not 30.
   */
  idsEnd: number;
  seed?: number;
}

export const DEFAULT_SEED = 233;

const range = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));

/** The shape config; `orders` resolves an order document (an invoice copies its order's customer). */
export function megatenantShape(o: ShapeOptions, orders: () => SyntheticData<typeof schema>): SyntheticConfig<typeof schema> {
  const s = o.scale;
  const count = o.mode === "mega" ? 1 : (o.tenants ?? 16);
  // At least one row per tenant, so every tenant has customers and products to reference.
  const rows = (full: number, scale: number) => Math.max(count, Math.round(full * scale));
  const tenants = o.mode === "mega" ? { count: 1, shard: "org", key: "mega" } : { count, shard: "org", key: "t{i:2}" };
  return {
    seed: o.seed ?? DEFAULT_SEED,
    tenants,
    ids: { end: o.idsEnd },
    tables: {
      customers: {
        rows: rows(FULL.customers, s),
        fields: {
          name: { min: 6, max: 28 },
          segment: { weights: { smb: 70, mid: 25, enterprise: 5 } },
          creditLimit: { min: 1_000, max: 100_000, int: true },
        },
      },
      products: {
        rows: rows(FULL.products, s),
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
        rows: rows(FULL.orders, s),
        fields: {
          customerId: { ref: { zipf: 1.1, scatter: true } },
          board: { values: range(BOARDS, boardName) },
          total: { min: 50, max: 20_000 },
          lineCount: { min: LINES.min, max: LINES.max, int: true },
          placedAt: { time: true },
          note: { presence: 0.1, min: 10, max: 120 },
        },
        overrides: {
          // Invoice i bills order i (below), so the first `count("invoices")` orders are the invoiced ones: 70 / 10
          // invoiced / shipped among them, 5 / 10 / 5 open / reserved / cancelled among the rest (the issue's mix).
          status: (ctx) => {
            const r = ctx.random();
            if (ctx.row < ctx.count("invoices")) return r < 70 / 80 ? "invoiced" : "shipped";
            return r < 0.25 ? "open" : r < 0.75 ? "reserved" : "cancelled";
          },
        },
      },
      orderLines: {
        children: { of: "orders", field: "orderId", count: LINES },
        fields: { productId: { ref: { zipf: 1, scatter: true } }, qty: { min: 1, max: 20, int: true }, unitPrice: { min: 1, max: 500 } },
        overrides: { amount: (ctx) => Math.round((ctx.doc.qty as number) * (ctx.doc.unitPrice as number) * 100) / 100 },
      },
      invoices: {
        rows: rows(FULL.invoices, s),
        fields: {
          // Invoice i bills order i: 4 in 5 orders are invoiced, each once.
          orderId: { ref: "sequential" },
          status: { weights: { draft: 5, posted: 30, paid: 60, void: 5 } },
          amount: { min: 50, max: 20_000 },
          issuedAt: { time: true },
          dueAt: { time: true },
        },
        overrides: { customerId: (ctx) => orders().doc("orders", ctx.tenant.index, ctx.row % ctx.count("orders")).customerId },
      },
      stockMovements: {
        rows: rows(FULL.stockMovements, s),
        fields: {
          productId: { ref: { zipf: 1, scatter: true } },
          orderId: { presence: 0.6 },
          kind: { weights: { receipt: 20, reserve: 40, release: 5, ship: 30, adjust: 5 } },
          qty: { min: -50, max: 50, int: true },
          at: { time: true },
        },
      },
      audit: {
        rows: rows(FULL.audit, s),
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

/** The data set: the generator over the shape (invoices read their order from the same instance). */
export function megatenantData(o: ShapeOptions): { data: SyntheticData<typeof schema>; config: SyntheticConfig<typeof schema> } {
  let data: SyntheticData<typeof schema> | undefined;
  const config = megatenantShape(o, () => data!);
  data = synthetic(schema, config);
  return { data, config };
}

/** The start of the UTC day of `ms`: the default ids window end (stable within a day, inside the engine's window). */
export const idsEndFor = (ms: number) => Math.floor(ms / 86_400_000) * 86_400_000;
