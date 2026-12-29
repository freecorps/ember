// Old rows on their way to R2 in a real shard (`.retain()`, #222, docs/design/cold-tier.md §7.5): when they leave, what a kill or a failure
// at each step leaves, and what makes them wait. That a row is on one side only, and which groups go, is server `test/cold.test.ts`; the
// cuts inside the transactions are test/turn-guard.test.ts.
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { coldPrefix, defineApp, defineSchema, defineShard, defineTable, DocSetHash, makeIdMicros, mutationGeneric as mutation, queryGeneric as query, readLine, v } from "@freecorps/ember-server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { COLD_MOVER, linesOfFile, type ColdBucket } from "../src/cold.ts";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { runAlarm } from "./alarms.ts";
import { shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

const DAY = 86_400_000;
const { crons: _c, triggers: _t, ...base } = config;
const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    orders: defineTable({ org: v.string(), status: v.string(), closedAt: v.optional(v.number()) }).shard("org", "org").index("by_status_closed", ["status", "closedAt"]).retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }),
    lines: defineTable({ org: v.string(), order: v.id("orders"), text: v.string() }).shard("org", "org").within("orders", "order"),
  },
});
const app: EmberConfig = {
  ...base,
  app: defineApp({}),
  schema,
  functions: {
    t: {
      /** Orders with lines, closed so many days ago. */
      seed: mutation({
        args: { org: v.string(), days: v.array(v.number()), lines: v.number() },
        handler: ((ctx: any, { org, days, lines }: { org: string; days: number[]; lines: number }) => {
          return days.map((d) => {
            const order = ctx.db.insert("orders", { org, status: "open" });
            for (let i = 0; i < lines; i++) ctx.db.insert("lines", { org, order, text: `line ${i}` });
            ctx.db.patch(order, { status: "closed", closedAt: Date.now() - d * DAY });
            return order;
          });
        }) as never,
      }),
      all: query({ args: {}, handler: ((ctx: any) => ["orders", "lines"].flatMap((t) => ctx.db.query(t).collect())) as never }),
    },
  },
};

type Worker = { fetch(r: Request, e: unknown, c: ExecutionContext): Promise<Response> };
let worker: Worker;
const was = { ...COLD_MOVER };
beforeAll(() => {
  worker = createEmberWorker(app) as unknown as Worker;
  Object.assign(COLD_MOVER, { on: true, slice: 10 });
});
afterEach(() => void vi.restoreAllMocks());
afterAll(() => {
  Object.assign(COLD_MOVER, was);
  setEmberConfig(config);
});
const call = async (kind: "query" | "mutation", shard: string, fn: string, args: object): Promise<any> => {
  const r = (await (await worker.fetch(new Request(`http://ember/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: `t:${fn}`, args, shard }) }), env, createExecutionContext())).json()) as any;
  if (!r.ok) throw Object.assign(new Error(r.error.message), { code: r.error.code });
  return r.value;
};

const seed = (shard: string, o: { days: number[]; lines: number }) => call("mutation", shard, "seed", { org: shard.slice(4), ...o });

type Inst = Pick<Shard, "inspect" | "importBegin" | "importBatch" | "importFinish"> & { env: Record<string, unknown>; cold: { running: boolean; retry: { until: number }; notBefore: number; lastError: string | null; changed(): void; nextAt(now: number): number[] }; commitCold(fn: () => unknown[]): void; armAlarm(): void };
const inside = <T>(shard: string, f: (i: Inst, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Inst, s));
const real = env.EMBER_FILES as unknown as ColdBucket & R2Bucket;
const bucket = (shard: string, b: Partial<ColdBucket>) =>
  inside(shard, (i) => void (i.env = { ...i.env, EMBER_FILES: { put: (...a: Parameters<ColdBucket["put"]>) => real.put(...a), get: (k: string) => real.get(k), delete: (k: string[]) => real.delete(k), list: (o: R2ListOptions) => real.list(o), ...b } }));
const kill = (shard: string) => shardStub(shard).restoreAbort().catch(() => undefined);
const never = () => new Promise<never>(() => undefined);
let n = 0;
const fresh = () => `org:cold${++n}-${crypto.randomUUID().slice(0, 8)}`;

type File = { id: number; key: string; state: string; rows: number; upto: number };
const filesOf = (shard: string) =>
  inside(shard, (_i, s) => (s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_cold'").toArray().length ? (s.storage.sql.exec("SELECT id, key, state, rows, upto FROM _ember_cold ORDER BY id").toArray() as unknown as File[]) : []));
const hashOf = (docs: Iterable<Record<string, unknown>>) => {
  const h = new DocSetHash();
  for (const d of docs) h.add(d);
  return { count: h.count, sum: h.sum };
};
/** What the shard has and what counts in its files: together, all there ever was. */
const everything = async (shard: string) => {
  const hot = (await call("query", shard, "all", {})) as Array<Record<string, unknown>>;
  const cold: Array<Record<string, unknown>> = [];
  for (const f of await filesOf(shard)) if (f.state !== "gone" && f.upto) cold.push(...(await linesOfFile(await (await real.get(f.key))!.arrayBuffer())).slice(0, f.upto).map((l) => readLine(l).doc));
  return { hot: hot.length, cold: cold.length, hash: hashOf([...hot, ...cold]) };
};
/** Alarm turns until the mover has nothing left to do, without its pauses. */
const moved = (shard: string) =>
  expect.poll(async () => {
    await inside(shard, (i) => {
      i.cold.retry.until = i.cold.notBefore = 0;
      i.armAlarm();
    }).catch(() => undefined);
    await runAlarm(shardStub(shard)).catch(() => undefined);
    return inside(shard, (i) => i.cold.running).then(async (running) => running || (await filesOf(shard)).some((f) => f.state === "writing" || f.state === "moving")).catch(() => true);
  }, { timeout: 20_000 }).toBe(false);

describe("old rows leave the shard", () => {
  it("in whole groups, for one file, and what is younger stays", async () => {
    const shard = fresh();
    await seed(shard, { days: [40, 35, 31, 29], lines: 4 });
    const before = await everything(shard);
    await moved(shard);
    // (The one of 31 days goes along with those that made the mover start.)
    expect(await everything(shard)).toEqual({ hot: 5, cold: 15, hash: before.hash });
    const [file, ...more] = await filesOf(shard);
    expect([file, more]).toEqual([{ id: 1, key: expect.stringContaining(`${coldPrefix(shard)}orders/`), state: "done", rows: 15, upto: 15 }, []]);
    expect((await inside(shard, (i) => i.inspect())).stats).toMatchObject({ coldRows: 15, coldFiles: 1 });
  });

  it("not at the ms at which they are old enough: that would be a file for each", async () => {
    const shard = fresh();
    await seed(shard, { days: [32.9], lines: 1 });
    const at = await inside(shard, (_i, s) => s.storage.getAlarm());
    expect(Math.abs(at! - Date.now())).toBeLessThan(DAY);
    await moved(shard);
    expect(await filesOf(shard)).toEqual([]);
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now.call(Date) + 0.2 * DAY);
    await moved(shard);
    expect(await filesOf(shard)).toMatchObject([{ state: "done", upto: 2 }]);
  });

  it("a shard that had none looks again when one is written, and when an older one is", async () => {
    const shard = fresh();
    await call("query", shard, "all", {});
    /** In how many days the mover is to start. */
    const next = () => inside(shard, (i) => (i.armAlarm(), i.cold.nextAt(Date.now()).map((at) => Math.round((at - Date.now()) / DAY))));
    expect(await next()).toEqual([]);
    await seed(shard, { days: [1], lines: 1 });
    expect(await next()).toEqual([32]);
    await seed(shard, { days: [2], lines: 1 });
    await seed(shard, { days: [0], lines: 1 });
    expect(await next()).toEqual([31]);
  });

  it("a subscriber's query runs again without them", async () => {
    const shard = fresh();
    await seed(shard, { days: [40, 1], lines: 0 });
    const version = () => inside(shard, async (i) => (await i.inspect()).version);
    const v0 = await version();
    await moved(shard);
    expect([(await call("query", shard, "all", {})).length, (await version()) > v0]).toEqual([1, true]);
  });
});

/** The mover starts, takes rows out once, and the shard dies. */
const oneTurn = async (shard: string, turns: { n: number }) => {
  await inside(shard, (i, s) => {
    const commit = i.commitCold.bind(i);
    i.commitCold = (fn) => {
      commit(fn);
      turns.n++;
      i.commitCold = () => {
        throw new Error("test: dead");
      };
      void s.storage.sync().then(() => s.abort("test: the shard dies"));
    };
  });
  const was = turns.n;
  await runAlarm(shardStub(shard)).catch(() => undefined);
  await expect.poll(() => turns.n, { timeout: 10_000 }).toBe(was + 1);
  // The first calls may still fail with the object that went away.
  await expect.poll(() => filesOf(shard).then(() => true, () => false), { timeout: 10_000 }).toBe(true);
};

describe("the shard dies, or R2 fails", () => {
  const wrong = { arrayBuffer: async () => new ArrayBuffer(3) };
  const steps: Record<string, Partial<ColdBucket>> = {
    "before the put has arrived": { put: never },
    "once R2 has the file, before the shard hears it": { put: async (...a) => (await real.put(...a), never()) },
    "while the file is read back": { get: never },
    "after a put that failed": { put: async () => Promise.reject(new Error("R2 failed (test)")) },
    "after a put that is done and was answered with an error": { put: async (...a) => (await real.put(...a), Promise.reject(new Error("R2 failed (test)"))) },
    "after R2 gave back something else": { get: async () => wrong },
    "after R2 did not have what it took": { get: async () => null },
  };
  for (const [name, b] of Object.entries(steps)) {
    it(`${name}: no row has left, the next start gives that file up and writes another`, async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const shard = fresh();
      await call("query", shard, "all", {});
      let asked = 0;
      const counted = Object.fromEntries(Object.entries(b).map(([k, f]) => [k, (...a: never[]) => (asked++, (f as (...x: never[]) => unknown)(...a))]));
      await bucket(shard, counted);
      await seed(shard, { days: [40, 41], lines: 9 });
      const before = await everything(shard);
      await runAlarm(shardStub(shard));
      await expect.poll(() => asked, { timeout: 10_000 }).toBeGreaterThan(0);
      expect(await everything(shard)).toEqual({ ...before, hot: 20, cold: 0 });
      // An alarm is stored that starts it again, whoever dies now.
      await expect.poll(() => inside(shard, async (_i, s) => ((await s.storage.getAlarm()) ?? Infinity) - Date.now()), { timeout: 10_000 }).toBeLessThanOrEqual(COLD_MOVER.netMs);
      await kill(shard);
      await moved(shard);
      expect(await everything(shard)).toEqual({ hot: 0, cold: 20, hash: before.hash });
      const files = await filesOf(shard);
      expect(files.slice(0, -1).every((f) => f.state === "gone" && f.upto === 0)).toBe(true);
      expect(files.length).toBeGreaterThan(1);
    });
  }

  it("after any of its turns: the next start goes on with the same file", async () => {
    const shard = fresh();
    await seed(shard, { days: [40, 41, 42, 43, 44], lines: 9 });
    const before = await everything(shard);
    const turns = { n: 0 };
    for (let left = 50; left > 0; ) {
      await oneTurn(shard, turns);
      const now = await everything(shard);
      expect(now.hash).toEqual(before.hash);
      expect(now.hot).toBe(left - 10);
      left = now.hot;
    }
    await moved(shard);
    expect(turns.n).toBe(5);
    expect(await filesOf(shard)).toMatchObject([{ state: "done", rows: 50, upto: 50 }]);
  });

  it("R2 has lost a file that is open: the rest of its rows stay, and the shard says why", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const shard = fresh();
    await seed(shard, { days: [40, 41], lines: 9 });
    await oneTurn(shard, { n: 0 });
    expect(await filesOf(shard)).toMatchObject([{ state: "moving", rows: 20, upto: 10 }]);
    const [file] = await filesOf(shard);
    await real.delete(file!.key);
    await inside(shard, (i) => i.armAlarm());
    await runAlarm(shardStub(shard));
    await expect.poll(() => inside(shard, (i) => i.cold.lastError), { timeout: 10_000 }).toMatch(/R2 does not have .*, whose first 10 rows have left the shard/);
    expect(log).toHaveBeenCalled();
    expect((await call("query", shard, "all", {})).length).toBe(10);
  });
});

describe("they wait", () => {
  it("until the shard is in the catalog", async () => {
    const shard = fresh();
    await seed(shard, { days: [40], lines: 1 });
    const gated = (yes: boolean) => inside(shard, (i) => (Object.assign(i, { gatedOnCatalog: () => yes }), i.cold.changed(), i.armAlarm()));
    await gated(true);
    await runAlarm(shardStub(shard));
    await expect.poll(() => inside(shard, (i) => i.cold.notBefore), { timeout: 10_000 }).toBeGreaterThan(Date.now());
    expect(await filesOf(shard)).toEqual([]);
    await gated(false);
    await moved(shard);
    expect(await filesOf(shard)).toMatchObject([{ state: "done", upto: 2 }]);
  });

  it("while an import runs", async () => {
    const shard = fresh();
    await call("query", shard, "all", {});
    // Its orders come first, and have been old for long: they must not leave before their lines are there.
    const at = Date.now() - 40 * DAY;
    const order = { _id: makeIdMicros("orders", at * 1000, Math.random), _creationTime: at, org: shard.slice(4), status: "closed", closedAt: at };
    const batch = (table: string, docs: unknown[]) => inside(shard, async (i) => expect(await i.importBatch(shard, { table, docs })).toMatchObject({ ok: true }));
    await inside(shard, async (i) => expect(await i.importBegin(shard, { tables: ["orders", "lines"] })).toMatchObject({ ok: true }));
    await batch("orders", [order]);
    // An alarm in the middle of it, whatever for.
    await inside(shard, (i) => (i.cold.changed(), i.armAlarm()));
    await runAlarm(shardStub(shard));
    await expect.poll(() => inside(shard, (i) => i.cold.notBefore), { timeout: 10_000 }).toBeGreaterThan(Date.now());
    expect(await filesOf(shard)).toEqual([]);
    await batch("lines", [{ _id: makeIdMicros("lines", at * 1000, Math.random), _creationTime: at, org: shard.slice(4), order: order._id, text: "x" }]);
    await inside(shard, async (i) => expect(await i.importFinish(shard)).toMatchObject({ ok: true }));
    await moved(shard);
    expect(await filesOf(shard)).toMatchObject([{ state: "done", upto: 2 }]);
  });

  it("while an import runs that began when R2 was writing their file", async () => {
    const shard = fresh();
    await call("query", shard, "all", {});
    let arrived = () => {};
    let asked = 0;
    await bucket(shard, { put: async (...a) => (asked++, await new Promise<void>((go) => (arrived = go)), real.put(...a)) });
    await seed(shard, { days: [40], lines: 1 });
    await runAlarm(shardStub(shard));
    await expect.poll(() => asked, { timeout: 10_000 }).toBe(1);
    await inside(shard, async (i) => expect(await i.importBegin(shard, { tables: ["orders", "lines"] })).toMatchObject({ ok: true }));
    await inside(shard, () => arrived());
    await expect.poll(() => inside(shard, (i) => i.cold.running), { timeout: 10_000 }).toBe(false);
    expect(await inside(shard, (i) => i.cold.lastError)).toBeNull();
    expect((await call("query", shard, "all", {})).length).toBe(2);
    await inside(shard, async (i) => expect(await i.importFinish(shard)).toMatchObject({ ok: true }));
    await bucket(shard, {});
    await moved(shard);
    expect(await filesOf(shard)).toMatchObject([{ state: "gone" }, { state: "done", upto: 2 }]);
  });
});

describe("a file that nothing names", () => {
  const given = async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const shard = fresh();
    await call("query", shard, "all", {});
    await bucket(shard, { put: async (...a) => (await real.put(...a), Promise.reject(new Error("R2 failed (test)"))) });
    await seed(shard, { days: [40], lines: 1 });
    await runAlarm(shardStub(shard));
    await expect.poll(() => inside(shard, (i) => i.cold.lastError), { timeout: 10_000 }).toMatch(/R2 failed/);
    await kill(shard);
    await moved(shard);
    const [gone, kept] = await filesOf(shard);
    expect([gone, kept]).toMatchObject([{ state: "gone" }, { state: "done" }]);
    return { shard, gone: gone!, kept: kept! };
  };
  const later = (days: number) => {
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now.call(Date) + days * DAY);
  };
  const there = async (f: File) => (await real.head(f.key)) !== null;

  it("is deleted after 30 days, and the others stay", async () => {
    const { shard, gone, kept } = await given();
    later(29);
    await moved(shard);
    expect(Math.round((Math.min(...(await inside(shard, (i) => i.cold.nextAt(Date.now())))) - Date.now()) / DAY)).toBe(1);
    expect(await there(gone)).toBe(true);
    vi.restoreAllMocks();
    later(31);
    await moved(shard);
    await expect.poll(() => there(gone), { timeout: 10_000 }).toBe(false);
    await expect.poll(async () => (await filesOf(shard)).map((f) => f.id), { timeout: 10_000 }).toEqual([kept.id]);
    expect(await there(kept)).toBe(true);
  });

  it("stays until 30 days after a restore, which may bring back a state that names it", async () => {
    const { shard, gone } = await given();
    await inside(shard, (_i, s) => void s.storage.sql.exec("INSERT INTO _ember_rt_meta (k, v) VALUES ('blob_restored:x', ?)", JSON.stringify({ at: Date.now() + 10 * DAY })));
    await kill(shard);
    later(31);
    await moved(shard);
    expect(await there(gone)).toBe(true);
    vi.restoreAllMocks();
    later(41);
    await moved(shard);
    await expect.poll(() => there(gone), { timeout: 10_000 }).toBe(false);
  });
});
