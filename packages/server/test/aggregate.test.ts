// Materialized aggregates: maintained in the write transaction, O(1) reads, exact under a fuzz of inserts,
// group-moving updates and deletes, reactive per group, staged backfill on migration.

import { describe, expect, test, vi } from "vitest";
import { compareBytes, compareValues, encodeKey } from "@freecorps/ember-values";
import { AggregateMaintainer, aggregateReader, aggregatesOf } from "../src/aggregate.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  createEngine,
  createMatchIndex,
  defineSchema,
  defineTable,
  mutationGeneric,
  queryGeneric,
  v,
  type DataModelFromSchema,
  type QueryCtx,
} from "../src/index.ts";
import { fresh, prng } from "./fixtures.ts";

const orderFields = {
  shop: v.string(),
  status: v.string(),
  amount: v.number(),
  qty: v.optional(v.int64()),
  tag: v.optional(v.string()),
  note: v.optional(v.string()),
};
const schema = defineSchema({
  tables: {
    orders: defineTable(orderFields)
      .index("by_shop", ["shop"])
      .aggregate("per_shop", { by: ["shop"], count: true, sum: ["amount", "qty"], min: ["amount"], max: ["amount", "tag"] })
      .aggregate("per_shop_status", { by: ["shop", "status"], sum: ["amount"] })
      .aggregate("total", { by: [], sum: ["amount"] }),
  },
});
type DM = DataModelFromSchema<typeof schema>;

const M = (handler: (db: any) => unknown) => mutationGeneric({ handler: (ctx: any) => handler(ctx.db) }) as any;
const Q = (handler: (db: any) => unknown) => queryGeneric({ handler: (ctx: QueryCtx) => handler(ctx.db) }) as any;

/** Recomputes an aggregate from the documents (the oracle). */
function oracle(docs: any[], by: string[], sum: string[], min: string[], max: string[]) {
  const groups = new Map<string, { group: unknown[]; count: number; sum: any; min: any; max: any }>();
  for (const d of docs) {
    const group = by.map((f) => d[f]);
    const k = JSON.stringify(group);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { group, count: 0, sum: {}, min: {}, max: {} }));
    g.count++;
    for (const f of sum) {
      const x = d[f];
      const init = f === "qty" ? 0n : 0;
      g.sum[f] ??= init;
      if (x !== undefined) g.sum[f] += x;
    }
    for (const f of min) {
      g.min[f] ??= null;
      if (d[f] !== undefined && (g.min[f] === null || compareValues(d[f], g.min[f]) < 0)) g.min[f] = d[f];
    }
    for (const f of max) {
      g.max[f] ??= null;
      if (d[f] !== undefined && (g.max[f] === null || compareValues(d[f], g.max[f]) > 0)) g.max[f] = d[f];
    }
  }
  return [...groups.values()].sort((a, b) => compareValues(a.group, b.group));
}

function setup(opts: { schema?: any } = {}) {
  const env = fresh({ schema: opts.schema ?? schema });
  const order = (shop: string, amount: number, extra: Record<string, unknown> = {}) =>
    env.insert("orders", { shop, status: "new", amount, ...extra });
  const agg = (name: string, group: unknown[]) => env.run((db: any) => db.aggregate("orders", name).get(group)).value as any;
  return { ...env, order, agg };
}

describe("aggregates: values", () => {
  test("count / sum / min / max per group, through insert, patch, replace and delete", () => {
    const s = setup();
    const a = s.order("a", 10, { qty: 2n, tag: "x" });
    s.order("a", 5, { qty: 3n });
    const c = s.order("b", 7, { tag: "z" });
    expect(s.agg("per_shop", ["a"])).toEqual({ count: 2, sum: { amount: 15, qty: 5n }, min: { amount: 5 }, max: { amount: 10, tag: "x" } });
    expect(s.agg("per_shop", ["b"])).toEqual({ count: 1, sum: { amount: 7, qty: 0n }, min: { amount: 7 }, max: { amount: 7, tag: "z" } });
    expect(s.agg("total", [])).toMatchObject({ count: 3, sum: { amount: 22 } });

    // patch moves a document between groups
    s.patch(a, { shop: "b" });
    expect(s.agg("per_shop", ["a"])).toEqual({ count: 1, sum: { amount: 5, qty: 3n }, min: { amount: 5 }, max: { amount: 5, tag: null } });
    expect(s.agg("per_shop", ["b"])).toEqual({ count: 2, sum: { amount: 17, qty: 2n }, min: { amount: 7 }, max: { amount: 10, tag: "z" } });

    // deleting the max recomputes it from the multiset (one seek)
    s.del(a);
    expect(s.agg("per_shop", ["b"])).toEqual({ count: 1, sum: { amount: 7, qty: 0n }, min: { amount: 7 }, max: { amount: 7, tag: "z" } });
    s.tx((db) => db.replace(c as any, { shop: "b", status: "paid", amount: 1 } as any));
    expect(s.agg("per_shop", ["b"])).toEqual({ count: 1, sum: { amount: 1, qty: 0n }, min: { amount: 1 }, max: { amount: 1, tag: null } });
    expect(s.agg("per_shop_status", ["b", "paid"])).toEqual({ count: 1, sum: { amount: 1 }, min: {}, max: {} });
    expect(s.agg("per_shop_status", ["b", "new"])).toEqual({ count: 0, sum: { amount: 0 }, min: {}, max: {} });

    // an empty group leaves no row behind
    s.del(c);
    expect(s.sql(`SELECT count(*) AS n FROM "orders__per_shop" WHERE 1`)[0]!.n).toBe(1);
    expect(s.agg("per_shop", ["b"]).count).toBe(0);
  });

  test("range(): groups in key order, eq prefix + bounds, order and limit", () => {
    const s = setup();
    for (const [shop, status, amount] of [["a", "new", 1], ["a", "paid", 2], ["a", "paid", 3], ["b", "new", 4], ["c", "void", 5]] as const) {
      s.order(shop, amount, { status });
    }
    const rows = s.run((db: any) => db.aggregate("orders", "per_shop").range()).value as any[];
    expect(rows.map((r) => [r.group, r.count, r.sum.amount])).toEqual([[["a"], 3, 6], [["b"], 1, 4], [["c"], 1, 5]]);
    const a = s.run((db: any) => db.aggregate("orders", "per_shop_status").range((q: any) => q.eq("shop", "a"))).value as any[];
    expect(a.map((r) => [r.group, r.count])).toEqual([[["a", "new"], 1], [["a", "paid"], 2]]);
    const gt = s.run((db: any) => db.aggregate("orders", "per_shop").range((q: any) => q.gt("shop", "a"), { order: "desc", limit: 1 })).value as any[];
    expect(gt.map((r) => r.group)).toEqual([["c"]]);
    expect(() => s.run((db: any) => db.aggregate("orders", "per_shop_status").range((q: any) => q.eq("status", "x")))).toThrow(/must be on shop/);
    expect(() => s.run((db: any) => db.aggregate("orders", "per_shop").get("a"))).toThrow(/get\(\) needs/);
    expect(() => s.run((db: any) => db.aggregate("orders", "nope"))).toThrow(/not found/);
  });

  test("O(1): a read is one primary-key lookup whatever the table size; a write touches a constant number of rows", () => {
    const s = setup();
    const measure = (fn: () => void) => {
      const before = s.driver.statements;
      fn();
      return s.driver.statements - before;
    };
    const readCost = () => measure(() => s.agg("per_shop", ["a"]));
    s.order("a", 1);
    const small = readCost();
    const writeSmall = measure(() => s.order("a", 2));
    // (aggregate rows count against the 8k written-rows limit too: insert in a few transactions)
    for (let b = 0; b < 3; b++) {
      s.tx((db) => {
        for (let i = 0; i < 1000; i++) db.insert("orders", { shop: i % 2 ? "a" : "b", status: "new", amount: i } as any);
      });
    }
    expect(readCost()).toBe(small);
    expect(measure(() => s.order("a", 3))).toBe(writeSmall);
    // and it reads one row (rowsRead), not the group
    const r = s.engine.runQuery(Q((db: any) => db.aggregate("orders", "per_shop").get(["a"])));
    expect(r.value).toMatchObject({ count: 1503 });
    expect(small).toBe(1);
  });

  test("fuzz: inserts, group-moving patches and deletes always equal a recomputation", () => {
    const s = setup();
    const rnd = prng(7);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
    const shops = ["a", "b", "c", "d"];
    const statuses = ["new", "paid", "void"];
    const live: string[] = [];
    const doc = () => ({
      shop: pick(shops),
      status: pick(statuses),
      amount: Math.floor(rnd() * 100) - 20,
      ...(rnd() < 0.6 ? { qty: BigInt(Math.floor(rnd() * 10)) } : {}),
      ...(rnd() < 0.5 ? { tag: pick(["p", "q", "r", "s"]) } : {}),
    });
    for (let step = 0; step < 400; step++) {
      // a mutation does 1-4 operations, sometimes on the same document
      s.tx((db) => {
        const ops = 1 + Math.floor(rnd() * 4);
        for (let k = 0; k < ops; k++) {
          const r = rnd();
          if (r < 0.45 || live.length < 3) live.push(db.insert("orders", doc() as any) as string);
          else if (r < 0.8) {
            const id = pick(live);
            const p: Record<string, unknown> = {};
            if (rnd() < 0.5) p.shop = pick(shops);
            if (rnd() < 0.4) p.status = pick(statuses);
            if (rnd() < 0.5) p.amount = Math.floor(rnd() * 100) - 20;
            if (rnd() < 0.3) p.tag = rnd() < 0.5 ? undefined : pick(["p", "q", "r", "s"]);
            if (rnd() < 0.2) p.note = "n";
            db.patch(id as any, p as any);
          } else if (r < 0.9) {
            db.increment(pick(live) as any, "amount", Math.floor(rnd() * 7) - 3);
          } else {
            const i = Math.floor(rnd() * live.length);
            db.delete(live[i] as any);
            live.splice(i, 1);
          }
        }
      });
      if (step % 20 !== 19) continue;
      const docs = s.run((db) => db.query("orders").collect()).value as any[];
      const got = (name: string) => s.run((db: any) => db.aggregate("orders", name).range()).value as any[];
      expect(got("per_shop")).toEqual(oracle(docs, ["shop"], ["amount", "qty"], ["amount"], ["amount", "tag"]));
      expect(got("per_shop_status")).toEqual(oracle(docs, ["shop", "status"], ["amount"], [], []));
      expect(got("total")).toEqual(oracle(docs, [], ["amount"], [], []));
    }
    // the min/max multiset holds exactly the live values
    const docs = s.run((db) => db.query("orders").collect()).value as any[];
    const expected = docs.filter((d) => d.amount !== undefined).length + docs.filter((d) => d.tag !== undefined).length;
    expect(Number(s.sql(`SELECT coalesce(sum("n"), 0) AS n FROM "orders__per_shop__mm" WHERE 1`)[0]!.n)).toBe(expected);
  });
});

describe("aggregates: reactivity", () => {
  test("a group read is invalidated only by changes to that group's aggregate row", () => {
    const s = setup();
    const a1 = s.order("a", 1);
    s.order("b", 2);
    const getA = Q((db: any) => db.aggregate("orders", "per_shop").get(["a"]));
    const rangeAll = Q((db: any) => db.aggregate("orders", "per_shop_status").range((q: any) => q.eq("shop", "a")));
    const index = createMatchIndex<string>(schema);
    const subs = { getA: s.engine.runQuery(getA), rangeA: s.engine.runQuery(rangeAll) };
    index.set("getA", subs.getA.readSet);
    index.set("rangeA", subs.rangeA.readSet);
    const hits = (changes: any[]) => {
      const byEngine = Object.entries(subs)
        .filter(([, r]) => s.engine.matches(r.readSet, changes))
        .map(([k]) => k)
        .sort();
      expect([...index.match(changes).exact].sort()).toEqual(byEngine);
      return byEngine;
    };
    expect(hits(s.tx((db) => db.insert("orders", { shop: "b", status: "new", amount: 3 } as any)).changes)).toEqual([]);
    expect(hits(s.tx((db) => db.insert("orders", { shop: "a", status: "new", amount: 3 } as any)).changes)).toEqual(["getA", "rangeA"]);
    // a field no aggregate uses: no aggregate row changes, nothing to re-run
    const noteOnly = s.patch(a1, { note: "hello" });
    expect(noteOnly.changes.map((c: any) => c.table)).toEqual(["orders"]);
    expect(hits(noteOnly.changes)).toEqual([]);
    // status only feeds per_shop_status
    expect(hits(s.patch(a1, { status: "paid" }).changes)).toEqual(["rangeA"]);
    // +1 then -1 in one mutation: the aggregate came back, no change reported
    const back = s.tx((db) => {
      const id = db.insert("orders", { shop: "a", status: "new", amount: 9 } as any);
      db.delete(id);
    });
    expect(back.changes).toEqual([]);
  });

  test("errored queries learn the pseudo-table through `touched`", () => {
    const s = setup();
    const touched = new Set<string>();
    s.engine.runQuery(Q((db: any) => db.aggregate("orders", "per_shop").get(["a"])), {}, undefined, { touched });
    expect([...touched]).toEqual(["orders__per_shop"]);
  });
});

describe("aggregates: migration backfill", () => {
  const v1 = defineSchema({ tables: { orders: defineTable(orderFields) } });

  test("new aggregate on a table with data: staged, chunked, exact despite concurrent writes", () => {
    const driver = createNodeSqliteDriver();
    let clock = 1_700_000_000_000;
    const open = (sc: any) => createEngine({ schema: sc, driver, now: () => (clock += 1) });
    const e1 = open(v1);
    e1.migrate();
    const ids = e1.runMutation(
      mutationGeneric((ctx: any) => {
        const out: string[] = [];
        for (let i = 0; i < 1300; i++) out.push(ctx.db.insert("orders", { shop: ["a", "b", "c"][i % 3], status: "new", amount: i % 50, ...(i % 4 ? { tag: `t${i % 7}` } : {}) }));
        return out;
      }) as any,
    ).value as string[];

    const e2 = open(schema);
    const report = e2.migrate();
    expect(report.staged.map((x) => x.index).sort()).toEqual(["by_shop", "per_shop", "per_shop_status", "total"]);
    expect(() => e2.runQuery(Q((db: any) => db.aggregate("orders", "per_shop").get(["a"])))).toThrow(/backfilling/);

    const mut = (fn: (db: any) => void) => e2.runMutation(mutationGeneric((ctx: any) => fn(ctx.db)) as any);
    let steps = 0;
    for (;;) {
      // writes between chunks: rows already aggregated, rows still in the window, and new rows
      mut((db) => {
        db.patch(ids[(steps * 97) % 590]!, { shop: "c", amount: 1 });
        db.patch(ids[1299 - steps * 13]!, { shop: "a" });
        db.delete(ids[600 + steps]!);
        db.insert("orders", { shop: "d", status: "new", amount: steps });
        db.increment(ids[(5 + steps * 31) % 590]!, "amount", 2);
      });
      steps++;
      const p = e2.backfillStep(250);
      if (p.done) break;
    }
    expect(steps).toBeGreaterThan(5);
    const docs = e2.runQuery(Q((db: any) => db.query("orders").collect())).value as any[];
    const got = (name: string) => e2.runQuery(Q((db: any) => db.aggregate("orders", name).range())).value;
    expect(got("per_shop")).toEqual(oracle(docs, ["shop"], ["amount", "qty"], ["amount"], ["amount", "tag"]));
    expect(got("per_shop_status")).toEqual(oracle(docs, ["shop", "status"], ["amount"], [], []));
    expect(got("total")).toEqual(oracle(docs, [], ["amount"], [], []));

    // removing the aggregates (and by_shop) drops their tables
    expect(open(v1).migrate().steps.filter((s) => s.op === "dropIndex").length).toBe(4);
    expect(driver.exec(`SELECT name FROM sqlite_master WHERE name LIKE 'orders__per%'`).rows).toEqual([]);
  });

  describe("a zero that only changes its sign (`0` and `-0` are two keys)", () => {
    const lines = defineSchema({ tables: { lines: defineTable({ acc: v.string(), amount: v.number() }).aggregate("per", { by: ["acc"], count: true, min: ["amount"], max: ["amount"] }) } });
    const start = () => {
      const { engine, driver } = fresh({ schema: lines });
      const tx = <T>(h: (db: any) => T) => engine.runMutation(mutationGeneric({ handler: (ctx: any) => h(ctx.db) } as any) as any).value as T;
      const per = () => engine.runQuery(Q((db) => db.aggregate("lines", "per").get(["a"]))).value as any;
      const entries = () => driver.exec(`SELECT "key", "n" FROM "lines__per__mm"`).rows.length;
      return { driver, tx, per, entries };
    };

    test.each([["0 to -0", 0, -0], ["-0 to 0", -0, 0]])("%s: the old one leaves min and max with it", (_, from, to) => {
      const { tx, per, entries } = start();
      const id = tx((db) => db.insert("lines", { acc: "a", amount: from }));
      tx((db) => db.patch(id, { amount: to }));
      expect(per().min.amount).toBe(to);
      const five = tx((db) => (db.delete(id), db.insert("lines", { acc: "a", amount: 7 }), db.insert("lines", { acc: "a", amount: 5 })));
      expect(per()).toMatchObject({ count: 2, min: { amount: 5 }, max: { amount: 7 } });
      tx((db) => db.delete(five));
      expect(per()).toMatchObject({ count: 1, min: { amount: 7 }, max: { amount: 7 } });
      expect(entries()).toBe(1);
    });

    test("an entry that a version before 0.12 left under the other sign goes with its document", () => {
      const { driver, tx, per, entries } = start();
      const [id, five] = tx((db) => [db.insert("lines", { acc: "a", amount: -0 }), db.insert("lines", { acc: "a", amount: 5 })]);
      // As 0.11.2 left it: the document says -0, the entries and the row say 0.
      const key = (x: number) => encodeKey([0, "a", x]);
      driver.exec(`UPDATE "lines__per__mm" SET "key" = ? WHERE "key" = ?`, key(0), key(-0));
      driver.exec(`UPDATE "lines__per" SET "v" = replace("v", '{"$float":"-0"}', '0')`);
      expect(per().min.amount).toBe(0);
      tx((db) => db.patch(id, { amount: 9 }));
      expect(per()).toMatchObject({ min: { amount: 5 }, max: { amount: 9 } });
      tx((db) => db.delete(five));
      expect(per().min.amount).toBe(9);
      expect(entries()).toBe(1);
    });
  });

  describe("text with half a surrogate pair, which is read back as another text", () => {
    const texts = defineSchema({
      tables: {
        t: defineTable({ s: v.string(), n: v.number(), tag: v.optional(v.string()), o: v.optional(v.object({ s: v.string() })) })
          .index("by_s", ["s"])
          .aggregate("count", { by: ["s"] })
          .aggregate("all", { by: ["s", "o.s"], sum: ["n"], min: ["tag"], max: ["n", "tag"] }),
      },
    });
    const start = () => {
      const s = fresh({ schema: texts });
      const agg = (name: string, group: unknown[]) => s.run((db: any) => db.aggregate("t", name).get(group)).value as any;
      const rows = () => ["t__count", "t__all", "t__all__mm"].map((x) => Number(s.sql(`SELECT count(*) AS n FROM "${x}"`)[0]!.n));
      return { ...s, agg, rows };
    };
    /** What 0.13.5 left in the aggregates for these documents: their groups are of the text as it was given. */
    const asBefore = (s: ReturnType<typeof start>, docs: Record<string, unknown>[]) => {
      for (const x of ["t__count", "t__all", "t__all__mm"]) s.driver.exec(`DELETE FROM "${x}"`);
      const m = new AggregateMaintainer((sql, ...p) => s.driver.exec(sql, ...p).rows, "t", s.engine.manifest.tables.t!.document);
      for (const spec of aggregatesOf(s.engine.manifest.tables.t!)) for (const d of docs) m.apply(spec, null, { _id: "x", _creationTime: 1, ...d } as any);
    };

    test.each(["patch", "replace", "delete"])("%s takes the document out of its group", (how) => {
      const s = start();
      const id = s.insert("t", { s: "a\ud800", n: 1, tag: "\udc00", o: { s: "x\ud800" } });
      const read = s.run((db) => db.get(id as any)).value as any;
      expect(s.agg("count", ["a\ud800"]).count).toBe(1);
      expect(s.agg("count", [read.s]).count).toBe(1);
      // (A field without a column of its own is stored as JSON, and comes back as it was.)
      expect(s.agg("all", [read.s, "x\ud800"])).toMatchObject({ count: 1, sum: { n: 1 }, max: { tag: read.tag } });
      expect(s.agg("all", [read.s, "x\ufffd"]).count).toBe(0);
      expect(s.run((db: any) => db.aggregate("t", "all").range((q: any) => q.eq("s", "a\ud800"))).value).toMatchObject([{ group: [read.s, "x\ud800"], count: 1 }]);
      if (how === "delete") s.del(id);
      else s.tx((db: any) => db[how](id, { s: "b", n: 1 }));
      expect(s.agg("count", ["a\ud800"]).count).toBe(0);
      expect(s.agg("count", ["b"]).count).toBe(how === "delete" ? 0 : 1);
      if (how !== "delete") s.del(id);
      expect(s.rows()).toEqual([0, 0, 0]);
    });

    const REBUILD = /version up to 0\.13\.5 .* Build the aggregate anew from the documents: deploy the schema with another name for it$/;

    test("groups that 0.13.5 made: every read has them, and a document of one is not taken out of a group that does not count it", () => {
      const s = start();
      const half = { s: "a\ud800", n: 1, tag: "\udc00" };
      const [old, other] = [half, { s: "a\ud801", n: 5 }].map((d) => s.insert("t", d));
      asBefore(s, [half, { s: "a\ud801", n: 5 }]);
      const read = (s.run((db) => db.get(old as any)).value as any).s;
      const seen = (build?: (q: any) => unknown, o = {}) => (s.run((db: any) => db.aggregate("t", "all").range(build, o)).value as any[]).map((r) => [r.group[0], r.count]);
      for (const text of ["a\ud800", "a\udfff", read]) {
        expect(s.agg("count", [text]).count).toBe(2);
        expect(s.agg("all", [text, undefined])).toMatchObject({ count: 2, sum: { n: 6 }, max: { n: 5 } });
        expect(seen((q) => q.eq("s", text))).toEqual([["a\ud800", 1], ["a\ud801", 1]]);
      }
      // A newer one is counted under the text that it is read with, and a reader of the group is told.
      const got = s.run((db: any) => db.aggregate("t", "all").get(["a\ud800", undefined]));
      const listed = s.run((db: any) => db.aggregate("t", "all").range((q: any) => q.eq("s", read), { limit: 1 }));
      const w = s.tx((db) => db.insert("t", half as any));
      expect([got, listed].map((x) => s.engine.matches(x.readSet, w.changes))).toEqual([true, true]);
      expect(listed.readSet.every((x: any) => compareBytes(x.lo, encodeKey([read])) <= 0 && compareBytes(encodeKey([read]), x.hi) < 0)).toBe(true);
      expect(s.agg("all", [read, undefined])).toMatchObject({ count: 3, sum: { n: 7 } });
      const three = [["a\ud800", 1], ["a\ud801", 1], [read, 1]];
      for (const o of [{}, { limit: 2 }, { limit: 3 }, { order: "desc" }, { order: "desc", limit: 2 }]) {
        const want = "order" in o ? [...three].reverse() : three;
        expect(seen((q) => q.eq("s", read), o), JSON.stringify(o)).toEqual(want.slice(0, "limit" in o ? o.limit : 3));
      }
      expect(seen()).toEqual(three);
      // Nothing says which of the three an older version counted.
      for (const id of [old!, other!, w.value]) {
        expect(() => s.del(id)).toThrow(REBUILD);
        expect(() => s.patch(id, { s: "b" })).toThrow(REBUILD);
        expect(() => s.patch(id, { n: 9 })).toThrow(REBUILD);
      }
      // What the aggregate does not look at can change, and so can every other group.
      const plain = s.insert("t", { s: "a", n: 1 });
      s.del(plain);
      expect(s.agg("all", [read, undefined])).toMatchObject({ count: 3, sum: { n: 7 } });
      expect(s.run((db: any) => db.query("t").collect()).value).toHaveLength(3);
    });

    test("the rebuild that the error names repairs the table: another name for the aggregate", () => {
      const s = start();
      const docs = [{ s: "a\ud800", n: 1, tag: "\udc00" }, { s: "a\ud800", n: 2 }, { s: "a\ufffd", n: 3, tag: "x" }, { s: "b", n: 4 }];
      const ids = docs.map((d) => s.insert("t", d));
      asBefore(s, docs);
      expect(() => s.del(ids[0]!)).toThrow(REBUILD);
      // (Not "without it and then with it": a shard that slept in between finds the schema that it has.)
      const same = createEngine({ schema: texts, driver: s.driver });
      expect(same.migrate().changed).toBe(false);
      expect(() => same.runMutation(M((db: any) => db.delete(ids[0])), {})).toThrow(REBUILD);
      const table = defineTable({ s: v.string(), n: v.number(), tag: v.optional(v.string()), o: v.optional(v.object({ s: v.string() })) }).index("by_s", ["s"]);
      const e = createEngine({ schema: defineSchema({ tables: { t: table.aggregate("count2", { by: ["s"] }).aggregate("all2", { by: ["s", "o.s"], sum: ["n"], min: ["tag"], max: ["n", "tag"] }) } }), driver: s.driver });
      e.migrate();
      while (!e.backfillStep(2).done);
      const agg = (name: string, group: unknown[]) => e.runQuery(Q((db: any) => db.aggregate("t", name).get(group)), {}).value as any;
      expect(agg("count2", ["a\ud800"]).count).toBe(3);
      expect(agg("all2", ["a\ud800", undefined])).toMatchObject({ count: 3, sum: { n: 6 }, max: { n: 3 } });
      e.runMutation(M((db: any) => db.patch(ids[0], { s: "b" })), {});
      expect([agg("count2", ["a\ud800"]).count, agg("count2", ["b"]).count]).toEqual([2, 2]);
      for (const id of ids) e.runMutation(M((db: any) => db.delete(id)), {});
      expect(["count2", "all2", "all2__mm"].map((x) => Number(s.sql(`SELECT count(*) AS n FROM "t__${x}"`)[0]!.n))).toEqual([0, 0, 0]);
    });

    test.each([["mail$items", "mail"], ["mail$pool$jobs", "mail/pool"]])("in a component the error says who can rename the aggregate: %s", (table, component) => {
      const s = start();
      const { document } = s.engine.manifest.tables.t!;
      const spec = aggregatesOf(s.engine.manifest.tables.t!)[0]!;
      const m = (stored?: (f: string, x: unknown) => unknown) => new AggregateMaintainer((sql, ...p) => s.driver.exec(sql, ...p).rows, table, document, undefined, stored);
      s.driver.exec(`CREATE TABLE "${table}__count" ("key" BLOB PRIMARY KEY, "count" INTEGER NOT NULL, "v" TEXT NOT NULL) STRICT, WITHOUT ROWID`);
      const doc = (x: string) => ({ _id: "x", _creationTime: 1, s: x }) as any;
      const way = `Build the aggregate anew from the documents: it is part of the component "${component}", which needs a new version with another name for it`;
      expect(() => m().apply(spec, doc("a"), null)).toThrow(way);
      m().apply(spec, null, doc("\ud83d"));
      expect(() => m((_, x) => (x === "\ud800" ? "\ufffd" : x)).apply(spec, doc("\ufffd"), null)).toThrow(way);
    });

    describe("what the search for older groups costs", () => {
      /** The aggregate `two` by `i` and `u` as 0.13.5 filled it with these groups, and how many statements `f` ran on it. */
      const older = (groups: [string, string][]) => {
        const s = fresh({ schema: defineSchema({ tables: { t: defineTable({ i: v.string(), u: v.string() }).aggregate("two", { by: ["i", "u"] }) } }) });
        const t = s.engine.manifest.tables.t!;
        const ids = [["\ufffd", "u7"], ["\ufffd", "none"]].map(([i, u]) => s.insert("t", { i, u }));
        s.driver.exec(`DELETE FROM "t__two"`);
        new AggregateMaintainer((sql, ...p) => s.driver.exec(sql, ...p).rows, "t", t.document).addAll(aggregatesOf(t)[0]!, groups.map(([i, u]) => ({ _id: "x", _creationTime: 1, i, u })) as any);
        let n = 0;
        const { exec } = s.driver;
        s.driver.exec = (sql, ...p) => (/t__two"/.test(sql) && n++, exec(sql, ...p));
        const cost = <T,>(f: () => T): [T, number] => ((n = 0), [f(), n]);
        return { ...s, ids, cost, get: (...g: string[]) => (s.run((db: any) => db.aggregate("t", "two").get(g)).value as any).count as number };
      };
      const many = (n: number, of: (x: number) => [string, string]) => Array.from({ length: n }, (_, x) => of(x));

      test.each([
        ["another value of the second field", (x: number) => ["\ud83d", `u${x}`], ["\ufffd", "u7"], 1],
        ["more text after the half", (x: number) => ["\ud83d" + (x ? `u${x}` : ""), "u7"], ["\ufffd", "u7"], 1],
        ["another half in the second field", (x: number) => ["\ud83d", `u${x}\ud83d`], ["\ufffd", "u7\ufffd"], 1],
        ["a greater value of the second field, in each of three halves", (x: number) => [["\ud83c", "\ud83d", "\ud83e"][x % 3]!, `u${Math.floor(x / 3)}`], ["\ufffd", "u7"], 3],
        ["no older group for the second field", (x: number) => ["\ud83d", `u${x}`], ["\ufffd", "none"], 0],
      ] as const)("the same statements for 30 groups that share the broken text as for 6000: %s", (_, of, group, want) => {
        const costs = [30, 6000].map((n) => {
          const s = older(many(n, (x) => [...of(x)] as [string, string]));
          const [got, statements] = s.cost(() => s.get(...group));
          expect(got).toBe(want);
          return statements;
        });
        expect(costs[1]).toBe(costs[0]);
        // The group's own row; for each half the key that leads to it, the group in it and its row; and one that finds no other.
        expect(costs[0]).toBeLessThanOrEqual(3 + 3 * Math.max(want, 1));
      });

      test("a write that is refused, one that is not, and a list cost no more", () => {
        const [few, lots] = [30, 6000].map((n) => {
          const s = older(many(n, (x) => ["\ud83d", `u${x}`]));
          const refused = s.cost(() => expect(() => s.del(s.ids[0]!)).toThrow(REBUILD))[1];
          // (It is in no group: the search finds that, and the row that is not there is another error.)
          const missing = s.cost(() => expect(() => s.del(s.ids[1]!)).toThrow("the aggregate does not count it"))[1];
          const [rows, listed] = s.cost(() => s.run((db: any) => db.aggregate("t", "two").range((q: any) => q.eq("i", "\ufffd"), { limit: 3 })).value as any[]);
          expect(rows).toHaveLength(3);
          return [refused, missing, listed];
        });
        expect(lots).toEqual(few);
        expect(Math.max(...lots!)).toBeLessThan(8);
      });

      test("a text of 200,000 U+FFFD is counted, read, changed and deleted as any other", () => {
        const s = older([]);
        const x = "\ufffd".repeat(200_000);
        const id = s.insert("t", { i: x, u: "" });
        expect(s.get(x, "")).toBe(1);
        s.patch(id, { u: "b" });
        expect([s.get(x, ""), s.get(x, "b")]).toEqual([0, 1]);
        s.del(id);
        expect(s.get(x, "b")).toBe(0);
      });

      test.each([
        ["two texts that differ only at the end", "\ufffd", "a", "b", 1],
        ["an older group with nothing but halves", "\ud83d", "", "", 2],
      ])("the key is copied a few times, not once for each U+FFFD: %s", (_, unit, before, end, want) => {
        const N = 20_000;
        const s = older([[unit.repeat(N) + before, ""]]);
        const id = s.insert("t", { i: "\ufffd".repeat(N) + end, u: "" });
        const spies = [vi.spyOn(Uint8Array.prototype, "slice"), vi.spyOn(Uint8Array.prototype, "set")];
        /** How many bytes `f` copied, in keys of this length. */
        const copied = (f: () => unknown) => {
          spies.forEach((x) => x.mockClear());
          f();
          const [slice, set] = spies as unknown as { mock: { results: { value: Uint8Array }[]; calls: [ArrayLike<number>][] } }[];
          const bytes = slice!.mock.results.reduce((n, x) => n + x.value.length, 0) + set!.mock.calls.reduce((n, x) => n + x[0].length, 0);
          return bytes / (3 * N);
        };
        try {
          const get = copied(() => expect(s.get("\ufffd".repeat(N) + end, "")).toBe(want));
          const write = copied(() => {
            const patch = () => s.patch(id, { u: "c" });
            want === 1 ? patch() : expect(patch).toThrow(REBUILD);
          });
          expect(get).toBeGreaterThan(1);
          expect(Math.max(get, write)).toBeLessThan(50);
        } finally {
          spies.forEach((x) => x.mockRestore());
        }
      });

      test.each([1, 3])("random groups, where half a pair is read as %i U+FFFD: all that read as the group are found, and nothing else", (size) => {
        const UNITS = ["a", "\ud7ff", "\ud800", "\ud801", "\udbff", "\udfff", "\ue000", "\ufffc", "\ufffd", "\ufffd", "\uffff", "\ud83d\ude00", "\0"];
        const { document } = older([]).engine.manifest.tables.t!;
        const spec = aggregatesOf(older([]).engine.manifest.tables.t!)[0]!;
        // (`u` stands for a field that comes back as it was written, in a third of the runs.)
        let found = 0;
        for (let seed = 1; seed <= 60; seed++) {
          const r = prng(seed);
          const stored = (f: string, x: unknown) => (f === "u" && seed % 3 === 0 ? x : String(x).replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, (c) => (c.length === 2 ? c : "\ufffd".repeat(size))));
          const text = () => Array.from({ length: Math.floor(r() * 4) }, () => (r() < 0.2 ? "\ufffd".repeat(3) : UNITS[Math.floor(r() * UNITS.length)]!)).join("");
          const groups = many(120, () => [text(), r() < 0.5 ? "" : text()]);
          const driver = createNodeSqliteDriver();
          driver.exec(`CREATE TABLE "t__two" ("key" BLOB PRIMARY KEY, "count" INTEGER NOT NULL, "v" TEXT NOT NULL) STRICT, WITHOUT ROWID`);
          const exec = (sql: string, ...p: any[]) => driver.exec(sql, ...p).rows;
          new AggregateMaintainer(exec, "t", document).addAll(spec, groups.map(([i, u]) => ({ _id: "x", _creationTime: 1, i, u })) as any);
          const reader = aggregateReader({ exec, readSet: null, table: "t", spec, document, stored });
          const asRead = (g: readonly string[]) => JSON.stringify([stored("i", g[0]), stored("u", g[1])]);
          for (const g of [...groups, ...many(20, () => [text(), text()])]) {
            const own = groups.filter((x) => asRead(x) === asRead(g)).length;
            if (own && asRead(g) !== JSON.stringify(g)) found++;
            expect(reader.get([...g]).count, `seed ${seed}, ${JSON.stringify(g)}`).toBe(own);
            const listed = reader.range((q) => q.eq("i", g[0]));
            expect(listed.reduce((n, x) => n + x.count, 0), `seed ${seed}, ${JSON.stringify(g[0])}`).toBe(groups.filter((x) => stored("i", x[0]) === stored("i", g[0])).length);
          }
          driver.close?.();
        }
        expect(found).toBeGreaterThan(500);
      });
    });

    test("a sum of a nested field, however many U+FFFD are before the half pair, and a group with more values than a mutation may write", () => {
      const nested = defineSchema({ tables: { t: defineTable({ s: v.string(), o: v.object({ n: v.number() }) }).aggregate("sums", { by: ["s"], sum: ["o.n"], min: ["o.n"] }) } });
      const s = fresh({ schema: nested });
      const spec = aggregatesOf(s.engine.manifest.tables.t!)[0]!;
      const agg = () => s.run((db: any) => db.aggregate("t", "sums").get([text])).value as any;
      const text = `${"\ufffd".repeat(100)}\ud800`;
      const docs = Array.from({ length: 4100 }, (_, n) => ({ s: text, o: { n } }));
      const id = s.insert("t", docs[3]!);
      for (const x of ["t__sums", "t__sums__mm"]) s.driver.exec(`DELETE FROM "${x}"`);
      new AggregateMaintainer((sql, ...p) => s.driver.exec(sql, ...p).rows, "t", s.engine.manifest.tables.t!.document).addAll(spec, docs.map((d) => ({ _id: "x", _creationTime: 1, ...d })) as any);
      const want = { count: 4100, sum: { "o.n": (4099 * 4100) / 2 }, min: { "o.n": 0 } };
      expect(agg()).toMatchObject(want);
      const asked: string[] = [];
      const { exec } = s.driver;
      s.driver.exec = (sql, ...p) => (/__sums"/.test(sql) && asked.push(sql), exec(sql, ...p));
      agg();
      expect(asked.length).toBeLessThan(6);
      // One that shares only the first few with its neighbour, and has no older group.
      s.insert("t", { s: "\ufffd\ue000", o: { n: 1 } });
      asked.length = 0;
      expect((s.run((db: any) => db.aggregate("t", "sums").get(["\ufffd".repeat(100)])).value as any).count).toBe(0);
      expect(asked.length).toBeLessThan(6);
      expect(() => s.del(id)).toThrow(REBUILD);
      expect(agg()).toMatchObject(want);
      s.insert("t", { s: text, o: { n: 7 } });
      expect(agg()).toMatchObject({ count: 4101, sum: { "o.n": (4099 * 4100) / 2 + 7 } });
    });

    test("a group of 0.13.5 is found among random texts, by all that is written there and nothing else", () => {
      const UNITS = ["a", "b", "\ud7ff", "\ud800", "\ud801", "\udfff", "\ue000", "\ufffc", "\ufffd", "\ufffd", "\uffff", "\ud83d\ude00", "\0"];
      let twins = 0;
      for (let seed = 1; seed <= 40; seed++) {
        const r = prng(seed);
        const text = () => Array.from({ length: Math.floor(r() * 5) }, () => UNITS[Math.floor(r() * UNITS.length)]!).join("");
        const s = fresh({ schema: defineSchema({ tables: { t: defineTable({ s: v.string(), u: v.string() }).aggregate("two", { by: ["s", "u"] }) } }) });
        const asRead = (x: string) => String(s.driver.exec("SELECT ? AS x", x).rows[0]!.x);
        const docs = Array.from({ length: 60 }, () => ({ s: text(), u: r() < 0.7 ? "" : text() }));
        const m = new AggregateMaintainer((sql, ...p) => s.driver.exec(sql, ...p).rows, "t", s.engine.manifest.tables.t!.document);
        for (const d of docs) m.apply(aggregatesOf(s.engine.manifest.tables.t!)[0]!, null, { _id: "x", _creationTime: 1, ...d } as any);
        for (const d of [...docs, { s: text(), u: "" }]) {
          const same = docs.filter((x) => asRead(x.s) === asRead(d.s) && asRead(x.u) === asRead(d.u)).length;
          if (d.s !== asRead(d.s)) twins++;
          expect((s.run((db: any) => db.aggregate("t", "two").get([d.s, d.u])).value as any).count, `seed ${seed}, ${JSON.stringify(d)}`).toBe(same);
          const listed = s.run((db: any) => db.aggregate("t", "two").range((q: any) => q.eq("s", d.s))).value as any[];
          expect(listed.reduce((n, x) => n + x.count, 0), `seed ${seed}, ${JSON.stringify(d)}`).toBe(docs.filter((x) => asRead(x.s) === asRead(d.s)).length);
        }
      }
      expect(twins).toBeGreaterThan(300);
    });

    test("a value that 0.13.5 wrote leaves min and max with its document", () => {
      const s = start();
      const docs = [{ s: "a", n: 1, tag: "z\ud800" }, { s: "a", n: 2, tag: "b" }];
      const [id] = docs.map((d) => s.insert("t", d));
      asBefore(s, docs);
      s.del(id!);
      expect(s.agg("all", ["a", undefined])).toMatchObject({ count: 1, min: { tag: "b" }, max: { tag: "b" } });
    });

    test.each(["t__count", "t__all"])("a document whose group is in no row is refused, with the same way out: %s", (gone) => {
      const s = start();
      const id = s.insert("t", { s: "a", n: 1 });
      s.driver.exec(`DELETE FROM "${gone}"`);
      expect(() => s.del(id)).toThrow(/the aggregate does not count it\. .* deploy the schema with another name for it/);
      expect(s.run((db: any) => db.query("t").collect()).value).toHaveLength(1);
    });

    test.each([["new documents", false], ["documents of 0.13.5 and new ones", true]])("random writes over %s always equal a recomputation", (_, older) => {
      const TEXTS = ["a", "a\ufffd", "a\ud800", "a\ud801", "\ud800\udc00", "\ud800\ud800", "\ufffd\ud801", "\ufffd\ufffd", "a\udc00b", ""];
      const flat = (x: unknown) => JSON.parse(JSON.stringify(x ?? null).replace(/\\ud[89a-f]../g, "\ufffd"));
      let refused = 0;
      for (let seed = 1; seed <= 12; seed++) {
        const r = prng(seed);
        const pick = () => TEXTS[Math.floor(r() * TEXTS.length)]!;
        const doc = () => ({ s: pick(), n: Math.floor(r() * 5), ...(r() < 0.7 ? { tag: pick() } : {}) });
        const s = start();
        const old = Array.from({ length: 8 }, doc);
        const ids = old.map((d) => s.insert("t", d));
        if (older) asBefore(s, old);
        const check = (step: number) => {
          const docs = (s.run((db: any) => db.query("t").collect()).value as any[]).map((d) => ({ ...d, "o.s": undefined }));
          for (const g of oracle(docs, ["s", "o.s"], ["n"], ["tag"], ["n", "tag"])) {
            const { group, ...want } = g;
            const got = s.agg("all", group);
            // The least and greatest of the texts that 0.13.5 wrote are those of the texts as they were given, whose order is another.
            if (older) for (const x of [got, want]) delete x.min.tag, delete x.max.tag;
            expect(flat(got), `seed ${seed}, step ${step}, ${JSON.stringify(group)}`).toEqual(flat(want));
            expect(s.agg("count", [group[0]]).count, `seed ${seed}, step ${step}`).toBe(want.count);
          }
        };
        /** Done, or refused with nothing changed (`check`): only where an older version may have counted it. */
        const allowed = (f: () => unknown): boolean => {
          try {
            f();
            return true;
          } catch (e) {
            if (!older) throw e;
            expect(String((e as Error).message)).toMatch(REBUILD);
            refused++;
            return false;
          }
        };
        check(0);
        for (let i = 1; i <= 25; i++) {
          const at = Math.floor(r() * ids.length);
          if (r() < 0.3 || !ids.length) ids.push(s.insert("t", doc()));
          else if (r() < 0.3) allowed(() => s.del(ids[at]!)) && ids.splice(at, 1);
          else allowed(() => s.patch(ids[at]!, r() < 0.5 ? { s: pick() } : doc()));
          check(i);
        }
        for (const id of ids) allowed(() => s.del(id));
        check(26);
        if (!older) expect(s.rows(), `seed ${seed}: nothing is left`).toEqual([0, 0, 0]);
      }
      expect(refused > 0).toBe(older);
    });
  });

  test("schema validation", () => {
    expect(() => defineSchema({ tables: { t: defineTable({ a: v.string() }).aggregate("x", { by: ["a"], sum: ["a"] as any }) } })).toThrow(/number or int64/);
    expect(() => defineSchema({ tables: { t: defineTable({ a: v.string() }).aggregate("x", { by: ["b" as any] }) } })).toThrow(/unknown field/);
    expect(() => defineSchema({ tables: { t: defineTable({ a: v.string() }).index("x", ["a"]).aggregate("x", { by: ["a"] }) } })).toThrow(/duplicate/);
  });
});

// Static types (checked by tsc, not run).
export function typed(ctx: QueryCtx<DM>) {
  const g = ctx.db.aggregate("orders", "per_shop").get(["a"]);
  const n: number = g.count + g.sum.amount;
  const q: bigint = g.sum.qty;
  const m: number | null = g.min.amount;
  const t: string | null = g.max.tag;
  // @ts-expect-error not configured
  void g.min.tag;
  // @ts-expect-error unknown aggregate
  ctx.db.aggregate("orders", "nope");
  const rows = ctx.db.aggregate("orders", "per_shop_status").range((r) => r.eq("shop", "a"));
  const s: string = rows[0]!.group[1];
  return [n, q, m, t, s];
}
