import { readdirSync, readFileSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, expectTypeOf, it } from "vitest";
import { checkImportDoc, defineSchema, defineShard, defineTable, idMicros, internalMutationGeneric as internalMutation, queryGeneric as query, unsafeRef, v, type SchemaManifest } from "@freecorps/ember-server";
import { decodeJson, encodeJson, validate, type Shape } from "@freecorps/ember-values";
import { emberExportZip, loaderBatches, synthetic, SyntheticConfigError, type SyntheticConfig, type SyntheticRow } from "../src/synthetic.ts";
import { crc32 } from "../src/synthetic-zip.ts";
import { emberTest } from "../src/index.ts";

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
    products: { rows: 20, fields: { tags: { min: 1, max: 4 }, "tags[]": { values: ["a", "b", "c"] }, "meta.dims": { presence: 1 }, "meta.dims[]": { min: 1, max: 9, int: true } } },
    orders: {
      rows: { total: 1_000 },
      fields: { customerId: { ref: { zipf: 1.2 } }, status: { weights: [1, 3, 0] }, placedAt: { time: true }, total: { min: 10, max: 5_000 }, replaces: { presence: 0.1 } },
    },
    lines: { children: { of: "orders", field: "orderId", count: { min: 1, max: 15 } }, fields: { productId: { ref: "sequential" }, attrs: { max: 2 } } },
  },
  ...over,
});

const all = (rows: Iterable<SyntheticRow>) => [...rows];
const text = (rows: Iterable<SyntheticRow>) => all(rows).map((r) => encodeJson(r)).join("\n");
const prefixes = new Map(Object.entries(manifest.tables).map(([t, m]) => [m.idPrefix, t]));
const tableOfId = (id: string) => prefixes.get(id.slice(0, id.lastIndexOf("_")));

/** Every id value in `value` with the table its shape names. */
function refsIn(shape: Shape, value: unknown, out: Array<[string, string]>): void {
  if (value === undefined) return;
  if (shape.kind === "id") out.push([shape.table, value as string]);
  else if (shape.kind === "object") for (const [k, f] of Object.entries(shape.fields)) refsIn(f.shape, (value as Record<string, unknown>)[k], out);
  else if (shape.kind === "array") for (const x of value as unknown[]) refsIn(shape.item, x, out);
  else if (shape.kind === "union") for (const m of shape.members) if (validate(m, value).ok) return refsIn(m, value, out);
}

describe("synthetic: determinism", () => {
  it("the same seed gives byte-identical output; another seed differs", () => {
    const a = text(synthetic(schema, config()).rows());
    expect(text(synthetic(schema, config()).rows())).toBe(a);
    // The manifest alone gives the same documents.
    expect(text(synthetic(manifest, config() as SyntheticConfig).rows())).toBe(a);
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
      refsIn(manifest.tables[r.table]!.document, r.doc, refs);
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
      if (r.table === "lines") expect(r.doc._creationTime).toBeGreaterThan(ordersById.get(r.doc.orderId as string)!._creationTime);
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
    expect(lines.map((r) => r.doc.productId)).toEqual(lines.map((r) => big.id("products", 0, r.row % 20)));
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
    const firstLines = rows.filter((r) => r.table === "lines" && r.doc.orderId === orders[0]!.doc._id);
    expect(firstLines.map((r) => r.doc.qty)).toEqual(firstLines.map((_, i) => Math.min(10, i + 1)));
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
        expect(count).toBe(data.count(table, data.tenants.find((t) => t.shard === s.name)!.index));
        for (const l of lines) {
          const doc = checkImportDoc(table, manifest.tables[table]!.document, decodeJson(l), { tableOfId, documentSize: 2 << 20 });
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

describe("synthetic: memory", () => {
  it("streams a million rows with bounded memory", () => {
    // Retained heap after a full collection, sampled while streaming (garbage not yet collected does not count).
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const retained = () => {
      gc();
      return process.memoryUsage().heapUsed;
    };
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
});

// ---------------------------------------------------------------------------------------------- helpers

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
