// Convex ids whose table number the shard does not know (#803, src/foreignIds.ts "Unknown numbers"): a shard made after the
// import, or one the import had nothing for. It learns a number from the rows of `.replicated()` tables that carry it; until then
// the id is a possible one with no document. Nothing of it may be read as another table's, and a query that found nothing runs again
// when the copy arrives.
import { describe, expect, test } from "vitest";
import {
  composeApp,
  createEngine,
  defineApp,
  defineComponent,
  defineSchema,
  defineShard,
  defineTable,
  defineTriggers,
  anyComponents,
  componentBuilders,
  localSchema,
  makeConvexId,
  makeId,
  mutationGeneric,
  queryGeneric,
  replicaApplyFunction,
  replicatedSnapshot,
  REPLICATED_SOURCE,
  runLocalMutation,
  runLocalQuery,
  overlayReader,
  seededRandom,
  v,
  type Doc,
  type LocalReader,
  type ReplicaApplyArgs,
  type RowChange,
  type SchemaDefinition,
} from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const PLANS = 10_001;
const CUSTOMERS = 10_002;
const RATES = 10_003;
const rnd = seededRandom(803);
const planId = () => makeConvexId(PLANS, rnd);
const customerId = () => makeConvexId(CUSTOMERS, rnd);
const T0 = 1_700_000_000_000;

const tables = {
  plans: defineTable({ name: v.string() }).index("by_name", ["name"]).replicated(),
  // A copied row that names a document of a table that is not copied.
  rates: defineTable({ owner: v.id("customers"), rate: v.number() }).replicated(),
  customers: defineTable({ name: v.string() }),
  orders: defineTable({ plan: v.id("plans"), note: v.optional(v.string()) })
    .index("by_plan", ["plan"])
    .aggregate("per_plan", { by: ["plan"], count: true }),
};
const schema = defineSchema({ tables, shards: { org: defineShard({ key: v.string() }) } });

type Db = any;
const q = (handler: (ctx: any, a: any) => unknown, args: any = { id: v.optional(v.any()) }, returns?: any) => queryGeneric({ args, handler, ...(returns ? { returns } : {}) } as any) as any;
const m = (handler: (ctx: any, a: any) => unknown, args: any = { a: v.optional(v.any()) }) => mutationGeneric({ args, handler } as any) as any;

function open(shard: string, o: { schema?: SchemaDefinition<any, any>; functions?: any; triggers?: any; driver?: ReturnType<typeof createNodeSqliteDriver> } = {}) {
  const s = o.schema ?? schema;
  const driver = o.driver ?? createNodeSqliteDriver();
  let clock = T0;
  const engine = createEngine({
    schema: s, driver, now: () => (clock += 1), shardName: () => shard, storage: { shard: () => shard }, ...(o.triggers ? { triggers: o.triggers } : {}),
    functions: { "_ember:replicaApply": replicaApplyFunction(() => s.manifest), ...o.functions },
  });
  engine.migrate();
  return {
    driver, engine,
    map: () => engine.importer.describe().foreignIds,
    sql: (x: string, ...p: any[]) => driver.exec(x, ...p).rows,
    tx: <R>(f: (db: Db) => R): R => engine.runMutation(m(({ db }) => f(db)), {}).value as R,
    read: (f: (db: Db) => unknown) => engine.runQuery(q(({ db }) => f(db)), {}) as { value: any; readSet: any },
    apply: (args: Partial<ReplicaApplyArgs>) => engine.runMutation("_ember:replicaApply", { source: REPLICATED_SOURCE, ...args }) as { value: any; changes: RowChange[] },
  };
}
type World = ReturnType<typeof open>;
const plan = (id: string, name = "pro") => ({ _id: id, _creationTime: T0, name });
const upsert = (seq: number, table: string, doc: Record<string, unknown>) => ({ seq, table, id: String(doc._id), op: "upsert" as const, doc });
const whole = (rows: Array<{ table: string; doc: Record<string, unknown> }>, cut = 9): Partial<ReplicaApplyArgs> => ({ snapshot: { id: `s${cut}`, first: true, rows: rows.map((r) => ({ table: r.table, id: String(r.doc._id), doc: r.doc })), end: { cut } } }) as never;
const err = (f: () => unknown): { code: string; message: string; data?: any } => {
  try {
    f();
  } catch (e) {
    return e as never;
  }
  throw new Error("it did not throw");
};

describe("the applier learns the numbers of the rows it writes", () => {
  const ways: Record<string, (id: string) => Partial<ReplicaApplyArgs>> = {
    "a delta": (id) => ({ prev: 0, rows: [upsert(1, "plans", plan(id))] }),
    "a snapshot": (id) => whole([{ table: "plans", doc: plan(id) }]),
    "a pull": (id) => ({ pull: { tl: ["t1"], g: "g", prev: 0, seq: 3, rows: [], snapshot: { seq: 3, rows: [{ table: "plans", id, doc: plan(id) }] } } }) as never,
  };
  test.each(Object.entries(ways))("%s, in a shard no import wrote to", (_, args) => {
    const w = open("org:new");
    const id = planId();
    expect(w.map()).toBeNull();
    w.apply(args(id));
    expect(w.map()).toEqual({ convex: { [PLANS]: "plans" } });
    expect(w.read((db) => [db.get(id), db.get("plans", id)]).value).toMatchObject([{ name: "pro" }, { name: "pro" }]);
    // It is known from here on, also by an engine that starts over the same storage.
    for (const x of [w, open("org:new", { driver: w.driver })]) {
      expect(x.read((db) => [db.normalizeId("plans", id), db.normalizeId("customers", id)]).value).toEqual([id, null]);
      expect(err(() => x.tx((db) => db.get("customers", id))).message).toMatch(/is not an id of customers/);
    }
  });

  test("a second delivery writes the map no more, and rows with Ember ids never do", () => {
    const w = open("org:new");
    const writes: string[] = [];
    const exec = w.driver.exec.bind(w.driver);
    (w.driver as any).exec = (s: string, ...p: any[]) => (p.includes("foreign_ids") && /^\s*INSERT/i.test(s) && writes.push(s), (exec as any)(s, ...p));
    w.apply({ prev: 0, rows: [upsert(1, "plans", plan(makeId("plans", T0, rnd)))] });
    expect(writes).toHaveLength(0);
    w.apply({ prev: 1, rows: [upsert(2, "plans", plan(planId())), upsert(3, "plans", plan(planId()))] });
    expect(writes).toHaveLength(1);
    w.apply({ prev: 3, rows: [upsert(4, "plans", plan(planId()))] });
    expect(writes).toHaveLength(1);
  });

  test("a delivery that fails keeps nothing of what it learned, not in the engine's memory either", () => {
    const w = open("org:new");
    const id = planId();
    const bad = { prev: 0, rows: [upsert(1, "plans", plan(id)), upsert(2, "plans", { _id: planId(), _creationTime: T0, name: 7 })] };
    expect(err(() => w.apply(bad)).message).toMatch(/name/);
    expect(w.map()).toBeNull();
    // The next one writes it: had the memory kept the number, the storage would never have it.
    w.apply({ prev: 0, rows: [upsert(1, "plans", plan(id))] });
    expect(w.map()).toEqual({ convex: { [PLANS]: "plans" } });
  });

  test.each(Object.entries(ways))("%s with an id in it that this shard knows as another table's: written as it is, and the rows after it", (_, args) => {
    const s = defineSchema({ tables: { ...tables, plans: defineTable({ name: v.string(), customer: v.optional(v.id("customers")), either: v.optional(v.union(v.id("customers"), v.null())) }).replicated() }, shards: schema.shards });
    // (Its trigger's own writes are checked as ever.)
    const seen: unknown[] = [];
    const trigger = defineTriggers({
      plans: (ctx: any, c: any) => {
        try {
          ctx.db.insert("rates2", { owner: c.newDoc.customer });
        } catch (e) {
          seen.push((e as Error).message);
        }
      },
    } as never);
    const w = open("org:new", { schema: defineSchema({ tables: { ...s.tables, rates2: defineTable({ owner: v.id("customers") }) }, shards: s.shards }), triggers: trigger });
    w.engine.importer.begin({ foreignIds: { convex: { [RATES]: "rates", [CUSTOMERS]: "customers" } }, tables: ["customers"] });
    const [id, wrong] = [planId(), makeConvexId(RATES, rnd)];
    const given = args(id) as any;
    for (const r of [...(given.rows ?? []), ...(given.snapshot?.rows ?? []), ...(given.pull?.snapshot.rows ?? [])]) Object.assign(r.doc, { customer: wrong, either: wrong });
    w.apply(given);
    expect(w.read((db) => db.get(id)).value).toMatchObject({ name: "pro", customer: wrong, either: wrong });
    expect(seen).toEqual([`Document for rates2 is invalid: owner: Expected Id<"customers">, got an id of rates`]);
    // An Ember id of another table is refused, as ever.
    expect(err(() => w.apply(whole([{ table: "plans", doc: { ...plan(id), customer: makeId("orders", T0, rnd) } }]))).message).toMatch(/got an id of orders/);
  });

  test("a number of another table: refused with the number and both tables, and the map stays", () => {
    const w = open("org:old");
    w.engine.importer.begin({ foreignIds: { convex: { [PLANS]: "customers" } }, tables: ["customers"] });
    const id = planId();
    for (const args of [whole([{ table: "plans", doc: plan(id) }]), { prev: 0, rows: [upsert(1, "plans", plan(id))] }]) {
      const e = err(() => w.apply(args));
      expect(e).toMatchObject({ code: "ValidationError", data: { number: PLANS, here: "customers", source: "plans" } });
      expect(e.message).toContain(`${id} is not an id of plans: table number ${PLANS} is customers in this shard and plans in ${REPLICATED_SOURCE}`);
    }
    expect(w.map()).toEqual({ convex: { [PLANS]: "customers" } });
    expect(w.read((db) => db.query("plans").collect()).value).toEqual([]);
  });

  test("an import after it brings the rest of the map, or is refused when it names the number otherwise", () => {
    const w = open("org:new");
    w.apply(whole([{ table: "plans", doc: plan(planId()) }]));
    expect(err(() => w.engine.importer.begin({ foreignIds: { convex: { [PLANS]: "customers" } }, tables: ["customers"] })).message).toMatch(/10001/);
    w.engine.importer.begin({ foreignIds: { convex: { [PLANS]: "plans", [CUSTOMERS]: "customers" } }, tables: ["customers"] });
    expect(w.map()).toEqual({ convex: { [PLANS]: "plans", [CUSTOMERS]: "customers" } });
  });

  test("what global:main sends after an import reaches a shard made later, with the ids inside its rows", () => {
    const main = open(REPLICATED_SOURCE);
    main.engine.importer.begin({ foreignIds: { convex: { [PLANS]: "plans", [CUSTOMERS]: "customers", [RATES]: "rates" } }, tables: ["plans", "customers", "rates"] });
    const [p, c, r] = [planId(), customerId(), makeConvexId(RATES, rnd)];
    main.engine.importer.documents("plans", [plan(p)]);
    main.engine.importer.documents("customers", [{ _id: c, _creationTime: T0, name: "one" }]);
    main.engine.importer.documents("rates", [{ _id: r, _creationTime: T0, owner: c, rate: 2 }]);
    main.engine.importer.finish();
    const rows = replicatedSnapshot((s, ...x) => main.driver.exec(s, ...x).rows as never, schema.manifest, "org");
    const w = open("org:new");
    w.apply({ snapshot: { id: "s", first: true, rows, end: { cut: 1 } } } as never);
    // `customers` is not copied: its number stays unknown here, and the copy that names one of them is accepted.
    expect(w.map()).toEqual({ convex: { [PLANS]: "plans", [RATES]: "rates" } });
    expect(w.read((db) => db.get("rates", r)).value).toMatchObject({ owner: c });
    expect(w.read((db) => db.get(db.get("rates", r).owner)).value).toBeNull();
  });
});

describe("point 1: no other way in brings a document with an unknown number", () => {
  test("an insert that gives the id refuses a Convex id, known or not", () => {
    const w = open("org:new");
    expect(err(() => w.tx((db) => db.insert("customers", { name: "x" }, { id: customerId() })))).toMatchObject({ code: "ValidationError" });
    w.engine.importer.begin({ foreignIds: { convex: { [CUSTOMERS]: "customers" } }, tables: ["customers"] });
    expect(err(() => w.tx((db) => db.insert("customers", { name: "x" }, { id: customerId() })))).toMatchObject({ code: "ValidationError" });
  });

  test("an import refuses a row whose own number it was not told, and takes ids inside a row that nobody here knows", () => {
    const w = open("org:new");
    w.engine.importer.begin({ tables: ["customers", "orders"] });
    const lost = { _id: customerId(), _creationTime: T0, name: "x" };
    expect(w.engine.importer.documents("customers", [lost])).toMatchObject({ written: 0, invalid: [{ id: lost._id, message: expect.stringMatching(/missing from the table-number map/) }] });
    const order = { _id: makeId("orders", T0, rnd), _creationTime: T0, plan: planId() };
    expect(w.engine.importer.documents("orders", [order])).toMatchObject({ written: 1, invalid: [] });
    // With the number known, as ever: the field and both tables.
    w.engine.importer.begin({ foreignIds: { convex: { [CUSTOMERS]: "customers" } }, tables: ["customers"] });
    expect(w.engine.importer.documents("orders", [{ ...order, plan: customerId() }]).invalid[0]!.message).toMatch(/plan.*Expected Id<"plans">, got an id of customers/);
  });

  test("a new shard's own export restores into another: its rows with their ids, and the ids of unknown numbers inside them", () => {
    const from = open("org:a");
    const p = planId();
    from.apply(whole([{ table: "plans", doc: plan(p) }]));
    const mine = from.tx((db) => [db.insert("orders", { plan: p }), db.insert("orders", { plan: makeConvexId(20_000, rnd) })]);
    const seen = from.engine.importer.describe();
    // (Copies are left to their source, as `ember import ember` does.)
    const own = seen.tables.map((t) => t.name).filter((t) => !schema.manifest.tables[t]!.replicated);
    const to = open("org:b");
    to.engine.importer.begin({ ...(seen.foreignIds ? { foreignIds: seen.foreignIds } : {}), tables: own });
    for (const t of own) {
      const { docs } = from.engine.importer.page(t, 0);
      expect(to.engine.importer.documents(t, docs as never)).toMatchObject({ written: docs.length, invalid: [] });
    }
    to.engine.importer.finish();
    expect(to.map()).toEqual(seen.foreignIds);
    expect(to.read((db) => db.query("orders").collect().map((o: Doc) => o._id)).value).toEqual(mine);
    for (const t of own) expect(to.engine.importer.hash(t, 0)).toEqual(from.engine.importer.hash(t, 0));
  });
});

describe("an unknown number in the app's functions", () => {
  const byId = q((ctx, a) => ctx.db.get(a.id), { id: v.id("plans") });
  const echo = q((_ctx, a) => a.id, { id: v.string() }, v.id("plans"));

  test("accepted as an argument, in a document and in a result; a known number of another table is refused as an argument and in a document", () => {
    const w = open("org:new");
    const id = planId();
    expect(w.engine.runQuery(byId, { id }).value).toBeNull();
    expect(w.engine.runQuery(echo, { id }).value).toBe(id);
    const order = w.tx((db) => db.insert("orders", { plan: id }));
    w.tx((db) => db.patch(order, { note: "kept" }));
    expect(w.read((db) => db.query("orders").withIndex("by_plan", (x: any) => x.eq("plan", id)).collect()).value).toMatchObject([{ plan: id, note: "kept" }]);
    expect(w.read((db) => db.aggregate("orders", "per_plan").get([id])).value).toMatchObject({ count: 1 });
    // Not every string: one that no Convex deployment makes is still no id.
    for (const bad of ["nope", `${id}!`, "zz_123"]) expect(() => w.engine.runQuery(byId, { id: bad })).toThrow(/Expected Id<"plans">/);

    w.engine.importer.begin({ foreignIds: { convex: { [PLANS]: "customers" } }, tables: ["customers"] });
    const other = /Expected Id<"plans">, got an id of customers/;
    expect(() => w.engine.runQuery(byId, { id })).toThrow(other);
    // Not in a result: the value may be one that was stored before the number was known.
    expect(w.engine.runQuery(echo, { id }).value).toBe(id);
    for (const mine of [order, "nope"]) expect(() => w.engine.runQuery(echo, { id: mine })).toThrow(/Expected Id<"plans">/);
    expect(() => w.tx((db) => db.insert("orders", { plan: id }))).toThrow(other);
  });

  test("reads find nothing and writes are NotFound, with the table named or not, and fire no trigger", () => {
    const fired: string[] = [];
    const w = open("org:new", { triggers: defineTriggers({ plans: () => void fired.push("plans"), customers: () => void fired.push("customers") } as never) });
    const id = planId();
    expect(w.tx((db) => [db.get(id), db.get("plans", id), db.get("customers", id)])).toEqual([null, null, null]);
    const ops: Array<(db: Db) => unknown> = [
      (db) => db.patch(id, { name: "x" }), (db) => db.replace(id, { name: "x" }), (db) => db.delete(id),
      (db) => db.patch("customers", id, { name: "x" }), (db) => db.replace("customers", id, { name: "x" }), (db) => db.delete("customers", id),
    ];
    for (const op of ops) expect(err(() => w.tx(op))).toMatchObject({ code: "NotFound" });
    expect(fired).toEqual([]);
  });

  test("normalizeId gives the id back, for a table there is", () => {
    const w = open("org:new");
    const id = planId();
    expect(w.read((db) => [db.normalizeId("plans", id), db.normalizeId("customers", id), db.normalizeId("nope", id), db.normalizeId("plans", "nope"), db.normalizeId("plans", 3)]).value).toEqual([id, id, null, null, null]);
  });

  test("point 2: a query that found nothing runs again when the copy arrives, and only then", () => {
    const w = open("org:new");
    const [id, other] = [planId(), planId()];
    const watched = [w.read((db) => db.get(id)), w.read((db) => db.get("plans", id)), w.read((db) => db.normalizeId("customers", id))];
    expect(watched.map((x) => x.value)).toEqual([null, null, id]);
    // (The first delivery tells the number, which is an answer too: the test below. The queries above asked before it.)
    w.apply({ prev: 0, rows: [upsert(1, "plans", plan(planId()))] });
    const unrelated = w.apply({ prev: 1, rows: [upsert(2, "plans", plan(other))] }).changes;
    for (const x of watched) expect(w.engine.matches(x.readSet, unrelated)).toBe(false);
    const changes = w.apply({ prev: 2, rows: [upsert(3, "plans", plan(id))] }).changes;
    for (const x of watched) expect(w.engine.matches(x.readSet, changes)).toBe(true);
    expect(w.read((db) => db.get(id)).value).toMatchObject({ name: "pro" });
    expect(w.read((db) => db.normalizeId("customers", id)).value).toBeNull();
  });

  test("point 5: a stored id of an unknown number that turns out to be another table's: the next write names the field and both tables", () => {
    const w = open("org:new", { schema: defineSchema({ tables: { ...tables, orders: defineTable({ customer: v.id("customers"), note: v.optional(v.string()) }) }, shards: schema.shards }) });
    const id = planId();
    const order = w.tx((db) => db.insert("orders", { customer: id }));
    w.apply({ prev: 0, rows: [upsert(1, "plans", plan(planId()))] });
    expect(w.read((db) => db.get(order)).value).toMatchObject({ customer: id });
    expect(err(() => w.tx((db) => db.patch(order, { note: "x" })))).toMatchObject({ code: "ValidationError", message: 'Document for orders is invalid: customer: Expected Id<"customers">, got an id of plans' });
    // A list that says what it returns still has it (a result, and the rows of `ctx.db.sql`); what names its table does not.
    const row = v.object({ _id: v.id("orders"), customer: v.id("customers") });
    const list = q(({ db }) => db.query("orders").collect().map((o: Doc) => ({ _id: o._id, customer: o.customer })), {}, v.array(row));
    expect(w.engine.runQuery(list, {}).value).toEqual([{ _id: order, customer: id }]);
    expect(w.read((db) => db.sql(row)`SELECT _id, customer FROM orders`).value).toEqual([{ _id: order, customer: id }]);
    expect(() => w.read((db) => db.get("customers", id))).toThrow(/is not an id of customers/);
    // Out of it: the write that gives the field a value that is one of its table.
    w.tx((db) => db.patch(order, { customer: db.insert("customers", { name: "c" }), note: "x" }));
  });

  test("the same in a union field: the write names the id's table and the ones the field takes", () => {
    const either = v.union(v.id("customers"), v.id("rates"), v.null());
    const w = open("org:new", { schema: defineSchema({ tables: { ...tables, orders: defineTable({ who: either, many: v.optional(v.array(either)) }) }, shards: schema.shards }) });
    const id = planId();
    const order = w.tx((db) => db.insert("orders", { who: id }));
    w.apply({ prev: 0, rows: [upsert(1, "plans", plan(planId()))] });
    const says = 'Value matches no member of the union (string): an id of plans, expected Id<"customers"> or Id<"rates">';
    expect(err(() => w.tx((db) => db.patch(order, { many: [] }))).message).toBe(`Document for orders is invalid: who: ${says}`);
    expect(err(() => w.tx((db) => db.patch(order, { who: null, many: [id] }))).message).toBe(`Document for orders is invalid: many[0]: ${says}`);
    // (No id at all: as ever.)
    expect(err(() => w.tx((db) => db.patch(order, { who: "x" }))).message).toBe("Document for orders is invalid: who: Value matches no member of the union (string)");
  });

  test("a query that asked about an id's table runs again when another row tells it, once for each number", () => {
    const w = open("org:new");
    const id = planId();
    const asked = [w.read((db) => db.normalizeId("customers", id)), w.read((db) => db.get("customers", id))];
    const other = w.read((db) => db.normalizeId("customers", customerId()));
    expect(asked.map((x) => x.value)).toEqual([id, null]);
    const { changes } = w.apply({ prev: 0, rows: [upsert(1, "plans", plan(planId()))] });
    for (const x of asked) expect(w.engine.matches(x.readSet, changes)).toBe(true);
    expect(w.engine.matches(other.readSet, changes)).toBe(false);
    expect(w.read((db) => db.normalizeId("customers", id)).value).toBeNull();
    const again = w.apply({ prev: 1, rows: [upsert(2, "plans", plan(planId()))] }).changes;
    for (const x of asked) expect(w.engine.matches(x.readSet, again)).toBe(false);
  });

  test("the answer from before the shard learned the number is known to be another one, by the read of the query as it runs now", () => {
    const w = open("org:new");
    const [id, own] = [planId(), planId()];
    const { changes } = w.apply({ prev: 0, rows: [upsert(1, "plans", plan(own))] });
    const caught = (db: Db) => {
      try {
        return db.get("customers", id);
      } catch {
        return "another table's";
      }
    };
    // Its number is known: null, the id, a throw that the function catches.
    for (const ask of [(db: Db) => db.normalizeId("customers", id), (db: Db) => db.normalizeId("plans", id), caught]) expect(w.engine.matches(w.read(ask).readSet, changes)).toBe(true);
    // An Ember id has no number.
    expect(w.engine.matches(w.read((db) => db.normalizeId("customers", "customers_x")).readSet, changes)).toBe(false);
  });

  test("the number is read once for each run, however many ids have it", () => {
    const w = open("org:new");
    const numbers = (readSet: readonly { table: string }[]) => readSet.filter((r) => r.table === "_foreign_ids").length;
    const many = Array.from({ length: 50 }, planId);
    const ask = (db: Db) => [...many, customerId()].forEach((id) => (db.get(id), db.normalizeId("customers", id)));
    expect(numbers(w.read(ask).readSet)).toBe(2);
    w.apply({ prev: 0, rows: [upsert(1, "plans", plan(planId()))] });
    expect(numbers(w.read((db) => many.forEach((id) => db.normalizeId("customers", id))).readSet)).toBe(1);
  });

  test("ctx.db.sql takes it as a value of its column, known as another table's or not", () => {
    const w = open("org:new");
    const id = planId();
    const order = w.tx((db) => db.insert("orders", { plan: id }));
    const found = () => w.read((db) => db.sql(v.object({ _id: v.id("orders"), plan: v.id("plans") }))`SELECT _id, plan FROM orders WHERE plan = ${id}`).value;
    expect(found()).toEqual([{ _id: order, plan: id }]);
    w.engine.importer.begin({ foreignIds: { convex: { [PLANS]: "customers" } }, tables: ["customers"] });
    expect(found()).toEqual([{ _id: order, plan: id }]);
    expect(() => w.read((db) => db.sql(v.object({ _id: v.id("plans") }))`SELECT _id FROM orders`)).toThrow(/Expected Id<"plans">, got an id of orders/);
  });

  test("a table turned into a union table: a stored id of an unknown number is one of its variants, a known other one is not", () => {
    const union = defineSchema({ tables: { ...tables, orders: defineTable(v.union(v.object({ kind: v.literal("a"), plan: v.id("plans") }), v.object({ kind: v.literal("b"), n: v.number() })) as any) }, shards: schema.shards });
    const before = defineSchema({ tables: { ...tables, orders: defineTable({ kind: v.union(v.literal("a"), v.literal("b")), plan: v.id("plans") }) }, shards: schema.shards });
    for (const known of [false, true]) {
      const w = open("org:new", { schema: before });
      w.tx((db) => db.insert("orders", { kind: "a", plan: planId() }));
      if (known) w.engine.importer.begin({ foreignIds: { convex: { [PLANS]: "customers" } }, tables: ["customers"] });
      const deploy = () => open("org:new", { schema: union, driver: w.driver });
      if (known) expect(deploy).toThrow();
      else expect(deploy().read((db) => db.query("orders").collect()).value).toHaveLength(1);
    }
  });
});

describe("a component's scope", () => {
  const cs = defineSchema({ tables: { cards: defineTable({ next: v.optional(v.id("cards")) }).replicated() } });
  const cb = componentBuilders<any>();
  const box = defineComponent({
    name: "box",
    schema: cs,
    functions: {
      lib: {
        get: cb.query({ args: { id: v.id("cards") }, handler: (ctx: any, { id }: any) => ctx.db.get(id) } as any),
        ask: cb.query({ args: { id: v.string() }, handler: (ctx: any, { id }: any) => [ctx.db.normalizeId("cards", id), ctx.db.get(id)] } as any),
        put: cb.mutation({ args: { next: v.any() }, handler: (ctx: any, { next }: any) => ctx.db.insert("cards", { next }) } as any),
      },
    },
  });

  test("a foreign id is none of its tables', known or not: no import writes there", () => {
    const c = (anyComponents as any).box.lib;
    const fns = { t: { get: q((ctx, a) => ctx.runQuery(c.get, a), { id: v.string() }), ask: q((ctx, a) => ctx.runQuery(c.ask, a), { id: v.string() }), put: m((ctx, a) => ctx.runMutation(c.put, a), { next: v.any() }) } };
    const composed = composeApp({ schema, functions: fns, app: defineApp().use(box) });
    const at = (shard: string) => open(shard, { schema: composed.schema, functions: composed.functions });
    const w = at("org:new");
    const id = planId();
    expect(() => w.engine.runQuery("t:get", { id })).toThrow(/Expected Id<"cards">, got an id of no table/);
    expect(w.engine.runQuery("t:ask", { id }).value).toEqual([null, null]);
    expect(() => at(REPLICATED_SOURCE).engine.runMutation("t:put", { next: id })).toThrow(/got an id of no table/);
    // A copy of a component's table never has one either.
    expect(err(() => w.apply({ prev: 0, rows: [upsert(1, "box$cards", { _id: id, _creationTime: T0 })] })).message).toMatch(/is not an id of box\$cards/);
    expect(w.map()).toBeNull();
  });
});

describe("a run on the client", () => {
  const ls = localSchema(schema.manifest);
  const byId = q((ctx, a) => [ctx.db.get(a.id), ctx.db.get("customers", a.id), ctx.db.normalizeId("plans", a.id)], { id: v.id("plans") });
  const empty: LocalReader = { scan: () => [], get: () => null };

  test("with the shard's map, a number that is not in it is the shard's answer too: nothing, and watched", () => {
    const id = planId();
    for (const foreignIds of [undefined, { convex: { [CUSTOMERS]: "customers" } }]) {
      const r = runLocalQuery(byId, { id }, { schema: ls, reader: empty, ...(foreignIds ? { foreignIds } : {}) });
      expect(r.value).toEqual([null, null, id]);
      expect(r.readSet.some((x: any) => x.table === "plans" && x.index === "by_id")).toBe(true);
    }
    expect(() => runLocalQuery(byId, { id }, { schema: ls, reader: empty, foreignIds: { convex: { [PLANS]: "customers" } } })).toThrow(/Expected Id<"plans">/);
  });

  test("a mutation stores it, and finds no document of it", () => {
    const id = planId();
    const run = (f: (db: Db) => unknown) => runLocalMutation(m(({ db }) => f(db)), {}, { schema: ls, reader: overlayReader(empty, ls), foreignIds: { convex: { [CUSTOMERS]: "customers" } } } as never);
    expect(() => run((db) => db.insert("orders", { plan: id }))).not.toThrow();
    expect(() => run((db) => db.insert("orders", { plan: customerId() }))).toThrow(/Expected Id<"plans">/);
    expect(err(() => run((db) => db.patch(id, { name: "x" })))).toMatchObject({ code: "NotFound" });
  });
});
