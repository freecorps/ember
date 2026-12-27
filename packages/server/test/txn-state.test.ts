import { describe, expect, expectTypeOf, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  anyComponents as components,
  composeApp,
  createEngine,
  defineApp,
  defineComponent,
  defineSchema,
  defineTable,
  defineTriggers,
  defineTxnState,
  internalMutationGeneric,
  mutationGeneric,
  queryGeneric,
  trigger,
  v,
  type AnyRegisteredFunction,
  type Change,
  type DataModelFromSchema,
  type DefineTriggers,
  type DefineTxnState,
  type Limits,
  type TxnStateSlot,
} from "../src/index.ts";
import type { GenericId as Id } from "@freecorps/ember-values";

// A library: loans of books, a search row per book, and totals. What a transaction touched is written out once, at its end.
const schema = defineSchema({
  tables: {
    books: defineTable({ title: v.string() }),
    loans: defineTable({ bookId: v.string(), who: v.string() }),
    search: defineTable({ bookId: v.string(), text: v.string() }),
    totals: defineTable({ n: v.number() }),
    log: defineTable({ what: v.string() }),
  },
  privateSql: { tables: ["notes"], ddl: ["CREATE TABLE IF NOT EXISTS notes (n INTEGER)"] },
});
type DM = DataModelFromSchema<typeof schema>;
// Untyped on purpose: the types have their own test.
type Ctx = any;

const mutation = (handler: (ctx: Ctx, a: any) => unknown) => internalMutationGeneric({ args: { a: v.optional(v.any()) }, handler: handler as any }) as unknown as AnyRegisteredFunction;
const insertLoan = mutation((ctx, { a }) => ctx.db.insert("loans", { bookId: a.bookId ?? a, who: a.who ?? "ana" }));

function setup(o: { triggers?: unknown; limits?: Partial<Limits>; functions?: Record<string, unknown> } = {}) {
  let clock = 1_700_000_000_000;
  const all = queryGeneric({ args: { table: v.string() }, handler: (ctx: any, { table }: { table: string }) => ctx.db.query(table).collect() });
  const e = createEngine({
    schema,
    functions: { lib: { all, loan: insertLoan, ...o.functions } },
    driver: createNodeSqliteDriver(),
    now: () => (clock += 1),
    ...(o.triggers ? { triggers: o.triggers as Record<string, unknown> } : {}),
    ...(o.limits ? { limits: o.limits } : {}),
  });
  e.migrate();
  const rows = (table: string) => e.runQuery("lib:all", { table }).value as Array<Record<string, any>>;
  return { e, rows, log: () => rows("log").map((d) => d.what), run: (handler: (ctx: Ctx, a: any) => unknown, a?: unknown) => e.runMutation(mutation(handler), a === undefined ? {} : { a }) };
}
const code = (c: string) => expect.objectContaining({ code: c });
const say = (ctx: Ctx, what: string) => ctx.db.insert("log", { what });

/** The books a transaction touched, reindexed once each at its end; filled by a trigger. */
const touched = () =>
  defineTxnState("touched", {
    create: () => new Set<string>(),
    flush: (ctx, ids) => {
      for (const bookId of ids) ctx.db.insert("search", { bookId, text: `book ${bookId}` });
    },
  });
const fills = (slot: TxnStateSlot<Set<string>>) => ({ loans: (ctx: Ctx, c: Change<any>) => void ctx.txn.get(slot).add((c.newDoc ?? c.oldDoc).bookId) });

describe("defineTxnState", () => {
  test("one value per transaction: made on first use, shared by the handler, a middleware and triggers, flushed once", () => {
    let made = 0;
    const seen: string[][] = [];
    const slot = defineTxnState("touched", { create: () => (made++, new Set<string>()), flush: (_ctx, ids) => void seen.push([...ids]) });
    const s = setup({ triggers: fills(slot) });
    const withSlot = mutationGeneric.use((ctx) => {
      ctx.txn.get(slot).add("from the middleware");
      return { onSuccess: () => void ctx.txn.get(slot).add("from onSuccess") };
    });
    s.e.runMutation(
      withSlot({
        args: {},
        handler: (ctx) => {
          ctx.db.insert("loans", { bookId: "b1", who: "ana" });
          ctx.db.insert("loans", { bookId: "b1", who: "bia" });
          expect([...ctx.txn.get(slot)]).toEqual(["from the middleware", "b1"]);
        },
      }) as unknown as AnyRegisteredFunction,
    );
    expect(seen).toEqual([["from the middleware", "b1", "from onSuccess"]]);
    expect(made).toBe(1);
    // Not used: not made, not flushed. The next one that uses it starts from nothing.
    s.run((ctx) => say(ctx, "x"));
    expect(made).toBe(1);
    s.e.runMutation("lib:loan", { a: "b2" });
    expect(seen[1]).toEqual(["b2"]);
    expect(made).toBe(2);
  });

  test("a flush's writes are the mutation's: its changes, its jobs, and gone with it when it fails", () => {
    const slot = touched();
    const s = setup({ triggers: fills(slot) });
    const r = s.e.runMutation("lib:loan", { a: "b1" });
    expect(r.changes.map((c) => c.table).sort()).toEqual(["loans", "search"]);
    expect(s.rows("search")).toMatchObject([{ bookId: "b1" }]);
    expect(() =>
      s.run((ctx) => {
        ctx.db.insert("loans", { bookId: "b2", who: "ana" });
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(s.rows("search")).toHaveLength(1);
    const jobs = defineTxnState("jobs", { create: () => ({}), flush: (ctx) => void (ctx as Ctx).scheduler.runAfter(0, "lib:loan", { a: "b9" }) });
    expect(s.run((ctx) => void ctx.txn.get(jobs)).scheduled).toHaveLength(1);
  });

  test("a throw in a flush fails the whole mutation, and in a batch that item alone", () => {
    const slot = defineTxnState("strict", {
      create: () => [] as string[],
      flush: (ctx, ids) => {
        for (const id of ids) say(ctx, id);
        if (ids.includes("bad")) throw new Error("cannot index");
      },
    });
    const s = setup({ triggers: { loans: (ctx: Ctx, c: Change<any>) => void ctx.txn.get(slot).push(c.newDoc.bookId) } });
    expect(() => s.e.runMutation("lib:loan", { a: "bad" })).toThrow("cannot index");
    expect([s.rows("loans"), s.log()]).toEqual([[], []]);
    // The batch runs again one by one: each run has new state, and nothing of the first pass stays.
    const out = s.e.runMutationBatch(["b1", "bad", "b2"].map((a) => ({ name: "lib:loan", args: { a }, ctx: { identity: null } })));
    expect(out.map((r) => r.ok)).toEqual([true, false, true]);
    expect([s.rows("loans").map((d) => d.bookId), s.log()]).toEqual([["b1", "b2"], ["b1", "b2"]]);
  });

  test("slots flush by order, then by name; one without a flush only carries its value", () => {
    const slot = (name: string, order?: number) => defineTxnState(name, { create: () => name, flush: (ctx, n) => void say(ctx, n), ...(order === undefined ? {} : { order }) });
    const [last, b, a, first] = [slot("last", 2), slot("b", 1), slot("a", 1), slot("first")];
    const carried = defineTxnState("carried", { create: () => ({ n: 0 }), order: -1 });
    const s = setup();
    s.run((ctx) => {
      for (const x of [last, b, a, first]) ctx.txn.get(x);
      ctx.txn.get(carried).n++;
      expect(ctx.txn.get(carried).n).toBe(1);
    });
    expect(s.log()).toEqual(["first", "a", "b", "last"]);
  });

  test("a flush reads and fills slots of its own order or later; its own starts a new round", () => {
    const order: string[] = [];
    const later = defineTxnState("later", { create: () => [] as number[], flush: (_ctx, x) => void order.push(`later ${x}`), order: 5 });
    const self: TxnStateSlot<number[]> = defineTxnState("self", {
      create: () => [] as number[],
      flush: (ctx, x) => {
        order.push(`self ${x}`);
        expect(ctx.txn.get(later)).not.toBe(x);
        ctx.txn.get(later).push(x[0]!);
        if (x[0]! < 3) ctx.txn.get(self).push(x[0]! + 1);
      },
      order: 1,
    });
    setup().run((ctx) => void ctx.txn.get(self).push(1));
    expect(order).toEqual(["self 1", "self 2", "self 3", "later 1,2,3"]);
  });

  test("a flush that uses a slot whose turn is over throws TxnStateFlushed: directly, through a trigger, and when it had no value", () => {
    const search = defineTxnState("search", { create: () => new Set<string>(), flush: (ctx) => void say(ctx, "search"), order: 1 });
    const totals = (then: (ctx: Ctx) => void) => defineTxnState("totals", { create: () => ({}), flush: (ctx) => then(ctx), order: 2 });
    const direct = totals((ctx) => ctx.txn.get(search).add("late"));
    const byTrigger = totals((ctx) => ctx.db.insert("loans", { bookId: "late", who: "ana" }));
    for (const slot of [direct, byTrigger]) {
      const fresh = setup({ triggers: { loans: (ctx: Ctx) => void ctx.txn.get(search).add("x") } });
      for (const used of [true, false]) {
        const run = () => fresh.run((ctx) => { if (used) ctx.txn.get(search); ctx.txn.get(slot); });
        expect(run).toThrow(code("TxnStateFlushed"));
        expect(run).toThrow(/totals \(order 2\) used search \(order 1\)/);
      }
      expect([fresh.log(), fresh.rows("loans")]).toEqual([[], []]);
    }
  });

  test("triggers fire on a flush's writes, and what they fill is flushed too", () => {
    const slot = defineTxnState("words", { create: () => [] as string[], flush: (ctx, w) => void ctx.db.insert("search", { bookId: "b", text: w.join(" ") }), order: 1 });
    const count = defineTxnState("count", { create: () => ({ n: 0 }), flush: (ctx, c) => void ctx.db.insert("totals", { n: c.n }), order: 2 });
    const s = setup({ triggers: { loans: (ctx: Ctx) => void ctx.txn.get(slot).push("w"), search: (ctx: Ctx) => void ctx.txn.get(count).n++ } });
    s.run((ctx) => { for (const who of ["a", "b"]) ctx.db.insert("loans", { bookId: "b", who }); });
    expect(s.rows("search")).toMatchObject([{ text: "w w" }]);
    expect(s.rows("totals")).toMatchObject([{ n: 1 }]);
  });

  test("a flush that never ends stops at limits.triggerRuns, with or without triggers", () => {
    const loop: TxnStateSlot<object> = defineTxnState("loop", { create: () => ({}), flush: (ctx) => void ctx.txn.get(loop) });
    for (const triggers of [undefined, { loans: () => {} }]) {
      const s = setup({ limits: { triggerRuns: 20 }, ...(triggers ? { triggers } : {}) });
      expect(() => s.run((ctx) => void ctx.txn.get(loop))).toThrow(code("TriggerLoop"));
    }
    // One budget: 3 trigger runs and 1 flush are 4 runs.
    const slot = touched();
    const three = (ctx: Ctx) => { for (const bookId of ["1", "2", "3"]) ctx.db.insert("loans", { bookId, who: "a" }); };
    expect(() => setup({ limits: { triggerRuns: 3 }, triggers: fills(slot) }).run(three)).toThrow(code("TriggerLoop"));
    expect(() => setup({ limits: { triggerRuns: 4 }, triggers: fills(slot) }).run(three)).not.toThrow();
  });

  test("the budget of runs is one for the mutation and those it calls", () => {
    const slot = touched();
    // Each nested call is one trigger run and one flush.
    const three = (ctx: Ctx) => { for (const a of ["1", "2", "3"]) ctx.runMutation("lib:loan", { a }); };
    expect(() => setup({ limits: { triggerRuns: 5 }, triggers: fills(slot) }).run(three)).toThrow(code("TriggerLoop"));
    expect(() => setup({ limits: { triggerRuns: 6 }, triggers: fills(slot) }).run(three)).not.toThrow();
  });

  test("a flush runs after the returns check: a wrong result is refused before it", () => {
    let flushed = 0;
    const slot = defineTxnState("f", { create: () => ({}), flush: () => void flushed++ });
    const returning = (value: unknown) => mutationGeneric({ args: {}, returns: v.string(), handler: ((ctx: Ctx) => { ctx.txn.get(slot); return value; }) as never }) as unknown as AnyRegisteredFunction;
    const s = setup();
    expect(() => s.e.runMutation(returning(1))).toThrow(code("ValidationError"));
    expect(flushed).toBe(0);
    s.e.runMutation(returning("ok"));
    expect(flushed).toBe(1);
  });

  test("a call from a flush is one level deeper than one from the handler", () => {
    let calls = 0;
    const again: TxnStateSlot<object> = defineTxnState("again", { create: () => ({}), flush: (ctx) => void (ctx as Ctx).runMutation("lib:again") });
    const s = setup({ functions: { again: mutation((ctx) => { calls++; ctx.txn.get(again); }) } });
    expect(() => s.e.runMutation("lib:again")).toThrow(/Too many nested calls \(limit 32\)/);
    // Two levels each time, one for the flush's ctx and one for its call: at 0, 2, ... 32.
    expect(calls).toBe(17);
  });

  test("a flush may use for the first time a slot of an earlier order that has no flush of its own", () => {
    const carried = defineTxnState("carried", { create: () => ({ n: 1 }), order: 1 });
    const seen: number[] = [];
    const slot = defineTxnState("f", { create: () => ({}), flush: (ctx) => void seen.push(ctx.txn.get(carried).n), order: 2 });
    setup().run((ctx) => void ctx.txn.get(slot));
    expect(seen).toEqual([1]);
  });

  test("a flush has the mutation's write limit, not one of its own", () => {
    const slot = touched();
    const s = setup({ limits: { rowsWritten: 3 }, triggers: fills(slot) });
    expect(() => s.run((ctx) => { for (const bookId of ["1", "2"]) ctx.db.insert("loans", { bookId, who: "a" }); })).toThrow(code("TooManyWrites"));
    expect(s.rows("loans")).toEqual([]);
  });

  test("create and flush are synchronous", () => {
    const s = setup();
    const flush = defineTxnState("f", { create: () => 1, flush: (async () => {}) as never });
    const create = defineTxnState("c", { create: async () => 1 });
    expect(() => s.run((ctx) => void ctx.txn.get(flush))).toThrow(code("AsyncHandler"));
    expect(() => s.run((ctx) => void ctx.txn.get(create))).toThrow(code("AsyncHandler"));
  });

  test("what is not a slot, a wrong option, and two slots of one name are refused", () => {
    const s = setup();
    for (const x of [undefined, null, {}, "touched"]) expect(() => s.run((ctx) => ctx.txn.get(x))).toThrow(code("InvalidTxnState"));
    for (const o of [undefined, {}, { create: 1 }, { create: () => 1, flush: 1 }, { create: () => 1, order: Number.NaN }, { create: () => 1, order: "1" }])
      expect(() => defineTxnState("x", o as never)).toThrow(code("InvalidTxnState"));
    expect(() => defineTxnState("", { create: () => 1 })).toThrow(code("InvalidTxnState"));
    const [one, two] = [defineTxnState("same", { create: () => 1 }), defineTxnState("same", { create: () => 2 })];
    expect(() => s.run((ctx) => void (ctx.txn.get(one), ctx.txn.get(two)))).toThrow(/Two transaction states are named "same"/);
    // Also when each is used in a mutation of its own.
    expect(() => s.run((ctx) => ctx.txn.get(two))).toThrow(code("InvalidTxnState"));
    // One whose create threw was never used: it does not keep the name.
    const broken = defineTxnState("free", { create: () => { throw new Error("cannot"); } });
    expect(() => s.run((ctx) => ctx.txn.get(broken))).toThrow("cannot");
    expect(s.run((ctx) => ctx.txn.get(defineTxnState("free", { create: () => 3 }))).value).toBe(3);
  });
});

describe("transaction state and what is rolled back", () => {
  test("a nested ctx.runMutation has its own state, flushed inside its savepoint", () => {
    const rounds: string[][] = [];
    const slot = defineTxnState("touched", {
      create: () => new Set<string>(),
      flush: (ctx, ids) => { rounds.push([...ids]); say(ctx, [...ids].join()); if (ids.has("bad")) throw new Error("bad flush"); },
    });
    const s = setup({ triggers: fills(slot) });
    s.run((ctx) => {
      ctx.db.insert("loans", { bookId: "outer", who: "a" });
      ctx.runMutation("lib:loan", { a: "inner" });
      // Flushed when it returned: the caller sees its rows, and not its state.
      expect(ctx.db.query("log").collect().map((d: any) => d.what)).toEqual(["inner"]);
      expect([...ctx.txn.get(slot)]).toEqual(["outer"]);
      // One whose flush throws is undone alone, state and all: the caller's is as it was.
      expect(() => ctx.runMutation("lib:loan", { a: "bad" })).toThrow("bad flush");
      expect([...ctx.txn.get(slot)]).toEqual(["outer"]);
    });
    expect(rounds).toEqual([["inner"], ["bad"], ["outer"]]);
    expect(s.log()).toEqual(["inner", "outer"]);
    expect(s.rows("loans").map((d) => d.bookId)).toEqual(["outer", "inner"]);
  });

  test("a trigger of a nested mutation's write, run by the caller's queue, fills the caller's state: nothing is lost", () => {
    const slot = touched();
    const s = setup({
      triggers: {
        ...fills(slot),
        books: (ctx: Ctx, c: Change<any>) => void ctx.runMutation("lib:loan", { a: c.id }),
      },
    });
    const id = s.run((ctx) => ctx.db.insert("books", { title: "t" })).value;
    expect(s.rows("loans")).toMatchObject([{ bookId: id }]);
    expect(s.rows("search")).toMatchObject([{ bookId: id }]);
  });

  test("a slot used in a part that rolled back, its error caught, throws TxnStateRolledBack at its next use or its flush", () => {
    const slot = touched();
    const other = defineTxnState("other", { create: () => ({}), flush: (ctx) => void say(ctx, "other") });
    const triggers = {
      loans: [fills(slot).loans, (_ctx: Ctx, c: Change<any>) => { if (c.newDoc?.bookId === "bad") throw new Error("refused"); }],
    };
    const s = setup({ triggers });
    const failing: Record<string, (ctx: Ctx) => void> = {
      "a write whose trigger threw": (ctx) => ctx.db.insert("loans", { bookId: "bad", who: "a" }),
      "ctx.sql.transaction": (ctx) => ctx.sql.transaction(() => { ctx.db.insert("loans", { bookId: "ok", who: "a" }); throw new Error("no"); }),
      "a direct use in it": (ctx) => ctx.sql.transaction(() => { ctx.txn.get(slot); throw new Error("no"); }),
    };
    for (const [name, fail] of Object.entries(failing)) {
      for (const before of [true, false]) {
        for (const again of [true, false]) {
          const run = () =>
            s.run((ctx) => {
              if (before) ctx.db.insert("loans", { bookId: "kept", who: "a" });
              try { fail(ctx); } catch {}
              if (again) ctx.txn.get(slot);
            });
          expect(run, `${name}, before ${before}, again ${again}`).toThrow(code("TxnStateRolledBack"));
        }
      }
    }
    expect([s.rows("loans"), s.rows("search")]).toEqual([[], []]);
    // One not used inside it is as good as before, and a part that did not throw spoils nothing.
    s.run((ctx) => {
      ctx.txn.get(other);
      ctx.db.insert("loans", { bookId: "kept", who: "a" });
      ctx.sql.transaction(() => ctx.db.insert("loans", { bookId: "fine", who: "a" }));
      try { ctx.sql.transaction(() => { throw new Error("no"); }); } catch {}
    });
    expect(s.log()).toEqual(["other"]);
    expect(s.rows("search").map((d) => d.bookId)).toEqual(["kept", "fine"]);
    // The way out the message names: that part in a nested mutation.
    s.run((ctx) => {
      ctx.db.insert("loans", { bookId: "mine", who: "a" });
      try { ctx.runMutation("lib:loan", { a: "bad" }); } catch {}
    });
    expect(s.rows("search").map((d) => d.bookId)).toEqual(["kept", "fine", "mine"]);
  });

  test("a part of a nested call that rolls back spoils what the caller's ctx, kept by a closure, filled in it", () => {
    const slot = touched();
    let outer: Ctx;
    const inside = (ctx: Ctx, bookId: string, fail: boolean) => {
      try { ctx.sql.transaction(() => { outer.db.insert("loans", { bookId, who: "a" }); if (fail) throw new Error("no"); }); } catch {}
    };
    const s = setup({ triggers: fills(slot), functions: { part: mutation((ctx, { a }) => inside(ctx, a.bookId, a.fail)) } });
    const run = (fail: boolean) => () => s.run((ctx) => { outer = ctx; ctx.runMutation("lib:part", { a: { bookId: "b", fail } }); });
    expect(run(true)).toThrow(code("TxnStateRolledBack"));
    expect([s.rows("loans"), s.rows("search")]).toEqual([[], []]);
    expect(run(false)).not.toThrow();
    expect(s.rows("search")).toMatchObject([{ bookId: "b" }]);
    // The other way round: a part of the caller's that rolls back takes the nested call's with it, and spoils nothing after it.
    s.run((ctx) => {
      try { ctx.sql.transaction(() => { ctx.runMutation("lib:loan", { a: "gone" }); throw new Error("no"); }); } catch {}
      ctx.db.insert("loans", { bookId: "c", who: "a" });
    });
    expect(s.rows("search").map((d) => d.bookId)).toEqual(["b", "c"]);
  });

  test("ctx.txn does not outlive its mutation, nor a nested mutation's ctx the nested one", () => {
    const slot = touched();
    let kept: Ctx;
    const s = setup({ triggers: fills(slot), functions: { keep: mutation((ctx) => { kept = ctx; }) } });
    s.run((ctx) => { kept = ctx; });
    // As ctx.db: refused by the transaction that ended, not by the state.
    expect(() => kept.txn.get(slot)).toThrow(code("AsyncHandler"));
    s.run((ctx) => {
      ctx.runMutation("lib:keep");
      expect(() => kept.txn.get(slot)).toThrow(code("TxnStateFlushed"));
      // A write through it stands alone: what its trigger fills is flushed with it.
      kept.db.insert("loans", { bookId: "late", who: "a" });
      expect(ctx.db.query("search").collect()).toMatchObject([{ bookId: "late" }]);
    });
    expect(s.rows("search")).toHaveLength(1);
  });

  test("lateCtx (emberTest's async t.run): each late write flushes what its triggers filled", () => {
    const slot = touched();
    const s = setup({ triggers: fills(slot) });
    let late: Ctx;
    s.e.runMutation(mutation((ctx) => { late = ctx; ctx.db.insert("loans", { bookId: "1", who: "a" }); }), {}, undefined, { lateCtx: () => true });
    expect(s.rows("search").map((d) => d.bookId)).toEqual(["1"]);
    late.db.insert("loans", { bookId: "2", who: "a" });
    expect(s.rows("search").map((d) => d.bookId)).toEqual(["1", "2"]);
    expect(() => late.txn.get(slot)).toThrow(code("TxnStateFlushed"));
  });

  test("runMutationHeld (convexTest's t.run): one mutation across awaits, flushed once at its end, and its ctx ends with it", async () => {
    const slot = touched();
    const s = setup({ triggers: fills(slot) });
    let kept: Ctx;
    const ran = await s.e.runMutationHeld(mutation(async (ctx) => {
      kept = ctx;
      ctx.db.insert("loans", { bookId: "1", who: "a" });
      await Promise.resolve();
      ctx.db.insert("loans", { bookId: "2", who: "a" });
      expect(ctx.db.query("search").collect()).toEqual([]);
      return "answer";
    }));
    expect(ran.value).toBe("answer");
    // One change record, of every write: what other shards and subscribers are told.
    expect(ran.changes.map((c) => c.table).sort()).toEqual(["loans", "loans", "search", "search"]);
    expect(s.rows("search").map((d) => d.bookId).sort()).toEqual(["1", "2"]);
    expect(() => kept.db.insert("loans", { bookId: "3", who: "a" })).toThrow(code("AsyncHandler"));

    await expect(s.e.runMutationHeld(mutation(async (ctx) => { kept = ctx; await Promise.resolve(); throw new Error("late"); }))).rejects.toThrow("late");
    expect(() => kept.db.query("loans").collect()).toThrow(code("AsyncHandler"));
  });

  test("lateCtx: a late write whose flush failed leaves nothing for the next; a mutation that throws never goes on", () => {
    const search = defineTxnState("search", { create: () => [] as string[], flush: (ctx, xs) => { for (const x of xs) say(ctx, x); }, order: 1 });
    const strict = defineTxnState("strict", { create: () => ({}), flush: () => { throw new Error("cannot index"); }, order: 2 });
    const s = setup({ triggers: { loans: (ctx: Ctx) => void ctx.txn.get(strict), books: (ctx: Ctx, c: Change<any>) => void ctx.txn.get(search).push(c.newDoc.title) } });
    let late: Ctx;
    const begin = (first: (ctx: Ctx) => void) => s.e.runMutation(mutation((ctx) => { late = ctx; first(ctx); }), {}, undefined, { lateCtx: () => true });
    begin(() => {});
    expect(() => late.db.insert("loans", { bookId: "1", who: "a" })).toThrow("cannot index");
    late.db.insert("books", { title: "after" });
    expect([s.rows("loans"), s.log()]).toEqual([[], ["after"]]);
    expect(() => begin((ctx) => ctx.db.insert("loans", { bookId: "1", who: "a" }))).toThrow("cannot index");
    expect(() => late.db.insert("books", { title: "never" })).toThrow(code("AsyncHandler"));
    expect(s.rows("books")).toHaveLength(1);
  });

  test("a component's functions have none; a query has no ctx.txn", () => {
    const slot = touched();
    const c = defineComponent({
      name: "c",
      schema: defineSchema({ tables: { items: defineTable({ k: v.string() }) } }),
      functions: { lib: { use: mutationGeneric({ args: {}, handler: (ctx: any) => ctx.txn.get(slot) }) } },
    });
    let query: Ctx;
    const app = composeApp({
      schema,
      functions: {
        f: {
          use: mutation((ctx) => ctx.runMutation((components as any).c.lib.use)),
          q: queryGeneric({ args: {}, handler: (ctx: any) => { query = ctx; } }),
        },
      },
      app: defineApp().use(c, { name: "c" }),
    });
    const e = createEngine({ schema: app.schema, functions: app.functions, driver: createNodeSqliteDriver() });
    e.migrate();
    e.runQuery("f:q");
    expect("txn" in query).toBe(false);
    expect(() => e.runMutation("f:use")).toThrow(/ctx\.txn is for the app's own mutations and triggers/);
  });
});

describe("keep: true", () => {
  /** What a transaction touched, whose flush asks at its end whether more was added. */
  const kept = (o: { flush?: (ctx: Ctx, ids: Set<string>) => void; order?: number } = {}) => {
    const flushed: string[][] = [];
    const slot: TxnStateSlot<Set<string>> = defineTxnState("kept", { create: () => new Set<string>(), flush: (ctx, ids) => { flushed.push([...ids]); o.flush?.(ctx, ids); }, keep: true, ...(o.order === undefined ? {} : { order: o.order }) });
    return { slot, flushed };
  };

  test("one value until the mutation ends: its own flush, a trigger of it and a later flush get the same, and it is flushed once", () => {
    const got: unknown[] = [];
    const { slot, flushed } = kept({
      order: 1,
      flush: (ctx, ids) => {
        got.push(ctx.txn.get(slot) === ids);
        ctx.db.insert("loans", { bookId: "by its flush", who: "a" });
        got.push([...ids]);
      },
    });
    const later = defineTxnState("later", { create: () => ({}), flush: (ctx) => { got.push([...ctx.txn.get(slot)]); ctx.db.insert("loans", { bookId: "by a later one", who: "a" }); got.push(ctx.txn.get(slot).size); }, order: 2 });
    const s = setup({ triggers: fills(slot) });
    s.run((ctx) => { ctx.txn.get(later); ctx.db.insert("loans", { bookId: "b1", who: "a" }); });
    expect(flushed).toEqual([["b1"]]);
    expect(got).toEqual([true, ["b1", "by its flush"], ["b1", "by its flush"], 3]);
    expect(s.rows("loans").map((d) => d.bookId)).toEqual(["b1", "by its flush", "by a later one"]);
    // The next mutation starts from nothing.
    s.e.runMutation("lib:loan", { a: "b2" });
    expect(flushed).toEqual([["b1"], ["b2"]]);
  });

  test("its flush finds what came too late, and says so with an error of its own", () => {
    const { slot } = kept({ flush: (ctx, ids) => { const n = ids.size; for (const id of ids) ctx.db.insert("search", { bookId: id, text: "t" }); if (ids.size !== n) throw new Error("late"); } });
    const s = setup({ triggers: { ...fills(slot), search: (ctx: Ctx, c: Change<any>) => { if (c.newDoc!.bookId === "again") ctx.txn.get(slot).add("late one"); } } });
    s.e.runMutation("lib:loan", { a: "b1" });
    expect(() => s.e.runMutation("lib:loan", { a: "again" })).toThrow("late");
    expect(s.rows("loans").map((d) => d.bookId)).toEqual(["b1"]);
  });

  test("a later flush that is the first to use it: its turn is over, and it was never flushed", () => {
    const { slot, flushed } = kept({ order: 1 });
    const later = defineTxnState("later", { create: () => ({}), flush: (ctx) => void ctx.txn.get(slot), order: 2 });
    const s = setup();
    expect(() => s.run((ctx) => void ctx.txn.get(later))).toThrow(code("TxnStateFlushed"));
    expect(() => s.run((ctx) => void (ctx.txn.get(slot), ctx.txn.get(later)))).not.toThrow();
    expect(flushed).toEqual([[]]);
  });

  test("a part that rolls back, its error caught, before its flush, in it or after it: the mutation fails", () => {
    const parts: Record<string, (ctx: Ctx, slot: TxnStateSlot<Set<string>>) => void> = {
      "a write whose trigger threw": (ctx) => ctx.db.insert("loans", { bookId: "bad", who: "a" }),
      "a direct use": (ctx, slot) => ctx.sql.transaction(() => { ctx.txn.get(slot); throw new Error("no"); }),
    };
    for (const [name, part] of Object.entries(parts)) {
      for (const at of ["handler", "flush", "later"]) {
        const attempt = (ctx: Ctx, here: string) => { if (here === at) try { part(ctx, slot); } catch {} };
        const { slot } = kept({ order: 1, flush: (ctx) => attempt(ctx, "flush") });
        const later = defineTxnState("later", { create: () => ({}), flush: (ctx) => attempt(ctx, "later"), order: 2 });
        const s = setup({ triggers: { loans: [fills(slot).loans, (_ctx: Ctx, c: Change<any>) => { if (c.newDoc?.bookId === "bad") throw new Error("refused"); }] } });
        // (A trigger's ctx has no `ctx.sql`: that part is the handler's alone.)
        if (name === "a direct use" && at !== "handler") continue;
        expect(() => s.run((ctx) => { ctx.txn.get(slot); ctx.txn.get(later); attempt(ctx, "handler"); }), `${name}, ${at}`).toThrow(code("TxnStateRolledBack"));
        expect(s.rows("loans")).toEqual([]);
      }
    }
  });

  test("a nested ctx.runMutation has its own, flushed when it returns; the caller's goes on", () => {
    const { slot, flushed } = kept();
    const s = setup({ triggers: fills(slot) });
    s.run((ctx) => {
      ctx.db.insert("loans", { bookId: "outer", who: "a" });
      const mine = ctx.txn.get(slot);
      ctx.runMutation("lib:loan", { a: "inner" });
      expect(ctx.txn.get(slot)).toBe(mine);
      ctx.db.insert("loans", { bookId: "outer again", who: "a" });
    });
    expect(flushed).toEqual([["inner"], ["outer", "outer again"]]);
  });

  test("lateCtx: each late write flushes what its triggers filled, with a value of its own", () => {
    const { slot, flushed } = kept();
    const s = setup({ triggers: fills(slot) });
    let late: Ctx;
    s.e.runMutation(mutation((ctx) => { late = ctx; ctx.db.insert("loans", { bookId: "1", who: "a" }); }), {}, undefined, { lateCtx: () => true });
    for (const bookId of ["2", "3"]) late.db.insert("loans", { bookId, who: "a" });
    expect(flushed).toEqual([["1"], ["2"], ["3"]]);
  });

  test("it is true or false", () => {
    expect(() => defineTxnState("x", { create: () => 1, keep: 1 } as never)).toThrow(code("InvalidTxnState"));
    expect(() => defineTxnState("x", { create: () => 1, keep: false })).not.toThrow();
  });
});

describe("trigger(fn, { nested: false })", () => {
  const seen = (options?: { nested?: boolean }) => {
    const ran: string[] = [];
    const s = setup({
      triggers: defineTriggers({
        // What it writes itself, and what a mutation it runs writes.
        loans: trigger((ctx: Ctx, c: Change<any>) => {
          ran.push(`loans ${c.operation}`);
          if (c.operation !== "insert") return;
          ctx.db.insert("log", { what: "a loan" });
          ctx.db.patch(c.id, { who: "seen" });
          ctx.runMutation("lib:book", { a: "nested" });
        }, options),
        log: [trigger((_ctx: Ctx, c: Change<any>) => void ran.push(`log ${c.newDoc!.what}`), options), (_ctx: Ctx, c: Change<any>) => void ran.push(`audit ${c.newDoc!.what}`)],
        books: trigger((_ctx: Ctx, c: Change<any>) => void ran.push(`books ${c.newDoc!.title}`), options),
      }) as never,
      functions: { book: mutation((ctx, { a }) => ctx.db.insert("books", { title: a })) },
    });
    s.e.runMutation("lib:loan", { a: "b" });
    s.run((ctx) => ctx.db.insert("log", { what: "by hand" }));
    expect(s.rows("loans")).toMatchObject([{ who: "seen" }]);
    expect(s.log()).toEqual(["a loan", "by hand"]);
    return ran;
  };
  test("it does not run for what triggers write, itself included; the table's others do, and it runs for a mutation's", () => {
    expect(seen({ nested: false })).toEqual(["loans insert", "audit a loan", "books nested", "log by hand", "audit by hand"]);
    const all = ["loans insert", "log a loan", "audit a loan", "loans update", "books nested", "log by hand", "audit by hand"];
    expect(seen({ nested: true })).toEqual(all);
    expect(seen()).toEqual(all);
  });

  test("a flush is no trigger: what it writes runs it, and what the trigger writes then does not", () => {
    const ran: string[] = [];
    const touchedLoans = defineTxnState("loans", { create: () => new Set<string>(), flush: (ctx: Ctx, ids) => { for (const id of ids) ctx.db.insert("log", { what: id }); } });
    const s = setup({
      triggers: {
        loans: (ctx: Ctx, c: Change<any>) => void ctx.txn.get(touchedLoans).add(c.newDoc!.who),
        log: trigger((ctx: Ctx, c: Change<any>) => { ran.push(c.newDoc!.what); ctx.db.insert("log", { what: "again" }); }, { nested: false }),
      },
    });
    s.e.runMutation("lib:loan", { a: "b" });
    expect(ran).toEqual(["ana"]);
    expect(s.log()).toEqual(["ana", "again"]);
  });

  test("a trigger bound to its table keeps the option", async () => {
    const { resolveTriggers, skipsNested, TRIGGER_BIND } = await import("../src/triggers.ts");
    const bound = () => undefined;
    const base = Object.assign(() => undefined, { [TRIGGER_BIND]: () => bound });
    const r = resolveTriggers(schema.manifest, { loans: [trigger(base, { nested: false }), base] }).get("loans")!;
    expect(r.map(skipsNested)).toEqual([true, false]);
    expect(r[1]).toBe(bound);
    expect(() => trigger(1 as never, { nested: false })).toThrow(code("InvalidTrigger"));
    // The outer option wins; without one, what it was.
    const off = trigger(() => undefined, { nested: false });
    expect([trigger(off, { nested: true }), trigger(off), trigger(trigger(off, { nested: true }), { nested: false })].map(skipsNested)).toEqual([false, true, true]);
    expect(trigger(bound, { nested: true })).toBe(bound);
    expect("skipsNested" in (await import("../src/index.ts"))).toBe(false);
  });
});

test("types: the value's type, a flush over the app's tables, a trigger with options typed as without", () => {
  const define = defineTxnState as unknown as DefineTxnState<DM>;
  const slot = define("t", {
    create: () => new Set<Id<"books">>(),
    flush: (ctx, ids) => {
      expectTypeOf(ids).toEqualTypeOf<Set<Id<"books">>>();
      for (const id of ids) expectTypeOf(ctx.db.get(id)!.title).toEqualTypeOf<string>();
      // @ts-expect-error unknown table
      if (ids.size > 99) ctx.db.insert("nope", {});
    },
  });
  expectTypeOf(slot).toEqualTypeOf<TxnStateSlot<Set<Id<"books">>>>();
  (defineTriggers as unknown as DefineTriggers<DM>)({
    loans: trigger((ctx, change) => {
      if (change.operation === "insert") expectTypeOf(change.newDoc.who).toEqualTypeOf<string>();
      expectTypeOf(ctx.txn.get(slot)).toEqualTypeOf<Set<Id<"books">>>();
    }, { nested: false }),
    books: [trigger((_ctx, change) => expectTypeOf(change.id).toEqualTypeOf<Id<"books">>(), { nested: false })],
  });
});
