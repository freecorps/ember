// What clients read of the rows that left their shard (`.retain()`, #222, docs/design/cold-tier.md §7.4), over HTTP and sockets, with R2: which reads
// need a file, that nothing waits for one but the query that reads it, and what a failing R2 leaves. Which rows a query finds
// is server `test/cold-read.test.ts`; how they leave is `cold.test.ts`.
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { ColdMiss, defineApp, defineSchema, defineShard, defineTable, fileText, mutationGeneric as mutation, queryGeneric as query, v, type ColdFile } from "@freecorps/ember-server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { COLD_MOVER, type ColdBucket } from "../src/cold.ts";
import { COLD_FILES, ColdFiles } from "../src/cold-read.ts";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { runAlarm } from "./alarms.ts";
import { connect, evicted, hello, is, shardStub, type Client } from "./helpers.ts";
import { config } from "./worker.ts";

const DAY = 86_400_000;
const { crons: _c, triggers: _t, ...base } = config;
const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    orders: defineTable({ org: v.string(), name: v.string(), closedAt: v.number() }).shard("org", "org").index("by_closed", ["closedAt"]).retain({ hot: "30d", by: "closedAt" }),
    lines: defineTable({ org: v.string(), order: v.id("orders"), text: v.string() }).shard("org", "org").within("orders", "order"),
  },
});
/** How often `page` ran. */
let runs = 0;
const page = { args: { n: v.number(), cursor: v.optional(v.union(v.string(), v.null())) }, handler: ((ctx: any, { n, cursor }: any) => {
  runs++;
  const r = ctx.db.query("orders").withIndex("by_closed").order("desc").paginate({ numItems: n, cursor: cursor ?? null });
  return { ...r, page: r.page.map((o: any) => o.name) };
}) as never };
const app: EmberConfig = {
  ...base,
  app: defineApp({}),
  schema,
  functions: {
    t: {
      /** An order for each name, closed so many days ago. */
      seed: mutation({ args: { org: v.string(), days: v.record(v.number()) }, handler: ((ctx: any, { org, days }: any) => {
        return Object.fromEntries(Object.entries(days).map(([name, d]) => {
          const order = ctx.db.insert("orders", { org, name, closedAt: Date.now() });
          ctx.db.insert("lines", { org, order, text: `of ${name}` });
          ctx.db.patch(order, { closedAt: Date.now() - (d as number) * DAY });
          return [name, order];
        }));
      }) as never }),
      page: query(page),
      guarded: query({ ...page, authorize: ((ctx: any) => void ctx.db.query("orders").first()) as never }),
      door: query({
        args: { old: v.id("orders"), hot: v.id("orders"), checked: v.boolean() },
        authorize: ((ctx: any, { old, hot, checked }: any) => {
          if ((!checked || ctx.db.get(old)) && ctx.db.get(hot).name === "shut") throw new Error("it is shut");
        }) as never,
        handler: ((ctx: any, { old, hot }: any) => (ctx.db.get(old) && ctx.db.get(hot) ? "in" : "out")) as never,
      }),
      order: query({ args: { id: v.id("orders") }, handler: ((ctx: any, { id }: any) => [ctx.db.get(id)?.name, ctx.db.query("lines").withIndex("by_order", (q: any) => q.eq("order", id)).collect().map((l: any) => l.text)]) as never }),
      rename: mutation({ args: { id: v.id("orders"), name: v.string() }, handler: ((ctx: any, { id, name }: any) => ctx.db.patch(id, { name })) as never }),
      read: mutation({ args: { id: v.id("orders") }, handler: ((ctx: any, { id }: any) => ctx.db.get(id)?.name) as never }),
      // Its check reads an old row, and it does not.
      desk: query({ args: { old: v.id("orders"), hot: v.id("orders") }, authorize: ((ctx: any, { old, hot }: any) => {
        if (!ctx.db.get(old) || !ctx.db.get(hot)) throw new Error("no");
      }) as never, handler: ((ctx: any, { hot }: any) => ctx.db.get(hot).name) as never }),
      // It reads an old row only while the other one says so.
      link: query({ args: { old: v.id("orders"), hot: v.id("orders") }, handler: ((ctx: any, { old, hot }: any) => {
        const { name } = ctx.db.get(hot);
        return name === "old" ? ctx.db.get(old).name : name;
      }) as never }),
      hot: query({ args: {}, handler: ((ctx: any) => ctx.db.query("orders").collect().length) as never }),
      whose: query({ args: { n: v.number() }, handler: ((ctx: any, { n }: any) => [ctx.auth.getUserIdentity()?.subject ?? null, ctx.db.query("orders").withIndex("by_closed").paginate({ numItems: n, cursor: null }).page.length]) as never }),
    },
  },
};

type Worker = { fetch(r: Request, e: unknown, c: ExecutionContext): Promise<Response> };
let worker: Worker;
const was = [{ ...COLD_MOVER }, { ...COLD_FILES }];
beforeAll(() => void (worker = createEmberWorker(app) as unknown as Worker));
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(COLD_MOVER, was[0]);
  Object.assign(COLD_FILES, was[1]);
});
afterAll(() => setEmberConfig(config));
const post = async (path: string, body: object): Promise<any> => (await worker.fetch(new Request(`http://ember/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env, createExecutionContext())).json();
const call = async (kind: "query" | "mutation", shard: string, fn: string, args: object): Promise<any> => {
  const r = await post(kind, { fn: `t:${fn}`, args, shard });
  if (!r.ok) throw Object.assign(new Error(r.error.message), { code: r.error.code });
  return r.value;
};

type Inst = Pick<Shard, "inspect"> & { env: Record<string, unknown>; cold: { running: boolean; retry: { until: number }; wait: { until: number } }; oldRows: ColdFiles; armAlarm(): void; replicasCache(): null };
const inside = <T>(shard: string, f: (i: Inst, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Inst, s));
const stats = async (shard: string) => (await inside(shard, (i) => i.inspect())).stats;
const real = env.EMBER_FILES as unknown as ColdBucket & R2Bucket;
/** R2 as the shard sees it, without the data centre's cache in front of it. */
const bucket = (shard: string, get: ColdBucket["get"] = (k) => real.get(k)) =>
  inside(shard, (i) => {
    i.replicasCache = () => null;
    i.env = { ...i.env, EMBER_FILES: { put: (...a: Parameters<ColdBucket["put"]>) => real.put(...a), get, delete: (k: string[]) => real.delete(k), list: (o: R2ListOptions) => real.list(o) } };
  });
let n = 0;
/** A shard whose orders `a`, `b`, ... were closed so many days ago, each old one in a file of its own. */
async function shop(days: Record<string, number>) {
  const shard = `org:read${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const old = Object.entries(days).filter(([, d]) => d > 33).sort((a, b) => b[1] - a[1]);
  const ids: Record<string, string> = {};
  for (const [name, d] of old) {
    Object.assign(ids, await call("mutation", shard, "seed", { org: shard.slice(4), days: { [name]: d } }));
    await moved(shard);
  }
  Object.assign(ids, await call("mutation", shard, "seed", { org: shard.slice(4), days: Object.fromEntries(Object.entries(days).filter(([, d]) => d <= 33)) }));
  await bucket(shard);
  return { shard, ids, rename: (name: string, to: string) => call("mutation", shard, "rename", { id: ids[name], name: to }) };
}
/** Alarm turns until nothing old is left in the shard. */
const moved = (shard: string) =>
  expect.poll(async () => {
    await inside(shard, (i) => {
      i.cold.retry.until = i.cold.wait.until = 0;
      i.armAlarm();
    });
    await runAlarm(shardStub(shard));
    return inside(shard, (i, s) => i.cold.running || s.storage.sql.exec("SELECT 1 FROM orders WHERE closedAt < ?", Date.now() - 33 * DAY).toArray().length > 0);
  }, { timeout: 20_000 }).toBe(false);
/** R2 that answers only once it is told to. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const asked: string[] = [];
  return { asked, open, get: async (k: string) => (asked.push(k), await opened, real.get(k)) };
}
const socket = async (shard: string): Promise<Client> => {
  const c = await connect(shard);
  await hello(c);
  return c;
};
const sub = (c: Client, qid: number, fn: string, args: Record<string, unknown> = {}) => c.send({ t: "sub", qid, fn: `t:${fn}`, args });
const snap = async (c: Client, qid: number) => (await c.waitFor<any>(is("snap", (m) => m.qid === qid))).value;

describe("queries over HTTP", () => {
  it("read on into the archive, one read of R2 for a file, and none for a page that was read before", async () => {
    const { shard, ids } = await shop({ a: 60, b: 50, c: 40, d: 2, e: 1 });
    expect(await stats(shard)).toMatchObject({ coldFiles: 3, coldGets: 0 });
    const first = await call("query", shard, "page", { n: 1 });
    expect([first.page, (await stats(shard)).coldGets]).toEqual([["e"], 0]);
    const rest = await call("query", shard, "page", { n: 9, cursor: first.continueCursor });
    expect(rest).toMatchObject({ page: ["d", "c", "b", "a"], isDone: true });
    expect((await stats(shard)).coldGets).toBe(3);
    expect(await call("query", shard, "order", { id: ids.a })).toEqual(["a", ["of a"]]);
    const all = await post("query/batch", { shard, queries: [{ fn: "t:page", args: { n: 9 } }, { fn: "t:order", args: { id: ids.b } }, { fn: "t:hot", args: {} }] });
    expect(all.results.map((r: any) => r.value)).toEqual([{ page: ["e", "d", "c", "b", "a"], isDone: true, continueCursor: "e" }, ["b", ["of b"]], 2]);
    expect((await stats(shard)).coldGets).toBe(3);
    await expect(call("mutation", shard, "read", { id: ids.a })).rejects.toMatchObject({ code: "ArchivedDocument" });
    // A shard that forgot them asks for them again, each batch of queries for each file once.
    await evicted(shardStub(shard));
    await bucket(shard);
    await post("query/batch", { shard, queries: [1, 2, 3].map(() => ({ fn: "t:page", args: { n: 9 } })) });
    expect((await stats(shard)).coldGets).toBe(3);
  });

  it("a file comes from the data centre's cache when the shard has forgotten it", async () => {
    const { shard } = await shop({ a: 40 });
    const real = () => inside(shard, (i) => void delete (i as Partial<Inst>).replicasCache);
    await real();
    await call("query", shard, "page", { n: 9 });
    expect((await stats(shard)).coldGets).toBe(1);
    await evicted(shardStub(shard));
    expect(await call("query", shard, "page", { n: 9 })).toMatchObject({ page: ["a"] });
    expect((await stats(shard)).coldGets).toBe(0);
  });

  it("a copy in the data centre that does not come, or cannot be read, is as none", async () => {
    COLD_FILES.nearMs = 20;
    for (const getObject of [() => new Promise(() => undefined), async () => new Uint8Array([1, 2, 3]).buffer]) {
      const { shard } = await shop({ a: 40 });
      let put = 0;
      await inside(shard, (i) => void Object.assign(i, { replicasCache: () => ({ getObject, putObject: async () => void put++ }) }));
      expect(await call("query", shard, "page", { n: 9 })).toMatchObject({ page: ["a"] });
      expect([(await stats(shard)).coldGets, put]).toEqual([1, 1]);
    }
  });

  it("say that the archive cannot be read, and work again when it can", async () => {
    const { shard } = await shop({ a: 40, b: 1 });
    COLD_FILES.pauseMs = 1;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let gets = 0;
    await bucket(shard, async () => (gets++, null));
    await expect(call("query", shard, "page", { n: 9 })).rejects.toMatchObject({ code: "Unavailable" });
    expect([gets, errors.mock.calls.length]).toEqual([3, 1]);
    await bucket(shard, async (k) => {
      if (++gets < 6) throw new Error("R2 is down");
      return real.get(k);
    });
    expect(await call("query", shard, "page", { n: 9 })).toMatchObject({ page: ["b", "a"] });
  });
});

describe("over a socket", () => {
  it("a move changes nothing for who reads the rows, and later writes reach them", async () => {
    const { shard, ids, rename } = await shop({ a: 60, b: 1 });
    await call("mutation", shard, "seed", { org: shard.slice(4), days: { x: 31 } });
    const c = await socket(shard);
    for (const [qid, fn] of [[1, "page"], [2, "guarded"]] as const) {
      sub(c, qid, fn, { n: 9 });
      expect((await snap(c, qid)).page).toEqual(["b", "x", "a"]);
    }
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now.call(Date) + 5 * DAY);
    await moved(shard);
    await expect.poll(async () => [(await stats(shard)).coldFiles, await inside(shard, async (i) => (await i.inspect()).dormant)]).toEqual([2, 0]);
    expect(c.frames.filter((m) => m.t !== "patch" || m.changes.length > 0)).toEqual([]);
    await rename("b", "B");
    const p = await c.waitFor<any>(is("patch", (m) => m.changes.length === 2));
    expect(p.changes.map((x: any) => x.value.page)).toEqual([["B", "x", "a"], ["B", "x", "a"]]);
    expect(ids.a).toBeTruthy();
    c.close();
  });

  it("nothing else waits for the file that one of them needs, and its answer is of the time when it comes", async () => {
    const { shard, rename } = await shop({ a: 40, b: 1 });
    const r2 = gate();
    await bucket(shard, r2.get);
    const c = await socket(shard);
    sub(c, 1, "page", { n: 9 });
    c.send({ t: "q", qid: 2, fn: "t:page", args: { n: 9 } });
    sub(c, 3, "hot");
    expect(await snap(c, 3)).toBe(1);
    sub(c, 4, "page", { n: 1 });
    c.send({ t: "unsub", qid: 4 });
    c.send({ t: "q", qid: 6, fn: "t:hot", args: {} });
    await c.waitFor(is("qres", (m) => m.qid === 6));
    const before = runs;
    await rename("b", "B");
    expect(runs).toBe(before);
    c.send({ t: "q", qid: 5, fn: "t:hot", args: {} });
    expect(await c.waitFor<any>(is("qres"))).toMatchObject({ qid: 5, ok: true, value: 1 });
    expect([r2.asked.length, c.frames.filter((m) => m.t === "err" || m.t === "snap")]).toEqual([1, []]);
    r2.open();
    expect((await snap(c, 1)).page).toEqual(["B", "a"]);
    expect(await c.waitFor<any>(is("qres"))).toMatchObject({ qid: 2, value: { page: ["B", "a"] } });
    // It is live from then on.
    await rename("b", "again");
    expect(await c.waitFor<any>(is("patch", (m) => m.changes.length > 0))).toMatchObject({ changes: [{ qid: 1, value: { page: ["again", "a"] } }] });
    expect(c.frames.filter((m) => "qid" in m && m.qid === 4)).toEqual([]);
    c.close();
  });

  it("a subscriber whose file the shard has forgotten keeps what it has until a write changes it", async () => {
    const { shard, rename } = await shop({ a: 40, b: 1 });
    const c = await socket(shard);
    sub(c, 1, "page", { n: 9 });
    expect((await snap(c, 1)).page).toEqual(["b", "a"]);
    const r2 = gate();
    await evicted(shardStub(shard));
    await bucket(shard, r2.get);
    await rename("b", "B");
    expect(c.frames.filter((m) => m.t === "err")).toEqual([]);
    r2.open();
    expect((await snap(c, 1)).page).toEqual(["B", "a"]);
    c.close();
  });

  it("who comes back is not told that nothing changed, when it was told nothing of a change", async () => {
    const { shard, ids, rename } = await shop({ a: 40, b: 1 });
    const open = async () => {
      const c = await connect(shard);
      c.send({ t: "hello", protocol: 1, clientId: "c1", features: ["ident"], token: "good:ada" });
      return { c, epoch: (await c.waitFor<any>(is("ready"))).epoch };
    };
    const { c, epoch } = await open();
    sub(c, 1, "page", { n: 9 });
    const { ik } = await c.waitFor<any>(is("snap"));
    sub(c, 2, "order", { id: ids.b });
    await c.waitFor<any>(is("snap"));
    /** With what it has, over a socket and over HTTP. */
    const back = async (version: number) => {
      const { c } = await open();
      const what = { args: { n: 9 }, resume: { version, epoch, ik } };
      c.send({ t: "sub", qid: 1, fn: "t:page", ...what });
      const s = await c.waitFor<any>(is("snap"));
      c.close();
      const r = await worker.fetch(new Request("http://ember/api/query", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer good:ada" }, body: JSON.stringify({ fn: "t:page", shard, ...what }) }), env, createExecutionContext());
      const h: any = await r.json();
      expect(h.unchanged ?? h.value.page).toEqual(s.unchanged ?? s.value.page);
      return s.unchanged ?? s.value.page;
    };
    const change = async (name: string) => {
      const r2 = gate();
      await evicted(shardStub(shard));
      await bucket(shard, r2.get);
      await rename("b", name);
      // The client takes all that it has for as new as this, also the page, of which it says nothing.
      const p = await c.waitFor<any>(is("patch", (m) => m.changes.length > 0));
      expect(p.changes.map((x: any) => x.qid)).toEqual([2]);
      return { version: p.version, r2 };
    };
    // It comes back while the file is on its way, and after it came.
    const one = await change("B");
    const waits = back(one.version);
    await vi.waitFor(() => expect(one.r2.asked.length).toBe(1));
    one.r2.open();
    expect(await waits).toEqual(["B", "a"]);
    expect((await snap(c, 1)).page).toEqual(["B", "a"]);
    const two = await change("C");
    c.close();
    await expect.poll(() => inside(shard, (_i, s) => s.getWebSockets().length)).toBe(0);
    two.r2.open();
    await expect.poll(() => inside(shard, (i) => (i.oldRows as unknown as { free: number }).free)).toBe(2);
    expect(await back(two.version)).toEqual(["C", "a"]);
    // Nor when the shard that knew it is gone.
    await evicted(shardStub(shard));
    expect(await back(two.version)).toEqual(["C", "a"]);
    // One that has the newest, and was told so by this instance, downloads nothing.
    await rename("b", "D");
    expect([await back(two.version + 1), await back(two.version)]).toEqual([true, ["D", "a"]]);
    // The same when the page needs no file any more: who had it before still waits, or this instance does not know that one did.
    const { c: waits2 } = await open();
    sub(waits2, 1, "page", { n: 9 });
    await snap(waits2, 1);
    const r2 = gate();
    await evicted(shardStub(shard));
    await bucket(shard, r2.get);
    await rename("b", "E");
    const names = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`n${i}`, i / 100]));
    await call("mutation", shard, "seed", { org: shard.slice(4), days: names });
    const newest = Object.keys(names);
    expect(r2.asked.length).toBe(1);
    expect(await back(two.version + 3)).toEqual(newest);
    waits2.close();
    r2.open();
    await evicted(shardStub(shard));
    expect(await back(two.version + 3)).toEqual(newest);
  });

  it.each([
    ["whose check waited", "desk", ["B"]],
    ["that waited for an old row, which it does not read any more", "link", ["old", "C"]],
  ])("nor is that of a query %s", async (_, fn, names) => {
    const { shard, ids, rename } = await shop({ a: 40, b: 1 });
    const open = async () => {
      const c = await connect(shard);
      c.send({ t: "hello", protocol: 1, clientId: "c1", features: ["ident"], token: "good:ada" });
      return { c, epoch: (await c.waitFor<any>(is("ready"))).epoch };
    };
    const { c, epoch } = await open();
    const args = { old: ids.a, hot: ids.b };
    sub(c, 1, fn, args);
    const { ik } = await c.waitFor<any>(is("snap"));
    sub(c, 2, "order", { id: ids.b });
    await snap(c, 2);
    const r2 = gate();
    await evicted(shardStub(shard));
    await bucket(shard, r2.get);
    let version = 0;
    for (const name of names) {
      await rename("b", name);
      const p = await c.waitFor<any>(is("patch", (m) => m.changes.length > 0));
      expect(p.changes.map((x: any) => x.qid)).toEqual([2]);
      version = p.version;
    }
    c.close();
    await expect.poll(() => inside(shard, (_i, s) => s.getWebSockets().length)).toBe(0);
    r2.open();
    await expect.poll(() => inside(shard, (i) => (i.oldRows as unknown as { free: number }).free)).toBe(2);
    const back = async () => {
      const { c } = await open();
      c.send({ t: "sub", qid: 1, fn: `t:${fn}`, args, resume: { version, epoch, ik } });
      const s = await c.waitFor<any>(is("snap"));
      c.close();
      return s.unchanged ?? s.value;
    };
    expect(await back()).toBe(names.at(-1));
    await evicted(shardStub(shard));
    expect(await back()).toBe(names.at(-1));
  });

  it("while R2 fails, its subscribers are told once, and get the value when it works", async () => {
    const { shard, rename } = await shop({ a: 40, b: 1 });
    Object.assign(COLD_FILES, { pauseMs: 1 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let works = false;
    let gets = 0;
    await bucket(shard, async (k) => (gets++, works ? real.get(k) : null));
    const c = await socket(shard);
    sub(c, 1, "page", { n: 9 });
    expect(await c.waitFor(is("err"))).toMatchObject({ qid: 1, code: "Unavailable" });
    await rename("b", "B");
    await vi.waitFor(() => expect(gets).toBeGreaterThan(3), { timeout: 5000 });
    works = true;
    expect((await snapSoon(c, 1)).page).toEqual(["B", "a"]);
    expect(c.frames.filter((m) => m.t === "err")).toEqual([]);
    c.close();
  });

  it("nor is who comes back told that nothing changed, after it was given up to fetch its rows", async () => {
    Object.assign(COLD_FILES, { pauseMs: 1, rounds: 1, roundMs: 1 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { shard, ids, rename } = await shop({ a: 40, b: 1 });
    const open = async () => {
      const c = await connect(shard);
      c.send({ t: "hello", protocol: 1, clientId: "c1", features: ["ident"], token: "good:ada" });
      return { c, epoch: (await c.waitFor<any>(is("ready"))).epoch };
    };
    const { c, epoch } = await open();
    sub(c, 1, "page", { n: 9 });
    const { ik } = await c.waitFor<any>(is("snap"));
    sub(c, 2, "order", { id: ids.b });
    await snap(c, 2);
    let works = false;
    await evicted(shardStub(shard));
    await bucket(shard, async (k) => (works ? real.get(k) : null));
    await rename("b", "B");
    const { version } = await c.waitFor<any>(is("patch", (m) => m.changes.length > 0));
    // (Its line died before the error came, and the shard does not know it yet.)
    await c.waitFor(is("err"));
    works = true;
    expect((await call("query", shard, "page", { n: 9 })).page).toEqual(["B", "a"]);
    const { c: again } = await open();
    again.send({ t: "sub", qid: 1, fn: "t:page", args: { n: 9 }, resume: { version, epoch, ik } });
    expect((await again.waitFor<any>(is("snap"))).value?.page).toEqual(["B", "a"]);
    c.close();
    again.close();
  });

  it("who comes while R2 is given a pause does not wait for its end, nor takes a round from who waits", async () => {
    Object.assign(COLD_FILES, { pauseMs: 1, rounds: 2, roundMs: 60_000 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { shard } = await shop({ a: 40, b: 1 });
    let works = false;
    await bucket(shard, async (k) => (works ? real.get(k) : null));
    const all = [await socket(shard), await socket(shard), await socket(shard)];
    for (const c of all.slice(0, 2)) {
      sub(c, 1, "page", { n: 9 });
      expect(await c.waitFor(is("err"))).toMatchObject({ code: "Unavailable" });
    }
    works = true;
    sub(all[2]!, 1, "page", { n: 9 });
    for (const c of all) {
      expect((await snap(c, 1)).page).toEqual(["b", "a"]);
      expect(c.frames.filter((m) => m.t === "err")).toEqual([]);
      c.close();
    }
  });

  it("what is again as the subscriber has it is not sent, but to one who is somebody else by then", async () => {
    COLD_FILES.cacheBytes = 0;
    const { shard, rename } = await shop({ a: 40, b: 1 });
    const [c, other] = [await connect(shard), await connect(shard)];
    for (const x of [c, other]) {
      await hello(x, undefined, "good:ada");
      sub(x, 1, "page", { n: 9 });
      await snap(x, 1);
    }
    const thereAndBack = async () => {
      const r2 = gate();
      await bucket(shard, r2.get);
      await rename("b", "B");
      await rename("b", "b");
      // (One of them waits for both.)
      expect(await inside(shard, async (i) => [(await i.inspect()).dormant, (i.oldRows as unknown as { free: number }).free])).toEqual([2, 1]);
      return r2;
    };
    const awake = () => expect.poll(() => inside(shard, async (i) => (await i.inspect()).dormant)).toBe(0);
    (await thereAndBack()).open();
    await awake();
    const said = (x: Client) => x.frames.filter((m) => m.t === "snap" || m.t === "err" || (m.t === "patch" && m.changes.length > 0));
    expect([said(c), said(other)]).toEqual([[], []]);
    const r2 = await thereAndBack();
    c.send({ t: "auth", token: null });
    c.send({ t: "q", qid: 2, fn: "t:hot", args: {} });
    await c.waitFor(is("qres"));
    r2.open();
    expect((await snap(c, 1)).page).toEqual(["b", "a"]);
    await awake();
    expect(said(other)).toEqual([]);
    c.close();
    other.close();
  });

  it("a check that reads old rows lets nobody in before it has them, and shuts out who was in", async () => {
    COLD_FILES.cacheBytes = 0;
    const { shard, ids, rename } = await shop({ a: 40, b: 1 });
    const c = await socket(shard);
    // The check reads them, or the handler alone.
    for (const [qid, checked] of [[1, true], [2, false]] as const) {
      sub(c, qid, "door", { old: ids.a, hot: ids.b, checked });
      expect(await snap(c, qid)).toBe("in");
      await rename("b", "shut");
      expect(await c.waitFor(is("err"))).toMatchObject({ qid, message: "it is shut" });
      await rename("b", "open");
      expect(await snap(c, qid)).toBe("in");
      c.send({ t: "unsub", qid });
    }
    // Nobody holds a check whose handler is still waiting when its subscriber goes.
    const none = gate();
    await bucket(shard, none.get);
    sub(c, 9, "door", { old: ids.a, hot: ids.b, checked: false });
    await vi.waitFor(() => expect(none.asked.length).toBe(1));
    expect(await inside(shard, (i) => (i as unknown as { gates: Map<string, unknown> }).gates.size)).toBe(0);
    c.send({ t: "unsub", qid: 9 });
    none.open();
    // Also when it changes while the file is on its way.
    const later = async (...names: string[]) => {
      const r2 = gate();
      await bucket(shard, r2.get);
      for (const name of names) await rename("b", name);
      r2.open();
    };
    sub(c, 3, "door", { old: ids.a, hot: ids.b, checked: false });
    expect(await snap(c, 3)).toBe("in");
    const shut = () => c.waitFor(is("err", (m) => m.qid === 3));
    await later("ajar", "shut");
    expect(await shut()).toMatchObject({ message: "it is shut" });
    await later("open");
    expect(await snap(c, 3)).toBe("in");
    await later("shut", "open");
    await shut();
    expect(await snap(c, 3)).toBe("in");
    c.close();
  });

  it("after some rounds of a failing R2 it is tried at each write, and who was told is not told again", async () => {
    Object.assign(COLD_FILES, { pauseMs: 1, rounds: 1 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { shard, rename } = await shop({ a: 40, b: 1 });
    let works = false;
    let gets = 0;
    await bucket(shard, async (k) => (gets++, works ? real.get(k) : null));
    const c = await socket(shard);
    sub(c, 1, "page", { n: 9 });
    expect(await c.waitFor(is("err"))).toMatchObject({ code: "Unavailable" });
    expect(gets).toBe(3);
    await rename("b", "B");
    await vi.waitFor(() => expect(gets).toBe(6));
    await expect.poll(() => inside(shard, (i) => (i.oldRows as unknown as { free: number }).free)).toBe(2);
    works = true;
    await rename("b", "again");
    expect((await snap(c, 1)).page).toEqual(["again", "a"]);
    expect(c.frames.filter((m) => m.t === "err")).toEqual([]);
    c.close();
  });

  it.each(["went", "has a token that expired"])("a query is not run for a socket that %s", async (how) => {
    const { shard } = await shop({ a: 40 });
    const r2 = gate();
    await bucket(shard, r2.get);
    const c = await socket(shard);
    c.send({ t: "q", qid: 1, fn: "t:page", args: { n: 9 } });
    await vi.waitFor(() => expect(r2.asked.length).toBe(1));
    const before = runs;
    if (how === "went") {
      c.close();
      await expect.poll(() => inside(shard, (_i, s) => s.getWebSockets().length)).toBe(0);
    } else await inside(shard, (i) => void Object.assign(i, { frameRefused: () => true }));
    r2.open();
    if (how !== "went") expect(await c.waitFor(is("qres"))).toMatchObject({ qid: 1, ok: false, error: { code: "auth_expired" } });
    await expect.poll(() => inside(shard, (i) => (i.oldRows as unknown as { free: number }).free)).toBe(2);
    expect(runs).toBe(before);
    c.close();
  });

  it("the answer is for who the socket is when the file comes", async () => {
    const { shard } = await shop({ a: 40 });
    const r2 = gate();
    await bucket(shard, r2.get);
    const c = await connect(shard);
    await hello(c, undefined, "good:ada");
    sub(c, 1, "whose", { n: 9 });
    c.send({ t: "q", qid: 2, fn: "t:whose", args: { n: 9 } });
    await vi.waitFor(() => expect(r2.asked.length).toBeGreaterThan(0));
    c.send({ t: "auth", token: null });
    c.send({ t: "q", qid: 3, fn: "t:hot", args: {} });
    await c.waitFor(is("qres", (m) => m.qid === 3));
    r2.open();
    expect([await snap(c, 1), (await c.waitFor<any>(is("qres"))).value]).toEqual([[null, 1], [null, 1]]);
    c.close();
  });
});
const snapSoon = async (c: Client, qid: number) => (await c.waitFor<any>(is("snap", (m) => m.qid === qid), 8000)).value;

describe("the files in memory", () => {
  const text = (id: string) => fileText([{ id, by: 1, lines: [JSON.stringify(["orders", { _id: id, _creationTime: 1 }])] }]);
  const file = (id: number, size = 10): ColdFile => ({ id, table: "orders", by: "at", key: `c/${id}`, state: "done", lo: 1, hi: 1, rows: 1, bytes: 1, size, upto: 1, back: 0, sum: "0", at: 1 });
  const zip = (s: string) => new Response(new Response(s).body!.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const files = () => {
    const gets: string[] = [];
    let release: Array<() => void> | undefined;
    const f = new ColdFiles({ bucket: () => ({ get: async (k: string) => (gets.push(k), release && (await new Promise<void>((r) => release!.push(r))), { arrayBuffer: () => zip(text(k)) }) }) as unknown as ColdBucket, near: () => null, background: () => undefined, stats: { coldGets: 0 } });
    /** A query that needs these files, one after the other. */
    const needs = (...all: ColdFile[]) => {
      const run = () => all.map((x) => {
        const c = f.reader.file(x);
        if (!c) throw new ColdMiss([x]);
        return c.find(x.key);
      });
      return f.read(run, new ColdMiss([all[0]!]));
    };
    return { f, gets, needs, hold: () => (release = []), release: () => release!.splice(0).forEach((r) => r()) };
  };

  it("a query gets on however little is kept, and what was used last is kept", async () => {
    COLD_FILES.cacheBytes = 25;
    const { gets, needs } = files();
    const [a, b, c] = [file(1), file(2), file(3)];
    expect(await needs(a, b, c)).toEqual([0, 0, 0]);
    expect(gets).toEqual(["c/1", "c/2", "c/3"]);
    await needs(b);
    await needs(a);
    await needs(b);
    expect(gets).toEqual(["c/1", "c/2", "c/3", "c/1"]);
    // One that is larger than all that is kept is read each time, and pushes nothing out.
    await needs(file(4, 26), a, b);
    await needs(file(4, 26));
    expect(gets.slice(4)).toEqual(["c/4", "c/4"]);
  });

  it("what a run no longer asks for is let go, as its rows may have changed since", async () => {
    COLD_FILES.cacheBytes = 0;
    const { f, gets } = files();
    const [a, b] = [file(1), file(2)];
    const asks = [[b], [b, a]];
    expect(await f.read(() => {
      for (const x of asks.shift() ?? [a, b]) if (!f.reader.file(x)) throw new ColdMiss([x]);
      return "done";
    }, new ColdMiss([a]))).toBe("done");
    expect(gets).toEqual(["c/1", "c/2", "c/1"]);
  });

  it("two queries hold files at a time, whoever waits comes in its turn, and one file is read once for all", async () => {
    COLD_FILES.cacheBytes = 0;
    const { gets, needs, hold, release } = files();
    hold();
    const done: number[] = [];
    const all = [[1, 2], [1], [3], [4]].map((ids, i) => needs(...ids.map((id) => file(id))).then(() => done.push(i)));
    await vi.waitFor(() => expect(gets).toEqual(["c/1"]));
    release();
    await vi.waitFor(() => expect(gets).toEqual(["c/1", "c/2", "c/3"]));
    expect(done).toEqual([1]);
    release();
    await vi.waitFor(() => expect(gets).toHaveLength(4));
    release();
    await Promise.all(all);
    expect([gets.at(-1), done.at(-1)]).toEqual(["c/4", 3]);
  });
});
