// A subscription keeps its arguments and runs again with them, as does its check, and a batch when one of its mutations
// fails: a handler that empties a list of its `args` must not leave the next run an empty one.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineApp, defineSchema, defineTable, mutation, query, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import type { ServerMessage } from "../src/protocol.ts";
import type { Shard } from "../src/shard.ts";
import { connect, hello, is, shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

type Args = { of: string[] };
type Ctx = { db: { query(t: string): { collect(): Array<{ of: string }> }; insert(t: string, d: object): string }; auth: { getUserIdentity(): unknown } };
const args = { of: v.array(v.string()) };
/** How many rows there are of each, in the order asked. */
const drain = (ctx: Ctx, a: Args) => {
  const all = ctx.db.query("rows").collect();
  const out: string[] = [];
  while (a.of.length) {
    const k = a.of.shift()!;
    out.push(`${k}${all.filter((r) => r.of === k).length}`);
  }
  return out;
};
const app = {
  count: query({ args, handler: (ctx, a) => drain(ctx as unknown as Ctx, a) }),
  gated: query({
    args,
    authorize: (ctx, a) => {
      (ctx as unknown as Ctx).auth.getUserIdentity();
      if (drain(ctx as unknown as Ctx, a).length !== 2) throw new Error("asked for nothing");
    },
    handler: (ctx, a) => drain(ctx as unknown as Ctx, a),
  }),
  add: mutation({ args, handler: (ctx, a) => { let n = 0; while (a.of.length) n += (ctx as unknown as Ctx).db.insert("rows", { of: a.of.pop()! }) ? 1 : 0; return n; } }),
  fail: mutation({ args: {}, handler: () => { throw new Error("no"); } }),
};
beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  setEmberConfig({ ...base, app: defineApp({}), schema: defineSchema({ rows: defineTable({ of: v.string() }) }), functions: { app } } as typeof config);
});
afterAll(() => void setEmberConfig(config));
const add = async (shard: string, ...of: string[]) => expect(await shardStub(shard).mutation(shard, "app:add", { of }, null)).toMatchObject({ ok: true, value: of.length });

describe("a function runs again with the arguments it was called with", () => {
  it.each(["app:count", "app:gated"])("%s: a subscription, over each commit and after a wake; HTTP", async (fn) => {
    const shard = `twice:${fn}`;
    await add(shard, "a");
    const c = await connect(shard);
    await hello(c);
    const of = ["a", "b"];
    c.send({ t: "sub", qid: 1, fn, args: { of } });
    expect(await c.waitFor(is("snap"))).toMatchObject({ value: ["a1", "b0"] });
    const next = async (value: string[]) => {
      const m = await c.waitFor((x) => x.t === "patch" || x.t === "err", 5000);
      expect(m).toMatchObject({ t: "patch", changes: [{ value }] });
      c.frames.length = 0;
    };
    await add(shard, "b");
    await next(["a1", "b1"]);
    await add(shard, "b", "a");
    await next(["a2", "b2"]);
    await evictDurableObject(shardStub(shard));
    await add(shard, "a");
    await next(["a3", "b2"]);
    await add(shard, "a");
    await next(["a4", "b2"]);
    c.send({ t: "q", qid: "q", fn, args: { of } });
    expect(await c.waitFor((m: ServerMessage) => m.t === "qres" && m.qid === "q")).toMatchObject({ ok: true, value: ["a4", "b2"] });
    expect(await shardStub(shard).query(shard, fn, { of }, null)).toMatchObject({ ok: true, value: ["a4", "b2"] });
    c.close();
  });

  it("mutations of one turn, of which one fails: the others write their rows", async () => {
    const shard = "twice:batch";
    const stub = shardStub(shard);
    await stub.warm(shard);
    const out = await runInDurableObject(stub, (instance: Shard) =>
      Promise.all([instance.mutation(shard, "app:add", { of: ["a", "b"] }, null), instance.mutation(shard, "app:fail", {}, null), instance.mutation(shard, "app:add", { of: ["b"] }, null)]),
    );
    expect(out).toMatchObject([{ ok: true, value: 2 }, { ok: false, error: { message: "no" } }, { ok: true, value: 1 }]);
    expect((await stub.inspect()).stats).toMatchObject({ batches: 1, batchSizes: [3] });
    expect(await stub.query(shard, "app:count", { of: ["a", "b"] }, null)).toMatchObject({ value: ["a1", "b2"] });
  });
});
