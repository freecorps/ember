// `.retain({ hot, by, where })` (#222, docs/design/cold-tier.md §7.2): what a declaration may say, and that nothing changes a
// row that is old enough to leave the shard, nor a row of its group.
import { describe, expect, test } from "vitest";
import { compareBytes, encodeKey } from "@freecorps/ember-values";
import { composeApp, createEngine, defineApp, defineComponent, defineSchema, defineShard, defineTable, defineProjection, defineTriggers, defineTxnState, v, writeRetained, type SchemaDefinition } from "../src/index.ts";
import { retainRule } from "../src/retain.ts";
import { fieldOf } from "../src/layout.ts";
import { fresh, prng } from "./fixtures.ts";

const DAY = 86_400_000;
const NOW = 1_700_000_000_000;
const shards = { org: defineShard({ key: v.string() }) };
const orders = () =>
  defineTable({ org: v.string(), status: v.string(), closedAt: v.optional(v.number()), n: v.optional(v.number()) }).shard("org", "org").index("by_status_closed", ["status", "closedAt"]);
const retained = { hot: "30d", by: "closedAt", where: { status: "closed" } } as const;
const shop = defineSchema({
  shards,
  tables: {
    orders: orders().retain(retained),
    lines: defineTable({ org: v.string(), order: v.id("orders"), qty: v.number() }).shard("org", "org").within("orders", "order", { onDelete: "cascade" }),
    notes: defineTable({ org: v.string(), line: v.id("lines"), text: v.string() }).shard("org", "org").within("lines", "line"),
    carts: defineTable({ org: v.string(), n: v.number() }).shard("org", "org"),
  },
});
/** A shard whose clock stands still, at `clock.now`. */
const at = (schema: SchemaDefinition<any, any> = shop, opts: object = {}) => {
  const clock = { now: NOW };
  return Object.assign(fresh({ schema, shardName: () => "org:a", now: () => clock.now, ...opts }), { clock });
};
const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "written";
};
const FROZEN = "RetainedRowImmutable";
const closed = (age: number, more: object = {}) => ({ org: "a", status: "closed", closedAt: NOW - age, ...more });
/** An open order with a line and its note, then closed `age` ago. */
function group(t: ReturnType<typeof at>, age: number) {
  const order = t.insert("orders", { org: "a", status: "open" });
  const line = t.insert("lines", { org: "a", order, qty: 1 });
  const note = t.insert("notes", { org: "a", line, text: "x" });
  t.patch(order, { status: "closed", closedAt: NOW - age });
  return { order, line, note };
}

describe("a declaration", () => {
  const T = () => defineTable({ status: v.string(), at: v.number(), tags: v.array(v.string()), maybe: v.union(v.string(), v.number()) }).index("by_status_at", ["status", "at"]).index("by_at", ["at"]);
  const one = (o: any, table: () => any = T) => () => defineSchema({ tables: { t: table().retain(o) } });
  const parent = () => defineTable({ at: v.number() }).index("by_at", ["at"]);
  const child = () => defineTable({ p: v.id("p"), n: v.number() }).within("p", "p");
  const under = (o: any, c: any) => () => defineSchema({ tables: { p: parent().retain({ hot: "1d", by: "at", ...o }), c } });
  test.each<[string, () => unknown, RegExp]>([
    ["no time", one({ by: "at" }), /hot is a time above zero/],
    ["a time in words", one({ hot: "a month", by: "at" }), /hot is a time above zero/],
    ["a time of zero", one({ hot: "0d", by: "at" }), /hot is a time above zero/],
    ["a negative time", one({ hot: -1, by: "at" }), /hot is a time above zero/],
    ["an endless time", one({ hot: Infinity, by: "at" }), /hot is a time above zero/],
    ["no by", one({ hot: "1d" }), /by is a field name/],
    ["an unknown option", one({ hot: "1d", by: "at", when: () => true }), /unknown option when/],
    ["no options", one(undefined), /expects \{ hot, by, where\? \}/],
    ["an unknown field", one({ hot: "1d", by: "closed" }), /closed is not a field of the table/],
    ["a field that is no number", one({ hot: "1d", by: "status" }), /status must be v\.number\(\)/],
    ["a field that may be a string", one({ hot: "1d", by: "maybe" }), /maybe must be v\.number\(\)/],
    ["an unknown field in where", one({ hot: "1d", by: "at", where: { state: "x" } }), /where\.state is not a field/],
    ["a value that the field cannot have", one({ hot: "1d", by: "at", where: { status: 1 } }), /where\.status is not a value/],
    ["undefined in where", one({ hot: "1d", by: "at", where: { status: undefined } }), /where\.status is not a value/],
    ["by in where", one({ hot: "1d", by: "at", where: { at: 1 } }), /where names at/],
    ["where that is no object", one({ hot: "1d", by: "at", where: ["status"] }), /where is an object/],
    ["another aggregates", one({ hot: "1d", by: "at", aggregates: "all" }), /aggregates is "hot"/],
    ["no index", one({ hot: "1d", by: "_creationTime", where: { tags: ["x"] } }), /needs an index over \["tags", "_creationTime"\]/],
    ["an index in another order", one({ hot: "1d", by: "at" }, () => defineTable({ status: v.string(), at: v.number() }).index("x", ["status", "at"])), /needs an index over \["at"\]/],
    ["a sparse index", one({ hot: "1d", by: "at" }, () => defineTable({ at: v.number(), x: v.optional(v.string()) }).index("x", ["at", "x"], { sparse: true })), /needs an index over \["at"\], not sparse/],
    ["an encrypted by", one({ hot: "1d", by: "at" }, () => defineTable({ org: v.string(), at: v.number() }).e2ee({ mode: "optional", scope: "org", fields: ["at"] })), /at is encrypted/],
    ["an encrypted where", one({ hot: "1d", by: "_creationTime", where: { s: "x" } }, () => defineTable({ org: v.string(), s: v.string() }).e2ee({ mode: "optional", scope: "org", fields: ["s"] })), /s is encrypted/],
    ["a by inside an encrypted field", one({ hot: "1d", by: "secret.at" }, () => defineTable({ org: v.string(), secret: v.object({ at: v.number() }) }).e2ee({ mode: "optional", scope: "org", fields: ["secret"] })), /secret\.at is encrypted/],
    ["a replicated table", one({ hot: "1d", by: "at" }, () => T().replicated()), /replicated/],
    ["a table within another", () => defineSchema({ tables: { p: parent(), c: child().retain({ hot: "1d", by: "_creationTime" }) } }), /its rows are within p and leave with their group: declare it on p/],
    ["an aggregate", one({ hot: "1d", by: "at" }, () => T().aggregate("total", { by: [], count: true })), /the table has the aggregate total/],
    ["an aggregate further down", under({}, child().aggregate("total", { by: [], sum: ["n"] })), /c, in its group, has the aggregate total/],
    ["a global index further down", under({ aggregates: "hot" }, child().index("by_n", ["n"], { global: true })), /c, in its group, has the index by_n with \{ global: true \}/],
    ["a body in R2 further down", under({}, defineTable({ p: v.id("p"), b: v.blob() }).within("p", "p")), /c, in its group, has a v\.blob\(\) field/],
    ["two of them", () => T().retain({ hot: "1d", by: "at" }).retain({ hot: "1d", by: "at" }), /set twice/],
  ])("%s is refused", (_, build, message) => expect(build).toThrow(message));

  test("a component's table is refused", () => {
    const component = defineComponent({ name: "c", schema: defineSchema({ tables: { t: T().retain({ hot: "1d", by: "at" }) } }), functions: {} });
    expect(() => composeApp({ app: defineApp().use(component), schema: defineSchema({ tables: {} }), functions: {} } as never)).toThrow(/Component c: table t: \.retain\(\) is for the app's tables/);
  });

  test("says how long in ms, and which index finds the rows", () => {
    const manifest = (o: any, table = T) => defineSchema({ tables: { t: table().retain(o) } }).manifest.tables.t!.retain;
    expect(manifest({ hot: "30d", by: "at", where: { status: "x" } })).toEqual({ hot: 30 * DAY, by: "at", where: { status: "x" }, index: "by_status_at" });
    expect(["90m", "12h", "1.5d", "2w", "2y", 5].map((hot) => manifest({ hot, by: "at" })!.hot)).toEqual([90 * 60_000, DAY / 2, 1.5 * DAY, 14 * DAY, 730 * DAY, 5]);
    expect(manifest({ hot: 1, by: "at", where: {} })).toEqual({ hot: 1, by: "at", index: "by_at" });
    expect(manifest({ hot: 1, by: "_creationTime" })!.index).toBe("by_creation_time");
    // The time that every index ends in, and fields of `where` in another order than the index's.
    const wide = () => defineTable({ a: v.string(), b: v.string(), at: v.number() }).index("by_b_a", ["b", "a"]).index("by_b_a_at", ["b", "a", "at"]);
    expect([manifest({ hot: 1, by: "_creationTime", where: { a: "x", b: "y" } }, wide as never)!.index, manifest({ hot: 1, by: "at", where: { a: "x", b: "y" } }, wide as never)!.index]).toEqual(["by_b_a", "by_b_a_at"]);
    expect(manifest({ hot: 1, by: "at", aggregates: "hot" }, (() => T().aggregate("total", { by: [], count: true })) as never)).toMatchObject({ index: "by_at", aggregates: "hot" });
  });

  test("a projection of the group needs aggregates: \"hot\" too", () => {
    const p = defineProjection("open", { from: ["c"] as never, shard: "global", version: 1, value: v.object({ n: v.number() }), map: () => ({ n: 1 }) });
    const compose = (o: object) => () => composeApp({ app: defineApp({ projections: [p] }), schema: under(o, child())(), functions: {} } as never);
    expect(compose({})).toThrow(/Projection open: from: the rows of c leave the shard when they are old \(\.retain\(\) of p\)/);
    expect(compose({ aggregates: "hot" })).not.toThrow();
  });

  test("a schema without it has no word of it, and it changes no DDL", () => {
    expect("retain" in shop.manifest.tables.carts!).toBe(false);
    const plain = { ...shop.tables, orders: orders() };
    const t = at(defineSchema({ shards, tables: plain }));
    const ddl = () => t.sql(`SELECT name, sql FROM sqlite_master ORDER BY name`);
    const before = ddl();
    expect(createEngine({ schema: shop, driver: t.driver, now: () => NOW, shardName: () => "org:a" }).migrate()).toMatchObject({ staged: [] });
    expect(ddl()).toEqual(before);
  });
});

describe("a row old enough to leave", () => {
  const writes = (t: ReturnType<typeof at>, id: string, doc: Record<string, unknown>, field: string) => ({
    patch: code(() => t.patch(id, { [field]: doc[field] })),
    replace: code(() => t.tx((db) => db.replace(id as never, doc as never))),
    increment: field === "text" ? FROZEN : code(() => t.tx((db) => (db as any).increment(id, field, 1))),
    delete: code(() => t.del(id)),
  });
  const all = (as: string) => ({ patch: as, replace: as, increment: as, delete: as });

  test("cannot be changed or deleted, and neither can the rows of its group", () => {
    const t = at();
    const g = group(t, 30 * DAY);
    const rows = () => ["orders", "lines", "notes"].map((x) => t.sql(`SELECT * FROM "${x}"`));
    const before = rows();
    expect(writes(t, g.order, closed(30 * DAY, { n: 2 }), "n")).toEqual(all(FROZEN));
    expect(writes(t, g.line, { org: "a", order: g.order, qty: 2 }, "qty")).toEqual(all(FROZEN));
    expect(writes(t, g.note, { org: "a", line: g.line, text: "y" }, "text")).toEqual(all(FROZEN));
    expect(code(() => t.insert("lines", { org: "a", order: g.order, qty: 1 }))).toBe(FROZEN);
    expect(code(() => t.insert("notes", { org: "a", line: g.line, text: "z" }))).toBe(FROZEN);
    expect(code(() => t.tx((db) => db.insert("notes", (() => ({ org: "a", line: g.line, text: "z" })) as never)))).toBe(FROZEN);
    expect(rows()).toEqual(before);
    // Reading it is as before.
    expect(t.run((db) => [db.get(g.order as never), db.query("lines").collect().length]).value).toMatchObject([{ status: "closed" }, 1]);
  });

  test("not even back into use, or by a write that changes nothing", () => {
    const t = at();
    const { order } = group(t, 40 * DAY);
    expect([code(() => t.patch(order, { status: "open" })), code(() => t.patch(order, { closedAt: NOW })), code(() => t.patch(order, {}))]).toEqual([FROZEN, FROZEN, FROZEN]);
  });

  test("the error says which row, and which one made it so", () => {
    const t = at();
    const g = group(t, 30 * DAY);
    const caught = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return { message: (e as Error).message, data: (e as { data?: unknown }).data };
      }
    };
    expect(caught(() => t.patch(g.order, { n: 1 }))).toEqual({ message: `${g.order} cannot change: it is old enough to leave the shard (.retain() of orders: closedAt)`, data: { table: "orders", id: g.order, root: g.order } });
    expect(caught(() => t.del(g.note))).toEqual({ message: `${g.note} cannot change: ${g.order} is old enough to leave the shard (.retain() of orders: closedAt)`, data: { table: "notes", id: g.note, root: g.order } });
    expect(caught(() => t.insert("lines", { org: "a", order: g.order, qty: 1 }))).toMatchObject({ message: expect.stringContaining(`lines: nothing can be inserted within ${g.order}`), data: { table: "lines", id: null, root: g.order } });
  });

  test("is so from the very ms, by the shard's clock", () => {
    const t = at();
    const g = group(t, 30 * DAY - 1);
    expect(writes(t, g.line, { org: "a", order: g.order, qty: 2 }, "qty")).toEqual(all("written"));
    expect(code(() => t.patch(g.order, { n: 1 }))).toBe("written");
    t.clock.now += 1;
    expect(code(() => t.patch(g.order, { n: 2 }))).toBe(FROZEN);
    expect(code(() => t.insert("lines", { org: "a", order: g.order, qty: 1 }))).toBe(FROZEN);
  });

  test("needs the values of where, and a time", () => {
    const t = at();
    const rows = [closed(31 * DAY, { status: "open" }), closed(0), { org: "a", status: "closed" }, closed(31 * DAY, { closedAt: NaN }), closed(31 * DAY, { closedAt: Infinity }), closed(31 * DAY, { closedAt: -Infinity })];
    expect(rows.map((doc) => { const id = t.insert("orders", doc); return code(() => t.patch(id, { n: 1 })); })).toEqual(["written", "written", "written", "written", "written", FROZEN]);
    expect(code(() => t.del(t.insert("carts", { org: "a", n: 1 })))).toBe("written");
  });

  test("may be inserted, and a row may be made old enough: that write is its last", () => {
    const t = at();
    const id = t.insert("orders", closed(90 * DAY));
    expect(code(() => t.patch(id, { n: 1 }))).toBe(FROZEN);
    // Closed long ago and only entered now, with its line: the line goes in first.
    expect(
      code(() =>
        t.tx((db) => {
          const order = db.insert("orders", { org: "a", status: "open" } as never);
          db.insert("lines", { org: "a", order, qty: 1 } as never);
          db.patch(order as never, { status: "closed", closedAt: NOW - 90 * DAY } as never);
        }),
      ),
    ).toBe("written");
    expect(code(() => t.tx((db) => db.insert("lines", { org: "a", order: db.insert("orders", closed(90 * DAY) as never), qty: 1 } as never)))).toBe(FROZEN);
  });

  test("a row whose parent is gone can be changed, but not given to one that is old enough", () => {
    const t = at();
    const g = group(t, 0);
    const old = group(t, 31 * DAY);
    t.sql(`DELETE FROM "lines" WHERE "_id" = ?`, g.line);
    expect(code(() => t.patch(g.note, { text: "y" }))).toBe("written");
    expect(code(() => t.patch(g.note, { line: old.line }))).toBe(FROZEN);
    expect(code(() => t.del(g.note))).toBe("written");
  });

  test("goes by a field inside another one", () => {
    const t = at(defineSchema({ tables: { t: defineTable({ paid: v.object({ at: v.number() }), n: v.number() }).index("by_paid", ["paid.at"]).retain({ hot: "30d", by: "paid.at" }) } }), { shardName: () => "global:main" });
    const [old, young] = [30, 29].map((days) => t.insert("t", { paid: { at: NOW - days * DAY }, n: 1 }));
    expect([code(() => t.patch(old!, { n: 2 })), code(() => t.patch(young!, { n: 2 }))]).toEqual([FROZEN, "written"]);
  });

  test("can be changed by what writeRetained runs, and by its triggers, and by nothing after it", () => {
    let fired = 0;
    const triggers = defineTriggers({ notes: (ctx: any, change: any) => void (change.operation === "delete" && ++fired && ctx.db.patch(change.oldDoc.line, { qty: 9 })) });
    const t = at(shop, { triggers });
    const g = group(t, 30 * DAY);
    const other = group(t, 30 * DAY);
    const write = (f: (db: any) => unknown) => code(() => t.tx((db) => writeRetained({ db }, () => f(db))));
    expect(write((db) => (db.patch(g.order, { n: 2 }), db.replace(g.line, { org: "a", order: g.order, qty: 5 }), db.insert("lines", { org: "a", order: g.order, qty: 1 }), db.delete(g.note)))).toBe("written");
    expect([fired, t.run((db) => (db.get(g.line as never) as any).qty).value]).toEqual([1, 9]);
    expect(write((db) => db.delete(other.order))).toBe("written");
    // Over with the call, also when it throws or is refused.
    const after = (f: () => unknown) => code(() => t.tx((db) => (code(() => writeRetained({ db }, f)), db.patch(g.order as never, { n: 3 } as never))));
    const no = () => {
      throw new Error("no");
    };
    expect([after(() => 1), after(no)]).toEqual([FROZEN, FROZEN]);
    expect(code(() => t.tx((db) => (writeRetained({ db }, () => Promise.resolve()), null)))).toBe("AsyncHandler");
    // What it filled is written out after the handler, and what others filled is not let through.
    const sums = defineTxnState("sums", { create: () => new Set<string>(), flush: (ctx, ids) => ids.forEach((id) => ctx.db.patch(id as never, { n: 7 } as never)) });
    const s = at(shop, { triggers: defineTriggers({ lines: (ctx: any, change: any) => void ctx.txn.get(sums).add((change.newDoc ?? change.oldDoc).order) }) });
    const summed = group(s, 30 * DAY);
    expect(code(() => s.tx((db) => writeRetained({ db }, () => db.patch(summed.line as never, { qty: 3 } as never))))).toBe("written");
    expect((s.run((db) => db.get(summed.order as never)).value as any).n).toBe(7);
    const strict = at(shop, { triggers: defineTriggers({ orders: (ctx: any, change: any) => void ctx.txn.get(sums).add(change.id) }) });
    const open = strict.insert("orders", { org: "a", status: "open" });
    expect(code(() => strict.patch(open, closed(30 * DAY)))).toBe(FROZEN);
    // A `ctx.db` of the app's own, without it: the rule holds.
    expect(code(() => t.tx((db) => writeRetained({ db: {} }, () => db.patch(g.order as never, { n: 3 } as never))))).toBe(FROZEN);
  });

  test("a trigger is refused as any write is, and undoes the mutation", () => {
    const triggers = defineTriggers({ carts: (ctx: any, change: any) => { if (change.operation === "insert") for (const o of ctx.db.query("orders").collect()) ctx.db.patch(o._id, { n: 1 }); } } as never);
    const t = at(shop, { triggers });
    group(t, 31 * DAY);
    expect(code(() => t.insert("carts", { org: "a", n: 1 }))).toBe(FROZEN);
    expect(t.sql(`SELECT * FROM "carts"`)).toEqual([]);
  });

  test("a cascade asks once: it reads no more rows than without .retain()", () => {
    const reads = (schema: SchemaDefinition<any, any>) => {
      const t = at(schema);
      const g = group(t, 0);
      for (let i = 0; i < 50; i++) t.insert("lines", { org: "a", order: g.order, qty: i });
      return (t.del(g.order) as unknown as { usage: { documentsRead: number } }).usage.documentsRead;
    };
    expect(reads(shop)).toBe(reads(defineSchema({ shards, tables: { ...shop.tables, orders: orders() } })));
  });
});

test("the write rule and the mover's range say the same of every row", () => {
  const T = () => defineTable({ a: v.any(), b: v.union(v.int64(), v.null()), at: v.optional(v.union(v.number(), v.null())) }).index("x", ["b", "a", "at"]);
  const random = prng(7);
  const pick = <X>(xs: readonly X[]): X => xs[Math.floor(random() * xs.length)]!;
  const as = [0, -0, 1, NaN, "", "x", null, true, { k: 1, j: 2 }, { j: 2, k: 1 }, [1], undefined];
  const bs = [0n, -1n, 9_007_199_254_740_993n, null];
  const hot = 0.1;
  const ats = [NOW - hot, NOW - hot + 0.0005, NOW, NOW - 1, 0, -0, -Infinity, Infinity, NaN, null, undefined, 0.1 + 0.2];
  let old = 0;
  for (const a of as.filter((x) => x !== undefined)) {
    for (const b of bs) {
      const m = defineSchema({ tables: { t: T().retain({ hot, by: "at", where: { a, b } } as never) } }).manifest.tables.t!;
      const rule = retainRule("t", m)!;
      const { lo, hiNow } = rule.keys(NOW);
      for (let i = 0; i < 60; i++) {
        const doc = { _id: "t_1", _creationTime: 1, a: random() < 0.5 ? a : pick(as), b: random() < 0.5 ? b : pick(bs), at: pick(ats) };
        const key = encodeKey(["b", "a", "at", "_creationTime", "_id"].map((f) => fieldOf(doc, f)));
        const inRange = compareBytes(key, lo) >= 0 && compareBytes(key, hiNow) < 0;
        expect([doc, rule.old(doc, NOW)]).toEqual([doc, inRange]);
        if (inRange) old++;
      }
    }
  }
  expect(old).toBeGreaterThan(200);
});
