// `ctx.directory` in the runtime (docs/design/routing.md §3.5, #248): who may ask, one request to one bucket, and what the
// caller gets when that bucket has no answer. The names, the keys and the cursors: packages/testing/test/directory.test.ts.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { action, componentBuilders, composeApp, defineApp, defineComponent, defineSchema, defineTable, gidxBucketOf, gidxDigests, gidxKeyOf, globalIndexesOf, httpActionGeneric, internalAction, mutation, unsafeRef, v, type ActionCtx, type GlobalIndexPage } from "@freecorps/ember-server";
import { ActionRunner, type RunActionOptions, type ShardApi } from "../src/actions.ts";
import { setEmberConfig } from "../src/config.ts";
import { INDEX_READER, shedUntil } from "../src/index-reader.ts";
import { RPC_RESERVE, RpcBudget } from "../src/directory-merge.ts";
import { dirTest } from "../src/directory.ts";
import { GIDX_LIMITS } from "../src/index-bucket.ts";
import type { EmberConfig } from "../src/index.ts";
import { Shard } from "../src/shard.ts";
import { singletonCallsBetween, singletonTotals } from "../src/singletons.ts";
import { gidxStub } from "../src/stubs.ts";
import { shardStub, SOON } from "./helpers.ts";
import { config } from "./worker.ts";

const N = 32;
const SECRET = "directory-secret-of-the-tests";
const vars = env as unknown as { EMBER_GIDX: string | undefined; EMBER_DIRECTORY_SECRET: string | undefined };

const boxes = () => defineTable({ address: v.string() }).index("by_address", ["address"], { global: true });
const mail = defineSchema({ tables: { boxes: boxes() } });
const c = componentBuilders<typeof mail>();
const find = { args: { address: v.string(), cursor: v.optional(v.string()) }, handler: (ctx: unknown, a: { address: string; cursor?: string }) => (ctx as ActionCtx).directory.lookup("boxes.by_address", [a.address], { cursor: a.cursor ?? null }) };
const { schema, functions } = composeApp({
  schema: defineSchema({ tables: { boxes: boxes() } }),
  functions: {
    boxes: {
      put: mutation({ args: { address: v.string() }, handler: (ctx, a) => (ctx as unknown as { db: { insert(t: string, d: unknown): string } }).db.insert("boxes", a) }),
      find: internalAction(find),
      open: action(find),
      ask: action({ args: { address: v.string() }, handler: (ctx, a) => ctx.runAction(unsafeRef<"action">("boxes:find"), a) }),
    },
  },
  app: defineApp().use(defineComponent({ name: "mail", schema: mail, functions: { lib: { find: c.internalAction(find as never), open: c.action(find as never) } } })),
});
const app = { ...config, schema, functions, triggers: undefined, app: undefined } as unknown as EmberConfig;
const ids = Object.fromEntries(globalIndexesOf(schema.manifest).map((i) => [i.name, i.id]));
const IX = ids["boxes.by_address"]!;

const fresh = () => `org:${crypto.randomUUID().slice(0, 12)}`;
/** An address no other test uses; its bucket may be one that another test used. */
const addr = () => `a-${crypto.randomUUID()}@example.test`;
const bucketOf = (address: string) => gidxBucketOf(IX, gidxKeyOf([address]), N);
const runner = (budget?: RpcBudget) => new ActionRunner(app, env as never, (s) => shardStub(s) as unknown as ShardApi, budget ? { budget } : {});
const call = async (fn: string, address: string, o: RunActionOptions = { internal: true }, budget?: RpcBudget, cursor?: string) => {
  const r = await runner(budget).run(fn, { address, ...(cursor === undefined ? {} : { cursor }) }, "global:main", null, o);
  return r.ok ? (r.value as unknown as GlobalIndexPage) : r.error;
};
const put = async (shard: string, address: string) => {
  const r = await shardStub(shard).mutation(shard, "boxes:put", { address }, null);
  if (!r.ok) throw new Error(r.error.message);
};
/** What the CLI does at a deploy, in this key's bucket. */
const ready = async (address: string, build = 1) => {
  const b = bucketOf(address);
  const manage = async (op: Parameters<Shard["gidxManage"]>[0]["ops"][number]) => {
    const r = await gidxStub(env as never, b).gidxManage({ b, p: 1, n: N, incarnation: "inc-1", ops: [op] });
    if (!r.ok) throw new Error(r.message);
    return r.answers[0] as unknown as { inc: string };
  };
  const { check } = await gidxDigests(SECRET);
  const { inc } = await manage({ op: "announce", index: IX, build, check, since: 0 });
  await manage({ op: "ready", index: IX, build, inc, check });
};
type Lookup = Shard["gidxLookup"];
/** Every lookup that reaches a bucket, answered by `on`, or by the bucket. */
const network = (on: (n: number, a: Parameters<Lookup>[0]) => ReturnType<Lookup> | null = () => null) => {
  const real = Shard.prototype.gidxLookup;
  let n = 0;
  return vi.spyOn(Shard.prototype, "gidxLookup").mockImplementation(function (this: Shard, a) {
    return on(++n, a) ?? real.call(this, a);
  });
};

beforeEach(() => {
  setEmberConfig(app);
  dirTest.layout = `buckets:${N}:inc-1`;
  vars.EMBER_DIRECTORY_SECRET = SECRET;
  vars.EMBER_GIDX = JSON.stringify(Object.fromEntries(Object.values(ids).map((i) => [i, 1])));
});
afterEach(() => {
  vi.restoreAllMocks();
  // Else the next test may get a bucket that this one left as shed: 1 in 32.
  shedUntil.clear();
  dirTest.layout = undefined;
  dirTest.now = undefined;
  vars.EMBER_DIRECTORY_SECRET = vars.EMBER_GIDX = undefined;
  setEmberConfig(config);
});

describe("ctx.directory", () => {
  it("finds the shards of a key with one request to one bucket and none to a singleton", async () => {
    const [x, y, a] = [fresh(), fresh(), addr()];
    await ready(a);
    await put(x, a);
    await put(y, a);
    await vi.waitFor(async () => expect(((await call("boxes:find", a)) as GlobalIndexPage).claimants).toHaveLength(2), { timeout: 15_000, interval: 25 });
    const seen = network();
    const before = singletonTotals();
    const budget = new RpcBudget(1_000);
    const page = (await call("boxes:find", a, { internal: true }, budget)) as GlobalIndexPage;
    expect([page.claimants.map((p) => p.shard).sort(), page.cursor, page.complete]).toEqual([[x, y].sort(), null, true]);
    expect([seen.mock.calls.length, budget.spent, singletonCallsBetween(before, singletonTotals())]).toEqual([1, 1, []]);
    // The key itself went nowhere.
    expect(JSON.stringify(seen.mock.calls)).not.toContain(a);
  });

  it("a public action has none, whoever starts it, and asks no bucket; an internal one it calls has, and so has an HTTP action", async () => {
    const a = addr();
    const seen = network();
    for (const o of [{}, { internal: true }, { internal: true, system: true }, { internal: true, system: true, job: "j" }]) {
      expect(await call("boxes:open", a, o)).toMatchObject({ code: "DirectoryForbidden", message: expect.stringContaining("boxes:open is a public action") });
      expect(await call("@mail/lib:open", a, { ...o, internal: true })).toMatchObject({ code: "DirectoryForbidden" });
    }
    expect(seen).not.toHaveBeenCalled();
    expect(await call("boxes:ask", a, {})).toMatchObject({ claimants: [] });
    const route = { path: "/hook", method: "POST", scope: [], handler: httpActionGeneric(async (ctx) => Response.json(await find.handler(ctx, { address: a }))) };
    const res = await runner().runHttp(route as never, new Request("http://ember.test/hook", { method: "POST" }), null);
    expect([res.status, await res.json()]).toMatchObject([200, { claimants: [] }]);
  });

  it("a cursor goes to the bucket as it came, and one of another key goes nowhere", async () => {
    const [a, b] = [addr(), addr()];
    const seen = network(async () => ({ ok: true, claimants: [], cursor: null, complete: true }));
    const dk = await (await gidxDigests(SECRET)).of(IX, gidxKeyOf([a]));
    const cursor = `inc:7:${[...dk.subarray(0, 6)].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
    expect(await call("boxes:find", a, { internal: true }, undefined, cursor)).toMatchObject({ complete: true });
    expect(seen.mock.calls.map(([x]) => x.cursor)).toEqual([cursor]);
    for (const [address, other] of [[b, cursor], [a, "inc:7"], [a, "inc:999999:000000000000"]] as const) expect(await call("boxes:find", address, { internal: true }, undefined, other)).toMatchObject({ code: "InvalidCursor" });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("a component's name for a table is its own table", async () => {
    const a = addr();
    const seen = network();
    await call("@mail/lib:find", a);
    await call("boxes:find", a);
    expect(seen.mock.calls.map(([x]) => x.index)).toEqual([ids["mail$boxes.by_address"], IX]);
  });

  it("an index that is held back is not complete, and without the layout or the secret there is no answer", async () => {
    const a = addr();
    await ready(a);
    expect(await call("boxes:find", a)).toEqual({ claimants: [], cursor: null, complete: true });
    vars.EMBER_GIDX = undefined;
    expect(await call("boxes:find", a)).toEqual({ claimants: [], cursor: null, complete: false });
    vars.EMBER_DIRECTORY_SECRET = undefined;
    expect(await call("boxes:find", a)).toMatchObject({ code: "DirectorySecretMissing" });
    dirTest.layout = undefined;
    expect(await call("boxes:find", a)).toMatchObject({ code: "DirectoryLayoutMissing" });
  });
});

describe("a bucket that lost its data", () => {
  it("is not complete: neither empty, nor with the rows of the shards that wrote since", async () => {
    const a = addr();
    const [idle, busy] = [fresh(), fresh()];
    const at = gidxStub(env as never, bucketOf(a));
    const found = async () => ((p) => [p.claimants.map((x) => x.shard).sort(), p.complete])((await call("boxes:find", a)) as GlobalIndexPage);
    await ready(a);
    await put(idle, a);
    await vi.waitFor(async () => expect(await found()).toEqual([[idle], true]), { timeout: 15_000, interval: 25 });
    await runInDurableObject(at, (_i: Shard, s) => s.storage.deleteAll());
    await evictDurableObject(at);
    expect(await found()).toEqual([[], false]);
    // `idle` does not know, and has the key.
    await put(busy, a);
    await vi.waitFor(async () => expect((await found())[0]).toEqual([busy]), { timeout: 15_000, interval: 25 });
    await vi.waitFor(async () => expect(await runInDurableObject(at, (_i: Shard, s) => s.storage.sql.exec("SELECT more FROM _ember_gidx_sources").toArray())).toEqual([{ more: 0 }]), { timeout: 15_000, interval: 25 });
    expect(await found()).toEqual([[busy], false]);
  });
});

describe("a bucket without an answer", () => {
  it("one that fails is asked twice, and then it is an error that does not hold the key, never an empty page", async () => {
    const a = addr();
    const fails = async (): Promise<never> => Promise.reject(new Error("the bucket is away"));
    let seen = network((n) => (n === 1 ? fails() : null));
    expect(await call("boxes:find", a)).toMatchObject({ claimants: [] });
    expect(seen).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
    seen = network(fails);
    const e = await call("boxes:find", a);
    expect(e).toMatchObject({ code: "Unavailable", data: { reason: "directory" }, message: expect.stringContaining("the bucket is away") });
    expect(JSON.stringify(e)).not.toContain(a);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("one that never answers is given up after 5 s, twice", async () => {
    expect(INDEX_READER).toMatchObject({ attempts: 2, timeoutMs: 5_000 });
    INDEX_READER.timeoutMs = 100;
    try {
      const seen = network(() => new Promise(() => {}));
      expect(await call("boxes:find", addr())).toMatchObject({ code: "Unavailable", data: { reason: "directory" } });
      // The bucket may get the second one after the caller gave it up.
      await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(2), SOON);
    } finally {
      INDEX_READER.timeoutMs = 5_000;
    }
  });

  it("one that is overloaded, or that knows another layout, is asked once", async () => {
    let seen = network(async () => Promise.reject(Object.assign(new Error("overloaded"), { overloaded: true })));
    const a = addr();
    // The isolate then leaves it alone for a while, as one that sheds.
    for (const _ of [1, 2]) expect(await call("boxes:find", a)).toMatchObject({ code: "Unavailable", data: { reason: "directory", retryAfterMs: expect.any(Number) } });
    expect(seen).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + INDEX_READER.overloadedMs);
    expect(await call("boxes:find", a)).toMatchObject({ code: "Unavailable" });
    expect(seen).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
    shedUntil.clear();
    seen = network(async () => ({ ok: false, code: "DirectoryMismatch", reason: "n", message: "another layout" }));
    expect(await call("boxes:find", addr())).toMatchObject({ code: "Unavailable", data: { reason: "protocol" } });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("one that sheds is not asked again until its retry-after passed, for any key of it; the other buckets are", async () => {
    const a = addr();
    let same = addr();
    while (bucketOf(same) !== bucketOf(a)) same = addr();
    let other = addr();
    while (bucketOf(other) === bucketOf(a)) other = addr();
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + later);
    let later = 0;
    const seen = network((_n, x) => (x.b === bucketOf(a) && later < 700 ? Promise.resolve({ ok: false, code: "DirectoryBusy", reason: "lookups", message: "busy", retryAfterMs: 700 }) : null));
    expect(await call("boxes:find", a)).toMatchObject({ code: "Unavailable", data: { reason: "directory", retryAfterMs: 700 } });
    later = 699;
    expect(await call("boxes:find", same)).toMatchObject({ code: "Unavailable", data: { retryAfterMs: 1 } });
    expect(seen).toHaveBeenCalledTimes(1);
    expect(await call("boxes:find", other)).toMatchObject({ claimants: [] });
    later = 700;
    expect(await call("boxes:find", same)).toMatchObject({ claimants: [] });
    expect(seen).toHaveBeenCalledTimes(3);
  });

  it("the bucket's own limit reaches the caller as that error", async () => {
    const a = addr();
    dirTest.now = () => 5_000_000;
    const asked = await Promise.all(Array.from({ length: GIDX_LIMITS.lookups + 1 }, () => call("boxes:find", a)));
    expect(asked.filter((r) => "claimants" in r)).toHaveLength(GIDX_LIMITS.lookups);
    expect(asked.find((r) => "code" in r)).toMatchObject({ code: "Unavailable", data: { retryAfterMs: expect.any(Number) } });
  });

  it("an invocation with no call left says so, and makes none", async () => {
    const seen = network();
    expect(await call("boxes:find", addr(), { internal: true }, new RpcBudget(RPC_RESERVE))).toMatchObject({ code: "Unavailable", data: { reason: "subrequests" } });
    expect(seen).not.toHaveBeenCalled();
  });
});
