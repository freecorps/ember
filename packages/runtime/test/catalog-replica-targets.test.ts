// Replica targets in the bucketed catalog, slice 4a1 (#218, docs/design/catalog.md §8): a shard of a kind that
// receives `.replicated()` tables becomes a broadcast target of `global:main` and gets its initial snapshot when it
// registers straight in its bucket, as when slice 2's dual write (or today's `global` layout) registered it there. The
// announcement (`global:main.registerShard`, until slice 5b's `announceTarget`) runs after the bucket's ack, in the
// background, never on the gate's path. Under the test flag (the `catalog` project), with this file's own schema.
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defineSchema, defineShard, defineTable, mutation, query, v, type DirLayoutRecord, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import { BROADCAST_TARGETS } from "../src/replicated.ts";
import { createEmberWorker, Shard, type EmberConfig } from "../src/index.ts";
import { runAlarm } from "./alarms.ts";
import { appWithoutScreens } from "./components-app.ts";
import { sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const N = 16;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-targets" };
const SECRET = `buckets:${N}:${REC.incarnation}`;

const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
const schema = defineSchema({
  shards: { team: defineShard({ key: v.string() }) },
  tables: {
    // Written in global:main, copied to every `team` shard.
    rates: defineTable({ base: v.string(), rate: v.number() }).index("by_base", ["base"]).replicated(),
    notes: defineTable({ body: v.string() }),
  },
});
type Db = { insert(table: string, doc: Record<string, unknown>): unknown; query(table: string): { collect(): unknown[] } };
const targetsConfig: EmberConfig = {
  ...base,
  // The base app's screen names its own functions, which this config does not have.
  app: appWithoutScreens,
  schema,
  functions: {
    t: {
      putRate: mutation({ args: { base: v.string() }, handler: (ctx: MutationCtx, a: { base: string }) => (ctx.db as unknown as Db).insert("rates", { base: a.base, rate: 1 }) }),
      note: mutation({ args: { body: v.string() }, handler: (ctx: MutationCtx, a: { body: string }) => (ctx.db as unknown as Db).insert("notes", { body: a.body }) }),
      rates: query({ handler: (ctx: QueryCtx) => (ctx.db as unknown as Db).query("rates").collect().length }),
    },
  },
};

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const meta = (name: string, k: string) => runInDurableObject(byName(name), (_i: Shard, s) => s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = ?", k).toArray()[0]?.v ?? null);
let worker: ReturnType<typeof createEmberWorker>;
async function call(path: "query" | "mutation", fn: string, args: unknown, shard?: string): Promise<unknown> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`http://ember/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn, args, shard: shard ?? "global:main" }) }), env as never, ctx);
  await waitOnExecutionContext(ctx);
  const out = (await res.json()) as { ok: boolean; value?: unknown };
  expect(out, `${fn} on ${shard ?? "global:main"}: ${JSON.stringify(out)}`).toMatchObject({ ok: true });
  return out.value;
}
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  for (let n = 0; n < 300; n++) {
    const v = await read();
    if (ok(v)) return v;
    await sleep(10);
  }
  throw new Error(`${what} never happened`);
}

beforeAll(async () => {
  worker = createEmberWorker(targetsConfig); // shards constructed from here on run this config
  // global:main and the root may already run in this isolate with another file's config: start them again.
  for (const name of ["global:main", "_dir:root"]) {
    await evictDurableObject(byName(name)).catch((e: unknown) => {
      if (!/not currently running/.test(String(e))) throw e; // not started yet: it will run this config
    });
  }
  expect(await byName("_dir:root").adopt({ record: REC })).toMatchObject({ ok: true, record: REC });
  dirTest.layout = SECRET;
});
afterAll(() => {
  delete dirTest.layout;
  setEmberConfig(config);
});

describe("a receiving kind's direct bucket registration (catalog §8)", () => {
  it("creates the shard's broadcast target in global:main and delivers the initial snapshot", async () => {
    await call("mutation", "t:putRate", { base: "EUR" });
    const shard = `team:${crypto.randomUUID().slice(0, 8)}`;
    // The first write registers straight in the bucket (no forward): the target is announced after the ack.
    await call("mutation", "t:note", { body: "first" }, shard);
    expect(await meta(shard, "dir_registered")).not.toBeNull();
    await until(() => meta(shard, "bcast_announced"), (v) => v === "1", "the announcement");
    expect(await meta(shard, "bcast_pending")).toBeNull();
    const targets = await runInDurableObject(byName("global:main"), (_i: Shard, s) => s.storage.sql.exec(`SELECT target FROM ${BROADCAST_TARGETS} WHERE target = ?`, shard).toArray());
    expect(targets).toHaveLength(1);
    // The snapshot reaches the shard's replica table.
    await until(() => call("query", "t:rates", {}, shard), (n) => n === 1, "the initial snapshot");
  });
  it("a failed announcement on an idle shard arms the hourly tick, which retries it (CodeRabbit r4839030007)", async () => {
    const gm = byName("global:main");
    const shadow = (on: boolean) =>
      runInDurableObject(gm, (i: Shard) => {
        // Shadowed on its instance, every RPC to `registerShard` throws, as for an unreachable global:main.
        if (on) Object.defineProperty(i, "registerShard", { value: undefined, configurable: true });
        else delete (i as unknown as { registerShard?: unknown }).registerShard;
      });
    const shard = `team:${crypto.randomUUID().slice(0, 8)}`;
    await shadow(true);
    try {
      await call("mutation", "t:note", { body: "first" }, shard);
      expect(await meta(shard, "dir_registered")).not.toBeNull();
      await sleep(50); // the announcement after the ack, in the background, fails
      expect(await meta(shard, "bcast_pending")).toBe("announce");
      // The shard goes idle: its hourly tick stood down (no `next_maint`, no alarm). A restart then retries the
      // announcement, which fails again; with nothing else to run, only the failure can schedule the next retry.
      await runInDurableObject(byName(shard), async (_i: Shard, s) => {
        s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'next_maint'");
        await s.storage.deleteAlarm();
      });
      await evictDurableObject(byName(shard));
      expect(await call("query", "t:rates", {}, shard)).toBe(0); // a read: boots the shard, commits nothing
      await until(() => meta(shard, "next_maint"), (v) => v !== null, "the retry's tick");
      expect(await runInDurableObject(byName(shard), (_i: Shard, s) => s.storage.getAlarm())).not.toBeNull();
      expect(await meta(shard, "bcast_pending")).toBe("announce");
    } finally {
      await shadow(false);
    }
    // global:main is back: the tick (brought forward) announces the shard, which then gets its snapshot.
    await runInDurableObject(byName(shard), (_i: Shard, s) => void s.storage.sql.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'next_maint'", String(Date.now() - 1)));
    expect(await runAlarm(byName(shard))).toBe(true);
    await until(() => meta(shard, "bcast_announced"), (v) => v === "1", "the announcement");
    expect(await meta(shard, "bcast_pending")).toBeNull();
    await until(() => call("query", "t:rates", {}, shard), (n) => (n as number) >= 1, "the initial snapshot");
  });
});

it("a parked target that does not answer holds neither global:main's alarm nor the other targets (#854)", async () => {
  const gm = byName("global:main");
  const [well, parked] = ["well", "parked"].map((k) => `team:${k}-${crypto.randomUUID().slice(0, 8)}`) as [string, string];
  const rates = (shard: string) => call("query", "t:rates", {}, shard) as Promise<number>;
  await call("mutation", "t:putRate", { base: "one" });
  const n = await rates("global:main");
  for (const shard of [well, parked]) {
    await call("mutation", "t:note", { body: "first" }, shard);
    await until(() => rates(shard), (x) => x === n, "the first copy");
  }
  const mutation = Shard.prototype.mutation;
  let silent = true;
  let asked = 0;
  const spy = vi.spyOn(Shard.prototype, "mutation").mockImplementation(async function (this: Shard, ...a: Parameters<Shard["mutation"]>) {
    if (a[0] === parked) for (asked++; silent; ) await sleep(10);
    return mutation.apply(this, a);
  } as Shard["mutation"]);
  try {
    await runInDurableObject(gm, (_i: Shard, s) => void s.storage.sql.exec(`UPDATE ${BROADCAST_TARGETS} SET dead = 1, snapshot = 1, attempts = 10, next_at = 0 WHERE target = ?`, parked));
    for (const base of ["two", "three"]) {
      await call("mutation", "t:putRate", { base });
      expect(await runAlarm(gm)).toBe(true);
    }
    await until(() => rates(well), (x) => x === n + 2, "the rows of the others");
    expect(asked).toBe(1);
    // Its answer is still counted, and what was written meanwhile follows with nothing else to wake global:main.
    silent = false;
    await until(() => rates(parked), (x) => x === n + 2, "the rows of the parked one");
  } finally {
    silent = false;
    spy.mockRestore();
  }
});
