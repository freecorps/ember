// `.within(parent, field)` (#224, docs/design/within.md): what a declaration may say, what the engine refuses and deletes,
// and that no cut of a shard separates a group.
import { describe, expect, test } from "vitest";
import { composeApp, createEngine, defineApp, defineComponent, defineSchema, defineShard, defineTable, defineTriggers, mutationGeneric, seededRandom, v, type SchemaDefinition } from "../src/index.ts";
import { groupRoot, groupToken, MAX_WITHIN_DEPTH, planCuts, rangeOf } from "../src/groups.ts";
import { fresh } from "./fixtures.ts";

const shards = { org: defineShard({ key: v.string() }) };
type OnDelete = "none" | "restrict" | "cascade";
const shop = (onDelete?: OnDelete, notes: OnDelete = onDelete ?? "none") =>
  defineSchema({
    shards,
    tables: {
      orders: defineTable({ org: v.string(), n: v.number() }).shard("org", "org"),
      lines: defineTable({ org: v.string(), order: v.id("orders"), qty: v.number() }).shard("org", "org").within("orders", "order", onDelete ? { onDelete } : {}),
      notes: defineTable({ org: v.string(), line: v.id("lines"), text: v.string() }).shard("org", "org").index("by_line", ["line", "text"]).within("lines", "line", { onDelete: notes }),
    },
  });
const at = (schema: SchemaDefinition<any, any>) => fresh({ schema, shardName: () => "org:a" });
const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "written";
};
const count = (t: ReturnType<typeof at>, table: string) => Number(t.sql(`SELECT count(*) AS n FROM "${table}"`)[0]!.n);
/** An order with `lines` lines, each with two notes. */
function order(t: ReturnType<typeof at>, lines = 3): { order: string; lines: string[] } {
  const id = t.insert("orders", { org: "a", n: 1 });
  const ids = Array.from({ length: lines }, (_, qty) => t.insert("lines", { org: "a", order: id, qty }));
  for (const line of ids) for (const text of ["x", "y"]) t.insert("notes", { org: "a", line, text });
  return { order: id, lines: ids };
}

describe("a declaration", () => {
  const parent = () => defineTable({ org: v.string() });
  const child = (field = v.id("orders") as any) => defineTable({ org: v.string(), order: field });
  const schema = (tables: Record<string, any>) => () => defineSchema({ shards: { ...shards, team: defineShard({ key: v.string() }) }, tables });
  test.each<[string, () => unknown, RegExp]>([
    ["an unknown parent", schema({ lines: child().within("orders", "order") }), /the parent is not a table of the schema/],
    ["an unknown field", schema({ orders: parent(), lines: child().within("orders", "ordr" as never) }), /the field does not exist/],
    ["a field that is no id", schema({ orders: parent(), lines: child(v.string()).within("orders", "order") }), /must be a required v\.id\("orders"\)/],
    ["an id of another table", schema({ orders: parent(), carts: parent(), lines: child(v.id("carts")).within("orders", "order") }), /must be a required v\.id\("orders"\)/],
    ["an optional field", schema({ orders: parent(), lines: child(v.optional(v.id("orders"))).within("orders", "order") }), /must be a required v\.id/],
    ["a field that may be null", schema({ orders: parent(), lines: child(v.union(v.id("orders"), v.null())).within("orders", "order") }), /must be a required v\.id/],
    ["a field that one variant lacks", schema({ orders: parent(), lines: defineTable(v.union(v.object({ kind: v.literal("a"), order: v.id("orders") }), v.object({ kind: v.literal("b") }))).within("orders", "order" as never) }), /in every variant/],
    ["another kind of shard", schema({ orders: parent().shard("org", "org"), lines: child().shard("team", "org").within("orders", "order") }), /lines has "team" shards while orders has "org" shards/],
    ["a parent without .shard()", schema({ orders: parent(), lines: child().shard("org", "org").within("orders", "order") }), /orders has no \.shard\(\)/],
    ["a replicated parent", schema({ orders: parent().replicated(), lines: child().within("orders", "order") }), /replicated/],
    ["a replicated child", schema({ orders: parent(), lines: child().replicated().within("orders", "order") }), /replicated/],
    ["an encrypted field", schema({ orders: parent(), lines: child().e2ee({ mode: "optional", scope: "org", fields: ["order"] }).within("orders", "order") }), /encrypted/],
    ["a row within itself", schema({ orders: defineTable({ order: v.id("orders") }).within("orders", "order") }), /cycle: orders -> orders/],
    ["a cycle", schema({ a: defineTable({ p: v.id("b") }).within("b", "p"), b: defineTable({ p: v.id("a") }).within("a", "p") }), /cycle: a -> b -> a/],
    ["two parents", () => child().within("orders", "order").within("orders", "order"), /set twice/],
    ["an unknown onDelete", () => child().within("orders", "order", { onDelete: "setNull" as never }), /onDelete is/],
    ["a name taken by another index", schema({ orders: parent(), lines: child().index("by_order", ["org"]).within("orders", "order") }), /cannot name it by_order: declare one/],
    ["a name taken but for its case", schema({ orders: parent(), lines: defineTable({ org: v.string(), orderId: v.id("orders") }).index("by_orderid", ["org"]).within("orders", "orderId") }), /cannot name it by_orderId: declare one/],
    ["the name of the index by id", schema({ orders: parent(), lines: defineTable({ id: v.id("orders") }).within("orders", "id") }), /cannot name it by_id: declare one/],
    ["the name of the index by time", schema({ orders: parent(), lines: defineTable({ creation_time: v.id("orders") }).within("orders", "creation_time") }), /cannot name it by_creation_time: declare one/],
  ])("%s is refused", (_, build, message) => expect(build).toThrow(message));

  test("at most four levels", () => {
    const chain = (levels: number) =>
      defineSchema({ tables: Object.fromEntries(Array.from({ length: levels + 1 }, (_, i) => [`t${i}`, i ? defineTable({ p: v.id(`t${i - 1}`) }).within(`t${i - 1}`, "p") : defineTable({})])) });
    expect(() => chain(MAX_WITHIN_DEPTH)).not.toThrow();
    expect(() => chain(MAX_WITHIN_DEPTH + 1)).toThrow(/5 levels deep/);
  });

  test("uses an index led by the field, and makes one when there is none", () => {
    const { lines, notes } = shop("cascade").manifest.tables;
    expect(lines!.within).toEqual({ table: "orders", field: "order", index: "by_order", onDelete: "cascade" });
    expect(lines!.indexes).toEqual([{ kind: "db", name: "by_order", fields: ["order"] }]);
    expect([notes!.within!.index, notes!.indexes.length]).toEqual(["by_line", 1]);
    // A sparse one leaves rows out.
    const sparse = defineSchema({ tables: { orders: parent(), lines: child().index("some", ["order", "org"], { sparse: true }).within("orders", "order") } });
    expect(sparse.manifest.tables.lines!.within!.index).toBe("by_order");
  });

  test("a schema without it hashes as before, and onDelete changes no DDL", () => {
    expect("within" in shop().manifest.tables.orders!).toBe(false);
    const t = at(shop("cascade"));
    order(t);
    const ddl = () => t.sql(`SELECT name, sql FROM sqlite_master ORDER BY name`);
    const before = ddl();
    const engine = createEngine({ schema: shop("restrict"), driver: t.driver, now: () => 1_700_000_100_000, shardName: () => "org:a" });
    expect(engine.migrate()).toMatchObject({ staged: [] });
    expect(ddl()).toEqual(before);
  });
});

describe("a child", () => {
  test("is inserted only beside its parent", () => {
    const t = at(shop());
    const a = order(t);
    const gone = t.insert("orders", { org: "a", n: 2 });
    t.tx((db) => db.delete(gone as never));
    const line = (id: string) => () => t.insert("lines", { org: "a", order: id, qty: 1 });
    expect([code(line(a.order)), code(line(gone))]).toEqual(["written", "ParentNotFound"]);
    expect(line(gone)).toThrow(`lines.order: orders has no document ${gone} in this shard`);
    // In the same transaction, and when the document is built from its id.
    expect(
      code(() =>
        t.tx((db) => {
          const id = db.insert("orders", { org: "a", n: 3 } as never);
          db.insert("lines", (() => ({ org: "a", order: id, qty: 1 })) as never);
        }),
      ),
    ).toBe("written");
    // The parent's own callback runs before its row is there.
    expect(code(() => t.tx((db) => db.insert("orders", ((id: string) => (db.insert("lines", { org: "a", order: id, qty: 1 } as never), { org: "a", n: 4 })) as never)))).toBe("ParentNotFound");
  });

  test("costs a read of its parent, but for one written in the same transaction", () => {
    const t = at(shop());
    const { order: id } = order(t);
    const reads = (f: (db: any) => unknown) => (t.tx(f as never) as unknown as { usage: { documentsRead: number } }).usage.documentsRead;
    const line = (order: string) => ({ org: "a", order, qty: 1 });
    expect(reads((db) => db.insert("lines", line(id)))).toBe(1);
    expect(reads((db) => db.insert("lines", line(db.insert("orders", { org: "a", n: 1 }))))).toBe(0);
  });

  test("has a parent of the right table also without schema validation", () => {
    const tables = { orders: defineTable({}), carts: defineTable({}), lines: defineTable({ order: v.id("orders") }).within("orders", "order") };
    const t = fresh({ schema: defineSchema({ tables, schemaValidation: false }) } as never);
    const insert = (order: (db: any) => unknown) => code(() => t.tx((db: any) => db.insert("lines", { order: order(db) })));
    expect([insert((db) => db.insert("orders", {})), insert((db) => db.insert("carts", {})), insert(() => 7)]).toEqual(["written", "ParentNotFound", "ParentNotFound"]);
  });

  test("keeps its parent", () => {
    const t = at(shop());
    const [a, b] = [order(t), order(t)];
    const line = a.lines[0]!;
    expect(code(() => t.patch(line, { order: b.order }))).toBe("ValidationError");
    expect(() => t.patch(line, { order: b.order })).toThrow(/lines\.order cannot change: the row stays with its parent/);
    expect(code(() => t.tx((db) => db.replace(line as never, { org: "a", order: b.order, qty: 1 } as never)))).toBe("ValidationError");
    expect(code(() => t.patch(line, { order: a.order, qty: 9 }))).toBe("written");
    expect(code(() => t.tx((db) => db.replace(line as never, { org: "a", order: a.order, qty: 8 } as never)))).toBe("written");
  });

  test("whose parent is gone can be changed, and given one that is there", () => {
    const t = at(shop());
    const [a, b, c] = [order(t), order(t), order(t, 0)];
    for (const x of [a, c]) t.tx((db) => db.delete(x.order as never));
    expect(count(t, "lines")).toBe(6); // onDelete "none"
    const [one, two] = a.lines as [string, string];
    expect(code(() => t.patch(one, { qty: 9 }))).toBe("written");
    expect(code(() => t.patch(one, { order: c.order }))).toBe("ParentNotFound");
    expect(code(() => t.patch(two, { order: b.order }))).toBe("written");
    expect(code(() => t.patch(two, { order: a.order }))).toBe("ValidationError");
  });
});

describe("deleting a parent", () => {
  test("cascade deletes every level in one transaction, and nothing else", () => {
    const t = at(shop("cascade"));
    const [a] = [order(t, 230), order(t)]; // more lines than one batch
    const r = t.tx((db) => db.delete(a.order as never));
    expect(r.changes.filter((c) => c.after === null).length).toBe(1 + 230 + 460);
    expect(["orders", "lines", "notes"].map((x) => count(t, x))).toEqual([1, 3, 6]);
  });

  test("restrict refuses while there is a child", () => {
    const t = at(shop("restrict"));
    const a = order(t, 1);
    expect(() => t.tx((db) => db.delete(a.order as never))).toThrow(`${a.order} cannot be deleted: lines has documents within it`);
    t.tx((db) => {
      for (const n of db.query("notes").collect()) db.delete((n as any)._id);
      db.delete(a.lines[0] as never);
      db.delete(a.order as never);
    });
    expect(["orders", "lines", "notes"].map((x) => count(t, x))).toEqual([0, 0, 0]);
  });

  test("a refusal further down leaves every row, also when the handler catches it", () => {
    const t = at(shop("cascade", "restrict"));
    const a = order(t);
    const r = t.tx((db) => {
      // The first line has no notes any more, so the cascade deletes it before it meets the refusal.
      for (const n of db.query("notes").withIndex("by_line", (q: any) => q.eq("line", a.lines[0])).collect()) db.delete((n as any)._id);
      try {
        db.delete(a.order as never);
      } catch (e) {
        return (e as { code: string }).code;
      }
    });
    expect(r.value).toBe("ChildrenExist");
    expect(["orders", "lines", "notes"].map((x) => count(t, x))).toEqual([1, 3, 4]);
    expect(r.changes.length).toBe(2);
  });

  /** Two tables within one parent. */
  const two = (lines: OnDelete, pays: OnDelete) => {
    const child = (onDelete: OnDelete) => defineTable({ org: v.string(), order: v.id("orders") }).shard("org", "org").within("orders", "order", { onDelete });
    return defineSchema({ shards, tables: { orders: defineTable({ org: v.string() }).shard("org", "org"), lines: child(lines), pays: child(pays) } });
  };
  const left = (t: any) => ["orders", "lines", "pays"].map((x) => count(t, x));

  test.each<[OnDelete, OnDelete, string, number[]]>([
    ["cascade", "cascade", "written", [0, 0, 0]],
    ["cascade", "none", "written", [0, 0, 1]],
    ["none", "cascade", "written", [0, 1, 0]],
    ["cascade", "restrict", "ChildrenExist", [1, 1, 1]],
    ["restrict", "cascade", "ChildrenExist", [1, 1, 1]],
    ["none", "restrict", "ChildrenExist", [1, 1, 1]],
  ])("two tables within it, %s and %s", (lines, pays, outcome, rows) => {
    const t = at(two(lines, pays));
    const id = t.insert("orders", { org: "a" });
    for (const table of ["lines", "pays"]) t.insert(table, { org: "a", order: id });
    expect([code(() => t.tx((db) => db.delete(id as never))), left(t)]).toEqual([outcome, rows]);
  });

  test.each<[OnDelete, OnDelete, string, string, string, number[]]>([
    ["cascade", "cascade", "pays", "lines", "written", [0, 0, 0]],
    ["restrict", "cascade", "pays", "lines", "ChildrenExist", [1, 0, 1]],
    ["cascade", "restrict", "lines", "pays", "ChildrenExist", [1, 1, 0]],
  ])("two tables within it, %s and %s, when a trigger on %s inserts one in %s", (lines, pays, from, into, outcome, rows) => {
    const triggers = defineTriggers({
      [from]: (ctx: any, { operation, oldDoc }: any) => void (operation === "delete" && ctx.db.insert(into, { org: "a", order: oldDoc.order })),
    } as never);
    const t = fresh({ schema: two(lines, pays), shardName: () => "org:a", triggers } as never);
    const id = t.insert("orders", { org: "a" });
    t.insert(from, { org: "a", order: id });
    expect([code(() => t.tx((db) => db.delete(id as never))), left(t)]).toEqual([outcome, rows]);
  });

  test("started by a trigger: the children's triggers run after it, when the parent is gone", () => {
    const schema = defineSchema({
      tables: {
        customers: defineTable({}),
        orders: defineTable({ customer: v.id("customers") }),
        lines: defineTable({ order: v.id("orders") }).within("orders", "order", { onDelete: "cascade" }),
      },
    });
    const seen: unknown[] = [];
    const triggers = defineTriggers({
      customers: (ctx: any, { operation }: any) => {
        if (operation === "delete") for (const o of ctx.db.query("orders").collect()) ctx.db.delete(o._id);
      },
      lines: (ctx: any, { operation, oldDoc }: any) => void (operation === "delete" && seen.push(ctx.db.get(oldDoc.order))),
    } as never);
    const t = fresh({ schema, triggers } as never) as unknown as ReturnType<typeof at>;
    const customer = t.insert("customers", {});
    const id = t.insert("orders", { customer });
    for (let i = 0; i < 2; i++) t.insert("lines", { order: id });
    t.tx((db) => db.delete(customer as never));
    expect(seen).toEqual([null, null]);
    expect(["customers", "orders", "lines"].map((x) => count(t, x))).toEqual([0, 0, 0]);
  });

  test("counts against the limits of the transaction", () => {
    const t = fresh({ schema: shop("cascade"), shardName: () => "org:a", limits: { documentsRead: 20 } } as never);
    const a = order(t as never, 10);
    expect(code(() => t.tx((db) => db.delete(a.order as never)))).toBe("TooManyDocumentsRead");
    expect(count(t as never, "lines")).toBe(10);
  });

  test("the children's triggers run while the parent is there", () => {
    const schema = shop("cascade");
    const seen: unknown[] = [];
    const triggers = defineTriggers({
      lines: (ctx: any, change: any) => {
        if (change.operation !== "delete") return;
        const parent = ctx.db.get(change.oldDoc.order);
        seen.push(parent?.n);
        ctx.db.patch(change.oldDoc.order, { n: parent.n + 1 });
      },
    } as never);
    const t = fresh({ schema, shardName: () => "org:a", triggers } as never);
    const a = order(t as never);
    t.tx((db) => db.delete(a.order as never));
    expect(seen).toEqual([1, 2, 3]);
    expect(count(t as never, "orders")).toBe(0);
  });

  test("a parent that its children's triggers changed or deleted is deleted once, as it is by then", () => {
    for (const does of ["patch", "delete"]) {
      const schema = shop("cascade");
      const orders: unknown[] = [];
      const triggers = defineTriggers({
        lines: (ctx: any, { operation, oldDoc }: any) => {
          if (operation !== "delete" || !ctx.db.get(oldDoc.order)) return;
          if (does === "patch") ctx.db.patch(oldDoc.order, { n: 7 });
          else ctx.db.delete(oldDoc.order);
        },
        orders: (_: any, { operation, oldDoc }: any) => void (operation === "delete" && orders.push(oldDoc.n)),
      } as never);
      const t = fresh({ schema, shardName: () => "org:a", triggers } as never);
      const a = order(t as never);
      t.tx((db) => db.delete(a.order as never));
      expect([does, orders]).toEqual([does, [does === "patch" ? 7 : 1]]);
      expect(["orders", "lines", "notes"].map((x) => count(t as never, x))).toEqual([0, 0, 0]);
    }
  });

  test("in a component: its own tables, under their physical names", () => {
    const schema = defineSchema({ tables: { orders: defineTable({ n: v.number() }), lines: defineTable({ order: v.id("orders") }).within("orders", "order", { onDelete: "cascade" }) } });
    const make = (omit: string[]) => composeApp({ schema: defineSchema({ tables: {} }), app: defineApp().use(defineComponent({ name: "shop", schema, functions: {}, omitIndexes: () => omit })) });
    expect(make([]).schema.manifest.tables["shop$lines"]!.within).toEqual({ table: "shop$orders", field: "order", index: "by_order", onDelete: "cascade" });
    expect(() => make(["lines.by_order"])).toThrow(/omitIndexes names lines\.by_order, which \.within\(\) needs/);
  });

  test("waits for an index that is still being filled", () => {
    const bare = defineSchema({ shards, tables: { orders: defineTable({ org: v.string(), n: v.number() }).shard("org", "org"), lines: defineTable({ org: v.string(), order: v.id("orders"), qty: v.number() }).shard("org", "org") } });
    const t = at(bare);
    const id = t.insert("orders", { org: "a", n: 1 });
    t.insert("lines", { org: "a", order: id, qty: 1 });
    const within = defineSchema({ shards, tables: { orders: bare.tables.orders as any, lines: defineTable({ org: v.string(), order: v.id("orders"), qty: v.number() }).shard("org", "org").within("orders", "order", { onDelete: "cascade" }) } });
    const engine = createEngine({ schema: within, driver: t.driver, now: () => 1_700_000_100_000, shardName: () => "org:a", indexBuildBudget: 0 } as never);
    const staged = engine.migrate().staged;
    const del = () => engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.delete(id) }) as never, {});
    expect(staged).toEqual([{ table: "lines", index: "by_order", kind: "db" }]);
    expect(code(del)).toBe("IndexNotReady");
    while (!engine.backfillStep().done);
    expect([code(del), count(t, "lines")]).toEqual(["written", 0]);
  });
});

describe("the split planner", () => {
  /** Orders, lines and notes at random, some of whose parents are gone. */
  function forest(seed: number) {
    const random = seededRandom(seed);
    const rows = new Map<string, { table: string; doc: Record<string, unknown> & { _id: string } }>();
    const ids: Record<string, string[]> = { orders: [], lines: [], notes: [] };
    const add = (table: string, fields: Record<string, unknown>) => {
      const _id = `${table}_${Math.floor(random() * 2 ** 48).toString(36)}`;
      rows.set(_id, { table, doc: { _id, ...fields } });
      ids[table]!.push(_id);
    };
    const pick = (table: string) => ids[table]![Math.floor(random() ** 3 * ids[table]!.length)]!; // a few big groups
    for (let i = 0; i < 40 + random() * 200; i++) add("orders", {});
    for (let i = 0; i < 400; i++) add("lines", { order: pick("orders") });
    for (let i = 0; i < 400; i++) add("notes", { line: pick("lines") });
    for (const { table, doc } of [...rows.values()]) if (table !== "notes" && random() < 0.05) rows.delete(doc._id);
    return { rows, random };
  }
  const { manifest } = shop();

  test("no cut separates a row from its parent, and the ranges weigh about the same", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { rows, random } = forest(seed);
      const get = (_: string, id: string) => rows.get(id)?.doc;
      const weights = new Map<string, number>();
      for (const { table, doc } of rows.values()) {
        const root = groupRoot(manifest, table, doc, get);
        weights.set(root, (weights.get(root) ?? 0) + 1 + Math.floor(random() * 5));
      }
      const parts = 1 + Math.floor(random() * 8);
      const cuts = planCuts([...weights].map(([root, w]) => [groupToken(root), w] as const), parts);
      expect(cuts.length).toBeLessThan(parts);
      expect(cuts).toEqual([...new Set(cuts)].sort((a, b) => a - b));
      const range = (table: string, doc: Record<string, unknown>) => rangeOf(cuts, groupToken(groupRoot(manifest, table, doc, get)));
      for (const { table, doc } of rows.values()) {
        const parent = rows.get(String(doc.order ?? doc.line));
        if (parent) expect(range(table, doc), `seed ${seed}`).toBe(range(parent.table, parent.doc));
      }
      // Rows whose parent is gone stay with their siblings.
      const orphans = new Map<unknown, Set<number>>();
      for (const { table, doc } of rows.values()) {
        const parent = doc.order ?? doc.line;
        if (parent && !rows.has(String(parent))) orphans.set(parent, (orphans.get(parent) ?? new Set()).add(range(table, doc)));
      }
      for (const ranges of orphans.values()) expect(ranges.size).toBe(1);
      const load = Array.from({ length: cuts.length + 1 }, () => 0);
      for (const [root, w] of weights) load[rangeOf(cuts, groupToken(root))]! += w;
      const [total, heaviest] = [load.reduce((a, b) => a + b, 0), Math.max(...weights.values())];
      expect(Math.max(...load), `seed ${seed}`).toBeLessThanOrEqual(total / parts + 2 * heaviest);
      expect(Math.min(...load)).toBeGreaterThan(0);
    }
  });

  test("one token is never cut, however heavy", () => {
    expect(planCuts([[5, 1e9]], 8)).toEqual([]);
    expect(planCuts([[5, 5e8], [5, 5e8]], 8)).toEqual([]);
    expect(planCuts([], 8)).toEqual([]);
    expect(planCuts([[9, 1], [5, 1e9]], 8)).toEqual([9]);
    expect(planCuts([[1, 1], [2, 1], [3, 1], [1, 1]], 2)).toEqual([2]);
    expect(() => planCuts([[1, 1]], 0)).toThrow(/parts/);
    expect(() => planCuts([[1, NaN]], 2)).toThrow(/weight/);
  });

  test("many small groups are shared out evenly", () => {
    for (const parts of [2, 3, 7, 8]) {
      const cuts = planCuts(Array.from({ length: 1000 }, (_, token) => [token, 1] as const), parts);
      const load = Array.from({ length: parts }, () => 0);
      for (let token = 0; token < 1000; token++) load[rangeOf(cuts, token)]!++;
      expect(Math.max(...load) - Math.min(...load), `${parts} parts: ${load}`).toBeLessThanOrEqual(2);
    }
  });

  test("a deleted row in the middle gives the rows below another root, so they are found by the token of their insert", () => {
    const docs = new Map<string, Record<string, unknown>>([["o1", { _id: "o1" }], ["l1", { _id: "l1", order: "o1" }], ["n1", { _id: "n1", line: "l1" }]]);
    const root = () => groupRoot(manifest, "notes", docs.get("n1")!, (_, id) => docs.get(id));
    const given = groupToken(root());
    expect([root(), given]).toEqual(["o1", groupToken("o1")]);
    docs.delete("l1");
    expect(root()).toBe("l1");
    expect(groupToken(root())).not.toBe(given);
    // A cut between the two would lose a note that is looked for by its root of now.
    const cuts = [Math.max(given, groupToken(root()))];
    expect(rangeOf(cuts, groupToken(root()))).not.toBe(rangeOf(cuts, given));
  });
});
