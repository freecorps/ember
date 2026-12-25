import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, expectTypeOf, it } from "vitest";
import { checkImportDoc, defineSchema, defineShard, defineTable, idMicros, internalMutationGeneric as internalMutation, queryGeneric as query, unsafeRef, v, type SchemaManifest } from "@freecorps/ember-server";
import { decodeJson, encodeJson, validate, type GenericId, type GenericValidator, type Shape } from "@freecorps/ember-values";
import { emberExportZip, loaderBatches, synthetic, SyntheticConfigError, type FieldSpec, type SyntheticConfig, type SyntheticContext, type SyntheticRow, type TableName } from "../src/synthetic.ts";
import { permute, Rng } from "../src/synthetic-random.ts";
import { crc32 } from "../src/synthetic-zip.ts";
import { emberTest } from "../src/index.ts";
import { GOLDEN, goldenDigest } from "./golden.ts";

const org = () => v.string();
const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    customers: defineTable({
      orgId: org(),
      name: v.string().min(3).max(40),
      email: v.string().email(),
      tier: v.union(v.literal("free"), v.literal("pro"), v.literal("enterprise")),
      note: v.optional(v.string()),
      score: v.number().int().min(0).max(100),
    })
      .shard("org", "orgId")
      .index("by_tier", ["tier"]),
    products: defineTable({
      orgId: org(),
      sku: v.string(),
      price: v.number(),
      tags: v.array(v.string()),
      active: v.boolean(),
      meta: v.object({ weight: v.number(), dims: v.optional(v.array(v.number())) }),
    }).shard("org", "orgId"),
    orders: defineTable({
      orgId: org(),
      customerId: v.id("customers"),
      status: v.union(v.literal("open"), v.literal("paid"), v.literal("void")),
      placedAt: v.number(),
      total: v.number(),
      replaces: v.optional(v.id("orders")),
      seq: v.int64(),
    })
      .shard("org", "orgId")
      .index("by_customer", ["customerId"]),
    lines: defineTable({
      orgId: org(),
      orderId: v.id("orders"),
      productId: v.id("products"),
      qty: v.number().int().min(1).max(10),
      attrs: v.record(v.string()),
      blob: v.optional(v.bytes()),
    })
      .shard("org", "orgId")
      .index("by_order", ["orderId"]),
    // Not generated: optional references to it are left out.
    notes: defineTable({ orgId: org(), customerId: v.id("customers"), body: v.string() }).shard("org", "orgId"),
  },
});
const manifest: SchemaManifest = schema.manifest;

const config = (over: Partial<SyntheticConfig<typeof schema>> = {}): SyntheticConfig<typeof schema> => ({
  seed: 42,
  tenants: { count: 3, shard: "org", key: "acme-{i:2}", sizes: { weights: [5, 3, 2] } },
  tables: {
    customers: { rows: { total: 300 }, fields: { tier: { weights: { free: 6, pro: 3, enterprise: 1 } }, note: { presence: 0.25 } } },
    products: { rows: { total: 60 }, fields: { tags: { min: 1, max: 4 }, "tags[]": { values: ["a", "b", "c"] }, "meta.dims": { presence: 1 }, "meta.dims[]": { min: 1, max: 9, int: true } } },
    orders: {
      rows: { total: 1_000 },
      fields: { customerId: { ref: { zipf: 1.2 } }, status: { weights: [1, 3, 0] }, placedAt: { time: true }, total: { min: 10, max: 5_000 }, replaces: { presence: 0.1 } },
    },
    lines: { children: { of: "orders", field: "orderId", count: { min: 1, max: 15 } }, fields: { productId: { ref: "sequential" }, attrs: { max: 2 } } },
  },
  ...over,
});

const all = <R,>(rows: Iterable<R>): R[] => [...rows];
const text = (rows: Iterable<SyntheticRow<typeof schema>>) => all(rows).map((r) => encodeJson(r)).join("\n");
const prefixes = new Map(Object.entries(manifest.tables).map(([t, m]) => [m.idPrefix, t]));
const tableOfId = (id: string) => prefixes.get(id.slice(0, id.lastIndexOf("_")));

/** Every id value in `value` with the table its shape names (`tableOf` tells union members `v.id(a) | v.id(b)` apart). */
function refsIn(shape: Shape, value: unknown, out: Array<[string, string]>, tableOf: (id: string) => string | undefined): void {
  if (value === undefined) return;
  if (shape.kind === "id") out.push([shape.table, value as string]);
  else if (shape.kind === "object") for (const [k, f] of Object.entries(shape.fields)) refsIn(f.shape, (value as Record<string, unknown>)[k], out, tableOf);
  else if (shape.kind === "array") for (const x of value as unknown[]) refsIn(shape.item, x, out, tableOf);
  else if (shape.kind === "record") for (const x of Object.values(value as Record<string, unknown>)) refsIn(shape.value, x, out, tableOf);
  else if (shape.kind === "union") for (const m of shape.members) if (validate(m, value, { tableOfId: tableOf }).ok) return refsIn(m, value, out, tableOf);
}

describe("synthetic: determinism", () => {
  it("the same seed gives byte-identical output; another seed differs", () => {
    const a = text(synthetic(schema, config()).rows());
    expect(text(synthetic(schema, config()).rows())).toBe(a);
    // The manifest alone gives the same documents.
    expect(text(synthetic(manifest, config() as SyntheticConfig).rows() as Iterable<SyntheticRow<typeof schema>>)).toBe(a);
    const b = text(synthetic(schema, config({ seed: 43 })).rows());
    expect(b).not.toBe(a);
    const stringSeed = text(synthetic(schema, config({ seed: "42" })).rows());
    expect(stringSeed).not.toBe(a);
  });

  it("a field's config changes that field only (one stream per field)", () => {
    const base = all(synthetic(schema, config()).rows({ tables: ["customers"] }));
    const c = config();
    const other = all(
      synthetic(schema, { ...c, tables: { ...c.tables, customers: { ...c.tables.customers!, fields: { ...c.tables.customers!.fields, score: { min: 50, max: 60 } } } } }).rows({ tables: ["customers"] }),
    );
    expect(other.map((r) => ({ ...r.doc, score: 0 }))).toEqual(base.map((r) => ({ ...r.doc, score: 0 })));
    expect(other.every((r) => (r.doc.score as number) >= 50 && (r.doc.score as number) <= 60)).toBe(true);
  });

  it("subsets, resumed runs and random access equal the matching slice of a full run", () => {
    const data = synthetic(schema, config());
    const full = all(data.rows());
    const slice = full.filter((r) => r.table === "lines" && r.tenant === 1 && r.row >= 100 && r.row < 250);
    expect(all(synthetic(schema, config()).rows({ tables: ["lines"], tenants: [1], start: 100, end: 250 }))).toEqual(slice);
    // Resume after any row: the rest of the full run.
    for (const at of [0, 777, full.length - 2]) {
      const p = full[at]!;
      expect(all(synthetic(schema, config()).rows({ after: { table: p.table, tenant: p.tenant, row: p.row } }))).toEqual(full.slice(at + 1));
    }
    // Random access, on a fresh instance (no cache warmed by iteration).
    const fresh = synthetic(schema, config());
    for (const r of [full[5]!, full[600]!, ...full.filter((x) => x.table === "lines").slice(-3)]) expect(fresh.doc(r.table, r.tenant, r.row)).toEqual(r.doc);
    // Parallel loaders: disjoint ranges cover the full run.
    const parts = [0, 1, 2].flatMap((k) => all(synthetic(schema, config()).rows({ start: k * 200, end: (k + 1) * 200 })));
    const capped = full.filter((r) => r.row < 600);
    expect(new Set(parts.map((r) => r.doc._id))).toEqual(new Set(capped.map((r) => r.doc._id)));
  });
});

describe("synthetic: documents", () => {
  const data = synthetic(schema, config());
  const full = all(data.rows());

  it("every document passes the schema's validators; counts match the config", () => {
    for (const r of full) {
      const { _id, _creationTime, ...fields } = r.doc;
      expect(tableOfId(_id)).toBe(r.table);
      const res = validate(manifest.tables[r.table]!.document, fields, { tableOfId });
      if (!res.ok) throw new Error(`${r.table} ${_id}: ${res.path}: ${res.message}`);
    }
    expect(data.count("customers")).toBe(300);
    expect(data.count("products")).toBe(60);
    expect(data.count("orders")).toBe(1_000);
    expect(full.filter((r) => r.table === "lines").length).toBe(data.count("lines"));
    expect(data.total()).toBe(full.length);
    // Tenant sizes split 5:3:2.
    expect([0, 1, 2].map((i) => data.count("orders", i))).toEqual([500, 300, 200]);
    expect(data.tenants.map((t) => t.shard)).toEqual(["org:acme-00", "org:acme-01", "org:acme-02"]);
    expect(full.every((r) => r.doc.orgId === data.tenants[r.tenant]!.key && r.shard === data.tenants[r.tenant]!.shard)).toBe(true);
    // An optional reference to a table that is not generated is left out; tables not configured are not generated.
    expect(full.some((r) => r.table === "notes")).toBe(false);
  });

  it("parents come before children and every reference resolves in the same shard", () => {
    expect(data.tables).toEqual(["customers", "products", "orders", "lines"]);
    const seen = new Map<string, Set<string>>();
    const forward: Array<[string, string, string]> = [];
    for (const r of full) {
      const refs: Array<[string, string]> = [];
      refsIn(manifest.tables[r.table]!.document, r.doc, refs, tableOfId);
      for (const [table, id] of refs) {
        if (table === r.table) forward.push([r.shard, table, id]);
        else expect(seen.get(`${r.shard}/${table}`)?.has(id), `${r.table}.${table} ${id}`).toBe(true);
      }
      const k = `${r.shard}/${r.table}`;
      if (!seen.has(k)) seen.set(k, new Set());
      seen.get(k)!.add(r.doc._id);
    }
    expect(forward.length).toBeGreaterThan(0);
    for (const [shard, table, id] of forward) expect(seen.get(`${shard}/${table}`)!.has(id)).toBe(true);
  });

  it("ids: Ember's format, one µs per (shard, table), carrying _creationTime, inside the ids window, children after their parent", () => {
    const end = Date.UTC(2026, 0, 1) * 1000;
    const byKey = new Map<string, Set<number>>();
    const ordersById = new Map(full.filter((r) => r.table === "orders").map((r) => [r.doc._id, r.doc]));
    for (const r of full) {
      const us = idMicros(r.doc._id)!;
      expect(us).toBe(r.doc._creationTime * 1000);
      expect(us).toBeGreaterThanOrEqual(end - 7 * 86_400_000_000);
      expect(us).toBeLessThan(end);
      const k = `${r.shard}/${r.table}`;
      if (!byKey.has(k)) byKey.set(k, new Set());
      expect(byKey.get(k)!.has(us)).toBe(false);
      byKey.get(k)!.add(us);
      if (r.table === "lines") expect(r.doc._creationTime).toBeGreaterThan(ordersById.get(r.doc.orderId)!._creationTime);
    }
    // Ascending within each (table, tenant): appends to a compact table's B-tree.
    for (const t of data.tables) for (const i of [0, 1, 2]) {
      const ts = full.filter((r) => r.table === t && r.tenant === i).map((r) => r.doc._creationTime);
      expect(ts).toEqual([...ts].sort((a, b) => a - b));
    }
  });

  it("distributions hold within tolerance", () => {
    const big = synthetic(schema, config({ tenants: { count: 1, shard: "org" }, tables: { ...config().tables, customers: { ...config().tables.customers!, rows: 20_000 }, orders: { ...config().tables.orders!, rows: 20_000 } } }));
    const customers = all(big.rows({ tables: ["customers"] })).map((r) => r.doc);
    // Shares of each value of a field, in one pass.
    const shares = (docs: Array<Record<string, unknown>>, field: string) => {
      const m = new Map<unknown, number>();
      for (const d of docs) m.set(d[field], (m.get(d[field]) ?? 0) + 1);
      return (x: unknown) => (m.get(x) ?? 0) / docs.length;
    };
    const tier = shares(customers, "tier");
    expect(tier("free")).toBeCloseTo(0.6, 1);
    expect(tier("pro")).toBeCloseTo(0.3, 1);
    expect(tier("enterprise")).toBeCloseTo(0.1, 1);
    expect(Math.abs(customers.filter((c) => c.note !== undefined).length / customers.length - 0.25)).toBeLessThan(0.02);
    const orders = all(big.rows({ tables: ["orders"] })).map((r) => r.doc);
    // weights [1, 3, 0]: "void" never.
    expect(shares(orders, "status")("paid")).toBeCloseTo(0.75, 1);
    expect(orders.some((o) => o.status === "void")).toBe(false);
    // Zipf(1.2) over 20,000 customers: the hottest gets 1 / H(n, 1.2) of the references.
    const h = Array.from({ length: 20_000 }, (_, i) => 1 / Math.pow(i + 1, 1.2)).reduce((a, b) => a + b, 0);
    const hottest = big.id("customers", 0, 0);
    const customer = shares(orders, "customerId");
    expect(Math.abs(customer(hottest) - 1 / h)).toBeLessThan(0.01);
    expect(customer(big.id("customers", 0, 1))).toBeLessThan(customer(hottest));
    // Numbers and times in range.
    expect(orders.every((o) => (o.total as number) >= 10 && (o.total as number) <= 5_000)).toBe(true);
    expect(orders.every((o) => (o.placedAt as number) >= Date.UTC(2026, 0, 1) - 7 * 86_400_000 && (o.placedAt as number) <= Date.UTC(2026, 0, 1))).toBe(true);
    // Children per parent uniform in [1, 15]: mean 8; sequential references round-robin.
    // The count comes from the per-parent counts; the first rows show the round-robin (no need to build all ~160k).
    expect(Math.abs(big.count("lines") / 20_000 - 8)).toBeLessThan(0.1);
    const lines = all(big.rows({ tables: ["lines"], end: 50 }));
    expect(lines).toHaveLength(50);
    expect(lines.map((r) => r.doc.productId)).toEqual(lines.map((r) => big.id("products", 0, r.row % big.count("products", 0))));
    // Tenant sizes: Zipf over tenants.
    const z = synthetic(schema, config({ tenants: { count: 4, shard: "org", sizes: { zipf: 1 } } }));
    expect([0, 1, 2, 3].map((i) => z.count("orders", i))).toEqual([480, 240, 160, 120]);
  });

  it("overrides compute fields from the context, typed by the schema", () => {
    const c = config();
    const data = synthetic(schema, {
      ...c,
      tables: {
        ...c.tables,
        orders: {
          ...c.tables.orders!,
          overrides: {
            total: (ctx) => ctx.int(1, 9) * 100,
            status: (ctx) => (ctx.row % 2 ? "paid" : "open"),
          },
        },
        lines: { ...c.tables.lines!, overrides: { qty: (ctx) => ctx.parent!.child + 1 > 10 ? 10 : ctx.parent!.child + 1 } },
      },
    });
    const rows = all(data.rows({ tables: ["orders", "lines"], tenants: [0] }));
    const orders = rows.filter((r) => r.table === "orders");
    expect(orders.every((r) => (r.doc.total as number) % 100 === 0 && r.doc.status === (r.row % 2 ? "paid" : "open"))).toBe(true);
    // Schema order is kept, whatever order the overrides ran in.
    expect(Object.keys(orders[0]!.doc).slice(0, 6)).toEqual(["_id", "_creationTime", "orgId", "customerId", "status", "placedAt"]);
    const firstLines = rows.flatMap((r) => (r.table === "lines" && r.doc.orderId === orders[0]!.doc._id ? [r.doc] : []));
    expect(firstLines.map((d) => d.qty)).toEqual(firstLines.map((_, i) => Math.min(10, i + 1)));
    type OrderOverrides = NonNullable<NonNullable<SyntheticConfig<typeof schema>["tables"]["orders"]>["overrides"]>;
    expectTypeOf<ReturnType<NonNullable<OrderOverrides["status"]>>>().toEqualTypeOf<"open" | "paid" | "void">();
    // @ts-expect-error: not a table of the schema
    const bad: SyntheticConfig<typeof schema>["tables"] = { nope: { rows: 1 } };
    void bad;
  });
});

describe("synthetic: config errors name the table and field", () => {
  const c = config();
  const cases: Array<[string, SyntheticConfig, RegExp]> = [
    ["unknown table", { ...c, tables: { ...c.tables, nope: { rows: 1 } } } as SyntheticConfig, /tables\.nope: no such table/],
    ["unknown field", { ...c, tables: { ...c.tables, orders: { rows: 1, fields: { totl: { min: 1 } } } } } as SyntheticConfig, /tables\.orders\.fields\["totl"\]: no such field in orders/],
    ["unknown nested field", { ...c, tables: { ...c.tables, products: { rows: 1, fields: { "meta.height": {} } } } } as SyntheticConfig, /tables\.products\.fields\["meta\.height"\]/],
    ["bad union weight", { ...c, tables: { ...c.tables, customers: { rows: 1, fields: { tier: { weights: { gold: 1 } } } } } } as SyntheticConfig, /tables\.customers\.fields\["tier"\]\.weights: "gold" is not a member/],
    ["required ref to a table not generated", { ...c, tables: { orders: { rows: 1 } } } as SyntheticConfig, /tables\.orders\.fields\["customerId"\]: references customers, which is not generated/],
    ["children field", { ...c, tables: { ...c.tables, lines: { children: { of: "orders", field: "productId", count: 2 } } } } as SyntheticConfig, /tables\.lines\.children\.field: "productId" is not a v\.id\("orders"\)/],
    ["rows and children", { ...c, tables: { ...c.tables, lines: { rows: 2, children: { of: "orders", field: "orderId", count: 2 } } } } as SyntheticConfig, /tables\.lines: give either rows or children/],
    ["span too small", { ...c, ids: { spanMs: 1 }, tables: { customers: { rows: 5_000 } } } as SyntheticConfig, /tables\.customers\.rows: .* raise ids\.spanMs/],
    ["unknown shard", { ...c, tenants: { count: 1, shard: "team" } } as SyntheticConfig, /tenants\.shard: "team" is not a shard/],
    ["bad range", { ...c, tables: { ...c.tables, customers: { rows: 1, fields: { name: { min: 9, max: 2 } } } } } as SyntheticConfig, /tables\.customers\.fields\["name"\]: expected integers 0 <= min <= max/],
  ];
  for (const [name, cfg, re] of cases) {
    it(name, () => {
      expect(() => synthetic(schema, cfg as SyntheticConfig<typeof schema>)).toThrow(SyntheticConfigError);
      expect(() => synthetic(schema, cfg as SyntheticConfig<typeof schema>)).toThrow(re);
    });
  }

  it("spec bounds outside the validator's own bounds are refused", () => {
    const s = defineSchema({ tables: { a: defineTable({ n: v.number().max(5), name: v.string().max(4), xs: v.array(v.number()).max(2) }) } });
    const cfg = (fields: Record<string, object>) => ({ seed: 1, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 1, fields } } });
    expect(() => synthetic(s, cfg({ n: { min: 10 } }))).toThrow(/tables\.a\.fields\["n"\]: max 10 is above the validator's maximum 5/);
    expect(() => synthetic(s, cfg({ n: { max: 9 } }))).toThrow(/tables\.a\.fields\["n"\]: max 9 is above the validator's maximum 5/);
    expect(() => synthetic(s, cfg({ name: { min: 2, max: 8 } }))).toThrow(/tables\.a\.fields\["name"\]: max 8 is above the validator's maximum 4/);
    expect(() => synthetic(s, cfg({ xs: { max: 3 } }))).toThrow(/tables\.a\.fields\["xs"\]: max 3 is above the validator's maximum 2/);
    const ok = synthetic(s, { ...cfg({}), tables: { a: { rows: 200 } } });
    for (const r of ok.rows()) expect(validate(s.manifest.tables.a!.document, { n: r.doc.n, name: r.doc.name, xs: r.doc.xs }).ok).toBe(true);
  });

  it("int64 ranges wider than 2^53 stay in bounds and spread over the range", () => {
    const s = defineSchema({ tables: { a: defineTable({ big: v.int64() }) } });
    const max = 10n ** 18n;
    const data = synthetic(s, { seed: 3, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 2_000, fields: { big: { min: 0n, max } } } } });
    const xs = [...data.rows()].map((r) => r.doc.big as bigint);
    expect(xs.every((x) => typeof x === "bigint" && x >= 0n && x <= max)).toBe(true);
    // Uniform: about half above the midpoint, and values well past 2^53.
    const above = xs.filter((x) => x > max / 2n).length / xs.length;
    expect(Math.abs(above - 0.5)).toBeLessThan(0.05);
    expect(xs.filter((x) => x > 2n ** 55n).length).toBeGreaterThan(1_900);
    expect(() => synthetic(s, { seed: 3, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 1, fields: { big: { max: 2n ** 63n } } } } })).toThrow(/int64 bounds must be within/);
  });

  it("patterns and files need values or an override", () => {
    const s = defineSchema({
      tables: {
        a: defineTable({ code: v.string().regex(/^[A-Z]{3}$/), file: v.optional(v.file()) }),
      },
    });
    expect(() => synthetic(s, { seed: 1, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 1 } } })).toThrow(/tables\.a\.fields\["code"\]: has a pattern/);
    expect(() => synthetic(s, { seed: 1, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 1, fields: { code: { values: ["ABC"] }, file: { presence: 1 } } } } })).toThrow(/tables\.a\.fields\["file"\]: a v\.file\(\) needs stored files/);
    const ok = synthetic(s, { seed: 1, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 3, fields: { code: { values: ["ABC", "XYZ"] } } } } });
    expect(all(ok.rows()).every((r) => ["ABC", "XYZ"].includes(r.doc.code as string) && validate(s.manifest.tables.a!.document, { code: r.doc.code, ...(r.doc.file ? { file: r.doc.file } : {}) }).ok)).toBe(true);
  });
});

describe("synthetic: sinks", () => {
  it("loader batches load through a mutation with their ids, into the real engine (compact storage)", async () => {
    const load = internalMutation({
      args: { table: v.string(), docs: v.array(v.any()) },
      handler: (ctx, { table, docs }) => {
        for (const d of docs as Array<{ _id: string } & Record<string, unknown>>) {
          const { _id, ...fields } = d;
          ctx.db.insert(unsafeTable(table), fields, { id: _id as never });
        }
        return docs.length;
      },
    });
    const counts = query({ handler: (ctx) => Object.fromEntries(["customers", "products", "orders", "lines"].map((t) => [t, ctx.db.query(unsafeTable(t)).collect().length])) });
    const byId = query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.db.get(id as never) });
    await using t = emberTest({ schema, modules: { load: { load, counts, byId } } });
    const c = config();
    // The engine takes ids within [now - 30 days, now + 60 s]: the ids window ends at the harness's clock.
    const data = synthetic(schema, { ...c, ids: { end: t.now() }, tables: { ...c.tables, orders: { ...c.tables.orders!, rows: { total: 200 } } } });
    let batches = 0;
    for (const b of loaderBatches(data.rows(), { maxDocs: 100 })) {
      expect(b.docs.length).toBeLessThanOrEqual(100);
      expect(await t.mutation(unsafeRef<"mutation">("load:load"), { table: b.table, docs: b.docs }, { shard: b.shard })).toBe(b.docs.length);
      batches++;
    }
    expect(batches).toBeGreaterThan(4);
    for (const tenant of data.tenants) {
      const got = await t.query(unsafeRef<"query">("load:counts"), {}, { shard: tenant.shard });
      expect(got).toEqual(Object.fromEntries(data.tables.map((x) => [x, data.count(x, tenant.index)])));
    }
    const line = data.doc("lines", 2, 7);
    expect(await t.query(unsafeRef<"query">("load:byId"), { id: line._id }, { shard: data.tenants[2]!.shard })).toEqual(line);
  });

  it("a v.blob() gets text, as a mutation takes it, of the sizes the config names", () => {
    const pages = defineSchema({ unfinishedBlobs: true, shards: { org: defineShard({ key: v.string() }) }, tables: { pages: defineTable({ orgId: org(), html: v.blob(), more: v.optional(v.array(v.blob())) }).shard("org", "orgId") } });
    const data = synthetic(pages, { ...config(), tables: { pages: { rows: { total: 20 }, fields: { html: { min: 30, max: 40 } } } } } as never);
    const rows = [...data.rows()].map((r) => r.doc as { html: unknown });
    expect(rows.length).toBeGreaterThan(0);
    for (const { html } of rows) expect(html).toSatisfy((x: unknown) => typeof x === "string" && x.length >= 30 && x.length <= 40);
  });

  it("emberExportZip writes the ember export format: every line is a document the import accepts", () => {
    const data = synthetic(schema, config());
    const chunks = [...emberExportZip(data.rows(), { chunkBytes: 4096 })];
    const again = [...emberExportZip(synthetic(schema, config()).rows())];
    const zip = concat(chunks);
    expect(Buffer.from(concat(again)).equals(Buffer.from(zip))).toBe(true);
    const entries = readZip(zip);
    const manifestEntry = JSON.parse(new TextDecoder().decode(entries.get("ember-export.json")!));
    expect(manifestEntry).toMatchObject({ format: "ember-export", version: 1, project: "synthetic", createdAt: 0 });
    expect(manifestEntry.shards.map((s: { name: string }) => s.name)).toEqual(data.tenants.map((t) => t.shard));
    let n = 0;
    for (const s of manifestEntry.shards as Array<{ name: string; tables: Record<string, number> }>) {
      const dir = Buffer.from(s.name, "utf8").toString("base64url");
      for (const [table, count] of Object.entries(s.tables)) {
        const lines = new TextDecoder().decode(entries.get(`shards/${dir}/${table}/documents.jsonl`)!).split("\n").filter(Boolean);
        expect(lines.length).toBe(count);
        expect(count).toBe(data.count(unsafeTable(table), data.tenants.find((t) => t.shard === s.name)!.index));
        for (const l of lines) {
          const doc = checkImportDoc(table, manifest.tables[table]!, decodeJson(l), { tableOfId, documentSize: 2 << 20 });
          if (typeof doc === "string") throw new Error(`${table}: ${doc}`);
          n++;
        }
      }
    }
    expect(n).toBe(data.total());
    expect(() => [...emberExportZip([...data.rows({ tables: ["customers"], tenants: [0], end: 2 }), ...data.rows({ tables: ["customers"], tenants: [1], end: 1 }), ...data.rows({ tables: ["customers"], tenants: [0], start: 2, end: 3 })])]).toThrow(/not contiguous/);
  });
});

describe("synthetic: portability", () => {
  it("the entry point imports no Node or Cloudflare module (it runs in a Worker)", () => {
    const dir = new URL("../src/", import.meta.url);
    const files = readdirSync(dir).filter((f) => f.startsWith("synthetic"));
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) {
      const src = readFileSync(new URL(f, dir), "utf8");
      for (const [, spec] of src.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
        expect(["@freecorps/ember-values", "@freecorps/ember-server"].includes(spec!) || /^\.\/synthetic[\w-]*\.ts$/.test(spec!), `${f} imports ${spec}`).toBe(true);
      }
      expect(src).not.toMatch(/\b(?:Buffer|process|require)\b/);
    }
  });
});

describe("synthetic: shard keys and fields", () => {
  it("a nested shard field gets the tenant key; every key is checked against the shard key validator", () => {
    const key = () => v.string().regex(/^acme-\d+$/);
    const s = defineSchema({
      shards: { org: defineShard({ key: key() }) },
      tables: { items: defineTable({ owner: v.object({ org: key(), name: v.string() }), n: v.number() }).shard("org", "owner.org") },
    });
    const data = synthetic(s, { seed: 1, tenants: { count: 2, shard: "org", key: "acme-{i}" }, tables: { items: { rows: 10 } } });
    const rows = all(data.rows({ check: true }));
    expect(rows).toHaveLength(10);
    for (const r of rows) expect(r.doc.owner.org).toBe(data.tenants[r.tenant]!.key);
    expect(() => synthetic(s, { seed: 1, tenants: { count: 2, shard: "org", key: "x{i}" }, tables: { items: { rows: 10 } } })).toThrow(/tenants\.key: tenant 0's key "x0" does not match shard org's key validator/);
    // The shard field takes no spec and no override (the generator fills it).
    expect(() => synthetic(s, { seed: 1, tenants: { count: 1, shard: "org", key: "acme-{i}" }, tables: { items: { rows: 1, fields: { "owner.org": { values: ["acme-9"] } } } } })).toThrow(/fields\["owner\.org"\]: the shard field holds the tenant key/);
    expect(() => synthetic(s, { seed: 1, tenants: { count: 1, shard: "org", key: "acme-{i}" }, tables: { items: { rows: 1, overrides: { owner: () => ({ org: "acme-9", name: "x" }) } } } })).toThrow(/overrides\.owner: holds the shard field/);
  });

  it("an object holding the shard field takes no spec (its values would replace the tenant key)", () => {
    const key = () => v.string().regex(/^org-\d+$/);
    const s = defineSchema({
      shards: { org: defineShard({ key: key() }) },
      tables: { items: defineTable({ meta: v.object({ org: key(), region: v.string() }), n: v.number() }).shard("org", "meta.org") },
    });
    const cfg = (fields: Record<string, FieldSpec>) => ({ seed: 1, tenants: { count: 2, shard: "org", key: "org-{i}" }, tables: { items: { rows: 4, fields } } });
    expect(() => synthetic(s, cfg({ meta: { values: [{ org: "org-9", region: "eu" }] } }))).toThrow(/fields\["meta"\]: holds the shard field meta\.org, which the generator fills with the tenant key: it takes no spec/);
    // Its other fields take specs by path, and the key lands in every row.
    const data = synthetic(s, cfg({ "meta.region": { values: ["eu"] } }));
    for (const r of data.rows({ check: true })) expect(r.doc.meta).toEqual({ org: data.tenants[r.tenant]!.key, region: "eu" });
  });

  it("typed shard keys: v.id (the default key), uuid and min length", () => {
    const s = defineSchema({
      shards: { team: defineShard({ key: v.id("teams") }), u: defineShard({ key: v.string().uuid() }), m: defineShard({ key: v.string().min(6) }) },
      tables: {
        teams: defineTable({ teamId: v.id("teams"), name: v.string() }).shard("team", "teamId"),
        docs: defineTable({ owner: v.string().uuid(), n: v.number() }).shard("u", "owner"),
        notes: defineTable({ owner: v.string().min(6), n: v.number() }).shard("m", "owner"),
      },
    });
    const teams = synthetic(s, { seed: 2, tenants: { count: 3, shard: "team" }, tables: { teams: { rows: 3 } } });
    for (const r of teams.rows({ tables: ["teams"], check: true })) expect(r.doc.teamId).toBe(r.doc._id);
    expect(() => synthetic(s, { seed: 2, tenants: { count: 1, shard: "team", key: "t{i}" }, tables: { teams: { rows: 1 } } })).toThrow(/tenants\.key: tenant 0's key "t0" does not match shard team's key validator/);
    const uuidKey = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    expect(all(synthetic(s, { seed: 2, tenants: { count: 2, shard: "u", key: uuidKey }, tables: { docs: { rows: 4 } } }).rows({ check: true }))).toHaveLength(4);
    expect(() => synthetic(s, { seed: 2, tenants: { count: 1, shard: "u" }, tables: { docs: { rows: 1 } } })).toThrow(/tenants\.key: tenant 0's key "t0" does not match shard u's key validator: Expected a UUID/);
    expect(all(synthetic(s, { seed: 2, tenants: { count: 2, shard: "m", key: "tenant-{i}" }, tables: { notes: { rows: 4 } } }).rows({ check: true }))).toHaveLength(4);
    expect(() => synthetic(s, { seed: 2, tenants: { count: 1, shard: "m" }, tables: { notes: { rows: 1 } } })).toThrow(/does not match shard m's key validator/);
  });

  it("the children field takes no spec and no override", () => {
    const c = config();
    expect(() => synthetic(schema, { ...c, tables: { ...c.tables, lines: { ...c.tables.lines!, fields: { orderId: { ref: "sequential" } } } } })).toThrow(/fields\["orderId"\]: the children field holds the parent orders row's id/);
    expect(() => synthetic(schema, { ...c, tables: { ...c.tables, lines: { ...c.tables.lines!, overrides: { orderId: (ctx) => ctx.ref("orders", 0) } } } })).toThrow(/overrides\.orderId: is the children field/);
    expect(() => synthetic(schema, { ...c, tables: { ...c.tables, lines: { ...c.tables.lines!, overrides: { orgId: () => "x" } } } })).toThrow(/overrides\.orgId: is the shard field/);
  });
});

describe("synthetic: config checks", () => {
  const c = config();
  const s1 = defineSchema({ tables: { a: defineTable({ n: v.number() }) } });
  const one = { seed: 1, tenants: { count: 4, shard: "x" } };

  it("values are checked against the field's validator when the config is built", () => {
    const fields = (f: object) => ({ ...c, tables: { ...c.tables, customers: { rows: 3, fields: f } } }) as SyntheticConfig<typeof schema>;
    expect(() => synthetic(schema, fields({ score: { values: [1, "x"] } }))).toThrow(/tables\.customers\.fields\["score"\]\.values\[1\]: Expected number/);
    expect(() => synthetic(schema, fields({ score: { values: [101] } }))).toThrow(/fields\["score"\]\.values\[0\]: Expected at most 100/);
    expect(() => synthetic(schema, fields({ email: { values: ["nope"] } }))).toThrow(/fields\["email"\]\.values\[0\]: Expected an email address/);
    const product = synthetic(schema, config()).id("products", 0, 0);
    expect(() => synthetic(schema, { ...c, tables: { ...c.tables, orders: { rows: 3, fields: { customerId: { values: [product] } } } } } as SyntheticConfig<typeof schema>)).toThrow(/fields\["customerId"\]\.values\[0\]/);
    expect(() => synthetic(schema, { ...c, tables: { ...c.tables, products: { rows: 3, fields: { "meta.dims": { presence: 1 }, "meta.dims[]": { values: [1, "a"] } } } } } as SyntheticConfig<typeof schema>)).toThrow(/fields\["meta\.dims\[\]"\]\.values\[1\]/);
    // Ids in values make their table a dependency.
    const customer = synthetic(schema, config()).id("customers", 0, 0);
    const d = synthetic(schema, { ...c, tables: { orders: { rows: 3, fields: { customerId: { values: [customer] } } }, customers: { rows: 3 } } } as SyntheticConfig<typeof schema>);
    expect(d.tables).toEqual(["customers", "orders"]);
  });

  it("rows({ check: true }) and the sinks' check refuse what an override returns", () => {
    const data = synthetic(schema, { ...c, tables: { ...c.tables, customers: { ...c.tables.customers!, overrides: { score: (ctx) => (ctx.row === 7 ? 1000 : 1) } } } });
    expect(all(data.rows({ tables: ["customers"] })).length).toBe(300);
    expect(() => all(data.rows({ tables: ["customers"], check: true }))).toThrow(/tables\.customers: row 7 of tenant 0 does not pass the table's validator: .*score.*Expected at most 100/);
    expect(() => [...loaderBatches(data.rows({ tables: ["customers"] }), { check: data })]).toThrow(SyntheticConfigError);
    expect(() => [...emberExportZip(data.rows({ tables: ["customers"] }), { check: data })]).toThrow(/row 7 of tenant 0/);
    expect(() => [...loaderBatches(data.rows(), { check: {} as never })]).toThrow(/check must be the SyntheticData/);
  });

  it("a reference to a table with no rows in some tenant is refused when the config is built", () => {
    // customers 2 over 3 tenants: tenant 2 has none, but it has orders.
    expect(() => synthetic(schema, { seed: 1, tenants: { count: 3, shard: "org" }, tables: { customers: { rows: 2 }, orders: { rows: 30 } } })).toThrow(
      /tables\.orders\.fields\["customerId"\]: references customers, which has no rows in tenant 2 \(t2\)/,
    );
    const s = defineSchema({ tables: { a: defineTable({ x: v.optional(v.id("b")) }), b: defineTable({ n: v.number() }) } });
    const cfg = (presence: number) => ({ seed: 1, tenants: { count: 3, shard: "x" }, tables: { a: { rows: 30, fields: { x: { presence } } }, b: { rows: 2 } } });
    expect(all(synthetic(s, cfg(0)).rows({ check: true })).length).toBe(32);
    expect(() => synthetic(s, cfg(0.5))).toThrow(/fields\["x"\]: references b, which has no rows in tenant 2/);
  });

  it("rows: a number is a total; perTenant is exact; perTenant does not combine with sizes", () => {
    const per = (rows: SyntheticConfig<typeof s1>["tables"]["a"]) => synthetic(s1, { ...one, tables: { a: rows! } });
    expect([0, 1, 2, 3].map((i) => per({ rows: 10 }).count("a", i))).toEqual([3, 3, 2, 2]);
    expect(per({ rows: { total: 10 } }).count("a")).toBe(10);
    expect([0, 1, 2, 3].map((i) => per({ rows: { perTenant: 5 } }).count("a", i))).toEqual([5, 5, 5, 5]);
    expect(() => synthetic(s1, { seed: 1, tenants: { count: 4, shard: "x", sizes: { zipf: 1 } }, tables: { a: { rows: { perTenant: 5 } } } })).toThrow(/tables\.a\.rows: \{ perTenant \} is exact in every tenant and does not combine with tenants\.sizes/);
    expect(() => per({ rows: { total: 1, perTenant: 1 } as never })).toThrow(/tables\.a\.rows: expected a number, \{ total \} or \{ perTenant \}/);
    expect(() => per({ rows: 1.5 })).toThrow(/tables\.a\.rows: expected a non-negative integer/);
  });

  it("formats fit their length bounds or are refused; int: false and time respect the validator", () => {
    const at = Date.UTC(2027, 0, 1);
    const s = defineSchema({ tables: { a: defineTable({ e: v.string().email().max(15), u: v.string().url().min(40), id: v.string().uuid(), n: v.number().int(), t: v.number().min(at) }) } });
    const data = synthetic(s, { seed: 4, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 300, fields: { e: { min: 14 }, t: { time: { start: at, end: at + 1000 } } } } } });
    for (const r of data.rows({ check: true })) {
      expect(r.doc.e.length).toBeGreaterThanOrEqual(14);
      expect(r.doc.e.length).toBeLessThanOrEqual(15);
      expect(r.doc.u.length).toBeGreaterThanOrEqual(40);
    }
    const cfg = (fields: Record<string, FieldSpec>) => ({ seed: 4, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 1, fields } } });
    const tiny = defineSchema({ tables: { a: defineTable({ e: v.string().email().max(10) }) } });
    expect(() => synthetic(tiny, cfg({}))).toThrow(/fields\["e"\]: the generated emails .* cannot fit the length bounds \[0, 10\]/);
    const shortUuid = defineSchema({ tables: { a: defineTable({ id: v.string().uuid().max(30) }) } });
    expect(() => synthetic(shortUuid, cfg({}))).toThrow(/fields\["id"\]: a UUID has 36 characters/);
    expect(() => synthetic(s, cfg({ n: { int: false } }))).toThrow(/fields\["n"\]\.int: the validator is \.int\(\)/);
    expect(() => synthetic(s, cfg({ t: { time: true } }))).toThrow(/fields\["t"\]\.time: timestamps in .* fall outside the validator's bounds/);
    expect(() => synthetic(s, cfg({ t: { time: { start: at + 1000, end: at } } }))).toThrow(/fields\["t"\]\.time: expected true or \{ start, end \}/);
  });

  it("spec keys that do not apply to the field are refused", () => {
    const fields = (f: object) => ({ ...c, tables: { ...c.tables, customers: { rows: 3, fields: f } } }) as SyntheticConfig<typeof schema>;
    expect(() => synthetic(schema, fields({ note: { presense: 0.5 } }))).toThrow(/fields\["note"\]\.presense: not a field spec key/);
    expect(() => synthetic(schema, fields({ score: { probability: 0.5 } }))).toThrow(/fields\["score"\]\.probability: does not apply to a number field/);
    expect(() => synthetic(schema, fields({ name: { ref: "uniform" } }))).toThrow(/fields\["name"\]\.ref: does not apply to a string field/);
    expect(() => synthetic(schema, fields({ name: { values: ["abcd"], min: 3 } }))).toThrow(/fields\["name"\]\.min: does not apply to a field with values/);
    expect(() => synthetic(schema, fields({ note: { presence: 0, min: 3, int: true } }))).toThrow(/fields\["note"\]\.int: does not apply to a string field/);
    expect(() => synthetic(schema, { ...c, tables: { ...c.tables, customers: { rows: 1, field: {} } } } as never)).toThrow(/tables\.customers\.field: not a table option/);
    // A union takes its members' keys.
    const u = defineSchema({ tables: { a: defineTable({ x: v.union(v.number(), v.string()) }) } });
    const ok = synthetic(u, { seed: 1, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 50, fields: { x: { min: 2, max: 4, weights: [1, 1] } } } } });
    for (const r of ok.rows({ check: true })) expect(typeof r.doc.x === "number" ? r.doc.x : r.doc.x.length).toBeGreaterThanOrEqual(2);
  });

  it("presence is refused on required fields, items and values; a spec under a weight-0 union member says so", () => {
    const fields = (f: object) => ({ ...c, tables: { ...c.tables, customers: { rows: 3, fields: f } } }) as SyntheticConfig<typeof schema>;
    const pfields = (f: object) => ({ ...c, tables: { ...c.tables, products: { rows: 3, fields: f } } }) as SyntheticConfig<typeof schema>;
    expect(() => synthetic(schema, fields({ name: { presence: 0.5 } }))).toThrow(/fields\["name"\]\.presence: name is required \(not v\.optional\(\)\): presence applies only to optional fields/);
    expect(() => synthetic(schema, fields({ name: { presence: 0 } }))).toThrow(/fields\["name"\]\.presence: name is required/);
    expect(() => synthetic(schema, pfields({ "meta.weight": { presence: 1 } }))).toThrow(/fields\["meta\.weight"\]\.presence: meta\.weight is required/);
    expect(() => synthetic(schema, pfields({ "tags[]": { presence: 0.5 } }))).toThrow(/fields\["tags\[\]"\]\.presence: tags\[\] is required/);
    // Optional fields (nested too) still take it.
    expect(() => synthetic(schema, pfields({ "meta.dims": { presence: 0.3 } }))).not.toThrow();
    const u = defineSchema({
      tables: { a: defineTable({ kind: v.union(v.object({ type: v.literal("click"), x: v.number() }), v.object({ type: v.literal("view"), page: v.string(), refs: v.array(v.string()) })) }) },
    });
    const cfg = (f: Record<string, FieldSpec>) => ({ seed: 1, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 5, fields: f } } });
    expect(() => synthetic(u, cfg({ kind: { weights: [1, 0] }, "kind.page": { min: 3 } }))).toThrow(/fields\["kind\.page"\]: the union member is never generated \(weight 0\)/);
    expect(() => synthetic(u, cfg({ kind: { weights: [1, 0] }, "kind.refs[]": { min: 3 } }))).toThrow(/fields\["kind\.refs\[\]"\]: the union member is never generated \(weight 0\)/);
    // A path both members have is still read by the generated one; a path neither has is still "no such field".
    expect(all(synthetic(u, cfg({ kind: { weights: [1, 0] }, "kind.x": { min: 2, max: 2 } })).rows({ check: true })).every((r) => (r.doc.kind as { x: number }).x === 2)).toBe(true);
    expect(() => synthetic(u, cfg({ kind: { weights: [1, 0] }, "kind.nope": { min: 3 } }))).toThrow(/fields\["kind\.nope"\]: no such field in a/);
  });

  it("presence on a path optional in one union member and required in another is read by the optional one", () => {
    const u = defineSchema({
      tables: { a: defineTable({ kind: v.union(v.object({ type: v.literal("click"), x: v.number() }), v.object({ type: v.literal("view"), x: v.optional(v.number()) })) }) },
    });
    const cfg = (f: Record<string, FieldSpec>) => ({ seed: 3, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 400, fields: f } } });
    const rows = all(synthetic(u, cfg({ "kind.x": { presence: 0 } })).rows({ check: true })).map((r) => r.doc.kind as { type: string; x?: number });
    // The required member always has it; the optional one takes presence 0.
    expect(rows.filter((k) => k.type === "click").every((k) => typeof k.x === "number")).toBe(true);
    expect(rows.filter((k) => k.type === "view").every((k) => !("x" in k))).toBe(true);
    expect(rows.some((k) => k.type === "click") && rows.some((k) => k.type === "view")).toBe(true);
    // Only the member where it is required is generated: refused, as on a plain required field.
    expect(() => synthetic(u, cfg({ kind: { weights: [1, 0] }, "kind.x": { presence: 0.5 } }))).toThrow(/fields\["kind\.x"\]\.presence: kind\.x is required/);
    const both = defineSchema({
      tables: { a: defineTable({ kind: v.union(v.object({ type: v.literal("click"), x: v.number() }), v.object({ type: v.literal("view"), x: v.string() })) }) },
    });
    expect(() => synthetic(both, cfg({ "kind.x": { presence: 0.5 } }))).toThrow(/fields\["kind\.x"\]\.presence: kind\.x is required/);
  });

  it("dependsOn puts a table after the tables its overrides reference", () => {
    const s = defineSchema({ tables: { a: defineTable({ link: v.string() }), b: defineTable({ n: v.number() }) } });
    const cfg = (dependsOn?: readonly "b"[]): SyntheticConfig<typeof s> => ({
      seed: 1,
      tenants: { count: 1, shard: "x" },
      tables: { a: { rows: 3, ...(dependsOn ? { dependsOn } : {}), overrides: { link: (ctx) => ctx.ref("b", ctx.row) } }, b: { rows: 3 } },
    });
    expect(synthetic(s, cfg()).tables).toEqual(["a", "b"]);
    const data = synthetic(s, cfg(["b"]));
    expect(data.tables).toEqual(["b", "a"]);
    expect(all(data.rows({ tables: ["a"] })).map((r) => r.doc.link)).toEqual([0, 1, 2].map((i) => data.id("b", 0, i)));
    expect(() => synthetic(s, { ...cfg(), tables: { a: { rows: 1, dependsOn: ["c" as "b"] } } })).toThrow(/tables\.a\.dependsOn: "c" is not a generated table/);
  });

  it("union weights by literal value refuse members that share a key", () => {
    const s = defineSchema({ tables: { a: defineTable({ x: v.union(v.literal(1), v.literal("1")), y: v.union(v.null(), v.literal("null"), v.literal(2)) }) } });
    const cfg = (fields: Record<string, FieldSpec>) => ({ seed: 1, tenants: { count: 1, shard: "x" }, tables: { a: { rows: 20, fields } } });
    expect(() => synthetic(s, cfg({ x: { weights: { "1": 1 } } }))).toThrow(/fields\["x"\]\.weights: members 0 and 1 share the key "1" \(v\.literal\(1\) and v\.literal\("1"\)\): weight them by index/);
    expect(() => synthetic(s, cfg({ y: { weights: { "2": 1 } } }))).toThrow(/fields\["y"\]\.weights: members 0 and 1 share the key "null" \(v\.null\(\) and v\.literal\("null"\)\)/);
    const ok = all(synthetic(s, cfg({ x: { weights: [0, 1] }, y: { weights: [1, 0, 0] } })).rows({ check: true }));
    expect(ok.every((r) => r.doc.x === "1" && r.doc.y === null)).toBe(true);
  });

  it("zipf exponents must be finite and positive", () => {
    const ref = (zipf: number) => ({ ...c, tables: { ...c.tables, orders: { ...c.tables.orders!, fields: { customerId: { ref: { zipf } } } } } });
    for (const z of [Infinity, Number.NaN, 0, -1]) expect(() => synthetic(schema, ref(z))).toThrow(/fields\["customerId"\]\.ref: expected "uniform", "sequential" or \{ zipf/);
    for (const z of [Infinity, Number.NaN]) expect(() => synthetic(schema, config({ tenants: { count: 2, shard: "org", sizes: { zipf: z } } }))).toThrow(/tenants\.sizes\.zipf must be a finite number > 0/);
  });

  it("rows() options are checked", () => {
    const data = synthetic(schema, config());
    expect(() => all(data.rows({ start: 1.5 }))).toThrow(/rows\(\): start must be an integer >= 0/);
    expect(() => all(data.rows({ end: -1 }))).toThrow(/rows\(\): end must be an integer >= 0/);
    expect(() => all(data.rows({ start: 5, end: 2 }))).toThrow(/rows\(\): start \(5\) must be <= end \(2\)/);
    expect(all(data.rows({ tables: ["orders"], tenants: [0], start: 3, end: 3 }))).toEqual([]);
    expect(() => all(data.rows({ after: { table: "orders", tenant: 0, row: 0.5 } }))).toThrow(/rows\(\): after must be/);
    expect(() => all(data.rows({ tabels: ["orders"] } as never))).toThrow(/rows\(\): unknown option tabels/);
  });

  it("sink options are checked", () => {
    const data = synthetic(schema, config());
    for (const chunkBytes of [Number.NaN, 0, -1, 1.5]) expect(() => [...emberExportZip(data.rows(), { chunkBytes })]).toThrow(/emberExportZip: chunkBytes must be a positive integer/);
    expect(() => [...emberExportZip(data.rows(), { createdAt: Number.NaN })]).toThrow(/emberExportZip: createdAt/);
    expect(() => [...loaderBatches(data.rows(), { maxBytes: Number.NaN })]).toThrow(/loaderBatches: maxBytes must be a positive integer/);
  });
});

describe("synthetic: scatter", () => {
  it("permute is a bijection of [0, n)", () => {
    for (const n of [1, 2, 3, 5, 1000, 1024, 1025, 65_537]) {
      const seen = new Set<number>();
      let bad = 0;
      for (let i = 0; i < n; i++) {
        const x = permute(i, n, 0xabcdef);
        if (!(Number.isInteger(x) && x >= 0 && x < n)) bad++;
        seen.add(x);
      }
      expect(bad).toBe(0);
      expect(seen.size).toBe(n);
    }
    // Domains past 2^32 (the bit length is counted with integer ops, not Math.log2): values stay in range and distinct.
    for (const n of [2 ** 32 + 1, 2 ** 40 + 3]) {
      const xs = [0, 1, 2, n - 2, n - 1].map((i) => permute(i, n, 7));
      expect(xs.every((x) => Number.isSafeInteger(x) && x >= 0 && x < n)).toBe(true);
      expect(new Set(xs).size).toBe(xs.length);
    }
  });

  it("zipf references with scatter spread the hot rows; tenant sizes can be scattered too", () => {
    const tables = config().tables;
    const big = synthetic(schema, config({ tenants: { count: 1, shard: "org" }, tables: { ...tables, customers: { ...tables.customers!, rows: 20_000 }, orders: { ...tables.orders!, rows: 20_000, fields: { ...tables.orders!.fields, customerId: { ref: { zipf: 1.2, scatter: true } } } } } }));
    const rowOf = new Map(all(big.rows({ tables: ["customers"] })).map((r) => [r.doc._id, r.row]));
    const hits = new Map<number, number>();
    for (const r of big.rows({ tables: ["orders"] })) {
      const row = rowOf.get(r.doc.customerId)!;
      hits.set(row, (hits.get(row) ?? 0) + 1);
    }
    const ranked = [...hits].sort((a, b) => b[1] - a[1]);
    const h = Array.from({ length: 20_000 }, (_, i) => 1 / Math.pow(i + 1, 1.2)).reduce((a, b) => a + b, 0);
    // The same Zipf shares, on other rows: the ten hottest are not rows 0–9.
    expect(Math.abs(ranked[0]![1] / 20_000 - 1 / h)).toBeLessThan(0.01);
    expect(ranked.slice(0, 10).filter(([row]) => row < 10).length).toBeLessThan(3);
    const sizes = (scatter: boolean) => {
      const z = synthetic(schema, config({ tenants: { count: 8, shard: "org", sizes: { zipf: 1, scatter } } }));
      return z.tenants.map((t) => z.count("orders", t.index));
    };
    const plain = sizes(false);
    const scattered = sizes(true);
    expect([...scattered].sort((a, b) => b - a)).toEqual(plain);
    expect(scattered).not.toEqual(plain);
  });
});

describe("synthetic: types", () => {
  it("table names, ids and documents come from the schema", () => {
    const data = synthetic(schema, config());
    expectTypeOf(data.id("customers", 0, 0)).toEqualTypeOf<GenericId<"customers">>();
    expectTypeOf(data.doc("orders", 0, 0).status).toEqualTypeOf<"open" | "paid" | "void">();
    for (const r of data.rows({ tables: ["lines"], end: 1 })) expectTypeOf(r.doc.orderId).toEqualTypeOf<GenericId<"orders">>();
    // @ts-expect-error: not a table of the schema
    expect(() => data.count("nope")).toThrow(SyntheticConfigError);
    type Tables = TableName<typeof schema>;
    const typeOnly = (ctx: SyntheticContext<Tables>) => {
      expectTypeOf(ctx.ref("customers", 0)).toEqualTypeOf<GenericId<"customers">>();
      // @ts-expect-error: not a table of the schema
      ctx.ref("nope", 0);
      // @ts-expect-error: not a table of the schema
      ctx.count("nope");
    };
    void typeOnly;
    type Overrides = NonNullable<NonNullable<SyntheticConfig<typeof schema>["tables"]["orders"]>["overrides"]>;
    expectTypeOf<Parameters<NonNullable<Overrides["total"]>>[0]>().toEqualTypeOf<SyntheticContext<Tables>>();
    // @ts-expect-error: dependsOn names tables of the schema
    const bad: SyntheticConfig<typeof schema>["tables"] = { orders: { rows: 1, dependsOn: ["nope"] } };
    void bad;
  });
});

describe("synthetic: random schemas (property test)", () => {
  it("every document passes its validator and every reference resolves, over every validator kind", () => {
    const rng = new Rng(233);
    let docs = 0;
    for (let k = 0; k < 30; k++) {
      const s = defineSchema({
        tables: {
          parent: defineTable(randomFields(rng, ["parent"], 0)),
          child: defineTable({ parentId: v.id("parent"), ...randomFields(rng, ["parent", "child"], 0) }),
        },
      });
      const tableOf = tableOfIdIn(s.manifest);
      const data = synthetic(s, { seed: k, tenants: { count: 2, shard: "x" }, tables: { parent: { rows: 20 }, child: { rows: 40 } } });
      const ids = new Set<string>(all(data.rows()).map((r) => r.doc._id));
      for (const r of data.rows({ check: true })) {
        const { _id, _creationTime, ...fields } = r.doc;
        const doc = s.manifest.tables[r.table]!.document;
        const res = validate(doc, fields, { tableOfId: tableOf });
        if (!res.ok) throw new Error(`schema ${k} ${r.table}: ${res.path}: ${res.message}\n${JSON.stringify(doc)}`);
        const refs: Array<[string, string]> = [];
        refsIn(doc, fields, refs, tableOf);
        for (const [table, id] of refs) expect(ids.has(id) && tableOf(id) === table, `schema ${k}: ${table} ${id}`).toBe(true);
        docs++;
      }
    }
    expect(docs).toBe(30 * 60);
  });
});

describe("synthetic: golden digest", () => {
  it("a fixed config gives pinned bytes in Node (test/workerd/golden.test.ts: the same in workerd)", () => {
    expect(goldenDigest()).toEqual(GOLDEN);
  });

  it("Bun (JavaScriptCore) gives the same bytes", () => {
    const r = spawnSync("bun", ["--conditions=@freecorps/ember-source", "run", new URL("./golden-bun.ts", import.meta.url).pathname], { encoding: "utf8" });
    expect(r.error).toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toEqual(GOLDEN);
  }, 30_000);

  it("the ZIP reads back through the CLI's ZipReader (what `ember import ember` uses)", async () => {
    type Entry = { name: string };
    type Reader = { entries: Entry[]; entry(name: string): Entry | undefined; lines(e: Entry): AsyncGenerator<string>; bytes(e: Entry): Promise<Uint8Array>; close(): Promise<void> };
    const { ZipReader } = (await import(new URL("../../cli/src/zip.ts", import.meta.url).href)) as { ZipReader: { open(path: string): Promise<Reader> } };
    const data = synthetic(schema, config());
    const dir = mkdtempSync(join(tmpdir(), "ember-synthetic-"));
    try {
      const file = join(dir, "export.zip");
      writeFileSync(file, concat([...emberExportZip(data.rows(), { chunkBytes: 4096 })]));
      const zip = await ZipReader.open(file);
      try {
        const m = JSON.parse(new TextDecoder().decode(await zip.bytes(zip.entry("ember-export.json")!))) as { shards: Array<{ name: string; tables: Record<string, number> }> };
        let n = 0;
        for (const s of m.shards) {
          for (const [table, count] of Object.entries(s.tables)) {
            let lines = 0;
            for await (const l of zip.lines(zip.entry(`shards/${Buffer.from(s.name).toString("base64url")}/${table}/documents.jsonl`)!)) {
              const doc = checkImportDoc(table, manifest.tables[table]!, decodeJson(l), { tableOfId, documentSize: 2 << 20 });
              if (typeof doc === "string") throw new Error(`${table}: ${doc}`);
              lines++;
            }
            expect(lines).toBe(count);
            n += lines;
          }
        }
        expect(n).toBe(data.total());
        expect(zip.entries.length).toBe(m.shards.reduce((a, s) => a + Object.keys(s.tables).length, 0) + 1);
      } finally {
        await zip.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("synthetic: memory", () => {
  // Retained memory after a full collection (garbage not yet collected does not count): the heap plus ArrayBuffer
  // backing stores, which live outside it (a Float64Array per parent would not show in heapUsed).
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const retained = () => {
    gc();
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };

  it("streams a million rows with bounded memory", () => {
    const s = defineSchema({ tables: { events: defineTable({ kind: v.union(v.literal("a"), v.literal("b")), at: v.number(), body: v.string() }) } });
    const data = synthetic(s, { seed: 7, tenants: { count: 1, shard: "x" }, text: { min: 4, max: 12 }, tables: { events: { rows: 1_000_000 } } });
    const before = retained();
    let n = 0;
    let peak = 0;
    for (const r of data.rows()) {
      n++;
      if ((n & 0x3ffff) === 0) peak = Math.max(peak, retained() - before);
      if (r.doc.body === "") throw new Error("empty body");
    }
    expect(n).toBe(1_000_000);
    // Keeping the documents would retain well over 100 MB; streaming keeps nothing between rows.
    expect(peak).toBeLessThan(8 * 1024 * 1024);
  }, 60_000);

  const parentChild = defineSchema({ tables: { p: defineTable({ k: v.number() }), c: defineTable({ pId: v.id("p"), n: v.number() }) } });

  it("random access into a children table keeps one number per 1,024 parents, not one per parent", () => {
    const parents = 2_000_000;
    const before = retained();
    const data = synthetic(parentChild, { seed: 9, tenants: { count: 1, shard: "x" }, tables: { p: { rows: parents }, c: { children: { of: "p", field: "pId", count: { min: 0, max: 2 } } } } });
    const n = data.count("c", 0);
    const last = data.doc("c", 0, n - 1);
    const tail = all(data.rows({ tables: ["c"], start: n - 3 }));
    const kept = retained() - before;
    expect(tail.map((r) => r.row)).toEqual([n - 3, n - 2, n - 1]);
    expect(tail[2]!.doc).toEqual(last);
    // One number per parent would retain 16 MB; checkpoints every 1,024 parents keep ~16 KB.
    expect(kept).toBeLessThan(2 * 1024 * 1024);
  }, 60_000);

  it("checkpoints: random access across many blocks and more tenants than the cache keeps equals streaming", () => {
    const data = synthetic(parentChild, { seed: 10, tenants: { count: 70, shard: "x" }, tables: { p: { rows: { perTenant: 2_100 } }, c: { children: { of: "p", field: "pId", count: { min: 0, max: 2 } } } } });
    const streamed = new Map([0, 35, 69].map((t) => [t, all(data.rows({ tables: ["c"], tenants: [t] }))]));
    const check = () => {
      for (const [t, rows] of streamed) for (const i of [0, 1, 1023, 1024, 2047, rows.length - 1]) expect(data.doc("c", t, rows[i]!.row)).toEqual(rows[i]!.doc);
    };
    check();
    // Touch every tenant (70 > the 64 kept), then the first ones again: rebuilt checkpoints give the same rows.
    for (let t = 0; t < 70; t++) data.doc("c", t, data.count("c", t) - 1);
    check();
    // childRange: the children of a parent, as streamed.
    for (const [t, rows] of streamed) {
      for (const p of [0, 1023, 1024, 2099]) {
        const { start, end } = data.childRange("c", t, p);
        expect(rows.slice(start, end).map((r) => r.doc.pId)).toEqual(new Array(end - start).fill(data.id("p", t, p)));
        expect(rows[end]?.doc.pId).not.toBe(data.id("p", t, p));
      }
    }
    expect(() => data.childRange("p", 0, 0)).toThrow(/childRange\(\): p is not a children table/);
  });
});

// ---------------------------------------------------------------------------------------------- helpers

/** `tableOfId` for any schema's manifest. */
function tableOfIdIn(m: SchemaManifest): (id: string) => string | undefined {
  const byPrefix = new Map(Object.entries(m.tables).map(([t, tm]) => [tm.idPrefix, t]));
  return (id) => byPrefix.get(id.slice(0, id.lastIndexOf("_")));
}

/** Random object fields over every validator kind the generator fills (no files, no patterns). */
function randomFields(rng: Rng, ids: readonly string[], depth: number): Record<string, GenericValidator> {
  const out: Record<string, GenericValidator> = {};
  for (let i = 0, n = rng.int(1, 4); i < n; i++) {
    const x = randomValidator(rng, ids, depth);
    out[`f${i}`] = rng.next() < 0.3 ? v.optional(x) : x;
  }
  return out;
}

function randomValidator(rng: Rng, ids: readonly string[], depth: number): GenericValidator {
  const leaves: Array<() => GenericValidator> = [
    () => v.string(),
    () => v.string().min(2).max(9),
    () => v.string().email(),
    () => v.string().url(),
    () => v.string().uuid(),
    () => v.number(),
    () => v.number().int().min(-3).max(3),
    () => v.int64(),
    () => v.boolean(),
    () => v.null(),
    () => v.any(),
    () => v.bytes(),
    () => v.literal("s"),
    () => v.literal(3),
    () => v.literal(true),
    () => v.literal(5n),
    ...ids.map((t) => () => v.id(t)),
  ];
  const sub = () => randomValidator(rng, ids, depth + 1);
  const composites: Array<() => GenericValidator> = [
    () => v.array(sub()),
    () => v.array(sub()).min(1).max(3),
    () => v.record(sub()),
    () => v.object(randomFields(rng, ids, depth + 1)),
    () => v.union(sub(), sub()),
    () => v.nullable(sub()),
    // Discriminated union of objects.
    () => v.union(v.object({ kind: v.literal("a"), x: sub() }), v.object({ kind: v.literal("b"), y: v.optional(sub()) })),
    // Records of objects, arrays of objects with optional fields.
    () => v.record(v.object(randomFields(rng, ids, depth + 1))),
    () => v.array(v.object({ p: v.optional(sub()), q: sub() })),
    ...ids.map((t) => () => v.record(v.id(t))),
  ];
  const pool = depth < 3 && rng.next() < 0.5 ? composites : leaves;
  return rng.pick(pool)();
}

/** A table name the test's generic functions take (they are not tied to one table). */
const unsafeTable = (t: string) => t as "customers";

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

/** A minimal reader of the ZIPs the sink writes (ZIP64 central directory, stored entries), checking each CRC. */
function readZip(zip: Uint8Array): Map<string, Uint8Array> {
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocd = zip.length - 22;
  expect(dv.getUint32(eocd, true)).toBe(0x06054b50);
  const loc = eocd - 20;
  expect(dv.getUint32(loc, true)).toBe(0x07064b50);
  const rec = Number(dv.getBigUint64(loc + 8, true));
  expect(dv.getUint32(rec, true)).toBe(0x06064b50);
  const count = Number(dv.getBigUint64(rec + 32, true));
  let p = Number(dv.getBigUint64(rec + 48, true));
  const out = new Map<string, Uint8Array>();
  for (let i = 0; i < count; i++) {
    expect(dv.getUint32(p, true)).toBe(0x02014b50);
    expect(dv.getUint16(p + 10, true)).toBe(0);
    const crc = dv.getUint32(p + 16, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen));
    const x = p + 46 + nameLen;
    expect(dv.getUint16(x, true)).toBe(0x0001);
    const size = Number(dv.getBigUint64(x + 4, true));
    const offset = Number(dv.getBigUint64(x + 20, true));
    expect(dv.getUint32(offset, true)).toBe(0x04034b50);
    const start = offset + 30 + dv.getUint16(offset + 26, true) + dv.getUint16(offset + 28, true);
    const data = zip.subarray(start, start + size);
    expect(crc32(0, data)).toBe(crc);
    out.set(name, data);
    p = x + extraLen;
  }
  return out;
}

describe("synthetic: union tables (#245)", () => {
  it("refuses a union table (its rows must each match one variant, not the merged fields) instead of generating mixed documents", () => {
    const u = defineSchema({
      shards: { org: defineShard({ key: v.string() }) },
      tables: {
        events: defineTable(v.union(v.object({ orgId: v.string(), kind: v.literal("click"), x: v.number() }), v.object({ orgId: v.string(), kind: v.literal("view"), ms: v.number() }))).shard("org", "orgId"),
      },
    });
    const cfg = { seed: 1, tenants: { count: 1, shard: "org" }, tables: { events: { rows: 3 } } } as unknown as SyntheticConfig<typeof u>;
    expect(() => synthetic(u, cfg)).toThrow(SyntheticConfigError);
    expect(() => synthetic(u, cfg)).toThrow(/tables\.events: a union table \(defineTable\(v\.union\(\.\.\.\)\)\) is not generated yet/);
  });
});
