// `ember replicas migrate` against a real runtime (#220 slice 3, docs/design/replicated-snapshots.md §11.3, D-73), in
// the `replicas` project (vitest.config.ts) with Miniflare's R2 as `EMBER_REPLICAS`: an environment on push (no
// `EMBER_REPLICAS_LAYOUT`) walks the runtime side of the steps through the admin endpoints the CLI drives: the pause
// (step 3), the deploy with `migrating` (step 4: the publisher runs beside push, its heads unmarked), the verify (step 5)
// and the resume (step 6: the commit, a marked head, the pause cleared). The test knob `replicasTest.layout` stands in
// for the var the CLI's deploys set; a deploy restarts every object (`evictDurableObject`). Also the two edges D-73
// names: an abort before step 6 (targets ignore unmarked heads, push keeps delivering every row) and a restore of
// global:main to before step 6 after the commit (the boot re-commits pull and clears the pause). The CLI's side
// (preconditions, record, crash and resume): packages/cli/test/replicas-migrate.test.ts.
// Also `ember import` into a replicated table (#371): its batches log their rows as a commit does, so push delivers
// them, the pull layout publishes them as a delta, and the migration's pause refuses them whole.
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineSchema, defineShard, defineTable, makeId, mutation, query, seededRandom, v, type MutationCtx, type QueryCtx, type ReplicaStatus } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { forgetVerifiedInIsolate } from "../src/shard.ts";
import { HEAD_KEY, Publisher, replicasTest, type Head } from "../src/replicated-publish.ts";
import { resetPullHeads, STALENESS_MS } from "../src/replicated-pull.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { byHand, runAlarm } from "./alarms.ts";
import { appWithoutScreens } from "./components-app.ts";
import { type BroadcastStatus } from "../src/replicated.ts";
import { alarmUntil, sleep, SOON } from "./helpers.ts";
import { config } from "./worker.ts";

const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
type Doc = Record<string, unknown> & { _id: string };
type Db = { insert(t: string, d: Record<string, unknown>): string; patch(id: string, d: Record<string, unknown>): void; query(t: string): { collect(): Doc[] }; replicaStatus(t: string): ReplicaStatus };
const db = (ctx: QueryCtx | MutationCtx) => ctx.db as unknown as Db;
type Sched = { scheduler: { runAfter(ms: number, fn: string, args: unknown): unknown } };
const cfg: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: defineSchema({
    shards: { team: defineShard({ key: v.string() }) },
    tables: { rates: defineTable({ base: v.string(), rate: v.number() }).replicated(), notes: defineTable({ body: v.string() }) },
  }),
  functions: {
    t: {
      setRate: mutation({
        args: { base: v.string(), rate: v.number() },
        handler: (ctx: MutationCtx, a: { base: string; rate: number }) => {
          const cur = db(ctx).query("rates").collect().find((r) => r.base === a.base);
          if (cur) db(ctx).patch(cur._id, { rate: a.rate });
          else db(ctx).insert("rates", a);
        },
      }),
      note: mutation({ args: { body: v.string() }, handler: (ctx: MutationCtx, a: { body: string }) => db(ctx).insert("notes", a) }),
      // A non-replicated write that schedules a replicated one (a cron, a workflow step, a component job alike).
      later: mutation({
        args: { base: v.string(), rate: v.number() },
        handler: (ctx: MutationCtx, a: { base: string; rate: number }) => void (ctx as unknown as Sched).scheduler.runAfter(0, "t:setRate", a),
      }),
      rates: query({ handler: (ctx: QueryCtx) => db(ctx).query("rates").collect().map((r) => `${String(r.base)}=${String(r.rate)}`).sort() }),
      notes: query({ handler: (ctx: QueryCtx) => db(ctx).query("notes").collect().length }),
    },
  },
};

let worker: ReturnType<typeof createEmberWorker>;
const stub = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const gm = () => stub("global:main");
let n = 0;
const target = () => `team:mig-${Date.now()}-${n++}`;
let fake = Date.now() + 86_400_000;

type Out = { ok: boolean; value?: unknown; error?: { code: string; message: string; data?: Record<string, unknown> } };
const write = async (fn: string, args: unknown): Promise<Out> => (await gm().mutation("global:main", fn, args, null)) as Out;
const q = async <T>(shard: string, fn: string): Promise<T> => {
  const out = (await stub(shard).query(shard, fn, {}, null)) as Out;
  expect(out.ok, JSON.stringify(out)).toBe(true);
  return out.value as T;
};
async function admin(path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> & { error?: { code: string } } }> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`http://ember/api/_ember/replicas/${path}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-secret" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    env as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> & { error?: { code: string } } };
}
/** `ember import`'s admin endpoints (`/api/_ember/import/<path>`), as the CLI calls them. */
async function importApi(path: string, body: unknown): Promise<{ status: number; body: { ok: boolean; value?: Record<string, unknown>; error?: { code: string; message: string } } }> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`http://ember/api/_ember/import/${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-secret" }, body: JSON.stringify(body) }), env as never, ctx);
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: (await res.json()) as { ok: boolean; value?: Record<string, unknown>; error?: { code: string; message: string } } };
}
const rnd = seededRandom(371);
/** A `rates` document with its own id, as an import carries one. */
const rate = (base: string, r: number) => ({ _id: makeId("rates", Date.now(), rnd), _creationTime: Date.now(), base, rate: r });
/** The last seq `global:main`'s log assigned (rows a drain or a turn collected included). */
const logSeq = () => runInDurableObject(gm(), (_i: Shard, st) => Number(st.storage.sql.exec("SELECT coalesce(max(seq), 0) AS s FROM sqlite_sequence WHERE name = '_ember_bcast_log'").one().s));

/** A deploy: every object restarts with the layout the deploy's var names (the knob stands in for the var). */
async function deploy(layout: "migrating" | "pull" | null, shards: string[]): Promise<void> {
  replicasTest.layout = layout;
  worker = createEmberWorker(cfg);
  for (const s of ["global:main", ...shards]) {
    await evictDurableObject(stub(s)).catch((e: unknown) => {
      if (!/not currently running/.test(String(e))) throw e;
    });
  }
  resetPullHeads();
}
/**
 * Push delivers until every target holds `want`, driven, never waited on. A step runs global:main's alarm, then awaits
 * any drain turn in flight (Miniflare may have fired the alarm itself, so `runAlarm` found none) and runs
 * one more drain turn, so each step completes at least one turn that read every committed row. A target applies a
 * delivery inside the source's RPC (`replica:apply` is a mutation), so its own alarm is not on the path.
 * The bound is a count of steps derived from what is left to deliver: a turn serves every due target (50 per turn)
 * with its snapshot and up to 10 batches of 100 log rows (`drainBroadcast`'s defaults), so the sum over due targets of
 * `max(1, ⌈pending / 1000⌉)` turns is enough. A failed delivery (backed off by wall time) fails at once, with the state.
 */
async function pushed(shards: string[], want: string[]): Promise<void> {
  const status = async () => (await gm().replicaStatus()) as BroadcastStatus;
  const before = await status();
  const missing = shards.filter((s) => !before.targets.some((t) => t.target === s));
  if (missing.length) throw new Error(`push has no target for ${JSON.stringify(missing)}: ${JSON.stringify(before)}`);
  const due = before.targets.filter((t) => !t.dead && (t.snapshot || t.pending > 0));
  const steps = due.reduce((n, t) => n + Math.max(1, Math.ceil(t.pending / 1_000)), 0);
  let seen: string[][] = [];
  for (let k = 0; ; k++) {
    seen = [];
    for (const s of shards) seen.push(await q<string[]>(s, "t:rates"));
    if (seen.every((x) => JSON.stringify(x) === JSON.stringify(want))) return;
    const now = await status();
    const failed = now.targets.filter((t) => t.attempts > 0 || t.dead);
    if (k === steps || failed.length) throw new Error(`push never delivered ${JSON.stringify(want)} in ${k} of ${steps} driven steps: ${JSON.stringify(seen)}; ${JSON.stringify(now)}`);
    await runAlarm(gm());
    await runInDurableObject(gm(), async (i: Shard) => {
      const s = i as unknown as { publisher: Publisher | null; bcastDraining: Promise<void> | null; drainReplicated(): Promise<void> };
      if (s.bcastDraining) await s.bcastDraining;
      const pub = s.publisher;
      if (!pub || (!pub.committed && pub.isBooted)) await s.drainReplicated(); // the alarm's own push condition
    });
  }
}
/** global:main's publisher driven until it has published everything it holds; the head in R2. */
async function published(): Promise<Head> {
  let last: unknown = null;
  for (let k = 0; k < 10; k++) {
    last = await runInDurableObject(gm(), async (i: Shard) => {
      const p = (i as unknown as { publisher: Publisher | null }).publisher;
      if (!p) return { publisher: false };
      await p.turn();
      return { publisher: true, nextAt: p.nextAt(), lastError: p.lastError, booted: p.isBooted };
    });
    const l = last as { publisher: boolean; nextAt: number | null; lastError: string | null; booted: boolean };
    if (l.publisher && l.booted && l.lastError === null && (l.nextAt === null || l.nextAt > Date.now() + 1_000)) {
      const o = await env.EMBER_REPLICAS.get(HEAD_KEY);
      if (o) return JSON.parse(await o.text()) as Head;
    }
  }
  throw new Error(`global:main never settled: ${JSON.stringify(last)}`);
}
const held = (shard: string) => runInDurableObject(stub(shard), (_i: Shard, st) => st.storage.sql.exec("SELECT source, seq FROM _ember_replicas ORDER BY source").toArray());
const meta = () => runInDurableObject(gm(), (_i: Shard, st) => st.storage.sql.exec("SELECT k, v FROM _ember_bcast_meta WHERE k IN ('pub_layout', 'rep_paused') ORDER BY k").toArray());

/** A new environment on push: global:main wiped, the bucket empty, every object restarted without the layout. */
async function pushEnvironment(): Promise<string[]> {
  await runInDurableObject(gm(), async (_i: Shard, st) => {
    await st.storage.deleteAlarm();
    await st.storage.deleteAll();
  });
  await evictDurableObject(gm()).catch((e: unknown) => {
    if (!/not currently running/.test(String(e))) throw e;
  }); // its memory (the publisher) went with the storage
  forgetVerifiedInIsolate(gm().id.toString()); // and the isolate's "tables ensured" memo: the next boot creates them again
  let page: R2Objects | null = null;
  do {
    page = await env.EMBER_REPLICAS.list(page?.truncated ? { cursor: page.cursor } : {});
    if (page.objects.length) await env.EMBER_REPLICAS.delete(page.objects.map((o) => o.key));
  } while (page.truncated);
  const shards = [target(), target()];
  await deploy(null, shards);
  expect((await write("t:setRate", { base: "EUR", rate: 1 })).ok).toBe(true);
  for (const s of shards) await q(s, "t:rates"); // the first call registers, in the background: push creates its target
  await vi.waitFor(async () => expect(((await gm().replicaStatus()) as BroadcastStatus).targets.map((t) => t.target)).toEqual(expect.arrayContaining(shards)), SOON);
  await pushed(shards, ["EUR=1"]);
  return shards;
}

/** A new environment in the pull layout (D-73): global:main wiped, the bucket empty, every object restarted with `pull`. */
async function pullEnvironment(): Promise<string[]> {
  await runInDurableObject(gm(), async (_i: Shard, st) => {
    await st.storage.deleteAlarm();
    await st.storage.deleteAll();
  });
  await evictDurableObject(gm()).catch((e: unknown) => {
    if (!/not currently running/.test(String(e))) throw e;
  });
  forgetVerifiedInIsolate(gm().id.toString());
  let page: R2Objects | null = null;
  do {
    page = await env.EMBER_REPLICAS.list(page?.truncated ? { cursor: page.cursor } : {});
    if (page.objects.length) await env.EMBER_REPLICAS.delete(page.objects.map((o) => o.key));
  } while (page.truncated);
  const shards = [target(), target()];
  await deploy("pull", shards);
  expect((await write("t:setRate", { base: "EUR", rate: 1 })).ok).toBe(true);
  expect(await published()).toMatchObject({ layout: "pull" });
  fake += STALENESS_MS;
  for (const s of shards) expect(await q<string[]>(s, "t:rates")).toEqual(["EUR=1"]);
  return shards;
}

beforeAll(() => {
  replicasTest.debounceMs = 0;
  replicasTest.pullNow = () => fake;
  replicasTest.waitMs = 10_000;
});
beforeEach(() => {
  fake += 10 * STALENESS_MS;
  delete replicasTest.pushRpcs;
});
afterAll(async () => {
  for (const k of Object.keys(replicasTest)) delete replicasTest[k as keyof typeof replicasTest];
  resetPullHeads();
  setEmberConfig(config);
  await evictDurableObject(gm()).catch(() => undefined);
});

describe("ember replicas migrate, the runtime's steps (§11.3, D-73)", () => {
  it("push → pause → migrating → verify → resume: every target switches to the lineage; the pause refused only replicated writes", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration")).body).toMatchObject({ ok: true, layout: "push", bound: true, paused: null, lineage: null, targets: 2, groups: [{ rows: 1 }] });
    // Before step 4 there is no publisher to verify or resume with.
    expect(await admin("migration/verify", {})).toMatchObject({ status: 409, body: { error: { code: "not_bound" } } });
    expect(await admin("migration", { resume: true })).toMatchObject({ status: 409, body: { error: { code: "not_bound" } } });
    expect((await admin("migration", { pause: true, lineage: [1, "x"] })).status).toBe(400);

    // Step 3: the pause. Replicated writes are refused (Unavailable, maintenance); other writes and every read go on.
    const paused = await admin("migration", { pause: true });
    expect(paused.body).toMatchObject({ ok: true, paused: { at: expect.any(Number), refused: 0 } });
    expect((await admin("migration", { pause: true })).body).toEqual(paused.body); // idempotent: the first pause's time
    const refused = await write("t:setRate", { base: "USD", rate: 2 });
    expect(refused).toMatchObject({ ok: false, error: { code: "Unavailable", data: { reason: "maintenance", retryAfterMs: 30_000 } } });
    expect((await write("t:note", { body: "kept" })).ok).toBe(true);
    expect(await q<number>("global:main", "t:notes")).toBe(1);
    // In one group-commit batch: the note commits, the replicated write alone is refused (each item runs alone).
    const batch = await runInDurableObject(gm(), (i: Shard) => Promise.all([i.mutation("global:main", "t:note", { body: "batched" }, null), i.mutation("global:main", "t:setRate", { base: "CHF", rate: 5 }, null)]));
    expect(batch[0]).toMatchObject({ ok: true });
    expect(batch[1]).toMatchObject({ ok: false, error: { code: "Unavailable", data: { reason: "maintenance" } } });
    expect(await q<number>("global:main", "t:notes")).toBe(2);
    expect(await q<string[]>("global:main", "t:rates")).toEqual(["EUR=1"]);
    for (const s of shards) expect(await q<string[]>(s, "t:rates")).toEqual(["EUR=1"]);

    // Step 4: the deploy with the binding and `migrating`. The publisher snapshots; its head is unmarked, so targets
    // keep push's copy (they act only on a marked head); the pause survives the deploy (durable).
    await deploy("migrating", shards);
    const h0 = await published();
    expect(h0.layout).toBeUndefined();
    expect((await write("t:setRate", { base: "USD", rate: 2 })).error?.code).toBe("Unavailable");
    fake += STALENESS_MS;
    for (const s of shards) {
      expect(await q<string[]>(s, "t:rates")).toEqual(["EUR=1"]);
      expect(await held(s)).toEqual([{ source: "global:main", seq: expect.any(Number) }]);
    }
    // Refused commit attempts: the single write, the batch and its replicated item alone, the write after the deploy.
    expect((await admin("migration")).body).toMatchObject({ layout: "migrating", paused: { refused: 4 }, lineage: h0.tl });

    // Step 5: the verify, per group, source against R2.
    const ver = await admin("migration/verify", {});
    expect(ver.body).toMatchObject({ ok: true, layout: "migrating", ready: true, lineage: h0.tl, match: true });
    const groups = ver.body.groups as Array<{ source: { rows: number; hash: string }; r2: { rows: number; hash: string } | null; match: boolean }>;
    expect(groups).toHaveLength(1);
    expect(groups[0]!.r2).toEqual(groups[0]!.source);
    expect(groups[0]!.source.rows).toBe(1);

    // Step 6: the resume with the verified lineage; another lineage is not the verified one: refused.
    expect(await admin("migration", { resume: true, lineage: [h0.tl[0] + 7, h0.tl[1]] })).toMatchObject({ status: 409, body: { error: { code: "not_verified" } } });
    const resumed = await admin("migration", { resume: true, lineage: h0.tl });
    expect(resumed.body).toMatchObject({ ok: true, layout: "pull", lineage: h0.tl, paused: { at: (paused.body.paused as { at: number }).at, refused: 4 }, resumedAt: expect.any(Number) });
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
    const h1 = JSON.parse(await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text()) as Head;
    expect(h1).toMatchObject({ layout: "pull", tl: h0.tl });
    // A committed layout refuses another pause and the abort.
    expect(await admin("migration", { pause: true })).toMatchObject({ status: 409, body: { error: { code: "layout_committed" } } });
    expect(await admin("migration", { abort: true })).toMatchObject({ status: 409, body: { error: { code: "layout_committed" } } });

    // Replicated writes again, published, never pushed; every target switches to the lineage and pulls.
    replicasTest.pushRpcs = 0;
    expect((await write("t:setRate", { base: "USD", rate: 2 })).ok).toBe(true);
    const h2 = await published();
    fake += STALENESS_MS;
    for (const s of shards) {
      expect(await q<string[]>(s, "t:rates")).toEqual(["EUR=1", "USD=2"]);
      expect(await held(s)).toEqual([
        { source: "global:main", seq: expect.any(Number) },
        { source: "global:main#pull", seq: Object.values(h2.groups)[0]!.seq },
      ]);
    }
    for (let k = 0; k < 3; k++) await runAlarm(gm());
    expect(replicasTest.pushRpcs).toBe(0);
    // Push's rows are gone (paged deletion in the alarm); the status shows no target.
    expect((await admin("migration")).body).toMatchObject({ layout: "pull", paused: null, targets: 0 });
    // Admin resync in the pull layout: `{ all }` snapshots every group in a new lineage (#811); `{ shard }` is not supported.
    const all = await (async () => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request("http://ember/api/_ember/replicas/resync", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-secret" }, body: JSON.stringify({ all: true, source: "global:main" }) }), env as never, ctx);
      await waitOnExecutionContext(ctx);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    })();
    expect(all.status).toBe(200);
    const h3 = await published();
    expect(h3.tl[0]).toBe(h2.tl[0] + 1);
    expect(Object.values(h3.groups)[0]!.base).toBeGreaterThan(Object.values(h2.groups)[0]!.base);
  });

  it("abort before step 6: targets ignore the unmarked heads, push keeps delivering every row, nothing is collected", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    expect(h0.layout).toBeUndefined();
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true });
    const aborted = await admin("migration", { abort: true });
    expect(aborted.body).toMatchObject({ ok: true, paused: { refused: 0 }, resumedAt: expect.any(Number) });
    expect(await meta()).toEqual([]);
    // Writes go on, published unmarked beside push; push delivers them (the publisher has booted: its fence is done).
    expect((await write("t:setRate", { base: "USD", rate: 2 })).ok).toBe(true);
    expect((await write("t:setRate", { base: "EUR", rate: 3 })).ok).toBe(true);
    await published();
    await pushed(shards, ["EUR=3", "USD=2"]);
    fake += STALENESS_MS;
    for (const s of shards) expect((await held(s)).map((r) => r.source)).toEqual(["global:main"]); // never pulled
    expect(JSON.parse(await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text())).not.toHaveProperty("layout");
    // Back on push (the CLI's abort deploys without the layout): targets unchanged, push still delivers.
    await deploy(null, shards);
    expect((await write("t:setRate", { base: "GBP", rate: 4 })).ok).toBe(true);
    await pushed(shards, ["EUR=3", "GBP=4", "USD=2"]);
  });

  it("a restore of global:main to before step 6, after the commit: the boot finds a marked head, re-commits pull, clears the pause", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect((await admin("migration", { resume: true, lineage: h0.tl })).body).toMatchObject({ ok: true, layout: "pull" });
    // The restored database: as before step 6 (no commit, the pause set), the object restarted.
    await runInDurableObject(gm(), (_i: Shard, st) => {
      st.storage.sql.exec("DELETE FROM _ember_bcast_meta WHERE k = 'pub_layout'");
      st.storage.sql.exec("INSERT INTO _ember_bcast_meta (k, v) VALUES ('rep_paused', ?)", JSON.stringify({ at: 1, refused: 0 }));
    });
    await deploy("migrating", shards);
    await published(); // the boot check reads the marked head: the forward witness (D-73)
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
    expect((await write("t:setRate", { base: "USD", rate: 2 })).ok).toBe(true);
    const h = await published();
    expect(h).toMatchObject({ layout: "pull", tl: h0.tl });
    fake += STALENESS_MS;
    for (const s of shards) expect(await q<string[]>(s, "t:rates")).toEqual(["EUR=1", "USD=2"]);
  });
  it("a scheduled job whose replicated write the pause refuses waits uncharged and runs once the pause ends (review A-M1)", async () => {
    await pushEnvironment();
    replicasTest.pauseRetryMs = 50;
    try {
      expect((await admin("migration", { pause: true })).body.ok).toBe(true);
      expect((await write("t:later", { base: "JOB", rate: 9 })).ok).toBe(true); // not replicated: accepted
      // The pause outlasts the job's retries many times over (this config: 3 attempts, backoff 20–100 ms).
      for (let k = 0; k < 40; k++) {
        await runAlarm(gm()).catch(() => undefined);
        await sleep(30);
      }
      const job = () => runInDurableObject(gm(), (_i: Shard, st) => st.storage.sql.exec("SELECT state, attempts, last_error FROM _jobs WHERE fn = 't:setRate'").toArray());
      const during = await job();
      expect(during).toEqual([{ state: "pending", attempts: 0, last_error: expect.stringMatching(/^Unavailable: ember: replicated tables are paused/) }]);
      expect(((await admin("migration")).body.paused as { refused: number }).refused).toBeGreaterThan(3);
      expect((await admin("migration", { abort: true })).body.ok).toBe(true);
      for (let k = 0; k < 40 && (await job())[0]?.state !== "success"; k++) {
        await runAlarm(gm()).catch(() => undefined);
        await sleep(30);
      }
      expect(await job()).toEqual([{ state: "success", attempts: 1, last_error: null }]); // ran once, on its first charged attempt
      expect(await q<string[]>("global:main", "t:rates")).toEqual(["EUR=1", "JOB=9"]);
    } finally {
      delete replicasTest.pauseRetryMs;
    }
  });

  it("a restore of global:main into the pause after the commit, deployed with `pull`: the boot clears the pause (review P2)", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect((await admin("migration", { resume: true, lineage: h0.tl })).body).toMatchObject({ ok: true, layout: "pull" });
    // The CLI's next `ember deploy` sends `pull`; global:main is restored to a point inside the pause, before the commit.
    await runInDurableObject(gm(), (_i: Shard, st) => {
      st.storage.sql.exec("DELETE FROM _ember_bcast_meta WHERE k = 'pub_layout'");
      st.storage.sql.exec("INSERT INTO _ember_bcast_meta (k, v) VALUES ('rep_paused', ?)", JSON.stringify({ at: 1, refused: 0 }));
    });
    await deploy("pull", shards);
    await published();
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
    expect((await write("t:setRate", { base: "USD", rate: 2 })).ok).toBe(true);
  });

  it("once committed, the log is not collected while push rows remain; then it is (review A-M3)", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    // Many more push rows than one page of the deletion (10,000 per alarm): they outlive the commit by several alarms.
    await runInDurableObject(gm(), (_i: Shard, st) => {
      for (let k = 0; k < 50_000; k++) st.storage.sql.exec("INSERT OR IGNORE INTO _ember_bcast_targets (target, kind, last_seq, scan_seq, snapshot, next_at) VALUES (?, 'team', 1, 1, 0, 0)", `team:x${k}`);
    });
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    let observed = 0;
    // The alarms by hand: by themselves they may have deleted every page before the first look.
    await byHand(gm(), async () => {
      expect((await admin("migration", { resume: true, lineage: h0.tl })).body).toMatchObject({ ok: true, layout: "pull" });
      // Whenever a push row is left, the log holds every entry above the lowest push cursor up to the head (a push
      // deployed again would read them); observed after a publish turn each time, while the alarm deletes the pages.
      for (let k = 0; k < 40; k++) {
        expect((await write("t:setRate", { base: `W${k}`, rate: k })).ok).toBe(true);
        const o = await runInDurableObject(gm(), async (i: Shard, st) => {
          await (i as unknown as { publisher: Publisher }).publisher.turn();
          const head = JSON.parse(await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text()) as Head;
          const push = Number(st.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_bcast_targets").one().n);
          const need = Number(st.storage.sql.exec("SELECT COALESCE(MIN(last_seq), 0) AS n FROM _ember_bcast_targets").one().n);
          const held = Number(st.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_bcast_log WHERE seq > ? AND seq <= ?", need, head.seq).one().n);
          return { push, need, held, seq: head.seq, layout: head.layout };
        });
        expect(o.layout).toBe("pull");
        if (o.push === 0) break;
        observed++;
        expect(o.held, JSON.stringify(o)).toBe(o.seq - o.need);
        await runAlarm(gm()); // one page of the deletion
      }
    });
    expect(observed).toBeGreaterThan(0);
    await alarmUntil(gm(), async () => Number(await runInDurableObject(gm(), (_i: Shard, st) => st.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_bcast_targets").one().n)) === 0, 10);
    // No push row left: the next publish collects the log up to the head.
    expect((await write("t:setRate", { base: "GBP", rate: 3 })).ok).toBe(true);
    await published();
    expect(await runInDurableObject(gm(), (_i: Shard, st) => Number(st.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_bcast_log").one().n))).toBe(0);
  });

  it("a boot check that could not read R2: status says `booted: false`, every other migration op refuses `not_booted` (review A-m2)", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const out = await runInDurableObject(gm(), async (i: Shard) => {
      const down = () => Promise.reject(new Error("r2 down"));
      const s = i as unknown as { publisherMemo: Publisher | null; driver: ConstructorParameters<typeof Publisher>[0]["db"] };
      s.publisherMemo = new Publisher({ bucket: { get: down, head: down, put: down, delete: down }, db: s.driver, manifest: () => cfg.schema.manifest });
      const r: unknown[] = [];
      for (const op of [{ status: true }, { pause: true }, { abort: true }, { verify: true }, { resume: true }] as const) r.push(await i.replicaMigration(op));
      return r;
    });
    expect(out[0]).toMatchObject({ ok: true, layout: "migrating", booted: false, paused: { refused: 0 } });
    for (const r of out.slice(1)) expect(r).toEqual({ ok: false, code: "not_booted", message: "global:main's boot check has not completed (r2 down): the layout is unknown, retry" });
    // The pause is kept (the abort was refused); a restart boots against R2 and the abort goes through.
    await deploy("migrating", shards);
    await published();
    expect((await admin("migration", { abort: true })).body.ok).toBe(true);
  });
  it("a new lineage started during resume's wait: `lineage_changed`, the pause kept; a verify and resume of the new one finish (review A-m3)", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    // R2 loses the head after the verify: the wait's first turn fails its CAS, the second boots into a new lineage.
    await env.EMBER_REPLICAS.delete(HEAD_KEY);
    const r = await admin("migration", { resume: true, lineage: h0.tl });
    expect(r).toMatchObject({ status: 409, body: { error: { code: "lineage_changed" } } });
    const h1 = JSON.parse(await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text()) as Head;
    expect(h1.layout).toBe("pull");
    expect(h1.tl).not.toEqual(h0.tl);
    expect(await meta()).toEqual([
      { k: "pub_layout", v: "pull" },
      { k: "rep_paused", v: expect.any(String) },
    ]);
    expect(r.body.error).toMatchObject({ message: expect.stringContaining("the layout is committed: the pause stays until a resume of a verified lineage") });
    expect((await write("t:setRate", { base: "USD", rate: 2 })).error?.code).toBe("Unavailable");
    // Committed: pause and abort are refused, verify is not (Mira on #370): the CLI's way on is verify, then resume.
    expect(await admin("migration", { pause: true })).toMatchObject({ status: 409, body: { error: { code: "layout_committed" } } });
    expect(await admin("migration", { abort: true })).toMatchObject({ status: 409, body: { error: { code: "layout_committed" } } });
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h1.tl });
    expect((await admin("migration", { resume: true, lineage: h1.tl })).body).toMatchObject({ ok: true, layout: "pull", lineage: h1.tl });
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
  });
  it("a lineage moved after the commit, then a restart before the resume: the boot keeps the pause; a verify and resume of the new lineage clear it (Gitar on #370)", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    await env.EMBER_REPLICAS.delete(HEAD_KEY);
    expect(await admin("migration", { resume: true, lineage: h0.tl })).toMatchObject({ status: 409, body: { error: { code: "lineage_changed" } } });
    const h1 = JSON.parse(await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text()) as Head;
    expect(h1).toMatchObject({ layout: "pull" });
    expect(h1.tl).not.toEqual(h0.tl);
    // global:main restarts (an eviction, a deploy) before the CLI verifies again: its boot reads h1, marked, of a
    // lineage nobody verified, and keeps the pause.
    await deploy("migrating", shards);
    expect(await published()).toMatchObject({ layout: "pull", tl: h1.tl });
    expect(await meta()).toEqual([
      { k: "pub_layout", v: "pull" },
      { k: "rep_paused", v: expect.any(String) },
    ]);
    expect((await admin("migration")).body).toMatchObject({ layout: "pull", booted: true, paused: { at: expect.any(Number) }, verified: h0.tl, lineage: h1.tl });
    expect((await write("t:setRate", { base: "USD", rate: 2 })).error?.code).toBe("Unavailable");
    // A resume of the old lineage is refused; the verify records the new one, and its resume clears the pause.
    expect(await admin("migration", { resume: true, lineage: h0.tl })).toMatchObject({ status: 409, body: { error: { code: "lineage_changed" } } });
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h1.tl });
    expect((await admin("migration")).body).toMatchObject({ verified: h1.tl });
    expect((await admin("migration", { resume: true, lineage: h1.tl })).body).toMatchObject({ ok: true, layout: "pull", lineage: h1.tl });
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
    expect((await write("t:setRate", { base: "USD", rate: 2 })).ok).toBe(true);
  });
  it("a restore of global:main to before the verify, after the migration: the boot re-commits and keeps the pause; the verify then resume the deploy's warning names clear it (Gitar on #370)", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect((await admin("migration", { resume: true, lineage: h0.tl })).body).toMatchObject({ ok: true, layout: "pull" });
    // The restored database: inside the pause, before the verify (no commit, no verified lineage).
    await runInDurableObject(gm(), (_i: Shard, st) => {
      st.storage.sql.exec("DELETE FROM _ember_bcast_meta WHERE k IN ('pub_layout', 'rep_verified')");
      st.storage.sql.exec("INSERT INTO _ember_bcast_meta (k, v) VALUES ('rep_paused', ?)", JSON.stringify({ at: 1, refused: 0 }));
    });
    await deploy("migrating", shards);
    expect(await published()).toMatchObject({ layout: "pull", tl: h0.tl });
    // The marked head re-commits the layout (D-73), but no verified lineage is recorded: the pause stays.
    expect(await meta()).toEqual([
      { k: "pub_layout", v: "pull" },
      { k: "rep_paused", v: expect.any(String) },
    ]);
    expect((await admin("migration")).body).toMatchObject({ layout: "pull", paused: { at: 1 }, verified: null });
    expect(await admin("migration", { resume: true })).toMatchObject({ status: 409, body: { error: { code: "not_verified" } } });
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect((await admin("migration", { resume: true })).body).toMatchObject({ ok: true, layout: "pull", lineage: h0.tl, paused: { at: 1 } });
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
    expect((await write("t:setRate", { base: "USD", rate: 2 })).ok).toBe(true);
  });
  it("a restore of global:main to before the pause, after the verify: resume refuses `not_paused`, nothing committed; a pause, verify and resume again finish (model I6 on #370)", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    // The restored database: before the pause (no pause, no verified lineage); a replicated write lands meanwhile.
    await runInDurableObject(gm(), (_i: Shard, st) => void st.storage.sql.exec("DELETE FROM _ember_bcast_meta WHERE k IN ('rep_paused', 'rep_verified')"));
    await deploy("migrating", shards);
    expect(await published()).toMatchObject({ tl: h0.tl });
    expect((await write("t:setRate", { base: "USD", rate: 2 })).ok).toBe(true);
    expect(await published()).toMatchObject({ tl: h0.tl }); // same lineage, a later seq: the CLI's lineage still matches
    // The restore took the verify with it: the CLI's lineage asserts a verify the runtime no longer holds.
    expect(await admin("migration", { resume: true, lineage: h0.tl })).toMatchObject({ status: 409, body: { error: { code: "not_verified" } } });
    // A verify needs no pause, but covers only the rows of its moment: without the pause, writes go on past it.
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect(await admin("migration", { resume: true, lineage: h0.tl })).toMatchObject({ status: 409, body: { error: { code: "not_paused" } } });
    expect(await meta()).toEqual([]);
    expect((await admin("migration")).body).toMatchObject({ paused: null, verified: h0.tl });
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect((await admin("migration", { resume: true, lineage: h0.tl })).body).toMatchObject({ ok: true, layout: "pull", lineage: h0.tl });
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
  });
  it("a verify does not outlive its run: the abort and a fresh pause drop `rep_verified`, a pause again while paused keeps it; a restore into the new run's pause before its verify keeps the pause (manager review and Gitar on #370)", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect((await admin("migration", { pause: true })).body.ok).toBe(true); // already paused: the record stays
    expect((await admin("migration")).body).toMatchObject({ paused: { at: expect.any(Number) }, verified: h0.tl });
    expect((await admin("migration", { abort: true })).body.ok).toBe(true);
    expect((await admin("migration")).body).toMatchObject({ paused: null, verified: null });
    // The abort's redeploy (push), writes for a while, then a new run's pause and deploy: the lineage has not moved.
    await deploy(null, shards);
    expect((await write("t:setRate", { base: "USD", rate: 2 })).ok).toBe(true);
    await pushed(shards, ["EUR=1", "USD=2"]);
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    expect((await admin("migration")).body).toMatchObject({ paused: { at: expect.any(Number) }, verified: null });
    // The restore point used below: global:main's migration meta right after the new run's pause, before its verify.
    const metaRows = (st: DurableObjectState) => st.storage.sql.exec("SELECT k, v FROM _ember_bcast_meta WHERE k IN ('pub_layout', 'rep_paused', 'rep_verified') ORDER BY k").toArray();
    const point = await runInDurableObject(gm(), (_i: Shard, st) => metaRows(st));
    expect(point).toEqual([{ k: "rep_paused", v: expect.any(String) }]);
    await deploy("migrating", shards);
    expect(await published()).toMatchObject({ tl: h0.tl });
    // A resume without a lineage has no verify of this run to resume on: refused, nothing committed.
    expect(await admin("migration", { resume: true })).toMatchObject({ status: 409, body: { error: { code: "not_verified" } } });
    expect(await meta()).toEqual([{ k: "rep_paused", v: expect.any(String) }]);
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect((await admin("migration", { resume: true })).body).toMatchObject({ ok: true, layout: "pull", lineage: h0.tl });
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
    // A restore of global:main to that point after the commit: the aborted run's verify does not come back with it,
    // so the boot re-commits on the marked head and keeps the pause until a verify and a resume.
    await runInDurableObject(gm(), (_i: Shard, st) => {
      st.storage.sql.exec("DELETE FROM _ember_bcast_meta WHERE k IN ('pub_layout', 'rep_paused', 'rep_verified')");
      for (const r of point) st.storage.sql.exec("INSERT INTO _ember_bcast_meta (k, v) VALUES (?, ?)", r.k, r.v);
    });
    await deploy("migrating", shards);
    expect(await published()).toMatchObject({ layout: "pull", tl: h0.tl });
    expect(await meta()).toEqual([
      { k: "pub_layout", v: "pull" },
      { k: "rep_paused", v: expect.any(String) },
    ]);
    expect((await admin("migration")).body).toMatchObject({ layout: "pull", verified: null });
    expect(await admin("migration", { resume: true })).toMatchObject({ status: 409, body: { error: { code: "not_verified" } } });
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect((await admin("migration", { resume: true })).body).toMatchObject({ ok: true, layout: "pull", lineage: h0.tl });
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
  });
  it("the CLI's lineage asserts the record, never stands in for it: after a fresh pause with no verify, a resume of the old run's lineage refuses `not_verified`, nothing committed (Gitar on #370)", async () => {
    const shards = await pushEnvironment();
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    await deploy("migrating", shards);
    const h0 = await published();
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    // A restore of global:main to before the pause; a replicated write lands; the CLI's resume answers `not_paused`,
    // the CLI pauses again (a fresh pause) and crashes before saving its step: `--resume` sends the old run's lineage.
    await runInDurableObject(gm(), (_i: Shard, st) => void st.storage.sql.exec("DELETE FROM _ember_bcast_meta WHERE k IN ('rep_paused', 'rep_verified')"));
    await deploy("migrating", shards);
    expect((await write("t:setRate", { base: "USD", rate: 2 })).ok).toBe(true);
    expect(await published()).toMatchObject({ tl: h0.tl }); // the lineage has not moved: only the record tells
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    expect((await admin("migration")).body).toMatchObject({ paused: { at: expect.any(Number) }, verified: null, lineage: h0.tl });
    const r = await admin("migration", { resume: true, lineage: h0.tl });
    expect(r).toMatchObject({ status: 409, body: { error: { code: "not_verified" } } });
    expect(await meta()).toEqual([{ k: "rep_paused", v: expect.any(String) }]);
    expect(JSON.parse(await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text())).not.toHaveProperty("layout");
    expect((await write("t:setRate", { base: "GBP", rate: 3 })).error?.code).toBe("Unavailable");
    // Another lineage than the recorded one is refused the same way; the verify of this pause, then its resume, finish.
    expect((await admin("migration/verify", {})).body).toMatchObject({ ready: true, match: true, lineage: h0.tl });
    expect(await admin("migration", { resume: true, lineage: [h0.tl[0] + 1, h0.tl[1]] })).toMatchObject({ status: 409, body: { error: { code: "not_verified", message: expect.stringContaining("is not the verified") } } });
    expect((await admin("migration", { resume: true, lineage: h0.tl })).body).toMatchObject({ ok: true, layout: "pull", lineage: h0.tl });
    expect(await meta()).toEqual([{ k: "pub_layout", v: "pull" }]);
  });
});

describe("ember import into a replicated table (#371)", () => {
  it("push: an import's documents and deletes enter the log and reach every target; a non-replicated import logs nothing", async () => {
    const shards = await pushEnvironment();
    expect((await importApi("begin", { shard: "global:main", tables: ["rates", "notes"] })).body.ok).toBe(true);
    // A table that is not replicated: written as before, nothing logged.
    const seq0 = await logSeq();
    const notes = await importApi("batch", { shard: "global:main", table: "notes", docs: [{ _id: makeId("notes", Date.now(), rnd), _creationTime: Date.now(), body: "imported" }] });
    expect(notes).toMatchObject({ status: 200, body: { ok: true, value: { written: 1, invalid: [], deleted: 0 } } });
    expect(await q<number>("global:main", "t:notes")).toBe(1);
    expect(await logSeq()).toBe(seq0);

    const [usd, chf] = [rate("USD", 2), rate("CHF", 5)];
    const r = await importApi("batch", { shard: "global:main", table: "rates", docs: [usd, chf] });
    expect(r).toMatchObject({ status: 200, body: { ok: true, value: { written: 2, invalid: [], deleted: 0 } } });
    expect(await logSeq()).toBe(seq0 + 2); // one log row per document, as a commit's changes
    await pushed(shards, ["CHF=5", "EUR=1", "USD=2"]);
    // An import's update and delete (delta mode) are delivered the same way; a document sent again unchanged logs nothing.
    expect((await importApi("batch", { shard: "global:main", table: "rates", docs: [usd, { ...chf, rate: 6 }], deletes: [] })).body.ok).toBe(true);
    expect(await logSeq()).toBe(seq0 + 3);
    expect((await importApi("batch", { shard: "global:main", table: "rates", deletes: [usd._id] })).body).toMatchObject({ ok: true, value: { deleted: 1 } });
    expect(await logSeq()).toBe(seq0 + 4);
    await pushed(shards, ["CHF=6", "EUR=1"]);
  });

  it("push: a request of a plan with this table and another one: its documents reach every target, once (#223)", async () => {
    const shards = await pushEnvironment();
    const seq0 = await logSeq();
    const note = { _id: makeId("notes", Date.now(), rnd), _creationTime: Date.now(), body: "imported" };
    const load = () => importApi("load", { shard: "global:main", plan: "p", number: 1, tables: [{ table: "rates", docs: [rate("USD", 2), rate("CHF", 5)] }, { table: "notes", docs: [note] }] });
    for (let i = 0; i < 2; i++) expect((await load()).body).toMatchObject({ ok: true, value: { state: "applied", tables: [{ written: 2 }, { written: 1 }] } });
    expect(await logSeq()).toBe(seq0 + 2);
    await pushed(shards, ["CHF=5", "EUR=1", "USD=2"]);
    // In a copy, and while the migration has these tables paused, nothing of the request is written.
    const team = shards[0]!;
    expect((await importApi("load", { shard: team, plan: "p", number: 1, tables: [{ table: "notes", docs: [note] }, { table: "rates", docs: [rate("GBP", 3)] }] })).body).toMatchObject({ ok: false, error: { code: "ReadOnlyTable" } });
    expect((await admin("migration", { pause: true })).body.ok).toBe(true);
    expect((await importApi("load", { shard: "global:main", plan: "p", number: 2, tables: [{ table: "notes", docs: [{ ...note, _id: makeId("notes", Date.now(), rnd) }] }, { table: "rates", docs: [rate("GBP", 3)] }] })).body).toMatchObject({ ok: false, error: { code: "Unavailable" } });
    expect([await q<number>("global:main", "t:notes"), await q<number>(team, "t:notes"), await logSeq()]).toEqual([1, 0, seq0 + 2]);
  });

  it("push: one call with documents and deletes logs both parts (two transactions) and delivers them", async () => {
    const shards = await pushEnvironment();
    expect((await importApi("begin", { shard: "global:main", tables: ["rates"] })).body.ok).toBe(true);
    const usd = rate("USD", 2);
    expect((await importApi("batch", { shard: "global:main", table: "rates", docs: [usd] })).body.ok).toBe(true);
    await pushed(shards, ["EUR=1", "USD=2"]);
    const seq0 = await logSeq();
    const r = await importApi("batch", { shard: "global:main", table: "rates", docs: [rate("GBP", 3)], deletes: [usd._id] });
    expect(r.body).toMatchObject({ ok: true, value: { written: 1, deleted: 1 } });
    expect(await logSeq()).toBe(seq0 + 2);
    await pushed(shards, ["EUR=1", "GBP=3"]);
  });

  it("pull: an import's documents are published as a delta of the group (no new snapshot) and every target pulls them", async () => {
    const shards = await pullEnvironment();
    const h0 = await published();
    const g0 = Object.values(h0.groups)[0]!;
    expect((await importApi("begin", { shard: "global:main", tables: ["rates"] })).body.ok).toBe(true);
    const usd = rate("USD", 2);
    expect((await importApi("batch", { shard: "global:main", table: "rates", docs: [usd, rate("CHF", 5)] })).body).toMatchObject({ ok: true, value: { written: 2 } });
    const h1 = await published();
    const g1 = Object.values(h1.groups)[0]!;
    expect(g1.seq).toBeGreaterThan(g0.seq);
    expect(g1.base).toBe(g0.base); // the log's normal path: a delta, not the next snapshot
    fake += STALENESS_MS;
    for (const s of shards) {
      expect(await q<string[]>(s, "t:rates")).toEqual(["CHF=5", "EUR=1", "USD=2"]);
      expect(await held(s)).toContainEqual({ source: "global:main#pull", seq: g1.seq });
    }
    expect((await importApi("batch", { shard: "global:main", table: "rates", deletes: [usd._id] })).body).toMatchObject({ ok: true, value: { deleted: 1 } });
    const h2 = await published();
    expect(Object.values(h2.groups)[0]!.base).toBe(g0.base);
    fake += STALENESS_MS;
    for (const s of shards) expect(await q<string[]>(s, "t:rates")).toEqual(["CHF=5", "EUR=1"]);
  });

  it("pull: an import batch that would grow a group past the cap fails whole with LimitExceeded, as a commit does", async () => {
    replicasTest.maxRows = 2;
    try {
      await pullEnvironment(); // the publisher reads the knob when global:main starts
      expect((await importApi("begin", { shard: "global:main", tables: ["rates"] })).body.ok).toBe(true);
      const seq0 = await logSeq();
      const over = await importApi("batch", { shard: "global:main", table: "rates", docs: [rate("USD", 2), rate("CHF", 5)] });
      expect(over.body).toMatchObject({ ok: false, error: { code: "LimitExceeded", message: expect.stringContaining("above the pull layout's cap of 2 rows") } });
      expect(await q<string[]>("global:main", "t:rates")).toEqual(["EUR=1"]);
      expect(await logSeq()).toBe(seq0);
      expect((await importApi("batch", { shard: "global:main", table: "rates", docs: [rate("USD", 2)] })).body).toMatchObject({ ok: true, value: { written: 1 } });
      expect(await logSeq()).toBe(seq0 + 1);
    } finally {
      delete replicasTest.maxRows;
    }
  });

  it("the migration's pause refuses an import into a replicated table whole (nothing written, counted); others go on", async () => {
    const shards = await pushEnvironment();
    expect((await importApi("begin", { shard: "global:main", tables: ["rates", "notes"] })).body.ok).toBe(true);
    const kept = rate("GBP", 3);
    expect((await importApi("batch", { shard: "global:main", table: "rates", docs: [kept] })).body.ok).toBe(true);
    await pushed(shards, ["EUR=1", "GBP=3"]);
    expect((await admin("migration", { pause: true })).body).toMatchObject({ ok: true, paused: { refused: 0 } });
    const seq0 = await logSeq();
    const refused = await importApi("batch", { shard: "global:main", table: "rates", docs: [rate("USD", 2)] });
    expect(refused.body).toEqual({ ok: false, error: { code: "Unavailable", message: expect.stringMatching(/^ember: replicated tables are paused for `ember replicas migrate`/) } });
    const del = await importApi("batch", { shard: "global:main", table: "rates", deletes: [kept._id] });
    expect(del.body).toMatchObject({ ok: false, error: { code: "Unavailable" } });
    expect(await q<string[]>("global:main", "t:rates")).toEqual(["EUR=1", "GBP=3"]);
    expect(await logSeq()).toBe(seq0);
    expect((await admin("migration")).body).toMatchObject({ paused: { refused: 2 } });
    // One call with documents and deletes: the documents' transaction is refused first, so the call ends there (the
    // deletes never run): nothing written, nothing logged, one refusal counted.
    const both = await importApi("batch", { shard: "global:main", table: "rates", docs: [rate("USD", 2)], deletes: [kept._id] });
    expect(both.body).toMatchObject({ ok: false, error: { code: "Unavailable" } });
    expect(await q<string[]>("global:main", "t:rates")).toEqual(["EUR=1", "GBP=3"]);
    expect(await logSeq()).toBe(seq0);
    expect((await admin("migration")).body).toMatchObject({ paused: { refused: 3 } });
    // A table that is not replicated imports during the pause.
    expect((await importApi("batch", { shard: "global:main", table: "notes", docs: [{ _id: makeId("notes", Date.now(), rnd), _creationTime: Date.now(), body: "n" }] })).body).toMatchObject({ ok: true, value: { written: 1 } });
    // Once the pause ends the same batch imports and reaches every target.
    expect((await admin("migration", { abort: true })).body.ok).toBe(true);
    expect((await importApi("batch", { shard: "global:main", table: "rates", docs: [rate("USD", 2)] })).body).toMatchObject({ ok: true, value: { written: 1 } });
    await pushed(shards, ["EUR=1", "GBP=3", "USD=2"]);
  });

  it("a batch into a copy is refused with nothing written (#456): on a shard that global:main sends the rows to, and into a replica table on any shard", async () => {
    const [shard] = await pushEnvironment();
    const team = shard!;
    // The same environment with a replica table; no source sends it anything here.
    worker = createEmberWorker({ ...cfg, replicas: { tables: [{ name: "auth:member", source: "auth", idType: "string", fields: [{ name: "role", type: "string", optional: false }] }] } });
    for (const s of ["global:main", team]) await evictDurableObject(stub(s));
    expect(await q<string[]>(team, "t:rates")).toEqual(["EUR=1"]);
    const all = (s: string) =>
      runInDurableObject(stub(s), (_i: Shard, st) => ({
        rates: st.storage.sql.exec(`SELECT * FROM "rates"`).toArray(),
        member: st.storage.sql.exec(`SELECT * FROM "auth:member"`).toArray(),
        meta: st.storage.sql.exec(`SELECT "key", "value" FROM "_ember_meta" WHERE "key" IN ('foreign_ids', 'classic_tables', 'import_touched')`).toArray(),
      }));
    const before = { [team]: await all(team), "global:main": await all("global:main") };
    const [copied] = before[team]!.rates as Array<{ _id: string }>;
    const member = { _id: makeId("auth:member", Date.now(), rnd), _creationTime: Date.now(), id: "m1", role: "owner" };
    const foreignIds = { convex: { 10061: "rates" } };
    for (const [s, table, why, body] of [
      [team, "rates", `rates is a replicated table: import it in global:main, which sends its rows to the other shards; in ${team} it is a copy`, { docs: [rate("USD", 2)], deletes: [copied!._id] }],
      [team, "auth:member", "auth:member is a replica table: its rows come from its source, and are not imported", { docs: [member] }],
      ["global:main", "auth:member", "auth:member is a replica table: its rows come from its source, and are not imported", { docs: [member] }],
    ] as const) {
      const refused = { status: 403, body: { ok: false, error: { code: "ReadOnlyTable", message: why } } };
      // The due indexes wait up to 15 minutes for an import's next call: a refused one is no import.
      const hold = await runInDurableObject(stub(s), (i: Shard) => vi.spyOn((i as unknown as { due: { holdForImport(now: number): void } }).due, "holdForImport"));
      expect(await importApi("begin", { shard: s, tables: [table], foreignIds })).toEqual(refused);
      // An import that an earlier version of the runtime began goes on to its batches.
      expect(await importApi("batch", { shard: s, table, ...body })).toEqual(refused);
      expect(await importApi("batch", { shard: s, table, docs: body.docs, strict: true })).toEqual(refused);
      expect(await importApi("batch", { shard: s, table, deletes: [copied!._id] })).toEqual(refused);
      expect(await all(s)).toEqual(before[s]);
      expect(hold).not.toHaveBeenCalled();
      hold.mockRestore();
    }
    // The shard's own tables import as before, and the ids of its copies are known to it.
    expect((await importApi("begin", { shard: team, tables: ["notes"], foreignIds })).body.ok).toBe(true);
    expect((await importApi("batch", { shard: team, table: "notes", docs: [{ _id: makeId("notes", Date.now(), rnd), _creationTime: Date.now(), body: "n" }] })).body).toMatchObject({ ok: true, value: { written: 1 } });
    // What an export is told: the copy is not one of the shard's tables.
    const about = async (s: string) => ((await runInDurableObject(stub(s), (i: Shard) => i.importMeta(s))) as { value: { tables: Array<{ name: string }>; copies?: string[] } }).value;
    expect(await about(team)).toMatchObject({ tables: [{ name: "notes", rows: 1 }], copies: ["rates"] });
    expect(await about("global:main")).toMatchObject({ tables: [{ name: "notes", rows: 0 }, { name: "rates", rows: 1 }] });
    expect(await about("global:main")).not.toHaveProperty("copies");
  });
});
