// Targets pull `.replicated()` tables (#220 slice 2, docs/design/replicated-snapshots.md §6, §15, §16 "workerd"), under
// the replicated tables' test flag (the `replicas` project of vitest.config.ts) with Miniflare's R2 as `EMBER_REPLICAS`:
// `global:main` publishes (slice 1) and target shards check the head on their requests and on the live-subscription
// alarm (D-55), then apply deltas or switch to a snapshot through the applier. The pull's clock (`staleness`, `headTtl`,
// the backoff) is a fake one (`replicasTest.pullNow`), so every freshness bound below is exact, never a wall-clock
// threshold. The protocol's restores and losses over a fake R2: replicated-pull.test.ts.
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { action, defineSchema, defineShard, defineTable, dueArgs, internalMutation, makeConvexId, mutation, query, unsafeRef, v, type ActionCtx, type MutationCtx, type QueryCtx, type ReplicaStatus } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { encodeObject, HEAD_KEY, REPLICAS_TEST_FLAG, replicasTest, type Head, type Publisher, type ReplicaBucket } from "../src/replicated-publish.ts";
import { FAILED_PREFIX } from "../src/pull-failures.ts";
import { HEAD_GET_TIMEOUT_MS, HEAD_TTL_MS, LOST_SLACK_MS, OBJECT_GET_TIMEOUT_MS, resetPullHeads, STALENESS_MS, type Puller } from "../src/replicated-pull.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { retire, runAlarm } from "./alarms.ts";
import { appWithoutScreens } from "./components-app.ts";
import { connect, hello, is, SOON } from "./helpers.ts";
import { config } from "./worker.ts";

const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
type Doc = Record<string, unknown> & { _id: string };
type Db = {
  insert(table: string, doc: Record<string, unknown>): string;
  patch(id: string, doc: Record<string, unknown>): void;
  delete(id: string): void;
  query(table: string): { collect(): Doc[] };
  replicaStatus(table: string): ReplicaStatus;
};
const db = (ctx: QueryCtx | MutationCtx) => ctx.db as unknown as Db;
const byBase = (ctx: MutationCtx, base: string) => db(ctx).query("rates").collect().find((r) => r.base === base);
/** The calls the stand-in Auth DO got (`t:command`, #235): how many commands each carried. */
const sent: number[] = [];
const cfg: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  auth: { ...base.auth!, commands: { apply: async (_env, _target, _source, batch) => (sent.push(batch.length), batch.map((c) => ({ id: c.id, ok: true as const }))) } },
  schema: defineSchema({
    shards: { team: defineShard({ key: v.string() }) },
    tables: { rates: defineTable({ base: v.string(), rate: v.number(), note: v.optional(v.id("notes")) }).replicated(), notes: defineTable({ body: v.string() }), tasks: defineTable({ at: v.number() }).index("by_at", ["at"]).due("at", unsafeRef<"mutation">("t:sweep")) },
  }),
  functions: {
    t: {
      setRate: mutation({
        args: { base: v.string(), rate: v.number(), note: v.optional(v.id("notes")) },
        handler: (ctx: MutationCtx, a: { base: string; rate: number }) => {
          const cur = byBase(ctx, a.base);
          if (cur) db(ctx).patch(cur._id, { rate: a.rate });
          else db(ctx).insert("rates", a);
        },
      }),
      delRate: mutation({ args: { base: v.string() }, handler: (ctx: MutationCtx, a: { base: string }) => db(ctx).delete(byBase(ctx, a.base)!._id) }),
      rates: query({ handler: (ctx: QueryCtx) => db(ctx).query("rates").collect().map((r) => `${String(r.base)}=${String(r.rate)}`).sort() }),
      status: query({ handler: (ctx: QueryCtx) => db(ctx).replicaStatus("rates") }),
      view: query({ handler: (ctx: QueryCtx) => ({ n: db(ctx).query("rates").collect().length, state: db(ctx).replicaStatus("rates").state }) }),
      notes: query({ handler: (ctx: QueryCtx) => db(ctx).query("notes").collect().length }),
      task: mutation({ args: { at: v.number() }, handler: (ctx: MutationCtx, a: { at: number }) => void db(ctx).insert("tasks", a) }),
      sweep: internalMutation({ args: dueArgs("tasks"), handler: (ctx, a) => a.ids.forEach((id) => db(ctx as MutationCtx).delete(id)) }),
      command: mutation({ args: {}, handler: (ctx: MutationCtx) => void ctx.authCommands.user.update([{ field: "id", value: "u1" }], { name: "n" }) }),
      note: mutation({ args: {}, handler: (ctx: MutationCtx) => void db(ctx).insert("notes", { body: "x" }) }),
      nothing: mutation({ args: {}, handler: () => null }),
      /** Touches `_files` and leaves nothing: the file is unknown. */
      dropFile: mutation({
        args: {},
        handler: (ctx: MutationCtx) => {
          try {
            ctx.storage.delete("missing" as never);
          } catch {
            // as an app that deletes a file twice
          }
        },
      }),
      /** Reads the replicated table only once there is a note. */
      ratesIfNoted: query({ handler: (ctx: QueryCtx) => (db(ctx).query("notes").collect().length ? db(ctx).query("rates").collect().length : -1) }),
      env: action({ handler: async (ctx: ActionCtx) => Object.keys(ctx.env as Record<string, unknown>).filter((k) => k.startsWith("EMBER_")).sort() }),
    },
  },
};

let worker: ReturnType<typeof createEmberWorker>;
const gm = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
const stub = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
let n = 0;
/** The shards of the test that runs. */
const targets: string[] = [];
const target = () => {
  const name = `team:pull-${Date.now()}-${n++}`;
  targets.push(name);
  return name;
};

/**
 * The pull's fake clock, frozen and moved only by the tests. It starts a day ahead of real time, so an alarm armed from
 * it (D-55) never fires by itself: a test runs it (`runAlarm`).
 */
let fake = Date.now() + 86_400_000;
const advance = (ms: number) => void (fake += ms);
const clock = () => fake;

/** The bucket targets read, wrapped: head GETs counted, and `failGets` makes every GET throw (an R2 outage). */
const r2 = { headGets: 0, objectGets: 0, failGets: false, holdHead: null as Promise<void> | null, onGet: null as ((key: string) => Promise<void>) | null };
const wrap = (b: ReplicaBucket): ReplicaBucket => ({
  get: async (key) => {
    if (key === HEAD_KEY) r2.headGets++;
    else r2.objectGets++;
    if (key === HEAD_KEY && r2.holdHead) await r2.holdHead;
    await r2.onGet?.(key);
    if (r2.failGets) throw new Error("r2: 503 service unavailable");
    return b.get(key);
  },
  head: (key) => b.head(key),
  put: (key, value, o) => b.put(key, value, o),
  delete: (keys) => b.delete(keys),
});

async function write(fn: string, args: unknown): Promise<void> {
  expect(await gm().mutation("global:main", fn, args, null)).toMatchObject({ ok: true });
}
/**
 * Drives global:main's publisher until it has published everything (its log is collected only up to a published head):
 * each turn awaited inside the object, a turn its alarm began joined (`turn()` is single-flight). Bounded by a count of
 * turns, never by time; a failure says the state it last saw.
 */
async function published(): Promise<Head> {
  let last: { publisher: boolean; nextAt?: number | null; lastError?: string | null; log?: number } | null = null;
  for (let n = 0; n < 10; n++) {
    last = await runInDurableObject(gm(), async (inst: Shard, st) => {
      const p = (inst as unknown as { publisher: Publisher | null }).publisher;
      if (!p) return { publisher: false };
      await p.turn();
      const hasLog = st.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_ember_bcast_log'").one().n === 1;
      const log = hasLog ? Number(st.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_bcast_log").one().n) : 0;
      return { publisher: true, nextAt: p.nextAt(), lastError: p.lastError, log };
    });
    if (last.publisher && last.log === 0 && last.lastError === null && (last.nextAt === null || last.nextAt! > Date.now() + 1_000)) {
      const o = await env.EMBER_REPLICAS.get(HEAD_KEY);
      if (o) return JSON.parse(await o.text()) as Head;
    }
  }
  throw new Error(`global:main never settled after 10 turns: ${JSON.stringify(last)}`);
}
/** A head of another lineage than `h`: its snapshot has one row, which the applier refuses or takes. `sameIsolate`: what the isolate's shards share stays. */
async function publishRow(h: Head, nonce: string, id: string, sameIsolate = false): Promise<void> {
  const [g, e] = Object.entries(h.groups)[0]!;
  const enc = await encodeObject(`{"t":"rates","id":${JSON.stringify(id)},"op":"upsert","doc":{"_id":${JSON.stringify(id)},"base":"NEW","rate":0}}`);
  const key = `rep/v1/test/${nonce}.ndjson.gz`;
  await env.EMBER_REPLICAS.put(key, enc.body);
  const head: Head = { ...h, tl: [h.tl[0] + 1, nonce], groups: { [g]: { ...e, seq: 1, base: 1, retainFrom: 1, older: [], deltas: [], snap: { seq: 1, rows: 1, chunks: [{ key, bytes: enc.body.length, sha256: enc.sha256 }] } } } };
  await env.EMBER_REPLICAS.put(HEAD_KEY, JSON.stringify(head));
  if (!sameIsolate) resetPullHeads();
}
const groupSeq = (h: Head) => Object.values(h.groups)[0]!.seq;
const q = async <T>(shard: string, fn: string): Promise<T> => {
  const out = (await stub(shard).query(shard, fn, {}, null)) as { ok: boolean; value?: T };
  expect(out.ok).toBe(true);
  return out.value as T;
};
const puller = (shard: string) =>
  runInDurableObject(stub(shard), (i: Shard) => {
    const p = (i as unknown as { pullerMemo?: Puller | null }).pullerMemo;
    return p ? { checkedAt: p.checkedAt, stats: { ...p.stats }, dueAt: p.dueAt() } : null;
  });
/** Until the target has no check running: the running check's own promise awaited inside the object, no polling. */
async function idle(shard: string): Promise<void> {
  await runInDurableObject(stub(shard), async (inst: Shard) => {
    const p = inst as unknown as { pullerMemo: { running: { p: Promise<void> } | null } };
    for (let n = 0; n < 10 && p.pullerMemo.running; n++) await p.pullerMemo.running.p;
    if (p.pullerMemo.running) throw new Error("the pull kept running after 10 checks");
  });
}

beforeAll(async () => {
  worker = createEmberWorker(cfg);
  replicasTest.debounceMs = 0;
  replicasTest.pullNow = clock;
  replicasTest.pullBucket = wrap;
  replicasTest.waitMs = 10_000; // a request waits for its check (deterministic); the background case lowers it
  await evictDurableObject(gm()).catch(() => undefined);
  let page: R2Objects | null = null;
  do {
    page = await env.EMBER_REPLICAS.list(page?.truncated ? { cursor: page.cursor } : {});
    if (page.objects.length) await env.EMBER_REPLICAS.delete(page.objects.map((o) => o.key));
  } while (page.truncated);
  await write("t:setRate", { base: "EUR", rate: 1 });
  await published();
});
beforeEach(async () => {
  // An alarm turn is a request too, which checks the head: one that the test before left would fill the memo that this test empties.
  await Promise.all(targets.splice(0).map((name) => retire(stub(name))));
  // `global:main` may be gone after a long test. Its boot check is made here: by itself it would come at a test's first call, find the
  // head that the test put in the place of its own, and start a new lineage.
  await published();
  resetPullHeads();
  Object.assign(r2, { headGets: 0, objectGets: 0, failGets: false, onGet: null });
  replicasTest.waitMs = 10_000;
  delete replicasTest.beforePullApply;
  // Past every memo of an earlier test.
  advance(STALENESS_MS + HEAD_TTL_MS);
});
afterAll(async () => {
  for (const k of Object.keys(replicasTest)) delete replicasTest[k as keyof typeof replicasTest];
  resetPullHeads();
  setEmberConfig(config);
});

describe("targets pull under the test flag", () => {
  it("`import/hash?pull=1` (#456): an idle shard, which no request makes check, asks its source first; false when it cannot", async () => {
    const t = target();
    const hash = async (shard: string, pull: boolean) => {
      const res = await worker.fetch!(
        new Request(`https://x/api/_ember/import/hash?${new URLSearchParams({ shard, table: "rates", ...(pull ? { pull: "1" } : {}) })}`, { headers: { authorization: `Bearer ${String((env as unknown as { EMBER_ADMIN_TOKEN: string }).EMBER_ADMIN_TOKEN)}` } }) as never,
        env as never,
        createExecutionContext(),
      );
      return ((await res.json()) as { value: { count: number; sum: string; checked?: boolean } }).value;
    };
    await write("t:setRate", { base: "GONE", rate: 9 });
    await published();
    expect(await q(t, "t:rates")).toContain("GONE=9");
    await write("t:delRate", { base: "GONE" });
    await published();
    advance(HEAD_TTL_MS); // within the shard's staleness: a request would not check either
    const source = await hash("global:main", true);
    // The source has no copy to check.
    expect(source).not.toHaveProperty("checked");
    const before = await hash(t, false);
    expect(before.count).toBe(source.count + 1);
    expect(before).not.toHaveProperty("checked");
    r2.failGets = true;
    resetPullHeads();
    expect(await hash(t, true)).toEqual({ ...before, checked: false });
    r2.failGets = false;
    resetPullHeads();
    expect(await hash(t, true)).toEqual({ ...source, checked: true });
  });

  it("a row whose id a shard knows as another table's (#803): its copy, and the rows after it, arrive by a snapshot and by a catch-up", async () => {
    const begin = async (shard: string) => {
      const post = (path: string, body: unknown) =>
        worker.fetch!(
          new Request(`https://x/api/_ember/import/${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", authorization: `Bearer ${String((env as unknown as { EMBER_ADMIN_TOKEN: string }).EMBER_ADMIN_TOKEN)}` } }) as never,
          env as never,
          createExecutionContext(),
        );
      expect((await post("begin", { shard, foreignIds: { convex: { 10002: "notes", 10003: "tasks" } }, tables: ["notes"] })).status).toBe(200);
      expect((await post("finish", { shard })).status).toBe(200);
    };
    const t = target();
    await begin(t);
    expect(await q(t, "t:rates")).toContain("EUR=1");
    await write("t:setRate", { base: "WRONG", rate: 1, note: makeConvexId(10_003) });
    await write("t:setRate", { base: "AFTER", rate: 2 });
    await published();
    advance(STALENESS_MS);
    expect(await q(t, "t:rates")).toEqual(expect.arrayContaining(["AFTER=2", "WRONG=1"]));
    const later = target();
    await begin(later);
    expect(await q(later, "t:rates")).toEqual(expect.arrayContaining(["AFTER=2", "WRONG=1"]));
    for (const base of ["WRONG", "AFTER"]) await write("t:delRate", { base });
    await published();
  });

  it("`resync { all }` (#811): a copy with a wrong row is replaced, up to date or behind; a right one stays right; each once, also after a restart", async () => {
    // What an import from before #456 could leave: a row that global:main does not have.
    await write("t:setRate", { base: "WRONG", rate: 1 });
    await published();
    const once = target();
    await q(once, "t:rates");
    const [row] = await runInDurableObject(stub(once), (_i, s) => s.storage.sql.exec("SELECT * FROM rates WHERE base = 'WRONG'").toArray());
    await write("t:delRate", { base: "WRONG" });
    await published();
    advance(STALENESS_MS + HEAD_TTL_MS);
    const plant = (t: string) =>
      runInDurableObject(stub(t), (_i, s) => void s.storage.sql.exec(`INSERT INTO rates (${Object.keys(row!).map((c) => `"${c}"`).join(", ")}) VALUES (${Object.keys(row!).map(() => "?").join(", ")})`, ...Object.values(row!)));
    const [current, behind, right] = [target(), target(), target()] as [string, string, string];
    const before = (await q<string[]>(current, "t:rates")).length;
    for (const t of [behind, right]) await q(t, "t:rates");
    for (const t of [current, behind]) await plant(t);
    const wrong = async (t: string) => (await q<string[]>(t, "t:rates")).filter((r) => r.startsWith("WRONG")).length;
    await write("t:setRate", { base: "RSN", rate: 1 });
    await published();
    advance(STALENESS_MS + HEAD_TTL_MS);
    // One of them is up to date with that write, and the wrong row stays.
    expect([await wrong(current), await q<string[]>(right, "t:rates")]).toEqual([1, expect.arrayContaining(["RSN=1"]) as string[]]);

    const reply = await worker.fetch!(
      new Request("https://x/api/_ember/replicas/resync", { method: "POST", body: JSON.stringify({ all: true, source: "global:main" }), headers: { authorization: `Bearer ${String((env as unknown as { EMBER_ADMIN_TOKEN: string }).EMBER_ADMIN_TOKEN)}`, "content-type": "application/json" } }) as never,
      env as never,
      createExecutionContext(),
    );
    expect(await reply.json()).toMatchObject({ ok: true, value: { "global:main": { ok: true, targets: null } } });
    await published();
    const switches = async (t: string) => (await puller(t))!.stats.switches;
    const was = await Promise.all([current, right].map(switches));
    advance(STALENESS_MS + HEAD_TTL_MS);
    for (const t of [current, behind, right]) {
      expect(await wrong(t), t).toBe(0);
      expect(await q<string[]>(t, "t:rates")).toHaveLength(before + 1);
      expect(await q(t, "t:status")).toMatchObject({ state: "ready" });
    }
    expect(await Promise.all([current, right].map(switches))).toEqual(was.map((x) => x + 1));
    // No more of it: neither at the next check nor in a new instance.
    advance(STALENESS_MS + HEAD_TTL_MS);
    await q(current, "t:rates");
    expect(await switches(current)).toBe(was[0]! + 1);
    await evictDurableObject(stub(current));
    await q(current, "t:rates");
    expect((await puller(current))!.stats).toMatchObject({ checks: 1, current: 1, switches: 0 });
    await write("t:delRate", { base: "RSN" });
    await published();
  });

  it("has the flag on", () => {
    expect(REPLICAS_TEST_FLAG).toBe(true);
  });

  it("first load: the first request waits for its check and sees the copy, `ready` at the group's version", async () => {
    const h = await published();
    const t = target();
    expect(await q(t, "t:rates")).toEqual(["EUR=1"]);
    const st = await q<ReplicaStatus>(t, "t:status");
    expect(st).toMatchObject({ state: "ready", seq: groupSeq(h) });
    // The pull row names the lineage and the group, in the mark's transaction.
    const rows = await runInDurableObject(stub(t), (_i: Shard, s) => s.storage.sql.exec(`SELECT source, seq, snapshot FROM _ember_replicas ORDER BY source`).toArray());
    expect(rows).toEqual([
      { source: "global:main", seq: groupSeq(h), snapshot: null },
      { source: "global:main#pull", seq: groupSeq(h), snapshot: expect.any(String) },
    ]);
    expect(JSON.parse(String(rows[1]!.snapshot))).toMatchObject({ tl: h.tl, g: Object.keys(h.groups)[0] });
    expect((await puller(t))!.stats).toMatchObject({ checks: 1, switches: 1 });
  });

  it("C2 (request): a write is seen by the first request at or after the last check + staleness, and not before", async () => {
    const t = target();
    await q(t, "t:rates");
    const { checkedAt } = (await puller(t))!;
    await write("t:setRate", { base: "USD", rate: 2 });
    const h = await published();
    // Within staleness: no check, the copy as it was.
    fake = checkedAt! + STALENESS_MS - 1;
    expect(await q(t, "t:rates")).toEqual(["EUR=1"]);
    expect((await puller(t))!.stats.checks).toBe(1);
    // At last check + staleness: a check, the head read from R2 (the memo is older than headTtl), the delta applied.
    fake = checkedAt! + STALENESS_MS;
    expect(await q(t, "t:rates")).toEqual(["EUR=1", "USD=2"]);
    expect(await q<ReplicaStatus>(t, "t:status")).toMatchObject({ state: "ready", seq: groupSeq(h) });
    expect((await puller(t))!.stats).toMatchObject({ checks: 2, switches: 1 });
  });

  it("C2 (headTtl): a check reads the isolate's memo while it is younger than headTtl, R2 from then on", async () => {
    const a = target();
    const b = target();
    await q(a, "t:rates"); // reads R2 at `checkedAt`: the isolate's memo
    const { checkedAt } = (await puller(a))!;
    expect(r2.headGets).toBe(1);
    await write("t:setRate", { base: "GBP", rate: 3 });
    await published();
    fake = checkedAt! + HEAD_TTL_MS - 1;
    expect(await q<string[]>(b, "t:rates")).not.toContain("GBP=3"); // b's first check: the memo, the head before the write
    expect(r2.headGets).toBe(1);
    const c = target();
    fake = checkedAt! + HEAD_TTL_MS;
    expect(await q<string[]>(c, "t:rates")).toContain("GBP=3");
    expect(r2.headGets).toBe(2);
  });

  it("D-r8 (caches.default): a cold isolate reads the colo's entry by the fill's read time; headTtl after the fill, R2", async () => {
    const a = target();
    await q(a, "t:status"); // the fill: R2, then the colo's entry
    const { checkedAt } = (await puller(a))!;
    expect(r2.headGets).toBe(1);
    await write("t:setRate", { base: "NOK", rate: 5 });
    await published();
    // A new isolate (no memo) 2.999 s after the fill's read: the entry, so the head from before the write.
    resetPullHeads();
    fake = checkedAt! + HEAD_TTL_MS - 1;
    expect(await q<string[]>(target(), "t:rates")).not.toContain("NOK=5");
    expect(r2.headGets).toBe(1);
    // Another, at headTtl after the fill's read: the entry's read time refuses it (whatever its `Expires`), R2.
    resetPullHeads();
    fake = checkedAt! + HEAD_TTL_MS;
    expect(await q<string[]>(target(), "t:rates")).toContain("NOK=5");
    expect(r2.headGets).toBe(2);
  });

  it("coalesced catch-up (D-r10): a row changed five times while idle is written once, in one applier call", async () => {
    const t = target();
    await q(t, "t:rates");
    const before = (await puller(t))!.stats;
    for (let i = 1; i <= 5; i++) await write("t:setRate", { base: "CHF", rate: i });
    await write("t:setRate", { base: "JPY", rate: 9 });
    await write("t:delRate", { base: "JPY" });
    const h = await published();
    advance(STALENESS_MS);
    expect(await q<string[]>(t, "t:rates")).toContain("CHF=5");
    const after = (await puller(t))!.stats;
    // CHF's last op and JPY's delete: two rows applied, whatever the number of writes.
    expect(after.applied - before.applied).toBe(2);
    expect(after.switches).toBe(before.switches);
    expect((await q<ReplicaStatus>(t, "t:status")).seq).toBe(groupSeq(h));
  });

  it("waitMs exceeded: the request runs on its copy (`pending`), the pull completes in the background", async () => {
    replicasTest.waitMs = 20;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const t = target();
    replicasTest.beforePullApply = async (shard) => {
      if (shard === t) await held;
    };
    expect(await q<ReplicaStatus>(t, "t:status")).toEqual({ state: "pending", seq: 0, updatedAt: null });
    expect(await q<string[]>(t, "t:rates")).toEqual([]);
    release();
    await idle(t);
    expect((await q<ReplicaStatus>(t, "t:status")).state).toBe("ready");
    expect((await puller(t))!.stats).toMatchObject({ checks: 1, switches: 1 });
  });

  it("a switch observed by concurrent queries is never partial: each sees no copy or the whole snapshot", async () => {
    for (let i = 0; i < 40; i++) await write("t:setRate", { base: `P${i}`, rate: i });
    await published();
    const total = (await q<string[]>(target(), "t:rates")).length;
    expect(total).toBeGreaterThanOrEqual(41);
    replicasTest.waitMs = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const t = target();
    replicasTest.beforePullApply = async (shard) => {
      if (shard === t) await held;
    };
    const views: Array<Promise<{ n: number; state: string }>> = [];
    for (let i = 0; i < 10; i++) views.push(q(t, "t:view"));
    await Promise.all(views.slice());
    release();
    for (let i = 0; i < 30; i++) views.push(q(t, "t:view"));
    await idle(t);
    views.push(q(t, "t:view"));
    const seen = await Promise.all(views);
    for (const v of seen) expect([{ n: 0, state: "pending" }, { n: total, state: "ready" }]).toContainEqual(v);
    expect(seen[0]).toEqual({ n: 0, state: "pending" });
    expect(seen.at(-1)).toEqual({ n: total, state: "ready" });
  });

  it("M3: a delta landing between the fetch and the apply drops the snapshot; the mark never moves back", async () => {
    const h = await published();
    const g = Object.keys(h.groups)[0]!;
    const t = target();
    const at = groupSeq(h);
    replicasTest.waitMs = 0; // a request that waited for the check would have it wait for itself: the delivery below is one
    replicasTest.beforePullApply = async (shard) => {
      if (shard !== t) return;
      // A second delivery path moves the mark past the fetched snapshot (the applier, in its own transaction).
      const id = await runInDurableObject(gm(), (_i: Shard, s) => String(s.storage.sql.exec("SELECT _id FROM rates LIMIT 1").one()._id));
      const out = await stub(t).mutation(t, "_ember:replicaApply", { source: "global:main", pull: { tl: h.tl, g, snapshot: { seq: at + 1, rows: [{ table: "rates", id, doc: { _id: id, base: "LATE", rate: 7 } }] }, prev: at + 1, rows: [] } }, null, true);
      expect(out).toMatchObject({ ok: true });
    };
    await q(t, "t:rates");
    await idle(t);
    expect(await q<string[]>(t, "t:rates")).toEqual(["LATE=7"]);
    expect((await q<ReplicaStatus>(t, "t:status")).seq).toBe(at + 1);
  });

  it("M8: a refused row in a switch aborts it whole; the copy is kept and the pull backs off", async () => {
    const t = target();
    await q(t, "t:rates");
    const before = await q<string[]>(t, "t:rates");
    const beforeStatus = await q<ReplicaStatus>(t, "t:status");
    // A head of a new lineage whose snapshot carries a good row and one the target refuses (not an id of `rates`).
    const orig = (await env.EMBER_REPLICAS.get(HEAD_KEY))!;
    const origText = await orig.text();
    const h = JSON.parse(origText) as Head;
    const [g, e] = Object.entries(h.groups)[0]!;
    const id = await runInDurableObject(gm(), (_i: Shard, s) => String(s.storage.sql.exec("SELECT _id FROM rates LIMIT 1").one()._id));
    const text = [`{"t":"rates","id":${JSON.stringify(id)},"op":"upsert","doc":{"_id":${JSON.stringify(id)},"base":"GOOD","rate":0}}`, `{"t":"rates","id":"notAnId","op":"upsert","doc":{"base":"BAD","rate":0}}`].join("\n");
    const enc = await encodeObject(text);
    await env.EMBER_REPLICAS.put("rep/v1/test/bad.ndjson.gz", enc.body);
    const bad: Head = { ...h, tl: [h.tl[0] + 1, "bad"], groups: { [g]: { ...e, seq: 1, base: 1, retainFrom: 1, older: [], deltas: [], snap: { seq: 1, rows: 2, chunks: [{ key: "rep/v1/test/bad.ndjson.gz", bytes: enc.body.length, sha256: enc.sha256 }] } } } };
    await env.EMBER_REPLICAS.put(HEAD_KEY, JSON.stringify(bad));
    try {
      advance(STALENESS_MS);
      expect(await q<string[]>(t, "t:rates")).toEqual(before);
      expect(await q<ReplicaStatus>(t, "t:status")).toEqual(beforeStatus);
      const p = (await puller(t))!;
      expect(p.stats.failures).toBe(1);
      // The next check after the backoff's first step (1 s), not at the next request.
      expect(p.dueAt).toBe(clock() + 1_000);
      expect(await q<string[]>(t, "t:rates")).toEqual(before);
      expect((await puller(t))!.stats.checks).toBe(p.stats.checks);
    } finally {
      // The same bytes again: the same etag, so global:main's next CAS still holds.
      await env.EMBER_REPLICAS.put(HEAD_KEY, origText);
      await env.EMBER_REPLICAS.delete("rep/v1/test/bad.ndjson.gz");
    }
  });

  it("a shard that cannot apply is seen in `GET replicas`, and waits, over restarts and kills, until it can (#812)", async () => {
    const t = target();
    let applies = 0;
    // (Before the shard has its puller.)
    replicasTest.beforePullApply = async (name) => void (name === t && applies++);
    await q(t, "t:rates");
    const failing = async (shard?: string) => {
      const res = await worker.fetch!(
        new Request(`https://x/api/_ember/replicas${shard ? `?shard=${encodeURIComponent(shard)}` : ""}`, { headers: { authorization: `Bearer ${String((env as unknown as { EMBER_ADMIN_TOKEN: string }).EMBER_ADMIN_TOKEN)}` } }) as never,
        env as never,
        createExecutionContext(),
      );
      return ((await res.json()) as { sources: Record<string, { failing?: { count: number; shards: Array<Record<string, unknown>> } }> }).sources["global:main"]!.failing!;
    };
    const none = { count: 0, more: false, shards: [] };
    // (What the refused switches of other tests left.)
    for (const o of (await env.EMBER_REPLICAS.list({ prefix: FAILED_PREFIX })).objects) await env.EMBER_REPLICAS.delete(o.key);
    expect(await failing()).toEqual(none);
    const before = await q<string[]>(t, "t:rates");
    const has = (await q<ReplicaStatus>(t, "t:status")).seq;
    const origText = await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text();
    const h = JSON.parse(origText) as Head;
    const publish = (nonce: string, id: string) => publishRow(h, nonce, id);
    const good = await runInDurableObject(gm(), (_i: Shard, s) => String(s.storage.sql.exec("SELECT _id FROM rates LIMIT 1").one()._id));
    try {
      applies = 0;
      await publish("bad", "notAnId");
      const since = clock() + STALENESS_MS;
      advance(STALENESS_MS);
      expect(await q<string[]>(t, "t:rates")).toEqual(before);
      const entry = { shard: t, since, at: since, failures: 1, held: { tl: h.tl, seq: has }, wants: { tl: [h.tl[0] + 1, "bad"], seq: 1 }, nextAt: since + 1_000 };
      expect(await failing()).toMatchObject({ count: 1, shards: [entry] });
      expect(await failing(t)).toMatchObject({ count: 1, shards: [entry] });
      expect(await failing("team:other")).toEqual(none);
      // The second try fails too: 2 s, which another instance keeps.
      advance(1_000);
      await q(t, "t:rates");
      expect(applies).toBe(2);
      await evictDurableObject(stub(t));
      advance(1_999);
      expect(await q<string[]>(t, "t:rates")).toEqual(before);
      expect(applies).toBe(2);
      advance(1);
      await q(t, "t:rates");
      expect(applies).toBe(3);

      // Another deploy of the same schema does not wait: its code may differ. (And this one again: it waits no longer than it did.)
      await evictDurableObject(stub(t));
      await runInDurableObject(stub(t), (i: Shard) => {
        const x = i as unknown as { env: object };
        x.env = { ...x.env, EMBER_VERSION: { id: "next-version" } };
      });
      await q(t, "t:rates");
      expect(applies).toBe(4);
      await evictDurableObject(stub(t));

      // Another snapshot is tried at once. The object dies in it: the next instance knows, and waits.
      await publish("kill", good);
      const trace = (s: DurableObjectState) => JSON.parse(String(s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'pull_fail'").toArray()[0]?.v ?? "null")) as { run?: { key: string }; error?: { code: string }; sw?: { tries: number } } | null;
      // What was there at each `sync` that ended.
      const synced: Array<ReturnType<typeof trace>> = [];
      await runInDurableObject(stub(t), (_i: Shard, s) => {
        const sync = s.storage.sync.bind(s.storage);
        Object.defineProperty(s.storage, "sync", { configurable: true, value: async () => (await sync(), synced.push(trace(s))) });
      });
      let beforeApply: typeof synced = [];
      replicasTest.beforePullApply = async (name) => {
        if (name !== t || applies++ !== 4) return;
        beforeApply = [...synced];
        await runInDurableObject(stub(t), (_i: Shard, s) => s.abort("killed (test)"));
      };
      advance(STALENESS_MS);
      await stub(t).query(t, "t:rates", {}, null).then(() => undefined, () => undefined);
      expect(applies).toBe(5);
      expect(beforeApply.at(-1)?.run?.key).toContain("/kill/");
      expect(await q<string[]>(t, "t:rates")).toEqual(before);
      expect(applies).toBe(5);
      expect(await runInDurableObject(stub(t), (_i: Shard, s) => JSON.parse(String(s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'pull_fail'").one().v)))).toMatchObject({ error: { code: "SwitchInterrupted" }, sw: { tries: 1 } });

      // Its wait over, it applies: nothing is left of it.
      advance(1_000);
      expect(await q<string[]>(t, "t:rates")).toEqual(["NEW=0"]);
      expect(await failing()).toEqual(none);
      expect(await runInDurableObject(stub(t), (_i: Shard, s) => s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'pull_fail'").toArray())).toEqual([]);

      // A restore brings back a state that does not know of the object which the shard wrote since.
      await publish("bad2", "notAnId");
      advance(STALENESS_MS);
      await q(t, "t:rates");
      expect(await failing()).toMatchObject({ count: 1 });
      await runInDurableObject(stub(t), (_i: Shard, s) => void s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'pull_fail'"));
      await evictDurableObject(stub(t));
      await publish("kill", good);
      await stub(t).restoreFinish(t, { nonce: "n1", instance: "gone", rows: [], undo: null, bookmark: "b", label: "test" } as never);
      advance(STALENESS_MS); // (the colo's cache still has the head before it)
      await q(t, "t:rates");
      expect(await failing()).toEqual(none);
    } finally {
      delete replicasTest.beforePullApply;
      await env.EMBER_REPLICAS.put(HEAD_KEY, origText);
      for (const x of ["bad", "kill", "bad2"]) await env.EMBER_REPLICAS.delete(`rep/v1/test/${x}.ndjson.gz`);
      resetPullHeads();
    }
  });

  it("a restored shard that asks for its copies of Better Auth's rows keeps what it pulled: no snapshot again", async () => {
    const t = target();
    await q(t, "t:rates");
    const marks = () => runInDurableObject(stub(t), (_i: Shard, s) => s.storage.sql.exec(`SELECT "source" FROM "_ember_replicas" ORDER BY "source"`).toArray().map((r) => r.source));
    expect(await marks()).toEqual(["global:main", "global:main#pull"]);
    const before = (await puller(t))!.stats.switches;
    await runInDurableObject(stub(t), async (i: Shard, s) => {
      s.storage.sql.exec(`INSERT INTO "_ember_replicas" ("source", "seq", "at", "snapshot") VALUES ('auth', 5, 1, NULL)`);
      // (This app has no Better Auth copies of its own.)
      vi.spyOn(i as unknown as { sourcesFor(name: string): string[] }, "sourcesFor").mockReturnValue(["auth"]);
      await i.restoreFinish(t, { nonce: "n1", instance: "gone", rows: [], undo: null, bookmark: "b", label: "test" } as never);
    });
    expect(await marks()).toEqual(["global:main", "global:main#pull"]);
    await write("t:setRate", { base: "KEPT", rate: 1 });
    await published();
    advance(STALENESS_MS);
    expect(await q<string[]>(t, "t:rates")).toContain("KEPT=1");
    expect((await puller(t))!.stats.switches).toBe(before);
  });

  it("`global:main` deletes the object of a shard that did not write it again for a day (#812)", async () => {
    await published();
    const key = `${FAILED_PREFIX}team/erased.json`;
    await env.EMBER_REPLICAS.put(key, "{}");
    const sweep = () => runInDurableObject(gm(), (i: Shard) => (i as unknown as { publisher: { hourly(): Promise<void> } }).publisher.hourly());
    await sweep();
    expect(await env.EMBER_REPLICAS.head(key)).not.toBeNull();
    const now = Date.now();
    const later = vi.spyOn(Date, "now").mockImplementation(() => now + 25 * 60 * 60_000);
    await sweep().finally(() => later.mockRestore());
    expect(await env.EMBER_REPLICAS.head(key)).toBeNull();
  });

  it("a shard that refuses its own schema tells nothing of its pulls: that has a report of its own (#812)", async () => {
    const t = target();
    await q(t, "t:rates");
    const mine = async () => (await env.EMBER_REPLICAS.list({ prefix: FAILED_PREFIX })).objects.length;
    const before = await mine();
    const origText = await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text();
    await publishRow(JSON.parse(origText) as Head, "refused", "notAnId");
    advance(STALENESS_MS);
    try {
      await runInDurableObject(stub(t), async (i: Shard, s) => {
        const x = i as unknown as { refused: unknown; puller: Puller };
        x.refused = { code: "SchemaError", message: "refused (test)" };
        const { failures } = x.puller.stats;
        await x.puller.check();
        expect(x.puller.stats.failures).toBe(failures + 1);
        expect(s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'pull_fail'").toArray()).toEqual([]);
        x.refused = null;
      });
      expect(await mine()).toBe(before);
    } finally {
      await env.EMBER_REPLICAS.put(HEAD_KEY, origText);
      await env.EMBER_REPLICAS.delete("rep/v1/test/refused.ndjson.gz");
      resetPullHeads();
    }
  });

  it("a failing R2: one head GET per isolate per backoff step, whatever the requests and targets (gotcha 10)", async () => {
    const ts = [target(), target(), target()];
    r2.failGets = true;
    for (let i = 0; i < 4; i++) for (const t of ts) expect(await q<string[]>(t, "t:rates")).toEqual([]);
    // Three targets each began one check (their first); the isolate read R2 once, the others met its backoff.
    expect(r2.headGets).toBe(1);
    for (const t of ts) expect((await puller(t))!.stats).toMatchObject({ checks: 1, failures: 1 });
    // Before the targets' backoff (1 s): no check. At it: each checks again, the isolate reads R2 once more.
    advance(999);
    for (const t of ts) await q(t, "t:rates");
    expect(r2.headGets).toBe(1);
    advance(1);
    for (const t of ts) await q(t, "t:rates");
    expect(r2.headGets).toBe(2);
    for (const t of ts) expect((await puller(t))!.stats).toMatchObject({ checks: 2, failures: 2 });
    // R2 back: after the second step (2 s), every target loads its copy with one more head GET.
    r2.failGets = false;
    advance(2_000);
    for (const t of ts) expect(await q<string[]>(t, "t:rates")).not.toEqual([]);
    expect(r2.headGets).toBe(3);
  });

  it("C4: 100 targets in one isolate read the head once within headTtl, staggered or as one burst", async () => {
    const staggered = Array.from({ length: 50 }, target);
    for (const t of staggered) await q(t, "t:status");
    expect(r2.headGets).toBe(1);
    resetPullHeads();
    r2.headGets = 0;
    advance(HEAD_TTL_MS);
    const burst = Array.from({ length: 50 }, target);
    await Promise.all(burst.map((t) => q(t, "t:status")));
    expect(r2.headGets).toBe(1);
    for (const t of [...staggered, ...burst]) expect((await q<ReplicaStatus>(t, "t:status")).state).toBe("ready");
  });

  it("D-55: a live subscription to a replicated table arms the alarm at the last check + staleness; its close disarms it", async () => {
    const t = target();
    const c = await connect(t);
    await hello(c);
    c.send({ t: "sub", qid: 1, fn: "t:rates", args: {} });
    await c.waitFor(is("snap", (m) => m.qid === 1));
    const armed = async () =>
      runInDurableObject(stub(t), async (i: Shard, s) => {
        const self = i as unknown as { pullerMemo: Puller; pullLive(p: Puller): boolean; alarmStats: { alarmArms: number } };
        const live = self.pullLive(self.pullerMemo);
        return { live, pullAt: self.pullerMemo.alarmAt(live), checkedAt: self.pullerMemo.checkedAt, alarm: await s.storage.getAlarm(), arms: self.alarmStats.alarmArms };
      });
    c.send({ t: "sub", qid: 3, fn: "t:view", args: {} });
    await c.waitFor(is("snap", (m) => m.qid === 3));
    const a = await armed();
    expect(a.live).toBe(true);
    // Every live function is recorded for after a hibernation, not only the first one found.
    const fns = await runInDurableObject(stub(t), (i: Shard) => JSON.parse((i as unknown as { getMeta(k: string): string | null }).getMeta("pull_fns") ?? "[]") as string[]);
    expect(fns.sort()).toEqual(["t:rates", "t:view"]);
    expect(a.pullAt).toBe(a.checkedAt! + STALENESS_MS);
    // The shard's alarm is the earliest of its candidates, the pull's among them.
    expect(a.alarm).not.toBeNull();
    expect(a.alarm!).toBeLessThanOrEqual(a.pullAt!);
    // A write while the shard serves nothing else: the alarm's check brings it to the subscriber.
    await write("t:setRate", { base: "SEK", rate: 4 });
    await published();
    advance(STALENESS_MS);
    await runAlarm(stub(t));
    await idle(t);
    await c.waitFor(is("patch", () => true));
    expect(await q<string[]>(t, "t:rates")).toContain("SEK=4");
    c.send({ t: "unsub", qid: 1 });
    c.send({ t: "unsub", qid: 3 });
    c.send({ t: "sub", qid: 2, fn: "t:notes", args: {} });
    await c.waitFor(is("snap", (m) => m.qid === 2));
    // A subscription to other tables only arms nothing.
    const b = await armed();
    expect(b.live).toBe(false);
    expect(b.pullAt).toBeNull();
    // The shard's other candidates (maintenance) remain: the alarm without a live pull, the baseline below.
    expect(b.alarm).not.toBe(b.checkedAt! + STALENESS_MS);
    // Live again: armed (the pull's time, capped at MAX_ALARM_AHEAD_MS of real time, the pull clock being a day ahead).
    c.send({ t: "sub", qid: 4, fn: "t:rates", args: {} });
    await c.waitFor(is("snap", (m) => m.qid === 4));
    const again = await armed();
    expect(again.pullAt).toBe(again.checkedAt! + STALENESS_MS);
    expect(again.alarm).not.toBeNull();
    // The socket closes (webSocketClose, run here as the runtime runs it on a client's close): the drop re-arms, the
    // pull's candidate is gone, the alarm is the baseline. (The pull clock runs a day ahead, so the pull's own time
    // never wins over the real-time candidates here.)
    const beforeClose = again.arms;
    await runInDurableObject(stub(t), async (i: Shard, st) => {
      for (const ws of st.getWebSockets()) await i.webSocketClose(ws, 1000, "bye");
    });
    const closed = await armed();
    expect(closed).toMatchObject({ live: false, pullAt: null, alarm: b.alarm });
    expect(closed.arms).toBeGreaterThan(beforeClose);
    // A broken socket (webSocketError, review A6) re-arms the same way.
    const d = await connect(t);
    await hello(d);
    d.send({ t: "sub", qid: 1, fn: "t:rates", args: {} });
    await d.waitFor(is("snap", (m) => m.qid === 1));
    const live = await armed();
    expect(live).toMatchObject({ live: true, pullAt: live.checkedAt! + STALENESS_MS });
    await runInDurableObject(stub(t), async (i: Shard, st) => {
      for (const ws of st.getWebSockets()) await i.webSocketError(ws);
    });
    const broken = await armed();
    expect(broken).toMatchObject({ live: false, pullAt: null, alarm: b.alarm });
    expect(broken.arms).toBeGreaterThan(live.arms);
    d.close();
  });

  // Review of #478, M1: a shard with a due binding arms at boot, before its puller exists (the first request makes it).
  it("a boot keeps the alarm of a live pull subscription, and only moves it earlier, for a due row", async () => {
    replicasTest.pullNow = undefined; // the pull's times on the real clock, so its alarm is the shard's earliest
    try {
      const t = target();
      const c = await connect(t);
      await hello(c);
      c.send({ t: "sub", qid: 1, fn: "t:rates", args: {} });
      await c.waitFor(is("snap", (m) => m.qid === 1));
      await idle(t);
      const alarm = () => runInDurableObject(stub(t), (_i: Shard, s) => s.storage.getAlarm());
      const pull = (await alarm())!;
      expect(pull - Date.now()).toBeLessThanOrEqual(STALENESS_MS);
      const boot = async () => {
        await evictDurableObject(stub(t));
        await (stub(t) as unknown as Shard).status(t); // boots the shard, makes no puller
        expect(await puller(t)).toBeNull();
        return alarm();
      };
      expect(await boot()).toBe(pull);
      // A due row after it: the same. One before it: the boot arms for it.
      const add = (at: number) => runInDurableObject(stub(t), (i: Shard) => i.mutation(t, "t:task", { at }, null));
      expect(await add(Date.now() + 600_000)).toMatchObject({ ok: true });
      await idle(t);
      const armed = (await alarm())!;
      expect(await boot()).toBe(armed);
      const soon = Date.now() + 8_000;
      expect(await add(soon)).toMatchObject({ ok: true });
      await idle(t);
      await runInDurableObject(stub(t), (_i: Shard, s) => s.storage.setAlarm(soon + 60_000));
      expect(await boot()).toBe(soon);
      // The arm walk's call, on an instance that made no puller either.
      await runInDurableObject(stub(t), (_i: Shard, s) => s.storage.setAlarm(Date.now() + 5_000));
      const kept = (await alarm())!;
      expect(await boot()).toBe(kept);
      expect(await (stub(t) as unknown as Shard).dueArm(t)).toMatchObject({ armed: soon, refused: null });
      expect(await puller(t)).toBeNull();
      expect(await alarm()).toBe(kept);
      c.close();
    } finally {
      replicasTest.pullNow = clock;
    }
  });

  // #482: a new instance that no request gave a puller does not know when the pull is due: it keeps the stored alarm.
  describe("the first arm of a new instance", () => {
    const DAY = 86_400_000;
    const alarm = (t: string) => runInDurableObject(stub(t), (_i: Shard, s) => s.storage.getAlarm());
    const rpc = (t: string) => stub(t) as unknown as Shard;
    /** A shard with a live subscription to `rates` (its alarm is the pull's), and what the RPCs below act on. */
    const subscribed = async () => {
      replicasTest.pullNow = undefined; // the pull's times on the real clock, so its alarm is the shard's earliest
      const t = target();
      const c = await connect(t);
      await hello(c);
      c.send({ t: "sub", qid: 1, fn: "t:rates", args: {} });
      await c.waitFor(is("snap", (m) => m.qid === 1));
      await idle(t);
      const { id: job } = await rpc(t).enqueueJob(t, { fn: "t:task", args: { at: 0 }, runAt: Date.now() + DAY });
      const { id: leased } = await rpc(t).enqueueJob(t, { fn: "t:env", args: {}, kind: "action", runAt: Date.now() + DAY });
      await runInDurableObject(stub(t), (_i, s) => s.storage.sql.exec("UPDATE _jobs SET state = 'claimed' WHERE job_id = ?", leased));
      const pull = (await alarm(t))!;
      expect(pull - Date.now()).toBeLessThanOrEqual(STALENESS_MS);
      return { t, c, pull, job: job!, leased: leased! };
    };
    afterEach(() => {
      replicasTest.pullNow = clock;
    });

    it.each([
      ["enqueueJob", (s: Shard, t: string) => s.enqueueJob(t, { fn: "t:task", args: { at: 0 }, runAt: Date.now() + DAY })],
      ["cancelJob", (s: Shard, t: string, o: { job: string }) => s.cancelJob(t, o.job)],
      ["settleActionJobs", (s: Shard, t: string, o: { leased: string }) => s.settleActionJobs(t, [{ jobId: o.leased, error: null }])],
    ])("%s keeps the pull's alarm, and so does the next arm of that instance", async (_name, call) => {
      const o = await subscribed();
      await evictDurableObject(stub(o.t));
      const jobs = () => runInDurableObject(stub(o.t), (_i, s) => JSON.stringify(s.storage.sql.exec("SELECT job_id, state FROM _jobs ORDER BY id").toArray()));
      const before = await jobs();
      await call(rpc(o.t), o.t, o);
      expect(await jobs()).not.toBe(before); // it did its work, so it armed
      expect(await puller(o.t)).toBeNull();
      expect(await alarm(o.t)).toBe(o.pull);
      await rpc(o.t).enqueueJob(o.t, { fn: "t:task", args: { at: 0 }, runAt: Date.now() + DAY });
      expect(await puller(o.t)).toBeNull();
      expect(await alarm(o.t)).toBe(o.pull);
      o.c.close();
    });

    it("a sooner job moves it earlier; cancelled, that alarm fires once and its turn arms the pull's again", async () => {
      const { t, c, pull } = await subscribed();
      await evictDurableObject(stub(t));
      const soon = pull - 5_000;
      const { id } = await rpc(t).enqueueJob(t, { fn: "t:task", args: { at: 0 }, runAt: soon });
      expect(await alarm(t)).toBe(soon);
      await evictDurableObject(stub(t));
      expect(await rpc(t).cancelJob(t, id!)).toBe(true);
      expect(await puller(t)).toBeNull();
      expect(await alarm(t)).toBe(soon);
      expect(await runAlarm(stub(t))).toBe(true);
      await idle(t);
      expect((await alarm(t))!).toBeGreaterThanOrEqual(pull);
      expect((await alarm(t))! - Date.now()).toBeLessThanOrEqual(STALENESS_MS);
      c.close();
    });

    it("without a live subscription nothing is kept: the alarm of a cancelled job goes at once", async () => {
      replicasTest.pullNow = undefined;
      const t = target();
      expect(await q<string[]>(t, "t:rates")).toBeDefined();
      const soon = Date.now() + 60_000;
      const { id } = await rpc(t).enqueueJob(t, { fn: "t:task", args: { at: 0 }, runAt: soon });
      expect(await alarm(t)).toBe(soon);
      await evictDurableObject(stub(t));
      expect(await rpc(t).cancelJob(t, id!)).toBe(true);
      expect(await puller(t)).toBeNull();
      expect((await alarm(t)) ?? Infinity).toBeGreaterThan(soon);
    });

    /** Runs `f` on a new instance while R2 holds every head read: its check does not end before `f` does. */
    const checking = async (t: string, waitMs: number, f: () => Promise<void>) => {
      await evictDurableObject(stub(t));
      resetPullHeads();
      let release!: () => void;
      r2.holdHead = new Promise((resolve) => (release = resolve));
      const before = { waitMs: replicasTest.waitMs, pullCache: replicasTest.pullCache };
      Object.assign(replicasTest, { waitMs, pullCache: () => null }); // the check goes to R2
      try {
        await f();
        expect(await puller(t)).toMatchObject({ checkedAt: null });
      } finally {
        r2.holdHead = null;
        Object.assign(replicasTest, before);
        release();
      }
      await idle(t);
    };

    it("an alarm turn starts from no alarm (its own is spent), and its end replaces what a call armed meanwhile", async () => {
      const { t, c } = await subscribed();
      await checking(t, 100, () =>
        runInDurableObject(stub(t), async (i: Shard, s) => {
          await s.storage.deleteAlarm(); // as the platform does before it calls `alarm()`
          let ended = false;
          const turn = i.alarm().then(() => (ended = true)); // waits up to `waitMs` for the check
          const soon = Date.now() + 60_000;
          const { id } = await i.enqueueJob(t, { fn: "t:task", args: { at: 0 }, runAt: soon });
          expect(await s.storage.getAlarm()).toBe(soon);
          await i.cancelJob(t, id!);
          expect(ended).toBe(false);
          await turn;
          expect((await s.storage.getAlarm())!).toBeGreaterThan(soon);
        }),
      );
      expect(await alarm(t)).toBe((await puller(t))!.dueAt);
      c.close();
    });

    it("an Auth command written then is due at once: sent by an alarm turn, which gives the alarm back to the pull (#235)", async () => {
      const { t, c } = await subscribed();
      sent.length = 0;
      await checking(t, 1, async () => {
        expect(await rpc(t).mutation(t, "t:command", {}, null)).toMatchObject({ ok: true });
        await expect.poll(() => sent, { timeout: 5_000 }).toEqual([1]);
      });
      await expect.poll(() => runInDurableObject(stub(t), (_i, s) => s.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_auth_commands").one().n), SOON).toBe(0);
      const p = (await puller(t))!;
      await expect.poll(() => alarm(t), SOON).toBe(p.dueAt);
      // What the instance holds in memory is what storage has, after a turn, a send and a check's end.
      expect(await runInDurableObject(stub(t), (i: Shard) => (i as unknown as { storedAlarm: number | null }).storedAlarm)).toBe(p.dueAt);
      c.close();
    });

    /** A live subscription whose last re-run began to read `rates`: no arm since, so `pull_fns` does not name it yet. */
    const unrecorded = async () => {
      const t = target();
      const c = await connect(t);
      await hello(c);
      c.send({ t: "sub", qid: 1, fn: "t:ratesIfNoted", args: {} });
      await c.waitFor(is("snap", (m) => m.qid === 1));
      await idle(t);
      expect(await rpc(t).mutation(t, "t:note", {}, null)).toMatchObject({ ok: true });
      await c.waitFor(is("patch", () => true));
      expect(await recorded(t)).toEqual([]);
      return { t, c };
    };
    const recorded = (t: string) => runInDurableObject(stub(t), (_i, s) => JSON.parse((s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'pull_fns'").toArray()[0]?.v as string | undefined) ?? "[]") as string[]);
    const reopened = async (t: string) => (await rpc(t).inspect()).stats.guardReopened;
    /** The next arm of this instance runs, then its transaction fails. */
    const failAfterArm = (t: string) =>
      runInDurableObject(stub(t), (inst: Shard) => {
        const i = inst as unknown as { armAlarm(): void };
        const real = i.armAlarm.bind(inst);
        i.armAlarm = () => {
          real();
          i.armAlarm = real;
          throw new Error("after the arm");
        };
      });

    // The arm of these commits writes (`pullLive` notes the function), and all they keep is their outcome (`loneWrite`).
    it("a mutation that only touches _files, whose arm notes a function that began to read a replicated table, is no error", async () => {
      const { t, c } = await unrecorded();
      expect(await rpc(t).mutation(t, "t:dropFile", {}, null, false, { dedupKey: "k" })).toMatchObject({ ok: true });
      expect(await recorded(t)).toEqual(["t:ratesIfNoted"]);
      expect(await reopened(t)).toBe(0);
      c.close();
    });

    it("nor is the first mutation after a wake, which writes nothing, while the pull's first check runs", async () => {
      const { t, c } = await unrecorded();
      await checking(t, 1, async () => {
        expect(await rpc(t).mutation(t, "t:nothing", {}, null, false, { dedupKey: "k" })).toMatchObject({ ok: true });
        expect(await recorded(t)).toEqual(["t:ratesIfNoted"]);
      });
      expect(await reopened(t)).toBe(0);
      c.close();
    });

    it("a transaction that fails after its arm forgets that the function was noted: the next arm notes it", async () => {
      const { t, c } = await unrecorded();
      await failAfterArm(t);
      expect(await rpc(t).fileGenerateUpload(t, {})).toMatchObject({ ok: false });
      expect(await recorded(t)).toEqual([]);
      expect(await rpc(t).fileGenerateUpload(t, {})).toMatchObject({ ok: true });
      expect(await recorded(t)).toEqual(["t:ratesIfNoted"]);
      expect(await reopened(t)).toBe(0);
      c.close();
    });

    it("the first commit with an Auth command, failed after its arm, leaves no memory of tables that are gone", async () => {
      const t = target();
      expect(await rpc(t).mutation(t, "t:note", {}, null)).toMatchObject({ ok: true });
      await failAfterArm(t);
      const commandTables = () => runInDurableObject(stub(t), (_i, s) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_ember\\_auth\\_command%' ESCAPE '\\'").toArray().length);
      expect(await rpc(t).mutation(t, "t:command", {}, null)).toMatchObject({ ok: false, error: { message: expect.stringContaining("after the arm") } });
      expect(await commandTables()).toBe(0);
      expect(await rpc(t).mutation(t, "t:note", {}, null)).toMatchObject({ ok: true });
      expect((await rpc(t).fileGenerateUpload(t, {})).ok).toBe(true);
      expect(await reopened(t)).toBe(0);
      // And the next one makes them.
      expect(await rpc(t).mutation(t, "t:command", {}, null)).toMatchObject({ ok: true });
      expect(await commandTables()).toBeGreaterThan(0);
    });

    it("a commit while the instance's first check still reads the head keeps it too; the check's end arms its own", async () => {
      const { t, c, pull } = await subscribed();
      await checking(t, 1, async () => {
        expect(await rpc(t).mutation(t, "t:task", { at: Date.now() + DAY }, null)).toMatchObject({ ok: true });
        expect(await alarm(t)).toBe(pull);
      });
      const p = await puller(t);
      expect(p!.checkedAt).not.toBeNull();
      expect(await alarm(t)).toBe(p!.dueAt);
      c.close();
    });
  });

  describe("a shard reset (`ctx.abort()`, as `ember restore` does) in the middle of its pull does not hold the others of its isolate", () => {
    // A reset object runs no continuation, timer or `finally` any more: what it began and the others share stays as it
    // was. Each row resets one shard in a step of its pull; another, whose request waits for its own check, gets the
    // new rows. No bound by the wall clock: a check that never ends answers from the old copy after `waitMs`.
    const NEVER = new Promise<never>(() => undefined);
    type Shares = { inflight: { lostAt: number } | null; objects: Map<string, { lostAt: number }>; window: { at: number } | null };
    const HEAD_MS = 2 * HEAD_GET_TIMEOUT_MS + LOST_SLACK_MS;
    const OBJECT_MS = HEAD_MS + OBJECT_GET_TIMEOUT_MS;
    /** Of the time that a read, and a switch, of an object that lives may take, all but the last 200 ms have passed (moved, not waited): what is still there then is lost. */
    const lapse = ({ inflight, objects, window }: Shares) => {
      if (inflight) inflight.lostAt -= HEAD_MS - 200;
      for (const o of objects.values()) o.lostAt -= OBJECT_MS - 200;
      if (window) window.at -= OBJECT_MS + LOST_SLACK_MS - 200;
    };
    /** A new shard whose object is there and has not pulled yet; `reset` ends it from inside whatever it runs. */
    const victim = async () => {
      const shard = target();
      const [i, state] = await runInDurableObject(stub(shard), (i: Shard, s) => [i as unknown as { pullerMemo: { o: { heads(): Shares } } }, s] as const);
      let shares: Shares | undefined;
      let gone = false;
      const reset = (): Promise<never> => {
        gone = true;
        shares = i.pullerMemo.o.heads();
        state.abort("reset by the test");
        return NEVER;
      };
      const request = () => stub(shard).query(shard, "t:rates", {}, null).then(() => "answered", () => (lapse(shares!), "reset"));
      return { shard, reset, request, gone: () => gone };
    };
    /** A write nobody pulled yet, published; the memo and the colo's entry are too old for the next check. */
    const change = async () => {
      const rate = Math.floor(fake % 1_000_000) + 7;
      await write("t:setRate", { base: "EUR", rate });
      await published();
      resetPullHeads();
      advance(STALENESS_MS + HEAD_TTL_MS);
      return `EUR=${rate}`;
    };
    beforeEach(() => {
      resetPullHeads();
    });
    afterEach(() => {
      delete replicasTest.beforePullApply;
      r2.onGet = null;
      resetPullHeads();
    });

    it("while it reads the head", async () => {
      const other = target();
      await q(other, "t:rates");
      const row = await change();
      const x = await victim();
      r2.onGet = (key) => (key === HEAD_KEY && !x.gone() ? x.reset() : Promise.resolve());
      expect(await x.request()).toBe("reset");
      expect(x.gone()).toBe(true);
      expect(await q<string[]>(other, "t:rates")).toContain(row);
      expect(await puller(other)).toMatchObject({ stats: { failures: 0 } });
      expect(r2.headGets).toBe(3); // the first copy, the read that was lost, and one more
      // And the shard that was reset, in its next object.
      expect(await q<string[]>(x.shard, "t:rates")).toContain(row);
    });

    it("while it reads an object of a snapshot that others switch to", async () => {
      const row = await change();
      const x = await victim();
      r2.onGet = (key) => (key !== HEAD_KEY && !x.gone() ? x.reset() : Promise.resolve());
      expect(await x.request()).toBe("reset");
      expect(x.gone()).toBe(true);
      const others = [target(), target(), target()];
      for (const rates of await Promise.all(others.map((t) => q<string[]>(t, "t:rates")))) expect(rates).toContain(row);
      for (const t of others) expect(await puller(t)).toMatchObject({ stats: { failures: 0, switches: 1 } });
    });

    it("while it switches, for a shard that switches to another snapshot", async () => {
      await change();
      const orig = await (await env.EMBER_REPLICAS.get(HEAD_KEY))!.text();
      const x = await victim();
      replicasTest.beforePullApply = (shard) => (shard === x.shard && !x.gone() ? x.reset() : Promise.resolve());
      expect(await x.request()).toBe("reset");
      expect(x.gone()).toBe(true);
      try {
        const id = await runInDurableObject(gm(), (_i, s) => String(s.storage.sql.exec("SELECT _id FROM rates LIMIT 1").one()._id));
        await publishRow(JSON.parse(orig) as Head, "after-reset", id, true);
        advance(HEAD_TTL_MS);
        const other = target();
        expect(await q<string[]>(other, "t:rates")).toEqual(["NEW=0"]);
        expect(await puller(other)).toMatchObject({ stats: { failures: 0, switches: 1 } });
      } finally {
        await env.EMBER_REPLICAS.put(HEAD_KEY, orig);
        await env.EMBER_REPLICAS.delete("rep/v1/test/after-reset.ndjson.gz");
      }
    });
  });

  it("EMBER_REPLICAS is absent from ctx.env (D-r18)", async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request("http://ember/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "t:env", args: {}, shard: target() }) }), env as never, ctx);
    await waitOnExecutionContext(ctx);
    const out = (await res.json()) as { ok: boolean; value: string[] };
    expect(out.ok).toBe(true);
    expect(out.value).toContain("EMBER_FILES");
    expect(out.value).not.toContain("EMBER_REPLICAS");
  });
});
