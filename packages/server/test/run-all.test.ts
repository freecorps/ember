// `runAll` (#238 item 6): every element runs, the first error is thrown at the end. Over the real engine: what the other
// elements wrote stays when the mutation catches the failure, and is undone when it does not.
import { describe, expect, expectTypeOf, test } from "vitest";
import { createEngine, defineSchema, defineTable, mutationGeneric, queryGeneric, runAll, v, type MutationCtx } from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

describe("runAll", () => {
  test("returns what each returns, in order, typed by element", () => {
    const pair = runAll([() => 1, () => "a"]);
    expect(pair).toEqual([1, "a"]);
    expectTypeOf(pair).toEqualTypeOf<[number, string]>();
    const list = runAll([1, 2, 3].map((n) => () => n * 2));
    expect(list).toEqual([2, 4, 6]);
    expectTypeOf(list).toEqualTypeOf<number[]>();
    expect(runAll([])).toEqual([]);
  });

  test("runs them all, then throws the first error, whatever it is", () => {
    const ran: number[] = [];
    const run = (n: number) => () => {
      ran.push(n);
      if (n === 2) throw undefined;
      if (n > 2) throw new Error(`no ${n}`);
    };
    let caught: unknown = "nothing";
    try {
      runAll([1, 2, 3, 4].map(run));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeUndefined();
    expect(ran).toEqual([1, 2, 3, 4]);
    expect(() => runAll([() => 1, run(3), run(4)])).toThrow("no 3");
  });

  test("refuses a function that returns a Promise", () => {
    expect(() => runAll([async () => Promise.reject(new Error("late"))])).toThrow(/returned a Promise/);
  });

  test("in a mutation: caught, the other writes stay; not caught, all of them are undone", () => {
    const drop = (ctx: MutationCtx, ids: string[]) =>
      runAll(
        ids.map((id) => () => {
          if (id === "bad") throw new Error("bad");
          return ctx.db.delete(id as never);
        }),
      );
    const f = {
      add: mutationGeneric({ args: {}, handler: (ctx: MutationCtx) => [1, 2, 3].map((n) => ctx.db.insert("t", { n })) }),
      left: queryGeneric({ args: {}, handler: (ctx) => (ctx.db as unknown as { query(t: string): { collect(): unknown[] } }).query("t").collect().length }),
      caught: mutationGeneric({
        args: { ids: v.array(v.string()) },
        handler: (ctx: MutationCtx, { ids }) => {
          try {
            drop(ctx, ids);
            return "all";
          } catch (e) {
            return (e as Error).message;
          }
        },
      }),
      thrown: mutationGeneric({ args: { ids: v.array(v.string()) }, handler: (ctx: MutationCtx, { ids }) => void drop(ctx, ids) }),
    };
    const e = createEngine({ schema: defineSchema({ tables: { t: defineTable({ n: v.number() }) } }), functions: { f }, driver: createNodeSqliteDriver() });
    e.migrate();
    const ids = e.runMutation("f:add", {}).value as string[];
    expect(() => e.runMutation("f:thrown", { ids: [ids[0]!, "bad", ids[1]!] })).toThrow("bad");
    expect(e.runQuery("f:left", {}).value).toBe(3);
    expect(e.runMutation("f:caught", { ids: [ids[0]!, "bad", ids[1]!] }).value).toBe("bad");
    expect(e.runQuery("f:left", {}).value).toBe(1);
  });
});
