// The publisher wired into `global:main` (#220 slice 1, docs/design/replicated-snapshots.md §4, §15), under the
// replicated tables' test flag (the `replicas` project of vitest.config.ts) with Miniflare's R2 as `EMBER_REPLICAS`:
// a write is published by the alarm and the push drain does not run (the pull layout has no push, D-r1); C1 (0 RPCs to
// targets, rows written per write independent of their number), C3 (a deploy that changes the replicated set costs
// `global:main` the same at 5 and 500 targets), the cap's `LimitExceeded` through the commit queue, and the admin
// status. Without the flag the same bindings stay inert: replicated-publish-inert.test.ts.
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineSchema, defineShard, defineTable, mutation, query, unsafeRef, v, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { HEAD_KEY, REPLICAS_TEST_FLAG, decodeObject, replicasTest, type Head } from "../src/replicated-publish.ts";
import { ADMIN_API_LEVEL, createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { appWithoutScreens } from "./components-app.ts";
import { config } from "./worker.ts";
import { connect, hello, is, SOON } from "./helpers.ts";

const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
const tablesV1 = {
  // Written in global:main, copied to every `team` shard (and every other kind).
  rates: defineTable({ base: v.string(), rate: v.number() }).index("by_base", ["base"]).replicated(),
  notes: defineTable({ body: v.string() }),
};
type Db = { insert(table: string, doc: Record<string, unknown>): unknown };
const functions = {
  t: {
    putRate: mutation({ args: { base: v.string() }, handler: (ctx: MutationCtx, a: { base: string }) => (ctx.db as unknown as Db).insert("rates", { base: a.base, rate: 1 }) }),
    // An Auth command (#235) and a rate, in one mutation.
    command: mutation({
      args: { base: v.string() },
      handler: (ctx: MutationCtx, a: { base: string }) => {
        ctx.authCommands.user.update([{ field: "id", value: "u1" }], { name: a.base });
        (ctx.db as unknown as Db).insert("rates", { base: a.base, rate: 1 });
      },
    }),
    laterCommand: mutation({
      args: { base: v.string() },
      handler: (ctx: MutationCtx, a: { base: string }) => {
        ctx.scheduler.runAfter(0, unsafeRef<"mutation">("t:note"), { body: "due together" });
        ctx.scheduler.runAfter(0, unsafeRef<"mutation">("t:command"), { base: a.base });
      },
    }),
    note: mutation({ args: { body: v.string() }, handler: (ctx: MutationCtx, a: { body: string }) => (ctx.db as unknown as Db).insert("notes", { body: a.body }) }),
    // Scheduled jobs due together run as one job batch (runMutationJobs).
    later: mutation({
      args: { bases: v.array(v.string()) },
      handler: (ctx: MutationCtx, a: { bases: string[] }) => {
        for (const base of a.bases) ctx.scheduler.runAfter(0, unsafeRef<"mutation">("t:putRate"), { base });
      },
    }),
  },
};
const configOf = (tables: Record<string, ReturnType<typeof defineTable>>): EmberConfig => ({
  ...base,
  app: appWithoutScreens,
  schema: defineSchema({ shards: { team: defineShard({ key: v.string() }) }, tables }),
  functions,
});
const v1 = configOf(tablesV1);
// A deploy that changes the replicated set: a second replicated table.
const v2 = configOf({ ...tablesV1, tiers: defineTable({ name: v.string() }).replicated() });

/**
 * The source under test: a new object per test, named `global:main` by its first call (a Shard takes its name from
 * the calls it receives), so each test starts from empty storage without wiping a running object.
 */
let source: DurableObjectStub<Shard>;
const gm = () => source;
const named = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
let worker: ReturnType<typeof createEmberWorker>;
const R2 = () => env.EMBER_REPLICAS;

async function call(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const { json, ...rest } = init;
  const res = await worker.fetch(
    new Request(`http://ember${path}`, { ...rest, ...(json !== undefined ? { method: "POST", body: JSON.stringify(json) } : {}), headers: { "content-type": "application/json", authorization: "Bearer admin-secret" } }),
    env as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}
async function write(fn: string, args: unknown): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }> {
  return (await gm().mutation("global:main", fn, args, null)) as { ok: boolean; value?: unknown; error?: { code: string } };
}
async function head(): Promise<Head> {
  const o = await R2().get(HEAD_KEY);
  expect(o).not.toBeNull();
  return JSON.parse(await o!.text()) as Head;
}
const counters = () => runInDurableObject(gm(), (i: Shard) => {
  // What is billed: the transaction guard's rows (turn-guard.ts) too.
  const { guardRows: g, ...d } = (i as unknown as { driver: { rowsRead: number; rowsWritten: number; guardRows: { rowsRead: number; rowsWritten: number } } }).driver;
  return { read: d.rowsRead + g.rowsRead, written: d.rowsWritten + g.rowsWritten };
});
/**
 * Waits until the publisher has published everything (the log is collected only up to a published head) and is idle
 * with nothing due within a second. Miniflare fires the alarms itself, so the tests wait rather than run them.
 */
async function settled(): Promise<void> {
  // Bounded by a count of polls (no wall-clock threshold); a failure says what it last saw.
  let last: { publisher: boolean; running: boolean; nextAt: number | null; log: number } | null = null;
  for (let n = 0; n < 600; n++) {
    last = await runInDurableObject(gm(), (i: Shard, s) => {
      const p = (i as unknown as { publisherMemo?: { running: unknown; nextAt(): number | null } | null }).publisherMemo;
      // No log table yet (no replicated write since the object's storage was created): nothing to publish.
      const hasLog = s.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '_ember_bcast_log'").one().n === 1;
      const log = hasLog ? Number(s.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_bcast_log").one().n) : 0;
      return { publisher: !!p, running: p?.running != null, nextAt: p?.nextAt() ?? null, log };
    });
    if (last.publisher && !last.running && (last.nextAt === null || last.nextAt > Date.now() + 1_000) && last.log === 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`the publisher never settled after 600 polls: ${JSON.stringify({ ...last, now: Date.now() })}`);
}
const sql = (q: string, ...p: SqlStorageValue[]) => runInDurableObject(gm(), (_i: Shard, s) => s.storage.sql.exec(q, ...p).toArray());

/** A fresh `global:main` (a new object) and an empty bucket, running `cfg`. */
async function fresh(cfg: EmberConfig): Promise<void> {
  worker = createEmberWorker(cfg);
  // The previous test's object stops (alarm and memory): a publisher left running would write the shared bucket's head.
  if (source) {
    await runInDurableObject(source, (_i: Shard, s) => s.storage.deleteAlarm());
    await evictDurableObject(source).catch(() => undefined);
  }
  source = env.SHARD.get(env.SHARD.newUniqueId());
  let page: R2Objects | null = null;
  do {
    page = await R2().list(page?.truncated ? { cursor: page.cursor } : {});
    if (page.objects.length) await R2().delete(page.objects.map((o) => o.key));
  } while (page.truncated);
}
/** `global:main` starts again with `cfg` (a deploy). */
async function restart(cfg: EmberConfig): Promise<void> {
  worker = createEmberWorker(cfg);
  await evictDurableObject(gm()).catch((e: unknown) => {
    if (!/not currently running/.test(String(e))) throw e;
  });
}
/** `n` targets as the pull layout's registrations leave them (D-73): the catalog's row, no replica target row. */
async function targets(from: number, to: number): Promise<void> {
  await runInDurableObject(gm(), (_i: Shard, s) => {
    for (let k = from; k < to; k++) s.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, 'team', ?, 0)", `team:${k}`, String(k));
  });
}

beforeAll(() => {
  replicasTest.debounceMs = 0;
});
beforeEach(async () => {
  await fresh(v1);
});
afterAll(async () => {
  for (const k of Object.keys(replicasTest)) delete replicasTest[k as keyof typeof replicasTest];
  setEmberConfig(config);
  await evictDurableObject(named()).catch(() => undefined);
});

describe("global:main publishes under the test flag", () => {
  it("has the flag on", () => {
    expect(REPLICAS_TEST_FLAG).toBe(true);
  });

  it("a write is published by the alarm: the head names a delta holding it; the log is collected", async () => {
    // The first replicated commit of a new global:main logs (its tables exist from its boot).
    expect(await write("t:putRate", { base: "EUR" })).toMatchObject({ ok: true });
    await settled();
    const h1 = await head();
    expect(h1).toMatchObject({ v: 1, seq: 1 });
    const [g] = Object.keys(h1.groups);
    // The boot's own turn may have published the empty group (cut 0) before the write: then the write is a delta.
    expect(h1.groups[g!]).toMatchObject({ kinds: ["*"], seq: 1 });
    expect([h1.groups[g!]!.base, h1.groups[g!]!.deltas.length]).toEqual(h1.groups[g!]!.base === 1 ? [1, 0] : [0, 1]);
    expect((await write("t:putRate", { base: "USD" })).ok).toBe(true);
    await settled();
    const h2 = await head();
    const d = h2.groups[g!]!.deltas;
    expect(d.at(-1)).toMatchObject({ from: 1, to: 2 });
    const lines = await decodeObject(await (await R2().get(d.at(-1)!.key))!.arrayBuffer(), d.at(-1)!.sha256);
    expect(lines).toEqual([expect.objectContaining({ s: 2, t: "rates", op: "upsert", doc: expect.objectContaining({ base: "USD" }) })]);
    expect(await sql("SELECT COUNT(*) AS n FROM _ember_bcast_log")).toEqual([{ n: 0 }]);
  });

  it("C1/E1: a write makes no delivery to targets (0 RPCs), and costs the same rows at 5 and 50 targets", async () => {
    await write("t:putRate", { base: "warm" });
    await settled();
    // Five targets register through the RPC they call (registerInCatalog): the catalog's row only (D-73).
    for (let k = 0; k < 5; k++) expect(await gm().registerShard(`team:${k}`)).toMatchObject({ registered: true });
    expect(await sql("SELECT COUNT(*) AS n FROM _ember_shard_directory WHERE kind = 'team'")).toEqual([{ n: 5 }]);
    expect(await sql("SELECT COUNT(*) AS n FROM _ember_bcast_targets")).toEqual([{ n: 0 }]);
    replicasTest.pushRpcs = 0;
    // Steady state: the first commits after a start also write the shard's own bookkeeping once.
    const perWrite = async (base: string) => {
      const c0 = await counters();
      expect((await write("t:putRate", { base })).ok).toBe(true);
      await settled();
      const c1 = await counters();
      return c1.written - c0.written;
    };
    await perWrite("five-warm");
    const at5 = await perWrite("five");
    // 45 more, each through the same RPC (review A-n3): `noTarget` is what is under test, so none is inserted directly.
    for (let k = 5; k < 50; k++) expect(await gm().registerShard(`team:${k}`)).toMatchObject({ registered: true });
    expect(await sql("SELECT COUNT(*) AS n FROM _ember_shard_directory WHERE kind = 'team'")).toEqual([{ n: 50 }]);
    expect(await sql("SELECT COUNT(*) AS n FROM _ember_bcast_targets")).toEqual([{ n: 0 }]);
    const at50 = await perWrite("fifty");
    expect(at50).toBe(at5);
    // E1, exact (replicated-snapshots.md Appendix E): a change here changes the per-write cost. 12 of the write and its
    // publication, and the transaction guard's (turn-guard.ts, #493): 1 in the write's commit, 2 in each of the 3 other transactions.
    expect(at5).toBe(12 + 1 + 3 * 2);
    // E1's numbers (the PR body): rows written per write in global:main, and push RPCs, at 5 and 50 targets.
    console.log(`C1/E1: global:main rows written per write: ${at5} at 5 targets, ${at50} at 50; push RPCs: ${replicasTest.pushRpcs}`);
    // The push drain never ran: no target was delivered anything, and there is no target row to deliver to.
    expect(replicasTest.pushRpcs).toBe(0);
    delete replicasTest.pushRpcs;
    expect(await sql("SELECT COUNT(*) AS n FROM _ember_bcast_targets")).toEqual([{ n: 0 }]);
    expect((await head()).seq).toBe(4);
  });

  it("push rows a migration left behind are deleted by pages of 10,000, never delivered (§11.4 row 6)", async () => {
    await write("t:putRate", { base: "EUR" });
    await settled();
    replicasTest.pushRpcs = 0;
    const left = await runInDurableObject(gm(), (i: Shard, s) => {
      for (let k = 0; k < 25_000; k++) s.storage.sql.exec("INSERT INTO _ember_bcast_targets (target, kind, snapshot, next_at) VALUES (?, 'team', 1, 0)", `team:${k}`);
      const x = i as unknown as { pushRowsLeft: boolean | undefined; dropPushRows(): void };
      x.pushRowsLeft = undefined;
      const n = () => Number(s.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_bcast_targets").one().n);
      const out: number[] = [];
      for (let p = 0; p < 4; p++) {
        x.dropPushRows();
        out.push(n());
      }
      return { out, flag: x.pushRowsLeft };
    });
    expect(left).toEqual({ out: [15_000, 5_000, 0, 0], flag: false });
    expect(replicasTest.pushRpcs).toBe(0);
    delete replicasTest.pushRpcs;
  });

  it("the alarm deletes the rows a migration left, with no RPC to their targets", async () => {
    await write("t:putRate", { base: "EUR" });
    await settled();
    replicasTest.pushRpcs = 0;
    await restart(v1); // the push rows existed at the start (the commit's object)
    await runInDurableObject(gm(), (_i: Shard, s) => {
      for (let k = 0; k < 12; k++) s.storage.sql.exec("INSERT INTO _ember_bcast_targets (target, kind, snapshot, next_at) VALUES (?, 'team', 1, 0)", `team:${k}`);
    });
    await restart(v1);
    expect((await write("t:putRate", { base: "USD" })).ok).toBe(true);
    let n = -1;
    for (let k = 0; k < 600 && n !== 0; k++) {
      n = Number((await sql("SELECT COUNT(*) AS n FROM _ember_bcast_targets"))[0]!.n);
      if (n !== 0) await new Promise((r) => setTimeout(r, 10));
    }
    expect(n).toBe(0);
    expect(replicasTest.pushRpcs).toBe(0);
    delete replicasTest.pushRpcs;
  });

  it("C3: a deploy that changes the replicated set costs global:main the same at boot at 5 and 500 targets", async () => {
    const deploy = async (n: number) => {
      await fresh(v1);
      // A first request that writes no replicated row boots the publisher; its first turn (the boot check and an empty
      // snapshot) then runs before the replicated write, so global:main's head is the same (a snapshot and one delta) at
      // every n. Otherwise the write lands before or after that turn, and the deploy unreferences one or two objects.
      expect((await write("t:note", { body: "boot" })).ok).toBe(true);
      await settled();
      await write("t:putRate", { base: "EUR" });
      await settled();
      await targets(0, n);
      const before = await head();
      await restart(v2);
      // Everything global:main read and wrote since it started: the migration, the catalog boot (no target is resynced
      // in the pull layout), then the boot check, its fence and the new group's snapshot in the alarm.
      await counters();
      await settled();
      const c1 = await counters();
      const after = await head();
      expect(after.tl).toEqual(before.tl);
      expect(Object.keys(after.groups)).toHaveLength(1);
      expect(Object.keys(after.groups)[0]).not.toBe(Object.keys(before.groups)[0]);
      expect(await sql("SELECT COUNT(*) AS n FROM _ember_bcast_targets")).toEqual([{ n: 0 }]); // no target row to resync
      return c1;
    };
    const at5 = await deploy(5);
    const at500 = await deploy(500);
    expect(at500).toEqual(at5);
  });

  it("the cap: a commit past it fails with LimitExceeded, alone in its group-commit batch", async () => {
    replicasTest.maxRows = 2;
    try {
      await restart(v1); // the publisher reads the knob when global:main starts
      expect((await write("t:putRate", { base: "a" })).ok).toBe(true);
      expect((await write("t:putRate", { base: "b" })).ok).toBe(true);
      expect(await write("t:putRate", { base: "c" })).toMatchObject({ ok: false, error: { code: "LimitExceeded" } });
      // One batch (enqueued in the same turn): the note commits, the rate past the cap fails alone.
      const out = await runInDurableObject(gm(), (i: Shard) => Promise.all([i.mutation("global:main", "t:note", { body: "kept" }, null), i.mutation("global:main", "t:putRate", { base: "d" }, null)]));
      expect(out[0]).toMatchObject({ ok: true });
      expect(out[1]).toMatchObject({ ok: false, error: { code: "LimitExceeded" } });
      expect(await sql("SELECT COUNT(*) AS n FROM notes")).toEqual([{ n: 1 }]);
      expect(await sql("SELECT COUNT(*) AS n FROM rates")).toEqual([{ n: 2 }]);
    } finally {
      delete replicasTest.maxRows;
      await restart(v1);
    }
  });

  it("the cap splits a group that deletes a file too: a client that went before the file's patch is not told that its value holds (#887)", async () => {
    replicasTest.maxRows = 2;
    const main = "global:main";
    const allow = { ...appWithoutScreens, storage: { fileIds: "unique", deleteInUse: "allow" } } as typeof appWithoutScreens;
    const t = {
      ...functions.t,
      drop: mutation({ args: { id: v.string() }, handler: (ctx: MutationCtx, a: { id: string }) => ctx.storage.delete(a.id as never) }),
      meta: query({ args: { id: v.string() }, handler: (ctx: QueryCtx, a: { id: string }) => ctx.storage.getMetadata(a.id as never) }),
      rates: query({ args: {}, handler: (ctx: QueryCtx) => (ctx.db as any).query("rates").collect() }),
    };
    try {
      await restart({ ...v1, app: allow, functions: { t } } as EmberConfig);
      const { value: id } = (await gm().fileRegister(main, { sha256: "ab".repeat(32), size: 5, contentType: "text/plain", etag: "e" })) as unknown as { value: string };
      const c = await connect(main, { at: gm() });
      await hello(c);
      for (const [qid, fn, args] of [[1, "t:meta", { id }], [2, "t:rates", {}]] as const) {
        c.send({ t: "sub", qid, fn, args });
        await c.waitFor(is("snap", (m) => m.qid === qid), SOON.timeout);
      }
      const start = c.raw.length;
      const out = await runInDurableObject(gm(), (i: Shard) => Promise.all([i.mutation(main, "t:drop", { id }, null), ...["a", "b", "c"].map((base) => i.mutation(main, "t:putRate", { base }, null))]));
      expect(out.map((o) => o.ok)).toEqual([true, true, true, false]);
      const patches = () => c.raw.slice(start).map((text) => JSON.parse(text) as { t: string; version: number; changes: Array<{ qid: number }> }).filter((m) => m.t === "patch");
      const file = () => patches().findIndex((m) => m.changes.some((x) => x.qid === 1));
      await expect.poll(() => [file() >= 0, patches().length], SOON).toEqual([true, 3]);
      const before = patches().slice(0, file()).map((m) => m.version);
      c.close();
      await expect.poll(() => runInDurableObject(gm(), (_i: Shard, s) => s.getWebSockets().length), SOON).toBe(0);
      const now = (await gm().query(main, "t:meta", { id }, null)) as unknown as { value: unknown; version: number; epoch: string; ik: string };
      expect([now.value, now.version]).toEqual([null, patches().at(-1)!.version]);
      for (const version of [now.version - 2, ...before]) expect([version, await gm().query(main, "t:meta", { id }, null, false, { resume: { ...now, version } })]).toEqual([version, expect.objectContaining({ value: null })]);
    } finally {
      delete replicasTest.maxRows;
      await restart(v1);
    }
  });

  it("the cap in a job batch: the jobs within it commit, the one past it fails with LimitExceeded", async () => {
    replicasTest.maxRows = 2;
    try {
      await restart(v1);
      expect((await write("t:later", { bases: ["a", "b", "c"] })).ok).toBe(true);
      let state: { rates: number; failed: string[] } = { rates: 0, failed: [] };
      for (let n = 0; n < 600 && state.failed.length === 0; n++) {
        await new Promise((r) => setTimeout(r, 10));
        // Both in one turn: the batch may run between two.
        state = await runInDurableObject(gm(), (_i: Shard, { storage: { sql } }) => ({
          rates: Number(sql.exec("SELECT COUNT(*) AS n FROM rates").one().n),
          failed: sql.exec("SELECT last_error FROM _jobs WHERE last_error IS NOT NULL").toArray().map((r) => String(r.last_error)),
        }));
      }
      expect(state.rates).toBe(2);
      expect(state.failed).toHaveLength(1);
      expect(state.failed[0]).toMatch(/^LimitExceeded: /);
    } finally {
      delete replicasTest.maxRows;
      await restart(v1);
    }
  });

  // #482: a new instance's publisher has not read R2, but its boot turn is scheduled for now as soon as the object has its
  // name, so no first call can arm later than that turn.
  it("the first call of a new instance leaves the publisher's boot turn armed", async () => {
    expect(await gm().mutation("global:main", "t:putRate", { base: "first" }, null)).toMatchObject({ ok: true });
    await evictDurableObject(gm());
    const r = await runInDurableObject(gm(), async (i: Shard, s) => {
      await i.enqueueJob("global:main", { fn: "t:note", args: { body: "later" }, runAt: Date.now() + 86_400_000 });
      const p = (i as unknown as { publisher: { isBooted: boolean; running: unknown } }).publisher;
      return { booted: p.isBooted, running: p.running !== null, alarm: await s.storage.getAlarm(), now: Date.now() };
    });
    // Its alarm is due (at the soonest 1 ms from now, #561), or it fired already: the turn runs (its end arms) or is done.
    expect(r.booted || r.running || (r.alarm !== null && r.alarm <= r.now + 1), JSON.stringify(r)).toBe(true);
  });

  // M1 on PR #477: the first command of a shard creates its tables in the job's transaction. Rolled back, they are gone,
  // and the shard must not go on as if it had them (every later alarm and commit then failed until an eviction).
  it("jobs whose transaction rolls back after writing the shard's first Auth command leave it serving (#235)", async () => {
    replicasTest.maxRows = 1;
    try {
      await restart(v1);
      expect((await write("t:putRate", { base: "a" })).ok).toBe(true);
      expect((await write("t:laterCommand", { base: "past the cap" })).ok).toBe(true);
      await expect.poll(async () => (await sql("SELECT last_error FROM _jobs WHERE last_error IS NOT NULL")).map((r) => String(r.last_error)), { timeout: 6000 }).toEqual([expect.stringMatching(/^LimitExceeded: /)]);
      expect(await sql("SELECT name FROM sqlite_master WHERE name LIKE '_ember_auth_c%'")).toEqual([]);
      const answer = await Promise.race([write("t:note", { body: "after" }), new Promise((r) => setTimeout(r, 3000, "no answer"))]);
      expect(answer).toMatchObject({ ok: true });
      expect((await sql("SELECT body FROM notes ORDER BY body")).map((r) => r.body)).toEqual(["after", "due together"]);
    } finally {
      delete replicasTest.maxRows;
      await restart(v1);
    }
  });

  it("the admin status answers `publish`, and capabilities advertise it (level 27; level 31 lists it without the flag)", async () => {
    // Through the Worker's admin route, which reaches the object named global:main.
    source = named();
    await restart(v1);
    await write("t:putRate", { base: "EUR" });
    await settled();
    const h = await head();
    const res = (await (await call("/api/_ember/replicas?source=global:main")).json()) as { ok: boolean; sources: Record<string, { publish?: unknown }> };
    expect(res.ok).toBe(true);
    expect(res.sources["global:main"]!.publish).toEqual({
      layout: "pull",
      lineage: h.tl,
      seq: 1,
      intent: 1,
      publishedAt: h.at,
      groups: Object.entries(h.groups).map(([g, e]) => ({ g, kinds: ["*"], seq: 1, base: e.base, deltas: e.deltas.length, bytes: [...e.snap.chunks, ...e.deltas].reduce((n, o) => n + o.bytes, 0), rows: e.snap.rows })),
      oversize: [],
      lastError: null,
    });
    const caps = (await (await call("/api/_ember/capabilities")).json()) as { level: number; features: string[] };
    expect(caps.level).toBe(ADMIN_API_LEVEL);
    expect(caps.level).toBeGreaterThanOrEqual(48); // level 48: `failing`, the shards that cannot apply
    expect(caps.features).toContain("replicas/publish");
  });
});

it("a half-saved transaction of global:main accepted by an operator starts a new lineage, so every target reloads (#493)", async () => {
  expect((await write("t:putRate", { base: "EUR" })).ok).toBe(true);
  await settled();
  const before = await head();
  await runInDurableObject(gm(), async (_i: Shard, s) => {
    // A row the log never told anyone about, and the mark of the transaction it came from.
    s.storage.sql.exec("DELETE FROM rates");
    // One of the publisher's tables, which are made together.
    s.storage.sql.exec("DROP TABLE _ember_rep_objects");
    s.storage.sql.exec("INSERT INTO _ember_guard(one, open) VALUES (1, 1) ON CONFLICT(one) DO UPDATE SET open = 1");
    s.storage.sql.exec("PRAGMA defer_foreign_keys = OFF");
    await s.storage.sync();
  });
  await evictDurableObject(gm());
  expect((await gm().status("global:main")).migrationError).toMatchObject({ code: "PartialWrite" });
  expect(await gm().acceptPartialWrite("global:main", "ada")).toMatchObject({ ok: true });
  await gm().restoreAbort().catch(() => undefined);
  source = env.SHARD.get(gm().id); // the abort breaks the stub that saw it
  await expect.poll(() => gm().status("global:main").then((s) => s.migrationError, () => "restarting"), SOON).toBeNull();
  await settled();
  const after = await head();
  expect(after.tl[0]).toBeGreaterThan(before.tl[0]);
  expect(Object.values(after.groups).map((g) => g.snap.rows)).toEqual([0]);
});
