// Old rows on their way to R2 in a real shard (`.retain()`, #222, docs/design/cold-tier.md §7.5): when they leave, what a kill or a failure
// at each step leaves, and what makes them wait. That a row is on one side only, and which groups go, is server `test/cold.test.ts`; the
// cuts inside the transactions are test/turn-guard.test.ts.
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { COLD_LIMITS, coldPrefix, defineApp, defineSchema, defineShard, defineTable, DocSetHash, makeIdMicros, mutationGeneric as mutation, queryGeneric as query, readLine, v } from "@freecorps/ember-server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { COLD_MOVER, linesOfFile, type ColdBucket } from "../src/cold.ts";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { alwaysByHand, runAlarm } from "./alarms.ts";
import { shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

const DAY = 86_400_000;
const { crons: _c, triggers: _t, ...base } = config;
const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    orders: defineTable({ org: v.string(), status: v.string(), closedAt: v.optional(v.number()), scan: v.optional(v.file()) }).shard("org", "org").index("by_status_closed", ["status", "closedAt"]).retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }),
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
      correct: mutation({ args: { id: v.string(), status: v.string() }, handler: ((ctx: any, { id, status }: { id: string; status: string }) => void ctx.db.patch(id, { status })) as never }),
      attach: mutation({ args: { id: v.string(), scan: v.string() }, handler: ((ctx: any, { id, scan }: { id: string; scan: string }) => void ctx.db.patch(id, { scan })) as never }),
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

type Inst = Pick<Shard, "inspect" | "status" | "importBegin" | "importBatch" | "importLoad" | "importFinish"> & { env: Record<string, unknown>; cold: { running: boolean; commands: number; retry: { until: number }; wait: { until: number }; lastError: string | null; changed(): void; nextAt(now: number): number[]; holdForImport(): void }; restoring: number | null; nextFilesAt: unknown; fileGenerateUpload(shard: string, o: object): Promise<unknown>; refused: { code: string; message: string } | null; commitCold(fn: () => unknown[]): void; armAlarm(): void };
const inside = <T>(shard: string, f: (i: Inst, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Inst, s));
const real = env.EMBER_FILES as unknown as ColdBucket & R2Bucket;
const bucket = (shard: string, b: Partial<ColdBucket>) =>
  inside(shard, (i) => void (i.env = { ...i.env, EMBER_FILES: { put: (...a: Parameters<ColdBucket["put"]>) => real.put(...a), get: (k: string) => real.get(k), delete: (k: string[]) => real.delete(k), list: (o: R2ListOptions) => real.list(o), ...b } }));
const kill = (shard: string) => shardStub(shard).restoreAbort().catch(() => undefined);
const later = (days: number) => {
  const now = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => now.call(Date) + days * DAY);
};
const never = () => new Promise<never>(() => undefined);
let n = 0;
/** A new shard. Its old rows leave in the turns that a test runs, and not while it counts them. */
const fresh = () => {
  const shard = `org:cold${++n}-${crypto.randomUUID().slice(0, 8)}`;
  alwaysByHand(shardStub(shard));
  return shard;
};

/** What another program may have left in place of a file, and can be unpacked. */
const others = [
  ["no old rows", "hello\n"],
  ["one row, and no more", '["orders",{"_id":"x","closedAt":1}]\n'],
  ["rows that belong to none", '["lines",{"_id":"x"}]\n'],
  ["nothing", ""],
] as const;
const gzipped = (text: string) => new Response(new Response(text).body!.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
type File = { id: number; key: string; state: string; rows: number; upto: number; back: number };
const filesOf = (shard: string) =>
  inside(shard, (_i, s) => (s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_cold'").toArray().length ? (s.storage.sql.exec("SELECT id, key, state, rows, upto, back FROM _ember_cold ORDER BY id").toArray() as unknown as File[]) : []));
const hashOf = (docs: Iterable<Record<string, unknown>>) => {
  const h = new DocSetHash();
  for (const d of docs) h.add(d);
  return { count: h.count, sum: h.sum };
};
/** What the shard has and what counts in its files: together, all there ever was. */
const everything = async (shard: string) => {
  const hot = (await call("query", shard, "all", {})) as Array<Record<string, unknown>>;
  const cold: Array<Record<string, unknown>> = [];
  // (A document that came back and left again is in two files, and counts in one.)
  const seen = new Set(hot.map((d) => d._id));
  let counted = 0;
  for (const f of await filesOf(shard)) {
    if (f.state === "gone" || !f.upto) continue;
    const docs = (await linesOfFile(await (await real.get(f.key))!.arrayBuffer())).slice(0, f.upto).map((l) => readLine(l).doc).filter((d) => !seen.has(d._id));
    for (const d of docs) seen.add(d._id);
    counted += f.upto - f.back;
    cold.push(...docs);
  }
  expect(cold.length).toBe(counted);
  return { hot: hot.length, cold: cold.length, hash: hashOf([...hot, ...cold]) };
};
/** Alarm turns until the mover has nothing left to do, without its pauses. */
const moved = (shard: string) =>
  expect.poll(async () => {
    await inside(shard, (i) => {
      i.cold.retry.until = i.cold.wait.until = 0;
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
    expect([file, more]).toEqual([{ id: 1, key: expect.stringContaining(`${coldPrefix(shard)}orders/`), state: "done", rows: 15, upto: 15, back: 0 }, []]);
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
    // Before the first of them, too.
    let died = 0;
    await inside(shard, (i, s) => {
      i.commitCold = () => {
        died++;
        void s.storage.sync().then(() => s.abort("test: the shard dies"));
        throw new Error("test: dead");
      };
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await runAlarm(shardStub(shard)).catch(() => undefined);
    await expect.poll(() => died, { timeout: 10_000 }).toBe(1);
    await expect.poll(() => filesOf(shard).catch(() => []), { timeout: 10_000 }).toMatchObject([{ state: "moving", rows: 50, upto: 0 }]);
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

  it("R2 has lost a file that is open: the rest of its rows leave by the next one, and the shard says why", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const shard = fresh();
    await seed(shard, { days: [40, 41], lines: 9 });
    await oneTurn(shard, { n: 0 });
    expect(await filesOf(shard)).toMatchObject([{ state: "moving", rows: 20, upto: 10 }]);
    const [file] = await filesOf(shard);
    await real.delete(file!.key);
    await moved(shard);
    await expect.poll(() => inside(shard, (i) => i.cold.lastError), { timeout: 10_000 }).toBe(`${file!.key}, with 10 old documents: R2 does not have it (see ember cold verify)`);
    expect(log).toHaveBeenCalled();
    expect(await filesOf(shard)).toMatchObject([{ ...file, state: "done" }, { state: "done", rows: 10, upto: 10 }]);
    expect((await call("query", shard, "all", {})).length).toBe(0);
  });

  it.each(others)("the same when it has %s", async (_what, body) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const shard = fresh();
    await seed(shard, { days: [40, 41], lines: 9 });
    await oneTurn(shard, { n: 0 });
    const [file] = await filesOf(shard);
    await real.put(file!.key, await gzipped(body));
    await moved(shard);
    expect(await filesOf(shard)).toMatchObject([{ ...file, state: "done" }, { state: "done", rows: 10, upto: 10 }]);
    expect((await call("query", shard, "all", {})).length).toBe(0);
  });
});

describe("they wait", () => {
  it("until the shard is in the catalog", async () => {
    const shard = fresh();
    await seed(shard, { days: [40], lines: 1 });
    const gated = (yes: boolean) => inside(shard, (i) => (Object.assign(i, { gatedOnCatalog: () => yes }), i.cold.changed(), i.armAlarm()));
    await gated(true);
    await runAlarm(shardStub(shard));
    await expect.poll(() => inside(shard, (i) => i.cold.wait.until), { timeout: 10_000 }).toBeGreaterThan(Date.now());
    expect(await filesOf(shard)).toEqual([]);
    await gated(false);
    await moved(shard);
    expect(await filesOf(shard)).toMatchObject([{ state: "done", upto: 2 }]);
  });

  /** Days until the mover is to start. */
  const starts = (shard: string) => inside(shard, (i) => (i.armAlarm(), i.cold.nextAt(Date.now()).map((at) => Math.round(((at - Date.now()) / DAY) * 10) / 10)));
  const waitsFor = (shard: string) => inside(shard, async (i) => (await i.status(shard)).oldRows?.waitsFor);

  it("while an import runs, for 7 days after its last call, and for one day after its end", async () => {
    const shard = fresh();
    await call("query", shard, "all", {});
    // Its orders come first, and have been old for long: they must not leave before their lines are there.
    const at = Date.now() - 40 * DAY;
    const docs = () => ({ _id: makeIdMicros("orders", at * 1000, Math.random), _creationTime: at, org: shard.slice(4), status: "closed", closedAt: at });
    const batch = (table: string, docs: unknown[]) => inside(shard, async (i) => expect(await i.importBatch(shard, { table, docs })).toMatchObject({ ok: true }));
    await inside(shard, async (i) => expect(await i.importBegin(shard, { tables: ["orders", "lines"] })).toMatchObject({ ok: true }));
    const order = docs();
    await batch("orders", [order]);
    expect(await starts(shard)).toEqual([7]);
    expect(await waitsFor(shard)).toBe("an import");
    later(6);
    await batch("lines", [{ _id: makeIdMicros("lines", at * 1000, Math.random), _creationTime: at, org: shard.slice(4), order: order._id, text: "x" }]);
    expect(await starts(shard)).toEqual([7]);
    await inside(shard, async (i) => expect(await i.importFinish(shard)).toMatchObject({ ok: true }));
    expect(await starts(shard)).toEqual([1]);
    await moved(shard);
    expect(await filesOf(shard)).toEqual([]);
    vi.restoreAllMocks();
    later(7.1);
    expect(await waitsFor(shard)).toBeUndefined();
    await moved(shard);
    expect(await filesOf(shard)).toMatchObject([{ state: "done", upto: 2 }]);
  });

  it("only for an import that wrote something, and also when a refused request came before", async () => {
    const shard = fresh();
    await seed(shard, { days: [31], lines: 0 });
    const at = Date.now() - 31 * DAY;
    const good = { _id: makeIdMicros("orders", at * 1000, Math.random), _creationTime: at, org: shard.slice(4), status: "closed", closedAt: at };
    const load = (number: number, doc: object) => inside(shard, (i) => i.importLoad(shard, { plan: "p", number, strict: true, tables: [{ table: "orders", docs: [doc] }] } as never));
    expect(await inside(shard, (i) => i.importBatch(shard, { table: "orders", docs: [{ ...good, status: 5 }], strict: true }))).toMatchObject({ ok: false });
    expect(await load(1, { ...good, status: 5 })).toMatchObject({ ok: false });
    expect(await starts(shard)).toEqual([2]);
    expect(await load(1, good)).toMatchObject({ ok: true, value: { state: "applied" } });
    await kill(shard);
    expect(await starts(shard)).toEqual([7]);
  });

  it("which its status says only while there is a row to leave", async () => {
    const shard = fresh();
    await seed(shard, { days: [1], lines: 0 });
    await inside(shard, (i) => Object.assign(i.cold, { waitsFor: "the shard's registration in the catalog" }));
    expect(await waitsFor(shard)).toBeUndefined();
    later(40);
    expect(await waitsFor(shard)).toBe("the shard's registration in the catalog");
  });

  it("but not for ever for an import that nobody ends", async () => {
    const shard = fresh();
    await seed(shard, { days: [40], lines: 1 });
    // One so large that the shard does not end it by itself (`settle`).
    await inside(shard, async (i, s) => {
      expect(await i.importBegin(shard, { tables: ["orders", "lines"] })).toMatchObject({ ok: true });
      s.storage.sql.exec("INSERT INTO _ember_meta (key, value) VALUES ('import_open', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify({ since: 1, last: 1, tooLarge: true }));
    });
    await kill(shard);
    later(7.1);
    await moved(shard);
    expect(await filesOf(shard)).toMatchObject([{ state: "done", upto: 2 }]);
  });

  type Any = Record<string, any>;
  const begins: Record<string, [why: string, begin: (i: Any, shard: string) => unknown, end: (i: Any, shard: string) => unknown]> = {
    import: ["an import", (i, shard) => i.importBegin(shard, { tables: ["orders", "lines"] }), (i) => (i.deleteMeta("cold_import"), i.cold.changed())],
    index: ["an index that is being built", (i) => (i.engine.cold.ready = () => false), (i) => delete i.engine.cold.ready],
    restore: ["a restore", (i) => (i.restoring = {}), (i) => (i.restoring = null)],
  };
  it.each(Object.entries(begins))("for what begins while R2 writes their file: %s", async (_, [why, begin, end]) => {
    const shard = fresh();
    await call("query", shard, "all", {});
    let arrived = () => {};
    let asked = 0;
    await bucket(shard, { put: async (...a) => (asked++, await new Promise<void>((go) => (arrived = go)), real.put(...a)) });
    await seed(shard, { days: [40], lines: 1 });
    await runAlarm(shardStub(shard));
    await expect.poll(() => asked, { timeout: 10_000 }).toBe(1);
    await inside(shard, async (i) => (await begin(i, shard), arrived()));
    await expect.poll(() => inside(shard, (i) => i.cold.running), { timeout: 10_000 }).toBe(false);
    expect(await waitsFor(shard)).toBe(why);
    expect(await inside(shard, (i) => i.cold.lastError)).toBeNull();
    expect((await call("query", shard, "all", {})).length).toBe(2);
    await inside(shard, (i) => end(i, shard) as never);
    await bucket(shard, {});
    await moved(shard);
    expect(await waitsFor(shard)).toBeUndefined();
    expect(await filesOf(shard)).toMatchObject([{ state: "gone" }, { state: "done", upto: 2 }]);
  });

  it("longer after each failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const shard = fresh();
    await call("query", shard, "all", {});
    let asked = 0;
    await bucket(shard, { put: async () => (asked++, Promise.reject(new Error("R2 failed (test)"))) });
    await seed(shard, { days: [40], lines: 1 });
    const pauses: number[] = [];
    for (let n = 1; n <= 3; n++) {
      if (n > 1) later(n);
      await runAlarm(shardStub(shard));
      await expect.poll(() => asked, { timeout: 10_000 }).toBe(n);
      await expect.poll(() => inside(shard, (i) => i.cold.running), { timeout: 10_000 }).toBe(false);
      pauses.push(await inside(shard, (i) => Math.min(...i.cold.nextAt(Date.now())) - Date.now()));
      vi.restoreAllMocks();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
    }
    // (5, 10 and 20 s, less up to a fifth.)
    pauses.forEach((ms, i) => expect([ms > 3500 * 2 ** i, ms <= 5000 * 2 ** i]).toEqual([true, true]));
  });

  it("30 days for a group that is too large, while the others leave", async () => {
    const shard = fresh();
    const rows = COLD_LIMITS.rows;
    COLD_LIMITS.rows = 4;
    try {
      await seed(shard, { days: [41], lines: 4 });
      await seed(shard, { days: [40], lines: 3 });
      await moved(shard);
      expect(await starts(shard)).toEqual([33]);
    } finally {
      COLD_LIMITS.rows = rows;
    }
    expect(await filesOf(shard)).toMatchObject([{ state: "done", upto: 4 }]);
    expect((await call("query", shard, "all", {})).length).toBe(5);
  });
});

it("a restore of a shard with .retain() asks for no files bucket until a row has left", async () => {
  const shard = fresh();
  await call("query", shard, "all", {});
  const mark = () => inside(shard, async (i) => {
    i.env = { ...i.env, EMBER_FILES: undefined };
    return (i as unknown as { blobs: { markRestore(nonce: string): Promise<void> } }).blobs.markRestore("n").then(() => "marked", (e: Error) => e.message);
  });
  expect(await mark()).toBe("marked");
  await bucket(shard, {});
  await seed(shard, { days: [40], lines: 1 });
  await moved(shard);
  expect(await mark()).toMatch(/files of old rows \(\.retain\(\)\), and this deployment has no files bucket/);
});

describe("operators", () => {
  const admin = async (method: "GET" | "POST", path: string, body?: object): Promise<any> => {
    const r = await worker.fetch(new Request(`http://ember/api/_ember/${path}`, { method, headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), { ...env, EMBER_ADMIN_TOKEN: "admin-secret" }, createExecutionContext());
    return { status: r.status, ...((await r.json()) as object) };
  };
  const ago = (days: number) => Date.now() - days * DAY;
  /** Two files: the orders of 50 and 45 days, then those of 40 and 35. One of 20 days stays. */
  const archived = async () => {
    const shard = fresh();
    const old = await seed(shard, { days: [50, 45], lines: 4 });
    await moved(shard);
    const orders = [...old, ...(await seed(shard, { days: [40, 35, 20], lines: 4 }))] as string[];
    await moved(shard);
    return { shard, orders, before: await everything(shard) };
  };

  it("see what the archive has, and when more leaves", async () => {
    const { shard } = await archived();
    const { status, value } = await admin("GET", `cold?shard=${shard}`);
    expect([status, value]).toEqual([200, {
      tables: [{ table: "orders", by: "closedAt", files: 2, documents: 20, bytes: expect.any(Number), from: expect.any(Number), to: expect.any(Number) }],
      held: { restored: 0, tooLarge: 0 }, deleting: { files: 0, bytes: 0 }, next: expect.any(Number), waitsFor: null, lastError: null,
    }]);
    expect([value.tables[0].from, value.tables[0].to, value.next].map((t: number) => Math.round((t - Date.now()) / DAY))).toEqual([-50, -35, 13]);
  });

  it("have each file read and compared, so many at a time", async () => {
    const { shard } = await archived();
    const verify = async (after = 0) => (await admin("GET", `cold/verify?shard=${shard}&after=${after}`)).value;
    const all = { files: 2, documents: 20, bytes: expect.any(Number), wrong: [], next: null };
    expect(await verify()).toEqual(all);
    COLD_MOVER.verifyFiles = 1;
    try {
      expect([await verify(), await verify(1)]).toEqual([{ ...all, files: 1, documents: 10, next: 1 }, { ...all, files: 1, documents: 10 }]);
      Object.assign(COLD_MOVER, { verifyFiles: was.verifyFiles, verifyBytes: 1 });
      expect(await verify()).toMatchObject({ files: 1, next: 1 });
    } finally {
      Object.assign(COLD_MOVER, { verifyFiles: was.verifyFiles, verifyBytes: was.verifyBytes });
    }
    const [a, b] = await filesOf(shard);
    const bytes = await (await real.get(a!.key))!.arrayBuffer();
    const problem = async () => (await verify()).wrong;
    await real.put(b!.key, bytes);
    expect(await problem()).toEqual([{ file: 2, key: b!.key, table: "orders", problem: "its documents are not those that left the shard" }]);
    await real.put(b!.key, bytes.slice(0, 40));
    expect(await problem()).toMatchObject([{ file: 2, problem: "it cannot be unpacked" }]);
    for (const [, body] of others) {
      await real.put(b!.key, await gzipped(body));
      expect(await problem()).toMatchObject([{ file: 2, problem: "its documents are not those that left the shard" }]);
    }
    await real.delete(b!.key);
    expect(await problem()).toMatchObject([{ file: 2, problem: "R2 does not have it" }]);
    // What the shard says of its lines is looked at too.
    await inside(shard, (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_cold_ids WHERE h = (SELECT min(h) FROM _ember_cold_ids WHERE file = 1)"));
    expect(await problem()).toMatchObject([{ file: 1, problem: "9 of its documents count, not 10" }, { file: 2 }]);
  });

  it("have a file that still moves compared as far as its rows have left", async () => {
    const shard = fresh();
    await seed(shard, { days: [40, 41], lines: 9 });
    await oneTurn(shard, { n: 0 });
    COLD_MOVER.on = false;
    try {
      expect(await filesOf(shard)).toMatchObject([{ state: "moving", rows: 20, upto: 10 }]);
      expect((await admin("GET", `cold/verify?shard=${shard}`)).value).toMatchObject({ files: 1, documents: 10, wrong: [] });
    } finally {
      COLD_MOVER.on = true;
    }
  });

  it("see what old rows wait for, and until when", async () => {
    const shard = fresh();
    await seed(shard, { days: [40], lines: 1 });
    await inside(shard, (i) => i.cold.holdForImport());
    const { value } = await admin("GET", `cold?shard=${shard}`);
    expect([value.tables, value.waitsFor, Math.round((value.next - Date.now()) / DAY)]).toEqual([[], "an import", 7]);
  });

  describe("what reads the whole shard", () => {
    const mark = async (shard: string) => (await admin("GET", `import/meta?shard=${shard}&blobs=1&cold=1`)).value.cold;
    const page = (shard: string, q: string) => admin("GET", `import/cold?shard=${shard}&${q}`);

    it("gets the old rows from their files, a few at a time, and none leaves meanwhile", async () => {
      const { shard, before, orders } = await archived();
      const cold = await mark(shard);
      expect(cold).toEqual({ mark: expect.any(String), files: 2, documents: 20 });
      COLD_MOVER.pageBytes = 1;
      const pages: any[] = [];
      try {
        for (let after: number | null = 0; after !== null; after = pages.at(-1).next) pages.push((await page(shard, `cold=${cold.mark}&after=${after}`)).value);
      } finally {
        COLD_MOVER.pageBytes = was.pageBytes;
      }
      expect(pages.map((p) => [p.docs.length, p.lost, p.next])).toEqual([[10, [], 1], [10, [], null]]);
      const all = (await page(shard, `cold=${cold.mark}`)).value;
      expect(all).toEqual({ docs: pages.flatMap((p) => p.docs), refs: [], lost: [], next: null });
      const hot = (await Promise.all(["orders", "lines"].map((t) => admin("GET", `import/export?shard=${shard}&table=${t}&blobs=1&cold=${cold.mark}`)))).flatMap((r) => r.value.docs);
      expect([hot.length, hashOf([...hot, ...all.docs.map((x: any) => x.doc)])]).toEqual([5, before.hash]);
      expect((await page(shard, `cold=${cold.mark}&hash=1`)).value).toEqual({ tables: ["orders", "lines"].map((table) => ({ table, ...hashOf(all.docs.filter((x: any) => x.table === table).map((x: any) => x.doc)) })), lost: [], next: null });
      // One that an import moved is compared by the time it came with.
      const [moved1] = all.docs;
      await inside(shard, (_i, s) => {
        s.storage.sql.exec("CREATE TABLE _import_moved (tbl TEXT NOT NULL, id TEXT NOT NULL, time REAL NOT NULL, at REAL NOT NULL, PRIMARY KEY (tbl, id)) STRICT, WITHOUT ROWID");
        s.storage.sql.exec("INSERT INTO _import_moved VALUES (?, ?, 5, ?)", moved1.table, moved1.doc._id, moved1.doc._creationTime);
      });
      const came = all.docs.filter((x: any) => x.table === moved1.table).map((x: any) => (x === moved1 ? { ...x.doc, _creationTime: 5 } : x.doc));
      expect((await page(shard, `cold=${cold.mark}&hash=1`)).value.tables).toContainEqual({ table: moved1.table, ...hashOf(came) });
      // Another order gets old: it waits for the reader, who asks again and again.
      await seed(shard, { days: [44], lines: 1 });
      const status = async () => (await admin("GET", `cold?shard=${shard}`)).value;
      expect(await status()).toMatchObject({ waitsFor: "an export" });
      expect(Math.min(...(await inside(shard, (i) => i.cold.nextAt(Date.now())))) - Date.now()).toBeGreaterThan(0.99 * COLD_MOVER.readerMs);
      const now = Date.now;
      const ahead = (ms: number) => vi.spyOn(Date, "now").mockImplementation(() => now.call(Date) + ms);
      // Whenever a page comes, the next one has as long.
      ahead(0.49 * COLD_MOVER.readerMs);
      expect(await mark(shard)).toEqual(cold);
      expect(Math.min(...(await inside(shard, (i) => i.cold.nextAt(Date.now())))) - Date.now()).toBeGreaterThan(0.99 * COLD_MOVER.readerMs);
      ahead(0.8 * COLD_MOVER.readerMs);
      expect(await mark(shard)).toEqual(cold);
      ahead(1.6 * COLD_MOVER.readerMs);
      await moved(shard);
      expect((await status()).tables).toMatchObject([{ documents: 20 }]);
      // Whoever comes too late begins again, in every endpoint, and does not get less.
      ahead(2.4 * COLD_MOVER.readerMs);
      await moved(shard);
      expect((await status()).tables).toMatchObject([{ documents: 22 }]);
      const late = await Promise.all([page(shard, `cold=${cold.mark}`), ...["export?table=orders", "hash?tables=orders", "meta?"].map((q) => admin("GET", `import/${q}&shard=${shard}&blobs=1&cold=${cold.mark}`))]);
      expect(late).toMatchObject(late.map(() => ({ status: 409, error: { code: "ArchiveChanged" } })));
      expect(await mark(shard)).toMatchObject({ documents: 22 });
      expect(orders.length).toBe(5);
    });

    it("stops a mover that is at work: the open file stays as it is", async () => {
      const shard = fresh();
      await seed(shard, { days: [40, 41], lines: 9 });
      const before = await everything(shard);
      await oneTurn(shard, { n: 0 });
      // It has just asked R2 for the open file.
      let cold: any;
      await bucket(shard, { get: async (k) => ((cold ??= await mark(shard)), real.get(k)) });
      await inside(shard, (i) => (i.cold.retry.until = i.cold.wait.until = 0));
      await runAlarm(shardStub(shard));
      await expect.poll(() => inside(shard, (i) => cold !== undefined && !i.cold.running), { timeout: 10_000 }).toBe(true);
      expect(await filesOf(shard)).toMatchObject([{ state: "moving", rows: 20, upto: 10 }]);
      expect(cold).toMatchObject({ files: 1, documents: 10 });
      const { docs } = (await page(shard, `cold=${cold.mark}`)).value;
      expect(hashOf([...((await call("query", shard, "all", {})) as any[]), ...docs.map((x: any) => x.doc)])).toEqual(before.hash);
    });

    it("hears of a row that comes back while its file is read, and of a file that R2 has lost", async () => {
      const { shard, orders } = await archived();
      const cold = await mark(shard);
      // (The restore reads R2 too.)
      let asked = false;
      await bucket(shard, { get: async (k) => {
        if (!asked) {
          asked = true;
          await admin("POST", "cold/restore", { shard, id: orders[0], holdMs: DAY });
        }
        return real.get(k);
      } });
      expect(await page(shard, `cold=${cold.mark}`)).toMatchObject({ status: 409, error: { code: "ArchiveChanged" } });
      const now = await mark(shard);
      expect(now).toMatchObject({ files: 2, documents: 15 });
      const [a, b] = await filesOf(shard);
      await real.delete(b!.key);
      const { value } = await page(shard, `cold=${now.mark}`);
      expect([value.docs.length, value.docs.some((x: any) => x.doc._id === orders[0]), value.lost, value.next]).toEqual([5, false, [{ file: 2, key: b!.key, table: "orders", documents: 10, problem: "R2 does not have it" }], null]);
      expect(a!.back).toBe(5);
    });

    it("has to say that it reads the archive, or it is refused", async () => {
      const { shard } = await archived();
      const asks = () => Promise.all(["meta?", "export?table=orders", "export?table=lines"].map((q) => admin("GET", `import/${q}&shard=${shard}&blobs=1`)));
      expect(await asks()).toMatchObject([1, 2, 3].map(() => ({ status: 409, error: { code: "ArchiveNotUnderstood", message: expect.stringContaining("update the CLI") } })));
      expect((await admin("GET", `import/export?shard=${shard}&table=_storage&blobs=1`)).status).toBe(200);
      expect((await page(shard, "after=0")).status).toBe(400);
      const none = fresh();
      await seed(none, { days: [1], lines: 1 });
      expect((await admin("GET", `import/meta?shard=${none}&blobs=1`)).value).not.toHaveProperty("cold");
      // One that has no old rows yet is held all the same.
      expect(await mark(none)).toMatchObject({ files: 0, documents: 0 });
    });
  });

  it("are refused by a shard that is stopped, or in a restore", async () => {
    const { shard, orders } = await archived();
    const restore = () => admin("POST", "cold/restore", { shard, id: orders[0], holdMs: 1 });
    await inside(shard, (i) => void (i.restoring = 1));
    expect(await restore()).toMatchObject({ status: 503, error: { code: "Unavailable", message: expect.stringContaining("a restore goes first") } });
    await inside(shard, (i) => void (i.restoring = null));
    await inside(shard, (i) => void (i.refused = { code: "MigrationRefused", message: "no" }));
    expect([await restore(), await admin("GET", `cold/verify?shard=${shard}`)]).toMatchObject([1, 2].map(() => ({ status: 409, error: { code: "MigrationRefused" } })));
    await inside(shard, (i) => void (i.refused = null));
    expect((await filesOf(shard)).map((f) => f.back)).toEqual([0, 0]);
  });

  it("get the group of a document back, which leaves again when its time is over", async () => {
    const { shard, orders, before } = await archived();
    const [file] = await filesOf(shard);
    const line = (await linesOfFile(await (await real.get(file!.key))!.arrayBuffer())).map((l) => readLine(l).doc).filter((d) => d.order === orders[1])[2]!;
    const { status, value } = await admin("POST", "cold/restore", { shard, id: line._id, holdMs: 7 * DAY });
    expect([status, value]).toEqual([200, { groups: 1, documents: 5, moved: 0, next: null }]);
    expect(await everything(shard)).toEqual({ ...before, hot: before.hot + 5, cold: before.cold - 5 });
    expect((await filesOf(shard)).map((f) => [f.state, f.back])).toEqual([["done", 5], ["done", 0]]);
    expect((await admin("GET", `cold?shard=${shard}`)).value).toMatchObject({ tables: [{ documents: 15 }], held: { restored: 1 } });
    // (It is the next one to leave. The one of 20 days does in 13.)
    expect(Math.round(((await admin("GET", `cold?shard=${shard}`)).value.next - Date.now()) / DAY)).toBe(10);
    expect((await admin("GET", `cold/verify?shard=${shard}`)).value).toMatchObject({ documents: 15, wrong: [] });
    // The file is to be written again without it, an hour after the last restore.
    expect(await inside(shard, (i) => Math.round((Math.min(...i.cold.nextAt(Date.now())) - Date.now()) / 60_000))).toBe(60);
    // Again: it is held for as long as is said now, and may be corrected until then.
    expect((await admin("POST", "cold/restore", { shard, id: line._id, holdMs: 7 * DAY })).value).toEqual({ groups: 0, documents: 0, moved: 0, next: null, held: orders[1] });
    for (const status of ["open", "closed"]) await call("mutation", shard, "correct", { id: orders[1], status });
    await moved(shard);
    expect((await filesOf(shard)).length).toBe(2);
    later(8);
    await moved(shard);
    expect((await everything(shard)).hash).toEqual(before.hash);
    // The file that it was in first was written again without it, so no line is in R2 that does not count, but in what waits to be deleted.
    expect((await filesOf(shard)).map((f) => [f.state, f.rows, f.upto, f.back])).toEqual([["done", 5, 5, 0], ["done", 10, 10, 0], ["done", 5, 5, 0], ["gone", 0, 0, 0]]);
    expect((await admin("GET", `cold/verify?shard=${shard}`)).value).toMatchObject({ documents: 20, wrong: [] });
  });

  const text = async (key: string) => (await linesOfFile(await (await real.get(key))!.arrayBuffer())).join("\n");

  it("erase a group for good: no file that is read has it, and R2 has the one of before for 30 days", async () => {
    const { shard, orders, before } = await archived();
    const [old] = await filesOf(shard);
    const line = readLine((await text(old!.key)).split("\n").find((l) => l.includes(orders[0]!) && l.startsWith('["lines"'))!).doc;
    expect(await admin("POST", "cold/erase", { shard, id: line._id })).toMatchObject({ status: 400, error: { code: "ValidationError", message: expect.stringContaining(`in the group of ${orders[0]}, which is erased as a whole`) } });
    expect(await admin("POST", "cold/erase", { shard, id: orders[0] })).toMatchObject({ status: 200, value: { groups: 1, documents: 5, next: null } });
    const [now, , gone] = await filesOf(shard);
    expect([now, gone]).toMatchObject([{ state: "done", rows: 5, upto: 5 }, { state: "gone", key: old!.key }]);
    expect([(await text(now!.key)).includes(orders[0]!), (await text(now!.key)).includes(orders[1]!), (await text(old!.key)).includes(orders[0]!)]).toEqual([false, true, true]);
    expect(await everything(shard)).toMatchObject({ hot: before.hot, cold: before.cold - 5 });
    expect((await admin("GET", `cold/verify?shard=${shard}`)).value).toMatchObject({ documents: 15, wrong: [] });
    expect((await admin("POST", "cold/erase", { shard, id: orders[0] })).value).toEqual({ groups: 0, documents: 0, next: null });
    later(31);
    await moved(shard);
    await expect.poll(async () => (await real.head(old!.key)) === null, { timeout: 10_000 }).toBe(true);
    expect((await filesOf(shard)).some((f) => f.key === now!.key && f.state === "done")).toBe(true);
  });

  it("erase what named a stored file, which goes then as after a delete", async () => {
    const shard = fresh();
    const [order] = await seed(shard, { days: [10], lines: 0 });
    const scan = await inside(shard, async (i) => ((await i.fileGenerateUpload(shard, {})) as { value: { storageId: string } }).value.storageId);
    const count = () => inside(shard, (i, s) => [Number(s.storage.sql.exec("SELECT refcount FROM _files WHERE id = ?", scan).one().refcount), typeof i.nextFilesAt] as const);
    await inside(shard, (_i, s) => void s.storage.sql.exec("UPDATE _files SET state = 'ready'"));
    await call("mutation", shard, "attach", { id: order, scan });
    later(40);
    await moved(shard);
    expect([await everything(shard), await count()]).toMatchObject([{ hot: 0, cold: 1 }, [1, "object"]]);
    await admin("POST", "cold/erase", { shard, id: order });
    // (When it is due.)
    expect(await count()).toEqual([0, "number"]);
  });

  it("erase a time, or all there is, one file for a request, and the rows of the shard stay", async () => {
    const { shard, before } = await archived();
    const { to } = (await admin("GET", `cold?shard=${shard}`)).value.tables[0];
    const erase = async (body: object) => (await admin("POST", "cold/erase", { shard, ...body })).value;
    const range = { table: "orders", from: ago(46), to };
    expect([await erase(range), await erase({ ...range, after: 1 })]).toEqual([{ groups: 1, documents: 5, next: 1 }, { groups: 1, documents: 5, next: null }]);
    expect(await everything(shard)).toMatchObject({ hot: before.hot, cold: before.cold - 10 });
    expect([await erase({ all: true }), await erase({ all: true, after: 1 })]).toEqual([{ groups: 1, documents: 5, next: 1 }, { groups: 1, documents: 5, next: null }]);
    expect(await everything(shard)).toMatchObject({ hot: before.hot, cold: 0 });
    expect((await admin("GET", `cold?shard=${shard}`)).value.tables).toEqual([]);
    for (const body of [{}, { all: false }, { all: true, id: "x" }, { all: true, table: "orders" }, { table: "orders" }, { table: "orders", from: 1 }]) expect(await admin("POST", "cold/erase", { shard, ...body }), JSON.stringify(body)).toMatchObject({ status: 400 });
  });

  it("erase from a file that still moves, whose other rows leave by the next one", async () => {
    const shard = fresh();
    const [order] = await seed(shard, { days: [41, 40], lines: 9 });
    const before = await everything(shard);
    await oneTurn(shard, { n: 0 });
    expect((await admin("POST", "cold/erase", { shard, id: order })).value).toMatchObject({ documents: 10 });
    await moved(shard);
    expect(await everything(shard)).toMatchObject({ hot: 0, cold: before.hot - 10 });
  });

  it("erase nothing when R2 fails, the shard dies, or the file is not as it was written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { shard, orders, before } = await archived();
    const erase = () => admin("POST", "cold/erase", { shard, id: orders[0] });
    await bucket(shard, { put: async () => Promise.reject(new Error("R2 failed (test)")) });
    expect((await erase()).status).toBe(500);
    // A restore begins while R2 writes the file.
    await bucket(shard, { put: async (...a) => (await inside(shard, (i) => void (i.restoring = 1)), real.put(...a)) });
    expect(await erase()).toMatchObject({ status: 503, error: { code: "Unavailable" } });
    await inside(shard, (i) => void (i.restoring = null));
    let put = 0;
    await bucket(shard, { put: async (...a) => (await real.put(...a), put++, never()) });
    const lost = erase().catch(() => "died");
    await expect.poll(() => put, { timeout: 10_000 }).toBe(1);
    await kill(shard);
    await lost;
    expect(await everything(shard)).toEqual(before);
    const [a, b] = await filesOf(shard);
    await real.put(a!.key, await (await real.get(b!.key))!.arrayBuffer());
    expect(await erase()).toMatchObject({ status: 200, value: { groups: 0, documents: 0, next: null, damaged: { file: 1, key: a!.key, table: "orders", problem: "its documents are not those that left the shard", documents: 10 } } });
    expect((await filesOf(shard)).slice(0, 2)).toEqual([a, b]);
    // Nor when no group is of that time: no file is written for it.
    let puts = 0;
    await bucket(shard, { put: async (...x) => (puts++, real.put(...x)) });
    expect([(await admin("POST", "cold/erase", { shard, table: "orders", from: ago(39), to: ago(36) })).value, puts]).toEqual([{ groups: 0, documents: 0, next: null }, 0]);
  });

  it("erase all there is, also what is in a file that R2 has lost", async () => {
    const shard = fresh();
    const old = await seed(shard, { days: [10, 9], lines: 1 });
    const scan = await inside(shard, async (i) => ((await i.fileGenerateUpload(shard, {})) as { value: { storageId: string } }).value.storageId);
    await inside(shard, (_i, s) => void s.storage.sql.exec("UPDATE _files SET state = 'ready'"));
    for (const id of old) await call("mutation", shard, "attach", { id, scan });
    later(40);
    await moved(shard);
    await seed(shard, { days: [40], lines: 1 });
    await moved(shard);
    const [lost, whole] = await filesOf(shard);
    await real.delete(lost!.key);
    const epoch = () => inside(shard, (_i, s) => s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'epoch'").toArray()[0]?.v);
    const erase = async (after: number, o: object = { all: true }) => (await admin("POST", "cold/erase", { shard, ...o, after })).value;
    const damaged = { file: 1, key: lost!.key, table: "orders", problem: "R2 does not have it", documents: 4 };
    // What names less than all is not guessed.
    expect(await erase(0, { table: "orders", from: 0, to: Date.now() })).toEqual({ groups: 0, documents: 0, next: 1, damaged });
    expect(await filesOf(shard)).toEqual([lost, whole]);
    // A time out is no loss.
    await bucket(shard, { get: async () => Promise.reject(new Error("R2 failed (test)")) });
    expect((await admin("POST", "cold/erase", { shard, all: true })).status).toBe(500);
    await bucket(shard, {});
    expect(await filesOf(shard)).toEqual([lost, whole]);
    const was = await epoch();
    expect(await erase(0)).toEqual({ groups: 0, documents: 0, next: 1, damaged });
    // (A client that has read one cannot be told which it was.)
    expect(await epoch()).not.toBe(was);
    expect(await inside(shard, (_i, s) => ["_ember_cold_ids", "_ember_cold_refs"].map((x) => s.storage.sql.exec(`SELECT count(*) AS n FROM ${x} WHERE file = 1`).one().n))).toEqual([0, 0]);
    expect(await inside(shard, (_i, s) => s.storage.sql.exec("SELECT refcount FROM _files").one().refcount)).toBe(0);
    expect(await erase(1)).toEqual({ groups: 1, documents: 2, next: null });
    expect((await admin("GET", `cold?shard=${shard}`)).value).toMatchObject({ tables: [], deleting: { files: 2 } });
    // The objects stay as long as a restore may bring the rows back, however old these are.
    const there = async () => (await real.head(whole!.key)) !== null;
    vi.restoreAllMocks();
    later(40 + 29);
    await moved(shard);
    expect(await there()).toBe(true);
    vi.restoreAllMocks();
    later(40 + 31);
    await moved(shard);
    await expect.poll(there, { timeout: 10_000 }).toBe(false);
  });

  it.each(others)("erase all there is, also when a file has %s", async (_what, body) => {
    const { shard } = await archived();
    const [bad] = await filesOf(shard);
    await real.put(bad!.key, await gzipped(body));
    const erase = async (after: number) => (await admin("POST", "cold/erase", { shard, all: true, after })).value;
    expect(await erase(0)).toMatchObject({ next: 1, damaged: { file: 1, problem: "its documents are not those that left the shard", documents: 10 } });
    expect(await erase(1)).toEqual({ groups: 2, documents: 10, next: null });
    expect((await admin("GET", `cold?shard=${shard}`)).value).toMatchObject({ tables: [], lastError: null });
  });

  it("do not have a file called wrong that is written again while it is read", async () => {
    const { shard, orders } = await archived();
    const [a] = await filesOf(shard);
    let go = () => {};
    const gate = new Promise<void>((done) => (go = done));
    let asked = 0;
    await bucket(shard, { get: async (k) => {
      if (asked++) return real.get(k);
      const body = await (await real.get(k))!.arrayBuffer();
      await gate;
      return { arrayBuffer: async () => body };
    } });
    const read = admin("GET", `cold/verify?shard=${shard}`);
    await expect.poll(() => asked, { timeout: 10_000 }).toBe(1);
    expect((await admin("POST", "cold/erase", { shard, id: orders[0] })).value).toMatchObject({ documents: 5 });
    expect((await filesOf(shard))[0]!.key).not.toBe(a!.key);
    go();
    expect((await read).value).toMatchObject({ files: 2, documents: 15, wrong: [] });
  });

  describe("find the lines that count no more gone an hour after a restore", () => {
    /** One group of each of two files is back. */
    const halves = async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const a = await archived();
      for (const id of [a.orders[1], a.orders[3]]) await admin("POST", "cold/restore", { shard: a.shard, id, holdMs: 90 * DAY });
      expect((await filesOf(a.shard)).map((f) => [f.rows, f.back])).toEqual([[10, 5], [10, 5]]);
      return a;
    };
    const rows = async (shard: string) => (await filesOf(shard)).filter((f) => f.state === "done").map((f) => [f.id, f.rows, f.back]);
    const nextIn = (shard: string) => inside(shard, (i) => Math.round((Math.min(...i.cold.nextAt(Date.now())) - Date.now()) / 3_600_000));

    it("but in a file that R2 has not kept, which holds back no other", async () => {
      const { shard } = await halves();
      const [lost] = await filesOf(shard);
      const body = await (await real.get(lost!.key))!.arrayBuffer();
      await real.delete(lost!.key);
      later(0.1);
      await runAlarm(shardStub(shard));
      await expect.poll(() => rows(shard), { timeout: 10_000 }).toEqual([[1, 10, 5], [2, 5, 0]]);
      await expect.poll(() => inside(shard, (i) => i.cold.running), { timeout: 10_000 }).toBe(false);
      expect(await inside(shard, (i) => [i.cold.lastError, i.cold.retry.until])).toEqual([expect.stringContaining(`${lost!.key}, with 5 old documents: R2 does not have it`), 0]);
      // It is looked at once a day, also when there is something else to do.
      expect(await nextIn(shard)).toBe(24);
      let gets = 0;
      await bucket(shard, { get: (k) => ((gets += k === lost!.key ? 1 : 0), real.get(k)) });
      await seed(shard, { days: [40], lines: 1 });
      await moved(shard);
      expect([(await rows(shard)).length, gets]).toEqual([3, 0]);
      await real.put(lost!.key, body);
      vi.restoreAllMocks();
      later(1.2);
      await moved(shard);
      await expect.poll(async () => (await rows(shard))[0], { timeout: 10_000 }).toEqual([1, 5, 0]);
      await expect.poll(() => inside(shard, (i) => i.cold.lastError), { timeout: 10_000 }).toBeNull();
    });

    it.each(others)("also when one has %s, which nothing speaks of once it is erased", async (_what, body) => {
      const { shard } = await halves();
      const [bad] = await filesOf(shard);
      await real.put(bad!.key, await gzipped(body));
      later(0.1);
      await runAlarm(shardStub(shard));
      await expect.poll(() => rows(shard), { timeout: 10_000 }).toEqual([[1, 10, 5], [2, 5, 0]]);
      const lastError = async () => (await admin("GET", `cold?shard=${shard}`)).value.lastError;
      await expect.poll(lastError, { timeout: 10_000 }).toContain("its documents are not those that left the shard");
      await admin("POST", "cold/erase", { shard, all: true });
      expect([await lastError(), await rows(shard)]).toEqual([null, [[2, 5, 0]]]);
    });

    it("not while an import runs", async () => {
      const { shard } = await halves();
      await inside(shard, (i) => (i.cold.holdForImport(), i.cold.changed()));
      later(1);
      await moved(shard);
      expect([await rows(shard), await nextIn(shard)]).toEqual([[[1, 10, 5], [2, 10, 5]], 6 * 24]);
    });

    it("after an operator's command that comes in between", async () => {
      const { shard, orders } = await halves();
      let go = () => {};
      const gate = new Promise<void>((done) => (go = done));
      let asked = 0;
      await bucket(shard, { put: async (...a) => (asked++, await gate, real.put(...a)) });
      later(0.1);
      await runAlarm(shardStub(shard));
      await expect.poll(() => asked, { timeout: 10_000 }).toBe(1);
      const answer = admin("POST", "cold/erase", { shard, id: orders[0] });
      await expect.poll(() => inside(shard, (i) => i.cold.commands), { timeout: 10_000 }).toBe(1);
      go();
      expect((await answer).value).toMatchObject({ documents: 5 });
      expect(await rows(shard)).toEqual([[2, 10, 5]]);
      await moved(shard);
      await expect.poll(() => rows(shard), { timeout: 10_000 }).toEqual([[2, 5, 0]]);
      expect((await admin("GET", `cold/verify?shard=${shard}`)).value).toMatchObject({ documents: 5, wrong: [] });
    });
  });

  it("hold a group that has not left yet", async () => {
    const shard = fresh();
    const [order] = await seed(shard, { days: [31], lines: 1 });
    await inside(shard, (i) => void (i.restoring = 1));
    expect(await admin("POST", "cold/restore", { shard, id: order, holdMs: DAY })).toMatchObject({ status: 503, error: { code: "Unavailable" } });
    await inside(shard, (i) => void (i.restoring = null));
    await expect(call("mutation", shard, "correct", { id: order, status: "open" })).rejects.toMatchObject({ code: "RetainedRowImmutable" });
    expect((await admin("POST", "cold/restore", { shard, id: order, holdMs: DAY })).value).toMatchObject({ documents: 0, held: order });
    await call("mutation", shard, "correct", { id: order, status: "open" });
  });

  it("get a time back, one file for a request", async () => {
    const { shard, before } = await archived();
    // (Until the one of 35 days: the end is not in it.)
    const { to } = (await admin("GET", `cold?shard=${shard}`)).value.tables[0];
    const range = { shard, table: "orders", from: ago(46), to, holdMs: 7 * DAY };
    const first = (await admin("POST", "cold/restore", range)).value;
    expect(first).toEqual({ groups: 1, documents: 5, moved: 0, next: 1 });
    expect((await admin("POST", "cold/restore", { ...range, after: first.next })).value).toEqual({ groups: 1, documents: 5, moved: 0, next: null });
    expect(await everything(shard)).toEqual({ ...before, hot: before.hot + 10, cold: before.cold - 10 });
    // All of a file: nothing is read from it any more, and R2 loses it later.
    await admin("POST", "cold/restore", { ...range, from: 0, to: ago(47) });
    expect((await filesOf(shard)).map((f) => [f.state, f.back])).toEqual([["gone", 10], ["done", 5]]);
    expect((await everything(shard)).hash).toEqual(before.hash);
    expect((await admin("GET", `cold?shard=${shard}`)).value).toMatchObject({ tables: [{ files: 1, documents: 5 }], held: { restored: 3 }, deleting: { files: 1 } });
  });

  it("say which rows", async () => {
    const shard = fresh();
    for (const body of [{ holdMs: 1 }, { table: "orders", holdMs: 1 }, { table: "orders", from: 1, holdMs: 1 }, { table: "orders", from: 2, to: 1, holdMs: 1 }, { id: "x", table: "orders", from: 1, to: 2, holdMs: 1 }, { id: "x" }, { id: "x", holdMs: -1 }])
      expect(await admin("POST", "cold/restore", { shard, ...body }), JSON.stringify(body)).toMatchObject({ status: 400 });
    expect(await admin("GET", "cold?shard=nothing here")).toMatchObject({ status: 400 });
    expect(await admin("POST", `cold?shard=${shard}`, {})).toMatchObject({ status: 405 });
  });

  it("are told when R2 has lost what they ask for, and the shard stays as it was", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { shard, orders } = await archived();
    const [file] = await filesOf(shard);
    await real.delete(file!.key);
    expect(await admin("POST", "cold/restore", { shard, id: orders[0], holdMs: 1 })).toMatchObject({ status: 500, error: { code: "StorageError", message: `${file!.key}, with 10 old documents: R2 does not have it (see ember cold verify)` } });
    expect((await filesOf(shard)).map((f) => f.back)).toEqual([0, 0]);
    // Who moves rows is not held up by it.
    expect(await inside(shard, (i) => i.cold.running)).toBe(false);
  });

  it("go before a move that is at work, which ends after them", async () => {
    const { shard, orders, before } = await archived();
    let go = () => {};
    const gate = new Promise<void>((done) => (go = done));
    let asked = 0;
    await bucket(shard, { put: async (...a) => (asked++, await gate, real.put(...a)) });
    await seed(shard, { days: [60, 61], lines: 4 });
    const all = await everything(shard);
    await runAlarm(shardStub(shard));
    await expect.poll(() => asked, { timeout: 10_000 }).toBe(1);
    const answer = admin("POST", "cold/restore", { shard, id: orders[0], holdMs: 7 * DAY });
    await expect.poll(() => inside(shard, (i) => i.cold.commands), { timeout: 10_000 }).toBe(1);
    go();
    expect((await answer).value).toMatchObject({ documents: 5 });
    await moved(shard);
    expect(await everything(shard)).toEqual({ ...all, hot: before.hot + 5, cold: before.cold - 5 + 10 });
    // The file that was being written took no row.
    expect((await filesOf(shard)).map((f) => [f.state, f.upto, f.back])).toEqual([["done", 10, 5], ["done", 10, 0], ["gone", 0, 0], ["done", 10, 0]]);
  });
});

describe("after a restore to a point in time, or when an operator accepted a half-saved transaction", () => {
  it.each([["blob_restored:x", (at: number) => JSON.stringify({ at })], ["cold_accepted", String]] as const)("files that the shard does not know of are deleted 30 days later, once, and no other: %s", async (key, value) => {
    const shard = fresh();
    await seed(shard, { days: [40], lines: 1 });
    await moved(shard);
    const [mine] = await filesOf(shard);
    // (Before the shard's own, and after it.)
    const nobodys = ["0", "g"].map((x) => `${coldPrefix(shard)}orders/${x}${crypto.randomUUID()}.ndjson.gz`);
    const others = `${coldPrefix(`${shard}x`)}orders/x.ndjson.gz`;
    for (const key of [...nobodys, others]) await real.put(key, "x");
    const restored = (at: number) => inside(shard, (_i, s) => void s.storage.sql.exec("INSERT OR REPLACE INTO _ember_rt_meta (k, v) VALUES (?, ?)", key, value(at)));
    const there = async () => (await Promise.all([...nobodys, others, mine!.key].map((k) => real.head(k)))).map((x) => x !== null);
    await restored(Date.now());
    await kill(shard);
    later(29);
    await moved(shard);
    expect(await there()).toEqual([true, true, true, true]);
    vi.restoreAllMocks();
    later(31);
    // One object for each page of the list.
    await bucket(shard, { list: (o) => real.list({ ...o, limit: 1 }) });
    await moved(shard);
    await expect.poll(there, { timeout: 10_000 }).toEqual([false, false, true, true]);
    await expect.poll(() => inside(shard, (i) => i.cold.nextAt(Date.now())), { timeout: 10_000 }).toEqual([]);
    let lists = 0;
    await bucket(shard, { list: async (o) => (lists++, real.list(o)) });
    await inside(shard, (i) => i.cold.changed());
    await moved(shard);
    expect(lists).toBe(0);
  });
});

it("what cannot be deleted in R2 keeps no row in the shard, and is tried again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const shard = fresh();
  await seed(shard, { days: [40], lines: 1 });
  await inside(shard, (_i, s) => void s.storage.sql.exec("INSERT INTO _ember_rt_meta (k, v) VALUES ('blob_restored:x', ?)", JSON.stringify({ at: Date.now() - 31 * DAY })));
  let lists = 0;
  await bucket(shard, { list: async () => (lists++, Promise.reject(new Error("R2 failed (test)"))) });
  await moved(shard);
  expect(await filesOf(shard)).toMatchObject([{ state: "done", upto: 2 }]);
  expect(await inside(shard, (i) => [i.cold.lastError, i.cold.retry.until, Math.min(...i.cold.nextAt(Date.now())) > Date.now()])).toEqual(["R2 failed (test)", 0, true]);
  await seed(shard, { days: [40], lines: 1 });
  await moved(shard);
  expect([(await filesOf(shard)).length, lists]).toEqual([2, 1]);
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
