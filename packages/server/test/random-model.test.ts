// The engine against a plain JS model, by random walks: batches of mutations (nested ones, failed ones, increments),
// imports, deploys that add, drop and change indexes, and backfills in small steps, over values whose order or equality
// is easy to get wrong (`-0`, NaN, the infinities, int64 beside float64, absent beside null). After each commit every
// document is compared, and queries of every kind (scan, indexes, search, aggregates, merged streams, pages) with what
// the model says; a query whose result changed must have matched the commit's changes.
//
// Even seeds use ordinary numbers and compare the sums of aggregates too (a float sum depends on the order of adding
// once an infinity or a NaN is in it). `EMBER_WALK=41-2000` runs other seeds; the default takes some seconds.
import { expect, test } from "vitest";
import { compareBytes, compareValues, encodeKey, stringifyValue } from "@freecorps/ember-values";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, createMatchIndex, defineSchema, defineTable, defineTriggers, mergeStreams, mutationGeneric, queryGeneric, v } from "../src/index.ts";
import { prng } from "./fixtures.ts";

const [FIRST = 1, LAST = 40] = (process.env.EMBER_WALK ?? "").split("-").filter(Boolean).map(Number);
const STEPS = 60;

const anyValue = v.optional(v.union(v.null(), v.number(), v.int64(), v.string(), v.boolean()));
const fields = {
  g: anyValue,
  n: v.optional(v.union(v.number(), v.null())),
  i: v.optional(v.int64()),
  o: v.optional(v.object({ x: anyValue, y: v.optional(v.number()) })),
  s: v.string(),
};
/** What a deploy may give the table; `a2` and `d2` are the same names with other fields. */
const INDEXES: Record<string, (t: any) => any> = {
  a: (t) => t.index("by_g", ["g", "n"]),
  a2: (t) => t.index("by_g", ["n", "g"]),
  b: (t) => t.index("by_ox", ["o.x"]),
  c: (t) => t.searchIndex("find", { searchField: "s", filterFields: ["g", "o"] }),
  d: (t) => t.aggregate("agg", { by: ["g"], count: true, sum: ["n", "i"], min: ["n", "i"], max: ["n"] }),
  d2: (t) => t.aggregate("agg", { by: ["g", "o.x"], count: true, min: ["n"], sum: ["n"] }),
  e: (t) => t.aggregate("cnt", { by: ["n"], count: true }),
};
const DEPLOYS = [["a", "b", "c", "d", "e"], ["a", "d2", "c"], ["a2", "d", "e", "b"], ["b", "c"], ["a", "c", "d", "e"], []];
const log = () => defineTable({ of: v.string(), n: v.number() }).index("by_of", ["of"]).aggregate("c", { by: ["of"], count: true, sum: ["n"] });
const schemaOf = (has: string[]) => defineSchema({ tables: { t: has.reduce((t, k) => INDEXES[k]!(t), defineTable(fields) as any), log: log() } } as any);

const Q = (h: (db: any) => unknown) => queryGeneric({ handler: (ctx: any) => h(ctx.db) } as any) as any;
const at = (d: any, path: string) => path.split(".").reduce((x, k) => (x === null || typeof x !== "object" ? undefined : x[k]), d);
const sorted = (x: any): any => (Array.isArray(x) ? x.map(sorted) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sorted(x[k])])) : x);
/** One text for equal values, `-0` and NaN told apart. */
const text = (x: unknown) => stringifyValue(sorted(x));
const present = (d: object) => Object.fromEntries(Object.entries(d).filter(([, x]) => x !== undefined));
const idsOf = (docs: any[]) => docs.map((d) => d._id);

type Op =
  | { k: "insert"; doc: any; id?: string }
  | { k: "patch"; id: string; doc: any }
  | { k: "replace"; id: string; doc: any }
  | { k: "delete"; id: string }
  | { k: "increment"; id: string; field: "n" | "i"; by: number | bigint }
  | { k: "nested"; ops: Op[]; fail: boolean };
type Asked = { what: string; ask: (db: any) => unknown; expected: () => unknown };

for (let seed = FIRST; seed <= LAST; seed++) {
  test(`walk ${seed}`, () => {
    const r = prng(seed);
    const int = (n: number) => Math.floor(r() * n);
    const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
    const ordinary = seed % 2 === 0;
    const number = () => pick(ordinary ? [0, 1, 2, 2, 5, -1, 1.5] : [0, -0, NaN, Infinity, -Infinity, 1, 2, 5, -1, 1.5]);
    const small = () => pick(ordinary ? [0, 1, 2, 3, -1] : [0, -0, 1, 2, 3]);
    const value = () => pick<unknown>([undefined, null, number(), number(), BigInt(int(4)), 1, 1n, "1", "a", "", "a\u0000b", true, false]);
    const newDoc = () =>
      present({
        g: value(),
        n: pick([undefined, null, small(), small()]),
        i: pick([undefined, BigInt(int(5))]),
        o: pick([undefined, present({ x: value() }), present({ x: value(), y: number() })]),
        s: pick(["red fox", "blue fox", "red", "", "blue whale"]),
      }) as any;

    // -------------------------------------------------------------------------------------------- the model
    const model = new Map<string, any>();
    const created = new Map<string, number>();
    const docs = () => [...model.values()];
    const run = (m: Map<string, any>, op: Op): void => {
      if (op.k === "insert") m.set(op.id!, { ...op.doc, _id: op.id });
      else if (op.k === "patch") m.set(op.id, present({ ...m.get(op.id), ...op.doc }));
      else if (op.k === "replace") m.set(op.id, { ...op.doc, _id: op.id });
      else if (op.k === "delete") m.delete(op.id);
      else if (op.k === "increment") {
        const d = m.get(op.id);
        if (d[op.field] !== null) m.set(op.id, { ...d, [op.field]: (d[op.field] ?? (typeof op.by === "bigint" ? 0n : 0)) + (op.by as any) });
      } else if (!op.fail) for (const o of op.ops) run(m, o);
    };

    // -------------------------------------------------------------------------------------------- the engine
    const driver = createNodeSqliteDriver();
    let clock = 1_700_000_000_000;
    let has: string[] = pick([[], ["a", "d"], ["d", "c", "e"]]);
    let opened = 0;
    let plans: Array<{ ops: Op[]; fail: boolean }> = [];
    let nested: Op[] = [];
    const write = (ctx: any, op: Op): void => {
      if (op.k === "insert") op.id = ctx.db.insert("t", op.doc);
      else if (op.k === "patch") ctx.db.patch(op.id, op.doc);
      else if (op.k === "replace") ctx.db.replace(op.id, op.doc);
      else if (op.k === "delete") ctx.db.delete(op.id);
      else if (op.k === "increment") {
        if (ctx.db.get(op.id)[op.field] !== null) ctx.db.increment(op.id, op.field, op.by);
      } else {
        nested = op.ops;
        try {
          ctx.runMutation("m:nested", { fail: op.fail });
        } catch (e) {
          if (!op.fail || !/planned/.test((e as Error).message)) throw e;
        }
      }
    };
    const functions = {
      "m:nested": mutationGeneric({
        args: { fail: v.boolean() },
        handler: (ctx: any, a: any) => {
          for (const op of nested) write(ctx, op);
          if (a.fail) throw new Error("planned");
        },
      } as any),
      "m:run": mutationGeneric({
        args: { plan: v.number() },
        handler: (ctx: any, a: any) => {
          for (const op of plans[a.plan]!.ops) write(ctx, op);
          if (plans[a.plan]!.fail) throw new Error("planned");
        },
      } as any),
    };
    const triggers = defineTriggers({ t: (ctx: any, c: any) => void ctx.db.insert("log", { of: c.operation, n: 1 }) } as any);
    const open = () => {
      const e = createEngine({
        schema: schemaOf(has),
        functions,
        driver,
        triggers,
        now: () => (clock += int(2)),
        random: prng(seed * 7 + 1000 * ++opened),
        ...(int(3) === 0 ? { indexBuildBudget: { rows: 60, bytes: 1e6 } } : {}),
      } as any) as any;
      e.migrate();
      return e;
    };
    let engine = open();
    let staged = true;

    const newOp = (ids: Set<string>, depth = 0): Op => {
      const k = ids.size ? pick(["insert", "insert", "patch", "patch", "patch", "replace", "delete", "increment", ...(depth < 2 ? ["nested"] : [])]) : "insert";
      if (k === "insert") return { k, doc: newDoc() };
      if (k === "nested") {
        const inner = new Set(ids);
        const ops = Array.from({ length: 1 + int(3) }, () => newOp(inner, depth + 1));
        const fail = int(2) === 0;
        if (!fail) for (const id of ids) if (!inner.has(id)) ids.delete(id);
        return { k, ops, fail };
      }
      const id = pick([...ids]);
      if (k === "increment") return int(2) ? { k, id, field: "n", by: small() } : { k, id, field: "i", by: BigInt(int(3)) };
      if (k === "delete") {
        ids.delete(id);
        return { k, id };
      }
      if (k === "replace") return { k, id, doc: newDoc() };
      const doc = newDoc();
      const changed = pick([["n"], ["g"], ["o"], ["n", "g"], ["i"], ["s"], Object.keys(fields)]);
      return { k: "patch", id, doc: Object.fromEntries(changed.map((f) => [f, doc[f]])) };
    };

    // -------------------------------------------------------------------------------------------- the questions
    const inOrder = (by: string[], dir: number) => {
      const key = (d: any) => encodeKey([...by.map((f) => at(d, f)), created.get(d._id), d._id]);
      return (a: any, b: any) => dir * compareBytes(key(a), key(b));
    };
    const holds = (op: string, c: number) => (op === "eq" ? c === 0 : op === "neq" ? c !== 0 : op === "lt" ? c < 0 : op === "lte" ? c <= 0 : op === "gt" ? c > 0 : c >= 0);
    const ready = (index: string, ...of: string[]) => of.some((k) => has.includes(k)) && engine.indexReady("t", index);
    const question = (): Asked | null => {
      const dir = pick([1, -1]);
      const order = dir === 1 ? "asc" : "desc";
      const n = 1 + int(6);
      const field = pick(["g", "n", "o.x", "o.y", "i", "o"]);
      const x = field === "o" ? pick([undefined, null, 1]) : value();
      const op = pick(["eq", "neq", "lt", "lte", "gt", "gte"]);
      const passes = (d: any) => holds(op, compareValues(at(d, field), x));
      const filtered = (q: any) => q.filter((b: any) => b[op](b.field(field), x));
      const kind = pick(["scan", "page", "index", "nested index", "search", "aggregate", "aggregate range", "count", "merge"]);
      const what = (more: object = {}) => `${kind} ${order} ${n}, ${field} ${op} ${text({ x })}, ${text(more)}, indexes ${has}`;

      if (kind === "scan" || kind === "page") {
        const expected = () => idsOf(docs().filter(passes).sort(inOrder([], dir)).slice(0, n));
        const q = (db: any) => filtered(db.query("t").order(order));
        return { what: what(), ask: (db) => idsOf(kind === "scan" ? q(db).take(n) : q(db).paginate({ numItems: n, cursor: null }).page), expected };
      }
      if (kind === "index" && ready("by_g", "a", "a2")) {
        const by = has.includes("a") ? ["g", "n"] : ["n", "g"];
        const y = has.includes("a") ? value() : pick([undefined, null, 1, 2, 0, -0]);
        const bound = pick(["eq", "gt", "gte", "lt", "lte", "none"]);
        const inRange = (d: any) => bound === "none" || holds(bound, compareValues(at(d, by[0]!), y));
        return {
          what: what({ bound, y }),
          ask: (db) => idsOf(filtered(db.query("t").withIndex("by_g", (b: any) => (bound === "none" ? b : b[bound](by[0]!, y))).order(order)).take(n)),
          expected: () => idsOf(docs().filter(inRange).filter(passes).sort(inOrder(by, dir)).slice(0, n)),
        };
      }
      if (kind === "nested index" && ready("by_ox", "b")) {
        const y = value();
        return {
          what: what({ y }),
          ask: (db) => idsOf(filtered(db.query("t").withIndex("by_ox", (b: any) => b.eq("o.x", y)).order(order)).collect()),
          expected: () => idsOf(docs().filter((d) => compareValues(at(d, "o.x"), y) === 0 && passes(d)).sort(inOrder(["o.x"], dir))),
        };
      }
      if (kind === "search" && ready("find", "c")) {
        const term = pick(["fox", "re", "blue"]);
        const by = pick([null, "g", "o"]);
        const y = by === "o" ? present({ x: value() }) : value();
        const found = (d: any) => d.s.split(" ").some((w: string) => w.startsWith(term)) && (by === null || compareValues(d[by], y) === 0);
        return {
          what: what({ term, by, y }),
          ask: (db) => idsOf(db.query("t").withSearchIndex("find", (b: any) => (by === null ? b.search("s", term) : b.search("s", term).eq(by, y))).collect()).sort(),
          expected: () => idsOf(docs().filter(found)).sort(),
        };
      }
      if ((kind === "aggregate" || kind === "aggregate range") && ready("agg", "d", "d2")) {
        const one = has.includes("d");
        const [by, sum, min, max] = one ? [["g"], ["n", "i"], ["n", "i"], ["n"]] : [["g", "o.x"], ["n"], ["n"], []];
        const of = (ds: any[], f: string) => ds.map((d) => d[f]).filter((y) => y !== undefined && y !== null).sort(compareValues);
        const each = (fs: string[], fn: (f: string) => unknown) => Object.fromEntries(fs.map((f) => [f, fn(f)]));
        const total = (ds: any[], f: string) => of(ds, f).reduce((a, y) => a + y, f === "i" ? 0n : 0);
        const calc = (ds: any[]) => ({ count: ds.length, ...(ordinary ? { sum: each(sum, (f) => total(ds, f)) } : {}), min: each(min, (f) => of(ds, f)[0] ?? null), max: each(max, (f) => of(ds, f).at(-1) ?? null) });
        const got = (a: any) => ({ count: a.count, ...(ordinary ? { sum: a.sum } : {}), min: a.min, max: a.max });
        const members = (g: unknown[]) => docs().filter((d) => by.every((f, i) => compareValues(at(d, f), g[i]) === 0));
        const boxed = (g: unknown[]) => g.map((y) => ({ y }));
        if (kind === "aggregate") {
          const g = by.map(value);
          return { what: what({ g: boxed(g) }), ask: (db) => got(db.aggregate("t", "agg").get(g)), expected: () => calc(members(g)) };
        }
        return {
          what: what(),
          ask: (db) => db.aggregate("t", "agg").range(undefined, { order, limit: n }).map((a: any) => ({ g: boxed(a.group), ...got(a) })),
          expected: () => {
            const groups = new Map(docs().map((d) => by.map((f) => at(d, f))).map((g) => [encodeKey(g).join(), g]));
            return [...groups.values()].sort((a, b) => dir * compareBytes(encodeKey(a), encodeKey(b))).slice(0, n).map((g) => ({ g: boxed(g), ...calc(members(g)) }));
          },
        };
      }
      if (kind === "count" && ready("cnt", "e")) {
        const y = pick([undefined, null, 0, -0, 1, 2]);
        return { what: what({ y }), ask: (db) => db.aggregate("t", "cnt").get([y]).count, expected: () => docs().filter((d) => compareValues(d.n, y) === 0).length };
      }
      if (kind === "merge" && ready("by_g", "a")) {
        const ys = [value(), value(), value()];
        const stream = (db: any, y: unknown, i: number) => {
          const s = db.query("t").withIndex("by_g", (b: any) => b.eq("g", y)).order(order);
          return i === 1 ? filtered(s) : s;
        };
        return {
          what: what({ ys: ys.map((y) => ({ y })) }),
          ask: (db) => idsOf(mergeStreams(ys.map((y, i) => stream(db, y, i)) as any, ["n"] as any).take(n) as any),
          expected: () => idsOf(docs().filter((d) => ys.some((y, i) => compareValues(d.g, y) === 0 && (i !== 1 || passes(d)))).sort(inOrder(["n"], dir)).slice(0, n)),
        };
      }
      return null;
    };
    const check = (q: Asked, when: string) => {
      const out = engine.runQuery(Q(q.ask));
      expect(text(out.value), `${when}: ${q.what}`).toBe(text(q.expected()));
      return out;
    };
    /** Every document as the model has it; their creation times are taken from the engine. */
    const sameDocs = (when: string) => {
      const stored = engine.runQuery(Q((db) => db.query("t").collect())).value as any[];
      for (const { _creationTime, ...doc } of stored) {
        created.set(doc._id, _creationTime);
        expect(text(doc), when).toBe(text(model.get(doc._id)));
      }
      expect(stored.length, when).toBe(model.size);
    };

    // -------------------------------------------------------------------------------------------- the steps
    const commit = (when: string) => {
      const live = [];
      for (let i = 0; i < 6; i++) {
        const q = question();
        if (!q) continue;
        const { value: was, readSet } = check(q, when);
        live.push({ q, was: text(was), readSet });
      }
      const after = new Map(model);
      const ids = new Set(model.keys());
      const size = 1 + int(3);
      plans = Array.from({ length: size }, () => {
        const mine = new Set(ids);
        const plan = { ops: Array.from({ length: 1 + int(4) }, () => newOp(mine)), fail: size > 1 && int(3) === 0 };
        if (!plan.fail) for (const id of ids) if (!mine.has(id)) ids.delete(id);
        return plan;
      });
      const out = engine.runMutationBatch(plans.map((_, plan) => ({ name: "m:run", args: { plan }, ctx: { identity: null } })));
      const changes: any[] = [];
      out.forEach((o: any, i: number) => {
        expect(o.ok, `${when}: ${JSON.stringify(o.error)}`).toBe(!plans[i]!.fail);
        if (!o.ok) return;
        for (const op of plans[i]!.ops) run(after, op);
        changes.push(...o.changes);
      });
      model.clear();
      for (const [id, doc] of after) model.set(id, doc);
      sameDocs(when);
      const index = createMatchIndex<number>(schemaOf(has) as any);
      live.forEach((s, i) => index.set(i, s.readSet));
      const matched = index.match(changes).exact;
      live.forEach((s, i) => {
        if (text(engine.runQuery(Q(s.q.ask)).value) === s.was) return;
        expect([engine.matches(s.readSet, changes), matched.has(i)], `${when}: a commit that changed ${s.q.what} did not match it`).toEqual([true, true]);
      });
    };
    const importSome = (when: string) => {
      engine.importer.begin({ foreignIds: null, tables: ["t"] });
      for (let batches = 1 + int(2); batches > 0; batches--) {
        const rows = new Map<string, any>();
        for (let n = 1 + int(4); n > 0; n--) {
          let id = model.size && int(3) ? pick([...model.keys()]) : undefined;
          if (id === undefined) {
            const op: Op = { k: "insert", doc: { s: "x" } };
            plans = [{ ops: [op], fail: false }];
            engine.runMutation("m:run", { plan: 0 });
            id = op.id!;
          }
          rows.set(id, { ...newDoc(), _id: id, _creationTime: created.get(id) ?? clock - int(5) });
        }
        expect(engine.importer.documents("t", [...rows.values()]).invalid, when).toEqual([]);
        for (const { _creationTime, ...doc } of rows.values()) {
          model.set(doc._id, doc);
          created.set(doc._id, _creationTime);
        }
        if (int(3) === 0) engine.backfillStep(3);
        // A deploy while the import is open.
        if (int(6) === 0) {
          has = pick(DEPLOYS);
          engine = open();
        }
      }
      engine.importer.finish();
      staged = true;
      sameDocs(when);
    };
    for (let step = 0; step < STEPS; step++) {
      commit(`step ${step}`);
      if (int(6) === 0) importSome(`the import of step ${step}`);
      if (staged && int(2)) staged = !engine.backfillStep(1 + int(9)).done;
      if (int(5) === 0) {
        if (int(2)) has = pick(DEPLOYS);
        engine = open();
        staged = true;
      }
    }
    while (!engine.backfillStep(50).done);
    for (let i = 0; i < 60; i++) {
      const q = question();
      if (q) check(q, "at the end");
    }
    if (ready("find", "c")) driver.exec(`INSERT INTO "t__find" ("t__find", rank) VALUES ('integrity-check', 1)`);
    driver.close();
  });
}
